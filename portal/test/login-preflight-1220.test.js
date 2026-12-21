// #1220 片 1（identifier-first 后端）：preflight 端点 + 管理台 host 贯穿 + 限流 + 跨 host 收尾拦截。
//
// 判据来源：issue #1220（含「评审与修订」）。契约要点：
//   · `POST /api/auth/login/preflight` `{ login }` ⇒ `{ required, email_code_ttl_seconds? }`；
//     不建 pending、不发信、**不返回 `email_hint`** 或其它账号细节；
//     未知/停用/死配置一律兜底 `{ required: ['password'] }`。
//   · `requiredForRequest(state, { onUserFace })`：非用户面 host（管理台/未知/未配）前置补 `password`
//     ⇒ 管理台入口不接受免口令。
//   · 限流双闸（同一把 `preflightLimiter`，阈值同 `loginRateLimit`）：
//       `preflight:${ip}` 每个请求都记（成功也记）；
//       `preflight:${ip}:${login}` 只在未知/停用/死配置时记。
//   · 跨 host 拦截（blocker）：用户面创建的免口令 pending 不能在管理台 host 用 TOTP/邮箱码收尾。

import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import * as auth from '../src/auth.js';
import * as totp from '../src/totp.js';
import { FakePool } from './fake-pool.js';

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
let passwordHashCache = null;
async function passwordHash() {
  if (!passwordHashCache) passwordHashCache = await auth.hashPassword(PASSWORD);
  return passwordHashCache;
}

const USER_HOST = 'station.localhost';
const ADMIN_HOST = 'admin.localhost';
const USER_BASE = `https://${USER_HOST}:8443`;
const ADMIN_BASE = `https://${ADMIN_HOST}:8443`;

