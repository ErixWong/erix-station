// 单测：application-shelf.md §3.5（M1 后半）——service 账号不可登录、不可当主管；
// `reviewer` 专用角色（非 admin）与评审工具面判据。
// 钉子清单：
//   ① createUser 支持 account_type='service'（INSERT 写 'service'、三登录开关写死 false）；非法值 400；
//   ② updateUser 的 PATCH 白名单里**没有** account_type（改它 ⇒ 未知字段 400，建后不可变）；
//   ③ supervisor_id 指向 service 账号 ⇒ 400（SQL 以 `account_type = 'human'` 排除，fake 按 SQL 语义返 0 行）；
//   ④ ensureReviewerRole 建出 is_admin=false；reviewerToolAllowed 钉工具面（evaluation.submit 放行 / docs.update 拒绝）；
//   ⑤ auth.js 六条登录/会话读表 SQL 均含 `account_type = 'human'`（形状断言，照既有 auth 测试写法）。
// 隔离约定（docs/testing.md §2.1）：手写假池（按 SQL 说的做），零真 DB、零容器。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as auth from '../src/auth.js';
import * as apiTokens from '../src/api-tokens.js';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import { normalizeCliAccountType } from '../src/cli.js';
import { FakePool } from './fake-pool.js';
import {
  ACCOUNT_TYPES,
  REVIEWER_ROLE_NAME,
  REVIEWER_TOOL_SURFACE,
  AdminError,
  createUser,
  ensureReviewerRole,
  isReviewerOnlyRole,
  reviewerToolAllowed,
  updateUser,
} from '../src/admin.js';

/** 建号端点用的假池：钉「service 分支不查 git_hosts、不入开户队列」，并真落一行 users。 */
class ServiceCreateHttpPool extends FakePool {
  constructor(options) {
    super(options);
    this.gitHostQueries = 0;
    this.onboardingInserts = 0;
  }

  async query(sql, params = []) {
    if (sql.includes('SELECT id, provider, enabled FROM git_hosts')) {
      this.gitHostQueries += 1;
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO fde_onboarding')) {
      this.onboardingInserts += 1;
      return { rows: [] };
    }
    if (/^INSERT INTO users/.test(sql.trim())) {
      const [login, email, displayName, roleId, passwordHash, totpSecret, fdeName] = params;
      // 类别与登录开关在 SQL 里是**字面量**（不是参数）⇒ 假库按 SQL 文本回，产品漏写就拿到 human/true。
      const isSvc = /'service'/.test(sql);
      const row = {
        id: `svc-${this.users.length + 1}`, login, email, display_name: displayName, role_id: roleId,
        fde_name: fdeName ?? null, auth_source: 'local', status: 'active', password_hash: passwordHash,
        totp_secret: totpSecret, account_type: isSvc ? 'service' : 'human',
        must_change_password: !isSvc,
        password_login_enabled: !isSvc, totp_login_enabled: !isSvc, mail_otp_enabled: !isSvc,
        file_upload_enabled: false, internet_access_enabled: true,
      };
      this.users.push(row);
      const role = this.roleFields(row);
      return {
        rows: [{
          id: row.id, login: row.login, display_name: row.display_name, email: row.email,
          mail_otp_enabled: row.mail_otp_enabled, file_upload_enabled: false, internet_access_enabled: true,
          totp_login_enabled: row.totp_login_enabled, password_login_enabled: row.password_login_enabled,
          role_id: role.role_id, fde_name: row.fde_name, auth_source: row.auth_source, status: row.status,
          created_at: new Date(), last_activity_at: null, account_type: row.account_type,
          totp_enabled: row.totp_secret !== null,
        }],
      };
    }
    if (/SELECT name, is_admin FROM roles WHERE id = \$1/.test(sql)) {
      const role = this.roles.find((r) => r.id === params[0]);
      return { rows: role ? [{ name: role.name, is_admin: role.is_admin }] : [] };
    }
    return super.query(sql, params);
  }

  async connect() {
    const base = await super.connect();
    return { query: (sql, params) => this.query(sql, params), release: () => base.release() };
  }
}

function svcConfig(staticDir) {
  return {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 5, windowMs: 900000, blockMs: 60000, maxEntries: 1000 },
    totpRateLimit: { maxFailures: 5, windowMs: 900000, blockMs: 60000, perTokenMaxFailures: 5, maxEntries: 1000 },
    kdfConcurrency: 2,
    kdfQueueLimit: 100,
    kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128,
    maxPasswordLength: 256,
    staticDir,
  };
}

