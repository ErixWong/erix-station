// issue #1347 切片 C：`transcript_folds` 折叠通道的单测（内存桩）+ 一条真库腿（TEST_DATABASE_URL）。
// 覆盖：12 列往返保真（无 origin 键）· 同 foldId 幂等返回既有行/同 seq/不新增 · seq 从
// 「通道 ∪ 轮记录 foldedFacts」播种不撞号 · 无 foldId 严格递增 · ON CONFLICT DO NOTHING 重读裁决 ·
// 读侧投影（新行→foldedFacts、旧记录已有 foldedFacts 不覆盖、无 folds 行返回同一引用、
// description 空不写 text、旧机械哨兵剥首行）。真库腿见文末（TEST_DATABASE_URL 缺则 skip）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createSessionTranscriptStore } from '../src/transcript-store.js';
import {
  foldRowWriteProblem, projectFoldFactsOntoRoundRecords, decodeFoldTextSentinel, mapFoldRow,
} from '../src/transcript-folds.js';
import { createFoldTables, handleTranscriptFoldSql } from './fake-transcript-folds.js';
import { createPgFixture, SKIP_WITHOUT_PG } from './pg-fixture.js';

const KEY = 'session-fold-1';

/** 最小 fake client：折叠 SQL 交内存桩；轮记录读口给固定的 `rounds`（供 seq 播种）。 */
function foldClient(rounds = [], foldTables = createFoldTables()) {
  const order = [];
  const client = {
    async query(sql, params = []) {
      order.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
      const hit = handleTranscriptFoldSql(foldTables, sql, params, {
        readRoundRecords: ({ key }) => rounds.filter((r) => r.transcript_key === key),
      });
      if (hit) return hit;
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
  return { client, order, foldTables };
}

test('appendFold/loadFolds：12 列往返逐字段保真、seq 由 store 分配、无 origin/source/strategy 键', async () => {
  const { client } = foldClient();
  const store = createSessionTranscriptStore(client);
  const fold = {
    foldId: 'f-1', cutRound: 9, cutMsgSeq: 3, fromRound: 6, rounds: 4,
    title: '阶段收尾', description: '## 摘要正文', tokensBefore: 3076, tokensAfter: 512,
    createdAt: '2026-01-02T03:04:05.678Z',
  };
  const written = await store.appendFold(KEY, { ...fold, seq: 999 }); // 调用方给的 seq 被 store 覆盖
  assert.equal(written.seq, 1, 'seq 由 store 分配（空通道 → 1），不信调用方的 999');
  assert.equal(written.runId, KEY, 'runId = transcript_key');
  assert.equal(written.foldId, 'f-1');
  assert.equal(written.cutRound, 9);
  assert.equal(written.cutMsgSeq, 3);
  assert.equal(written.fromRound, 6);
  assert.equal(written.rounds, 4);
  assert.equal(written.title, '阶段收尾');
  assert.equal(written.description, '## 摘要正文');
  assert.equal(written.tokensBefore, 3076);
  assert.equal(written.tokensAfter, 512);
  assert.equal(written.createdAt, '2026-01-02T03:04:05.678Z', 'created_at 原样保真（不 Date 化）');
  assert.ok(!('origin' in written) && !('source' in written) && !('strategy' in written),
    '无 origin/source/strategy 键（0.44 折叠记录没有来源三键）');
  // loadFolds 按 seq 升序回同一形状。
  const rows = await store.loadFolds(KEY);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], written);
});

test('appendFold：同 foldId 幂等返回既有行、同 seq、不新增', async () => {
  const { client, foldTables } = foldClient();
  const store = createSessionTranscriptStore(client);
  const a = await store.appendFold(KEY, { foldId: 'dup', cutRound: 5, description: '正文A' });
  const b = await store.appendFold(KEY, { foldId: 'dup', cutRound: 5, description: '正文A' });
  assert.equal(b.seq, a.seq, '同 foldId → 同 seq');
  assert.deepEqual(b, a, '返回既有整行');
  assert.equal(foldTables.folds.length, 1, '同 foldId 不新增行');
});

test('appendFold：seq 从「通道 ∪ 轮记录 foldedFacts」播种，旧轮记录已有 seq/foldId 时不撞号', async () => {
  // 旧账本：某轮记录带 foldedFacts.seq=7 / foldId=old（引擎 0.44 之前写的）。
  const rounds = [{
    transcript_key: KEY,
    record: { round: 7, foldedFacts: { seq: 7, foldId: 'old-fold', text: '旧摘要' } },
  }];
  const { client } = foldClient(rounds);
  const store = createSessionTranscriptStore(client);
  const w = await store.appendFold(KEY, { foldId: 'new-fold', cutRound: 8, description: '新摘要' });
  assert.equal(w.seq, 8, '从合并集最大 seq(7) + 1 = 8 播种，不撞旧轮记录的 7');
  // 无 foldId 的新折也走最大 +1。
  const w2 = await store.appendFold(KEY, { cutRound: 9, description: '无身份折' });
  assert.equal(w2.seq, 9, '无 foldId → 最大 +1');
});