function fakeMailer({ enabled = true } = {}) {
  const state = { enabled, sent: [], fail: false };
  const mailer = {
    get enabled() {
      return state.enabled;
    },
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

async function makeUser({
  id = 'u1', login = 'alice', email = 'alice@example.com', totpSecret = null,
  mailOtpEnabled = false, totpLoginEnabled = true, locale = null,
  passwordLoginEnabled = true, mustChangePassword = false, status = 'active',
} = {}) {
  return {
    id,
    login,
    display_name: login,
    role: 'fde',
    fde_name: login,
    auth_source: 'local',
    status,
    email,
    password_hash: await passwordHash(),
    totp_secret: totpSecret,
    last_totp_step: null,
    mail_otp_enabled: mailOtpEnabled,
    totp_login_enabled: totpLoginEnabled,
    password_login_enabled: passwordLoginEnabled,
    must_change_password: mustChangePassword,
    locale,
  };
}

const openServers = new Set();
async function closeServer(server) {
  openServers.delete(server);
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}
after(async () => {
  for (const server of [...openServers]) await closeServer(server);
});

async function startServer({
  users = [],
  mailer,
  portalPublicBaseUrl,
  adminPublicBaseUrl = ADMIN_BASE,
  loginRateLimit,
} = {}) {
  const staticDir = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'station-static-preflight-')));
  fs.writeFileSync(path.join(staticDir, 'index.html'), 'SECRET_INDEX');
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: loginRateLimit ?? { maxFailures: 100, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 10000 },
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
    mail: { killSwitch: false },
    loginEmailCode: {
      ttlSeconds: 600,
      maxAttempts: 5,
      resendCooldownSeconds: 60,
      maxResends: 3,
    },
    adminPublicBaseUrl,
    ...(portalPublicBaseUrl !== undefined ? { portalPublicBaseUrl } : {}),
  };
  const pool = new FakePool({ users });
  const server = createServer({ pool, config, mailerProvider: fakeProvider(mailer) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  openServers.add(server);
  return {
    server,
    pool,
    config,
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => closeServer(server),
  };
}

/** 原生 http 请求：显式带 `Host` 头（fetch/undici 不允许覆盖 Host），用来区分用户面 / 管理台两面。 */
function rawPost(base, pathname, body, host) {
  const u = new URL(base);
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: pathname,
      method: 'POST',
      headers: {
        Host: host,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        text,
        json: () => JSON.parse(text),
      }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const preflightUser = (s, login) => rawPost(s.base, '/api/auth/login/preflight', { login }, USER_HOST);
const preflightAdmin = (s, login) => rawPost(s.base, '/api/auth/login/preflight', { login }, ADMIN_HOST);
const totpCode = (secret) => totp.totp(secret);

function lastCode(state) {
  const mail = state.sent[state.sent.length - 1];
  assert.ok(mail, '应当至少发出一封邮件');
  const match = String(mail.text).match(/\b(\d{6})\b/);
  assert.ok(match, `邮件正文里应有 6 位码：${mail.text}`);
  return match[1];
}

// ---------------------------------------------------------------------------
// ① preflight 组合（用户面 / 管理台）+ 兜底 + 不泄账号细节
// ---------------------------------------------------------------------------

test('#1220 片 1｜preflight 各 required 组合、兜底形态与「不返回 email_hint」', async () => {
  const { mailer } = fakeMailer();
  const secret = totp.generateSecret(20);
  const s = await startServer({
    users: [
      await makeUser({ id: 'u1', login: 'alice' }),
      await makeUser({ id: 'u2', login: 'bob', totpSecret: secret }),
      await makeUser({
        id: 'u3', login: 'carol', passwordLoginEnabled: false, totpSecret: secret,
      }),
      await makeUser({
        id: 'u4', login: 'dave', email: 'dave@example.com', passwordLoginEnabled: false,
        mailOtpEnabled: true, totpSecret: secret,
      }),
      // 死配置：口令不勾、TOTP 勾着但没绑密钥、邮件码没开
      await makeUser({
        id: 'u5', login: 'erin', passwordLoginEnabled: false, totpLoginEnabled: true,
        mailOtpEnabled: false, totpSecret: null,
      }),
      await makeUser({ id: 'u6', login: 'fay', status: 'disabled' }),
    ],
    mailer,
    portalPublicBaseUrl: USER_BASE,
  });
  try {
    // 仅 password
    {
      const res = await preflightUser(s, 'alice');
      assert.equal(res.status, 200, res.text);
      const body = res.json();
      assert.deepEqual(body.required, ['password']);
      assert.deepEqual(Object.keys(body), ['required'], '仅口令 ⇒ 只有 required 一个键');
      assert.ok(!('email_hint' in body), '不返回 email_hint');
      assert.ok(!('email_code_ttl_seconds' in body), '不含 email_code 时无 TTL');
    }
    // password + totp
    {
      const body = (await preflightUser(s, 'bob')).json();
      assert.deepEqual(body.required, ['password', 'totp']);
      assert.deepEqual(Object.keys(body), ['required']);
    }
    // 免口令仅 totp（用户面）
    {
      const body = (await preflightUser(s, 'carol')).json();
      assert.deepEqual(body.required, ['totp']);
      assert.deepEqual(Object.keys(body), ['required']);
    }
    // email_code + totp（无 password，用户面）⇒ 带 email_code_ttl_seconds，不带 email_hint
    {
      const res = await preflightUser(s, 'dave');
      assert.equal(res.status, 200, res.text);
      const body = res.json();
      assert.deepEqual(body.required, ['email_code', 'totp']);
      assert.equal(body.email_code_ttl_seconds, 600);
      assert.ok(!('email_hint' in body), 'preflight 不返回 email_hint');
      assert.deepEqual(Object.keys(body).sort(), ['email_code_ttl_seconds', 'required']);
    }
    // 未知账号 ⇒ 兜底 ['password']
    {
      const res = await preflightUser(s, 'ghost');
      assert.equal(res.status, 200);
      assert.deepEqual(res.json(), { required: ['password'] });
    }
    // 停用账号 ⇒ 兜底 ['password']
    {
      const res = await preflightUser(s, 'fay');
      assert.equal(res.status, 200);
      assert.deepEqual(res.json(), { required: ['password'] });
    }
    // 死配置（有效因素集合为空）⇒ 兜底 ['password']
    {
      const res = await preflightUser(s, 'erin');
      assert.equal(res.status, 200);
      assert.deepEqual(res.json(), { required: ['password'] });
    }
    assert.equal(s.pool.pending.length, 0, 'preflight 不建 pending');
    assert.equal(s.pool.sessions.length, 0, 'preflight 不发会话');
    assert.equal(s.pool.emailCodes.length, 0, 'preflight 不发信');
    assert.equal(s.pool.audit.length, 0, 'preflight 不写登录审计');
  } finally {
    await s.close();
  }
});

test('#1220 片 1｜host：管理台 host 上免口令账号前置补 password；未配 portalPublicBaseUrl ⇒ 按非用户面处理', async () => {
  const { mailer } = fakeMailer();
  const secret = totp.generateSecret(20);
  const users = [
    await makeUser({ id: 'u1', login: 'carol', passwordLoginEnabled: false, totpSecret: secret }),
    await makeUser({
      id: 'u2', login: 'dave', email: 'dave@example.com', passwordLoginEnabled: false,
      mailOtpEnabled: true, totpSecret: secret,
    }),
  ];
  {
    const s = await startServer({ users, mailer, portalPublicBaseUrl: USER_BASE });
    try {
      assert.equal(s.config.adminPublicBaseUrl, ADMIN_BASE, '夹具自证：管理台 base 配好了');
      const adminCarol = (await preflightAdmin(s, 'carol')).json();
      assert.deepEqual(adminCarol.required, ['password', 'totp'], '管理台 host 前置补 password');
      const adminDave = (await preflightAdmin(s, 'dave')).json();
      assert.deepEqual(adminDave.required, ['password', 'email_code', 'totp']);
      assert.equal(adminDave.email_code_ttl_seconds, 600);
      // 反证：同一账号在用户面仍是免口令形态。
      assert.deepEqual((await preflightUser(s, 'carol')).json().required, ['totp']);
    } finally {
      await s.close();
    }
  }
  {
    // 未配 portalPublicBaseUrl ⇒ onUserFaceHost fail-closed（false）⇒ 补 password
    const s = await startServer({ users, mailer });
    try {
      assert.equal(s.config.portalPublicBaseUrl, undefined, '夹具自证：这一格确实没配');
      const body = (await preflightUser(s, 'carol')).json();
      assert.deepEqual(body.required, ['password', 'totp'], '未配用户面 base ⇒ 按非用户面处理');
    } finally {
      await s.close();
    }
  }
});

test('#1220 片 1｜preflight 校验：空 login / 超长 ⇒ 400 validation_failed', async () => {
  const { mailer } = fakeMailer();
  const s = await startServer({
    users: [await makeUser({ id: 'u1', login: 'alice' })],
    mailer,
    portalPublicBaseUrl: USER_BASE,
  });
  try {
    for (const body of [{}, { login: '' }, { login: '   ' }]) {
      const res = await rawPost(s.base, '/api/auth/login/preflight', body, USER_HOST);
      assert.equal(res.status, 400);
      const err = res.json().error;
      assert.equal(err.code, 'validation_failed');
      assert.equal(err.message, 'login 为必填');
    }
    const tooLong = await rawPost(s.base, '/api/auth/login/preflight', { login: 'a'.repeat(129) }, USER_HOST);
    assert.equal(tooLong.status, 400);
    const err = tooLong.json().error;
    assert.equal(err.code, 'validation_failed');
    assert.match(err.message, /login 长度超过上限 128/);
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// ② 限流双闸
// ---------------------------------------------------------------------------

test('#1220 片 1｜限流 IP 桶：每个 preflight 请求都计数（成功也计），达阈值 429 + Retry-After', async () => {
  const { mailer } = fakeMailer();
  const s = await startServer({
    users: [await makeUser({ id: 'u1', login: 'alice' })],
    mailer,
    portalPublicBaseUrl: USER_BASE,
    loginRateLimit: { maxFailures: 3, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 1000 },
  });
  try {
    for (let i = 1; i <= 3; i += 1) {
      const res = await preflightUser(s, 'alice');
      assert.equal(res.status, 200, `第 ${i} 次已知账号 preflight 仍应 200`);
      assert.deepEqual(res.json().required, ['password']);
    }
    // 3 次成功（IP 桶记满）⇒ 第 4 次 429，即使账号是已知的。
    const blocked = await preflightUser(s, 'alice');
    assert.equal(blocked.status, 429);
    const err = blocked.json().error;
    assert.equal(err.code, 'rate_limited');
    assert.ok(Number(blocked.headers['retry-after']) > 0, '429 必须带 Retry-After');
    assert.equal(s.pool.pending.length, 0);
    assert.equal(s.pool.sessions.length, 0);
  } finally {
    await s.close();
  }
});

test('#1220 片 1｜限流 login 桶：只在未知/停用/死配置时计数；login 大小写/trim 归一同一键', async () => {
  const secret = totp.generateSecret(20);
  const { mailer } = fakeMailer();
  const s = await startServer({
    users: [
      await makeUser({ id: 'u1', login: 'alice' }),
      await makeUser({
        id: 'u2', login: 'erin', passwordLoginEnabled: false, totpLoginEnabled: false,
        mailOtpEnabled: false, totpSecret: secret,
      }),
    ],
    mailer,
    portalPublicBaseUrl: USER_BASE,
    loginRateLimit: { maxFailures: 2, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 1000 },
  });
  try {
    const IP_KEY = 'preflight:127.0.0.1';
    // 未知账号：'Ghost' / ' ghost ' / 'GHOST' 归一成同一个键（trim + toLowerCase）。
    const first = await preflightUser(s, 'Ghost');
    assert.equal(first.status, 200);
    assert.deepEqual(first.json(), { required: ['password'] });
    s.server.ctx.preflightLimiter.reset(IP_KEY); // 只清 IP 桶，保留 login 桶

    const second = await preflightUser(s, ' ghost ');
    assert.equal(second.status, 200);
    s.server.ctx.preflightLimiter.reset(IP_KEY);

    const third = await preflightUser(s, 'GHOST');
    assert.equal(third.status, 429, '第三次同键未知账号 ⇒ login 桶打满');
    assert.equal(third.json().error.code, 'rate_limited');
    assert.ok(Number(third.headers['retry-after']) > 0);

    // 已知账号不触发 login 桶：把同一已知账号打满 N 次（每次清 IP 桶），仍然每次 200。
    const sizeBeforeKnown = s.server.ctx.preflightLimiter.size();
    for (let i = 1; i <= 5; i += 1) {
      const res = await preflightUser(s, 'alice');
      assert.equal(res.status, 200, `已知账号第 ${i} 次 preflight 不应被 login 桶挡`);
      s.server.ctx.preflightLimiter.reset(IP_KEY);
    }
    // 已知账号只碰 IP 桶、从未写 login 桶 ⇒ 除上面 ghost 留下的键外，limiter 条目数不变。
    assert.equal(s.server.ctx.preflightLimiter.size(), sizeBeforeKnown, '已知账号不产生 login 桶条目');
    // 死配置账号仍计 login 桶（第 3 次同键 ⇒ 429）。
    for (let i = 1; i <= 2; i += 1) {
      const res = await preflightUser(s, 'erin');
      assert.equal(res.status, 200);
      assert.deepEqual(res.json(), { required: ['password'] });
      s.server.ctx.preflightLimiter.reset(IP_KEY);
    }
    const erinBlocked = await preflightUser(s, 'erin');
    assert.equal(erinBlocked.status, 429, '死配置账号计入 login 桶');
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// ③ 跨 host 拦截（blocker）：用户面免口令 pending 不能在管理台 host 收尾
// ---------------------------------------------------------------------------

test('#1220 片 1｜跨 host 拦截：用户面免口令 pending 在管理台 host 用 TOTP 收尾 ⇒ 401 pending_expired；用户面正常收尾', async () => {
  const { mailer } = fakeMailer();
  const secret = totp.generateSecret(20);
  const s = await startServer({
    users: [await makeUser({
      id: 'u1', login: 'carol', passwordLoginEnabled: false, totpSecret: secret,
    })],
    mailer,
    portalPublicBaseUrl: USER_BASE,
  });
  try {
    // 用户面创建免口令 pending（仅 TOTP 账号，空口令第一步）。
    const step1 = await rawPost(s.base, '/api/auth/login', { login: 'carol' }, USER_HOST);
    assert.equal(step1.status, 200, step1.text);
    const pending = step1.json();
    assert.equal(pending.status, 'pending');
    assert.deepEqual(pending.required, ['totp']);
    assert.deepEqual(pending.verified, []);
    assert.equal(s.pool.pending.length, 1);

    const code = totpCode(secret);
    // 管理台 host 用同一枚 pending + TOTP 收尾 ⇒ 401 pending_expired、无 cookie、无会话、pending 未消费。
    const blocked = await rawPost(s.base, '/api/auth/login/totp', {
      pending_token: pending.pending_token, code,
    }, ADMIN_HOST);
    assert.equal(blocked.status, 401, blocked.text);
    assert.equal(blocked.json().error.code, 'pending_expired');
    assert.equal(blocked.headers['set-cookie'], undefined, '不得发 cookie');
    assert.equal(s.pool.sessions.length, 0, '不得建会话');
    assert.equal(s.pool.pending[0].used_at, null, 'pending 未被消费');
    assert.ok(!s.pool.audit.some((a) => a.action === 'auth.login_success'), '不得写成功审计');

    // 反证：同一枚 pending 在用户面 host 正常收尾发会话。
    const ok = await rawPost(s.base, '/api/auth/login/totp', {
      pending_token: pending.pending_token, code,
    }, USER_HOST);
    assert.equal(ok.status, 200, ok.text);
    assert.ok(ok.headers['set-cookie'], '用户面收尾应当发会话 cookie');
    assert.equal(s.pool.sessions.length, 1);
    assert.notEqual(s.pool.pending[0].used_at, null, '用户面收尾消费 pending');
    const audit = s.pool.audit.filter((a) => a.action === 'auth.login_success');
    assert.equal(audit.length, 1);
    const details = JSON.parse(audit[0].details);
    assert.deepEqual(details.factors, ['totp']);
    assert.equal(details.passwordless, true);
  } finally {
    await s.close();
  }
});

test('#1220 片 1｜跨 host 拦截：用户面免口令 pending 在管理台 host 用邮箱码收尾 ⇒ 401 pending_expired；用户面正常收尾', async () => {
  const { mailer, state } = fakeMailer();
  const secret = totp.generateSecret(20);
  const s = await startServer({
    users: [await makeUser({
      id: 'u1', login: 'dave', email: 'dave@example.com', passwordLoginEnabled: false,
      mailOtpEnabled: true, totpSecret: secret,
    })],
    mailer,
    portalPublicBaseUrl: USER_BASE,
  });
  try {
    const step1 = await rawPost(s.base, '/api/auth/login', { login: 'dave' }, USER_HOST);
    assert.equal(step1.status, 200, step1.text);
    const pending = step1.json();
    assert.deepEqual(pending.required, ['email_code', 'totp']);
    assert.deepEqual(pending.verified, []);

    // 用户面发码
    const resent = await rawPost(s.base, '/api/auth/login/email-code/resend', {
      pending_token: pending.pending_token,
    }, USER_HOST);
    assert.equal(resent.status, 200, resent.text);
    const code = lastCode(state);

    // 管理台 host 用邮箱码收尾 ⇒ 401 pending_expired、无 cookie、无会话、pending 与码都未被消费。
    const blocked = await rawPost(s.base, '/api/auth/login/email-code', {
      pending_token: pending.pending_token, code,
    }, ADMIN_HOST);
    assert.equal(blocked.status, 401, blocked.text);
    assert.equal(blocked.json().error.code, 'pending_expired');
    assert.equal(blocked.headers['set-cookie'], undefined);
    assert.equal(s.pool.sessions.length, 0);
    assert.equal(s.pool.pending[0].used_at, null, 'pending 未被消费');
    assert.equal(s.pool.emailCodes[0].consumed_at, null, '邮箱码未被消费');
    assert.ok(!s.pool.audit.some((a) => a.action === 'auth.login_success'));

    // 反证：同一枚 pending + 同一枚码在用户面 host 正常推进（email_code 已过，还差 totp）。
    const afterEmail = await rawPost(s.base, '/api/auth/login/email-code', {
      pending_token: pending.pending_token, code,
    }, USER_HOST);
    assert.equal(afterEmail.status, 200, afterEmail.text);
    const mid = afterEmail.json();
    assert.equal(mid.status, 'pending');
    assert.deepEqual(mid.verified, ['email_code']);
    assert.equal(s.pool.sessions.length, 0);

    const done = await rawPost(s.base, '/api/auth/login/totp', {
      pending_token: pending.pending_token, code: totpCode(secret),
    }, USER_HOST);
    assert.equal(done.status, 200, done.text);
    assert.ok(done.headers['set-cookie']);
    assert.equal(s.pool.sessions.length, 1);
    const details = JSON.parse(s.pool.audit.filter((a) => a.action === 'auth.login_success')[0].details);
    assert.deepEqual(details.factors, ['email_code', 'totp']);
    assert.equal(details.passwordless, true);
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// ④ 管理台 host 口令路径（免口令账号）：required/verified 含 password，审计 passwordless=false
// ---------------------------------------------------------------------------

test('#1220 片 1｜管理台 host 口令路径（免口令账号）：pending required/verified 含 password，审计 passwordless=false', async () => {
  const { mailer } = fakeMailer();
  const secret = totp.generateSecret(20);
  const s = await startServer({
    users: [await makeUser({
      id: 'u1', login: 'carol', passwordLoginEnabled: false, totpSecret: secret,
    })],
    mailer,
    portalPublicBaseUrl: USER_BASE,
  });
  try {
    const step1 = await rawPost(s.base, '/api/auth/login', {
      login: 'carol', password: PASSWORD,
    }, ADMIN_HOST);
    assert.equal(step1.status, 200, step1.text);
    const pending = step1.json();
    assert.equal(pending.status, 'pending');
    assert.deepEqual(pending.required, ['password', 'totp'], '管理台 host 上 required 前置补 password');
    assert.deepEqual(pending.verified, ['password'], '口令已过并入 verified');
    assert.equal(s.pool.pending[0].verified_factors, 'password');

    const done = await rawPost(s.base, '/api/auth/login/totp', {
      pending_token: pending.pending_token, code: totpCode(secret),
    }, ADMIN_HOST);
    assert.equal(done.status, 200, done.text);
    assert.ok(done.headers['set-cookie']);
    assert.equal(s.pool.sessions.length, 1);
    const audits = s.pool.audit.filter((a) => a.action === 'auth.login_success');
    assert.equal(audits.length, 1);
    const details = JSON.parse(audits[0].details);
    assert.equal(details.passwordless, false, '管理台口令路径 ⇒ 审计 passwordless=false');
    assert.deepEqual(details.factors, ['password', 'totp']);
  } finally {
    await s.close();
  }
});
