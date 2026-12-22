// HTTP 层集成测试（无真实 DB）：createServer + FakePool，覆盖两步登录、畸形 hash 401、
// 限流 429、413 信封、Content-Type 400、字段上限、静态路径穿越、滚动续期、旧路径 307。
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createServer } from '../src/http.js';
import { corsDenyHeaders } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import * as auth from '../src/auth.js';
import { hashToken } from '../src/auth.js';
import * as totp from '../src/totp.js';
import { FakePool } from './fake-pool.js';
import {
  invalidatePendingTokenTtlCache,
  invalidateMaxPasswordLengthCache,
} from '../src/runtime-settings.js';

// ---- 夹具生命周期（#880）：谁建谁收尾，不靠进程退出 ----
// 本文件每个 mkdtemp 建的 /tmp 目录都进 tmpDirs，afterEach 逐格 rm（**不带 force**：rm 失败当场红，
// 不拿「尽力了」冒充清干净）。`scripts/check-tmp-hygiene.mjs` 数的是这些名字在 `/tmp` 的新增。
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

const TEST_GIT_HOST_ID = 'c0000000-0000-4000-8000-000000000011';
const TEST_LLM = { provider_id: 'mock-provider', main_model_id: 'mock-main' };

function createTestLlmGateway({ unavailable = false } = {}) {
  return {
    async listCredentials() {
      if (unavailable) throw new Error('catalog secret must not be returned');
      return { credentials: [{ credential_name: 'mock-provider', credential_info: { credential_name: 'mock-provider' } }] };
    },
    async listModels() {
      if (unavailable) throw new Error('catalog secret must not be returned');
      return {
        data: [{
          model_name: 'mock-chat',
          litellm_params: { litellm_credential_name: 'mock-provider' },
          // issue #1174：四价齐全（这里走内置价目表命中的形状）才可被绑定；缺任一 cache 价 ⇒ 400。
          model_info: {
            id: 'mock-main', type: 'text', tool_calling: true,
            input_cost_per_token: 0.000001, output_cost_per_token: 0.000002,
            cache_read_input_token_cost: 0.0000001, cache_creation_input_token_cost: 0,
          },
        }],
      };
    },
  };
}

async function startServer({ users = [], overrides = {}, pool: customPool, llmGateway = createTestLlmGateway() } = {}) {
  const staticDir = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'station-static-')));
  fs.writeFileSync(path.join(staticDir, 'index.html'), 'SECRET_INDEX');
  // issue #61 P2：Vue SPA dist 由 Docker 注入 staticDir/app/（见 portal/Dockerfile），/ 翻转后服务它。
  fs.mkdirSync(path.join(staticDir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'app', 'index.html'), 'SECRET_VUE_INDEX');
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
    ...overrides,
  };
  const pool = customPool || new FakePool({ users });
  const server = createServer({ pool, config, llmGateway });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    server,
    pool,
    config,
    base,
    staticDir,
    close: () => new Promise((res) => server.close(res)),
  };
}

class TotpEnrollHttpPool extends FakePool {
  async query(sql, params = []) {
    if (sql.includes('WITH target AS') && sql.includes('UPDATE users SET totp_secret = $2')) {
      const [userId, secret] = params;
      const user = this.users.find((row) => row.id === userId);
      if (!user) return { rows: [] };
      user.totp_secret = secret;
      user.last_totp_step = null;
      for (const session of this.sessions) {
        if (session.user_id === userId && session.revoked_at === null) session.revoked_at = new Date();
      }
      return {
        rows: [{
          id: user.id, login: user.login, display_name: user.display_name, role: user.role,
          fde_name: user.fde_name ?? null, auth_source: user.auth_source, status: user.status,
          created_at: user.created_at ?? new Date(), totp_enabled: true,
        }],
      };
    }
    return super.query(sql, params);
  }
}

class AdminCreateHttpPool extends FakePool {
  constructor(options) {
    super(options);
    this.createdTotpSecrets = [];
    this.gitHosts = [{ id: TEST_GIT_HOST_ID, provider: 'gitea', enabled: true }];
    this.onboardings = [];
    this.gitAccounts = [];
  }

  async query(sql, params = []) {
    if (sql.includes('SELECT id, provider, enabled FROM git_hosts WHERE id')) {
      return { rows: this.gitHosts.filter((host) => host.id === params[0]) };
    }
    // #1011：占用预检在 SQL 侧走 `lower(email) = lower($1)` ⇒ 假库也按小写比（NULL 不参与）。
    // 不改这一条，“换个大小写算不算撞”在单测里永远测不出来（不报错，只是恒不撞）。
    if (sql.includes('SELECT 1 FROM users WHERE lower(email) = lower($1)')) {
      const needle = String(params[0] ?? '').toLowerCase();
      return { rows: this.users
        .filter((user) => typeof user.email === 'string' && user.email.toLowerCase() === needle)
        .map(() => ({ '?column?': 1 })) };
    }
    if (sql.includes('INSERT INTO fde_onboarding')) {
      const [fdeId, steps] = params;
      this.onboardings.push({ fde_id: fdeId, state: 'pending', steps: JSON.parse(steps), last_error: null });
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO fde_git_accounts')) {
      this.gitAccounts.push({ fde_id: params[0], git_host_id: params[1] });
      return { rows: [] };
    }
    // 切片 1（迁移 0064）：`createUser` 的 INSERT 现在写 `role_id`（不再写 `role` 旧枚举）。
    if (sql.includes('INSERT INTO users (login, email, display_name, role_id, auth_source, status, password_hash, totp_secret, fde_name')) {
      const [login, email, displayName, roleId, passwordHash, totpSecret, fdeName] = params;
      this.createdTotpSecrets.push(totpSecret);
      const row = {
        id: `created-${this.createdTotpSecrets.length}`,
        login,
        email,
        display_name: displayName,
        role_id: roleId,
        fde_name: fdeName,
        auth_source: 'local',
        status: 'active',
        password_hash: passwordHash,
        totp_secret: totpSecret,
        created_at: new Date(),
      };
      this.users.push(row);
      const role = this.roleFields(row);
      return {
        rows: [{
          id: row.id, login: row.login, display_name: row.display_name, role: role.role_name,
          role_id: role.role_id, role_name: role.role_name, is_admin: role.is_admin,
          fde_name: row.fde_name, auth_source: row.auth_source, status: row.status,
          created_at: row.created_at, totp_enabled: row.totp_secret !== null,
        }],
      };
    }
    return super.query(sql, params);
  }

  async connect() {
    return { query: (sql, params) => this.query(sql, params), release() {} };
  }
}

test('admin 创建用户路由：仅布尔 true 启用 TOTP，其它值关闭', async () => {
  const admin = {
    id: 'a0000000-0000-4000-8000-000000000001', login: 'admin', display_name: 'Admin',
    role: 'admin', fde_name: null, auth_source: 'local', status: 'active',
  };
  const pool = new AdminCreateHttpPool({ users: [admin] });
  const now = new Date();
  pool.sessions.push({
    id: 'admin-create-session', user_id: admin.id, token_hash: auth.hashToken('admin-create-token'),
    created_at: now, expires_at: new Date(Date.now() + 3_600_000), last_seen_at: now, revoked_at: null,
  });
  const s = await startServer({ pool });
  const headers = { 'content-type': 'application/json', cookie: 'fde_session_dev=admin-create-token' };
  try {
    const enabled = await fetch(`${s.base}/api/admin/users`, {
      method: 'POST', headers,
      body: JSON.stringify({
        login: 'totp-user', password: 'secret-pass-1', email: 'totp-user@example.test',
        fde_name: 'totp-user', git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM, totp_enabled: true,
      }),
    });
    assert.equal(enabled.status, 201);
    const enabledBody = await enabled.json();
    assert.equal(enabledBody.user.totp_enabled, true);
    assert.deepEqual(enabledBody.onboarding, {
      state: 'pending', step: 'provision', error: null, llm_binding: { state: 'pending', error: null },
    });
    assert.deepEqual(pool.onboardings[0].steps, {
      provision: { state: 'pending' },
      materialize: { state: 'pending' },
      'llm-binding': {
        state: 'pending',
        models: { ...TEST_LLM, embedding_model_id: null, vision_model_id: null },
      },
    });
    assert.notEqual(pool.createdTotpSecrets[0], null, 'boolean true 经路由透传并创建种子');
    assert.equal(typeof enabledBody.totp_uri, 'string');

    const invalid = await fetch(`${s.base}/api/admin/users`, {
      method: 'POST', headers,
      body: JSON.stringify({
        login: 'password-only', password: 'secret-pass-1', email: 'password-only@example.test',
        fde_name: 'password-only', git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM, totp_enabled: 'true',
      }),
    });
    assert.equal(invalid.status, 201);
    const invalidBody = await invalid.json();
    assert.equal(invalidBody.user.totp_enabled, false);
    assert.equal(pool.createdTotpSecrets[1], null, '非布尔值按 false 处理');
    assert.ok(!Object.hasOwn(invalidBody, 'totp_secret') && !Object.hasOwn(invalidBody, 'totp_uri'));
  } finally {
    await s.close();
  }
});

test('admin 创建用户路由：LLM provider 和模型必填且必须存在于 LiteLLM 目录；目录不可达时 fail-closed', async () => {
  const admin = {
    id: 'a0000000-0000-4000-8000-000000000001', login: 'admin', display_name: 'Admin',
    role: 'admin', fde_name: null, auth_source: 'local', status: 'active',
  };
  const pool = new AdminCreateHttpPool({ users: [admin] });
  pool.sessions.push({
    id: 'admin-create-session', user_id: admin.id, token_hash: auth.hashToken('admin-create-token'),
    created_at: new Date(), expires_at: new Date(Date.now() + 3_600_000), last_seen_at: new Date(), revoked_at: null,
  });
  const s = await startServer({ pool });
  const headers = { 'content-type': 'application/json', cookie: 'fde_session_dev=admin-create-token' };
  const post = (body) => fetch(`${s.base}/api/admin/users`, {
    method: 'POST', headers,
    body: JSON.stringify({
      login: 'no-llm-user', password: 'secret-pass-1', email: 'no-llm-user@example.test',
      fde_name: 'no-llm-user', git_host_id: TEST_GIT_HOST_ID, ...body,
    }),
  });
  try {
    let response = await post({});
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.details.field, 'llm.provider_id');

    response = await post({ llm: null });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.details.field, 'llm');

    response = await post({ llm: { provider_id: 'mock-provider', main_model_id: '   ' } });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.details.field, 'llm.main_model_id');

    response = await post({ llm: { provider_id: 'mock-provider', main_model_id: '' } });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.details.field, 'llm.main_model_id');

    response = await post({ llm: { provider_id: 'missing-provider', main_model_id: 'mock-main' } });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.details.field, 'llm.provider_id');

    response = await post({ llm: { provider_id: 'mock-provider', main_model_id: 'missing-model' } });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.details.field, 'llm.main_model_id');
    assert.equal(pool.users.length, 1, 'invalid selections never create the user');
  } finally {
    await s.close();
  }

  const unavailablePool = new AdminCreateHttpPool({ users: [admin] });
  unavailablePool.sessions.push({
    id: 'admin-create-session', user_id: admin.id, token_hash: auth.hashToken('admin-create-token'),
    created_at: new Date(), expires_at: new Date(Date.now() + 3_600_000), last_seen_at: new Date(), revoked_at: null,
  });
  const unavailable = await startServer({
    pool: unavailablePool,
    llmGateway: createTestLlmGateway({ unavailable: true }),
  });
  try {
    const response = await fetch(`${unavailable.base}/api/admin/users`, {
      method: 'POST', headers,
      body: JSON.stringify({
        login: 'unavailable-user', password: 'secret-pass-1', email: 'unavailable@example.test',
        fde_name: 'unavailable-user', git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
      }),
    });
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.error.code, 'llm_catalog_unavailable');
    assert.match(body.error.message, /enable or repair|启用或修复/i);
    assert.ok(!JSON.stringify(body).includes('catalog secret'));
    assert.equal(unavailablePool.users.length, 1, 'catalog failure never creates the user');
  } finally {
    await unavailable.close();
  }
});

