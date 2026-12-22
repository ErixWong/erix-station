// portal/test/mcp-hub-endpoint.test.js —— `POST /api/internal/mcp/hub/call` 的判据（issue #946 阶段 2a）
//
// 这一支只管「端点 + 授权 + 审计」那一层（进程池本体在 mcp-hub.test.js）：
//   EP-1 未安装 / EP-2 `enabled=false` / EP-3 item 非 published ⇒ **403 且假 server 调用计数 = 0**
//        （计数为 0 是「拒绝 ⇒ 零上游请求」的**实证**，不是读代码读出来的；同时也断言注入的 hub spy 一次没被碰）
//   EP-4 已授权 ⇒ 200，审计 `internal.mcp_hub_call` 形状正确、**不含 args**
//   EP-5 凭据不出现在响应体 / 错误体 / 审计里（哨兵值三处断言）
//   EP-6 崩溃重启：第一次调用后自杀 ⇒ 下一次调用 200（自动重启）
//   EP-7 拒绝的审计是 `capability_policy_denied`，payload 只有 fde/slug/tool/reason
//   EP-8 参数校验与容器 token（slug 非法 ⇒ 400；无 token ⇒ 401）
//   EP-13..EP-16 #946 3c：同一批路径上的**能力调用计数**（成功 / 拒绝 / 失败各自落在
//        `hub.calls.ok` / `hub.denied[reason]` / `hub.byErrorClass[code]` 上，且读数里查不到 slug/fde）
//
// fake pool，不碰真实 DB；假 MCP server 是 `fake-mcp-server.js`（不起真 MCP）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { afterEach } from 'node:test';

import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import { createMcpHub, DENY_REASONS, HUB_ERRORS } from '../src/mcp-hub.js';
import { hashToken } from '../src/auth.js';   // #981②：给管理面写方法造 admin 会话（findSessionUser 按 token_hash 查）
// #946 3c：端点计数的读数面（EP-13..EP-16）。计数器是**进程内全局**的 ⇒ 每格开头先 `reset` 再断言，
// 不依赖前面的用例留下了什么（`node --test` 同文件内逐条跑，但依赖前格状态 = 后面加一格就全红）。
import { capabilityMetricsSnapshot, resetCapabilityMetrics } from '../src/capability-metrics.js';
import { seedClaimable } from './fake-internal-pool.js';

const FAKE_SERVER = fileURLToPath(new URL('./fake-mcp-server.js', import.meta.url));
const CRED_SENTINEL = 'HUBCRED-3d9e2f5a';
const ARGS_SENTINEL = 'ARGS-SENTINEL-77b1';
// #981②：管理面 PUT/DELETE 凭据需 admin 会话；该 token 的 hash 会在 `makePool` 里被认成 admin。
const ADMIN_SESSION_TOKEN = 'hub-admin-cookie-981';

const tmpDirs = [];
function mkTmp(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `mcp-hub-ep-${tag}-`));
  tmpDirs.push(dir);
  return dir;
}
const cleanups = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()();
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true, maxRetries: 3 });
});

const BASE_CONFIG = {
  sessionTtlSeconds: 604800, sessionRenewIntervalSeconds: 3600, pendingTokenTtlSeconds: 120,
  totp: { issuer: 'erix-station-test', digits: 6, period: 30, window: 1 },
  loginRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, maxEntries: 10000 },
  totpRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, perTokenMaxFailures: 100, maxEntries: 10000 },
  kdfConcurrency: 2, kdfQueueLimit: 100, kdfQueueTimeoutMs: 30000,
  maxLoginLength: 128, maxPasswordLength: 256,
};

/**
 * 在 `seedClaimable` 的池上补 hub 需要的三条 SQL（未认出的 SQL 仍然直接抛，缺 handler 不许静默）。
 * `mcpItems` 可按用例改：授权判据的真假就是改这里，而不是改产品代码。
 */
function makePool({ items }) {
  const seeded = seedClaimable();   // 容器 fde_name='alice'，user id='u1'，token='tok_plain'
  const pool = seeded.pool;
  pool.mcpItems = items;
  const base = pool.query.bind(pool);
  pool.query = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT id, slug, kind, state, manifest FROM capability_items WHERE slug = \$1$/.test(s)) {
      const it = pool.mcpItems.find((i) => i.slug === params[0]);
      return { rows: it ? [{ id: it.id, slug: it.slug, kind: it.kind, state: it.state, manifest: it.manifest }] : [] };
    }
    if (/^SELECT name, inject, required FROM capability_params WHERE item_id = \$1 ORDER BY name$/.test(s)) {
      const it = pool.mcpItems.find((i) => i.id === params[0]);
      return { rows: (it?.slots ?? []).map((sl) => ({ name: sl.name, inject: sl.inject, required: sl.required })) };
    }
    if (s.includes('FROM capability_items i') && s.includes('LEFT JOIN fde_capability_installs')) {
      const [slug, fdeId] = params;
      const it = pool.mcpItems.find((i) => i.slug === slug);
      if (!it) return { rows: [] };
      const inst = (it.installs ?? []).find((x) => x.fde_id === fdeId);
      return {
        rows: [{
          id: it.id, slug: it.slug, kind: it.kind, state: it.state,
          no_install_row: inst === undefined,
          installed_and_enabled: inst !== undefined && inst.enabled === true,
        }],
      };
    }
    // #981②：管理面（PUT/DELETE 凭据）需要 admin 会话——补 `findSessionUser` 的那条 login_sessions 查表。
    if (s.includes('FROM login_sessions s') && s.includes('JOIN users u')) {
      if (params[0] === hashToken(ADMIN_SESSION_TOKEN)) {
        return { rows: [{
          id: 'admin-1', login: 'admin', display_name: 'Admin', role: 'admin', role_id: 'role-admin', role_name: 'admin', is_admin: true, fde_name: null,
          auth_source: 'local', status: 'active', must_change_password: false,
          file_upload_enabled: false, locale: 'zh-CN', session_id: 'admin-session-1',
          expires_at: new Date(Date.now() + 600_000), last_seen_at: new Date(),
        }] };
      }
      return { rows: [] };
    }
    return base(sql, params);
  };
  return { pool, token: seeded.token, userId: seeded.userId };
}

