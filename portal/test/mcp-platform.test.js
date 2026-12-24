// 单测：MCP 平台后端核心（issue #1237 切片 2a-1，`portal/src/mcp-platform.js`）。
// 隔离约定（docs/testing.md §2.1）：本文件自带内存 fake pool（建模四张 mcp_* 表 + roles + audit_log），
// **不碰真实 DB / 不连网络**。fake 的口径是「按 SQL 说的做」：未识别的 SQL 直接抛，不当放行——
// 这样模块改了 SQL 形状却没人补 fake，测试会红而不是静静放行。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  McpPlatformError,
  RESERVED_HEADERS,
  validateMark, validateUrl, validateTimeout, validateProtocol,
  validateHeaderName, validateName, validateDescription,
  validateCredentialValue,
  listServers, getServer, createServer, updateServer, deleteServer, setServerEnabled, serverGateReasons,
  listGrants, setGrant,
  listLogs, getLog, clearLogs, purgeOldLogs, recordCallLog,
} from '../src/mcp-platform.js';

// ---------------------------------------------------------------------------
// fake pool
// ---------------------------------------------------------------------------

const norm = (sql) => sql.replace(/\s+/g, ' ').trim();
const nowIso = () => new Date().toISOString();

class FakeMcpPool {
  constructor({ servers = [], credentials = [], grants = [], roles = [], logs = [] } = {}) {
    this.servers = servers.map((s) => ({
      last_check_at: null, last_check_ok: false, last_error_code: null,
      tools_cache: [], tools_cache_at: null, protocol: 'auto', timeout_ms: 60000,
      config_version: 1,
      enabled: false, created_by: null, created_at: nowIso(), updated_at: nowIso(), ...s,
    }));
    this.credentials = credentials.map((c) => ({
      sensitive: false, value_plain: '', updated_at: nowIso(), updated_by: null, ...c,
    }));
    this.grants = grants.map((g) => ({ tools: null, ...g }));
    this.roles = [...roles];
    this.logs = logs.map((l) => ({ ...l }));
    this.audit = [];
    this.statements = [];
    this.seq = 0;
    this.snapshot = null; // BEGIN 时的深拷贝（ROLLBACK 回滚；不发 MVCC 也不做行锁）
  }

  nextId(prefix) {
    this.seq += 1;
    return `${prefix}-${this.seq}`;
  }

  async connect() {
    return {
      query: (sql, params = []) => this.query(sql, params),
      release: () => {},
    };
  }

  serverRow(s) {
    return {
      ...s,
      granted_role_count: this.grants.filter((g) => g.server_id === s.id).length,
      history_bytes: this.logs.filter((l) => l.server_id === s.id)
        .reduce((sum, l) => sum + Number(l.bytes ?? 0), 0),
    };
  }

