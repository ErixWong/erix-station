// 登录认证方式（#449 → #1214 片 1b → #1219 片 3a）：**合取模型**下的 HTTP 端到端回归（FakePool + fake mailer provider）。
//
// 判据来源：docs/api/portal.md §2.2（**合取**的有效因素集合）/§2.3a/§2.3b、issue #449 / #1214 / #1219。
// 隔离约定（docs/testing.md §2.1）：注入 fake pool + fake provider，不碰真实 DB / 真实 SMTP。
//
// 现行模型（**合取**：管理员勾的每一项都要过一遍；没有「二选一」、没有「降级」、也没有「这条登录走哪条路」）：
//   · 有效因素集合由 `requiredFactors` 从**当刻运行时事实**算：`password`（开关，缺键按 true）、
//     `email_code`（开关 `=== true` **且** 有邮箱）、`totp`（绑过密钥 **且** 登录允许 TOTP）；
//     `passwordless` = 集合里没有 `password`（口令不勾即免口令登录）。
//   · 第一步 `POST /api/auth/login` 一律回 `{ status:'pending', pending_token, required, verified, ... }`；
//     **懒发信**——这一步一封邮件都不发，`email_hint` / `email_code_ttl_seconds` / `email_deferred`
//     只在 `required` 含 `email_code` 时出现（码随后由 resend 端点发）。
//   · 邮件码由 `POST /api/auth/login/email-code/resend` 发（前置闸：`required` 必须含 `email_code`，片 3a-1）。
//   · 第二/三步分别是 `/api/auth/login/totp` 与 `/api/auth/login/email-code`（顺序任意）：
//     `verified` 攒齐 `required` 那一刻才建会话，没攒齐就回同一枚 `pending_token` 的 `pending`。
//   · 审计 `auth.login_success` 的 details 是 `{ login, factors, passwordless }`（旧 `method` 四值已退场）。
//
// 下面的编号沿用早期 #449 工单（便于对着历史条目追溯），其中 ③④⑫⑬⑭⑯ 的条文已按现行合取模型改写：
//   ① 口令对 + 无 TOTP + 有邮箱 + 邮件码启用 ⇒ required 含 email_code，resend 发的 6 位码能通过 verifyEmailCode
//   ② 口令错 ⇒ 不发信、401 invalid_credentials
//   ③ 无邮箱 ⇒ `email_code` 不算有效因素（不是「做不成的第二因素」），required 只剩口令，口令直通建会话
//   ④ per-user 开关关闭 ⇒ 该账号的 required 不含 email_code（审计 factors=[password]）；
//      开关打开但邮件通道不可用 ⇒ 503 email_channel_unavailable（**绝不静默降级**）
//   ⑤ 正确码 + 过齐 ⇒ 200 + cookie + password_change_required；同码重放 ⇒ 401
//   ⑥ 错码 5 次 ⇒ 第 6 次给正确码也 401；attempts 落库正确
//   ⑦ 过期 ⇒ 401 email_code_invalid（模块层 reason='expired'）
//   ⑧ 发信失败 ⇒ 503 email_send_failed，且同一 pending_token 还能重试成功
//   ⑨ 重发冷却 ⇒ 429 + Retry-After；重发成功后旧码失效、新码可用
//   ⑩ 审计三条在册，details 序列化后搜不到明文码（正向有 code_hash_prefix）
//   ⑪ 接线判据：ctx 里有 mailerProvider，登录路径读 ctx.mailerProvider.get()（防 #331「没人读的光纤」）
//   ⑫ `requiredFactors` 三开关合取的参数化表 + 6 位码生成 / email_hint 脱敏口径
//   ⑬ 模块层重放保护：同一 pending + 同一码，第二次 verifyEmailCode 必须 ok:false
//   ⑭ 邮件通道不可用 / 发信限流占满：第一步照旧 pending（懒发信不试发），resend 才 503 / 429
//   ⑮ 同一 pending_token 单次消费：过齐即作废，之后再交任一因素 ⇒ 401 pending_expired
//   ⑯ 审计 details 的 factors 说清过了哪几项（旧 method 四值整体退场，没有 email_code_alt）
//   ⑰~ 邮件单语 / 账号 locale 优先（issue #1031）；「#1214」「#1219 片 3b 返修」那几条用例不在编号序列里。

import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import * as auth from '../src/auth.js';
import * as loginEmailCode from '../src/login-email-code.js';
import { maskEmail } from '../src/mailer.js';
import * as totp from '../src/totp.js';
import * as loginAudit from '../src/login-audit.js';
import { FakePool } from './fake-pool.js';

// ---- 夹具生命周期：mkdtemp 与注册 rm 必须在同一条用例内闭环（#880）----
// 本文件建的每一个 /tmp 目录都进 tmpDirs；漏一个就会在 /tmp 留下 station-static-emailcode-*，
// 而 scripts/check-tmp-hygiene.mjs 正是数这个名字（增量口径：本轮新增必须为 0）。
const tmpDirs = [];
function trackTmp(dir) {
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    // rmSync 必须是真语句：注释掉它 while 就空转成死循环（#880 批一踩过）。
    fs.rmSync(tmpDirs.pop(), { recursive: true, maxRetries: 3 });
  }
});

const PASSWORD = 'correct horse battery staple';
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

/** `createServer({ mailerProvider })` 的形状（生产是 `createMailProvider`，本文件不测那一层）。 */
function fakeProvider(mailer) {
  return { get: async () => mailer, invalidate() {} };
}

async function makeUser({
  id = 'u1', login = 'alice', email = 'alice@example.com', totpSecret = null,
  mailOtpEnabled = true, totpLoginEnabled = true, locale = null,
  // #1214 片 1b：免口令第一步的两个判据位（缺省即存量形态：口令可用、不被要求改密）。
  passwordLoginEnabled = true, mustChangePassword = false,
} = {}) {
  return {
    id,
    login,
    display_name: 'Alice',
    role: 'fde',
    fde_name: 'alice',
    auth_source: 'local',
    status: 'active',
    email,
    password_hash: await passwordHash(),
    totp_secret: totpSecret,
    last_totp_step: null,
    // 2026-11-06：per-user 邮件验证码开关（迁移 0028）现在是**唯一**判据 ⇒ 夹具默认开，
    // 否则这个文件里所有「走邮箱码」的用例都会退化成口令直通（那是夹具问题，不是产品行为）。
    mail_otp_enabled: mailOtpEnabled,
    // feat-261110-02（迁移 0030）：「允许用 TOTP 登录」。默认 **true** = 该列的 DEFAULT，
    // 于是这个文件里所有既有用例（都没声明这一位）跑的就是升级后的存量形态：绑了就能用。
    totp_login_enabled: totpLoginEnabled,
    // #1214 片 1b（迁移 0063）：`password_login_enabled = false` ⇒ 这个号走**免口令**路径。
    password_login_enabled: passwordLoginEnabled,
    must_change_password: mustChangePassword,
    // #1031 第 1 片：验证码邮件的语言权威。默认 `null` = 从没设过 ⇒ 落回请求谈判（⇒ zh-CN），
    // 于是所有既有用例跑的还是「没设过语言」的存量形态。
    locale,
  };
}

async function startServer({
  users = [], mailer, loginEmailCodeOverrides = {}, emailSendRateLimit,
  // #1214 片 1b：免口令路径只在「请求打在用户面 host」时放行（`requestHostname(req)` 比对
  // `baseUrlHostname(config.portalPublicBaseUrl)`）。**不传 = 没配** ⇒ 两个 null ⇒ fail-closed。
  portalPublicBaseUrl, loginRateLimit, pool: poolOverride,
} = {}) {
  const staticDir = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'station-static-emailcode-')));
  fs.writeFileSync(path.join(staticDir, 'index.html'), 'SECRET_INDEX');
  fs.mkdirSync(path.join(staticDir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'app', 'index.html'), 'SECRET_VUE_INDEX');
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: loginRateLimit ?? { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 10000 },
    totpRateLimit: {
      maxFailures: 5,
      windowMs: 15 * 60 * 1000,
      blockMs: 60 * 1000,
      perTokenMaxFailures: 5,
      maxEntries: 10000,
    },
    kdfConcurrency: 2,
    kdfQueueLimit: 100,
    kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128,
    maxPasswordLength: 256,
    staticDir,
    // 生产里 `config.mail` 来自 loadConfig（只有急停开关）；SMTP 参数在 DB。
    mail: { killSwitch: false },
    loginEmailCode: {
      ttlSeconds: 600,
      maxAttempts: 5,
      resendCooldownSeconds: 60,
      maxResends: 3,
      ...loginEmailCodeOverrides,
    },
    // #449 尾巴：「发信限流当下被占满」是「当下能不能发码」的一条判据（resend 时才试发），
    // 测试要能把这把闸单独调小。
    ...(emailSendRateLimit ? { emailSendRateLimit } : {}),
    ...(portalPublicBaseUrl !== undefined ? { portalPublicBaseUrl } : {}),
  };
  const pool = poolOverride ?? new FakePool({ users });
  const provider = fakeProvider(mailer);
  const server = createServer({ pool, config, mailerProvider: provider });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  openServers.add(server); // 见上面的注册表注释：断言抛了也没人 close ⇒ 事件循环永不空
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    server,
    pool,
    config,
    base,
    close: () => closeServer(server),
  };
}

/**
 * 收摊一台服务器：先掐掉连接（含 fetch 的 keep-alive），否则 `close()` 会一直等不到回调。
 * 幂等（重复调用 / 已关掉都不抛）。
 */
async function closeServer(server) {
  openServers.delete(server);
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}

/**
 * **每个**开出来的 server 都登记在这里，`after` 一律收摊。
 * 为什么必须有：`choiceWithDisabledSmtp` / `choiceWithSaturatedSendLimiter` 这类夹具 helper 是
 * 「先开 server 再断言」的（夹具自己也要自证非空操作），而断言一抛就轮不到调用方的 `finally`
 * ⇒ server 泄漏 ⇒ `node --test` 跑完全部用例后事件循环仍不空 ⇒ **进程挂到超时才被杀**
 * （实测：变异把红打出来之后仍然挂满 300s，rc=124）。绿灯时看不出来，红灯时才要命。
 */
const openServers = new Set();
after(async () => {
  for (const server of [...openServers]) await closeServer(server);
});

