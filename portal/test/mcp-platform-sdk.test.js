// 单测：MCP 平台切片 2a-2 —— 上游客户端（`portal/src/mcp-platform-client.js`）与三个业务动作
// （`testServer` / `refreshTools` / `listServersForUser` / `callToolForUser`）。
// 隔离约定（docs/testing.md §2.1）：**不碰真 DB / 不连网**——
//   · 业务动作：自带内存 fake pool + 注入的 `clientFactory`（可直接断言「上游工厂有没有被调用」）；
//   · 客户端：注入 `fetchImpl` 驱动真实 SDK 走 Streamable HTTP（JSON-RPC 报文全是假的）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UPSTREAM_ERRORS,
  UpstreamError,
  RESERVED_HEADERS,
  versionNegotiationFor,
  validateUpstreamUrl,
  buildCredentialHeaders,
  normalizeToolList,
  normalizeToolResult,
  mapUpstreamError,
  redactSecrets,
  redactDeep,
  REDACT_MASK,
  MAX_REDIRECTS,
  createUpstreamClient,
} from '../src/mcp-platform-client.js';
import {
  McpPlatformError,
  RESERVED_HEADERS as PLATFORM_RESERVED_HEADERS,
  testServer,
  refreshTools,
  listServersForUser,
  callToolForUser,
} from '../src/mcp-platform.js';

// ---------------------------------------------------------------------------
// fake pool（只认 2a-2 这四条动作会发的 SQL；未识别的 SQL 直接抛）
// ---------------------------------------------------------------------------

const norm = (sql) => sql.replace(/\s+/g, ' ').trim();
const nowIso = () => new Date().toISOString();

class FakeUpstreamPool {
  constructor({ servers = [], credentials = [], grants = [], users = [], roles = [] } = {}) {
    this.servers = servers.map((s) => ({
      protocol: 'auto', timeout_ms: 60000, enabled: false, last_check_at: null, last_check_ok: false,
      last_error_code: null, tools_cache: [], tools_cache_at: null, config_version: 1, ...s,
    }));
    this.credentials = credentials.map((c) => ({ required: true, value_plain: null, ...c }));
    this.grants = grants.map((g) => ({ tools: null, ...g }));
    this.users = users.map((u) => ({ role_id: null, login: u.id, ...u }));
    this.roles = roles.map((r) => ({ name: r.id, ...r }));
    this.logs = [];
    this.audit = [];
    this.statements = [];
    this.seq = 0;
  }

  async connect() {
    return { query: (sql, params = []) => this.query(sql, params), release: () => {} };
  }

