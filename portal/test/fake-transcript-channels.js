// issue #1347 切片 A：`transcript_messages` / `transcript_events` 两条通道的**内存 SQL 仿真**（测试共用件）。
//
// 为什么是一份而不是两份：这条通道的判据在 `portal/src/transcript-channels.js`（幂等键、冲突、
// 合并投影、`append_seq` 保序），而消费它的读口有**三个**——`transcript-store.js`（runner 侧 store 契约套件）、
// `internal.js` 的 `getSessionMessages/getSessionEvents`（端点单测）、`internal.js#getSessionTranscript`
// （合并投影）。各写一份 fake 就会各抄一遍判据 ⇒ 判据改了 fake 不变，测试照样绿（本站踩过这坑，
// 见 `transcript-store.test.js` 的「判据从 SQL 文本里读」注释）。
//
// 用法（两个 fake pool 里各插一段，命中即返回，未命中交回调用方继续自己的分支）：
//   const tables = createChannelTables({ nextSeq: () => ++this._claim });   // 与轮记录共享一条 append_seq
//   const hit = handleTranscriptChannelSql(tables, sql, params, { readRoundRows });
//   if (hit) return hit;
//
// ⚠ 这里**不重做**幂等判据：写侧的 SELECT 只负责把既存行原样交回，幂等/冲突判定仍由产品代码
// （`insertMessageRow` / `insertEventRow`）用同一把尺（payload 指纹）做。fake 只做「表 + 唯一索引」。
import { materializeMessageChannelRow, mergeChannelRows, messageRowWriteProblem, eventRowWriteProblem,
  messageChannelKey, messageExtChannelKey, messagePayloadFingerprint, eventPayloadFingerprint } from '../src/transcript-channels.js';
import { dedupPayloadConflict, samePayload } from '../src/transcript-payload.js';

/** `23505` = unique_violation：与真库同形，产品的 `isUniqueViolation` 据此走「重读一次按同一把尺判」。 */
function uniqueViolation(constraint) {
  const err = new Error(`duplicate key value violates unique constraint "${constraint}"`);
  err.code = '23505';
  return err;
}

/**
 * @param {{nextSeq?:()=>number}} options `nextSeq` = 跨通道单调序列（真库是 `append_seq` 序列，
 *   迁移 0076；测试里必须与轮记录共用一个计数器，否则「跨通道入档时序」这条判据在 fake 上是假的）
 */
export function createChannelTables({ nextSeq = () => 1, messages = [], events = [] } = {}) {
  return { messages, events, nextSeq };
}

/** 表行 → 读口列（jsonb 列回对象；缺席列回 `null`，不是「没有这个键」）。 */
function messageColumns(row) {
  return {
    round: row.round, seq: row.seq, role: row.role, origin: row.origin, message: row.message,
    ext_id: row.ext_id ?? null, ts: row.ts ?? null, append_seq: row.append_seq,
  };
}

function eventColumns(row) {
  return {
    event_key: row.event_key, kind: row.kind ?? null, round: row.round ?? null,
    payload: row.payload ?? null, invocation_id: row.invocation_id ?? null,
    ts: row.ts ?? null, append_seq: row.append_seq,
  };
}

const seqOf = (row) => Number(row.append_seq ?? row.created_at ?? 0);

/**
 * 命中通道 SQL ⇒ `{rows, rowCount}`；不是通道 SQL ⇒ `null`（调用方继续自己的分支）。
 * @param {{readRoundRows?:({key:string})=>any[]}} options 合并读面（getSessionTranscript 的 UNION ALL）
 *   需要轮记录那一腿时传入；不传 ⇒ UNION 那一支不接（让调用方的 fake 当场报「unexpected SQL」，
 *   而不是悄悄给一个「只有通道行」的假投影）。
 */
