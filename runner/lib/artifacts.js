// issue #64 R1：run 终态产物回收——agentd 侧捕获与上传。
// 依据：docs/design/runner-integration.md §4.2 U13 / §6.6。
// D8 修订（2026-09-24，AGENTS.md §7）：捕获目标 = 项目目录（worker cwd），不再是 run worktree。
//
// 捕获内容（终态确认后、run 数据目录归档之前）：
//   - git 仓库（项目目录）：`git diff HEAD`（含 staged）→ diff.patch；`git status --porcelain` 中
//     untracked（`??`）新文件 → 快照进 tar。
//   - 非 git 目录：全量文件清单（排除 .git/node_modules/.notes）。
// 打包：单 tar.gz = diff.patch + files/NNNNNN 快照 + manifest.json（真实路径/大小/sha256/truncated
// 只在 manifest 内，tar 条目名恒为短名 ≤100B——读写两侧都免 longname/pax 编码）。
// 上限：文件快照累计超 maxBytes（默认 20MB）即截断并在 manifest.truncated 标记（不静默丢）。
// 失败语义：本模块任何失败都不抛出给清场路径——返回 { ok:false } 由调用方记 warn 日志。

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

// 上限 env 可调（issue #84 配套，2026-09-24 用户拍板 20MB → 100MB 默认）：与 portal 侧
// ERIX_ARTIFACT_MAX_BYTES 同名同值（provisioner 同光纤下发），两侧必须一致。
export const ARTIFACT_MAX_BYTES = Number.isInteger(Number(process.env.ERIX_ARTIFACT_MAX_BYTES))
  && Number(process.env.ERIX_ARTIFACT_MAX_BYTES) > 0
  ? Number(process.env.ERIX_ARTIFACT_MAX_BYTES) : 100 * 1024 * 1024;
// 打包时间预算（ms）：超时停止收录、manifest.truncated 标记——封死「大产物打包太久」的痛点
// （时间预算比字节数更本质：字节再大，时间有上界）。
export const ARTIFACT_CAPTURE_BUDGET_MS = Number.isInteger(Number(process.env.ERIX_ARTIFACT_CAPTURE_BUDGET_MS))
  && Number(process.env.ERIX_ARTIFACT_CAPTURE_BUDGET_MS) > 0
  ? Number(process.env.ERIX_ARTIFACT_CAPTURE_BUDGET_MS) : 60_000;
export const ARTIFACT_MANIFEST_NAME = 'manifest.json';

const EXCLUDE_DIRS = new Set(['.git', 'node_modules', '.notes']);

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// ---------------------------------------------------------------------------
// 极简 ustar writer（与 portal/src/artifacts.js 的 reader 成对约定）：
// 只写常规文件条目，name ≤100B（调用方保证），无 longname/pax。
// ---------------------------------------------------------------------------

function writeOctal(buf, off, len, value) {
  // 前 len-1 位：八进制数字 + NUL 结尾（末位保持 0）。
  const s = Math.floor(value).toString(8).padStart(len - 1, '0');
  buf.write(s.slice(-(len - 1)), off, 'ascii');
  buf[off + len - 1] = 0;
}

function tarHeader(name, size) {
  const buf = Buffer.alloc(512);
  buf.write(name, 0, 'utf8'); // ≤100B，越界由调用方截断保证不发生
  writeOctal(buf, 100, 8, 0o644); // mode
  writeOctal(buf, 108, 8, 0);     // uid
  writeOctal(buf, 116, 8, 0);     // gid
  writeOctal(buf, 124, 12, size); // size
  writeOctal(buf, 136, 12, Math.floor(Date.now() / 1000)); // mtime
  buf[156] = 0x30; // '0' = 常规文件
  buf.write('ustar', 257, 'ascii');
  buf[262] = 0;
  buf.write('00', 263, 'ascii');
  buf.write('erix', 265, 'ascii');   // uname
  buf.write('erix', 297, 'ascii');   // gname
  // 校验和：先填空格再求和，写「6 位八进制 + NUL + 空格」。
  for (let i = 148; i < 156; i++) buf[i] = 0x20;
  let sum = 0;
  for (const b of buf) sum += b;
  const s = sum.toString(8).padStart(6, '0');
  buf.write(s, 148, 'ascii');
  buf[154] = 0;
  buf[155] = 0x20;
  return buf;
}

