// 子 run 活动徽标 + 面板的**渲染契约**（issue #592 交付 2/3，判据 13~16 的界面那一半）。
//
// 为什么有一个 `h(...)` 拼出来的宿主：徽标在 `RunStatusBar` 尾部、面板在 `WorkbenchView` 的状态条
// 下方、抽屉的**唯一挂载点在 `StreamPanel`**——判据 14（点「查看」出抽屉）要求这三样在**同一棵树**里
// 同时活着，才测得出「状态上提成共享状态」这件事真的生效（各自单挂一个组件就只会测到自己那块皮）。
//
// ⚠ 全部断言走 DOM 与 fetch 桩，**不用** `w.emitted()`（`NODE_ENV=production` 下恒空，AGENTS.md §4
//   / issue #496；静态闸 H3 `test/repo-hygiene.test.js` 钉着）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent, h, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import DelegateActivityBar from './DelegateActivityBar.vue';
import DelegateChildDrawer from './DelegateChildDrawer.vue';
import RunStatusBar from './RunStatusBar.vue';
import StreamPanel from './StreamPanel.vue';
import { useWorkbenchStore } from '../stores/workbench';
import { DELEGATE_ACTIVITY_FAIL_THRESHOLD } from '../composables/useDelegateActivity';
import { shortRunId } from '../lib/delegate';
import { i18n, setLocale } from '../i18n';
import { zhCN } from '../i18n/locales/zh-CN';

const SESSION = 'sess-1';
const PARENT = 'run-parent-1';
const COPY = zhCN.delegate.activity;
const STATE = zhCN.delegate.state;

/** 名册一行（缺省 = 活着的 running 子；各用例只覆盖自己要的那格）。 */
function rosterItem(overrides: Record<string, unknown> = {}) {
  return {
    childRunId: 'sub-aaaa-1111',
    state: 'running',
    cwd: '~/projects/demo',
    model: 'gpt-6-luna',
    createdAt: 1_700_000_000_000,
    endedAt: null,
    updatedAt: null,
    termination: null,
    errorMessage: null,
    resultTruncated: false,
    hasTranscript: true,
    ...overrides,
  };
}

const fetchMock = vi.fn();

/**
 * 取**可见面**再断言：`html()` 会把**模板注释**一起返回，而注释里的字符不是界面内容。
 *
 * ⚠ 为什么必须剥注释：`NODE_ENV=development` 下 Vue 编译器**保留**模板注释，`production` 下**剔掉**它们
 * ——同一行断言会在两种 env 下一个绿一个红（实际踩过：模板注释里写了个「无 ⚠」，把「面板里不许出现 ⚠」
 * 那条判据当场打红，而在 `NODE_ENV=production` 的 shell 里却看不出来）。判据要的是「可见内容里没有告警
 * 图标」，所以先剔注释再比：以后谁在注释里写什么字符（⚠ / 🔧 / 颜色类）都不该误红。
 */
function visibleHtml(node: { html(): string }): string {
  return node.html().replace(/<!--[\s\S]*?-->/g, '');
}

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null }, // `api()` 会读 `Retry-After`（#255）⇒ 桩必须带 headers
    json: async () => body,
  };
}

/** 名册响应按调用序吐出（用尽后重复最后一个）；抽屉的账本端点恒回终态 ⇒ 抽屉只拉一次，不留 timer。 */
function stubRoster(...bodies: unknown[]) {
  let at = 0;
  fetchMock.mockImplementation(async (input: unknown) => {
    const url = String(input);
    if (!url.includes('/delegates?')) {
      return jsonResponse(200, { childRunId: 'sub-aaaa-1111', state: 'completed', messages: [], truncated: false, totalTurns: 1 });
    }
    const body = bodies[Math.min(at, bodies.length - 1)];
    at += 1;
    return body instanceof Error ? jsonResponse(500, { error: { message: 'boom', code: 'internal_error' } }) : jsonResponse(200, body);
  });
}

/** 徽标 + 面板 + 抽屉（抽屉唯一挂载点在 StreamPanel 里）挂在同一棵树。 */
function mountSurface() {
  const Host = defineComponent({
    setup: () => () => h('div', [h(RunStatusBar), h(DelegateActivityBar), h(StreamPanel)]),
  });
  return mount(Host, { global: { plugins: [i18n] } });
}

/** 真实事件流建一张 delegate 卡（**不手搓卡片对象** ⇒ 测的是真建卡路径的产物，含 `card.runId`）。 */
function driveDelegateCard(store: ReturnType<typeof useWorkbenchStore>, callId = 'c1') {
  store.es.handleEvent('tool_use', { data: JSON.stringify({
    run_id: PARENT, tool_call_id: callId, name: 'delegate', input: { task: '做点事' }, seq: 1,
  }) } as MessageEvent);
}

async function tick(ms = 0) {
  await vi.advanceTimersByTimeAsync(ms);
  await nextTick();
}

