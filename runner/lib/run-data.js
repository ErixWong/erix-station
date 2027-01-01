// run 数据目录生命周期（issue #46 选项 A + issue #64 R1 配套归档修正，conversation-state.md §5 P1）：
// run 级目录的落点与两条 sweep（notes 已在 #392 B 片抬到会话作用域，见本文件 :45 起）：
//
//   <home>/runs/<runId>/         活跃层：claim 后创建（0775 & umask 0002，worker UID 1002 同 GID 组可写），
//                                跨 attempt 保留（resume 可读前序 attempt 的 notes）。崩溃/异常退出残留
//                                由启动 sweep 按 mtime 保留期（ERIX_RUN_DATA_TTL_HOURS，默认 24h）物理清除
//                                ——残留从未到达终态，不是会话真相层。
//   <home>/runs-archive/<runId>/ 归档层：终态确认后由 archiveRunData 从 runs/ 整体**移入**（同盘 rename
//                                原子；跨设备 EXDEV 时递归复制后删源）。transcript/notes 等会话真相
//                                （conversation-state.md：真相层 append-only + 归档 TTL）物理保留，
//                                仅当 mtime 超过归档 TTL（ERIX_ARCHIVE_TTL_HOURS，默认 168h=7 天，
//                                0=禁用清扫）才由 sweep 物理删除。
//
// ⚠ 本文件管的是 **run 数据目录**的生命周期，**不是**工作区生命周期：D8 修订（附录 A.1）后本站没有
//   worktree 这层，项目目录是用户资产、不随 run 回收（`runner/agentd.js` 的清理口径同此）。终态产物（#64 R1）由 agentd 在
// archiveRunData 之前捕获上传（runner/lib/artifacts.js），归档不拦截产物回收。
// 抽成独立模块：agentd.js 导入即用的同时可被单测直接驱动（agentd.js 顶层有 main() 副作用）。
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export function runDataDir(home, runId) {
  return path.join(home, 'runs', String(runId));
}

export function runArchiveDir(home, runId) {
  return path.join(home, 'runs-archive', String(runId));
}

export function touchRunDataDir(home, runId) {
  const now = new Date();
  fs.utimesSync(runDataDir(home, runId), now, now);
}

// claim 后、fork 前备好目录（run 目录仍为 agentd 所有，notes 根目录属于 worker）。
export function prepareRunDataDir(home, runId, { workerUid, workerGid }) {
  const dir = runDataDir(home, runId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o775 });
  runAsWorker(NOTES_DIR_HELPER, [path.join(dir, 'notes')], { workerUid, workerGid });
  return dir;
}

// ---------------------------------------------------------------------------
// 会话级 notes 目录（issue #392 B 片：notes 作用域从 logical-run 抬到**会话**）
// ---------------------------------------------------------------------------
//
//   <home>/sessions/<sessionId>/notes/    会话真相层：与会话同命，跨该会话的**每一个** run 可见。
//
// 三条刻意的形状：
//  ① **不放进 `runs/<runId>/`**：那条目录在 run 终态被 `archiveRunData` 整体 rename 进
//     `runs-archive/`（本文件 :158 起）。notes 若挂在里面，就会跟着 run 一起搬走 —— 而"下个 run
//     看不见上一个 run 的笔记"正是本片要治的病，换个位置复演一次而已。
//  ② 目录所有权照旧归 worker：`NOTES_DIR_HELPER` 全套复用（file store 每次写都 chmod 0700，
//     属主不是 worker UID 就 EPERM；真机踩过，见下面 helper 上方的注释）。
//  ③ `sessionId` 落盘前收敛：这一层直接进文件路径，而 sessionId 是从 portal 下行拿的
//     （本站自己生成 UUID，但**下行面不当可信输入**）。非法形态退化成 `sess-h-<sha256 前 24>`，
//     与引擎 `store/notes-port.js` 把非法 scopeRef 收敛成 `run-h-<sha…>` 同一口径 —— 两边都不是
//     "校验失败就抛"，因为丢了笔记比换个目录名糟得多。
//
// ⚠ 已知代价（不藏）：`sessions/` 不在现成两条 sweep（`runs/` 24h、`runs-archive/` 168h）覆盖里
//   ⇒ 会话笔记目前**不会**被物理清扫（单会话几条 JSON，量级 KB；引擎侧 `purge({before})` 是现成
//   出口）。将来接 TTL 要接在会话生命周期那一侧（portal 删会话时连带删目录），不要接在 run sweep 上。
export function safeSessionScope(sessionId) {
  const raw = String(sessionId ?? '');
  // 白名单 + 长度上界：`..`、`/`、空串、超长全部走哈希支（哈希支自己保证安全且稳定）。
  if (/^[A-Za-z0-9._-]{1,128}$/.test(raw) && !raw.includes('..')) return raw;
  return `sess-h-${createHash('sha256').update(raw).digest('hex').slice(0, 24)}`;
}

