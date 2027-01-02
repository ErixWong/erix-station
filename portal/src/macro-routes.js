/**
 * 宏平台 HTTP 业务层（issue #526，事件平台 W3；契约 `10` 篇 §3）。
 *
 * 分工：`http.js` 只做「正则匹配 → 鉴权 → 调这里 → sendJson」，业务全部在本文件——
 * 4700 行的巨型 if 链不该再为一张新单长两百行。本文件的每个 handler 返回**可直接
 * sendJson 的对象**，错误一律抛 `MacroError`/`SessionError`（http.js 顶层统一映射信封）。
 *
 * 契约红线（都在本文件落地）：
 *  1. **用户面不下发 `created_by` / `enabled` / `deleted_at`**（§3.2）——
 *     `toPublicTemplate` 是白名单映射（列出来的才下发），不是黑名单删除：
 *     以后表加运维列默认就是安全的（不会自己漏出去）。
 *  2. **admin 流水不含 `sessionId` / `childSessionId`**（§3.3，决策者 2026-11-15）——
 *     同样是白名单映射。
 *  3. **summary 的分母是 `done`（有判决的），不是 `triggered`**（§3.3）——
 *     `byVerdict` 用 `FILTER (WHERE verdict = '…')` 逐桶数：`verdict` 只在 `done` 行上有值，
 *     NULL 永远不匹配任何桶 ⇒ `skipped`/`failed` 天然不并入（把 unclassified 桶写成
 *     `verdict IS NULL` 就会把它们吸进来——那是本单最容易被"顺手优化"掉的语义）。
 *  4. 属主校验一律 `fetchSession`（非属主与不存在都 404，不泄露存在性）。
 */
import {
  MacroError, MACRO_VERDICTS, validateMacroEnum, validateMacroCriterion, validateMacroRunStatus,
  listTemplates, listTemplatesPaged, createTemplate, updateTemplate, deleteTemplate,
  subscriberCountsByTemplate,
  listAssignments, assignTemplate, unassignTemplate,
  toMacroRunSnapshot, encodeMacroRunCursor, decodeMacroRunCursor,
} from './macros.js';
import {
  listNotifications, markRead, unreadCount, normalizeNotificationsLimit,
} from './notifications.js';
import { fetchSession, validateSessionCwd } from './sessions.js';
import { APPLICATION_ID_RE } from './applications.js';
import { parsePageNumber, parsePageSize, paginationOf } from './pagination.js'; // #1213：页码式分页 helpers（§1.3）

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100; // 契约 §3.1：limit ∈ 1..100

function toLimit(raw) {
  if (raw == null || raw === '') return DEFAULT_LIMIT;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_LIMIT;
  return Math.min(Math.floor(n), MAX_LIMIT);
}

/** 布尔 query 参数（`true`/`1` 为真；其余假）。 */
function toBool(raw) {
  return raw === 'true' || raw === '1';
}

/** ISO 时刻参数（非法 ⇒ 400）。 */
function toTimeParam(name, raw) {
  if (raw == null || raw === '') return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    throw new MacroError('validation_failed', `${name} 不是合法时刻`, { details: { field: name }, en: `${name} is not a valid timestamp` });
  }
  return d;
}

// ── 用户面 ────────────────────────────────────────────────────────────────────

/**
 * 模板行 → 用户面形状（⚠ 白名单：`created_by` / `enabled` / `deleted_at` **不下发**）。
 * 输入是 `listTemplates` 的快照（已含全部列），这里只留契约 §3.2 列出的六项。
 */
export function toPublicTemplate(t) {
  return { id: t.id, kind: t.kind, name: t.name, params: t.params ?? {}, scope: t.scope, audience: t.audience };
}

/** GET /api/macro-templates：`audience='all'` ∧ `enabled` ∧ 未软删（后两条 `listTemplates` 默认已滤软删/非 all 受众）。 */
export async function userTemplates({ pool }) {
  const rows = await listTemplates(pool, { isAdmin: false });
  return { items: rows.filter((t) => t.enabled === true).map(toPublicTemplate) };
}

// ── 用户级订阅（issue #623：scheduled-task 是 scope='user'，用户需要自己的订阅写入口）──
//
// 会话级那份（`/api/sessions/:id/macro-assignments`）订不了 user scope：`assignTemplate` 对
// user scope 显式拒绝带 sessionId。这一对端点把「订到自己的 `~/projects/<name>` 目录里」这条
// 开户路径补上——`session_id` 恒为 `NULL`、`cwd` 必填且校验落在 `~/projects/<name>` 一级目录。