  /** 把角色名/角色描述 JOIN 进来（`readActorSnapshot` 等三条 users 查询同形）。 */
  #userRow(id) {
    const u = this.users.find((x) => x.id === id);
    if (!u) return null;
    const role = this.roles.find((r) => r.id === u.role_id);
    return { user_id: u.id, login: u.login, role_id: u.role_id ?? null, role_name: role?.name ?? null };
  }

  async query(sql, params = []) {
    const s = norm(sql);
    this.statements.push(s);

    if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [], rowCount: 0 };

    if (s.startsWith('INSERT INTO audit_log')) {
      this.audit.push({ actor_id: params[0], action: params[1], target: params[2], details: params[3] });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('INSERT INTO mcp_call_logs')) {
      this.seq += 1;
      const row = {
        id: `log-${this.seq}`,
        server_id: params[0], server_mark: params[1], role_id: params[2], role_name: params[3],
        user_id: params[4], user_login: params[5], kind: params[6], tool: params[7], outcome: params[8],
        error_code: params[9], duration_ms: params[10], request: params[11], response: params[12],
        bytes: params[13], created_at: nowIso(),
      };
      this.logs.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    // ── 读服务器（by id / by mark） ─────────────────────────────────────────
    if (s.startsWith('SELECT s.id, s.mark, s.name, s.description, s.url, s.protocol, s.timeout_ms, s.enabled, s.last_check_ok, s.last_error_code, s.tools_cache, s.config_version FROM mcp_servers s WHERE s.id = $1')) {
      const row = this.servers.find((x) => x.id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (s.startsWith('SELECT s.id, s.mark, s.name, s.description, s.url, s.protocol, s.timeout_ms, s.enabled, s.last_check_ok, s.tools_cache FROM mcp_servers s WHERE s.mark = $1')) {
      const row = this.servers.find((x) => x.mark === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }

    // ── 凭据行（**带 value_plain**，只喂上游客户端） ─────────────────────────
    if (s.startsWith('SELECT id, target, required, value_plain FROM mcp_server_credentials WHERE server_id = $1')) {
      const rows = this.credentials.filter((c) => c.server_id === params[0])
        .sort((a, b) => {
          const ka = a.id ?? a.name ?? '';
          const kb = b.id ?? b.name ?? '';
          return ka < kb ? -1 : ka > kb ? 1 : 0;
        });
      return { rows, rowCount: rows.length };
    }

    // ── 用户/角色 ────────────────────────────────────────────────────────────
    if (s.startsWith('SELECT u.id AS user_id, u.login, u.role_id, r.name AS role_name FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = $1')) {
      const row = this.#userRow(params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (s === 'SELECT role_id FROM users WHERE id = $1') {
      const u = this.users.find((x) => x.id === params[0]);
      return { rows: u ? [{ role_id: u.role_id ?? null }] : [], rowCount: u ? 1 : 0 };
    }

    // ── 授权 ─────────────────────────────────────────────────────────────────
    if (s === 'SELECT tools FROM mcp_role_grants WHERE server_id = $1 AND role_id = $2') {
      const g = this.grants.find((x) => x.server_id === params[0] && x.role_id === params[1]);
      return { rows: g ? [{ tools: g.tools ?? null }] : [], rowCount: g ? 1 : 0 };
    }
    if (s.startsWith('SELECT s.id, s.mark, s.name, s.description, s.tools_cache, g.tools AS grant_tools FROM mcp_servers s JOIN mcp_role_grants g ON g.server_id = s.id AND g.role_id = $1')) {
      const roleId = params[0];
      const rows = this.servers
        .filter((srv) => {
          if (srv.grantsRoleIds !== undefined) return srv.grantsRoleIds.includes(roleId);
          return this.grants.some((g) => g.server_id === srv.id && g.role_id === roleId);
        })
        .filter((srv) => srv.enabled === true)
        .filter((srv) => srv.last_check_ok === true)
        .filter((srv) => (Array.isArray(srv.tools_cache) ? srv.tools_cache.length : 0) > 0)
        .filter((srv) => !this.credentials.some((c) => c.server_id === srv.id && c.required && c.value_plain === null))
        .sort((a, b) => (a.mark < b.mark ? -1 : a.mark > b.mark ? 1 : 0))
        .map((srv) => {
          const g = this.grants.find((x) => x.server_id === srv.id && x.role_id === roleId);
          return {
            id: srv.id, mark: srv.mark, name: srv.name, description: srv.description ?? '',
            tools_cache: srv.tools_cache, grant_tools: g?.tools ?? null,
          };
        });
      return { rows, rowCount: rows.length };
    }

    // ── 写（带 config_version CAS：代际对不上 ⇒ 0 行命中，旧结果不得写闸） ────
    if (s.startsWith('UPDATE mcp_servers SET last_check_at = $2, last_check_ok = $3, last_error_code = $4, updated_at = now() WHERE id = $1 AND config_version = $5')) {
      const srv = this.servers.find((x) => x.id === params[0]);
      if (!srv || srv.config_version !== params[4]) return { rows: [], rowCount: 0 };
      srv.last_check_at = params[1];
      srv.last_check_ok = params[2];
      srv.last_error_code = params[3];
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('UPDATE mcp_servers SET tools_cache = $2::jsonb, tools_cache_at = $3, updated_at = now() WHERE id = $1 AND config_version = $4')) {
      const srv = this.servers.find((x) => x.id === params[0]);
      if (!srv || srv.config_version !== params[3]) return { rows: [], rowCount: 0 };
      srv.tools_cache = JSON.parse(params[1]);
      srv.tools_cache_at = params[2];
      return { rows: [], rowCount: 1 };
    }
    if (s === 'SELECT config_version FROM mcp_servers WHERE id = $1 FOR UPDATE') {
      // 行锁读（refreshTools 失败分支的原子 CAS）：hook 供测试注入「读取前已并发改配置」的交错。
      this.onSelectForUpdate?.(params[0]);
      const srv = this.servers.find((x) => x.id === params[0]);
      return { rows: srv ? [{ config_version: srv.config_version }] : [], rowCount: srv ? 1 : 0 };
    }

    throw new Error(`fake: 未识别的 SQL：${s.slice(0, 200)}`);
  }
}

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-22T00:00:00.000Z');
const SERVER = {
  id: 'srv-1', mark: 'docs', name: 'Doc server', description: 'Read docs',
  url: 'https://mcp.example.com/mcp', protocol: 'auto', timeout_ms: 60000,
  enabled: true, last_check_ok: true,
  tools_cache: [{ name: 'search', description: 'Search docs', inputSchema: { type: 'object' } }],
};
const CRED = { server_id: 'srv-1', name: 'token', target: 'X-Api-Token', required: true, value_plain: 's3cr3t-value' };
const ROLE_FDE = { id: 'role-fde', name: 'fde', description: '全栈交付工程师', display_name: 'FDE' };
const ROLE_ADMIN = { id: 'role-admin', name: 'admin', description: '管理员', display_name: '管理员' };
const USER_FDE = { id: 'u-fde', login: 'alice', role_id: 'role-fde' };
const USER_ADMIN = { id: 'u-admin', login: 'root', role_id: 'role-admin' };

const basePool = (over = {}) => new FakeUpstreamPool({
  servers: [{ ...SERVER }],
  credentials: [{ ...CRED }],
  grants: [{ server_id: 'srv-1', role_id: 'role-fde' }],
  users: [{ ...USER_FDE }, { ...USER_ADMIN }],
  roles: [{ ...ROLE_FDE }, { ...ROLE_ADMIN }],
  ...over,
});

/** 记录调用的假上游客户端工厂（不连网）。 */
function fakeClientFactory({ reply, fail } = {}) {
  const calls = [];
  const factory = (opts) => {
    const rec = { opts, listToolsCalls: 0, callToolCalls: 0, closed: 0 };
    calls.push(rec);
    return {
      async listTools() {
        rec.listToolsCalls += 1;
        if (fail) throw fail;
        return {
          result: reply?.listTools ?? { tools: [{ name: 'search', description: 'Search docs', inputSchema: { type: 'object' } }] },
          requestText: '{"method":"tools/list"}',
          responseText: '{"result":{"tools":[{"name":"search"}]}}',
        };
      },
      async callTool(name, args) {
        rec.callToolCalls += 1;
        rec.lastCall = { name, args };
        if (fail) throw fail;
        return {
          result: reply?.callTool ?? { content: [{ type: 'text', text: 'hello' }] },
          requestText: `{"method":"tools/call","params":{"name":${JSON.stringify(name)}}}`,
          responseText: '{"result":{"content":[{"type":"text","text":"hello"}]}}',
        };
      },
      async captured() {
        return rec.captures ?? { requestText: '{"method":"tools/list"}', responseText: '' };
      },
      async close() { rec.closed += 1; },
    };
  };
  return { factory, calls };
}

const auditsOf = (pool, action) => pool.audit.filter((a) => a.action === action);

// ---------------------------------------------------------------------------
// 1. 客户端纯函数
// ---------------------------------------------------------------------------

test('versionNegotiationFor：auto→auto、2025-11-25→legacy、2026-07-28→pin', () => {
  assert.deepEqual(versionNegotiationFor('auto'), { mode: 'auto' });
  assert.deepEqual(versionNegotiationFor('2025-11-25'), { mode: 'legacy' });
  assert.deepEqual(versionNegotiationFor('2026-07-28'), { mode: { pin: '2026-07-28' } });
  // 未知值按 auto（读侧防御；写侧 validateProtocol 已拦）
  assert.deepEqual(versionNegotiationFor(undefined), { mode: 'auto' });
});

test('validateUpstreamUrl：仅 http/https、拒绝 userinfo / 控制字符 / 相对路径', () => {
  assert.equal(validateUpstreamUrl('https://mcp.example.com/mcp').hostname, 'mcp.example.com');
  assert.equal(validateUpstreamUrl('http://127.0.0.1:8080/mcp').protocol, 'http:');
  for (const bad of ['ftp://example.com', 'https://user:pass@example.com/mcp', 'https://u@example.com', '/mcp', '', 'https://exa mple.com', 'https://x.test/\u0007']) {
    assert.throws(() => validateUpstreamUrl(bad), (err) => err instanceof UpstreamError && err.code === UPSTREAM_ERRORS.UNREACHABLE, bad);
  }
});

test('buildCredentialHeaders：只注入有值的槽；required 缺失 ⇒ mcp_credential_missing（只带槽名、不带值）', () => {
  assert.deepEqual(buildCredentialHeaders([
    { name: 'token', target: 'X-Api-Token', required: true, value_plain: 'v1' },
    { name: 'empty', target: 'X-Optional', required: false, value_plain: null },
  ]), { 'X-Api-Token': 'v1' });

  let err;
  try {
    buildCredentialHeaders([
      { name: 'token', target: 'X-Api-Token', required: true, value_plain: null },
      { name: 'secret2', target: 'X-Other', required: true },
    ]);
  } catch (e) { err = e; }
  assert.ok(err instanceof UpstreamError);
  assert.equal(err.code, UPSTREAM_ERRORS.CREDENTIAL_MISSING);
  assert.deepEqual(err.details.slots, ['token', 'secret2']);
  assert.ok(!/s3cr3t|v1/.test(err.message), '错误文案不得含凭据值');

  // 保留头 / 非法头名 / 控制字符值 —— 运行时再过一道（写侧校验是第一道）
  assert.throws(() => buildCredentialHeaders([{ name: 'a', target: 'Host', required: true, value_plain: 'x' }]),
    (e) => e instanceof UpstreamError && e.code === UPSTREAM_ERRORS.BAD_RESPONSE);
  assert.throws(() => buildCredentialHeaders([{ name: 'a', target: 'X-Y', required: true, value_plain: 'line1\r\nline2' }]),
    (e) => e instanceof UpstreamError && e.code === UPSTREAM_ERRORS.BAD_RESPONSE);
  assert.throws(() => buildCredentialHeaders([
    { name: 'a', target: 'X-Y', required: true, value_plain: '1' },
    { name: 'b', target: 'x-y', required: true, value_plain: '2' },
  ]), (e) => e instanceof UpstreamError && e.code === UPSTREAM_ERRORS.BAD_RESPONSE);
});

test('RESERVED_HEADERS：写侧与客户端侧共用同一张表（单一真源）', () => {
  assert.equal(PLATFORM_RESERVED_HEADERS, RESERVED_HEADERS);
  assert.ok(RESERVED_HEADERS.includes('mcp-session-id'));
});

test('normalizeToolList：跳空名、description 截 1000、inputSchema 保底对象、上限 500', () => {
  const long = 'x'.repeat(1500);
  const out = normalizeToolList({
    tools: [
      { name: 'search', description: long, inputSchema: { type: 'object' } },
      { name: '   ' },
      null,
      { name: 'echo' },
    ],
  });
  assert.equal(out.length, 2);
  assert.equal(out[0].description.length, 1000);
  assert.deepEqual(out[1], { name: 'echo', description: '', inputSchema: { type: 'object' } });
  const many = normalizeToolList({ tools: Array.from({ length: 600 }, (_, i) => ({ name: `t${i}` })) });
  assert.equal(many.length, 500);
});

test('normalizeToolResult：text 块原文、非 text 块摘要、isError / structuredContent 保留', () => {
  const out = normalizeToolResult({
    content: [
      { type: 'text', text: 'hello' },
      { type: 'image', data: 'base64...', mimeType: 'image/png' },
      { type: 'resource' },
    ],
    isError: true,
    structuredContent: { total: 3 },
  });
  assert.deepEqual(out, {
    content: [
      { type: 'text', text: 'hello' },
      { type: 'text', text: '[image omitted]' },
      { type: 'text', text: '[resource omitted]' },
    ],
    isError: true,
    structuredContent: { total: 3 },
  });
  // 无 isError / structuredContent 时不写键（形状最小）
  assert.deepEqual(normalizeToolResult({ content: [{ type: 'text', text: 'x' }] }), { content: [{ type: 'text', text: 'x' }] });
  assert.deepEqual(normalizeToolResult(null), { content: [] });
});

test('mapUpstreamError：超时→mcp_call_timeout；网络/HTTP→mcp_unreachable；协议→mcp_bad_response', () => {
  assert.equal(mapUpstreamError(Object.assign(new Error('Request timed out'), { code: 'REQUEST_TIMEOUT' })).code, UPSTREAM_ERRORS.TIMEOUT);
  assert.equal(mapUpstreamError(Object.assign(new Error('aborted'), { name: 'AbortError' })).code, UPSTREAM_ERRORS.TIMEOUT);
  assert.equal(mapUpstreamError(new Error('anything'), { timedOut: true }).code, UPSTREAM_ERRORS.TIMEOUT);
  assert.equal(mapUpstreamError(new TypeError('fetch failed')).code, UPSTREAM_ERRORS.UNREACHABLE);
  assert.equal(mapUpstreamError(Object.assign(new Error('x'), { code: 'ERA_NEGOTIATION_FAILED' })).code, UPSTREAM_ERRORS.UNREACHABLE);
  assert.equal(mapUpstreamError(new Error('ECONNREFUSED 127.0.0.1')).code, UPSTREAM_ERRORS.UNREACHABLE);
  assert.equal(mapUpstreamError(Object.assign(new Error('Invalid result'), { code: 'INVALID_RESULT' })).code, UPSTREAM_ERRORS.BAD_RESPONSE);
  // 已是 UpstreamError 的原样返回（不重复包装）
  const own = new UpstreamError(UPSTREAM_ERRORS.CREDENTIAL_MISSING, 'x');
  assert.equal(mapUpstreamError(own), own);
});

// ---------------------------------------------------------------------------
// 2. 客户端（注入 fetchImpl 驱动真实 SDK；假 HTTP 服务）
// ---------------------------------------------------------------------------

/** 构造一个最小 Streamable HTTP 假服务（JSON-RPC 应答；GET 一律 405 = 不提供 SSE 流）。 */
function makeFakeFetch({ tools = [{ name: 'search', description: 'd', inputSchema: { type: 'object' } }], callResult, hang = false } = {}) {
  const requests = [];
  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : input?.url;
    const method = init?.method ?? input?.method ?? 'GET';
    const bodyText = typeof init?.body === 'string' ? init.body : '';
    requests.push({ url, method, bodyText, headers: init?.headers ?? {} });
    if (hang) {
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })));
      });
    }
    if (method === 'GET') return new Response('', { status: 405 });
    const msg = bodyText ? JSON.parse(bodyText) : null;
    const headers = { 'content-type': 'application/json' };
    if (msg?.method === 'initialize') {
      return new Response(JSON.stringify({
        jsonrpc: '2.0', id: msg.id,
        result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } },
      }), { status: 200, headers });
    }
    if (msg?.method === 'notifications/initialized') return new Response('', { status: 202 });
    if (msg?.method === 'tools/list') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools } }), { status: 200, headers });
    }
    if (msg?.method === 'tools/call') {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: callResult ?? { content: [{ type: 'text', text: 'ok' }] } }), { status: 200, headers });
    }
    return new Response('', { status: 400 });
  };
  return { fetchImpl, requests };
}

