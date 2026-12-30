// issue #1347 切片 A · 评审 #1350 的回归判据（第三方评审逐条修完之后钉住的那批）。
//
// 为什么单开一个文件：这七条 finding 的判据跨「守卫 / 幂等 SQL / 未知字段往返 / 合并顺序」四面，
// 塞进既有文件会把它们的「照 SQL 文本裁决」口径搅浑。本文件只用**产品自己的件**
// （`transcript-channels.js` 的守卫、幂等 SQL、合并）+ `fake-transcript-channels.js` 的表与唯一索引，
// 不重写第二把尺。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  messageRowWriteProblem, eventRowWriteProblem,
  insertMessageRow, insertEventRow, selectMessageRows,
  mergeChannelRows, materializeMessageChannelRow,
  MESSAGE_ROW_COLUMNS, EVENT_ROW_COLUMNS, unknownTopLevelFields, compareAppendSeq,
} from '../src/transcript-channels.js';
import { createChannelTables, handleTranscriptChannelSql } from './fake-transcript-channels.js';

const KEY = 'sess-review-1';
const norm = (sql) => String(sql).replace(/\s+/g, ' ').trim();

/**
 * 「在调用方的事务里」的 fake client（finding 2 的场景就发生在事务内）：
 *   · 表 + 唯一索引仍由 `fake-transcript-channels.js` 扮（仲裁缺失 ⇒ 抛 23505）；
 *   · 一旦某句语句抛错，本事务照真库进入 `25P02`（后续任何语句都失败）⇒「INSERT 抛 23505 之后
 *     还想 SELECT」的旧写法会在这里红，而不是被 fake 宽容过去。
 * `raceAfterFirstRead` 用来模拟并发：前 N 次点查**当作没看见**既存行（另一事务刚提交），
 * 于是产品的 pre-read 走空、`INSERT` 真的撞唯一索引 ⇒ `ON CONFLICT DO NOTHING` 那条腿被真走到。
 */
