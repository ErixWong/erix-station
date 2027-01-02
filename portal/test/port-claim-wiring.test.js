// 单测：切片 8 端口 claim 的 **HTTP/runner 接线面**（application-shelf §10.1/§11）。
//
// 与 port-claims.test.js 的分工：那一份钉状态机内核（claimPort/approve/reject/revoke 的事务序、
// 预留唯一、回滚零残留）；本一份钉**接线层**新导出的东西——
//   · 列表可见性（listApplicationPortClaims：owner/admin 可见、第三方 404 不留探测面）；
//   · 管理面列表（listAdminPortClaims：status 过滤 + 页码分页 + 非法 status 400）；
//   · 带越权判据的撤销（revokeClaimChecked：别人的 claim / 跨应用 ⇒ 查无 404；admin 代撤放行）；
//   · admin approve/reject 的落库与审计（走模块，本文件不重复测状态机，只验接线口径）；
//   · 纯函数 routesFromActiveClaims + listActiveClaimRoutes：**路由只含 active claim**；
//   · regenerateRoutesFromActiveClaims：复用 routes.js 全量重建入队（不直写路由文件）；
//   · runner 工具 createPortTools（port-tools.js）：参数校验 / 失败内化 / 未知工具；
//   · agentd 代发 portToolsCallResponse：工具名→端点映射 + 鉴权失败（unauthorized）内化 + lease_lost 置 dropped。
// 假 pool 与 port-claims.test.js 同族语义（BEGIN 快照 / ROLLBACK 撤销 / 部分唯一索引 23505 /
// 0081 CHECK），另加接线函数用到的几条 SELECT 的建模。零真库零真盘。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  claimPort, approveClaim, rejectClaim, revokeClaim,
  listApplicationPortClaims, listAdminPortClaims, getPortClaimById, revokeClaimChecked,
  routesFromActiveClaims, listActiveClaimRoutes, regenerateRoutesFromActiveClaims,
  PortClaimError, PORT_CLAIM_ACTIVE_AUTO_LIMIT,
} from '../src/port-claims.js';
import { createPortTools, PORT_TOOL_NAMES } from '../../runner/lib/port-tools.js';
import { portToolsCallResponse } from '../../runner/agentd.js';
import { MSG } from '../../runner/lib/ipc.js';

const BASE = 'fde.erix.vip';
const PUBLIC_BASE = 'http://station.fde.erix.vip:8090';
const FDE = 'u-fde-1';
const OTHER = 'u-fde-2';
const ADMIN = 'u-admin';
const FDE_NAME = 'alice';
const APP_A = 'app-aaa';
const APP_B = 'app-bbb';
const QUIET = { log() {}, warn() {}, error() {} };

function sqlError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}
function isLiveClaim(c) { return c.status === 'active' || c.status === 'pending'; }
function isLiveAlloc(a) { return a.state !== 'released'; }

/** 接线层假 store：与 port-claims.test.js 同族（快照撤销），额外建模列表面/管理面/路由面的 SELECT。 */
function makeStore({ apps = [], claims = [], allocations = [], grants = [], users = [] } = {}) {
  return {
    apps: apps.map((a) => ({ status: 'active', ...a })),
    claims: claims.map((c, i) => ({
      id: `apc-seed-${i + 1}`, requested_by: FDE, decided_by: null, decided_at: null,
      decision_note: null, created_at: `2026-01-0${1 + (i % 9)}T00:00:00Z`, ...c,
    })),
    allocations: allocations.map((a, i) => ({ state: 'allocated', released_at: null, id: `alloc-seed-${i + 1}`, ...a })),
    grants: grants.map((g, i) => ({ state: 'active', revoked_at: null, id: `grant-seed-${i + 1}`, ...g })),
    users: [{ id: FDE, fde_name: FDE_NAME }, ...users],
    audit: [],
    routeOutbox: [],
    matOutbox: [],
    seq: [],
  };
}

