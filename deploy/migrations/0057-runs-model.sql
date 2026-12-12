-- 0057-runs-model.sql —— runs.model（run 级模型快照，claim 时刻）+ 删除 chat_sessions.model（死列）（issue #1088）
--
-- 本迁移把「一次 run 用了哪个模型」这件事记到**正确的粒度**上：加 `runs.model` + 删 `chat_sessions.model`。
--   这两件 DDL 是**一体的一件事**——模型记录从「会话级、没人写、没人读、恒空的死列」
--   收口到「run 级、claim 时刻快照、可追溯的一列」。分开做会留下一个既无会话列、run 又还没记的空窗，
--   放进同一条迁移里，语义与现场都自洽。
--
--   ① `runs.model text`（可空、无默认）：语义 = **claim 时刻**该 run 属主 active 绑定的 main_model_name 快照。
--      写入点在 portal 的 internal claim（`internal.js#tryClaim`），用与 #1081 会话读侧**同源**的派生片段
--      `fdeActiveBindingModelNameSql`（`llm.js`，谓词与心跳等价：state='active'、gateway='litellm'、
--      密钥非空、主模型 id+name 齐备、embedding/vision 副槽成对——脏绑定落空即 NULL，不写空串）。
--   ② `chat_sessions.model`：#1081 起会话 model 已是**读时派生**（sessions.js 五处读侧 + DTO 都不再读该列，
--      createSession 也不再写），全仓无代码读它。它是「会话级」这个错误粒度的历史遗留（模型是 run 属性，
--      不是会话属性）。dev 库实测 `count(*), count(model)` = 205 行 / 0 个非 null，但那**只证明这一个库**
--      ⇒ 删它是否零数据损失不能靠这一条实测背书，改由下面的「删列前非 NULL 预检」逐库现查。
--
-- ⚠ 数据安全护栏（issue #1088 评审第 2 轮必改）：**宁可让部署卡住，也不静默丢数据。**
--   旧版本实例、其它部署里 `chat_sessions.model` 完全可能真有历史值；`DROP COLUMN` 是**不可回滚找回**的
--   （删了就得靠备份/归档才能恢复），而无条件删掉的失败模式是「悄悄少了一列」——没有报错、没有台账异常，
--   只有某天有人发现历史值没了。所以这里的选择是 **fail closed**：只要该列还剩一个非 NULL 值就
--   `RAISE EXCEPTION`（`ERRCODE = 'data_exception'` = 22000）中止 ⇒ `portal/src/migrate.js` 不写
--   `schema_migrations`、容器停在原地、错误摆在部署日志里，比带着少了一列的数据继续跑诚实得多。
--   处置方式（人工三步，之后重跑同一条迁移即可，无需改代码）：
--     ① 导出确认：`SELECT id, model FROM chat_sessions WHERE model IS NOT NULL;`
--     ② 确认这些值无用（或已另存）后清空：`UPDATE chat_sessions SET model = NULL WHERE model IS NOT NULL;`
--     ③ 重跑迁移（本文件可重放，见下）。
--   位置与安全边界：预检与两条 DDL 都在**同一个 DO 块**里（块内任一 RAISE ⇒ 整块回滚 ⇒ 中止 = 什么都没改）。
--   生产路径 `portal/src/migrate.js` 每迁移单事务，本就安全；**本块把 DDL 并入预检，是为了让裸跑也安全**。
--   实测结论（issue #1088 第 3 轮，别再论证）：`psql -f 0057.sql`（无 `-1`、无 `ON_ERROR_STOP`）**不把整文件
--   包成一个事务**——每条顶层语句各是独立隐式事务。旧版把预检与 DDL 分成两条顶层语句时，裸跑实测：
--   预检打印 ERROR，但后面的 `ADD`/`DROP` 照常执行 ⇒ `chat_sessions.model` 被删、`runs.model` 被加、历史值随列消失。
--   （旧版本此处那句「即便有人裸跑整文件，简单查询的隐式事务同样把前面的语句一起回滚」是错的，实测后果相反，已删。）
--   现在 DDL 已在预检同一个 DO 块内 ⇒ 单语句原子，裸跑也安全；不依赖任何客户端把多语句包成事务的行为。
--   若要手工跑，仍推荐 `psql -1 -v ON_ERROR_STOP=1 -f 0057.sql`（整文件包一个事务 + 出错即停）。
--   幂等：第二遍重放时该列已被本迁移删掉 ⇒ `SELECT … WHERE model IS NOT NULL` 会因「列不存在」直接报错，
--   所以预检先查 `information_schema.columns`（`has_col`）：列不存在 ⇒ 跳过预检、只跑 `ADD COLUMN IF NOT EXISTS`（重放安全，不报错）。
--
-- ⚠ 诚实度（必须在 model.md/portal.md 同步）：本列是「**claim 时刻的绑定名**」，**不是 runner 回报的真值**。
--   runner（`worker.js`）算出的 modelName 只塞进引擎 config、不回报 portal ⇒ 真值在 portal 侧拿不到（那是 B 方案，
--   另议）。二者的差异**不是硬上限**：连续成功心跳时约一个心跳周期（默认 `ERIX_HEARTBEAT_MS = 15000`），
--   但**心跳失败时 agentd 不刷新缓存**（`state.llmModels` 只在心跳成功后更新，失败只记日志）⇒ 差异会更久；
--   启动阶段心跳超时还会 fail-open 用占位 config 的模型名。所以本列是「claim 时刻 portal 侧能拿到的绑定名」，
--   不是「runner 那一刻确实用了什么」的保证。选 claim 快照是在「runner 不回报」约束下、portal 侧唯一可得且与 runner 谓词同源的近似真值。
--   与 #1081 派生值的分工：派生答「**下一个** run 会用哪个」，本列答「**这次** run 用了哪个（claim 时刻）」。
--
-- attempt > 1 重新 claim（租约过期重领）⇒ 覆盖为**最近一次执行**时的绑定名：语义是「这一列 = 这次 run 最近一次
--   claim 时用的模型」，重试后以最新一次为准。
--
-- 历史行 NULL 的含义：迁移前已存在的 run 没有本列，**不回填、不假装知道**——它们 claim 时刻的绑定无从考证，
--   留 NULL 比编一个值诚实；读取侧一律 `model ?? null`。
--
-- 为什么不动 baseline `docs/data/schema.sql`：`portal/src/migrate.js` 对整个 schema.sql 文本算 sha256 做
--   `0000_baseline` 校验，改一个字节 = 现存库全部 `refusing to start`（AGENTS §8.7/§8.8；先例：run_state 的 0003、
--   删表的 0041）。故新列只加、死列只删，**都以本增量迁移为准**——baseline 里**仍写着** chat_sessions 的
--   `model text,` 且**没有** runs.model，这不是漂移，是冻结基线的既定形状（model.md 有对应说明）。
--
-- 幂等可重放（deploy/migrations/README.md 单文件约定）：`ADD COLUMN IF NOT EXISTS` / `DROP COLUMN IF EXISTS`
--   第二遍是零 DDL 空操作；**两处 DO 块都以 `information_schema.columns` 现查列存在性**（预检：列已删 ⇒ 跳过；
--   证据：列在不在只报 true/false），所以第二遍不会因为「列不存在」而炸；
--   事务边界归 `portal/src/migrate.js`，故本文件**不写** BEGIN/COMMIT；
--   `SET lock_timeout` 让「被长事务挡住」变成可重试错误；末尾 DO 块只读，打印重放证据。

