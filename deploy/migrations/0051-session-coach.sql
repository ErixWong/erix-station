-- 0051-session-coach.sql —— 会话级教练状态表 `session_coach`（issue #974）
--
-- 干什么：进度教练（会话空闲时让独立判官看一眼「还差什么」，还差就把下一步投回会话）。
--   一行一会话，且只在用户**第一次打开开关时**创建（没有行 ⇒ 所有读侧按「关」处理）。
--   形状照 `queued_inputs`（`deploy/migrations/0024-queued-inputs.sql`）。
--
-- 为什么是「可选的一行」而不是给 `chat_sessions` 加列（设计稿 §3）：
--   * baseline 冻结（`deploy/migrations/README.md`）：会话固有属性才进 `chat_sessions`，
--     而教练是**可选状态**，不该污染那张大表。
--   * 「没有行 = 关」而不是「每会话一行 + 一个『从没开过』的 disabled_reason」：
--     后者要么回填存量、要么新造一个撒谎的枚举值，且候选查询要扫全表再过滤。
--     真正的状态在 `enabled` / `disabled_reason` / `judging_at` 上，与行存在性无关。
--   * `CHECK ((enabled) = (disabled_reason IS NULL))`：开 ⇒ 必无原因，关 ⇒ 必有原因；
--     两个方向都能表达，且「既没开又没原因」这种初始态不可表示。
--
-- 为什么时间戳有四个（ticked_at / checked_at / nudged_at / judging_at）：它们是四件事，混用会误报——
--   * `ticked_at`  = 调度水位线：循环最近一次**评估**过它（每拍都写，含被闸门挡下的拍）；
--     健康判定看它（`now - ticked_at > 3 × 60s` ⇒ 循环没在跑）。
--   * `checked_at` = 判定水位线：最后一次**成功判出结果**（正常等 20 分钟的会话它可能很旧，别拿它判健康）。
--   * `nudged_at`  = 最后一次真的投了督促。
--   * `judging_at` = 单飞租约：正在判定（TTL 5 分钟，手动/自动共用一把锁）。
--   间隔闸用 `runs.ended_at`（会话「距上次真停下多久」的事实），不看任何一个 coach 时间戳。
--
-- 为什么日上限自己记 `nudged_day` / `nudged_day_count`（UTC+8 的桶）：
--   `trigger_kind='synthetic'` 的 run 里混着宏、审查、教练督促，数 `runs` 数不出归属；
--   跨日归零与自增在一条 UPDATE 里做（`CASE WHEN nudged_day = $today THEN +1 ELSE 1`）。
--
-- 单文件约定（`deploy/migrations/README.md`）：幂等可整体重放（`CREATE ... IF NOT EXISTS` ⇒ 重复执行零变化）、
--   **自己不写 `BEGIN/COMMIT`**（事务边界归 runner）、`SET lock_timeout` 照 0016 的纪律、**不写 GRANT**
--   （默认权限已覆盖）；末尾 DO 块**只读**，打印重放证据。

SET lock_timeout = '5s';
SET statement_timeout = '120s';

CREATE TABLE IF NOT EXISTS session_coach (
  session_id       uuid PRIMARY KEY REFERENCES chat_sessions (id) ON DELETE CASCADE,
  enabled          boolean NOT NULL,
  interval_ms      integer NOT NULL DEFAULT 1200000
                   CHECK (interval_ms BETWEEN 300000 AND 14400000),
  nudge_count      integer NOT NULL DEFAULT 0,
  fail_count       integer NOT NULL DEFAULT 0,
  ticked_at        timestamptz,
  checked_at       timestamptz,
  nudged_at        timestamptz,
  judging_at       timestamptz,
  nudged_day       date,
  nudged_day_count integer NOT NULL DEFAULT 0,
  last_verdict     text CHECK (last_verdict IN ('done','continue','blocked','unclassified')),
  last_advice      text,
  last_error       text,
  disabled_reason  text CHECK (disabled_reason IN
                     ('user_off','done','blocked','escalated','user_stop','degraded','archived')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CHECK ((enabled) = (disabled_reason IS NULL))
);
CREATE INDEX IF NOT EXISTS session_coach_enabled_idx ON session_coach (enabled) WHERE enabled;

-- 重放证据（只读）：开着的行 = 已武装的教练；关着的行 = 有原因（disabled_reason 非空），二者互斥。
DO $do$
DECLARE
  total bigint;
  on_cnt bigint;
  off_cnt bigint;
BEGIN
  SELECT count(*) INTO total FROM session_coach;
  SELECT count(*) INTO on_cnt FROM session_coach WHERE enabled;
  SELECT count(*) INTO off_cnt FROM session_coach WHERE NOT enabled;
  RAISE NOTICE '0051: session_coach 总数=%，开(enabled)=%，关(disabled_reason 非空)=%', total, on_cnt, off_cnt;
END $do$;
