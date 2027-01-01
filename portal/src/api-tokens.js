// issue #736：API 令牌。长期 runner / 脚本 / agent 用它访问 API，
// 不再「登录换 cookie」、不再寄邮件。
// 依据：docs/api/portal.md §2.13（签发/吊销/认证缝）、docs/data/model.md §1.3、
// DDL docs/data/schema.sql:128。
// 口径：明文只在签发响应里出现一次；库里只存 sha256(明文) 的 hex
// （与会话 token_hash 同口径，auth.js）。
// 不设过期（表里没有 expires_at），靠吊销；scopes 本期只支持空数组。

import crypto from 'node:crypto';

// 明文格式：`st_` + base64url(32 字节随机)，约 45 字符（§2.13 设计口径）。
const TOKEN_PREFIX = 'st_';
const TOKEN_BYTES = 32;

// last_used_at 节流窗口（§2.13 设计点 8：只在超窗时用一条条件 UPDATE 写，
// 不许先读再写）。
const TOUCH_INTERVAL_SQL = "now() - interval '5 minutes'";

/** sha256 hex：与会话 token_hash 同口径（auth.js:34 createHash('sha256')…hex）。 */
export function hashApiToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** 生成一枚新令牌明文（不落库；调用方负责写库与「只出一次」）。 */
export function generateApiToken() {
  return TOKEN_PREFIX + crypto.randomBytes(TOKEN_BYTES).toString('base64url');
}

/**
 * 签发：INSERT 一条 api_tokens（id/scopes/created_at 走 DDL 默认）。
 * #1339 切片 0a：加 `kind`（'agent_api' 默认 / 'container'）与 `container_id`。
 * `agent_api` 的重名冲突走 0074 的部分唯一索引 `ON CONFLICT (user_id, name) WHERE kind = 'agent_api' DO NOTHING`
 * ⇒ 同账号重名（含已吊销，因吊销不删行）返回空 rows，调用方据此转 409 `token_name_taken`。
 * 容器令牌 name 为 NULL、kind='container' 不命中该部分索引 ⇒ 永不因重名撞车。
 * @returns {Promise<{id,name,scopes,created_at}|null>} null = 撞名（仅 agent_api）。
 */
export async function mintToken(pool, { userId, name, tokenHash, kind = 'agent_api', containerId = null }) {
  const res = await pool.query(
    `INSERT INTO api_tokens (user_id, name, token_hash, kind, container_id)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, name) WHERE kind = 'agent_api' DO NOTHING
     RETURNING id, name, scopes, created_at`,
    [userId, name, tokenHash, kind, containerId],
  );
  return res.rows?.[0] ?? null;
}

/**
 * 认证查表：按明文 sha256 找「未吊销令牌 + 活跃用户」。
 * SELECT 出与 `findSessionUser` 同一片用户列（含 must_change_password /
 * file_upload_enabled），
 * 好让下游 handler 拿到**同一个形状**（§2.13 设计点 10）。
 * @returns {Promise<object|null>} 令牌行联用户列，或 null（未知/吊销/非活跃）。
 */
export async function findActiveByToken(pool, token) {
  if (!token || typeof token !== 'string') return null;
  const tokenHash = hashApiToken(token);
  // #1339 评审阻断项 1：通用 Bearer 认证（resolveSession 的 token 分支）**只认 agent_api 令牌**。
  // 切片 0a 双写后容器令牌（kind='container'）的 hash 也在 api_tokens 里；若本查询不限定 kind，
  // 容器令牌会被折成一个普通用户会话、能打遍所有 requireSession 路由（容器令牌本应只打
  // /api/internal/*；路由白名单是后续 #1340，本单先堵这个洞）。
  const res = await pool.query(
    `SELECT t.id AS token_id, t.name, t.scopes, t.created_at, t.last_used_at, t.kind, t.container_id,
            u.id, u.login, u.display_name, u.role_id, r.name AS role_name, r.is_admin, u.fde_name, u.auth_source,
            u.status, u.must_change_password, u.file_upload_enabled, u.locale
       FROM api_tokens t
       JOIN users u ON u.id = t.user_id
       JOIN roles r ON r.id = u.role_id
      WHERE t.token_hash = $1
        AND t.revoked_at IS NULL
        AND t.kind = 'agent_api'
        AND u.status = 'active'
        AND u.account_type = 'human'`,
    [tokenHash],
  );
  return res.rows?.[0] ?? null;
}

