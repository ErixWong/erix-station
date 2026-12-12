// issue #1034 后端：自助重设口令（忘记口令）的**纯业务层 + DB 操作**。
//
// 边界（照 `login-email-code.js` 的分层，刻意收窄）：
//   * **不发邮件**——发信由 `http.js` 调 `ctx.mailer`，本模块只产出/校验码；
//   * **不读 `process.env`**——配置由 `config.js` 注入（`passwordResetCode` 段）；
//   * **不碰 HTTP**——`now` 由调用方注入 ⇒ 过期与冷却不需要 sleep 就能测（**不要在下面直接 `new Date()`**）；
//   * **不做口令哈希**——scrypt 在 `auth.hashPassword`，调用方把已成形的 `passwordHash` 喂进来。
//
// 表：`password_reset_codes`（迁移 `deploy/migrations/0054-password-reset-codes.sql`）。
// 一行一枚码；同一账号「最新一条未消费」才是当前有效码（重发 = 插新行 + 作废旧行）。
//
// 与登录邮箱码（`login-email-code.js`）的关系：**同一套形态、两张表**。
// 同一账号可以同时持有登录第二因素码与重设码，分表保证两条链路互不改一行（本单纪律）。
//
// 防账号枚举（本模块负责的半边）：`findAccountForReset` 对「不存在」「已停用」「没绑邮箱」
// 都只返回行本身/`null`，**不抛错也不给错误码**——判定与形状留给 HTTP 层统一成同一个 200。

import crypto from 'node:crypto';

// #1087：口令变更时「bump 认证版本号 + 作废未消费 pending」的共用实现收在 `auth.bumpAuthEpoch`（三条链共用，
// 不只本模块）。本模块是它的第一个调用方；`auth.js` 不反向依赖本模块，无引入循环。
import * as auth from './auth.js';

export const PASSWORD_RESET_CODE_LENGTH = 6;
export const PASSWORD_RESET_CODE_MODULUS = 1_000_000;
/** 爆破预算：照 `login_email_codes` 的 5 次（`max_attempts` 落库，逐码累计，不按会话刷新）。 */
export const PASSWORD_RESET_MAX_ATTEMPTS = 5;
export const PASSWORD_RESET_DEFAULT_TTL_SECONDS = 600;
export const PASSWORD_RESET_DEFAULT_COOLDOWN_SECONDS = 60;
/** 每日发码上限的缺省值：照 `emailCodePolicy` 的 `maxResends`（3）口径取。 */
export const PASSWORD_RESET_DEFAULT_DAILY_SENDS = 3;
/** 「每日」的窗口宽度。 */
export const PASSWORD_RESET_DAILY_WINDOW_SECONDS = 24 * 60 * 60;

/** 正整数兜底：缺键 / 脏值（0、负数、非数字、`null`）一律回落缺省值，与 `emailCodePolicy` 同口径。 */
function positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * 重设口令的旋钮（`http.js` 的 `emailCodePolicy` 同位物）。
 * 缺省值**全部照登录那套**（`config.loginEmailCode`）取：两把闸的口径必须同源，
 * 否则「重设比登录松」会变成一条没人注意到的爆破面差异。
 */
export function passwordResetPolicy(config = {}) {
  const own = config.passwordResetCode ?? {};
  const login = config.loginEmailCode ?? {};
  return {
    ttlSeconds: positiveInt(own.ttlSeconds ?? login.ttlSeconds, PASSWORD_RESET_DEFAULT_TTL_SECONDS),
    maxAttempts: positiveInt(own.maxAttempts ?? login.maxAttempts, PASSWORD_RESET_MAX_ATTEMPTS),
    cooldownSeconds: positiveInt(own.cooldownSeconds ?? login.resendCooldownSeconds, PASSWORD_RESET_DEFAULT_COOLDOWN_SECONDS),
    dailySends: positiveInt(own.dailySends ?? login.maxResends, PASSWORD_RESET_DEFAULT_DAILY_SENDS),
    windowSeconds: positiveInt(own.windowSeconds, PASSWORD_RESET_DAILY_WINDOW_SECONDS),
  };
}

