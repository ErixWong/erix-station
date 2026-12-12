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
  const expectedAuthEpoch = await auth.readAuthEpoch(pool, 'u1');
  assert.equal(expectedAuthEpoch, 0, '读到的应是 consume 之前的 auth_epoch=0');

  // 窗口内：口令重设事务落库（重设的 ③b 只能命中 used_at IS NULL 的 pending ⇒ 命中不到这次已消费的 pending；
  //   但同事务的 ② 会把 auth_epoch 抬到 1）。用真实 completePasswordReset 走这条重设，bump 才是产品行为。
  const codeHash = seedResetCode(pool);
  const reset = await passwordReset.completePasswordReset(pool, {
    userId: 'u1', codeHash, passwordHash: 'a-brand-new-hash', now: new Date(),
  });
  assert.ok(reset.ok, '重设本身应成功');
  assert.equal(await auth.readAuthEpoch(pool, 'u1'), 1, '重设必须把 auth_epoch +1');

  // 拿着 consume 之前读到的旧 epoch 去建会话 ⇒ 认证状态已变 ⇒ 条件 INSERT 命中 0 行 ⇒ 返回 null（不抛）。
  const sessionsBefore = pool.sessions.length;
  const session = await auth.createSession(pool, 'u1', { ip: '203.0.113.9', expectedAuthEpoch });
  assert.equal(session, null, 'auth_epoch 已变 ⇒ 会话不能签发（返回 null，不是抛错）');
  assert.equal(pool.sessions.length, sessionsBefore, '返回 null 时不得留下半截会话行');
  // GET /api/me 用那枚（从未签出来的）token ⇒ 认不到会话 ⇒ 401（findSessionUser 回 null）。
  assert.equal(await auth.findSessionUser(pool, 'token-that-was-never-minted'), null,
    '没签出的会话不存在 ⇒ 拿任何 token 走读会话都是未认证');
});

test('#1082 对照（防假绿）：认证状态没变时同一 expectedAuthEpoch 能建出会话；不带参数行为逐字不变', async () => {
  const pool = new FakePool({ users: [await unitUser()] });
  const expectedAuthEpoch = await auth.readAuthEpoch(pool, 'u1'); // 0
  const s = await auth.createSession(pool, 'u1', { ip: 'x', expectedAuthEpoch });
  assert.ok(s && typeof s.token === 'string' && s.token.length > 0, 'epoch 没变 ⇒ 条件插入应命中 ⇒ 会话签发');
  assert.equal(pool.sessions.length, 1, '对照用例必须真的插进会话（否则上面那条 null 是假绿）');
  // 不带 expectedAuthEpoch：走逐字不变的 VALUES 分支（既有内部签发会话的调用点）。
  const s2 = await auth.createSession(pool, 'u1', { ip: 'x' });
  assert.ok(s2 && s2.token, '不带 epoch 参数仍应签发会话');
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
    // 第一步：口令过 ⇒ email_code_required + pending_token，邮箱码经 fake mailer 发出。
    const step1 = await (await postJson(s.base, '/api/auth/login', { login: 'alice', password: PASSWORD })).json();
    assert.equal(step1.status, 'email_code_required', '该账号应走邮箱码第二因素（= consume→createSession 那条窗口）');
    assert.ok(step1.pending_token.startsWith('pt_'));
    const code = lastCode(state);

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
    assert.equal(step1.status, 'email_code_required');
    const code = lastCode(state);
    const res = await postJson(s.base, '/api/auth/login/email-code', { pending_token: step1.pending_token, code });
    const body = await res.json();
    assert.equal(res.status, 200, '认证状态没变 ⇒ 第二步应正常签发会话');
    assert.ok(body.user, '正常登录应回用户');
    assert.ok(/fde_session/.test(res.headers.get('set-cookie') || ''), '正常登录必须写会话 cookie');
  } finally {
    await s.close();
  }
});