function makeClient(store) {
  let snapshot = null;
  let allocSeq = 0;
  const client = {
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      store.seq.push(s.split(' ').slice(0, 4).join(' '));
      if (s === 'BEGIN') {
        snapshot = JSON.parse(JSON.stringify({
          apps: store.apps, claims: store.claims, allocations: store.allocations,
          grants: store.grants, audit: store.audit, routeOutbox: store.routeOutbox, matOutbox: store.matOutbox,
        }));
        return { rows: [] };
      }
      if (s === 'COMMIT') { snapshot = null; return { rows: [] }; }
      if (s === 'ROLLBACK') {
        if (snapshot) { Object.assign(store, JSON.parse(JSON.stringify(snapshot))); snapshot = null; }
        return { rows: [] };
      }
      if (s.startsWith('SELECT pg_advisory_xact_lock')) return { rows: [] };
      if (s.includes('FROM applications WHERE id = $1')) {
        const row = store.apps.find((a) => a.id === params[0]) ?? null;
        return { rows: row ? [row] : [] };
      }
      if (s.includes('FROM users WHERE id = $1')) {
        const row = store.users.find((u) => u.id === params[0]) ?? null;
        return { rows: row ? [{ fde_name: row.fde_name }] : [] };
      }
      // ---- 接线层新增 SELECT（必须在通用 `WHERE id = $1` 之前匹配）----
      // 本应用 claim 列表（listApplicationPortClaims）。
      if (s.includes('WHERE application_id = $1 ORDER BY port ASC')) {
        return { rows: store.claims.filter((c) => c.application_id === params[0]).sort((a, b) => a.port - b.port) };
      }
      // 管理面 count（listAdminPortClaims）。
      if (s.includes('AS total FROM application_port_claims c')) {
        const total = params.length
          ? store.claims.filter((c) => c.status === params[0]).length
          : store.claims.length;
        return { rows: [{ total }] };
      }
      // 管理面列表（LEFT JOIN users，created_at DESC + LIMIT/OFFSET）。
      if (s.includes('LEFT JOIN users u ON u.id = c.fde_id') && s.includes('ORDER BY c.created_at DESC')) {
        const limit = params[params.length - 2];
        const offset = params[params.length - 1];
        let rows = params[0] && /WHERE c\.status/.test(s)
          ? store.claims.filter((c) => c.status === params[0])
          : [...store.claims];
        rows = rows
          .map((c) => ({ ...c, fde_name: store.users.find((u) => u.id === c.fde_id)?.fde_name ?? null }))
          .slice(offset, offset + limit);
        return { rows };
      }
      // active claims 路由派生（JOIN users + LEFT JOIN port_allocations，只取 active）。
      if (s.includes('NULLS LAST, c.port ASC')) {
        const fdeId = params[0] ?? null;
        const rows = store.claims
          .filter((c) => c.status === 'active' && (!fdeId || c.fde_id === fdeId))
          .map((c) => {
            const alloc = store.allocations.find((a) => a.id === c.port_allocation_id && isLiveAlloc(a));
            const user = store.users.find((u) => u.id === c.fde_id);
            return {
              id: c.id, fde_id: c.fde_id, application_id: c.application_id, port_allocation_id: c.port_allocation_id,
              port: c.port, status: c.status, fde_name: user?.fde_name ?? null,
              hostname: alloc?.hostname ?? null, url: alloc?.url ?? null,
            };
          });
        return { rows };
      }
      // ---- 状态机内核 SELECT（与 port-claims.test.js 同）----
      if (s.includes('FROM application_port_claims WHERE fde_id = $1 AND port = $2')) {
        const [fdeId, port] = params;
        return { rows: store.claims.filter((c) => c.fde_id === fdeId && c.port === port && isLiveClaim(c)) };
      }
      if (s.includes('AS active_count')) {
        return { rows: [{ active_count: store.claims.filter((c) => c.fde_id === params[0] && c.status === 'active').length }] };
      }
      if (s.includes('FROM application_port_claims WHERE fde_id = $1 AND status')) {
        return { rows: store.claims.filter((c) => c.fde_id === params[0] && isLiveClaim(c)).sort((a, b) => a.port - b.port) };
      }
      if (s.includes('FROM application_port_claims WHERE id = $1')) {
        const row = store.claims.find((c) => c.id === params[0]) ?? null;
        return { rows: row ? [{ ...row }] : [] };
      }
      if (s.startsWith('INSERT INTO application_port_claims')) {
        const [id, fdeId, applicationId, allocationId, port, launchCommand, status, requestedBy] = params;
        if (status === 'active' && (allocationId == null)) throw sqlError('23514', 'active 必有 allocation');
        if (requestedBy == null) throw sqlError('23502', 'requested_by NOT NULL');
        if (isLiveClaim({ status }) && store.claims.some((c) => isLiveClaim(c) && c.fde_id === fdeId && c.port === port)) {
          throw sqlError('23505', 'duplicate key ... "application_port_claims_live_uq"');
        }
        const row = {
          id, fde_id: fdeId, application_id: applicationId, port_allocation_id: allocationId, port,
          launch_command: launchCommand, status, requested_by: requestedBy,
          decided_by: null, decided_at: null, decision_note: null, created_at: new Date().toISOString(),
        };
        store.claims.push(row);
        return { rows: [row] };
      }
      if (s.startsWith('UPDATE application_port_claims')) {
        const row = store.claims.find((c) => c.id === params[0]);
        if (!row) return { rows: [] };
        const set = /SET status = '(\w+)'/.exec(s)?.[1];
        if (set === 'active' && (params[1] == null)) throw sqlError('23514', 'active 必有 allocation');
        row.status = set;
        if (set === 'active') row.port_allocation_id = params[1];
        row.decided_by = params[set === 'active' ? 2 : 1];
        row.decision_note = params[set === 'active' ? 3 : 2];
        return { rows: [{ ...row }] };
      }
      if (s.startsWith('INSERT INTO port_allocations')) {
        const [fdeId, port, hostname, url] = params;
        const live = store.allocations.find((a) => isLiveAlloc(a) && a.fde_id === fdeId && a.port === port);
        if (live) return { rows: [] };
        const row = { id: `alloc-${++allocSeq}`, fde_id: fdeId, scope: 'fde', port, role: 'spare', hostname, url, exposure: 'private', state: 'allocated', released_at: null };
        store.allocations.push(row);
        return { rows: [{ id: row.id }] };
      }
      if (s.includes('FROM port_allocations WHERE fde_id = $1 AND port = $2')) {
        const live = store.allocations.find((a) => isLiveAlloc(a) && a.fde_id === params[0] && a.port === params[1]);
        return { rows: live ? [{ id: live.id }] : [] };
      }
      if (s.startsWith('UPDATE port_allocations')) {
        const row = store.allocations.find((a) => a.id === params[0] && a.state !== 'released');
        if (!row) return { rows: [], rowCount: 0 };
        row.state = 'released';
        row.released_at = new Date();
        return { rows: [{ id: row.id }], rowCount: 1 };
      }
      if (s.startsWith('UPDATE preview_grants')) {
        let n = 0;
        for (const g of store.grants) {
          if (params[0].includes(g.allocation_id) && g.state === 'active') { g.state = 'revoked'; g.revoked_at = new Date(); n += 1; }
        }
        return { rows: [], rowCount: n };
      }
      if (s.includes('INSERT INTO route_revisions') || s.includes('INSERT INTO materialize_revisions')) return { rows: [{ revision: 1 }] };
      if (s.includes('INSERT INTO route_outbox')) {
        store.routeOutbox.push({ aggregate: params[0], aggregate_id: params[1], op: params[2], payload: JSON.parse(params[4]) });
        return { rows: [] };
      }
      if (s.includes('INSERT INTO materialize_outbox')) {
        store.matOutbox.push({ fde_id: params[0], op: params[1], payload: JSON.parse(params[3]) });
        return { rows: [] };
      }
      if (s.includes('INSERT INTO audit_log')) {
        store.audit.push({ actor_id: params[0], action: params[1], target: params[2], details: JSON.parse(params[3]) });
        return { rows: [] };
      }
      throw new Error(`fake: 未识别 SQL：${s.slice(0, 120)}`);
    },
  };
  return {
    pool: { connect: async () => ({ ...client, release() {} }), query: (sql, params) => client.query(sql, params) },
    client,
  };
}