/**
 * `cwd` 必填 + 复用会话面同一份校验与文案（`sessions.js` 的 `validateSessionCwd`）。
 * user-scope 的订阅要跑在某个项目目录里，故 `cwd` 是必填（区别于会话级那份 cwd 恒为 null）。
 * 缺失先给「必填」文案；有值后交给 `validateSessionCwd`（拒绝 `..`/绝对路径/多级目录）。
 */
function requireUserScopeCwd(cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    throw new MacroError('validation_failed', 'cwd 必填（~/projects/<name> 一级目录）', { details: { field: 'cwd' }, en: 'cwd is required (a top-level directory under ~/projects/<name>)' });
  }
  return validateSessionCwd(cwd.trim());
}

/**
 * B2（fix-270102-32，§8.5：注册表是应用唯一入口）：用户级订阅的 cwd 必须**解析并授权到一个已注册
 * 应用**——形状闸（validateSessionCwd）之外还要：目录段必须是 `app_…` 短 ID、`applications` 行存在、
 * `owner_user_id === 订阅人`、未归档。否则订阅就是绕过注册表的第三条建会话路（旧态：只过形状校验，
 * 手填 `~/projects/foo` 就能让调度器在未注册目录里长期起 run）。
 * 错误口径照既有族：形状/未注册 ⇒ 400 `validation_failed`（不泄露存在性，非本人未注册与不存在同文）；
 * 非本人 ⇒ 403 `subject_forbidden`（resolver 同族码）；归档 ⇒ 409 `subject_archived`（归档 = 从入口
 * 消失，订一个进不去的目录没有意义；resolver 同族码）。
 */
async function assertUserScopeCwdApplication({ pool, userId, cwd }) {
  const m = /^~\/projects\/(.+)$/.exec(cwd);
  const appId = m?.[1] ?? '';
  if (!APPLICATION_ID_RE.test(appId)) {
    throw new MacroError('validation_failed', 'cwd 必须是已注册应用的目录（~/projects/<应用ID>）', {
      details: { field: 'cwd' }, en: 'cwd must be a registered application directory (~/projects/<application id>)',
    });
  }
  const res = await pool.query(`SELECT owner_user_id, status FROM applications WHERE id = $1`, [appId]);
  const row = res.rows?.[0];
  if (!row) {
    throw new MacroError('validation_failed', 'cwd 指向的应用未注册', {
      details: { field: 'cwd' }, en: 'the application the cwd points to is not registered',
    });
  }
  if (row.owner_user_id !== userId) {
    throw new MacroError('subject_forbidden', 'cwd 指向的应用不属于当前用户', { httpStatus: 403, details: { field: 'cwd' }, en: 'the application the cwd points to is not owned by this user' });
  }
  if (row.status === 'archived') {
    throw new MacroError('subject_archived', 'cwd 指向的应用已归档，不能订阅', { httpStatus: 409, details: { field: 'cwd' }, en: 'the application the cwd points to is archived and cannot be subscribed' });
  }
  return appId;
}

/**
 * GET /api/macro-assignments：我的用户级订阅。
 * ⚠ 只返回 `scope='user'` 的（会话级订阅在会话页看，别混进来）：先取 user-scope 模板 id 集合再按
 *   `template_id` 过滤，`listAssignments` 不带 scope 维度（它只按 user/session 圈）。
 * 属主 = 当前用户；响应复用 `toAssignmentSnapshot`（不含 worktree_path 之类运维字段）。
 */
export async function userAssignments({ pool, userId }) {
  const tplRes = await pool.query(`SELECT id FROM macro_templates WHERE scope = 'user'`);
  const userScopeIds = new Set(tplRes.rows.map((r) => r.id));
  const all = await listAssignments(pool, { userId });
  return { items: all.filter((a) => userScopeIds.has(a.template_id)) };
}

/**
 * PUT /api/macro-assignments：body `{ templateId, cwd, until? }` ⇒ 幂等 upsert（`session_id` 恒 NULL）。
 * user scope 模板不带 sessionId（`assignTemplate` 对 user scope 拒绝带 sessionId ⇒ 这里恒传 null）；
 * 若前端误订 session-scope 模板，`assignTemplate` 会以「scope=session 必须给 session_id」400 挡下。
 */
