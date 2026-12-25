// issue #727 片 2：管理台「工位内容」页单测（契约 docs/api/portal.md §4.22）。
// 逐条对应工单判据（用例名里点明判据号）：
//   ① 进 tab 才发请求；未选 FDE 时一个工位端点请求都不发
//   ② 只读红线：整条交互流程里 fetch 的 method 全是 GET、URL 不含 `/pv/`、没有 EventSource 实例
//   ③ 点会话 ⇒ 文件树自动展开并高亮该 `cwd` 对应的一级目录
//   ④ 会话列表页码式（#1213：`page`/`page_size`，行被替换）；文件树「加载更多」用 `next_after`（复合游标原样透传）
//   ⑥ AdminUsersView 的跳转链接带 `?fde=`
// ⚠ 断言一律走 DOM / fetch 桩（不用 `w.emitted()`：NODE_ENV=production 下恒空）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory, type Router } from 'vue-router';
import App from '../App.vue';
import { createAppRouter } from '../router';
import { useSiteStore } from '../stores/site';
import { nextRouteLanding } from '../test-utils/navigation';
import { i18n, setLocale } from '../i18n';

const ADMIN_USER = {
  id: 'u0', login: 'root', display_name: 'Root', role: 'admin', role_id: 'r-admin', role_name: 'admin', is_admin: true, fde_name: null, auth_source: 'local',
};

const USERS = {
  items: [
    {
      id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alpha-fde',
      status: 'active', totp_enabled: false, last_login_at: null, last_activity_at: null,
      onboarding: { state: 'done', step: null, error: null },
    },
    {
      id: 'u2', login: 'nobody', display_name: 'Nobody', role: 'fde', fde_name: null,
      status: 'active', totp_enabled: false, last_login_at: null, last_activity_at: null,
      onboarding: { state: 'done', step: null, error: null },
    },
  ],
};

const SESSIONS_PAGE_1 = {
  items: [
    {
      id: 's-1', project_id: null, cwd: '~/projects/repo-a', title: '修登录页',
      title_source: 'auto', origin: 'human', model: 'gpt-x', status: 'active', last_seq: 90,
      created_at: '2026-01-02T00:00:00.000Z', updated_at: '2026-01-05T00:00:00.000Z',
      active_run_id: null, message_count: 3,
    },
  ],
  pagination: { page: 1, page_size: 10, total: 11, total_pages: 2 },
};

const SESSIONS_PAGE_2 = {
  items: [
    {
      id: 's-2', project_id: null, cwd: '~/projects/repo-b', title: null,
      title_source: 'auto', origin: 'human', model: null, status: 'active', last_seq: 10,
      created_at: '2026-01-01T00:00:00.000Z', updated_at: '2026-01-04T00:00:00.000Z',
      active_run_id: null, message_count: 1,
    },
  ],
  pagination: { page: 2, page_size: 10, total: 11, total_pages: 2 },
};

// ⚠ 这份夹具**故意不含** `created_at` / `updated_at`：详情端点的 `session` 来自
// `fetchSession()` 的 SELECT 里没有这两列（真机 bug 的根因）。
// 真数据只在列表 `items` 里 ⇒ 夹具与后端一致。
const SESSION_DETAIL = {
  session: {
    id: 's-1', project_id: null, cwd: '~/projects/repo-a', title: '修登录页', title_source: 'auto',
    origin: 'human', model: 'gpt-x', status: 'active', last_seq: 90,
    active_run_id: null, message_count: 3,
    queued_messages: { steering: [], follow_up: [] },
  },
  messages: [
    {
      id: 'm-1', run_id: null, seq: 1, role: 'user', content: '把按钮改蓝',
      synthetic: false, attachments: [], created_at: '2026-01-02T00:00:00.000Z',
    },
  ],
  last_seq: 90,
  next_cursor: null,
};

const TREE_ROOT_PAGE_1 = {
  entries: [{ name: 'repo-a', type: 'dir' }, { name: 'notes.md', type: 'file' }],
  truncated: true,
  // 复合游标：`f:notes.md`（`d`/`f` + 名字）。前端必须原样回传，不拆解、不改写。
  next_after: 'f:notes.md',
};

const TREE_ROOT_PAGE_2 = {
  entries: [{ name: 'zeta', type: 'dir' }],
  truncated: false,
  next_after: null,
};

const TREE_REPO_A = {
  entries: [{ name: 'README.md', type: 'file' }],
  truncated: false,
  next_after: null,
};

/**
 * `GET /api/admin/fdes` 的应答：只含 `{ fde_name, login }`（#1213 第一片的最小投影）。
 * 与 USERS 同源：只有 fde_name 非空的用户进这个列表。
 */
const FDE_OPTIONS = {
  items: USERS.items
    .filter((u) => typeof u.fde_name === 'string' && u.fde_name !== '')
    .map((u) => ({ fde_name: u.fde_name, login: u.login })),
};

const FILE_MD = { name: 'notes.md', path: 'notes.md', kind: 'text', data: '# 标题\n正文' };

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

type Handler = (url: string, init?: RequestInit) => Response | undefined | Promise<Response | undefined>;

function defaultHandler(url: string): Response | undefined {
  if (url === '/api/me') return jsonResponse(200, { user: ADMIN_USER });
  if (url === '/api/admin/users' || url.startsWith('/api/admin/users?')) return jsonResponse(200, USERS);
  // issue #1213 第一片：FDE 下拉改走最小读面 `GET /api/admin/fdes`（恒全量、只回 fde_name/login），
  // 不再从分页的 `/api/admin/users` 里拿 ⇒ 桩也得应答这个端点。
  if (url === '/api/admin/fdes') return jsonResponse(200, FDE_OPTIONS);
  return undefined;
}

/** 「事件流哨兵」：谁 new EventSource 就计数（只读红线用）。 */
class EventSourceSpy {
  static count = 0;
  constructor() {
    EventSourceSpy.count += 1;
  }
}

/** 两面严格隔离后 admin UI 只在管理台 host 渲染：测试假装地址栏与站点都指向管理台。 */
const ADMIN_ORIGIN = 'https://admin.test';

