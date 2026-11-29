// 单测：issue #964 读取面——审计日志只读端点 `GET /api/admin/audit`。
//
// 隔离约定（docs/testing.md §2.1）：注入内存 FakePool（子类真模拟 audit_log 的 keyset/前缀/actor 谓词），
// 起真 HTTP server 走真 requireAdmin，不碰真库 / docker。
//
// 覆盖（对齐工单第 3 节）：
//   ① `limit` 上限被夹到 200、非法值回落默认 50（不报 400）；
//   ② `action` 前缀过滤：通配符 `%` 作为**参数值**递给驱动，绝不拼进 SQL 文本（防注入）；
//   ③ `next_before` 语义：满页给最后一条 id，不满页给 null；
//   ④ 非管理员 ⇒ 403 且零查询；
//   ⑤ `details` **原样透传**：钉住 hub 调用那条不含 args/结果、凭据那条只有 `{slot,set}`
//      （源码级扫描，防以后有人往 details 里塞值）+ 端点不改形状。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import { hashToken } from '../src/auth.js';
import { FakePool } from './fake-pool.js';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const ADMIN_ID = '00000000-0000-4000-8000-0000000000a1';
const FDE_ID = '00000000-0000-4000-8000-0000000000a2';
const ADMIN_TOKEN = 'audit-admin-session';
const FDE_TOKEN = 'audit-fde-session';

/** 一条审计行（列名按真库：id bigint / ts timestamptz / actor_id uuid + LEFT JOIN 出来的 actor_login）。 */
function row(id, action, extra = {}) {
  return {
    id,
    ts: new Date('2026-01-02T03:04:05.000Z'),
    actor_id: null,
    actor_login: null,
    action,
    target: '',
    details: {},
    ...extra,
  };
}

// ---------------------------------------------------------------------------
// fake pool：真按 SQL 文本派发（不另写一套过滤），把 SQL + params 记下来供断言
// ---------------------------------------------------------------------------
class AuditPool extends FakePool {
  constructor(rows = []) {
    super({
      users: [
        { id: ADMIN_ID, login: 'admin', role: 'admin', status: 'active', auth_source: 'local' },
        { id: FDE_ID, login: 'alice', role: 'fde', fde_name: 'alice', status: 'active', auth_source: 'local' },
      ],
    });
    this.auditRows = rows;
    /** 每次审计 SELECT 的 `{sql, params}`（断言「`%` 是参数不是拼接」用）。 */
    this.auditQueries = [];
  }

  async query(sql, params = []) {
    const s = String(sql);
    if (/FROM audit_log a/.test(s)) {
      this.auditQueries.push({ sql: s, params });
      let rows = [...this.auditRows];

      const mBefore = s.match(/a\.id < \$(\d+)/);
      if (mBefore) { const b = params[Number(mBefore[1]) - 1]; rows = rows.filter((r) => Number(r.id) < b); }

      const mLike = s.match(/a\.action LIKE \$(\d+)/);
      if (mLike) {
        const v = params[Number(mLike[1]) - 1];
        const prefix = String(v).endsWith('%') ? String(v).slice(0, -1) : String(v);
        rows = rows.filter((r) => r.action.startsWith(prefix));
      }

      const mActorId = s.match(/a\.actor_id = \$(\d+)/);
      if (mActorId) { const v = params[Number(mActorId[1]) - 1]; rows = rows.filter((r) => r.actor_id === v); }

      const mLogin = s.match(/u\.login = \$(\d+)/);
      if (mLogin) { const v = params[Number(mLogin[1]) - 1]; rows = rows.filter((r) => r.actor_login === v); }

      // ORDER BY a.id DESC
      rows.sort((a, b) => Number(b.id) - Number(a.id));

      const mLimit = s.match(/LIMIT \$(\d+)/);
      if (mLimit) { const lim = params[Number(mLimit[1]) - 1]; rows = rows.slice(0, lim); }

      return { rows, rowCount: rows.length };
    }
    return super.query(sql, params);
  }
}

function paramOfQuery(pool, idx) {
  return pool.auditQueries.at(-1).params.at(idx);
}
function lastSql(pool) {
  return pool.auditQueries.at(-1).sql;
}