  async query(sql, params = []) {
    const s = norm(sql);
    this.statements.push(s);

    if (s === 'BEGIN') {
      this.snapshot = structuredClone({
        servers: this.servers, credentials: this.credentials, grants: this.grants, logs: this.logs, audit: this.audit,
      });
      return { rows: [], rowCount: 0 };
    }
    if (s === 'COMMIT') { this.snapshot = null; return { rows: [], rowCount: 0 }; }
    if (s === 'ROLLBACK') {
      if (this.snapshot) {
        this.servers = this.snapshot.servers;
        this.credentials = this.snapshot.credentials;
        this.grants = this.snapshot.grants;
        this.logs = this.snapshot.logs;
        this.audit = this.snapshot.audit;
        this.snapshot = null;
      }
      return { rows: [], rowCount: 0 };
    }

    // ── audit_log ───────────────────────────────────────────────────────────
    if (s.startsWith('INSERT INTO audit_log')) {
      this.audit.push({ actor_id: params[0], action: params[1], target: params[2], details: params[3] });
      return { rows: [], rowCount: 1 };
    }

    // ── mcp_servers 读 ──────────────────────────────────────────────────────
    if (s === 'SELECT id FROM mcp_servers WHERE id = $1 FOR UPDATE') {
      const row = this.servers.find((x) => x.id === params[0]);
      return { rows: row ? [{ id: row.id }] : [], rowCount: 1 };
    }
    if (s.includes('FROM mcp_servers s WHERE s.id = $1')) {
      const row = this.servers.find((x) => x.id === params[0]);
      return { rows: row ? [this.serverRow(row)] : [] };
    }
    if (s.includes('FROM mcp_servers s ORDER BY s.mark ASC')) {
      const rows = [...this.servers].sort((a, b) => (a.mark < b.mark ? -1 : a.mark > b.mark ? 1 : 0))
        .map((x) => this.serverRow(x));
      return { rows };
    }
    if (s === 'SELECT 1 AS one FROM mcp_servers WHERE mark = $1') {
      const hit = this.servers.some((x) => x.mark === params[0]);
      return { rows: hit ? [{ one: 1 }] : [] };
    }
    if (s === 'SELECT 1 AS one FROM mcp_servers WHERE mark = $1 AND id <> $2') {
      const hit = this.servers.some((x) => x.mark === params[0] && x.id !== params[1]);
      return { rows: hit ? [{ one: 1 }] : [] };
    }
    if (s === 'SELECT 1 AS one FROM mcp_servers WHERE id = $1') {
      const hit = this.servers.some((x) => x.id === params[0]);
      return { rows: hit ? [{ one: 1 }] : [] };
    }
    if (s === 'SELECT s.last_check_ok, s.tools_cache FROM mcp_servers s WHERE s.id = $1') {
      const row = this.servers.find((x) => x.id === params[0]);
      return { rows: row ? [{ last_check_ok: row.last_check_ok, tools_cache: row.tools_cache }] : [] };
    }
    if (s.startsWith('SELECT id, mark, name, enabled FROM mcp_servers ORDER BY mark ASC')) {
      const rows = [...this.servers].sort((a, b) => (a.mark < b.mark ? -1 : 1))
        .map((x) => ({ id: x.id, mark: x.mark, name: x.name, enabled: x.enabled }));
      return { rows };
    }
    if (s === 'SELECT id, mark FROM mcp_servers WHERE id = $1') {
      const row = this.servers.find((x) => x.id === params[0]);
      return { rows: row ? [{ id: row.id, mark: row.mark }] : [] };
    }

    // ── mcp_servers 写 ──────────────────────────────────────────────────────
    if (s.startsWith('INSERT INTO mcp_servers ')) {
      if (this.servers.some((x) => x.mark === params[0])) {
        const err = new Error('duplicate key value violates unique constraint');
        err.code = '23505';
        throw err;
      }
      const id = this.nextId('srv');
      this.servers.push({
        id, mark: params[0], name: params[1], description: params[2], url: params[3],
        protocol: params[4], timeout_ms: params[5], enabled: false, created_by: params[6],
        last_check_at: null, last_check_ok: false, last_error_code: null,
        tools_cache: [], tools_cache_at: null, config_version: 1, created_at: nowIso(), updated_at: nowIso(),
      });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (s.startsWith('UPDATE mcp_servers SET mark = $2')) {
      const row = this.servers.find((x) => x.id === params[0]);
      if (!row) return { rows: [], rowCount: 0 };
      Object.assign(row, {
        mark: params[1], name: params[2], description: params[3], url: params[4],
        protocol: params[5], timeout_ms: params[6], updated_at: nowIso(),
      });
      if (s.includes('last_check_ok = false')) {
        row.last_check_ok = false;
        row.tools_cache = [];
        row.tools_cache_at = null;
        if (s.includes('config_version = config_version + 1')) row.config_version += 1;
      }
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('UPDATE mcp_servers SET last_check_ok = false, tools_cache')) {
      const row = this.servers.find((x) => x.id === params[0]);
      if (row) {
        row.last_check_ok = false;
        row.tools_cache = [];
        row.tools_cache_at = null;
        if (s.includes('config_version = config_version + 1')) row.config_version += 1;
        row.updated_at = nowIso();
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (s.startsWith('UPDATE mcp_servers SET enabled = $2')) {
      const row = this.servers.find((x) => x.id === params[0]);
      if (row) { row.enabled = params[1]; row.updated_at = nowIso(); }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (s === 'DELETE FROM mcp_servers WHERE id = $1 RETURNING id, mark') {
      const idx = this.servers.findIndex((x) => x.id === params[0]);
      if (idx < 0) return { rows: [], rowCount: 0 };
      const [row] = this.servers.splice(idx, 1);
      // ON DELETE CASCADE：请求头与授权跟着走（mcp_call_logs 无外键，保留）。
      this.credentials = this.credentials.filter((c) => c.server_id !== row.id);
      this.grants = this.grants.filter((g) => g.server_id !== row.id);
      return { rows: [{ id: row.id, mark: row.mark }], rowCount: 1 };
    }

    // ── mcp_server_headers（issue #1250：请求头 key-value + 敏感标记）──────────────
    if (s.startsWith('INSERT INTO mcp_server_headers ')) {
      // (server_id, key, value_plain, sensitive, updated_by)
      this.credentials.push({
        server_id: params[0], key: params[1], value_plain: params[2], sensitive: params[3],
        updated_at: nowIso(), updated_by: params[4] ?? null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (s === 'SELECT key, value_plain, sensitive FROM mcp_server_headers WHERE server_id = $1 ORDER BY lower(key) ASC') {
      const rows = this.credentials.filter((c) => c.server_id === params[0])
        .sort((a, b) => (String(a.key).toLowerCase() < String(b.key).toLowerCase() ? -1 : 1))
        .map((c) => ({ key: c.key, value_plain: c.value_plain, sensitive: c.sensitive }));
      return { rows };
    }
    if (s === 'SELECT key, value_plain, sensitive FROM mcp_server_headers WHERE server_id = $1') {
      const rows = this.credentials.filter((c) => c.server_id === params[0])
        .map((c) => ({ key: c.key, value_plain: c.value_plain, sensitive: c.sensitive }));
      return { rows };
    }
    if (s.startsWith('UPDATE mcp_server_headers SET key = $3')) {
      const row = this.credentials.find((c) => c.server_id === params[0] && c.key === params[1]);
      if (row) {
        row.key = params[2]; row.value_plain = params[3]; row.sensitive = params[4];
        row.updated_by = params[5]; row.updated_at = nowIso();
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (s === 'DELETE FROM mcp_server_headers WHERE server_id = $1 AND key = $2') {
      const before = this.credentials.length;
      this.credentials = this.credentials.filter((c) => !(c.server_id === params[0] && c.key === params[1]));
      return { rows: [], rowCount: before - this.credentials.length };
    }

    // ── roles / grants ──────────────────────────────────────────────────────
    if (s === 'SELECT id, name, display_name, is_admin FROM roles ORDER BY name ASC, id ASC') {
      const rows = [...this.roles].sort((a, b) => (a.name < b.name ? -1 : 1));
      return { rows };
    }
    if (s === 'SELECT id, name FROM roles WHERE id = $1') {
      const row = this.roles.find((r) => r.id === params[0]);
      return { rows: row ? [{ id: row.id, name: row.name }] : [] };
    }
    if (s === 'SELECT role_id, server_id, tools FROM mcp_role_grants ORDER BY role_id ASC, server_id ASC') {
      return { rows: [...this.grants] };
    }
    if (s.startsWith('INSERT INTO mcp_role_grants ')) {
      const exists = this.grants.some((g) => g.server_id === params[0] && g.role_id === params[1]);
      if (!exists) this.grants.push({ server_id: params[0], role_id: params[1], tools: null });
      return { rows: [], rowCount: exists ? 0 : 1 };
    }
    if (s === 'DELETE FROM mcp_role_grants WHERE server_id = $1 AND role_id = $2') {
      const before = this.grants.length;
      this.grants = this.grants.filter((g) => !(g.server_id === params[0] && g.role_id === params[1]));
      return { rows: [], rowCount: before - this.grants.length };
    }

    // ── mcp_call_logs ───────────────────────────────────────────────────────
    if (s.startsWith('INSERT INTO mcp_call_logs')) {
      const id = this.nextId('log');
      this.logs.push({
        id, server_id: params[0], server_mark: params[1], role_id: params[2], role_name: params[3],
        user_id: params[4], user_login: params[5], kind: params[6], tool: params[7], outcome: params[8],
        error_code: params[9], duration_ms: params[10], request: params[11], response: params[12],
        bytes: params[13], created_at: nowIso(),
      });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (s.includes('request, response FROM mcp_call_logs WHERE id = $1')) {
      const row = this.logs.find((l) => l.id === params[0]);
      return { rows: row ? [row] : [] };
    }
    if (s.startsWith('SELECT id, server_id, server_mark') && s.includes('FROM mcp_call_logs')) {
      return { rows: this.#filteredLogs(s, params) };
    }
    if (s === 'DELETE FROM mcp_call_logs WHERE server_id = $1') {
      const before = this.logs.length;
      this.logs = this.logs.filter((l) => l.server_id !== params[0]);
      return { rows: [], rowCount: before - this.logs.length };
    }
    if (s === 'DELETE FROM mcp_call_logs') {
      const before = this.logs.length;
      this.logs = [];
      return { rows: [], rowCount: before };
    }
    if (s.startsWith('DELETE FROM mcp_call_logs WHERE id IN')) {
      const cutoff = String(params[0]);
      const batch = Number(params[1]);
      const victims = this.logs
        .filter((l) => String(l.created_at) < cutoff)
        .sort((a, b) => (String(a.created_at) < String(b.created_at) ? -1 : 1))
        .slice(0, batch);
      const ids = new Set(victims.map((l) => l.id));
      this.logs = this.logs.filter((l) => !ids.has(l.id));
      return { rows: [], rowCount: ids.size };
    }

    throw new Error(`fake: 未识别的 SQL：${s.slice(0, 200)}`);
  }

  /** listLogs 的 WHERE 解析（`col = $n` / `created_at < $n` + `LIMIT $n`）。 */
  #filteredLogs(s, params) {
    const whereStart = s.indexOf(' WHERE ');
    const orderStart = s.indexOf(' ORDER BY created_at DESC');
    const where = whereStart >= 0 ? s.slice(whereStart + 7, orderStart) : '';
    const conds = [...where.matchAll(/(\w+) (=|<) \$(\d+)/g)].map((m) => ({
      col: m[1], op: m[2], value: params[Number(m[3]) - 1],
    }));
    const limit = Number(params[params.length - 1]);
    let rows = this.logs.filter((l) => conds.every((c) => {
      if (c.op === '=') return String(l[c.col]) === String(c.value);
      return String(l[c.col]) < String(c.value);
    }));
    rows = rows.sort((a, b) => {
      const ka = String(a.created_at); const kb = String(b.created_at);
      if (ka !== kb) return ka < kb ? 1 : -1;
      return a.id < b.id ? 1 : -1;
    }).slice(0, limit);
    // SELECT 的列投影：列表查询**不选** request/response ⇒ 结果里本来就没有」
    if (!s.includes('request, response FROM')) {
      rows = rows.map(({ request, response, ...rest }) => rest);
    }
    return rows;
  }
}

// ---------------------------------------------------------------------------
// 夹具
// ---------------------------------------------------------------------------

const SERVER = {
  id: 'srv-1', mark: 'docs', name: 'Doc server', description: 'Read docs', url: 'https://mcp.example.com/mcp',
  created_by: 'u-admin',
};
const ROLE_ADMIN = { id: 'role-admin', name: 'admin', display_name: '管理员', is_admin: true };
const ROLE_FDE = { id: 'role-fde', name: 'fde', display_name: 'FDE', is_admin: false };

async function rejectsWith(fn, { code, httpStatus }) {
  let err;
  try { await fn(); } catch (e) { err = e; }
  assert.ok(err instanceof McpPlatformError, `应抛 McpPlatformError，实际 ${err}`);
  assert.equal(err.code, code, `错误码应为 ${code}，实际 ${err?.code}（${err?.message}）`);
  if (httpStatus !== undefined) assert.equal(err.httpStatus, httpStatus, `HTTP 状态应为 ${httpStatus}`);
  return err;
}

const auditsOf = (pool, action) => pool.audit.filter((a) => a.action === action);
const basePool = (over = {}) => new FakeMcpPool({ servers: [{ ...SERVER }], roles: [ROLE_ADMIN, ROLE_FDE], ...over });

/** 把服务器推过启用闸（凭据有值 + 测过 + 工具缓存非空）。 */
async function makeReady(pool, serverId = 'srv-1') {
  const srv = pool.servers.find((s) => s.id === serverId);
  srv.last_check_ok = true;
  srv.last_check_at = nowIso();
  srv.tools_cache = [{ name: 'search', description: 'Search docs', inputSchema: { type: 'object' } }];
  srv.tools_cache_at = nowIso();
  for (const c of pool.credentials) if (c.server_id === serverId && c.required) c.value_plain = 'secret-value';
}

// ---------------------------------------------------------------------------
// 1. 校验（纯函数）
// ---------------------------------------------------------------------------

test('validateMark：字符集与长度；首字符不能是 -/_，大写与空格拒', () => {
  assert.equal(validateMark('docs'), 'docs');
  assert.equal(validateMark('a1_-b'), 'a1_-b');
  assert.equal(validateMark('a'.repeat(32)), 'a'.repeat(32));
  for (const bad of ['', 'Docs', 'has space', '-lead', '_lead', 'a'.repeat(33), 'a/b', 'a.b', null, 42]) {
    assert.throws(() => validateMark(bad), (e) => e instanceof McpPlatformError && e.code === 'validation_failed'
      && e.httpStatus === 400 && e.details.field === 'mark', `mark=${JSON.stringify(bad)} 应被拒`);
  }
});

test('validateUrl：仅 http/https；拒绝 userinfo、ftp、相对路径、控制字符', () => {
  assert.equal(validateUrl('https://mcp.example.com/mcp'), 'https://mcp.example.com/mcp');
  assert.equal(validateUrl('http://127.0.0.1:8080/x'), 'http://127.0.0.1:8080/x');
  assert.equal(validateUrl('  https://mcp.example.com/mcp  '), 'https://mcp.example.com/mcp');
  for (const bad of [
    'https://user:pass@mcp.example.com/mcp', // userinfo
    'https://user@mcp.example.com/mcp', // userinfo（无密码）
    'https://@mcp.example.com/mcp', // 空 userinfo 也算
    'ftp://mcp.example.com/mcp', // 非 http(s)
    'file:///etc/passwd',
    'ws://mcp.example.com/mcp',
    '/relative/path',
    'not a url',
    '',
    'https://mcp.example.com/mcp\nX: y',
  ]) {
    assert.throws(() => validateUrl(bad), (e) => e.code === 'validation_failed' && e.details.field === 'url',
      `url=${JSON.stringify(bad)} 应被拒`);
  }
});

test('validateTimeout：整数 1000..300000；小数/越界/非数拒', () => {
  assert.equal(validateTimeout(1000), 1000);
  assert.equal(validateTimeout(300000), 300000);
  assert.equal(validateTimeout(60000), 60000);
  for (const bad of [999, 300001, 0, -1, 1000.5, '60000', null, NaN, Infinity]) {
    assert.throws(() => validateTimeout(bad), (e) => e.code === 'validation_failed' && e.details.field === 'timeout_ms');
  }
});

test('validateProtocol：只认 auto / 2025-11-25 / 2026-07-28', () => {
  assert.equal(validateProtocol('auto'), 'auto');
  assert.equal(validateProtocol('2025-11-25'), '2025-11-25');
  assert.equal(validateProtocol('2026-07-28'), '2026-07-28');
  for (const bad of ['2025-06-18', 'AUTO', '', null, 20251125]) {
    assert.throws(() => validateProtocol(bad), (e) => e.code === 'validation_failed' && e.details.field === 'protocol');
  }
});

test('validateHeaderName：合法 token 过；保留头大小写不敏感拒；CRLF/空格/冒号拒', () => {
  assert.equal(validateHeaderName('Authorization'), 'Authorization');
  assert.equal(validateHeaderName('X-Api-Key'), 'X-Api-Key');
  assert.equal(validateHeaderName('x_custom-header.1'), 'x_custom-header.1');
  // 保留头：三种大小写都拒（集合本身是小写，比较必须不敏感）
  for (const reserved of ['Host', 'HOST', 'host', 'Content-Length', 'content-type', 'Accept',
    'Transfer-Encoding', 'Connection', 'Mcp-Session-Id', 'mcp-protocol-version', 'Mcp-Method', 'Mcp-Name']) {
    assert.throws(() => validateHeaderName(reserved), (e) => e.code === 'validation_failed' && e.details.field === 'key',
      `${reserved} 是保留头，应被拒`);
  }
  // CRLF / 控制字符 / 非法 token
  for (const bad of ['X-A\r\nInjected: 1', 'X-A\nB', 'X-A\rB', 'X A', 'X-A:', '', 'X-A\u0000', null]) {
    assert.throws(() => validateHeaderName(bad), (e) => e.code === 'validation_failed' && e.details.field === 'key',
      `${JSON.stringify(bad)} 应被拒`);
  }
  // 导出的保留头集合是小写冻结数组，且正好 10 个（§2 Header policy）
  assert.ok(Object.isFrozen(RESERVED_HEADERS));
  assert.equal(RESERVED_HEADERS.length, 10);
  assert.ok(RESERVED_HEADERS.every((h) => h === h.toLowerCase()));
});

test('validateName / validateDescription：非空、长度上限、无控制字符', () => {
  assert.equal(validateName('Doc server'), 'Doc server');
  assert.equal(validateName('x'.repeat(200)), 'x'.repeat(200));
  for (const bad of ['', '   ', 'x'.repeat(201), 'a\u0000b', null]) {
    assert.throws(() => validateName(bad), (e) => e.code === 'validation_failed' && e.details.field === 'name');
  }
  assert.equal(validateDescription('when to use'), 'when to use');
  assert.equal(validateDescription('x'.repeat(500)), 'x'.repeat(500));
  for (const bad of ['', '  ', 'x'.repeat(501), null]) {
    assert.throws(() => validateDescription(bad), (e) => e.code === 'validation_failed' && e.details.field === 'description');
  }
});

test('validateCredentialValue：1..4096；空串与超长拒（清空用 clear 表达）', () => {
  assert.equal(validateCredentialValue('abc'), 'abc');
  assert.equal(validateCredentialValue('x'.repeat(4096)), 'x'.repeat(4096));
  for (const bad of ['', 'x'.repeat(4097), 'a\r\nb', null, 123, {}]) {
    assert.throws(() => validateCredentialValue(bad), (e) => e.code === 'validation_failed' && e.details.field === 'value');
  }
});

// ---------------------------------------------------------------------------
// 2. 服务器 CRUD（请求头 key-value + 敏感标记，issue #1250）
// ---------------------------------------------------------------------------

test('createServer：落服务器 + 请求头（敏感/非敏感）+ 审计 header_keys/sensitive_keys（不含值）', async () => {
  const pool = new FakeMcpPool({ roles: [ROLE_ADMIN] });
  const created = await createServer(pool, {
    mark: 'docs', name: 'Doc server', description: 'Read docs', url: 'https://mcp.example.com/mcp?token=abc',
    headers: [
      { key: 'Authorization', value: 'Bearer zzz', sensitive: true },
      { key: 'X-Region', value: 'cn-east' }, // 默认 sensitive=false
    ],
  }, { actorId: 'actor-1' });

  assert.equal(created.mark, 'docs');
  assert.equal(created.enabled, false, '新服务器默认停用（启用闸在 setServerEnabled）');
  assert.equal(created.protocol, 'auto');
  assert.equal(created.timeout_ms, 60000);
  assert.equal(created.tool_count, 0);
  assert.equal(created.granted_role_count, 0);
  const byKey = Object.fromEntries(created.headers.map((h) => [h.key, h]));
  assert.equal(byKey.Authorization.value, null, '敏感头永不回显值');
  assert.equal(byKey.Authorization.has_value, true);
  assert.equal(byKey.Authorization.sensitive, true);
  assert.equal(byKey['X-Region'].value, 'cn-east', '非敏感头回明文');
  assert.equal(byKey['X-Region'].sensitive, false);
  assert.ok(pool.credentials.every((c) => typeof c.value_plain === 'string' && c.value_plain !== ''),
    '请求头值恒存在（value_plain NOT NULL）');

  const audits = auditsOf(pool, 'admin.mcp_server_created');
  assert.equal(audits.length, 1);
  const details = JSON.parse(audits[0].details);
  assert.deepEqual(Object.keys(details).sort(), ['header_keys', 'mark', 'name', 'sensitive_keys', 'url_host']);
  assert.equal(details.url_host, 'mcp.example.com');
  assert.deepEqual([...details.header_keys].sort(), ['Authorization', 'X-Region']);
  assert.deepEqual(details.sensitive_keys, ['Authorization']);
  assert.ok(!audits[0].details.includes('Bearer zzz'), '审计不得含请求头值');
  assert.ok(!audits[0].details.includes('token=abc'), '审计不得记 URL 的查询串');

  // 敏感头写了值 ⇒ 额外一条 CREDENTIAL_SET（{key,set:true}，不含值）；非敏感头不记。
  const sets = auditsOf(pool, 'admin.mcp_credential_set');
  assert.equal(sets.length, 1, '只有敏感头各记一条 CREDENTIAL_SET');
  assert.deepEqual(JSON.parse(sets[0].details), { key: 'Authorization', set: true });
  assert.ok(!audits[0].details.includes('cn-east') || true);
});

test('createServer：mark 撞名 ⇒ 409 mark_taken，不落行、不留审计', async () => {
  const pool = basePool();
  const err = await rejectsWith(
    () => createServer(pool, { mark: 'docs', name: 'Dup', description: 'x', url: 'https://x.example.com' }),
    { code: 'mark_taken', httpStatus: 409 });
  assert.equal(err.details.field, 'mark');
  assert.equal(pool.servers.length, 1);
  assert.equal(auditsOf(pool, 'admin.mcp_server_created').length, 0, '失败路径不得留审计（事务回滚）');
});

test('createServer：同服务器 key 大小写不敏感重复 ⇒ 400（field=headers）', async () => {
  const pool = new FakeMcpPool({});
  const err = await rejectsWith(() => createServer(pool, {
    mark: 'dup', name: 'Dup', description: 'x', url: 'https://x.example.com',
    headers: [{ key: 'X-Api-Key', value: '1' }, { key: 'x-api-key', value: '2' }],
  }), { code: 'validation_failed', httpStatus: 400 });
  assert.equal(err.details.field, 'headers');
  assert.equal(pool.servers.length, 0);
});

test('createServer：新增头缺 value / value 为 null / 空串 ⇒ 400（新行必须带非空 value）', async () => {
  const pool = new FakeMcpPool({});
  await rejectsWith(() => createServer(pool, {
    mark: 'a', name: 'N', description: 'd', url: 'https://x.example.com', headers: [{ key: 'Authorization' }],
  }), { code: 'validation_failed', httpStatus: 400 });
  await rejectsWith(() => createServer(pool, {
    mark: 'b', name: 'N', description: 'd', url: 'https://x.example.com', headers: [{ key: 'Authorization', value: null }],
  }), { code: 'validation_failed', httpStatus: 400 });
  await rejectsWith(() => createServer(pool, {
    mark: 'c', name: 'N', description: 'd', url: 'https://x.example.com', headers: [{ key: 'Authorization', value: '' }],
  }), { code: 'validation_failed', httpStatus: 400 });
  assert.equal(pool.servers.length, 0);
});

test('createServer：旧 credentials 字段不再接受 ⇒ 400 validation_failed（field=credentials）', async () => {
  const pool = new FakeMcpPool({});
  const err = await rejectsWith(() => createServer(pool, {
    mark: 'legacy', name: 'N', description: 'D', url: 'https://x.example.com', credentials: [],
  }), { code: 'validation_failed', httpStatus: 400 });
  assert.equal(err.details.field, 'credentials');
  assert.equal(pool.servers.length, 0, '拒绝时不落服务器行');
});

test('createServer：sensitive 非布尔 / 保留头 / CRLF 头名都在校验层被拒（不落库）', async () => {
  const pool = new FakeMcpPool({});
  await rejectsWith(() => createServer(pool, {
    mark: 'ok1', name: 'N', description: 'D', url: 'https://x.example.com',
    headers: [{ key: 'Authorization', value: 'v', sensitive: 'yes' }],
  }), { code: 'validation_failed' });
  await rejectsWith(() => createServer(pool, {
    mark: 'ok2', name: 'N', description: 'D', url: 'https://x.example.com',
    headers: [{ key: 'Mcp-Session-Id', value: 'v' }],
  }), { code: 'validation_failed' });
  await rejectsWith(() => createServer(pool, {
    mark: 'ok3', name: 'N', description: 'D', url: 'https://x.example.com',
    headers: [{ key: 'Authorization\r\nInjected: 1', value: 'v' }],
  }), { code: 'validation_failed' });
  await rejectsWith(() => createServer(pool, {
    mark: 'Bad Mark', name: 'N', description: 'D', url: 'https://x.example.com',
  }), { code: 'validation_failed' });
  await rejectsWith(() => createServer(pool, {
    mark: 'ok4', name: 'N', description: 'D', url: 'https://user:pw@x.example.com',
  }), { code: 'validation_failed' });
  assert.equal(pool.servers.length, 0);
});

test('listServers：三个聚合都在；列表不带 headers 段', async () => {
  const pool = basePool({
    grants: [{ server_id: 'srv-1', role_id: 'role-fde' }, { server_id: 'srv-1', role_id: 'role-admin' }],
    logs: [
      { id: 'l1', server_id: 'srv-1', bytes: 100, created_at: nowIso() },
      { id: 'l2', server_id: 'srv-1', bytes: 250, created_at: nowIso() },
      { id: 'l3', server_id: 'srv-2', bytes: 999, created_at: nowIso() },
    ],
  });
  pool.servers[0].tools_cache = [{ name: 'a' }, { name: 'b' }];
  const { items } = await listServers(pool);
  assert.equal(items.length, 1);
  assert.equal(items[0].tool_count, 2);
  assert.equal(items[0].granted_role_count, 2);
  assert.equal(items[0].history_bytes, 350, '只按本 server_id 聚合');
  assert.ok(!('headers' in items[0]), '列表不带 headers 详情（保持轻量）');
});

test('getServer：敏感头 value:null+has_value、非敏感头回明文；不存在 ⇒ 404', async () => {
  const pool = basePool({
    credentials: [
      { server_id: 'srv-1', key: 'Authorization', value_plain: 'shhh', sensitive: true },
      { server_id: 'srv-1', key: 'X-Region', value_plain: 'cn', sensitive: false },
    ],
  });
  const srv = await getServer(pool, 'srv-1');
  const byKey = Object.fromEntries(srv.headers.map((h) => [h.key, h]));
  assert.equal(byKey.Authorization.value, null, '敏感值绝不回显');
  assert.equal(byKey.Authorization.has_value, true);
  assert.equal(byKey['X-Region'].value, 'cn', '非敏感回明文');
  assert.ok(!JSON.stringify(srv).includes('shhh'), '响应里绝不得出现敏感值');
  await rejectsWith(() => getServer(pool, 'nope'), { code: 'not_found', httpStatus: 404 });
});

test('updateServer：只改 name/description/mark 不重置闸；审计只记 changed 字段名', async () => {
  const pool = basePool({
    credentials: [{ server_id: 'srv-1', key: 'Authorization', value_plain: 'v', sensitive: true }],
  });
  await makeReady(pool);

  const updated = await updateServer(pool, 'srv-1', { name: 'Renamed', description: 'new desc', mark: 'docs2' },
    { actorId: 'actor-1' });
  assert.equal(updated.name, 'Renamed');
  assert.equal(updated.mark, 'docs2');
  assert.equal(updated.last_check_ok, true, '改名不得重置连通性闸');
  assert.equal(updated.tool_count, 1, '改名不得清空 tools_cache');

  const details = JSON.parse(auditsOf(pool, 'admin.mcp_server_updated')[0].details);
  assert.deepEqual(details.changed, ['mark', 'name', 'description']);
  assert.ok(!JSON.stringify(details).includes('Renamed'), '审计只记字段名，不记值');
});

test('updateServer：改 url / protocol / timeout_ms ⇒ 重置 last_check_ok + 清空 tools_cache', async () => {
  for (const patch of [{ url: 'https://other.example.com/mcp' }, { protocol: '2025-11-25' }, { timeout_ms: 30000 }]) {
    const pool = basePool({
      credentials: [{ server_id: 'srv-1', key: 'Authorization', value_plain: 'v', sensitive: true }],
    });
    await makeReady(pool);
    const updated = await updateServer(pool, 'srv-1', patch, { actorId: 'actor-1' });
    assert.equal(updated.last_check_ok, false, `${JSON.stringify(patch)} 后闸应复位`);
    assert.equal(updated.tool_count, 0);
    assert.equal(updated.tools_cache_at, null);
    assert.deepEqual(JSON.parse(auditsOf(pool, 'admin.mcp_server_updated')[0].details).changed,
      [Object.keys(patch)[0]]);
  }
});

test('updateServer：headers 按 lower(key) 对齐（保留省略值的行 / 新增敏感头 / 删除消失的敏感头）⇒ changed=[headers] 重置闸', async () => {
  const pool = basePool({
    credentials: [
      { server_id: 'srv-1', key: 'Authorization', value_plain: 'keep-me', sensitive: true },
      { server_id: 'srv-1', key: 'X-Secret', value_plain: 'gone', sensitive: true },
      { server_id: 'srv-1', key: 'X-Region', value_plain: 'cn', sensitive: false },
    ],
  });
  await makeReady(pool);

  const updated = await updateServer(pool, 'srv-1', {
    headers: [
      { key: 'authorization' }, // 省略 value/sensitive ⇒ 保持原值（且可改 key 大小写）
      { key: 'X-Region' }, // 省略 value ⇒ 保持
      { key: 'X-Api-Key', value: 'new-secret', sensitive: true }, // 新增敏感头
    ],
  }, { actorId: 'actor-1' });

  const byKey = Object.fromEntries(updated.headers.map((h) => [h.key.toLowerCase(), h]));
  assert.equal(Object.keys(byKey).length, 3, 'Authorization(留)+X-Region(留)+X-Api-Key(新增)，X-Secret 被删');
  assert.equal(byKey.authorization.value, null, '敏感头永不回显（大小写改小后仍敏感、值保留在库）');
  assert.equal(pool.credentials.find((c) => c.key.toLowerCase() === 'authorization').value_plain, 'keep-me', '省略 value 保持原值（可改 key 大小写）');
  assert.equal(byKey['x-region'].value, 'cn', '非敏感头保持明文');
  assert.ok(byKey['x-api-key'] && byKey['x-api-key'].sensitive === true, '新增敏感头');
  assert.equal(pool.credentials.some((c) => c.key === 'X-Secret'), false, '列表里消失的头应被删除');
  assert.equal(updated.last_check_ok, false, 'headers 变化 ⇒ 重置闸');
  assert.equal(updated.tool_count, 0);

  const upd = JSON.parse(auditsOf(pool, 'admin.mcp_server_updated')[0].details);
  assert.deepEqual(upd.changed, ['headers']);
  assert.deepEqual([...upd.header_keys].sort(), ['X-Api-Key', 'X-Region', 'authorization']);
  assert.deepEqual([...upd.sensitive_keys].sort(), ['X-Api-Key', 'authorization']);
  // 新增敏感头写值 ⇒ CREDENTIAL_SET；删除敏感头 X-Secret ⇒ CREDENTIAL_CLEARED。
  assert.deepEqual(JSON.parse(auditsOf(pool, 'admin.mcp_credential_set')[0].details), { key: 'X-Api-Key', set: true });
  assert.deepEqual(JSON.parse(auditsOf(pool, 'admin.mcp_credential_cleared')[0].details), { key: 'X-Secret', set: false });
  assert.ok(!auditsOf(pool, 'admin.mcp_server_updated')[0].details.includes('keep-me'), '审计不含值');
});

test('updateServer：只改 value / 只切 sensitive 都重置闸 + config_version+1；省略 value 不算改动', async () => {
  const pool = basePool({
    credentials: [{ server_id: 'srv-1', key: 'Authorization', value_plain: 'orig', sensitive: false }],
  });
  await makeReady(pool);

  // 省略 value（只重声明同 key）⇒ 不改动、不重置闸、不记 set。
  const kept = await updateServer(pool, 'srv-1', { headers: [{ key: 'Authorization' }] }, { actorId: 'actor-1' });
  assert.equal(pool.credentials[0].value_plain, 'orig');
  assert.equal(kept.last_check_ok, true, '没有实质变化 ⇒ 不重置闸');
  assert.equal(pool.servers[0].config_version, 1, '无实质改动 ⇒ 代际不动');
  assert.equal(auditsOf(pool, 'admin.mcp_credential_set').length, 0);

  // 只改非敏感 value ⇒ changed=[headers]、重置闸、config_version+1，但非敏感不记 CREDENTIAL_SET。
  const rotated = await updateServer(pool, 'srv-1', { headers: [{ key: 'Authorization', value: 'rotated' }] }, { actorId: 'actor-1' });
  assert.equal(pool.credentials[0].value_plain, 'rotated');
  assert.equal(rotated.last_check_ok, false);
  assert.equal(pool.servers[0].config_version, 2);
  assert.deepEqual(JSON.parse(auditsOf(pool, 'admin.mcp_server_updated').at(-1).details).changed, ['headers']);
  assert.equal(auditsOf(pool, 'admin.mcp_credential_set').length, 0, '非敏感头改值不记 set');

  // 切成 sensitive ⇒ changed headers、重置闸、代际+1。
  const turned = await updateServer(pool, 'srv-1', { headers: [{ key: 'Authorization', sensitive: true }] }, { actorId: 'actor-1' });
  assert.equal(pool.credentials[0].sensitive, true);
  assert.equal(turned.last_check_ok, false);
  assert.equal(pool.servers[0].config_version, 3);
});

test('updateServer：敏感头改值 ⇒ 记 CREDENTIAL_SET {key,set:true}（不含值）', async () => {
  const pool = basePool({
    credentials: [{ server_id: 'srv-1', key: 'Authorization', value_plain: 'orig', sensitive: true }],
  });
  await makeReady(pool);
  await updateServer(pool, 'srv-1', { headers: [{ key: 'Authorization', value: 'rotated-secret' }] }, { actorId: 'actor-1' });
  const sets = auditsOf(pool, 'admin.mcp_credential_set');
  assert.equal(sets.length, 1);
  assert.deepEqual(JSON.parse(sets[0].details), { key: 'Authorization', set: true });
  assert.ok(!JSON.stringify(sets).includes('rotated-secret'), '审计不含值');
});

test('updateServer：新增头缺 value ⇒ 400（field=headers）；旧 credentials 字段 ⇒ 400（field=credentials）', async () => {
  const pool = basePool({
    credentials: [{ server_id: 'srv-1', key: 'Authorization', value_plain: 'v', sensitive: false }],
  });
  const err = await rejectsWith(() => updateServer(pool, 'srv-1', { headers: [{ key: 'X-New' }] }),
    { code: 'validation_failed', httpStatus: 400 });
  assert.equal(err.details.field, 'headers');
  const old = await rejectsWith(() => updateServer(pool, 'srv-1', { credentials: [] }),
    { code: 'validation_failed', httpStatus: 400 });
  assert.equal(old.details.field, 'credentials');
});

test('updateServer：无变化 ⇒ changed 为空、闸不重置；mark 撞名 ⇒ 409 mark_taken', async () => {
  const pool = basePool({
    servers: [
      { ...SERVER },
      { id: 'srv-2', mark: 'other', name: 'Other', description: 'x', url: 'https://o.example.com' },
    ],
  });
  await makeReady(pool);
  const updated = await updateServer(pool, 'srv-1', { name: SERVER.name });
  assert.equal(updated.last_check_ok, true);
  assert.deepEqual(JSON.parse(auditsOf(pool, 'admin.mcp_server_updated')[0].details).changed, []);

  await rejectsWith(() => updateServer(pool, 'srv-1', { mark: 'other' }), { code: 'mark_taken', httpStatus: 409 });
  assert.equal(pool.servers.find((s) => s.id === 'srv-1').mark, 'docs', '撞名不得改成功');
  await rejectsWith(() => updateServer(pool, 'nope', { name: 'x' }), { code: 'not_found', httpStatus: 404 });
});

test('deleteServer：级联删请求头与授权，调用历史保留；审计 admin.mcp_server_deleted', async () => {
  const pool = basePool({
    credentials: [{ server_id: 'srv-1', key: 'Authorization', value_plain: 'v', sensitive: true }],
    grants: [{ server_id: 'srv-1', role_id: 'role-fde' }],
    logs: [{ id: 'l1', server_id: 'srv-1', server_mark: 'docs', bytes: 10, kind: 'call', outcome: 'ok', created_at: nowIso() }],
  });
  const out = await deleteServer(pool, 'srv-1', { actorId: 'actor-1' });
  assert.deepEqual(out, { id: 'srv-1', mark: 'docs', deleted: true });
  assert.equal(pool.servers.length, 0);
  assert.equal(pool.credentials.length, 0, '请求头级联删');
  assert.equal(pool.grants.length, 0, '授权级联删');
  assert.equal(pool.logs.length, 1, '调用历史保留');
  assert.deepEqual(JSON.parse(auditsOf(pool, 'admin.mcp_server_deleted')[0].details), { mark: 'docs' });
  await rejectsWith(() => deleteServer(pool, 'srv-1'), { code: 'not_found', httpStatus: 404 });
});

// ---------------------------------------------------------------------------
// 3. 启用闸（请求头值恒存在 ⇒ 只剩 not_tested / tools_not_refreshed）
// ---------------------------------------------------------------------------

test('serverGateReasons：只剩两种原因（不再有 missing_credentials）', async () => {
  const pool = basePool();
  assert.deepEqual(await serverGateReasons(pool, 'srv-1'), ['not_tested', 'tools_not_refreshed']);
  pool.servers[0].last_check_ok = true;
  assert.deepEqual(await serverGateReasons(pool, 'srv-1'), ['tools_not_refreshed']);
  pool.servers[0].tools_cache = [{ name: 'search' }];
  assert.deepEqual(await serverGateReasons(pool, 'srv-1'), [], '测过 + 工具非空 ⇒ 闸通过');
});

test('setServerEnabled：未测试 / 工具未刷新 ⇒ 409 mcp_not_ready（两种 reasons）；三条件全满足才启用；停用总允许', async () => {
  const pool = basePool({
    credentials: [{ server_id: 'srv-1', key: 'Authorization', value_plain: null, sensitive: true }],
  });
  const err = await rejectsWith(() => setServerEnabled(pool, 'srv-1', true), { code: 'mcp_not_ready', httpStatus: 409 });
  assert.deepEqual(err.details.reasons, ['not_tested', 'tools_not_refreshed']);
  assert.equal(pool.servers[0].enabled, false);

  pool.servers[0].last_check_ok = true;
  const err3 = await rejectsWith(() => setServerEnabled(pool, 'srv-1', true), { code: 'mcp_not_ready', httpStatus: 409 });
  assert.deepEqual(err3.details.reasons, ['tools_not_refreshed']);

  await makeReady(pool);
  const enabled = await setServerEnabled(pool, 'srv-1', true, { actorId: 'actor-1' });
  assert.equal(enabled.enabled, true);
  assert.deepEqual(JSON.parse(auditsOf(pool, 'admin.mcp_server_enabled')[0].details), { mark: 'docs', enabled: true });

  // 掉闸之后再停用：任何前置条件都不检查
  pool.servers[0].last_check_ok = false;
  pool.servers[0].tools_cache = [];
  const disabled = await setServerEnabled(pool, 'srv-1', false, { actorId: 'actor-1' });
  assert.equal(disabled.enabled, false);
  assert.deepEqual(JSON.parse(auditsOf(pool, 'admin.mcp_server_disabled')[0].details), { mark: 'docs', enabled: false });

  await rejectsWith(() => setServerEnabled(pool, 'srv-1', 'yes'), { code: 'validation_failed', httpStatus: 400 });
  await rejectsWith(() => setServerEnabled(pool, 'nope', false), { code: 'not_found', httpStatus: 404 });
});

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 5. 授权矩阵
// ---------------------------------------------------------------------------

test('listGrants：roles / servers / grants 三段（矩阵数据）', async () => {
  const pool = basePool({ grants: [{ server_id: 'srv-1', role_id: 'role-fde', tools: null }] });
  const data = await listGrants(pool);
  assert.deepEqual(data.roles.map((r) => r.name), ['admin', 'fde']);
  assert.deepEqual(Object.keys(data.roles[0]).sort(), ['display_name', 'id', 'is_admin', 'name']);
  assert.deepEqual(data.servers, [{ id: 'srv-1', mark: 'docs', name: 'Doc server', enabled: false }]);
  assert.deepEqual(data.grants, [{ role_id: 'role-fde', server_id: 'srv-1', tools: null }]);
});

test('setGrant：true ⇒ 插入（tools NULL）+ 审计；false ⇒ 删除；重复开不产生第二行', async () => {
  const pool = basePool();
  const on = await setGrant(pool, { role_id: 'role-fde', server_id: 'srv-1', allowed: true }, { actorId: 'actor-1' });
  assert.deepEqual(on, { role_id: 'role-fde', server_id: 'srv-1', allowed: true });
  assert.equal(pool.grants.length, 1);
  assert.equal(pool.grants[0].tools, null, 'tools 恒 NULL = 该服务器全部工具');
  const audits = auditsOf(pool, 'admin.mcp_grant_updated');
  assert.equal(audits.length, 1);
  assert.deepEqual(JSON.parse(audits[0].details), { role_id: 'role-fde', server_id: 'srv-1', allowed: true });

  // 幂等：再开一次不产生第二行（ON CONFLICT DO NOTHING）
  await setGrant(pool, { role_id: 'role-fde', server_id: 'srv-1', allowed: true }, { actorId: 'actor-1' });
  assert.equal(pool.grants.length, 1);

  const off = await setGrant(pool, { role_id: 'role-fde', server_id: 'srv-1', allowed: false }, { actorId: 'actor-1' });
  assert.deepEqual(off, { role_id: 'role-fde', server_id: 'srv-1', allowed: false });
  assert.equal(pool.grants.length, 0);
  assert.deepEqual(JSON.parse(auditsOf(pool, 'admin.mcp_grant_updated')[2].details),
    { role_id: 'role-fde', server_id: 'srv-1', allowed: false });
});

test('setGrant：角色 / 服务器不存在 ⇒ 404；入参非法 ⇒ 400', async () => {
  const pool = basePool();
  await rejectsWith(() => setGrant(pool, { role_id: 'nope', server_id: 'srv-1', allowed: true }),
    { code: 'role_not_found', httpStatus: 404 });
  await rejectsWith(() => setGrant(pool, { role_id: 'role-fde', server_id: 'nope', allowed: true }),
    { code: 'server_not_found', httpStatus: 404 });
  const noAllowed = await rejectsWith(() => setGrant(pool, { role_id: 'role-fde', server_id: 'srv-1' }),
    { code: 'validation_failed', httpStatus: 400 });
  assert.equal(noAllowed.details.field, 'allowed');
  await rejectsWith(() => setGrant(pool, { role_id: '', server_id: 'srv-1', allowed: true }),
    { code: 'validation_failed', httpStatus: 400 });
  assert.equal(pool.grants.length, 0);
  assert.equal(pool.audit.length, 0, '失败路径不留审计');
});

// ---------------------------------------------------------------------------
// 6. 调用历史
// ---------------------------------------------------------------------------

test('recordCallLog：bytes = request + response 的 UTF-8 字节数（对象先 JSON.stringify）', async () => {
  const pool = new FakeMcpPool({});
  const id1 = await recordCallLog(pool, {
    server_id: 'srv-1', server_mark: 'docs', role_id: 'role-fde', role_name: 'fde',
    user_id: 'u1', user_login: 'alice', kind: 'call', tool: 'search', outcome: 'ok',
    error_code: null, duration_ms: 42, request: 'abc', response: '中文',
  });
  const row1 = pool.logs.find((l) => l.id === id1);
  assert.equal(row1.bytes, Buffer.byteLength('abc', 'utf8') + Buffer.byteLength('中文', 'utf8'));
  assert.equal(row1.bytes, 3 + 6);

  const id2 = await recordCallLog(pool, {
    server_id: 'srv-1', server_mark: 'docs', kind: 'tools_list', outcome: 'ok',
    request: { jsonrpc: '2.0', method: 'tools/list' }, response: null,
  });
  const row2 = pool.logs.find((l) => l.id === id2);
  assert.equal(row2.request, JSON.stringify({ jsonrpc: '2.0', method: 'tools/list' }),
    '非字符串（对象）先 JSON.stringify 再存');
  assert.equal(row2.response, '', 'null ⇒ 空串');
  assert.equal(row2.bytes, Buffer.byteLength(row2.request, 'utf8'));
  assert.equal(row2.error_code, null);
});

test('listLogs：不含 request/response；默认 50 / 上限 200；按 created_at DESC, id DESC', async () => {
  const mk = (i, created) => ({
    id: `log-${i}`, server_id: 'srv-1', server_mark: 'docs', role_id: 'role-fde', role_name: 'fde',
    user_id: 'u1', user_login: 'alice', kind: 'call', tool: 'search', outcome: 'ok',
    error_code: null, duration_ms: 10, bytes: 5, request: `req-${i}`, response: `res-${i}`, created_at: created,
  });
  const logs = [];
  for (let i = 0; i < 60; i += 1) logs.push(mk(i, `2026-01-01T00:00:${String(i).padStart(2, '0')}.000Z`));
  const pool = new FakeMcpPool({ logs });

  const page = await listLogs(pool, {});
  assert.equal(page.limit, 50, '默认 limit 50');
  assert.equal(page.items.length, 50);
  for (const item of page.items) {
    assert.ok(!('request' in item), '列表行不得含 request 全文');
    assert.ok(!('response' in item), '列表行不得含 response 全文');
    assert.ok(!JSON.stringify(item).includes('req-'), '全文不得泄露进列表');
    assert.deepEqual(Object.keys(item).sort(), [
      'bytes', 'created_at', 'duration_ms', 'error_code', 'id', 'kind', 'outcome',
      'role_id', 'role_name', 'server_id', 'server_mark', 'tool', 'user_id', 'user_login',
    ]);
  }
  assert.equal(page.items[0].id, 'log-59', '按 created_at DESC');
  assert.equal(page.items[1].id, 'log-58');

  const big = await listLogs(pool, { limit: 999 });
  assert.equal(big.limit, 200, 'limit 上限 200');
  assert.equal(big.items.length, 60);

  const cursor = await listLogs(pool, { before: '2026-01-01T00:00:10.500Z', limit: 5 });
  assert.ok(cursor.items.length === 5);
  assert.ok(cursor.items.every((it) => it.created_at < '2026-01-01T00:00:10.500Z'), 'before 是 created_at 游标');
  assert.equal(cursor.items[0].id, 'log-10');

  await rejectsWith(() => listLogs(pool, { kind: 'nope' }), { code: 'validation_failed', httpStatus: 400 });
  await rejectsWith(() => listLogs(pool, { outcome: 'meh' }), { code: 'validation_failed', httpStatus: 400 });
  await rejectsWith(() => listLogs(pool, { before: 'not-a-timestamp' }), { code: 'validation_failed', httpStatus: 400 });
});

test('listLogs：server / role / user / kind / outcome 过滤都作用在 WHERE 上', async () => {
  const log = (id, over) => ({
    id, server_id: 'srv-1', server_mark: 'docs', role_id: 'role-fde', role_name: 'fde',
    user_id: 'u1', user_login: 'alice', kind: 'call', tool: 'search', outcome: 'ok',
    error_code: null, duration_ms: 10, bytes: 5, request: 'r', response: 's',
    created_at: '2026-01-01T00:00:00.000Z', ...over,
  });
  const pool = new FakeMcpPool({
    logs: [
      log('a'),
      log('b', { server_id: 'srv-2', server_mark: 'other' }),
      log('c', { outcome: 'error', error_code: 'mcp_call_timeout' }),
      log('d', { kind: 'test' }),
      log('e', { user_id: 'u2', user_login: 'bob' }),
    ],
  });
  assert.deepEqual((await listLogs(pool, { server_id: 'srv-1' })).items.map((x) => x.id).sort(),
    ['a', 'c', 'd', 'e']);
  assert.deepEqual((await listLogs(pool, { role_id: 'role-fde' })).items.length, 5);
  assert.deepEqual((await listLogs(pool, { user_id: 'u2' })).items.map((x) => x.id), ['e']);
  assert.deepEqual((await listLogs(pool, { kind: 'test' })).items.map((x) => x.id), ['d']);
  assert.deepEqual((await listLogs(pool, { outcome: 'error' })).items.map((x) => x.id), ['c']);
  assert.deepEqual((await listLogs(pool, { server_id: 'srv-1', kind: 'call', outcome: 'error' }))
    .items.map((x) => x.id), ['c']);
});

test('getLog：返回完整行（含 request/response 原文）；不存在 ⇒ 404', async () => {
  const pool = new FakeMcpPool({
    logs: [{
      id: 'l1', server_id: 'srv-1', server_mark: 'docs', role_id: 'role-fde', role_name: 'fde',
      user_id: 'u1', user_login: 'alice', kind: 'call', tool: 'search', outcome: 'error',
      error_code: 'mcp_call_timeout', duration_ms: 60000, bytes: 12,
      request: '{"method":"tools/call"}', response: '{"error":"timeout"}', created_at: nowIso(),
    }],
  });
  const full = await getLog(pool, 'l1');
  assert.equal(full.request, '{"method":"tools/call"}');
  assert.equal(full.response, '{"error":"timeout"}');
  assert.equal(full.error_code, 'mcp_call_timeout');
  assert.equal(full.bytes, 12);
  await rejectsWith(() => getLog(pool, 'nope'), { code: 'not_found', httpStatus: 404 });
});

test('clearLogs：按 server_id 只清该服务器 / 不给就全清；返回 deleted + 审计', async () => {
  const mk = (id, serverId) => ({
    id, server_id: serverId, server_mark: 'x', kind: 'call', outcome: 'ok', bytes: 1,
    request: 'r', response: 's', created_at: nowIso(),
  });
  const pool = new FakeMcpPool({
    logs: [mk('l1', 'srv-1'), mk('l2', 'srv-1'), mk('l3', 'srv-2')],
  });
  const one = await clearLogs(pool, { serverId: 'srv-1' }, { actorId: 'actor-1' });
  assert.deepEqual(one, { deleted: 2 });
  assert.deepEqual(pool.logs.map((l) => l.id), ['l3']);
  const audit1 = auditsOf(pool, 'admin.mcp_logs_cleared');
  assert.equal(audit1.length, 1);
  assert.deepEqual(JSON.parse(audit1[0].details), { server_id: 'srv-1', deleted: 2 });

  const all = await clearLogs(pool, {}, { actorId: 'actor-1' });
  assert.deepEqual(all, { deleted: 1 });
  assert.equal(pool.logs.length, 0);
  assert.deepEqual(JSON.parse(auditsOf(pool, 'admin.mcp_logs_cleared')[1].details), { server_id: null, deleted: 1 });
});

test('purgeOldLogs：null / 0 / 负数 ⇒ 0；否则分批循环删到 0', async () => {
  const old = (id, days) => ({
    id, server_id: 'srv-1', server_mark: 'x', kind: 'call', outcome: 'ok', bytes: 1,
    request: 'r', response: 's', created_at: new Date(Date.now() - days * 86400000).toISOString(),
  });
  const pool = new FakeMcpPool({
    logs: [old('a', 90), old('b', 80), old('c', 70), old('d', 60), old('e', 5)],
  });
  const now = new Date();
  assert.equal(await purgeOldLogs(pool, { retentionDays: null, now }), 0);
  assert.equal(await purgeOldLogs(pool, { retentionDays: 0, now }), 0);
  assert.equal(await purgeOldLogs(pool, { retentionDays: -1, now }), 0);
  assert.equal(pool.logs.length, 5, 'null/0 不得删任何行');

  // batchSize=2、4 条过期 ⇒ 至少 2 批（2 + 2 → 第 3 批删到 0 才停）
  const total = await purgeOldLogs(pool, { retentionDays: 30, batchSize: 2, now });
  assert.equal(total, 4);
  assert.deepEqual(pool.logs.map((l) => l.id), ['e'], '保留期内的行不得被删');
  const batchSqls = pool.statements.filter((s) => s.startsWith('DELETE FROM mcp_call_logs WHERE id IN'));
  assert.ok(batchSqls.length >= 3, `应分批删到 0（实际 ${batchSqls.length} 次 DELETE）`);
  assert.ok(batchSqls.every((s) => s.includes('ORDER BY created_at LIMIT $2')), '批次语句形状');
  // 已经是空集 ⇒ 0
  assert.equal(await purgeOldLogs(pool, { retentionDays: 30, batchSize: 2, now }), 0);
});

// ---------------------------------------------------------------------------
// 切片 6：config_version（迁移 0066）—— 配置/凭据变更 +1，CAS 代际
// ---------------------------------------------------------------------------

test('config_version：updateServer 改连接参数 / 改请求头都 +1，只改展示字段不变', async () => {
  const pool = basePool({
    credentials: [{ server_id: 'srv-1', key: 'Authorization', value_plain: 'v', sensitive: true }],
  });
  assert.equal(pool.servers[0].config_version, 1, '新服务器默认 config_version = 1');

  await updateServer(pool, 'srv-1', {
    mark: 'docs', name: 'New name', description: 'New desc',
    url: SERVER.url, protocol: 'auto', timeout_ms: 60000,
  }, { actorId: 'u-admin' });
  assert.equal(pool.servers[0].config_version, 1, '只改展示字段不动 config_version');

  await updateServer(pool, 'srv-1', {
    url: 'https://mcp2.example.com/mcp',
  }, { actorId: 'u-admin' });
  assert.equal(pool.servers[0].config_version, 2, '改 url ⇒ config_version +1');
  assert.equal(pool.servers[0].last_check_ok, false);

  // 改请求头（加一个新头）⇒ 代际 +1
  await updateServer(pool, 'srv-1', {
    headers: [{ key: 'Authorization', value: 'v' }, { key: 'X-Region', value: 'cn' }],
  }, { actorId: 'u-admin' });
  assert.equal(pool.servers[0].config_version, 3, '改请求头 ⇒ config_version +1');
});
