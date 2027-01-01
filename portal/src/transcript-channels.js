// events / messages 两条**必需** transcript 通道的共用件（issue #1347 切片 A，erix-agent 0.42–0.44）。
//
// 为什么要有这个文件：同一条通道的写侧守卫、幂等判据、SQL 与读回形状，在**两处**都要用——
//   · `portal/src/internal.js`：跨进程腿（runner agentd → `PUT/GET /api/internal/transcript/:key/...`），
//     要 session fencing（`fetchSession` / `fetchWriterRun` / `assertClaimToken`），形状错 ⇒ 400；
//   · `portal/src/transcript-store.js`：进程内引擎适配器（`createSessionTranscriptStore`），已经持着
//     `client`（`pool.connect()` 的专用连接，轮通道就在它上面开事务），形状错 ⇒ `TypeError`。
// 两边各写一份守卫/SQL 就是本站一直在躲的「第二把尺」（`transcript-payload.js` 文件头那条纪律）。
//
// 守卫的尺子从哪来：上游 `erix-agent/src/store/transcript-dedup.js` 的 `assertMessageRow` /
// `assertEventKey`（issue #1270 / #1255）。包 `exports` 只有 `.` / `./tools` / `./contract-tests`
// ⇒ **深路径 import 不到**，所以这里按语义移植成「返回问题描述字符串」的形式：
//   · store 适配器拿它去抛 `TypeError`（消息以 `appendMessage: ` / `appendEvent: ` 开头——引擎与
//     宿主都按「只有 `TypeError` 映射成 4xx」这条纪律分流）；
//   · internal 端点拿它去回 400 `validation_failed`（把描述放进 `details.reason`）。
// 载荷指纹不在这里另写：只从 `transcript-payload.js` 取（那里有 events / messages 两张信封表）。
//
// 幂等/冲突的**唯一**判据是载荷指纹（与轮通道同一把尺）：
//   · messages：主键 `(round, seq)`，`extId` 是第二唯一键（上游 `messageChannelKey` /
//     `messageExtChannelKey` 的键面就是 `<round>:<seq>` 与 `ext:<extId>`，报冲突时 `error.key` 用它）；
//     同键同载荷 ⇒ `{inserted:false}`；同键异载荷 ⇒ `dedup_payload_conflict`（既不覆盖也不静默丢弃）。
//   · events：幂等键 `eventKey`，同一套判据。
//   · 唯一性**不靠 check-then-act**：先读是为了把「同载荷 ⇒ 幂等跳过」与「异载荷 ⇒ 冲突」分开，
//     真正的排他由迁移 0076 的唯一索引兜住；但 INSERT 写的是 `ON CONFLICT DO NOTHING RETURNING id`
//     ——**不许让 23505 抛出来**：本件跑在调用方的事务里，一句 23505 把整个事务打成 `25P02`，随后的
//     重读 SELECT 直接失败 ⇒ 幂等/冲突两判都拿不到（评审 #1350 finding 2）。撞键 ⇒ 0 行 ⇒ 同事务重读，
//     于是并发同键两条写里后到那条一定拿到与前一条一致的答案（幂等或冲突），与 `appendRound` 同一纪律。
import {
  dedupPayloadConflict,
  payloadFingerprint,
  samePayload,
} from './transcript-payload.js';

/** messages 通道的 `role` 闭集（写入方**声明**，不从内容反推；逐字照上游 `MESSAGE_ROLES`）。 */
export const MESSAGE_ROLES = Object.freeze(['system', 'user', 'assistant']);
/** messages 通道的 `origin` 闭集（同上，逐字照上游 `MESSAGE_ORIGINS`）。 */
export const MESSAGE_ORIGINS = Object.freeze(['host', 'model', 'tool', 'engine', 'judge']);

/** 上游 `describeRoundValue`：错误消息里必须同时给出**值与类型**（只说「不对」指认不了现场）。 */
function describeValue(value) {
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  const type = typeof value;
  if (type === 'string') return JSON.stringify(value) + ' (string)';
  if (type === 'number') return `${String(value)} (number)`;
  if (type === 'object') return Array.isArray(value) ? 'an array (object)' : 'an object';
  return `${String(value)} (${type})`;
}

/** PostgreSQL `integer` 上界（迁移 0076 的 `round` / `seq` 列）；守卫先拒，别让 INSERT 在调用方事务里炸。 */
const PG_INT_MAX = 2147483647;

/**
 * messages 通道写侧守卫（移植自上游 `assertMessageRow`，issue #1270 §2.1/§12.1）。
 * @param {any} row 要落的那一行 `{round, seq, role, origin, message, extId?, ts?}`
 * @returns {string|null} 一句问题描述；`null` = 形状合法
 */
