// 应用书架的数据访问（issue #1244 切片 4 前端片，设计 `docs/design/application-shelf.md` §3.1 / §13 切片 3-4）。
//
// 后端契约（§13 切片 3，**尚未落地**）：`GET /api/applications` = `/api/dirs` 改名后的派生视图，
// 行形状取 §3.1 `applications` 表的读侧投影。本文件是前端对该契约的**唯一收口**：
//   · 路径、DTO 形状、归一化都钉在这里（照 `lib/market.ts` 的口径：归一化永不抛、缺键 ⇒ null 不编值）；
//   · 单测用 fetch 桩打这个路径，不发真请求（AGENTS §4 测试纪律）。
//
// 三条硬口径：
//   1. **归档不进书架**（§3.1「archived 对书架隐藏」）：归一化层直接把 `status === 'archived'` 的行剔掉，
//      视图不判——判据只此一处，测试钉的是「卡片不存在」这个界面事实。
//   2. **不认识的值不猜**（coach/market 同一条纪律）：`kind` / `status` 不在表内 ⇒ 该行整行不进架
//      （画不出分组头就不进，比编一个分组诚实；状态说不清就多显一行「能进」的入口，比藏一行危险）。
//      只有一种退让：**`status` 键缺席**（旧后端还没这列）按 `active` 收——见 `normalizeApplication` 里的注释。
//   3. **网络值全过归一化**：视图只吃 {@link ShelfApplication}，不碰 snake_case 原始键。
import { api } from '../api';

/** 列表端点（§13 切片 3：`/api/dirs` 改名而来的派生视图；唯一拼法，视图与单测共用）。 */
export const APPLICATIONS_PATH = '/api/applications';

/** §2.2 的三种 kind（收窄只认这张表）。 */
export const APPLICATION_KINDS = ['playground', 'idea', 'project'] as const;
export type ApplicationKind = (typeof APPLICATION_KINDS)[number];

/** §3.1 的三种 status。`archived` 的行不进书架，但仍是合法值（归一化按它剔除）。 */
export const APPLICATION_STATUSES = ['initializing', 'active', 'archived'] as const;
export type ApplicationStatus = (typeof APPLICATION_STATUSES)[number];

