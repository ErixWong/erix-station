// issue #1213（分页切片 1）：四个管理台表格类列表改成**页码式分页**（`docs/api/portal.md` §1.3）的后端用例。
//
// 覆盖面（全部走 fake pool —— 不依赖 PG，随 `node --test` 直接跑）：
//   ① 共享 helpers `portal/src/pagination.js`：`parsePageNumber` / `parsePageSize` / `paginationOf`
//      （+ `admin.js` 的 re-export 仍是同一份实现，旧 import 路径不破）；
//   ② `GET /api/admin/macro-runs`（`macroRoutes.adminMacroRuns`）；
//   ③ `GET /api/admin/macro-templates`（`macroRoutes.adminTemplates`）；
//   ④ `GET /api/admin/fdes/:fdeName/sessions`（`admin-seat-content#listFdeSessions` → `sessions.listSessionsPaged`）；
//   ⑤ 未改动的用户面 `sessions.listSessions` 仍是游标式 `{ items, next_cursor }`（`GET /api/sessions` 不改形状）。
import test from 'node:test';
import assert from 'node:assert/strict';

import * as pagination from '../src/pagination.js';
import * as admin from '../src/admin.js';
import { adminMacroRuns, adminTemplates } from '../src/macro-routes.js';
import { listSessions, listSessionsPaged } from '../src/sessions.js';
import { listFdeSessions } from '../src/admin-seat-content.js';

// ── ① 共享 helpers ───────────────────────────────────────────────────────────

test('#1213 共享 helpers：parsePageNumber（1-based，非法回落 1，小数向下取整）', () => {
  assert.equal(pagination.parsePageNumber(undefined), 1);
  assert.equal(pagination.parsePageNumber('3'), 3);
  assert.equal(pagination.parsePageNumber('2.7'), 2);
  assert.equal(pagination.parsePageNumber('0'), 1, '<1 ⇒ 1');
  assert.equal(pagination.parsePageNumber('-5'), 1);
  assert.equal(pagination.parsePageNumber('abc'), 1);
  assert.equal(pagination.parsePageNumber('Infinity'), 1, '非有限 ⇒ 1');
});

test('#1213 共享 helpers：parsePageSize（默认 10、上限 100、非法回落 10）', () => {
  assert.equal(pagination.DEFAULT_PAGE_SIZE, 10);
  assert.equal(pagination.MAX_PAGE_SIZE, 100);
  assert.equal(pagination.parsePageSize(undefined), 10);
  assert.equal(pagination.parsePageSize('20'), 20);
  assert.equal(pagination.parsePageSize('500'), 100, '超上限 ⇒ 夹到 100');
  assert.equal(pagination.parsePageSize('abc'), 10);
  assert.equal(pagination.parsePageSize('-1'), 10, '负数不得被夹成 1');
});

test('#1213 共享 helpers：paginationOf 四字段与 total_pages 边界', () => {
  assert.deepEqual(pagination.paginationOf({ page: 2, pageSize: 10, total: 137 }), {
    page: 2, page_size: 10, total: 137, total_pages: 14,
  });
  assert.equal(pagination.paginationOf({ page: 1, pageSize: 10, total: 0 }).total_pages, 0, 'total=0 ⇒ 0');
  assert.equal(pagination.paginationOf({ page: 1, pageSize: 5, total: 10 }).total_pages, 2, '整除');
  assert.equal(pagination.paginationOf({ page: 1, pageSize: 5, total: 11 }).total_pages, 3, '向上取整');
});

test('#1213 admin.js 仍 re-export 同一份 helpers（旧 import 路径不破，实现只有一份）', () => {
  assert.equal(admin.parsePageNumber, pagination.parsePageNumber);
  assert.equal(admin.parsePageSize, pagination.parsePageSize);
  assert.equal(admin.paginationOf, pagination.paginationOf);
  assert.equal(admin.LIST_USERS_DEFAULT_PAGE_SIZE, pagination.DEFAULT_PAGE_SIZE);
  assert.equal(admin.LIST_USERS_MAX_PAGE_SIZE, pagination.MAX_PAGE_SIZE);
});