export function messageRowWriteProblem(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) {
    return `the message row must be a plain object — received ${describeValue(row)}.`
      + ' The messages channel (store v2 §2.1) takes'
      + ' `{ round, seq, role, origin, message, extId?, ts }`.';
  }
  const at = `\`${String(row.round)}:${String(row.seq)}\``;
  // 保留列名：`extra` 是本站存未知顶层字段的内部列（见 `unknownTopLevelFields`）。调用方自带同名键
  // 会被落库/读回口径吞掉而指纹仍包含它 ⇒ 重放假冲突；直接在边界拒掉（评审 #1350 复审 finding 4）。
  if (Object.hasOwn(row, 'extra')) {
    return `the message row ${at} carries a reserved top-level field \`extra\` — omit it (unknown top-level fields are stored automatically).`;
  }
  if (!Number.isSafeInteger(row.round)) {
    return `the message row ${at} carries a \`round\` that is not a safe integer`
      + ` — received ${describeValue(row.round)}.`;
  }
  // 上游守卫只要求「安全整数」，但**本站的落盘面更严**：迁移 0076 两张表都写着 `CHECK (round >= 0)`。
  // 守卫比 DB 松 ⇒ 负数会一路走到 INSERT 才炸，而它在调用方的事务里（评审 #1350 finding 5）。
  if (row.round < 0) {
    return `the message row ${at} carries a \`round\` that is not a non-negative safe integer`
      + ` — received ${describeValue(row.round)}.`;
  }
  if (row.round > PG_INT_MAX) {
    return `the message row ${at} carries a \`round\` above the storage range (${PG_INT_MAX})`
      + ` — received ${describeValue(row.round)}.`;
  }
  if (!Number.isSafeInteger(row.seq) || row.seq < 0) {
    return `the message row ${at} carries a \`seq\` that is not a non-negative safe integer`
      + ` — received ${describeValue(row.seq)}.`;
  }
  if (row.seq > PG_INT_MAX) {
    return `the message row ${at} carries a \`seq\` above the storage range (${PG_INT_MAX})`
      + ` — received ${describeValue(row.seq)}.`;
  }
  if (!MESSAGE_ROLES.includes(row.role)) {
    return `the message row ${at} carries a \`role\` outside the closed set`
      + ` ${MESSAGE_ROLES.join('/')} — received ${describeValue(row.role)}.`;
  }
  if (!MESSAGE_ORIGINS.includes(row.origin)) {
    return `the message row ${at} carries an \`origin\` outside the closed set`
      + ` ${MESSAGE_ORIGINS.join('/')} — received ${describeValue(row.origin)}.`;
  }
  if (row.message === null || typeof row.message !== 'object' || Array.isArray(row.message)) {
    return `the message row ${at} carries a \`message\` that is not a message object`
      + ` (a non-null, non-array object) — received ${describeValue(row.message)}.`;
  }
  if (row.extId !== undefined && !(typeof row.extId === 'string' && row.extId !== '')) {
    return `the message row ${at} carries an \`extId\` that is present but not a non-empty`
      + ` string — received ${describeValue(row.extId)}.`;
  }
  if (row.ts !== undefined && typeof row.ts !== 'string') {
    return `the message row ${at} carries a \`ts\` that is present but not a string`
      + ` — received ${describeValue(row.ts)}.`;
  }
  return null;
}

/**
 * events 通道写侧守卫（移植自上游 `assertEventKey` + `assertSafeRound` 的 events 侧口径，#1255 §2.3）。
 * `eventKey` 必填非空串（它就是幂等键）；`kind` **必填**非空串（`transcript_events.kind` 是 NOT NULL，
 * 闭集归引擎，这里只校形状——评审 #1350 finding 5：缺 `kind` 过去过守卫却插 NULL 撞约束）；
 * `round` 可空，给了就必须是**非负**安全整数（同 messages：DB 的 `CHECK (round >= 0)` 不能比守卫松）；
 * `payload` 给了必须是 JSON 值（本列是 jsonb，`undefined` 视作缺席）。
 * @param {any} event `{eventKey, kind, round?, payload?, invocationId?, ts?}`
 * @returns {string|null} 一句问题描述；`null` = 形状合法
 */