/** 书架上的一条应用（视图只吃这份收窄后的 DTO）。 */
export interface ShelfApplication {
  /** §2.2 的短 ID（`app_` + 16）。非空字符串是进架的下限。 */
  id: string;
  /** 显示名：任意文本（中文/英文/大小写/空格，§2.2）；服务端没给 ⇒ 退化成 ID（不是空串）。 */
  displayName: string;
  /** §3.1 `icon`（预设键/emoji/平台托管图引用）。`null` = 没给 ⇒ 视图回退到 kind 默认图标。 */
  icon: string | null;
  kind: ApplicationKind;
  /** `initializing` 的行会进架并在详情面板标注「初始化中」（§3.1：目录就绪前不可进入）。 */
  status: ApplicationStatus;
  summary: string | null;
  /** §3.1 `owner_user_id`。`''` = 服务端没说（此时谁都进不去，宁可不给 writable 入口）。 */
  ownerId: string;
  /**
   * owner 的直属主管 user id（PR #1407 评审 B1：主管页签成员判据的服务端真源，= `users.supervisor_id`，
   * 与后端 resolver 同源：等值、不递归）。`''` = 没说（公开件 / owner 无上级 / join 不到）——
   * 此时**不**把它的应用归入任何下级栏（不猜关系）。
   */
  ownerSupervisorId: string;
  /** owner 的登录名/显示名（读侧若下发则用于详情面板；没说 ⇒ null，面板显示 `—`）。 */
  ownerName: string | null;
  updated_at: string | null;
  /** §3.1 仓库绑定四键（`project` 才有；缺 ⇒ null，面板整段不出，不写「无仓库」的假话）。 */
  repo: { host: string | null; org: string | null; name: string | null; branch: string | null } | null;
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function oneOf<T extends string>(value: unknown, table: readonly T[]): T | null {
  return typeof value === 'string' && (table as readonly string[]).includes(value) ? (value as T) : null;
}

/**
 * 一行原始记录 → {@link ShelfApplication}。永不抛；不认识 ⇒ `null`（该行整条不进架）：
 * id 非空 + kind 在表内是下限，其余缺键一律退化成 `null`/空（绝不编一个看起来合理的值）。
 * `archived` 在这里就剔掉（口径 1：判据只此一处）。
 */
export function normalizeApplication(raw: unknown): ShelfApplication | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const id = strOrNull(v.id);
  const kind = oneOf(v.kind, APPLICATION_KINDS);
  if (id === null || kind === null) return null;
  // `status` 的两种「没说」要分开（PR #1377 评审 ②）：
  //   · **键缺席**（`undefined`，切片 3 落地前该列还不存在）⇒ 按 `active` 收——「没说这列」的含义是「没归档」，
  //     而不是「初始化中」，藏掉一个可见的应用比多显一个状态字破坏性小；
  //   · **键存在但值不在三值表内**（含 `null` / 空串 / `paused` 这类新值）⇒ **整行不进架**：
  //     服务端明明说了，但说的这个值我们不认得——按 `active` 收会把「其实不可进入」的应用
  //     当成可直接进入对话的样子，与 kind 同一条纪律（不猜）。
  const status = v.status === undefined ? 'active' : oneOf(v.status, APPLICATION_STATUSES);
  if (status === null || status === 'archived') return null;
  const displayName = strOrNull(v.display_name ?? v.displayName) ?? id;
  const repo =
    typeof v.repo_name === 'string' || typeof v.repoName === 'string'
      ? {
          host: strOrNull(v.repo_host ?? v.repoHost),
          org: strOrNull(v.repo_org ?? v.repoOrg),
          name: strOrNull(v.repo_name ?? v.repoName),
          branch: strOrNull(v.repo_branch ?? v.repoBranch),
        }
      : null;
  return {
    id,
    displayName,
    icon: strOrNull(v.icon),
    kind,
    status,
    summary: strOrNull(v.summary),
    ownerId: strOrNull(v.owner_user_id ?? v.ownerId) ?? '',
    ownerSupervisorId: strOrNull(v.owner_supervisor_id ?? v.ownerSupervisorId) ?? '',
    // 取法对齐 `api/dashboard.ts` 的同一口径：先 strOrNull 再退化（PR #1391 评审 S1 后后端真的下发两键；
    // 旧写法 `strOrNull(a ?? b)` 会把「display_name 是空串」当成命中 ⇒ 丢 login 退化腿，这里一并修正）。
    ownerName: strOrNull(v.owner_display_name) ?? strOrNull(v.owner_login) ?? strOrNull(v.ownerName),
    updated_at: strOrNull(v.updated_at ?? v.updatedAt),
    repo,
  };
}

/**
 * `GET /api/applications` 的响应 → 书架条目列表。永不抛。
 * 信封宽容（coach 同一条纪律）：`{applications: []}` / `{items: []}` / `{dirs: []}` / 裸数组都收，
 * 认死一种会在后端切片 3 定稿前把整页钉死成假红。不认识的值 ⇒ 空列表。
 */
export function normalizeApplications(raw: unknown): ShelfApplication[] {
  const rows = Array.isArray(raw)
    ? raw
    : raw !== null && typeof raw === 'object'
      ? ((raw as Record<string, unknown>).applications
          ?? (raw as Record<string, unknown>).items
          ?? (raw as Record<string, unknown>).dirs
          ?? [])
      : [];
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((entry): ShelfApplication[] => {
    const app = normalizeApplication(entry);
    return app === null ? [] : [app];
  });
}

/** 取书架数据（GET，无参数；v1 全量，切片 9 的搜索/分页不在本片范围）。 */
export async function fetchShelfApplications(): Promise<ShelfApplication[]> {
  return normalizeApplications(await api<unknown>(APPLICATIONS_PATH));
}

/**
 * owner 判据（§4.1「每个应用都有 owner，只有 owner 能改 / 开 writable 会话」）。
 * `ownerId` 或 `userId` 任一为空 ⇒ **不是** owner（服务端没说就不给 writable 入口）。
 */
export function isApplicationOwner(app: Pick<ShelfApplication, 'ownerId'>, userId: string | null | undefined): boolean {
  return app.ownerId !== '' && !!userId && app.ownerId === userId;
}

/**
 * 按 kind 分组（§6：左栏按 playground / idea / project 三组渲染）。
 * 固定组序；空组不出（返回里没有该 kind）。组内保持服务端顺序。
 */
export function groupByKind(apps: ShelfApplication[]): Record<ApplicationKind, ShelfApplication[]> {
  const grouped: Record<ApplicationKind, ShelfApplication[]> = {
    playground: [],
    idea: [],
    project: [],
  };
  for (const app of apps) grouped[app.kind].push(app);
  return grouped;
}
