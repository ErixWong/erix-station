// 单测：运维视图四注入件的生产实现（PR #1386 评审接线，portal/src/ops-probes.js，§4.4）。
// 纪律：假 fetch / 假 fs / 假 docker / 假 pool，零真网络零真盘零 daemon；期望钉字面量。
// 假 fs 按「路径 → 节点」逐条建模（dirs/files/symlink/mtimeMs/size），未建模路径一律 ENOENT——
// 「目录不存在 ⇒ null 不编 0」这条判据因此是被执行出来的行为，不是断言出来的字符串。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createGiteaProbe,
  createDockerInspector,
  createDiskScanner,
  createRoScanner,
  GITEA_PROBE_TIMEOUT_MS,
  DISK_SCAN_TTL_MS,
} from '../src/ops-probes.js';

const T = new Date('2026-02-05T00:00:00.000Z');
const HOST = { name: 'primary', base_url: 'https://git.example/', enabled: true };

// ── createGiteaProbe ─────────────────────────────────────────────────────────

test('giteaProbe：host 空列表 ⇒ reachable null（没配 Gitea 不粉饰成真/假）', async () => {
  const probe = createGiteaProbe({ fetchImpl: async () => { throw new Error('不该发请求'); }, now: () => T });
  const res = await probe({ hosts: [] });
  assert.equal(res.reachable, null);
  assert.equal(res.checked_at, T);
});

test('giteaProbe：收到任意 HTTP 响应（含 404）⇒ 可达；fetch 拒绝（连接/超时）⇒ 不可达；每次带超时信号；URL 尾斜杠收干', async () => {
  const seen = [];
  const probe = createGiteaProbe({
    now: () => T,
    fetchImpl: async (url, opts) => {
      seen.push({ url, hasTimeout: opts?.signal instanceof AbortSignal });
      if (String(url).includes('down')) throw Object.assign(new Error('ECONNREFUSED'), { name: 'FetchError' });
      return { status: String(url).includes('notfound') ? 404 : 200 };
    },
  });
  assert.equal((await probe({ hosts: [HOST] })).reachable, true);
  assert.equal((await probe({ hosts: [{ ...HOST, base_url: 'https://notfound.example/' }] })).reachable, true);
  assert.equal((await probe({ hosts: [{ ...HOST, base_url: 'https://down.example' }] })).reachable, false);
  assert.equal((await probe({ hosts: [HOST, { ...HOST, name: 'b', base_url: 'https://down.example' }] })).reachable, false);
  assert.ok(seen.every((s) => s.hasTimeout), '每次探测必须带 AbortSignal.timeout');
  assert.equal(seen[0].url, 'https://git.example/api/v1/version');
  assert.equal(GITEA_PROBE_TIMEOUT_MS, 3000);
});

test('giteaProbe：enabled=false 的 host 不探；全禁用 ⇒ null（与空列表同语义）', async () => {
  const probe = createGiteaProbe({ fetchImpl: async () => { throw new Error('不该发请求'); }, now: () => T });
  assert.equal((await probe({ hosts: [{ ...HOST, enabled: false }] })).reachable, null);
});

// ── createDockerInspector（一支两用）──────────────────────────────────────────

function fakeDocker({ list = null, inspect = null } = {}) {
  const calls = [];
  return {
    calls,
    async call(method, p) { calls.push({ method, p }); return list; },
    async inspectContainer(name) { calls.push({ inspect: name }); return inspect; },
  };
}

test('dockerInspector 平台腿：/containers/json?all=1 数 unhealthy（Status 文本含 unhealthy）；非 200 抛（⇒ safeProbe 回落 null）', async () => {
  const docker = fakeDocker({ list: { status: 200, data: [
    { Status: 'Up 3 hours (healthy)' }, { Status: 'Up 2 minutes (unhealthy)' }, { Status: 'Exited (0)' }, { Status: 'Restarting (unhealthy)' },
  ] } });
  assert.deepEqual(await createDockerInspector({ docker })({}), { unhealthy: 2 });
  assert.deepEqual(docker.calls, [{ method: 'GET', p: '/containers/json?all=1' }]);
  const bad = createDockerInspector({ docker: fakeDocker({ list: { status: 500, data: null } }) });
  await assert.rejects(bad({}));
});

