// issue #1001：「至少留一名 active admin」这条不变量在**三条自动写路径**上必须与 admin.js 的
// updateUser/deleteUser 共用**同一把** advisory 锁 + WHERE 护栏。这里钉的是**顺序单测**（issue 明说
// 是硬判据）：唯一 active admin 走这三条路 ⇒ 抛 last_admin、status 仍是 active，且**锁在 UPDATE 之前**。
//
// fake 红线（与 admin-last-admin-648.test.js 同口径）：**按 SQL 说的做**。护栏谓词在 SQL 里 ⇒ fake 才
// 替 PG 判一次 WHERE、把会清空集合的 UPDATE 打成 0 行；SQL 里没有那段谓词（实现被删）⇒ fake 老老实实
// 落库 ⇒ 「唯一 admin」用例即红。fake 不自己再数 active admin「帮忙」。
//
// 对照格（非最后一名）：还有别的 active admin ⇒ 放行、status 变到目标值，**且仍然取了锁**（锁是无条件取的，
// 不是「只在最后一名才取」）。防漂移格：三条路径源码都调 lockLastAdminGuard；LAST_ADMIN_LOCK_KEY 全仓只有
// admin.js 一处定义；除 admin.js 外没有第二个文件写死字面量 74452313。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LAST_ADMIN_LOCK_KEY, lockLastAdminGuard, lastAdminGuardSql } from '../src/admin.js';
import { deleteGitCredential, GitCredentialError } from '../src/git-credential.js';
import { onboardFde } from '../src/provisioner.js';
import { runOffboardingOnce } from '../src/offboarding.js';

const GUARD_MARK = 'last_admin_guard';

// ---- fake 工具：一个「按 SQL 说的做」的 users 表 ----
// users: [{ id, role, status, fde_name }]。guardAwareUpdate 只在 SQL 含护栏标记时才判 WHERE：
// 目标当前确为 admin+active 且**没有别的** admin+active ⇒ 0 行（不改）；否则落库改 status。
// 护栏不在 SQL 里 ⇒ 无条件落库（fake 不会自己加护栏）。
function guardAwareUsersUpdate(users, sql, params, newStatus, id) {
  const target = users.find((u) => u.id === id);
  if (!target) return { rows: [] };
  if (sql.includes(GUARD_MARK)) {
    const wasActiveAdmin = target.role === 'admin' && target.status === 'active';
    const hasOther = users.some((o) => o.id !== target.id && o.role === 'admin' && o.status === 'active');
    if (wasActiveAdmin && !hasOther) return { rows: [] }; // 护栏过滤：0 行，不改 status
  }
  target.status = newStatus;
  return { rows: [{ id }] };
}
// 记录 SQL 的有序日志里，取「取锁」与「带护栏的 UPDATE」的先后。
function assertLockBeforeGuard(calls, label) {
  const lockIdx = calls.findIndex((c) => c.sql.includes('pg_advisory_xact_lock') && c.params?.[0] === LAST_ADMIN_LOCK_KEY);
  const guardIdx = calls.findIndex((c) => c.sql.includes(GUARD_MARK) && c.sql.includes('UPDATE users'));
  assert.ok(lockIdx >= 0, `${label}：必须取到 LAST_ADMIN advisory 锁（pg_advisory_xact_lock，键=${LAST_ADMIN_LOCK_KEY}）`);
  assert.ok(guardIdx >= 0, `${label}：UPDATE 必须带 last_admin 护栏（WHERE 含 ${GUARD_MARK}）`);
  assert.ok(lockIdx < guardIdx, `${label}：锁必须在带护栏的 UPDATE **之前**（顺序）`);
}

// ============================================================================
// 路径 ①：git-credential.updateAssignedAccount（经 deleteGitCredential，configured=false）
// ============================================================================
function gcFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'station-1001-gitcred-'));
  const home = path.join(root, 'admin1', 'home');
  const platform = path.join(root, 'admin1', 'platform', 'git');
  fs.mkdirSync(home, { recursive: true, mode: 0o2770 });
  fs.mkdirSync(platform, { recursive: true, mode: 0o755 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, target: path.join(platform, 'credentials'), config: { userSpaceRoot: root } };
}

