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
import { AUDIT_ACTIONS } from '../shared/audit-actions.js';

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

      const mLike = s.match(/a\.action LIKE \$(\d+)/);
      if (mLike) {
        const v = params[Number(mLike[1]) - 1];
        // 与 SQL 的 `ESCAPE '\'` 同义：把 `\\<c>` 还原成字面 `<c>`，末尾 `%` 才是通配。
        const hasEscape = /ESCAPE '\\'/.test(s);
        let pattern = String(v);
        if (pattern.endsWith('%')) pattern = pattern.slice(0, -1);
        const prefix = hasEscape
          ? pattern.replace(/\\([\\%_])/g, (_, c) => c)
          : pattern;
        rows = rows.filter((r) => r.action.startsWith(prefix));
      }

      // target 前缀（#986 片 B）：与 action 同一条转义口径（`ESCAPE '\'`），故这里复用同一段解包。
      const mTarget = s.match(/a\.target LIKE \$(\d+)/);
      if (mTarget) {
        const v = params[Number(mTarget[1]) - 1];
        const hasEscape = /ESCAPE '\\'/.test(s);
        let pattern = String(v);
        if (pattern.endsWith('%')) pattern = pattern.slice(0, -1);
        const prefix = hasEscape
          ? pattern.replace(/\\([\\%_])/g, (_, c) => c)
          : pattern;
        rows = rows.filter((r) => String(r.target ?? '').startsWith(prefix));
      }

      const mActorId = s.match(/a\.actor_id = \$(\d+)/);
      if (mActorId) { const v = params[Number(mActorId[1]) - 1]; rows = rows.filter((r) => r.actor_id === v); }

      // #1011：SQL 侧改成 `lower(u.login) = lower($N)` ⇒ 假库必须两侧折小写再比，
      // 否则「按 actor 的 login 筛」这件事在单测里根本没说清（旧写法只认字面相等）。
      const mLogin = s.match(/lower\(u\.login\) = lower\(\$(\d+)\)/);
      if (mLogin) { const v = String(params[Number(mLogin[1]) - 1] ?? '').toLowerCase(); rows = rows.filter((r) => String(r.actor_login ?? '').toLowerCase() === v); }

      const mFrom = s.match(/a\.ts >= \$(\d+)::timestamptz/);
      if (mFrom) {
        const v = Date.parse(String(params[Number(mFrom[1]) - 1]));
        rows = rows.filter((r) => new Date(r.ts).getTime() >= v);
      }
      const mTo = s.match(/a\.ts <= \$(\d+)::timestamptz/);
      if (mTo) {
        const v = Date.parse(String(params[Number(mTo[1]) - 1]));
        rows = rows.filter((r) => new Date(r.ts).getTime() <= v);
      }

      // ORDER BY a.id DESC
      // 与 bigint 语义一致：先长度再字典序（不经 Number，2^53 以上也准）。
      const key = (r) => String(r.id);
      rows.sort((a, b) => {
        const x = key(a); const y = key(b);
        if (x.length !== y.length) return y.length - x.length;
        return y < x ? -1 : y > x ? 1 : 0;
      });

      // 页码式（#1213）：同 WHERE 的 `COUNT(*)::int AS total` 只回一行统计。
      if (/SELECT COUNT\(\*\)::int AS total/.test(s)) {
        return { rows: [{ total: rows.length }], rowCount: 1 };
      }
      // `LIMIT n OFFSET m`：先跳 m 行再取 n 行（与 SQL 同义）。
      const mOffset = s.match(/OFFSET \$(\d+)/);
      if (mOffset) { rows = rows.slice(Number(params[Number(mOffset[1]) - 1])); }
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

/** 原始响应（不断 JSON）：CSV 导出要断状态码/响应头/文本。 */
async function getRaw(srv, qs = '', cookie = srv.adminCookie) {
  const res = await fetch(`${srv.base}/api/admin/audit${qs}`, { headers: cookie ? { cookie } : {} });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

/** `GET /api/admin/audit/actions` 的只读投影。 */
async function getActions(srv, cookie = srv.adminCookie) {
  const res = await fetch(`${srv.base}/api/admin/audit/actions`, { headers: cookie ? { cookie } : {} });
  const text = await res.text();
  return { status: res.status, body: text === '' ? null : JSON.parse(text) };
}

/** CSV 拆行（按 CRLF，丢尾部空行）；首行是表头。 */
function csvLines(text) {
  return text.split('\r\n').filter((l) => l !== '');
}

/**
 * 最小 **引号感知** CSV 解析（RFC4180 口径），返回 `{ rows, quoted }`：
 * `rows` 是单元格文本二维数组，`quoted[r][c]` 表示该格在原文里**是否被双引号包裹过**。
 *
 * 为什么不用 `csvLines`（评审 `cp-26120106` 建议 5）：直接按 CRLF 拆行会把
 * `"a\r\nb"` 这类**引号内的换行**拆成两行，把引号内的 `,` 也当成列分隔——断言会变成
 * “grep 子串”，假阳/假阴都可能。这里逐字符扫，才能断言“包裹后的值能**往返**回原值”。
 */
function parseCsv(text) {
  const rows = [];
  const quoted = [];
  let row = [];
  let qrow = [];
  let field = '';
  let fieldQuoted = false;
  let inQuotes = false;
  const pushField = () => { row.push(field); qrow.push(fieldQuoted); field = ''; fieldQuoted = false; };
  const pushRow = () => { pushField(); rows.push(row); quoted.push(qrow); row = []; qrow = []; };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; } // 双写的 `""` ⇒ 一个真引号
        inQuotes = false; i += 1; continue;
      }
      field += c; i += 1; continue; // 引号内的 `,` CRLF 都是数据，不是分隔符
    }
    if (c === '"' && field === '' && !fieldQuoted) { inQuotes = true; fieldQuoted = true; i += 1; continue; }
    if (c === ',') { pushField(); i += 1; continue; }
    if (c === '\r') { if (text[i + 1] === '\n') i += 1; pushRow(); i += 1; continue; }
    if (c === '\n') { pushRow(); i += 1; continue; }
    field += c; i += 1; continue;
  }
  if (field !== '' || fieldQuoted || row.length > 0) pushRow(); // 无尾随 CRLF 时收尾
  return { rows, quoted };
}