async function startServer(pool) {
  const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'station-964-static-'));
  fs.writeFileSync(path.join(staticDir, 'index.html'), 'INDEX');
  const config = {
    cookie: cookieSettings('audit-api-test', 600),
    sessionTtlSeconds: 600, sessionRenewIntervalSeconds: 3600, pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 20, windowMs: 60_000, blockMs: 60_000, maxEntries: 100 },
    totpRateLimit: { maxFailures: 20, windowMs: 60_000, blockMs: 60_000, perTokenMaxFailures: 20, maxEntries: 100 },
    kdfConcurrency: 1, kdfQueueLimit: 10, kdfQueueTimeoutMs: 1000,
    maxLoginLength: 128, maxPasswordLength: 256, staticDir,
  };
  for (const [id, token] of [[ADMIN_ID, ADMIN_TOKEN], [FDE_ID, FDE_TOKEN]]) {
    pool.sessions.push({
      id: `session-${id}`, user_id: id, token_hash: hashToken(token),
      created_at: new Date(), expires_at: new Date(Date.now() + 600_000),
      last_seen_at: new Date(), revoked_at: null,
    });
  }
  const server = createServer({ pool, config, log: { error() {}, warn() {}, log() {} } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    pool,
    base: `http://127.0.0.1:${server.address().port}`,
    adminCookie: `${config.cookie.name}=${ADMIN_TOKEN}`,
    fdeCookie: `${config.cookie.name}=${FDE_TOKEN}`,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      fs.rmSync(staticDir, { recursive: true, force: true });
    },
  };
}

async function get(srv, qs = '', cookie = srv.adminCookie) {
  const res = await fetch(`${srv.base}/api/admin/audit${qs}`, { headers: cookie ? { cookie } : {} });
  const text = await res.text();
  return { status: res.status, body: text === '' ? null : JSON.parse(text) };
}

// ─────────────────────────────────────────────────────────────────────────────
// ① limit：上限夹到 200、非法回落默认 50
// ─────────────────────────────────────────────────────────────────────────────
test('#964① limit 上限被夹到 200', async () => {
  const srv = await startServer(new AuditPool([row(1, 'admin.x')]));
  try {
    await get(srv, '?limit=500');
    const sql = lastSql(srv.pool);
    assert.match(sql, /LIMIT \$\d+/, 'limit 必须是参数占位，不是拼进 SQL');
    // 最后一个参数就是 LIMIT 的值 ⇒ 被 Math.min 夹到 200
    assert.equal(paramOfQuery(srv.pool, -1), 200, 'limit=500 必须被夹到上限 200');
  } finally { await srv.close(); }
});

test('#964① limit 合法但小于上限时原样保留（不误伤小页）', async () => {
  const srv = await startServer(new AuditPool([row(1, 'admin.x')]));
  try {
    await get(srv, '?limit=20');
    assert.equal(paramOfQuery(srv.pool, -1), 20);
  } finally { await srv.close(); }
});

test('#964① limit 非法值回落默认 50（不报 400）', async () => {
  const srv = await startServer(new AuditPool([row(1, 'admin.x')]));
  try {
    for (const bad of ['abc', '0', '-5', '1.5']) {
      const { status } = await get(srv, `?limit=${encodeURIComponent(bad)}`);
      assert.equal(status, 200, `非法 limit=${bad} 必须 200（回落默认），不是 400`);
      assert.equal(paramOfQuery(srv.pool, -1), 50, `非法 limit=${bad} 必须回落默认 50`);
    }
  } finally { await srv.close(); }
});

// ─────────────────────────────────────────────────────────────────────────────
// ② action 前缀过滤：`%` 是参数值，不拼进 SQL 文本
// ─────────────────────────────────────────────────────────────────────────────
test('#964② action 前缀把 `%` 作为参数而非拼进 SQL（防注入）', async () => {
  const srv = await startServer(new AuditPool([
    row(3, 'admin.user_created', { details: { a: 1 } }),
    row(2, 'internal.mcp_hub_call'),
    row(1, 'admin.user_deleted'),
  ]));
  try {
    const { status, body } = await get(srv, '?action=admin');
    assert.equal(status, 200);
    assert.deepEqual(body.items.map((i) => i.id), ['3', '1'], '前缀 admin 命中两条、按 id 降序');

    const sql = lastSql(srv.pool);
    assert.match(sql, /a\.action LIKE \$\d+/, 'SQL 里只写 LIKE 占位');
    assert.ok(!sql.includes('%'), 'SQL 文本里不得出现通配符 `%`（% 只能在参数里）');
    assert.ok(!sql.includes('admin'), 'SQL 文本里不得拼进用户输入');
    assert.ok(srv.pool.auditQueries.at(-1).params.includes('admin%'), '参数值必须是 `admin%`');
  } finally { await srv.close(); }
});

