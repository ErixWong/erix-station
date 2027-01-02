// 主管只读副本的宿主侧拷贝 / 刷新 / 移除 + 只读 run 的授权复验（application-shelf.md §5.2/§8.6；
// issue #1244 切片 6）。
//
// 模型（§5.2 逐条落地）：
//   · 挂载面（本模块之外）：每 FDE 一条稳定 ro bind（`shared/jail-mounts.js` 的 `projects_ro` 条目，
//     宿主 `<userSpaceRoot>/<fde>/projects_ro` → 容器 `/run/erix/projects_ro:ro`）；宿主目录平台所有，
//     容器内写不进（挂载级只读，不是「主管整个容器只读」）。
//   · 拷贝面（本模块）：对每个**直属**下级的授权 application，把应用目录**拷贝**（不是 bind mount）
//     进主管宿主侧 `<userSpaceRoot>/<supervisorFde>/projects_ro/<reportUserId>/<applicationId>`；
//     原子发布 = 同目录临时目录 + rename；realpath 校验拒符号链接/路径穿越；未注册（注册表无行）、
//     archived（货架隐藏）、非直属（`users.supervisor_id` 不等值）绝不进拷贝面。
//   · 撤销面（本模块，§5.2 fail-closed 顺序）：(1) 拒新只读 run（授权真值已不在 ⇒ 每点复验拒）→
//     (2) 取消/停止该下级活跃只读 run → (3) 移除宿主侧拷贝 → (4) 审计。顺序被钉死：取消未成不动拷贝，
//     移除未成不记「已完成」审计；过期拷贝永不再被信任（每次复验都现查授权 + 现查拷贝在不在）。
//
// 判据同源纪律：`safeSegment` 与 subject-resolver（切片 3，未合并分支）同口径；「只读 cwd 形状」与
// `sessions.js#validateRunCwd` 的只读支同一常量（`PROJECTS_RO_DEST`，来自 `shared/jail-mounts.js`）。
// 本模块**不新造第二套授权判据**：授权 = 「直属（supervisor_id 等值，不递归）× 注册表有行 × 非
// archived」这三条事实的合取，查询即判据；run 生命周期的 create/enqueue/claim/execute 各点调
// `revalidateReadonlyRunTicket` 复验（claim/execute 的接线点在 internal/runner 侧，归挂接切片）。
//
// 依赖注入：fs / pool / audit 全走参数（单测喂临时目录 + 假 pool，不碰真环境；AGENTS §4 测试隔离）。
// 应用目录 = `<userSpaceRoot>/<ownerFde>/projects/<applicationId>`（§2.2：目录名即注册表短 ID）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { jailHostDir, PROJECTS_RO_DEST } from '../shared/jail-mounts.js';
import { userSpaceDir } from '../shared/user-space-dir.js';
import { ACTIONS } from '../shared/audit-actions.js';
import { audit } from './auth.js';
import { allocSeq } from './seq.js';
// 终态事件合成面与 reaper/provisioner 同源（§7.3 seq 统一分配口径、#502 半截正文、SSE 推送）。
import { runEndPartialKeys, retirePartialBuffer, notifySessionEvents } from './internal.js';

/** 容器内只读挂载根（单一真值在 jail-mounts；此处转口给 runner 边界与 http 层用同一颗常量）。 */
export { PROJECTS_RO_DEST };

/** `projects_ro` 挂载在 jail-mounts 真值表里的 key。 */
export const PROJECTS_RO_MOUNT_KEY = 'projects_ro';

/** 段名口径：subject-resolver `safeSegment` 同一条正则（首字符字母数字、只含 [A-Za-z0-9._-]）。 */
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** `PROJECTS_RO_DEST` 的字面根正则片段（转义后；两处只读支共用，不再各抄一份字面）。 */
const RO_DEST_RE_SRC = PROJECTS_RO_DEST.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const RO_CWD_RE = new RegExp(`^${RO_DEST_RE_SRC}/([^/]+)/([^/]+)$`);
const safeSegmentShallow = (seg) => typeof seg === 'string' && SAFE_SEGMENT_RE.test(seg) && !/[\x00-\x1f\x7f]/.test(seg);

/**
 * 「只读 run cwd 形状」判据（挂接切片各点的触发谓词；与 `sessions.js#validateRunCwd` 只读支、
 * 撤销 ② 的 cwd 前缀 LIKE 同一个口径：字面根 + 两段安全段，只能由 mode=readonly 的主体派生）。
 * 命中 ⇒ `{ reportUserId, applicationId }`；否则 null（可写 run 的 cwd 折叠成 `~/projects/…`，永不命中）。
 */
export function projectsRoRunCwdParts(cwd) {
  if (typeof cwd !== 'string') return null;
  const m = RO_CWD_RE.exec(cwd);
  if (!m || !safeSegmentShallow(m[1]) || !safeSegmentShallow(m[2])) return null;
  return { reportUserId: m[1], applicationId: m[2] };
}

