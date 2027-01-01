// 单测：admin 运维视图（#1244 切片 9，portal/src/ops-view.js，§4.4）。
// 红线在此钉：
//   · **缺数据给 null 不编值**——探针/扫描器未注入时，相应字段必须是 null（「没查」≠「没有问题」）；
//   · **不出现按应用排名**——平台库总大小只是顶层平台指标，条目里没有 rank/库大小排行；
//   · 请求路径零真副作用：不发 HTTP、不跑 du、不碰 docker（本文件零真网络/真盘，探针全注入）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { opsHealth, opsFdes, opsWarnings, HEARTBEAT_STALE_MS } from '../src/ops-view.js';
import { ACTIONS } from '../shared/audit-actions.js';

const NOW = new Date('2026-02-03T00:00:00.000Z');
const ADMIN = 'admin-1';

/** 假 pool：片段 → 处理器（插入序首个命中）；未命中 `{rows:[], rowCount:1}`；audit INSERT 全捕获。 */
function makePool(handlers = {}) {
  const calls = [];
  const audits = [];
  const run = (sql, params = []) => {
    const flat = sql.replace(/\s+/g, ' ').trim();
    calls.push({ sql: flat, params });
    if (flat.includes('INSERT INTO audit_log')) {
      audits.push({ actor_id: params[0], action: params[1], target: params[2], details: JSON.parse(params[3]) });
      return { rows: [], rowCount: 1 };
    }
    for (const [key, fn] of Object.entries(handlers)) {
      if (flat.includes(key)) {
        if (typeof fn === 'function') return fn(params, flat);
        if (Array.isArray(fn)) return { rows: fn, rowCount: fn.length };
        return fn;
      }
    }
    return { rows: [], rowCount: 1 };
  };
  return { calls, audits, query: async (sql, params) => run(sql, params) };
}

function healthPool(over = {}) {
  return makePool({
    "FROM git_hosts WHERE provider = 'gitea'": () => ({ rows: [{ name: 'primary', base_url: 'https://git.example/', mode: 'minted', enabled: true }], rowCount: 1 }),
    'FROM containers GROUP BY status': () => ({ rows: [{ status: 'running', n: 3 }, { status: 'stopped', n: 1 }, { status: 'exited', n: 1 }, { status: 'creating', n: 1 }], rowCount: 4 }),
    "FROM containers WHERE status = 'running'": () => ({ rows: [{ total: 3, fresh: 2 }], rowCount: 1 }),
    'FROM application_releases GROUP BY status': () => ({ rows: [{ status: 'pending_precheck', n: 2 }, { status: 'approved', n: 5 }], rowCount: 2 }),
    "FROM run_queue WHERE status = 'pending'": () => ({ rows: [{ n: 4 }], rowCount: 1 }),
    'FROM audit_log WHERE action = ANY($1) ORDER BY created_at DESC': () => ({
      rows: [{ action: ACTIONS.INTERNAL_PORT_SWEEP_KILLED, target: 'fde:u1:43120', details: { fde: 'alice', port: 43120, reason: 'no_claim' }, created_at: NOW }],
      rowCount: 1,
    }),
    'FROM audit_log WHERE action = ANY($1) AND created_at': () => ({ rows: [{ action: ACTIONS.INTERNAL_PORT_SWEEP_KILLED, n: 1 }, { action: ACTIONS.INTERNAL_PORT_SWEEP_WARNED, n: 2 }], rowCount: 2 }),
    'pg_database_size(current_database())': () => ({ rows: [{ size_bytes: 1024 }], rowCount: 1 }),
    ...over,
  });
}

// ── health ───────────────────────────────────────────────────────────────────

