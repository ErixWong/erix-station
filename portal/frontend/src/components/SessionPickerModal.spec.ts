// SessionPickerModal 单测（issue #94，评审裁决瘦身版）：dialog 语义与焦点管理、结果行渲染、
// 键盘导航（↑↓/Enter/Esc）、范围切换、三态（加载中/无结果/失败保留旧列表+重试）、
// 单次全量（limit=100）、绝对本地时间、移动端全屏层与滚动锁定。
// 事件断言用父级 onSelect/onClose 回调（emitted() 对本环境 script-setup 组件不记录，仓库先例亦不用）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import SessionPickerModal from './SessionPickerModal.vue';
import { i18n, setLocale } from '../i18n';

interface BodyItem {
  id: string;
  title?: string;
  cwd?: string;
  updated_at?: string;
  active_run_id?: string | null;
  origin?: string | null;
}

const T0 = '2026-09-20T08:00:00.000Z';
const ITEMS: BodyItem[] = [
  { id: 's1', title: '部署脚本', cwd: '~/projects/demo', updated_at: T0, active_run_id: null },
  { id: 's2', title: '数据库迁移', cwd: '~/projects/other', updated_at: T0, active_run_id: 'r1' },
];

function okBody(items: BodyItem[] = ITEMS, nextCursor: string | null = null) {
  return new Response(JSON.stringify({ items, next_cursor: nextCursor }), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  });
}

/** 真实推进 macrotask（jsdom Response.json）后再冲刷微任务。 */
const tick = async (ms = 30) => {
  await new Promise((r) => setTimeout(r, ms));
  await flushPromises();
};

function mountModal(
  props: { scope?: 'cwd' | 'all'; cwd?: string } = {},
  handlers: { onSelect?: (id: string) => void; onClose?: () => void } = {},
) {
  return mount(SessionPickerModal, {
    props: { scope: props.scope ?? 'cwd', cwd: props.cwd ?? '~/projects/demo', ...handlers },
    global: { plugins: [i18n] }, // issue #101 P2：装配真实 i18n 单例（组件内 useI18n()）
    attachTo: document.body, // 焦点断言需要真实挂载
  });
}

beforeEach(() => {
  // 每例重置语言为 zh-CN（既有中文断言逐字不变）。
  localStorage.clear();
  setLocale('zh-CN');
  vi.stubGlobal('fetch', vi.fn(async () => okBody()));
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  document.body.style.overflow = '';
});