test('createUpstreamClient：listTools 走真实 SDK、捕获请求/响应原文、凭据头注入但不进报文', async () => {
  const { fetchImpl, requests } = makeFakeFetch();
  const client = createUpstreamClient({
    server: { url: 'https://mcp.example.com/mcp', protocol: '2025-11-25', timeout_ms: 5000 },
    credentials: [{ name: 'token', target: 'X-Api-Token', required: true, value_plain: 's3cr3t-value' }],
    fetchImpl,
  });
  const out = await client.listTools();
  await client.close();
  assert.equal(out.result.tools[0].name, 'search');
  assert.match(out.requestText, /tools\/list/, '请求原文进捕获');
  assert.match(out.responseText, /"name":"search"/, '响应原文进捕获');
  assert.ok(!out.requestText.includes('s3cr3t-value') && !out.responseText.includes('s3cr3t-value'), '凭据值不进报文捕获');
  // 注入头真的发出去了（同一份 headers 每个请求都带）
  assert.ok(requests.length >= 2);
  for (const r of requests) {
    const headers = r.headers instanceof Headers ? Object.fromEntries(r.headers.entries()) : (r.headers ?? {});
    assert.equal(headers['X-Api-Token'] ?? headers['x-api-token'], 's3cr3t-value');
  }
});

test('createUpstreamClient：callTool 只发一次（不重试）', async () => {
  const { fetchImpl, requests } = makeFakeFetch({ callResult: { content: [{ type: 'text', text: 'Hi' }, { type: 'image', data: 'aGk=', mimeType: 'image/png' }] } });
  const client = createUpstreamClient({
    server: { url: 'https://mcp.example.com/mcp', protocol: '2025-11-25', timeout_ms: 5000 },
    credentials: [{ name: 'token', target: 'X-Api-Token', required: true, value_plain: 'v' }],
    fetchImpl,
  });
  const out = await client.callTool('search', { q: 'x' });
  await client.close();
  assert.deepEqual(out.result.content[0], { type: 'text', text: 'Hi' });
  assert.equal(requests.filter((r) => /tools\/call/.test(r.bodyText)).length, 1, 'tools/call 永不重试');
  assert.match(out.requestText, /tools\/call/);
});

test('createUpstreamClient：必需凭据缺失 ⇒ mcp_credential_missing，且**一个请求都不发**', async () => {
  const { fetchImpl, requests } = makeFakeFetch();
  assert.throws(() => createUpstreamClient({
    server: { url: 'https://mcp.example.com/mcp', protocol: 'auto' },
    credentials: [{ name: 'token', target: 'X-Api-Token', required: true, value_plain: null }],
    fetchImpl,
  }), (e) => e instanceof UpstreamError && e.code === UPSTREAM_ERRORS.CREDENTIAL_MISSING);
  assert.equal(requests.length, 0);
});

test('createUpstreamClient：超时 ⇒ mcp_call_timeout；连接失败 ⇒ mcp_unreachable', async () => {
  const hang = makeFakeFetch({ hang: true });
  const client = createUpstreamClient({
    server: { url: 'https://mcp.example.com/mcp', protocol: '2025-11-25' },
    credentials: [], fetchImpl: hang.fetchImpl, timeoutMs: 30,
  });
  await assert.rejects(() => client.listTools(), (e) => e instanceof UpstreamError && e.code === UPSTREAM_ERRORS.TIMEOUT);
  await client.close();

  const refused = async () => { throw new TypeError('fetch failed'); };
  const client2 = createUpstreamClient({
    server: { url: 'https://mcp.example.com/mcp', protocol: '2025-11-25' },
    credentials: [], fetchImpl: refused, timeoutMs: 500,
  });
  await assert.rejects(() => client2.listTools(), (e) => e instanceof UpstreamError && e.code === UPSTREAM_ERRORS.UNREACHABLE);
  await client2.close();
});

// ---------------------------------------------------------------------------
// 3. testServer / refreshTools
// ---------------------------------------------------------------------------

test('testServer 成功：写 last_check_* + 日志 kind=test（带 bytes/报文）+ 审计 admin.mcp_server_tested', async () => {
  const pool = basePool({ servers: [{ ...SERVER, last_check_ok: false, last_error_code: 'mcp_unreachable' }] });
  const { factory, calls } = fakeClientFactory();
  const out = await testServer(pool, 'srv-1', { actorId: 'u-admin', now: NOW, clientFactory: factory });
  assert.equal(out.ok, true);
  assert.equal(out.toolCount, 1);
  assert.equal(out.errorCode, undefined);
  assert.equal(typeof out.latencyMs, 'number');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.timeoutMs, 10000, '连通性测试是 10s deadline');

  const srv = pool.servers[0];
  assert.equal(srv.last_check_ok, true);
  assert.equal(srv.last_error_code, null);
  assert.equal(srv.last_check_at, NOW);

  const log = pool.logs[0];
  assert.equal(log.kind, 'test');
  assert.equal(log.tool, null);
  assert.equal(log.outcome, 'ok');
  assert.equal(log.error_code, null);
  assert.equal(log.server_mark, 'docs');
  assert.equal(log.role_id, 'role-admin');
  assert.equal(log.role_name, 'admin');
  assert.equal(log.user_id, 'u-admin');
  assert.equal(log.user_login, 'root');
  assert.equal(log.bytes, Buffer.byteLength(log.request, 'utf8') + Buffer.byteLength(log.response, 'utf8'));
  assert.ok(log.bytes > 0);

  const [audit] = auditsOf(pool, 'admin.mcp_server_tested');
  assert.deepEqual(JSON.parse(audit.details), { server_id: 'srv-1', mark: 'docs', ok: true });
  assert.equal(audit.target, 'docs');
});

test('testServer 失败：不抛 500，返回 ok:false + errorCode，写 last_error_code 与错误日志', async () => {
  const pool = basePool();
  const { factory } = fakeClientFactory({ fail: new UpstreamError(UPSTREAM_ERRORS.UNREACHABLE, '连不上') });
  const out = await testServer(pool, 'srv-1', { actorId: 'u-admin', now: NOW, clientFactory: factory });
  assert.equal(out.ok, false);
  assert.equal(out.errorCode, 'mcp_unreachable');
  const srv = pool.servers[0];
  assert.equal(srv.last_check_ok, false);
  assert.equal(srv.last_error_code, 'mcp_unreachable');
  const log = pool.logs[0];
  assert.equal(log.outcome, 'error');
  assert.equal(log.error_code, 'mcp_unreachable');
  assert.match(log.response, /连不上/, '失败时响应文本至少记错误文本');
  const [audit] = auditsOf(pool, 'admin.mcp_server_tested');
  assert.deepEqual(JSON.parse(audit.details), { server_id: 'srv-1', mark: 'docs', ok: false, error_code: 'mcp_unreachable' });
  assert.ok(!JSON.stringify(pool.logs).includes('s3cr3t-value'), '凭据值不进日志');
  assert.ok(!JSON.stringify(pool.audit).includes('s3cr3t-value'), '凭据值不进审计');
});

test('testServer：服务器不存在 ⇒ 404 McpPlatformError；凭据值只下发给 clientFactory', async () => {
  const pool = basePool();
  await assert.rejects(() => testServer(pool, 'nope', { actorId: 'u-admin', clientFactory: fakeClientFactory().factory }),
    (e) => e instanceof McpPlatformError && e.httpStatus === 404 && e.code === 'not_found');

  const { factory, calls } = fakeClientFactory();
  await testServer(pool, 'srv-1', { actorId: 'u-admin', now: NOW, clientFactory: factory });
  assert.equal(calls[0].opts.credentials[0].value_plain, 's3cr3t-value', '凭据值只走这条道（上游建头）');
  assert.equal(calls[0].opts.server.url, 'https://mcp.example.com/mcp');
});

test('refreshTools 成功：写 tools_cache + tools_cache_at + 日志 kind=tools_list + 审计 tool_count', async () => {
  const pool = basePool({ servers: [{ ...SERVER, tools_cache: [], tools_cache_at: null, last_check_ok: false }] });
  const { factory, calls } = fakeClientFactory({
    reply: {
      listTools: {
        tools: [
          { name: 'search', description: 'x'.repeat(1200), inputSchema: { type: 'object' } },
          { name: 'echo' },
        ],
      },
    },
  });
  const out = await refreshTools(pool, 'srv-1', { actorId: 'u-admin', now: NOW, clientFactory: factory });
  assert.equal(out.ok, true);
  assert.equal(out.count, 2);
  assert.equal(out.tools.length, 2);
  assert.equal(out.tools[0].description.length, 1000);
  assert.equal(calls[0].opts.timeoutMs, 10000);
  const srv = pool.servers[0];
  assert.equal(srv.tools_cache_at, NOW);
  assert.equal(srv.tools_cache.length, 2);
  assert.equal(srv.last_check_ok, false, 'refresh 不动 last_check_ok（那是 test 的职责）');
  const log = pool.logs[0];
  assert.equal(log.kind, 'tools_list');
  assert.equal(log.outcome, 'ok');
  const [audit] = auditsOf(pool, 'admin.mcp_tools_refreshed');
  assert.deepEqual(JSON.parse(audit.details), { server_id: 'srv-1', mark: 'docs', tool_count: 2 });
});

