// 平台级事件与管理员收件箱（#1244 切片 9 后端，application-shelf.md §3.6；表：迁移 0081 `platform_events`）。
//
// 事实与红线（逐条对 §3.6）：
//   · 事件是**持久行**，不是聊天消息/用户通知（notifications 是另一族，互不混用）；
//   · 去重：同 `event_key` 的未决（open/acknowledged）事件重复出现 ⇒ **更新** `last_seen_at` /
//     `occurrence_count + 1`，不重复开行——部分唯一索引 `platform_events_open_uq`（0081 逐字：
//     `(event_key) WHERE status IN ('open', 'acknowledged')`）就是 upsert 的 ON CONFLICT 目标；
//     resolved/dismissed 的行落出索引谓词 ⇒ 同键可再开**新行**（历史保留，事件不自动删）；
//   · 生命周期：事件不因时间自动消失，直到 admin acknowledge/resolve/dismiss；处置写审计（同事务，
//     审计失败即回滚，口径同 applications.js 的 `auditOrThrow`）；
//   · 处置人/时刻/备注落 `acknowledged_by/at`、`resolved_by/at`、`resolution_note`（列名以 0081 为准；
//     dismissed 也写 resolved_*——DDL 只有这一对终态人/时刻列，收件箱要能看到「谁关的」）；
//   · 时间列**全部应用侧写**（0081 无 DEFAULT），时间源 `now()` 可注入；ID 走 `newId('evt')`
//     （前缀已登记 `ID_PREFIXES.evt`）。
//
// 依赖注入（pool / now / log）⇒ 假库单测零 PG。错误载体 `PlatformEventError` 四格形状
// （code/httpStatus/details/en）与 `ApplicationError` 同族，http.js 边界统一翻成 HTTP。

import { newId } from './id.js';
import { ACTIONS } from '../shared/audit-actions.js';
import { parsePageNumber, parsePageSize, paginationOf } from './pagination.js';

/** 平台事件域错误载体（同 `ApplicationError`/`DirError` 形状；映射分支与它们并排在 http.js）。 */
export class PlatformEventError extends Error {
  constructor(code, message, { httpStatus = 400, details, en } = {}) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    this.en = en;
  }
}

/** 值域照 0081 DDL 的 CHECK 逐字（`severity`/`status`/`source` 三列；`type` 是开放集，无 CHECK，§3.6 取值是举例）。 */
export const EVENT_SEVERITIES = Object.freeze(['critical', 'warning', 'info']);
export const EVENT_STATUSES = Object.freeze(['open', 'acknowledged', 'resolved', 'dismissed']);
export const EVENT_SOURCES = Object.freeze(['watchdog', 'manager_agent', 'service']);

/** 事件 ID 形态（0081 的 `id` CHECK 逐字同形：`evt_` + 定长 16、31 安全字符集）。 */
export const EVENT_ID_RE = /^evt_[23456789abcdefghjkmnpqrstuvwxyz]{16}$/;

/** `event_key` / `title` 的长度上限（超限 400，不静默截断；键是人写的，不是自由正文）。 */
export const EVENT_KEY_MAX = 512;
export const EVENT_TITLE_MAX = 500;
export const RESOLUTION_NOTE_MAX = 2000;

const EVENT_COLUMNS = `id, event_key, type, severity, status, title, body, detail, source,
       subject_type, subject_id, first_seen_at, last_seen_at, occurrence_count,
       acknowledged_by, acknowledged_at, resolved_by, resolved_at, resolution_note,
       created_at, updated_at`;

/** detail 列的入参判定（0081：`detail` 必须是 JSON object 或 NULL——`jsonb_typeof='object'` 的 CHECK）。 */
function assertDetail(detail) {
  if (detail === undefined || detail === null) return null;
  if (typeof detail !== 'object' || Array.isArray(detail)) {
    throw new PlatformEventError('validation_failed', 'detail 必须是 JSON 对象或 null', {
      details: { field: 'detail' }, en: 'detail must be a JSON object or null',
    });
  }
  return detail;
}

function assertEnum(value, allowed, field) {
  if (!allowed.includes(value)) {
    throw new PlatformEventError('validation_failed', `${field} 必须是 ${allowed.join('|')} 之一`, {
      details: { field, allowed }, en: `${field} must be one of ${allowed.join('|')}`,
    });
  }
  return value;
}

function assertNonEmptyString(value, field, max) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new PlatformEventError('validation_failed', `${field} 为必填字段`, {
      details: { field }, en: `${field} is required`,
    });
  }
  const v = value.trim();
  if (max && v.length > max) {
    throw new PlatformEventError('validation_failed', `${field} 超过 ${max} 字符`, {
      details: { field, max }, en: `${field} exceeds ${max} characters`,
    });
  }
  return v;
}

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