describe('SessionPickerModal（issue #94 评审裁决瘦身版）', () => {
  it('dialog 语义：role=dialog + aria-modal + 「浏览会话」标签，打开焦点进 dialog 容器', async () => {
    const wrapper = mountModal();
    await tick();
    const dialog = wrapper.find('[role="dialog"]');
    expect(dialog.exists()).toBe(true);
    expect(dialog.attributes('aria-modal')).toBe('true');
    expect(dialog.attributes('aria-label')).toBe('浏览会话');
    expect(dialog.attributes('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(dialog.element);
    wrapper.unmount();
  });

  it('移动端全屏层：dialog 带 max-md 变体；打开锁背景滚动，卸载还原并归还焦点', async () => {
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();
    const wrapper = mountModal();
    await tick();
    const dialog = wrapper.find('[role="dialog"]');
    expect(dialog.classes().join(' ')).toContain('max-md:rounded-t-lg');
    expect(document.body.style.overflow).toBe('hidden');
    wrapper.unmount();
    expect(document.body.style.overflow).toBe('');
    expect(document.activeElement).toBe(trigger);
  });

  it('单次全量：首屏一次请求 limit=100，无 cursor/total；选项外层 ul 带 role=listbox', async () => {
    const fetchMock = vi.mocked(fetch);
    const wrapper = mountModal();
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetchMock.mock.calls[0][0]), 'http://x');
    expect(url.searchParams.get('limit')).toBe('100');
    expect(url.searchParams.get('cursor')).toBeNull();
    expect(url.searchParams.get('total')).toBeNull();
    const listbox = wrapper.find('ul[role="listbox"]');
    expect(listbox.exists()).toBe(true);
    expect(listbox.findAll('li[role="option"]')).toHaveLength(2);
    wrapper.unmount();
  });

  it('issue #1043：返回含宏会话（origin=macro:*）时过滤掉——列表只剩普通会话、宏会话 id 不出现', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okBody([
      { id: 's1', title: '部署脚本', cwd: '~/projects/demo', updated_at: T0 },
      { id: 's2', title: '数据库迁移', cwd: '~/projects/demo', updated_at: T0 },
      { id: 'mac-sess-9', title: 'mac-sess-9', cwd: '~/projects/demo', updated_at: T0, origin: 'macro:x' },
    ])));
    const wrapper = mountModal();
    await tick();
    expect(wrapper.findAll('li[role="option"]')).toHaveLength(2);
    expect(wrapper.text()).not.toContain('mac-sess-9');
    wrapper.unmount();
  });

  it('结果行：标题 + scope=all 必显目录短名 + 绝对本地时间（toLocaleString zh-CN）+ ●运行中徽标', async () => {
    const wrapper = mountModal({ scope: 'all' });
    await tick();
    const rows = wrapper.findAll('li[role="option"]');
    expect(rows).toHaveLength(2);
    expect(rows[0].text()).toContain('部署脚本');
    expect(rows[0].text()).toContain('demo'); // scope=all：目录短名必显
    expect(rows[0].text()).toContain(new Date(T0).toLocaleString('zh-CN')); // 绝对本地时间
    expect(rows[0].text()).not.toContain('刚刚'); // 相对时间已拆除
    expect(rows[1].text()).toContain('● 运行中'); // active_run_id 徽标
    // scope=cwd：行内不渲染目录短名
    const wrapperCwd = mountModal({ scope: 'cwd' });
    await tick();
    expect(wrapperCwd.find('li[role="option"]').text()).not.toContain('demo');
    wrapper.unmount();
    wrapperCwd.unmount();
  });

  it('键盘导航：↑↓ 高亮（aria-selected），Enter 进入选中项，Esc 关闭', async () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const wrapper = mountModal({}, { onSelect, onClose });
    await tick();
    const dialog = wrapper.find('[role="dialog"]');
    const rows = () => wrapper.findAll('li[role="option"]');
    expect(rows()[0].attributes('aria-selected')).toBe('true'); // 默认高亮首条
    await dialog.trigger('keydown', { key: 'ArrowDown' });
    expect(rows()[1].attributes('aria-selected')).toBe('true');
    await dialog.trigger('keydown', { key: 'ArrowDown' }); // 环形回绕
    expect(rows()[0].attributes('aria-selected')).toBe('true');
    await dialog.trigger('keydown', { key: 'ArrowUp' });
    expect(rows()[1].attributes('aria-selected')).toBe('true');
    await dialog.trigger('keydown', { key: 'Enter' });
    expect(onSelect).toHaveBeenCalledWith('s2');
    await dialog.trigger('keydown', { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('范围 segmented 恒可改：切「全部应用」后请求不再带 cwd', async () => {
    const fetchMock = vi.mocked(fetch);
    const wrapper = mountModal({ scope: 'cwd' });
    await tick();
    expect(new URL(String(fetchMock.mock.calls[0][0]), 'http://x').searchParams.get('cwd')).toBe('~/projects/demo');
    await wrapper.findAll('button').find((b) => b.text() === '全部应用')!.trigger('click');
    await tick();
    const last = new URL(String(fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0]), 'http://x');
    expect(last.searchParams.get('cwd')).toBeNull();
    wrapper.unmount();
  });

  it('三态·无结果：空列表提示「该范围暂无会话」', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okBody([])));
    const wrapper = mountModal();
    await tick();
    expect(wrapper.text()).toContain('该范围暂无会话');
    wrapper.unmount();
  });

  it('三态·失败：错误提示 + 「重试」按钮；重试重新拉全量并成功', async () => {
    let fail = true;
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (fail) return new Response('{"error":{"code":"x","message":"网络错误"}}', { status: 500 });
      return okBody();
    }));
    const wrapper = mountModal();
    await tick();
    expect(wrapper.text()).toContain('网络错误');
    expect(wrapper.text()).toContain('重试');
    fail = false;
    await wrapper.findAll('button').find((b) => b.text() === '重试')!.trigger('click');
    await tick();
    expect(wrapper.findAll('li[role="option"]')).toHaveLength(2);
    expect(wrapper.text()).not.toContain('网络错误');
    wrapper.unmount();
  });

  it('无「共 N 个会话」总数显示；到底（next_cursor: null）时不显示「加载更多」按钮', async () => {
    const wrapper = mountModal();
    await tick();
    expect(wrapper.text()).not.toContain('共 2 个会话');
    // issue #1213 分页切片 3：LoadMore 只在 hasMore（next_cursor 非空）时渲染，到底就消失。
    expect(wrapper.find('[data-test="picker-load-more"]').exists()).toBe(false);
    wrapper.unmount();
  });

  // issue #1213 分页切片 3：会话浏览接上 `next_cursor`（列表底部「加载更多会话」）。
  it('加载更多：有 next_cursor 时底部出现「加载更多会话」，点击带 cursor 请求并**追加**，到底后消失', async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
      // 第 1 次：首屏（带游标）；第 2 次：续页（到底）。
      return fetchMock.mock.calls.length === 1
        ? okBody(ITEMS, 'cur-picker-1')
        : okBody([{ id: 's3', title: '第三条', cwd: '~/projects/demo', updated_at: T0 }], null);
    });
    vi.stubGlobal('fetch', fetchMock);
    const wrapper = mountModal();
    await tick();
    expect(wrapper.findAll('li[role="option"]')).toHaveLength(2);
    const more = wrapper.get('[data-test="picker-load-more"]');
    expect(more.text()).toBe('加载更多会话');

    await more.trigger('click');
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const url = new URL(String(fetchMock.mock.calls[1][0]), 'http://x');
    expect(url.searchParams.get('cursor')).toBe('cur-picker-1');
    expect(url.searchParams.get('limit')).toBe('100');
    expect(url.searchParams.get('cwd')).toBe('~/projects/demo');
    // 追加：前两条还在，第三条接在后面（append 改 replace 就会在这里红）。
    const rows = wrapper.findAll('li[role="option"]');
    expect(rows).toHaveLength(3);
    expect(rows.map((r) => r.text())).toEqual(expect.arrayContaining([
      expect.stringContaining('部署脚本'),
      expect.stringContaining('第三条'),
    ]));
    expect(wrapper.find('[data-test="picker-load-more"]').exists()).toBe(false); // 到底 ⇒ 消失
    wrapper.unmount();
  });

  // issue #1213 评审返修：焦点在「加载更多」按钮上按 Enter 要走原生激活（加载更多），不能误选高亮会话。
  it('评审返修：聚焦 `picker-load-more` 按 Enter ⇒ 带 cursor 加载更多，不选中/不关闭会话', async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => {
      return fetchMock.mock.calls.length === 1
        ? okBody(ITEMS, 'cur-picker-enter')
        : okBody([{ id: 's3', title: '第三条', cwd: '~/projects/demo', updated_at: T0 }], null);
    });
    vi.stubGlobal('fetch', fetchMock);
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const wrapper = mountModal({}, { onSelect, onClose });
    await tick();

    const more = wrapper.get('[data-test="picker-load-more"]');
    (more.element as HTMLElement).focus();
    expect(document.activeElement).toBe(more.element);
    // dialog 上的 keydown 会收到这个冒泡的 Enter；按钮自带的原生激活不在 jsdom 里，
    // 所以直接调目标处的行为判据：处理器不得 preventDefault、不得选会话。
    const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    more.element.dispatchEvent(ev);
    await tick();

    expect(ev.defaultPrevented).toBe(false); // 没被 dialog 抠走（否则按钮的原生激活就没了）
    expect(onSelect).not.toHaveBeenCalled(); // 没选中高亮会话
    expect(onClose).not.toHaveBeenCalled();
    // 再直接触发一次点击（模拟原生激活）⇒ 带 cursor 的续页请求，列表追加。
    await more.trigger('click');
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const url = new URL(String(fetchMock.mock.calls[1][0]), 'http://x');
    expect(url.searchParams.get('cursor')).toBe('cur-picker-enter');
    expect(wrapper.findAll('li[role="option"]')).toHaveLength(3);
    expect(onSelect).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});

