// 单测：agentd 的 git-light 周期采集（issue #1275）。
// 隔离约定（docs/testing.md §2.1）：node:test + 注入假 request / 假 scanImpl（不碰网络）；
// tmp 真实目录只用来验「枚举 cwd」与「真 spawn 子进程」这两条必须落地的路径。
// agentd 经 direct-run 守卫被 import（不启动主循环）。
import test, { afterEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';

// ⚠ 以下 env 必须在 import agentd **之前**设上（CFG 是 import 时读一次）：
// - `ERIX_STATION_TOKEN`：本文件的判据之一就是「子进程 env 里没有这个值」；
// - `FDE_HOME`：把默认用户空间撑到 tmp ⇒ `onWorkerFinished` 的补采只能看到这里的仓库；
// - `FDE_WORKER_UID/GID` = 本进程身份 ⇒ 真 spawn 能走通（同 uid ⇒ 只清 caps）。
const DEFAULT_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-gitlight-home-'));
fs.mkdirSync(path.join(DEFAULT_HOME, 'projects'), { recursive: true });
process.env.ERIX_STATION_TOKEN = 'gl-secret-token';
process.env.FDE_HOME = DEFAULT_HOME;
process.env.FDE_WORKER_UID = String(typeof process.getuid === 'function' ? process.getuid() : 1002);
process.env.FDE_WORKER_GID = String(typeof process.getgid === 'function' ? process.getgid() : 1000);
const agentd = await import('../agentd.js');

const {
  buildGitLightScanSpawnSpec, listGitLightProjects, runGitLightScan, gitLightScanOnce,
  GIT_LIGHT_PATH, GIT_LIGHT_SCAN_TIMEOUT_MS, GIT_LIGHT_SCAN_MAX_STDOUT_BYTES, GIT_LIGHT_INTERVAL_MS,
} = agentd;

const FACTS = Object.freeze({
  partial: false, git_available: true, outer_repo_covered: false, truncated_repos: 0,
  repos: [{
    rel: '', branch: 'main', no_commits: false, has_content: true, nested_count: 0,
    tracked_count: 1, untracked_count: 0, status_truncated: false, check_state: 'ok', push_state: 'unknown',
  }],
});

const tmpRoots = [];
function tmpHome() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-gitlight-agentd-'));
  tmpRoots.push(root);
  fs.mkdirSync(path.join(root, 'projects'), { recursive: true });
  return root;
}
// 谁建谁收尾（docs/testing.md §2.1）：每条用例建的一律 `afterEach` 清，进不去用例的默认
// 用户空间（`DEFAULT_HOME`，import 前就要存在）由顶层 `after` 兜底。
afterEach(() => {
  while (tmpRoots.length > 0) {
    // 不用 force 吞错：rm 失败就当场报，不拿“尽力了”冒充清干净了。
    fs.rmSync(tmpRoots.pop(), { recursive: true, maxRetries: 3 });
  }
});
after(() => { try { fs.rmSync(DEFAULT_HOME, { recursive: true, force: true }); } catch { /* 尽力 */ } });

