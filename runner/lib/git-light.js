// issue #1275（方案 B 第 2 张）：runner 侧的低权限 git-light 扫描器。
//
// 这里是 **采集侧**：只输出事实（facts DTO），不做颜色聚合——聚合（多仓库取最差、红保留、
// 绿作废）是 portal 读侧 #1276 的活。判据语义逐条搬自 #1272 之前的 `portal/src/gitlight.js`
// （`git show 0c30da64:portal/src/gitlight.js`），搬的时候**只换输出形状、不改判定**：
//   旧 `light/reason/shell/truncated` → 新 `check_state / push_state / nested_count / has_content / status_truncated`
// （键集与 #1274 的 `portal/src/internal.js` GIT_LIGHT_*_FIELDS 白名单逐字对齐，一个不多一个不少）。
//
// 为什么要在容器里跑：#1272 把宿主 portal 的 `git status` 摘了（宿主拿不到容器内的仓库），
// 于是「量仓库」只能由容器内的 agentd 做。但 agentd 是**唯一持 ERIX_STATION_TOKEN 的进程**，
// 用户仓库是外部输入，git 又会读仓库本地配置里可执行 `core.fsmonitor` 之类的东西 ⇒ git 必须以
// **降权 + 清 caps + 最小 env** 的身份跑（同 #1273 `buildArtifactGitCommand`、#1290 `buildWorkerSpawn`）。
// 本模块同时是**子进程入口**（agentd spawn 自己执行本文件），所以 env 必须自己拼、绝不继承 agentd 的 env。

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

// ---------------------------------------------------------------------------
// 预算与上限（口径与旧 `portal/src/gitlight.js` 逐字相同：#359 §2.1 / §2.4）
// ---------------------------------------------------------------------------

/** 参与事实的仓库数上限；超出不判、计入 `truncated_repos`（保守：不猜）。 */
export const GIT_LIGHT_MAX_REPOS = 20;
/** 目录发现预算：先到先停。耗尽 ⇒ `partial`（绝不因"没扫完"而让读侧显绿）。 */
export const GIT_LIGHT_SCAN_BUDGET_MS = 300;
export const GIT_LIGHT_SCAN_MAX_DIRS = 1500;
/**
 * 扫描深度上限：**root = 深度 0**，`root/x` = 深度 1，`root/x/y` = 深度 2。
 * 这是**范围**决定（只对 2 级以内负责），不是性能决定：深度 0/1 的目录会被 readdir（以便发现
 * 深度 2 的 `.git`），深度 2 的目录不再入队 ⇒ 深度 3 及以下一律看不见。撞边界**不算** `partial`。
 */
export const SCAN_MAX_DEPTH = 2;
/** 一次扫描的总预算（仓库多时逐个 2s 会把扫描拖到几十秒，总预算是闸）。 */
export const GIT_LIGHT_TOTAL_BUDGET_MS = 6000;
/** 单条 `status` 的超时与流式早停条数（脏的时候只想知道"有没有 + 前几个"）。 */
export const GIT_STATUS_TIMEOUT_MS = 2000;
export const GIT_STATUS_MAX_ENTRIES = 50;
/** 名单与 `runner/lib/artifacts.js` 的 `EXCLUDE_DIRS` 同口径（#1275 工单要求）。 */
export const SCAN_EXCLUDE_DIRS = new Set(['.git', 'node_modules', '.notes']);
/** 根目录没有 `.git` 时向上探「被上层仓库覆盖」的层数上限。 */
const OUTER_PROBE_MAX_HOPS = 4;
/** `rel` 长度上限（与 `portal/src/internal.js:GIT_LIGHT_REL_MAX_LEN` 同值）。 */
const REL_MAX_LEN = 1024;

/** 判定枚举的唯一来源（与 #1274 `GIT_LIGHT_CHECK_STATES` / `GIT_LIGHT_PUSH_STATES` 同序同值）。 */
export const GIT_LIGHT_CHECK_STATES = Object.freeze(['ok', 'busy', 'unreadable', 'unchecked_partial', 'git_unavailable']);
export const GIT_LIGHT_PUSH_STATES = Object.freeze(['synced', 'unpushed_or_diverged', 'unknown']);