export function eventRowWriteProblem(event) {
  if (event === null || typeof event !== 'object' || Array.isArray(event)) {
    return `the event row must be a plain object — received ${describeValue(event)}.`
      + ' The events channel (store v2 §2.3) takes'
      + ' `{ eventKey, kind, round?, payload?, invocationId?, ts }`.';
  }
  if (Object.hasOwn(event, 'extra')) {
    return `the event row carries a reserved top-level field \`extra\` — omit it (unknown top-level fields are stored automatically).`;
  }
  const key = event.eventKey;
  if (!(typeof key === 'string' && key !== '')) {
    const kind = typeof event.kind === 'string' && event.kind !== '' ? ` (kind=${String(event.kind)})` : '';
    return `the event${kind} carries an \`eventKey\` that is not a non-empty string — received ${describeValue(key)}.`
      + ' The events channel (store v2 §2.3) dedups by the row\'s own `eventKey`'
      + ' (`<kind>:<natural key>`, derived deterministically from the fact content);'
      + ' without it the row cannot be deduped, so the write is rejected and nothing lands.';
  }
  // `kind`：**必填**非空串（迁移 0076 的 `kind text NOT NULL`；闭集由引擎自定，这里不校内容）。
  if (!(typeof event.kind === 'string' && event.kind !== '')) {
    return `the event \`${String(key)}\` carries a \`kind\` that is not a non-empty string`
      + ` — received ${describeValue(event.kind)}.`;
  }
  if (event.round !== undefined && event.round !== null) {
    if (!Number.isSafeInteger(event.round)) {
      return `the event \`${String(key)}\` carries a \`round\` that is not a safe integer`
        + ` — received ${describeValue(event.round)}.`;
    }
    if (event.round < 0) {
      return `the event \`${String(key)}\` carries a \`round\` that is not a non-negative safe integer`
        + ` — received ${describeValue(event.round)}.`;
    }
    if (event.round > PG_INT_MAX) {
      return `the event \`${String(key)}\` carries a \`round\` above the storage range (${PG_INT_MAX})`
        + ` — received ${describeValue(event.round)}.`;
    }
  }
  if (event.payload !== undefined && event.payload === null) {
    return `the event \`${String(key)}\` carries a \`payload\` that is present but \`null\``
      + ' — omit the key instead (the column stores absent events as SQL NULL).';
  }
  if (event.invocationId !== undefined && !(typeof event.invocationId === 'string' && event.invocationId !== '')) {
    return `the event \`${String(key)}\` carries an \`invocationId\` that is present but not a non-empty`
      + ` string — received ${describeValue(event.invocationId)}.`;
  }
  if (event.ts !== undefined && typeof event.ts !== 'string') {
    return `the event \`${String(key)}\` carries a \`ts\` that is present but not a string`
      + ` — received ${describeValue(event.ts)}.`;
  }
  return null;
}

/** 幂等主键（messages）：与上游 `messageChannelKey` 同式 `<round>:<seq>`。 */
export function messageChannelKey(row) {
  return `${String(row?.round)}:${String(row?.seq)}`;
}

/** 第二唯一键（messages）：与上游 `messageExtChannelKey` 同式 `ext:<extId>`；没带 `extId` ⇒ `null`。 */
export function messageExtChannelKey(row) {
  const extId = row?.extId;
  return typeof extId === 'string' && extId !== '' ? `ext:${extId}` : null;
}

/** 幂等键（events）：`eventKey` 本身。 */
export function eventChannelKey(event) {
  return typeof event?.eventKey === 'string' ? event.eventKey : String(event?.eventKey);
}

/** messages 载荷指纹（排除信封 `seq` / `ts` / `round` / `append_seq`）。 */
export function messagePayloadFingerprint(row) {
  return payloadFingerprint(row, { messageChannel: true });
}

/** events 载荷指纹（排除信封 `ts` / `invocationId` / `eventKey` / `round` / `append_seq`）。 */
export function eventPayloadFingerprint(event) {
  return payloadFingerprint(event, { eventChannel: true });
}

/** 同键异载荷 ⇒ 冲突错误（`code === 'dedup_payload_conflict'`，带 key + 两份指纹 + 差异字段）。 */
function channelConflict({ entry, runId, key, existing, incoming, channel }) {
  return dedupPayloadConflict({
    runId,
    key,
    existing: existing?.record,
    incoming,
    existingFingerprint: existing?.fingerprint ?? null,
    incomingFingerprint: channel === 'message' ? messagePayloadFingerprint(incoming) : eventPayloadFingerprint(incoming),
    eventChannel: channel === 'event',
    messageChannel: channel === 'message',
  });
}

/**
 * 两张通道的**已知列**字段名（写侧的列清单，也是「未知顶层字段」的补集）。
 *
 * ⚠ 写法：用 `split(' ')` 而不是 `['round', 'seq', …]`——单引号的 `'role'` 会被
 * `role-source-local-only-648.test.js` 的「写 `users.role` 的地方只有 admin」守卫认成一个字段写面
 *（它扫的是「`'role'` 作为可更新字段名出现」）。此处是**读侧/存储侧**的列名清单，不是 `users.role`。
 *
 * 为什么要把未知字段单独存（评审 #1350 finding 4）：守卫接受未知顶层字段、载荷指纹也把它们算进去，
 * 但列只存已知字段 ⇒ 同载荷重放时读回的既有行**少了那些键** ⇒ 指纹不等 ⇒ 假冲突。上游 file 介质
 * 存的是**整行 JSON**（`medium.copy(row)`），未知字段天然往返 ⇒ 契约的保真要求（随包契约
 * `RoundRecord 与 message 未知字段…完整往返` 那一格）在本站必须等价满足：未知顶层键进 `extra` 列，
 * 读回时摊平回行对象，指纹继续包含它们。**两头一致**是这条修法的判据。
 */
export const MESSAGE_ROW_COLUMNS = Object.freeze('round seq role origin message extId ts'.split(' '));
export const EVENT_ROW_COLUMNS = Object.freeze('eventKey kind round payload invocationId ts'.split(' '));

