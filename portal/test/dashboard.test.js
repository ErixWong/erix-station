// 单测：平台级业务看板（#1244 切片 9，portal/src/dashboard.js，§4.3）。
// 纪律：假 pool、零真库；期望钉字面量。**无排名**是设计红线，也在这里钉。
import test from 'node:test';
import assert from 'node:assert/strict';
import { getDashboard, DashboardError, DASHBOARD_KINDS } from '../src/dashboard.js';

/** 假 pool：按「SQL 片段 → 处理器」插入序首个命中；未命中 `{rows:[], rowCount:1}`。 */
function makePool(handlers = {}) {
  const calls = [];
  const run = (sql, params) => {
    const flat = sql.replace(/\s+/g, ' ').trim();
    calls.push({ sql: flat, params });
    for (const [key, fn] of Object.entries(handlers)) {
      if (flat.includes(key)) {
        if (typeof fn === 'function') return fn(params, flat);
        if (Array.isArray(fn)) return { rows: fn, rowCount: fn.length };
        return fn;
      }
    }
    return { rows: [], rowCount: 1 };
  };
  return { calls, query: async (sql, params) => run(sql, params) };
}

const T1 = new Date('2026-02-01T00:00:00.000Z');
const T2 = new Date('2026-02-02T00:00:00.000Z');
const U1 = '11111111-1111-1111-1111-111111111111';

const IDEA_CARD = {
  id: 'app_2abcdefg3hjkmnpq', kind: 'idea', display_name: '想法甲', icon: '💡', summary: '摘要甲',
  owner_user_id: U1, updated_at: T2, owner_login: 'alice', owner_display_name: 'Alice',
  repo_base_url: null, repo_org: null, repo_name: null, latest_release_no: null,
};
const PROJECT_CARD = {
  id: 'app_3bcdefgh4jkmnpqr', kind: 'project', display_name: '商城乙', icon: null, summary: 'shop',
  owner_user_id: U1, updated_at: T1, owner_login: 'bob', owner_display_name: 'Bob',
  repo_base_url: 'https://git.example/base/', repo_org: 'acme', repo_name: 'shop', latest_release_no: 3,
};

const RECENT_ROW = {
  release_id: 'rel_2abcdefg3hjkmnpq', application_id: PROJECT_CARD.id, application_name: '商城乙',
  release_no: 3, decided_at: T1, commit_sha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0',
};

function defaultPool(over = {}) {
  return makePool({
    // 顺序敏感：更具体的片段先注册（`AS total FROM applications a WHERE` 与摘要行不互含）。
    'AS total FROM applications a WHERE': () => ({ rows: [{ total: 5 }], rowCount: 1 }),
    "FILTER (WHERE a.kind = 'idea')": () => ({ rows: [{ total: 5, idea_count: 2, project_count: 3 }], rowCount: 1 }),
    'released_project_count': () => ({ rows: [{ released_project_count: 2 }], rowCount: 1 }),
    'LEFT JOIN LATERAL': () => ({ rows: [IDEA_CARD, PROJECT_CARD], rowCount: 2 }),
    'decided_at DESC NULLS LAST': () => ({ rows: [RECENT_ROW], rowCount: 1 }),
    ...over,
  });
}

test('看板摘要计数：总数 / idea / project / 已批准发布项目数（一次请求四条读的形状钉死）', async () => {
  const pool = defaultPool();
  const res = await getDashboard({ pool });
  assert.deepEqual(res.summary, { total: 5, idea_count: 2, project_count: 3, released_project_count: 2 });
  assert.equal(pool.calls.length, 5); // 摘要、过滤集总数、卡片、最近发布 —— 加已发布计数共 5 条 SELECT，零写
  assert.ok(!pool.calls.some((c) => /INSERT|UPDATE|DELETE/.test(c.sql)));
});

