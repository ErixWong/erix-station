// Pagination 单测（issue #1213）：通用页码分页组件。
// 判据：窗口 ±4（只显示当前页前后各 4 个）+ 首尾页始终显示 + 缺口 `…`（不重复、不连环）；
// 第 1 页禁用上一页、末页禁用下一页、loading 全禁用；当前页高亮 + aria-current="page"；
// 点页码/上下页 emit update:page；切每页条数**同时** emit update:pageSize 与 update:page(1)；
// loading 时点击一律不 emit；稳定 data-test 钩子。
//
// ⚠ 事件**不用** test-utils 的 `emitted()`（仓库红线，issue #496：它靠 Vue devtools hook，
// `NODE_ENV=production` 下恒空 ⇒ 假红）。改用「父级回调」观测：`onUpdate:page` / `onUpdate:pageSize`
// 作为 props 传进来（与 @update:page / @update:page-size 两条事件同名）。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import Pagination from './Pagination.vue';
import { i18n, setLocale } from '../i18n';

type Props = {
  page: number;
  page_size: number;
  total: number;
  total_pages: number;
  pageSizeOptions?: number[];
  loading?: boolean;
  compact?: boolean;
  objectLabel?: string;
  'onUpdate:page'?: (n: number) => void;
  'onUpdate:pageSize'?: (n: number) => void;
};

function mountPagination(props: Partial<Props> & Pick<Props, 'page' | 'total_pages'>) {
  const onPage = vi.fn();
  const onPageSize = vi.fn();
  const wrapper = mount(Pagination, {
    props: {
      page_size: 10,
      total: 0,
      ...props,
      'onUpdate:page': onPage,
      'onUpdate:pageSize': onPageSize,
    },
    global: { plugins: [i18n] },
  });
  return { wrapper, onPage, onPageSize };
}

/** 渲染出来的数字页（按 DOM 顺序）。 */
function pageNumbers(wrapper: ReturnType<typeof mountPagination>['wrapper']): number[] {
  return wrapper
    .findAll('[data-test^="pagination-page-"]')
    .map((node) => Number(node.text()));
}

/** 渲染出来的省略号个数。 */
function ellipsisCount(wrapper: ReturnType<typeof mountPagination>['wrapper']): number {
  return wrapper.findAll('[data-test^="pagination-ellipsis-"]').length;
}