// ── fake pool 通用件 ──────────────────────────────────────────────────────────

/** 按 `$n` 取绑定值。 */
function arg(params, m, idx) {
  assert.ok(m, 'SQL 里没找到期望的占位（实现形状变了？测试需同步）');
  return params[Number(m[idx ?? 1]) - 1];
}

/** 先跳 OFFSET 再取 LIMIT（与 SQL 的 `LIMIT n OFFSET m` 同义）。 */
function slicePage(rows, sql, params) {
  let out = rows;
  const off = /OFFSET \$(\d+)/.exec(sql);
  if (off) out = out.slice(Number(arg(params, off)));
  const lim = /LIMIT \$(\d+)/.exec(sql);
  if (lim) out = out.slice(0, Number(arg(params, lim)));
  return out;
}

// ── ② GET /api/admin/macro-runs ──────────────────────────────────────────────

function runRow(id, { startedAt, status = 'done', verdict = null, templateId = 't1', userId = 'u1' } = {}) {
  return {
    id,
    started_at: new Date(startedAt ?? `2026-01-0${id % 9}T00:00:00.000Z`),
    finished_at: new Date('2026-01-10T00:00:00.000Z'),
    template_id: templateId,
    template_name: 'rev',
    user_id: userId,
    user_name: 'eric',
    anchor: `run:${id}`,
    criterion: 'terminal',
    status,
    verdict,
  };
}

class MacroRunsPool {
  constructor(rows) { this.rows = rows; this.queries = []; }

  async query(sql, params = []) {
    const s = String(sql);
    this.queries.push({ sql: s, params });
    assert.match(s, /FROM macro_runs r/, `意外的 SQL：${s.slice(0, 60)}`);
    let rows = [...this.rows];
    const mTpl = /a\.template_id = \$(\d+)/.exec(s);
    if (mTpl) rows = rows.filter((r) => r.template_id === arg(params, mTpl));
    const mStatus = /r\.status = \$(\d+)/.exec(s);
    if (mStatus) rows = rows.filter((r) => r.status === arg(params, mStatus));
    const mVerdict = /r\.verdict = \$(\d+)/.exec(s);
    if (mVerdict) rows = rows.filter((r) => r.verdict === arg(params, mVerdict));
    const mUser = /a\.user_id = \$(\d+)/.exec(s);
    if (mUser) rows = rows.filter((r) => r.user_id === arg(params, mUser));
    const mFrom = /r\.started_at >= \$(\d+)/.exec(s);
    if (mFrom) {
      const t = new Date(arg(params, mFrom)).getTime();
      rows = rows.filter((r) => r.started_at.getTime() >= t);
    }
    const mTo = /r\.started_at <= \$(\d+)/.exec(s);
    if (mTo) {
      const t = new Date(arg(params, mTo)).getTime();
      rows = rows.filter((r) => r.started_at.getTime() <= t);
    }
    if (/SELECT COUNT\(\*\)::int AS total/.test(s)) return { rows: [{ total: rows.length }] };
    rows.sort((a, b) => (b.started_at - a.started_at) || (b.id - a.id));
    return { rows: slicePage(rows, s, params) };
  }
}

test('#1213 macro-runs：按 page/page_size 翻页并集 = 全量、不重不漏，COUNT 与主查询同 WHERE', async () => {
  const pool = new MacroRunsPool([5, 4, 3, 2, 1].map((id) => runRow(id)));
  const p1 = await adminMacroRuns({ pool, query: new URLSearchParams('page=1&page_size=2') });
  const p2 = await adminMacroRuns({ pool, query: new URLSearchParams('page=2&page_size=2') });
  const p3 = await adminMacroRuns({ pool, query: new URLSearchParams('page=3&page_size=2') });
  assert.deepEqual(p1.items.map((i) => i.id), [5, 4]);
  assert.deepEqual(p1.pagination, { page: 1, page_size: 2, total: 5, total_pages: 3 });
  assert.deepEqual(p2.items.map((i) => i.id), [3, 2]);
  assert.deepEqual(p3.items.map((i) => i.id), [1]);
  assert.deepEqual([...p1.items, ...p2.items, ...p3.items].map((i) => i.id), [5, 4, 3, 2, 1]);
  assert.ok(!('nextCursor' in p1), '旧 nextCursor 键必须已删除');
});

