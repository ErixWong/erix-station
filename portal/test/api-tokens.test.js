// issue #736：API 令牌（`st_` 前缀，admin 代签，只存 SHA-256 hash）。
// 契约：docs/api/portal.md §2.13；认证缝设计：docs/api/portal.md §2.2。
// 判据 = 工单 §4 M2 的 ①..⑬ + 登出配对（⑭）+ 零邮件动机用例（⑮）+ 停用态三格 ⑯⑰⑱。
// #736 停用后：三端点（签发/列表/吊销）恒 404 ⇒ 本文件不再经 HTTP 签发，
// 改直调 apiTokens.mintToken 拿明文；认证缝（Bearer）断言一条不少。
//
// 为什么起真 server：判据大半在 HTTP 边界（③不吐 `Set-Cookie`、
// ②`X-Auth-Method` 由派发层写、④错误信封、⑭登出守卫）——
// 直接调 seam 会绕过派发层。
// 假库不校列名 ⇒ 四条 SQL 已在真库事务对账并 ROLLBACK（见 M2 交棒）。
// 隔离约定（docs/testing.md §2.1）：注入 `FakePool`，不碰真实 DB。

import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import * as auth from '../src/auth.js';
import * as apiTokens from '../src/api-tokens.js';
import { FakePool } from './fake-pool.js';

// ---- 夹具生命周期：mkdtemp 与注册 rm 必须在同一条用例内闭环（#880）----
// 本文件建的每一个 /tmp 目录都进 tmpDirs；漏一个就会在 /tmp 留下 station-static-apitokens-*，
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

const openServers = new Set();
async function closeServer(server) {
  openServers.delete(server);
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(() => resolve()));
}
after(async () => {
  for (const server of [...openServers]) await closeServer(server);
});

/**
 * 记录型假 provider（形状同 login-email-code 测试）。
 * `enabled:false` = 通道不可用；口令步若想寄信会落进 `sent`
 * ⇒ 「用令牌 = 零邮件」可直接断言。
 */
function fakeProvider() {
  const sent = [];
  const mailer = {
    enabled: false,
    async send(m) {
      sent.push(m);
      return { ok: false, reason: 'disabled' };
    },
  };
  return { sent, get: async () => mailer, invalidate() {} };
}

async function makeUser({ id, login, role = 'fde', fde_name = login, mailOtp = false }) {
  return {
    id,
    login,
    display_name: login,
    role,
    fde_name,
    auth_source: 'local',
    status: 'active',
    email: `${login}@example.com`,
    password_hash: await passwordHash(),
    totp_secret: null,
    last_totp_step: null,
    // 工单动机：开邮箱码的账号口令步必寄真邮件
    // ⇒ ⑮ 用 `mailOtp:true` 专测；其余用例关邮箱码，
    // 只为 cookie 登录在假库里确定性直达。
    mail_otp_enabled: mailOtp,
    totp_login_enabled: false,
    must_change_password: false,
    file_upload_enabled: false,
  };
}

async function startServer({ users }) {
  const staticDir = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'station-static-apitokens-')));
  fs.writeFileSync(path.join(staticDir, 'index.html'), 'SECRET_INDEX');
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: {
      maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 10000,
    },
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
    loginEmailCode: { ttlSeconds: 600, maxAttempts: 5, resendCooldownSeconds: 60, maxResends: 3 },
  };
  const pool = new FakePool({ users });
  const provider = fakeProvider();
  const server = createServer({ pool, config, mailerProvider: provider });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  openServers.add(server); // 断言抛了也要收摊，否则事件循环永不空
  const base = `http://127.0.0.1:${server.address().port}`;
  return { pool, provider, base, close: () => closeServer(server) };
}

async function req(base, { method = 'GET', pathname = '/api/me', body, cookie, authz } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (cookie) headers.cookie = cookie;
  if (authz) headers.authorization = authz;
  const res = await fetch(base + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON：调用方自己断言 text */ }
  return {
    status: res.status,
    json,
    text,
    setCookie: res.headers.get('set-cookie'),
    headers: res.headers,
  };
}

/** 口令登录取 cookie（夹具账号无 TOTP、通道不可用 ⇒ 口令步直达）。 */
async function loginCookie(base, login) {
  const res = await req(base, {
    method: 'POST', pathname: '/api/auth/login', body: { login, password: PASSWORD },
  });
  assert.equal(res.status, 200, `登录应直达: ${res.text}`);
  assert.ok(res.setCookie, '登录响应应带会话 cookie');
  return res.setCookie.split(';')[0];
}

