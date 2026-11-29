// issue #946 阶段1：平台技能快照 + 指针（**平台持有、按内容哈希不可变、只读**）。
//
// 背景（为什么不再是镜像里的一份 /opt/erix/skills）：
//   用户裁决——只允许「平台审核发布」的技能，关掉 ~/.erix/skills 与项目 .erix/skills 两条
//   用户可写通道。技能改为**物化到每个 FDE 的只读快照挂载点**（`platform/skills` → 容器
//   `/run/erix/skills`，ro bind，见 `jail-mounts.js`），并按内容哈希切版本、可回滚。
//
// 目录布局（挂载根 `<root>` = 宿主 `<userSpaceRoot>/<fde>/platform/skills` = 容器 `/run/erix/skills`）：
//   <root>/active.json                ← 指针：{"active":"<hash>"}（原子切：tmp + rename）
//   <root>/snapshots/<hash>/…         ← 内容哈希命名的只读快照（一个 hash = 一份不可变快照）
//   <root>/snapshots/<hash>/<slug>/…  ← 快照内每个技能一个 slug 目录（loader 扫的就是这一层）
//
// ⚠ 不许把技能直接铺在挂载根目录上：根目录还住着 `active.json` 与 `snapshots/`，
//   loader 会把它们误当成技能目录；只有 `snapshots/<hash>/` 这一层才是 loader 该扫的 `skillsDir`。
//   切 `active.json` 指向另一个 hash ⇒ 下一次 run 生效，**容器不用重建**（bind 的是 `<root>`，指针在盘上）。
//
// 单源纪律：本文件是**权威**（portal 侧写快照，portal 镜像含 `portal/shared/`）。
//   runner 镜像的构建上下文不含 `portal/`，所以 `runner/lib/skill-snapshot.js` 是下方
//   `SHARED-READ-REGION` 的**逐字镜像**，由 `portal/test/skill-snapshot.test.js` 提取两段并逐字比对——
//   口径沿用 `portal/src/build-info.js`（跳包不 import，测试钉同步，issue #586/#946）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// === SHARED-READ-REGION-START ===（runner/lib/skill-snapshot.js 从这里到 END 逐字镜像；改这段 = 改两本账）
/** 快照布局常量（portal 写侧与 runner 读侧必须同源；改这里 = 改两本账）。 */
export const SKILL_SNAPSHOT_LAYOUT = Object.freeze({
  snapshotsDir: 'snapshots', // 快照存放子目录
  activeFile: 'active.json', // 指针文件名
  activeKey: 'active', // 指针 JSON 里的键
});

/** 快照存放根（`<root>/snapshots`）。 */
export function snapshotsRoot(root) {
  return path.join(root, SKILL_SNAPSHOT_LAYOUT.snapshotsDir);
}

/** 某个 hash 的快照目录（`<root>/snapshots/<hash>`）。 */
export function snapshotDirFor(root, hash) {
  return path.join(snapshotsRoot(root), String(hash));
}

/** 指针文件路径（`<root>/active.json`）。 */
export function activeFilePath(root) {
  return path.join(root, SKILL_SNAPSHOT_LAYOUT.activeFile);
}

/** active hash 的唯一合法形状：sha256 hex（评审 #947①；`active.json` 里别的写法一律视为「没有 active」）。 */
const ACTIVE_HASH_RE = /^[0-9a-f]{64}$/;

/**
 * 读当前 active hash。指针缺失/坏形/非字符串/**不是 sha256 hex** ⇒ null（调用方据此判定「无平台技能」，
 * 但**仍需把 skillsDir 传出去**以关掉用户/项目通道——见 worker 侧注释）。
 * 为什么必须校验**格式**而不是只判「非空字符串」（#947①，安全）：`active.json` 是盘上的普通文件，
 * 里面是什么就被原样拼进 `skillsDir`。指回用户目录的值（`../../../../home/erix/.erix/skills`）会把
 * 刚关掉的用户/项目通道**又打开**——所以只认 sha256 hex，宁缺勿滥。
 * @param {{root: string, fsImpl?: typeof import('node:fs')}} p
 * @returns {string|null}
 */
export function readActiveHash({ root, fsImpl = fs }) {
  try {
    const raw = fsImpl.readFileSync(activeFilePath(root), 'utf8');
    const obj = JSON.parse(raw);
    const hash = obj?.[SKILL_SNAPSHOT_LAYOUT.activeKey];
    return typeof hash === 'string' && ACTIVE_HASH_RE.test(hash) ? hash : null;
  } catch {
    return null;
  }
}

/**
 * 当前生效快照的**绝对目录**（= worker 该传给 loader 的 `skillsDir`）。
 * 无 active ⇒ null（worker 传一个不存在的占位路径关掉通道，见 worker 侧）。
 * @param {{root: string, fsImpl?: typeof import('node:fs')}} p
 * @returns {string|null}
 */
export function activeSnapshotDir({ root, fsImpl = fs }) {
  const hash = readActiveHash({ root, fsImpl });
  return hash == null ? null : snapshotDirFor(root, hash);
}
// === SHARED-READ-REGION-END ===

/** 指针 JSON 形状：`{"active":"<hash>"}`（仅用于文档/测试展示）。 */
export const ACTIVE_POINTER_EXAMPLE = JSON.stringify({ [SKILL_SNAPSHOT_LAYOUT.activeKey]: '<hash>' });

function randomSuffix() {
  return crypto.randomBytes(4).toString('hex');
}

