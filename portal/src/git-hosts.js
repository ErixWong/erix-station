// Git host 注册表：admin_key 仅在写入时接收，列表与更新响应永远只返回掩码。

// 动作名是跨端面契约（issue #986 片 A / `docs/design/admin-audit.md` §3）：写侧只 import 常量，不再抄字符串。
import { ACTIONS, changes } from '../shared/audit-actions.js';
import { parsePageNumber, parsePageSize, paginationOf } from './pagination.js'; // #1213：页码式分页 helpers（§1.3）

const HOST_FIELDS = `id, name, provider, base_url, admin_key, mode, enabled, created_at, updated_at`;
const PROVIDERS = new Set(['gitea', 'github', 'gitlab']);
const MINT_PROVIDERS = new Set(['gitea', 'gitlab']);

export class GitHostError extends Error {
  constructor(code, message, { httpStatus = 400, details, en } = {}) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    // issue #803 S2-D：可选英文对（同 AdminError/HttpError/SessionError/DirError 口径）。`super(message)` 仍传中文原文，
    // http.js 的 pickMessage 按 locale 读 `err.en`，缺省照旧出中文——错误体形状与 message 一字不动。
    this.en = en;
  }
}

function fail(field, message, en) {
  // issue #803 S2-D3：可选英文对经第三个形参透传进 options.en（同各类 *Error 口径）。
  // 省略 en ⇒ `this.en === undefined`，pickMessage 照旧出中文，行为逐字不变。
  throw new GitHostError('validation_failed', message, { details: { field }, en });
}

function objectInput(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('body', '请求体必须是对象', 'the request body must be an object');
  return value;
}

function cleanName(value) {
  if (typeof value !== 'string' || value.trim() === '' || value.trim().length > 120
      || /[\u0000-\u001f\u007f]/.test(value)) {
    fail('name', 'name 必须是 1–120 个字符', 'name must be 1–120 characters');
  }
  return value.trim();
}

function cleanProvider(value) {
  if (value === 'azure') {
    throw new GitHostError('provider_unsupported', 'azure provider 尚不支持', { httpStatus: 400, en: 'the azure provider is not yet supported', details: { field: 'provider' } });
  }
  if (typeof value !== 'string' || !PROVIDERS.has(value)) {
    fail('provider', 'provider 必须是 gitea、github 或 gitlab', 'provider must be gitea, github, or gitlab');
  }
  return value;
}

function cleanBaseUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') fail('base_url', 'base_url 为必填字段', 'base_url is required');
  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    fail('base_url', 'base_url 必须是有效的绝对 URL', 'base_url must be a valid absolute URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname
      || parsed.username || parsed.password || parsed.search || parsed.hash) {
    fail('base_url', 'base_url 仅支持不含凭据、查询或片段的 http/https URL', 'base_url only supports http/https URLs without credentials, query, or fragment');
  }
  return parsed.href.replace(/\/+$/, '');
}

function cleanAdminKey(value) {
  if (value == null || (typeof value === 'string' && value.trim() === '')) return null;
  if (typeof value !== 'string' || value.length > 8192 || /[\u0000-\u001f\u007f]/.test(value)) {
    fail('admin_key', 'admin_key 必须是有效的非空文本', 'admin_key must be valid non-empty text');
  }
  return value.trim();
}

function modeFor(provider, adminKey) {
  if (adminKey !== null && !MINT_PROVIDERS.has(provider)) {
    throw new GitHostError('admin_key_unsupported', '该 provider 不支持平台代铸，不能配置 admin_key', {
      httpStatus: 400,
      en: 'this provider does not support platform-managed token minting, so admin_key cannot be configured',
      details: { field: 'admin_key' },
    });
  }
  return MINT_PROVIDERS.has(provider) && adminKey !== null ? 'minted' : 'per_fde_pat';
}

function maskAdminKey(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  return value.length <= 4 ? '****' : `****${value.slice(-4)}`;
}

