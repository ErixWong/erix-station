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
--      这条是本表存在的关键——子的终态产出点有六处（报终态 U2、reaper 两分支、release 两分支、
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
--
-- 身份：表/索引属 station_portal，由 `station_portal` 角色执行本迁移（口径见 `deploy/migrations/README.md`
--   「迁移身份」），GRANT 口径同 0070/0071。
--
-- ⚠ 冻结的 baseline `docs/data/schema.sql` **不含本表**，也不得回写（见 `docs/data/model.md` §1.54）。
--
-- 登记：`docs/data/model.md` §1.54 / `docs/design/subagent-sessions.md` §13。

CREATE TABLE IF NOT EXISTS subagent_run_notifications (
  child_run_id    uuid PRIMARY KEY REFERENCES runs (id) ON DELETE CASCADE,
  child_session_id uuid NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE,
  parent_session_id uuid NOT NULL REFERENCES chat_sessions (id) ON DELETE CASCADE,
  parent_run_id   uuid REFERENCES runs (id) ON DELETE SET NULL,
  status          text NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'delivering', 'delivered', 'discarded')),
  outcome         jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(outcome) = 'object'),
  claimed_at      timestamptz,
  delivered_run_id uuid REFERENCES runs (id) ON DELETE SET NULL,
  delivered_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);

-- 主查询的形状：「某个父会话的待投通知，按落库先后」。部分索引：已投递/已丢弃的行不再参与投递，
-- 而本表只会随子 run 数量单调增长——不做成部分索引，这张表最终会退化成每次终态都全表扫。
CREATE INDEX IF NOT EXISTS subagent_run_notifications_pending_idx
  ON subagent_run_notifications (parent_session_id, created_at)
  WHERE status = 'pending';

-- 反向核对（写侧的丢弃路径按父会话整体置 discarded，父会话删除也要连带）：
-- 上面 `parent_session_id REFERENCES chat_sessions (id) ON DELETE CASCADE` 已覆盖删除；
-- 丢弃是 UPDATE，走 `..._pending_idx`（同一谓词）。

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
END $$;
