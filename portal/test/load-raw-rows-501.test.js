// issue #501 判据：portal store 第三根探针 `loadRawRows`（erix-agent #714 锚点探针，
// 0.33.0 #765 起是 `appendUserTurn` 快路径结清悬空 `tool_use` 的唯一账本来源）。
//
// 三条判据（工单 #501 §要做的三件事 第 3 条）：
//   ① 同一来源：`foldLedgerRecords(await loadRawRows(key))` 与 `await load(key)` 逐字相等；
//   ② 同一串查询：`loadRawRows` 与 `load` 各自调用时，对同一个 run 发**逐字相同的两条**查询
//      （轮腿 + messages 腿；#1347 切片 A 前是「恰好一条」）——用本仓既有的 sqlLog 写法钉；
//   ③ 结清：账本尾部留一条真悬空的 `tool_use`，调引擎 `appendUserTurn` ⇒
//      `unsettledToolUses` **不再是** `{status:'refused', reason:'ledger_probe_absent'}`。
//
// 三条都用 `portal/test/fake-transcript-rounds.js`（真库行为仿真）跑，无需 `TEST_DATABASE_URL`；
// 判据 ③ 另配一根**正反对照**：同一份种子，摘掉探针 ⇒ 引擎报 `ledger_probe_absent`，
// 留着 ⇒ 不再是它，直接证明「探针本身就是把降级解掉的那根」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { appendUserTurn } from 'erix-agent';
import { createSessionTranscriptStore } from '../src/transcript-store.js';
import { foldLedgerRecords, MESSAGE_ROW_KIND } from '../src/transcript-fold.js';
import { fakeTranscriptRounds, sessionTranscriptSeedRow } from './fake-transcript-rounds.js';

const KEY = 'sess-501';
const norm = (sql) => String(sql).replace(/\s+/g, ' ').trim();
// `load()` 与 `loadRawRows()` 共用的那一条 SELECT（`readRoundRows`）规范化后的形状。
// 形状自 #346 起多了一个 `NOT EXISTS`（引擎侧隐藏「起跑前被取消」的那句输入）。本文件的硬约束一字未动：
// 两条读路发的 SQL 串必须逐字相等 + 参数只有 `[KEY]`——恰恰是「只能加在这个共用入口」的机器证明：
// 若把过滤只加到 `load()` 上，判据②（两路同串）当场红；若只加到 `loadRawRows()` 上同理；
// 若另开一条 SQL，判据②（每条读路恰好两条）当场红。
const FULL_LOAD_SQL = norm(
  // #1347 切片 A：全量读多 select 一列 `append_seq`（非可枚举元数据，合并腿定跨通道时序用），
  // 本判据的口径不变：两路同串 + 参数只有 `[KEY]`（条数从 1 变 2 的理由写在判据② 的注释里）。
  `SELECT round, dedup_key, record, append_seq FROM transcript_rounds WHERE transcript_key = $1
     AND NOT EXISTS ( SELECT 1 FROM messages m WHERE m.cancelled_at IS NOT NULL
       AND m.id::text = split_part(transcript_rounds.dedup_key, ':input:', 2) )
   ORDER BY round, append_seq`,
);

// messages 腿（`transcript-channels.js#selectMessageRows`）规范化后的形状：整通道按 `append_seq`
// 升序（两张表共用同一条序列，迁移 0076 ⇒ `append_seq` 仍随行带出，但**不再当排序真相**：
// 合并口径已改成上游 0.44 的插值口径，#1350 finding 1）。`extra` 是未知顶层字段列（#1350 finding 4）。
// 判据② 拿它钉「messages 腿只有一条、形状不许漂」。
const MESSAGES_LOAD_SQL = norm(
  `SELECT round, seq, role, origin, message, ext_id, ts, append_seq, extra FROM transcript_messages
     WHERE transcript_key = $1 ORDER BY append_seq ASC`,
);

/** 包一层 fake-transcript-rounds：记录每条 SQL（sql + params），不认的 SQL 记为 {rows:[]}。 */
function instrumentedClient(rows, fakeOpts = {}) {
  const t = fakeTranscriptRounds({ rows, ...fakeOpts });
  const log = [];
  return {
    log,
    state: t.state,
    async query(sql, params = []) {
      log.push({ sql: norm(sql), params });
      const hit = t.query(sql, params);
      return hit ?? { rows: [], rowCount: 0 };
    },
  };
}

