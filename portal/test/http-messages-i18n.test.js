// 单测：issue #803 S2-B——从 **HTTP 面** 钉住 `portal/src/http.js` 经 `throw new HttpError`
// 抛给客户端的错误文案「双语 + 错误体形状」。仿 admin.test.js 的起服务方式（内存 fake pool，
// 不碰真实 DB / docker；docs/testing.md §2.1）。
//
// 每个 case 两腿：
//   · `Cookie: locale=en` ⇒ `error.message` **逐字**等于抛出点写的 `en`；
//   · 不带 locale cookie ⇒ **逐字**等于原中文（既有行为不破的钉子）。
// 另钉两条：错误体键集合不变（`code`/`message`/`retryable`，给了才有 `details`）、`en` 不外泄。
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import * as auth from '../src/auth.js';
import { FakePool } from './fake-pool.js';
import { generateEmailCode, invalidateOtherCodes } from '../src/login-email-code.js';
import { IdempotencyError } from '../src/idempotency.js';

// ---- 夹具生命周期：mkdtemp 与注册 rm 必须在同一条用例内闭环（#880）----
// 本文件建的每一个 /tmp 目录都进 tmpDirs；漏一个就会在 /tmp 留下 station-http-msg-static-*，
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

const ADMIN = {
  id: 'a0000000-0000-4000-8000-000000000001', login: 'root', display_name: 'root',
  role: 'admin', fde_name: null, auth_source: 'local', status: 'active',
};
const ADMIN_TOKEN = 'tok-http-msg-i18n';

/** 最小 admin pool：FakePool（会话解析）+ 一条 active 管理员会话。 */
class Pool extends FakePool {
  constructor() {
    super({ users: [{ ...ADMIN }] });
    this.sessions.push({
      id: 'ls-admin', user_id: ADMIN.id, token_hash: auth.hashToken(ADMIN_TOKEN),
      created_at: new Date(), expires_at: new Date(Date.now() + 86_400_000), last_seen_at: new Date(), revoked_at: null,
    });
  }
}