test('dockerInspector FDE 腿：inspect fde-<name> 给 health/running；cpu/内存缺 stats 端点 ⇒ 显式 null（不编 0）；404 ⇒ exists false；其它非 200 抛', async () => {
  const ok = fakeDocker({ inspect: { status: 200, data: { State: { Running: true, Health: { Status: 'healthy' } } } } });
  assert.deepEqual(await createDockerInspector({ docker: ok })({ fdeName: 'alice' }),
    { exists: true, running: true, health: 'healthy', cpu_percent: null, memory_bytes: null });
  assert.deepEqual(ok.calls, [{ inspect: 'fde-alice' }]);
  const noHealth = fakeDocker({ inspect: { status: 200, data: { State: { Running: true } } } });
  assert.equal((await createDockerInspector({ docker: noHealth })({ fdeName: 'bob' })).health, null);
  const gone = fakeDocker({ inspect: { status: 404, data: { message: 'No such container' } } });
  assert.deepEqual(await createDockerInspector({ docker: gone })({ fdeName: 'zed' }),
    { exists: false, health: null, cpu_percent: null, memory_bytes: null });
  await assert.rejects(createDockerInspector({ docker: fakeDocker({ inspect: { status: 500 } }) })({ fdeName: 'x' }));
});

test('dockerInspector：不直注 docker 时按 dockerHost 懒建；缺 DOCKER_HOST ⇒ 调用才抛（构造不炸，serve 启动不受累）', async () => {
  const insp = createDockerInspector({});
  await assert.rejects(insp({}), /DOCKER_HOST/);
});

// ── 假 fs（路径 → 节点；未建模 ⇒ ENOENT）─────────────────────────────────────

function mkEnt(name, { dir = false, symlink = false } = {}) {
  return { name, isDirectory: () => dir && !symlink, isFile: () => !dir && !symlink, isSymbolicLink: () => symlink };
}

/** nodes: { '/abs/path': { dirs: [名]|{名:{symlink?}}, files: {名: 字节}, size?, mtimeMs?, fail?: 'EACCES' } } */
function fakeFs(nodes) {
  const state = { readdirCalls: 0 };
  return {
    state,
    async readdir(dir) {
      state.readdirCalls += 1;
      const node = nodes[dir];
      if (node?.fail) throw Object.assign(new Error(`${node.fail} ${dir}`), { code: node.fail });
      if (!node) throw Object.assign(new Error(`ENOENT ${dir}`), { code: 'ENOENT' });
      const dirNames = Array.isArray(node.dirs) ? Object.fromEntries(node.dirs.map((n) => [n, {}])) : (node.dirs ?? {});
      return [
        ...Object.entries(dirNames).map(([name, meta]) => mkEnt(name, { dir: true, symlink: meta?.symlink === true })),
        ...Object.keys(node.files ?? {}).map((name) => mkEnt(name, {})),
      ];
    },
    async stat(p) {
      const node = nodes[p];
      if (node) return { size: node.size ?? 0, mtimeMs: node.mtimeMs ?? 0 };
      // 文件没有独立节点：从父节点的 files 账里拿大小（路径拼法与 readdir 同源）。
      const parent = p.slice(0, p.lastIndexOf('/')) || '/';
      const name = p.slice(p.lastIndexOf('/') + 1);
      const files = nodes[parent]?.files;
      if (files && name in files) return { size: files[name], mtimeMs: 0 };
      throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' });
    },
  };
}

// ── createDiskScanner ─────────────────────────────────────────────────────────

