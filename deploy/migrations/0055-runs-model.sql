-- 0055-runs-model.sql —— runs.model（run 级模型快照，claim 时刻）+ 删除 chat_sessions.model（死列）（issue #1088）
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
--      createSession 也不再写），全仓无代码读它；dev 库实测 `count(*), count(model)` = 205 行 / 0 个非 null
--      ⇒ 删它零数据损失。它是「会话级」这个错误粒度的历史遗留（模型是 run 属性，不是会话属性）。
--
-- ⚠ 诚实度（必须在 model.md/portal.md 同步）：本列是「**claim 时刻的绑定名**」，**不是 runner 回报的真值**。
--   runner（`worker.js`）算出的 modelName 只塞进引擎 config、不回报 portal ⇒ 真值在 portal 侧拿不到（那是 B 方案，
--   另议）。二者最多差 **≤15s**（心跳窗口 `ERIX_HEARTBEAT_MS = 15000`）：claim 与 runner 真正 RUN_START 之间若恰好
--   改了绑定，本列会落后一次心跳。选 claim 快照是在「runner 不回报」约束下、portal 侧唯一可得且与 runner 谓词同源的近似真值。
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
--   第二遍是零 DDL 空操作；事务边界归 `portal/src/migrate.js`，故本文件**不写** BEGIN/COMMIT；
--   `SET lock_timeout` 让「被长事务挡住」变成可重试错误；末尾 DO 块只读，打印重放证据。

SET lock_timeout = '5s';

-- ① run 级模型快照：可空、无默认（历史行保持 NULL，不回填）。
ALTER TABLE runs ADD COLUMN IF NOT EXISTS model text;

-- ② 删除会话级死列：#1081 起 model 已是读时派生，无代码读写，实测恒空 ⇒ 零数据损失。
ALTER TABLE chat_sessions DROP COLUMN IF EXISTS model;

-- 重放证据（纯读）：runs.model 非空行数 + chat_sessions.model 是否已不存在（应为 false）。
DO $$
DECLARE n bigint; still_has boolean;
BEGIN
  SELECT COUNT(*) INTO n FROM runs WHERE model IS NOT NULL;
  SELECT EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'chat_sessions' AND column_name = 'model'
  ) INTO still_has;
  RAISE NOTICE '0055: runs.model 非空 % 行 / chat_sessions.model 仍存在 = %（应为 false）', n, still_has;
END $$;
