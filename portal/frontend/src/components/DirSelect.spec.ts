// DirSelect 单测（issue #84 P5.4）：目录下拉数据源（store.applications）、●N 运行态徽标
//（N=running+queued，0 不显）、末项「＋ 新建应用」、切换 selectApplication。
// store 状态直填、fetch 桩掉（不碰真实后端）。事件消费侧（new-application/refresh）在 SidebarPanel.spec 覆盖。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import DirSelect from './DirSelect.vue';
import { useWorkbenchStore } from '../stores/workbench';
import { i18n, setLocale } from '../i18n';

// selectApplication 会触发 loadSessions：桩掉 fetch（不碰真实后端）。
beforeEach(() => {
  // issue #101 P2：装配真实 i18n 单例，每例重置为 zh-CN。
  localStorage.clear();
  setLocale('zh-CN');
  setActivePinia(createPinia());
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{"items":[]}', { status: 200 })));
});

function setup(applications: { name: string; cwd: string; running_count: number; queued_count: number }[]) {
  const store = useWorkbenchStore();
  store.applications = applications;
  store.applicationCwd = applications[0]?.cwd ?? null;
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

  it('切换选项 → store.selectApplication（cwd 切换，会话列表按新 cwd 重载）', async () => {
    const { store, wrapper } = setup([
      { name: 'a', cwd: '~/projects/a', running_count: 0, queued_count: 0 },
      { name: 'b', cwd: '~/projects/b', running_count: 0, queued_count: 0 },
    ]);
    await wrapper.get('select').setValue('~/projects/b');
    expect(store.applicationCwd).toBe('~/projects/b');
    const called = vi.mocked(fetch).mock.calls.some(([u]) => String(u).startsWith('/api/sessions?cwd='));
    expect(called).toBe(true);
  });

  it('选中「＋ 新建应用」→ 下拉弹回当前选中，不产生 cwd 切换', async () => {
    const { store, wrapper } = setup([
      { name: 'a', cwd: '~/projects/a', running_count: 0, queued_count: 0 },
    ]);
    const select = wrapper.get('select');
    await select.setValue('__new__');
    expect(store.applicationCwd).toBe('~/projects/a'); // 未切目录（表单流程由 SidebarPanel 承接）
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
// issue #1240：目录下拉一次取全（page_size=100，不挂分页条；>100 才提示）
// ---------------------------------------------------------------------------
describe('DirSelect · issue #1240 目录一次取全', () => {
  const mkApplications = (n: number) => Array.from({ length: n }, (_, i) => ({
    name: `d${i + 1}`,
    cwd: `~/projects/d${i + 1}`,
    running_count: 0,
    queued_count: 0,
  }));

  /** 目录桩：按 page/page_size 切片并记下 /api/dirs URL。 */
  function stubApplications(list: ReturnType<typeof mkApplications>) {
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
      return new Response(JSON.stringify({
        items,
        pagination: { page, page_size: size, total: list.length, total_pages: Math.ceil(list.length / size) },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }));
    return urls;
  }

  it('首请求 page=1&page_size=100；不渲染 dirs-pagination；≤100 无提示行', async () => {
    const urls = stubApplications(mkApplications(12));
    const store = useWorkbenchStore();
    const wrapper = mount(DirSelect, { props: {}, global: { plugins: [i18n] } });
    await store.initWorkspace();
    await flushPromises();
    const first = new URL(urls.filter((u) => u.startsWith('/api/dirs'))[0]!, 'http://x').searchParams;
    expect(first.get('page')).toBe('1');
    expect(first.get('page_size')).toBe('100');
    expect(wrapper.find('[data-test="dirs-pagination"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="dirs-overflow-hint"]').exists()).toBe(false);
    expect(store.applications).toHaveLength(12);
    expect(wrapper.get('#dirSel').findAll('option')).toHaveLength(13); // 12 目录 + ＋新建应用
  });

  it('目录数 > 100：只列前 100 并出现提示行「共 120 个目录，仅列前 100」', async () => {
    stubApplications(mkApplications(120));
    const store = useWorkbenchStore();
    const wrapper = mount(DirSelect, { props: {}, global: { plugins: [i18n] } });
    await store.initWorkspace();
    await flushPromises();
    expect(store.applications).toHaveLength(100);
    expect(wrapper.get('[data-test="dirs-overflow-hint"]').text()).toBe('共 120 个目录，仅列前 100');
    expect(wrapper.find('[data-test="dirs-pagination"]').exists()).toBe(false);
    expect(wrapper.get('#dirSel').findAll('option')).toHaveLength(101); // 前 100 + ＋新建应用
  });
});
