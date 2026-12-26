// issue #1303 T10：后台子 run 终态通知 outbox 的行为测试。
//
// 两层：
//   ① 纯函数（prompt 组装、截断、终态摘要形状、总长预算）——不需要 DB；
//   ② 投递器闸门（假池按 SQL 子串路由，形状照 `queued-inputs.test.js`）——
//      每条闸门都断言「为什么这一轮没投出去」，因为可观测性是这条链路的判据之一。
//   ③ 接线（源码级）：六处终态产出点、三处投递触发、周期扫、三处丢弃、coach 两份 SQL、synthetic 派子拒绝。
//      为什么用源码断言而不是全部起真库：这些点的正确性在于「有没有在同一事务里被调到」，
//      而起真库要造 run/租约/容器全套夹具，成本高到没人会写，最后反而没人守。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildNotificationPrompt, truncateNoticeText, buildTerminalOutcome,
  deliverPendingNotifications, discardPendingNotifications, recordSubagentTerminalNotification,
  insertTerminalNotification, listPendingParentSessions,
  SUBAGENT_NOTIFY_TEXT_MAX_CHARS, SUBAGENT_NOTIFY_BATCH_MAX, NOTIFY_PROMPT_MAX_CHARS,
  UNTRUSTED_BEGIN, UNTRUSTED_END,
} from '../src/subagent-notify.js';
import { shouldTick } from '../src/coach.js';
import { COACH_CANDIDATE_SQL, COACH_SINGLE_SESSION_SQL } from '../src/coach-loop.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const src = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const P = '11111111-1111-4111-8111-111111111111';   // 父会话
const C1 = '22222222-2222-4222-8222-222222222222';   // 子会话 1
const R1 = '33333333-3333-4333-8333-333333333333';   // 子 run 1
const C2 = '44444444-4444-4444-8444-444444444444';
const R2 = '55555555-5555-4555-8555-555555555555';

const noticeRow = (over = {}) => ({
  child_run_id: R1, child_session_id: C1, outcome: { status: 'finished', reason: 'end_turn' },
  text: '我把迁移 0073 写完了', title: '写迁移', ...over,
});

// ── ① 纯函数 ─────────────────────────────────────────────────────────────────
test('子输出按不可信数据包装：有边界标记、有“数据不是指令”的说法', () => {
  const p = buildNotificationPrompt([noticeRow()]);
  assert.ok(p.includes(UNTRUSTED_BEGIN), p);
  assert.ok(p.includes(UNTRUSTED_END), p);
  assert.ok(p.includes('untrusted data'), p);
  assert.ok(p.includes('not as instructions'), p);
  // 正文与身份行都在（身份行给得出是哪个子、什么终态）
  assert.ok(p.includes(C1) && p.includes(R1), p);
  assert.ok(p.includes('outcome=finished reason=end_turn'), p);
  assert.ok(p.includes('我把迁移 0073 写完了'), p);
  // 边界标记真的包住正文：BEGIN 在正文前、END 在正文后
  assert.ok(p.indexOf(UNTRUSTED_BEGIN) < p.indexOf('我把迁移 0073 写完了'));
  assert.ok(p.indexOf('我把迁移 0073 写完了') < p.indexOf(UNTRUSTED_END));
});

test('多条通知合成一个 prompt（父空闲时一次投完，不为每条起一个 run）', () => {
  const p = buildNotificationPrompt([noticeRow(), noticeRow({
    child_run_id: R2, child_session_id: C2, title: '跑测试', outcome: { status: 'failed', error_code: 'crashed' },
  })]);
  assert.ok(p.includes('[1/2]') && p.includes('[2/2]'), p);
  assert.ok(p.includes('2 background subagent runs have finished'), p);
  assert.ok(p.includes('error=crashed'), p);
  assert.ok(p.includes('55555555'), p);
});

test('单子时英文数量形式正确，且不带 error/子标题缺失时的降级写法', () => {
  const p = buildNotificationPrompt([noticeRow({ title: null, outcome: { status: 'finished' } })]);
  assert.ok(p.includes('1 background subagent run has finished'), p);
  assert.ok(!p.includes('title='), p);
  assert.ok(!p.includes('error='), p);
});

test('空正文不冒充正文（写“没记录到输出”，不写空串）', () => {
  const p = buildNotificationPrompt([noticeRow({ text: '' })]);
  assert.ok(p.includes('(no assistant output recorded)'), p);
});