function fakeTx(tables, { raceAfterFirstRead = 0 } = {}) {
  const log = [];
  const state = { aborted: false, hidden: raceAfterFirstRead };
  const client = {
    log,
    get aborted() { return state.aborted; },
    async query(sql, params = []) {
      const s = norm(sql);
      log.push(s);
      if (state.aborted) {
        throw Object.assign(new Error('current transaction is aborted, commands ignored until end of transaction block'),
          { code: '25P02' });
      }
      const isPointRead = /^SELECT round, seq, role, origin, message, ext_id, ts, append_seq, extra FROM transcript_messages WHERE/.test(s)
        || /^SELECT event_key, kind, round, payload, invocation_id, ts, append_seq, extra FROM transcript_events WHERE/.test(s);
      if (isPointRead && state.hidden > 0) {
        state.hidden -= 1;
        return { rows: [], rowCount: 0 };   // 并发窗口：这一瞬间「还没看见」
      }
      const hit = handleTranscriptChannelSql(tables, sql, params);
      if (hit) return hit;
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
  // 唯一索引撞了没写仲裁的 INSERT ⇒ 事务中止（真库语义），fake 自己记账。
  const wrapped = {
    log,
    get aborted() { return state.aborted; },
    async query(sql, params) {
      try {
        return await client.query(sql, params);
      } catch (err) {
        if (err?.code === '23505') state.aborted = true;
        throw err;
      }
    },
  };
  return wrapped;
}

const msgRow = (overrides = {}) => ({
  round: 1, seq: 0, role: 'assistant', origin: 'model',
  message: { role: 'assistant', content: [{ type: 'text', text: '正文' }] },
  ts: '2026-12-30T00:00:00.000Z',
  ...overrides,
});

// ── finding 2：唯一键竞态不许把事务打成 25P02 ────────────────────────────────────────────
test('#1350 finding 2：并发抢先落同 `(round,seq)` ⇒ `ON CONFLICT DO NOTHING` + 同事务重读判幂等（事务不中止）', async () => {
  const tables = createChannelTables();
  // 另一事务已经落了这一行（同载荷，只有墙钟 `ts` 漂了）。
  const pre = await insertMessageRow(fakeTx(tables), { key: KEY, row: msgRow() });
  assert.deepEqual(pre, { inserted: true });

  const client = fakeTx(tables, { raceAfterFirstRead: 1 });
  const res = await insertMessageRow(client, {
    key: KEY, row: msgRow({ ts: '2026-12-31T09:00:00.000Z' }),
  });
  assert.equal(res.inserted, false, '同键同载荷（`ts` 是墙钟信封，不算差异）⇒ 幂等跳过');
  assert.equal(res.conflict, undefined, '幂等不是冲突');
  assert.equal(client.aborted, false, '事务**不得**被 23505 打成 25P02（否则随后的重读全都失败）');
  const insert = client.log.find((s) => s.startsWith('INSERT INTO transcript_messages'));
  assert.match(insert, /ON CONFLICT DO NOTHING\s+RETURNING id/, '写侧必须带仲裁并带回行（0 行 = 撞键）');
  assert.equal(tables.messages.length, 1, '幂等重放不落第二行');
});

test('#1350 finding 2：并发抢先落同 `(round,seq)` 但载荷不同 ⇒ 同事务重读报冲突（不覆盖、不静默）', async () => {
  const tables = createChannelTables();
  await insertMessageRow(fakeTx(tables), { key: KEY, row: msgRow() });
  const client = fakeTx(tables, { raceAfterFirstRead: 1 });
  const res = await insertMessageRow(client, {
    key: KEY, row: msgRow({ message: { role: 'assistant', content: [{ type: 'text', text: '不同正文' }] } }),
  });
  assert.equal(res.inserted, false);
  assert.equal(res.conflictKey, '1:0', '冲突键仍是幂等键 `(round,seq)`');
  assert.equal(res.conflict?.code, 'dedup_payload_conflict');
  assert.equal(client.aborted, false, '冲突路径同样不许把事务打断');
  assert.equal(tables.messages.length, 1, '既不覆盖也不落第二行');
});

test('#1350 finding 2：同 `extId` 不同 `(round,seq)` 撞第二唯一键 ⇒ 同载荷幂等、异载荷冲突键是 `ext:<extId>`', async () => {
  const tables = createChannelTables();
  await insertMessageRow(fakeTx(tables), { key: KEY, row: msgRow({ extId: 'host-42' }) });
  // 新 `(round,seq)` = 主键不撞，但 `extId` 撞部分唯一索引 ⇒ pre-read 的两把键都读不到（并发窗口），
  // INSERT 撞仲裁 ⇒ 同事务重读两把键，第二把命中。
  const same = fakeTx(tables, { raceAfterFirstRead: 2 });
  const r1 = await insertMessageRow(same, {
    key: KEY, row: msgRow({ round: 5, seq: 0, extId: 'host-42', ts: '2026-12-31T00:00:00.000Z' }),
  });
  assert.equal(r1.inserted, false, '同 extId 同载荷（轮/序不同也算同一宿主消息的重放）⇒ 幂等');
  assert.equal(r1.conflict, undefined);
  assert.equal(same.aborted, false, '第二唯一键的冲突路径也不许把事务打断');
  assert.equal(tables.messages.length, 1, '同 extId 同载荷的重放不落第二行');

  const other = fakeTx(tables, { raceAfterFirstRead: 2 });
  const r2 = await insertMessageRow(other, {
    key: KEY, row: msgRow({
      round: 6, seq: 0, extId: 'host-42',
      message: { role: 'assistant', content: [{ type: 'text', text: '同一宿主消息的另一种写法' }] },
    }),
  });
  assert.equal(r2.inserted, false);
  assert.equal(r2.conflictKey, 'ext:host-42', '第二唯一键的冲突键是 `ext:<extId>`（与上游 file store 同口径）');
  assert.equal(other.aborted, false);
  assert.equal(tables.messages.length, 1, '既不覆盖也不落第二行');
});

test('#1350 finding 2/7：events 同 `eventKey` 并发重放同载荷幂等、异载荷冲突（仲裁缺失时 fake 会抛 23505）', async () => {
  const tables = createChannelTables();
  const ev = { eventKey: 'cancel:t1', kind: 'cancel', round: 1, payload: { extId: 't1', reason: 'user-withdrew' }, ts: '2026-12-30T00:00:00.000Z' };
  assert.deepEqual(await insertEventRow(fakeTx(tables), { key: KEY, event: ev }), { inserted: true });

  const same = fakeTx(tables, { raceAfterFirstRead: 1 });
  const r1 = await insertEventRow(same, { key: KEY, event: { ...ev, ts: '2026-12-31T00:00:00.000Z' } });
  assert.equal(r1.inserted, false);
  assert.equal(r1.conflict, undefined);
  assert.equal(same.aborted, false, 'events 侧也不许把事务打断');

  const other = fakeTx(tables, { raceAfterFirstRead: 1 });
  const r2 = await insertEventRow(other, { key: KEY, event: { ...ev, payload: { extId: 't1', reason: 'other' } } });
  assert.equal(r2.conflictKey, 'cancel:t1');
  assert.equal(r2.conflict?.code, 'dedup_payload_conflict');

  // 反方向（fake 的判别力，finding 7）：**没写仲裁**的同键 INSERT 必须照真库抛 23505 并中止事务。
  const raw = fakeTx(tables);
  await assert.rejects(() => raw.query(
    `INSERT INTO transcript_events
       (transcript_key, event_key, kind, round, payload, invocation_id, ts, extra)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb)
     RETURNING id`,
    [KEY, 'cancel:t1', 'cancel', 1, JSON.stringify(ev.payload), null, ev.ts, '{}'],
  ), (err) => err?.code === '23505');
  assert.equal(raw.aborted, true, 'fake 必须像真库一样在 23505 之后中止事务（宽容的 fake = 判据空转）');
});

// ── finding 4：未知顶层字段两头一致（守卫收、`extra` 存、读回摊平、指纹算）──────────────
test('#1350 finding 4：未知顶层字段落 `extra`、读回摊平 ⇒ 同载荷重放是幂等（不是假冲突）', async () => {
  const tables = createChannelTables();
  const row = msgRow({ upstreamId: 'u-7', trace: { span: 's1' } });
  assert.equal(messageRowWriteProblem(row), null, '守卫接受未知顶层字段（契约不拒）');
  assert.equal((await insertMessageRow(fakeTx(tables), { key: KEY, row })).inserted, true);
  assert.deepEqual(tables.messages[0].extra, { upstreamId: 'u-7', trace: { span: 's1' } },
    '未知顶层键进 `extra` 列（列只存已知字段 ⇒ 重放读出少键 = 假冲突）');

  const back = await selectMessageRows({ query: async (sql, params) => handleTranscriptChannelSql(tables, sql, params) }, { key: KEY });
  assert.equal(back[0].upstreamId, 'u-7', '读回摊平回行对象');
  assert.deepEqual(back[0].trace, { span: 's1' });
  assert.deepEqual(Object.keys(unknownTopLevelFields(row, MESSAGE_ROW_COLUMNS)), ['upstreamId', 'trace']);
  assert.deepEqual(unknownTopLevelFields({ eventKey: 'e', kind: 'cancel', note: 'n' }, EVENT_ROW_COLUMNS), { note: 'n' });

  const replay = await insertMessageRow(fakeTx(tables), { key: KEY, row: msgRow({ upstreamId: 'u-7', trace: { span: 's1' }, ts: '2026-12-31T00:00:00.000Z' }) });
  assert.equal(replay.inserted, false, '同载荷（含未知字段）重放 ⇒ 幂等');
  assert.equal(replay.conflict, undefined);

  const changed = await insertMessageRow(fakeTx(tables), { key: KEY, row: msgRow({ upstreamId: 'u-8' }) });
  assert.equal(changed.conflict?.code, 'dedup_payload_conflict', '未知字段变了 ⇒ 真冲突（指纹算它们）');
  assert.equal(tables.messages.length, 1);
});

// ── finding 3：投影只按顶层有无可选键决定写不写键，绝不递归剥 `message` 里的 null ────────
test('#1350 finding 3：`message` 内嵌 null 逐字保留（旧 `jsonb_strip_nulls` 会递归剥掉）', async () => {
  const tables = createChannelTables();
  const row = msgRow({
    message: { role: 'assistant', content: [{ type: 'text', text: '正文' }], error: null, meta: { note: null, level: 1 } },
  });
  await insertMessageRow(fakeTx(tables), { key: KEY, row });
  const [back] = await selectMessageRows({ query: async (sql, params) => handleTranscriptChannelSql(tables, sql, params) }, { key: KEY });
  assert.equal('error' in back.message, true, '`message.error` 为 null 也必须还在（顶层递归 strip 会把它抹掉）');
  assert.equal(back.message.error, null);
  assert.equal('note' in back.message.meta, true, '嵌套一层的 null 同样不许被剥');
  assert.equal(back.message.meta.note, null);

  const merged = mergeChannelRows([], [back], KEY);
  assert.equal(merged[0].messages[0].error, null, '物化投影把正文原样放进 `messages:[message]`');
  assert.equal('meta' in merged[0].messages[0], true);
  // 顶层可选键的口径：`ts` / `origin` 在场才写键，缺席**不写键**（不是写 null）。
  const noTs = materializeMessageChannelRow({ ...back, ts: undefined }, KEY);
  assert.equal('ts' in noTs, false, '`ts` 缺席 ⇒ 键不出现（与上游 `materializeMessageChannelRow` 逐字对齐）');
  assert.equal(noTs.messages[0].error, null, '同一份投影不碰正文内部');
  assert.equal(merged[0].dedupKey, `${KEY}:msg:1:0`);
  assert.equal(merged[0].roundKey, `${KEY}:round:1`);
  assert.equal(merged[0].kind, 'message');
});

// ── finding 1：合并顺序 = 上游 0.44 的插值口径（**BLOCKING** 那条）─────────────────────
test('#1350 finding 1：崩溃轮的 messages 行插在宿主随后补写的 `round:0` `:input:` 行**之前**', () => {
  const inputRow = {
    round: 0, dedupKey: `${KEY}:input:m1`, roundKey: `${KEY}:input:m1`,
    messages: [{ role: 'user', content: [{ type: 'text', text: '那句被崩溃打断的输入' }] }],
  };
  Object.defineProperty(inputRow, 'append_seq', { value: 2, enumerable: false }); // 宿主行**后**落盘
  const crashRow = {
    round: 1, seq: 0, role: 'assistant', origin: 'model',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'shell', input: {} }] },
    ts: '2026-12-30T00:00:00.000Z',
  };
  Object.defineProperty(crashRow, 'append_seq', { value: 1, enumerable: false });

  const merged = mergeChannelRows([inputRow], [crashRow], KEY);
  assert.deepEqual(merged.map((r) => [r.round, r.dedupKey]), [
    [1, `${KEY}:msg:1:0`],
    [0, `${KEY}:input:m1`],
  ], '轮 1 的正文行必须在宿主 `round:0` 的边界行之前（按 `(round, append_seq)` 排序会把它排到后面 ⇒ 引擎把悬空 `tool_use` 当待办重跑）');
});

