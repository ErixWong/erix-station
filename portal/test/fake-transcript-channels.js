// issue #1347 切片 A：`transcript_messages` / `transcript_events` 两条通道的**内存 SQL 仿真**（测试共用件）。
//
// 为什么是一份而不是两份：这条通道的判据在 `portal/src/transcript-channels.js`（幂等键、冲突、
// 合并投影、`append_seq` 保序），而消费它的读口有**三个**——`transcript-store.js`（runner 侧 store 契约套件）、
// `internal.js` 的 `getSessionMessages/getSessionEvents`（端点单测）、`internal.js#getSessionTranscript`
// （合并读面）。各写一份 fake 就会各抄一遍判据 ⇒ 判据改了 fake 不变，测试照样绿（本站踩过这坑，
// 见 `transcript-store.test.js` 的「判据从 SQL 文本里读」注释）。
//
// 用法（两个 fake pool 里各插一段，命中即返回，未命中交回调用方继续自己的分支）：
//   const tables = createChannelTables({ nextSeq: () => ++this._claim });   // 与轮记录共享一条 append_seq
//   const hit = handleTranscriptChannelSql(tables, sql, params);
//   if (hit) return hit;
//
// ⚠ 这里**不重做**幂等判据：写侧的 SELECT 只负责把既存行原样交回，幂等/冲突判定仍由产品代码
// （`insertMessageRow` / `insertEventRow`）用同一把尺（payload 指纹）做。fake 只做「表 + 唯一索引」。
//
// 评审 #1350 的两条 fake 纪律（finding 7 / finding 4）：
//   · `nextSeq` **默认是单调递增**的计数器（旧默认恒返 1 ⇒ 「跨通道入档时序」这条判据在 fake 上恒真，
//     判别力为零）；从既有行的最大 `append_seq` 起继续发号，重放/拼接表都不会撞号。
//   · 两张表的唯一约束**必须真强制**：messages 的 `(transcript_key, round, seq)`（表级 UNIQUE）与
//     `(transcript_key, ext_id) WHERE ext_id IS NOT NULL`（部分唯一索引）、events 的
//     `(transcript_key, event_key)`。写了仲裁（`ON CONFLICT DO NOTHING`）⇒ 撞键**返回 0 行**（真库语义，
//     事务不中止）；没写仲裁 ⇒ 抛 `23505`。⇒ 「同键异载荷走冲突路径」在单测里是真的发生，
//     而不是「fake 允许多行、产品恰好读到了第一行」。
//   · `extra` 列（未知顶层字段）也仿真：未知键写进 `extra`、读回时由产品摊平 ⇒ 契约的保真口径在
//     fake 上同样成立（否则「带未知字段的重放」会变成假冲突而测不出来）。
import { mergeChannelRows, messageRowWriteProblem, eventRowWriteProblem,
  messageChannelKey, messageExtChannelKey, messagePayloadFingerprint, eventPayloadFingerprint,
  MESSAGE_ROW_COLUMNS, EVENT_ROW_COLUMNS, unknownTopLevelFields } from '../src/transcript-channels.js';
import { dedupPayloadConflict, samePayload } from '../src/transcript-payload.js';

/** `23505` = unique_violation：与真库同形（只有**没写仲裁**的 INSERT 才会撞出来）。 */
function uniqueViolation(constraint) {
  const err = new Error(`duplicate key value violates unique constraint "${constraint}"`);
  err.code = '23505';
  return err;
}

/** 默认号源：从既有行的最大 `append_seq` 起**单调递增**（finding 7：恒返 1 等于没有判据）。 */
function defaultSeq(tables) {
  let last = 0;
  for (const row of [...tables.messages, ...tables.events]) {
    last = Math.max(last, Number(row.append_seq ?? row.created_at ?? 0));
  }
  return () => { last += 1; return last; };
}

/**
 * @param {{nextSeq?:()=>number, messages?:any[], events?:any[]}} options `nextSeq` = 跨通道单调序列
 *   （真库是 `append_seq` 序列，迁移 0076；测试里必须与轮记录共用一个计数器，否则「跨通道入档时序」
 *   这条判据在 fake 上是假的）。缺省 ⇒ 本表自己的单调计数器。
 */
