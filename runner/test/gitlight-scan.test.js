// 单测：runner/lib/git-light.js（issue #1275 采集侧）。
//
// 判据逐条搬自 #1272 之前的 `portal/test/gitlight.test.js`（`git show 0c30da64:portal/test/gitlight.test.js`，
// 36 条 D9 判据）：**判定语义不变，只是断言的对象从"灯"换成"事实"**——旧断言 `light/reason` 的地方
// 新断言 `check_state/tracked_count/untracked_count/no_commits/has_content/nested_count/status_truncated/push_state`，
// 因为颜色聚合搬到了 portal 读侧（#1276）。用例名保留旧语义（括注旧 reason）。
//
// 隔离约定（docs/testing.md §2.1）：夹具一律 mkdtemp（前缀 erix-gitlight-*，scripts/check-tmp-hygiene.mjs
// 数的就是这个名字）+ afterEach 统一 rm；真实 git 建夹具；不碰真实用户空间。
//
// ⚠ 降权怎么在单测里跑真 git：`workerUid` 一律注入 `process.getuid()` ⇒ `buildGitLightGitCommand` 走
// dev 分支（省 `--reuid/--regid/--init-groups`，**保留清 caps 三项**，同 #1290 `buildWorkerSpawn`），
// 于是 setpriv、argv、最小 env 全都是真的，只有"换 UID"这步在本机跳过。
// 换不动 UID 的完整降权路径另有一条用例专门钉它 **fail-closed**（绝不假装干净）。

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildGitLightGitCommand,
  parseCliArgs,
  scanGitLight,
  GIT_LIGHT_MAX_REPOS,
  GIT_LIGHT_SCAN_BUDGET_MS,
  GIT_STATUS_MAX_ENTRIES,
  GIT_LIGHT_TOTAL_BUDGET_MS,
  SCAN_EXCLUDE_DIRS,
  SCAN_MAX_DEPTH,
  GIT_LIGHT_FACT_FIELDS,
  GIT_LIGHT_REPO_FIELDS,
  GIT_LIGHT_CHECK_STATES,
  GIT_LIGHT_PUSH_STATES,
} from '../lib/git-light.js';

const MODULE_PATH = fileURLToPath(new URL('../lib/git-light.js', import.meta.url));
const GIT_ID = ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false'];
const UID = typeof process.getuid === 'function' ? process.getuid() : 1002;
const GID = typeof process.getgid === 'function' ? process.getgid() : 1000;

/** GIT_ID 必须放在**子命令之前**（`-c` 是 git 级选项）——写成 `git init -c ...` 会直接报 unknown option。 */
function git(args, cwd) {
  return execFileSync('git', [...GIT_ID, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// ---- 夹具生命周期：一律 mkdtemp + afterEach rm，不依赖进程退出清理 ----
const tmpRoots = [];
function trackTmp(dir) {
  tmpRoots.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpRoots.length > 0) {
    // 不用 force 吞错：rm 失败就当场报，不拿"尽力了"冒充清干净了。
    fs.rmSync(tmpRoots.pop(), { recursive: true, maxRetries: 3 });
  }
});

/** 夹具根：`<tmp>/projects`（等价旧夹具的 `<root>/alice/projects`，容器里就是 `<CFG.home>/projects`）。 */
function tmpProjects() {
  const root = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'erix-gitlight-')));
  const projects = path.join(root, 'projects');
  fs.mkdirSync(projects, { recursive: true });
  return { root, projects };
}

/** 在 projects/<name> 建一个仓库；opts.commits>0 时写 N 个提交并干净收尾。 */
function makeRepo(projects, name, { commits = 0, remote = null } = {}) {
  const dir = path.join(projects, name);
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q', '-b', 'main'], dir);
  for (let i = 0; i < commits; i++) {
    fs.writeFileSync(path.join(dir, `f${i}.txt`), `${i}\n`);
    git(['add', '-A'], dir);
    git(['commit', '-q', '-m', `c${i}`], dir);
  }
  if (remote) {
    git(['remote', 'add', 'origin', remote], dir);
    git(['config', 'branch.main.remote', 'origin'], dir);
    git(['config', 'branch.main.merge', 'refs/heads/main'], dir);
  }
  return dir;
}

/** 造一个"已推送且干净"的仓库：bare 当远端 + clone + commit + push。 */
function makeSyncedRepo(projects, name) {
  const bare = path.join(projects, `${name}-remote.git`);
  fs.mkdirSync(bare, { recursive: true });
  git(['init', '-q', '--bare', '-b', 'main'], bare);
  const dir = path.join(projects, name);
  git(['clone', '-q', bare, dir], projects);
  fs.writeFileSync(path.join(dir, 'a.txt'), '1\n');
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'init'], dir);
  git(['push', '-q', '-u', 'origin', 'main'], dir);
  return { dir, bare };
}

/** 扫 `<projects>/<name>`（默认走 dev 分支降权 ⇒ 真 git 能跑）。 */
const scan = (projects, name = 'p1', extra = {}) =>
  scanGitLight({ root: path.join(projects, name), workerUid: UID, workerGid: GID, ...extra });

/** 取某条仓库事实（`rel` 是仓库相对扫描根的路径，根仓库为 `''`）。 */
function repoOf(facts, rel) {
  const r = facts.repos.find((x) => x.rel === rel);
  assert.ok(r, `事实里没有仓库 ${JSON.stringify(rel)}：${JSON.stringify(facts.repos.map((x) => x.rel))}`);
  return r;
}

/** `now()` 桩：前 `expireAfterCalls` 次返回 0，之后跳到 +jump（预算"到点"的可控版）。 */
function makeNow({ expireAfterCalls = Infinity, jump = 1e9, base = 0 } = {}) {
  let n = 0;
  return () => (++n > expireAfterCalls ? base + jump : base);
}