/** 最小记录型假池：SQL → 行由 handler 定；顺手把每条 SQL/params 记下来供形状断言。 */
function recordingPool(handler) {
  const calls = [];
  const run = async (sql, params = []) => {
    calls.push({ sql, params });
    return handler?.(sql, params) ?? { rows: [] };
  };
  return { calls, pool: { query: run, async connect() { return { query: run, release() {} }; } } };
}

const TARGET = 'd0000000-0000-4000-8000-0000000000d1';
const SUP = 'd0000000-0000-4000-8000-0000000000d2';

// ---------------------------------------------------------------------------
// ① createUser：service 主体建档
// ---------------------------------------------------------------------------
test('createUser: accountType=service ⇒ INSERT 写 account_type=service 且三登录开关 false；非法值 400；service+TOTP 400', async () => {
  assert.deepEqual([...ACCOUNT_TYPES], ['human', 'service']);
  const { calls, pool } = recordingPool((sql) => {
    if (/SELECT id, name, is_admin FROM roles WHERE name = \$1/.test(sql)) return { rows: [] };
    if (/INSERT INTO roles/.test(sql)) return { rows: [{ id: 'role-rev', name: REVIEWER_ROLE_NAME, is_admin: false }] };
    if (/INSERT INTO users/.test(sql)) {
      return { rows: [{
        id: 'svc-1', login: 'reviewer-bot', display_name: 'Reviewer Bot', email: 'svc@example.com',
        role_id: 'role-rev', fde_name: null, auth_source: 'local', status: 'active', account_type: 'service',
        created_at: new Date(), last_activity_at: null, mail_otp_enabled: false, file_upload_enabled: false,
        internet_access_enabled: false, totp_login_enabled: false, password_login_enabled: false, totp_enabled: false,
      }] };
    }
    if (/SELECT name, is_admin FROM roles WHERE id = \$1/.test(sql)) return { rows: [{ name: REVIEWER_ROLE_NAME, is_admin: false }] };
    return { rows: [] };
  });
  // 无口令、无工位（§3.5：manager 形态 fde_name NULL）；缺省角色走 reviewer。
  const out = await createUser(pool, { actorId: null, login: 'reviewer-bot', display_name: 'Reviewer Bot', email: 'svc@example.com', accountType: 'service' });
  assert.equal(out.user.login, 'reviewer-bot');
  assert.equal(out.reactivated, false);
  const insert = calls.find((c) => /INSERT INTO users/.test(c.sql));
  assert.ok(insert, '必须落一条 INSERT INTO users');
  assert.match(insert.sql, /account_type/);
  assert.match(insert.sql, /'service',\s*false,\s*false,\s*false\)/, 'VALUES 必须写死 account_type=service 且口令/TOTP/邮件码三开关 false');
  // 缺省角色 = reviewer（非 admin，服务账号不开管理台）。
  const rolesInsert = calls.find((c) => /INSERT INTO roles/.test(c.sql));
  assert.ok(rolesInsert && /VALUES \(\$1, \$2, \$3, false\)/.test(rolesInsert.sql), 'reviewer 角色缺省建档 is_admin=false');

  // 非法 account_type：入口即 400（DB 的 CHECK 是兵，这里给人话错误）。
  await assert.rejects(
    createUser(pool, { login: 'x1', email: 'x1@example.com', password: 'Passw0rd!x', accountType: 'machine' }),
    (e) => e instanceof AdminError && e.code === 'validation_failed' && e.httpStatus === 400 && e.details?.field === 'account_type',
  );
  // 服务账号不能绑 TOTP（否则留下「设了种子但永远登不进」的静默坑）。
  await assert.rejects(
    createUser(pool, { login: 'x2', email: 'x2@example.com', accountType: 'service', totp_enabled: true }),
    (e) => e instanceof AdminError && e.code === 'validation_failed' && e.httpStatus === 400 && e.details?.field === 'totp_enabled',
  );
});

