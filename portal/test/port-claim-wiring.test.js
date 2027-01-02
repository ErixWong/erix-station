// 单测：切片 8 端口 claim 的 **HTTP/runner 接线面**（application-shelf §10.1/§11）。
//
// 与 port-claims.test.js 的分工：那一份钉状态机内核（claimPort/approve/reject/revoke 的事务序、
// 预留唯一、回滚零残留）；本一份钉**接线层**新导出的东西——
//   · 列表可见性（listApplicationPortClaims：owner/admin 可见、第三方 404 不留探测面）；
//   · 管理面列表（listAdminPortClaims：status 过滤 + 页码分页 + 非法 status 400）；
//   · 带越权判据的撤销（revokeClaimChecked：别人的 claim / 跨应用 ⇒ 查无 404；admin 代撤放行）；
//   · admin approve/reject 的落库与审计（走模块，本文件不重复测状态机，只验接线口径）；
//   · S2：claim **不复用**预览块既有 allocation（同 (fde,port) 活行 ⇒ 409 port_claim_allocation_conflict）；
//   · M1 HTTP 面直测（S3，createServer）：owner 建 claim 路由命中 / admin 路由 requireAdmin 拒非 admin /
//     internal 端点未带容器令牌 401；
//   · B1 worker 接线：port.* 三工具在 worker 的工具面/路由/IPC 回包上真实存在（source 级断言）；
//   · runner 工具 createPortTools（port-tools.js）：参数校验 / 失败内化 / 未知工具；
//   · agentd 代发 portToolsCallResponse：工具名→端点映射 + 鉴权失败（unauthorized）内化 + lease_lost 置 dropped。
// 假 pool 与 port-claims.test.js 同族语义（BEGIN 快照 / ROLLBACK 撤销 / 部分唯一索引 23505 /
// 0081 CHECK），另加接线函数用到的几条 SELECT 的建模。零真库零真盘。
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  claimPort, approveClaim, rejectClaim, revokeClaim,
  listApplicationPortClaims, listAdminPortClaims, getPortClaimById, revokeClaimChecked,
  PortClaimError, PORT_CLAIM_ACTIVE_AUTO_LIMIT,
} from '../src/port-claims.js';
import { createPortTools, PORT_TOOL_NAMES, PORT_TOOL_SCHEMAS, PORT_CLAIM_PORT_POOL } from '../../runner/lib/port-tools.js';
import { PREVIEW_PORT_POOL_START, PREVIEW_PORT_POOL_END } from '../src/previewpool.js';
import { portToolsCallResponse } from '../../runner/agentd.js';
import { MSG } from '../../runner/lib/ipc.js';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import { hashToken } from '../src/auth.js';
import { FakePool } from './fake-pool.js';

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
      // active claims 路由派生（JOIN users + LEFT JOIN port_allocations，只取 active）——B2（PR #1408 评审）
      // 删掉 M3 那三个死函数后，本 fake 里对应的那条分支**已跟着删**（不是「保留作历史形状」，
      // N-1：旧注释与代码相反）；现在命中本位置的只有上面三条列表取数，下面直接进状态机内核。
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
  // S4（PR #1408）：批准审计 details 必须带批准时新建的 allocation_id（事后审计能直接指到权威行）。
  assert.equal(store.audit[0].details.allocation_id, approved.port_allocation_id, '审计 details.allocation_id = 新建 allocation');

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

// ── ④（B2）路由派生已由 port_allocation outbox 承担（routes.js:636-643 现查活行）；M3 死代码已删，
//    此处留一条防回潮断言：port-claims.js 不得再导出 routesFromActiveClaims 一族。────
test('④ B2 防回潮：M3 路由再生成三函数已从 port-claims.js 删除（路由恒由 outbox/现查活行派生）', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '../src/port-claims.js'), 'utf8');
  for (const name of ['routesFromActiveClaims', 'listActiveClaimRoutes', 'regenerateRoutesFromActiveClaims']) {
    assert.doesNotMatch(src, new RegExp(`export (async )?function ${name}`), `${name} 不得回来（零生产调用 ⇒ 死代码）`);
  }
  assert.match(src, /enqueueAllocationDerivation/, '路由派生的真入口仍在（同事务入队 outbox）');
});