export function createChannelTables({ nextSeq = null, messages = [], events = [] } = {}) {
  const tables = { messages, events, nextSeq: null };
  tables.nextSeq = nextSeq ?? defaultSeq(tables);
  return tables;
}

/** 表行 → 读口列（jsonb 列回对象；缺席列回 `null`，不是「没有这个键」）。 */
function messageColumns(row) {
  return {
    round: row.round, seq: row.seq, role: row.role, origin: row.origin, message: row.message,
    ext_id: row.ext_id ?? null, ts: row.ts ?? null, append_seq: row.append_seq,
    extra: row.extra ?? {},
  };
}

function eventColumns(row) {
  return {
    event_key: row.event_key, kind: row.kind ?? null, round: row.round ?? null,
    payload: row.payload ?? null, invocation_id: row.invocation_id ?? null,
    ts: row.ts ?? null, append_seq: row.append_seq,
    extra: row.extra ?? {},
  };
}

const seqOf = (row) => Number(row.append_seq ?? row.created_at ?? 0);

/** messages 的两把唯一键：主键 `(transcript_key, round, seq)` 与部分唯一 `(transcript_key, ext_id)`。 */
function messageConflict(tables, candidate) {
  const pair = tables.messages.find((x) => x.transcript_key === candidate.transcript_key
    && Number(x.round) === Number(candidate.round) && Number(x.seq) === Number(candidate.seq));
  if (pair) return 'transcript_messages_transcript_key_round_seq_key';
  if (candidate.ext_id !== null && candidate.ext_id !== undefined) {
    const ext = tables.messages.find((x) => x.transcript_key === candidate.transcript_key
      && x.ext_id === candidate.ext_id);
    if (ext) return 'transcript_messages_key_ext_id_uq';
  }
  return null;
}

function eventConflict(tables, candidate) {
  const hit = tables.events.find((x) => x.transcript_key === candidate.transcript_key
    && x.event_key === candidate.event_key);
  return hit ? 'transcript_events_transcript_key_event_key_key' : null;
}

/**
 * 命中通道 SQL ⇒ `{rows, rowCount}`；不是通道 SQL ⇒ `null`（调用方继续自己的分支）。
 * @param {object} tables `createChannelTables` 的表
 * @param {string} sql 产品发来的 SQL
 * @param {any[]} params 参数
 * @param {{readRoundRows?:({key:string})=>any[]}} [_options] 兼容旧调用点：合并读面已改成
 *   「轮腿 = `readRoundRows` 那条 SELECT + messages 腿 = 本文件的读口 + JS 侧 `mergeChannelRows`」
 *   ⇒ 这里不再需要轮腿（第三参保留是为了两个 fake pool 的调用点不必同批改）。
 */
