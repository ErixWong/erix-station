// issue #1214 片 1c —— 管理台**写侧**：per-user「允许用口令登录」`password_login_enabled`
// 与 `auth_policy_epoch` 的推进（`portal/src/admin.js`）。
//
// 覆盖的判据（每条都对应正文里的一句话）：
//   A-1 `updateUser` 两向写 `password_login_enabled`：DTO 与库一致
//   A-2 非布尔入参 ⇒ 400 `validation_failed` + `details.field = 'password_login_enabled'`
//   A-3 **五个 safeUser 生产点**的 DTO 都带该键（任何一处 SELECT/RETURNING 漏列就红）
//   A-4 合取前置闸：关掉口令认证却没有任何可用第二因素 ⇒ 400；三个都关 ⇒ 400；
//       有可用第二因素（已绑 TOTP 且允许 / 有邮箱且开邮件码）⇒ 通过
//   A-5 `must_change_password === true` 时不许关口令登录 ⇒ 400
//   A-6 策略版本：**有效因素集合变了** ⇒ `auth_policy_epoch` +1（#1219 片 3a-2 改成前后集合按内容比较，
//       不再手工枚举三个开关）：集合成员变化（真开了 / 真关了）/ `email_code` 有效时换邮箱 ⇒ bump；
//       写回同值 / 只改别的字段 / 开关关了但集合没变 ⇒ 不 bump；改策略**不** bump `auth_epoch`
//   A-7 `resetUserPassword` ⇒ 同一条 UPDATE 里 `password_login_enabled = true` 且 `auth_policy_epoch` +1
//       （`must_change_password` 仍是 true、`auth_epoch` 仍由 `bumpAuthEpoch` 单独推进）
//   A-8 `admin.user_updated` 审计 `changes` 里带 `password_login_enabled` 的 from/to
//
// 隔离约定（docs/testing.md §2.1）：注入内存 fake pool，不碰真实 DB / docker。
// fake 红线：**按 SQL 说的做** —— 列只在 SQL 文本里出现才回、epoch 只在 SQL 里真的写了 `+ 1` 才推，
// 产品代码漏补列 / 漏 bump ⇒ 用例红，而不是被 fake 好心兼平成假绿。
import test from 'node:test';
import assert from 'node:assert/strict';

import * as admin from '../src/admin.js';
import * as auth from '../src/auth.js';
import { FakePool } from './fake-pool.js';

const PASSWORD = 'correct horse battery staple';
let passwordHashCache = null;
async function passwordHash() {
  if (!passwordHashCache) passwordHashCache = await auth.hashPassword(PASSWORD);
  return passwordHashCache;
}

const USER_ID = 'b0000000-0000-4000-8000-000000000002';

/** 建一个「库里」的用户行（迁移 0063 的默认值：`password_login_enabled` = true）。 */
function userRow(over = {}) {
  return {
    id: USER_ID, login: 'alice', display_name: 'Alice',
    email: 'alice@example.test', role: 'fde', fde_name: 'alice',
    auth_source: 'local', status: 'active', created_at: new Date('2026-11-01T00:00:00Z'),
    password_hash: null, totp_secret: null, last_totp_step: null,
    mail_otp_enabled: false, file_upload_enabled: false,
    totp_login_enabled: true, password_login_enabled: true,
    must_change_password: false, auth_epoch: 0, auth_policy_epoch: 0,
    ...over,
  };
}

class AdminPolicyPool extends FakePool {
  constructor(users) {
    super({ users: users.map((u) => ({ ...u })) });
    this.sqlLog = [];
  }