function postJson(base, pathname, body, headers = {}) {
  return fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function login(base, body = { login: 'alice', password: PASSWORD }) {
  return postJson(base, '/api/auth/login', body);
}

/** 从 fake mailer 的最后一封邮件里取 6 位码（正文是唯一出现明文码的地方）。 */
function lastCode(state) {
  const mail = state.sent[state.sent.length - 1];
  assert.ok(mail, '应当至少发出一封邮件');
  const match = String(mail.text).match(/\b(\d{6})\b/);
  assert.ok(match, `邮件正文里应有 6 位码：${mail.text}`);
  return match[1];
}

/**
 * 懒发信（工单 feat-261110-01）之后的「拿一枚可用的码」：`second_factor_choice` 第一步**不发**，
 * 第一封由 resend 端点发出（= 前端 `switchFactor('email')` 走的那一步）。
 * 直发分支（`email_code_required`）第一步已经发过 ⇒ 不多调一次端点（否则白吃 60s 冷却）。
 */
/**
 * #1214 片 1b：第一步**懒发信**（一封都不发）⇒ 拿第一枚码必须走一次 resend 端点。
 */
async function firstCode(base, step1Body, state) {
  assert.equal(step1Body.status, 'pending', '第一步应当一律回 pending');
  const res = await postJson(base, '/api/auth/login/email-code/resend', { pending_token: step1Body.pending_token });
  assert.equal(res.status, 200, 'resend 必须能把第一封验证码发出去');
  return lastCode(state);
}

async function emailCodeAt(base, body, state) {
  if (body.email_deferred === true) {
    const res = await postJson(base, '/api/auth/login/email-code/resend', { pending_token: body.pending_token });
    assert.equal(res.status, 200, '切到邮箱档时第一封必须发得出去');
  }
  return lastCode(state);
}

// ---------------------------------------------------------------------------
// ① email_code_required + 码真的落库（hash）且可用
// ---------------------------------------------------------------------------

test('#449① 口令对 + 无 TOTP + 有邮箱 + 邮件通道启用 ⇒ pending（还差 email_code），resend 发的 6 位码可通过校验', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({ users: [await makeUser()], mailer });
  try {
    const res = await login(s.base);
    assert.equal(res.status, 200);
    const body = await res.json();
    // #1214 片 1b：第一步状态一律 `pending`，`required` 说清还差哪几项。
    assert.equal(body.status, 'pending');
    assert.deepEqual(body.required, ['password', 'email_code']);
    assert.deepEqual(body.verified, ['password']);
    assert.ok(body.pending_token.startsWith('pt_'), 'pending_token 前缀与 TOTP 路径一致');
    assert.equal(body.expires_in, 600, 'expires_in = max(pending 120s, 码 600s)');
    assert.equal(body.email_hint, 'a***@e***.com');
    assert.equal(body.email_code_ttl_seconds, 600);
    assert.equal(body.email_deferred, true, '第一步懒发信（一封都不发）');
    assert.equal(res.headers.get('set-cookie'), null, '第二步没走完不得发会话');
    assert.equal(state.sent.length, 0, '第一步不发信');

    // 码由 resend 端点发（懒发信的兑现点）。
    const resent = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: body.pending_token });
    assert.equal(resent.status, 200, 'resend 应发出第一封');
    assert.equal(state.sent.length, 1, '恰发一封');
    assert.equal(state.sent[0].to, 'alice@example.com');
    assert.match(String(state.sent[0].subject), /验证码/);

    assert.equal(s.pool.emailCodes.length, 1, '库里恰一条码');
    assert.equal(s.pool.emailCodes[0].consumed_at, null);
    const code = lastCode(state);
    assert.equal(s.pool.emailCodes[0].code_hash, loginEmailCode.hashEmailCode(code), '落库的是 sha256(码)，不是明文');
    assert.notEqual(s.pool.emailCodes[0].code_hash, code);

    const verified = await loginEmailCode.verifyEmailCode(s.pool, {
      pendingTokenHash: auth.hashToken(body.pending_token),
      code,
    });
    assert.deepEqual(verified, { ok: true });
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// ② 口令错：不发信
// ---------------------------------------------------------------------------

test('#449② 口令错 ⇒ 401 invalid_credentials，且一封邮件都不发', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({ users: [await makeUser()], mailer });
  try {
    const res = await login(s.base, { login: 'alice', password: 'wrong password' });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'invalid_credentials');
    assert.equal(state.sent.length, 0, '口令都没过，不许发信');
    assert.equal(s.pool.emailCodes.length, 0);
    assert.equal(s.pool.pending.length, 0, '也不许建 pending');
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// ③ 无邮箱：409，且绝不静默退回口令
// ---------------------------------------------------------------------------

test('#1214 片 1b｜账号无邮箱 ⇒ 邮件码不算「勾上的因素」⇒ required 只剩口令，口令直通建会话', async () => {
  // 旧行为是 409 `email_not_registered`（那时邮件码是唯一第二因素，缺邮箱就做不成第二因素）。
  // 片 1b 之后判据是 `requiredFactors`：**没邮箱 = 这条路不可用 ⇒ 该因素不计入勾选集合**，
  // 于是「只有邮件码勾着、却没有邮箱」⇒ factors 里没有 email_code ⇒ 只剩口令 ⇒ 直通。
  const { mailer, state } = fakeMailer();
  const s = await startServer({ users: [await makeUser({ email: null })], mailer });
  try {
    const res = await login(s.base);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'authenticated');
    assert.equal(state.sent.length, 0, '没有邮箱 ⇒ 一封都不发');
    assert.equal(s.pool.emailCodes.length, 0);
    assert.equal(s.pool.pending.length, 0, '不建 pending');
    assert.equal(s.pool.sessions.length, 1, '口令直通建会话');
    assert.ok(/fde_session_dev=/.test(res.headers.get('set-cookie') ?? ''), '发 cookie');
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// ④ 邮件通道未启用：现状 authenticated，审计 method 标明没有第二因素
// ---------------------------------------------------------------------------

// 2026-11-06 口径变更：判据从「全局 transport 开没开」变成「**per-user 开关**开没开」（迁移 0028）。
// 全局 transport 退化成 SMTP 连接配置，不再是否决条件 —— 下面两条分别钉这两半。
test('#449④ per-user 开关关闭 ⇒ 口令直通（审计 factors=[password]）', async () => {
  const { mailer, state } = fakeMailer({ enabled: true });
  const s = await startServer({ users: [await makeUser({ mailOtpEnabled: false })], mailer });
  try {
    const res = await login(s.base);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'authenticated');
    assert.equal(body.password_change_required, false);
    const setCookie = res.headers.get('set-cookie');
    assert.ok(setCookie?.startsWith('fde_session_dev='), '直通分支发 cookie');
    assert.equal(state.sent.length, 0);
    assert.equal(s.pool.emailCodes.length, 0);

    const audits = s.pool.audit.filter((a) => a.action === 'auth.login_success');
    assert.equal(audits.length, 1);
    const details = JSON.parse(audits[0].details);
    // #1214 片 1b：`method` 退场 ⇒ `{ login, factors, passwordless, at }`。
    assert.deepEqual(details.factors, ['password']);
    assert.equal(details.passwordless, false);
    assert.ok(!JSON.stringify(details).includes(PASSWORD), '审计不含口令');
    assert.ok(!JSON.stringify(details).includes(setCookie.split('=')[1].split(';')[0]), '审计不含 session token');
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// ⑤ 正确码建会话；同码重放 401
// ---------------------------------------------------------------------------

test('#449④b per-user 开关打开但邮件通道不可用 ⇒ 503 email_channel_unavailable（**绝不静默降级到口令**）', async () => {
  // 这是「全局 transport 不再是功能闸」的代价：开关开着就必须能发信，发不了要明说，
  // 不能让用户以为自己过了第二因素（静默降级是安全洞）。
  const { mailer, state } = fakeMailer({ enabled: false });
  const s = await startServer({ users: [await makeUser({ mailOtpEnabled: true })], mailer });
  try {
    const res = await login(s.base);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.error.code, 'email_channel_unavailable');
    assert.equal(state.sent.length, 0);
    assert.equal(s.pool.emailCodes.length, 0, '没发信就不许留下码');
    assert.equal(res.headers.get('set-cookie'), null, '更不许发会话 cookie');
  } finally {
    await s.close();
  }
});

test('#449⑤ 正确码 ⇒ 200 + Set-Cookie + password_change_required（布尔）；同码重放 ⇒ 401', async () => {
  const { mailer, state } = fakeMailer();
  const user = await makeUser();
  user.must_change_password = true;
  const s = await startServer({ users: [user], mailer });
  try {
    const step1 = await (await login(s.base)).json();
    const code = await firstCode(s.base, step1, state);

    const step2 = await postJson(s.base, '/api/auth/login/email-code', { pending_token: step1.pending_token, code });
    assert.equal(step2.status, 200, await step2.clone().text());
    const setCookie = step2.headers.get('set-cookie');
    assert.ok(setCookie?.startsWith('fde_session_dev='));
    const body = await step2.json();
    assert.equal(typeof body.password_change_required, 'boolean', '必须出现且是布尔（与 §2.3 同口径）');
    assert.equal(body.password_change_required, true, '受限账号的旗标要在发会话的那一刻带出去');
    // #472 片 A：登录响应的 user DTO 新增 `file_upload_enabled`（四条路径共用的构造点），
    // 键集因此多一项 —— 这一行就是「新增键必须同时改这条用例」的那一处（方案 A3 的注释）。
    assert.deepEqual(Object.keys(body.user).sort(), ['auth_source', 'display_name', 'fde_name', 'file_upload_enabled', 'id', 'is_admin', 'locale', 'login', 'role', 'role_id', 'role_name']);

    const token = setCookie.split(';')[0].split('=')[1];
    const me = await fetch(`${s.base}/api/me`, { headers: { cookie: `fde_session_dev=${token}` } });
    assert.equal(me.status, 200, '拿到的 cookie 真的能用');

    // 同码重放：这一步先命中「pending 已被消费」（成功校验会原子消费 pending）⇒ 401 pending_expired
    // （§2.3a：pending 无效/已用/过期一律这个码；「码被消费」由 §2.3a 的 email_code_invalid 兜另一半）。
    const replay = await postJson(s.base, '/api/auth/login/email-code', { pending_token: step1.pending_token, code });
    assert.equal(replay.status, 401);
    assert.equal((await replay.json()).error.code, 'pending_expired');
    assert.equal(s.pool.sessions.length, 1, '重放不得再建第二个会话');
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// ⑥ 尝试上限：5 次错码后即使给正确码也 401
// ---------------------------------------------------------------------------

test('#449⑥ 错码 5 次 ⇒ 第 6 次即使给正确码也 401（码已作废）；attempts 落库正确', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({ users: [await makeUser()], mailer });
  try {
    const step1 = await (await login(s.base)).json();
    const code = await firstCode(s.base, step1, state);

    for (let i = 0; i < 5; i += 1) {
      const res = await postJson(s.base, '/api/auth/login/email-code', {
        pending_token: step1.pending_token,
        code: '000000',
      });
      assert.equal(res.status, 401, `第 ${i + 1} 次错码应 401`);
      assert.equal((await res.json()).error.code, 'email_code_invalid');
      assert.equal(s.pool.emailCodes[0].attempts, i + 1, `第 ${i + 1} 次后 attempts 应为 ${i + 1}`);
    }
    assert.ok(s.pool.emailCodes[0].consumed_at, '达到上限时同一条语句作废该码');

    const sixth = await postJson(s.base, '/api/auth/login/email-code', {
      pending_token: step1.pending_token,
      code,
    });
    assert.equal(sixth.status, 401, '码已作废，正确码也不再接受');
    const body = await sixth.json();
    assert.equal(body.error.code, 'email_code_invalid');
    assert.equal(s.pool.sessions.length, 0);

    // too_many_attempts 的 message 口径：正常路径下第 6 次命中 not_found（第 5 次就把码作废了），
    // 所以这里直接构造「attempts 已到上限但还没消费」的库态，钉住「message 要说清重走第一步」。
    const step2 = await (await login(s.base)).json();
    const code2 = await firstCode(s.base, step2, state);
    s.pool.emailCodes[s.pool.emailCodes.length - 1].attempts = 5;
    const exhausted = await postJson(s.base, '/api/auth/login/email-code', { pending_token: step2.pending_token, code: code2 });
    assert.equal(exhausted.status, 401);
    const exhaustedBody = await exhausted.json();
    assert.equal(exhaustedBody.error.code, 'email_code_invalid');
    assert.match(exhaustedBody.error.message, /重新登录/, 'too_many_attempts 的 message 要说清要重走第一步');
    assert.ok(s.pool.emailCodes[s.pool.emailCodes.length - 1].consumed_at, '用尽的码顺手作废（幂等）');
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// ⑦ 过期
// ---------------------------------------------------------------------------

test('#449⑦ 码过期 ⇒ 401 email_code_invalid（模块层 reason=expired）', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({ users: [await makeUser()], mailer });
  try {
    const step1 = await (await login(s.base)).json();
    const code = await firstCode(s.base, step1, state);

    // 模块层：把 now 推到 TTL 之后 ⇒ expired（不用 sleep）
    const expiredAt = new Date(Date.now() + 601 * 1000);
    const moduleResult = await loginEmailCode.verifyEmailCode(s.pool, {
      pendingTokenHash: auth.hashToken(step1.pending_token),
      code,
      now: expiredAt,
    });
    assert.deepEqual(moduleResult, { ok: false, reason: 'expired' });

    // HTTP 层：把库里的 expires_at 改到过去（handler 用的是 new Date()）
    s.pool.emailCodes[0].expires_at = new Date(Date.now() - 1000);
    const res = await postJson(s.base, '/api/auth/login/email-code', { pending_token: step1.pending_token, code });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'email_code_invalid', '文档 §2.3a：过期与码错同一个码');
    assert.equal(s.pool.emailCodes[0].consumed_at, null, '过期不写 consumed_at（只是时间过了）');
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// ⑧ 发信失败：503，pending 保留，同一 token 重试成功
// ---------------------------------------------------------------------------

test('#449⑧ 发信失败 ⇒ 503 email_send_failed，**立刻**重发即成功（不吃 60s 冷却）', async () => {
  // ⚠ 本用例**不覆盖 `resendCooldownSeconds`**（生产默认 60s）：旧实现「先插码再发信」会让
  // 503 之后的重试撞上自己插的那行的 created_at ⇒ 429，本用例当场红（评审返修 ①）。
  // #1214 片 1b：第一步懒发信（一封都不发）⇒ 发信失败只可能发生在 resend 端点。
  const { mailer, state } = fakeMailer();
  state.fail = true;
  const s = await startServer({ users: [await makeUser()], mailer });
  try {
    const step1Res = await login(s.base);
    assert.equal(step1Res.status, 200, '第一步不发信 ⇒ 不受 SMTP 故障影响');
    const step1Body = await step1Res.json();
    assert.equal(step1Body.status, 'pending');
    assert.equal(step1Body.email_deferred, true);
    const res = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: step1Body.pending_token });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.error.code, 'email_send_failed');
    assert.equal(body.error.retryable, true);
    assert.equal(res.headers.get('set-cookie'), null);
    // #1214 片 1b：发信在 resend 端点 ⇒ 客户端本来就握着 pending_token（不必在 503 里回带），
    // 「pending 不作废、点重试即可」这条协议照旧成立。
    const pendingToken = step1Body.pending_token;
    assert.equal(s.pool.pending.length, 1, 'pending 必须保留（用户不必重输口令）');
    assert.equal(s.pool.pending[0].used_at, null);
    assert.equal(state.sent.length, 0);
    // 顺序契约：发信失败时**库里一条码行都没有**（冷却起算点不该由「没收到的那封信」产生）
    assert.equal(s.pool.emailCodes.length, 0, '发信失败不得留下码行（否则重试被自己的 created_at 卡 60s）');
    assert.ok(
      s.pool.audit.some((a) => a.action === 'auth.email_code_failed'),
      '发信失败要留审计',
    );

    // 修好 SMTP 后**立刻**重发同一 pending ⇒ 成功（生产默认 60s 冷却不适用于「首次发信的重试」）
    state.fail = false;
    const resent = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: pendingToken });
    assert.equal(resent.status, 200, await resent.clone().text());
    assert.equal(s.pool.emailCodes.length, 1, '重发成功后才落一行');
    const code = lastCode(state);
    const verified = await postJson(s.base, '/api/auth/login/email-code', { pending_token: pendingToken, code });
    assert.equal(verified.status, 200, await verified.clone().text());
    assert.ok(verified.headers.get('set-cookie'), '重试成功后发会话');
  } finally {
    await s.close();
  }
});

test('#1214 片 1b｜发信也过发信限流（`email:<ip>` 同一把闸）：超限 ⇒ 429 且不发信', async () => {
  // #1214 片 1b：第一步懒发信 ⇒ 每一次发信都是 **resend**（冷却/次数上限在这里调到不生效，
  // 只钉「`email:<ip>` 这把闸」）。默认 20 次 / 15 分钟：第 21 次发信必须被挡，且不发信。
  const { mailer, state } = fakeMailer();
  const s = await startServer({
    users: [await makeUser()],
    mailer,
    loginEmailCodeOverrides: { resendCooldownSeconds: 0, maxResends: 999 },
  });
  try {
    const attempts = 20;
    for (let i = 0; i < attempts; i += 1) {
      const step1 = await (await login(s.base)).json();
      assert.equal(step1.status, 'pending', `第 ${i + 1} 次第一步应成功`);
      const ok = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: step1.pending_token });
      assert.equal(ok.status, 200, `第 ${i + 1} 次发信应成功`);
    }
    const step1 = await (await login(s.base)).json();
    const blocked = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: step1.pending_token });
    assert.equal(blocked.status, 429, '发信必须过 `email:<ip>` 这把闸');
    const body = await blocked.json();
    assert.equal(body.error.code, 'rate_limited');
    assert.ok(Number(blocked.headers.get('retry-after')) > 0, '429 必须带 Retry-After');
    assert.equal(state.sent.length, attempts, '被挡的那次不发信');
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// ⑨ 重发冷却 / 旧码失效 / 新码可用 / 次数上限
// ---------------------------------------------------------------------------

test('#449⑨ 重发冷却 ⇒ 429 + Retry-After；重发成功后旧码失效、新码可用', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({ users: [await makeUser()], mailer });
  try {
    const step1 = await (await login(s.base)).json();
    const oldCode = await firstCode(s.base, step1, state);

    const cooling = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: step1.pending_token });
    assert.equal(cooling.status, 429);
    assert.equal((await cooling.json()).error.code, 'rate_limited');
    assert.ok(Number(cooling.headers.get('retry-after')) > 0, '429 必须带 Retry-After（秒）');
    assert.equal(state.sent.length, 1, '冷却期内不发信');

    // 把最近一条码的 created_at 拨回 61s 前（不 sleep）
    s.pool.emailCodes[0].created_at = new Date(Date.now() - 61 * 1000);
    const resent = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: step1.pending_token });
    assert.equal(resent.status, 200, await resent.clone().text());
    const resentBody = await resent.json();
    assert.equal(resentBody.expires_in, 600);
    assert.equal(resentBody.resend_after, 60);
    assert.equal(state.sent.length, 2, '重发成功 ⇒ 第二封');

    const newCode = lastCode(state);
    assert.notEqual(newCode, oldCode, '重发必须换新码');
    assert.equal(s.pool.emailCodes.length, 2);
    assert.ok(s.pool.emailCodes[0].consumed_at, '旧码被作废（consumed_at 置上）');

    // 旧码：已不是「最新未消费」⇒ 按 mismatch 拒绝（旧行已消费，新行 hash 不同）
    const oldResult = await loginEmailCode.verifyEmailCode(s.pool, {
      pendingTokenHash: auth.hashToken(step1.pending_token),
      code: oldCode,
    });
    assert.equal(oldResult.ok, false);
    assert.equal(oldResult.reason, 'mismatch');

    const verified = await postJson(s.base, '/api/auth/login/email-code', {
      pending_token: step1.pending_token,
      code: newCode,
    });
    assert.equal(verified.status, 200, await verified.clone().text());
  } finally {
    await s.close();
  }
});