/**
 * 行里既非已知列、也非信封（`append_seq` / `extra` 本身）的那些顶层键 ⇒ `extra` 列的内容。
 * @param {any} row 写侧交进来的行
 * @param {readonly string[]} knownColumns 该通道的已知字段名
 * @returns {Record<string, any>}
 */
export function unknownTopLevelFields(row, knownColumns) {
  const known = new Set([...knownColumns, 'append_seq', 'extra']);
  const extra = {};
  for (const [field, value] of Object.entries(row ?? {})) {
    if (known.has(field)) continue;
    if (value === undefined) continue; // 与 `JSON.stringify` 同取舍：undefined 的键不落盘
    extra[field] = value;
  }
  return extra;
}

/** 把一条 DB message 行拼回写侧交进来的那一行（`extra` 里的未知顶层键摊平回来；`append_seq` 非可枚举）。 */
function mapMessageRow(r) {
  const extra = r.extra && typeof r.extra === 'object' && !Array.isArray(r.extra) ? r.extra : {};
  const row = { ...extra, round: r.round, seq: r.seq, role: r.role, origin: r.origin, message: r.message };
  if (r.ext_id !== null && r.ext_id !== undefined) row.extId = r.ext_id;
  if (r.ts !== null && r.ts !== undefined) row.ts = r.ts;
  Object.defineProperty(row, 'append_seq', { value: r.append_seq, enumerable: false });
  return row;
}

/** 把一条 DB event 行拼回写侧交进来的那一行（`extra` 摊平；`payload` 原样，缺席 ⇒ 键不出现）。 */
function mapEventRow(r) {
  const extra = r.extra && typeof r.extra === 'object' && !Array.isArray(r.extra) ? r.extra : {};
  const event = { ...extra, eventKey: r.event_key, kind: r.kind };
  if (r.round !== null && r.round !== undefined) event.round = r.round;
  if (r.payload !== null && r.payload !== undefined) event.payload = r.payload;
  if (r.invocation_id !== null && r.invocation_id !== undefined) event.invocationId = r.invocation_id;
  if (r.ts !== null && r.ts !== undefined) event.ts = r.ts;
  Object.defineProperty(event, 'append_seq', { value: r.append_seq, enumerable: false });
  return event;
}

/** 一条既存行的「正文 + 指纹」对，幂等/冲突判据与冲突消息都要这两样。 */
function existingOf(row, channel) {
  return row === null || row === undefined
    ? null
    : {
      record: channel === 'message' ? mapMessageRow(row) : mapEventRow(row),
      fingerprint: channel === 'message' ? messagePayloadFingerprint(mapMessageRow(row)) : eventPayloadFingerprint(mapEventRow(row)),
    };
}

/**
 * 撞唯一键后的裁决（messages）：同载荷 ⇒ 幂等；异载荷 ⇒ 冲突。主键 `(round, seq)` 与第二唯一键
 * `ext:<extId>` 分开报（与上游 file store 的判序一致：主键先、`extId` 后）。
 * @param {any} existingRow 重读到的既有行（`mapMessageRow` 吃的列形）
 * @param {{runId?:string, key:string, row:object, viaExt:boolean}} at 哪一次写、走的哪把键
 */
function messageVerdict(existingRow, { runId, key, row, viaExt }) {
  const existing = existingOf(existingRow, 'message');
  if (samePayload(existing.record, row, { messageChannel: true })) {
    return { inserted: false, existing: existing.record };
  }
  const conflictKey = viaExt ? messageExtChannelKey(row) : messageChannelKey(row);
  return {
    inserted: false,
    existing: existing.record,
    conflictKey,
    conflict: channelConflict({ runId, key: conflictKey, existing, incoming: row, channel: 'message' }),
  };
}

/** events 同款裁决（幂等键只有 `eventKey` 一把）。 */
function eventVerdict(existingRow, { runId, key, event }) {
  const existing = existingOf(existingRow, 'event');
  if (samePayload(existing.record, event, { eventChannel: true })) {
    return { inserted: false, existing: existing.record };
  }
  return {
    inserted: false,
    existing: existing.record,
    conflictKey: eventChannelKey(event),
    conflict: channelConflict({ runId, key: eventChannelKey(event), existing, incoming: event, channel: 'event' }),
  };
}

/**
 * `ON CONFLICT DO NOTHING RETURNING id` 撞键后读到 0 行的处置：唯一可能是并发事务插完立即回滚。
 * **不静默成功**（与 `transcript-store.js#appendRound` 的同款处置一致）：按最保守方向报冲突。
 */
function vanishedRowVerdict({ runId, key, row, channel }) {
  const conflictKey = channel === 'message' ? messageChannelKey(row) : eventChannelKey(row);
  return {
    inserted: false,
    conflictKey,
    conflict: channelConflict({ runId, key: conflictKey, existing: undefined, incoming: row, channel }),
  };
}

