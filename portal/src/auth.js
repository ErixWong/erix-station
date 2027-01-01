// 认证逻辑：两步登录（口令 → pending_token → TOTP → session）、session 只存 token_hash、
// timingSafeEqual 比较、过期/吊销/滚动续期。
// 依据：docs/api/portal.md §2.2/§2.3/§2.5（不透明 token 只存 sha256、强制 TOTP、滚动续期）、§2.9.4（口令哈希）。
// 口令哈希：P1 用 Node 内置 crypto.scrypt（零依赖），自描述格式 scrypt$N$r$p$salt$hash；
//   argon2id 待决策者确认后按自描述哈希平滑迁移。解析失败一律按认证失败处理（绝不 500、绝不跑 scrypt）。

import crypto from 'node:crypto';
import { promisify } from 'node:util';
import * as totpLib from './totp.js';

const randomBytesAsync = promisify(crypto.randomBytes);
const scryptAsync = promisify(crypto.scrypt);

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;

// 存储格式允许范围（防畸形/恶意参数触发 OOM 或 500）。N 必须为 2 的幂且在区间内。
const SCRYPT_N_MIN = 1 << 14; // 16384
const SCRYPT_N_MAX = 1 << 17; // 131072
const SCRYPT_R_MAX = 16;
const SCRYPT_P_MAX = 8;
const SCRYPT_SALT_HEX_MAX = 128; // 64 字节
const SCRYPT_SALT_HEX_MIN = 8; // 4 字节

const DEFAULT_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

const INT_RE = /^\d+$/;
const HEX_RE = /^[0-9a-fA-F]+$/;

/** sha256 hex：session cookie / pending token 只存这个，绝不存原文（portal.md §2.5）。 */
export function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export async function generateSessionToken() {
  return (await randomBytesAsync(32)).toString('base64url');
}

export async function generatePendingToken() {
  return `pt_${(await randomBytesAsync(32)).toString('base64url')}`;
}

/**
 * 严格解析自描述口令哈希。任何非法 → 返回 null（调用方按认证失败处理）。
 * 校验项：算法名白名单、N/r/p 允许范围内整数、salt/hash 偶数长度合法 hex、
 *        keylen 固定 64（不由 DB 内容决定）。
 */
export function parseStoredHash(stored) {
  if (typeof stored !== 'string' || stored.length === 0 || stored.length > 512) return null;
  const parts = stored.split('$');
  if (parts.length !== 6) return null;
  const [algo, nStr, rStr, pStr, saltHex, hashHex] = parts;
  if (algo !== 'scrypt') return null; // 算法名白名单（当前仅 scrypt）
  if (!INT_RE.test(nStr) || !INT_RE.test(rStr) || !INT_RE.test(pStr)) return null;
  const N = Number(nStr);
  const r = Number(rStr);
  const p = Number(pStr);
  if (!Number.isSafeInteger(N) || !Number.isSafeInteger(r) || !Number.isSafeInteger(p)) return null;
  if (N < SCRYPT_N_MIN || N > SCRYPT_N_MAX || (N & (N - 1)) !== 0) return null;
  if (r < 1 || r > SCRYPT_R_MAX) return null;
  if (p < 1 || p > SCRYPT_P_MAX) return null;
  if (!HEX_RE.test(saltHex) || saltHex.length % 2 !== 0) return null;
  if (saltHex.length < SCRYPT_SALT_HEX_MIN || saltHex.length > SCRYPT_SALT_HEX_MAX) return null;
  // 固定 keylen=64：hash 必须恰为 64 字节（128 hex），不允许由 DB 内容决定输出长度。
  if (!HEX_RE.test(hashHex) || hashHex.length !== SCRYPT_KEYLEN * 2) return null;
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  if (salt.length === 0 || expected.length !== SCRYPT_KEYLEN) return null;
  return { algo, N, r, p, salt, expected };
}

/** 用已解析参数派生并常量时间比对。仅在参数已通过 parseStoredHash 校验后调用。 */
async function deriveAndCompare(password, parsed) {
  const derived = await scryptAsync(password, parsed.salt, SCRYPT_KEYLEN, {
    N: parsed.N,
    r: parsed.r,
    p: parsed.p,
    maxmem: 128 * parsed.N * parsed.r * 2,
  });
  if (derived.length !== parsed.expected.length) return false; // timingSafeEqual 前显式核对长度
  return crypto.timingSafeEqual(derived, parsed.expected);
}