/**
 * 「没判完」的 check_state 集合 ⇒ `partial: true`（口径同旧 `UNCHECKED_REASONS`，
 * `unchecked_failed` 在新枚举里归并进 `unchecked_partial`）。
 */
const UNCHECKED_CHECK_STATES = new Set(['unchecked_partial', 'git_unavailable', 'busy', 'unreadable']);

const SHA_RE = /^[0-9a-f]{40}$/;

// ---------------------------------------------------------------------------
// 纯文本小工具（零子进程；与旧实现逐字同语义）
// ---------------------------------------------------------------------------

function isSafeName(name) {
  return typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..'
    && !name.includes('/') && !/[\x00-\x1f\x7f]/.test(name);
}

function readOrNull(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
}

/**
 * `.git` 解析：目录 ⇒ 自身；文件 ⇒ `gitdir:`（相对路径以仓库目录为基准，worktree/submodule 常见）。
 * symlink 不跟随。⚠ linked worktree 的 `refs/`、`packed-refs`、`config` 都在 **common dir**，
 * per-worktree 目录只有 HEAD/index 等 ⇒ 必须再读一层 `commondir`（否则 worktree 误判「从未同步」）。
 */
function resolveGitDirs(repoAbs) {
  const dotGit = path.join(repoAbs, '.git');
  let st;
  try { st = fs.lstatSync(dotGit); } catch { return null; }
  if (st.isSymbolicLink() || (!st.isDirectory() && !st.isFile())) return null;
  if (st.isDirectory()) return { gitDir: dotGit, commonDir: dotGit };
  const m = /^gitdir:\s*(\S+)/m.exec(readOrNull(dotGit) ?? '');
  if (!m) return null;
  const dir = path.isAbsolute(m[1]) ? m[1] : path.resolve(repoAbs, m[1]);
  const commonRel = readOrNull(path.join(dir, 'commondir'));
  const commonDir = commonRel?.trim() ? path.resolve(dir, commonRel.trim()) : dir;
  return { gitDir: dir, commonDir };
}

/**
 * 纯文本取 ref → sha：松散 ref 文件优先，回退 `packed-refs`（**只看 `refs/` 目录必误判**）。
 * `roots` = `[commonDir, gitDir]` 且 **common 优先**：linked worktree 的分支 ref 住在 common dir，
 * 而新版 git 会在 per-worktree 目录建一个 `refs/` 空壳（本机与 CI 形态不同），两处都找才稳。
 */
function readRefSha(roots, ref, depth = 0) {
  if (!ref || !ref.startsWith('refs/') || depth > 3) return null;
  const list = Array.isArray(roots) ? roots : [roots];
  for (const root of list) {
    const loose = readOrNull(path.join(root, ...ref.split('/')));
    if (loose !== null) {
      const v = loose.trim();
      if (SHA_RE.test(v)) return v;
      const sym = /^ref:\s*(refs\/.+)$/m.exec(v); // symbolic ref（如 HEAD → refs/heads/main）
      return sym ? readRefSha(roots, sym[1].trim(), depth + 1) : null;
    }
  }
  const packed = readOrNull(path.join(list[0], 'packed-refs'));
  if (packed === null) return null;
  for (const line of packed.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith('^')) continue;
    const [sha, name] = t.split(/\s+/);
    if (name === ref && SHA_RE.test(sha ?? '')) return sha;
  }
  return null;
}

/**
 * `config` 的最小 INI 读取：只取「当前分支的 upstream」与「有没有远端」两件事。
 * ⚠ **config 原文与 remote URL 一律不外传**（URL 可能内嵌 `user:token@`，#359 §4.2）。
 */
function readBranchConfig(commonDir, branch) {
  const text = readOrNull(path.join(commonDir, 'config'));
  const out = { remote: null, merge: null, hasAnyRemote: false };
  if (text === null) return out;
  let kind = ''; // '' | 'remote' | 'branch-other' | 'branch-target'
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const sec = /^\[(\w+)(?:\s+"([^"]*)")?\]$/.exec(line);
    if (sec) {
      const [, name, arg] = sec;
      if (name === 'remote') { kind = 'remote'; out.hasAnyRemote = true; continue; }
      if (name === 'branch') { kind = arg && arg === branch ? 'branch-target' : 'branch-other'; continue; }
      kind = name;
      continue;
    }
    if (kind !== 'branch-target') continue;
    const kv = /^(\w+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    if (kv[1] === 'remote') out.remote = kv[2].trim();
    else if (kv[1] === 'merge') out.merge = kv[2].trim();
  }
  return out;
}