/** 打 ustar 包（条目：{name, data:Buffer|string}）。 */
export function buildTar(entries) {
  const parts = [];
  for (const e of entries) {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), 'utf8');
    parts.push(tarHeader(e.name, data.length), data);
    const rem = data.length % 512;
    if (rem) parts.push(Buffer.alloc(512 - rem));
  }
  parts.push(Buffer.alloc(1024)); // 结束块
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------------------
// 捕获
// ---------------------------------------------------------------------------

// issue #1273 B：git 不能以 agentd（持 ERIX_STATION_TOKEN）的身份跑——用户仓库是外部输入，
// git 子进程默认继承 agentd 环境（含 token），且仓库本地配置可能执行程序。
// 降权到 worker UID + 清 capabilities 后经最小 env 跑，token / NODE_OPTIONS / LD_* 一概不进 git 进程。
// UID/GID 取值与 agentd.js:58-59 同源。命令拼装抽成纯函数便于单测（不依赖能否真降权）。
// 不设 GIT_CONFIG_NOSYSTEM：runner 镜像 /etc/gitconfig 有 safe.directory=*，降权后读 1000 属主仓库需要它。
export function buildArtifactGitCommand(args, { workerUid, workerGid, pathEnv } = {}) {
  return {
    file: 'setpriv',
    argv: [
      `--reuid=${workerUid}`,
      `--regid=${workerGid}`,
      '--init-groups',
      '--bounding-set=-all',
      '--inh-caps=-all',
      '--ambient-caps=-all',
      '--no-new-privs',
      'git',
      // 四个 -c 一律防「仓库本地配置执行程序」（fsmonitor / hooksPath 是会 fork 外部程序的入口）。
      '-c', 'core.fsmonitor=false',
      '-c', 'core.hooksPath=/dev/null',
      '-c', 'core.pager=cat',
      '-c', 'credential.helper=',
      ...args,
    ],
    env: { PATH: pathEnv, HOME: '/nonexistent' },
  };
}

export const GIT_EXEC_FAILED = Symbol('git-exec-failed');

function defaultGitExec(args) {
  const workerUid = Number(process.env.FDE_WORKER_UID || process.env.ERIX_WORKER_UID || 1002);
  const workerGid = Number(process.env.FDE_WORKER_GID || process.env.ERIX_WORKER_GID || 1000);
  const { file, argv, env } = buildArtifactGitCommand(args, {
    workerUid, workerGid, pathEnv: process.env.PATH,
  });
  return new Promise((resolve) => {
    // fail-closed：只认「setpriv 降权 + 四 -c + 最小 env」这一条路。setpriv 起不来（本机非 root 无
    // initgroups 特权 / 生产缺 setpriv）就直接不采（resolve(null)）——绝不回退到「agentd 身份 + 无 -c 的裸 git」：
    // 那会让恶意仓库的 core.fsmonitor 以 uid 1001（持 token）执行并读 agentd 的 /proc/<pid>/environ。
    execFile(file, argv, { timeout: 30000, maxBuffer: 64 * 1024 * 1024, env }, (err, stdout) => {
      if (!err) { resolve(stdout); return; }
      // issue #1273 复 audit（独立评审 2026-12-26，HIGH）：区分「命令**起不来**」（spawn 失败：err.code 是字符串
      // ENOENT/EACCES/EPERM）与「命令跑了但非 0 退出」（非 git 目录是 128）。前者是**执行失败**，调用方必须
      // fail-closed（不采、也不回退 walkFiles 全量清单）；后者才是「确认不是仓库」。
      if (typeof err.code === 'string') { resolve(GIT_EXEC_FAILED); return; }
      resolve(null);
    });
  });
}

/** git status --porcelain 的 `??` 行解出路径（容忍带引号转义，失败原样返回）。 */
export function parseUntrackedPaths(porcelain) {
  const paths = [];
  for (const line of String(porcelain ?? '').split('\n')) {
    if (!line.startsWith('?? ')) continue;
    let p = line.slice(3).trim();
    if (p.startsWith('"') && p.endsWith('"')) {
      try { p = JSON.parse(p); } catch { /* 保留原文 */ }
    }
    if (p) paths.push(p);
  }
  return paths;
}