export function handleTranscriptChannelSql(tables, sql, params = [], { readRoundRows = null } = {}) {
  const s = String(sql).replace(/\s+/g, ' ').trim();

  // ── 合并读面：internal.js#getSessionTranscript 的 UNION ALL（轮记录 ⊕ messages 通道投影）──
  if (s.startsWith('SELECT round, record, append_seq FROM (') && s.includes('transcript_messages')) {
    if (typeof readRoundRows !== 'function') return null;
    const key = params[0];
    const limit = params.at(-1);
    const cursor = params.slice(1, -1); // [cursorRound, cursorSeq] 或 []
    const rounds = readRoundRows({ key })
      .map((x) => ({ round: x.round, record: x.record, append_seq: seqOf(x) }));
    const projected = tables.messages
      .filter((x) => x.transcript_key === key)
      .map((x) => ({
        round: x.round,
        record: materializeMessageChannelRow(messageColumns(x), key),
        append_seq: x.append_seq,
      }));
    let rows = [...rounds, ...projected].sort((a, b) => (a.round - b.round) || (a.append_seq - b.append_seq));
    if (cursor.length >= 2) {
      // 真 SQL 是 `(round, append_seq) > ($2::int, $3::bigint)` ⇒ 游标两个位都是**字符串**
      //（`append_seq` 是 bigint，可能超 MAX_SAFE_INTEGER）⇒ 比较前各自转回数值，
      // 不许拿 `===` 比 number 与 string（那样同轮的后续行会全部静悄悄丢）。数与字都是故意的。
      const cursorRound = Number(cursor[0]);
      const cursorSeq = BigInt(String(cursor[1]));
      rows = rows.filter((x) => Number(x.round) > cursorRound
        || (Number(x.round) === cursorRound && BigInt(String(x.append_seq)) > cursorSeq));
    }
    return {
      rows: rows.slice(0, limit).map((x) => ({ round: x.round, record: x.record, append_seq: String(x.append_seq) })),
      rowCount: Math.min(limit, rows.length),
    };
  }

  // ── messages：主键点查 (round, seq) ──
  if (s.includes('FROM transcript_messages') && s.includes('round = $2')) {
    const [key, round, seq] = params;
    const rows = tables.messages
      .filter((x) => x.transcript_key === key && x.round === round && x.seq === seq)
      .map(messageColumns);
    return { rows, rowCount: rows.length };
  }
  // ── messages：第二唯一键点查 (key, ext_id) ──
  if (s.includes('FROM transcript_messages') && s.includes('ext_id = $2')) {
    const [key, extId] = params;
    const rows = tables.messages
      .filter((x) => x.transcript_key === key && x.ext_id === extId)
      .map(messageColumns);
    return { rows, rowCount: rows.length };
  }
  // ── messages：整通道读（按 append_seq，= 追加顺序）──
  if (s.includes('FROM transcript_messages') && s.includes('ORDER BY append_seq ASC')) {
    const rows = tables.messages
      .filter((x) => x.transcript_key === params[0])
      .sort((a, b) => a.append_seq - b.append_seq)
      .map(messageColumns);
    return { rows, rowCount: rows.length };
  }
  // ── messages：写 ──
  if (s.includes('INSERT INTO transcript_messages')) {
    const [transcript_key, round, seq, role, origin, message, ext_id, ts] = params;
    if (ext_id !== null && ext_id !== undefined
      && tables.messages.some((x) => x.transcript_key === transcript_key && x.ext_id === ext_id)) {
      throw uniqueViolation('transcript_messages_key_ext_idx');
    }
    const row = {
      transcript_key, round, seq, role, origin,
      message: JSON.parse(message), ext_id: ext_id ?? null, ts: ts ?? null,
      append_seq: tables.nextSeq(),
    };
    tables.messages.push(row);
    return { rows: [{ id: `tm${tables.messages.length}` }], rowCount: 1 };
  }

  // ── events：幂等键点查 ──
  if (s.includes('FROM transcript_events') && s.includes('event_key = $2')) {
    const rows = tables.events
      .filter((x) => x.transcript_key === params[0] && x.event_key === params[1])
      .map(eventColumns);
    return { rows, rowCount: rows.length };
  }
  // ── events：整通道读 ──
  if (s.includes('FROM transcript_events') && s.includes('ORDER BY append_seq ASC')) {
    const rows = tables.events
      .filter((x) => x.transcript_key === params[0])
      .sort((a, b) => a.append_seq - b.append_seq)
      .map(eventColumns);
    return { rows, rowCount: rows.length };
  }
  // ── events：写 ──
  if (s.includes('INSERT INTO transcript_events')) {
    const [transcript_key, event_key, kind, round, payload, invocation_id, ts] = params;
    if (tables.events.some((x) => x.transcript_key === transcript_key && x.event_key === event_key)) {
      throw uniqueViolation('transcript_events_key_event_idx');
    }
    tables.events.push({
      transcript_key, event_key, kind: kind ?? null, round: round ?? null,
      payload: payload === null || payload === undefined ? null : JSON.parse(payload),
      invocation_id: invocation_id ?? null, ts: ts ?? null,
      append_seq: tables.nextSeq(),
    });
    return { rows: [{ id: `te${tables.events.length}` }], rowCount: 1 };
  }

  return null;
}