test('opsHealth：缺探针/巡检器时相应字段给 null 不编值；DB/容器/心跳/队列/清扫如实投影', async () => {
  const pool = healthPool();
  const res = await opsHealth({ pool, actorId: ADMIN, now: () => NOW });
  // Gitea：配置事实来自 git_hosts（provider=gitea），可达性只有探针能给——没探针就是 null。
  assert.equal(res.gitea.configured, true);
  assert.deepEqual(res.gitea.hosts, [{ name: 'primary', base_url: 'https://git.example/', mode: 'minted', enabled: true }]);
  assert.equal(res.gitea.reachable, null);
  assert.equal(res.gitea.probe_available, false);
  // 平台库：pg_database_size 的如实读数。
  assert.deepEqual(res.db, { status: 'up', size_bytes: 1024 });
  // 容器计数：running / stopped（stopped+exited 归并）逐格钉；unhealthy 不在 DB ⇒ null；by_status 全量如实。
  assert.equal(res.containers.running, 3);
  assert.equal(res.containers.stopped, 2);
  assert.equal(res.containers.unhealthy, null);
  assert.deepEqual(res.containers.by_status, { creating: 1, running: 3, stopped: 1, exited: 1, removed: 0 });
  // agentd 心跳新鲜度（阈值常量对外可见）。
  assert.deepEqual(res.agentd, { running_total: 3, fresh: 2, stale: 1, stale_after_ms: HEARTBEAT_STALE_MS });
  // 评审/预检队列：releases 计数 + run_queue pending；checklist 表未落地 ⇒ null。
  assert.equal(res.review_queue.releases_by_status.pending_precheck, 2);
  assert.equal(res.review_queue.releases_by_status.approved, 5);
  assert.equal(res.review_queue.run_queue_pending, 4);
  assert.equal(res.review_queue.checklist_evaluations, null);
  // 清扫：近期执法事件读的是 audit_log 的 internal.port_sweep_*（两个动作名都在参数里）。
  assert.equal(res.port_sweep.recent_events.length, 1);
  assert.equal(res.port_sweep.last_event_at, NOW);
  assert.equal(res.port_sweep.killed_24h, 1);
  assert.equal(res.port_sweep.warned_24h, 2);
  const sweepCall = pool.calls.find((c) => c.sql.includes('ORDER BY created_at DESC LIMIT 10'));
  assert.deepEqual(sweepCall.params[0], [ACTIONS.INTERNAL_PORT_SWEEP_KILLED, ACTIONS.INTERNAL_PORT_SWEEP_WARNED]);
  // 读反记账（全局快照，not_required 但主动记一行，口径同 preview_ports_usage_listed）。
  assert.ok(pool.audits.some((a) => a.action === ACTIONS.ADMIN_OPS_HEALTH_VIEWED && a.actor_id === ADMIN));
});

test('opsHealth：探针可达/不可达/抛错三态——抛错 ⇒ reachable null + probe_failed，不把失败粉饰成可达', async () => {
  for (const [probe, want] of [
    [async () => ({ reachable: true, checked_at: NOW }), { reachable: true, failed: false }],
    [async () => ({ reachable: false }), { reachable: false, failed: false }],
    [async () => { throw new Error('ECONNREFUSED'); }, { reachable: null, failed: true }],
  ]) {
    const pool = healthPool();
    const res = await opsHealth({ pool, actorId: ADMIN, now: () => NOW, giteaProbe: probe });
    assert.equal(res.gitea.reachable, want.reachable);
    assert.equal(res.gitea.probe_failed, want.failed);
  }
});

test('opsHealth：注入 docker 巡检器才给 unhealthy；巡检器给不出数就仍 null（不拿 0 冒充全健康）', async () => {
  const pool = healthPool();
  const res = await opsHealth({ pool, actorId: ADMIN, now: () => NOW, dockerInspector: async () => ({ unhealthy: 2 }) });
  assert.equal(res.containers.unhealthy, 2);
  const pool2 = healthPool();
  const res2 = await opsHealth({ pool: pool2, actorId: ADMIN, now: () => NOW, dockerInspector: async () => ({}) });
  assert.equal(res2.containers.unhealthy, null);
});

test('opsHealth：pg_database_size 自身失败 ⇒ status down + size null（不猜 up）；连接级全库故障先被 Promise.all 接住成整页 500，不落在这一腿（PR #1386 评审语义注记）', async () => {
  const pool = healthPool({
    'pg_database_size(current_database())': () => { throw new Error('permission denied for function pg_database_size'); },
  });
  const res = await opsHealth({ pool, actorId: ADMIN, now: () => NOW });
  assert.deepEqual(res.db, { status: 'down', size_bytes: null });
});

// ── fdes ─────────────────────────────────────────────────────────────────────