export class ProjectsRoError extends Error {
  constructor(code, message, { httpStatus = 400, details } = {}) {
    super(message);
    this.name = 'ProjectsRoError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
}

function safeSegment(value, field) {
  if (typeof value !== 'string' || !SAFE_SEGMENT_RE.test(value) || /[\x00-\x1f\x7f]/.test(value)) {
    throw new ProjectsRoError('validation_failed', `${field} 必须是一级安全路径段：${JSON.stringify(value)}`, {
      details: { field },
    });
  }
  return value;
}

/** 主管宿主侧 projects_ro 根（=`<userSpaceRoot>/<supervisorFde>/projects_ro`，与 bind 源逐字同源）。 */
export function projectsRoHostRoot(userSpaceRoot, supervisorFdeName) {
  return jailHostDir(userSpaceRoot, supervisorFdeName, PROJECTS_RO_MOUNT_KEY);
}

/** 某下级的拷贝落点目录（`<root>/<reportUserId>`）。 */
export function projectsRoReportDir(userSpaceRoot, supervisorFdeName, reportUserId) {
  return path.join(projectsRoHostRoot(userSpaceRoot, supervisorFdeName), safeSegment(reportUserId, 'report_user_id'));
}

/** 某应用拷贝的落点（readonly 会话 cwd 的宿主对应物）。 */
export function projectsRoCopyPath(userSpaceRoot, supervisorFdeName, reportUserId, applicationId) {
  return path.join(projectsRoReportDir(userSpaceRoot, supervisorFdeName, reportUserId), safeSegment(applicationId, 'application_id'));
}

/** 应用的宿主源目录（属主 FDE 的 `projects/<applicationId>`）。 */
export function applicationHostDir(userSpaceRoot, ownerFdeName, applicationId) {
  return path.join(userSpaceDir(userSpaceRoot, ownerFdeName), 'projects', safeSegment(applicationId, 'application_id'));
}

/** 容器内 readonly cwd（= subject resolver 对 mode=readonly 派生的形态；两处的唯一拼法）。 */
export function projectsRoContainerCwd(reportUserId, applicationId) {
  return `${PROJECTS_RO_DEST}/${safeSegment(reportUserId, 'report_user_id')}/${safeSegment(applicationId, 'application_id')}`;
}

// ---------------------------------------------------------------------------
// realpath 校验（拒符号链接 / 路径穿越）
// ---------------------------------------------------------------------------

/**
 * 目录必须真实存在、本身不是符号链接，且 realpath 仍落在 expectedInside 之内。
 * 三道判各管一件事：existsSync/与 lstat 拒「不存在/非目录/自身是链」；realpath 与词法全等拒「链进
 * 来的目录」（换根的 symlink 会把别人的树拷进主管空间）；realpath ∈ expectedInside 拒穿越出根。
 * 返回 realpath（调用方拿它做签名基线）。
 */
function assertRealDirectory(fsImpl, dir, expectedInside, { code, why }) {
  let st;
  try {
    st = fsImpl.lstatSync(dir);
  } catch {
    throw new ProjectsRoError(code, `${why}：目录不存在：${dir}`, { httpStatus: 404 });
  }
  if (st.isSymbolicLink()) throw new ProjectsRoError(code, `${why}：目录本身是符号链接：${dir}`);
  if (!st.isDirectory()) throw new ProjectsRoError(code, `${why}：不是目录：${dir}`);
  const real = fsImpl.realpathSync(dir);
  if (real !== path.resolve(dir)) {
    throw new ProjectsRoError(code, `${why}：realpath 换根（符号链接祖先）：${dir} -> ${real}`);
  }
  const rel = path.relative(path.resolve(expectedInside), real);
  if (rel === '' ? false : (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel))) {
    throw new ProjectsRoError(code, `${why}：realpath 越出预期根：${real}`);
  }
  return real;
}

// ---------------------------------------------------------------------------
// 拷贝 + 原子发布（同目录临时目录 + rename）
// ---------------------------------------------------------------------------

/**
 * 评审暂存（reviewer staging）的排除清单（application-shelf §9.2 / checklist-gate §3.3 的
 * 「排除 `node_modules`、`.git`、`dist`/`build`、`.venv`、缓存」逐字落地；单一真值放这里，
 * 调用方只引用常量，不许在别处再抄一份）。
 *
 * ⚠ 只有**评审暂存腿**用它（`publishReviewerReviewCopy`）：主管只读副本（§5.2，切片 6）自落地起
 * 就是全量拷贝、其测试钉的是全量语义，本切片不改它（加排除会翻那些既有判据，且文档没要求）。
 * 命中口径 = **路径任一段**等于清单名（任意深度：嵌套 `node_modules`、worktree 的 `.git` 文件都盖）。
 */
export const REVIEWER_COPY_EXCLUDES = Object.freeze([
  'node_modules', '.git', 'dist', 'build', '.venv',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.cache',
  '.next', '.nuxt', 'target',
]);

/**
 * `cpSync` 的 filter：源根内**相对路径任一段**命中排除清单 ⇒ 跳过（整棵子树连根剪）。
 * 根自身（rel=''）与根外路径（不该出现，真出现也让 cpSync 自己处置）恒放行。
 */
function makeExcludeFilter(srcRoot, excludeDirs) {
  const set = new Set(excludeDirs ?? []);
  const base = path.resolve(srcRoot);
  return (candidate) => {
    const rel = path.relative(base, candidate);
    if (rel === '' || rel === '.' || rel.startsWith(`..${path.sep}`) || rel === '..' || path.isAbsolute(rel)) return true;
    return !rel.split(path.sep).some((seg) => set.has(seg));
  };
}

/** 拷贝签名：realpath + 源根 mtimeMs + size（源内容变化的廉价判据；v1 够用，深度内容哈希归后续）。 */
function sourceSignature(fsImpl, realSrc) {
  const st = fsImpl.statSync(realSrc);
  return `${realSrc}|${st.mtimeMs}|${st.size}`;
}

/**
 * 把应用的宿主源目录拷贝进主管 projects_ro 并**原子发布**：
 *   1. 源/落点两侧各过 realpath 校验（源：必须是属主 projects 根下的真目录；落点：必须仍在主管
 *      projects_ro 根之内——根自己被换成符号链接也拒）；
 *   2. 拷进同目录 `.tmp-<app>-<rand>`（同目录 ⇒ rename 是同文件系统原子改名）；
 *   3. 已存在旧拷贝 ⇒ 先 rename 挪开（旧路径短暂消失 = fail-closed 的窗口：只读 run 只会响亮失败，
 *      不会读到新旧混杂）；rename 新拷贝就位；清理挪开的旧目录。
 * `verbatimSymlinks: true`：应用内部符号链接按**链**复制（不 follow）——指向源树外部的链在主管容器里
 * 指向不存在的路径，读它得到 ENOENT，绝不把源 FDE 家目录的树外内容顺链漏进主管视图。
 *
 * `excludeDirs`（可选，缺省 null=全量拷贝，主管腿行为逐字不变）：命中清单的目录/文件按**路径段**
 * 整棵剪掉（评审暂存腿传 `REVIEWER_COPY_EXCLUDES`）。排除发生在读源侧（filter），落点形状不受影响。
 */
