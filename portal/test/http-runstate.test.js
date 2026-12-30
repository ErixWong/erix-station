// HTTP 层路由测试：internal **run-state 端点退役形状** + U2 `/state` 通道保留。
//
// issue #1347 切片 B：erix-agent 0.42 起引擎不再读写 run-state 快照与状态通道（上游 #1261 阶段 2-d
// 把 `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四方法移出契约面）⇒
// 本站六个路径（run 作用域 `/runs/:runId/runstate{,/status}`、session 作用域
// `/transcript/:key/runstate{,/status}`）与 portal 侧七个函数、agentd 四条 store case、
// `chat_sessions.engine_run_state` / `engine_run_state_status` 两列（迁移 0077 DROP）同批删除。
// 本文件因此**不再测往返**，改测退役形状：带有效内部认证打过去 ⇒ **404 `not_found`**，
// 不能是 500（handler 留了半截 ⇒ `internal.saveRunState is not a function`），也不能是 405
// （路径还在、只是方法不对 = 没删干净）。
// 同时钉住 **U2 `PUT /runs/:id/state`（setRunState）不是 store 快照**：markRunning / 终态与
// cancelling 期间的幂等 ack 都必须照旧 200（那是 `runs.status` 的唯一权威写入口）。
// fake pool，不碰真实 DB。
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import { FakeInternalPool, seedClaimable } from './fake-internal-pool.js';

// ---- 夹具生命周期（#880）：谁建谁收尾，不靠进程退出 ----
// startServer 建的 staticDir 一律进 tmpDirs，afterEach 逐格 rm（**不带 force**：rm 失败当场红）。
// 本来三格 `finally` 里各有一句 `rmSync(..., force: true)`，已收拢到这一层：收尾只有一个出处，
// 不会和 afterEach 抢着删同一个目录（ENOENT 会把绿格变红）。断言语义未动。
const tmpDirs = [];
function trackTmp(dir) {
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, maxRetries: 3 });
  }
});

async function startServer(pool) {
  const staticDir = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'station-static-')));
  fs.writeFileSync(path.join(staticDir, 'index.html'), 'INDEX');
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 10000 },
    totpRateLimit: {
      maxFailures: 5,
      windowMs: 15 * 60 * 1000,
      blockMs: 60 * 1000,
      perTokenMaxFailures: 5,
      maxEntries: 10000,
    },
    kdfConcurrency: 2,
    kdfQueueLimit: 100,
    kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128,
    maxPasswordLength: 256,
    staticDir,
  };
  const server = createServer({ pool, config });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base, staticDir, close: () => new Promise((res) => server.close(res)) };
}

// 起服 + U1 claim 拿租约（三个用例都要这套前置：认证与 fencing 必须**有效**，
// 否则 404 是「没认证上」而非「端点没了」，整条用例就是假绿）。
async function claimHeaders(s, auth) {
  const claim = await fetch(`${s.base}/api/internal/claim`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ capacity: 1, hold_ms: 10 }),
  });
  assert.equal(claim.status, 200, `前置 U1 claim 必须 200，得 ${claim.status}`);
  const ticket = await claim.json();
  return { ...auth, 'X-Claim-Token': ticket.claim_token, 'Content-Type': 'application/json' };
}