async function waitFor(cond, { timeoutMs = 8000, stepMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error('waitFor 超时');
}

/** 新账本（每个用例自己的 store，避免用例之间串版本）。 */
function newStore(init = {}) {
  return {
    inFlight: false, pendingAfter: false,
    versions: new Map(init.versions ?? []),
    counters: { scans: 0, reported: 0, conflicts: 0, skipped: 0, failed: 0 },
  };
}

/** 造 `<home>/projects/<...names>`（dirs: 目录；rest: 点目录/文件/symlink 之类的干扰项）。 */
function homeWith(names) {
  const home = tmpHome();
  for (const n of names) fs.mkdirSync(path.join(home, 'projects', n), { recursive: true });
  return home;
}

/** 假 request：按 status/err 表返回或抛出（形状对齐 internalRequest 抛的 InternalError）。 */
function makeRequest(behavior = () => ({ status: 200, data: { version: 1 } })) {
  const calls = [];
  const request = async (method, p, opts = {}) => {
    const call = { method, path: p, body: opts.body, retries: opts.retries, claimToken: opts.claimToken };
    calls.push(call);
    const out = behavior(call);
    if (out instanceof Error) throw out;
    return out;
  };
  return { request, calls };
}

function httpError(status, code, details) {
  const err = new Error(`${code} ${status}`);
  err.status = status;
  err.code = code;
  err.retryable = status >= 500;
  if (details !== undefined) err.details = details;
  return err;
}

/** 可控的假子进程（EventEmitter，暴露 stdout/stderr/kill）。 */
function fakeChild() {
  const c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.killed = [];
  c.kill = (sig) => { c.killed.push(sig ?? 'SIGTERM'); return true; };
  return c;
}

// ---------------------------------------------------------------------------
// 子进程规格（降权 + 最小 env）
// ---------------------------------------------------------------------------

test('扫描子进程：setpriv 全套 + 清 caps 三项 + --no-new-privs，并把目标 uid 传进子进程', () => {
  const { execPath, execArgv, env } = buildGitLightScanSpawnSpec({
    workerUid: 1002, workerGid: 1000, cwdAbs: '/home/erix/projects/p1', name: 'p1',
    nodePath: '/usr/bin/node', currentUid: 1001,
  });
  assert.equal(execPath, 'setpriv');
  assert.ok(execArgv.includes('--reuid=1002') && execArgv.includes('--regid=1000') && execArgv.includes('--init-groups'));
  assert.ok(execArgv.includes('--inh-caps=-all'), 'agentd 的 caps 不能随 fork 漏进看用户仓库的进程');
  assert.ok(execArgv.includes('--ambient-caps=-all'));
  assert.ok(execArgv.includes('--no-new-privs'));
  const ni = execArgv.indexOf('/usr/bin/node');
  assert.ok(ni > 0);
  assert.equal(execArgv[ni + 1], GIT_LIGHT_PATH, 'spawn 的是自己这个包的 git-light 模块');
  assert.equal(execArgv[execArgv.indexOf('--cwd') + 1], '/home/erix/projects/p1');
  assert.equal(execArgv[execArgv.indexOf('--name') + 1], 'p1');
  // 子进程已是降权后的 uid ⇒ 里面的 git 只能走「同 uid 只清 caps」分支 ⇒ 必须把目标 uid 传进去
  assert.equal(execArgv[execArgv.indexOf('--worker-uid') + 1], '1002');
  assert.equal(execArgv[execArgv.indexOf('--worker-gid') + 1], '1000');
  // env 是拼出来的白名单：token 是本次判据的主角（agentd 的 env 里就躺着它）
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'LC_ALL', 'PATH']);
  assert.ok(!JSON.stringify(env).includes('gl-secret-token'), 'ERIX_STATION_TOKEN 绝不进子进程 env');
  assert.ok(!('NODE_OPTIONS' in env) && !Object.keys(env).some((k) => k.startsWith('LD_')));
});

test('扫描子进程 dev 分支：同 uid 时省身份三项，清 caps 三项永不省', () => {
  const { execArgv } = buildGitLightScanSpawnSpec({ workerUid: 1000, workerGid: 1000, cwdAbs: '/tmp/x', name: 'x', currentUid: 1000 });
  assert.ok(!execArgv.some((a) => String(a).startsWith('--reuid=')));
  assert.ok(!execArgv.includes('--init-groups'));
  assert.ok(execArgv.includes('--inh-caps=-all') && execArgv.includes('--ambient-caps=-all') && execArgv.includes('--no-new-privs'));
  // getuid 拿不到 ⇒ 按完整降权拼（fail-closed）
  const full = buildGitLightScanSpawnSpec({ workerUid: 1002, workerGid: 1000, cwdAbs: '/tmp/x', name: 'x', currentUid: null });
  assert.ok(full.execArgv.some((a) => String(a).startsWith('--reuid=')));
});

