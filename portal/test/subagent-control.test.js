// issue #1304 M3 T11a：`portal/src/subagent-control.js` 的判据测试。
//
// 三层（照 `subagent-notify.test.js` 的手法）：
//   ① 纯映射（state / roster / tail 投影 / args digest / runId 剥前缀）——不需要 DB；
//   ② 假池驱动 `controlSubagent`——每条都断言 SQL 参数与返回形状，覆盖 not_found / 跨父会话隔离 /
//      cancel 的 UPDATE 形状与已终态分支 / tail 投影与夹取 / 鉴权失败；每个假池查询先跑 `assertBindings`；
//   ③ SQL 列名存在性闸——解析 schema.sql + migrations，钉住我引用的每个 `别名.列` 都指向库里真存在的列。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  controlSubagent, stateFromDb, rosterRecordFromDb, projectTailRows, digestArgs,
  childSessionIdFromRunId, RESULT_TEXT_LIMIT, ERROR_MESSAGE_LIMIT,
} from '../src/subagent-control.js';
import { InternalError } from '../src/internal.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const PARENT = '11111111-1111-4111-8111-111111111111';   // 父 run
const PSESS = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';    // 父会话（parent_session_id 作用域键）
const C1 = '22222222-2222-4222-8222-222222222222';        // 子会话 1
const R1 = '33333333-3333-4333-8333-333333333333';        // 子 run 1
const C2 = '44444444-4444-4444-8444-444444444444';
const R2 = '55555555-5555-4555-8555-555555555555';
const CHILD1 = `sub-${C1}`;
const CHILD2 = `sub-${C2}`;
const TOKEN = 'claim-tok-abc';
const user = { id: 'user-1' };
const container = { id: 'cont-1' };

// ── ① 纯映射 ───────────────────────────────────────────────────────────────────
test('state：活跃按 startedAt 分 queued/running，cancelling 算活跃（已 started ⇒ running）', () => {
  assert.equal(stateFromDb({ status: 'queued' }), 'queued');
  assert.equal(stateFromDb({ status: 'queued', startedAt: new Date(1) }), 'running');
  assert.equal(stateFromDb({ status: 'running', startedAt: new Date(1) }), 'running');
  assert.equal(stateFromDb({ status: 'cancelling', startedAt: new Date(1) }), 'running');
});
test('state：finished + 站内正常收尾集合 ⇒ completed（end_turn/judge_done/no_tool/continuation_exhausted）', () => {
  for (const r of ['end_turn', 'judge_done', 'no_tool', 'continuation_exhausted']) {
    assert.equal(stateFromDb({ status: 'finished', termination: { reason: r } }), 'completed', r);
  }
});
test('state：aborted ⇒ aborted（不论 status 是 finished 还是 failed）', () => {
  assert.equal(stateFromDb({ status: 'finished', termination: { reason: 'aborted' } }), 'aborted');
  assert.equal(stateFromDb({ status: 'failed', termination: { reason: 'aborted' } }), 'aborted');
});
test('state：其余终态 ⇒ failed（max_rounds_cap / stall / failed / 超时家族归 failed / 无 termination）', () => {
  for (const r of ['max_rounds_cap', 'stall', 'failed', 'persistence_failed', 'final_guard_unverified']) {
    assert.equal(stateFromDb({ status: 'failed', termination: { reason: r } }), 'failed', r);
  }
  assert.equal(stateFromDb({ status: 'failed' }), 'failed');
  // 超时在站内归 failed：没有独立的 timeout state。
  assert.equal(stateFromDb({ status: 'failed', termination: { reason: 'timeout' } }), 'failed');
});