/**
 * 认证缝「按 hash 取活跃令牌行」的**不限 kind** 版本（#1340 kind 路由白名单用）。
 * 与 `findActiveByToken` 同一片列，但 WHERE **不带** `t.kind = 'agent_api'`——
 * 仍保留 `revoked_at IS NULL` 与 `u.status = 'active'`（⇒ 未知 / 已吊销 / 用户停用一律 null，
 * 由调用方折成 401），差别只在**活跃令牌的 kind 照实返回**（container / agent_api），
 * 好让 `resolveSession` 区分「令牌有效但 kind 不允许打当前路由 ⇒ 403」与「不存在/吊销/停用 ⇒ 401」。
 *
 * PR #1401 评审建议 5（与 `findActiveByToken` 同一条决定）：两个查表都加 `u.account_type = 'human'`。
 * **决定**：服务账号（评审容器/manager）的令牌**不得在 `resolveSession` 这条缝上**被折成普通用户
 * 会话——评审容器的 API 面只限 `/api/internal/*`（那条缝走 `internal.js` 自己的 `kind='container'`
 * 查表，与本文件无关，不受本谓词影响）。代价：服务账号的活跃令牌在 requireSession 路由上得到的是
 * 401（而不是「kind 不允许」的 403）——选 fail-closed：不向服体身份旁证它的存在性。
 * @returns {Promise<object|null>} 活跃令牌行（含 kind/container_id/用户列），或 null。
 */
export async function findActiveTokenForRouting(pool, token) {
  if (!token || typeof token !== 'string') return null;
  const tokenHash = hashApiToken(token);
  const res = await pool.query(
    `SELECT t.id AS token_id, t.name, t.scopes, t.created_at, t.last_used_at, t.kind, t.container_id,
            u.id, u.login, u.display_name, u.role_id, r.name AS role_name, r.is_admin, u.fde_name, u.auth_source,
            u.status, u.must_change_password, u.file_upload_enabled, u.locale
       FROM api_tokens t
       JOIN users u ON u.id = t.user_id
       JOIN roles r ON r.id = u.role_id
      WHERE t.token_hash = $1
        AND t.revoked_at IS NULL
        AND u.status = 'active'
        AND u.account_type = 'human'`,
    [tokenHash],
  );
  return res.rows?.[0] ?? null;
}

/**
 * 认证缝入口：把令牌行折成**与 cookie 会话同一个对象**（下游不改），
 * 只多挂 `viaToken:true`（供审计/日志区分，§2.13 设计点 10）。
 * `session.id = null`：api_tokens 无 login_sessions 行 ⇒ 续期 `WHERE id = $1`
 * 命中 0 行 ⇒
 * 不发 `Set-Cookie`（§2.13 设计点 7），无需下游特判。
 * @returns {Promise<object|null>} `{ user, token, session, viaToken:true }` 或 null。
 */
export async function findApiTokenUser(pool, token) {
  const row = await findActiveByToken(pool, token);
  if (!row) return null;
  return buildApiTokenUser(row);
}

/**
 * 把令牌联表行折成会话形状（#1340 从 `findApiTokenUser` 抽出，好让 `resolveSession`
 * 在白名单通过后对 `findActiveTokenForRouting` 的行复用**同一个**折形口径）。
 * @param row 含用户列的令牌行（`findActiveByToken` / `findActiveTokenForRouting` 行形状）。
 * @returns {object} `{ user, token, session, viaToken:true }`。
 */