export function sessionNotesDir(home, sessionId) {
  return path.join(home, 'sessions', safeSessionScope(sessionId), 'notes');
}

/** 备好会话 notes 目录（父目录 agentd 所有、叶子 worker 所有），返回可直接下行的 notes_dir。 */
export function prepareSessionNotesDir(home, sessionId, { workerUid, workerGid }) {
  const notes = sessionNotesDir(home, sessionId);
  fs.mkdirSync(path.dirname(notes), { recursive: true, mode: 0o775 });
  runAsWorker(NOTES_DIR_HELPER, [notes], { workerUid, workerGid });
  return notes;
}

// ---------------------------------------------------------------------------
// delegation（子 run）目录（issue delegation P1，2026-11-08）
//
//   <home>/delegation/roster/<parentRunId>/   名册（每父 run 一片 ⇒ 模型的 `list` 只看见自己的子）
//   <home>/delegation/leases/                 子 run 并发租约（**每 FDE 共享 = 全局子配额**）
//   <home>/delegation/transcripts/            子 run 账本（每子一份 JSONL，P2 门户从这里读）
//
// 为什么必须预建（而不是让 worker 自己建）：agentd 跑 UID 1001、worker 跑 1002（`agentd.js:52`、
// `Dockerfile:35-36`），1001 建的目录默认 755 ⇒ 1002 写不进；`entrypoint.sh` 的 `umask 0002` 只对
// **新建**生效，救不了已存在的属主。先例：notes 目录就是 agentd 用 `runAsWorker` 预建的
// （本文件 `prepareSessionNotesDir` / `prepareRunDataDir`）。
// 为什么不放在 `runs/<runId>/`：那条目录在 run 终态被 `archiveRunData` 整体搬走，而名册与子账本
// 必须在 run 终态后**还活着**（UI 要回看、P2 门户要读）。代价：没 TTL 会累积，清理是 P2/P3 的活。
// ---------------------------------------------------------------------------

/** delegation 根目录（不预建，只算路）。 */
export function delegationDir(home) {
  return path.join(home, 'delegation');
}

/** 需要预建的三个子目录（与 `lib/delegation.js` 的布局逐字一致，改一处两边都要改）。 */
export const DELEGATION_SUBDIRS = Object.freeze(['roster', 'leases', 'transcripts']);