test('#1213 macro-runs：越界页 ⇒ 空 items + 真实元数据；筛选参数保留且 COUNT 跟着筛', async () => {
  const pool = new MacroRunsPool([
    runRow(3, { status: 'done', verdict: 'red' }),
    runRow(2, { status: 'skipped' }),
    runRow(1, { status: 'done', verdict: 'red' }),
  ]);
  const out = await adminMacroRuns({ pool, query: new URLSearchParams('page=9&page_size=10') });
  assert.deepEqual(out.items, [], '越界页空 items');
  assert.deepEqual(out.pagination, { page: 9, page_size: 10, total: 3, total_pages: 1 });

  const filtered = await adminMacroRuns({ pool, query: new URLSearchParams('status=done&verdict=red&page_size=1') });
  assert.deepEqual(filtered.items.map((i) => i.id), [3]);
  assert.deepEqual(filtered.pagination, { page: 1, page_size: 1, total: 2, total_pages: 2 },
    'total 必须是同 WHERE 的 COUNT（2 条 done+red，不是 3 条全量）');
});

test('#1213 macro-runs：page 非法 ⇒ 1；page_size 默认 10 / 上限 100；ORDER BY + LIMIT/OFFSET 落字', async () => {
  const pool = new MacroRunsPool([runRow(1)]);
  const dflt = await adminMacroRuns({ pool, query: new URLSearchParams('page=abc&page_size=zzz') });
  assert.deepEqual(dflt.pagination, { page: 1, page_size: 10, total: 1, total_pages: 1 });
  const big = await adminMacroRuns({ pool, query: new URLSearchParams('page_size=999') });
  assert.equal(big.pagination.page_size, 100, 'page_size 夹到上限 100');

  const listQuery = pool.queries.at(-1);
  assert.match(listQuery.sql, /ORDER BY r\.started_at DESC, r\.id DESC/, '稳定全序 ORDER BY');
  assert.match(listQuery.sql, /LIMIT \$\d+ OFFSET \$\d+/, 'LIMIT/OFFSET 必须是参数占位');
  assert.equal(listQuery.params.at(-2), 100, 'LIMIT 绑定值 = 夹取后的 page_size');
  assert.equal(listQuery.params.at(-1), 0, 'OFFSET = (page-1)*page_size');

  const countQuery = pool.queries.filter((q) => /COUNT\(\*\)/.test(q.sql)).at(-1);
  assert.ok(countQuery, '必须发一条 COUNT(*) 查询');
  assert.ok(!/LIMIT|OFFSET/.test(countQuery.sql), 'COUNT 查询不得带 LIMIT/OFFSET');
});

