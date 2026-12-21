// issue #1213 第一片（后端）：`listUsers` 服务端分页（keyset）+ `listAdminFdes`（FDE 下拉最小读面）。
//
// 隔离约定（docs/testing.md §2.1）：注入 fake pool，零真 DB。
// fake 的红线：**按 SQL 说的做**——筛选/游标/排序/页长都从 SQL 里的 `$n` 位与字面谓词读出来，
// 而不是让产品去调 fake 的私有方法。这样「把 ILIKE 谓词删掉」「把游标比较去掉」「把多取一行的探针
// 去掉」这类变异会被本文件直接抓死（判据落在产品 SQL 上，不落在 fake 上）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { listUsers, listAdminFdes, decodeUserCursor, AdminError } from '../src/admin.js';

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

    // `listUsers` 主查询（带 ORDER BY users.created_at）；漂移体检的 join 查询没有这段，不会误命中。
    if (/FROM users/.test(text) && /ORDER BY users\.created_at/.test(text)) {
      let rows = this.users.map((u) => ({
        id: u.id, login: u.login, display_name: u.display_name ?? null,
        email: null, role: 'fde', fde_name: u.fde_name ?? null,
        auth_source: 'local', status: 'active',
        created_at: u.created_at, last_activity_at: null, last_login_at: null,
      }));

      // q：SQL 里出现 `users.login ILIKE $n` 才筛（删掉谓词 ⇒ 这里也不筛 ⇒ 搜索用例红）。
      const qm = text.match(/users\.login ILIKE \$(\d+)/);
      if (qm) {
        const like = String(params[Number(qm[1]) - 1]);
        const kw = like.replace(/^%/, '').replace(/%$/, '').toLowerCase();
        rows = rows.filter((r) => [r.login, r.display_name, r.fde_name]
          .some((v) => typeof v === 'string' && v.toLowerCase().includes(kw)));
      }

      // keyset 游标：三个位从前到后是 (created_at, login, id)。
      const cm = text.match(/users\.id\) > \(\$(\d+)::timestamptz, \$(\d+)::text, \$(\d+)::uuid\)/);
      if (cm) {
        const at = Date.parse(String(params[Number(cm[1]) - 1]));
        const login = String(params[Number(cm[2]) - 1]);
        const id = String(params[Number(cm[3]) - 1]);
        rows = rows.filter((r) => {
          const t = msOf(r.created_at);
          if (t !== at) return t > at;
          if (r.login !== login) return r.login > login;
          return r.id > id;
        });
      }

      rows.sort((a, b) => {
        const ta = msOf(a.created_at);
        const tb = msOf(b.created_at);
        if (ta !== tb) return ta - tb;
        if (a.login !== b.login) return a.login < b.login ? -1 : 1;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });

      const lm = text.match(/LIMIT \$(\d+)/);
      if (lm) rows = rows.slice(0, Number(params[Number(lm[1]) - 1]));
      return { rows };
    }

    return { rows: [] };
  }
}

test('#1213 listUsers：逐页翻到底的并集 = 全量、有序、不重不漏（每页 3 条）', async () => {
  const users = makeUsers(11);
  const pool = new UsersPool(users);
  const seen = [];
  let cursor = null;
  let pages = 0;
  for (;;) {
    const page = await listUsers(pool, { limit: 3, cursor });
    pages += 1;
    seen.push(...page.items.map((x) => x.login));
    if (page.next_cursor === null) break;
    assert.equal(page.items.length, 3, '非末页必须满页');
    cursor = page.next_cursor;
    assert.ok(pages < 20, '翻页不收敛（游标没前进？）');
  }
  assert.equal(pages, 4);
  assert.deepEqual(seen, users.map((u) => u.login), '并集必须等于全量且保持 created_at/login 升序');
  assert.equal(new Set(seen).size, seen.length, '不得重复');
});

