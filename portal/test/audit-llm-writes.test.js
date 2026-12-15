/**
 * issue #986 片 A2 验收：LLM 管理面四类写操作补审计（`docs/design/admin-audit.md` §3 值面 / §5 类 3）。
 *
 * 这些审计写在 **HTTP handler 里**（远端 LiteLLM 调用成功之后），所以本文件用 `createServer` + 假网关
 * 驱动真实端点，再用一个继承 `FakePool` 的**记录型假池**捕获「真正发给 DB 的那条 audit_log INSERT」，
 * 逐字面量钉住 9 个动作的 ① action 常量、② target、③ details 键形状、④ actor_id。
 *
 * **每个动作都跑同一套强度闸**（不是「挑一条细测」，PR #991 返修）：
 *   - `actor_id` = 当前会话用户（9 条动作**每条**都断，漏一条就是「谁改的查不到」）；
 *   - **恰好一行**审计（`pool.audit.length === 1`，不是「看最后一行」——多记一条也是错）；
 *   - `details` 的**完整键集合** = registry `AUDIT_ACTIONS[].fields`（`Object.keys(details).sort()`
 *     与它逐字对齐）。这条同时是片 C 覆盖闸的**预演**：产品侧多写/少写一个键，这里当场红。
 * 外加四条红线：
 *   - **凭据红线**：provider created/updated 的 details 里不出现传入的 credential_values 明文，
 *     且 `base_url` **只记 host**（userinfo 里的 `user:pass` 也不许入账）；
 *   - **不编造值**：created/updated 的 details 只记**结果里读到的事实**，读不到 ⇒ null（不反推）；
 *   - **类 3 口径**：审计 INSERT 抛错 ⇒ 业务仍返回成功、`log.error('audit_write_failed')` 被调、
 *     且审计 INSERT **被尝试 2 次**（1 次 + retry 1 次）；
 *   - **不许静默**：调用方的 logger **缺 `error` 方法**时，失败仍要落到 `console.error`。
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
import { ACTIONS, AUDIT_ACTIONS } from '../shared/audit-actions.js';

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
      // getFdeLlmConfig 的全列读 + `getFdeBudgetFromDb` 的窄列读（都含 budget_usd/budget_period）——
      // 审计旧值的 DB 真相。**这里就是「不打网关也能拿到旧值」的那条 SQL**。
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

/** registry 里该动作登记的字段名（**唯一**能拿来核对 details 键集合的基准）。 */
function registryFields(action) {
  const entry = AUDIT_ACTIONS.find((item) => item.action === action);
  assert.ok(entry, `registry 未登记动作 ${action}`);
  return [...entry.fields].sort();
}

/**
 * 取「这一轮业务写的那**一行**审计」，并把三条通用强度闸一起跑掉：
 *   ① 恰好一行（`audit.length === 1`；「最后一行」会放过「多记一条」）；
 *   ② `actor_id` = 会话用户；
 *   ③ `details` 的完整键集合 == registry `fields`（多键/少键都红）。
 */
function onlyAudit(pool, action) {
  assert.equal(pool.audit.length, 1, `应恰好有一行 audit_log INSERT，实得 ${pool.audit.length} 行`);
  const hit = pool.audit[0];
  assert.equal(hit.action, action);
  assert.equal(hit.actor_id, ACTOR, `${action} 必须记 actor_id（当前会话用户）`);
  const row = { ...hit, details: JSON.parse(hit.details) }; // FakePool 存的是 INSERT 的 jsonb 参数字符串
  assert.deepEqual(
    Object.keys(row.details).sort(),
    registryFields(action),
    `${action} 的 details 键集合必须与 registry fields 一字不差（片 C 覆盖闸的预演）`,
  );
  return row;
}

