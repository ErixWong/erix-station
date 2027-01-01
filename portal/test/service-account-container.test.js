// 单测：#20721 service account container（用户裁决：建账号即入队，onboarding + provisioner reconcile
// 异步收敛出容器；service 按 `fde_name` 分岔，不按 `account_type` 一刀切）。
// 钉子清单：
//   ① service + fde_name（reviewer）⇒ 建号端点入开户队列（带 llm 绑定）、无 git host 时
//     `fde_git_accounts` **不插行**（NOT NULL 列，跳过 INSERT）；
//   ② service 无 fde_name（manager）⇒ 不入队、不校验 llm（与 PR #1401 现状一字不差）；
//   ③ human ⇒ 行为一字不变（缺 git_host_id 仍 400 指到 git_host_id）；
//   ④ claimOne 的 SQL 是 `LEFT JOIN fde_git_accounts` 且选 `u.account_type`；provision 步守卫：
//     `service` + 无 git host 放行（provision 收到 gitHostId=null），human 无 git host 仍拒；
//   ⑤ 形状断言：http.js 的 llm 校验条件不再被 `isServiceCreate` 一刀切（按 isManagerShape 分岔）。
// 隔离约定（docs/testing.md §2.1）：手写假池，零真 DB、零容器。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as auth from '../src/auth.js';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import { enqueueOnboarding, runOnboardingOnce } from '../src/onboarding.js';
import { FakePool } from './fake-pool.js';

const ADMIN = {
  id: 'a0000000-0000-4000-8000-000000000001', login: 'admin', display_name: 'Admin',
  role: 'admin', fde_name: null, auth_source: 'local', status: 'active',
};
const GIT_HOST_ID = 'c0000000-0000-4000-8000-000000000011';

function svcConfig(staticDir) {
  return {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 5, windowMs: 900000, blockMs: 60000, maxEntries: 100 },
    totpRateLimit: { maxFailures: 5, windowMs: 900000, blockMs: 60000, perTokenMaxFailures: 5, maxEntries: 100 },
    kdfConcurrency: 2,
    kdfQueueLimit: 100,
    kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128,
    maxPasswordLength: 512,
    staticDir,
    baseDomain: 'fde.erix.test',
  };
}

/** 建号端点假池：在 FakePool 之上钉 enqueue / git 账号两条 SQL 的**发生次数与参数**。 */
class CreatePool extends FakePool {
  constructor(options) {
    super(options);
    this.gitHostQueries = 0;
    this.onboardingInserts = [];
    this.gitAccountInserts = 0;
  }

  async query(sql, params = []) {
    if (sql.includes('SELECT id, provider, enabled FROM git_hosts')) {
      this.gitHostQueries += 1;
      // ①b：传了已知 host ⇒ 按 SQL 语义返回启用行（provider 非 azure）；未知 id ⇒ 0 行。
      return params[0] === GIT_HOST_ID
        ? { rows: [{ id: GIT_HOST_ID, provider: 'gitea', enabled: true }] }
        : { rows: [] };
    }
    if (sql.includes('INSERT INTO fde_onboarding')) {
      this.onboardingInserts.push(params);
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO fde_git_accounts')) {
      this.gitAccountInserts += 1;
      return { rows: [] };
    }
    if (/^INSERT INTO users/.test(sql.trim())) {
      const [login, email, displayName, roleId, passwordHash, totpSecret, fdeName] = params;
      const isSvc = /'service'/.test(sql);
      const row = {
        id: `svc-${this.users.length + 1}`, login, email, display_name: displayName, role_id: roleId,
        fde_name: fdeName ?? null, auth_source: 'local', status: 'active', password_hash: passwordHash,
        totp_secret: totpSecret, account_type: isSvc ? 'service' : 'human',
        must_change_password: !isSvc,
        password_login_enabled: !isSvc, totp_login_enabled: !isSvc, mail_otp_enabled: !isSvc,
      };
      this.users.push(row);
      return { rows: [row] };
    }
    if (/SELECT name, is_admin FROM roles WHERE id = \$1/.test(sql)) {
      const role = this.roles?.find((r) => r.id === params[0]);
      return { rows: role ? [{ name: role.name, is_admin: role.is_admin }] : [] };
    }
    return super.query(sql, params);
  }
}

