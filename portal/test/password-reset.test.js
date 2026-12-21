// issue #1034 后端：自助重设口令（忘记口令）——HTTP 端到端（FakePool + fake mailer provider）。
//
// 判据来源：docs/api/portal.md §2.3c（本单新增）、迁移 0054、`portal/src/password-reset.js` 的契约注释。
// 隔离约定（docs/testing.md §2.1）：注入 fake pool + fake provider，不碰真实 DB / 真实 SMTP。
//   （本仓测试环境没有 `TEST_DATABASE_URL`，真库腿在 `migrate-fresh-db.test.js` 那类文件里整体跳过；
//    本文件因此把判据全押在 FakePool 上——它对 `password_reset_codes` 是**按 SQL 文本真模拟**的，
//    认不出的 SQL 直接抛，不会静默空集把判据变成假绿。）
//
// 判据清单（编号与工单 §5 对齐）：
//   ① 存在的账号 ⇒ 200 + 一封邮件（正文含 6 位码）+ 落一行且 `code_hash` ≠ 明文码
//   ② 不存在的账号 ⇒ 200 且**与 ① 逐字节同形**、一封都没发（防枚举的核心判据）
//   ③ 账号存在但 email 为空 ⇒ 200、不发信
//   ④ 账号 disabled ⇒ 200、不发信
//   ⑤ 发信失败 ⇒ 仍 200 同形、`log.warn` 留痕、审计 `sent:false`（且不落码）
//   ⑥ 发码限流：同 IP 连打 ⇒ 429 + `Retry-After`
//   ⑦ 正确码 + 合法新口令 ⇒ 200；口令真的变了、**全部**会话被吊销、码被消费、`must_change_password=false`
//   ⑧ 码错 / ⑨ 过期码 / ⑩ 尝试用尽 / ⑪ 不存在的 login ⇒ **四个响应逐字节同形**的 401
//   ⑫ 新口令为空 / 超长 ⇒ 400 `validation_failed` + `details.field='new_password'`
//   ⑬ 邮件语言：账号 `locale='en'` + 中文 cookie ⇒ 正文零汉字（与登录验证码同一判据）
//   ⑭ 同一个码用两次 ⇒ 第二次 401（单次消费）
//   ⑮ 非 POST ⇒ 405 `method_not_allowed`（新口径文案 + `en`）
//   ⑯ 审计两条在册，且序列化后搜不到明文码/口令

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

// ---- 夹具生命周期：mkdtemp 与注册 rm 必须在同一条用例内闭环（#880）----
const tmpDirs = [];
function trackTmp(dir) {
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, maxRetries: 3 });
  }
});

const PASSWORD = 'correct horse battery staple';
const NEW_PASSWORD = 'a-brand-new-password-1';
const HAN = /[\u4e00-\u9fff]/;

let passwordHashCache = null;
async function passwordHash() {
  if (!passwordHashCache) passwordHashCache = await auth.hashPassword(PASSWORD);
  return passwordHashCache;
}

/** fake 邮件端口：记录发出的邮件；`state.fail` 可切换成「SMTP 发不出去」。 */
function fakeMailer({ enabled = true } = {}) {
  const state = { enabled, sent: [], fail: false, reason: 'smtp_unreachable' };
  const mailer = {
    get enabled() {
      return state.enabled;
    },
    async send(message) {
      if (!state.enabled) return { ok: false, reason: 'disabled' };
      if (state.fail) return { ok: false, reason: state.reason };
      state.sent.push(message);
      return { ok: true };
    },
  };
  return { mailer, state };
}

function fakeProvider(mailer) {
  return { get: async () => mailer, invalidate() {} };
}

/**
 * 重设场景的账号。两点与登录那套夹具不同，都是**为了让判据有牙**：
 *   * `mail_otp_enabled` 默认 **false**：本文件不测第二因素，关掉它 ⇒ 口令直通、`POST /api/auth/login`
 *     直接发会话 cookie，于是「造两条既有会话」这件事不需要先走一遍邮箱码。
 *   * `must_change_password` 默认 **true**：判据「重设后必须是 false」于是可观测
 *     （缺省成 `undefined` 再断言 `=== false` 就是假绿）。
 */