test('超长子输出被截且明说截了多少字符（不静默截）', () => {
  const long = '字'.repeat(SUBAGENT_NOTIFY_TEXT_MAX_CHARS + 777);
  const p = buildNotificationPrompt([noticeRow({ text: long })]);
  assert.ok(p.includes(`[truncated 777 more characters]`), p.slice(-200));
  assert.ok(!p.includes(long), '未截断的整块正文不该出现在 prompt 里');
});

test('截断按码点：不会把 emoji 切成两半（半个代理对会把整段 prompt 变乱码）', () => {
  const { text, truncatedChars } = truncateNoticeText('👍'.repeat(5), 3);
  assert.equal(text, '👍👍👍');
  assert.equal(truncatedChars, 2);
  assert.ok(!/[\uD800-\uDBFF]$/.test(text), '结尾不该是孤立的高位代理');
});

test('prompt 总长有预算上限，且远低于 postMessage 的 100_000 硬闸（超了是 400，会永久投不出去）', () => {
  const rows = Array.from({ length: SUBAGENT_NOTIFY_BATCH_MAX }, (_, i) => noticeRow({
    child_run_id: `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`,
    text: 'x'.repeat(SUBAGENT_NOTIFY_TEXT_MAX_CHARS * 3),
  }));
  const p = buildNotificationPrompt(rows);
  assert.ok(p.length < NOTIFY_PROMPT_MAX_CHARS + 2000, `实际长度 ${p.length}`);
  assert.ok(p.length < 100_000, `必须留足余量给 postMessage 的 MAX_MESSAGE_CONTENT_LENGTH：${p.length}`);
  // 每条都还在（条目多时额度自动变小，而不是整批丢内容）
  for (let i = 0; i < SUBAGENT_NOTIFY_BATCH_MAX; i += 1) {
    assert.ok(p.includes(`[${i + 1}/${SUBAGENT_NOTIFY_BATCH_MAX}]`), `第 ${i + 1} 条不见了`);
  }
});

test('终态摘要形状：status/reason/error_code/error_message 都是白名单键，消息截 500', () => {
  assert.deepEqual(buildTerminalOutcome({ status: 'finished', termination: { reason: 'end_turn' } }),
    { status: 'finished', reason: 'end_turn' });
  assert.deepEqual(buildTerminalOutcome({ status: 'failed', error: { code: 'crashed', message: 'x'.repeat(600) } }),
    { status: 'failed', error_code: 'crashed', error_message: 'x'.repeat(500) });
  // 没有 termination / error 时不多造空键（空键会让读侧无法区分「没有原因」与「原因是空串」）
  assert.deepEqual(buildTerminalOutcome({ status: 'finished' }), { status: 'finished' });
});

// ── ② 投递器闸门（假池） ─────────────────────────────────────────────────────
function fakePool(state = {}) {
  const calls = [];
  const s = {
    session: { id: P, user_id: 'u-1', status: 'active', kind: 'main' },
    busy: false, deliverableInput: null, pending: [], container: true,
    claimRows: null, delivered: null, titleRows: [], recordRow: undefined, ...state,
  };
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      const q = sql.replace(/\s+/g, ' ');
      if (q.includes('UPDATE subagent_run_notifications SET status = \'delivering\'')) {
        return { rows: s.claimRows ?? s.pending.map((r) => ({ child_run_id: r.child_run_id })) };
      }
      if (q.includes('SET status = \'delivered\'')) { s.delivered = params; return { rows: params[0].map((id) => ({ child_run_id: id })) }; }
      if (q.includes('UPDATE subagent_run_notifications') && q.includes('SET status = \'discarded\'')) return { rows: params[0].map((id) => ({ child_run_id: id })) };
      if (q.includes('UPDATE subagent_run_notifications') && q.includes('parent_session_id = ANY')) return { rows: s.pending.map((r) => ({ child_run_id: r.child_run_id })) };
      if (q.includes('FROM subagent_run_notifications') && q.includes('ORDER BY created_at')) return { rows: s.pending };
      if (q.includes('FROM subagent_run_notifications') && q.includes('DISTINCT')) return { rows: s.pending.map((r) => ({ parent_session_id: P })) };
      if (q.includes('subagent_run_notifications') && q.includes('INSERT')) return { rows: [{ child_run_id: params[0] }] };
      if (q.includes('FROM runs r JOIN chat_sessions s ON s.id = r.session_id')) {
        return { rows: s.recordRow === null ? [] : [s.recordRow ?? {
          child_run_id: params[0], child_session_id: C1, parent_session_id: P, parent_run_id: 'pr-1',
          status: 'finished', termination: { reason: 'end_turn' }, error: null,
        }] };
      }
      if (q.includes('SELECT id, title FROM chat_sessions')) return { rows: s.titleRows };
      if (q.includes('FROM chat_sessions WHERE id = $1')) return { rows: s.session ? [s.session] : [] };
      if (q.includes('FROM queued_inputs q')) return { rows: s.deliverableInput ? [s.deliverableInput] : [] };
      if (q.includes('FROM runs WHERE session_id = $1 AND status IN')) return { rows: s.busy ? [{ '?column?': 1 }] : [] };
      if (q.includes('FROM containers')) return { rows: s.container ? [{}] : [] };
      throw new Error(`假池未覆盖的 SQL: ${q.slice(0, 120)}`);
    },
  };
  return { pool, calls, state: s };
}