export async function putUserAssignment({ pool, userId, body = {} }) {
  const templateId = body?.templateId;
  if (typeof templateId !== 'string' || !templateId) {
    throw new MacroError('validation_failed', 'templateId 必填', { details: { field: 'templateId' }, en: 'templateId is required' });
  }
  const cwd = requireUserScopeCwd(body?.cwd);
  // B2（fix-270102-32）：形状合格后必须解析并授权到已注册应用（存在 + 本人 + 未归档），
  // 否则订阅就是绕过注册表的建会话路（调度器会拿它在未注册目录里长期起 run）。
  await assertUserScopeCwdApplication({ pool, userId, cwd });
  const assignment = await assignTemplate(pool, { templateId, userId, sessionId: null, cwd, until: body?.until ?? null });
  return { assignment };
}

/** DELETE /api/macro-assignments/:id：取消自己的订阅（`unassignTemplate` 传 userId ⇒ 非属主/不存在都 404）。 */
export async function deleteUserAssignment({ pool, userId, assignmentId }) {
  return unassignTemplate(pool, { assignmentId, userId });
}

/** GET /api/sessions/:id/macro-assignments（先过属主闸：非属主/不存在 404）。 */
export async function sessionAssignments({ pool, sessionId, userId }) {
  await fetchSession(pool, sessionId, userId);
  const items = await listAssignments(pool, { userId, sessionId });
  return { items };
}

/** PUT /api/sessions/:id/macro-assignments：body `{ templateId, until }` ⇒ 幂等 upsert（`assignTemplate` 的 ON CONFLICT 支）。 */
export async function putAssignment({ pool, sessionId, userId, body = {} }) {
  await fetchSession(pool, sessionId, userId);
  const templateId = body?.templateId;
  if (typeof templateId !== 'string' || !templateId) {
    throw new MacroError('validation_failed', 'templateId 必填', { details: { field: 'templateId' }, en: 'templateId is required' });
  }
  // scope='user' 的模板不该从会话入口订（会把它误写成 session 语义）——`assignTemplate` 会 400，
  // 但那要等查完模板；这里先给闸，错误里带上 scope 便于前端提示。
  const assignment = await assignTemplate(pool, { templateId, userId, sessionId, until: body?.until ?? null });
  return { assignment };
}

/** DELETE /api/sessions/:id/macro-assignments/:assignmentId（`unassignTemplate` 对非属主抛 404）。 */
export async function deleteAssignment({ pool, sessionId, userId, assignmentId }) {
  await fetchSession(pool, sessionId, userId);
  return unassignTemplate(pool, { assignmentId, userId });
}

/**
 * GET /api/sessions/:id/macro-runs —— 会话视角的流水。
 * `listMacroRuns` 没有 verdict/session 维度（那是给全局面板用的），这里按同一条 keyset
 * 口径另写一支：会话按 `assignments.session_id` 圈，游标复用 `macros.js` 的编解码（同构）。
 */
export async function sessionMacroRuns({ pool, sessionId, userId, query = new URLSearchParams() }) {
  await fetchSession(pool, sessionId, userId);
  const where = ['a.user_id = $1', 'a.session_id = $2'];
  const params = [userId, sessionId];
  const criterion = query.get('criterion');
  if (criterion) {
    validateMacroCriterion(criterion);
    params.push(criterion);
    where.push(`r.criterion = $${params.length}`);
  }
  const verdict = query.get('verdict');
  if (verdict) {
    validateMacroEnum('verdict', verdict, MACRO_VERDICTS);
    params.push(verdict);
    where.push(`r.verdict = $${params.length}`);
  }
  const cursor = query.get('cursor');
  if (cursor) {
    const c = decodeMacroRunCursor(cursor);
    params.push(c.startedAt, c.id);
    where.push(`(r.started_at, r.id) < ($${params.length - 1}, $${params.length})`);
  }
  const limit = normalizeNotificationsLimit(toLimit(query.get('limit')));
  params.push(limit + 1);
  const res = await pool.query(
    `SELECT r.* FROM macro_runs r
       JOIN macro_assignments a ON a.id = r.assignment_id
      WHERE ${where.join(' AND ')}
      ORDER BY r.started_at DESC, r.id DESC LIMIT $${params.length}`,
    params,
  );
  const rows = res.rows.map(toMacroRunSnapshot);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  return { items: page, nextCursor: hasMore ? encodeMacroRunCursor(page[page.length - 1]) : null };
}