// ── 假网关：providers / models / block-unblock / budget 用到的网关方法，返回可预测的形状 ─────────────
function fakeGateway() {
  const calls = []; // 方法调用序（budget 那条要拿它证明「审计取旧值没打网关」）
  const creds = [{ credential_name: 'prov-x', credential_info: { credential_name: 'prov-x' } }];
  const models = [
    {
      model_name: 'call-y',
      litellm_params: { litellm_credential_name: 'prov-x' },
      model_info: { id: 'm1' }, // **没有 blocked** ⇒ updated 的 blocked 必须记 null（不反推成 false）
    },
    {
      model_name: 'call-z',
      litellm_params: { litellm_credential_name: 'prov-x' },
      model_info: { id: 'm2', blocked: true }, // 真值 true ⇒ blocked 必须记 true
    },
  ];
  const echoInfo = (info) => ({
    id: 'm-new',
    ...(info?.blocked === undefined ? {} : { blocked: info.blocked }),
  });
  return {
    calls,
    async listCredentials() { calls.push('listCredentials'); return { credentials: creds }; },
    async createCredential(b) {
      calls.push('createCredential');
      creds.push({ credential_name: b.credential_name });
      // 回显 credential_values：证明「即便网关回显了凭据值，details 也只记键名、不含值」。
      return { credential_name: b.credential_name, credential_info: b.credential_info ?? {}, credential_values: b.credential_values ?? {} };
    },
    async updateCredential(name, b) {
      calls.push('updateCredential');
      return { credential_name: name, credential_info: b.credential_info ?? {}, credential_values: b.credential_values ?? {} };
    },
    async deleteCredential() { calls.push('deleteCredential'); return { deleted: true }; },
    async listModels() { calls.push('listModels'); return { data: models }; },
    async createModel(b) {
      calls.push('createModel');
      const created = {
        // 原始响应形状（createModel **不走** toModel）：id 在 model_info.id；顶层 model_name 是
        // `modelName.trim()` 后**真正发出去**的那个；litellm_params.litellm_credential_name 是
        // **真正被采纳**的凭据名（调用方给了 litellm_params 时，它 ≠ 请求里的 provider_id）。
        model_info: echoInfo(b.model_info),
        model_name: b.model_name,
        litellm_params: { litellm_credential_name: b.litellm_params?.litellm_credential_name ?? null },
      };
      models.push(created);
      return created;
    },
    async updateModel() { calls.push('updateModel'); return { ok: true }; },
    async deleteModel() { calls.push('deleteModel'); return { deleted: true }; },
    async blockModel() { calls.push('blockModel'); return { blocked: true }; },
    async unblockModel() { calls.push('unblockModel'); return { blocked: false }; },
    async updateKey() { calls.push('updateKey'); return { ok: true }; },
    async keyInfo() { calls.push('keyInfo'); return { info: {} }; },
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

/** POST /api/admin/llm/providers 一次，返回那一行审计（`base_url` 那几条复用，各自独立的服务与假池）。 */
async function auditForProviderCreate(body) {
  const { status, pool } = await withServer((s) => fetch(`${s.base}/api/admin/llm/providers`, {
    method: 'POST', headers: HDRS, body: JSON.stringify(body),
  }).then((r) => r.status));
  assert.equal(status, 201);
  return onlyAudit(pool, ACTIONS.ADMIN_LLM_PROVIDER_CREATED);
}

// ── providers ────────────────────────────────────────────────────────────────
test('admin.llm_provider_created：base_url 只记 host、无编造的 enabled、credential_keys 只列键名', async () => {
  // `enabled: true` **故意还传着**：createProvider 根本不读它 ⇒ details 里**不许**出现这个键。
  const a = await auditForProviderCreate({
    name: 'prov-x', base_url: 'https://api.example.test/v1', enabled: true,
    credential_values: { api_key: 'sk-leak-7788' },
  });
  assert.equal(a.action, ACTIONS.ADMIN_LLM_PROVIDER_CREATED);
  assert.equal(a.action, 'admin.llm_provider_created');
  assert.equal(a.actor_id, ACTOR);
  assert.equal(a.target, 'prov-x');
  assert.deepEqual(a.details, {
    name: 'prov-x', base_url_host: 'api.example.test', credential_keys: ['api_key'],
  });
  assert.equal(Object.hasOwn(a.details, 'enabled'), false, 'LiteLLM credential 无启停语义 ⇒ enabled 是编造值');
  // 只到 host：path 段（/v1）不进账
  assert.equal(JSON.stringify(a.details).includes('/v1'), false);
  // 凭据红线：明文绝不进 details
  assert.equal(JSON.stringify(a.details).includes('sk-leak-7788'), false);
});

test('admin.llm_provider_created：base_url 带 userinfo 时只留 host，凭据不泄进审计', async () => {
  const a = await auditForProviderCreate({
    name: 'prov-x', base_url: 'https://u:p@host-x.test:8443/v1?token=tk-9',
    credential_values: { api_key: 'sk-leak-1122' },
  });
  assert.equal(a.details.base_url_host, 'host-x.test:8443');
  const dumped = JSON.stringify(a.details);
  for (const secret of ['u:p', 'tk-9', 'token', '/v1', 'sk-leak-1122']) {
    assert.equal(dumped.includes(secret), false, `details 里不许出现 ${secret}（userinfo/query 也是凭据位）`);
  }
});

test('admin.llm_provider_created：base_url 缺 / 空 / 不可解析 ⇒ base_url_host 记 null（不猜）', async () => {
  for (const body of [
    { name: 'prov-x' },                       // 未传
    { name: 'prov-x', base_url: '' },          // 空串
    { name: 'prov-x', base_url: 'not a url' }, // 不可解析
    { name: 'prov-x', base_url: 'host:443' },  // 能 parse 但没有权威 host（scheme=host:）⇒ 不算 host
  ]) {
    const a = await auditForProviderCreate(body);
    assert.equal(a.details.base_url_host, null, `${JSON.stringify(body)} ⇒ base_url_host 必须是 null`);
    assert.deepEqual(Object.keys(a.details).sort(), registryFields(ACTIONS.ADMIN_LLM_PROVIDER_CREATED));
  }
});

test('admin.llm_provider_updated：fields=patch 键名、两个布尔形状、凭据值不入账', async () => {
  const { status, pool } = await withServer((s) => fetch(`${s.base}/api/admin/llm/providers/prov-x`, {
    method: 'PATCH', headers: HDRS,
    body: JSON.stringify({ base_url: 'https://new.example.test', credential_values: { api_key: 'sk-rotate-5566' } }),
  }).then((r) => r.status));
  assert.equal(status, 200);
  const a = onlyAudit(pool, ACTIONS.ADMIN_LLM_PROVIDER_UPDATED);
  assert.equal(a.action, ACTIONS.ADMIN_LLM_PROVIDER_UPDATED);
  assert.equal(a.action, 'admin.llm_provider_updated');
  assert.equal(a.actor_id, ACTOR);
  assert.equal(a.target, 'prov-x');
  assert.deepEqual(a.details, {
    fields: ['base_url', 'credential_values'], base_url_changed: true, credential_rotated: true,
  });
  assert.equal(JSON.stringify(a.details).includes('sk-rotate-5566'), false);
  assert.equal(JSON.stringify(a.details).includes('https://new.example.test'), false); // 只给「改没改」，不记 base_url 值
});

test('admin.llm_provider_updated：门户简写 api_key 也算凭据轮换，且密钥值不入账（#1179）', async () => {
  const { status, pool } = await withServer((s) => fetch(`${s.base}/api/admin/llm/providers/prov-x`, {
    method: 'PATCH', headers: HDRS,
    // 前端 `updateProvider` 发的就是这个形状：顶层 `api_key`，**没有** `credential_values`。
    // 旧版只盯 `credential_values` ⇒ 「换了密钥」在审计里记成「没换过」（`credential_rotated: false`）。
    body: JSON.stringify({ base_url: 'https://rotate.example.test', api_key: 'sk-rotate-5566' }),
  }).then((r) => r.status));
  assert.equal(status, 200);
  const a = onlyAudit(pool, ACTIONS.ADMIN_LLM_PROVIDER_UPDATED);
  assert.deepEqual(a.details, {
    fields: ['base_url', 'api_key'], base_url_changed: true, credential_rotated: true,
  });
  assert.equal(JSON.stringify(a.details).includes('sk-rotate-5566'), false, 'details 只给布尔，绝不带密钥值');
});

test('admin.llm_provider_deleted：details.name = 被删 provider 名', async () => {
  const { status, pool } = await withServer((s) => fetch(`${s.base}/api/admin/llm/providers/prov-x`, {
    method: 'DELETE', headers: HDRS,
  }).then((r) => r.status));
  assert.equal(status, 204);
  const a = onlyAudit(pool, ACTIONS.ADMIN_LLM_PROVIDER_DELETED);
  assert.equal(a.action, ACTIONS.ADMIN_LLM_PROVIDER_DELETED);
  assert.equal(a.action, 'admin.llm_provider_deleted');
  assert.equal(a.actor_id, ACTOR);
  assert.equal(a.target, 'prov-x');
  assert.deepEqual(a.details, { name: 'prov-x' });
});

// ── models ───────────────────────────────────────────────────────────────────
test('admin.llm_model_created：call_name/provider_id 取创建结果（trim 后 / 真被采纳的凭据名），blocked=null', async () => {
  const { status, pool } = await withServer((s) => fetch(`${s.base}/api/admin/llm/providers/prov-x/models`, {
    method: 'POST', headers: HDRS,
    // ① model_name 带空白 ⇒ 发出去的是 trim 后的 'call-x'；② 给了 litellm_params ⇒ 路径里的
    // provider_id('prov-x') **不会**被采纳成凭据名，真正生效的是 'prov-actual'。
    body: JSON.stringify({
      model_name: '  call-x  ',
      litellm_params: { model: 'gpt-4o', litellm_credential_name: 'prov-actual' },
    }),
  }).then((r) => r.status));
  assert.equal(status, 201);
  const a = onlyAudit(pool, ACTIONS.ADMIN_LLM_MODEL_CREATED);
  assert.equal(a.action, ACTIONS.ADMIN_LLM_MODEL_CREATED);
  assert.equal(a.action, 'admin.llm_model_created');
  assert.equal(a.actor_id, ACTOR);
  assert.equal(a.target, 'm-new');
  assert.deepEqual(a.details, {
    model_id: 'm-new', provider_id: 'prov-actual', call_name: 'call-x', blocked: null,
  });
  assert.notEqual(a.details.provider_id, 'prov-x', '记请求体的 provider_id 就是记错值');
  assert.equal(Object.hasOwn(a.details, 'enabled'), false, 'enabled 已换成事实值 blocked');
});

test('admin.llm_model_created：blocked 记真值、无 litellm_params 时 provider_id 退路径参', async () => {
  const { status, pool } = await withServer((s) => fetch(`${s.base}/api/admin/llm/providers/prov-x/models`, {
    method: 'POST', headers: HDRS,
    body: JSON.stringify({ model_id: 'call-w', model: 'gpt-4o', model_info: { blocked: true } }),
  }).then((r) => r.status));
  assert.equal(status, 201);
  const a = onlyAudit(pool, ACTIONS.ADMIN_LLM_MODEL_CREATED);
  assert.equal(a.actor_id, ACTOR);
  assert.deepEqual(a.details, {
    model_id: 'm-new', provider_id: 'prov-x', call_name: 'call-w', blocked: true,
  });
});

test('admin.llm_model_updated：details 取 updateModel 回的 toModel 标量，blocked=null（不反推）', async () => {
  const { status, pool } = await withServer((s) => fetch(`${s.base}/api/admin/llm/models/m1`, {
    method: 'PATCH', headers: HDRS, body: JSON.stringify({ name: 'Renamed' }),
  }).then((r) => r.status));
  assert.equal(status, 200);
  const a = onlyAudit(pool, ACTIONS.ADMIN_LLM_MODEL_UPDATED);
  assert.equal(a.action, ACTIONS.ADMIN_LLM_MODEL_UPDATED);
  assert.equal(a.action, 'admin.llm_model_updated');
  assert.equal(a.actor_id, ACTOR);
  assert.equal(a.target, 'm1');
  assert.deepEqual(a.details, {
    model_id: 'm1', provider_id: 'prov-x', call_name: 'call-y', blocked: null,
  });
  assert.equal(Object.hasOwn(a.details, 'enabled'), false);
});

test('admin.llm_model_updated：blocked 取 model_info.blocked 的真值（m2 = true）', async () => {
  const { status, pool } = await withServer((s) => fetch(`${s.base}/api/admin/llm/models/m2`, {
    method: 'PATCH', headers: HDRS, body: JSON.stringify({ name: 'Zed' }),
  }).then((r) => r.status));
  assert.equal(status, 200);
  const a = onlyAudit(pool, ACTIONS.ADMIN_LLM_MODEL_UPDATED);
  assert.equal(a.actor_id, ACTOR);
  assert.deepEqual(a.details, {
    model_id: 'm2', provider_id: 'prov-x', call_name: 'call-z', blocked: true,
  });
});

test('admin.llm_model_deleted：details.model_id = 被删 model id', async () => {
  const { status, pool } = await withServer((s) => fetch(`${s.base}/api/admin/llm/models/m1`, {
    method: 'DELETE', headers: HDRS,
  }).then((r) => r.status));
  assert.equal(status, 204);
  const a = onlyAudit(pool, ACTIONS.ADMIN_LLM_MODEL_DELETED);
  assert.equal(a.action, ACTIONS.ADMIN_LLM_MODEL_DELETED);
  assert.equal(a.action, 'admin.llm_model_deleted');
  assert.equal(a.actor_id, ACTOR);
  assert.equal(a.target, 'm1');
  assert.deepEqual(a.details, { model_id: 'm1' });
});

test('admin.llm_model_blocked / _unblocked：target=model id、details={model_id}', async () => {
  for (const [verb, action] of [['block', 'admin.llm_model_blocked'], ['unblock', 'admin.llm_model_unblocked']]) {
    const { status, pool } = await withServer((s) => fetch(`${s.base}/api/admin/llm/models/m1/${verb}`, {
      method: 'POST', headers: HDRS,
    }).then((r) => r.status));
    assert.equal(status, 200);
    const a = onlyAudit(pool, action);
    assert.equal(a.action, action);
    assert.equal(a.actor_id, ACTOR);
    assert.equal(a.target, 'm1');
    assert.deepEqual(a.details, { model_id: 'm1' });
  }
});

// ── budget ───────────────────────────────────────────────────────────────────
test('admin.llm_budget_updated：previous_* 来自写前 DB 真相，且取旧值**不打网关**', async () => {
  const admin = { id: ACTOR, login: 'admin', display_name: 'Admin', role: 'admin', fde_name: null, auth_source: 'local', status: 'active' };
  const pool = new RecorderPool({
    users: [admin, { id: 'fde-1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice', auth_source: 'local', status: 'active' }],
    binding: { fde_id: 'fde-1', provider_id: 'prov-x', api_key: 'sk-binding', generation: 3, budget_usd: 10, budget_period: '1d' },
  });
  pool.sessions.push({
    id: 'llm-audit-session', user_id: ACTOR, token_hash: hashToken(ADMIN_TOKEN),
    created_at: new Date(), expires_at: new Date(Date.now() + 3_600_000), last_seen_at: new Date(), revoked_at: null,
  });
  const gateway = fakeGateway();
  const s = await startServer({ pool, gateway });
  try {
    const r = await fetch(`${s.base}/api/admin/fdes/alice/llm/budget`, {
      method: 'PUT', headers: HDRS, body: JSON.stringify({ budget_usd: 50, budget_period: '1mo' }),
    });
    assert.equal(r.status, 200);
    const a = onlyAudit(pool, ACTIONS.ADMIN_LLM_BUDGET_UPDATED);
    assert.equal(a.action, ACTIONS.ADMIN_LLM_BUDGET_UPDATED);
    assert.equal(a.action, 'admin.llm_budget_updated');
    assert.equal(a.actor_id, ACTOR);
    assert.equal(a.target, 'alice');
    assert.deepEqual(a.details, {
      budget_usd: 50, budget_period: '1mo', previous_budget_usd: 10, previous_budget_period: '1d',
    });
    // 审计取旧值走 `getFdeBudgetFromDb`（纯 DB）。整条 PUT 里 keyInfo **只该出现 1 次** = `setFdeBudget`
    // COMMIT 后那次业务回读；若审计又改用 `getFdeBudget`，这里会变成 2 次（多打一次 LiteLLM）。
    assert.equal(
      gateway.calls.filter((name) => name === 'keyInfo').length, 1,
      `keyInfo 只该出现 1 次（setFdeBudget 的业务回读）；实得调用序：${gateway.calls.join(',')}`,
    );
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

// ── 不许静默：调用方的 logger **没有 error 方法** ⇒ 回退 console.error（PR #991 返修）───────────────
test('类3：logger 缺 error 方法 ⇒ 回退 console.error（不静默），业务仍成功、不抛', async () => {
  const pool = makePool();
  pool.failAudit = true;
  // 只传 `{}`：`log?.error?.()` 那版写法在这里是**彻底 no-op**——正是「静默吞掉失败」那个洞。
  const s = await startServer({ pool, log: {} });
  const seen = [];
  const originalConsoleError = console.error;
  console.error = (...args) => seen.push(args); // 临时替换；finally 里**必须还原**
  try {
    const r = await fetch(`${s.base}/api/admin/llm/providers`, {
      method: 'POST', headers: HDRS, body: JSON.stringify({ name: 'prov-z', credential_values: { api_key: 'sk-x' } }),
    });
    assert.equal(r.status, 201, '类 3：审计写失败不许把业务拖成 500');
  } finally {
    console.error = originalConsoleError;
    await s.close();
  }
  assert.equal(pool.auditAttempts, 2, '仍应 retry 1 次');
  assert.equal(pool.audit.length, 0);
  const hit = seen.find(([m]) => m === 'audit_write_failed');
  assert.ok(hit, `logger 缺 error 时必须回退 console.error；实得调用：${JSON.stringify(seen)}`);
  assert.equal(hit[1].action, 'admin.llm_provider_created');
  assert.equal(hit[1].target, 'prov-z');
  assert.ok(typeof hit[1].error === 'string' && hit[1].error.length > 0);
});