// ---------------------------------------------------------------------------
// 事实 DTO 形状（与 #1274 portal/src/internal.js 的白名单逐字对齐）
// ---------------------------------------------------------------------------

test('facts 键集与 #1274 白名单逐字相等（键一个不多一个不少，含枚举取值集）', async () => {
  // 期望键集**在这里写死一遍**（不 import internal.js：runner 不依赖 portal），
  // 于是「portal 改了白名单而采集侧没跟」会同时挂两边测试，而不是静默漂移。
  assert.deepEqual([...GIT_LIGHT_FACT_FIELDS], ['partial', 'git_available', 'outer_repo_covered', 'truncated_repos', 'repos']);
  assert.deepEqual([...GIT_LIGHT_REPO_FIELDS], [
    'rel', 'branch', 'no_commits', 'has_content', 'nested_count', 'tracked_count', 'untracked_count',
    'status_truncated', 'check_state', 'push_state', 'has_remote', 'head_sha',
  ]);
  assert.deepEqual([...GIT_LIGHT_CHECK_STATES], ['ok', 'busy', 'unreadable', 'unchecked_partial', 'git_unavailable']);
  assert.deepEqual([...GIT_LIGHT_PUSH_STATES], ['synced', 'unpushed_or_diverged', 'unknown']);

  const { projects } = tmpProjects();
  makeRepo(projects, 'p1', { commits: 1 });
  const facts = await scan(projects);
  assert.deepEqual(Object.keys(facts).sort(), [...GIT_LIGHT_FACT_FIELDS].sort());
  assert.equal(typeof facts.partial, 'boolean');
  assert.equal(typeof facts.git_available, 'boolean');
  assert.equal(typeof facts.outer_repo_covered, 'boolean');
  assert.equal(Number.isInteger(facts.truncated_repos) && facts.truncated_repos >= 0, true);
  for (const r of facts.repos) {
    assert.deepEqual(Object.keys(r).sort(), [...GIT_LIGHT_REPO_FIELDS].sort(), '每条仓库事实的键必须与白名单逐一相同');
    assert.ok(GIT_LIGHT_CHECK_STATES.includes(r.check_state));
    assert.ok(GIT_LIGHT_PUSH_STATES.includes(r.push_state));
    // has_remote（fix-270102-32 B3 补格）：采集侧必须恒产出布尔（portal 侧白名单同尺）。
    assert.ok(typeof r.has_remote === 'boolean', 'has_remote 只能是布尔');
    assert.ok(typeof r.branch === 'string' || r.branch === null);
    // head_sha（PR #1385 评审补格）：形状在采集侧就不产出非法值（portal 侧 400 的判据同尺）。
    assert.ok(r.head_sha === null || /^[0-9a-f]{40}$/.test(r.head_sha), 'head_sha 只能是 null 或 40 位小写 hex');
    if (r.no_commits) assert.equal(r.head_sha, null, 'no_commits ⇒ head_sha 必为 null（同一份 HEAD 事实的两个说法）');
    // rel 的约束（portal 侧 400 的判据，采集侧就不该产出非法值）
    assert.ok(!r.rel.startsWith('/'), 'rel 不许 / 开头');
    assert.ok(!r.rel.split('/').includes('..'), 'rel 不许 ..');
    assert.ok(r.rel.length <= 1024);
    assert.ok(!/[\x00-\x1f\x7f]/.test(r.rel));
  }
});

test('head_sha（PR #1385 评审补格，#1244 切片 5 文档门禁钉 commit 的事实源）：有提交 ⇒ 逐字 HEAD sha；0 提交 ⇒ null；detached ⇒ HEAD 内容 sha', async () => {
  const { projects } = tmpProjects();
  const dir = makeRepo(projects, 'p1', { commits: 2 });
  const realHead = git(['rev-parse', 'HEAD'], dir).trim();
  const facts = await scan(projects);
  assert.equal(repoOf(facts, '').head_sha, realHead, '纯文本读 HEAD/ref 得到的 sha 必须与 git rev-parse 逐字相等');

  // 0 提交：没有 HEAD 可读 ⇒ null（缺是事实，与 no_commits=true 同源同义）。
  const p2 = tmpProjects().projects;
  makeRepo(p2, 'empty', { commits: 0 });
  const f2 = await scan(p2, 'empty');
  assert.equal(repoOf(f2, '').no_commits, true);
  assert.equal(repoOf(f2, '').head_sha, null);

  // detached HEAD：branch 不猜（null），但 head_sha 照报（HEAD 文件本身就是 sha）。
  git(['checkout', '-q', '--detach'], dir);
  const f3 = await scan(projects);
  const r3 = repoOf(f3, '');
  assert.equal(r3.branch, null);
  assert.equal(r3.head_sha, realHead);
});

test('SCAN_EXCLUDE_DIRS 与 runner/lib/artifacts.js 的 EXCLUDE_DIRS 逐字同步（跨包不 import，靠哨兵钉）', () => {
  const src = fs.readFileSync(fileURLToPath(new URL('../lib/artifacts.js', import.meta.url)), 'utf8');
  const m = /const EXCLUDE_DIRS = new Set\(\[([^\]]*)\]\)/.exec(src);
  assert.ok(m, 'artifacts.js 的 EXCLUDE_DIRS 字面量被重构了，请同步本哨兵');
  const theirs = m[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
  assert.deepEqual([...SCAN_EXCLUDE_DIRS].sort(), [...theirs].sort());
});

// ---------------------------------------------------------------------------
// 降权命令（纯函数，不依赖能否真降权）
// ---------------------------------------------------------------------------

