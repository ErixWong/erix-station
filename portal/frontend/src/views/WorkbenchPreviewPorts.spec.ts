// 工作台「预览端口」区块单测（#246 交付② 单 B）。装配风格照 WorkbenchView.spec.ts：
// 真实 i18n 单例 + createAppRouter(createMemoryHistory()) + 按 URL 分派的 fetch 桩。
// 钉四条：① 进视图就拉 GET /api/me/ports（折叠也拉）；② **未点击不得请求签票**（防预取）；
// ③ 点击才签票、且签的是列表行的 id、新标签地址是带票的预览地址（当前页 URL 上不出现 ticket）；
// ④ 空列表（admin/未分段）与加载失败都有可见反馈，state 文案不写「健康/运行中」。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory } from 'vue-router';
import WorkbenchView from './WorkbenchView.vue';
import { createAppRouter } from '../router';
import { useAuthStore, type AuthUser } from '../stores/auth';
import { i18n, setLocale } from '../i18n';

const FDE_USER = {
  id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice', auth_source: 'local',
} as AuthUser;
// issue #308（M3）：原夹具是「无工位管理员」（`admin` 且 `fde_name=null`）——#334 的准入闸
//（lib/workbenchGate.ts，#648 起判据是 `!fde_name`，与 role 无关 ⇒ 改写去 /admin）之后这个形状
// **进不到工作台**，拿它当夹具等于给不可达状态做覆盖。换成第 ② 类人（`admin` **且**有工位，闸放行）：
// 他同样能走到「端口列表为空」这条路径（尚未分段），空态覆盖因此保住。
const ADMIN_WITH_SEAT = {
  id: 'u0', login: 'root', display_name: 'Root', role: 'admin', role_id: 'r-admin', role_name: 'admin', is_admin: true, fde_name: 'root', auth_source: 'local',
} as AuthUser;
// B-1：桩里的目录必须属于当前挂载者（`loadApplications` 按 actor 筛行），故在回包里补 owner_user_id。
const APPLICATIONS = [{ name: 'demo', cwd: '~/projects/demo', running_count: 0, queued_count: 0 }];

const UUID_22000 = 'aaaaaaaa-0000-4000-8000-000000002200';
const UUID_22001 = 'aaaaaaaa-0000-4000-8000-000000002201';
const UUID_22002 = 'aaaaaaaa-0000-4000-8000-000000002202';

function portRow(id: string, port: number, state: string, cwd: string | null = null) {
  return {
    id,
    port,
    hostname: `alice-p-${port}.fde.erix.vip`,
    url: `http://alice-p-${port}.fde.erix.vip:8090`,
    state,
    scope: 'fde',
    role: 'spare',
    exposure: 'private',
    // ⚠ 新后端恒带 `observed` 键（值可为 null）。#468 追加 A 后侧栏只剩进程监听面板，行得**带观测**才画得出来；
    // cwd 取工作台当前项目（APPLICATIONS[0].cwd = ~/projects/demo），否则会被 #468 D1 的「只看当前项目」筛掉。
    observed: cwd === null ? null : {
      pid: 412, cwd, cmd: 'node vite', branch: null, started_at: null, observed_at: new Date().toISOString(),
    },
  };
}

const THREE_PORTS = [
  portRow(UUID_22000, 22000, 'allocated', '~/projects/demo'),
  portRow(UUID_22001, 22001, 'active', '~/projects/demo'),
  portRow(UUID_22002, 22002, 'active', '~/projects/demo'),
];

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

type Handler = (url: string, init?: RequestInit) => Response | undefined;