async function expectCode(promise, code, httpStatus) {
  let caught = null;
  await promise.then(() => {}, (e) => { caught = e; });
  assert.ok(caught instanceof PortClaimError, `期望 PortClaimError，实得 ${String(caught)}`);
  assert.equal(caught.code, code);
  if (httpStatus !== undefined) assert.equal(caught.httpStatus, httpStatus, `${code} 应映 httpStatus ${httpStatus}`);
  return caught;
}

const appA = { id: APP_A, owner_user_id: FDE, status: 'active' };

// ── ① owner 建 claim：≤10 自动 active / 超额 pending（接线复用 claimPort，此处验「通过配额」两态）────
test('① owner 建 claim：首个 ≤10 自动 active；第 11 个落 pending 不建 allocation、不入队派生链', async () => {
  const store = makeStore({ apps: [appA] });
  const { pool } = makeClient(store);
  const first = await claimPort(pool, {
    fdeId: FDE, applicationId: APP_A, port: 22010, launchCommand: 'npm run dev',
    requestedBy: FDE, baseDomain: BASE, publicBaseUrl: PUBLIC_BASE, fdeName: FDE_NAME, log: QUIET,
  });
  assert.equal(first.status, 'active');
  assert.equal(first.allocation_created, true);

  // 灌满 10 个 active（占位 + allocation），再 claim 第 11 个 → pending。
  for (let p = 0; p < PORT_CLAIM_ACTIVE_AUTO_LIMIT; p += 1) {
    store.claims.push({
      id: `apc-a${p}`, fde_id: FDE, application_id: APP_A, port: 22100 + p, status: 'active',
      launch_command: 'x', port_allocation_id: `alloc-a${p}`, requested_by: FDE,
      decided_by: null, decided_at: null, decision_note: null, created_at: '2026-01-01T00:00:00Z',
    });
    store.allocations.push({ id: `alloc-a${p}`, fde_id: FDE, port: 22100 + p, state: 'allocated', hostname: 'h', url: 'u' });
  }
  const outboxBefore = store.routeOutbox.length;
  const over = await claimPort(pool, {
    fdeId: FDE, applicationId: APP_A, port: 22555, launchCommand: 'npm run dev',
    requestedBy: FDE, baseDomain: BASE, publicBaseUrl: PUBLIC_BASE, fdeName: FDE_NAME, log: QUIET,
  });
  assert.equal(over.status, 'pending', 'active 数已达上限 ⇒ 超额落 pending 走审批');
  assert.equal(over.port_allocation_id, null, 'pending 不落 allocation');
  assert.equal(store.routeOutbox.length, outboxBefore, 'pending 不入队 route 派生链（未批准不生成路由）');
});