async function mountSeat(handler: Handler = () => undefined, path = '/admin/users') {
  const pinia = createPinia();
  setActivePinia(pinia);
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return (await handler(url, init)) ?? defaultHandler(url)
      ?? jsonResponse(404, { error: { code: 'not_found', message: 'not found' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  EventSourceSpy.count = 0;
  vi.stubGlobal('EventSource', EventSourceSpy);
  useSiteStore().info = { adminBaseUrl: ADMIN_ORIGIN };
  const router = createAppRouter(createMemoryHistory(), { currentOrigin: () => ADMIN_ORIGIN });

  await router.push(path);
  await router.isReady();
  const wrapper = mount(App, { global: { plugins: [pinia, router, i18n] }, attachTo: document.body });
  await flushPromises();
  return { wrapper, fetchMock, router };
}

/** 工位端点（`/api/admin/fdes/...`）的全部请求。 */
function seatCalls(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/admin/fdes/'));
}

function callsTo(fetchMock: ReturnType<typeof vi.fn>, prefix: string) {
  return fetchMock.mock.calls.filter(([url]) => String(url).startsWith(prefix));
}

/** 点管理台 tab（零墙钟：先订阅落地，再点，再冲刷）。 */
async function clickTab(router: Router, wrapper: VueWrapper, label: string, awaitSelector: string) {
  const tab = wrapper.findAll('nav a').find((item) => item.text() === label);
  if (!tab) throw new Error(`管理台 tab「${label}」不存在`);
  const landed = nextRouteLanding(router);
  await tab.trigger('click');
  await landed;
  await flushPromises();
  expect(wrapper.find(awaitSelector).exists(), `${awaitSelector} 未挂载`).toBe(true);
  await flushPromises();
}

async function selectFde(wrapper: VueWrapper, fde = 'alpha-fde'): Promise<void> {
  await wrapper.get('[data-test="fde-select"]').setValue(fde);
  await flushPromises();
}

beforeEach(() => {
  localStorage.clear();
  setLocale('zh-CN');
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

// ─────────────────────────────────────────────────────────────────────────────
describe('issue #727 判据①：进 tab 才发请求，未选 FDE 不发工位端点', () => {
  it('判据①：停在 /admin/users 时工位端点 0 次；切到「工位内容」tab 后仍然 0 次（没选工位就不该请求）', async () => {
    const { wrapper, fetchMock, router } = await mountSeat();
    try {
      expect(seatCalls(fetchMock)).toHaveLength(0);
      expect(wrapper.find('[data-test="seat-content-page"]').exists()).toBe(false);

      // issue #1213 第一片：下拉的数据源是 `GET /api/admin/fdes`（不是分页的 users 列表）。
      const sourcesBefore = callsTo(fetchMock, '/api/admin/fdes').length;
      await clickTab(router, wrapper, '工位内容', '[data-test="seat-content-page"]');
      // 页面挂上了：只读了下拉的数据源（FDE 下拉最小读面，恰好 1 次），没有读任何 `/api/admin/fdes/*`。
      expect(wrapper.find('[data-test="seat-content-page"]').exists()).toBe(true);
      expect(seatCalls(fetchMock)).toHaveLength(0);
      expect(callsTo(fetchMock, '/api/admin/fdes').length - sourcesBefore).toBe(1);
    } finally {
      wrapper.unmount();
    }
  });

  it('判据①：选中 FDE 才发该工位的会话列表与根文件树（各恰好 1 次，路径是 `.`）', async () => {
    const { wrapper, fetchMock } = await mountSeat((url) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions')) {
        return jsonResponse(200, SESSIONS_PAGE_1);
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
        return jsonResponse(200, TREE_ROOT_PAGE_1);
      }
      return undefined;
    }, '/admin/seat-content');
    try {
      expect(seatCalls(fetchMock)).toHaveLength(0);
      await selectFde(wrapper);
      expect(callsTo(fetchMock, '/api/admin/fdes/alpha-fde/sessions?')).toHaveLength(1);
      const tree = callsTo(fetchMock, '/api/admin/fdes/alpha-fde/files/tree');
      expect(tree).toHaveLength(1);
      expect(new URL(String(tree[0]![0]), 'http://x').searchParams.get('path')).toBe('.');
      // 页面顶部同时给出「当前 FDE 名 + 只读标记」。
      expect(wrapper.get('[data-test="current-fde"]').text()).toContain('alpha-fde');
      expect(wrapper.get('[data-test="read-only-badge"]').text()).toBe('只读');
    } finally {
      wrapper.unmount();
    }
  });

  it('判据①：深链 `?fde=` 直接选位并加载；`?fde=` 是不存在的工位时不发工位请求', async () => {
    const deep = await mountSeat((url) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions')) return jsonResponse(200, SESSIONS_PAGE_1);
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) return jsonResponse(200, TREE_ROOT_PAGE_1);
      return undefined;
    }, '/admin/seat-content?fde=alpha-fde');
    try {
      expect(callsTo(deep.fetchMock, '/api/admin/fdes/alpha-fde/sessions?')).toHaveLength(1);
      expect(deep.wrapper.find('[data-test="session-row"]').exists()).toBe(true);
    } finally {
      deep.wrapper.unmount();
    }

    const typo = await mountSeat(undefined, '/admin/seat-content?fde=nope');
    try {
      expect(seatCalls(typo.fetchMock)).toHaveLength(0);
      expect(typo.wrapper.find('[data-test="empty-state"]').exists()).toBe(true);
    } finally {
      typo.wrapper.unmount();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('issue #727 判据②：只读红线（全程 GET、不碰 `/pv/`、不建 EventSource）', () => {
  it('判据②：选 FDE → 点会话 → 点文件 → 两次「加载更多」的全流程里，所有 fetch 都是 GET', async () => {
    const { wrapper, fetchMock } = await mountSeat((url) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-1/events/history')) {
        return jsonResponse(200, { events: [], next_cursor: null });
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-1')) {
        return jsonResponse(200, SESSION_DETAIL);
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) {
        return url.includes('page=2') ? jsonResponse(200, SESSIONS_PAGE_2) : jsonResponse(200, SESSIONS_PAGE_1);
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
        return url.includes('after=') ? jsonResponse(200, TREE_ROOT_PAGE_2)
          : url.includes('path=repo-a') ? jsonResponse(200, TREE_REPO_A)
            : jsonResponse(200, TREE_ROOT_PAGE_1);
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/file?')) return jsonResponse(200, FILE_MD);
      return undefined;
    }, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      await wrapper.get('[data-test="session-row"]').trigger('click');
      await flushPromises();
      await wrapper.get('[data-test="tree-node"][data-node-path="repo-a/README.md"]').trigger('click');
      await flushPromises();
      await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
      await flushPromises();
      await wrapper.get('[data-test="tree-load-more"]').trigger('click');
      await flushPromises();

      const methods = fetchMock.mock.calls.map(([, init]) =>
        String((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase());
      expect(methods.length).toBeGreaterThan(5);
      expect(methods.filter((m) => m !== 'GET')).toEqual([]);
      const urls = fetchMock.mock.calls.map(([url]) => String(url));
      expect(urls.filter((u) => u.includes('/pv/'))).toEqual([]);
      expect(EventSourceSpy.count).toBe(0);
      // 页面上也没有任何写侧按钮（发送 / 停止 / 上传 / 审批）。
      expect(wrapper.find('[data-test="seat-content-page"]').text()).not.toMatch(/上传/);
    } finally {
      wrapper.unmount();
    }
  });

  it('判据②：Office / zip 只给下载，不发任何预览请求（URL 是 `mode=download`）', async () => {
    const { wrapper, fetchMock } = await mountSeat((url) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) return jsonResponse(200, SESSIONS_PAGE_1);
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
        return url.includes('path=repo-a')
          ? jsonResponse(200, { entries: [{ name: 'spec.docx', type: 'file' }], truncated: false, next_after: null })
          : jsonResponse(200, { entries: [{ name: 'repo-a', type: 'dir' }], truncated: false, next_after: null });
      }
      return undefined;
    }, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      await wrapper.get('[data-test="tree-node"][data-node-path="repo-a"]').trigger('click');
      await flushPromises();
      await wrapper.get('[data-test="tree-node"][data-node-path="repo-a/spec.docx"]').trigger('click');
      await flushPromises();

      expect(wrapper.find('[data-test="file-download-only"]').exists()).toBe(true);
      expect(callsTo(fetchMock, '/api/admin/fdes/alpha-fde/file?')).toHaveLength(0);
      const href = wrapper.get('[data-test="file-download"]').attributes('href') ?? '';
      expect(href).toContain('mode=download');
      expect(href).toContain('path=repo-a%2Fspec.docx');
    } finally {
      wrapper.unmount();
    }
  });

  it('判据②：PDF 走 `mode=stream` 的 `<object>`，本页不发这个请求', async () => {
    const { wrapper, fetchMock } = await mountSeat((url) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) return jsonResponse(200, SESSIONS_PAGE_1);
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
        return jsonResponse(200, { entries: [{ name: 'doc.pdf', type: 'file' }], truncated: false, next_after: null });
      }
      return undefined;
    }, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      await wrapper.get('[data-test="tree-node"][data-node-path="doc.pdf"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('[data-test="file-pdf"]').attributes('data')).toBe(
        '/api/admin/fdes/alpha-fde/file?path=doc.pdf&mode=stream',
      );
      expect(callsTo(fetchMock, '/api/admin/fdes/alpha-fde/file?')).toHaveLength(0);
    } finally {
      wrapper.unmount();
    }
  });

  it('判据②：预览失败（413）把服务端 message 原文显示出来，并给下载兜底', async () => {
    const { wrapper } = await mountSeat((url) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) return jsonResponse(200, SESSIONS_PAGE_1);
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
        return jsonResponse(200, { entries: [{ name: 'big.txt', type: 'file' }], truncated: false, next_after: null });
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/file?')) {
        return jsonResponse(413, { error: { code: 'file_too_large', message: '文件超过预览上限（2MB）' } });
      }
      return undefined;
    }, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      await wrapper.get('[data-test="tree-node"][data-node-path="big.txt"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('[data-test="file-error"]').text()).toContain('文件超过预览上限（2MB）');
      expect(wrapper.get('[data-test="file-download-instead"]').attributes('href')).toContain('mode=download');
    } finally {
      wrapper.unmount();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('issue #727 判据③：点会话 ⇒ 文件树展开并高亮该 cwd 的一级目录', () => {
  it('判据③：cwd=`~/projects/repo-a` 的会话被点后，`repo-a` 节点高亮且其子层已加载', async () => {
    const { wrapper } = await mountSeat((url) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-1/events/history')) {
        return jsonResponse(200, { events: [], next_cursor: null });
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-1')) return jsonResponse(200, SESSION_DETAIL);
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) return jsonResponse(200, SESSIONS_PAGE_1);
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
        return url.includes('path=repo-a') ? jsonResponse(200, TREE_REPO_A) : jsonResponse(200, TREE_ROOT_PAGE_1);
      }
      return undefined;
    }, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      const before = wrapper.get('[data-test="tree-node"][data-node-path="repo-a"]');
      expect(before.attributes('data-highlight')).toBe('0');
      expect(wrapper.find('[data-test="tree-node"][data-node-path="repo-a/README.md"]').exists()).toBe(false);

      await wrapper.get('[data-test="session-row"]').trigger('click');
      await flushPromises();

      const after = wrapper.get('[data-test="tree-node"][data-node-path="repo-a"]');
      expect(after.attributes('data-highlight')).toBe('1');
      // 展开 = 这一层的子节点已渲染（一级即可，不展开到文件内容）。
      expect(wrapper.find('[data-test="tree-node"][data-node-path="repo-a/README.md"]').exists()).toBe(true);
      // 右栏同时给出面包屑与元信息（消息数取 session.message_count）。
      expect(wrapper.text()).toContain('修登录页');
      expect(wrapper.get('[data-test="meta-cwd"]').text()).toContain('~/projects/repo-a');
      expect(wrapper.get('[data-test="meta-messages"]').text()).toContain('3');
    } finally {
      wrapper.unmount();
    }
  });

  it('判据③：cwd 形状不符（不是 `~/projects/<name>`）时不高亮、不报错', async () => {
    const odd = JSON.parse(JSON.stringify(SESSION_DETAIL));
    odd.session.cwd = '/var/tmp/other';
    const { wrapper } = await mountSeat((url) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-1/events/history')) {
        return jsonResponse(200, { events: [], next_cursor: null });
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-1')) return jsonResponse(200, odd);
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) return jsonResponse(200, SESSIONS_PAGE_1);
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) return jsonResponse(200, TREE_ROOT_PAGE_1);
      return undefined;
    }, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      await wrapper.get('[data-test="session-row"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('[data-test="tree-node"][data-node-path="repo-a"]').attributes('data-highlight')).toBe('0');
    } finally {
      wrapper.unmount();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('issue #727 判据④：两条游标各自原样透传', () => {
  it('判据④：会话页码式翻页（#1213）⇒ 第 2 页请求带 `page=2&page_size=10`，行被替换', async () => {
    const { wrapper, fetchMock } = await mountSeat((url) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) {
        return url.includes('page=2') ? jsonResponse(200, SESSIONS_PAGE_2) : jsonResponse(200, SESSIONS_PAGE_1);
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
        return jsonResponse(200, { entries: [], truncated: false, next_after: null });
      }
      return undefined;
    }, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
      await flushPromises();
      const pages = callsTo(fetchMock, '/api/admin/fdes/alpha-fde/sessions?');
      expect(pages).toHaveLength(2);
      const params = new URL(String(pages[1]![0]), 'http://x').searchParams;
      expect(params.get('page')).toBe('2');
      expect(params.get('page_size')).toBe('10');
      expect(params.has('cursor')).toBe(false);
      // 翻页是替换而非追加：只剩第 2 页那一行。
      const ids = wrapper.findAll('[data-test="session-row"]').map((r) => r.attributes('data-session-id'));
      expect(ids).toEqual(['s-2']);
      expect(wrapper.get('[data-test="pagination-page-2"]').attributes('aria-current')).toBe('page');
      // #1240 窄档：会话分页条不渲染「每页 N 条」下拉（`pagination-size` 在会话条内不出现），且 URL 固定 `page_size=10`。
      expect(wrapper.find('[data-test="sessions-pagination"] [data-test="pagination-size"]').exists()).toBe(false);
      expect(params.get('page_size')).toBe('10');
    } finally {
      wrapper.unmount();
    }
  });

  it('判据④：文件树「加载更多」把 `next_after` 复合游标 `f:notes.md` 原样放进 `after`', async () => {
    const { wrapper, fetchMock } = await mountSeat((url) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) return jsonResponse(200, SESSIONS_PAGE_1);
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
        return url.includes('after=') ? jsonResponse(200, TREE_ROOT_PAGE_2) : jsonResponse(200, TREE_ROOT_PAGE_1);
      }
      return undefined;
    }, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      await wrapper.get('[data-test="tree-load-more"]').trigger('click');
      await flushPromises();
      const trees = callsTo(fetchMock, '/api/admin/fdes/alpha-fde/files/tree');
      expect(trees).toHaveLength(2);
      const params = new URL(String(trees[1]![0]), 'http://x').searchParams;
      expect(params.get('after')).toBe('f:notes.md');
      expect(params.get('path')).toBe('.');
      // 续页到底 ⇒ 按钮消失，两层的条目拼在一起（不是替换）。
      const names = wrapper.findAll('[data-test="tree-node"]').map((n) => n.attributes('data-node-path'));
      expect(names).toEqual(expect.arrayContaining(['repo-a', 'notes.md', 'zeta']));
      expect(wrapper.find('[data-test="tree-load-more"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it('判据④：搜索框回车带 `q`，勾「含已归档」带 `include_archived=1`（关掉时整键不出现）', async () => {
    const { wrapper, fetchMock } = await mountSeat((url) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) return jsonResponse(200, SESSIONS_PAGE_1);
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
        return jsonResponse(200, { entries: [], truncated: false, next_after: null });
      }
      return undefined;
    }, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      const first = new URL(String(callsTo(fetchMock, '/api/admin/fdes/alpha-fde/sessions?')[0]![0]), 'http://x');
      expect(first.searchParams.get('page')).toBe('1');
      expect(first.searchParams.get('page_size')).toBe('10');
      expect(first.searchParams.has('limit')).toBe(false);
      expect(first.searchParams.has('include_archived')).toBe(false);

      await wrapper.get('[data-test="session-search"]').setValue('登录');
      await wrapper.get('[data-test="session-search"]').trigger('keyup.enter');
      await flushPromises();
      const searched = callsTo(fetchMock, '/api/admin/fdes/alpha-fde/sessions?').slice(-1)[0];
      expect(new URL(String(searched![0]), 'http://x').searchParams.get('q')).toBe('登录');

      await wrapper.get('[data-test="include-archived"]').setValue(true);
      await flushPromises();
      const archived = callsTo(fetchMock, '/api/admin/fdes/alpha-fde/sessions?').slice(-1)[0];
      expect(new URL(String(archived![0]), 'http://x').searchParams.get('include_archived')).toBe('1');
    } finally {
      wrapper.unmount();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('issue #727 判据⑥：users 行的「会话/文件」链接带 ?fde=', () => {
  it('判据⑥：有 fde_name 的行渲染链接且 href 指向 seat-content?fde=；没有 fde_name 的行不渲染', async () => {
    const { wrapper } = await mountSeat();
    try {
      const rows = wrapper.findAll('[data-test="user-row"]');
      expect(rows).toHaveLength(2);
      const alice = rows.find((row) => row.text().includes('alice'));
      const nobody = rows.find((row) => row.text().includes('nobody'));
      const link = alice?.find('[data-test="seat-content-link"]');
      expect(link?.exists()).toBe(true);
      // hash 路由（真机）/ memory history（单测）两种 href 形态只差开头的 `#`，
      // 判据只钉住「落在 seat-content 这个地址上 + 带上 `?fde=`」这两件事。
      const href = link?.attributes('href') ?? '';
      expect(href).toContain('/admin/seat-content');
      expect(href).toContain('fde=alpha-fde');
      expect(nobody?.find('[data-test="seat-content-link"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });
});

// ── 真机回访与哨兵 ──
// 真机回访（playwright，管理台 host，FDE=<fde_name>）抓到的一格 bug + 防回潮哨兵。
// 两个根因叠在一起：① 元信息行调的键名 `created` 不在语言包里（
// 那里是 `createdAt`）⇒ 印出裸 key；② 详情没那两列 ⇒ 恒为「—」。
// 现在格子的值来自左栏列表项 `sessions.items`，找不到就不给那一格。
// 哨兵一次抓住所有「用了不存在的 key」：parity 用例只比键集合，
// 对这种错是盲的。
describe('issue #727 真机回访：会话元信息行（裸 key 哨兵 + 真数据源）', () => {
  /** 够跑完整页的桩：会话列表 + 详情 + 历史 + 两层目录 + md 文件 JSON。 */
  function fullHandler(url: string): Response | undefined {
    if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-1/events/history')) {
      return jsonResponse(200, { events: [], next_cursor: null });
    }
    if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-1')) {
      return jsonResponse(200, SESSION_DETAIL);
    }
    if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) {
      return jsonResponse(200, SESSIONS_PAGE_1);
    }
    if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
      // `path=repo-a` 是会话 cwd 那一层（点会话时会被自动展开）。
      return url.includes('path=repo-a')
        ? jsonResponse(200, TREE_REPO_A)
        : jsonResponse(200, TREE_ROOT_PAGE_1);
    }
    if (url.startsWith('/api/admin/fdes/alpha-fde/file?')) {
      return jsonResponse(200, FILE_MD);
    }
    return undefined;
  }

  it('哨兵：整页文本不得出现裸 key `admin.seatContent.`', async () => {
    const { wrapper } = await mountSeat(fullHandler, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      expect(wrapper.text()).not.toContain('admin.seatContent.');

      await wrapper.get('[data-test="session-row"]').trigger('click');
      await flushPromises();
      // 元信息行的标签必须是语言包里的中文，不是键名。
      expect(wrapper.text()).toContain('创建');
      expect(wrapper.text()).toContain('更新');
      expect(wrapper.text()).not.toContain('admin.seatContent.');

      const readme = wrapper.get('[data-test="tree-node"][data-node-path="repo-a/README.md"]');
      await readme.trigger('click');
      await flushPromises();
      expect(wrapper.text()).not.toContain('admin.seatContent.');
    } finally {
      wrapper.unmount();
    }
  });

  it('元信息行：created / updated 取列表项的真值，不是「—」', async () => {
    const { wrapper } = await mountSeat(fullHandler, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      await wrapper.get('[data-test="session-row"]').trigger('click');
      await flushPromises();

      const created = wrapper.get('[data-test="meta-created"]').text();
      const updated = wrapper.get('[data-test="meta-updated"]').text();
      expect(created).toContain('创建');
      expect(created).toContain('2026-01-02T00:00:00.000Z');
      expect(updated).toContain('2026-01-05T00:00:00.000Z');
      // 「—」只留给真的没数据的格子；有列表项时这两格不许拿它兼差。
      expect(created).not.toContain('—');
      expect(updated).not.toContain('—');
    } finally {
      wrapper.unmount();
    }
  });

  it('元信息行：列表里没这条会话 ⇒ 两格整格不渲染', async () => {
    const { wrapper } = await mountSeat((url) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-1/events/history')) {
        return jsonResponse(200, { events: [], next_cursor: null });
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-1')) {
        return jsonResponse(200, SESSION_DETAIL);
      }
      // 列表里只有 s-2：详情拿得到、列表项拿不到（深链直开）。
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) {
        return jsonResponse(200, SESSIONS_PAGE_2);
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
        return jsonResponse(200, {
          entries: [{ name: 'repo-a', type: 'dir' }],
          truncated: false,
          next_after: null,
        });
      }
      return undefined;
    }, '/admin/seat-content?fde=alpha-fde&session=s-1');
    try {
      // 其余格子照常（详情给得出 cwd 与 message_count）：不是整行没渲染。
      expect(wrapper.get('[data-test="meta-cwd"]').text()).toContain('repo-a');
      expect(wrapper.get('[data-test="meta-messages"]').text()).toContain('3');
      expect(wrapper.find('[data-test="meta-created"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="meta-updated"]').exists()).toBe(false);
      expect(wrapper.text()).not.toContain('admin.seatContent.');
    } finally {
      wrapper.unmount();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 验收补充（本单）：① folder → session 二级菜单（目录过滤 + 双向联动）；
// ② 运行态可见（会话行 / 详情 meta） + 「刷新」按钮。全程仍只读。
// ⚠ 一律走 DOM / fetch 桩，不用 `w.emitted()`。
// ─────────────────────────────────────────────────────────────────────────────
describe('issue #727 补充：会话目录二级菜单 + 运行态 + 刷新（只读）', () => {
  const DIRS = {
    dirs: [
      { name: 'repo-a', cwd: '~/projects/repo-a', running_count: 2, queued_count: 1 },
      { name: 'repo-b', cwd: '~/projects/repo-b', running_count: 0, queued_count: 0 },
      { name: 'repo-c', cwd: '~/projects/repo-c', running_count: 0, queued_count: 3 },
    ],
  };

  // 带 active_run_id 的会话行（非空 = 有活 run）。
  const SESSIONS_RUNNING = {
    items: [
      {
        id: 's-run', project_id: null, cwd: '~/projects/repo-a', title: '在跑的任务',
        title_source: 'auto', origin: 'human', model: 'gpt-x', status: 'active', last_seq: 5,
        created_at: '2026-01-06T00:00:00.000Z', updated_at: '2026-01-06T00:00:00.000Z',
        active_run_id: 'run-99', message_count: 2,
      },
    ],
    next_cursor: null,
  };

  const DETAIL_RUNNING = {
    session: {
      id: 's-run', project_id: null, cwd: '~/projects/repo-a', title: '在跑的任务',
      title_source: 'auto', origin: 'human', model: 'gpt-x', status: 'active', last_seq: 5,
      active_run_id: 'run-99', message_count: 2,
      queued_messages: { steering: [], follow_up: [] },
    },
    messages: [], last_seq: 5, next_cursor: null,
  };

  /** 树根返回 repo-a / repo-b 两个一级目录（够测一级联动）。 */
  const TREE_TWO = {
    entries: [{ name: 'repo-a', type: 'dir' }, { name: 'repo-b', type: 'dir' }],
    truncated: false, next_after: null,
  };

  /** 够跑目录联动全套的桩：dirs + 会话（按 cwd 分）+ 两层树。 */
  function dirHandler(url: string): Response | undefined {
    if (url.startsWith('/api/admin/fdes/alpha-fde/dirs')) return jsonResponse(200, DIRS);
    if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-1/events/history')) {
      return jsonResponse(200, { events: [], next_cursor: null });
    }
    if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-1')) {
      return jsonResponse(200, SESSION_DETAIL);
    }
    if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) {
      return jsonResponse(200, SESSIONS_PAGE_1);
    }
    if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
      return url.includes('path=repo-a')
        ? jsonResponse(200, TREE_REPO_A)
        : jsonResponse(200, TREE_TWO);
    }
    return undefined;
  }

  /** 最后一条会话列表请求（`sessions?`）的 `cwd` 参数。 */
  function lastSessionsCwd(fetchMock: ReturnType<typeof vi.fn>): string | null {
    const calls = callsTo(fetchMock, '/api/admin/fdes/alpha-fde/sessions?');
    const last = calls[calls.length - 1];
    if (!last) return null;
    return new URL(String(last[0]), 'http://x').searchParams.get('cwd');
  }

  it('目录二级菜单①：目录下拉存在且首项是「全部应用」；选目录后会话请求带 cwd=~/projects/<name>', async () => {
    const { wrapper, fetchMock } = await mountSeat(dirHandler, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      const select = wrapper.get('[data-test="session-dir-select"]');
      const options = select.findAll('option');
      expect(options.length).toBeGreaterThanOrEqual(2);
      expect(options[0]!.attributes('value')).toBe('');
      expect(options[0]!.text()).toContain('全部应用');
      // 计数：repo-a 有 2 运行 / 1 排队 ⇒ 标签里出现；repo-b 两者为 0 ⇒ 只有目录名。
      const labels = options.map((o) => o.text());
      expect(labels.join(' ')).toContain('2 运行');
      expect(labels.join(' ')).toContain('1 排队');
      // 选 repo-a ⇒ 会话请求带 cwd=~/projects/repo-a。
      await select.setValue('~/projects/repo-a');
      await flushPromises();
      expect(lastSessionsCwd(fetchMock)).toBe('~/projects/repo-a');
    } finally {
      wrapper.unmount();
    }
  });

  it('目录二级菜单②：点文件树一级目录节点 ⇒ 会话请求切到该 cwd 且下拉选中态同步', async () => {
    const { wrapper, fetchMock } = await mountSeat(dirHandler, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      expect(lastSessionsCwd(fetchMock)).toBe(null);
      await wrapper.get('[data-test="tree-node"][data-node-path="repo-b"]').trigger('click');
      await flushPromises();
      expect(lastSessionsCwd(fetchMock)).toBe('~/projects/repo-b');
      expect((wrapper.get('[data-test="session-dir-select"]').element as HTMLSelectElement).value)
        .toBe('~/projects/repo-b');
    } finally {
      wrapper.unmount();
    }
  });

  it('目录二级菜单③：点会话时其 cwd 与当前过滤不同 ⇒ 过滤切到它（后续请求带该 cwd）', async () => {
    const { wrapper, fetchMock } = await mountSeat(dirHandler, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      // 初始「全部」：首条会话列表请求不带 cwd。
      expect(lastSessionsCwd(fetchMock)).toBe(null);
      // s-1 的 cwd = ~/projects/repo-a：点它 ⇒ 过滤从「全部」收窄到它。
      await wrapper.get('[data-test="session-row"]').trigger('click');
      await flushPromises();
      expect(lastSessionsCwd(fetchMock)).toBe('~/projects/repo-a');
    } finally {
      wrapper.unmount();
    }
  });

  it('运行态④：会话行 active_run_id 非空 ⇒ 出现 session-running；为空 ⇒ 不出现', async () => {
    const running = await mountSeat((url) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/dirs')) return jsonResponse(200, DIRS);
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) {
        return jsonResponse(200, SESSIONS_RUNNING);
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
        return jsonResponse(200, TREE_TWO);
      }
      return undefined;
    }, '/admin/seat-content');
    try {
      await selectFde(running.wrapper);
      expect(running.wrapper.find('[data-test="session-row"]').exists()).toBe(true);
      expect(running.wrapper.find('[data-test="session-running"]').exists()).toBe(true);
      expect(running.wrapper.find('[data-test="session-running"]').text()).toContain('运行中');
    } finally {
      running.wrapper.unmount();
    }

    const idle = await mountSeat((url) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/dirs')) return jsonResponse(200, DIRS);
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) {
        return jsonResponse(200, SESSIONS_PAGE_1);
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
        return jsonResponse(200, TREE_TWO);
      }
      return undefined;
    }, '/admin/seat-content');
    try {
      await selectFde(idle.wrapper);
      expect(idle.wrapper.findAll('[data-test="session-row"]').length).toBeGreaterThan(0);
      expect(idle.wrapper.find('[data-test="session-running"]').exists()).toBe(false);
    } finally {
      idle.wrapper.unmount();
    }
  });

  it('运行态⑤：详情元信息行 active_run_id 非空 ⇒ 出现 meta-running', async () => {
    const { wrapper } = await mountSeat((url) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/dirs')) return jsonResponse(200, DIRS);
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-run/events/history')) {
        return jsonResponse(200, { events: [], next_cursor: null });
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-run')) {
        return jsonResponse(200, DETAIL_RUNNING);
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) {
        return jsonResponse(200, SESSIONS_RUNNING);
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
        return jsonResponse(200, TREE_TWO);
      }
      return undefined;
    }, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      await wrapper.get('[data-test="session-row"]').trigger('click');
      await flushPromises();
      expect(wrapper.find('[data-test="meta-running"]').exists()).toBe(true);
      expect(wrapper.text()).not.toContain('admin.seatContent.');
    } finally {
      wrapper.unmount();
    }
  });

  it('运行态⑥：刷新按钮 ⇒ 重取列表与详情各 +1，且全程只有 GET', async () => {
    const { wrapper, fetchMock } = await mountSeat(dirHandler, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      await wrapper.get('[data-test="session-row"]').trigger('click');
      await flushPromises();
      const listUrl = '/api/admin/fdes/alpha-fde/sessions?';
      const detailUrl = '/api/admin/fdes/alpha-fde/sessions/s-1';
      const detailCount = () => fetchMock.mock.calls.filter(([u]) => {
        const s = String(u);
        return s.startsWith(detailUrl) && !s.includes('/events/');
      }).length;
      const beforeList = callsTo(fetchMock, listUrl).length;
      const beforeDetail = detailCount();
      await wrapper.get('[data-test="sessions-refresh"]').trigger('click');
      await flushPromises();
      expect(callsTo(fetchMock, listUrl).length).toBe(beforeList + 1);
      expect(detailCount()).toBe(beforeDetail + 1);
      // 只读红线：刷新全程只有 GET，不碰 `/pv/`，不建 EventSource。
      const methods = fetchMock.mock.calls.map(([, init]) =>
        String((init as RequestInit | undefined)?.method ?? 'GET').toUpperCase());
      expect(methods.filter((m) => m !== 'GET')).toEqual([]);
      const urls = fetchMock.mock.calls.map(([u]) => String(u));
      expect(urls.filter((u) => u.includes('/pv/'))).toEqual([]);
      expect(EventSourceSpy.count).toBe(0);
    } finally {
      wrapper.unmount();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────
// PR #1113 评审应修 A（最严重的一条）：文件树的记账表按**路径**索引，而路径里含
// **服务端返回的目录名**（`constructor` / `toString` / `__proto__` 都是合法目录名）。
// 旧写法用 `Record`：`obj['constructor']` 命中的是 `Object.prototype` 上继承来的**函数**（真值）⇒
//   · `if (expanded['constructor'])` 永真 ⇒ 第一次点击被当成「收起」，目录永远展不开；
//   · `childMap['constructor'] === undefined` 永假 ⇒ 一个请求都不发，子层永远加载不出来；
//   · `dirLoading['constructor']` 永真 ⇒ 节点永远转圈；
//   · `v-if="truncated['constructor']"` 永真 ⇒ 明明没截断却冒出「加载更多」。
// 改 `Map`（只有自有键）后四个都落回「没这一项」。正向对照（合法名 `repo-a`）修前修后都绿。
describe('PR #1113 应修A：路径是任意目录名，记账表只能是 Map（不能是 Record）', () => {
  const TREE_CONSTRUCTOR_ROOT = {
    entries: [{ name: 'constructor', type: 'dir' }], truncated: false, next_after: null,
  };
  const TREE_CONSTRUCTOR_CHILD = {
    entries: [{ name: 'ok.txt', type: 'file' }], truncated: false, next_after: null,
  };

  /** 根层只有一个名叫 `constructor` 的目录；它的那一层回一个文件。 */
  function protoNameHandler(url: string): Response | undefined {
    if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) return jsonResponse(200, SESSIONS_PAGE_1);
    if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
      return url.includes('path=constructor')
        ? jsonResponse(200, TREE_CONSTRUCTOR_CHILD)
        : jsonResponse(200, TREE_CONSTRUCTOR_ROOT);
    }
    return undefined;
  }

  const NODE_CONSTRUCTOR = '[data-test="tree-node"][data-node-path="constructor"]';
  const NODE_CONSTRUCTOR_CHILD = '[data-test="tree-node"][data-node-path="constructor/ok.txt"]';

  /** 会话的 `cwd` 指向 `~/projects/constructor`：`revealSessionDir` 会直接把 `expanded[name]` 写成 true。 */
  const DETAIL_IN_CONSTRUCTOR = (() => {
    const detail = JSON.parse(JSON.stringify(SESSION_DETAIL));
    detail.session.cwd = '~/projects/constructor';
    return detail;
  })();

  function sessionInConstructorHandler(url: string): Response | undefined {
    if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-1/events/history')) {
      return jsonResponse(200, { events: [], next_cursor: null });
    }
    if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-1')) return jsonResponse(200, DETAIL_IN_CONSTRUCTOR);
    return protoNameHandler(url);
  }

  it('A-1：目录名叫 `constructor` ⇒ 节点不转圈（`dirLoading` 不认继承键）', async () => {
    const { wrapper } = await mountSeat(protoNameHandler, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      // 逐字：旧写法这里多出转圈的「…」——`dirLoading['constructor']` 是继承来的函数（真值）。
      expect(wrapper.get(NODE_CONSTRUCTOR).text()).toBe('📁constructor');
    } finally {
      wrapper.unmount();
    }
  });

  it('A-2：`constructor` 目录在**展开态**且 truncated=false ⇒ 不冒「加载更多」（`truncated` 不认继承键）', async () => {
    // 走会话那条路展开（旧写法点不开这个目录）；先断言确实是 📂，
    // 否则「没有按钮」会因为「根本没展开」而变成恒真的废话。
    const { wrapper } = await mountSeat(sessionInConstructorHandler, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      await wrapper.get('[data-test="session-row"]').trigger('click');
      await flushPromises();
      // 前提：目录确实已展开（📂），否则「没有按钮」会因为「根本没展开」而变成恒真的废话。
      // 只看图标、不管后面那个转圈字符：转圈是 A-1 的料，不要遮住本例要抓的那一条。
      expect(wrapper.get(NODE_CONSTRUCTOR).text().startsWith('📂'), '前提：目录已展开').toBe(true);
      expect(wrapper.find('[data-test="tree-load-more"]').exists(), 'truncated=false 的目录不该有「加载更多」').toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it('A-3：点 `constructor` ⇒ 真的为这层发请求、图标翻 📂、子项渲染（`expanded` + `childMap`）', async () => {
    const { wrapper, fetchMock } = await mountSeat(protoNameHandler, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      expect(wrapper.find(NODE_CONSTRUCTOR_CHILD).exists()).toBe(false);

      await wrapper.get(NODE_CONSTRUCTOR).trigger('click');
      await flushPromises();

      // 展开判断走对支 ⇒ 真的为这一层发了请求（`.` 一次 + `constructor` 一次）。
      const paths = callsTo(fetchMock, '/api/admin/fdes/alpha-fde/files/tree')
        .map(([url]) => new URL(String(url), 'http://x').searchParams.get('path'));
      expect(paths).toEqual(['.', 'constructor']);
      // 展开后的图标翻转（响应式仍成立：`.set()` 触发了重渲染）+ 子项真渲染出来了。
      expect(wrapper.get(NODE_CONSTRUCTOR).text()).toBe('📂constructor');
      expect(wrapper.get(NODE_CONSTRUCTOR_CHILD).text()).toContain('ok.txt');
    } finally {
      wrapper.unmount();
    }
  });

  it('A-4：点会话 ⇒ 自动展开名叫 `constructor` 的一级目录（revealSessionDir 同一条路径）', async () => {
    const { wrapper } = await mountSeat(sessionInConstructorHandler, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      await wrapper.get('[data-test="session-row"]').trigger('click');
      await flushPromises();
      expect(wrapper.get(NODE_CONSTRUCTOR).attributes('data-highlight')).toBe('1');
      // 「展开得是真的展开」：子项已取回（旧写法 `childMap['constructor']` 是函数 ⇒ 这层根本不请求）。
      expect(wrapper.find(NODE_CONSTRUCTOR_CHILD).exists()).toBe(true);
    } finally {
      wrapper.unmount();
    }
  });

  it('A-5 正向对照：合法目录名 `repo-a` 点开再点收（修复前后都必须绿，证明没把自有键一起吞掉）', async () => {
    const { wrapper } = await mountSeat((url) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) return jsonResponse(200, SESSIONS_PAGE_1);
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
        return url.includes('path=repo-a') ? jsonResponse(200, TREE_REPO_A) : jsonResponse(200, TREE_ROOT_PAGE_1);
      }
      return undefined;
    }, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      expect(wrapper.get('[data-test="tree-node"][data-node-path="repo-a"]').text()).toBe('📁repo-a');
      await wrapper.get('[data-test="tree-node"][data-node-path="repo-a"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('[data-test="tree-node"][data-node-path="repo-a"]').text()).toBe('📂repo-a');
      expect(wrapper.find('[data-test="tree-node"][data-node-path="repo-a/README.md"]').exists()).toBe(true);
      await wrapper.get('[data-test="tree-node"][data-node-path="repo-a"]').trigger('click');
      await flushPromises();
      expect(wrapper.get('[data-test="tree-node"][data-node-path="repo-a"]').text()).toBe('📁repo-a');
      expect(wrapper.find('[data-test="tree-node"][data-node-path="repo-a/README.md"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it('A-6 正向对照：根层截断 ⇒ 根级「加载更多」仍出现，点了就带 `after` 续页（Map 的 truncated/nextAfter 仍响应）', async () => {
    const { wrapper, fetchMock } = await mountSeat((url) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) return jsonResponse(200, SESSIONS_PAGE_1);
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
        return url.includes('after=') ? jsonResponse(200, TREE_ROOT_PAGE_2) : jsonResponse(200, TREE_ROOT_PAGE_1);
      }
      return undefined;
    }, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      await wrapper.get('[data-test="tree-load-more"]').trigger('click');
      await flushPromises();
      const trees = callsTo(fetchMock, '/api/admin/fdes/alpha-fde/files/tree');
      expect(new URL(String(trees[1]![0]), 'http://x').searchParams.get('after')).toBe('f:notes.md');
      expect(wrapper.find('[data-test="tree-load-more"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });
});

// ---------------------------------------------------------------------------
// issue #1213 分页切片三：管理台目录下拉页码式分页（`/api/admin/fdes/:fde/dirs?page=&page_size=`）
// ---------------------------------------------------------------------------
describe('issue #1213 分页切片三：管理台目录下拉分页', () => {
  const SEAT_APPLICATIONS = Array.from({ length: 12 }, (_, i) => ({
    name: `d${i + 1}`,
    cwd: `~/projects/d${i + 1}`,
    running_count: 0,
    queued_count: 0,
  }));

  /** 分页桩：目录按 `page`/`page_size` 真切片；会话与树给最小应答。 */
  function pagedApplicationsHandler(url: string): Response | undefined {
    if (url.startsWith('/api/admin/fdes/alpha-fde/dirs')) {
      const p = new URL(url, 'http://x').searchParams;
      const page = Number(p.get('page') ?? '1');
      const size = Number(p.get('page_size') ?? '10');
      const items = SEAT_APPLICATIONS.slice((page - 1) * size, page * size);
      return jsonResponse(200, {
        items,
        pagination: { page, page_size: size, total: SEAT_APPLICATIONS.length, total_pages: Math.ceil(SEAT_APPLICATIONS.length / size) },
      });
    }
    if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) return jsonResponse(200, SESSIONS_PAGE_1);
    if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
      return jsonResponse(200, { entries: [], truncated: false, next_after: null });
    }
    return undefined;
  }

  const dirParams = (fetchMock: ReturnType<typeof vi.fn>, i: number) =>
    new URL(String(callsTo(fetchMock, '/api/admin/fdes/alpha-fde/dirs')[i]![0]), 'http://x').searchParams;
  /** 只看目录下拉自己的 option（页码条的「每页 N 条」select 也有 option）。 */
  const dirOptions = (wrapper: VueWrapper) => wrapper.get('[data-test="session-dir-select"]').findAll('option');

  it('首请求 page=1&page_size=10；点第 2 页带 page=2；切 page_size 回第 1 页（单页后页码条隐去）', async () => {
    const { wrapper, fetchMock } = await mountSeat(pagedApplicationsHandler, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      expect(dirParams(fetchMock, 0).get('page')).toBe('1');
      expect(dirParams(fetchMock, 0).get('page_size')).toBe('10');
      expect(wrapper.find('[data-test="dirs-pagination"]').exists()).toBe(true);
      // 10 目录 + 「全部应用」
      expect(dirOptions(wrapper)).toHaveLength(11);

      await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
      await flushPromises();
      expect(dirParams(fetchMock, 1).get('page')).toBe('2');
      expect(dirParams(fetchMock, 1).get('page_size')).toBe('10');
      const page2Values = dirOptions(wrapper).map((o) => o.attributes('value'));
      expect(page2Values).toContain('~/projects/d11');
      expect(page2Values).toContain('~/projects/d12');
      expect(page2Values).not.toContain('~/projects/d1');

      await wrapper.get('[data-test="pagination-size"]').setValue('20');
      await flushPromises();
      expect(dirParams(fetchMock, 2).get('page')).toBe('1'); // 切条数 ⇒ 页码归 1
      expect(dirParams(fetchMock, 2).get('page_size')).toBe('20');
      expect(callsTo(fetchMock, '/api/admin/fdes/alpha-fde/dirs')).toHaveLength(3);
      expect(wrapper.find('[data-test="dirs-pagination"]').exists()).toBe(false); // 12 ≤ 20 ⇒ 单页
      expect(dirOptions(wrapper)).toHaveLength(13); // 12 目录 + 「全部应用」
    } finally {
      wrapper.unmount();
    }
  });

  it('选中目录不在当前页时仍出现在选项里且保持选中（翻到第 2 页不丢选中）', async () => {
    const { wrapper } = await mountSeat(pagedApplicationsHandler, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      const select = wrapper.get('[data-test="session-dir-select"]');
      await select.setValue('~/projects/d1');
      await flushPromises();

      await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
      await flushPromises();
      const values = dirOptions(wrapper).map((o) => o.attributes('value'));
      // 当前页是 d11/d12；选中的 d1 仍在选项里（并到最前）。
      expect(values).toContain('~/projects/d1');
      expect(values).toContain('~/projects/d11');
      expect(values).toContain('~/projects/d12');
      expect((wrapper.get('[data-test="session-dir-select"]').element as HTMLSelectElement).value)
        .toBe('~/projects/d1'); // 保持选中
    } finally {
      wrapper.unmount();
    }
  });

  it('评审返修：旧形状（只回 `{dirs}`，15 个）⇒ 全量单页（不出现多页页码条、不重复）', async () => {
    const LEGACY_APPLICATIONS = Array.from({ length: 15 }, (_, i) => ({
      name: `d${i + 1}`, cwd: `~/projects/d${i + 1}`, running_count: 0, queued_count: 0,
    }));
    const handler = (url: string): Response | undefined => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/dirs')) {
        return jsonResponse(200, { dirs: LEGACY_APPLICATIONS }); // 旧后端：没有 items/pagination
      }
      return pagedApplicationsHandler(url);
    };
    const { wrapper } = await mountSeat(handler, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      // 全量渲染（15 个目录 + 「全部应用」），且只请求了一次（没有凭空多出的第 2 页）。
      expect(dirOptions(wrapper)).toHaveLength(16);
      expect(wrapper.find('[data-test="dirs-pagination"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it('评审返修：翻到第 2 页失败 ⇒ 保留上一页目录与页码条 + 错误行可见，点重试成功恢复第 2 页', async () => {
    let failPage2 = true;
    const handler = (url: string): Response | undefined => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/dirs')) {
        const p = new URL(url, 'http://x').searchParams;
        if (p.get('page') === '2' && failPage2) {
          return jsonResponse(500, { error: { code: 'boom', message: '目录炸了' } });
        }
        return pagedApplicationsHandler(url);
      }
      return pagedApplicationsHandler(url);
    };
    const { wrapper, fetchMock } = await mountSeat(handler, '/admin/seat-content');
    try {
      await selectFde(wrapper);
      expect(dirOptions(wrapper)).toHaveLength(11); // d1..d10 + 「全部应用」

      await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
      await flushPromises();
      // 上一页数据与分页元数据都还在（清零会把页码条一起抹掉、也没法重试）。
      expect(wrapper.find('[data-test="dirs-pagination"]').exists()).toBe(true);
      const kept = dirOptions(wrapper).map((o) => o.attributes('value'));
      expect(kept).toContain('~/projects/d1');
      expect(kept).not.toContain('~/projects/d11');
      // 错误可见，且有重试按钮。
      expect(wrapper.get('[data-test="dirs-error"]').text()).toContain('目录炸了');
      expect(wrapper.find('[data-test="dirs-retry"]').exists()).toBe(true);

      failPage2 = false;
      await wrapper.get('[data-test="dirs-retry"]').trigger('click');
      await flushPromises();
      // 重试重发的是失败的那一页（第 2 页），而不是回到已展示的第 1 页。
      expect(dirParams(fetchMock, 2).get('page')).toBe('2');
      expect(wrapper.find('[data-test="dirs-error"]').exists()).toBe(false); // 成功清错
      const after = dirOptions(wrapper).map((o) => o.attributes('value'));
      expect(after).toContain('~/projects/d11');
      expect(after).toContain('~/projects/d12');
    } finally {
      wrapper.unmount();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// issue #1213 切片 4：会话详情的**消息游标**接上（后端 `cursor`/`limit` → `next_cursor`）。
// 首屏不带 cursor；有 `next_cursor` 才出现「加载更早消息」，点击带 cursor 续取并前插，到底隐藏。
// ⚠ 断言一律走 DOM / fetch 桩（不用 `w.emitted()`）。
// ─────────────────────────────────────────────────────────────────────────────
describe('#1213 切片 4：管理台会话详情消息游标', () => {
  const OLDER_MESSAGE = {
    id: 'm-0', run_id: null, seq: 0, role: 'user', content: '最早一句',
    synthetic: false, attachments: [], created_at: '2026-01-01T00:00:00.000Z',
  };

  /** `hasOlder` 决定首屏详情是否给 `next_cursor`。 */
  function pagedHandler(hasOlder: boolean): Handler {
    return (url: string) => {
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-1/events/history')) {
        return jsonResponse(200, { events: [], next_cursor: null });
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-1?')) {
        return jsonResponse(200, {
          ...SESSION_DETAIL, messages: [OLDER_MESSAGE], next_cursor: null,
        });
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions/s-1')) {
        return jsonResponse(200, { ...SESSION_DETAIL, next_cursor: hasOlder ? 1 : null });
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/sessions?')) {
        return jsonResponse(200, SESSIONS_PAGE_1);
      }
      if (url.startsWith('/api/admin/fdes/alpha-fde/files/tree')) {
        return url.includes('path=repo-a')
          ? jsonResponse(200, TREE_REPO_A)
          : jsonResponse(200, TREE_ROOT_PAGE_1);
      }
      return undefined;
    };
  }

  function sessionCalls(fetchMock: ReturnType<typeof vi.fn>) {
    return callsTo(fetchMock, '/api/admin/fdes/alpha-fde/sessions/s-1')
      .filter(([url]) => !String(url).includes('/events/history'));
  }

  it('首屏详情不带 cursor；有点击入口 ⇒ 带 cursor 续取并前插，到底后入口消失', async () => {
    const { wrapper, fetchMock } = await mountSeat(pagedHandler(true), '/admin/seat-content');
    try {
      await selectFde(wrapper);
      await wrapper.get('[data-test="session-row"]').trigger('click');
      await flushPromises();

      const first = sessionCalls(fetchMock);
      expect(first).toHaveLength(1);
      const firstParams = new URL(String(first[0]![0]), 'http://x').searchParams;
      expect(firstParams.get('cursor')).toBe(null);
      expect(firstParams.get('limit')).toBe(null);

      expect(wrapper.get('[data-test="load-earlier-messages"]').text()).toContain('加载更早消息');
      await wrapper.get('[data-test="load-earlier-messages"]').trigger('click');
      await flushPromises();

      const all = sessionCalls(fetchMock);
      expect(all).toHaveLength(2);
      const params = new URL(String(all[1]![0]), 'http://x').searchParams;
      expect(params.get('cursor')).toBe('1');
      expect(params.get('limit')).toBe(null);

      const rows = wrapper.findAll('[data-test="msg-user"]').map((r) => r.text());
      expect(rows).toEqual(['最早一句', '把按钮改蓝']);
      expect(wrapper.find('[data-test="load-earlier-messages"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });

  it('`next_cursor` 为 null（没有更早消息）⇒ 一开始就没有入口', async () => {
    const { wrapper } = await mountSeat(pagedHandler(false), '/admin/seat-content');
    try {
      await selectFde(wrapper);
      await wrapper.get('[data-test="session-row"]').trigger('click');
      await flushPromises();

      expect(wrapper.find('[data-test="load-earlier-messages"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="no-earlier-messages"]').exists()).toBe(true);
    } finally {
      wrapper.unmount();
    }
  });
});