// ---------------------------------------------------------------------------
// ② updateUser：account_type 不在 PATCH 白名单（建后不可变）
// ---------------------------------------------------------------------------
test('updateUser: PATCH 白名单没有 account_type ⇒ 改它 400（不触 SQL，未知字段护栏）', async () => {
  const { calls, pool } = recordingPool(() => { throw new Error('不该触 SQL：白名单校验必须在任何查询之前'); });
  await assert.rejects(
    updateUser(pool, TARGET, { account_type: 'service' }, { actorId: 'admin-1', config: {}, log: { warn() {} } }),
    (e) => e instanceof AdminError && e.code === 'validation_failed' && e.httpStatus === 400 && e.details?.field === 'account_type',
  );
  assert.equal(calls.length, 0, '未知字段必须在读库之前就被拒');
});

// ---------------------------------------------------------------------------
// ③ supervisor_id 不得指向 service 账号
// ---------------------------------------------------------------------------
// ③ supervisor_id 不得指向 service 账号（PR #1401 评审 nit：报错要指名真因）
// ---------------------------------------------------------------------------
test('updateUser: supervisor_id 指向 service 账号 ⇒ 400「不是人类账号，不能作为上级」（SQL SELECT account_type，不加谓词）', async () => {
  const CURRENT = {
    id: TARGET, login: 'alice', display_name: null, email: null, mail_otp_enabled: false,
    file_upload_enabled: false, totp_login_enabled: false, password_login_enabled: true,
    must_change_password: false, has_totp_enrollment: false, internet_access_enabled: false,
    role_id: 'role-fde', role_name: 'fde', is_admin: false, fde_name: 'alice', status: 'active',
    locale: 'zh-CN', supervisor_id: null,
  };
  const { calls, pool } = recordingPool((sql, params) => {
    if (/FOR UPDATE OF users/.test(sql)) return { rows: [{ ...CURRENT }] };
    if (/SELECT id, supervisor_id[\s\S]{0,20}FROM users/.test(sql)) {
      // PR #1401 评审 nit：不再拿 SQL 谓词把 service 行滤成「不存在」，而是把它 SELECT 出来再判。
      // fake **按 SQL 说的做**：行存在、account_type='service'（锁与 40P01 翻译一字不动）。
      assert.ok(!/account_type\s*=\s*'human'/.test(sql), '上级查表不再用 account_type 谓词（报错得指名真因）');
      assert.match(sql, /SELECT id, supervisor_id, account_type FROM users/);
      assert.match(sql, /FOR UPDATE/, '锁一字不动');
      return { rows: [{ id: params[0], supervisor_id: null, account_type: 'service' }] };
    }
    return { rows: [] };
  });
  await assert.rejects(
    updateUser(pool, TARGET, { supervisor_id: SUP }, { actorId: 'admin-1', config: {}, log: { warn() {} } }),
    (e) => e instanceof AdminError && e.code === 'validation_failed' && e.httpStatus === 400
      && e.details?.field === 'supervisor_id' && /不是人类账号/.test(e.message),
  );
  assert.ok(calls.some((c) => /SELECT id, supervisor_id[\s\S]{0,20}FROM users/.test(c.sql) && c.params?.[0] === SUP));
});

// ---------------------------------------------------------------------------
// ④ reviewer 角色：非 admin + 评审工具面
// ---------------------------------------------------------------------------
test('ensureReviewerRole: 建出 is_admin=false；reviewerToolAllowed 钉评审/预检工具面', async () => {
  const { calls, pool } = recordingPool((sql) => {
    if (/SELECT id, name, is_admin FROM roles WHERE name = \$1/.test(sql)) return { rows: [] };
    if (/INSERT INTO roles/.test(sql)) return { rows: [{ id: 'role-rev', name: REVIEWER_ROLE_NAME, is_admin: false }] };
    return { rows: [] };
  });
  const role = await ensureReviewerRole(pool);
  assert.equal(role.name, REVIEWER_ROLE_NAME);
  assert.equal(role.is_admin, false, '评审红线：reviewer 角色恒非管理员');
  assert.match(calls.find((c) => /INSERT INTO roles/.test(c.sql)).sql, /is_admin[\s\S]*VALUES \(\$1, \$2, \$3, false\)/);

  assert.equal(isReviewerOnlyRole('reviewer'), true);
  assert.equal(isReviewerOnlyRole('admin'), false);
  assert.equal(reviewerToolAllowed('reviewer', 'evaluation.submit'), true);
  assert.equal(reviewerToolAllowed('reviewer', 'docs.update'), false, 'docs 对 reviewer 只读：无 docs.update');
  assert.equal(reviewerToolAllowed('fde', 'docs.update'), true, '非 reviewer 不受本判据限制');
  assert.ok(REVIEWER_TOOL_SURFACE.includes('evaluation.submit') && !REVIEWER_TOOL_SURFACE.includes('docs.update'));
});