test('buildGitLightGitCommand：setpriv 全套 + 两个 -c + --no-optional-locks 在子命令之前 + -uall 在之后', () => {
  const { file, argv, env } = buildGitLightGitCommand(['status', '--porcelain', '-uall'], {
    workerUid: 1002, workerGid: 1000, repoAbs: '/home/erix/projects/p1', pathEnv: '/usr/bin', currentUid: 1001,
  });
  assert.equal(file, 'setpriv');
  assert.ok(argv.includes('--reuid=1002'), '必须切到 worker UID');
  assert.ok(argv.includes('--regid=1000'), '必须切到 worker GID');
  assert.ok(argv.includes('--init-groups'));
  // 清 caps 三项（同 #1290 buildWorkerSpawn）
  assert.ok(argv.includes('--inh-caps=-all'));
  assert.ok(argv.includes('--ambient-caps=-all'));
  assert.ok(argv.includes('--no-new-privs'));
  // git 级选项必须在子命令之前（写错位置 = unknown option = 所有仓库都变「未检查」）
  const gi = argv.indexOf('git'); const si = argv.indexOf('status');
  assert.ok(gi >= 0 && si > gi, 'git 之后才是子命令');
  assert.ok(argv.indexOf('--no-optional-locks') < si, '--no-optional-locks 必须在 status 之前');
  assert.ok(argv.indexOf('-uall') > si, '-uall 必须在 status 之后（折叠条不是文件，-u 会抹掉未跟踪）');
  assert.ok(argv.indexOf('-uno') === -1, '绝不允许 -uno（那正是会撒谎的那一位）');
  // 两个 -c：关 fsmonitor（会 fork 外部程序）+ **精确** safe.directory（不是 `*`）
  const cs = [];
  for (let i = 0; i < argv.length; i++) if (argv[i] === '-c') cs.push(argv[i + 1]);
  assert.deepEqual(cs, ['core.fsmonitor=false', 'safe.directory=/home/erix/projects/p1']);
  assert.ok(!argv.includes('-c') || !cs.some((v) => v === 'safe.directory=*'), 'safe.directory 必须给精确路径');
  const ci = argv.indexOf('-C');
  assert.equal(argv[ci + 1], '/home/erix/projects/p1');
  assert.ok(ci < si, '-C 也在子命令之前');
  // env 是白名单：token / NODE_OPTIONS / LD_* 一概不进
  assert.deepEqual(Object.keys(env).sort(), ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT', 'HOME', 'LC_ALL', 'PATH']);
  assert.equal(env.HOME, '/nonexistent');
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(env.GIT_CONFIG_GLOBAL, '/dev/null');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.LC_ALL, 'C');
  assert.equal(env.PATH, '/usr/bin');
});

test('buildGitLightGitCommand：dev 分支（currentUid === workerUid）省身份三项、保留清 caps 三项', () => {
  const { argv } = buildGitLightGitCommand(['status', '--porcelain', '-uall'], {
    workerUid: 1000, workerGid: 1000, repoAbs: '/tmp/x', pathEnv: '/usr/bin', currentUid: 1000,
  });
  assert.ok(!argv.some((a) => a.startsWith('--reuid=')), '本机同 uid 时不能带 --reuid（非 root 会 EPERM）');
  assert.ok(!argv.some((a) => a.startsWith('--regid=')));
  assert.ok(!argv.includes('--init-groups'));
  assert.ok(argv.includes('--inh-caps=-all') && argv.includes('--ambient-caps=-all') && argv.includes('--no-new-privs'),
    '清 caps 三项任何时候都不能省');
});

test('buildGitLightGitCommand：getuid 拿不到（非 POSIX）时按完整降权路径拼（fail-closed）', () => {
  const { argv } = buildGitLightGitCommand(['status'], { workerUid: 1002, workerGid: 1000, repoAbs: '/tmp/x', pathEnv: '/usr/bin', currentUid: null });
  assert.ok(argv.some((a) => a.startsWith('--reuid=')));
});

// ---------------------------------------------------------------------------
// 四态判定（§1 判定表；括注旧 reason）
// ---------------------------------------------------------------------------

test('无仓库 ⇒ repos 空、outer_repo_covered=false（不是脏，也不是干净）', async () => {
  const { projects } = tmpProjects();
  fs.mkdirSync(path.join(projects, 'p1'), { recursive: true });
  const facts = await scan(projects);
  assert.deepEqual(facts.repos, []);
  assert.equal(facts.outer_repo_covered, false);
  assert.equal(facts.partial, false, '完整扫完且确实没有仓库 ⇒ 不是「没扫完」');
});

test('根无 .git 但上层（~/projects）是仓库 ⇒ outer_repo_covered=true（§4.1，不能让 status 把整个用户空间算成脏）', async () => {
  const { projects } = tmpProjects();
  git(['init', '-q', '-b', 'main'], projects); // 用户曾在 ~/projects 这一层 init 过
  fs.mkdirSync(path.join(projects, 'p1'), { recursive: true });
  fs.writeFileSync(path.join(projects, 'p1', 'loose.txt'), 'x');
  const facts = await scan(projects);
  assert.equal(facts.outer_repo_covered, true, '必须如实说"被上层仓库覆盖"');
  assert.deepEqual(facts.repos, []);
});

test('0 提交 + 有内容 ⇒ no_commits=true + has_content=true（"一点兜底都没有"，不依赖 status 输出）', async () => {
  const { projects } = tmpProjects();
  makeRepo(projects, 'p1', { commits: 0 });
  fs.writeFileSync(path.join(projects, 'p1', 'src.js'), 'x');
  const r = repoOf(await scan(projects), '');
  assert.equal(r.no_commits, true);
  assert.equal(r.has_content, true);
  assert.equal(r.check_state, 'ok', '这条判定是纯文本给的，与 status 是否跑成无关');
});

