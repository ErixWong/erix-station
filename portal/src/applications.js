// 应用注册表 API（application-shelf.md §2.1/§2.2/§3.1/§4.1/§13 切片 3；#1244）。
//
// 「注册表即真值」的落点：`applications` 行是权威记录，磁盘目录不是注册表（§2.1）。
// 本模块是纯逻辑 + 依赖注入（pool / fs / 时间工厂）：
//   · 查询与写侧全部走注入的 pool（假库单测零 PG）；
//   · 文件系统只碰三个动作（lstat 判在否 / mkdir 建目录 / rm 删目录），实现由 `fsImpl` 注入
//     （缺省 `node:fs`）——生产路径与单测共用同一份判定代码；
//   · 新表的时间列**由应用侧写入**（0081 的 DDL 无 DEFAULT，照 0080 口径），时间源 `now()` 可注入。
//
// 可见性（§4.1，只认直属主管、不递归）：
//   · 本人：自己的全部（archived 默认隐藏，`includeArchived` 才返回）；
//   · 公开：`idea`/`project` 非 archived，对所有登录用户只读可见（playground 永不上公开面）；
//   · 直属主管：`users.supervisor_id = 我` 的下级的应用（含 playground），archived 同样隐藏
//     （§3.1：archived 从「自己的书架、公开看板、主管页签、应用入口」四处同时消失）。
//   · 详情入口（§4.1）：owner（任何状态）/ 直属主管（非 archived）/ 任何登录用户（非 archived 的 idea|project）。
//
// 有行无目录 ⇒ 响亮报错（§2.1「the application cannot be entered」）：详情入口以 `directory_missing`
// 拒绝进入，不静默给一个进不去的 DTO。有目录无行 ⇒ 注册表里查无此行，天然不上货架（无需代码）。
//
// 创建（§3.1）：只建注册行 + `<userSpaceRoot>/<fde>/projects/<appId>` 目录；**portal 不做 git init/commit**
// （D9，AGENTS §7：门户零 git 写）；初始记录 `playground` + `initializing`；无数量上限；目录段名
// 走 `shared/user-space-dir.js` 的单一真值（#1197）。
//
// 归档（§3.1 软隐藏）：置 archived + 保留全部行与文件；**拒新会话**由 subject-resolver 的
// lifecycle 钩子承担（#1379，`subject_archived` 409）；本模块负责归档时**取消/停止该应用的活跃 run**
// （口径照 `provisioner#terminateActiveRuns` 的 reaper A2 形状：run_queue→cancelled + runs→finished
// + aborted + 「从未被领走」的输入打未执行标记；**作用域收成该应用绑定的会话**）。
//
// 硬删（§3.1，仅 admin）：删注册行 + 属主目录，并显式处置依赖记录——注册表族的
// docs/revisions/transitions/releases/issues/port_claims 同事务删除（FK 无 CASCADE，不删即 23503）；
// 绑定的会话**保留**（transcript 是历史事实，硬删不毁历史账），其悬空主体由 resolver 的 fail-closed
// 判据兜住（查无应用 ⇒ 拒新会话）。处置计数全部进审计 details。
//
// 写侧全部落 `audit_log`：动作名从 `shared/audit-actions.js` 的 registry 常量取（不拼字符串，#986 必修3）；
// 事务内的账走「审计失败即回滚」的严格腿（口径同 `admin.writeAuditOrThrow`），admin 列表的读反记账
// 走吞错腿（口径同 `admin.recordAdminAudit`）。

import fs from 'node:fs';
import path from 'node:path';
import { newId } from './id.js';
import { userSpaceDir } from '../shared/user-space-dir.js';
import { ACTIONS, changes } from '../shared/audit-actions.js';
// ACTIVE_RUN_STATES 是「什么算活跃 run」的单一真源（sessions.js 导出）；这里只借常量字符串，不碰其行为。
import { ACTIVE_RUN_STATES } from './sessions.js';

/** 应用域错误载体：形状与 `DirError`/`SessionError` 一致（code/httpStatus/details/en），http.js 边界翻成 HTTP。 */
export class ApplicationError extends Error {
  constructor(code, message, { httpStatus = 400, details, en } = {}) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    this.en = en;
  }
}

/** 应用 ID 形态（§2.2 / 0081 DDL 的 CHECK 逐字同形：`app_` + 定长 16、31 安全字符集）。 */
export const APPLICATION_ID_RE = /^app_[23456789abcdefghjkmnpqrstuvwxyz]{16}$/;
export const APPLICATION_KINDS = Object.freeze(['playground', 'idea', 'project']);
export const APPLICATION_STATUSES = Object.freeze(['initializing', 'active', 'archived']);