// ── ④b S2（PR #1408）：claim 与预览块同号池同唯一索引 ⇒ **不复用**既有活 allocation 行 ────
test('④b S2：(fde, port) 已有活 allocation（如预览块行）⇒ claim/approve 拒绝复用 ⇒ 409 port_claim_allocation_conflict', async () => {
  // claimPort 自动 active 腿：预览块活行占位 ⇒ 409，零 claim/零 allocation 写入。
  const store = makeStore({
    apps: [appA],
    allocations: [{ id: 'alloc-preview', fde_id: FDE, port: 22030, state: 'allocated', role: 'preview', hostname: 'p.fde.erix.vip', url: 'https://p.fde.erix.vip' }],
  });
  const { pool } = makeClient(store);
  await expectCode(claimPort(pool, {
    fdeId: FDE, applicationId: APP_A, port: 22030, launchCommand: 'npm run dev',
    requestedBy: FDE, baseDomain: BASE, publicBaseUrl: PUBLIC_BASE, fdeName: FDE_NAME, log: QUIET,
  }), 'port_claim_allocation_conflict', 409);
  assert.equal(store.claims.length, 0, '冲突 ⇒ 整笔回滚，零 claim 行');
  assert.equal(store.allocations[0].id, 'alloc-preview', '预览块行原样不动（不被 claim 抓走）');

  // approveClaim 腿：pending claim 批准时撞上预览块活行 ⇒ 同样 409，claim 不得被置 active。
  const store2 = makeStore({
    apps: [appA],
    claims: [{ id: 'apc-p3', fde_id: FDE, application_id: APP_A, port: 22031, status: 'pending', launch_command: 'x' }],
    allocations: [{ id: 'alloc-preview2', fde_id: FDE, port: 22031, state: 'allocated', role: 'preview' }],
  });
  const { pool: pool2 } = makeClient(store2);
  await expectCode(
    approveClaim(pool2, { claimId: 'apc-p3', decidedBy: ADMIN, baseDomain: BASE, publicBaseUrl: PUBLIC_BASE, log: QUIET }),
    'port_claim_allocation_conflict', 409,
  );
  assert.equal(store2.claims[0].status, 'pending', '批准失败 ⇒ claim 留在 pending，零半途状态');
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

// ── ⑥ B1（PR #1408）：worker 接线——三个端口工具对 agent **可见且可执行** ──────────────────────
// 判据分两层：① 功能面（模块导出自洽：schema 名 ⇔ 路由名）；② worker 接线面（source 级断言，
// 照 `runner/test/abort-signal.test.js` / `agents-md.test.js` 既有写法——worker 装配在 startRun
// 闭包里跑不了脱离 IPC 的实例，用源码锚点钉五处接线，评审 B1 的「零命中」判据就此反着钉回去）。
test('⑥ B1：worker.js 五处接线（import / 装配 / directTools / executeTool 路由 / 回包 case）', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '../../runner/worker.js'), 'utf8');
  assert.match(src, /import \{ createPortTools, PORT_TOOL_NAMES \} from '\.\/lib\/port-tools\.js'/,
    '① import');
  assert.match(src, /createPortTools\(\{/, '② 装配');
  assert.match(src, /ipcRequest\(MSG\.PORT_TOOLS_CALL, \{ run_id: runId, tool, args \}\)/,
    '② 装配走 PORT_TOOLS_CALL 代发');
  assert.match(src, /\.\.\.\(portTools \? portTools\.schemas : \[\]\)/, '③ schemas 并入 directTools');
  assert.match(src, /portTools !== null && PORT_TOOL_NAMES\.includes\(options\.name\)/, '④ executeTool 路由分支');
  assert.match(src, /case MSG\.PORT_TOOLS_CALL_RESPONSE: \{/, '⑥ 回包 case（整条消息 resolve）');
  // S-4（PR #1408 复审）：**负向**接线——审查 run / 子 run 一律不给端口工具（`portTools === null`）。
  // 不钉住这一行，「③ schemas 并入」与「④ 路由分支」两处守卫就只是防御性代码，谁都可以把它改成
  // 「无条件 createPortTools」而单测不会红 ⇒ 审查 run 会多拿三个能真的改库的工具（§10.1 的写面）。
  assert.match(src, /const portTools = \(reviewOnly \|\| isSubagent\) \? null : createPortTools\(\{/,
    'S-4：审查/子 run 的 portTools 必须是 null（否则 schemas/路由两处守卫同时变成摆设）');
  // 功能面：工具的 schema 名与执行路由名同源（一个名字对不上 = 模型看得见但调不动，或反之）。
  assert.deepEqual(PORT_TOOL_SCHEMAS.map((s) => s.name), [...PORT_TOOL_NAMES]);
});

// ── ⑧ S-3（PR #1408 复审）：runner 侧硬编码的号池边界与 portal 的真值不漂 ────────────────────
// `runner/lib/port-tools.js` **不能** import portal 的 `previewpool.js`（runner 与 portal 是两个部署物，
// runner 容器里没有 portal 源码），所以 `PORT_CLAIM_PORT_POOL` 是抄的一份。抄的东西就会漂 ⇒
// 这里同时钉两层：值（导出的常量）与形（源码里的字面量，否则有人把描述文案里的范围改了而常量没改）。
test('⑧ S-3：port-tools 的号池边界必须与 portal previewpool 同值（两份真值的跨文件闸）', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, '../../runner/lib/port-tools.js'), 'utf8');
  // 值：导出的常量对得上 portal 的唯一真值。
  assert.deepEqual(
    { min: PORT_CLAIM_PORT_POOL.min, max: PORT_CLAIM_PORT_POOL.max },
    { min: PREVIEW_PORT_POOL_START, max: PREVIEW_PORT_POOL_END },
    'runner 侧硬编码的号池边界与 portal/src/previewpool.js 不同值 ⇒ 本地预校验会把合法号挡在 worker 侧',
  );
  // 形：源码里确实是写死的字面量（而不是不当心变成了 undefined / 另一个数字）。
  const m = /PORT_CLAIM_PORT_POOL = Object\.freeze\(\{ min: (\d+), max: (\d+) \}\)/.exec(src);
  assert.ok(m, 'port-tools.js 里找不到 `PORT_CLAIM_PORT_POOL = Object.freeze({ min: …, max: … })`（形状改了？）');
  assert.equal(Number(m[1]), PREVIEW_PORT_POOL_START, '硬编码的 min 漂了');
  assert.equal(Number(m[2]), PREVIEW_PORT_POOL_END, '硬编码的 max 漂了');
  // 兼带：模型看到的工具描述里那个号池范围也得是真值（它直接决定模型递什么数过来）。
  const described = PORT_TOOL_SCHEMAS.map((s) => s.description).join('\n');
  assert.ok(described.includes(`${PREVIEW_PORT_POOL_START}-${PREVIEW_PORT_POOL_END}`),
    'port.claim 的工具描述里的号池范围不再是 previewpool 的真值 ⇒ 模型会按旧范围递端口');
});

// ── ⑦ S3（PR #1408）：M1 的 HTTP 面直测（createServer，照 admin-*.test.js 写法）───────────────
const HTTP_USERS = {
  admin: {
    id: 'e0000000-0000-4000-8000-0000000000b1', login: 'root', display_name: 'Root',
    role: 'admin', fde_name: null, auth_source: 'local', status: 'active', file_upload_enabled: false,
  },
  fde: {
    id: 'e0000000-0000-4000-8000-0000000000b2', login: 'alice', display_name: 'Alice',
    role: 'fde', fde_name: 'alice', auth_source: 'local', status: 'active', file_upload_enabled: true,
  },
};

/** FakePool（认证/会话）+ 端口 claim 那条事务的 SQL 建模（认领在子类，其余落基类兜底）。 */
class PortClaimHttpPool extends FakePool {
  constructor(opts = {}) {
    super(opts);
    this.apps = opts.apps ?? [];
    this.pcClaims = [];
    this.pcAllocs = [];
    this.pcAudit = [];
    this.pcOutbox = [];
  }

  async query(sql, params = []) {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (s.includes('FROM applications WHERE id = $1')) {
      const row = this.apps.find((a) => a.id === params[0]) ?? null;
      return { rows: row ? [row] : [] };
    }
    if (s.startsWith('SELECT pg_advisory_xact_lock')) return { rows: [] };
    if (s.includes('FROM application_port_claims WHERE fde_id = $1 AND port = $2')) {
      return { rows: this.pcClaims.filter((c) => c.fde_id === params[0] && c.port === params[1] && (c.status === 'active' || c.status === 'pending')) };
    }
    if (s.includes('AS active_count')) {
      return { rows: [{ active_count: this.pcClaims.filter((c) => c.fde_id === params[0] && c.status === 'active').length }] };
    }
    if (s.startsWith('INSERT INTO application_port_claims')) {
      const [id, fdeId, applicationId, allocationId, port, launchCommand, status, requestedBy] = params;
      const row = {
        id, fde_id: fdeId, application_id: applicationId, port_allocation_id: allocationId,
        port, launch_command: launchCommand, status, requested_by: requestedBy,
      };
      this.pcClaims.push(row);
      return { rows: [row] };
    }
    if (s.startsWith('INSERT INTO port_allocations')) {
      const [fdeId, port, hostname, url] = params;
      const row = { id: `alloc-http-${this.pcAllocs.length + 1}`, fde_id: fdeId, port, hostname, url, state: 'allocated' };
      this.pcAllocs.push(row);
      return { rows: [{ id: row.id }] };
    }
    if (s.startsWith('UPDATE port_allocations')) return { rows: [], rowCount: 0 };
    if (s.includes('INSERT INTO route_revisions') || s.includes('INSERT INTO materialize_revisions')) return { rows: [{ revision: 1 }] };
    if (s.includes('INSERT INTO route_outbox')) { this.pcOutbox.push(params[0]); return { rows: [] }; }
    if (s.includes('INSERT INTO materialize_outbox')) { this.pcOutbox.push('materialize'); return { rows: [] }; }
    if (s.startsWith('INSERT INTO audit_log')) {
      this.pcAudit.push({ actor_id: params[0], action: params[1], target: params[2], details: JSON.parse(params[3]) });
      return { rows: [] };
    }
    return super.query(sql, params);
  }
}

const httpTmpDirs = [];
afterEach(() => {
  while (httpTmpDirs.length > 0) fs.rmSync(httpTmpDirs.pop(), { recursive: true, maxRetries: 3 });
});

async function startClaimStack({ apps = [] } = {}) {
  const userspace = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-claim-http-'));
  httpTmpDirs.push(userspace);
  const users = Object.values(HTTP_USERS);
  const pool = new PortClaimHttpPool({ users, apps });
  const tokens = new Map();
  for (const u of users) {
    const token = `${u.login}-tok`;
    tokens.set(u.login, token);
    pool.sessions.push({
      id: `s-${u.login}`, user_id: u.id, token_hash: hashToken(token),
      created_at: new Date(), expires_at: new Date(Date.now() + 3_600_000),
      last_seen_at: new Date(), revoked_at: null,
    });
  }
  const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-static-'));
  httpTmpDirs.push(staticDir);
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 86400, sessionTtlSecondsSource: 'env', sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'T', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 5, windowMs: 60_000, blockMs: 60_000, maxEntries: 100 },
    totpRateLimit: { maxFailures: 5, windowMs: 60_000, blockMs: 60_000, perTokenMaxFailures: 5, maxEntries: 100 },
    kdfConcurrency: 2, kdfQueueLimit: 10, kdfQueueTimeoutMs: 30_000,
    maxLoginLength: 128, maxPasswordLength: 256,
    staticDir, userSpaceRoot: userspace,
    fdeUid: process.getuid?.() ?? 1000, fdeGid: process.getgid?.() ?? 1000,
    fileUploadMaxBytes: 32 * 1024 * 1024, fileUploadMaxBytesSource: 'env',
    baseDomain: 'fde.erix.vip', portalPublicBaseUrl: 'http://station.fde.erix.vip:8090',
  };
  const server = createServer({
    pool, config,
    llmGateway: { async listCredentials() { return { credentials: [] }; }, async listModels() { return { data: [] }; } },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    pool,
    base: `http://127.0.0.1:${server.address().port}`,
    cookieFor: (login) => `fde_session_dev=${tokens.get(login)}`,
    close: () => new Promise((r) => server.close(r)),
  };
}

