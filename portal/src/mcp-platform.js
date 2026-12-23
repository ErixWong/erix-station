// MCP 平台后端核心（issue #1237 设计契约 §2/§3/§4/§6/§7/§9；切片 2a-1 + 2a-2）。
//
// 本模块只做**平台侧配置面**：校验 + 服务器 CRUD + 凭据写面（只写不读）+ 授权矩阵 +
// 调用历史读/清理/保留期 helper + 记录调用日志的 helper，以及（切片 2a-2）三个业务动作：
// `testServer`（连通性测试）/ `refreshTools`（工具刷新）/ `listServersForUser`（用户面清单）/
// `callToolForUser`（带授权判据的上游调用）。SDK 传输、凭据头注入与完整报文捕获在
// `mcp-platform-client.js`（本模块只注入 `clientFactory`，不直接碰 SDK）。
//
// 红线（docs/design/mcp-platform.md §11）：
//   · 凭据值永不外泄：读面只给 `has_value`；审计只记 `{slot, set}`；错误体只带字段名。
//   · 只有 http/https、无 userinfo；凭据头名必须是合法 HTTP token 且不得撞保留头（大小写不敏感）。
//   · 写操作与审计同事务（`writeAuditOrThrow`，审计写失败 ⇒ 整体回滚）。
//   · 配置失效（url/protocol/timeout_ms 或凭据声明/值变化）⇒ 重置 `last_check_ok=false`、
//     `tools_cache='[]'`、`tools_cache_at=NULL`（§3「Config invalidation」）。

import { randomBytes } from 'node:crypto';
import { ACTIONS } from '../shared/audit-actions.js';
import { writeAuditOrThrow } from './admin.js';
import {
  RESERVED_HEADERS as UPSTREAM_RESERVED_HEADERS,
  UPSTREAM_ERRORS,
  UpstreamError,
  CHECK_TIMEOUT_MS,
  createUpstreamClient as defaultCreateUpstreamClient,
  normalizeToolList,
  normalizeToolResult,
  redactSecrets,
} from './mcp-platform-client.js';

// ---------------------------------------------------------------------------
// 错误：一条 `McpPlatformError` 承载 `{code, httpStatus, details, en}`，由 http.js 直接映射
// ---------------------------------------------------------------------------

export class McpPlatformError extends Error {
  constructor(code, message, { httpStatus = 400, details, en } = {}) {
    super(message);
    this.name = 'McpPlatformError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    // 可选英文对（同 AdminError / MarketError / GitHostError 口径）：`super(message)` 仍是中文原文，
    // http.js 的 pickMessage 按请求 locale 读 `err.en`，缺省照旧出中文。
    this.en = en;
  }
}

/** 400 validation_failed + `details.field`（全模块同一形状）。 */
function invalid(field, message, en, extra) {
  return new McpPlatformError('validation_failed', message, {
    httpStatus: 400, details: { field, ...(extra ?? {}) }, en,
  });
}

function notFound(what, en) {
  return new McpPlatformError('not_found', `${what}不存在`, { httpStatus: 404, en });
}

export const MARK_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
/** 槽名：mark 同字符集，**或**编程语言标识符形状（`^[A-Za-z_][A-Za-z0-9_]*$`）；总长 1..64。 */
const SLOT_RE_A = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const SLOT_RE_B = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** 合法 HTTP token（RFC 7230 tchar）——CR/LF/控制字符因此天然进不来。 */
const HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/**
 * 传输层自己管、凭据头**不得占用**的头名（小写、冻结；§2「Header policy」）。
 * 大小写不敏感比较——写 `Host` / `HOST` / `host` 都拒。
 * ⚠ 单一真源在 `mcp-platform-client.js`（运行时注入那一侧要查同一张表），这里只 re-export。
 */
export const RESERVED_HEADERS = UPSTREAM_RESERVED_HEADERS;

export const PROTOCOLS = Object.freeze(['auto', '2025-11-25', '2026-07-28']);

const PROTOCOL_SET = new Set(PROTOCOLS);
const RESERVED_HEADER_SET = new Set(RESERVED_HEADERS);

export const TIMEOUT_MIN_MS = 1000;
export const TIMEOUT_MAX_MS = 300000;
export const DEFAULT_TIMEOUT_MS = 60000;
export const NAME_MAX = 200;
export const DESCRIPTION_MAX = 500;
export const CREDENTIAL_VALUE_MAX = 4096;

// ---------------------------------------------------------------------------
// §1 校验函数（纯函数，全部导出可单测）
// ---------------------------------------------------------------------------

/** `mark`：`^[a-z0-9][a-z0-9_-]{0,31}$`（LLM 面向的名字；段内唯一）。返回原串。 */
export function validateMark(value, { field = 'mark' } = {}) {
  if (typeof value !== 'string' || !MARK_RE.test(value)) {
    throw invalid(field, `${field} 必须匹配 ^[a-z0-9][a-z0-9_-]{0,31}$`, `${field} must match ^[a-z0-9][a-z0-9_-]{0,31}$`);
  }
  return value;
}

/** 名字：非空（trim 后）+ 无控制字符 + ≤200。返回原串（不 trim，保留配置原样）。 */
export function validateName(value, { field = 'name', max = NAME_MAX } = {}) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(field, `${field} 为必填字段`, `${field} is required`);
  }
  if (CONTROL_RE.test(value)) throw invalid(field, `${field} 不得含控制字符`, `${field} must not contain control characters`);
  if (value.length > max) {
    throw invalid(field, `${field} 长度超过上限 ${max}`, `${field} exceeds the limit of ${max} characters`, { max });
  }
  return value;
}

/** 场景描述（进系统提示目录）：非空 + ≤500。 */
export function validateDescription(value, { field = 'description' } = {}) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(field, `${field} 为必填字段`, `${field} is required`);
  }
  if (CONTROL_RE.test(value)) throw invalid(field, `${field} 不得含控制字符`, `${field} must not contain control characters`);
  if (value.length > DESCRIPTION_MAX) {
    throw invalid(field, `${field} 长度超过上限 ${DESCRIPTION_MAX}`, `${field} exceeds the limit of ${DESCRIPTION_MAX} characters`, { max: DESCRIPTION_MAX });
  }
  return value;
}

/** 槽位说明（可空，≤500）。 */
function validateSlotDescription(value, { field = 'description' } = {}) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw invalid(field, `${field} 必须是字符串`, `${field} must be a string`);
  if (CONTROL_RE.test(value)) throw invalid(field, `${field} 不得含控制字符`, `${field} must not contain control characters`);
  if (value.length > DESCRIPTION_MAX) {
    throw invalid(field, `${field} 长度超过上限 ${DESCRIPTION_MAX}`, `${field} exceeds the limit of ${DESCRIPTION_MAX} characters`, { max: DESCRIPTION_MAX });
  }
  return value;
}

/**
 * URL：仅 `http` / `https`；**拒绝 userinfo**（`user:pass@host`）；拒绝空白与控制字符。
 * 返回 trim 后的原串（不重写已配置的 URL，免得把管理员写的路径悄悄改掉）。
 */
export function validateUrl(value, { field = 'url' } = {}) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw invalid(field, `${field} 为必填字段`, `${field} is required`);
  }
  const raw = value.trim();
  if (CONTROL_RE.test(raw) || /\s/.test(raw)) {
    throw invalid(field, `${field} 不得含空白或控制字符`, `${field} must not contain whitespace or control characters`);
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw invalid(field, `${field} 必须是有效的绝对 URL`, `${field} must be a valid absolute URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalid(field, `${field} 仅支持 http / https`, `${field} must use http or https`);
  }
  // userinfo 两种形态都要拦：`new URL` 能解析出来的（username/password 非空）与
  // `scheme://@host` 这种空用户名（parsed 判不出来，但 authority 里确实有 `@`）。
  if (parsed.username !== '' || parsed.password !== '' || /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(raw)) {
    throw invalid(field, `${field} 不得包含 userinfo（user:pass@host）`, `${field} must not contain userinfo`);
  }
  if (!parsed.hostname) throw invalid(field, `${field} 缺少主机名`, `${field} is missing a host name`);
  return raw;
}

/** 总超时（毫秒）：整数 1000..300000。 */
export function validateTimeout(value, { field = 'timeout_ms' } = {}) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw invalid(field, `${field} 必须是整数`, `${field} must be an integer`);
  }
  if (value < TIMEOUT_MIN_MS || value > TIMEOUT_MAX_MS) {
    throw invalid(field, `${field} 必须在 ${TIMEOUT_MIN_MS}..${TIMEOUT_MAX_MS} 之间`, `${field} must be between ${TIMEOUT_MIN_MS} and ${TIMEOUT_MAX_MS}`, {
      min: TIMEOUT_MIN_MS, max: TIMEOUT_MAX_MS,
    });
  }
  return value;
}

