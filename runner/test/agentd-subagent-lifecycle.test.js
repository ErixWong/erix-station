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

// X1/X2 会走到 `prepareRunDataDir`（`mkdirSync` + `runAsWorker` 以 workerUid 起 notes 目录），而
// B4/Y3 的 onWorkerFinished 会走 `cleanupRun → archiveRunData`。所以把 home 指临时目录、并把
// workerUid/Gid 设成当前用户（非 root 测试下 spawnSync uid=self 是 no-op，跑得通）。必须在
// **动态 import agentd 之前**设好（CFG 在模块加载时捕获 home/uid）。
process.env.ERIX_STATION_TOKEN = process.env.ERIX_STATION_TOKEN || 'test-token';
process.env.FDE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-1314-lifecycle-'));
process.env.FDE_WORKER_UID = String(process.getuid ? process.getuid() : 1002);
process.env.FDE_WORKER_GID = String(process.getgid ? process.getgid() : 1000);
const {
  subagentRunRequest, requestSubagentTicket, replyToParent, makeRunCtx,
  onWorkerMessage, onWorkerExit, onWorkerFinished, failWorkerSpawn, abortRun,
  startSubagentWorker, failChildRowBestEffort, parseChildCapacity,
  // issue #1303 T9：脱离式后台子的三个可见面。
  sendDetachedAck, reportDetachedChildTerminal, subagentCancelRequest,
  // issue #1303（评审 #1322）：宿主权威终止归一 + watchdog 巡检（detached 子不该让父免死）。
  hostAuthoritativeChildReason, sweepWatchdog,
  // issue #1303（评审 #1322 二轮）：子强杀同源终止码 + 关停清重试 timer。
  subagentExitCode, clearDetachedRetryTimers,
  // issue #1303（评审 #1322 四轮）：终止码→termination 唯一归一表（timeout→aborted）。
  rosterTerminationForCode,
  // issue #1303（评审 #1322 三轮）：关停入口（验证 shutdown() 真调用清理）。
  shutdown,
  state, InternalError,
} = await import('../agentd.js');
import { ipcRequest, testSetDetachedSeedSink } from '../worker.js';
// issue #1303 T9：预置名册 running 记录 + 抢一个租约槽，验证终态写回后槽被还。
import { writeRecord, acquire, readRecord, release } from 'erix-agent/tools';

test.after(() => { fs.rmSync(process.env.FDE_HOME, { recursive: true, force: true }); });

const AGENTD_SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'agentd.js');

const PARENT_RUN = '11111111-1111-4111-8111-111111111111';
const PARENT_SESSION = '22222222-2222-4222-8222-222222222222';
const PARENT_TOKEN = 'parent-lease-token';
const CHILD_KEY = 'sub-33333333-3333-4333-8333-333333333333';
const CHILD_DB_RUN = '44444444-4444-4444-8444-444444444444';
const CHILD_SESSION = '33333333-3333-4333-8333-333333333333';
const CHILD_TOKEN = 'child-lease-token';

/**
 * portal `POST /api/internal/subagent-sessions`（`task` 模式）的**真实响应形状**（portal.md §9.12a）：
 * 平铺五键（session_id / run_id / claim_token / lease_until / replayed）**外加**嵌套的 `ticket` 对象
 * （`assembleSubagentTicket` 产物：`{queue_id, claim_token, lease_expires_at, run: {...}, session_kind, lease_until}`）。
 *
 * ⚠ 为什么单测必须用它而不是平铺 `{run, claim_token}`（真机 e2e 抓出的缺陷）：agentd 曾把**顶层响应**
 * 当 ticket 读（`resp.run`）⇒ 恒 falsy ⇒ 每个子 run 都被判 `subagent_session_unsupported` 秒死；
 * 而 runner 单测自己 mock 了平铺形状、portal 单测断言嵌套 `ticket` ⇒ 两边都不红。契约以 portal.md §9.12a 为准。
 */
function ticketResponse(runExtra = {}) {
  return {
    session_id: CHILD_SESSION,
    run_id: CHILD_DB_RUN,
    claim_token: CHILD_TOKEN,
    lease_until: new Date(Date.now() + 90_000).toISOString(),
    replayed: false,
    ticket: {
      queue_id: 'q-e2e',
      claim_token: CHILD_TOKEN,
      lease_expires_at: new Date(Date.now() + 90_000).toISOString(),
      session_kind: 'subagent',
      lease_until: new Date(Date.now() + 90_000).toISOString(),
      run: { id: CHILD_DB_RUN, session_id: CHILD_SESSION, attempt: 1, ...runExtra },
    },
  };
}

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
    assert.equal(put.body.termination.reason, 'failed', '评审 #1322 五轮 P1：timeout 强杀归一为引擎合法值 failed（不再误归 aborted，前端 aborted=用户停止）；事实留在 error.code');
    assert.equal(put.body.error.code, 'timeout', 'P1a：非 aborted 带 error（事实保留 timeout）');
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
    data: ticketResponse(),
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
  assert.match(src, /const SUBAGENT_U2_MAX_RETRIES\s*=\s*5;/, '子/父 stop U2 上限常量在');
  // #1314 Y3：finishRun 按 dropReason 分三档（子 / 父 stop / 其它）。
  assert.match(src, /const isStop = ctx\.dropReason === 'stop_request' \|\| ctx\.dropReason === 'stop_heartbeat';/,
    'Y3：isStop 识别停止类 dropReason（撤 Y3 ⇒ 无此行 ⇒ 本锁红）');
  // ① 子：有界 5 次，重试判据按 dropReason（不再用 !ctx.dropped）。
  assert.match(src, /if \(isSub\) \{\s*maxRetries = SUBAGENT_U2_MAX_RETRIES;/, '子 U2 有界 maxRetries');
  assert.match(src, /retryable = \(\) => ctx\.dropReason !== 'lease_lost' && ctx\.dropReason !== 'revoked';/,
    'S1：子 U2 按 dropReason 判重试（撤 S1→退回 !ctx.dropped ⇒ 本锁红）');
  // ② 父且 stop：有界 5 次且遇 5xx 重试（真实 payload 不丢给 reaper）。
  assert.match(src, /else if \(isStop\) \{\s*maxRetries = SUBAGENT_U2_MAX_RETRIES;\s*retryable = \(\) => true;/,
    'Y3：父 stop 类有界重试（撤 Y3⇒父退回 !ctx.dropped 恒 false ⇒ 本锁红）');
  // ③ 其它（非 stop 的 dropped/正常）：父正常终态无限重试，dropped 即停。
  assert.match(src, /maxRetries = Infinity;\s*retryable = \(\) => !ctx\.dropped;/,
    '父正常终态维持无限重试、dropped 即停（口径不变）');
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

// ---------------------------------------------------------------------------
// #1314 复核阻断/应修项行为测（B2–B5 / S1 / S3 / S5）
// ---------------------------------------------------------------------------
test('B2 子 cwd fail-closed：父 projectDir 不可解析 ⇒ invalid_cwd（不再拿请求目录当根放行）', async () => {
  const parent = parentCtx();
  parent.projectDir = '/nonexistent-erix-1314-parent-dir'; // realpathSync 必抛
  const { sent, worker } = captureWorker();
  parent.worker = worker;
  let reachedTicket = false;
  const http = stubFetch(() => ({ status: 200, data: {} }));
  try {
    await subagentRunRequest(parent, { req_id: 7, child_run_id: CHILD_KEY, task: 't', cwd: os.tmpdir() },
      { request: async () => { reachedTicket = true; return { data: ticketResponse() }; } });
    const resp = sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE);
    assert.equal(resp.ok, false);
    assert.equal(resp.error.code, 'invalid_cwd', '父目录解析失败要 fail closed');
    assert.equal(reachedTicket, false, '越界校验失败不该去申请 ticket');
    assert.equal(http.calls.length, 0, '越界校验失败不发任何 HTTP');
  } finally { http.restore(); }
});

test('B2 父无 projectDir ⇒ invalid_cwd（fail closed）', async () => {
  const parent = parentCtx();
  parent.projectDir = null;
  const { sent, worker } = captureWorker();
  parent.worker = worker;
  const http = stubFetch(() => ({ status: 200, data: {} }));
  try {
    await subagentRunRequest(parent, { req_id: 7, child_run_id: CHILD_KEY, task: 't', cwd: os.tmpdir() }, { request: async () => ({ data: {} }) });
    assert.equal(sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE).error.code, 'invalid_cwd');
  } finally { http.restore(); }
});

test('B3 权威 deadline：ticket 晚到、预算起子前已耗尽 ⇒ 不 spawn、终结子行、回 timeout', async () => {
  const parent = parentCtx();
  parent.projectDir = os.tmpdir();
  const { sent, worker } = captureWorker();
  parent.worker = worker;
  state.runs.set(PARENT_RUN, parent); // 父存活 ⇒ 过 parent_gone，靠 deadline 拦
  const http = stubFetch(() => ({ status: 200, data: {} }));
  try {
    await subagentRunRequest(parent, { req_id: 9, child_run_id: CHILD_KEY, task: 't', cwd: os.tmpdir(), deadlineMs: 1 }, {
      request: async () => { await new Promise((r) => setTimeout(r, 25)); return { data: ticketResponse() }; },
    });
    assert.equal(sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE).error.code, 'timeout', 'ticket 晚到、预算耗尽 ⇒ 回 timeout');
    assert.equal(state.runs.has(CHILD_DB_RUN), false, '不为已放弃的父 spawn 子');
    const put = http.calls.find((c) => c.method === 'PUT' && /\/state$/.test(c.path));
    assert.ok(put, '用子 token 终结 portal 子行');
    assert.equal(put.body.state, 'failed');
    assert.equal(put.body.error.code, 'timeout');
  } finally { http.restore(); state.runs.delete(PARENT_RUN); state.runs.delete(CHILD_DB_RUN); }
});

test('B4 停父竞态：finishing 中 dropped ⇒ 不补报零 usage（交 onWorkerFinished 收敛）', async () => {
  const ctx = makeRunCtx(PARENT_RUN);
  ctx.claimToken = PARENT_TOKEN; ctx.dropped = true; ctx.dropReason = 'stop_request'; ctx.finishing = true; ctx.worker = null; ctx.workerPid = null;
  state.runs.set(PARENT_RUN, ctx);
  const http = stubFetch(() => ({ status: 200, data: {} }));
  try {
    onWorkerExit(ctx, 143, null);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(http.calls.find((c) => c.method === 'PUT' && /\/state$/.test(c.path)), undefined, 'finishing=true ⇒ 不发零 usage 补报');
  } finally { http.restore(); state.runs.delete(PARENT_RUN); }
});

// #1314 Z3/B4：真重叠竞态——先启动 onWorkerFinished（**不 await**，U2 的 /state PUT 被桩挂住）
// → 立刻 onWorkerExit（dropped+stop_request）→ 释放挂起的 U2。因为 onWorkerFinished 在首个 await
// 前就同步置了 finishing=true ⇒ onWorkerExit 看到 finishing ⇒ no-op ⇒ 只发生**一次**带真实 usage 的
// PUT、无零 usage 补报、cleanupRun 只跑一次（可观察等价物：全程只 1 次 /state + run 从 state.runs 消失）。
test('Z3/B4 真重叠：U2 未落地时 worker 退出 ⇒ 只一次 PUT（真实 usage）、无零补报、cleanup 一次', async () => {
  const ctx = makeRunCtx(PARENT_RUN);
  ctx.claimToken = PARENT_TOKEN; ctx.dropped = true; ctx.dropReason = 'stop_request'; ctx.worker = null; ctx.workerPid = null; ctx.finishing = false;
  state.runs.set(PARENT_RUN, ctx);
  let putCount = 0; let realPut = null; let resolveState;
  const statePut = new Promise((r) => { resolveState = r; });
  const http = controllableFetch((rec) => {
    if (rec.method === 'PUT' && /\/state$/.test(rec.path)) { putCount += 1; realPut = rec.body; return statePut; } // U2 挂住
    return ok200();
  });
  try {
    const finished = onWorkerFinished(ctx, { ok: true, termination: { reason: 'end_turn' }, usage: { input_tokens: 7, output_tokens: 2 }, rounds: 4, final_text: 'done' });
    await new Promise((r) => setTimeout(r, 20)); // 让 onWorkerFinished 走到 await finishRun（/state PUT 已发起并挂住）
    assert.equal(putCount, 1, '重叠窗口前已发出一次真实 usage 的 U2');
    onWorkerExit(ctx, 143, null); // 退出信号在 U2 未落地时到达 ⇒ 见 finishing ⇒ no-op，不补零 usage
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(putCount, 1, '重叠窗口内 onWorkerExit 未补第 2 次 PUT（撤 Y3/B4→会多一次零 usage）');
    assert.equal(realPut.usage.input_tokens, 7);
    assert.equal(realPut.rounds, 4);
    resolveState({ status: 200, text: async () => '' }); // 释放挂起的 U2
    await finished;
    assert.equal(putCount, 1, 'U2 落地后仍只一次（cleanupRun 不再发终态）');
    assert.equal(state.runs.has(PARENT_RUN), false, 'cleanupRun 已清场（capacity 释放一次）');
  } finally { http.restore(); state.runs.delete(PARENT_RUN); }
});