/** 展示名 / 图标 / 简介的长度上限（§3.1：display_name 任意文本；超限 400，不静默截断）。 */
export const DISPLAY_NAME_MAX = 200;
export const ICON_MAX = 512;
export const SUMMARY_MAX = 2000;

/** 应用目录的模式（与 `fsutil.ensureDirSafe` 缺省同口径：组可写由属组 fdeGid 达成，user-space §6.2）。 */
const APP_DIR_MODE = 0o750;

/** 应用绑定会话的判定（§3.3 主体绑定 + §12 迁移前的 cwd 兜底）：subject 绑应用，或旧式 cwd 恰为派生 cwd。 */
const APP_SESSION_MATCH_SQL = `(
         (s.subject_type = 'application' AND s.subject_id = $1)
         OR (s.subject_type IS NULL AND s.cwd = $2)
       )`;

/** 应用的派生 cwd（§5.3：由注册表派生，不接受任意 cwd；目录名即应用短 ID）。 */
export function applicationCwd(applicationId) {
  return `~/projects/${applicationId}`;
}

/** 应用目录绝对路径（§2.2）：段名拼接的唯一真值 `userSpaceDir`；root/fde 不合法 ⇒ 响亮报错不猜。 */
export function applicationDir({ userSpaceRoot, fdeName, applicationId }) {
  try {
    return path.join(userSpaceDir(userSpaceRoot, fdeName), 'projects', applicationId);
  } catch (err) {
    const internal = err?.code === 'internal';
    throw new ApplicationError(internal ? 'internal' : 'validation_failed', err?.message ?? String(err), {
      httpStatus: internal ? 500 : 400,
      details: internal ? undefined : { field: 'fde_name' },
      en: internal ? 'userSpaceRoot is not configured' : 'the fde_name cannot address a user-space directory',
    });
  }
}

/** 注册行 → DTO（响应契约：货架卡片 + 详情共用的最小键集 + repo 四键 + 派生 cwd）。 */
function applicationDto(row) {
  return {
    id: row.id,
    display_name: row.display_name,
    icon: row.icon ?? null,
    kind: row.kind,
    status: row.status,
    summary: row.summary ?? null,
    owner_user_id: row.owner_user_id,
    repo_host: row.repo_host ?? null,
    repo_org: row.repo_org ?? null,
    repo_name: row.repo_name ?? null,
    repo_branch: row.repo_branch ?? null,
    repo_verified_at: row.repo_verified_at ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    archived_at: row.archived_at ?? null,
    archived_by: row.archived_by ?? null,
    cwd: applicationCwd(row.id),
  };
}

const APP_COLUMNS = `a.id, a.display_name, a.icon, a.kind, a.status, a.summary, a.owner_user_id,
       a.repo_host, a.repo_org, a.repo_name, a.repo_branch, a.repo_verified_at,
       a.created_at, a.updated_at, a.archived_at, a.archived_by`;

/**
 * GET /api/applications → `{ items: [...] }`（§4.1 可见性过滤，SQL 单点承载；不给归档件留后门：
 * archived 只在「本人 + includeArchived」这一格出现）。
 * 排序 `updated_at DESC, id`（id 兜底成全序，翻页/刷新稳定）。
 */
export async function listApplicationsForActor(pool, { actorId, includeArchived = false } = {}) {
  if (typeof actorId !== 'string' || actorId === '') throw appActorRequired();
  const res = await pool.query(
    `SELECT ${APP_COLUMNS}
       FROM applications a
       LEFT JOIN users owner ON owner.id = a.owner_user_id
      WHERE (a.status <> 'archived'
               AND (a.owner_user_id = $1 OR a.kind IN ('idea', 'project') OR owner.supervisor_id = $1))
         OR ($2::boolean AND a.owner_user_id = $1)
      ORDER BY a.updated_at DESC, a.id`,
    [actorId, includeArchived === true],
  );
  return { items: (res.rows ?? []).map(applicationDto) };
}

/**
 * GET /api/admin/fdes/:fdeName/applications（§13 切片 3 的管理面命名；旧 `/dirs` 派生视图不动，
 * 改名与退役归 §12 迁移切片）。注册表视图：**含 archived**（管理员要看全量）。
 * 读他人私域的反记账照 `admin.fde_dirs_listed` 口径（readAudit=required + 吞错腿）。
 */
