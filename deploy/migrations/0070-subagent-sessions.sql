-- 0070-subagent-sessions.sql —— 子 agent 会话：`delegate` 的子 run 成为本站的真 run（issue #1288）
--
-- 语义（全部增量，不动任何既有行的语义）：
--   ① `chat_sessions.kind`：会话判别式。`'main'`（人机会话，**默认**）/ `'subagent'`（一个子 run 的会话）。
--      `DEFAULT 'main'` 就是兼容层：存量行、以及所有现存插入点（`sessions.js#createSession`、宏会话、教练会话）
--      零改动继续跑 ⇒ 本迁移**不回填**。
--   ② `chat_sessions.parent_session_id` / `parent_run_id`：子指向父的两条外键。前者答「这个子会话是谁生的」，
--      后者答「哪个 run 派生的它」——名册本身就是按父 run 分片的（`delegation/roster/<parentRunId>/`），
--      读侧要按父 run 一次查出一批子（`portal/src/delegation.js` 的 `session_id` 字段），所以这一列是冗余但
--      必需的：它省掉「先查 run 再查会话」那一跳，也让「父 run 已终态 ⇒ 子全是遗留」这条判据一句 SQL 说得完。
--   ③ `CHECK (kind = 'main' OR parent_session_id IS NOT NULL)`：`'subagent'` 必须带父会话。
--      一个没有父的子会话没有出生路径（建子会话的端点恒从父会话继承 `user_id`/`project_id`/`cwd`），
--      写下它只能是人手工 INSERT 出来的孤儿 ⇒ 让它当场建不出来，比留一行「有 kind 但没有父」的账诚实。
--      反向不约束（`kind='main'` 带父会话是无害的冗余），因为没有任何读侧按那个方向取数。
--   ④ `runs.trigger_kind` 新增第五个值 `'subagent'`：与 `'synthetic'`（宏/审查/教练）的分工同 0051 的理由——
--      混在一起就数不出归属。值的语义 = 「这个 run 是被 `delegate` 派生的子 run」。
--   ⑤ 读侧「按父查子」的索引：`chat_sessions (parent_session_id)`，**普通**索引（不是 partial）。
--      ⚠ 别把「NULL 不进索引」当常识套到它身上：普通 b-tree **是**为 NULL 键存条目的，所以主会话行
--      每行都留下一条索引项（成本 = 会话数，不是零）。选普通索引的理由只有两条：写入路径不用区分
--      「带谓词/不带谓词」的索引选择、以及将来 `parent_session_id IS NULL` 这类反向查询也用得上它。
--      真到了主会话体量让这条索引变贵的那天，再换 partial 索引（`WHERE parent_session_id IS NOT NULL`）。
--
-- 数据处置：**零数据变更**。不回填、不删行、不改既有列。
--
-- 回滚：**加列可回滚**（`ALTER TABLE chat_sessions DROP COLUMN kind, DROP COLUMN parent_session_id,
--   DROP COLUMN parent_run_id` + 恢复 0024 那条四值 CHECK），但**必须先清掉子数据**，而清数据的顺序
--   由真实外键决定，不是想当然：
--
--   ⚠ 这里**没有**任何 `ON DELETE CASCADE`（`schema.sql` 里引用 `runs (id)` 的 12 张表全是默认 NO ACTION：
--   `run_queue`、`usage_ledger`、`run_events`、`transcript_rounds`、`messages.run_id`、`tool_calls`、
--   `tool_outputs`、`judge_decisions`、`approvals`、`artifacts`、`run_checkpoints`、`port_allocations`）。
--   所以 `DELETE FROM runs WHERE trigger_kind='subagent'` **不会**「连带其会话行」——它连 run 自己都删不掉，
--   会被上面那些 FK 当场挡住。真实顺序（自上而下）：
--     1) 删子 run 的依赖行：`DELETE FROM <上表> WHERE run_id IN (SELECT id FROM runs WHERE trigger_kind='subagent')`
--        （`usage_ledger` 的 `day` 是分区键，按子分区删即可）；
--     2) 删子会话自己的 `chat_sessions` 行：`DELETE FROM chat_sessions WHERE kind='subagent'`——注意它们被
--        `runs.session_id REFERENCES chat_sessions (id)` 挡着，所以必须在第 3 步**之前**删不了，实际做法是
--        先删 `runs`（第 3 步）再删会话；而反过来子会话的 `parent_run_id` 又**指向父 run**（0070 新加的外键），
--        留着子会话行就删不掉父 run ⇒ 两步之间只能按「先子 run 行、后子会话行、父 run 不受影响」走；
--     3) `DELETE FROM runs WHERE trigger_kind='subagent'`；
--     4) `DELETE FROM chat_sessions WHERE kind='subagent'`；
--     5) `ALTER TABLE chat_sessions DROP COLUMN ...` + 恢复四值 CHECK（先 `DROP CONSTRAINT` 再 `ADD`）。
--   这是「先上新代码、后回滚」的正常代价，不是数据损坏；而 `runs.trigger_kind='subagent'` 在旧四值 CHECK 下
--   直接违反约束，所以第 3 步**不是可选**——跳过的话回滚的 DDL 会当场失败。
--
-- 幂等可重放（deploy/migrations/README.md 单文件约定）：
--   * 两条 `ADD COLUMN IF NOT EXISTS`、`CREATE INDEX IF NOT EXISTS` 第二遍是零 DDL 空操作；
--   * 三个约束都用**显式名字**建，且先查 `pg_constraint` 再建（不用内联 `CHECK`：内联形式由 Postgres 自动
--     命名，重放时「列已在 ⇒ 整条 ADD 被跳过」让约束的存在性无法从语句本身推出来）；
--   * `runs.trigger_kind` 的约束替换是**按 pg_constraint 现查 + 现删**（不只认名字：0024 那条是内联建的，
--     在个别库里 Postgres 可能给它加了消歧后缀），删完再按新值域建固定名字；已经含 `'subagent'` ⇒ 整段跳过；
--   * 事务边界归 `portal/src/migrate.js`（每个迁移文件跑在一个 `BEGIN` … `COMMIT` 里），故本文件**不写**
--     BEGIN/COMMIT；超时用 **`SET LOCAL`**：`portal/src/migrate.js` 跑在**池化连接**上，裸 `SET` 是会话级，
--     连接带着它回池后会继续影响后续请求（别人的 DDL 莫名被 5s 掐断）。`SET LOCAL` 随本事务结束失效。
--     末尾 DO 块只读，打印重放证据。
--
-- 为什么不动 baseline `docs/data/schema.sql`：`portal/src/migrate.js` 对整份 schema.sql 文本算 sha256 做
--   `0000_baseline` 校验，改一个字节 = 现存库全部 `refusing to start`（AGENTS §8.7/§8.8；先例 0003/0041/0057/0069）。

