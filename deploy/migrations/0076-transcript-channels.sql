-- 0076-transcript-channels.sql —— events / messages 两条必需 transcript 通道（issue #1347 切片 A）
--
-- 要解决的问题：erix-agent 0.42–0.44（上游 issue #1255 / #1270 / #1281）把 **events** 与 **messages**
-- 两条通道升成 `TranscriptStore` 的**必需**面：契约套件（`node_modules/erix-agent/test/contract/
-- transcript-store.js`）的必需 6 方法 = `appendRound` / `load` / `appendEvent` / `loadEvents` /
-- `appendMessage` / `loadMessages`，并额外钉「events 四格 / messages 五格必须真跑过」。本站只有轮通道
-- ⇒ 升级后引擎要么当场缺方法、要么每次落账都少一条通道。本迁移把这两条通道落成**独立新表**。
--
-- 为什么是**新表**而不是给 `transcript_rounds` 加 `kind` 列（与 0038 同一条论证，此处只留结论）：
--   ① 契约要求「event 行**绝不进** `load()` / `loadRawRows()` / `listRecoveryRows()`」、「messages 行
--      只在 `loadMessages()` 里出现」——独立表里这些不变量**结构性成立**，同表加列就得靠「每条读点都记得
--      加谓词」的纪律，漏一条就静默污染模型上下文（0038 已为恢复行写过同一条理由）；
--   ② 幂等键不同：轮通道是 `(transcript_key, dedup_key)`、messages 是 `(transcript_key, round, seq)`
--      外加 `ext_id` 这条**第二唯一键**、events 是 `(transcript_key, event_key)`；同表只能把三套唯一约束
--      挤成部分索引，冲突判据也跟着散开；
--   ③ 读侧投影（`mergeMessageChannelRows` 口径）在**读侧**把 messages 行物化成旧 `kind:"message"` 行再
--      与轮记录合并 ⇒ 落盘分表、读出合流，旧账本（只有轮行）逐字不变。
--
-- `append_seq` 必须**跨三张表单调**（#1347 判据）：读侧合并的定序口径是「持久化追加序」，而 messages 行
-- 与轮载体行的相对顺序正是崩溃现场能否复原的关键（上游 `mergeMessageChannelRows` 的落位口径要拿通道的
-- `append_seq` 参与排序）。因此本迁移**复用 0016 那条全局序列** `transcript_rounds_append_seq_seq`
-- 作为两张新表 `append_seq` 的默认值来源：
--   · 存量 `transcript_rounds.append_seq` 一个都不动（不重编号、不换序列、不回填）；
--   · 新写入的轮行 / message 行 / event 行从同一条序列取号 ⇒ 三通道之间天然严格单调，取号即落盘序；
--   · 序列属主仍是 `transcript_rounds.append_seq`（0016），两张新表只是它的**第二个与第三个消费者**：
--     列不 `OWNED BY`，随新表 DROP 也不会把序列带走；只要轮账本还在（切片 B 也不删它），序列就在。
--
-- 形状（写侧校验与幂等口径都在 `portal/src/transcript-channels.js`，依据上游契约文档 §Event channel /
-- §Messages channel 与 `src/store/message-rows.js`）：
--   · messages：`{round, seq, role, origin, message, extId?, ts?}`；幂等键 `(round, seq)`，`ext_id` 是
--     第二唯一键（宿主给自己的 user 行开幂等锚点）。载荷指纹排除信封字段 `seq` 与 `ts`。
--   · events：`{eventKey, kind, round?, payload?, invocationId?, ts?}`；幂等键 `event_key`；载荷指纹
--     排除 `ts` 与 `invocationId`。
--   · 两张表都只存**原样** JSON（`message` / `payload` 不剥字段、不合成列字段）；行上的**未知顶层字段**
--     存进两表的 `extra jsonb NOT NULL DEFAULT '{}'::jsonb`（评审 #1350 finding 4）：守卫接受它们、
--     载荷指纹也算它们，没地方存 ⇒ 重放时读回少键 ⇒ 假冲突。上游 file 介质存整行 JSON、本来就把它们
--     往返下来 ⇒ `extra` 是本站列式存储与上游保真口径对齐的做法（读回时摊平回行对象）。
--   · `role` / `origin` **不在 DB 上开 CHECK**：那是上游写侧的闭集守卫（越界 ⇒ `appendMessage` 抛
--     `TypeError`），写读都只走本站 writer；把闭集钉进 DB 会让上游日后加一个 kind 就欠一条迁移。
--   · `round` 在 events 表可空（契约明写「没有轮次上下文的事件可以不带」），CHECK 只管「给了就得 ≥ 0」，
--     与轮通道同口径；更强的 `Number.isSafeInteger` 判据在读侧抛，不在 DB 猜。
--   · `created_at` 只是运维可读列（新表带时间戳是本站普通做法，见 baseline `schema.sql` 多张表），
--     **排序真相仍是 `append_seq`**，读侧 ORDER BY 一律不碰 `created_at`。
--
-- 权限：本迁移只建两张新表 + 一条新默认值引用，不建函数、不建视图；新表在 `public` schema，
-- `station_portal` / `station_runner` 的 SELECT/INSERT/UPDATE 与序列 USAGE 由 baseline
-- `schema.sql` §10 的 `ALTER DEFAULT PRIVILEGES` 覆盖（`station_portal` 早已在往
-- `transcript_rounds_append_seq_seq` 取号，USAGE 已在手，不存在漏授）。
--
-- 回滚（expand→contract 的 contract 侧，另单）：`DROP TABLE IF EXISTS transcript_messages;
-- DROP TABLE IF EXISTS transcript_events;` —— 两张表的 `append_seq` 默认值只是**引用**那条共享序列，
-- 删表不会动序列本身；存量轮行的号不受影响。
--
-- 幂等可重放（deploy/migrations/README.md）：全部 `IF NOT EXISTS`，第二遍是零 DDL 空操作；
-- 末尾守卫与证据块都是纯读。`SET LOCAL`（不是 `SET`）：迁移 runner 在单事务里执行，
-- `SET LOCAL` 随事务结束自动失效（照 0033/0034/0073）。

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '20min';

