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
//     三档之外的第三方看不到 playground——详情面对外统一回 404（与 archived 同口径：403 会把
//     「这一行存在」泄露给本来无权看见它的人；§4.1 没有给 playground 设第三方只读入口）。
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
// 顺序取舍（PR #1382 评审，选「先提交、后删目录」）：**删行 + 审计在同一事务先提交，成功之后才
// rmSync 目录**。审计失败 ⇒ 整体回滚且目录未动 = 完全可重试；rmSync 失败 ⇒ 留下「有目录无行」的
// 孤儿目录——这是 §2.1 明文认可的正常态（不上货架、不可进入），可事后清理，也会被 §12 迁移脚本收编；
// 反过来（先删目录后提交）失败会留下「有行无目录」的必错入口，且不可逆的文件删除发生在可回滚
// 步骤**之前**，与「审计失败即回滚」的叙事对不上（回滚了行却回不回目录）。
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
// BLOCKER-2 同族漏点（PR #1403）：归档/硬删会把绑定会话里的**评审 run** 一起终态化
// （`APP_SESSION_MATCH_SQL` 含 `subject_type='application'` ⇒ 评审会话命中），不回写 release
// 就把 release 永久留在 `pending_precheck`（队列行已 cancelled/done ⇒ reaper 扫不到）。
import { settlePrecheckRunOutcome } from './application-releases.js';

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