test('#449⑨b 重发次数上限 ⇒ 429 rate_limited（Retry-After 仍在）', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({
    users: [await makeUser()],
    mailer,
    loginEmailCodeOverrides: { resendCooldownSeconds: 0, maxResends: 2 },
  });
  try {
    const step1 = await (await login(s.base)).json();
    // #1214 片 1b：第一步懒发信 ⇒ 「第一封」也是 resend 发的 ⇒ 允许 1 次首封 + maxResends(2) 次重发 = 3 次成功。
    for (let i = 0; i < 3; i += 1) {
      const ok = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: step1.pending_token });
      assert.equal(ok.status, 200, `第 ${i + 1} 次发信应成功`);
      assert.equal(ok.headers.get('retry-after'), null);
    }
    const blocked = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: step1.pending_token });
    assert.equal(blocked.status, 429);
    const body = await blocked.json();
    assert.equal(body.error.code, 'rate_limited');
    assert.match(body.error.message, /重发次数/);
    assert.ok(Number(blocked.headers.get('retry-after')) >= 1, '429 必须带 Retry-After');
    assert.equal(state.sent.length, 3, '1 封首信 + 2 次重发 = 3 封');
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// ⑩ 审计：三条在册，且序列化后搜不到明文码
// ---------------------------------------------------------------------------

test('#449⑩ 审计 email_code_sent / verified / failed 在册，details 里搜不到明文码', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({ users: [await makeUser()], mailer, loginEmailCodeOverrides: { resendCooldownSeconds: 0 } });
  try {
    const step1 = await (await login(s.base)).json();
    const code = await firstCode(s.base, step1, state);
    const verified = await postJson(s.base, '/api/auth/login/email-code', { pending_token: step1.pending_token, code });
    assert.equal(verified.status, 200);

    const actions = s.pool.audit.map((a) => a.action);
    assert.ok(actions.includes('auth.email_code_sent'), '发信审计在册');
    assert.ok(actions.includes('auth.email_code_verified'), '校验成功审计在册');
    assert.ok(actions.includes('auth.login_success'));

    const sentAudit = s.pool.audit.find((a) => a.action === 'auth.email_code_sent');
    const sentDetails = JSON.parse(sentAudit.details);
    assert.equal(sentDetails.code_hash_prefix, loginEmailCode.hashEmailCode(code).slice(0, 12), '正向：有 12 位哈希前缀');
    assert.equal(sentDetails.code_hash_prefix.length, 12);
    assert.equal(sentDetails.email_hint, 'a***@e***.com');
    assert.ok(sentDetails.expires_at);

    // 反向：整个审计表序列化后不含明文码（也不含邮件正文/口令）
    const serialized = JSON.stringify(s.pool.audit);
    assert.ok(!serialized.includes(code), `审计里出现了明文码 ${code}`);
    assert.ok(!serialized.includes(PASSWORD), '审计里出现口令');
    assert.ok(!serialized.includes('登录验证码是'), '审计里出现邮件正文');

    // 发信失败也要留一条（reason 摘要，不含正文）：SMTP 坏掉后重发 ⇒ 503 + email_code_failed
    const step2 = await (await login(s.base)).json();
    assert.equal(step2.status, 'pending', '#1214 片 1b：第一步状态一律 pending');
    assert.deepEqual(step2.required, ['password', 'email_code']);
    state.fail = true;
    const failedLogin = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: step2.pending_token });
    assert.equal(failedLogin.status, 503);
    assert.equal((await failedLogin.json()).error.code, 'email_send_failed');
    const failedAudit = s.pool.audit.find((a) => a.action === 'auth.email_code_failed');
    assert.ok(failedAudit, '发信失败审计在册');
    const failedDetails = JSON.parse(failedAudit.details);
    assert.equal(failedDetails.reason, 'smtp_unreachable');
    assert.ok(!JSON.stringify(failedAudit).includes('登录验证码是'));
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// ⑬ 模块层重放保护：同一 pending + 同一码，第二次必须被拒（钉住成功分支 UPDATE 的谓词）
// ---------------------------------------------------------------------------

/**
 * 模拟「两个请求都在消费前读到了同一行」：第一次 SELECT 的结果缓存下来，后续 SELECT 原样回放。
 * 这样第二次 `verifyEmailCode` 一定会走到那条 `UPDATE … WHERE consumed_at IS NULL …`——
 * 少了谓词它就会**再消费一次并返回 ok:true**，用例当场红（纯串行调用测不到这一点：
 * 串行时第二次的 SELECT 已经查不到未消费行，走的是 `not_found` 短路）。
 */
class StaleReadPool extends FakePool {
  constructor(options) {
    super(options);
    this.cachedLatest = null;
    this.servedCache = 0;
  }

  async query(sql, params = []) {
    const isLatestUnconsumed = sql.includes('FROM login_email_codes')
      && sql.includes('pending_token_hash = $1 AND consumed_at IS NULL');
    if (!isLatestUnconsumed) return super.query(sql, params);
    if (this.cachedLatest) {
      this.servedCache += 1;
      return { rows: this.cachedLatest, rowCount: this.cachedLatest.length };
    }
    const result = await super.query(sql, params);
    this.cachedLatest = result.rows;
    return result;
  }
}

test('#449⑬ 模块层重放保护：同一 pending + 同一码，第二次 verifyEmailCode 必须 ok:false', async () => {
  const pendingTokenHash = 'a'.repeat(64);
  const code = '123456';

  // ① 串行（真实请求序列）：第二次连「未消费行」都查不到 ⇒ not_found。
  const serial = new FakePool({});
  await loginEmailCode.createEmailCode(serial, { pendingTokenHash, code, ttlSeconds: 600, maxAttempts: 5 });
  assert.deepEqual(await loginEmailCode.verifyEmailCode(serial, { pendingTokenHash, code }), { ok: true });
  const second = await loginEmailCode.verifyEmailCode(serial, { pendingTokenHash, code });
  assert.equal(second.ok, false, '同一枚码只能消费一次');
  assert.ok(serial.emailCodes[0].consumed_at, '第一次成功即写 consumed_at');

  // ② 并发（两个请求都在消费前读到同一行）：靠 UPDATE 的 `AND consumed_at IS NULL` 只放行一个。
  const racy = new StaleReadPool({});
  await loginEmailCode.createEmailCode(racy, { pendingTokenHash, code, ttlSeconds: 600, maxAttempts: 5 });
  const first = await loginEmailCode.verifyEmailCode(racy, { pendingTokenHash, code });
  const replay = await loginEmailCode.verifyEmailCode(racy, { pendingTokenHash, code });
  assert.equal(racy.servedCache >= 1, true, '第二次读必须走缓存回放（否则这条断言测不到 UPDATE 谓词）');
  assert.deepEqual(first, { ok: true });
  assert.deepEqual(replay, { ok: false, reason: 'not_found' }, '并发重放只能有一个成功（UPDATE 谓词）');
});

// ---------------------------------------------------------------------------
// ⑪ 接线判据（源码级）：ctx 有 mailerProvider，登录路径读它（防 #331「没人读的光纤」）
// ---------------------------------------------------------------------------