/** 自描述口令哈希：scrypt$N$r$p$salt$derivedHex。salt 以 hex 存储，派生时用二进制。 */
export async function hashPassword(password, opts = {}) {
  const saltBuf = opts.salt ? Buffer.from(opts.salt, 'hex') : await randomBytesAsync(16);
  const derived = await scryptAsync(password, saltBuf, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${saltBuf.toString('hex')}$${Buffer.from(derived).toString('hex')}`;
}

/** 校验口令。解析失败/口令不符一律 false（不抛错、不 500）。 */
export async function verifyPassword(password, stored, { log } = {}) {
  const parsed = parseStoredHash(stored);
  if (!parsed) {
    log?.warn?.('[auth] malformed password_hash rejected (auth failed)');
    return false;
  }
  return deriveAndCompare(password, parsed);
}

let dummyHashPromise = null;
function getDummyHash() {
  if (!dummyHashPromise) dummyHashPromise = hashPassword('erix-station-dummy-password-for-timing');
  return dummyHashPromise;
}

/**
 * #1214 片 1b：**空跑一次 dummy scrypt**（拉平时序）。
 *
 * 免口令路径（`password_login_enabled = false`）的失败出口（账号不存在 / 不免口令 / 停用 / 要求改密 /
 * host 不对）必须与成功路径同量级耗时——否则「这个号支持免口令登录」可以被计时探出来。
 * 与 `authenticate` 的失败路径共用同一份 dummy hash（同一个 module 私有值），口径不会漂。
 * 调用方自己决定失败出口要不要 await 它（本函数只负责那一次 scrypt）。
 */
export async function burnDummyKdf() {
  await verifyPassword('', await getDummyHash());
}

/**
 * user DTO 的**唯一**构造点（issue #472 片 A）。四条路径（`authenticate` / `verifyTotpForUser` /
 * `loadActiveUser` / `findSessionUser`）共用：加一个键就必须一次到位，否则「登录能拿到、/api/me 拿不到」
 * 这种半截 DTO 会让前端在首登路径上永远看不见能力位（评审 blocker 1 的现场：`stores/auth.ts` 的
 * `login()` / `submitEmailCode()` 把登录响应里的 `user` 直接存进 store，且不重置 `ready`、不重拉
 * `/api/me` ⇒ 只改 `findSessionUser` 的话，首登用户整个会话都看不到上传按钮，直到整页刷新）。
 * 键集由 portal/test/user-file-upload-flag.test.js 的「四条 DTO 路径键集一致」用例钉住
 * （新增键必须同时改那条用例）。
 *
 * ⚠ `must_change_password` **不在这里**——它是会话态（受限会话门的判据，#255），只在
 * `findSessionUser` 的 `user` 里额外带；四条路径的其它三项（`mustChangePassword` / `email` /
 * `mailOtpEnabled`）是登录流程内部的返回值，在 result 顶层，不进 user DTO。
 */
function toSessionUser(row) {
  const roleName = row.role_name ?? row.role ?? null;
  return {
    id: row.id,
    login: row.login,
    display_name: row.display_name,
    // 切片 1（迁移 0064）：users.role_id 取代 users.role。代码只认 `is_admin`（roles.is_admin），
    // `role` 是兼容字段（值 = 角色名，供旧前端/审计读取）。
    role_id: row.role_id ?? null,
    role: roleName,
    role_name: roleName,
    is_admin: row.is_admin === true,
    fde_name: row.fde_name,
    auth_source: row.auth_source,
    // #472：per-user「文件上传」开关（迁移 0029）。**显式收成布尔**：fake/旧驱动可能给 `undefined` /
    // `'f'` 等形状，而消费方（片 B 的 403 闸、前端按钮显隐）的判据是 `=== true` ⇒ 不能靠真值性。
    // 它在 **user DTO 里**，不在登录响应顶层（顶层那个位置是 `mailOtpEnabled`，属宿主判定输入）。
    file_upload_enabled: row.file_upload_enabled === true,
    // #828 P1：账号级语言偏好（迁移 0048 建列；迁移 0058 起 `NOT NULL DEFAULT 'zh-CN'`，不再有「跟随浏览器」那一档）。
    // **登录响应与 `GET /api/me` 都靠这一位带出**（四条登录路径与 findSessionUser 均共用本构造点）；
    // 前端拿到该值就写 cookie + localStorage。`row.locale` 缺（旧驱动/漏选列）仍给 `null`（读侧防御兜底）。
    locale: row.locale ?? null,
  };
}

/**
 * 校验登录凭据（第一步：口令）。用户不存在时也跑一次 scrypt 拉平时序（防用户枚举）。
 * 返回 { ok, user } 或 { ok:false, reason: 'invalid_credentials' | 'malformed_hash' }。
 */
export async function authenticate(pool, login, password, { log } = {}) {
  // #255：多读一列 `must_change_password`，但**不塞进 `user`**（§2.2 的 user DTO 形状不动）：
  // 登录响应用的是顶层的 `password_change_required`（见 http.js），两条各自自己的口径。
  // #449：同理多读 `email`（只用于第二因素选择与发信，**不进 user DTO**）。
  // #1087：多读一列 `auth_epoch`——**凭据验证那一刻**的版本号。登录路径拿它当 `createSession` 的
  // `expectedAuthEpoch`，**不许**在建会话前另读一次：另读 = 读到的是重设后的新版 ⇒ 条件插入照过
  // ⇒ 签出一枚基于旧口令证明的会话（本单阻断项 #1）。它只在登录流程内部用，**不进** user DTO。
  const res = await pool.query(
    `SELECT u.id, u.login, u.display_name, u.role_id, r.name AS role_name, r.is_admin, u.fde_name, u.auth_source,
            u.status, u.password_hash, u.must_change_password, u.email, u.mail_otp_enabled, u.file_upload_enabled,
            u.totp_login_enabled, u.locale, u.auth_epoch, u.password_login_enabled, u.auth_policy_epoch
       FROM users u JOIN roles r ON r.id = u.role_id
      WHERE lower(u.login) = lower($1) AND u.status = 'active'
        AND u.account_type = 'human' /* application-shelf §3.5：service 账号不可登录 */`,
    [login],
  );
  const row = res.rows?.[0];
  let valid = false;
  let malformed = false;
  if (row) {
    const parsed = parseStoredHash(row.password_hash);
    if (!parsed) {
      malformed = true;
      log?.warn?.(`[auth] malformed password_hash for login=${JSON.stringify(login)} (treated as auth failure)`);
      await verifyPassword(password, await getDummyHash()); // 拉平时序，但绝不按坏参数跑 scrypt
    } else {
      valid = await deriveAndCompare(password, parsed);
    }
  } else {
    await verifyPassword(password, await getDummyHash());
  }
  if (!valid) return { ok: false, reason: malformed ? 'malformed_hash' : 'invalid_credentials' };
  return loginResultFromRow(row);
}

/**
 * #1214 片 1b：`authenticate` 与 `loadLoginCandidate` 共用的 row → result 映射（口径只有一份）。
 * 登录流程的**判定输入**全在这里（email / mailOtpEnabled / totpLoginEnabled / authEpoch /
 * passwordLoginEnabled / authPolicyEpoch）：改一处两条路径同时改，不会出现「口令路径读了 email、
 * 免口令路径漏读」这种半截形状（漏一位 = 免口令登录永远算不出有效因素）。
 */
function loginResultFromRow(row) {
  return {
    ok: true,
    // #472：user DTO 的唯一构造点（见 `toSessionUser` 的注释）。四条路径共用，不在此处手写对象字面量。
    user: toSessionUser(row),
    // #255：登录响应里的 `password_change_required` 就取这一位（收成显式布尔，理由同 findSessionUser）。
    mustChangePassword: row.must_change_password === true,
    // #449：合取模型下算 `requiredFactors` 要的邮箱（`email_code` 的有效性 = 开关 × 有邮箱）；
    // 空串/NULL 一律按「未登记」。
    email: typeof row.email === 'string' && row.email.trim() !== '' ? row.email : null,
    // 2026-11-06：per-user「邮件验证码」开关（迁移 0028）。**放在 result 顶层**而不是 user 里：
    // `user` 是登录响应会下发的 DTO，而这个开关只是宿主侧的判定输入（前端不需要知道）。
    mailOtpEnabled: row.mail_otp_enabled === true,
    // 工单 feat-261110-02：「**允许用 TOTP 登录**」这一维（迁移 0030）。与 `mailOtpEnabled` 同一层：
    // 它是 `requiredFactors` 的判定输入，不是给前端的用户 DTO。
    // ⚠ **缺键按 true**（`!== false`），与 `mailOtpEnabled` 的 `=== true` 相反：迁移 0030 的列默认就是
    //    true，「没读到」的正确含义是「没被谁关掉过」⇒ 存量 TOTP 用户必须照旧能用 TOTP。
    //    写成 `=== true` 就等于让一次漏选列把所有人打回口令直通。
    totpLoginEnabled: row.totp_login_enabled !== false,
    // #1087 阻断项 #1：这一位是**口令校验这同一刻**从同一行读到的认证版本号（不是事后再读一次）。
    // 口令直通路径直接拿它当 `expectedAuthEpoch`；要过二因素的路径把它写进 pending 行携带下去。
    // 缺键（旧驱动/漏选列）按 0：与存量账号「从未重设」同义，条件插入照旧命中。
    authEpoch: Number(row.auth_epoch ?? 0),
    // #1214 片 1a：「允许用口令登录」这一开关（迁移 0063）。与 `mailOtpEnabled` 同一层（判定输入，
    // 不是给前端的 user DTO）。
    // ⚠ **缺键按 true**（`!== false`，同 `totpLoginEnabled` 的理由：列默认 true，「没读到」的正确含义是
    //   「没被谁关掉过」）—— 写成 `=== true` 就等于让一次漏选列把所有人打成免口令登录。
    passwordLoginEnabled: row.password_login_enabled !== false,
    // #1214 片 1a：认证**策略**版本号（迁移 0063）。与 `authEpoch` 完全同口径：
    //   这是**口令校验这同一刻**从同一行读到的值，登录路径拿它当 `createSession` 的
    //   `expectedAuthPolicyEpoch`（**不许**在建会话前另读一次——那个窗口里管理员可能刚改完策略）。
    //   缺键（旧驱动/漏选列）按 0：与「策略从未被改过」同义，条件插入照旧命中。
    authPolicyEpoch: Number(row.auth_policy_epoch ?? 0),
  };
}

/**
 * #1214 片 1b：免口令路径的**候选账号读取**（**不校验口令**）。
 *
 * 返回形状与 `authenticate` 的成功结果逐键一致（含 `ok: true`）——直接喂给 `requiredFactors`。
 * `null` = 账号不存在 / 已停用（两者同形，不区分）。
 * ⚠ **放行裁决归调用方**：本函数只读行，不判 `passwordLoginEnabled` / `mustChangePassword` / host。
 */
export async function loadLoginCandidate(pool, login) {
  const res = await pool.query(
    `SELECT u.id, u.login, u.display_name, u.role_id, r.name AS role_name, r.is_admin, u.fde_name, u.auth_source, u.status, u.must_change_password, u.email,
            u.mail_otp_enabled, u.file_upload_enabled, u.totp_login_enabled, u.locale, u.auth_epoch,
            u.password_login_enabled, u.auth_policy_epoch
       FROM users u JOIN roles r ON r.id = u.role_id
      WHERE lower(u.login) = lower($1) AND u.status = 'active'
        AND u.account_type = 'human' /* application-shelf §3.5：service 账号不可登录 */`,
    [login],
  );
  const row = res.rows?.[0];
  return row ? loginResultFromRow(row) : null;
}

/**
 * #1214 片 1b：第二/三步在**事务里**用「当刻事实」重算 `required` 所需的策略事实。
 *
 * 为什么必须当刻重读（不能用第一步那份）：管理员在两步之间改了勾选（勾除 / 勾上某项）
 * ⇒ 已走完的那一半登录是被旧策略判过的。这里读到的 `authPolicyEpoch` 与 pending 行携带的那一版
 * 对不上 ⇒ 调用方回滚并 401 pending_expired。
 * 列口径与 `authenticate` 逐字相同（缺键按列默认：`password_login_enabled` / `totp_login_enabled` 默认 true）。
 * `null` = 账号不存在 / 已停用。
 */
export async function loadLoginPolicyState(client, userId) {
  const res = await client.query(
    `SELECT email, mail_otp_enabled, totp_login_enabled, password_login_enabled, auth_policy_epoch,
            (NULLIF(totp_secret, '') IS NOT NULL) AS has_totp_enrollment
       FROM users WHERE id = $1 AND status = 'active'
         AND account_type = 'human' /* §3.5：service 不可登录（与 authenticate 同闸） */`,
    [userId],
  );
  const row = res.rows?.[0];
  if (!row) return null;
  return {
    passwordLoginEnabled: row.password_login_enabled !== false,
    hasTotpEnrollment: row.has_totp_enrollment === true,
    totpLoginEnabled: row.totp_login_enabled !== false,
    mailOtpEnabled: row.mail_otp_enabled === true,
    email: typeof row.email === 'string' && row.email.trim() !== '' ? row.email : null,
    authPolicyEpoch: Number(row.auth_policy_epoch ?? 0),
  };
}

/**
 * 建立第一步的待决令牌：只存 sha256(token)，短期、绑定 user、单次消费。
 *
 * #1087 阻断项 #1：`authEpoch` 是**第一步口令验证那一刻**读到的认证版本号（`authenticate` 那一行顺带读回的），
 * 随 pending 行一起落库**携带**到第二步。为什么必须由调用方带进来、而不是这里自己读一次：
 * 「pending 创建」本身就发生在口令验证**之后**，若此刻自己现读，落在两者之间的重设会把新版当期望值带下去
 * ⇒ 第二步的条件插入照过 ⇒ 又是一枚基于旧口令证明的会话（正是本单要堵的那个窗口）。
 * #1219 片 3a：`authEpoch` / `authPolicyEpoch` 收敛成**必填**（旧的两个「不给就回退成 SQL 现读子查询」
 * 分支已删）：现读会让「口令验证之后才落库的重设」被当成新版带下去，正是上面要堵的那个窗口；
 * 调用方确实没有值时传 0（与「从未重设 / 策略从未被改过」同义）。
 */
export async function createPendingToken(
  pool,
  userId,
  { ip = null, userAgent = null, ttlSeconds = 120, now = new Date(), authEpoch, authPolicyEpoch } = {},
) {
  // #1214 片 1a：`auth_policy_epoch` 与 `auth_epoch` 完全同构——两者一起随 pending 行**携带**到下一步。
  // #1219 片 3a：两者必填，参数槽固定为 `$7` / `$8`。
  if (authEpoch === undefined || authPolicyEpoch === undefined) {
    throw new TypeError('createPendingToken: authEpoch 与 authPolicyEpoch 均为必填（没有值时传 0）');
  }
  const token = await generatePendingToken();
  const tokenHash = hashToken(token);
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  await pool.query(
    `INSERT INTO login_pending (user_id, token_hash, created_at, expires_at, created_ip, created_ua, auth_epoch, auth_policy_epoch)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [userId, tokenHash, now, expiresAt, ip, userAgent, authEpoch, authPolicyEpoch],
  );
  return { token, tokenHash, expiresAt };
}

