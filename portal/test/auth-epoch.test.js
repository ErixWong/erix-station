// issue #1082 竞态回归：口令重设与建会话的竞态（登录二因素三步不在一个事务）。
//
// 竞态本体（见迁移 0055 头注释）：登录第二步 = verifyTotp/verifyEmailCode（只校验）→ consumePendingToken
//   （置 login_pending.used_at）→ createSession，三者各自 await。窗口在「pending 已消费（used_at 非 NULL）」
//   与「会话还没建出来」之间：此刻 completePasswordReset 的 `UPDATE login_pending SET used_at WHERE used_at
//   IS NULL` 命中不到这枚已消费的 pending，重设照常提交，会话随后照样建出来 ⇒ 重设后仍有一枚有效会话。
//   修法：users.auth_epoch 认证版本号——重设 bump 它，createSession 带 consume 之前读到的旧 epoch 做条件
//   INSERT，认证状态变了就插不进去（返回 null），登录路径据此 401、不写 cookie。
//
// 隔离（docs/testing.md §2.1）：注入 FakePool + fake mailer，不碰真实 DB / SMTP。FakePool 对 auth_epoch
//   是「按 SQL 说的做」真模拟（见 fake-pool.js 三处 #1082 分支），认不出的 SQL 直接抛，不会静默空集假绿。
import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import * as auth from '../src/auth.js';
import * as passwordReset from '../src/password-reset.js';
// #1087 返修：三条口令变更路径要一把尺子量 ⇒ 直接驱动 `admin.js` 那两个改密入口。
import * as admin from '../src/admin.js';
import { FakePool } from './fake-pool.js';

const PASSWORD = 'correct horse battery staple';
let passwordHashCache = null;
async function passwordHash() {
  if (!passwordHashCache) passwordHashCache = await auth.hashPassword(PASSWORD);
  return passwordHashCache;
}

// ---- 夹具生命周期：mkdtemp 与注册 rm 必须在同一条用例内闭环（#880）----
const tmpDirs = [];
function trackTmp(dir) {
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop(), { recursive: true, maxRetries: 3 });
});

// ---- 单元级夹具：直接对 FakePool 跑 auth.js / password-reset.js 的建会话与重设 ----

/** 一个 active 账号；不设 auth_epoch ⇒ 默认视作 0（迁移 0055 DEFAULT 0，存量账号语义）。 */
async function unitUser({ id = 'u1', login = 'alice' } = {}) {
  return {
    id, login, display_name: 'Alice', role: 'fde', fde_name: 'alice', auth_source: 'local',
    status: 'active', email: 'alice@example.com', password_hash: await passwordHash(),
    password_changed_at: new Date(), must_change_password: false, totp_secret: null, last_totp_step: null,
    mail_otp_enabled: false, totp_login_enabled: true, file_upload_enabled: true, locale: null,
  };
}

/** 铸一枚未消费的重设码（fake ① 消费闸只认 user_id/code_hash/expires_at/attempts/max_attempts/consumed_at）。 */
function seedResetCode(pool, { userId = 'u1', codeHash = 'reset-code-hash' } = {}) {
  const now = new Date();
  pool.passwordResetCodes.push({
    id: 'pwreset-' + pool.passwordResetCodes.length, user_id: userId, code_hash: codeHash, created_at: now,
    expires_at: new Date(now.getTime() + 600_000), attempts: 0, max_attempts: 5,
    resend_count: 0, consumed_at: null, created_ip: null, created_ua: null,
  });
  return codeHash;
}