export function publishApplicationCopy({
  userSpaceRoot, supervisorFdeName, ownerFdeName, reportUserId, applicationId,
  excludeDirs = null,
  fs: fsImpl = fs, log = console,
} = {}) {
  const src = applicationHostDir(userSpaceRoot, ownerFdeName, applicationId);
  const dest = projectsRoCopyPath(userSpaceRoot, supervisorFdeName, reportUserId, applicationId);
  const srcProjectsRoot = path.join(userSpaceDir(userSpaceRoot, ownerFdeName), 'projects');
  const roRoot = projectsRoHostRoot(userSpaceRoot, supervisorFdeName);

  // 落点根的归属校验先做：主管 projects_ro 根必须存在（provisioner 建）且不是被换出来的符号链接。
  assertRealDirectory(fsImpl, roRoot, userSpaceDir(userSpaceRoot, supervisorFdeName), {
    code: 'projects_ro_root_invalid', why: '主管 projects_ro 根非法',
  });
  const realSrc = assertRealDirectory(fsImpl, src, srcProjectsRoot, {
    code: 'projects_ro_source_invalid', why: '应用源目录非法（有行无目录/符号链接/穿越）',
  });
  const signature = sourceSignature(fsImpl, realSrc);

  const parent = path.dirname(dest);
  fsImpl.mkdirSync(parent, { recursive: true });
  // PR #1387 评审 N6：落点父目录（报告目录）也过「符号链换根」判——ro 根自身合法不代表它的子目录
  // 合法：报告目录若被换成指向别处的符号链，mkdirSync 已把它当目录用、tmp+rename 会顺着链落到根外。
  // 新建路径 realpath = 词法 ⇒ 正常发布零成本通过；与 roRoot/src 同一口径（real ≠ resolve 即拒）。
  {
    const realParent = fsImpl.realpathSync(parent);
    if (realParent !== path.resolve(parent)) {
      throw new ProjectsRoError('projects_ro_dest_invalid', `拷贝落点父目录被符号链换根：${parent} -> ${realParent}`);
    }
  }
  const tmp = path.join(parent, `.tmp-${path.basename(dest)}-${crypto.randomBytes(6).toString('hex')}`);
  let movedAside = null;
  try {
    fsImpl.cpSync(src, tmp, {
      recursive: true,
      verbatimSymlinks: true,
      ...(excludeDirs && excludeDirs.length > 0 ? { filter: makeExcludeFilter(src, excludeDirs) } : {}),
    });
    if (fsImpl.existsSync(dest)) {
      movedAside = `${dest}.old-${crypto.randomBytes(6).toString('hex')}`;
      fsImpl.renameSync(dest, movedAside);
    }
    fsImpl.renameSync(tmp, dest); // 同目录 ⇒ 原子发布
  } catch (err) {
    // 失败清场：tmp 必删；挪开的旧目录搬回（发布没成，旧拷贝照旧可信——它仍会过每点复验）。
    try { fsImpl.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ }
    if (movedAside) {
      try { if (!fsImpl.existsSync(dest)) fsImpl.renameSync(movedAside, dest); movedAside = null; } catch { /* best-effort */ }
    }
    throw err;
  }
  if (movedAside) {
    try { fsImpl.rmSync(movedAside, { recursive: true, force: true }); } catch (e) { log.warn?.(`[projects-ro] stale copy cleanup failed: ${e.message}`); }
  }
  return { dest, signature, publishedAt: new Date().toISOString() };
}

/** 移除一份拷贝（realpath 校验：不许顺着符号链接把主管别处的树 rm 掉）。返回是否真删了东西。 */
export function removeApplicationCopy({
  userSpaceRoot, supervisorFdeName, reportUserId, applicationId, fs: fsImpl = fs,
} = {}) {
  const dest = projectsRoCopyPath(userSpaceRoot, supervisorFdeName, reportUserId, applicationId);
  const roRoot = projectsRoHostRoot(userSpaceRoot, supervisorFdeName);
  let existed = true;
  try { fsImpl.lstatSync(dest); } catch { existed = false; }
  if (!existed) {
    // 不存在也顺手清一下空的报告目录（拷贝面不留孤儿目录）。
    try {
      const parent = path.dirname(dest);
      if (parent !== roRoot && fsImpl.readdirSync(parent).length === 0) fsImpl.rmdirSync(parent);
    } catch { /* best-effort */ }
    return { removed: false, dest };
  }
  // 存在但 realpath 出根 = 有人把拷贝目录换成符号链接 ⇒ 只删链本身，不顺着它 rm 目标。
  const real = fsImpl.realpathSync(dest);
  const rel = path.relative(path.resolve(roRoot), real);
  const inside = rel !== '' && rel !== '.' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('..') && !path.isAbsolute(rel);
  if (!inside || fsImpl.lstatSync(dest).isSymbolicLink()) {
    fsImpl.unlinkSync(dest);
    return { removed: true, dest, linkOnly: true };
  }
  fsImpl.rmSync(dest, { recursive: true });
  try {
    const parent = path.dirname(dest);
    if (parent !== roRoot && fsImpl.readdirSync(parent).length === 0) fsImpl.rmdirSync(parent);
  } catch { /* best-effort */ }
  return { removed: true, dest };
}

// ---------------------------------------------------------------------------
// 评审暂存（reviewer staging，application-shelf §9.2 / issue 切片 7 最后一环）
// ---------------------------------------------------------------------------
//
// 发布预检的评审 run 跑在 reviewer 容器的 projects_ro 只读工位（`precheckReviewCwd` =
// `projectsRoContainerCwd(<reviewerUserId>, <applicationId>)`，注意第一段是**容器归属人** = 评审腿的
// reviewer 自己，第二段是应用 id）。runner `resolveRunCwd` 对该形态做 existsSync：拷贝不在盘 ⇒
// `prepare_cwd_failed` 重排队 ⇒ 重试耗尽 ⇒ `precheck_failed`（fail-closed）。本段就是「发布那份
// 只读副本」的发布/移除面：**复用上面同一套拷贝机制**（realpath 拒链/原子发布/挪开旧拷贝），
// 只是把参数名字从「主管-报告人」换成「reviewer 容器-评审腿」并附上 §9.2 的排除清单：
//   · 落点根 = `<userSpaceRoot>/<reviewerFdeName>/projects_ro`（主管腿的 supervisorFdeName 位）；
//   · 段一 = reviewer 自己的 user id（容器归属人，与 `precheckReviewCwd` 逐字同序）；
//   · 源 = 申请人（owner）的 `projects/<applicationId>`（`applicationHostDir` 同一拼法）。