async function harness({ logins = ['root', 'eric'], extraUsers = [] } = {}) {
  const users = [...extraUsers];
  for (const login of logins) {
    const role = login === 'root' ? 'admin' : 'fde';
    users.push(await makeUser({ id: `u-${login}`, login, role }));
  }
  const env = await startServer({ users });
  env.cookies = {};
  for (const login of logins) env.cookies[login] = await loginCookie(env.base, login);
  const tokenPath = (login, id) => `/api/admin/users/${login}/tokens${id ? `/${id}` : ''}`;
  env.tokenPath = tokenPath;
  // #736 停用后：签发/列表/吊销端点恒 404，测试不再经 HTTP 拿令牌。
  // 直调 apiTokens.mintToken（模块与函数仍保留 ⇒ 能力保留）拿明文；其余断言照走 Bearer 打业务接口。
  // 成功返回 `{id,name,scopes,created_at,token}`；撞 UNIQUE(user,name) 返回 `{minted:null,token}`。
  env.mint = async (target, name = 'ci') => {
    const token = apiTokens.generateApiToken();
    const tokenHash = apiTokens.hashApiToken(token);
    const minted = await apiTokens.mintToken(env.pool, { userId: `u-${target}`, name, tokenHash });
    return minted ? { ...minted, token } : { minted: null, token };
  };
  env.revokeDirect = (target, id) => apiTokens.revokeToken(env.pool, { userId: `u-${target}`, tokenId: id });
  // 停用态下「原始打到端点」的请求助手（仅供断言端点 404 的格子用；cookie 必须是 admin）。
  env.rawMint = (actor, target, body) => req(env.base, {
    method: 'POST', pathname: tokenPath(target), cookie: env.cookies[actor], body,
  });
  env.rawList = (actor, target) => req(env.base, {
    method: 'GET', pathname: tokenPath(target), cookie: env.cookies[actor],
  });
  env.rawRevoke = (actor, target, id) => req(env.base, {
    method: 'DELETE', pathname: tokenPath(target, id), cookie: env.cookies[actor],
  });
  // `touchToken` 是 fire-and-forget（设计点 8）：断言前让微任务/定时器落地。
  env.settle = () => new Promise((resolve) => setTimeout(resolve, 25));
  env.row = (name) => env.pool.apiTokens.find((t) => t.name === name);
  return env;
}