test('0 提交 + 空目录 ⇒ has_content=false（别把刚 init 的空目录算成脏）', async () => {
  const { projects } = tmpProjects();
  makeRepo(projects, 'p1', { commits: 0 });
  const r = repoOf(await scan(projects), '');
  assert.equal(r.no_commits, true);
  assert.equal(r.has_content, false);
});

test('已跟踪文件被改 ⇒ tracked_count=1 + push_state=unknown（旧 uncommitted：脏了就没判推送）', async () => {
  const { projects } = tmpProjects();
  const dir = makeRepo(projects, 'p1', { commits: 1 });
  fs.writeFileSync(path.join(dir, 'f0.txt'), 'dirty\n');
  const r = repoOf(await scan(projects), '');
  assert.equal(r.check_state, 'ok');
  assert.equal(r.tracked_count, 1);
  assert.equal(r.untracked_count, 0);
  assert.equal(r.push_state, 'unknown');
});

test('只有未跟踪新文件 ⇒ untracked_count=1（这正是 -uno 会抹掉、从而撒谎的那一位）', async () => {
  const { projects } = tmpProjects();
  const dir = makeRepo(projects, 'p1', { commits: 1 });
  fs.writeFileSync(path.join(dir, 'new-from-agent.js'), 'work\n');
  const r = repoOf(await scan(projects), '');
  assert.equal(r.tracked_count, 0);
  assert.equal(r.untracked_count, 1, '若实现退回 -uno，这条会漏掉未跟踪');
  assert.equal(r.push_state, 'unknown');
});

test('未跟踪目录要展开计入（git 默认把整目录折叠成 `?? dir/`，折叠条不是文件）', async () => {
  const { projects } = tmpProjects();
  const dir = makeRepo(projects, 'p1', { commits: 1 });
  fs.mkdirSync(path.join(dir, 'newdir', 'deeper'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'newdir', 'deeper', 'x.txt'), 'x');
  const r = repoOf(await scan(projects), '');
  assert.ok(r.untracked_count >= 1);
});

test('干净 + 无远端 ⇒ push_state=unknown（旧 no_remote：没远端就无从承诺已推送）', async () => {
  const { projects } = tmpProjects();
  makeRepo(projects, 'p1', { commits: 2 });
  const r = repoOf(await scan(projects), '');
  assert.equal(r.check_state, 'ok');
  assert.equal(r.tracked_count, 0);
  assert.equal(r.push_state, 'unknown');
});

test('干净且与远端一致 ⇒ push_state=synced + git_available=true（唯一能给绿的形状，聚合在 #1276）', async () => {
  const { projects } = tmpProjects();
  makeSyncedRepo(projects, 'p1');
  const facts = await scan(projects);
  const r = repoOf(facts, '');
  assert.equal(r.push_state, 'synced');
  assert.equal(r.check_state, 'ok');
  assert.equal(facts.git_available, true);
  assert.equal(facts.partial, false, '已扫完、已判完 ⇒ 读侧才有资格显绿');
});

test('有提交未推送 ⇒ push_state=unpushed_or_diverged（不猜方向；拿 HEAD 跟自己的分支比会误判 synced）', async () => {
  const { projects } = tmpProjects();
  const { dir } = makeSyncedRepo(projects, 'p1');
  fs.writeFileSync(path.join(dir, 'b.txt'), '2\n');
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'local only'], dir);
  const r = repoOf(await scan(projects), '');
  assert.equal(r.push_state, 'unpushed_or_diverged');
});

test('配了 upstream 但从未 fetch（无远端跟踪 ref）⇒ push_state=unknown（旧 never_fetched：不得承诺已推送）', async () => {
  const { projects } = tmpProjects();
  makeRepo(projects, 'p1', { commits: 1, remote: 'file:///nonexistent/remote.git' });
  const r = repoOf(await scan(projects), '');
  assert.equal(r.push_state, 'unknown');
});

test('分支没有 upstream（有 remote 但 branch 未配）⇒ push_state=unknown（旧 no_upstream）', async () => {
  const { projects } = tmpProjects();
  const dir = makeRepo(projects, 'p1', { commits: 1 });
  git(['remote', 'add', 'origin', 'file:///nonexistent/o.git'], dir); // 只加 remote，不配 branch.*.merge
  const r = repoOf(await scan(projects), '');
  assert.equal(r.push_state, 'unknown');
});

test('.git/index.lock 存在 ⇒ check_state=busy（git 正在操作，此刻不是"干净"）', async () => {
  const { projects } = tmpProjects();
  const dir = makeRepo(projects, 'p1', { commits: 1 });
  fs.writeFileSync(path.join(dir, 'f0.txt'), 'dirty\n'); // 本来是脏的：busy 优先，不去猜
  fs.writeFileSync(path.join(dir, '.git', 'index.lock'), '');
  try {
    const r = repoOf(await scan(projects), '');
    assert.equal(r.check_state, 'busy');
    assert.equal(r.tracked_count, 0, 'busy 时一条都没读');
  } finally {
    fs.rmSync(path.join(dir, '.git', 'index.lock'));
  }
});

test('跑完不得新增 .git/index.lock（--no-optional-locks 的位置错了这条必红）', async () => {
  const { projects } = tmpProjects();
  const dir = makeRepo(projects, 'p1', { commits: 1 });
  fs.writeFileSync(path.join(dir, 'new.txt'), 'x');
  await scan(projects);
  assert.equal(fs.existsSync(path.join(dir, '.git', 'index.lock')), false,
    '扫描必须只读：--no-optional-locks 被 git 认了才不会有 index.lock');
});