// ---------------------------------------------------------------------------
// ⑤ auth.js：登录/会话读表全部按 account_type 拦 service（形状断言）
// ---------------------------------------------------------------------------
test('auth.js 八条登录/会话读表 SQL 均含 account_type = human（0 行 ⇒ 各函数的既有拒绝形状不变）', async () => {
  const shapes = [];
  const pool = { query: async (sql) => { shapes.push(sql); return { rows: [] }; } };
  // 0 行 ⇒ 每条路径都必须走自己的「拒绝」返回（服务账号被谓词滤掉后正是这个形状）。
  assert.deepEqual(await auth.authenticate(pool, 'svc', 'Passw0rd!x'), { ok: false, reason: 'invalid_credentials' });
  assert.equal(await auth.loadLoginCandidate(pool, 'svc'), null);
  assert.equal(await auth.loadLoginPolicyState(pool, TARGET), null);
  assert.deepEqual(await auth.verifyTotpForUser(pool, TARGET, '123456'), { ok: false, reason: 'totp_invalid' });
  assert.equal(await auth.loadActiveUser(pool, TARGET), null);
  assert.equal(await auth.findSessionUser(pool, 'sess-token-x'), null);
  // PR #1401 建议 3：另外两条也钉上——`hasTotpEnrollment`（第二步要不要验 TOTP）与 `createSession`
  // （**发会话**那一刀，`INSERT … SELECT` 的 WHERE）。漏一条就等于给服务账号留一条能签会话的旁路。
  assert.equal(await auth.hasTotpEnrollment(pool, TARGET), false);
  assert.equal(await auth.createSession(pool, TARGET, { expectedAuthEpoch: 0, expectedAuthPolicyEpoch: 0 }), null);
  assert.equal(shapes.length, 8, '八条读表必须各查询一次（缺一条=形状断言漏钉）');
  for (const sql of shapes) {
    assert.match(sql, /account_type\s*=\s*'human'/, `登录/会话读表必须排除 service：${sql.slice(0, 80)}…`);
  }
});

// ---------------------------------------------------------------------------
// ⑥ PR #1401 BLOCKER 1：service 账号必须**改得动**（旧代码连停用都 400）
// ---------------------------------------------------------------------------
const SERVICE_ROW = {
  id: TARGET, login: 'reviewer-bot', display_name: 'Reviewer Bot', email: 'svc@example.com',
  mail_otp_enabled: false, file_upload_enabled: false, totp_login_enabled: false,
  password_login_enabled: false, must_change_password: false, has_totp_enrollment: false,
  internet_access_enabled: false, role_id: 'role-rev', role_name: REVIEWER_ROLE_NAME, is_admin: false,
  fde_name: null, status: 'active', locale: 'zh-CN', supervisor_id: null, account_type: 'service',
};

function servicePool(over = {}) {
  return recordingPool((sql, params) => {
    if (/FOR UPDATE OF users/.test(sql)) return { rows: [{ ...SERVICE_ROW, ...(over.current ?? {}) }] };
    if (/WITH updated AS/.test(sql)) {
      // fake **按 SQL 说的做**：把 `col = $n` 的赋值真的落到返回行上（漏写赋值 ⇒ 行不变 ⇒ 本用例会红）。
      const row = { ...SERVICE_ROW, created_at: new Date(), last_activity_at: null, last_login_at: null, totp_enabled: false };
      for (const m of sql.matchAll(/([a-z_]+) = \$(\d+)/g)) {
        const value = params[Number(m[2]) - 1];
        row[m[1]] = m[1] === 'disabled_at' ? (row.status === 'disabled' ? new Date() : null) : value;
      }
      if (row.status === 'disabled') row.disabled_at = new Date();
      return { rows: [{ ...row, ...(over.updated ?? {}) }] };
    }
    return { rows: [] };
  });
}

