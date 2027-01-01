// 平台级业务看板（#1244 切片 9 后端，application-shelf.md §4.3；GET /api/dashboard）。
//
// 内容（§4.3 v1 逐条）：
//   · 顶部摘要计数：公开应用总数、`idea` 数、`project` 数、已批准发布的项目数（可选条目，做了）；
//   · 按 kind 分组的应用卡片：icon / display_name / owner / summary / updated_at /
//     `project` 的仓库链接（git_hosts.base_url 拼 org/name，解析不出 ⇒ null）/ 最新已批准 `release_no`；
//   · 搜索过滤：kind / owner / 关键词（display_name + summary 的 ILIKE，元字符转义）；
//     排序：updated_at（缺省，DESC）/ name（display_name ASC）；分页照 §1.3 页码式惯例；
//   · 只读详情**复用**既有 `GET /api/applications/:id`（不新造详情口）；
//   · 可选条目「最近已批准发布」：应用名、release_no、批准时刻、短 commit SHA；只含 approved
//     （pending/rejected 一条不进）。
//
// 红线（§4.3）：
//   · 只含公开 `idea`/`project`：SQL 谓词 `kind IN ('idea','project') AND status <> 'archived'`
//     ——playground 与 archived 从这一个谓词点排除（与 applications.js 的可见性谓词同格）；
//   · **无排名**：不查也不出任何 rank/leaderboard/访问数/库大小/发布数排行字段
//     （`last_accessed_at` 只覆盖 Traefik 预览流量，拿来排名就是误导；KPI 游戏化是明文拒绝项）。
//
// 依赖注入（pool）+ 纯读：零写、零审计（读的是本来就公开的数据，与 GET /api/applications 同口径——
// 公开面读不记反账）。错误载体 `DashboardError` 四格形状与 `ApplicationError` 同族。

import { parsePageNumber, parsePageSize, paginationOf } from './pagination.js';

/** 看板域错误载体（过滤参数非法时用；映射分支与其余领域错误并排在 http.js）。 */
export class DashboardError extends Error {
  constructor(code, message, { httpStatus = 400, details, en } = {}) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    this.en = en;
  }
}

/** 看板可见集（§4.3：playground 排除；`kind` 过滤只允许这两档，传 playground 是误用，响亮 400）。 */
export const DASHBOARD_KINDS = Object.freeze(['idea', 'project']);
export const DASHBOARD_SORTS = Object.freeze(['updated_at', 'name']);

/** 标准 UUID 字符形状（与 `http.js` 的 `UUID_RE` 同口径：小写带连字符；入参先小写化再判）。
 *  `owner` 过滤参数比较的是 `applications.owner_user_id`（uuid 列）：畸形串直接交给 PG 会 22P02（500），
 *  而这是客户端输入 ⇒ 先判形状（PR #1386 评审；与请求体 id 数组的既有口径同条）。 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** 「最近已批准发布」列表的缺省条数上限（列表是摘要不是账本，翻页归后续切片再说）。 */
export const RECENT_RELEASES_LIMIT = 10;

/** 公开看板的唯一可见性谓词（参数槽位号由调用方拼；与 applications.js 的公开档一一对应）。 */
const PUBLIC_WHERE = `a.kind IN ('idea', 'project') AND a.status <> 'archived'`;

/** ILIKE 的关键词消毒：`%`/`_`/`\` 是模式元字符，按字面量匹配（`\` 先转义，顺序敏感）。 */
function likePattern(keyword) {
  const escaped = keyword.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
  return `%${escaped}%`;
}

/** 仓库链接：git_hosts.base_url（join 名 = repo_host）+ org + name；任一件缺 ⇒ null（不猜 URL）。 */
function repoUrl(row) {
  if (row.kind !== 'project') return null;
  if (!row.repo_base_url || !row.repo_org || !row.repo_name) return null;
  return `${String(row.repo_base_url).replace(/\/+$/, '')}/${row.repo_org}/${row.repo_name}`;
}