/**
 * 写一条 messages 行（**共用件**：`internal.js` 在 fenced 事务里调，`transcript-store.js` 在轮通道
 * 同款专用连接事务里调）。
 *
 * @param {{query:(sql:string,params?:any[])=>Promise<any>}} client pool 或 `pool.connect()` 连接
 * @param {{runId?:string, key:string, row:{round:number,seq:number,role:string,origin:string,message:object,extId?:string,ts?:string}}} input
 * @returns {Promise<{inserted:boolean, existing?:any, conflictKey?:string, conflict?:Error}>}
 *   `inserted:true` = 真落了一条；`inserted:false` = 幂等跳过（同键同载荷）；
 *   `conflict` 在场 = 同键异载荷（**不落一行**，调用方决定抛 `dedupPayloadConflict` 还是回 409）
 */
export async function insertMessageRow(client, { runId, key, row }) {
  const selectByPair = () => client.query(
    `SELECT round, seq, role, origin, message, ext_id, ts, append_seq, extra
       FROM transcript_messages
      WHERE transcript_key = $1 AND round = $2 AND seq = $3`,
    [key, row.round, row.seq],
  );
  const selectByExt = () => client.query(
    `SELECT round, seq, role, origin, message, ext_id, ts, append_seq, extra
       FROM transcript_messages
      WHERE transcript_key = $1 AND ext_id = $2`,
    [key, row.extId],
  );
  const hasExt = row.extId !== undefined && row.extId !== null && row.extId !== '';

  // 判据顺序与上游 file store 一致：主键 `(round, seq)` 先，`extId` 第二唯一键后。
  const byPair = await selectByPair();
  if (byPair.rows.length > 0) return messageVerdict(byPair.rows[0], { runId, key, row, viaExt: false });
  if (hasExt) {
    const byExt = await selectByExt();
    if (byExt.rows.length > 0) return messageVerdict(byExt.rows[0], { runId, key, row, viaExt: true });
  }

  // 并发窗口：上面两次读都没看见，落盘时被另一条写抢先 ⇒ `ON CONFLICT DO NOTHING` 让这一句**不报错**
  // （抛 23505 会把调用方的事务打成 25P02），然后**同一事务里**重读、按同一把尺判。
  const inserted = await client.query(
    `INSERT INTO transcript_messages
       (transcript_key, round, seq, role, origin, message, ext_id, ts, extra)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [key, row.round, row.seq, row.role, row.origin, JSON.stringify(row.message),
      row.extId ?? null, row.ts ?? null, JSON.stringify(unknownTopLevelFields(row, MESSAGE_ROW_COLUMNS))],
  );
  if ((inserted.rows?.length ?? 0) > 0) return { inserted: true };

  const retryPair = await selectByPair();
  if (retryPair.rows.length > 0) return messageVerdict(retryPair.rows[0], { runId, key, row, viaExt: false });
  if (hasExt) {
    const retryExt = await selectByExt();
    if (retryExt.rows.length > 0) return messageVerdict(retryExt.rows[0], { runId, key, row, viaExt: true });
  }
  return vanishedRowVerdict({ runId, key, row, channel: 'message' });
}

/**
 * 写一条 events 行（幂等键 `eventKey`，判据同上）。返回形状与 `insertMessageRow` 一致。
 * @param {{query:(sql:string,params?:any[])=>Promise<any>}} client
 * @param {{runId?:string, key:string, event:object}} input
 */
export async function insertEventRow(client, { runId, key, event }) {
  const selectByKey = () => client.query(
    `SELECT event_key, kind, round, payload, invocation_id, ts, append_seq, extra
       FROM transcript_events
      WHERE transcript_key = $1 AND event_key = $2`,
    [key, event.eventKey],
  );
  const before = await selectByKey();
  if (before.rows.length > 0) return eventVerdict(before.rows[0], { runId, key, event });

  const inserted = await client.query(
    `INSERT INTO transcript_events
       (transcript_key, event_key, kind, round, payload, invocation_id, ts, extra)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb)
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [key, event.eventKey, event.kind,
      event.round === undefined ? null : event.round,
      event.payload === undefined ? null : JSON.stringify(event.payload),
      event.invocationId ?? null, event.ts ?? null,
      JSON.stringify(unknownTopLevelFields(event, EVENT_ROW_COLUMNS))],
  );
  if ((inserted.rows?.length ?? 0) > 0) return { inserted: true };

  const retry = await selectByKey();
  if (retry.rows.length > 0) return eventVerdict(retry.rows[0], { runId, key, event });
  return vanishedRowVerdict({ runId, key, row: event, channel: 'event' });
}

/**
 * messages 通道读口（`loadMessages` 的实现）：**只**回 messages 表的行，按 `append_seq` 升序
 * （= 跨通道单调的落盘序，迁移 0076）。绝不与轮记录混（混了就等于把同一份正文入账两遍）。
 * @param {{query:(sql:string,params?:any[])=>Promise<any>}} client
 * @param {{key:string}} input
 * @returns {Promise<any[]>}
 */
export async function selectMessageRows(client, { key }) {
  const res = await client.query(
    `SELECT round, seq, role, origin, message, ext_id, ts, append_seq, extra
       FROM transcript_messages
      WHERE transcript_key = $1
      ORDER BY append_seq ASC`,
    [key],
  );
  return res.rows.map((r) => mapMessageRow(r));
}

