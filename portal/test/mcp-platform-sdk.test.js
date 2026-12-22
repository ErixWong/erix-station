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
      last_error_code: null, tools_cache: [], tools_cache_at: null, ...s,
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
    if (s.startsWith('SELECT s.id, s.mark, s.name, s.description, s.url, s.protocol, s.timeout_ms, s.enabled, s.last_check_ok, s.last_error_code, s.tools_cache FROM mcp_servers s WHERE s.id = $1')) {
      const row = this.servers.find((x) => x.id === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (s.startsWith('SELECT s.id, s.mark, s.name, s.description, s.url, s.protocol, s.timeout_ms, s.enabled, s.last_check_ok, s.tools_cache FROM mcp_servers s WHERE s.mark = $1')) {
      const row = this.servers.find((x) => x.mark === params[0]);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }

    // ── 凭据行（**带 value_plain**，只喂上游客户端） ─────────────────────────
    if (s.startsWith('SELECT name, target, required, value_plain FROM mcp_server_credentials WHERE server_id = $1')) {
      const rows = this.credentials.filter((c) => c.server_id === params[0])
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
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

    // ── 写 ───────────────────────────────────────────────────────────────────
    if (s.startsWith('UPDATE mcp_servers SET last_check_at = $2, last_check_ok = $3, last_error_code = $4, updated_at = now() WHERE id = $1')) {
      const srv = this.servers.find((x) => x.id === params[0]);
      if (!srv) return { rows: [], rowCount: 0 };
      srv.last_check_at = params[1];
      srv.last_check_ok = params[2];
      srv.last_error_code = params[3];
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('UPDATE mcp_servers SET tools_cache = $2::jsonb, tools_cache_at = $3, updated_at = now() WHERE id = $1')) {
      const srv = this.servers.find((x) => x.id === params[0]);
      if (!srv) return { rows: [], rowCount: 0 };
      srv.tools_cache = JSON.parse(params[1]);
      srv.tools_cache_at = params[2];
      return { rows: [], rowCount: 1 };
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