test('rosterRecordFromDb：只写有值的键、毫秒水位、不给假 transcriptPath/deadlineAt', () => {
  const rec = rosterRecordFromDb({
    childSessionId: C1, parentRunId: PARENT, cwd: '/w', model: 'gpt', termination: { reason: 'end_turn' },
    status: 'finished', queuedAt: new Date(1000), startedAt: new Date(1100), endedAt: new Date(2000),
  }, { resultText: 'done' });
  assert.equal(rec.runId, CHILD1);
  assert.equal(rec.parentRunId, PARENT);
  assert.equal(rec.cwd, '/w');
  assert.equal(rec.model, 'gpt');
  assert.equal(rec.termination, 'end_turn');
  assert.equal(rec.state, 'completed');
  assert.equal(rec.createdAt, 1000);
  assert.equal(rec.updatedAt, 2000);   // ended_at 优先
  assert.equal(rec.endedAt, 2000);
  assert.equal(rec.resultText, 'done');
  assert.ok(!('resultTruncated' in rec), '未截断不写 resultTruncated');
  assert.ok(!('transcriptPath' in rec), '不给假 transcriptPath');
  assert.ok(!('deadlineAt' in rec), '不存 deadlineAt ⇒ 省略');
  assert.ok(!('errorMessage' in rec), '无 error 不写 errorMessage');
});
test('rosterRecordFromDb：updatedAt 无 ended_at 时退到 started_at 再退 queued_at', () => {
  assert.equal(rosterRecordFromDb({ childSessionId: C1, status: 'running', queuedAt: new Date(5), startedAt: new Date(9) }).updatedAt, 9);
  assert.equal(rosterRecordFromDb({ childSessionId: C1, status: 'queued', queuedAt: new Date(5) }).updatedAt, 5);
});
test('rosterRecordFromDb：resultText 截到 4000 并写 resultTruncated；未截不写该键', () => {
  assert.equal(RESULT_TEXT_LIMIT, 4000);
  const big = 'x'.repeat(RESULT_TEXT_LIMIT + 999);
  const rec = rosterRecordFromDb({ childSessionId: C1, status: 'finished', termination: { reason: 'end_turn' }, queuedAt: new Date(1) }, { resultText: big });
  assert.equal(rec.resultText.length, 4000);
  assert.equal(rec.resultTruncated, true);
  const small = rosterRecordFromDb({ childSessionId: C1, status: 'finished', termination: { reason: 'end_turn' }, queuedAt: new Date(1) }, { resultText: 'hi' });
  assert.equal(small.resultText, 'hi');
  assert.ok(!('resultTruncated' in small));
});
test('rosterRecordFromDb：errorMessage 截到 1000、无 error 不写键；活跃子不写 resultText', () => {
  assert.equal(ERROR_MESSAGE_LIMIT, 1000);
  const rec = rosterRecordFromDb({ childSessionId: C1, status: 'failed', error: { message: 'e'.repeat(2000) }, queuedAt: new Date(1) });
  assert.equal(rec.errorMessage.length, 1000);
  assert.equal(rec.state, 'failed');
  const running = rosterRecordFromDb({ childSessionId: C1, status: 'running', startedAt: new Date(1), queuedAt: new Date(1) });
  // 不传 resultText（safeResultText 对活跃子返回 null）⇒ 不写这两个键。
  assert.ok(!('resultText' in running) && !('resultTruncated' in running));
});