const ALICE = {
  '/users/alice': { dirs: ['projects', 'projects_ro', 'cache'] },
  '/users/alice/projects': { dirs: { app_2abcdefg3hjkmnpq: {}, app_3bcdefgh4jkmnpqr: {}, link_x: { symlink: true } }, files: { stray: 1 } },
  '/users/alice/projects/app_2abcdefg3hjkmnpq': { dirs: ['sub'], files: { 'a.txt': 3, 'b.txt': 7 } },
  '/users/alice/projects/app_2abcdefg3hjkmnpq/sub': { files: { 'c.txt': 10 } },
  '/users/alice/projects/app_3bcdefgh4jkmnpqr': { files: { 'd.txt': 40 } },
  '/users/alice/projects_ro': { dirs: ['report1'] },
  '/users/alice/projects_ro/report1': { files: { 'x': 5 } },
  '/users/alice/cache': { files: { 'big.bin': 100 } },
};

test('diskScanner：projects/projects_ro/cache 三段大小 + repos 按目录名逐本（symlink 不跟随）；缺目录 ⇒ null 不编 0', async () => {
  const fsImpl = fakeFs(ALICE);
  const scan = createDiskScanner({ userSpaceRoot: '/users', fsImpl });
  const res = await scan({ fdeName: 'alice' });
  assert.equal(res.projects_bytes, 3 + 7 + 10 + 40 + 1);
  assert.equal(res.projects_ro_bytes, 5);
  assert.equal(res.caches_bytes, 100); // 宿主目录名 cache（jail-mounts 单一口径），响应字段名 caches_bytes
  assert.deepEqual(res.repos, { app_2abcdefg3hjkmnpq: 20, app_3bcdefgh4jkmnpqr: 40 }); // ops-view 按 application_id 查表正好对上
  assert.equal(res.truncated, false);
  const res2 = await scan({ fdeName: 'nobody' });
  assert.deepEqual(res2, { projects_bytes: null, projects_ro_bytes: null, caches_bytes: null, repos: {}, truncated: false });
});

test('diskScanner：TTL 内第二次请求走缓存（不再 readdir）；过期重扫；非法 fde 名 ⇒ reject（safeProbe 兜 null）；缺 fdeName ⇒ null', async () => {
  const fsImpl = fakeFs(ALICE);
  let clock = 1000;
  const scan = createDiskScanner({ userSpaceRoot: '/users', fsImpl, now: () => clock });
  await scan({ fdeName: 'alice' });
  const afterFirst = fsImpl.state.readdirCalls;
  assert.ok(afterFirst > 0);
  await scan({ fdeName: 'alice' });
  assert.equal(fsImpl.state.readdirCalls, afterFirst, 'TTL 内必须命中缓存（绝不在每次 admin 刷新重扫）');
  clock += DISK_SCAN_TTL_MS + 1;
  await scan({ fdeName: 'alice' });
  assert.ok(fsImpl.state.readdirCalls > afterFirst, 'TTL 过期必须重扫');
  await assert.rejects(scan({ fdeName: '..' })); // 段名非法（userSpaceDir 单一口径）
  assert.equal(await scan({}), null);
});

test('diskScanner：硬失败（非 ENOENT）上抛且**不留缓存**（抖动不钉成两分钟 null）；恢复后立刻重扫成功；条目超上限 ⇒ truncated', async () => {
  const nodes = { ...ALICE, '/users/alice/cache': { fail: 'EACCES' } };
  const fsImpl = fakeFs(nodes);
  let clock = 0;
  const scan = createDiskScanner({ userSpaceRoot: '/users', fsImpl, now: () => clock });
  await assert.rejects(scan({ fdeName: 'alice' })); // safeProbe ⇒ null（不编部分读数）
  nodes['/users/alice/cache'] = ALICE['/users/alice/cache']; // 抖动恢复
  fsImpl.state.readdirCalls = 0;
  const ok = await scan({ fdeName: 'alice' }); // 失败未缓存 ⇒ 立刻重试
  assert.ok(fsImpl.state.readdirCalls > 0);
  assert.equal(ok.projects_bytes, 61);
  assert.equal(ok.caches_bytes, 100); // 抖动恢复后重扫真读数（不是把失败腿钉死成 null）
  const capped = createDiskScanner({ userSpaceRoot: '/users', fsImpl, maxEntries: 2, now: () => 0 });
  const t = await capped({ fdeName: 'alice' });
  assert.equal(t.truncated, true);
});