test('appendFold：形状守卫（非法 → TypeError，消息以 appendFold: 开头）', async () => {
  const { client } = foldClient();
  const store = createSessionTranscriptStore(client);
  await assert.rejects(() => store.appendFold(KEY, { foldId: 123 }), (e) => e instanceof TypeError && e.message.startsWith('appendFold: '));
  await assert.rejects(() => store.appendFold(KEY, { cutRound: -1 }), (e) => e instanceof TypeError);
  await assert.rejects(() => store.appendFold(KEY, { extra: { x: 1 } }), (e) => e instanceof TypeError);
  assert.ok(foldRowWriteProblem({ cutRound: 2147483648 }) !== null, '超 PG integer 上界的 cutRound 被拒');
  assert.equal(foldRowWriteProblem({ cutRound: 2147483647 }), null, '上界内放行');
});

test('未知顶层键进 extra、读回摊平，runId 键以 transcript_key 为准', async () => {
  const { client } = foldClient();
  const store = createSessionTranscriptStore(client);
  const w = await store.appendFold(KEY, { foldId: 'x', description: 'd', strategy: 'fold-llm', origin: 'semantic' });
  assert.equal(w.strategy, 'fold-llm', '未知顶层键读回摊平');
  assert.equal(w.origin, 'semantic');
  assert.equal(w.runId, KEY);
});

test('ON CONFLICT DO NOTHING：并发抢先占同 seq 时重读裁决、不裸抛 23505', async () => {
  // 真并发窗口：读播种时通道为空（分配 seq=1），**在 INSERT 前**另一写抢先落了一条 seq=1。
  // 首次 INSERT 撞 (transcript_key, seq) → ON CONFLICT DO NOTHING 不抛 23505 → 重读后按 max seq+1
  // 再落一次（seq=2），两条都在。
  const tables = createFoldTables();
  const base = foldClient([], tables);
  let injected = false;
  const client = {
    async query(sql, params = []) {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (!injected && /^INSERT INTO transcript_folds/i.test(s)) {
        injected = true;
        tables.folds.push({ transcript_key: KEY, seq: 1, fold_id: 'other', description: '抢先', extra: {} });
      }
      return base.client.query(sql, params);
    },
  };
  const store = createSessionTranscriptStore(client);
  const w = await store.appendFold(KEY, { foldId: 'me', description: '我的' });
  assert.equal(injected, true, '确实在 INSERT 前注入了抢先行（真走到冲突重读路径）');
  assert.equal(w.seq, 2, '撞 seq=1 后重算为 2');
  assert.equal(tables.folds.length, 2, '抢先行 + 本次行都在，没重复也没吞');
});

test('mapFoldRow：NULL 列不造键、extra 摊平、seq 数值化', () => {
  const row = mapFoldRow({ transcript_key: KEY, seq: '3', fold_id: null, cut_round: null, cut_msg_seq: null, from_round: null, rounds: null, title: null, description: null, tokens_before: null, tokens_after: null, created_at: null, extra: { foo: 'bar' } });
  assert.deepEqual(row, { foo: 'bar', runId: KEY, seq: 3 });
  assert.ok(!('foldId' in row) && !('title' in row) && !('description' in row), 'NULL 列不写键');
});

test('读侧投影：新 fold 行 → 切点轮 foldedFacts {text,...}；旧记录已有 foldedFacts 不覆盖；无 rows 返回同一引用', () => {
  const records = [
    { round: 5, foldedRoundRange: { from: 1, to: 5 }, messages: [] },
    { round: 6, messages: [] },
    { round: 7, foldedRoundRange: { from: 6, to: 7 }, foldedFacts: { text: '旧的，别动' }, messages: [] },
  ];
  assert.equal(projectFoldFactsOntoRoundRecords(records, []), records, '无 fold 行 → 返回入参同一引用');
  const out = projectFoldFactsOntoRoundRecords(records, [
    { seq: 1, foldId: 'f1', fromRound: 1, cutRound: 5, rounds: 5, description: '新摘要正文' },
    { seq: 2, foldId: 'f2', fromRound: 6, cutRound: 7, description: '不该覆盖旧的' },
  ]);
  assert.notEqual(out, records, '有投影 → 返回新数组');
  assert.equal(out[0].foldedFacts.text, '新摘要正文');
  assert.equal(out[0].foldedFacts.foldId, 'f1');
  assert.equal(out[0].foldedFacts.from, 1);
  assert.equal(out[0].foldedFacts.to, 5);
  assert.equal(out[0].foldedFacts.rounds, 5);
  assert.equal(out[0].foldedFacts.bytes, Buffer.byteLength('新摘要正文', 'utf8'));
  assert.ok(!('source' in out[0].foldedFacts) && !('origin' in out[0].foldedFacts), '不伪造来源三键');
  assert.equal(out[2].foldedFacts.text, '旧的，别动', '旧记录已有 foldedFacts → 一个字节不改');
});