export function handleTranscriptChannelSql(tables, sql, params = [], _options = {}) {
  const s = String(sql).replace(/\s+/g, ' ').trim();
  const key = params[0];

  // 点查（幂等判据的第一腿）：主键 `(round, seq)`。
  if (/^SELECT round, seq, role, origin, message, ext_id, ts, append_seq, extra FROM transcript_messages WHERE transcript_key = \$1 AND round = \$2 AND seq = \$3$/i.test(s)) {
    const [, round, seq] = params;
    const hit = tables.messages.find((x) => x.transcript_key === key
      && Number(x.round) === Number(round) && Number(x.seq) === Number(seq));
    const rows = hit ? [messageColumns(hit)] : [];
    return { rows, rowCount: rows.length };
  }
  // 点查（第二唯一键）：`ext_id`。
  if (/^SELECT round, seq, role, origin, message, ext_id, ts, append_seq, extra FROM transcript_messages WHERE transcript_key = \$1 AND ext_id = \$2$/i.test(s)) {
    const [, extId] = params;
    const hit = tables.messages.find((x) => x.transcript_key === key && x.ext_id === extId);
    const rows = hit ? [messageColumns(hit)] : [];
    return { rows, rowCount: rows.length };
  }
  // `loadMessages` 的整通道读：按 `append_seq` 升序。
  if (/^SELECT round, seq, role, origin, message, ext_id, ts, append_seq, extra FROM transcript_messages WHERE transcript_key = \$1 ORDER BY append_seq ASC$/i.test(s)) {
    const rows = tables.messages.filter((x) => x.transcript_key === key)
      .sort((a, b) => seqOf(a) - seqOf(b)).map(messageColumns);
    return { rows, rowCount: rows.length };
  }
  // 写侧（messages）：`extra` 是第九参（未知顶层字段）；仲裁 = `ON CONFLICT DO NOTHING`（可选写出：
  // **没写仲裁 ⇒ 本函数照真库抛 23505**，于是「产品删掉仲裁」在单测里会直接撞出来，而不是静默多行）。
  if (/^INSERT INTO transcript_messages \(transcript_key, round, seq, role, origin, message, ext_id, ts, extra\) VALUES \(\$1, \$2, \$3, \$4, \$5, \$6::jsonb, \$7, \$8, \$9::jsonb\)(?: ON CONFLICT DO NOTHING)? RETURNING id$/i.test(s)) {
    const [transcriptKey, round, seq, role, origin, message, ext_id, ts, extra] = params;
    const candidate = { transcript_key: transcriptKey, round, seq, role, origin,
      message: JSON.parse(message), ext_id: ext_id ?? null, ts: ts ?? null,
      extra: extra ? JSON.parse(extra) : {}, append_seq: tables.nextSeq() };
    const constraint = messageConflict(tables, candidate);
    if (constraint) {
      if (!/ON CONFLICT DO NOTHING/i.test(s)) throw uniqueViolation(constraint);
      return { rows: [], rowCount: 0 };   // 真库：跳过这一行，**事务不中止**
    }
    tables.messages.push(candidate);
    return { rows: [{ id: `tm-${tables.messages.length}` }], rowCount: 1 };
  }

  if (/^SELECT event_key, kind, round, payload, invocation_id, ts, append_seq, extra FROM transcript_events WHERE transcript_key = \$1 AND event_key = \$2$/i.test(s)) {
    const [, eventKey] = params;
    const hit = tables.events.find((x) => x.transcript_key === key && x.event_key === eventKey);
    const rows = hit ? [eventColumns(hit)] : [];
    return { rows, rowCount: rows.length };
  }
  if (/^SELECT event_key, kind, round, payload, invocation_id, ts, append_seq, extra FROM transcript_events WHERE transcript_key = \$1 ORDER BY append_seq ASC$/i.test(s)) {
    const rows = tables.events.filter((x) => x.transcript_key === key)
      .sort((a, b) => seqOf(a) - seqOf(b)).map(eventColumns);
    return { rows, rowCount: rows.length };
  }
  if (/^INSERT INTO transcript_events \(transcript_key, event_key, kind, round, payload, invocation_id, ts, extra\) VALUES \(\$1, \$2, \$3, \$4, \$5::jsonb, \$6, \$7, \$8::jsonb\)(?: ON CONFLICT DO NOTHING)? RETURNING id$/i.test(s)) {
    const [transcriptKey, event_key, kind, round, payload, invocation_id, ts, extra] = params;
    const candidate = { transcript_key: transcriptKey, event_key, kind: kind ?? null,
      round: round ?? null, payload: payload === null || payload === undefined ? null : JSON.parse(payload),
      invocation_id: invocation_id ?? null, ts: ts ?? null,
      extra: extra ? JSON.parse(extra) : {}, append_seq: tables.nextSeq() };
    const constraint = eventConflict(tables, candidate);
    if (constraint) {
      if (!/ON CONFLICT DO NOTHING/i.test(s)) throw uniqueViolation(constraint);
      return { rows: [], rowCount: 0 };
    }
    tables.events.push(candidate);
    return { rows: [{ id: `te-${tables.events.length}` }], rowCount: 1 };
  }

  return null;
}

/**
 * 两张通道表的**内存桩**（同一份判据的第三种用法：扮 store 的测试只要「表 + 幂等判据」，
 * 不必经过 SQL 文本）。判据与 `transcript-channels.js` 同源：守卫、幂等键、载荷指纹。
 */