/** 尾部一条真悬空的 `tool_use`（带 kind/seq 的引擎消息行，账本里没有任何对应 `tool_result`）。 */
function danglingToolUseSeed({ round = 5, toolUseId = 'toolu_dangling_501' } = {}) {
  const record = {
    round,
    roundKey: `${KEY}:round:${round}`,
    dedupKey: `${KEY}:engine:round:${round}`,
    kind: MESSAGE_ROW_KIND,
    seq: 0,
    messages: [{
      role: 'assistant',
      content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { command: 'sleep' } }],
    }],
    ts: '2026-11-01T00:00:00.000Z',
  };
  return sessionTranscriptSeedRow(KEY, {
    dedupKey: record.dedupKey, round, record, append_seq: 1,
  });
}

// ---------- 判据 ①：同一来源 ----------
test('#501 判据①：foldLedgerRecords(loadRawRows(key)) 与 load(key) 逐字相等（同一份 SELECT 的必然结果）', async () => {
  // 种一份会让折叠真正改变输出的账本：同 round 的聚合载体 + partOf 分片，确保不是空表恒等式。
  const round = 7;
  const aggRecord = {
    round, roundKey: `${KEY}:round:${round}`, dedupKey: `${KEY}:engine:round:${round}`,
    kind: MESSAGE_ROW_KIND, seq: 0,
    messages: [{ role: 'assistant', content: [{ type: 'text', text: '聚合头' }] }],
    ts: '2026-11-01T00:00:00.000Z',
  };
  const partRecord = {
    round, roundKey: `${KEY}:round:${round}`, dedupKey: `${KEY}:engine:round:${round}:part:1`,
    kind: MESSAGE_ROW_KIND, seq: 1, partOf: aggRecord.dedupKey,
    messages: [{ role: 'assistant', content: [{ type: 'text', text: '分片尾' }] }],
    ts: '2026-11-01T00:00:01.000Z',
  };
  const client = instrumentedClient([
    sessionTranscriptSeedRow(KEY, { dedupKey: aggRecord.dedupKey, round, record: aggRecord, append_seq: 1 }),
    sessionTranscriptSeedRow(KEY, { dedupKey: partRecord.dedupKey, round, record: partRecord, append_seq: 2 }),
    // 一条宿主 :input: 行（不带 kind/seq，折不走，原样留在折叠输出里）——同源判据必须连它一起看到。
    sessionTranscriptSeedRow(KEY, {
      dedupKey: `${KEY}:input:m1`, round: 6, append_seq: 3,
      record: { round: 6, roundKey: `${KEY}:round:6`, dedupKey: `${KEY}:input:m1`,
        messages: [{ role: 'user', content: [{ type: 'text', text: '宿主预写' }] }],
        ts: '2026-11-01T00:00:02.000Z' },
    }),
  ]);
  const store = createSessionTranscriptStore(client);

  const raw = await store.loadRawRows(KEY);
  const foldedFromRaw = foldLedgerRecords(raw);
  const loaded = await store.load(KEY);

  // 折叠前 raw 必须比折叠后 load 更「原始」（分片未被吸走），且 loadRawRows 未过折叠。
  assert.ok(Array.isArray(raw));
  assert.ok(raw.length >= loaded.length, '未折叠的行数不应少于折叠后（否则 loadRawRows 被偷偷折过）');
  // 核心：折叠 raw 必须与 load **逐字相等**（同一份 SELECT、同一份映射、同一个折叠函数）。
  assert.deepEqual(foldedFromRaw, loaded);
});