function mcpItem({ slug = 'acme-search', slots = [], state = 'published', installs = [{ fde_id: 'u1', enabled: true }], flags = [], manifest = {} } = {}) {
  return {
    id: `item-${slug}`, slug, kind: 'mcp', state, installs, slots,
    manifest: { transport: 'stdio', command: process.execPath, args: [FAKE_SERVER, '--role', 'stdio', ...flags], ...manifest },
  };
}

/** 起一台带 hub 的 server：hub 的凭据目录指向临时目录，退避/宽限都注成短值。 */
async function start({ items, creds = {}, hubFlags = {} } = {}) {
  const { pool, token, userId } = makePool({ items });
  const credsDir = mkTmp('creds');
  for (const [name, value] of Object.entries(creds)) fs.writeFileSync(path.join(credsDir, name), value, { mode: 0o600 });
  const realHub = createMcpHub({ pool, credsDir, callTimeoutMs: 5000, closeGraceMs: 20, ...hubFlags });
  // spy 包一层：拒绝时**必须一次都没碰 hub**（比「假 server 没被 spawn」更靠前的那道证据）。
  const spy = { calls: 0 };
  // #981②：spy 转发 `invalidate` 给真 hub 并记一笔，供断言「PUT/DELETE 凭据后确实触发了失效」。
  const invalidated = [];
  const hub = {
    callTool: async (arg) => { spy.calls += 1; return realHub.callTool(arg); },
    health: (s) => realHub.health(s),
    invalidate: async (slug, opts) => { invalidated.push({ slug, why: opts?.why }); return realHub.invalidate(slug, opts); },
    shutdown: () => realHub.shutdown(),
  };
  const staticDir = mkTmp('static');
  const cookie = cookieSettings('dev-mcp-hub', 604800);
  const server = createServer({
    pool, mcpHub: hub, config: { ...BASE_CONFIG, cookie, mcpCredsDir: credsDir, staticDir },
    log: { warn() {}, info() {}, error() {}, debug() {} },
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  cleanups.push(async () => {
    server.closeAllConnections?.();
    await new Promise((res) => server.close(res));
    await realHub.shutdown();
  });
  const call = async (body, { tokenOverride = token } = {}) => {
    const res = await fetch(`${base}/api/internal/mcp/hub/call`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenOverride}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null), text: null };
  };
  const auditRows = () => pool.auditLog.map((p) => ({ actor_id: p[0], action: p[1], target: p[2], details: safeJson(p[3]) }));
  const hubCalls = () => spy.calls;
  return { pool, base, call, token, userId, credsDir, auditRows, hubCalls, hub, realHub, invalidated, adminCookie: `${cookie.name}=${ADMIN_SESSION_TOKEN}` };
}

function safeJson(text) {
  try {
    return JSON.parse(String(text));
  } catch {
    return String(text);
  }
}

// 必修B：补齐现在是**后台**的（`void`，不 await）⇒ 断言得给它落地时间，但不能给太多。
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, { timeoutMs = 200, every = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await settle(every);
  }
  return pred();
}

function counterPath(dir, name = 'counter') {
  return path.join(dir, `${name}.count`);
}
function readCounter(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim().split('\n').filter((x) => x !== '').length;
  } catch {
    return 0;
  }
}

async function waitForGone(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  return false;
}

// ---------------------------------------------------------------------------
// EP-1..EP-3 三种拒绝 ⇒ 403 + 零上游请求
// ---------------------------------------------------------------------------
for (const [name, build, reason] of [
  ['未安装', () => mcpItem({ installs: [] }), DENY_REASONS.NOT_INSTALLED],
  ['enabled=false', () => mcpItem({ installs: [{ fde_id: 'u1', enabled: false }] }), DENY_REASONS.DISABLED],
  ['item 非 published', () => mcpItem({ state: 'draft' }), DENY_REASONS.NOT_PUBLISHED],
  ['kind 非 mcp', () => ({ ...mcpItem(), kind: 'skill' }), DENY_REASONS.NOT_MCP],
]) {
  test(`EP ${name} ⇒ 403 capability_policy_denied（reason=${reason}）且假 server 调用计数 = 0`, async () => {
    const dir = mkTmp('root');
    const counter = counterPath(dir);
    const it = build();
    it.manifest.args = [FAKE_SERVER, '--role', 'stdio', '--counter', counter];   // 把计数文件接进 manifest
    const s = await start({ items: [it] });
    s.pool.mcpItems = [it];

    const res = await s.call({ slug: 'acme-search', tool: 'echo', args: { secret: ARGS_SENTINEL } });
    assert.equal(res.status, 403);
    assert.deepEqual(res.body, { ok: false, error: { code: 'capability_policy_denied', reason } });
    assert.equal(readCounter(counter), 0, '假 server 一次也没被打到（零上游请求）');
    assert.equal(s.hubCalls(), 0, '拒绝路径一次也没碰 hub（连 callTool 都没进）');
    assert.ok(!JSON.stringify(res.body).includes(ARGS_SENTINEL), '错误体不带 args');

    const denied = s.auditRows().filter((r) => r.action === 'capability_policy_denied');
    assert.equal(denied.length, 1, `应恰有一条 capability_policy_denied，实有 ${String(denied.length)}`);
    assert.deepEqual(Object.keys(denied[0].details).sort(), ['fde', 'reason', 'slug', 'tool']);
    assert.deepEqual(denied[0].details, { fde: 'alice', slug: 'acme-search', tool: 'echo', reason });
    assert.equal(denied[0].target, 'fde:alice');
    assert.equal(s.auditRows().filter((r) => r.action === 'internal.mcp_hub_call').length, 0, '被拒的调用不该记成功账');
  });
}