/** 注册行 → DTO（响应契约：货架卡片 + 详情共用的最小键集 + repo 四键 + 派生 cwd + 属主名两键）。 */
function applicationDto(row) {
  return {
    id: row.id,
    display_name: row.display_name,
    icon: row.icon ?? null,
    kind: row.kind,
    status: row.status,
    summary: row.summary ?? null,
    owner_user_id: row.owner_user_id,
    // 属主名两键（PR #1391 评审 S1：审批队列「属主」列与详情面板都读 `owner_display_name ?? owner_login`，
    // 而 GET /api/applications 此前从不下发 ⇒ 恒 `—`。口径逐字照 `dashboard.js` 的 cardDto/CARD_COLUMNS：
    // join 不到用户行 ⇒ null，不编值）。
    owner_login: row.owner_login ?? null,
    owner_display_name: row.owner_display_name ?? null,
    // 属主的直属主管 user id（PR #1407 评审 B1：书架主管页签的成员判据由服务端直接下发，不再由「非本人
    // playground」反推——`playground_to_idea` 批准时原地翻 kind，反推判据会被正常晋升流程摧毁。
    // 列名取法与 `fetchApplicationRow` 既有列一致；join 不到用户 ⇒ null，不编值）。
    owner_supervisor_id: row.owner_supervisor_id ?? null,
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
       owner.login AS owner_login, owner.display_name AS owner_display_name,
       owner.supervisor_id AS owner_supervisor_id,
       a.repo_host, a.repo_org, a.repo_name, a.repo_branch, a.repo_verified_at,
       a.created_at, a.updated_at, a.archived_at, a.archived_by`;

// ⚠ APP_COLUMNS 引用了 `owner.*` 别名 ⇒ 用到它的每条查询都必须带 `LEFT JOIN users owner ON owner.id =
// a.owner_user_id`（list 两条 + fetchApplicationRow 一条，PR #1391 评审 S1 时逐条对过）。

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
       LEFT JOIN users owner ON owner.id = a.owner_user_id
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
            owner.fde_name AS owner_fde_name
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
 * 三档之外一律按「不存在」处理（含他人的 playground 与任何人的 archived）：不给存在性留探测面。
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
  if (row.status === 'archived') throw appNotFound(); // archived 从入口消失：按不存在处理，不留探测面
  // 公开只读：idea|project（playground 永不公开）。
  if (row.kind === 'idea' || row.kind === 'project') return;
  // 直属主管：只认 owner 这一行的 supervisor_id 字段（一次等值比较，不递归）。
  if (row.owner_supervisor_id != null && row.owner_supervisor_id === actorId) return;
  // 他人的 playground（PR #1382 评审：原 403 与 archived 分支的 404 口径不一致且泄露存在性）：
  // 与 archived 同口径回 404——§4.1 没给 playground 设第三方只读入口，这一行对他就该是「查无此行」。
  throw appNotFound();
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
 *   · 目录建了、行没落 ⇒「有目录无行」（§2.1 的正常态）；但**重试会 `newId('app')` 换新 ID，旧目录不会被复用**，
 *     留着只会被 §12 迁移脚本当成遗留目录收编——所以落行/审计失败时在 catch 里顺手 `rmSync` 刚建的目录
 *     （rm 失败只告警不掩盖原错：那才真正残留「有目录无行」，属 §2.1 正常态，可事后清理）；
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
  try {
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
  } catch (err) {
    // 落行/审计失败：本次新建的目录不会被重试复用（重试换新 ID），就地清掉，免得给 §12 迁移留遗留目录。
    // rm 失败只告警：不掩盖原错（那笔账必须原样上抛），残留即「有目录无行」的正常态，可事后清理。
    try { fsImpl.rmSync(dir, { recursive: true, force: true }); } catch (rmErr) {
      log.warn?.(`[applications] 创建失败后清理目录失败（留「有目录无行」残留，可事后清理） ${dir}: ${String(rmErr?.message ?? rmErr)}`);
    }
    throw err;
  }
  return {
    id, display_name: fields.display_name, icon: fields.icon, kind: 'playground', status: 'initializing',
    summary: fields.summary, owner_user_id: actorId,
    repo_host: null, repo_org: null, repo_name: null, repo_branch: null, repo_verified_at: null,
    created_at: ts, updated_at: ts, archived_at: null, archived_by: null,
    cwd: applicationCwd(id),
  };
}

// ── 扫描建书架（§8.5 一次性切换：书架空了 ⇒ 「扫描磁盘并创建书架」，#270102-29）─────

/** git-light facts 里「这条目录有远端 git 仓库」的证据形状（判据定准见 `kindFromSnapshotFacts`）。 */
const SNAPSHOT_REMOTE_PUSH_STATES = new Set(['synced', 'unpushed_or_diverged']);

/**
 * kind 判据（§2.1/§8.5/§12：仓库声明了远端 ⇒ project，没有 ⇒ playground，无快照 ⇒ 保守 playground）。
 * 主判据（fix-270102-32 B3，用户裁决「有远端 git ⇒ project」）：某个仓库 `has_remote === true` ⇒
 * `project`——这是 git-light 新补的独立事实（`runner/lib/git-light.js`：`.git/config` 声明了 `[remote]`
 * 段即真，**不受脏工作区 / 未 fetch 影响**），所以上一轮评审里「含未提交 / 未跟踪改动的真项目被建成
 * playground」的误判就此根治（旧版 git-light 把脏树的 `push_state` 折叠成 `unknown`，拿不出远端证据）。
 * 退回判据（`has_remote` 缺键 ⇒ null，旧快照/旧采集端没报这一格）：沿用原保守判据——某仓库 `branch`
 * 非空且 `push_state ∈ {synced, unpushed_or_diverged}`（这两个值只在读到上游 ref、比过 SHA 后出现，
 * 必然以配置了 remote 为前提）⇒ project；否则 playground（保守：绿是承诺，没证据就不能承诺；误判
 * 可由 §8.1 kind 跃迁纠正）。`has_remote === false` 是「报了没远端」的事实 ⇒ 不再进保守判据的
 * “没证据”档（它有了否定的证据）：playground。`display_name` = 旧目录名。
 */
function kindFromSnapshotRow(row) {
  if (!row) return { kind: 'playground', kind_reason: 'no_snapshot' };
  let facts = row.facts;
  if (typeof facts === 'string') {
    try { facts = JSON.parse(facts); } catch { facts = null; }
  }
  const repos = Array.isArray(facts?.repos) ? facts.repos : [];
  // B3 主判据：声明了远端即 project（脏工作区不再降级）。
  if (repos.some((r) => r && r.has_remote === true)) {
    return { kind: 'project', kind_reason: 'snapshot_remote_git' };
  }
  // 退回判据：仅当 `has_remote` 缺键（undefined/null，旧快照）时才走；false = 「报了没远端」的事实，
  // 不再回退（即便 push_state 落在远端集也不可能是旧保守判据的漏网：新版报 has_remote=false 的仓库
  // 不可能同时有 synced/unpushed 上游，但保守起见只把「缺键」当旧快照）。
  const legacyEvidence = repos.some((r) => r && r.has_remote !== false
    && typeof r.branch === 'string' && r.branch !== ''
    && SNAPSHOT_REMOTE_PUSH_STATES.has(r.push_state));
  return legacyEvidence
    ? { kind: 'project', kind_reason: 'snapshot_remote_git' }
    : { kind: 'playground', kind_reason: 'snapshot_no_remote' };
}

/**
 * `POST /api/applications/scan`（§8.5：一次性切换后书架为空，给用户一个「扫描磁盘并创建书架」的动作）。
 *
 * 扫 `<userSpaceRoot>/<fde>/projects/` **一级目录**，把每个未注册目录登记成应用并改成短 ID 目录名：
 *   · 跳过：symlink / 非目录（不跟随，口径同 `assertDirectoryPresent` 的 lstat 判据）、隐藏 `.xxx`、
 *     已注册行对应的目录（`name ∈ 本人注册 id 集`——§12 改名后「目录名 = 注册 id」恒成立，这一条同时
 *     覆盖「合法 app_… 且已注册」；合法形态但无行的孤儿目录不跳，正是 §12 说的「可被收编」）；
 *   · kind：读 `git_light_snapshots` 的 facts（见 {@link kindFromSnapshotRow}）；
 *   · 目录改名 `<D>` → `<appId>`（同父目录 `renameSync`），并**重指存量 cwd 引用**（§12 清单四张表；
 *     各表 cwd 值形状已逐张核实：`chat_sessions.cwd`/`git_light_snapshots.cwd` 是 `validateSessionCwd`
 *     尺下的 `~/projects/<name>`（0071 注②），`macro_assignments.cwd` 由 `GET /api/dirs` 族与订阅写入
 *     前过 `validateSessionCwd`（http.js 目录树/订阅腿），`port_observations.cwd` 由 agentd `normalizeCwd`
 *     把家目录绝对路径归一成 `~/projects/<name>`（容器外进程保留的原绝对路径不指向 projects 一级，
 *     天然不命中等值 UPDATE）⇒ 四张表统一按 `~/projects/<D>` → `~/projects/<appId>` 等值重指）；
 *     `git_light_snapshots` 的 PK 是 `(fde_id, cwd)` ⇒ 先删新 cwd 位的陈行再 UPDATE（防 PK 冲突）。
 *   · **status 直接写 `active`**（与 create 的 `initializing` 不同，理由按任务书要求写在这里）：
 *     create 的 `initializing` 语义是「空目录刚建、等属主初始化 run 去 git init + 首次 commit，
 *     runner 确认本地仓库后幂等翻 active」（application-shelf.md §3.1）。扫描目录没有「等初始化」可言：
 *     ① 内容本就在盘上；② kind=project 的证据本身就来自 runner 容器侧 git 扫描上报的快照——
 *     「runner 确认本地 git 仓库」这一确认条件对 project 已经是既成事实；③ 全仓 grep 现无
 *     `UPDATE applications SET status = 'active'` 的任何写点（确认翻转路径尚未落码，见
 *     `restoreApplication` 注记里「确认路径幂等写 active」的悬空指涉），写 `initializing` 会把这批应用
 *     永久悬在「初始化中」徽标下进不去。失败面反过来也不更糟：误 active 只多开入口，误 initializing
 *     是锁死入口。
 *   · 每目录一个事务：INSERT 注册行 + 四表 cwd 重指 + 审计（`user.application_created`，registry 已有
 *     且 `fields` 恰为 {kind, display_name, status}，不新造动作）同生共死；审计失败即回滚。
 *     顺序先改名后落行：改名失败 ⇒ 不落行（本函数在事务前抛）；落行失败 ⇒ 回滚行，留下「有目录无行」
 *     （§2.1 明文认可的正常态，再扫一次会重新收编），绝不留下「行在目录不在」——
 *     这一句无条件的部分靠 S1 的入口串行化（{@link withSeatScanLock}，键 = 座位）：它成立在**单个 portal 进程**内；
 *     多副本部署下跨进程的窗口仍在（每个进程各一条链），那时这句要降级成「单进程内不会」。
 *   · 失败隔离：单目录的任何异常记进 `errors`，不中断其余目录。
 *   · 鉴权：登录即可（http.js），只扫**自己**工位目录（`fdeName` 取 session.user.fde_name，
 *     路径由 `userSpaceDir` 单一真值派生，够不到别人的 jail）。
 *   · 幂等：再点一次全部落 `already_registered` ⇒ `created` 为空。
 */
export async function scanApplicationsFromDisk(args = {}) {
  // S1（PR #1416 评审）：入口串行化——临界区是「读注册集 → 改名 → 落行」，
  // 无锁时同座位并发两次扫描会让 B 把 A 刚改名、还没落行的目录当孤儿收编 ⇒ A 留下「有行无目录」。
  // 复审 S1：互斥键从 actorId 换成**争用资源本身**（文件系统座位 `userSpaceRoot`\0`fdeName`）：
  // 临界区争的是同一个 jail 的 projects 目录；「两个 actor 扫同一座位」（如代扫/脚本带错 actorId）
  // 用 actorId 作键会各排一条链、互不串行，用座位作键才与争用面对齐。
  return withSeatScanLock(seatScanKey(args), () => scanApplicationsFromDiskOnce(args));
}

/** 互斥键 = 被争用的文件系统座位（`userSpaceRoot` + NUL + `fdeName`；NUL 不会出现在两段里，拼接无歧义）。 */
function seatScanKey({ userSpaceRoot, fdeName } = {}) {
  return `${userSpaceRoot ?? ''}\u0000${fdeName ?? ''}`;
}

/** 进程内 per-座位互斥链（同座位排成一条 FIFO，不同座位互不阻塞；同座位不同 actor 也串行——复审 S1）。 */
const seatScanChains = new Map();

/**
 * S1 的修法（PR #1416 评审二选一，选「进程内互斥」；复审 S1 把键从 actorId 换成座位）：
 *   · 为什么不用 `pg_advisory_xact_lock`：本函数的临界区**跨**事务（改名在事务之前），事务级 advisory
 *     锁在每次 COMMIT 就放手，恰好覆盖不到「A 已改名、B 已读注册集」这个窗口；要覆盖就得用会话级
 *     `pg_advisory_lock` + 显式释放（连接归还前不 release），比现在这条链更重、更容易漏放。
 *   · 边界（诚实写明）：这条链只在**单个 portal 进程**内成立。多副本部署下每个进程各有一条链，
 *     跨进程的并发扫描窗口仍在（那时「绝不留下『行在目录不在』」要降级为「单进程内不会」）。
 *   · 无超时（复审 nit）：链不掐表——某次扫描的 DB 挂死时，同座位的后续扫描会无限排队；
 *     这与**无锁时等价**（没锁它们同样卡在同一个挂死的 DB 上，只是卡的层次不同），而且比
 *     「超时后放两个扫描同时进改名窗口」更安全：扫描是低频人工动作，挂死的代价是晚点扫，
 *     而丢互斥的代价是「有行无目录」的脏盘。真挂死由连接池自身超时兜底，不在这里叠第二层定时器。
 */
function withSeatScanLock(seatKey, run) {
  const prev = seatScanChains.get(seatKey) ?? Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const chain = prev.then(() => gate); // 恒不 reject：链上的等待者不会因上一次扫描的失败而连带断链
  seatScanChains.set(seatKey, chain);
  return prev.then(async () => {
    try {
      return await run();
    } finally {
      release();
      // 只有仍指向自己这条链时才摘（后来者已换尾就留着它，各自负责摘自己）。
      if (seatScanChains.get(seatKey) === chain) seatScanChains.delete(seatKey);
    }
  });
}

async function scanApplicationsFromDiskOnce({
  pool, fsImpl = fs, userSpaceRoot, actorId, fdeName, now = () => new Date(), log = console,
} = {}) {
  if (typeof actorId !== 'string' || actorId === '') throw appActorRequired();
  if (!fdeName) {
    throw new ApplicationError('fde_name_required', '当前用户未分配工位，无处安放应用', {
      httpStatus: 400, details: { field: 'fde_name' }, en: 'the current user has no seat assigned, so there is nowhere to place an application',
    });
  }
  // 复用 applicationDir 的根校验/拼接真值：占位 id 只为拿到 `<userSpaceRoot>/<fde>/projects` 父段。
  const projectsRoot = path.dirname(applicationDir({ userSpaceRoot, fdeName, applicationId: 'app_placeholder000' }));
  const created = [];
  const skipped = [];
  const errors = [];

  let entries;
  try {
    entries = fsImpl.readdirSync(projectsRoot, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return { created, skipped, errors }; // 还没有 projects 目录 ⇒ 无物可扫
    throw err;
  }
  const regRes = await pool.query(
    `SELECT id FROM applications WHERE owner_user_id = $1`, [actorId],
  );
  const registered = new Set((regRes.rows ?? []).map((r) => r.id));

  // N3（PR #1416 评审）：名字→条目建索引，别在循环里对 entries 做线性 `find`。
  const byName = new Map(entries.map((e) => [e.name, e]));
  for (const name of [...byName.keys()].sort()) {
    const entry = byName.get(name);
    try {
      if (entry.isSymbolicLink()) { skipped.push({ dir: name, reason: 'symlink' }); continue; }
      if (!entry.isDirectory()) { skipped.push({ dir: name, reason: 'not_a_directory' }); continue; }
      if (name.startsWith('.')) { skipped.push({ dir: name, reason: 'hidden' }); continue; }
      if (registered.has(name)) { skipped.push({ dir: name, reason: 'already_registered' }); continue; }

      const oldCwd = applicationCwd(name); // 存量引用里的旧值形状（~/projects/<D>）
      const snap = await pool.query(
        `SELECT facts FROM git_light_snapshots WHERE fde_id = $1 AND cwd = $2`,
        [actorId, oldCwd],
      );
      const { kind, kind_reason: kindReason } = kindFromSnapshotRow(snap.rows?.[0]);

      const id = newId('app');
      if (!APPLICATION_ID_RE.test(id)) {
        // 生成器形态漂移（id.js 改动）必须当场炸（口径同 createApplication）——在 errors 里点名，不炸整场扫描。
        throw new ApplicationError('internal', '生成的应用 ID 形态非法', { httpStatus: 500, en: 'the generated application id is malformed' });
      }
      const oldDir = path.join(projectsRoot, name);
      const newDir = applicationDir({ userSpaceRoot, fdeName, applicationId: id });
      try {
        fsImpl.lstatSync(newDir);
        // 新 ID 目录位已被占（撞名 / 上次半途中断的孤儿）：不覆盖、不落行，留给下一轮人工处置。
        throw new ApplicationError('target_exists', `目标目录已存在，未改名未落行：${id}`, {
          httpStatus: 409, details: { dir: name }, en: `the target directory already exists; directory not renamed and no row written: ${id}`,
        });
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err; // 含上面的 target_exists（ApplicationError 无 ENOENT code，直接透传）
      }
      // 先改名后落行：改名失败在事务之前抛 ⇒ 什么都没发生；改名成功、事务失败 ⇒ 回滚行留「有目录无行」。
      fsImpl.renameSync(oldDir, newDir);
      const ts = now();
      const newCwd = applicationCwd(id);
      await withTx(pool, async (client) => {
        await client.query(
          `INSERT INTO applications (id, display_name, icon, owner_user_id, kind, status, summary, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [id, name, null, actorId, kind, 'active', null, ts, ts],
        );
        // §12 清单的 cwd 重指（等值命中，形状见函数头「值形状已逐张核实」）。
        await client.query(
          `UPDATE chat_sessions SET cwd = $2 WHERE user_id = $1 AND cwd = $3`,
          [actorId, newCwd, oldCwd],
        );
        // PR #1420 评审 B2：`macro_assignments` 的重指必须在下面 macro 回填**之前**——回填 join 的
        // 用户级订阅支是 `a.session_id IS NULL AND a.cwd = s2.cwd`，而 `s2.cwd` 在上一步已重指成 `newCwd`；
        // 若重指晚于回填，join 时两值永不相等 ⇒ 用户级订阅的旧宏会话命中不了 (1)，掉进 (3) 兜底
        // 拿 `application`+`writable`，与 §12「macro/review → macro」矛盾。
        await client.query(
          `UPDATE macro_assignments SET cwd = $2 WHERE user_id = $1 AND cwd = $3`,
          [actorId, newCwd, oldCwd],
        );
        // §12 优先级回填主体（fix-270102-32 B1）：扫描前建的 `subject_type IS NULL` 旧会话若不回填，
        // 归档对应应用后仍能继续入队新 run（postMessage 过去只查会话状态/cwd 形状，不复验应用主体）。
        // 优先级（§12，合法值域照 `subject-resolver.js#SUBJECT_TYPES`/`SUBJECT_MODES`，不自造）：
        //  (1) macro：origin 前缀 `macro:%`（0037 写入侧口径）**或 `review:%`**（审查会话 origin=
        //      `review:<macroRunId>`，`macro-dispatcher.js#createReviewSession`；§12/§5「macro/review → macro」
        //      的字面覆盖，PR #1420 评审 S1），且能经订阅账关联到 macro_run（订阅的 session_id 或 user-scope
        //      的 cwd 同值——`macro_assignments.cwd` 已在上一步重指完 ⇒ join 谓词在其成立时点用新值，评审 B2）；
        //      subject_id = 最近一次**带子会话**的 run 的 id（resolver 的 macro 主体 = macroRunId，取最新一条是
        //      承诺「复用现有 workspace」而非历史流水；`r.child_session_id IS NOT NULL` 是评审 B2 的硬守卫：
        //      macro resolver 经 `LEFT JOIN chat_sessions ON id = child_session_id` 取 cwd，无子会话的 run ⇒
        //      s.cwd 空 ⇒ `subject_source_invalid` 500）。宏会话 mode='writable'（macro 只开放 writable）。
        //  (2) evaluation / review：其 cwd 落在 `~/review/…`，不是本目录的 `~/projects/<D>`，等值 UPDATE
        //      命不中 ⇒ 本事务天然无此类行可回填（读侧 §12 全量扫描归迁移脚本）。
        //  (3) 其余落在本目录的 ⇒ application + 本次新建的 appId + mode='writable'。
        //      subagent 子会话先于 (3) 继承父主体（§12：同主体同 mode；父没映射上时子会话由 (3) 接住，
        //      父若是 application 结果一致；父若是 macro 则上面已先把子接走）。
        //  (4) legacy：本目录内不存在「映射不上」的行（cwd 就是正在注册的应用 ⇒ 必映射得上 application）；
        //      隐藏/工具目录的会话本扫描不碰（目录被 skip，不重指也不回填，留在迁移脚本的 §12 全量清理）。
        await client.query(
          `UPDATE chat_sessions s
              SET subject_type = 'macro', subject_id = m.run_id, mode = 'writable'
           FROM (SELECT DISTINCT ON (s2.id) r.id AS run_id, s2.id AS sid
                   FROM chat_sessions s2
                   JOIN macro_assignments a ON a.user_id = s2.user_id
                     AND (a.session_id = s2.id OR (a.session_id IS NULL AND a.cwd = s2.cwd))
                   JOIN macro_runs r ON r.assignment_id = a.id
                  WHERE s2.user_id = $1 AND s2.cwd = $2 AND s2.subject_type IS NULL
                    AND (s2.origin LIKE 'macro:%' OR s2.origin LIKE 'review:%')
                    AND r.child_session_id IS NOT NULL
                  ORDER BY s2.id, r.started_at DESC) m
            WHERE s.id = m.sid AND s.subject_type IS NULL`,
          [actorId, newCwd],
        );
        await client.query(
          `UPDATE chat_sessions c
              SET subject_type = p.subject_type, subject_id = p.subject_id, mode = p.mode
             FROM chat_sessions p
            WHERE c.parent_session_id = p.id AND c.user_id = $1 AND c.cwd = $2
              AND c.subject_type IS NULL AND c.kind = 'subagent' AND p.subject_type IS NOT NULL`,
          [actorId, newCwd],
        );
        await client.query(
          `UPDATE chat_sessions
              SET subject_type = 'application', subject_id = $2, mode = 'writable'
            WHERE user_id = $1 AND cwd = $2 AND subject_type IS NULL`,
          [actorId, newCwd],
        );
        await client.query(
          `UPDATE port_observations SET cwd = $2 WHERE fde_id = $1 AND cwd = $3`,
          [actorId, newCwd, oldCwd],
        );
        // PK 是 (fde_id, cwd)：先删「新 cwd 位上的陈快照」（历史冲突位），再 UPDATE，避免 23505。
        await client.query(
          `DELETE FROM git_light_snapshots WHERE fde_id = $1 AND cwd = $2`,
          [actorId, newCwd],
        );
        await client.query(
          `UPDATE git_light_snapshots SET cwd = $2 WHERE fde_id = $1 AND cwd = $3`,
          [actorId, newCwd, oldCwd],
        );
        await auditOrThrow(client, actorId, {
          action: ACTIONS.USER_APPLICATION_CREATED,
          target: id,
          details: { kind, display_name: name, status: 'active' },
        });
      });
      registered.add(id);
      created.push({ id, display_name: name, kind, renamed_from: name, kind_reason: kindReason });
    } catch (err) {
      // 失败隔离：记进 errors 继续下一个目录（改名已成功而事务失败的残留是 §2.1 的「有目录无行」，可再扫收编）。
      // S1（fix-270102-32 验收）：底层异常原文可能含宿主绝对路径（fs 系统调用错：`EACCES: permission
      // denied, rename '<userSpaceRoot>/<fde>/projects/…'`），而前端 ShelfView 把 `errors[].message` 原样显示 ⇒ 响应里
      // 只给不含路径的安全文案（errno 码或通用句），细节进服务端日志（下面 log.warn）。
      const detail = String(err?.message ?? err);
      errors.push({ dir: name, code: err?.code ?? 'scan_failed', message: safeScanErrorMessage(err) });
      log.warn?.(`[applications] 扫描目录 ${name} 失败已隔离: ${detail}`);
    }
  }
  return { created, skipped, errors };
}

/**
 * S1（fix-270102-32 验收）：扫描失败条目的**响应安全文案**——只含短 ID/errno 码，不含宿主绝对路径。
 * 自造的 `ApplicationError` 文案本就不含路径（只含应用短 ID/目录名），逐字保留；其余（fs 系统调用、
 * pg 驱动异常）只留短机器码或通用句，原文另走日志。不抹 `code` 字段（机器码照旧下发）。
 * PR #1420 评审 N2：放行两类短码——errno 大写串（EXDEV/EACCES…）与 pg 的 5 位 SQLSTATE（`23505`
 * unique violation、`42501` 权限不足——事务腿最常见的两类）；都是定长短码，不含路径。
 */
function safeScanErrorMessage(err) {
  if (err instanceof ApplicationError) return String(err?.message ?? err);
  const code = typeof err?.code === 'string' && (/^[A-Z][A-Z0-9_]*$/.test(err.code) || /^[0-9A-Z]{5}$/.test(err.code)) ? err.code : null;
  return code ? `扫描目录失败（${code}）` : '扫描目录失败';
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
    // BLOCKER-2 同族漏点：被本次终态化的 run 如果是评审作业（`precheck_run_id` 命中）⇒ fail-closed
    // 回写 `precheck_failed`（自守卫 SQL ⇒ 非评审 run 恒 0 行空操作）。**不包 try/catch**：它在归档
    // 事务内，吞下异常只会让 PG aborted 后的 `COMMIT` 静默变 ROLLBACK（PR #1403 建议 3 同口径）。
    await settlePrecheckRunOutcome(client, {
      runId: run.id, passed: false,
      note: '评审 run 已随应用归档/硬删被终止（未给出通过结论）：重新上架后重跑预检可重新入队',
    });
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
    // 同上：portal 执行体的评审 run（若有）也要 fail-closed 回写 release。
    await settlePrecheckRunOutcome(client, {
      runId: run.id, passed: false,
      note: '评审 run 已随应用归档/硬删被终止（未给出通过结论）：重新上架后重跑预检可重新入队',
    });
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
 * POST /api/applications/:id/restore：archived → `initializing`（PR #1382 评审改口径，§3.1）。
 * 裁决注记：§3.1 的 `active` **只在 runner 确认本地 git 仓库后成立**；DDL 没有「归档前状态」列，
 * 恢复能保守回到的唯一目标是 `initializing`：确认路径是幂等写 `active`（与首次确认同一条路，
 * 已确认件会被立刻推回 active，不倒退）。若直接回 `active`，从未被确认过 git 的初始化件会绕过
 * 确认假装可用。前端对 `initializing` 已有「初始化中」徽标并挡住进入（ShelfDetailPanel）。
 * 审计记 `to_status`（恒 initializing）；恢复前恒 archived，无需另记 from_status。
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
      `UPDATE applications SET status = 'initializing', archived_at = NULL, archived_by = NULL, updated_at = $2
        WHERE id = $1 AND status = 'archived'`,
      [row.id, ts],
    );
    await auditOrThrow(client, actorId, {
      action: ACTIONS.USER_APPLICATION_RESTORED, target: row.id, details: { to_status: 'initializing' },
    });
  });
  return { ...applicationDto(row), status: 'initializing', archived_at: null, archived_by: null, updated_at: ts };
}