export function buildApiTokenUser(row) {
  return {
    user: {
      id: row.id,
      login: row.login,
      display_name: row.display_name,
      role_id: row.role_id ?? null,
      role: row.role_name ?? row.role ?? null,
      role_name: row.role_name ?? row.role ?? null,
      is_admin: row.is_admin === true,
      fde_name: row.fde_name,
      auth_source: row.auth_source,
      // 与会话同口径：判据 `=== true`，显式收布尔（旧驱动可能给 'f'）。
      file_upload_enabled: row.file_upload_enabled === true,
      // 受限会话门（#255）读这一项：`must_change_password` 的账号拿 token
      // 同样受限（设计点 11）。
      must_change_password: row.must_change_password === true,
      // #828 P1：账号级语言偏好。token 认证路径打的 `GET /api/me` 与 cookie 路径是同一个端点
      // ⇒ DTO 必须同形（少一键就是缺陷，被 api-tokens.test.js②「两条认证路径 user 逐字段一致」抓）。
      locale: row.locale ?? null,
    },
    token: {
      id: row.token_id,
      name: row.name,
      scopes: row.scopes ?? [],
      created_at: row.created_at,
      last_used_at: row.last_used_at,
      // #1339 切片 0a：凭证统一后令牌带 kind（container|agent_api）与 container_id（容器令牌才有）。
      kind: row.kind ?? null,
      container_id: row.container_id ?? null,
    },
    session: {
      id: null,
      expires_at: null,
      last_seen_at: row.last_used_at,
    },
    viaToken: true,
  };
}

/**
 * 节流写 last_used_at：只在「从未用过」或「距上次超 5 分钟」时写，
 * 用一条条件 UPDATE 完成
 * （§2.13 设计点 8：不许先读再写）。best-effort：调用方 `.catch(() => {})`。
 */
export async function touchToken(pool, tokenId) {
  if (!tokenId) return null;
  const res = await pool.query(
    `UPDATE api_tokens SET last_used_at = now()
      WHERE id = $1
        AND (last_used_at IS NULL OR last_used_at < ${TOUCH_INTERVAL_SQL})
      RETURNING id`,
    [tokenId],
  );
  return res.rows?.[0]?.id ?? null;
}

/**
 * 列某用户的令牌（不返 hash；含已吊销；按创建时间升序，§2.13）。
 * #1339 切片 0a：可选 `kind` 过滤（'container' | 'agent_api'）；不传 ⇒ 全列（既有调用方不变）。
 * @returns {Promise<Array<{id,name,scopes,created_at,last_used_at,revoked_at,kind,container_id}>>}
 */
export async function listTokens(pool, userId, { kind } = {}) {
  const args = [userId];
  let filter = '';
  if (kind) {
    args.push(kind);
    filter = ' AND t.kind = $2';
  }
  // #1340 管理台列表要展示容器令牌所属容器（#1324 第 7 条）：LEFT JOIN containers 带出
  // `fde_name`/`container_name`（agent_api 令牌 container_id 为 NULL ⇒ 两列自然为 null）。
  const res = await pool.query(
    `SELECT t.id, t.name, t.scopes, t.created_at, t.last_used_at, t.revoked_at, t.kind, t.container_id,
            c.fde_name AS container_fde_name, c.container_name AS container_name
       FROM api_tokens t
       LEFT JOIN containers c ON c.id = t.container_id
      WHERE t.user_id = $1${filter}
      ORDER BY t.created_at ASC`,
    args,
  );
  return res.rows ?? [];
}

/**
 * 吊销（幂等，§2.13 设计点 9）：按 user_id 过滤（防横向吊销 ⇒ 404）。
 * @returns {Promise<{outcome:'revoked'|'already'|'missing', name:string|null}>}
 *   'revoked' 本次置吊销（name 供审计）；'already' 早已吊销（幂等 200，
 *   already_revoked:true）；'missing' 该账号下查无此令牌（404）。
 */