test('#1350 finding 1：`messageRows` 为空 ⇒ 返回入参数组**本身**（旧账本逐字不变）', () => {
  const rounds = [{ round: 0, dedupKey: `${KEY}:input:m1` }];
  assert.equal(mergeChannelRows(rounds, [], KEY), rounds, '同一引用：没有第二条腿就没有任何加工');
});

test('#1350 finding 1：同轮内通道行按 `seq` 升序、第二条起 `tool_result` 拿 `partOf` 指回链头', () => {
  const rows = [
    { round: 1, seq: 2, role: 'user', origin: 'tool', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'b' }] }, ts: 't' },
    { round: 1, seq: 1, role: 'user', origin: 'tool', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a' }] }, ts: 't' },
    { round: 1, seq: 0, role: 'assistant', origin: 'model', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'shell', input: {} }] }, ts: 't' },
  ];
  rows.forEach((r, i) => Object.defineProperty(r, 'append_seq', { value: 10 - i, enumerable: false }));
  const merged = mergeChannelRows([], rows, KEY);
  assert.deepEqual(merged.map((r) => r.seq), [0, 1, 2], '组内按 `seq` 升序，**不看 `append_seq`**（它是倒着给的）');
  assert.equal(merged[1].partOf, undefined, '首片自己当锚点，不带 `partOf`');
  assert.equal(merged[2].partOf, `${KEY}:msg:1:1`, '第二条起的 `tool_result` 指回链头（折叠面据此拼回一轮一条）');
});