// ---------------------------------------------------------------------------
// EP-4 已授权 ⇒ 200 + 审计形状
// ---------------------------------------------------------------------------
test('EP-4 已授权 ⇒ 200 {ok:true,result}，审计记 fde/slug/tool/outcome/durationMs 且不含 args', async () => {
  const dir = mkTmp('root');
  const counter = counterPath(dir);
  const it = mcpItem({ flags: ['--counter', counter] });
  const s = await start({ items: [it] });

  const res = await s.call({ slug: 'acme-search', tool: 'echo', args: { q: 'hi', blob: ARGS_SENTINEL } });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.match(JSON.stringify(res.body.result), /tool=echo/);
  assert.equal(readCounter(counter), 1);
  assert.equal(s.hubCalls(), 1);

  const rows = s.auditRows();
  const ok = rows.filter((r) => r.action === 'internal.mcp_hub_call');
  assert.equal(ok.length, 1);
  assert.deepEqual(Object.keys(ok[0].details).sort(), ['durationMs', 'fde', 'outcome', 'slug', 'tool']);
  assert.equal(ok[0].details.fde, 'alice');
  assert.equal(ok[0].details.slug, 'acme-search');
  assert.equal(ok[0].details.tool, 'echo');
  assert.equal(ok[0].details.outcome, 'ok');
  assert.equal(typeof ok[0].details.durationMs, 'number');
  assert.equal(ok[0].target, 'fde:alice');
  assert.equal(rows.filter((r) => r.action === 'capability_policy_denied').length, 0);
  assert.ok(!JSON.stringify(rows).includes(ARGS_SENTINEL), `审计里不得出现 args 内容：${JSON.stringify(rows)}`);
});

// ---------------------------------------------------------------------------
// EP-5 凭据不外流（响应体 / 错误体 / 审计）
// ---------------------------------------------------------------------------
test('EP-5 凭据哨兵不出现在响应体、错误体与审计里', async () => {
  const dir = mkTmp('root');
  const counter = counterPath(dir);
  const outbox = path.join(dir, 'outbox');
  const it = mcpItem({
    slots: [{ name: 'API_TOKEN', inject: 'env', required: true }],
    flags: ['--counter', counter, '--outbox', outbox, '--cred-slot', 'API_TOKEN', '--leak-stderr'],
  });
  const s = await start({ items: [it], creds: { 'acme-search.API_TOKEN': CRED_SENTINEL } });

  // ① 成功路径：值确实注进了子进程（outbox 是测试自己收的），但响应体里没有
  const ok = await s.call({ slug: 'acme-search', tool: 'echo', args: {} });
  assert.equal(ok.status, 200);
  assert.equal(fs.readFileSync(outbox, 'utf8'), `API_TOKEN=${CRED_SENTINEL}`);
  assert.ok(!JSON.stringify(ok.body).includes(CRED_SENTINEL), `响应体含凭据：${JSON.stringify(ok.body)}`);

  // ② 失败路径：假 server 死在途且把值打进 stderr ⇒ 响应只给 code，不给 message
  const bad = await s.call({ slug: 'acme-search', tool: 'die', args: {} });
  assert.equal(bad.status, 502);
  assert.deepEqual(bad.body, { ok: false, error: { code: HUB_ERRORS.UNREACHABLE } });
  assert.ok(!JSON.stringify(bad.body).includes(CRED_SENTINEL), `错误体含凭据：${JSON.stringify(bad.body)}`);

  // ③ 审计里也没有（两条审计都只记形状）
  assert.ok(!JSON.stringify(s.auditRows()).includes(CRED_SENTINEL), `审计含凭据：${JSON.stringify(s.auditRows())}`);
});

// ---------------------------------------------------------------------------
// EP-6 崩溃重启
// ---------------------------------------------------------------------------
test('EP-6 假 server 第一次调用后自杀 ⇒ 下一次调用自动重启并成功', async () => {
  const dir = mkTmp('root');
  const counter = counterPath(dir);
  const it = mcpItem({ flags: ['--counter', counter, '--suicide-after', '1'] });
  const s = await start({ items: [it] });

  const first = await s.call({ slug: 'acme-search', tool: 'echo', args: {} });
  assert.equal(first.status, 200);
  const pid = s.realHub.health('acme-search').pid;
  assert.ok(await waitForGone(pid), '假 server 应当已自杀');

  const second = await s.call({ slug: 'acme-search', tool: 'echo', args: {} });
  assert.equal(second.status, 200, `重启后应成功，实际 ${String(second.status)} ${JSON.stringify(second.body)}`);
  assert.match(JSON.stringify(second.body.result), /calls=1/, '新进程 ⇒ 假 server 计数归零');
  assert.notEqual(s.realHub.health('acme-search').pid, pid, '必须是新进程');
  assert.equal(readCounter(counter), 2);
});