/**
 * 非消费读取待决令牌（TOTP 失败可重试，不烧 token）：
 * 返回 `{ userId, authPolicyEpoch }` 或 null（过期/已用/不存在）。
 *
 * #1219 片 3a：返回形状从裸 `userId` 扩成 `{ userId, authPolicyEpoch }`——重发这一步（resend）也要与第二/三步
 * 同口径读「这枚 pending 行携带的策略版本」（缺列按 0），才能在发码前把「策略已经变过」拦下来。
 */
export async function findPendingUser(pool, token, { now = new Date() } = {}) {
  if (!token || typeof token !== 'string') return null;
  const tokenHash = hashToken(token);
  const res = await pool.query(
    `SELECT user_id, auth_policy_epoch FROM login_pending
      WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2`,
    [tokenHash, now],
  );
  const row = res.rows?.[0];
  if (!row) return null;
  return { userId: row.user_id, authPolicyEpoch: Number(row.auth_policy_epoch ?? 0) };
}

/**
 * 单次原子消费待决令牌：`UPDATE ... WHERE used_at IS NULL AND expires_at > now()`。
 * 仅在 TOTP 校验成功后调用；过期/已用/不存在 → null。
 *
 * #1087 阻断项 #1：返回 `{ userId, authEpoch }`。`authEpoch` 是**第一步口令验证那一刻**写进 pending 行的那一版
 * 认证版本号（见 `createPendingToken`），登录路径据此建会话——**不许**在建会话前现读 `users.auth_epoch`。
 * 于是重设若落在「第一步之后、第二步建会话之前」，它 bump 的是新版，而这里带回的是旧版 ⇒ 条件插入命中 0 行。
 * 旧行（迁移 0056 之前落的 pending）该列落 0 ⇒ 带回 0，与当时签出的会话同源，不误拒。
 */