test('扫描子进程的硬闸与周期间隔是具名常量（超时 15s、stdout 1MB、间隔 30s——不是随手写的数）', () => {
  assert.equal(GIT_LIGHT_SCAN_TIMEOUT_MS, 15_000);
  assert.equal(GIT_LIGHT_SCAN_MAX_STDOUT_BYTES, 1024 * 1024);
  assert.equal(GIT_LIGHT_INTERVAL_MS, 30_000, 'issue #1275 定的就是 30s');
});

test('哨兵：git-light 不新增 env 旋钮（新增就要同时拉齐三腿，本单只许改 runner/）', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../agentd.js', import.meta.url)), 'utf8');
  assert.ok(!/ERIX_GIT_LIGHT_MS|FDE_GIT_LIGHT/.test(src),
    'runner 新读一个 env 名 ⇒ `portal/test/deploy-env-delegate.test.js` 活二① 要求 compose/provisioner/fde-proxy 三腿齐；'
    + '要么把三腿一并拉齐（要改 deploy/ 与 portal/），要么像现在这样写常量');
});

// ---------------------------------------------------------------------------
// 枚举要扫的 cwd
// ---------------------------------------------------------------------------

test('枚举 cwd：`~/projects` 下一级目录 ⇒ `~/projects/<name>`（点目录/文件/symlink 一律跳过）', () => {
  const home = homeWith(['b-proj', 'a-proj', '.hidden']);
  fs.writeFileSync(path.join(home, 'projects', 'loose.txt'), 'x');
  fs.symlinkSync('/tmp', path.join(home, 'projects', 'link'), 'dir');
  const list = listGitLightProjects({ home });
  assert.deepEqual(list.map((p) => p.cwd), ['~/projects/a-proj', '~/projects/b-proj'], '跳过 .hidden / 文件 / symlink，且顺序稳定');
  assert.equal(list[0].abs, path.join(home, 'projects', 'a-proj'));
  assert.equal(list[0].name, 'a-proj');
});

test('~/projects 不存在 ⇒ 空清单（不抛：新容器还没建过项目目录是正常态）', () => {
  assert.deepEqual(listGitLightProjects({ home: path.join(os.tmpdir(), 'erix-no-such-home-xyz') }), []);
});

// ---------------------------------------------------------------------------
// 扫描子进程的执行（超时 / 上限 / 坏输出 / 起不来 ⇒ 一律 ok:false）
// ---------------------------------------------------------------------------