// ① 签发（直调 mintToken）返回明文一次；库中只存 hash。（端点停用⇒不再断 201，改证函数仍工作。）
test('① 签发返回明文一次；库中只存 hash', async () => {
  const env = await harness();
  const res = await env.mint('eric', 'ci');
  assert.ok(res.token && res.id, '直调 mintToken 应签发成功');
  assert.deepEqual(Object.keys(res).sort(), ['created_at', 'id', 'name', 'scopes', 'token']);
  const { token, id, name, scopes, created_at: createdAt } = res;
  assert.match(token, /^st_[A-Za-z0-9_-]{43}$/, 'st_ + 32B base64url');
  assert.equal(name, 'ci');
  assert.deepEqual(scopes, []);
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  assert.match(id, UUID, '库列面 id 是 uuid');
  assert.ok(createdAt, 'created_at 由 DDL 默认给值（直调拿到的是 Date；旧测经 HTTP 会序列化成串）');
  assert.ok(!Number.isNaN(new Date(createdAt).getTime()), 'created_at 是有效时间');

  assert.equal(env.pool.apiTokens.length, 1);
  const row = env.pool.apiTokens[0];
  assert.equal(row.token_hash, apiTokens.hashApiToken(token), '库里存 hash，不存明文');
  assert.match(row.token_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(row.token_hash, token);
  assert.doesNotMatch(JSON.stringify(env.pool.apiTokens), new RegExp(token), '明文绝不落库');
  await env.close();
});

// ② cookie 与 Bearer 解析出的 user **逐字段相等**（设计点 3：同一个对象）。
// 代码事实（以代码为准）：`findApiTokenUser` 折的 `user.auth_source`
// 是**账号自己的来源**（`local`），不是工单 §2.7 说的派生值
// `api_token` ⇒ 两路径 user 零差异；「令牌来的」由
// `X-Auth-Method` 头（仅令牌路径）与 `session.viaToken` 承担。
// 真库 user 列面（对账 SQL ③，见 M2 交棒）含 email/password_hash/totp_secret/
// last_totp_step/mail_otp_enabled 等 15+3 列；两路径都只投影 8 列
// {id,login,display_name,role,fde_name,auth_source,must_change_password,
// file_upload_enabled} ⇒ 秘密列全在 user 之外——深比较守的就是这个。
test('② 两条认证路径的 user 逐字段一致（#1340：agent_api 仅认证于 /api/agent/*，user 折形在模块层比对）', async () => {
  const env = await harness();
  const mint = await env.mint('eric', 'ci');
  // 令牌路径折形（模块层：#1340 白名单后 HTTP 面 agent_api 只认 /api/agent/*，那里无 handler 拿不到 user JSON）。
  const viaToken = await apiTokens.findApiTokenUser(env.pool, mint.token);
  assert.ok(viaToken && viaToken.viaToken === true, 'findApiTokenUser 折会话并带 viaToken');
  // cookie 路径折形：取登录 cookie 值喂 findSessionUser（与 resolveSession 同一入口）。
  const cookieValue = env.cookies.eric.split(';')[0].split('=').slice(1).join('=');
  const viaCookie = await auth.findSessionUser(env.pool, cookieValue);
  assert.ok(viaCookie, 'cookie 会话解析成功');
  assert.deepEqual(
    Object.keys(viaToken.user).sort(),
    ['auth_source', 'display_name', 'fde_name', 'file_upload_enabled', 'id', 'is_admin', 'locale', 'login',
      'must_change_password', 'role', 'role_id', 'role_name'],
    '令牌路径的 user 键集 = cookie 路径的键集（秘密列不许混进来）',
  );
  assert.deepEqual(viaToken.user, viaCookie.user,
    '两路径 user 逐字段相等（auth_source 是账号自己的 local）');
  assert.equal(viaToken.session.id, null, '令牌会话无 login_sessions 行 ⇒ session.id null（不发 Set-Cookie 的前提）');
  // HTTP 面：agent_api Bearer 打 /api/me（requireSession 非 agent 路由）⇒ 403 forbidden（白名单）。
  assert.equal((await req(env.base, { authz: `Bearer ${mint.token}` })).status, 403);
  // 打 /api/agent/* ⇒ 认证通过（无 handler ⇒ 404），且发 X-Auth-Method。
  const onAgent = await req(env.base, { pathname: '/api/agent/ping', authz: `Bearer ${mint.token}` });
  assert.equal(onAgent.status, 404);
  assert.equal(onAgent.headers.get('x-auth-method'), 'api_token', '认证通过的 agent_api 发 X-Auth-Method');
  assert.equal(env.provider.sent.length, 0, '全程零邮件');
  await env.close();
});

// ③ 令牌请求不吐 Set-Cookie（连续 3 次）。
test('③ 令牌请求绝不触发 Set-Cookie', async () => {
  const env = await harness();
  const mint = await env.mint('eric', 'ci');
  const bearer = `Bearer ${mint.token}`;
  for (let i = 1; i <= 3; i += 1) {
    const res = await req(env.base, { pathname: '/api/agent/ping', authz: bearer });
    assert.equal(res.status, 404, `第 ${i} 次：agent_api 认证通过后落 404（无 handler）`);
    assert.equal(res.setCookie, null, `第 ${i} 次令牌请求不应吐 Set-Cookie`);
    assert.equal(res.headers.get('x-auth-method'), 'api_token', '认证通过 ⇒ X-Auth-Method');
  }
  await env.close();
});

// ④ cookie + Bearer 同时 ⇒ 400 `ambiguous_credential`（先于 scheme 判定）。
test('④ cookie 与 Bearer 同时出现 ⇒ 400 ambiguous_credential', async () => {
  const env = await harness();
  const mint = await env.mint('eric', 'ci');
  const res = await req(env.base, { cookie: env.cookies.eric, authz: `Bearer ${mint.token}` });
  assert.equal(res.status, 400);
  assert.equal(res.json.error.code, 'ambiguous_credential');
  // 反证：只给 cookie ⇒ 200；只给 Bearer（打 /api/me）⇒ 403 forbidden（#1340 白名单），都**不是** 400。
  assert.equal((await req(env.base, { cookie: env.cookies.eric })).status, 200);
  assert.equal((await req(env.base, { authz: `Bearer ${mint.token}` })).status, 403);
  await env.close();
});

// ⑤ `Authorization: Basic ...`（无 cookie）⇒ 401 `unsupported_scheme`。
test('⑤ 非 Bearer scheme ⇒ 401 unsupported_scheme', async () => {
  const env = await harness();
  const basic = Buffer.from('eric:pw').toString('base64');
  const res = await req(env.base, { authz: `Basic ${basic}` });
  assert.equal(res.status, 401);
  assert.equal(res.json.error.code, 'unsupported_scheme');
  await env.close();
});

// ⑥ 未知/错哈希/空 Bearer ⇒ 401（不落行、不建会话）。
test('⑥ 未知令牌 / 空 Bearer ⇒ 401 unauthorized', async () => {
  const env = await harness();
  const unknown = await req(env.base, { authz: 'Bearer st_this_token_does_not_exist_00000' });
  assert.equal(unknown.status, 401);
  assert.equal(unknown.json.error.code, 'unauthorized');

  const fresh = apiTokens.generateApiToken();
  const wrongHash = await req(env.base, { authz: `Bearer ${fresh}` });
  assert.equal(wrongHash.status, 401);
  assert.equal(wrongHash.json.error.code, 'unauthorized');

  const empty = await req(env.base, { authz: 'Bearer' });
  assert.equal(empty.status, 401);
  assert.equal(empty.json.error.code, 'unauthorized');
  assert.equal(env.pool.apiTokens.length, 0, '失败的令牌尝试不落任何行');
  await env.close();
});

// ⑦ 吊销（直调 revokeToken）：立即 401、只一行带 revoked_at（不删行）、重复吊销幂等。
// 保留认证缝断言：吊销后同令牌 Bearer 请求仍 401。
test('⑦ 吊销：立即失效、revoked_at 恰一行、重复吊销幂等', async () => {
  const env = await harness();
  const mint = await env.mint('eric', 'ci');
  const { id, token } = mint;
  assert.equal((await req(env.base, { pathname: '/api/agent/ping', authz: `Bearer ${token}` })).status, 404, '吊销前认证通过落 404');

  const first = await env.revokeDirect('eric', id);
  assert.deepEqual(first, { outcome: 'revoked', name: 'ci' });
  assert.notEqual(env.row('ci').revoked_at, null);

  const dead = await req(env.base, { pathname: '/api/agent/ping', authz: `Bearer ${token}` });
  assert.equal(dead.status, 401, '吊销后同令牌应 401（认证缝，/api/agent 也拒）');
  assert.equal(dead.json.error.code, 'unauthorized');

  const second = await env.revokeDirect('eric', id);
  assert.deepEqual(second, { outcome: 'already', name: null }, '重复吊销幂等');
  const revokedRows = env.pool.apiTokens.filter((t) => t.revoked_at !== null);
  assert.equal(revokedRows.length, 1, '吊销是 UPDATE 不是删行');
  assert.equal(env.pool.apiTokens.length, 1);
  await env.close();
});

// ⑧ 令牌端点已启用 ⇒ 非 admin（FDE）过不了 handleUserApiTokens 的角色闸 ⇒ 403 `insufficient_role`。
test('⑧ 非 admin 打令牌端点 ⇒ 403 insufficient_role（#1340：端点已启用）', async () => {
  const env = await harness();
  // 角色闸排在目标解析/限流之前：非 admin 连属主自己都不例外。
  const post = await env.rawMint('eric', 'eric', { name: 'self-serve' });
  assert.equal(post.status, 403, '非 admin POST ⇒ 403');
  assert.equal(post.json.error.code, 'insufficient_role');
  const get = await env.rawList('eric', 'eric');
  assert.equal(get.status, 403, '非 admin GET ⇒ 403');
  assert.equal(get.json.error.code, 'insufficient_role');
  const del = await env.rawRevoke('eric', 'eric', '00000000-0000-4000-8000-000000000000');
  assert.equal(del.status, 403, '非 admin DELETE ⇒ 403');
  assert.equal(del.json.error.code, 'insufficient_role');
  assert.equal(env.pool.apiTokens.length, 0, '非 admin 零签发');
  await env.close();
});

// ⑨ 端点已启用 ⇒ 带非空 scopes 的 POST 进真校验 ⇒ 400 `scopes_unsupported`，且不留行。
// （`scopes: []` 落库为 `[]` 的函数级行为已由①的 `minted.scopes` 断言覆盖。）
test('⑨ scopes 非空 ⇒ 400 scopes_unsupported 且不留行（#1340：端点已启用）', async () => {
  const env = await harness();
  const bad = await env.rawMint('root', 'eric', { name: 'scoped', scopes: ['read'] });
  assert.equal(bad.status, 400, '非空 scopes ⇒ 400');
  assert.equal(bad.json.error.code, 'scopes_unsupported');
  assert.equal(env.pool.apiTokens.length, 0, '不留行');
  await env.close();
});

// ⑩ `last_used_at` 节流（产品窗口 = 5 分钟，`TOUCH_INTERVAL_SQL`）：
// 窗内第二次认证**不**再写，窗外才写。判据 = 假库流水里
// 该 UPDATE 路由次数 + 行值（「总是写」第2格红、「从不写」第1格红）。
test('⑩ last_used_at 窗内只写一次（假库 UPDATE 计数 + 行值）', async () => {
  const env = await harness();
  const mint = await env.mint('eric', 'ci');
  const bearer = `Bearer ${mint.token}`;
  const touched = () => env.pool.statements
    .filter((s) => s.sql.includes('UPDATE api_tokens SET last_used_at')).length;

  assert.equal((await req(env.base, { pathname: '/api/agent/ping', authz: bearer })).status, 404);
  await env.settle();
  assert.equal(touched(), 1, '第 1 次认证写一次 last_used_at');
  const first = env.row('ci').last_used_at;
  assert.notEqual(first, null);

  assert.equal((await req(env.base, { pathname: '/api/agent/ping', authz: bearer })).status, 404);
  await env.settle();
  assert.equal(touched(), 2, '第 2 次认证仍触达节流判定（路由在 seam）');
  assert.equal(env.row('ci').last_used_at, first, '但 5 分钟窗口内不再真写');

  env.row('ci').last_used_at = new Date(Date.now() - 6 * 60 * 1000); // 拨回窗口外
  assert.equal((await req(env.base, { pathname: '/api/agent/ping', authz: bearer })).status, 404);
  await env.settle();
  assert.equal(touched(), 3);
  const third = env.row('ci').last_used_at;
  assert.notEqual(third, first, '窗口外应真写');
  assert.ok(new Date(third) > new Date(first));
  await env.close();
});

// ⑪ 跨用户吊销守卫（直调 revokeToken 按 user_id 过滤）：拿 root 的令牌 id 去 <fde_name> 名下吊销
// ⇒ outcome='missing'（原端点会转 404），且不误伤 root 的令牌。守卫仍在模块里 ⇒ 能力保留。
test('⑪ 跨用户吊销 ⇒ missing 且不误伤他人令牌', async () => {
  const env = await harness();
  const rootMint = await env.mint('root', 'root-token');
  assert.ok(rootMint.id, 'root 名下签出一枚');
  const cross = await env.revokeDirect('eric', rootMint.id);
  assert.equal(cross.outcome, 'missing', '按 user_id 过滤 ⇒ eric 名下查无此令牌');
  assert.equal(env.row('root-token').revoked_at, null, '别人的令牌不该被顺手动到');
  assert.equal(env.row('root-token').user_id, 'u-root');
  await env.close();
});

// ⑫ 签发/吊销走直调 ⇒ 端点不写 auth.token_created/token_revoked；Bearer 认证也不写审计。
// 保留的不变量：无论审计里有什么（此处只剩 harness 登录等写的 auth.login），永不含明文/hash。
test('⑫ 直调签发/吊销不写端点审计，且任何审计绝不含明文/hash', async () => {
  const env = await harness();
  const mint = await env.mint('eric', 'audit-ci');
  const { token } = mint;
  const hash = apiTokens.hashApiToken(token);

  assert.equal((await req(env.base, { pathname: '/api/agent/ping', authz: `Bearer ${token}` })).status, 404);
  await env.settle();
  const revoked = await env.revokeDirect('eric', mint.id);
  assert.equal(revoked.outcome, 'revoked');

  const tokenAudit = env.pool.audit.filter((a) => a.action.startsWith('auth.token_'));
  assert.equal(tokenAudit.length, 0, '停用后没有任何令牌端点审计（签发/吊销/列表都不写）');

  for (const entry of env.pool.audit) {
    const dump = JSON.stringify(entry);
    assert.ok(!dump.includes(token), `审计绝不含明文: ${dump}`);
    assert.ok(!dump.includes(hash), `审计绝不含 hash: ${dump}`);
    assert.ok(!dump.includes('token_hash'));
  }
  await env.close();
});

// ⑬ 重名守卫（直调 mintToken 撞 UNIQUE(user_id,name) ⇒ 返回 null；原端点会转 409）；
// 吊销不删行 ⇒ 同名仍撞。守卫仍在模块里 ⇒ 能力保留。
test('⑬ 重名 ⇒ mintToken 返回 null；吊销后同名仍撞', async () => {
  const env = await harness();
  const first = await env.mint('eric', 'ci');
  assert.ok(first.id);
  const dup = await env.mint('eric', 'ci');
  assert.equal(dup.minted, null, '撞 (user_id,name) ⇒ mintToken 返回 null');
  assert.equal(env.pool.apiTokens.length, 1, '撞名不落第二行');

  const rev = await env.revokeDirect('eric', first.id);
  assert.equal(rev.outcome, 'revoked');
  const afterRevoke = await env.mint('eric', 'ci');
  assert.equal(afterRevoke.minted, null, 'UNIQUE(user_id,name) 含已吊销行');
  assert.equal(env.pool.apiTokens.length, 1, '撞名的签发不落第二行');

  // 对照：不重名可在已吊销同名旁签（UNIQUE 只卡名字不卡账号）。
  const other = await env.mint('eric', 'ci-2');
  assert.ok(other.id);
  await env.close();
});

// ⑭（设计点 12 / #1340）登出守卫：agent_api Bearer 打 /api/auth/logout ⇒ 400 `logout_not_applicable_for_tokens`
//（logout 路由对 token 有自己的守卫，先于 kind 白名单）；令牌仍活着不被吊销；cookie ⇒ 204 照旧。
test('⑭ 登出对 Bearer 400、对 cookie 204', async () => {
  const env = await harness();
  const mint = await env.mint('eric', 'ci');
  const bearer = `Bearer ${mint.token}`;

  const bad = await req(env.base, {
    method: 'POST', pathname: '/api/auth/logout', authz: bearer,
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'logout_not_applicable_for_tokens');
  assert.equal(env.row('ci').revoked_at, null, '登出尝试不该把令牌吊销');
  // 令牌仍可用：打白名单允许的 /api/agent/* ⇒ 认证通过落 404（#1340：/api/me 对 agent_api 已 403）。
  assert.equal((await req(env.base, { pathname: '/api/agent/ping', authz: bearer })).status, 404, '令牌仍可用');

  const ok = await req(env.base, {
    method: 'POST', pathname: '/api/auth/logout', cookie: env.cookies.eric,
  });
  assert.equal(ok.status, 204);
  await env.close();
});

// ⑮（工单动机本体）：开了邮箱验证码的账号**从不登录**也能用 API——
// 口令步一封都不寄（记录型发信器在场），且名下零会话。
test('⑮ 邮箱码账号用令牌：零邮件、零会话', async () => {
  const mailOtpUser = await makeUser({ id: 'u-bob', login: 'bob', mailOtp: true });
  const env = await harness({ logins: ['root', 'eric'], extraUsers: [mailOtpUser] });
  assert.equal(env.provider.sent.length, 0, 'bob 没登录过，口令步一封都没寄');

  const mint = await env.mint('bob', 'agent');
  assert.ok(mint.token, '直调为 bob 签出一枚');
  const res = await req(env.base, { pathname: '/api/agent/ping', authz: `Bearer ${mint.token}` });
  assert.equal(res.status, 404, 'bob 令牌认证通过落 404（无 handler）');
  assert.equal(res.headers.get('x-auth-method'), 'api_token');
  const folded = await apiTokens.findApiTokenUser(env.pool, mint.token);
  assert.equal(folded.user.login, 'bob', 'bob 用令牌，折出的是 bob');
  assert.equal(env.provider.sent.length, 0, '令牌路径全程零发信');
  const bobSessions = env.pool.sessions.filter((s) => s.user_id === 'u-bob');
  assert.deepEqual(bobSessions, [], 'bob 名下无会话');
  await env.close();
});

// —— 启用态三格：TOKEN_ROUTES_ENABLED=true ⇒ 三端点对 admin 正常服务（#1340）。
// cookie 必须是 admin（非 admin 会先被 insufficient_role 拦下，见⑧）。
test('⑯ POST 签发端点已启用 ⇒ 201 且明文一次、落一行', async () => {
  const env = await harness();
  const post = await env.rawMint('root', 'eric', { name: 'ci' });
  assert.equal(post.status, 201, post.text);
  assert.equal(typeof post.json.token, 'string', '明文只经一次响应');
  assert.equal(env.pool.apiTokens.length, 1, '签发落一行');
  await env.close();
});

test('⑰ GET 列表端点已启用 ⇒ 200 { tokens }', async () => {
  const env = await harness();
  const get = await env.rawList('root', 'eric');
  assert.equal(get.status, 200, get.text);
  assert.ok(Array.isArray(get.json.tokens));
  await env.close();
});

test('⑱ DELETE 吊销端点已启用 ⇒ 200 且真落 revoked_at', async () => {
  const env = await harness();
  const m = await env.mint('eric', 'ci');
  assert.ok(m.id);
  const del = await env.rawRevoke('root', 'eric', m.id);
  assert.equal(del.status, 200, del.text);
  assert.equal(del.json.status, 'revoked');
  assert.notEqual(env.row('ci').revoked_at, null, '真 id 真落 revoked_at（端点没被短路）');
  const ghost = await env.rawRevoke('root', 'eric', '00000000-0000-4000-8000-000000000000');
  assert.equal(ghost.status, 404, '不存在的 id ⇒ missing 转 404');
  await env.close();
});

// #1339 评审阻断项 1：切片 0a 双写后，容器令牌（kind='container'）的 hash 也在 api_tokens 里。
// 通用 Bearer 认证（findActiveByToken/findApiTokenUser，即 resolveSession 的 token 分支）只能认
// agent_api；否则容器令牌会被折成一个普通用户会话、能打遍 requireSession 路由。
test('#1339 阻断项1：容器令牌(kind=container)不被通用 Bearer 认证当普通会话接受，agent_api 仍命中', async () => {
  const users = [await makeUser({ id: 'u-eric', login: 'eric', role: 'fde' })];
  const pool = new FakePool({ users });

  // agent_api 令牌：应正常折成用户会话（认证缝不回归）。
  const agentPlain = apiTokens.generateApiToken();
  await apiTokens.mintToken(pool, { userId: 'u-eric', name: 'ci', tokenHash: apiTokens.hashApiToken(agentPlain) });
  const agentUser = await apiTokens.findApiTokenUser(pool, agentPlain);
  assert.ok(agentUser, 'agent_api 令牌应命中');
  assert.equal(agentUser.user.login, 'eric');
  assert.equal(agentUser.token.kind, 'agent_api');

  // 容器令牌：同一个 findActiveByToken/findApiTokenUser 必须返回 null（0a 期间通用 Bearer 只认 agent_api）。
  const ctrPlain = apiTokens.generateApiToken();
  const ctrHash = apiTokens.hashApiToken(ctrPlain);
  await apiTokens.mintToken(pool, {
    userId: 'u-eric', name: null, tokenHash: ctrHash, kind: 'container', containerId: 'c-1',
  });
  assert.equal(await apiTokens.findActiveByToken(pool, ctrPlain), null, 'findActiveByToken 不得命中容器令牌');
  assert.equal(await apiTokens.findApiTokenUser(pool, ctrPlain), null, 'findApiTokenUser 不得把容器令牌折成会话');

  // 反证 fake 有判别力：直连假库确认容器令牌行确存在且未吊销——
  // ⇒ 上面两个 null 只能来自 SQL 的 `kind = 'agent_api'` 谓词（fake 仅在 SQL 含该谓词时才筛 kind）。
  // 生产一旦漏了该谓词，findActiveByToken 会放行容器令牌 ⇒ 本用例变红。
  const stored = pool.apiTokens.find((x) => x.kind === 'container' && x.token_hash === ctrHash);
  assert.ok(stored && stored.revoked_at === null, '容器令牌行确在库且活跃 ⇒ null 只能来自 SQL 谓词');
});

// ===========================================================================
// #1340 切片 0b：kind 路由白名单 + 容器令牌在 requireSession 路由 403 + /api/agent 守卫
//   + 管理台 list 的 kind 过滤/容器展示/非法 kind + mint 给 admin 属主拒签。
// ===========================================================================
const listTokens = (env, target, kind) => {
  const url = `${env.base}/api/admin/users/${target}/tokens${kind ? `?kind=${kind}` : ''}`;
  return (async () => {
    const res = await fetch(url, { headers: { cookie: env.cookies.root } });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: res.status, json, headers: res.headers };
  })();
};

test('#1340 白名单：容器令牌打 requireSession 路由 /api/me ⇒ 403 forbidden', async () => {
  const env = await harness();
  const plain = apiTokens.generateApiToken();
  await apiTokens.mintToken(env.pool, {
    userId: 'u-eric', name: null, tokenHash: apiTokens.hashApiToken(plain), kind: 'container', containerId: 'c-1',
  });
  const res = await req(env.base, { authz: `Bearer ${plain}` });
  assert.equal(res.status, 403, '容器令牌在 requireSession 路由 ⇒ 403');
  assert.equal(res.json.error.code, 'forbidden');
  await env.close();
});

test('#1340 白名单：agent_api 打 /api/agent/* ⇒ 认证通过落 404（X-Auth-Method、无 Set-Cookie）', async () => {
  const env = await harness();
  const plain = apiTokens.generateApiToken();
  await apiTokens.mintToken(env.pool, { userId: 'u-eric', name: 'ci', tokenHash: apiTokens.hashApiToken(plain) });
  const res = await req(env.base, { pathname: '/api/agent/foo', authz: `Bearer ${plain}` });
  assert.equal(res.status, 404, '合法 agent_api 过认证后因无 handler 落 404（在守卫之后）');
  assert.equal(res.headers.get('x-auth-method'), 'api_token');
  assert.equal(res.setCookie, null, '令牌请求不发 Set-Cookie');
  await env.close();
});

test('#1340 白名单：未知令牌⇒401、cookie-only 打 /api/agent⇒401（不落 404）、cookie+Bearer⇒400', async () => {
  const env = await harness();
  assert.equal((await req(env.base, { pathname: '/api/agent/foo', authz: 'Bearer nope-not-a-token' })).status, 401, '未知令牌 ⇒ 401');
  const cookieOnly = await req(env.base, { pathname: '/api/agent/foo', cookie: env.cookies.eric });
  assert.equal(cookieOnly.status, 401, 'cookie-only 打 /api/agent ⇒ 401（不能退化成 404）');
  const mint = await env.mint('eric', 'ci');
  const both = await req(env.base, { pathname: '/api/agent/foo', cookie: env.cookies.eric, authz: `Bearer ${mint.token}` });
  assert.equal(both.status, 400);
  assert.equal(both.json.error.code, 'ambiguous_credential');
  await env.close();
});

test('#1340 管理台：GET 列表 kind 过滤 + 容器令牌展示 container，非法 kind ⇒ 400 field=kind', async () => {
  const env = await harness();
  env.pool.containers = [{ id: 'c-1', fde_name: 'fde-a', container_name: 'runner-box' }];
  // 一枚 agent_api + 一枚 container（同名不互撞：部分唯一索引只卡 agent_api）。
  await apiTokens.mintToken(env.pool, { userId: 'u-eric', name: 'ci', tokenHash: apiTokens.hashApiToken(apiTokens.generateApiToken()) });
  await apiTokens.mintToken(env.pool, { userId: 'u-eric', name: null, tokenHash: apiTokens.hashApiToken(apiTokens.generateApiToken()), kind: 'container', containerId: 'c-1' });

  const all = await listTokens(env, 'eric');
  assert.equal(all.status, 200);
  assert.equal(all.json.tokens.length, 2, '不传 kind ⇒ 全列（含容器令牌）');
  const ctrItem = all.json.tokens.find((t) => t.kind === 'container');
  assert.ok(ctrItem, '列表含容器令牌');
  assert.deepEqual(ctrItem.container, { id: 'c-1', fde_name: 'fde-a', container_name: 'runner-box' }, '容器令牌带 container 坐标');
  assert.equal(ctrItem.name, null, '容器令牌 name 为 null');
  assert.ok(!('token_hash' in ctrItem) && !('token' in ctrItem), '列表不返 hash/明文');
  const agentItem = all.json.tokens.find((t) => t.kind === 'agent_api');
  assert.equal(agentItem.container, null, 'agent_api 令牌 container 为 null');
  assert.equal(agentItem.name, 'ci');

  const onlyAgent = await listTokens(env, 'eric', 'agent_api');
  assert.equal(onlyAgent.status, 200);
  assert.deepEqual(onlyAgent.json.tokens.map((t) => t.kind), ['agent_api'], '?kind=agent_api 只回 agent_api');
  const onlyCtr = await listTokens(env, 'eric', 'container');
  assert.deepEqual(onlyCtr.json.tokens.map((t) => t.kind), ['container'], '?kind=container 只回 container');

  const bad = await listTokens(env, 'eric', 'bogus');
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'validation_failed');
  assert.equal(bad.json.error.details.field, 'kind');
  await env.close();
});