// 以 worker UID/GID 建三个子目录（存在则只 chmod，幂等）。这里不做属主迁移（只有 mkdir + chmod，
// 没有 notes 那套「复制 → 换名」）：遗留子目录若属主不是 worker，chmod 会 EPERM ⇒ 抛给调用方只 warn 降级。
// ⚠ 根目录 `root` 由 **agentd** 建（1001 所有、0775），helper 跑在 **worker uid**（1002）下：
//   `chmod(root, 0700)` 属主不是自己 ⇒ **EPERM**（真机 e2e 实测：每次 run 都
//   `delegation dirs prep failed … worker-uid helper exit code 1` ⇒ agentd 的 `ctx.delegationDir`
//   保持 null ⇒ 子 run 拿不到 `delegation_dir` ⇒ 子 worker 的账本镜像不接线 ⇒ `delegate tail` 404）。
//   所以 helper 只**确认** root 是目录（不 chmod，不换属主），只对三个**子**目录 mkdir + chmod。
// ⚠ 子目录模式是 **0770** 而不是 0700（issue #1373，真机 e2e 实测）：三个子目录属主是 worker(1002)，
//   而 agentd 以 erix-agentd(1001) 运行、与 worker 同组 eric(gid 1000)；0700 没有组权限 ⇒ agentd
//   读/写/删不了名册与租约文件 ⇒ `reportDetachedChildTerminal` 的 `recordChildTerminal` 恒
//   `not_found`、detached 子终态永不落名册、租约永不释放（真机手工 `chmod 0770` 后下一次重试立刻
//   `detached child terminal recorded state=completed`）。`docs/design/user-space.md` §6.2 本来就
//   规定工作区目录 0770（组 rwx 让 agentd/worker 都能读写），这里对齐同一口径。
const DELEGATION_DIR_HELPER = `
const fs = require('node:fs');
const path = require('node:path');
const [root, subs] = process.argv.slice(1);
const assertDirectory = (directory, { allowMissing = false } = {}) => {
  let stat = null;
  try { stat = fs.lstatSync(directory); } catch (error) {
    if (error.code !== 'ENOENT' || !allowMissing) throw error;
  }
  if (stat === null) return null;
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('delegation path is not a directory');
  return stat;
};
if (assertDirectory(root) === null) throw new Error('delegation root missing');
const ensure = (directory) => {
  assertDirectory(directory, { allowMissing: true });
  fs.mkdirSync(directory, { recursive: true, mode: 0o770 });
  fs.chmodSync(directory, 0o770);
};
for (const sub of JSON.parse(subs)) ensure(path.join(root, sub));
`;

/**
 * 备好 delegation 三个子目录（根目录保持 agentd 的 0775、不被 helper chmod；三个子目录 worker 属主
 * 0770，组可读写以让 agentd(1001) 访问——issue #1373），返回下行的 delegation_dir。
 * 抛错由调用方处置：delegation 是加分项，**只 warn 不 requeue**（同 notes 的降级口径）。
 */
export function prepareDelegationDirs(home, { workerUid, workerGid }) {
  const dir = delegationDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o775 });
  runAsWorker(DELEGATION_DIR_HELPER, [dir, JSON.stringify([...DELEGATION_SUBDIRS])], { workerUid, workerGid });
  return dir;
}

// ---------------------------------------------------------------------------
// 目录移动 / 删除原语
// ---------------------------------------------------------------------------

/**
 * 移动目录：同盘 rename（原子）；跨设备（EXDEV）递归复制后删源。
 * fsImpl 可注入（测试用：mock renameSync 抛 EXDEV 验证复制兜底路径）。
 */
export function moveDir(src, dest, fsImpl = fs) {
  try {
    fsImpl.renameSync(src, dest);
    return;
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err;
  }
  fsImpl.cpSync(src, dest, { recursive: true });
  fsImpl.rmSync(src, { recursive: true, force: true });
}

// issue #1273 P0：worker helper 必须以最小环境起，绝不继承 agentd 的 process.env——
// agentd 持 ERIX_STATION_TOKEN（以及 NODE_OPTIONS/LD_* 等可被 node/ld 解释的变量），
// spawnSync 不显式传 env 会整体继承，等于把 station token 泄进 worker-uid helper 子进程。
// 只给一个 PATH（helper 是 `node -e`，进程本身由 execPath 绝对路径起，PATH 仅兜底 helper 内可能的外部查找）。
export const WORKER_HELPER_ENV = Object.freeze({
  PATH: process.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
});