function fdesPool(over = {}) {
  return makePool({
    'count(*)::int AS total FROM users WHERE fde_name IS NOT NULL': () => ({ rows: [{ total: 1 }], rowCount: 1 }),
    'FROM users u LEFT JOIN containers c': () => ({
      rows: [{ id: 'u1', fde_name: 'alice', login: 'alice', display_name: 'Alice', account_type: 'human', status: 'active', container_status: 'running', last_heartbeat: NOW }],
      rowCount: 1,
    }),
    "FROM application_port_claims WHERE status IN ('active', 'pending')": () => ({
      rows: [{ fde_id: 'u1', status: 'active', n: 2 }, { fde_id: 'u1', status: 'pending', n: 1 }],
      rowCount: 2,
    }),
    'FROM applications a LEFT JOIN git_hosts gh': () => ({
      rows: [{ owner_user_id: 'u1', id: 'app_2abcdefg3hjkmnpq', display_name: '商城', repo_host: 'primary', repo_org: 'acme', repo_name: 'shop', repo_base_url: 'https://git.example/' }],
      rowCount: 1,
    }),
    'pg_database_size(current_database())': () => ({ rows: [{ size_bytes: 2048 }], rowCount: 1 }),
    ...over,
  });
}

test('opsFdes：pg_database_size 抛错 ⇒ platform_db_size_bytes 是 null 不是 0（PR #1386 评审：Number(null)=0 就是编值）', async () => {
  const pool = fdesPool({ 'pg_database_size(current_database())': () => { throw new Error('connection terminated'); } });
  const res = await opsFdes({ pool, actorId: ADMIN });
  assert.equal(res.platform_db_size_bytes, null);
});

test('opsFdes：无扫描器时磁盘/CPU/内存/仓库大小全 null（不编值）；claim 计数与仓库链接如实投影；分页形状', async () => {
  const pool = fdesPool();
  const res = await opsFdes({ pool, actorId: ADMIN });
  assert.equal(res.platform_db_size_bytes, 2048); // 平台指标在顶层（§4.4：只作平台指标）
  assert.equal(res.items.length, 1);
  const item = res.items[0];
  assert.equal(item.fde_name, 'alice');
  assert.equal(item.container.status, 'running');
  assert.equal(item.container.cpu_percent, null);
  assert.equal(item.container.memory_bytes, null);
  assert.equal(item.container.health, null);
  assert.deepEqual(item.ports, { active: 2, pending: 1 });
  assert.deepEqual(item.disk, { projects_bytes: null, projects_ro_bytes: null, caches_bytes: null, scanned: false });
  assert.equal(item.repos[0].repo_url, 'https://git.example/acme/shop');
  assert.equal(item.repos[0].size_bytes, null);
  assert.deepEqual(res.pagination, { page: 1, page_size: 10, total: 1, total_pages: 1 });
  // 读反记账：per-FDE 资源 = 读他人资源 ⇒ required 动作必须落账。
  const listed = pool.audits.find((a) => a.action === ACTIONS.ADMIN_FDE_RESOURCES_VIEWED);
  assert.ok(listed, '缺 admin.fde_resources_viewed 读反记账');
  assert.equal(listed.details.fde_count, 1);
});

test('opsFdes：注入扫描器/巡检器才有数；扫描器抛错 ⇒ 该 FDE 字段回落 null（不粉饰也不打挂整页）', async () => {
  const pool = fdesPool();
  const res = await opsFdes({
    pool, actorId: ADMIN,
    diskScanner: async () => ({ projects_bytes: 10, projects_ro_bytes: 20, caches_bytes: 30, repos: { app_2abcdefg3hjkmnpq: 7 } }),
    containerInspector: async () => ({ cpu_percent: 12.5, memory_bytes: 999, health: 'healthy' }),
  });
  const item = res.items[0];
  assert.deepEqual(item.disk, { projects_bytes: 10, projects_ro_bytes: 20, caches_bytes: 30, scanned: true });
  assert.equal(item.repos[0].size_bytes, 7);
  assert.equal(item.container.cpu_percent, 12.5);
  assert.equal(item.container.health, 'healthy');

  const pool2 = fdesPool();
  const res2 = await opsFdes({ pool: pool2, actorId: ADMIN, diskScanner: async () => { throw new Error('EACCES'); } });
  assert.equal(res2.items[0].disk.projects_bytes, null);
  assert.equal(res2.items[0].disk.scanned, false);
});

