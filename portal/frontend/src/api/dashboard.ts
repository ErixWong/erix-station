// 平台级业务看板的数据访问（issue #1244 切片 9 前端片，设计 `docs/design/application-shelf.md` §4.3；
// 后端契约 `portal/src/dashboard.js`（已合入 main）：GET /api/dashboard）。
//
// 本文件是前端对该契约的**唯一收口**（口径照 `api/applications.ts`）：
//   · 路径、DTO 形状、归一化都钉在这里：归一化永不抛、缺键 ⇒ null、**不编值**；
//   · 单测用 fetch 桩打这个路径，不发真请求（AGENTS §4 测试纪律）。
//
// 三条硬口径（逐条对 §4.3 与 dashboard.js 的响应投影）：
//   1. **只含公开 idea/project**：卡片行的 kind 只认 `idea|project`——playground（或将来不认识的值）
//      整行进不来（§4.3「playground excluded」；前端不赌服务端谓词，不认识就不画，同书架的 fail-closed 纪律）。
//   2. **无排名红线**（§4.3）：归一化产物里**没有任何 rank/leaderboard 字段**——服务端没给、前端也不许
//      自己算出「访问数/活跃度/库大小/发布数」这类派生排名来（KPI 游戏化是明文拒绝项）。
//   3. 计数缺键 ⇒ `null`（视图显示 `—`），不是 0——`Number(null)` 是 0，「0 个应用」是编出来的读数。
import { api } from '../api';
import { normalizePagination, type PaginationMeta } from '../lib/pagination';

/** 看板端点（唯一拼法，视图与单测共用）。 */
export const DASHBOARD_PATH = '/api/dashboard';

/** 公开看板的 kind 白名单（`DASHBOARD_KINDS` 的前端孪生；playground 不在其中）。 */
export const DASHBOARD_KINDS = ['idea', 'project'] as const;
export type DashboardKind = (typeof DASHBOARD_KINDS)[number];

/** 排序白名单（后端 `DASHBOARD_SORTS` 同集：更新时间 / 名称）。 */
export const DASHBOARD_SORTS = ['updated_at', 'name'] as const;
export type DashboardSort = (typeof DASHBOARD_SORTS)[number];

/** 顶部摘要计数（缺键 ⇒ null ⇒ 视图 `—`；0 是服务端说的真 0，两回事）。 */
export interface DashboardSummary {
  total: number | null;
  ideaCount: number | null;
  projectCount: number | null;
  releasedProjectCount: number | null;
}

/** 一张应用卡片（视图只吃这份收窄后的 DTO；注意：**没有任何排名字段**）。 */
export interface DashboardCard {
  id: string;
  kind: DashboardKind;
  displayName: string;
  icon: string | null;
  summary: string | null;
  /** owner 的显示名/登录名（服务端没说 ⇒ null ⇒ 视图 `—`，不编「未知」）。 */
  ownerName: string | null;
  /** owner 的用户 UUID（owner 过滤参数用它拼 `?owner=`；没说 ⇒ 空串，不给过滤入口值）。 */
  ownerId: string;
  updatedAt: string | null;
  /** project 的仓库链接（服务端拼好；解不出 ⇒ null ⇒ 链接整段不出，不写「无仓库」的假话）。 */
  repoUrl: string | null;
  /** 最新已批准的 `release_no`（没有已批准发布 ⇒ null ⇒ `—`）。 */
  latestReleaseNo: number | null;
}

/** 最近已批准发布的一条（§4.3 可选条目：只含 approved，pending/rejected 不进——服务端已保证，这里不重查）。 */
export interface DashboardRecentRelease {
  releaseId: string;
  applicationId: string;
  applicationName: string;
  releaseNo: number | null;
  approvedAt: string | null;
  commitShortSha: string | null;
}

export interface DashboardPage {
  summary: DashboardSummary;
  /** 固定两组的分组卡片（组内保持服务端顺序；§4.3「按 kind 分组」）。 */
  groups: Record<DashboardKind, DashboardCard[]>;
  recentReleases: DashboardRecentRelease[];
  pagination: PaginationMeta;
}