test('projectTailRows：一块一行（text/tool_use/tool_result 各出行，取 block.input、末位省略号、切尾窗口）', () => {
  const folded = [
    { round: 1, messages: [{ role: 'user', content: [{ type: 'text', text: 'a\nb' }] }] },
    { round: 2, messages: [{ role: 'assistant', content: [
      { type: 'text', text: '先看文件' },
      { type: 'tool_use', id: 'tu1', name: 'readFile', input: { path: 'total.txt' } },
    ] }] },
    { round: 3, messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: '1: 24' }] }] },
  ];
  const all = projectTailRows(folded, { limit: 10 });
  assert.equal(all.truncated, false);
  assert.deepEqual(all.rows.map((r) => r.seq), [1, 2, 3, 4]);
  assert.deepEqual(all.rows[0], { seq: 1, round: 1, kind: 'text', role: 'user', text: 'a\nb' });
  assert.deepEqual(all.rows[1], { seq: 2, round: 2, kind: 'text', role: 'assistant', text: '先看文件' });
  assert.deepEqual(all.rows[2], {
    seq: 3, round: 2, kind: 'tool_use', role: 'assistant', tool: 'readFile',
    argsDigest: '{"path":"total.txt"}', text: '{"path":"total.txt"}',
  });
  assert.deepEqual(all.rows[3], { seq: 4, round: 3, kind: 'tool_result', role: 'user', text: '1: 24' });
  // 切最后 2 行，seq 重排 1..2
  const tail = projectTailRows(folded, { limit: 2 });
  assert.equal(tail.truncated, true);
  assert.deepEqual(tail.rows.map((r) => r.text), ['{"path":"total.txt"}', '1: 24']);
  assert.deepEqual(tail.rows.map((r) => r.seq), [1, 2]);
});
test('projectTailRows：每行 text 截到 textLimit 且末位补 `…`（与上游 bound 同口径）', () => {
  const folded = [{ round: 1, messages: [{ role: 'assistant', content: [{ type: 'text', text: 'abcdefghij' }] }] }];
  const r = projectTailRows(folded, { limit: 5, textLimit: 3 });
  assert.equal(r.rows[0].text, 'ab…');
  assert.equal(r.rows[0].text.length, 3);
});
test('digestArgs：undefined ⇒ 空串；紧凑 JSON 后按 textLimit bound；不可序列化有兜底', () => {
  assert.equal(digestArgs({ a: 1 }), '{"a":1}');
  assert.equal(digestArgs(undefined), '');
  assert.equal(digestArgs({ big: 'x'.repeat(500) }).length, 300);
  assert.ok(digestArgs({ big: 'x'.repeat(500) }).endsWith('…'), '超长末位补省略号');
  assert.equal(digestArgs({ big: 'x'.repeat(500) }, 10).length, 10);
  const circ = {}; circ.self = circ;
  assert.equal(typeof digestArgs(circ), 'string');
});
test('childSessionIdFromRunId：剥 sub- 前缀得到 uuid；非 sub-uuid 返回 null', () => {
  assert.equal(childSessionIdFromRunId(CHILD1), C1);
  assert.equal(childSessionIdFromRunId(CHILD1.toUpperCase()), C1);
  assert.equal(childSessionIdFromRunId('nope'), null);
  assert.equal(childSessionIdFromRunId('sub-not-a-uuid'), null);
  assert.equal(childSessionIdFromRunId(123), null);
});

// ── ② 假池驱动 controlSubagent ─────────────────────────────────────────────────
// assertBindings（抄自 subagent-notify.test.js 的自检：SQL 最大编号 == 参数个数、无漏引用、
// ::type 强转不被当整数写进 SET 子句）。
function assertBindings(sql, params) {
  const nums = [...sql.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));
  const max = nums.length ? Math.max(...nums) : 0;
  const n = Array.isArray(params) ? params.length : 0;
  assert.equal(max, n, `SQL 最大编号 $${max} 与参数个数 ${n} 不自洽: ${sql.replace(/\s+/g, ' ').slice(0, 140)}`);
  const used = new Set(nums);
  for (let k = 1; k <= max; k += 1) assert.ok(used.has(k), `$${k} 没被引用: ${sql.slice(0, 140)}`);
}

const childRow = (over = {}) => ({
  child_session_id: C1, parent_run_id: PARENT, cwd: '/w', run_id: R1, model: 'gpt',
  termination: { reason: 'end_turn' }, status: 'finished', error: null,
  queued_at: new Date(1000), started_at: new Date(1100), ended_at: new Date(2000), ...over,
});

function fakePool(state = {}) {
  const calls = [];
  // `gate` 用 hasOwnProperty 区分「没传（用默认可用门）」与「显式传 null（父行不存在/租约过期）」。`
  const gate = Object.prototype.hasOwnProperty.call(state, 'gate') ? state.gate
    : { session_id: PSESS, user_id: 'user-1', owner_container_id: 'cont-1', claim_token: TOKEN };
  const listRows = state.listRows ?? [childRow()];
  const singleRows = state.singleRows === undefined ? [childRow()] : state.singleRows;
  const ledger = state.ledger === undefined ? [{ round: 1, record: { round: 1, kind: 'message', dedupKey: 'd1', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'hello' }] }] } }] : state.ledger;
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      assertBindings(sql, params);
      const q = sql.replace(/\s+/g, ' ');
      if (q.includes('q.lease_until > now()')) return { rows: gate ? [gate] : [] };
      if (q.includes("SET status = 'cancelling'")) {
        const hit = state.cancelHits !== false && params[0] === R1;
        return { rows: hit ? [{ id: params[0] }] : [], rowCount: hit ? 1 : 0 };
      }
      if (q.includes('WHERE s.parent_session_id = $1 AND s.kind')) return { rows: listRows };   // list
      if (q.includes('s.parent_session_id = $2')) return { rows: singleRows };                  // single child
      if (q.includes('transcript_key = $1')) return { rows: ledger };                           // tail ledger
      return { rows: [] };
    },
  };
  return { pool, calls };
}
const okFetchText = async () => ({ text: 'final answer' });

