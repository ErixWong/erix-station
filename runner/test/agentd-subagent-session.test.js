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
import { subagentSessionRequest, subagentRunFinish, makeRunCtx, onWorkerExit } from '../agentd.js';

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