/** 协议版本：`'auto' | '2025-11-25' | '2026-07-28'`。 */
export function validateProtocol(value, { field = 'protocol' } = {}) {
  if (typeof value !== 'string' || !PROTOCOL_SET.has(value)) {
    throw invalid(field, `${field} 必须是 ${PROTOCOLS.join(' / ')} 之一`, `${field} must be one of ${PROTOCOLS.join(' / ')}`, {
      allowed: [...PROTOCOLS],
    });
  }
  return value;
}

/** 凭据槽名：mark 字符集 **或** 标识符形状，1..64。 */
export function validateSlotName(value, { field = 'name' } = {}) {
  const ok = typeof value === 'string' && value.length >= 1 && value.length <= 64
    && (SLOT_RE_A.test(value) || SLOT_RE_B.test(value));
  if (!ok) {
    throw invalid(field, `${field} 必须是 1..64 个字符的槽名（^[a-z0-9][a-z0-9_-]{0,31}$ 或标识符形状）`,
      `${field} must be a slot name of 1..64 characters`);
  }
  return value;
}

/**
 * 凭据 ID（issue #1248）：后端生成的**不透明**主键，路径 `:slot` 现在就是它。
 * 形状：1..64、`^[A-Za-z0-9_-]+$`（生成值 `mcpc_<16hex>` 天然满足；管理员手填槽名的时代结束）。
 * 缺省/非法 ⇒ 400（field 由调用方决定，路径侧传 `'slot'` 以保持错误细节字段名稳定）。
 */
export function validateCredentialId(value, { field = 'id' } = {}) {
  const ok = typeof value === 'string' && value.length >= 1 && value.length <= 64 && /^[A-Za-z0-9_-]+$/.test(value);
  if (!ok) {
    throw invalid(field, `${field} 必须是 1..64 个字符的凭据 ID（^[A-Za-z0-9_-]+$）`,
      `${field} must be a credential id of 1..64 characters (^[A-Za-z0-9_-]+$)`);
  }
  return value;
}

/** 生成一个凭据 ID：`mcpc_` + 16 位小写 hex（总长 21）。`taken` 里已有的就重生成（避开同服务器现有 id）。 */
export function generateCredentialId(taken = new Set()) {
  for (let i = 0; i < 32; i += 1) {
    const id = `mcpc_${randomBytes(8).toString('hex')}`;
    if (!taken.has(id)) return id;
  }
  // 32 次仍撞（概率可忽略）：再加随机后缀兜底，保证一定产出新值。
  return `mcpc_${randomBytes(8).toString('hex')}`;
}

/** 注入头的头名：合法 HTTP token；**禁止**保留头（大小写不敏感）。返回原串。 */
export function validateHeaderName(value, { field = 'target' } = {}) {
  if (typeof value !== 'string' || value === '') {
    throw invalid(field, `${field} 为必填字段`, `${field} is required`);
  }
  if (/[\r\n]/.test(value) || CONTROL_RE.test(value)) {
    throw invalid(field, `${field} 不得含 CR/LF 或控制字符`, `${field} must not contain CR/LF or control characters`);
  }
  if (!HEADER_TOKEN_RE.test(value)) {
    throw invalid(field, `${field} 必须是合法的 HTTP token`, `${field} must be a valid HTTP token`);
  }
  if (RESERVED_HEADER_SET.has(value.toLowerCase())) {
    throw invalid(field, `${field}「${value}」是传输层保留头，不得用作凭据注入头`,
      `${field} "${value}" is a transport-reserved header and cannot be used for credential injection`, {
        reserved: [...RESERVED_HEADERS],
      });
  }
  return value;
}

/** 凭据值：非空字符串、1..4096（清空请走 clear，不用空串表达）。 */
export function validateCredentialValue(value, { field = 'value' } = {}) {
  if (typeof value !== 'string') {
    throw invalid(field, `${field} 必须是字符串`, `${field} must be a string`);
  }
  if (value.length === 0) {
    throw invalid(field, `${field} 不得为空（清空请用 DELETE）`, `${field} must not be empty (use DELETE to clear)`);
  }
  if (value.length > CREDENTIAL_VALUE_MAX) {
    throw invalid(field, `${field} 长度超过上限 ${CREDENTIAL_VALUE_MAX}`, `${field} exceeds the limit of ${CREDENTIAL_VALUE_MAX} characters`, { max: CREDENTIAL_VALUE_MAX });
  }
  if (/[\r\n]/.test(value)) {
    throw invalid(field, `${field} 不得含 CR/LF`, `${field} must not contain CR/LF`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// 事务 / 小工具
// ---------------------------------------------------------------------------

async function withTransaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await work(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* 连接已断，回滚失败不改写原始错误 */ }
    throw e;
  } finally {
    client.release();
  }
}

const iso = (value) => {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : value;
};

/** `tools_cache`（jsonb 可能是数组或文本）→ 数组。 */
function toolsOf(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch { return []; }
  }
  return [];
}

const SERVER_COLUMNS = `s.id, s.mark, s.name, s.description, s.url, s.protocol, s.timeout_ms, s.enabled,
       s.last_check_at, s.last_check_ok, s.last_error_code, s.tools_cache, s.tools_cache_at,
       s.created_at, s.updated_at,
       (SELECT COUNT(*)::int FROM mcp_role_grants g WHERE g.server_id = s.id) AS granted_role_count,
       (SELECT COALESCE(SUM(l.bytes), 0)::bigint FROM mcp_call_logs l WHERE l.server_id = s.id) AS history_bytes`;

/** 服务器行 → 管理台 DTO（**不含凭据值**；凭据是单独一段 `credentials` 声明）。 */
function toServerDto(row) {
  return {
    id: row.id,
    mark: row.mark,
    name: row.name,
    description: row.description,
    url: row.url,
    protocol: row.protocol,
    timeout_ms: row.timeout_ms,
    enabled: row.enabled === true,
    last_check_at: iso(row.last_check_at),
    last_check_ok: row.last_check_ok === true,
    last_error_code: row.last_error_code ?? null,
    tools_cache_at: iso(row.tools_cache_at),
    tool_count: toolsOf(row.tools_cache).length,
    granted_role_count: Number(row.granted_role_count ?? 0),
    history_bytes: Number(row.history_bytes ?? 0),
    updated_at: iso(row.updated_at),
    created_at: iso(row.created_at),
  };
}

/**
 * 凭据声明行的公共归一（issue #1248）：`{ id?, target, required?, description?, value? }`。
 * · `id`：已有槽的不可变 ID（update 时带）；新建/新增行无 id（undefined，由后端生成）。
 * · `value` 只写：`undefined` = 保持原值；`null` = 400 拒绝；非空字符串 = 校验后写入（空串被 validateCredentialValue 拒）。
 */
function normalizeCredentialDecl(item, { field = 'credentials' } = {}) {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) {
    throw invalid(field, '凭据声明必须是对象', 'a credential declaration must be an object');
  }
  const id = (item.id === undefined || item.id === null)
    ? undefined
    : validateCredentialId(item.id, { field: `${field}.id` });
  const target = validateHeaderName(item.target, { field: `${field}.target` });
  const required = item.required === undefined ? true : item.required;
  if (typeof required !== 'boolean') {
    throw invalid(`${field}.required`, 'required 必须是布尔值', 'required must be a boolean');
  }
  const description = validateSlotDescription(item.description, { field: `${field}.description` });
  let value;
  if (item.value === null) {
    throw invalid(`${field}.value`, 'value 不能为 null（清空请用 DELETE）', 'value must not be null (use DELETE to clear)');
  }
  if (item.value !== undefined) {
    value = validateCredentialValue(item.value, { field: `${field}.value` });
  }
  return { id, target, required, description, value };
}

/**
 * 校验一整个凭据声明列表：提供的 id 不重、target 大小写不敏感不重。
 * @returns {Array<{id?,target,required,description,value?}>}
 */
function normalizeCredentialDecls(list) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw invalid('credentials', 'credentials 必须是数组', 'credentials must be an array');
  const out = [];
  const ids = new Set();
  const targets = new Map(); // lower(target) → id（或 target）
  for (const item of list) {
    const decl = normalizeCredentialDecl(item);
    if (decl.id !== undefined) {
      if (ids.has(decl.id)) {
        throw invalid('credentials', `凭据 id 重复：${decl.id}`, `duplicate credential id: ${decl.id}`, { id: decl.id });
      }
      ids.add(decl.id);
    }
    const lower = decl.target.toLowerCase();
    if (targets.has(lower)) {
      throw invalid('credentials', `凭据注入头重复：${decl.target}（与另一凭据撞名，大小写不敏感）`,
        `duplicate credential header target: ${decl.target} (case-insensitive clash with another credential)`,
        { target: decl.target });
    }
    targets.set(lower, decl.id ?? decl.target);
    out.push(decl);
  }
  return out;
}