test('git 二进制不存在 ⇒ git_available=false + check_state=git_unavailable，绝不"看不见就当干净"', async () => {
  const { projects } = tmpProjects();
  const dir = makeRepo(projects, 'p1', { commits: 1 });
  fs.writeFileSync(path.join(dir, 'new.txt'), 'x'); // 本来是脏的
  const facts = await scan(projects, 'p1', { gitBin: 'definitely-not-a-git-binary-xyz' });
  assert.equal(facts.git_available, false);
  assert.equal(facts.partial, true, '没判完 ⇒ 读侧不得显绿');
  assert.equal(repoOf(facts, '').check_state, 'git_unavailable');
});

test('切不动 UID 的完整降权路径 ⇒ fail-closed（unchecked_partial），绝不回退成 agentd 身份或假装干净', async () => {
  const { projects } = tmpProjects();
  const dir = makeRepo(projects, 'p1', { commits: 1 });
  fs.writeFileSync(path.join(dir, 'new.txt'), 'x');
  // 注入一个几乎必然切不动的 UID（本机不存在 / CI 非 root）⇒ setpriv 失败
  const facts = await scan(projects, 'p1', { workerUid: 60001, workerGid: 60001 });
  const r = repoOf(facts, '');
  assert.equal(r.check_state, 'unchecked_partial', '起不来 = 没判完，不是干净、也不是脏');
  assert.equal(facts.partial, true);
});

test('.git 是读不懂的文件 ⇒ check_state=unreadable（不 404、不猜）', async () => {
  const { projects } = tmpProjects();
  const dir = path.join(projects, 'p1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.git'), 'total-garbage-not-a-gitdir-link\n');
  const facts = await scan(projects);
  assert.equal(repoOf(facts, '').check_state, 'unreadable');
  assert.equal(facts.partial, true);
});

test('refs 被打包进 packed-refs 后仍能判 synced（只看 refs/ 目录必误判成从未同步）', async () => {
  const { projects } = tmpProjects();
  const { dir } = makeSyncedRepo(projects, 'p1');
  git(['pack-refs', '--all'], dir);
  // 前提自检：松散 ref 确实没了（否则这条测的是个寂寞）
  assert.equal(fs.existsSync(path.join(dir, '.git', 'refs', 'heads', 'main')), false, '松散 ref 应已被打包');
  assert.equal(fs.existsSync(path.join(dir, '.git', 'packed-refs')), true);
  assert.equal(repoOf(await scan(projects), '').push_state, 'synced');
});

test('linked worktree（.git 是文件）：commondir 要解到 common dir，否则新分支误判成「从未同步」', async () => {
  const { projects } = tmpProjects();
  const { dir } = makeSyncedRepo(projects, 'p1');
  const wt = path.join(projects, 'p1-wt');
  git(['worktree', 'add', '-q', '-b', 'wt-branch', wt, 'main'], dir);
  trackTmp(wt);
  // 夹具布局自检：只钉「与布局无关」的部分（新版 git 会在 per-worktree 目录里也建一个 refs/ 空壳，
  // 钉「worktree 里没有 refs/」会因 git 版本而异）——refs 可能在哪，由实现两处都找 + common 优先兜住。
  assert.equal(fs.statSync(path.join(wt, '.git')).isFile(), true, '.git 必须是 gitdir 文件');
  assert.equal(fs.existsSync(path.join(wt, '.git', 'commondir')), false, 'per-worktree 目录里 HEAD 直接可见（.git 是文件不是目录）');
  const gitdir = /gitdir:\s*(\S+)/.exec(fs.readFileSync(path.join(wt, '.git'), 'utf8'))[1];
  assert.equal(fs.existsSync(path.resolve(wt, gitdir, 'commondir')), true, 'commondir 存在 ⇒ 本用例测的是 worktree 路径');
  // 新分支没有任何 upstream ⇒ unknown（旧 reason 'no_upstream'）。曾经长着一个「在 worktree 目录里
  // 造 main 的 sha」的分支，钉的是 common dir 未命中时回退 worktree refs/ 的巧合；那个巧合会把
  // 陈旧 sha 当当前分支 sha（HEAD 明明指着 wt-branch）。
  const r = repoOf(await scan(projects, 'p1-wt'), '');
  assert.equal(r.branch, 'wt-branch', 'HEAD 必须从 per-worktree 目录读到');
  assert.equal(r.push_state, 'unknown');
});

test('一个目录三个 git、根空壳（0 提交 + 只有别的仓库）⇒ nested_count 记下来（旧 shell，读侧据此排除聚合）', async () => {
  const { projects } = tmpProjects();
  const dir = path.join(projects, 'p1');
  fs.mkdirSync(dir, { recursive: true });
  git(['init', '-q', '-b', 'main'], dir); // 根仓库：0 提交、无提交、无 stash、无远端
  makeRepo(projects, 'p1/frontend', { commits: 2 });
  makeRepo(projects, 'p1/backend', { commits: 2 });
  makeRepo(projects, 'p1/infra', { commits: 2 });
  const bd = path.join(dir, 'backend');
  fs.writeFileSync(path.join(bd, 'f0.txt'), 'dirty\n');
  const facts = await scan(projects);
  assert.equal(repoOf(facts, 'backend').tracked_count, 1, 'backend 自己脏，事实必须带得出来');
  const root = repoOf(facts, '');
  assert.equal(root.no_commits, true);
  assert.equal(root.tracked_count, 0);
  assert.equal(root.untracked_count, 0, '未跟踪的全是别的仓库 ⇒ 尾斜杠条目，不算未跟踪');
  assert.ok(root.nested_count >= 3, '嵌套仓库边界（旧 shell 判据）由 nested_count 承载');
});