// ---------------------------------------------------------------------------
// issue #112：条目行样式与侧栏同一套（扁平、左 2px brand 竖条、12/11px、空态 11px）
// ---------------------------------------------------------------------------
describe('SessionPickerModal · 条目行样式（issue #112）', () => {
  it('条目为扁平行：无卡片边框/圆角，高亮 = 左 2px brand 竖条 + 浅绿底，非高亮 = 透明竖条 + hover', async () => {
    const wrapper = mountModal({ scope: 'all' });
    await tick();
    const rows = wrapper.findAll('li[role="option"]');
    const first = rows[0];
    expect(first.classes()).toContain('min-h-[54px]');
    expect(first.classes()).toContain('pl-3.5'); // 左 14px（与侧栏同行样式）
    expect(first.classes()).toContain('pr-2'); // 右 8px
    expect(first.classes()).toContain('border-l-2');
    expect(first.classes()).toContain('border-l-brand'); // 高亮行左竖条
    expect(first.classes()).toContain('bg-green-50');
    expect(first.classes()).not.toContain('border'); // 卡片边框已拆除
    expect(first.classes()).not.toContain('rounded-md');
    expect(first.classes()).not.toContain('mt-1'); // 扁平行之间无间距
    expect(rows[1].classes()).toContain('border-l-transparent');
    expect(rows[1].classes()).toContain('hover:bg-black/5');
    wrapper.unmount();
  });

  it('字号体系：标题行 12px / 副行 11px text-dim（marginTop 2）', async () => {
    const wrapper = mountModal({ scope: 'all' });
    await tick();
    const first = wrapper.get('li[role="option"]');
    expect(first.get('span.truncate').element.parentElement!.classList).toContain('text-[12px]');
    const meta = first.get('div[class~="mt-0.5"]');
    expect(meta.classes()).toContain('text-[11px]');
    expect(meta.classes()).toContain('text-black/50');
    wrapper.unmount();
  });

  it('空态文案 11px（该范围暂无会话）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okBody([])));
    const wrapper = mountModal();
    await tick();
    const empty = wrapper.findAll('p').find((p) => p.text() === '该范围暂无会话')!;
    expect(empty.classes()).toContain('text-[11px]');
    wrapper.unmount();
  });
});