export async function consumePendingToken(pool, token, { now = new Date() } = {}) {
  if (!token || typeof token !== 'string') return null;
  const tokenHash = hashToken(token);
  const res = await pool.query(
    `UPDATE login_pending SET used_at = $2
      WHERE token_hash = $1 AND used_at IS NULL AND expires_at > $2
      RETURNING user_id, auth_epoch, verified_factors, auth_policy_epoch`,
    [tokenHash, now],
  );
  const row = res.rows?.[0];
  if (!row) return null;
  return {
    userId: row.user_id,
    authEpoch: Number(row.auth_epoch ?? 0),
    // #1214 片 1a：这枚 pending 上「已经通过的因素」（逗号分隔的文本列 → 数组；空串 ⇒ [空数组]）。
    // 合取判定靠它：调用方再与 `requiredFactors` 的当刻结果对账，没过的继续过，都过了才建会话。
    verifiedFactors: String(row.verified_factors ?? '').split(',').filter((s) => s !== ''),
    // #1214 片 1a：第一步「算有效因素那一刻」的策略版本号（与 authEpoch 同构的携带）。
    authPolicyEpoch: Number(row.auth_policy_epoch ?? 0),
  };
}

/**
 * #1214 片 1a：把一个「已通过的因素」**原子地**并进 `login_pending.verified_factors`（逗号分隔、去重）。
 *
 * 为什么是单条 UPDATE（不是「先 SELECT 再 UPDATE」）：合取模型下同一枚 pending 会被多个因素
 * 先后（甚至并发）记录——并发两次记录读到的旧值相同，后写的那次会把前一次的因素冲掉
 * ⇒ 「都过了」变成「只过了一项」而无人看得见。把「读当前值 + 判重 + 追加」整个放进一条语句，
 * 并发由行锁串行化，没有任何客户端侧的读-改-写窗口。
 *
 * `WHERE used_at IS NULL AND expires_at > $now`：过期或已消费的 pending 直接命中 0 行 ⇒ 返回 null
 *（调用方按认证失败处理，不得再往上建会话）。
 *
 * ⚠ 第一参数是 **client**（同 `bumpAuthEpoch` 的口径：它可以在调用方的事务里跑）；只拿一个 pool
 *   进来也完全可用（单条语句自带原子性，不需要显式事务）。
 *
 * 返回值（命中 0 行 ⇒ `null`）：`{ userId, verifiedFactors, authEpoch, authPolicyEpoch }`；
 * `verifiedFactors` 是数组（已去重、保持追加顺序），两个版本号缺列时按 0（同 `consumePendingToken`）。
 */