const markTaken = () => new McpPlatformError('mark_taken', 'mark 已被占用', {
  httpStatus: 409, en: 'the mark is already taken', details: { field: 'mark' },
});

/** PG 唯一约束冲突（并发下的最后一道闸）⇒ 409 `mark_taken`；其余错误原样上抛。 */
const mapUniqueConflict = (err) => {
  if (err?.code === '23505') throw markTaken();
};

// ---------------------------------------------------------------------------
// §2 服务器 CRUD
// ---------------------------------------------------------------------------

/** `GET /api/admin/mcp/servers`：列表（+ 工具数 / 授权角色数 / 历史体积）。 */
export async function listServers(pool) {
  const result = await pool.query(
    `SELECT ${SERVER_COLUMNS} FROM mcp_servers s ORDER BY s.mark ASC, s.id ASC`);
  return { items: result.rows.map(toServerDto) };
}

/** 服务器详情：基础字段 + 凭据**声明**（`has_value`，绝不含值）+ 工具数。找不到 ⇒ 404。 */
export async function getServer(pool, id) {
  const row = (await pool.query(`SELECT ${SERVER_COLUMNS} FROM mcp_servers s WHERE s.id = $1`, [id])).rows[0];
  if (!row) throw notFound('MCP 服务器', 'the MCP server does not exist');
  const credentials = await listCredentials(pool, id, { skipServerCheck: true });
  // 切片 4（管理台前端需要工具清单）：详情额外下发缓存里的工具列表（name/description/inputSchema）。
  // 列表接口仍只给 `tool_count`（不把每台的工具清单塞进列表）；这是纯读、不涉及凭据。
  return { ...toServerDto(row), credentials, tools: toolsOf(row.tools_cache) };
}

/** `POST /api/admin/mcp/servers`：建服务器 + 凭据声明（value_plain 一律 NULL）。 */
export async function createServer(pool, input = {}, { actorId = null } = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('body', '请求体必须是对象', 'the request body must be an object');
  }
  const mark = validateMark(input.mark);
  const name = validateName(input.name);
  const description = validateDescription(input.description);
  const url = validateUrl(input.url);
  const protocol = input.protocol === undefined ? 'auto' : validateProtocol(input.protocol);
  const timeoutMs = input.timeout_ms === undefined ? DEFAULT_TIMEOUT_MS : validateTimeout(input.timeout_ms);
  const decls = normalizeCredentialDecls(input.credentials);
  const urlHost = new URL(url).host;

  return withTransaction(pool, async (client) => {
    const dup = await client.query('SELECT 1 AS one FROM mcp_servers WHERE mark = $1', [mark]);
    if (dup.rows.length > 0) throw markTaken();
    let id;
    try {
      const inserted = await client.query(
        `INSERT INTO mcp_servers (mark, name, description, url, protocol, timeout_ms, enabled, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, false, $7) RETURNING id`,
        [mark, name, description, url, protocol, timeoutMs, actorId],
      );
      id = inserted.rows[0].id;
    } catch (err) {
      mapUniqueConflict(err);
      throw err;
    }
    // 新建：每个声明行都后端生成不可变 id；带非空 value 就写 value_plain（只写不读）。
    const createdIds = [];
    const taken = new Set();
    for (const decl of decls) {
      const credId = generateCredentialId(taken);
      taken.add(credId);
      decl.id = credId;
      createdIds.push(credId);
      await client.query(
        `INSERT INTO mcp_server_credentials (server_id, id, target, required, description, value_plain, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, credId, decl.target, decl.required, decl.description, decl.value ?? null, actorId],
      );
    }
    // 审计值面（§7）：只记形状——mark/name/URL 主机名/生成的凭据 id，**凭据值永不入账**。
    await writeAuditOrThrow(client, actorId, ACTIONS.ADMIN_MCP_SERVER_CREATED, mark, {
      mark, name, url_host: urlHost, credential_slots: createdIds,
    });
    // 每个写了值的槽额外记一条 `{slot, set:true}`（slot = 生成 id，绝不含值/长度/哈希）。
    for (const decl of decls) {
      if (decl.value !== undefined) {
        await writeAuditOrThrow(client, actorId, ACTIONS.ADMIN_MCP_CREDENTIAL_SET, decl.id, {
          slot: decl.id, set: true,
        });
      }
    }
    return getServer(client, id);
  });
}

/**
 * `PUT /api/admin/mcp/servers/:id`：改配置与凭据**声明**（凭据值走 `/credentials/:slot`）。
 * 凭据列表按 `name` 对齐：已有槽更新声明、新槽插入、列表里消失的槽删除（连带其值）。
 * 只要 url/protocol/timeout_ms 或任一凭据声明变化 ⇒ 重置连通性/工具缓存闸（§3）。
 */
export async function updateServer(pool, id, input = {}, { actorId = null } = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('body', '请求体必须是对象', 'the request body must be an object');
  }
  return withTransaction(pool, async (client) => {
    // 行锁口径同 `market.js`：先 `SELECT id … FOR UPDATE` 锁住行，再读完整投影（带聚合子查询的行
    // 不直接写 `FOR UPDATE`，避开 PG「FOR UPDATE 与聚合不可同层」的限制）。
    const locked = await client.query('SELECT id FROM mcp_servers WHERE id = $1 FOR UPDATE', [id]);
    if (locked.rows.length === 0) throw notFound('MCP 服务器', 'the MCP server does not exist');
    const current = (await client.query(
      `SELECT ${SERVER_COLUMNS} FROM mcp_servers s WHERE s.id = $1`, [id])).rows[0];
    if (!current) throw notFound('MCP 服务器', 'the MCP server does not exist');

    const mark = input.mark === undefined ? current.mark : validateMark(input.mark);
    const name = input.name === undefined ? current.name : validateName(input.name);
    const description = input.description === undefined ? current.description : validateDescription(input.description);
    const url = input.url === undefined ? current.url : validateUrl(input.url);
    const protocol = input.protocol === undefined ? current.protocol : validateProtocol(input.protocol);
    const timeoutMs = input.timeout_ms === undefined ? current.timeout_ms : validateTimeout(input.timeout_ms);

    const existing = (await client.query(
      `SELECT id, target, required, description, value_plain FROM mcp_server_credentials WHERE server_id = $1 ORDER BY id`,
      [id])).rows;
    const existingById = new Map(existing.map((row) => [row.id, row]));

    let decls = null;
    if (input.credentials !== undefined) {
      decls = normalizeCredentialDecls(input.credentials);
      // 已有槽必须带一个属于本服务器现有凭据的 id；无 id = 新增槽（后端生成 id）。target 唯一性已在 normalize 内拦。
      for (const decl of decls) {
        if (decl.id !== undefined && !existingById.has(decl.id)) {
          throw invalid('credentials.id',
            `凭据 id「${decl.id}」不属于本服务器的现有凭据`,
            `credential id "${decl.id}" does not belong to this server`,
            { field: 'credentials.id', id: decl.id });
        }
      }
    }

    if (mark !== current.mark) {
      const dup = await client.query('SELECT 1 AS one FROM mcp_servers WHERE mark = $1 AND id <> $2', [mark, id]);
      if (dup.rows.length > 0) throw markTaken();
    }

    // 变更面（审计 only 记字段名；`changes()` 的比较口径是 `!==`，这里用它产出 changed 列表）。
    const changed = [];
    for (const [field, before, after] of [
      ['mark', current.mark, mark], ['name', current.name, name],
      ['description', current.description, description], ['url', current.url, url],
      ['protocol', current.protocol, protocol], ['timeout_ms', current.timeout_ms, timeoutMs],
    ]) {
      if (before !== after) changed.push(field);
    }

    // 凭据差异（add / remove / update 声明 / 写值）——声明或值变化同样重置闸。
    const takenIds = new Set(existing.map((r) => r.id));
    const toAdd = [];
    const toUpdate = [];
    const toRemove = [];
    const valueSets = [];   // 本次写了值的凭据 id（额外审计 ADMIN_MCP_CREDENTIAL_SET）
    if (decls !== null) {
      const keep = new Set();
      for (const decl of decls) {
        const prev = decl.id !== undefined ? existingById.get(decl.id) : undefined;
        if (!prev) {
          // 新增槽：后端生成不可变 id（避开现有 id）。
          decl.id = generateCredentialId(takenIds);
          takenIds.add(decl.id);
          toAdd.push(decl);
          if (decl.value !== undefined) valueSets.push(decl.id);
          continue;
        }
        keep.add(decl.id);
        const declChanged = prev.target !== decl.target || prev.required !== decl.required
          || (prev.description ?? '') !== decl.description;
        const valueProvided = decl.value !== undefined;
        if (declChanged || valueProvided) toUpdate.push(decl);
        if (valueProvided) valueSets.push(decl.id);
      }
      for (const row of existing) if (!keep.has(row.id)) toRemove.push(row.id);
      if (toAdd.length || toRemove.length || toUpdate.length) changed.push('credentials');
    }

    const resetGate = changed.includes('url') || changed.includes('protocol')
      || changed.includes('timeout_ms') || changed.includes('credentials');

    try {
      await client.query(
        `UPDATE mcp_servers
            SET mark = $2, name = $3, description = $4, url = $5, protocol = $6, timeout_ms = $7,
                updated_at = now()${resetGate ? ", last_check_ok = false, tools_cache = '[]'::jsonb, tools_cache_at = NULL, config_version = config_version + 1" : ''}
          WHERE id = $1`,
        [id, mark, name, description, url, protocol, timeoutMs]);
    } catch (err) {
      mapUniqueConflict(err);
      throw err;
    }

    for (const credId of toRemove) {
      await client.query('DELETE FROM mcp_server_credentials WHERE server_id = $1 AND id = $2', [id, credId]);
    }
    for (const decl of toUpdate) {
      if (decl.value !== undefined) {
        await client.query(
          `UPDATE mcp_server_credentials
              SET target = $3, required = $4, description = $5, value_plain = $6, updated_at = now(), updated_by = $7
            WHERE server_id = $1 AND id = $2`,
          [id, decl.id, decl.target, decl.required, decl.description, decl.value, actorId]);
      } else {
        await client.query(
          `UPDATE mcp_server_credentials
              SET target = $3, required = $4, description = $5, updated_at = now()
            WHERE server_id = $1 AND id = $2`,
          [id, decl.id, decl.target, decl.required, decl.description]);
      }
    }
    for (const decl of toAdd) {
      await client.query(
        `INSERT INTO mcp_server_credentials (server_id, id, target, required, description, value_plain, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, decl.id, decl.target, decl.required, decl.description, decl.value ?? null, actorId]);
    }
    // §7 值面：每个写了值的槽额外记一条 `{slot, set:true}`（slot = 生成 id）。
    for (const credId of valueSets) {
      await writeAuditOrThrow(client, actorId, ACTIONS.ADMIN_MCP_CREDENTIAL_SET, credId, {
        slot: credId, set: true,
      });
    }

    await writeAuditOrThrow(client, actorId, ACTIONS.ADMIN_MCP_SERVER_UPDATED, mark, { changed });
    return getServer(client, id);
  });
}