// ---------------------------------------------------------------------------
// EP-7 失败审计的形状（outcome=error + code，仍不含 args/正文）
// ---------------------------------------------------------------------------
test('EP-7 上游失败的审计记 outcome=error 与 code，不带 args 与结果正文', async () => {
  const dir = mkTmp('root');
  const it = mcpItem({ flags: ['--counter', counterPath(dir), '--hang'] });
  const s = await start({ items: [it], hubFlags: { callTimeoutMs: 300 } });

  const res = await s.call({ slug: 'acme-search', tool: 'echo', args: { blob: ARGS_SENTINEL } });
  assert.equal(res.status, 504);
  assert.deepEqual(res.body, { ok: false, error: { code: HUB_ERRORS.TIMEOUT } });
  const rows = s.auditRows().filter((r) => r.action === 'internal.mcp_hub_call');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].details.outcome, 'error');
  assert.equal(rows[0].details.code, HUB_ERRORS.TIMEOUT);
  assert.equal(typeof rows[0].details.durationMs, 'number');
  assert.ok(!JSON.stringify(rows).includes(ARGS_SENTINEL), '审计不带 args');
});

// ---------------------------------------------------------------------------
// EP-8 参数与认证
// ---------------------------------------------------------------------------
test('EP-8 slug 非法 ⇒ 400 且不碰 hub；缺 tool ⇒ 400；无 token ⇒ 401', async () => {
  const s = await start({ items: [mcpItem()] });
  const bad1 = await s.call({ slug: 'Bad Slug!', tool: 'echo' });
  assert.equal(bad1.status, 400);
  assert.equal(bad1.body.error.code, 'validation_failed');   // HttpError 信封（不是 hub 的 {ok:false,error:{code}}）
  const bad2 = await s.call({ slug: 'acme-search' });
  assert.equal(bad2.status, 400);
  assert.equal(s.hubCalls(), 0);
  const noAuth = await s.call({ slug: 'acme-search', tool: 'echo' }, { tokenOverride: '' });
  assert.equal(noAuth.status, 401);
});

// ---------------------------------------------------------------------------
// EP-9（#946 2b 必修①）平台常驻条目缓存为空 ⇒ 一次成功调用后 tools_cache 被回填
// 用**假 hub + 假 pool**：断言 listTools 被调用一次、recordToolsCache 的 UPDATE 被调用且形状正确。
// ---------------------------------------------------------------------------
test('EP-9 缓存为空的 hub 条目 ⇒ 一次成功调用后 tools_cache 被惰性回填（假 hub + 假 pool）', async () => {
  const { pool, token } = makePool({ items: [mcpItem({ manifest: { transport: 'stdio', command: process.execPath, args: [] } })] });
  const base = pool.query.bind(pool);
  let cachedTools = [];                 // 初始 tools_cache 为空
  let gen = '0';                        // manifest.tools_cache_gen 缺省（issue #981 ⑤）
  const recorded = [];
  const order = [];                        // 记录读代号（SELECT）与 listTools 的先后（必修③.2）
  let updateSql = ''; let updateParams = null;   // 捕获回填写出的 SQL 与参数，供 CAS 断言
  pool.query = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (s.startsWith("SELECT manifest->'tools_cache' AS tools_cache") && s.includes("FROM capability_items WHERE slug = $1 AND kind = 'mcp'")) {
      order.push('select');
      return { rows: [{ tools_cache: cachedTools, tools_cache_gen: gen }] };
    }
    if (s.startsWith("UPDATE capability_items SET manifest = jsonb_set") && s.includes("'{tools_cache}'")) {
      // 必修③（fake 不替实现兜底）：SET 里必须自己更新代号，缺了就直接抛。
      if (!s.includes("'{tools_cache_gen}'") || !s.includes('to_jsonb')) {
        throw new Error('fake: 实现没有更新 tools_cache_gen');
      }
      const isCas = s.includes('END = $2');
      if (isCas && String(params[1]) !== gen) return { rows: [] };   // 代号已变 ⇒ CAS 落空
      const toolsIdx = isCas ? 2 : 1;
      updateSql = s; updateParams = params;
      const clean = JSON.parse(params[toolsIdx]);
      recorded.push({ slug: params[0], tools: clean });
      cachedTools = clean;
      gen = String(Number(gen) + 1);   // 本 harness 的 gen 恒为干净数字
      return { rows: [{ id: 'item-acme-search', slug: params[0] }] };
    }
    return base(sql, params);
  };
  let listCalls = 0;
  const fakeHub = {
    callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    listTools: async ({ slug }) => {
      order.push('listTools');
      listCalls += 1;
      assert.equal(slug, 'acme-search');
      return { tools: [{ name: 'echo', description: '回显', inputSchema: { type: 'object' } }] };
    },
    health: () => ({ state: 'ready' }),
    shutdown: async () => {},
  };
  const staticDir = mkTmp('static');
  const server = createServer({ pool, mcpHub: fakeHub, config: { ...BASE_CONFIG, cookie: cookieSettings('dev-mcp-hub', 604800), staticDir }, log: { warn() {}, info() {}, error() {}, debug() {} } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base2 = `http://127.0.0.1:${server.address().port}`;
  cleanups.push(async () => { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); });

  const res = await fetch(`${base2}/api/internal/mcp/hub/call`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug: 'acme-search', tool: 'echo', args: {} }),
  });
  assert.equal(res.status, 200, `应 200，实为 ${String(res.status)} ${await res.text().catch(() => '')}`);
  // 必修B 后补齐在后台：响应已回，补齐稍后落地（轮询等它，而不是靠 await）。
  assert.ok(await waitFor(() => recorded.length >= 1), 'listTools 应被后台触发并完成 recordToolsCache');
  assert.ok(await waitFor(() => listCalls >= 1), 'listTools 应被调用');
  await settle(30);
  assert.equal(listCalls, 1, 'listTools 应被调用恰好一次');
  assert.equal(recorded.length, 1, 'recordToolsCache 的 UPDATE 应被调用恰好一次');
  assert.equal(recorded[0].slug, 'acme-search');
  assert.deepEqual(recorded[0].tools, [{ name: 'echo', description: '回显', inputSchema: { type: 'object' } }]);
  // issue #981 ⑤：回填写出的 SQL 必须带 CAS 谓词，且绑定参数里含读到的代号（gen '0' 在 $2）。
  assert.ok(updateSql.includes("manifest->>'tools_cache_gen'"), `回填 UPDATE 应带 tools_cache_gen CAS 谓词：${updateSql}`);
  assert.ok(updateSql.includes("END = $2"), `回填 UPDATE 应带脏值安全的 CAS 谓词（... END = $2）：${updateSql}`);
  assert.ok(updateSql.includes("'{tools_cache_gen}'") && updateSql.includes('to_jsonb'), `回填 UPDATE 应在 SET 里自己更新代号：${updateSql}`);
  assert.equal(updateParams[1], '0', `CAS 谓词 $2 应为读到的代号 '0'：${JSON.stringify(updateParams)}`);
  assert.ok(updateParams.includes('0'), `绑定参数里应含读到的代号 '0'：${JSON.stringify(updateParams)}`);
  // 必修③.2：读代号必须发生在 listTools **之前**（慢操作前读、写时拿它当 CAS 谓词）。
  assert.ok(order.includes('select') && order.includes('listTools'), `应同时记录到 select 与 listTools：${order.join(',')}`);
  assert.ok(order.indexOf('select') < order.indexOf('listTools'), `读代号必须早于 listTools（慢操作前读）：${order.join(',')}`);
});