function makeLlmGateway(calls) {
  return {
    async listCredentials() {
      calls.n += 1;
      return { credentials: [{ credential_name: 'mock-provider', credential_info: { credential_name: 'mock-provider' } }] };
    },
    async listModels() {
      calls.n += 1;
      return { data: [{ model_name: 'mock-chat', litellm_params: { litellm_credential_name: 'mock-provider' },
        model_info: { id: 'mock-main', type: 'text', tool_calling: true,
          input_cost_per_token: 0.000001, output_cost_per_token: 0.000002,
          cache_read_input_token_cost: 0.0000001, cache_creation_input_token_cost: 0 } }] };
    },
  };
}

async function withServer(pool, fn) {
  const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-20721-'));
  const llmCalls = { n: 0 };
  const server = createServer({ pool, config: svcConfig(staticDir), llmGateway: makeLlmGateway(llmCalls) });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await fn(base, llmCalls);
  } finally {
    await new Promise((res) => server.close(res));
    fs.rmSync(staticDir, { recursive: true, maxRetries: 3 });
  }
}

function bootPool() {
  const pool = new CreatePool({ users: [ADMIN] });
  pool.sessions.push({
    id: 's1', user_id: ADMIN.id, token_hash: auth.hashToken('tok-20721'),
    created_at: new Date(), expires_at: new Date(Date.now() + 3_600_000), last_seen_at: new Date(), revoked_at: null,
  });
  return pool;
}

const H = { 'content-type': 'application/json', cookie: 'fde_session_dev=tok-20721' };

// ---------------------------------------------------------------------------
// ① + ② + ③：建号端点按 `fde_name` 分岔
// ---------------------------------------------------------------------------
test('① service + fde_name（reviewer）⇒ 入开户队列且带 llm 绑定；无 git host ⇒ fde_git_accounts 不插行', async () => {
  const pool = bootPool();
  await withServer(pool, async (base, llmCalls) => {
    const before = llmCalls.n;
    const res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({
        login: 'rev-bot', email: 'rev@example.test', display_name: 'Rev Bot',
        account_type: 'service', fde_name: 'rev-bot',
        llm: { provider_id: 'mock-provider', main_model_id: 'mock-main' },
      }),
    });
    assert.equal(res.status, 201, JSON.stringify(await res.clone().json().catch(() => null)));
    const body = await res.json();
    assert.ok(body.onboarding, 'reviewer 有容器形态 ⇒ 响应 onboarding 非 null（pending 初始态）');
    assert.equal(body.onboarding.state, 'pending');
    assert.equal(pool.onboardingInserts.length, 1, 'reviewer 必须入开户队列');
    const steps = JSON.parse(pool.onboardingInserts[0][1]);
    assert.equal(steps['llm-binding'].models.main_model_id, 'mock-main', '入队必须带 llm 绑定');
    assert.ok(llmCalls.n > before, 'reviewer 的 llm 选择必须经 validateFdeLlmSelection 校验');
    assert.equal(pool.gitHostQueries, 0, '未传 git host ⇒ 不查 git_hosts（service 可选口径不变）');
    assert.equal(pool.gitAccountInserts, 0, 'git_host_id 为 NOT NULL ⇒ 无 git host 时 fde_git_accounts 必须跳过 INSERT');
  });
});

test('①b reviewer 传了 git host ⇒ 照旧查表并写 fde_git_accounts（跳过只针对 null）', async () => {
  const pool = bootPool();
  await withServer(pool, async (base) => {
    const res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({
        login: 'rev-bot2', email: 'rev2@example.test', account_type: 'service', fde_name: 'rev-bot2',
        git_host_id: GIT_HOST_ID,
        llm: { provider_id: 'mock-provider', main_model_id: 'mock-main' },
      }),
    });
    assert.equal(res.status, 201, JSON.stringify(await res.clone().json().catch(() => null)));
    assert.equal(pool.gitHostQueries, 1, '给了 git host 就要按存在性/启用校验');
    assert.equal(pool.gitAccountInserts, 1);
  });
});