test('深度 2 的仓库必须可见（root/a/b/.git ⇒ rel "a/b"），且深度上限不算 partial', async () => {
  const { projects } = tmpProjects();
  const b = path.join(projects, 'p1', 'a', 'b');
  fs.mkdirSync(b, { recursive: true });
  git(['init', '-q', '-b', 'main'], b);
  fs.writeFileSync(path.join(b, 'f.txt'), 'x');
  const facts = await scan(projects);
  assert.equal(repoOf(facts, 'a/b').untracked_count, 1);
  assert.equal(facts.partial, false, '深度上限是范围决定，不算「没扫完」');
  assert.equal(SCAN_MAX_DEPTH, 2);
});

test('深度 2 的候选目录也必须计预算（否则深度 1 里塞十万个目录时"预算"名存实亡）', async () => {
  const { projects } = tmpProjects();
  for (let i = 0; i < 40; i++) fs.mkdirSync(path.join(projects, 'p1', 'grp', `d${i}`), { recursive: true });
  const facts = await scan(projects, 'p1', { now: makeNow({ expireAfterCalls: 10 }) });
  assert.equal(facts.partial, true,
    '扫描根自身（startedAt/deadline 之外）只花 2 次 now()，第 10 次才到期 ⇒ 深度 2 目录确实被计过预算');
  void GIT_LIGHT_SCAN_BUDGET_MS;
});

test('深度 3 的仓库不可见（范围边界：只对 2 级以内负责）且不算 partial', async () => {
  const { projects } = tmpProjects();
  makeRepo(projects, 'p1', { commits: 1 });
  const deep = path.join(projects, 'p1', 'nest', 'deep', 'proj');
  fs.mkdirSync(deep, { recursive: true });
  git(['init', '-q', '-b', 'main'], deep);
  fs.writeFileSync(path.join(deep, 'f.txt'), 'x');
  const facts = await scan(projects);
  assert.equal(facts.repos.find((r) => r.rel === 'nest/deep/proj'), undefined);
  assert.equal(facts.repos.length, 1);
  assert.equal(facts.partial, false, '深度上限不算没扫完');
});

test('.gitmodules 声明的仓库要再往里看（子模块是被声明的，不是野生的）', async () => {
  const { projects } = tmpProjects();
  const a = makeRepo(projects, 'p1/a', { commits: 1 });
  // 空 .gitmodules 即可（只测发现）；必须提交，否则 a 自身变未跟踪脏，会抢走「a/b 被扫到」这个结论
  fs.writeFileSync(path.join(a, '.gitmodules'), '[submodule "b"]\n\tpath = b\n');
  git(['add', '-A'], a);
  git(['commit', '-q', '-m', 'declare submodule'], a);
  const b = path.join(a, 'b');
  fs.mkdirSync(b, { recursive: true });
  git(['init', '-q', '-b', 'main'], b);
  fs.writeFileSync(path.join(b, 'f.txt'), 'x');
  const facts = await scan(projects, 'p1');
  assert.ok(facts.repos.find((r) => r.rel === 'a/b'), '.gitmodules 例外生效 ⇒ 深度 2 的子模块在事实里');
  assert.equal(facts.partial, false);
});

test('node_modules 与 .notes 一律排除（第三方仓库不是用户资产）', async () => {
  const { projects } = tmpProjects();
  const dir = makeRepo(projects, 'p1', { commits: 1 });
  for (const d of ['node_modules', '.notes']) {
    const h = path.join(dir, d, 'hidden');
    fs.mkdirSync(h, { recursive: true });
    git(['init', '-q', '-b', 'main'], h);
    fs.writeFileSync(path.join(h, 'f.txt'), 'x');
  }
  const facts = await scan(projects);
  assert.equal(facts.repos.length, 1, 'node_modules/.notes 里的仓库不参与');
});

test('仓库数封顶：超出 GIT_LIGHT_MAX_REPOS 的部分 truncated_repos 计数、partial=true（保守：不猜）', async () => {
  const { projects } = tmpProjects();
  fs.mkdirSync(path.join(projects, 'p1'), { recursive: true });
  for (let i = 0; i < GIT_LIGHT_MAX_REPOS + 2; i++) makeRepo(projects, `p1/r${i}`, { commits: 1 });
  const dirty = path.join(projects, 'p1', 'r0', 'f0.txt');
  fs.writeFileSync(dirty, 'dirty\n');
  const facts = await scan(projects, 'p1', { now: makeNow() });
  assert.equal(facts.truncated_repos, 2);
  assert.equal(facts.repos.length, GIT_LIGHT_MAX_REPOS);
  assert.equal(facts.partial, true);
  assert.ok(facts.repos.some((r) => r.tracked_count > 0), '真脏的必须在事实里（截断不抹已证实的脏）');
});

test('发现阶段就 partial 且 0 仓库 ⇒ partial=true（不能把"没找到"说成"确实没有"）', async () => {
  const { projects } = tmpProjects();
  fs.mkdirSync(path.join(projects, 'p1', 'sub'), { recursive: true });
  // now() 调用序：1=startedAt，2=deadline，3=第一个子目录的预算检查 ⇒ 到期后一个都没看
  const facts = await scan(projects, 'p1', { now: makeNow({ expireAfterCalls: 2 }) });
  assert.equal(facts.repos.length, 0);
  assert.equal(facts.partial, true);
});

test('不泄漏 remote URL 与凭据（config 原文不外传，URL 可能内嵌 user:token@）', async () => {
  const { projects } = tmpProjects();
  const dir = makeRepo(projects, 'p1', {
    commits: 1,
    remote: 'https://user:ghp_SECRET123@github.com/acme/p1.git',
  });
  void dir;
  const facts = await scan(projects);
  const json = JSON.stringify(facts);
  assert.ok(!json.includes('ghp_SECRET123'), '凭据不能出现在上报里');
  assert.ok(!json.includes('github.com'), 'remote URL 本身也不外传');
});

