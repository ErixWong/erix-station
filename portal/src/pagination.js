// 页码式分页的共享 helpers（issue #1213 / `docs/api/portal.md` §1.3 页码式子节）。
//
// 为什么单独一份：管理台的表格类列表（`/api/admin/users`、`/api/admin/audit`、
// `/api/admin/macro-runs`、`/api/admin/fdes/:fdeName/sessions`、`/api/admin/macro-templates`）
// 全部走同一套口径 —— `page` 从 1 开始、`page_size` 默认 10/上限 100、响应挂
// `{ page, page_size, total, total_pages }`。口径只此一份，避免每个端点各写一遍然后漂。
// 行为与它最初在 `admin.js` 里的版本逐字一致（`admin.js` 仍 re-export 这三个名字）。

/** 每页条数的默认值与上限（§1.3 页码式：默认 10、上限 100）。 */
export const DEFAULT_PAGE_SIZE = 10;
export const MAX_PAGE_SIZE = 100;

/**
 * 页码式分页的 `page` 解析（§1.3）：
 * 从 1 开始；非数字 / 非有限 / <1 ⇒ 回落 1。小数向下取整（`2.7` ⇒ 2）。
 */
export function parsePageNumber(value) {
  const n = Math.floor(Number(value));
  return (!Number.isFinite(n) || n < 1) ? 1 : n;
}

/**
 * 页码式分页的 `page_size` 解析（§1.3）：缺省 / 非法（非数字、<1）⇒ 默认值；超上限 ⇒ 夹到上限。
 * ⚠ 不用 `Math.max(1, …)`：那会把 `page_size=-1` 夹成 1（请求方给了越界值却拿到「每页一条」）。
 */
export function parsePageSize(value, { defaultSize = DEFAULT_PAGE_SIZE, maxSize = MAX_PAGE_SIZE } = {}) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return defaultSize;
  return Math.min(n, maxSize);
}

/**
 * 通用分页 DTO（§1.3 页码式）：`{ page, page_size, total, total_pages }`。
 * `total_pages = ceil(total / page_size)`（`total === 0` ⇒ 0）；`page` 原样回显**生效值**
 *（越界页不夹回来——调用方要能看出自己要的页超了范围）。
 */
export function paginationOf({ page, pageSize, total }) {
  const safeTotal = Number(total) || 0;
  return {
    page,
    page_size: pageSize,
    total: safeTotal,
    total_pages: safeTotal === 0 ? 0 : Math.ceil(safeTotal / pageSize),
  };
}