/**
 * 生成 6 位数字验证码（左补零）。`random` 可注入（测试用固定序列；签名同 `crypto.randomInt(max)`）。
 */
export function generateCode({ random } = {}) {
  const draw = typeof random === 'function' ? random : (max) => crypto.randomInt(0, max);
  const n = draw(PASSWORD_RESET_CODE_MODULUS);
  if (!Number.isInteger(n) || n < 0 || n >= PASSWORD_RESET_CODE_MODULUS) {
    // 编程错误（注入的 random 违约）：宁可炸，也不要悄悄发出一枚「000000」。
    throw new RangeError(`random(${PASSWORD_RESET_CODE_MODULUS}) 必须返回 [0, ${PASSWORD_RESET_CODE_MODULUS}) 内的整数，收到 ${n}`);
  }
  return String(n).padStart(PASSWORD_RESET_CODE_LENGTH, '0');
}

/**
 * 重设码的哈希：**HMAC-SHA256**（不是裸 `sha256`）。密钥是服务端已有的 `SESSION_SIGNING_KEY`
 * （由调用方 `http.js` 从 `config.previewSessionSigningKey` 取出注入——本模块仍**不读 env**）。
 *
 * 为什么这里**必须**是带密钥的 HMAC，而登录邮箱码那侧裸 sha256 就够（别被「登录也是 sha256」说服）：
 *   * 6 位码只有 10^6 种，任何拿得到 `password_reset_codes` 表（或一份 DB 备份）的人都能**离线**把
 *     每行反解回明文码——1 秒内穷举完，再拿公开 `verify` 端点直接改口令。在线尝试上限（5 次/码）
 *     拦不住离线穷举，因为离线没有计数器。
 *   * 登录邮箱码那侧同样的低熵，但它的哈希行挂在 `pending_token_hash` 下，而 pending token 本身是
 *     **高熵秘密**、攻击者没有 ⇒ 光有表反解出码也没用（凑不齐那一步的凭证）。重设码行只挂
 *     `user_id`（**不是秘密**）⇒ **这张表本身**就够攻击者用，所以重设码比登录码更该加密钥。
 *   * HMAC 把「没有 pepper 就无法离线验证」变成硬防线：没有 `SESSION_SIGNING_KEY`，拿到整张表也
 *     只能对着每行盲猜 10^6 次而**没有判据**，离线穷举的「判据」这一环被摘掉。
 *
 * 把 `userId` 与一个**域分隔前缀**一并绑进 HMAC 输入（不是只签码本身）：
 *   * `userId` 绑定 ⇒ 同一枚码对不同用户是不同摘要，且一枚码不能跨用户行挪用（按行校验时 pepper+userId 都对得上才算）。
 *   * `password-reset-code-v1` 前缀 ⇒ 与将来可能复用同一 pepper 的其它用途做域分隔，避免跨用途摘要碰撞/重放。
 *
 * pepper 缺失 / 空串 ⇒ **抛错**（宁可炸，也不静默退化成无盐——那正是这条要修的洞）。
 *
 * ⚠ **这条防线的强度 = pepper 的强度，不是 HMAC 本身**（复审 nit 点名）：
 *   dev 下 `SESSION_SIGNING_KEY` 有个**公开**的占位默认值（`erix-station-dev-signing-key-change-me`，
 *   见 `config.js`），谁拿到 dev 库 + 这个公开默认值，就能照旧离线枚举——那种环境下 HMAC 不提供
 *   任何额外防线。生产模式缺失/占位值会 fail-closed 拒绝启动（`config.js` 的 F14），所以**生产必须**
 *   注入强随机值；这条保护成立的前提是「pepper 强随机且保密」，不是「用了 HMAC」。
 */
export function hashCode(code, { userId, pepper } = {}) {
  if (typeof pepper !== 'string' || pepper === '') {
    throw new Error('hashCode 需要非空 pepper（缺失会静默退化成无盐哈希，#1034 HIGH）');
  }
  return crypto.createHmac('sha256', pepper)
    .update(`password-reset-code-v1\n${userId}\n${String(code)}`)
    .digest('hex');
}