async function ctrl(pool, over = {}) {
  return controlSubagent(pool, { user, container, parentRunId: PARENT, claimToken: TOKEN, fetchResultText: okFetchText, ...over });
}

test('list：SQL 只带 parentSessionId 一个参数；返回 records + 四个空桶；空 ⇒ records:[]', async () => {
  const { pool, calls } = fakePool({ listRows: [childRow(), childRow({ child_session_id: C2, run_id: R2, queued_at: new Date(2000) })] });
  const r = await ctrl(pool, { action: 'list' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.corrupt, []); assert.deepEqual(r.interrupted, []); assert.deepEqual(r.foreignOwned, []); assert.deepEqual(r.unverified, []);
  assert.deepEqual(r.records.map((x) => x.runId), [CHILD1, CHILD2]);   // createdAt 升序（queued_at ASC）
  const listCall = calls.find((c) => /parent_session_id = \$1/.test(c.sql));
  assert.deepEqual(listCall.params, [PSESS], 'list 只按父会话作用域取子');
  const empty = await ctrl(fakePool({ listRows: [] }).pool, { action: 'list' });
  assert.deepEqual(empty.records, []);
});
test('list：每子会话多行按 child_session_id 去重、保留最后一条', async () => {
  const { pool } = fakePool({ listRows: [childRow({ status: 'running', started_at: new Date(1) }), childRow({ status: 'finished', ended_at: new Date(9) })] });
  const r = await ctrl(pool, { action: 'list' });
  assert.equal(r.records.length, 1);
  assert.equal(r.records[0].endedAt, 9, '去重保留后到的（较新）run');
});

test('status：单查 SQL 带 [childSessionId, parentSessionId]；返回 record；无行 ⇒ not_found 带原 runId', async () => {
  const { pool, calls } = fakePool();
  const r = await ctrl(pool, { action: 'status', childRunId: CHILD1 });
  assert.equal(r.ok, true);
  assert.equal(r.record.runId, CHILD1); assert.equal(r.record.state, 'completed');
  const call = calls.find((c) => /s.parent_session_id = \$2/.test(c.sql));
  assert.deepEqual(call.params, [C1, PSESS], '按子会话 id + 父会话作用域查');
  const nf = await ctrl(fakePool({ singleRows: [] }).pool, { action: 'status', childRunId: CHILD1 });
  assert.deepEqual(nf, { ok: false, reason: 'not_found', runId: CHILD1 });
});
test('跨父会话隔离：子属于别的 parent_session_id ⇒ 单查无行 ⇒ not_found（不泄露存在性）', async () => {
  // fake pool 的 singleRows=[] 模拟「子会话存在但 parent_session_id 不匹配 ⇒ WHERE s.id=$1 AND s.parent_session_id=$2 落空」。
  const { pool } = fakePool({ singleRows: [] });
  const r = await ctrl(pool, { action: 'result', childRunId: CHILD1 });
  assert.equal(r.reason, 'not_found');
});

test('result：活跃 ⇒ still_running 带 state；终态 ⇒ {ok:true,runId,state,endedAt,termination,[text/truncated/error]}，无 verification/budgetSource 键', async () => {
  const run = await ctrl(fakePool({ singleRows: [childRow({ status: 'running', ended_at: null, termination: null })] }).pool, { action: 'result', childRunId: CHILD1 });
  assert.deepEqual(run, { ok: false, reason: 'still_running', runId: CHILD1, state: 'running' });
  const done = await ctrl(fakePool().pool, { action: 'result', childRunId: CHILD1 });
  assert.equal(done.ok, true); assert.equal(done.runId, CHILD1); assert.equal(done.state, 'completed');
  assert.equal(done.endedAt, 2000); assert.equal(done.termination, 'end_turn');
  assert.equal(done.text, 'final answer');
  assert.ok(!('verification' in done) && !('budgetSource' in done), 'DB 无对应列 ⇒ 不写键');
  assert.ok(!('truncated' in done), '短正文不写 truncated');
  // 超长终稿 ⇒ truncated:true
  const long = await ctrl(fakePool().pool, { action: 'result', childRunId: CHILD1, fetchResultText: async () => ({ text: 'x'.repeat(4001) }) });
  assert.equal(long.text.length, 4000); assert.equal(long.truncated, true);
  // 有 error ⇒ 带 error 键
  const failed = await ctrl(fakePool({ singleRows: [childRow({ status: 'failed', termination: { reason: 'failed' }, error: { message: 'boom' } })] }).pool, { action: 'result', childRunId: CHILD1 });
  assert.equal(failed.error, 'boom'); assert.equal(failed.state, 'failed'); assert.equal(failed.termination, 'failed');
  // termination 为空 ⇒ 不写 termination 键（「不给的字段不写」）
  const noTerm = await ctrl(fakePool({ singleRows: [childRow({ status: 'failed', termination: null })] }).pool, { action: 'result', childRunId: CHILD1 });
  assert.ok(!('termination' in noTerm), '无 termination 不写键');
  // result 取终稿失败不吞（终稿就是答案）：冒成错误
  await assert.rejects(
    ctrl(fakePool().pool, { action: 'result', childRunId: CHILD1, fetchResultText: async () => { throw new Error('db down'); } }),
    /db down/,
  );
  // list/status 取终稿失败仍吞掉（降级为缺字段，不让整个动作挂掉）
  const st = await ctrl(fakePool().pool, { action: 'status', childRunId: CHILD1, fetchResultText: async () => { throw new Error('db down'); } });
  assert.equal(st.ok, true); assert.ok(!('resultText' in st.record));
});

test('tail：投影出 rows、limit 缺省 8 / 上限 20 / 非有限夹 8；无账本 ⇒ no_transcript', async () => {
  const ledger = Array.from({ length: 30 }, (_, i) => ({ round: i + 1, record: { round: i + 1, kind: 'message', dedupKey: `d${i}`, messages: [{ role: 'assistant', content: [{ type: 'text', text: `line${i}` }] }] } }));
  const def = await ctrl(fakePool({ ledger }).pool, { action: 'tail', childRunId: CHILD1 });
  assert.equal(def.ok, true);
  assert.equal(def.rows.length, 8, '缺省 8 行');
  assert.equal(def.truncated, true);
  const big = await ctrl(fakePool({ ledger }).pool, { action: 'tail', childRunId: CHILD1, limit: 999 });
  assert.equal(big.rows.length, 20, '上限夹到 20');
  const bad = await ctrl(fakePool({ ledger }).pool, { action: 'tail', childRunId: CHILD1, limit: 'oops' });
  assert.equal(bad.rows.length, 8, '非有限 limit 夹到缺省 8');
  const zero = await ctrl(fakePool({ ledger }).pool, { action: 'tail', childRunId: CHILD1, limit: 0 });
  assert.equal(zero.rows.length, 8, 'limit=0 回缺省 8（与上游 clampLimit 同口径）');
  const neg = await ctrl(fakePool({ ledger }).pool, { action: 'tail', childRunId: CHILD1, limit: -3 });
  assert.equal(neg.rows.length, 8, '负数 limit 回缺省 8');
  const nt = await ctrl(fakePool({ ledger: [] }).pool, { action: 'tail', childRunId: CHILD1 });
  assert.equal(nt.reason, 'no_transcript'); assert.equal(nt.runId, CHILD1); assert.equal(nt.state, 'completed');
  assert.ok(!('transcriptPath' in nt), '不给假 transcriptPath');
  const { pool: lpool, calls: lcalls } = fakePool({ ledger });
  await ctrl(lpool, { action: 'tail', childRunId: CHILD1 });
  assert.deepEqual(lcalls.find((c) => /transcript_key = \$1/.test(c.sql)).params, [C1], '按子会话 id 读账本');
});

test('tail：折叠先于切尾——载体与 :msg: 行同正文不重复出两遍（去掉 foldLedgerRecords 必红）', async () => {
  // 载体已带正文，且同轮有同正文的消息行（seq 齐全 ⇒ isFoldableMessageRow 判真，foldLedgerRecords 真跑）。
  const ledger = [
    { round: 1, record: { round: 1, dedupKey: 'k:engine:round:1', roundKey: 'k:round:1', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'ONCE' }] }] } },
    { round: 1, record: { round: 1, seq: 0, dedupKey: 'k:msg:1:0', kind: 'message', messages: [{ role: 'assistant', content: [{ type: 'text', text: 'ONCE' }] }] } },
  ];
  const r = await ctrl(fakePool({ ledger }).pool, { action: 'tail', childRunId: CHILD1, limit: 8 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.rows.map((x) => x.text), ['ONCE'], '折叠后恰一行（未折会出两行）');
  assert.equal(r.truncated, false);
});