test('opsFdes：不出现按应用排名/按应用库大小（§4.4 红线：平台库总大小只是顶层平台指标）', async () => {
  const pool = fdesPool();
  const res = await opsFdes({ pool, actorId: ADMIN, diskScanner: async () => ({ projects_bytes: 1 }) });
  assert.doesNotMatch(JSON.stringify(res.items), /rank|leaderboard|db_size|database_size|score/i);
  assert.ok('platform_db_size_bytes' in res && !('platform_db_size_bytes' in res.items[0]));
});

// ── warnings ─────────────────────────────────────────────────────────────────

function warningsPool(over = {}) {
  return makePool({
    "FROM git_hosts WHERE provider = 'gitea'": () => ({ rows: [{ name: 'primary', base_url: 'https://git.example/', mode: 'minted', enabled: true }], rowCount: 1 }),
    'FROM fde_offboarding': () => ({
      rows: [{ fde_id: 'u9', fde_name: 'carol', state: 'failed', last_error: 'workspace busy', attempt: 3, workspace_purge_after: null, updated_at: NOW }],
      rowCount: 1,
    }),
    'FROM audit_log WHERE action = $1 ORDER BY created_at DESC': () => ({
      rows: [{ action: ACTIONS.INTERNAL_PORT_SWEEP_WARNED, target: 'fde:u1:43123', details: '{"port":43123,"reason":"incomplete_observation"}', created_at: NOW }],
      rowCount: 1,
    }),
    "WHERE r.status = 'precheck_failed'": () => ({
      rows: [{ id: 'rel_2abcdefg3hjkmnpq', application_id: 'app_2abcdefg3hjkmnpq', release_no: null, status: 'precheck_failed', precheck_attempts: 2, precheck_note: 'pinned commit not on remote', application_name: '商城' }],
      rowCount: 1,
    }),
    ...over,
  });
}

test('opsWarnings：有多少来源报多少；fs/探针来源缺失时 null 不编值；DB 侧来源如实投影', async () => {
  const pool = warningsPool();
  const res = await opsWarnings({ pool, actorId: ADMIN });
  // projects_ro：宿主 fs 事实，扫描器未注入 ⇒ null（「没查」≠「没有问题」）。
  assert.deepEqual(res.projects_ro, { stale_copies: null, orphan_review_workspaces: null, scanned: false });
  // Gitea fail-closed 横幅：探针缺失 ⇒ reachable null、banner null（不假阴性）。
  assert.equal(res.gitea_fail_closed.reachable, null);
  assert.equal(res.gitea_fail_closed.banner, null);
  assert.equal(res.gitea_fail_closed.configured, true);
  // offboarding 清理例外（state=failed 或 last_error 非空的行）。
  assert.equal(res.offboarding_exceptions.length, 1);
  assert.equal(res.offboarding_exceptions[0].last_error, 'workspace busy');
  // 清扫告警：audit_log 的 warned 动作（details 字符串也照 parse 投影）。
  assert.equal(res.sweep_warnings.length, 1);
  assert.deepEqual(res.sweep_warnings[0].details, { port: 43123, reason: 'incomplete_observation' });
  // 失败预检：application_releases 的 precheck_failed 行（含失败原因）。
  assert.equal(res.failed_prechecks[0].precheck_note, 'pinned commit not on remote');
  // checklist 评估表未落地 ⇒ null。
  assert.equal(res.checklist_evaluations, null);
  assert.ok(pool.audits.some((a) => a.action === ACTIONS.ADMIN_OPS_WARNINGS_VIEWED));
});

