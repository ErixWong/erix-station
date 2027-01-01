// 管理台运维视图 + 平台事件收件箱的数据访问（issue #1244 切片 9 前端片；设计 §4.4 / §3.6）。
//
// 后端契约（**已合入 main**，响应字段以代码为准逐键对齐）：
//   · `portal/src/ops-view.js`：GET /api/admin/ops/health、/fdes、/warnings——探针/扫描器全是注入点，
//     **缺数据给 null 不编值**（请求路径不发 HTTP、不跑 du、不碰 docker）；
//   · `portal/src/platform-events.js`：GET /api/admin/events、POST /api/admin/events/:id/{acknowledge,
//     resolve,dismiss}（终态处置 resolve/dismiss 服务端必填 note；acknowledge 可空）。
// 归一化口径同 `api/applications.ts` / `api/dashboard.ts`：永不抛、缺键退 null、不编值、不认识的值不猜。
import { api } from '../api';
import { normalizePagination, type PaginationMeta } from '../lib/pagination';

export const OPS_HEALTH_PATH = '/api/admin/ops/health';
export const OPS_FDES_PATH = '/api/admin/ops/fdes';
export const OPS_WARNINGS_PATH = '/api/admin/ops/warnings';
export const ADMIN_EVENTS_PATH = '/api/admin/events';

/** 处置动作 → 路径动词段（后端 `DISPOSITION_BY_ACTION` 的 HTTP 侧孪生；映射显式，不模板拼接）。 */
export const EVENT_DISPOSITIONS = ['acknowledge', 'resolve', 'dismiss'] as const;
export type EventDisposition = (typeof EVENT_DISPOSITIONS)[number];