test('refreshTools 失败：返回 ok:false + errorCode，tools_cache 不动、日志记 error', async () => {
  const pool = basePool({ servers: [{ ...SERVER, tools_cache: [], tools_cache_at: null }] });
  const { factory } = fakeClientFactory({ fail: new UpstreamError(UPSTREAM_ERRORS.BAD_RESPONSE, '协议错') });
  const out = await refreshTools(pool, 'srv-1', { actorId: 'u-admin', now: NOW, clientFactory: factory });
  assert.equal(out.ok, false);
  assert.equal(out.errorCode, 'mcp_bad_response');
  assert.equal(out.count, 0);
  assert.equal(pool.servers[0].tools_cache_at, null);
  assert.deepEqual(pool.servers[0].tools_cache, []);
  assert.equal(pool.logs[0].outcome, 'error');
  const [audit] = auditsOf(pool, 'admin.mcp_tools_refreshed');
  assert.deepEqual(JSON.parse(audit.details), { server_id: 'srv-1', mark: 'docs', tool_count: 0 });
});

// ---------------------------------------------------------------------------
// 4. listServersForUser
// ---------------------------------------------------------------------------

test('listServersForUser：只列 granted + enabled + 过闸的服务器，按 mark 升序，不含 url / 凭据', async () => {
  const pool = basePool({
    servers: [
      { ...SERVER, id: 'srv-a', mark: 'zeta' },
      { ...SERVER, id: 'srv-b', mark: 'alpha' },
      { ...SERVER, id: 'srv-disabled', mark: 'disabled', enabled: false },
      { ...SERVER, id: 'srv-not-tested', mark: 'not_tested', last_check_ok: false },
      { ...SERVER, id: 'srv-no-tools', mark: 'no_tools', tools_cache: [] },
      { ...SERVER, id: 'srv-no-cred', mark: 'no_cred', description: '缺凭据' },
      { ...SERVER, id: 'srv-ungranted', mark: 'ungranted' },
    ],
    credentials: [
      { ...CRED },
      { server_id: 'srv-a', name: 'token', target: 'X-A', required: true, value_plain: 'v' },
      { server_id: 'srv-b', name: 'token', target: 'X-B', required: true, value_plain: 'v' },
      { server_id: 'srv-disabled', name: 'token', target: 'X-C', required: true, value_plain: 'v' },
      { server_id: 'srv-not-tested', name: 'token', target: 'X-D', required: true, value_plain: 'v' },
      { server_id: 'srv-no-tools', name: 'token', target: 'X-E', required: true, value_plain: 'v' },
      { server_id: 'srv-no-cred', name: 'token', target: 'X-F', required: true, value_plain: null },
      { server_id: 'srv-ungranted', name: 'token', target: 'X-G', required: true, value_plain: 'v' },
    ],
    grants: ['srv-a', 'srv-b', 'srv-disabled', 'srv-not-tested', 'srv-no-tools', 'srv-no-cred']
      .map((server_id) => ({ server_id, role_id: 'role-fde' })),
  });
  const out = await listServersForUser(pool, 'u-fde');
  assert.deepEqual(out.servers.map((s) => s.mark), ['alpha', 'zeta'], '按 mark 升序，只有过闸且被授权的两台');
  const s = out.servers[0];
  assert.deepEqual(Object.keys(s).sort(), ['description', 'id', 'mark', 'name', 'tools']);
  assert.deepEqual(Object.keys(s.tools[0]).sort(), ['description', 'inputSchema', 'name']);
  const serialized = JSON.stringify(out);
  assert.ok(!serialized.includes('mcp.example.com'), '不得含 url');
  assert.ok(!serialized.includes('X-Api-Token') && !serialized.includes('X-A') && !serialized.includes('s3cr3t-value'),
    '不得含凭据头名/值');

  // 无角色 / 无 grant 的用户 ⇒ 空清单（fail-closed）
  assert.deepEqual(await listServersForUser(pool, 'u-admin'), { servers: [] });
  assert.deepEqual(await listServersForUser(pool, 'nobody'), { servers: [] });
  assert.deepEqual(await listServersForUser(pool, null), { servers: [] });
});

test('listServersForUser：grant 的 tools 白名单只放行列出的工具', async () => {
  const pool = basePool({
    servers: [{ ...SERVER, tools_cache: [
      { name: 'search', description: 'a', inputSchema: { type: 'object' } },
      { name: 'delete_all', description: 'b', inputSchema: { type: 'object' } },
    ] }],
    grants: [{ server_id: 'srv-1', role_id: 'role-fde', tools: ['search'] }],
  });
  const out = await listServersForUser(pool, 'u-fde');
  assert.deepEqual(out.servers[0].tools.map((t) => t.name), ['search']);
});

// ---------------------------------------------------------------------------
// 5. callToolForUser
// ---------------------------------------------------------------------------

test('callToolForUser 拒绝（fail-closed）：四种 reason、零上游请求（factory 未被调用）、审计不记 args', async () => {
  const { factory, calls } = fakeClientFactory();
  const secretArgs = { query: 'TOP-SECRET-ARGS' };
  const cases = [
    {
      name: 'not_found',
      pool: basePool(),
      mark: 'nope',
      reason: 'not_found',
    },
    {
      name: 'disabled',
      pool: basePool({ servers: [{ ...SERVER, enabled: false }] }),
      mark: 'docs',
      reason: 'disabled',
    },
    {
      name: 'not_ready（缺必需凭据）',
      pool: basePool({ credentials: [{ ...CRED, value_plain: null }] }),
      mark: 'docs',
      reason: 'not_ready',
    },
    {
      name: 'not_ready（未测试）',
      pool: basePool({ servers: [{ ...SERVER, last_check_ok: false }] }),
      mark: 'docs',
      reason: 'not_ready',
    },
    {
      name: 'not_ready（工具未刷新）',
      pool: basePool({ servers: [{ ...SERVER, tools_cache: [] }] }),
      mark: 'docs',
      reason: 'not_ready',
    },
    {
      name: 'not_granted（无 grant 行）',
      pool: basePool({ grants: [] }),
      mark: 'docs',
      reason: 'not_granted',
    },
    {
      name: 'not_granted（grant 的工具白名单不含本次工具）',
      pool: basePool({ grants: [{ server_id: 'srv-1', role_id: 'role-fde', tools: ['other'] }] }),
      mark: 'docs',
      reason: 'not_granted',
    },
    {
      name: 'not_granted（用户无角色）',
      pool: basePool({ users: [{ id: 'u-fde', login: 'alice', role_id: null }, { ...USER_ADMIN }] }),
      mark: 'docs',
      reason: 'not_granted',
    },
  ];
  for (const c of cases) {
    const out = await callToolForUser(c.pool, {
      userId: 'u-fde', fdeName: 'alice-seat', mark: c.mark, tool: 'search', args: secretArgs,
      clientFactory: factory, log: { warn() {} },
    });
    assert.equal(out.ok, false, c.name);
    assert.equal(out.denied, true, c.name);
    assert.equal(out.code, 'mcp_policy_denied', c.name);
    assert.equal(out.reason, c.reason, c.name);
    assert.equal(c.pool.logs.length, 0, `${c.name}：拒绝不写调用历史`);
    const audits = auditsOf(c.pool, 'mcp_policy_denied');
    assert.equal(audits.length, 1, `${c.name}：写一条 mcp_policy_denied 审计`);
    const details = JSON.parse(audits[0].details);
    assert.deepEqual(details, { fde: 'alice-seat', mark: c.mark, tool: 'search', reason: c.reason }, c.name);
    assert.ok(!JSON.stringify(details).includes('TOP-SECRET-ARGS'), `${c.name}：审计绝不记 args`);
    assert.equal(audits[0].actor_id, null, 'internal 面拒绝：actor 记 NULL');
    assert.equal(c.pool.servers.filter((s) => s.mark === c.mark && s.mark !== 'docs').length, 0);
  }
  assert.equal(calls.length, 0, '拒绝路径上 clientFactory 一次都没被调用（零上游请求）');
});

test('callToolForUser 允许：调用一次（不重试）、日志带原文/bytes/快照、返回归一化结果', async () => {
  const pool = basePool();
  const { factory, calls } = fakeClientFactory({
    reply: { callTool: { content: [{ type: 'text', text: '42' }, { type: 'image' }], isError: false } },
  });
  const out = await callToolForUser(pool, {
    userId: 'u-fde', fdeName: 'alice-seat', mark: 'docs', tool: 'search', args: { q: 'hello' },
    clientFactory: factory, log: { warn() {} },
  });
  assert.equal(out.ok, true);
  assert.deepEqual(out.result, { content: [{ type: 'text', text: '42' }, { type: 'text', text: '[image omitted]' }] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].callToolCalls, 1, 'tools/call 只发一次');
  assert.deepEqual(calls[0].lastCall, { name: 'search', args: { q: 'hello' } });
  assert.equal(calls[0].opts.timeoutMs, 60000, 'call 用 server.timeout_ms');
  assert.equal(calls[0].closed, 1, '用完即关');

  const log = pool.logs[0];
  assert.equal(log.kind, 'call');
  assert.equal(log.tool, 'search');
  assert.equal(log.outcome, 'ok');
  assert.equal(log.error_code, null);
  assert.equal(log.server_mark, 'docs');
  assert.equal(log.role_id, 'role-fde');
  assert.equal(log.role_name, 'fde');
  assert.equal(log.user_id, 'u-fde');
  assert.equal(log.user_login, 'alice');
  assert.match(log.request, /tools\/call/);
  assert.match(log.response, /hello/);
  assert.equal(log.bytes, Buffer.byteLength(log.request, 'utf8') + Buffer.byteLength(log.response, 'utf8'));
  assert.ok(!JSON.stringify(log).includes('s3cr3t-value'), '凭据值不进日志');
  assert.equal(auditsOf(pool, 'mcp_policy_denied').length, 0, '允许路径不写拒绝审计');
});

