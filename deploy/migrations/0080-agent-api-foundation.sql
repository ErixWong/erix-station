-- 0080-agent-api-foundation
--
-- issue #1354（agent-api 切片 0 基础面）：外部 Agent 能力面（`docs/design/agent-api.md`）落地的
-- **第一块基础面** —— 只做 DDL，不含 `/api/agent/*` 路由、Worker 执行器、`agent_tool_calls` 写入逻辑
-- 与 `appendUserTurn(mode:"pending")` 切换（均留后续切片）。
--
-- 做三件事（expand，纯新增、不动既有列语义）：
--   ① `runs` 加 `executor`（`container` | `portal`，默认 `container`）与 `tool_snapshot`（jsonb，可空）
--      —— agent-api §4.2「容器无关的 run」据此区分执行体、冻结本 run 的工具清单（§4.4）。
--      默认 `container` ⇒ 存量 run 语义不变（现网全部是容器执行）。
--   ② 新表 `agent_tool_calls` —— caller 侧工具中继的持久化行（agent-api §4.3 / §6.6）：portal 执行体
--      跑一个 caller 提供的工具时，先落 `pending`、执行完回写 `result`/`error` + 终态，供崩溃恢复。
--   ③ 两把索引：`(session_id, seq)` 支撑历史游标（§4.5）、`(run_id, status)` 支撑恢复扫描（§6.6）。
--
-- 与既有 `tool_calls` 表**不重叠**：`tool_calls` 是容器执行体里、由 portal 在 U3 事件上报时幂等 upsert 的
-- **事件流镜像**（`docs/data/schema.sql:387`，主键 uuid、`run_id` 关联、`call_id` 是事件流 tool_call_id，
-- 供 approvals/tool_outputs 复合外键）；`agent_tool_calls` 是 portal 执行体里、caller 提供工具的**中继
-- 执行记录**（主键 `atc_` ordered ID、参与 `chat_sessions.last_seq` 历史游标、status 是工具中继生命周期）。
-- 两者语义、主键方案、生命周期各自独立，不共享行、不做外键互指。
--
-- ID 口径（全局 §3.4 / 冷层 `id-convention.md`）：`id` 是 `atc_` 前缀的 ordered ID（`portal/src/id.js`
-- `newId('atc')`，总长 20），`call_id` 同值（对外暴露的调用凭据，单独 UNIQUE）。字符串单层主键，不再需要
-- `bigNumberStrings`。时间字段 `created_at` 由**应用侧写入** ⇒ DDL **不写** `DEFAULT CURRENT_TIMESTAMP`
-- （避免 DB 与应用时区混用，见 §5 配套口径）；`completed_at` 可空 = 未完成。
--
-- FK 动作照站内既有约定（普通引用、不设 `ON DELETE CASCADE`；`schema.sql` §286 口径）；`session_id` 类型
-- 照 `chat_sessions.id`（uuid）、`run_id` 照 `runs.id`（uuid）、`seq` 与 `chat_sessions.last_seq` 同型（bigint，
-- 由 last_seq 分配器发号，参与历史游标）。
--
-- baseline `docs/data/schema.sql` 冻结不回写（本表只走增量迁移）。幂等：`ADD COLUMN IF NOT EXISTS` +
-- `CREATE TABLE/INDEX IF NOT EXISTS` + CHECK 约束用 DO 块守卫（PG 无 `ADD CONSTRAINT IF NOT EXISTS`）。

-- ── ① runs：执行体与本 run 的工具快照 ────────────────────────────────────────────
ALTER TABLE runs ADD COLUMN IF NOT EXISTS executor text NOT NULL DEFAULT 'container';
ALTER TABLE runs ADD COLUMN IF NOT EXISTS tool_snapshot jsonb;

-- CHECK 约束幂等守卫：PG 没有 `ADD CONSTRAINT IF NOT EXISTS` ⇒ 先查 pg_constraint 再加。
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'runs_executor_check'
      AND conrelid = 'runs'::regclass
  ) THEN
    ALTER TABLE runs
      ADD CONSTRAINT runs_executor_check CHECK (executor IN ('container', 'portal'));
  END IF;
END $$;

-- ── ② agent_tool_calls：caller 侧工具中继执行记录（agent-api §4.3）─────────────────
CREATE TABLE IF NOT EXISTS agent_tool_calls (
    -- `atc_` ordered ID（`portal/src/id.js` newId('atc')，总长 20）；字符串单层主键。
    id           varchar(32) PRIMARY KEY,
    -- 对外暴露的调用凭据（初值同 id）：caller relay 以此回带，单独 UNIQUE。
    call_id      varchar(32) NOT NULL UNIQUE,
    -- 归属会话 / run：类型照现有 PK（uuid），FK 普通引用无 CASCADE（站内约定）。
    session_id   uuid NOT NULL REFERENCES chat_sessions (id),
    run_id       uuid NOT NULL REFERENCES runs (id),
    -- 由 chat_sessions.last_seq 分配器发号，与消息/事件同游标 ⇒ 参与历史投影（agent-api §4.5）。
    seq          bigint NOT NULL,
    -- 被调用的 caller 工具名（白名单在应用侧校验，见 §6.1）。
    tool_name    text NOT NULL,
    args         jsonb,
    -- 工具中继生命周期：pending（已落账待执行）→ done/error/timeout/cancelled（终态）。
    status       text NOT NULL
                 CHECK (status IN ('pending', 'done', 'error', 'timeout', 'cancelled')),
    result       jsonb,
    error        jsonb,
    -- 应用侧写入，DDL 不写 DEFAULT CURRENT_TIMESTAMP（避免 DB 与应用时区混用）。
    created_at   timestamptz NOT NULL,
    completed_at timestamptz
);

-- ── ③ 索引：历史游标读口 + 恢复扫描读口 ──────────────────────────────────────────
-- (session_id, seq)：历史投影按会话取工具调用、按 last_seq 游标翻页（agent-api §4.5）。
CREATE INDEX IF NOT EXISTS agent_tool_calls_session_seq_idx
    ON agent_tool_calls (session_id, seq);
-- (run_id, status)：崩溃恢复按 run 扫描未终态（pending）行（agent-api §6.6）。
CREATE INDEX IF NOT EXISTS agent_tool_calls_run_status_idx
    ON agent_tool_calls (run_id, status);

COMMENT ON TABLE agent_tool_calls IS
    'agent-api §4.3：portal 执行体下 caller 提供工具的中继执行记录（#1354 切片 0）。'
    || '主键 atc_ ordered ID（portal/src/id.js），call_id UNIQUE，seq 由 last_seq 分配器发号参与历史游标；'
    || '与事件流镜像表 tool_calls 不重叠。created_at 由应用侧写、DDL 无 DB 时间戳默认。';