/** porcelain 行归类。`?? path/`（尾斜杠）= git 拒绝进入的目录 = 嵌套仓库边界（#359 §2.1 实测）。 */
function pushEntry(state, line) {
  if (!line.startsWith('?? ')) { state.tracked.push(line); return; }
  const p = line.slice(3);
  if (p.endsWith('/')) state.nested.push(p.slice(0, -1));
  else state.untracked.push(p);
}

/**
 * 目录是否"有内容"：0 提交时用来区分「空仓库」与「有东西完全没落地」。点开头目录与排除名单不算。
 * 注意嵌套仓库目录**算**内容 ⇒ 读侧要区分「空壳 root」得看 `nested_count`（#1276）。
 */
function dirHasContent(repoAbs) {
  let entries;
  try { entries = fs.readdirSync(repoAbs, { withFileTypes: true }); } catch { return false; }
  return entries.some((e) => !SCAN_EXCLUDE_DIRS.has(e.name) && !e.name.startsWith('.') && isSafeName(e.name));
}

function hasDotGit(abs) {
  try {
    const st = fs.lstatSync(path.join(abs, '.git'));
    return !st.isSymbolicLink() && (st.isDirectory() || st.isFile());
  } catch { return false; }
}

/** 根目录没有 `.git` 时向上探「被上层仓库覆盖」（#359 §4.1：必须如实说，不给红/绿）。 */
function outerRepoCovered({ rootAbs, stopAt }) {
  let cur = path.dirname(rootAbs);
  for (let i = 0; i < OUTER_PROBE_MAX_HOPS; i++) {
    if (!cur.startsWith(stopAt) || cur === stopAt || cur === path.dirname(cur)) break;
    if (hasDotGit(cur)) return true;
    cur = path.dirname(cur);
  }
  return false;
}

// ---------------------------------------------------------------------------
// 降权 git 命令（#1273 `buildArtifactGitCommand` 的形状 + #1290 的 dev 分支）
// ---------------------------------------------------------------------------

/**
 * 拼「一次 `git status`」的降权命令（纯函数，便于单测钉 argv/env）。
 *
 * 三条硬约束（都有单测钉着）：
 * 1. `--no-optional-locks` 是 **git 级**选项，必须在子命令**之前**（写成 `status --no-optional-locks`
 *    会 unknown option ⇒ 所有仓库都变「未检查」）；`-uall` 必须在 `status` **之后**。
 * 2. `safe.directory` 给**精确 repoAbs**（不用 `*`）：配合 `GIT_CONFIG_NOSYSTEM=1` 关掉镜像里的
 *    `/etc/gitconfig`（那里面有 `safe.directory=*`，等于放弃「陌生属主」这道防线）。
 * 3. env 是**白名单**拼出来的，绝不继承调用方：`ERIX_STATION_TOKEN` / `NODE_OPTIONS` / `LD_*` 一个都不能进。
 *
 * dev 分支（`currentUid === workerUid`，本机非 root 跑测试）：省掉 `--reuid/--regid/--init-groups`
 * （非 root 没这特权，setpriv 会直接失败），**保留清 caps 三项**——与 #1290 `buildWorkerSpawn` 同口径。
 *
 * @param {string[]} args git 子命令及其参数，例如 `['status','--porcelain','-uall']`
 */
export function buildGitLightGitCommand(
  args = ['status', '--porcelain', '-uall'],
  { workerUid, workerGid, repoAbs, pathEnv, currentUid = (typeof process.getuid === 'function' ? process.getuid() : null) } = {},
) {
  const argv = [];
  if (!(currentUid !== null && workerUid === currentUid)) {
    argv.push(`--reuid=${workerUid}`, `--regid=${workerGid}`, '--init-groups');
  }
  argv.push(
    // 清 caps 三项：inh + ambient 清成空集，并关掉「exec 时借 setuid-bit 提权」。
    '--inh-caps=-all',
    '--ambient-caps=-all',
    '--no-new-privs',
    'git',
    // 仓库本地配置里 `core.fsmonitor` 是会 fork 外部程序的入口 ⇒ 显式关掉。
    '-c', 'core.fsmonitor=false',
    // 精确路径（不是 `*`）：只信任我们要扫的这一条仓库。
    '-c', `safe.directory=${repoAbs}`,
    '--no-optional-locks',
    '-C', String(repoAbs),
    ...args,
  );
  return {
    file: 'setpriv',
    argv,
    env: {
      PATH: pathEnv,
      HOME: '/nonexistent',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C',
    },
  };
}