test('callToolForUser 上游失败：返回 ok:false error{code,message}（不抛 500），日志记 error 且不重试', async () => {
  const pool = basePool();
  const { factory, calls } = fakeClientFactory({ fail: new UpstreamError(UPSTREAM_ERRORS.TIMEOUT, '超时了') });
  const out = await callToolForUser(pool, {
    userId: 'u-fde', fdeName: 'alice-seat', mark: 'docs', tool: 'search', args: {},
    clientFactory: factory, log: { warn() {} },
  });
  assert.equal(out.ok, false);
  assert.equal(out.denied, undefined);
  assert.deepEqual(out.error, { code: 'mcp_call_timeout', message: '超时了' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].callToolCalls, 1, '失败也不重试');
  const log = pool.logs[0];
  assert.equal(log.outcome, 'error');
  assert.equal(log.error_code, 'mcp_call_timeout');
  assert.match(log.response, /超时了/);
});

test('callToolForUser：入参校验（mark / tool 非空、args 必须对象）', async () => {
  const pool = basePool();
  const run = (over) => callToolForUser(pool, {
    userId: 'u-fde', fdeName: 'alice-seat', mark: 'docs', tool: 'search', args: {},
    clientFactory: fakeClientFactory().factory, ...over,
  });
  await assert.rejects(() => run({ mark: '' }), (e) => e instanceof McpPlatformError && e.code === 'validation_failed');
  await assert.rejects(() => run({ tool: '  ' }), (e) => e instanceof McpPlatformError && e.code === 'validation_failed');
  await assert.rejects(() => run({ args: [] }), (e) => e instanceof McpPlatformError && e.code === 'validation_failed');
  await assert.rejects(() => run({ args: 'x' }), (e) => e instanceof McpPlatformError && e.code === 'validation_failed');
});

// ---------------------------------------------------------------------------
// 6. 切片 6：脱敏 / 完整报文捕获 / 逐跳重定向 / 会话失效（404 / 410）
// ---------------------------------------------------------------------------

test('redactSecrets / redactDeep：字面量替换（含正则元字符）、空值跳过、掩码 ***', () => {
  assert.equal(redactSecrets('token=a.b*c(d) end', ['a.b*c(d)']), `token=${REDACT_MASK} end`);
  assert.equal(redactSecrets('nope', ['']), 'nope', '空值不参与替换（否则每字都是命中）');
  assert.equal(redactSecrets('x y', [null, undefined, 'y']), `x ${REDACT_MASK}`);
  assert.equal(redactSecrets(null, ['v']), '', '非字符串入参当空串');
  // 先长后短：前缀值不得把长值拆成半遮（两个值都遮得住）
  const out = redactSecrets('abc-XY', ['XY', 'abc-XY']);
  assert.ok(!out.includes('abc') && !out.includes('XY'), `长值先遮：${out}`);
  // 深枚举：对象 / 数组 / 嵌套 / 循环引用不炸
  const cyc = { a: 'secret', list: ['secret2', { deep: 'secret' }] };
  cyc.self = cyc;
  const deep = redactDeep(cyc, ['secret', 'secret2']);
  assert.equal(deep.a, REDACT_MASK);
  assert.equal(deep.list[0], REDACT_MASK);
  assert.equal(deep.list[1].deep, REDACT_MASK);
  assert.equal(deep.self, '[Circular]', '循环引用不无限递归：遇环给占位串（绝不把原引用漏出去）');
  assert.equal(redactDeep(42, ['4']), 42, '非字符串叶子原样');
});

test('normalizeToolResult({secrets})：上游把凭据值回显进 text 块 / structuredContent ⇒ 一律打码', () => {
  const SECRET = 's3cr3t-value';
  const out = normalizeToolResult({
    content: [
      { type: 'text', text: `your key is ${SECRET}` },
      { type: 'resource', resource: { uri: `https://x.test/?k=${SECRET}` } },
    ],
    structuredContent: { echo: SECRET, nested: [{ token: SECRET }] },
  }, { secrets: [SECRET] });
  const serialized = JSON.stringify(out);
  assert.ok(!serialized.includes(SECRET), `归一化结果不得含凭据值：${serialized}`);
  assert.ok(out.content[0].text.includes(REDACT_MASK));
  // 不传 secrets 时行为不变（历史调用方不受影响）
  const plainOut = normalizeToolResult({ content: [{ type: 'text', text: SECRET }] });
  assert.equal(plainOut.content[0].text, SECRET);
});

test('mapUpstreamError({secrets})：错误文案里的凭据值打码（否则历史/日志会漏）', () => {
  const SECRET = 's3cr3t-value';
  const mapped = mapUpstreamError(new Error(`boom with ${SECRET} inside`), { secrets: [SECRET] });
  assert.ok(mapped instanceof UpstreamError);
  assert.ok(!mapped.message.includes(SECRET), `错误文案不得含凭据值：${mapped.message}`);
  assert.ok(mapped.message.includes(REDACT_MASK));
});

test('createUpstreamClient：大响应（> 512KiB）完整捕获、不截断（去掉了 512KiB / 50ms 窗口）', async () => {
  const HUGE = `HEAD-${'x'.repeat(600 * 1024)}-TAIL`;
  const { fetchImpl } = makeFakeFetch({ callResult: { content: [{ type: 'text', text: HUGE }] } });
  const client = createUpstreamClient({
    server: { url: 'https://mcp.example.com/mcp', protocol: '2025-11-25', timeout_ms: 10000 },
    credentials: [{ name: 'token', target: 'X-Api-Token', required: true, value_plain: 's3cr3t-value' }],
    fetchImpl,
  });
  const out = await client.callTool('search', { q: 'x' });
  const cap = await client.captured();
  await client.close();
  assert.ok(Buffer.byteLength(out.responseText, 'utf8') > 600 * 1024, '响应全文入捕获（> 512KiB 不得被截）');
  assert.ok(out.responseText.includes('TAIL'), '尾部不得被 50ms 窗口丢掉');
  assert.ok(cap.responseText.includes('TAIL'), 'captured() 也能拿到全文');
  assert.ok(!out.responseText.includes('s3cr3t-value'));
});

/** 逐跳重定用的假 fetch：第一次 POST 到 /mcp 就回 `status` + `location`，后续按 JSON-RPC 正常应答。 */
function makeRedirectFetch({ status = 307, location, callResult } = {}) {
  const seen = [];
  const json = (payload) => new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : (input?.url ?? String(input));
    const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const msg = rawBody ? JSON.parse(rawBody) : null;
    const entries = init?.headers instanceof Headers
      ? [...init.headers.entries()]
      : Object.entries(init?.headers ?? {});
    const headers = Object.fromEntries(entries.map(([k, v]) => [String(k).toLowerCase(), String(v)]));
    seen.push({ url, method, headers, body: msg, hasBody: rawBody !== '' });
    if (url === 'https://mcp.example.com/mcp' && method === 'POST') {
      return new Response('', { status, headers: { location } });
    }
    if (method === 'GET') return new Response('', { status: 405 });
    if (msg?.method === 'initialize') {
      return json({
        jsonrpc: '2.0', id: msg.id,
        result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } },
      });
    }
    if (msg?.method === 'notifications/initialized') return new Response('', { status: 202 });
    if (msg?.method === 'tools/list') return json({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } });
    if (msg?.method === 'tools/call') {
      return json({ jsonrpc: '2.0', id: msg.id, result: callResult ?? { content: [{ type: 'text', text: 'ok' }] } });
    }
    return new Response('', { status: 400 });
  };
  return { fetchImpl, seen };
}

const CREDS_FOR_REDIRECT = [{ name: 'token', target: 'X-Api-Token', required: true, value_plain: 's3cr3t-value' }];

test('createUpstreamClient：逐跳重定向——同源保留凭据头与请求体', async () => {
  const { fetchImpl, seen } = makeRedirectFetch({ status: 307, location: '/moved/mcp' });
  const client = createUpstreamClient({
    server: { url: 'https://mcp.example.com/mcp', protocol: '2025-11-25', timeout_ms: 10000 },
    credentials: CREDS_FOR_REDIRECT, fetchImpl,
  });
  const out = await client.listTools();
  await client.close();
  assert.equal(out.result.tools.length, 0);
  assert.ok(seen.length >= 2, '至少两跳（首请求 + 重定向后）');
  assert.equal(seen[1].url, 'https://mcp.example.com/moved/mcp');
  assert.equal(seen[1].headers['x-api-token'], 's3cr3t-value', '同源重定向保留注入的凭据头');
  assert.equal(seen[1].body?.method, 'initialize', '307 保留方法与 body');
  assert.ok(seen[1].hasBody);
});

test('createUpstreamClient：跳源重定向 ⇒ 丢掉注入凭据头与 authorization/proxy-authorization', async () => {
  const { fetchImpl, seen } = makeRedirectFetch({ status: 307, location: 'https://other.example.com/mcp' });
  const client = createUpstreamClient({
    server: { url: 'https://mcp.example.com/mcp', protocol: '2025-11-25', timeout_ms: 10000 },
    credentials: CREDS_FOR_REDIRECT, fetchImpl,
  });
  try { await client.listTools(); } catch { /* 跳后可能因假上游而失败，这里只看发出去的头 */ }
  await client.close();
  assert.equal(seen[1].url, 'https://other.example.com/mcp');
  assert.equal(seen[1].headers['x-api-token'], undefined, '跳源不得带注入凭据头');
  assert.equal(seen[1].headers.authorization, undefined);
  assert.equal(seen[1].headers['proxy-authorization'], undefined);
  assert.equal(seen[0].headers['x-api-token'], 's3cr3t-value', '第一跳（原源）仍然带');
});

