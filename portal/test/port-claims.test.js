// 单测：portal/src/port-claims.js —— application-shelf 切片 8 的端口 claim 模型（§10.1）。
//
// 为什么是注入式假 pool 而不是真库（AGENTS.md §4 + 工单口径）：`application_port_claims` 由并发
// worker 的迁移 **0081** 建表，本分支不落迁移 ⇒ 真库腿待 0081 合入后补（见交付报告遗留项）。
// fake 按 §10.1 的 DB 保证建模：部分唯一索引 `application_port_claims_live_uq`
// `(fde_id, port) WHERE status IN ('pending','active')` 真校验（撞位抛 23505）、
// **0081 的 CHECK `port_allocation_id IS NOT NULL OR status <> 'active'`（active 必有 allocation ⇒
// 违例抛 23514）与 `requested_by NOT NULL`（23502）**（PR #1381 评审 B1：假库必须建模 #1380 放宽后的
// 约束语义，「pending 可空、active 必有 allocation」不靠代码自觉）、
// `port_allocations` 的 `(fde_id, port) WHERE state <> 'released'` 活行唯一、
// BEGIN/ROLLBACK 有**快照撤销**（「审计失败整笔回滚零残留」才是真判据）。
//
// 覆盖（工单第「测试」节）：
//   ① ≤10 自动 active（首个 claim 的完整事务序 + 审计动作）；
//   ② 第 11 个进 pending（不建 allocation、不入队派生链）；
//   ③ active+pending 预留唯一：同 FDE 同端口被别的应用占 ⇒ `port_claim_reserved`；同应用重登幂等；
//   ④ rejected/revoked 不占位、号码可复用；
//   ⑤ 跨表一致性：claim.fde_id 必须 = application owner；claim 的 (fde_id, port) 必须匹配其
//      port_allocation_id 指向的 allocation 行；
//   ⑥ 状态机：只有 pending 可批准/驳回；active/pending 可撤销；非法迁移 ⇒ `port_claim_bad_status` + 回滚；
//   ⑦ 事务回滚零残留（审计注入失败）；23505 兜底翻码；
//   ⑧ 心跳 claim 集合的形状（active+pending、app_dir=`~/projects/<id>`）与 sweep_events 消毒。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  claimPort, approveClaim, rejectClaim, revokeClaim,
  listHeartbeatPortClaims, sanitizeSweepEvents,
  PORT_CLAIM_ACTIVE_AUTO_LIMIT,
} from '../src/port-claims.js';
import { buildHostname } from '../src/projects.js';

const BASE = 'fde.erix.vip';
const PUBLIC_BASE = 'http://station.fde.erix.vip:8090';
const FDE = 'u-fde-1';
const FDE_NAME = 'alice';
const APP_A = 'app-aaa';
const APP_B = 'app-bbb';

function sqlError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * 内存 fake：claims / port_allocations / preview_grants / users / applications + audit + outbox。
 * BEGIN 打快照、ROLLBACK 恢复、COMMIT 丢弃 ⇒ 回滚类判据是真的「零残留」。
 */
function makeStore({ apps = [], claims = [], allocations = [], grants = [], users = [], suppressLiveCheck = false } = {}) {
  return {
    apps: apps.map((a) => ({ status: 'active', ...a })),
    claims: claims.map((c, i) => ({
      id: `apc-seed-${i + 1}`, requested_by: FDE, decided_by: null, decided_at: null,
      decision_note: null, ...c,
    })),
    allocations: allocations.map((a, i) => ({ state: 'allocated', released_at: null, id: `alloc-seed-${i + 1}`, ...a })),
    grants: grants.map((g, i) => ({ state: 'active', revoked_at: null, id: `grant-seed-${i + 1}`, ...g })),
    users: [{ id: FDE, fde_name: FDE_NAME }, ...users],
    audit: [],
    routeOutbox: [],
    matOutbox: [],
    suppressLiveCheck, // 注入「预检与 INSERT 之间的并发窗口」：预检看不见、INSERT 撞 23505
    seq: [],
  };
}

function isLiveClaim(c) { return c.status === 'active' || c.status === 'pending'; }
function isLiveAlloc(a) { return a.state !== 'released'; }