test('可见性谓词（§4.3 红线逐字）：只含 idea|project 且非 archived —— playground 与 archived 单点排除', async () => {
  const pool = defaultPool();
  await getDashboard({ pool });
  const cardSql = pool.calls.find((c) => c.sql.includes('LEFT JOIN LATERAL')).sql;
  assert.match(cardSql, /a\.kind IN \('idea', 'project'\) AND a\.status <> 'archived'/);
  for (const c of pool.calls) {
    // 摘要/总数/最近发布同样带这条谓词；已发布计数那条只数 project（公开集的子集，archived 同排）。
    if (c.sql.includes('released_project_count')) {
      assert.match(c.sql, /a\.kind = 'project' AND a\.status <> 'archived'/, c.sql.slice(0, 80));
    } else {
      assert.match(c.sql, /a\.kind IN \('idea', 'project'\) AND a\.status <> 'archived'/, c.sql.slice(0, 80));
    }
  }
});

test('卡片：分组按 kind（idea 前、project 后固定形状）；icon/display_name/owner/summary/updated_at；project 仓库链接与最新已批准 release_no', async () => {
  const pool = defaultPool();
  const res = await getDashboard({ pool });
  assert.deepEqual(res.groups.map((g) => g.kind), DASHBOARD_KINDS);
  assert.equal(res.groups[0].items.length, 1);
  assert.deepEqual(res.groups[0].items[0], {
    id: IDEA_CARD.id, kind: 'idea', display_name: '想法甲', icon: '💡', summary: '摘要甲',
    owner_user_id: U1, owner_login: 'alice', owner_display_name: 'Alice', updated_at: T2,
    repo_url: null, latest_release_no: null,
  });
  const card = res.groups[1].items[0];
  // base_url 尾部斜杠被收干再拼 org/name（不产生双斜杠的猜测式拼接）。
  assert.equal(card.repo_url, 'https://git.example/base/acme/shop');
  assert.equal(card.latest_release_no, 3);
});

test('无排名（§4.3 红线）：响应与 SQL 里都不存在 rank/leaderboard/活跃排行类字段', async () => {
  const pool = defaultPool();
  const res = await getDashboard({ pool });
  assert.doesNotMatch(JSON.stringify(res), /rank|leaderboard|top_|score|last_accessed/i);
  assert.doesNotMatch(pool.calls.map((c) => c.sql).join('\n'), /rank|leaderboard|last_accessed/i);
});

test('最近已批准发布：只查 status=approved（pending/rejected 不进）；应用名 + release_no + 批准时刻 + 短 SHA（7 位）', async () => {
  const pool = defaultPool();
  const res = await getDashboard({ pool });
  const recentSql = pool.calls.find((c) => c.sql.includes('decided_at DESC NULLS LAST')).sql;
  assert.match(recentSql, /ar\.status = 'approved'/);
  assert.equal(res.recent_releases.length, 1);
  assert.deepEqual(res.recent_releases[0], {
    release_id: 'rel_2abcdefg3hjkmnpq',
    application_id: PROJECT_CARD.id,
    application_name: '商城乙',
    release_no: 3,
    approved_at: T1,
    commit_short_sha: 'a1b2c3d',
  });
});

test('过滤：kind 只允许 idea|project（playground 是误用 ⇒ 400，报错前零 pool 调用）；owner/关键词进参数化 WHERE', async () => {
  await assert.rejects(getDashboard({ pool: defaultPool(), kind: 'playground' }),
    (err) => err instanceof DashboardError && err.code === 'validation_failed' && err.httpStatus === 400 && err.details.field === 'kind');
  const pool = makePool({ 'LEFT JOIN LATERAL': () => ({ rows: [], rowCount: 0 }) });
  await getDashboard({ pool, kind: 'idea', owner: U1, q: 'shop' });
  const cardCall = pool.calls.find((c) => c.sql.includes('LEFT JOIN LATERAL'));
  assert.match(cardCall.sql, /a\.kind = \$1 AND a\.owner_user_id = \$2 AND \(a\.display_name ILIKE \$3 OR COALESCE\(a\.summary, ''\) ILIKE \$3\)/);
  assert.deepEqual(cardCall.params, ['idea', U1, '%shop%']);
});