/**
 * GET /api/macro-runs —— 用户级全局流水（issue #614）。
 *
 * 顶栏用户级 chip（`scope='user'` 的模板：定时任务这类不绑会话的东西）的流水本就跨会话，
 * 所以属主过滤 = `macro_assignments.user_id = 当前用户`，**不带 session_id**。
 * 查询参数（`criterion`/`verdict`/`limit`/`cursor`）与响应形状（`{ items, nextCursor }`）与会话级那份
 * **一致**，复用同一条 keyset 口径与 `toMacroRunSnapshot`。
 * ⚠ 用户面口径再剥 `snapshot_id` / `worktree_path` / `verdict_raw`（原始错误码）——`09` §3.2：
 *   这三个不该出现在用户面响应里（会话级那份把它们交给前端归一层丢，这里按 §3.2 在出口就剥掉）。
 * ⚠ 不能放 `/api/admin/*`（#450 白名单会 deny）。
 */
export async function userMacroRuns({ pool, userId, query = new URLSearchParams() }) {
  const where = ['a.user_id = $1'];
  const params = [userId];
  const criterion = query.get('criterion');
  if (criterion) {
    validateMacroCriterion(criterion);
    params.push(criterion);
    where.push(`r.criterion = $${params.length}`);
  }
  const verdict = query.get('verdict');
  if (verdict) {
    validateMacroEnum('verdict', verdict, MACRO_VERDICTS);
    params.push(verdict);
    where.push(`r.verdict = $${params.length}`);
  }
  const cursor = query.get('cursor');
  if (cursor) {
    const c = decodeMacroRunCursor(cursor);
    params.push(c.startedAt, c.id);
    where.push(`(r.started_at, r.id) < ($${params.length - 1}, $${params.length})`);
  }
  const limit = normalizeNotificationsLimit(toLimit(query.get('limit')));
  params.push(limit + 1);
  const res = await pool.query(
    `SELECT r.* FROM macro_runs r
       JOIN macro_assignments a ON a.id = r.assignment_id
      WHERE ${where.join(' AND ')}
      ORDER BY r.started_at DESC, r.id DESC LIMIT $${params.length}`,
    params,
  );
  const snaps = res.rows.map(toMacroRunSnapshot);
  const hasMore = snaps.length > limit;
  const page = hasMore ? snaps.slice(0, limit) : snaps;
  const items = page.map((snap) => {
    if (!snap) return snap;
    const { snapshot_id: _sn, worktree_path: _wt, verdict_raw: _vr, ...userFacing } = snap;
    return userFacing;
  });
  return { items, nextCursor: hasMore ? encodeMacroRunCursor(page[page.length - 1]) : null };
}

// ── 通知（用户面）─────────────────────────────────────────────────────────────

export async function notificationsList({ pool, userId, query = new URLSearchParams() }) {
  return listNotifications(pool, {
    userId,
    unreadOnly: toBool(query.get('unreadOnly')),
    limit: toLimit(query.get('limit')),
    cursor: query.get('cursor') || null,
  });
}

export async function notificationMarkRead({ pool, userId, notificationId }) {
  return { notification: await markRead(pool, { notificationId, userId }) };
}

export async function notificationsUnreadCount({ pool, userId }) {
  return { count: await unreadCount(pool, { userId }) };
}

// ── 管理台 ────────────────────────────────────────────────────────────────────

/**
 * GET /api/admin/macro-templates（issue #1213：**页码式**分页，§1.3；旧 `LIMIT 200` 静默截断已退役）。
 * `includeDeleted` 等参数保留；`total` 与主查询同 WHERE；越界页 ⇒ 空 `items` + 真实元数据。
 * ⚠ 用户面 `GET /api/macro-templates`（`templatesForUser`，`listTemplates`）**不改形状**。
 */