test('#1213 macro-runs：templateId / userId / from / to 与分页组合（total 跟着筛、第二页 OFFSET 同 WHERE）', async () => {
  const pool = new MacroRunsPool([
    runRow(6, { templateId: 't1', userId: 'u1', startedAt: '2026-01-06T00:00:00.000Z' }),
    runRow(5, { templateId: 't1', userId: 'u2', startedAt: '2026-01-05T00:00:00.000Z' }),
    runRow(4, { templateId: 't2', userId: 'u1', startedAt: '2026-01-04T00:00:00.000Z' }),
    runRow(3, { templateId: 't1', userId: 'u1', startedAt: '2026-01-03T00:00:00.000Z' }),
    runRow(2, { templateId: 't1', userId: 'u1', startedAt: '2026-01-02T00:00:00.000Z' }),
    runRow(1, { templateId: 't2', userId: 'u1', startedAt: '2026-01-01T00:00:00.000Z' }),
  ]);
  const qs = (page) => new URLSearchParams(
    `templateId=t1&userId=u1&from=2026-01-02T00:00:00.000Z&to=2026-01-05T00:00:00.000Z&page=${page}&page_size=1`,
  );
  const p1 = await adminMacroRuns({ pool, query: qs(1) });
  assert.deepEqual(p1.items.map((i) => i.id), [3],
    '4 条筛选全生效（id 6 超 to、id 5 是 u2、id 4 是 t2、id 1 早于 from）');
  assert.deepEqual(p1.pagination, { page: 1, page_size: 1, total: 2, total_pages: 2 }, 'total 是同 WHERE 的 COUNT');

  const p2 = await adminMacroRuns({ pool, query: qs(2) });
  assert.deepEqual(p2.items.map((i) => i.id), [2]);
  assert.deepEqual(p2.pagination, { page: 2, page_size: 1, total: 2, total_pages: 2 });

  // 第二页的 LIMIT/OFFSET 参数与筛选参数共存（OFFSET=1），且筛选条件一个不丢。
  const listQuery = pool.queries.filter((q) => /OFFSET \$/.test(q.sql)).at(-1);
  assert.equal(listQuery.params.at(-2), 1, 'LIMIT = page_size');
  assert.equal(listQuery.params.at(-1), 1, 'OFFSET = (page - 1) * page_size = 1');
  assert.match(listQuery.sql, /a\.template_id = \$1/);
  assert.match(listQuery.sql, /a\.user_id = \$2/);
  assert.match(listQuery.sql, /r\.started_at >= \$3/);
  assert.match(listQuery.sql, /r\.started_at <= \$4/);

  const p9 = await adminMacroRuns({ pool, query: qs(9) });
  assert.deepEqual(p9.items, [], '筛选后的越界页也空 items');
  assert.deepEqual(p9.pagination, { page: 9, page_size: 1, total: 2, total_pages: 2 });
});

test('#1213 macro-runs：超大 page（1e15）⇒ 空 items + 真实元数据，且不跑主查询（只发 COUNT）', async () => {
  const pool = new MacroRunsPool([runRow(2), runRow(1)]);
  const out = await adminMacroRuns({ pool, query: new URLSearchParams('page=1000000000000000&page_size=10') });
  assert.deepEqual(out.items, []);
  assert.deepEqual(out.pagination, { page: 1000000000000000, page_size: 10, total: 2, total_pages: 1 });
  assert.equal(pool.queries.length, 1, '只应发 COUNT 一条查询（极大 OFFSET 不得发给 DB）');
  assert.match(pool.queries[0].sql, /SELECT COUNT\(\*\)::int AS total/);

  // total = 0 且 page = 1 ⇒ 同样不跑主查询（返回空 + total_pages: 0）。
  const emptyPool = new MacroRunsPool([]);
  const empty = await adminMacroRuns({ pool: emptyPool, query: new URLSearchParams('page=1&page_size=10') });
  assert.deepEqual(empty.items, []);
  assert.deepEqual(empty.pagination, { page: 1, page_size: 10, total: 0, total_pages: 0 });
  assert.equal(emptyPool.queries.length, 1, 'total=0 不得再跑主查询');
});

// ── ③ GET /api/admin/macro-templates ─────────────────────────────────────────

function tplRow(id, extra = {}) {
  return {
    id, kind: 'run-review', name: `n${id}`, params: {}, audience: 'all', scope: 'session',
    enabled: true, created_by: 'u0', created_at: 'c', updated_at: 'u', deleted_at: null, ...extra,
  };
}

class TemplatesPool {
  constructor(templates, counts = []) { this.templates = templates; this.counts = counts; this.queries = []; }