// ── ② owner 越权：列表可见性 + 撤销归属（查无口径 404）──────────────────────────────────────────
test('② listApplicationPortClaims：owner 可见全部（含终态），admin 可见，第三方 404 不留探测面', async () => {
  const store = makeStore({
    apps: [appA],
    claims: [
      { id: 'apc-1', fde_id: FDE, application_id: APP_A, port: 22001, status: 'active', port_allocation_id: 'alloc-1' },
      { id: 'apc-2', fde_id: FDE, application_id: APP_A, port: 22002, status: 'revoked' },
    ],
  });
  const { pool } = makeClient(store);
  const own = await listApplicationPortClaims(pool, { applicationId: APP_A, actorId: FDE });
  assert.deepEqual(own.items.map((c) => c.id), ['apc-1', 'apc-2'], '含终态历史，port 升序');
  const asAdmin = await listApplicationPortClaims(pool, { applicationId: APP_A, actorId: ADMIN, actorIsAdmin: true });
  assert.equal(asAdmin.items.length, 2, 'admin 可见他人应用的 claim');
  await expectCode(
    listApplicationPortClaims(pool, { applicationId: APP_A, actorId: OTHER }),
    'port_claim_application_not_found', 404,
  );
});

test('②b revokeClaimChecked：别人的 claim / 跨应用 ⇒ 查无 404；admin 代撤放行 + 释放 allocation', async () => {
  const store = makeStore({
    apps: [appA, { id: APP_B, owner_user_id: OTHER }],
    claims: [{ id: 'apc-1', fde_id: FDE, application_id: APP_A, port: 22001, status: 'active', port_allocation_id: 'alloc-1', launch_command: 'x' }],
    allocations: [{ id: 'alloc-1', fde_id: FDE, port: 22001, state: 'allocated' }],
    users: [{ id: OTHER, fde_name: 'bob' }],
  });
  const { pool } = makeClient(store);
  await expectCode(
    revokeClaimChecked(pool, { claimId: 'apc-1', actorId: OTHER, actorIsAdmin: false, log: QUIET }),
    'port_claim_not_found', 404,
  );
  await expectCode(
    revokeClaimChecked(pool, { claimId: 'apc-1', applicationId: APP_B, actorId: FDE, actorIsAdmin: false, log: QUIET }),
    'port_claim_not_found', 404, 'claim 不属于路径应用 ⇒ 查无',
  );
  const out = await revokeClaimChecked(pool, { claimId: 'apc-1', actorId: ADMIN, actorIsAdmin: true, log: QUIET });
  assert.equal(out.status, 'revoked');
  assert.equal(out.released_allocation, true, 'admin 代撤同样在同事务释放 allocation');
  assert.deepEqual(store.audit.map((a) => a.action), ['user.port_claim_revoked'], 'admin 代撤按 N2 走 user 命名空间');
});