beforeEach(() => {
  localStorage.clear();
  setLocale('zh-CN');
  setActivePinia(createPinia());
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_042_000);
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  const store = useWorkbenchStore();
  store.sessionId = SESSION;
  store.es.activeRunId = PARENT;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('徽标（判据 13：数 = 活态子数；N=0 整段不出）', () => {
  it('2 活 2 终 ⇒ 徽标只数 2，且它真的挂在 RunStatusBar 里（不是第二条状态条）', async () => {
    stubRoster({ items: [
      rosterItem({ childRunId: 'sub-live-aaaa', state: 'running' }),
      rosterItem({ childRunId: 'sub-live-bbbb', state: 'queued' }),
      rosterItem({ childRunId: 'sub-done-cccc', state: 'completed' }),
      rosterItem({ childRunId: 'sub-bad-dddd', state: 'failed' }),
    ] });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);

    const badge = wrapper.get('[data-testid="delegate-activity-badge"]');
    expect(badge.text()).toContain(COPY.title.replace('{count}', '2'));
    // 落点：徽标是状态条的**尾部一段**（判据「徽标必须在状态条里」）——从状态条里找得到它，
    // 而不是页面上多出了第二条状态条。
    expect(wrapper.get('.run-status-bar').find('[data-testid="delegate-activity-badge"]').exists()).toBe(true);
    expect(wrapper.findAll('.run-status-bar')).toHaveLength(1);
    expect(store.delegateLiveCount).toBe(2);
    expect(store.delegateRows).toHaveLength(4); // 面板行仍含终态子（徽标不数 ≠ 面板不画）
  });

  it('全部子终态 ⇒ 徽标整段不渲染（连容器都不留）', async () => {
    stubRoster({ items: [rosterItem({ childRunId: 'sub-done-cccc', state: 'completed' })] });
    const store = useWorkbenchStore();
    // 结果已回但**卡片说子还活着**（后台子 `background:true` 的形状）⇒ 会拉一次名册。
    store.es.handleEvent('tool_use', { data: JSON.stringify({
      run_id: PARENT, tool_call_id: 'c1', name: 'delegate', input: {}, seq: 1,
    }) } as MessageEvent);
    store.es.handleEvent('tool_result', { data: JSON.stringify({
      run_id: PARENT, tool_call_id: 'c1', ok: true, seq: 2,
      result_digest: JSON.stringify({ ok: true, runId: 'sub-done-cccc', state: 'running', action: 'dispatch' }),
    }) } as MessageEvent);
    const wrapper = mountSurface();
    await tick(0);
    expect(store.delegateRows).toHaveLength(1);
    expect(wrapper.find('[data-testid="delegate-activity-badge"]').exists()).toBe(false);
    expect(store.delegateLiveCount).toBe(0);
  });

  it('没有 delegate 卡 ⇒ 徽标不出、一个请求都不发（判据 9 的界面面）', async () => {
    stubRoster({ items: [] });
    const wrapper = mountSurface();
    await tick(6_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(wrapper.find('[data-testid="delegate-activity-badge"]').exists()).toBe(false);
  });
});

describe('展开/收起（共享状态：徽标与面板两个组件读写同一份）', () => {
  it('点徽标 ⇒ 面板出现、`aria-expanded` 翻 true；再点 ⇒ 收起', async () => {
    stubRoster({ items: [rosterItem()] });
    driveDelegateCard(useWorkbenchStore());
    const wrapper = mountSurface();
    await tick(0);

    const badge = wrapper.get('[data-testid="delegate-activity-badge"]');
    expect(badge.attributes('aria-expanded')).toBe('false');
    expect(wrapper.find('[data-testid="delegate-activity-panel"]').exists()).toBe(false);

    await badge.trigger('click');
    expect(wrapper.get('[data-testid="delegate-activity-panel"]').text()).toContain(COPY.panelTitle.replace('{count}', '1'));
    expect(wrapper.get('[data-testid="delegate-activity-badge"]').attributes('aria-expanded')).toBe('true');

    await wrapper.get('[data-testid="delegate-activity-collapse"]').trigger('click');
    expect(wrapper.find('[data-testid="delegate-activity-panel"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="delegate-activity-badge"]').attributes('aria-expanded')).toBe('false');
  });

  it('行内容：短码 + 状态文案 + 已跑时长；`activity` 缺席（旧后端 / 没带 `activity=1`）⇒ 那一格不渲染', async () => {
    stubRoster({ items: [rosterItem({ childRunId: 'sub-6eda7fa1', state: 'running', createdAt: 1_700_000_000_000 })] });
    driveDelegateCard(useWorkbenchStore());
    const wrapper = mountSurface();
    await tick(0);
    useWorkbenchStore().toggleDelegatePanel();
    await nextTick();

    const row = wrapper.get('[data-testid="delegate-activity-panel"] li');
    expect(row.text()).toContain(shortRunId('sub-6eda7fa1'));
    expect(row.text()).toContain(STATE.running);
    expect(row.text()).toContain(COPY.elapsed.replace('{dur}', '42.0s')); // createdAt + 客户端时钟
    // 状态点颜色唯一来源 DELEGATE_BADGE_CLASS[delegateBadgeKind(...)]：running ⇒ text-brand
    expect(row.get('.delegate-activity-dot').classes()).toContain('text-brand');
    // `activity` 缺席（这一批 fixture 就没带）⇒ 那一格不渲染（不拿假摘要填空白）。
    expect(row.find('.delegate-activity-action').exists()).toBe(false);
    expect(row.text()).not.toContain('🔧');
  });

  it('Esc 收起面板（抽屉开着时让位，一次 Esc 只关最上层那一样）', async () => {
    stubRoster({ items: [rosterItem()] });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();
    expect(wrapper.find('[data-testid="delegate-activity-panel"]').exists()).toBe(true);

    store.openDelegateViewer({ parentRunId: PARENT, childRunId: 'sub-aaaa-1111', label: 'delegate' });
    await nextTick();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await nextTick();
    expect(store.delegateViewer).toBeNull(); // 抽屉先关
    expect(wrapper.find('[data-testid="delegate-activity-panel"]').exists()).toBe(true); // 面板不跟着关
  });
});

describe('判据 14：点「查看」打开抽屉（DOM 断言，抽屉仍只有 StreamPanel 一个实例）', () => {
  it('点行上的「查看」⇒ DOM 里长出抽屉，标题是「子任务 <短码>」，且全树只有一个实例', async () => {
    stubRoster({ items: [rosterItem({ childRunId: 'sub-6eda7fa1-dead' })] });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();
    expect(wrapper.findAllComponents(DelegateChildDrawer)).toHaveLength(0);

    await wrapper.get('.delegate-activity-view').trigger('click');
    await flushPromises();
    const drawers = wrapper.findAllComponents(DelegateChildDrawer);
    expect(drawers).toHaveLength(1); // 判据：不是「再挂一个抽屉实例」
    const dialog = wrapper.get('[role="dialog"]');
    expect(dialog.text()).toContain(zhCN.delegate.viewerTitle.replace('{id}', shortRunId('sub-6eda7fa1-dead')));
    expect(drawers[0].props()).toMatchObject({ sessionId: SESSION, parentRunId: PARENT, childRunId: 'sub-6eda7fa1-dead' });
  });

  it('工具卡那条老入口仍然打得开（上提之后两个入口写同一份状态）', async () => {
    stubRoster({ items: [] });
    const store = useWorkbenchStore();
    store.es.handleEvent('tool_use', { data: JSON.stringify({
      run_id: PARENT, tool_call_id: 'c1', name: 'delegate', input: {}, seq: 1,
    }) } as MessageEvent);
    store.es.handleEvent('tool_result', { data: JSON.stringify({
      run_id: PARENT, tool_call_id: 'c1', ok: true, seq: 2,
      result_digest: JSON.stringify({ ok: true, runId: 'sub-6eda7fa1', state: 'completed', action: 'dispatch' }),
    }) } as MessageEvent);
    const wrapper = mountSurface();
    await tick(0);
    await wrapper.get('.delegate-open-viewer').trigger('click');
    await flushPromises();
    expect(wrapper.get('[role="dialog"]').text()).toContain(zhCN.delegate.viewerTitle.replace('{id}', shortRunId('sub-6eda7fa1')));
  });
});

describe('必修 1：首次就失败 ⇒ 降级态必须可达（设计 §4.2「连续 N 次失败降级成一行中性提示」）', () => {
  it(`从未成功拉到过：连 ${DELEGATE_ACTIVITY_FAIL_THRESHOLD} 次 500 ⇒ 徒标以中性灰出现，点开面板看到那行灰字`, async () => {
    stubRoster(new Error('boom'));
    driveDelegateCard(useWorkbenchStore());
    const wrapper = mountSurface();

    // 第一发在 setup 当场，之后每 2s 一发 ⇒ 共 3 发之后才降级。
    await tick(0);
    expect(wrapper.find('[data-testid="delegate-activity-badge"]').exists()).toBe(false); // 1 次失败：还静默
    await tick(2_000);
    await tick(2_000);

    const badge = wrapper.get('[data-testid="delegate-activity-badge"]');
    expect(badge.text()).toContain(COPY.titleUnknown); // 「子任务 ?」而不是「子任务 0」
    expect(badge.attributes('data-degraded')).toBe('true');
    const klass = badge.classes().join(' ');
    expect(klass).toContain('text-black/50'); // 中性灰
    expect(klass).not.toContain('text-brand'); // 不拿品牌色冒充「在跑」
    expect(klass).not.toContain('text-red-600'); // 也不是故障红
    expect(badge.find('svg.animate-spin').exists()).toBe(false); // 读不到就不装转圈
    expect(badge.attributes('aria-label')).toBe(COPY.toggleUnknown);

    await badge.trigger('click'); // 徒标是唯一入口：它必须还能点开面板
    const panel = wrapper.get('[data-testid="delegate-activity-panel"]');
    expect(panel.text()).toContain(COPY.unreadable);
    expect(visibleHtml(panel)).not.toContain('text-red-600');
    expect(visibleHtml(panel)).not.toContain('⚠');
    // 降级态下标题也不拿 0 冒充「没有」。
    expect(panel.text()).toContain(COPY.titleUnknown);
  });

  it('拉到过东西之后的失败 ⇒ 徒标不进降级态（行还在就照旧报数，灰字只在面板里）', async () => {
    stubRoster({ items: [rosterItem({ childRunId: 'sub-live-aaaa' })] }, new Error('boom'));
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);

    const badge = wrapper.get('[data-testid="delegate-activity-badge"]');
    expect(badge.attributes('data-degraded')).toBe('false');
    expect(badge.classes().join(' ')).toContain('text-brand');

    for (let i = 0; i < DELEGATE_ACTIVITY_FAIL_THRESHOLD; i += 1) {
      await tick(2_000);
    }
    // 仍报数（不是 `?`）、仍是蓝的：上次拉到的行没被失败洗掉。
    expect(wrapper.get('[data-testid="delegate-activity-badge"]').attributes('data-degraded')).toBe('false');
    expect(store.delegateDegraded).toBe(false);
    expect(store.delegateRowsUnavailable).toBe(true);
  });
});