  async query(sql, params = []) {
    const s = String(sql);
    this.queries.push({ sql: s, params });
    if (/FROM macro_assignments/.test(s)) return { rows: this.counts };
    assert.match(s, /FROM macro_templates/, `意外的 SQL：${s.slice(0, 60)}`);
    let rows = [...this.templates];
    if (/deleted_at IS NULL/.test(s)) rows = rows.filter((t) => t.deleted_at == null);
    if (/SELECT COUNT\(\*\)::int AS total/.test(s)) return { rows: [{ total: rows.length }] };
    rows.sort((a, b) => String(a.kind + a.name + a.id).localeCompare(String(b.kind + b.name + b.id)));
    return { rows: slicePage(rows, s, params) };
  }
}

test('#1213 admin macro-templates：页码式分页 + 订阅数照旧补齐 + includeDeleted 保留', async () => {
  const pool = new TemplatesPool(
    [tplRow('t1'), tplRow('t2'), tplRow('t3', { deleted_at: '2026-01-01T00:00:00.000Z' })],
    [{ template_id: 't1', count: 2 }],
  );
  const p1 = await adminTemplates({ pool, query: new URLSearchParams('page=1&page_size=2') });
  assert.deepEqual(p1.items.map((t) => t.id), ['t1', 't2']);
  assert.deepEqual(p1.pagination, { page: 1, page_size: 2, total: 2, total_pages: 1 },
    '默认排除软删 ⇒ total=2');
  assert.equal(p1.items[0].subscriberCount, 2, '订阅数照旧补齐');
  assert.equal(p1.items[1].subscriberCount, 0, '没有启用订阅 ⇒ 0（不是 undefined）');

  const withDeleted = await adminTemplates({ pool, query: new URLSearchParams('includeDeleted=true&page=1&page_size=2') });
  assert.equal(withDeleted.pagination.total, 3, 'includeDeleted=true 时 total 跟着长');

  const outOfRange = await adminTemplates({ pool, query: new URLSearchParams('page=5&page_size=10') });
  assert.deepEqual(outOfRange.items, []);
  assert.deepEqual(outOfRange.pagination, { page: 5, page_size: 10, total: 2, total_pages: 1 });

  // ⚠ 越界页不再跑主查询 ⇒ 取列表 SQL 必须按 ORDER BY 挑，不能拿 `.at(-1)`（那是 COUNT）。
  const listQuery = pool.queries.filter((q) => /ORDER BY kind, name, id/.test(q.sql)).at(-1);
  assert.ok(listQuery, '必须发过一条带 ORDER BY 的列表查询');
  assert.match(listQuery.sql, /ORDER BY kind, name, id/, '稳定全序（id 兜底）');
});

test('#1213 admin macro-templates：第 2 页拿到真实第二页结果（不重不漏、total 不变）', async () => {
  const pool = new TemplatesPool([tplRow('t1'), tplRow('t2'), tplRow('t3'), tplRow('t4'), tplRow('t5')]);
  const p1 = await adminTemplates({ pool, query: new URLSearchParams('page=1&page_size=2') });
  const p2 = await adminTemplates({ pool, query: new URLSearchParams('page=2&page_size=2') });
  const p3 = await adminTemplates({ pool, query: new URLSearchParams('page=3&page_size=2') });
  assert.deepEqual(p1.items.map((t) => t.id), ['t1', 't2']);
  assert.deepEqual(p2.items.map((t) => t.id), ['t3', 't4'], '第 2 页必须是真实的后两条，不是重复的首页');
  assert.deepEqual(p3.items.map((t) => t.id), ['t5']);
  for (const [page, out] of [[1, p1], [2, p2], [3, p3]]) {
    assert.deepEqual(out.pagination, { page, page_size: 2, total: 5, total_pages: 3 });
  }
  assert.equal(new Set([...p1.items, ...p2.items, ...p3.items].map((t) => t.id)).size, 5, '三页并集 = 全量、不重不漏');
});