test('⑦a S3：owner POST /api/applications/:id/port-claims 路由命中 ⇒ 201 + 同事务落 allocation/审计', async () => {
  const s = await startClaimStack({
    apps: [{ id: 'app-http', owner_user_id: HTTP_USERS.fde.id, status: 'active' }],
  });
  try {
    const res = await fetch(`${s.base}/api/applications/app-http/port-claims`, {
      method: 'POST',
      headers: { cookie: s.cookieFor('alice'), 'content-type': 'application/json' },
      body: JSON.stringify({ port: 22042, launch_command: 'npm run dev' }),
    });
    assert.equal(res.status, 201, `201 期望（实得 ${res.status}：${await res.clone().text()}）`);
    const body = await res.json();
    assert.equal(body.status, 'active');
    assert.equal(body.port, 22042);
    assert.equal(s.pool.pcClaims.length, 1);
    assert.equal(s.pool.pcAllocs.length, 1, 'active 同事务落 allocation');
    assert.deepEqual(s.pool.pcAudit.map((a) => a.action), ['user.port_claim_created']);
  } finally { await s.close(); }
});

test('⑦b S3：/api/admin/port-claims 继承 requireAdmin ⇒ 非 admin 403 forbidden（零触达 claim 表）', async () => {
  const s = await startClaimStack();
  try {
    const asFde = await fetch(`${s.base}/api/admin/port-claims`, { headers: { cookie: s.cookieFor('alice') } });
    assert.equal(asFde.status, 403);
    assert.equal((await asFde.json()).error.code, 'forbidden');
    assert.equal(s.pool.pcClaims.length, 0);
    const asAdmin = await fetch(`${s.base}/api/admin/port-claims`, { headers: { cookie: s.cookieFor('root') } });
    assert.equal(asAdmin.status, 200, 'admin 同路由放行（空队列 + 分页形状）');
  } finally { await s.close(); }
});

test('⑦c S3：internal 端口端点未带容器令牌 ⇒ 401（鉴权在 authenticateContainer，不落业务 SQL）', async () => {
  const s = await startClaimStack();
  try {
    for (const [method, path] of [['GET', '/api/internal/port-claims'], ['POST', '/api/internal/port-claims/revoke']]) {
      const res = await fetch(`${s.base}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: method === 'POST' ? JSON.stringify({ claim_id: 'apc-x' }) : undefined,
      });
      assert.equal(res.status, 401, `${method} ${path} 无 bearer 应 401（实得 ${res.status}）`);
      assert.equal((await res.json()).error.code, 'token_invalid');
    }
  } finally { await s.close(); }
});