/** `DELETE /api/admin/mcp/servers/:id`：删服务器（凭据/授权级联；调用历史保留）。 */
export async function deleteServer(pool, id, { actorId = null } = {}) {
  return withTransaction(pool, async (client) => {
    const result = await client.query('DELETE FROM mcp_servers WHERE id = $1 RETURNING id, mark', [id]);
    const row = result.rows[0];
    if (!row) throw notFound('MCP 服务器', 'the MCP server does not exist');
    // §6.1：历史行无 FK，删服务器不删 `mcp_call_logs`（快照仍可读）。
    await writeAuditOrThrow(client, actorId, ACTIONS.ADMIN_MCP_SERVER_DELETED, row.mark, { mark: row.mark });
    return { id: row.id, mark: row.mark, deleted: true };
  });
}

/** 启用闸的三种不满足原因（§4/§6.1）；顺序固定，便于前端与测试比对。 */
export async function serverGateReasons(db, serverId) {
  const row = (await db.query(
    `SELECT s.last_check_ok, s.tools_cache FROM mcp_servers s WHERE s.id = $1`, [serverId])).rows[0];
  if (!row) throw notFound('MCP 服务器', 'the MCP server does not exist');
  const missing = (await db.query(
    `SELECT COUNT(*)::int AS n FROM mcp_server_credentials
      WHERE server_id = $1 AND required AND value_plain IS NULL`, [serverId])).rows[0];
  const reasons = [];
  if (Number(missing?.n ?? 0) > 0) reasons.push('missing_credentials');
  if (row.last_check_ok !== true) reasons.push('not_tested');
  if (toolsOf(row.tools_cache).length === 0) reasons.push('tools_not_refreshed');
  return reasons;
}

/** `POST /api/admin/mcp/servers/:id/enabled`：启用闸；停用总是允许。 */
export async function setServerEnabled(pool, id, enabled, { actorId = null } = {}) {
  if (typeof enabled !== 'boolean') {
    throw invalid('enabled', 'enabled 必须是布尔值', 'enabled must be a boolean');
  }
  return withTransaction(pool, async (client) => {
    const row = (await client.query(
      `SELECT ${SERVER_COLUMNS} FROM mcp_servers s WHERE s.id = $1`, [id])).rows[0];
    if (!row) throw notFound('MCP 服务器', 'the MCP server does not exist');
    if (enabled) {
      const reasons = await serverGateReasons(client, id);
      if (reasons.length > 0) {
        throw new McpPlatformError('mcp_not_ready', '服务器尚未满足启用条件', {
          httpStatus: 409,
          en: 'the MCP server does not satisfy the enable gate yet',
          details: { reasons },
        });
      }
    }
    await client.query('UPDATE mcp_servers SET enabled = $2, updated_at = now() WHERE id = $1', [id, enabled]);
    await writeAuditOrThrow(client, actorId,
      enabled ? ACTIONS.ADMIN_MCP_SERVER_ENABLED : ACTIONS.ADMIN_MCP_SERVER_DISABLED,
      row.mark, { mark: row.mark, enabled });
    return getServer(client, id);
  });
}

// ---------------------------------------------------------------------------
// §3 凭据写面（只写不读）
// ---------------------------------------------------------------------------

/**
 * `GET /api/admin/mcp/servers/:id/credentials`：只回声明与 `has_value`，**绝不回值**。
 * SQL 里就**不选** `value_plain`（不是选出来再丢掉）——漏一行 map 也泄不出去。
 */
export async function listCredentials(pool, serverId, { skipServerCheck = false } = {}) {
  if (!skipServerCheck) {
    const exists = await pool.query('SELECT 1 AS one FROM mcp_servers WHERE id = $1', [serverId]);
    if (exists.rows.length === 0) throw notFound('MCP 服务器', 'the MCP server does not exist');
  }
  const result = await pool.query(
    `SELECT id, target, required, description, (value_plain IS NOT NULL) AS has_value, updated_at
       FROM mcp_server_credentials WHERE server_id = $1 ORDER BY id`, [serverId]);
  return result.rows.map((row) => ({
    id: row.id,
    target: row.target,
    required: row.required === true,
    description: row.description ?? '',
    has_value: row.has_value === true,
    updated_at: iso(row.updated_at),
  }));
}

async function requireSlot(client, serverId, credId) {
  const row = (await client.query(
    'SELECT 1 AS one FROM mcp_server_credentials WHERE server_id = $1 AND id = $2', [serverId, credId])).rows[0];
  if (!row) throw notFound('凭据', 'the credential does not exist');
}

/**
 * 凭据值/声明变化 ⇒ 重置闸（§3 Config invalidation）+ `config_version + 1`（CAS 代际：
 * 进行中的 test / refresh 拿旧代际去写闸时会 0 行命中，旧结果不会重新满足启用闸）。
 */
async function resetServerGate(client, serverId) {
  await client.query(
    `UPDATE mcp_servers
        SET last_check_ok = false, tools_cache = '[]'::jsonb, tools_cache_at = NULL,
            config_version = config_version + 1, updated_at = now()
      WHERE id = $1`, [serverId]);
}

/** `PUT /api/admin/mcp/servers/:id/credentials/:slot`：写值（只写不读；`:slot` 现为不透明 id）。 */
export async function setCredentialValue(pool, serverId, slot, value, { actorId = null } = {}) {
  const credId = validateCredentialId(slot, { field: 'slot' });
  const secret = validateCredentialValue(value);
  return withTransaction(pool, async (client) => {
    await requireSlot(client, serverId, credId);
    await client.query(
      `UPDATE mcp_server_credentials SET value_plain = $3, updated_at = now(), updated_by = $4
        WHERE server_id = $1 AND id = $2`, [serverId, credId, secret, actorId]);
    await resetServerGate(client, serverId);
    // §7 值面：`{slot, set}` **只有这两个键**——不含值、不含长度、不含哈希。
    await writeAuditOrThrow(client, actorId, ACTIONS.ADMIN_MCP_CREDENTIAL_SET, credId, {
      slot: credId, set: true,
    });
    return { slot: credId, set: true };
  });
}