/**
 * 一次 `git status --porcelain -uall`（一条命令同时给「未提交」「未跟踪」，另送「嵌套仓库边界」= 尾斜杠条目）。
 * 超时/失败/无 git 一律如实上报（`ok:false` + 原因），上层据此落 `unchecked_partial` / `git_unavailable`，
 * **绝不得判成"干净"**。
 */
function runGitStatus(repoAbs, {
  timeoutMs, maxEntries,
  spawnImpl = spawn, gitBin = 'git',
  workerUid, workerGid, currentUid, pathEnv,
}) {
  return new Promise((resolve) => {
    const state = { ok: false, available: true, reason: null, tracked: [], untracked: [], nested: [], truncated: false };
    const spec = gitBin === 'git'
      ? buildGitLightGitCommand(['status', '--porcelain', '-uall'], { workerUid, workerGid, repoAbs, pathEnv, currentUid })
      : { file: gitBin, argv: ['-c', 'safe.directory=*', '--no-optional-locks', '-C', repoAbs, 'status', '--porcelain', '-uall'], env: process.env };
    let child;
    try {
      child = spawnImpl(spec.file, spec.argv, { stdio: ['ignore', 'pipe', 'pipe'], env: spec.env });
    } catch (err) {
      resolve({ ...state, available: err?.code !== 'ENOENT', reason: err?.code === 'ENOENT' ? 'git_unavailable' : 'unchecked_partial' });
      return;
    }
    let buf = '';
    let settled = false;
    // stderr 末尾：只用于区分「git 二进制不存在」（setpriv 能起来、内层 exec 失败：exit 127 +
    // `setpriv: failed to execute git: No such file or directory`）与「git 跑了但失败」（unchecked_partial）。
    // 只留末尾一小段，不上报、不落日志（仓库内容可能出现在 stderr 里）。
    let stderrTail = '';
    child.stderr?.on('data', (d) => { stderrTail = (stderrTail + d.toString('utf8')).slice(-512); });
    // resolve 的是**快照**而不是 `state` 本体：截断/超时路径先 resolve，随后 `close` 还会带
    // `code:null`（被自己 SIGKILL）再改一次引用值——拿引用就会在 resolve 之后污染调用方读到的值。
    const finish = () => { if (!settled) { settled = true; clearTimeout(timer); resolve({ ...state }); } };
    const timer = setTimeout(() => {
      state.reason = 'unchecked_partial';
      state.truncated = true;
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      finish();
    }, Math.max(1, timeoutMs));
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line) pushEntry(state, line);
        if (state.tracked.length + state.untracked.length + state.nested.length >= maxEntries) {
          // ⚠ **截断不是「没判完」**：已经亲眼看见 ≥maxEntries 条脏条目，结论是确定的。
          // 这里曾长期留 `ok:false` ⇒ 把「最脏的那一档」判成灰灯（真机 `user/proj` 永远显灰）。
          state.truncated = true;
          state.ok = true;
          try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
          finish();
          return;
        }
      }
    });
    child.on('error', (err) => {
      state.available = err?.code !== 'ENOENT';
      state.reason = err?.code === 'ENOENT' ? 'git_unavailable' : 'unchecked_partial';
      finish();
    });
    child.on('close', (code) => {
      if (code !== 0) {
        // issue #1275 复 audit（独立评审 2026-12-26）：默认路径是 `setpriv … git`——setpriv 自己能起来、
        // 但内层 `git` 不存在时，Node 收到的是**非零 close**（127 + `setpriv: failed to execute git: …`），
        // 旧代码一律记 `unchecked_partial` ⇒ 生产里缺 git 时 `git_available` 永远是 true。
        // 这里按「setpriv 的 exec 失败」显式识别成 `git_unavailable`（ENOENT 的 `error` 路径同上）。
        if (code === 127 || /failed to execute/i.test(stderrTail)) {
          state.available = false;
          state.reason = 'git_unavailable';
        } else {
          state.reason = 'unchecked_partial';
        }
        finish();
        return;
      }
      const tail = buf.trim();
      if (tail) pushEntry(state, tail); // 无换行尾的残段也要计入，否则最后一行被吞
      state.ok = true;
      finish();
    });
  });
}

