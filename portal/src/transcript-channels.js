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
//     真正的排他由迁移 0076 的唯一索引兜住；`INSERT` 撞 23505 后**重读一次**再判，于是并发同键
//     两条写里后到那条一定拿到与前一条一致的答案（幂等或冲突），不会各落一行、也不会把冲突报成幂等。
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
  if (!Number.isSafeInteger(row.round)) {
    return `the message row ${at} carries a \`round\` that is not a safe integer`
      + ` — received ${describeValue(row.round)}.`;
  }
  if (!Number.isSafeInteger(row.seq) || row.seq < 0) {
    return `the message row ${at} carries a \`seq\` that is not a non-negative safe integer`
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
 * `eventKey` 必填非空串（它就是幂等键）；`kind` 是事件类型名（读回与排障都要它）；`round` 可空，
 * 给了就必须是安全整数；`payload` 给了必须是 JSON 值（本列是 jsonb，`undefined` 视作缺席）。
 * @param {any} event `{eventKey, kind, round?, payload?, invocationId?, ts?}`
 * @returns {string|null} 一句问题描述；`null` = 形状合法
 */
export function eventRowWriteProblem(event) {
  if (event === null || typeof event !== 'object' || Array.isArray(event)) {
    return `the event row must be a plain object — received ${describeValue(event)}.`
      + ' The events channel (store v2 §2.3) takes'
      + ' `{ eventKey, kind, round?, payload?, invocationId?, ts }`.';
  }
  const key = event.eventKey;
  if (!(typeof key === 'string' && key !== '')) {
    const kind = typeof event.kind === 'string' && event.kind !== '' ? ` (kind=${String(event.kind)})` : '';
    return `the event${kind} carries an \`eventKey\` that is not a non-empty string — received ${describeValue(key)}.`
      + ' The events channel (store v2 §2.3) dedups by the row\'s own `eventKey`'
      + ' (`<kind>:<natural key>`, derived deterministically from the fact content);'
      + ' without it the row cannot be deduped, so the write is rejected and nothing lands.';
  }
  if (event.kind !== undefined && !(typeof event.kind === 'string' && event.kind !== '')) {
    return `the event \`${String(key)}\` carries a \`kind\` that is not a non-empty string`
      + ` — received ${describeValue(event.kind)}.`;
  }
  if (event.round !== undefined && event.round !== null && !Number.isSafeInteger(event.round)) {
    return `the event \`${String(key)}\` carries a \`round\` that is not a safe integer`
      + ` — received ${describeValue(event.round)}.`;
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

/** 把一条 DB message 行拼回写侧交进来的那一行（未知字段无处存 ⇒ 列就是列；`append_seq` 非可枚举）。 */
function mapMessageRow(r) {
  const row = { round: r.round, seq: r.seq, role: r.role, origin: r.origin, message: r.message };
  if (r.ext_id !== null && r.ext_id !== undefined) row.extId = r.ext_id;
  if (r.ts !== null && r.ts !== undefined) row.ts = r.ts;
  Object.defineProperty(row, 'append_seq', { value: r.append_seq, enumerable: false });
  return row;
}

/** 把一条 DB event 行拼回写侧交进来的那一行（`payload` 原样，缺席 ⇒ 键不出现）。 */
function mapEventRow(r) {
  const event = { eventKey: r.event_key, kind: r.kind };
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

/** `23505` = unique_violation：唯一索引兜底撞上了。 */
function isUniqueViolation(err) {
  return err?.code === '23505' || /duplicate key value violates unique constraint/i.test(String(err?.message ?? ''));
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
    `SELECT round, seq, role, origin, message, ext_id, ts, append_seq
       FROM transcript_messages
      WHERE transcript_key = $1 AND round = $2 AND seq = $3`,
    [key, row.round, row.seq],
  );
  const selectByExt = () => client.query(
    `SELECT round, seq, role, origin, message, ext_id, ts, append_seq
       FROM transcript_messages
      WHERE transcript_key = $1 AND ext_id = $2`,
    [key, row.extId],
  );

  // 判据顺序与上游 file store 一致：主键 `(round, seq)` 先，`extId` 第二唯一键后。
  const byPair = await selectByPair();
  if (byPair.rows.length > 0) {
    const existing = existingOf(byPair.rows[0], 'message');
    if (samePayload(existing.record, row, { messageChannel: true })) {
      return { inserted: false, existing: existing.record };
    }
    return { inserted: false, existing: existing.record, conflictKey: messageChannelKey(row), conflict: channelConflict({ runId, key: messageChannelKey(row), existing, incoming: row, channel: 'message' }) };
  }
  if (row.extId !== undefined && row.extId !== null && row.extId !== '') {
    const byExt = await selectByExt();
    if (byExt.rows.length > 0) {
      const existing = existingOf(byExt.rows[0], 'message');
      if (samePayload(existing.record, row, { messageChannel: true })) {
        return { inserted: false, existing: existing.record };
      }
      return { inserted: false, existing: existing.record, conflictKey: messageExtChannelKey(row), conflict: channelConflict({ runId, key: messageExtChannelKey(row), existing, incoming: row, channel: 'message' }) };
    }
  }

  try {
    await client.query(
      `INSERT INTO transcript_messages
         (transcript_key, round, seq, role, origin, message, ext_id, ts)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [key, row.round, row.seq, row.role, row.origin, JSON.stringify(row.message),
        row.extId ?? null, row.ts ?? null],
    );
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    // 并发窗口：上面两次读都没看见，落盘时被另一条写抢先 ⇒ 重读一次按同一把尺判。
    // 事务里 23505 之后语句失败但不中止（单语句错误），重读仍可用；调用方的事务照样能提交。
    const retry = await selectByPair();
    if (retry.rows.length > 0) {
      const existing = existingOf(retry.rows[0], 'message');
      if (samePayload(existing.record, row, { messageChannel: true })) {
        return { inserted: false, existing: existing.record };
      }
      return { inserted: false, existing: existing.record, conflictKey: messageChannelKey(row), conflict: channelConflict({ runId, key: messageChannelKey(row), existing, incoming: row, channel: 'message' }) };
    }
    const retryExt = (row.extId !== undefined && row.extId !== null && row.extId !== '') ? await selectByExt() : { rows: [] };
    if (retryExt.rows.length > 0) {
      const existing = existingOf(retryExt.rows[0], 'message');
      if (samePayload(existing.record, row, { messageChannel: true })) {
        return { inserted: false, existing: existing.record };
      }
      return { inserted: false, existing: existing.record, conflictKey: messageExtChannelKey(row), conflict: channelConflict({ runId, key: messageExtChannelKey(row), existing, incoming: row, channel: 'message' }) };
    }
    throw err;
  }
  return { inserted: true };
}

/**
 * 写一条 events 行（幂等键 `eventKey`，判据同上）。返回形状与 `insertMessageRow` 一致。
 * @param {{query:(sql:string,params?:any[])=>Promise<any>}} client
 * @param {{runId?:string, key:string, event:object}} input
 */
export async function insertEventRow(client, { runId, key, event }) {
  const selectByKey = () => client.query(
    `SELECT event_key, kind, round, payload, invocation_id, ts, append_seq
       FROM transcript_events
      WHERE transcript_key = $1 AND event_key = $2`,
    [key, event.eventKey],
  );
  const existing0 = existingOf((await selectByKey()).rows[0] ?? null, 'event');
  if (existing0) {
    if (samePayload(existing0.record, event, { eventChannel: true })) {
      return { inserted: false, existing: existing0.record };
    }
    return { inserted: false, existing: existing0.record, conflictKey: eventChannelKey(event), conflict: channelConflict({ runId, key: eventChannelKey(event), existing: existing0, incoming: event, channel: 'event' }) };
  }
  try {
    await client.query(
      `INSERT INTO transcript_events
         (transcript_key, event_key, kind, round, payload, invocation_id, ts)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
      [key, event.eventKey, event.kind ?? null,
        event.round === undefined ? null : event.round,
        event.payload === undefined ? null : JSON.stringify(event.payload),
        event.invocationId ?? null, event.ts ?? null],
    );
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const retry = existingOf((await selectByKey()).rows[0] ?? null, 'event');
    if (retry) {
      if (samePayload(retry.record, event, { eventChannel: true })) {
        return { inserted: false, existing: retry.record };
      }
      return { inserted: false, existing: retry.record, conflictKey: eventChannelKey(event), conflict: channelConflict({ runId, key: eventChannelKey(event), existing: retry, incoming: event, channel: 'event' }) };
    }
    throw err;
  }
  return { inserted: true };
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
    `SELECT round, seq, role, origin, message, ext_id, ts, append_seq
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
    `SELECT event_key, kind, round, payload, invocation_id, ts, append_seq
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

/** 读 `append_seq`：PG 的 bigint 在 node-postgres 里是**字符串**，字符串也照收（上游 `readAppendSeq` 同口径）。 */
function readAppendSeq(row) {
  const v = row?.append_seq;
  if (v === undefined || v === null) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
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

/**
 * 读侧合并（**口径**照上游 `mergeMessageChannelRows`，实现按本站媒体重写，issue #1347）。
 *
 * 上游文件媒体里 `roundRows` 与侧车行没有共同序，只能靠「同轮内：正文之前的行之后、正文之后的行
 * 之前」那条启发式落位。**本站两张表共用同一条 `append_seq` 序列**（迁移 0076）⇒ 落盘全序就在数据上，
 * 合并 = 按 `append_seq` 归并，正是那条启发式想复原的东西（上游也把 `append_seq` 随物化行带上，
 * 理由写在 `src/store/message-rows.js` 文件头）。
 *
 * 三条硬保证（逐条对应上游 §3）：
 *   ① `messageRows` 为空 ⇒ 返回**入参数组本身**（旧账本只有轮行 ⇒ `load()`/`loadRawRows()`/
 *      `getSessionTranscript` 逐字不变，金样夹具与新测试都拿这条判）；
 *   ② 同一轮里第 2 条起的 `tool_result` 通道行拿 `partOf` 指认首片（首片 = 本轮 seq 最小的那条，
 *      与轮通道里已有的旧 `tool_result` 行同一条归并锚点规则）⇒ 折叠面拼回「一轮一条聚合消息」，
 *      不靠 `round` 当聚合 key（一轮还能再切逻辑段）；
 *   ③ 两侧都带 `append_seq` ⇒ 按它归并；任一侧缺号 ⇒ 通道行接在尾部（顺序仍由数据决定，不猜）。
 *
 * @param {any[]} roundRows 轮账本行（已按 `append_seq` 升序）
 * @param {any[]} messageRows `selectMessageRows` 的返回
 * @param {string} key transcript key
 * @returns {any[]} 合并后的账本行（新数组；无可合并的东西时就是 `roundRows` 本身）
 */
export function mergeChannelRows(roundRows, messageRows, key) {
  const rounds = roundRows ?? [];
  const materialized = (messageRows ?? [])
    .map((row) => materializeMessageChannelRow(row, key))
    .filter((row) => row !== null);
  if (materialized.length === 0) return roundRows;

  // §3 第 2 条：同轮 `tool_result` 归并到同一条逻辑消息（锚点 = 本轮 seq 最小的那条）。
  /** @type {Map<number, string>} */
  const anchors = new Map();
  for (const row of materialized) {
    const [only] = row.messages;
    if (!hasToolResultBlock(only)) continue;
    const existing = legacyToolResultAnchor(rounds.filter((r) => r?.round === row.round), row.round)
      ?? anchors.get(row.round);
    if (existing !== undefined) {
      row.partOf = existing;
    } else {
      anchors.set(row.round, row.dedupKey);
    }
  }

  const allOrdered = [...rounds, ...materialized].every((row) => readAppendSeq(row) !== undefined);
  if (!allOrdered) return [...rounds, ...materialized];
  const merged = [];
  let i = 0;
  let j = 0;
  while (i < rounds.length && j < materialized.length) {
    if (readAppendSeq(materialized[j]) < readAppendSeq(rounds[i])) {
      merged.push(materialized[j]);
      j += 1;
    } else {
      merged.push(rounds[i]);
      i += 1;
    }
  }
  while (i < rounds.length) { merged.push(rounds[i]); i += 1; }
  while (j < materialized.length) { merged.push(materialized[j]); j += 1; }
  return merged;
}