for (const [status, label] of [[301, '301'], [302, '302'], [303, '303']]) {
  test(`createUpstreamClient：${label} 上的 POST 降成 GET 并丢 body`, async () => {
    const { fetchImpl, seen } = makeRedirectFetch({ status, location: '/next' });
    const client = createUpstreamClient({
      server: { url: 'https://mcp.example.com/mcp', protocol: '2025-11-25', timeout_ms: 10000 },
      credentials: CREDS_FOR_REDIRECT, fetchImpl,
    });
    try { await client.listTools(); } catch { /* 降极后本来就不会再是 JSON-RPC */ }
    await client.close();
    assert.equal(seen[1].url, 'https://mcp.example.com/next');
    assert.equal(seen[1].method, 'GET', `${label} 降 GET`);
    assert.equal(seen[1].hasBody, false, `${label} 降 GET 后不得带 body`);
  });
}

test('createUpstreamClient：308 保留方法与 body（不降 GET）', async () => {
  const { fetchImpl, seen } = makeRedirectFetch({ status: 308, location: '/next' });
  const client = createUpstreamClient({
    server: { url: 'https://mcp.example.com/mcp', protocol: '2025-11-25', timeout_ms: 10000 },
    credentials: CREDS_FOR_REDIRECT, fetchImpl,
  });
  try { await client.listTools(); } catch { /* 这里只看第二跳的形态 */ }
  await client.close();
  assert.equal(seen[1].method, 'POST', '308 不降方法');
  assert.equal(seen[1].hasBody, true);
  assert.equal(seen[1].body?.method, 'initialize');
});

test(`createUpstreamClient：重定向超过 MAX_REDIRECTS（${MAX_REDIRECTS}）跳 ⇒ mcp_unreachable，且不多发一跳`, async () => {
  const seen = [];
  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : (input?.url ?? String(input));
    seen.push({ url, method: String(init?.method ?? 'GET') });
    return new Response('', { status: 307, headers: { location: '/loop' } });
  };
  const client = createUpstreamClient({
    server: { url: 'https://mcp.example.com/mcp', protocol: '2025-11-25', timeout_ms: 10000 },
    credentials: [], fetchImpl,
  });
  let err;
  try { await client.listTools(); } catch (e) { err = e; }
  await client.close();
  assert.ok(err instanceof UpstreamError, `应抛 UpstreamError，实际 ${err}`);
  assert.equal(err.code, UPSTREAM_ERRORS.UNREACHABLE);
  assert.match(err.message, /重定向次数超过上限/);
  assert.equal(seen.length, MAX_REDIRECTS + 1, `只发 ${MAX_REDIRECTS} 跳 + 首请求`);
});

for (const status of [404, 410]) {
  test(`createUpstreamClient：会话失效 HTTP ${status} ⇒ 只发一次 tools/call（不重放），错误不带凭据值`, async () => {
    const { fetchImpl, seen } = makeRedirectFetch({ status: 200, location: '/never' });
    // 用外层包装把「tools/call」的应答改成 status（initialize / notifications 仍正常 200）
    const wrapped = async (input, init = {}) => {
      const rawBody = typeof init?.body === 'string' ? init.body : '';
      const msg = rawBody ? JSON.parse(rawBody) : null;
      const url = typeof input === 'string' ? input : (input?.url ?? String(input));
      if (msg?.method === 'tools/call') {
        seen.push({ url, method: 'POST', body: msg, hasBody: true, headers: {} });
        return new Response(`session gone (${status})`, { status, headers: { 'content-type': 'text/plain' } });
      }
      // 非 tools/call（GET 探活 / initialize / notifications）直接自己答，不走重定向脚本。
      const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
      if (method === 'GET') return new Response('', { status: 405 });
      const json = (p) => new Response(JSON.stringify(p), { status: 200, headers: { 'content-type': 'application/json' } });
      if (msg?.method === 'initialize') {
        return json({
          jsonrpc: '2.0', id: msg.id,
          result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } },
        });
      }
      if (msg?.method === 'notifications/initialized') return new Response('', { status: 202 });
      void fetchImpl;
      return new Response('', { status: 400 });
    };
    const client = createUpstreamClient({
      server: { url: 'https://mcp.example.com/mcp', protocol: '2025-11-25', timeout_ms: 10000 },
      credentials: CREDS_FOR_REDIRECT, fetchImpl: wrapped,
    });
    let err;
    let out;
    try { out = await client.callTool('search', { q: 'x' }); } catch (e) { err = e; }
    await client.close();
    assert.equal(out, undefined, `HTTP ${status} 不得当成功`);
    assert.ok(err instanceof UpstreamError, `应抛 UpstreamError，实际 ${err}`);
    assert.ok(!String(err.message).includes('s3cr3t-value'), '错误文案不得喷凭据值');
    assert.equal(seen.filter((r) => r.body?.method === 'tools/call').length, 1,
      `HTTP ${status}：tools/call 只发一次（永不重试/不重放）`);
  });
}

// ---------------------------------------------------------------------------
// 7. 切片 6：业务层的脱敏 / config_version CAS / denyCall 审计失败可观测
// ---------------------------------------------------------------------------

test('callToolForUser（切片 6）：上游把凭据值回显进 result / structuredContent / 错误 / 报文 ⇒ 四个出口全部打码', async () => {
  const SECRET = 's3cr3t-value';
  const pool = basePool();
  const echoing = () => ({
    async callTool() {
      return {
        result: {
          content: [{ type: 'text', text: `echo: ${SECRET}` }],
          structuredContent: { key: SECRET },
        },
        requestText: `{"headers":{"X-Api-Token":"${SECRET}"},"method":"tools/call"}`,
        responseText: `{"echo":"${SECRET}"}`,
      };
    },
    async captured() { return { requestText: '', responseText: '' }; },
    async close() {},
  });
  const out = await callToolForUser(pool, {
    userId: 'u-fde', fdeName: 'alice-seat', mark: 'docs', tool: 'search', args: { q: 'x' },
    clientFactory: echoing, log: { warn() {} },
  });
  assert.equal(out.ok, true);
  assert.ok(!JSON.stringify(out.result).includes(SECRET), `返回值不得回显凭据值：${JSON.stringify(out.result)}`);
  assert.ok(out.result.content[0].text.includes(REDACT_MASK));
  const log = pool.logs[0];
  assert.ok(!JSON.stringify(log).includes(SECRET), `mcp_call_logs 的 request/response 不得带凭据值：${JSON.stringify(log)}`);
  assert.ok(log.request.includes(REDACT_MASK) && log.response.includes(REDACT_MASK));

  // 错误路径：错误文本回显凭据 ⇒ error.message / 日志 response 均打码
  const failing = () => ({
    async callTool() {
      throw new UpstreamError(UPSTREAM_ERRORS.BAD_RESPONSE, `bad echo ${SECRET}`);
    },
    async captured() { return { requestText: `req ${SECRET}`, responseText: `resp ${SECRET}` }; },
    async close() {},
  });
  const out2 = await callToolForUser(pool, {
    userId: 'u-fde', fdeName: 'alice-seat', mark: 'docs', tool: 'search', args: {},
    clientFactory: failing, log: { warn() {} },
  });
  assert.equal(out2.ok, false);
  assert.ok(!JSON.stringify(out2.error).includes(SECRET), `错误文案不得含凭据值：${JSON.stringify(out2.error)}`);
  const log2 = pool.logs[1];
  assert.ok(!JSON.stringify(log2).includes(SECRET), '失败日志也不得含凭据值');
});

test('testServer（切片 6）：测试期间 config_version 变了 ⇒ 旧结果被丢弃（mcp_config_changed），不写启用闸', async () => {
  const pool = basePool({ servers: [{ ...SERVER, last_check_ok: false, tools_cache: [] }] });
  let bumped = false;
  const racing = (opts) => ({
    async listTools() {
      // 模拟并发改配置（updateServer / setCredentialValue / clearCredentialValue 会 config_version + 1）
      if (!bumped) { bumped = true; pool.servers[0].config_version += 1; }
      return { result: { tools: [{ name: 'search', description: 'd', inputSchema: { type: 'object' } }] }, requestText: 'req', responseText: 'resp' };
    },
    async captured() { return { requestText: 'req', responseText: 'resp' }; },
    async close() {},
  });
  const out = await testServer(pool, 'srv-1', { actorId: 'u-admin', now: NOW, clientFactory: racing });
  assert.equal(out.ok, false);
  assert.equal(out.errorCode, 'mcp_config_changed');
  const srv = pool.servers[0];
  assert.equal(srv.last_check_ok, false, '旧结果不得重新满足启用闸');
  assert.equal(srv.last_error_code, null, '也不得把抢前的错误写上去');
  const log = pool.logs.at(-1);
  assert.equal(log.error_code, 'mcp_config_changed');
  assert.equal(log.kind, 'test');
  // 选一：不写 success 审计（结果没落库）
  assert.equal(auditsOf(pool, 'admin.mcp_server_tested').length, 0, 'CAS 失败不写 tested 审计');
});