/** `DELETE /api/admin/mcp/servers/:id/credentials/:slot`：清值（置 NULL）+ 重置闸。 */
export async function clearCredentialValue(pool, serverId, slot, { actorId = null } = {}) {
  const credId = validateCredentialId(slot, { field: 'slot' });
  return withTransaction(pool, async (client) => {
    await requireSlot(client, serverId, credId);
    await client.query(
      `UPDATE mcp_server_credentials SET value_plain = NULL, updated_at = now(), updated_by = $3
        WHERE server_id = $1 AND id = $2`, [serverId, credId, actorId]);
    await resetServerGate(client, serverId);
    await writeAuditOrThrow(client, actorId, ACTIONS.ADMIN_MCP_CREDENTIAL_CLEARED, credId, {
      slot: credId, set: false,
    });
    return { slot: credId, set: false };
  });
}

// ---------------------------------------------------------------------------
// §4 授权矩阵
// ---------------------------------------------------------------------------

/** `GET /api/admin/mcp/grants`：矩阵数据（角色 × 服务器 + 现存授权格）。 */
export async function listGrants(pool) {
  const roles = await pool.query(
    'SELECT id, name, display_name, is_admin FROM roles ORDER BY name ASC, id ASC');
  const servers = await pool.query(
    'SELECT id, mark, name, enabled FROM mcp_servers ORDER BY mark ASC, id ASC');
  const grants = await pool.query(
    'SELECT role_id, server_id, tools FROM mcp_role_grants ORDER BY role_id ASC, server_id ASC');
  return {
    roles: roles.rows.map((r) => ({
      id: r.id, name: r.name, display_name: r.display_name, is_admin: r.is_admin === true,
    })),
    servers: servers.rows.map((s) => ({
      id: s.id, mark: s.mark, name: s.name, enabled: s.enabled === true,
    })),
    grants: grants.rows.map((g) => ({
      role_id: g.role_id, server_id: g.server_id, tools: g.tools ?? null,
    })),
  };
}

/** `PUT /api/admin/mcp/grants`：开/关一格（`tools` 恒 NULL = 该服务器全部工具）。 */
export async function setGrant(pool, { role_id: roleId, server_id: serverId, allowed } = {}, { actorId = null } = {}) {
  if (typeof roleId !== 'string' || roleId.trim() === '') {
    throw invalid('role_id', 'role_id 为必填字段', 'role_id is required');
  }
  if (typeof serverId !== 'string' || serverId.trim() === '') {
    throw invalid('server_id', 'server_id 为必填字段', 'server_id is required');
  }
  if (typeof allowed !== 'boolean') {
    throw invalid('allowed', 'allowed 必须是布尔值', 'allowed must be a boolean');
  }
  return withTransaction(pool, async (client) => {
    const role = (await client.query('SELECT id, name FROM roles WHERE id = $1', [roleId])).rows[0];
    if (!role) {
      throw new McpPlatformError('role_not_found', '角色不存在', {
        httpStatus: 404, en: 'the role does not exist', details: { field: 'role_id' },
      });
    }
    const server = (await client.query('SELECT id, mark FROM mcp_servers WHERE id = $1', [serverId])).rows[0];
    if (!server) {
      throw new McpPlatformError('server_not_found', 'MCP 服务器不存在', {
        httpStatus: 404, en: 'the MCP server does not exist', details: { field: 'server_id' },
      });
    }
    if (allowed) {
      await client.query(
        `INSERT INTO mcp_role_grants (server_id, role_id, tools) VALUES ($1, $2, NULL)
         ON CONFLICT (server_id, role_id) DO NOTHING`, [serverId, roleId]);
    } else {
      await client.query('DELETE FROM mcp_role_grants WHERE server_id = $1 AND role_id = $2', [serverId, roleId]);
    }
    await writeAuditOrThrow(client, actorId, ACTIONS.ADMIN_MCP_GRANT_UPDATED, `${server.mark}:${role.name}`, {
      role_id: roleId, server_id: serverId, allowed,
    });
    return { role_id: roleId, server_id: serverId, allowed };
  });
}

// ---------------------------------------------------------------------------
// §5 调用历史
// ---------------------------------------------------------------------------

const LOG_KINDS = new Set(['call', 'tools_list', 'test']);
const LOG_OUTCOMES = new Set(['ok', 'error']);
const LIST_LOG_COLUMNS = `id, server_id, server_mark, role_id, role_name, user_id, user_login,
       kind, tool, outcome, error_code, duration_ms, bytes, created_at`;
const FULL_LOG_COLUMNS = `${LIST_LOG_COLUMNS}, request, response`;

function toLogDto(row, { full = false } = {}) {
  const dto = {
    id: row.id,
    server_id: row.server_id,
    server_mark: row.server_mark,
    role_id: row.role_id ?? null,
    role_name: row.role_name ?? null,
    user_id: row.user_id ?? null,
    user_login: row.user_login ?? null,
    kind: row.kind,
    tool: row.tool ?? null,
    outcome: row.outcome,
    error_code: row.error_code ?? null,
    duration_ms: row.duration_ms ?? null,
    bytes: Number(row.bytes ?? 0),
    created_at: iso(row.created_at),
  };
  // 列表**不带** request/response 全文（大 payload 只在详情节返回）。
  if (full) { dto.request = row.request ?? null; dto.response = row.response ?? null; }
  return dto;
}

/** `GET /api/admin/mcp/logs`：跨服务器历史列表（默认 50，上限 200）；**不含 request/response 全文**。 */
export async function listLogs(pool, opts = {}) {
  const { server_id: serverId, role_id: roleId, user_id: userId, kind, outcome, before } = opts;
  const rawLimit = opts.limit === undefined || opts.limit === null || opts.limit === '' ? 50 : Number(opts.limit);
  let limit = 50;
  if (Number.isFinite(rawLimit)) limit = Math.min(200, Math.max(1, Math.trunc(rawLimit)));

  const where = [];
  const params = [];
  const add = (sqlFragment, value) => { params.push(value); where.push(sqlFragment.replace('?', `$${params.length}`)); };
  if (serverId !== undefined && serverId !== null && serverId !== '') add('server_id = ?', String(serverId));
  if (roleId !== undefined && roleId !== null && roleId !== '') add('role_id = ?', String(roleId));
  if (userId !== undefined && userId !== null && userId !== '') add('user_id = ?', String(userId));
  if (kind !== undefined && kind !== null && kind !== '') {
    if (!LOG_KINDS.has(kind)) throw invalid('kind', `kind 必须是 ${[...LOG_KINDS].join(' / ')} 之一`, 'invalid kind');
    add('kind = ?', kind);
  }
  if (outcome !== undefined && outcome !== null && outcome !== '') {
    if (!LOG_OUTCOMES.has(outcome)) throw invalid('outcome', 'outcome 必须是 ok / error 之一', 'outcome must be ok or error');
    add('outcome = ?', outcome);
  }
  if (before !== undefined && before !== null && before !== '') {
    const ts = before instanceof Date ? before : new Date(String(before));
    if (Number.isNaN(ts.getTime())) {
      throw invalid('before', 'before 必须是可解析的时间（ISO 或等价的日期时间串）', 'before must be a parseable timestamp');
    }
    add('created_at < ?', ts.toISOString());
  }
  params.push(limit);
  const sql = `SELECT ${LIST_LOG_COLUMNS} FROM mcp_call_logs${where.length ? ` WHERE ${where.join(' AND ')}` : ''}
        ORDER BY created_at DESC, id DESC LIMIT $${params.length}`;
  const result = await pool.query(sql, params);
  return { items: result.rows.map((row) => toLogDto(row)), limit };
}

/** `GET /api/admin/mcp/logs/:id`：完整行（含 request / response 原文）。找不到 ⇒ 404。 */
export async function getLog(pool, id) {
  const row = (await pool.query(
    `SELECT ${FULL_LOG_COLUMNS} FROM mcp_call_logs WHERE id = $1`, [id])).rows[0];
  if (!row) throw notFound('调用历史', 'the call log entry does not exist');
  return toLogDto(row, { full: true });
}

/** `POST /api/admin/mcp/servers/:id/logs/clear` / `POST /api/admin/mcp/logs/clear`。 */
export async function clearLogs(pool, { serverId = null } = {}, { actorId = null } = {}) {
  return withTransaction(pool, async (client) => {
    const result = serverId
      ? await client.query('DELETE FROM mcp_call_logs WHERE server_id = $1', [serverId])
      : await client.query('DELETE FROM mcp_call_logs');
    const deleted = Number(result.rowCount ?? result.rows?.length ?? 0);
    await writeAuditOrThrow(client, actorId, ACTIONS.ADMIN_MCP_LOGS_CLEARED, serverId ? `server:${serverId}` : 'server:*', {
      server_id: serverId ?? null, deleted,
    });
    return { deleted };
  });
}