export function createChannelStub(tables = createChannelTables()) {
  const keyOf = (key) => String(key ?? 'default');
  const rowsFor = (rows, key) => rows.filter((x) => x.transcript_key === keyOf(key));
  return {
    tables,
    /** 该 key 的 messages 通道**列形行**（未物料化）：`mergeChannelRows` 要吃的就是这一形
     * （`mergeChannelRows(roundRows, stub.messageChannelRows(key), key)`）。
     * ⚠ 不要把 `loadMessages()` 的产物再喂给 `mergeChannelRows` —— 那是**已物料化**的行，
     * 没有 `message` 格，二次物料化会被整批丢掉（`materializeMessageChannelRow` 判 `null`）。 */
    messageChannelRows(key) {
      return rowsFor(tables.messages, key).slice().sort((a, b) => seqOf(a) - seqOf(b));
    },
    async appendEvent(key, event) {
      const problem = eventRowWriteProblem(event);
      if (problem) throw new TypeError(`appendEvent: ${problem}`);
      const rows = rowsFor(tables.events, key);
      const hit = rows.find((x) => x.event_key === event.eventKey);
      if (hit) {
        const existing = eventFromColumns(hit);
        if (samePayload(existing, event, { eventChannel: true })) return false;
        throw dedupPayloadConflict({
          runId: keyOf(key), key: event.eventKey, existing, incoming: event,
          existingFingerprint: eventPayloadFingerprint(existing), incomingFingerprint: eventPayloadFingerprint(event),
          eventChannel: true,
        });
      }
      tables.events.push({
        transcript_key: keyOf(key), event_key: event.eventKey, kind: event.kind,
        round: event.round ?? null, payload: event.payload ?? null,
        invocation_id: event.invocationId ?? null, ts: event.ts ?? null,
        extra: unknownTopLevelFields(event, EVENT_ROW_COLUMNS), append_seq: tables.nextSeq(),
      });
      return true;
    },
    async loadEvents(key) {
      return rowsFor(tables.events, key)
        .sort((a, b) => seqOf(a) - seqOf(b))
        .map((x) => eventFromColumns(x));
    },
    async appendMessage(key, row) {
      const problem = messageRowWriteProblem(row);
      if (problem) throw new TypeError(`appendMessage: ${problem}`);
      const rows = rowsFor(tables.messages, key);
      const byPair = rows.find((x) => Number(x.round) === Number(row.round) && Number(x.seq) === Number(row.seq));
      const hit = byPair ?? (row.extId ? rows.find((x) => x.ext_id === row.extId) : undefined);
      if (hit) {
        const existing = messageFromColumns(hit);
        if (samePayload(existing, row, { messageChannel: true })) return false;
        const conflictKey = byPair ? messageChannelKey(row) : messageExtChannelKey(row);
        throw dedupPayloadConflict({
          runId: keyOf(key), key: conflictKey, existing, incoming: row,
          existingFingerprint: messagePayloadFingerprint(existing), incomingFingerprint: messagePayloadFingerprint(row),
          messageChannel: true,
        });
      }
      tables.messages.push({
        transcript_key: keyOf(key), round: row.round, seq: row.seq, role: row.role, origin: row.origin,
        message: row.message, ext_id: row.extId ?? null, ts: row.ts ?? null,
        extra: unknownTopLevelFields(row, MESSAGE_ROW_COLUMNS), append_seq: tables.nextSeq(),
      });
      return true;
    },
    async loadMessages(key) {
      return rowsFor(tables.messages, key)
        .sort((a, b) => seqOf(a) - seqOf(b))
        .map((x) => messageFromColumns(x));
    },
  };
}

/** 列形 → 写侧形状（`extra` 摊平，与产品 `mapMessageRow` / `mapEventRow` 同口径）。 */
function messageFromColumns(x) {
  const row = { ...(x.extra ?? {}), round: x.round, seq: x.seq, role: x.role, origin: x.origin, message: x.message };
  if (x.ext_id !== null && x.ext_id !== undefined) row.extId = x.ext_id;
  if (x.ts !== null && x.ts !== undefined) row.ts = x.ts;
  return row;
}

