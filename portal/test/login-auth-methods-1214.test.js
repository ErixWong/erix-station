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

// ---------------------------------------------------------------------------
// B. authenticate：多读 `password_login_enabled` / `auth_policy_epoch`
// ---------------------------------------------------------------------------
test('authenticate：返回 passwordLoginEnabled 与 authPolicyEpoch，既有字段一字不动', async () => {
  const pool = new FakePool({
    users: [userRow({
      password_hash: await passwordHash(),
      password_login_enabled: false,
      auth_policy_epoch: 3,
      auth_epoch: 5,
    })],
  });
  const r = await auth.authenticate(pool, 'alice', PASSWORD);
  assert.equal(r.ok, true);
  assert.equal(r.passwordLoginEnabled, false, 'password_login_enabled=false 要如实带出来（免口令登录的判据）');
  assert.equal(r.authPolicyEpoch, 3, 'auth_policy_epoch 数值化带出（与 authEpoch 同口径）');
  // 既有字段（本片不得改口径）
  assert.equal(r.authEpoch, 5, '既有字段 authEpoch 不动');
  assert.equal(r.mailOtpEnabled, false, '既有字段 mailOtpEnabled 不动');
  assert.equal(r.totpLoginEnabled, true, '既有字段 totpLoginEnabled 不动（缺键按 true）');
  assert.equal(r.email, 'alice@example.test', '既有字段 email 不动');
  assert.equal(r.mustChangePassword, false);
  assert.equal(r.user.login, 'alice');
  // user DTO 不下发这两个新判定输入（同 mailOtpEnabled / totpLoginEnabled 的口径）
  assert.equal(Object.hasOwn(r.user, 'passwordLoginEnabled'), false, 'user DTO 不含 passwordLoginEnabled');
  assert.equal(Object.hasOwn(r.user, 'authPolicyEpoch'), false, 'user DTO 不含 authPolicyEpoch');
});

test('authenticate：新列缺失（旧驱动/漏选列）⇒ passwordLoginEnabled 按 true、authPolicyEpoch 按 0', async () => {
  // 种子行**刻意没有** password_login_enabled / auth_policy_epoch 两个键：fake 按 SQL 的列清单投影，
  // 产品若漏补这两列，用例走的就是这条路径 ⇒ 正确方向是「没读到 = 没被谁关过 / 策略没改过」。
  const row = userRow({ password_hash: await passwordHash() });
  delete row.password_login_enabled;
  delete row.auth_policy_epoch;
  const pool = new FakePool({ users: [row] });
  const r = await auth.authenticate(pool, 'alice', PASSWORD);
  assert.equal(r.ok, true);
  assert.equal(r.passwordLoginEnabled, true, '缺键按 true（写成 === true 会把所有人打成免口令登录）');
  assert.equal(r.authPolicyEpoch, 0, '缺键按 0（与「策略从未被改过」同义，条件插入照旧命中）');
});

test('authenticate：password_login_enabled 非布尔/为 null ⇒ 仍按「没被关掉」的 true 处理', async () => {
  const pool = new FakePool({
    users: [userRow({ password_hash: await passwordHash(), password_login_enabled: null, auth_policy_epoch: '4' })],
  });
  const r = await auth.authenticate(pool, 'alice', PASSWORD);
  assert.equal(r.ok, true);
  assert.equal(r.passwordLoginEnabled, true, '只有 === false 才算关掉');
  assert.equal(r.authPolicyEpoch, 4, '数值化（驱动可能把 bigint 回成字符串）');
});