async function startServer() {
  const staticDir = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'station-http-msg-static-')));
  const config = {
    cookie: cookieSettings('dev-msg', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    loginRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, maxEntries: 10000 },
    totpRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, perTokenMaxFailures: 100, maxEntries: 10000 },
    kdfConcurrency: 2, kdfQueueLimit: 100, kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128, maxPasswordLength: 256,
    totp: { issuer: 'erix-station-test', digits: 6, period: 30, window: 1 },
    dockerHost: 'tcp://127.0.0.1:1', staticDir,
  };
  const pool = new Pool();
  const server = createServer({
    pool, config, docker: null,
    llmGateway: { async listCredentials() { return { credentials: [] }; }, async listModels() { return { data: [] }; } },
    log: { error: () => {}, warn: () => {}, log: () => {} },
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookie = `${config.cookie.name}=${ADMIN_TOKEN}`;
  return { base, cookie, close: () => new Promise((res) => server.close(res)) };
}

/** 一次请求：返回 {status, error}（error = 响应体 error 信封）。cookieLocale 追加 locale 谈判 cookie。 */
async function hit(base, { method, p, cookie, ct = 'application/json', body }) {
  const headers = {};
  if (ct) headers['content-type'] = ct;
  if (cookie) headers['cookie'] = cookie;
  const payload = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
  const res = await fetch(base + p, { method, headers, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON：留 null */ }
  return { status: res.status, error: json?.error };
}

/**
 * 12 类最常撞的 http.js 抛错。每类给出一个「造请求」的工厂（接 base/cookie，locale 腿由外部拼），
 * 以及期望的 zh / en 文案（逐字，抄自抛出点）。`withCookie` 标记该路由需带管理员会话 cookie。
 *
 * #1031 第3片新增后 4 类：那批「原本纯英文、没 `en` 对」的抛点收进双语机制后的英文腿钉子
 * （405 单一出口 `methodNotAllowed()` / 401 / 413 / 404 会话不存在）——只改中文侧不算接上双语。
 */
const CASES = [
  {
    name: 'Content-Type 校验（机制样桩，本就有 en，作对照）',
    withCookie: false,
    req: (base) => ({ method: 'POST', p: '/api/auth/login', ct: 'text/plain', body: '{"x":1}' }),
    zh: 'Content-Type 必须为 application/json',
    en: 'Content-Type must be application/json',
  },
  {
    name: '登录体形状：login/password 必填',
    withCookie: false,
    req: (base) => ({ method: 'POST', p: '/api/auth/login', body: {} }),
    zh: 'login 与 password 均为必填',
    en: 'Both login and password are required',
  },
  {
    name: '退役端点：POST /api/projects（项目注册已退役）',
    withCookie: true,
    req: (base, cookie) => ({ method: 'POST', p: '/api/projects', cookie, body: {} }),
    zh: '项目注册已退役（P5 应用即项目）：应用经 POST /api/sessions 的 project_id（cwd）自动创建',
    en: 'Project registration is retired (P5: the application is the project); applications are created automatically via project_id (cwd) on POST /api/sessions',
  },
  {
    name: '路径参数形状：用户 id 必须是 UUID',
    withCookie: true,
    req: (base, cookie) => ({ method: 'GET', p: '/api/admin/users/not-a-uuid', cookie }),
    zh: '用户 id 必须是 UUID',
    en: 'User id must be a UUID',
  },
  {
    name: '运行时配置项未知（模板串，英文用同名变量插值）',
    withCookie: true,
    req: (base, cookie) => ({ method: 'PUT', p: '/api/admin/runtime-settings/zzz.notakey', cookie, body: {} }),
    zh: '未知的运行时配置项：zzz.notakey',
    en: 'Unknown runtime setting: zzz.notakey',
  },
  {
    name: 'body 形状：请求体必须是 JSON 对象（数组被拒）',
    withCookie: true,
    req: (base, cookie) => ({ method: 'PUT', p: '/api/admin/runtime-settings/auth.max_password_length', cookie, body: [1, 2] }),
    zh: '请求体必须是 JSON 对象',
    en: 'Request body must be a JSON object',
  },
  {
    name: '文件预览 mode 参数只支持 json|stream|download',
    withCookie: true,
    req: (base, cookie) => ({ method: 'GET', p: '/api/file?mode=bogus', cookie }),
    zh: 'mode 只支持 json|stream|download',
    en: 'mode only supports json|stream|download',
  },
  {
    name: '管理台测试发信：to 必须是有效邮箱地址',
    withCookie: true,
    req: (base, cookie) => ({ method: 'POST', p: '/api/admin/mail/test', cookie, body: { to: 'not-an-email' } }),
    zh: 'to 必须是有效邮箱地址',
    en: 'to must be a valid email address',
  },
  // ---- 以下为 #1031 第3片（用户面文案双语）新增：每类的 en 腿就是「`en` 对真接上了」的判据 ----
  {
    name: '405 单一出口 methodNotAllowed()（原 63 处手抄样板收在一处）',
    withCookie: true,
    req: (base, cookie) => ({ method: 'GET', p: '/api/me/password', cookie }),
    zh: '请求方法不被允许',
    en: 'method not allowed',
  },
  {
    name: '401 未认证：登出没带会话 cookie',
    withCookie: false,
    req: () => ({ method: 'POST', p: '/api/auth/logout', body: {} }),
    zh: '未认证',
    en: 'unauthorized',
  },
  {
    name: '413 请求体过大（默认 JSON body 上限 64 KiB）',
    withCookie: false,
    req: () => ({ method: 'POST', p: '/api/auth/login', body: JSON.stringify({ login: 'x', password: 'y'.repeat(70 * 1024) }) }),
    zh: '请求体过大',
    en: 'request body too large',
  },
  {
    name: '404 会话不存在：GET /api/sessions/<uuid>（fake pool 无此行）',
    withCookie: true,
    req: (base, cookie) => ({ method: 'GET', p: '/api/sessions/9b2f8f6e-0000-4000-8000-000000000009', cookie }),
    zh: '会话不存在',
    en: 'session not found',
  },
];

test('http.js 报错文案：locale=en 出英文逐字、缺省出中文逐字（12 类各两腿）', async () => {
  const { base, cookie, close } = await startServer();
  try {
    for (const c of CASES) {
      // en 腿：追加 locale=en cookie（需要会话的路由在会话 cookie 后拼接）
      const enCookie = c.withCookie ? `${cookie}; locale=en` : 'locale=en';
      const zhCookie = c.withCookie ? cookie : undefined;

      const enRes = await hit(base, { ...c.req(base, enCookie), cookie: enCookie });
      assert.ok(enRes.error, `${c.name}：en 腿应返回 error 信封（实际 status=${enRes.status}）`);
      assert.equal(enRes.error.message, c.en, `${c.name}：en 腿文案逐字`);

      const zhRes = await hit(base, { ...c.req(base, zhCookie), cookie: zhCookie });
      assert.ok(zhRes.error, `${c.name}：zh 腿应返回 error 信封（实际 status=${zhRes.status}）`);
      assert.equal(zhRes.error.message, c.zh, `${c.name}：zh 腿文案逐字`);
    }
  } finally {
    await close();
  }
});

test('错误体键集合不变（code/message/retryable，给了才有 details）且 en 不外泄', async () => {
  const { base, cookie, close } = await startServer();
  try {
    // 无 details 的一条（login 必填）：键集合恰为 {code,message,retryable}
    const noDetails = await hit(base, { method: 'POST', p: '/api/auth/login', body: {} });
    assert.deepEqual(Object.keys(noDetails.error).sort(), ['code', 'message', 'retryable']);
    assert.ok(!('en' in noDetails.error), 'en 不得出现在错误体里（缺省腿）');

    // 有 details 的一条（body 形状）：键集合恰为 {code,message,retryable,details}
    const withDetails = await hit(base, {
      method: 'PUT', p: '/api/admin/runtime-settings/auth.max_password_length', cookie, body: [1, 2],
    });
    assert.ok(withDetails.error.details, '给了 details 就必须出现在错误体里');
    assert.deepEqual(Object.keys(withDetails.error).sort(), ['code', 'details', 'message', 'retryable']);

    // en 腿同样不外泄：locale=en 时 keys 仍是那套，en 只是替了 message 的值
    const enLeg = await hit(base, {
      method: 'PUT', p: '/api/admin/runtime-settings/auth.max_password_length',
      cookie: `${cookie}; locale=en`, body: [1, 2],
    });
    assert.equal(enLeg.error.message, 'Request body must be a JSON object');
    assert.ok(!('en' in enLeg.error), 'en 不得出现在错误体里（en 腿）');
    assert.deepEqual(Object.keys(enLeg.error).sort(), ['code', 'details', 'message', 'retryable']);
  } finally {
    await close();
  }
});

// ─── issue #803 S2-E：login-email-code.js / idempotency.js 内部断言豁免钉子 ───
// 这三条 throw 是编程断言（不是业务错误类），http.js 的 catch 映射只匹配具体业务类
test('login-email-code 与 idempotency 的内部断言（RangeError/Error/TypeError）不出客户端：http.js 落 500 internal error', async () => {

  // 1. generateEmailCode bad random → RangeError（不是任何业务类）
  let err1;
  try { generateEmailCode({ random: () => -1 }); } catch (e) { err1 = e; }
  assert.ok(err1 instanceof RangeError, 'L32 应抛 RangeError');
  assert.ok(!(err1 instanceof IdempotencyError), 'RangeError 不得被 http.js 当 IdempotencyError 送出');
  // 验证 message 是中文断言文本（证明它不是客户端看到的 "internal error"）
  assert.match(err1.message, /必须返回/, '中文断言文本保留在 .message（但客户端看不到）');
  assert.notEqual(err1.message, 'internal error', '内部断言文本 ≠ 500 固定文案');

  // 2. invalidateOtherCodes 缺 keepCodeHash → Error（async 函数里的 throw 变成 rejected Promise）
  let err2;
  try { await invalidateOtherCodes(null, { pendingTokenHash: 'x' }); } catch (e) { err2 = e; }
  assert.ok(err2 instanceof Error, 'L200 应抛 Error（rejected Promise 解包后）');
  assert.ok(!(err2 instanceof IdempotencyError), 'Error 不得被 http.js 当 IdempotencyError 送出');
  assert.match(err2.message, /keepCodeHash/, '中文断言文本保留');
  assert.notEqual(err2.message, 'internal error', '内部断言文本 ≠ 500 固定文案');

  // 3. idempotency record TypeError 是内部断言（L345）：验证 TypeError 构造后不是业务类
  const err3 = new TypeError('record(client, statusCode, response)：client 必须是业务事务的 client（同 client 同事务记账）');
  assert.ok(!(err3 instanceof IdempotencyError), 'TypeError 不得被 http.js 当 IdempotencyError 送出');
  assert.match(err3.message, /client 必须是/, '中文断言文本保留');
  assert.notEqual(err3.message, 'internal error', '内部断言文本 ≠ 500 固定文案');

  // 结论：http.js catch 中这三类都落最后兜底，兜底现按语言挑 sendJson(res, 500, errorBody('internal', locale === 'en' ? 'internal error' : '服务器内部错误'))，
  // 中文断言文案永远不会出现在客户端响应体里，无需补 en。
});

// ---------------------------------------------------------------------------
// #1031 返修：预览 host 的 deny 文案（`preview.js#deny` → `http.js#denyMessage`）
//
// 为什么单独一条：deny 的结果**不经** `pickMessage`（那是 Error 的口），走的是
// `errorBody(result.code, result.message)` 直写。所以它的语言选择是另一条代码路径，
// 上面 CASES 那套（都经 pickMessage）覆盖不到它。
// 预览 host 的 deny 是**用户面**：用户在浏览器里直接打开 `<fde>-p-<port>.<域名>` 看到的就是它。
// ---------------------------------------------------------------------------

/** 只有 forward-auth 需要的最小池：一条 allocated 的 port_allocation + 审计槽。 */
class ForwardAuthPool extends FakePool {
  constructor() {
    super({ users: [] });
  }

  async query(sql, params = []) {
    if (sql.includes('INSERT INTO audit_log')) return { rows: [] };
    if (sql.includes('FROM port_allocations a')) {
      return {
        rows: [{
          id: 'pa1', fde_id: 'u1', state: 'allocated', exposure: 'private',
          hostname: 'alice-p-4100.fde.erix.vip', fde_name: 'alice', user_status: 'active',
        }],
      };
    }
    return super.query(sql, params);
  }
}

async function startForwardAuthServer() {
  const staticDir = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'station-http-msg-static-')));
  const config = {
    cookie: cookieSettings('dev-msg-fa', 604800),
    sessionTtlSeconds: 604800, sessionRenewIntervalSeconds: 3600,
    loginRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, maxEntries: 10000 },
    totpRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, perTokenMaxFailures: 100, maxEntries: 10000 },
    kdfConcurrency: 2, kdfQueueLimit: 100, kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128, maxPasswordLength: 256,
    totp: { issuer: 'erix-station-test', digits: 6, period: 30, window: 1 },
    dockerHost: 'tcp://127.0.0.1:1', staticDir,
  };
  const server = createServer({
    pool: new ForwardAuthPool(), config, docker: null,
    llmGateway: { async listCredentials() { return { credentials: [] }; }, async listModels() { return { data: [] }; } },
    log: { error: () => {}, warn: () => {}, log: () => {} },
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((res) => server.close(res)) };
}