SET lock_timeout = '5s';

-- ⓪①② 合并成**单个 DO 块**（用 EXECUTE 跑 DDL）：删列前非 NULL 预检（fail closed）+ 两条 DDL 同块原子。
--   为什么必须同块（issue #1088 第 3 轮实测的护栏漏洞）：`psql -f`（无 `-1`、无 `ON_ERROR_STOP`）**不把整文件
--   包进一个事务**——每条顶层语句各是独立隐式事务，所以「DO 预检块」与它**后面**的 `ALTER TABLE` 是两条独立语句：
--   预检 RAISE 只回滚它自己，后面的 `ADD`/`DROP` 照跑 ⇒ 列被删、历史值随列消失（实测：裸跑后 chat_sessions.model 没了、
--   runs.model 加了、s2.model 历史值丢失）。把 DDL 塞进预检同一个 DO 块后，**整个块是一条语句**：
--   块内任一 RAISE ⇒ 整块回滚 ⇒ 裸跑 `psql -f` 也原子（不依赖客户端把多语句包成事务）。这就是本次加固的全部理由。
--   语义与处置见头注「⚠ 数据安全护栏」：**宁可让部署卡住、也不静默丢数据**（人工导出确认 → 清空该列 → 重跑）。
--   幂等：列已不存在（本迁移已应用过的库重放第二遍）⇒ `has_col=false` ⇒ 只跑 `ADD COLUMN IF NOT EXISTS`，不报错。
DO $$
DECLARE n bigint; has_col boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'chat_sessions' AND column_name = 'model'
  ) INTO has_col;

  IF has_col THEN
    -- 挡住并发写入：计数与 DROP 之间不许有人提交新的非 NULL 值（否则预检形同虚设）。
    --   为什么需要：`SELECT COUNT(*)` 只持有读锁，DO 块的语句原子性只保证「出错时整块回滚」，
    --   **并不锁住计数结果**；滚动部署里还在跑的旧实例、或有人手工 UPDATE，一行非 NULL 值可能在
    --   计数之后、`DROP COLUMN` 之前提交 ⇒ 仍被静默丢弃（预检数到 0，DROP 却带走刚提交的那行）。
    --   锁级别选择：SHARE ROW EXCLUSIVE 与 INSERT/UPDATE/DELETE 互斥、但与纯 SELECT 兼容——
    --   正好拦住写入者、又不挡住只读；表小（dev 库 205 行），一次 COUNT + 一次 DROP COLUMN 毫秒级，持锁窗口很短。
    --   在 migrate.js 的单事务里，此锁会持有到 COMMIT（比裸跑 psql 的语句级持锁久一点），可接受——
    --   迁移期本就该停写，被挡住会命中上面的 lock_timeout 变成可重试错误。
    LOCK TABLE chat_sessions IN SHARE ROW EXCLUSIVE MODE;
    SELECT COUNT(*) INTO n FROM chat_sessions WHERE model IS NOT NULL;
    IF n > 0 THEN
      RAISE EXCEPTION '0057: chat_sessions.model 有 % 行非 NULL —— 删列会丢数据。请先人工确认这些值（导出/清空）后重跑迁移；迁移已中止，未做任何 DDL。', n
        USING ERRCODE = 'data_exception';
    END IF;
  ELSE
    RAISE NOTICE '0057: chat_sessions.model 已不存在 ⇒ 跳过非 NULL 预检（幂等重放）';
  END IF;

  -- 预检通过才走到这里；两条 DDL 与预检同块 ⇒ 裸跑 psql -f 也原子（块内任一 RAISE ⇒ 整块回滚）。
  --   ① run 级模型快照：可空、无默认（历史行保持 NULL，不回填）。
  EXECUTE 'ALTER TABLE runs ADD COLUMN IF NOT EXISTS model text';
  --   ② 删除会话级死列：#1081 起 model 已是读时派生、无代码读写；只在列还在（has_col）时删，重放安全。
  IF has_col THEN
    EXECUTE 'ALTER TABLE chat_sessions DROP COLUMN IF EXISTS model';
  END IF;