test('#964② 用户输入的 `%` 被当前缀字面量，不变成 SQL 通配符', async () => {
  const srv = await startServer(new AuditPool([
    row(2, '%weird'),
    row(1, 'xnormal'),
  ]));
  try {
    // 用户传 action="%w" ⇒ 期望前缀 "%w%"，即字面量匹配以 `%w` 开头的动作（% 不被当通配符剥掉）
    const { body } = await get(srv, `?action=${encodeURIComponent('%w')}`);
    assert.deepEqual(body.items.map((i) => i.id), ['2'], '只有字面以 %w 开头的动作命中');
    assert.ok(srv.pool.auditQueries.at(-1).params.includes('%w%'), '参数就是 %w%（% 是字面量不是注入）');
  } finally { await srv.close(); }
});

// ─────────────────────────────────────────────────────────────────────────────
// ③ next_before 语义
// ─────────────────────────────────────────────────────────────────────────────
test('#964③ 满页 ⇒ next_before = 最后一条 id；不满页 ⇒ null', async () => {
  const srv = await startServer(new AuditPool([
    row(5, 'admin.a'), row(4, 'admin.a'), row(3, 'admin.a'),
  ]));
  try {
    // 页大小 2、共 3 条 ⇒ 满页 ⇒ next_before 是第二页游标（末条 id=4）
    const p1 = await get(srv, '?limit=2');
    assert.equal(p1.status, 200);
    assert.deepEqual(p1.body.items.map((i) => i.id), ['5', '4']);
    assert.equal(p1.body.next_before, '4', '满页 next_before = 最后一条 id');

    // 第二页：before=4 ⇒ 只剩 id=3 一条 ⇒ 不满页 ⇒ null
    const p2 = await get(srv, `?limit=2&before=${p1.body.next_before}`);
    assert.deepEqual(p2.body.items.map((i) => i.id), ['3']);
    assert.equal(p2.body.next_before, null, '不满页 next_before 必须为 null');
  } finally { await srv.close(); }
});

test('#964③ 总数 < limit ⇒ 首屏即 next_before=null', async () => {
  const srv = await startServer(new AuditPool([row(9, 'admin.a'), row(8, 'admin.a')]));
  try {
    const { body } = await get(srv, '?limit=50');
    assert.equal(body.items.length, 2);
    assert.equal(body.next_before, null);
  } finally { await srv.close(); }
});

// ─────────────────────────────────────────────────────────────────────────────
// ④ 非管理员被拒
// ─────────────────────────────────────────────────────────────────────────────
test('#964④ 非管理员 ⇒ 403 且零审计查询', async () => {
  const srv = await startServer(new AuditPool([row(1, 'admin.a')]));
  try {
    const { status } = await get(srv, '', srv.fdeCookie);
    assert.equal(status, 403, 'FDE 角色必须 403');
    assert.equal(srv.pool.auditQueries.length, 0, '鉴权失败必须早于查询（零 SQL 触达 audit_log）');

    const anon = await get(srv, '', '');
    assert.equal(anon.status, 401, '无会话 ⇒ 401（走既有鉴权口径）');
  } finally { await srv.close(); }
});

// ─────────────────────────────────────────────────────────────────────────────
// ⑤ actor 过滤（uuid 比 actor_id；否则比 login）+ 响应字段映射
// ─────────────────────────────────────────────────────────────────────────────
test('#964⑤ actor 传 login ⇒ 按 u.login 过滤，响应 actor 给 login', async () => {
  const srv = await startServer(new AuditPool([
    row(2, 'admin.a', { actor_id: FDE_ID, actor_login: 'alice', target: 'x' }),
    row(1, 'admin.a', { actor_id: ADMIN_ID, actor_login: 'admin' }),
  ]));
  try {
    const { body } = await get(srv, '?actor=alice');
    assert.deepEqual(body.items.map((i) => i.id), ['2']);
    assert.equal(body.items[0].actor, 'alice', '响应 actor 优先给可解析的 login');
    assert.match(lastSql(srv.pool), /u\.login = \$\d+/, '非 uuid ⇒ 按 login 过滤');
  } finally { await srv.close(); }
});