// ---------------------------------------------------------------------------
// 单仓库事实
// ---------------------------------------------------------------------------

/**
 * 单仓库判定 → 一条事实。判据与旧 `inspectRepo` 逐条同语义，只换了「怎么把结论说出口」：
 * 旧 `{light, reason, shell, detached, truncated}` → 新 `{check_state, push_state, nested_count, has_content, status_truncated, head_sha}`。
 * 映射表（**没有丢信息**，读侧 #1276 可以完整还原旧的 light/reason）：
 *   - `.git` 读不动 / HEAD 形态不认识      → `check_state:'unreadable'`
 *   - `.git/index.lock` 存在                → `check_state:'busy'`
 *   - 预算耗尽 / status 失败 / setpriv 起不来 → `check_state:'unchecked_partial'`
 *   - git 二进制不存在                      → `check_state:'git_unavailable'`
 *   - status 判完                          → `check_state:'ok'`（脏不脏看 `tracked_count`/`untracked_count`/`no_commits`，
 *                                            一条都没读到却被早停剔掉 ⇒ `status_truncated` 且回 `unchecked_partial`）
 *   - 未推送四步（纯文本）：`synced` / `unpushed_or_diverged`，其余旧值
 *     （detached / no_upstream / no_remote / never_fetched）一律 `unknown`（脏仓库也一样：没判推送就是没判）。
 * `head_sha`（PR #1385 评审补的格位，#1244 切片 5 的文档门禁要钉本地 HEAD）：纯文本读 HEAD/ref 得到，
 * 与旧 `no_commits` 同一份事实的两个说法：0 提交/detached 以外的 HEAD 不可读 ⇒ null（缺是事实）。
 */