  #named(sql, column) {
    return new RegExp(`\\b${column}\\b`).test(sql);
  }

  async query(sql, params = []) {
    this.sqlLog.push({ sql, params });

    // ---- resetUserPassword：口令重设那条（`password_login_enabled = true` + `auth_policy_epoch` 裸推）----
    // 必须接在 base 的同类分支之前：base 只认 `SET password_hash = $2 + must_change_password = true`，
    // 不认片 1c 新增的两半 ⇒ 由这里「按 SQL 说的做」。
    if (sql.trimStart().startsWith('UPDATE users')
        && sql.includes('SET password_hash = $2') && /must_change_password\s*=\s*true/.test(sql)) {
      const user = this.users.find((u) => u.id === params[0]);
      if (!user) return { rows: [], rowCount: 0 };
      const before = {
        password_hash: user.password_hash,
        must_change_password: user.must_change_password,
        password_login_enabled: user.password_login_enabled,
        auth_policy_epoch: user.auth_policy_epoch,
      };
      user.password_hash = params[1];
      user.must_change_password = true;
      // ⚠ 按 SQL 说的做：SQL 里没写这两半就不动 ⇒ 漏写的那一半在用例里直接红。
      if (/password_login_enabled\s*=\s*true\b/.test(sql)) user.password_login_enabled = true;
      if (/auth_policy_epoch\s*=\s*auth_policy_epoch\s*\+\s*1/.test(sql)) {
        user.auth_policy_epoch = Number(user.auth_policy_epoch ?? 0) + 1;
      }
      if (this._txUndo) this._txUndo.push(() => Object.assign(user, before));
      return { rows: [{ id: user.id, login: user.login }], rowCount: 1 };
    }

    // ---- updateUser 的锁内读（`FOR UPDATE`）----
    if (sql.includes('WHERE id = $1 FOR UPDATE') && sql.includes('mail_otp_enabled')) {
      const user = this.users.find((u) => u.id === params[0]);
      if (!user) return { rows: [] };
      return {
        rows: [{
          id: user.id, login: user.login,
          display_name: user.display_name ?? null, email: user.email ?? null,
          mail_otp_enabled: user.mail_otp_enabled === true,
          file_upload_enabled: user.file_upload_enabled === true,
          totp_login_enabled: user.totp_login_enabled === true,
          // 同一条 fake 红线：没点名的列连键都不给（产品漏读 ⇒ 前置闸拿不到锁内值）。
          ...(this.#named(sql, 'password_login_enabled')
            ? { password_login_enabled: user.password_login_enabled } : {}),
          ...(this.#named(sql, 'must_change_password')
            ? { must_change_password: user.must_change_password === true } : {}),
          ...(/has_totp_enrollment/.test(sql)
            ? { has_totp_enrollment: user.totp_secret != null && user.totp_secret !== '' } : {}),
          internet_access_enabled: user.internet_access_enabled !== false,
          role: user.role, fde_name: user.fde_name ?? null, status: user.status, locale: user.locale ?? null,
        }],
      };
    }

    // ---- updateUser 的写 ----
    if (sql.includes('WITH updated AS') && sql.includes('UPDATE users SET')) {
      const user = this.users.find((u) => u.id === params[0]);
      if (!user) return { rows: [] };
      for (const column of ['display_name', 'email', 'role', 'fde_name', 'status',
        'mail_otp_enabled', 'file_upload_enabled', 'totp_login_enabled', 'password_login_enabled']) {
        const match = sql.match(new RegExp(`${column} = \\$([0-9]+)`));
        if (match) user[column] = params[Number(match[1]) - 1];
      }
      // epoch 只在 SQL 里真的写了裸推时才动（漏写 ⇒ A-6 直接红）；`auth_epoch` 不该被这条语句碰。
      if (/auth_policy_epoch\s*=\s*auth_policy_epoch\s*\+\s*1/.test(sql)) {
        user.auth_policy_epoch = Number(user.auth_policy_epoch ?? 0) + 1;
      }
      if (/auth_epoch\s*=\s*auth_epoch\s*\+\s*1/.test(sql)) {
        user.auth_epoch = Number(user.auth_epoch ?? 0) + 1;
      }
      return { rows: [{ ...this.#returning(sql, user), last_login_at: null }] };
    }

    // ---- createUser 的重激活分支 ----
    if (sql.includes('UPDATE users') && sql.includes('SET login = $2')) {
      const [id, login, email, displayName, hash, totpSecret] = params;
      const user = this.users.find((u) => u.id === id && u.status === 'disabled');
      if (!user) return { rows: [] };
      Object.assign(user, {
        login, email, display_name: displayName, password_hash: hash,
        totp_secret: totpSecret, last_totp_step: null, status: 'active', disabled_at: null,
      });
      if (/password_login_enabled\s*=\s*true\b/.test(sql)) user.password_login_enabled = true;
      return { rows: [this.#returning(sql, user)] };
    }

    // ---- createUser 的新建分支（INSERT ⇒ 该列吃 DEFAULT true）----
    if (sql.includes('INSERT INTO users (')) {
      const [login, email, displayName, hash, totpSecret, fdeName] = params;
      const row = {
        id: `b0000000-0000-4000-8000-${String(this.users.length + 10).padStart(12, '0')}`,
        login, email, display_name: displayName, role: 'fde', auth_source: 'local', status: 'active',
        password_hash: hash, totp_secret: totpSecret, fde_name: fdeName,
        file_upload_enabled: false,
        // 列清单里没有 `totp_login_enabled` / `password_login_enabled` ⇒ 真库吃 `DEFAULT true`
        //（迁移 0030 / 0063）。这是那条 DEFAULT，不是「fake 忘了」。
        totp_login_enabled: true, password_login_enabled: true,
        created_at: new Date(),
      };
      this.users.push(row);
      return { rows: [this.#returning(sql, row)] };
    }

    // ---- enrollUserTotp ----
    if (sql.includes('WITH target AS') && sql.includes('totp_secret = $2')) {
      const user = this.users.find((u) => u.id === params[0]);
      if (!user) return { rows: [] };
      user.totp_secret = params[1];
      user.last_totp_step = null;
      // 评审返修：绑定改了有效因素集合 ⇒ 同一条语句裸推策略版本号（**按 SQL 说的做**：
      // SQL 里没写就不推）——漏写的那一半在 A-9 里直接红。
      if (/auth_policy_epoch\s*=\s*auth_policy_epoch\s*\+\s*1/.test(sql)) {
        user.auth_policy_epoch = Number(user.auth_policy_epoch ?? 0) + 1;
      }
      return { rows: [{ ...this.#returning(sql, user), totp_enabled: true, last_login_at: null }] };
    }

    // ---- resetUserTotp ----
    if (sql.includes('WITH target AS') && sql.includes('totp_secret = NULL')) {
      const user = this.users.find((u) => u.id === params[0]);
      if (!user) return { rows: [] };
      user.totp_secret = null;
      user.last_totp_step = null;
      if (/auth_policy_epoch\s*=\s*auth_policy_epoch\s*\+\s*1/.test(sql)) {
        user.auth_policy_epoch = Number(user.auth_policy_epoch ?? 0) + 1;
      }
      return { rows: [{ id: user.id, login: user.login }] };
    }

    // ---- listUsers ----
    // 页码式 COUNT（#1213）：total=0 时产品不跑主查询（越界页不拉），fake 不认 COUNT 就会假红。
    if (/SELECT COUNT\(\*\)::int AS total/.test(sql) && sql.includes('FROM users') && !sql.includes('LEFT JOIN')) {
      return { rows: [{ total: this.users.length }] };
    }
    if (sql.includes('FROM users') && sql.includes('LEFT JOIN')) {
      return {
        rows: this.users.map((u) => ({
          id: u.id, login: u.login, display_name: u.display_name,
          email: u.email ?? null, role: u.role, fde_name: u.fde_name ?? null,
          auth_source: u.auth_source, status: u.status, created_at: u.created_at ?? new Date(),
          totp_enabled: u.totp_secret != null, last_login_at: null, git_host_id: null,
          onboarding_state: null, offboarding_state: null,
          ...(this.#named(sql, 'file_upload_enabled') ? { file_upload_enabled: u.file_upload_enabled } : {}),
          ...(this.#named(sql, 'totp_login_enabled') ? { totp_login_enabled: u.totp_login_enabled } : {}),
          ...(this.#named(sql, 'password_login_enabled') ? { password_login_enabled: u.password_login_enabled } : {}),
        })),
      };
    }

    // ---- 其余管理台读面（createUser 的重名/重邮箱检查、fde_name 查重等）----
    if (sql.includes('FROM users WHERE fde_name') && sql.includes('FOR UPDATE')) {
      const u = this.users.find((x) => x.fde_name === params[0]);
      return { rows: u ? [{ id: u.id, status: u.status, account_type: u.account_type ?? 'human' }] : [] };
    }
    if (sql.includes('SELECT state FROM fde_offboarding')) return { rows: [] };
    if (sql.includes('SELECT git_host_id, token_ref FROM fde_git_accounts')) return { rows: [] };
    if (sql.includes('SELECT 1 FROM users WHERE login')
        || sql.includes('SELECT 1 FROM users WHERE email')
        || sql.includes('SELECT 1 FROM users WHERE fde_name')
        || sql.includes('lower(email) = lower($1)')) {
      return { rows: [] };
    }
    if (sql.includes('DELETE FROM login_sessions') || sql.includes('DELETE FROM login_pending')
        || sql.includes('DELETE FROM api_tokens') || sql.includes('UPDATE fde_git_accounts')) {
      return { rows: [] };
    }
    return super.query(sql, params);
  }

  /** 按 RETURNING 段的列清单造返回行（fake 不替产品代码补列）。 */
  #returning(sql, user) {
    const row = {
      id: user.id, login: user.login, display_name: user.display_name, role: user.role,
      fde_name: user.fde_name ?? null, auth_source: user.auth_source, status: user.status,
      created_at: user.created_at ?? new Date(),
      totp_enabled: user.totp_secret != null,
    };
    if (/RETURNING[\s\S]*?\bemail\b/.test(sql) && /RETURNING[\s\S]*?\bmail_otp_enabled\b/.test(sql)) {
      row.email = user.email ?? null;
      row.mail_otp_enabled = user.mail_otp_enabled === true;
    }
    if (/RETURNING[\s\S]*?\bfile_upload_enabled\b/.test(sql)) {
      row.file_upload_enabled = user.file_upload_enabled;
    }
    if (/RETURNING[\s\S]*?\btotp_login_enabled\b/.test(sql)) {
      row.totp_login_enabled = user.totp_login_enabled;
    }
    // ⚠ 同 `totp_login_enabled`：**没点名列就整个键都不给**（不是给 undefined 键）⇒ 产品侧
    // `row.password_login_enabled === true` 得 false ⇒ A-3 会红。
    if (/RETURNING[\s\S]*?\bpassword_login_enabled\b/.test(sql)) {
      row.password_login_enabled = user.password_login_enabled;
    }
    return row;
  }
}

function auditRows(pool, action) {
  return pool.audit.filter((a) => a.action === action)
    .map((a) => (typeof a.details === 'string' ? JSON.parse(a.details) : a.details));
}

// ---------------------------------------------------------------------------
// A-1 / A-2：写入面
// ---------------------------------------------------------------------------

test('A-1 updateUser 两向写 password_login_enabled：DTO 与库一致', async () => {
  const pool = new AdminPolicyPool([userRow({ totp_secret: 'SEEDSEEDSEEDSEEDSEED' })]);
  const off = await admin.updateUser(pool, USER_ID, { password_login_enabled: false });
  assert.equal(off.user.password_login_enabled, false, 'DTO 必须是 false');
  assert.equal(pool.users[0].password_login_enabled, false, '库里也必须是 false');

  const on = await admin.updateUser(pool, USER_ID, { password_login_enabled: true });
  assert.equal(on.user.password_login_enabled, true);
  assert.equal(pool.users[0].password_login_enabled, true);
});

test('A-2 非布尔 password_login_enabled ⇒ 400 validation_failed + details.field', async () => {
  for (const bad of ['true', 'false', 1, 0, null, [], {}]) {
    const pool = new AdminPolicyPool([userRow()]);
    const err = await admin.updateUser(pool, USER_ID, { password_login_enabled: bad })
      .then(() => null, (e) => e);
    assert.ok(err instanceof admin.AdminError, `${JSON.stringify(bad)} ⇒ 必须抛 AdminError（实得 ${String(err)}）`);
    assert.equal(err.code, 'validation_failed');
    assert.equal(err.httpStatus, 400);
    assert.deepEqual(err.details, { field: 'password_login_enabled' }, '必须点名是哪一格');
    assert.equal(pool.users[0].password_login_enabled, true, '拒绝保存 ⇒ 库里不许被改');
  }
});

// ---------------------------------------------------------------------------
// A-3：五个 safeUser 生产点（漏补列就红）
// ---------------------------------------------------------------------------

test('A-3 五个 safeUser 生产点的 DTO 都含 password_login_enabled，且值与库一致', async () => {
  const pool = new AdminPolicyPool([userRow({ totp_secret: 'SEEDSEEDSEEDSEEDSEED' })]);

  // ① listUsers
  const listed = await admin.listUsers(pool);
  assert.equal(listed.items[0].password_login_enabled, true, 'listUsers 的 SELECT 漏列 ⇒ 这里会是 false');

  // ② updateUser（写入面同时是读回面）
  const updated = await admin.updateUser(pool, USER_ID, { password_login_enabled: false });
  assert.equal(updated.user.password_login_enabled, false);

  // ③ enrollUserTotp（重绑也走 safeUser）
  const enrolled = await admin.enrollUserTotp(pool, USER_ID);
  assert.equal(enrolled.user.password_login_enabled, false,
    '重绑 TOTP 不该顺手把「允许口令登录」改掉（那是管理员的决定，不是重绑的副作用）');

  // ④ createUser 新建分支（列吃 DEFAULT true ⇒ 新账号一开户就允许口令登录）
  const created = await admin.createUser(pool, {
    login: 'bob', display_name: 'Bob', password: PASSWORD, email: 'bob@example.test',
    fde_name: 'bob', totp_enabled: false,
  });
  assert.equal(created.user.password_login_enabled, true,
    '新建账号吃 DEFAULT true（INSERT 没写这一列 ⇒ 只能靠 RETURNING 把真值带回）');

  // ⑤ createUser 的重激活分支
  const reactivatePool = new AdminPolicyPool([
    userRow({ id: 'c0000000-0000-4000-8000-000000000003', login: 'carol', fde_name: 'carol',
      email: 'carol@example.test', status: 'disabled', password_login_enabled: false }),
  ]);
  const reactivated = await admin.createUser(reactivatePool, {
    login: 'carol', display_name: 'Carol', password: PASSWORD, email: 'carol@example.test',
    fde_name: 'carol', totp_enabled: false,
  });
  assert.equal(reactivated.user.password_login_enabled, true,
    '重新开户 = 重新授权：口令登录回到默认 true（与 internet_access_enabled / file_upload_enabled 同口径）');
  assert.equal(reactivatePool.users[0].password_login_enabled, true);
});

// ---------------------------------------------------------------------------
// A-4 / A-5：合取前置闸
// ---------------------------------------------------------------------------

test('A-4a 关掉口令认证但没有任何可用第二因素 ⇒ 400 validation_failed + details.field', async () => {
  const pool = new AdminPolicyPool([userRow({ totp_secret: null, mail_otp_enabled: false, email: null })]);
  const err = await admin.updateUser(pool, USER_ID, { password_login_enabled: false })
    .then(() => null, (e) => e);
  assert.ok(err instanceof admin.AdminError);
  assert.equal(err.code, 'validation_failed');
  assert.equal(err.httpStatus, 400);
  assert.deepEqual(err.details, { field: 'password_login_enabled' });
  assert.match(err.message, /至少/, '文案要说清「至少要保留一种登录认证方式」');
  assert.equal(pool.users[0].password_login_enabled, true, '拒了就不许写库');
});

test('A-4b 三个开关一起关掉 ⇒ 400', async () => {
  const pool = new AdminPolicyPool([userRow({ totp_secret: null, mail_otp_enabled: false, email: null })]);
  const err = await admin.updateUser(pool, USER_ID, {
    password_login_enabled: false, totp_login_enabled: false, mail_otp_enabled: false,
  }).then(() => null, (e) => e);
  assert.ok(err instanceof admin.AdminError);
  assert.equal(err.code, 'validation_failed');
  assert.equal(err.httpStatus, 400);
  assert.ok(['password_login_enabled', 'totp_login_enabled'].includes(err.details?.field),
    `details.field 必须指到本次关掉的那一位（实得 ${JSON.stringify(err.details)}）`);
  assert.equal(pool.users[0].password_login_enabled, true);
});

test('A-4c 有可用第二因素（已绑 TOTP 且允许）⇒ 关口令登录通过', async () => {
  const pool = new AdminPolicyPool([userRow({ totp_secret: 'SEEDSEEDSEEDSEEDSEED', totp_login_enabled: true })]);
  const { user } = await admin.updateUser(pool, USER_ID, { password_login_enabled: false });
  assert.equal(user.password_login_enabled, false);
  assert.equal(pool.users[0].password_login_enabled, false);
});

test('A-4d 有可用第二因素（有邮箱 + 开邮件码）⇒ 关口令登录通过', async () => {
  const pool = new AdminPolicyPool([userRow({
    totp_secret: null, totp_login_enabled: false, mail_otp_enabled: false, email: 'alice@example.test',
  })]);
  const { user } = await admin.updateUser(pool, USER_ID, {
    password_login_enabled: false, mail_otp_enabled: true,
  });
  assert.equal(user.password_login_enabled, false);
  assert.equal(user.mail_otp_enabled, true);
});

test('A-4e 绑了 TOTP 但「允许 TOTP 登录」是关的 ⇒ 不算可用因素 ⇒ 关口令 400', async () => {
  const pool = new AdminPolicyPool([userRow({
    totp_secret: 'SEEDSEEDSEEDSEEDSEED', totp_login_enabled: false, mail_otp_enabled: false, email: null,
  })]);
  const err = await admin.updateUser(pool, USER_ID, { password_login_enabled: false })
    .then(() => null, (e) => e);
  assert.ok(err instanceof admin.AdminError, 'totp_login_enabled=false ⇒ factors 里没有 totp');
  assert.equal(err.code, 'validation_failed');
});

test('A-5 must_change_password === true 时拒绝把 password_login_enabled 置 false', async () => {
  const pool = new AdminPolicyPool([userRow({
    totp_secret: 'SEEDSEEDSEEDSEEDSEED', totp_login_enabled: true, must_change_password: true,
  })]);
  const err = await admin.updateUser(pool, USER_ID, { password_login_enabled: false })
    .then(() => null, (e) => e);
  assert.ok(err instanceof admin.AdminError, '即使有可用第二因素也必须拒（否则造出既不能免口令也不能改密的账号）');
  assert.equal(err.code, 'validation_failed');
  assert.equal(err.httpStatus, 400);
  assert.deepEqual(err.details, { field: 'password_login_enabled' });
  assert.equal(pool.users[0].password_login_enabled, true);

  // 对照：同一账号置 true（值没变/方向相反）不该被拦
  const ok = await admin.updateUser(pool, USER_ID, { password_login_enabled: true });
  assert.equal(ok.user.password_login_enabled, true);
});

// ---------------------------------------------------------------------------
// A-6：策略版本号
// ---------------------------------------------------------------------------

test('A-6a 有效因素集合成员变化（开关真改了值）⇒ auth_policy_epoch +1', async () => {
  const cases = [
    { updates: { password_login_enabled: false }, row: userRow({ totp_secret: 'SEEDSEEDSEEDSEEDSEED' }) },
    // `totp_login_enabled` 关掉只有在真绑了密钥时才会把 `totp` 踢出集合（没绑时集合本来就那样 ⇒ 不 bump，见 A-6e）。
    { updates: { totp_login_enabled: false }, row: userRow({ totp_secret: 'SEEDSEEDSEEDSEEDSEED' }) },
    { updates: { mail_otp_enabled: true }, row: userRow({ email: 'alice@example.test' }) },
  ];
  for (const c of cases) {
    const pool = new AdminPolicyPool([{ ...c.row, auth_policy_epoch: 3, auth_epoch: 7 }]);
    await admin.updateUser(pool, USER_ID, c.updates);
    assert.equal(pool.users[0].auth_policy_epoch, 4,
      `${JSON.stringify(c.updates)} ⇒ auth_policy_epoch 必须 3 → 4`);
    assert.equal(pool.users[0].auth_epoch, 7,
      `${JSON.stringify(c.updates)} ⇒ 改策略**不**吊销已签会话（auth_epoch 不许动）`);
  }
});

test('A-6c mail_otp_enabled=true（email_code 有效）时改邮箱 A→B ⇒ auth_policy_epoch +1', async () => {
  const pool = new AdminPolicyPool([userRow({
    email: 'alice@example.test', mail_otp_enabled: true, auth_policy_epoch: 3, auth_epoch: 7,
  })]);
  await admin.updateUser(pool, USER_ID, { email: 'alice.b@example.test' });
  assert.equal(pool.users[0].email, 'alice.b@example.test', '邮箱真的换了');
  assert.equal(pool.users[0].auth_policy_epoch, 4,
    'email_code 有效且邮箱身份变了 ⇒ 策略版本号必须 3 → 4（换的是一枚新投递目标）');
  assert.equal(pool.users[0].auth_epoch, 7, 'auth_epoch 不许动');
});

test('A-6d mail_otp_enabled=false（email_code 无效）时改邮箱 A→B ⇒ 不 bump', async () => {
  const pool = new AdminPolicyPool([userRow({
    email: 'alice@example.test', mail_otp_enabled: false, auth_policy_epoch: 3, auth_epoch: 7,
  })]);
  await admin.updateUser(pool, USER_ID, { email: 'alice.b@example.test' });
  assert.equal(pool.users[0].auth_policy_epoch, 3,
    '`email_code` 两侧都无效 ⇒ 有效因素集合没变 ⇒ 不 bump（实得 ' + pool.users[0].auth_policy_epoch + '）');
});

test('A-6e 开关关了但有效集合没变（没绑 TOTP 时关 totp_login_enabled）⇒ 不 bump', async () => {
  const pool = new AdminPolicyPool([userRow({ totp_secret: null, auth_policy_epoch: 3, auth_epoch: 7 })]);
  await admin.updateUser(pool, USER_ID, { totp_login_enabled: false });
  assert.equal(pool.users[0].auth_policy_epoch, 3,
    '没绑密钥 ⇒ `totp` 本来就不在集合里 ⇒ 关开关不改变集合 ⇒ 不 bump');
});

test('A-6b 写回同值 / 只改 display_name ⇒ auth_policy_epoch 不 bump', async () => {
  for (const updates of [
    { password_login_enabled: true },
    { totp_login_enabled: true },
    { mail_otp_enabled: false },
    { display_name: 'Alice B' },
  ]) {
    const pool = new AdminPolicyPool([userRow({ auth_policy_epoch: 3, auth_epoch: 7 })]);
    await admin.updateUser(pool, USER_ID, updates);
    assert.equal(pool.users[0].auth_policy_epoch, 3,
      `${JSON.stringify(updates)} ⇒ 值没变就不该 bump（实得 ${pool.users[0].auth_policy_epoch}）`);
    assert.equal(pool.users[0].auth_epoch, 7, 'auth_epoch 更不该被这条路径碰');
  }
});

// ---------------------------------------------------------------------------
// A-7：resetUserPassword
// ---------------------------------------------------------------------------

test('A-7 resetUserPassword ⇒ password_login_enabled=true 且 auth_policy_epoch +1（must_change_password 仍 true）', async () => {
  const pool = new AdminPolicyPool([userRow({
    password_login_enabled: false, must_change_password: false, auth_policy_epoch: 3, auth_epoch: 5,
    totp_secret: 'SEEDSEEDSEEDSEEDSEED',
  })]);
  const r = await admin.resetUserPassword(pool, USER_ID, PASSWORD, { actorId: 'a0000000-0000-4000-8000-000000000001' });
  assert.equal(r.ok, true);
  const u = pool.users[0];
  assert.equal(u.must_change_password, true, '首登强制改密旗标照旧置 true');
  assert.equal(u.password_login_enabled, true, '重置口令必须把口令登录打开（否则新口令用不上）');
  assert.equal(u.auth_policy_epoch, 4, '策略版本号同事务 +1（3 → 4）');
  assert.equal(u.auth_epoch, 6, 'auth_epoch 仍由 bumpAuthEpoch 单独推进（5 → 6），与本片无关但必须照旧');

  // 两半必须在**同一条** UPDATE 里（不是两条语句：既不会被半路可见，也不会漏一半）。
  const resetSql = pool.sqlLog.find((s) => s.sql.includes('SET password_hash = $2')
    && /must_change_password\s*=\s*true/.test(s.sql));
  assert.ok(resetSql, '必须找到重设口令那条 UPDATE');
  assert.match(resetSql.sql, /password_login_enabled\s*=\s*true/, '同一条 UPDATE 里置 password_login_enabled = true');
  assert.match(resetSql.sql, /auth_policy_epoch\s*=\s*auth_policy_epoch\s*\+\s*1/, '同一条 UPDATE 里裸推 auth_policy_epoch');
});

// ---------------------------------------------------------------------------
// A-8：审计
// ---------------------------------------------------------------------------

test('A-8 admin.user_updated 的 changes 里有 password_login_enabled 的 from/to', async () => {
  const pool = new AdminPolicyPool([userRow({
    totp_secret: 'SEEDSEEDSEEDSEEDSEED', password_login_enabled: true,
  })]);
  await admin.updateUser(pool, USER_ID, { password_login_enabled: false },
    { actorId: 'a0000000-0000-4000-8000-000000000001' });
  const audits = auditRows(pool, 'admin.user_updated');
  assert.equal(audits.length, 1, '必须落一条 admin.user_updated');
  const [details] = audits;
  assert.deepEqual(details.changes.password_login_enabled, { from: true, to: false },
    `changes 必须带 password_login_enabled 的 from/to（实得 ${JSON.stringify(details.changes)}）`);
  assert.equal(Object.hasOwn(details.changes, 'auth_policy_epoch'), false,
    'auth_policy_epoch 不是用户可见字段，不许出现在审计 changes 里（裸 push）');
});

// ---------------------------------------------------------------------------
// A-9 / A-10：TOTP 绑定与重置也改有效因素集合 ⇒ 也必须裸推策略版本号
//（PR #1218 评审返修）
// ---------------------------------------------------------------------------

// 竞态：纯口令账号算出 `required = ['password']` 后走直通路径，这时管理员完成 TOTP 绑定 ⇒
// 会话虽被吊销，但策略版本没变 ⇒ `createSession` 的条件插入照样命中 ⇒ 签出一枚绕过新生效
// TOTP 要求的会话。`resetUserTotp`（删种子）同理——任何改动 `totp_secret` 的操作都改有效因素集合。

test('A-9 enrollUserTotp ⇒ 同一条 UPDATE 里 auth_policy_epoch +1（不动 auth_epoch）', async () => {
  const pool = new AdminPolicyPool([userRow({
    totp_secret: null, auth_policy_epoch: 3, auth_epoch: 7,
  })]);
  await admin.enrollUserTotp(pool, USER_ID, { actorId: 'a0000000-0000-4000-8000-000000000001' });
  const u = pool.users[0];
  assert.notEqual(u.totp_secret, null, '绑定必须落种子');
  assert.equal(u.auth_policy_epoch, 4, '绑定 TOTP 改了有效因素集合 ⇒ 策略版本号 3 → 4');
  assert.equal(u.auth_epoch, 7, '不动 auth_epoch（吊销已签会话是另一条逻辑，与策略版本号无关）');

  // 「同一条语句」：不能拆成两条（拆开就留下半路可见的窗口）。
  const enrollSql = pool.sqlLog.find((s) => s.sql.includes('WITH target AS')
    && s.sql.includes('totp_secret = $2'));
  assert.ok(enrollSql, '必须找到 enrollUserTotp 那条 CTE');
  assert.match(enrollSql.sql, /auth_policy_epoch\s*=\s*auth_policy_epoch\s*\+\s*1/,
    'enrollUserTotp 的 UPDATE 里必须自己裸推 auth_policy_epoch（不靠第二条语句）');
});

test('A-10 resetUserTotp ⇒ 同一条 UPDATE 里 auth_policy_epoch +1（不动 auth_epoch）', async () => {
  const pool = new AdminPolicyPool([userRow({
    totp_secret: 'SEEDSEEDSEEDSEEDSEED', auth_policy_epoch: 3, auth_epoch: 7,
  })]);
  const r = await admin.resetUserTotp(pool, USER_ID, { actorId: 'a0000000-0000-4000-8000-000000000001' });
  assert.equal(r.ok, true);
  const u = pool.users[0];
  assert.equal(u.totp_secret, null, '重置必须清种子');
  assert.equal(u.auth_policy_epoch, 4, '删种子同样改了有效因素集合 ⇒ 策略版本号 3 → 4');
  assert.equal(u.auth_epoch, 7, '不动 auth_epoch');

  const resetSql = pool.sqlLog.find((s) => s.sql.includes('WITH target AS')
    && s.sql.includes('totp_secret = NULL'));
  assert.ok(resetSql, '必须找到 resetUserTotp 那条 CTE');
  assert.match(resetSql.sql, /auth_policy_epoch\s*=\s*auth_policy_epoch\s*\+\s*1/,
    'resetUserTotp 的 UPDATE 里必须自己裸推 auth_policy_epoch');
});