test('#964⑤ actor 传 uuid ⇒ 直接比 actor_id', async () => {
  const srv = await startServer(new AuditPool([
    row(1, 'admin.a', { actor_id: FDE_ID, actor_login: 'alice' }),
  ]));
  try {
    const { body } = await get(srv, `?actor=${FDE_ID}`);
    assert.deepEqual(body.items.map((i) => i.id), ['1']);
    assert.match(lastSql(srv.pool), /a\.actor_id = \$\d+/, 'uuid ⇒ 按 actor_id 过滤');
  } finally { await srv.close(); }
});

test('#964⑤ 响应字段映射：ts→at(ISO)、details 原样、actor_id 无 login 时回落 id', async () => {
  const srv = await startServer(new AuditPool([
    row(7, 'admin.a', { actor_id: FDE_ID, actor_login: null, target: 't', details: { slot: 'k', set: true } }),
  ]));
  try {
    const { body } = await get(srv);
    const it = body.items[0];
    assert.equal(it.id, '7');
    assert.equal(it.at, '2026-01-02T03:04:05.000Z', 'ts 必须格式化为 ISO 字符串');
    assert.equal(it.actor, FDE_ID, '无 login 时 actor 回落 actor_id');
    assert.deepEqual(it.details, { slot: 'k', set: true }, 'details 原样透传，不改形状');
  } finally { await srv.close(); }
});

// ─────────────────────────────────────────────────────────────────────────────
// ⑤b 源码级钉住：写侧 details 形状（防以后有人往里塞值）
// ─────────────────────────────────────────────────────────────────────────────
function readSrc(rel) {
  return fs.readFileSync(path.join(SRC_DIR, '..', 'src', rel), 'utf8');
}

/** 取某 action 字面量之后**第一个** `details: { ... }` 的花括号内容。 */
function detailsBodyAfterAction(src, action) {
  const re = new RegExp(`action:\\s*'${action}'[\\s\\S]*?details:\\s*\\{([^}]*)\\}`);
  const m = src.match(re);
  assert.ok(m, `源码里没找到 action '${action}' 之后的 details 字面量（写侧被重构？测试需同步）`);
  return m[1];
}

test('#964⑤b hub 调用审计 details 不含 args/结果（防把调用参数/返回值塞进长期留存面）', () => {
  const src = readSrc('http.js');
  const hub = detailsBodyAfterAction(src, 'internal\\.mcp_hub_call');
  assert.ok(!/\bargs\b/.test(hub), `hub 调用 details 不得含 args：${hub}`);
  assert.ok(!/\bresult/.test(hub), `hub 调用 details 不得含结果正文：${hub}`);
  // 拒绝分支同样不含 args
  const denied = detailsBodyAfterAction(src, 'capability_policy_denied');
  assert.ok(!/\bargs\b/.test(denied), `capability_policy_denied details 不得含 args：${denied}`);
});

test('#964⑤b MCP 凭据审计 details 只有 {slot,set}（绝不含值）', () => {
  const src = readSrc('mcp-credentials.js');
  for (const action of ['admin\\.mcp_credential_rotated', 'admin\\.mcp_credential_revoked']) {
    const d = detailsBodyAfterAction(src, action);
    const keys = [...d.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*:/g)].map((x) => x[1]);
    // `{ slot, set: true }` 里 slot 是简写属性（无冒号），故单独计入
    const hasSlot = /\bslot\b/.test(d);
    assert.ok(hasSlot && keys.length === 1 && keys[0] === 'set',
      `${action} details 只能是 {slot, set}，实得：{${d.trim()}}`);
    assert.ok(!/\bvalue\b|\btoken\b|\bsecret\b/.test(d), `${action} details 不得含值：${d}`);
  }
});