/** 严格腿（同事务、失败即回滚）：与 `applications.auditOrThrow` / `admin.writeAuditOrThrow` 同一条 INSERT。 */
async function auditOrThrow(db, actorId, { action, target = '', details = {} }) {
  await db.query(
    `INSERT INTO audit_log (actor_id, action, target, details) VALUES ($1, $2, $3, $4)`,
    [actorId, action, target, JSON.stringify(details)],
  );
}

/** 吞错腿（读反记账失败无害，口径同 `applications.recordAdminAuditLike`；假 pool 同步抛也兜住）。 */
async function recordReadAuditLike(pool, actorId, { action, target = '', details = {} }, log = console) {
  try {
    await pool.query(
      `INSERT INTO audit_log (actor_id, action, target, details) VALUES ($1, $2, $3, $4)`,
      [actorId ?? null, action, target, JSON.stringify(details)],
    );
  } catch (err) {
    log.warn?.(`[platform-events] 读反记账失败已忽略 ${action}: ${String(err?.message ?? err)}`);
  }
}

function eventDto(row) {
  return {
    id: row.id,
    event_key: row.event_key,
    type: row.type,
    severity: row.severity,
    status: row.status,
    title: row.title,
    body: row.body ?? null,
    detail: row.detail ?? null,
    source: row.source,
    subject_type: row.subject_type ?? null,
    subject_id: row.subject_id ?? null,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
    occurrence_count: Number(row.occurrence_count ?? 1),
    acknowledged_by: row.acknowledged_by ?? null,
    acknowledged_at: row.acknowledged_at ?? null,
    resolved_by: row.resolved_by ?? null,
    resolved_at: row.resolved_at ?? null,
    resolution_note: row.resolution_note ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** recordEvent 入参的机械校验（写侧白名单收口：DDL 对 `type` 无 CHECK，开放集归应用侧治理）。 */
function assertRecordInput(input) {
  const b = input && typeof input === 'object' ? input : {};
  const eventKey = assertNonEmptyString(b.eventKey, 'eventKey', EVENT_KEY_MAX);
  const type = assertNonEmptyString(b.type, 'type');
  const severity = assertEnum(b.severity, EVENT_SEVERITIES, 'severity');
  const title = assertNonEmptyString(b.title, 'title', EVENT_TITLE_MAX);
  const source = assertEnum(b.source, EVENT_SOURCES, 'source');
  const body = b.body === undefined || b.body === null ? null : String(b.body);
  const detail = assertDetail(b.detail);
  const subjectType = b.subjectType === undefined || b.subjectType === null ? null : String(b.subjectType);
  const subjectId = b.subjectId === undefined || b.subjectId === null ? null : String(b.subjectId);
  return { eventKey, type, severity, title, source, body, detail, subjectType, subjectId };
}

/**
 * 记一次事件出现（watchdog / manager agent / 系统探针的写入口；§3.6 的去重语义在这一条 SQL 里）：
 *   · 同 `event_key` 已有 open/acknowledged 行 ⇒ `ON CONFLICT (event_key) WHERE status IN
 *     ('open','acknowledged') DO UPDATE`——部分唯一索引即冲突目标，逐字照 0081；
 *   · 否则插新行（`newId('evt')`，status `open`，first/last/created/updated 都写本次时间，occurrence 1）；
 *   · resolved/dismissed 后同键再来 ⇒ 索引谓词不挡 ⇒ 自然开新行（旧行是历史，不动）。
 * 单语句 upsert（无需显式事务）；RETURNING 回整行，`created` 由 occurrence_count 判定（1 ⇒ 新行）。
 */
export async function recordEvent({ pool, now = () => new Date(), ...input } = {}) {
  const f = assertRecordInput(input);
  const id = newId('evt');
  if (!EVENT_ID_RE.test(id)) {
    // 生成器形态漂移（id.js 改动）必须当场炸，不能让脏 ID 落库后再考古（口径同 applications.js）。
    throw new PlatformEventError('internal', '生成的事件 ID 形态非法', { httpStatus: 500, en: 'the generated event id is malformed' });
  }
  const ts = now();
  const res = await pool.query(
    `INSERT INTO platform_events
       (id, event_key, type, severity, status, title, body, detail, source,
        subject_type, subject_id, first_seen_at, last_seen_at, occurrence_count, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'open', $5, $6, $7::jsonb, $8, $9, $10, $11, $11, 1, $11, $11)
     ON CONFLICT (event_key) WHERE status IN ('open', 'acknowledged')
     DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at,
                   occurrence_count = platform_events.occurrence_count + 1,
                   updated_at = EXCLUDED.updated_at
     RETURNING ${EVENT_COLUMNS}`,
    [id, f.eventKey, f.type, f.severity, f.title, f.body, f.detail === null ? null : JSON.stringify(f.detail),
      f.source, f.subjectType, f.subjectId, ts],
  );
  const row = res.rows?.[0];
  if (!row) {
    throw new PlatformEventError('internal', '事件 upsert 未返回行', { httpStatus: 500, en: 'the event upsert returned no row' });
  }
  return { created: Number(row.occurrence_count ?? 1) <= 1, event: eventDto(row) };
}

/** 按 id 取事件行（查无 ⇒ 404；处置腿的共用前置）。 */
async function fetchEventRow(pool, eventId) {
  const res = await pool.query(`SELECT ${EVENT_COLUMNS} FROM platform_events WHERE id = $1`, [eventId]);
  return res.rows?.[0] ?? null;
}

function eventNotFound() {
  return new PlatformEventError('not_found', '事件不存在', { httpStatus: 404, en: 'event not found' });
}

/** admin 闸（模块可被非 HTTP 调用方复用，权限不许只长在外层；口径同 hardDeleteApplication 的 actorIsAdmin）。 */
function assertAdmin(actorIsAdmin) {
  if (actorIsAdmin !== true) {
    throw new PlatformEventError('insufficient_role', '只有管理员能处置平台事件', {
      httpStatus: 403, en: 'only administrators may disposition platform events',
    });
  }
}

function assertActor(actorId) {
  if (typeof actorId !== 'string' || actorId === '') {
    throw new PlatformEventError('internal', '缺少请求者身份', { httpStatus: 500, en: 'actor identity is missing' });
  }
}

/**
 * 处置的共用骨架：存在性 → 前置状态 →（可选）备注必填 → UPDATE + 同事务审计。
 * `from` 是允许的前置状态集；终态（resolved/dismissed）与不匹配的前置一律 409（不静默幂等，
 * 收件箱的状态变化要求「看得见失败」）。
 */
async function disposition({
  pool, eventId, actorId, actorIsAdmin, note, now = () => new Date(),
  from, to, action, writeResolved, noteRequired, log = console,
}) {
  assertActor(actorId);
  assertAdmin(actorIsAdmin);
  const row = await fetchEventRow(pool, eventId);
  if (!row) throw eventNotFound();
  if (!from.includes(row.status)) {
    throw new PlatformEventError('invalid_status', `事件当前状态 ${row.status} 不允许该处置`, {
      httpStatus: 409,
      details: { event_id: row.id, status: row.status, allowed: from },
      en: `event status ${row.status} does not allow this disposition`,
    });
  }
  let resolutionNote = null;
  if (note !== undefined && note !== null) {
    resolutionNote = assertNonEmptyString(note, 'note', RESOLUTION_NOTE_MAX);
  }
  if (noteRequired && resolutionNote === null) {
    throw new PlatformEventError('validation_failed', '处置事件必须附处理备注（§3.6：with a note）', {
      details: { field: 'note' }, en: 'a disposition note is required',
    });
  }
  const ts = now();
  const sets = ['status = $2', 'updated_at = $3'];
  const params = [row.id, to, ts];
  if (to === 'acknowledged') {
    params.push(actorId, ts);
    sets.push(`acknowledged_by = $${params.length - 1}`, `acknowledged_at = $${params.length}`);
  } else if (writeResolved) {
    // resolve 与 dismiss 共用 resolved_*：DDL 只有这一对终态人/时刻列（0081 逐字），
    // 收件箱要能回答「谁在何时关的这条」。
    params.push(actorId, ts);
    sets.push(`resolved_by = $${params.length - 1}`, `resolved_at = $${params.length}`);
  }
  if (resolutionNote !== null) {
    params.push(resolutionNote);
    sets.push(`resolution_note = $${params.length}`);
  }
  await withTx(pool, async (client) => {
    const upd = await client.query(
      `UPDATE platform_events SET ${sets.join(', ')} WHERE id = $1 AND status = ANY($${params.length + 1})`,
      [...params, from],
    );
    // 并发闸（PR #1386 评审）：前置读与 UPDATE 之间行被并发处置/终态化 ⇒ 守卫谓词接住（rowCount 0）。
    // 必须在**事务内**响亮 409：审计就在下一句，不拦则「处置落空但审计照记」（假台账）；
    // 抛错后 withTx 回滚，UPDATE 与审计一起消失。
    if ((upd?.rowCount ?? 0) === 0) {
      throw new PlatformEventError('invalid_status', '事件状态已被并发修改，本次处置未生效', {
        httpStatus: 409,
        details: { event_id: row.id, expected_statuses: from },
        en: 'the event status changed concurrently; the disposition did not apply',
      });
    }
    await auditOrThrow(client, actorId, {
      action,
      target: row.id,
      details: { event_id: row.id, type: row.type, severity: row.severity, note: resolutionNote },
    });
  });
  const updated = await fetchEventRow(pool, eventId);
  if (!updated) throw eventNotFound();
  return eventDto(updated);
}

/** 确认（open → acknowledged）：记 acknowledged_by/at；备注可空（§3.6 的 with-a-note 硬约束只钉终态处置）。 */
export function acknowledgeEvent(args = {}) {
  return disposition({ ...args, from: ['open'], to: 'acknowledged', action: ACTIONS.ADMIN_EVENT_ACKNOWLEDGED, writeResolved: false, noteRequired: false });
}

/** 解决（open|acknowledged → resolved）：记 resolved_by/at + resolution_note（必填）。 */
export function resolveEvent(args = {}) {
  return disposition({ ...args, from: ['open', 'acknowledged'], to: 'resolved', action: ACTIONS.ADMIN_EVENT_RESOLVED, writeResolved: true, noteRequired: true });
}

/** 驳回/忽略（open|acknowledged → dismissed）：同样落 resolved_by/at + resolution_note（必填）。 */
export function dismissEvent(args = {}) {
  return disposition({ ...args, from: ['open', 'acknowledged'], to: 'dismissed', action: ACTIONS.ADMIN_EVENT_DISMISSED, writeResolved: true, noteRequired: true });
}

/** HTTP 层的单一入口：动词段 → 处置函数（映射表显式，不用模板拼动作名，#986 必修3 同口径）。 */
const DISPOSITION_BY_ACTION = Object.freeze({
  acknowledge: acknowledgeEvent,
  resolve: resolveEvent,
  dismiss: dismissEvent,
});

export async function decideEvent({ action, ...rest } = {}) {
  const fn = Object.hasOwn(DISPOSITION_BY_ACTION, action) ? DISPOSITION_BY_ACTION[action] : null;
  if (!fn) {
    throw new PlatformEventError('validation_failed', `未知处置动作 ${action}`, {
      details: { field: 'action', allowed: Object.keys(DISPOSITION_BY_ACTION) },
      en: `unknown disposition action ${action}`,
    });
  }
  return fn(rest);
}

/**
 * GET /api/admin/events → `{ items, pagination }`（§3.6 收件箱列表，§1.3 页码式分页）。
 * 过滤：status/severity/source（非法值当场 400，不静默忽略——拼错的过滤条件回空页比报错更难查）。
 * 排序 `last_seen_at DESC, id DESC`（收件箱按「最近出现」优先；id 兜底成全序，翻页稳定）。
 * 读反记账：事件行是平台自身的运维账（非某个他人的私域），动作登记为 `readAudit: not_required`，
 * 但照 `admin.preview_ports_usage_listed` 的先例在 GET 处理内主动记一行（吞错腿）。
 * admin 闸（PR #1386 评审）：与处置腿同口径——权限不许只长在外层（本模块可被非 HTTP 调用方复用），
 * 故读腿同样 `assertAdmin`；http 侧传 `actorIsAdmin: true`（入口 requireAdmin 已判，不重复查库）。
 */
export async function listEvents({
  pool, actorId = null, actorIsAdmin = false, status, severity, source, page, page_size, log = console,
} = {}) {
  assertAdmin(actorIsAdmin);
  const where = [];
  const params = [];
  const push = (clause, value) => { params.push(value); where.push(clause.replace('?', `$${params.length}`)); };
  if (status !== undefined && status !== null && status !== '') push('status = ?', assertEnum(status, EVENT_STATUSES, 'status'));
  if (severity !== undefined && severity !== null && severity !== '') push('severity = ?', assertEnum(severity, EVENT_SEVERITIES, 'severity'));
  if (source !== undefined && source !== null && source !== '') push('source = ?', assertEnum(source, EVENT_SOURCES, 'source'));
  const whereSql = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';
  const safePage = parsePageNumber(page);
  const safePageSize = parsePageSize(page_size);

  const totalRes = await pool.query(`SELECT count(*)::int AS total FROM platform_events${whereSql}`, params);
  const total = Number(totalRes.rows?.[0]?.total ?? 0);
  const res = await pool.query(
    `SELECT ${EVENT_COLUMNS} FROM platform_events${whereSql}
      ORDER BY last_seen_at DESC, id DESC
      LIMIT ${safePageSize} OFFSET ${(safePage - 1) * safePageSize}`,
    params,
  );
  const items = (res.rows ?? []).map(eventDto);
  await recordReadAuditLike(pool, actorId, {
    action: ACTIONS.ADMIN_EVENTS_LISTED,
    target: 'platform_events',
    // details 只记过滤形状与条数，不记事件正文（正文已在本行的 detail 里可查）。
    details: { item_count: items.length, status: status ?? null, severity: severity ?? null, source: source ?? null },
  }, log);
  return { items, pagination: paginationOf({ page: safePage, pageSize: safePageSize, total }) };
}