/** 导出 CSV 的目标列索引（列固定 `id,ts,actor,action,target,details`）。 */
const CSV_COL_TARGET = 4;

/** 取 CSV 正文行（跳过表头），返 `Map<id, 整行单元格>`，供按 id 断言某一列。 */
function rowsById(text) {
  const { rows } = parseCsv(text);
  return new Map(rows.slice(1).map((r) => [r[0], r]));
}

// ─────────────────────────────────────────────────────────────────────────────
// ① page_size：上限夹到 100、非法回落默认 10（#1213 页码式，盖过了旧的 `limit` 口径）
// ─────────────────────────────────────────────────────────────────────────────
test('#1213① page_size 上限被夹到 100', async () => {
  const srv = await startServer(new AuditPool([row(1, 'admin.x')]));
  try {
    await get(srv, '?page_size=500');
    const sql = lastSql(srv.pool);
    assert.match(sql, /LIMIT \$\d+ OFFSET \$\d+/, 'LIMIT/OFFSET 必须是参数占位，不是拼进 SQL');
    // 倒数第二个参数就是 LIMIT 的值 ⇒ 被夹到上限 100
    assert.equal(paramOfQuery(srv.pool, -2), 100, 'page_size=500 必须被夹到上限 100');
    assert.equal(paramOfQuery(srv.pool, -1), 0, 'page 缺省 ⇒ OFFSET=0');
  } finally { await srv.close(); }
});

test('#1213① page_size 合法但小于上限时原样保留（不误伤小页）', async () => {
  const srv = await startServer(new AuditPool([row(1, 'admin.x')]));
  try {
    const { body } = await get(srv, '?page_size=20');
    assert.equal(paramOfQuery(srv.pool, -2), 20);
    assert.equal(body.pagination.page_size, 20);
  } finally { await srv.close(); }
});

test('#1213① 缺省 / page_size 非法值 ⇒ 回落默认 10（不报 400）', async () => {
  const srv = await startServer(new AuditPool([row(1, 'admin.x')]));
  try {
    const dflt = await get(srv, '');
    assert.equal(dflt.status, 200);
    assert.equal(paramOfQuery(srv.pool, -2), 10, '缺省 page_size ⇒ 10');
    assert.equal(dflt.body.pagination.page_size, 10);
    for (const bad of ['abc', '0', '-5', '1.5']) {
      const { status, body } = await get(srv, `?page_size=${encodeURIComponent(bad)}`);
      assert.equal(status, 200, `非法 page_size=${bad} 必须 200（回落默认），不是 400`);
      const expected = bad === '1.5' ? 1 : 10;
      assert.equal(body.pagination.page_size, expected, `page_size=${bad} 的实际生效值`);
    }
  } finally { await srv.close(); }
});