test('#1082 竞态单元：重设落在「pending 已消费、createSession 之前」⇒ createSession 返回 null', async () => {
  const pool = new FakePool({ users: [await unitUser()] });
  // 登录路径在消费 pending 之前读 auth_epoch（此刻还是 0）——这个值就是它带进 createSession 的期望版本。
  const expectedAuthEpoch = Number(pool.users.find((u) => u.id === 'u1')?.auth_epoch ?? 0);
  assert.equal(expectedAuthEpoch, 0, '读到的应是 consume 之前的 auth_epoch=0');

  // 窗口内：口令重设事务落库（重设的 ③b 只能命中 used_at IS NULL 的 pending ⇒ 命中不到这次已消费的 pending；
  //   但同事务的 ② 会把 auth_epoch 抬到 1）。用真实 completePasswordReset 走这条重设，bump 才是产品行为。
  const codeHash = seedResetCode(pool);
  const reset = await passwordReset.completePasswordReset(pool, {
    userId: 'u1', codeHash, passwordHash: 'a-brand-new-hash', now: new Date(),
  });
  assert.ok(reset.ok, '重设本身应成功');
  assert.equal(Number(pool.users.find((u) => u.id === 'u1')?.auth_epoch ?? 0), 1, '重设必须把 auth_epoch +1');

  // 拿着 consume 之前读到的旧 epoch 去建会话 ⇒ 认证状态已变 ⇒ 条件 INSERT 命中 0 行 ⇒ 返回 null（不抛）。
  const sessionsBefore = pool.sessions.length;
  const session = await auth.createSession(pool, 'u1', { ip: '203.0.113.9', expectedAuthEpoch, expectedAuthPolicyEpoch: 0 });
  assert.equal(session, null, 'auth_epoch 已变 ⇒ 会话不能签发（返回 null，不是抛错）');
  assert.equal(pool.sessions.length, sessionsBefore, '返回 null 时不得留下半截会话行');
  // GET /api/me 用那枚（从未签出来的）token ⇒ 认不到会话 ⇒ 401（findSessionUser 回 null）。
  assert.equal(await auth.findSessionUser(pool, 'token-that-was-never-minted'), null,
    '没签出的会话不存在 ⇒ 拿任何 token 走读会话都是未认证');
});

test('#1082 对照（防假绿）：认证状态没变时同一 expectedAuthEpoch 能建出会话（两个版本号现在均必填）', async () => {
  const pool = new FakePool({ users: [await unitUser()] });
  const expectedAuthEpoch = Number(pool.users.find((u) => u.id === 'u1')?.auth_epoch ?? 0); // 0
  const s = await auth.createSession(pool, 'u1', { ip: 'x', expectedAuthEpoch, expectedAuthPolicyEpoch: 0 });
  assert.ok(s && typeof s.token === 'string' && s.token.length > 0, 'epoch 没变 ⇒ 条件插入应命中 ⇒ 会话签发');
  assert.equal(pool.sessions.length, 1, '对照用例必须真的插进会话（否则上面那条 null 是假绿）');
  // #1219 片 3a：「不带 expectedAuthEpoch」的 VALUES 裸插旧分支已删（两个版本号现在均必填）——
  //   这里改传该用户当刻的两个版本（都还是 0），走的仍是一条带谓词的条件 INSERT。
  const s2 = await auth.createSession(pool, 'u1', { ip: 'x', expectedAuthEpoch: 0, expectedAuthPolicyEpoch: 0 });
  assert.ok(s2 && s2.token, '两个版本号都对得上 ⇒ 照样签发会话');
});

// ---- HTTP 级夹具：把「重设」注入到登录 consume 与 createSession 之间（正是 issue 里的窗口）----

function fakeMailer({ enabled = true } = {}) {
  const state = { enabled, sent: [], fail: false };
  const mailer = {
    get enabled() { return state.enabled; },
    async send(message) {
      if (!state.enabled) return { ok: false, reason: 'disabled' };
      if (state.fail) return { ok: false, reason: 'smtp_unreachable' };
      state.sent.push(message);
      return { ok: true };
    },
  };
  return { mailer, state };
}
function fakeProvider(mailer) {
  return { get: async () => mailer, invalidate() {} };
}

async function makeEmailUser() {
  return {
    id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice', auth_source: 'local',
    status: 'active', email: 'alice@example.com', password_hash: await passwordHash(),
    password_changed_at: new Date(), must_change_password: false, totp_secret: null, last_totp_step: null,
    mail_otp_enabled: true, totp_login_enabled: true, file_upload_enabled: true, locale: null,
  };
}

