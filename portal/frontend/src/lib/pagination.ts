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
