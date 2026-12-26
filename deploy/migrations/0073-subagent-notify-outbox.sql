-- 0073-subagent-notify-outbox.sql —— 后台子 run 终态通知 outbox（issue #1303 T10，M2）
--
-- 背景：`delegate` 到今天只有**前台**语义（父 run 阻塞等子）。M2 引入 background：父不等子，子在自己的
--   run 里终态。终态那一刻父很可能还在跑（甚至正在跑别的工具），于是「子做完了」这件事必须**先落库**、
--   等父空了再由平台合成一个 run 把通知喂给模型——这就是本表：一条 = 「某个子 run 的终态，还没告诉它的父会话」。
--   为什么不在子的终态里直接起 run：那一时刻父会话极可能正持有活跃 run，`runs_one_active_per_session`
--   （唯一索引）会把它顶成一次 409，而这次通知就永久丢了（没有下一次终态会来捞它）。
--
-- 为什么是**独立表**，而不是复用 `queued_inputs`（评审口径，写在这里免得下一个人再问一遍）：
--   ① `queued_inputs.kind` 白名单只有 `steer` / `follow_up` 两值，且两值都是**用户说的话**——
--      本表装的是**平台产出的事件**，混进去要么改白名单（污染用户输入的形状），要么骗过校验；
--   ② 队列只在「正常终态」投递（`queued-inputs.js` 的 `NORMAL_END_REASONS`），而子的终态**正是**
--      要通知父的场合，其中一半是 failed / lease_expired——投不出去的那一半才是最需要通知的；
--   ③ 队列会原样出现在会话界面的「等待发送」区（#799 的 `delivered` 帧语义是「那句话是用户说的」），
--      把子输出画成用户气泡是假话。
--
-- 语义（一条 = 一次子终态）：
--   ① `child_run_id uuid PRIMARY KEY REFERENCES runs (id) ON DELETE CASCADE`：**主键就是子 run**。
--      这条是本表存在的关键——子的终态产出点有七处（报终态 U2、reaper 两分支、release 两分支、
--      `stopSession` 级联、`compensateAbandonedChildRun`），同一次终态被两条通路各走一遍是**常态**
--      （reaper 与迟到的 U2 会撞）。用 run id 当主键 ⇒ 「同事务写一条」天然幂等（`ON CONFLICT DO NOTHING`），
--      不需要另设幂等台账，也不可能出现「同一个子的终态被投两次」。`ON DELETE CASCADE`：注销子 run
--      连带它的通知，留着没人读的通知是垃圾。
--   ② `child_session_id` / `parent_session_id`：两个都是 `chat_sessions` 的会话。投递闸门问的是
--      **父会话空不空**，所以「按父取待投」是本表的主查询，索引就建在它上面（部分索引，只装 pending）。
--      ⚠ 不把 `parent_session_id` 从 `chat_sessions.parent_session_id` 现推：子会话可能被删/被归档，
--      而通知必须还能投出去——落库那一刻的父会话 id 是**事实**，事后推导是**猜测**。
--   ③ `parent_run_id`：派生这个子的那次父 run（可能为 NULL：老数据/异常路径）。落库它是为了让
--      「这条通知是哪一次派生活儿的」可审计，也是将来做「同一父 run 的重投」的锚点；不参与闸门判定。
--   ④ `status` 四值：`pending`（待投）→ `delivering`（已 CAS 认领、正在建 synthetic run）→
--      `delivered`（已起 run）；`discarded` 是**用户意图**的终态（停父 / 归档 / 下线），不是失败。
--      认领要 CAS 而不是直接改：认领与建 run 跨两次提交（`postMessage` 自开事务并锁 `chat_sessions`，
--      同事务内调它会自锁），中间崩一次那条就停在 `delivering`——读侧用 `claimed_at` 过期重认领捞回来
--      （与 `queued_inputs.CLAIM_STALE_MS` 同一形状，本站第三处同型租约）。
--   ⑤ `outcome jsonb`：**终态摘要**，不是子的全部输出。落库时只装「状态 / termination.reason /
--      错误码 / 错误摘要」——终态那一刻这些值就在手上，而子的正文要去 transcript 里读，
--      把一个可能几百 KB 的正文抄进 outbox 是把事件日志当数据存。正文由投递侧现读现截。
--      `CHECK (jsonb_typeof(outcome) = 'object')`：与 0071 同一分层——枚举在应用侧白名单，
--      DB 只保证形状，否则「库里脏值 ⇒ 读侧回落」这条判据在真机上永远走不到。
--   ⑥ `delivered_run_id` / `delivered_at`：投递结果。`delivered_run_id` 指向那个 synthetic run，
--      「这条通知变成了哪次 run」必须可回答，否则界面上一切都无从解释。
--
-- 数据处置：**零存量数据**（新表），不回填、不改任何既有列。回滚：
--   `DROP TABLE IF EXISTS subagent_run_notifications;`——它只是「还没送达的消息」，删掉的后果是
--   后台子的终态不再自动通知父（用户自己看子会话），不损坏任何既有账目。⚠ 回滚前**必须**先回滚代码：
--   新代码的终态产出点会向本表写行，表没了那些写入会响亮失败（写侧不吞异常，同 #1302 的口径）。
--   两处加列的可回滚面：`ALTER TABLE runs DROP COLUMN IF EXISTS background;`
--   `ALTER TABLE chat_sessions DROP COLUMN IF EXISTS notify_blocked_at;`——两者都是 additive，
--   默认值 `false` / `NULL` 对旧代码透明（旧代码不读它们），所以可以先回滚列再回滚代码而不撞 NOT NULL。
--
-- 身份：本迁移由**迁移身份** `station_platform` 执行（DDL，表的 owner）；运行身份 `station_portal`
--   只有最小 DML 权限（口径见 `deploy/migrations/README.md`「Migration identity = station_platform
--   (DDL, the table owner); runtime identity = station_portal (minimal DML)」）。新建表/索引会自动拿到
--   `station_portal` 的 DML GRANT（README 里那条 baseline 口径），所以这里**不发** GRANT，同 0070/0071。
--
-- ⚠ 冻结的 baseline `docs/data/schema.sql` **不含本表**，也不得回写（见 `docs/data/model.md` §1.54）。
--
-- 登记：`docs/data/model.md` §1.54 / `docs/design/subagent-sessions.md` §14。