test('扫描子进程：正常输出 ⇒ facts 解析出来', async () => {
  const child = fakeChild();
  const res = await runGitLightScan({
    cwdAbs: '/tmp/x', name: 'x',
    spawnImpl: () => { setTimeout(() => { child.stdout.emit('data', Buffer.from(JSON.stringify(FACTS))); child.emit('close', 0); }, 0); return child; },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.facts, FACTS);
});

test('扫描子进程超时 ⇒ SIGKILL + reason=timeout（本轮跳过，不挂住循环）', async () => {
  const child = fakeChild();
  const res = await runGitLightScan({
    cwdAbs: '/tmp/x', name: 'x', timeoutMs: 20,
    spawnImpl: () => child,
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'timeout');
  assert.deepEqual(child.killed, ['SIGKILL']);
});

test('扫描子进程 stdout 超上限 ⇒ SIGKILL + reason=stdout_too_large（不喂无限内存）', async () => {
  const child = fakeChild();
  const res = await runGitLightScan({
    cwdAbs: '/tmp/x', name: 'x', maxStdoutBytes: 64,
    spawnImpl: () => { setTimeout(() => child.stdout.emit('data', Buffer.alloc(100, 0x61)), 0); return child; },
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'stdout_too_large');
  assert.deepEqual(child.killed, ['SIGKILL']);
});

test('扫描子进程：非 0 退出 / 坏 JSON / 形状不对 / spawn 起不来 ⇒ 一律 ok:false 且不抛', async () => {
  const mk = (mutate) => runGitLightScan({
    cwdAbs: '/tmp/x', name: 'x', timeoutMs: 200,
    spawnImpl: () => { const c = fakeChild(); mutate(c); return c; },
  });
  assert.equal((await mk((c) => setTimeout(() => c.emit('close', 1), 0))).ok, false);
  assert.equal((await mk((c) => setTimeout(() => { c.stdout.emit('data', Buffer.from('not json')); c.emit('close', 0); }, 0))).reason, 'bad_json');
  assert.equal((await mk((c) => setTimeout(() => { c.stdout.emit('data', Buffer.from('{"repos":null}')); c.emit('close', 0); }, 0))).reason, 'bad_shape');
  assert.equal((await mk((c) => setTimeout(() => c.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })), 0))).ok, false);
  assert.equal((await runGitLightScan({
    cwdAbs: '/tmp/x', name: 'x',
    spawnImpl: () => { throw Object.assign(new Error('setpriv missing'), { code: 'ENOENT' }); },
  })).reason, 'spawn_threw:ENOENT');
});

test('扫描子进程：非 0 退出时 stderr 只留尾部且**不上报**（不外泄仓库内容）', async () => {
  const child = fakeChild();
  const res = await runGitLightScan({
    cwdAbs: '/tmp/x', name: 'x', timeoutMs: 200,
    spawnImpl: () => { setTimeout(() => { child.stderr.emit('data', Buffer.from('x'.repeat(5000))); child.emit('close', 2); }, 0); return child; },
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'exit_2');
  assert.ok(res.stderrTail.length <= 2048);
});

test('真 spawn 一条：同 uid 走通 setpriv + 最小 env + 真 git（端到端，不是注入桩）', async () => {
  const home = homeWith(['e2e']);
  const dir = path.join(home, 'projects', 'e2e');
  const { execFileSync } = await import('node:child_process');
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'init', '-q', '-b', 'main', dir]);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
  const uid = typeof process.getuid === 'function' ? process.getuid() : 1002;
  const gid = typeof process.getgid === 'function' ? process.getgid() : 1000;
  const res = await runGitLightScan({ cwdAbs: dir, name: 'e2e', workerUid: uid, workerGid: gid });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(Object.keys(res.facts).sort(), ['git_available', 'outer_repo_covered', 'partial', 'repos', 'truncated_repos']);
  assert.equal(res.facts.repos[0].untracked_count, 1);
  // 完整降权（切到不存在的 uid）必须 fail-closed，而不是回退成 agentd 身份
  const dropped = await runGitLightScan({ cwdAbs: dir, name: 'e2e', workerUid: 60001, workerGid: 60001 });
  assert.equal(dropped.ok, false, '切不动 uid ⇒ 本轮跳过（绝不以 agentd 身份跑 git）');
});

// ---------------------------------------------------------------------------
// 上报：版本跟踪 + 409 + 不重试
// ---------------------------------------------------------------------------

test('上报：PUT /git-light 的 body 只有 cwd/base_version/facts，首次 base_version=0，成功后记服务端版本', async () => {
  const home = homeWith(['p1']);
  const store = newStore();
  const { request, calls } = makeRequest(() => ({ status: 200, data: { version: 41, received_at: '2026-12-26T00:00:00Z' } }));
  const out = await gitLightScanOnce({
    request, home, store, logImpl: () => {},
    scanImpl: async () => ({ ok: true, facts: FACTS }),
  });
  assert.equal(out.reported, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'PUT');
  assert.equal(calls[0].path, '/git-light');
  assert.deepEqual(Object.keys(calls[0].body).sort(), ['base_version', 'cwd', 'facts'], 'body 键必须与 #1274 白名单一致（服务端自管的 id/时间不许客户端塞）');
  assert.equal(calls[0].body.cwd, '~/projects/p1');
  assert.equal(calls[0].body.base_version, 0, '首次上报 = 0（服务端把它当"还没有快照"）');
  assert.deepEqual(calls[0].body.facts, FACTS);
  assert.equal(store.versions.get('~/projects/p1'), 41, '版本以服务端回包为准');
});