-- ── messages 通道（上游 issue #1270；本站 #1347 切片 A）──
CREATE TABLE IF NOT EXISTS transcript_messages (
  -- 与 `transcript_rounds.transcript_key` 同一把键：session 作用域 store key（= sessionId），
  -- 由上游生成、经 runner `assertSessionKey` 比对后原样传到这里。无外键（与 0038 同口径：
  -- 写入路径不与 session 同事务，键空间由写者校验）。
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  transcript_key text        NOT NULL,
  -- 「一回合的轮次编号」。安全非负整数由写侧校验，这里只挡住负数与越界整数。
  round          integer     NOT NULL CHECK (round >= 0),
  -- 该 message 在本轮内的顺序号；`(round, seq)` 就是这条通道的幂等键。
  seq            integer     NOT NULL CHECK (seq >= 0),
  role           text        NOT NULL,
  -- 声明出来的来源，读侧原样返回（`host/model/tool/engine/judge`；闭集守卫在写侧）。
  origin         text        NOT NULL,
  -- 宿主侧 provider message 对象本体（role 之外还可带 content/toolCalls/modelId/ts，原样落盘）。
  message        jsonb       NOT NULL,
  -- 宿主幂等辅助键（可空）：同 extId 同载荷 ⇒ 幂等跳过，异载荷 ⇒ 冲突。
  -- 长度**不设上限**（评审 #1350 finding 5）：上游契约（`assertMessageRow`）只要求「非空字符串」，
  -- 旧的 `length(ext_id) <= 255` 比契约严 ⇒ 合法写会在 DB 腿被拒 ⇒ 去掉（0076 未合并，直接改）；
  -- 形状（非空串）由写侧守卫当场拒，这里不再叠一重更严的闸。
  ext_id         text,
  ts             text,
  -- 未知顶层字段（写侧交进来、但不是上面任何一列的那些键）：写入时存这里，读回时摊平回行对象
  -- （与守卫/指纹两头一致，#1350 finding 4）。
  extra          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  -- 跨通道单调的持久化追加序：默认值取 0016 那条**全局**序列（见文件头）。
  append_seq     bigint      NOT NULL DEFAULT nextval('transcript_rounds_append_seq_seq'),
  created_at     timestamptz NOT NULL DEFAULT now(),
  -- 幂等键：同 key + 同 `(round, seq)` + 同载荷 ⇒ no-op；异载荷 ⇒ `dedup_payload_conflict`。
  -- UNIQUE 约束自带唯一索引，冲突在写事务里由它兜底（不给 `(round, seq)` 再建重复索引）。
  UNIQUE (transcript_key, round, seq)
);