describe('W3：「最近动作」那一格（#593 的 activity）与 stale 行', () => {
  /** 把面板展开并返回行容器（按 childRunId 认行，不靠顺序）。 */
  async function openPanel(store: ReturnType<typeof useWorkbenchStore>, wrapper: ReturnType<typeof mountSurface>) {
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();
    return { rows: wrapper.findAll('[data-testid="delegate-activity-panel"] li'), wrapper };
  }

  it('kind=tool ⇒ `🔧 {tool} · {args}`；args 缺席 ⇒ 只出 `🔧 {tool}`', async () => {
    stubRoster({ items: [
      rosterItem({ childRunId: 'sub-t1', activity: { kind: 'tool', tool: 'bash', args: 'npm test --silent', stale: false } }),
      rosterItem({ childRunId: 'sub-t2', activity: { kind: 'tool', tool: 'readFile', stale: false } }),
    ] });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    const { rows } = await openPanel(store, wrapper);
    expect(rows).toHaveLength(2);
    expect(rows[0].find('.delegate-activity-action').text()).toBe('🔧 bash · npm test --silent');
    expect(rows[1].find('.delegate-activity-action').text()).toBe('🔧 readFile');
  });

  it('kind=text ⇒ `💬 {text}`；kind=tool_result ⇒ `✓ {text}`', async () => {
    stubRoster({ items: [
      rosterItem({ childRunId: 'sub-x1', activity: { kind: 'text', text: '正在整理结论…', stale: false } }),
      rosterItem({ childRunId: 'sub-x2', activity: { kind: 'tool_result', text: '3 files changed', stale: false } }),
    ] });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const { rows } = await openPanel(store, mountSurface());
    expect(rows).toHaveLength(2);
    expect(rows[0].find('.delegate-activity-action').text()).toBe('💬 正在整理结论…');
    expect(rows[1].find('.delegate-activity-action').text()).toBe('✓ 3 files changed');
  });

  it('kind=none（终态子的形状）与**字段缺席**⇒ 整格不渲染：不出空框、不写「未知」也不写破折号', async () => {
    stubRoster({ items: [
      rosterItem({ childRunId: 'sub-n1', state: 'completed', activity: { kind: 'none', turns: null, stale: false } }),
      // kind 说自己是 tool，但 tool 没给（#593 允许缺键）⇒ 同样整格不出，不能出一个 `🔧 ?`。
      rosterItem({ childRunId: 'sub-n2', activity: { kind: 'tool', stale: false } }),
      // text 类但 text 缺席。
      rosterItem({ childRunId: 'sub-n3', activity: { kind: 'text', stale: false } }),
    ] });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    const { rows } = await openPanel(store, wrapper);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.find('.delegate-activity-action').exists()).toBe(false);
    }
    // 整个面板里不许出现图标占位、破折号或「未知」（没内容就是没内容，不拿假字符填空）。
    const panelText = wrapper.get('[data-testid="delegate-activity-panel"]').text();
    expect(panelText).not.toContain('🔧');
    expect(panelText).not.toContain('💬');
    expect(panelText).not.toContain('—');
    expect(panelText).not.toContain(zhCN.delegate.state.unknown); // 这三行都没 stale
  });

  it('stale 行 ⇒ 状态点中性灰（不是红也不是绿）+ 一行说明 + **不计入徽标数**', async () => {
    stubRoster({ items: [
      rosterItem({ childRunId: 'sub-zombie', state: 'running', activity: { kind: 'tool', tool: 'bash', args: 'sleep 60', stale: true } }),
      rosterItem({ childRunId: 'sub-real', state: 'running' }),
    ] });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    // 判据 ②：两条名册活态，只有 1 条算「在跑」。
    expect(wrapper.get('[data-testid="delegate-activity-badge"]').text()).toContain(COPY.title.replace('{count}', '1'));

    store.toggleDelegatePanel();
    await nextTick();
    const rows = wrapper.findAll('[data-testid="delegate-activity-panel"] li');
    const staleRow = rows[0];
    expect(staleRow.attributes('data-child-run-id')).toBe('sub-zombie');
    const dot = staleRow.get('.delegate-activity-dot');
    const dotClass = dot.classes().join(' ');
    expect(dotClass).toContain('text-black/50'); // 中性灰（DELEGATE_BADGE_CLASS.unknown）
    expect(dotClass).not.toContain('text-brand'); // 不拿蓝色冒充「在跑」
    expect(dotClass).not.toContain('text-green-600');
    expect(dotClass).not.toContain('text-red-600');
    expect(dot.attributes('data-badge-kind')).toBe('unknown');
    expect(staleRow.get('[data-testid="delegate-activity-stale"]').text()).toBe(COPY.staleParentEnded);
    // 状态文字也不拿旧 `running` 继续报「运行中」（那是谎报）。
    expect(staleRow.text()).toContain(zhCN.delegate.state.unknown);
    expect(staleRow.text()).not.toContain(STATE.running);
    // 另一行不受影响：仍蓝、仍计数。
    const liveDot = rows[1].get('.delegate-activity-dot');
    expect(liveDot.classes()).toContain('text-brand');
    expect(liveDot.attributes('data-badge-kind')).toBe('running');
  });

  it('全部行都 stale ⇒ 徽标**照旧出**（它是入口）但不转圈、也不说「几个在跑」（#1302 F1 改写旧契约）', async () => {
    // 旧契约「stale 一堆 ⇒ 徽标整段不出」把「父已结束、子卡在 running」这个状态下唯一的停子入口
    // 一起收掉了（评审 F1 点名的病灶）。新契约：**入口必须看得见**，但「不知道」仍不许演成「在跑」
    // ——不转圈、文案不说在跑（D9 的 ⚪ 不得显绿，同一条口径）。
    stubRoster({
      items: [rosterItem({ childRunId: 'sub-z1', state: 'running', activity: { kind: 'none', stale: true } })],
      live_count: 0,
      stale_count: 1,
    });
    driveDelegateCard(useWorkbenchStore());
    const wrapper = mountSurface();
    await tick(0);
    const badge = wrapper.find('[data-testid="delegate-activity-badge"]');
    expect(badge.exists(), 'F1：stale_count>0 ⇒ 徽标不得被 live_count=0 收掉').toBe(true);
    expect(badge.find('svg').exists(), '没有人真的在跑 ⇒ 不许转圈').toBe(false);
    expect(badge.attributes('aria-label')).toContain('1 个状态未知');
    expect(visibleHtml(badge)).not.toContain('在跑');
  });
});

