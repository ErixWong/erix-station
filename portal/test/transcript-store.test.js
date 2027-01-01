// portal/src/transcript-store.js 单测：0.17.0 appendUserTurn 的最小 store 适配器
// （load/appendRound + #193 新增的成对快路径探针 loadByDedupKey/loadMaxRound）。
// 红线断言：
//   ① load/loadByDedupKey/loadMaxRound/appendRound 全部经**传入的事务 client**（不发到 pool——脱离事务即破坏原子性）；
//   ② 落库列形态与 PR②a 手搓时代逐列等价（run_id NULL / folded false / folded_payload NULL /
//      messages=record.messages 派生 / ON CONFLICT 保留）；
//   ③ 同 messageId 顺序重放 → 幂等判据命中（0.17.0 走 loadByDedupKey 点查，回退路径走 load），
//      不发起第二笔 INSERT；
//   ④ dedup_key 列缺失（理论不该发生）时回退 record 内字段，幂等判据不失效；
//   ⑤ 0.17.0 快路径：两探针齐备 → appendUserInputTurn **全程不发全量 load SELECT**，
//      命中也不再调 loadMaxRound；探针结果与全量路径语义等价（空 store → null、未命中 → null、
//      命中 → 存储 record 原样保真）。
// 隔离约定（docs/testing.md §2.1）：内存 fake client，不碰真实 DB。
import test from 'node:test';
import assert from 'node:assert/strict';

import { createSessionTranscriptStore, appendUserInputTurn } from '../src/transcript-store.js';
import { transcriptRecordKey, payloadFingerprint } from '../src/transcript-payload.js';
import { splitPart } from './fake-transcript-rounds.js';
// issue #1347 切片 A：两条必需通道的共用仿真（与 `fake-internal-pool.js` 共用一份）。
import { createChannelTables, handleTranscriptChannelSql, channelFacts } from './fake-transcript-channels.js';
import { createFoldTables, handleTranscriptFoldSql } from './fake-transcript-folds.js';
import { transcriptStoreContract } from 'erix-agent/contract-tests';