// ── createRoScanner ───────────────────────────────────────────────────────────

function roPool({ supervisors = [], apps = [], fdes = [] }) {
  return {
    async query(sql) {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (s.includes('FROM users WHERE supervisor_id IS NOT NULL')) return { rows: supervisors };
      if (s.includes('FROM applications')) return { rows: apps };
      if (s.includes('fde_name FROM users WHERE fde_name IS NOT NULL')) return { rows: fdes };
      throw new Error(`unexpected ${s.slice(0, 60)}`);
    },
  };
}

test('roScanner：授权面内的拷贝不报；撤销上级/属主不符/应用没了或 archived ⇒ stale_copies 各带 reason', async () => {
  const SUP = 'a0000000-0000-4000-8000-00000000000a';
  const REPORT = 'b0000000-0000-4000-8000-00000000000b';
  const OTHER = 'c0000000-0000-4000-8000-00000000000c';
  const fsImpl = fakeFs({
    '/users/boss': { dirs: ['projects_ro'] },
    '/users/boss/projects_ro': { dirs: [REPORT, OTHER] },
    [`/users/boss/projects_ro/${REPORT}`]: { dirs: ['app_ok00000000000000', 'app_arch000000000000', 'app_gone0000000000000', 'app_foreign0000000000'] },
    [`/users/boss/projects_ro/${OTHER}`]: { dirs: ['anything'] },
  });
  const pool = roPool({
    supervisors: [{ id: REPORT, supervisor_id: SUP }, { id: OTHER, supervisor_id: 'zzz' }],
    apps: [
      { id: 'app_ok00000000000000', owner_user_id: REPORT, status: 'active' },
      { id: 'app_arch000000000000', owner_user_id: REPORT, status: 'archived' },
      { id: 'app_foreign0000000000', owner_user_id: 'someone-else', status: 'active' },
    ],
    fdes: [{ id: SUP, fde_name: 'boss' }],
  });
  const res = await createRoScanner({ pool, userSpaceRoot: '/users', fsImpl })();
  assert.deepEqual(res.orphan_review_workspaces, []);
  const byKey = Object.fromEntries(res.stale_copies.map((s) => [s.application_id ?? `DIR:${s.report_user_id}`, s.reason]));
  assert.equal(Object.keys(byKey).length, 4);
  assert.equal(byKey.app_arch000000000000, 'application_archived');
  assert.equal(byKey.app_gone0000000000000, 'application_missing');
  assert.equal(byKey.app_foreign0000000000, 'owner_mismatch');
  assert.equal(byKey[`DIR:${OTHER}`], 'supervisor_relation_missing');
  assert.ok(!Object.keys(byKey).includes('app_ok00000000000000'), '授权内的拷贝不许报');
});

test('roScanner：非 UUID 顶层（评审者 evaluation workspace）无台账可比 ⇒ 只按 mtime 超龄报 orphan；没建 projects_ro 的 FDE 静默跳过', async () => {
  const fsImpl = fakeFs({
    '/users/reviewer': { dirs: ['projects_ro'] },
    '/users/reviewer/projects_ro': { dirs: ['evl_old000000000000000', 'evl_fresh0000000000000'] },
    '/users/reviewer/projects_ro/evl_old000000000000000': { mtimeMs: 0 },
    '/users/reviewer/projects_ro/evl_fresh0000000000000': { mtimeMs: 60 * 3600_000 - 1000 },
  });
  const pool = roPool({ supervisors: [], apps: [], fdes: [{ id: 'r1', fde_name: 'reviewer' }, { id: 'n1', fde_name: 'nop' }] });
  const res = await createRoScanner({ pool, userSpaceRoot: '/users', fsImpl, now: () => 60 * 3600_000 })();
  assert.deepEqual(res.stale_copies, []);
  assert.deepEqual(res.orphan_review_workspaces, [{ fde_name: 'reviewer', entry: 'evl_old000000000000000', age_ms: 60 * 3600_000 }]);
});