export async function listApplicationsForFde({ pool, fdeName, actorId = null, log = console } = {}) {
  const fde = await resolveTargetFdeRow(pool, fdeName);
  const res = await pool.query(
    `SELECT ${APP_COLUMNS}
       FROM applications a
      WHERE a.owner_user_id = $1
      ORDER BY a.updated_at DESC, a.id`,
    [fde.id],
  );
  const items = (res.rows ?? []).map(applicationDto);
  // `action: ACTIONS.…` 的写法同时是覆盖闸「required 动作必须被写侧引用」的锚（audit-coverage 扫描该形状）。
  const audit = {
    action: ACTIONS.ADMIN_FDE_APPLICATIONS_LISTED,
    target: fdeName,
    details: { fde_name: fdeName, item_count: items.length },
  };
  // 吞错腿（读反记账失败无害，口径同 admin.recordAdminAudit；不链 .catch——同步抛的假 pool 也要兜住）。
  try {
    await recordAdminAuditLike(pool, actorId, audit);
  } catch (err) {
    log.warn?.(`[applications] 读反记账失败已忽略 ${audit.action}: ${String(err?.message ?? err)}`);
  }
  return { items };
}

/** 与 `admin.recordAdminAudit` 同一条 INSERT（读反记账户；不 import admin.js 整链，理由见文件头注入纪律）。 */
function recordAdminAuditLike(db, actorId, { action, target = '', details = {} }) {
  return db.query(
    `INSERT INTO audit_log (actor_id, action, target, details) VALUES ($1, $2, $3, $4)`,
    [actorId, action, target, JSON.stringify(details)],
  );
}

/** 严格腿（同事务、失败即回滚）：与 `admin.writeAuditOrThrow` 同一条 INSERT（口径同源，注释指回）。 */
async function auditOrThrow(db, actorId, { action, target = '', details = {} }) {
  await db.query(
    `INSERT INTO audit_log (actor_id, action, target, details) VALUES ($1, $2, $3, $4)`,
    [actorId, action, target, JSON.stringify(details)],
  );
}

/** fde_name → 用户行（不限 status，离职 FDE 的注册表仍是可读对象；口径同 admin-seat-content.resolveTargetFde）。 */
async function resolveTargetFdeRow(pool, fdeName) {
  const res = await pool.query(`SELECT id, fde_name, status FROM users WHERE fde_name = $1`, [fdeName]);
  const row = res.rows?.[0];
  if (!row || !row.id) {
    throw new ApplicationError('not_found', `FDE「${fdeName}」不存在`, {
      httpStatus: 404, details: { field: 'fde_name' }, en: `FDE "${fdeName}" does not exist`,
    });
  }
  return row;
}

function appActorRequired() {
  return new ApplicationError('internal', '缺少请求者身份', { httpStatus: 500, en: 'actor identity is missing' });
}

function appNotFound() {
  return new ApplicationError('not_found', '应用不存在', { httpStatus: 404, en: 'application not found' });
}

function appForbidden(message = '无权访问该应用', en = 'no access to this application') {
  return new ApplicationError('forbidden', message, { httpStatus: 403, en });
}

/** 注册行 + 属主侧判据（主管关系、工位名）一次取全；查无 ⇒ null（调用方映 404）。 */
async function fetchApplicationRow(pool, applicationId) {
  const res = await pool.query(
    `SELECT ${APP_COLUMNS},
            owner.supervisor_id AS owner_supervisor_id, owner.fde_name AS owner_fde_name
       FROM applications a
       LEFT JOIN users owner ON owner.id = a.owner_user_id
      WHERE a.id = $1`,
    [applicationId],
  );
  return res.rows?.[0] ?? null;
}

/**
 * 详情（GET /api/applications/:id，§4.1 的三档入口）：
 *   owner（任何状态，含 archived——恢复入口要先看得见）/
 *   直属主管（非 archived——archived 从主管页签消失）/
 *   任何登录用户（非 archived 的 idea|project，只读）。
 * 命中可见性后再过目录闸：**有行无目录 ⇒ 409 `directory_missing`**（§2.1，不可进入；不静默）。
 */
export async function getApplication({ pool, fsImpl = fs, userSpaceRoot, actorId, applicationId } = {}) {
  if (typeof actorId !== 'string' || actorId === '') throw appActorRequired();
  const row = await fetchApplicationRow(pool, applicationId);
  if (!row) throw appNotFound();
  assertDetailVisible(row, actorId);
  assertDirectoryPresent({ row, userSpaceRoot, fsImpl });
  return applicationDto(row);
}