test('B4 非 finishing 的 stop ⇒ 补报 aborted（零 usage，真实载荷无从取得）', async () => {
  const ctx = makeRunCtx(PARENT_RUN);
  ctx.claimToken = PARENT_TOKEN; ctx.dropped = true; ctx.dropReason = 'stop_request'; ctx.finishing = false; ctx.worker = null; ctx.workerPid = null;
  state.runs.set(PARENT_RUN, ctx);
  const http = stubFetch(() => ({ status: 200, data: {} }));
  try {
    onWorkerExit(ctx, 0, null); // 没先跑 onWorkerFinished ⇒ 未收到 RUN_FINISHED
    await new Promise((r) => setTimeout(r, 30));
    const put = http.calls.find((c) => c.method === 'PUT' && /\/state$/.test(c.path));
    assert.ok(put, '非 finishing ⇒ 仍补报终态');
    assert.equal(put.body.state, 'finished');
    assert.equal(put.body.termination.reason, 'aborted');
    assert.equal(put.body.usage.input_tokens, 0, 'Y3：无真实载荷 ⇒ aborted 零用量补报（不再有 lastRunFinishedMsg 复用）');
  } finally { http.restore(); state.runs.delete(PARENT_RUN); }
});

test('Y3 父 stop 类 dropReason + 5xx ⇒ 真实 payload 有界重试（撤 Y3→只 1 次）', async () => {
  const ctx = makeRunCtx(PARENT_RUN);
  ctx.claimToken = PARENT_TOKEN; ctx.dropped = true; ctx.dropReason = 'stop_request'; ctx.finishing = false; ctx.worker = null; ctx.workerPid = null;
  state.runs.set(PARENT_RUN, ctx);
  let putCount = 0;
  // 前两次 503、第三次成功 ⇒ 快验证“确实重试了”（而非一次就放弃）；上界 5 由 L8b 源码锁保证（真实退避跑满 5 次约 47s，不值得在行为测里等）。
  const http = stubFetch(({ method, path }) => { if (method === 'PUT' && /\/state$/.test(path)) { putCount += 1; return putCount <= 2 ? { status: 503, data: { error: { code: 'http_503', message: 'down' } } } : { status: 200, data: {} }; } return { status: 200, data: {} }; });
  try {
    await onWorkerFinished(ctx, { ok: true, termination: { reason: 'end_turn' }, usage: { input_tokens: 3, output_tokens: 1 }, rounds: 2, final_text: 'x' });
    assert.equal(putCount, 3, `父 stop 的真实 payload 遇 5xx 会重试（实际 ${putCount}；撤 Y3 ⇒ retryable=false ⇒ 只 1 次）`);
  } finally { http.restore(); state.runs.delete(PARENT_RUN); }
});

test('B5 failChildRowBestEffort：有 runId+claimToken ⇒ PUT /runs/<id>/state failed；缺 token 不发；lease_lost 不抛', async () => {
  const http = stubFetch(() => ({ status: 200, data: {} }));
  try {
    await failChildRowBestEffort({ runId: CHILD_DB_RUN, claimToken: CHILD_TOKEN }, 'fork_failed', 'boom');
    const put = http.calls.find((c) => c.method === 'PUT' && new RegExp(CHILD_DB_RUN).test(c.path));
    assert.ok(put, 'PUT 到子 run 的 /state');
    assert.equal(put.body.state, 'failed');
    assert.equal(put.body.error.code, 'fork_failed');
    assert.equal(put.body.usage.input_tokens, 0);
    const before = http.calls.length;
    await failChildRowBestEffort({ runId: CHILD_DB_RUN }, 'x', 'y'); // 缺 claim_token
    assert.equal(http.calls.length, before, '缺 claim_token 不发 PUT');
  } finally { http.restore(); }
});

test('B5 failChildRowBestEffort：lease_lost 409 幂等跳过不抛', async () => {
  const http = stubFetch(() => ({ status: 409, data: { error: { code: 'lease_lost', message: 'x' } } }));
  try {
    await failChildRowBestEffort({ runId: CHILD_DB_RUN, claimToken: CHILD_TOKEN }, 'timeout', 't'); // 不抛即通过
  } finally { http.restore(); }
});

test('B5 旧 portal（平铺 run_id/claim_token、无 run.id）⇒ 用子 token 终结子行 + 回 unsupported', async () => {
  const parent = parentCtx();
  parent.projectDir = os.tmpdir();
  const { sent, worker } = captureWorker();
  parent.worker = worker; state.runs.set(PARENT_RUN, parent);
  const http = stubFetch(() => ({ status: 200, data: {} }));
  try {
    await subagentRunRequest(parent, { req_id: 11, child_run_id: CHILD_KEY, task: 't', cwd: os.tmpdir() },
      { request: async () => ({ data: { run_id: CHILD_DB_RUN, claim_token: CHILD_TOKEN } }) }); // 旧 portal 平铺，无 run
    assert.equal(sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE).error.code, 'subagent_session_unsupported');
    const put = http.calls.find((c) => c.method === 'PUT' && new RegExp(CHILD_DB_RUN).test(c.path));
    assert.ok(put, '旧 portal 也要用平铺子 token 终结 portal 子行');
    assert.equal(put.body.state, 'failed');
    assert.equal(put.body.error.code, 'subagent_session_unsupported');
  } finally { http.restore(); state.runs.delete(PARENT_RUN); state.runs.delete(CHILD_DB_RUN); }
});

test('E2E 回归：portal 真实响应形状（平铺五键 + 嵌套 ticket）必须被认成完整子 ticket，不得判 unsupported', async () => {
  // 真机 e2e（#1301 合后首次真栈验收）抓到的缺陷：agentd 曾把顶层响应当 ticket 读（`resp.run` 恒 undefined）
  // ⇒ 每个 delegate 子 run 都秒死在 `subagent_session_unsupported`。这里用**真实 portal 响应形状**走一遍：
  // 拿到 ticket 后应当进入起子前复核（本用例把父置为不在 state.runs ⇒ 应回 parent_gone，而不是 unsupported）。
  const parent = parentCtx();
  parent.projectDir = os.tmpdir();
  const { sent, worker } = captureWorker();
  parent.worker = worker; // 不在 state.runs ⇒ parentCanReceiveChild false
  const http = stubFetch(() => ({ status: 200, data: {} }));
  try {
    await subagentRunRequest(parent, { req_id: 17, child_run_id: CHILD_KEY, task: 't', cwd: os.tmpdir() },
      { request: async () => ({ data: ticketResponse() }) });
    const resp = sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE);
    assert.equal(resp.error.code, 'parent_gone',
      `嵌套 ticket 必须被识别（撤掉 unwrap ⇒ 这里会是 subagent_session_unsupported）；实际：${JSON.stringify(resp.error)}`);
  } finally { http.restore(); state.runs.delete(CHILD_DB_RUN); }
});

test('B5 parent_gone：子行已建 ⇒ 用子 token 终结（PUT failed）+ 回 parent_gone', async () => {
  const parent = parentCtx();
  parent.projectDir = os.tmpdir();
  const { sent, worker } = captureWorker();
  parent.worker = worker; // 不放进 state.runs ⇒ parentCanReceiveChild false
  const http = stubFetch(() => ({ status: 200, data: {} }));
  try {
    await subagentRunRequest(parent, { req_id: 13, child_run_id: CHILD_KEY, task: 't', cwd: os.tmpdir() },
      { request: async () => ({ data: ticketResponse() }) });
    assert.equal(sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE).error.code, 'parent_gone');
    assert.equal(state.runs.has(CHILD_DB_RUN), false, '不 spawn');
    assert.ok(http.calls.find((c) => c.method === 'PUT' && new RegExp(CHILD_DB_RUN).test(c.path)), 'parent_gone 终结子行');
  } finally { http.restore(); state.runs.delete(CHILD_DB_RUN); }
});

test('S1 子 U2 在 5xx（dropReason 非 lease/revoked）会重试（撤 S1→!dropped=false ⇒ 只 1 次）', async () => {
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker;
  const child = childInFlight(parent);
  child.worker = { connected: true, send: () => {} }; child.workerPid = 2;
  child.dropped = true; child.dropReason = 'child_timeout'; // dropped=true：撤 S1 的 `!ctx.dropped` 会使 retryable 恒 false
  let putCount = 0;
  const http = stubFetch(({ path }) => {
    if (/\/state$/.test(path)) { putCount += 1; if (putCount >= 2) child.dropReason = 'lease_lost'; return { status: 503, data: { error: { code: 'http_503', message: 'down' } } }; }
    return { status: 200, data: {} };
  });
  try {
    await onWorkerFinished(child, { ok: true, termination: { reason: 'end_turn' }, final_text: 'x', usage: { input_tokens: 1, output_tokens: 1 }, rounds: 1 });
    assert.ok(sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE), '仍回父');
    assert.ok(putCount >= 2, `子 U2 5xx 应重试（实际 ${putCount} 次；撤 S1 ⇒ 只 1 次）`);
    assert.equal(state.runs.has(CHILD_DB_RUN), false, '最终清场');
  } finally { http.restore(); state.runs.delete(CHILD_DB_RUN); state.runs.delete(PARENT_RUN); }
});

test('S3 同 child key 不同 req_id ⇒ child_already_running；同 req_id 幂等不回包（均不 spawn）', async () => {
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker;
  const existing = childInFlight(parent);
  existing.parentReqId = 5;
  try {
    const gotSame = await startSubagentWorker({ run: { id: CHILD_DB_RUN }, claim_token: CHILD_TOKEN }, { parentCtx: parent, childKey: CHILD_KEY, task: 't', cwd: os.tmpdir(), deadlineMs: 1000, reqId: 5 });
    assert.equal(gotSame, existing, '同 req_id 幂等返回已存在 ctx');
    assert.equal(sent.filter((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE).length, 0, '同 req_id 不回包');
    const gotDiff = await startSubagentWorker({ run: { id: CHILD_DB_RUN }, claim_token: CHILD_TOKEN }, { parentCtx: parent, childKey: CHILD_KEY, task: 't', cwd: os.tmpdir(), deadlineMs: 1000, reqId: 99 });
    assert.equal(gotDiff, existing);
    assert.equal(sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE).error.code, 'child_already_running', '不同 req_id ⇒ child_already_running');
  } finally { state.runs.delete(CHILD_DB_RUN); state.runs.delete(PARENT_RUN); }
});

test('S5 parseChildCapacity 行为：非法值回落 2、`0` 有效、合法正数生效（+ CFG 调用点回落 ERIX_DELEGATE_MAX）', () => {
  assert.equal(parseChildCapacity(undefined), 2, '都没给 ⇒ 默认 2');
  assert.equal(parseChildCapacity('3'), 3, '合法正数生效');
  assert.equal(parseChildCapacity('0'), 0, '`0` 合法（完全不允许子）');
  assert.equal(parseChildCapacity('abc'), 2, 'NaN ⇒ 2');
  assert.equal(parseChildCapacity('2.5'), 2, '小数 ⇒ 2');
  assert.equal(parseChildCapacity('-1'), 2, '负数 ⇒ 2');
  assert.equal(parseChildCapacity(''), 2, '空串 ⇒ 2');
  assert.equal(parseChildCapacity(0), 0, 'Z4：数字 0 合法（不是回落 2）');
  assert.equal(parseChildCapacity(null), 2, 'Z4：null ⇒ 2');
  // 撤 S5（`Number.isSafeInteger` 校验没了）时，'abc'→NaN 会直接返回 NaN（非 2）⇒ 本测红。
  assert.ok(Number.isSafeInteger(parseChildCapacity('abc')), '返回值必为安全整数（撤校验⇒NaN⇒本断言红）');
  // 读形必须留在调用点的 `process.env.*` 字面量（否则 env 扫描器认不到⇒例外条目会被判过期），且缺省回落 ERIX_DELEGATE_MAX。
  const src = fs.readFileSync(AGENTD_SRC, 'utf8');
  assert.match(src, /childCapacity: parseChildCapacity\(process\.env\.ERIX_AGENTD_CHILD_CAPACITY \|\| process\.env\.ERIX_DELEGATE_MAX\)/,
    'CFG 必须写 `process.env.ERIX_AGENTD_CHILD_CAPACITY || process.env.ERIX_DELEGATE_MAX`（扫描可见 + 回落三腿键）');
});

