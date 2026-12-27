// issue #1301（M1）：agentd 侧的**子 run = 独立 worker 进程**装配。
//
// 与旧（#1288 同进程嵌套）的根本区别：子不再是父 worker 进程里的第二个 run，而是 agentd 用子 ticket
// 另起的一个 worker。于是「身份在谁的口袋里」这条不变：容器 token 只在 agentd——worker 只给一个
// `child_run_id + task`，agentd 去 portal 要一张完整子 ticket、起子 worker、**在子终态时**回包给父。
// 本文件钉的是这条新流程里**不 fork 也能验**的判定面（派生资格、回包幂等、深度/容量/越界/旧 portal 闸、
// 子 lease_lost 现走通用 dropped 分支），fork 真机面交给 agentd-worker-spawn / 端到端。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MSG } from '../lib/ipc.js';
import {
  subagentRunRequest, requestSubagentTicket, replyToParent, makeRunCtx,
  applyHeartbeatLeaseLost, applyHeartbeatStopRunIds, onWorkerMessage, state, InternalError, testConfig,
  subagentControlRequest,
} from '../agentd.js';

const PARENT_RUN = '11111111-1111-4111-8111-111111111111';
const PARENT_SESSION = '22222222-2222-4222-8222-222222222222';
const PARENT_TOKEN = 'parent-lease-token';
const CHILD_RUN = 'sub-33333333-3333-4333-8333-333333333333';
const CHILD_SESSION = '33333333-3333-4333-8333-333333333333';
const CHILD_DB_RUN = '44444444-4444-4444-8444-444444444444';
const CHILD_TOKEN = 'child-lease-token';

const AGENTD_SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'agentd.js');

function parentCtx() {
  const ctx = makeRunCtx(PARENT_RUN);
  ctx.claimToken = PARENT_TOKEN;
  ctx.sessionId = PARENT_SESSION;
  return ctx;
}

/** 假 HTTP：记下游标请求，返回值由 handler 决定（同 `handleStoreRequest` 的 `deps.request` 口径）。 */
function fakeHttp(handler) {
  const calls = [];
  return {
    calls,
    request: async (method, p, opts = {}) => {
      calls.push({ method, path: p, body: opts.body, claimToken: opts.claimToken });
      return { data: handler({ method, path: p, body: opts.body, n: calls.length }) };
    },
  };
}

/** 完整子 ticket（形状同 claim ticket，item12 的判据就是缺 `run.id`）。 */
const childTicket = () => ({
  claim_token: CHILD_TOKEN,
  run: {
    id: CHILD_DB_RUN, session_id: CHILD_SESSION, attempt: 1,
    project: { name: 'default' },
  },
});

const settle = () => new Promise((resolve) => setImmediate(resolve));
function captureWorker() {
  const sent = [];
  return { sent, worker: { connected: true, send: (m) => sent.push(m) } };
}

// ---------------------------------------------------------------------------
// 派生资格：POST /subagent-sessions 带父三元组 + task + **父** claim_token
// ---------------------------------------------------------------------------
test('A1 requestSubagentTicket：POST 带父三元组 + task，claim_token 是**父的**（派生资格来自父租约）', async () => {
  const ctx = parentCtx();
  const http = fakeHttp(() => childTicket());
  const out = await requestSubagentTicket(ctx, { child_run_id: CHILD_RUN, task: '数一下文件' }, { request: http.request });
  assert.deepEqual(http.calls[0], {
    method: 'POST',
    path: '/subagent-sessions',
    body: { parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN, child_run_id: CHILD_RUN, task: '数一下文件' },
    claimToken: PARENT_TOKEN,
  }, '用子的 token 或漏 task 都会让 portal 的 fence 形同虚设 / 子没有任务');
  assert.equal(out.run.id, CHILD_DB_RUN, '返回的是完整子 ticket（agentd 据此起子 worker）');
});

test('A2 缺 child_run_id ⇒ invalid_message，且一个 HTTP 请求都不发', async () => {
  const ctx = parentCtx();
  const http = fakeHttp(() => childTicket());
  await assert.rejects(
    () => requestSubagentTicket(ctx, { child_run_id: '', task: 'x' }, { request: http.request }),
    (e) => e.code === 'invalid_message',
  );
  assert.deepEqual(http.calls, []);
});