function cardDto(row) {
  return {
    id: row.id,
    kind: row.kind,
    display_name: row.display_name,
    icon: row.icon ?? null,
    summary: row.summary ?? null,
    owner_user_id: row.owner_user_id,
    owner_login: row.owner_login ?? null,
    owner_display_name: row.owner_display_name ?? null,
    updated_at: row.updated_at,
    repo_url: repoUrl(row),
    latest_release_no: row.latest_release_no ?? null,
  };
}

/** 过滤/排序参数的机械校验（非法 ⇒ 400 + details.field；空串 = 未过滤）。 */
function assertFilters({ kind, sort }) {
  if (kind !== undefined && kind !== null && kind !== '' && !DASHBOARD_KINDS.includes(kind)) {
    throw new DashboardError('validation_failed', `kind 只能是 ${DASHBOARD_KINDS.join('|')}（playground 不上公开看板）`, {
      details: { field: 'kind', allowed: [...DASHBOARD_KINDS] },
      en: 'kind must be idea or project (playground never appears on the public dashboard)',
    });
  }
  if (sort !== undefined && sort !== null && sort !== '' && !DASHBOARD_SORTS.includes(sort)) {
    throw new DashboardError('validation_failed', `sort 只能是 ${DASHBOARD_SORTS.join('|')}`, {
      details: { field: 'sort', allowed: [...DASHBOARD_SORTS] },
      en: 'sort must be updated_at or name',
    });
  }
}

const CARD_COLUMNS = `a.id, a.kind, a.display_name, a.icon, a.summary, a.owner_user_id, a.updated_at,
       owner.login AS owner_login, owner.display_name AS owner_display_name,
       gh.base_url AS repo_base_url, a.repo_org, a.repo_name,
       latest.release_no AS latest_release_no`;

/**
 * GET /api/dashboard 的读口本体（§4.3）。
 * 一次请求四条读：①摘要计数 ②已批准发布的项目数 ③过滤+排序+分页后的卡片 ④最近批准发布。
 * 卡片按 kind 分组返回（分组只覆盖**本页** items——分页作用在过滤+排序后的扁平全序上，
 * `pagination.total` 是过滤集总数，摘要计数不受过滤影响）。
 */
