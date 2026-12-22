// issue #1213（后端）：`listUsers` **页码式**服务端分页（`page/page_size` + `pagination` DTO）+ `listAdminFdes`。
//
// 隔离约定（docs/testing.md §2.1）：注入 fake pool，零真 DB。
// fake 的红线：**按 SQL 说的做**——筛选/排序/页长/偏移都从 SQL 里的 `$n` 位与字面谓词读出来，
// 而不是让产品去调 fake 的私有方法。这样「删掉 ILIKE 谓词」「COUNT 与主查询 WHERE 不一致」
// 「OFFSET 少减 1」「LIMIT 用成 page」这类变异会被本文件直接抓死。
import test from 'node:test';
import assert from 'node:assert/strict';

import { listUsers, listAdminFdes, paginationOf, AdminError } from '../src/admin.js';

const mkId = (n) => `1213f000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const mkAt = (n) => new Date(Date.UTC(2026, 0, 1, 0, 0, n));

/** 建 N 个用户（created_at 递增，login 递增）。 */
function makeUsers(n) {
  return Array.from({ length: n }, (_, k) => {
    const i = k + 1;
    return {
      id: mkId(i),
      login: `user${String(i).padStart(3, '0')}`,
      display_name: `User ${i}`,
      fde_name: `fde${String(i).padStart(3, '0')}`,
      created_at: mkAt(i),
    };
  });
}

const msOf = (v) => (v instanceof Date ? v.getTime() : Date.parse(v));

class UsersPool {
  constructor(users) {
    this.users = users;
    this.statements = [];
  }

  /** 按 SQL 里的 ILIKE 谓词筛行（没有谓词就不筛）——fake 只照 SQL 做。 */
  #filter(text, params) {
    let rows = this.users.map((u) => ({
      id: u.id, login: u.login, display_name: u.display_name ?? null,
      email: null, role: 'fde', fde_name: u.fde_name ?? null,
      auth_source: 'local', status: 'active',
      created_at: u.created_at, last_activity_at: null, last_login_at: null,
    }));
    const qm = text.match(/users\.login ILIKE \$(\d+)/);
    if (qm) {
      const like = String(params[Number(qm[1]) - 1]);
      // 与 SQL 的 `ESCAPE '\'` 同义：先剥掉首尾的通配 `%`，再把 `\<c>` 还原成字面 `<c>`。
      // （不还原的话，带 `%` / `_` 的搜索词永远匹配不到任何行，fake 就失去了区分能力。）
      let kw = like.replace(/^%/, '').replace(/%$/, '');
      if (/ESCAPE '\\'/.test(text)) kw = kw.replace(/\\([\\%_])/g, (_, c) => c);
      kw = kw.toLowerCase();
      rows = rows.filter((r) => [r.login, r.display_name, r.fde_name]
        .some((v) => typeof v === 'string' && v.toLowerCase().includes(kw)));
    }
    return rows;
  }

  async query(sql, params = []) {
    const text = String(sql);
    this.statements.push({ sql: text, params });

    // `listAdminFdes`：最小投影 + fde_name 非空 + fde_name/login 升序。
    if (/SELECT users\.fde_name, users\.login/.test(text)) {
      const rows = this.users
        .filter((u) => typeof u.fde_name === 'string' && u.fde_name !== '')
        .map((u) => ({ fde_name: u.fde_name, login: u.login }))
        .sort((a, b) => (a.fde_name === b.fde_name
          ? (a.login < b.login ? -1 : a.login > b.login ? 1 : 0)
          : (a.fde_name < b.fde_name ? -1 : 1)));
      return { rows };
    }

    // `listUsers` 的 `COUNT(*)`：与主查询同一套 WHERE，只是没有 ORDER BY。
    if (/SELECT COUNT\(\*\)::int AS total/.test(text)) {
      return { rows: [{ total: this.#filter(text, params).length }] };
    }

    // `listUsers` 主查询（带 ORDER BY users.created_at）；漂移体检的 join 查询没有这段，不会误命中。
    if (/FROM users/.test(text) && /ORDER BY users\.created_at/.test(text)) {
      let rows = this.#filter(text, params);
      rows.sort((a, b) => {
        const ta = msOf(a.created_at);
        const tb = msOf(b.created_at);
        if (ta !== tb) return ta - tb;
        if (a.login !== b.login) return a.login < b.login ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      const lm = text.match(/LIMIT \$(\d+)/);
      const om = text.match(/OFFSET \$(\d+)/);
      const limit = lm ? Number(params[Number(lm[1]) - 1]) : rows.length;
      const offset = om ? Number(params[Number(om[1]) - 1]) : 0;
      rows = rows.slice(offset, offset + limit);
      return { rows };
    }

    return { rows: [] };
  }
}

test('#1213 listUsers：按 page/page_size 逐页翻到底的并集 = 全量、有序、不重不漏', async () => {
  const users = makeUsers(11);
  const pool = new UsersPool(users);
  const seen = [];
  let pages = 0;
  let lastMeta = null;
  for (let page = 1; page <= 20; page += 1) {
    const res = await listUsers(pool, { page, page_size: 3 });
    pages += 1;
    lastMeta = res.pagination;
    // 元数据逐页回显（每页都是同一份真实 total/total_pages，只有 page 变）。
    assert.deepEqual(res.pagination, { page, page_size: 3, total: 11, total_pages: 4 });
    seen.push(...res.items.map((x) => x.login));
    if (page >= res.pagination.total_pages) break;
    assert.equal(res.items.length, 3, '非末页必须满页');
  }
  assert.equal(pages, 4);
  assert.deepEqual(seen, users.map((u) => u.login), '并集必须等于全量且保持 created_at/login/id 升序');
  assert.equal(new Set(seen).size, seen.length, '不得重复');
  assert.equal(lastMeta.total_pages, 4);
});

test('#1213 listUsers：created_at 撞车时靠 (login, id) 兜底，同一时刻的行也不重不漏', async () => {
  const at = mkAt(1);
  const users = Array.from({ length: 5 }, (_, k) => ({
    id: mkId(k + 1), login: `u${k + 1}`, display_name: `U${k + 1}`,
    fde_name: `f${k + 1}`, created_at: at,
  }));
  const pool = new UsersPool(users);
  const seen = [];
  for (let page = 1; page <= 3; page += 1) {
    const res = await listUsers(pool, { page, page_size: 2 });
    assert.deepEqual(res.pagination, { page, page_size: 2, total: 5, total_pages: 3 });
    seen.push(...res.items.map((x) => x.login));
  }
  assert.deepEqual(seen, ['u1', 'u2', 'u3', 'u4', 'u5']);
});

test('#1213 listUsers：total_pages 逐边界（整除 / 非整除 / total=0 ⇒ 0 / 只有 1 页 ⇒ 1）', async () => {
  // 整除：10 条 / 每页 5 ⇒ 2 页（用 floor 会得 2 也过，所以同时断非整除）。
  const p10 = new UsersPool(makeUsers(10));
  assert.deepEqual((await listUsers(p10, { page: 1, page_size: 5 })).pagination,
    { page: 1, page_size: 5, total: 10, total_pages: 2 });
  // 非整除：11 条 / 每页 5 ⇒ 3 页（用 floor 会得 2 ⇒ 本断言红）。
  const p11 = new UsersPool(makeUsers(11));
  assert.deepEqual((await listUsers(p11, { page: 1, page_size: 5 })).pagination,
    { page: 1, page_size: 5, total: 11, total_pages: 3 });
  // total = 0 ⇒ total_pages 必须是 0（不是 1）。
  const p0 = new UsersPool([]);
  const empty = await listUsers(p0, { page: 1, page_size: 10 });
  assert.deepEqual(empty.items, []);
  assert.deepEqual(empty.pagination, { page: 1, page_size: 10, total: 0, total_pages: 0 });
  // 只有 1 页 ⇒ 1。
  const p3 = new UsersPool(makeUsers(3));
  assert.deepEqual((await listUsers(p3, { page: 1, page_size: 10 })).pagination,
    { page: 1, page_size: 10, total: 3, total_pages: 1 });
});

test('#1213 listUsers：越界页（page > total_pages）⇒ 空 items + 真实分页元数据（不夹回、不报错）', async () => {
  const pool = new UsersPool(makeUsers(11));
  const res = await listUsers(pool, { page: 9, page_size: 5 });
  assert.deepEqual(res.items, []);
  assert.deepEqual(res.pagination, { page: 9, page_size: 5, total: 11, total_pages: 3 },
    'page 必须原样回显请求的生效值，元数据必须是真实的 total/total_pages');
  // total = 0 时的越界页同样不报错。
  const none = await listUsers(new UsersPool([]), { page: 2, page_size: 10 });
  assert.deepEqual(none.items, []);
  assert.deepEqual(none.pagination, { page: 2, page_size: 10, total: 0, total_pages: 0 });
});

test('#1213 listUsers：超大 page（1e15）⇒ 空 items + 真实元数据，且不跑主查询（只发 COUNT）', async () => {
  const pool = new UsersPool(makeUsers(11));
  const res = await listUsers(pool, { page: 1000000000000000, page_size: 10 });
  assert.deepEqual(res.items, []);
  assert.deepEqual(res.pagination, { page: 1000000000000000, page_size: 10, total: 11, total_pages: 2 });
  assert.deepEqual(
    pool.statements.map((s) => (/SELECT COUNT\(\*\)::int AS total/.test(s.sql) ? 'count' : 'main')),
    ['count'],
    '极大 page 不得发主查询（OFFSET 会超出 PostgreSQL 可表示范围而报 DB 错）',
  );

  // total = 0 且 page = 1 ⇒ 同样不跑主查询（返回空 + total_pages: 0）。
  const emptyPool = new UsersPool([]);
  const empty = await listUsers(emptyPool, { page: 1, page_size: 10 });
  assert.deepEqual(empty.items, []);
  assert.deepEqual(empty.pagination, { page: 1, page_size: 10, total: 0, total_pages: 0 });
  assert.deepEqual(
    emptyPool.statements.map((s) => (/SELECT COUNT\(\*\)::int AS total/.test(s.sql) ? 'count' : 'main')),
    ['count'],
    'total=0 不得再跑主查询（白扫）',
  );
});

test('#1213 listUsers：page_size 缺省 10、上限 100、非法回落 10；page 缺省 1、非法回落 1', async () => {
  const pool = new UsersPool(makeUsers(150));

  // 缺省：不传参数 ⇒ page=1 / page_size=10。
  const def = await listUsers(pool);
  assert.equal(def.items.length, 10);
  assert.deepEqual(def.pagination, { page: 1, page_size: 10, total: 150, total_pages: 15 });

  // 上限 100：请求 500 ⇒ 夹到 100（响应里能看出来）。
  const capped = await listUsers(pool, { page_size: 500 });
  assert.equal(capped.items.length, 100);
  assert.equal(capped.pagination.page_size, 100);
  assert.equal(capped.pagination.total_pages, 2);

  // 非法 page_size（非数字 / 0 / 负数）⇒ 回落 10；负数不得被夹成 1。
  for (const bad of ['abc', 0, -1, '-1', null, undefined, Number.NaN, 0.5]) {
    const res = await listUsers(pool, { page_size: bad });
    assert.equal(res.pagination.page_size, 10, `page_size=${String(bad)} 必须回落 10`);
    assert.equal(res.items.length, 10);
  }
  // 小数向下取整后是合法页长（2.7 ⇒ 2）。
  assert.equal((await listUsers(pool, { page_size: 2.7 })).pagination.page_size, 2);
  assert.equal((await listUsers(pool, { page_size: '2.7' })).pagination.page_size, 2);

  // 非法 page（非数字 / 0 / 负数）⇒ 回落 1。
  for (const bad of ['abc', 0, -1, '-1', null, undefined, Number.NaN]) {
    const res = await listUsers(pool, { page: bad, page_size: 5 });
    assert.equal(res.pagination.page, 1, `page=${String(bad)} 必须回落 1`);
    assert.deepEqual(res.items.map((x) => x.login), ['user001', 'user002', 'user003', 'user004', 'user005']);
  }
  // 字符串数字照常生效（query 参数就是字符串）。
  const str = await listUsers(pool, { page: '2', page_size: '5' });
  assert.equal(str.pagination.page, 2);
  assert.equal(str.pagination.page_size, 5);
  assert.deepEqual(str.items.map((x) => x.login), ['user006', 'user007', 'user008', 'user009', 'user010']);
});

test('#1213 listUsers：q 对 login/display_name/fde_name 做大小写无关子串匹配；空/纯空白视为未给', async () => {
  const users = [
    { id: mkId(1), login: 'alice', display_name: 'Alice Wang', fde_name: 'seat-a', created_at: mkAt(1) },
    { id: mkId(2), login: 'bob', display_name: 'Bob Li', fde_name: 'seat-b', created_at: mkAt(2) },
    { id: mkId(3), login: 'carol', display_name: 'Carol', fde_name: null, created_at: mkAt(3) },
  ];
  const pool = new UsersPool(users);

  const alice = await listUsers(pool, { q: 'ALICE' });
  assert.deepEqual(alice.items.map((x) => x.login), ['alice'], 'login 大小写无关');
  assert.deepEqual(alice.pagination, { page: 1, page_size: 10, total: 1, total_pages: 1 }, 'total 必须按筛选后计数');
  assert.deepEqual((await listUsers(pool, { q: 'bob li' })).items.map((x) => x.login), ['bob'], 'display_name 命中');
  assert.deepEqual((await listUsers(pool, { q: 'SEAT-B' })).items.map((x) => x.login), ['bob'], 'fde_name 命中');
  const none = await listUsers(pool, { q: 'zzz' });
  assert.deepEqual(none.items, []);
  assert.deepEqual(none.pagination, { page: 1, page_size: 10, total: 0, total_pages: 0 });
  // 空 / 纯空白 = 未给筛选（不得拼出 `ILIKE '%%'` 之类的空壳谓词，也不能漏掉 fde_name 为 null 的行）
  for (const blank of [null, undefined, '', '   ']) {
    const page = await listUsers(pool, { q: blank });
    assert.deepEqual(page.items.map((x) => x.login), ['alice', 'bob', 'carol']);
    assert.equal(page.pagination.total, 3, '空 q 的 total 是全量');
  }
  // 反向护栏：选了 q 时 SQL 里必须真有那个 ILIKE 谓词（不然上面几条永远绿）。
  const withQ = pool.statements.filter((s) => /ILIKE \$1/.test(s.sql));
  assert.ok(withQ.length >= 4, 'q 必须进 SQL 的 ILIKE 谓词');
  assert.deepEqual(withQ[0].params[0], '%ALICE%');
  // 筛选后的翻页也必须带上 q（第 2 页不能丢掉搜索词）。
  // ⚠ q='a' 命中 3 条 ⇒ 第 2 页真实存在（主查询会跑；越界页现在不再发主查询）。
  const flip = await listUsers(pool, { q: 'a', page: 2, page_size: 1 });
  assert.equal(flip.pagination.total, 3);
  const last = pool.statements.filter((s) => /ORDER BY users\.created_at/.test(s.sql)).at(-1);
  assert.equal(last.params[0], '%a%', '翻页请求必须继续带 q 的谓词参数');
  assert.equal(last.params.at(-1), 1, 'OFFSET = (page - 1) * page_size = 1');
});

test('#1213 listUsers：SQL 形状钉死（全序 ORDER BY / LIMIT+OFFSET 参数值 / COUNT 与主查询同 WHERE）', async () => {
  const pool = new UsersPool(makeUsers(30));
  const res = await listUsers(pool, { q: 'user', page: 3, page_size: 7 });
  const main = pool.statements.find((s) => /ORDER BY users\.created_at/.test(s.sql));
  const count = pool.statements.find((s) => /SELECT COUNT\(\*\)::int AS total/.test(s.sql));
  assert.ok(main, '必须真跑过主查询');
  assert.ok(count, '必须真跑过 COUNT 查询（total 不能靠拿 LIMIT 探针猜）');
  assert.ok(pool.statements.indexOf(count) < pool.statements.indexOf(main), 'COUNT 必须先于主查询跑');

  // 全序兜底位必须在。
  assert.match(main.sql, /ORDER BY users\.created_at ASC, users\.login ASC, users\.id ASC/);
  // LIMIT = page_size、OFFSET = (page - 1) * page_size（page=3, page_size=7 ⇒ 14）。
  assert.match(main.sql, /LIMIT \$\d+ OFFSET \$\d+/);
  const lm = main.sql.match(/LIMIT \$(\d+)/);
  const om = main.sql.match(/OFFSET \$(\d+)/);
  assert.equal(main.params[Number(lm[1]) - 1], 7, 'LIMIT 必须是 page_size');
  assert.equal(main.params[Number(om[1]) - 1], 14, 'OFFSET 必须是 (page - 1) * page_size');
  assert.equal(main.params.length, 3, 'q + page_size + offset：不得再塞 keyset/cursor 参数');

  // COUNT 与主查询同一套 WHERE（含 q 的 ILIKE 谓词与参数）。
  const whereOf = (sql) => {
    // ⚠ 不能用 `indexOf('WHERE')`：主查询的标量子查询里还有 `FROM fde_git_accounts a WHERE a.fde_id = …`。
    // 外层 WHERE 恒顶格缩进在行首（`\n      WHERE …`）。
    const m = sql.match(/\n\s*WHERE /);
    if (!m) return '';
    const rest = sql.slice(m.index);
    const j = rest.search(/ORDER BY/);
    return (j < 0 ? rest : rest.slice(0, j)).trim();
  };
  assert.equal(whereOf(count.sql), whereOf(main.sql), 'COUNT 与主查询的 WHERE 必须逐字一致');
  assert.equal(count.params.length, 1, 'COUNT 只拿 WHERE 的参数（不拿 LIMIT/OFFSET）');
  assert.deepEqual(count.params, [main.params[0]]);
  // 无 q 时两边都不该有 WHERE。
  const pool2 = new UsersPool(makeUsers(3));
  await listUsers(pool2, { page: 2, page_size: 2 });
  const main2 = pool2.statements.find((s) => /ORDER BY users\.created_at/.test(s.sql));
  const count2 = pool2.statements.find((s) => /SELECT COUNT\(\*\)::int AS total/.test(s.sql));
  assert.equal(whereOf(main2.sql), '', '无 q 时主查询不得带外层 WHERE');
  assert.equal(whereOf(count2.sql), '', '无 q 时 COUNT 不得带 WHERE');
  assert.deepEqual(count2.params, []);
  assert.equal(res.pagination.total, 30);
});

test('#1213 listUsers：q 的 LIKE 通配符按字面转义（ESCAPE）+ 超长 100 字符 ⇒ 400', async () => {
  const literal = '50%_a\\b';
  const pool = new UsersPool([
    { id: mkId(1), login: literal, display_name: 'pct', fde_name: 'seat-a', created_at: mkAt(1) },
    { id: mkId(2), login: 'other', display_name: 'Other', fde_name: 'seat-b', created_at: mkAt(2) },
    { id: mkId(3), login: '50xxa-b', display_name: 'nope', fde_name: 'seat-c', created_at: mkAt(3) },
  ]);
  const hit = await listUsers(pool, { q: literal });
  assert.deepEqual(hit.items.map((x) => x.login), [literal],
    '`%` / `_` / `\\` 必须按字面匹配（当通配就会多命中 50xxa-b）');
  assert.equal(hit.pagination.total, 1, 'total 也必须按字面计数');
  const main = pool.statements.find((s) => /ORDER BY users\.created_at/.test(s.sql));
  assert.ok(main, '必须真跑过主查询');
  assert.match(main.sql, /ESCAPE '\\'/, 'ILIKE 必须带 ESCAPE 反斜杠（否则转义符不生效）');
  assert.equal(main.params[0], '%50\\%\\_a\\\\b%', '`%` / `_` / `\\` 都必须被转义成字面量');
  await assert.rejects(
    () => listUsers(pool, { q: 'x'.repeat(101) }),
    (err) => {
      assert.ok(err instanceof AdminError);
      assert.equal(err.code, 'validation_failed');
      assert.equal(err.httpStatus, 400);
      assert.equal(err.details?.field, 'q');
      assert.equal(typeof err.en, 'string');
      return true;
    },
  );
  // 恰好 100 字符是合法的。
  const ok = await listUsers(pool, { q: 'x'.repeat(100) });
  assert.deepEqual(ok.items, []);
  assert.equal(ok.pagination.total, 0);
});

test('#1213 paginationOf：通用 DTO 辅助的四个字段与 total_pages 口径', () => {
  assert.deepEqual(paginationOf({ page: 1, pageSize: 10, total: 137 }),
    { page: 1, page_size: 10, total: 137, total_pages: 14 });
  assert.equal(paginationOf({ page: 1, pageSize: 5, total: 10 }).total_pages, 2, '整除');
  assert.equal(paginationOf({ page: 1, pageSize: 5, total: 11 }).total_pages, 3, '非整除向上取整');
  assert.equal(paginationOf({ page: 1, pageSize: 5, total: 0 }).total_pages, 0, 'total=0 ⇒ 0');
  assert.equal(paginationOf({ page: 1, pageSize: 5, total: 1 }).total_pages, 1, '只有 1 页 ⇒ 1');
  // page 原样回显（越界页不夹）。
  assert.equal(paginationOf({ page: 9, pageSize: 5, total: 11 }).page, 9);
});

test('#1213 listAdminFdes：只回 fde_name 非空用户，字段只有 fde_name/login，按 fde_name 升序', async () => {
  const pool = new UsersPool([
    { id: mkId(1), login: 'bob', display_name: 'Bob', fde_name: 'seat-z', created_at: mkAt(1), email: 'bob@x' },
    { id: mkId(2), login: 'alice', display_name: 'Alice', fde_name: 'seat-a', created_at: mkAt(2), email: 'a@x' },
    { id: mkId(3), login: 'ghost', display_name: 'Ghost', fde_name: null, created_at: mkAt(3) },
    { id: mkId(4), login: 'empty', display_name: 'Empty', fde_name: '', created_at: mkAt(4) },
  ]);
  const { items } = await listAdminFdes(pool);
  assert.deepEqual(items, [
    { fde_name: 'seat-a', login: 'alice' },
    { fde_name: 'seat-z', login: 'bob' },
  ]);
  for (const item of items) {
    assert.deepEqual(Object.keys(item).sort(), ['fde_name', 'login'], '最小投影：不得带回邮箱等运维字段');
  }
  const sql = pool.statements[0].sql;
  assert.match(sql, /users\.fde_name IS NOT NULL/);
  assert.match(sql, /ORDER BY users\.fde_name ASC/);
});