export async function recordVerifiedFactor(client, tokenHash, factor, { now = new Date() } = {}) {
  if (!tokenHash || typeof tokenHash !== 'string') return null;
  // factor 只能是我们认识的三种（`password` / `email_code` / `totp`）：不拦的话一个带逗号的值
  // 就能一行写出两个「已通过的因素」⇒ 合取判定被一行数据绕过，而且事后看不出来。
  if (typeof factor !== 'string' || !/^[a-z_]+$/.test(factor)) {
    throw new TypeError(`recordVerifiedFactor: factor 必须是 [a-z_]+，收到 ${JSON.stringify(factor)}`);
  }
  // 去重那一半（`(',' || verified_factors || ',') LIKE '%,' || $2 || ',%'`）**必须在 SQL 里**：
  // 放到 JS 里就先读后写了（见上方的并发理由）。空串（一项都没过）直接落这一项，不加前导逗号。
  const res = await client.query(
    `UPDATE login_pending
        SET verified_factors = CASE
              WHEN verified_factors = '' THEN $2
              WHEN (',' || verified_factors || ',') LIKE ('%,' || $2 || ',%') THEN verified_factors
              ELSE verified_factors || ',' || $2
            END
      WHERE token_hash = $1
        AND used_at IS NULL
        AND expires_at > $3
      RETURNING user_id, verified_factors, auth_epoch, auth_policy_epoch`,
    [tokenHash, factor, now],
  );
  const row = res.rows?.[0];
  if (!row) return null;
  return {
    userId: row.user_id,
    verifiedFactors: String(row.verified_factors ?? '').split(',').filter((s) => s !== ''),
    authEpoch: Number(row.auth_epoch ?? 0),
    authPolicyEpoch: Number(row.auth_policy_epoch ?? 0),
  };
}

/**
 * 校验某用户的 TOTP（窗口 ±1 + 单码防重放 + last_totp_step 原子推进）。
 * 返回 { ok, user } 或 { ok:false, reason: 'totp_invalid' | 'totp_replay' }。
 * 畸形 totp_secret（非法 base32）一律按认证失败处理（不 500）。
 */
export async function verifyTotpForUser(
  pool,
  userId,
  code,
  {
    now = new Date(),
    digits = totpLib.DEFAULT_DIGITS,
    period = totpLib.DEFAULT_PERIOD,
    window = totpLib.DEFAULT_WINDOW,
    log,
  } = {},
) {
  const res = await pool.query(
    `SELECT u.id, u.login, u.display_name, u.role_id, r.name AS role_name, r.is_admin, u.fde_name, u.auth_source, u.totp_secret, u.last_totp_step, u.must_change_password, u.file_upload_enabled, u.locale
       FROM users u JOIN roles r ON r.id = u.role_id
      WHERE u.id = $1 AND u.status = 'active'
        AND u.account_type = 'human' /* §3.5：service 不可登录 */`,
    [userId],
  );
  const row = res.rows?.[0];
  if (!row || !row.totp_secret) return { ok: false, reason: 'totp_invalid' };
  const lastStep = row.last_totp_step == null ? null : Number(row.last_totp_step);
  let result;
  try {
    result = totpLib.verifyTotp(row.totp_secret, code, {
      digits,
      period,
      window,
      time: now.getTime(),
      lastStep,
    });
  } catch (err) {
    // 非法 base32 等畸形种子：按认证失败处理，绝不 500。
    log?.warn?.(`[auth] malformed totp_secret for user=${userId} (treated as totp_invalid)`);
    return { ok: false, reason: 'totp_invalid' };
  }
  if (!result.valid) {
    return { ok: false, reason: result.replay ? 'totp_replay' : 'totp_invalid' };
  }
  // 原子推进 last_totp_step（并发下仅一次成功，其余按重放拒绝）。
  const upd = await pool.query(
    `UPDATE users SET last_totp_step = $2
      WHERE id = $1 AND (last_totp_step IS NULL OR last_totp_step < $2)
      RETURNING id`,
    [userId, result.step],
  );
  if (!upd.rows?.[0]) return { ok: false, reason: 'totp_replay' };
  return {
    ok: true,
    // #472：与 `authenticate` 共用同一个构造点（第二步才是真正发会话的那一步，DTO 形状必须一致）。
    user: toSessionUser(row),
    // #255：与 `authenticate` 同一口径——第二步才是真正发会话的那一步，所以受限旗标也要在这里带出去。
    mustChangePassword: row.must_change_password === true,
  };
}