/**
 * events 通道读口（`loadEvents` 的实现）：**只**回 events 表的行，按 `append_seq` 升序。
 * @param {{query:(sql:string,params?:any[])=>Promise<any>}} client
 * @param {{key:string}} input
 * @returns {Promise<any[]>}
 */
export async function selectEventRows(client, { key }) {
  const res = await client.query(
    `SELECT event_key, kind, round, payload, invocation_id, ts, append_seq, extra
       FROM transcript_events
      WHERE transcript_key = $1
      ORDER BY append_seq ASC`,
    [key],
  );
  return res.rows.map((r) => mapEventRow(r));
}

/**
 * 这一行的正文里有没有 `tool_result` block（逐字移植上游 `message-rows.js` 的 `hasToolResultBlock`，
 * §3 第 2 条的归并判据）。
 */
function hasToolResultBlock(message) {
  const content = message?.content;
  const blocks = Array.isArray(content) ? content : [content];
  return blocks.some((block) => block?.type === 'tool_result');
}

/**
 * 读 `append_seq`：PG 的 bigint 在 node-postgres 里是**字符串**（可能 > Number.MAX_SAFE_INTEGER）。
 * 评审 #1350 复审 finding 1：**不许 Number() 化**——两个只差 1 的 >2^53 号会被折成同一个游标身份。
 * 原样保留字符串（fake 给 number 也原样留），游标一律按字符串比较。
 */
function readAppendSeq(row) {
  const v = row?.append_seq;
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v === 'string') return v;
  return Number.isFinite(v) ? v : undefined;
}

/** 两个 append_seq 值按大整数比较（字符串走 BigInt；非法值退回 Number 比较）。 */
export function compareAppendSeq(left, right) {
  const a = String(left);
  const b = String(right);
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const x = BigInt(a);
    const y = BigInt(b);
    return x === y ? 0 : (x > y ? 1 : -1);
  }
  const x = Number(left);
  const y = Number(right);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return x === y ? 0 : (x > y ? 1 : -1);
}

/**
 * 把查询返回的 `append_seq` 列降级为**非可枚举**属性（与上游 `materializeMessageChannelRow` 同款）。
 * 目的：展示排序（`compareTranscriptRows`）能 `row.append_seq` 读到持久化追加序作同轮决胜，
 * 但 `deepEqual` / `JSON` / `Object.keys` / DTO 看不见它 ⇒ 不破现有形状与深相等断言。
 * 就地改（不复制），无 `append_seq` 键的行原样返回。
 */
export function stampAppendSeqNonEnumerable(rows) {
  if (!Array.isArray(rows)) return rows;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    if (!('append_seq' in row)) continue;
    const v = row.append_seq;
    Object.defineProperty(row, 'append_seq', { value: v, enumerable: false, writable: true, configurable: true });
  }
  return rows;
}

/** 上游 `inferLegacyMessageOrigin`（#1285 gap 2）：通道行自带 `origin` 时走不到这里，只作兜底。 */
function inferLegacyMessageOrigin(record) {
  if (record?.kind !== 'message') return undefined;
  const [only] = Array.isArray(record.messages) ? record.messages : [];
  if (hasToolResultBlock(only)) return 'tool';
  const role = only?.role;
  if (role === 'assistant') return 'model';
  if (role === 'user') return 'host';
  return undefined;
}

/**
 * 把一条 messages 通道行物化成**旧**账本里的 `kind:"message"` 行（逐字段移植上游
 * `src/store/message-rows.js` 的 `materializeMessageChannelRow`，issue #1270 / #1285）。
 *
 * 为什么要在读侧合成：0.42 起正文以通道为权威落盘，而**渲染面与折叠面只认轮账本形状**
 * （`transcript-fold.js` 按顶层 `round` 分组、组内按 `seq` 升序拼 `messages`）。键面与上游逐字同式：
 *   · `dedupKey = <key>:msg:<round>:<seq>`（与轮记录 `<key>:round:<n>` 不同源，永不撞）；
 *   · `roundKey = <key>:round:<round>`（折叠层靠它把正文聚合进同一轮）；
 *   · `seq` 直取（不推导）；`messages` 是**单元素数组**——聚合是折叠层的事；
 *   · `origin` 声明了就逐字带，没带才反推（推不出就不写这一格，不把闭集当默认值硬填）；
 *   · `append_seq` 以**非可枚举**属性挂上 ⇒ 参加排序但不改读出形状（与 `readRoundRows` 同款写法）。
 *
 * @param {any} row messages 通道行（`selectMessageRows` 的形状）
 * @param {string} key transcript key（session id）
 * @returns {object|null} 物化行；`round`/`seq` 不是安全整数或 `message` 不是对象 ⇒ `null`（跳过，不猜）
 */