// 唯一的 active admin 带 fde_name + fde_git_accounts（token_ref IS NULL）——deleteGitCredential 会
// 经 updateAssignedAccount 把它 active→awaiting_credential（缩集合）。fake 按 SQL 说的做。
function gitAssignedPool(users, { baseUrl = 'https://github.com' } = {}) {
  const calls = [];
  const fdeId = users[0].id;
  const query = async (sql, params = []) => {
    calls.push({ sql: String(sql), params });
    if (sql === 'SELECT base_url, provider FROM git_hosts') return { rows: [] };
    if (sql.includes('SELECT u.id AS fde_id')) {
      return { rows: [{ fde_id: fdeId, git_host_id: 'host-1', base_url: baseUrl }] };
    }
    if (sql.includes('UPDATE users SET status') && sql.includes('RETURNING id')) {
      return guardAwareUsersUpdate(users, String(sql), params, params[1] /* status = $2 */, params[0]);
    }
    if (/SELECT role, status FROM users WHERE id/.test(sql)) {
      const u = users.find((x) => x.id === params[0]);
      return { rows: u ? [{ role: u.role, status: u.status }] : [] };
    }
    return { rows: [] };
  };
  return { calls, query, async connect() { return { query, release() {} }; } };
}

async function runDeleteCredential(users) {
  // 用一个包壳记录 pool.query 与 connect().query 的同一有序日志。
  const t = { after() {} };
  const f = gcFixture(t);
  fs.writeFileSync(f.target, 'https://admin1:old-secret@github.com\n', { mode: 0o640 });
  const pool = gitAssignedPool(users);
  let err = null;
  try {
    await deleteGitCredential({ pool, actorId: 'actor-1', config: f.config, fdeName: 'admin1', host: 'github.com' });
  } catch (e) { err = e; }
  return { pool, err, users };
}

test('#1001 ① git-credential：唯一 active admin 撤销凭据 ⇒ last_admin、status 仍 active、锁在 UPDATE 前', async () => {
  const admin = { id: 'u-solo-admin', role: 'admin', status: 'active', fde_name: 'admin1' };
  const { pool, err, users } = await runDeleteCredential([admin]);
  assert.ok(err instanceof GitCredentialError, `应抛 GitCredentialError，实际 ${err && err.constructor.name}: ${err && err.message}`);
  assert.equal(err.code, 'last_admin');
  assert.equal(err.httpStatus, 409);
  assert.equal(err.details?.userId, 'u-solo-admin');
  assert.equal(users.find((u) => u.id === 'u-solo-admin').status, 'active', 'status 必须仍是 active');
  assertLockBeforeGuard(pool.calls, 'git-credential');
});

test('#1001 ① git-credential 对照：还有第二名 active admin ⇒ 放行、status→awaiting_credential、仍取锁', async () => {
  const admin = { id: 'u-admin-a', role: 'admin', status: 'active', fde_name: 'admin1' };
  const other = { id: 'u-admin-b', role: 'admin', status: 'active', fde_name: 'admin2' };
  const { pool, err, users } = await runDeleteCredential([admin, other]);
  assert.equal(err, null, `还有别人时不该抛错，实际 ${err && err.code}: ${err && err.message}`);
  assert.equal(users.find((u) => u.id === 'u-admin-a').status, 'awaiting_credential', '目标应被翻成 awaiting_credential');
  assertLockBeforeGuard(pool.calls, 'git-credential(非末位)');
});