// worker-uid helper：file store 写入时会把 notes 目录树 chmod 0700/文件 0600（属主 = worker UID 1002），
// agentd（1001）直删/直读会 EACCES——改用 fork worker 同款 uid/gid 起一次性 helper
// （agentd 持 SETUID/SETGID ambient caps，entrypoint §M5）；本地同 UID 开发环境直删即可成功。
function runAsWorker(script, args, { workerUid, workerGid }) {
  const r = spawnSync(process.execPath, ['-e', script, ...args], {
    uid: workerUid, gid: workerGid, stdio: 'ignore', timeout: 20000,
    env: WORKER_HELPER_ENV,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`worker-uid helper exit code ${r.status}`);
}

const REMOVE_HELPER = "require('node:fs').rmSync(process.argv[1], { recursive: true, force: true });";

// NotesStore (erix-agent >= 0.12.0) chmods its root to 0700 on every write, which
// requires directory ownership. 真机曾实测 notes 属于 agentd(1001)、worker 为
// 1002，写笔记时报 chmod EPERM；因此新目录必须由 worker 创建。升级时也以 worker
// 身份迁移旧 agentd-owned 目录并保留内容。
const NOTES_DIR_HELPER = `
const fs = require('node:fs');
const path = require('node:path');
const [directory] = process.argv.slice(1);
let stat;
try {
  stat = fs.lstatSync(directory);
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  process.exit(0);
}
if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('notes path is not a directory');
if (stat.uid !== process.getuid() || stat.gid !== process.getgid()) {
  const staging = fs.mkdtempSync(path.join(path.dirname(directory), '.notes-worker-'));
  const stagedNotes = path.join(staging, 'notes');
  const legacyNotes = path.join(staging, 'legacy');
  try {
    fs.cpSync(directory, stagedNotes, { recursive: true });
    fs.chmodSync(stagedNotes, 0o700);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  fs.renameSync(directory, legacyNotes);
  try {
    fs.renameSync(stagedNotes, directory);
  } catch (error) {
    fs.renameSync(legacyNotes, directory);
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  fs.rmSync(legacyNotes, { recursive: true });
  fs.rmdirSync(staging);
} else {
  fs.chmodSync(directory, 0o700);
}
`;

// 归档 helper：mkdir archiveRoot → 清同名旧归档 → rename（EXDEV 复制兜底）→ mtime 刷新为归档时刻。
// 与 archiveRunData 直走路径语义逐行对应，改动需双侧同步。
const ARCHIVE_HELPER = `
const fs = require('node:fs');
const [src, dst, root] = process.argv.slice(1);
fs.mkdirSync(root, { recursive: true });
try { fs.rmSync(dst, { recursive: true, force: true }); } catch {}
try { fs.renameSync(src, dst); }
catch (e) {
  if (e.code !== 'EXDEV') throw e;
  fs.cpSync(src, dst, { recursive: true });
  fs.rmSync(src, { recursive: true, force: true });
}
try { const t = new Date(); fs.utimesSync(dst, t, t); } catch {}
`;

// 物理删除目录（sweep 用）：直删失败后 worker-uid helper 兜底（见上权限注意）。
function removeDir(dir, { workerUid, workerGid }) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  } catch {
    // 落入 worker-uid helper 兜底
  }
  runAsWorker(REMOVE_HELPER, [dir], { workerUid, workerGid });
}

// ---------------------------------------------------------------------------
// 终态归档（best-effort）：runs/<runId> → runs-archive/<runId>
// ---------------------------------------------------------------------------

/**
 * 终态确认后调用：run 数据目录**归档**而非物理删除（conversation-state.md §5 P1：transcript/notes
 * 是会话真相层，真相层归档 TTL 替代物理删除）。失败仅 warn 不阻断终态收敛——目录残留由下次
 * agentd 启动 sweep 兜底（见 sweepRunDataDir；attempt 间绝不走这条路径）。
 * moveFn 为测试接缝（mock EXDEV/失败路径），生产调用不传入。
 */
export function archiveRunData({ home, runId, workerUid, workerGid, log, moveFn }) {
  const dir = runDataDir(home, runId);
  if (!fs.existsSync(dir)) return;
  const archiveRoot = path.join(home, 'runs-archive');
  const dest = runArchiveDir(home, runId);
  const move = moveFn ?? ((src, dst) => moveDir(src, dst));
  try {
    fs.mkdirSync(archiveRoot, { recursive: true, mode: 0o775 });
    // 同名旧归档（理论上 runId 唯一，防御异常残留）：先清再移，避免 rename 目标非空报错
    if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
    move(dir, dest);
    // mtime 刷新为归档时刻：归档 TTL 从归档起算（否则长 run 的归档会「先天过期」被秒删）
    try { fs.utimesSync(dest, new Date(), new Date()); } catch { /* best-effort */ }
    return;
  } catch {
    // 落入 worker-uid helper 兜底（0700 属主目录，见 runAsWorker 权限注意）
  }
  try {
    runAsWorker(ARCHIVE_HELPER, [dir, dest, archiveRoot], { workerUid, workerGid });
  } catch (err) {
    log('warn', 'run data archive failed, left for startup sweep', { run_id: runId, err: String(err?.message ?? err) });
  }
}