/**
 * DELETE /api/applications/:id（§3.1 硬删，仅 admin；`roles.is_admin` 判定在 http.js 的 requireAdmin，
 * 本函数再守一道——模块可被非 HTTP 调用方复用，权限不许只长在外层）：
 *   ① 先提交删行再删目录（PR #1382 评审改顺序，取舍见模块头「硬删」长注）：删行 + 依赖处置 + 审计
 *      同一事务先提交；审计失败整体回滚且目录未动 = 完全可重试。提交后才 rmSync：rm 失败只告警，
 *      留下「有目录无行」的孤儿目录 = §2.1 明文认可的正常态（不上货架、可事后清理）；
 *      反序则是不可逆文件删除先于可回滚步骤，失败后留「有行无目录」的必错入口。
 *   ② 依赖记录的显式处置（同事务）：注册表族六张子表按 FK 反向删除（不删即 23503）；
 *      绑定会话保留（历史账），悬空主体由 resolver 的 fail-closed 兜住；计数入审计。
 *   ③ 目录处置的记法：审计 `directory` 记**提交时点**的事实 `present|absent|no_seat`（rm 发生在提交后，
 *      事务内无法预知结果）；响应 `directory` 记最终处置 `removed|orphaned|absent|no_seat`
 *      （orphaned = rm 失败留孤儿目录，已告警，不算删除失败）；属主无工位记 `no_seat` 且不碰 fs。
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

  // ① 目录判在（lstat 在事务外——fs 不可回滚，它只决定审计记的「提交时点目录事实」；rm 推到提交之后）。
  let directory = 'no_seat';
  let dir = null;
  if (row.owner_fde_name) {
    dir = applicationDir({ userSpaceRoot, fdeName: row.owner_fde_name, applicationId: row.id });
    let present = false;
    try { fsImpl.lstatSync(dir); present = true; } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    directory = present ? 'present' : 'absent';
  }

  // ② 行与依赖（同事务 + 同事务审计；审计失败整体回滚且目录未动 = 完全可重试，这是新顺序的立足点）。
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

  // ③ 提交成功后才清目录：失败只告警——残留是「有目录无行」（§2.1 正常态，不上货架、可事后清理），
  //    比反序的「有行无目录」必错入口便宜；行已删，本次请求仍算成功（孤儿目录不阻断事后清理）。
  if (directory === 'present') {
    try {
      fsImpl.rmSync(dir, { recursive: true, force: true });
      directory = 'removed';
    } catch (err) {
      directory = 'orphaned';
      log.warn?.(`[applications] 硬删已提交但目录清理失败（留「有目录无行」孤儿，可事后清理） ${dir}: ${String(err?.message ?? err)}`);
    }
  }

  log.info?.(`[applications] 硬删应用 ${row.id}（目录处置=${directory}，保留绑定会话=${sessions}）`);
  return { id: row.id, deleted: true, directory, sessions_retained: sessions, purged };
}