// 必修③.3：慢操作窗口的真实形状——listTools 很慢，这期间别的副本把库里的代号推进了。
test('EP-9b listTools 期间代号被别的副本推进 ⇒ 回填 CAS 落空、库里保持别人那份', async () => {
  const { pool, token } = makePool({ items: [mcpItem({ manifest: { transport: 'stdio', command: process.execPath, args: [] } })] });
  const base = pool.query.bind(pool);
  let cachedTools = [];   // 初始空 ⇒ 触发补齐
  let gen = '0';          // 回填在 listTools 前读到的代号
  const recorded = [];
  pool.query = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (s.startsWith("SELECT manifest->'tools_cache' AS tools_cache") && s.includes("FROM capability_items WHERE slug = $1 AND kind = 'mcp'")) {
      return { rows: [{ tools_cache: cachedTools, tools_cache_gen: gen }] };
    }
    if (s.startsWith('UPDATE capability_items SET manifest = jsonb_set') && s.includes("'{tools_cache}'")) {
      const isCas = s.includes('END = $2');
      if (isCas && String(params[1]) !== gen) return { rows: [] };   // 代号已被推进 ⇒ CAS 落空，不写
      const toolsIdx = isCas ? 2 : 1;
      const clean = JSON.parse(params[toolsIdx]);
      recorded.push({ slug: params[0], tools: clean });
      cachedTools = clean;
      gen = String(Number(gen) + 1);
      return { rows: [{ id: 'item-acme-search', slug: params[0] }] };
    }
    return base(sql, params);
  };
  let listCalls = 0;
  const fakeHub = {
    callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    listTools: async ({ slug }) => {
      listCalls += 1;
      // 慢操作期间，别的副本抢先写完整的一轮：库里 tools_cache 变成「别人的」，代号 '0'→'1'。
      cachedTools = [{ name: 'other', description: '别人那份' }];
      gen = '1';
      return { tools: [{ name: 'echo', description: '回显', inputSchema: { type: 'object' } }] };
    },
    health: () => ({ state: 'ready' }),
    shutdown: async () => {},
  };
  const staticDir = mkTmp('static');
  const server = createServer({ pool, mcpHub: fakeHub, config: { ...BASE_CONFIG, cookie: cookieSettings('dev-mcp-hub', 604800), staticDir }, log: { warn() {}, info() {}, error() {}, debug() {} } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base2 = `http://127.0.0.1:${server.address().port}`;
  cleanups.push(async () => { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); });
  const res = await fetch(`${base2}/api/internal/mcp/hub/call`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ slug: 'acme-search', tool: 'echo', args: {} }),
  });
  assert.equal(res.status, 200);
  assert.ok(await waitFor(() => listCalls >= 1), 'listTools 应被触发');
  await settle(30);
  assert.equal(listCalls, 1);
  assert.equal(recorded.length, 0, `回填应因 CAS 落空而不写库（读到的代号 '0' 已不是库里的 '1'）：${JSON.stringify(recorded)}`);
  assert.deepEqual(cachedTools, [{ name: 'other', description: '别人那份' }], '库里保持别人那份，旧回填写不进去');
  assert.equal(gen, '1', '代号仍是别人推进后的 1，没被这条落空的写覆盖');
});

test('EP-10 缓存非空的 hub 条目 ⇒ 不再调 listTools（惰性补齐只在空缓存时发生）', async () => {
  const { pool, token } = makePool({ items: [mcpItem({ manifest: { transport: 'stdio', command: process.execPath, args: [] } })] });
  const base = pool.query.bind(pool);
  const cachedTools = [{ name: 'echo', description: '', inputSchema: { type: 'object' } }];
  let updates = 0;
  pool.query = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (s.startsWith("SELECT manifest->'tools_cache' AS tools_cache") && s.includes("FROM capability_items WHERE slug = $1 AND kind = 'mcp'")) {
      return { rows: [{ tools_cache: cachedTools, tools_cache_gen: '0' }] };
    }
    if (s.startsWith("UPDATE capability_items SET manifest = jsonb_set") && s.includes("'{tools_cache}'")) { updates += 1; return { rows: [{ id: 'x', slug: params[0] }] }; }
    return base(sql, params);
  };
  let listCalls = 0;
  const fakeHub = { callTool: async () => ({ content: [] }), listTools: async () => { listCalls += 1; return { tools: [] }; }, health: () => ({ state: 'ready' }), shutdown: async () => {} };
  const staticDir = mkTmp('static');
  const server = createServer({ pool, mcpHub: fakeHub, config: { ...BASE_CONFIG, cookie: cookieSettings('dev-mcp-hub', 604800), staticDir }, log: { warn() {}, info() {}, error() {}, debug() {} } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base2 = `http://127.0.0.1:${server.address().port}`;
  cleanups.push(async () => { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); });
  const res = await fetch(`${base2}/api/internal/mcp/hub/call`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ slug: 'acme-search', tool: 'echo', args: {} }) });
  assert.equal(res.status, 200);
  await settle(50);   // 补齐在后台：给它机会，才能证明「缓存非空 ⇒ 真的没调 listTools」
  assert.equal(listCalls, 0, '缓存非空 ⇒ 不该再调 listTools');
  assert.equal(updates, 0, '缓存非空 ⇒ 不该再写 recordToolsCache');
});