// ---------------------------------------------------------------------------
// 回包：replyToParent 幂等、销死线、摘父的活着子集合、父断了不报错
// ---------------------------------------------------------------------------
test('A3 replyToParent：发 SUBAGENT_RUN_RESPONSE、置 childResultSent、销死线、摘父的前台子集合', () => {
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker;
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent';
  child.parentRunId = PARENT_RUN;
  child.parentWorker = worker;
  child.parentReqId = 99;
  child.childKey = CHILD_RUN;
  child.deadlineTimer = setTimeout(() => { throw new Error('死线没被销'); }, 5);
  parent.foregroundChildren.add(CHILD_DB_RUN);
  state.runs.set(PARENT_RUN, parent);
  try {
    replyToParent(child, { ok: true, result: { text: 'done', termination: 'end_turn', usage: {}, rounds: 1 } });
    const msg = sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE);
    assert.ok(msg, '终态要回一条 SUBAGENT_RUN_RESPONSE 给父 worker');
    assert.equal(msg.req_id, 99, 'req_id 用父那条 subagent_run_request 的 req_id');
    assert.equal(msg.ok, true);
    assert.equal(msg.result.text, 'done');
    assert.equal(child.childResultSent, true);
    assert.equal(child.deadlineTimer, null, '回包必须顺手销死线计时器');
    assert.equal(parent.foregroundChildren.has(CHILD_DB_RUN), false, '回包后从父的活着子集合摘掉（否则父被 watchdog 永远豁免）');

    // 幂等：第二条不回
    replyToParent(child, { ok: false, error: { code: 'failed', message: 'late' } });
    assert.equal(sent.filter((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE).length, 1, 'childResultSent 去重');
  } finally {
    state.runs.delete(PARENT_RUN);
  }
});

test('A3b 父 worker 已断（connected=false）⇒ 回包默默丢弃，不抛、仍置 childResultSent', () => {
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent';
  child.parentReqId = 7;
  child.parentWorker = { connected: false, send: () => { throw new Error('不应被调用'); } };
  assert.doesNotThrow(() => replyToParent(child, { ok: true, result: {} }));
  assert.equal(child.childResultSent, true);
});

// ---------------------------------------------------------------------------
// 深度 / 容量 / 越界 / 旧 portal 四道失败闸（都在 fork 之前就回父失败，零副作用）
// ---------------------------------------------------------------------------
test('B1 深度闸（item 2）：子 worker 发来的 subagent_run_request ⇒ subagent_depth_exceeded，不发 HTTP', async () => {
  const childParent = parentCtx(); // 这个 ctx 代表「本身是子的 worker」
  childParent.sessionKind = 'subagent';
  const { sent, worker } = captureWorker();
  childParent.worker = worker;
  const http = fakeHttp(() => childTicket());
  await subagentRunRequest(childParent,
    { req_id: 1, child_run_id: CHILD_RUN, task: 'x', cwd: '/tmp' }, { request: http.request });
  const resp = sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE);
  assert.equal(resp.ok, false);
  assert.equal(resp.error.code, 'subagent_depth_exceeded', '子不能再派生子 run（深度 1）');
  assert.deepEqual(http.calls, [], '深度闸在要 ticket 之前');
});

test('B2 容量闸（item 9）：childCapacity=0 ⇒ child_capacity_full，不发 HTTP、不预留', async () => {
  const ctx = parentCtx();
  const { sent, worker } = captureWorker();
  ctx.worker = worker;
  const saved = testConfig.childCapacity;
  testConfig.childCapacity = 0;
  const http = fakeHttp(() => childTicket());
  try {
    await subagentRunRequest(ctx, { req_id: 2, child_run_id: CHILD_RUN, task: 'x', cwd: '/tmp' }, { request: http.request });
    assert.equal(sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE).error.code, 'child_capacity_full');
    assert.deepEqual(http.calls, []);
    assert.equal(state.reservedSubagents, 0, '容量满不预留');
  } finally {
    testConfig.childCapacity = saved;
  }
});

