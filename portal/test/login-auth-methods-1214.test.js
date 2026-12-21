// 单测：issue #1214 片 1a —— 登录认证「三开关」的后端地基（合取判据 + 落库地基）。
//
// 这一片只做地基，**不碰 HTTP 接线 / 前端 / 文档**。判据：
//   A. `requiredFactors`：三个可独立勾选的方式（密码 / 邮箱码 / TOTP）**合取**——
//      勾选的每一项都必须通过；口令不勾即免口令登录（`passwordless`）。
//      「可用性」运行时算（绑没绑密钥 / 有没有邮箱），不存快照。
//   B. `authenticate`：多读 `password_login_enabled` / `auth_policy_epoch`，
//      返回 `passwordLoginEnabled`（**缺键按 true**）/ `authPolicyEpoch`（缺键按 0）。
//   C. `recordVerifiedFactor`：**单条原子 UPDATE** 把已通过的因素并进 `login_pending.verified_factors`
//      （逗号分隔、去重、只对未消费且未过期的行生效）；过期/已消费 ⇒ null。
//   D. `createSession`：`expectedAuthPolicyEpoch` 给了就并进那条条件 INSERT 的谓词
//      （版本号对不上 ⇒ 命中 0 行 ⇒ null）；不传时行为逐字不变。
//
// 隔离约定（docs/testing.md §2.1）：注入内存 fake pool，不碰真实 DB / docker。
// fake 红线：**按 SQL 说的做** —— 列/SQL 文本里没写就不回、就不判，
// 产品代码漏列或漏谓词 ⇒ 这里拿不到/照过 ⇒ 用例会红，而不是被 fake 好心兼平成假绿。
import test from 'node:test';
import assert from 'node:assert/strict';

import * as auth from '../src/auth.js';
import { requiredFactors } from '../src/login-email-code.js';
import { FakePool } from './fake-pool.js';

const PASSWORD = 'correct horse battery staple';
let passwordHashCache = null;
async function passwordHash() {
  if (!passwordHashCache) passwordHashCache = await auth.hashPassword(PASSWORD);
  return passwordHashCache;
}

const USER_ID = 'c0000000-0000-4000-8000-000000000121';

/** 建一个「库里」的用户行（默认值与迁移 0063 一致：password_login_enabled = true、auth_policy_epoch = 0）。 */
function userRow(over = {}) {
  return {
    id: USER_ID, login: 'alice', display_name: 'Alice',
    email: 'alice@example.test', role: 'fde', fde_name: 'alice',
    auth_source: 'local', status: 'active', created_at: new Date('2026-11-01T00:00:00Z'),
    password_hash: null, totp_secret: null, last_totp_step: null,
    mail_otp_enabled: false, file_upload_enabled: false, totp_login_enabled: true,
    password_login_enabled: true, auth_epoch: 0, auth_policy_epoch: 0,
    ...over,
  };
}

// ---------------------------------------------------------------------------
// A. requiredFactors：合取判据（纯函数）
// ---------------------------------------------------------------------------
test('requiredFactors：8 种勾选组合 —— factors 按固定顺序、passwordless = 口令没被勾上', () => {
  // 三个开关的「勾上」：password ↔ passwordLoginEnabled、email_code ↔ mailOtpEnabled、
  // totp ↔ hasTotpEnrollment（+ totpLoginEnabled 没被关掉）。
  const table = [
    // [password, emailCode, totp, 期望 factors, 期望 passwordless]
    [true, false, false, ['password'], false],
    [true, true, false, ['password', 'email_code'], false],
    [true, false, true, ['password', 'totp'], false],
    [true, true, true, ['password', 'email_code', 'totp'], false],
    [false, true, false, ['email_code'], true],
    [false, false, true, ['totp'], true],
    [false, true, true, ['email_code', 'totp'], true],
    [false, false, false, [], true],
  ];
  for (const [password, emailCode, totp, factors, passwordless] of table) {
    const got = requiredFactors({
      passwordLoginEnabled: password,
      mailOtpEnabled: emailCode,
      hasTotpEnrollment: totp,
      totpLoginEnabled: true,
      email: 'alice@example.test',
    });
    assert.deepEqual(got, { factors, passwordless },
      `组合 password=${password} emailCode=${emailCode} totp=${totp} ⇒ ${JSON.stringify(factors)}`);
    assert.equal(got.passwordless, !got.factors.includes('password'),
      'passwordless 恒等于「factors 里不含 password」（不是另算的一位）');
  }
});

