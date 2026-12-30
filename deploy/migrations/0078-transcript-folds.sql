-- 0078-transcript-folds
--
-- issue #1347 切片 C（erix-agent 0.44）：折叠事实升为**独立事实通道** —— 新表 `transcript_folds`。
--
-- 为什么是**独立表**：erix-agent 0.44（上游 #1284 阶段 3-d）起，轮记录里那份 `foldedFacts` 已**停写**
-- （设计稿 §2.2 停写清单），「这次折叠留下了什么」只剩 `folds` 通道一份事实。引擎的
-- `appendFold` / `loadFolds` 两个可选方法（`src/store/transcript-core.js`）要求宿主给出这张表；
-- 缺任一端引擎会回落轮记录并 emit `store_folds_channel_absent`。本站补上即接通。
--
-- 列集合 = 上游 `src/store/folds.js#FOLD_RECORD_COLUMNS` 的**十二列**，逐字对齐、**没有 origin 列**
-- （也没有 source / strategy —— 0.44 的折叠记录里没有来源三键，读侧投影不得伪造它们）：
--   runId(=transcript_key)、seq、foldId、cutRound、cutMsgSeq、fromRound、rounds、
--   title、description、tokensBefore、tokensAfter、createdAt。
-- `description` 是**正文本体**（2026-12-30 裁决 #1289：正文就存 `description` 列，读侧直接读，不重算）；
-- 旧机械折行首行的哨兵由读侧剥（见 `portal/src/transcript-folds.js`），写侧原样保真。
--
-- `seq` 口径（与上游 `appendFold` 逐字一致）：store 在**同一临界区**里读「通道 ∪ 轮记录 foldedFacts」
-- 合并集播种、按 `foldId` 幂等（同 foldId 已入账 ⇒ 返回既有行、不新增）、否则取合并集最大 `seq + 1`
-- 严格递增。⇒ 本表**不参与** rounds/messages/events 的跨三表 `append_seq`（上游只给那三表分配），
-- `loadFolds` 按本表 `seq` 升序即可 ⇒ **不设 append_seq 列**，保持简单。
--
-- 纯新建表：不动 `transcript_rounds` / `messages` / `events` 一个字节；baseline
-- （`docs/data/schema.sql`）冻结不回写（本表只走增量迁移）。幂等：`IF NOT EXISTS` + 部分唯一索引。

-- 折叠通道主表：一折一行，幂等键 `fold_id`（部分唯一），排序键 `seq`。
CREATE TABLE IF NOT EXISTS transcript_folds (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    -- transcript_key = runId / sessionId（与轮账本、messages/events 通道同一把键）。
    transcript_key text NOT NULL,
    -- store 分配的序号：>0、同 key 内唯一且严格递增。调用方给了也不信（store 侧覆盖）。
    seq            integer NOT NULL CHECK (seq > 0),
    -- 幂等身份：可空（无 foldId 的折叠走「最大 seq + 1」）；非空时同 key 内唯一。
    fold_id        text,
    -- 切点轮（本折切在哪一轮）与切点消息序号；区间两列 from_round / rounds 表达「这一折吃了哪些轮」
    -- （单看切点表达不了，见上游 folds.js 261128-13 注释）。
    cut_round      integer,
    cut_msg_seq    integer,
    from_round     integer,
    rounds         integer,
    -- 模型给的标题（可空 = 模型没给，不是空串）；description 是正文本体（读侧哨兵剥行）。
    title          text,
    description    text,
    -- 折叠前后 token 观测（可空 = 结构性没有，不伪造）。
    tokens_before  integer,
    tokens_after   integer,
    -- ISO 字符串**原样保真**（text 列，不 timestamptz 化 —— 与轮记录 created_at 同口径，不猜时钟）。
    created_at     text,
    -- 未知顶层键收纳（与 messages/events 同口径；保留键 `extra` 由写侧守卫拒绝）。
    extra          jsonb NOT NULL DEFAULT '{}'::jsonb
);

-- 幂等与播种的两把尺：
--   · (transcript_key, seq) 唯一 = seq 分配器「同 key 内严格递增不撞」的 DB 兜底；
--   · (transcript_key, fold_id) WHERE fold_id IS NOT NULL = 同 foldId 幂等的唯一性来源
--     （写侧 ON CONFLICT DO NOTHING + 重读，不裸抛 23505）。
CREATE UNIQUE INDEX IF NOT EXISTS transcript_folds_key_seq_uq
    ON transcript_folds (transcript_key, seq);
CREATE UNIQUE INDEX IF NOT EXISTS transcript_folds_key_fold_id_uq
    ON transcript_folds (transcript_key, fold_id) WHERE fold_id IS NOT NULL;
-- loadFolds 读口：按 key 取全部行、seq 升序。
CREATE INDEX IF NOT EXISTS transcript_folds_key_seq_idx
    ON transcript_folds (transcript_key, seq);

COMMENT ON TABLE transcript_folds IS
    'erix-agent 0.44 折叠事实独立通道（issue #1347 切片 C）：十二列（无来源三键），'
    || 'seq 由 store 在通道∪轮记录 foldedFacts 合并集上按 foldId 幂等 + 最大 seq+1 严格递增分配；'
    || '不参与跨三表落盘序（自成一序），loadFolds 按本表 seq 升序。';