// ---------------------------------------------------------------------------
// issue #1347 切片 B：`/runstate*` 六个路径已退役（erix-agent 0.42 起引擎不再读写 run-state）。
//
// 断言的是**退役的形状**，不是「功能还在」：带有效内部认证（容器 token + 有效 claim token +
// writer fencing）打过去必须 404 `not_found`。两个作用域各钉一次；PUT/GET 两条方法各钉一次；
// `/status` 子路径单独钉一次（它曾经是最容易被「只删主路径留 status」漏掉的那一支）。
// 反向自证：同一作用域里仍活着的端点不得跟着 404（否则上面的 404 是「路由前缀坏了」的假绿）。
// ---------------------------------------------------------------------------
test('#1347 切片 B 退役回归：六个 /runstate* 路径带有效内部认证打过去 ⇒ 404 not_found（不是 500/405/204）', async () => {
  const { pool, runId, sessionId, token } = seedClaimable();
  const s = await startServer(pool);
  try {
    const auth = { Authorization: `Bearer ${token}` };
    const headers = await claimHeaders(s, auth);

    const shots = [
      ['U-旧 saveRunState run 作用域 PUT', 'PUT', `/api/internal/runs/${runId}/runstate`, { run_state: { stateVersion: 3 } }],
      ['U-旧 loadRunState run 作用域 GET', 'GET', `/api/internal/runs/${runId}/runstate`, null],
      ['U-旧 loadRunStateStatus run 作用域 GET', 'GET', `/api/internal/runs/${runId}/runstate/status`, null],
      ['S-旧 saveSessionRunState session 作用域 PUT', 'PUT', `/api/internal/transcript/${sessionId}/runstate?run_id=${runId}`, { run_state: { stateVersion: 3 } }],
      ['S-旧 loadSessionRunState session 作用域 GET', 'GET', `/api/internal/transcript/${sessionId}/runstate?run_id=${runId}`, null],
      ['S-旧 loadSessionRunStateStatus session 作用域 GET', 'GET', `/api/internal/transcript/${sessionId}/runstate/status?run_id=${runId}`, null],
      // 方法也不该被特殊照顾：旧代码在这里是 405 method_not_allowed，现在路径没了 ⇒ 404。
      ['U-旧 /runstate POST（曾经 405）', 'POST', `/api/internal/runs/${runId}/runstate`, {}],
    ];
    for (const [label, method, p, body] of shots) {
      const res = await fetch(`${s.base}${p}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
      assert.equal(res.status, 404, `${label} 必须 404（端点已删），得 ${res.status}：${JSON.stringify(await res.clone().json().catch(() => null))}`);
      const payload = await res.json().catch(() => null);
      assert.equal(payload?.error?.code, 'not_found', `${label} 的 404 必须是通用 not_found，不是发明新错误码（如 run_state_retired）`);
    }
    // 评审 #1351 should-fix：退役路径的 404 必须**先于** writer 参数校验（缺 run_id / 坏 run_id 都不得变成 400）。
    const noWriterShots = [
      ['S-旧 session /runstate 缺 run_id', 'GET', `/api/internal/transcript/${sessionId}/runstate`, null],
      ['S-旧 session /runstate/status 坏 run_id', 'GET', `/api/internal/transcript/${sessionId}/runstate/status?run_id=not-a-uuid`, null],
      ['U-旧 run /runstate 坏 run id', 'GET', '/api/internal/runs/not-a-uuid/runstate', null],
    ];
    for (const [label, method, p, body] of noWriterShots) {
      const res = await fetch(`${s.base}${p}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
      assert.equal(res.status, 404, `${label} 必须 404（路径不存在优先于参数校验），得 ${res.status}`);
      const payload = await res.json().catch(() => null);
      assert.equal(payload?.error?.code, 'not_found', `${label} 的 404 必须是 not_found`);
    }

    // 反向自证（同一作用域各一条仍活着的端点）：
    //   · run 作用域：GET /runs/:id/transcript（U-读侧，仍在）
    //   · session 作用域：GET /transcript/:key（S1 读侧，仍在）
    const aliveRun = await fetch(`${s.base}/api/internal/runs/${runId}/transcript`, { headers });
    assert.notEqual(aliveRun.status, 404, 'run 作用域 /transcript 还活着 ⇒ 不得 404（否则上面几条是路由前缀坏了的假绿）');
    const aliveSession = await fetch(`${s.base}/api/internal/transcript/${sessionId}?run_id=${runId}`, { headers });
    assert.notEqual(aliveSession.status, 404, 'session 作用域 /transcript/:key 还活着 ⇒ 不得 404');

    // 反向自证 2：run-state 的**同名邻居** U2 `/state` 必须还活着（它是 runs.status 的唯一权威
    // 写入口，不是 store 快照）。PUT running 拿到 200 ⇒ 证明本单没顺手把 /state 一起删掉。
    const aliveState = await fetch(`${s.base}/api/internal/runs/${runId}/state`, {
      method: 'PUT', headers, body: JSON.stringify({ state: 'running' }),
    });
    assert.equal(aliveState.status, 200, `U2 /state 必须还活着，得 ${aliveState.status}`);
    assert.equal(pool.runs[0].status, 'running', 'U2 markRunning 仍写 runs.status');
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// 源码级防回潮：portal 侧那批只为 `/runstate*` 服务的函数不得复活（复活了就意味着端点被
// 半修回去，而 HTTP 面已按 404 退役 ⇒ 会出现「有函数没路由」的半吊子状态）。
// `runs.run_state` 列名本身允许出现（claim ticket 读 `host_max_rounds` / `host_review_only`）。
// ---------------------------------------------------------------------------
test('#1347 切片 B 源码级：portal/src 不得再导出 run-state 快照函数，internal.js 的退役注释必须在位', () => {
  const internalSrc = fs.readFileSync(new URL('../src/internal.js', import.meta.url), 'utf8');
  const httpSrc = fs.readFileSync(new URL('../src/http.js', import.meta.url), 'utf8');

  for (const name of ['saveSessionRunState', 'loadSessionRunState', 'loadSessionRunStateStatus',
    'saveRunState', 'loadRunState', 'loadRunStateStatus', 'runStateStatusRecord']) {
    assert.ok(!new RegExp(`export\\s+async\\s+function\\s+${name}\\b`).test(internalSrc),
      `portal/src/internal.js 不得再 export ${name}（写者已随 erix-agent 0.42 消失）`);
  }
  // 退役子路径只允许出现「早于 writer 参数校验的显式 404 守卫」（评审 #1351 should-fix），不得再调
  // 任何 run-state 快照函数（半修回去的形态）。
  assert.match(httpSrc, /sub === '\/runstate' \|\| sub === '\/runstate\/status'/,
    'http.js 必须保留退役子路径的显式 404 守卫（先于 run_id 校验）');
  assert.ok(!/internal\.(saveSessionRunState|loadSessionRunState|loadSessionRunStateStatus|saveRunState|loadRunState|loadRunStateStatus)\b/.test(httpSrc),
    'http.js 不得再调用已删除的 run-state 快照函数');
  assert.match(internalSrc, /已退役，issue #1347 切片 B/, 'internal.js 必须留下退役注释（照 #640 checkpoint 先例）');
  assert.equal((httpSrc.match(/issue #1347 切片 B/g) ?? []).length >= 2, true,
    'http.js 的两个作用域都要写明退役口径与 404 落点');
});

// issue #220：用户 stop 把 runs.status 置 cancelling 后，agentd 那次正常的 `PUT /state`(running)
// 走 U2 必须拿到 2xx ack（否则被引擎渲染成 persistence_failed 的落盘失败）。
// 口径：200 + {state:"cancelling", idempotent:true}，runs.status 不回 running，且**不校验租约**
// （该 ack 零写入、无可 fence 的对象；若去断言租约，claim_token 已被停止路径清空就会变成 409 lease_lost
// ——清理时机与本次写入无关，口径见 portal.md §9.6）。
// ⚠ 这条**不随 #1347 切片 B 退役**：0.44 时代 agentd 仍自己发 U2（不经 store 方法）。
test('U2 /state：cancelling 期间的 running 写入 → 200 幂等 ack（不依赖租约、不回 running）', async () => {
  const { pool, runId, token } = seedClaimable();
  const s = await startServer(pool);
  try {
    const auth = { Authorization: `Bearer ${token}` };
    const claim = await fetch(`${s.base}/api/internal/claim`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ capacity: 1, hold_ms: 10 }),
    });
    assert.equal(claim.status, 200);
    const ticket = await claim.json();

    // 正常落一次 running（拿 started_at 基线），再模拟停止 + 租约清空。
    const headers = { ...auth, 'X-Claim-Token': ticket.claim_token, 'Content-Type': 'application/json' };
    assert.equal((await fetch(`${s.base}/api/internal/runs/${runId}/state`, {
      method: 'PUT', headers, body: JSON.stringify({ state: 'running' }),
    })).status, 200);
    const startedAt = pool.runs[0].started_at;
    pool.runs[0].status = 'cancelling';
    pool.runs[0].cancel_requested_at = Date.now();
    Object.assign(pool.queue[0], { status: 'cancelled', claim_token: null, lease_until: null, claimed_at: null, owner_container_id: null });

    const ack = await fetch(`${s.base}/api/internal/runs/${runId}/state`, {
      method: 'PUT',
      // 故意带已被清空的旧 claim_token：证明这条 ack 不靠租约成立。
      headers,
      body: JSON.stringify({ state: 'running' }),
    });
    assert.equal(ack.status, 200, `cancelling + running 必须 2xx，得 ${ack.status}: ${JSON.stringify(await ack.clone().json().catch(() => null))}`);
    assert.deepEqual(await ack.json(), { state: 'cancelling', idempotent: true });
    assert.equal(pool.runs[0].status, 'cancelling', 'runs.status 不得被改回 running');
    assert.equal(pool.runs[0].started_at, startedAt, 'started_at 不得再次前移');
    assert.equal(pool.queue[0].status, 'cancelled');
    assert.equal(pool.queue[0].claim_token, null, 'ack 不得回填租约');
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// issue #640：`/checkpoint*` 四个端点已退役（erix-agent 0.33.0 起引擎不再读写 run snapshot）。
//
// 这条断言的是**退役的形状**，不是「功能还在」：带**有效**内部认证（容器 token + 有效 claim token +
// writer fencing）打过去必须 **404 `not_found`**，不能是 500（路由分支被删但 handler 里还留着半截
// ⇒ `internal.putCheckpoint is not a function` 那种 500），也不能是 405（方法对了路径还在 = 端点没删干净）。
// 两个作用域（U8/U9 run 作用域、S3/S4 session 作用域）各钉一次，`/latest` 与裸路径各钉一次。
// 反向自证：同作用域打一条**仍活着**的读侧端点 ⇒ 必须不是 404（否则 404 是路由前缀坏了，不是端点没了）。
// ⚠ #1347 切片 B 之后 `/runstate` 自己也退役了 ⇒ 反向自证的锚点换成 `/transcript*` 读侧。
// ---------------------------------------------------------------------------
test('#640 退役回归：四个 /checkpoint* 端点带有效内部认证打过去 ⇒ 404 not_found（不是 500/405）', async () => {
  const { pool, runId, sessionId, token } = seedClaimable();
  const s = await startServer(pool);
  try {
    const auth = { Authorization: `Bearer ${token}` };
    const headers = await claimHeaders(s, auth);

    const shots = [
      ['U8 run 作用域 PUT', 'PUT', `/api/internal/runs/${runId}/checkpoint`, { revision: 1, snapshot: { round: 1 } }],
      ['U9 run 作用域 GET', 'GET', `/api/internal/runs/${runId}/checkpoint/latest`, null],
      ['S4 session 作用域 PUT', 'PUT', `/api/internal/transcript/${sessionId}/checkpoint?run_id=${runId}`, { revision: 1, snapshot: { round: 1 } }],
      ['S5 session 作用域 GET', 'GET', `/api/internal/transcript/${sessionId}/checkpoint/latest?run_id=${runId}`, null],
    ];
    for (const [label, method, p, body] of shots) {
      const res = await fetch(`${s.base}${p}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
      assert.equal(res.status, 404, `${label} 必须 404（端点已删），得 ${res.status}：${JSON.stringify(await res.clone().json().catch(() => null))}`);
      const payload = await res.json().catch(() => null);
      assert.equal(payload?.error?.code, 'not_found', `${label} 的 404 必须是通用 not_found，不是发明新错误码`);
    }

    // 反向自证：同一作用域里仍活着的端点不得跟着 404（否则上面四条是「路由前缀坏了」的假绿）。
    const aliveRun = await fetch(`${s.base}/api/internal/runs/${runId}/transcript`, { headers });
    assert.notEqual(aliveRun.status, 404, 'run 作用域 /transcript 还活着 ⇒ 不得 404');
    const aliveSession = await fetch(`${s.base}/api/internal/transcript/${sessionId}?run_id=${runId}`, { headers });
    assert.notEqual(aliveSession.status, 404, 'session 作用域 /transcript/:key 还活着 ⇒ 不得 404');
  } finally {
    await s.close();
  }
});
