// DirSelect 单测（issue #84 P5.4）：目录下拉数据源（store.dirs）、●N 运行态徽标
//（N=running+queued，0 不显）、末项「＋ 新建应用」、切换 selectDir。
// store 状态直填、fetch 桩掉（不碰真实后端）。事件消费侧（new-dir/refresh）在 SidebarPanel.spec 覆盖。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import DirSelect from './DirSelect.vue';
import { useWorkbenchStore } from '../stores/workbench';
import { i18n, setLocale } from '../i18n';

// selectDir 会触发 loadSessions：桩掉 fetch（不碰真实后端）。
beforeEach(() => {
  // issue #101 P2：装配真实 i18n 单例，每例重置为 zh-CN。
  localStorage.clear();
  setLocale('zh-CN');
  setActivePinia(createPinia());
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{"items":[]}', { status: 200 })));
});

function setup(dirs: { name: string; cwd: string; running_count: number; queued_count: number }[]) {
  const store = useWorkbenchStore();
  store.dirs = dirs;
  store.dirCwd = dirs[0]?.cwd ?? null;
  const wrapper = mount(DirSelect, { props: {}, global: { plugins: [i18n] } });
  return { store, wrapper };
}

describe('DirSelect（目录下拉）', () => {
  it('选项 = 目录名 + ●N 徽标（N=running+queued；0 不显示徽标）+ 末项「＋ 新建应用」', () => {
    const { wrapper } = setup([
      { name: 'llm-smoke', cwd: '~/projects/llm-smoke', running_count: 1, queued_count: 1 },
      { name: 'idle', cwd: '~/projects/idle', running_count: 0, queued_count: 0 },
    ]);
    const options = wrapper.findAll('option');
    expect(options.map((o) => o.text())).toEqual(['llm-smoke ●2', 'idle', '＋ 新建应用']);
    expect(options[0].attributes('value')).toBe('~/projects/llm-smoke');
  });

  it('切换选项 → store.selectDir（cwd 切换，会话列表按新 cwd 重载）', async () => {
    const { store, wrapper } = setup([
      { name: 'a', cwd: '~/projects/a', running_count: 0, queued_count: 0 },
      { name: 'b', cwd: '~/projects/b', running_count: 0, queued_count: 0 },
    ]);
    await wrapper.get('select').setValue('~/projects/b');
    expect(store.dirCwd).toBe('~/projects/b');
    const called = vi.mocked(fetch).mock.calls.some(([u]) => String(u).startsWith('/api/sessions?cwd='));
    expect(called).toBe(true);
  });

  it('选中「＋ 新建应用」→ 下拉弹回当前选中，不产生 cwd 切换', async () => {
    const { store, wrapper } = setup([
      { name: 'a', cwd: '~/projects/a', running_count: 0, queued_count: 0 },
    ]);
    const select = wrapper.get('select');
    await select.setValue('__new__');
    expect(store.dirCwd).toBe('~/projects/a'); // 未切目录（表单流程由 SidebarPanel 承接）
    expect(select.element.value).toBe('~/projects/a'); // 弹回
  });

  it('无目录：显示「（无应用）」占位选项，且「＋ 新建应用」仍可选', async () => {
    const { wrapper } = setup([]);
    await wrapper.vm.$nextTick();
    expect(wrapper.findAll('option')[0]?.text()).toBe('（无应用）');
    // issue #332：这里原先还钉「平台管理员 ⇒ 该选项 disabled」。入口拦截后没有工位的平台管理员
    // 进不到工作台，`store.newDirDisabled` 已拆除 ⇒ 这里改钉「选项恒可用」，防它被顺手加回来。
    const opt = wrapper.findAll('option').find((o) => o.text() === '＋ 新建应用');
    expect(opt?.attributes('disabled')).toBeUndefined();
  });

  // issue #112：控件收敛——32px 高 / 7px 圆角 / 12px 字号（label 11px）。
  it('控件规格（issue #112）：select 与 ↻ 均 32px 高 / 7px 圆角 / 12px 字号，label 11px', () => {
    const { wrapper } = setup([{ name: 'a', cwd: '~/projects/a', running_count: 0, queued_count: 0 }]);
    const select = wrapper.get('select');
    expect(select.classes()).toContain('h-8');
    expect(select.classes()).toContain('rounded-[7px]');
    expect(select.classes()).toContain('text-[12px]');
    const refresh = wrapper.get('button[title="刷新应用列表与文件树"]');
    expect(refresh.classes()).toContain('h-8');
    expect(refresh.classes()).toContain('rounded-[7px]');
    expect(refresh.classes()).toContain('text-[12px]');
    expect(wrapper.get('label[for="dirSel"]').classes()).toContain('text-[11px]');
  });
});