test('opsWarnings：探针不可达 ⇒ fail-closed 横幅点亮；可达 ⇒ 灭；roScanner 注入才报陈旧拷贝', async () => {
  const down = await opsWarnings({ pool: warningsPool(), actorId: ADMIN, giteaProbe: async () => ({ reachable: false }) });
  assert.equal(down.gitea_fail_closed.banner, true);
  const up = await opsWarnings({ pool: warningsPool(), actorId: ADMIN, giteaProbe: async () => ({ reachable: true }) });
  assert.equal(up.gitea_fail_closed.banner, false);
  const scanned = await opsWarnings({
    pool: warningsPool(), actorId: ADMIN,
    roScanner: async () => ({ stale_copies: ['app_2abcdefg3hjkmnpq'], orphan_review_workspaces: ['evl_orphan'] }),
  });
  assert.deepEqual(scanned.projects_ro.stale_copies, ['app_2abcdefg3hjkmnpq']);
  assert.equal(scanned.projects_ro.scanned, true);
});

// ── 四注入点接线（PR #1386 评审：createServer 不收、cli.js 不传 ⇒ 真机恒 null）─────────
// 判据两层：① `createServer` 收四个键并原样上 ctx（路由逐字读这四个键）；
// ② admin 真请求三条 ops 路由 ⇒ 注入件**真被叫到**且读数进响应（端到端透传，不是只挂在 ctx 上）。
test('createServer 收 giteaProbe/dockerInspector/opsDiskScanner/opsRoScanner 四键并透传到 ops 路由（admin 真请求 ⇒ 探针/扫描器被调用）', async () => {
  const { createServer } = await import('../src/http.js');
  const { cookieSettings } = await import('../src/config.js');
  const { FakePool } = await import('./fake-pool.js');
  const auth = await import('../src/auth.js');
  const fsp = await import('node:fs/promises');
  const os = await import('node:os');
  const staticDir = await fsp.mkdtemp(`${os.tmpdir()}/station-ops-inject-`);
  const ADMIN_UID = 'b0000000-0000-4000-8000-00000000000b';
  const TOKEN = 'tok-ops-inject';
  class OpsPool extends FakePool {
    constructor() {
      super({ users: [{ id: ADMIN_UID, login: 'root', display_name: 'Root', role: 'admin', auth_source: 'local', status: 'active' }] });
      this.sessions.push({
        id: 'ls-ops', user_id: ADMIN_UID, token_hash: auth.hashToken(TOKEN),
        created_at: new Date(), expires_at: new Date(Date.now() + 86_400_000), last_seen_at: new Date(), revoked_at: null,
      });
    }

    async query(sql, params = []) {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (s.includes('FROM users u LEFT JOIN containers c')) {
        return { rows: [{ id: ADMIN_UID, fde_name: 'alice', login: 'root', display_name: 'Root', account_type: 'human', status: 'active', container_status: 'running', last_heartbeat: null }], rowCount: 1 };
      }
      if (s.includes('count(*)::int AS total FROM users WHERE fde_name IS NOT NULL')) {
        return { rows: [{ total: 1 }], rowCount: 1 };
      }
      return super.query(sql, params);
    }
  }
  const pool = new OpsPool();
  const calls = { gitea: [], docker: [], disk: [], ro: 0 };
  const giteaProbe = async (args) => { calls.gitea.push(args); return { reachable: true, checked_at: NOW }; };
  const dockerInspector = async (args) => {
    calls.docker.push(args);
    return args && args.fdeName ? { health: 'healthy' } : { unhealthy: 7 };
  };
  const opsDiskScanner = async (args) => { calls.disk.push(args); return { projects_bytes: 42 }; };
  const opsRoScanner = async () => { calls.ro += 1; return { stale_copies: ['stale-1'], orphan_review_workspaces: [] }; };
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800, sessionRenewIntervalSeconds: 3600, pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 10000 },
    totpRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, perTokenMaxFailures: 5, maxEntries: 10000 },
    kdfConcurrency: 2, kdfQueueLimit: 100, kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128, maxPasswordLength: 256,
    userSpaceRoot: '/users-root', staticDir,
  };
  const server = createServer({ pool, config, giteaProbe, dockerInspector, opsDiskScanner, opsRoScanner, log: { warn() {}, info() {}, error() {}, debug() {} } });
  // ① 四个键原样上 ctx（ops 路由逐字读这四个键）。
  assert.equal(server.ctx.giteaProbe, giteaProbe);
  assert.equal(server.ctx.dockerInspector, dockerInspector);
  assert.equal(server.ctx.opsDiskScanner, opsDiskScanner);
  assert.equal(server.ctx.opsRoScanner, opsRoScanner);
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const cookie = `${config.cookie.name}=${TOKEN}`;
    // ②-1 health：giteaProbe/dockerInspector 被真叫到，读数进响应（不是缺数据的 null）。
    const health = await (await fetch(`${base}/api/admin/ops/health`, { headers: { cookie } })).json();
    assert.equal(health.gitea.reachable, true, `探针未被透传：${JSON.stringify(health.gitea)}`);
    assert.equal(health.containers.unhealthy, 7);
    assert.deepEqual(calls.gitea, [{ hosts: [] }]); // 入参形状照 ops-view 口径（{hosts}，假池无 gitea host 行）
    assert.deepEqual(calls.docker, [{}]);
    // ②-2 fdes：diskScanner 逐 FDE 被叫；dockerInspector 同一支以 {fdeName} 分流（containerInspector 腿）。
    const fdes = await (await fetch(`${base}/api/admin/ops/fdes`, { headers: { cookie } })).json();
    assert.deepEqual(calls.disk, [{ fdeName: 'alice' }]);
    assert.deepEqual(calls.docker.at(-1), { fdeName: 'alice' });
    assert.equal(fdes.items[0].disk.projects_bytes, 42);
    assert.equal(fdes.items[0].container.health, 'healthy');
    // ②-3 warnings：roScanner 被真叫到。
    const warnings = await (await fetch(`${base}/api/admin/ops/warnings`, { headers: { cookie } })).json();
    assert.equal(calls.ro, 1);
    assert.deepEqual(warnings.projects_ro.stale_copies, ['stale-1']);
    assert.equal(warnings.projects_ro.scanned, true);
  } finally {
    await new Promise((res) => server.close(res));
    await fsp.rm(staticDir, { recursive: true, force: true });
  }
});