// ============================================================================
// 路径 ②：provisioner.onboardFde（git-align else→else 的 active→awaiting_credential 那条）
// 只需 fake 到走到该分支即可；护栏块在该分支内、早于 docker 建网/建容器，抛错即提前退出。
// ============================================================================
function provUsersPool(users, { gitMode = 'shared' } = {}) {
  const calls = [];
  const admin = users[0];
  const containerInserted = { id: 'c-1' };
  const query = async (sql, params = []) => {
    sql = String(sql);
    calls.push({ sql, params });
    // users 主查询（onboardFde 开头）
    if (sql.includes('FROM users') && sql.includes("status IN ('active', 'awaiting_credential')")) {
      return { rows: [{ id: admin.id, fde_name: admin.fde_name, login: 'admin1', status: admin.status }] };
    }
    // git_hosts：非 minted，enabled，host 可解析
    if (sql.includes('FROM git_hosts WHERE id = $1')) {
      return { rows: [{ id: 'h1', provider: 'gitea', base_url: 'https://git.example.test', admin_key: 'k', mode: gitMode, enabled: true }] };
    }
    // fde_git_accounts：无 → gitAccount=null（走 else 分支的 !gitAccount → 插一条 null 账户 → 落到我的护栏块）
    if (sql.includes('FROM fde_git_accounts WHERE fde_id = $1')) return { rows: [] };
    // containers 主查询：无 dbRow → INSERT 分支
    if (sql.includes('SELECT id, runner_token_hash, revoked_at FROM containers WHERE user_id = $1')) return { rows: [] };
    if (sql.includes('INSERT INTO containers') && sql.includes('RETURNING id')) return { rows: [containerInserted] };
    // IPAM：allocateNetwork 内层事务——existing/taken/released 全空 → 走 INSERT 一条活跃行
    if (sql.includes('SELECT fde_id, network_name, subnet, prefix_len, gateway, pool, state')) return { rows: [] };
    if (sql.includes('SELECT subnet FROM fde_networks')) return { rows: [] };
    if (sql.includes("FROM fde_networks WHERE fde_id = $1 AND state = 'released'")) return { rows: [] };
    if (sql.includes('INSERT INTO fde_networks') && sql.includes('RETURNING')) {
      return { rows: [{ fde_id: admin.id, network_name: `fde-${admin.fde_name}`, subnet: '10.200.1.0/29', prefix_len: 29, gateway: '10.200.1.1', pool: 'default', state: 'active' }] };
    }
    // IPAM/入队会顺带 bump 一个 route revision（RETURNING revision）。
    if (sql.includes('INSERT INTO route_revisions')) return { rows: [{ revision: 1 }] };
    // 目标：active→awaiting_credential 的护栏 UPDATE
    if (sql.includes("SET status = 'awaiting_credential'") && sql.includes('UPDATE users')) {
      return guardAwareUsersUpdate(users, sql, params, 'awaiting_credential', params[0]);
    }
    if (/SELECT role, status FROM users WHERE id/.test(sql)) {
      const u = users.find((x) => x.id === params[0]);
      return { rows: u ? [{ role: u.role, status: u.status }] : [] };
    }
    return { rows: [] };
  };
  return { calls, query, async connect() { return { query, release() {} }; }, async end() {} };
}

function provDocker() {
  return {
    async listNetworks() { return { status: 200, data: [] }; },
    async inspectNetwork() { return { status: 404, data: null }; },
    async createNetwork() { return { status: 201, data: { Id: 'nid1' } }; },
    async inspectContainer() { return { status: 404, data: null }; },
    async createContainer() { return { status: 201, data: { Id: 'cid1' } }; },
    async startContainer() { return { status: 204 }; },
  };
}

async function runOnboard(users, t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'station-1001-prov-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pool = provUsersPool(users);
  const config = {
    userSpaceRoot: root, userSpaceRootHost: root,
    fdeUid: process.getuid?.() ?? 1000, fdeGid: process.getgid?.() ?? 1000,
    fdeImage: 'traefik/whoami', fdeCmd: ['-port', '4000'], fdeMemoryLimit: '512m',
    fdeAgentVersion: 'dev', fdeDevUser: '1001:1000', baseDomain: 'localhost', llmHost: 'llm.localhost',
  };
  let err = null;
  try {
    await onboardFde(pool, config, { fdeName: users[0].fde_name, gitHostId: 'h1', docker: provDocker(), log: { warn() {} } });
  } catch (e) { err = e; }
  return { pool, err, users };
}