test('扫描根不存在 / 根是 symlink ⇒ 抛 not_found（不扫、不猜）', async () => {
  const { projects } = tmpProjects();
  await assert.rejects(() => scan(projects, 'nope'), (err) => err.code === 'not_found');
  const real = makeRepo(projects, 'real', { commits: 1 });
  fs.symlinkSync(real, path.join(projects, 'p1'), 'dir'); // 根本身是 symlink ⇒ 一律拒（旧测试 15 同形状）
  await assert.rejects(() => scan(projects, 'p1'), (err) => err.code === 'not_found');
});

test('脏条目超过 GIT_STATUS_MAX_ENTRIES ⇒ status_truncated=true 但 check_state 仍是 ok（最脏的一档不是"没判完"）', async () => {
  const { projects } = tmpProjects();
  const dir = makeRepo(projects, 'p1', { commits: 1 });
  for (let i = 0; i < GIT_STATUS_MAX_ENTRIES + 10; i++) fs.writeFileSync(path.join(dir, `u${String(i).padStart(3, '0')}.txt`), 'x');
  const r = repoOf(await scan(projects), '');
  assert.equal(r.check_state, 'ok', '亲眼看见 ≥50 条脏条目 ⇒ 结论确定');
  assert.equal(r.status_truncated, true);
  assert.ok(r.untracked_count >= GIT_STATUS_MAX_ENTRIES);
  assert.equal(r.push_state, 'unknown', '脏 ⇒ 没判推送');
});

test('已跟踪脏条目超过 50 条同样算「已判定」', async () => {
  const { projects } = tmpProjects();
  const dir = makeRepo(projects, 'p1');
  const N = 55;
  for (let i = 0; i < N; i++) fs.writeFileSync(path.join(dir, `t${String(i).padStart(3, '0')}.txt`), 'orig\n');
  git(['add', '-A'], dir);
  git(['commit', '-q', '-m', 'seed'], dir);
  for (let i = 0; i < N; i++) fs.writeFileSync(path.join(dir, `t${String(i).padStart(3, '0')}.txt`), 'dirty\n');
  const r = repoOf(await scan(projects), '');
  assert.equal(r.check_state, 'ok');
  assert.equal(r.status_truncated, true);
  assert.ok(r.tracked_count >= 50);
});

test('status 超时 / 预算耗尽 ⇒ unchecked_partial（超时是「没判完」，不得借截断冒充脏）', async () => {
  const { projects } = tmpProjects();
  makeRepo(projects, 'p1', { commits: 1 });
  // 第二次 now() 就越过总预算 ⇒ 进 inspectRepo 时 remainingMs ≤ 0，一条都没读
  const facts = await scan(projects, 'p1', { now: makeNow({ expireAfterCalls: 1 }) });
  const r = repoOf(facts, '');
  assert.equal(r.check_state, 'unchecked_partial');
  assert.equal(r.tracked_count, 0);
  assert.equal(r.status_truncated, false, '超时不能标成截断（截断 = 确实看见过脏条目）');
  assert.equal(facts.partial, true);
  void GIT_LIGHT_TOTAL_BUDGET_MS;
});

// ---------------------------------------------------------------------------
// 子进程入口（agentd 就是 spawn 这个形状）
// ---------------------------------------------------------------------------

test('CLI 参数解析：--cwd / --name / --worker-uid / --worker-gid（非法 uid 一律当没给）', () => {
  assert.deepEqual(parseCliArgs(['--cwd', '/home/erix/projects/p1', '--name', 'p1']),
    { cwd: '/home/erix/projects/p1', name: 'p1', workerUid: null, workerGid: null });
  assert.deepEqual(parseCliArgs([]), { cwd: null, name: null, workerUid: null, workerGid: null });
  assert.deepEqual(parseCliArgs(['--cwd']), { cwd: null, name: null, workerUid: null, workerGid: null });
  assert.deepEqual(parseCliArgs(['--worker-uid', '1002', '--worker-gid', '1000']),
    { cwd: null, name: null, workerUid: 1002, workerGid: 1000 });
  assert.deepEqual(parseCliArgs(['--worker-uid', 'abc', '--worker-gid', '-3']),
    { cwd: null, name: null, workerUid: null, workerGid: null });
});

test('CLI：stdout 只有 facts JSON（可直接 JSON.parse），非绝对路径 --cwd ⇒ 退出码 2 且不打印', async () => {
  const { projects } = tmpProjects();
  const dir = makeRepo(projects, 'p1', { commits: 1 });
  fs.writeFileSync(path.join(dir, 'new.txt'), 'x');
  // 真子进程不能注入 workerUid ⇒ 用 `--worker-uid` 把本进程 uid 传进去（走同-uid 只清 caps 分支），
  // 于是 setpriv + 最小 env + 真 git 全走逆，判定结果可断言（不是“本机跑不动”的 unchecked_partial）。
  const out = await runCli(['--cwd', path.join(projects, 'p1'), '--name', 'p1', '--worker-uid', String(UID), '--worker-gid', String(GID)]);
  assert.equal(out.code, 0, out.stderr);
  const facts = JSON.parse(out.stdout);
  assert.deepEqual(Object.keys(facts).sort(), [...GIT_LIGHT_FACT_FIELDS].sort());
  const r = repoOf(facts, '');
  assert.equal(r.check_state, 'ok', '真 setpriv（清 caps）+ 真 git 跑通了 ⇒ 不是“没判完”');
  assert.equal(r.untracked_count, 1);
  assert.equal(r.branch, 'main');

  const bad = await runCli(['--cwd', 'relative/path']);
  assert.equal(bad.code, 2);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /--cwd/);
});