async function makeUser({
  id = 'u1', login = 'alice', email = 'alice@example.com', status = 'active', locale = null,
} = {}) {
  return {
    id,
    login,
    display_name: 'Alice',
    role: 'fde',
    fde_name: 'alice',
    auth_source: 'local',
    status,
    email,
    password_hash: await passwordHash(),
    password_changed_at: new Date(),
    must_change_password: true,
    totp_secret: null,
    last_totp_step: null,
    mail_otp_enabled: false,
    totp_login_enabled: true,
    file_upload_enabled: true,
    locale,
  };
}

const openServers = new Set();
after(async () => {
  for (const server of [...openServers]) await closeServer(server);
});

async function closeServer(server) {
  openServers.delete(server);
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}

/**
 * @param {{users?: object[], mailer?: object, sendCooldownMaxFailures?: number, log?: object,
 *   passwordResetCode?: object}} [options]
 *   `sendCooldownMaxFailures` 调大 = 「本用例要连打多次发码」（默认 1 = 60s 冷却就是它自己）。
 */
async function startServer({
  users = [], mailer, sendCooldownMaxFailures, sendDailyMaxFailures, verifyMaxFailures, log, passwordResetCode,
} = {}) {
  const staticDir = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'station-static-pwreset-')));
  fs.writeFileSync(path.join(staticDir, 'index.html'), 'SECRET_INDEX');
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 10000 },
    totpRateLimit: {
      maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, perTokenMaxFailures: 5, maxEntries: 10000,
    },
    kdfConcurrency: 2,
    kdfQueueLimit: 100,
    kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128,
    maxPasswordLength: 256,
    staticDir,
    mail: { killSwitch: false },
    // #1034 #1：重设码的 HMAC pepper 来源（生产是 SESSION_SIGNING_KEY，测试给个固定假值即可）。
    previewSessionSigningKey: 'test-pepper',
    loginEmailCode: { ttlSeconds: 600, maxAttempts: 5, resendCooldownSeconds: 60, maxResends: 3 },
    ...(passwordResetCode ? { passwordResetCode } : {}),
    // #1034 限流旋钮：发码冷却 / 发码日上限 / 校验 IP 计数（默认都是「本用例不控」的宽值）。
    ...((sendCooldownMaxFailures != null || sendDailyMaxFailures != null)
      ? {
        passwordResetSendRateLimit: {
          ...(sendCooldownMaxFailures != null ? { cooldownMaxFailures: sendCooldownMaxFailures } : {}),
          ...(sendDailyMaxFailures != null ? { dailyMaxFailures: sendDailyMaxFailures } : {}),
        },
      }
      : {}),
    ...(verifyMaxFailures != null ? { passwordResetVerifyRateLimit: { maxFailures: verifyMaxFailures } } : {}),
  };
  const pool = new FakePool({ users });
  const server = createServer({
    pool,
    config,
    ...(log ? { log } : {}),
    ...(mailer ? { mailerProvider: fakeProvider(mailer) } : {}),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  openServers.add(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  // #1034 #2：`drain()` 等在飞发信任务落定（响应先走、发信后走 ⇒ 断言 sent/审计前必须先 drain）。
  const ctx = server.ctx;
  const drain = () => Promise.all([...ctx.passwordResetSends].map((p) => Promise.resolve(p).catch(() => {})));
  return { server, pool, config, base, ctx, drain, close: async () => { await drain(); await closeServer(server); } };
}

/** 一条链路的常用夹具：一台 server + 一个 fake mailer + 一个可用账号。 */
async function harness({ userOverrides = {}, serverOptions = {} } = {}) {
  const { mailer, state: mailState } = fakeMailer(); // ⚠ 必须解构：`fakeMailer()` 回的是 `{mailer, state}` 这个包，
  // 直接把包当 mailer 传进去 ⇒ `mailer.enabled` 是 undefined ⇒ 通道被当未启用 ⇒ 一封都不发（假绿）。
  const user = await makeUser(userOverrides);
  const server = await startServer({ users: [user], mailer, ...serverOptions });
  return { ...server, mailer, mailState, user };
}

function postJson(base, pathname, body, headers = {}) {
  return fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

const REQUEST_PATH = '/api/auth/password-reset/request';
const VERIFY_PATH = '/api/auth/password-reset/verify';

function requestReset(base, login, headers) {
  return postJson(base, REQUEST_PATH, { login }, headers);
}

function verifyReset(base, { login = 'alice', code, new_password: newPassword = NEW_PASSWORD }, headers) {
  return postJson(base, VERIFY_PATH, { login, code, new_password: newPassword }, headers);
}

/** 从 fake mailer 的最后一封邮件里取 6 位码（正文是唯一出现明文码的地方）。 */
function lastCode(state) {
  const mail = state.sent[state.sent.length - 1];
  assert.ok(mail, '应当至少发出一封邮件');
  const match = String(mail.text).match(/\b(\d{6})\b/);
  assert.ok(match, `邮件正文里应有 6 位码：${mail.text}`);
  return match[1];
}

/** 发码 + 拿码（本单的发码端点每账号每次都铸新码，冷却靠限流器，不靠库里查重）。 */
async function requestAndCode(base, state, login = 'alice', headers, h) {
  const res = await requestReset(base, login, headers);
  assert.equal(res.status, 200, '发码必须 200');
  // #1034 #2：发信已移到响应之后的异步任务 ⇒ 取码前必须 drain 在飞任务（邮件在任务里才写入 fake mailer）。
  if (h?.drain) await h.drain();
  return lastCode(state);
}

function login(base, password = PASSWORD, body = {}) {
  return postJson(base, '/api/auth/login', { login: 'alice', password, ...body });
}

/** 四个 401 分叉的对照物：状态码 + 错误体（逐字段，不是「都 401」）。 */
async function shapeOf(res) {
  return { status: res.status, body: await res.json() };
}

// ---------------------------------------------------------------- ①

test('#1034① 存在的账号 ⇒ 200 恒形状 + 一封含 6 位码的邮件 + 落一行且只存 sha256', async () => {
  const h = await harness();
  try {
    const res = await requestReset(h.base, 'alice');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'code_sent' }, '响应体必须只有这一键（多一个键就多一条枚举信号）');

    await h.drain(); // #1034 #2：发信与码行都在异步任务里落定（重发作废/审计），断言前先 drain。
    assert.equal(h.mailState.sent.length, 1, '必须恰好发出一封');
    const mail = h.mailState.sent[0];
    assert.equal(mail.to, 'alice@example.com');
    const code = lastCode(h.mailState);

    assert.equal(h.pool.passwordResetCodes.length, 1, '必须落一行');
    const row = h.pool.passwordResetCodes[0];
    assert.equal(row.user_id, 'u1');
    assert.notEqual(row.code_hash, code, '库里绝不能是明文码');
    // #1034 #1：存的是 HMAC-SHA256（带 pepper + 绑 userId），不再是裸 sha256。
    assert.equal(row.code_hash, passwordReset.hashCode(code, { userId: 'u1', pepper: 'test-pepper' }), '存的是 HMAC(code|userId|pepper) hex');
    assert.match(row.code_hash, /^[0-9a-f]{64}$/);
    assert.equal(row.max_attempts, 5);
    assert.equal(row.consumed_at, null);
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- ②（防枚举核心）

test('#1034② 不存在的账号 ⇒ 200 且与存在账号**逐字节同形**、一封都没发', async () => {
  // 冷却放到 100，好让同一台 server 上连打两次（默认那把 1 次/60s 会先把第二次打成 429）。
  const h = await harness({ serverOptions: { sendCooldownMaxFailures: 100 } });
  try {
    const known = await requestReset(h.base, 'alice');
    const unknown = await requestReset(h.base, 'carol-does-not-exist');
    assert.equal(known.status, 200);
    assert.equal(unknown.status, 200);
    const knownBody = await known.json();
    const unknownBody = await unknown.json();
    await h.drain(); // #1034 #2：alice 的发信与审计都在异步任务里落定 ⇒ 断言 sent/审计前先 drain。
    assert.equal(
      JSON.stringify(knownBody),
      JSON.stringify(unknownBody),
      '两种账号的响应体必须逐字节相同',
    );
    assert.equal(h.mailState.sent.length, 1, '只有存在的账号会发信');
    assert.equal(h.pool.passwordResetCodes.length, 1, '不存在的账号不落码');

    // 审计里可区分（运维要能查到为什么没发信），但那条区分**只在审计**里。
    const audit = h.pool.audit.filter((a) => a.action === 'auth.password_reset_requested');
    assert.equal(audit.length, 2);
    const byLogin = Object.fromEntries(audit.map((a) => [JSON.parse(a.details).login, JSON.parse(a.details)]));
    assert.equal(byLogin.alice.sent, true);
    assert.equal(byLogin['carol-does-not-exist'].sent, false);
    assert.equal(byLogin['carol-does-not-exist'].reason, 'account_not_found');
  } finally { await h.close(); }
});

test('#1034②b email 为空 / disabled 账号 ⇒ 200、不发信、reason 可区分', async () => {
  const h = await harness({
    userOverrides: { email: '   ' },
    serverOptions: { sendCooldownMaxFailures: 100 },
  });
  try {
    const res = await requestReset(h.base, 'alice');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'code_sent' });
    assert.equal(h.mailState.sent.length, 0);
    assert.equal(h.pool.passwordResetCodes.length, 0);
    const details = JSON.parse(h.pool.audit.find((a) => a.action === 'auth.password_reset_requested').details);
    assert.deepEqual(details, { login: 'alice', sent: false, reason: 'email_not_registered' });
  } finally { await h.close(); }

  const d = await harness({ userOverrides: { status: 'disabled' } });
  try {
    const res = await requestReset(d.base, 'alice');
    assert.equal(res.status, 200, '停用账号也必须 200（否则「这个号存在但被停了」被泄露）');
    assert.deepEqual(await res.json(), { status: 'code_sent' });
    assert.equal(d.mailState.sent.length, 0);
    assert.equal(d.pool.passwordResetCodes.length, 0);
    const details = JSON.parse(d.pool.audit.find((a) => a.action === 'auth.password_reset_requested').details);
    assert.deepEqual(details, { login: 'alice', sent: false, reason: 'account_disabled' },
      '必须走「查到了行但状态不对」这条分支（不是被「查不到」顺路带过的）');
  } finally { await d.close(); }
});

// ---------------------------------------------------------------- ⑤

test('#1034⑤ 发信失败 ⇒ 仍 200 同形 + log.warn + 审计 sent:false（且不把失败报给调用方）', async () => {
  const warns = [];
  const log = { warn: (...a) => warns.push(a.join(' ')), error: () => {}, info: () => {}, log: () => {} };
  const h = await harness({ serverOptions: { log } }); // ⚠ 必须挂在 `serverOptions` 里（`harness` 只认这两个键）
  try {
    h.mailState.fail = true;
    const res = await requestReset(h.base, 'alice');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'code_sent' }, '发信失败与发信成功同形');
    await h.drain(); // #1034 #2：发信失败走异步任务（warn + discardCode + 审计）⇒ 断言前先 drain。
    assert.ok(warns.some((w) => w.includes('password reset code send failed')), '必须留 log.warn');
    const details = JSON.parse(h.pool.audit.find((a) => a.action === 'auth.password_reset_requested').details);
    assert.deepEqual(details, { login: 'alice', sent: false, reason: 'smtp_unreachable' });
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- ⑥

test('#1034⑥ 发码限流：同 IP 连打 ⇒ 429 + Retry-After', async () => {
  const h = await harness(); // 默认冷却 1 次/60s
  try {
    const first = await requestReset(h.base, 'alice');
    assert.equal(first.status, 200);
    const second = await requestReset(h.base, 'alice');
    assert.equal(second.status, 429, '冷却期内第二次必须被夹住');
    assert.equal((await second.json()).error.code, 'rate_limited');
    const retryAfter = Number(second.headers.get('retry-after'));
    assert.ok(Number.isInteger(retryAfter) && retryAfter > 0, `Retry-After 必须是正整数秒，实际 ${second.headers.get('retry-after')}`);

    // 换 login 也算同一 IP ⇒ 照样夹住（防「换用户名绕过 IP 闸」）。
    const other = await requestReset(h.base, 'someone-else');
    assert.equal(other.status, 429);
    assert.equal(h.mailState.sent.length, 1, '被限流时一封都没多发');
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- ⑦

test('#1034⑦ 正确码 + 合法新口令 ⇒ 200；口令真的变了、全部会话被吊销、码被消费、旗标清零', async () => {
  const h = await harness();
  try {
    // 先造**两条**既有会话（判据是「全量」吊销，一条会话证不了「全量」）。
    const a = await login(h.base);
    const b = await login(h.base);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(h.pool.sessions.length, 2);
    assert.ok(h.pool.sessions.every((s) => s.revoked_at === null));
    assert.equal(h.pool.users[0].must_change_password, true, '前置条件：旗标必须是 true，否则「清成 false」是假绿');

    const code = await requestAndCode(h.base, h.mailState);
    const res = await verifyReset(h.base, { code });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });

    assert.ok(h.pool.sessions.every((s) => s.revoked_at !== null), '旧口令的副本必须立刻全部失效');
    assert.equal(h.pool.passwordResetCodes[0].consumed_at !== null, true, '码被消费');
    assert.equal(h.pool.users[0].must_change_password, false, '本人设的口令不该再被强制改密');

    // 口令真的换了：旧口令 401、新口令 200 + cookie。
    const oldPw = await login(h.base);
    assert.equal(oldPw.status, 401);
    assert.equal((await oldPw.json()).error.code, 'invalid_credentials');
    const newPw = await login(h.base, NEW_PASSWORD);
    assert.equal(newPw.status, 200, '新口令必须能登录');
    assert.ok(String(newPw.headers.get('set-cookie') ?? '').startsWith('fde_session_dev='));

    // 审计在册且不含口令。
    const done = h.pool.audit.filter((a) => a.action === 'auth.password_reset_completed');
    assert.equal(done.length, 1);
    assert.equal(done[0].actor_id, 'u1');
    assert.ok(!JSON.stringify(done[0].details).includes(NEW_PASSWORD), '审计绝不记口令');
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- ⑧⑨⑩⑪ 四个 401 同形

test('#1034⑧⑨⑩⑪ 码错 / 过期 / 尝试用尽 / 不存在的 login ⇒ 四个响应逐字节同形的 401', async () => {
  const shapes = [];

  // ⑧ 码错
  {
    const h = await harness();
    try {
      await requestAndCode(h.base, h.mailState);
      shapes.push(await shapeOf(await verifyReset(h.base, { code: '000000' })));
      assert.equal(h.pool.passwordResetCodes[0].attempts, 1, '码错必须落 attempts');
    } finally { await h.close(); }
  }
  // ⑨ 过期（直接把库里那行的 `expires_at` 推早：`now` 由调用方注入，夹具不必 sleep）
  {
    const h = await harness();
    try {
      const code = await requestAndCode(h.base, h.mailState);
      h.pool.passwordResetCodes[0].expires_at = new Date(Date.now() - 1000);
      shapes.push(await shapeOf(await verifyReset(h.base, { code })));
    } finally { await h.close(); }
  }
  // ⑩ 尝试用尽：5 次错码之后，**第 6 次给正确码也一样 401**（与 #449⑥ 同判据）
  {
    const h = await harness();
    try {
      const code = await requestAndCode(h.base, h.mailState);
      for (let i = 0; i < 5; i += 1) {
        const wrong = await verifyReset(h.base, { code: '000000' });
        assert.equal(wrong.status, 401);
      }
      assert.equal(h.pool.passwordResetCodes[0].consumed_at !== null, true, '用尽同时作废');
      shapes.push(await shapeOf(await verifyReset(h.base, { code })));
    } finally { await h.close(); }
  }
  // ⑪ 不存在的 login
  {
    const h = await harness();
    try {
      const code = await requestAndCode(h.base, h.mailState);
      shapes.push(await shapeOf(await verifyReset(h.base, { login: 'nobody-here', code })));
    } finally { await h.close(); }
  }

  const text = shapes.map((s) => JSON.stringify(s));
  assert.ok(text.every((t) => t === text[0]), `四个分叉必须同形（同状态码同码同文案）：\n${text.join('\n')}`);
  assert.equal(shapes[0].status, 401);
  assert.deepEqual(shapes[0].body.error, {
    code: 'password_reset_code_invalid', message: '验证码无效或已过期', retryable: false,
  });
});

// ---------------------------------------------------------------- ⑫

test('#1034⑫ 新口令为空 / 超长 ⇒ 400 validation_failed + details.field=new_password', async () => {
  const h = await harness();
  try {
    const code = await requestAndCode(h.base, h.mailState);
    for (const bad of ['', 'x'.repeat(257), null]) {
      const res = await verifyReset(h.base, { code, new_password: bad });
      assert.equal(res.status, 400, `新口令 ${JSON.stringify(bad)} 必须 400`);
      const body = await res.json();
      assert.equal(body.error.code, 'validation_failed');
      assert.equal(body.error.details.field, 'new_password', '前端靠 field 决定标红哪一格');
    }
    // 形状不合规矩时**不该**动到码（没消费、也没加尝试）——否则一个手滑就把码打废了。
    assert.equal(h.pool.passwordResetCodes[0].consumed_at, null);
    assert.equal(h.pool.passwordResetCodes[0].attempts, 0);
    const ok = await verifyReset(h.base, { code });
    assert.equal(ok.status, 200, '同一枚码在形状修正后仍然可用');
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- ⑬

test('#1034⑬ 邮件语言：账号 locale=en + 请求带中文 cookie ⇒ 正文与主题零汉字', async () => {
  const h = await harness({ userOverrides: { locale: 'en' } });
  try {
    const res = await requestReset(h.base, 'alice', { cookie: 'locale=zh-CN' });
    assert.equal(res.status, 200);
    const mail = h.mailState.sent[0];
    assert.ok(mail, '必须发出信');
    assert.ok(!HAN.test(mail.text), `英文版正文残留汉字：${mail.text}`);
    assert.ok(!HAN.test(mail.subject), `英文版主题残留汉字：${mail.subject}`);
    assert.match(mail.text, /password reset/i, '英文正文必须点明是重设口令');
    assert.match(mail.text, /\b10\b/, '有效期从 ttlSeconds 现算（600s = 10 分钟）');

    // 对照：账号没设过 locale ⇒ 落回请求谈判（中文 cookie 生效），且正文要说清「不是登录验证码」。
    const zh = await harness();
    try {
      await requestReset(zh.base, 'alice', { cookie: 'locale=zh-CN' });
      const m = zh.mailState.sent[0];
      assert.ok(HAN.test(m.text), '中文版正文当然要有汉字');
      assert.ok(m.subject.includes('口令重设'), m.subject);
      assert.ok(m.text.includes('不是登录验证码'), '两种码会同时存在，正文必须点破');
      assert.ok(!/[A-Za-z]{2,}\s+[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(m.text), `中文正文里漂着英文句子：${m.text}`);
    } finally { await zh.close(); }
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- ⑭

test('#1034⑭ 同一个码用两次 ⇒ 第二次 401（单次消费），且与「码错」同形', async () => {
  const h = await harness();
  try {
    const code = await requestAndCode(h.base, h.mailState);
    const first = await verifyReset(h.base, { code });
    assert.equal(first.status, 200);
    const replay = await shapeOf(await verifyReset(h.base, { code }));
    assert.equal(replay.status, 401);
    assert.equal(replay.body.error.code, 'password_reset_code_invalid');

    // 对照物：另一个账号打错码的响应（同形 ⇒ 重放这件事本身不泄露「这枚码曾经有效过」）。
    const other = await harness();
    try {
      await requestAndCode(other.base, other.mailState);
      assert.deepEqual(replay, await shapeOf(await verifyReset(other.base, { code: '000000' })));
    } finally { await other.close(); }
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- ⑮

test('#1034⑮ 非 POST ⇒ 405 method_not_allowed（新口径：中文文案 + en 对）', async () => {
  const h = await harness();
  try {
    for (const pathname of [REQUEST_PATH, VERIFY_PATH]) {
      const res = await fetch(`${h.base}${pathname}`);
      assert.equal(res.status, 405, `${pathname} 的 GET 必须 405`);
      const body = await res.json();
      assert.equal(body.error.code, 'method_not_allowed');
      assert.equal(body.error.message, '请求方法不被允许');
    }
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- ⑯

test('#1034⑯ 审计两条在册：details 只有 login/sent/reason，序列化后搜不到明文码', async () => {
  const h = await harness();
  try {
    const code = await requestAndCode(h.base, h.mailState, 'alice', undefined, h);
    assert.equal((await verifyReset(h.base, { code })).status, 200);
    const requested = h.pool.audit.find((a) => a.action === 'auth.password_reset_requested');
    const completed = h.pool.audit.find((a) => a.action === 'auth.password_reset_completed');
    assert.ok(requested && completed, '两条审计都必须在册');
    assert.deepEqual(Object.keys(JSON.parse(requested.details)).sort(), ['login', 'reason', 'sent']);
    const all = JSON.stringify(h.pool.audit);
    assert.ok(!all.includes(code), `审计里搜不到明文码 ${code}：${all}`);
    assert.ok(!all.includes(passwordReset.hashCode(code, { userId: 'u1', pepper: 'test-pepper' })), '连码哈希都不记（与登录码不同：这枚码能直接改口令）');
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- ⑰（#3）

test('#1034⑰ 重设后待决登录（旧口令过了第一步的 pending）不能再换出会话', async () => {
  const h = await harness();
  try {
    // 造一枚「用旧口令过了第一步、还没走完二因素」的未消费 pending。
    const { token } = await auth.createPendingToken(h.pool, 'u1', { authEpoch: 0, authPolicyEpoch: 0 });
    assert.deepEqual(await auth.findPendingUser(h.pool, token), { userId: 'u1', authPolicyEpoch: 0 }, '前置：pending 现在可用');

    const code = await requestAndCode(h.base, h.mailState, 'alice', undefined, h);
    assert.equal((await verifyReset(h.base, { code })).status, 200);

    // 重设事务应已把该用户的未消费 pending 置 used_at ⇒ 第二步消费它必须失败。
    assert.ok(h.pool.pending.every((p) => p.used_at !== null), '重设后该用户不该再有未消费 pending');
    // #1087：`consumePendingToken` 现在回 `{ userId, authEpoch }`，不可消费仍回 `null` ⇒ 判据不变。
    assert.equal(await auth.consumePendingToken(h.pool, token), null,
      '用旧 pending token 走第二步必须换不出会话');
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- ⑱（#4）

test('#1034⑱ 重发时发信失败 ⇒ 先前那枚仍有效的码仍可 verify 成功（不被锁在流程外）', async () => {
  // 冷却放到 100，好让同一台 server 上连发两次（默认那把 1 次/60s 会先把第二次打成 429）。
  const h = await harness({ serverOptions: { sendCooldownMaxFailures: 100 } });
  try {
    // 1) 首发成功：拿到 code1（库里第一行，未消费）。
    const code1 = await requestAndCode(h.base, h.mailState, 'alice', undefined, h);
    assert.equal(h.pool.passwordResetCodes.length, 1);
    assert.equal(h.pool.passwordResetCodes[0].consumed_at, null);

    // 2) 重发但发信失败：新码铸出→发信失败→discardCode 消费掉本次那枚，旧码应恢复为「最新未消费」。
    h.mailState.fail = true;
    assert.equal((await requestReset(h.base, 'alice')).status, 200);
    await h.drain();
    assert.equal(h.pool.passwordResetCodes.length, 2, '重发确实又插了一行');
    assert.equal(h.pool.passwordResetCodes[1].consumed_at !== null, true, '没送达的新码必须被消费掉（不能遮蔽旧码）');
    assert.equal(h.pool.passwordResetCodes[0].consumed_at, null, '旧码仍未消费');

    // 3) 旧邮件里的 code1 仍能 verify 成功、真的改到口令。
    const v = await verifyReset(h.base, { code: code1 });
    assert.equal(v.status, 200, '发信失败不该把用户锁在流程外：旧码必须还能用');
    assert.deepEqual(await v.json(), { status: 'ok' });
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- ⑲（#6 最重要一条）

test('#1034⑲ 审计写失败 ⇒ 口令/码/会话/待决登录全部回滚（事务原子）', async () => {
  const h = await harness();
  try {
    const code = await requestAndCode(h.base, h.mailState, 'alice', undefined, h);
    await login(h.base); // 造一条既有会话，以便验证回滚
    const { token } = await auth.createPendingToken(h.pool, 'u1', { authEpoch: 0, authPolicyEpoch: 0 });

    const before = {
      passwordHash: h.pool.users[0].password_hash,
      must: h.pool.users[0].must_change_password,
      consumed: h.pool.passwordResetCodes[0].consumed_at,
      sessionRevoked: h.pool.sessions.map((s) => s.revoked_at),
      pendingUsed: h.pool.pending.map((p) => p.used_at),
    };

    h.pool.failAudit = true; // 注入：事务里的审计 INSERT 抛错 ⇒ 触发 ROLLBACK。
    await assert.rejects(() => passwordReset.completePasswordReset(h.pool, {
      userId: 'u1',
      codeHash: passwordReset.hashCode(code, { userId: 'u1', pepper: 'test-pepper' }),
      passwordHash: 'new-hash-must-not-persist',
      audit: { actorId: 'u1', action: 'auth.password_reset_completed', target: 'alice', details: {} },
    }), '审计写失败必须让 completePasswordReset 抛出');

    // 一格都没变。
    assert.equal(h.pool.users[0].password_hash, before.passwordHash, '口令没改');
    assert.notEqual(h.pool.users[0].password_hash, 'new-hash-must-not-persist');
    assert.equal(h.pool.users[0].must_change_password, before.must, '旗标没动');
    assert.equal(h.pool.passwordResetCodes[0].consumed_at, before.consumed, '码没被消费');
    assert.deepEqual(h.pool.sessions.map((s) => s.revoked_at), before.sessionRevoked, '会话没被吊销');
    assert.deepEqual(h.pool.pending.map((p) => p.used_at), before.pendingUsed, '待决登录没被作废');
    // 事务里插的审计被回滚 ⇒ completed 零行。
    assert.equal(h.pool.audit.filter((a) => a.action === 'auth.password_reset_completed').length, 0);
    // 回滚后 pending 仍可消费。
    assert.equal((await auth.consumePendingToken(h.pool, token)).userId, 'u1', '回滚后 pending 仍可用');
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- ⑳（#6 dailySends）

test('#1034⑳ 每日发码上限触发 ⇒ 429 rate_limited（冷却故意放宽，只让日上限夹人）', async () => {
  const h = await harness({ serverOptions: { sendCooldownMaxFailures: 50, sendDailyMaxFailures: 2 } });
  try {
    assert.equal((await requestReset(h.base, 'alice')).status, 200, '第 1 封');
    assert.equal((await requestReset(h.base, 'alice')).status, 200, '第 2 封');
    const third = await requestReset(h.base, 'alice');
    assert.equal(third.status, 429, '日上限 2 ⇒ 第 3 封被夹');
    assert.equal((await third.json()).error.code, 'rate_limited');
    await h.drain();
    assert.equal(h.mailState.sent.length, 2, '被日上限夹住时不多发');
  } finally { await h.close(); }
});

// ---------------------------------------------------------------- ㉑（#6 verify IP）

test('#1034㉑ verify 按 IP 限流触发 ⇒ 429 rate_limited（错码连打到上限）', async () => {
  const h = await harness({ serverOptions: { verifyMaxFailures: 2 } });
  try {
    await requestAndCode(h.base, h.mailState, 'alice', undefined, h);
    // 错码：前 2 次 401（并计数），第 3 次撞 IP 限流 ⇒ 429。
    assert.equal((await verifyReset(h.base, { code: '000000' })).status, 401);
    assert.equal((await verifyReset(h.base, { code: '000000' })).status, 401);
    const third = await verifyReset(h.base, { code: '000000' });
    assert.equal(third.status, 429, 'IP 上限 2 ⇒ 第 3 次撞限流');
    assert.equal((await third.json()).error.code, 'rate_limited');
  } finally { await h.close(); }
});