test('版本跟踪：下一轮用服务端回包当 base；每个 cwd 各记一份', async () => {
  const home = homeWith(['p1', 'p2']);
  const store = newStore();
  let v = 100;
  const { request, calls } = makeRequest(() => ({ status: 200, data: { version: (v += 1) } }));
  const run = () => gitLightScanOnce({ request, home, store, logImpl: () => {}, scanImpl: async () => ({ ok: true, facts: FACTS }) });
  await run();
  const firstRound = calls.map((c) => c.body.base_version);
  assert.deepEqual(firstRound, [0, 0], '两个 cwd 首次都是 0');
  const v1 = store.versions.get('~/projects/p1');
  const v2 = store.versions.get('~/projects/p2');
  assert.notEqual(v1, v2, '每个 cwd 各记一份版本（不串号）');
  await run();
  const secondRound = calls.slice(2).map((c) => c.body.base_version);
  assert.deepEqual(secondRound, [v1, v2], '第二轮的 base 必须等于各自上一轮的版本');
});

test('409 version_conflict：用 details.current_version 更新本地版本、丢弃本次 DTO、不重发', async () => {
  const home = homeWith(['p1']);
  const store = newStore({ versions: [['~/projects/p1', 3]] });
  const { request, calls } = makeRequest(() => httpError(409, 'version_conflict', { current_version: 9, base_version: 3 }));
  const logs = [];
  const out = await gitLightScanOnce({ request, home, store, logImpl: (lvl, msg, extra) => logs.push([lvl, msg, extra]), scanImpl: async () => ({ ok: true, facts: FACTS }) });
  assert.equal(out.conflicts, 1);
  assert.equal(calls.length, 1, '冲突后本轮不得再发第二次（丢弃 = 真丢弃，不重试队列）');
  assert.equal(store.versions.get('~/projects/p1'), 9, '以服务端回读到的真相为下一轮 base');
  assert.deepEqual(logs[0][1], 'git-light version conflict');
  // 下一轮：base_version = 9
  const r2 = makeRequest(() => ({ status: 200, data: { version: 10 } }));
  await gitLightScanOnce({ request: r2.request, home, store, logImpl: () => {}, scanImpl: async () => ({ ok: true, facts: FACTS }) });
  assert.equal(r2.calls[0].body.base_version, 9);
});

test('409 但 details 拿不到（旧 portal / 错误信封变了）⇒ 本地版本置 0，下一轮再试', async () => {
  const home = homeWith(['p1']);
  const store = newStore({ versions: [['~/projects/p1', 5]] });
  const { request } = makeRequest(() => httpError(409, 'version_conflict', undefined));
  await gitLightScanOnce({ request, home, store, logImpl: () => {}, scanImpl: async () => ({ ok: true, facts: FACTS }) });
  assert.equal(store.versions.get('~/projects/p1'), 0);
});

test('其它失败（5xx / 400 / 网络）⇒ 记 log 丢弃本轮：不动版本、不排队、不重试', async () => {
  const home = homeWith(['p1']);
  for (const err of [httpError(503, 'internal', undefined), httpError(400, 'validation_failed', undefined), httpError(0, 'network_error', undefined)]) {
    const store = newStore({ versions: [['~/projects/p1', 7]] });
    const { request, calls } = makeRequest(() => err);
    const logs = [];
    const out = await gitLightScanOnce({ request, home, store, logImpl: (l, m) => logs.push(m), scanImpl: async () => ({ ok: true, facts: FACTS }) });
    assert.equal(out.failed, 1);
    assert.equal(calls.length, 1, '一次都不许多（无重试队列）');
    assert.equal(store.versions.get('~/projects/p1'), 7, '失败不改版本');
    assert.ok(logs.includes('git-light report failed'));
  }
});