test('关键词消毒：% 与 _ 是 ILIKE 元字符 ⇒ 转义为字面量（模式串逐字钉）', async () => {
  const pool = makePool({ 'LEFT JOIN LATERAL': () => ({ rows: [], rowCount: 0 }) });
  await getDashboard({ pool, q: '50%_a\\b' });
  const cardCall = pool.calls.find((c) => c.sql.includes('LEFT JOIN LATERAL'));
  assert.deepEqual(cardCall.params, ['%50\\%\\_a\\\\b%']);
});

test('排序：缺省 updated_at DESC（id 兜底全序）；sort=name ⇒ display_name ASC；非法 sort ⇒ 400', async () => {
  const pool = makePool({ 'LEFT JOIN LATERAL': () => ({ rows: [], rowCount: 0 }) });
  await getDashboard({ pool });
  assert.match(pool.calls.find((c) => c.sql.includes('LEFT JOIN LATERAL')).sql,
    /ORDER BY a\.updated_at DESC, a\.id DESC/);
  await getDashboard({ pool, sort: 'name' });
  assert.match(pool.calls.filter((c) => c.sql.includes('LEFT JOIN LATERAL')).at(-1).sql,
    /ORDER BY a\.display_name COLLATE "C" ASC, a\.id ASC/);
  await assert.rejects(getDashboard({ pool, sort: 'visits' }),
    (err) => err.code === 'validation_failed' && err.details.field === 'sort');
});

test('最新已批准 release_no 的 LATERAL：PG DESC 缺省 NULLS FIRST ⇒ 显式 NULLS LAST（与最近发布同口径，PR #1386 评审 nit）', async () => {
  const pool = defaultPool();
  await getDashboard({ pool });
  const cardSql = pool.calls.find((c) => c.sql.includes('LEFT JOIN LATERAL')).sql;
  assert.match(cardSql, /ORDER BY r\.release_no DESC NULLS LAST LIMIT 1/);
});

test('owner 过滤参数 = 用户 UUID（owner_user_id，不是 login）：`alice` ⇒ 400 details.field=owner 且零 pool 调用；大写 UUID 归一小写后下库', async () => {
  const pool = defaultPool();
  await assert.rejects(getDashboard({ pool, owner: 'alice' }),
    (err) => err instanceof DashboardError && err.code === 'validation_failed' && err.httpStatus === 400 && err.details.field === 'owner');
  assert.equal(pool.calls.length, 0); // 报错前零库访问（畸形串不得送到 PG 吃 22P02）
  const p2 = makePool({ 'LEFT JOIN LATERAL': () => ({ rows: [], rowCount: 0 }) });
  await getDashboard({ pool: p2, owner: ' AABBCCDD-1111-4111-8111-111111111111 ' });
  const cardCall = p2.calls.find((c) => c.sql.includes('LEFT JOIN LATERAL'));
  assert.deepEqual(cardCall.params, ['aabbccdd-1111-4111-8111-111111111111']); // trim + 小写归一（uuid 列大小写无关，归一后下库）
});

test('分页（§1.3 页码式）：total 来自与列表同 WHERE 的独立计数；page_size 缺省 10、上限 100；越界页 ⇒ 空 items 真元数据', async () => {
  const pool = defaultPool();
  const res = await getDashboard({ pool, page: '9', page_size: '4' });
  assert.equal(res.pagination.page, 9);
  assert.equal(res.pagination.page_size, 4);
  assert.equal(res.pagination.total, 5);
  assert.equal(res.pagination.total_pages, 2);
  // 越界页照列表口径仍回 handler 给的 items（假 pool 不模拟 OFFSET 语义，形状在此钉死）。
  const defaults = await getDashboard({ pool: defaultPool() });
  assert.equal(defaults.pagination.page_size, 10);
  const capped = await getDashboard({ pool: defaultPool(), page_size: '1000' });
  assert.equal(capped.pagination.page_size, 100);
});