async function inspectRepo({ rel, abs, remainingMs, now, ...gitOpts }) {
  const fact = {
    rel,
    branch: null,
    no_commits: false,
    has_content: dirHasContent(abs),
    nested_count: 0,
    tracked_count: 0,
    untracked_count: 0,
    status_truncated: false,
    check_state: 'unreadable',
    push_state: 'unknown',
    has_remote: false,
    head_sha: null,
  };
  const dirs = resolveGitDirs(abs);
  if (!dirs) return fact;
  // `has_remote`（fix-270102-32 B3）：**独立事实**——`.git/config`（worktree 走 commonDir）是否声明了
  // `[remote]` 段，就地如实报，**不受脏工作区（push_state 折叠 unknown）/ 未 fetch / 预算耗尽影响**。
  // 消费方：portal §8.5 kind 判据「声明了远端 ⇒ project」（`applications.js#kindFromSnapshotRow`）。
  // 与 remote URL 不同，这是纯布尔，不含 `user:token@` 泄露面（#359 §4.2 的原文不外传红线不动）。
  fact.has_remote = readBranchConfig(dirs.commonDir, null).hasAnyRemote === true;
  if (fs.existsSync(path.join(dirs.gitDir, 'index.lock'))) { fact.check_state = 'busy'; return fact; }

  // HEAD → 分支 / detached / 0 提交（全纯文本）
  const head = (readOrNull(path.join(dirs.gitDir, 'HEAD')) ?? '').trim();
  const refM = /^ref:\s*(refs\/\S+)$/.exec(head);
  let headSha = null;
  if (refM) {
    fact.branch = refM[1].replace(/^refs\/heads\//, '');
    headSha = readRefSha([dirs.commonDir, dirs.gitDir], refM[1]);
    if (headSha === null) fact.no_commits = true;
  } else if (SHA_RE.test(head)) {
    // detached HEAD：分支号没有、也不猜（旧 `detached:true` ⇒ `branch:null` + `push_state:'unknown'`）
    headSha = head;
  } else {
    return fact; // HEAD 读不动/形态不认识 ⇒ 不猜
  }
  // HEAD 判到了就如实报 head_sha（PR #1385 评审补格；0 提交 ⇒ null，与 no_commits=true 同义同源于
  // 同一份纯文本事实，不跑 git 命令）。
  fact.head_sha = headSha;

  if (remainingMs <= 0) { fact.check_state = 'unchecked_partial'; return fact; }
  const st = await runGitStatus(abs, {
    timeoutMs: Math.min(GIT_STATUS_TIMEOUT_MS, remainingMs),
    maxEntries: GIT_STATUS_MAX_ENTRIES,
    ...gitOpts,
  });
  if (!st.ok) { fact.check_state = st.reason === 'git_unavailable' ? 'git_unavailable' : 'unchecked_partial'; return fact; }
  fact.tracked_count = st.tracked.length;
  fact.untracked_count = st.untracked.length;
  fact.nested_count = st.nested.length;
  fact.status_truncated = st.truncated;
  fact.check_state = 'ok';

  if (fact.no_commits) {
    // 0 提交：脏不脏由 `has_content` 说（读侧：有内容 ⇒ 零兜底）。空壳 root（里面只有别的仓库）
    // 由 `nested_count > 0` + 两个 count 为 0 还原。推送状态无从谈起。
    return fact;
  }
  // 脏（未提交 / 未跟踪同罪，都是零兜底）⇒ 没判推送，如实 `unknown`。
  if (fact.tracked_count > 0 || fact.untracked_count > 0) return fact;
  // 早停但一条都没读到 ⇒ 不知道全貌 ⇒ 「没判完」（脏的已经在上面判完了）。
  if (fact.status_truncated) { fact.check_state = 'unchecked_partial'; return fact; }
  if (!headSha) return fact; // detached：没上游可比

  // 未推送：纯文本四步（#359 §2.2）
  const cfg = readBranchConfig(dirs.commonDir, fact.branch);
  if (!cfg.remote || !cfg.merge) return fact; // no_upstream / no_remote ⇒ unknown
  // upstream 映射按 git 语义：`merge = refs/heads/<br>` 指的是**远端上的那条分支**，
  // 本地对应的远端跟踪 ref 是 `refs/remotes/<remote>/<br>`——直接拿 `refs/heads/<br>` 去比
  // = 拿 HEAD 跟自己比，未推送会误判「已同步」。
  const headBranch = /^refs\/heads\/(.+)$/.exec(cfg.merge);
  const upRef = headBranch ? `refs/remotes/${cfg.remote}/${headBranch[1]}` : cfg.merge;
  const upSha = readRefSha([dirs.commonDir, dirs.gitDir], upRef);
  if (upSha === null) return fact; // never_fetched ⇒ unknown（不得承诺已推送）
  fact.push_state = upSha === headSha ? 'synced' : 'unpushed_or_diverged';
  return fact;
}

// ---------------------------------------------------------------------------
// 仓库发现（预算式 BFS，深度 ≤ SCAN_MAX_DEPTH）
// ---------------------------------------------------------------------------

/**
 * **命中 `.git` 即为一个仓库且不再下钻**（里面是它的内部结构，不是平级仓库）；
 * 唯一例外：声明了 `.gitmodules` 的仓库要再往里看（子模块是被声明的，不是野生的）。
 * 跳过 `SCAN_EXCLUDE_DIRS` 与 symlink。深度上限是**范围**决定，**不算** `partial`；
 * `partial` 只由预算/目录数耗尽触发（#494）。
 */
function discoverRepos(rootAbs, { budgetMs, maxDirs, now }) {
  const deadline = now() + budgetMs;
  const found = hasDotGit(rootAbs) ? [{ abs: rootAbs, rel: '' }] : [];
  const queue = [{ abs: rootAbs, rel: '', depth: 0 }];
  let visited = 1;
  let partial = false;
  while (queue.length > 0) {
    const { abs, rel, depth } = queue.shift();
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { continue; }
    const descendInsideRepo = rel === '' || fs.existsSync(path.join(abs, '.gitmodules'));
    const childDepth = depth + 1;
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink() || !isSafeName(e.name)) continue;
      if (SCAN_EXCLUDE_DIRS.has(e.name)) continue;
      if (!descendInsideRepo && hasDotGit(abs)) continue;
      const childAbs = path.join(abs, e.name);
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (hasDotGit(childAbs) && childRel.length <= REL_MAX_LEN) found.push({ abs: childAbs, rel: childRel });
      // ⚠ 预算检查必须**先于**深度判断（评审 `cp-2611301421-p74ugm` 必修）：深度 2 的候选目录也要
      // 算进 `visited`/deadline——否则一个深度 1 目录里有十万个子目录时，我们对每一个都 stat 一次
      // `.git` 却永不触发预算 ⇒ "预算"名存实亡。
      if (now() > deadline || visited >= maxDirs) { partial = true; break; }
      visited++;
      if (childDepth >= SCAN_MAX_DEPTH) continue;
      queue.push({ abs: childAbs, rel: childRel, depth: childDepth });
    }
  }
  return { repos: found, partial, visited };
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