test('admin 建用户路由：缺少开户必填字段返回 400', async () => {
  const admin = {
    id: 'a0000000-0000-4000-8000-000000000001', login: 'admin', display_name: 'Admin',
    role: 'admin', fde_name: null, auth_source: 'local', status: 'active',
  };
  const pool = new AdminCreateHttpPool({ users: [admin] });
  pool.sessions.push({
    id: 'admin-create-session', user_id: admin.id, token_hash: auth.hashToken('admin-create-token'),
    created_at: new Date(), expires_at: new Date(Date.now() + 3_600_000), last_seen_at: new Date(), revoked_at: null,
  });
  const s = await startServer({ pool });
  try {
    const response = await fetch(`${s.base}/api/admin/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'fde_session_dev=admin-create-token' },
      body: JSON.stringify({
        login: 'missing-email', password: 'secret-pass-1', fde_name: 'missing-email',
        git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
      }),
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.details.field, 'email');
    assert.equal(pool.users.some((user) => user.login === 'missing-email'), false);
  } finally {
    await s.close();
  }
});

test('admin 建用户路由：拒绝停用或 Azure Git host 且不插入用户', async () => {
  const admin = {
    id: 'a0000000-0000-4000-8000-000000000001', login: 'admin', display_name: 'Admin',
    role: 'admin', fde_name: null, auth_source: 'local', status: 'active',
  };
  const pool = new AdminCreateHttpPool({ users: [admin] });
  pool.sessions.push({
    id: 'admin-create-session', user_id: admin.id, token_hash: auth.hashToken('admin-create-token'),
    created_at: new Date(), expires_at: new Date(Date.now() + 3_600_000), last_seen_at: new Date(), revoked_at: null,
  });
  const s = await startServer({ pool });
  try {
    const postUser = () => fetch(`${s.base}/api/admin/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: 'fde_session_dev=admin-create-token' },
      body: JSON.stringify({
        login: 'not-created', password: 'secret-pass-1', email: 'not-created@example.test',
        fde_name: 'not-created', git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
      }),
    });
    pool.gitHosts[0].enabled = false;
    let response = await postUser();
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.details.field, 'git_host_id');
    assert.equal(pool.users.length, 1);

    pool.gitHosts[0].enabled = true;
    pool.gitHosts[0].provider = 'azure';
    response = await postUser();
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.details.field, 'git_host_id');
    assert.equal(pool.users.length, 1);
  } finally {
    await s.close();
  }
});

test('admin TOTP 补绑路由：仅 admin POST；其它方法 405，缺失用户 404', async () => {
  const admin = {
    id: 'a0000000-0000-4000-8000-000000000001', login: 'admin', display_name: 'Admin',
    role: 'admin', fde_name: null, auth_source: 'local', status: 'active',
  };
  const fde = {
    id: 'b0000000-0000-4000-8000-000000000002', login: 'alice', display_name: 'Alice',
    role: 'fde', fde_name: 'alice', auth_source: 'local', status: 'active',
  };
  const pool = new TotpEnrollHttpPool({ users: [admin, fde] });
  const now = new Date();
  for (const [user, token] of [[admin, 'admin-enroll-token'], [fde, 'fde-enroll-token']]) {
    pool.sessions.push({
      id: `session-${user.login}`, user_id: user.id, token_hash: auth.hashToken(token),
      created_at: now, expires_at: new Date(Date.now() + 3_600_000),
      last_seen_at: now, revoked_at: null,
    });
  }
  const s = await startServer({ pool });
  const adminCookie = 'fde_session_dev=admin-enroll-token';
  const fdeCookie = 'fde_session_dev=fde-enroll-token';
  const userId = admin.id;
  try {
    const wrongMethod = await fetch(`${s.base}/api/admin/users/${userId}/totp-enroll`, {
      headers: { cookie: adminCookie },
    });
    assert.equal(wrongMethod.status, 405);
    assert.equal((await wrongMethod.json()).error.code, 'method_not_allowed');

    const missing = await fetch(`${s.base}/api/admin/users/c0000000-0000-4000-8000-000000000003/totp-enroll`, {
      method: 'POST', headers: { cookie: adminCookie },
    });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, 'not_found');

    const anonymous = await fetch(`${s.base}/api/admin/users/${userId}/totp-enroll`, { method: 'POST' });
    assert.equal(anonymous.status, 401);

    const forbidden = await fetch(`${s.base}/api/admin/users/${userId}/totp-enroll`, {
      method: 'POST', headers: { cookie: fdeCookie },
    });
    assert.equal(forbidden.status, 403);
    assert.equal((await forbidden.json()).error.code, 'forbidden');
  } finally {
    await s.close();
  }
});

test('P5：POST /api/projects → 410 project_api_retired（项目注册制退役，写端点不再进 projects.js）', async () => {
  const user = {
    id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice',
    auth_source: 'local', status: 'active',
  };
  const pool = new FakePool({ users: [user] });
  pool.sessions.push({
    id: 's1', user_id: user.id, token_hash: auth.hashToken('tok'),
    created_at: new Date(), expires_at: new Date(Date.now() + 3600000), last_seen_at: new Date(), revoked_at: null,
  });
  const s = await startServer({ pool });
  try {
    const response = await fetch(`${s.base}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: 'fde_session_dev=tok' },
      body: JSON.stringify({ name: 'proj1', repo_url: 123 }),
    });
    assert.equal(response.status, 410);
    const body = await response.json();
    assert.equal(body.error.code, 'project_api_retired');
  } finally {
    await s.close();
  }
});

test('P5：PATCH/DELETE /api/projects/:id 与 GET .../ports → 410 project_api_retired（留档只读）', async () => {
  const user = {
    id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice',
    auth_source: 'local', status: 'active',
  };
  const pool = new FakePool({ users: [user] });
  pool.sessions.push({
    id: 's1', user_id: user.id, token_hash: auth.hashToken('tok'),
    created_at: new Date(), expires_at: new Date(Date.now() + 3600000), last_seen_at: new Date(), revoked_at: null,
  });
  const s = await startServer({ pool });
  try {
    for (const [method, path] of [
      ['PATCH', '/api/projects/p1'],
      ['DELETE', '/api/projects/p1'],
      ['GET', '/api/projects/p1/ports'],
    ]) {
      const r = await fetch(`${s.base}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', Cookie: 'fde_session_dev=tok' },
        body: method === 'GET' ? undefined : JSON.stringify({ name: 'x' }),
      });
      assert.equal(r.status, 410, `${method} ${path} → 410`);
      const body = await r.json();
      assert.equal(body.error.code, 'project_api_retired');
    }
  } finally {
    await s.close();
  }
});

test('两步登录：口令正确仅返回 pending_token（不发 cookie），TOTP 通过才发 cookie', async () => {
  const password = 'correct horse battery staple';
  const totpSecret = totp.generateSecret(20);
  const user = {
    id: 'u1', login: 'alice', display_name: 'Alice', role: 'admin', fde_name: null,
    auth_source: 'local', status: 'active',
    password_hash: await auth.hashPassword(password),
    totp_secret: totpSecret, last_totp_step: null,
  };
  const s = await startServer({ users: [user] });
  try {
    // 第一步
    const step1 = await fetch(`${s.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'alice', password }),
    });
    assert.equal(step1.status, 200);
    const body1 = await step1.json();
    // #1214 片 1b：第一步状态一律 `pending`（合取模型；`required`/`verified` 说清进度）。
    assert.equal(body1.status, 'pending');
    assert.deepEqual(body1.required, ['password', 'totp']);
    assert.deepEqual(body1.verified, ['password']);
    assert.ok(body1.pending_token);
    assert.equal(step1.headers.get('set-cookie'), null); // 第一步不发 cookie
    // issue #50：仅口令通过（尚未完成第二因素）不得写「成功登录」审计。
    assert.equal(s.pool.audit.filter((a) => a.action === 'auth.login_success').length, 0);

    // 第二步：正确 TOTP
    const code = totp.totp(totpSecret);
    const step2 = await fetch(`${s.base}/api/auth/login/totp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pending_token: body1.pending_token, code }),
    });
    assert.equal(step2.status, 200);
    const setCookie = step2.headers.get('set-cookie');
    assert.ok(setCookie);
    assert.ok(setCookie.startsWith('fde_session_dev='));
    assert.ok(setCookie.includes('HttpOnly'));
    assert.ok(setCookie.includes('SameSite=Lax'));
    const token = setCookie.split(';')[0].split('=')[1];
    const body2 = await step2.json();
    assert.equal(body2.user.login, 'alice');

    // 已登录后可 /api/me
    const me = await fetch(`${s.base}/api/me`, { headers: { Cookie: `fde_session_dev=${token}` } });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).user.login, 'alice');

    // issue #50：TOTP 分支写一条 auth.login_success，details 不含口令/TOTP 码/session token。
    const loginAudits = s.pool.audit.filter((a) => a.action === 'auth.login_success');
    assert.equal(loginAudits.length, 1, 'TOTP 分支恰写一条成功登录审计');
    assert.equal(loginAudits[0].actor_id, 'u1');
    assert.equal(loginAudits[0].target, 'alice');
    const auditDetails = JSON.parse(loginAudits[0].details);
    // #1214 片 1b：`method` 退场，details = { login, factors, passwordless, at }。
    assert.deepEqual(Object.keys(auditDetails).sort(), ['at', 'factors', 'login', 'passwordless'], 'details 只含 login/factors/passwordless/at');
    assert.equal(auditDetails.login, 'alice');
    assert.deepEqual(auditDetails.factors, ['password', 'totp']);
    assert.equal(auditDetails.passwordless, false);
    assert.ok(!Number.isNaN(Date.parse(auditDetails.at)), 'at 是合法时间戳');
    const auditJson = JSON.stringify(loginAudits[0]);
    assert.ok(!auditJson.includes(password), '审计不含口令');
    assert.ok(!auditJson.includes(token), '审计不含 session token');
  } finally {
    await s.close();
  }
});