test('#1340 管理台：mint 给 admin 属主签 agent_api ⇒ 403；body kind=container ⇒ 400 field=kind', async () => {
  const env = await harness();
  const adminMint = await env.rawMint('root', 'root', { name: 'root-agent' });
  assert.equal(adminMint.status, 403, 'admin 属主 ⇒ 拒签 agent_api');
  assert.equal(adminMint.json.error.code, 'forbidden');
  assert.equal(env.pool.apiTokens.length, 0, '被拒不落行');
  const badKind = await env.rawMint('root', 'eric', { name: 'x', kind: 'container' });
  assert.equal(badKind.status, 400);
  assert.equal(badKind.json.error.code, 'validation_failed');
  assert.equal(badKind.json.error.details.field, 'kind');
  await env.close();
});

// ===========================================================================
// #1340 切片 0b 第三方评审修复回归（1 阻断 + 6 should-fix 的 HTTP 面）
// ===========================================================================

// 阻断：受限会话门的 cookie 凭证判定必须早于它 ⇒ cookie-only 打 /api/agent/* 是 401、不是 403。
test('#1340 阻断：受限会话 cookie-only 打 /api/agent/* ⇒ 401（不是 403 password_change_required）；cookie+Bearer ⇒ 400', async () => {
  const mcp = await makeUser({ id: 'u-mcp', login: 'mcp', role: 'fde' });
  mcp.must_change_password = true;
  const env = await harness({ logins: ['root', 'eric'], extraUsers: [mcp] });
  const mcpCookie = await loginCookie(env.base, 'mcp');
  // 反证（受限语义仍在）：非放行清单路径上，受限 cookie 仍被门拦成 403 password_change_required。
  // （注：`GET /api/me` 本身在放行清单里，不能拿来当反证。）
  const gated = await req(env.base, { pathname: '/api/nonexistent-restricted-check', cookie: mcpCookie });
  assert.equal(gated.status, 403, '受限 cookie 打非放行路径 ⇒ 403');
  assert.equal(gated.json.error.code, 'password_change_required');
  // 正题：cookie-only 打 /api/agent/* ⇒ 401 unauthorized（不能退化成 403 password_change_required）。
  const cookieOnly = await req(env.base, { pathname: '/api/agent/anything', cookie: mcpCookie });
  assert.equal(cookieOnly.status, 401, '受限 cookie-only 打 /api/agent ⇒ 401，不是 403');
  assert.equal(cookieOnly.json.error.code, 'unauthorized');
  // cookie+Bearer 打 /api/agent/* ⇒ 400 ambiguous_credential。
  const mint = await env.mint('eric', 'ci');
  const both = await req(env.base, { pathname: '/api/agent/anything', cookie: mcpCookie, authz: `Bearer ${mint.token}` });
  assert.equal(both.status, 400);
  assert.equal(both.json.error.code, 'ambiguous_credential');
  await env.close();
});