// ---------------------------------------------------------------------------
// issue #1213 分页切片三：目录下拉页码式分页（`/api/dirs?page=&page_size=`）
// ---------------------------------------------------------------------------
describe('DirSelect · issue #1213 目录分页', () => {
  const DIRS = Array.from({ length: 12 }, (_, i) => ({
    name: `d${i + 1}`,
    cwd: `~/projects/d${i + 1}`,
    running_count: 0,
    queued_count: 0,
  }));

  /** 分页桩：按 `page`/`page_size` 真的切片，并记下收到的每一个 /api/dirs URL。 */
  function stubPagedDirs(list = DIRS) {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      urls.push(url);
      if (!url.startsWith('/api/dirs')) {
        return new Response('{"items":[]}', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      const p = new URL(url, 'http://x').searchParams;
      const page = Number(p.get('page'));
      const size = Number(p.get('page_size'));
      const items = list.slice((page - 1) * size, page * size);
      const body = {
        items,
        pagination: { page, page_size: size, total: list.length, total_pages: Math.ceil(list.length / size) },
      };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    return urls;
  }

  const dirUrls = (urls: string[]) => urls.filter((u) => u.startsWith('/api/dirs'));
  /** 只看目录下拉自己的 option（页码条里的「每页 N 条」select 也有 option）。 */
  const dirOptions = (wrapper: ReturnType<typeof mount>) => wrapper.get('#dirSel').findAll('option');

  it('首请求 page=1&page_size=10；点第 2 页带 page=2；切 page_size 回第 1 页', async () => {
    const urls = stubPagedDirs();
    const store = useWorkbenchStore();
    const wrapper = mount(DirSelect, { props: {}, global: { plugins: [i18n] } });
    await store.initWorkspace();
    await flushPromises();

    const first = new URL(dirUrls(urls)[0]!, 'http://x').searchParams;
    expect(first.get('page')).toBe('1');
    expect(first.get('page_size')).toBe('10');

    // 多于一页 ⇒ 页码条出现；下拉只列当前页 10 条 + 末项「＋ 新建应用」。
    expect(wrapper.find('[data-test="dirs-pagination"]').exists()).toBe(true);
    expect(dirOptions(wrapper)).toHaveLength(11);

    await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
    await flushPromises();
    const second = new URL(dirUrls(urls)[1]!, 'http://x').searchParams;
    expect(second.get('page')).toBe('2');
    expect(second.get('page_size')).toBe('10');
    expect(store.dirs.map((d) => d.name)).toEqual(['d11', 'd12']);

    await wrapper.get('[data-test="pagination-size"]').setValue('20');
    await flushPromises();
    const third = new URL(dirUrls(urls)[2]!, 'http://x').searchParams;
    expect(third.get('page')).toBe('1'); // 切条数 ⇒ 页码归 1
    expect(third.get('page_size')).toBe('20');
    expect(dirUrls(urls)).toHaveLength(3); // Pagination 的双事件不会多发一次
    expect(store.dirs.map((d) => d.name)).toHaveLength(12);
    // 12 条 ≤ 20 ⇒ 只剩一页，页码条隐去。
    expect(wrapper.find('[data-test="dirs-pagination"]').exists()).toBe(false);
  });

  it('选中目录不在当前页时仍出现在选项里且保持选中（翻到第 2 页不丢选中）', async () => {
    stubPagedDirs();
    const store = useWorkbenchStore();
    const wrapper = mount(DirSelect, { props: {}, global: { plugins: [i18n] } });
    await store.initWorkspace();
    await flushPromises();
    expect(store.dirCwd).toBe('~/projects/d1');

    await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
    await flushPromises();
    expect(store.dirs.map((d) => d.name)).toEqual(['d11', 'd12']); // 当前页不含 d1

    const options = dirOptions(wrapper);
    const values = options.map((o) => o.attributes('value'));
    expect(values).toContain('~/projects/d1'); // 选中项被并到选项里
    expect(options.map((o) => o.text())).toEqual(['d1', 'd11', 'd12', '＋ 新建应用']);
    const selectEl = wrapper.get('select').element as HTMLSelectElement;
    expect(selectEl.value).toBe('~/projects/d1'); // 保持选中
    expect(store.dirCwd).toBe('~/projects/d1'); // 未被翻页改掉
  });

  it('单页时不显示页码条（total ≤ page_size）', async () => {
    stubPagedDirs(DIRS.slice(0, 3));
    const store = useWorkbenchStore();
    const wrapper = mount(DirSelect, { props: {}, global: { plugins: [i18n] } });
    await store.initWorkspace();
    await flushPromises();
    expect(store.dirsTotal).toBe(3);
    expect(wrapper.find('[data-test="dirs-pagination"]').exists()).toBe(false);
    expect(dirOptions(wrapper)).toHaveLength(4); // 3 目录 + ＋ 新建应用
  });

  // issue #1213 评审返修：旧后端只回 `{ dirs }` ⇒ 全量单页，15 个目录也不得出现页码条。
  it('旧 `{dirs}` 形状 15 个目录：全量渲染、页码条不出现（不按请求的 page_size=10 造多页）', async () => {
    const many = Array.from({ length: 15 }, (_, i) => ({
      name: `d${i + 1}`, cwd: `~/projects/d${i + 1}`, running_count: 0, queued_count: 0,
    }));
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('/api/dirs')) {
        return new Response(JSON.stringify({ dirs: many }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{"items":[]}', { status: 200 });
    }));
    const store = useWorkbenchStore();
    const wrapper = mount(DirSelect, { props: {}, global: { plugins: [i18n] } });
    await store.initWorkspace();
    await flushPromises();
    expect(store.dirs).toHaveLength(15);
    expect(store.dirsTotalPages).toBe(1);
    expect(wrapper.find('[data-test="dirs-pagination"]').exists()).toBe(false);
    expect(dirOptions(wrapper)).toHaveLength(16); // 15 目录 + ＋ 新建应用（不重复）
  });
});