/**
 * 保留期清理（§8）：`retentionDays` 为 null / 0 ⇒ 不删（返回 0）；否则按 `created_at < now - N 天`
 * **分批**删（每批 `batchSize`，默认 1000），循环到删不出行为止。供小时级 reaper 调用。
 * @returns {Promise<number>} 总删除行数
 */
export async function purgeOldLogs(pool, { retentionDays = null, batchSize = 1000, now = new Date() } = {}) {
  if (retentionDays === null || retentionDays === undefined) return 0;
  const days = Number(retentionDays);
  if (!Number.isFinite(days) || days <= 0) return 0;
  const cutoff = new Date((now instanceof Date ? now : new Date(now)).getTime() - days * 86400000).toISOString();
  const size = Number.isFinite(Number(batchSize)) && Number(batchSize) > 0 ? Math.trunc(Number(batchSize)) : 1000;
  let total = 0;
  for (;;) {
    // 分批：先按 created_at 序取一页 id 再按 id 删，避免一次性长事务锁住整表。
    const result = await pool.query(
      `DELETE FROM mcp_call_logs WHERE id IN (
         SELECT id FROM mcp_call_logs WHERE created_at < $1 ORDER BY created_at LIMIT $2)`, [cutoff, size]);
    const n = Number(result.rowCount ?? result.rows?.length ?? 0);
    total += n;
    if (n === 0) break;
  }
  return total;
}

/**
 * 写一条调用历史（切片 2a-2 的调用面用）。`request` / `response` 是**文本**：
 * 非字符串（对象/数组）先 `JSON.stringify`；`null`/`undefined` 记空串。
 * `bytes` = 两段文本的 UTF-8 字节数之和（§3）。
 * @returns {Promise<string>} 新行 id
 */
export async function recordCallLog(pool, row = {}) {
  const textOf = (value) => {
    if (value === null || value === undefined) return '';
    return typeof value === 'string' ? value : JSON.stringify(value);
  };
  const request = textOf(row.request);
  const response = textOf(row.response);
  const bytes = Buffer.byteLength(request, 'utf8') + Buffer.byteLength(response, 'utf8');
  const result = await pool.query(
    `INSERT INTO mcp_call_logs
       (server_id, server_mark, role_id, role_name, user_id, user_login,
        kind, tool, outcome, error_code, duration_ms, request, response, bytes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     RETURNING id`,
    [
      row.server_id ?? null, row.server_mark ?? null, row.role_id ?? null, row.role_name ?? null,
      row.user_id ?? null, row.user_login ?? null, row.kind, row.tool ?? null, row.outcome,
      row.error_code ?? null, row.duration_ms ?? null, request, response, bytes,
    ]);
  return result.rows[0].id;
}

// ---------------------------------------------------------------------------
// §5 上游动作（切片 2a-2）：连通性测试 / 工具刷新 / 用户面清单 / 带授权判据的调用
// ---------------------------------------------------------------------------
//
// 共同纪律：
//   · 上游失败**不抛 500**——映射成 §5 的四类码（`mcp_unreachable` / `mcp_call_timeout` /
//     `mcp_bad_response` / `mcp_credential_missing`）并如实落 `mcp_call_logs`；
//     只有「服务器不存在」这类调用方问题才抛 `McpPlatformError`（404）。
//   · 凭据值只往下（`clientFactory`）走，**永不**进日志/审计/错误文案/返回值。
//   · `tools/call` **永不重试**（副作用可能已经发生）；test/refresh 也不重试（简单版）。
//   · 上游调用用可注入的 `clientFactory`（默认 `createUpstreamClient`），单测不连网。

/** 读一台服务器用于上游动作（`url`/`protocol`/`timeout_ms` 只在这里进 client，永不外流）。 */
async function readServerForUpstream(db, id) {
  const row = (await db.query(
    `SELECT s.id, s.mark, s.name, s.description, s.url, s.protocol, s.timeout_ms, s.enabled,
            s.last_check_ok, s.last_error_code, s.tools_cache, s.config_version
       FROM mcp_servers s WHERE s.id = $1`, [id])).rows[0];
  if (!row) throw notFound('MCP 服务器', 'the MCP server does not exist');
  return row;
}

/** 本次调用注入的凭据值列表（脱敏真源；空值 / 非字符串跳过）。 */
function secretsOf(credentialRows) {
  return (Array.isArray(credentialRows) ? credentialRows : [])
    .map((c) => (typeof c?.value_plain === 'string' && c.value_plain !== '' ? c.value_plain : null))
    .filter((v) => v !== null);
}

/** 带上 `value_plain` 的凭据行——**只**喂给上游客户端建头，绝不回给读面。 */
async function readCredentialRows(db, serverId) {
  const result = await db.query(
    `SELECT id, target, required, value_plain FROM mcp_server_credentials
      WHERE server_id = $1 ORDER BY id ASC`, [serverId]);
  return result.rows ?? [];
}

/** 操作者快照（admin 用户）：`login` + 其角色。查不到 ⇒ 各字段 null（日志不缺口，快照留空）。 */
async function readActorSnapshot(db, actorId) {
  if (actorId === null || actorId === undefined || actorId === '') {
    return { user_id: null, user_login: null, role_id: null, role_name: null };
  }
  const row = (await db.query(
    `SELECT u.id AS user_id, u.login, u.role_id, r.name AS role_name
       FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = $1`, [actorId])).rows[0];
  return {
    user_id: row?.user_id ?? null,
    user_login: row?.login ?? null,
    role_id: row?.role_id ?? null,
    role_name: row?.role_name ?? null,
  };
}

/** 上游异常归一：只认 `UpstreamError`（客户端已映射）；其它一律按协议/响应错兜底。 */
function asUpstreamError(err, secrets = []) {
  if (err instanceof UpstreamError) {
    if (secrets.length === 0) return err;
    // 已在位的事故也要过一遍脱敏（上游可能把凭据值回显进错误文本）。
    const message = redactSecrets(err.message, secrets);
    const en = err.en === undefined ? undefined : redactSecrets(String(err.en), secrets);
    if (message === err.message && en === err.en) return err;
    return new UpstreamError(err.code, message, { en, details: err.details });
  }
  return new UpstreamError(
    UPSTREAM_ERRORS.BAD_RESPONSE,
    redactSecrets(`上游客户端异常：${String(err?.message ?? err).slice(0, 300)}`, secrets),
    { en: 'the upstream client failed unexpectedly' },
  );
}

/** 取已捕获的报文文本（失败路径也要拿到请求文本/错误文本）。 */
async function safeCaptured(client) {
  try {
    if (typeof client?.captured === 'function') {
      const out = await client.captured();
      return { requestText: out?.requestText ?? '', responseText: out?.responseText ?? '' };
    }
  } catch { /* 捕获失败不影响主流程 */ }
  return { requestText: '', responseText: '' };
}

const closeQuietly = async (client) => {
  try { await client?.close?.(); } catch { /* 已经断了 */ }
};

/**
 * `POST /api/admin/mcp/servers/:id/test`：连通性测试（§6.5）。
 * 连接 + `tools/list`，10 秒 deadline，量 `latencyMs` 与 `toolCount`；
 * 写 `last_check_at` / `last_check_ok` / `last_error_code`、写 `mcp_call_logs`（`kind='test'`）、
 * 同事务记审计 `admin.mcp_server_tested`。
 *
 * 并发闸（§3 Config invalidation）：网络调用前读 `config_version`，完成后用 CAS
 * （`WHERE id=$1 AND config_version=$2`）写闸；0 行命中 ⇒ 配置在本次测试期间变过 ⇒
 * **不写 `last_check_ok`**（旧结果不得重新满足启用闸），返回 `{ok:false,errorCode:'mcp_config_changed'}`。
 * @returns {Promise<{ok: boolean, latencyMs: number, toolCount: number, errorCode?: string}>}
 */
