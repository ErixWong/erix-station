-- 0050-messages-cancelled-at.sql —— 用户消息的「删除标记」`messages.cancelled_at`（issue #346）
--
-- 病：用户在 run **起跑前**点停止 ⇒ run 直接终态（`termination.detail='cancelled_before_start'`），
--   但那句用户输入已经**在 POST 事务里**写进 `messages` 并进过账本（`sessions.js#appendUserInputTurn`，
--   dedupKey `<sessionId>:input:<messageId>`）。下一次 run 组装上文时这条请求**照样在场**，
--   模型就把它当「还没做的待办」重做一遍（真机标本：`sleep 240` 被重跑，白烧一次 run）。
--
-- 为什么是「标记」而不是「删行」（用户裁决，也是这里唯一说得通的形状）：
--   `messages` 行**不能删**——#502 之后 `content` 大多是空锚点行（实测 578 行里 484 行为空），
--   用户正文只在 `transcript_rounds` 账本里，而对话流 DTO 的 user 气泡要靠 `messages` 行做锚点
--   （`sessions.js:445` 那条投影 SQL）。删行的后果是 UI 上那句话凭空消失 = 用户的资产被我们吃掉。
--   所以：行留下、给一个「这条没被执行」的标记，读侧分两条路各取所需——
--     * **引擎侧**（`transcript-store.js#readRoundRows`）过滤掉被标记的 `:input:` 轮 ⇒ 模型的上文里
--       这次请求从未发生 ⇒ 不会再当待办重做（本单要修的就是这个）。
--     * **界面侧**（对话流 DTO）不过滤，只带 `cancelled: true` ⇒ 人仍然看得见自己说过什么。
--   同一个标记、两条 SQL、两种可见性：这是能做到「引擎看不到、界面看得见」的最小机制。
--
-- 语义：
--   * `NULL` = 正常（未取消）；非空 = 已打删除标记，值为打标记的时刻。
--   * 只在「queued 且未被领走 ⇒ 直接终态」这一条取消路径写（`sessions.js` stopSession 第 1 步的同一
--     事务）；`running → cancelling` 那条属 #278，本单不碰。写侧带 `cancelled_at IS NULL` ⇒ 幂等，
--     重复点停止不会把时间戳刷成新值。
--   * 不写 CHECK、不回填存量行：存量行一律 `NULL` = 历史行为逐字不变（老会话不会因为上线而多出一条
--     「已取消」，因为它们本来就没被打过标记）。
--
-- 单文件约定（`deploy/migrations/README.md`）：幂等可整体重放（`ADD COLUMN IF NOT EXISTS` ⇒ 重复执行零变化）、
--   **自己不写 `BEGIN/COMMIT`**（事务边界归 runner）、`SET lock_timeout` 照 0016 的纪律；
--   末尾 DO 块**只读**，打印重放证据（`cancelled_at IS NULL` 是绝大多数行的正常态 ⇒ NOTICE，不是 EXCEPTION）。

SET lock_timeout = '5s';
SET statement_timeout = '120s';

ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;

-- 重放证据（只读）：未打标记 = 正常消息；只有「起跑前取消」那一条路径会产生非空值。
DO $do$
DECLARE
  total bigint;
  marked bigint;
BEGIN
  SELECT count(*) INTO total FROM messages;
  SELECT count(*) INTO marked FROM messages WHERE cancelled_at IS NOT NULL;
  RAISE NOTICE '0050: messages 总数=%，带删除标记(cancelled_at 非空)=%（其余为正常消息）', total, marked;
END $do$;