/** 事实 DTO 的键集（与 #1274 `GIT_LIGHT_FACT_FIELDS` 逐字对齐；单测逐一比对。`head_sha` 为
 *  PR #1385 评审补的格位，`has_remote` 为 fix-270102-32 B3 补的格位，portal 侧白名单在
 *  `internal.js#GIT_LIGHT_REPO_FIELDS` 同步落；两者都是「后补格位」——旧采集端报不了，缺键按未知收）。 */
export const GIT_LIGHT_FACT_FIELDS = Object.freeze(['partial', 'git_available', 'outer_repo_covered', 'truncated_repos', 'repos']);
export const GIT_LIGHT_REPO_FIELDS = Object.freeze([
  'rel', 'branch', 'no_commits', 'has_content', 'nested_count', 'tracked_count', 'untracked_count',
  'status_truncated', 'check_state', 'push_state', 'has_remote', 'head_sha',
]);

/**
 * 扫一个 cwd（= 某个 `~/projects/<name>` 目录）→ facts DTO。
 *
 * @param {object} opts
 * @param {string} opts.root 绝对路径：`<home>/projects/<name>`（agentd 从 `CFG.home` 拼好后传入；
 *        本模块**不读 env 配置**，因为作为子进程入口时 env 是最小 env，`FDE_HOME` 不在里面）
 * @param {string} [opts.stopAt] 「外层仓库」上探的边界；默认 `<home>`（= root 的上上层），
 *        即最多探到 `<home>/projects` 与 `<home>` 两层——与旧实现的 `userSpaceRoot` 边界等价
 * @param {string} [opts.gitBin='git'] git 可执行文件（测试用假路径钉「无 git ⇒ 不显干净」）
 * @param {(...a:any[])=>any} [opts.spawnImpl] 子进程实现（测试桩）
 * @param {number} [opts.workerUid] [opts.workerGid] 降权目标（缺省 1002/1000，与 `CFG` 同值）
 * @param {number|null} [opts.currentUid] 当前 uid（dev 分支判据；缺省取 `process.getuid()`）
 * @param {string} [opts.pathEnv] 给 git 的 PATH（缺省取 `process.env.PATH`）
 * @param {() => number} [opts.now=Date.now]
 */