export async function testServer(pool, id, {
  actorId = null, fetchImpl, now = new Date(), clientFactory = defaultCreateUpstreamClient,
} = {}) {
  const server = await readServerForUpstream(pool, id);
  const credentials = await readCredentialRows(pool, id);
  const secrets = secretsOf(credentials);
  const configVersion = server.config_version;
  const actor = await readActorSnapshot(pool, actorId);
  const startedAt = Date.now();
  let ok = false;
  let errorCode = null;
  let toolCount = 0;
  let requestText = '';
  let responseText = '';
  let client = null;
  try {
    client = clientFactory({ server, credentials, fetchImpl, timeoutMs: CHECK_TIMEOUT_MS });
    const out = await client.listTools();
    toolCount = normalizeToolList(out?.result).length;
    requestText = out?.requestText ?? '';
    responseText = out?.responseText ?? '';
    ok = true;
  } catch (err) {
    const mapped = asUpstreamError(err, secrets);
    errorCode = mapped.code;
    const captured = await safeCaptured(client);
    requestText = captured.requestText;
    // 失败时响应文本至少要有错误文本（不然历史里只剩一段空响应）。
    responseText = captured.responseText !== '' ? captured.responseText : mapped.message;
  } finally {
    await closeQuietly(client);
  }
  // §11 红线：写入历史的原文一律先脱敏（客户端已脱敏一层；这里是第二层，也盖住上报的错误文本）。
  requestText = redactSecrets(requestText, secrets);
  responseText = redactSecrets(responseText, secrets);
  const latencyMs = Math.max(0, Date.now() - startedAt);
  const at = now instanceof Date ? now : new Date(now);

  let configChanged = false;
  await withTransaction(pool, async (tx) => {
    const applied = await tx.query(
      `UPDATE mcp_servers
          SET last_check_at = $2, last_check_ok = $3, last_error_code = $4, updated_at = now()
        WHERE id = $1 AND config_version = $5`, [id, at, ok, errorCode, configVersion]);
    if (Number(applied?.rowCount ?? 0) === 0) {
      // 配置在测试期间变了（url/凭据/超时被改或是被删）：旧结果不得写回启用闸。
      configChanged = true;
      await recordCallLog(tx, {
        server_id: id, server_mark: server.mark,
        role_id: actor.role_id, role_name: actor.role_name, user_id: actor.user_id, user_login: actor.user_login,
        kind: 'test', tool: null, outcome: 'error', error_code: 'mcp_config_changed',
        duration_ms: latencyMs, request: requestText, response: responseText,
      });
      return;
    }
    // 调用历史与审计同事务：一次测试就是一条账（`bytes` 由 recordCallLog 算，复用 2a-1 的口径）。
    await recordCallLog(tx, {
      server_id: id, server_mark: server.mark,
      role_id: actor.role_id, role_name: actor.role_name, user_id: actor.user_id, user_login: actor.user_login,
      kind: 'test', tool: null, outcome: ok ? 'ok' : 'error', error_code: errorCode,
      duration_ms: latencyMs, request: requestText, response: responseText,
    });
    await writeAuditOrThrow(tx, actorId, ACTIONS.ADMIN_MCP_SERVER_TESTED, server.mark, {
      server_id: id, mark: server.mark, ok, ...(errorCode ? { error_code: errorCode } : {}),
    });
  });

  if (configChanged) return { ok: false, latencyMs, toolCount: 0, errorCode: 'mcp_config_changed' };
  return { ok, latencyMs, toolCount, ...(errorCode ? { errorCode } : {}) };
}

/**
 * `POST /api/admin/mcp/servers/:id/refresh-tools`：刷新工具缓存（§6.5）。
 * 连接 + `tools/list`，归一化（`name` 非空、`description` 字符串≤1000、`inputSchema` 对象；
 * 上限 500 个），写 `tools_cache` + `tools_cache_at`，写 `mcp_call_logs`（`kind='tools_list'`）、
 * 同事务记审计 `admin.mcp_tools_refreshed`。失败同样不抛 500。
 * 并发闸同 `testServer`（成功/失败分支都校原子 CAS）：成功分支 CAS 写 `tools_cache`，失败分支在事务里
 * `SELECT ... FOR UPDATE` 锁行后比对 `config_version`（不写缓存/闸/错误码，比对与日志写入被行锁串行化）；
 * 代际对不上 ⇒ 不写缓存、日志记旧结果作废，返回 `mcp_config_changed`。
 * @returns {Promise<{ok: boolean, tools: Array, count: number, errorCode?: string}>}
 */
export async function refreshTools(pool, id, {
  actorId = null, fetchImpl, now = new Date(), clientFactory = defaultCreateUpstreamClient,
} = {}) {
  const server = await readServerForUpstream(pool, id);
  const credentials = await readCredentialRows(pool, id);
  const secrets = secretsOf(credentials);
  const configVersion = server.config_version;
  const actor = await readActorSnapshot(pool, actorId);
  const startedAt = Date.now();
  let ok = false;
  let errorCode = null;
  let tools = [];
  let requestText = '';
  let responseText = '';
  let client = null;
  try {
    client = clientFactory({ server, credentials, fetchImpl, timeoutMs: CHECK_TIMEOUT_MS });
    const out = await client.listTools();
    tools = normalizeToolList(out?.result);
    requestText = out?.requestText ?? '';
    responseText = out?.responseText ?? '';
    ok = true;
  } catch (err) {
    const mapped = asUpstreamError(err, secrets);
    errorCode = mapped.code;
    const captured = await safeCaptured(client);
    requestText = captured.requestText;
    responseText = captured.responseText !== '' ? captured.responseText : mapped.message;
  } finally {
    await closeQuietly(client);
  }
  // §11 红线：写入历史的原文一律先脱敏。
  requestText = redactSecrets(requestText, secrets);
  responseText = redactSecrets(responseText, secrets);
  const latencyMs = Math.max(0, Date.now() - startedAt);
  const at = now instanceof Date ? now : new Date(now);

  let configChanged = false;
  await withTransaction(pool, async (tx) => {
    // 两个分支都**原子**校 `config_version`（§3 Config invalidation）：
    //   · 成功：`UPDATE ... WHERE id=$1 AND config_version=$4` 自带行锁的 CAS 写 tools_cache；
    //   · 失败：`SELECT ... FOR UPDATE` 锁住该行后比对代际（不写缓存/闸/错误码）——
    //     行锁把「比对 → 写日志 → 提交」与 `updateServer` / `setCredentialValue` 的配置更新串行化，
    //     所以比对通过后到日志落库之前不可能再插进一次配置变更；代际对不上就只记一条
    //     `mcp_config_changed` 日志（旧错误不得冒充当前配置的结果），返回 `mcp_config_changed`。
    const applied = ok
      ? await tx.query(
        `UPDATE mcp_servers
            SET tools_cache = $2::jsonb, tools_cache_at = $3, updated_at = now()
          WHERE id = $1 AND config_version = $4`, [id, JSON.stringify(tools), at, configVersion])
      : await tx.query('SELECT config_version FROM mcp_servers WHERE id = $1 FOR UPDATE', [id]);
    const matches = ok
      ? Number(applied?.rowCount ?? 0) > 0
      : (applied?.rows?.length ?? 0) > 0 && Number(applied.rows[0].config_version) === Number(configVersion);
    if (!matches) {
      // 配置在刷新期间变了：旧结果（工具清单或错误）不得写回缓存 / 冒充当前配置的结果。
      configChanged = true;
      await recordCallLog(tx, {
        server_id: id, server_mark: server.mark,
        role_id: actor.role_id, role_name: actor.role_name, user_id: actor.user_id, user_login: actor.user_login,
        kind: 'tools_list', tool: null, outcome: 'error', error_code: 'mcp_config_changed',
        duration_ms: latencyMs, request: requestText, response: responseText,
      });
      return;
    }
    await recordCallLog(tx, {
      server_id: id, server_mark: server.mark,
      role_id: actor.role_id, role_name: actor.role_name, user_id: actor.user_id, user_login: actor.user_login,
      kind: 'tools_list', tool: null, outcome: ok ? 'ok' : 'error', error_code: errorCode,
      duration_ms: latencyMs, request: requestText, response: responseText,
    });
    await writeAuditOrThrow(tx, actorId, ACTIONS.ADMIN_MCP_TOOLS_REFRESHED, server.mark, {
      server_id: id, mark: server.mark, tool_count: tools.length,
    });
  });

  if (configChanged) return { ok: false, tools: [], count: 0, errorCode: 'mcp_config_changed' };
  return { ok, tools, count: tools.length, ...(errorCode ? { errorCode } : {}) };
}

/** 授权行 `tools`（NULL ⇒ 全部；数组 ⇒ 只放行这些名字）过滤工具清单。 */
function grantedTools(tools, grantTools) {
  if (!Array.isArray(grantTools)) return tools;
  const allow = new Set(grantTools.filter((t) => typeof t === 'string'));
  return tools.filter((t) => allow.has(t.name));
}

/**
 * `GET /api/internal/mcp/servers`：某个用户**可用**的 MCP 服务器清单。
 * 判据（全成立才出现）：该用户的角色有一条 `mcp_role_grants` 行、`enabled=true`、
 * 启用闸通过（必需凭据齐 + `last_check_ok=true` + `tools_cache` 非空）。
 * 返回 `{servers:[{id, mark, name, description, tools:[{name, description, inputSchema}]}]}`，
 * 按 `mark` 升序——**不含 `url`、不含任何凭据值/槽名**（§4 / §11）。
 */