test('#1213 admin macro-templates：超大 page（1e15）⇒ 空 items + 真实元数据，且不跑主查询', async () => {
  const pool = new TemplatesPool([tplRow('t1'), tplRow('t2')]);
  const out = await adminTemplates({ pool, query: new URLSearchParams('page=1000000000000000&page_size=10') });
  assert.deepEqual(out.items, []);
  assert.deepEqual(out.pagination, { page: 1000000000000000, page_size: 10, total: 2, total_pages: 1 });
  assert.deepEqual(pool.queries.filter((q) => /ORDER BY kind, name, id/.test(q.sql)), [],
    '越界页不得跑主查询（否则 OFFSET 超出 PG 可表示范围）');
});

// ── ④ 管理台会话列表（页码式）─────────────────────────────────────────────────

function chatRow(id, { updatedAt = '2026-01-01T00:00:00.000Z', cwd = '~/projects/proj-a', title = 't', status = 'active' } = {}) {
  return {
    id, user_id: 'u-alice', project_id: null, cwd, title, title_source: 'auto',
    last_seq: 1, origin: 'human', status,
    created_at: new Date(updatedAt), updated_at: new Date(updatedAt),
    active_run_id: null, message_count: 3,
  };
}

class SessionsPool {
  constructor(chat) { this.chat = chat; this.queries = []; }