-- 第二唯一键：`(transcript_key, ext_id)`，只在 `ext_id` 给了的时候生效（NULL 不参与唯一性）。
CREATE UNIQUE INDEX IF NOT EXISTS transcript_messages_key_ext_id_uq
    ON transcript_messages (transcript_key, ext_id)
    WHERE ext_id IS NOT NULL;

-- 读侧（`loadMessages`）唯一的谓词 + 排序：`WHERE transcript_key = ? ORDER BY append_seq`。
CREATE INDEX IF NOT EXISTS transcript_messages_key_append_seq_idx
    ON transcript_messages (transcript_key, append_seq);

-- ── events 通道（上游 issue #1255；本站 #1347 切片 A）──
CREATE TABLE IF NOT EXISTS transcript_events (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  transcript_key text        NOT NULL,
  -- 幂等键：同 key + 同 `event_key` + 同载荷 ⇒ no-op；异载荷 ⇒ `dedup_payload_conflict`。
  -- 事件键由写者给出（非空字符串），长度上界与 `dedup_key` 同口径。
  event_key      text        NOT NULL CHECK (event_key <> ''),
  kind           text        NOT NULL,
  -- 可空：契约明写「没有轮次上下文的事件可以不带」。给了就得是非负安全整数（写侧守卫同尺，
  -- #1350 finding 5：守卫与这里的 CHECK 不许一头松一头紧）；`kind` 是 NOT NULL ⇒ 写侧要求非空串。
  round          integer     CHECK (round IS NULL OR round >= 0),
  payload        jsonb,
  invocation_id  text,
  ts             text,
  -- 未知顶层字段（同 messages 的 `extra`：守卫收、指纹算、读回必须还在）。
  extra          jsonb       NOT NULL DEFAULT '{}'::jsonb,
  append_seq     bigint      NOT NULL DEFAULT nextval('transcript_rounds_append_seq_seq'),
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (transcript_key, event_key)
);

-- 读侧（`loadEvents`）唯一的谓词 + 排序：`WHERE transcript_key = ? ORDER BY append_seq`。
CREATE INDEX IF NOT EXISTS transcript_events_key_append_seq_idx
    ON transcript_events (transcript_key, append_seq);

-- ── 守卫：键与定序是这两条通道全部的语义，漂了当场失败而不是让读侧拿到错的行序 ──
DO $$
DECLARE
  uq_cols   text;
  idx_cols  text;
  seq_expr  text;