/** 值域照后端 `EVENT_SEVERITIES`/`EVENT_STATUSES`/`EVENT_SOURCES`；**列表显示只认 i18n，未命中回退原文**（不猜语义，也不丢行）。 */
export const EVENT_SEVERITIES = ['critical', 'warning', 'info'] as const;
export const EVENT_STATUSES = ['open', 'acknowledged', 'resolved', 'dismissed'] as const;
export const EVENT_SOURCES = ['watchdog', 'manager_agent', 'service'] as const;

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function boolOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/** 计数：只认真整数（缺键/脏值 ⇒ null，视图 `—`）。 */
function countOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** 字节读数：后端只在 `Number.isFinite` 时下发，这里同样只收有限非负数。 */
function bytesOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function rows(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

// ── GET /api/admin/ops/health ─────────────────────────────────────────────────

export interface GiteaHost { name: string; baseUrl: string | null; mode: string | null; enabled: boolean }

export interface OpsHealth {
  generatedAt: string | null;
  gitea: {
    configured: boolean | null;
    hosts: GiteaHost[];
    /** null = 探针未注入或探针失败（「不知道」，不是「不可达」更不是「可达」）。 */
    reachable: boolean | null;
    checkedAt: string | null;
    probeAvailable: boolean | null;
    probeFailed: boolean | null;
  };
  db: { status: string | null; sizeBytes: number | null };
  containers: {
    running: number | null;
    stopped: number | null;
    /** docker health 不在 DB：注入巡检器才有；null ⇒ `—`（不拿 0 假装「全健康」）。 */
    unhealthy: number | null;
    byStatus: { creating: number | null; running: number | null; stopped: number | null; exited: number | null; removed: number | null };
  };
  agentd: { runningTotal: number | null; fresh: number | null; stale: number | null; staleAfterMs: number | null };
  reviewQueue: {
    releasesByStatus: {
      pendingPrecheck: number | null;
      pendingApproval: number | null;
      precheckFailed: number | null;
      approved: number | null;
      rejected: number | null;
    };
    runQueuePending: number | null;
    /** 后端恒 null（checklist_evaluations 表未落地）；null ⇒ 视图说「未落地」，不编 0。 */
    checklistEvaluations: unknown;
  };
  portSweep: {
    recentEvents: SweepEventRow[];
    lastEventAt: string | null;
    killed24h: number | null;
    warned24h: number | null;
  };
}

export interface SweepEventRow { action: string | null; target: string | null; createdAt: string | null }

function sweepEvent(raw: unknown): SweepEventRow {
  const v = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return { action: strOrNull(v.action), target: strOrNull(v.target), createdAt: strOrNull(v.created_at) };
}

function giteaHost(raw: unknown): GiteaHost {
  const v = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    name: strOrNull(v.name) ?? '',
    baseUrl: strOrNull(v.base_url),
    mode: strOrNull(v.mode),
    enabled: v.enabled === true,
  };
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function normalizeOpsHealth(raw: unknown): OpsHealth {
  const v = record(raw);
  const gitea = record(v.gitea);
  const db = record(v.db);
  const containers = record(v.containers);
  const byStatus = record(containers.by_status);
  const agentd = record(v.agentd);
  const queue = record(v.review_queue);
  const releases = record(queue.releases_by_status);
  const sweep = record(v.port_sweep);
  return {
    generatedAt: strOrNull(v.generated_at),
    gitea: {
      configured: boolOrNull(gitea.configured),
      hosts: rows(gitea.hosts).map(giteaHost).filter((h) => h.name !== ''),
      reachable: boolOrNull(gitea.reachable),
      checkedAt: strOrNull(gitea.checked_at),
      probeAvailable: boolOrNull(gitea.probe_available),
      probeFailed: boolOrNull(gitea.probe_failed),
    },
    db: { status: strOrNull(db.status), sizeBytes: bytesOrNull(db.size_bytes) },
    containers: {
      running: countOrNull(containers.running),
      stopped: countOrNull(containers.stopped),
      unhealthy: countOrNull(containers.unhealthy),
      byStatus: {
        creating: countOrNull(byStatus.creating),
        running: countOrNull(byStatus.running),
        stopped: countOrNull(byStatus.stopped),
        exited: countOrNull(byStatus.exited),
        removed: countOrNull(byStatus.removed),
      },
    },
    agentd: {
      runningTotal: countOrNull(agentd.running_total),
      fresh: countOrNull(agentd.fresh),
      stale: countOrNull(agentd.stale),
      staleAfterMs: typeof agentd.stale_after_ms === 'number' && Number.isFinite(agentd.stale_after_ms)
        ? agentd.stale_after_ms : null,
    },
    reviewQueue: {
      releasesByStatus: {
        pendingPrecheck: countOrNull(releases.pending_precheck),
        pendingApproval: countOrNull(releases.pending_approval),
        precheckFailed: countOrNull(releases.precheck_failed),
        approved: countOrNull(releases.approved),
        rejected: countOrNull(releases.rejected),
      },
      runQueuePending: countOrNull(queue.run_queue_pending),
      checklistEvaluations: queue.checklist_evaluations ?? null,
    },
    portSweep: {
      recentEvents: rows(sweep.recent_events).map(sweepEvent),
      lastEventAt: strOrNull(sweep.last_event_at),
      killed24h: countOrNull(sweep.killed_24h),
      warned24h: countOrNull(sweep.warned_24h),
    },
  };
}

// ── GET /api/admin/ops/fdes ───────────────────────────────────────────────────

export interface FdeRepoRow { applicationId: string; displayName: string; repoUrl: string | null; sizeBytes: number | null }

export interface OpsFdeRow {
  userId: string;
  fdeName: string;
  login: string | null;
  displayName: string;
  accountType: string | null;
  userStatus: string | null;
  container: {
    status: string | null;
    lastHeartbeat: string | null;
    cpuPercent: number | null;
    memoryBytes: number | null;
    health: string | null;
  };
  ports: { active: number | null; pending: number | null };
  disk: {
    projectsBytes: number | null;
    projectsRoBytes: number | null;
    cachesBytes: number | null;
    /** false = 扫描器没跑/未注入：三个字节数全 null（「没查」≠「没有问题/没有空间」）。 */
    scanned: boolean;
  };
  repos: FdeRepoRow[];
}

export interface OpsFdesPage {
  /** 平台库总大小：**只是平台指标**（§4.4 红线：不做按应用库大小排名）；条目里没有任何库大小/排名字段。 */
  platformDbSizeBytes: number | null;
  items: OpsFdeRow[];
  pagination: PaginationMeta;
}

export function normalizeOpsFdes(raw: unknown, request: { page: number; pageSize: number }): OpsFdesPage {
  const v = record(raw);
  const items = rows(v.items).flatMap((entry): OpsFdeRow[] => {
    const row = record(entry);
    const userId = strOrNull(row.user_id);
    const fdeName = strOrNull(row.fde_name);
    if (userId === null || fdeName === null) return []; // 认不出是谁的一行不进表（不画半张假表）
    const container = record(row.container);
    const ports = record(row.ports);
    const disk = record(row.disk);
    return [{
      userId,
      fdeName,
      login: strOrNull(row.login),
      displayName: strOrNull(row.display_name) ?? fdeName,
      accountType: strOrNull(row.account_type),
      userStatus: strOrNull(row.user_status),
      container: {
        status: strOrNull(container.status),
        lastHeartbeat: strOrNull(container.last_heartbeat),
        cpuPercent: typeof container.cpu_percent === 'number' && Number.isFinite(container.cpu_percent)
          ? container.cpu_percent : null,
        memoryBytes: bytesOrNull(container.memory_bytes),
        health: strOrNull(container.health),
      },
      ports: { active: countOrNull(ports.active), pending: countOrNull(ports.pending) },
      disk: {
        projectsBytes: bytesOrNull(disk.projects_bytes),
        projectsRoBytes: bytesOrNull(disk.projects_ro_bytes),
        cachesBytes: bytesOrNull(disk.caches_bytes),
        scanned: disk.scanned === true,
      },
      repos: rows(row.repos).flatMap((repoEntry): FdeRepoRow[] => {
        const repo = record(repoEntry);
        const applicationId = strOrNull(repo.application_id);
        if (applicationId === null) return [];
        return [{
          applicationId,
          displayName: strOrNull(repo.display_name) ?? applicationId,
          repoUrl: strOrNull(repo.repo_url),
          sizeBytes: bytesOrNull(repo.size_bytes),
        }];
      }),
    }];
  });
  return {
    platformDbSizeBytes: bytesOrNull(v.platform_db_size_bytes),
    items,
    pagination: normalizePagination(v.pagination, { page: request.page, pageSize: request.pageSize, itemCount: items.length }),
  };
}

// ── GET /api/admin/ops/warnings ───────────────────────────────────────────────

export interface OffboardingRow {
  fdeId: string | null;
  fdeName: string | null;
  state: string | null;
  lastError: string | null;
  attempt: number | null;
  workspacePurgeAfter: string | null;
  updatedAt: string | null;
}

export interface FailedPrecheckRow {
  releaseId: string;
  applicationId: string;
  applicationName: string;
  releaseNo: number | null;
  precheckAttempts: number | null;
  precheckNote: string | null;
}

/**
 * projects_ro 陈旧拷贝一行。生产扫描器 `portal/src/ops-probes.js` `createRoScanner` 给的是**对象**
 * `{fde_name, report_user_id, application_id, reason}`（`application_id` 可为 null = 整个 report 目录
 * 陈旧，supervisor_relation_missing）；旧字符串形状（`ops-view.test.js` 桩那类）也收——原文进
 * `text`，四个字段全 null（PR #1389 BLOCKER：旧实现只认字符串，对象行被丢光 ⇒ 视图恒显示 0 是编值）。
 */
export interface StaleCopyRow {
  /** v-for 稳定键（内容由字段拼出，目录唯一性保证不撞；不许拿对象当 key）。 */
  key: string;
  fdeName: string | null;
  reportUserId: string | null;
  applicationId: string | null;
  reason: string | null;
  /** 字符串行的原文（对象行 ⇒ null）。 */
  text: string | null;
}

/** projects_ro 孤儿评审工作区一行：生产形状 `{fde_name, entry, age_ms}`；字符串行同上进 `text`。 */
export interface OrphanWorkspaceRow {
  key: string;
  fdeName: string | null;
  entry: string | null;
  ageMs: number | null;
  text: string | null;
}

export interface OpsWarnings {
  projectsRo: {
    /** 宿主 fs 事实：扫描器未注入 ⇒ null（「没查」）；注入了就照抄它的清单（形状见 `StaleCopyRow`）。 */
    staleCopies: StaleCopyRow[] | null;
    orphanReviewWorkspaces: OrphanWorkspaceRow[] | null;
    scanned: boolean;
  };
  offboardingExceptions: OffboardingRow[];
  giteaFailClosed: { configured: boolean | null; hosts: GiteaHost[]; reachable: boolean | null; banner: boolean | null };
  sweepWarnings: SweepEventRow[];
  failedPrechecks: FailedPrecheckRow[];
  checklistEvaluations: unknown;
}

/** 陈旧拷贝一行：字符串行原样收（进 `text`）；对象行按字段投影；一个字段都没读出来 ⇒ null（这行不认识，不画）。 */
function staleCopyRow(value: unknown): StaleCopyRow | null {
  const raw = strOrNull(value);
  if (raw !== null) return { key: `stale-text:${raw}`, fdeName: null, reportUserId: null, applicationId: null, reason: null, text: raw };
  const v = record(value);
  const fdeName = strOrNull(v.fde_name);
  const reportUserId = strOrNull(v.report_user_id);
  const applicationId = strOrNull(v.application_id);
  const reason = strOrNull(v.reason);
  if (fdeName === null && reportUserId === null && applicationId === null && reason === null) return null;
  return {
    key: `stale:${[fdeName, reportUserId, applicationId, reason].map((part) => part ?? '').join('/')}`,
    fdeName, reportUserId, applicationId, reason, text: null,
  };
}

/** 孤儿工作区一行：同上；至少要认出「是谁家的哪个工作区」（fde_name/entry 二选一），光有个 age_ms 不算认出来。 */
function orphanWorkspaceRow(value: unknown): OrphanWorkspaceRow | null {
  const raw = strOrNull(value);
  if (raw !== null) return { key: `orphan-text:${raw}`, fdeName: null, entry: null, ageMs: null, text: raw };
  const v = record(value);
  const fdeName = strOrNull(v.fde_name);
  const entry = strOrNull(v.entry);
  const ageMs = typeof v.age_ms === 'number' && Number.isFinite(v.age_ms) && v.age_ms >= 0 ? v.age_ms : null;
  if (fdeName === null && entry === null) return null;
  return {
    key: `orphan:${[fdeName, entry].map((part) => part ?? '').join('/')}`,
    fdeName, entry, ageMs, text: null,
  };
}

/**
 * projects_ro 清单投影：**两种形状都收**——对象行 = 生产扫描器 `createRoScanner` 的输出，
 * 字符串行 = 旧形状原样保留。三档结果严格分开：
 *   · 非数组 ⇒ null（扫描器没给这项，「不知道」）；
 *   · 空数组 ⇒ []（扫过了，真·没有）；
 *   · 数组非空但一行都没认出来 ⇒ null（形状对不上是「读不懂」，不是「没有」——旧实现
 *     把对象行全部丢掉只剩 []，视图于是恒报「陈旧拷贝：0」，把「读不懂」编成了「没问题」）。
 */
function roRows<T>(value: unknown, project: (entry: unknown) => T | null): T[] | null {
  if (!Array.isArray(value)) return null;
  const out: T[] = [];
  for (const entry of value) {
    const row = project(entry);
    if (row !== null) out.push(row);
  }
  return value.length > 0 && out.length === 0 ? null : out;
}

export function normalizeOpsWarnings(raw: unknown): OpsWarnings {
  const v = record(raw);
  const ro = record(v.projects_ro);
  const failClosed = record(v.gitea_fail_closed);
  return {
    projectsRo: {
      staleCopies: roRows(ro.stale_copies, staleCopyRow),
      orphanReviewWorkspaces: roRows(ro.orphan_review_workspaces, orphanWorkspaceRow),
      scanned: ro.scanned === true,
    },
    offboardingExceptions: rows(v.offboarding_exceptions).map((entry): OffboardingRow => {
      const row = record(entry);
      return {
        fdeId: strOrNull(row.fde_id),
        fdeName: strOrNull(row.fde_name),
        state: strOrNull(row.state),
        lastError: strOrNull(row.last_error),
        attempt: countOrNull(row.attempt),
        workspacePurgeAfter: strOrNull(row.workspace_purge_after),
        updatedAt: strOrNull(row.updated_at),
      };
    }),
    giteaFailClosed: {
      configured: boolOrNull(failClosed.configured),
      hosts: rows(failClosed.hosts).map(giteaHost).filter((h) => h.name !== ''),
      reachable: boolOrNull(failClosed.reachable),
      banner: boolOrNull(failClosed.banner),
    },
    sweepWarnings: rows(v.sweep_warnings).map(sweepEvent),
    failedPrechecks: rows(v.failed_prechecks).flatMap((entry): FailedPrecheckRow[] => {
      const row = record(entry);
      const releaseId = strOrNull(row.release_id);
      const applicationId = strOrNull(row.application_id);
      if (releaseId === null || applicationId === null) return [];
      return [{
        releaseId,
        applicationId,
        applicationName: strOrNull(row.application_name) ?? applicationId,
        releaseNo: countOrNull(row.release_no),
        precheckAttempts: countOrNull(row.precheck_attempts),
        precheckNote: strOrNull(row.precheck_note),
      }];
    }),
    checklistEvaluations: v.checklist_evaluations ?? null,
  };
}

// ── 平台事件收件箱（§3.6）─────────────────────────────────────────────────────

export interface PlatformEvent {
  id: string;
  eventKey: string | null;
  type: string | null;
  /** 原样透传的显示值：已知值走 i18n 文案，不认识的值显示原文（不猜语义、也不丢行——收件箱藏一条事件比画一个陌生词危险）。 */
  severity: string | null;
  status: string | null;
  title: string | null;
  body: string | null;
  source: string | null;
  subjectType: string | null;
  subjectId: string | null;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  occurrenceCount: number | null;
  acknowledgedAt: string | null;
  resolvedAt: string | null;
  resolutionNote: string | null;
}

export interface EventsPage { items: PlatformEvent[]; pagination: PaginationMeta }

export function normalizeEvent(raw: unknown): PlatformEvent | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const id = strOrNull(v.id);
  if (id === null) return null; // 没有 id 的行连处置都发不出去，不进列表
  return {
    id,
    eventKey: strOrNull(v.event_key),
    type: strOrNull(v.type),
    severity: strOrNull(v.severity),
    status: strOrNull(v.status),
    title: strOrNull(v.title),
    body: strOrNull(v.body),
    source: strOrNull(v.source),
    subjectType: strOrNull(v.subject_type),
    subjectId: strOrNull(v.subject_id),
    firstSeenAt: strOrNull(v.first_seen_at),
    lastSeenAt: strOrNull(v.last_seen_at),
    occurrenceCount: countOrNull(v.occurrence_count),
    acknowledgedAt: strOrNull(v.acknowledged_at),
    resolvedAt: strOrNull(v.resolved_at),
    resolutionNote: strOrNull(v.resolution_note),
  };
}