/** 发布评审只读副本（入队评审作业前调；原子发布天然覆盖旧副本 = 重跑预检的覆盖语义）。 */
export function publishReviewerReviewCopy({
  userSpaceRoot, reviewerFdeName, reviewerUserId, ownerFdeName, applicationId, fs: fsImpl = fs, log = console,
} = {}) {
  const publishOnce = () => publishApplicationCopy({
    userSpaceRoot,
    supervisorFdeName: reviewerFdeName,
    reportUserId: reviewerUserId,
    ownerFdeName,
    applicationId,
    excludeDirs: REVIEWER_COPY_EXCLUDES,
    fs: fsImpl, log,
  });
  const first = publishOnce();
  // copilot 独立验收 B2（TOCTOU 收窗，最小可行）：发布前 portal 已把「事实干净 + 钉死 SHA」
  // 判过，但**复制期间** owner 的 run 仍可能改工作区 ⇒ 副本含新内容而作业带旧 SHA。
  // 修法 = 复制完再算一次源签名，与复制前（`publishApplicationCopy` 返回的那份）比对；
  // 不一致 ⇒ 重试一次（可能只是撞上瞬态写入）；仍不一致 ⇒ 抛错，由调用方走既有 fail-closed 腿。
  // 取舍：签名是 realpath+根 mtime+size 的廉价判据（根 mtime 不随子文件内容变 ⇒ 这是**收窄**窗口，
  // 不是零窗口；零窗口要冻结源目录，代价不成比例），真正的硬闸在调用方的 head_sha 复核腿
  // （`application-releases.js` 的发布窗口事实复核）。
  if (sourceSignatureStable(fsImpl, userSpaceRoot, ownerFdeName, applicationId, first.signature)) return first;
  log?.warn?.(`[projects-ro] 评审副本复制期间源签名变化，重试一次：app=${applicationId} owner=${ownerFdeName}`);
  const second = publishOnce();
  if (sourceSignatureStable(fsImpl, userSpaceRoot, ownerFdeName, applicationId, second.signature)) return second;
  throw new ProjectsRoError(
    'reviewer_copy_source_drift',
    `评审只读副本发布失败：重试一次后源目录仍在变化（app=${applicationId}，owner=${ownerFdeName}），拒绝用一份与钉死 commit 未必对应的副本开评审`,
  );
}

/** 复制后复核：按 `publishApplicationCopy` 同一拼法取源目录的 realpath 重算签名，与复制前那份比。 */
function sourceSignatureStable(fsImpl, userSpaceRoot, ownerFdeName, applicationId, before) {
  try {
    return sourceSignature(fsImpl, fsImpl.realpathSync(applicationHostDir(userSpaceRoot, ownerFdeName, applicationId))) === before;
  } catch {
    return false; // 源目录消失/不可读同样按「变了」处置（fail-closed，调用方翻 precheck_failed）
  }
}

/** 评审 run 终态后移除其只读副本（终态即删，不留过期拷贝；realpath 判据同 `removeApplicationCopy`）。 */
export function removeReviewerReviewCopy({
  userSpaceRoot, reviewerFdeName, reviewerUserId, applicationId, fs: fsImpl = fs,
} = {}) {
  return removeApplicationCopy({
    userSpaceRoot,
    supervisorFdeName: reviewerFdeName,
    reportUserId: reviewerUserId,
    applicationId,
    fs: fsImpl,
  });
}

// ---------------------------------------------------------------------------
// 授权查询（判据即查询：直属 × 注册 × 非 archived；未注册/隐藏目录结构上进不来）
// ---------------------------------------------------------------------------

/**
 * 授权判据单一真值（共享 SQL 片段，`listAuthorizedCopies` / `authorizedReadonlySubject` 两条查询共用——
 * PR #1396 复审建议 1：两条判据曾各写各的，已经漂过一次移（单条形缺主管侧 status 谓词）；收敛成一份
 * 片段后「改一处两边同变」，漂移结构上不可能再发生。参数约定：$1 = 主管用户 id，调用方自行追加各自
 * 的附加条件（单条形 `a.id = $2`；集合形再补 `fde_name IS NOT NULL` 两条——只有发布/移除需要名字，
 * 单条复验的拷贝在盘判在 ⑤ 兜住，不给它新增「主管未注册 ⇒ ④ 拒」的行为变化）。
 *
 * 「活状态」口径（PR #1396 复审建议 2）：`users.status IN ('active','awaiting_credential')`——与全仓
 * 口径同源（`provisioner.js#expectedContainers`、`materializer.js#readFdeDesiredState`，issue #183/#185：
 * `awaiting_credential` 工位/容器/工作区都在，只是 Git 凭据待补）。缺凭据不是撤销授权：旧口径只认
 * active，provisioner 删/换凭据把主管翻成 awaiting_credential 会把既有拷贝当孤儿删掉，翻回 active
 * 又无人补发。`disabled` 才是撤销态。⚠ `admin.js#reconcileProjectsRoAfterCommit` 的 disabledNow/
 * enabledNow 与 `subject-resolver.js` 的 owner 判据与本口径同向，改这里必须同改那两处。
 */
const AUTH_RO_COPIES_FROM_WHERE = /* SQL */ `
   FROM applications a
   JOIN users o ON o.id = a.owner_user_id
   JOIN users v ON v.id = o.supervisor_id
  WHERE o.supervisor_id = $1
    AND a.status <> 'archived'
    AND o.status IN ('active', 'awaiting_credential')
    AND v.status IN ('active', 'awaiting_credential')`;

/**
 * 某主管当前应持有拷贝的集合（每直属下级的每个非 archived 应用；kind 全部可见——playground 对
 * 直属主管可见是 §4.1 的明文，非直属的公开 idea/project 只给详情不给会话，不进拷贝面）。
 * `applications` 表由迁移 0081（切片 2）落地；表未迁移时查询响亮抛错（fail-closed：查不到真相就
 * 不产拷贝，不静默空转）。
 *
 * PR #1396 评审 B1：停用即撤销授权真值——两侧 users 行都必须活（o=报告人、v=主管；活口径见上方
 * 共享片段注记，复审建议 2 起含 awaiting_credential）。停用不改 supervisor_id、也不归档应用，若判据
 * 不看 users.status，停用者的授权行会永远留在集合里：撤销 ① 的「现查确认已撤」必抛
 * `revocation_not_persisted`（撤销整段死在第一步），且停用后主管还能新建只读会话/跑 run。
 * 判据写在共享片段里，create/enqueue/claim/execute/撤销 ① 共用（复审建议 1：单条形自此同源）。
 */