test('#1213 listUsers：created_at 撞车时靠 (login, id) 兜底，同一时刻的行也不重不漏', async () => {
  const at = mkAt(1);
  const users = Array.from({ length: 5 }, (_, k) => ({
    id: mkId(k + 1), login: `u${k + 1}`, display_name: `U${k + 1}`,
    fde_name: `f${k + 1}`, created_at: at,
  }));
  const pool = new UsersPool(users);
  const seen = [];
  let cursor = null;
  for (;;) {
    const page = await listUsers(pool, { limit: 2, cursor });
    seen.push(...page.items.map((x) => x.login));
    if (page.next_cursor === null) break;
    cursor = page.next_cursor;
  }
  assert.deepEqual(seen, ['u1', 'u2', 'u3', 'u4', 'u5']);
});

test('#1213 listUsers：不传参数 ⇒ 只回第一页（20 条）+ next_cursor（兼容面）', async () => {
  const pool = new UsersPool(makeUsers(25));
  const page = await listUsers(pool);
  assert.equal(page.items.length, 20);
  assert.ok(page.next_cursor, '长表第一页必须给 next_cursor');
  // 恰好 20 个用户时必须给 null（多取一行的探针，否则客户端会白发一次请求）。
  const exact = await listUsers(new UsersPool(makeUsers(20)));
  assert.equal(exact.items.length, 20);
  assert.equal(exact.next_cursor, null);
});

test('#1213 listUsers：limit 上限 100（请求 500 ⇒ 只回 100 条）', async () => {
  const pool = new UsersPool(makeUsers(150));
  const page = await listUsers(pool, { limit: 500 });
  assert.equal(page.items.length, 100);
  assert.ok(page.next_cursor);
  // 非法 limit（非数字 / 0）回落默认 20。
  assert.equal((await listUsers(pool, { limit: 'abc' })).items.length, 20);
  assert.equal((await listUsers(pool, { limit: 0 })).items.length, 20);
  // 负数也是一类**非法** limit：旧实现 `Math.max(1, …)` 会把它夹成 1，与注释/§1.3 的
  // 「非法/缺省回落默认」不符 ⇒ 现在必须回落 20。
  assert.equal((await listUsers(pool, { limit: -1 })).items.length, 20);
  assert.equal((await listUsers(pool, { limit: '-1' })).items.length, 20);
  // 小数向下取整后是合法页长（2.7 ⇒ 2），而不是回落默认也不向上取整。
  assert.equal((await listUsers(pool, { limit: 2.7 })).items.length, 2);
  assert.equal((await listUsers(pool, { limit: '2.7' })).items.length, 2);
  // 小于 1 的小数（0.5）取整后是 0 ⇒ 回落默认 20。
  assert.equal((await listUsers(pool, { limit: 0.5 })).items.length, 20);
});

test('#1213 listUsers：q 对 login/display_name/fde_name 做大小写无关子串匹配；空/纯空白视为未给', async () => {
  const users = [
    { id: mkId(1), login: 'alice', display_name: 'Alice Wang', fde_name: 'seat-a', created_at: mkAt(1) },
    { id: mkId(2), login: 'bob', display_name: 'Bob Li', fde_name: 'seat-b', created_at: mkAt(2) },
    { id: mkId(3), login: 'carol', display_name: 'Carol', fde_name: null, created_at: mkAt(3) },
  ];
  const pool = new UsersPool(users);

  assert.deepEqual((await listUsers(pool, { q: 'ALICE' })).items.map((x) => x.login), ['alice'], 'login 大小写无关');
  assert.deepEqual((await listUsers(pool, { q: 'bob li' })).items.map((x) => x.login), ['bob'], 'display_name 命中');
  assert.deepEqual((await listUsers(pool, { q: 'SEAT-B' })).items.map((x) => x.login), ['bob'], 'fde_name 命中');
  assert.deepEqual((await listUsers(pool, { q: 'zzz' })).items, []);
  // 空 / 纯空白 = 未给筛选（不得拼出 `ILIKE '%%'` 之类的空壳谓词，也不能漏掉 fde_name 为 null 的行）
  for (const blank of [null, undefined, '', '   ']) {
    const page = await listUsers(pool, { q: blank });
    assert.deepEqual(page.items.map((x) => x.login), ['alice', 'bob', 'carol']);
  }
  // 反向护栏：选了 q 时 SQL 里必须真有那个 ILIKE 谓词（不然上面几条永远绿）。
  const withQ = pool.statements.filter((s) => /ILIKE \$1/.test(s.sql));
  assert.ok(withQ.length >= 4, 'q 必须进 SQL 的 ILIKE 谓词');
  assert.deepEqual(withQ[0].params[0], '%ALICE%');
});