// ---------------------------------------------------------------------------
// 启动清扫
// ---------------------------------------------------------------------------

/**
 * 启动清扫：上次运行残留的 run 数据目录（终态清理失败/异常退出遗留）+ 超归档 TTL 的归档目录。
 * 两个扫描各自以「不在活跃集」以外的 mtime 保留期为唯一删除判据，各自 TTL 独立开关（<= 0 禁用该扫描）。
 *
 * ⚠️ race 推导（评审 #46 HIGH 修正，runs/ 扫描）：启动时 state.runs 必为空（本函数先于 claimLoop
 * 调用），因此**不能**用「不在活跃集」当删除判据——崩溃恢复场景 attempt1 worker 崩溃 → portal
 * re-claim 同一 run（resume=true，notes 全在 run 数据目录里）→ 恰好赶在 agentd 重启之后、新 attempt
 * claim 之前被 sweep 删光，选项 A 要保的跨 attempt 语义被启动清扫自己破坏。故只删「mtime 超过保留期」
 * 的目录：崩溃后 resume re-claim 必然在分钟级窗口内发生，目录 mtime 新鲜（活跃 run 的 agentd
 * 心跳刷新顶层目录 mtime），不会误删；真正的残留（终态清理失败/异常退出）在保留期内无人再碰，
 * mtime 过期后安全清除。
 *
 * runs-archive/ 扫描无此 race：归档只发生在 U2 终态确认之后，终态 run 永不再被 claim
 * （claim 要求 status ∈ queued/running），归档目录不存在「待 resume re-claim」的合法读者；
 * mtime 检查仍是双保险（归档时 utimes 刷新为归档时刻，TTL 从归档起算）。
 *
 * @param {{home:string, ttlHours:number, archiveTtlHours:number, workerUid:number, workerGid:number, log:Function}} options
 *   ttlHours：runs/ 残留保留期（小时）；<= 0 禁用该扫描（一律保留，纯人工/运维兜底）。
 *   archiveTtlHours：runs-archive/ 归档保留期（小时）；<= 0 禁用该扫描。
 */
export function sweepRunDataDir({ home, ttlHours, archiveTtlHours, workerUid, workerGid, log }) {
  sweepDir({
    root: path.join(home, 'runs'),
    ttlHours,
    workerUid, workerGid, log,
    sweptMsg: 'swept stale run data dir',
  });
  sweepDir({
    root: path.join(home, 'runs-archive'),
    ttlHours: archiveTtlHours,
    workerUid, workerGid, log,
    sweptMsg: 'swept stale archived run data dir',
  });
}

function sweepDir({ root, ttlHours, workerUid, workerGid, log, sweptMsg }) {
  if (!(ttlHours > 0)) return; // 0/负数/NaN/undefined = 禁用该扫描
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return; // 目录不存在（首跑 / 尚无归档）
  }
  const ttlMs = ttlHours * 60 * 60 * 1000;
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    try {
      const { mtimeMs } = fs.statSync(dir);
      // 新鲜目录一律保留：可能是崩溃后待 resume re-claim 的 run（runs/，见上 race 推导）
      if (now - mtimeMs <= ttlMs) continue;
    } catch {
      continue; // stat 失败（竞争删除等）——本次不动它
    }
    // worker-uid helper 兜底 0700 属主目录（见 runAsWorker 权限注意）
    const before = fs.existsSync(dir);
    try {
      removeDir(dir, { workerUid, workerGid });
    } catch {
      continue; // 删除失败（权限等）——本次不动它，下轮启动再试
    }
    if (before && !fs.existsSync(dir)) {
      log('info', sweptMsg, { run_id: entry.name, ttl_hours: ttlHours });
    }
  }
}