describe('判据 15/16：pending 卡触发与失败静默', () => {
  // ⚠ **名字只声明它真正证明的东西**（独立验收复核指出旧名「刷新路径」名不副实）：这张卡是
  // `es.handleEvent('tool_use', …)` 建的（实时链路），**没走** `openSession` 的历史回放入口。
  // 本用例判的是**触发形状**（`ok:null` 且 `runId === activeRunId` 的 delegate 卡 ⇒ 轮询 + 出行），
  // 而该形状与硬刷新后回放重建出的那张**逐字段同形**（回放也填 `card.runId`，`#delegate` 已有
  // 专测钉住）；回放链路本身归 `StreamPanel.spec.ts` / `DelegateToolCard.spec.ts` 管，不在这里假装验过。
  it('pending 卡（`ok:null` 且 `runId === activeRunId`，与回放重建的那张同形）⇒ 触发轮询并渲染行', async () => {
    stubRoster({ items: [rosterItem({ childRunId: 'sub-live-aaaa', state: 'running' })] });
    const store = useWorkbenchStore();
    // 只有 `tool_use`、没有 `tool_result` ⇒ 卡片 `ok === null`，与硬刷新后由历史白名单重建出来的形状一致。
    driveDelegateCard(store);
    expect(store.es.toolCards.get(`${PARENT}:c1`)).toMatchObject({ name: 'delegate', ok: null, runId: PARENT });
    const wrapper = mountSurface();
    await tick(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    store.toggleDelegatePanel();
    await nextTick();
    const rows = wrapper.findAll('[data-testid="delegate-activity-panel"] li');
    expect(rows).toHaveLength(1);
    expect(rows[0].text()).toContain(shortRunId('sub-live-aaaa'));
  });

  it(`端点 500 ⇒ 保留上次的行；连续 ${DELEGATE_ACTIVITY_FAIL_THRESHOLD} 次才出一行灰字，且**不是红条**`, async () => {
    stubRoster(
      { items: [rosterItem({ childRunId: 'sub-live-aaaa' })] },
      new Error('boom'),
    );
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();
    expect(wrapper.findAll('li')).toHaveLength(1);

    await tick(2_000); // 第一次失败
    expect(store.delegateRows).toHaveLength(1); // 数据没被清空
    expect(wrapper.find('[data-testid="delegate-activity-unavailable"]').exists()).toBe(false);

    for (let i = 1; i < DELEGATE_ACTIVITY_FAIL_THRESHOLD; i += 1) {
      await tick(2_000);
      expect(wrapper.findAll('li'), `第 ${i} 次失败后行还在`).toHaveLength(1);
    }
    await tick(2_000);
    const note = wrapper.get('[data-testid="delegate-activity-unavailable"]');
    expect(note.text()).toBe(COPY.unreadable);
    expect(wrapper.findAll('li')).toHaveLength(1); // 行仍然保留（静默保留上次数据）
    // 灰字不是告警：整块面板里不许出现红色类（子 run 是加分项，读不到不该把父界面打成故障态）。
    const panel = wrapper.get('[data-testid="delegate-activity-panel"]');
    expect(visibleHtml(panel)).not.toContain('text-red-600');
    expect(visibleHtml(panel)).not.toContain('border-red');
    expect(visibleHtml(panel)).not.toContain('⚠');
  });
});

// issue #1213 切片 4：面板里多页名册的页码条（服务端分页；面板只画当页行）。
describe('#1213 切片 4：名册分页', () => {
  const PAGE_META = (page: number, total: number, totalPages: number) => ({
    page, page_size: 10, total, total_pages: totalPages,
  });

  it('一页装得下 ⇒ 不渲染页码条；多页 ⇒ 渲染，且点第 2 页带 page=2 重拉、行换成第 2 页的', async () => {
    let page = 1;
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input);
      const p = Number(new URL(url, 'http://x').searchParams.get('page') ?? 1);
      page = p;
      return jsonResponse(200, {
        items: [rosterItem({ childRunId: p === 1 ? 'sub-page1-aaaa' : 'sub-page2-bbbb' })],
        skipped: 0,
        pagination: PAGE_META(p, 12, 2),
      });
    });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();

    const bar = wrapper.get('[data-testid="delegate-activity-panel"]');
    expect(bar.find('[data-test="delegate-activity-pagination"]').exists()).toBe(true);
    expect(bar.get('[data-test="pagination-summary"]').text()).toContain('12');
    expect(bar.findAll('li')).toHaveLength(1);
    expect(bar.get('li').attributes('data-child-run-id')).toBe('sub-page1-aaaa');

    await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
    await tick(0);
    expect(page).toBe(2);
    expect(String(fetchMock.mock.calls[fetchMock.mock.calls.length - 1][0])).toContain('&page=2&page_size=10');
    expect(wrapper.get('[data-testid="delegate-activity-panel"] li').attributes('data-child-run-id'))
      .toBe('sub-page2-bbbb');

    // 轮询一拍：仍停在第 2 页（不把页码重置回 1）。
    await tick(2_000);
    expect(page).toBe(2);
  });

  it('只有一页（total_pages=1）⇒ 面板里没有页码条', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(200, {
      items: [rosterItem()], skipped: 0, pagination: PAGE_META(1, 1, 1),
    }));
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();
    expect(wrapper.get('[data-testid="delegate-activity-panel"]')
      .find('[data-test="delegate-activity-pagination"]').exists()).toBe(false);
  });

  it('第 1 页全终态但服务端 live_count>0 ⇒ 徒标可见、面板不自动收起、翻页入口可达（MAJOR ①）', async () => {
    // 服务端聚合：全名册里有 1 个在跑（在第 2 页）。修前 liveCount 只看当前页 ⇒ 0 ⇒
    // 徒标不出 + 面板自动收起 + 停轮询判据错 ⇒ 「翻到下一页」的入口根本不可达。
    fetchMock.mockImplementation(async (input: unknown) => {
      const p = Number(new URL(String(input), 'http://x').searchParams.get('page') ?? 1);
      return jsonResponse(200, {
        items: [rosterItem({
          childRunId: p === 1 ? 'sub-done-aaaa' : 'sub-live-bbbb',
          state: p === 1 ? 'completed' : 'running',
        })],
        skipped: 0,
        pagination: PAGE_META(p, 12, 2),
        live_count: 1,
      });
    });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();

    // 第 1 页那一行是终态，但全名册 live_count=1 ⇒ 徽标仍在（面板入口不消失）
    expect(store.delegateLiveCount).toBe(1);
    expect(wrapper.find('[data-testid="delegate-activity-badge"]').exists()).toBe(true);

    // 再推一拍轮询：**不**自动收起（修前 watch 看到 0 立刻将面板收回去）
    await tick(2_000);
    expect(store.delegatePanelOpen).toBe(true);
    expect(wrapper.find('[data-testid="delegate-activity-panel"]').exists()).toBe(true);

    // 页码条可达：点第 2 页拿到那一页的活态行
    await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
    await tick(0);
    expect(wrapper.get('[data-testid="delegate-activity-panel"] li').attributes('data-child-run-id'))
      .toBe('sub-live-bbbb');
    wrapper.unmount();
  });

  it('全名册 live_count=0（读到了且真的没在跑）⇒ 面板仍自动收起、徒标不出', async () => {
    stubRoster(
      { items: [rosterItem({ childRunId: 'sub-done-aaaa', state: 'completed' })], skipped: 0, pagination: PAGE_META(1, 12, 2), live_count: 1 },
      { items: [rosterItem({ childRunId: 'sub-done-bbbb', state: 'completed' })], skipped: 0, pagination: PAGE_META(1, 12, 2), live_count: 0 },
    );
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();
    expect(store.delegatePanelOpen).toBe(true);

    await tick(2_000); // 第二发：live_count 翻到 0
    expect(store.delegateLiveCount).toBe(0);
    expect(store.delegatePanelOpen).toBe(false);
    expect(wrapper.find('[data-testid="delegate-activity-badge"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('页码条绑 loading（MINOR③）：请求在途时全部禁用，落定后恢复', async () => {
    const deferred: { release: (() => void) | null } = { release: null };
    fetchMock.mockImplementation((input: unknown) => {
      const p = Number(new URL(String(input), 'http://x').searchParams.get('page') ?? 1);
      const body = {
        items: [rosterItem({ childRunId: p === 1 ? 'sub-page1-aaaa' : 'sub-page2-bbbb' })],
        skipped: 0,
        pagination: PAGE_META(p, 12, 2),
        live_count: 1,
      };
      if (p === 2 && deferred.release === null) {
        // 第 2 页这一发挂住：用它的在途窗口断言页码条的 `loading` 真的绑上了。
        return new Promise((resolve) => {
          deferred.release = () => resolve(jsonResponse(200, body));
        });
      }
      return Promise.resolve(jsonResponse(200, body));
    });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();
    expect(wrapper.get('[data-test="pagination-size"]').attributes('disabled')).toBeUndefined();

    await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
    await tick(0);
    expect(store.delegateLoading).toBe(true);
    expect(wrapper.get('[data-test="pagination-size"]').attributes('disabled')).toBeDefined();
    expect(wrapper.get('[data-test="pagination-next"]').attributes('disabled')).toBeDefined();

    deferred.release?.();
    await tick(0);
    expect(store.delegateLoading).toBe(false);
    expect(wrapper.get('[data-test="pagination-size"]').attributes('disabled')).toBeUndefined();
    wrapper.unmount();
  });
});

