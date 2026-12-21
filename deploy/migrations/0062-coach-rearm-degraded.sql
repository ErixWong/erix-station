-- 0062-coach-rearm-degraded.sql —— 一次性重开「因网关不可达被自动关」的 coach 存量行（issue #1207）
--
-- 病灶（issue #1204／PR #1205 修的是代码）：coach 判官取网关地址走错了地址（portal 容器内只有
--   `llmGatewayAdminUrl ?? llmGatewayUrl` 的后者不可达）⇒ 判官每次判定都失败。连续 2 次失败
--   ⇒ 自动关（`disabled_reason = 'degraded'`），而候选查询只选 `enabled = true` 的行
--   ⇒ 代码修好之后这些存量行**不会自己活过来**，用户得逐会话手动重开。本迁移照 0020
--   （纯数据修复）的先例，把这些存量行**一次性重开**。
--
-- 口径（本文件只做这一件事）：
--   * 只碰 `last_error = 'llm_upstream_failed'`（网关不可达类的**错误码**，正是本 bug 的产物）；
--     `no_llm_binding` 等**配置缺失类一律不碰**（不写进任何 WHERE）——那是真的没配 LLM 绑定，
--     重开只会立刻再失败、再烧掉两次判定。
--   * `degraded` 仍是**硬状态**、状态机一条不改：连续 2 次失败照样自动关。本迁移只是一次性
--     重开存量行，**不是**「自动重试」。
--   * `last_error` **不擦**（保留历史事实：这一行当初为什么被关）；`nudged_day_count` 不动。
--   * 此后新产生的 `degraded` 行由用户在界面上重新打开
--     （`PUT /api/sessions/:id/coach {enabled:true}` 清 `disabled_reason` + `nudge_count` 归零）。
--   * 幂等可重放：第一条 UPDATE 跑完 `enabled` 即变 true ⇒ 第二次跑命中 0 行；第二条跑完
--     `fail_count` 归零 ⇒ `fail_count > 0` 恒假、同样命中 0 行。末尾只读 DO 块打印重放证据。
--   * 纯数据修复：**无 DDL**，因此冻结 baseline `docs/data/schema.sql` 一字节不改（sha256 有闸）。
--   * 不写顶层 BEGIN/COMMIT（事务边界归 migrate.js runner）。
--   * 超时纪律（deploy/migrations/README.md「单文件约定」）：数据迁移必须显式 `SET lock_timeout` /
--     `SET statement_timeout`。第一条 UPDATE 的 `enabled = false` 谓词不被部分索引
--     `session_coach_enabled_idx`（`WHERE enabled`）覆盖 ⇒ 可能全表扫；拿不到锁就放弃整次迁移（可重放），
--     不要排长队把读侧一起堵住。用 `SET LOCAL`：只在 runner 的事务里生效，不泄漏到连接池的后续语句。
--   * `session_coach` 有 `CHECK ((enabled) = (disabled_reason IS NULL))` ⇒ 第一条同时改
--     `enabled` 与 `disabled_reason` 才满足该约束（关 ⇒ 必有原因，开 ⇒ 必无原因）。

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '120s';

UPDATE session_coach
   SET enabled = true,
       disabled_reason = NULL,
       nudge_count = 0,
       fail_count = 0,
       ticked_at = now(),
       updated_at = now()
 WHERE enabled = false
   AND disabled_reason = 'degraded'
   AND last_error = 'llm_upstream_failed';

UPDATE session_coach
   SET fail_count = 0,
       updated_at = now()
 WHERE enabled = true
   AND last_error = 'llm_upstream_failed'
   AND fail_count > 0;

-- 重放证据（只读）：打印「仍该重开却还关着」与「仍带 fail_count」的行数，以及当前 degraded 行数。
-- 第二遍重放时前两个必为 0，这就是幂等的可观测证据（不是 EXCEPTION：0 条是正常终态）。
DO $do$
DECLARE
  still_off bigint;
  still_fail bigint;
  degraded_total bigint;
BEGIN
  SELECT count(*) INTO still_off
    FROM session_coach
   WHERE enabled = false
     AND disabled_reason = 'degraded'
     AND last_error = 'llm_upstream_failed';
  SELECT count(*) INTO still_fail
    FROM session_coach
   WHERE enabled = true
     AND last_error = 'llm_upstream_failed'
     AND fail_count > 0;
  SELECT count(*) INTO degraded_total
    FROM session_coach
   WHERE disabled_reason = 'degraded';
  RAISE NOTICE '0062: 仍关且 last_error=llm_upstream_failed 的行=% 条；仍带 fail_count 的网关错误行=% 条；当前 degraded 行合计=% 条',
    still_off, still_fail, degraded_total;
END
$do$;