test('B3 越界闸（item 6）：子 cwd 不在父项目目录内 ⇒ cwd_out_of_project，不发 HTTP', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentd-sub-parent-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'agentd-sub-outside-'));
  const ctx = parentCtx();
  ctx.projectDir = dir;
  const { sent, worker } = captureWorker();
  ctx.worker = worker;
  const http = fakeHttp(() => childTicket());
  try {
    // outside 是一个**真实存在**、但不在 dir 下的目录（realpath 能解析 ⇒ 越界而非不可解析）。
    await subagentRunRequest(ctx,
      { req_id: 3, child_run_id: CHILD_RUN, task: 'x', cwd: outside },
      { request: http.request });
    assert.equal(sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE).error.code, 'cwd_out_of_project');
    assert.deepEqual(http.calls, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('B4 旧 portal（item 12）：ticket 无 run.id ⇒ subagent_session_unsupported，不复制父 ticket、不起 worker', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentd-sub-old-'));
  const ctx = parentCtx();
  ctx.projectDir = dir;
  const { sent, worker } = captureWorker();
  ctx.worker = worker;
  // 旧 portal：回包是旧三元组形状（没有 run.id / claim_token）
  const http = fakeHttp(() => ({ session_id: CHILD_SESSION, run_id: CHILD_DB_RUN }));
  try {
    await subagentRunRequest(ctx,
      { req_id: 4, child_run_id: CHILD_RUN, task: 'x', cwd: dir }, { request: http.request });
    const resp = sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE);
    assert.equal(resp.ok, false);
    assert.equal(resp.error.code, 'subagent_session_unsupported', '旧 portal 不回完整 ticket ⇒ 响亮失败，不拿父 ticket 兜底');
    // 已发了一次 ticket 请求
    assert.equal(http.calls[0].path, '/subagent-sessions');
    assert.equal(state.reservedSubagents, 0, '预留计数在 finally 里归零');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 子 lease_lost：现在是 state.runs 的一行，走通用 dropped 分支（cleanupRun 兜回父）
// ---------------------------------------------------------------------------
test('C1 子 run 的 lease_lost 走通用 abortRun + dropped（不再是「反查父、只中止那个子」）', () => {
  const { sent, worker } = captureWorker();
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent';
  child.parentRunId = PARENT_RUN;
  child.parentWorker = worker;
  child.parentReqId = 11;
  child.worker = { connected: true, send: (m) => sent.push(m) };
  child.workerPid = 4242;
  state.runs.set(CHILD_DB_RUN, child);
  try {
    applyHeartbeatLeaseLost({ runs: [{ run_id: CHILD_DB_RUN, lease: 'lease_lost', reason: 'reclaimed' }] });
    assert.equal(child.dropped, true, '子自己的 lease_lost 置子自己的 dropped');
    assert.ok(sent.some((m) => m.type === MSG.ABORT), '对子发 ABORT（它是独立 worker，有自己的 IPC 通道）');
    assert.ok(!sent.some((m) => m.type === MSG.SUBAGENT_ABORT), 'SUBAGENT_ABORT 已随独立 worker 退役');
  } finally {
    child.worker = null;
    state.runs.delete(CHILD_DB_RUN);
  }
});

// ---------------------------------------------------------------------------
// #261227-08：用户停父 ⇒ 后台（detached）子也要停得掉。链路：portal `stopSession` 级联把子 run
// 置 `cancelling` → portal 心跳回包 `stop_run_ids` 带上它 → agentd `applyHeartbeatStopRunIds` abort 子 ctx。
// 子现在**只有 detached 后台这一种**，而 detached 子的要点是「父退了它还在」⇒
// `cascadeAbortForegroundChildren` 故意不碰它，能停它的只剩下面这条路，必须钉住。
// ---------------------------------------------------------------------------
test('C1-STOP 心跳 stop_run_ids ⇒ abort 一个 detached 后台子（abortRun(…, \'stop_heartbeat\') + 对它发 ABORT）', () => {
  const sent = [];
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent';
  child.parentRunId = PARENT_RUN;
  child.detachedBackground = true; // 站点今天的全部子都是这一形状
  child.worker = { connected: true, send: (m) => sent.push(m) };
  child.workerPid = 4343;
  state.runs.set(CHILD_DB_RUN, child);
  try {
    applyHeartbeatStopRunIds({ stop_run_ids: [CHILD_DB_RUN, 'no-such-run-here'] });
    assert.equal(child.dropped, true, '子 ctx 被置 dropped');
    assert.equal(child.dropReason, 'stop_heartbeat', '停止原因要说是心跳停的（不是 deadline/lease_lost）');
    const abort = sent.find((m) => m.type === MSG.ABORT);
    assert.ok(abort, '对子自己那条 IPC 通道发了 ABORT（它是独立 worker）');
    assert.equal(abort.run_id, CHILD_DB_RUN);
    assert.equal(abort.reason, 'stop_heartbeat');
  } finally {
    child.worker = null;
    state.runs.delete(CHILD_DB_RUN);
  }
});

test('C1-STOP-WIRING 心跳循环真的调了 applyHeartbeatStopRunIds（抽出函数后漏调就断链）', () => {
  const src = fs.readFileSync(AGENTD_SRC, 'utf8');
  assert.match(src, /applyHeartbeatStopRunIds\(data\);/, 'heartbeatLoop 里必须调它（否则子永远停不了）');
  assert.match(src, /export function applyHeartbeatStopRunIds/, '它是导出的可判据面（与 applyHeartbeatLeaseLost 同例）');
  // 反面：旧的内联循环不得复活成第二份实现（两份会漂）
  assert.equal((src.match(/data\?\.stop_run_ids/g) ?? []).length, 1,
    '只有这一处读 stop_run_ids（不得在心跳循环里再内联一份）');
});

// ---------------------------------------------------------------------------
// onWorkerMessage 的分发：SUBAGENT_RUN_REQUEST → subagentRunRequest（异步，失败回包）
// ---------------------------------------------------------------------------
test('D1 onWorkerMessage 分发 SUBAGENT_RUN_REQUEST：子 worker 来源被深度闸拒并回包', async () => {
  const childParent = parentCtx();
  childParent.sessionKind = 'subagent';
  const { sent, worker } = captureWorker();
  childParent.worker = worker;
  onWorkerMessage(childParent, {}, {
    type: MSG.SUBAGENT_RUN_REQUEST, req_id: 5, child_run_id: CHILD_RUN, task: 'x', cwd: '/tmp',
  });
  await settle(); await settle();
  assert.equal(sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE).error.code, 'subagent_depth_exceeded');
});

// ---------------------------------------------------------------------------
// 结构不变式（源码级 + MSG 名）
// ---------------------------------------------------------------------------
test('E1 makeRunCtx 新字段齐、无旧 subagents；心跳不再遍历子账本', () => {
  const ctx = makeRunCtx(PARENT_RUN);
  assert.ok(ctx.foregroundChildren instanceof Set, '父侧要有一张活着的前台子集合（watchdog 豁免用）');
  assert.equal(ctx.subagents, undefined, '同进程子账本 ctx.subagents 已退役');
  assert.equal(ctx.sessionKind, null);
  const src = fs.readFileSync(AGENTD_SRC, 'utf8');
  assert.doesNotMatch(src, /ctx\.subagents/, 'agentd 不应再有任何 ctx.subagents 引用');
  assert.doesNotMatch(src, /runs\.push\(\{ run_id: child\.runId/, '心跳不再为同进程子追加专属行（子已是独立 run 行）');
  assert.match(src, /if \(ctx\.foregroundChildren && ctx\.foregroundChildren\.size > 0\)/, 'watchdog 必须豁免有活着前台子的父');
});

test('E2 MSG 名迁移：SUBAGENT_RUN_REQUEST/RESPONSE 就位，旧三元组名彻底退役', () => {
  assert.equal(MSG.SUBAGENT_RUN_REQUEST, 'subagent_run_request');
  assert.equal(MSG.SUBAGENT_RUN_RESPONSE, 'subagent_run_response');
  assert.equal(MSG.SUBAGENT_SESSION_REQUEST, undefined);
  assert.equal(MSG.SUBAGENT_RUN_FINISH, undefined);
  assert.equal(MSG.SUBAGENT_ABORT, undefined);
});

test('E3 claimLoop capacity 只算非子 run（子不占父坑）', () => {
  const src = fs.readFileSync(AGENTD_SRC, 'utf8');
  assert.match(src, /c\.sessionKind !== 'subagent'/, 'available 必须排除 session_kind=subagent 的行');
  assert.match(src, /const available = CFG\.capacity - activeParents/, '父 capacity 减去的是活跃父数，不是 state.runs.size');
});

// ---------------------------------------------------------------------------
// issue #1304 M3 T11a：subagentControlRequest 代父发 POST /subagent-control（读侧真相在 DB）
// ---------------------------------------------------------------------------
test('C1 subagentControlRequest：POST /subagent-control 带 parent_run_id=父 runId + 父 claim_token + action/child_run_id/limit，回 ok:true+result', async () => {
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker;
  const portalResult = { ok: true, records: [{ runId: CHILD_RUN, state: 'completed' }] };
  const http = fakeHttp(() => portalResult);
  await subagentControlRequest(parent, { req_id: 7, action: 'list', child_run_id: CHILD_RUN, limit: 5 }, { request: http.request });
  assert.deepEqual(http.calls[0], {
    method: 'POST',
    path: '/subagent-control',
    body: { parent_run_id: PARENT_RUN, action: 'list', child_run_id: CHILD_RUN, limit: 5 },
    claimToken: PARENT_TOKEN,
  }, 'parent_run_id 必须是父 runId、claim_token 必须是父租约（否则 portal 作用域/认领校验失效）');
  const msg = sent.find((m) => m.type === MSG.SUBAGENT_CONTROL_RESPONSE);
  assert.ok(msg, '回一条 SUBAGENT_CONTROL_RESPONSE');
  assert.equal(msg.req_id, 7);
  assert.equal(msg.ok, true);
  assert.deepEqual(msg.result, portalResult, 'portal 的控制面结果原样交给 worker');
});

test('C1b list 不带 child_run_id、不带 limit ⇒ body 里不塞这两个键（“不给的字段不写”）', async () => {
  const parent = parentCtx();
  const { worker } = captureWorker();
  parent.worker = worker;
  const http = fakeHttp(() => ({ ok: true, records: [] }));
  await subagentControlRequest(parent, { req_id: 1, action: 'list' }, { request: http.request });
  assert.deepEqual(http.calls[0].body, { parent_run_id: PARENT_RUN, action: 'list' });
});

test('C2 action 缺失/非字符串 ⇒ invalid_message，且一个 HTTP 请求都不发', async () => {
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker;
  const http = fakeHttp(() => ({}));
  await subagentControlRequest(parent, { req_id: 1 }, { request: http.request });
  assert.deepEqual(http.calls, [], 'action 没给 ⇒ 不发 portal');
  const msg = sent.find((m) => m.type === MSG.SUBAGENT_CONTROL_RESPONSE);
  assert.equal(msg.ok, false);
  assert.equal(msg.error.code, 'invalid_message');
});

test('C3 portal 报错（request 抛）⇒ 回 ok:false + error{code,message,retryable}', async () => {
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker;
  const http = { request: async () => { throw new InternalError(409, 'lease_lost', 'parent reclaimed', false); } };
  await subagentControlRequest(parent, { req_id: 3, action: 'status', child_run_id: CHILD_RUN }, { request: http.request });
  const msg = sent.find((m) => m.type === MSG.SUBAGENT_CONTROL_RESPONSE);
  assert.equal(msg.ok, false);
  assert.equal(msg.error.code, 'lease_lost');
  assert.equal(msg.error.retryable, false);
});

test('C4 onWorkerMessage 分发 SUBAGENT_CONTROL_REQUEST：真消息驱动 → 代发 portal → 回包', async () => {
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker;
  state.runs.set(PARENT_RUN, parent);
  const http = fakeHttp(() => ({ ok: true, runId: CHILD_RUN, state: 'completed' }));
  // onWorkerMessage(ctx, runStart, msg, deps) —— 与 SUBAGENT_RUN_REQUEST 同口径（deps.request 注入假 HTTP，case 会转给 handler）。
  onWorkerMessage(parent, {}, { type: MSG.SUBAGENT_CONTROL_REQUEST, req_id: 11, action: 'result', child_run_id: CHILD_RUN }, { request: http.request });
  await settle(); await settle();
  assert.equal(http.calls[0].path, '/subagent-control');
  assert.deepEqual(http.calls[0].body, { parent_run_id: PARENT_RUN, action: 'result', child_run_id: CHILD_RUN });
  const msg = sent.find((m) => m.type === MSG.SUBAGENT_CONTROL_RESPONSE);
  assert.equal(msg.req_id, 11);
  assert.equal(msg.ok, true);
  state.runs.delete(PARENT_RUN);
});
