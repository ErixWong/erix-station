// 登录第二因素「邮箱验证码」的纯业务层（issue #449 后端切片 M1）。
//
// 边界（刻意收窄，便于单测与变异）：
//   * **不发邮件**——发信走 `ctx.mailer`（`portal/src/mailer.js`），本模块只产出/校验码；
//   * **不读 `process.env`**——配置由 `config.js` 注入（`loginEmailCode` 段）；
//   * **不碰 HTTP**——`now` / `random` 可注入 ⇒ 过期与重发冷却不需要 sleep、不需要真 SMTP。
//
// 表：`login_email_codes`（迁移 `deploy/migrations/0026-login-email-codes.sql`）。
// 一行一枚码；同一 pending 下「最新一条未消费」才是当前有效码（重发 = 插新行 + 作废旧行）。
//
// 口径（docs/api/portal.md §2.3a/§2.3b）：
//   * 码 = 6 位数字（`crypto.randomInt(0, 1_000_000)` 左补零），TTL 600s，单 pending 最多 5 次校验尝试；
//   * 只存 `sha256(code)`；比对用 `timingSafeEqual`（等长 hex buffer，长度不等先返回 false）；
//   * 校验成功是**一条** `UPDATE … WHERE consumed_at IS NULL AND expires_at > $now AND code_hash = $h
//     AND attempts < max_attempts … RETURNING id` ⇒ 并发/重放只会有一次成功；
//   * 码错 = `attempts + 1`（达到上限同时 `consumed_at = now` 作废），**pending 不失效**（用户可继续试）；
//   * 重发冷却 60s、单 pending 最多 3 次重发，都由本模块给出判据（HTTP 层只做映射）。

import crypto from 'node:crypto';

export const EMAIL_CODE_LENGTH = 6;
export const EMAIL_CODE_MODULUS = 1_000_000;

/**
 * 生成 6 位数字验证码（左补零）。`random` 可注入（测试用固定序列；签名同 `crypto.randomInt(max)`）。
 */
export function generateEmailCode({ random } = {}) {
  const draw = typeof random === 'function' ? random : (max) => crypto.randomInt(0, max);
  const n = draw(EMAIL_CODE_MODULUS);
  if (!Number.isInteger(n) || n < 0 || n >= EMAIL_CODE_MODULUS) {
    // 编程错误（注入的 random 违约）：宁可炸，也不要悄悄发出一枚「000000」。
    throw new RangeError(`random(${EMAIL_CODE_MODULUS}) 必须返回 [0, ${EMAIL_CODE_MODULUS}) 内的整数，收到 ${n}`);
  }
  return String(n).padStart(EMAIL_CODE_LENGTH, '0');
}