// ── HTTP 腿冒烟（真起 server，无 cookie）────────────────────────────────────
// 判据是**路由接上了 + admin 闸在最前**：未认证 ⇒ 401 `unauthorized`（requireSession/requireAdmin
// 先于任何 pool 查询），而不是落进末尾 404 兜底；零 DB 查询。

test('HTTP 腿冒烟：/api/dashboard 与 /api/admin/events|ops 族已接线（未认证 ⇒ 401，零 pool 查询）', async () => {
  const { createServer } = await import('../src/http.js');
  const { cookieSettings } = await import('../src/config.js');
  const os = await import('node:os');
  const fsp = await import('node:fs/promises');
  const staticDir = await fsp.mkdtemp(`${os.tmpdir()}/station-ops-smoke-`);
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 10000 },
    totpRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, perTokenMaxFailures: 5, maxEntries: 10000 },
    kdfConcurrency: 2, kdfQueueLimit: 100, kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128, maxPasswordLength: 256,
    userSpaceRoot: '/users-root',
    staticDir,
  };
  const pool = makePool({});
  const server = createServer({ pool, config });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const probes = [
      ['GET', '/api/dashboard'],
      ['GET', '/api/admin/events'],
      ['POST', '/api/admin/events/evt_2abcdefg3hjkmnpq/acknowledge'],
      ['POST', '/api/admin/events/evt_2abcdefg3hjkmnpq/resolve'],
      ['POST', '/api/admin/events/evt_2abcdefg3hjkmnpq/dismiss'],
      ['GET', '/api/admin/ops/health'],
      ['GET', '/api/admin/ops/fdes'],
      ['GET', '/api/admin/ops/warnings'],
    ];
    for (const [method, path] of probes) {
      const res = await fetch(base + path, { method, headers: method === 'POST' ? { 'content-type': 'application/json', origin: base } : {} });
      assert.equal(res.status, 401, `${method} ${path} 应 401（路由已接、鉴权在前），实得 ${res.status}`);
      const body = await res.json();
      assert.equal(body.error.code, 'unauthorized', `${method} ${path} 错误码应为 unauthorized，实得 ${body.error?.code}`);
    }
    assert.equal(pool.calls.length, 0);
  } finally {
    await new Promise((res) => server.close(res));
    await fsp.rm(staticDir, { recursive: true, force: true });
  }
});