// ── ③ admin 列/approve/reject ────────────────────────────────────────────────────────────────
test('③ listAdminPortClaims：status 过滤 + 页码分页（§1.3 形状）+ 非法 status ⇒ 400', async () => {
  const store = makeStore({
    apps: [appA],
    claims: [
      { id: 'apc-1', fde_id: FDE, application_id: APP_A, port: 22001, status: 'pending' },
      { id: 'apc-2', fde_id: FDE, application_id: APP_A, port: 22002, status: 'active' },
      { id: 'apc-3', fde_id: FDE, application_id: APP_A, port: 22003, status: 'pending' },
    ],
  });
  const { pool } = makeClient(store);
  const pend = await listAdminPortClaims(pool, { status: 'pending', page: '1', pageSize: '10' });
  assert.deepEqual(pend.items.map((c) => c.status), ['pending', 'pending']);
  assert.equal(pend.pagination.total, 2);
  assert.equal(pend.pagination.total_pages, 1);
  assert.equal(pend.items[0].fde_name, FDE_NAME, '管理面附 fde_name');
  const all = await listAdminPortClaims(pool, {});
  assert.equal(all.pagination.total, 3, '缺省 = 全状态');
  await expectCode(listAdminPortClaims(pool, { status: 'bogus' }), 'port_claim_invalid_args', 400);
});

test('③b admin approve：pending→active 落 allocation + 派生链 + 审计 admin.port_claim_approved；reject 带 note', async () => {
  const store = makeStore({
    apps: [appA],
    claims: [{ id: 'apc-p', fde_id: FDE, application_id: APP_A, port: 22020, status: 'pending', launch_command: 'x' }],
  });
  const { pool } = makeClient(store);
  const approved = await approveClaim(pool, {
    claimId: 'apc-p', decidedBy: ADMIN, note: 'ok', baseDomain: BASE, publicBaseUrl: PUBLIC_BASE, log: QUIET,
  });
  assert.equal(approved.status, 'active');
  assert.ok(approved.port_allocation_id, '批准时才落 allocation');
  assert.deepEqual(store.routeOutbox.map((r) => [r.aggregate, r.op]), [['port_allocation', 'upsert']]);
  assert.deepEqual(store.audit.map((a) => [a.actor_id, a.action]), [[ADMIN, 'admin.port_claim_approved']]);

  const store2 = makeStore({
    apps: [appA],
    claims: [{ id: 'apc-p2', fde_id: FDE, application_id: APP_A, port: 22021, status: 'pending', launch_command: 'x' }],
  });
  const { pool: pool2 } = makeClient(store2);
  const rejected = await rejectClaim(pool2, { claimId: 'apc-p2', decidedBy: ADMIN, note: '重复登记', log: QUIET });
  assert.equal(rejected.status, 'rejected');
  assert.equal(store2.audit[0].action, 'admin.port_claim_rejected');
  assert.equal(store2.audit[0].details.note, '重复登记');
  assert.equal(store2.allocations.length, 0, 'rejected 不落 allocation');
});