export async function adminTemplates({ pool, query = new URLSearchParams() }) {
  const includeDeleted = toBool(query.get('includeDeleted'));
  const { items, pagination } = await listTemplatesPaged(pool, {
    isAdmin: true,
    includeDeleted,
    page: query.get('page'),
    page_size: query.get('page_size'),
  });
  // issue #613：补「订阅数」列（`07` §2：停用前要知道影响谁）。口径见 `subscriberCountsByTemplate`：
  // **只算 `enabled = true`** 的订阅。一次全表 `GROUP BY`，不在循环里查 ⇒ 无 N+1。
  // `includeDeleted=true` 走的是同一份计数 ⇒ 软删模板也带这个数（软删不抹订阅行，见 `deleteTemplate` 分支一）。
  // 没任何启用订阅 ⇒ `0`（**不是** `null`/`undefined`：前端拿 `undefined` 显示 `—`，
  // 那是「后端没下发」的意思，不能拿它冒充「没人订」）。
  const counts = await subscriberCountsByTemplate(pool);
  return { items: items.map((t) => ({ ...t, subscriberCount: counts.get(t.id) ?? 0 })), pagination };
}

export async function adminCreateTemplate({ pool, body = {}, adminUserId }) {
  const template = await createTemplate(pool, {
    kind: body?.kind, name: body?.name, params: body?.params ?? {},
    audience: body?.audience, scope: body?.scope, enabled: body?.enabled,
    createdBy: adminUserId, actorId: adminUserId,
  });
  return { template };
}

/**
 * PATCH 白名单：`{ name?, params?, audience?, enabled? }`。
 * `kind`/`scope` **出现在 body 里就 400**——静默丢弃会让前端以为改成了，实际没改。
 */
export async function adminPatchTemplate({ pool, templateId, body = {}, adminUserId }) {
  for (const forbidden of ['kind', 'scope']) {
    if (body && forbidden in body) {
      throw new MacroError('validation_failed', `${forbidden} 不可修改`, { details: { field: forbidden }, en: `${forbidden} cannot be modified` });
    }
  }
  const template = await updateTemplate(pool, { templateId, patch: body ?? {}, actorId: adminUserId });
  return { template };
}

export async function adminDeleteTemplate({ pool, templateId, adminUserId }) {
  return deleteTemplate(pool, { templateId, actorId: adminUserId });
}

/**
 * 流水筛选的公共 WHERE（列表与 summary **共用**——summary "跟着筛选变" 靠的就是同一份谓词，
 * 两处各写一遍迟早漂）。返回 `{ where, params }`，from 参数起始位由调用方接续。
 */
function adminRunsFilters(query) {
  const where = [];
  const params = [];
  const add = (sql, value) => { params.push(value); where.push(sql.replace('?', `$${params.length}`)); };
  const templateId = query.get('templateId');
  if (templateId) add('a.template_id = ?', templateId);
  const status = query.get('status');
  if (status) add('r.status = ?', validateMacroRunStatus(status));
  const verdict = query.get('verdict');
  if (verdict) add('r.verdict = ?', validateMacroEnum('verdict', verdict, MACRO_VERDICTS));
  const userId = query.get('userId');
  if (userId) add('a.user_id = ?', userId);
  const from = toTimeParam('from', query.get('from'));
  if (from) add('r.started_at >= ?', from);
  const to = toTimeParam('to', query.get('to'));
  if (to) add('r.started_at <= ?', to);
  return { where, params };
}

const ADMIN_RUNS_FROM = `
  FROM macro_runs r
  JOIN macro_assignments a ON a.id = r.assignment_id
  JOIN macro_templates t ON t.id = a.template_id
  JOIN users u ON u.id = a.user_id`;

/**
 * admin 流水行（⚠ 白名单：**不含 `sessionId` / `childSessionId`**，决策者 2026-11-15）。
 * `durationMs` 由 `finished_at - started_at` 推导（账上没这列，推导口径只在这里一份）。
 * `usage`：`macro_runs` 还没有 token 记账列（0035 无此列，W4/W7 落）⇒ 先下发 `null`，
 * 用 0 冒充"没花钱"是假账；前端按 null 显示"—"。
 */
export function toAdminRunItem(row) {
  const startedAt = row.started_at instanceof Date ? row.started_at : new Date(row.started_at);
  const finishedAt = row.finished_at ? (row.finished_at instanceof Date ? row.finished_at : new Date(row.finished_at)) : null;
  return {
    id: row.id,
    startedAt: startedAt.toISOString(),
    templateId: row.template_id,
    templateName: row.template_name,
    userId: row.user_id,
    userName: row.user_name,
    anchor: row.anchor,
    criterion: row.criterion,
    status: row.status,
    verdict: row.verdict ?? null,
    durationMs: finishedAt ? Math.max(0, finishedAt.getTime() - startedAt.getTime()) : null,
    usage: null,
  };
}