// ---------------------------------------------------------------------------
// issue #1302 D1（评审 cp-2612262214）：父会话空闲时，界面上必须有一条停子的路。
// 旧形状里 `workbench.stop()` 在 `activeRunId` 为空时直接 return，而面板只有「查看」按钮
// ⇒「父已终态、子还在跑」这个恰好要停的场景，用户根本没有入口。
// ---------------------------------------------------------------------------
describe('#1302 D1：从委派活动栏停掉某一个子', () => {
  const CHILD_SESSION = 'child-sess-0001';

  it('活态子渲染「停止」按钮；终态子不渲染（没什么可停）', async () => {
    stubRoster({ items: [
      rosterItem({ childRunId: 'sub-live-aaaa', state: 'running', sessionId: CHILD_SESSION }),
      rosterItem({ childRunId: 'sub-done-cccc', state: 'completed', sessionId: 'child-sess-0002' }),
    ] });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();

    const stops = wrapper.findAll('[data-testid="delegate-activity-stop"]');
    expect(stops).toHaveLength(1);
    expect(stops[0].text()).toContain(COPY.stop);
    expect(stops[0].attributes('disabled')).toBeUndefined();
    expect(visibleHtml(wrapper)).toContain('sub-done'); // 终态那一行仍在列表里，只是没有停止按钮
  });

  it('点「停止」⇒ POST 的是**子会话**的 stop 端点，不是父会话的', async () => {
    stubRoster({ items: [rosterItem({ childRunId: 'sub-live-aaaa', state: 'running', sessionId: CHILD_SESSION })] });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();

    await wrapper.get('[data-testid="delegate-activity-stop"]').trigger('click');
    await flushPromises();
    await tick(0);

    const stopCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes('/stop'));
    expect(stopCalls).toHaveLength(1);
    expect(String(stopCalls[0][0])).toBe(`/api/sessions/${CHILD_SESSION}/stop`);
    expect(String(stopCalls[0][0])).not.toContain(`/api/sessions/${SESSION}/stop`);
    expect((stopCalls[0][1] as RequestInit).method).toBe('POST');
  });

  it('cancelling 的子：按钮禁用并说「已请求停止」（再点只是重复请求）', async () => {
    stubRoster({ items: [rosterItem({ childRunId: 'sub-live-aaaa', state: 'cancelling', sessionId: CHILD_SESSION })] });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();

    const btn = wrapper.get('[data-testid="delegate-activity-stop"]');
    expect(btn.attributes('disabled')).toBeDefined();
    expect(btn.text()).toContain(COPY.stopPending);
  });

  it('旧子（名册没有 sessionId）⇒ 按钮渲染但禁用（看得见「停不了」，而不是没有这个按钮）', async () => {
    stubRoster({ items: [rosterItem({ childRunId: 'sub-legacy-aaa', state: 'running' })] });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();
    const btn = wrapper.get('[data-testid="delegate-activity-stop"]');
    expect(btn.attributes('disabled')).toBeDefined();
  });

  it('父会话 activeRunId 为空（父已终态）⇒ store.stop(子会话) 仍然发请求，不提前 return', async () => {
    // 这一条钉的是 D1 的核心：旧实现 `if (!es.activeRunId.value) return;` 让「父空闲」直接不可停。
    const store = useWorkbenchStore();
    store.es.activeRunId = '';
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => jsonResponse(200, { ok: true }));
    const ok = await store.stop(CHILD_SESSION);
    expect(ok).toBe(true);
    const call = fetchMock.mock.calls.find((c) => String(c[0]).includes('/stop'));
    expect(call).toBeDefined();
    expect(String(call![0])).toBe(`/api/sessions/${CHILD_SESSION}/stop`);
    // 停别人的会话不许往本会话的流水里插「已请求停止」（那条事件属于子会话的流）
    expect(store.entries.some((e) => e.kind === 'sep' && (e as { text?: string }).text === zhCN.workbench.stopRequested)).toBe(false);
  });

  it('停当前会话仍保留旧语义：activeRunId 为空 ⇒ 不发请求（新参数没把旧口子撑大）', async () => {
    const store = useWorkbenchStore();
    store.es.activeRunId = '';
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => jsonResponse(200, { ok: true }));
    expect(await store.stop()).toBe(false);
    expect(fetchMock.mock.calls.filter((c) => String(c[0]).includes('/stop'))).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// issue #1302 E1 / E4（评审 cp-2612262243）：
//   E1 —— 父 run 结束（`run_end` 把 `activeRunId` 置空）恰恰**就是**「父空闲、子还在跑」那个时刻，
//         旧实现在此刻清名册 + 收面板 ⇒ 「停止」按钮在唯一需要它的状态下不可达。
//   E4 —— 禁用态必须把原因说在面上；全局在途时别的行也不许静默失败。
// 这两组都**必须挂载面板**跑：只调 `store.stop(childId)` 测不出「按钮看不看得见」。
// ---------------------------------------------------------------------------
describe('#1302 E1：父 run 结束后名册保留、停子仍可达', () => {
  const CHILD_SESSION = 'child-sess-0009';

  it('activeRunId 被 run_end 置空后：名册保留、面板仍可见、那一行仍有可用的「停止」，点击打子会话端点', async () => {
    stubRoster({ items: [rosterItem({ childRunId: 'sub-live-aaaa', state: 'running', sessionId: CHILD_SESSION })] });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();
    expect(wrapper.find('[data-testid="delegate-activity-panel"]').exists()).toBe(true);

    // 这一步才是「父空闲」的真实成因（`useEventStream` 在 run_end 里置空 activeRunId）。
    store.es.activeRunId = '';
    await tick(0);

    expect(store.delegateRows, 'E1：父结束但儿子还活着 ⇒ 名册不许被清掉').toHaveLength(1);
    expect(wrapper.find('[data-testid="delegate-activity-panel"]').exists(),
      '还有活态子 ⇒ 面板不得自己收起').toBe(true);
    const stop = wrapper.get('[data-testid="delegate-activity-stop"]');
    expect(stop.attributes('disabled'), '父空闲时按钮必须可用').toBeUndefined();

    await stop.trigger('click');
    await flushPromises();
    await tick(0);
    const stopCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes('/stop'));
    expect(stopCalls).toHaveLength(1);
    expect(String(stopCalls[0][0])).toBe(`/api/sessions/${CHILD_SESSION}/stop`);
  });

  it('父空闲后拉到全终态的名册 ⇒ 面板自己收起、徽标不出、终态行没有「停止」', async () => {
    // ⚠ F2 之后父空闲不轮询，但会**补拉一次**（`useDelegateActivity` 的空闲一次性拉取）⇒ 这一发
    // 就是本用例的「第二发」。上一版在这里还断言了一次「父空闲但面板还挂着」的中间态，那个状态
    // 现在只存在到补拉落地前，且由同组第一条用例负责（那里断言的是名册保留 + 按钮可用）。
    stubRoster(
      { items: [rosterItem({ childRunId: 'sub-live-aaaa', state: 'running', sessionId: CHILD_SESSION })] },
      { items: [rosterItem({ childRunId: 'sub-live-aaaa', state: 'completed', sessionId: CHILD_SESSION, endedAt: 1_700_000_001_000 })], live_count: 0, stale_count: 0 },
    );
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();
    expect(wrapper.find('[data-testid="delegate-activity-panel"]').exists()).toBe(true);

    store.es.activeRunId = ''; // `run_end`：触发一次补拉，拿到的是全终态的名册
    await tick(0);

    expect(store.delegateRows, '名册仍保留（终态行也要看得见）').toHaveLength(1);
    expect(store.delegateLiveCount).toBe(0);
    expect(store.delegateStaleCount).toBe(0);
    expect(wrapper.find('[data-testid="delegate-activity-panel"]').exists(),
      '活态与 stale 都归 0 ⇒ 面板该收起（徽标此时也已不出）').toBe(false);
    expect(wrapper.find('[data-testid="delegate-activity-badge"]').exists(), '徽标同步收起').toBe(false);
    expect(wrapper.findAll('[data-testid="delegate-activity-stop"]')).toHaveLength(0);
  });
});