CREATE TABLE IF NOT EXISTS subagent_run_notifications (
  child_run_id    uuid PRIMARY KEY REFERENCES runs (id) ON DELETE CASCADE,
  child_session_id uuid NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE,
  parent_session_id uuid NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE,
  parent_run_id   uuid REFERENCES runs (id) ON DELETE SET NULL,
  status          text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'delivering', 'delivered', 'discarded')),
  outcome         jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(outcome) = 'object'),
  claimed_at      timestamptz,
  -- 本次投递的边界 nonce（评审二轮 HIGH-2）。为什么必须是**列**而不是每次现生成：幂等键由本批
  --   child_run_ids 确定性派生，而 prompt 里带着 nonce——每次现生成就是「同键不同内容」，站内幂等
  --   台账会报 idempotency_key_reuse，崩溃后重投永远投不出去（正是本表要解决的窗口）。认领时写一次、
  --   重领复用（COALESCE），于是同一批重投算出逐字相同的 prompt 与哈希 ⇒ 命中回放、拿回同一个 run。
  --   长度上下界是让「伪造/空串」响亮失败；随机性来自 gen_random_uuid()，子输出猜不到 ⇒ 边界不可伪造。
  delivery_nonce  text CHECK (delivery_nonce IS NULL OR char_length(delivery_nonce) BETWEEN 8 AND 64),
  delivered_run_id uuid REFERENCES runs (id) ON DELETE SET NULL,
  delivered_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- 主查询的形状：「某个父会话的待投通知，按落库先后」。部分索引：已投递/已丢弃的行不再参与投递，
-- 而本表只会随子 run 数量单调增长——不做成部分索引，这张表最终会退化成每次终态都全表扫。
-- ⚠ 谓词含 `delivering`（评审 P1-2）：投递器要能把「认领了但过期」的行**重新选出来**（崩溃/并发
-- 留在那一态的行没人捞就是永久堆压），只索引 `pending` 会让那条重认领路径永远走不到索引。
CREATE INDEX IF NOT EXISTS subagent_run_notifications_pending_idx
  ON subagent_run_notifications (parent_session_id, created_at)
  WHERE status IN ('pending', 'delivering');

