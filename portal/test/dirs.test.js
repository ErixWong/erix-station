// 单测：dirs.js（P5 目录视图，directory-as-project §4）——目录枚举 + 运行态徽标 + 目录树懒展开。
// 隔离约定（docs/testing.md §2.1）：tmp 目录注入 userSpaceRoot，内存 fake pool，不碰真实环境。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listApplications, fileTree, DirError } from '../src/dirs.js';

function tmpUserspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-dirs-'));
  const projects = path.join(root, 'alice', 'projects');
  fs.mkdirSync(projects, { recursive: true });
  return { root, projects };
}

function fakePool({ cwdCounts = {} } = {}) {
  return {
    async query(sql, params = []) {
      if (sql.includes('GROUP BY s.cwd')) {
        const rows = Object.entries(cwdCounts).map(([cwd, c]) => ({
          cwd, running: c.running ?? 0, queued: c.queued ?? 0,
        }));
        return { rows };
      }
      return { rows: [] };
    },
  };
}

test('listApplications：枚举一级目录（字典序），cwd 相对形式 + 运行态徽标聚合', async () => {
  const { root, projects } = tmpUserspace();
  try {
    fs.mkdirSync(path.join(projects, 'demo_app'), { recursive: true }); // 下划线目录名必须可枚举（P5 自由命名）
    fs.mkdirSync(path.join(projects, 'llm-smoke'), { recursive: true });
    fs.writeFileSync(path.join(projects, 'a-file.txt'), 'x'); // 文件不列为目录
    fs.symlinkSync(path.join(projects, 'llm-smoke'), path.join(projects, 'link-dir')); // symlink 不列为目录

    const pool = fakePool({
      cwdCounts: {
        '~/projects/llm-smoke': { running: 2, queued: 1 },
        '~/projects/demo_app': { running: 0, queued: 0 },
      },
    });
    const r = await listApplications(pool, { userId: 'u1', userSpaceRoot: root, fdeName: 'alice' });
    assert.deepEqual(r.items.map((d) => d.name), ['demo_app', 'llm-smoke']);
    const smoke = r.items[1];
    assert.equal(smoke.cwd, '~/projects/llm-smoke');
    assert.equal(smoke.running_count, 2);
    assert.equal(smoke.queued_count, 1);
    assert.equal(r.items[0].running_count, 0, '无活跃 run 的目录徽标为 0');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listApplications：隐藏目录（. 开头）不列——下拉只给真项目，不列 .pnpm-store 类工具缓存', async () => {
  const { root, projects } = tmpUserspace();
  try {
    fs.mkdirSync(path.join(projects, '.pnpm-store'), { recursive: true }); // 真实案例：pnpm 缓存落在挂载根
    fs.mkdirSync(path.join(projects, '.config'), { recursive: true });
    fs.mkdirSync(path.join(projects, 'demo-project'), { recursive: true });
    fs.writeFileSync(path.join(projects, '.gitignore'), 'x'); // 隐藏文件同样不列

    const pool = fakePool({ cwdCounts: { '~/projects/.pnpm-store': { running: 1, queued: 0 } } });
    const r = await listApplications(pool, { userId: 'u1', userSpaceRoot: root, fdeName: 'alice' });
    assert.deepEqual(r.items.map((d) => d.name), ['demo-project']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listApplications：projects 根不存在 → 空列表（不 500，尚无目录是正常态）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-dirs-empty-'));
  try {
    const r = await listApplications(fakePool(), { userId: 'u1', userSpaceRoot: root, fdeName: 'alice' });
    assert.deepEqual(r.items, []);
    assert.deepEqual(r.pagination, { page: 1, page_size: 10, total: 0, total_pages: 0 }, '空态也回分页元数据');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listApplications：运行态聚合失败 → 徽标退化 0，不阻断目录列表', async () => {
  const { root, projects } = tmpUserspace();
  try {
    fs.mkdirSync(path.join(projects, 'proj1'), { recursive: true });
    const pool = { async query() { throw new Error('no cwd column'); } };
    const r = await listApplications(pool, { userId: 'u1', userSpaceRoot: root, fdeName: 'alice', log: { warn() {} } });
    assert.equal(r.items.length, 1);
    assert.equal(r.items[0].running_count, 0);
    assert.equal(r.items[0].queued_count, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- issue #1213 分页切片 3：目录列表改页码式（§1.3）----
/** 建 `count` 个目录（名字 d000… 保证字典序稳定）。 */
function seedDirs(projects, count) {
  for (let i = 0; i < count; i += 1) {
    fs.mkdirSync(path.join(projects, `d${String(i).padStart(3, '0')}`), { recursive: true });
  }
}

test('listApplications 分页：逐页取到的并集 = 全量，排序 name ASC，pagination 四字段正确', async () => {
  const { root, projects } = tmpUserspace();
  try {
    seedDirs(projects, 23);
    const pool = fakePool();
    const all = await listApplications(pool, {
      userId: 'u1', userSpaceRoot: root, fdeName: 'alice', page: 1, page_size: 100,
    });
    assert.equal(all.items.length, 23);
    assert.deepEqual(all.pagination, { page: 1, page_size: 100, total: 23, total_pages: 1 });

    const seen = [];
    for (const page of [1, 2, 3]) {
      const r = await listApplications(pool, {
        userId: 'u1', userSpaceRoot: root, fdeName: 'alice', page, page_size: 10,
      });
      assert.deepEqual(r.pagination, { page, page_size: 10, total: 23, total_pages: 3 });
      seen.push(...r.items.map((d) => d.name));
    }
    assert.equal(seen.length, 23, '三页并集恰好 23 条（不重不漏）');
    assert.deepEqual(seen, all.items.map((d) => d.name), '逐页拼接 = 全量（排序稳定 name ASC）');
    assert.deepEqual([...seen].sort(), seen, '跨页仍升序');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listApplications 分页：page_size 默认 10 / 上限 100 / 非法回落；page 非法回落 1', async () => {
  const { root, projects } = tmpUserspace();
  try {
    seedDirs(projects, 120);
    const pool = fakePool();
    const base = { userId: 'u1', userSpaceRoot: root, fdeName: 'alice' };

    const dflt = await listApplications(pool, base);
    assert.equal(dflt.pagination.page_size, 10, '缺省 page_size = 10');
    assert.equal(dflt.pagination.page, 1, '缺省 page = 1');
    assert.equal(dflt.items.length, 10);

    const capped = await listApplications(pool, { ...base, page_size: 999 });
    assert.equal(capped.pagination.page_size, 100, 'page_size 超上限 ⇒ 夹到 100');
    assert.equal(capped.items.length, 100);
    assert.equal(capped.pagination.total, 120);
    assert.equal(capped.pagination.total_pages, 2);

    for (const bad of ['abc', '0', '-5', '']) {
      const r = await listApplications(pool, { ...base, page_size: bad });
      assert.equal(r.pagination.page_size, 10, `page_size=${JSON.stringify(bad)} 回落 10`);
    }
    for (const bad of ['abc', '0', '-5']) {
      const r = await listApplications(pool, { ...base, page: bad });
      assert.equal(r.pagination.page, 1, `page=${JSON.stringify(bad)} 回落 1`);
      assert.equal(r.items[0].name, 'd000');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('listApplications 分页：越界 / 极大 page 短路（空 items + 真实元数据，不跑聚合查询）', async () => {
  const { root, projects } = tmpUserspace();
  try {
    seedDirs(projects, 5);
    let queried = 0;
    const pool = {
      async query(sql, params) {
        queried += 1;
        return fakePool().query(sql, params);
      },
    };
    for (const page of [2, 999999999999999]) {
      const r = await listApplications(pool, {
        userId: 'u1', userSpaceRoot: root, fdeName: 'alice', page, page_size: 10,
      });
      assert.deepEqual(r.items, [], `page=${page} 越界 ⇒ 空 items`);
      assert.deepEqual(r.pagination, { page, page_size: 10, total: 5, total_pages: 1 },
        '越界页也回真实分页元数据（page 原样回显，不夹回来）');
    }
    assert.equal(queried, 0, '越界页在跑运行态聚合查询前就短路了');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fileTree：根 = cwd 单层列表（目录在前、字典序；文件可见；symlink 不列出）', async () => {
  const { root, projects } = tmpUserspace();
  try {
    const proj = path.join(projects, 'proj1');
    fs.mkdirSync(path.join(proj, 'src', 'deep'), { recursive: true }); // 深层不递归
    fs.mkdirSync(path.join(proj, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'README.md'), '# x');
    fs.writeFileSync(path.join(proj, 'package.json'), '{}');
    fs.symlinkSync(path.join(proj, 'README.md'), path.join(proj, 'readme-link'));

    const r = await fileTree({ userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/proj1' });
    assert.deepEqual(r.entries, [
      { name: 'docs', type: 'dir' },
      { name: 'src', type: 'dir' },
      { name: 'README.md', type: 'file' },
      { name: 'package.json', type: 'file' },
    ]);
    // 单层懒展开：子目录内容不展开。
    const sub = await fileTree({ userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/proj1', relPath: 'src' });
    assert.deepEqual(sub.entries, [{ name: 'deep', type: 'dir' }]);
    // path 默认 '.' 与显式等价。
    const dot = await fileTree({ userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/proj1', relPath: '.' });
    assert.deepEqual(dot, r);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fileTree：cwd 形态防线（非 ~/projects/<name> / 含 .. / 多级 → 400）', async () => {
  const { root } = tmpUserspace();
  try {
    for (const bad of [
      '~/projects',            // 缺 name
      '~/projects/',           // 空 name
      '~/projects/../home',    // 穿越（含 /）
      '~/projects/..',         // 穿越（name = ..）
      '~/projects/.',          // name = .
      '/etc/passwd',           // 绝对路径
      'projects/proj1',        // 缺 ~ 前缀
      '~/projects/a/b',        // 多级（非一级目录）
      123,                     // 非字符串
    ]) {
      await assert.rejects(
        () => fileTree({ userSpaceRoot: root, fdeName: 'alice', cwd: bad }),
        (e) => e instanceof DirError && e.code === 'validation_failed' && e.httpStatus === 400,
        `应拒绝 cwd=${JSON.stringify(bad)}`,
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fileTree：path 穿越防护（.. / 绝对路径 / 不存在的段 / 文件节点 / symlink 段）', async () => {
  const { root, projects } = tmpUserspace();
  try {
    const proj = path.join(projects, 'proj1');
    fs.mkdirSync(path.join(proj, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'note.txt'), 'n');

    // 逃逸尝试
    await assert.rejects(
      () => fileTree({ userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/proj1', relPath: '..' }),
      (e) => e.code === 'validation_failed' && e.httpStatus === 400,
    );
    await assert.rejects(
      () => fileTree({ userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/proj1', relPath: 'sub/../../..' }),
      (e) => e.code === 'validation_failed' && e.httpStatus === 400,
    );
    await assert.rejects(
      () => fileTree({ userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/proj1', relPath: '/etc' }),
      (e) => e.code === 'validation_failed' && e.httpStatus === 400,
    );
    // 不存在的段 → 404。
    await assert.rejects(
      () => fileTree({ userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/proj1', relPath: 'nope/deeper' }),
      (e) => e.code === 'not_found' && e.httpStatus === 404,
    );
    // 文件节点不是目录 → 400（树面板只懒展开目录；文件预览是 P6）。
    await assert.rejects(
      () => fileTree({ userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/proj1', relPath: 'note.txt' }),
      (e) => e.code === 'validation_failed' && e.httpStatus === 400,
    );
    // symlink 段（根内用户自建）→ 拒绝列出（防 jail 外泄漏）。
    fs.symlinkSync(path.join(projects), path.join(proj, 'sub', 'escape-link'));
    await assert.rejects(
      () => fileTree({ userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/proj1', relPath: 'sub/escape-link' }),
      (e) => e.code === 'validation_failed' && e.httpStatus === 400,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fileTree：cwd 根不存在 → 404；根本身是 symlink → 404', async () => {
  const { root, projects } = tmpUserspace();
  try {
    await assert.rejects(
      () => fileTree({ userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/ghost' }),
      (e) => e.code === 'not_found' && e.httpStatus === 404,
    );
    fs.symlinkSync(projects, path.join(projects, 'linked-root'));
    await assert.rejects(
      () => fileTree({ userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/linked-root' }),
      (e) => e.code === 'not_found' && e.httpStatus === 404,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- issue #1213 第一片：`fileTree` 的 keyset 分页（复合游标 `<rank>:<name>`）----

test('fileTree 分页：after/limit 逐页翻完的并集 = 全量，且不重不漏', async () => {
  const { root, projects } = tmpUserspace();
  try {
    const proj = path.join(projects, 'proj1');
    fs.mkdirSync(proj, { recursive: true });
    // 2 个目录 + 5 个文件；文件名码点故意排在目录名**之前**（`a*` < `z-dir`），
    // 于是「只拿 name 比大小」的游标会把整组文件跳过（跨 d→f 组边界的判据）。
    fs.mkdirSync(path.join(proj, 'z-dir'), { recursive: true });
    fs.mkdirSync(path.join(proj, 'y-dir'), { recursive: true });
    for (const n of ['a1.txt', 'a2.txt', 'b1.txt', 'b2.txt', 'z.txt']) {
      fs.writeFileSync(path.join(proj, n), 'x');
    }

    const all = await fileTree({ userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/proj1' });
    assert.deepEqual(all.entries.map((e) => `${e.type}:${e.name}`), [
      'dir:y-dir', 'dir:z-dir', 'file:a1.txt', 'file:a2.txt', 'file:b1.txt', 'file:b2.txt', 'file:z.txt',
    ]);
    assert.equal(all.truncated, false);
    assert.equal(all.next_after, null, 'truncated===false 时 next_after 必须是 null');

    const seen = [];
    let after = null;
    let rounds = 0;
    for (;;) {
      const page = await fileTree({
        userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/proj1', after, limit: 2,
      });
      seen.push(...page.entries.map((e) => `${e.type}:${e.name}`));
      rounds += 1;
      if (!page.truncated) {
        assert.equal(page.next_after, null, '到底必须给 null');
        break;
      }
      assert.equal(page.entries.length, 2, '非末页必须满页');
      assert.ok(page.next_after, 'truncated 为真必须有 next_after');
      after = page.next_after;
      assert.ok(rounds < 10, '翻页不收敛');
    }
    assert.equal(rounds, 4);
    assert.deepEqual(seen, all.entries.map((e) => `${e.type}:${e.name}`), '逐页并集 = 全量、顺序一致');
    assert.equal(new Set(seen).size, seen.length, '不得重复');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fileTree 分页：游标跨 d→f 组边界不漏（页尾是目录、下一页是码点更小的文件名）', async () => {
  const { root, projects } = tmpUserspace();
  try {
    const proj = path.join(projects, 'proj1');
    fs.mkdirSync(path.join(proj, 'z-dir'), { recursive: true });
    fs.writeFileSync(path.join(proj, 'aaa.txt'), 'x');

    const p1 = await fileTree({ userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/proj1', limit: 1 });
    assert.deepEqual(p1.entries, [{ name: 'z-dir', type: 'dir' }]);
    assert.equal(p1.next_after, 'd:z-dir');

    const p2 = await fileTree({
      userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/proj1', after: p1.next_after, limit: 1,
    });
    assert.deepEqual(p2.entries, [{ name: 'aaa.txt', type: 'file' }], '组序在名称比较之前：文件不得被跳过');
    assert.equal(p2.truncated, false);
    assert.equal(p2.next_after, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fileTree 分页：非法 after ⇒ 400 validation_failed + details.field=after', async () => {
  const { root, projects } = tmpUserspace();
  try {
    fs.mkdirSync(path.join(projects, 'proj1'), { recursive: true });
    for (const bad of ['', 'zzz', 'd:', ':foo', 'x:y']) {
      if (bad === '') continue; // 空串 = 首页（与 fileTreeUnderProjects 同口径），不在此列
      await assert.rejects(
        () => fileTree({ userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/proj1', after: bad }),
        (e) => {
          assert.ok(e instanceof DirError, `${bad} ⇒ 必须是 DirError`);
          assert.equal(e.code, 'validation_failed');
          assert.equal(e.httpStatus, 400);
          assert.equal(e.details?.field, 'after');
          return true;
        },
      );
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fileTree 分页：limit 上限 2000（超限被夹住，不报错）且 truncated/next_after 真能续页', async () => {
  const { root, projects } = tmpUserspace();
  try {
    const dir = path.join(projects, 'proj1');
    fs.mkdirSync(dir, { recursive: true });
    // 真建 >2000 个文件（只建 1 个的话 limit 夹取根本量不出来：一条也会全回）。
    const TOTAL = 2005;
    for (let i = 1; i <= TOTAL; i += 1) {
      fs.writeFileSync(path.join(dir, `f${String(i).padStart(4, '0')}.txt`), '');
    }
    const first = await fileTree({
      userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/proj1', limit: 999999,
    });
    assert.equal(first.entries.length, 2000, 'limit 被夹到 2000 条');
    assert.equal(first.truncated, true, '还有剩余 ⇒ truncated 必须为 true');
    assert.ok(first.next_after, '还有剩余 ⇒ next_after 必须非空');
    // 再翻一页，两页并集必须盖住全部 2005 个文件（不重不漏）。
    const second = await fileTree({
      userSpaceRoot: root, fdeName: 'alice', cwd: '~/projects/proj1', limit: 999999, after: first.next_after,
    });
    assert.equal(second.entries.length, TOTAL - 2000, '第二页只应回剩下的 5 条');
    assert.equal(second.truncated, false, '到底了 ⇒ truncated 为 false');
    assert.equal(second.next_after, null, '到底了 ⇒ next_after 为 null');
    const names = [...first.entries, ...second.entries].map((e) => e.name);
    assert.equal(names.length, TOTAL);
    assert.equal(new Set(names).size, TOTAL, '两页不得重复');
    assert.deepEqual(names, [...names].sort(), '两页拼接后仍按确定性顺序');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