/**
 * 算一份技能包（`[{path, content}]`）的内容哈希。
 * 确定性口径：按 `path` 字典序排序，逐条以**长度前缀**喂进 hash（`path` + `\0` + 4 字节长度 + 内容字节），
 * 杜绝分隔符歧义（技能内容里出现 `\0` 或换行都不会串味）。返回 sha256 hex。
 * @param {Array<{path: string, content: Buffer|Uint8Array|string}>} files
 * @returns {string} 64 位十六进制哈希
 */
export function computeBundleHash(files) {
  const h = crypto.createHash('sha256');
  const list = [...(files ?? [])].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const f of list) {
    const content = f.content instanceof Uint8Array ? f.content : Buffer.from(String(f.content));
    h.update(Buffer.from(String(f.path)));
    h.update(Buffer.from([0]));
    h.update(Buffer.from([content.length & 0xff, (content.length >>> 8) & 0xff, (content.length >>> 16) & 0xff, (content.length >>> 24) & 0xff]));
    h.update(content);
  }
  return h.digest('hex');
}

/**
 * 写一份不可变快照到 `<root>/snapshots/<hash>/`（tmp 目录 + rename 就位）。
 * 幂等：目标已存在 ⇒ 不重写（同 hash 同内容，直接复用），返回 `{ hash, dir, wrote:false }`。
 * 原子：先写 `<root>/snapshots/.<hash>.tmp-<rand>/`，全部落完后整目录 rename 到终名；
 * 中途失败清 tmp，绝不留半份快照在终名上。
 * @param {{root: string, files: Array<{path:string, content:Buffer|Uint8Array|string}>, hash?: string, fsImpl?: typeof import('node:fs'), log?: object}} p
 * @returns {{hash: string, dir: string, wrote: boolean, files: number}}
 */
export function writeSnapshotBundle({ root, files, hash, fsImpl = fs, log = console }) {
  const digest = hash ?? computeBundleHash(files);
  const dir = snapshotDirFor(root, digest);
  if (fsImpl.existsSync(dir)) {
    log?.debug?.(`[skill-snapshot] 快照已存在，复用：${dir}`);
    return { hash: digest, dir, wrote: false, files: (files ?? []).length };
  }
  const snapsRoot = snapshotsRoot(root);
  fsImpl.mkdirSync(snapsRoot, { recursive: true, mode: 0o755 });
  const tmp = path.join(snapsRoot, `.${digest}.tmp-${randomSuffix()}`);
  fsImpl.mkdirSync(tmp, { recursive: true, mode: 0o755 }); // 先建 tmp 目录：零文件（空技能集）也要能被 rename 就位
  try {
    for (const f of files ?? []) {
      const dest = path.join(tmp, f.path);
      fsImpl.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o755 });
      const content = f.content instanceof Uint8Array ? f.content : Buffer.from(String(f.content));
      fsImpl.writeFileSync(dest, content, { mode: 0o644 });
    }
    fsImpl.renameSync(tmp, dir); // 同目录 rename = 原子
  } catch (e) {
    try { fsImpl.rmSync(tmp, { recursive: true, force: true }); } catch { /* tmp 可能没建起来 */ }
    throw e;
  }
  return { hash: digest, dir, wrote: true, files: (files ?? []).length };
}

/**
 * 原子切 `active.json` 指向某个 hash（tmp 文件 + rename）。
 * 只认已存在的快照目录（不存在 ⇒ 抛错，避免把指针切向空气）。
 * @param {{root: string, hash: string, fsImpl?: typeof import('node:fs')}} p
 * @returns {{active: string, pointerPath: string}}
 */
export function activateSnapshot({ root, hash, fsImpl = fs }) {
  if (!hash || typeof hash !== 'string') {
    throw new Error(`activateSnapshot 需要非空 hash，实际 ${JSON.stringify(hash)}`);
  }
  const dir = snapshotDirFor(root, hash);
  if (!fsImpl.existsSync(dir)) {
    throw new Error(`activateSnapshot 指向的快照不存在：${dir}`);
  }
  fsImpl.mkdirSync(root, { recursive: true, mode: 0o755 });
  const pointer = activeFilePath(root);
  const tmp = path.join(root, `.${SKILL_SNAPSHOT_LAYOUT.activeFile}.tmp-${randomSuffix()}`);
  const payload = JSON.stringify({ [SKILL_SNAPSHOT_LAYOUT.activeKey]: hash }) + '\n';
  fsImpl.writeFileSync(tmp, payload, { mode: 0o644 });
  fsImpl.renameSync(tmp, pointer); // 同目录 rename = 原子切
  return { active: hash, pointerPath: pointer };
}

/**
 * **作废**当前指针：删掉 `active.json`（写侧；评审 #947③ 的 fail-closed 入口）。
 * 为什么需要它：重建快照失败时若留着旧 `active.json`，那份旧快照里**仍然有**刚刚被卸载/停用的技能
 * ⇒「库里已经没了、运行时还调得动」（fail-open）。宁可让该 FDE 这一轮是「零技能」
 * （下一次任何变更都会重建并追平），也不要「越权可用」——零技能响亮地失败，越权静默错。
 * 幂等：文件不存在 ⇒ 不报错（`force: true`）。只删指针，**不动** `snapshots/` 里的快照（回滚能力留着）。
 * @param {{root: string, fsImpl?: typeof import('node:fs')}} p
 * @returns {{pointerPath: string}}
 */
export function deactivateSnapshot({ root, fsImpl = fs }) {
  const pointer = activeFilePath(root);
  fsImpl.rmSync(pointer, { force: true });
  return { pointerPath: pointer };
}
