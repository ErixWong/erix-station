-- 0079-drop-container-legacy-token-columns.sql
-- containers 的旧令牌三列退役（contract：#1324 / issue #1345，切片 0c）。
--
-- 干什么：删掉 `containers` 的 `runner_token_hash` / `token_generation` / `rotated_at` 三列。
--   自 #1339 切片 0a（0074 expand）起，容器令牌的唯一真值已是 `api_tokens`（`kind='container'` +
--   `container_id` 外键 + `token_hash`）；0a/0b 期间应用侧「双写双认双吊销」保持旧列可用，
--   本单（contract）结束双认：读侧（authenticateContainer / provisioner reconcile / onboard /
--   subagent-notify 容器就绪判据 / version-info 面板）已全部改走 `api_tokens`，写侧（upsert/
--   onboard UPDATE/INSERT、revokeRunnerToken）不再写这三列 ⇒ 旧列只剩没人读写的存量死数据。
--
-- 前置条件（迁移顺序即不变量，务必先 0074 后 0079）：
--   0074 已把每个 `runner_token_hash IS NOT NULL` 的容器回填成一条 `api_tokens(kind='container')` 行，
--   且 0a/0b 期间的新签发/轮换都只写 `api_tokens` ⇒ 删列不丢任何当前有效令牌。
--   本文件不重复回填（回填是 0074 的职责），只做 contract 删除。
--
-- 为什么这样改：不留「写者/读者已消失的旧令牌列」——与 #1347 的 engine_run_state 退役同口径
--   （DROP，不是留着当摆设），避免下一轮改动误把旧列当第二真值再次引入双写。
--   轮换语义不变：吊销 = 置 `api_tokens.revoked_at`（NO ACTION 外键，永不删行），签发 = 插新行。
--
-- 权限：三列都是「portal 内部签发/认证」用的宿主内部列，不是平台数据面 —— 现查 `portal/src`
--   与 `portal/frontend/src`、`docs/api/*`、agent-api 面对这三列零消费者（本单已清干净）。
--   `token_generation` 的「轮换递增计数」旧语义一并退役：轮换由 api_tokens 行序（created_at）表达。
--
-- 幂等：`DROP COLUMN IF EXISTS` 重放为 no-op。contract：#1324 切片 0c（issue #1345）。
-- baseline `docs/data/schema.sql` 已冻结、不回写（0074 同理，见 #977）。
-- 锁：多动作 `ALTER TABLE ... DROP COLUMN` 只取一次 ACCESS EXCLUSIVE；DROP COLUMN 只改元数据
--     （文件回收交给 autovacuum），不重写表 ⇒ `lock_timeout = 5s` 足够，长事务阻塞时整条回滚重试。
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '20min';

ALTER TABLE containers
  DROP COLUMN IF EXISTS runner_token_hash,
  DROP COLUMN IF EXISTS token_generation,
  DROP COLUMN IF EXISTS rotated_at;

-- ── 守卫：DROP 幂等可重放，且没顺手带走同表的邻居列 ──
DO $$
DECLARE
  v_remaining integer;
  v_kept      integer;
BEGIN
  SELECT count(*) INTO v_remaining
    FROM pg_attribute
   WHERE attrelid = 'containers'::regclass
     AND attname IN ('runner_token_hash', 'token_generation', 'rotated_at')
     AND NOT attisdropped;
  IF v_remaining <> 0 THEN
    RAISE EXCEPTION '0079 guard: containers 仍带着旧令牌列（%, 期望 0）—— ALTER 没生效', v_remaining;
  END IF;

  -- 邻居列必须还在：本段只该带走那三列，认证仍依赖 revoked_at 等（漂了就是改错表）。
  SELECT count(*) INTO v_kept
    FROM pg_attribute
   WHERE attrelid = 'containers'::regclass
     AND attname IN ('user_id', 'fde_name', 'status', 'revoked_at')
     AND NOT attisdropped;
  IF v_kept <> 4 THEN
    RAISE EXCEPTION '0079 guard: containers 的 user_id / fde_name / status / revoked_at 应仍在（实得 %，期望 4）—— 本段改错表了', v_kept;
  END IF;
END
$$;

-- ── 纯读证据块：重放日志里一眼看出本段真的动过，且 api_tokens 仍是容器令牌真值 ──
DO $$
DECLARE
  v_dropped_cols integer;   -- containers 上旧令牌列数（期望 0）
  v_api_cols     integer;   -- api_tokens 上 kind/container_id/token_hash 列数（期望 3，真值所在）
BEGIN
  SELECT count(*) INTO v_dropped_cols
    FROM pg_attribute
   WHERE attrelid = 'containers'::regclass
     AND attname IN ('runner_token_hash', 'token_generation', 'rotated_at')
     AND NOT attisdropped;
  SELECT count(*) INTO v_api_cols
    FROM pg_attribute
   WHERE attrelid = 'api_tokens'::regclass
     AND attname IN ('kind', 'container_id', 'token_hash')
     AND NOT attisdropped;
  IF v_api_cols <> 3 THEN
    RAISE EXCEPTION '0079 evidence: api_tokens 的 kind/container_id/token_hash 应仍在（实得 %，期望 3）—— 容器令牌真值列不在这，删旧列前须先有 0074', v_api_cols;
  END IF;
  RAISE NOTICE '0079 evidence: containers 旧令牌列=%（期望 0）| api_tokens 真值列=%（期望 3）',
    v_dropped_cols, v_api_cols;
END
$$;