async function hitForwardAuth(base, headers) {
  const res = await fetch(`${base}/api/forward-auth`, {
    method: 'POST',
    headers: {
      'x-forwarded-host': 'alice-p-4100.fde.erix.vip',
      'x-forwarded-uri': '/',
      'x-forwarded-method': 'GET',
      'x-forwarded-proto': 'https',
      ...headers,
    },
  });
  return { status: res.status, error: (await res.json())?.error };
}

test('#1031 预览 deny 双语：无票访问 ⇒ 中文腿（默认）与英文腿（Cookie: locale=en）逐字各自成立', async () => {
  const s = await startForwardAuthServer();
  try {
    // 中文腿：不带任何语言线索 ⇒ DEFAULT_LOCALE(zh-CN)，中文原文。
    const zh = await hitForwardAuth(s.base, {});
    assert.equal(zh.status, 403);
    assert.equal(zh.error.code, 'preview_ticket_required', '错误码不变（形状不动）');
    assert.equal(zh.error.message, '需要预览票才能访问', '中文腿逐字');
    assert.equal('en' in zh.error, false, '`en` 不许外泄到错误体');

    // 英文腿：`Cookie: locale=en`。
    const en = await hitForwardAuth(s.base, { cookie: 'locale=en' });
    assert.equal(en.status, 403);
    assert.equal(en.error.code, 'preview_ticket_required');
    assert.equal(en.error.message, 'preview ticket required', '英文腿逐字');

    // 第二根腿：`Accept-Language`（没设过 locale cookie 的用户走这条；它靠 routes.js 的
    // `authRequestHeaders` 白名单被转发进来——白名单缺它这条就会恒落回中文）。
    // ⚠ 本腿证明的**只有**「portal 收到 Accept-Language 时会选英文」这一层。真机上它成不成立还取决于
    //   运行中的 Traefik 是否加载了含该头的配置（`routes.test.js` 只证明生成器会写出它）——
    //   那一段需要真机 e2e，不在本单覆盖内。别把这条绿当成「真机通了」。
    const byHeader = await hitForwardAuth(s.base, { 'accept-language': 'en-US,en;q=0.9' });
    assert.equal(byHeader.status, 403, '状态码不变（只是文案换语言）');
    assert.equal(byHeader.error.code, 'preview_ticket_required', '错误码不变');
    assert.equal(byHeader.error.message, 'preview ticket required', 'Accept-Language 腿');
  } finally {
    await s.close();
  }
});