test('#449⑪ 接线：ctx 里挂了 mailerProvider，登录/重发路径都经 ctx.mailerProvider.get() 取端口', () => {
  const src = fs.readFileSync(new URL('../src/http.js', import.meta.url), 'utf8');

  assert.match(src, /import \{ createMailProvider \} from '\.\/mail-provider\.js'/, 'http.js 必须真的引入 provider');
  const ctxStart = src.indexOf('const ctx = {');
  assert.notEqual(ctxStart, -1);
  const ctxBlock = src.slice(ctxStart, src.indexOf('};', ctxStart));
  assert.match(ctxBlock, /mailerProvider: mailProvider/, 'ctx 里必须有 mailerProvider（否则 handler 读不到）');
  assert.ok(!/ctx\.mailer\b/.test(src), '不许再留模块级/单例式的 ctx.mailer 旧形态');

  // #1214 片 1b：旧的两条分支入口函数已删除 ⇒
  // 这一段切到第一步的两个入口之后（`requiredFactorsForLogin` 起就是公用 helper）。
  const loginStart = src.indexOf('async function handleLoginStep1');
  const loginEnd = src.indexOf('async function requiredFactorsForLogin');
  assert.ok(loginStart !== -1 && loginEnd > loginStart);
  const loginSrc = src.slice(loginStart, loginEnd);
  assert.match(loginSrc, /ctx\.mailerProvider\.get\(\)/, '登录路径必须从 provider 取端口（SMTP 参数在 DB）');
  assert.ok(!/createMailer\(/.test(loginSrc), '登录路径不得自己拼 SMTP 配置');

  const resendStart = src.indexOf('async function handleLoginEmailCodeResend');
  const resendEnd = src.indexOf('async function handleLoginTotp');
  const resendSrc = src.slice(resendStart, resendEnd);
  assert.match(resendSrc, /ctx\.mailerProvider\.get\(\)/, '重发路径同样走 provider');
});

// ---------------------------------------------------------------------------
// ⑫ 合取判据纯函数 `requiredFactors`：组合穷举
// ---------------------------------------------------------------------------

// 片 1b（#1214）：旧的「二选一」判据已删除，这里把它按**合取**口径改写成 `requiredFactors` 的等价
// 断言（8 组合穷举表另见 `portal/test/login-auth-methods-1214.test.js`）。顺序恒为
// ['password','email_code','totp']。
test('#1214 片 1b requiredFactors：三开关合取（参数化组合表）', () => {
  const E = 'alice@example.com';
  const cases = [
    // [passwordLoginEnabled, hasTotpEnrollment, totpLoginEnabled, mailOtpEnabled, email, 期望 factors]
    [true, true, true, true, E, ['password', 'email_code', 'totp']],
    [true, true, true, false, E, ['password', 'totp']],
    // 有 TOTP + 开关开但没邮箱 ⇒ 邮件码不算勾上（不能算「勾上了」的一条路）
    [true, true, true, true, null, ['password', 'totp']],
    [true, true, true, true, '', ['password', 'totp']],
    [true, true, true, true, '   ', ['password', 'totp']],
    [true, false, undefined, true, E, ['password', 'email_code']],
    [true, false, undefined, true, null, ['password']],
    [true, false, undefined, true, '   ', ['password']],
    [true, false, undefined, false, E, ['password']],
    // 密钥在、但登录不允许用 TOTP ⇒ 不勾 totp（密钥一字不动）
    [true, true, false, true, E, ['password', 'email_code']],
    [true, true, false, false, E, ['password']],
    // 免口令（password_login_enabled=false）
    [false, false, undefined, true, E, ['email_code']],
    [false, true, true, false, E, ['totp']],
    [false, true, true, true, E, ['email_code', 'totp']],
    // 三个都不勾 ⇒ 空集合（死配置，由调用方拒登，不是放行）
    [false, false, undefined, false, E, []],
  ];
  for (const [passwordLoginEnabled, hasTotpEnrollment, totpLoginEnabled, mailOtpEnabled, email, expected] of cases) {
    const { factors, passwordless } = loginEmailCode.requiredFactors({
      passwordLoginEnabled, hasTotpEnrollment, totpLoginEnabled, mailOtpEnabled, email,
    });
    const label = `pw=${passwordLoginEnabled} totp=${hasTotpEnrollment}/${totpLoginEnabled} mail=${mailOtpEnabled} email=${JSON.stringify(email)}`;
    assert.deepEqual(factors, expected, label);
    assert.equal(passwordless, !expected.includes('password'), label);
  }
  // 兼容位：缺参按列默认（`password_login_enabled` / `totp_login_enabled` 默认 true）
  assert.deepEqual(
    loginEmailCode.requiredFactors({ hasTotpEnrollment: true, mailOtpEnabled: false, email: E }).factors,
    ['password', 'totp'],
    '缺 passwordLoginEnabled / totpLoginEnabled ⇒ 按 true',
  );
  assert.deepEqual(loginEmailCode.requiredFactors({}).factors, ['password'], '一个都不传 ⇒ 只剩口令');
  // 只有**显式 false** 才算关掉（非布尔的假值不许当「管理员关掉了」）
  assert.deepEqual(
    loginEmailCode.requiredFactors({ hasTotpEnrollment: true, totpLoginEnabled: 'false', mailOtpEnabled: false, email: E }).factors,
    ['password', 'totp'],
    '非布尔假值不许当「管理员关掉了」',
  );
  assert.deepEqual(
    loginEmailCode.requiredFactors({ hasTotpEnrollment: true, totpLoginEnabled: null, mailOtpEnabled: false, email: E }).factors,
    ['password', 'totp'],
    'null ≠ 被关掉',
  );
  // 已退场的旧函数不许复活（合取模型下没有「二选一」判据）
  assert.equal(loginEmailCode.chooseSecondFactor, undefined, 'chooseSecondFactor 已删除');
});

test('#449⑫b 6 位码生成与 email_hint 脱敏口径', () => {
  assert.equal(loginEmailCode.generateEmailCode({ random: () => 0 }), '000000', '左补零');
  assert.equal(loginEmailCode.generateEmailCode({ random: () => 999_999 }), '999999');
  assert.equal(loginEmailCode.generateEmailCode({ random: () => 42 }), '000042');
  assert.throws(() => loginEmailCode.generateEmailCode({ random: () => 1_000_000 }), /RangeError|必须返回/, '越界不许静默发出 000000');

  assert.equal(maskEmail('alice@example.com'), 'a***@e***.com');
  assert.equal(maskEmail('a@ex.com'), 'a***@e***.com');
  assert.equal(maskEmail('bob@mail.example.co.uk'), 'b***@m***.example.co.uk');
  assert.equal(maskEmail('not-an-email'), '***');
  assert.equal(maskEmail(null), '***');
});

// ---------------------------------------------------------------------------
// ⑬ 合取模型（#1214 片 1b）：TOTP 与邮箱码**都勾着** ⇒ 两条都要过，状态一律 `pending`。
//    懒发信：第一步**一封都不发**，第一封由 resend 端点发出。
// ---------------------------------------------------------------------------

test('#1214 片 1b｜已绑 TOTP + 开关开 + 有邮箱 ⇒ pending（required 三项），只过 TOTP 仍 pending', async () => {
  const { mailer, state } = fakeMailer();
  const secret = totp.generateSecret(20);
  const s = await startServer({ users: [await makeUser({ totpSecret: secret })], mailer });
  try {
    const res = await login(s.base);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(
      Object.keys(body).sort(),
      // 含 email_code ⇒ 三个懒发信字段出现（`email_hint` / `email_code_ttl_seconds` / `email_deferred`）。
      ['email_code_ttl_seconds', 'email_deferred', 'email_hint', 'expires_in', 'pending_token', 'required', 'status', 'verified'],
      'pending 响应字段就是这一组',
    );
    assert.equal(body.status, 'pending');
    assert.deepEqual(body.required, ['password', 'email_code', 'totp'], '勾上的三项全要过（合取，没有二选一）');
    assert.deepEqual(body.verified, ['password']);
    assert.equal(body.email_deferred, true, '明示「码还没发」');
    assert.ok(!('email_sent' in body), '懒发信不得带 `email_sent` 键');
    assert.equal(body.email_hint, maskEmail('alice@example.com'), 'hint 走既有脱敏');
    assert.ok(!JSON.stringify(body).includes('alice@example.com'), '响应不泄露完整邮箱');
    assert.equal(body.expires_in, 600, 'expires_in = max(pendingTokenTtlSeconds 120, EMAIL_CODE_TTL 600)');
    assert.equal(body.email_code_ttl_seconds, 600);
    assert.ok(typeof body.pending_token === 'string' && body.pending_token.startsWith('pt_'));

    // 第一判据：**第一步一封都不发**。
    assert.equal(state.sent.length, 0, '懒发信：`mailer.send` 调用次数必须为 0');
    assert.equal(s.pool.emailCodes.length, 0, '零发信 ⇒ 零码行');
    assert.ok(!s.pool.audit.some((a) => a.action === 'auth.email_code_sent'), '没发信就不许写发信审计');
    assert.ok(!s.pool.audit.some((a) => a.action === 'auth.email_code_failed'), '什么都没尝试过 ⇒ 也不许写失败审计');
    assert.equal(s.pool.pending.length, 1);
    assert.equal(s.pool.sessions.length, 0, '第一步不建会话');
    assert.ok(!res.headers.get('set-cookie'), '第一步不下发会话 cookie');

    // 只过 TOTP ⇒ 还差 email_code ⇒ 仍是 pending，不发会话。
    const totpRes = await postJson(s.base, '/api/auth/login/totp', {
      pending_token: body.pending_token,
      code: totp.totp(secret),
    });
    assert.equal(totpRes.status, 200);
    const mid = await totpRes.json();
    assert.equal(mid.status, 'pending', '合取：还差一项 ⇒ 还是 pending');
    assert.deepEqual(mid.required, ['password', 'email_code', 'totp']);
    assert.deepEqual(mid.verified, ['password', 'totp']);
    assert.ok(!totpRes.headers.get('set-cookie'), '还没过齐就不许发会话');
    assert.equal(s.pool.sessions.length, 0);
    assert.ok(!s.pool.audit.some((a) => a.action === 'auth.login_success'), '没登录完成就没有成功审计');

    // 再过 email_code（第一封由 resend 端点发）⇒ 全过齐 ⇒ 发会话。
    const resent = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: body.pending_token });
    assert.equal(resent.status, 200, await resent.clone().text());
    assert.equal(state.sent.length, 1, '第一封由 resend 端点发出');
    assert.equal(s.pool.emailCodes.length, 1);
    const verified = await postJson(s.base, '/api/auth/login/email-code', {
      pending_token: body.pending_token,
      code: lastCode(state),
    });
    assert.equal(verified.status, 200, await verified.clone().text());
    assert.ok(/fde_session_dev=/.test(verified.headers.get('set-cookie') ?? ''), '过齐了才发会话 cookie');
    assert.equal(s.pool.sessions.length, 1);
  } finally {
    await s.close();
  }
});

test('#1214 片 1b｜顺序任意：先过 email_code 再 TOTP，同样在过齐那一刻才发会话', async () => {
  const { mailer, state } = fakeMailer();
  const secret = totp.generateSecret(20);
  const s = await startServer({ users: [await makeUser({ totpSecret: secret })], mailer });
  try {
    const body = await (await login(s.base)).json();
    assert.deepEqual(body.required, ['password', 'email_code', 'totp']);

    const resent = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: body.pending_token });
    assert.equal(resent.status, 200);
    const codeRes = await postJson(s.base, '/api/auth/login/email-code', {
      pending_token: body.pending_token,
      code: lastCode(state),
    });
    assert.equal(codeRes.status, 200);
    const mid = await codeRes.json();
    assert.equal(mid.status, 'pending', '只过了 email_code ⇒ 还差 totp');
    assert.deepEqual(mid.verified, ['password', 'email_code']);
    assert.ok(!codeRes.headers.get('set-cookie'));
    assert.equal(s.pool.sessions.length, 0);

    const totpRes = await postJson(s.base, '/api/auth/login/totp', {
      pending_token: body.pending_token,
      code: totp.totp(secret),
    });
    assert.equal(totpRes.status, 200);
    assert.ok(/fde_session_dev=/.test(totpRes.headers.get('set-cookie') ?? ''), '过齐那一刻发会话');
    assert.equal(s.pool.sessions.length, 1);
  } finally {
    await s.close();
  }
});

// ⑬b 回归锁：懒发信是**全局**口径（两种账号第一步都不发信），码一律由 resend 端点发。
test('#1214 片 1b｜回归锁：无 TOTP 的邮箱码账号第一步同样懒发信', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({ users: [await makeUser({ totpSecret: null })], mailer });
  try {
    const body = await (await login(s.base)).json();
    assert.equal(body.status, 'pending');
    assert.deepEqual(body.required, ['password', 'email_code']);
    assert.equal(body.email_deferred, true);
    assert.equal(state.sent.length, 0, '第一步不发信（两种账号统一懒发信）');
    assert.equal(s.pool.emailCodes.length, 0);
    const resent = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: body.pending_token });
    assert.equal(resent.status, 200);
    assert.equal(state.sent.length, 1);
    assert.ok(s.pool.audit.some((a) => a.action === 'auth.email_code_sent'), '发信审计仍在册');
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// ⑭ 邮件通道不可用 + required 含 email_code ⇒ 503（**不降级**，也不建 pending）。
//    合取语义下没有「还有另一条可用」这回事：勾上的每一项都必须过。
// ---------------------------------------------------------------------------

test('#1214 片 1b｜邮件通道不可用（SMTP 未启用）且 required 含 email_code ⇒ 503，不建 pending、不发会话', async () => {
  const { mailer, state } = fakeMailer({ enabled: false });
  const secret = totp.generateSecret(20);
  const s = await startServer({ users: [await makeUser({ totpSecret: secret })], mailer });
  try {
    const res = await login(s.base);
    assert.equal(res.status, 503, '合取语义下不许降级成「只剩 TOTP」');
    const body = await res.json();
    assert.equal(body.error.code, 'email_channel_unavailable');
    assert.equal(body.error.retryable, false);
    assert.equal(res.headers.get('set-cookie'), null, '不许发会话 cookie');
    assert.equal(s.pool.pending.length, 0, '503 时不建 pending（用户重试即可）');
    assert.equal(state.sent.length, 0);
    assert.equal(s.pool.emailCodes.length, 0);
    assert.equal(s.pool.sessions.length, 0);
  } finally {
    await s.close();
  }
});

test('#1214 片 1b｜发信限流被占满：第一步照旧 pending（懒发信不试发），resend 才 429', async () => {
  const { mailer, state } = fakeMailer();
  const secret = totp.generateSecret(20);
  const s = await startServer({
    users: [
      await makeUser({ totpSecret: secret }),
      await makeUser({ id: 'u2', login: 'bob', totpSecret: null }),
    ],
    mailer,
    emailSendRateLimit: { maxFailures: 1, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 100 },
  });
  try {
    // 夹具：bob 走邮箱码第一步 + resend ⇒ 烧掉那唯一的发信配额。
    const bob = await (await login(s.base, { login: 'bob', password: PASSWORD })).json();
    const bobSend = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: bob.pending_token });
    assert.equal(bobSend.status, 200, '夹具：那一封真的发出去了（才会 recordFailure）');
    assert.equal(state.sent.length, 1);

    const body = await (await login(s.base)).json();
    assert.equal(body.status, 'pending', '第一步不试发 ⇒ 限流占满在第一步看不出来');
    assert.deepEqual(body.required, ['password', 'email_code', 'totp']);
    const resend = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: body.pending_token });
    assert.equal(resend.status, 429, '切到发信那一步才暴露');
    assert.equal((await resend.json()).error.code, 'rate_limited');
    assert.equal(state.sent.length, 1, '被挡的那次不发信');
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// ⑭b 懒发信的已知代价：「SMTP 配了但当下发不出去」在第一步**看不出来**（不再试发），
//     失败推迟到 resend 发第一封时（503 email_send_failed），同一枚 pending 的其它因素不受影响。
// ---------------------------------------------------------------------------