/** `sha256(code)` hex —— 与 `auth.hashToken` 同一写法（同一份 crypto 口径，不引入第二套哈希）。 */
export function hashEmailCode(code) {
  return crypto.createHash('sha256').update(String(code)).digest('hex');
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
 * 写一枚验证码。返回 `{ id, codeHash, expiresAt }`（`id` 供重发时「作废旧码但保留新码」定位）。
 * `resendCount` 由 `recordResend` 给出（同一 pending 的累计重发次数）。
 */
export async function createEmailCode(
  pool,
  {
    pendingTokenHash,
    code,
    ttlSeconds = 600,
    maxAttempts = 5,
    resendCount = 0,
    ip = null,
    userAgent = null,
    now = new Date(),
  } = {},
) {
  const codeHash = hashEmailCode(code);
  const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
  const res = await pool.query(
    `INSERT INTO login_email_codes
       (pending_token_hash, code_hash, created_at, expires_at, max_attempts, resend_count, created_ip, created_ua)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id`,
    [pendingTokenHash, codeHash, now, expiresAt, maxAttempts, resendCount, ip, userAgent],
  );
  return { id: res.rows?.[0]?.id ?? null, codeHash, expiresAt };
}

/** 该 pending 下最新一条**未消费**的码（没有 = `not_found`）。 */
const SELECT_LATEST_UNCONSUMED = `SELECT id, code_hash, expires_at, attempts, max_attempts
   FROM login_email_codes
  WHERE pending_token_hash = $1 AND consumed_at IS NULL
  ORDER BY created_at DESC, id DESC
  LIMIT 1`;

/**
 * 校验验证码。返回 `{ok:true}` 或 `{ok:false, reason}`：
 *   `not_found`（不存在/已消费/并发重放）| `expired` | `mismatch` | `too_many_attempts`
 * HTTP 层把前三种与 `too_many_attempts` 一律映射成 `401 email_code_invalid`（不区分，防探测），
 * 只是 `too_many_attempts` 的 message 会说明「要重走第一步」。
 */
export async function verifyEmailCode(pool, { pendingTokenHash, code, now = new Date() } = {}) {
  if (typeof pendingTokenHash !== 'string' || pendingTokenHash === '') return { ok: false, reason: 'not_found' };
  const { rows } = await pool.query(SELECT_LATEST_UNCONSUMED, [pendingTokenHash]);
  const row = rows?.[0];
  if (!row) return { ok: false, reason: 'not_found' };

  const expiresAt = row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at);
  if (!(expiresAt.getTime() > now.getTime())) return { ok: false, reason: 'expired' };

  const attempts = Number(row.attempts ?? 0);
  const maxAttempts = Number(row.max_attempts ?? 0);
  if (!(attempts < maxAttempts)) {
    // 已经用尽：顺手作废（幂等），别让这条码继续占着「最新未消费」的位置被反复探测。
    await pool.query(
      `UPDATE login_email_codes SET consumed_at = $2 WHERE id = $1 AND consumed_at IS NULL`,
      [row.id, now],
    );
    return { ok: false, reason: 'too_many_attempts' };
  }

  const expected = hashEmailCode(code);
  if (!safeEqualHex(expected, row.code_hash)) {
    // 码错：必须落 attempts；达到上限时同一条语句作废（否则第 6 次还能接着试）。
    await pool.query(
      `UPDATE login_email_codes
          SET attempts = attempts + 1,
              consumed_at = CASE WHEN attempts + 1 >= max_attempts THEN $2 ELSE consumed_at END
        WHERE id = $1 AND consumed_at IS NULL`,
      [row.id, now],
    );
    return { ok: false, reason: 'mismatch' };
  }

  // 成功：单条原子消费（并发/重放只有一个能占到；`rowCount === 0` ⇒ 已被人消费/过期）。
  const upd = await pool.query(
    `UPDATE login_email_codes
        SET consumed_at = $2
      WHERE pending_token_hash = $1
        AND consumed_at IS NULL
        AND expires_at > $2
        AND code_hash = $3
        AND attempts < max_attempts
      RETURNING id`,
    [pendingTokenHash, now, expected],
  );
  const affected = upd.rowCount ?? upd.rows?.length ?? 0;
  if (affected === 0) return { ok: false, reason: 'not_found' };
  return { ok: true };
}

/**
 * 重发闸门（冷却 + 次数上限）。**只读判据 + 给出下一次的 `resendCount`**；写动作留给调用方
 * （先 `createEmailCode` 插新码，再 `invalidateOtherCodes` 作废旧码——先插后废保证「插失败」不会留下
 * 「一枚可用码都没有」的死状态；而校验只认最新未消费一条，所以这段窗口里旧码本来也不会被接受）。
 *
 * 返回：`{ok:true, resendCount, nextAllowedAt}` |
 *       `{ok:false, reason:'cooldown'|'max_resends', retryAfterSeconds}`。
 *
 * **该 pending 下一条码行都没有 ⇒ `{ok:true, resendCount:0}`**（评审返修 ①）：这不是 401，而是
 * 「首次发信失败后的重试」——`handleEmailCodeRequired` 现在是「发信成功后才插码行」，发信失败时
 * 库里就是零行；把这里当 401 会把「点重试」直接堵死。pending 的有效性由 `findPendingUser` 判过。
 */