describe('Pagination（通用页码分页）', () => {
  beforeEach(() => {
    // 断言里的中文文案是 zh-CN 口径（测试环境默认 locale 可能被上一趟/浏览器语言带成 en）。
    setLocale('zh-CN');
  });

  it('窗口 ±4：page=10 / total_pages=20 ⇒ 显示 1, …, 6..14, …, 20（首尾 + 当前 ±4）', () => {
    const { wrapper } = mountPagination({ page: 10, total_pages: 20, total: 200 });
    expect(pageNumbers(wrapper)).toEqual([1, 6, 7, 8, 9, 10, 11, 12, 13, 14, 20]);
    expect(ellipsisCount(wrapper)).toBe(2);
    // 窗口内最多 9 个连续数字页：6..14 正好 9 个。
    const windowed = pageNumbers(wrapper).filter((n) => n !== 1 && n !== 20);
    expect(windowed).toEqual([6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(windowed.length).toBe(9);
  });

  it('窗口 ±4 的边界（变异取证：改成 ±1 时下面的集合会变）', () => {
    // page=5 / total_pages=20：当前 ±4 = 1..9 ⇒ 首页 1 已在窗口里 ⇒ 只剩尾部一个 `…`。
    const a = mountPagination({ page: 5, total_pages: 20, total: 200 });
    expect(pageNumbers(a.wrapper)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 20]);
    expect(ellipsisCount(a.wrapper)).toBe(1);

    // page=6 / total_pages=20：当前 ±4 = 2..10 ⇒ 头部 1 与 2 之间有一个 `…`。
    const b = mountPagination({ page: 6, total_pages: 20, total: 200 });
    expect(pageNumbers(b.wrapper)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 20]);
    expect(ellipsisCount(b.wrapper)).toBe(1);
  });

  it('第 1 页与末页：禁用对应的上/下一页，且无多余省略号', () => {
    const first = mountPagination({ page: 1, total_pages: 20, total: 200, page_size: 10 });
    expect(first.wrapper.get('[data-test="pagination-prev"]').attributes('disabled')).toBeDefined();
    expect(first.wrapper.get('[data-test="pagination-next"]').attributes('disabled')).toBeUndefined();
    expect(pageNumbers(first.wrapper)).toEqual([1, 2, 3, 4, 5, 20]);
    expect(ellipsisCount(first.wrapper)).toBe(1);

    const last = mountPagination({ page: 20, total_pages: 20, total: 200 });
    expect(last.wrapper.get('[data-test="pagination-next"]').attributes('disabled')).toBeDefined();
    expect(last.wrapper.get('[data-test="pagination-prev"]').attributes('disabled')).toBeUndefined();
    expect(pageNumbers(last.wrapper)).toEqual([1, 16, 17, 18, 19, 20]);
    expect(ellipsisCount(last.wrapper)).toBe(1);
  });

  it('只有 1 页（total_pages=1）⇒ 只显示页码 1 且禁用，上下页都禁用', () => {
    const { wrapper, onPage } = mountPagination({ page: 1, total_pages: 1, total: 3 });
    expect(pageNumbers(wrapper)).toEqual([1]);
    expect(ellipsisCount(wrapper)).toBe(0);
    expect(wrapper.get('[data-test="pagination-page-1"]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-test="pagination-prev"]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-test="pagination-next"]').attributes('disabled')).toBeDefined();
    expect(onPage).not.toHaveBeenCalled();
  });

  it('total_pages=0（空结果）⇒ 不渲染任何数字页，上下页都禁用', () => {
    const { wrapper } = mountPagination({ page: 1, total_pages: 0, total: 0 });
    expect(pageNumbers(wrapper)).toEqual([]);
    expect(wrapper.get('[data-test="pagination-prev"]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-test="pagination-next"]').attributes('disabled')).toBeDefined();
  });

  it('当前页高亮并带 aria-current="page"，其它页没有', () => {
    const { wrapper } = mountPagination({ page: 3, total_pages: 5, total: 50 });
    const current = wrapper.get('[data-test="pagination-page-3"]');
    expect(current.attributes('aria-current')).toBe('page');
    expect(current.attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-test="pagination-page-2"]').attributes('aria-current')).toBeUndefined();
    expect(wrapper.get('[data-test="pagination-page-2"]').attributes('disabled')).toBeUndefined();
  });

  it('点页码 emit update:page；点上一页/下一页 emit 相邻页；点当前页不 emit', async () => {
    const { wrapper, onPage } = mountPagination({ page: 3, total_pages: 5, total: 50 });
    await wrapper.get('[data-test="pagination-page-5"]').trigger('click');
    expect(onPage).toHaveBeenLastCalledWith(5);
    await wrapper.get('[data-test="pagination-prev"]').trigger('click');
    expect(onPage).toHaveBeenLastCalledWith(2);
    await wrapper.get('[data-test="pagination-next"]').trigger('click');
    expect(onPage).toHaveBeenLastCalledWith(4);
    expect(onPage).toHaveBeenCalledTimes(3);
    // 当前页按钮禁用：点它不产生事件。
    await wrapper.get('[data-test="pagination-page-3"]').trigger('click');
    expect(onPage).toHaveBeenCalledTimes(3);
  });

  it('loading=true ⇒ 上下页、页码、下拉全禁用且点击不 emit', async () => {
    const { wrapper, onPage, onPageSize } = mountPagination({
      page: 3, total_pages: 5, total: 50, loading: true,
    });
    expect(wrapper.get('[data-test="pagination-prev"]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-test="pagination-next"]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-test="pagination-page-4"]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-test="pagination-size"]').attributes('disabled')).toBeDefined();
    await wrapper.get('[data-test="pagination-next"]').trigger('click');
    await wrapper.get('[data-test="pagination-page-4"]').trigger('click');
    await wrapper.get('[data-test="pagination-size"]').setValue('20');
    expect(onPage).not.toHaveBeenCalled();
    expect(onPageSize).not.toHaveBeenCalled();
    // loading 回 false 后又能点（反向护栏：别把按钮永久焊死）。
    await wrapper.setProps({ loading: false });
    await wrapper.get('[data-test="pagination-next"]').trigger('click');
    expect(onPage).toHaveBeenLastCalledWith(4);
  });

  it('「每页 N 条」下拉：选项来自 pageSizeOptions（默认 10/20/50/100）；切条数同时 emit pageSize 与 page=1', async () => {
    const { wrapper, onPage, onPageSize } = mountPagination({
      page: 3, total_pages: 5, total: 50, page_size: 10,
    });
    const select = wrapper.get('[data-test="pagination-size"]');
    const options = select.findAll('option').map((o) => o.attributes('value'));
    expect(options).toEqual(['10', '20', '50', '100']);

    await select.setValue('20');
    expect(onPageSize).toHaveBeenCalledWith(20);
    expect(onPage).toHaveBeenCalledWith(1);
    // 两个事件都发（口径：绝不让调用方拿到「新 page_size 配旧页码」的组合）。
    expect(onPageSize).toHaveBeenCalledTimes(1);
    expect(onPage).toHaveBeenCalledTimes(1);
  });

  it('自定义 pageSizeOptions；当前 page_size 不在选项里时也能显示出来', () => {
    const { wrapper } = mountPagination({
      page: 1, total_pages: 2, total: 15, page_size: 7, pageSizeOptions: [10, 20],
    });
    const options = wrapper.get('[data-test="pagination-size"]').findAll('option')
      .map((o) => o.attributes('value'));
    expect(options).toEqual(['7', '10', '20']);
    expect((wrapper.get('[data-test="pagination-size"]').element as HTMLSelectElement).value).toBe('7');
  });

  it('摘要文案走 i18n：中文「共 N 条 · 第 X / Y 页」，切 en 后是英文', async () => {
    const { wrapper } = mountPagination({ page: 2, total_pages: 14, total: 137 });
    expect(wrapper.get('[data-test="pagination-summary"]').text()).toBe('共 137 条 · 第 2 / 14 页');

    setLocale('en');
    await wrapper.vm.$nextTick();
    expect(wrapper.get('[data-test="pagination-summary"]').text()).toBe('137 total · page 2 of 14');
    setLocale('zh-CN');
    await wrapper.vm.$nextTick();
  });

  it('稳定 data-test 钩子：pagination / prev / next / page-n / ellipsis-i / size / summary', () => {
    const { wrapper } = mountPagination({ page: 10, total_pages: 20, total: 200 });
    for (const id of ['pagination', 'pagination-prev', 'pagination-next', 'pagination-size',
      'pagination-summary', 'pagination-page-1', 'pagination-page-10', 'pagination-page-20',
      'pagination-ellipsis-1', 'pagination-ellipsis-11']) {
      expect(wrapper.find(`[data-test="${id}"]`).exists(), `${id} 必须存在`).toBe(true);
    }
    // 省略号 index = 它在通道序列里的 0 起位置（与页码按钮混排）：
    // 1 …(1) 6 7 8 9 10 11 12 13 14 …(11) 20。
    const sequence = wrapper.findAll('[data-test^="pagination-page-"], [data-test^="pagination-ellipsis-"]')
      .map((n) => n.text());
    expect(sequence).toEqual(['1', '…', '6', '7', '8', '9', '10', '11', '12', '13', '14', '…', '20']);
  });

  it('越界页（page > total_pages）点「上一页」落回末页，不是无反应', async () => {
    const { wrapper, onPage } = mountPagination({ page: 9, total_pages: 3, total: 25 });
    const prev = wrapper.get('[data-test="pagination-prev"]');
    expect(prev.attributes('disabled')).toBeUndefined();
    await prev.trigger('click');
    expect(onPage).toHaveBeenLastCalledWith(3);
  });

  it('调用方传的 data-test 覆盖根钩子（其余钩子不受影响）', () => {
    const wrapper = mount(Pagination, {
      props: { page: 1, page_size: 10, total: 10, total_pages: 1 },
      attrs: { 'data-test': 'users-pagination' },
      global: { plugins: [i18n] },
    });
    expect(wrapper.attributes('data-test')).toBe('users-pagination');
    expect(wrapper.find('[data-test="pagination-prev"]').exists()).toBe(true);
  });

  // issue #1240：窄档（compact）——不渲染页长下拉，摘要写对象名，页长取调用方给定值。
  it('窄档：不渲染 pagination-size；摘要「会话 共 N 条 · 第 X / Y 页」；页长取调用方给定值', () => {
    const { wrapper } = mountPagination({
      page: 2, total_pages: 5, total: 44, page_size: 10, compact: true, objectLabel: '会话',
    });
    expect(wrapper.find('[data-test="pagination-size"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="pagination-summary"]').text()).toBe('会话 共 44 条 · 第 2 / 5 页');
    expect(pageNumbers(wrapper)).toEqual([1, 2, 3, 4, 5]);
    // 其余稳定钩子仍在
    expect(wrapper.find('[data-test="pagination-prev"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="pagination-next"]').exists()).toBe(true);
  });

  it('宽档（缺省 compact）：仍渲染 pagination-size 且摘要不带对象名', () => {
    const { wrapper } = mountPagination({ page: 1, total_pages: 2, total: 12 });
    expect(wrapper.find('[data-test="pagination-size"]').exists()).toBe(true);
    expect(wrapper.get('[data-test="pagination-summary"]').text()).toBe('共 12 条 · 第 1 / 2 页');
  });
});