/** 建立会话：生成不透明 token，只把 sha256(token) 写入 login_sessions。 */
/**
 * 用户是否已注册 TOTP（NULL 或空字符串均视为未注册）。未注册 → 登录口令直通建会话（跳过第二因素）。
 * PR #1401 评审建议 3：加 `account_type = 'human'`——service 账号永远登不进来（§3.5），把这条读表也
 * 收进同一道闸是**最便宜的 fail-closed 点**：即使谁给服务账号写了个 `totp_secret`，登录路径也不会
 * 把它当成「有二因子可验」而多走一步（0 行 ⇒ 调用方的「未注册」分支）。
 */
export async function hasTotpEnrollment(pool, userId) {
  const { rows } = await pool.query(
    "SELECT 1 FROM users WHERE id = $1 AND NULLIF(totp_secret, '') IS NOT NULL AND account_type = 'human' /* §3.5：service 不可登录 */",
    [userId],
  );
  return rows.length > 0;
}

/**
 * 按 id 读活跃用户（issue #449：邮箱码第二步要发会话，`verifyEmailCode` 只判码、不碰 users）。
 * 返回 `{ user, mustChangePassword, email }` 或 `null`（停用/不存在）。
 * 与 `findSessionUser` 同口径：`must_change_password` 收成显式布尔（门的判据是 `=== true`）。
 * #1219 片 3a：`totpLoginEnabled` 已删——合取模型下「登录允不允许用 TOTP」由 `requiredFactors`
 * 在第二步用当刻事实（`loadLoginPolicyState`）判定，审计里也只有「过了哪几项」、没有二选一的分支。
 */
export async function loadActiveUser(pool, userId) {
  const res = await pool.query(
    `SELECT u.id, u.login, u.display_name, u.role_id, r.name AS role_name, r.is_admin, u.fde_name, u.auth_source, u.email, u.must_change_password, u.file_upload_enabled, u.locale
       FROM users u JOIN roles r ON r.id = u.role_id
      WHERE u.id = $1 AND u.status = 'active'
        AND u.account_type = 'human' /* §3.5：service 不可登录（会话读表同闸） */`,
    [userId],
  );
  const row = res.rows?.[0];
  if (!row) return null;
  return {
    user: toSessionUser(row),
    mustChangePassword: row.must_change_password === true,
    email: typeof row.email === 'string' && row.email.trim() !== '' ? row.email : null,
  };
}

export async function createSession(
  pool,
  userId,
  {
    ip = null,
    userAgent = null,
    ttlSeconds = DEFAULT_SESSION_TTL_SECONDS,
    now = new Date(),
    expectedAuthEpoch,
    expectedAuthPolicyEpoch,
  } = {},
) {
  const token = await generateSessionToken();
  const tokenHash = hashToken(token);
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  // #1082 / #1214 片 1a / #1219 片 3a：**只有一条**条件 INSERT（`u.auth_epoch = $7 AND u.auth_policy_epoch = $8`，
  //   两个版本号均**必填**）：只有当 users 的两个版本仍等于登录路径读到的那一版时才插得进去。
  //   口令重设 / 管理员改勾选落在「读到版本号」与「插入」之间 ⇒ SELECT 分支命中 0 行 ⇒ 不插入 ⇒ 返回 null
  //   （**不抛**）：「这次会话不能签发」的裁决交回调用方（登录路径据此 401、不写 cookie）。
  //   ⚠ 必须是单条 INSERT…SELECT，不能拆成「先读 epoch 再插」——那两步之间还能被重设插队。
  //   #1087 应修项 #3：同一句里把 `$7` **也写进会话行的 `auth_epoch` 列**（不只当 WHERE 谓词）——
  //   会话行因此记住「我是按哪一版认证状态签的」，`findSessionUser` 才能在读取时兜住写偏斜：
  //   插入语句的快照比重设提交更早时，它看到的还是旧 epoch ⇒ 插得进去，但那枚会话带着旧版本号，
  //   读取时对不上当前 epoch ⇒ 401。**两道闸都要在**（插入条件是正常竞态的第一道，读取校验是偏斜的第二道）。
  // #1219 片 3a：「只给 authEpoch」与「都不给（VALUES 裸插）」两条旧分支已删——它们给出的是
  //   **无校验**的发会话路径（与上面那条窗口等价的缺口）；随之 `readAuthEpoch` 也不再导出。
  if (expectedAuthEpoch === undefined || expectedAuthPolicyEpoch === undefined) {
    throw new TypeError('createSession: expectedAuthEpoch 与 expectedAuthPolicyEpoch 均为必填（没有值时传 0）');
  }
  // PR #1401 评审建议 3：`INSERT … SELECT` 的 WHERE 里再加一道 `u.account_type = 'human'`——这是
  // **发会话** 那一刀（上面六条读表之外的第七条）：漏了它，任何能拿到 `expectedAuthEpoch` 的旁路
  // （测试/未来新登录通道）就能给一个服务账号签出一枚 cookie 会话。0 行 ⇒ `createSession` 返回 null
  // （不抛），调用方已有的「签不出会话 ⇒ 401」分支直接兼住它。
  const res = await pool.query(
    `INSERT INTO login_sessions (user_id, token_hash, created_at, expires_at, last_seen_at, ip, user_agent, auth_epoch)
     SELECT u.id, $2, $3, $4, $3, $5, $6, $7 FROM users u WHERE u.id = $1 AND u.auth_epoch = $7 AND u.auth_policy_epoch = $8
       AND u.account_type = 'human' /* §3.5：service 不可登录（发会话这一刀同闸） */
     RETURNING id`,
    [userId, tokenHash, now, expiresAt, ip, userAgent, expectedAuthEpoch, expectedAuthPolicyEpoch],
  );
  if ((res.rowCount ?? res.rows?.length ?? 0) === 0) return null;
  return { token, tokenHash, expiresAt };
}