// ---------------------------------------------------------------------------
// #1314 X1/X2/Y1/Y2（PUT running 后的 spawn 前复检 + 回包不被终态写拖住）
// ---------------------------------------------------------------------------
function controllableFetch(onRequest) {
  const calls = [];
  const prev = globalThis.fetch;
  globalThis.fetch = (url, opts = {}) => {
    const pathOnly = String(url).replace(/^https?:\/\/[^/]+/, '');
    let body; try { body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body; } catch { body = opts.body; }
    const rec = { method: opts.method, path: pathOnly, body }; calls.push(rec);
    return onRequest(rec) ?? Promise.resolve({ status: 200, text: async () => '' });
  };
  return { calls, restore: () => { globalThis.fetch = prev; } };
}
const ok200 = () => Promise.resolve({ status: 200, text: async () => '' });

test('X1：PUT running 吃掉剩余预算 ⇒ spawn 前重算过期 ⇒ 不 spawn、终结子行、回父 timeout', async () => {
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker; parent.workerPid = null; state.runs.set(PARENT_RUN, parent);
  const http = controllableFetch((rec) => {
    if (rec.method === 'PUT' && /\/state$/.test(rec.path) && rec.body?.state === 'running') {
      return new Promise((r) => setTimeout(() => r({ status: 200, text: async () => '' }), 30)); // PUT 耗 30ms
    }
    return ok200();
  });
  try {
    const deadlineAt = Date.now() + 5; // 预算 5ms < PUT 30ms ⇒ 回来后必过期
    const ret = await startSubagentWorker(
      { run: { id: CHILD_DB_RUN, session_id: CHILD_SESSION }, claim_token: CHILD_TOKEN },
      { parentCtx: parent, childKey: CHILD_KEY, task: 't', cwd: os.tmpdir(), deadlineMs: 5, deadlineAt, reqId: 21 },
    );
    assert.equal(ret, null, 'X1：预算耗尽 ⇒ 返回 null不 spawn');
    assert.equal(state.runs.has(CHILD_DB_RUN), false, '子 ctx 已摘除');
    const resp = sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE);
    assert.ok(resp && resp.ok === false && resp.error.code === 'timeout', '回父 timeout');
    assert.ok(http.calls.find((c) => c.method === 'PUT' && /\/state$/.test(c.path) && c.body?.state === 'failed'), '子行收到 PUT failed');
    assert.equal(sent.filter((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE).length, 1, '只回一次');
  } finally { http.restore(); state.runs.delete(PARENT_RUN); state.runs.delete(CHILD_DB_RUN); }
});

test('X2a：父在 PUT running 挂起窗口内被 stop_request ⇒ 不 spawn、子行写 aborted 形状（无 error）、回父失败', async () => {
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker; parent.workerPid = null; state.runs.set(PARENT_RUN, parent);
  let resolveRunning;
  const runningPending = new Promise((r) => { resolveRunning = r; });
  const http = controllableFetch((rec) => {
    if (rec.method === 'PUT' && /\/state$/.test(rec.path) && rec.body?.state === 'running') return runningPending;
    return ok200();
  });
  try {
    const p = startSubagentWorker(
      { run: { id: CHILD_DB_RUN, session_id: CHILD_SESSION }, claim_token: CHILD_TOKEN },
      { parentCtx: parent, childKey: CHILD_KEY, task: 't', cwd: os.tmpdir(), deadlineMs: 100000, deadlineAt: null, reqId: 23 },
    );
    await settle(); await settle(); // 让控制流进入 await PUT running（子已入 state.runs / foregroundChildren）
    assert.equal(state.runs.has(CHILD_DB_RUN), true, '挂起期间子 ctx 已在 state.runs');
    abortRun(parent, 'stop_request'); // 级联把子 abortRun（dropReason=stop_request）
    resolveRunning({ status: 200, text: async () => '' });
    const ret = await p;
    assert.equal(ret, null, 'X2：不 spawn ⇒ 返回 null');
    assert.equal(state.runs.has(CHILD_DB_RUN), false, '子 ctx 已摘除（无孤儿子）');
    assert.ok(sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE && m.ok === false), '父收到失败回包');
    // #1314 Z2：stop 类 ⇒ 子行必须是 finished/aborted、**不带 error**（与「子启动后被 stop」同口径）。
    const put = http.calls.find((c) => c.method === 'PUT' && /\/state$/.test(c.path) && c.body?.state !== 'running');
    assert.ok(put, '子行收到终态 PUT');
    assert.equal(put.body.state, 'finished', 'Z2：stop 类写 finished（非 failed）');
    assert.equal(put.body.termination.reason, 'aborted', 'Z2：stop 类 termination=aborted');
    assert.equal(put.body.error, undefined, 'Z2：aborted 形状不带 error 字段');
  } finally { http.restore(); state.runs.delete(PARENT_RUN); state.runs.delete(CHILD_DB_RUN); }
});

test('X2b：父在 PUT running 挂起窗口内离场（parent_gone）⇒ 子行仍写 failed + error（与 Z2 aborted 形状对分）', async () => {
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker; parent.workerPid = null; state.runs.set(PARENT_RUN, parent);
  let resolveRunning;
  const runningPending = new Promise((r) => { resolveRunning = r; });
  const http = controllableFetch((rec) => {
    if (rec.method === 'PUT' && /\/state$/.test(rec.path) && rec.body?.state === 'running') return runningPending;
    return ok200();
  });
  try {
    const p = startSubagentWorker(
      { run: { id: CHILD_DB_RUN, session_id: CHILD_SESSION }, claim_token: CHILD_TOKEN },
      { parentCtx: parent, childKey: CHILD_KEY, task: 't', cwd: os.tmpdir(), deadlineMs: 100000, deadlineAt: null, reqId: 24 },
    );
    await settle(); await settle();
    // 父从 state.runs 消失（未 abortRun ⇒ ctx.dropped 仍假，但 parentCanReceiveChild=false）⇒ X2 的 parent_gone 支。
    state.runs.delete(PARENT_RUN);
    resolveRunning({ status: 200, text: async () => '' });
    const ret = await p;
    assert.equal(ret, null, 'X2b：不 spawn ⇒ 返回 null');
    assert.equal(state.runs.has(CHILD_DB_RUN), false, '子 ctx 已摘除');
    assert.ok(sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE && m.ok === false), '父收到失败回包');
    const put = http.calls.find((c) => c.method === 'PUT' && /\/state$/.test(c.path) && c.body?.state !== 'running');
    assert.ok(put, '子行收到终态 PUT');
    assert.equal(put.body.state, 'failed', 'Z2：parent_gone 仍写 failed');
    assert.equal(put.body.error?.code, 'parent_gone', 'Z2：非 stop 类仍带 error');
  } finally { http.restore(); state.runs.delete(PARENT_RUN); state.runs.delete(CHILD_DB_RUN); }
});

test('Y1：走真入口 onWorkerMessage 的 STORE_REQUEST 409 lease_lost ⇒ dropReason 置 lease_lost ⇒ onWorkerFinished 跳过 U2、仍回父清场', async () => {
  const parent = parentCtx();
  const { sent, worker: parentWorker } = captureWorker();
  parent.worker = parentWorker;
  const child = childInFlight(parent);
  child.worker = { connected: true, send: () => {} }; child.workerPid = 2;
  let finishPut = 0;
  const http = stubFetch(({ method, path }) => { if (method === 'PUT' && /\/state$/.test(path)) finishPut += 1; return { status: 200, data: {} }; });
  try {
    await onWorkerMessage(child, {}, { type: MSG.STORE_REQUEST, req_id: 1, method: 'appendRound', args: [] },
      { handleStore: async () => { throw new InternalError(409, 'lease_lost', 'lease stolen', false); } });
    await settle();
    assert.equal(child.dropped, true, 'lease_lost 置 dropped');
    assert.equal(child.dropReason, 'lease_lost', 'Y1：dropReason 同步置 lease_lost（撤 Y1 ⇒ undefined ⇒ 本断言红）');
    await onWorkerFinished(child, { ok: true, termination: { reason: 'end_turn' }, final_text: 'x', usage: { input_tokens: 1, output_tokens: 1 }, rounds: 1 });
    assert.equal(finishPut, 0, 'lease_lost ⇒ 跳过 U2（不写 /state）');
    assert.ok(sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE), '仍回父');
    assert.equal(state.runs.has(CHILD_DB_RUN), false, '清场');
  } finally { http.restore(); state.runs.delete(CHILD_DB_RUN); state.runs.delete(PARENT_RUN); }
});

test('Y2：portal 子行终结 PUT 挂起 ⇒ 父立刻拿到回包、reservedSubagents 立即释放（不拖到 PUT）', async () => {
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker; parent.projectDir = os.tmpdir(); // cwd 校验需要父有项目目录，才会走到 parent_gone
  // 父**不在** state.runs ⇒ parentCanReceiveChild=false ⇒ 走 parent_gone 分支（那里 trackTerminal 一个挂起的 PUT）。
  let hangResolve;
  const hang = new Promise((r) => { hangResolve = r; });
  const http = controllableFetch((rec) => {
    if (rec.method === 'PUT' && /\/state$/.test(rec.path)) return hang; // 终结子行的 PUT 挂起
    return ok200();
  });
  try {
    await subagentRunRequest(parent, { req_id: 31, child_run_id: CHILD_KEY, task: 't', cwd: os.tmpdir() },
      { request: async () => ({ data: ticketResponse() }) });
    const resp = sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE);
    assert.ok(resp && resp.error.code === 'parent_gone', '父立即拿到 parent_gone 回包（PUT 挂起不拖住回包）');
    assert.equal(state.reservedSubagents, 0, 'Y2：预留立即释放（撤 Y2→await hang⇒ 这行到不了/超时）');
    hangResolve({ status: 200, text: async () => '' });
  } finally { http.restore(); state.runs.delete(CHILD_DB_RUN); }
});

test('Z1：requestSubagentTicket 回 409 lease_lost ⇒ 父走租约丢失收敛（dropped+dropReason+abortRun）、回父 lease_lost、预留归零', async () => {
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker; parent.workerPid = null; parent.projectDir = os.tmpdir(); parent.claimToken = PARENT_TOKEN;
  state.runs.set(PARENT_RUN, parent); // 父在 state.runs：abortRun 可被 lookup/级联前台子
  try {
    await subagentRunRequest(parent, { req_id: 41, child_run_id: CHILD_KEY, task: 't', cwd: os.tmpdir() },
      { request: async () => { throw new InternalError(409, 'lease_lost', 'lease stolen', false); } });
    assert.equal(parent.dropped, true, 'Z1：lease_lost 置父 dropped');
    assert.equal(parent.dropReason, 'lease_lost', 'Z1：dropReason=lease_lost（与 abortRun 一致）');
    const resp = sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE);
    assert.ok(resp && resp.ok === false && resp.error.code === 'lease_lost', 'Z1：父收到 lease_lost 错误回包');
    // ⚠ 这条才是「真的收敛了」的判据：`abortRun` 若被 `if (ctx.dropped) return` 短路（先手写 dropped 再调它），
    //   dropped/dropReason 照样对，但 ABORT 发不出去、worker 不被杀 ⇒ 父继续跑。必须断言 ABORT 到了 worker。
    assert.ok(sent.some((m) => m.type === MSG.ABORT && m.run_id === PARENT_RUN), 'Z1：父 worker 收到 ABORT（abortRun 没被 dropped 短路）');
    assert.equal(state.reservedSubagents, 0, 'Z1：预留归零（finally）');
  } finally { state.runs.delete(PARENT_RUN); state.runs.delete(CHILD_DB_RUN); }
});

// #1314 W1：abortRun 的 abortSignaled/dropped 拆分——预先只置了 dropped（未走 abortRun）的父，
// 后续 ticket 的 lease_lost 不能再被 `if (ctx.dropped) return` 吞成 no-op。
test('W1：父预 dropped（dropReason 未设）后 ticket 回 409 lease_lost ⇒ abort 仍执行（发 ABORT、补 dropReason、级联停子）', async () => {
  const parent = parentCtx();
  const pw = captureWorker();
  parent.worker = pw.worker; parent.workerPid = null; parent.projectDir = os.tmpdir();
  parent.dropped = true; // 模拟 MCP / STORE_REQUEST lease-lost 先置 dropped（但未走 abortRun）
  state.runs.set(PARENT_RUN, parent);
  const child = childInFlight(parent); // 前台子入 state.runs + foregroundChildren
  const cw = captureWorker(); child.worker = cw.worker; child.workerPid = null;
  try {
    await subagentRunRequest(parent, { req_id: 42, child_run_id: CHILD_KEY, task: 't', cwd: os.tmpdir() },
      { request: async () => { throw new InternalError(409, 'lease_lost', 'stolen', false); } });
    assert.ok(pw.sent.find((m) => m.type === MSG.ABORT && m.run_id === PARENT_RUN), 'W1：父 worker 收到 ABORT（撤 abortSignaled 拆分→abortRun 被 dropped 短路→无 ABORT⇒红）');
    assert.equal(parent.dropReason, 'lease_lost', 'W1：pre-dropped 但 dropReason 未设 ⇒ abortRun 补 lease_lost');
    assert.equal(child.dropped, true, 'W1：前台子被级联停');
    assert.ok(cw.sent.find((m) => m.type === MSG.ABORT && m.run_id === CHILD_DB_RUN), 'W1：子 worker 收到 ABORT');
    assert.equal(state.reservedSubagents, 0, 'W1：预留归零');
  } finally { state.runs.delete(PARENT_RUN); state.runs.delete(CHILD_DB_RUN); }
});