/** 等长 hex 常量时间比对；长度不等/非 hex 先返回 false（绝不让 timingSafeEqual 抛长度错误）。 */
function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length === 0 || a.length !== b.length) return false;
  const ba = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * 按 login 取重设目标的原始行：`{ id, login, email, status, locale } | null`。
 *
 * ⚠ **不带 `status = 'active'` 谓词**：停用账号也要能查到行，HTTP 层才能对「不存在」与「已停用」
 *   给出**同一个 200**（防枚举）。大小写无关按 SQL 侧 `lower(col) = lower($1)` 归一
 *   （迁移 0053 的口径；JS 侧不预先小写化，理由见 0053 头注释里的 `İ`）。
 * `locale` 是发信语言的权威（`resolveMailLocale` 的入参，与登录验证码同一函数）。
 */
export async function findAccountForReset(pool, login) {
  const { rows } = await pool.query(
    `SELECT id, login, email, status, locale
       FROM users WHERE lower(login) = lower($1)`,
    [login],
  );
  return rows?.[0] ?? null;
}

/** 「这个账号现在能不能给它发码」的唯一判据（活跃 + 有邮箱）。 */
export function isResetTargetUsable(account) {
  if (!account || account.status !== 'active') return false;
  return typeof account.email === 'string' && account.email.trim() !== '';
}

/**
 * 写一枚验证码。返回 `{ id, codeHash, expiresAt }`（`codeHash` 交给 `invalidateOtherCodes` 定位新码）。
 * `resendCount` 由调用方给（同一账号的累计重发次数；首发传 0）。
 */
export async function createCode(
  pool,
  {
    userId,
    code,
    ttlSeconds = PASSWORD_RESET_DEFAULT_TTL_SECONDS,
    maxAttempts = PASSWORD_RESET_MAX_ATTEMPTS,
    resendCount = 0,
    ip = null,
    userAgent = null,
    pepper,
    now = new Date(),
  } = {},
) {
  const codeHash = hashCode(code, { userId, pepper });
  const expiresAt = new Date(new Date(now).getTime() + ttlSeconds * 1000);
  const res = await pool.query(
    `INSERT INTO password_reset_codes
       (user_id, code_hash, created_at, expires_at, max_attempts, resend_count, created_ip, created_ua)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id`,
    [userId, codeHash, now, expiresAt, maxAttempts, resendCount, ip, userAgent],
  );
  return { id: res.rows?.[0]?.id ?? null, codeHash, expiresAt };
}

/** 该账号下最新一条**未消费**的码（没有 = `not_found`）。 */
const SELECT_LATEST_UNCONSUMED = `SELECT id, code_hash, expires_at, attempts, max_attempts
    FROM password_reset_codes
   WHERE user_id = $1 AND consumed_at IS NULL
   ORDER BY created_at DESC, id DESC
   LIMIT 1`;

/**
 * 校验验证码（**只判不消费**；消费在 `completePasswordReset` 的那条原子 UPDATE 里）。
 * 返回 `{ok:true, codeHash}` 或 `{ok:false, reason}`：
 *   `not_found`（不存在/已消费）| `expired` | `mismatch` | `too_many_attempts`
 * HTTP 层把这四种**一律**映射成同一个 `401 password_reset_code_invalid`（与「账号不存在」同形），
 * 否则「码错」与「账号不存在」的差别就成了账号存在性探针。
 */