test('tail：账本读取带窗口上限（SQL LIMIT 窗口+1 且倒序取最新）——无窗口守卫必红', async () => {
  const { TAIL_LEDGER_WINDOW } = await import('../src/subagent-control.js');
  const ledger = Array.from({ length: TAIL_LEDGER_WINDOW + 1 }, (_, i) => ({
    round: i + 1,
    record: { round: i + 1, dedupKey: `k:engine:round:${i + 1}`, messages: [{ role: 'assistant', content: [{ type: 'text', text: `m${i}` }] }] },
  }));
  const { pool, calls } = fakePool({ ledger });
  const r = await ctrl(pool, { action: 'tail', childRunId: CHILD1, limit: 20 });
  assert.equal(r.ok, true);
  assert.equal(r.truncated, true, '超 limit/命中窗口都算截断');
  assert.deepEqual(r.rows.map((x) => x.text), Array.from({ length: 20 }, (_, i) => `m${TAIL_LEDGER_WINDOW - 19 + i}`), '保留最新 20 行');
  const tailSql = calls.find((c) => /transcript_key = \$1/.test(c.sql)).sql.replace(/\s+/g, ' ');
  assert.ok(tailSql.includes(`LIMIT ${TAIL_LEDGER_WINDOW + 1}`), 'SQL 必须带窗口 LIMIT（窗口+1 用于判 hasMore）');
  assert.ok(/ORDER BY round DESC, append_seq DESC LIMIT/.test(tailSql), '子查询倒序取最新行（不是全量正序读）');
});