export async function getDashboard({
  pool, kind, owner, q, sort, page, page_size,
  recent_limit = RECENT_RELEASES_LIMIT,
} = {}) {
  assertFilters({ kind, sort });
  const keyword = typeof q === 'string' && q.trim() !== '' ? q.trim() : null;
  // `owner` 过滤参数是**用户 UUID（`owner_user_id`），不是 login**（§4.3 的属主过滤按用户 id 比较；
  // PR #1386 评审：`?owner=alice` 过去会把非 UUID 串直送 uuid 列 ⇒ PG 22P02 ⇒ 500）。
  // 小写归一后过 `UUID_RE` 形状；不合 ⇒ 400 `details.field=owner`（报错前零 pool 调用）。
  let ownerFilter = typeof owner === 'string' && owner.trim() !== '' ? owner.trim() : null;
  if (ownerFilter !== null) {
    ownerFilter = ownerFilter.toLowerCase();
    if (!UUID_RE.test(ownerFilter)) {
      throw new DashboardError('validation_failed', 'owner 必须是用户 UUID（owner_user_id，不是 login）', {
        details: { field: 'owner' },
        en: 'owner must be a user uuid (owner_user_id), not a login',
      });
    }
  }

  // ── 过滤集（卡片查询与 total 共用同一条 WHERE 与同一组参数）──
  const where = [PUBLIC_WHERE];
  const params = [];
  if (kind) { params.push(kind); where.push(`a.kind = $${params.length}`); }
  if (ownerFilter) { params.push(ownerFilter); where.push(`a.owner_user_id = $${params.length}`); }
  if (keyword) {
    params.push(likePattern(keyword));
    const p = `$${params.length}`;
    where.push(`(a.display_name ILIKE ${p} OR COALESCE(a.summary, '') ILIKE ${p})`);
  }
  const whereSql = where.join(' AND ');
  // 稳定全序：updated_at DESC（缺省）/ name ASC（display_name，按字节序避免 locale 折叠歧义），id 兜底。
  const orderSql = sort === 'name' ? 'a.display_name COLLATE "C" ASC, a.id ASC' : 'a.updated_at DESC, a.id DESC';
  const safePage = parsePageNumber(page);
  const safePageSize = parsePageSize(page_size);

  const [summaryRes, totalRes, releasedRes, itemsRes, recentRes] = await Promise.all([
    pool.query(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE a.kind = 'idea')::int AS idea_count,
              count(*) FILTER (WHERE a.kind = 'project')::int AS project_count
         FROM applications a
        WHERE ${PUBLIC_WHERE}`,
    ),
    // 过滤集总数：与列表**同 WHERE 同参数**的独立计数（§1.3：total 不靠 rowCount 猜）。
    pool.query(`SELECT count(*)::int AS total FROM applications a WHERE ${whereSql}`, params),
    // 「已批准发布的项目数」（§4.3 的可选摘要项）：按应用去重，一个应用多条发布只数一次。
    pool.query(
      `SELECT count(DISTINCT ar.application_id)::int AS released_project_count
         FROM application_releases ar
         JOIN applications a ON a.id = ar.application_id
        WHERE ar.status = 'approved' AND a.kind = 'project' AND a.status <> 'archived'`,
    ),
    pool.query(
      `SELECT ${CARD_COLUMNS}
         FROM applications a
         LEFT JOIN users owner ON owner.id = a.owner_user_id
         LEFT JOIN git_hosts gh ON gh.name = a.repo_host
         LEFT JOIN LATERAL (
           SELECT release_no FROM application_releases r
            WHERE r.application_id = a.id AND r.status = 'approved'
            ORDER BY r.release_no DESC NULLS LAST LIMIT 1
         ) latest ON TRUE
        WHERE ${whereSql}
        ORDER BY ${orderSql}
        LIMIT ${safePageSize} OFFSET ${(safePage - 1) * safePageSize}`,
      params,
    ),
    pool.query(
      `SELECT ar.id AS release_id, ar.release_no, ar.decided_at, ar.commit_sha,
              a.id AS application_id, a.display_name AS application_name
         FROM application_releases ar
         JOIN applications a ON a.id = ar.application_id
        WHERE ar.status = 'approved' AND ${PUBLIC_WHERE}
        ORDER BY ar.decided_at DESC NULLS LAST, ar.release_no DESC
        LIMIT ${Math.max(1, Math.min(Number(recent_limit) || RECENT_RELEASES_LIMIT, 50))}`,
    ),
  ]);

  const summaryRow = summaryRes.rows?.[0] ?? {};
  const groups = new Map(DASHBOARD_KINDS.map((k) => [k, []]));
  for (const row of itemsRes.rows ?? []) {
    if (!groups.has(row.kind)) groups.set(row.kind, []);
    groups.get(row.kind).push(cardDto(row));
  }
  const recentReleases = (recentRes.rows ?? []).map((row) => ({
    release_id: row.release_id,
    application_id: row.application_id,
    application_name: row.application_name,
    release_no: row.release_no,
    approved_at: row.decided_at ?? null,
    // 短 SHA：7 位（git 短 SHA 的站内惯例下限）；缺值 ⇒ null，不编。
    commit_short_sha: typeof row.commit_sha === 'string' ? row.commit_sha.slice(0, 7) : null,
  }));

  return {
    summary: {
      total: Number(summaryRow.total ?? 0),
      idea_count: Number(summaryRow.idea_count ?? 0),
      project_count: Number(summaryRow.project_count ?? 0),
      released_project_count: Number(releasedRes.rows?.[0]?.released_project_count ?? 0),
    },
    groups: DASHBOARD_KINDS.map((k) => ({ kind: k, items: groups.get(k) ?? [] })),
    pagination: paginationOf({
      page: safePage,
      pageSize: safePageSize,
      total: Number(totalRes.rows?.[0]?.total ?? 0),
    }),
    recent_releases: recentReleases,
    // §4.3 红线：这里**没有** rankings 段，将来也不加（分析功能另立页面，见设计原文）。
  };
}