test('requiredFactors：factors 顺序固定（与入参顺序/键序无关）', () => {
  // 反着传键序：结果顺序仍必须是 password → email_code → totp。
  const got = requiredFactors({
    email: 'alice@example.test',
    totpLoginEnabled: true,
    mailOtpEnabled: true,
    hasTotpEnrollment: true,
    passwordLoginEnabled: true,
  });
  assert.deepEqual(got.factors, ['password', 'email_code', 'totp'], '固定顺序');
});

test('requiredFactors：可用性运行时算 —— 没邮箱不算 email_code、关掉 TOTP 登录不算 totp', () => {
  // 勾了邮件码但没有邮箱 ⇒ 这条路走不通 ⇒ 不算「勾上了」（否则会变成「都过了」的假象）。
  assert.deepEqual(
    requiredFactors({
      passwordLoginEnabled: false, mailOtpEnabled: true, hasTotpEnrollment: false,
      totpLoginEnabled: true, email: '',
    }),
    { factors: [], passwordless: true },
    '没有邮箱 ⇒ email_code 不是有效因素',
  );
  assert.deepEqual(
    requiredFactors({
      passwordLoginEnabled: false, mailOtpEnabled: true, hasTotpEnrollment: false,
      totpLoginEnabled: true, email: '   ',
    }),
    { factors: [], passwordless: true },
    '空白邮箱同「未登记」',
  );
  assert.deepEqual(
    requiredFactors({
      passwordLoginEnabled: false, mailOtpEnabled: false, hasTotpEnrollment: true,
      totpLoginEnabled: true, email: null,
    }),
    { factors: ['totp'], passwordless: true },
    '没邮箱不影响 TOTP 那一项',
  );
  // 绑过密钥但「登录不允许用 TOTP」（迁移 0030 的 per-user 开关关掉）⇒ totp 不算。
  assert.deepEqual(
    requiredFactors({
      passwordLoginEnabled: true, mailOtpEnabled: false, hasTotpEnrollment: true,
      totpLoginEnabled: false, email: 'alice@example.test',
    }),
    { factors: ['password'], passwordless: false },
    'totpLoginEnabled=false ⇒ totp 不是有效因素（密钥留着也走不通）',
  );
});

test('requiredFactors：缺参/缺键的默认方向（口令与 TOTP 登录都按 true、邮箱码按 false）', () => {
  // 两个「缺键按 true」的位与各自迁移的列默认值一致（0063 password_login_enabled / 0030 totp_login_enabled）。
  assert.deepEqual(requiredFactors(), { factors: ['password'], passwordless: false },
    '空入参 ⇒ passwordLoginEnabled 缺省 true、另两项缺省关');
  assert.deepEqual(requiredFactors({ passwordLoginEnabled: undefined, hasTotpEnrollment: true }),
    { factors: ['password', 'totp'], passwordless: false },
    '显式 undefined 也回落到缺省 true（不是 false）');
  assert.deepEqual(requiredFactors({ mailOtpEnabled: true, email: 'alice@example.test' }),
    { factors: ['password', 'email_code'], passwordless: false },
    'mailOtpEnabled 缺省（不是 true）⇒ 只有勾了才算');
  // 只有 passwordLoginEnabled === true 才算勾上：truthy 但不等于 true 的值一律不算。
  assert.deepEqual(requiredFactors({ passwordLoginEnabled: 1 }), { factors: [], passwordless: true },
    'passwordLoginEnabled 用 === true 判（与 mailOtpEnabled 同口径），非布尔值不算勾上');
});