// ── ④ 路由生成只含 active claim ────────────────────────────────────────────────────────────────
test('④ routesFromActiveClaims：pending/rejected/revoked 一律不进路由；active 用 allocation hostname/url 权威行', () => {
  const routes = routesFromActiveClaims([
    { id: 'apc-a', application_id: APP_A, port: 22001, status: 'active', fde_name: FDE_NAME, port_allocation_id: 'alloc-1', hostname: 'a.fde.erix.vip', url: 'https://a.fde.erix.vip' },
    { id: 'apc-p', application_id: APP_A, port: 22002, status: 'pending', fde_name: FDE_NAME },
    { id: 'apc-r', application_id: APP_A, port: 22003, status: 'rejected', fde_name: FDE_NAME },
    { id: 'apc-v', application_id: APP_A, port: 22004, status: 'revoked', fde_name: FDE_NAME },
    { id: 'apc-b', application_id: APP_A, port: 22005, status: 'active', fde_name: FDE_NAME, port_allocation_id: null },
  ], { baseDomain: BASE, publicBaseUrl: PUBLIC_BASE });
  assert.deepEqual(routes.map((r) => r.claim_id), ['apc-a', 'apc-b'], '只 active 进路由，hostname 升序');
  assert.equal(routes[0].hostname, 'a.fde.erix.vip');
  // 缺 hostname 的 active claim ⇒ §8.5 同源重算兜底。
  assert.match(routes[1].hostname, new RegExp(`22005.*${BASE.replace('.', '\\.')}`));
  assert.equal(routesFromActiveClaims([], { baseDomain: BASE }).length, 0);
});

test('④b listActiveClaimRoutes：DB 腿只取 active；regenerateRoutesFromActiveClaims 走 enqueueFullRebuild（不直写文件）', async () => {
  const store = makeStore({
    apps: [appA],
    claims: [
      { id: 'apc-a', fde_id: FDE, application_id: APP_A, port: 22001, status: 'active', port_allocation_id: 'alloc-1' },
      { id: 'apc-p', fde_id: FDE, application_id: APP_A, port: 22002, status: 'pending' },
    ],
    allocations: [{ id: 'alloc-1', fde_id: FDE, port: 22001, state: 'allocated', hostname: 'a.fde.erix.vip', url: 'https://a.fde.erix.vip' }],
  });
  const { pool } = makeClient(store);
  const { routes } = await listActiveClaimRoutes(pool, { baseDomain: BASE, publicBaseUrl: PUBLIC_BASE });
  assert.deepEqual(routes.map((r) => r.claim_id), ['apc-a']);
  const out = await regenerateRoutesFromActiveClaims(pool, { log: QUIET });
  assert.equal(out.enqueued, true);
  const rebuild = store.routeOutbox.at(-1);
  assert.equal(rebuild.aggregate, 'full_rebuild', '全量重建入队，路由 desired state 由 reconciler 现查 DB');
});

// ── ⑤ runner 工具走 internal 端点的鉴权与参数 ──────────────────────────────────────────────────
test('⑤ createPortTools：port.claim 参数映射/本地预校验；平台鉴权失败(403/404)内化为 isError，不抛', async () => {
  assert.deepEqual(PORT_TOOL_NAMES, ['port.list', 'port.claim', 'port.revoke']);
  const calls = [];
  const tools = createPortTools({
    callInternal: async (tool, args) => { calls.push({ tool, args }); return { ok: true, data: { claim_id: 'apc-x', status: 'active' } }; },
    log: QUIET.warn ?? undefined,
  });
  const r = await tools.executeTool('port.claim', { application_id: APP_A, port: '22010', launch_command: '  npm run dev  ' });
  assert.equal(r.metadata.isError, false, '成功不置 isError');
  assert.deepEqual(JSON.parse(r.content), { claim_id: 'apc-x', status: 'active' });
  assert.deepEqual(calls[0], { tool: 'port.claim', args: { application_id: APP_A, port: 22010, launch_command: 'npm run dev' } });

  // 本地预校验（省一次往返）。
  const bad = await tools.executeTool('port.claim', { application_id: '', port: 'x', launch_command: '' });
  assert.equal(bad.metadata.isError, true);
  assert.equal(bad.metadata.portClaimError, 'port_claim_invalid_args');

  // 平台鉴权/归属失败（越权被拒）→ 内化，不打死 run。
  const denied = await tools.executeTool('port.revoke', { claim_id: 'apc-other' });
  const toolsDeny = createPortTools({
    callInternal: async () => ({ ok: false, error: { code: 'port_claim_not_found', message: '查无（越权口径）' } }),
  });
  const d = await toolsDeny.executeTool('port.revoke', { claim_id: 'apc-other' });
  assert.equal(d.metadata.isError, true);
  assert.equal(d.metadata.portClaimError, 'port_claim_not_found');
  void denied;

  const unknown = await tools.executeTool('port.unknown', {});
  assert.equal(unknown.metadata.isError, true);
  assert.equal(unknown.metadata.portClaimError, 'port_tool_unknown');
});