export async function verifyCode(pool, { userId, code, pepper, now = new Date() } = {}) {
  if (userId == null || userId === '') return { ok: false, reason: 'not_found' };
  const { rows } = await pool.query(SELECT_LATEST_UNCONSUMED, [userId]);
  const row = rows?.[0];
  if (!row) return { ok: false, reason: 'not_found' };

  const expiresAt = row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at);
  if (!(expiresAt.getTime() > new Date(now).getTime())) return { ok: false, reason: 'expired' };

  const attempts = Number(row.attempts ?? 0);
  const maxAttempts = Number(row.max_attempts ?? 0);
  if (!(attempts < maxAttempts)) {
    // 已用尽：顺手作废（幂等），别让这条码继续占着「最新未消费」的位置被反复探测。
    await pool.query(
      `UPDATE password_reset_codes SET consumed_at = $2 WHERE id = $1 AND consumed_at IS NULL`,
      [row.id, now],
    );
    return { ok: false, reason: 'too_many_attempts' };
  }

  const codeHash = hashCode(code, { userId, pepper });
  if (!safeEqualHex(codeHash, row.code_hash)) {
    // 码错：必须落 attempts；达到上限时同一条语句作废（否则第 6 次还能接着试）。
    await pool.query(
      `UPDATE password_reset_codes
           SET attempts = attempts + 1,
               consumed_at = CASE WHEN attempts + 1 >= max_attempts THEN $2 ELSE consumed_at END
         WHERE id = $1 AND consumed_at IS NULL`,
      [row.id, now],
    );
    return { ok: false, reason: 'mismatch' };
  }
  return { ok: true, codeHash };
}

/**
 * 按 id 精确作废**本次那一枚**码（#1034 #4：发信失败的回滚）。
 *
 * 为何需要它：重发时先 `createCode` 插新行再发信；若发信失败，新行仍在库里，而校验侧只认
 * 「最新一条未消费」⇒ 用户手上那封旧邮件里的码会被这枚**没送到**的新码遮蔽而失效。
 * 把本次这枚按 id 消费掉 ⇒ 先前仍有效的旧码重新成为「最新未消费」而恢复可用。
 *
 * 只按主键 `id` + `consumed_at IS NULL` 精确命中本次那一行（别误删同账号其它行）；幂等（已消费则无行可改）。
 * 与 `verifyCode` 里「尝试用尽」那条同形 SQL（复用同一条假库分支）。
 */
export async function discardCode(pool, { id, now = new Date() } = {}) {
  if (id == null) return { rowCount: 0 };
  const res = await pool.query(
    `UPDATE password_reset_codes SET consumed_at = $2 WHERE id = $1 AND consumed_at IS NULL`,
    [id, now],
  );
  return { rowCount: res.rowCount ?? res.rows?.length ?? 0 };
}

/**
 * 作废同一账号下**除新码之外**的所有未消费码（重发语义：旧码立即失效）。
 * `keepCodeHash` 必填：没有它就会把刚发出去的那枚也废掉（那是一个静默的「谁都重设不了」）。
 * 顺序契约与 `login-email-code.invalidateOtherCodes` 同族：**先插新码再作废旧码**，
 * 反过来若插入失败会留下「一枚可用码都没有」的死状态。
 */
export async function invalidateOtherCodes(pool, { userId, keepCodeHash, now = new Date() } = {}) {
  if (typeof keepCodeHash !== 'string' || keepCodeHash === '') {
    throw new Error('invalidateOtherCodes 需要 keepCodeHash（否则会把新码一起作废）');
  }
  await pool.query(
    `UPDATE password_reset_codes
        SET consumed_at = $2
      WHERE user_id = $1
        AND consumed_at IS NULL
        AND code_hash <> $3`,
    [userId, now, keepCodeHash],
  );
}

/**
 * **一个事务**里办完重设：① 原子消费码 → ② 换口令（并清 `must_change_password`）→
 * ③ 全量吊销该用户的会话 → ③b 作废该用户全部未消费的待决登录（`login_pending`）→ ④ 写审计。任一步失败 ⇒ `ROLLBACK`，库里一格不变。
 *
 * 三条不是随手凑的口径，每条都有理由：
 *   * **先消费再改口令**：消费那条 `UPDATE` 会给码行加行锁，并发/重放的第二个人 `rowCount = 0`
 *     ⇒ 立刻回滚。反过来先改口令再消费，两个并发请求都会把口令改成各自的值（后写赢），
 *     而第一个人手里的会话已经被第二次请求吊销了——症状是「改成功了但被踢下线」。
 *   * **`must_change_password = false`**：这枚新口令是**本人**设的（管理员重置才置 true），
 *     置 true 会把他直接送进受限会话门，等于逼他刚重设完又改一次。
 *   * **全量吊销会话**（`admin.resetUserPassword` 同口径）：旧口令泄露的场景里，
 *       拿旧口令登进来的副本必须当场失效；留任何一条会话都等于没重设。
 *   * **审计与写同事务**（严格写，不吞错）：审计写失败 ⇒ 回滚，不留「口令已换而账没记」。
 *
 * `audit` 形如 `{ actorId, action, target, details }`；`details` 由调用方保证不含口令/明文码。
 * 返回 `{ok:true, login, sessionsRevoked}` | `{ok:false, reason:'invalid'|'account_unavailable'}`
 * （两种失败在 HTTP 层**都**是同一个 `401 password_reset_code_invalid`，不区分）。
 */