// ── finding 5：写侧守卫与迁移约束同尺 ──────────────────────────────────────────────────
test('#1350 finding 5：负 `round`、缺 `kind` 当场被守卫拒（过去过守卫却在 DB 撞约束）', () => {
  assert.match(String(messageRowWriteProblem(msgRow({ round: -1 }))), /non-negative safe integer/u);
  assert.equal(messageRowWriteProblem(msgRow({ round: 0 })), null, 'round:0 合法（正向对照）');
  assert.match(String(eventRowWriteProblem({ eventKey: 'e:1', round: 0 })), /`kind` that is not a non-empty string/u,
    '缺 `kind` ⇒ 拒（`transcript_events.kind` 是 NOT NULL）');
  assert.match(String(eventRowWriteProblem({ eventKey: 'e:1', kind: 'cancel', round: -3 })), /non-negative safe integer/u);
  assert.equal(eventRowWriteProblem({ eventKey: 'e:1', kind: 'cancel' }), null, '不给 round 合法');
  assert.equal(eventRowWriteProblem({ eventKey: 'e:1', kind: 'cancel', round: 0 }), null);
  assert.match(String(eventRowWriteProblem({ eventKey: 'e:1', kind: 'cancel', round: '3' })), /not a safe integer/u,
    '非整数的措辞与上游契约同式（契约格子按 `/not a safe integer/u` 匹配）');
});