END $$;

-- 重放证据（纯读）：runs.model 非空行数 + chat_sessions.model 是否已不存在（应为 false）。
--   本块同样只查 information_schema、不碰 `chat_sessions.model` 这个列名 ⇒ 列被删后重放也不报错。
--   但 `runs.model` 本块要直接引用（COUNT），若上一预检块因非 NULL 中止（runs.model 尚未加）⇒ 裸跑时会报
--   `column "model" does not exist`，表现为第二条 ERROR，让人误以为出了两件事。故先查该列在否：
--   不存在 ⇒ RAISE NOTICE 说明并 RETURN（只留预检那一条 ERROR），存在 ⇒ 照旧统计。
DO $$
DECLARE n bigint; still_has boolean; has_run_model boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'runs' AND column_name = 'model'
  ) INTO has_run_model;
  IF NOT has_run_model THEN
    RAISE NOTICE '0057: runs.model 不存在（预检中止或尚未创建）⇒ 跳过证据统计';
    RETURN;
  END IF;
  SELECT COUNT(*) INTO n FROM runs WHERE model IS NOT NULL;
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'chat_sessions' AND column_name = 'model'
  ) INTO still_has;
  RAISE NOTICE '0057: runs.model 非空 % 行 / chat_sessions.model 仍存在 = %（应为 false）', n, still_has;
END $$;