test('未注册 TOTP（totp_secret 为 NULL）→ step1 口令直通建会话', async () => {
  const password = 'correct horse battery staple';
  const user = {
    id: 'u1', login: 'alice', display_name: 'Alice', role: 'admin', fde_name: null,
    auth_source: 'local', status: 'active',
    password_hash: await auth.hashPassword(password),
    totp_secret: null, last_totp_step: null,
  };
  const s = await startServer({ users: [user] });
  try {
    const step1 = await fetch(`${s.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'alice', password }),
    });
    assert.equal(step1.status, 200);
    const body = await step1.json();
    assert.equal(body.status, 'authenticated');
    assert.ok(body.user);
    assert.equal(Object.hasOwn(body, 'pending_token'), false);
    assert.ok(step1.headers.get('set-cookie'));

    // issue #50：口令直通分支写一条 auth.login_success（method 区分于 TOTP 分支）。
    const loginAudits = s.pool.audit.filter((a) => a.action === 'auth.login_success');
    assert.equal(loginAudits.length, 1, '口令直通分支恰写一条成功登录审计');
    assert.equal(loginAudits[0].actor_id, 'u1');
    assert.equal(loginAudits[0].target, 'alice');
    const auditDetails = JSON.parse(loginAudits[0].details);
    // #1214 片 1b：`method` 退场，details = { login, factors, passwordless, at }。
    assert.deepEqual(Object.keys(auditDetails).sort(), ['at', 'factors', 'login', 'passwordless'], 'details 只含 login/factors/passwordless/at');
    assert.equal(auditDetails.login, 'alice');
    // 口令直通 ⇒ factors 恰为 ['password']、passwordless=false。
    assert.deepEqual(auditDetails.factors, ['password']);
    assert.equal(auditDetails.passwordless, false);
    assert.ok(!Number.isNaN(Date.parse(auditDetails.at)), 'at 是合法时间戳');
    assert.ok(!JSON.stringify(loginAudits[0]).includes(password), '审计不含口令');
  } finally {
    await s.close();
  }
});

test('未注册 TOTP（totp_secret 为空字符串）→ step1 口令直通建会话', async () => {
  const password = 'correct horse battery staple';
  const user = {
    id: 'u1', login: 'alice', display_name: 'Alice', role: 'admin', fde_name: null,
    auth_source: 'local', status: 'active',
    password_hash: await auth.hashPassword(password),
    totp_secret: '', last_totp_step: null,
  };
  const s = await startServer({ users: [user] });
  try {
    const step1 = await fetch(`${s.base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'alice', password }),
    });
    assert.equal(step1.status, 200);
    const body = await step1.json();
    assert.equal(body.status, 'authenticated');
    assert.ok(body.user);
    assert.equal(Object.hasOwn(body, 'pending_token'), false);
    assert.ok(step1.headers.get('set-cookie'));
  } finally {
    await s.close();
  }
});

test('错误 TOTP → 401 totp_invalid；pending_token 二次使用 → 401 pending_expired', async () => {
  const password = 'pw';
  const totpSecret = totp.generateSecret(20);
  const user = {
    id: 'u1', login: 'alice', display_name: 'Alice', role: 'admin', fde_name: null,
    auth_source: 'local', status: 'active',
    password_hash: await auth.hashPassword(password),
    totp_secret: totpSecret, last_totp_step: null,
  };
  const s = await startServer({ users: [user] });
  try {
    const step1 = await fetch(`${s.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'alice', password }),
    });
    const { pending_token } = await step1.json();

    // 错误码
    const bad = await fetch(`${s.base}/api/auth/login/totp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pending_token, code: '000000' }),
    });
    assert.equal(bad.status, 401);
    assert.equal((await bad.json()).error.code, 'totp_invalid');

    // 用同一 pending_token 换正确码 → 已被上面消费？注意：错误码不会消费 pending_token，
    // 但为验证「单次消费」，先成功消费一次再重放。
    const code = totp.totp(totpSecret);
    const ok = await fetch(`${s.base}/api/auth/login/totp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pending_token, code }),
    });
    assert.equal(ok.status, 200);

    const replay = await fetch(`${s.base}/api/auth/login/totp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pending_token, code }),
    });
    assert.equal(replay.status, 401);
    assert.equal((await replay.json()).error.code, 'pending_expired');
  } finally {
    await s.close();
  }
});

test('畸形 password_hash（空 hash / 非整数参数）→ 401 而非 200/500', async () => {
  for (const badHash of ['scrypt$16384$8$1$00$zz', 'scrypt$bad$8$1$00$00']) {
    const user = {
      id: 'u1', login: 'alice', display_name: 'Alice', role: 'admin', fde_name: null,
      auth_source: 'local', status: 'active',
      password_hash: badHash, totp_secret: null, last_totp_step: null,
    };
    const s = await startServer({ users: [user] });
    try {
      const r = await fetch(`${s.base}/api/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login: 'alice', password: 'anything-at-all' }),
      });
      assert.equal(r.status, 401, `hash=${badHash}`);
      assert.equal((await r.json()).error.code, 'invalid_credentials');
    } finally {
      await s.close();
    }
  }
});

test('登录失败限流：连续失败达阈值 → 429 rate_limited + Retry-After', async () => {
  const user = {
    id: 'u1', login: 'alice', display_name: 'Alice', role: 'admin', fde_name: null,
    auth_source: 'local', status: 'active',
    password_hash: await auth.hashPassword('correct'), totp_secret: null, last_totp_step: null,
  };
  const s = await startServer({
    users: [user],
    overrides: { loginRateLimit: { maxFailures: 2, windowMs: 60 * 1000, blockMs: 60 * 1000 } },
  });
  try {
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${s.base}/api/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login: 'alice', password: 'wrong' }),
      });
      assert.equal(r.status, 401);
    }
    const blocked = await fetch(`${s.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'alice', password: 'wrong' }),
    });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    assert.equal((await blocked.json()).error.code, 'rate_limited');
  } finally {
    await s.close();
  }
});

test('超大请求体 → 413 payload_too_large 标准错误信封', async () => {
  // 全站默认 JSON 请求体上限 64 KiB（`DEFAULT_JSON_BODY_LIMIT`，issue #677 由模块常量承载）：
  // 登录端点不传显式上限 ⇒ 走默认。发一个明显超过 64 KiB 的 body 验证默认闸仍生效且未被放大。
  const s = await startServer();
  try {
    const r = await fetch(`${s.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'alice', password: 'x'.repeat(70 * 1024) }),
    });
    assert.equal(r.status, 413);
    const body = await r.json();
    assert.equal(body.error.code, 'payload_too_large');
    assert.ok(body.error.message);
    assert.equal(body.error.retryable, false);
    assert.equal(body.error.details.max_bytes, 65536, '全站默认上限必须是 64 KiB（不许被放大）');
  } finally {
    await s.close();
  }
});

test('非 JSON Content-Type → 400；超长字段 → 400', async () => {
  const s = await startServer();
  try {
    const wrongCt = await fetch(`${s.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' },
      body: 'login=alice&password=x',
    });
    assert.equal(wrongCt.status, 400);
    assert.equal((await wrongCt.json()).error.code, 'validation_failed');

    const longPassword = await fetch(`${s.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'alice', password: 'x'.repeat(300) }),
    });
    assert.equal(longPassword.status, 400);
    assert.equal((await longPassword.json()).error.code, 'validation_failed');
  } finally {
    await s.close();
  }
});

test('静态路径穿越 → 403（不泄露文件内容）', async () => {
  const s = await startServer();
  try {
    const ok = await fetch(`${s.base}/`);
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'SECRET_VUE_INDEX'); // issue #61 P2：/ 已翻转为 Vue SPA

    // 编码的 .. 与 /（避免 URL 规范化提前折叠）
    const traversal = await fetch(`${s.base}/%2e%2e%2f%2e%2e%2fetc%2fpasswd`);
    assert.equal(traversal.status, 403);
    assert.ok(!(await traversal.text()).includes('root:'));
  } finally {
    await s.close();
  }
});

test('滚动续期：/api/me 在续期阈值外重发 Set-Cookie', async () => {
  const password = 'pw';
  const user = {
    id: 'u1', login: 'alice', display_name: 'Alice', role: 'admin', fde_name: null,
    auth_source: 'local', status: 'active',
    password_hash: await auth.hashPassword(password),
    totp_secret: totp.generateSecret(20), last_totp_step: null,
  };
  const s = await startServer({ users: [user] });
  try {
    const step1 = await fetch(`${s.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'alice', password }),
    });
    const { pending_token } = await step1.json();
    const step2 = await fetch(`${s.base}/api/auth/login/totp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pending_token, code: totp.totp(user.totp_secret) }),
    });
    const token = step2.headers.get('set-cookie').split(';')[0].split('=')[1];

    // 把会话 last_seen_at 拨到 2 小时前（模拟久未活跃）
    s.pool.sessions[0].last_seen_at = new Date(Date.now() - 2 * 60 * 60 * 1000);

    const me = await fetch(`${s.base}/api/me`, { headers: { Cookie: `fde_session_dev=${token}` } });
    assert.equal(me.status, 200);
    assert.ok(me.headers.get('set-cookie')); // 已续期 → 重发 cookie

    // 紧接着再次请求（阈值内）→ 不再重发
    const me2 = await fetch(`${s.base}/api/me`, { headers: { Cookie: `fde_session_dev=${token}` } });
    assert.equal(me2.status, 200);
    assert.equal(me2.headers.get('set-cookie'), null);
  } finally {
    await s.close();
  }
});

test('旧路径 /api/login、/api/logout → 307 到新路径', async () => {
  const s = await startServer();
  try {
    const r = await fetch(`${s.base}/api/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'alice', password: 'x' }),
      redirect: 'manual',
    });
    assert.equal(r.status, 307);
    assert.equal(r.headers.get('location'), '/api/auth/login');
  } finally {
    await s.close();
  }
});