export async function recordResend(
  pool,
  { pendingTokenHash, cooldownSeconds = 60, maxResends = 3, now = new Date() } = {},
) {
  const { rows } = await pool.query(
    `SELECT id, resend_count, created_at
       FROM login_email_codes
      WHERE pending_token_hash = $1
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    [pendingTokenHash],
  );
  const row = rows?.[0];
  // 零行 = 首次发信失败后的重试（见上方返回口径）：没有冷却起点、也没有历史重发次数。
  if (!row) return { ok: true, resendCount: 0, nextAllowedAt: new Date(now.getTime() + cooldownSeconds * 1000) };

  const createdAt = row.created_at instanceof Date ? row.created_at : new Date(row.created_at);
  const elapsedSeconds = (now.getTime() - createdAt.getTime()) / 1000;
  if (elapsedSeconds < cooldownSeconds) {
    return {
      ok: false,
      reason: 'cooldown',
      retryAfterSeconds: Math.max(1, Math.ceil(cooldownSeconds - elapsedSeconds)),
    };
  }

  const resendCount = Number(row.resend_count ?? 0);
  if (resendCount >= maxResends) {
    // 没有「再等一会儿就好了」的语义：次数用尽只能重走第一步（重试时间给 0，handler 仍会发 Retry-After 头）。
    return { ok: false, reason: 'max_resends', retryAfterSeconds: 0 };
  }

  return {
    ok: true,
    resendCount: resendCount + 1,
    nextAllowedAt: new Date(now.getTime() + cooldownSeconds * 1000),
  };
}

/**
 * 作废同一 pending 下**除新码之外**的所有未消费码（重发语义：旧码立即失效）。
 * `keepCodeHash` 必填：没有它就会把刚发出去的那枚也废掉（那是一个静默的「谁都登不进去」）。
 */
export async function invalidateOtherCodes(pool, { pendingTokenHash, keepCodeHash, now = new Date() } = {}) {
  if (typeof keepCodeHash !== 'string' || keepCodeHash === '') {
    throw new Error('invalidateOtherCodes 需要 keepCodeHash（否则会把新码一起作废）');
  }
  await pool.query(
    `UPDATE login_email_codes
        SET consumed_at = $2
      WHERE pending_token_hash = $1
        AND consumed_at IS NULL
        AND code_hash <> $3`,
    [pendingTokenHash, now, keepCodeHash],
  );
}

/**
 * #737 口令步发信幂等的读侧：同一账号在窗口内已有「未消费且未过期」的码 ⇒ 返回最新一枚（可复用），
 * 否则 `null`。
 *
 * 为什么不按 pending 查而按 user_id JOIN：每次口令步都新建 pending，重复重试落在**不同** pending 上，
 * 只有账号维度才能看见上一次发出去的码。**不加 `p.used_at` 谓词**：pending 被用过时它的码必然已被
 * 消费，`c.consumed_at IS NULL` 就够（多一个谓词只是多一处会漏的地方）。
 *
 * 返回 `{ id, codeHash, createdAt, expiresAt, attempts, maxAttempts } | null` —— 刻意**没有明文**：
 * 库里只有 `sha256(code)`，而校验侧比的是 `code_hash = sha256(输入)` ⇒ 复用只需复制哈希字面值。
 */
export async function findReusableCode(pool, { userId, windowSeconds, now = new Date() } = {}) {
  const { rows } = await pool.query(
    `SELECT c.id, c.code_hash, c.created_at, c.expires_at, c.attempts, c.max_attempts
       FROM login_email_codes c
       JOIN login_pending p ON p.token_hash = c.pending_token_hash
      WHERE p.user_id = $1
        AND c.consumed_at IS NULL
        AND c.expires_at > $2
        AND c.created_at > $2 - make_interval(secs => $3::int)
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT 1`,
    [userId, now, windowSeconds],
  );
  const row = rows?.[0];
  if (!row) return null;
  return {
    id: row.id,
    codeHash: row.code_hash,
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
    expiresAt: row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at),
    attempts: Number(row.attempts ?? 0),
    maxAttempts: Number(row.max_attempts ?? 0),
  };
}

/**
 * #737 写侧：把已发出的那枚码**挂到本次新建的 pending** 上——插一行 `code_hash` 逐字复制的新码行，
 * 再把旧行作废（一枚码同一时刻只服务一个 pending ⇒ 校验侧「最新未消费」无歧义，`invalidateOtherCodes`
 * 的 `code_hash <> $keep` 判据也不留二义）。
 *
 * 三个「随码走」的字面值：`code_hash`（旧邮件里的明文码才能在新 pending 上过 §2.3a）、
 * `expires_at`（**不续命**：反复口令步重试不许把码的寿命无限延长）、`attempts`（尝试预算跟码走
 * 不跟 pending 走，复用不刷新预算）；`max_attempts` 与 `attempts` 成对，同样从 `from` 复制，
 * 入参 `maxAttempts`/`ttlSeconds` 只是与 `createEmailCode` 调用形状对称的兜底。
 *
 * **顺序不许倒**（与 `handleEmailCodeRequired` 的「先插后废」契约同族）：先 `INSERT` 到新 pending、
 * 成功后才作废旧行——反过来若插入失败，会留下「一枚可用码都没有」的死状态。
 */
export async function adoptEmailCode(
  pool,
  {
    pendingTokenHash,
    from,
    ttlSeconds = 600,
    maxAttempts = 5,
    resendCount = 0,
    ip = null,
    userAgent = null,
    now = new Date(),
  } = {},
) {
  void ttlSeconds; // 复用不续命：expires_at 用 from.expiresAt 字面值（参数只为调用形状对称）。
  const res = await pool.query(
    `INSERT INTO login_email_codes
       (pending_token_hash, code_hash, created_at, expires_at, attempts, max_attempts, resend_count, created_ip, created_ua)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      pendingTokenHash,
      from.codeHash,
      now,
      from.expiresAt,
      Number(from.attempts ?? 0),
      Number(from.maxAttempts ?? maxAttempts),
      resendCount,
      ip,
      userAgent,
    ],
  );
  await pool.query(
    `UPDATE login_email_codes SET consumed_at = $2 WHERE id = $1 AND consumed_at IS NULL`,
    [from.id, now],
  );
  return { id: res.rows?.[0]?.id ?? null, codeHash: from.codeHash, expiresAt: from.expiresAt };
}