/**
 * 口令发生变更 ⇒ **同时**做两件事（#1087 阻断项 #2：此前只有 `password-reset.js` 会 bump，而它只盖住了
 * 自助重设那一条链）：
 *   ① `users.auth_epoch + 1`：作废**所有**在此之前校验过、但还没落会话的凭据证明（正卡在
 *     「pending 已消费、会话未建」窗口里的那次登录），以及在此之前签出的会话（读取时版本号对不上）；
 *   ② 作废该用户全部**未消费**的 `login_pending`（口径与 `consumePendingToken` 同：消费 = 置 `used_at`）。
 *
 * 为什么两条缺一不可：② 只按 `used_at IS NULL` 命中，**看不见**已被本次登录消费掉的那枚 pending；
 * ① 只作废「凭据证明」，**不阻止**攻击者拿尚未消费的旧 pending 继续走完第二步。
 * 典型事故：账号被盗 → 管理员重设口令 → 攻击者手上那枚未完成二因素的 pending 仍能换出会话。
 *
 * ⚠ 第一参数是 **client**（不是 pool）：bump 必须与「换口令」在**同一个事务**里，否则两者之间又开出一个
 *   「口令已换、版本未升」的窗口。调用方自己 `pool.connect()` / `BEGIN`，把 client 交进来。
 * 返回 bump 后的新 `auth_epoch`（账号不存在返回 null）。调用方若还要**保留当前会话**（自助改密 §2.6a），
 * 必须拿这个新值去刷会话行（见 `admin.changeOwnPassword`）。
 */
export async function bumpAuthEpoch(client, userId, { now = new Date() } = {}) {
  const res = await client.query(
    `UPDATE users SET auth_epoch = auth_epoch + 1 WHERE id = $1 RETURNING auth_epoch`,
    [userId],
  );
  const row = res.rows?.[0];
  // ② 作废未消费的待决登录（与 bump 同事务：两件事要么都成立，要么都没发生）。
  await client.query(
    `UPDATE login_pending SET used_at = $2
       WHERE user_id = $1 AND used_at IS NULL`,
    [userId, now],
  );
  if (!row || row.auth_epoch === null || row.auth_epoch === undefined) return null;
  return Number(row.auth_epoch);
}

/** 按 token 哈希查活跃会话，返回 { user, session } 或 null（过期/吊销均拒绝）。 */
export async function findSessionUser(pool, token, { now = new Date() } = {}) {
  if (!token || typeof token !== 'string') return null;
  const tokenHash = hashToken(token);
  // #255：`must_change_password` 必须随会话一起读出——受限会话门（http.js `RESTRICTED_SESSION_ALLOWLIST`）
  // 就坐在这条查表上，另开一条查表就是每个 API 请求多一次往返。
  // #1087 应修项 #3（**本条是写偏斜的正面防线**）：`s.auth_epoch = u.auth_epoch`。挡的是这样的写偏斜：
  //   `INSERT … SELECT … WHERE auth_epoch = $n` 在 READ COMMITTED 下，插入语句的**快照**取在口令重设提交
  //   **之前** ⇒ 它看到的还是旧 epoch ⇒ 插得进去；而重设那条 `UPDATE login_sessions … WHERE revoked_at IS NULL`
  //   又看不见这笔**尚未提交**的插入行 ⇒ 两笔都提交后，那枚基于旧凭据的会话活了下来。
  //   会话行自带签出时的版本号 ⇒ 这里与当前 `u.auth_epoch` 一比，对不上就是 null（HTTP 层 401）。
  //   ⚠ **不许**因此去掉 `createSession` 插入时的条件——那是第一道闸，挡的是正常竞态（无需偏斜就能中），
  //   本条只兜「快照偏斜」这一种。两道闸各挡一半，都不可省。
  const res = await pool.query(
    `SELECT u.id, u.login, u.display_name, u.role_id, r.name AS role_name, r.is_admin, u.fde_name, u.auth_source, u.status,
            u.must_change_password, u.file_upload_enabled, u.locale, s.id AS session_id, s.expires_at, s.last_seen_at
       FROM login_sessions s
       JOIN users u ON u.id = s.user_id
       JOIN roles r ON r.id = u.role_id
      WHERE s.token_hash = $1
        AND s.revoked_at IS NULL
        AND s.expires_at > $2
        AND s.auth_epoch = u.auth_epoch
        AND u.status = 'active'
        AND u.account_type = 'human' /* §3.5：service 无会话面，读表同闸 */`,
    [tokenHash, now],
  );
  const row = res.rows?.[0];
  if (!row) return null;
  return {
    user: {
      // #472：六个公共键走 `toSessionUser`（与登录三条路径同一构造点）。
      ...toSessionUser(row),
      // **显式收成布尔**：fake/旧驱动可能给 `undefined`、字符串 `'t'` 等形状，门的判据是 `=== true`，
      // 不能靠真值性（`'false'` 是真值）。additive：既有调用方只读上面几项，多一个字段不影响。
      // ⚠ 它是**会话态**（#255 受限会话门），所以不进 `toSessionUser`，保持原位不动。
      must_change_password: row.must_change_password === true,
    },
    session: {
      id: row.session_id,
      expires_at: row.expires_at,
      last_seen_at: row.last_seen_at,
    },
  };
}

/**
 * 滚动续期：距上次续期超过 renewIntervalMs 才写库（避免每个请求都写）。
 * 滚动语义（portal.md §2.5）：last_seen_at = 本次活动时间，expires_at = 本次活动 + TTL。
 * 返回新的 expires_at（Date）表示已续期，否则 null。
 */