// ---------------------------------------------------------------------------
// EP-11 / EP-12（#946 复审必修B）：惰性补齐**不得吃掉本次调用的超时预算**
// ---------------------------------------------------------------------------

/**
 * 必修B 专用的假 hub 装置：`tools_cache` 的两条 SQL 自己接，其余走 `seedClaimable` 的池。
 * 返回 `callWithBudget()`：给响应一个限时窗口，超时返回 `'TIMEOUT'`（而不是把用例挂到死）。
 */
async function startFakeHubHarness({ initialCache = [], fakeHub, log = {} } = {}) {
  const { pool, token } = makePool({ items: [mcpItem({ manifest: { transport: 'stdio', command: process.execPath, args: [] } })] });
  const baseQuery = pool.query.bind(pool);
  let cachedTools = initialCache;
  const recorded = [];
  pool.query = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (s.startsWith("SELECT manifest->'tools_cache' AS tools_cache") && s.includes("FROM capability_items WHERE slug = $1 AND kind = 'mcp'")) {
      return { rows: [{ tools_cache: cachedTools, tools_cache_gen: '0' }] };
    }
    if (s.startsWith('UPDATE capability_items SET manifest = jsonb_set') && s.includes("'{tools_cache}'")) {
      const isCas = s.includes('END = $2');
      if (isCas && String(params[1]) !== '0') return { rows: [] };   // 代号已变 ⇒ CAS 落空
      const clean = JSON.parse(params[isCas ? 2 : 1]);
      recorded.push({ slug: params[0], tools: clean });
      cachedTools = clean;
      return { rows: [{ id: 'item-acme-search', slug: params[0] }] };
    }
    return baseQuery(sql, params);
  };
  const staticDir = mkTmp('static');
  const server = createServer({
    pool, mcpHub: fakeHub,
    config: { ...BASE_CONFIG, cookie: cookieSettings('dev-mcp-hub', 604800), staticDir },
    log: { warn() {}, info() {}, error() {}, debug() {}, ...log },
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base2 = `http://127.0.0.1:${server.address().port}`;
  cleanups.push(async () => { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); });
  const callRaw = async () => {
    const r = await fetch(`${base2}/api/internal/mcp/hub/call`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'acme-search', tool: 'echo', args: {} }),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  /** 在 budgetMs 内拿响应；拿不到返回 'TIMEOUT'（变异回同步 await 时用它把用例判红，而不是挂死）。 */
  const callWithBudget = async (budgetMs = 500) => {
    const t0 = Date.now();
    const out = await Promise.race([callRaw(), settle(budgetMs).then(() => 'TIMEOUT')]);
    return { ...(out === 'TIMEOUT' ? { status: 0, body: null } : out), timedOut: out === 'TIMEOUT', elapsedMs: Date.now() - t0 };
  };
  return { pool, token, recorded, callRaw, callWithBudget };
}

test('EP-11 必修B：listTools 永远 pending ⇒ 响应不等它（callTool 正常回，补齐留在后台）', async () => {
  let listCalls = 0;
  let callToolCalls = 0;
  const warns = [];
  const fakeHub = {
    callTool: async () => { callToolCalls += 1; return { content: [{ type: 'text', text: 'ok' }] }; },
    listTools: () => { listCalls += 1; return new Promise(() => {}); },   // 永不 resolve
    health: () => ({ state: 'ready' }),
    shutdown: async () => {},
  };
  const s = await startFakeHubHarness({ initialCache: [], fakeHub, log: { warn: (m) => warns.push(String(m)) } });

  const res = await s.callWithBudget(500);
  assert.equal(res.timedOut, false, `响应被永挂的 listTools 卡住了（${res.elapsedMs}ms）——补齐必须不 await`);
  assert.equal(res.status, 200, `应 200，实为 ${String(res.status)} ${JSON.stringify(res.body)}`);
  assert.equal(callToolCalls, 1, 'callTool 应当真的跑了一次');
  assert.ok(res.elapsedMs < 200, `响应应在几十毫秒内回来（不等 listTools），实为 ${res.elapsedMs}ms`);

  assert.ok(await waitFor(() => listCalls >= 1), '补齐仍应被后台触发（只是没人等它）');
  assert.equal(s.recorded.length, 0, 'listTools 未 resolve ⇒ 不该有缓存写入，也不该有人等它');
  assert.equal(warns.length, 0, '后台挂着不算失败，不该记 warn');
});