/** 记录 SQL 流水的内存 client；transcriptRows 模拟部分唯一索引 (transcript_key, dedup_key)。 */
function fakeClient(rows = [], { cancelledMessageIds = [], channels = createChannelTables() } = {}) {
  const state = { rows, insertAttempts: 0, channels, folds: createFoldTables() };
  const cancelled = new Set(cancelledMessageIds);
  const order = [];
  const client = {
    async query(sql, params = []) {
      order.push({ sql, params });
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.startsWith('SELECT round, dedup_key, record')) {
        let rows2 = state.rows.filter((r) => r.transcript_key === params[0]);
        // issue #346 引擎侧过滤的仿真。**两条谓词都从 SQL 文本里读**（变异支点，与 `StopPool.guardOf` 同口径）：
        // 产品把 `NOT EXISTS` / `split_part(... ':input:' ...)` 删掉或写错，仿真跟着消失 ⇒ 断言才会红，
        // 而不是「fake 永远过滤、产品怎么写都绿」那种假绿。
        const hasNotExists = /NOT EXISTS/i.test(s) && /FROM messages\b/i.test(s);
        const hasSplit = /split_part/i.test(s) && s.includes("':input:'");
        if (hasNotExists && hasSplit) {
          // 只滤「是 `:input:` 轮」且「messageId 在已标记集里」的行（两边都是保守判定）。
          rows2 = rows2.filter((r) => !(
            String(r.dedup_key ?? '').includes(':input:')
            && cancelled.has(splitPart(r.dedup_key, ':input:', 2))
          ));
        }
        return { rows: rows2 };
      }
      // 0.17.0 成对快路径探针①（#193）：按 (transcript_key, dedup_key) 等值点查 record 原样。
      if (s.startsWith('SELECT record FROM transcript_rounds')) {
        const hit = state.rows.find(
          (r) => r.transcript_key === params[0] && r.dedup_key === params[1],
        );
        return { rows: hit ? [{ record: hit.record }] : [] };
      }
      // 0.17.0 成对快路径探针②（#193）：MAX(round)，空结果集返回 null（SQL 聚合语义）。
      if (s.startsWith('SELECT MAX(round)')) {
        const rounds = state.rows
          .filter((r) => r.transcript_key === params[0])
          .map((r) => Number(r.round));
        return { rows: [{ max_round: rounds.length === 0 ? null : Math.max(...rounds) }] };
      }
      if (s.startsWith('INSERT INTO transcript_rounds')) {
        state.insertAttempts += 1;
        const [transcript_key, dedup_key, round, record, messages] = params;
        if (state.rows.some((r) => r.transcript_key === transcript_key && r.dedup_key === dedup_key)) {
          // ON CONFLICT DO NOTHING：真库在跳过时 rowCount=0 且 RETURNING 不出行——
          // #333 M2 的幂等/冲突判定就靠这个「没插进去」的信号去读回既有行，fake 不得两边都给行。
          return { rows: [], rowCount: 0 };
        }
        state.rows.push({
          transcript_key, dedup_key, round,
          record: JSON.parse(record), messages: JSON.parse(messages),
        });
        return { rows: [{ id: state.rows.length }], rowCount: 1 };
      }
      // issue #1347 切片 A：messages / events 两条通道的表（本轮 fake 不扮轮记录的 append_seq，
      // 需要「两侧都有 append_seq 的归并」时直接在种子里给 row 填 append_seq）。
      {
        const hit = handleTranscriptChannelSql(channels, sql, params, {
          readRoundRows: ({ key }) => state.rows.filter((r) => r.transcript_key === key),
        });
        if (hit) return hit;
      }
      // issue #1347 切片 C：折叠通道（loadFolds 的 SELECT / appendFold 的 INSERT+seed 播种读；乐观重试无锁）。
      {
        const hit = handleTranscriptFoldSql(state.folds, sql, params, {
          readRoundRecords: ({ key }) => state.rows.filter((r) => r.transcript_key === key),
        });
        if (hit) return hit;
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
  return { client, order, state, channels, facts: () => channelFacts(channels) };
}

const KEY = 'session-uuid-1';

test('load：按 transcript_key 读权威列，round 数值化、dedupKey 取列并回退 record 字段', async () => {
  const { client } = fakeClient([
    { transcript_key: KEY, dedup_key: `${KEY}:input:m1`, round: 2, record: { round: 2, roundKey: `${KEY}:input:m1` } },
    { transcript_key: KEY, dedup_key: null, round: 3, record: { round: 3, dedupKey: `${KEY}:engine:round:3` } },
    { transcript_key: 'other', dedup_key: 'x', round: 9, record: {} },
  ]);
  const records = await createSessionTranscriptStore(client).load(KEY);
  assert.equal(records.length, 2, '只取本 key 的行');
  assert.deepEqual(records.map((r) => r.round), [2, 3], 'round 以列为权威并数值化');
  assert.equal(records[0].dedupKey, `${KEY}:input:m1`);
  assert.equal(records[1].dedupKey, `${KEY}:engine:round:3`, 'dedup_key 列缺失时回退 record.dedupKey');
});

test('appendRound：逐列形态与手搓时代等价（NULL run_id / folded=false / messages 派生 / ON CONFLICT 保留）', async () => {
  const { client, order, state } = fakeClient();
  const record = {
    round: 4,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    dedupKey: `${KEY}:input:m9`,
    roundKey: `${KEY}:input:m9`,
    ts: '2026-10-08T00:00:00.000Z',
  };
  await createSessionTranscriptStore(client).appendRound(KEY, record);
  const insert = order.at(-1);
  const s = insert.sql.replace(/\s+/g, ' ').trim();
  assert.match(s, /INSERT INTO transcript_rounds \(run_id, transcript_key, dedup_key, round, record, folded, messages, folded_payload\) VALUES \(NULL, \$1, \$2, \$3, \$4, false, \$5, NULL\)/);
  assert.match(s, /ON CONFLICT \(transcript_key, dedup_key\) WHERE transcript_key IS NOT NULL DO NOTHING/);
  // #333 M2：DO NOTHING 降级成并发防线，判幂等要靠「有没有真插进去」⇒ 必须 RETURNING；
  // 且**未撞键的新写入只发这一笔 INSERT**（撞键才多发一笔读回 SELECT，成本红线）。
  assert.match(s, /DO NOTHING\s+RETURNING id$/, '未插进去时必须能从返回值里看出来（否则幂等判定失明）');
  assert.deepEqual(sqlTrace(order), ['appendRound'], '新写入只发一笔 INSERT，不多发读回 SELECT');
  assert.deepEqual(insert.params, [
    KEY, `${KEY}:input:m9`, 4, JSON.stringify(record), JSON.stringify(record.messages),
  ]);
  assert.deepEqual(state.rows[0].messages, record.messages, 'messages 派生列 = record.messages');

  await assert.rejects(
    () => createSessionTranscriptStore(client).appendRound(KEY, { round: 0 }),
    /dedupKey is required/,
  );
});

test('appendUserInputTurn（默认 mode:pending / 方案 C）：只落 events 通道 input-pending 行，不写轮记录、round=null', async () => {
  const { client, state, facts } = fakeClient();
  const result = await appendUserInputTurn(client, { key: KEY, text: '你好，引擎', messageId: 'm1' });
  assert.deepEqual(
    { key: result.key, dedupKey: result.dedupKey, extId: result.extId, pending: result.pending, round: result.round, written: result.written },
    { key: KEY, dedupKey: 'input-pending:m1', extId: 'm1', pending: true, round: null, written: true },
  );
  assert.equal(state.rows.length, 0, 'pending 腿不写 transcript_rounds');
  assert.equal(state.insertAttempts, 0, 'pending 腿不写轮记录（不 INSERT transcript_rounds）');
  const evs = facts().events.filter((e) => e.key === KEY);
  assert.equal(evs.length, 1, '恰好落一条 events 行');
  assert.equal(evs[0].kind, 'input-pending', 'events 行 kind=input-pending');
  assert.equal(evs[0].eventKey, 'input-pending:m1', 'eventKey=input-pending:<extId>');
  assert.equal(evs[0].payload.extId, 'm1');
  assert.equal(evs[0].payload.message.role, 'user');
  assert.equal(evs[0].payload.message.content[0].text, '你好，引擎');
});

test('appendUserInputTurn（pending）：同 messageId 重放幂等（eventKey 唯一），不产生第二笔 events INSERT', async () => {
  const { client, facts } = fakeClient();
  const first = await appendUserInputTurn(client, { key: KEY, text: '首轮', messageId: 'm1' });
  const second = await appendUserInputTurn(client, { key: KEY, text: '首轮', messageId: 'm1' });
  assert.equal(first.written, true);
  assert.equal(second.written, false, 'eventKey 命中 ⇒ appendEvent 幂等 no-op ⇒ written=false');
  assert.equal(second.round, null);
  assert.equal(
    facts().events.filter((e) => e.key === KEY && e.kind === 'input-pending').length,
    1, '恰好一条 pending 事件行（重放不新增）',
  );
});

test('appendUserInputTurn（pending）：即便账本已有轮也不分配 round（round 恒 null），只追加 pending 事件', async () => {
  const { client, facts } = fakeClient([
    { transcript_key: KEY, dedup_key: `${KEY}:engine:round:6`, round: 6, record: { round: 6 } },
    { transcript_key: KEY, dedup_key: `${KEY}:input:m1`, round: 2, record: { round: 2 } },
  ]);
  const r1 = await appendUserInputTurn(client, { key: KEY, text: '继续', messageId: 'm2' });
  assert.equal(r1.round, null, 'pending 腿不分配 round（收件不碰轮计数）');
  assert.equal(r1.written, true);
  assert.equal(r1.dedupKey, 'input-pending:m2');
  assert.equal(facts().events.filter((e) => e.eventKey === 'input-pending:m2').length, 1);
});

test('appendUserInputTurn：mode:"row" 退回旧行为（钉住预-3-b 路径仍可用：首轮 round=0、落轮记录）', async () => {
  const { client, state, facts } = fakeClient();
  const result = await appendUserInputTurn(client, { key: KEY, text: '旧行为', messageId: 'mr', mode: 'row' });
  assert.equal(result.round, 0, 'row 腿分配 round');
  assert.equal(result.dedupKey, `${KEY}:input:mr`);
  assert.equal(result.written, true);
  assert.equal(state.rows.length, 1, 'row 腿写轮记录');
  assert.equal(facts().events.filter((e) => e.kind === 'input-pending').length, 0, 'row 腿不写 pending 事件');
});

test('appendUserInputTurn：纯空白 text 抛 TypeError（postMessage 的前置校验保证该路径 HTTP 侧不可达）', async () => {
  const { client } = fakeClient();
  await assert.rejects(
    () => appendUserInputTurn(client, { key: KEY, text: ' \n\t ', messageId: 'm1' }),
    (err) => err instanceof TypeError && /non-empty string/.test(err.message),
  );
});

// ---------- 0.17.0 成对可选快路径探针（issue #193 / 上游 #157） ----------

const LOAD_SQL = 'SELECT round, dedup_key, record';
/** SQL 流水 → 语义标签序列（供“有没有全量 load”、“命中后还调了什么”类流水断言）。 */
const sqlTrace = (order) => order.map((entry) => {
  const s = entry.sql.replace(/\s+/g, ' ').trim();
  if (s.startsWith(LOAD_SQL)) return 'load';
  if (s.startsWith('SELECT record FROM transcript_rounds')) return 'loadByDedupKey';
  if (s.startsWith('SELECT MAX(round)')) return 'loadMaxRound';
  if (s.startsWith('INSERT INTO transcript_rounds')) return 'appendRound';
  // issue #1347 切片 A：`load`/`loadRawRows` 现在多一条**通道读**（合并投影的 messages 腿，
  // `transcript-channels.js#selectMessageRows`）⇒ 单独一个标签，既不许被当成「又一次全量 load」，
  // 也不许被归进轮记录那条腿（两者是不同的表）。
  if (s.startsWith('SELECT round, seq, role, origin, message, ext_id, ts, append_seq, extra FROM transcript_messages')) return 'messagesChannelRead';
  if (s.startsWith('SELECT event_key, kind, round, payload, invocation_id, ts, append_seq, extra FROM transcript_events')) return 'eventsChannelRead';
  // issue #1347 切片 C：`load`/`loadRawRows` 又多一条折叠通道读腿（读侧投影，`transcript-folds.js#selectFoldRows`）。
  if (s.startsWith('SELECT transcript_key, seq, fold_id, cut_round, cut_msg_seq, from_round, rounds, title, description, tokens_before, tokens_after, created_at, extra FROM transcript_folds')) return 'foldsChannelRead';
  if (s.startsWith('INSERT INTO transcript_messages')) return 'appendMessage';
  if (s.startsWith('INSERT INTO transcript_events')) return 'appendEvent';
  return `other:${s.slice(0, 24)}`;
});

test('loadByDedupKey/loadMaxRound 成对存在（缺一如缺二，引擎会整块退回全量 load）', () => {
  const store = createSessionTranscriptStore(fakeClient().client);
  assert.equal(typeof store.loadByDedupKey, 'function');
  assert.equal(typeof store.loadMaxRound, 'function');
});

test('探针（a）：全新预写走点查快路径，全程不调 store.load（#501 后唯一的整形读是 loadRawRows 探针，与 load 同一条 SELECT）', async () => {
  const { client, order, state } = fakeClient();
  const result = await appendUserInputTurn(client, { key: KEY, text: '快路径', messageId: 'm1', mode: 'row' });
  assert.equal(result.written, true);
  assert.equal(result.round, 0, '空 store：loadMaxRound 返回 null → 引擎派生 round 0');
  // #501：引擎快路径**从不调 `store.load` 方法**（#157 的性能承诺不变），但自 0.33 #765 起会调**第三根
  // 探针 `loadRawRows`** 结清悬空 `tool_use`（缺它则引擎只报 ledger_probe_absent）——它与 `load()`
  // **共用同一条 SELECT**，故在本流水里被 `sqlTrace` 认作一个 `load` 形状。这里是**恰好一条**（探针），
  // 不是引擎退回去 `store.load`；无多余读取的防护意图与旧版一致。
  assert.deepEqual(
    sqlTrace(order), ['loadByDedupKey', 'loadMaxRound', 'load', 'messagesChannelRead', 'foldsChannelRead', 'appendRound'],
    `点查未命中 → MAX(round) → loadRawRows 探针（#501）→ appendRound；实际 SQL 流水：${sqlTrace(order).join(' → ')}`,
  );
  // #1347 切片 A：那一条 `messagesChannelRead` 是探针读账本时的**合并投影腿**（与轮记录同一次读）。
  // 它不是「引擎退回全量 load」：轮记录那条 SELECT 全程只有一条（上面那条 `load` 形状）。
  assert.equal(sqlTrace(order).filter((t) => t === 'load').length, 1, '轮记录全量读恰好一条（探针）');
  assert.equal(state.rows.length, 1);
});

test('探针（b）：同 messageId 重放→点查命中 written=false、record 为库内原样，不 INSERT、不再调 loadMaxRound', async () => {
  const { client, order, state } = fakeClient();
  await appendUserInputTurn(client, { key: KEY, text: '首轮', messageId: 'm1', mode: 'row' });
  order.length = 0;
  const second = await appendUserInputTurn(client, { key: KEY, text: '首轮', messageId: 'm1', mode: 'row' });
  assert.equal(second.written, false);
  assert.deepEqual(second.record, state.rows[0].record, '命中透传库内 record 原样');
  assert.equal(state.insertAttempts, 1, '命中分支不再发第二笔 INSERT');
  assert.deepEqual(
    sqlTrace(order), ['loadByDedupKey'],
    '命中即返回：不得调 loadMaxRound、appendRound、load',
  );
});

test('探针（c）：空 key 的 loadMaxRound 返回 null（非 0），非安全整数行为由引擎控制', async () => {
  const { client, order } = fakeClient();
  assert.equal(await createSessionTranscriptStore(client).loadMaxRound(KEY), null);
  assert.match(order.at(-1).sql.replace(/\s+/g, ' ').trim(), /^SELECT MAX\(round\) AS max_round FROM transcript_rounds WHERE transcript_key = \$1$/);
  assert.deepEqual(order.at(-1).params, [KEY]);
});

test('探针（d）：loadByDedupKey 未命中→null；命中→存储 record 原样（含宿主未知字段，不合成列字段）', async () => {
  const stored = {
    round: 7,
    dedupKey: `${KEY}:input:m7`,
    roundKey: `${KEY}:input:m7`,
    hostColumn: { retained: true },
    messages: [{ role: 'user', content: [{ type: 'text', text: '原样', unknownBlockField: 1 }] }],
  };
  const { client } = fakeClient([
    { transcript_key: KEY, dedup_key: `${KEY}:input:m7`, round: 7, record: stored },
    { transcript_key: 'other', dedup_key: `${KEY}:input:m7`, round: 99, record: { round: 99 } },
  ]);
  const store = createSessionTranscriptStore(client);
  assert.equal(await store.loadByDedupKey(KEY, `${KEY}:input:none`), null, '未命中返回 null、不抛错');
  assert.deepEqual(await store.loadByDedupKey(KEY, `${KEY}:input:m7`), stored);
  const hit = await store.loadByDedupKey(KEY, `${KEY}:input:m7`);
  assert.equal(Object.hasOwn(hit, 'dedupKey'), true);
  assert.equal(hit.round, 7);
  assert.equal(store.load(KEY) instanceof Promise, true, 'load 仍可用（回退路径）');
});

test('探针（e）：两探针与 load/appendRound 同经**传入的事务 client**（事务红线，#193 新面）', async () => {
  // 注入的 client 就是事务内 PoolClient；probe 若改走 pool（脱离事务）就发不到这里。
  const seen = [];
  const client = {
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      seen.push({ sql: s, params });
      if (s.startsWith('SELECT MAX(round)')) return { rows: [{ max_round: 3 }] };
      if (s.startsWith('SELECT round, dedup_key, record')) {
        return { rows: [{ transcript_key: KEY, dedup_key: 'dk', round: 3, record: { round: 3 } }] };
      }
      // INSERT 面给真返回值（#333 M2：appendRound 靠 RETURNING 出行/不出行区分「插进去」与「被跳过」）。
      if (s.startsWith('INSERT INTO transcript_rounds')) return { rows: [{ id: 1 }], rowCount: 1 };
      return { rows: [] };
    },
    // pool 形态才会有的方法：store 不得调用（调了就 throw）。
    connect() { throw new Error('store must not acquire a new client from a pool'); },
  };
  const store = createSessionTranscriptStore(client);
  assert.equal(await store.loadByDedupKey(KEY, 'dk'), null);
  assert.equal(await store.loadMaxRound(KEY), 3, 'max_round 以 number 返回');
  assert.deepEqual(await store.load(KEY), [{ round: 3, dedupKey: 'dk' }]);
  await store.appendRound(KEY, { round: 3, dedupKey: 'dk', messages: [] });
  assert.deepEqual(
    sqlTrace(seen),
    // issue #261231-09：`store.load()` 现在多一条 events 通道读腿（未物化待办投影的守卫读，与上游同口径）。
    ['loadByDedupKey', 'loadMaxRound', 'load', 'messagesChannelRead', 'foldsChannelRead', 'eventsChannelRead', 'appendRound'],
    '四次读写（+#1347 的合并投影腿 + #261231-09 的 events 投影腿）全部落在注入 client 上',
  );
  assert.deepEqual(seen.map((entry) => entry.params), [
    [KEY, 'dk'], [KEY], [KEY],
    // #1347 切片 A：合并投影的 messages 通道读腿（只带 key）；#1347 切片 C：再加一条折叠通道读腿；
    // #261231-09：再加一条 events 通道读腿（零待办时只读这一条，不再读 messages）。
    [KEY], [KEY], [KEY],
    [KEY, 'dk', 3, JSON.stringify({ round: 3, dedupKey: 'dk', messages: [] }), JSON.stringify([])],
  ]);
});

// ---------- issue #333 M2：写入侧 payload 指纹（幂等 vs 真冲突，本站承重面） ----------
//
// 为什么这些用例必须**单独**存在（不能只靠随包契约套件）：契约套件的 record 形状是上游造的，
// 而 0.22 的真雷长在**引擎自产的三类补充行**上（`…:control:<slot>` / `…:fold:<fp>` / `…:ttl:<fp>`，
// `orchestrator.js:2123`/`:2145` 每次写都 `ts: new Date()`）。⇒ 下面两条各自用真实键形态与真实
// 漂移形状，把「幂等」与「冲突」两个方向都钉死：判据必须**只剔顶层** `ts`/`round`（漂了仍幂等），
// 又必须把数组顺序 / 宿主自有字段算进 payload（换了就是冲突，既不覆盖也不静默丢弃）。

/** 0.22 引擎控制行的真实形状（dedupKey 形态、messages 带 judge-control 标记、顶层 ts/round）。 */
const controlRow = (key, { round = 3, slot = 'judge-nudge', ts, text = '评审意见：继续' } = {}) => ({
  round,
  roundKey: `${key}:round:${round}`,
  dedupKey: `${key}:engine:round:${round}:control:${slot}`,
  messages: [{
    role: 'user',
    content: [{ type: 'text', text }],
    meta: { source: 'judge-control' },
  }],
  ts,
});

test('appendRound：resume 重放形状（同 dedupKey，顶层 ts 与 round **都**漂了）判幂等，不新增行也不覆盖', async () => {
  const { client, order, state } = fakeClient();
  const first = controlRow(KEY, { round: 3, ts: '2026-10-08T00:00:00.000Z' });
  assert.deepEqual(await createSessionTranscriptStore(client).appendRound(KEY, first), { inserted: true });

  // 崩溃重跑：dedupKey 稳、正文稳，但 ts = new Date() 且 round 取 store 现有最大 round ⇒ 两个都漂。
  order.length = 0;
  const replay = controlRow(KEY, { round: 3, ts: '2026-10-08T00:05:00.000Z' });
  delete replay.round;
  replay.round = 9;
  assert.deepEqual(
    await createSessionTranscriptStore(client).appendRound(KEY, replay),
    { inserted: false },
    '同 key + 同 payload（按排除口径）必须是幂等 ack，不是冲突',
  );
  assert.equal(state.rows.length, 1, '幂等重放不得落第二行');
  assert.deepEqual(state.rows[0].record, first, '先落的那条是事实：后到的重放既不覆盖 round 也不覆盖 ts');
  assert.deepEqual(
    sqlTrace(order), ['appendRound', 'loadByDedupKey'],
    '撞键才读回既有行判幂等（未撞键的新写入不多发 SELECT，见逐列形态那条）',
  );
});

test('appendRound：真 payload 差异（数组顺序换了 / 多一个宿主自有字段）⇒ 抛 dedup_payload_conflict，既不覆盖也不静默丢弃', async () => {
  const cases = [
    {
      name: 'messages 数组顺序换了（顺序是语义）',
      mutate: (row) => ({ ...row, messages: [...row.messages].reverse().concat(row.messages) }),
      expectedField: 'messages',
    },
    {
      name: '多一个宿主自有字段（宿主记账也算内容）',
      mutate: (row) => ({ ...row, hostLedger: { stationWritten: true } }),
      expectedField: 'hostLedger',
    },
  ];
  for (const { name, mutate, expectedField } of cases) {
    const { client, state } = fakeClient();
    const first = controlRow(KEY, { round: 4, ts: '2026-10-08T00:00:00.000Z' });
    await createSessionTranscriptStore(client).appendRound(KEY, first);
    const incoming = { ...mutate(first), ts: '2026-10-08T00:09:00.000Z' };

    const err = await createSessionTranscriptStore(client)
      .appendRound(KEY, incoming)
      .then(() => null, (e) => e);
    assert.ok(err, `${name}：必须抛错，不得静默接受`);
    // 判据按 **code** 分流（随包契约第 17–22 条同判据，不看 instanceof）
    assert.equal(err.code, 'dedup_payload_conflict', name);
    assert.equal(err.key, first.dedupKey, `${name}：error.key 必须是回落到 dedupKey 的那个值`);
    assert.match(String(err.existingFingerprint), /^sha256:[0-9a-f]{24}$/, name);
    assert.match(String(err.incomingFingerprint), /^sha256:[0-9a-f]{24}$/, name);
    assert.notEqual(err.existingFingerprint, err.incomingFingerprint, name);
    assert.ok(String(err.message).includes(first.dedupKey), `${name}：消息里必须能指认出 key`);
    assert.ok(err.differingFields.includes(expectedField), `${name}：差异字段应含 ${expectedField}`);
    assert.deepEqual(state.rows.map((r) => r.record), [first], `${name}：既不覆盖也不新增行`);

    // 冲突不污染现场：同 payload 重放照旧幂等。
    assert.deepEqual(
      await createSessionTranscriptStore(client).appendRound(KEY, controlRow(KEY, {
        round: 4, ts: '2026-10-08T00:10:00.000Z',
      })),
      { inserted: false },
      `${name}：冲突之后同 payload 的重放仍须幂等`,
    );
    assert.equal(state.rows.length, 1);
  }
});

test('appendRound：幂等/冲突判据与 internal 端点同源（同一把尺 = payload 指纹，不是整条 record 哈希）', () => {
  // 结构锁：判据只此一份。把 `ts`/`round` 放回内容里（旧判据形状）就会在这一条红——
  // 因为本站三处写入面（internal U5 / internal session / 引擎 store 适配器）必须同判据。
  const key = KEY;
  const base = controlRow(key, { round: 2, ts: '2026-10-08T00:00:00.000Z' });
  const drifted = { ...base, round: 77, ts: '2026-10-08T00:11:11.000Z' };
  assert.equal(payloadFingerprint(base), payloadFingerprint(drifted),
    '顶层 ts/round 漂了必须同指纹（否则引擎补充行在 resume 重跑时必 409）');
  assert.notEqual(payloadFingerprint(base), payloadFingerprint({ ...base, ts: undefined, extra: 1 }));
  assert.notEqual(
    payloadFingerprint({ ...base, messages: [{ role: 'a' }, { role: 'b' }] }),
    payloadFingerprint({ ...base, messages: [{ role: 'b' }, { role: 'a' }] }),
    '数组保序：顺序换了必须不同指纹',
  );
  assert.notEqual(
    payloadFingerprint({ ...base, messages: [{ role: 'a', ts: 'x' }] }),
    payloadFingerprint({ ...base, messages: [{ role: 'a', ts: 'y' }] }),
    '**嵌套层**的 ts 算内容（消息正文里的 ts 是内容不是信封）',
  );
});

// ---------- 上游契约套件接入（erix-agent/contract-tests，0.17.0 含 #157 成对探针用例） ----------
//
// 产品适配器（`createSessionTranscriptStore(fakeClient())`）直跑上游 15 项：**15 项里 4 过 11 失败**，
// 冲突全部源于 station 既有 shape（而非探针实现），按红线不用产品代码迁就，而在测试侧加一层契约形状
// 夹具（`contractShapeFixture`）：
//   ① 上游 ROUND_1/ROUND_2/保真/种子/folded 用例的记录**不带 dedupKey/roundKey**；station 的
//      appendRound 把 dedupKey 当硬前置（幂等主判据 + 迁移 0006 部分唯一索引 `(transcript_key, dedup_key)`
//      全依赖它；列本身 nullable，但 0006 头注释定口径为「session 行必填」），
//      直跑会 `record.dedupKey is required`（5 项）。夹具：写入时造一个合成键、读出时剥掉。
//   ② station `load` 以权威列合成 dedupKey 进 record（0.15.0 契约①幂等判据依赖的 shape），而上游保真
//      用例对 record 做严格 deepEqual（与①重叠，同属上述 5 项）。夹具同上去除合成键。
//   ③ run snapshot / run-state 系列 6 项：该能力在 station 不在 transcript store 上（真相在
//      `portal/src/internal.js` 的 `engine_run_state*` 列 + `runner/lib/store.js` IPC 契约面，
//      已由 `runner/test/store-contract.test.js` 17 项覆盖），portal 适配器不实现。夹具：内存桩。
// 夹具**不改产品 SQL / client 绑定 / 探针实现**：load、appendRound、loadByDedupKey、loadMaxRound
// 全部直接转发产品代码（含 #157 探针的深比对、roundKey 回退匹配、loadMaxRound=MAX）。
// 冲突明细逐条记在 409 响应的 `differingFields` 里。

/** 契约形状夹具：产品 store 的四个方法原样转发，只补 station 不拥有/需合成的部分。 */
function contractShapeFixture() {
  const { client } = fakeClient();
  const store = createSessionTranscriptStore(client);
  const synthetic = new Set();          // 为无 dedupKey 的契约记录造的合成列值（读出时剥掉）
  const snapshots = new Map();          // 以下为 run snapshot / run-state 内存桩（非本 store 能力）
  const runStates = new Map();
  const statuses = new Map();
  return {
    load: async (key) => (await store.load(key)).map((record) => {
      if (!synthetic.has(record.dedupKey)) return record;
      const { dedupKey, ...rest } = record;
      return rest;
    }),
    appendRound: async (key, record) => {
      const dk = record?.dedupKey ?? record?.roundKey;
      if (typeof dk === 'string' && dk !== '') return store.appendRound(key, record);
      // 隐式键（dedupKey/roundKey 都没有）必须造成**上游 recordKey 的那个形态**
      // `<key>:round:<round>`（`portal/src/transcript-payload.js` 的 transcriptRecordKey），
      // 不能造自造哨兵值：契约第 22 条断言 `error.key === 'implicit-run:round:7'`，且
      // 「同 payload 重放仍幂等」要求同 round 的两条无键记录落到**同一个**键上（自增计数会漏判）。
      const made = transcriptRecordKey(key, record);
      synthetic.add(made);
      return store.appendRound(key, { ...record, dedupKey: made });
    },
    // 探针：产品实现直接引用（#157 契约断言逐条对真实适配器执行）。
    loadByDedupKey: store.loadByDedupKey,
    loadMaxRound: store.loadMaxRound,
    // issue #1347 切片 A（erix-agent 0.42/0.44）：**必需面**的另四个方法——产品实现直接引用，
    // 不另桩：幂等/冲突/守卫都是产品代码做的（`transcript-channels.js`），fake 只扮两张表。
    appendMessage: (key, row) => store.appendMessage(key, row),
    loadMessages: (key) => store.loadMessages(key),
    appendEvent: (key, event) => store.appendEvent(key, event),
    loadEvents: (key) => store.loadEvents(key),
    saveRunSnapshot: async (runId, snapshot) => { snapshots.set(runId, structuredClone(snapshot)); },
    loadLatestRunSnapshot: async (runId) => (snapshots.has(runId) ? structuredClone(snapshots.get(runId)) : undefined),
    // ⚠ run-state 四个桩（saveRunState/loadRunState/markRunState/loadRunStateStatus）**已从夹具拿掉**：
    //   erix-agent 0.44（上游 #1261 阶段 2-d）把这一族移出契约面，并正向钉住「契约面上不得再出现这四
    //   个方法」⇒ 这里留着就是红。本站方法本体（`transcript-store.js` / IPC / 端点）仍在，
    //   随 **#1347 切片 B** 一并删（删之前它们不属于契约面，不得在夹具里代理）。
  };
}

transcriptStoreContract('station-portal-adapter', async () => contractShapeFixture());

// ===========================================================================
// issue #346：引擎侧过滤——「起跑前就被取消」的那句用户输入不得交给下一个 run 的模型。
// 硬约束（工单原文）：过滤**只能**加在 `readRoundRows()` 这个 `load()`/`loadRawRows()` 的共用入口；
// `loadByDedupKey()` **故意不过滤**（它是 `appendUserTurn` 的幂等判据，滤了重发同一 messageId 就
// 会多插一行）。下面三条分别钉：滤对了 / 只这一处 / 幂等面没被顺带打破。
// ===========================================================================

test('#346 load() 与 loadRawRows() 都不交出被标记的 :input: 轮；其余行一字不动', async () => {
  const { client } = fakeClient([
    { transcript_key: KEY, dedup_key: `${KEY}:input:m-cancel`, round: 0, record: { round: 0, roundKey: `${KEY}:input:m-cancel` } },
    { transcript_key: KEY, dedup_key: `${KEY}:engine:round:1`, round: 1, record: { round: 1 } },
    { transcript_key: KEY, dedup_key: `${KEY}:input:m-keep`, round: 2, record: { round: 2, roundKey: `${KEY}:input:m-keep` } },
    // 尾巴带同一个 token、但**不是** `:input:` 行的引擎轮：谓词里 `split_part(..., ':input:', 2)` 那一半
    // 的支点——若产品把分隔符写错（例如退化成「任何 dedup_key 尾段」），这一行会被误滤。
    { transcript_key: KEY, dedup_key: `${KEY}:round:m-cancel`, round: 3, record: { round: 3 } },
  ], { cancelledMessageIds: ['m-cancel'] });

  const store = createSessionTranscriptStore(client);
  const loaded = await store.load(KEY);
  const raw = await store.loadRawRows(KEY);

  assert.deepEqual(loaded.map((r) => r.round), [1, 2, 3], '被标记的 :input: 轮（round 0）必须不在引擎上文里');
  assert.ok(!loaded.some((r) => r.dedupKey === `${KEY}:input:m-cancel`), '按 dedupKey 也查不到那一轮');
  assert.ok(loaded.some((r) => r.dedupKey === `${KEY}:input:m-keep`), '未标记的 :input: 行必须照旧在场');
  assert.ok(loaded.some((r) => r.dedupKey === `${KEY}:round:m-cancel`), '非 :input: 行不得被误滤');
  assert.deepEqual(raw.map((r) => r.round), [1, 2, 3],
    'loadRawRows 必须与 load 看到同一本账（同一个共用入口，#501 的不变式）');
});

test('#346 只此一处：全量 SELECT 必须带过滤，点查与 MAX(round) 一律不许带', async () => {
  const { client, order } = fakeClient([
    { transcript_key: KEY, dedup_key: `${KEY}:input:m-cancel`, round: 0, record: { round: 0 } },
  ], { cancelledMessageIds: ['m-cancel'] });
  const store = createSessionTranscriptStore(client);

  await store.load(KEY);
  await store.loadByDedupKey(KEY, `${KEY}:input:m-cancel`);
  await store.loadMaxRound(KEY);

  const full = order.filter((q) => q.sql.replace(/\s+/g, ' ').includes('SELECT round, dedup_key, record'));
  const point = order.filter((q) => q.sql.replace(/\s+/g, ' ').startsWith('SELECT record FROM transcript_rounds'));
  const maxR = order.filter((q) => q.sql.replace(/\s+/g, ' ').startsWith('SELECT MAX(round)'));
  assert.equal(full.length, 1);
  for (const [name, list] of [['全量 load', full], ['点查 loadByDedupKey', point], ['MAX(round)', maxR]]) {
    assert.equal(list.length, 1, `${name} 应恰好发一条查询`);
  }
  assert.match(full[0].sql, /NOT EXISTS[\s\S]*FROM messages[\s\S]*cancelled_at IS NOT NULL/i,
    '全量 SELECT 必须带 #346 的删除标记过滤');
  assert.match(full[0].sql, /split_part\(transcript_rounds\.dedup_key, ':input:', 2\)/,
    '过滤必须按 `:input:<messageId>` 映射到 messages.id');
  for (const [name, list] of [['点查', point], ['MAX(round)', maxR]]) {
    assert.doesNotMatch(list[0].sql, /NOT EXISTS|split_part|FROM messages/i,
      `${name} 不得带同一过滤：幂等判据/轮号推导必须照旧看见全部行（只此一处是工单的硬约束）`);
  }
});

test('#346 幂等面没被顺带打破：重发被取消的同一 messageId ⇒ written=false、零 INSERT', async () => {
  const stored = { round: 0, roundKey: `${KEY}:input:m-cancel`, messages: [{ role: 'user', content: [{ type: 'text', text: '请执行 shell 命令：sleep 60' }] }] };
  const { client, state } = fakeClient([
    { transcript_key: KEY, dedup_key: `${KEY}:input:m-cancel`, round: 0, record: stored },
  ], { cancelledMessageIds: ['m-cancel'] });

  const again = await appendUserInputTurn(client, { key: KEY, text: '请执行 shell 命令：sleep 60', messageId: 'm-cancel', mode: 'row' });

  assert.equal(again.written, false, '点查仍必须命中（引擎侧过滤不许蔓延到幂等判据）');
  assert.deepEqual(again.record, stored);
  assert.equal(state.insertAttempts, 0, 'HIT 分支不得再插一行（否则同一句话会有两条账）');
  assert.equal(state.rows.length, 1);
});

// ---------- issue #261231-09（erix-agent 0.44 方案 C）：`load()` 尾部投影未物化待办 ----------

/** 造一条未物化的 input-pending events 行（表行形状，供 selectEventRows 读）。 */
const pendingEventRow = (extId, text) => ({
  transcript_key: KEY, event_key: `input-pending:${extId}`, kind: 'input-pending',
  payload: { extId, message: { role: 'user', content: [{ type: 'text', text }] } }, ts: '2026-01-01T00:00:00.000Z',
});
/** 造一条已物化的 messages 通道行（extId 命中 ⇒ pending 不再投影）。 */
const materializedMessageRow = (extId, round, text) => ({
  transcript_key: KEY, round, seq: 0, role: 'user', origin: 'host',
  message: { role: 'user', content: [{ type: 'text', text }] }, ext_id: extId, ts: '2026-01-01T00:00:00.000Z',
});

test('load()（pending）：未物化待办投影在**尾部**伪行（pending:true / extId / roundKey:pending:<extId>）', async () => {
  const { client } = fakeClient([], { channels: createChannelTables({ events: [pendingEventRow('m9', '还有一句')] }) });
  const records = await createSessionTranscriptStore(client).load(KEY);
  assert.equal(records.length, 1, '零轮 + 一条未物化待办 ⇒ 尾部一条伪行');
  const tail = records[0];
  assert.equal(tail.pending, true, '伪行带 pending:true');
  assert.equal(tail.extId, 'm9');
  assert.equal(tail.roundKey, 'pending:m9');
  assert.equal(tail.round, 1, '上游 maxRound 缺省 0 ⇒ 空账本伪行 round=1');
  assert.equal(tail.messages[0].content[0].text, '还有一句');
});

test('load()（pending）：extId 已物化（messages 通道有同 extId 行）⇒ **不再投影**', async () => {
  const { client } = fakeClient([], {
    channels: createChannelTables({
      events: [pendingEventRow('m9', '已物化')],
      messages: [materializedMessageRow('m9', 0, '已物化')],
    }),
  });
  const records = await createSessionTranscriptStore(client).load(KEY);
  // 已物化⇒不投影伪行；但 messages 通道自身会被合并（不是伪行）。伪行特征：pending:true。
  assert.equal(records.filter((r) => r.pending === true).length, 0, '已物化⇒无 pending 伪行');
});

test('loadRawRows()（pending）：保持原始行，**不投影** pending（契约 C3）', async () => {
  const { client } = fakeClient([], { channels: createChannelTables({ events: [pendingEventRow('m9', '待办')] }) });
  const raw = await createSessionTranscriptStore(client).loadRawRows(KEY);
  assert.equal(raw.filter((r) => r.pending === true).length, 0, 'loadRawRows 不投 pending');
});

test('load()（pending）：events 里无 input-pending ⇒ **逐字返回** records（零待办零回归）', async () => {
  const rows = [{ transcript_key: KEY, dedup_key: `${KEY}:engine:round:0`, round: 0, record: { round: 0, dedupKey: `${KEY}:engine:round:0` } }];
  const a = fakeClient(rows);
  const b = fakeClient(rows, { channels: createChannelTables({ events: [] }) });
  const ra = await createSessionTranscriptStore(a.client).load(KEY);
  const rb = await createSessionTranscriptStore(b.client).load(KEY);
  assert.deepEqual(rb, ra, '无待办 events 与不注入 events 结果逐字一致');
});
