// issue #1288（docs/design/subagent-sessions.md §5–§6）：agentd 侧的**两条子会话 IPC**。
//
// 这两条判据钉的都是「身份在谁的口袋里」：容器 token 与父的 claim_token 都在 agentd，worker 只能给
// 一个 `child_run_id`；而子的租约要活过 90s，靠的是心跳把子追加进 `runs[]` 并带**子自己的** token。
// 两条都是"换个人做也长得一样、但只有这一处做得到"的形状 ⇒ 值得单独一格，而不是塞进 delegation.test.js。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MSG } from '../lib/ipc.js';
import {
  subagentSessionRequest, subagentRunFinish, makeRunCtx, onWorkerExit, onWorkerMessage, handleStoreRequest,
  InternalError,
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

const identity = () => ({
  session_id: CHILD_SESSION, run_id: CHILD_DB_RUN, claim_token: CHILD_TOKEN,
  lease_until: '2026-01-01T00:01:30Z', replayed: false,
});

test('S1 派生：POST 带父三元组 + 父 claim_token，成功后把子按**子自己的** token 登记进心跳账本', async () => {
  const ctx = parentCtx();
  const http = fakeHttp(() => identity());
  const out = await subagentSessionRequest(ctx, { child_run_id: CHILD_RUN }, { request: http.request });

  assert.deepEqual(http.calls[0], {
    method: 'POST',
    path: '/subagent-sessions',
    body: { parent_session_id: PARENT_SESSION, parent_run_id: PARENT_RUN, child_run_id: CHILD_RUN },
    claimToken: PARENT_TOKEN,
  }, '派生资格 = **父的租约**：带子的 token 或漏 header 都会让 portal 的 fence 形同虚设');
  assert.equal(out.session_id, CHILD_SESSION, '三元组原样透传给 worker（它拿这个建 session store）');
  assert.deepEqual(ctx.subagents.get(CHILD_RUN), {
    runId: CHILD_DB_RUN, sessionId: CHILD_SESSION, claimToken: CHILD_TOKEN, leaseUntil: '2026-01-01T00:01:30Z',
  }, '登记的键是引擎给的 child_run_id，值是子自己的身份（父的 token 续不了子的租）');
});

test('S2 应答形状不齐 ⇒ 抛 subagent_session_malformed 且**不登记**（没 token 的子进心跳就是续不上租的死记录）', async () => {
  const ctx = parentCtx();
  const http = fakeHttp(() => ({ session_id: CHILD_SESSION, run_id: CHILD_DB_RUN }));
  await assert.rejects(
    () => subagentSessionRequest(ctx, { child_run_id: CHILD_RUN }, { request: http.request }),
    (e) => e.code === 'subagent_session_malformed',
  );
  assert.equal(ctx.subagents.size, 0);
});

test('S2b 缺 child_run_id ⇒ 400 式 invalid_message，且一个 HTTP 请求都不发', async () => {
  const ctx = parentCtx();
  const http = fakeHttp(() => identity());
  await assert.rejects(
    () => subagentSessionRequest(ctx, {}, { request: http.request }),
    (e) => e.code === 'invalid_message',
  );
  assert.deepEqual(http.calls, []);
});

test('S3 终态收敛：U2 打的是**子 run 的行**、带子的 token；成功与失败都把它从心跳里摘掉', async () => {
  const ok = parentCtx();
  ok.subagents.set(CHILD_RUN, { runId: CHILD_DB_RUN, sessionId: CHILD_SESSION, claimToken: CHILD_TOKEN });
  const httpOk = fakeHttp(() => ({ state: 'finished' }));
  await subagentRunFinish(ok, {
    child_run_id: CHILD_RUN, ok: true, termination: { reason: 'end_turn' },
    usage: { input_tokens: 7, output_tokens: 2 }, rounds: 3,
  }, { request: httpOk.request });
  assert.equal(httpOk.calls[0].path, `/runs/${CHILD_DB_RUN}/state`,
    '收敛打在**子 run** 那一行（打父行 = 把父的终态改写，打会话 id = 那条行根本不存在）');
  assert.equal(httpOk.calls[0].claimToken, CHILD_TOKEN, '带子的租约：用父的 token 写子的行就是 fence 失效');
  assert.deepEqual(httpOk.calls[0].body.usage, { input_tokens: 7, output_tokens: 2 },
    '子的 token 记在子自己那条 ledger 上（设计 §8，父不再 merge）');
  assert.equal(httpOk.calls[0].body.state, 'finished');
  assert.equal(ok.subagents.size, 0, '收尾后必须摘掉：继续替已终态的子续租 = reaper 永远收不走');

  // abort 与自然结束同为 finished（issue #25 方案② 的口径，与 onWorkerFinished 同源）
  const ab = parentCtx();
  ab.subagents.set(CHILD_RUN, { runId: CHILD_DB_RUN, sessionId: CHILD_SESSION, claimToken: CHILD_TOKEN });
  const httpAbort = fakeHttp(() => ({}));
  await subagentRunFinish(ab, { child_run_id: CHILD_RUN, ok: false, termination: { reason: 'aborted' } },
    { request: httpAbort.request });
  assert.equal(httpAbort.calls[0].body.state, 'finished');
  assert.equal(httpAbort.calls[0].body.error, undefined, 'aborted 不写 error（与主 run 逐字同口径）');

  // portal 挂了也要摘：一个已经不会再有人写的子不该占着心跳
  const dead = parentCtx();
  dead.subagents.set(CHILD_RUN, { runId: CHILD_DB_RUN, sessionId: CHILD_SESSION, claimToken: CHILD_TOKEN });
  const deadHttp = { request: async () => { throw Object.assign(new Error('portal down'), { code: 'network' }); } };
  await assert.rejects(
    () => subagentRunFinish(dead, { child_run_id: CHILD_RUN, ok: true }, { request: deadHttp.request }),
    /portal down/, '错误原样上抛（worker 那边只记一行 warn，不改子的结局）',
  );
  assert.equal(dead.subagents.size, 0);
});

test('S4 不认识的 child_run_id ⇒ subagent_child_unknown，零请求（不拿父 token 去写一个凭空的行）', async () => {
  const ctx = parentCtx();
  const http = fakeHttp(() => ({}));
  await assert.rejects(
    () => subagentRunFinish(ctx, { child_run_id: 'sub-unknown', ok: true }, { request: http.request }),
    (e) => e.code === 'subagent_child_unknown',
  );
  assert.deepEqual(http.calls, []);
});

test('S5 心跳账本：每个 run ctx 自带 subagents；worker 一死就清空（否则僵尸 run 永不收敛）', () => {
  const ctx = makeRunCtx(PARENT_RUN);
  assert.ok(ctx.subagents instanceof Map, 'makeRunCtx 必须自带子账本（漏了就是运行时 undefined）');
  ctx.subagents.set(CHILD_RUN, { runId: CHILD_DB_RUN, sessionId: CHILD_SESSION, claimToken: CHILD_TOKEN });
  try {
    onWorkerExit(ctx, 0, null);
  } catch { /* 退出路径还会走 capacity/U2，本判据只关心本地账本被清空 */ }
  assert.equal(ctx.subagents.size, 0,
    '子活在这个 worker 进程里 ⇒ 进程死了还继续替它续租，就是一个 reaper 收不走的僵尸 run');

  // 心跳的追加只认子自己的 token（源码形状：改回 ctx.claimToken 就红）
  const src = fs.readFileSync(AGENTD_SRC, 'utf8');
  assert.match(src, /for \(const child of ctx\.subagents\?\.values\?\.\(\) \?\? \[\]\) \{/,
    '心跳必须遍历子账本');
  assert.match(src, /runs\.push\(\{ run_id: child\.runId, status: 'running', worker_pid: ctx\.workerPid, claim_token: child\.claimToken \}\)/,
    '追加的是子 run 行 + **子自己的** claim_token（portal 只按 token+lease 续租）');
  assert.equal(MSG.SUBAGENT_SESSION_REQUEST, 'subagent_session_request');
  assert.equal(MSG.SUBAGENT_RUN_FINISH, 'subagent_run_finish');
  assert.ok(fs.existsSync(AGENTD_SRC));
});

// ---------------------------------------------------------------------------
// 评审 #1–#4 那四条洞的判据（都是「换个人写也会踩」的形状）：
//   S6 writer 三元组真的进了 store 转发（字段名错配时覆盖会**静默失效**，所以必须走真 handler）；
//   S7 子的 lease_lost 只死子（把父 ctx.dropped 置真是「无辜 run 被丢弃」）；
//   S8 终态载荷必须是 portal 要的对象形状（字符串 ⇒ U2 400 ⇒ 子 usage 永远进不了 ledger）。
// ---------------------------------------------------------------------------

test('S6 store 转发真的按 writer 三元组签名（appendRound + load），旧名 sessionKey 也认，缺省仍是父身份', async () => {
  const ctx = parentCtx();
  const http = fakeHttp(() => ({ records: [] }));
  const childWriter = { sessionId: CHILD_SESSION, runId: CHILD_DB_RUN, claimToken: CHILD_TOKEN };

  await handleStoreRequest(ctx, 'appendRound', { runId: CHILD_SESSION, record: { round: 1 } },
    { request: http.request }, childWriter);
  assert.equal(http.calls[0].path, `/transcript/${CHILD_SESSION}/rounds/1?run_id=${CHILD_DB_RUN}`,
    '路径里的会话键与 ?run_id= 都必须来自 writer；只要有一个是父的，portal 就答 400 transcript_key_mismatch');
  assert.equal(http.calls[0].claimToken, CHILD_TOKEN, '写者凭证必须是子的（父的 token 写不进子的行）');

  await handleStoreRequest(ctx, 'load', { runId: CHILD_SESSION }, { request: http.request }, childWriter);
  assert.equal(http.calls[1].path, `/transcript/${CHILD_SESSION}?limit=10000&run_id=${CHILD_DB_RUN}`,
    'load 也必须带子身份：漏了就是**子读父的账本**（静默读错，不报错）');
  assert.equal(http.calls[1].claimToken, CHILD_TOKEN);

  await handleStoreRequest(ctx, 'appendRound', { runId: CHILD_SESSION, record: { round: 2 } },
    { request: http.request }, { sessionKey: CHILD_SESSION, runId: CHILD_DB_RUN, claimToken: CHILD_TOKEN });
  assert.equal(http.calls[2].path, `/transcript/${CHILD_SESSION}/rounds/2?run_id=${CHILD_DB_RUN}`,
    '旧 worker 下行的 `sessionKey` 继续认（认不出等于没有 ⇒ 覆盖静默失效）');

  await handleStoreRequest(ctx, 'appendRound', { runId: PARENT_SESSION, record: { round: 1 } },
    { request: http.request });
  assert.equal(http.calls[3].path, `/transcript/${PARENT_SESSION}/rounds/1?run_id=${PARENT_RUN}`,
    '没有 writer 时逐字等于旧行为（父自己的 store 调用）');
});

test('S7 子的写者请求拿到 lease_lost ⇒ 只中止那个子；父自己的请求照旧置 dropped', async () => {
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  const childCase = parentCtx();
  const childSent = [];
  childCase.worker = { connected: true, send: (m) => childSent.push(m) };
  childCase.subagents.set(CHILD_RUN, { runId: CHILD_DB_RUN, sessionId: CHILD_SESSION, claimToken: CHILD_TOKEN });
  // ⚠ 必须是**真** `InternalError`：agentd 的判据是 `err instanceof InternalError && err.code === 'lease_lost'`，
  // 造一个只长得像的错误对象会被判成「不是 lease_lost」⇒ 这条判据假绿（`agentd-store-route.test.js` 同口径）。
  const leaseLost = () => Promise.reject(
    new InternalError(409, 'lease_lost', 'claim token mismatch or lease expired (run reclaimed)', false),
  );
  onWorkerMessage(childCase, {}, {
    type: MSG.STORE_REQUEST, req_id: 1, method: 'appendRound',
    args: { runId: CHILD_SESSION, record: { round: 1 } },
    writer: { sessionId: CHILD_SESSION, runId: CHILD_DB_RUN, claimToken: CHILD_TOKEN },
  }, { handleStore: leaseLost });
  await settle(); await settle();
  assert.equal(childCase.dropped, false,
    '子的租约没了不等于父的租约没了：置父 dropped 会连带丢父的事件缓冲、把一个还在跑的 run 裁决出局');
  const aborted = childSent.find((m) => m.type === MSG.SUBAGENT_ABORT);
  assert.ok(aborted, '必须让 worker 中止**这一个**子（它还在跑、还在写一个没有租约的键）');
  assert.equal(aborted.child_run_id, CHILD_RUN);
  assert.equal(aborted.run_id, PARENT_RUN, '中止消息挂的是父的 IPC 通道（子没有自己的通道）');
  const resp = childSent.find((m) => m.type === MSG.STORE_RESPONSE);
  assert.equal(resp.ok, false, '错误照原样回给 worker（子的 store 自己会把它归成持久化失败）');
  assert.equal(resp.error.code, 'lease_lost');

  const parentCase = parentCtx();
  const parentSent = [];
  parentCase.worker = { connected: true, send: (m) => parentSent.push(m) };
  onWorkerMessage(parentCase, {}, {
    type: MSG.STORE_REQUEST, req_id: 2, method: 'appendRound',
    args: { runId: PARENT_SESSION, record: { round: 1 } },
  }, { handleStore: leaseLost });
  await settle(); await settle();
  assert.equal(parentCase.dropped, true, '父自己的 lease_lost 仍按 §6.4 丢弃（这条旧口径不许松）');
  assert.ok(!parentSent.some((m) => m.type === MSG.SUBAGENT_ABORT), '父的请求不许发子中止');
});

test('S8 终态载荷穿过 subagentRunFinish：termination 归一成 {reason}，error 归一成 {code,message,retryable}', async () => {
  const ctx = parentCtx();
  ctx.subagents.set(CHILD_RUN, { runId: CHILD_DB_RUN, sessionId: CHILD_SESSION, claimToken: CHILD_TOKEN });
  const http = fakeHttp(() => ({}));
  // 故意喂**字符串**（旧 worker / 手滑的写法）：这里必须救回来，否则 U2 400 而现场只有一行 warn
  await subagentRunFinish(ctx, {
    child_run_id: CHILD_RUN, ok: false, termination: 'stall', error: 'engine blew up',
    usage: { input_tokens: 1, output_tokens: 1 }, rounds: 2,
  }, { request: http.request });
  const body = http.calls[0].body;
  assert.deepEqual(body.termination, { reason: 'stall' }, 'portal 的 finishRun 读 termination.reason');
  assert.deepEqual(body.error, { code: 'failed', message: 'engine blew up', retryable: false },
    'runs.error 的口径是对象（`docs/data/schema.sql:216`）');
  assert.equal(body.state, 'failed');
  assert.deepEqual(body.usage, { input_tokens: 1, output_tokens: 1 }, '子的 token 记在子自己那条 ledger');

  // 已是对象则逐字透传（不许在这里二次加工）
  const ctx2 = parentCtx();
  ctx2.subagents.set(CHILD_RUN, { runId: CHILD_DB_RUN, sessionId: CHILD_SESSION, claimToken: CHILD_TOKEN });
  const http2 = fakeHttp(() => ({}));
  await subagentRunFinish(ctx2, {
    child_run_id: CHILD_RUN, ok: false, termination: { reason: 'timeout' },
    error: { code: 'timeout', message: 'deadline', retryable: true },
  }, { request: http2.request });
  assert.deepEqual(http2.calls[0].body.termination, { reason: 'timeout' });
  assert.deepEqual(http2.calls[0].body.error, { code: 'timeout', message: 'deadline', retryable: true });
  assert.equal(http2.calls[0].body.state, 'failed');
});

test('S9 心跳回包的 lease_lost 按**数据库 run id** 反查到引擎 child_run_id：只中止那个子，父不受牵连', async () => {
  // 评审 261226-05 #4/#10：心跳 `runs[]` 里写的是 `child.runId`（数据库 UUID，portal 靠它续租），
  // 而 `ctx.subagents` 的 key 是引擎的 `childRunId`（`sub-<uuid>`）。此前直接拿 `item.run_id` 去
  // `subagents.has(...)` ⇒ 永远找不到，子丢租后既不发中止、也没有任何判据能发现（整段埋在 heartbeatLoop 里）。
  const { state, applyHeartbeatLeaseLost } = await import('../agentd.js');
  const ctx = parentCtx();
  const sent = [];
  ctx.worker = { connected: true, send: (m) => sent.push(m) };
  ctx.subagents.set(CHILD_RUN, { runId: CHILD_DB_RUN, sessionId: CHILD_SESSION, claimToken: CHILD_TOKEN });
  state.runs.set(PARENT_RUN, ctx);
  try {
    applyHeartbeatLeaseLost({ runs: [{ run_id: CHILD_DB_RUN, lease: 'lease_lost', reason: 'reclaimed' }] });
  } finally {
    state.runs.delete(PARENT_RUN);
  }
  const aborted = sent.find((m) => m.type === MSG.SUBAGENT_ABORT);
  assert.ok(aborted, '心跳报子丢租必须真的让 worker 中止那个子（反查不到 = 子还在跑、还在写一个没有租约的键）');
  assert.equal(aborted.child_run_id, CHILD_RUN, '发出去的是引擎的 child_run_id（worker 的 childAborts 就按它索引）');
  assert.equal(aborted.run_id, PARENT_RUN, '中止消息走父的 IPC 通道');
  assert.equal(ctx.dropped, false, '子丢租不许把父 ctx 置 dropped');
  assert.ok(!sent.some((m) => m.type === MSG.ABORT), '不许对父发 ABORT');

  // 对照：父自己丢租仍走旧口径（中止父 + 置 dropped）
  const pctx = parentCtx();
  state.runs.set(PARENT_RUN, pctx);
  try {
    applyHeartbeatLeaseLost({ runs: [{ run_id: PARENT_RUN, lease: 'lease_lost', reason: 'reclaimed' }] });
  } finally {
    state.runs.delete(PARENT_RUN);
  }
  assert.equal(pctx.dropped, true, '父自己的 lease_lost 仍按 §6.4 丢弃（这条旧口径不许松）');
});