test('EP-12 必修B 反向格：listTools 抛错 ⇒ 调用结果不受影响，只记一条 warn', async () => {
  const boom = new Error('boom-listtools-failed');
  boom.code = 'HUB_LIST_BOOM';
  let listCalls = 0;
  const warns = [];
  const fakeHub = {
    callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    listTools: async () => { listCalls += 1; throw boom; },
    health: () => ({ state: 'ready' }),
    shutdown: async () => {},
  };
  const s = await startFakeHubHarness({ initialCache: [], fakeHub, log: { warn: (m) => warns.push(String(m)) } });

  const res = await s.callWithBudget(500);
  assert.equal(res.timedOut, false, `listTools 报错不该拖住响应（${res.elapsedMs}ms）`);
  assert.equal(res.status, 200, `调用结果不受影响 ⇒ 仍应 200，实为 ${String(res.status)} ${JSON.stringify(res.body)}`);
  assert.deepEqual(res.body, { ok: true, result: { content: [{ type: 'text', text: 'ok' }] } });
  assert.ok(res.elapsedMs < 200, `响应不该等失败的 listTools，实为 ${res.elapsedMs}ms`);

  assert.ok(await waitFor(() => warns.length >= 1), '补齐失败只记 warn');
  assert.match(warns[0], /tools_cache 惰性补齐失败/, `warn 文案不符：${warns[0]}`);
  assert.match(warns[0], /boom-listtools-failed/, `warn 应带上失败原因：${warns[0]}`);
  assert.equal(listCalls, 1);
  assert.equal(s.recorded.length, 0, '补齐失败 ⇒ 不该写缓存');
  assert.equal(s.pool.auditLog.filter((r) => r[1] === 'internal.mcp_hub_call').length, 1, '审计仍只有一条正常调用账');
});

// ---------------------------------------------------------------------------
// EP-13..EP-16 #946 3c：能力调用计数（指标就加在这三条已审计的路径上，不开新面）
// 口径：计数只在**真正走到那一步**时发生；计数器进程内全局 ⇒ 每格开头 `resetCapabilityMetrics()`。
// ---------------------------------------------------------------------------

test('EP-13 一次成功调用 ⇒ hub.calls.ok === 1（error/denied 仍为 0 与空）', async () => {
  resetCapabilityMetrics();
  const it = mcpItem({ flags: ['--counter', counterPath(mkTmp('root'))] });
  const s = await start({ items: [it] });

  const res = await s.call({ slug: 'acme-search', tool: 'echo', args: {} });
  assert.equal(res.status, 200);

  const snap = capabilityMetricsSnapshot();
  assert.equal(snap.hub.calls.ok, 1, '成功一格 ⇒ ok 加一（这是接线存在的证据，不是审计同话重说）');
  assert.equal(snap.hub.calls.error, 0);
  assert.deepEqual(snap.hub.byErrorClass, {}, '成功不该开错误桶');
  assert.deepEqual(snap.hub.denied, {}, '成功不该开拒绝桶');
});

test('EP-14 一次授权拒绝 ⇒ hub.denied[reason] === 1，且 calls 全 0（零上游请求在指标上同样成立）', async () => {
  resetCapabilityMetrics();
  const s = await start({ items: [mcpItem({ installs: [] })] });   // 未安装 ⇒ NOT_INSTALLED

  const res = await s.call({ slug: 'acme-search', tool: 'echo', args: {} });
  assert.equal(res.status, 403);

  const snap = capabilityMetricsSnapshot();
  assert.equal(snap.hub.denied[DENY_REASONS.NOT_INSTALLED], 1, `reason 直接用 2a 的枚举值，实际 ${JSON.stringify(snap.hub.denied)}`);
  assert.deepEqual(snap.hub.calls, { ok: 0, error: 0 }, '被拒的不算调用（既不 ok 也不 error）');
  assert.deepEqual(snap.hub.byErrorClass, {}, '拒绝是 403 授权问题，不是上游错误 ⇒ 不进错误桶');
});

test('EP-15 一次上游失败 ⇒ hub.byErrorClass[mcp_call_timeout] === 1 且 calls.error === 1', async () => {
  resetCapabilityMetrics();
  const it = mcpItem({ flags: ['--counter', counterPath(mkTmp('root')), '--hang'] });
  const s = await start({ items: [it], hubFlags: { callTimeoutMs: 300 } });

  const res = await s.call({ slug: 'acme-search', tool: 'echo', args: {} });
  assert.equal(res.status, 504);
  assert.deepEqual(res.body, { ok: false, error: { code: HUB_ERRORS.TIMEOUT } });

  const snap = capabilityMetricsSnapshot();
  assert.equal(snap.hub.calls.error, 1);
  assert.equal(snap.hub.byErrorClass[HUB_ERRORS.TIMEOUT], 1,
    `errorClass 必须是**真错误码**而不是兜底值（unknown/other），实际 ${JSON.stringify(snap.hub.byErrorClass)}`);
  assert.deepEqual(snap.hub.denied, {});
});

test('EP-16 计数不泄露身份：调用后快照 JSON 里查不到 slug / fde 名', async () => {
  resetCapabilityMetrics();
  const it = mcpItem({ flags: ['--counter', counterPath(mkTmp('root'))] });
  const s = await start({ items: [it] });

  assert.equal((await s.call({ slug: 'acme-search', tool: 'echo', args: {} })).status, 200);
  assert.equal((await s.call({ slug: 'acme-search', tool: 'die', args: {} })).status, 502);

  const text = JSON.stringify(capabilityMetricsSnapshot());
  assert.ok(!text.includes('acme-search'), `读数里出现了 slug：${text}`);
  assert.ok(!text.includes('alice'), `读数里出现了 fde 名：${text}`);
  const snap = capabilityMetricsSnapshot();
  assert.deepEqual(snap.hub.calls, { ok: 1, error: 1 }, '不记维度但一条计数不少');
});