export interface DashboardFilters {
  kind?: string;
  owner?: string;
  q?: string;
  sort?: string;
  page?: number;
  pageSize?: number;
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function oneOf<T extends string>(value: unknown, table: readonly T[]): T | null {
  return typeof value === 'string' && (table as readonly string[]).includes(value) ? (value as T) : null;
}

/** 只认「非负整数」；其余（缺键/小数/字符串/负数）⇒ null——`Number(null)` 是 0，那是编值。 */
function countOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * 一张原始卡片 → {@link DashboardCard}；永不抛，不认识 ⇒ `null`（整行不进看板）：
 * id 非空 + kind 在 `idea|project` 白名单内是下限（口径同 `normalizeApplication`）。
 */
export function normalizeDashboardCard(raw: unknown): DashboardCard | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const id = strOrNull(v.id);
  const kind = oneOf(v.kind, DASHBOARD_KINDS);
  if (id === null || kind === null) return null;
  return {
    id,
    kind,
    displayName: strOrNull(v.display_name) ?? id,
    icon: strOrNull(v.icon),
    summary: strOrNull(v.summary),
    ownerName: strOrNull(v.owner_display_name) ?? strOrNull(v.owner_login),
    ownerId: strOrNull(v.owner_user_id) ?? '',
    updatedAt: strOrNull(v.updated_at),
    repoUrl: strOrNull(v.repo_url),
    latestReleaseNo: countOrNull(v.latest_release_no),
  };
}

function normalizeSummary(raw: unknown): DashboardSummary {
  const v = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    total: countOrNull(v.total),
    ideaCount: countOrNull(v.idea_count),
    projectCount: countOrNull(v.project_count),
    releasedProjectCount: countOrNull(v.released_project_count),
  };
}

function normalizeRecentRelease(raw: unknown): DashboardRecentRelease | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const applicationId = strOrNull(v.application_id);
  if (applicationId === null) return null; // 挂不到应用上的「发布」画不出可定位的一行
  return {
    releaseId: strOrNull(v.release_id) ?? applicationId,
    applicationId,
    applicationName: strOrNull(v.application_name) ?? applicationId,
    releaseNo: countOrNull(v.release_no),
    approvedAt: strOrNull(v.approved_at),
    commitShortSha: strOrNull(v.commit_short_sha),
  };
}

/** 过滤/分页参数 → query string：空值不拼（服务端把空串当「未过滤」，但少一节 URL 少一分歧义）。 */
export function dashboardQuery(filters: DashboardFilters = {}): string {
  const q = new URLSearchParams();
  if (filters.kind) q.set('kind', filters.kind);
  if (filters.owner) q.set('owner', filters.owner);
  if (filters.q) q.set('q', filters.q);
  if (filters.sort) q.set('sort', filters.sort);
  if (filters.page) q.set('page', String(filters.page));
  if (filters.pageSize) q.set('page_size', String(filters.pageSize));
  const qs = q.toString();
  return qs === '' ? '' : `?${qs}`;
}

/**
 * `GET /api/dashboard` 的响应 → {@link DashboardPage}。永不抛；信封不认识 ⇒ 空页。
 * `groups` 的两种形态都收：`{groups:[{kind,items}]}`（契约形状）优先；缺它时把顶层
 * `items`/裸数组按行的 kind 自行分组——认死一种会在信封漂移时把整页钉成假红（coach 同一条纪律）。
 */
export function normalizeDashboard(raw: unknown, request: { page: number; pageSize: number }): DashboardPage {
  const envelope = (raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const groups: Record<DashboardKind, DashboardCard[]> = { idea: [], project: [] };

  const pushRow = (entry: unknown): void => {
    const card = normalizeDashboardCard(entry);
    if (card !== null) groups[card.kind].push(card);
  };
  if (Array.isArray(envelope.groups)) {
    for (const group of envelope.groups) {
      if (group !== null && typeof group === 'object' && Array.isArray((group as Record<string, unknown>).items)) {
        for (const entry of (group as Record<string, unknown>).items as unknown[]) pushRow(entry);
      }
    }
  } else {
    const rows = Array.isArray(raw) ? raw : envelope.items;
    if (Array.isArray(rows)) for (const entry of rows) pushRow(entry);
  }

  const itemCount = groups.idea.length + groups.project.length;
  const recentRaw = Array.isArray(envelope.recent_releases) ? envelope.recent_releases : [];
  return {
    summary: normalizeSummary(envelope.summary),
    groups,
    recentReleases: recentRaw.flatMap((entry): DashboardRecentRelease[] => {
      const release = normalizeRecentRelease(entry);
      return release === null ? [] : [release];
    }),
    pagination: normalizePagination(envelope.pagination, {
      page: request.page,
      pageSize: request.pageSize,
      itemCount,
    }),
  };
}

/** 取看板数据（网络/HTTP 错误照旧抛 {@link ApiError}，由视图收口；归一化层永不抛）。 */
export async function fetchDashboard(filters: DashboardFilters = {}): Promise<DashboardPage> {
  const page = filters.page ?? 1;
  const pageSize = filters.pageSize ?? 10;
  const body = await api<unknown>(`${DASHBOARD_PATH}${dashboardQuery({ ...filters, page, pageSize })}`);
  return normalizeDashboard(body, { page, pageSize });
}