-- 周期扫的「最旧优先」要跨父会话按 created_at 取前 N（评审三轮 MEDIUM-6）：上面那条索引以父开头，
--   跨父聚合只能逐父扫；这一条以 created_at 开头，让「哪些父最久没投」这类查询的谓词走索引扫描；
--   注意 `GROUP BY parent_session_id ORDER BY MIN(created_at)` 仍是先聚合再排序，索引不交出这个序。
--   谓词与投递侧同一条（pending + 过期 delivering 都要装得下，理由同上）。
CREATE INDEX IF NOT EXISTS subagent_run_notifications_open_created_idx
  ON subagent_run_notifications (created_at)
  WHERE status IN ('pending', 'delivering');

-- ── 投递批次（评审三轮 HIGH-2）：幂等要跨崩溃稳定，光锁 nonce 不够 ────────────────────────
--   上一轮只把 nonce 落库，但「这一批包含哪些成员」与「组装好的 prompt」仍每次现算，于是：
--     ① 成员集合会变：A 已 postMessage 提交、进程在标 delivered 之前崩，重试前子 B 又落一条 pending
--        ⇒ 键从 key(A) 变成 key(A,B) ⇒ 台账回放失效 ⇒ A 被通知第二遍；
--     ② prompt 会变：`title` 是会话表里可改的字段（用户在子会话里改名、模型自己改题都会动它），
--        同键不同体 ⇒ `idempotency_key_reuse`（这条恰恰是上一轮用来解释 nonce 的那句话）；
--     ③ 认领批次可能混着不同期的 nonce（`UPDATE ... RETURNING` 不保证顺序）。
--   所以首次认领时把「批次身份 + 成员（成员就是带上这个 batch id 的行）+ 幂等键 + 组装好的正文」**一次写死**，
--   重试只认库里那一份：新入队的 B 不在这批里，它另起下一批。投递成功/丢弃后清空（不留陈旧定义）。
--   三列都 nullable ⇒ 旧行不写就是「未定批」，投递器会当新批次处理（additive）。
ALTER TABLE subagent_run_notifications ADD COLUMN IF NOT EXISTS delivery_batch_id uuid;
ALTER TABLE subagent_run_notifications ADD COLUMN IF NOT EXISTS delivery_key text;
ALTER TABLE subagent_run_notifications ADD COLUMN IF NOT EXISTS delivery_prompt text;
COMMENT ON COLUMN subagent_run_notifications.delivery_batch_id IS
  '本次投递批次的身份：认领前一步的「定批」语句与成员、幂等键、正文同一条 UPDATE 写入（成员 = 带上此 id 的行）；重投按它取回同一批，投递结束清空';
COMMENT ON COLUMN subagent_run_notifications.delivery_key IS
  '本批的幂等键（由成员集合派生）：与 delivery_prompt 同一条语句写死 ⇒ 键与正文跨崩溃一致，重投命中回放而不是 idempotency_key_reuse';
COMMENT ON COLUMN subagent_run_notifications.delivery_prompt IS
  '本批组装好的 prompt 正文：重投用库里这一份，不再重读子正文与可改的会话标题';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM subagent_run_notifications
              WHERE delivery_key IS NOT NULL AND delivery_prompt IS NULL) THEN
    RAISE EXCEPTION '0073: 投递批次定义不完整（有 delivery_key 却没 delivery_prompt），重投无法逐字复原';
  END IF;
END $$;

-- 反向核对（写侧的丢弃路径按父会话整体置 discarded，父会话删除也要连带）：
-- 上面 `parent_session_id REFERENCES chat_sessions (id) ON DELETE CASCADE` 已覆盖删除；
-- 丢弃是 UPDATE，走 `..._pending_idx`（同一谓词）。

