// issue #1301 复核：子 run 独立 worker 的**生命周期行为**（不是源码字符串）。
//
// 覆盖主 agent 复核点名的修复：
//   P0  级联停前台子（abortRun 末尾 + 父 worker 退出的 onWorkerExit 顶部）；
//   P1a 子异常退出的 U2 形状（state 随 code、非 aborted 带 error、lease_lost/revoked 不上报）；
//   P1b 子 spawn 异步失败（failWorkerSpawn）走子自己的失败收尾、**不** releaseAndRequeue；
//   P1c 子 ticket 请求有界 + 父存活闸（父没了停重试、拿到 ticket 后父没了不起子）；
//   P1d 子终态 U2 有界（源码锁；耗尽约 48s 不适合做定时行为测，见 L8b 说明）；
//   item4 worker ipcRequest 可中止（signal→aborted）+ 有界超时（timeoutMs→ipc_timeout）。
// HTTP 经 globalThis.fetch 桩（同 agentd-artifact.test.js 口径）；startSubagentWorker 的真 fork 面在
// agentd-worker-spawn / 端到端，本文件不驱动 fork（见文末「做不了」说明）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MSG } from '../lib/ipc.js';
import {
  subagentRunRequest, requestSubagentTicket, replyToParent, makeRunCtx,
  onWorkerMessage, onWorkerExit, onWorkerFinished, failWorkerSpawn, abortRun,
  state, InternalError,
} from '../agentd.js';
import { ipcRequest } from '../worker.js';

const AGENTD_SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'agentd.js');

const PARENT_RUN = '11111111-1111-4111-8111-111111111111';
const PARENT_SESSION = '22222222-2222-4222-8222-222222222222';
const PARENT_TOKEN = 'parent-lease-token';
const CHILD_KEY = 'sub-33333333-3333-4333-8333-333333333333';
const CHILD_DB_RUN = '44444444-4444-4444-8444-444444444444';
const CHILD_SESSION = '33333333-3333-4333-8333-333333333333';
const CHILD_TOKEN = 'child-lease-token';

function parentCtx() {
  const ctx = makeRunCtx(PARENT_RUN);
  ctx.claimToken = PARENT_TOKEN;
  ctx.sessionId = PARENT_SESSION;
  return ctx;
}
/** 一个已挂在 state.runs 里、parentReqId 指向父 worker 的子 ctx。 */
function childInFlight(parent) {
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent';
  child.claimToken = CHILD_TOKEN;
  child.parentRunId = PARENT_RUN;
  child.parentReqId = 5;
  child.childKey = CHILD_KEY;
  if (parent) {
    child.parentWorker = parent.worker;
    parent.foregroundChildren.add(CHILD_DB_RUN);
    state.runs.set(CHILD_DB_RUN, child);
  }
  return child;
}
function captureWorker() {
  const sent = [];
  return { sent, worker: { connected: true, send: (m) => sent.push(m) } };
}
const settle = () => new Promise((r) => setImmediate(r));

/** globalThis.fetch 桩：返回 {status,text}（internalRequest 认的形状）；记录每次请求。 */
function stubFetch(handler) {
  const calls = [];
  const prev = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const pathOnly = String(url).replace(/^https?:\/\/[^/]+/, '');
    let body;
    try { body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body; } catch { body = opts.body; }
    calls.push({ method: opts.method, path: pathOnly, body });
    const r = handler({ method: opts.method, path: pathOnly, body }) ?? { status: 200, data: {} };
    if (r.pending) return { then: () => { throw new Error('不应被 await 完成'); } }; // 永不 resolve
    return {
      status: r.status ?? 200,
      text: async () => (r.data === undefined ? '' : JSON.stringify(r.data)),
    };
  };
  return { calls, restore: () => { globalThis.fetch = prev; } };
}