// #450 A2：`GET /api/site`——公开、零秘密、**按面下发**（每面只回一个 URL）。
// fetch 不能设 Host、也不能不发 Host ⇒ 判面用例用 node:http 手工发（setHost:false 可去掉 Host 头）。
function rawSite(base, headers = {}, { setHost = true } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL('/api/site', base);
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname, method: 'GET', headers, setHost },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('#450 A2：GET /api/site 公开（无 cookie 也 200）+ 按面下发（每面恰好一键）+ 值原样来自配置', async () => {
  const s = await startServer({
    overrides: {
      portalPublicBaseUrl: 'http://station.fde.erix.vip:8090',
      adminPublicBaseUrl: 'https://admin.fde.erix.vip:9443',
    },
  });
  try {
    // 用户面（fetch 到 127.0.0.1：Host 既不是管理台 host ⇒ 判为用户面）
    const r = await fetch(`${s.base}/api/site`); // ⚠ 不带 cookie
    assert.equal(r.status, 200, '登录页也要用它 ⇒ 不能要求会话');
    assert.match(r.headers.get('content-type') ?? '', /application\/json/);
    const user = await r.json();
    assert.deepEqual(Object.keys(user), ['userBaseUrl'],
      '用户面零秘密：键集合恰好一个 userBaseUrl（管理台地址不外泄）');
    assert.equal(user.userBaseUrl, 'http://station.fde.erix.vip:8090', 'userBaseUrl 取自 resolvePublicBaseUrl 的产物（无 proto ⇒ 不跟随）');

    // 管理台 host（X-Forwarded-Host）⇒ 只回 adminBaseUrl
    const admin = (await rawSite(s.base, { 'x-forwarded-host': 'admin.fde.erix.vip:9443' })).body;
    assert.deepEqual(Object.keys(admin), ['adminBaseUrl'],
      '管理台面零秘密：键集合恰好一个 adminBaseUrl（用户面地址不外泄）');
    assert.equal(admin.adminBaseUrl, 'https://admin.fde.erix.vip:9443', 'adminBaseUrl 取自 A1 的 adminPublicBaseUrl');

    // 判不出 host（Host 头存在但为空 ⇒ requestHostname 剥端口后为空 ⇒ null）⇒ 按用户面
    const noHost = (await rawSite(s.base, { host: '' }, { setHost: false })).body;
    assert.deepEqual(Object.keys(noHost), ['userBaseUrl'], '判不出 host ⇒ 按用户面下发');

    // 非 GET：405（与 /healthz 同口径，不新增错误码）
    const post = await fetch(`${s.base}/api/site`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(post.status, 405);
  } finally {
    await s.close();
  }
});

test('#450 A2：GET /api/site 管理台面 443 形态（不带端口）——handler 不自己拼端口', async () => {
  const s = await startServer({
    overrides: {
      portalPublicBaseUrl: 'https://station.fde.erix.vip',
      adminPublicBaseUrl: 'https://admin.fde.erix.vip',
    },
  });
  try {
    const body = (await rawSite(s.base, { 'x-forwarded-host': 'admin.fde.erix.vip' })).body;
    assert.deepEqual(Object.keys(body), ['adminBaseUrl'], '管理台面只回一个键');
    assert.equal(body.adminBaseUrl, 'https://admin.fde.erix.vip', '443 时不带端口（与 resolveAdminPublicBaseUrl 同口径）');
  } finally {
    await s.close();
  }
});

test('TOTP 限流按账户+IP 计数：换新 pending token 仍被限流（不被绕过）', async () => {
  const password = 'pw';
  const user = {
    id: 'u1', login: 'alice', display_name: 'Alice', role: 'admin', fde_name: null,
    auth_source: 'local', status: 'active',
    password_hash: await auth.hashPassword(password),
    totp_secret: totp.generateSecret(20), last_totp_step: null,
  };
  const s = await startServer({
    users: [user],
    overrides: {
      totpRateLimit: {
        maxFailures: 2,
        windowMs: 60 * 1000,
        blockMs: 60 * 1000,
        perTokenMaxFailures: 10,
        maxEntries: 10000,
      },
    },
  });
  const login = async () => {
    const r = await fetch(`${s.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'alice', password }),
    });
    assert.equal(r.status, 200);
    return (await r.json()).pending_token;
  };
  const tryTotp = (token) =>
    fetch(`${s.base}/api/auth/login/totp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pending_token: token, code: '000000' }),
    });

  try {
    let token = await login();
    for (let i = 0; i < 2; i++) {
      assert.equal((await tryTotp(token)).status, 401);
    }

    // 口令步成功拿到全新 pending token，但账户+IP 计数已封禁 → 仍 429
    token = await login();
    const blocked = await tryTotp(token);
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    assert.equal((await blocked.json()).error.code, 'rate_limited');
  } finally {
    await s.close();
  }
});

test('TOTP 单 token 尝试上限独立生效：同 token 超限 → 429', async () => {
  const password = 'pw';
  const user = {
    id: 'u1', login: 'alice', display_name: 'Alice', role: 'admin', fde_name: null,
    auth_source: 'local', status: 'active',
    password_hash: await auth.hashPassword(password),
    totp_secret: totp.generateSecret(20), last_totp_step: null,
  };
  const s = await startServer({
    users: [user],
    overrides: {
      totpRateLimit: {
        maxFailures: 10,
        windowMs: 60 * 1000,
        blockMs: 60 * 1000,
        perTokenMaxFailures: 2,
        maxEntries: 10000,
      },
    },
  });
  try {
    const step1 = await fetch(`${s.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'alice', password }),
    });
    const { pending_token } = await step1.json();
    for (let i = 0; i < 2; i++) {
      const r = await fetch(`${s.base}/api/auth/login/totp`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pending_token, code: '000000' }),
      });
      assert.equal(r.status, 401);
    }
    const blocked = await fetch(`${s.base}/api/auth/login/totp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pending_token, code: '000000' }),
    });
    assert.equal(blocked.status, 429);
    assert.equal((await blocked.json()).error.code, 'rate_limited');
  } finally {
    await s.close();
  }
});

test('畸形 totp_secret（非法 base32）→ 401 totp_invalid，不 500', async () => {
  const password = 'pw';
  const user = {
    id: 'u1', login: 'alice', display_name: 'Alice', role: 'admin', fde_name: null,
    auth_source: 'local', status: 'active',
    password_hash: await auth.hashPassword(password),
    totp_secret: 'not-base32!', last_totp_step: null,
  };
  const s = await startServer({ users: [user] });
  try {
    const step1 = await fetch(`${s.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'alice', password }),
    });
    const { pending_token } = await step1.json();
    const r = await fetch(`${s.base}/api/auth/login/totp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pending_token, code: '123456' }),
    });
    assert.equal(r.status, 401);
    assert.equal((await r.json()).error.code, 'totp_invalid');
  } finally {
    await s.close();
  }
});

test('KDF 队列满 → 503 kdf_busy（快速失败，不无限排队）', async () => {
  const staticDir = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'station-static-')));
  fs.writeFileSync(path.join(staticDir, 'index.html'), 'SECRET_INDEX');
  const password = 'pw';
  const passwordHash = await auth.hashPassword(password);
  let releaseGate;
  const gate = new Promise((r) => { releaseGate = r; });
  const pool = {
    async query(sql) {
      if (sql.includes('schema_migrations')) return { rows: [{ version: '0000_baseline' }] };
      // #1011：0053 后登录查询文案变 `lower(login) = lower($1)`，旧子串已不命中。
      if (/FROM users u JOIN roles r ON r\.id = u\.role_id\s+WHERE lower\(u\.login\) = lower\(\$1\)/.test(sql)) {
        await gate; // 持有 KDF 信号量，制造并发
        return {
          rows: [{ id: 'u1', login: 'alice', display_name: 'Alice', role: 'admin', role_id: 'role-admin', role_name: 'admin', is_admin: true, fde_name: null, auth_source: 'local', status: 'active', password_hash: passwordHash }],
        };
      }
      if (sql.includes('INSERT INTO login_sessions')) return { rows: [{ id: 's1' }], rowCount: 1 }; // #1082：条件插入按 RETURNING 判命中，薄夹具须建模「插入 1 行」
      return { rows: [] };
    },
    async end() {},
  };
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 10000 },
    totpRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, perTokenMaxFailures: 5, maxEntries: 10000 },
    kdfConcurrency: 1,
    kdfQueueLimit: 0,
    kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128,
    maxPasswordLength: 256,
    staticDir,
  };
  const server = createServer({ pool, config });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  const close = () => new Promise((res) => server.close(res));
  try {
    const first = fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'alice', password }),
    });
    await new Promise((r) => setTimeout(r, 30)); // 让第一个请求先拿到信号量
    const second = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: 'alice', password }),
    });
    assert.equal(second.status, 503);
    assert.equal((await second.json()).error.code, 'kdf_busy');
    releaseGate();
    assert.equal((await first).status, 200);
  } finally {
    await close();
  }
});

test('forward-auth fail-closed：无预览凭证 403 / 未知 host 404（可操作提示）/ released 403', async () => {
  const allocs = new Map([
    ['alice-p-4016.fde.erix.vip', { id: 'pa1', fde_id: 'u1', state: 'allocated', fde_name: 'alice' }],
    ['bob-p-4016.fde.erix.vip', { id: 'pa2', fde_id: 'u2', state: 'released', fde_name: 'bob' }],
  ]);
  const pool = {
    async query(sql, params) {
      if (sql.includes('FROM port_allocations a')) {
        const host = params[0];
        const a = allocs.get(host);
        return { rows: a ? [a] : [] };
      }
      return { rows: [] };
    },
    async end() {},
  };
  const s = await startServer({ pool });
  try {
    const unknown = await fetch(`${s.base}/api/forward-auth`, { headers: { 'x-forwarded-host': 'nope.fde.erix.vip' } });
    assert.equal(unknown.status, 404);
    // #57：404 文案换成可操作提示（错误码不变）。
    const unknownBody = await unknown.json();
    assert.equal(unknownBody.error.code, 'not_found');
    // #1031：`message` 现在是中文原文，英文可操作提示改由 `en` 对承载；两条腿都钉
    // （只钉一条的话，删掉另一条也照样绿）。本请求不带任何语言线索 ⇒ 默认 zh-CN。
    assert.match(unknownBody.error.message, /预览地址不存在/);
    assert.match(unknownBody.error.message, /未分配的预览域名/);

    const nocred = await fetch(`${s.base}/api/forward-auth`, { headers: { 'x-forwarded-host': 'alice-p-4016.fde.erix.vip' } });
    assert.equal(nocred.status, 403);
    assert.equal((await nocred.json()).error.code, 'preview_ticket_required');

    const released = await fetch(`${s.base}/api/forward-auth`, { headers: { 'x-forwarded-host': 'bob-p-4016.fde.erix.vip' } });
    assert.equal(released.status, 403);
    assert.equal((await released.json()).error.code, 'allocation_released');
  } finally {
    await s.close();
  }
});

// ---- #241：预览预检免鉴权 + 鉴权失败响应必须带 CORS 头 ----
// 预检按规范不携带凭据，旧行为下被票据校验 403 拦死；deny 不带 ACAO 时浏览器只能报
// 「No 'Access-Control-Allow-Origin' header is present」，把「需要预览票据」伪装成「应用 CORS 配错」。
// 方案 B 的真实落点 = portal 自己发的 forwardAuth HTTP 响应（故在 HTTP 层断言，不是只测函数）。
function preflightPool({ updates = [] } = {}) {
  const allocs = new Map([
    ['alice-p-4100.fde.erix.vip', { id: 'pa1', fde_id: 'u1', state: 'allocated', exposure: 'private', hostname: 'alice-p-4100.fde.erix.vip', fde_name: 'alice', user_status: 'active' }],
    ['bob-p-4100.fde.erix.vip', { id: 'pa2', fde_id: 'u2', state: 'released', exposure: 'private', hostname: 'bob-p-4100.fde.erix.vip', fde_name: 'bob', user_status: 'active' }],
  ]);
  return {
    async query(sql, params = []) {
      if (sql.includes('FROM port_allocations a')) {
        const a = allocs.get(params[0]);
        return { rows: a ? [{ ...a }] : [] };
      }
      if (sql.includes('UPDATE port_allocations SET state')) {
        updates.push(sql);
        return { rows: [] };
      }
      return { rows: [] };
    },
    async end() {},
  };
}

const PRE_ORIGIN = 'http://alice-p-4000.fde.erix.vip:8090';

const PRE_HOST = {
  HOST: 'alice-p-4100.fde.erix.vip',
  RELEASED: 'bob-p-4100.fde.erix.vip',
};