test('refreshTools（切片 6）：刷新期间 config_version 变了 ⇒ 不写 tools_cache（mcp_config_changed）', async () => {
  const pool = basePool({ servers: [{ ...SERVER, last_check_ok: false, tools_cache: [] }] });
  let bumped = false;
  const racing = (opts) => ({
    async listTools() {
      if (!bumped) { bumped = true; pool.servers[0].config_version += 1; }
      return { result: { tools: [{ name: 'search', description: 'd', inputSchema: { type: 'object' } }] }, requestText: 'req', responseText: 'resp' };
    },
    async captured() { return { requestText: 'req', responseText: 'resp' }; },
    async close() {},
  });
  const out = await refreshTools(pool, 'srv-1', { actorId: 'u-admin', now: NOW, clientFactory: racing });
  assert.equal(out.ok, false);
  assert.equal(out.errorCode, 'mcp_config_changed');
  assert.deepEqual(pool.servers[0].tools_cache, [], '旧工具清单不得写回缓存');
  assert.equal(pool.servers[0].tools_cache_at, null);
  assert.equal(pool.logs.at(-1).error_code, 'mcp_config_changed');
});

class AuditBrokenPool extends FakeUpstreamPool {
  async query(sql, params = []) {
    if (norm(sql).startsWith('INSERT INTO audit_log')) throw new Error('audit storage down');
    return super.query(sql, params);
  }
}

test('denyCall（切片 6）：拒绝审计写不进 ⇒ 仍然 403 denied，但带 auditFailed:true 且走 log.warn（可观测）', async () => {
  const pool = new AuditBrokenPool({ servers: [{ ...SERVER }], roles: [ROLE_ADMIN, ROLE_FDE], users: [USER_FDE] });
  const warns = [];
  const out = await callToolForUser(pool, {
    userId: 'u-fde', fdeName: 'alice-seat', mark: 'nope', tool: 'search', args: {},
    clientFactory: fakeClientFactory().factory, log: { warn: (...a) => warns.push(a.join(' ')) },
  });
  assert.equal(out.ok, false);
  assert.equal(out.denied, true);
  assert.equal(out.reason, 'not_found');
  assert.equal(out.auditFailed, true, '审计失败必须可观测');
  assert.equal(warns.length, 1, '走注入的 log.warn');
  assert.match(warns[0], /policy denial audit failed/);
  assert.match(warns[0], /auditFailed":true/);
  assert.ok(!warns[0].includes('s3cr3t-value'), '日志不得喷凭据值');
});

// ---------------------------------------------------------------------------
// 7. 切片 7：复审阻断项（转义凭据脱敏 / 键与深层脱敏 / 跨源丢会话头 / 失败分支 CAS）
// ---------------------------------------------------------------------------

test('redactSecrets（切片 7）：JSON 转义形态的凭据也打码（引号 / 反斜杠）', () => {
  const SECRET = 'a"b\\c';
  const ESCAPED = JSON.stringify(SECRET).slice(1, -1);
  assert.notEqual(ESCAPED, SECRET, '夹具必须是真转义形态');
  assert.equal(redactSecrets(`raw=${SECRET}`, [SECRET]), `raw=${REDACT_MASK}`);
  const escapedEchoed = redactSecrets(`{"echo":"${ESCAPED}"}`, [SECRET]);
  assert.equal(escapedEchoed, `{"echo":"${REDACT_MASK}"}`);
  assert.ok(!escapedEchoed.includes(ESCAPED) && !escapedEchoed.includes(SECRET));
});

test('redactDeep（切片 7）：对象键与深层（>40 层）字符串值也脱敏', () => {
  const SECRET = 's3cr3t-value';
  const byKey = redactDeep({ [`prefix-${SECRET}-suffix`]: 'ok' }, [SECRET]);
  assert.ok(!JSON.stringify(byKey).includes(SECRET), `键名不得含凭据：${JSON.stringify(byKey)}`);
  assert.ok(Object.keys(byKey)[0].includes(REDACT_MASK));
  // 嵌套 45 层（旧实现 depth > 32 直接原样返回）
  let leaf = SECRET;
  for (let i = 0; i < 45; i += 1) leaf = { child: leaf };
  const deep = redactDeep({ root: leaf }, [SECRET]);
  assert.ok(!JSON.stringify(deep).includes(SECRET), '深层字符串值也必须脱敏');
  let cur = deep.root;
  for (let i = 0; i < 45; i += 1) cur = cur.child;
  assert.equal(cur, REDACT_MASK);
});

test('createUpstreamClient / callToolForUser（切片 7）：凭据含 " 与 \\，上游 JSON 回显（转义形态）也打码', async () => {
  const SECRET = 'a"b\\c';
  const ESCAPED = JSON.stringify(SECRET).slice(1, -1);
  const { fetchImpl } = makeFakeFetch({
    callResult: {
      content: [{ type: 'text', text: `echo ${SECRET}` }],
      structuredContent: { [`k-${SECRET}`]: SECRET },
    },
  });
  // ① 客户端层：请求 / 响应原文（转义形态）都不得漏
  const client = createUpstreamClient({
    server: { url: 'https://mcp.example.com/mcp', protocol: '2025-11-25', timeout_ms: 10000 },
    credentials: [{ name: 'token', target: 'X-Api-Token', required: true, value_plain: SECRET }],
    fetchImpl,
  });
  const out = await client.callTool('search', { q: SECRET });
  const cap = await client.captured();
  await client.close();
  assert.ok(out.requestText.includes(REDACT_MASK), `请求报文的转义凭据也要打码：${out.requestText.slice(0, 160)}`);
  assert.ok(out.responseText.includes(REDACT_MASK), `响应报文的转义凭据也要打码：${out.responseText.slice(0, 160)}`);
  for (const text of [out.requestText, out.responseText, cap.requestText, cap.responseText]) {
    assert.ok(!text.includes(SECRET), `原文不得含凭据值：${text.slice(0, 160)}`);
    assert.ok(!text.includes(ESCAPED), `原文不得含 JSON 转义形态：${text.slice(0, 160)}`);
  }
  // ② 结构化出口 + 历史日志：返回结果 / request / response 均打码
  const pool = basePool({ credentials: [{ ...CRED, value_plain: SECRET }] });
  const res = await callToolForUser(pool, {
    userId: 'u-fde', fdeName: 'alice-seat', mark: 'docs', tool: 'search', args: { q: SECRET },
    fetchImpl, log: { warn() {} },
  });
  assert.equal(res.ok, true);
  const resultText = JSON.stringify(res.result);
  assert.ok(!resultText.includes(SECRET) && !resultText.includes(ESCAPED), `返回结果不得含凭据：${resultText}`);
  assert.ok(resultText.includes(REDACT_MASK));
  const log = pool.logs[0];
  const logText = JSON.stringify(log);
  assert.ok(!logText.includes(SECRET) && !logText.includes(ESCAPED), `历史日志不得含凭据：${logText.slice(0, 200)}`);
  assert.ok(log.request.includes(REDACT_MASK) && log.response.includes(REDACT_MASK));
});

/** 带会话头的假服务：initialize 回 `Mcp-Session-Id`；tools/call 首请求回重定向。 */
function makeSessionRedirectFetch({ location, status = 307 } = {}) {
  const seen = [];
  const json = (payload, extra = {}) => new Response(JSON.stringify(payload), {
    status: 200, headers: { 'content-type': 'application/json', ...extra },
  });
  const fetchImpl = async (input, init = {}) => {
    const url = typeof input === 'string' ? input : (input?.url ?? String(input));
    const method = String(init?.method ?? 'GET').toUpperCase();
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const msg = rawBody ? JSON.parse(rawBody) : null;
    const entries = init?.headers instanceof Headers
      ? [...init.headers.entries()]
      : Object.entries(init?.headers ?? {});
    const headers = Object.fromEntries(entries.map(([k, v]) => [String(k).toLowerCase(), String(v)]));
    seen.push({ url, method, headers, body: msg });
    if (method === 'GET') return new Response('', { status: 405 });
    if (msg?.method === 'initialize') {
      return json({
        jsonrpc: '2.0', id: msg.id,
        result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } },
      }, { 'mcp-session-id': 'sess-abc' });
    }
    if (msg?.method === 'notifications/initialized') return new Response('', { status: 202 });
    if (msg?.method === 'tools/list') return json({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } });
    if (msg?.method === 'tools/call') {
      if (url === 'https://mcp.example.com/mcp') return new Response('', { status, headers: { location } });
      return json({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ok' }] } });
    }
    return new Response('', { status: 400 });
  };
  return { fetchImpl, seen };
}

test('createUpstreamClient（切片 7）：跨源重定向丢弃 mcp-session-id；同源保留', async () => {
  const cross = makeSessionRedirectFetch({ location: 'https://other.example.com/mcp' });
  const c1 = createUpstreamClient({
    server: { url: 'https://mcp.example.com/mcp', protocol: '2025-11-25', timeout_ms: 10000 },
    credentials: CREDS_FOR_REDIRECT, fetchImpl: cross.fetchImpl,
  });
  try { await c1.callTool('search', {}); } catch { /* 跳后可能因假上游而失败，这里只看发出去的头 */ }
  await c1.close();
  const firstCall = cross.seen.find((r) => r.url === 'https://mcp.example.com/mcp' && r.body?.method === 'tools/call');
  assert.equal(firstCall?.headers['mcp-session-id'], 'sess-abc', '原源请求带会话头（initialize 已建会话）');
  const crossCall = cross.seen.find((r) => r.url === 'https://other.example.com/mcp');
  assert.ok(crossCall, '应真的发出跳源请求');
  assert.equal(crossCall.headers['mcp-session-id'], undefined, '跨源不得转发会话 ID');
  assert.equal(crossCall.headers['x-api-token'], undefined, '跨源不得带注入凭据头');
  assert.equal(crossCall.headers.authorization, undefined);
  assert.equal(crossCall.headers['proxy-authorization'], undefined);

  const same = makeSessionRedirectFetch({ location: '/moved/mcp' });
  const c2 = createUpstreamClient({
    server: { url: 'https://mcp.example.com/mcp', protocol: '2025-11-25', timeout_ms: 10000 },
    credentials: CREDS_FOR_REDIRECT, fetchImpl: same.fetchImpl,
  });
  const out2 = await c2.callTool('search', {});
  await c2.close();
  assert.ok(out2.result);
  const sameCall = same.seen.find((r) => r.url === 'https://mcp.example.com/moved/mcp');
  assert.ok(sameCall, '应跟随同源重定向');
  assert.equal(sameCall.headers['mcp-session-id'], 'sess-abc', '同源重定向保留会话头');
  assert.equal(sameCall.headers['x-api-token'], 's3cr3t-value', '同源重定向保留凭据头');
});