// should-fix 2：agent_api 属主是 admin（事后提权/存量令牌）⇒ 认证缝 403 forbidden，且不写 last_used_at。
test('#1340 should-fix：admin 属主的 agent_api 令牌打 /api/agent/* ⇒ 403 forbidden 且不写 last_used_at', async () => {
  const env = await harness();
  // 直调为 admin（root）签一枚 agent_api（签发层已拒，这里模拟属主后来变 admin / 存量 admin 令牌）。
  const mint = await env.mint('root', 'ci');
  assert.ok(mint.token, '直调为 admin 属主签出一枚');
  const res = await req(env.base, { pathname: '/api/agent/anything', authz: `Bearer ${mint.token}` });
  assert.equal(res.status, 403, 'admin 属主 agent_api 打 /api/agent ⇒ 403');
  assert.equal(res.json.error.code, 'forbidden');
  await env.settle();
  assert.equal(env.row('ci').last_used_at, null, 'admin 属主被拒不算一次使用，不写 last_used_at');
  await env.close();
});

// should-fix 3：logout cookie+Bearer ⇒ 400 ambiguous_credential（优先于 logout_not_applicable）；Bearer-only 保留原 400。
test('#1340 should-fix：/api/auth/logout cookie+Bearer ⇒ 400 ambiguous_credential、Bearer-only ⇒ 400 logout_not_applicable', async () => {
  const env = await harness();
  const mint = await env.mint('eric', 'ci');
  const both = await req(env.base, { method: 'POST', pathname: '/api/auth/logout', cookie: env.cookies.eric, authz: `Bearer ${mint.token}` });
  assert.equal(both.status, 400);
  assert.equal(both.json.error.code, 'ambiguous_credential', 'cookie+Bearer 同现优先报凭证歧义');
  const bearerOnly = await req(env.base, { method: 'POST', pathname: '/api/auth/logout', authz: `Bearer ${mint.token}` });
  assert.equal(bearerOnly.status, 400);
  assert.equal(bearerOnly.json.error.code, 'logout_not_applicable_for_tokens', 'Bearer-only 保留原语义');
  await env.close();
});