export function normalizeEvents(raw: unknown, request: { page: number; pageSize: number }): EventsPage {
  const v = record(raw);
  const items = rows(v.items).flatMap((entry): PlatformEvent[] => {
    const event = normalizeEvent(entry);
    return event === null ? [] : [event];
  });
  return {
    items,
    pagination: normalizePagination(v.pagination, { page: request.page, pageSize: request.pageSize, itemCount: items.length }),
  };
}

export interface EventsFilters { status?: string; severity?: string; source?: string }

/** 处置可用性判据（后端前置状态逐字）：open → ack/resolve/dismiss；acknowledged → resolve/dismiss；终态无动作。 */
export function eventActionsFor(status: string | null): EventDisposition[] {
  if (status === 'open') return ['acknowledge', 'resolve', 'dismiss'];
  if (status === 'acknowledged') return ['resolve', 'dismiss'];
  return [];
}

/** 真终态（后端 `platform-events.js` 的处置禁入前置）：视图用它区分「状态没读出来」和「已终态」——
 *  `eventActionsFor` 对两者都给 `[]`（不给动作是对的），但对 null 说「已终态」是编语义（PR #1389 nit）。 */
export function eventStatusIsTerminal(status: string | null): boolean {
  return status === 'resolved' || status === 'dismissed';
}