export async function listAuthorizedCopies({ pool, supervisorUserId }) {
  const res = await pool.query(
    `SELECT a.id AS application_id, a.owner_user_id AS report_user_id,
            o.fde_name AS owner_fde_name, v.fde_name AS supervisor_fde_name, a.kind, a.updated_at
   ${AUTH_RO_COPIES_FROM_WHERE}
        AND o.fde_name IS NOT NULL AND v.fde_name IS NOT NULL
      ORDER BY a.owner_user_id, a.id`,
    [supervisorUserId],
  );
  return res.rows ?? [];
}

/**
 * 单条授权判据（复验用）：该 application 此刻是否仍以 readonly 授权给该主管。命中返回行，否则 null。
 * PR #1396 B1：同 `listAuthorizedCopies` 的口径，报告人（o）停用 ⇒ 不再命中（create/enqueue/claim/
 * execute 复验与撤销 ①（单应用形）共用这一条判据，停用后新只读 run 一律 fail-closed 被拒）。
 * PR #1396 复审建议 1：本查询曾缺主管侧（v）的 status 谓词——主管停用 + 报告人 active 时单应用形
 * 撤销照旧撞 409 `revocation_not_persisted`、复验 ④ 也不按 status 拒停用主管；现与集合形共用同一段
 * SQL（`AUTH_RO_COPIES_FROM_WHERE`），两侧谓词不再可能漂移。
 */
export async function authorizedReadonlySubject({ pool, supervisorUserId, applicationId }) {
  safeSegment(applicationId, 'application_id');
  const res = await pool.query(
    `SELECT a.id AS application_id, a.owner_user_id AS report_user_id, o.fde_name AS owner_fde_name
   ${AUTH_RO_COPIES_FROM_WHERE}
        AND a.id = $2`,
    [supervisorUserId, applicationId],
  );
  return res.rows?.[0] ?? null;
}

/**
 * 同步一个主管的拷贝面（授权/源内容变化的宿主侧动作；§7「不需要重建容器」的落地面）：
 *   · 期望集合里缺的 → 发布；签名变的 → 重发布；不在期望集合的（撤销/归档/换主管）→ 移除。
 * 返回 { published, refreshed, removed, failed }；单项失败不中断整轮（记 failed，下轮 reconcile
 * 再收敛——拷贝面是幂等的派生物，不是事务主体）。
 */