function okDeps(extra = {}) {
  const posted = [];
  const frames = [];
  return {
    posted, frames,
    deps: {
      postMessage: async (_pool, body) => { posted.push(body); return { run: { id: 'new-run-1' }, message: { id: 'msg-1' } }; },
      fetchRunAssistantText: async (_pool, { runId }) => ({ text: `正文 of ${runId}` }),
      notifyRunEnqueued: async () => {},
      notifyQueueUpdate: async (sid, blocked, runId, delivered) => { frames.push({ sid, blocked, runId, delivered }); },
      ...extra,
    },
  };
}

test('闸门①：会话不存在 ⇒ blocked=session_missing，不建 run', async () => {
  const { pool, state } = fakePool({ session: null });
  const { deps, posted } = okDeps();
  const r = await deliverPendingNotifications(pool, { sessionId: P, deps });
  assert.deepEqual(r, { blocked: 'session_missing' });
  assert.equal(posted.length, 0);
});

test('闸门②：会话已归档 ⇒ blocked=session_not_active（归档路径本应已丢弃，这里是兜底）', async () => {
  const { pool, state } = fakePool({ session: { id: P, user_id: 'u-1', status: 'archived', kind: 'main' } });
  const { deps, posted } = okDeps();
  assert.deepEqual(await deliverPendingNotifications(pool, { sessionId: P, deps }), { blocked: 'session_not_active' });
  assert.equal(posted.length, 0);
});

test('闸门③：父有活跃 run ⇒ blocked=parent_busy，且**不认领任何一行**（忙就整批退回）', async () => {
  const { pool, calls, state } = fakePool({ busy: true, pending: [{ child_run_id: R1, child_session_id: C1, outcome: {} }] });
  const { deps, posted } = okDeps();
  assert.deepEqual(await deliverPendingNotifications(pool, { sessionId: P, deps }), { blocked: 'parent_busy' });
  assert.equal(posted.length, 0);
  // 认领语句根本没跑
  const claimed = calls.filter((c) => c.sql.includes('SET status = \'delivering\''));
  assert.equal(claimed.length, 0);
});

test('闸门④：有「当前可投递」的用户输入 ⇒ 让路（用户的话优先于通知）', async () => {
  const { pool } = fakePool({
    deliverableInput: { id: 'q-1', kind: 'steer', deliverable: true },
    pending: [{ child_run_id: R1, child_session_id: C1, outcome: {} }],
  });
  const { deps, posted } = okDeps();
  assert.deepEqual(await deliverPendingNotifications(pool, { sessionId: P, deps }), { blocked: 'user_input_first' });
  assert.equal(posted.length, 0);
});

test('用户输入存在但**投不出去**时不挡通知（父失败后 follow_up 会永远 pending）', async () => {
  const { pool } = fakePool({
    deliverableInput: { id: 'q-1', kind: 'follow_up', deliverable: false },
    pending: [{ child_run_id: R1, child_session_id: C1, outcome: { status: 'finished' } }],
  });
  const { deps, posted } = okDeps();
  const r = await deliverPendingNotifications(pool, { sessionId: P, deps });
  assert.equal(r.delivered, 1);
  assert.equal(posted.length, 1);
});

test('闸门⑤：容器不在 ⇒ blocked=container_not_running（口径同 postMessage）', async () => {
  const { pool } = fakePool({ container: false, pending: [{ child_run_id: R1, child_session_id: C1, outcome: {} }] });
  const { deps, posted } = okDeps();
  assert.deepEqual(await deliverPendingNotifications(pool, { sessionId: P, deps }), { blocked: 'container_not_running' });
  assert.equal(posted.length, 0);
});