test('updateUser: PATCH service 账号的 display_name / status 能成功（BLOCKER 1——三开关恒 false 不再触发「至少一种认证方式」）', async () => {
  // ① 改名
  const a = servicePool();
  const renamed = await updateUser(a.pool, TARGET, { display_name: '评审机器人' }, { actorId: 'admin-1', config: {}, log: { warn() {} } });
  assert.equal(renamed.user.display_name, '评审机器人');
  assert.ok(a.calls.some((c) => /UPDATE users SET/.test(c.sql) && /display_name/.test(c.sql)), '必须真发那条 UPDATE');
  // ② 停用（`status` 走 disabled 分支：会挂 lastAdminGuard 之外的 status/disabled_at 赋值）
  const b = servicePool();
  const disabled = await updateUser(b.pool, TARGET, { status: 'disabled' }, { actorId: 'admin-1', config: {}, log: { warn() {} } });
  assert.equal(disabled.user.status, 'disabled');
  assert.ok(b.calls.some((c) => /status = \$/.test(c.sql) && /disabled_at/.test(c.sql)));
  // ③ 锁内 SELECT 必须读 account_type（缺这一列 ⇒ 反向闸与放行判据双双失效）
  for (const d of [a, b]) {
    const locked = d.calls.find((c) => /FOR UPDATE OF users/.test(c.sql));
    assert.match(locked.sql, /users\.account_type/, '锁内 SELECT 必须把 account_type 读进来');
  }
});

test('updateUser: service 账号被 PATCH 开任一登录开关 ⇒ 400（反向闸守住「三开关恒 false」不变量）', async () => {
  for (const field of ['password_login_enabled', 'totp_login_enabled', 'mail_otp_enabled']) {
    const { pool } = servicePool();
    await assert.rejects(
      updateUser(pool, TARGET, { [field]: true }, { actorId: 'admin-1', config: {}, log: { warn() {} } }),
      (e) => e instanceof AdminError && e.code === 'validation_failed' && e.httpStatus === 400
        && e.details?.field === field && e.details?.account_type === 'service',
      `${field} 置 true 必须 400`,
    );
  }
  // 置 false 是无害幂等写（值本来就 false）⇒ 不拦。
  const { pool } = servicePool();
  const out = await updateUser(pool, TARGET, { password_login_enabled: false }, { actorId: 'admin-1', config: {}, log: { warn() {} } });
  assert.equal(out.user.login, 'reviewer-bot');
});

// ---------------------------------------------------------------------------
// ⑦ PR #1401 建议 2：ensureReviewerRole 的回落分支也要过红线 + 建角色要留痕
// ---------------------------------------------------------------------------
test('ensureReviewerRole: ON CONFLICT 回落的那一行是 admin 角色也要拒（同名静默升权）；建了行就记 admin.role_created', async () => {
  // 入口 SELECT 空（并发窗口）⇒ INSERT 无 RETURNING（ON CONFLICT DO NOTHING）⇒ 回落 SELECT 拿到 is_admin=true。
  const d = recordingPool((sql) => {
    if (/^INSERT INTO roles/.test(sql.trim())) return { rows: [] };
    if (/SELECT id, name, is_admin FROM roles WHERE name = \$1/.test(sql)) {
      return { rows: [{ id: 'role-admin-x', name: REVIEWER_ROLE_NAME, is_admin: true }] };
    }
    return { rows: [] };
  });
  await assert.rejects(
    ensureReviewerRole(d.pool),
    (e) => e instanceof AdminError && e.code === 'role_admin_not_allowed',
    '回落分支漏检 is_admin 就等于把服务账号挂到同名管理员角色上（静默升权）',
  );

  // 真建了行 ⇒ 同一条 client 上记 `admin.role_created`（与 createRole 同口径，审计失败即回滚）。
  const created = recordingPool((sql) => {
    if (/^SELECT id, name, is_admin FROM roles/.test(sql.trim())) return { rows: [] };
    if (/^INSERT INTO roles/.test(sql.trim())) return { rows: [{ id: 'role-rev', name: REVIEWER_ROLE_NAME, is_admin: false }] };
    return { rows: [] };
  });
  const role = await ensureReviewerRole(created.pool, { actorId: 'admin-1' });
  assert.equal(role.id, 'role-rev');
  const audit = created.calls.find((c) => /INSERT INTO audit_log/.test(c.sql));
  assert.ok(audit, '建了角色行必须留一行审计');
  assert.equal(audit.params[1], 'admin.role_created', '复用已登记动作，不另登记新动作');
  assert.equal(audit.params[0], 'admin-1', 'actorId 必须落账（谁建的 reviewer 角色）');
  assert.deepEqual(JSON.parse(audit.params[3]).is_admin, false);

  // 存量行（一条都没建）⇒ 零审计（无事可记）。
  const untouched = recordingPool((sql) => {
    if (/^SELECT id, name, is_admin FROM roles/.test(sql.trim())) return { rows: [{ id: 'role-rev', name: REVIEWER_ROLE_NAME, is_admin: false }] };
    return { rows: [] };
  });
  await ensureReviewerRole(untouched.pool, { actorId: 'admin-1' });
  assert.ok(!untouched.calls.some((c) => /INSERT INTO audit_log/.test(c.sql)), '没建行就不留痕');
});