  async query(sql, params = []) {
    const s = String(sql);
    this.queries.push({ sql: s, params });
    if (/INSERT INTO audit_log/.test(s)) return { rows: [], rowCount: 1 };
    if (/FROM users WHERE fde_name = \$1/.test(s)) {
      return { rows: params[0] === 'alice' ? [{ id: 'u-alice', fde_name: 'alice', status: 'active' }] : [] };
    }
    assert.match(s, /FROM chat_sessions s/, `意外的 SQL：${s.slice(0, 60)}`);
    let rows = [...this.chat].filter((c) => c.user_id === params[0]);
    if (/AND status = 'active'/.test(s)) rows = rows.filter((c) => c.status === 'active');
    const mCwd = / AND cwd = \$(\d+)/.exec(s);
    if (mCwd) rows = rows.filter((c) => c.cwd === arg(params, mCwd));
    const mQ = /ILIKE \$(\d+)/.exec(s);
    if (mQ) {
      const needle = String(arg(params, mQ)).replace(/^%|%$/g, '').replace(/\\(.)/g, '$1').toLowerCase();
      rows = rows.filter((c) => String(c.title).toLowerCase().includes(needle)
        || String(c.cwd).toLowerCase().includes(needle));
    }
    const mCursor = /\(s\.updated_at, s\.id\) < \(\$(\d+), \$(\d+)\)/.exec(s);
    if (mCursor) {
      const tu = String(arg(params, mCursor, 1));
      const tid = String(arg(params, mCursor, 2));
      rows = rows.filter((c) => String(c.updated_at.toISOString()) < tu
        || (String(c.updated_at.toISOString()) === tu && String(c.id) < tid));
    }
    if (/SELECT COUNT\(\*\)::int AS total/.test(s)) return { rows: [{ total: rows.length }] };
    rows.sort((a, b) => (b.updated_at - a.updated_at) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    return { rows: slicePage(rows, s, params) };
  }
}

test('#1213 listSessionsPaged：翻页并集 = 全量、不重不漏；越界页空 items + 真实元数据', async () => {
  const chat = [
    chatRow('s5', { updatedAt: '2026-01-05T00:00:00.000Z' }),
    chatRow('s4', { updatedAt: '2026-01-04T00:00:00.000Z' }),
    chatRow('s3', { updatedAt: '2026-01-03T00:00:00.000Z', status: 'archived' }),
    chatRow('s2', { updatedAt: '2026-01-02T00:00:00.000Z' }),
    chatRow('s1', { updatedAt: '2026-01-01T00:00:00.000Z' }),
  ];
  const pool = new SessionsPool(chat);
  const p1 = await listSessionsPaged(pool, { userId: 'u-alice', page: 1, page_size: 2 });
  const p2 = await listSessionsPaged(pool, { userId: 'u-alice', page: 2, page_size: 2 });
  assert.deepEqual(p1.items.map((i) => i.id), ['s5', 's4']);
  assert.deepEqual(p1.pagination, { page: 1, page_size: 2, total: 4, total_pages: 2 },
    '默认只数 active（归档那条不进 total）');
  assert.deepEqual(p2.items.map((i) => i.id), ['s2', 's1']);
  assert.deepEqual([...p1.items, ...p2.items].map((i) => i.id), ['s5', 's4', 's2', 's1'],
    '两页并集 = 全量、不重不漏');
  assert.equal(p1.items[0].message_count, 3, '消息数口径不变');

  const outOfRange = await listSessionsPaged(pool, { userId: 'u-alice', page: 7, page_size: 10 });
  assert.deepEqual(outOfRange.items, []);
  assert.deepEqual(outOfRange.pagination, { page: 7, page_size: 10, total: 4, total_pages: 1 });

  const listQuery = pool.queries.filter((q) => /OFFSET \$/.test(q.sql)).at(-1);
  assert.ok(listQuery, '必须发一条带 OFFSET 的列表查询');
  assert.match(listQuery.sql, /ORDER BY s\.updated_at DESC, s\.id DESC/, '稳定全序 ORDER BY');
  assert.match(listQuery.sql, /LIMIT \$\d+ OFFSET \$\d+/, 'LIMIT/OFFSET 必须是参数占位');
});

test('#1213 listSessionsPaged：cwd / q / includeArchived 过滤保留，COUNT 与主查询同 WHERE', async () => {
  const pool = new SessionsPool([
    chatRow('s3', { cwd: '~/projects/proj-a', title: 'alpha', updatedAt: '2026-01-03T00:00:00.000Z' }),
    chatRow('s2', { cwd: '~/projects/proj-b', title: 'beta', updatedAt: '2026-01-02T00:00:00.000Z', status: 'archived' }),
    chatRow('s1', { cwd: '~/projects/proj-a', title: 'gamma', updatedAt: '2026-01-01T00:00:00.000Z' }),
  ]);
  const byCwd = await listSessionsPaged(pool, { userId: 'u-alice', cwd: '~/projects/proj-a', page_size: 10 });
  assert.deepEqual(byCwd.items.map((i) => i.id), ['s3', 's1']);
  assert.equal(byCwd.pagination.total, 2, 'COUNT 必须同 WHERE（cwd 过滤也作用在 COUNT 上）');

  const byQ = await listSessionsPaged(pool, { userId: 'u-alice', q: 'beta', includeArchived: true, page_size: 10 });
  assert.deepEqual(byQ.items.map((i) => i.id), ['s2']);

  const archived = await listSessionsPaged(pool, { userId: 'u-alice', includeArchived: true, page_size: 10 });
  assert.equal(archived.pagination.total, 3, 'includeArchived=true ⇒ 归档那条也计入');

  // 超长 q 仍 400（口径照旧）
  await assert.rejects(
    () => listSessionsPaged(pool, { userId: 'u-alice', q: 'x'.repeat(101) }),
    (e) => e.code === 'validation_failed' && e.httpStatus === 400,
  );
});

test('#1213 listSessionsPaged：page 非法 ⇒ 1；page_size 默认 10 / 上限 100', async () => {
  const pool = new SessionsPool([chatRow('s1')]);
  const dflt = await listSessionsPaged(pool, { userId: 'u-alice', page: 'abc', page_size: 'zzz' });
  assert.deepEqual(dflt.pagination, { page: 1, page_size: 10, total: 1, total_pages: 1 });
  const big = await listSessionsPaged(pool, { userId: 'u-alice', page_size: 999 });
  assert.equal(big.pagination.page_size, 100);
});

test('#1213 listSessionsPaged：超大 page（1e15）⇒ 空 items + 真实元数据，且不跑主查询', async () => {
  const pool = new SessionsPool([chatRow('s2'), chatRow('s1')]);
  const out = await listSessionsPaged(pool, { userId: 'u-alice', page: 1000000000000000, page_size: 10 });
  assert.deepEqual(out.items, []);
  assert.deepEqual(out.pagination, { page: 1000000000000000, page_size: 10, total: 2, total_pages: 1 });
  assert.deepEqual(pool.queries.filter((q) => /OFFSET \$/.test(q.sql)), [],
    '越界页不得跑主查询（否则 OFFSET 超出 PG 可表示范围）');

  // total = 0 且 page = 1 ⇒ 同样不跑主查询。
  const emptyPool = new SessionsPool([]);
  const empty = await listSessionsPaged(emptyPool, { userId: 'u-alice', page: 1, page_size: 10 });
  assert.deepEqual(empty.items, []);
  assert.deepEqual(empty.pagination, { page: 1, page_size: 10, total: 0, total_pages: 0 });
  assert.deepEqual(emptyPool.queries.filter((q) => /OFFSET \$/.test(q.sql)), [], 'total=0 不得白扫主查询');
});

test('#1213 用户面 listSessions 仍是游标式（GET /api/sessions 形状不改）', async () => {
  const pool = new SessionsPool([
    chatRow('s2', { updatedAt: '2026-01-02T00:00:00.000Z' }),
    chatRow('s1', { updatedAt: '2026-01-01T00:00:00.000Z' }),
  ]);
  const res = await listSessions(pool, { userId: 'u-alice', limit: 1 });
  assert.ok('next_cursor' in res, '用户面仍回 next_cursor');
  assert.ok(!('pagination' in res), '用户面不得冒出 pagination 键');
  assert.equal(res.items.length, 1);
  assert.ok(res.next_cursor, '还有下一页 ⇒ 游标非空');
});

// ── ⑤ GET /api/admin/fdes/:fdeName/sessions ──────────────────────────────────

test('#1213 管理台会话列表：返回 { items, pagination }（无 next_cursor），筛选透传', async () => {
  const pool = new SessionsPool([
    chatRow('s3', { cwd: '~/projects/proj-a', updatedAt: '2026-01-03T00:00:00.000Z' }),
    chatRow('s2', { cwd: '~/projects/proj-b', updatedAt: '2026-01-02T00:00:00.000Z' }),
    chatRow('s1', { cwd: '~/projects/proj-a', updatedAt: '2026-01-01T00:00:00.000Z' }),
  ]);

  const res = await listFdeSessions({
    pool,
    fdeName: 'alice',
    actorId: 'u-admin',
    query: new URLSearchParams('page=1&page_size=2'),
    log: { warn() {} },
  });
  assert.deepEqual(res.items.map((i) => i.id), ['s3', 's2']);
  assert.deepEqual(res.pagination, { page: 1, page_size: 2, total: 3, total_pages: 2 });
  assert.ok(!('next_cursor' in res), '管理台端点不再回 next_cursor');

  const second = await listFdeSessions({
    pool,
    fdeName: 'alice',
    actorId: 'u-admin',
    query: new URLSearchParams('page=2&page_size=1&cwd=~/projects/proj-a'),
    log: { warn() {} },
  });
  assert.deepEqual(second.items.map((i) => i.id), ['s1'], 'cwd 过滤保留 + 第二页');
  assert.deepEqual(second.pagination, { page: 2, page_size: 1, total: 2, total_pages: 2 },
    'total 也跟着 cwd 筛选（2 条，不是 3 条全量）');

  const auditWrites = pool.queries.filter((q) => /INSERT INTO audit_log/.test(q.sql));
  assert.equal(auditWrites.length, 2, '两次成功读取各记一行 admin.fde_sessions_listed');
});