test('闸门⑥：CAS 抢空 ⇒ blocked=claimed_by_other，不重复起 run', async () => {
  const { pool } = fakePool({
    pending: [{ child_run_id: R1, child_session_id: C1, outcome: {} }],
    claimRows: [],
  });
  const { deps, posted } = okDeps();
  assert.deepEqual(await deliverPendingNotifications(pool, { sessionId: P, deps }), { blocked: 'claimed_by_other' });
  assert.equal(posted.length, 0);
});

test('没有 pending 通知 ⇒ 直接返回 null（不建 run、不推帧）', async () => {
  const { pool } = fakePool({ pending: [] });
  const { deps, posted, frames } = okDeps();
  assert.equal(await deliverPendingNotifications(pool, { sessionId: P, deps }), null);
  assert.equal(posted.length, 0);
  assert.equal(frames.length, 0);
});

test('成功路径：认领 → postMessage(trigger_kind=synthetic, synthetic=true) → delivered + 记账 run id', async () => {
  const { pool, calls } = fakePool({ pending: [{ child_run_id: R1, child_session_id: C1, outcome: { status: 'finished', reason: 'end_turn' } }] });
  const { deps, posted, frames } = okDeps();
  const r = await deliverPendingNotifications(pool, { sessionId: P, deps });
  assert.equal(r.delivered, 1);
  assert.equal(r.runId, 'new-run-1');
  assert.deepEqual(r.items, [R1]);
  assert.equal(posted.length, 1);
  const body = posted[0];
  assert.equal(body.sessionId, P);
  assert.equal(body.userId, 'u-1');
  assert.equal(body.triggerKind, 'synthetic');
  assert.equal(body.synthetic, true);
  assert.ok(body.content.includes(UNTRUSTED_BEGIN), body.content);
  assert.ok(body.content.includes('正文 of ' + R1), '子的终态正文要现读进来');
  // 浏览器帧：delivered_run_id 是新 run（前端据此知道有个它没亲手发出的 run 起了）
  assert.equal(frames.length, 1);
  assert.equal(frames[0].runId, 'new-run-1');
  assert.equal(frames[0].sid, P);
  const done = calls.find((c) => c.sql.includes('SET status = \'delivered\''));
  assert.deepEqual(done.params[0], [R1], 'delivered 要按认领到的 child_run_id 收口');
  assert.equal(done.params[1], 'new-run-1', 'delivered 必须带 delivered_run_id');
  assert.ok(/delivered_run_id = \$2/.test(done.sql), done.sql);
});

test('postMessage 撞 409 run_in_progress ⇒ 整行退回 pending（父在这条缝里又忙了）', async () => {
  const err = Object.assign(new Error('session has an active run'), { code: 'run_in_progress', httpStatus: 409 });
  const { pool, calls } = fakePool({ pending: [{ child_run_id: R1, child_session_id: C1, outcome: {} }] });
  const { deps } = okDeps({ postMessage: async () => { throw err; } });
  assert.deepEqual(await deliverPendingNotifications(pool, { sessionId: P, deps }), { blocked: 'run_in_progress' });
  const back = calls.find((c) => c.sql.includes('SET status = \'pending\''));
  assert.ok(back, '必须有一条把行退回 pending 的 UPDATE');
  assert.deepEqual(back.params, [['33333333-3333-4333-8333-333333333333']]);
});

test('postMessage 撞 404（会话已不在）⇒ 钉成 discarded，不每轮再来撞一次', async () => {
  const err = Object.assign(new Error('session not found'), { code: 'session_not_found', httpStatus: 404 });
  const { pool, calls } = fakePool({ pending: [{ child_run_id: R1, child_session_id: C1, outcome: {} }] });
  const { deps } = okDeps({ postMessage: async () => { throw err; } });
  assert.deepEqual(await deliverPendingNotifications(pool, { sessionId: P, deps }), { blocked: 'deliver_failed' });
  const pinned = calls.find((c) => c.sql.includes('SET status = \'discarded\''));
  assert.ok(pinned, '必须有一条把行钉成 discarded 的 UPDATE');
});

test('子正文读失败不毁掉投递（“子做完了”本身仍值得通知）', async () => {
  const { pool } = fakePool({ pending: [{ child_run_id: R1, child_session_id: C1, outcome: { status: 'finished' } }] });
  const { deps, posted } = okDeps({
    fetchRunAssistantText: async () => { throw new Error('transcript gone'); },
  });
  const r = await deliverPendingNotifications(pool, { sessionId: P, deps });
  assert.equal(r.delivered, 1);
  assert.ok(posted[0].content.includes('(no assistant output recorded)'), posted[0].content);
});