// ---------------------------------------------------------------------------
// P0 级联停前台子
// ---------------------------------------------------------------------------
test('L1 级联停（item 4/11）：父 abortRun ⇒ 前台子也 abortRun（dropped + dropReason 继承，幂等）', () => {
  const parent = parentCtx();
  parent.worker = { connected: false, send: () => {} }; // 断连 ⇒ abortRun 走同步 else 分支，不起 5s SIGKILL 定时
  parent.workerPid = null;
  state.runs.set(PARENT_RUN, parent);
  const child = childInFlight(parent);
  child.worker = { connected: false, send: () => {} };
  child.workerPid = null;
  try {
    abortRun(parent, 'stop_request');
    assert.equal(parent.dropped, true);
    assert.equal(child.dropped, true, '父 abort 必须级联停仍在跑的前台子');
    assert.equal(child.dropReason, 'stop_request', '级联沿用父的原始 reason');
    // 幂等：重复对子 abortRun（如随后 onWorkerExit 的 parent_gone）不报错
    assert.doesNotThrow(() => abortRun(child, 'parent_gone'));
    assert.equal(child.dropReason, 'stop_request', '已 dropped 的子不再被改写 reason');
  } finally {
    state.runs.delete(PARENT_RUN);
    state.runs.delete(CHILD_DB_RUN);
  }
});

test('L2 父 worker 崩溃（onWorkerExit 顶部级联）⇒ 残留前台子被级联停（parent_gone）', () => {
  const parent = parentCtx();
  parent.worker = { connected: false, send: () => {} };
  parent.workerPid = null;
  parent.finishing = true; // 脚手架：让 onWorkerExit 在级联之后不再走 release/abort 分支（隔离级联钩子本身）
  state.runs.set(PARENT_RUN, parent);
  const child = childInFlight(parent);
  child.worker = { connected: false, send: () => {} };
  child.workerPid = null;
  try {
    onWorkerExit(parent, 1, null); // 非零退出（崩溃）；顶部级联先跑
    assert.equal(child.dropped, true, '父 worker 消失 ⇒ 残留子就地级联停');
    assert.equal(child.dropReason, 'parent_gone');
  } finally {
    state.runs.delete(PARENT_RUN);
    state.runs.delete(CHILD_DB_RUN);
  }
});