test('② service 无 fde_name（manager）⇒ 不入队、不校验 llm（与现状一致）', async () => {
  const pool = bootPool();
  await withServer(pool, async (base, llmCalls) => {
    const before = llmCalls.n;
    const res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ login: 'mgr-bot', email: 'mgr@example.test', account_type: 'service' }),
    });
    assert.equal(res.status, 201, JSON.stringify(await res.clone().json().catch(() => null)));
    const body = await res.json();
    assert.equal(body.onboarding, null, 'manager 无容器形态 ⇒ onboarding 为 null（现状不动）');
    assert.equal(pool.onboardingInserts.length, 0);
    assert.equal(llmCalls.n, before, 'manager 不得触发 LLM 目录校验');
    assert.equal(pool.gitAccountInserts, 0);
  });
});

test('③ human 行为一字不变：缺 git_host_id 仍 400 且指到 git_host_id；入队路径照旧', async () => {
  const pool = bootPool();
  await withServer(pool, async (base) => {
    const res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({
        login: 'human-1', email: 'h1@example.test', password: 'Passw0rd!xyz',
        fde_name: 'human-1', llm: { provider_id: 'mock-provider', main_model_id: 'mock-main' },
      }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.details.field, 'git_host_id');
    assert.equal(pool.onboardingInserts.length, 0, '被 400 拦下时不得入队');
  });
});

// ---------------------------------------------------------------------------
// ④a enqueueOnboarding：gitHostId == null ⇒ 跳过 fde_git_accounts INSERT
// ---------------------------------------------------------------------------
test('④a enqueueOnboarding：gitHostId=null 跳过 fde_git_accounts INSERT；给了则照写', async () => {
  const seen = [];
  const client = { async query(sql) { seen.push(sql); return { rows: [] }; } };
  await enqueueOnboarding(client, {
    fdeId: 'u-1', gitHostId: null, llm: { provider_id: 'p', main_model_id: 'm' },
  });
  assert.ok(seen.some((s) => s.includes('INSERT INTO fde_onboarding')));
  assert.ok(!seen.some((s) => s.includes('INSERT INTO fde_git_accounts')), 'NOT NULL 列不得被插 null');

  seen.length = 0;
  await enqueueOnboarding(client, {
    fdeId: 'u-2', gitHostId: GIT_HOST_ID, llm: { provider_id: 'p', main_model_id: 'm' },
  });
  assert.ok(seen.some((s) => s.includes('INSERT INTO fde_git_accounts')), '给了 git host 必须照写（human 路径零变化）');
});

// ---------------------------------------------------------------------------
// ④b claimOne SQL 形状 + provision 步守卫按主体类别分岗
// ---------------------------------------------------------------------------
class RunnerPool {
  constructor({ accountType = 'service', gitHostId = null } = {}) {
    this.accountType = accountType;
    this.gitHostId = gitHostId;
    this.steps = {
      provision: { state: 'pending' },
      materialize: { state: 'pending' },
      // llm 绑定不是本用例的靶子（① 已在端点层钉过）：钉成 done，让守卫测试只看 provision 步。
      'llm-binding': { state: 'done' },
    };
    this.claimSql = '';
    this.outbox = [];
    this.revision = 0;
  }

  async connect() {
    return { query: (sql, params) => this.query(sql, params), release() {} };
  }