test('#241 forward-auth：OPTIONS + Access-Control-Request-Method 无凭证 → 放行（不再 403）', async () => {
  const updates = [];
  const s = await startServer({ pool: preflightPool({ updates }) });
  try {
    const pre = await fetch(`${s.base}/api/forward-auth`, {
      method: 'OPTIONS',
      headers: {
        'x-forwarded-host': `${PRE_HOST.HOST}:8090`,
        'x-forwarded-method': 'OPTIONS',
        'x-forwarded-uri': '/api/leaderboard',
        'x-forwarded-proto': 'http',
        origin: PRE_ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type',
      },
    });
    assert.notEqual(pre.status, 403, `预检不得再被票据校验拦成 403（实际 ${pre.status}）`);
    assert.equal(pre.status, 200);
    assert.equal(pre.headers.get('x-auth-user'), 'alice', '放行仍走 allow 分支（200 + X-Auth-User）');
    // 预检无主体 → 不参与 allocated→active 升级（升级语义仍是「首次凭证放行」）。
    assert.equal(updates.length, 0, '预检不得触发 allocated→active 升级');

    // 安全底线：同一 host 的非预检真身请求（无凭证）仍 403 preview_ticket_required。
    const real = await fetch(`${s.base}/api/forward-auth`, {
      method: 'POST',
      headers: {
        'x-forwarded-host': `${PRE_HOST.HOST}:8090`,
        'x-forwarded-method': 'POST',
        'x-forwarded-uri': '/api/leaderboard',
        origin: PRE_ORIGIN,
      },
    });
    assert.equal(real.status, 403);
    assert.equal((await real.json()).error.code, 'preview_ticket_required');

    // 裸 OPTIONS（无 ACRM，不是 CORS 预检）仍 403：预检放行只针对完整预检形态。
    const bare = await fetch(`${s.base}/api/forward-auth`, {
      method: 'OPTIONS',
      headers: { 'x-forwarded-host': `${PRE_HOST.HOST}:8090`, 'x-forwarded-method': 'OPTIONS' },
    });
    assert.equal(bare.status, 403);
    assert.equal((await bare.json()).error.code, 'preview_ticket_required');

    // 预检也不得绕过 hostname / state 两条 fail-closed 校验。
    const unknown = await fetch(`${s.base}/api/forward-auth`, {
      method: 'OPTIONS',
      headers: { 'x-forwarded-host': 'nope.fde.erix.vip', 'x-forwarded-method': 'OPTIONS', 'access-control-request-method': 'POST' },
    });
    assert.equal(unknown.status, 404);
    const released = await fetch(`${s.base}/api/forward-auth`, {
      method: 'OPTIONS',
      headers: { 'x-forwarded-host': PRE_HOST.RELEASED, 'x-forwarded-method': 'OPTIONS', 'access-control-request-method': 'POST' },
    });
    assert.equal(released.status, 403);
    assert.equal((await released.json()).error.code, 'allocation_released');
  } finally {
    await s.close();
  }
});

test('#241 forward-auth deny 带 CORS 头：403 preview_ticket_required 仍 403、且 ACAO/ACAC/Vary 齐全', async () => {
  const s = await startServer({ pool: preflightPool() });
  try {
    const res = await fetch(`${s.base}/api/forward-auth`, {
      headers: { 'x-forwarded-host': `${PRE_HOST.HOST}:8090`, 'x-forwarded-method': 'GET', origin: PRE_ORIGIN },
    });
    assert.equal(res.status, 403, '加 CORS 头不得改状态码（安全底线：无票据仍 403）');
    const body = await res.json();
    assert.equal(body.error.code, 'preview_ticket_required', '错误信封也不得变');
    assert.equal(res.headers.get('access-control-allow-origin'), PRE_ORIGIN, '回显请求 Origin（带凭据不能用 *）');
    assert.equal(res.headers.get('access-control-allow-credentials'), 'true');
    assert.equal(res.headers.get('vary'), 'Origin');

    // deny 的每一分支都是同一落点：released 403 / 未知 host 404 同样带 CORS 头。
    const rel = await fetch(`${s.base}/api/forward-auth`, {
      headers: { 'x-forwarded-host': PRE_HOST.RELEASED, origin: PRE_ORIGIN },
    });
    assert.equal(rel.status, 403);
    assert.equal(rel.headers.get('access-control-allow-origin'), PRE_ORIGIN);
    const nf = await fetch(`${s.base}/api/forward-auth`, {
      headers: { 'x-forwarded-host': 'nope.fde.erix.vip', origin: PRE_ORIGIN },
    });
    assert.equal(nf.status, 404);
    assert.equal(nf.headers.get('access-control-allow-origin'), PRE_ORIGIN);
    assert.equal(nf.headers.get('vary'), 'Origin');

    // 无 Origin → 不凭空造 ACAO（非浏览器调用、curl 对照等保持原样）。
    const noOrigin = await fetch(`${s.base}/api/forward-auth`, {
      headers: { 'x-forwarded-host': `${PRE_HOST.HOST}:8090` },
    });
    assert.equal(noOrigin.status, 403);
    assert.equal(noOrigin.headers.get('access-control-allow-origin'), null);
    assert.equal(noOrigin.headers.get('vary'), null);
  } finally {
    await s.close();
  }
});

test('#241 corsDenyHeaders：只回显单个合法 Origin（注入面/多值拒绝），绝不发 `*`', () => {
  assert.deepEqual(corsDenyHeaders(PRE_ORIGIN), {
    'Access-Control-Allow-Origin': PRE_ORIGIN,
    'Access-Control-Allow-Credentials': 'true',
    Vary: 'Origin',
  });
  assert.equal(corsDenyHeaders('https://alice-p-4000.fde.erix.vip')['Access-Control-Allow-Origin'], 'https://alice-p-4000.fde.erix.vip');
  assert.equal(corsDenyHeaders('http://[::1]:8090')['Access-Control-Allow-Origin'], 'http://[::1]:8090', 'IPv6 字面量');
  assert.equal(corsDenyHeaders('null')['Access-Control-Allow-Origin'], 'null', 'sandboxed iframe / file: 的 opaque origin');
  // 非法/多余形态 → 不回显（宁缺勿错：宁让浏览器退回原报错，也不发可疑 ACAO）
  assert.deepEqual(corsDenyHeaders(undefined), {});
  assert.deepEqual(corsDenyHeaders(''), {});
  assert.deepEqual(corsDenyHeaders('   '), {});
  assert.deepEqual(corsDenyHeaders('*'), {}, '绝不发通配（带凭据的请求规范不允许）');
  assert.deepEqual(corsDenyHeaders('http://a,http://b'), {}, '重复 Origin 头被 Node 拼成逗号形 → 多值拒绝');
  assert.deepEqual(corsDenyHeaders('http://a b'), {}, '空格');
  assert.deepEqual(corsDenyHeaders('http://a\r\nX-Evil: 1'), {}, 'CRLF 响应头注入');
  assert.deepEqual(corsDenyHeaders('javascript:alert(1)'), {}, '非 scheme://authority 形态');
  assert.deepEqual(corsDenyHeaders('http://a/path'), {}, 'Origin 不带路径 → 带路径即非法');
  assert.deepEqual(corsDenyHeaders(`http://${'a'.repeat(2100)}`), {}, '长度上限');
});

// #57 阶段2 Host 收口 + #58（fix-250923-01）回归：dev 公开入口带端口（:8090）时，
// 查表用剥端口 + 小写的 host（归一化唯一入口 = preview.normalizeHostHeader），
// 302 Location 仍保留**原始 Host（含端口）**。
test('forward-auth：Host 带端口（dev :8090）——cookie 已签发路径 2xx 放行（#57 Host 收口 + #58 回归）', async () => {
  const HOST = 'alice-p-4000.fde.erix.vip';
  const sessionToken = 's_steady_cookie_with_port';
  const grants = new Map([[hashToken(sessionToken), {
    id: 'g1', token_hash: hashToken(sessionToken), user_id: 'u1', allocation_id: 'pa1',
    kind: 'session', state: 'active', expires_at: new Date(Date.now() + 600_000), revoked_at: null,
  }]]);
  const pool = {
    async query(sql, params = []) {
      if (sql.includes('FROM port_allocations a')) {
        // 查表入参必须是**剥端口后**的 host（大小写也被归一）。
        const a = { id: 'pa1', fde_id: 'u1', state: 'active', exposure: 'private', hostname: HOST, fde_name: 'alice', user_status: 'active' };
        return { rows: params[0] === HOST.toLowerCase() ? [a] : [] };
      }
      if (sql.includes("FROM preview_grants WHERE token_hash = $1 AND kind = 'session'")) {
        const g = grants.get(params[0]);
        return { rows: g ? [g] : [] };
      }
      if (sql.includes('FROM users u JOIN roles r ON r.id = u.role_id')) {
        return { rows: [{ id: 'u1', role: 'fde', status: 'active' }] };
      }
      return { rows: [] };
    },
    async end() {},
  };
  const s = await startServer({ pool, overrides: {
    previewSessionTtlSeconds: 900,
    previewCookie: { name: 'fde_preview_dev', secure: false, httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 900 },
  } });
  try {
    // ① cookie 已签发 + Host 带端口 → 2xx 放行（不因端口后缀查不到而 404）
    const allowed = await fetch(`${s.base}/api/forward-auth`, {
      headers: {
        'x-forwarded-host': `${HOST}:8090`,
        'x-forwarded-proto': 'http',
        Cookie: `fde_preview_dev=${sessionToken}`,
      },
    });
    assert.equal(allowed.status, 200, `带端口 Host 的 cookie 路径应放行，实际 ${allowed.status}`);
    assert.equal(allowed.headers.get('x-auth-user'), 'alice');

    // ② Host 大小写混写 + 带端口 → 仍能查到（归一化 = 剥端口 + 小写）
    const upper = await fetch(`${s.base}/api/forward-auth`, {
      headers: {
        'x-forwarded-host': 'Alice-P-4000.FDE.ERIX.VIP:8090',
        'x-forwarded-proto': 'http',
        Cookie: `fde_preview_dev=${sessionToken}`,
      },
    });
    assert.equal(upper.status, 200);

    // ③ ticket 路径的 302 Location 保留端口 → 在 test/preview.test.js 以函数级断言覆盖
    //（不起真服务器：node fetch keep-alive 会让 server.close() 挂住，见 #57 阶段2 实施记录）。
  } finally {
    await s.close();
  }
});