export async function syncAuthorizedCopies({
  pool, fs: fsImpl = fs, userSpaceRoot, supervisorUserId, supervisorFdeName: supervisorFdeNameHint = null, state = {}, log = console,
} = {}) {
  const rows = await listAuthorizedCopies({ pool, supervisorUserId });
  // supervisorFdeName 可由调用方给定（撤销/全撤时查询可能空集，但移除面仍需知道主管的 FDE 名）；
  // 两处都拿不到 ⇒ 无从定位拷贝根，跳过（不猜）。
  const supervisorFdeName = supervisorFdeNameHint ?? rows[0]?.supervisor_fde_name ?? null;
  const result = { published: 0, refreshed: 0, removed: 0, failed: [] };
  if (!supervisorFdeName) return result;
  const roRoot = projectsRoHostRoot(userSpaceRoot, supervisorFdeName);

  const desired = new Set();
  for (const row of rows) {
    const key = `${row.report_user_id}/${row.application_id}`;
    desired.add(key);
    try {
      const published = publishApplicationCopy({
        userSpaceRoot, supervisorFdeName: row.supervisor_fde_name, ownerFdeName: row.owner_fde_name,
        reportUserId: row.report_user_id, applicationId: row.application_id, fs: fsImpl, log,
      });
      // signature 判据：源目录 realpath 被换（重建）也算变化。
      const realSrc = fsImpl.realpathSync(applicationHostDir(userSpaceRoot, row.owner_fde_name, row.application_id));
      const sig = sourceSignature(fsImpl, realSrc);
      const prev = state[key];
      if (prev === undefined) result.published += 1;
      else if (prev !== sig) result.refreshed += 1;
      // 内容没变：重拷一次也无害（幂等），计数不充数（PR #1387 N2：删死代码 `+= 0`）。
      state[key] = sig;
      void published;
    } catch (err) {
      result.failed.push({ key, error: String(err?.message ?? err), code: err?.code ?? null });
    }
  }

  // 移除：盘上有、期望集合没有 ⇒ 授权已撤（撤销下级 / archived / 换主管），立刻删。
  for (const [key] of [...Object.entries(state)]) {
    if (!desired.has(key)) {
      const [reportUserId, applicationId] = key.split('/');
      try {
        removeApplicationCopy({ userSpaceRoot, supervisorFdeName, reportUserId, applicationId, fs: fsImpl });
        result.removed += 1;
        delete state[key];
      } catch (err) {
        result.failed.push({ key, error: String(err?.message ?? err), code: 'remove_failed' });
      }
    }
  }
  // 盘上孤儿（state 丢了但盘上有拷贝，例如 portal 重启后）：以盘为准枚举，不在期望集合的一律移除
  // （过期拷贝永不再被信任 ⇒ 宁可重拷）。根不存在 = 还没挂过/未 provision，跳过。
  let reportDirs = [];
  try { reportDirs = fsImpl.readdirSync(roRoot, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { reportDirs = []; }
  for (const reportUserId of reportDirs) {
    if (!SAFE_SEGMENT_RE.test(reportUserId)) continue;
    let appDirs = [];
    try { appDirs = fsImpl.readdirSync(path.join(roRoot, reportUserId), { withFileTypes: true }).filter((d) => d.isDirectory() && SAFE_SEGMENT_RE.test(d.name)).map((d) => d.name); } catch { continue; }
    for (const applicationId of appDirs) {
      const key = `${reportUserId}/${applicationId}`;
      if (desired.has(key)) { if (!state[key]) { const sig = (() => { try { return sourceSignature(fsImpl, fsImpl.realpathSync(projectsRoCopyPath(userSpaceRoot, supervisorFdeName, reportUserId, applicationId))); } catch { return 'unknown'; } })(); state[key] = sig; } continue; }
      try {
        removeApplicationCopy({ userSpaceRoot, supervisorFdeName, reportUserId, applicationId, fs: fsImpl });
        result.removed += 1;
      } catch (err) {
        result.failed.push({ key, error: String(err?.message ?? err), code: 'remove_orphan_failed' });
      }
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// 撤销（§5.2 fail-closed 顺序）与 run 生命周期复验（§8.6）
// ---------------------------------------------------------------------------

/**
 * 单 run 终态化（事务 A 内的逐行段，从 `revokeReadonlyAccess` ② 抽出，SQL 逐字不变）。
 * 入参 `row` 来自撤销 ② 的 SELECT 形状（run_status/queue_status/claimed_at/attempts）。
 * 口径同 `provisioner#terminateActiveRuns` 的 reaper A2（S4）：LEFT JOIN 已拿全队列事实 ⇒
 * 无队列行的 portal run 同路终态化（run_queue UPDATE 0 行自然空转）；「从未被领走」（queued +
 * queue pending + claimed_at IS NULL，#346 租约事实判据）的输入才打 `messages.cancelled_at` 未执行标记。
 */
async function terminateReadonlyRunTx(client, row) {
  await client.query(
    `UPDATE run_queue SET status='cancelled', claim_token=NULL, owner_container_id=NULL,
                          lease_until=NULL, claimed_at=NULL WHERE run_id=$1`,
    [row.id],
  );
  await client.query(
    `UPDATE runs SET status='finished', termination='{"reason":"aborted"}'::jsonb,
                     cancel_requested_at=COALESCE(cancel_requested_at, now()), ended_at=now()
      WHERE id=$1 AND status IN ('queued','running','cancelling')`,
    [row.id],
  );
  // #346 同源判据：只有「从未被领走」的输入才打未执行标记（租约事实，不是 run 状态）。
  if (row.run_status === 'queued' && row.queue_status === 'pending' && row.claimed_at == null) {
    await client.query(
      `UPDATE messages SET cancelled_at = now()
        WHERE run_id = $1 AND role = 'user' AND cancelled_at IS NULL`,
      [row.id],
    );
  }
}

/**
 * 事务 B：逐 run 合成 `run_end`（小事务只碰 chat_sessions 单行 + run_events；失败不回滚已提交终态，
 * 口径同 provisioner 的事务 B；缓冲收尾只能在 COMMIT 之后，#502 审计 B-4）。
 * §7.3 统一口径：allocSeq + `<runId>:final:run_end` + ON CONFLICT；#502 M-2 半截正文进 payload。
 * best-effort：失败只告警（SSE 推送同口径）。
 */
async function synthesizeReadonlyRunEnds(pool, runEnds, log = console) {
  for (const e of runEnds) {
    let c2 = null;
    try {
      c2 = await pool.connect();
      await c2.query('BEGIN');
      const seq = await allocSeq(c2, e.session_id);
      const payload = {
        termination: { reason: 'aborted' },
        usage: { input_tokens: 0, output_tokens: 0 },
        rounds: 0,
        attempt: e.attempt,
        ...runEndPartialKeys(e.run_id),
      };
      await c2.query(
        `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
         VALUES ($1, $2, $3, $4, 'run_end', $5, now())
         ON CONFLICT (run_id, client_event_id) DO NOTHING`,
        [e.run_id, e.session_id, seq, `${e.run_id}:final:run_end`, JSON.stringify(payload)],
      );
      await c2.query('COMMIT');
      retirePartialBuffer(e.run_id);
      try {
        notifySessionEvents(e.session_id, [{ seq, ts: new Date().toISOString(), run_id: e.run_id, type: 'run_end', payload }]);
      } catch { /* SSE 推送 best-effort（口径同 internal） */ }
    } catch (err) {
      await c2?.query('ROLLBACK').catch(() => {});
      log.warn?.(`[projects-ro] revoke run_end synthesis failed (run ${e.run_id}): ${err.message}`);
    } finally {
      c2?.release?.();
    }
  }
}

/**
 * 单条只读 run 的「撤销已生效 ⇒ 就地终态化」（§8.6 的 claim/execute 复验点用；判据与撤销 ② 同源：
 * 同一条终态 SQL + 同一个事务 B run_end 合成，不新造第二套取消机制）。
 * 与撤销 ② 的差别只在范围：调用点已经锁定了具体 run（刚被领走 / 正要开跑），所以按 id 终态；
 * 「从未被领走」的输入标记由调用方按**租约事实**给 `markInputCancelled`（claim 点票未送达 ⇒ true，
 * execute 点 worker 已持票 ⇒ false）。
 * 返回 stoppedRuns；失败上抛（调用方决定降级口径）。
 */
export async function cancelActiveReadonlyRun({
  pool, run, markInputCancelled = false, log = console,
} = {}) {
  const row = {
    id: run.id,
    session_id: run.session_id,
    run_status: run.runStatus ?? run.run_status ?? 'queued',
    queue_status: run.queueStatus ?? run.queue_status ?? 'claimed',
    claimed_at: run.claimedAt ?? run.claimed_at ?? null,
    attempts: run.attempts ?? 1,
  };
  if (markInputCancelled) {
    // 强制走「从未被领走」分支（claim 点 ticket 从未送达 worker，输入确实没执行；#346 的租约事实在
    // 这里被 claim 动作自己污染了——claimed_at 是本次 claim 刚写的）。
    row.run_status = 'queued';
    row.queue_status = 'pending';
    row.claimed_at = null;
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await terminateReadonlyRunTx(client, row);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release?.();
  }
  await synthesizeReadonlyRunEnds(pool, [{ session_id: row.session_id, run_id: row.id, attempt: Number(row.attempts ?? 1) }], log);
  return { stoppedRuns: [row.id] };
}

/**
 * 撤销一个主管对**整个下级**（或单个应用）的只读访问。步骤顺序即交付判据，测试按调用序列钉：
 *   1. `reject_new`   —— 复验判据即刻生效：调用方已把授权真值从 DB 撤掉（supervisor_id 改挂 /
 *      archived / 解绑 / **任一侧 users.status 停用**，PR #1396 B1），本步**现查一次**确认；仍查得到
 *      授权 ⇒ 响亮抛（撤销没落账就不许往下走）。
 *   2. `cancel_runs`  —— 取消/停止该主管会话里、cwd 落在该下级拷贝子树里的活跃 run（queued/running/
 *      cancelling 一律直接终态 finished/aborted + 出队；判据与补齐面详见下方 ② 的 S1/S3/S4 注记）。
 *      DB 失败 ⇒ 停在这里，**不碰拷贝**（宁可多留一份没人能读的目录，不可留着能跑的 run 把拷贝删了）。
 *   3. `remove_copy`  —— 移除宿主侧拷贝。
 *   4. `audit`        —— 记审计（撤了哪些、停了哪些 run）。
 */
export async function revokeReadonlyAccess({
  pool, fs: fsImpl = fs, audit, userSpaceRoot, supervisorUserId, supervisorFdeName, reportUserId,
  applicationId = null, reason = 'revoked', actorId = null, log = console,
} = {}) {
  const steps = [];
  // ① 拒新：授权真值必须已经不在（复用它就是 create/enqueue/claim/execute 共用的判据）。
  const still = applicationId
    ? await authorizedReadonlySubject({ pool, supervisorUserId, applicationId })
    : (await listAuthorizedCopies({ pool, supervisorUserId })).find((r) => r.report_user_id === reportUserId) ?? null;
  if (still) {
    throw new ProjectsRoError('revocation_not_persisted',
      `撤销未落账：授权查询仍命中（${applicationId ?? reportUserId}），拒停在第 1 步（fail-closed）`,
      { httpStatus: 409, details: { report_user_id: reportUserId, application_id: applicationId } });
  }
  steps.push('reject_new');

  // ② 取消/停止活跃只读 run：主管会话里、cwd 落在该下级拷贝子树里的活跃 run。
  // ⚠ PR #1387 评审 S1/S3/S4（判据重写）：
  //   · **不带 `s.mode` 谓词**（S1）：`chat_sessions.mode` 当下没有写者（只有迁移 0075 加列，接线归
  //     后续切片），拿 mode 过滤是 **fail-open** —— `mode IS NULL` 的行全漏，取消 0 条却照进 ③ 删拷贝。
  //     判据改成 **cwd 精确前缀**：`/run/erix/projects_ro/<report>/` 这个形态只能由只读主体派生
  //     （`projectsRoContainerCwd` 是唯一拼法，`validateRunCwd` 只读支原样返回），可写 run 的 cwd 折叠成
  //     `~/projects/…` 或落 jail 支路，永不命中该前缀 ⇒ cwd 前缀本身就是精确判据。
  //   · **LIKE 通配符显式转义**（S3）：`safeSegment` 允许 `_`（LIKE 单字符通配），不转义则 `a_b` 会误
  //     取消 `aXb`；`\\`/`%`/`_` 逐个反斜线转义后 `ESCAPE '\\'`，pattern 仍是绑定参数（不内插）。
  //   · **口径对齐 `provisioner#terminateActiveRuns` 的 reaper A2 形状**（S4）：`LEFT JOIN run_queue` 一次
  //     拿全队列事实 ⇒ `executor='portal'` 的 run（无队列行）同路终态化（run_queue UPDATE 0 行自然
  //     空转）；「从未被领走」（queued + queue pending + claimed_at IS NULL，#346 租约事实判据）的输入打
  //     `messages.cancelled_at` 未执行标记；终态提交后另起小事务合成 `run_end`（只碰 chat_sessions 单行，
  //     不成环的理据同 provisioner 拆事务 A/B 注记；§7.3 统一口径 allocSeq + `<runId>:final:run_end` +
  //     ON CONFLICT，#502 M-2 半截正文并进 payload），best-effort：失败只告警、不回滚已提交终态。
  //     未接：`markPendingCallsCancelledTx`（agent-api caller 工具调用的 CAS 账属 agent_api 主体的 run；
  //     只读 run 的主体是 application，§8.6 判据下不会有 caller in flight，与 applications.js 归档同取舍）。
  const reportSeg = safeSegment(reportUserId, 'report_user_id');
  const cwdPrefix = `${PROJECTS_RO_DEST}/${reportSeg}/`;
  // 转义只作用于**用户可变段**：`PROJECTS_RO_DEST` 是平台单一真值（含 `_`，但那是逐字前缀，
  // 不是通配来源）；只把 safeSegment 允许的 `_`（LIKE 单字符通配）与 `%`/`\` 反斜线转义。
  const cwdLike = `${PROJECTS_RO_DEST}/${reportSeg.replace(/[\\%_]/g, (c) => `\\${c}`)}/%`;
  const client = await pool.connect();
  const stoppedRuns = [];
  const runEnds = [];
  try {
    await client.query('BEGIN');
    const active = await client.query(
      `SELECT r.id, r.session_id, r.status AS run_status, q.status AS queue_status,
              q.claimed_at, q.attempts
         FROM runs r
         JOIN chat_sessions s ON s.id = r.session_id
         LEFT JOIN run_queue q ON q.run_id = r.id
        WHERE s.user_id = $1 AND s.cwd LIKE $2 ESCAPE '\\'
          AND r.status IN ('queued', 'running', 'cancelling')
        FOR UPDATE OF r`,
      [supervisorUserId, cwdLike],
    );
    for (const row of active.rows ?? []) {
      await terminateReadonlyRunTx(client, row);
      stoppedRuns.push(row.id);
      runEnds.push({ session_id: row.session_id, run_id: row.id, attempt: Number(row.attempts ?? 1) });
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err; // 停在 ②：拷贝原样留着（没人还能进，新 run 进不来、活跃 run 收敛后会自行失败）
  } finally {
    client.release?.();
  }
  steps.push('cancel_runs');

  // 事务 B：逐 run 合成 run_end（只碰 chat_sessions 单行 + run_events；失败不回滚已提交终态）。
  await synthesizeReadonlyRunEnds(pool, runEnds, log);

  // ③ 移除宿主侧拷贝（单应用撤一个；整下级撤整个报告目录）。出根安全来自两点（PR #1387 N1：
  // 注释与实现对齐，不另加 realpath 判）：目标路径全由 safeSegment 过的段拼出（无 `..`/`/`/控制
  // 字符的穿越面）；`rmSync` 默认 dereference=false，碰符号链只摘链本身、不顺着链吃宿主别处的树
  //（显式 realpath/链判在 `removeApplicationCopy`，发布路径另有 N6 换根判，撤销这里不重复）。
  const targets = applicationId
    ? [projectsRoCopyPath(userSpaceRoot, supervisorFdeName, reportUserId, applicationId)]
    : [projectsRoReportDir(userSpaceRoot, supervisorFdeName, reportUserId)];
  for (const target of targets) {
    try { fsImpl.rmSync(target, { recursive: true, force: true }); }
    catch (err) { log.warn?.(`[projects-ro] revoke remove failed: ${target}: ${err.message}`); throw err; } // 停在 ③，不许「没删干净却记了完成」
  }
  steps.push('remove_copy');

  // ④ 审计（audit 注入；缺省 best-effort 打日志，形状与 auth.audit 一致）。
  // PR #1396 评审 S2：actor 是**操作的管理员**（调用方透传 actorId）；缺省回退主管是旧形状
  //（无操作者可得的调用面，如内部触发），不再让撤销台账把「谁撤的」记成被撤关系里的人。
  const detail = { reason, report_user_id: reportUserId, application_id: applicationId, stopped_runs: stoppedRuns, steps };
  if (typeof audit === 'function') await audit({ actorId: actorId ?? supervisorUserId, action: ACTIONS.PROJECTS_RO_REVOKE, target: reportUserId, details: detail });
  else log.info?.(`[projects-ro] projects_ro.revoke ${JSON.stringify(detail)}`);
  steps.push('audit');
  return { steps, stoppedRuns };
}

/**
 * run 生命周期复验（§8.6：create / enqueue / claim / execute 各点调用，判据同源不复造）：
 * 只读 run 的会话行必须 ① mode=readonly、② subject 是 application、③ cwd **逐字等于**该主体的
 * 派生只读路径、④ 此刻授权查询仍命中（直属 × 注册 × 非 archived × **两侧活状态**（复审建议 1/2：
 * 单条形与集合形共用同一段 SQL，主管停用同样不命中；活口径含 awaiting_credential），一次查询）、
 * ⑤ 宿主侧拷贝此刻在盘且不是符号链。一个不满足 ⇒ fail-closed 抛（撤销生效的那一刻起，任何后续点都进不来；
 * 过期拷贝不背信任）。
 */
export async function revalidateReadonlyRunTicket({
  pool, fs: fsImpl = fs, userSpaceRoot,
  supervisorUserId, supervisorFdeName, subjectType, subjectId, mode, cwd,
  requireCopy = true,
} = {}) {
  if (mode !== 'readonly') {
    throw new ProjectsRoError('mode_not_allowed', `只读 run 复验要求 mode=readonly，实际：${String(mode)}`, { httpStatus: 403, details: { field: 'mode' } });
  }
  if (subjectType !== 'application' || typeof subjectId !== 'string') {
    throw new ProjectsRoError('subject_forbidden', '只读 run 的主体必须是 application', { httpStatus: 403, details: { field: 'subject_type' } });
  }
  // ④授权现查（一次查询 = §8.6 各点共用的判据，不重复造）
  const row = await authorizedReadonlySubject({ pool, supervisorUserId, applicationId: subjectId });
  if (!row) {
    throw new ProjectsRoError('subject_forbidden', `主体此刻不再授权只读访问（撤销/归档/非直属）：${subjectId}`, { httpStatus: 403, details: { field: 'subject_id' } });
  }
  // ③cwd 逐字等于派生路径
  const expectedCwd = projectsRoContainerCwd(row.report_user_id, subjectId);
  if (cwd !== expectedCwd) {
    throw new ProjectsRoError('cwd_mismatch', `只读 run 的 cwd 与派生路径不一致：${String(cwd)} ≠ ${expectedCwd}`, { httpStatus: 403, details: { field: 'cwd' } });
  }
  // ⑤宿主侧拷贝在盘且形态合法。`requireCopy=false`（调用方拿不到 userSpaceRoot，如队列投递腿）⇒
  // 只跑 ①②③④（授权/主体/mode/cwd 全查），拷贝在盘判由后续 claim/execute 全量复验兜住（fail-closed 链不断）。
  if (!requireCopy) return { allowed: true, cwd: expectedCwd, reportUserId: row.report_user_id, copyCheck: 'skipped' };
  if (typeof userSpaceRoot !== 'string' || userSpaceRoot === '' || typeof supervisorFdeName !== 'string' || supervisorFdeName === '') {
    // 无法定位拷贝根（主管无工位 / userSpaceRoot 未配）：拷贝不可能在盘 ⇒ fail-closed。
    throw new ProjectsRoError('copy_missing', `无法核验宿主侧拷贝（缺 userSpaceRoot 或主管 fde_name），过期拷贝不背信任：${subjectId}`, { httpStatus: 410, details: { field: 'cwd' } });
  }
  const hostCopy = projectsRoCopyPath(userSpaceRoot, supervisorFdeName, row.report_user_id, subjectId);
  let st;
  try { st = fsImpl.lstatSync(hostCopy); } catch {
    throw new ProjectsRoError('copy_missing', `宿主侧拷贝不在盘（撤销已生效/未发布），过期拷贝不背信任：${hostCopy}`, { httpStatus: 410, details: { field: 'cwd' } });
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new ProjectsRoError('copy_invalid', `宿主侧拷贝形态非法（符号链/非目录）：${hostCopy}`, { httpStatus: 410 });
  }
  return { allowed: true, cwd: expectedCwd, reportUserId: row.report_user_id };
}

/**
 * 生命周期复验被拒的审计留痕（§8.6「各点被撤销 ⇒ 拒/取消并记审计」）。复用已登记的
 * `projects_ro.revoke` 动作（共享 audit-actions.js 不在本单红线内，不新造动作；reason 里点名
 * 被拒的点与错误码）；best-effort（失败只告警，不把 4xx 拒答升格成 5xx）。
 */
export async function auditRevalidateRejection({
  pool, actorId = null, point, applicationId = null, reportUserId = null, code = null, stoppedRuns = [], log = console,
} = {}) {
  try {
    await audit(pool, {
      actorId,
      action: ACTIONS.PROJECTS_RO_REVOKE,
      target: reportUserId ?? applicationId ?? '',
      details: {
        reason: `revalidate_rejected@${point}:${String(code ?? 'unknown')}`,
        report_user_id: reportUserId, application_id: applicationId,
        stopped_runs: stoppedRuns, steps: [`gate:${point}`],
      },
    });
  } catch (err) {
    log.warn?.(`[projects-ro] revalidate rejection audit failed (point ${point}): ${err?.message ?? err}`);
  }
}