test('#1001 ② provisioner：唯一 active admin 对齐 git→awaiting_credential ⇒ last_admin、status 仍 active、锁在 UPDATE 前', async (t) => {
  const admin = { id: 'u-solo-admin', role: 'admin', status: 'active', fde_name: 'admin1' };
  const { pool, err, users } = await runOnboard([admin], t);
  assert.ok(err, '应抛错');
  assert.equal(err.code, 'last_admin', `期望 last_admin，实际 ${err.code}: ${err.message}`);
  assert.equal(err.httpStatus, 409);
  assert.equal(users.find((u) => u.id === 'u-solo-admin').status, 'active', 'status 必须仍是 active');
  assertLockBeforeGuard(pool.calls, 'provisioner');
});

test('#1001 ② provisioner 对照：还有第二名 active admin ⇒ 放行到目标值、仍取锁', async (t) => {
  const admin = { id: 'u-admin-a', role: 'admin', status: 'active', fde_name: 'admin1' };
  const other = { id: 'u-admin-b', role: 'admin', status: 'active', fde_name: 'admin2' };
  const { pool, users } = await runOnboard([admin, other], t);
  // 放行后流程会继续到建网/建容器（本 fake 只喂到护栏那步），status 已在护栏事务里落到目标值。
  assert.equal(users.find((u) => u.id === 'u-admin-a').status, 'awaiting_credential', '目标应被翻成 awaiting_credential');
  assertLockBeforeGuard(pool.calls, 'provisioner(非末位)');
});

// ============================================================================
// 路径 ③：offboarding.disableUser（runOffboardingOnce 的 'disable-user' 首步）
// ============================================================================
function offbPool(users) {
  const calls = [];
  const offbRow = { fde_id: users[0].id, fde_name: users[0].fde_name, steps: {}, container_name: null, network_name: null };
  const query = async (sql, params = []) => {
    sql = String(sql);
    calls.push({ sql, params });
    // claimOne：SELECT ... FOR UPDATE SKIP LOCKED
    if (sql.includes('FROM fde_offboarding') && sql.includes('FOR UPDATE OF o SKIP LOCKED')) {
      return { rows: [offbRow] };
    }
    if (sql.includes("UPDATE fde_offboarding") && sql.includes("SET state = 'running'")) return { rows: [{ attempt: 1 }] };
    // disableUser 的目标 UPDATE：置 disabled（带护栏）
    if (sql.includes("SET status = 'disabled'") && sql.includes('UPDATE users')) {
      return guardAwareUsersUpdate(users, sql, params, 'disabled', params[0]);
    }
    if (/SELECT role, status FROM users WHERE id/.test(sql)) {
      const u = users.find((x) => x.id === params[0]);
      return { rows: u ? [{ role: u.role, status: u.status }] : [] };
    }
    return { rows: [] };
  };
  return { calls, query, async connect() { return { query, release() {} }; }, async end() {} };
}

const offbStubs = () => ({
  docker: { async removeFdeContainer() {}, async removeFdeNetwork() {} },
  stop: async () => {},
  revokeKey: async () => {},
  removeCredential: () => {},
  disableGitAccount: async () => ({ ok: true }),
  releaseRoutes: async () => {},
});

async function runOffboard(users) {
  const pool = offbPool(users);
  const res = await runOffboardingOnce(pool, { dockerHost: 'tcp://x', workspaceRetentionDays: 0 }, offbStubs());
  return { pool, res, users };
}