/**
 * 第二因素选择规则（纯函数，HTTP 层唯一的判据来源）。五分支：
 *   `second_factor_choice`             允许 TOTP + 允许邮件码 + 有邮箱 ⇒ **TOTP 或 邮箱码任一通过**
 *                                      （issue #449 二选一：不清 TOTP 配置，两者并存）
 *   `totp_required`                    允许 TOTP 的其余情况（邮件码关 / 没邮箱）——现状一字不改
 *   `email_code_required`              允许邮件码 + 有邮箱（**与 TOTP 绑没绑无关**，见下）
 *   `email_not_registered`             允许邮件码 + **无邮箱** ⇒ 409，绝不静默退回口令
 *   `password_direct_no_second_factor` 两条都不允许（默认形态）⇒ 口令直通（审计 method 标明没有第二因素）
 *
 * ⚠ feat-261110-02 新增了一维：`hasTotpEnrollment`（**绑过密钥**）与 `totpLoginEnabled`
 * （**登录允许用它**，迁移 0030）是两件事。此前二者是同一位，于是「密钥留着、但登录只走邮箱码」
 * 在界面上根本表达不出来（要嘛重绑、要嘛删密钥）。现在：
 *   绑了 + 允许 + 邮件码开 ⇒ `second_factor_choice`；绑了 + 允许 + 邮件码关 ⇒ `totp_required`；
 *   **绑了 + 不允许 + 邮件码开 ⇒ `email_code_required`（密钥原样保留，登录不碰它）**；
 *   绑了 + 不允许 + 邮件码关 ⇒ `password_direct_no_second_factor`（只剩口令，管理台会红字警告）。
 * `totpLoginEnabled` **缺参/缺键按 true**：迁移 0030 的列默认 true，「没读到」= 「没人关过」，
 * 存量 TOTP 用户必须照旧能用 TOTP（漏传这一维的旧调用也保持现状语义）。
 */