// ── 复审（cp-2612310443）：保留列名 / 存储上界 / bigint 精度 ───────────────────────────
test('#1350 复审：调用方自带保留顶层键 `extra` 当场拒（不静默丢字段造成假冲突）', () => {
  assert.match(String(messageRowWriteProblem({ ...msgRow({}), extra: { x: 1 } })), /reserved top-level field `extra`/u);
  assert.match(String(eventRowWriteProblem({ eventKey: 'e:extra', kind: 'cancel', extra: { x: 1 } })), /reserved top-level field `extra`/u);
  assert.equal(messageRowWriteProblem(msgRow({})), null, '正常行不受影响');
  assert.equal(eventRowWriteProblem({ eventKey: 'e:extra-ok', kind: 'cancel' }), null);
});

test('#1350 复审：round/seq 超过 PostgreSQL integer 上界当场拒（不让 INSERT 在事务里炸）', () => {
  assert.match(String(messageRowWriteProblem(msgRow({ round: 2147483648 }))), /above the storage range/u);
  assert.match(String(messageRowWriteProblem(msgRow({ seq: 2147483648 }))), /above the storage range/u);
  assert.equal(messageRowWriteProblem(msgRow({ round: 2147483647 })), null, '上界本身合法（正向对照）');
  assert.match(String(eventRowWriteProblem({ eventKey: 'e:big', kind: 'cancel', round: 2147483648 })), /above the storage range/u);
});

test('#1350 复审：append_seq 是 bigint 字符串时不被 Number() 折叠（>2^53 仍可区分）', () => {
  const row = {
    round: 1, seq: 0, role: 'assistant', origin: 'model',
    message: { role: 'assistant', content: [] }, append_seq: '9007199254740993',
  };
  const m = materializeMessageChannelRow(row, KEY);
  assert.equal(m.append_seq, '9007199254740993', 'append_seq 原样保留字符串（不 Number 化）');
  assert.equal(compareAppendSeq('9007199254740993', '9007199254740992'), 1, '相邻大整数仍可区分（BigInt）');
  assert.equal(compareAppendSeq('9007199254740992', '9007199254740992'), 0);
  assert.equal(compareAppendSeq(10, 9), 1, 'number 形态照旧可比');
});