describe('#1302 E4：禁用原因可见 + 全局在途时其它行不静默', () => {
  it('旧子（名册没有 sessionId）⇒ 按钮禁用，且原因同时写在文案 / title / aria-label 上', async () => {
    stubRoster({ items: [rosterItem({ childRunId: 'sub-legacy-aaa', state: 'running' })] });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();

    const btn = wrapper.get('[data-testid="delegate-activity-stop"]');
    expect(btn.attributes('disabled')).toBeDefined();
    // 禁用了就点不到 ⇒ 只靠 store 里的 alert 永远不可达 ⇒ 原因必须在可见面上。
    // ⚠ 用逐字相等而不是 `not.toContain('停止')`：中文里「无法停止」本身就含「停止」，
    //    子串断言会把这条判据自身打红（踩过）。
    expect(btn.text().trim()).toBe(COPY.stopUnavailable);
    expect(btn.attributes('title')).toContain(COPY.stopUnavailable);
    expect(btn.attributes('aria-label')).toContain(COPY.stopUnavailable);
  });

  it('某一行的停在途 ⇒ 那一行说「停止中…」，其它行同时禁用（不再静默返回 false）', async () => {
    const body = { items: [
      rosterItem({ childRunId: 'sub-live-aaaa', state: 'running', sessionId: 'sess-a' }),
      rosterItem({ childRunId: 'sub-live-bbbb', state: 'running', sessionId: 'sess-b' }),
    ], live_count: 2 };
    // 停子的响应握在手上（不 resolve）⇒ 真的处在「在途」。
    // ⚠ 用「先建 promise、再交出 resolve」而不是 `let f: (()=>void)|null = null`：
    //    后者 TS 会把它窄化成 `never`（在回调里赋值它看不见），`vue-tsc` 直接红。
    let releaseStop: () => void = () => {};
    const stopPending = new Promise<void>((resolve) => { releaseStop = resolve; });
    fetchMock.mockImplementation(async (input: unknown) => {
      if (String(input).includes('/stop')) {
        await stopPending;
        return jsonResponse(200, { ok: true });
      }
      return jsonResponse(200, body);
    });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();

    const rows = wrapper.findAll('[data-testid="delegate-activity-stop"]');
    expect(rows).toHaveLength(2);
    await rows[0].trigger('click');
    await flushPromises();

    const inflight = wrapper.findAll('[data-testid="delegate-activity-stop"]');
    expect(inflight[0].text(), '发起那一行显示在途').toContain(COPY.stopping);
    expect(inflight[0].attributes('disabled')).toBeDefined();
    expect(inflight[1].attributes('disabled'), '另一行也必须禁用（点了只会静默 false）').toBeDefined();
    // F4（评审 cp-2612262331）：这一行的禁用原因也必须在**可见面**上（上一版只断言了 disabled，
    // 按钮仍写着「停止」、title 空 ⇒ 按不动但不知为何）。
    expect(inflight[1].text().trim()).toBe(COPY.stopBusyOther);
    expect(inflight[1].attributes('title')).toContain(COPY.stopBusyOther);
    expect(inflight[1].attributes('aria-label'), 'aria-label 要带上原因（读屏用户也要知道为什么）')
      .toContain(COPY.stopBusyOther);

    releaseStop();
    await flushPromises();
    await tick(0);
    const after = wrapper.findAll('[data-testid="delegate-activity-stop"]');
    expect(after[1].attributes('disabled')).toBeUndefined();
    expect(after[0].attributes('disabled'), 'A 那一行本身也恢复可用（名册里它还是 running）').toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// issue #1302 F1 / F3（评审 cp-2612262331）：上一轮的 stub 太干净（没有 `activity.stale`、
// 没有 `live_count`/`stale_count`）⇒ 真实的 stale 形状下入口照样被收掉（假绿）。
// 这一组一律用**后端真实响应形状**：条目带 `activity.stale=true`、`live_count:0`、`stale_count:1`。
// ---------------------------------------------------------------------------
describe('#1302 F1：真实 stale 形状（live_count=0 + stale_count=1）下入口仍可达', () => {
  const CHILD_SESSION = 'child-sess-0009';

  /** 一条被服务端判为 stale 的名册行（父已终态而名册还写着 running）。 */
  function staleItem(overrides: Record<string, unknown> = {}) {
    return rosterItem({
      childRunId: 'sub-orphan-aaaa',
      state: 'running',
      sessionId: CHILD_SESSION,
      activity: { kind: 'tool', tool: 'edit', args: 'src/a.ts', turns: 1, at: 1_700_000_000_500, stale: true },
      ...overrides,
    });
  }

  it('徽标可见、面板可见、标题说「1 个状态未知」、那一行有可用的「停止」，点击打子会话 stop', async () => {
    // ⚠ G4（评审 cp-2612270002）+ H3（评审 cp-2612270024）：这是**切片后的真实形状**——
    // `page_size: 1 / total: 2 / total_pages: 2`，当前页只有 1 行 stale，而全名册 `stale_count: 2`。
    // 上一版写成 `page_size:10 / total:2 / total_pages:1` 却只回 1 条（自相矛盾的分页元数据），
    // 而且「聚合值」与「本页现算」恰好同值时根本测不出接线走的是哪条。
    stubRoster({
      items: [staleItem()],
      skipped: 0,
      live_count: 0,
      stale_count: 2,
      pagination: { page: 1, page_size: 1, total: 2, total_pages: 2 },
    });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);

    // 徽标：`live_count` 为 0 也必须在（它是面板唯一的入口）
    const badge = wrapper.find('[data-testid="delegate-activity-badge"]');
    expect(badge.exists(), 'F1：stale_count>0 ⇒ 徽标不得被 live_count=0 收掉').toBe(true);
    expect(store.delegateStaleCount, 'G4：走的是**服务端聚合**（本页现算只会得到 1）').toBe(2);
    expect(badge.attributes('aria-label'), '徽标说的是聚合数').toContain('2 个状态未知');
    // ⚠ 徽标上的**可见数字**仍是「子任务 ?」——这是设计选择，不是漏改：stale 是「状态未知」不是
    //   「在跑」，把聚合的 2 直接印成「2 个子任务」会把孤儿谎报成在跑（拿 ⚪ 冒充 ●）。数字走
    //   aria-label / title / 面板标题（读屏与悬停拿得到精确数），可见文案只说「不知道」。
    expect(visibleHtml(badge)).toContain(COPY.titleUnknown);
    expect(visibleHtml(badge)).not.toContain('子任务 2');
    expect(store.delegatePagination, 'H3：分页元数据按服务端回显（当前页 1/2，没被误夹页）')
      .toMatchObject({ page: 1, page_size: 1, total: 2, total_pages: 2 });

    store.toggleDelegatePanel();
    await nextTick();
    const panel = wrapper.find('[data-testid="delegate-activity-panel"]');
    expect(panel.exists(), 'F1：stale 行就是要点的那一行 ⇒ 面板必须挂得住').toBe(true);
    expect(visibleHtml(panel)).toContain(COPY.panelTitleStale.replace('{count}', '2'));

    // 父空闲（`run_end` 已把 activeRunId 置空）——评审点名的那个状态
    store.es.activeRunId = '';
    await tick(0);
    expect(store.delegateRows, '名册不许被清空').toHaveLength(1);
    const stop = wrapper.get('[data-testid="delegate-activity-stop"]');
    expect(stop.attributes('disabled'), 'stale 的活态行就是要停的孤儿 ⇒ 必须可点').toBeUndefined();

    await stop.trigger('click');
    await flushPromises();
    await tick(0);
    const stopCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes('/stop'));
    expect(stopCalls).toHaveLength(1);
    expect(String(stopCalls[0][0])).toBe(`/api/sessions/${CHILD_SESSION}/stop`);
  });

  it('活态与 stale 都归 0 ⇒ 面板自己收起、徽标也不出（不许留一条关不掉的孤儿面板）', async () => {
    stubRoster(
      {
        items: [staleItem()], skipped: 0, live_count: 0, stale_count: 1,
        pagination: { page: 1, page_size: 10, total: 1, total_pages: 1 },
      },
      {
        // 第二发：孤儿被收敛成终态 ⇒ 两个计数都是 0
        items: [staleItem({ state: 'cancelled', endedAt: 1_700_000_002_000,
          activity: { kind: 'none', turns: null, stale: false } })],
        skipped: 0, live_count: 0, stale_count: 0,
        pagination: { page: 1, page_size: 10, total: 1, total_pages: 1 },
      },
    );
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();
    expect(wrapper.find('[data-testid="delegate-activity-panel"]').exists()).toBe(true);

    await tick(2_000); // 父还活着 ⇒ 正常轮询的第二发
    expect(store.delegateLiveCount).toBe(0);
    expect(store.delegateStaleCount, 'stale_count 也要进 store（面板/徽标共用同一个数）').toBe(0);
    expect(wrapper.find('[data-testid="delegate-activity-panel"]').exists(), '两者都归 0 ⇒ 收起').toBe(false);
    expect(wrapper.find('[data-testid="delegate-activity-badge"]').exists(), '徽标同步消失').toBe(false);
  });

  it('F3：父空闲（activeRunId 已空）时点「查看」，抽屉拿到的是**保留的**父 run id', async () => {
    stubRoster({
      items: [staleItem()], skipped: 0, live_count: 0, stale_count: 1,
      pagination: { page: 1, page_size: 10, total: 1, total_pages: 1 },
    });
    const store = useWorkbenchStore();
    driveDelegateCard(store);
    const wrapper = mountSurface();
    await tick(0);
    store.toggleDelegatePanel();
    await nextTick();
    store.es.activeRunId = ''; // `run_end` 之后
    await tick(0);

    await wrapper.get('.delegate-activity-view').trigger('click');
    await nextTick();
    expect(store.delegateViewer, '抽屉要打开').not.toBeNull();
    expect(store.delegateViewer!.parentRunId,
      'F3：不能拿 `es.activeRunId`（此刻是空串）⇒ 后端要求合法父 run id，传空串就 400')
      .toBe(PARENT);
    await tick(0);
    const transcript = fetchMock.mock.calls.map((c) => String(c[0])).find((u) => u.includes('/delegates/sub-orphan-aaaa'));
    expect(transcript, '抽屉真的去拉了账本').toBeDefined();
    expect(transcript).toContain(`runId=${PARENT}`);
  });
});