test('读侧投影：description 空/全空白 ⇒ 不写 text 键', () => {
  const records = [{ round: 3, foldedRoundRange: { from: 1, to: 3 } }];
  const out = projectFoldFactsOntoRoundRecords(records, [{ seq: 1, foldId: 'e', fromRound: 1, cutRound: 3, description: '   ' }]);
  assert.ok(!('text' in out[0].foldedFacts), '空白正文不造 text 键');
});

test('decodeFoldTextSentinel：签名对得上才剥首行，冒名原样交回', () => {
  const body = '真实机械正文';
  const boundary = 'round=5 whole=2 head=100';
  const sig = createHash('sha256').update(`${boundary}|${body}`, 'utf8').digest('hex').slice(0, 10);
  const withSig = `[erix:fold-text mechanical sig=${sig} round=5 whole=2 head=100]\n${body}`;
  const dec = decodeFoldTextSentinel(withSig);
  assert.equal(dec.mechanical, true);
  assert.equal(dec.body, body);
  assert.equal(decodeFoldTextSentinel(`[erix:fold-text mechanical sig=0000000000 round=5 whole=2 head=100]\n${body}`).body.includes('mechanical'), true, '签名不符 ⇒ 不剥');
  assert.equal(decodeFoldTextSentinel('普通正文').body, '普通正文');
});

test('读侧投影：旧机械哨兵行的 text 剥掉哨兵首行', () => {
  const { createHash: ch } = { createHash }; // 局部别名仅为可读
  const body = '## 旧机械折正文';
  const sig = ch('sha256').update(`|${body}`, 'utf8').digest('hex').slice(0, 10);
  const desc = `[erix:fold-text mechanical sig=${sig}]\n${body}`;
  const out = projectFoldFactsOntoRoundRecords([{ round: 4, foldedRoundRange: { from: 1, to: 4 } }],
    [{ seq: 1, foldId: 'm', fromRound: 1, cutRound: 4, description: desc }]);
  assert.equal(out[0].foldedFacts.text, body, '哨兵首行被剥，只留正文');
});

function require_node_crypto_unused() { /* 已改顶层 import，保留占位删除 */ }

// 真库腿（TEST_DATABASE_URL 缺则 skip）：真实 PG（一次性库 + 全量迁移，与 api-tokens-db 同夹具）上
// appendFold 幂等 + seq 递增。
const URL_VALUE = (process.env.TEST_DATABASE_URL || '').trim();
const SKIP_DB = URL_VALUE ? false : SKIP_WITHOUT_PG;
const fixture = URL_VALUE ? createPgFixture(URL_VALUE, { prefix: 'wfold' }) : null;
// 退出收台：夹具的 adminPool 不关就会把 `node --test` 子进程钉住直到 pg 的 idle 超时（实测多出 ~10s）。
after(async () => { if (fixture?.adminPool) await fixture.adminPool.end(); });
test('真库：appendFold 幂等 + seq 递增（TEST_DATABASE_URL）', { skip: SKIP_DB }, async () => {
  await fixture.withFreshDatabase(async ({ pool }) => {
    const key = `fold-real-${Date.now()}`;
    const run = async (fn) => { const c = await pool.connect(); try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); } };
    const { insertFoldRow, selectFoldRows } = await import('../src/transcript-folds.js');
    const a = await run((c) => insertFoldRow(c, { key, fold: { foldId: 'r1', cutRound: 3, description: 'x' } }));
    const b = await run((c) => insertFoldRow(c, { key, fold: { foldId: 'r1', cutRound: 3, description: 'x' } }));
    const c2 = await run((c) => insertFoldRow(c, { key, fold: { foldId: 'r2', cutRound: 5, description: 'y' } }));
    assert.equal(b.seq, a.seq, '同 foldId 幂等');
    assert.equal(c2.seq, a.seq + 1, '不同 foldId 递增');
    const rows = await run((c) => selectFoldRows(c, { key }));
    assert.equal(rows.length, 2);
  }, { log: () => {} });
});