test('对拍：同一批真形状记录喂上游 tailChildTranscript 与 projectTailRows，rows 逐字段一致', async () => {
  const os = await import('node:os');
  const { tailChildTranscript } = await import('../../node_modules/erix-agent/src/tools/delegation/tail.js');
  const records = [
    { round: 1, dedupKey: 'k:engine:round:1', roundKey: 'k:round:1', messages: [
      { role: 'user', content: [{ type: 'text', text: '查一下' }] },
    ] },
    { round: 2, dedupKey: 'k:engine:round:2', roundKey: 'k:round:2', messages: [
      { role: 'assistant', content: [
        { type: 'text', text: '先读文件' },
        { type: 'tool_use', id: 'tu1', name: 'readFile', input: { path: 'total.txt' } },
      ] },
    ] },
    { round: 3, dedupKey: 'k:engine:round:3', roundKey: 'k:round:3', messages: [
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: '1: 24' }] },
      { role: 'assistant', content: [{ type: 'text', text: '结果是 24' }] },
    ] },
  ];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't11a-tail-'));
  try {
    const file = path.join(dir, 't.jsonl');
    fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const up = await tailChildTranscript({ transcriptPath: file, limit: 8, textLimit: 300 });
    assert.equal(up.ok, true);
    const ours = projectTailRows(records, { limit: 8, textLimit: 300 });
    assert.equal(ours.truncated, up.truncated);
    assert.deepEqual(ours.rows, up.rows, '与上游 tail.js 投影逐字段一致');
    // 反向自证：旧错误实现（读 block.args / 吞正文）不可能与此一致
    assert.ok(ours.rows.some((r) => r.kind === 'tool_use' && r.tool === 'readFile' && r.argsDigest.includes('total.txt')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cancel：仅活跃子 ⇒ UPDATE 带 [childRunId] 且返回 aborted；已终态 ⇒ not_running；UPDATE 0 行 ⇒ not_running', async () => {
  const active = await ctrl(fakePool({ singleRows: [childRow({ status: 'running', started_at: new Date(1) })] }).pool, { action: 'cancel', childRunId: CHILD1 });
  assert.deepEqual(active, { ok: true, runId: CHILD1, aborted: true });
  // UPDATE SQL 形状 + 参数
  const { pool: upool, calls: ucalls } = fakePool({ singleRows: [childRow({ status: 'running', started_at: new Date(1) })] });
  await ctrl(upool, { action: 'cancel', childRunId: CHILD1 });
  const upd = ucalls.find((c) => /SET status = 'cancelling'/.test(c.sql));
  assert.ok(/cancel_requested_at = COALESCE\(cancel_requested_at, now\(\)\)/.test(upd.sql.replace(/\s+/g, ' ')), 'cancel 只置 cancelling + requested_at');
  assert.ok(/status IN \('queued', 'running', 'cancelling'\)/.test(upd.sql.replace(/\s+/g, ' ')), 'UPDATE 带活跃态守卫');
  assert.ok(!/SET status = 'finished'/.test(upd.sql), '绝不直接写 finished');
  assert.deepEqual(upd.params, [R1], 'UPDATE 用子 run 的真实 runs.id');
  const terminal = await ctrl(fakePool({ singleRows: [childRow({ status: 'finished' })] }).pool, { action: 'cancel', childRunId: CHILD1 });
  assert.deepEqual(terminal, { ok: false, reason: 'not_running', runId: CHILD1 });
  const raced = await ctrl(fakePool({ singleRows: [childRow({ status: 'running', started_at: new Date(1) })], cancelHits: false }).pool, { action: 'cancel', childRunId: CHILD1 });
  assert.deepEqual(raced, { ok: false, reason: 'not_running', runId: CHILD1 });
});

test('childRunId 形状非法 ⇒ invalid_input（对齐上游 requireChildRunId，不抛异常）', async () => {
  const r = await ctrl(fakePool().pool, { action: 'status', childRunId: 'garbage' });
  assert.equal(r.ok, false); assert.equal(r.reason, 'invalid_input'); assert.ok(typeof r.detail === 'string');
});
test('未知 action ⇒ unknown_action（run 也不经控制面）', async () => {
  const r = await ctrl(fakePool().pool, { action: 'run' });
  assert.deepEqual(r, { ok: false, reason: 'unknown_action', action: 'run' });
});

// ── 鉴权 / 作用域失败（throw InternalError，由 http 翻错误信封）─────────────────
test('父认领校验：claim token 不符 ⇒ 409 lease_lost；父 run 不存在/租约过期同样 409', async () => {
  await assert.rejects(ctrl(fakePool().pool, { action: 'list', claimToken: 'WRONG' }),
    (e) => e instanceof InternalError && e.status === 409 && e.code === 'lease_lost');
  await assert.rejects(ctrl(fakePool({ gate: null }).pool, { action: 'list' }),
    (e) => e.code === 'lease_lost');
});
test('父归属：容器不符 ⇒ 409 parent_container_mismatch；用户不符 ⇒ 403 run_ownership_mismatch', async () => {
  await assert.rejects(ctrl(fakePool({ gate: { session_id: PSESS, user_id: 'user-1', owner_container_id: 'other', claim_token: TOKEN } }).pool, { action: 'list' }),
    (e) => e.status === 409 && e.code === 'parent_container_mismatch');
  await assert.rejects(ctrl(fakePool({ gate: { session_id: PSESS, user_id: 'someone-else', owner_container_id: 'cont-1', claim_token: TOKEN } }).pool, { action: 'list' }),
    (e) => e.status === 403 && e.code === 'run_ownership_mismatch');
});
test('parent_run_id 非 uuid ⇒ 400 validation_failed（且不发任何 DB 查询）', async () => {
  const { pool, calls } = fakePool();
  await assert.rejects(controlSubagent(pool, { user, container, parentRunId: 'not-uuid', claimToken: TOKEN, action: 'list' }),
    (e) => e instanceof InternalError && e.status === 400 && e.code === 'validation_failed');
  assert.equal(calls.length, 0, '形状闸在查库之前');
});

// ── ③ SQL 列名存在性闸（解析 schema.sql + migrations）───────────────────────────
const REPO = ROOT;
const MIG_DIR = path.join(REPO, 'deploy', 'migrations');
const WATCHED = new Set(['runs', 'chat_sessions', 'run_queue', 'transcript_rounds']);

function buildColumnMap() {
  const map = new Map();
  const add = (t, c) => { if (!map.has(t)) map.set(t, new Set()); map.get(t).add(c); };
  const schema = read('docs/data/schema.sql');
  for (const m of schema.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(\w+)\s*\(([\s\S]*?)\n\);/g)) {
    const t = m[1];
    if (!WATCHED.has(t)) continue;
    for (const line of m[2].split('\n')) {
      const col = /^\s*([a-z_][a-z0-9_]*)\s+/.exec(line);
      if (col && !/^\s*(PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT|EXCLUDE)\b/i.test(line)) add(t, col[1]);
    }
  }
  for (const f of fs.readdirSync(MIG_DIR).filter((x) => x.endsWith('.sql')).sort()) {
    const src = fs.readFileSync(path.join(MIG_DIR, f), 'utf8');
    for (const m of src.matchAll(/ALTER TABLE (?:IF EXISTS )?(\w+)\s+ADD COLUMN (?:IF NOT EXISTS )?([a-z_][a-z0-9_]*)/gi)) {
      if (WATCHED.has(m[1])) add(m[1], m[2]);
    }
  }
  return map;
}