test('#1214 片 1b｜SMTP 名义启用但当下发不出去 ⇒ 第一步照旧 pending，resend 才 503', async () => {
  const { mailer, state } = fakeMailer();
  state.fail = true; // enabled=true + 当下发不出去（smtp_unreachable）
  const secret = totp.generateSecret(20);
  const s = await startServer({ users: [await makeUser({ totpSecret: secret })], mailer });
  try {
    const body = await (await login(s.base)).json();
    assert.equal(body.status, 'pending');
    assert.deepEqual(body.required, ['password', 'email_code', 'totp'], '第一步不试发 ⇒ 预检不出来');
    assert.equal(body.email_deferred, true);
    assert.equal(state.sent.length, 0);

    // 切到邮箱档 ⇒ resend 发第一封 ⇒ 此时才 503（pending 不作废，前端的「重新发送」路径接得住）。
    const resend = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: body.pending_token });
    assert.equal(resend.status, 503);
    assert.equal((await resend.json()).error.code, 'email_send_failed');
    // TOTP 完全不受影响（同一枚 pending）：这一步记账成功，但还差 email_code ⇒ 仍 pending。
    const totpRes = await postJson(s.base, '/api/auth/login/totp', {
      pending_token: body.pending_token,
      code: totp.totp(secret),
    });
    assert.equal(totpRes.status, 200, 'SMTP 当下坏了不得影响 TOTP 这一步');
    const mid = await totpRes.json();
    assert.equal(mid.status, 'pending');
    assert.deepEqual(mid.verified, ['password', 'totp']);
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// ⑮ 单次消费：过齐那一刻 pending 被消费 ⇒ 之后任何一步都 401 pending_expired
// ---------------------------------------------------------------------------

test('#1214 片 1b｜单次消费：过齐即作废 ⇒ 之后再交任一因素 401 pending_expired', async () => {
  const secret = totp.generateSecret(20);
  // 正向：TOTP 先过 ⇒ 再过 email_code（发会话、消费 pending）⇒ 再交 TOTP ⇒ 401。
  {
    const { mailer, state } = fakeMailer();
    const s = await startServer({ users: [await makeUser({ totpSecret: secret })], mailer });
    try {
      const body = await (await login(s.base)).json();
      const code = await emailCodeAt(s.base, body, state);
      const totpRes = await postJson(s.base, '/api/auth/login/totp', { pending_token: body.pending_token, code: totp.totp(secret) });
      assert.equal(totpRes.status, 200);
      assert.equal((await totpRes.json()).status, 'pending', '还差 email_code ⇒ 尚未消费');
      const codeRes = await postJson(s.base, '/api/auth/login/email-code', { pending_token: body.pending_token, code });
      assert.equal(codeRes.status, 200);
      assert.ok(codeRes.headers.get('set-cookie'), '过齐 ⇒ 发会话');
      const late = await postJson(s.base, '/api/auth/login/totp', { pending_token: body.pending_token, code: totp.totp(secret) });
      assert.equal(late.status, 401);
      assert.equal((await late.json()).error.code, 'pending_expired');
      assert.equal(s.pool.sessions.length, 1, '只建了一次会话');
    } finally {
      await s.close();
    }
  }
  // 反向：email_code 先过 ⇒ 再过 TOTP（发会话、消费 pending）⇒ 再交 email_code ⇒ 401。
  {
    const { mailer, state } = fakeMailer();
    const s = await startServer({ users: [await makeUser({ totpSecret: secret })], mailer });
    try {
      const body = await (await login(s.base)).json();
      const code = await emailCodeAt(s.base, body, state);
      const codeRes = await postJson(s.base, '/api/auth/login/email-code', { pending_token: body.pending_token, code });
      assert.equal(codeRes.status, 200);
      assert.equal((await codeRes.json()).status, 'pending', '还差 totp ⇒ 尚未消费');
      const totpRes = await postJson(s.base, '/api/auth/login/totp', { pending_token: body.pending_token, code: totp.totp(secret) });
      assert.equal(totpRes.status, 200);
      assert.ok(totpRes.headers.get('set-cookie'), '过齐 ⇒ 发会话');
      const late = await postJson(s.base, '/api/auth/login/email-code', { pending_token: body.pending_token, code });
      assert.equal(late.status, 401);
      assert.equal((await late.json()).error.code, 'pending_expired');
      assert.equal(s.pool.sessions.length, 1);
    } finally {
      await s.close();
    }
  }
});

// ---------------------------------------------------------------------------
// ⑯ 审计：`auth.login_success` 的 details = { login, factors, passwordless, at }
//    （`method` 四值随二选一一起退场）；`auth.email_code_verified` 的 method 恒为 `email_code`。
// ---------------------------------------------------------------------------

/**
 * #1214 片 1b：走完一条**合取式**登录 —— 把 `required` 里的每一项都过掉（`last` 那一项放最后）。
 * 返回 `{ body, audit, sessionCount, emailCodeVerified }`。
 */
async function loginWithAllFactors({ totpSecret, last = 'totp', totpLoginEnabled = true, mailOtpEnabled = true }) {
  const { mailer, state } = fakeMailer();
  const s = await startServer({
    users: [await makeUser({ totpSecret, totpLoginEnabled, mailOtpEnabled })],
    mailer,
  });
  try {
    const body = await (await login(s.base)).json();
    const required = body.required ?? [];
    const doTotp = async () => {
      const res = await postJson(s.base, '/api/auth/login/totp', {
        pending_token: body.pending_token,
        code: totp.totp(totpSecret),
      });
      assert.equal(res.status, 200, await res.clone().text());
      return res;
    };
    const doEmail = async () => {
      const code = await emailCodeAt(s.base, body, state);
      const res = await postJson(s.base, '/api/auth/login/email-code', { pending_token: body.pending_token, code });
      assert.equal(res.status, 200, await res.clone().text());
      return res;
    };
    if (last === 'totp') {
      if (required.includes('email_code')) await doEmail();
      if (required.includes('totp')) await doTotp();
    } else {
      if (required.includes('totp')) await doTotp();
      if (required.includes('email_code')) await doEmail();
    }
    const audits = s.pool.audit.filter((x) => x.action === 'auth.login_success');
    const verifiedAudit = s.pool.audit.find((x) => x.action === 'auth.email_code_verified');
    return {
      body,
      audit: audits.length > 0 ? JSON.parse(audits[0].details) : null,
      auditCount: audits.length,
      sessionCount: s.pool.sessions.length,
      emailCodeVerified: verifiedAudit ? JSON.parse(verifiedAudit.details) : null,
    };
  } finally {
    await s.close();
  }
}

// feat-261110-02：把六行表里最要紧的两格推到 HTTP 层 —— 纯函数对了不等于接线对了。
test('#1214 片 1b｜`totp_login_enabled:false` ⇒ required 不含 totp，审计 factors 里也没有它', async () => {
  const secret = totp.generateSecret(20);

  // ① 绑了 TOTP 但不允许 ⇒ required 只有 password + email_code（TOTP 不参与，密钥一字未动）。
  const off = await loginWithAllFactors({ totpSecret: secret, last: 'email_code', totpLoginEnabled: false });
  assert.deepEqual(off.body.required, ['password', 'email_code'], '不允许 TOTP ⇒ 它不在 required 里');
  assert.deepEqual(off.audit.factors, ['password', 'email_code'], '审计 factors 与 required 一致');
  assert.equal(off.audit.passwordless, false);
  assert.equal(off.emailCodeVerified.method, 'email_code', '邮件码审计 method 恒为 email_code');
  assert.equal(off.sessionCount, 1);

  // ② 允许（现状）⇒ required 三项；`email_code_verified` 的 method 仍是 `email_code`（`email_code_alt` 已退场）。
  const on = await loginWithAllFactors({ totpSecret: secret, last: 'email_code', totpLoginEnabled: true });
  assert.deepEqual(on.body.required, ['password', 'email_code', 'totp']);
  assert.deepEqual(on.audit.factors, ['password', 'email_code', 'totp']);
  assert.equal(on.emailCodeVerified.method, 'email_code', '有 TOTP 也照旧记 email_code（合取模型下没有「走弱的那条」）');

  // ③ 绑了 TOTP、两条都不允许 ⇒ required 只剩 password ⇒ 口令直通（红字警告对应的那一格）。
  const { mailer } = fakeMailer();
  const s = await startServer({
    users: [await makeUser({ totpSecret: secret, totpLoginEnabled: false, mailOtpEnabled: false })],
    mailer,
  });
  try {
    const body = await (await login(s.base)).json();
    assert.equal(body.status, 'authenticated', '两条都不允许 ⇒ 口令直通');
    const audits = s.pool.audit.filter((a) => a.action === 'auth.login_success');
    assert.equal(audits.length, 1);
    const details = JSON.parse(audits[0].details);
    assert.deepEqual(details.factors, ['password'], '审计必须说清这次只过了口令');
    assert.equal(details.passwordless, false);
    assert.equal(s.pool.pending.length, 0, '口令直通不建 pending');
  } finally {
    await s.close();
  }
});

test('#449⑯c 关掉 TOTP 登录**不清密钥**：`hasTotpEnrollment` 仍为真，再打开就回到 required 三项', async () => {
  const secret = totp.generateSecret(20);
  const u = await makeUser({ totpSecret: secret, totpLoginEnabled: false });
  // 这一位只是「允许/不允许」，`totp_secret` 一个字节都没动 ⇒ 绑定状态照旧为真。
  assert.equal(await auth.hasTotpEnrollment(new FakePool({ users: [u] }), u.id), true,
    '关掉登录开关不得等于解绑（否则管理员一关就把用户的密钥丢了）');
  assert.equal(u.totp_secret, secret, '夹具层面复核：密钥列原样');
});

test('#1214 片 1b｜审计 details：factors 说清过了哪几项，method 四值整体退场', async () => {
  const secret = totp.generateSecret(20);

  const both = await loginWithAllFactors({ totpSecret: secret, last: 'totp' });
  assert.deepEqual(both.audit.factors, ['password', 'email_code', 'totp'], '三项全过');
  assert.equal(both.audit.passwordless, false);
  assert.deepEqual(Object.keys(both.audit).sort(), ['at', 'factors', 'login', 'passwordless'], 'details 只有这四个键');

  const emailOnly = await loginWithAllFactors({ totpSecret: null, last: 'email_code' });
  assert.deepEqual(emailOnly.body.required, ['password', 'email_code']);
  assert.deepEqual(emailOnly.audit.factors, ['password', 'email_code']);
  assert.equal(emailOnly.emailCodeVerified.method, 'email_code');

  const totpOnly = await loginWithAllFactors({ totpSecret: secret, last: 'totp', mailOtpEnabled: false });
  assert.deepEqual(totpOnly.body.required, ['password', 'totp']);
  assert.deepEqual(totpOnly.audit.factors, ['password', 'totp']);
  assert.equal(totpOnly.emailCodeVerified, null, '没走邮件码就不该有 email_code_verified 审计');
});

// ---------------------------------------------------------------------------
// ⑰⑱ issue #1031 第 1 片**推翻**了 2026-11-10 的「验证码邮件请使用双语」：邮件只发单语。
// ⑰ 钉正文是单语的（中文版不残留英文行）；⑱ 钉分钟数仍从 `email_code_ttl_seconds` 现算（不写死 10），
//   那个字段给 web 页面渲染「N 分钟内有效」的口径不变。
// ---------------------------------------------------------------------------

test('#449⑰ 验证码邮件单语：zh-CN 收件人不该看到任何英文句子', async () => {
  const { mailer, state } = fakeMailer();
  // 账号 `locale: null`（从没设过）+ 请求没带任何语言头 ⇒ 谈判落回 zh-CN。
  const s = await startServer({ users: [await makeUser()], mailer });
  try {
    const res = await login(s.base);
    assert.equal(res.status, 200);
    const step1 = await res.json();
    // #1214 片 1b：第一步懒发信 ⇒ 先经 resend 把码发出来，再验正文语言。
    const resent = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: step1.pending_token });
    assert.equal(resent.status, 200);
    assert.equal(state.sent.length, 1);
    const mail = state.sent[0];
    const code = lastCode(state);

    assert.match(String(mail.subject), /登录验证码/, '主题：中文');
    assert.ok(!/Sign-in verification code/i.test(String(mail.subject)), `主题不再双语拼接：${mail.subject}`);

    const text = String(mail.text);
    assert.ok(text.includes(`你的登录验证码是 ${code}，10 分钟内有效。`), `中文行缺码或有效期：${text}`);
    assert.ok(!text.includes('Your sign-in verification code'), `英文正文行残留：${text}`);
    assert.ok(!text.includes("If you didn't try to sign in"), `英文提示行残留：${text}`);
    assert.ok(!/如非本人操作/.test(text.replace(/如非本人操作，请忽略本邮件并考虑联系管理员。/, '')), '中文提示只写一次');
  } finally {
    await s.close();
  }
});

test('#449⑱ email_code_ttl_seconds 随第一步下发，分钟数跟着 EMAIL_CODE_TTL_SECONDS 走（不写死 10）', async () => {
  // 默认 600s ⇒ 10 分钟。
  {
    const { mailer, state } = fakeMailer();
    const s = await startServer({ users: [await makeUser()], mailer });
    try {
      const body = await (await login(s.base)).json();
      assert.equal(body.status, 'pending');
      assert.equal(body.email_code_ttl_seconds, 600, '登录页靠这个字段渲染「N 分钟内有效」');
      const resent = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: body.pending_token });
      assert.equal(resent.status, 200);
      assert.match(String(state.sent[0].text), /10 分钟内有效/, '邮件正文与字段同源');
    } finally {
      await s.close();
    }
  }
  // 覆盖成 120s ⇒ 字段与邮件正文一起变成 2 分钟（这条就是「前端不许写死 10」的判据）。
  {
    const { mailer, state } = fakeMailer();
    const s = await startServer({
      users: [await makeUser()],
      mailer,
      loginEmailCodeOverrides: { ttlSeconds: 120 },
    });
    try {
      const body = await (await login(s.base)).json();
      assert.equal(body.email_code_ttl_seconds, 120);
      const resent = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: body.pending_token });
      assert.equal(resent.status, 200);
      assert.match(String(state.sent[0].text), /2 分钟内有效/, '邮件正文跟着配置走');
      // #1031 第 1 片：这封是中文版 ⇒ 不再生出英文行（写死分钟数的实现上面已经会红）。
      assert.ok(!/valid for 2 minutes/.test(String(state.sent[0].text)), '中文版不含英文行');
    } finally {
      await s.close();
    }
  }
  // 三大因素均有效（含 TOTP + 邮件开关）时，响应同样要带这个字段（登录页无论 `required` 是几项都要用到有效期）。
  {
    const secret = totp.generateSecret(20);
    const { mailer } = fakeMailer();
    const s = await startServer({ users: [await makeUser({ totpSecret: secret })], mailer });
    try {
      const body = await (await login(s.base)).json();
      assert.equal(body.status, 'pending');
      assert.deepEqual(body.required, ['password', 'email_code', 'totp']);
      assert.equal(body.email_code_ttl_seconds, 600, 'required 含 email_code 就要带，否则切到发码那一步就没有那句话');
    } finally {
      await s.close();
    }
  }
  // 发信失败（现在只发生在 resend）⇒ pending 保留，修好后 resend 的成功响应同样带这个字段。
  {
    const { mailer, state } = fakeMailer();
    state.fail = true;
    const s = await startServer({ users: [await makeUser()], mailer });
    try {
      const first = await (await login(s.base)).json();
      assert.equal(first.status, 'pending', '第一步懒发信 ⇒ 不受 SMTP 故障影响');
      assert.equal(first.email_code_ttl_seconds, 600);
      const failed = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: first.pending_token });
      assert.equal(failed.status, 503);
      state.fail = false;
      const good = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: first.pending_token });
      assert.equal(good.status, 200);
      assert.equal((await good.json()).email_code_ttl_seconds, 600, '重发成功响应也带有效期字段');
    } finally {
      await s.close();
    }
  }
});

// ---------------------------------------------------------------------------
// ㉑~㉔ #737 口令步发信幂等（窗口内复用已发的码）：**随「第一步发信」一起退场**
//   #1214 片 1b 之后第一步**一封都不发** ⇒ 没有「已经寄出的那封」可复用。
//   现在的判据改成：重复口令步 = 两枚各自独立的 pending，各自零发信，码一律由 resend 端点发。
//   （#1219 片 3a-2（D-1）：连 `login-email-code.js` 里的复用读/写侧（`findReusableCode` /
//   `adoptEmailCode`）也已删除 ⇒ 窗口内复用的语义整体退场。）
// ---------------------------------------------------------------------------

test('#1214 片 1b｜重复口令步：两枚独立 pending、两次都零发信，码一律由 resend 发且与 pending 配对', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({ users: [await makeUser()], mailer });
  try {
    const first = await (await login(s.base)).json();
    const second = await (await login(s.base)).json();
    assert.equal(first.status, 'pending');
    assert.equal(second.status, 'pending');
    assert.notEqual(second.pending_token, first.pending_token, '每次口令步各建一枚 pending');
    assert.equal(s.pool.pending.length, 2);
    assert.equal(state.sent.length, 0, '两次口令步都零发信（懒发信）');
    assert.equal(s.pool.emailCodes.length, 0, '零发信 ⇒ 零码行');
    assert.ok(!('email_reused' in second), '`email_reused` 随首步发信一起退场');

    // 码只能由 resend 端点发：两枚 pending 各自一份码，互不串、也不互相作废。
    const resendA = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: first.pending_token });
    const resendB = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: second.pending_token });
    assert.equal(resendA.status, 200);
    assert.equal(resendB.status, 200);
    assert.equal(state.sent.length, 2);
    const [a, b] = s.pool.emailCodes;
    assert.notEqual(a.code_hash, b.code_hash, '两枚 pending 各有自己的一份码');
    assert.equal(a.consumed_at, null, '给第二枚 pending 发码不得作废第一枚的码');
    assert.equal(b.consumed_at, null);

    // 码与 pending 必须配对：拿第二封（B 的码）去开 A 的 pending ⇒ 401。
    const crossed = await postJson(s.base, '/api/auth/login/email-code', {
      pending_token: first.pending_token,
      code: lastCode(state),
    });
    assert.equal(crossed.status, 401, '码与 pending 不配对');
    assert.equal((await crossed.json()).error.code, 'email_code_invalid');

    // 配对的码照旧能用（回归锁：懒发信没有把校验路径弄坏）。
    const codeA = String(state.sent[0].text).match(/\b(\d{6})\b/)[1];
    const ok = await postJson(s.base, '/api/auth/login/email-code', { pending_token: first.pending_token, code: codeA });
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.ok(ok.headers.get('set-cookie'), '配对的那枚码照旧建会话');
  } finally {
    await s.close();
  }
});