/** §4.1 可见性判据（详情面唯一的一份；list 的 SQL 谓词与本函数的每一格一一对应，测试同表钉）。 */
function assertDetailVisible(row, actorId) {
  if (row.owner_user_id === actorId) return; // owner 任何状态可进（含 archived 的恢复入口）
  if (row.status === 'archived') throw appNotFoundLikeArchived();
  // 公开只读：idea|project（playground 永不公开）。
  if (row.kind === 'idea' || row.kind === 'project') return;
  // 直属主管：只认 owner 这一行的 supervisor_id 字段（一次等值比较，不递归）。
  if (row.owner_supervisor_id != null && row.owner_supervisor_id === actorId) return;
  throw appForbidden();
}

/** archived 的非 owner：列表四隐同口径，详情按「不存在」处理（不给 archived 留探测面）。 */
function appNotFoundLikeArchived() {
  return appNotFound();
}

/** 有行无目录的判定（§2.1）：目录不存在、或被换成 symlink/文件 ⇒ 一律「不可进入」。 */
function assertDirectoryPresent({ row, userSpaceRoot, fsImpl }) {
  const dir = applicationDir({ userSpaceRoot, fdeName: row.owner_fde_name, applicationId: row.id });
  let present = false;
  try {
    present = fsImpl.lstatSync(dir).isDirectory(); // symlink 的 lstat 不是目录 ⇒ 同判不可进入
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (!present) {
    throw new ApplicationError('directory_missing', '注册表有记录但目录缺失，应用不可进入', {
      httpStatus: 409,
      details: { application_id: row.id },
      en: 'the registry row exists but the directory is missing; the application cannot be entered',
    });
  }
}

// ── 写侧 ─────────────────────────────────────────────────────────────────────

function withTx(pool, fn) {
  return (async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* 连接已断：回滚随连接销毁 */ }
      throw err;
    } finally {
      client.release?.();
    }
  })();
}

/** 创建入参的机械校验（§3.1：display_name 必填任意文本；icon/summary 可空；v1 初始 kind 恒 playground）。 */
function assertCreateBody(body) {
  const b = body && typeof body === 'object' ? body : {};
  const displayName = typeof b.display_name === 'string' ? b.display_name.trim() : '';
  if (!displayName) {
    throw new ApplicationError('validation_failed', 'display_name 为必填字段', {
      details: { field: 'display_name' }, en: 'display_name is required',
    });
  }
  if (displayName.length > DISPLAY_NAME_MAX) {
    throw new ApplicationError('validation_failed', `display_name 超过 ${DISPLAY_NAME_MAX} 字符`, {
      details: { field: 'display_name', max: DISPLAY_NAME_MAX }, en: `display_name exceeds ${DISPLAY_NAME_MAX} characters`,
    });
  }
  const icon = b.icon === undefined || b.icon === null ? null : b.icon;
  if (icon !== null && (typeof icon !== 'string' || icon.length > ICON_MAX)) {
    throw new ApplicationError('validation_failed', `icon 必须是不超过 ${ICON_MAX} 字符的字符串`, {
      details: { field: 'icon', max: ICON_MAX }, en: `icon must be a string of at most ${ICON_MAX} characters`,
    });
  }
  const summary = b.summary === undefined || b.summary === null ? null : b.summary;
  if (summary !== null && (typeof summary !== 'string' || summary.length > SUMMARY_MAX)) {
    throw new ApplicationError('validation_failed', `summary 必须是不超过 ${SUMMARY_MAX} 字符的字符串`, {
      details: { field: 'summary', max: SUMMARY_MAX }, en: `summary must be a string of at most ${SUMMARY_MAX} characters`,
    });
  }
  // 初始记录恒 playground（§3.1）；kind 传了别的值就是误用，响亮拒绝而不是静默改写。
  if (b.kind !== undefined && b.kind !== 'playground') {
    throw new ApplicationError('validation_failed', '应用初始 kind 只能是 playground（kind 变更走迁移审批，切片 5）', {
      details: { field: 'kind' }, en: 'a new application always starts as playground (kind transitions land in slice 5)',
    });
  }
  return { display_name: displayName, icon, summary };
}