test('#1001 ③ offboarding.disableUser：唯一 active admin 下线 ⇒ 步骤失败 last_admin、status 仍 active、锁在 UPDATE 前', async () => {
  const admin = { id: 'u-solo-admin', role: 'admin', status: 'active', fde_name: 'admin1' };
  const { pool, res, users } = await runOffboard([admin]);
  assert.equal(res.state, 'failed', `期望步骤失败，实际 ${res.state}`);
  assert.equal(res.step, 'disable-user');
  assert.match(String(res.error), /last active administrator/);
  assert.equal(users.find((u) => u.id === 'u-solo-admin').status, 'active', 'status 必须仍是 active');
  assertLockBeforeGuard(pool.calls, 'offboarding');
});

test('#1001 ③ offboarding.disableUser 对照：还有第二名 active admin ⇒ 放行、status→disabled、仍取锁', async () => {
  const admin = { id: 'u-admin-a', role: 'admin', status: 'active', fde_name: 'admin1' };
  const other = { id: 'u-admin-b', role: 'admin', status: 'active', fde_name: 'admin2' };
  const { pool, res, users } = await runOffboard([admin, other]);
  assert.equal(users.find((u) => u.id === 'u-admin-a').status, 'disabled', '目标应被置 disabled');
  assert.equal(res.state, 'done', `全流程应跑完，实际 ${res.state} step=${res.step} err=${res.error}`);
  assertLockBeforeGuard(pool.calls, 'offboarding(非末位)');
});

// ============================================================================
// 防漂移格（源码级）
// ============================================================================
test('#1001 防漂移：三条路径都调 lockLastAdminGuard，锁键仅 admin.js 一处定义、无第二处字面量', () => {
  const src = (rel) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
  for (const rel of ['portal/src/git-credential.js', 'portal/src/provisioner.js', 'portal/src/offboarding.js']) {
    assert.match(src(rel), /lockLastAdminGuard\(/, `${rel} 必须调用 lockLastAdminGuard(`);
    assert.match(src(rel), /lastAdminGuardSql\(/, `${rel} 必须调用 lastAdminGuardSql(`);
  }
  // 锁键定义唯一：只在 admin.js 里 `export const LAST_ADMIN_LOCK_KEY`
  const adminSrc = src('portal/src/admin.js');
  assert.match(adminSrc, /export const LAST_ADMIN_LOCK_KEY = 74452313;/);
  // 除 admin.js 外，任何源文件不许再写死字面量 74452313
  const offenders = fs.readdirSync(path.join(process.cwd(), 'portal/src'), { recursive: true })
    .filter((f) => typeof f === 'string' && f.endsWith('.js') && f !== 'admin.js')
    .filter((f) => src(path.join('portal/src', f)).includes('74452313'));
  assert.deepEqual(offenders, [], `这些文件不该写死锁键字面量：${offenders.join(', ')}`);
  // 抽出的导出确实是同一把键
  assert.equal(LAST_ADMIN_LOCK_KEY, 74452313);
});

// ---------------------------------------------------------------------------
// issue #1001（主 agent 补）：provision 端点的错误映射——`last_admin` 必须是 409 同码，
// 不能被扫成 500 `provision_failed`（否则管理员看到的是「provision 失败」，而库里什么都没变）。
// 端到端夹具要造「唯一 active admin + 走 git-credential 分支」，成本过高 ⇒ 这里用源码级控制流断言
// （可机械判定的形状：映射分支必须存在且排在 500 之前）。
// ---------------------------------------------------------------------------
test('#1001 provision 端点：last_admin 映射到 409 且排在 provision_failed 之前', async () => {
  const src = fs.readFileSync(new URL('../src/http.js', import.meta.url), 'utf8');
  const iMap = src.indexOf("if (err?.code === 'last_admin')");
  const i500 = src.indexOf("throw new HttpError(500, 'provision_failed'");
  assert.ok(iMap > 0, 'provision 的 catch 必须先把 last_admin 映射出去');
  assert.ok(i500 > 0, 'provision_failed 的 500 兜底必须还在');
  assert.ok(iMap < i500, 'last_admin 的映射必须排在 500 兜底之前（否则永远走不到）');
  assert.ok(src.slice(iMap, iMap + 400).includes('409'), '映射出来的状态码必须是 409');
});