/** 挂载工作台：/api/me/ports 由 handler 决定，其余走工作台自身需要的最小集合。 */
async function mountWorkbench(user: AuthUser, portsHandler: Handler) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const handled = portsHandler(url, init);
    if (handled) return handled;
    if (url.startsWith('/api/me')) return jsonResponse(200, { user });
    if (url.startsWith('/api/applications')) return jsonResponse(200, { dirs: APPLICATIONS.map((a) => ({ owner_user_id: user.id, ...a })) });
    if (url.startsWith('/api/sessions')) return jsonResponse(200, { items: [] });
    return jsonResponse(404, { error: { code: 'not_found', message: 'not found' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  const auth = useAuthStore();
  auth.user = user;
  auth.ready = true; // 守卫不再打 /api/me
  const router = createAppRouter(createMemoryHistory());
  router.push('/');
  await router.isReady();
  const wrapper = mount(WorkbenchView, { global: { plugins: [pinia, router, i18n] }, attachTo: document.body });
  await flushPromises();
  return { wrapper, fetchMock };
}

/** 假标签：jsdom 的 window.open 未实现（返回 null），必须桩掉才能断言「新标签的地址」。 */
function stubOpen() {
  const tabs: Array<{ location: { href: string }; opener?: unknown; close: ReturnType<typeof vi.fn> }> = [];
  vi.stubGlobal('open', vi.fn(() => {
    const tab = { location: { href: '' }, opener: {}, close: vi.fn() };
    tabs.push(tab);
    return tab;
  }));
  return tabs;
}

/**
 * 侧栏唯一的端口折叠条。⚠ #468 追加 A：原先这里是「端口池」折叠条 `preview-ports-toggle`，
 * 那块面板已退役（用户裁定只保留折叠条上的「端口池 总量/空闲」两个数）⇒ 现在只有进程监听那一条。
 * 行集也不再是「全量池行」而是「当前项目 + 未知项目的在用行」（#468 D1）。
 */
function toggle(wrapper: VueWrapper) {
  return wrapper.get('[data-test="process-watch-toggle"]');
}

beforeEach(() => {
  localStorage.clear();
  setLocale('zh-CN');
  document.body.innerHTML = '';
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('工作台 · 预览端口区块', () => {
  it('进视图即拉 GET /api/me/ports（不展开始终拉一次），折叠条报条数；未点击绝不签票', async () => {
    const { wrapper, fetchMock } = await mountWorkbench(FDE_USER, (url, init) => {
      if (url === '/api/me/ports' && !init?.method) return jsonResponse(200, { items: THREE_PORTS });
      if (/preview-ticket$/.test(url)) {
        throw new Error(`未点击就签了票：${url}（ticket 60 秒过期且一次性，不许预取）`);
      }
      return undefined;
    });
    try {
      expect(fetchMock.mock.calls.filter(([url]) => String(url) === '/api/me/ports')).toHaveLength(1);
      const bar = toggle(wrapper);
      // #468 追加 A：折叠条只剩一条（进程监听），条数 + 池用量两个数都在它身上
      expect(bar.text()).toContain('进程监听（3 个）');
      expect(wrapper.get('[data-test="pool-usage"]').text()).toBe('端口池 3/0');
      expect(bar.attributes('aria-expanded')).toBe('false');
      // 防预取：整个面板只打过列表端点，一条 POST 都没有
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
    } finally {
      wrapper.unmount();
    }
  });

  it('展开：3 条 items ⇒ 3 行，port/hostname/state 齐；state 文案不出现「健康/运行中」', async () => {
    const { wrapper } = await mountWorkbench(FDE_USER, (url, init) =>
      url === '/api/me/ports' && !init?.method ? jsonResponse(200, { items: THREE_PORTS }) : undefined);
    try {
      await toggle(wrapper).trigger('click');
      const rows = wrapper.findAll('[data-test="preview-port-row"]');
      expect(rows).toHaveLength(3);
      expect(rows.map((row) => row.get('[data-test="preview-port-value"]').text()))
        .toEqual(['22000', '22001', '22002']);
      expect(rows[0].get('[data-test="preview-port-hostname"]').text())
        .toBe('alice-p-22000.fde.erix.vip');
      const states = rows.map((row) => row.get('[data-test="preview-port-state"]'));
      // issue #308：端口段搬进左侧栏（最窄档内容宽约 163px）后行内只放**短**标签
      // ——长口径「已放行过（仅表示首次放行过）」单格就约 168px，装不下。
      // 判据仍承重：短标签逐字 + **完整口径必须仍可达**（title/aria-label），两条缺一就退化成「只有短词/只有颜色」。
      expect(states.map((node) => node.text())).toEqual(['待首次访问', '已放行过', '已放行过']);
      const fullLabels = [
        '已分配 · 待首次访问',
        '已放行过（仅表示首次放行过）',
        '已放行过（仅表示首次放行过）',
      ];
      expect(states.map((node) => node.attributes('title'))).toEqual(fullLabels);
      expect(states.map((node) => node.attributes('aria-label'))).toEqual(fullLabels);
      for (const node of states) {
        // 可见文本与完整口径都不许写「健康/运行中」（§4.7a）
        const text = `${node.text()} ${node.attributes('title')}`;
        expect(text).not.toMatch(/健康/);
        expect(text).not.toMatch(/运行中/);
      }
      // 4 列表格形态在侧栏里装不下（§3.1）⇒ 工作台走 variant='list'
      expect(wrapper.find('[data-test="preview-ports-table"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="preview-ports-list"]').exists()).toBe(true);
    } finally {
      wrapper.unmount();
    }
  });

  it('点第 2 行「打开预览」：POST 该行的 allocation id，新标签地址 = <url>/?preview_ticket=…，当前页 URL 不留票', async () => {
    const { wrapper, fetchMock } = await mountWorkbench(FDE_USER, (url, init) => {
      if (url === '/api/me/ports' && !init?.method) return jsonResponse(200, { items: THREE_PORTS });
      if (url === `/api/ports/${UUID_22001}/preview-ticket` && init?.method === 'POST') {
        return jsonResponse(201, {
          ticket: 'pt_22001',
          url: 'http://alice-p-22001.fde.erix.vip:8090/?preview_ticket=pt_22001',
          expires_in: 60,
        });
      }
      return undefined;
    });
    const tabs = stubOpen();
    try {
      await toggle(wrapper).trigger('click');
      expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);

      await wrapper.findAll('[data-test="preview-port-open"]')[1].trigger('click');
      await flushPromises();

      expect(fetchMock.mock.calls.filter(([url]) => /preview-ticket$/.test(String(url))))
        .toHaveLength(1);
      expect(String(fetchMock.mock.calls.find(([url]) => /preview-ticket$/.test(String(url)))![0]))
        .toBe(`/api/ports/${UUID_22001}/preview-ticket`);
      expect(tabs).toHaveLength(1);
      expect(tabs[0]!.location.href).toBe('http://alice-p-22001.fde.erix.vip:8090/?preview_ticket=pt_22001');
      // ticket 不许进当前页 URL（面板所在的工作台地址不该出现票）
      expect(window.location.href).not.toContain('preview_ticket');
    } finally {
      wrapper.unmount();
    }
  });

  it('签票失败（429 rate_limited）：先同步开的空白标签收回去，面板显示错误码与原文', async () => {
    const { wrapper } = await mountWorkbench(FDE_USER, (url, init) => {
      if (url === '/api/me/ports' && !init?.method) return jsonResponse(200, { items: THREE_PORTS });
      if (/preview-ticket$/.test(url) && init?.method === 'POST') {
        return jsonResponse(429, { error: { code: 'rate_limited', message: '预览 ticket 签发过于频繁，请稍后再试' } });
      }
      return undefined;
    });
    const tabs = stubOpen();
    try {
      await toggle(wrapper).trigger('click');
      await wrapper.findAll('[data-test="preview-port-open"]')[0].trigger('click');
      await flushPromises();
      expect(wrapper.get('[data-test="preview-ticket-error"]').text())
        .toContain('签发预览通行票失败（rate_limited）：预览 ticket 签发过于频繁');
      // 点击手势内同步开的空白标签：签票失败必须被收回，且从没被填上预览地址
      expect(tabs).toHaveLength(1);
      expect(tabs[0]!.location.href).toBe('');
      expect(tabs[0]!.close).toHaveBeenCalledTimes(1);
    } finally {
      wrapper.unmount();
    }
  });

  it('列表为空（有工位但平台尚未分段）⇒ 侧栏不再出现端口区块（池面板已退役，无观测也不谎报）', async () => {
    const { wrapper } = await mountWorkbench(ADMIN_WITH_SEAT, (url, init) =>
      url === '/api/me/ports' && !init?.method ? jsonResponse(200, { items: [] }) : undefined);
    try {
      // #468 追加 A：原本这里钉的是「折叠条不带条数 + 展开是空态而不是空白」。池面板退役后，
      // 空列表 = 无池 = 没有任何可报事实 ⇒ 整段退场（**新后端也无从判断 null 的含义**）。
      // 断言没删，只是换成新形态下同样承重的三件事：无折叠条 / 无假的池用量 / 不签票。
      expect(wrapper.find('[data-test="process-watch-toggle"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="pool-usage"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="preview-ports-toggle"]').exists()).toBe(false); // 退役的钩子不许复活
      expect(wrapper.find('[data-test="preview-ports-table"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain('0/0');
    } finally {
      wrapper.unmount();
    }
  });

  it('#468 S5b（从 erix 线搬来）：池里有地址但没人在听 ⇒ 折叠条不带条数（只报「端口池 3/3」），展开是空态而不是空白', async () => {
    // 与上一条不同的形状：**有池、有 observed 键、但值全 null** ⇒ 观测可用、行数=0。
    // 侧栏现在只剩进程监听面板（D1：只收真有进程的行）⇒ 条数必须退场，但池用量照旧要报。
    const { wrapper } = await mountWorkbench(FDE_USER, (url, init) =>
      url === '/api/me/ports' && !init?.method
        ? jsonResponse(200, { items: THREE_PORTS.map((r) => ({ ...r, observed: null })) })
        : undefined);
    try {
      const bar = toggle(wrapper);
      expect(bar.text()).toContain('进程监听情况');
      expect(bar.text()).not.toContain('（'); // 无进程 ⇒ 不带「（N 个）」
      expect(wrapper.get('[data-test="pool-usage"]').text()).toBe('端口池 3/3');
      await bar.trigger('click');
      await flushPromises();
      // 一行进程都没有 ⇒ 空态文案说「当前项目里没有进程在监听」，不是空白
      expect(wrapper.find('[data-test="preview-port-row"]').exists()).toBe(false);
      expect(wrapper.get('[data-test="preview-ports-empty"]').text()).toContain('当前项目里没有进程在监听');
    } finally {
      wrapper.unmount();
    }
  });

  it('列表加载失败：折叠条标出「加载失败」，展开显示错误码 + 原文（重试按钮已退场）', async () => {
    let calls = 0;
    const { wrapper } = await mountWorkbench(FDE_USER, (url, init) => {
      if (url === '/api/me/ports' && !init?.method) {
        calls += 1;
        return jsonResponse(503, { error: { code: 'db_unavailable', message: '数据库暂时不可用' } });
      }
      return undefined;
    });
    try {
      expect(calls).toBe(1);
      // #468 追加 A：折叠条文案不再自带「加载失败」（那是退役的池折叠条的口径），
      // 但**折叠条必须在**且展开后必须给错误块 —— 否则侧栏对失败完全静默；池用量数字则必须缺席。
      expect(toggle(wrapper).text()).toContain('进程监听');
      expect(wrapper.find('[data-test="pool-usage"]').exists()).toBe(false);
      await toggle(wrapper).trigger('click');
      expect(wrapper.get('[data-test="preview-ports-error"]').text())
        .toBe('预览端口加载失败（db_unavailable）：数据库暂时不可用');
      // 重试按钮已退场（自动轮询接管）；30s 定时器不在测试里等，只钉「按钮不再渲染」
      expect(wrapper.find('[data-test="preview-ports-retry"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });
});

// ---------------------------------------------------------------------------
// issue #308：区块从「顶栏与 main 之间的全宽横条」搬进左侧栏底部（aside 内的底部堆叠区），
// 与文件树各自折叠。本套件钉搬迁的**结构事实**（工单 §五.6 的可判形式）与那条不得破坏的标记契约。
// ---------------------------------------------------------------------------
describe('工作台 · 预览端口段已搬进左栏（issue #308）', () => {
  it('折叠条在 aside 的底部栈里；header 之后直接是 main（横条确已消失）；标记仍唯一', async () => {
    const { wrapper } = await mountWorkbench(FDE_USER, (url, init) =>
      url === '/api/me/ports' && !init?.method ? jsonResponse(200, { items: THREE_PORTS }) : undefined);
    try {
      const bar = toggle(wrapper);
      // ① 标记契约（#468 追加 A 换形）：侧栏恒有**且只有一条**端口折叠条 = `process-watch-toggle`；
      //    退役的 `preview-ports-toggle` 必须彻底消失（不留第二份，也不许偷偷复活成别名）。
      expect(wrapper.find('[data-test="process-watch-toggle"]').exists()).toBe(true);
      expect(document.querySelectorAll('[data-test="process-watch-toggle"]')).toHaveLength(1);
      expect(document.querySelectorAll('[data-test="preview-ports-toggle"]')).toHaveLength(0);
      // ② 位置：在 aside 内的底部堆叠区里（与文件树同栈）
      expect(bar.element.closest('aside')).not.toBeNull();
      expect(bar.element.closest('[data-test="sidebar-bottom-stack"]')).not.toBeNull();
      // ③ 结构判据：header 的下一个兄弟就是 main ⇒ 顶栏与消息流之间不再有端口区块
      expect(wrapper.get('header').element.nextElementSibling!.tagName.toLowerCase()).toBe('main');
      // ④ 消息流那一栏（aside 的兄弟 section）里没有端口面板（面板只在侧栏里）
      expect(wrapper.get('main > section').element.querySelector('[data-test="preview-ports-panel-body"]')).toBeNull();
      // ⑤ 三个几何钩子在工作台 DOM 上都在
      expect(wrapper.find('[data-test="sidebar-aside"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="sidebar-session-list"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="sidebar-bottom-stack"]').exists()).toBe(true);
      // ⑥ 默认折叠（搬进侧栏不改变默认态）
      expect(bar.attributes('aria-expanded')).toBe('false');
      // ⑦（主 agent 补的覆盖缺口）`<aside>` 自己不再是滚动容器 —— 滚动预算只许两处（列表段 + 底部栈）。
      //    变异取证：本条不存在时，把 aside 的 `overflow-hidden` 改回 `overflow-y-auto` ⇒ 66 条全绿（抓不住），
      //    补上后 ⇒ 恰本条红 ⇒ 「三层滚动不打架」在 aside 这一层第一次有牙。
      const aside = wrapper.get('aside').element;
      expect(aside.classList.contains('overflow-hidden')).toBe(true);
      for (const cls of ['overflow-y-auto', 'overflow-auto', 'overflow-scroll']) {
        expect(aside.classList.contains(cls)).toBe(false);
      }
    } finally {
      wrapper.unmount();
    }
  });
});

describe('工作台 · #286 告知链（人侧界面不再出现技术告知）', () => {
  it('#286：Cookie 告知已不在人侧界面（告知链收敛到 agent 侧 AGENTS.md）', async () => {
    const { wrapper } = await mountWorkbench(FDE_USER, (url, init) =>
      url === '/api/me/ports' && !init?.method ? jsonResponse(200, { items: THREE_PORTS }) : undefined);
    try {
      await toggle(wrapper).trigger('click');
      expect(wrapper.find('[data-test="preview-cookie-notice"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain('Cookie');
    } finally {
      wrapper.unmount();
    }
  });
});