export function chooseSecondFactor({ hasTotpEnrollment, totpLoginEnabled = true, mailOtpEnabled, email } = {}) {
  const hasEmail = typeof email === 'string' && email.trim() !== '';
  // 「TOTP 这一条到底走不走得通」= 有密钥 **且** 管理员没关掉它。关掉**不清密钥**（`totp_secret` 一字不动），
  // 所以这一位随时可以再打开，重绑/重置的语义也不受影响。
  const totpUsable = hasTotpEnrollment === true && totpLoginEnabled !== false;
  // ①（#449 二选一）TOTP 可用 **且** 邮件码允许 **且** 有邮箱 ⇒ 给两条路。**必须排在 ② 之前**：
  //    否则已绑 TOTP 的账号打开 `mail_otp_enabled` 仍是死开关（界面显示已启用、实际永不发码）。
  //    「TOTP 可用但没邮箱」不在这条（走 ②）：绝不能因为缺邮箱把已绑 TOTP 的人挡在门外。
  if (totpUsable && mailOtpEnabled === true && hasEmail) return 'second_factor_choice';
  // ② TOTP 兜底：可用且拿不出「第二条路」就一定走它（per-user 邮件开关不影响这条）。
  if (totpUsable) return 'totp_required';
  // ③ per-user 邮件码开关（迁移 0028，管理员在 Edit → 二次验证 里设，默认 false = 不允许）。
  //    **这是唯一的「用不用邮件码」判据**（2026-11-06 用户拍板）：全局 `transport` 只是 SMTP 连接配置，
  //    不再是功能闸。原来的 `mailEnabled` 一票否决会让这个开关变成死光纤 —— 管理员打开它、
  //    界面显示已启用、而实际永远走口令直通，没有任何信号。
  //    ⚠ 走到这里**不再问 TOTP 绑没绑**：上面那条 `totpUsable` 已经把「绑了但不允许」分流到这里，
  //    这正是本单要能表达的那一格（密钥在、登录不用）。
  if (mailOtpEnabled !== true) return 'password_direct_no_second_factor';
  if (hasEmail) return 'email_code_required';
  // ④ 允许了邮件码却没有邮箱：保存时已被 admin.js 的交叉防护拒掉；走到这里说明是历史数据 / 带外改库。
  return 'email_not_registered';
}

/**
 * 三开关模型（issue #1214 片 1a）：**合取**的认证方式判据——管理员勾选的每一项都必须通过。
 *
 * 输入（全部来自 `authenticate` 那一行读到的运行时事实，**不存快照**）：
 *   `passwordLoginEnabled`  用户开关（迁移 0063），缺键按 true（列默认 true = 没被谁关掉过）；
 *   `hasTotpEnrollment`     绑过 TOTP 密钥（`totp_secret` 非空）；
 *   `totpLoginEnabled`      「登录允许用 TOTP」（迁移 0030），缺键/缺参按 true（同上）；
 *   `mailOtpEnabled`        per-user「邮件验证码」开关（迁移 0028），`=== true` 才算开；
 *   `email`                 账号邮箱；空串 / 非字符串一律按「未登记」。
 *
 * 为什么「运行时算、不存快照」：勾选只是一组开关，**当下可用**取决于绑没绑密钥 / 有没有邮箱 /
 * 用户是否还在——把算出来的结果存进库里，密钥被删或邮箱被清之后那份快照就变成一枚死掉的通行证。
 * 所以每次登录都用当刻的事实重算（`requiredFactors` 是纯函数，便于穷举组合的单测）。
 *
 * 返回 `{ factors, passwordless }`：
 *   * `factors` 按**固定顺序** `['password', 'email_code', 'totp']` 取出有效的那些——固定顺序是为了让
 *     调用方（`login_pending.verified_factors` 的合并去重、审计里的 method 串）不必依赖入参顺序；
 *   * `passwordless = factors 里不含 'password'`：口令不勾即免口令登录（前提：另两项至少勾一项，
 *     否则 `factors` 为空 —— 那是「一个方式都过不了」的死配置，由调用方按配置错误拒登，不是放行）。
 *
 * ⚠ `chooseSecondFactor`（上面那条「口令恒开 + 第二因素二选一」）**保留不动**：片 1a 只加新地基，
 *   接线与拆除在片 1b。
 */
export function requiredFactors(
  { passwordLoginEnabled = true, hasTotpEnrollment, totpLoginEnabled = true, mailOtpEnabled, email } = {},
) {
  // 有效因素逐条判：
  //   password   = 开关为 true（缺键/缺参按 true，理由同 `totpLoginEnabled`：列默认 true）
  //   email_code = 开关为 true **且** 有邮箱（没邮箱的邮件码是不可用的路，不能算「勾上了」）
  //   totp       = 绑过密钥 **且** 登录允许用 TOTP（与 `chooseSecondFactor` 的 `totpUsable` 同口径）
  const hasEmail = typeof email === 'string' && email.trim() !== '';
  const password = passwordLoginEnabled === true;
  const emailCode = mailOtpEnabled === true && hasEmail;
  const totp = hasTotpEnrollment === true && totpLoginEnabled !== false;
  const factors = [];
  if (password) factors.push('password');
  if (emailCode) factors.push('email_code');
  if (totp) factors.push('totp');
  return { factors, passwordless: !factors.includes('password') };
}
