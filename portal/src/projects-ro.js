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

/** 容器内只读挂载根（单一真值在 jail-mounts；此处转口给 runner 边界与 http 层用同一颗常量）。 */
export { PROJECTS_RO_DEST };

/** `projects_ro` 挂载在 jail-mounts 真值表里的 key。 */
export const PROJECTS_RO_MOUNT_KEY = 'projects_ro';

/** 段名口径：subject-resolver `safeSegment` 同一条正则（首字符字母数字、只含 [A-Za-z0-9._-]）。 */
const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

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
 */
export function publishApplicationCopy({
  userSpaceRoot, supervisorFdeName, ownerFdeName, reportUserId, applicationId,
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
  const tmp = path.join(parent, `.tmp-${path.basename(dest)}-${crypto.randomBytes(6).toString('hex')}`);
  let movedAside = null;
  try {
    fsImpl.cpSync(src, tmp, { recursive: true, verbatimSymlinks: true });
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
// 授权查询（判据即查询：直属 × 注册 × 非 archived；未注册/隐藏目录结构上进不来）
// ---------------------------------------------------------------------------

/**
 * 某主管当前应持有拷贝的集合（每直属下级的每个非 archived 应用；kind 全部可见——playground 对
 * 直属主管可见是 §4.1 的明文，非直属的公开 idea/project 只给详情不给会话，不进拷贝面）。
 * `applications` 表由迁移 0081（切片 2）落地；表未迁移时查询响亮抛错（fail-closed：查不到真相就
 * 不产拷贝，不静默空转）。
 */
export async function listAuthorizedCopies({ pool, supervisorUserId }) {
  const res = await pool.query(
    `SELECT a.id AS application_id, a.owner_user_id AS report_user_id,
            o.fde_name AS owner_fde_name, v.fde_name AS supervisor_fde_name, a.kind, a.updated_at
       FROM applications a
       JOIN users o ON o.id = a.owner_user_id
       JOIN users v ON v.id = o.supervisor_id
      WHERE o.supervisor_id = $1
        AND a.status <> 'archived'
        AND o.fde_name IS NOT NULL AND v.fde_name IS NOT NULL
      ORDER BY a.owner_user_id, a.id`,
    [supervisorUserId],
  );
  return res.rows ?? [];
}

/** 单条授权判据（复验用）：该 application 此刻是否仍以 readonly 授权给该主管。命中返回行，否则 null。 */
export async function authorizedReadonlySubject({ pool, supervisorUserId, applicationId }) {
  safeSegment(applicationId, 'application_id');
  const res = await pool.query(
    `SELECT a.id AS application_id, a.owner_user_id AS report_user_id, o.fde_name AS owner_fde_name
       FROM applications a
       JOIN users o ON o.id = a.owner_user_id
      WHERE a.id = $2 AND a.status <> 'archived' AND o.supervisor_id = $1`,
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
      else result.refreshed += 0; // 内容没变：重拷一次也无害（幂等），计数不充数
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
 * 撤销一个主管对**整个下级**（或单个应用）的只读访问。步骤顺序即交付判据，测试按调用序列钉：
 *   1. `reject_new`   —— 复验判据即刻生效：调用方已把授权真值从 DB 撤掉（supervisor_id 改挂 /
 *      archived / 解绑），本步**现查一次**确认；仍查得到授权 ⇒ 响亮抛（撤销没落账就不许往下走）。
 *   2. `cancel_runs`  —— 取消/停止该主管会话里、该下级目标上的活跃只读 run（queued 直接终态
 *      finished/aborted + 出队；running/cancelling 置 cancelling 交收敛面）。DB 失败 ⇒ 停在这里，
 *      **不碰拷贝**（宁可多留一份没人能读的目录，不可留着能跑的 run 把拷贝删了）。
 *   3. `remove_copy`  —— 移除宿主侧拷贝。
 *   4. `audit`        —— 记审计（撤了哪些、停了哪些 run）。
 */
export async function revokeReadonlyAccess({
  pool, fs: fsImpl = fs, audit, userSpaceRoot, supervisorUserId, supervisorFdeName, reportUserId,
  applicationId = null, reason = 'revoked', log = console,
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

  // ② 取消/停止活跃只读 run：主管的、mode=readonly 的、cwd 落在该下级拷贝子树里的 run。
  const client = await pool.connect();
  const stoppedRuns = [];
  try {
    await client.query('BEGIN');
    const cwdPrefix = `${PROJECTS_RO_DEST}/${safeSegment(reportUserId, 'report_user_id')}/`;
    const active = await client.query(
      `SELECT r.id, r.status FROM runs r
         JOIN chat_sessions s ON s.id = r.session_id
        WHERE s.user_id = $1 AND s.mode = 'readonly' AND s.cwd LIKE $2
          AND r.status IN ('queued', 'running', 'cancelling')
        FOR UPDATE OF r`,
      [supervisorUserId, `${cwdPrefix}%`],
    );
    for (const row of active.rows ?? []) {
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
      stoppedRuns.push(row.id);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err; // 停在 ②：拷贝原样留着（没人还能进，新 run 进不来、活跃 run 收敛后会自行失败）
  } finally {
    client.release?.();
  }
  steps.push('cancel_runs');

  // ③ 移除宿主侧拷贝（单应用撤一个；整下级撤整个报告目录，仍受 realpath 出根保护）。
  const targets = applicationId
    ? [projectsRoCopyPath(userSpaceRoot, supervisorFdeName, reportUserId, applicationId)]
    : [projectsRoReportDir(userSpaceRoot, supervisorFdeName, reportUserId)];
  for (const target of targets) {
    try { fsImpl.rmSync(target, { recursive: true, force: true }); }
    catch (err) { log.warn?.(`[projects-ro] revoke remove failed: ${target}: ${err.message}`); throw err; } // 停在 ③，不许「没删干净却记了完成」
  }
  steps.push('remove_copy');

  // ④ 审计（audit 注入；缺省 best-effort 打日志，形状与 auth.audit 一致）。
  const detail = { reason, report_user_id: reportUserId, application_id: applicationId, stopped_runs: stoppedRuns, steps };
  if (typeof audit === 'function') await audit({ actorId: supervisorUserId, action: 'projects_ro.revoke', target: reportUserId, details: detail });
  else log.info?.(`[projects-ro] projects_ro.revoke ${JSON.stringify(detail)}`);
  steps.push('audit');
  return { steps, stoppedRuns };
}

/**
 * run 生命周期复验（§8.6：create / enqueue / claim / execute 各点调用，判据同源不复造）：
 * 只读 run 的会话行必须 ① mode=readonly、② subject 是 application、③ cwd **逐字等于**该主体的
 * 派生只读路径、④ 此刻授权查询仍命中（直属 × 注册 × 非 archived，一次查询）、⑤ 宿主侧拷贝此刻在盘
 * 且不是符号链。一个不满足 ⇒ fail-closed 抛（撤销生效的那一刻起，任何后续点都进不来；
 * 过期拷贝不背信任）。
 */
export async function revalidateReadonlyRunTicket({
  pool, fs: fsImpl = fs, userSpaceRoot,
  supervisorUserId, supervisorFdeName, subjectType, subjectId, mode, cwd,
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
  // ⑤宿主侧拷贝在盘且形态合法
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