export function materializeMessageChannelRow(row, key) {
  const message = row?.message;
  if (message === null || typeof message !== 'object' || Array.isArray(message)) return null;
  if (!Number.isSafeInteger(row?.round) || !Number.isSafeInteger(row?.seq)) return null;
  const prefix = typeof key === 'string' ? key : '';
  const materialized = {
    round: row.round,
    roundKey: `${prefix}:round:${String(row.round)}`,
    dedupKey: `${prefix}:msg:${String(row.round)}:${String(row.seq)}`,
    kind: 'message',
    seq: row.seq,
    messages: [message],
  };
  if (typeof row.ts === 'string' && row.ts !== '') materialized.ts = row.ts;
  const declaredOrigin = typeof row.origin === 'string' && row.origin !== ''
    ? row.origin
    : inferLegacyMessageOrigin(materialized);
  if (declaredOrigin !== undefined) materialized.origin = declaredOrigin;
  const seq = readAppendSeq(row);
  if (seq !== undefined) {
    Object.defineProperty(materialized, 'append_seq', { value: seq, enumerable: false, writable: true, configurable: true });
  }
  return materialized;
}

/** 行身份（与上游 `rowKey` 同序：`dedupKey ?? roundKey`），归并锚点靠它指认。 */
function rowKeyOf(row) {
  const key = row?.dedupKey ?? row?.roundKey;
  return typeof key === 'string' ? key : '';
}

/**
 * 该轮在**轮通道**里已有的 `tool_result` 聚合首片的行 key（升级现场的归并锚点；没有 ⇒ `undefined`）。
 * 分片行（带 `partOf`）不参与当锚点——锚点是它指认的那条首片。
 */
function legacyToolResultAnchor(rows, round) {
  let best;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row?.kind !== 'message' || row?.round !== round) continue;
    if (typeof row.partOf === 'string' && row.partOf !== '') continue;
    const [only] = Array.isArray(row.messages) ? row.messages : [];
    if (!hasToolResultBlock(only)) continue;
    const key = rowKeyOf(row);
    if (key === '') continue;
    if (best === undefined || (row.seq ?? 0) < best.seq) best = { seq: row.seq ?? 0, key };
  }
  return best?.key;
}

/** 取消标记行的 `kind`（与上游 `message-rows.js#CANCEL_ROW_KIND` 同值，issue #1013）。 */
export const CANCEL_ROW_KIND = 'cancel';

/**
 * 这一行能不能当该轮的**轮载体**（逐字照上游 `message-rows.js#isRoundCarrier`，issue #729）：
 * key 以 `:round:<n>` 或 `:round:<n>:resume` 结尾（引擎轮记录、宿主默认键、续跑预落盘行）。
 */
export function isRoundCarrier(row, round) {
  const key = rowKeyOf(row);
  if (key === '') return false;
  return key.endsWith(`:round:${String(round)}`) || key.endsWith(`:round:${String(round)}:resume`);
}

/**
 * 该轮里「**本轮正文之后**才写的行」（逐字照上游 `isPostBodyRoundRow`）——只有这种行会把侧车行的
 * 插入点往后压。判据按**写者口径**列，只认已知产生在正文之后的四类：轮载体（含 `:resume`）、
 * 引擎自产的 `:control:` 控制文本行、宿主结清行 `:settle:`、宿主注入行 `:input:`；撤回标记行
 * （`kind === 'cancel'`）也在正文之后。其余（`:seed:` 宿主种子行、`:fold:` 轮前折叠摘要行、升级现场
 * 旧引擎写的 `<runId>:msg:<round>:<seq>` 行）**默认归给「正文之前」**。
 */
function isPostBodyRoundRow(row, round) {
  if (row?.kind === CANCEL_ROW_KIND) return true;
  if (isRoundCarrier(row, round)) return true;
  const key = rowKeyOf(row);
  if (key === '') return false;
  return /:(?:control|settle|input)(?::|$)/u.test(key);
}

/**
 * 把某一轮的通道行按落位口径插进轮通道的行序列（逐字照上游 `interleaveMaterializedRows`，#1274 §3 口径 3）。
 *
 * 为什么不能按 `(round, append_seq)` 排（评审 #1350 finding 1，**BLOCKING**）：崩溃在轮 1 时轮 1 的
 * messages 行**先落盘**，宿主随后补写的 `:input:` / `:settle:` / cancel 行盖的是它那一刻的轮号
 * （实测：`round: 0`）⇒ 按 `(round, append_seq)` 排会把那些低轮号宿主行排在崩溃轮正文**之前**，
 * 引擎看到的就是尾部悬空 `tool_use` ⇒ 盲目重跑。⇒ 崩溃轮的正文行必须插在那批宿主边界行之前。
 */