test('#997 预览 cookie 不带 Max-Age（会话 cookie）；TTL 现读只作用于库内 expires_at',
  async () => {
    // 现读的变异钉法从 cookie 属性搬进库内 `expires_at`：http.js `handleForwardAuth` 的现读若退化回
    // 启动快照（`config.js` 启动时算死的那套 900），`UPDATE preview_grants SET expires_at` 就会写成
    // now+900s 而不是 now+4321s ⇒ 本格点名红。cookie 本身则必须**不带** `Max-Age`/`Expires`：
    // 放行（2xx）的 Set-Cookie 到不了浏览器（#997），会话寿命只由服务端 `expires_at` 决定
    // ⇒ 语义 = 闲置满 TTL 才过期。
    const HOST = 'alice-p-4000.fde.erix.vip';
    const sessionToken = 's_hot_ttl_cookie_http';
    const grantExpiryUpdates = [];
    const grants = new Map([[hashToken(sessionToken), {
      id: 'g1', token_hash: hashToken(sessionToken), user_id: 'u1', allocation_id: 'pa1',
      kind: 'session', state: 'active', revoked_at: null,
      expires_at: new Date(Date.now() + 600_000),
    }]]);
    const pool = {
      async query(sql, params = []) {
        if (sql.includes('FROM port_allocations a')) {
          const a = { id: 'pa1', fde_id: 'u1', state: 'active', exposure: 'private', hostname: HOST,
            fde_name: 'alice', user_status: 'active' };
          return { rows: params[0] === HOST.toLowerCase() ? [a] : [] };
        }
        if (sql.includes("FROM preview_grants WHERE token_hash = $1 AND kind = 'session'")) {
          const g = grants.get(params[0]);
          return { rows: g ? [g] : [] };
        }
        if (sql.includes('FROM users u JOIN roles r ON r.id = u.role_id')) {
          return { rows: [{ id: 'u1', role: 'fde', status: 'active' }] };
        }
        if (/FROM runtime_settings/.test(String(sql))) {
          return { rows: [{ key: 'preview.session_ttl_seconds', value: 4321 }], rowCount: 1 };
        }
        if (/UPDATE preview_grants SET expires_at/.test(String(sql))) {
          grantExpiryUpdates.push(params[1]);
          return { rows: [], rowCount: 1 };
        }
        return { rows: [] };
      },
      async end() {},
    };
    const s = await startServer({ pool, overrides: {
      previewSessionTtlSeconds: 900,
      previewCookie: { name: 'fde_preview_dev', secure: false, httpOnly: true, sameSite: 'Lax',
        path: '/', maxAge: 900 },
    } });
    try {
      const res = await fetch(`${s.base}/api/forward-auth`, {
        headers: {
          'x-forwarded-host': HOST,
          'x-forwarded-proto': 'http',
          Cookie: `fde_preview_dev=${sessionToken}`,
        },
      });
      assert.equal(res.status, 200, `cookie 路径应放行，实际 ${res.status}`);
      // #997：预览 cookie 是会话 cookie —— 每条 Set-Cookie 都不带 Max-Age/Expires（属性照旧）。
      // 用 getSetCookie() 逐条查：`headers.get('set-cookie')` 给的是**合并后**的值，多枚时只看
      // 合并串会漏掉「另塞一枚带 Max-Age 的 cookie」这种形状（评审 #998 建议①）。
      const setCookies = res.headers.getSetCookie();
      assert.equal(setCookies.length, 1, `预览路径只该发一枚 cookie，实发 ${setCookies.length} 枚：${JSON.stringify(setCookies)}`);
      for (const setCookie of setCookies) {
        assert.doesNotMatch(setCookie, /Max-Age=/i,
          `预览 cookie 必须是会话 cookie，不得带 Max-Age（实得 ${setCookie}）`);
        assert.doesNotMatch(setCookie, /Expires=/i,
          `预览 cookie 必须是会话 cookie，不得带 Expires（实得 ${setCookie}）`);
        assert.match(setCookie, /HttpOnly/);
        assert.match(setCookie, /SameSite=Lax/);
        assert.match(setCookie, /Path=\//);
      }
      // 现读没退化回启动快照：库内 expires_at = now + 4321s（runtime_settings 的现读值），而非 900。
      assert.ok(grantExpiryUpdates.length >= 1,
        `应捕获到至少一次 UPDATE preview_grants SET expires_at，实得 ${grantExpiryUpdates.length} 次`);
      const ttlSeconds = Math.round((new Date(grantExpiryUpdates.at(-1)).getTime() - Date.now()) / 1000);
      assert.ok(Math.abs(ttlSeconds - 4321) <= 5,
        `expires_at 必须是现读的 now+4321s，实得 now+${ttlSeconds}s（若接近 900 ⇒ 现读退化回了启动快照）`);
      assert.ok(Math.abs(ttlSeconds - 900) > 5,
        `expires_at 不得等于启动快照 900（实得 now+${ttlSeconds}s ⇒ Set-Cookie/续期没接现读）`);
    } finally {
      await s.close();
    }
  });

/**
 * #677 Tier 2A 热读集成测试的池子：`runtime_settings` 整表读（`SELECT_SQL` 无参），
 * 返回调用方给的 `{key → value}` 行；读侧自己按 key 过滤并过 registry 闸。其余查询转基类。
 * 用途：让某个 auth 旋钮的 DB 现读值与 `startServer` 的 config 快照拉开，证明消费者走现读。
 */
class SettingsFakePool extends FakePool {
  constructor({ settings = {}, ...opts } = {}) {
    super(opts);
    this.settings = settings;
  }

  async query(sql, params = []) {
    if (/FROM runtime_settings/.test(String(sql))) {
      const rows = Object.entries(this.settings).map(([key, value]) => ({ key, value }));
      return { rows, rowCount: rows.length };
    }
    return super.query(sql, params);
  }
}

test('#677 Tier 2A pending_token：expires_in 与落库 ttlSeconds 现读同源（非 config 快照）',
  async () => {
    // 变异 M-1 的捕获：`http.js` 若把 `expires_in` 改回 `config.pendingTokenTtlSeconds`
    // （启动快照 120），现读 DB 覆盖 45 就会与响应分叉。本格 DB 现读 45 ⇒
    // `expires_in` 必须 45，且落库 `login_pending.expires_at` 也是同一 45（同请求同源）。
    invalidatePendingTokenTtlCache();
    const password = 'correct horse battery staple';
    const totpSecret = totp.generateSecret(20);
    const user = {
      id: 'u1', login: 'alice', display_name: 'Alice', role: 'admin', fde_name: null,
      auth_source: 'local', status: 'active',
      password_hash: await auth.hashPassword(password),
      totp_secret: totpSecret, last_totp_step: null,
    };
    const pool = new SettingsFakePool({
      users: [user],
      settings: { 'auth.pending_token_ttl_seconds': 45 },
    });
    const s = await startServer({ pool, overrides: { pendingTokenTtlSeconds: 120 } });
    try {
      const step1 = await fetch(`${s.base}/api/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login: 'alice', password }),
      });
      assert.equal(step1.status, 200);
      const body1 = await step1.json();
      assert.equal(body1.status, 'pending');
      assert.deepEqual(body1.required, ['password', 'totp']);
      assert.equal(body1.expires_in, 45,
        `expires_in 必须是现读的 45（实得 ${body1.expires_in}；= 改回了启动快照 120）`);
      assert.notEqual(body1.expires_in, 120, '不许是启动快照的 120（= expires_in 没接现读）');
      // 同源：落库那一行的 ttl（expires_at - created_at）必须与响应 expires_in 是同一个现读值。
      const pending = pool.pending.at(-1);
      assert.ok(pending, 'step1 必须签发一条 login_pending');
      const storedTtl = Math.round(
        (new Date(pending.expires_at) - new Date(pending.created_at)) / 1000,
      );
      assert.equal(storedTtl, body1.expires_in,
        '落库 ttlSeconds 与响应 expires_in 必须同源（同请求只现读一次）');
      assert.equal(storedTtl, 45);
    } finally {
      await s.close();
    }
  });

test('#677 Tier 2A max_password_length：登录长度校验现读（非 config.maxPasswordLength 快照）',
  async () => {
    // 变异 M-2 的捕获：`http.js` 登录长度校验若改回 `config.maxPasswordLength`（快照 256），
    // 现读 DB 覆盖 8 就不生效。本格 DB 现读 8 ⇒ 12 字符口令必须 400「超过上限 8」；
    // 改回快照则 12 ≤ 256 不早退 → 走到 authenticate 拿 401 ⇒ 这一格点名红。
    invalidateMaxPasswordLengthCache();
    const user = {
      id: 'u1', login: 'alice', display_name: 'Alice', role: 'admin', fde_name: null,
      auth_source: 'local', status: 'active',
      password_hash: await auth.hashPassword('correct horse battery staple'),
      totp_secret: null, last_totp_step: null,
    };
    const pool = new SettingsFakePool({
      users: [user],
      settings: { 'auth.max_password_length': 8 },
    });
    const s = await startServer({ pool, overrides: { maxPasswordLength: 256 } });
    try {
      const login12 = 'alice';
      const password12 = 'longer-than8';
      assert.equal(password12.length, 12);
      const res = await fetch(`${s.base}/api/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login: login12, password: password12 }),
      });
      const body = await res.json().catch(() => ({}));
      assert.equal(res.status, 400,
        `12 字符口令必须被现读上限 8 拒（实得 ${res.status}；= 改回了快照 256）`);
      assert.match(JSON.stringify(body), /超过上限 8/,
        `错误须点名现读上限 8（实得 ${JSON.stringify(body)}）`);
      assert.doesNotMatch(JSON.stringify(body), /超过上限 256/,
        '不许点名快照的 256（= 长度校验没接现读）');
    } finally {
      await s.close();
    }
  });