export async function scanGitLight({
  root,
  stopAt,
  gitBin = 'git',
  spawnImpl = spawn,
  workerUid = Number(process.env.FDE_WORKER_UID || process.env.ERIX_WORKER_UID || 1002),
  workerGid = Number(process.env.FDE_WORKER_GID || process.env.ERIX_WORKER_GID || 1000),
  currentUid = (typeof process.getuid === 'function' ? process.getuid() : null),
  pathEnv = process.env.PATH,
  now = Date.now,
} = {}) {
  if (!root || !path.isAbsolute(root)) {
    throw new Error(`scanGitLight: root 必须是绝对路径（拿到 ${JSON.stringify(root)}）`);
  }
  const rootAbs = path.resolve(root);
  let rootSt;
  try { rootSt = fs.lstatSync(rootAbs); } catch { rootSt = null; }
  if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    const err = new Error('directory not found');
    err.code = 'not_found';
    throw err;
  }
  const boundary = stopAt ? path.resolve(stopAt) : path.dirname(path.dirname(path.dirname(rootAbs)));

  const startedAt = now();
  const { repos: found, partial } = discoverRepos(rootAbs, {
    budgetMs: GIT_LIGHT_SCAN_BUDGET_MS, maxDirs: GIT_LIGHT_SCAN_MAX_DIRS, now,
  });

  if (found.length === 0) {
    return {
      partial,
      git_available: true,
      // 「被上层仓库覆盖」只在**没找到仓库**时有意义（找到了就以找到的为准，与旧实现同口径）。
      outer_repo_covered: outerRepoCovered({ rootAbs, stopAt: boundary }),
      truncated_repos: 0,
      repos: [],
    };
  }

  const probed = found.slice(0, GIT_LIGHT_MAX_REPOS);
  const truncatedRepos = Math.max(0, found.length - probed.length);
  const repos = [];
  for (const r of probed) {
    const remainingMs = startedAt + GIT_LIGHT_TOTAL_BUDGET_MS - now();
    // eslint-disable-next-line no-await-in-loop —— 逐个判、总预算是闸，并发铺开会同时启动几十个 git
    repos.push(await inspectRepo({ rel: r.rel, abs: r.abs, remainingMs, now, gitBin, spawnImpl, workerUid, workerGid, currentUid, pathEnv }));
  }

  const unchecked = repos.some((r) => UNCHECKED_CHECK_STATES.has(r.check_state));
  return {
    // `partial` = 「这不是一个完整结论」（发现预算耗尽 / 仓库数封顶 / 任一仓库没判完）。
    // 读侧据此：绿/黄一律不承诺，但**已证实的脏不抹**（#494 口径，聚合在 #1276 做）。
    partial: partial || truncatedRepos > 0 || unchecked,
    git_available: !repos.some((r) => r.check_state === 'git_unavailable'),
    outer_repo_covered: false,
    truncated_repos: truncatedRepos,
    repos,
  };
}

/**
 * CLI 参数解析：`--cwd <abs>`（必填）+ `--name <name>`（可选，仅用于校验）
 * + `--worker-uid <n>` / `--worker-gid <n>`（可选：agentd 把**子进程自己会跑在的那个 uid** 传进来）。
 *
 * 为什么要传：子进程已经是 agentd 经 setpriv 降过权的产物（容器里它就是 UID 1002），
 * 里面的 git **再切一次 uid 既不可能（1002 没有 setuid 特权）也没必要**——
 * 不传就会在 `--reuid` 上 EPERM ⇒ 所有仓库都变 `unchecked_partial`（假“没判完”）。
 * 不传时回退 env/默认 1002（与 `CFG` 同源），保持“手动跑也不得假装干净”的 fail-closed 默认。
 */
export function parseCliArgs(argv = []) {
  const out = { cwd: null, name: null, workerUid: null, workerGid: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--cwd') { out.cwd = argv[++i] ?? null; continue; }
    if (a === '--name') { out.name = argv[++i] ?? null; continue; }
    if (a === '--worker-uid') { out.workerUid = parseUidArg(argv[++i]); continue; }
    if (a === '--worker-gid') { out.workerGid = parseUidArg(argv[++i]); continue; }
  }
  return out;
}

/** uid/gid 参数：只认非负整数，其它一律 null（回退默认，不拿垃圾当目标 uid）。 */
function parseUidArg(raw) {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/** 子进程入口：`node runner/lib/git-light.js --cwd <abs> [--name <n>] [--worker-uid <n>] [--worker-gid <n>]`。 */
async function main(argv) {
  const { cwd, name, workerUid, workerGid } = parseCliArgs(argv);
  if (!cwd || !path.isAbsolute(cwd) || !isSafeName(path.basename(cwd))) {
    process.stderr.write(`git-light: --cwd 必须是绝对路径且末段是安全目录名（拿到 ${JSON.stringify(cwd)}）\n`);
    return 2;
  }
  if (name !== null && (!isSafeName(name) || name !== path.basename(cwd))) {
    process.stderr.write('git-light: --name 与 --cwd 末段不一致\n');
    return 2;
  }
  const facts = await scanGitLight({
    root: cwd,
    ...(workerUid !== null ? { workerUid } : {}),
    ...(workerGid !== null ? { workerGid } : {}),
  });
  process.stdout.write(JSON.stringify(facts));
  return 0;
}

// 仅直接执行时跑 CLI；被 import（单测 / 未来复用）时不启动。
const isDirectRun = typeof process.argv[1] === 'string' && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href;
if (isDirectRun) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => {
      process.stderr.write(`git-light: scan failed: ${String(err?.message ?? err)}\n`);
      process.exitCode = 1;
    },
  );
}