// ---------------------------------------------------------------------------
// P1a 子异常退出 U2 形状
// ---------------------------------------------------------------------------
test('L3 子异常退出（child_timeout）⇒ U2 state=failed + error.code=timeout、发 SUBAGENT_RUN_RESPONSE 一次、不发 /release', async () => {
  const http = stubFetch(({ method, path: p }) => ({ status: 200, data: {} }));
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker;
  const child = childInFlight(parent);
  child.worker = { connected: true, send: () => {} };
  child.workerPid = 20002;
  child.dropped = true; // timeout 场景 abortRun 已置 dropped ⇒ finishRun 不重试（快）
  child.dropReason = 'child_timeout';
  try {
    onWorkerExit(child, 1, null);
    await settle();
    const put = http.calls.find((c) => c.method === 'PUT' && /\/state$/.test(c.path));
    assert.ok(put, '子异常退出要写 U2 终态');
    assert.equal(put.body.state, 'failed', 'P1a：非 aborted 是 failed（不是恒 finished）');
    assert.equal(put.body.termination.reason, 'failed');
    assert.equal(put.body.error.code, 'timeout', 'P1a：非 aborted 带 error');
    assert.equal(put.body.error.retryable, false);
    assert.ok(!http.calls.some((c) => c.method === 'POST' && /\/release$/.test(c.path)), '子绝不 /release（不走队列重排）');
    const resp = sent.filter((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE);
    assert.equal(resp.length, 1, '回父恰好一次');
    assert.equal(resp[0].ok, false);
    assert.equal(resp[0].error.code, 'timeout');
  } finally {
    http.restore();
    state.runs.delete(CHILD_DB_RUN);
  }
});

test('L4 子 lease_lost ⇒ 不写 U2、不 /release，但仍回父一次（lease_lost）', async () => {
  const http = stubFetch(() => ({ status: 200, data: {} }));
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker;
  const child = childInFlight(parent);
  child.worker = { connected: true, send: () => {} };
  child.workerPid = 20002;
  child.dropped = true;
  child.dropReason = 'lease_lost';
  try {
    onWorkerExit(child, 1, null);
    await settle();
    assert.ok(!http.calls.some((c) => c.method === 'PUT' && /\/state$/.test(c.path)), 'lease_lost 不写 U2（租约已易主，写必 409）');
    assert.ok(!http.calls.some((c) => c.method === 'POST' && /\/release$/.test(c.path)), '不 /release');
    assert.equal(sent.filter((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE).length, 1, '父仍拿到一条失败');
  } finally {
    http.restore();
    state.runs.delete(CHILD_DB_RUN);
  }
});

// ---------------------------------------------------------------------------
// P1b 子 spawn 异步失败（failWorkerSpawn）不 release
// ---------------------------------------------------------------------------
test('L5 failWorkerSpawn（子）⇒ finishRun failed(error fork_failed) + 回父失败 + 清场，**不** POST /release', async () => {
  const http = stubFetch(() => ({ status: 200, data: {} }));
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker;
  const child = childInFlight(parent);
  child.worker = { connected: true, send: () => {} };
  child.workerPid = 20003;
  try {
    failWorkerSpawn(child);
    await settle();
    assert.ok(!http.calls.some((c) => c.method === 'POST' && /\/release$/.test(c.path)), 'P1b：子 fork 失败绝不走 releaseAndRequeue（错形状）');
    const put = http.calls.find((c) => c.method === 'PUT' && /\/state$/.test(c.path));
    assert.ok(put, '子 fork 失败要写 failed 终态');
    assert.equal(put.body.state, 'failed');
    assert.equal(put.body.error.code, 'fork_failed');
    const resp = sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE);
    assert.equal(resp.ok, false, 'fork 失败要回父一条失败');
    assert.equal(child.childResultSent, true);
  } finally {
    http.restore();
    state.runs.delete(CHILD_DB_RUN);
  }
});

// ---------------------------------------------------------------------------
// P1c 子 ticket 请求有界 + 父存活闸
// ---------------------------------------------------------------------------
test('L6 requestSubagentTicket：父已不存活 ⇒ 不重试（恰好 1 次请求）即抛', async () => {
  const parent = parentCtx();
  // 父不在 state.runs ⇒ parentCanReceiveChild=false ⇒ 首个可重试错误即停（撤掉修复：retryable 恒 true ⇒ 无限重试）
  let n = 0;
  await assert.rejects(
    () => requestSubagentTicket(parent, { child_run_id: CHILD_KEY, task: 'x' }, {
      request: async () => { n += 1; throw new InternalError(503, 'http_503', 'down', true); },
    }),
    (e) => e.code === 'http_503',
  );
  assert.equal(n, 1, '父没了就不再为一个已不存在的父无限重试 portal');
});

test('L7 subagentRunRequest：拿到 ticket 时父已走 ⇒ parent_gone，不起子 worker、不留子行', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentd-sub-gone-'));
  const parent = parentCtx();
  parent.projectDir = dir;
  const { sent, worker } = captureWorker();
  parent.worker = worker;
  // 父有连着的 worker，但**不在 state.runs** ⇒ 起子前的 parentCanReceiveChild 复核为 false
  let http = stubFetch(() => ({
    status: 200,
    data: { claim_token: CHILD_TOKEN, run: { id: CHILD_DB_RUN, session_id: CHILD_SESSION, attempt: 1 } },
  }));
  try {
    await subagentRunRequest(parent, { req_id: 11, child_run_id: CHILD_KEY, task: 'x', cwd: dir }, {});
    const resp = sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE);
    assert.equal(resp.ok, false);
    assert.equal(resp.error.code, 'parent_gone', 'portal 恢复得晚、ticket 到手时父已走 ⇒ 不起子');
    assert.equal(state.runs.has(CHILD_DB_RUN), false, '没为死父 spawn 子（无孤儿、不占子槽）');
  } finally {
    http.restore();
    fs.rmSync(dir, { recursive: true, force: true });
    state.runs.delete(CHILD_DB_RUN);
  }
});

// ---------------------------------------------------------------------------
// P1d 子终态 U2 有界 + onWorkerFinished 子分支：U2 挂住时父已收到回包
// ---------------------------------------------------------------------------
test('L8 onWorkerFinished（子）：回包与 U2 解耦——即使 U2 失败（PUT /state 503），父已收到 SUBAGENT_RUN_RESPONSE', async () => {
  let putStarted = 0;
  const prev = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (/\/state$/.test(String(url))) { putStarted += 1; return { status: 503, text: async () => JSON.stringify({ error: { code: 'http_503', message: 'down' } }) }; }
    return { status: 200, text: async () => '' };
  };
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker;
  const child = childInFlight(parent);
  child.worker = { connected: true, send: () => {} };
  child.workerPid = 20004;
  child.dropped = true; // U2 不重试 ⇒ 503 即失败（快），但仍验证「回包不等 U2 成功」
  await onWorkerFinished(child, {
    ok: true, termination: { reason: 'end_turn' }, final_text: 'child answer', usage: { input_tokens: 1, output_tokens: 2 }, rounds: 1,
  });
  try {
    const resp = sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE);
    assert.ok(resp, '回父在子 RUN_FINISHED 第一时间就发，不等 U2');
    assert.equal(resp.ok, true, 'U2 挂了也不改回包 ok（回包用子自己的终态）');
    assert.equal(resp.result.text, 'child answer');
    assert.ok(putStarted >= 1, '子终态确实去写了 U2（只是 U2 自身失败）');
    assert.equal(state.runs.has(CHILD_DB_RUN), false, 'U2 失败后仍清场释放子槽（P1d：不永久占位）');
  } finally {
    globalThis.fetch = prev;
    state.runs.delete(CHILD_DB_RUN);
  }
});