export async function renewSession(
  pool,
  sessionId,
  { ttlSeconds = DEFAULT_SESSION_TTL_SECONDS, renewIntervalMs = 60 * 60 * 1000, now = new Date() } = {},
) {
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  const cutoff = new Date(now.getTime() - renewIntervalMs);
  const res = await pool.query(
    `UPDATE login_sessions
        SET expires_at = $2, last_seen_at = $3
      WHERE id = $1
        AND revoked_at IS NULL
        AND last_seen_at < $4
      RETURNING expires_at`,
    [sessionId, expiresAt, now, cutoff],
  );
  return res.rows?.[0]?.expires_at ?? null;
}

/**
 * 吊销单条会话（portal.md §2.4/§2.5），并**同语句回收该会话签发的预览凭证**（#429，方案 B「凭证血缘」）。
 *
 * 为什么撤权要落在这里而不是 forwardAuth：登录 cookie 是 host-only 于 `station.<base>` 的（issue #6），
 * 物理上到不了预览 host —— forwardAuth 请求里没有可判的登录主体（§2.11a 的原则「门在它身上没有
 * 可判的主体」）。所以回收只发生在登出时刻（portal 同时握着两套凭证语境的唯一入口），
 * forwardAuth 保持每请求零新增查表。
 *
 * 撤权谓词与 #252 口径同形：**只撤 `state='active'`**、`revoked_at = COALESCE(...)`、绝不碰 `used`；
 * 命中范围 = `login_session_id` 血缘（该会话签发的未用 ticket + 其派生 session），
 * ⇒ 同一用户其它设备/会话签的票不受连坐。单语句 CTE ⇒ 吊销与回收原子生效，无中间态。
 */
export async function revokeSession(pool, token) {
  if (!token || typeof token !== 'string') return;
  await pool.query(
    `WITH revoked AS (
       UPDATE login_sessions SET revoked_at = now()
        WHERE token_hash = $1 AND revoked_at IS NULL
        RETURNING id
     )
     UPDATE preview_grants
        SET state = 'revoked', revoked_at = COALESCE(revoked_at, now())
      WHERE state = 'active'
        AND login_session_id IN (SELECT id FROM revoked)`,
    [hashToken(token)],
  );
}

/** 写审计（best-effort，失败不阻断主流程）。 */
export async function audit(pool, { actorId = null, action, target = '', details = {} } = {}) {
  await pool.query(
    `INSERT INTO audit_log (actor_id, action, target, details) VALUES ($1, $2, $3, $4)`,
    [actorId, action, target, JSON.stringify(details)],
  );
}

/**
 * 类 3（远端网关类，`docs/design/admin-audit.md` §5）的审计写入口：
 * **远端已生效而账可能缺**——这是**唯一**允许这种形状的类别。
 *
 * 为什么存在：llm providers / models / block-unblock / budget 写的是远端 LiteLLM（或本地 binding），
 * 远端改动无法与本地审计同事务，也无法回滚。回 500 会让管理员以为没改成、反复重试（provider 名
 * 唯一约束会撞）。所以口径是：**远端成功 → 尽力补一条本地审计**；失败 **retry 1 次**；仍失败则记
 * `log.error('audit_write_failed', {action, target, error})` 并**不抛**（继续返回业务成功）。
 * 与类 1/类 2 的「同事务、审计失败即回滚」相反：这里是「best-effort + 可观测」，**不再** `.catch(() => {})` 静默。
 *
 * ⚠ 两条红线：
 *   - 这是**唯一**允许「远端已生效而账可能缺」的类别——不许静默（必留 error 级日志）；
 *   - 写侧**禁止**再在本函数外复制一份 try/catch（retry / error 日志的口径只在这里有一份）。
 *
 * `log` 是 console-like（`{ log, error }`，`createServer({ log = console })`）。但 logger 是调用方传的，
 * **可能没有 `error` 方法**（例如只实现了 `log` 的薄 logger）——那种情况下 `log?.error?.()` 是
 * **什么都不做**，失败就被静默吞掉、直接违背上面第一条红线。⇒ 本函数在 `log.error` 不可调用时
 * **回退 `console.error`**：日志一定落地，代价只是「落在 stdout 而不是调用方的 logger」。**不许**改回可选调用。
 *
 * ⚠ 已知代价（评审建议，**故意不修**）：retry 那一次面对的是「INSERT 已提交、但响应在网络上丢了」
 *   （连接被切断 / 超时）这种局面——此时重投会**重复记一条**审计。口径是**宁可重复、不可缺**：
 *   类 3 少一条账就是「谁改的查不到」，多一条账只是「同一改动看到两行」，且重复可由
 *   `action` + `target` + `ts` 的邻近（通常同一秒内）人工识别。真正的去重要加幂等键
 *   （DDL 唯一约束），那是另一张单的改动，**这里不引入**。
 */
export async function auditBestEffort(pool, log, { actorId = null, action, target = '', details = {} } = {}) {
  const payload = { actorId, action, target, details };
  try {
    await audit(pool, payload);
    return;
  } catch (firstErr) {
    try {
      await audit(pool, payload); // retry 1 次
      return;
    } catch (retryErr) {
      // error 日志本身也不许静默：调用方的 logger 缺 `error` 时回退 `console.error`（见头注）。
      const logger = typeof log?.error === 'function' ? log : console;
      logger.error('audit_write_failed', {
        action,
        target,
        error: retryErr?.message ?? String(retryErr),
      });
      // 不抛：远端已生效，账缺了靠 error 日志 + 覆盖闸 + 定期对账兜底（§5）。
    }
  }
}