// should-fix 4：`?kind=` 空串⇒非法（400 validation_failed field=kind）；缺省⇒全列 200。
test('#1340 should-fix：?kind= 空串 ⇒ 400 validation_failed field=kind（缺省才是全列）', async () => {
  const env = await harness();
  const empty = await fetch(`${env.base}/api/admin/users/eric/tokens?kind=`, { headers: { cookie: env.cookies.root } });
  assert.equal(empty.status, 400, '空串 kind ⇒ 400');
  const json = await empty.json();
  assert.equal(json.error.code, 'validation_failed');
  assert.equal(json.error.details.field, 'kind');
  const none = await fetch(`${env.base}/api/admin/users/eric/tokens`, { headers: { cookie: env.cookies.root } });
  assert.equal(none.status, 200, '缺省 kind ⇒ 200 全列');
  await env.close();
});

// should-fix 5（假库侧）：JOIN 分支按 SQL 文本裁决 revoked——去掉谓词后已吊销行仍命中（仿 #1339 阻断项 3）。
test('#1340 fake 判别力：JOIN 分支去掉 t.revoked_at IS NULL 后已吊销行仍命中', async () => {
  const users = [await makeUser({ id: 'u-eric', login: 'eric', role: 'fde' })];
  const pool = new FakePool({ users });
  const plain = apiTokens.generateApiToken();
  const h = apiTokens.hashApiToken(plain);
  const minted = await apiTokens.mintToken(pool, { userId: 'u-eric', name: 'ci', tokenHash: h });
  await apiTokens.revokeToken(pool, { userId: 'u-eric', tokenId: minted.id });
  assert.notEqual(pool.apiTokens.find((x) => x.id === minted.id).revoked_at, null, '已吊销前置成立');
  // 生产口径（含谓词）：已吊销 ⇒ 查不回。
  const withPred = await pool.query(
    `SELECT t.id AS token_id FROM api_tokens t JOIN users u ON u.id=t.user_id JOIN roles r ON r.id=u.role_id
      WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND u.status = 'active'`, [h]);
  assert.equal(withPred.rows.length, 0, '含 t.revoked_at IS NULL ⇒ 已吊销行不命中');
  // 变异（生产漏谓词）：fake 必须放行已吊销行 ⇒ 上层「吊销应 401」用例变红。
  const noPred = await pool.query(
    `SELECT t.id AS token_id FROM api_tokens t JOIN users u ON u.id=t.user_id JOIN roles r ON r.id=u.role_id
      WHERE t.token_hash = $1 AND u.status = 'active'`, [h]);
  assert.equal(noPred.rows.length, 1, '去掉 t.revoked_at IS NULL ⇒ 已吊销行仍命中（fake 按 SQL 裁决）');
});