-- ── 两处 additive 加列（评审 P1-1 / P1-3）─────────────────────────────────
-- `runs.background`：**这个 run 是不是「后台子」**。跨 PR 契约（#1322 T9）：runner 把 `background`
--   透传进 `POST /api/internal/subagent-sessions` 体（前台 `delegate` 不传/false，后台传 true），
--   portal 把它落到**子 run 行**上。为什么必须落列而不是「按 trigger_kind 判」：前台子与后台子的
--   `trigger_kind` 都是 `subagent`（0070），前台子的结果本来就在父 run 的 `delegate` 工具结果里，
--   再通知一次就是让模型把同一件事讲两遍（评审 P1-1）。
--   默认 `false` 是契约：旧 runner 不发这个键 ⇒ 行为逐字等于今天（不通知），NOT NULL 让「没表意」
--   与「表意为前台」在库里同值，不需要三态判断。
ALTER TABLE runs ADD COLUMN IF NOT EXISTS background boolean NOT NULL DEFAULT false;
DO $$
BEGIN
  -- 形状校验要连**类型**一起看（评审小项 7）：只查存在性会放过「被手改成 text」这种漂移——
  --   应用侧按布尔读写（`r.background = true`），text 列会在真库里报 operator does not exist。
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_name = 'runs' AND column_name = 'background'
                    AND data_type = 'boolean'
                    AND is_nullable = 'NO' AND column_default = 'false') THEN
    RAISE EXCEPTION '0073: runs.background 漂移（应为 boolean NOT NULL DEFAULT false）';
  END IF;
END $$;

-- `chat_sessions.notify_blocked_at`：**用户已经叫停/归档/下线这个会话**的持久事实（评审 P1-3）。
--   为什么不能只看 `chat_sessions.status`：停父不改变会话状态（会话还 `active`，用户随时能再发），
--   而「停掉的父」与「正在跑的父」在 `status` 上同值 ⇒ 子后被 reaper 收敛成终态时，写侧看不出父已被
--   停住，又会插一条 pending，下一拍给一个用户刚停住的会话起 synthetic run（正是判据「停父后零新 run」要挡的）。
--   写入点：`stopSession` / `archiveSession` / 下线，各自与那两个动作**同事务**；清空点：用户又发了一条
--   消息（`postMessage`）⇒ 这个会话重新活着，之后的后台子终态又该通知它。
--   `NULL` = 未阻塞（默认，旧数据全部如此）⇒ 旧代码不读它，additive。
ALTER TABLE chat_sessions ADD COLUMN IF NOT EXISTS notify_blocked_at timestamptz;
-- 同上：连类型与可空性一起校验。可空是刻意的（`NULL` = 未阻塞，旧数据零改写）；类型必须是
--   timestamptz——写侧用 `now()` 写、投递器用 `IS NULL` 判，漂成 text 就永远判不出「已阻塞」。
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_name = 'chat_sessions' AND column_name = 'notify_blocked_at'
                    AND data_type = 'timestamp with time zone'
                    AND is_nullable = 'YES') THEN
    RAISE EXCEPTION '0073: chat_sessions.notify_blocked_at 漂移（应为 timestamptz 可空）';
  END IF;
END $$;

-- 重放证据（纯读）：第二遍应与第一遍一致（本迁移不动数据）。
DO $$
DECLARE has_tbl boolean; has_pk boolean; has_fk boolean; has_idx boolean; n bigint;
BEGIN
  SELECT EXISTS (SELECT 1 FROM information_schema.tables
                  WHERE table_schema = 'public' AND table_name = 'subagent_run_notifications') INTO has_tbl;
  SELECT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'subagent_run_notifications'::regclass AND contype = 'p') INTO has_pk;
  SELECT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'subagent_run_notifications'::regclass AND contype = 'f') INTO has_fk;
  SELECT EXISTS (SELECT 1 FROM pg_indexes
                  WHERE tablename = 'subagent_run_notifications'
                    AND indexname = 'subagent_run_notifications_pending_idx') INTO has_idx;
  SELECT COUNT(*) INTO n FROM subagent_run_notifications;
  RAISE NOTICE '0073: subagent_run_notifications 存在 = % / 主键(=child_run_id) = % / FK = % / pending 索引 = % / 通知 % 行',
    has_tbl, has_pk, has_fk, has_idx, n;
  RAISE NOTICE '0073: runs.background = % / chat_sessions.notify_blocked_at = % / delivery_nonce = %',
    EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'runs' AND column_name = 'background'),
    EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'chat_sessions' AND column_name = 'notify_blocked_at'),
    EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_name = 'subagent_run_notifications' AND column_name = 'delivery_nonce');
END $$;
