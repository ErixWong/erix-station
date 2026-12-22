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
 * 响应里的 `pagination` 归一化（§1.3，issue #1213）：缺键 / 旧后端 / 脏值 ⇒ 用本轮请求值与条目数兜底，
 * 不留 0 页（与 AdminAuditView 的 applyPagination 同口径，抽出来免得每个页面各写一遍）。
 */
export function normalizePagination(
  raw: unknown,
  fallback: { page: number; pageSize: number; itemCount: number },
): PaginationMeta {
  const p = (raw !== null && typeof raw === 'object' ? raw : {}) as Partial<PaginationMeta>;
  const totalRaw = Number(p.total);
  const total = Number.isFinite(totalRaw) && totalRaw >= 0 ? totalRaw : fallback.itemCount;
  const pageRaw = Number(p.page);
  const sizeRaw = Number(p.page_size);
  const pagesRaw = Number(p.total_pages);
  const page = Number.isFinite(pageRaw) && pageRaw >= 1 ? pageRaw : fallback.page;
  const pageSize = Number.isFinite(sizeRaw) && sizeRaw >= 1 ? sizeRaw : fallback.pageSize;
  const totalPages = Number.isFinite(pagesRaw) ? pagesRaw : Math.ceil(total / pageSize);
  return { page, page_size: pageSize, total, total_pages: totalPages };
}