test('扫描失败的 cwd 本轮跳过：不发 PUT、不动版本，也不影响下一个 cwd', async () => {
  const home = homeWith(['bad', 'good']);
  const store = newStore();
  const { request, calls } = makeRequest(() => ({ status: 200, data: { version: 1 } }));
  const out = await gitLightScanOnce({
    request, home, store, logImpl: () => {},
    scanImpl: async ({ name }) => (name === 'bad' ? { ok: false, reason: 'timeout' } : { ok: true, facts: FACTS }),
  });
  assert.equal(out.failed, 1);
  assert.equal(out.reported, 1);
  assert.equal(calls.length, 1, '只有 good 发了 PUT');
  assert.equal(calls[0].body.cwd, '~/projects/good');
  assert.equal(store.versions.has('~/projects/bad'), false);
});

test('单飞：上一轮没完时并发触发只跑一次', async () => {
  const home = homeWith(['p1']);
  const store = newStore();
  let scans = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const scanImpl = async () => { scans += 1; await gate; return { ok: true, facts: FACTS }; };
  const { request } = makeRequest(() => ({ status: 200, data: { version: 1 } }));
  const a = gitLightScanOnce({ request, home, store, logImpl: () => {}, scanImpl });
  const b = await gitLightScanOnce({ request, home, store, logImpl: () => {}, scanImpl });
  assert.deepEqual(b, { skipped: 'in_flight' }, '第二次必须直接返回，不起第二个子进程');
  release();
  const ra = await a;
  assert.equal(ra.reported, 1);
  assert.equal(scans, 1);
  assert.equal(store.inFlight, false, '结束后必须解锁（否则一次异常就永久停摆）');
});

test('单飞解锁：扫描抛异常也不能把 in-flight 卡死', async () => {
  const home = homeWith(['p1']);
  const store = newStore();
  const { request } = makeRequest(() => ({ status: 200, data: { version: 1 } }));
  await gitLightScanOnce({ request, home, store, logImpl: () => {}, scanImpl: async () => { throw new Error('boom'); } })
    .then(() => assert.fail('异常应向上抛（由循环层记 log）'), () => {});
  assert.equal(store.inFlight, false);
  const ok = await gitLightScanOnce({ request, home, store, logImpl: () => {}, scanImpl: async () => ({ ok: true, facts: FACTS }) });
  assert.equal(ok.reported, 1, '上一轮炸了也要能继续下一轮');
});