export async function revokeToken(pool, { userId, tokenId }) {
  const upd = await pool.query(
    `UPDATE api_tokens SET revoked_at = now()
      WHERE user_id = $1 AND id = $2 AND revoked_at IS NULL
      RETURNING id, name`,
    [userId, tokenId],
  );
  const row = upd.rows?.[0];
  if (row) return { outcome: 'revoked', name: row.name ?? null };
  const exists = await pool.query(
    'SELECT 1 FROM api_tokens WHERE user_id = $1 AND id = $2',
    [userId, tokenId],
  );
  if (exists.rows?.length) return { outcome: 'already', name: null };
  return { outcome: 'missing', name: null };
}

/**
 * 吊销某容器全部未吊销的容器令牌（kind='container'）——轮换/重建/下架时先调它。
 * #1339 切片 0a：轮换 = 吊销旧行 + 插新行（吊销永不删行）。幂等：已吊销的行不再命中。
 * @returns {Promise<number>} 本次置吊销的行数。
 */
export async function revokeContainerTokens(pool, { containerId }) {
  const res = await pool.query(
    `UPDATE api_tokens SET revoked_at = now()
      WHERE kind = 'container' AND container_id = $1 AND revoked_at IS NULL`,
    [containerId],
  );
  return res.rowCount ?? res.rows?.length ?? 0;
}

/**
 * 幂等修复（#1339 评审阻断项 2）：确保 `api_tokens` 里有「当前容器 token」对应的活跃行（kind='container'）。
 * 迁移前的旧容器 / 之前双写失败的容器会一直缺这条行 ⇒ 这里补上；已有 ⇒ 什么都不做。
 * 语义：查 `kind='container' AND container_id=$1 AND token_hash=$2 AND revoked_at IS NULL` 有无活跃行；
 *   有 ⇒ 直接返回（幂等，不吊销、不插）；
 *   无 ⇒ 先吊销该容器旧的未吊销 container 令牌，再插一条新行（与轮换一致，永不删行）。
 * 只做 `pool.query`（幂等、可安全重放）；调用方若需原子性可自行包事务（provisioner 的 adopt/复用分支即如此）。
 * @param pool 查询面（真库 client 或 pool，只要求有 .query）。
 * @returns {Promise<{created:boolean, reason:string}>}
 */
export async function ensureContainerToken(pool, { containerId, userId, tokenHash }) {
  if (!containerId || !tokenHash) return { created: false, reason: 'missing_args' };
  const existing = await pool.query(
    `SELECT id FROM api_tokens
      WHERE kind = 'container' AND container_id = $1 AND token_hash = $2 AND revoked_at IS NULL`,
    [containerId, tokenHash],
  );
  if (existing.rows?.length) return { created: false, reason: 'already_present' };
  await revokeContainerTokens(pool, { containerId });
  await mintToken(pool, { userId, name: null, tokenHash, kind: 'container', containerId });
  return { created: true, reason: 'inserted' };
}

/** 按 login 解析目标用户 id（管理员代签用）；不存在 → null（404）。 */
export async function findUserIdByLogin(pool, login) {
  if (!login || typeof login !== 'string') return null;
  const res = await pool.query(
    'SELECT id FROM users WHERE lower(login) = lower($1)',
    [login],
  );
  return res.rows?.[0]?.id ?? null;
}

/**
 * 按 login 查该活跃用户的角色是否 admin（#1340：agent_api 属主不得为 admin ⇒ 代签前校验）。
 * 不存在 / 非活跃 ⇒ false（无行 ⇒ falsy）。
 * @returns {Promise<boolean>}
 */
export async function findUserIsAdmin(pool, login) {
  if (!login || typeof login !== 'string') return false;
  const res = await pool.query(
    `SELECT (r.is_admin = true) AS is_admin
       FROM users u JOIN roles r ON r.id = u.role_id
      WHERE lower(u.login) = lower($1)`,
    [login],
  );
  return res.rows?.[0]?.is_admin === true;
}