// ---------------------------------------------------------------------------
// E. createPendingToken / consumePendingToken：`auth_policy_epoch` 与 `verified_factors` 的携带
// ---------------------------------------------------------------------------
test('createPendingToken：给了 authPolicyEpoch 就写进 pending 行；没给就按用户当前值（与 auth_epoch 同一口径）', async () => {
  const user = userRow({ auth_epoch: 2, auth_policy_epoch: 9 });
  const pool = new FakePool({ users: [user] });
  // ① 给了：落参数值（不是用户当下的 9）
  const a = await auth.createPendingToken(pool, USER_ID, { authEpoch: 2, authPolicyEpoch: 1 });
  assert.equal(pool.pending[0].auth_epoch, 2, 'auth_epoch 照旧由参数携带');
  assert.equal(pool.pending[0].auth_policy_epoch, 1, 'auth_policy_epoch 由参数携带（第一步读到的那一版）');
  assert.equal(a.tokenHash.length > 0, true);
  // ② 没给：回退成子查询（现读用户当前值）——既有调用点行为不变
  await auth.createPendingToken(pool, USER_ID, {});
  assert.equal(pool.pending[1].auth_epoch, 2, '没给 authEpoch ⇒ 子查询取用户当前值');
  assert.equal(pool.pending[1].auth_policy_epoch, 9, '没给 authPolicyEpoch ⇒ 子查询取用户当前值');
  // ③ 只给 policy 不给 epoch：两个版本号各自独立决定「参数还是子查询」，且参数编号不能错位
  await auth.createPendingToken(pool, USER_ID, { authPolicyEpoch: 6 });
  assert.equal(pool.pending[2].auth_epoch, 2, 'epoch 走子查询');
  assert.equal(pool.pending[2].auth_policy_epoch, 6, 'policy 走参数 $7（编号接在 $6 之后，不能跳号）');
});

test('consumePendingToken：additive 带出 verifiedFactors（数组）与 authPolicyEpoch', async () => {
  const pool = new FakePool({ users: [userRow({ auth_epoch: 2, auth_policy_epoch: 7 })] });
  const { token } = await auth.createPendingToken(pool, USER_ID, { authEpoch: 2, authPolicyEpoch: 7 });
  const consumed = await auth.consumePendingToken(pool, token);
  assert.deepEqual(consumed, { userId: USER_ID, authEpoch: 2, verifiedFactors: [], authPolicyEpoch: 7 },
    '空 verified_factors ⇒ 空数组；两个版本号照旧带回');
  assert.equal(await auth.consumePendingToken(pool, token), null, '单次消费语义不变（第二遍 null）');
});

// ---------------------------------------------------------------------------
// C. recordVerifiedFactor：单条原子 UPDATE 合并去重
// ---------------------------------------------------------------------------
test('recordVerifiedFactor：合并、去重、按追加顺序；返回 user_id/两版号', async () => {
  const pool = new FakePool({ users: [userRow({ auth_epoch: 4, auth_policy_epoch: 8 })] });
  const { token, tokenHash } = await auth.createPendingToken(pool, USER_ID, { authEpoch: 4, authPolicyEpoch: 8 });

  const first = await auth.recordVerifiedFactor(pool, tokenHash, 'password');
  assert.deepEqual(first, {
    userId: USER_ID, verifiedFactors: ['password'], authEpoch: 4, authPolicyEpoch: 8,
  }, '第一项：空串 ⇒ 直接落这一项（不带前导逗号）');
  assert.equal(pool.pending[0].verified_factors, 'password', '库里就是一个逗号分隔的文本列');

  const second = await auth.recordVerifiedFactor(pool, tokenHash, 'totp');
  assert.deepEqual(second.verifiedFactors, ['password', 'totp'], '第二项追加在后');
  assert.equal(pool.pending[0].verified_factors, 'password,totp');

  // 去重：同一因素记两次不得变成 `password,totp,password`
  const again = await auth.recordVerifiedFactor(pool, tokenHash, 'password');
  assert.deepEqual(again.verifiedFactors, ['password', 'totp'], '同一因素不重复追加（去重在 SQL 里）');
  assert.equal(pool.pending[0].verified_factors, 'password,totp', '库里的文本列也不得留下重复项');

  // pending 未被消费、未被改写别的列
  assert.equal(pool.pending[0].used_at, null, 'recordVerifiedFactor 不消费 pending（消费仍归 consumePendingToken）');
});