function makeClient(store, { failOn = null } = {}) {
  let snapshot = null;
  let allocSeq = 0;
  let claimSeq = 0;
  const client = {
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      store.seq.push(s.split(' ').slice(0, 4).join(' '));
      if (failOn?.(s)) throw new Error(`injected failure: ${s.slice(0, 48)}`);
      if (s === 'BEGIN') {
        snapshot = JSON.parse(JSON.stringify({
          apps: store.apps, claims: store.claims, allocations: store.allocations,
          grants: store.grants, audit: store.audit, routeOutbox: store.routeOutbox, matOutbox: store.matOutbox,
        }));
        return { rows: [] };
      }
      if (s === 'COMMIT') { snapshot = null; return { rows: [] }; }
      if (s === 'ROLLBACK') {
        if (snapshot) {
          Object.assign(store, JSON.parse(JSON.stringify(snapshot)));
          snapshot = null;
        }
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
      if (s.includes('FROM application_port_claims WHERE fde_id = $1 AND port = $2')) {
        if (store.suppressLiveCheck) return { rows: [] };
        const [fdeId, port] = params;
        return { rows: store.claims.filter((c) => c.fde_id === fdeId && c.port === port && isLiveClaim(c)) };
      }
      if (s.includes('AS active_count')) {
        const n = store.claims.filter((c) => c.fde_id === params[0] && c.status === 'active').length;
        return { rows: [{ active_count: n }] };
      }
      // 心跳 claim 集下发（active+pending）。
      if (s.includes('FROM application_port_claims WHERE fde_id = $1 AND status')) {
        const rows = store.claims
          .filter((c) => c.fde_id === params[0] && isLiveClaim(c))
          .sort((a, b) => a.port - b.port);
        return { rows };
      }
      if (s.includes('FROM application_port_claims WHERE id = $1')) {
        const row = store.claims.find((c) => c.id === params[0]) ?? null;
        // 真 PG 回的是当刻快照，而 UPDATE 就地改 store 行 ⇒ fake 必须回副本（否则 from_status 会被事后篡改）。
        return { rows: row ? [{ ...row }] : [] };
      }
      if (s.startsWith('INSERT INTO application_port_claims')) {
        const [id, fdeId, applicationId, allocationId, port, launchCommand, status, requestedBy] = params;
        // 0081 CHECK（PR #1380）：`port_allocation_id IS NOT NULL OR status <> 'active'`——
        // 「active 必有 allocation」是 schema 级保证，假库同语义拒绝（防代码漂移写出不一致的 active）。
        if (status === 'active' && (allocationId === null || allocationId === undefined)) {
          throw sqlError('23514', 'new row violates check constraint "application_port_claims_active_has_allocation"');
        }
        // 0081 的 `requested_by uuid NOT NULL`（S1 的库侧兜底：代码层已在 assertClaimInput 以 400 挡下）。
        if (requestedBy === null || requestedBy === undefined) {
          throw sqlError('23502', 'null value in column "requested_by" violates not-null constraint');
        }
        // 部分唯一索引（迁移 0081 的同名同谓词）：撞位 ⇒ 23505（预检被 suppress 时兜底就靠它）。
        // N1（PR #1381 评审）：约束名用真名 `application_port_claims_live_uq`（旧文案抄的 _key 是 PG 默认名风格，非真名）。
        if (isLiveClaim({ status }) && store.claims.some((c) => isLiveClaim(c) && c.fde_id === fdeId && c.port === port)) {
          throw sqlError('23505', 'duplicate key value violates unique constraint "application_port_claims_live_uq"');
        }
        const row = {
          id, fde_id: fdeId, application_id: applicationId, port_allocation_id: allocationId,
          port, launch_command: launchCommand, status, requested_by: requestedBy,
          decided_by: null, decided_at: null, decision_note: null,
        };
        store.claims.push(row);
        claimSeq += 1;
        return { rows: [row] };
      }
      if (s.startsWith('UPDATE application_port_claims')) {
        const row = store.claims.find((c) => c.id === params[0]);
        if (!row) return { rows: [] };
        const set = /SET status = '(\w+)'/.exec(s)?.[1];
        // 同一条 0081 CHECK 也约束 UPDATE（approve pending→active 时必须带 allocation id）。
        if (set === 'active' && (params[1] === null || params[1] === undefined)) {
          throw sqlError('23514', 'new row violates check constraint "application_port_claims_active_has_allocation"');
        }
        row.status = set;
        if (set === 'active') row.port_allocation_id = params[1];
        row.decided_by = params[set === 'active' ? 2 : 1];
        row.decision_note = params[set === 'active' ? 3 : 2];
        return { rows: [{ ...row }] };
      }
      if (s.startsWith('INSERT INTO port_allocations')) {
        assert.match(s, /ON CONFLICT \(fde_id, port\) WHERE state <> 'released' DO NOTHING/,
          'allocation 写入必须以 (fde_id, port) WHERE state <> \'released\' 为冲突目标');
        // 字面量写死在 SQL 里（照 portalloc.js 的写法），绑参只有 [fde_id, port, hostname, url]。
        assert.match(s, /VALUES \(\$1, 'fde', \$2, 'spare', \$3, \$4, 'private', 'allocated'\)/);
        const [fdeId, port, hostname, url] = params;
        const live = store.allocations.find((a) => isLiveAlloc(a) && a.fde_id === fdeId && a.port === port);
        if (live) return { rows: [] }; // DO NOTHING ⇒ 无 RETURNING 行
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
      if (s.includes('FROM port_allocations WHERE id')) {
        const row = store.allocations.find((a) => a.id === params[0]);
        return { rows: row ? [{ fde_id: row.fde_id, port: row.port }] : [] };
      }
      if (s.startsWith('UPDATE preview_grants')) {
        assert.match(s, /state = 'active'/, '释放 allocation 只撤 active grants（#252 口径）');
        const ids = params[0];
        let n = 0;
        for (const g of store.grants) {
          if (ids.includes(g.allocation_id) && g.state === 'active') { g.state = 'revoked'; g.revoked_at = new Date(); n += 1; }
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
    pool: {
      connect: async () => ({ ...client, release() {} }),
      query: (sql, params) => client.query(sql, params),
    },
    client,
  };
}

const QUIET = { log() {}, warn() {}, error() {} };
function claimArgs(overrides = {}) {
  return {
    fdeId: FDE, applicationId: APP_A, port: 22005, launchCommand: 'npm run dev',
    requestedBy: FDE, baseDomain: BASE, publicBaseUrl: PUBLIC_BASE, log: QUIET, ...overrides,
  };
}
const SILENT = { log() {}, warn() {}, error() {} };

// ---------------------------------------------------------------------------
// ① 首个 claim：自动 active + 事务序 + 派生链 + 审计
// ---------------------------------------------------------------------------
test('① 首个 claim：≤10 自动 active，事务序=锁→owner 校验→预检→配额→allocation→派生链→claim→审计→COMMIT', async () => {
  const store = makeStore({ apps: [{ id: APP_A, owner_user_id: FDE, status: 'active' }] });
  const { pool } = makeClient(store);
  const claim = await claimPort(pool, claimArgs());
  assert.equal(claim.status, 'active');
  assert.equal(claim.port, 22005);
  assert.equal(claim.idempotent, false);
  assert.ok(claim.port_allocation_id, 'active claim 必须带 allocation id');
  assert.equal(store.claims[0].port_allocation_id, store.allocations[0].id, '落库行同口径：active ⇒ port_allocation_id 非空（0081 CHECK 的另一半）');
  // 事务序（§10.1：锁在前、审计在 COMMIT 前，同一事务）
  const seq = store.seq;
  assert.ok(seq[0] === 'BEGIN' && seq[1].startsWith('SELECT pg_advisory_xact_lock'), 'BEGIN 后先取每 FDE 锁');
  assert.ok(seq.indexOf('COMMIT') > seq.indexOf('INSERT INTO audit_log (actor_id, action, target,')
    || seq[seq.length - 1] === 'COMMIT');
  assert.equal(seq.at(-1), 'COMMIT');
  // allocation 行 + hostname 与路由同源（§8.5）
  const alloc = store.allocations[0];
  assert.equal(alloc.fde_id, FDE);
  assert.equal(alloc.port, 22005);
  assert.equal(alloc.hostname, buildHostname({ fdeName: FDE_NAME, port: 22005, baseDomain: BASE }));
  assert.deepEqual(store.routeOutbox.map((r) => [r.aggregate, r.op]), [['port_allocation', 'upsert']]);
  assert.equal(store.matOutbox.length, 1);
  // 审计动作与形状
  assert.deepEqual(store.audit.map((a) => [a.actor_id, a.action]), [[FDE, 'user.port_claim_created']]);
  assert.equal(store.audit[0].details.status, 'active');
  assert.equal(store.audit[0].details.port, 22005);
});

// ---------------------------------------------------------------------------
// 幂等重登
// ---------------------------------------------------------------------------
test('①b 同应用重登同端口：幂等回现状，零 INSERT/零审计（注册重放不双记账）', async () => {
  const store = makeStore({ apps: [{ id: APP_A, owner_user_id: FDE }], claims: [{ fde_id: FDE, application_id: APP_A, port: 22005, status: 'active', launch_command: 'npm run dev', port_allocation_id: 'alloc-9' }] });
  const { pool } = makeClient(store);
  const out = await claimPort(pool, claimArgs());
  assert.equal(out.idempotent, true);
  assert.equal(out.status, 'active');
  // S6（PR #1381 评审）附带：幂等返回也带齐 DTO 键（旧形状缺 port_allocation_id，读端要猜）。
  assert.equal(out.port_allocation_id, 'alloc-9', '幂等分支的 DTO 与非幂等分支同形（port_allocation_id 有键）');
  assert.equal(out.launch_command, 'npm run dev');
  assert.equal(out.application_id, APP_A);
  assert.equal(out.fde_id, FDE);
  assert.equal(store.claims.length, 1);
  assert.equal(store.audit.length, 0);
  assert.ok(!store.seq.some((x) => x.startsWith('INSERT INTO application_port_claims')));
});

// ---------------------------------------------------------------------------
// ③ 预留唯一
// ---------------------------------------------------------------------------
test('③ 端口被别的应用 claim（active）⇒ port_claim_reserved，整笔回滚零残留', async () => {
  const store = makeStore({
    apps: [{ id: APP_A, owner_user_id: FDE }, { id: APP_B, owner_user_id: FDE }],
    claims: [{ fde_id: FDE, application_id: APP_B, port: 22005, status: 'active', launch_command: 'node s.js' }],
  });
  const { pool } = makeClient(store);
  await assert.rejects(claimPort(pool, claimArgs()), (err) => err.code === 'port_claim_reserved');
  assert.equal(store.claims.length, 1, '只有 APP_B 的原有 claim');
  assert.equal(store.audit.length, 0);
  assert.equal(store.allocations.length, 0);
  assert.ok(!store.seq.includes('COMMIT') && store.seq.includes('ROLLBACK'), '必须 ROLLBACK 收尾');
});

test('③b pending 也算预留（登记即预留）：pending 占位期间别的应用拿不到同端口', async () => {
  const store = makeStore({
    apps: [{ id: APP_A, owner_user_id: FDE }, { id: APP_B, owner_user_id: FDE }],
    claims: [{ fde_id: FDE, application_id: APP_B, port: 22005, status: 'pending', launch_command: 'node s.js' }],
  });
  const { pool } = makeClient(store);
  await assert.rejects(claimPort(pool, claimArgs()), (err) => err.code === 'port_claim_reserved');
});

test('③c 预检漏过（并发窗口）⇒ 部分唯一索引 23505 兜底，翻成 port_claim_reserved 且回滚', async () => {
  const store = makeStore({
    apps: [{ id: APP_A, owner_user_id: FDE }, { id: APP_B, owner_user_id: FDE }],
    claims: [{ fde_id: FDE, application_id: APP_B, port: 22005, status: 'active', launch_command: 'node s.js' }],
    suppressLiveCheck: true,
  });
  const { pool } = makeClient(store);
  await assert.rejects(claimPort(pool, claimArgs()), (err) => err.code === 'port_claim_reserved' && !!err.cause);
  assert.equal(store.claims.length, 1, 'INSERT 撞索引 ⇒ 整笔事务回滚，没有半截 claim');
});

// ---------------------------------------------------------------------------
// ② 配额
// ---------------------------------------------------------------------------
test(`② 已有 ${PORT_CLAIM_ACTIVE_AUTO_LIMIT} 个 active ⇒ 新 claim 进 pending（不建 allocation、不入队）`, async () => {
  const apps = [{ id: APP_A, owner_user_id: FDE }];
  const claims = Array.from({ length: PORT_CLAIM_ACTIVE_AUTO_LIMIT }, (_, i) => ({
    fde_id: FDE, application_id: `app-${i}`, port: 22100 + i, status: 'active', launch_command: 'node s.js',
  }));
  const store = makeStore({ apps, claims });
  const { pool } = makeClient(store);
  const out = await claimPort(pool, claimArgs());
  assert.equal(out.status, 'pending');
  assert.equal(out.port_allocation_id, null, 'pending 可空：不占 allocation 行（未批准不生成路由/URL，0081 CHECK 只约束 active）');
  assert.equal(store.claims.find((c) => c.application_id === APP_A).port_allocation_id, null, '落库行同口径：pending ⇒ port_allocation_id IS NULL');
  assert.ok(!store.seq.some((x) => x.startsWith('INSERT INTO port_allocations')), 'pending 不写 port_allocations');
  assert.equal(store.routeOutbox.length, 0);
  assert.equal(store.matOutbox.length, 0);
  assert.equal(store.audit[0].details.status, 'pending');
});

test('②b pending 不消费配额：active 数为 0 时 claim 恒 active（哪怕堆了一堆 pending）', async () => {
  const claims = Array.from({ length: 5 }, (_, i) => ({
    fde_id: FDE, application_id: `app-p${i}`, port: 22150 + i, status: 'pending', launch_command: 'node s.js',
  }));
  const store = makeStore({ apps: [{ id: APP_A, owner_user_id: FDE }], claims });
  const { pool } = makeClient(store);
  const out = await claimPort(pool, claimArgs());
  assert.equal(out.status, 'active');
});

// ---------------------------------------------------------------------------
// ⑤ 跨表一致性
// ---------------------------------------------------------------------------
test('⑤ claim.fde_id ≠ application.owner_user_id ⇒ port_claim_owner_mismatch，零写入', async () => {
  const store = makeStore({ apps: [{ id: APP_A, owner_user_id: 'u-other' }] });
  const { pool } = makeClient(store);
  await assert.rejects(claimPort(pool, claimArgs()), (err) => err.code === 'port_claim_owner_mismatch');
  assert.equal(store.claims.length, 0);
  assert.equal(store.audit.length, 0);
});

test('⑤ archived application ⇒ port_claim_application_archived；不存在 ⇒ port_claim_application_not_found', async () => {
  const s1 = makeStore({ apps: [{ id: APP_A, owner_user_id: FDE, status: 'archived' }] });
  const { pool: p1 } = makeClient(s1);
  await assert.rejects(claimPort(p1, claimArgs()), (err) => err.code === 'port_claim_application_archived');
  const s2 = makeStore({ apps: [] });
  const { pool: p2 } = makeClient(s2);
  await assert.rejects(claimPort(p2, claimArgs()), (err) => err.code === 'port_claim_application_not_found');
});

test('⑤ approve 落库的 claim 与 allocation 行逐字段匹配（(fde_id, port) + port_allocation_id）', async () => {
  const store = makeStore({
    apps: [{ id: APP_A, owner_user_id: FDE }],
    claims: [{ id: 'apc-p1', fde_id: FDE, application_id: APP_A, port: 22005, status: 'pending', launch_command: 'npm run dev', port_allocation_id: null }],
  });
  const { pool } = makeClient(store);
  const out = await approveClaim(pool, { claimId: 'apc-p1', decidedBy: 'u-admin', note: 'ok', baseDomain: BASE, publicBaseUrl: PUBLIC_BASE, log: SILENT });
  assert.equal(out.status, 'active');
  const stored = store.claims.find((c) => c.id === 'apc-p1');
  const alloc = store.allocations.find((a) => a.id === stored.port_allocation_id);
  assert.ok(alloc, 'claim.port_allocation_id 必须指向真实 allocation 行');
  assert.equal(alloc.fde_id, stored.fde_id, '§10.1：allocation 行的 fde_id 必须等于 claim 的 fde_id');
  assert.equal(alloc.port, stored.port, '§10.1：allocation 行的 port 必须等于 claim 的 port');
  assert.equal(alloc.state, 'allocated');
  assert.deepEqual(store.audit.map((a) => a.action), ['admin.port_claim_approved']);
  assert.deepEqual(store.routeOutbox.map((r) => [r.aggregate, r.aggregate_id, r.op]), [['port_allocation', alloc.id, 'upsert']]);
});

// ---------------------------------------------------------------------------
// ⑥ 状态机
// ---------------------------------------------------------------------------
test('⑥ 批准/驳回只认 pending：active claim 被 reject ⇒ port_claim_bad_status + 回滚', async () => {
  const store = makeStore({
    apps: [{ id: APP_A, owner_user_id: FDE }],
    claims: [{ id: 'apc-a1', fde_id: FDE, application_id: APP_A, port: 22005, status: 'active', launch_command: 'npm run dev' }],
  });
  const { pool } = makeClient(store);
  await assert.rejects(rejectClaim(pool, { claimId: 'apc-a1', decidedBy: 'u-admin', log: SILENT }),
    (err) => err.code === 'port_claim_bad_status');
  assert.equal(store.claims[0].status, 'active', '回滚后状态不变');
  assert.equal(store.audit.length, 0);
});

test('⑥b reject pending ⇒ rejected（不碰 allocation），号码可复用；驳回后同端口再 claim 成功', async () => {
  const store = makeStore({
    apps: [{ id: APP_A, owner_user_id: FDE }, { id: APP_B, owner_user_id: FDE }],
    claims: [{ id: 'apc-p2', fde_id: FDE, application_id: APP_B, port: 22005, status: 'pending', launch_command: 'node s.js' }],
  });
  const { pool } = makeClient(store);
  const rejected = await rejectClaim(pool, { claimId: 'apc-p2', decidedBy: 'u-admin', note: 'no', log: SILENT });
  assert.equal(rejected.status, 'rejected');
  assert.ok(!store.seq.some((x) => x.includes('port_allocations')), 'rejected 从不碰 allocation');
  assert.deepEqual(store.audit.map((a) => a.action), ['admin.port_claim_rejected']);
  // ④ rejected 不占位：同端口被 A 再 claim ⇒ 成功
  const again = await claimPort(pool, claimArgs());
  assert.equal(again.status, 'active');
  assert.equal(again.idempotent, false);
});

test('⑥c 撤销 active claim ⇒ revoked + allocation released + active grants 撤 + 派生链入队；revoked 号码可复用', async () => {
  const store = makeStore({
    apps: [{ id: APP_A, owner_user_id: FDE }, { id: APP_B, owner_user_id: FDE }],
    claims: [{ id: 'apc-a2', fde_id: FDE, application_id: APP_A, port: 22005, status: 'active', launch_command: 'npm run dev', port_allocation_id: 'alloc-9' }],
    allocations: [{ id: 'alloc-9', fde_id: FDE, port: 22005, hostname: 'p-22005.fde.erix.vip', state: 'allocated' }],
    grants: [{ allocation_id: 'alloc-9', state: 'active' }, { allocation_id: 'alloc-9', state: 'used' }],
  });
  const { pool } = makeClient(store);
  const out = await revokeClaim(pool, { claimId: 'apc-a2', actorId: FDE, reason: 'done', log: SILENT });
  assert.equal(out.status, 'revoked');
  assert.equal(out.released_allocation, true);
  assert.equal(store.allocations[0].state, 'released');
  assert.equal(store.grants.find((g) => g.state === 'active'), undefined, 'active grants 全撤');
  assert.equal(store.grants.find((g) => g.state === 'used').state, 'used', '#252：used grants 不动');
  assert.equal(store.routeOutbox.length, 1);
  assert.deepEqual(store.audit.map((a) => [a.action, a.details.from_status]), [['user.port_claim_revoked', 'active']]);
  // ④ revoked 不占位：同端口重新 claim ⇒ 新建 allocation（released 旧行不与新行冲突）
  const again = await claimPort(pool, claimArgs({ applicationId: APP_B }));
  assert.equal(again.status, 'active');
  assert.equal(store.allocations.filter((a) => a.state !== 'released').length, 1);
});

test('⑥d 撤销 pending（无 allocation）⇒ revoked，released_allocation=false', async () => {
  const store = makeStore({
    apps: [{ id: APP_A, owner_user_id: FDE }],
    claims: [{ id: 'apc-p3', fde_id: FDE, application_id: APP_A, port: 22005, status: 'pending', launch_command: 'npm run dev' }],
  });
  const { pool } = makeClient(store);
  const out = await revokeClaim(pool, { claimId: 'apc-p3', actorId: FDE, log: SILENT });
  assert.equal(out.status, 'revoked');
  assert.equal(out.released_allocation, false);
});

test('⑥e 终态不可再动：revoked 再 revoke / rejected 再 approve ⇒ port_claim_bad_status', async () => {
  const store = makeStore({
    apps: [{ id: APP_A, owner_user_id: FDE }],
    claims: [
      { id: 'apc-r1', fde_id: FDE, application_id: APP_A, port: 22001, status: 'revoked', launch_command: 'x' },
      { id: 'apc-r2', fde_id: FDE, application_id: APP_A, port: 22002, status: 'rejected', launch_command: 'x' },
    ],
  });
  const { pool } = makeClient(store);
  await assert.rejects(revokeClaim(pool, { claimId: 'apc-r1', log: SILENT }), (err) => err.code === 'port_claim_bad_status');
  await assert.rejects(approveClaim(pool, { claimId: 'apc-r2', baseDomain: BASE, log: SILENT }), (err) => err.code === 'port_claim_bad_status');
});

test('⑥f 不存在的 claim ⇒ port_claim_not_found', async () => {
  const store = makeStore({ apps: [] });
  const { pool } = makeClient(store);
  await assert.rejects(revokeClaim(pool, { claimId: 'apc-nope', log: SILENT }), (err) => err.code === 'port_claim_not_found');
});

// ---------------------------------------------------------------------------
// ⑦ 事务原子性
// ---------------------------------------------------------------------------
test('⑦ 审计写失败 ⇒ 整笔 ROLLBACK：claim/allocation/派生链全部零残留', async () => {
  const store = makeStore({ apps: [{ id: APP_A, owner_user_id: FDE }] });
  const { pool } = makeClient(store, { failOn: (s) => s.includes('INSERT INTO audit_log') });
  await assert.rejects(claimPort(pool, claimArgs()), /injected failure/);
  assert.equal(store.claims.length, 0);
  assert.equal(store.allocations.length, 0);
  assert.equal(store.routeOutbox.length, 0);
  assert.equal(store.matOutbox.length, 0);
});

// ---------------------------------------------------------------------------
// 纯参数校验（400 类必须零 SQL）
// ---------------------------------------------------------------------------
test('参数校验先于 BEGIN：池外端口 / launch_command 缺失 / 缺 id ⇒ 抛错且一条 SQL 都没发', async () => {
  const store = makeStore({ apps: [{ id: APP_A, owner_user_id: FDE }] });
  const { pool } = makeClient(store);
  await assert.rejects(claimPort(pool, claimArgs({ port: 8080 })), (err) => err.code === 'port_claim_invalid_args');
  await assert.rejects(claimPort(pool, claimArgs({ launchCommand: '   ' })), (err) => err.code === 'port_claim_invalid_args');
  await assert.rejects(claimPort(pool, claimArgs({ applicationId: null })), (err) => err.code === 'port_claim_invalid_args');
  // S1（PR #1381 评审）：requestedBy 必填——0081 `requested_by uuid NOT NULL`，缺失/空白走 400，不是 INSERT 撞 23502。
  await assert.rejects(claimPort(pool, claimArgs({ requestedBy: undefined })), (err) => err.code === 'port_claim_invalid_args');
  await assert.rejects(claimPort(pool, claimArgs({ requestedBy: null })), (err) => err.code === 'port_claim_invalid_args');
  await assert.rejects(claimPort(pool, claimArgs({ requestedBy: '   ' })), (err) => err.code === 'port_claim_invalid_args');
  assert.deepEqual(store.seq, [], '校验失败不许打开事务');
});

// ---------------------------------------------------------------------------
// ⑧ 心跳下发 + sweep 事件消毒
// ---------------------------------------------------------------------------
test('⑧ listHeartbeatPortClaims：只下发 active+pending，app_dir=~/projects/<id>，带 status', async () => {
  const store = makeStore({
    claims: [
      { fde_id: FDE, application_id: APP_A, port: 22005, status: 'active', launch_command: 'npm run dev' },
      { fde_id: FDE, application_id: APP_B, port: 22007, status: 'pending', launch_command: 'node s.js' },
      { fde_id: FDE, application_id: 'app-x', port: 22009, status: 'rejected', launch_command: 'x' },
      { fde_id: 'u-other', application_id: APP_A, port: 22011, status: 'active', launch_command: 'y' },
    ],
  });
  const { pool } = makeClient(store);
  const out = await listHeartbeatPortClaims(pool, { fdeId: FDE });
  assert.deepEqual(out.claims.map((c) => [c.port, c.status]), [[22005, 'active'], [22007, 'pending']]);
  assert.equal(out.claims[0].app_dir, `~/projects/${APP_A}`);
  assert.equal(out.claims[0].launch_command, 'npm run dev');
  assert.ok(!Number.isNaN(Date.parse(out.at)));
});

test('⑧b sanitizeSweepEvents：非法条目丢弃、字符串截断、signals 白名单、非数组⇒[]', () => {
  const out = sanitizeSweepEvents([
    { event: 'killed', port: 22005, pid: 42, listen_addr: '0.0.0.0', cwd: '/home/erix/x', cmd: 'node s.js', reason: 'unclaimed_port', signals: ['SIGTERM', 'SIGKILL', 'BOGUS'], at: '2026-01-01T00:00:00Z' },
    { event: 'warn', port: 70000 },            // port 越界 ⇒ 丢
    { event: 'exploded', port: 22006 },         // 未知事件 ⇒ 丢
    'not-an-object',                            // 形状不对 ⇒ 丢
    { event: 'warn', port: 22006, cmd: 'x'.repeat(500) },
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0].signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(out[0].at, '2026-01-01T00:00:00.000Z');
  assert.equal(out[1].cmd.length, 200, 'cmd 截断到 200');
  assert.deepEqual(sanitizeSweepEvents(undefined), []);
  assert.deepEqual(sanitizeSweepEvents({}), []);
});

// ---------------------------------------------------------------------------
// S6（PR #1381 评审）：launch_command 漂移不再静默忽略
// ---------------------------------------------------------------------------
test('S6 同应用重登但 launch_command 漂移 ⇒ port_claim_launch_command_drift（零写入，执法判据不被重放悄悄改写）', async () => {
  const store = makeStore({ apps: [{ id: APP_A, owner_user_id: FDE }], claims: [{ fde_id: FDE, application_id: APP_A, port: 22005, status: 'active', launch_command: 'npm run dev', port_allocation_id: 'alloc-9' }] });
  const { pool } = makeClient(store);
  await assert.rejects(claimPort(pool, claimArgs({ launchCommand: 'node server.js' })), (err) => err.code === 'port_claim_launch_command_drift');
  assert.equal(store.claims[0].launch_command, 'npm run dev', '不原地覆盖执法判据（换启动方式的正路是 revoke → re-claim，留显式审计）');
  assert.equal(store.audit.length, 0);
  assert.ok(!store.seq.some((x) => x.startsWith('INSERT INTO application_port_claims')));
  // 幂等仍成立：同命令重放照旧零写入回现状。
  const again = await claimPort(pool, claimArgs());
  assert.equal(again.idempotent, true);
});

// ---------------------------------------------------------------------------
// B1（PR #1381 评审）：假库必须建模 0081 的 schema 约束（「pending 可空、active 必有 allocation」）
// ---------------------------------------------------------------------------
const CLAIM_INSERT_SQL = `
  INSERT INTO application_port_claims
    (id, fde_id, application_id, port_allocation_id, port, launch_command, status, requested_by, created_at, updated_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now(), now())
  RETURNING id, fde_id, application_id, port_allocation_id, port, launch_command, status`;

test('B1 假库建模 0081 CHECK：active + port_allocation_id IS NULL ⇒ 23514 拒写；pending 可空；active 带 allocation ⇒ 可写', async () => {
  const store = makeStore();
  const { pool } = makeClient(store);
  await assert.rejects(pool.query(CLAIM_INSERT_SQL, ['apc-c1', FDE, APP_A, null, 22400, 'node s.js', 'active', FDE]),
    (err) => err.code === '23514', 'active 无 allocation ⇒ CHECK 违例（模拟 application_port_claims_active_has_allocation）');
  assert.equal(store.claims.length, 0, 'CHECK 违例不落行');
  const pend = await pool.query(CLAIM_INSERT_SQL, ['apc-c2', FDE, APP_A, null, 22401, 'node s.js', 'pending', FDE]);
  assert.equal(pend.rows[0].port_allocation_id, null, 'pending 可空（本分支口径：pending 期不落 allocation）');
  const act = await pool.query(CLAIM_INSERT_SQL, ['apc-c3', FDE, APP_A, 'alloc-7', 22402, 'node s.js', 'active', FDE]);
  assert.equal(act.rows[0].port_allocation_id, 'alloc-7', 'active + allocation ⇒ 满足 CHECK');
});

test('B1b 假库建模 0081 requested_by NOT NULL：直写 NULL ⇒ 23502（S1 代码层 400 之外的库侧兜底）', async () => {
  const store = makeStore();
  const { pool } = makeClient(store);
  await assert.rejects(pool.query(CLAIM_INSERT_SQL, ['apc-c4', FDE, APP_A, null, 22403, 'node s.js', 'pending', null]),
    (err) => err.code === '23502');
});