export async function completePasswordReset(pool, {
  userId,
  codeHash,
  passwordHash,
  now = new Date(),
  audit = null,
} = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // ① 单次消费的原子闸：谓词一条都不许少（少一条就少一条防线，fake 按 SQL 文本跟着放宽）。
    const consumed = await client.query(
      `UPDATE password_reset_codes
           SET consumed_at = $2
         WHERE user_id = $1
           AND consumed_at IS NULL
           AND expires_at > $2
           AND code_hash = $3
           AND attempts < max_attempts
         RETURNING id`,
      [userId, now, codeHash],
    );
    if ((consumed.rowCount ?? consumed.rows?.length ?? 0) === 0) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'invalid' };
    }
    // ② 换口令。带上 `status = 'active'`：发码与用码之间账号可能被人停用，
    //    给停用账号换成能登录的口令是一个绕过管理动作的后门。
    //    #1087：版本号不再藏在本条 UPDATE 里，而是下一步走共用函数 `auth.bumpAuthEpoch`（三条口令变更链
    //    只有一份 bump 口径，不会「只有重设链会 bump」）。与 ②b / ③ / ④ 仍在**同一个事务**里，语义不变。
    const updated = await client.query(
      `UPDATE users
           SET password_hash = $2, must_change_password = false
         WHERE id = $1 AND status = 'active'
         RETURNING id, login`,
      [userId, passwordHash],
    );
    if (!updated.rows?.[0]) {
      await client.query('ROLLBACK');
      return { ok: false, reason: 'account_unavailable' };
    }
    // ②b #1087：同一事务里 bump `users.auth_epoch` **并**作废该用户全部未消费的 `login_pending`。
    //     bump 的作用：此刻正卡在「pending 已消费、会话未建」窗口里的那次登录（下面 ③ 那条
    //     `UPDATE login_pending WHERE used_at IS NULL` 命中不到它）随后那条条件 INSERT 会因版本已变而插不进去
    //     （见 auth.js#createSession）。与 password_hash / must_change_password 同一个事务，不新开事务。
    await auth.bumpAuthEpoch(client, userId, { now });
    // ③ 全量吊销（含本条都不留：重设者本来就没会话——他是被锁在门外的人）。
    const revoked = await client.query(
      `UPDATE login_sessions
           SET revoked_at = now()
         WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId],
    );
    // ③b 作废该用户全部**未消费**的待决登录（#1034 #3 提出，#1087 收进 ②b 的共用函数）：
    //    「用旧口令过了第一步、还没走完二因素」的那枚 `login_pending` 在重设后不能再换出会话。
    //    现在与 bump 同为一笔（`auth.bumpAuthEpoch` 里的那条 `UPDATE login_pending SET used_at = $2
    //    WHERE user_id = $1 AND used_at IS NULL`，口径与 `consumePendingToken` 同）——不在此处再写一遍。
    // ④ 审计（严格写：不 catch，失败就让上面的写一起回滚）。
    if (audit) {
      await client.query(
        `INSERT INTO audit_log (actor_id, action, target, details) VALUES ($1, $2, $3, $4)`,
        [audit.actorId ?? null, audit.action, audit.target ?? null, JSON.stringify(audit.details ?? {})],
      );
    }
    await client.query('COMMIT');
    return {
      ok: true,
      login: updated.rows[0].login,
      sessionsRevoked: revoked.rowCount ?? revoked.rows?.length ?? 0,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release?.();
  }
}