// ---------------------------------------------------------------------------
// ⑧ PR #1401 建议 4：口令重置 / TOTP 绑定与清除对 service 账号 400
// ---------------------------------------------------------------------------
test('resetUserPassword / enrollUserTotp / resetUserTotp：service 账号一律 400（否则等于把登录开关拨开）', async () => {
  const admin = await import('../src/admin.js');
  const svcPool = () => recordingPool((sql) => {
    if (/^SELECT account_type FROM users WHERE id = \$1/.test(sql.trim())) return { rows: [{ account_type: 'service' }] };
    return { rows: [] };
  });
  for (const [name, run] of [
    ['resetUserPassword', (p) => admin.resetUserPassword(p, TARGET, 'NewPassw0rd!x', { actorId: 'admin-1' })],
    ['enrollUserTotp', (p) => admin.enrollUserTotp(p, TARGET, { actorId: 'admin-1' })],
    ['resetUserTotp', (p) => admin.resetUserTotp(p, TARGET, { actorId: 'admin-1' })],
  ]) {
    const d = svcPool();
    await assert.rejects(
      run(d.pool),
      (e) => e instanceof AdminError && e.code === 'validation_failed' && e.httpStatus === 400
        && e.details?.account_type === 'service',
      `${name} 不得给 service 账号开凭据`,
    );
    assert.ok(!d.calls.some((c) => /UPDATE users/.test(c.sql)), `${name} 必须在写库之前就拒`);
  }
});

// ---------------------------------------------------------------------------
// ⑨ PR #1401 建议 5：API 令牌的两条认证查表都限定 human（评审容器只走 /api/internal/*）
// ---------------------------------------------------------------------------
test('api-tokens: findActiveByToken / findActiveTokenForRouting 的 SQL 都含 u.account_type = human（0 行 ⇒ null）', async () => {
  const shapes = [];
  const pool = { query: async (sql) => { shapes.push(sql); return { rows: [] }; } };
  assert.equal(await apiTokens.findActiveByToken(pool, 'tok-x'), null);
  assert.equal(await apiTokens.findActiveTokenForRouting(pool, 'tok-x'), null);
  assert.equal(shapes.length, 2);
  for (const sql of shapes) assert.match(sql, /u\.account_type\s*=\s*'human'/, sql.slice(0, 60));
});