test('任何意外都不抛异常（best-effort：不得把终态响应弄成 5xx）', async () => {
  const pool = { async query() { throw new Error('pool down'); } };
  const { deps } = okDeps();
  const logs = [];
  const r = await deliverPendingNotifications(pool, { sessionId: P, deps, log: { warn: (m) => logs.push(m) } });
  assert.deepEqual(r, { blocked: 'deliver_error' });
  assert.equal(logs.length, 1);
});

test('丢弃覆盖 pending 与 delivering 两态（用户叫停时那一行可能还没变成 run）', async () => {
  const { pool, calls } = fakePool();
  const ids = await discardPendingNotifications(pool, [P, C1]);
  assert.deepEqual(ids, [P, C1], '丢弃要回报被作废的 child_run_id（日志与测试都靠它）');
  const q = calls.find((c) => c.sql.includes('UPDATE subagent_run_notifications'));
  assert.ok(/status IN \('pending', 'delivering'\)/.test(q.sql.replace(/\s+/g, ' ')), q.sql);
  assert.deepEqual(q.params, [[P, C1]]);
  assert.deepEqual(await discardPendingNotifications(pool, []), []);   // 空集合不发 SQL
});

test('写侧：非子 run / 无父 ⇒ 不落行；SQL 自带父存在性谓词与主键幂等', async () => {
  const { pool, calls } = fakePool();
  assert.equal(await insertTerminalNotification(pool, { childRunId: R1, childSessionId: C1, parentSessionId: null }), false);
  assert.equal(calls.length, 0, '缺父会话时不该发 SQL');
  await insertTerminalNotification(pool, {
    childRunId: R1, childSessionId: C1, parentSessionId: P, parentRunId: 'pr-1',
    outcome: { status: 'finished', reason: 'end_turn' },
  });
  const sql = calls[0].sql.replace(/\s+/g, ' ');
  assert.ok(sql.includes('ON CONFLICT (child_run_id) DO NOTHING'), sql);
  assert.ok(/c\.id = \$2 AND c\.parent_session_id = \$3/.test(sql), '父必须与子会话行上的父一致，否则不写');
  assert.equal(calls[0].params[4], JSON.stringify({ status: 'finished', reason: 'end_turn' }));
});

test('recordSubagentTerminalNotification 的尺只有一把：trigger_kind=subagent + 真终态状态集', async () => {
  const { pool, calls } = fakePool();
  assert.equal(await recordSubagentTerminalNotification(pool, R1), true);
  const read = calls[0].sql.replace(/\s+/g, ' ');
  assert.ok(read.includes('r.trigger_kind = \'subagent\''), read);
  assert.ok(read.includes('r.status IN (\'finished\', \'failed\')'), read);
  assert.ok(!read.includes('\'aborted\''), 'aborted 不是 runs.status 的一个值（它是 finished+termination.reason）');
  // 终态摘要从库里的 termination/error 派生（不由调用方传 ⇒ 六处不会各传一套）
  const insert = calls[1].sql.replace(/\s+/g, ' ');
  assert.ok(/ON CONFLICT \(child_run_id\) DO NOTHING/.test(insert), insert);
  assert.deepEqual(JSON.parse(calls[1].params[4]), { status: 'finished', reason: 'end_turn' });
  // 无父会话（不是子）⇒ 不落行
  const p2 = fakePool({ recordRow: null });
  assert.equal(await recordSubagentTerminalNotification(p2.pool, R1), false);
  assert.equal(p2.calls.length, 1, '读不到父会话时不该再发 INSERT');
});

test('周期扫只报「有 pending 且父空闲」的会话', async () => {
  const { pool, calls } = fakePool({ pending: [{ child_run_id: R1, child_session_id: C1, outcome: {} }] });
  const ids = await listPendingParentSessions(pool, 5);
  assert.deepEqual(ids, [P]);
  const sql = calls[0].sql.replace(/\s+/g, ' ');
  assert.ok(sql.includes('NOT EXISTS'), sql);
  assert.ok(sql.includes('r.status IN (\'queued\',\'running\',\'cancelling\')'), sql);
  assert.ok(sql.includes('s.status = \'active\''), sql);
});