// ---------- 判据 ②：两条读路共用同一串查询（不许复制第二份 SQL）----------
test('#501 判据②：loadRawRows 与 load 发**同一串**查询（轮腿 + messages 腿各一条，不许复制 SQL）', async () => {
  const client = instrumentedClient([ danglingToolUseSeed() ]);
  const store = createSessionTranscriptStore(client);

  client.log.length = 0;
  await store.loadRawRows(KEY);
  const rawQueries = client.log.slice(); // 必须快照：client.log 是同一数组引用，不 slice 会被下一次清空污染

  client.log.length = 0;
  await store.load(KEY);
  const loadQueries = client.log.slice();

  // 各自**恰好两条**：轮腿（`readRoundRows`）+ messages 腿（`selectMessageRows`）。
  // ⚠ 为什么是「恰好两条、但两路逐字同串」（issue #1347 切片 A 换了口径，评审 #1350 finding 1 又换了合并）：
  //   正文行从 0.42 起走 `transcript_messages`，交给引擎的整本账 = 两张表的合并投影。
  //   合并留在 JS 侧（`transcript-channels.js#mergeChannelRows`）而不是改写成一条 UNION：
  //     · 上游 0.44 的口径是**插值**而不是按号排序（崩溃轮的正文行必须插在宿主补写的低轮号
  //       `:input:`/`:settle:`/cancel 行之前），那条启发式在 SQL 里写不出来；
  //     · `partOf` 归并锚点（同轮第二条起的 `tool_result` 指回链头）与 `dedup_key` **以列为权威**
  //       这两件都只能在 JS 做；现在连 `internal.js#getSessionTranscript` 也走同一份合并
  //       （#1350 finding 1/3）⇒ 全仓只剩**一份**物化投影，本判据防的「第二把尺」真的没了；
  //     · 两条 SELECT 跑在**同一个事务**里 ⇒ 同一快照，不会有「两条腿看到不同的账」。
  //   原判据的力气**一分没少**：「只加到一条读路上」仍红（两路的 SQL 串必须逐字相等），
  //   「另开一份 SQL」也仍红（每条读路恰好两条，多一条就红），只是把「一」改成了「同一串」。
  assert.equal(rawQueries.length, 3, `loadRawRows 应只发轮腿 + messages 腿 + 折叠腿三条查询，实发 ${rawQueries.length} 条`);
  // #261231-09（方案 C）：`load()` 现在多一条 events 通道守卫读（未物化待办投影：先读 events，
  // 零 pending 则逐字返回、不再补读 messages）⇒ load 比 loadRawRows 多这一条。前三条两路逐字相等。
  assert.equal(loadQueries.length, 4, `load 应发轮腿 + messages 腿 + 折叠腿 + events 守卫读四条，实发 ${loadQueries.length} 条`);
  // 前三条（轮腿/messages/折叠）两路**逐字相等**（同一条 SQL + 同一份参数）；第四条是 load 独有的 events 守卫读。
  assert.deepEqual(rawQueries.map((q) => q.sql), loadQueries.slice(0, 3).map((q) => q.sql),
    'loadRawRows 与 load 的前三条必须共用同一串 SQL（任何一侧单独改读面都会在这里红）');
  assert.match(loadQueries[3].sql, /FROM transcript_events/, 'load 第四条是 events 守卫读');
  assert.equal(rawQueries[0].sql, FULL_LOAD_SQL, '轮腿必须是 `readRoundRows` 那一条（含 #346 的取消谓词与 append_seq 列）');
  assert.equal(rawQueries[1].sql, MESSAGES_LOAD_SQL, 'messages 腿必须是整通道按 append_seq 升序那一条');
  for (const q of rawQueries) assert.deepEqual(q.params, [KEY], '两条腿的参数都只能是 [KEY]');
  for (const q of loadQueries) assert.deepEqual(q.params, [KEY], '两条腿的参数都只能是 [KEY]');
  // 反向：一条读路里 `transcript_messages` 只被读**一次**（零 pending 不补读）；
  // events 守卫读只进 `load()`、**不进** `loadRawRows()`（契约 C3：原始形状不投 pending）。
  assert.equal(rawQueries.filter((q) => /FROM transcript_messages/.test(q.sql)).length, 1);
  assert.equal(loadQueries.filter((q) => /FROM transcript_messages/.test(q.sql)).length, 1);
  assert.equal(rawQueries.filter((q) => /transcript_events/.test(q.sql)).length, 0,
    'events 通道不得进 loadRawRows()');
  assert.equal(loadQueries.filter((q) => /FROM transcript_events/.test(q.sql)).length, 1,
    'events 守卫读恰好一条且只进 load()');
});

// ---------- 判据 ③：结清真悬空的 tool_use（探针存在即不再 ledger_probe_absent） ----------
test('#501 判据③：账本尾部真悬空 tool_use → 有 loadRawRows 时 unsettledToolUses 不再是 ledger_probe_absent', async () => {
  const client = instrumentedClient([ danglingToolUseSeed({ round: 5 }) ]);
  const store = createSessionTranscriptStore(client);

  const result = await appendUserTurn(store, {
    key: KEY, text: '续跑用户输入', messageId: 'newturn-501',
  });

  // 引擎必须**看见**悬空并结清/降级，而非因缺探针而报 ledger_probe_absent。
  assert.ok(result.unsettledToolUses, '真悬空 tool_use 应产生 unsettledToolUses');
  const notAbsentProbe = !(result.unsettledToolUses.status === 'refused'
    && result.unsettledToolUses.reason === 'ledger_probe_absent');
  assert.ok(notAbsentProbe,
    `补上探针后不得再报 ledger_probe_absent，实得 ${JSON.stringify(result.unsettledToolUses)}`);
  assert.notEqual(result.unsettledToolUses.reason, 'ledger_probe_absent');
  // 悬空被引擎读到了：toolUseIds 指向种子那张桩。
  assert.ok(result.unsettledToolUses.toolUseIds?.includes('toolu_dangling_501'),
    '探针必须把决定行（悬空 tool_use）交给引擎');
});