// ---------------------------------------------------------------------------
// ⑩ PR #1401 BLOCKER 2：HTTP 创建端点必须能把 service 建出来（且不 enqueue onboarding）
// ---------------------------------------------------------------------------
test('POST /api/admin/users account_type=service ⇒ createUser 收到 service、落 service 行、不查 git_hosts、不入开户队列', async () => {
  const admin = {
    id: 'a0000000-0000-4000-8000-000000000001', login: 'admin', display_name: 'Admin',
    role: 'admin', fde_name: null, auth_source: 'local', status: 'active',
  };
  const pool = new ServiceCreateHttpPool({ users: [admin] });
  pool.sessions.push({
    id: 'svc-create-session', user_id: admin.id, token_hash: auth.hashToken('svc-create-token'),
    created_at: new Date(), expires_at: new Date(Date.now() + 3_600_000), last_seen_at: new Date(), revoked_at: null,
  });
  const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-svc-create-'));
  // LLM 目录用最小假网关（人类腿要过 `validateFdeLlmSelection`），并**计数**：service 分支一次都不该查它。
  const llmCalls = { n: 0 };
  const llmGateway = {
    async listCredentials() { llmCalls.n += 1; return { credentials: [{ credential_name: 'mock-provider', credential_info: { credential_name: 'mock-provider' } }] }; },
    async listModels() {
      llmCalls.n += 1;
      return { data: [{ model_name: 'mock-chat', litellm_params: { litellm_credential_name: 'mock-provider' },
        model_info: { id: 'mock-main', type: 'text', tool_calling: true,
          input_cost_per_token: 0.000001, output_cost_per_token: 0.000002,
          cache_read_input_token_cost: 0.0000001, cache_creation_input_token_cost: 0 } }] };
    },
  };
  const server = createServer({ pool, config: svcConfig(staticDir), llmGateway });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'fde_session_dev=svc-create-token' },
      body: JSON.stringify({ login: 'reviewer-bot', email: 'svc@example.test', display_name: 'Reviewer Bot', account_type: 'service' }),
    });
    assert.equal(response.status, 201, JSON.stringify(await response.clone().json().catch(() => null)));
    const body = await response.json();
    assert.equal(body.onboarding, null, 'service 账号无容器形态 ⇒ 响应里 onboarding 为 null');
    assert.equal(pool.users.length, 2, '只多出一个用户行');
    assert.equal(pool.users[1].account_type, 'service', 'INSERT 必须把 account_type 落库');
    assert.deepEqual([pool.users[1].password_login_enabled, pool.users[1].totp_login_enabled, pool.users[1].mail_otp_enabled], [false, false, false]);
    assert.equal(pool.gitHostQueries, 0, 'service 分支不得查 git_hosts');
    assert.equal(pool.onboardingInserts, 0, 'service 分支不得 enqueue onboarding');
    const auditActions = pool.audit.map((a) => a.action);
    assert.ok(auditActions.includes('admin.user_created'), '建号审计照旧（同事务）');
    // 缺省角色 reviewer 是**本次现建的行** ⇒ 建议 2 的那条 `admin.role_created` 也必须落账（同一假池）。
    assert.ok(auditActions.includes('admin.role_created'), 'service 缺省角色建行要留痕');

    // 人类腿逐字不变：缺 git_host_id 仍 400（回归钉）。
    const human = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'fde_session_dev=svc-create-token' },
      body: JSON.stringify({
        login: 'human-1', email: 'h1@example.test', password: 'Passw0rd!xyz',
        fde_name: 'human-1', llm: { provider_id: 'mock-provider', main_model_id: 'mock-main' },
      }),
    });
    assert.equal(human.status, 400);
    assert.equal((await human.json()).error.details.field, 'git_host_id');

    // service **不给** git_host_id ⇒ 不查；但给了就必须形状合法且真实存在（默默咽掉笔误 = 半个洞）。
    const svcBadHost = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'fde_session_dev=svc-create-token' },
      body: JSON.stringify({ login: 'bot-3', email: 'b3@example.test', account_type: 'service', git_host_id: 'not-a-uuid' }),
    });
    assert.equal(svcBadHost.status, 400);
    assert.equal((await svcBadHost.json()).error.details.field, 'git_host_id', 'service 也不能把畸形 UUID 送到 SQL 里（PG 会 22P02 ⇒ 500）');

    // 非法 account_type ⇒ 400 且点名 account_type（不静默降级成 human）。
    const bad = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'fde_session_dev=svc-create-token' },
      body: JSON.stringify({ login: 'bot-2', email: 'b2@example.test', account_type: 'machine' }),
    });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.details.field, 'account_type');
  } finally {
    await new Promise((res) => server.close(res));
    fs.rmSync(staticDir, { recursive: true, maxRetries: 3 });
  }
});

// ---------------------------------------------------------------------------
// ⑪ PR #1401 BLOCKER 2：CLI `create-user --account-type`
// ---------------------------------------------------------------------------
test('cli create-user: --account-type 解析（service 认、缺省 human、非法值 null ⇒ 调用方 exit 2）', () => {
  assert.equal(normalizeCliAccountType('service'), 'service');
  assert.equal(normalizeCliAccountType('human'), 'human');
  assert.equal(normalizeCliAccountType(undefined), 'human', '不传 ⇒ human（存量脚本零变化）');
  assert.equal(normalizeCliAccountType(''), 'human');
  assert.equal(normalizeCliAccountType('Service'), null, '大小写陷阱不静默降级');
  assert.equal(normalizeCliAccountType('machine'), null);
  // CLI 必须把这个选项注册进 parseArgs，否则 `--account-type service` 会当场 unknown option。
  const cli = fs.readFileSync(new URL('../src/cli.js', import.meta.url), 'utf8');
  assert.match(cli, /'account-type':\s*\{\s*type: 'string'\s*\}/);
  assert.match(cli, /normalizeCliAccountType\(values\['account-type'\]\)/);
});