// ─────────────────────────────────────────────────────────────────────────────
// ② action 前缀过滤：`%` 是参数值，不拼进 SQL 文本
// ─────────────────────────────────────────────────────────────────────────────
test('#964② action 前缀把 `%` 作为参数而非拼进 SQL（防注入）', async () => {
  const srv = await startServer(new AuditPool([
    row(3, 'admin.user_created', { details: { a: 1 } }),
    row(2, 'mcp_policy_denied'),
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
    assert.ok(srv.pool.auditQueries.at(-1).params.includes('\\%w%'),
      '参数是转义后的 `\\%w%`（`%` 由 ESCAPE 还原成字面量，不是通配符）');
    assert.match(lastSql(srv.pool), /ESCAPE '\\'/, 'SQL 必须声明 ESCAPE，否则转义无效');
  } finally { await srv.close(); }
});

// ─────────────────────────────────────────────────────────────────────────────
// ③ 页码式分页（#1213）：翻页并集 = 全量、不重不漏；越界页空 items + 真实元数据
// ─────────────────────────────────────────────────────────────────────────────
test('#1213③ 按 page/page_size 翻页并集 = 全量、不重不漏，pagination 四字段', async () => {
  const srv = await startServer(new AuditPool([
    row(5, 'admin.a'), row(4, 'admin.a'), row(3, 'admin.a'), row(2, 'admin.a'), row(1, 'admin.a'),
  ]));
  try {
    const p1 = await get(srv, '?page=1&page_size=2');
    assert.equal(p1.status, 200);
    assert.deepEqual(p1.body.items.map((i) => i.id), ['5', '4']);
    assert.deepEqual(p1.body.pagination, { page: 1, page_size: 2, total: 5, total_pages: 3 });
    assert.ok(!('next_before' in p1.body), '旧 cursor 键必须已删除');

    const p2 = await get(srv, '?page=2&page_size=2');
    assert.deepEqual(p2.body.items.map((i) => i.id), ['3', '2']);
    assert.deepEqual(p2.body.pagination, { page: 2, page_size: 2, total: 5, total_pages: 3 });

    const p3 = await get(srv, '?page=3&page_size=2');
    assert.deepEqual(p3.body.items.map((i) => i.id), ['1']);
    assert.deepEqual(p3.body.pagination, { page: 3, page_size: 2, total: 5, total_pages: 3 });

    const union = [...p1.body.items, ...p2.body.items, ...p3.body.items].map((i) => i.id);
    assert.deepEqual(union, ['5', '4', '3', '2', '1'], '三页并集 = 全量、不重不漏');
  } finally { await srv.close(); }
});

test('#1213③ 越界页 ⇒ 空 items + 真实元数据（不 404、不报错）', async () => {
  const srv = await startServer(new AuditPool([row(2, 'admin.a'), row(1, 'admin.a')]));
  try {
    const { status, body } = await get(srv, '?page=9&page_size=10');
    assert.equal(status, 200);
    assert.deepEqual(body.items, [], '越界页 items 为空');
    assert.deepEqual(body.pagination, { page: 9, page_size: 10, total: 2, total_pages: 1 },
      '越界页仍回真实 total/total_pages（page 原样回显生效值，不夹回）');

    // 超大 page（1e15）：不得把 (page-1)*page_size 当 OFFSET 发给 DB，只发一条 COUNT。
    srv.pool.auditQueries.length = 0;
    const huge = await get(srv, '?page=1000000000000000&page_size=10');
    assert.equal(huge.status, 200);
    assert.deepEqual(huge.body.items, []);
    assert.deepEqual(huge.body.pagination,
      { page: 1000000000000000, page_size: 10, total: 2, total_pages: 1 });
    assert.equal(srv.pool.auditQueries.length, 1, '只应发 COUNT 一条查询');
    assert.match(srv.pool.auditQueries[0].sql, /SELECT COUNT\(\*\)::int AS total/);
  } finally { await srv.close(); }
});

test('#1213③ 空表 ⇒ total=0、total_pages=0、items=[]', async () => {
  const srv = await startServer(new AuditPool([]));
  try {
    const { body } = await get(srv, '?page=1&page_size=10');
    assert.deepEqual(body.items, []);
    assert.deepEqual(body.pagination, { page: 1, page_size: 10, total: 0, total_pages: 0 });
  } finally { await srv.close(); }
});

test('#1213③ COUNT(*) 与主查询同 WHERE（筛选生效时 total 只数筛中行）', async () => {
  const srv = await startServer(new AuditPool([
    row(4, 'admin.a'), row(3, 'admin.a'), row(2, 'internal.x'), row(1, 'admin.a'),
  ]));
  try {
    const { body } = await get(srv, '?action=admin&page=2&page_size=2');
    assert.deepEqual(body.items.map((i) => i.id), ['1']);
    assert.deepEqual(body.pagination, { page: 2, page_size: 2, total: 3, total_pages: 2 },
      'total 必须是同 WHERE 的 COUNT（3 条 admin.*，不是 4 条全量）');
    const { sql } = srv.pool.auditQueries.at(-1);
    assert.match(sql, /ORDER BY a\.id DESC/, '稳定全序 ORDER BY a.id DESC');
  } finally { await srv.close(); }
});

test('#1213③ action 含字面 % + 分页：转义后 COUNT 与列表一致、第二页正确', async () => {
  const srv = await startServer(new AuditPool([
    row(5, 'admin.x%y'), row(4, 'admin.x%y'), row(3, 'admin.x%y'), row(2, 'admin.xyz1'), row(1, 'admin.x%y'),
  ]));
  try {
    const act = encodeURIComponent('admin.x%y');
    const p1 = await get(srv, `?action=${act}&page=1&page_size=2`);
    assert.equal(p1.status, 200);
    assert.deepEqual(p1.body.items.map((i) => i.id), ['5', '4']);
    assert.deepEqual(p1.body.pagination, { page: 1, page_size: 2, total: 4, total_pages: 2 },
      'total 是转义后同 WHERE 的 COUNT（4 条，不是把 % 当通配的 5 条）');

    const p2 = await get(srv, `?action=${act}&page=2&page_size=2`);
    assert.deepEqual(p2.body.items.map((i) => i.id), ['3', '1']);
    assert.deepEqual(p2.body.pagination, { page: 2, page_size: 2, total: 4, total_pages: 2 });

    // `%` 只能是参数值（转义成字面），绝不拼进 SQL 文本；第二页的 OFFSET 与筛选共存。
    const listQuery = srv.pool.auditQueries.filter((q) => /OFFSET \$/.test(q.sql)).at(-1);
    assert.equal(listQuery.params[0], 'admin.x\\%y%', '`%` 转义成字面 + 追加前缀通配 `%`');
    assert.equal(listQuery.params.at(-2), 2, 'LIMIT = page_size');
    assert.equal(listQuery.params.at(-1), 2, 'OFFSET = (page - 1) * page_size = 2');
    assert.ok(!listQuery.sql.includes('%y'), 'action 的 `%` 不得拼进 SQL 字面');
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
    // （#1011）这里原本还断了一句 `lastSql =~ /u\.login = \$\d+/`——扫的是发给驱动的 SQL 字面，
    // 属「脚本查文本」：它既不能证明筛得对，又在 SQL 措辞变化时假红。上面的 id 集合 + actor 解析
    // 已是行为判据 ⇒ 删掉那条形状断言。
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

test('#964⑤b MCP 平台调用审计 details 不含 args/结果（防把调用参数/返回值塞进长期留存面）', () => {
  // 切片 5：旧 MCP hub（`internal.mcp_hub_call` / `capability_policy_denied`）已退役；
  // 现行拒绝审计是 MCP 平台的 `mcp_policy_denied`（写侧 mcp-platform.js `denyCall`，动作经 ACTIONS 常量引用）。
  const src = readSrc('mcp-platform.js');
  // 切片 6：denyCall 先构造 `denied` 对象（含 ok/denied/code/reason，审计失败时再挂 auditFailed），
  // 末尾 `return denied;`；因此函数体截取到 `return denied;`。
  const m = src.match(/async function denyCall\([\s\S]*?return denied;/);
  assert.ok(m, 'mcp-platform.js 里没找到 denyCall 函数体（写侧被重构？测试需同步）');
  const body = m[0];
  assert.ok(!/\bargs\b/.test(body), `mcp_policy_denied 不得含 args：${body}`);
  assert.ok(!/\bresult/.test(body), `mcp_policy_denied 不得含结果正文：${body}`);
  for (const k of ['fde', 'mark', 'tool', 'reason']) {
    assert.ok(new RegExp(`\\b${k}\\b`).test(body), `mcp_policy_denied 仍要记 ${k}：${body}`);
  }
});

test('#964⑤b MCP 平台凭据审计 details 只有 {slot,set}（绝不含值）', () => {
  // 切片 5：旧 capability 凭据动作（admin.mcp_credential_rotated/revoked）已退役；
  // 现行是 MCP 平台的 admin.mcp_credential_set / admin.mcp_credential_cleared（ACTIONS 常量引用）。
  const src = readSrc('mcp-platform.js');
  for (const [name, expectSet] of [['ADMIN_MCP_CREDENTIAL_SET', 'true'], ['ADMIN_MCP_CREDENTIAL_CLEARED', 'false']]) {
    // issue #1250：写侧 details 改为 {key, set}（key = 请求头名）；正则只钉「action 常量后紧跟一个标识符/属性访问 + {…}」，不绑死变量名。
    const m = src.match(new RegExp(`${name},\\s*(?:[\\w.]+),\\s*\\{([^}]*)\\}`));
    assert.ok(m, `${name} 的 details 字面量没找到（写侧被重构？测试需同步）`);
    const d = m[1];
    const keys = [...d.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*:/g)].map((x) => x[1]).sort();
    assert.ok(JSON.stringify(keys) === JSON.stringify(['key', 'set']) && d.includes(`set: ${expectSet}`),
      `${name} details 只能是 {key, set}，实得：{${d.trim()}}`);
    assert.ok(!/\bvalue\b|\btoken\b|\bsecret\b/.test(d), `${name} details 不得含值：${d}`);
  }
});

// ──────────────────────────────────────
// ⑥ page 参数：非数字 / <1 ⇒ 回落 1；小数向下取整（#1213 页码式；旧 bigint 游标已退役）
// ──────────────────────────────────────
test('#1213⑥ page 非法（非数字 / 0 / 负数）⇒ 回落 1，不报 400', async () => {
  const srv = await startServer(new AuditPool([row(2, 'admin.a'), row(1, 'admin.a')]));
  try {
    for (const bad of ['abc', '0', '-5', 'NaN', 'Infinity']) {
      const { status, body } = await get(srv, `?page=${encodeURIComponent(bad)}`);
      assert.equal(status, 200, `非法 page=${bad} 不得 400`);
      assert.equal(body.pagination.page, 1, `非法 page=${bad} 回落 1`);
      assert.deepEqual(body.items.map((i) => i.id), ['2', '1']);
    }
  } finally { await srv.close(); }
});

test('#1213⑥ page 小数向下取整（2.7 ⇒ 2），OFFSET = (page-1)*page_size', async () => {
  const srv = await startServer(new AuditPool([
    row(4, 'admin.a'), row(3, 'admin.a'), row(2, 'admin.a'), row(1, 'admin.a'),
  ]));
  try {
    const { body } = await get(srv, '?page=2.7&page_size=2');
    assert.equal(body.pagination.page, 2, '2.7 ⇒ 2');
    assert.deepEqual(body.items.map((i) => i.id), ['2', '1']);
    assert.equal(paramOfQuery(srv.pool, -1), 2, 'OFFSET = (page-1)*page_size = 2');
  } finally { await srv.close(); }
});

test('#964⑥ `_` 也是 LIKE 通配符：`admin.fde_` 不得匹配 `admin.fdeX`', async () => {
  const srv = await startServer(new AuditPool([
    row(3, 'admin.fde_sessions_listed'),
    row(2, 'admin.fdeXsessions'),
  ]));
  try {
    const { body } = await get(srv, `?action=${encodeURIComponent('admin.fde_')}`);
    assert.deepEqual(body.items.map((i) => i.id), ['3'],
      '`_` 必须被 ESCAPE 还原成字面量下划线（否则会匹配到 fdeXsessions）');
    assert.ok(srv.pool.auditQueries.at(-1).params.includes('admin.fde\\_%'),
      '参数里 `_` 必须转义成 `\\_`');
  } finally { await srv.close(); }
});

// ───────────────────────────────────────────────────────────────────────────────
// ⑦ issue #946 ④：`from` / `to` 时间区间（闭区间、服务端过滤、非法静默忽略）
// ───────────────────────────────────────────────────────────────────────────────
test('#946④ from/to 按 ts 闭区间过滤（两端都含）', async () => {
  const srv = await startServer(new AuditPool([
    row(4, 'admin.a', { ts: new Date('2026-01-03T00:00:00.000Z') }),
    row(3, 'admin.a', { ts: new Date('2026-01-02T12:00:00.000Z') }),
    row(2, 'admin.a', { ts: new Date('2026-01-02T00:00:00.000Z') }),
    row(1, 'admin.a', { ts: new Date('2026-01-01T00:00:00.000Z') }),
  ]));
  try {
    const from = '2026-01-02T00:00:00.000Z';
    const to = '2026-01-02T12:00:00.000Z';
    const { status, body } = await get(srv, `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    assert.equal(status, 200);
    assert.deepEqual(body.items.map((i) => i.id), ['3', '2'], '边界上的两行都要在（闭区间）');
    const { sql, params } = srv.pool.auditQueries.at(-1);
    assert.match(sql, /a\.ts >= \$\d+::timestamptz/, 'from 必须落 ts 下界');
    assert.match(sql, /a\.ts <= \$\d+::timestamptz/, 'to 必须落 ts 上界');
    assert.ok(params.includes(from) && params.includes(to),
      `绑定值必须是 ISO 字符串，实际 ${JSON.stringify(params)}`);
  } finally { await srv.close(); }
});

test('#946④ 只给 from ⇒ 只有下界；非法时刻 ⇒ 静默忽略（不报 400、不拼进 SQL）', async () => {
  const srv = await startServer(new AuditPool([
    row(2, 'admin.a', { ts: new Date('2026-01-02T00:00:00.000Z') }),
    row(1, 'admin.a', { ts: new Date('2026-01-01T00:00:00.000Z') }),
  ]));
  try {
    const only = await get(srv, '?from=2026-01-02T00:00:00.000Z');
    assert.equal(only.status, 200);
    assert.deepEqual(only.body.items.map((i) => i.id), ['2']);
    assert.match(lastSql(srv.pool), /a\.ts >= \$\d+::timestamptz/, 'from 生效');
    assert.ok(!/a\.ts <= /.test(lastSql(srv.pool)), '没给 to 就不得出现上界条件');

    for (const bad of ['abc', 'yesterday', '2026-13-45']) {
      const { status, body } = await get(srv, `?from=${encodeURIComponent(bad)}&to=${encodeURIComponent(bad)}`);
      assert.equal(status, 200, `非法时刻 ${bad} 不得 400`);
      assert.deepEqual(body.items.map((i) => i.id), ['2', '1'], `非法时刻 ${bad} 应被忽略`);
      assert.ok(!/a\.ts /.test(lastSql(srv.pool)), `非法时刻 ${bad} 不得进入 SQL`);
    }
  } finally { await srv.close(); }
});

test('#946④ from > to ⇒ 空结果（不报错）；区间与页码式分页并存', async () => {
  const srv = await startServer(new AuditPool([
    row(3, 'admin.a', { ts: new Date('2026-01-02T03:00:00.000Z') }),
    row(2, 'admin.a', { ts: new Date('2026-01-02T02:00:00.000Z') }),
    row(1, 'admin.a', { ts: new Date('2026-01-02T01:00:00.000Z') }),
  ]));
  try {
    const empty = await get(srv, '?from=2026-01-03T00:00:00.000Z&to=2026-01-01T00:00:00.000Z');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.items, []);
    assert.deepEqual(empty.body.pagination, { page: 1, page_size: 10, total: 0, total_pages: 0 });

    const page = await get(srv, '?from=2026-01-02T00:00:00.000Z&to=2026-01-02T23:59:59.000Z&page=1&page_size=2');
    assert.deepEqual(page.body.items.map((i) => i.id), ['3', '2']);
    assert.deepEqual(page.body.pagination, { page: 1, page_size: 2, total: 3, total_pages: 2 },
      '区间内 total 也必须按同一 WHERE 计数');
    const next = await get(srv, '?from=2026-01-02T00:00:00.000Z&to=2026-01-02T23:59:59.000Z&page=2&page_size=2');
    assert.deepEqual(next.body.items.map((i) => i.id), ['1'], '翻页后仍在区间内');
  } finally { await srv.close(); }
});

// ───────────────────────────────────────────────────────────────────
// ⑧ #986 片 B：`target` 前缀筛选（与 action 同一条转义口径、读面非法/空⇒忽略）
// ───────────────────────────────────────────────────────────────────
test('#986⑧ target 前缀把 `%` 作为参数而非拼进 SQL，且命中前缀行', async () => {
  const srv = await startServer(new AuditPool([
    row(3, 'admin.a', { target: 'user:alice' }),
    row(2, 'admin.a', { target: 'host:git-1' }),
    row(1, 'admin.a', { target: 'user:bob' }),
  ]));
  try {
    const { status, body } = await get(srv, '?target=user%3A');
    assert.equal(status, 200);
    assert.deepEqual(body.items.map((i) => i.id), ['3', '1'], '前缀 user: 命中两条、按 id 降序');
    const { sql, params } = srv.pool.auditQueries.at(-1);
    assert.match(sql, /a\.target LIKE \$\d+ ESCAPE '\\'/, 'target 必须写 LIKE 占位 + ESCAPE');
    assert.ok(!sql.includes('user:'), 'SQL 文本不得拼进用户输入（前缀 `user:` 不进 SQL）');
    assert.ok(params.includes('user:%'), `参数必须是转义后的 user:%，实得 ${JSON.stringify(params)}`);
  } finally { await srv.close(); }
});

test('#986⑧ target 的 `%` / `_` 被当字面量，不变 LIKE 通配符', async () => {
  const srv = await startServer(new AuditPool([
    row(3, 'admin.a', { target: 'a%b' }),
    row(2, 'admin.a', { target: 'aXb' }),
    row(1, 'admin.a', { target: 'a_b' }),
  ]));
  try {
    // target='a%' ⇒ 字面前缀 `a%`，只命中 `a%b`（% 不被当通配符）
    const p = await get(srv, `?target=${encodeURIComponent('a%')}`);
    assert.deepEqual(p.body.items.map((i) => i.id), ['3'], '`%` 必须是字面量前缀');
    assert.ok(srv.pool.auditQueries.at(-1).params.includes('a\\%%'), `参数必须是转义后的 a\\%%，实得 ${JSON.stringify(srv.pool.auditQueries.at(-1).params)}`);
    // target='a_' ⇒ 字面下划线，只命中 `a_b`（不命中 aXb）
    const u = await get(srv, `?target=${encodeURIComponent('a_')}`);
    assert.deepEqual(u.body.items.map((i) => i.id), ['1'], '`_` 必须被 ESCAPE 还原成字面下划线');
    assert.ok(srv.pool.auditQueries.at(-1).params.includes('a\\_%'), `参数必须是转义后的 a\\_%，实得 ${JSON.stringify(srv.pool.auditQueries.at(-1).params)}`);
  } finally { await srv.close(); }
});

test('#986⑧ target 空⇒忽略（不报 400、不进 SQL）', async () => {
  const srv = await startServer(new AuditPool([row(2, 'admin.a', { target: 'x' }), row(1, 'admin.a', { target: 'y' })]));
  try {
    const { status, body } = await get(srv, '?target=');
    assert.equal(status, 200, '空 target 读面不得 400');
    assert.deepEqual(body.items.map((i) => i.id), ['2', '1'], '空 target 被忽略⇒全量');
    assert.ok(!/a\.target /.test(lastSql(srv.pool)), '空 target 不得进 SQL');
  } finally { await srv.close(); }
});

// ───────────────────────────────────────────────────────────────────
// ⑧ format=csv：响应头 / 列 / RFC4180 / 防公式注入 / 截断不静默 / 导出记账
// ───────────────────────────────────────────────────────────────────
function exportedRow(srv) {
  const rows = srv.pool.audit.filter((a) => a.action === 'admin.audit_exported');
  assert.equal(rows.length, 1, `导出必须恰好落一行 admin.audit_exported，实得 ${rows.length}`);
  return JSON.parse(rows[0].details);
}

test('#986⑧ format=csv：Content-Type / 下载文件名 / 固定列头', async () => {
  const srv = await startServer(new AuditPool([row(1, 'admin.a', { target: 't' })]));
  try {
    const r = await getRaw(srv, '?format=csv');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'text/csv; charset=utf-8');
    assert.match(
      r.headers.get('content-disposition') ?? '',
      /^attachment; filename="audit-\d{8}-\d{6}\.csv"$/,
      '文件名必须是 audit-<YYYYMMDD-HHmmss>.csv',
    );
    assert.equal(csvLines(r.text)[0], 'id,ts,actor,action,target,details', '列固定六列');
    assert.equal(r.headers.get('x-audit-truncated'), null, '未超限不得带截断头');
  } finally { await srv.close(); }
});

test('#1213⑧ format=csv：携带 page / page_size 仍忽略分页取全量（上限 10000 语义不变）', async () => {
  const srv = await startServer(new AuditPool([
    row(3, 'admin.csvp', { target: 'csvp' }),
    row(2, 'admin.csvp', { target: 'csvp' }),
    row(1, 'admin.csvp', { target: 'csvp' }),
  ]));
  try {
    const r = await getRaw(srv, '?format=csv&target=csvp&page=2&page_size=1');
    assert.equal(r.status, 200);
    assert.equal(csvLines(r.text).length, 4, '表头 + 全部 3 行（分页参数对 CSV 导出无效）');
    assert.equal(parseCsv(r.text).rows.length, 4);
    const d = exportedRow(srv);
    assert.equal(d.rows, 3, '记账 rows 也是全量 3 行');
    assert.equal(d.truncated, false);

    // 导出路径不得走页码式查询：没有 OFFSET，只有 10000+1 的截断探针。
    const q = srv.pool.auditQueries.at(-1);
    assert.ok(!/OFFSET \$/.test(q.sql), 'CSV 导出不得带 OFFSET（分页参数被忽略）');
    assert.equal(q.params.at(-1), 10001, '上限 10000 + 1 探针语义不变');
  } finally { await srv.close(); }
});

test('#986⑧ format=csv：防公式注入（= + - @ 开头的单元格前置单引号）', async () => {
  const srv = await startServer(new AuditPool([
    row(2, 'admin.a', { target: '=SUM(A1:A2)' }),
    row(1, 'admin.a', { target: '+cmd' }),
  ]));
  try {
    const r = await getRaw(srv, '?format=csv');
    assert.ok(r.text.includes("'=SUM(A1:A2)"), 'target 以 `=` 开头必须前置 \'');
    assert.ok(r.text.includes("'+cmd"), 'target 以 `+` 开头必须前置 \'');
    const line = csvLines(r.text).find((l) => l.includes('SUM'));
    assert.ok(!/(^|,)=[A-Z]/.test(line), '不得出现未转义的公式单元格（以逗号紧接 = 开字段）');
  } finally { await srv.close(); }
});

// 评审 `cp-26120106` 必修 1：旧正则只看**首字符**，`" =1+1"` 这种前导空白就绕过了；
// 而 Excel / Google Sheets / LibreOffice 导入时会忽略前导空白再判公式 ⇒ 仍被执行。
test("#986⑧ format=csv：前导空白/控制字符不得绕过公式注入判定（' =1+1'、'\\t=1+1'、' -2' 都前置 '）", async () => {
  const srv = await startServer(new AuditPool([
    row(6, 'admin.a', { target: ' =1+1' }),
    row(5, 'admin.a', { target: '\t=1+1' }),
    row(4, 'admin.a', { target: ' -2' }),
    row(3, 'admin.a', { target: '\r@SUM(1)' }),
    row(2, 'admin.a', { target: '   ' }),
    row(1, 'admin.a', { target: 'plain' }),
  ]));
  try {
    const r = await getRaw(srv, '?format=csv');
    const byId = rowsById(r.text);
    assert.ok(byId.get('6')[CSV_COL_TARGET].startsWith("'"), `前导空格 + \`=\` 必须前置 '，实得：${JSON.stringify(byId.get('6')[CSV_COL_TARGET])}`);
    assert.ok(byId.get('5')[CSV_COL_TARGET].startsWith("'"), '前导 \\t 后的 = 同样要前置 \'');
    assert.ok(byId.get('4')[CSV_COL_TARGET].startsWith("'"), "' -2' 也必须前置 '——这是**刻意的误伤**：宁可多一个引号，不可漏一个公式");
    assert.ok(byId.get('3')[CSV_COL_TARGET].startsWith("'"), '前导 \\r 后的 @ 同样要前置 \'');
    assert.equal(byId.get('2')[CSV_COL_TARGET], '   ', '纯空白单元格不是公式 ⇒ 不得误伤');
    assert.equal(byId.get('1')[CSV_COL_TARGET], 'plain', '普通值原样（不加前缀）');
  } finally { await srv.close(); }
});

test('#986⑧ format=csv：RFC4180 转义（details JSON 含逗号/引号 ⇒ 双引号包裹、内部 " 双写）', async () => {
  const details = { note: 'a,b', q: 'he said "hi"' };
  const srv = await startServer(new AuditPool([row(1, 'admin.a', { details })]));
  try {
    const r = await getRaw(srv, '?format=csv');
    assert.ok(r.text.includes('"{""note"":""a,b""'), `字面转义形状必须在位，实得：${r.text}`);
    // 真解析（不是 grep 子串）：该格必须被包裹、解回来等于 `JSON.stringify(details)`、且能 JSON.parse 回去
    const { rows, quoted } = parseCsv(r.text);
    assert.equal(rows.length, 2, '一行表头 + 一行数据');
    assert.equal(rows[1].length, 6, '列数仍为 6（引号内的逗号不得被当成列分隔）');
    assert.equal(quoted[1][5], true, 'details 格必须被双引号包裹');
    assert.equal(rows[1][5], JSON.stringify(details), '解回来的值等于原 JSON（引号双写可逆）');
    assert.deepEqual(JSON.parse(rows[1][5]), details, 'JSON 往返：解出的单元格能 parse 回原对象');
  } finally { await srv.close(); }
});

// 评审 `cp-26120106` 建议 5：单元格里的 `,` `"` CRLF 必须被包裹且**能往返**，
// 而直接按 CRLF 拆行的 `csvLines` 对这种行会拆错——这里两者一起钉住。
test('#986⑧ format=csv：target 含逗号/引号/CRLF ⇒ 被 RFC4180 包裹且解回来是原值（朴拆行会拆错）', async () => {
  const weird = 'a,b"c\r\nd';
  const srv = await startServer(new AuditPool([row(1, 'admin.a', { target: weird })]));
  try {
    const r = await getRaw(srv, '?format=csv');
    const { rows, quoted } = parseCsv(r.text);
    assert.equal(rows.length, 2, '单元格内的 CRLF 不得被当成行分隔（仍是一行数据）');
    assert.equal(rows[1].length, 6, '单元格内的逗号不得被当成列分隔');
    assert.equal(quoted[1][CSV_COL_TARGET], true, '含特殊字符的 target 必须被双引号包裹');
    assert.equal(rows[1][CSV_COL_TARGET], weird, '解回来的 target 等于原值（包括内部的 " 与 CRLF）');
    // 反面证据：朴拆行会把这一行拆成 3 段 ⇒ 断言不能只靠 grep 子串
    assert.ok(csvLines(r.text).length === 3, '朴拆行得 3 段（说明为什么需要引号感知解析）');
  } finally { await srv.close(); }
});

test('#986⑧ format=csv：details 里的 JSON 含引号与换行 ⇒ 包裹后解析往返不损', async () => {
  // `JSON.stringify` 会把换行转成 `\n` 两字面字符，所以行而不乱；但内部 `"` 必须双写且可逆
  const details = { note: 'line1\nline2\r\nline3', nested: { msg: 'say "ok"' } };
  const srv = await startServer(new AuditPool([row(1, 'admin.a', { details })]));
  try {
    const r = await getRaw(srv, '?format=csv');
    const { rows, quoted } = parseCsv(r.text);
    assert.equal(rows.length, 2, '一行表头 + 一行数据（转义后的 JSON 不带真换行）');
    assert.equal(quoted[1][5], true, 'details 格被包裹');
    assert.deepEqual(JSON.parse(rows[1][5]), details, '往返：CSV 解出的单元格 parse 回原对象（换行/引号都不损）');
  } finally { await srv.close(); }
});

test('#986⑧ format=csv：超 10000 行截断 + X-Audit-Truncated:1（不静默）+ 导出记账 rows/truncated', async () => {
  const rows = [];
  for (let i = 1; i <= 10001; i += 1) rows.push(row(String(i), 'admin.exp', { target: 'exp' }));
  const srv = await startServer(new AuditPool(rows));
  try {
    const r = await getRaw(srv, '?format=csv&target=exp');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-audit-truncated'), '1', '超限必须带截断头');
    assert.equal(parseCsv(r.text).rows.length, 10001, '表头 + 恰好 10000 数据行（引号感知解析计数，不靠拆行）');
    const d = exportedRow(srv);
    assert.equal(d.rows, 10000, '记账 rows 是截断后的 10000');
    assert.equal(d.truncated, true, '记账 truncated=true');
    assert.deepEqual(d.filter, { action: null, actor: null, target: 'exp', from: null, to: null },
      '记账 filter 是导出时生效的筛选形状');
  } finally { await srv.close(); }
});

// 评审 `cp-26120106` 建议 5：**恰好** 10000 行是边界（不超限）——必须不带截断头。
test('#986⑧ format=csv：恰好 10000 行 ⇒ 不截断（无 X-Audit-Truncated、truncated=false、全量写进文件）', async () => {
  const rows = [];
  for (let i = 1; i <= 10000; i += 1) rows.push(row(String(i), 'admin.edge', { target: 'edge' }));
  const srv = await startServer(new AuditPool(rows));
  try {
    const r = await getRaw(srv, '?format=csv&target=edge');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('x-audit-truncated'), null, '恰好到上限不算截断 ⇒ 不得带截断头');
    const parsed = parseCsv(r.text);
    assert.equal(parsed.rows.length, 10001, '表头 + 恰好 10000 行（一行不少）');
    assert.equal(parsed.rows[1].length, 6, '每行仍是 6 列');
    const d = exportedRow(srv);
    assert.equal(d.rows, 10000);
    assert.equal(d.truncated, false, '记账 truncated=false（边界不记成截断）');
  } finally { await srv.close(); }
});

test('#986⑧ format=csv：未超限 ⇒ 无截断头、truncated=false、filter 带齐筛选', async () => {
  const srv = await startServer(new AuditPool([
    row(2, 'admin.user_created', { target: 'user:alice', actor_login: 'admin' }),
    row(1, 'admin.user_created', { target: 'user:bob', actor_login: 'admin' }),
  ]));
  try {
    const r = await getRaw(srv, `?format=csv&action=admin.user_created&actor=admin`);
    assert.equal(r.headers.get('x-audit-truncated'), null);
    assert.equal(csvLines(r.text).length, 3, '表头 + 2 行（筛选未超上限）');
    const d = exportedRow(srv);
    assert.equal(d.rows, 2);
    assert.equal(d.truncated, false);
    assert.deepEqual(d.filter, { action: 'admin.user_created', actor: 'admin', target: null, from: null, to: null });
  } finally { await srv.close(); }
});

// 评审 `cp-26120106` 建议 3：`filter` 必须是**实际生效**的筛选，不是原始 query。
test('#986⑧ format=csv：非法 from ⇒ filter.from=null（没参与过滤就不记）；合法的那端记真正进 SQL 的 ISO', async () => {
  const srv = await startServer(new AuditPool([row(1, 'admin.a', { target: 't' })]));
  try {
    await getRaw(srv, '?format=csv&from=not-a-date');
    assert.deepEqual(exportedRow(srv).filter,
      { action: null, actor: null, target: null, from: null, to: null },
      '非法 from 被静默忽略 ⇒ 记账必须是 null（不能把无效输入记成「筛过」）');
    assert.ok(!/a\.ts >= /.test(lastSql(srv.pool)), '非法 from 不得进 SQL（与 filter.from=null 一致）');
  } finally { await srv.close(); }

  const srv2 = await startServer(new AuditPool([row(1, 'admin.a', { target: 't' })]));
  try {
    await getRaw(srv2, '?format=csv&from=2026-01-02T00%3A00%3A00.000Z&to=not-a-date');
    const f = exportedRow(srv2).filter;
    assert.equal(f.from, '2026-01-02T00:00:00.000Z', '生效的 from 记的是规范化后的 ISO（真正递进 SQL 的值）');
    assert.equal(f.to, null, '同一查询里非法的那端仍记 null');
  } finally { await srv2.close(); }
});

test('#986⑧ format=csv：filter 的 actor/target 去控制字符并截 256（口径同 login-audit），但 SQL 仍用原值', async () => {
  const srv = await startServer(new AuditPool([row(1, 'admin.a', { target: 'user:\u0000alice' })]));
  try {
    const actor = `ali\u0001\u007fce${'t'.repeat(300)}`;
    const target = 'user:\u0000alice';
    const r = await getRaw(srv, `?format=csv&actor=${encodeURIComponent(actor)}&target=${encodeURIComponent(target)}`);
    assert.equal(r.status, 200);
    const f = exportedRow(srv).filter;
    assert.ok(!(/[\u0000-\u001f\u007f]/.test(f.actor)), `记账 actor 不得带控制字符：${JSON.stringify(f.actor.slice(0, 12))}`);
    assert.equal(f.actor.length, 256, '超长 actor 被截到 256（不拿 300 字顶肥账本）');
    assert.equal(f.target, 'user:alice', 'target 去控制字符后的值入账');
    // 规范化只影响记账：参与 SQL 的仍是原值，不静默改变筛选行为
    assert.ok(srv.pool.auditQueries.at(-1).params.some((p) => typeof p === 'string' && p.includes('\u0000')),
      'SQL 参数仍带原控制字符（不因记账规范化而改变筛选）');
  } finally { await srv.close(); }
});

test('#986⑧ format=csv：非管理员⇒ 403（继承 requireAdmin，不先写导出审计）', async () => {
  const srv = await startServer(new AuditPool([row(1, 'admin.a')]));
  try {
    const r = await getRaw(srv, '?format=csv', srv.fdeCookie);
    assert.equal(r.status, 403);
    assert.equal(srv.pool.audit.length, 0, '鉴权失败不得写 admin.audit_exported');
  } finally { await srv.close(); }
});

// ───────────────────────────────────────────────────────────────────
// ⑧ GET /api/admin/audit/actions：registry 全量投影、零审计
// ───────────────────────────────────────────────────────────────────
test('#986⑧ /actions 返回 registry 全量投影（逐条 action/labelKey/severity/fields）', async () => {
  const srv = await startServer(new AuditPool([row(1, 'admin.a')]));
  try {
    const { status, body } = await getActions(srv);
    assert.equal(status, 200);
    assert.ok(Array.isArray(body), '响应根就是动作数组');
    assert.equal(body.length, AUDIT_ACTIONS.length, '条数等于 registry 全量');
    const expected = AUDIT_ACTIONS.map((a) => ({
      action: a.action, labelKey: a.labelKey, severity: a.severity, fields: [...a.fields],
    }));
    assert.deepEqual(body, expected, '逐条与 AUDIT_ACTIONS 投影相等（不另拄一份清单）');
    assert.ok(body.some((a) => a.action === 'admin.audit_exported'), '含新增动作 admin.audit_exported');
  } finally { await srv.close(); }
});

test('#986⑧ /actions 零审计（不碰 audit_log）、非管理员⇒ 403', async () => {
  const srv = await startServer(new AuditPool([row(1, 'admin.a')]));
  try {
    await getActions(srv);
    assert.equal(srv.pool.audit.length, 0, '只读零审计：不得写任何审计行');
    assert.equal(srv.pool.auditQueries.length, 0, '只读零审计：不得发任何 audit_log 查询');

    const anon = await getActions(srv, '');
    assert.equal(anon.status, 401, '无会话⇒ 401');
    const fde = await getActions(srv, srv.fdeCookie);
    assert.equal(fde.status, 403, 'FDE⇒ 403（继承 requireAdmin）');
  } finally { await srv.close(); }
});