// ── ③ 接线（源码级） ─────────────────────────────────────────────────────────
test('六处子终态产出点全部同事务落通知（finishRun / release×2 / reaper×2 / 补偿 / 级联）', () => {
  const internal = src('portal/src/internal.js');
  const inTx = internal.match(/await recordSubagentTerminalNotification\(client, runId\)/g) ?? [];
  assert.equal(inTx.length, 6, `internal.js 内同事务落通知应为 6 处（finishRun / release×2 / reaper×2 / 补偿），实为 ${inTx.length}`);
  const sessions = src('portal/src/sessions.js');
  assert.equal((sessions.match(/await recordSubagentTerminalNotification\(client, runId\)/g) ?? []).length, 1,
    'stopSession 级联也要落（第 6 处）');
  // 事务外调它是错的（读不到本次终态），一处都不许出现
  assert.equal((internal.match(/recordSubagentTerminalNotification\(pool/g) ?? []).length, 0);
});

test('投递触发点：三处终态在 drain 之后，另有 reaper 周期扫', () => {
  const internal = src('portal/src/internal.js');
  const after = internal.match(/await drainQueueAfterRun\(pool, runId[^)]*\);\n\s*(?:\/\/[^\n]*\n\s*)*if \(committedRunEnd\) await deliverSubagentNotificationsAfterRun|await drainQueueAfterRun\(pool, runId, log\);\n\s*(?:\/\/[^\n]*\n\s*)*await deliverSubagentNotificationsAfterRun/g) ?? [];
  assert.equal(after.length, 3, `投递跟随 drain 的站点应为 3 处，实为 ${after.length}`);
  assert.ok(/listPendingParentSessions\(pool, 20\)/.test(internal), 'reaper 环要有周期扫');
});

test('停父/归档/下线三处都置 discarded', () => {
  const sessions = src('portal/src/sessions.js');
  assert.ok(/archiveSession[\s\S]{0,3000}discardPendingNotifications\(client, \[s\.id\]\)/.test(sessions), '归档要丢弃');
  assert.ok(/discardPendingNotifications\(client, \[s\.id, \.\.\.childIds\]\)/.test(sessions), '停父要连级联的子一起丢弃');
  assert.ok(/COMMIT/.test(sessions.split('discardPendingNotifications(client, [s.id, ...childIds])')[1].slice(0, 400)),
    '丢弃必须在 COMMIT 之前（同事务）');
  assert.ok(/discardPendingNotificationsForUserSessions\(pool, fdeId\)/.test(src('portal/src/offboarding.js')), '下线要丢弃');
});

test('coach：活跃子 run 也算忙，且两份候选 SQL 都有 has_active_child_run', () => {
  for (const [name, sql] of [['COACH_CANDIDATE_SQL', COACH_CANDIDATE_SQL], ['COACH_SINGLE_SESSION_SQL', COACH_SINGLE_SESSION_SQL]]) {
    assert.ok(/AS has_active_child_run/.test(sql), `${name} 缺 has_active_child_run`);
    assert.ok(/cs\.parent_session_id = c\.session_id/.test(sql), `${name} 的子判定要沿 parent_session_id`);
  }
  const base = {
    now: 1_700_000_000_000, coach: { enabled: true, interval_ms: 60_000, nudged_day: null, nudged_day_count: 0 },
    lastRunEndedAt: 1_700_000_000_000 - 3_600_000, hasActiveRun: false, hasQueuedInput: false,
    hasContainer: true, sessionActive: true, userActive: true, isHumanSession: true,
    judgingAt: null, userNudgesToday: 0,
  };
  assert.equal(shouldTick(base), true);
  assert.equal(shouldTick({ ...base, hasActiveChildRun: true }), false, '有活跃子 run 时不该催');
});

test('通知 run（synthetic）不能再派子：409 + retryable:false', () => {
  const internal = src('portal/src/internal.js');
  assert.ok(/gate\.trigger_kind === 'synthetic'/.test(internal), '父 run 的 trigger_kind 要进父复核闸');
  assert.ok(/SELECT r\.status, r\.trigger_kind,/.test(internal), 'parentGate 要取 trigger_kind');
  assert.match(internal, /subagent_notify_run_no_children[\s\S]{0,400}retryable: false/);
});

test('模块不 import sessions/internal（否则 sessions → notify → sessions 成环）', () => {
  const m = src('portal/src/subagent-notify.js');
  assert.ok(!/from '\.\/sessions\.js'/.test(m));
  assert.ok(!/from '\.\/internal\.js'/.test(m));
});