BEGIN
  SELECT string_agg(a.attname, ',' ORDER BY k.ord)
    INTO uq_cols
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
   WHERE t.relname = 'transcript_messages' AND c.contype = 'u';

  IF uq_cols IS DISTINCT FROM 'transcript_key,round,seq' THEN
    RAISE EXCEPTION '0076: transcript_messages 幂等键 UNIQUE (transcript_key, round, seq) 漂移（实得 %）',
      coalesce(uq_cols, '<无唯一约束>');
  END IF;

  SELECT string_agg(a.attname, ',' ORDER BY k.ord)
    INTO idx_cols
    FROM pg_index i
    JOIN pg_class t ON t.oid = i.indrelid
    JOIN unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
   WHERE t.relname = 'transcript_messages'
     AND i.indexrelid = 'transcript_messages_key_ext_id_uq'::regclass;

  IF idx_cols IS DISTINCT FROM 'transcript_key,ext_id' THEN
    RAISE EXCEPTION '0076: transcript_messages_key_ext_id_uq 的列漂移（实得 %）——ext_id 是第二唯一键',
      coalesce(idx_cols, '<无索引>');
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
      JOIN pg_class t ON t.oid = i.indrelid
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY (i.indkey)
     WHERE t.relname = 'transcript_messages'
       AND i.indexrelid = 'transcript_messages_key_ext_id_uq'::regclass
       AND i.indpred IS NOT NULL
  ) THEN
    RAISE EXCEPTION '0076: transcript_messages_key_ext_id_uq 不再是部分索引——没带 extId 的行必须能共存';
  END IF;

  SELECT pg_get_expr(d.adbin, d.adrelid)
    INTO seq_expr
    FROM pg_attribute a
    JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attrelid = 'transcript_messages'::regclass AND a.attname = 'append_seq';

  IF seq_expr IS NULL OR position('transcript_rounds_append_seq_seq' IN seq_expr) = 0 THEN
    RAISE EXCEPTION '0076: transcript_messages.append_seq 不再取共享序列的号（实得 %）——'
      '跨通道单调的追加序是读侧合并的定序真相', coalesce(seq_expr, '<无默认值>');
  END IF;

  SELECT string_agg(a.attname, ',' ORDER BY k.ord)
    INTO uq_cols
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
   WHERE t.relname = 'transcript_events' AND c.contype = 'u';

  IF uq_cols IS DISTINCT FROM 'transcript_key,event_key' THEN
    RAISE EXCEPTION '0076: transcript_events 幂等键 UNIQUE (transcript_key, event_key) 漂移（实得 %）',
      coalesce(uq_cols, '<无唯一约束>');
  END IF;

  SELECT string_agg(a.attname, ',' ORDER BY k.ord)
    INTO idx_cols
    FROM pg_index i
    JOIN pg_class t ON t.oid = i.indrelid
    JOIN unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
   WHERE t.relname = 'transcript_events'
     AND i.indexrelid = 'transcript_events_key_append_seq_idx'::regclass;

  IF idx_cols IS DISTINCT FROM 'transcript_key,append_seq' THEN
    RAISE EXCEPTION '0076: transcript_events_key_append_seq_idx 的列漂移（实得 %）——'
      '契约要求 loadEvents 按落盘顺序返回', coalesce(idx_cols, '<无索引>');
  END IF;

  SELECT pg_get_expr(d.adbin, d.adrelid)
    INTO seq_expr
    FROM pg_attribute a
    JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
   WHERE a.attrelid = 'transcript_events'::regclass AND a.attname = 'append_seq';

  IF seq_expr IS NULL OR position('transcript_rounds_append_seq_seq' IN seq_expr) = 0 THEN
    RAISE EXCEPTION '0076: transcript_events.append_seq 不再取共享序列的号（实得 %）',
      coalesce(seq_expr, '<无默认值>');
  END IF;

  -- 共享序列必须仍是轮通道在用（不是被本迁移「另起一条」）：三通道同源才算跨表单调。
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute a
      JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attrelid = 'transcript_rounds'::regclass
       AND a.attname = 'append_seq'
       AND position('transcript_rounds_append_seq_seq' IN pg_get_expr(d.adbin, d.adrelid)) > 0
  ) THEN
    RAISE EXCEPTION '0076: transcript_rounds.append_seq 不再取 transcript_rounds_append_seq_seq ⇒ '
      '两条新通道与轮通道不再是同一个号源（跨通道单调会碎）';
  END IF;
END
$$;

-- ── 重放证据（纯读）：第二遍跑必须原样打印同样的数字，证明确实是零 DDL 空操作 ──
DO $$
DECLARE
  n bigint;
  s bigint;
BEGIN
  SELECT count(*) INTO n FROM transcript_messages;
  RAISE NOTICE '0076: transcript_messages 就绪，共 % 行（新建时必为 0；重放时不变）', n;
  SELECT count(*) INTO n FROM transcript_events;
  RAISE NOTICE '0076: transcript_events 就绪，共 % 行（新建时必为 0；重放时不变）', n;
  SELECT last_value INTO s FROM transcript_rounds_append_seq_seq;
  RAISE NOTICE '0076: 共享序列 transcript_rounds_append_seq_seq 当前 last_value = %（存量轮行的号不受影响）', s;
END
$$;