test('run 终态后补采一次：onWorkerFinished ⇒ 真子进程扫描 ⇒ PUT /git-light（端到端，不是标志位推演）', async (t) => {
  // 项目落在 `FDE_HOME`（= tmp）里：`triggerGitLightAfterRun` 走的是默认 home，没有注入点。
  const dir = path.join(DEFAULT_HOME, 'projects', 'glrun');
  fs.mkdirSync(dir, { recursive: true });
  const { execFileSync } = await import('node:child_process');
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'init', '-q', '-b', 'main', dir]);
  fs.writeFileSync(path.join(dir, 'deliver.txt'), 'x');
  const gitLights = [];
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (opts.method === 'PUT' && u.endsWith('/git-light')) {
      gitLights.push(JSON.parse(opts.body));
      return { status: 200, text: async () => JSON.stringify({ version: gitLights.length }) };
    }
    if (u.endsWith('/state')) return { status: 200, text: async () => JSON.stringify({ state: 'finished' }) };
    if (u.endsWith('/artifact')) return { status: 200, text: async () => JSON.stringify({ artifact_id: 'a1' }) };
    return { status: 200, text: async () => '{}' };
  };
  t.after(() => {
    globalThis.fetch = savedFetch;
    agentd.gitLightState.versions.delete('~/projects/glrun');
    fs.rmSync(dir, { recursive: true, force: true });
  });
  agentd.gitLightState.versions.delete('~/projects/glrun');

  await agentd.onWorkerFinished({
    runId: '11111111-2222-3333-4444-555555555555', claimToken: 'ct-gl', attempt: 1, resume: false,
    worker: null, workerPid: null, exited: null, events: [], eventBytes: 0, flushTimer: null,
    inflight: false, finishing: false, dropped: false, dropReason: null, lastIpcAt: Date.now(), projectDir: dir,
  }, { ok: true, termination: { reason: 'end_turn' }, usage: { input_tokens: 0, output_tokens: 0 }, rounds: 0, final_text: '' });

  // 补采是 fire-and-forget（不阻塞终态）⇒ 等它出现，而不是假定它已在
  await waitFor(() => gitLights.length >= 1, { timeoutMs: 20000 });
  const body = gitLights[0];
  assert.equal(body.cwd, '~/projects/glrun');
  assert.equal(body.base_version, 0, '补采也要按版本账本走（本机首轮 = 0）');
  assert.deepEqual(Object.keys(body.facts).sort(), ['git_available', 'outer_repo_covered', 'partial', 'repos', 'truncated_repos']);
  assert.ok(body.facts.repos.some((r) => r.untracked_count >= 1), '刚跑完的 run 落的文件要在事实里');
});

test('补采落在飞的那一轮时不丢：pendingAfter 登记 ⇒ 那一轮结束后自动补一轮', async () => {
  const home = homeWith(['p1']);
  const store = newStore();
  const { request, calls } = makeRequest(() => ({ status: 200, data: { version: 1 } }));
  store.pendingAfter = true; // 模拟：周期扫描正在飞时，run 完成了
  await gitLightScanOnce({ request, home, store, logImpl: () => {}, scanImpl: async () => ({ ok: true, facts: FACTS }) });
  // 补的一轮是 finally 里 fire-and-forget（全链微任务，通常在这一行之前就已跑完）
  // ⇒ 断言「至少两轮 + 恰好两轮」，不断言中间时刻的计数（那是时序赌博）。
  await waitFor(() => calls.length >= 2);
  assert.equal(store.pendingAfter, false, '补过就要清零，否则会永远多跑一轮');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(calls.length, 2, '本轮 1 次 + 补 1 次 = 2 次（pendingAfter 不滚雪球）');
});

// ---------------------------------------------------------------------------
// 与 internalRequest 的接线（真实错误形状）
// ---------------------------------------------------------------------------