/** 非 git 目录递归收集文件（排除 .git/node_modules/.notes，符号链接跳过）。 */
export function walkFiles(root) {
  const out = [];
  const stack = [''];
  while (stack.length > 0) {
    const rel = stack.pop();
    const abs = rel ? path.join(root, rel) : root;
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (rel === '' && EXCLUDE_DIRS.has(ent.name)) continue;
      const childRel = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) stack.push(childRel);
      else if (ent.isFile()) out.push(childRel);
    }
  }
  return out.sort();
}

/**
 * 捕获 run 工作目录（项目目录）产物 → 单 tar.gz（含 manifest.json）。
 * @param {object} opts
 * @param {string} opts.runId
 * @param {string} opts.cwd run 工作目录绝对路径（D8 修订后 = 项目目录）
 * @param {number} [opts.maxBytes] 文件快照累计上限（截断标记 truncated）
 * @param {(args:string[])=>Promise<string|null>} [opts.gitExec] 可注入的 git 执行器（测试用）
 * @returns {Promise<{buffer:Buffer, manifest:object}|null>} 无产物（目录不存在/空变更）返回 null
 */
export async function captureArtifact({ runId, cwd, maxBytes = ARTIFACT_MAX_BYTES, gitExec, budgetMs = ARTIFACT_CAPTURE_BUDGET_MS }) {
  const captureDeadline = Date.now() + budgetMs;
  if (!cwd || !fs.existsSync(cwd)) return null;
  // issue #1273 复 audit（独立评审 2026-12-26，HIGH）：项目根**自身**是 symlink（例如指向 /proc/self）时，
  // 旧代码的 `realpathSync(cwd)` 会把它「规范化成可信根」⇒ walkFiles / snapshot 便在 proc 里遍历并读到
  // agentd 的 environ（O_NOFOLLOW 只管文件末端，拦不住根）。⇒ 根是 symlink、不是目录、或任一路径分量
  // 是 symlink（realpath ≠ 字面路径）一律不采（fail-closed）。
  try {
    const rootSt = fs.lstatSync(cwd);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return null;
    if (fs.realpathSync(cwd) !== path.resolve(cwd)) return null;
  } catch { return null; }
  const git = gitExec ?? defaultGitExec;
  // issue #1273 复 audit（同一次评审，HIGH）：`rev-parse` 返回 null 是「git **执行失败**」（例如降权命令起不来），
  // 与「确认不是 git 仓库」（返回 'false'）是两件事。旧代码把两者都当 isGit=false ⇒ 回退 `walkFiles` 全量清单，
  // 等于在 git 判不了的时候**放宽**成「把目录里所有文件（含 .gitignore 掉的）都上传」。⇒ 执行失败必须 fail-closed。
  const revParse = await git(['-C', cwd, 'rev-parse', '--is-inside-work-tree']);
  if (revParse === GIT_EXEC_FAILED) return null;
  const isGit = typeof revParse === 'string' && revParse.trim() === 'true';

  let diff = '';
  let untracked = [];
  let allFiles = null; // 非 git 场景：全量清单
  if (isGit) {
    diff = (await git(['-C', cwd, 'diff', 'HEAD'])) ?? ''; // 含 staged
    const porcelain = await git(['-C', cwd, 'status', '--porcelain']);
    if (porcelain !== null) untracked = parseUntrackedPaths(porcelain);
  } else {
    allFiles = walkFiles(cwd);
  }

  const entries = [];
  const files = [];
  let truncated = false;
  let used = 0;
  if (isGit && diff.length > 0) {
    entries.push({ name: 'diff.patch', data: Buffer.from(diff, 'utf8') });
  }

  // 仓库边界基准（realpath）：realCwd 解析失败（目录不存在等）时 snapshot 一律不采。
  const realCwd = (() => { try { return fs.realpathSync(cwd); } catch { return null; } })();
  const snapshot = (rel) => {
    if (truncated || Date.now() > captureDeadline) { truncated = true; return; }
    if (realCwd === null) return;
    const abs = path.join(cwd, rel);
    let buf;
    try {
      // issue #1273 C：lstat 不跟随 symlink——未跟踪 symlink 若指向仓库外（如 /proc/self/environ），
      // 旧的 statSync/readFileSync 会把 agentd 的环境变量打进 artifact。
      // realpath 边界校验：`../` 或中间目录是 symlink 的绕法也挡掉，real 必须落在 realCwd 内。
      const st = fs.lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile()) return;
      const real = fs.realpathSync(abs);
      if (real !== realCwd && !real.startsWith(realCwd + path.sep)) return;
      // O_NOFOLLOW：Linux 上对 symlink 直接 ELOOP，封死 lstat→open 之间的竞态替换。
      const fd = fs.openSync(abs, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try { buf = fs.readFileSync(fd); } finally { fs.closeSync(fd); }
    } catch { return; }
    if (used + buf.length > maxBytes) { truncated = true; return; }
    const name = `files/${String(files.length).padStart(6, '0')}`;
    files.push({ path: rel, size: buf.length, sha256: sha256(buf), tar: name });
    entries.push({ name, data: buf });
    used += buf.length;
  };

  for (const rel of untracked) {
    if (truncated) break;
    const abs = path.join(cwd, rel);
    let st;
    // lstat：symlink 不当作目录展开（否则未跟踪 symlink 指向仓库外目录会被递归读取）；
    // symlink 落入下方 snapshot 分支，由其中的 lstat/realpath/O_NOFOLLOW 拦住。
    try { st = fs.lstatSync(abs); } catch { continue; }
    if (st.isDirectory()) {
      // porcelain 对全新未跟踪目录整体折叠（`?? src/`）→ 递归展开成文件清单。
      for (const sub of walkFiles(abs)) {
        if (truncated) break;
        snapshot(path.join(rel, sub));
      }
    } else {
      snapshot(rel);
    }
  }
  if (allFiles) {
    for (const rel of allFiles) {
      if (truncated) break;
      snapshot(rel);
    }
  }

  // 无任何产物（无 diff、无文件）→ 不上传，兼容现状（artifacts 表无行 = 无产物）。
  if (entries.length === 0) return null;

  const manifest = {
    schema: 1,
    run_id: runId,
    captured_at: new Date().toISOString(),
    cwd,
    git: isGit,
    truncated,
    diff_bytes: entries[0]?.name === 'diff.patch' ? entries[0].data.length : 0,
    files,
  };
  entries.push({ name: ARTIFACT_MANIFEST_NAME, data: Buffer.from(JSON.stringify(manifest), 'utf8') });
  const tar = buildTar(entries);
  return { buffer: zlib.gzipSync(tar, { level: 1 }), manifest }; // level 1：大包提速，源码压缩比可接受
}