test('前置：被监视表与关键列都登记了（否则列闸是空转）', () => {
  const COLUMNS = buildColumnMap();
  for (const t of WATCHED) assert.ok(COLUMNS.get(t)?.size > 0, `${t} 列集合为空`);
  assert.ok(COLUMNS.get('runs').has('model'), 'runs.model（迁移 0057）');
  assert.ok(COLUMNS.get('runs').has('termination') && COLUMNS.get('runs').has('queued_at') && COLUMNS.get('runs').has('ended_at'));
  assert.ok(COLUMNS.get('runs').has('cancel_requested_at'));
  assert.ok(COLUMNS.get('chat_sessions').has('parent_session_id') && COLUMNS.get('chat_sessions').has('parent_run_id') && COLUMNS.get('chat_sessions').has('kind') && COLUMNS.get('chat_sessions').has('cwd'));
  assert.ok(COLUMNS.get('run_queue').has('owner_container_id') && COLUMNS.get('run_queue').has('lease_until') && COLUMNS.get('run_queue').has('claim_token'));
  assert.ok(COLUMNS.get('transcript_rounds').has('transcript_key') && COLUMNS.get('transcript_rounds').has('append_seq') && COLUMNS.get('transcript_rounds').has('record'));
});

// 只取模块里赋给 `*_SQL` / `*_COLUMNS` 常量的模板字符串（避免把 JS 代码里的 `s.length`/`r.text` 当列名误报）。
function sqlOnly(src) {
  const parts = [];
  for (const m of src.matchAll(/const\s+\w*(?:SQL|COLUMNS)\w*\s*=\s*`([\s\S]*?)`/g)) parts.push(m[1]);
  return parts.join('\n');
}