// ---------------------------------------------------------------------------
// #981② PUT 凭据 ⇒ 立即失效常驻进程 ⇒ 下一次调用用**新凭据**起**新进程**。
// 判据落在假 server 的 outbox：旧进程拿的是旧值，若没失效 outbox 会停在 old；
// 失效 ⇒ 新进程重读凭据文件（已变 new）⇒ outbox 变 new，这是「旧进程已被换掉」的实证。
// ---------------------------------------------------------------------------
test('#981② PUT 凭据 ⇒ 立即失效 ⇒ 下一次调用用新凭据起新进程', async () => {
  const dir = mkTmp('t981-2ep');
  const outbox = path.join(dir, 'outbox');
  const counter = counterPath(dir);
  const it = mcpItem({
    slots: [{ name: 'API_TOKEN', inject: 'env', required: true }],
    flags: ['--counter', counter, '--outbox', outbox, '--cred-slot', 'API_TOKEN'],
  });
  const s = await start({ items: [it], creds: { 'acme-search.API_TOKEN': 'old' } });

  // 前置：第一次调用起进程 A，outbox 记旧值。
  const r1 = await s.call({ slug: 'acme-search', tool: 'echo', args: {} });
  assert.equal(r1.status, 200, `前置调用应 200，实际 ${JSON.stringify(r1)}`);
  assert.equal(fs.readFileSync(outbox, 'utf8'), 'API_TOKEN=old', '第一次调用应拿到旧凭据');

  // 管理员轮换凭据为 new（带 admin cookie + Origin；PUT 是写方法，Origin 必须同源）。
  const put = await fetch(`${s.base}/api/admin/mcp/credentials/acme-search/API_TOKEN`, {
    method: 'PUT',
    headers: { cookie: s.adminCookie, 'Content-Type': 'application/json', Origin: s.base },
    body: JSON.stringify({ value: 'new' }),
  });
  assert.equal(put.status, 200, `PUT 凭据应 200，实际 ${put.status}`);

  // 恰好一次失效，且指向该 slug。
  assert.equal(s.invalidated.length, 1, `应恰有一次失效，实际 ${JSON.stringify(s.invalidated)}`);
  assert.equal(s.invalidated[0].slug, 'acme-search', `失效必须打在 acme-search 上，实际 ${JSON.stringify(s.invalidated[0])}`);

  // 下一次调用 ⇒ 新进程重读新凭据 ⇒ outbox 变新值（若未失效则仍停在 old）。
  const r2 = await s.call({ slug: 'acme-search', tool: 'echo', args: {} });
  assert.equal(r2.status, 200, `失效后下一次调用应 200，实际 ${JSON.stringify(r2)}`);
  assert.equal(fs.readFileSync(outbox, 'utf8'), 'API_TOKEN=new', '旧进程已被换掉：新进程必须拿新凭据');
});

// 评审必修③：market 更新路径的失效必须排在写审计之前（审计抛错不能短路失效）。源码级顺序断言。
test('#981②评审 market 更新：失效必须排在写审计之前（审计抛错不得短路失效）', () => {
  const src = fs.readFileSync(new URL('../src/http.js', import.meta.url), 'utf8');
  const iInvalidate = src.indexOf("invalidateMcpSlug(item.slug, '条目配置已更新')");
  const iAudit = src.indexOf("action: 'admin.capability_updated'");
  assert.ok(iInvalidate > 0 && iAudit > 0 && iInvalidate < iAudit,
    `失效必须在写审计之前（iInvalidate=${iInvalidate} iAudit=${iAudit}）`);
});

// ---------------------------------------------------------------------------
// #1031 收尾卫生：错误码 → HTTP 状态的那张表是对象字面量，而 `code` 来自 hub 响应（可以是任意串）。
// 旧写法 `HTTP_STATUS_FOR_HUB_ERROR[code] ?? 502` 在 `code='constructor'` 时命中的是
// `Object.prototype.constructor`（一个函数）⇒ 发给客户端的**状态码会是个函数**。现在走
// `ownValue`（见 `dict.js#ownValue`）：表外的码一律 502。
// ---------------------------------------------------------------------------
test('EP-17 hub 返回的错误码是 `Object.prototype` 上的名字 ⇒ 状态仍落回 502（不是函数）', async () => {
  const { pool, token } = makePool({ items: [mcpItem({ manifest: { transport: 'stdio', command: process.execPath, args: [] } })] });
  const dirty = ['constructor', 'toString', '__proto__', 'hasOwnProperty'];
  let i = 0;
  const fakeHub = {
    callTool: async () => { const e = new Error('脏码'); e.code = dirty[i]; throw e; },
    listTools: async () => ({ tools: [] }),
    health: () => ({ state: 'ready' }),
    shutdown: async () => {},
  };
  const staticDir = mkTmp('static');
  const server = createServer({ pool, mcpHub: fakeHub, config: { ...BASE_CONFIG, cookie: cookieSettings('dev-mcp-hub', 600), staticDir }, log: { warn() {}, info() {}, error() {}, debug() {} } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base2 = `http://127.0.0.1:${server.address().port}`;
  cleanups.push(async () => { server.closeAllConnections?.(); await new Promise((r) => server.close(r)); });

  for (const code of dirty) {
    i = dirty.indexOf(code);
    const res = await fetch(`${base2}/api/internal/mcp/hub/call`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'acme-search', tool: 'echo', args: {} }),
    });
    // 状态码必须是数字 502（旧写法下这里会是一个函数 ⇒ 直接报错或发出脏状态）。
    assert.equal(res.status, 502, `code=${code} 应落回 502，实为 ${String(res.status)}`);
    assert.match(String(res.status), /^\d+$/, `状态码不能是函数源码（code=${code}）`);
    assert.deepEqual(await res.json(), { ok: false, error: { code } }, '响应仍只给错误码');
  }
});