async function startServer({ users = [], mailer }) {
  const staticDir = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'station-static-authepoch-')));
  fs.writeFileSync(path.join(staticDir, 'index.html'), 'SECRET_INDEX');
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 10000 },
    totpRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, perTokenMaxFailures: 5, maxEntries: 10000 },
    kdfConcurrency: 2, kdfQueueLimit: 100, kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128, maxPasswordLength: 256, staticDir,
    mail: { killSwitch: false },
    previewSessionSigningKey: 'test-pepper',
    loginEmailCode: { ttlSeconds: 600, maxAttempts: 5, resendCooldownSeconds: 60, maxResends: 3 },
  };
  const pool = new FakePool({ users });
  const server = createServer({ pool, config, mailerProvider: fakeProvider(mailer) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  openServers.add(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, pool, base, close: () => closeServer(server) };
}

async function closeServer(server) {
  openServers.delete(server);
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}
const openServers = new Set();
after(async () => { for (const server of [...openServers]) await closeServer(server); });

function postJson(base, pathname, body, headers = {}) {
  return fetch(`${base}${pathname}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
}
function lastCode(state) {
  const mail = state.sent[state.sent.length - 1];
  assert.ok(mail, '应当至少发出一封邮件');
  const match = String(mail.text).match(/\b(\d{6})\b/);
  assert.ok(match, `邮件正文里应有 6 位码：${mail.text}`);
  return match[1];
}

/**
 * #1214 片 1b：第一步**懒发信**（一封都不发，码由 resend 端点发）⇒ 要拿第一枚码必须走一次 resend。
 */
async function requestEmailCode(base, pendingToken, state) {
  const res = await postJson(base, '/api/auth/login/email-code/resend', { pending_token: pendingToken });
  assert.equal(res.status, 200, 'resend 必须能把第一封验证码发出去');
  return lastCode(state);
}

/**
 * 把一次口令重设注入到「登录消费 pending（token_hash）之后」。
 * 只认 login consume（`UPDATE login_pending SET used_at ... token_hash`）——重设的 ③b 是按 user_id 消费，
 * 不带 token_hash，不会被这里二次触发（无递归）。这正是 issue 里的并发顺序：登录先消费，重设随后提交。
 */
function raceResetAfterConsume(pool, onConsume) {
  const orig = pool.query.bind(pool);
  let fired = false;
  pool.query = async (sql, params) => {
    const r = await orig(sql, params);
    if (!fired && /UPDATE login_pending SET used_at/.test(sql) && /token_hash/.test(sql)) {
      fired = true;
      await onConsume();
    }
    return r;
  };
}

test('#1082 HTTP 竞态（邮箱码二因素窗口）：重设在消费之后、建会话之前落库 ⇒ 该请求 401、不写会话 cookie', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({ users: [await makeEmailUser()], mailer });
  try {
    // 第一步：口令过 ⇒ pending（required 含 email_code）；#1214 片 1b 起**懒发信**（第一步一封都不发）。
    const step1 = await (await postJson(s.base, '/api/auth/login', { login: 'alice', password: PASSWORD })).json();
    assert.equal(step1.status, 'pending', '该账号应走邮箱码第二因素（= consume→createSession 那条窗口）');
    assert.deepEqual(step1.required, ['password', 'email_code']);
    assert.deepEqual(step1.verified, ['password']);
    assert.equal(step1.email_deferred, true, '第一步懒发信');
    assert.ok(step1.pending_token.startsWith('pt_'));
    const code = await requestEmailCode(s.base, step1.pending_token, state);

    // 预置一枚可消费的重设码 + 注入竞态：登录在第二步消费 pending 后、建会话前，重设落库（bump auth_epoch）。
    const codeHash = seedResetCode(s.pool);
    raceResetAfterConsume(s.pool, () => passwordReset.completePasswordReset(s.pool, {
      userId: 'u1', codeHash, passwordHash: 'a-brand-new-hash', now: new Date(),
    }));

    // 第二步：提交邮箱码。登录路径本步在 consume 之前读到的 auth_epoch 已是旧版 ⇒ consume 后重设抬新版 ⇒
    //   createSession 条件插入命中 0 行 ⇒ 本步按认证失败 401（本步既有等价码 pending_expired），且不写 cookie。
    const res = await postJson(s.base, '/api/auth/login/email-code', { pending_token: step1.pending_token, code });
    assert.equal(res.status, 401, '重设落在窗口内 ⇒ 第二步必须 401');
    assert.equal((await res.json()).error.code, 'pending_expired', '复用本步既有等价码，不新增错误码');
    const setCookie = res.headers.get('set-cookie') || '';
    assert.ok(!/fde_session/.test(setCookie), `会话 cookie 绝不能发出去：${setCookie}`);

    // GET /api/me 用那枚（没签出来的）token ⇒ 401。
    const me = await fetch(`${s.base}/api/me`, { headers: { Authorization: 'Bearer never-minted-token' } });
    assert.equal(me.status, 401, '没有会话 ⇒ GET /api/me 是 401');
  } finally {
    await s.close();
  }
});

test('#1082 HTTP 对照（回归：正常邮箱码登录全绿）：无重设时第二步 200 且写会话 cookie', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({ users: [await makeEmailUser()], mailer });
  try {
    const step1 = await (await postJson(s.base, '/api/auth/login', { login: 'alice', password: PASSWORD })).json();
    assert.equal(step1.status, 'pending');
    assert.deepEqual(step1.required, ['password', 'email_code']);
    const code = await requestEmailCode(s.base, step1.pending_token, state);
    const res = await postJson(s.base, '/api/auth/login/email-code', { pending_token: step1.pending_token, code });
    const body = await res.json();
    assert.equal(res.status, 200, '认证状态没变 ⇒ 第二步应正常签发会话');
    assert.ok(body.user, '正常登录应回用户');
    assert.ok(/fde_session/.test(res.headers.get('set-cookie') || ''), '正常登录必须写会话 cookie');
  } finally {
    await s.close();
  }
});

// ===========================================================================
// issue #1087 评审返修：三条阻断/应修项各自钉死一条（三条根因不同，不许互相顶替）
//   #1 根因：epoch 是**建会话前现读**的，不是**凭据验证那一刻**取得的 ⇒ 重设落在「口令验证之后、
//      读 epoch 之前」（口令直通）或「首次验证后、pending 创建前」（两步验证）时读到新版 ⇒ 条件插入照过。
//      钉法：把重设**注入到那两个更早的位置**，看该次登录还签不签得出会话。
//   #2 根因：只有 password-reset.js 会 bump ⇒ 管理员重设 / 自助改密既不 bump 也不作废 pending，
//      被盗账号被管理员重设后，攻击者手上未完成的 pending 仍能换出会话。
//      钉法：三条口令变更路径用同一条尺子量（epoch +1 且未消费 pending 全部作废）+ 一条 HTTP 对照。
//   #3 根因：条件插入在 READ COMMITTED 下仍有**写偏斜**（插入的快照比重设提交更早 ⇒ 看到旧 epoch
//      插得进去；重设那条 UPDATE 又看不见未提交的插入行）⇒ 会话行必须自带签出时的版本号，
//      读取时与当前 epoch 比对。钉法：会话行 epoch 落后 ⇒ findSessionUser 必须 null（独立用例）。
// ===========================================================================

/** 让一次重设恰好落在「登录读到凭据那一行（authenticate 的 SELECT）」**之后**。 */
function raceResetAfterCredentialRead(pool, onFire) {
  const orig = pool.query.bind(pool);
  let fired = false;
  pool.query = async (sql, params) => {
    const r = await orig(sql, params);
    if (!fired && /FROM users u JOIN roles r[\s\S]*lower\(u\.login\) = lower\(\$1\)/.test(sql)) {
      fired = true;
      await onFire();
    }
    return r;
  };
}

/** 让一次重设恰好落在「二因素第一步已通过、pending 行**尚未**插入」之间。 */
function raceResetBeforePendingInsert(pool, onFire) {
  const orig = pool.query.bind(pool);
  let fired = false;
  pool.query = async (sql, params) => {
    if (!fired && /INSERT INTO login_pending/.test(sql)) {
      fired = true;
      await onFire();
    }
    return orig(sql, params);
  };
}

test('#1087#1（单元）口令直通：口令验证之后才落库的重设 ⇒ 该次登录不得签出会话（epoch 取自口令那一行）', async () => {
  const pool = new FakePool({ users: [await unitUser()] });
  // ① 凭据验证现场：authenticate 顺带带回**那一刻**的版本号（存量账号 = 0）。
  const result = await auth.authenticate(pool, 'alice', PASSWORD);
  assert.equal(result.ok, true, '口令应通过');
  assert.equal(result.authEpoch, 0, '带回的是口令验证那一刻的版本号');

  // ② 口令验证之后、建会话之前，一次真实重设落库（走完整重设链：bump + 作废 pending + 吊销会话）。
  const codeHash = seedResetCode(pool);
  const done = await passwordReset.completePasswordReset(pool, {
    userId: 'u1', codeHash, passwordHash: 'a-brand-new-hash', now: new Date(),
  });
  assert.equal(done.ok, true);
  assert.equal(pool.users[0].auth_epoch, 1, '重设把版本号抬到 1');

  // ③ 拿①带回来的那一版建会话 ⇒ 条件插入命中 0 行 ⇒ null ⇒ 会话一行都没多出来。
  assert.equal(await auth.createSession(pool, 'u1', { expectedAuthEpoch: result.authEpoch, expectedAuthPolicyEpoch: result.authPolicyEpoch }), null,
    '基于旧口令证明的这次登录必须签不出会话');
  assert.equal(pool.sessions.length, 0, '不许留下任何会话行');

  // ④ 反面对照（钉住「不许改回现读」）：#1082 那版是在建会话前现读 epoch 的 —— 现读拿到的是
  //    重设后的新版，条件插入照过 ⇒ 坏会话照样签出。这一行就是本单阻断项 #1 的根因证据。
  //    （#1219 片 3a 起 `readAuthEpoch` 已删，这里直接从库里读那一版，语义不变。）
  const nowRead = Number(pool.users.find((u) => u.id === 'u1')?.auth_epoch ?? 0);
  assert.equal(nowRead, 1, '现读 = 新版（正是问题所在）');
  const bad = await auth.createSession(pool, 'u1', { expectedAuthEpoch: nowRead, expectedAuthPolicyEpoch: 0 });
  assert.ok(bad, '现读那一版会插得进去 ⇒ 证明现读必须换成携带');
});

test('#1087#1（HTTP）口令直通：重设落在「口令验证之后、建会话之前」⇒ 401 unauthorized、不写 cookie', async () => {
  const s = await startServer({ users: [await unitUser()] });   // 无 TOTP、邮件通道未开 ⇒ 口令直通
  try {
    raceResetAfterCredentialRead(s.pool, () => passwordReset.completePasswordReset(s.pool, {
      userId: 'u1', codeHash: seedResetCode(s.pool), passwordHash: 'a-brand-new-hash', now: new Date(),
    }));
    const res = await postJson(s.base, '/api/auth/login', { login: 'alice', password: PASSWORD });
    const body = await res.json();
    assert.equal(s.pool.users[0].auth_epoch, 1, '注入的重设确实落库了（否则这条用例是空转）');
    assert.equal(res.status, 401, `重设落在窗口内 ⇒ 必须 401（实际 ${res.status}：${JSON.stringify(body)}）`);
    assert.equal(body.error.code, 'unauthorized', '复用本路径既有码，不新增错误码');
    assert.ok(!/fde_session/.test(res.headers.get('set-cookie') || ''), '会话 cookie 绝不能发出去');
    assert.equal(s.pool.sessions.length, 0, '库里不该留下这枚会话');
  } finally { await s.close(); }
});

test('#1087#1（HTTP）两步验证：重设落在「首次验证后、pending 创建前」⇒ 第二步 401，且新 pending 照样被消费', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({ users: [await makeEmailUser()], mailer });
  try {
    // 重设发生在口令已过、pending 未建之间：这次重设**清不掉**尚未存在的 pending（#1082 那版正是死在这里），
    // 但它 bump 了版本号 ⇒ 新建的 pending 携带的是**旧版** ⇒ 第二步建会话时条件插入命中 0 行。
    raceResetBeforePendingInsert(s.pool, () => passwordReset.completePasswordReset(s.pool, {
      userId: 'u1', codeHash: seedResetCode(s.pool), passwordHash: 'a-brand-new-hash', now: new Date(),
    }));
    const step1 = await (await postJson(s.base, '/api/auth/login', { login: 'alice', password: PASSWORD })).json();
    assert.equal(step1.status, 'pending', '第一步仍应正常进入二因素');
    assert.deepEqual(step1.required, ['password', 'email_code']);
    assert.equal(s.pool.users[0].auth_epoch, 1, '重设已落库');
    assert.equal(s.pool.pending[0].auth_epoch, 0, 'pending 携带的是口令那一刻的旧版本号（不是重设后的新版）');

    const code = await requestEmailCode(s.base, step1.pending_token, state);
    const res = await postJson(s.base, '/api/auth/login/email-code', { pending_token: step1.pending_token, code });
    assert.equal(res.status, 401, '第二步必须 401（不得签出基于旧口令证明的会话）');
    assert.equal((await res.json()).error.code, 'pending_expired', '复用本步既有等价码');
    assert.ok(!/fde_session/.test(res.headers.get('set-cookie') || ''));
    // 关键区分：这枚 pending **被消费掉了**（used_at 非 NULL）⇒ 401 来自版本号闸，而不是「pending 被重设清掉」。
    assert.ok(s.pool.pending.every((p) => p.used_at !== null), 'pending 应已被消费（证明 401 出自 epoch 闸）');
    assert.equal(s.pool.sessions.length, 0, '不该留下任何会话');
  } finally { await s.close(); }
});

test('#1087#2 三条口令变更路径一把尺子：都 bump auth_epoch 且都作废全部未消费 pending', async () => {
  const newPasswordHash = await auth.hashPassword('a-brand-new-hash');
  const cases = [
    {
      name: 'password-reset.completePasswordReset（自助重设：忘记口令）',
      run: async ({ pool, user }) => {
        const codeHash = seedResetCode(pool, { userId: user.id });
        const r = await passwordReset.completePasswordReset(pool, {
          userId: user.id, codeHash, passwordHash: newPasswordHash, now: new Date(),
        });
        assert.equal(r.ok, true, '重设应成功（否则这条用例是空转）');
      },
    },
    {
      name: 'admin.resetUserPassword（管理员重设：账号被盗的典型处置）',
      run: async ({ pool, user }) => {
        const r = await admin.resetUserPassword(pool, user.id, 'admin-chosen-pw', { actorId: 'u9' });
        assert.equal(r.ok, true, '管理员重设应成功');
      },
    },
    {
      name: 'admin.changeOwnPassword（自助改密：POST /api/me/password）',
      run: async ({ pool, user }) => {
        const cur = await auth.createSession(pool, user.id, { expectedAuthEpoch: user.auth_epoch, expectedAuthPolicyEpoch: user.auth_policy_epoch ?? 0 });
        const r = await admin.changeOwnPassword(pool, user.id, PASSWORD, 'self-chosen-pw', {
          currentSessionId: pool.sessions.find((x) => x.token_hash === cur.tokenHash).id,
        });
        assert.equal(r.ok, true, '自助改密应成功');
      },
    },
  ];

  for (const c of cases) {
    // 起手 auth_epoch=3（**不是 0**）：只认「+1」这个真实增量，写死成 1/0 的假实现也过不去。
    const pool = new FakePool({ users: [{ ...(await unitUser()), auth_epoch: 3 }] });
    const user = pool.users[0];
    // 攻击者手上那枚「已过第一步、还没走完二因素」的 pending：它**还没被消费**，所以 bump 之外必须
    // 有一笔作废（#2 的事故现场）。
    const attacker = await auth.createPendingToken(pool, user.id, { authEpoch: 3, authPolicyEpoch: 0, ttlSeconds: 120, now: new Date() });
    assert.equal(pool.pending[0].used_at, null, '起手：pending 未消费');

    await c.run({ pool, user });

    assert.equal(user.auth_epoch, 4, `${c.name} ⇒ 必须 bump auth_epoch（3 → 4）`);
    assert.ok(pool.pending.every((p) => p.used_at !== null), `${c.name} ⇒ 必须作废未消费的 pending`);
    assert.equal(await auth.consumePendingToken(pool, attacker.token), null,
      `${c.name} ⇒ 口令变更后那枚旧 pending 不能再换出会话`);
  }
});

test('#1087#2（HTTP）管理员重设后，攻击者手上未完成的 pending 走第二步必须失败', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({ users: [await makeEmailUser()], mailer });
  try {
    // 攻击者拿盗来的口令过第一步（这枚 pending 之后不会被他自己消费）。
    const step1 = await (await postJson(s.base, '/api/auth/login', { login: 'alice', password: PASSWORD })).json();
    assert.equal(step1.status, 'pending');
    assert.deepEqual(step1.required, ['password', 'email_code']);
    const code = await requestEmailCode(s.base, step1.pending_token, state);
    assert.equal(s.pool.users[0].auth_epoch ?? 0, 0, '起手：从未重设');

    // 管理员随后重设口令（典型处置：账号被盗）。
    await admin.resetUserPassword(s.pool, 'u1', 'admin-chosen-pw', { actorId: 'u9' });
    assert.equal(s.pool.users[0].auth_epoch, 1, '管理员重设必须 bump（此前它连 bump 都没有 = 阻断项 #2）');
    assert.ok(s.pool.pending.every((p) => p.used_at !== null), '管理员重设必须作废未消费 pending');

    const res = await postJson(s.base, '/api/auth/login/email-code', { pending_token: step1.pending_token, code });
    assert.equal(res.status, 401, '旧 pending 走第二步必须失败');
    assert.equal((await res.json()).error.code, 'pending_expired');
    assert.equal(s.pool.sessions.length, 0, '不该签出会话');
  } finally { await s.close(); }
});

test('#1087#3（独立用例）会话行 auth_epoch 落后于账号 ⇒ findSessionUser 一律 null（写偏斜的正面防线）', async () => {
  const pool = new FakePool({ users: [{ ...(await unitUser()), auth_epoch: 0 }] });
  const session = await auth.createSession(pool, 'u1', { expectedAuthEpoch: 0, expectedAuthPolicyEpoch: 0 });
  assert.ok(session, '正常签发');
  const row = pool.sessions.find((x) => x.token_hash === session.tokenHash);
  assert.equal(row.auth_epoch, 0, '会话行记下自己签出时的版本号（#3 的前提）');

  // 模拟写偏斜的最终形态：重设已提交（epoch=1），但那笔插入的快照更早 ⇒ 重设的 `UPDATE login_sessions`
  // 没看见它 ⇒ 这行**未被吊销**、也没过期，纯粹只剩版本号对不上。
  pool.users[0].auth_epoch = 1;
  assert.equal(row.revoked_at, null, '前提：这枚会话没被吊销（偏斜的要点就是它躲过了吊销）');
  assert.equal(await auth.findSessionUser(pool, session.token), null,
    '读取时版本号必须与当前 epoch 对得上，否则这枚基于旧凭据的会话会一直活着');

  // 对照 ①：把会话行刷到新 epoch（自助改密那条「随新 epoch 重签」就是这一笔）⇒ 又可读，
  //   证明上面的 null 是**版本号**造成的，不是过期/吊销/停用。
  row.auth_epoch = 1;
  assert.ok(await auth.findSessionUser(pool, session.token), '版本号对上就应正常读出');
  // 对照 ②：新签的会话（epoch=1）不受影响 ⇒ 这道闸不误伤正常登录。
  assert.ok(await auth.createSession(pool, 'u1', { expectedAuthEpoch: 1, expectedAuthPolicyEpoch: 0 }), '新会话照旧能签');
});

test('#1087 两道闸都在（源码钉）：插入时的条件不许被读取时校验顶替', async () => {
  // 读取时校验（第二道）与插入时条件（第一道）各挡一半：前者挡写偏斜，后者挡正常竞态（无需偏斜就能中）。
  // 这一条不替代上面的行为用例，只防「有人删掉第一道闸后，行为用例碰巧还是绿的」。
  const src = fs.readFileSync(new URL('../src/auth.js', import.meta.url), 'utf8');
  assert.match(src, /SELECT u\.id, \$2, \$3, \$4, \$3, \$5, \$6, \$7 FROM users u WHERE u\.id = \$1 AND u\.auth_epoch = \$7/,
    'createSession 的条件插入必须仍在，且把 $7 同时写进会话列');
  assert.match(src, /AND s\.auth_epoch = u\.auth_epoch/,
    'findSessionUser 的读取时版本校验必须仍在');
  assert.doesNotMatch(src, /export async function readAuthEpoch/,
    '#1219 片 3a：`readAuthEpoch` 不再导出（无校验的建会话旧分支已删，没有调用方了）');
  assert.match(src, /AND u\.auth_policy_epoch = \$8/,
    '#1214 / #1219 片 3a：两个版本号闸都在同一条条件 INSERT 里');
});