test('POST /api/ports/:id/preview-ticket：无会话 401；有会话 201 且存哈希（portal.md §2.8）', async () => {
  const password = 'pw';
  const user = {
    id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', role_id: 'role-fde', role_name: 'fde', is_admin: false, fde_name: 'alice',
    auth_source: 'local', status: 'active',
    password_hash: await auth.hashPassword(password),
    totp_secret: totp.generateSecret(20), last_totp_step: null,
  };
  const grants = [];
  const pool = {
    grants,
    async query(sql, params = []) {
      if (sql.includes('schema_migrations')) return { rows: [{ version: '0000_baseline' }] };
      if (/FROM users(?: u JOIN roles r ON r\.id = u\.role_id)?\s+WHERE lower\((?:u\.)?login\) = lower\(\$1\)/.test(sql)) return { rows: [user] };
      if (/FROM users(?: u JOIN roles r ON r\.id = u\.role_id)?\s+WHERE (?:u\.)?id = \$1/.test(sql) && sql.includes('totp_secret') && !sql.includes('has_totp_enrollment')) return { rows: [user] };
      if (sql.includes('INSERT INTO login_pending')) {
        // #1214 片 1b：`verified_factors` / 两个版本号随行落下（真实形状：列默认 ''/0）。
        this.pending = {
          user_id: user.id, token_hash: params[1], created_at: params[2], expires_at: params[3], used_at: null,
          auth_epoch: Number(params[6] ?? 0), auth_policy_epoch: Number(params[7] ?? 0), verified_factors: '',
        };
        return { rows: [] };
      }
      // #1219 片 3a：`findPendingUser` 现在多读一列 `auth_policy_epoch`（返回 `{ userId, authPolicyEpoch }`）⇒ 按列清单宽松匹配。
      if (sql.includes('FROM login_pending') && sql.includes('SELECT user_id')) {
        const p = this.pending;
        return {
          rows: p && p.used_at === null && new Date(p.expires_at) > new Date(params[1])
            ? [{ user_id: p.user_id, auth_policy_epoch: p.auth_policy_epoch }]
            : [],
        };
      }
      if (sql.includes('UPDATE login_pending SET used_at')) {
        if (this.pending && this.pending.used_at === null) {
          this.pending.used_at = new Date();
          return {
            rows: [{
              user_id: this.pending.user_id,
              auth_epoch: this.pending.auth_epoch,
              verified_factors: this.pending.verified_factors,
              auth_policy_epoch: this.pending.auth_policy_epoch,
            }],
          };
        }
        return { rows: [] };
      }
      // #1214 片 1b：`recordVerifiedFactor`（把已通过的因素并进 pending 行）。
      if (sql.includes('UPDATE login_pending') && sql.includes('verified_factors = CASE')) {
        const p = this.pending;
        if (!p || p.used_at !== null || new Date(p.expires_at) <= new Date(params[2])) return { rows: [] };
        const factor = params[1];
        const have = p.verified_factors ? p.verified_factors.split(',').filter((s) => s !== '') : [];
        if (!have.includes(factor)) have.push(factor);
        p.verified_factors = have.join(',');
        return {
          rows: [{
            user_id: p.user_id,
            verified_factors: p.verified_factors,
            auth_epoch: p.auth_epoch,
            auth_policy_epoch: p.auth_policy_epoch,
          }],
        };
      }
      // #1214 片 1b：`loadActiveUser`（二因素过齐之后按 id 现读 user DTO + 受限旗标）。
      if (/FROM users(?: u JOIN roles r ON r\.id = u\.role_id)?\s+WHERE (?:u\.)?id = \$1/.test(sql) && sql.includes('must_change_password')) return { rows: [user] };
      // #1214 片 1b：`loadLoginPolicyState`（当刻策略事实 + 策略版本号）。
      if (sql.includes('FROM users WHERE id') && sql.includes('has_totp_enrollment')) {
        return {
          rows: [{
            email: user.email ?? null,
            mail_otp_enabled: user.mail_otp_enabled === true,
            totp_login_enabled: user.totp_login_enabled !== false,
            password_login_enabled: user.password_login_enabled !== false,
            auth_policy_epoch: Number(user.auth_policy_epoch ?? 0),
            has_totp_enrollment: user.totp_secret != null && user.totp_secret !== '',
          }],
        };
      }
      if (sql.includes('UPDATE users SET last_totp_step')) { user.last_totp_step = Number(params[1]); return { rows: [{ id: user.id }] }; }
      if (sql.includes('INSERT INTO login_sessions')) {
        this.session = { id: 's1', user_id: user.id, token_hash: params[1], created_at: params[2], expires_at: params[3], last_seen_at: params[2], revoked_at: null };
        return { rows: [{ id: 's1' }], rowCount: 1 }; // #1082：条件插入按 RETURNING 判命中，此处建模「epoch 未变 ⇒ 插入 1 行」
      }
      if (sql.includes('FROM login_sessions s') && sql.includes('JOIN users')) {
        if (!this.session || this.session.revoked_at) return { rows: [] };
        return { rows: [{ id: user.id, login: user.login, display_name: user.display_name, role: user.role, role_id: user.role_id, role_name: user.role_name, is_admin: user.is_admin, fde_name: user.fde_name, auth_source: user.auth_source, status: user.status, session_id: this.session.id, expires_at: this.session.expires_at, last_seen_at: this.session.last_seen_at }] };
      }
      if (sql.includes('FROM port_allocations WHERE id = $1')) {
        return { rows: [{ id: 'pa1', fde_id: 'u1', state: 'allocated', exposure: 'private', hostname: 'alice-p-4000.fde.erix.vip', url: 'https://alice-p-4000.fde.erix.vip' }] };
      }
      if (sql.includes('INSERT INTO preview_grants')) {
        grants.push({ token_hash: params[0], kind: 'ticket', user_id: params[1], issuer_id: params[2], allocation_id: params[3], expires_at: params[4] });
        return { rows: [] };
      }
      return { rows: [] };
    },
    async end() {},
    /** #1214 片 1b：二因素收尾走事务（`BEGIN`/`COMMIT`/`ROLLBACK` + client.query）⇒ 补一个最小事务句柄。 */
    async connect() {
      return {
        query: async (sql, params) => {
          const head = String(sql).trim().split(/\s+/)[0].toUpperCase();
          if (head === 'BEGIN' || head === 'COMMIT' || head === 'ROLLBACK') return { rows: [] };
          return pool.query(sql, params);
        },
        release() {},
      };
    },
  };
  const s = await startServer({ pool, overrides: {
    previewTicketTtlSeconds: 60,
    previewSessionSigningKey: 'test-key',
    previewCookie: { name: 'fde_preview_dev', secure: false, httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 900 },
  } });
  try {
    // 无会话 → 401
    const noSession = await fetch(`${s.base}/api/ports/pa1/preview-ticket`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(noSession.status, 401);

    // 登录拿会话
    const step1 = await fetch(`${s.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login: 'alice', password }) });
    const { pending_token } = await step1.json();
    const step2 = await fetch(`${s.base}/api/auth/login/totp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pending_token, code: totp.totp(user.totp_secret) }) });
    const token = step2.headers.get('set-cookie').split(';')[0].split('=')[1];

    const r = await fetch(`${s.base}/api/ports/pa1/preview-ticket`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `fde_session_dev=${token}` }, body: '{}' });
    assert.equal(r.status, 201);
    const body = await r.json();
    assert.ok(body.ticket.startsWith('pt_'));
    assert.equal(body.expires_in, 60);
    // 只存哈希
    assert.equal(grants.length, 1);
    assert.notEqual(grants[0].token_hash, body.ticket);
  } finally {
    await s.close();
  }
});

test('F2：forward-auth 审计不记 query（含 ?preview_ticket=<明文>）', async () => {
  const pool = new FakePool({ users: [] });
  const s = await startServer({ pool });
  try {
    const secret = 'pt_S3CRET_TICKET_LEAK_CHECK';
    const res = await fetch(`${s.base}/api/forward-auth`, {
      headers: {
        'x-forwarded-host': 'alice-p-4000.fde.erix.vip',
        'x-forwarded-uri': `/?preview_ticket=${secret}&extra=1`,
      },
    });
    assert.equal(res.status, 404); // 无真实 allocation → deny；审计仍写入
    const auditRow = pool.audit.find((a) => a.action === 'auth.forward_auth');
    assert.ok(auditRow, 'forward-auth 审计已写入');
    const details = JSON.parse(auditRow.details);
    assert.equal(details.uri, '/', '审计只记 path，剥离所有 query');
    assert.ok(!details.uri.includes('preview_ticket'), '不含 preview_ticket');
    assert.ok(!JSON.stringify(auditRow).includes(secret), '审计不含 ticket 明文');
  } finally {
    await s.close();
  }
});

// issue #61 P2 翻转：/ 与 /index.html 服务 Vue SPA（staticDir/app/index.html，dist 注入目录），
// 构建产物引用的 /assets/* 映射到注入目录；旧 index.html 保留文件但不再被 / 引用（P4 删）。
test('GET / 与 /assets/* → 服务 Vue SPA（P2 翻转；/app 挂载点已删除）', async () => {
  const s = await startServer();
  try {
    fs.mkdirSync(path.join(s.staticDir, 'app', 'assets'), { recursive: true });
    fs.writeFileSync(path.join(s.staticDir, 'app', 'index.html'), 'SECRET_VUE_INDEX');
    fs.writeFileSync(path.join(s.staticDir, 'app', 'assets', 'app.js'), 'SECRET_ASSET');

    for (const p of ['/', '/index.html']) {
      const res = await fetch(`${s.base}${p}`);
      assert.equal(res.status, 200, `${p} → 200`);
      assert.equal(await res.text(), 'SECRET_VUE_INDEX');
    }
    const asset = await fetch(`${s.base}/assets/app.js`);
    assert.equal(asset.status, 200);
    assert.equal(await asset.text(), 'SECRET_ASSET');

    // P1 过渡期挂载点已删除：/app 不再特殊处理（staticDir/app 是目录 → 404）
    const legacy = await fetch(`${s.base}/app`);
    assert.equal(legacy.status, 404);

    // 路径穿越防护对 /assets 映射同样生效：/app/assets/../.. 仍在 staticRoot 内（与直接请求
    // 等价 → 404 不属逃逸）；再加一级 .. 逃逸出 staticRoot 才 403。
    const inside = await fetch(`${s.base}/assets/%2e%2e%2f%2e%2e%2fetc%2fpasswd`);
    assert.equal(inside.status, 404);
    const traversal = await fetch(`${s.base}/assets/%2e%2e%2f%2e%2e%2f%2e%2e%2fetc%2fpasswd`);
    assert.equal(traversal.status, 403);
  } finally {
    await s.close();
  }
});

