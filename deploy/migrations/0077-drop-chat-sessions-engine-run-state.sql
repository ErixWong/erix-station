-- 0077-drop-chat-sessions-engine-run-state.sql
-- chat_sessions 的引擎 run-state 两列退役（contract：#1347 切片 B）。
--
-- 问题：erix-agent 0.42 起引擎不再读写 run-state 快照与状态通道（现查
--       `erix-agent/CHANGELOG.md` 的 0.42.0 段 + `docs/ops/upgrade-erix-agent-0.42-0.44.md`，
--       上游 #1261 阶段 2-d 把 `runState` / `runStateStatus` 两族从 TranscriptStore 契约面移出，
--       0.44 已升成必需通道）⇒ 本站的四个同名方法（`runner/lib/store.js`）、IPC 白名单格
--       （`runner/lib/ipc.js`）、agentd 的四条转发 case（`runner/agentd.js`）与 portal 的
--       `/transcript/:key/runstate*` 三条端点已同批删除。写者消失后，`engine_run_state` /
--       `engine_run_state_status` 两列只剩没人读的存量死数据。
-- 为什么这样改：不留「写者已消失的旧通道列」——与 issue #640 的快照表退役同口径（DROP，
--       不是留着当摆设）。旧 agentd/旧 runner 若还在打这三条路径，拿到的是 **404 `not_found`**
--       （见 `portal/src/http.js` 的分支注释），不会退回一条半死的写列通道。
-- 权限：两列都是「引擎写、portal 读」的宿主内部列，不是平台数据面 —— 现查 `portal/src` 之外
--       （`portal/frontend/src`、`docs/api/*` 的对外端点、agent-api 面）零消费者。
-- 回滚：新列可丢可加回（jsonb、可空、无索引、无约束、无外键），无需回滚数据。
-- 幂等：`DROP COLUMN IF EXISTS` 重放为 no-op。contract：#1347 切片 B。
--
-- ⚠ 不动的东西（同名物极易混淆，逐条钉住）：
--   1) `runs.run_state` / `runs.run_state_status` **不删**：前者仍是宿主给单条 run 递旋钮的载体
--      （`host_max_rounds` / `host_review_only`，见 `portal/src/internal.js` 的 claim ticket SQL；
--      `host_coach`，见 `portal/src/coach-loop.js`）；后者随引擎写者消失，本单不动、留给后续单。
--      本段只 DROP `chat_sessions` 上的两列。
--   2) run 生命周期 U2 通道（`PUT /runs/:id/state` = `setRunState` 的 markRunning / 终态）**不动**：
--      那是 `runs.status` 的唯一权威写入口，不是 store 快照。
--   3) `docs/data/schema.sql` 是**冻结 baseline**，不回写（现查：baseline 的 `chat_sessions` 里本来
--      就没有这两列——它们由 0006/0014 增量加上，因此本单既不删 baseline 也不需要标注）。
--   4) `runs.run_state` 上的宿主旋钮 key（`host_*`）与错误码 `checkpoint_failed` 等同名物：与本单无关。
-- 锁：多动作 `ALTER TABLE ... DROP COLUMN` 只取一次 ACCESS EXCLUSIVE；DROP COLUMN 只改元数据
--     （文件回收交给 autovacuum），不重写表 ⇒ `lock_timeout = 5s` 足够，长事务阻塞时整条回滚重试。
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '20min';

ALTER TABLE chat_sessions
  DROP COLUMN IF EXISTS engine_run_state,
  DROP COLUMN IF EXISTS engine_run_state_status;

-- ── 守卫：DROP 幂等可重放，且没顺手带走同表的邻居列 ──
DO $$
DECLARE
  v_remaining integer;
  v_kept      integer;
BEGIN
  SELECT count(*) INTO v_remaining
    FROM pg_attribute
   WHERE attrelid = 'chat_sessions'::regclass
     AND attname IN ('engine_run_state', 'engine_run_state_status')
     AND NOT attisdropped;
  IF v_remaining <> 0 THEN
    RAISE EXCEPTION '0077 guard: chat_sessions 仍带着 run-state 列（%, 期望 0）—— ALTER 没生效', v_remaining;
  END IF;

  -- 邻居列必须还在：本段只该带走那两列（同表的增量列漂了就是改错表）。
  SELECT count(*) INTO v_kept
    FROM pg_attribute
   WHERE attrelid = 'chat_sessions'::regclass
     AND attname IN ('kind', 'subject_type', 'subject_id')
     AND NOT attisdropped;
  IF v_kept <> 3 THEN
    RAISE EXCEPTION '0077 guard: chat_sessions 的 kind / subject_type / subject_id 应仍在（实得 %，期望 3）—— 本段改错表了', v_kept;
  END IF;
END
$$;

-- ── 纯读证据块：重放日志里一眼看出本段真的动过、且只动这两列 ──
DO $$
DECLARE
  v_run_state_cols integer;   -- chat_sessions 上 run-state 列数（期望 0）
  v_runs_cols     integer;    -- runs 上 run_state/run_state_status 列数（期望 2，本段不碰）
BEGIN
  SELECT count(*) INTO v_run_state_cols
    FROM pg_attribute
   WHERE attrelid = 'chat_sessions'::regclass
     AND attname IN ('engine_run_state', 'engine_run_state_status')
     AND NOT attisdropped;
  SELECT count(*) INTO v_runs_cols
    FROM pg_attribute
   WHERE attrelid = 'runs'::regclass
     AND attname IN ('run_state', 'run_state_status')
     AND NOT attisdropped;
  IF v_runs_cols <> 2 THEN
    RAISE EXCEPTION '0077 evidence: runs.run_state / runs.run_state_status 不该被本段带走（实得 %，期望 2）', v_runs_cols;
  END IF;
  RAISE NOTICE '0077 evidence: chat_sessions run-state 列=%（期望 0）| runs run_state 列=%（期望 2，未动）',
    v_run_state_cols, v_runs_cols;
END
$$;