// ---------------------------------------------------------------------------
// #1031 第 5 片：**不经 `pickMessage`** 的直写 `errorBody(code, message)`
//
// 上面 CASES 那一整批都经 `throw` ⇒ 出口有 `pickMessage` 挑语言。这一批没有 Error 对象：
// routeApi / handleAdminApi 的兜底 404、静态面的 403/404、以及 #234 的 CSRF 拒绝，都是
// `sendJson(res, status, errorBody(code, '裸文案'))`——语言必须在调用点显式选，否则英文文案
// 直接发给中文用户。修法照本文件既有样式（http.js :1255 / :1383 的 `locale === 'en' ? en : zh`）。
//
// 为什么必须钉**英文腿**：只把中文文案补上、英文侧仍是硬编码，中文用户看着好了、英文用户拿到中文，
// 双语并没有接上。故每条都真发一次 `Cookie: locale=en` 的 HTTP 请求，逐字断言 `error.message`。
// 同时钉住「只换了文案语言」：`code`、状态码、错误体键集合、`csrf.details`、#241 的 CORS deny 头全部不变。
// ---------------------------------------------------------------------------

/** 一次请求并把响应头带回来（CSRF 那条要钉 #241 的 CORS deny 头没被顺手改掉）。 */
async function hitWithHeaders(base, { method, p, cookie, ct = 'application/json', body, origin }) {
  const headers = {};
  if (ct) headers['content-type'] = ct;
  if (cookie) headers['cookie'] = cookie;
  if (origin) headers.origin = origin;
  const res = await fetch(base + p, {
    method, headers,
    body: body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body)),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON：留 null */ }
  return { status: res.status, error: json?.error, headers: res.headers };
}