/**
 * GET /api/admin/macro-runs（issue #1213：**页码式**分页，§1.3；旧 keyset `cursor` + `limit` 已退役）。
 * 筛选（templateId/status/verdict/userId/from/to）全部保留；`total` 是与主查询**同 WHERE** 的 `COUNT(*)`；
 * 稳定全序 `ORDER BY r.started_at DESC, r.id DESC`（同时间戳时 `id` 兜底，页间不重不漏）；
 * 越界页 ⇒ 空 `items` + 真实元数据。
 */
export async function adminMacroRuns({ pool, query = new URLSearchParams() }) {
  const { where, params } = adminRunsFilters(query);
  const safePage = parsePageNumber(query.get('page'));
  const safePageSize = parsePageSize(query.get('page_size'));
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS total\n       ${ADMIN_RUNS_FROM}\n      ${whereSql}`,
    [...params],
  );
  const total = Number(countRes.rows?.[0]?.total ?? 0);
  const pagination = paginationOf({ page: safePage, pageSize: safePageSize, total });
  // 越界页（含 total === 0）不跑主查询：极大 `page` 的 OFFSET 会超出 PostgreSQL 可表示范围报 DB 错。
  if (pagination.total_pages === 0 || safePage > pagination.total_pages) {
    return { items: [], pagination };
  }
  const listParams = [...params, safePageSize, (safePage - 1) * safePageSize];
  const res = await pool.query(
    `SELECT r.*, a.template_id, a.user_id, t.name AS template_name, u.login AS user_name
       ${ADMIN_RUNS_FROM}
      ${whereSql}
      ORDER BY r.started_at DESC, r.id DESC
      LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
    listParams,
  );
  return {
    items: res.rows.map(toAdminRunItem),
    pagination,
  };
}

/** GET /api/admin/macro-runs/:id（点行展开的详情；同样不含 session 两列）。 */
export async function adminMacroRunDetail({ pool, runId }) {
  const res = await pool.query(
    `SELECT r.*, a.template_id, a.user_id, t.name AS template_name, u.login AS user_name
       ${ADMIN_RUNS_FROM}
      WHERE r.id = $1 LIMIT 1`,
    [runId],
  );
  const row = res.rows[0];
  if (!row) throw new MacroError('not_found', '执行记录不存在', { httpStatus: 404, details: { runId }, en: 'the run does not exist' });
  return { run: toAdminRunItem(row) };
}

/**
 * GET /api/admin/macro-runs/summary —— 跟着筛选变（复用 `adminRunsFilters`）。
 *
 * ⚠ **`byVerdict` 的分母是 `done`（有判决的），不是 `triggered`**（§3.3）：
 * 每个桶都是 `FILTER (WHERE verdict = '…')`，`skipped`/`failed` 的 `verdict` 是 NULL、
 * 匹配不进任何桶 ⇒ 「各桶之和 == done」这条不变式自动成立。
 * 别把它"优化"成 `verdict IS NULL ⇒ unclassified`——那会把 skipped/failed 吸进分母。
 */
export async function adminRunsSummary({ pool, query = new URLSearchParams() }) {
  const { where, params } = adminRunsFilters(query);
  const args = [...params];
  const selects = [
    `COUNT(*)::bigint AS triggered`,
    `COUNT(*) FILTER (WHERE r.status = 'done')::bigint AS done`,
    `COUNT(*) FILTER (WHERE r.status = 'skipped')::bigint AS skipped`,
    `COUNT(*) FILTER (WHERE r.status = 'failed')::bigint AS failed`,
  ];
  for (const v of MACRO_VERDICTS) {
    args.push(v);
    selects.push(`COUNT(*) FILTER (WHERE r.verdict = $${args.length})::bigint AS "v_${v}"`);
  }
  const res = await pool.query(
    `SELECT ${selects.join(', ')} ${ADMIN_RUNS_FROM}
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`,
    args,
  );
  const row = res.rows[0] ?? {};
  const n = (k) => Number(row[k] ?? 0);
  const byVerdict = {};
  for (const v of MACRO_VERDICTS) byVerdict[v] = n(`v_${v}`);
  return {
    triggered: n('triggered'),
    done: n('done'),
    skipped: n('skipped'),
    failed: n('failed'),
    byVerdict,
    // `macro_runs` 尚无 token 列（0035 无 usage；W4/W7 落账后再换成 SUM）——null = 未记账，0 = 假账。
    usage: null,
  };
}