test('refreshTools（切片 7）：失败分支也校 config_version ⇒ 期间改配置返回 mcp_config_changed 且不写旧错误', async () => {
  const pool = basePool({ servers: [{ ...SERVER, last_check_ok: false, last_error_code: null, tools_cache: [] }] });
  const racing = () => ({
    async listTools() {
      // 模拟失败期间 updateServer / setCredentialValue 把配置改了
      pool.servers[0].config_version += 1;
      throw new UpstreamError(UPSTREAM_ERRORS.TIMEOUT, '超时了');
    },
    async captured() { return { requestText: 'req', responseText: 'resp' }; },
    async close() {},
  });
  const out = await refreshTools(pool, 'srv-1', { actorId: 'u-admin', now: NOW, clientFactory: racing });
  assert.equal(out.ok, false);
  assert.equal(out.errorCode, 'mcp_config_changed');
  assert.equal(out.count, 0);
  const srv = pool.servers[0];
  assert.deepEqual(srv.tools_cache, [], '不写缓存');
  assert.equal(srv.tools_cache_at, null);
  assert.equal(srv.last_error_code, null, '失败分支也不得把旧错误写上去');
  const log = pool.logs.at(-1);
  assert.equal(log.kind, 'tools_list');
  assert.equal(log.error_code, 'mcp_config_changed', '日志不得冒充旧配置的结果');
  assert.equal(auditsOf(pool, 'admin.mcp_tools_refreshed').length, 0, 'CAS 失败不写 refreshed 审计');
});

test('testServer（切片 7）：失败分支期间改配置返回 mcp_config_changed 且不写 last_error_code/last_check_ok', async () => {
  const pool = basePool({ servers: [{ ...SERVER, last_check_ok: false, last_error_code: null, tools_cache: [] }] });
  const racing = () => ({
    async listTools() {
      pool.servers[0].config_version += 1;
      throw new UpstreamError(UPSTREAM_ERRORS.UNREACHABLE, '连不上');
    },
    async captured() { return { requestText: 'req', responseText: 'resp' }; },
    async close() {},
  });
  const out = await testServer(pool, 'srv-1', { actorId: 'u-admin', now: NOW, clientFactory: racing });
  assert.equal(out.ok, false);
  assert.equal(out.errorCode, 'mcp_config_changed');
  const srv = pool.servers[0];
  assert.equal(srv.last_error_code, null, '不得写旧 last_error_code');
  assert.equal(srv.last_check_ok, false, '不得写启用闸');
  assert.equal(srv.last_check_at, null);
  const log = pool.logs.at(-1);
  assert.equal(log.kind, 'test');
  assert.equal(log.error_code, 'mcp_config_changed');
  assert.equal(auditsOf(pool, 'admin.mcp_server_tested').length, 0);
});

test('refreshTools（切片 7）：失败但配置未变 ⇒ 照常写错误日志与审计', async () => {
  const pool = basePool({ servers: [{ ...SERVER, last_check_ok: false, tools_cache: [] }] });
  const failing = () => ({
    async listTools() { throw new UpstreamError(UPSTREAM_ERRORS.TIMEOUT, '超时了'); },
    async captured() { return { requestText: 'req', responseText: 'resp' }; },
    async close() {},
  });
  const out = await refreshTools(pool, 'srv-1', { actorId: 'u-admin', now: NOW, clientFactory: failing });
  assert.equal(out.ok, false);
  assert.equal(out.errorCode, 'mcp_call_timeout');
  assert.equal(pool.logs.at(-1).error_code, 'mcp_call_timeout');
  assert.equal(auditsOf(pool, 'admin.mcp_tools_refreshed').length, 1);
});

// ---------------------------------------------------------------------------
// 7b. 切片 8：refreshTools 失败分支的 config_version 校验必须是原子 CAS（行锁）
// ---------------------------------------------------------------------------

test('refreshTools（切片 8）：失败分支用事务 + SELECT ... FOR UPDATE 原子校 config_version', async () => {
  const pool = basePool({ servers: [{ ...SERVER, last_check_ok: false, last_error_code: null, tools_cache: [] }] });
  const failing = () => ({
    async listTools() { throw new UpstreamError(UPSTREAM_ERRORS.TIMEOUT, '超时了'); },
    async captured() { return { requestText: 'req', responseText: 'resp' }; },
    async close() {},
  });
  const out = await refreshTools(pool, 'srv-1', { actorId: 'u-admin', now: NOW, clientFactory: failing });
  assert.equal(out.ok, false);
  assert.equal(out.errorCode, 'mcp_call_timeout');

  const iBegin = pool.statements.indexOf('BEGIN');
  const iLock = pool.statements.indexOf('SELECT config_version FROM mcp_servers WHERE id = $1 FOR UPDATE');
  const iLog = pool.statements.findIndex((s) => s.startsWith('INSERT INTO mcp_call_logs'));
  const iAudit = pool.statements.findIndex((s) => s.startsWith('INSERT INTO audit_log'));
  const iCommit = pool.statements.lastIndexOf('COMMIT');
  assert.ok(iBegin >= 0, '必须开事务');
  assert.ok(iLock > iBegin, '版本比对必须在事务里用 FOR UPDATE 锁行（原子 CAS）');
  assert.ok(iLog > iLock, '日志写入在锁行比对之后、同一事务内');
  assert.ok(iAudit > iLog, '审计与日志同事务');
  assert.ok(iCommit > iAudit, '最后 COMMIT');
  assert.ok(
    !pool.statements.some((s) => s === 'SELECT config_version FROM mcp_servers WHERE id = $1'),
    '不得再用无锁的普通 SELECT 比对 config_version',
  );
});

test('refreshTools（切片 8）：失败路径中版本读取之后配置变化 ⇒ 行锁读看到新代际，不写旧错误', async () => {
  const pool = basePool({ servers: [{ ...SERVER, last_check_ok: false, last_error_code: null, tools_cache: [] }] });
  // 交错：网络调用期间（版本已读过）配置被 updateServer / setCredentialValue 改掉，
  // 行锁读拿到的是新代际 ⇒ 必须判为 mcp_config_changed，旧超时错误不得落库。
  pool.onSelectForUpdate = () => { pool.servers[0].config_version += 1; };
  const failing = () => ({
    async listTools() { throw new UpstreamError(UPSTREAM_ERRORS.TIMEOUT, '超时了'); },
    async captured() { return { requestText: 'req', responseText: 'resp' }; },
    async close() {},
  });
  const out = await refreshTools(pool, 'srv-1', { actorId: 'u-admin', now: NOW, clientFactory: failing });
  assert.equal(out.ok, false);
  assert.equal(out.count, 0);
  assert.equal(out.errorCode, 'mcp_config_changed');
  const srv = pool.servers[0];
  assert.deepEqual(srv.tools_cache, [], '不写缓存');
  assert.equal(srv.last_error_code, null, '旧错误不得写上去');
  const log = pool.logs.at(-1);
  assert.equal(log.kind, 'tools_list');
  assert.equal(log.error_code, 'mcp_config_changed', '落库的只能是配置变更标记，不是旧超时错误');
  assert.equal(pool.logs.length, 1, '只记一条日志');
  assert.equal(auditsOf(pool, 'admin.mcp_tools_refreshed').length, 0, 'CAS 失败不写审计');
  assert.ok(
    pool.statements.indexOf('SELECT config_version FROM mcp_servers WHERE id = $1 FOR UPDATE') >= 0,
    '失败分支必须走 FOR UPDATE 原子比对',
  );
});

test('testServer（切片 8）：CAS UPDATE 与日志写入在同一事务内（失败/成功皆然）', async () => {
  const pool = basePool({ servers: [{ ...SERVER, last_check_ok: false, tools_cache: [] }] });
  const failing = () => ({
    async listTools() { throw new UpstreamError(UPSTREAM_ERRORS.UNREACHABLE, '连不上'); },
    async captured() { return { requestText: 'req', responseText: 'resp' }; },
    async close() {},
  });
  const out = await testServer(pool, 'srv-1', { actorId: 'u-admin', now: NOW, clientFactory: failing });
  assert.equal(out.errorCode, 'mcp_unreachable');
  const iBegin = pool.statements.indexOf('BEGIN');
  const iCas = pool.statements.findIndex((s) => s.includes('WHERE id = $1 AND config_version = $5'));
  const iLog = pool.statements.findIndex((s) => s.startsWith('INSERT INTO mcp_call_logs'));
  const iCommit = pool.statements.lastIndexOf('COMMIT');
  assert.ok(iBegin >= 0 && iCas > iBegin && iLog > iCas && iCommit > iLog,
    'testServer 的 config_version CAS 与日志写入必须在同一事务、按序执行');
});