test('#501 判据③（正反对照）：同一份种子摘掉 loadRawRows ⇒ 引擎退回 ledger_probe_absent（证明探针正是解药）', async () => {
  const client = instrumentedClient([ danglingToolUseSeed({ round: 5 }) ]);
  const store = createSessionTranscriptStore(client);
  delete store.loadRawRows; // 模拟探针缺席（0.33 之前的本站）。

  const result = await appendUserTurn(store, {
    key: KEY, text: '续跑用户输入', messageId: 'newturn-501',
  });

  assert.deepEqual(result.unsettledToolUses, {
    status: 'refused', reason: 'ledger_probe_absent', toolUseIds: [],
  }, '无探针时引擎必须报 ledger_probe_absent（与判据③形成对照）');
});

// ---------- 判据 ④（issue #346）：删除标记的过滤加在**共用入口**，所以两条读路必须同时消失 ----------
test('#346 判据④：被标记的 :input: 轮 load() 与 loadRawRows() 都看不到，且两者仍逐字同源', async () => {
  const cancelledDedup = `${KEY}:input:msg-cancelled`;
  const keepDedup = `${KEY}:input:msg-keep`;
  const engineDedup = `${KEY}:engine:round:5`;
  const seedInput = (dedupKey, round, text) => sessionTranscriptSeedRow(KEY, {
    dedupKey, round, append_seq: round,
    record: {
      round, roundKey: `${KEY}:round:${round}`, dedupKey,
      messages: [{ role: 'user', content: [{ type: 'text', text }] }],
      ts: '2026-11-01T00:00:00.000Z',
    },
  });
  const client = instrumentedClient([
    seedInput(cancelledDedup, 1, '请执行 shell 命令：sleep 60'),
    danglingToolUseSeed({ round: 5 }),          // 引擎消息行：不带 `:input:`，一律不许被滤
    seedInput(keepDedup, 6, '回 ok 即可'),       // 未标记的输入行：照旧在场
  ], { cancelledMessageIds: ['msg-cancelled'] });
  const store = createSessionTranscriptStore(client);

  const raw = await store.loadRawRows(KEY);
  const loaded = await store.load(KEY);
  const dks = (arr) => arr.map((r) => r.dedupKey ?? r.dedup_key);

  assert.ok(!dks(raw).includes(cancelledDedup), 'loadRawRows 不得把被取消的那轮交给探针');
  assert.ok(!dks(loaded).includes(cancelledDedup), 'load 不得把被取消的那轮交给引擎上文');
  assert.ok(dks(raw).includes(keepDedup) && dks(loaded).includes(keepDedup), '未标记的 :input: 行必须照旧在场');
  assert.ok(dks(raw).includes(engineDedup), '引擎消息行不得被误滤');
  // 一致性契约（判据①）必须**继续**成立：这既是 #346「只能加在共用入口」的落点，也是它的副作用检查。
  assert.deepEqual(foldLedgerRecords(raw), loaded, '过滤落在共用入口 ⇒ 折叠同源契约逐字不变');
});

test('#346 判据⑤：点查（幂等判据）照旧看得见被标记的那一行，且它那条 SQL 里不许出现过滤', async () => {
  const cancelledDedup = `${KEY}:input:msg-cancelled`;
  const record = {
    round: 1, roundKey: `${KEY}:round:1`, dedupKey: cancelledDedup,
    messages: [{ role: 'user', content: [{ type: 'text', text: '请执行 shell 命令：sleep 60' }] }],
    ts: '2026-11-01T00:00:00.000Z',
  };
  const client = instrumentedClient(
    [sessionTranscriptSeedRow(KEY, { dedupKey: cancelledDedup, round: 1, record, append_seq: 1 })],
    { cancelledMessageIds: ['msg-cancelled'] },
  );
  const store = createSessionTranscriptStore(client);

  assert.deepEqual(await store.loadByDedupKey(KEY, cancelledDedup), record,
    '重发同一 messageId 必须仍判为 HIT（引擎侧看不见 ≠ 账本里没这条）');
  const point = client.log.find((q) => /dedup_key = \$2/.test(q.sql));
  assert.ok(point, '点查必须真的发出去了');
  assert.doesNotMatch(point.sql, /NOT EXISTS|split_part|FROM messages/i,
    '点查不得跟着过滤：只此一处是工单的硬约束，跟着滤会让重发多插一行');
});