test('subagent-control.js 里每一个 别名.列 都指向库里真存在的列', () => {
  const COLUMNS = buildColumnMap();
  // 别名 → 表（只覆盖本模块 SQL 用到的三张联表）；未登记的别名跳过。
  const aliasTable = { r: 'runs', s: 'chat_sessions', q: 'run_queue' };
  const src = sqlOnly(read('portal/src/subagent-control.js'));
  const bad = [];
  for (const m of src.matchAll(/\b([a-z])\.([a-z_][a-z0-9_]*)/g)) {
    const [, alias, col] = m;
    const table = aliasTable[alias];
    if (!table) continue;
    if (!COLUMNS.get(table)?.has(col)) bad.push(`${alias}.${col} → ${table}.${col} 不存在`);
  }
  assert.ok(src.includes('transcript_key'), 'sqlOnly 必须抓到 SQL 常量（否则本闸是空转）');
  assert.deepEqual(bad, [], bad.join('\n'));
});

test('反向自证：把某列拼错（transcript_key→transcript_keyX）时这条列闸必须报', () => {
  const COLUMNS = buildColumnMap();
  const src = sqlOnly(read('portal/src/subagent-control.js')).replace('WHERE transcript_key = $1', 'WHERE s.transcript_keyX = $1');
  const aliasTable = { r: 'runs', s: 'chat_sessions', q: 'run_queue' };
  let hit = false;
  for (const m of src.matchAll(/\b([a-z])\.([a-z_][a-z0-9_]*)/g)) {
    const [, alias, col] = m;
    const table = aliasTable[alias];
    if (table && !COLUMNS.get(table)?.has(col)) hit = true;
  }
  assert.ok(hit, '拼错的列必须被列闸抓到');
});