// should-fix 5（假库侧）：listTokens 分支按 SQL 文本裁决 kind——去掉 kind = $2 后带 kind 参数仍返全列。
test('#1340 fake 判别力：listTokens 去掉 kind = $2 后带 kind 参数仍返全列', async () => {
  const users = [await makeUser({ id: 'u-eric', login: 'eric', role: 'fde' })];
  const pool = new FakePool({ users });
  await apiTokens.mintToken(pool, { userId: 'u-eric', name: 'ci', tokenHash: apiTokens.hashApiToken(apiTokens.generateApiToken()) });
  await apiTokens.mintToken(pool, { userId: 'u-eric', name: null, tokenHash: apiTokens.hashApiToken(apiTokens.generateApiToken()), kind: 'container', containerId: 'c-1' });
  // 生产口径（含谓词）：kind='container' ⇒ 只回容器令牌。
  const withPred = await pool.query(
    `SELECT t.id, t.kind FROM api_tokens t WHERE t.user_id = $1 AND t.kind = $2 ORDER BY t.created_at ASC`,
    ['u-eric', 'container']);
  assert.deepEqual(withPred.rows.map((x) => x.kind), ['container'], '含 kind = $2 ⇒ 只回该 kind');
  // 变异（SQL 漏 kind 谓词、params 仍带 kind）：fake 必须返全列 ⇒ 上层过滤用例变红。
  const noPred = await pool.query(
    `SELECT t.id, t.kind FROM api_tokens t WHERE t.user_id = $1 ORDER BY t.created_at ASC`,
    ['u-eric', 'container']);
  assert.equal(noPred.rows.length, 2, '去掉 kind = $2 ⇒ 带 kind 参数也返全列（fake 按 SQL 裁决）');
});
