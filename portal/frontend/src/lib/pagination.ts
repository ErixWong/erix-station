// 页码式分页的通用 DTO 类型（issue #1213 / `docs/api/portal.md` §1.3 页码式子节）。
// 后端 `admin.js#paginationOf` 产出同一形状；后续改成页码式的列表端点直接复用这两个类型。

/** 分页元数据（服务端实际生效的 `page` / `page_size` 回显）。 */
export interface PaginationMeta {
  page: number;
  page_size: number;
  total: number;
  total_pages: number;
}

/** 分页列表响应：`items` 形状不变，分页元数据挂在 `pagination` 上（旧后端/部分桩缺该键）。 */
export interface PaginatedResponse<T> {
  items: T[];
  pagination?: Partial<PaginationMeta>;
}

/**
 * 只剩「真正的非负整数」才算有效（issue #1213 评审返修）：
 * `Number(null) === 0`、`Number('12') === 12`、`Number('') === 0` 都会把脏值伪装成合法数字
 * （`total_pages: null` 被当 0 ⇒ 隐藏所有翻页入口）。这里只认 typeof number 且 `Number.isInteger`。
 */
function validInt(raw: unknown): number | null {
  return typeof raw === 'number' && Number.isInteger(raw) ? raw : null;
}

/**
 * 响应里的 `pagination` 归一化（§1.3，issue #1213）：缺键 / 旧后端 / 脏值 ⇒ 用本轮请求值与条目数兜底，
 * 不留 0 页（与 AdminAuditView 的 applyPagination 同口径，抽出来免得每个页面各写一遍）。
 *
 * `total_pages` 必须与 `total` / `page_size` 自洽（`total===0 ⇒ 0`，否则 `Math.ceil(total/page_size)`）：
 * 自相矛盾的元数据（例如 `total_pages: 0` 但 `total: 12`）一律按有效值重算，不照抄。
 */
export function normalizePagination(
  raw: unknown,
  fallback: { page: number; pageSize: number; itemCount: number },
): PaginationMeta {
  const p = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const totalRaw = validInt(p.total);
  const total = totalRaw !== null && totalRaw >= 0 ? totalRaw : fallback.itemCount;
  const pageRaw = validInt(p.page);
  const page = pageRaw !== null && pageRaw >= 1 ? pageRaw : fallback.page;
  const sizeRaw = validInt(p.page_size);
  const pageSize = sizeRaw !== null && sizeRaw >= 1 ? sizeRaw : fallback.pageSize;
  const expectedPages = total === 0 ? 0 : Math.ceil(total / pageSize);
  const pagesRaw = validInt(p.total_pages);
  const totalPages = pagesRaw !== null && pagesRaw >= 0 && pagesRaw === expectedPages
    ? pagesRaw
    : expectedPages;
  return { page, page_size: pageSize, total, total_pages: totalPages };
}

/**
 * 旧后端 / 旧桩的「全量列表」形状（只有 `dirs`、没有 `items`/`pagination`）的分页元数据
 * （issue #1213 评审返修）：前端一次就拿到了**全量**，所以只能是**单页**——
 * `page: 1`、`page_size: max(itemCount, 1)`、`total: itemCount`、`total_pages: itemCount === 0 ? 0 : 1`。
 * 若仍按请求的 `page_size=10` 推导 `total_pages`，目录 >10 时会显示多页页码条，而翻页拿回来
 * 的还是同一份全量列表（页码条骗人）。
 */
export function legacySinglePageMeta(itemCount: number): PaginationMeta {
  const count = itemCount > 0 ? itemCount : 0;
  return {
    page: 1,
    page_size: Math.max(count, 1),
    total: count,
    total_pages: count === 0 ? 0 : 1,
  };
}

/**
 * 越界页判据（issue #1213 评审返修）：数据缩水后服务端按契约回空 `items` + 更小的 `total_pages`，
 * 但请求里的 `page` 被原样回显 ⇒ `page > total_pages` 且 `total > 0`。
 * 返回应当夹回的页码（= `total_pages`），否则 `null`。四视图共用这一个判据，口径只有一份。
 */
export function clampPageOf(p: PaginationMeta): number | null {
  return p.total > 0 && p.total_pages >= 1 && p.page > p.total_pages ? p.total_pages : null;
}