test('⑤b agentd portToolsCallResponse：工具名→internal 端点映射 + 鉴权失败(unauthorized)内化 + lease_lost 置 dropped', async () => {
  const reqs = [];
  const sent = [];
  const mkCtx = () => ({ runId: 'run-1', dropped: false, worker: { connected: true, send: (m) => sent.push(m) } });
  const ctx = mkCtx();
  const request = async (method, p, { body } = {}) => { reqs.push({ method, p, body }); return { status: 200, data: { ok: 1 } }; };

  await portToolsCallResponse(ctx, { req_id: 1, tool: 'port.list' }, { request, logImpl: () => {} });
  await portToolsCallResponse(ctx, { req_id: 2, tool: 'port.claim', args: { application_id: APP_A, port: 22010, launch_command: 'x' } }, { request, logImpl: () => {} });
  await portToolsCallResponse(ctx, { req_id: 3, tool: 'port.revoke', args: { claim_id: 'apc-1', reason: 'done' } }, { request, logImpl: () => {} });
  assert.deepEqual(reqs.map((r) => [r.method, r.p]), [['GET', '/port-claims'], ['POST', '/port-claims'], ['POST', '/port-claims/revoke']]);
  assert.deepEqual(reqs[1].body, { application_id: APP_A, port: 22010, launch_command: 'x' });
  assert.equal(reqs[2].body.claim_id, 'apc-1');
  assert.deepEqual(sent.map((m) => [m.type, m.req_id, m.ok]), [
    [MSG.PORT_TOOLS_CALL_RESPONSE, 1, true], [MSG.PORT_TOOLS_CALL_RESPONSE, 2, true], [MSG.PORT_TOOLS_CALL_RESPONSE, 3, true],
  ]);

  // 鉴权失败（internal 端点鉴权不过 ⇒ 抛 unauthorized）→ 内化 ok:false，不抛。
  const ctx2 = mkCtx();
  const out2 = await portToolsCallResponse(ctx2, { req_id: 4, tool: 'port.list' }, {
    request: async () => { const e = new Error('unauthorized'); e.code = 'unauthorized'; throw e; },
    logImpl: () => {},
  });
  assert.equal(out2.ok, false);
  assert.equal(out2.error.code, 'unauthorized');
  assert.equal(ctx2.dropped, false, '非 lease_lost 不置 dropped');

  // lease_lost（claim 被抢）→ 置 dropped。
  const ctx3 = mkCtx();
  await portToolsCallResponse(ctx3, { req_id: 5, tool: 'port.list' }, {
    request: async () => { const e = new Error('lease_lost'); e.code = 'lease_lost'; throw e; },
    logImpl: () => {},
  });
  assert.equal(ctx3.dropped, true);

  // 未知工具 → ok:false（不触达 HTTP）。
  const reqs4 = [];
  const out4 = await portToolsCallResponse(mkCtx(), { req_id: 6, tool: 'bogus' }, {
    request: async (m, p) => { reqs4.push(p); return { data: {} }; }, logImpl: () => {},
  });
  assert.equal(out4.ok, false);
  assert.equal(out4.error.code, 'port_tool_unknown');
  assert.equal(reqs4.length, 0);
});