function eventFromColumns(x) {
  const event = { ...(x.extra ?? {}), eventKey: x.event_key, kind: x.kind };
  if (x.round !== null && x.round !== undefined) event.round = x.round;
  if (x.payload !== null && x.payload !== undefined) event.payload = x.payload;
  if (x.invocation_id !== null && x.invocation_id !== undefined) event.invocationId = x.invocation_id;
  if (x.ts !== null && x.ts !== undefined) event.ts = x.ts;
  return event;
}

/**
 * 不扮通道表的 fake 用的**一行回落**：这些文件的用例不碰通道（没人调 `appendMessage`/`appendEvent`），
 * 但产品现在每一次账本读都会多问一句 `transcript_messages` ⇒ 它们的 fake 必须能说「那张表是空的」。
 * 空表是**诚实回答**（不是默许）：`loadMessages` 空 ⇒ 合并投影不产生任何行 ⇒ 旧账本逐字不变。
 * 真正的通道判据在 `transcript-store.test.js`（上游契约套件逐格真跑）与本文件的 SQL 仿真里。
 */
export function emptyChannelBranch(sql) {
  const s = String(sql).replace(/\s+/g, ' ').trim();
  if (s.includes('FROM transcript_messages') || s.includes('FROM transcript_events')
    || s.includes('INSERT INTO transcript_messages') || s.includes('INSERT INTO transcript_events')) {
    return { rows: [], rowCount: 0 };
  }
  return null;
}

/**
 * issue #261231-09（方案 C）：为「会写 pending 事件」的测试 harness 提供**真通道腿**（代替
 * `emptyChannelBranch`）：`emptyChannelBranch` 对 `INSERT INTO transcript_events` 也回 `{rows:[],rowCount:0}`，
 * 会让 `appendEvent` 把一次正常写入误读成「插前没看见、插时撞键」的 vanishing 冲突。
 * 本工厂开一份真 `createChannelTables()` 并把通道 SQL 交给 `handleTranscriptChannelSql`（与产品同一把尺）。
 * @returns {{ tables: any, handle: (sql:string, params?:any[])=>({rows,rowCount}|null) }}
 *   `handle` 命中通道 SQL ⇒ 回结果（与 `emptyChannelBranch` 可直接替换），否则 null。
 */
export function createChannelHandler(seed = {}) {
  const tables = createChannelTables({ messages: seed.messages ?? [], events: seed.events ?? [] });
  return {
    tables,
    handle: (sql, params = []) => handleTranscriptChannelSql(tables, sql, params, { readRoundRows: () => [] }),
  };
}

/**
 * 把桩里的 messages 通道行**投影成旧 `kind:"message"` 账本行**（口径与产品同一个件：
 * `transcript-channels.js#mergeChannelRows`）。引擎 0.44「换道」（#1270/#1274 §12.2）后，
 * 正文行走 `store.appendMessage` 而不是 `appendRound`，所以「只记账」的 store 桩必须把
 * 通道行合进 `load()`——否则引擎自己读回去的账本就没有正文行（折叠/回放用例当场假红）。
 * 只适用「轮腿为空」的桩；轮腿不空时用 `stub.messageChannelRows(key)` + `mergeChannelRows`
 * （否则已物料化的行会被二次物料化滤光）。
 */
export function projectMessageRows(stub, key) {
  return mergeChannelRows([], stub.tables.messages.filter((x) => x.transcript_key === String(key ?? 'default')), key ?? 'default');
}

/** 断言辅助：把表里的行摊成可比较的扁平事实（测试里比逐条挖列方便）。 */
export function channelFacts(tables) {
  return {
    messages: tables.messages.map((x) => ({
      key: x.transcript_key, round: x.round, seq: x.seq, role: x.role, origin: x.origin,
      message: x.message, extId: x.ext_id ?? null, ts: x.ts ?? null,
      extra: x.extra ?? {}, appendSeq: x.append_seq,
    })),
    events: tables.events.map((x) => ({
      key: x.transcript_key, eventKey: x.event_key, kind: x.kind ?? null, round: x.round ?? null,
      payload: x.payload ?? null, invocationId: x.invocation_id ?? null, ts: x.ts ?? null,
      extra: x.extra ?? {}, appendSeq: x.append_seq,
    })),
  };
}