function toGitHost(row) {
  return {
    id: row.id,
    name: row.name,
    provider: row.provider,
    base_url: row.base_url,
    admin_key: maskAdminKey(row.admin_key),
    admin_key_configured: row.admin_key != null,
    mode: row.mode,
    enabled: row.enabled,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

function mapConflict(err) {
  if (err?.code === '23505') {
    throw new GitHostError('name_conflict', 'git host name 已存在', { httpStatus: 409, en: 'the git host name is already taken' });
  }
}

export async function listGitHosts(pool, { page, page_size } = {}) {
  // issue #1213 / §1.3 页码式分页：同 WHERE（全表）的 COUNT(*) → 越界短路 → LIMIT/OFFSET。
  // 稳定全序 `name ASC, id ASC`（name 已 UNIQUE，补 id 兜底）。
  const safePage = parsePageNumber(page);
  const safePageSize = parsePageSize(page_size);
  const countRow = await pool.query('SELECT COUNT(*)::int AS total FROM git_hosts');
  const total = Number(countRow.rows?.[0]?.total) || 0;
  const pagination = paginationOf({ page: safePage, pageSize: safePageSize, total });
  if (pagination.total_pages === 0 || safePage > pagination.total_pages) {
    return { items: [], pagination };
  }
  const result = await pool.query(
    `SELECT ${HOST_FIELDS} FROM git_hosts ORDER BY name, id LIMIT $1 OFFSET $2`,
    [safePageSize, (safePage - 1) * safePageSize]);
  return { items: result.rows.map(toGitHost), pagination };
}

/**
 * 下拉用的**最小全量**读面（同 `/api/admin/fdes` 的口径，issue #1213）：只回选项需要的字段，
 * 不随列表分页失效（少一页就是静静地少选项）。零副作用、零新错误码。
 */
export async function listGitHostOptions(pool) {
  const result = await pool.query(
    'SELECT id, name, provider, base_url, mode, enabled FROM git_hosts ORDER BY name, id');
  return {
    items: result.rows.map((row) => ({
      id: row.id,
      name: row.name,
      provider: row.provider,
      base_url: row.base_url,
      mode: row.mode,
      enabled: row.enabled,
    })),
  };
}

export async function createGitHost(pool, fields = {}, { actorId = null } = {}) {
  fields = objectInput(fields);
  if (fields.mode !== undefined) fail('mode', 'mode 由 provider 与 admin_key 自动决定', 'mode is determined automatically by provider and admin_key');
  const name = cleanName(fields.name);
  const provider = cleanProvider(fields.provider);
  const baseUrl = cleanBaseUrl(fields.base_url);
  const adminKey = cleanAdminKey(fields.admin_key);
  const mode = modeFor(provider, adminKey);
  const enabled = fields.enabled === undefined ? true : fields.enabled;
  if (typeof enabled !== 'boolean') fail('enabled', 'enabled 必须是布尔值', 'enabled must be a boolean');
  // 审计值面（§3）：created 只记形状，`admin_key` 绝不入 details。
  const details = JSON.stringify({ name, provider, base_url: baseUrl, mode, enabled });
  try {
    // 单语句数据修改 CTE（口径同 `platform-prompts.js` 的 SAVE_SQL）：业务 INSERT 与审计 INSERT
    // 同一条语句 ⇒ 要么都生效要么都不生效（审计 INSERT 失败 ⇒ 业务行也不落），不引入 pool.connect() 事务。
    // `SELECT * FROM w` 仍返回业务行（列名不变），既有调用方与测试桩的列读取不受影响。
    const result = await pool.query(
      `WITH w AS (
         INSERT INTO git_hosts (name, provider, base_url, admin_key, mode, enabled)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING ${HOST_FIELDS}
       ), a AS (
         INSERT INTO audit_log (actor_id, action, target, details)
         SELECT $7, $8, w.name, $9::jsonb FROM w RETURNING 1
       )
       SELECT * FROM w`,
      [name, provider, baseUrl, adminKey, mode, enabled, actorId, ACTIONS.ADMIN_GIT_HOST_CREATED, details],
    );
    return toGitHost(result.rows[0]);
  } catch (err) {
    mapConflict(err);
    throw err;
  }
}

export async function updateGitHost(pool, id, fields = {}, { actorId = null } = {}) {
  fields = objectInput(fields);
  const currentResult = await pool.query(`SELECT ${HOST_FIELDS} FROM git_hosts WHERE id = $1`, [id]);
  const current = currentResult.rows[0];
  if (!current) throw new GitHostError('not_found', 'git host 不存在', { httpStatus: 404, en: 'the git host does not exist' });

  if (fields.mode !== undefined) fail('mode', 'mode 由 provider 与 admin_key 自动决定', 'mode is determined automatically by provider and admin_key');
  if (fields.clear_admin_key !== undefined && typeof fields.clear_admin_key !== 'boolean') {
    fail('clear_admin_key', 'clear_admin_key 必须是布尔值', 'clear_admin_key must be a boolean');
  }
  if (fields.clear_admin_key === true && fields.admin_key != null && fields.admin_key !== '') {
    fail('admin_key', 'clear_admin_key 不能与 admin_key 同时设置', 'clear_admin_key cannot be set together with admin_key');
  }

  const name = fields.name === undefined ? current.name : cleanName(fields.name);
  const provider = fields.provider === undefined ? current.provider : cleanProvider(fields.provider);
  const baseUrl = fields.base_url === undefined ? current.base_url : cleanBaseUrl(fields.base_url);
  let adminKey = current.admin_key;
  if (fields.clear_admin_key === true) adminKey = null;
  else if (fields.admin_key !== undefined && fields.admin_key !== null && fields.admin_key !== '') {
    adminKey = cleanAdminKey(fields.admin_key);
  }
  const mode = modeFor(provider, adminKey);
  const enabled = fields.enabled === undefined ? current.enabled : fields.enabled;
  if (typeof enabled !== 'boolean') fail('enabled', 'enabled 必须是布尔值', 'enabled must be a boolean');

  if ((provider !== current.provider || baseUrl !== current.base_url)
      && (await pool.query('SELECT 1 FROM fde_git_accounts WHERE git_host_id = $1 LIMIT 1', [id])).rows.length > 0) {
    throw new GitHostError('host_in_use', '已有 FDE 使用该 host，不能更改 provider 或 base_url', { httpStatus: 409, en: 'an FDE already uses this host, so provider or base_url cannot be changed' });
  }

  // 审计值面（§3）：updated 只记**变化**的键；`admin_key` 绝不入 details，只给 `admin_key_replaced`。
  const diff = changes(
    { name: current.name, provider: current.provider, base_url: current.base_url, mode: current.mode, enabled: current.enabled },
    { name, provider, base_url: baseUrl, mode, enabled },
    ['name', 'provider', 'base_url', 'mode', 'enabled'],
  );
  const adminKeyReplaced = (current.admin_key ?? null) !== (adminKey ?? null);
  const details = JSON.stringify({ ...diff, admin_key_replaced: adminKeyReplaced });
  try {
    // 单语句数据修改 CTE（同 `createGitHost`）：UPDATE 与审计 INSERT 同一条语句，原子；`SELECT * FROM w` 仍返回业务行。
    const result = await pool.query(
      `WITH w AS (
         UPDATE git_hosts
             SET name = $2, provider = $3, base_url = $4, admin_key = $5, mode = $6,
                 enabled = $7, updated_at = now()
           WHERE id = $1
         RETURNING ${HOST_FIELDS}
       ), a AS (
         INSERT INTO audit_log (actor_id, action, target, details)
         SELECT $8, $9, w.name, $10::jsonb FROM w RETURNING 1
       )
       SELECT * FROM w`,
      [id, name, provider, baseUrl, adminKey, mode, enabled, actorId, ACTIONS.ADMIN_GIT_HOST_UPDATED, details],
    );
    if (!result.rows[0]) throw new GitHostError('not_found', 'git host 不存在', { httpStatus: 404, en: 'the git host does not exist' });
    return toGitHost(result.rows[0]);
  } catch (err) {
    mapConflict(err);
    throw err;
  }
}

export async function deleteGitHost(pool, id, { actorId = null } = {}) {
  const used = await pool.query('SELECT 1 FROM fde_git_accounts WHERE git_host_id = $1 LIMIT 1', [id]);
  if (used.rows.length > 0) {
    throw new GitHostError('host_in_use', '仍有 FDE 使用该 host，不能删除', { httpStatus: 409, en: 'an FDE still uses this host, so it cannot be deleted' });
  }
  // 审计需要 `name`/`provider`（deleted 只记这两个）。**不要在 DELETE 之前再 SELECT 一行拿名字**：
  // 两条语句之间并发改名/删除 ⇒ 账上记的是旧名字（或记了一个已经删掉的行）。让 `DELETE … RETURNING`
  // 自己带回 name/provider，`details` 用 `jsonb_build_object` 在**同一条语句**里由 w 拼出来。
  try {
    // 单语句数据修改 CTE（同 `createGitHost`）：DELETE 与审计 INSERT 同一条语句，原子。
    // target 与 details 都取自 `w`（被删那一行的真值），不依赖任何预读。
    const result = await pool.query(
      `WITH w AS (
         DELETE FROM git_hosts WHERE id = $1 RETURNING id, name, provider
       ), a AS (
         INSERT INTO audit_log (actor_id, action, target, details)
         SELECT $2, $3, w.name, jsonb_build_object('name', w.name, 'provider', w.provider) FROM w RETURNING 1
       )
       SELECT id FROM w`,
      [id, actorId, ACTIONS.ADMIN_GIT_HOST_DELETED],
    );
    if (result.rows.length === 0) throw new GitHostError('not_found', 'git host 不存在', { httpStatus: 404, en: 'the git host does not exist' });
  } catch (err) {
    if (err instanceof GitHostError) throw err;
    if (err?.code === '23503') {
      throw new GitHostError('host_in_use', '仍有 FDE 使用该 host，不能删除', { httpStatus: 409, en: 'an FDE still uses this host, so it cannot be deleted' });
    }
    throw err;
  }
}