SET LOCAL lock_timeout = '5s';

-- ①②③ 会话判别式与两条父指针。列用 IF NOT EXISTS，约束按名字 + `pg_constraint` 现查后补。
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'main';
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS parent_session_id uuid REFERENCES chat_sessions (id);
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS parent_run_id uuid REFERENCES runs (id);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'chat_sessions'::regclass AND conname = 'chat_sessions_kind_check') THEN
    ALTER TABLE chat_sessions ADD CONSTRAINT chat_sessions_kind_check CHECK (kind IN ('main', 'subagent'));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'chat_sessions'::regclass AND conname = 'chat_sessions_subagent_parent_check') THEN
    ALTER TABLE chat_sessions ADD CONSTRAINT chat_sessions_subagent_parent_check
      CHECK (kind = 'main' OR parent_session_id IS NOT NULL);
  END IF;
END $$;

-- ④ `runs.trigger_kind` 扩一个值。原约束是 0024 用内联 `CHECK` 建的（名字由 Postgres 生成，
--   理论上可能带消歧后缀）⇒ 不按名字猜，直接按「contype='c' 且约束定义里提到 trigger_kind」现查现删，
--   再按固定名字建五值的。已经含 'subagent' ⇒ 整段跳过（重放零变更）。
DO $$
DECLARE c record;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE contype = 'c'
       AND conrelid = 'runs'::regclass
       AND pg_get_constraintdef(oid) LIKE '%trigger_kind%'
       AND pg_get_constraintdef(oid) LIKE '%subagent%'
  ) THEN
    RAISE NOTICE '0070: runs 的 trigger_kind 约束已含 subagent ⇒ 跳过（幂等重放）';
    RETURN;
  END IF;

  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE contype = 'c' AND conrelid = 'runs'::regclass
       AND pg_get_constraintdef(oid) LIKE '%trigger_kind%'
  LOOP
    EXECUTE format('ALTER TABLE runs DROP CONSTRAINT %I', c.conname);
  END LOOP;

  ALTER TABLE runs ADD CONSTRAINT runs_trigger_kind_check
    CHECK (trigger_kind IN ('user_send', 'queued_steer', 'queued_follow_up', 'synthetic', 'subagent'));
END $$;

-- 后置守卫（照 0024 的惯例，一字不改地重验默认值）：`postMessage` 不传 trigger_kind 时靠
-- DEFAULT 'user_send' 保持普通发送这一口径。重建约束这一步如果把它漂掉，症状是「每一次普通发送
-- 都被记成别的触发口径」——观测数据从此不可信，而它不会自己报错，所以必须在这里当场红。
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_name = 'runs' AND column_name = 'trigger_kind'
                AND (is_nullable <> 'NO' OR column_default IS NULL
                     OR column_default NOT LIKE '%user_send%')) THEN
    RAISE EXCEPTION '0070: runs.trigger_kind 漂移（应为 NOT NULL DEFAULT ''user_send''）';
  END IF;
END $$;

-- ⑤ 读侧「按父查子」的索引。
CREATE INDEX IF NOT EXISTS chat_sessions_parent_session_idx ON chat_sessions (parent_session_id);

-- 重放证据（纯读）：第二遍应与第一遍一致（本迁移不动数据）。
DO $$
DECLARE has_kind boolean; has_idx boolean; n bigint; five boolean;
BEGIN
  SELECT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'chat_sessions' AND column_name = 'kind') INTO has_kind;
  SELECT EXISTS (SELECT 1 FROM pg_indexes
                  WHERE tablename = 'chat_sessions' AND indexname = 'chat_sessions_parent_session_idx') INTO has_idx;
  SELECT COUNT(*) INTO n FROM chat_sessions WHERE kind = 'subagent';
  SELECT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE contype = 'c' AND conrelid = 'runs'::regclass
       AND pg_get_constraintdef(oid) LIKE '%subagent%'
  ) INTO five;
  RAISE NOTICE '0070: chat_sessions.kind 存在 = % / parent_session_id 索引存在 = % / subagent 会话 % 行 / trigger_kind 含 subagent = %',
    has_kind, has_idx, n, five;
END $$;