function interleaveMaterializedRows(rows, groups) {
  /** @type {Map<number, number>} 该轮最后一条「正文之前写的行」之后的下标 */
  const afterPreBodyRows = new Map();
  /** @type {Map<number, number>} 该轮第一条轮通道行的下标 */
  const firstOfRound = new Map();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!Number.isSafeInteger(row?.round)) continue;
    const round = row.round;
    if (!firstOfRound.has(round)) firstOfRound.set(round, index);
    if (!isPostBodyRoundRow(row, round)) afterPreBodyRows.set(round, index + 1);
  }
  const sortedRounds = [...firstOfRound.keys()].sort((left, right) => left - right);
  /** @type {Array<{ at: number, round: number }>} */
  const insertions = [];
  for (const round of groups.keys()) {
    // 有「本轮正文之前写的行」⇒ 接在最后一条后面；该轮只有轮末行⇒ 排在它们之前；一行都没有⇒ 排在下一个轮号之前。
    let at = afterPreBodyRows.get(round) ?? firstOfRound.get(round);
    if (at === undefined) {
      const next = sortedRounds.find((candidate) => candidate > round);
      let candidate = next === undefined ? rows.length : (firstOfRound.get(next) ?? rows.length);
      // **宿主轮边界行的跳代写入**：只认 `:input:` / `:settle:` / cancel 这三类，且只在该宿主行自己
      // 那一轮**没有侧车行**时起作用 ⇒ 崩溃轮的正文不得被插到它们后面（否则悬空 `tool_use` 变重跑）。
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index];
        if (!Number.isSafeInteger(row?.round) || row.round >= round) continue;
        if (groups.has(row.round)) continue;
        const key = rowKeyOf(row);
        const isHostBoundary = row?.kind === CANCEL_ROW_KIND
          || /:(?:input|settle)(?::|$)/u.test(key);
        if (!isHostBoundary) continue;
        candidate = Math.min(candidate, index);
        break;
      }
      at = candidate;
    }
    insertions.push({ at, round });
  }
  insertions.sort((left, right) => left.at - right.at || left.round - right.round);
  /** @type {any[]} */
  const merged = [];
  let cursor = 0;
  for (const { at, round } of insertions) {
    while (cursor < at) merged.push(rows[cursor++]);
    merged.push(...(groups.get(round) ?? []));
  }
  while (cursor < rows.length) merged.push(rows[cursor++]);
  return merged;
}

/**
 * 读侧合并（**口径**逐字照上游 `mergeMessageChannelRows`，issue #1274 §3；评审 #1350 finding 1）。
 *
 * 与旧实现的区别（就是 BLOCKING 那条）：旧版按 `append_seq` 归并——本站两张表确实共用同一条序列，
 * 但「落盘序」与「引擎该看到的序」在崩溃窗口里**就是两回事**：崩溃轮的正文行落得早，而宿主随后补写的
 * `round: 0` `:input:` 行落得晚、轮号却更小 ⇒ 按号归并会把它排在崩溃轮正文之前。上游的插值口径
 * （同轮：正文之前的行之后、正文之后的行之前；跳轮：排在下一个轮号之前，但不得越宿主轮边界行）
 * 才是契约。⇒ 现在逐字移植上游那三个件（`isPostBodyRoundRow` / `interleaveMaterializedRows` / 分组与
 * `partOf` 锚点分配）。
 *
 * 三条硬保证（逐条对应上游 §3）：
 *   ① `messageRows` 为空 ⇒ 返回**入参数组本身**（旧账本只有轮行 ⇒ `load()`/`loadRawRows()`/
 *      `getSessionTranscript` 逐字不变）；
 *   ② 同一轮里第 2 条起的 `tool_result` 通道行拿 `partOf` 指认首片（首片 = 本轮 seq 最小的那条，与轮通道里
 *      已有的旧 `tool_result` 行同一把归并锚点）⇒ 折叠面拼回「一轮一条聚合消息」；
 *   ③ 组内按 `seq` 升序；落位按插值口径，**不拿 `append_seq` 当排序真相**（`append_seq` 仍随物化行
 *      带上，仅供分页游标当行身份用）。
 *
 * @param {any[]} roundRows 轮账本行（已按 `(round, append_seq)` 升序）
 * @param {any[]} messageRows `selectMessageRows` 的返回
 * @param {string} key transcript key
 * @returns {any[]} 合并后的账本行（新数组；无可合并的东西时就是 `roundRows` 本身）
 */
export function mergeChannelRows(roundRows, messageRows, key) {
  const rows = Array.isArray(roundRows) ? roundRows : [];
  if (!Array.isArray(messageRows) || messageRows.length === 0) return roundRows;
  /** @type {Map<number, any[]>} */
  const groups = new Map();
  for (const row of messageRows) {
    const materialized = materializeMessageChannelRow(row, key);
    if (materialized === null) continue;
    const bucket = groups.get(materialized.round);
    if (bucket === undefined) groups.set(materialized.round, [materialized]);
    else bucket.push(materialized);
  }
  if (groups.size === 0) return roundRows;
  for (const [round, bucket] of groups) {
    bucket.sort((left, right) => left.seq - right.seq);
    let anchor = legacyToolResultAnchor(rows, round);
    for (const row of bucket) {
      if (!hasToolResultBlock(row.messages[0])) continue;
      if (anchor === undefined) {
        anchor = row.dedupKey; // 首片自己当锚点（与旧写侧「第一个结果行无 partOf」同形）
        continue;
      }
      row.partOf = anchor;
    }
  }
  return interleaveMaterializedRows(rows, groups);
}
