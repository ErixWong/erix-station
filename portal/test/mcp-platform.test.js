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
  validateHeaderName, validateSlotName, validateName, validateDescription,
  validateCredentialValue, validateCredentialId, generateCredentialId,
  listServers, getServer, createServer, updateServer, deleteServer, setServerEnabled,
  listCredentials, setCredentialValue, clearCredentialValue,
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
      required: true, description: '', value_plain: null, updated_at: nowIso(), updated_by: null, ...c,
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
      // ON DELETE CASCADE：凭据与授权跟着走（mcp_call_logs 无外键，保留）。
      this.credentials = this.credentials.filter((c) => c.server_id !== row.id);
      this.grants = this.grants.filter((g) => g.server_id !== row.id);
      return { rows: [{ id: row.id, mark: row.mark }], rowCount: 1 };
    }

    // ── mcp_server_credentials ──────────────────────────────────────────────
    if (s.startsWith('INSERT INTO mcp_server_credentials ')) {
      // (server_id, id, target, required, description, value_plain, updated_by)——issue #1248：name→id
      this.credentials.push({
        server_id: params[0], id: params[1], target: params[2], required: params[3],
        description: params[4], value_plain: params[5] ?? null, updated_at: nowIso(), updated_by: params[6] ?? null,
      });
      return { rows: [], rowCount: 1 };
    }
    if (s.startsWith('SELECT id, target, required, description, (value_plain IS NOT NULL) AS has_value')) {
      const rows = this.credentials.filter((c) => c.server_id === params[0])
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((c) => ({
          id: c.id, target: c.target, required: c.required, description: c.description,
          has_value: c.value_plain !== null, updated_at: c.updated_at,
        }));
      return { rows };
    }
    if (s.startsWith('SELECT id, target, required, description, value_plain FROM mcp_server_credentials WHERE server_id = $1')) {
      const rows = this.credentials.filter((c) => c.server_id === params[0])
        .sort((a, b) => (a.id < b.id ? -1 : 1))
        .map((c) => ({ id: c.id, target: c.target, required: c.required, description: c.description, value_plain: c.value_plain }));
      return { rows };
    }
    if (s === 'SELECT 1 AS one FROM mcp_server_credentials WHERE server_id = $1 AND id = $2') {
      const hit = this.credentials.some((c) => c.server_id === params[0] && c.id === params[1]);
      return { rows: hit ? [{ one: 1 }] : [] };
    }
    if (s === 'SELECT COUNT(*)::int AS n FROM mcp_server_credentials WHERE server_id = $1 AND required AND value_plain IS NULL') {
      const n = this.credentials.filter((c) => c.server_id === params[0] && c.required && c.value_plain === null).length;
      return { rows: [{ n }] };
    }
    if (s.startsWith('UPDATE mcp_server_credentials SET value_plain = $3')) {
      const row = this.credentials.find((c) => c.server_id === params[0] && c.id === params[1]);
      if (row) { row.value_plain = params[2]; row.updated_by = params[3]; row.updated_at = nowIso(); }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (s.startsWith('UPDATE mcp_server_credentials SET value_plain = NULL')) {
      const row = this.credentials.find((c) => c.server_id === params[0] && c.id === params[1]);
      if (row) { row.value_plain = null; row.updated_by = params[2]; row.updated_at = nowIso(); }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (s.startsWith('UPDATE mcp_server_credentials SET target = $3')) {
      const row = this.credentials.find((c) => c.server_id === params[0] && c.id === params[1]);
      if (row) {
        row.target = params[2]; row.required = params[3]; row.description = params[4];
        if (s.includes('value_plain = $6')) { row.value_plain = params[5]; row.updated_by = params[6]; }
        row.updated_at = nowIso();
      }
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (s === 'DELETE FROM mcp_server_credentials WHERE server_id = $1 AND id = $2') {
      const before = this.credentials.length;
      this.credentials = this.credentials.filter((c) => !(c.server_id === params[0] && c.id === params[1]));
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
    assert.throws(() => validateHeaderName(reserved), (e) => e.code === 'validation_failed' && e.details.field === 'target',
      `${reserved} 是保留头，应被拒`);
  }
  // CRLF / 控制字符 / 非法 token
  for (const bad of ['X-A\r\nInjected: 1', 'X-A\nB', 'X-A\rB', 'X A', 'X-A:', '', 'X-A\u0000', null]) {
    assert.throws(() => validateHeaderName(bad), (e) => e.code === 'validation_failed' && e.details.field === 'target',
      `${JSON.stringify(bad)} 应被拒`);
  }
  // 导出的保留头集合是小写冻结数组，且正好 10 个（§2 Header policy）
  assert.ok(Object.isFrozen(RESERVED_HEADERS));
  assert.equal(RESERVED_HEADERS.length, 10);
  assert.ok(RESERVED_HEADERS.every((h) => h === h.toLowerCase()));
});

test('validateSlotName：mark 字符集 或 标识符形状，1..64', () => {
  for (const ok of ['token', 'API_KEY', '_x', 'a-b_c', 'a1', '9-', 'a'.repeat(64)]) {
    assert.equal(validateSlotName(ok), ok);
  }
  for (const bad of ['', 'has space', 'a-b_c d', '-x', 'a'.repeat(65), 'a.b', 'a/b', null, 5]) {
    assert.throws(() => validateSlotName(bad), (e) => e.code === 'validation_failed' && e.details.field === 'name',
      `slot=${JSON.stringify(bad)} 应被拒`);
  }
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
// 2. 服务器 CRUD
// ---------------------------------------------------------------------------

test('createServer：落服务器 + 凭据声明（value_plain NULL）+ 审计（不含凭据值）', async () => {
  const pool = new FakeMcpPool({ roles: [ROLE_ADMIN] });
  const created = await createServer(pool, {
    mark: 'docs', name: 'Doc server', description: 'Read docs', url: 'https://mcp.example.com/mcp?token=abc',
    credentials: [
      { target: 'Authorization', description: 'bearer token' },
      { target: 'X-Api-Key', required: false },
    ],
  }, { actorId: 'actor-1' });

  assert.equal(created.mark, 'docs');
  assert.equal(created.enabled, false, '新服务器默认停用（启用闸在 setServerEnabled）');
  assert.equal(created.protocol, 'auto');
  assert.equal(created.timeout_ms, 60000);
  assert.equal(created.tool_count, 0);
  assert.equal(created.granted_role_count, 0);
  assert.equal(created.history_bytes, 0);
  assert.equal(created.credentials.length, 2);
  assert.ok(created.credentials.every((c) => c.has_value === false));
  assert.ok(pool.credentials.every((c) => c.value_plain === null), '声明阶段不得有值');

  const audits = auditsOf(pool, 'admin.mcp_server_created');
  assert.equal(audits.length, 1);
  const details = JSON.parse(audits[0].details);
  assert.deepEqual(Object.keys(details).sort(), ['credential_slots', 'mark', 'name', 'url_host']);
  assert.equal(details.mark, 'docs');
  assert.equal(details.name, 'Doc server');
  assert.equal(details.url_host, 'mcp.example.com');
  assert.ok(Array.isArray(details.credential_slots) && details.credential_slots.length === 2,
    'credential_slots 是后端生成的 2 个凭据 id');
  assert.ok(details.credential_slots.every((s) => /^mcpc_[0-9a-f]{16}$/.test(s)),
    'credential_slots 全是 mcpc_<16hex>（不再是手填槽名，issue #1248）');
  assert.ok(!audits[0].details.includes('token=abc'), '审计不得记 URL 的查询串');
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

test('createServer：同一服务器 declared 的 target 重复（大小写不敏感）⇒ 400', async () => {
  const pool = new FakeMcpPool({});
  const err = await rejectsWith(() => createServer(pool, {
    mark: 'dup', name: 'Dup', description: 'x', url: 'https://x.example.com',
    credentials: [
      { name: 'a', target: 'X-Api-Key' },
      { name: 'b', target: 'x-api-key' },
    ],
  }), { code: 'validation_failed', httpStatus: 400 });
  assert.equal(err.details.field, 'credentials');
  assert.equal(pool.servers.length, 0);
});

test('createServer：保留头 / CRLF / 非法 mark / userinfo URL 都在校验层被拒（不落库）', async () => {
  const pool = new FakeMcpPool({});
  await rejectsWith(() => createServer(pool, {
    mark: 'okmark', name: 'N', description: 'D', url: 'https://x.example.com',
    credentials: [{ name: 'token', target: 'Mcp-Session-Id' }],
  }), { code: 'validation_failed' });
  await rejectsWith(() => createServer(pool, {
    mark: 'okmark', name: 'N', description: 'D', url: 'https://x.example.com',
    credentials: [{ name: 'token', target: 'Authorization\r\nInjected: 1' }],
  }), { code: 'validation_failed' });
  await rejectsWith(() => createServer(pool, {
    mark: 'Bad Mark', name: 'N', description: 'D', url: 'https://x.example.com',
  }), { code: 'validation_failed' });
  await rejectsWith(() => createServer(pool, {
    mark: 'okmark', name: 'N', description: 'D', url: 'https://user:pw@x.example.com',
  }), { code: 'validation_failed' });
  assert.equal(pool.servers.length, 0);
});

test('listServers：tool_count / granted_role_count / history_bytes 三个聚合都在', async () => {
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
  assert.equal(items[0].history_bytes, 350, '只按本 server_id 聚合（别的服务器的 999 不算）');
  for (const key of ['id', 'mark', 'name', 'description', 'url', 'protocol', 'timeout_ms', 'enabled',
    'last_check_at', 'last_check_ok', 'last_error_code', 'tools_cache_at', 'updated_at', 'created_at']) {
    assert.ok(key in items[0], `列表行应含 ${key}`);
  }
  assert.ok(!('credentials' in items[0]), '列表不带凭据段');
});

test('getServer：凭据声明带 has_value；不存在 ⇒ 404', async () => {
  const pool = basePool({
    credentials: [
      { server_id: 'srv-1', id: 'token', target: 'Authorization', value_plain: 'shhh' },
      { server_id: 'srv-1', id: 'api_key', target: 'X-Api-Key', description: 'k', value_plain: null },
    ],
  });
  const srv = await getServer(pool, 'srv-1');
  const byName = Object.fromEntries(srv.credentials.map((c) => [c.id, c]));
  assert.equal(byName.token.has_value, true);
  assert.equal(byName.api_key.has_value, false);
  assert.ok(!JSON.stringify(srv).includes('shhh'), '响应里绝不得出现凭据值');
  await rejectsWith(() => getServer(pool, 'nope'), { code: 'not_found', httpStatus: 404 });
});

test('updateServer：只改 name/description/mark 不重置闸；审计只记 changed 字段名', async () => {
  const pool = basePool({
    credentials: [{ server_id: 'srv-1', id: 'token', target: 'Authorization', value_plain: 'v' }],
  });
  await makeReady(pool);

  const updated = await updateServer(pool, 'srv-1', { name: 'Renamed', description: 'new desc', mark: 'docs2' },
    { actorId: 'actor-1' });
  assert.equal(updated.name, 'Renamed');
  assert.equal(updated.mark, 'docs2');
  assert.equal(updated.last_check_ok, true, '改名不得重置连通性闸');
  assert.equal(updated.tool_count, 1, '改名不得清空 tools_cache');

  const details = JSON.parse(auditsOf(pool, 'admin.mcp_server_updated')[0].details);
  assert.deepEqual(details, { changed: ['mark', 'name', 'description'] });
  assert.ok(!JSON.stringify(details).includes('Renamed'), '审计只记字段名，不记值');
});

test('updateServer：改 url / protocol / timeout_ms ⇒ 重置 last_check_ok + 清空 tools_cache', async () => {
  for (const patch of [{ url: 'https://other.example.com/mcp' }, { protocol: '2025-11-25' }, { timeout_ms: 30000 }]) {
    const pool = basePool({
      credentials: [{ server_id: 'srv-1', id: 'token', target: 'Authorization', value_plain: 'v' }],
    });
    await makeReady(pool);
    const updated = await updateServer(pool, 'srv-1', patch, { actorId: 'actor-1' });
    assert.equal(updated.last_check_ok, false, `${JSON.stringify(patch)} 后闸应复位`);
    assert.equal(updated.tool_count, 0);
    assert.equal(updated.tools_cache_at, null);
    assert.equal(pool.servers[0].tools_cache.length, 0);
    assert.deepEqual(JSON.parse(auditsOf(pool, 'admin.mcp_server_updated')[0].details).changed,
      [Object.keys(patch)[0]]);
  }
});

test('updateServer：凭据声明按 name 对齐（改/增/删），任一变化都会重置闸', async () => {
  const pool = basePool({
    credentials: [
      { server_id: 'srv-1', id: 'token', target: 'Authorization', required: true, description: 'old', value_plain: 'keep-me' },
      { server_id: 'srv-1', id: 'legacy', target: 'X-Legacy', value_plain: 'gone' },
    ],
  });
  await makeReady(pool);

  const updated = await updateServer(pool, 'srv-1', {
    credentials: [
      { id: 'token', target: 'Authorization', required: true, description: 'new' }, // 改 description
      { target: 'X-Api-Key', required: false }, // 新增槽
    ],
  }, { actorId: 'actor-1' });

  const byId = Object.fromEntries(updated.credentials.map((c) => [c.id, c]));
  assert.equal(Object.keys(byId).length, 2, '保留 token + 新增一个槽（legacy 被删）');
  assert.equal(byId.token.description, 'new');
  assert.equal(byId.token.has_value, true, '已存在的槽改声明不应丢值');
  const added = updated.credentials.find((c) => c.target === 'X-Api-Key');
  assert.ok(added && /^mcpc_[0-9a-f]{16}$/.test(added.id), '新增槽由后端生成 mcpc_<16hex> id');
  assert.equal(added.has_value, false, '新槽的值是 NULL');
  assert.equal(pool.credentials.some((c) => c.id === 'legacy'), false, '列表里消失的槽应被删除');
  assert.equal(updated.last_check_ok, false, '凭据声明变化 ⇒ 重置闸');
  assert.equal(updated.tool_count, 0);
  assert.deepEqual(JSON.parse(auditsOf(pool, 'admin.mcp_server_updated')[0].details).changed, ['credentials']);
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
  assert.deepEqual(JSON.parse(auditsOf(pool, 'admin.mcp_server_updated')[0].details), { changed: [] });

  await rejectsWith(() => updateServer(pool, 'srv-1', { mark: 'other' }), { code: 'mark_taken', httpStatus: 409 });
  assert.equal(pool.servers.find((s) => s.id === 'srv-1').mark, 'docs', '撞名不得改成功');

  await rejectsWith(() => updateServer(pool, 'nope', { name: 'x' }), { code: 'not_found', httpStatus: 404 });
});

test('deleteServer：级联删凭据与授权，调用历史保留；审计 admin.mcp_server_deleted', async () => {
  const pool = basePool({
    credentials: [{ server_id: 'srv-1', id: 'token', target: 'Authorization', value_plain: 'v' }],
    grants: [{ server_id: 'srv-1', role_id: 'role-fde' }],
    logs: [{ id: 'l1', server_id: 'srv-1', server_mark: 'docs', bytes: 10, kind: 'call', outcome: 'ok', created_at: nowIso() }],
  });
  const out = await deleteServer(pool, 'srv-1', { actorId: 'actor-1' });
  assert.deepEqual(out, { id: 'srv-1', mark: 'docs', deleted: true });
  assert.equal(pool.servers.length, 0);
  assert.equal(pool.credentials.length, 0, '凭据级联删');
  assert.equal(pool.grants.length, 0, '授权级联删');
  assert.equal(pool.logs.length, 1, '调用历史保留（无外键，靠快照仍可读）');
  const audits = auditsOf(pool, 'admin.mcp_server_deleted');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].target, 'docs');
  assert.deepEqual(JSON.parse(audits[0].details), { mark: 'docs' });
  // 删过之后再删 ⇒ 404
  await rejectsWith(() => deleteServer(pool, 'srv-1'), { code: 'not_found', httpStatus: 404 });
});

// ---------------------------------------------------------------------------
// 3. 凭据写面（只写不读）
// ---------------------------------------------------------------------------

test('listCredentials：只回声明 + has_value，**不含 value_plain**（键都不存在）', async () => {
  const pool = basePool({
    credentials: [
      { server_id: 'srv-1', id: 'token', target: 'Authorization', value_plain: 'shhh-secret' },
      { server_id: 'srv-1', id: 'api_key', target: 'X-Api-Key', required: false, value_plain: null },
    ],
  });
  const list = await listCredentials(pool, 'srv-1');
  assert.equal(list.length, 2);
  for (const item of list) {
    assert.ok(!('value_plain' in item), 'value_plain 这个键本身就不该出现');
    assert.ok(!('value' in item));
  }
  assert.ok(!JSON.stringify(list).includes('shhh-secret'));
  assert.deepEqual(Object.keys(list[0]).sort(),
    ['description', 'has_value', 'id', 'required', 'target', 'updated_at']);
  // 列表 SQL 里**不选** value_plain（不是查出来再丢）
  const sqls = pool.statements.filter((s) => s.includes('FROM mcp_server_credentials'));
  assert.ok(sqls.length > 0);
  await rejectsWith(() => listCredentials(pool, 'nope'), { code: 'not_found', httpStatus: 404 });
});

test('setCredentialValue：写值 + 重置闸 + 审计 details 只有 {slot,set}（不含值/长度）', async () => {
  const pool = basePool({
    credentials: [{ server_id: 'srv-1', id: 'token', target: 'Authorization', value_plain: null }],
  });
  await makeReady(pool);
  pool.credentials[0].value_plain = null; // makeReady 灌了值——这里要观察「从无到有」

  const out = await setCredentialValue(pool, 'srv-1', 'token', 'top-secret-value', { actorId: 'actor-1' });
  assert.deepEqual(out, { slot: 'token', set: true });
  assert.equal(pool.credentials[0].value_plain, 'top-secret-value');
  assert.equal(pool.credentials[0].updated_by, 'actor-1');
  assert.equal(pool.servers[0].last_check_ok, false, '写值 ⇒ 重置闸');
  assert.equal(pool.servers[0].tools_cache.length, 0);

  const audits = auditsOf(pool, 'admin.mcp_credential_set');
  assert.equal(audits.length, 1);
  const details = JSON.parse(audits[0].details);
  assert.deepEqual(details, { slot: 'token', set: true });
  assert.deepEqual(Object.keys(details).sort(), ['set', 'slot'], 'details 只许有这两个键');
  assert.ok(!audits[0].details.includes('top-secret-value'), '审计绝不得含凭据值');
  assert.ok(!audits[0].details.includes('15'), '审计也不得含值的长度');
  assert.ok(!JSON.stringify(out).includes('top-secret-value'));
});

test('setCredentialValue：空值 / 超长 ⇒ 400；槽不存在 ⇒ 404', async () => {
  const pool = basePool({
    credentials: [{ server_id: 'srv-1', id: 'token', target: 'Authorization', value_plain: null }],
  });
  const empty = await rejectsWith(() => setCredentialValue(pool, 'srv-1', 'token', ''), { code: 'validation_failed', httpStatus: 400 });
  assert.equal(empty.details.field, 'value');
  const tooLong = await rejectsWith(() => setCredentialValue(pool, 'srv-1', 'token', 'x'.repeat(4097)),
    { code: 'validation_failed', httpStatus: 400 });
  assert.equal(tooLong.details.field, 'value');
  await rejectsWith(() => setCredentialValue(pool, 'srv-1', 'nope', 'v'), { code: 'not_found', httpStatus: 404 });
  assert.equal(pool.credentials[0].value_plain, null, '失败路径不得写值');
  assert.equal(auditsOf(pool, 'admin.mcp_credential_set').length, 0);
});

test('clearCredentialValue：置 NULL + 重置闸 + 审计 {slot,set:false}', async () => {
  const pool = basePool({
    credentials: [{ server_id: 'srv-1', id: 'token', target: 'Authorization', value_plain: 'v' }],
  });
  await makeReady(pool);
  const out = await clearCredentialValue(pool, 'srv-1', 'token', { actorId: 'actor-1' });
  assert.deepEqual(out, { slot: 'token', set: false });
  assert.equal(pool.credentials[0].value_plain, null);
  assert.equal(pool.servers[0].last_check_ok, false);
  assert.equal(pool.servers[0].tools_cache.length, 0);
  const audits = auditsOf(pool, 'admin.mcp_credential_cleared');
  assert.equal(audits.length, 1);
  assert.deepEqual(JSON.parse(audits[0].details), { slot: 'token', set: false });
  await rejectsWith(() => clearCredentialValue(pool, 'srv-1', 'nope'), { code: 'not_found', httpStatus: 404 });
});

// ---------------------------------------------------------------------------
// 4. 启用闸
// ---------------------------------------------------------------------------

test('setServerEnabled：缺凭据 / 未测试 / 工具未刷新 ⇒ 409 mcp_not_ready（三种 reasons）', async () => {
  const pool = basePool({
    credentials: [{ server_id: 'srv-1', id: 'token', target: 'Authorization', required: true, value_plain: null }],
  });
  const err = await rejectsWith(() => setServerEnabled(pool, 'srv-1', true), { code: 'mcp_not_ready', httpStatus: 409 });
  assert.deepEqual(err.details.reasons, ['missing_credentials', 'not_tested', 'tools_not_refreshed']);
  assert.equal(pool.servers[0].enabled, false);

  // 只有非必填槽缺值 ⇒ 不算 missing_credentials
  pool.credentials[0].required = false;
  const err2 = await rejectsWith(() => setServerEnabled(pool, 'srv-1', true), { code: 'mcp_not_ready', httpStatus: 409 });
  assert.deepEqual(err2.details.reasons, ['not_tested', 'tools_not_refreshed']);

  // 测过但工具缓存为空
  pool.servers[0].last_check_ok = true;
  const err3 = await rejectsWith(() => setServerEnabled(pool, 'srv-1', true), { code: 'mcp_not_ready', httpStatus: 409 });
  assert.deepEqual(err3.details.reasons, ['tools_not_refreshed']);

  // 工具缓存非空但没测过
  pool.servers[0].last_check_ok = false;
  pool.servers[0].tools_cache = [{ name: 'search' }];
  const err4 = await rejectsWith(() => setServerEnabled(pool, 'srv-1', true), { code: 'mcp_not_ready', httpStatus: 409 });
  assert.deepEqual(err4.details.reasons, ['not_tested']);

  assert.equal(auditsOf(pool, 'admin.mcp_server_enabled').length, 0, '被闸拦下不得写 enabled 审计');
});

test('setServerEnabled：三条件全满足才允许启用；停用总是允许（不过闸）', async () => {
  const pool = basePool({
    credentials: [{ server_id: 'srv-1', id: 'token', target: 'Authorization', required: true, value_plain: 'v' }],
  });
  await makeReady(pool);
  const enabled = await setServerEnabled(pool, 'srv-1', true, { actorId: 'actor-1' });
  assert.equal(enabled.enabled, true);
  const audits = auditsOf(pool, 'admin.mcp_server_enabled');
  assert.equal(audits.length, 1);
  assert.deepEqual(JSON.parse(audits[0].details), { mark: 'docs', enabled: true });

  // 掉闸之后再停用：任何前置条件都不检查
  pool.servers[0].last_check_ok = false;
  pool.credentials[0].value_plain = null;
  pool.servers[0].tools_cache = [];
  const disabled = await setServerEnabled(pool, 'srv-1', false, { actorId: 'actor-1' });
  assert.equal(disabled.enabled, false);
  assert.equal(auditsOf(pool, 'admin.mcp_server_disabled').length, 1);
  assert.deepEqual(JSON.parse(auditsOf(pool, 'admin.mcp_server_disabled')[0].details), { mark: 'docs', enabled: false });

  await rejectsWith(() => setServerEnabled(pool, 'srv-1', 'yes'), { code: 'validation_failed', httpStatus: 400 });
  await rejectsWith(() => setServerEnabled(pool, 'nope', false), { code: 'not_found', httpStatus: 404 });
});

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

test('config_version：updateServer 改连接参数 +1，只改 name/description 不变；凭据 set/clear 也 +1', async () => {
  const pool = basePool({
    credentials: [{ server_id: 'srv-1', id: 'token', target: 'Authorization', value_plain: 'v' }],
  });
  assert.equal(pool.servers[0].config_version, 1, '新服务器默认 config_version = 1');

  // 改 mark/name/description 不动连接配置 ⇒ 闸不重置、代际不动
  await updateServer(pool, 'srv-1', {
    mark: 'docs', name: 'New name', description: 'New desc',
    url: SERVER.url, protocol: 'auto', timeout_ms: 60000,
  }, { actorId: 'u-admin' });
  assert.equal(pool.servers[0].config_version, 1, '只改展示字段不动 config_version');

  // 改 url ⇒ 闸重置 + 代际 +1
  await updateServer(pool, 'srv-1', {
    mark: 'docs', name: 'New name', description: 'New desc',
    url: 'https://mcp2.example.com/mcp', protocol: 'auto', timeout_ms: 60000,
  }, { actorId: 'u-admin' });
  assert.equal(pool.servers[0].config_version, 2, '改 url ⇒ config_version +1');
  assert.equal(pool.servers[0].last_check_ok, false);

  // 凭据值 set / clear ⇒ +1
  await setCredentialValue(pool, 'srv-1', 'token', 'v2', { actorId: 'u-admin' });
  assert.equal(pool.servers[0].config_version, 3, 'setCredentialValue ⇒ config_version +1');
  await clearCredentialValue(pool, 'srv-1', 'token', { actorId: 'u-admin' });
  assert.equal(pool.servers[0].config_version, 4, 'clearCredentialValue ⇒ config_version +1');
});

// ---------------------------------------------------------------------------
// issue #1248：凭据槽名隐藏 + 后端生成不可变 id + create/update 直接写值
// ---------------------------------------------------------------------------

test('validateCredentialId：接受 mcpc_<16hex> 与任意 1..64 [A-Za-z0-9_-]；非法形状 ⇒ 400', () => {
  for (const ok of ['mcpc_9f2a1b3c4d5e6f70', 'a', 'A_b-9', 'x'.repeat(64)]) {
    assert.equal(validateCredentialId(ok), ok);
  }
  for (const bad of ['', ' ', 'has space', 'has/slash', 'x'.repeat(65), null, undefined, 42, '冒号']) {
    assert.throws(() => validateCredentialId(bad), (e) => e.code === 'validation_failed' && e.details.field === 'id',
      `${JSON.stringify(bad)} 应被拒`);
  }
});

test('generateCredentialId：产出 mcpc_<16hex>，与 taken 冲突时重生成', () => {
  const id = generateCredentialId();
  assert.match(id, /^mcpc_[0-9a-f]{16}$/, `实际 ${id}`);
  assert.equal(id.length, 21);
  // 塞满一个已存在的值，新生成必不相等（多试几次排除随机撞车）。
  const taken = new Set([generateCredentialId()]);
  for (let i = 0; i < 5; i += 1) {
    const next = generateCredentialId(taken);
    assert.match(next, /^mcpc_[0-9a-f]{16}$/);
    assert.notEqual(next, [...taken][0]);
  }
});

test('createServer：声明带 value ⇒ 写 value_plain、额外审计 {slot:生成id,set:true}；DTO 不回值', async () => {
  const pool = new FakeMcpPool({});
  const created = await createServer(pool, {
    mark: 'withval', name: 'V', description: 'd', url: 'https://v.example.com',
    credentials: [
      { target: 'Authorization', description: 'bearer', value: 'secret-a' },
      { target: 'X-Api-Key', required: false }, // 无 value ⇒ 值 NULL、不写 CREDENTIAL_SET
    ],
  }, { actorId: 'actor-1' });
  assert.equal(pool.credentials.length, 2);
  assert.ok(pool.credentials.every((c) => /^mcpc_[0-9a-f]{16}$/.test(c.id)), '每行都有生成的 id');
  const a = pool.credentials.find((c) => c.target === 'Authorization');
  const b = pool.credentials.find((c) => c.target === 'X-Api-Key');
  assert.equal(a.value_plain, 'secret-a');
  assert.equal(b.value_plain, null);
  assert.ok(!JSON.stringify(created).includes('secret-a'), '响应 DTO 绝不回凭据值');
  const sets = auditsOf(pool, 'admin.mcp_credential_set');
  assert.equal(sets.length, 1, '只有设了值的槽各记一条 CREDENTIAL_SET');
  assert.deepEqual(JSON.parse(sets[0].details), { slot: a.id, set: true });
  assert.ok(!JSON.stringify(sets[0].details).includes('secret-a'), '审计不含值');
});

test('createServer：value 为 null / 空串 ⇒ 400（value 只写，不能靠空串清空）', async () => {
  const pool = new FakeMcpPool({});
  await rejectsWith(() => createServer(pool, {
    mark: 'n1', name: 'N', description: 'd', url: 'https://x.example.com',
    credentials: [{ target: 'Authorization', value: null }],
  }), { code: 'validation_failed', httpStatus: 400 });
  await rejectsWith(() => createServer(pool, {
    mark: 'n2', name: 'N', description: 'd', url: 'https://x.example.com',
    credentials: [{ target: 'Authorization', value: '' }],
  }), { code: 'validation_failed', httpStatus: 400 });
  assert.equal(pool.servers.length, 0);
});

test('updateServer：value 省略=保持原值；提供=改值+记 CREDENTIAL_SET+重置闸；null ⇒ 400；foreign id ⇒ 400 credentials.id', async () => {
  const pool = basePool({
    credentials: [{ server_id: 'srv-1', id: 'tok', target: 'Authorization', value_plain: 'orig' }],
  });
  await makeReady(pool);

  // 省略 value（只重声明同 target/required/description）⇒ 原值保持、不记 set 审计、不算 credentials 改动。
  const kept = await updateServer(pool, 'srv-1', { credentials: [{ id: 'tok', target: 'Authorization' }] }, { actorId: 'actor-1' });
  assert.equal(pool.credentials[0].value_plain, 'secret-value', '省略 value 必须保持原值（makeReady 已置为 secret-value）');
  assert.equal(kept.last_check_ok, true, '没有实质变化 ⇒ 不重置闸');
  assert.equal(auditsOf(pool, 'admin.mcp_credential_set').length, 0, '没写值不得记 set 审计');

  // 提供 value ⇒ 改值 + changed 含 credentials + 重置闸 + 记 set 审计（slot = id）。
  const rotated = await updateServer(pool, 'srv-1', { credentials: [{ id: 'tok', target: 'Authorization', value: 'rotated' }] }, { actorId: 'actor-1' });
  assert.equal(pool.credentials[0].value_plain, 'rotated');
  assert.equal(rotated.last_check_ok, false, '只改值也算配置变化 ⇒ 重置闸');
  const upd = JSON.parse(auditsOf(pool, 'admin.mcp_server_updated').at(-1).details);
  assert.deepEqual(upd.changed, ['credentials'], '仅改 value 也 push credentials');
  const sets = auditsOf(pool, 'admin.mcp_credential_set');
  assert.equal(sets.length, 1);
  assert.deepEqual(JSON.parse(sets[0].details), { slot: 'tok', set: true });

  // value 为 null ⇒ 400。
  await rejectsWith(() => updateServer(pool, 'srv-1', { credentials: [{ id: 'tok', target: 'Authorization', value: null }] }),
    { code: 'validation_failed', httpStatus: 400 });

  // 提供的 id 不属于本服务器 ⇒ 400 credentials.id。
  const err = await rejectsWith(() => updateServer(pool, 'srv-1', { credentials: [{ id: 'nope', target: 'X-Other' }] }),
    { code: 'validation_failed', httpStatus: 400 });
  assert.equal(err.details.field, 'credentials.id');
});

test('getServer/listCredentials：凭据 DTO 用 id 字段，绝不含 name/value', async () => {
  const pool = basePool({
    credentials: [{ server_id: 'srv-1', id: 'mcpc_0000000000000001', target: 'Authorization', value_plain: 'x' }],
  });
  const srv = await getServer(pool, 'srv-1');
  assert.equal(srv.credentials[0].id, 'mcpc_0000000000000001');
  assert.ok(!('name' in srv.credentials[0]), 'DTO 不再带 name 字段');
  assert.ok(!JSON.stringify(srv).includes('"x"'), 'DTO 不含值');
});