/** resolve/dismiss 必填备注（后端 noteRequired；前端先拦，400 只是兜底）。 */
export function dispositionRequiresNote(action: EventDisposition): boolean {
  return action !== 'acknowledge';
}

export function eventDispositionPath(eventId: string, action: EventDisposition): string {
  return `${ADMIN_EVENTS_PATH}/${encodeURIComponent(eventId)}/${action}`;
}

export async function fetchOpsHealth(): Promise<OpsHealth> {
  return normalizeOpsHealth(await api<unknown>(OPS_HEALTH_PATH));
}

export async function fetchOpsFdes(page: number, pageSize: number): Promise<OpsFdesPage> {
  const q = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
  return normalizeOpsFdes(await api<unknown>(`${OPS_FDES_PATH}?${q.toString()}`), { page, pageSize });
}

export async function fetchOpsWarnings(): Promise<OpsWarnings> {
  return normalizeOpsWarnings(await api<unknown>(OPS_WARNINGS_PATH));
}

/**
 * 「运维」导航角标的 open 事件只读计数（PR #1397 评审建议 7：形状知识从视图收进数据访问层）。
 * `GET /api/admin/events?status=open&page_size=1`（不带 page ⇒ 服务端缺省第 1 页），只取
 * `pagination.total`（服务端 count(*) 的真实总数；page_size=1 的条目数永远骗人）。
 *
 * ⚠ **不收口成 normalizePagination**：它的兜底链会把缺/脏的 `total` 退到 `fallback.itemCount`，
 * 而角标请求只回 1 条 ⇒ 「脏值 ⇒ 假的 1」会被画出来。这里保留视图原口径的严格收窄：
 * 只认服务端明说的正整数；缺键/脏值/0/请求失败 ⇒ null（调用方静默不画）。*/
