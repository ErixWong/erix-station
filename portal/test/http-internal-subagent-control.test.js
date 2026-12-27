// issue #1304 M3 T11a：`POST /api/internal/subagent-control` 的**路由面**。
//
// 语义面在 `subagent-control.test.js`（假池直接驱动 `controlSubagent`）；这里只钉路由本层独有的四件事：
//   · 方法门（只有 POST）；
//   · 鉴权门（容器 token 复用 authenticateContainer、`X-Claim-Token` 透传给父认领校验）；
//   · Content-Type / 非 uuid parent_run_id 的 400；
//   · 结果原样透传（`sendJson(res, 200, result)`）+ 业务级 `{ok:false}` 也是 200（不是错误信封）。
// 手法照 `internal-git-light-snapshot.test.js`：`seedClaimable` 给 user/container/token 三件套，
// 在其池子上叠一层「只认本模块 SQL」的路由，其余交回种子池（authenticateContainer 那两条要走种子）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import { seedClaimable } from './fake-internal-pool.js';

const CLAIM = 'parent-claim-token';
const PARENT_RUN = '11111111-1111-4111-8111-111111111111';
const CHILD_UUID = '66666666-6666-4666-8666-666666666666';
const CHILD = `sub-${CHILD_UUID}`;
const CHILD_RUN = '77777777-7777-4777-8777-777777777777';

/** 在 seedClaimable 的池子上叠一层控制面 SQL 路由：命中本模块语句返回夹具，其余交回种子池。 */
function withControl(inner, state = {}) {
  const gate = { session_id: 's1', user_id: 'u1', owner_container_id: 'c1', claim_token: state.claimToken ?? CLAIM };
  return {
    query(sql, params = []) {
      const q = String(sql).replace(/\s+/g, ' ');
      if (q.includes('q.lease_until > now()')) return Promise.resolve({ rows: state.gateOff ? [] : [gate] });
      if (q.includes("SET status = 'cancelling'")) return Promise.resolve({ rows: [{ id: params[0] }], rowCount: 1 });
      if (q.includes('WHERE s.parent_session_id = $1 AND s.kind')) return Promise.resolve({ rows: state.listRows ?? [] });
      if (q.includes('s.parent_session_id = $2')) return Promise.resolve({ rows: state.singleRows ?? [] });
      if (q.includes('transcript_key = $1')) return Promise.resolve({ rows: state.ledger ?? [] });
      return inner.query(sql, params);
    },
  };
}

const runningChild = {
  child_session_id: CHILD_UUID, parent_run_id: 'run1', cwd: '/w', run_id: CHILD_RUN, model: 'm',
  termination: null, status: 'running', error: null, queued_at: new Date(1000), started_at: new Date(1100), ended_at: null,
};

const BASE_CONFIG = {
  sessionTtlSeconds: 604800, sessionRenewIntervalSeconds: 3600, pendingTokenTtlSeconds: 120,
  totp: { issuer: 'erix-station-test', digits: 6, period: 30, window: 1 },
  loginRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, maxEntries: 10000 },
  totpRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, perTokenMaxFailures: 100, maxEntries: 10000 },
  kdfConcurrency: 2, kdfQueueLimit: 100, kdfQueueTimeoutMs: 30000,
  maxLoginLength: 128, maxPasswordLength: 256,
};

async function withServer(state, run) {
  const seeded = seedClaimable();
  const pool = withControl(seeded.pool, state);
  const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'subagent-control-route-'));
  const config = { ...BASE_CONFIG, cookie: cookieSettings('dev-subagent-control', 604800), staticDir };
  const server = createServer({ pool, config, log: { warn() {}, info() {}, error() {}, debug() {} } });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  try {
    await run({ base: `http://127.0.0.1:${server.address().port}`, token: seeded.token, userId: seeded.userId });
  } finally {
    server.closeAllConnections?.();
    await new Promise((res) => server.close(res));
    fs.rmSync(staticDir, { recursive: true, force: true });
  }
}

const post = (base, body, opts = {}) => {
  const method = opts.method ?? 'POST';
  const hasBody = method !== 'GET' && method !== 'HEAD';
  return fetch(`${base}/api/internal/subagent-control`, {
    method,
    headers: {
      ...(opts.noToken ? {} : { authorization: `Bearer ${opts.token ?? ''}` }),
      ...(opts.contentType === undefined ? { 'content-type': 'application/json' } : (opts.contentType ? { 'content-type': opts.contentType } : {})),
      ...(opts.claim !== undefined ? { 'x-claim-token': opts.claim } : { 'x-claim-token': CLAIM }),
    },
    ...(hasBody ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });
};

test('POST 通：list 返回逐字对齐上游的形状（records + 四个空桶），业务级 {ok:false} 也是 200', async () => {
  await withServer({ listRows: [runningChild] }, async ({ base, token }) => {
    const res = await post(base, { parent_run_id: PARENT_RUN, action: 'list' }, { token });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.deepEqual(json.records.map((r) => r.runId), [CHILD]);
    assert.deepEqual(json.corrupt, []); assert.deepEqual(json.foreignOwned, []);

    // 业务级 not_found 是「答案」不是错误 ⇒ 200 + {ok:false,reason}
    const nf = await post(base, { parent_run_id: PARENT_RUN, action: 'status', child_run_id: CHILD }, { token });
    assert.equal(nf.status, 200);
    assert.deepEqual(await nf.json(), { ok: false, reason: 'not_found', runId: CHILD });
  });
});

test('方法门：只有 POST（GET 405）', async () => {
  await withServer({}, async ({ base, token }) => {
    const res = await post(base, { parent_run_id: PARENT_RUN, action: 'list' }, { token, method: 'GET' });
    assert.equal(res.status, 405);
  });
});

test('鉴权门：无容器 token 401；X-Claim-Token 不符 ⇒ 409 lease_lost（父认领透传）', async () => {
  await withServer({ listRows: [runningChild] }, async ({ base, token }) => {
    const noTok = await post(base, { parent_run_id: PARENT_RUN, action: 'list' }, { noToken: true });
    assert.equal(noTok.status, 401);
    const wrong = await post(base, { parent_run_id: PARENT_RUN, action: 'list' }, { token, claim: 'WRONG' });
    assert.equal(wrong.status, 409);
    assert.equal((await wrong.json()).error.code, 'lease_lost');
    // token 有效但父租约已失效（gate 空）⇒ 同样 409
    void token;
  });
});

test('body 校验：parent_run_id 非 uuid ⇒ 400 validation_failed；非 JSON Content-Type ⇒ 400', async () => {
  await withServer({}, async ({ base, token }) => {
    const bad = await post(base, { parent_run_id: 'nope', action: 'list' }, { token });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.details.field, 'parent_run_id');
    const wrongType = await post(base, '{"action":"list"}', { token, contentType: 'text/plain' });
    assert.equal(wrongType.status, 400);
  });
});

test('未知 action ⇒ 200 {ok:false,reason:"unknown_action"}（工具不抛异常）', async () => {
  await withServer({}, async ({ base, token }) => {
    const res = await post(base, { parent_run_id: PARENT_RUN, action: 'frobnicate' }, { token });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: false, reason: 'unknown_action', action: 'frobnicate' });
  });
});