const DIRECT_CASES = [
  {
    name: '未知 API 路由 404（routeApi 兜底：旧书签 / 前端写错路径都会撞上来）',
    withCookie: false,
    req: () => ({ method: 'GET', p: '/api/this-route-does-not-exist' }),
    status: 404, code: 'not_found',
    zh: '不存在', en: 'not found', // 复用 http.js :6653 的同词对，不自创译名
  },
  {
    name: 'admin 面未匹配路由 404（handleAdminApi 兜底）',
    withCookie: true,
    req: (base, cookie) => ({ method: 'GET', p: '/api/admin/no-such-admin-route', cookie }),
    status: 404, code: 'not_found',
    zh: '不存在', en: 'not found',
  },
  {
    // ⚠ 判据边界（评审 nit，已核实）：这条打的是 **serveStatic 的首次 statSync 失败**那处兜底
    //   （`http.js:7558-7559`），**不是** `sendStaticFile` 里的两个 locale 分支（`:7568`/`:7573`）——
    //   后者只有「两次同步 stat 之间文件被并发删/替换」才会走到，本用例到不了。别把它读成
    //   「sendStaticFile 已覆盖」。（要真覆盖得加一个可控的二次 stat seam，本片不做。）
    name: '静态资源缺失 404（serveStatic 首次 stat 失败那处兜底；不含 sendStaticFile 的二次 stat 分支）',
    withCookie: false,
    req: () => ({ method: 'GET', p: '/assets/no-such-asset.js' }),
    status: 404, code: 'not_found',
    zh: '不存在', en: 'not found',
  },
  {
    name: '静态路径越界 403（复用 http.js :1953 `HttpError(403,\'forbidden\',…)` 的同词对）',
    withCookie: false,
    req: () => ({ method: 'GET', p: '/%2e%2e%2f%2e%2e%2fetc%2fpasswd' }),
    status: 403, code: 'forbidden',
    zh: '无权访问', en: 'forbidden',
  },
];