test('L8b finishRun 对子 ctx 用有界 maxRetries（撤掉修复→无界 ⇒ 本锁红）', () => {
  const src = fs.readFileSync(AGENTD_SRC, 'utf8');
  assert.match(src, /const SUBAGENT_U2_MAX_RETRIES\s*=\s*5;/, '子 U2 上限常量在');
  assert.match(src, /maxRetries\s*=\s*ctx\.sessionKind === 'subagent'\s*\?\s*SUBAGENT_U2_MAX_RETRIES\s*:\s*Infinity;/,
    'finishRun 按 sessionKind 分派有界/无限（父口径不变）');
});

// ---------------------------------------------------------------------------
// item 4 worker ipcRequest：可中止 + 有界超时
// ---------------------------------------------------------------------------
test('L9 worker ipcRequest：signal 中止 ⇒ reject code=aborted（撤掉 signal 处理 ⇒ 永挂）', async () => {
  const prevSend = process.send;
  const prevConnected = process.connected;
  process.send = () => {};
  process.connected = true;
  try {
    const ac = new AbortController();
    const p = ipcRequest(MSG.SUBAGENT_RUN_REQUEST, { run_id: 'r', req_id: 1 }, { signal: ac.signal });
    ac.abort();
    await assert.rejects(() => p, (e) => e.code === 'aborted');
  } finally {
    process.send = prevSend;
    process.connected = prevConnected;
  }
});

test('L9b worker ipcRequest：timeoutMs 到点 ⇒ reject code=ipc_timeout，且不留 pendingStore（后续可再次请求）', async () => {
  const prevSend = process.send;
  const prevConnected = process.connected;
  process.send = () => {};
  process.connected = true;
  const keep = setTimeout(() => {}, 200); // ref'd：ipcRequest 的超时 timer 是 unref 的，需一个 ref'd 句柄撑住事件循环才能触发
  try {
    await assert.rejects(
      () => ipcRequest(MSG.SUBAGENT_RUN_REQUEST, { run_id: 'r' }, { timeoutMs: 10 }),
      (e) => e.code === 'ipc_timeout',
    );
    // 二次超时能再触发 ⇒ 前一条已从 pendingStore 删除（否则 req_id 冲突/残留）
    await assert.rejects(
      () => ipcRequest(MSG.SUBAGENT_RUN_REQUEST, { run_id: 'r' }, { timeoutMs: 10 }),
      (e) => e.code === 'ipc_timeout',
    );
  } finally {
    clearTimeout(keep);
    process.send = prevSend;
    process.connected = prevConnected;
  }
});

// 兜底：确保测试没把子/父留在 state.runs 里影响其它文件（同文件内各自 finally 已清）。
test('L99 收尾：state.runs 不含本文件用过的 run', () => {
  assert.equal(state.runs.has(CHILD_DB_RUN), false);
  assert.equal(state.runs.has(PARENT_RUN), false);
});

// 说明（做不了 / 未覆盖）：
// - startSubagentWorker 的 deadline 定时器、子 profile「发给 LLM 只含 file+shell」的**运行时**形状需要真 fork
//   （worker 子进程 + provider stub），属 agentd-worker-spawn / 端到端面；worker 侧子 profile 的声明门控已由
//   scene-surface.test.js（isSubagent 门控 + buildSceneSurface 形状）钉住，本文件不重复。
// - sweepWatchdog 的「父有活着前台子 ⇒ 不被杀 / 子零 IPC ⇒ 被自己 watchdog 管」行为已由 watchdog 既有
//   行为测覆盖（foregroundChildren 豁免分支在 sweepWatchdog:1408）；本文件不重复源码断言。