  async query(sql, params = []) {
    if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return { rows: [] };
    if (sql.includes('FROM fde_onboarding o')) {
      this.claimSql = sql;
      return { rows: [{
        fde_id: 'u-1', steps: structuredClone(this.steps), fde_name: 'rev-bot',
        account_type: this.accountType, git_host_id: this.gitHostId,
      }] };
    }
    if (sql.includes("UPDATE fde_onboarding") && sql.includes("SET state = 'running'")) {
      return { rows: [{ attempt: 1 }] };
    }
    if (sql.includes('jsonb_set')) return { rows: [] };
    if (sql.includes('INSERT INTO materialize_revisions')) {
      this.revision += 1;
      return { rows: [{ revision: this.revision }] };
    }
    if (sql.includes('INSERT INTO materialize_outbox')) {
      const [fdeId, op, revision, payload] = params;
      this.outbox.push({ fde_id: fdeId, op, revision, state: 'pending', payload: JSON.parse(payload) });
      return { rows: [] };
    }
    if (sql.includes('SELECT state, last_error FROM materialize_outbox')) {
      const row = this.outbox.find((e) => e.fde_id === params[0] && e.revision === params[1]);
      return { rows: row ? [{ state: row.state, last_error: row.last_error ?? null }] : [] };
    }
    if (sql.includes('SELECT status FROM users')) return { rows: [{ status: 'active' }] };
    if (sql.includes("SET state = 'done'") || sql.includes('SET state = $2')) return { rows: [] };
    if (sql.includes("SET state = 'failed'")) return { rows: [] };
    if (sql.includes('SELECT state, steps, last_error FROM fde_onboarding')) {
      return { rows: [{ state: 'running', steps: structuredClone(this.steps), last_error: null }] };
    }
    throw new Error(`Unexpected query: ${sql}`);
  }
}

async function runOnce(opts) {
  const pool = new RunnerPool(opts);
  const provisioned = [];
  const out = await runOnboardingOnce(pool, {}, {
    docker: {},
    log: { warn() {} },
    provision: async (p, c, arg) => { provisioned.push(arg); },
    bindLlm: async () => {},
    materialize: async (targetPool) => { targetPool.outbox.at(-1).state = 'published'; },
  });
  return { pool, provisioned, out };
}

test('④b claimOne 的 SQL：LEFT JOIN fde_git_accounts 且多选 u.account_type', async () => {
  const { pool } = await runOnce({ accountType: 'service', gitHostId: null });
  assert.match(pool.claimSql, /LEFT JOIN fde_git_accounts a ON a\.fde_id = o\.fde_id/,
    'INNER JOIN 会把无 git host 的 reviewer 整行筛掉');
  assert.match(pool.claimSql, /u\.account_type/, 'provision 守卫需要主体类别');
});

test('④b service + 无 git host ⇒ 通过 provision 步守卫（provision 收到 gitHostId=null）', async () => {
  const { provisioned, out } = await runOnce({ accountType: 'service', gitHostId: null });
  assert.equal(provisioned.length, 1, '守卫必须放行，provision 被调用');
  assert.ok('gitHostId' in provisioned[0]);
  assert.equal(provisioned[0].gitHostId ?? null, null);
  assert.notEqual(out?.state, 'failed', JSON.stringify(out?.steps ?? out));
});

test('④b human + 无 git host ⇒ 仍 fail-closed（守卫只按主体类别放行 service）', async () => {
  const { provisioned, out } = await runOnce({ accountType: 'human', gitHostId: null });
  assert.equal(provisioned.length, 0, 'human 无 git host 不得进 provision');
  assert.equal(out.state, 'failed');
  assert.match(out.error, /git host assignment/);
});

// ---------------------------------------------------------------------------
// ⑤ 形状断言：llm 校验条件不再被 isServiceCreate 一刀切
// ---------------------------------------------------------------------------
test('⑤ http.js 的 llm 校验/enqueue 条件按 isManagerShape（service∧无 fde_name）分岔，不再 isServiceCreate 一刀切', () => {
  const src = fs.readFileSync(new URL('../src/http.js', import.meta.url), 'utf8');
  assert.doesNotMatch(
    src,
    /const llmSelection = isServiceCreate \? null : await llm\.validateFdeLlmSelection/,
    '「service 一律跳过 LLM 校验」的一刀切必须消失',
  );
  assert.match(src, /const isManagerShape = isServiceCreate && !body\?\.fde_name;/);
  assert.match(src, /const llmSelection = isManagerShape \? null : await llm\.validateFdeLlmSelection/);
  assert.match(src, /onboardingStatus = isManagerShape \? null : await onboarding\.enqueueOnboarding/);
});