// #1314 W2：父状态类 409 的停止策略——不能把 409 一概当租约丢失。
test('W2：ticket 回 parent_container_mismatch ⇒ 回包 code 正确 + ABORT 到父 + dropReason=lease_lost', async () => {
  const parent = parentCtx();
  const pw = captureWorker();
  parent.worker = pw.worker; parent.workerPid = null; parent.projectDir = os.tmpdir();
  state.runs.set(PARENT_RUN, parent);
  try {
    await subagentRunRequest(parent, { req_id: 43, child_run_id: CHILD_KEY, task: 't', cwd: os.tmpdir() },
      { request: async () => { throw new InternalError(409, 'parent_container_mismatch', 'not my container', false); } });
    const resp = pw.sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE && m.req_id === 43);
    assert.ok(resp && resp.ok === false && resp.error.code === 'parent_container_mismatch', 'W2：回包 code=parent_container_mismatch');
    assert.ok(pw.sent.find((m) => m.type === MSG.ABORT && m.run_id === PARENT_RUN), 'W2：父被中止（发 ABORT）');
    assert.equal(parent.dropReason, 'lease_lost', 'W2：container_mismatch 同归 lease_lost');
    assert.equal(state.reservedSubagents, 0);
  } finally { state.runs.delete(PARENT_RUN); }
});

test('W2：ticket 回 parent_run_not_active ⇒ 回包 code 正确 + ABORT + dropReason=parent_run_not_active，且 onWorkerExit 走 reportTerminalAfterDrop（PUT 一次 aborted）', async () => {
  const parent = parentCtx();
  const pw = captureWorker();
  parent.worker = pw.worker; parent.workerPid = null; parent.projectDir = os.tmpdir();
  state.runs.set(PARENT_RUN, parent);
  try {
    await subagentRunRequest(parent, { req_id: 44, child_run_id: CHILD_KEY, task: 't', cwd: os.tmpdir() },
      { request: async () => { throw new InternalError(409, 'parent_run_not_active', 'cancelling', false); } });
    const resp = pw.sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE && m.req_id === 44);
    assert.ok(resp && resp.ok === false && resp.error.code === 'parent_run_not_active', 'W2：回包 code=parent_run_not_active');
    assert.ok(pw.sent.find((m) => m.type === MSG.ABORT && m.run_id === PARENT_RUN), 'W2：父被中止');
    assert.equal(parent.dropReason, 'parent_run_not_active', 'W2：dropReason=parent_run_not_active');
    assert.equal(state.reservedSubagents, 0, 'W2：预留归零');
    // 现在 worker 消失 ⇒ onWorkerExit 走 dropped 分支；parent_run_not_active 已被纳入 reportTerminalAfterDrop 触发条件。
    parent.worker = null; parent.workerPid = null; parent.finishing = false;
    const http = stubFetch((r) => ({ status: 200, data: {} }));
    try {
      onWorkerExit(parent, 1, null);
      await new Promise((r) => setTimeout(r, 30)); // 等 track 的 reportTerminalAfterDrop 完成
      const put = http.calls.find((c) => c.method === 'PUT' && /\/state$/.test(c.path));
      assert.ok(put, 'W2：onWorkerExit 对 parent_run_not_active 补报终态（PUT /state）');
      assert.equal(put.body.state, 'finished', 'W2：补报为 finished/aborted');
      assert.equal(put.body.termination.reason, 'aborted');
    } finally { http.restore(); }
  } finally { state.runs.delete(PARENT_RUN); }
});

test('W2：ticket 回 child_capacity_full ⇒ 只回包、父仍不 dropped、无 ABORT', async () => {
  const parent = parentCtx();
  const pw = captureWorker();
  parent.worker = pw.worker; parent.workerPid = null; parent.projectDir = os.tmpdir();
  state.runs.set(PARENT_RUN, parent);
  try {
    await subagentRunRequest(parent, { req_id: 45, child_run_id: CHILD_KEY, task: 't', cwd: os.tmpdir() },
      { request: async () => { throw new InternalError(409, 'child_capacity_full', 'full', false); } });
    const resp = pw.sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE && m.req_id === 45);
    assert.ok(resp && resp.ok === false && resp.error.code === 'child_capacity_full', 'W2：回包 code=child_capacity_full');
    assert.notEqual(parent.dropped, true, 'W2：其它 409 不动父 ctx（不 dropped）');
    assert.ok(!pw.sent.find((m) => m.type === MSG.ABORT), 'W2：无 ABORT（不中止父）');
    assert.equal(state.reservedSubagents, 0);
  } finally { state.runs.delete(PARENT_RUN); }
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

// ---------------------------------------------------------------------------
// issue #1303 T9：脱离式后台子（erix-agent 0.40.1 四端口的宿主侧）
// ---------------------------------------------------------------------------
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'erix-t9-')); }

test('T9-ACK sendDetachedAck：立即回 ok:true/detached:true 且**不**置 childResultSent（ack 不是终态）', () => {
  const { sent, worker } = captureWorker();
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent';
  child.parentRunId = PARENT_RUN;
  child.parentWorker = worker;
  child.parentReqId = 7;
  child.detachedBackground = true;
  sendDetachedAck(child);
  const ack = sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE);
  assert.ok(ack, '应发一条 SUBAGENT_RUN_RESPONSE ack');
  assert.equal(ack.req_id, 7);
  assert.equal(ack.ok, true);
  assert.equal(ack.result.detached, true, 'ack 带 detached:true');
  assert.equal(ack.result.state, 'running');
  assert.equal(child.childResultSent, false, 'ack 不置终态去重旗（终态仍要能落；makeRunCtx 初始为 false）');
  assert.equal(child.detachedAckSent, true);
});