test('recordVerifiedFactor：过期 / 已消费 / 不存在的 token ⇒ null（且不改库）', async () => {
  const pool = new FakePool({ users: [userRow()] });
  // 过期：ttl 为负 ⇒ expires_at 在过去
  const expired = await auth.createPendingToken(pool, USER_ID, { ttlSeconds: -1 });
  assert.equal(await auth.recordVerifiedFactor(pool, expired.tokenHash, 'password'), null, '过期 ⇒ null');
  assert.equal(pool.pending[0].verified_factors ?? '', '', '过期行不被改写');

  // 已消费
  const live = await auth.createPendingToken(pool, USER_ID, {});
  assert.ok(await auth.consumePendingToken(pool, live.token), '起手：先正常消费掉');
  assert.equal(await auth.recordVerifiedFactor(pool, live.tokenHash, 'email_code'), null,
    '已消费（used_at 非 NULL）⇒ null');
  assert.equal(pool.pending[1].verified_factors ?? '', '', '已消费行不被改写');

  // 不存在的 token
  assert.equal(await auth.recordVerifiedFactor(pool, 'deadbeef', 'password'), null, '不存在的 token ⇒ null');
  // tokenHash 入参非法
  assert.equal(await auth.recordVerifiedFactor(pool, null, 'password'), null, 'tokenHash 为空 ⇒ null（不发查询）');
});

test('recordVerifiedFactor：factor 只收 [a-z_]+（带逗号的值会一行写出两个「已通过」，必须拦）', async () => {
  const pool = new FakePool({ users: [userRow()] });
  const { tokenHash } = await auth.createPendingToken(pool, USER_ID, {});
  await assert.rejects(() => auth.recordVerifiedFactor(pool, tokenHash, 'password,totp'),
    /factor 必须是/, 'factor 里带逗号 ⇒ 抛（不静默写出一行两个因素）');
  await assert.rejects(() => auth.recordVerifiedFactor(pool, tokenHash, ''), /factor 必须是/, '空串 ⇒ 抛');
});

// ---------------------------------------------------------------------------
// D. createSession：`expectedAuthPolicyEpoch` 并进那条条件 INSERT 的谓词
// ---------------------------------------------------------------------------
test('createSession：expectedAuthPolicyEpoch 对不上 ⇒ 返回 null 且不建会话；对上 ⇒ 正常建', async () => {
  const pool = new FakePool({ users: [userRow({ auth_epoch: 1, auth_policy_epoch: 5 })] });

  const miss = await auth.createSession(pool, USER_ID, { expectedAuthEpoch: 1, expectedAuthPolicyEpoch: 4 });
  assert.equal(miss, null, '策略版本号对不上（管理员期间改了勾选）⇒ 命中 0 行 ⇒ null');
  assert.equal(pool.sessions.length, 0, '不建会话（一枚会话都不许落）');

  const hit = await auth.createSession(pool, USER_ID, { expectedAuthEpoch: 1, expectedAuthPolicyEpoch: 5 });
  assert.ok(hit && hit.token, '版本号一致 ⇒ 照常签出会话');
  assert.equal(pool.sessions.length, 1);
  assert.equal(pool.sessions[0].auth_epoch, 1, '会话行的 auth_epoch 照旧是 $7（新谓词不挤掉它）');

  // epoch 对不上、policy 对得上 ⇒ 仍旧 null（两道谓词是与关系，不是或关系）
  const epochMiss = await auth.createSession(pool, USER_ID, { expectedAuthEpoch: 0, expectedAuthPolicyEpoch: 5 });
  assert.equal(epochMiss, null, 'auth_epoch 谓词不得被 policy 谓词替掉（两个都得命中）');
  assert.equal(pool.sessions.length, 1);
});

test('createSession：不传 expectedAuthPolicyEpoch ⇒ 行为逐字不变（策略版本号对不上也照旧签会话）', async () => {
  // 用户当前 auth_policy_epoch = 5，这里既不传 policy 期望值，也就没有那道谓词。
  const pool = new FakePool({ users: [userRow({ auth_epoch: 1, auth_policy_epoch: 5 })] });
  const ok = await auth.createSession(pool, USER_ID, { expectedAuthEpoch: 1 });
  assert.ok(ok && ok.token, '不传 expectedAuthPolicyEpoch ⇒ 旧行为（只看 auth_epoch）');
  assert.equal(pool.sessions.length, 1, '会话照建');

  // 不带任何期望值的老分支：仍是 VALUES 裸插 + 现读当前版本号
  const pool2 = new FakePool({ users: [userRow({ auth_epoch: 1, auth_policy_epoch: 5 })] });
  const legacy = await auth.createSession(pool2, USER_ID, {});
  assert.ok(legacy && legacy.token, '两个期望值都不给 ⇒ 走原来那条 VALUES 插入');
  assert.equal(pool2.sessions[0].auth_epoch, 1, '老分支仍按当前 auth_epoch 落会话行的版本号');
});