test('#1213 listUsers：非法 cursor ⇒ AdminError(validation_failed, field=cursor)（400）', async () => {
  const pool = new UsersPool(makeUsers(3));
  for (const bad of ['not-base64-json', Buffer.from('{"x":1}', 'utf8').toString('base64url'),
    Buffer.from('{"c":"nope","l":"a","i":"b"}', 'utf8').toString('base64url')]) {
    await assert.rejects(
      () => listUsers(pool, { cursor: bad }),
      (err) => {
        assert.ok(err instanceof AdminError, `${bad} ⇒ 必须是 AdminError`);
        assert.equal(err.code, 'validation_failed');
        assert.equal(err.httpStatus, 400);
        assert.equal(err.details?.field, 'cursor');
        assert.equal(typeof err.en, 'string');
        return true;
      },
    );
  }
  // 合法游标解出来的形状可直接用（encode/decode 自身闭环）。
  const page = await listUsers(pool, { limit: 1 });
  const decoded = decodeUserCursor(page.next_cursor);
  assert.match(decoded.createdAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(decoded.login, 'user001');
  assert.equal(decoded.id, mkId(1));
});

test('#1213 listUsers：cursor 的 i 不是合法 UUID ⇒ AdminError(validation_failed, field=cursor)', async () => {
  const pool = new UsersPool(makeUsers(3));
  const mkCursor = (i) => Buffer.from(
    JSON.stringify({ c: mkAt(1).toISOString(), l: 'user001', i }), 'utf8',
  ).toString('base64url');
  // 这些都是「形状看着像但过不了 UUID 正则」的 id：不拦的话会被 cast 成 `::uuid`
  // 丢给 Postgres ⇒ SQL 报错 ⇒ 500，而文档承诺的是 400。
  for (const bad of ['b', 'not-a-uuid', '1213f000-0000-4000-8000-00000000000g',
    '1213f000-0000-9000-8000-000000000001', '1213f000-0000-4000-7000-000000000001',
    '1213f000-0000-4000-8000-00000000000', '']) {
    await assert.rejects(
      () => listUsers(pool, { cursor: mkCursor(bad) }),
      (err) => {
        assert.ok(err instanceof AdminError, `${bad} ⇒ 必须是 AdminError`);
        assert.equal(err.code, 'validation_failed');
        assert.equal(err.httpStatus, 400);
        assert.equal(err.details?.field, 'cursor');
        assert.equal(typeof err.en, 'string');
        return true;
      },
    );
  }
  // 合法 UUID 的游标照旧可用（不把好路一并拦死）。
  const ok = decodeUserCursor(mkCursor(mkId(1)));
  assert.equal(ok.id, mkId(1));
});

test('#1213 listUsers：SQL 形状钉死（全序 ORDER BY / LIMIT 探针 / 三个 keyset 位）', async () => {
  const pool = new UsersPool(makeUsers(2));
  await listUsers(pool, { q: 'a', limit: 7, cursor: null });
  const main = pool.statements.find((s) => /ORDER BY users\.created_at/.test(s.sql));
  assert.ok(main, '必须真跑过主查询');
  assert.match(main.sql, /ORDER BY users\.created_at ASC, users\.login ASC, users\.id ASC/, '全序兜底位必须在');
  assert.match(main.sql, /LIMIT \$\d+/, '必须带 LIMIT');
  assert.equal(main.params[main.params.length - 1], 8, '多取一行探针（limit + 1）');
});

test('#1213 listUsers：q 的 LIKE 通配符按字面转义（ESCAPE）+ 超长 100 字符 ⇒ 400', async () => {
  const pool = new UsersPool(makeUsers(3));
  await listUsers(pool, { q: '50%_a\\b' });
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