// ===========================================================================
// #740 A5：发信限流**真的按客户端 IP 分桶**（这是 #740 的真实危害回归，必须点名到具体断言）。
//
// 判据：同一账号、同一时刻——
//   · 两个不同客户端 IP（都经 loopback 这层可信 edge 进来，各带各的 XFF）各自拿得到发信额度；
//   · 同一个客户端 IP 打到自己那一桶的上限后被拒（429 rate_limited + Retry-After）。
// 判别力（不是「不报错即绿」）：把 `emailSendRateLimit.maxFailures` 压到 1 ⇒ 每桶一封就封；
//   在旧写法下 `ip` 恒等于 socket（127.0.0.1）⇒ 全平台**共用一桶** ⇒ 第 1 步发完，第 3 步（另一个
//   IP）也会 429。本用例断言「A 被封的同时 B 仍 200」，旧写法必红、新写法必绿。
//   另带 `created_ip` 断言：发信码行记的是 XFF 里的真客户端，不是 127.0.0.1（工单 §1 末条核对）。
// ===========================================================================
test('#740 A5 发信限流按客户端 IP 分桶：不同 IP 各自有额度，同 IP 打到上限被拒', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({
    users: [await makeUser()],
    mailer,
    // 每桶一封即封：限流器 recordFailure 累计到 maxFailures 即 blocked。
    emailSendRateLimit: { maxFailures: 1, windowMs: 60_000, blockMs: 60_000, maxEntries: 1000 },
    // 关复用窗口 ⇒ 每次登录都真发信、各占自己那桶（也便于断 created_ip）。
    loginEmailCodeOverrides: { resendCooldownSeconds: 0, maxResends: 99 },
  });
  try {
    const XFF_A = '203.0.113.1';
    const XFF_B = '198.51.100.7';
    const body = { login: 'alice', password: PASSWORD };

    // ① 客户端 A 第一次登录（第一步零发信）+ resend 发第一封 ⇒ 200；
    //    发信码行记的是 A，不是 socket 的 127.0.0.1（#1214 片 1b 起 created_ip 记在 resend 那一步）。
    const stepA = await (await postJson(s.base, '/api/auth/login', body, { 'X-Forwarded-For': XFF_A })).json();
    assert.equal(stepA.status, 'pending');
    assert.equal(state.sent.length, 0, '第一步懒发信');
    const rA1 = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: stepA.pending_token }, { 'X-Forwarded-For': XFF_A });
    assert.equal(rA1.status, 200);
    assert.equal(state.sent.length, 1, 'A 的第一封必须真发出去');
    assert.ok(
      s.pool.emailCodes.some((c) => c.created_ip === XFF_A),
      `发信码行 created_ip 应是真客户端 ${XFF_A}，实际=${JSON.stringify(s.pool.emailCodes.map((c) => c.created_ip))}`,
    );

    // ② 客户端 A 再发一封 ⇒ 429（同 IP 那一桶已满）；且在发信闸前就拒 ⇒ 不多发一封。
    const rA2 = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: stepA.pending_token }, { 'X-Forwarded-For': XFF_A });
    assert.equal(rA2.status, 429, '同一客户端 IP 打到上限应被发信限流拒');
    const eA2 = await rA2.json();
    assert.equal(eA2.error.code, 'rate_limited');
    assert.ok(rA2.headers.get('retry-after'), '429 必须带 Retry-After');
    assert.equal(state.sent.length, 1, '被限流是在发信之前 ⇒ 不该多发第二封');

    // ③ 同一时刻，客户端 B（不同 XFF）登录 ⇒ 仍 200：证明 A 的那桶没毒害 B（分桶成立）。
    //    旧写法下这里会是 429（A、B 都记成 127.0.0.1 共用一桶）——本行就是判别力所在。
    const stepB = await (await postJson(s.base, '/api/auth/login', body, { 'X-Forwarded-For': XFF_B })).json();
    const rB = await postJson(s.base, '/api/auth/login/email-code/resend', { pending_token: stepB.pending_token }, { 'X-Forwarded-For': XFF_B });
    assert.equal(rB.status, 200, '不同客户端 IP 应有独立额度（若为 429 ⇒ 全平台共桶，#740 复现）');
    assert.equal(state.sent.length, 2, 'B 自己那一桶的第一封');
    assert.ok(
      s.pool.emailCodes.some((c) => c.created_ip === XFF_B),
      `B 的发信码行 created_ip 应是 ${XFF_B}`,
    );
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// ⑲ issue #1031 第 1 片：验证码邮件按**账号** locale 发单语。
// 两条都是「账号与请求故意相反」：账号说中文、浏览器要英文⇒ 仍发中文（反之亦均）。
// 同向的夹具打不红「谁优先」，所以这里用 `Accept-Language` 当干扰项，而不是干脆不发语言头。
// ---------------------------------------------------------------------------

test('#449⑲-1 账号 locale=zh-CN ⇒ 验证码邮件正文不含英文行（即使请求要英文）', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({ users: [await makeUser({ locale: 'zh-CN' })], mailer });
  try {
    const res = await postJson(
      s.base,
      '/api/auth/login',
      { login: 'alice', password: PASSWORD },
      { 'Accept-Language': 'en-US,en;q=0.9', cookie: 'locale=en' },
    );
    assert.equal(res.status, 200);
    const step1 = await res.json();
    assert.equal(step1.status, 'pending');
    // #1214 片 1b：第一步懒发信 ⇒ 码由 resend 发（请求头照旧带着相反的语言，判据不变）。
    const resent = await postJson(
      s.base,
      '/api/auth/login/email-code/resend',
      { pending_token: step1.pending_token },
      { 'Accept-Language': 'en-US,en;q=0.9', cookie: 'locale=en' },
    );
    assert.equal(resent.status, 200);
    assert.equal(state.sent.length, 1);
    const mail = state.sent[0];
    const text = String(mail.text);
    assert.ok(!text.includes('Your sign-in verification code'), `中文版残留英文行：${text}`);
    assert.ok(!text.includes("If you didn't try to sign in"), `中文版残留英文提示：${text}`);
    assert.ok(text.includes(`你的登录验证码是 ${lastCode(state)}`), `中文行缺码：${text}`);
  } finally {
    await s.close();
  }
});

test('#449⑲-2 账号 locale=en ⇒ 验证码邮件正文不含汉字（即使请求要中文）', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({ users: [await makeUser({ locale: 'en' })], mailer });
  try {
    const res = await postJson(
      s.base,
      '/api/auth/login',
      { login: 'alice', password: PASSWORD },
      { 'Accept-Language': 'zh-CN,zh;q=0.9', cookie: 'locale=zh-CN' },
    );
    assert.equal(res.status, 200);
    const step1 = await res.json();
    assert.equal(step1.status, 'pending');
    const resent = await postJson(
      s.base,
      '/api/auth/login/email-code/resend',
      { pending_token: step1.pending_token },
      { 'Accept-Language': 'zh-CN,zh;q=0.9', cookie: 'locale=zh-CN' },
    );
    assert.equal(resent.status, 200);
    assert.equal(state.sent.length, 1);
    const mail = state.sent[0];
    const text = String(mail.text);
    assert.ok(!text.includes('你的登录验证码'), `英文版残留中文行：${text}`);
    assert.ok(!text.includes('如非本人操作'), `英文版残留中文提示：${text}`);
    assert.ok(!/[\p{Script=Han}]/u.test(text), `英文版残留汉字：${text}`);
    assert.ok(/[\p{Script=Han}]/u.test(String(mail.subject)) === false, `英文版主题残留汉字：${mail.subject}`);
    assert.ok(text.includes(`Your sign-in verification code is ${lastCode(state)}.`), `英文行缺码：${text}`);
  } finally {
    await s.close();
  }
});

// ⑲-3 重发路径（`handleLoginEmailCodeResend`）同样以**账号** locale 为准，不是只看请求。
// 这条专钉 `loaded.user.locale` 那一行：`loadActiveUser` 的列投影漏掉 `locale` 时，
// `resolveMailLocale` 会退化成请求谈判（本例请求要中文）⇒ 第二封变中文 ⇒ 本用例红。
test('#449⑲-3 重发路径：账号 locale=en ⇒ 第二封仍是英文（即使请求要中文）', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({
    users: [await makeUser({ locale: 'en' })],
    mailer,
    loginEmailCodeOverrides: { resendCooldownSeconds: 0 },
  });
  try {
    const res = await postJson(
      s.base,
      '/api/auth/login',
      { login: 'alice', password: PASSWORD },
      { 'Accept-Language': 'zh-CN,zh;q=0.9', cookie: 'locale=zh-CN' },
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'pending');
    assert.equal(state.sent.length, 0, '第一步懒发信');

    const first = await postJson(
      s.base,
      '/api/auth/login/email-code/resend',
      { pending_token: body.pending_token },
      { 'Accept-Language': 'zh-CN,zh;q=0.9', cookie: 'locale=zh-CN' },
    );
    assert.equal(first.status, 200);
    assert.equal(state.sent.length, 1, '第一封由 resend 发出');

    const resent = await postJson(
      s.base,
      '/api/auth/login/email-code/resend',
      { pending_token: body.pending_token },
      { 'Accept-Language': 'zh-CN,zh;q=0.9', cookie: 'locale=zh-CN' },
    );
    assert.equal(resent.status, 200);
    assert.equal(state.sent.length, 2, '重发要真的再发一封');
    const text = String(state.sent[1].text);
    assert.ok(String(state.sent[0].text).includes('Your sign-in verification code'), '第一封也是英文（账号 locale 权威）');
    assert.ok(
      !/[\p{Script=Han}]/u.test(text),
      `重发邮件残留汉字（说明取的是请求语言而不是账号语言）：${text}`,
    );
    assert.ok(text.includes('Your sign-in verification code'), `重发邮件不是英文版：${text}`);
  } finally {
    await s.close();
  }
});

// ===========================================================================
// #1214 片 1b 返修：**免口令第一步**（`POST /api/auth/login`，password 缺省或空串）
//   + 管理员中途改策略（`auth_policy_epoch` 变）⇒ 第二步 401 pending_expired
//   + `createSession(expectedAuthPolicyEpoch)` 命不中的 HTTP 级表现（口令直通路径）
// 工单「新增单测」里漏掉的 HTTP 层判据全部补齐在下面。
// ===========================================================================

/** 用户面 host（`config.portalPublicBaseUrl` 的 hostname 必须与请求 host 逐字相等才放行）。 */
const USER_HOST = 'station.localhost';
/** `password` 缺省 ⇒ 免口令路径。 */
const NO_PW_BODY = { login: 'alice' };

/** 打用户面 host 的免口令第一步（`requestHostname` 优先读 `x-forwarded-host`）。 */
function passwordlessLogin(base, body = NO_PW_BODY, headers = { 'X-Forwarded-Host': USER_HOST }) {
  return postJson(base, '/api/auth/login', body, headers);
}

/** 直连发一个**完全不带 Host 头**的请求（`fetch` 不允许摘掉 Host ⇒ 用 node:http + `setHost:false`）。 */
function postJsonNoHost(base, pathname, body) {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: url.hostname,
      port: url.port,
      path: pathname,
      method: 'POST',
      setHost: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('#1214 片 1b 返修｜免口令第一步（仅 totp）⇒ pending + required:[totp] + verified:[]', async () => {
  const { mailer, state } = fakeMailer();
  const secret = totp.generateSecret(20);
  const s = await startServer({
    users: [await makeUser({ passwordLoginEnabled: false, mailOtpEnabled: false, totpSecret: secret })],
    mailer,
    portalPublicBaseUrl: `https://${USER_HOST}:8443`,
  });
  try {
    const res = await passwordlessLogin(s.base);
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json();
    assert.equal(body.status, 'pending');
    assert.deepEqual(body.required, ['totp'], '口令不勾 ⇒ required 里没有 password');
    assert.deepEqual(body.verified, [], '免口令 = 没有任何一项「先过」');
    assert.ok(body.pending_token.startsWith('pt_'));
    assert.equal(body.expires_in, 120, '不含 email_code ⇒ expires_in 就是 pendingTokenTtlSeconds');
    // 不含 email_code ⇒ 三个懒发信字段**一起缺席**（缺席 ≠ 空值）。
    assert.ok(!('email_hint' in body), '不含 email_code 就不该带 email_hint');
    assert.ok(!('email_code_ttl_seconds' in body));
    assert.ok(!('email_deferred' in body));
    assert.equal(res.headers.get('set-cookie'), null, '第一步不发会话 cookie');
    assert.equal(state.sent.length, 0, '一封邮件都不发');
    assert.equal(s.pool.pending.length, 1, '建了一枚 pending');
    assert.equal(s.pool.pending[0].verified_factors ?? '', '', '免口令 ⇒ 一项都没先过（不写 verified_factors）');
    assert.equal(s.pool.sessions.length, 0);

    // 这枚 pending 真的能用：过 TOTP ⇒ 会话 + 成功审计（factors=['totp']、passwordless=true）。
    // #1220 片 1：免口令 pending 只能在用户面 host 收尾（管理台 host ⇒ 401 pending_expired）。
    const step2 = await postJson(s.base, '/api/auth/login/totp', {
      pending_token: body.pending_token,
      code: totp.totp(secret),
    }, { 'X-Forwarded-Host': USER_HOST });
    assert.equal(step2.status, 200, await step2.clone().text());
    assert.ok(/fde_session_dev=/.test(step2.headers.get('set-cookie') ?? ''), '过齐 ⇒ 发会话 cookie');
    const audits = s.pool.audit.filter((a) => a.action === 'auth.login_success');
    assert.equal(audits.length, 1);
    const details = JSON.parse(audits[0].details);
    assert.deepEqual(details.factors, ['totp'], 'factors 里没有 password');
    assert.equal(details.passwordless, true, '免口令 ⇒ passwordless:true');
  } finally {
    await s.close();
  }
});

test('#1214 片 1b 返修｜免口令第一步（仅 email_code）⇒ pending + required:[email_code] + email_deferred，第一步零发信', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({
    users: [await makeUser({ passwordLoginEnabled: false, mailOtpEnabled: true, totpSecret: null })],
    mailer,
    portalPublicBaseUrl: `https://${USER_HOST}:8443`,
  });
  try {
    const res = await passwordlessLogin(s.base);
    assert.equal(res.status, 200, await res.clone().text());
    const body = await res.json();
    assert.equal(body.status, 'pending');
    assert.deepEqual(body.required, ['email_code']);
    assert.deepEqual(body.verified, []);
    assert.equal(body.email_deferred, true, '懒发信：码还没发');
    assert.equal(body.email_hint, maskEmail('alice@example.com'));
    assert.equal(body.email_code_ttl_seconds, 600);
    assert.equal(body.expires_in, 600, 'expires_in = max(pending 120s, 码 600s)');
    assert.equal(res.headers.get('set-cookie'), null);
    assert.equal(state.sent.length, 0, '第一步一封邮件都不发');
    assert.equal(s.pool.emailCodes.length, 0, '零发信 ⇒ 零码行');
    assert.equal(s.pool.pending.length, 1);

    // 码由 resend 发，校验后建会话（免口令只过这一项）。
    const code = await firstCode(s.base, body, state);
    // #1220 片 1：免口令 pending 只能在用户面 host 收尾。
    const verified = await postJson(s.base, '/api/auth/login/email-code', {
      pending_token: body.pending_token,
      code,
    }, { 'X-Forwarded-Host': USER_HOST });
    assert.equal(verified.status, 200, await verified.clone().text());
    assert.ok(/fde_session_dev=/.test(verified.headers.get('set-cookie') ?? ''));
    const audits = s.pool.audit.filter((a) => a.action === 'auth.login_success');
    const details = JSON.parse(audits[0].details);
    assert.deepEqual(details.factors, ['email_code']);
    assert.equal(details.passwordless, true);
  } finally {
    await s.close();
  }
});