test('T9-RECORD-OK replyToParent(detached) ⇒ recordChildTerminal 写名册 completed + 还租约，**不**再发 IPC 给父', () => {
  const dir = tmpDir();
  const rosterDir = path.join(dir, 'roster', PARENT_RUN);
  const leaseDir = path.join(dir, 'leases');
  fs.mkdirSync(rosterDir, { recursive: true });
  fs.mkdirSync(leaseDir, { recursive: true });
  writeRecord(rosterDir, { runId: CHILD_DB_RUN, state: 'running', updatedAt: 1, parentRunId: PARENT_RUN });
  const got = acquire(leaseDir, { runId: CHILD_DB_RUN, maxConcurrent: 2, now: Date.now() });
  assert.equal(got.ok, true, '预置：抢到槽');
  const { sent, worker } = captureWorker();
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent';
  child.parentRunId = PARENT_RUN;
  child.parentWorker = worker;
  child.parentReqId = 7;
  child.detachedBackground = true;
  child.detachedAckSent = true; // 已 ack ⇒ 终态不再发 IPC
  child.delegationDir = dir;
  child.delegateMaxConcurrent = 2;
  const res = replyToParent(child, { ok: true, result: { text: '最终答案', termination: 'end_turn' } });
  assert.equal(res, undefined);
  assert.equal(readRecord(rosterDir, CHILD_DB_RUN).state, 'completed', 'end_turn 归一后名册落 completed');
  assert.equal(child.childResultSent, true, 'replyToParent 置终态去重旗');
  assert.equal(sent.filter((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE).length, 0, 'detached 终态不再给父发 IPC');
  // 槽已还：再 release 应报 released:false。
  assert.equal(release(leaseDir, { runId: CHILD_DB_RUN, maxConcurrent: 2 }).released, false, '终态后槽已被 recordChildTerminal 归还');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('T9-RECORD-ABORT replyToParent(detached, ok:false code=aborted) ⇒ 名册落 aborted（不谎报 failed）', () => {
  const dir = tmpDir();
  const rosterDir = path.join(dir, 'roster', PARENT_RUN);
  fs.mkdirSync(rosterDir, { recursive: true });
  writeRecord(rosterDir, { runId: CHILD_DB_RUN, state: 'running', updatedAt: 1 });
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent';
  child.parentRunId = PARENT_RUN;
  child.detachedBackground = true;
  child.detachedAckSent = true;
  child.delegationDir = dir;
  child.parentWorker = { connected: false, send: () => {} };
  replyToParent(child, { ok: false, error: { code: 'aborted', message: 'stopped' } });
  assert.equal(readRecord(rosterDir, CHILD_DB_RUN).state, 'aborted', '被停子名册应为 aborted');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('T9-RECORD-NOTFOUND not_found 不凭空造记、纳入重试、耗尽不通知（评审 #1322 P1-1）', () => {
  // 真实 recordChildTerminal 对无记录返回 {ok:false, reason:'not_found'}（不造记）；评审要求这也触发重试。
  // 注入同形状的 recordFn（不碰真盘）驱动重试时序，断言耗尽不通知。
  let calls = 0;
  const notified = [];
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent';
  child.parentRunId = PARENT_RUN;
  child.detachedBackground = true;
  child.delegationDir = '/tmp/roster-notfound-never-touched';
  child.delegateMaxConcurrent = 2;
  const res = reportDetachedChildTerminal(child, { ok: true, result: { text: 'x', termination: 'end_turn' } }, {
    recordFn: () => { calls += 1; return { ok: false, reason: 'not_found' }; },
    scheduleRetry: (fn) => { fn(); return null; },
    retryDelays: [1, 1],
    scheduleSlow: () => null, // 慢重试不在此测跑（另测 T9-PENDING-SLOW-RETRY），此处只验快重试耗尽语义
    onRecorded: () => notified.push('NOTIFY'),
  });
  assert.equal(calls, 3, 'not_found 也触发重试（1 首次 + 2 重试）');
  assert.equal(res, undefined, 'not_found 耗尽 ⇒ 返回 undefined（不当成功）');
  assert.equal(notified.length, 0, 'not_found 从不通知（isRunAlive 保持 true，交 reaper）');
  assert.ok(!fs.existsSync('/tmp/roster-notfound-never-touched'), '不凭空造记：未碰真盘');
});

test('T9-CANCEL-FOUND 取消在跑的子 ⇒ abortRun(child_cancel) + 回 ok:true/aborted:true', () => {
  const { sent, worker } = captureWorker();
  const parent = parentCtx();
  parent.worker = worker;
  state.runs.set(PARENT_RUN, parent);
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent';
  child.childKey = CHILD_KEY; // 引擎 id（生产里所有子 ctx 都有；#1369 评审 BLOCKER-2：cancel 按 childKey 找）
  child.parentRunId = PARENT_RUN;
  child.detachedBackground = true; // 评审 #1322：cancel 路只服务 detached 子
  child.worker = { connected: false, send: () => {} }; // 断连 ⇒ abortRun 不走 5s SIGKILL 定时
  child.workerPid = null;
  state.runs.set(CHILD_DB_RUN, child);
  try {
    subagentCancelRequest(parent, { req_id: 9, child_run_id: CHILD_KEY });
    const resp = sent.find((m) => m.type === MSG.SUBAGENT_CANCEL_RESPONSE);
    assert.ok(resp, '应回一条 SUBAGENT_CANCEL_RESPONSE');
    assert.equal(resp.req_id, 9);
    assert.equal(resp.ok, true);
    assert.equal(resp.aborted, true);
    assert.equal(child.dropped, true, '子被 abortRun');
    assert.equal(child.dropReason, 'child_cancel');
  } finally {
    state.runs.delete(CHILD_DB_RUN);
    state.runs.delete(PARENT_RUN);
  }
});

test('T9-CANCEL-NOTFOUND 不在跑的 runId ⇒ ok:false reason=not_found（不许谎称取消成功）', () => {
  const { sent, worker } = captureWorker();
  const parent = parentCtx();
  parent.worker = worker;
  state.runs.set(PARENT_RUN, parent);
  try {
    subagentCancelRequest(parent, { req_id: 10, child_run_id: 'sub-not-here' });
    const resp = sent.find((m) => m.type === MSG.SUBAGENT_CANCEL_RESPONSE);
    assert.equal(resp.ok, false);
    assert.equal(resp.reason, 'not_found');
  } finally {
    state.runs.delete(PARENT_RUN);
  }
});

test('T9-CASCADE detached 后台子**不随父 abort 级联停**（父退出后子仍跑）', () => {
  const parent = parentCtx();
  parent.worker = { connected: false, send: () => {} };
  parent.workerPid = null;
  state.runs.set(PARENT_RUN, parent);
  const detached = makeRunCtx(CHILD_DB_RUN);
  detached.sessionKind = 'subagent';
  detached.parentRunId = PARENT_RUN;
  detached.worker = { connected: false, send: () => {} };
  detached.workerPid = null;
  detached.detachedBackground = true;
  state.runs.set(CHILD_DB_RUN, detached);
  parent.foregroundChildren.add(CHILD_DB_RUN);
  try {
    onWorkerExit(parent, 0, null); // 父正常退出：顶部级联对 detached 子跳过
    assert.notEqual(detached.dropped, true, '脱离式后台子不能被 parent_gone 级联停');
  } finally {
    state.runs.delete(CHILD_DB_RUN);
    state.runs.delete(PARENT_RUN);
  }
});

// ---------------------------------------------------------------------------
// issue #1303 评审 #1322 修复：取消越权 / watchdog 豁免 / 终态一致 / 终态通知重试
// ---------------------------------------------------------------------------
test('T9-CANCEL-CROSSPARENT 跨父取消被拒（别的父知道子 runId 也停不了）', () => {
  const { sent, worker } = captureWorker();
  const attacker = makeRunCtx('parent-attacker-0001');
  attacker.worker = worker;
  state.runs.set('parent-attacker-0001', attacker);
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent'; child.childKey = CHILD_KEY; child.parentRunId = PARENT_RUN; child.detachedBackground = true;
  child.worker = { connected: false, send: () => {} }; child.workerPid = null;
  state.runs.set(CHILD_DB_RUN, child);
  try {
    subagentCancelRequest(attacker, { req_id: 20, child_run_id: CHILD_KEY });
    const resp = sent.find((m) => m.type === MSG.SUBAGENT_CANCEL_RESPONSE);
    assert.equal(resp.ok, false);
    assert.equal(resp.reason, 'not_found');
    assert.notEqual(child.dropped, true, '跨父不得 abort 别人的子');
  } finally { state.runs.delete('parent-attacker-0001'); state.runs.delete(CHILD_DB_RUN); }
});

test('T9-CANCEL-TERMINAL 已进终态收敛（childResultSent）的子取消被拒（不谎报成功）', () => {
  const { sent, worker } = captureWorker();
  const parent = parentCtx(); parent.worker = worker;
  state.runs.set(PARENT_RUN, parent);
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent'; child.childKey = CHILD_KEY; child.parentRunId = PARENT_RUN; child.detachedBackground = true;
  child.childResultSent = true;
  child.worker = { connected: false, send: () => {} }; child.workerPid = null;
  state.runs.set(CHILD_DB_RUN, child);
  try {
    subagentCancelRequest(parent, { req_id: 21, child_run_id: CHILD_KEY });
    const resp = sent.find((m) => m.type === MSG.SUBAGENT_CANCEL_RESPONSE);
    assert.equal(resp.ok, false);
    assert.equal(resp.reason, 'not_found');
    assert.notEqual(child.dropped, true, '已终态的子不应被再次 abort');
  } finally { state.runs.delete(PARENT_RUN); state.runs.delete(CHILD_DB_RUN); }
});

test('T9-ADDGUARD startSubagentWorker 只在非 detached 时把子记入父 foregroundChildren（源码锁，撤实现即红）', () => {
  const src = fs.readFileSync(AGENTD_SRC, 'utf8');
  assert.match(src, /if \(!ctx\.detachedBackground\) parentCtx\.foregroundChildren\.add\(childRunId\)/,
    'detached 子不能记入父 foregroundChildren（否则父被 sweepWatchdog 免死）');
});

test('T9-WATCHDOG 父只挂 detached 子（不在 foregroundChildren）⇒ 无响应仍被 watchdog 处理', () => {
  const parent = parentCtx();
  parent.worker = { connected: true, send: () => {} };
  parent.workerPid = 30001;
  parent.lastIpcAt = 1;
  state.runs.set(PARENT_RUN, parent);
  const detached = makeRunCtx(CHILD_DB_RUN);
  detached.sessionKind = 'subagent'; detached.parentRunId = PARENT_RUN; detached.detachedBackground = true;
  state.runs.set(CHILD_DB_RUN, detached);
  try {
    const killed = sweepWatchdog({ runs: [parent], now: 10_000_000, watchdogMs: 1000, kill: () => {}, refreshActivity: () => {} });
    assert.ok(killed.some((k) => k.run_id === PARENT_RUN), '父无活着前台子 ⇒ watchdog 应处理父');
  } finally { state.runs.delete(PARENT_RUN); state.runs.delete(CHILD_DB_RUN); }
});

test('T9-HOSTAUTHOR 映射：child_timeout→timeout、child_cancel/stop*/revoked/parent_run_not_active→aborted、其余 null', () => {
  assert.equal(hostAuthoritativeChildReason({ dropReason: 'child_timeout' }), 'timeout');
  assert.equal(hostAuthoritativeChildReason({ dropReason: 'child_cancel' }), 'aborted');
  assert.equal(hostAuthoritativeChildReason({ dropReason: 'stop_request' }), 'aborted');
  assert.equal(hostAuthoritativeChildReason({ dropReason: 'revoked' }), 'aborted');
  assert.equal(hostAuthoritativeChildReason({ dropReason: 'parent_run_not_active' }), 'aborted');
  assert.equal(hostAuthoritativeChildReason({}), null);
  assert.equal(hostAuthoritativeChildReason({ dropReason: 'worker_crashed' }), null);
});

test('T9-CONSIST-TIMEOUT deadline(child_timeout) 后 worker 合作回报 aborted ⇒ portal 终态按宿主权威写 failed（与 roster 一致；timeout 事实留在 error.code）', async () => {
  const parent = parentCtx();
  const { worker } = captureWorker(); parent.worker = worker;
  const child = childInFlight(parent);
  child.worker = { connected: true, send: () => {} }; child.workerPid = 2;
  child.dropReason = 'child_timeout'; // 宿主权威：deadline 已到（roster 已由 deadline 写 timeout）
  const http = stubFetch(() => ({ status: 200, data: {} }));
  try {
    await onWorkerFinished(child, { ok: true, termination: { reason: 'aborted' }, final_text: 'x', usage: { input_tokens: 1, output_tokens: 1 }, rounds: 1 });
    const put = http.calls.find((c) => c.method === 'PUT' && /\/state$/.test(c.path));
    assert.equal(put.body.termination.reason, 'failed', '宿主 deadline 权威 ⇒ portal 写引擎合法值 failed（timeout 不当用户停止），不被 worker 的回报冲掉');
    assert.equal(put.body.state, 'failed', 'timeout 落 failed（非 finished）');
    assert.equal(put.body.error.code, 'timeout', '事实保留：error.code=timeout');
  } finally { http.restore(); state.runs.delete(CHILD_DB_RUN); state.runs.delete(PARENT_RUN); }
});

test('T9-CONSIST-CANCEL 取消后 worker 被强杀（onWorkerExit !finishing）⇒ portal 落 aborted（不再 failed）', async () => {
  const parent = parentCtx(); const { worker } = captureWorker(); parent.worker = worker;
  const child = childInFlight(parent);
  child.worker = { connected: false, send: () => {} }; child.workerPid = null;
  child.dropReason = 'child_cancel';
  const http = stubFetch(() => ({ status: 200, data: {} }));
  try {
    onWorkerExit(child, 1, null);
    await settle();
    const put = http.calls.find((c) => c.method === 'PUT' && /\/state$/.test(c.path));
    assert.equal(put.body.state, 'finished', '取消是 aborted ⇒ 与用户停止一致，state=finished');
    assert.equal(put.body.termination.reason, 'aborted');
    assert.ok(!put.body.error, 'aborted 不带 error');
  } finally { http.restore(); state.runs.delete(CHILD_DB_RUN); state.runs.delete(PARENT_RUN); }
});

test('T9-RETRY reportDetachedChildTerminal：前两次抛错、第三次成功 ⇒ 重试后只写一次，返回 undefined（首次失败语义）', () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'roster', PARENT_RUN), { recursive: true });
  writeRecord(path.join(dir, 'roster', PARENT_RUN), { runId: CHILD_DB_RUN, state: 'running', updatedAt: 1 });
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent'; child.parentRunId = PARENT_RUN; child.detachedBackground = true;
  child.delegationDir = dir; child.delegateMaxConcurrent = 2;
  let calls = 0;
  const res = reportDetachedChildTerminal(child, { ok: true, result: { text: 'x', termination: 'end_turn' } }, {
    recordFn: () => { calls += 1; if (calls < 3) throw new Error('fs transient'); return { ok: true, record: { state: 'completed' } }; },
    scheduleRetry: (fn) => { fn(); return null; },
    retryDelays: [1, 1],
  });
  assert.equal(calls, 3, '首次抛 + 2 次重试 ⇒ 共 3 次');
  assert.equal(res, undefined, '首次失败路径返回 undefined');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('T9-RETRY-EXHAUST 一直抛错 ⇒ 1+retryDelays.length 次后耗尽、不再重试（不无限循环）', () => {
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent'; child.parentRunId = PARENT_RUN; child.detachedBackground = true;
  child.delegationDir = tmpDir(); child.delegateMaxConcurrent = 2;
  let calls = 0;
  const res = reportDetachedChildTerminal(child, { ok: true, result: { text: 'x', termination: 'end_turn' } }, {
    recordFn: () => { calls += 1; throw new Error('always down'); },
    scheduleRetry: (fn) => { fn(); return null; },
    retryDelays: [1, 1],
    scheduleSlow: () => null, // 快重试耗尽后进慢重试（另测）；本测只验快重试不再无限循环
  });
  assert.equal(calls, 3, '1 首次 + 2 重试 = 3，之后耗尽不再调');
  assert.equal(res, undefined);
});

// ---------------------------------------------------------------------------
// issue #1303 跨 PR（T10）：agentd→portal 建子请求透传 background（portal 侧据此只对后台子写终态通知）
// ---------------------------------------------------------------------------
test('T10-CONTRACT requestSubagentTicket：background:true ⇒ POST 体含 background:true；不传 ⇒ 无该键', async () => {
  const parent = parentCtx();
  const bodies = [];
  const req = async (_m, _p, opts) => { bodies.push(opts?.body); return { data: {} }; };
  await requestSubagentTicket(parent, { child_run_id: CHILD_KEY, task: 'x', background: true }, { request: req });
  await requestSubagentTicket(parent, { child_run_id: CHILD_KEY, task: 'x' }, { request: req });
  assert.equal(bodies[0].background, true, '后台：体含 background:true');
  assert.ok(!('background' in bodies[1]), '前台：不给的字段不写（无 background 键）');
});

test('T10-CONTRACT subagentRunRequest 端到端：msg.background=true ⇒ 建子 POST 体带 background；前台不带', async () => {
  const capturePost = async (isBackground) => {
    const calls = [];
    const parent = parentCtx();
    parent.projectDir = os.tmpdir(); // cwd 越界校验需要
    const { worker } = captureWorker();
    parent.worker = worker; // 不放进 state.runs ⇒ ticket 之后 parentCanReceiveChild false ⇒ parent_gone，不 fork
    const http = stubFetch(() => ({ status: 200, data: {} }));
    try {
      await subagentRunRequest(parent,
        { req_id: 30, child_run_id: CHILD_KEY, task: 't', cwd: os.tmpdir(), ...(isBackground ? { background: true } : {}) },
        { request: async (method, path, opts) => { calls.push({ method, path, body: opts?.body }); return { data: ticketResponse() }; } });
      return calls.find((c) => c.method === 'POST' && /subagent-sessions$/.test(String(c.path)))?.body;
    } finally { http.restore(); state.runs.delete(CHILD_DB_RUN); state.runs.delete(PARENT_RUN); }
  };
  const bgBody = await capturePost(true);
  assert.ok(bgBody, '后台请求发出了 POST /subagent-sessions');
  assert.equal(bgBody.background, true, '后台建子请求体含 background:true（portal 据此标后台子、T10 outbox 只通知后台）');
  const fgBody = await capturePost(false);
  assert.ok(fgBody, '前台请求发出了 POST /subagent-sessions');
  assert.ok(!('background' in fgBody), '前台建子请求体不含 background 键（避免前台子终态被 outbox 重复通知）');
});

// ---------------------------------------------------------------------------
// issue #1303 评审 #1322 二轮：通知只在成功后 / 关停不写终态 / 启动播种 / parent_run_not_active 同源
// ---------------------------------------------------------------------------
test('T9-RETRY-THEN-NOTIFY 终态通知只在 recordChildTerminal 成功后发（重试成功才通知，评审 P1-1）', () => {
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent'; child.parentRunId = PARENT_RUN; child.detachedBackground = true;
  child.delegationDir = '/tmp/roster-then-notify-unused'; child.delegateMaxConcurrent = 2;
  const seq = []; let calls = 0;
  const res = reportDetachedChildTerminal(child, { ok: true, result: { text: 'x', termination: 'end_turn' } }, {
    recordFn: () => { calls += 1; seq.push('record' + calls); if (calls < 3) throw new Error('fs down'); return { ok: true, record: { state: 'completed' } }; },
    scheduleRetry: (fn) => { fn(); return null; },
    retryDelays: [1, 1],
    onRecorded: () => seq.push('NOTIFY'),
  });
  // 顺序：record1(throw) → record2(throw) → record3(ok) → NOTIFY。通知必须在成功之后，且只一次。
  assert.deepEqual(seq, ['record1', 'record2', 'record3', 'NOTIFY'], '通知严格在成功之后发、且只一次');
  assert.equal(res, undefined, '首次失败 ⇒ 返回 undefined（成功发生在重试里，靠通知而非返回值）');
});

test('T9-SHUTDOWN-DETACHED 关停（agent_shutdown）⇒ detached 子终态不写名册、不发终态通知（真实走 onWorkerExit→cleanupRun，评审 P1-2）', () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'roster', PARENT_RUN), { recursive: true });
  writeRecord(path.join(dir, 'roster', PARENT_RUN), { runId: CHILD_DB_RUN, state: 'running', updatedAt: 1 });
  const { sent, worker } = captureWorker();
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent'; child.parentRunId = PARENT_RUN; child.detachedBackground = true;
  child.detachedAckSent = true; child.delegationDir = dir; child.delegateMaxConcurrent = 2;
  child.claimToken = CHILD_TOKEN; child.parentWorker = worker;
  // 关停语义：finishing=true（挡 U2）、dropped=true、dropReason=agent_shutdown；worker 已由 onWorkerExit 置 null。
  child.finishing = true; child.dropped = true; child.dropReason = 'agent_shutdown';
  child.worker = { connected: true, send: () => {} }; child.workerPid = null;
  state.runs.set(CHILD_DB_RUN, child);
  state.shutdown = true;
  try {
    onWorkerExit(child, 0, null); // finishing ⇒ 跳过 !finishing 分支 → dropped else → cleanupRun → replyToParent(detached) → 关停闸
    assert.equal(readRecord(path.join(dir, 'roster', PARENT_RUN), CHILD_DB_RUN).state, 'running', '关停不得把 detached 子写 failed');
    assert.equal(sent.filter((m) => m.type === MSG.SUBAGENT_CHILD_TERMINAL).length, 0, '关停不发终态通知');
    assert.equal(sent.filter((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE).length, 0, '关停不发回父 IPC（detached 已 ack）');
  } finally {
    state.shutdown = false;
    state.runs.delete(CHILD_DB_RUN);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T9-SHUTDOWN-DETACHED-RETRY 关停闸 + clearDetachedRetryTimers 清掉未执行的重试 timer（评审 P1-2）', async () => {
  let fired = false;
  const t = setTimeout(() => { fired = true; }, 10);
  state.detachedRetryTimers.add(t);
  clearDetachedRetryTimers();
  assert.equal(state.detachedRetryTimers.size, 0, 'timer 集合被清空');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fired, false, '未执行的重试 timer 被 clearTimeout，不会在关停后抢跑写终态');
});

test('T9-CONSIST-PARENTGONE-EXIT 父 run 不在（parent_run_not_active）强杀路径 ⇒ portal 落 aborted（与 onWorkerFinished 同源，评审 P2-4）', async () => {
  const parent = parentCtx(); const { worker } = captureWorker(); parent.worker = worker;
  const child = childInFlight(parent); // 前台子，claimToken=CHILD_TOKEN
  child.worker = { connected: false, send: () => {} }; child.workerPid = null;
  child.dropReason = 'parent_run_not_active';
  const http = stubFetch(() => ({ status: 200, data: {} }));
  try {
    onWorkerExit(child, 1, null); // 前台子 !finishing → code=subagentExitCode→aborted
    await settle();
    const put = http.calls.find((c) => c.method === 'PUT' && /\/state$/.test(c.path));
    assert.equal(put.body.state, 'finished', 'parent_run_not_active 归 aborted ⇒ finished');
    assert.equal(put.body.termination.reason, 'aborted', '与 onWorkerFinished 同源，不再落 failed 分叉');
    assert.ok(!put.body.error, 'aborted 不带 error');
  } finally { http.restore(); state.runs.delete(CHILD_DB_RUN); state.runs.delete(PARENT_RUN); }
});

test('T9-EXITCODE-UNIT subagentExitCode 与 hostAuthoritativeChildReason 同源：parent_run_not_active→aborted、child_timeout→timeout、lease_lost→lease_lost、纯崩溃→failed', () => {
  assert.equal(subagentExitCode({ dropReason: 'parent_run_not_active' }), 'aborted');
  assert.equal(subagentExitCode({ dropReason: 'child_timeout' }), 'timeout');
  assert.equal(subagentExitCode({ dropReason: 'child_cancel' }), 'aborted');
  assert.equal(subagentExitCode({ dropReason: 'stop_request' }), 'aborted');
  assert.equal(subagentExitCode({ dropReason: 'revoked' }), 'aborted');
  assert.equal(subagentExitCode({ dropReason: 'lease_lost' }), 'lease_lost');
  assert.equal(subagentExitCode({}), 'failed');
  assert.equal(subagentExitCode({ dropReason: 'worker_crashed' }), 'failed');
});

test('T9-SEED-AGENTD 启动父 worker（WORKER_READY）先播种其名下仍在跑的 detached 子、在 RUN_START 之前（评审 P1-3）', async () => {
  const { sent, worker } = captureWorker();
  const parent = parentCtx(); parent.worker = worker;
  state.runs.set(PARENT_RUN, parent);
  const detached = makeRunCtx(CHILD_DB_RUN);
  detached.sessionKind = 'subagent'; detached.detachedBackground = true; detached.parentRunId = PARENT_RUN;
  state.runs.set(CHILD_DB_RUN, detached);
  const done = makeRunCtx('done-child-1'); done.sessionKind = 'subagent'; done.detachedBackground = true; done.parentRunId = PARENT_RUN; done.childResultSent = true;
  state.runs.set('done-child-1', done); // 已终态 ⇒ 不播种
  const fg = makeRunCtx('fg-child-1'); fg.sessionKind = 'subagent'; fg.detachedBackground = false; fg.parentRunId = PARENT_RUN;
  state.runs.set('fg-child-1', fg); // 前台 ⇒ 不播种
  try {
    await onWorkerMessage(parent, {}, { type: MSG.WORKER_READY });
    const iLive = sent.findIndex((m) => m.type === MSG.SUBAGENT_LIVE_CHILDREN);
    const iStart = sent.findIndex((m) => m.type === MSG.RUN_START);
    assert.ok(iLive >= 0, '应发 SUBAGENT_LIVE_CHILDREN');
    assert.ok(iStart >= 0, '仍发 RUN_START');
    assert.ok(iLive < iStart, '播种必须在 RUN_START 之前');
    assert.deepEqual(sent[iLive].child_run_ids, [CHILD_DB_RUN], '只播种仍在跑的 detached 子（排除已终态/前台）');
  } finally { for (const k of [PARENT_RUN, CHILD_DB_RUN, 'done-child-1', 'fg-child-1']) state.runs.delete(k); }
});

test('T9-SEED-HANDLER worker 真实 message handler：SUBAGENT_LIVE_CHILDREN 同步播种 / 早到先缓存后 flush（评审 P1-3）', () => {
  testSetDetachedSeedSink(null);
  process.emit('message', { type: MSG.SUBAGENT_LIVE_CHILDREN, child_run_ids: ['c1', 42, 'c2', ''] });
  const flushed = [];
  testSetDetachedSeedSink((ids) => flushed.push(...ids)); // sink 就绪 ⇒ flush 早到缓存
  assert.deepEqual([...flushed].sort(), ['c1', 'c2'], '早到缓存被 flush，非字符串/空串被过滤');
  const live = [];
  testSetDetachedSeedSink((ids) => live.push(...ids));
  process.emit('message', { type: MSG.SUBAGENT_LIVE_CHILDREN, child_run_ids: ['c3'] });
  assert.deepEqual(live, ['c3'], 'sink 就绪时同步直达（首个 reconcile 前已在集）');
  testSetDetachedSeedSink(null);
});

// ---------------------------------------------------------------------------
// issue #1303 评审 #1322 三轮：待报终态重排播种 / 强杀 timeout portal=roster 同源 / replyToParent 集成 / shutdown 真清 timer
// ---------------------------------------------------------------------------
test('T9-PENDING-RESEED 名册写失败排重试期间 ⇒ 子进 detachedPendingTerminal，重排父 worker 播种包含它；重试成功才出表（三轮 P1-1）', async () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'roster', PARENT_RUN), { recursive: true });
  writeRecord(path.join(dir, 'roster', PARENT_RUN), { runId: CHILD_DB_RUN, state: 'running', updatedAt: 1 });
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent'; child.parentRunId = PARENT_RUN; child.detachedBackground = true;
  child.detachedAckSent = true; child.childResultSent = true; // replyToParent 已置终态去重旗
  child.delegationDir = dir; child.delegateMaxConcurrent = 2;
  // 关键：ctx 不在 state.runs（清理已移除），仅靠 detachedPendingTerminal 才能被播种。
  assert.equal(state.runs.has(CHILD_DB_RUN), false);
  let calls = 0; const scheduled = []; let notified = 0;
  const pending = state.detachedPendingTerminal;
  pending.delete(CHILD_DB_RUN);
  reportDetachedChildTerminal(child, { ok: true, result: { text: 'x', termination: 'end_turn' } }, {
    recordFn: () => { calls += 1; if (calls < 2) throw new Error('fs down'); return { ok: true, record: { state: 'completed' } }; },
    scheduleRetry: (fn) => { scheduled.push(fn); return null; }, // 不立即跑：停在重试中
    retryDelays: [1, 1],
    pendingRegistry: pending,
    onRecorded: () => { notified += 1; },
  });
  try {
    assert.ok(pending.has(CHILD_DB_RUN), '首次写失败 ⇒ 进待报终态表（重排播种源）');
    // 重排父 worker ⇒ WORKER_READY 播种包含这个已不在 state.runs 的待报终态子
    const { sent, worker } = captureWorker(); const parent = parentCtx(); parent.worker = worker;
    state.runs.set(PARENT_RUN, parent);
    try {
      await onWorkerMessage(parent, {}, { type: MSG.WORKER_READY });
      const live = sent.find((m) => m.type === MSG.SUBAGENT_LIVE_CHILDREN);
      assert.ok(live, '应发 SUBAGENT_LIVE_CHILDREN');
      assert.ok(live.child_run_ids.includes(CHILD_DB_RUN), '待报终态（重试中）子被重排播种，首个 reconcile 不误判 interrupted');
    } finally { state.runs.delete(PARENT_RUN); }
    // 跑捕获的重试 ⇒ 第二次成功 ⇒ 出表 + 才通知
    scheduled[0]();
    assert.ok(!pending.has(CHILD_DB_RUN), '重试成功 ⇒ 从待报终态表移除');
    assert.equal(notified, 1, '重试成功才发通知');
  } finally { pending.delete(CHILD_DB_RUN); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('T9-PENDING-EXHAUST-KEPT 重试耗尽仍失败 ⇒ 子留在 detachedPendingTerminal（不谎报已终态、不通知）（三轮 P1-1）', () => {
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent'; child.parentRunId = PARENT_RUN; child.detachedBackground = true;
  child.delegationDir = '/tmp/pending-exhaust-unused'; child.delegateMaxConcurrent = 2;
  const pending = new Map(); let notified = 0;
  reportDetachedChildTerminal(child, { ok: true, result: { text: 'x', termination: 'end_turn' } }, {
    recordFn: () => { throw new Error('fs down forever'); },
    scheduleRetry: (fn) => { fn(); return null; },
    retryDelays: [1, 1],
    scheduleSlow: () => null, // 快耗尽后进慢重试（另测）；本测只验耗尽后仍留表、不通知
    pendingRegistry: pending,
    onRecorded: () => { notified += 1; },
  });
  assert.ok(pending.has(CHILD_DB_RUN), '耗尽后仍留在待报终态表（名册可能仍未写，交给后续重排播种/re-claim 后 reconcile 兜底）');
  assert.equal(notified, 0, '耗尽不通知（isRunAlive 保持 true）');
});

test('T9-CONSIST-TIMEOUT-EXIT deadline 到点后 detached 子被强杀（真实 onWorkerExit）⇒ portal 终态与 roster 同值=failed（timeout 事实留在 error.code；三轮 P1-2）', async () => {
  const dir = tmpDir();
  const rosterDir = path.join(dir, 'roster', PARENT_RUN);
  fs.mkdirSync(rosterDir, { recursive: true });
  writeRecord(rosterDir, { runId: CHILD_KEY, state: 'running', updatedAt: 1 });
  const parent = parentCtx(); const { worker } = captureWorker(); parent.worker = worker;
  const child = childInFlight(parent); // 有 claimToken；childKey=CHILD_KEY
  child.detachedBackground = true; child.detachedAckSent = true; child.delegationDir = dir; child.delegateMaxConcurrent = 2;
  child.worker = { connected: false, send: () => {} }; child.workerPid = null;
  child.dropReason = 'child_timeout'; // deadline 到点 → 宿主权威 timeout
  const http = stubFetch(() => ({ status: 200, data: {} }));
  try {
    onWorkerExit(child, 1, null); // 强杀：!finishing 分支 → failBody + replyToParent(detached)→roster
    await settle();
    const put = http.calls.find((c) => c.method === 'PUT' && /\/state$/.test(c.path));
    assert.ok(put, '应写 portal 终态');
    assert.equal(put.body.termination.reason, 'failed', 'portal termination.reason=failed（引擎合法值；timeout 不归 aborted）');
    assert.equal(put.body.error.code, 'timeout', '事实保留：error.code=timeout');
    assert.equal(put.body.state, 'failed', 'timeout → state failed');
    const rosterRec = readRecord(rosterDir, CHILD_KEY); // #1369 BLOCKER-2：roster 落在引擎 childKey上
    assert.equal(rosterRec.state, 'failed', 'roster 终态同为 failed（与 portal 逐字同值）');
  } finally { http.restore(); state.runs.delete(CHILD_DB_RUN); state.runs.delete(PARENT_RUN); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('T9-RETRY-VIA-REPLYTO replyToParent(detached) 集成：首次 recordChildTerminal 失败不发通知、重试成功才发（三轮缺口1）', () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'roster', PARENT_RUN), { recursive: true });
  writeRecord(path.join(dir, 'roster', PARENT_RUN), { runId: CHILD_DB_RUN, state: 'running', updatedAt: 1 });
  const { sent } = captureWorker();
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent'; child.parentRunId = PARENT_RUN; child.detachedBackground = true; child.detachedAckSent = true;
  child.delegationDir = dir; child.delegateMaxConcurrent = 2;
  child.parentWorker = { connected: true, send: (m) => sent.push(m) };
  const seq = []; let calls = 0;
  const res = replyToParent(child, { ok: true, result: { text: 'final', termination: 'end_turn' } }, {
    recordFn: () => { calls += 1; seq.push('record' + calls); if (calls < 3) throw new Error('fs down'); return { ok: true, record: { state: 'completed' } }; },
    scheduleRetry: (fn) => { fn(); return null; },
    retryDelays: [1, 1],
    onRecorded: () => seq.push('NOTIFY'),
  });
  assert.equal(child.childResultSent, true, 'replyToParent 仍置去重旗');
  assert.deepEqual(seq, ['record1', 'record2', 'record3', 'NOTIFY'], '通知严格在重试成功之后、且只一次（经 replyToParent 入口）');
  assert.equal(res, undefined, '首次失败路径返回 undefined');
  // 默认 onRecorded（未注入时）才会发 SUBAGENT_CHILD_TERMINAL；这里注入了 ⇒ 不发 IPC，验证未串台
  assert.equal(sent.filter((m) => m.type === MSG.SUBAGENT_CHILD_TERMINAL).length, 0, '注入 onRecorded 时不经默认 IPC 路径');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('T9-SHUTDOWN-CLEARS shutdown() 路径真调用清理：清重试 timer + 待报终态集，且不调 process.exit 前 timer 抢跑（三轮缺口2）', async () => {
  assert.equal(state.shutdown, false, '前置：未处于关停');
  let fired = false;
  const t = setTimeout(() => { fired = true; }, 10);
  state.detachedRetryTimers.add(t);
  // 放一个待报终态子，验证 shutdown 也清它
  const ph = makeRunCtx('pending-for-shutdown'); ph.sessionKind = 'subagent'; ph.parentRunId = PARENT_RUN; ph.detachedBackground = true;
  state.detachedPendingTerminal.set('pending-for-shutdown', ph);
  const realExit = process.exit;
  let exitCode = null;
  process.exit = (c) => { exitCode = c; };
  try {
    shutdown();
    // shutdown 同步先 clearDetachedRetryTimers，再 drain（空 runs 立即 resolve）→ .finally 调 process.exit
    for (let i = 0; i < 50 && exitCode === null; i++) await settle();
    assert.equal(state.detachedRetryTimers.size, 0, 'shutdown 清掉未执行重试 timer');
    assert.equal(state.detachedPendingTerminal.size, 0, 'shutdown 清掉待报终态集');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fired, false, 'timer 被 clearTimeout，不会在关停后抢跑写终态');
    assert.equal(state.shutdown, true, 'shutdown 置位');
    assert.equal(exitCode, 0, 'shutdown 走完 drain 后调用 process.exit(0)');
  } finally {
    process.exit = realExit;
    state.shutdown = false; // 复位供后续测试
    state.detachedPendingTerminal.clear();
    state.detachedRetryTimers.clear();
  }
});

// ---------------------------------------------------------------------------
// issue #1303 评审 #1322 四轮：termination 引擎合法值归一 / 待报终态慢速持续重试生命周期 / replyToParent 真实通知 IPC
// ---------------------------------------------------------------------------
test('T9-ROSTERTERM-UNIT rosterTerminationForCode 归一：timeout 家族→failed（不谎报为用户停止）、真用户/级联停止→aborted、failed/未知→failed（五轮 P1）', () => {
  // timeout 家族 ⇒ 引擎合法值 failed（前端 aborted = 用户主动停止，不能给 timeout）。
  assert.equal(rosterTerminationForCode('timeout'), 'failed');
  assert.equal(rosterTerminationForCode('child_timeout'), 'failed');
  assert.equal(rosterTerminationForCode('ipc_timeout'), 'failed');
  // 真用户/级联停止 ⇒ aborted。
  assert.equal(rosterTerminationForCode('aborted'), 'aborted');
  assert.equal(rosterTerminationForCode('child_cancel'), 'aborted');
  assert.equal(rosterTerminationForCode('stop_request'), 'aborted');
  assert.equal(rosterTerminationForCode('stop_heartbeat'), 'aborted');
  assert.equal(rosterTerminationForCode('revoked'), 'aborted');
  assert.equal(rosterTerminationForCode('parent_run_not_active'), 'aborted');
  assert.equal(rosterTerminationForCode('failed'), 'failed');
  assert.equal(rosterTerminationForCode(undefined), 'failed');
});

test('T9-PENDING-SLOW-RETRY 快重试耗尽后进慢速持续重试；慢重试成功⇒删表+发终态通知；间隔=slowRetryMs（四轮 P1-2）', () => {
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent'; child.parentRunId = PARENT_RUN; child.detachedBackground = true;
  child.delegationDir = '/tmp/pending-slow-unused'; child.delegateMaxConcurrent = 2;
  const pending = new Map(); let notified = 0; let calls = 0; const slowFns = []; const slowMsSeen = [];
  reportDetachedChildTerminal(child, { ok: true, result: { text: 'x', termination: 'end_turn' } }, {
    recordFn: () => { calls += 1; if (calls <= 3) throw new Error('fs down'); return { ok: true, record: { state: 'completed' } }; },
    scheduleRetry: (fn) => { fn(); return null; }, retryDelays: [1, 1],
    scheduleSlow: (fn, ms) => { slowFns.push(fn); slowMsSeen.push(ms); return { fake: true }; },
    slowRetryMs: 30000, slowRetryMax: 5, pendingRegistry: pending, onRecorded: () => { notified += 1; },
  });
  assert.equal(calls, 3, '快重试耗尽停在第一次慢重试之前（1 首次 + 2 重试）');
  assert.ok(pending.has(CHILD_DB_RUN), '耗尽后仍留表');
  assert.equal(notified, 0, '慢重试未跑前不通知');
  assert.equal(slowFns.length, 1, '排了一次慢重试');
  assert.equal(slowMsSeen[0], 30000, '慢重试间隔用 slowRetryMs');
  slowFns[0](); // 跑一次慢重试：第 4 次成功
  assert.equal(calls, 4, '慢重试真的调了 recordChildTerminal');
  assert.ok(!pending.has(CHILD_DB_RUN), '慢重试成功 ⇒ 删表');
  assert.equal(notified, 1, '慢重试成功 ⇒ 发终态通知');
});

test('T9-PENDING-SLOW-CAP 慢重试到上限后停止排程（不无限堆积）且从待报终态表删条目（不再播种，交 portal reaper）（五轮 P1-1）', () => {
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent'; child.parentRunId = PARENT_RUN; child.detachedBackground = true;
  child.delegationDir = '/tmp/pending-slow-cap-unused'; child.delegateMaxConcurrent = 2;
  const pending = new Map(); let scheduledSlow = 0;
  reportDetachedChildTerminal(child, { ok: true, result: { text: 'x', termination: 'end_turn' } }, {
    recordFn: () => { throw new Error('fs down forever'); },
    scheduleRetry: (fn) => { fn(); return null; }, retryDelays: [1, 1],
    scheduleSlow: (fn) => { scheduledSlow += 1; fn(); return null; }, // 慢重试同步跑，驱动到上限
    slowRetryMax: 4, pendingRegistry: pending, onRecorded: () => { throw new Error('不应通知'); },
  });
  assert.equal(scheduledSlow, 4, '慢重试排到 slowRetryMax 次后停（不无限排）');
  assert.ok(!pending.has(CHILD_DB_RUN), '慢重试到顶 ⇒ 从待报终态表删条目（之后不再播种，交 portal reaper / re-claim 收敛，不永久滞留）');
});

test('T9-PENDING-SLOW-SHUTDOWN 生产默认调度器把慢重试 timer 登记进 detachedRetryTimers；clearDetachedRetryTimers 一并清 timer+待报终态集（五轮测试缺口）', async () => {
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent'; child.parentRunId = PARENT_RUN; child.detachedBackground = true;
  child.delegationDir = '/tmp/pending-slow-shut-unused'; child.delegateMaxConcurrent = 2;
  state.detachedRetryTimers.clear(); state.detachedPendingTerminal.clear();
  // 不注入 scheduleRetry / scheduleSlow ⇒ 走生产默认调度器（setTimeout，登记进 state.detachedRetryTimers）。
  reportDetachedChildTerminal(child, { ok: true, result: { text: 'x', termination: 'end_turn' } }, {
    recordFn: () => { throw new Error('down forever'); },
    retryDelays: [1, 1], // 快重试 1ms，会很快耗尽 → 进慢重试
    slowRetryMs: 60000, // 慢 timer 60s：测试期内不触发，一直挂在集合里，证明默认调度器登记了它
  });
  await new Promise((r) => setTimeout(r, 40)); // 让 1ms 快重试链跑完 → 进慢重试并登记 60s timer
  assert.ok(state.detachedRetryTimers.size >= 1, '生产默认调度器把慢重试 timer 登记进 detachedRetryTimers');
  assert.ok(state.detachedPendingTerminal.has(CHILD_DB_RUN), '子进待报终态表（默认 state 表）');
  clearDetachedRetryTimers();
  assert.equal(state.detachedRetryTimers.size, 0, '关停清空所有 timer（含默认登记的慢 timer）');
  assert.equal(state.detachedPendingTerminal.size, 0, '关停清空待报终态集');
});

test('T9-RETRY-VIA-REPLYTO-IPC replyToParent(detached) 真实通知时序：首次写失败后零通知、重试成功后恰一条 SUBAGENT_CHILD_TERMINAL（五轮测试缺口）', () => {
  const dir = tmpDir();
  fs.mkdirSync(path.join(dir, 'roster', PARENT_RUN), { recursive: true });
  writeRecord(path.join(dir, 'roster', PARENT_RUN), { runId: CHILD_DB_RUN, state: 'running', updatedAt: 1 });
  const { sent, worker } = captureWorker();
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent'; child.parentRunId = PARENT_RUN; child.detachedBackground = true; child.detachedAckSent = true;
  child.delegationDir = dir; child.delegateMaxConcurrent = 2; child.parentWorker = worker;
  let calls = 0; const retryFns = [];
  replyToParent(child, { ok: true, result: { text: 'final', termination: 'end_turn' } }, {
    recordFn: () => { calls += 1; if (calls < 2) throw new Error('fs down'); return { ok: true, record: { state: 'completed' } }; },
    scheduleRetry: (fn) => { retryFns.push(fn); return null; }, // 捕获重试、先不跑
    retryDelays: [1, 1],
    // 不注入 onRecorded ⇒ 走默认 notifyDetachedChildTerminal（真发 IPC）
  });
  // 首次写失败、重试已排但未跑 ⇒ 此刻一条通知都不该发（验证“只在成功后发”的时序）。
  assert.equal(calls, 1, '首次 attempt 失败即返回（重试尚未跑）');
  assert.equal(sent.filter((m) => m.type === MSG.SUBAGENT_CHILD_TERMINAL).length, 0, '首次失败后、重试未跑前 ⇒ 零通知');
  retryFns[0](); // 跑重试：第 2 次成功
  const term = sent.filter((m) => m.type === MSG.SUBAGENT_CHILD_TERMINAL);
  assert.equal(calls, 2, '第 2 次（重试）才成功');
  assert.equal(term.length, 1, '重试成功后向父 worker 恰好发一条 SUBAGENT_CHILD_TERMINAL');
  assert.equal(term[0].child_run_id, CHILD_DB_RUN, '通知带子 run_id');
  state.detachedPendingTerminal.delete(CHILD_DB_RUN);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('T9-PENDING-HARD-CAP-EVICT 待报终态表硬上限：满时淘汰最旧、保留最新（不再无界增长/每条刷告警，五轮 P1-1）', () => {
  const pending = new Map();
  const mkChild = (id) => {
    const c = makeRunCtx(id);
    c.sessionKind = 'subagent'; c.parentRunId = PARENT_RUN; c.detachedBackground = true;
    c.delegationDir = '/tmp/hardcap-unused'; c.delegateMaxConcurrent = 2;
    return c;
  };
  // 硬上限 2：报 3 个都失败的 detached 子（快/慢重试都不跑，只验证 markPending）⇒ 最旧被踢，保留后两条。
  for (const id of ['old-1', 'mid-2', 'new-3']) {
    reportDetachedChildTerminal(mkChild(id), { ok: true, result: { text: 'x', termination: 'end_turn' } }, {
      recordFn: () => { throw new Error('down'); },
      scheduleRetry: () => null, scheduleSlow: () => null, retryDelays: [1, 1],
      maxPending: 2, pendingRegistry: pending, onRecorded: () => {},
    });
  }
  assert.equal(pending.size, 2, '硬上限 2：表最多 2 条（无界增长被真正限制）');
  assert.ok(!pending.has('old-1'), '最旧的 old-1 被淘汰');
  assert.ok(pending.has('mid-2') && pending.has('new-3'), '较新的 mid-2/new-3 保留');
});

// ---------------------------------------------------------------------------
// issue #1369 M2.2 / M2.3：取消竞争不得 spawn + 预留与计数不双算
// ---------------------------------------------------------------------------
test('#1369-M2.2 PUT running 返回 cancelling ⇒ 不 spawn、摧 ctx、回父 aborted、不重复写终态（撤实现即红）', async () => {
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker; parent.workerPid = null; state.runs.set(PARENT_RUN, parent);
  const http = controllableFetch((rec) => {
    if (rec.method === 'PUT' && /\/state$/.test(rec.path) && rec.body?.state === 'running') {
      // portal 对用户 stop 已置 cancelling 的行，这次 markRunning 回 200 + {state:'cancelling'}（不抛）。
      return Promise.resolve({ status: 200, text: async () => JSON.stringify({ state: 'cancelling', idempotent: true }) });
    }
    return ok200();
  });
  try {
    const ret = await startSubagentWorker(
      { run: { id: CHILD_DB_RUN, session_id: CHILD_SESSION }, claim_token: CHILD_TOKEN },
      { parentCtx: parent, childKey: CHILD_KEY, task: 't', cwd: os.tmpdir(), deadlineMs: 100000, deadlineAt: null, reqId: 41, background: true },
    );
    assert.equal(ret, null, 'cancelling ⇒ 不 spawn（返回 null；spawn 路径会返回 ctx）');
    assert.equal(state.runs.has(CHILD_DB_RUN), false, '子 ctx 已摧除（无孤儿 worker）');
    const resp = sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE);
    assert.ok(resp && resp.ok === false && resp.error.code === 'cancelled_before_start', '回父一条明确拒绝（cancelled_before_start，走宿主明确失败分支，非 unconfirmed）');
    // portal 行保持 cancelling（由 reaper 收敛）⇒ agentd 不再写 failed/finished 终态。
    assert.ok(!http.calls.find((c) => c.method === 'PUT' && /\/state$/.test(c.path) && (c.body?.state === 'failed' || c.body?.state === 'finished')), '不重复写终态');
  } finally { http.restore(); state.runs.delete(PARENT_RUN); state.runs.delete(CHILD_DB_RUN); }
});

test('#1369-M2.3 慢 PUT 并发不双算：A 入 state.runs 后 reserved 归零、B 被受理、C 才真满（旧 finally-decrement ⇒ B 提前满会红）', async () => {
  const RUNA = 'aaaaaaaa-0000-4000-8000-000000000001';
  const RUNB = 'bbbbbbbb-0000-4000-8000-000000000002';
  const map = { subA: RUNA, subB: RUNB };
  const hangResolvers = {};
  const http = controllableFetch((rec) => {
    if (rec.method === 'POST' && /subagent-sessions/.test(rec.path)) {
      const rid = map[rec.body?.child_run_id] || RUNA;
      return Promise.resolve({ status: 200, text: async () => JSON.stringify({
        session_id: 's', run_id: rid, claim_token: 'tk-' + rid, replayed: false,
        ticket: { queue_id: 'q', claim_token: 'tk-' + rid, session_kind: 'subagent', run: { id: rid, session_id: 's', attempt: 1 } },
      }) });
    }
    if (rec.method === 'PUT' && /\/state$/.test(rec.path) && rec.body?.state === 'running') {
      return new Promise((r) => { hangResolvers[rec.path] = r; }); // 挂在 PUT running（慢 PUT）
    }
    return ok200();
  });
  const parent = parentCtx();
  const { sent, worker } = captureWorker();
  parent.worker = worker; parent.workerPid = null;
  parent.projectDir = fs.realpathSync(os.tmpdir()); // 越界校验需可解析的项目目录
  state.runs.set(PARENT_RUN, parent);
  const pA = subagentRunRequest(parent, { req_id: 101, child_run_id: 'subA', task: 't', cwd: os.tmpdir(), background: true });
  for (let i = 0; i < 10; i++) await settle();
  assert.equal(state.runs.has(RUNA), true, 'A 已进入 state.runs（挂在 PUT running）');
  assert.equal(state.reservedSubagents, 0, 'M2.3：A 交付后预留归零（旧 finally-decrement 会残留 1 ⇒ 双算）');
  const pB = subagentRunRequest(parent, { req_id: 102, child_run_id: 'subB', task: 't', cwd: os.tmpdir(), background: true });
  for (let i = 0; i < 10; i++) await settle();
  assert.equal(state.runs.has(RUNB), true, 'B 被受理（未因双算被 child_capacity_full 误拒）');
  assert.equal(sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE && m.req_id === 102 && m.error?.code === 'child_capacity_full'), undefined, 'B 没收到 capacity_full');
  const pC = subagentRunRequest(parent, { req_id: 103, child_run_id: 'subC', task: 't', cwd: os.tmpdir(), background: true });
  await pC;
  const fullC = sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE && m.req_id === 103);
  assert.ok(fullC && fullC.ok === false && fullC.error.code === 'child_capacity_full', 'C ⇒ child_capacity_full（真满，非提前）');
  // 清理：让 A/B 挂起的 PUT 回 cancelling ⇒ 走 M2.2 不 spawn 分支干净退出。
  for (const r of Object.values(hangResolvers)) r({ status: 200, text: async () => JSON.stringify({ state: 'cancelling' }) });
  await pA; await pB;
  http.restore();
  for (const rid of [RUNA, RUNB, PARENT_RUN]) state.runs.delete(rid);
});

// ---------------------------------------------------------------------------
// issue #1369 评审（PR #1371）跨 id 空间契约钉：引擎 childKey(sub-<uuid>) vs DB run id。
// 旧 mock 回声同 id 会掩盖 bug ⇒ 下列用 CHILD_KEY≠CHILD_DB_RUN 的真实形状直接钉 ①②③。
// ---------------------------------------------------------------------------
test('#1369-REVIEW ③ sendDetachedAck 的 ack.childRunId 用引擎 childKey（≠ DB runId）', () => {
  const { sent, worker } = captureWorker();
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent'; child.childKey = CHILD_KEY; child.parentRunId = PARENT_RUN;
  child.parentWorker = worker; child.parentReqId = 7; child.detachedBackground = true;
  sendDetachedAck(child);
  const ack = sent.find((m) => m.type === MSG.SUBAGENT_RUN_RESPONSE);
  assert.equal(ack.result.childRunId, CHILD_KEY, 'ack 回引擎 childKey');
  assert.notEqual(ack.result.childRunId, CHILD_DB_RUN, '不能是 DB runId（否则宿主屏障 childRunId===runId 恒不等）');
});

test('#1369-REVIEW ① reportDetachedChildTerminal：childKey≠DB runId ⇒ 名册/租约/通知/pending 都落在 childKey', () => {
  const dir = tmpDir();
  const rosterDir = path.join(dir, 'roster', PARENT_RUN);
  const leaseDir = path.join(dir, 'leases');
  fs.mkdirSync(rosterDir, { recursive: true }); fs.mkdirSync(leaseDir, { recursive: true });
  writeRecord(rosterDir, { runId: CHILD_KEY, state: 'running', updatedAt: 1, parentRunId: PARENT_RUN });
  assert.equal(acquire(leaseDir, { runId: CHILD_KEY, maxConcurrent: 2, now: Date.now() }).ok, true, '预置：按 childKey 抢到槽');
  const { sent, worker } = captureWorker();
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent'; child.childKey = CHILD_KEY; child.parentRunId = PARENT_RUN;
  child.parentWorker = worker; child.parentReqId = 7; child.detachedBackground = true; child.detachedAckSent = true;
  child.delegationDir = dir; child.delegateMaxConcurrent = 2;
  reportDetachedChildTerminal(child, { ok: true, result: { text: 'x', termination: 'end_turn' } });
  assert.equal(readRecord(rosterDir, CHILD_KEY).state, 'completed', '名册落在 childKey');
  assert.ok(!readRecord(rosterDir, CHILD_DB_RUN), 'DB runId 处无名册记录（不误写 DB 键）');
  assert.equal(release(leaseDir, { runId: CHILD_KEY, maxConcurrent: 2 }).released, false, 'childKey 租约已被 recordChildTerminal 归还');
  const term = sent.find((m) => m.type === MSG.SUBAGENT_CHILD_TERMINAL);
  assert.ok(term && term.child_run_id === CHILD_KEY, '终态通知发 childKey（非 DB runId）');
  // 写失败路径：pending 以 childKey 为键。
  const pending2 = new Map();
  reportDetachedChildTerminal(child, { ok: true, result: { text: 'x', termination: 'end_turn' } }, {
    recordFn: () => ({ ok: false, reason: 'not_found' }),
    pendingRegistry: pending2, scheduleRetry: () => null, retryDelays: [], scheduleSlow: () => null, onRecorded: () => {},
  });
  assert.ok(pending2.has(CHILD_KEY), 'pending 以 childKey 为键');
  assert.ok(!pending2.has(CHILD_DB_RUN), 'pending 不以 DB runId 为键');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('#1369-REVIEW ② subagentCancelRequest 按 childKey 找到 detached；传 DB runId ⇒ not_found', () => {
  const { sent, worker } = captureWorker();
  const parent = parentCtx(); parent.worker = worker; state.runs.set(PARENT_RUN, parent);
  const child = makeRunCtx(CHILD_DB_RUN);
  child.sessionKind = 'subagent'; child.childKey = CHILD_KEY; child.parentRunId = PARENT_RUN;
  child.detachedBackground = true; child.worker = { connected: false, send: () => {} }; child.workerPid = null;
  state.runs.set(CHILD_DB_RUN, child);
  try {
    subagentCancelRequest(parent, { req_id: 90, child_run_id: CHILD_DB_RUN });
    let resp = sent.find((m) => m.type === MSG.SUBAGENT_CANCEL_RESPONSE && m.req_id === 90);
    assert.ok(resp && resp.ok === false && resp.reason === 'not_found', '传 DB runId 找不回 detached（生产引擎只知 childKey）');
    subagentCancelRequest(parent, { req_id: 91, child_run_id: CHILD_KEY });
    resp = sent.find((m) => m.type === MSG.SUBAGENT_CANCEL_RESPONSE && m.req_id === 91);
    assert.ok(resp && resp.ok === true && resp.aborted === true, '传 childKey 找到 detached 并 abort');
    assert.equal(child.dropReason, 'child_cancel');
  } finally { state.runs.delete(CHILD_DB_RUN); state.runs.delete(PARENT_RUN); }
});