// ── 引擎侧 store 桩（不是 SQL 仿真）────────────────────────────────────────────────
//
// erix-agent 0.44 的 `runToolLoop` 开场就检查 `appendEvent/loadEvents/appendMessage/loadMessages`
// 四方法在场（缺一个 ⇒ `TypeError: required persistence store is missing methods: …`）。
// 任何“真跑一次引擎”的测试（站内折叠、runner 侧回放/评审/模型元数据用例）都得给齐这四个。
// 桩带**真幂等/冲突语义**，判据从 `portal/src/transcript-channels.js` + `transcript-payload.js` 导，
// 不在测试里另抄一把尺；需要比对落盘内容时读 `.tables.messages` / `.tables.events`。
/** @returns {{appendEvent:Function,loadEvents:Function,appendMessage:Function,loadMessages:Function,tables:any}} */
export function createChannelStub() {
  let seq = 0;
  const tables = createChannelTables({ nextSeq: () => (seq += 1) });
  const keyOf = (k) => String(k ?? 'default');
  const rowsFor = (list, key) => list.filter((x) => x.transcript_key === keyOf(key));
  return {
    tables,
    /**
     * 该 key 的 messages 通道**列形行**（未物料化）：`mergeChannelRows` 要吃的就是这一形
     * （它自己会 `materializeMessageChannelRow`）。给「只记账、但要交合并投影」的 store 桩用：
     * `mergeChannelRows(roundRows, stub.messageChannelRows(key), key)`。
     * ⚠ 不要把 `loadMessages()` 的产物再喂给 `mergeChannelRows` —— 那是**已物料化**的行，
     *   再过一次 `materializeMessageChannelRow` 会因为 `row.message` 已是 `undefined` 而被滤光。
     */
    messageChannelRows(key) {
      return rowsFor(tables.messages, key);
    },
    async appendEvent(key, event) {
      const problem = eventRowWriteProblem(event);
      if (problem) throw new TypeError(`appendEvent: ${problem}`);
      const hit = rowsFor(tables.events, key).find((x) => x.event_key === event.eventKey);
      if (hit) {
        const existing = {
          eventKey: hit.event_key, kind: hit.kind ?? undefined, round: hit.round ?? undefined,
          payload: hit.payload ?? undefined, invocationId: hit.invocation_id ?? undefined, ts: hit.ts ?? undefined,
        };
        if (samePayload(existing, event, { eventChannel: true })) return false;
        throw dedupPayloadConflict({
          runId: keyOf(key), key: event.eventKey, existing, incoming: event,
          existingFingerprint: eventPayloadFingerprint(existing), incomingFingerprint: eventPayloadFingerprint(event),
          eventChannel: true,
        });
      }
      tables.events.push({
        transcript_key: keyOf(key), event_key: event.eventKey, kind: event.kind ?? null,
        round: event.round ?? null, payload: event.payload ?? null,
        invocation_id: event.invocationId ?? null, ts: event.ts ?? null, append_seq: tables.nextSeq(),
      });
      return true;
    },
    async loadEvents(key) {
      return rowsFor(tables.events, key)
        .sort((a, b) => a.append_seq - b.append_seq)
        .map((x) => {
          const event = { eventKey: x.event_key, kind: x.kind };
          if (x.round !== null) event.round = x.round;
          if (x.payload !== null) event.payload = x.payload;
          if (x.invocation_id !== null) event.invocationId = x.invocation_id;
          if (x.ts !== null) event.ts = x.ts;
          return event;
        });
    },
    async appendMessage(key, row) {
      const problem = messageRowWriteProblem(row);
      if (problem) throw new TypeError(`appendMessage: ${problem}`);
      const rows = rowsFor(tables.messages, key);
      const byPair = rows.find((x) => x.round === row.round && x.seq === row.seq);
      const hit = byPair ?? (row.extId ? rows.find((x) => x.ext_id === row.extId) : undefined);
      if (hit) {
        const existing = {
          round: hit.round, seq: hit.seq, role: hit.role, origin: hit.origin, message: hit.message,
          extId: hit.ext_id ?? undefined, ts: hit.ts ?? undefined,
        };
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
        message: row.message, ext_id: row.extId ?? null, ts: row.ts ?? null, append_seq: tables.nextSeq(),
      });
      return true;
    },
    async loadMessages(key) {
      return rowsFor(tables.messages, key)
        .sort((a, b) => a.append_seq - b.append_seq)
        .map((x) => {
          const row = { round: x.round, seq: x.seq, role: x.role, origin: x.origin, message: x.message };
          if (x.ext_id !== null) row.extId = x.ext_id;
          if (x.ts !== null) row.ts = x.ts;
          return row;
        });
    },
  };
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
      message: x.message, extId: x.ext_id ?? null, ts: x.ts ?? null, appendSeq: x.append_seq,
    })),
    events: tables.events.map((x) => ({
      key: x.transcript_key, eventKey: x.event_key, kind: x.kind ?? null, round: x.round ?? null,
      payload: x.payload ?? null, invocationId: x.invocation_id ?? null, ts: x.ts ?? null,
      appendSeq: x.append_seq,
    })),
  };
}