test('#1214 片 1b 返修｜免口令第一步（email_code + totp，无 password）⇒ pending + required:[email_code,totp]', async () => {
  const { mailer, state } = fakeMailer();
  const secret = totp.generateSecret(20);
  const s = await startServer({
    users: [await makeUser({ passwordLoginEnabled: false, mailOtpEnabled: true, totpSecret: secret })],
    mailer,
    portalPublicBaseUrl: `https://${USER_HOST}:8443`,
  });
  try {
    const body = await (await passwordlessLogin(s.base)).json();
    assert.equal(body.status, 'pending');
    assert.deepEqual(body.required, ['email_code', 'totp'], '两项都勾着 ⇒ 两项都要过（合取）');
    assert.deepEqual(body.verified, []);
    assert.equal(body.email_deferred, true);
    assert.equal(state.sent.length, 0, '第一步零发信');

    // 只过 email_code ⇒ 还差 totp（仍 pending，不发会话）。
    // #1220 片 1：免口令 pending 只能在用户面 host 收尾。
    const code = await firstCode(s.base, body, state);
    const midRes = await postJson(s.base, '/api/auth/login/email-code', { pending_token: body.pending_token, code }, { 'X-Forwarded-Host': USER_HOST });
    assert.equal(midRes.status, 200);
    const mid = await midRes.json();
    assert.equal(mid.status, 'pending');
    assert.deepEqual(mid.verified, ['email_code']);
    assert.ok(!midRes.headers.get('set-cookie'), '还差一项就不许发会话');
    assert.equal(s.pool.sessions.length, 0);

    // 再过 totp ⇒ 会话；审计 factors 按 required 顺序、passwordless=true。
    const totpRes = await postJson(s.base, '/api/auth/login/totp', {
      pending_token: body.pending_token,
      code: totp.totp(secret),
    }, { 'X-Forwarded-Host': USER_HOST });
    assert.equal(totpRes.status, 200, await totpRes.clone().text());
    assert.ok(/fde_session_dev=/.test(totpRes.headers.get('set-cookie') ?? ''));
    const details = JSON.parse(s.pool.audit.filter((a) => a.action === 'auth.login_success')[0].details);
    assert.deepEqual(details.factors, ['email_code', 'totp']);
    assert.equal(details.passwordless, true);
  } finally {
    await s.close();
  }
});

test('#1214 片 1b 返修｜免口令第一步只允许**用户面 host**：管理台 / 未知 host / 缺 Host ⇒ 401 invalid_credentials', async () => {
  const { mailer } = fakeMailer();
  const secret = totp.generateSecret(20);
  const s = await startServer({
    users: [await makeUser({ passwordLoginEnabled: false, mailOtpEnabled: false, totpSecret: secret })],
    mailer,
    portalPublicBaseUrl: `https://${USER_HOST}:8443`,
  });
  try {
    for (const [label, headers] of [
      ['管理台 host', { 'X-Forwarded-Host': 'admin.localhost' }],
      ['未知 host', { 'X-Forwarded-Host': 'evil.example' }],
      ['用户面子域冒充（前缀不算命中）', { 'X-Forwarded-Host': `evil.${USER_HOST}` }],
    ]) {
      const res = await passwordlessLogin(s.base, NO_PW_BODY, headers);
      assert.equal(res.status, 401, `${label} ⇒ 401`);
      assert.equal((await res.json()).error.code, 'invalid_credentials', `${label} ⇒ 与口令错同形`);
      assert.equal(res.headers.get('set-cookie'), null);
    }
    // 缺 Host：直连发一个**完全不带 Host 头**的请求。
    // 注意口径：HTTP/1.1 缺 Host 会被 Node 的 HTTP 服务器自己先拒掉（400），请求根本到不了 handler；
    // handler 里那条 `requestHostname(req) === null ⇒ fail-closed` 是它背后的第二道闸。
    // 这里判的是**安全性质**：缺 Host 一定进不去（400 或 401 都算拒），且一个 pending 都不建。
    const noHost = await postJsonNoHost(s.base, '/api/auth/login', JSON.stringify(NO_PW_BODY));
    assert.ok([400, 401].includes(noHost.status), `缺 Host 必须被拒（实得 ${noHost.status}：${noHost.text}）`);
    if (noHost.status === 401) {
      assert.equal(JSON.parse(noHost.text).error.code, 'invalid_credentials');
    }
    assert.equal(s.pool.pending.length, 0, '缺 Host ⇒ 不建 pending');
    assert.equal(s.pool.sessions.length, 0);

    // 反证：同一账号打在用户面 host 上就 200（否则上面那组 401 可能只是「永远 401」）。
    const ok = await passwordlessLogin(s.base);
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.deepEqual((await ok.json()).required, ['totp']);
    assert.equal(s.pool.pending.length, 1, '只有用户面 host 那一次建了 pending');
  } finally {
    await s.close();
  }
});

test('#1214 片 1b 返修｜免口令第一步：`portalPublicBaseUrl` 未配 ⇒ fail-closed 401（两个 hostname 都是 null）', async () => {
  const { mailer } = fakeMailer();
  const secret = totp.generateSecret(20);
  // 刻意**不传** portalPublicBaseUrl：免口令路径不能因为「配置缺一项」而放行。
  const s = await startServer({
    users: [await makeUser({ passwordLoginEnabled: false, mailOtpEnabled: false, totpSecret: secret })],
    mailer,
  });
  try {
    assert.equal(s.config.portalPublicBaseUrl, undefined, '夹具自证：这一格确实没配');
    const res = await passwordlessLogin(s.base);
    assert.equal(res.status, 401, '配置缺项 ⇒ fail-closed');
    assert.equal((await res.json()).error.code, 'invalid_credentials');
    assert.equal(s.pool.pending.length, 0);
  } finally {
    await s.close();
  }
});

test('#1214 片 1b 返修｜免口令账号 must_change_password=true ⇒ 401（受限账号不许由免口令路进门）', async () => {
  const { mailer } = fakeMailer();
  const secret = totp.generateSecret(20);
  const s = await startServer({
    users: [await makeUser({
      passwordLoginEnabled: false, mailOtpEnabled: false, totpSecret: secret, mustChangePassword: true,
    })],
    mailer,
    portalPublicBaseUrl: `https://${USER_HOST}:8443`,
  });
  try {
    const res = await passwordlessLogin(s.base);
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'invalid_credentials');
    assert.equal(res.headers.get('set-cookie'), null);
    assert.equal(s.pool.pending.length, 0, '不许建 pending（更不许发会话）');
    assert.equal(s.pool.sessions.length, 0);
  } finally {
    await s.close();
  }
});

test('#1214 片 1b 返修｜免口令账号但**有效因素为空** ⇒ 401（死配置拒登，不是放行）', async () => {
  const secret = totp.generateSecret(20);
  for (const [label, patch] of [
    ['三个开关全不勾', { passwordLoginEnabled: false, totpLoginEnabled: false, mailOtpEnabled: false, totpSecret: secret }],
    ['勾了 TOTP 但未绑密钥、也没有邮箱码', {
      passwordLoginEnabled: false, totpLoginEnabled: true, mailOtpEnabled: false, totpSecret: null,
    }],
    ['勾了邮箱码但没有邮箱', {
      passwordLoginEnabled: false, totpLoginEnabled: false, mailOtpEnabled: true, totpSecret: null, email: null,
    }],
  ]) {
    const { mailer } = fakeMailer();
    const s = await startServer({
      users: [await makeUser(patch)],
      mailer,
      portalPublicBaseUrl: `https://${USER_HOST}:8443`,
    });
    try {
      const res = await passwordlessLogin(s.base);
      assert.equal(res.status, 401, `${label} ⇒ 401`);
      assert.equal((await res.json()).error.code, 'invalid_credentials', `${label} ⇒ 与口令错同形`);
      assert.equal(s.pool.pending.length, 0, `${label} ⇒ 不建 pending`);
    } finally {
      await s.close();
    }
  }
});

test('#1214 片 1b 返修｜**要求口令的账号**用空口令 ⇒ 401 invalid_credentials（不许被「空口令」蒙过去）', async () => {
  const { mailer } = fakeMailer();
  const secret = totp.generateSecret(20);
  const s = await startServer({
    users: [await makeUser({ mailOtpEnabled: false, totpSecret: secret })], // password_login_enabled 默认 true
    mailer,
    portalPublicBaseUrl: `https://${USER_HOST}:8443`,
  });
  try {
    const res = await passwordlessLogin(s.base);
    assert.equal(res.status, 401, '口令这一项勾着 ⇒ 空口令不算过');
    assert.equal((await res.json()).error.code, 'invalid_credentials');
    assert.equal(s.pool.pending.length, 0);
    assert.equal(s.pool.sessions.length, 0);

    // 反证：同一账号**带上口令**照旧 200（否则这条 401 可能只是端点坏了）。
    const ok = await login(s.base, { login: 'alice', password: PASSWORD });
    assert.equal(ok.status, 200, await ok.clone().text());
    assert.deepEqual((await ok.json()).required, ['password', 'totp']);
  } finally {
    await s.close();
  }
});

test('#1214 片 1b 返修｜免口令失败计入 loginLimiter，且与口令路径**共用同一个键** `login:${ip}:${login}`', async () => {
  const { mailer } = fakeMailer();
  const secret = totp.generateSecret(20);
  const s = await startServer({
    users: [await makeUser({ passwordLoginEnabled: false, mailOtpEnabled: false, totpSecret: secret })],
    mailer,
    portalPublicBaseUrl: `https://${USER_HOST}:8443`,
    loginRateLimit: { maxFailures: 3, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 1000 },
  });
  try {
    // 三次免口令失败（打在管理台 host ⇒ 走 fail 出口，计入同一把闸）。
    for (let i = 0; i < 3; i += 1) {
      const res = await passwordlessLogin(s.base, NO_PW_BODY, { 'X-Forwarded-Host': 'admin.localhost' });
      assert.equal(res.status, 401, `第 ${i + 1} 次失败应 401（还没到上限）`);
      assert.equal((await res.json()).error.code, 'invalid_credentials');
    }
    // 同一个键被打满 ⇒ 换走**口令路径**（口令还是对的）也照样 429：
    // 两条路各自计数 = 送一把爆破闸。
    const blocked = await login(s.base, { login: 'alice', password: PASSWORD });
    assert.equal(blocked.status, 429, '口令路径与免口令路径共用同一把闸');
    assert.equal((await blocked.json()).error.code, 'rate_limited');
    assert.ok(Number(blocked.headers.get('retry-after')) > 0, '429 必须带 Retry-After');
    // 用户面 host 的免口令路同样被挡。
    const blockedPwless = await passwordlessLogin(s.base);
    assert.equal(blockedPwless.status, 429);
    assert.equal(s.pool.pending.length, 0, '限流期间一个 pending 都不许建');
    // 失败要留审计（去重后至少一条 `auth.login_failed`；写账是 fire-and-forget ⇒ 先 drain）。
    await loginAudit.__drain();
    assert.ok(s.pool.audit.some((a) => a.action === 'auth.login_failed'), '免口令失败要记 auth.login_failed');
  } finally {
    await s.close();
  }
});