/**
 * POST /api/applications（§3.1）：注册行 + 目录两步，顺序即判据——**先目录后注册行**：
 *   · 目录建了、行没落 ⇒「有目录无行」，不上货架、可进可删（§2.1 的正常态），重试即可；
 *   · 反过来（先行后目录）失败会留下「有行无目录」的必错入口。
 * 目录属主 chown 给 fdeUid/fdeGid（agent 必须能写；两个都给，`-1` 留 root 组的坑见 fsutil 长注）；
 * 失败只告警不阻断（非 root 开发环境无 chown 权限，生产 root 必成——口径同 `ensureDirSafe`）。
 * **不执行任何 git 命令**（D9：门户零 git 写；init/commit 归 owner 的初始化 run）。无数量上限。
 */
export async function createApplication({
  pool, fsImpl = fs, userSpaceRoot, actorId, fdeName, uid = null, gid = null,
  body = {}, now = () => new Date(), log = console,
} = {}) {
  if (typeof actorId !== 'string' || actorId === '') throw appActorRequired();
  if (!fdeName) {
    throw new ApplicationError('fde_name_required', '当前用户未分配工位，无处安放应用', {
      httpStatus: 400, details: { field: 'fde_name' }, en: 'the current user has no seat assigned, so there is nowhere to place an application',
    });
  }
  const fields = assertCreateBody(body);
  const id = newId('app');
  if (!APPLICATION_ID_RE.test(id)) {
    // 生成器形态漂移（id.js 改动）必须当场炸，不能让脏 ID 落库后再考古。
    throw new ApplicationError('internal', '生成的应用 ID 形态非法', { httpStatus: 500, en: 'the generated application id is malformed' });
  }
  const dir = applicationDir({ userSpaceRoot, fdeName, applicationId: id });
  fsImpl.mkdirSync(dir, { recursive: true, mode: APP_DIR_MODE });
  try { fsImpl.chmodSync(dir, APP_DIR_MODE); } catch (err) {
    log.warn?.(`[applications] chmod ${dir} failed: ${String(err?.message ?? err)}`);
  }
  if (uid !== null || gid !== null) {
    try { fsImpl.chownSync(dir, uid ?? -1, gid ?? -1); } catch (err) {
      log.warn?.(`[applications] chown ${dir} failed: ${String(err?.message ?? err)}`);
    }
  }
  const ts = now();
  await withTx(pool, async (client) => {
    await client.query(
      `INSERT INTO applications (id, display_name, icon, owner_user_id, kind, status, summary, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, fields.display_name, fields.icon, actorId, 'playground', 'initializing', fields.summary, ts, ts],
    );
    await auditOrThrow(client, actorId, {
      action: ACTIONS.USER_APPLICATION_CREATED,
      target: id,
      details: { kind: 'playground', display_name: fields.display_name, status: 'initializing' },
    });
  });
  return {
    id, display_name: fields.display_name, icon: fields.icon, kind: 'playground', status: 'initializing',
    summary: fields.summary, owner_user_id: actorId,
    repo_host: null, repo_org: null, repo_name: null, repo_branch: null, repo_verified_at: null,
    created_at: ts, updated_at: ts, archived_at: null, archived_by: null,
    cwd: applicationCwd(id),
  };
}

/** PATCH 白名单（kind/status 不在其中：kind 走切片 5 的迁移审批，status 走归档/恢复）。 */
const PATCHABLE = Object.freeze(['display_name', 'icon', 'summary']);

function assertPatchBody(body) {
  const b = body && typeof body === 'object' ? body : {};
  const keys = Object.keys(b);
  if (keys.length === 0) {
    throw new ApplicationError('validation_failed', '至少提供一个可改字段', {
      details: { field: 'body', allowed: [...PATCHABLE] },
      en: 'provide at least one field to update',
    });
  }
  const out = {};
  for (const key of keys) {
    if (!PATCHABLE.includes(key)) {
      throw new ApplicationError('validation_failed', `不支持修改字段 ${key}`, {
        details: { field: key, allowed: [...PATCHABLE] }, en: `field ${key} is not updatable`,
      });
    }
    const value = b[key];
    if (key === 'display_name') {
      const trimmed = typeof value === 'string' ? value.trim() : '';
      if (!trimmed) {
        throw new ApplicationError('validation_failed', 'display_name 不能为空', {
          details: { field: key }, en: 'display_name must not be empty',
        });
      }
      if (trimmed.length > DISPLAY_NAME_MAX) {
        throw new ApplicationError('validation_failed', `display_name 超过 ${DISPLAY_NAME_MAX} 字符`, {
          details: { field: key, max: DISPLAY_NAME_MAX }, en: `display_name exceeds ${DISPLAY_NAME_MAX} characters`,
        });
      }
      out.display_name = trimmed;
    } else {
      if (value !== null && typeof value !== 'string') {
        throw new ApplicationError('validation_failed', `${key} 只能是字符串或 null`, {
          details: { field: key }, en: `${key} must be a string or null`,
        });
      }
      const max = key === 'icon' ? ICON_MAX : SUMMARY_MAX;
      if (typeof value === 'string' && value.length > max) {
        throw new ApplicationError('validation_failed', `${key} 超过 ${max} 字符`, {
          details: { field: key, max }, en: `${key} exceeds ${max} characters`,
        });
      }
      out[key] = value ?? null;
    }
  }
  return out;
}

/**
 * PATCH /api/applications/:id（§4.1「只有 owner 能改」）：白名单三字段；差分口径复用
 * `shared/audit-actions.js#changes`（一个事实一个源）。无实际变化 ⇒ 不写库不记账（假账红线）。
 * archived 拒改（409）：归档 = 从入口消失，改名修图标属于入口内的编辑动作，先恢复再改。
 */
export async function updateApplication({ pool, actorId, applicationId, body = {}, now = () => new Date() } = {}) {
  if (typeof actorId !== 'string' || actorId === '') throw appActorRequired();
  const row = await fetchApplicationRow(pool, applicationId);
  if (!row) throw appNotFound();
  if (row.owner_user_id !== actorId) {
    throw appForbidden('只有应用属主能修改它', 'only the application owner may modify it');
  }
  if (row.status === 'archived') {
    throw new ApplicationError('application_archived', '应用已归档，先恢复再修改', {
      httpStatus: 409, details: { application_id: row.id }, en: 'the application is archived; restore it before editing',
    });
  }
  const updates = assertPatchBody(body);
  const before = { display_name: row.display_name ?? '', icon: row.icon ?? null, summary: row.summary ?? null };
  const diff = changes(before, { ...before, ...updates }, PATCHABLE);
  if (Object.keys(diff).length === 0) return applicationDto(row); // 没改就是没改：不刷 updated_at、不记假账
  const ts = now();
  const setCols = Object.keys(updates).map((k, i) => `${k} = $${i + 1}`).join(', ');
  await withTx(pool, async (client) => {
    await client.query(
      `UPDATE applications SET ${setCols}, updated_at = $${Object.keys(updates).length + 1} WHERE id = $${Object.keys(updates).length + 2}`,
      [...Object.values(updates), ts, row.id],
    );
    await auditOrThrow(client, actorId, {
      action: ACTIONS.USER_APPLICATION_UPDATED, target: row.id, details: { changes: diff },
    });
  });
  return applicationDto({ ...row, ...updates, updated_at: ts });
}

/**
 * 归档时取消/停止该应用的活跃 run（§3.1；口径照 `provisioner#terminateActiveRuns` 的 reaper A2 形状，
 * 作用域从「该用户全部会话」收成「该应用绑定的会话」）。锁序 runs → run_queue 与 reaper 同序。
 * ⚠ `executor='portal'` 的 run 无 run_queue 行（JOIN 天然漏掉），照 provisioner 的补丁分支单独收敛；
 * 其 in-flight caller 工具调用的 CAS 撤销（markPendingCallsCancelledTx）未接（agent-api 侧账），见模块注记。
 * 返回被取消的 run 条数（进审计）。
 */
async function cancelActiveRunsForApplication(client, { applicationId, log }) {
  const appCwd = applicationCwd(applicationId);
  let cancelled = 0;
  const active = await client.query(
    `SELECT r.id, r.session_id, q.attempts, r.status AS run_status, q.status AS queue_status, q.claimed_at
       FROM runs r
       JOIN run_queue q ON q.run_id = r.id
      WHERE r.status IN ${ACTIVE_RUN_STATES}
        AND r.session_id IN (SELECT s.id FROM chat_sessions s WHERE ${APP_SESSION_MATCH_SQL})
      FOR UPDATE OF r`,
    [applicationId, appCwd],
  );
  for (const run of active.rows ?? []) {
    await client.query(
      `UPDATE run_queue SET status='cancelled', claim_token=NULL, owner_container_id=NULL,
                            lease_until=NULL, claimed_at=NULL
        WHERE run_id=$1`,
      [run.id],
    );
    await client.query(
      `UPDATE runs SET status='finished', termination='{"reason":"aborted"}'::jsonb,
                       cancel_requested_at=COALESCE(cancel_requested_at, now()), ended_at=now()
        WHERE id=$1 AND status IN ${ACTIVE_RUN_STATES}`,
      [run.id],
    );
    // 「从未被领走」才打未执行标记（判据是租约事实，#346 口径与 provisioner 同源）。
    if (run.run_status === 'queued' && run.queue_status === 'pending' && run.claimed_at == null) {
      await client.query(
        `UPDATE messages SET cancelled_at = now()
          WHERE run_id = $1 AND role = 'user' AND cancelled_at IS NULL`,
        [run.id],
      );
    }
    cancelled += 1;
  }
  // portal 执行体的 run（无 run_queue 行）：同事务收敛为 finished + aborted（幂等，终态不重复动）。
  const portalActive = await client.query(
    `SELECT r.id FROM runs r
      WHERE r.executor = 'portal'
        AND r.status IN ${ACTIVE_RUN_STATES}
        AND r.session_id IN (SELECT s.id FROM chat_sessions s WHERE ${APP_SESSION_MATCH_SQL})
      FOR UPDATE OF r`,
    [applicationId, appCwd],
  );
  for (const run of portalActive.rows ?? []) {
    await client.query(
      `UPDATE runs SET status = 'finished', termination = '{"reason":"aborted"}'::jsonb,
                       cancel_requested_at = COALESCE(cancel_requested_at, now()), ended_at = now()
        WHERE id = $1 AND status IN ${ACTIVE_RUN_STATES}`,
      [run.id],
    );
    cancelled += 1;
  }
  if (cancelled > 0) log.info?.(`[applications] 归档取消活跃 run：application=${applicationId} count=${cancelled}`);
  return cancelled;
}

/** 归档前的共同闸：存在 + owner + 未归档。返回注册行。 */
async function fetchOwnedMutable(pool, { actorId, applicationId }) {
  if (typeof actorId !== 'string' || actorId === '') throw appActorRequired();
  const row = await fetchApplicationRow(pool, applicationId);
  if (!row) throw appNotFound();
  if (row.owner_user_id !== actorId) {
    throw appForbidden('只有应用属主能归档/恢复它', 'only the application owner may archive or restore it');
  }
  return row;
}

/**
 * POST /api/applications/:id/archive（§3.1 软隐藏）：置 archived + 保留全部行与文件（本函数**不碰 fs**）；
 * 同事务取消该应用的活跃 run；「拒新会话」由 subject-resolver 的 archived 钩子承担（#1379）。
 */
export async function archiveApplication({ pool, actorId, applicationId, now = () => new Date(), log = console } = {}) {
  const row = await fetchOwnedMutable(pool, { actorId, applicationId });
  if (row.status === 'archived') {
    throw new ApplicationError('already_archived', '应用已归档', {
      httpStatus: 409, details: { application_id: row.id }, en: 'the application is already archived',
    });
  }
  const ts = now();
  const runsCancelled = await withTx(pool, async (client) => {
    await client.query(
      `UPDATE applications SET status = 'archived', archived_at = $2, archived_by = $3, updated_at = $2
        WHERE id = $1 AND status <> 'archived'`,
      [row.id, ts, actorId],
    );
    const n = await cancelActiveRunsForApplication(client, { applicationId: row.id, log });
    await auditOrThrow(client, actorId, {
      action: ACTIONS.USER_APPLICATION_ARCHIVED,
      target: row.id,
      details: { from_status: row.status, runs_cancelled: n },
    });
    return n;
  });
  return { ...applicationDto(row), status: 'archived', archived_at: ts, archived_by: actorId, updated_at: ts, runs_cancelled: runsCancelled };
}

/**
 * POST /api/applications/:id/restore：archived → `active`。
 * 裁决注记：DDL 没有「归档前状态」列，§3.1 的状态链是 `initializing → active → archived`（archived
 * 排在 active 之后），恢复一律回 `active`；从未被 runner 确认过 git 的初始化件，由确认路径的
 * 幂等写 `active` 承接，不会倒退。`from_status` 的真值只进审计（details.to_status）。
 */
export async function restoreApplication({ pool, actorId, applicationId, now = () => new Date() } = {}) {
  const row = await fetchOwnedMutable(pool, { actorId, applicationId });
  if (row.status !== 'archived') {
    throw new ApplicationError('not_archived', '应用未处于归档状态', {
      httpStatus: 409, details: { application_id: row.id }, en: 'the application is not archived',
    });
  }
  const ts = now();
  await withTx(pool, async (client) => {
    await client.query(
      `UPDATE applications SET status = 'active', archived_at = NULL, archived_by = NULL, updated_at = $2
        WHERE id = $1 AND status = 'archived'`,
      [row.id, ts],
    );
    await auditOrThrow(client, actorId, {
      action: ACTIONS.USER_APPLICATION_RESTORED, target: row.id, details: { to_status: 'active' },
    });
  });
  return { ...applicationDto(row), status: 'active', archived_at: null, archived_by: null, updated_at: ts };
}

/**
 * DELETE /api/applications/:id（§3.1 硬删，仅 admin；`roles.is_admin` 判定在 http.js 的 requireAdmin，
 * 本函数再守一道——模块可被非 HTTP 调用方复用，权限不许只长在外层）：
 *   ① 先删目录再删行：中途失败留下「有目录无行」（正常态，可重试）；反序会留下「有行无目录」的必错入口。
 *   ② 依赖记录的显式处置（同事务）：注册表族六张子表按 FK 反向删除（不删即 23503）；
 *      绑定会话保留（历史账），悬空主体由 resolver 的 fail-closed 兜住；计数入审计。
 *   ③ 目录不存在（已被清走）不算失败，审计记 `directory: 'absent'`；属主无工位记 `'no_seat'`。
 */
export async function hardDeleteApplication({
  pool, fsImpl = fs, userSpaceRoot, actorId, actorIsAdmin = false, applicationId, now = () => new Date(), log = console,
} = {}) {
  if (typeof actorId !== 'string' || actorId === '') throw appActorRequired();
  if (actorIsAdmin !== true) {
    throw new ApplicationError('insufficient_role', '只有管理员能硬删应用', {
      httpStatus: 403, en: 'only administrators may hard-delete an application',
    });
  }
  const row = await fetchApplicationRow(pool, applicationId);
  if (!row) throw appNotFound();

  // ① 目录（行还指着它时删，重试路径永远收敛）。
  let directory = 'no_seat';
  if (row.owner_fde_name) {
    const dir = applicationDir({ userSpaceRoot, fdeName: row.owner_fde_name, applicationId: row.id });
    let present = false;
    try { fsImpl.lstatSync(dir); present = true; } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (present) {
      fsImpl.rmSync(dir, { recursive: true, force: true });
      directory = 'removed';
    } else {
      directory = 'absent';
    }
  }

  // ② 行与依赖（同事务 + 同事务审计，审计失败整体回滚 = 目录先删的重试安全前提）。
  const outcome = await withTx(pool, async (client) => {
    const del = async (sql, params = [row.id]) => {
      const res = await client.query(sql, params);
      return Number(res?.rowCount ?? 0);
    };
    const docRevisions = await del(
      `DELETE FROM application_doc_revisions
        WHERE doc_id IN (SELECT id FROM application_docs WHERE application_id = $1)`,
    );
    const docs = await del(`DELETE FROM application_docs WHERE application_id = $1`);
    const transitions = await del(`DELETE FROM application_transitions WHERE application_id = $1`);
    const releases = await del(`DELETE FROM application_releases WHERE application_id = $1`);
    const issues = await del(`DELETE FROM application_issues WHERE application_id = $1`);
    const claims = await del(`DELETE FROM application_port_claims WHERE application_id = $1`);
    const appCwd = applicationCwd(row.id);
    const sessionsRes = await client.query(
      `SELECT count(*)::int AS n FROM chat_sessions s WHERE ${APP_SESSION_MATCH_SQL}`,
      [row.id, appCwd],
    );
    const sessions = Number(sessionsRes.rows?.[0]?.n ?? 0);
    await del(`DELETE FROM applications WHERE id = $1`);
    await auditOrThrow(client, actorId, {
      action: ACTIONS.ADMIN_APPLICATION_HARD_DELETED,
      target: row.id,
      details: {
        kind: row.kind,
        owner_user_id: row.owner_user_id,
        fde_name: row.owner_fde_name ?? null,
        directory,
        sessions,
        purged: { doc_revisions: docRevisions, docs, transitions, releases, issues, port_claims: claims },
      },
    });
    return { purged: { doc_revisions: docRevisions, docs, transitions, releases, issues, port_claims: claims }, sessions };
  });

  const { purged, sessions } = outcome;
  log.info?.(`[applications] 硬删应用 ${row.id}（目录处置=${directory}，保留绑定会话=${sessions}）`);
  return { id: row.id, deleted: true, directory, sessions_retained: sessions, purged };
}