test('CLI 子进程里拿不到 git 时也不得假装干净（不传 --worker-uid ⇒ 默认 1002 ⇒ 本机切不动 ⇒ fail-closed）', async () => {
  const { projects } = tmpProjects();
  const dir = makeRepo(projects, 'p1', { commits: 1 });
  fs.writeFileSync(path.join(dir, 'new.txt'), 'x');
  const out = await runCli(['--cwd', path.join(projects, 'p1'), '--name', 'p1']);
  assert.equal(out.code, 0, out.stderr);
  const facts = JSON.parse(out.stdout);
  const r = repoOf(facts, '');
  assert.ok(['unchecked_partial', 'git_unavailable'].includes(r.check_state),
    `默认目标 uid 切不动时必须报“没判完”，实际：${r.check_state}`);
  assert.equal(facts.partial, true);
});

/** spawn 子进程入口（不注入 ⇒ 走真实 setpriv 路径）。 */
function runCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [MODULE_PATH, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.on('error', (err) => resolve({ code: -1, stdout: '', stderr: String(err) }));
  });
}

// ---------------------------------------------------------------------------
// issue #1275 复 audit（独立评审 2026-12-26）：**生产路径**里 setpriv 能起来、但内层 git 不存在时，
// Node 收到的是非零 close（127 + `setpriv: failed to execute git: No such file or directory`），
// 不是 ENOENT 的 `error` 事件。旧代码一律记 `unchecked_partial` ⇒ 生产里缺 git 时 `git_available`
// 永远是 true。这里用假子进程钉住 close 路径的映射。
// ---------------------------------------------------------------------------
test('生产路径：setpriv 起来但内层 git 不存在（close 127 + failed to execute）⇒ git_unavailable，不是 unchecked_partial', async () => {
  const { projects } = tmpProjects();
  makeRepo(projects, 'p1', { commits: 1 });
  const { EventEmitter } = await import('node:events');
  const fakeSpawn = () => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.kill = () => {};
    setImmediate(() => {
      c.stderr.emit('data', Buffer.from('setpriv: failed to execute git: No such file or directory\n'));
      c.stdout.emit('data', Buffer.alloc(0));
      c.emit('close', 127);
    });
    return c;
  };
  const facts = await scan(projects, 'p1', { spawnImpl: fakeSpawn });
  assert.equal(facts.git_available, false, '内层 git 起不来 ⇒ git_available 必须为 false');
  assert.equal(repoOf(facts, '').check_state, 'git_unavailable');
  assert.equal(facts.partial, true);
});

test('对照：close 非 0 但不是「exec 失败」⇒ 仍记 unchecked_partial（不把普通失败说成缺 git）', async () => {
  const { projects } = tmpProjects();
  makeRepo(projects, 'p1', { commits: 1 });
  const { EventEmitter } = await import('node:events');
  const fakeSpawn = () => {
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stderr = new EventEmitter();
    c.kill = () => {};
    setImmediate(() => {
      c.stderr.emit('data', Buffer.from('fatal: some git failure\n'));
      c.emit('close', 128);
    });
    return c;
  };
  const facts = await scan(projects, 'p1', { spawnImpl: fakeSpawn });
  assert.equal(repoOf(facts, '').check_state, 'unchecked_partial');
  assert.equal(facts.git_available, true, '普通失败不得冒充「没有 git」');
});

// ---------------------------------------------------------------------------
// has_remote（fix-270102-32 B3）：「声明了远端」是独立事实，不受脏工作区/未 fetch 影响
// （消费方：portal applications.js#kindFromSnapshotRow 的「有远端 ⇒ project」主判据）
// ---------------------------------------------------------------------------

test('has_remote：config 声明 [remote] ⇒ true，即便脏工作区 + 从未 fetch（push_state 照旧折叠 unknown）；无远端 ⇒ false', async () => {
  const { projects } = tmpProjects();
  // ① 有远端 + 脏 + 从未 fetch：旧版只能折叠成 unknown（拿不出远端证据）；现在 has_remote 如实报 true。
  const dirty = makeRepo(projects, 'dirty-remote', { commits: 1, remote: path.join(projects, 'nowhere.git') });
  fs.writeFileSync(path.join(dirty, 'junk.txt'), 'x'); // 未跟踪改动 ⇒ 脏
  const fa = await scan(projects, 'dirty-remote');
  const ra = repoOf(fa, '');
  assert.equal(ra.has_remote, true, '声明了 [remote] ⇒ true（不受脏/未 fetch 影响）');
  assert.equal(ra.push_state, 'unknown', '脏树照旧不判推送（本格只回答「有没有远端」）');
  assert.equal(ra.untracked_count, 1, '前置条件：这确实是个脏仓库');
  // ② 无远端（哪怕有提交、干净）⇒ false（不是缺键，是如实报「没有」）。
  makeRepo(projects, 'no-remote', { commits: 1 });
  const fb = await scan(projects, 'no-remote');
  assert.equal(repoOf(fb, '').has_remote, false);
  // ③ 已推送且干净：两个证据同时在场。
  makeSyncedRepo(projects, 'synced1');
  const fc = await scan(projects, 'synced1');
  const rc = repoOf(fc, '');
  assert.equal(rc.has_remote, true);
  assert.equal(rc.push_state, 'synced');
});

test('has_remote：HEAD 读不动/0 提交/0 commit 仓库也如实报（纯文本读 config，不依赖 HEAD 形态）', async () => {
  const { projects } = tmpProjects();
  // 0 提交（刚 init，加了 remote 配置）⇒ has_remote 仍 true（no_commits 是另一格的事）。
  makeRepo(projects, 'empty-remote', { commits: 0, remote: '/tmp/x.git' });
  const f = await scan(projects, 'empty-remote');
  const r = repoOf(f, '');
  assert.equal(r.no_commits, true);
  assert.equal(r.has_remote, true, '0 提交不抹掉「声明了远端」的事实');
});