// ---------------------------------------------------------------------------
// issue #101 P2：会话浏览 modal 用户可见文案走 i18n（zh-CN 基线逐字不变，切 en 即时生效）
// ---------------------------------------------------------------------------
describe('SessionPickerModal · i18n（issue #101 P2）', () => {
  it('zh-CN 基线：dialog 标签 / 范围分段 / 空态 / 重试 / 未命名会话 / 运行中徽标', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okBody([])));
    const wrapper = mountModal();
    await tick();
    const dialog = wrapper.get('[role="dialog"]');
    expect(dialog.attributes('aria-label')).toBe('浏览会话');
    expect(wrapper.get('[role="group"]').attributes('aria-label')).toBe('会话范围');
    expect(wrapper.text()).toContain('当前应用：demo');
    expect(wrapper.text()).toContain('全部应用');
    expect(wrapper.get('ul[role="listbox"]').attributes('aria-label')).toBe('会话列表');
    expect(wrapper.text()).toContain('该范围暂无会话');
    expect(wrapper.find('button[aria-label="关闭"]').exists()).toBe(true);
    wrapper.unmount();

    // 结果行：有活跃 run → 「● 运行中」
    vi.stubGlobal('fetch', vi.fn(async () => okBody()));
    const w2 = mountModal();
    await tick();
    expect(w2.text()).toContain('部署脚本');
    expect(w2.text()).toContain('● 运行中');
    w2.unmount();

    // 失败态：错误（服务端 message）+「（旧列表已保留）」+「重试」
    vi.stubGlobal('fetch', vi.fn(async () => new Response('boom', { status: 500 })));
    const w3 = mountModal();
    await tick();
    expect(w3.get('[role="alert"]').text()).toContain('（旧列表已保留）');
    expect(w3.text()).toContain('重试');
    w3.unmount();
  });

  it('切 English：标签/分段/空态/重试/徽标/未命名会话即时变英文', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okBody([
      { id: 's1', cwd: '~/projects/demo', updated_at: T0, active_run_id: 'r1' },
    ])));
    const wrapper = mountModal({ scope: 'all' });
    await tick();
    expect(wrapper.text()).toContain('未命名会话');

    setLocale('en');
    await flushPromises();

    expect(wrapper.get('[role="dialog"]').attributes('aria-label')).toBe('Browse sessions');
    expect(wrapper.get('[role="group"]').attributes('aria-label')).toBe('Session scope');
    expect(wrapper.text()).toContain('Current application: demo');
    expect(wrapper.text()).toContain('All applications');
    expect(wrapper.get('ul[role="listbox"]').attributes('aria-label')).toBe('Session list');
    expect(wrapper.text()).toContain('Untitled session');
    expect(wrapper.text()).toContain('● Running');
    wrapper.unmount();

    // 空态 + 关闭 aria-label
    vi.stubGlobal('fetch', vi.fn(async () => okBody([])));
    const w2 = mountModal();
    await tick();
    expect(w2.text()).toContain('No sessions in this scope');
    expect(w2.find('button[aria-label="Close"]').exists()).toBe(true);
    w2.unmount();
  });

  // issue #105 ③：时间戳（updated_at）随 locale 格式化。
  it('时间戳随 locale（issue #105 ③）：zh-CN 基线逐字不变，切 en 即时变英文格式', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => okBody([
      { id: 's1', cwd: '~/projects/demo', updated_at: T0, active_run_id: null },
    ])));
    const wrapper = mountModal({ scope: 'all' });
    await tick();
    const row = () => wrapper.get('li[role="option"]').text();
    const zh = new Date(T0).toLocaleString('zh-CN');
    const en = new Date(T0).toLocaleString('en');
    expect(row()).toContain(zh); // 既有 zh-CN 输出逐字不变

    setLocale('en');
    await flushPromises();
    expect(row()).toContain(en);
    expect(row()).not.toContain(zh); // 不再是中文格式（硬编码 zh-CN 会在此失败）
    wrapper.unmount();
  });
});