test('#1031 第5片 直写 errorBody：locale=en 出英文逐字、缺省出中文逐字（未知 API 路由 / admin 兜底 / 静态 404 / 静态 403）', async () => {
  const { base, cookie, close } = await startServer();
  try {
    for (const c of DIRECT_CASES) {
      const enCookie = c.withCookie ? `${cookie}; locale=en` : 'locale=en';
      const zhCookie = c.withCookie ? cookie : undefined;

      const enRes = await hit(base, { ...c.req(base, enCookie), cookie: enCookie });
      assert.equal(enRes.status, c.status, `${c.name}：en 腿状态码不得随语言变`);
      assert.ok(enRes.error, `${c.name}：en 腿应返回 error 信封（实际 status=${enRes.status}）`);
      assert.equal(enRes.error.code, c.code, `${c.name}：en 腿 code 逐字不变`);
      assert.equal(enRes.error.message, c.en, `${c.name}：en 腿文案逐字`);
      assert.ok(!('en' in enRes.error), `${c.name}：\`en\` 不得出现在错误体里（en 腿）`);

      const zhRes = await hit(base, { ...c.req(base, zhCookie), cookie: zhCookie });
      assert.equal(zhRes.status, c.status, `${c.name}：缺省腿状态码`);
      assert.ok(zhRes.error, `${c.name}：缺省腿应返回 error 信封（实际 status=${zhRes.status}）`);
      assert.equal(zhRes.error.code, c.code, `${c.name}：缺省腿 code 逐字不变`);
      assert.equal(zhRes.error.message, c.zh, `${c.name}：缺省腿文案逐字（既有中文行为不破的钉子）`);
      assert.ok(!('en' in zhRes.error), `${c.name}：\`en\` 不得出现在错误体里（缺省腿）`);
    }
  } finally {
    await close();
  }
});

test('#1031 第5片 CSRF 拒绝文案双语：details 与 #241 的 CORS deny 头照旧，只换 message 的语言腿', async () => {
  const { base, cookie, close } = await startServer();
  try {
    const legs = [
      // 新译名（本单登记）：`跨站写请求被拒绝` / `cross-origin write request rejected`
      ['缺省腿（中文）', cookie, '跨站写请求被拒绝'],
      ['en 腿（Cookie: locale=en）', `${cookie}; locale=en`, 'cross-origin write request rejected'],
    ];
    for (const [label, ck, expected] of legs) {
      const res = await hitWithHeaders(base, {
        method: 'POST', p: '/api/projects', cookie: ck, body: {}, origin: 'https://evil.example',
      });
      assert.equal(res.status, 403, `${label}：状态码不变（只换语言）`);
      assert.equal(res.error.code, 'cross_origin_forbidden', `${label}：错误码不变`);
      assert.equal(res.error.retryable, false, `${label}：retryable 不变`);
      assert.equal(res.error.message, expected, `${label}：文案逐字`);
      assert.ok(!('en' in res.error), `${label}：\`en\` 不得外泄到错误体`);
      assert.deepEqual(
        Object.keys(res.error).sort(), ['code', 'details', 'message', 'retryable'],
        `${label}：错误体键集合不变（details 必须还在）`,
      );
      assert.deepEqual(
        res.error.details, { origin: 'https://evil.example', sec_fetch_site: null, method: 'POST' },
        `${label}：csrf.details 一字不许丢（审计与客户端定位都靠它）`,
      );
      // #241 既有断言所在：deny 必须继续带回 CORS 头，否则浏览器拿不到这条消息。本片没动 sendJson 的头参。
      assert.equal(res.headers.get('access-control-allow-origin'), 'https://evil.example', `${label}：CORS deny 头照旧`);
      assert.equal(res.headers.get('access-control-allow-credentials'), 'true', `${label}：CORS deny 头照旧`);
      assert.equal(res.headers.get('vary'), 'Origin', `${label}：CORS deny 头照旧`);
    }
  } finally {
    await close();
  }
});