export async function fetchOpenEventCount(): Promise<number | null> {
  const raw = await api<unknown>(`${ADMIN_EVENTS_PATH}?status=open&page_size=1`);
  const p = record(record(raw).pagination);
  const total = p.total;
  return typeof total === 'number' && Number.isInteger(total) && total > 0 ? total : null;
}

export async function fetchEvents(filters: EventsFilters = {}, page = 1, pageSize = 10): Promise<EventsPage> {
  const q = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
  if (filters.status) q.set('status', filters.status);
  if (filters.severity) q.set('severity', filters.severity);
  if (filters.source) q.set('source', filters.source);
  return normalizeEvents(await api<unknown>(`${ADMIN_EVENTS_PATH}?${q.toString()}`), { page, pageSize });
}

/** 一次处置（note 空白 ⇒ 不带 note 字段；acknowledge 可空，resolve/dismiss 由视图先行拦截必填）。
 *  返回后端处置后的整行 event；**形状不认识 ⇒ null**（不再 `as PlatformEvent` 硬说它是整行——
 *  normalizeEvent 会返回 null，撒谎的类型比 null 更危险）。调用方随后重读列表，界面以服务端为准。 */
export async function dispositionEvent(eventId: string, action: EventDisposition, note: string | null): Promise<PlatformEvent | null> {
  const trimmed = note !== null && note.trim() !== '' ? note.trim() : null;
  const body = trimmed === null ? '{}' : JSON.stringify({ note: trimmed });
  const res = await api<unknown>(eventDispositionPath(eventId, action), { method: 'POST', body });
  return normalizeEvent(res);
}