test('internalRequest 把服务端 409 的 error.details 挂到抛出的错误上（否则采集侧只能盲置 0）', async () => {
  const savedFetch = globalThis.fetch;
  const savedBase = agentd.testConfig; // 只读，防误改
  void savedBase;
  globalThis.fetch = async () => ({
    status: 409,
    // portal http.js 的 errorBody 形状
    text: async () => JSON.stringify({
      ok: false,
      error: { code: 'version_conflict', message: 'base_version=0 与当前快照版本不符（当前 12）', details: { current_version: 12, base_version: 0 } },
    }),
  });
  try {
    await assert.rejects(
      () => agentd.testInternalRequest('PUT', '/git-light', { body: { cwd: '~/projects/p1', base_version: 0, facts: FACTS } }),
      (err) => {
        assert.equal(err.status, 409);
        assert.equal(err.code, 'version_conflict');
        assert.deepEqual(err.details, { current_version: 12, base_version: 0 }, 'details 必须挂上');
        assert.equal(err.retryable, false, '409 一律不重试');
        return true;
      },
    );
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('409 的 details 一路走通：假 fetch ⇒ gitLightScanOnce ⇒ 本地版本变 12 且不发第二次', async () => {
  const home = homeWith(['p1']);
  const store = newStore();
  const savedFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async (url, opts = {}) => {
    fetches += 1;
    assert.match(String(url), /\/api\/internal\/git-light$/, `实际：${url}`);
    assert.match(String(opts.headers?.Authorization ?? ''), /^Bearer gl-secret-token$/, 'Bearer 由 internalRequest 加');
    const body = JSON.parse(opts.body);
    assert.deepEqual(Object.keys(body).sort(), ['base_version', 'cwd', 'facts']);
    return {
      status: 409,
      text: async () => JSON.stringify({ ok: false, error: { code: 'version_conflict', message: 'x', details: { current_version: 12 } } }),
    };
  };
  try {
    const out = await gitLightScanOnce({ home, store, logImpl: () => {}, scanImpl: async () => ({ ok: true, facts: FACTS }) });
    assert.equal(out.conflicts, 1);
    assert.equal(fetches, 1);
    assert.equal(store.versions.get('~/projects/p1'), 12);
  } finally {
    globalThis.fetch = savedFetch;
  }
});

test('baseUrl 已含 /api/internal ⇒ 请求路径是 /git-light（不重复拼前缀）', async () => {
  const home = homeWith(['p1']);
  const store = newStore();
  const savedFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, opts = {}) => {
    seen.push({ url: String(url), method: opts.method });
    return { status: 200, text: async () => JSON.stringify({ version: 1 }) };
  };
  try {
    await gitLightScanOnce({ home, store, logImpl: () => {}, scanImpl: async () => ({ ok: true, facts: FACTS }) });
    assert.equal(seen[0].method, 'PUT');
    assert.ok(seen[0].url.endsWith('/api/internal/git-light'), `实际 URL：${seen[0].url}`);
    assert.ok(!/\/api\/internal\/api\/internal/.test(seen[0].url), '前缀不能拼两次');
  } finally {
    globalThis.fetch = savedFetch;
  }
});

// ---------------------------------------------------------------------------
// issue #1275 复 audit（独立评审 2026-12-26）：`gitLightLoop` 旧版一次 `sleep(30s)` 再查 revoke，
// 而 `beginRevoke` 只置 `revokeReason`（不打断 sleep）、`main` 的 `Promise.all` 在等它返回
// ⇒ revoke 被拖到最多 30s+。修法是按 slice 睡、每片查一次。
// ---------------------------------------------------------------------------
test('revoke 已置位时 gitLightLoop 立刻返回（不睡满 interval、也不扫）', async () => {
  const { gitLightLoop, state } = agentd;
  const prev = state.revokeReason;
  state.revokeReason = 'revoked';
  let scanned = 0;
  const t0 = Date.now();
  try {
    await gitLightLoop({ intervalMs: 60_000, sliceMs: 20, scanOnce: async () => { scanned += 1; } });
    assert.equal(scanned, 0, 'revoke 后不该再扫描');
    assert.ok(Date.now() - t0 < 1000, `必须在 1s 内返回（实际 ${Date.now() - t0}ms）`);
  } finally {
    state.revokeReason = prev;
  }
});

test('revoke 在等待切片里置位 ⇒ 循环在下一切片返回（不等到 interval 走完）', async () => {
  const { gitLightLoop, state } = agentd;
  const prev = state.revokeReason;
  state.revokeReason = null;
  let scanned = 0;
  const t0 = Date.now();
  setTimeout(() => { state.revokeReason = 'revoked'; }, 30);
  try {
    await gitLightLoop({ intervalMs: 60_000, sliceMs: 20, scanOnce: async () => { scanned += 1; } });
    assert.equal(scanned, 0);
    assert.ok(Date.now() - t0 < 1000, `切片里发现 revoke 就必须收敛（实际 ${Date.now() - t0}ms）`);
  } finally {
    state.revokeReason = prev;
  }
});