test('#1214 片 1b 返修｜管理员中途改策略（auth_policy_epoch 变）⇒ 第二步 401 pending_expired，不发会话', async () => {
  // ① TOTP 分支（口令第一步 → 第二步 TOTP）。
  {
    const { mailer } = fakeMailer();
    const secret = totp.generateSecret(20);
    const s = await startServer({
      users: [await makeUser({ mailOtpEnabled: false, totpSecret: secret })],
      mailer,
    });
    try {
      const body = await (await login(s.base)).json();
      assert.equal(body.status, 'pending');
      assert.deepEqual(body.required, ['password', 'totp']);
      assert.equal(s.pool.pending[0].auth_policy_epoch, 0, 'pending 携带建它那一刻的策略版本');

      // 管理员在两步之间改了策略（勾选变了 ⇒ auth_policy_epoch 抬一版）。
      s.pool.users[0].auth_policy_epoch = 1;

      const step2 = await postJson(s.base, '/api/auth/login/totp', {
        pending_token: body.pending_token,
        code: totp.totp(secret),
      });
      assert.equal(step2.status, 401, '策略版本对不上 ⇒ 第二步必须失败');
      assert.equal((await step2.json()).error.code, 'pending_expired');
      assert.equal(step2.headers.get('set-cookie'), null, '绝不发会话 cookie');
      assert.equal(s.pool.sessions.length, 0, '一枚会话都不许签出');
      assert.ok(!s.pool.audit.some((a) => a.action === 'auth.login_success'), '没有成功审计');
      // pending 没被消费（版本号闸拦在建会话之前 ⇒ 这枚 pending 只是过期了，不是「已用」）。
      assert.equal(s.pool.pending[0].used_at ?? null, null, '策略版本对不上 ⇒ 不走消费');
    } finally {
      await s.close();
    }
  }
  // ② 邮箱码分支（口令第一步 → resend → 第二步邮箱码）。
  {
    const { mailer, state } = fakeMailer();
    const s = await startServer({ users: [await makeUser()], mailer });
    try {
      const body = await (await login(s.base)).json();
      assert.deepEqual(body.required, ['password', 'email_code']);
      const code = await firstCode(s.base, body, state);

      s.pool.users[0].auth_policy_epoch = 1;

      const step2 = await postJson(s.base, '/api/auth/login/email-code', {
        pending_token: body.pending_token,
        code,
      });
      assert.equal(step2.status, 401);
      assert.equal((await step2.json()).error.code, 'pending_expired');
      assert.equal(step2.headers.get('set-cookie'), null);
      assert.equal(s.pool.sessions.length, 0);
      assert.ok(!s.pool.audit.some((a) => a.action === 'auth.login_success'));
    } finally {
      await s.close();
    }
  }
});

/**
 * 把「管理员刚好在建会话那一刻改了策略」注入 `createSession` 的条件 INSERT：
 * 命中前先抬 `auth_policy_epoch` ⇒ `u.auth_policy_epoch = $8` 那条谓词命不中 ⇒ 返回 null。
 * （假库「按 SQL 说的做」：产品删掉那半句谓词 ⇒ 这里不再拦住 ⇒ 用例转红。）
 */
class PolicyFlipOnSessionInsertPool extends FakePool {
  constructor(options) {
    super(options);
    this.flipped = false;
  }

  async query(sql, params = []) {
    if (!this.flipped && sql.includes('INSERT INTO login_sessions') && sql.includes('FROM users u')) {
      this.flipped = true;
      this.users[0].auth_policy_epoch = 1;
    }
    return super.query(sql, params);
  }
}

test('#1214 片 1b 返修｜口令直通路径：`expectedAuthPolicyEpoch` 命不中 ⇒ 401 且不发 cookie（createSession 回 null）', async () => {
  const { mailer } = fakeMailer();
  const user = await makeUser({ mailOtpEnabled: false, totpSecret: null }); // required 恰为 ['password']
  const pool = new PolicyFlipOnSessionInsertPool({ users: [user] });
  const s = await startServer({ users: [user], mailer, pool });
  try {
    const res = await login(s.base, { login: 'alice', password: PASSWORD });
    assert.equal(res.status, 401, '策略版本命不中 ⇒ 按认证失败处理（既有码 unauthorized）');
    assert.equal((await res.json()).error.code, 'unauthorized');
    assert.equal(res.headers.get('set-cookie'), null, '绝不发会话 cookie');
    assert.ok(pool.flipped, '夹具自证：策略版本确实在条件 INSERT 那一刻被抬过');
    assert.equal(s.pool.sessions.length, 0, '一枚会话都不许签出');
    assert.ok(!s.pool.audit.some((a) => a.action === 'auth.login_success'), '没有成功审计');
    assert.equal(s.pool.pending.length, 0, '口令直通路径不建 pending');

    // 反证：策略不再变时同一条路径是 200 + cookie（否则这条 401 可能只是路径坏了）。
    const s2 = await startServer({ users: [await makeUser({ mailOtpEnabled: false, totpSecret: null })], mailer });
    try {
      const ok = await login(s2.base, { login: 'alice', password: PASSWORD });
      assert.equal(ok.status, 200, await ok.clone().text());
      assert.ok(/fde_session_dev=/.test(ok.headers.get('set-cookie') ?? ''));
      assert.equal(s2.pool.sessions.length, 1);
    } finally {
      await s2.close();
    }
  } finally {
    await s.close();
  }
});

/**
 * 评审返修（PR #1218，#1214 片 1c）：把 hook 写成管理员 **TOTP 绑定（`admin.enrollUserTotp`）** 的
 * 等价效果——种子上库 + `auth_policy_epoch` 裸推。
 *
 * 为何这是真实威胁：纯口令账号登录第一步算出 `required = ['password']` 后进入直通路径，此时管理员
 * 完成 TOTP 绑定 ⇒ 会话虽被吊销，但**策略版本没变**的话紧随其后的 `createSession` 条件插入照样命中
 * ⇒ 签出一枚绕过新生效 TOTP 要求的会话。
 *
 * 裸推那一半不是凭空假设：用例末尾的源码钉证明 `admin.js#enrollUserTotp` 那条 UPDATE 里确实有它
 *（功能性断言在 `portal/test/login-auth-methods-admin-1214.test.js` 的 A-9 里，假库「按 SQL 说的做」）。
 */
class TotpEnrollOnSessionInsertPool extends FakePool {
  constructor(options) {
    super(options);
    this.enrolled = false;
  }

  async query(sql, params = []) {
    if (!this.enrolled && sql.includes('INSERT INTO login_sessions') && sql.includes('FROM users u')) {
      this.enrolled = true;
      // = enrollUserTotp 那条 CTE 的效果：落种子 + 策略版本号 +1（不动 auth_epoch）。
      this.users[0].totp_secret = 'SEEDSEEDSEEDSEEDSEED';
      this.users[0].auth_policy_epoch = Number(this.users[0].auth_policy_epoch ?? 0) + 1;
    }
    return super.query(sql, params);
  }
}

test('#1214 评审返修｜口令直通路径上发生 TOTP 绑定（策略版本 +1）⇒ 401 unauthorized、不发 cookie、不写成功审计', async () => {
  const { mailer } = fakeMailer();
  const user = await makeUser({ mailOtpEnabled: false, totpSecret: null }); // required 恰为 ['password']
  const pool = new TotpEnrollOnSessionInsertPool({ users: [user] });
  const s = await startServer({ users: [user], mailer, pool });
  try {
    const res = await login(s.base, { login: 'alice', password: PASSWORD });
    assert.equal(res.status, 401, '绑定后策略版本命不中 ⇒ 按认证失败处理（既有码 unauthorized）');
    assert.equal((await res.json()).error.code, 'unauthorized');
    assert.equal(res.headers.get('set-cookie'), null, '绝不发会话 cookie');
    assert.ok(pool.enrolled, '夹具自证：绑定确实发生在条件 INSERT 那一刻');
    assert.equal(s.pool.sessions.length, 0, '一枚会话都不许签出（否则就是绕过新生效 TOTP 要求的那一枚）');
    assert.ok(!s.pool.audit.some((a) => a.action === 'auth.login_success'), '没有成功审计');
    assert.equal(s.pool.pending.length, 0, '口令直通路径不建 pending');

    // 反证：不绑定（策略版本不动）时同一条路径照旧 200 + cookie。
    const s2 = await startServer({ users: [await makeUser({ mailOtpEnabled: false, totpSecret: null })], mailer });
    try {
      const ok = await login(s2.base, { login: 'alice', password: PASSWORD });
      assert.equal(ok.status, 200, await ok.clone().text());
      assert.ok(/fde_session_dev=/.test(ok.headers.get('set-cookie') ?? ''));
      assert.equal(s2.pool.sessions.length, 1);
    } finally {
      await s2.close();
    }
  } finally {
    await s.close();
  }

  // 源码钉（防回归）：TOTP 绑定 / 重置那两条 UPDATE 自己带裸推——否则上面 hook 里的那半 +1 就是空转。
  const adminSrc = fs.readFileSync(new URL('../src/admin.js', import.meta.url), 'utf8');
  for (const [name, head] of [
    ['enrollUserTotp', 'UPDATE users SET totp_secret = $2, last_totp_step = NULL,'],
    ['resetUserTotp', 'UPDATE users SET totp_secret = NULL, last_totp_step = NULL,'],
  ]) {
    const at = adminSrc.indexOf(head);
    assert.ok(at >= 0, `admin.js 里必须还能找到 ${name} 的 UPDATE 头`);
    const span = adminSrc.slice(at, at + 600);
    assert.match(span, /auth_policy_epoch\s*=\s*auth_policy_epoch\s*\+\s*1/,
      `${name} 的 UPDATE 必须自己裸推 auth_policy_epoch（TOTP 绑定/重置改了有效因素集合）`);
  }
});

// ---------------------------------------------------------------------------
// PR #1218 评审返修（#1219 片 3b）：`POST /api/auth/login/email-code/resend` 的**三个前置闸**
// （docs/api/portal.md §2.3b；实现：`http.js#handleLoginEmailCodeResend`）。
//   ① pending 有效 + 账号还在、还 active；② 策略版本一致；③ 当刻有效因素集合含 `email_code`。
// 下面两条钉的是 ②③：失败时**一封邮件都不许发**（发了等于把用户往死路上引），且不新增错误码。
// ---------------------------------------------------------------------------

test('#1219 片 3b 返修｜resend 前置闸③：TOTP-only pending（邮件码开关关着）⇒ 400 validation_failed，一封邮件都不发', async () => {
  const secret = totp.generateSecret(20);
  const { mailer, state } = fakeMailer();
  // 账号**有邮箱**（所以「没有 email_code」只能来自开关）：mail_otp_enabled=false + 绑了 TOTP
  // ⇒ required = ['password','totp']，当刻有效因素集合里没有 email_code。
  const s = await startServer({
    users: [await makeUser({ totpSecret: secret, mailOtpEnabled: false })],
    mailer,
  });
  try {
    const step1Res = await login(s.base);
    assert.equal(step1Res.status, 200);
    const step1 = await step1Res.json();
    assert.deepEqual(step1.required, ['password', 'totp'], '夹具自证：required 里没有 email_code');
    assert.equal(step1.email_deferred, undefined, '没有 email_code ⇒ 不带懒发信标志');

    const res = await postJson(s.base, '/api/auth/login/email-code/resend', {
      pending_token: step1.pending_token,
    });
    assert.equal(res.status, 400, await res.clone().text());
    const body = await res.json();
    assert.equal(body.error.code, 'validation_failed', '不新增错误码（旧的 409 email_not_registered 已删）');
    assert.equal(res.headers.get('set-cookie'), null);
    assert.equal(state.sent.length, 0, '一封邮件都不许发');
    assert.equal(s.pool.emailCodes.length, 0, '也不许落码行');
    assert.equal(s.pool.pending[0].used_at, null, 'pending 不作废（用户还能走 TOTP 那一步）');
    assert.ok(!s.pool.audit.some((a) => a.action === 'auth.email_code_sent'), '没有发信审计');

    // 反证：把这一位打开（当刻有效因素集合含 email_code）⇒ 同一端点照旧 200 发信。
    const { mailer: mailer2, state: state2 } = fakeMailer();
    const s2 = await startServer({
      users: [await makeUser({ totpSecret: secret, mailOtpEnabled: true })],
      mailer: mailer2,
    });
    try {
      const okStep1 = await (await login(s2.base)).json();
      assert.deepEqual(okStep1.required, ['password', 'email_code', 'totp'], '夹具自证：开了邮件码就有 email_code');
      const ok = await postJson(s2.base, '/api/auth/login/email-code/resend', {
        pending_token: okStep1.pending_token,
      });
      assert.equal(ok.status, 200, await ok.clone().text());
      assert.equal(state2.sent.length, 1, '反证：前置闸过得了就能发信');
      assert.equal(s2.pool.emailCodes.length, 1);
    } finally {
      await s2.close();
    }
  } finally {
    await s.close();
  }
});

test('#1219 片 3b 返修｜resend 前置闸②：管理员中途改策略（auth_policy_epoch +1）⇒ 401 pending_expired，一封邮件都不发', async () => {
  const { mailer, state } = fakeMailer();
  const s = await startServer({ users: [await makeUser()], mailer });
  try {
    const step1 = await (await login(s.base)).json();
    assert.equal(step1.status, 'pending');
    assert.deepEqual(step1.required, ['password', 'email_code'], '夹具自证：这枚 pending 确实要邮件码');

    // = `admin.js` 里的 `auth_policy_epoch = auth_policy_epoch + 1`（在线改策略的等价效果）。
    s.pool.users[0].auth_policy_epoch = Number(s.pool.users[0].auth_policy_epoch ?? 0) + 1;

    const res = await postJson(s.base, '/api/auth/login/email-code/resend', {
      pending_token: step1.pending_token,
    });
    assert.equal(res.status, 401, await res.clone().text());
    const body = await res.json();
    assert.equal(body.error.code, 'pending_expired', '策略版本对不上 ⇒ 与「pending 过期」同一个码（不新增错误码）');
    assert.equal(res.headers.get('set-cookie'), null);
    assert.equal(state.sent.length, 0, '一封邮件都不许发：这一半登录是被旧策略判过的，不许靠重发续命');
    assert.equal(s.pool.emailCodes.length, 0, '也不许落码行');
    assert.ok(!s.pool.audit.some((a) => a.action === 'auth.email_code_sent'), '没有发信审计');

    // 反证：不翻策略时同一条路径照旧 200 发信（否则这条 401 可能只是路径坏了）。
    const { mailer: mailer2, state: state2 } = fakeMailer();
    const s2 = await startServer({ users: [await makeUser()], mailer: mailer2 });
    try {
      const okStep1 = await (await login(s2.base)).json();
      const ok = await postJson(s2.base, '/api/auth/login/email-code/resend', {
        pending_token: okStep1.pending_token,
      });
      assert.equal(ok.status, 200, await ok.clone().text());
      assert.equal(state2.sent.length, 1);
      assert.equal(s2.pool.emailCodes.length, 1);
    } finally {
      await s2.close();
    }
  } finally {
    await s.close();
  }
});
