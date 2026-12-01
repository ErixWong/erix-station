/**
 * issue #986 片 A2 验收：LLM 管理面四类写操作补审计（`docs/design/admin-audit.md` §3 值面 / §5 类 3）。
 *
 * 这些审计写在 **HTTP handler 里**（远端 LiteLLM 调用成功之后），所以本文件用 `createServer` + 假网关
 * 驱动真实端点，再用一个继承 `FakePool` 的**记录型假池**捕获「真正发给 DB 的那条 audit_log INSERT」，
 * 逐字面量钉住 9 个动作的 ① action 常量、② target、③ details 键形状、④ actor_id。
 * 外加两条红线：
 *   - **凭据红线**：provider created/updated 的 details 里不出现传入的 credential_values 明文；
 *   - **类 3 口径**：审计 INSERT 抛错 ⇒ 业务仍返回成功、`log.error('audit_write_failed')` 被调、
 *     且审计 INSERT **被尝试 2 次**（1 次 + retry 1 次）。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import { hashToken } from '../src/auth.js';
import { FakePool } from './fake-pool.js';
import { ACTIONS } from '../shared/audit-actions.js';

const ACTOR = '00000000-0000-4000-8000-000000000a01';
const ADMIN_TOKEN = 'llm-audit-admin-token';

// ── 记录型假池：捕获 audit_log INSERT、统计尝试次数、（budget 用）模拟 fde_llm_bindings 读 ─────────────
class RecorderPool extends FakePool {
  constructor(opts = {}) {
    super(opts);
    this.auditAttempts = 0; // audit_log INSERT 被尝试的次数（含 retry，即便失败也计）
    this.binding = opts.binding ?? null; // { fde_id, provider_id, api_key, generation, budget_usd, budget_period }
  }

  async query(sql, params = []) {
    if (sql.includes('INSERT INTO audit_log')) this.auditAttempts += 1;
    // budget 端点会读 fde_llm_bindings（DB 真相）；其余 SQL 交给基类（会话鉴权等）。
    if (this.binding && sql.includes("SELECT id FROM users WHERE fde_name = $1 AND status = 'active'")) {
      return { rows: [{ id: this.binding.fde_id }] };
    }
    if (this.binding && sql.includes('FROM fde_llm_bindings') && sql.includes('FOR UPDATE')) {
      // setFdeBudget 事务内的 FOR UPDATE 重读：key/generation 未变 ⇒ 允许 UPDATE。
      return { rows: [{ api_key: this.binding.api_key, generation: this.binding.generation }] };
    }
    if (this.binding && sql.includes('FROM fde_llm_bindings') && sql.includes('budget_usd')) {
      // getFdeLlmConfig 的全列读（含 budget_usd/budget_period）——budget 的 DB 真相。
      return { rows: [{
        provider_id: this.binding.provider_id, api_key: this.binding.api_key, gateway: 'litellm',
        gateway_user_id: null, key_id: null, key_alias: 'k', state: 'active',
        main_model_id: 'm1', main_model_name: 'call-x',
        embedding_model_id: null, embedding_model_name: null,
        vision_model_id: null, vision_model_name: null,
        budget_usd: this.binding.budget_usd, budget_period: this.binding.budget_period,
      }] };
    }
    if (this.binding && sql.includes('api_key, generation FROM fde_llm_bindings')) {
      return { rows: [{ api_key: this.binding.api_key, generation: this.binding.generation }] };
    }
    if (this.binding && sql.includes('UPDATE fde_llm_bindings SET budget_usd')) {
      this.binding.budget_usd = params[1];
      this.binding.budget_period = params[2];
      return { rows: [], rowCount: 1 };
    }
    return super.query(sql, params);
  }
}

// 从假池里取「最后一条被记下的审计」，details 解析回对象（FakePool 存的是 INSERT 的 jsonb 参数字符串）。
function lastAudit(pool) {
  const hit = pool.audit.at(-1);
  assert.ok(hit, '应至少有一条 audit_log INSERT 被记录');
  return { ...hit, details: JSON.parse(hit.details) };
}

// ── 假网关：providers / models / block-unblock / budget 用到的网关方法，返回可预测的形状 ─────────────
function fakeGateway() {
  const creds = [{ credential_name: 'prov-x', credential_info: { credential_name: 'prov-x' } }];
  const models = [{
    model_name: 'call-y',
    litellm_params: { litellm_credential_name: 'prov-x' },
    model_info: { id: 'm1' },
  }];
  return {
    async listCredentials() { return { credentials: creds }; },
    async createCredential(b) {
      creds.push({ credential_name: b.credential_name });
      // 回显 credential_values：证明「即便网关回显了凭据值，details 也只记键名、不含值」。
      return { credential_name: b.credential_name, credential_info: b.credential_info ?? {}, credential_values: b.credential_values ?? {} };
    },
    async updateCredential(name, b) { return { credential_name: name, credential_info: b.credential_info ?? {}, credential_values: b.credential_values ?? {} }; },
    async deleteCredential() { return { deleted: true }; },
    async listModels() { return { data: models }; },
    async createModel(b) {
      models.push({ model_name: b.model_name, litellm_params: { litellm_credential_name: b.litellm_params.litellm_credential_name }, model_info: { id: 'm-new' } });
      // 原始响应形状（createModel 不走 toModel）：id 在 model_info.id。
      return { model_info: { id: 'm-new' }, model_name: b.model_name };
    },
    async updateModel() { return { ok: true }; },
    async deleteModel() { return { deleted: true }; },
    async blockModel() { return { blocked: true }; },
    async unblockModel() { return { blocked: false }; },
    async updateKey() { return { ok: true }; },
    async keyInfo() { return { info: {} }; },
  };
}

// ── 起服务：静态目录 + dev-http cookie；log 记录 error 供类 3 断言 ─────────────────────────────────
const tmpDirs = [];
after(() => { while (tmpDirs.length) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true }); });

async function startServer({ pool, gateway, log }) {
  const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-audit-static-'));
  tmpDirs.push(staticDir);
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    maxLoginLength: 128,
    maxPasswordLength: 256,
    loginRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 10000 },
    totpRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, perTokenMaxFailures: 5, maxEntries: 10000 },
    staticDir,
  };
  const server = createServer({ pool, config, llmGateway: gateway ?? fakeGateway(), log });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { base, pool, close: () => new Promise((res) => server.close(res)) };
}

function makePool() {
  const admin = {
    id: ACTOR, login: 'admin', display_name: 'Admin', role: 'admin',
    fde_name: null, auth_source: 'local', status: 'active',
  };
  const pool = new RecorderPool({ users: [admin] });
  pool.sessions.push({
    id: 'llm-audit-session', user_id: ACTOR, token_hash: hashToken(ADMIN_TOKEN),
    created_at: new Date(), expires_at: new Date(Date.now() + 3_600_000), last_seen_at: new Date(), revoked_at: null,
  });
  return pool;
}
const HDRS = { 'content-type': 'application/json', cookie: `fde_session_dev=${ADMIN_TOKEN}` };

// 每条：跑一个业务操作 → 断言 action/target/details/actor_id。`run(s)` 返回响应状态。
async function withServer(run) {
  const pool = makePool();
  const s = await startServer({ pool });
  try { return { status: await run(s), pool }; } finally { await s.close(); }
}

test('admin.llm_provider_created：target/details 形状对、credential_keys 只列键名、值不入账', async () => {
  const { status, pool } = await withServer((s) => fetch(`${s.base}/api/admin/llm/providers`, {
    method: 'POST', headers: HDRS,
    body: JSON.stringify({ name: 'prov-x', base_url: 'https://api.example.test', enabled: true, credential_values: { api_key: 'sk-leak-7788' } }),
  }).then((r) => r.status));
  assert.equal(status, 201);
  const a = lastAudit(pool);
  assert.equal(a.actor_id, ACTOR);
  assert.equal(a.action, ACTIONS.ADMIN_LLM_PROVIDER_CREATED);
  assert.equal(a.action, 'admin.llm_provider_created');
  assert.equal(a.target, 'prov-x');
  assert.deepEqual(Object.keys(a.details).sort(), ['base_url', 'credential_keys', 'enabled', 'name']);
  assert.equal(a.details.name, 'prov-x');
  assert.equal(a.details.base_url, 'https://api.example.test');
  assert.equal(a.details.enabled, true);
  assert.deepEqual(a.details.credential_keys, ['api_key']);
  // 凭据红线：明文绝不进 details
  assert.equal(JSON.stringify(a.details).includes('sk-leak-7788'), false);
});

test('admin.llm_provider_updated：fields=patch 键名、两个布尔形状、凭据值不入账', async () => {
  const { status, pool } = await withServer((s) => fetch(`${s.base}/api/admin/llm/providers/prov-x`, {
    method: 'PATCH', headers: HDRS,
    body: JSON.stringify({ base_url: 'https://new.example.test', credential_values: { api_key: 'sk-rotate-5566' } }),
  }).then((r) => r.status));
  assert.equal(status, 200);
  const a = lastAudit(pool);
  assert.equal(a.action, ACTIONS.ADMIN_LLM_PROVIDER_UPDATED);
  assert.equal(a.action, 'admin.llm_provider_updated');
  assert.equal(a.target, 'prov-x');
  assert.deepEqual(a.details.fields, ['base_url', 'credential_values']);
  assert.equal(a.details.base_url_changed, true);
  assert.equal(a.details.credential_rotated, true);
  assert.equal(JSON.stringify(a.details).includes('sk-rotate-5566'), false);
  assert.equal(JSON.stringify(a.details).includes('https://new.example.test'), false); // 只给「改没改」，不记 base_url 值
});

test('admin.llm_provider_deleted：details.name = 被删 provider 名', async () => {
  const { status, pool } = await withServer((s) => fetch(`${s.base}/api/admin/llm/providers/prov-x`, {
    method: 'DELETE', headers: HDRS,
  }).then((r) => r.status));
  assert.equal(status, 204);
  const a = lastAudit(pool);
  assert.equal(a.action, ACTIONS.ADMIN_LLM_PROVIDER_DELETED);
  assert.equal(a.action, 'admin.llm_provider_deleted');
  assert.equal(a.target, 'prov-x');
  assert.deepEqual(a.details, { name: 'prov-x' });
});

test('admin.llm_model_created：target=model id、details 标量、不记凭据', async () => {
  const { status, pool } = await withServer((s) => fetch(`${s.base}/api/admin/llm/providers/prov-x/models`, {
    method: 'POST', headers: HDRS,
    body: JSON.stringify({ model_name: 'call-x', model: 'gpt-4o' }),
  }).then((r) => r.status));
  assert.equal(status, 201);
  const a = lastAudit(pool);
  assert.equal(a.action, ACTIONS.ADMIN_LLM_MODEL_CREATED);
  assert.equal(a.action, 'admin.llm_model_created');
  assert.equal(a.target, 'm-new');
  assert.deepEqual(Object.keys(a.details).sort(), ['call_name', 'enabled', 'model_id', 'provider_id']);
  assert.equal(a.details.model_id, 'm-new');
  assert.equal(a.details.provider_id, 'prov-x');
  assert.equal(a.details.call_name, 'call-x');
  assert.equal(a.details.enabled, true);
});

test('admin.llm_model_updated：details 取 updateModel 回的 toModel 标量', async () => {
  const { status, pool } = await withServer((s) => fetch(`${s.base}/api/admin/llm/models/m1`, {
    method: 'PATCH', headers: HDRS, body: JSON.stringify({ name: 'Renamed' }),
  }).then((r) => r.status));
  assert.equal(status, 200);
  const a = lastAudit(pool);
  assert.equal(a.action, ACTIONS.ADMIN_LLM_MODEL_UPDATED);
  assert.equal(a.action, 'admin.llm_model_updated');
  assert.equal(a.target, 'm1');
  assert.equal(a.details.model_id, 'm1');
  assert.equal(a.details.provider_id, 'prov-x');
  assert.equal(a.details.call_name, 'call-y');
  assert.equal(a.details.enabled, true);
});

test('admin.llm_model_deleted：details.model_id = 被删 model id', async () => {
  const { status, pool } = await withServer((s) => fetch(`${s.base}/api/admin/llm/models/m1`, {
    method: 'DELETE', headers: HDRS,
  }).then((r) => r.status));
  assert.equal(status, 204);
  const a = lastAudit(pool);
  assert.equal(a.action, ACTIONS.ADMIN_LLM_MODEL_DELETED);
  assert.equal(a.action, 'admin.llm_model_deleted');
  assert.equal(a.target, 'm1');
  assert.deepEqual(a.details, { model_id: 'm1' });
});

test('admin.llm_model_blocked / _unblocked：target=model id、details={model_id}', async () => {
  for (const [verb, action] of [['block', 'admin.llm_model_blocked'], ['unblock', 'admin.llm_model_unblocked']]) {
    const { status, pool } = await withServer((s) => fetch(`${s.base}/api/admin/llm/models/m1/${verb}`, {
      method: 'POST', headers: HDRS,
    }).then((r) => r.status));
    assert.equal(status, 200);
    const a = lastAudit(pool);
    assert.equal(a.action, action);
    assert.equal(a.target, 'm1');
    assert.deepEqual(a.details, { model_id: 'm1' });
  }
});

test('admin.llm_budget_updated：details 记新旧额度，previous_* 来自写前 DB 真相', async () => {
  const admin = { id: ACTOR, login: 'admin', display_name: 'Admin', role: 'admin', fde_name: null, auth_source: 'local', status: 'active' };
  const pool = new RecorderPool({
    users: [admin, { id: 'fde-1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice', auth_source: 'local', status: 'active' }],
    binding: { fde_id: 'fde-1', provider_id: 'prov-x', api_key: 'sk-binding', generation: 3, budget_usd: 10, budget_period: '1d' },
  });
  pool.sessions.push({
    id: 'llm-audit-session', user_id: ACTOR, token_hash: hashToken(ADMIN_TOKEN),
    created_at: new Date(), expires_at: new Date(Date.now() + 3_600_000), last_seen_at: new Date(), revoked_at: null,
  });
  const s = await startServer({ pool });
  try {
    const r = await fetch(`${s.base}/api/admin/fdes/alice/llm/budget`, {
      method: 'PUT', headers: HDRS, body: JSON.stringify({ budget_usd: 50, budget_period: '1mo' }),
    });
    assert.equal(r.status, 200);
    const a = lastAudit(pool);
    assert.equal(a.action, ACTIONS.ADMIN_LLM_BUDGET_UPDATED);
    assert.equal(a.action, 'admin.llm_budget_updated');
    assert.equal(a.target, 'alice');
    assert.deepEqual(a.details, {
      budget_usd: 50, budget_period: '1mo', previous_budget_usd: 10, previous_budget_period: '1d',
    });
  } finally { await s.close(); }
});

// ── 类 3 口径：审计 INSERT 抛错 ⇒ 业务不抛、log.error 记 audit_write_failed、重试了一次（尝试 2 次）────
test('类3：audit INSERT 抛错 ⇒ 业务仍成功、log.error(audit_write_failed)、INSERT 被尝试 2 次', async () => {
  const pool = makePool();
  pool.failAudit = true; // FakePool：audit INSERT 抛注入错
  const errors = [];
  const log = { log() {}, warn() {}, error: (msg, meta) => errors.push([msg, meta]) };
  const s = await startServer({ pool, log });
  try {
    const r = await fetch(`${s.base}/api/admin/llm/providers`, {
      method: 'POST', headers: HDRS, body: JSON.stringify({ name: 'prov-y', credential_values: { api_key: 'sk-x' } }),
    });
    // 业务不抛：远端已生效 ⇒ 仍 201
    assert.equal(r.status, 201);
    // 尝试 2 次（1 次 + retry 1 次）
    assert.equal(pool.auditAttempts, 2, '审计 INSERT 应被尝试恰好 2 次（retry 1 次）');
    // 没有一行真入账（都抛了）
    assert.equal(pool.audit.length, 0);
    // log.error 被调，带 audit_write_failed + action/target
    const hit = errors.find(([m]) => m === 'audit_write_failed');
    assert.ok(hit, 'log.error 应记一条 audit_write_failed');
    assert.equal(hit[1].action, 'admin.llm_provider_created');
    assert.equal(hit[1].target, 'prov-y');
    assert.ok(typeof hit[1].error === 'string' && hit[1].error.length > 0);
  } finally { await s.close(); }
});
