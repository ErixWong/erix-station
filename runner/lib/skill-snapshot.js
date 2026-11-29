// runner/lib/skill-snapshot.js —— `portal/shared/skill-snapshot.js` 的 `SHARED-READ-REGION` **逐字镜像**（issue #946 阶段1）。
//
// 为什么是镜像而不是跨边界 import：runner 镜像的构建上下文不含 `portal/`（`.dockerignore` 排除），
// 跨边界 import 会「本地绿、容器里 ENOENT」。worker 运行时只**读**快照指针（读 active.json → 算 skillsDir），
// 写侧（算哈希 / 落快照 / 切指针）是 portal 侧 market 的活，留在那边。
// 口径沿用 `portal/src/build-info.js`（跳包不 import，测试钉同步，#586/#946）：
//   下方 `SHARED-READ-REGION-START … END` 之间的代码与 canonical 逐字相等，由
//   `portal/test/skill-snapshot.test.js` 提取两段并逐字比对；上游改了没同步过来就红 ⇒ 从 canonical
//   重新拷该区，**不要**在两份里各改一遍。
import fs from 'node:fs';
import path from 'node:path';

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

/**
 * worker 侧唯一入口：给定平台技能挂载根（默认容器 `/run/erix/skills`），返回该传给
 * `buildSkillTools({ skillsDir })` 的那**一个**目录。
 *
 * 为什么永远返回一个目录（哪怕没有 active 快照）：loader 的语义是「`skillsDir` 只要**被传**，
 * 就只认这一个目录，忽略 ~/.erix/skills + 项目 .erix/skills + bundled」（`erix-agent`
 * `src/skills/loader.js`）。所以哪怕平台还没灌任何技能，也必须把 `skillsDir` 传出去——传一个
 * **不存在的路径**即可：loader 的 `isDirectory` 过滤会把它筛掉 ⇒ 零技能，而用户/项目通道被**关掉**。
 * 返回 null 反而是 bug（loader 会当没传、回到默认三目录，用户通道又开）。
 * @param {{root?: string, fsImpl?: typeof import('node:fs')}} p
 * @returns {string} 一定是绝对路径；无 active 时指向一个必然不存在的占位目录
 */
export function platformSkillsDir({ root = process.env.STATION_SKILLS_DIR || '/run/erix/skills', fsImpl = fs } = {}) {
  return activeSnapshotDir({ root, fsImpl }) ?? path.join(snapshotsRoot(root), '.none');
}