// #429：登出回收预览平面（凭证血缘）。端到端走「登录 → 签票 → 兑换 cookie → 登出 → 旧 cookie 401」，
// 并钉住多设备语义：同一用户另一台设备（另一个 login_session）签发的预览 cookie 不受连坐。
test('#429 登出撤销本登录会话签发的预览凭证；旧 cookie 打 forward-auth 401；另一会话不受连坐', async () => {
  const HOST = 'alice-p-4000.fde.erix.vip';
  const grants = [];
  let grantSeq = 1;
  const sessions = [];
  let sessionSeq = 1;
  const user = {
    id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice',
    auth_source: 'local', status: 'active', password_hash: null, totp_secret: null, last_totp_step: null,
  };
  const hashOf = (t) => hashToken(t);
  const pool = {
    async query(sql, params = []) {
      if (sql.includes('schema_migrations')) return { rows: [{ version: '0000_baseline' }] };
      // #1011：删了这里的 `FROM users WHERE login` 假分支——本用例不登录（session 直接注入），
      // 变异验证（保留条件、只把函数体换成 throw）证明它已不被喂到任何 SQL。
      if (sql.includes('INSERT INTO login_sessions')) {
        sessions.push({ id: `ls${sessionSeq++}`, user_id: user.id, token_hash: params[1], revoked_at: null, expires_at: new Date(Date.now() + 3.6e6), last_seen_at: new Date() });
        return { rows: [] };
      }
      if (sql.includes('FROM login_sessions s') && sql.includes('JOIN users')) {
        const h = params[0];
        const s = sessions.find((x) => x.token_hash === h && x.revoked_at === null);
        if (!s) return { rows: [] };
        return { rows: [{ id: user.id, login: user.login, display_name: user.display_name, role: user.role, fde_name: user.fde_name, auth_source: user.auth_source, status: user.status, must_change_password: false, session_id: s.id, expires_at: s.expires_at, last_seen_at: s.last_seen_at }] };
      }
      // 登出 CTE（auth.revokeSession）：吊销会话 + 按血缘撤 active grant。
      if (sql.includes('UPDATE login_sessions SET revoked_at = now()')) {
        const h = params[0];
        const s = sessions.find((x) => x.token_hash === h && x.revoked_at === null);
        if (s) {
          s.revoked_at = new Date();
          for (const g of grants) if (g.state === 'active' && g.login_session_id === s.id) { g.state = 'revoked'; g.revoked_at = new Date(); }
        }
        return { rows: [] };
      }
      if (sql.includes('FROM port_allocations WHERE id = $1')) {
        return { rows: [{ id: 'pa1', fde_id: user.id, state: 'allocated', exposure: 'private', hostname: HOST, url: `https://${HOST}` }] };
      }
      if (sql.includes('INSERT INTO preview_grants')) {
        grants.push({ id: `g${grantSeq++}`, token_hash: params[0], user_id: params[1], issuer_id: params[2] ?? null, allocation_id: sql.includes("'session'") ? params[2] : params[3], kind: sql.includes("'session'") ? 'session' : 'ticket', state: 'active', expires_at: new Date(Date.now() + 900_000), used_at: null, revoked_at: null, parent_ticket_id: sql.includes("'session'") ? params[3] : null, login_session_id: sql.includes("'session'") ? params[5] : params[7] });
        return { rows: [] };
      }
      if (sql.includes('FROM port_allocations a')) {
        return { rows: [{ id: 'pa1', fde_id: user.id, state: 'active', exposure: 'private', hostname: HOST, fde_name: 'alice', user_status: 'active' }] };
      }
      if (sql.includes("FROM preview_grants WHERE token_hash = $1 AND kind = 'ticket'")) {
        const g = grants.find((x) => x.token_hash === params[0] && x.kind === 'ticket');
        return { rows: g ? [{ ...g }] : [] };
      }
      if (sql.includes("FROM preview_grants WHERE token_hash = $1 AND kind = 'session'")) {
        const g = grants.find((x) => x.token_hash === params[0] && x.kind === 'session');
        return { rows: g ? [{ ...g }] : [] };
      }
      if (sql.includes("SET state = 'used', used_at = now()")) {
        const g = grants.find((x) => x.id === params[0]);
        if (g && g.state === 'active' && g.used_at == null) { g.state = 'used'; g.used_at = new Date(); return { rows: [{ id: g.id }] }; }
        return { rows: [] };
      }
      if (sql.includes('parent_ticket_id = $1')) {
        const g = grants.find((x) => x.parent_ticket_id === params[0] && x.kind === 'session');
        return { rows: g ? [{ ...g }] : [] };
      }
      if (sql.includes('FROM users u JOIN roles r ON r.id = u.role_id')) return { rows: [{ id: user.id, is_admin: user.role === 'admin', status: user.status }] };
      if (sql.includes('UPDATE preview_grants SET expires_at')) return { rows: [] };
      if (sql.includes('SET state = \'active\' WHERE id = $1')) return { rows: [] };
      return { rows: [] };
    },
    async connect() { return { query: (s, p) => this.query(s, p), release() {} }; },
    async end() {},
  };
  const s = await startServer({ pool, overrides: {
    previewTicketTtlSeconds: 60,
    previewSessionTtlSeconds: 900,
    previewSessionSigningKey: 'test-key-429',
    previewCookie: { name: 'fde_preview_dev', secure: false, httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 900 },
    cookie: { name: 'fde_session_dev', secure: false, httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 3600 },
  } });
  try {
    // 两枚「设备」= 两枚登录会话（直接注入 sessions，跳过口令路径：本单测的是登出回收，不是登录）。
    sessions.push({ id: 'ls-dev1', user_id: user.id, token_hash: hashOf('loginTok1'), revoked_at: null, expires_at: new Date(Date.now() + 3.6e6), last_seen_at: new Date() });
    sessions.push({ id: 'ls-dev2', user_id: user.id, token_hash: hashOf('loginTok2'), revoked_at: null, expires_at: new Date(Date.now() + 3.6e6), last_seen_at: new Date() });

    // 设备 1 签票（血缘 = ls-dev1）并兑换预览 cookie。
    const t1 = await fetch(`${s.base}/api/ports/pa1/preview-ticket`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'fde_session_dev=loginTok1' }, body: '{}' });
    assert.equal(t1.status, 201);
    const { ticket: ticket1 } = await t1.json();
    assert.equal(grants.at(-1).login_session_id, 'ls-dev1', '签票必须把签发会话血缘写进 grant');
    // redirect: 'manual'——302 的 Location 指向预览域名（真库里由 Traefik 接住），fetch 不许自动跟。
    const ex1 = await fetch(`${s.base}/api/forward-auth`, { headers: { 'x-forwarded-host': HOST, 'x-forwarded-uri': `/?preview_ticket=${ticket1}` }, redirect: 'manual' });
    assert.equal(ex1.status, 302);
    const cookie1 = ex1.headers.get('set-cookie').split(';')[0]; // fde_preview_dev=<s_...>

    // 设备 2 同样签票 + 兑换（血缘 = ls-dev2）。
    const t2 = await fetch(`${s.base}/api/ports/pa1/preview-ticket`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'fde_session_dev=loginTok2' }, body: '{}' });
    const { ticket: ticket2 } = await t2.json();
    const ex2 = await fetch(`${s.base}/api/forward-auth`, { headers: { 'x-forwarded-host': HOST, 'x-forwarded-uri': `/?preview_ticket=${ticket2}` }, redirect: 'manual' });
    assert.equal(ex2.status, 302);
    const cookie2 = ex2.headers.get('set-cookie').split(';')[0];

    // 兑换后两枚预览 cookie 都放行。
    assert.equal((await fetch(`${s.base}/api/forward-auth`, { headers: { 'x-forwarded-host': HOST, Cookie: cookie1 } })).status, 200);
    assert.equal((await fetch(`${s.base}/api/forward-auth`, { headers: { 'x-forwarded-host': HOST, Cookie: cookie2 } })).status, 200);

    // 设备 1 登出 ⇒ 它的登录会话与预览凭证一起失效。
    const out = await fetch(`${s.base}/api/auth/logout`, { method: 'POST', headers: { Cookie: 'fde_session_dev=loginTok1' } });
    assert.equal(out.status, 204);

    const after1 = await fetch(`${s.base}/api/forward-auth`, { headers: { 'x-forwarded-host': HOST, Cookie: cookie1 } });
    assert.equal(after1.status, 401, '登出后旧预览 cookie 必须 401（回收前这里是 200 —— 本单主症状）');
    const body1 = await after1.json();
    assert.equal(body1.error.code, 'preview_session_invalid');

    // 设备 2 不受连坐（血缘按 login_session 命中，不是按 user）。
    assert.equal((await fetch(`${s.base}/api/forward-auth`, { headers: { 'x-forwarded-host': HOST, Cookie: cookie2 } })).status, 200,
      '另一登录会话的预览 cookie 不得被连坐（方案 B 的多设备语义）');
    // 设备 1 自己的登录态也确实没了（登出本身语义不回归）。
    assert.equal((await fetch(`${s.base}/api/me`, { headers: { Cookie: 'fde_session_dev=loginTok1' } })).status, 401);
  } finally {
    await s.close();
  }
});

// #997：bootstrap（ticket → 302）是整条链路里唯一能把 Set-Cookie 递到浏览器的一格（Traefik 只透传非 2xx），
// 所以它下发的预览 cookie 必须是**会话 cookie**：否则 Max-Age 会变成「从点开那一刻起算的绝对时钟」。
test('#997 bootstrap 302 下发的预览 cookie 不带 Max-Age（会话 cookie）', async () => {
  const HOST = 'alice-p-4000.fde.erix.vip';
  const grants = [];
  let grantSeq = 1;
  const sessions = [];
  const user = {
    id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice',
    auth_source: 'local', status: 'active', password_hash: null, totp_secret: null, last_totp_step: null,
  };
  const hashOf = (t) => hashToken(t);
  const pool = {
    async query(sql, params = []) {
      if (sql.includes('schema_migrations')) return { rows: [{ version: '0000_baseline' }] };
      // #1011：同上——本用例也不登录，那条 login 假分支已删（变异验证过：不被喂到）。
      if (sql.includes('INSERT INTO login_sessions')) {
        sessions.push({ id: `ls${params[1]}`, user_id: user.id, token_hash: params[1], revoked_at: null, expires_at: new Date(Date.now() + 3.6e6), last_seen_at: new Date() });
        return { rows: [] };
      }
      if (sql.includes('FROM login_sessions s') && sql.includes('JOIN users')) {
        const h = params[0];
        const s = sessions.find((x) => x.token_hash === h && x.revoked_at === null);
        if (!s) return { rows: [] };
        return { rows: [{ id: user.id, login: user.login, display_name: user.display_name, role: user.role, fde_name: user.fde_name, auth_source: user.auth_source, status: user.status, must_change_password: false, session_id: s.id, expires_at: s.expires_at, last_seen_at: s.last_seen_at }] };
      }
      if (sql.includes('FROM port_allocations WHERE id = $1')) {
        return { rows: [{ id: 'pa1', fde_id: user.id, state: 'allocated', exposure: 'private', hostname: HOST, url: `https://${HOST}` }] };
      }
      if (sql.includes('INSERT INTO preview_grants')) {
        grants.push({ id: `g${grantSeq++}`, token_hash: params[0], user_id: params[1], issuer_id: params[2] ?? null, allocation_id: sql.includes("'session'") ? params[2] : params[3], kind: sql.includes("'session'") ? 'session' : 'ticket', state: 'active', expires_at: new Date(Date.now() + 900_000), used_at: null, revoked_at: null, parent_ticket_id: sql.includes("'session'") ? params[3] : null, login_session_id: sql.includes("'session'") ? params[5] : params[7] });
        return { rows: [] };
      }
      if (sql.includes('FROM port_allocations a')) {
        return { rows: [{ id: 'pa1', fde_id: user.id, state: 'active', exposure: 'private', hostname: HOST, fde_name: 'alice', user_status: 'active' }] };
      }
      if (sql.includes("FROM preview_grants WHERE token_hash = $1 AND kind = 'ticket'")) {
        const g = grants.find((x) => x.token_hash === params[0] && x.kind === 'ticket');
        return { rows: g ? [{ ...g }] : [] };
      }
      if (sql.includes("SET state = 'used', used_at = now()")) {
        const g = grants.find((x) => x.id === params[0]);
        if (g && g.state === 'active' && g.used_at == null) { g.state = 'used'; g.used_at = new Date(); return { rows: [{ id: g.id }] }; }
        return { rows: [] };
      }
      if (sql.includes('FROM users u JOIN roles r ON r.id = u.role_id')) return { rows: [{ id: user.id, is_admin: user.role === 'admin', status: user.status }] };
      if (sql.includes('UPDATE preview_grants SET expires_at')) return { rows: [] };
      return { rows: [] };
    },
    async connect() { return { query: (s, p) => this.query(s, p), release() {} }; },
    async end() {},
  };
  // override 里的 maxAge: 900 故意留着：实现已不再读它（会话 cookie，#997）。
  const s = await startServer({ pool, overrides: {
    previewTicketTtlSeconds: 60,
    previewSessionTtlSeconds: 900,
    previewSessionSigningKey: 'test-key-997-boot',
    previewCookie: { name: 'fde_preview_dev', secure: false, httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 900 },
    cookie: { name: 'fde_session_dev', secure: false, httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 3600 },
  } });
  try {
    sessions.push({ id: 'ls-dev1', user_id: user.id, token_hash: hashOf('loginTok1'), revoked_at: null, expires_at: new Date(Date.now() + 3.6e6), last_seen_at: new Date() });
    const t1 = await fetch(`${s.base}/api/ports/pa1/preview-ticket`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'fde_session_dev=loginTok1' }, body: '{}' });
    assert.equal(t1.status, 201, `签票应 201，实际 ${t1.status}`);
    const { ticket } = await t1.json();
    // redirect: 'manual'：302 的 Location 指向预览域名，fetch 不许自动跟。
    const res = await fetch(`${s.base}/api/forward-auth`, {
      headers: { 'x-forwarded-host': HOST, 'x-forwarded-uri': `/?preview_ticket=${ticket}` },
      redirect: 'manual',
    });
    assert.equal(res.status, 302, `ticket 兑换应 302，实际 ${res.status}`);
    // 逐条查（同上：合并值会掩盖多枚 cookie）。bootstrap 这一跳是唯一能把 cookie 递到浏览器的一格。
    const setCookies = res.headers.getSetCookie();
    assert.equal(setCookies.length, 1, `兑换只该发一枚 cookie，实发 ${setCookies.length} 枚：${JSON.stringify(setCookies)}`);
    for (const setCookie of setCookies) {
      assert.doesNotMatch(setCookie, /Max-Age=/i,
        `bootstrap 302 的预览 cookie 必须是会话 cookie，不得带 Max-Age（实得 ${setCookie}）`);
      assert.doesNotMatch(setCookie, /Expires=/i,
        `bootstrap 302 的预览 cookie 必须是会话 cookie，不得带 Expires（实得 ${setCookie}）`);
      assert.match(setCookie, /Path=\//);
      assert.match(setCookie, /HttpOnly/);
    }
  } finally {
    await s.close();
  }
});