export async function listServersForUser(pool, userId) {
  if (userId === null || userId === undefined || userId === '') return { servers: [] };
  const role = (await pool.query('SELECT role_id FROM users WHERE id = $1', [userId])).rows[0];
  if (!role?.role_id) return { servers: [] };
  const rows = (await pool.query(
    `SELECT s.id, s.mark, s.name, s.description, s.tools_cache, g.tools AS grant_tools
       FROM mcp_servers s
       JOIN mcp_role_grants g ON g.server_id = s.id AND g.role_id = $1
      WHERE s.enabled = true
        AND s.last_check_ok = true
        AND jsonb_array_length(COALESCE(s.tools_cache, '[]'::jsonb)) > 0
        AND NOT EXISTS (
              SELECT 1 FROM mcp_server_credentials c
               WHERE c.server_id = s.id AND c.required AND c.value_plain IS NULL)
      ORDER BY s.mark ASC, s.id ASC`, [role.role_id])).rows ?? [];
  return {
    servers: rows.map((row) => ({
      id: row.id,
      mark: row.mark,
      name: row.name,
      description: row.description ?? '',
      tools: grantedTools(normalizeToolList({ tools: toolsOf(row.tools_cache) }), row.grant_tools)
        .map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    })),
  };
}

/**
 * 策略拒绝：记审计 `mcp_policy_denied`（**不记 args**）+ 返回统一拒绝对象。
 * fail-closed 口径：审计写失败仍拒（不把 403 变成 500、零上游），但**不能静默** ——
 * 返回里带 `auditFailed:true`，并通过 `log`（默认 console）记一行警示（不含 args / 凭据值）。
 */
async function denyCall(pool, { fdeName, mark, tool, reason, userId, log = null }) {
  const details = { fde: fdeName ?? null, mark, tool, reason };
  let auditFailed = false;
  try {
    await writeAuditOrThrow(pool, null, ACTIONS.MCP_POLICY_DENIED, `fde:${fdeName ?? 'unknown'}`, details);
  } catch (err) {
    // 拒绝的审计是 best-effort：写不进审计也不许把 403 变成 500。
    auditFailed = true;
    const line = `[mcp-platform] policy denial audit failed: ${JSON.stringify({
      mark, tool, reason, auditFailed: true,
    })} error=${String(err?.message ?? err).slice(0, 200)}`;
    try { (log?.warn ?? console.warn)(line); } catch { /* 日志通道也坏时不再吐 */ }
  }
  const denied = { ok: false, denied: true, code: 'mcp_policy_denied', reason };
  if (auditFailed) denied.auditFailed = true;
  return denied;
}

/**
 * `POST /api/internal/mcp/call`：带**授权判据（fail-closed）**的上游工具调用（§4 / §5）。
 *
 * 判据（任一不过 ⇒ 零上游请求，写审计 `mcp_policy_denied` 并返回
 * `{ok:false, denied:true, code:'mcp_policy_denied', reason}`）：
 *   ① 按 `mark` 找到服务器（否则 `not_found`）；
 *   ② `enabled=true`（否则 `disabled`）；
 *   ③ 启用闸通过：必需凭据齐 + `last_check_ok=true` + `tools_cache` 非空（否则 `not_ready`）；
 *   ④ 调用者角色有一条 `mcp_role_grants` 行，且（`tools` 为 NULL 或包含本次 `tool`）（否则 `not_granted`）。
 *
 * 通过后：读凭据 → 连接 → `callTool({name: tool, arguments: args})`（**不重试**）→
 * 写 `mcp_call_logs`（`kind='call'`，带用户/角色快照与完整报文原文）→
 * `{ok:true, result}`（归一化后的 `{content, isError?, structuredContent?}`）。
 * 上游失败 `{ok:false, error:{code, message}}`（不抛 500；日志照写）。
 */
export async function callToolForUser(pool, {
  userId = null, fdeName = null, mark, tool, args, fetchImpl, log = null,
  clientFactory = defaultCreateUpstreamClient, now = new Date(),
} = {}) {
  if (typeof mark !== 'string' || mark.trim() === '') {
    throw invalid('mark', 'mark 必须是非空字符串', 'mark must be a non-empty string');
  }
  if (typeof tool !== 'string' || tool.trim() === '') {
    throw invalid('tool', 'tool 必须是非空字符串', 'tool must be a non-empty string');
  }
  const callArgs = args === undefined || args === null ? {} : args;
  if (typeof callArgs !== 'object' || Array.isArray(callArgs)) {
    throw invalid('args', 'args 必须是对象', 'args must be an object');
  }
  const markName = mark.trim();
  const toolName = tool.trim();

  const actor = (await pool.query(
    `SELECT u.id AS user_id, u.login, u.role_id, r.name AS role_name
       FROM users u LEFT JOIN roles r ON r.id = u.role_id WHERE u.id = $1`, [userId])).rows[0] ?? null;
  const server = (await pool.query(
    `SELECT s.id, s.mark, s.name, s.description, s.url, s.protocol, s.timeout_ms, s.enabled,
            s.last_check_ok, s.tools_cache
       FROM mcp_servers s WHERE s.mark = $1`, [markName])).rows[0] ?? null;

  // ① 服务器存在
  if (!server) return denyCall(pool, { fdeName, mark: markName, tool: toolName, reason: 'not_found', userId, log });
  // ② 已启用
  if (server.enabled !== true) {
    return denyCall(pool, { fdeName, mark: markName, tool: toolName, reason: 'disabled', userId, log });
  }
  // ③ 启用闸（必需凭据齐 / 测过 / 工具缓存非空）
  const credentials = await readCredentialRows(pool, server.id);
  const missingCredential = credentials.some((c) => c.required === true && (c.value_plain === null || c.value_plain === undefined));
  if (missingCredential || server.last_check_ok !== true || toolsOf(server.tools_cache).length === 0) {
    return denyCall(pool, { fdeName, mark: markName, tool: toolName, reason: 'not_ready', userId, log });
  }
  // ④ 角色授权（没有角色 / 没 grant 行 / grant 的 tools 不含本次工具 ⇒ 一律拒）
  const grant = actor?.role_id
    ? (await pool.query(
      'SELECT tools FROM mcp_role_grants WHERE server_id = $1 AND role_id = $2',
      [server.id, actor.role_id])).rows[0] ?? null
    : null;
  if (!grant) return denyCall(pool, { fdeName, mark: markName, tool: toolName, reason: 'not_granted', userId, log });
  const allowedNames = Array.isArray(grant.tools) ? grant.tools.filter((t) => typeof t === 'string') : null;
  if (allowedNames && !allowedNames.includes(toolName)) {
    return denyCall(pool, { fdeName, mark: markName, tool: toolName, reason: 'not_granted', userId, log });
  }

  // 通过：读凭据 → 连接 → callTool（**不重试**）
  const secrets = secretsOf(credentials);
  const startedAt = Date.now();
  let ok = false;
  let errorCode = null;
  let errorMessage = null;
  let result = null;
  let requestText = '';
  let responseText = '';
  let client = null;
  try {
    client = clientFactory({ server, credentials, fetchImpl, timeoutMs: server.timeout_ms });
    const out = await client.callTool(toolName, callArgs);
    // §11 红线：上游可能把注入的凭据值回显进响应 ⇒ 归一化时就脱敏（双层：client 内一层，这层再一道）。
    result = normalizeToolResult(out?.result, { secrets });
    requestText = out?.requestText ?? '';
    responseText = out?.responseText ?? '';
    ok = true;
  } catch (err) {
    const mapped = asUpstreamError(err, secrets);
    errorCode = mapped.code;
    errorMessage = redactSecrets(mapped.message ?? '', secrets);
    const captured = await safeCaptured(client);
    requestText = captured.requestText;
    responseText = captured.responseText !== '' ? captured.responseText : errorMessage;
    log?.warn?.(`[mcp-platform] upstream call failed: mark=${markName} tool=${toolName} code=${errorCode}`);
  } finally {
    await closeQuietly(client);
  }
  // 历史存的是**脱敏后**的完整原文（不泄值，也不截断）。
  requestText = redactSecrets(requestText, secrets);
  responseText = redactSecrets(responseText, secrets);
  const durationMs = Math.max(0, Date.now() - startedAt);

  try {
    await recordCallLog(pool, {
      server_id: server.id,
      server_mark: server.mark,
      role_id: actor?.role_id ?? null,
      role_name: actor?.role_name ?? null,
      user_id: actor?.user_id ?? userId ?? null,
      user_login: actor?.login ?? null,
      kind: 'call',
      tool: toolName,
      outcome: ok ? 'ok' : 'error',
      error_code: errorCode,
      duration_ms: durationMs,
      request: requestText,
      response: responseText,
    });
  } catch (logErr) {
    // 日志写不进不许把已经发生的调用改成失败（上游的副作用已经在了）。
    log?.warn?.(`[mcp-platform] call log write failed: ${String(logErr?.message ?? logErr)}`);
  }

  if (!ok) return { ok: false, error: { code: errorCode, message: errorMessage } };
  return { ok: true, result };
}