// ---------------------------------------------------------------------------
// 捕获 + 上传（供 agentd 清场路径调用；best-effort，不抛出）
// ---------------------------------------------------------------------------

/**
 * 捕获并上传 run 产物 bundle。
 * @param {object} opts
 * @param {(bundle:{buffer:Buffer,size:number,sha256:string,manifest:object})=>Promise<void>} opts.upload
 * @returns {Promise<{ok:boolean,captured?:boolean,deduped?:boolean,size?:number,sha256?:string,truncated?:boolean,error?:string}>}
 */
export async function captureAndUploadArtifact({ runId, cwd, maxBytes, gitExec, upload, log = () => {} }) {
  try {
    const captured = await captureArtifact({ runId, cwd, maxBytes, gitExec });
    if (!captured) {
      log('info', 'no artifact to capture', { run_id: runId });
      return { ok: true, captured: false };
    }
    const digest = sha256(captured.buffer);
    try {
      await upload({
        buffer: captured.buffer,
        size: captured.buffer.length,
        sha256: digest,
        manifest: captured.manifest,
      });
    } catch (err) {
      // 幂等：portal 已有该 run 产物（409 artifact_exists）→ 视为成功，不覆盖。
      if (err?.code === 'artifact_exists') {
        log('info', 'artifact already uploaded, skip', { run_id: runId });
        return { ok: true, captured: true, deduped: true };
      }
      throw err;
    }
    log('info', 'artifact uploaded', {
      run_id: runId, size: captured.buffer.length, truncated: captured.manifest.truncated,
    });
    return {
      ok: true,
      captured: true,
      size: captured.buffer.length,
      sha256: digest,
      truncated: captured.manifest.truncated === true,
    };
  } catch (err) {
    // 失败不得阻塞清场：warn 由调用方落日志，这里只回结果。
    log('warn', 'artifact capture/upload failed', { run_id: runId, msg: String(err?.message ?? err) });
    return { ok: false, error: String(err?.message ?? err) };
  }
}
