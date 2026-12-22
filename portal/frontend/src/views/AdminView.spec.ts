import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory } from 'vue-router';
import App from '../App.vue';
import { createAppRouter } from '../router';
import { useSiteStore } from '../stores/site';
import { useAdminStore, type AdminUser } from '../stores/admin';
import { useAuthStore } from '../stores/auth';
import { i18n, setLocale } from '../i18n';
import { nextRouteLanding } from '../test-utils/navigation';

// #473 family B：本文件多数用例自己 unmount，但存在提前失败而漏下活着 App 实例的路径
// ⇒ 统一由 enableAutoUnmount 兜底。与下面已有的 afterEach 并存，顺序无关。
enableAutoUnmount(afterEach);

vi.mock('qrcode', () => ({
  default: { toDataURL: vi.fn(async () => 'data:image/png;base64,MOCKQR') },
}));

const ADMIN_USER = {
  id: 'u0', login: 'root', display_name: 'Root', role: 'admin', role_id: 'r-admin', role_name: 'admin', is_admin: true, fde_name: null, auth_source: 'local',
};

const PROVIDERS = {
  items: [
    {
      id: 'p1', name: 'openai', base_url: 'https://api.openai.com/v1',
      models: [
        { id: 'm1', provider_id: 'p1', model_id: 'gpt-4o', model_name: 'gpt-4o', name: 'GPT-4o', type: 'text', tool_calling: true, context_window: 128000, max_tokens: 16384, enabled: true, litellm_params: { model: 'openai/gpt-4o' } },
        { id: 'm2', provider_id: 'p1', model_id: 'text-embedding-3', model_name: 'text-embedding-3', name: 'Embedding 3', type: 'embedding', tool_calling: false, context_window: null, max_tokens: null, enabled: false },
      ],
    },
    { id: 'p2', name: 'anthropic', base_url: 'https://api.anthropic.com', models: [] },
  ],
};
const USERS = {
  items: [
    {
      id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alpha-fde',
      // 2026-11-06：email + per-user 邮件验证码开关（迁移 0028）
      // 切片 1（迁移 0064）：`role_id` / `role_name` / `is_admin` 是 DTO 的真字段（`role` 是兼容名）。
      role_id: 'r-fde', role_name: 'fde', is_admin: false,
      email: 'alice@example.test', mail_otp_enabled: false,
      // issue #1214 片 2b：`safeUser` 恒带 `password_login_enabled`（库里默认 true）⇒ 流水账号就得写 true。
      password_login_enabled: true,
      // 工单 feat-261110-03（迁移 0030）：`safeUser` 现在**恒带** `totp_login_enabled`，库里默认 true
      // ⇒ 流水账号的 DTO 就得写 true（不写就是把「旧形状」当现状，界面上会变成「未勾」）。
      totp_login_enabled: true,
      status: 'active', totp_enabled: true, last_login_at: '2026-10-03T12:00:00.000Z',
      // issue #497（迁移 0031）： alice 说过话，且**最后活动比那次登录新**（她登录后确实讲了话）。
      // 两行都该渲染，主行是活动、副行是登录——这就是本文件那一格的主判据形状。
      last_activity_at: '2026-10-04T08:30:00.000Z',
      onboarding: { state: 'failed', step: 'provision', error: 'Docker unavailable' },
    },
    {
      id: 'u2', login: 'bob', display_name: 'Bob', role: 'fde', fde_name: null,
      // bob 未绑定 TOTP（`totp_enabled: false`）但这一位仍是 true —— 这正是迁移 0030 后存量账号的形状，
      // 「允许登录」与「绑过密钥」两个维度因此得以在界面上分开（勾选框禁用 + 「未绑定」）。
      totp_login_enabled: true,
      password_login_enabled: true,
      status: 'active', totp_enabled: false, last_login_at: null,
      // issue #497：bob 从没登录过也从没说过话 ⇒ 两行都该是「从未」，
      // 而「从未登录」那一行**整行不渲染**（不许出现「登录于 从未登录」）。
      last_activity_at: null,
      onboarding: { state: 'done', step: null, error: null },
    },
  ],
};
const GIT_HOSTS = {
  items: [
    {
      id: 'gh1', name: 'Gitea', provider: 'gitea', base_url: 'https://git.example.com',
      admin_key: '****4567', admin_key_configured: true, mode: 'minted', enabled: true,
    },
  ],
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response> | undefined;

function fetchMock(handler: Handler) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return handler(url, init) ?? defaultHandler(url);
  });
}

function defaultHandler(url: string): Response {
  if (url === '/api/me') return jsonResponse(200, { user: ADMIN_USER });
  if (url === '/api/admin/llm/providers') return jsonResponse(200, PROVIDERS);
  if (url === '/api/admin/users' || url.startsWith('/api/admin/users?')) return jsonResponse(200, USERS);
  if (url.startsWith('/api/admin/git-hosts')) return jsonResponse(200, GIT_HOSTS);
  return jsonResponse(404, { error: { code: 'not_found', message: 'not found' } });
}

/** 两面严格隔离后 admin UI 只在管理台 host 渲染：测试假装地址栏与站点都指向管理台。 */
const ADMIN_ORIGIN = 'https://admin.test';

async function mountAdmin(path = '/admin/users', extra?: Handler) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const fetchFn = fetchMock(extra ?? (() => undefined));
  vi.stubGlobal('fetch', fetchFn);
  useSiteStore().info = { adminBaseUrl: ADMIN_ORIGIN };
  const router = createAppRouter(createMemoryHistory(), { currentOrigin: () => ADMIN_ORIGIN });

  await router.push(path);
  await router.isReady();
  expect(router.currentRoute.value.path).toBe(path === '/admin' ? '/admin/users' : path);
  const wrapper = mount(App, { global: { plugins: [pinia, router, i18n] }, attachTo: document.body });
  await flushPromises();
  return { wrapper, fetchFn, router, pinia };
}

function callsTo(fetchFn: ReturnType<typeof fetchMock>, method: string, path: string) {
  return fetchFn.mock.calls.filter(([url, init]) => String(url) === path && init?.method === method);
}

/** feat-261110-03：控制件是原生勾选框 ⇒ 「有没有勾上」的事实住在 `.checked` 上。 */
function isChecked(wrapper: { element: Element }): boolean {
  return (wrapper.element as HTMLInputElement).checked;
}

beforeEach(() => {
  localStorage.clear();
  setLocale('zh-CN');
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  document.body.style.overflow = '';
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  document.body.style.overflow = '';
});

describe('Admin console routing and layout', () => {
  it('/admin redirects to /admin/users; shared header and current tab are rendered', async () => {
    const { wrapper, router } = await mountAdmin('/admin');
    expect(router.currentRoute.value.path).toBe('/admin/users');
    expect(wrapper.get('h1').text()).toBe('FDE Station 管理台');
    expect(wrapper.get('header').text()).toContain('root（admin）');
    // 2026-11-06 变更（真机蹦极）：本夹具的 root 是**无工位**管理员（`fde_name: null`），
    // 而「返回工作台」对没有工作台的人是个死链接（点过去 ⇒ #332 改写回管理台 ⇒ 跨 host 丢会话）。
    // 所以这条从 `toContain` 翻成 `not.toContain`；有工位的情形由 AdminLayout.spec.ts 正向钉住。
    expect(wrapper.get('header').text()).not.toContain('返回工作台');
    expect(wrapper.get('header').text()).toContain('登出');
    expect(wrapper.find('a[aria-current="page"]').text()).toBe('用户管理');
    wrapper.unmount();
  });

  it('tab links navigate to their routes and opening the saved URL restores the LLM tab', async () => {
    const { wrapper, router, pinia } = await mountAdmin();
    try {
      // A 类：导航由 RouterLink 的点击触发 ⇒ 先订阅再点（#473 family B：替掉 vi.waitFor 的 1000ms 墙钟）。
      const landed = nextRouteLanding(router);
      await wrapper.find('a[href="/admin/llm"]').trigger('click');
      expect(await landed).toBe('/admin/llm');
      await flushPromises();
      expect(wrapper.find('a[aria-current="page"]').text()).toBe('LLM 管理');

      wrapper.unmount();
      useSiteStore().info = { adminBaseUrl: ADMIN_ORIGIN };
      const refreshedRouter = createAppRouter(createMemoryHistory(), { currentOrigin: () => ADMIN_ORIGIN });

      await refreshedRouter.push('/admin/llm');
      await refreshedRouter.isReady();
      const refreshed = mount(App, { global: { plugins: [pinia, refreshedRouter, i18n] }, attachTo: document.body });
      await flushPromises();
      expect(refreshedRouter.currentRoute.value.path).toBe('/admin/llm');
      expect(refreshed.find('a[aria-current="page"]').text()).toBe('LLM 管理');
      refreshed.unmount();
    } finally {
      wrapper.unmount();
    }
  });

  it('repository tab loads and renders configured Git hosts', async () => {
    const { wrapper, fetchFn } = await mountAdmin('/admin/repos');
    expect(wrapper.text()).toContain('Gitea');
    expect(wrapper.text()).toContain('https://git.example.com');
    expect(wrapper.get('[data-test="mode-badge"]').text()).toBe('代铸');
    expect(wrapper.get('[data-test="admin-key-mask"]').text()).toContain('****4567');
    expect(fetchFn.mock.calls.filter(([url]) => String(url).startsWith('/api/admin/git-hosts'))).toHaveLength(1);
    wrapper.unmount();
  });
});


describe('#1213 git hosts 页码式分页与下拉 options', () => {
  it('repository tab 带 page/page_size 请求、页码条可翻页；新建用户只读 options 全量最小读面', async () => {
    const all = Array.from({ length: 12 }, (_, i) => ({
      id: `gh-${String(i).padStart(2, '0')}`, name: `host-${String(i).padStart(2, '0')}`,
      provider: 'gitea', base_url: `https://g${i}.example.com`, admin_key: null,
      admin_key_configured: false, mode: 'minted', enabled: true,
    }));
    const { wrapper, fetchFn } = await mountAdmin('/admin/repos', (url) => {
      if (url.startsWith('/api/admin/git-hosts?')) {
        const u = new URL(url, 'http://x');
        const page = Number(u.searchParams.get('page') ?? 1);
        const pageSize = Number(u.searchParams.get('page_size') ?? 10);
        return jsonResponse(200, {
          items: all.slice((page - 1) * pageSize, page * pageSize),
          pagination: { page, page_size: pageSize, total: 12, total_pages: Math.ceil(12 / pageSize) },
        });
      }
      return undefined;
    });
    try {
      const listCalls = () => fetchFn.mock.calls
        .map(([u]) => String(u)).filter((u) => u.startsWith('/api/admin/git-hosts?'));
      expect(listCalls()[0]).toBe('/api/admin/git-hosts?page=1&page_size=10');
      expect(wrapper.find('[data-test="git-hosts-pagination"]').exists()).toBe(true);
      expect(wrapper.text()).toContain('host-00');
      expect(wrapper.text()).not.toContain('host-11');

      await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
      await flushPromises();
      expect(listCalls().at(-1)).toBe('/api/admin/git-hosts?page=2&page_size=10');
      expect(wrapper.text()).toContain('host-11');
      expect(wrapper.text()).not.toContain('host-00');
    } finally {
      wrapper.unmount();
    }

    const users = await mountAdmin('/admin/users');
    try {
      const urls = users.fetchFn.mock.calls.map(([u]) => String(u));
      expect(urls).toContain('/api/admin/git-hosts/options');
      expect(urls.some((u) => u.startsWith('/api/admin/git-hosts?'))).toBe(false);
    } finally {
      users.wrapper.unmount();
    }
  });

  it('切 page_size 到 20 ⇒ 请求带新的 page_size 且 page=1', async () => {
    const { wrapper, fetchFn } = await mountAdmin('/admin/repos', (url) => {
      if (url.startsWith('/api/admin/git-hosts?')) {
        const u = new URL(url, 'http://x');
        const page = Number(u.searchParams.get('page') ?? 1);
        const pageSize = Number(u.searchParams.get('page_size') ?? 10);
        return jsonResponse(200, {
          items: [{
            id: 'gh1', name: 'host-name', provider: 'gitea', base_url: 'https://g.example.com',
            admin_key: null, admin_key_configured: false, mode: 'minted', enabled: true,
          }],
          pagination: { page, page_size: pageSize, total: 30, total_pages: Math.ceil(30 / pageSize) },
        });
      }
      return undefined;
    });
    try {
      const listCalls = () => fetchFn.mock.calls
        .map(([u]) => String(u)).filter((u) => u.startsWith('/api/admin/git-hosts?'));
      await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
      await flushPromises();
      expect(listCalls().at(-1)).toBe('/api/admin/git-hosts?page=2&page_size=10');

      await wrapper.get('[data-test="pagination-size"]').setValue('20');
      await flushPromises();
      expect(listCalls().at(-1)).toBe('/api/admin/git-hosts?page=1&page_size=20');
    } finally {
      wrapper.unmount();
    }
  });

  it('数据缩水后页码越界（page=3 而 total_pages 变 2、total=15）⇒ 自动夹到末页重拉，不显示全局空态', async () => {
    let shrunk = false;
    const { wrapper, fetchFn } = await mountAdmin('/admin/repos', (url) => {
      if (url.startsWith('/api/admin/git-hosts?')) {
        const u = new URL(url, 'http://x');
        const page = Number(u.searchParams.get('page') ?? 1);
        const host = (name: string) => ({
          id: `gh-${name}`, name, provider: 'gitea', base_url: 'https://g.example.com',
          admin_key: null, admin_key_configured: false, mode: 'minted', enabled: true,
        });
        if (!shrunk) {
          return jsonResponse(200, {
            items: [host(`host-${page}`)],
            pagination: { page, page_size: 10, total: 25, total_pages: 3 },
          });
        }
        if (page > 2) {
          return jsonResponse(200, {
            items: [],
            pagination: { page, page_size: 10, total: 15, total_pages: 2 },
          });
        }
        return jsonResponse(200, {
          items: [host('host-page-2')],
          pagination: { page, page_size: 10, total: 15, total_pages: 2 },
        });
      }
      return undefined;
    });
    try {
      const listCalls = () => fetchFn.mock.calls
        .map(([u]) => String(u)).filter((u) => u.startsWith('/api/admin/git-hosts?'));
      shrunk = true;
      await wrapper.get('[data-test="pagination-page-3"]').trigger('click');
      await flushPromises();
      await flushPromises();

      expect(listCalls()).toContain('/api/admin/git-hosts?page=3&page_size=10');
      expect(listCalls().at(-1)).toBe('/api/admin/git-hosts?page=2&page_size=10');
      expect(wrapper.text()).not.toContain(String(i18n.global.t('admin.repos.empty')));
      expect(wrapper.text()).toContain('host-page-2');
      expect(wrapper.get('[data-test="pagination-page-2"]').attributes('aria-current')).toBe('page');
    } finally {
      wrapper.unmount();
    }
  });
});

describe('AdminReposView · Git host registry', () => {
  it('provider dropdown lists Gitea, GitLab, and GitHub', async () => {
    const { wrapper } = await mountAdmin('/admin/repos');
    try {
      await wrapper.get('[data-test="open-add-git-host"]').trigger('click');
      const providerSelect = wrapper.get('[data-test="git-host-form"] select');
      expect(providerSelect.find('option[value="gitea"]').exists()).toBe(true);
      expect(providerSelect.find('option[value="gitlab"]').exists()).toBe(true);
      expect(providerSelect.find('option[value="github"]').exists()).toBe(true);
    } finally {
      wrapper.unmount();
    }
  });

  it('selecting GitHub does not require an admin key and labels the host as credential-required', async () => {
    const githubHosts = {
      items: [
        {
          id: 'gh-github', name: 'GitHub', provider: 'github', base_url: 'https://github.com',
          admin_key: null, admin_key_configured: false, mode: 'per_fde_pat', enabled: true,
        },
      ],
    };
    const { wrapper, fetchFn } = await mountAdmin('/admin/repos', (url, init) => {
      if (url.startsWith('/api/admin/git-hosts') && init?.method === 'POST') return jsonResponse(201, { host: {} });
      if (url.startsWith('/api/admin/git-hosts')) return jsonResponse(200, githubHosts);
      return undefined;
    });
    try {
      // 已配置的 GitHub host 模式徽章必须如实标注为「需凭据」，不能显示成可代铸
      expect(wrapper.get('[data-test="provider-badge"]').text()).toBe('github');
      expect(wrapper.get('[data-test="mode-badge"]').text()).toBe('需凭据');

      await wrapper.get('[data-test="open-add-git-host"]').trigger('click');
      const form = wrapper.get('[data-test="git-host-form"]');
      const providerSelect = form.get('[data-test="git-host-provider"]');
      await providerSelect.setValue('github');

      // GitHub 不允许平台代铸：admin key 输入禁用、非必填，并给出「该 FDE 自己的 PAT」提示
      const adminKeyInput = form.get('[data-test="git-host-admin-key"]');
      expect(adminKeyInput.attributes('disabled')).toBeDefined();
      expect(adminKeyInput.attributes('required')).toBeUndefined();
      expect(form.get('[data-test="git-host-github-hint"]').text()).toContain('PAT');

      const inputs = form.findAll('input');
      await inputs[0].setValue('GitHub');
      await inputs[1].setValue('https://github.com');
      await form.trigger('submit.prevent');
      await flushPromises();
      const post = callsTo(fetchFn, 'POST', '/api/admin/git-hosts')[0];
      expect(JSON.parse(String(post?.[1]?.body))).toEqual({
        name: 'GitHub',
        provider: 'github',
        base_url: 'https://github.com',
      });
    } finally {
      wrapper.unmount();
    }
  });

  it('adds, edits, toggles, and deletes hosts through modals without exposing admin key', async () => {
    const { wrapper, fetchFn } = await mountAdmin('/admin/repos', (url, init) => {
      if (url.startsWith('/api/admin/git-hosts') && init?.method === 'POST') return jsonResponse(201, { host: {} });
      if (url === '/api/admin/git-hosts/gh1' && init?.method === 'PATCH') return jsonResponse(200, { host: {} });
      if (url === '/api/admin/git-hosts/gh1' && init?.method === 'DELETE') return new Response(null, { status: 204 });
      return undefined;
    });
    try {
      await wrapper.get('[data-test="open-add-git-host"]').trigger('click');
      const addForm = wrapper.get('[data-test="git-host-form"]');
      const addInputs = addForm.findAll('input');
      await addInputs[0].setValue('GitLab');
      await addForm.get('select').setValue('gitlab');
      await addInputs[1].setValue('https://gitlab.example.com');
      await addInputs[2].setValue('admin-secret-not-echoed');
      await addForm.trigger('submit.prevent');
      await flushPromises();
      const post = callsTo(fetchFn, 'POST', '/api/admin/git-hosts')[0];
      expect(JSON.parse(String(post[1]?.body))).toEqual({
        name: 'GitLab',
        provider: 'gitlab',
        base_url: 'https://gitlab.example.com',
        admin_key: 'admin-secret-not-echoed',
      });
      expect(wrapper.text()).not.toContain('admin-secret-not-echoed');
      expect(wrapper.find('[role="dialog"]').exists()).toBe(false);

      await wrapper.get('[data-test="edit-git-host"]').trigger('click');
      const editForm = wrapper.get('[data-test="git-host-form"]');
      await editForm.findAll('input')[0].setValue('Gitea renamed');
      await editForm.findAll('input')[1].setValue('https://git-new.example.com');
      await editForm.findAll('input')[2].setValue('new-admin-secret');
      await editForm.trigger('submit.prevent');
      await flushPromises();
      const patch = callsTo(fetchFn, 'PATCH', '/api/admin/git-hosts/gh1')
        .find(([, init]) => String(init?.body).includes('new-admin-secret'));
      expect(JSON.parse(String(patch?.[1]?.body))).toEqual({
        name: 'Gitea renamed',
        provider: 'gitea',
        base_url: 'https://git-new.example.com',
        admin_key: 'new-admin-secret',
      });

      await wrapper.get('[data-test="toggle-git-host"]').trigger('click');
      await flushPromises();
      const toggle = callsTo(fetchFn, 'PATCH', '/api/admin/git-hosts/gh1')
        .find(([, init]) => JSON.parse(String(init?.body)).enabled === false);
      expect(JSON.parse(String(toggle?.[1]?.body))).toEqual({ enabled: false });

      await wrapper.get('[data-test="delete-git-host"]').trigger('click');
      expect(wrapper.get('[role="dialog"]').text()).toContain('确认删除 Git host「Gitea」？');
      await wrapper.get('[data-test="confirm-delete-git-host"]').trigger('click');
      await flushPromises();
      expect(callsTo(fetchFn, 'DELETE', '/api/admin/git-hosts/gh1')).toHaveLength(1);
      expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    } finally {
      wrapper.unmount();
    }
  });
});

describe('AdminView · LLM 管理', () => {
  it('新增供应商按钮位于 LLM 区块标题行末尾', async () => {
    const { wrapper } = await mountAdmin('/admin/llm');
    const sectionTitle = wrapper.findAll('h2').find((heading) => heading.text() === 'LLM 供应商');
    expect(sectionTitle).toBeDefined();
    const headingRow = sectionTitle!.element.parentElement;
    expect(headingRow).not.toBeNull();
    if (!headingRow) throw new Error('LLM section heading row is missing');

    const trigger = wrapper.get('[data-test="open-add-provider"]');
    expect(headingRow.classList.contains('flex')).toBe(true);
    expect(headingRow.classList.contains('items-center')).toBe(true);
    expect(Array.from(headingRow.children).map((child) => child.tagName)).toEqual(['H2', 'SPAN', 'BUTTON']);
    expect(headingRow.children[1].classList.contains('flex-1')).toBe(true);
    expect(headingRow.lastElementChild).toBe(trigger.element);
    expect(wrapper.get('[data-test="provider-list"]').find('[data-test="open-add-provider"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('默认展开全部供应商；手动折叠后 reload 保留选择并展开新供应商', async () => {
    let providerItems = PROVIDERS.items;
    const { wrapper, pinia } = await mountAdmin('/admin/llm', (url) => {
      if (url === '/api/admin/llm/providers') return jsonResponse(200, { items: providerItems });
      return undefined;
    });
    const store = useAdminStore(pinia);
    expect(store.expandedProviders).toEqual(['p1', 'p2']);
    expect(wrapper.findAll('[data-test="provider-card"]')[0].find('[data-test="model-row"]').exists()).toBe(true);

    store.toggleExpandedProvider('p1');
    providerItems = [
      ...providerItems,
      { id: 'p3', name: 'new-provider', base_url: 'https://new.example/v1', models: [] },
    ];
    await store.loadProviders();
    expect(store.expandedProviders).toEqual(['p2', 'p3']);
    expect(wrapper.findAll('[data-test="provider-card"]')[0].find('[data-test="model-row"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-test="provider-card"]')[2].text()).toContain('new-provider');
    wrapper.unmount();
  });

  it('删除供应商会保留用户的展开状态偏好', async () => {
    let providerItems = PROVIDERS.items;
    const { wrapper, pinia } = await mountAdmin('/admin/llm', (url, init) => {
      if (url === '/api/admin/llm/providers') return jsonResponse(200, { items: providerItems });
      if (url === '/api/admin/llm/providers/p1' && init?.method === 'DELETE') {
        providerItems = providerItems.filter((provider) => provider.id !== 'p1');
        return new Response(null, { status: 204 });
      }
      return undefined;
    });
    const store = useAdminStore(pinia);
    expect(store.expansionTouched).toBe(false);
    await store.removeProvider(store.providers[0]);
    expect(store.expansionTouched).toBe(true);
    expect(store.expandedProviders).toEqual(['p2']);
    wrapper.unmount();
  });

  it('供应商标题不渲染启停状态或按钮，并以确认 modal 执行删除', async () => {
    const { wrapper, fetchFn } = await mountAdmin('/admin/llm', (url, init) => {
      if (url === '/api/admin/llm/providers/p1' && init?.method === 'DELETE') return new Response(null, { status: 204 });
      return undefined;
    });
    const cards = wrapper.findAll('[data-test="provider-card"]');
    expect(cards[0].text()).toContain('openai');
    expect(cards[0].text()).toContain('https://api.openai.com/v1');
    const providerHeader = cards[0].get('[data-test="provider-header"]');
    expect(providerHeader.findAll('button')[0].attributes('data-test')).toBe('open-add-model');
    expect(providerHeader.findAll('button')[1].attributes('data-test')).toBe('toggle-provider-models');
    for (const card of cards) {
      const header = card.get('[data-test="provider-header"]');
      expect(header.text()).not.toMatch(/启用|停用/);
      expect(header.findAll('button').map((button) => button.text()).join(' ')).not.toMatch(/启用|停用/);
    }

    await wrapper.findAll('[data-test="provider-card"]')[0].findAll('button')
      .find((button) => button.text() === '删除')!.trigger('click');
    expect(wrapper.find('[role="dialog"]').text()).toContain('确认删除供应商 openai？其下模型将一并删除。');
    await wrapper.get('[data-test="confirm-delete"]').trigger('click');
    await flushPromises();
    expect(callsTo(fetchFn, 'DELETE', '/api/admin/llm/providers/p1')).toHaveLength(1);
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
  });

  it('新增和编辑供应商可提交上游 API key；留空时不提交 key', async () => {
    const { wrapper, fetchFn } = await mountAdmin('/admin/llm', (url, init) => {
      if (url === '/api/admin/llm/providers' && init?.method === 'POST') return jsonResponse(201, {});
      if (url === '/api/admin/llm/providers/p1' && init?.method === 'PATCH') return jsonResponse(200, {});
      return undefined;
    });

    await wrapper.get('[data-test="open-add-provider"]').trigger('click');
    const addForm = wrapper.get('[data-test="add-provider-form"]');
    await addForm.findAll('input')[0].setValue('new-provider');
    await addForm.findAll('input')[1].setValue('https://llm.example/v1');
    const addKey = addForm.get('[data-test="add-provider-api-key"]');
    expect(addKey.attributes('type')).toBe('password');
    expect(addKey.attributes('autocomplete')).toBe('new-password');
    expect(addKey.attributes('required')).toBeUndefined();
    await addKey.setValue(' sk-upstream-add ');
    await addForm.trigger('submit.prevent');
    await flushPromises();
    expect(JSON.parse(String(callsTo(fetchFn, 'POST', '/api/admin/llm/providers')[0][1]?.body)))
      .toEqual({ name: 'new-provider', base_url: 'https://llm.example/v1', api_key: ' sk-upstream-add ' });
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);

    await wrapper.get('[data-test="open-add-provider"]').trigger('click');
    const addWithoutKey = wrapper.get('[data-test="add-provider-form"]');
    await addWithoutKey.findAll('input')[0].setValue('mock-provider');
    await addWithoutKey.findAll('input')[1].setValue('http://mock-llm/v1');
    await addWithoutKey.trigger('submit.prevent');
    await flushPromises();
    expect(JSON.parse(String(callsTo(fetchFn, 'POST', '/api/admin/llm/providers')[1][1]?.body)))
      .toEqual({ name: 'mock-provider', base_url: 'http://mock-llm/v1' });

    await wrapper.findAll('[data-test="provider-card"]')[0].get('[data-test="edit-provider"]').trigger('click');
    const editForm = wrapper.get('[data-test="edit-provider-form"]');
    expect(editForm.findAll('input')).toHaveLength(2);
    const editKey = editForm.get('[data-test="edit-provider-api-key"]');
    expect(editKey.attributes('type')).toBe('password');
    expect(editKey.attributes('autocomplete')).toBe('new-password');
    expect((editKey.element as HTMLInputElement).value).toBe('');
    await editForm.findAll('input')[0].setValue('https://new.openai.com/v1');
    await editForm.trigger('submit.prevent');
    await flushPromises();
    const patch = callsTo(fetchFn, 'PATCH', '/api/admin/llm/providers/p1').find(
      ([, init]) => JSON.parse(String(init?.body)).base_url === 'https://new.openai.com/v1',
    );
    expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ base_url: 'https://new.openai.com/v1' });
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);

    await wrapper.findAll('[data-test="provider-card"]')[0].get('[data-test="edit-provider"]').trigger('click');
    const editWithKey = wrapper.get('[data-test="edit-provider-form"]');
    await editWithKey.get('[data-test="edit-provider-api-key"]').setValue('sk-upstream-edit');
    await editWithKey.trigger('submit.prevent');
    await flushPromises();
    const keyedPatch = callsTo(fetchFn, 'PATCH', '/api/admin/llm/providers/p1').find(
      ([, init]) => JSON.parse(String(init?.body)).api_key === 'sk-upstream-edit',
    );
    expect(JSON.parse(String(keyedPatch?.[1]?.body))).toEqual({
      base_url: 'https://api.openai.com/v1', api_key: 'sk-upstream-edit',
    });
  });

  it('模型启停不变；新增和编辑分别保留不可编辑字段并 PATCH 允许字段', async () => {
    const { wrapper, fetchFn } = await mountAdmin('/admin/llm', (url, init) => {
      if (url === '/api/admin/llm/providers/p1/models' && init?.method === 'POST') return jsonResponse(201, {});
      if (url === '/api/admin/llm/models/m1' && init?.method === 'PATCH') return jsonResponse(200, {});
      if (url === '/api/admin/llm/models/m1' && init?.method === 'DELETE') return new Response(null, { status: 204 });
      return undefined;
    });
    const modelRow = wrapper.get('[data-test="model-row"]');
    // #296：调用名在最左；#1181 退役 max_output_tokens 后回到 9 列（去掉了「输出预算上限」那一列）
    expect(modelRow.findAll('td')).toHaveLength(9);
    expect(modelRow.findAll('td')[5].text()).toBe('16384');
    expect(wrapper.findAll('[data-test="model-row"]')[1].findAll('td')[5].text()).toBe('—');
    expect(modelRow.text, '上游模型 id 不渲染').not.toContain('openai/gpt-4o');
    await modelRow.findAll('button')[0].trigger('click');
    await flushPromises();
    const toggle = callsTo(fetchFn, 'PATCH', '/api/admin/llm/models/m1').find(
      ([, init]) => JSON.parse(String(init?.body)).enabled === false,
    );
    expect(JSON.parse(String(toggle?.[1]?.body))).toEqual({ enabled: false });

    await wrapper.get('[data-test="open-add-model"]').trigger('click');
    const addForm = wrapper.get('[data-test="add-model-form"]');
    expect(addForm.findAll('input')[0].attributes('required')).toBeDefined();
    // #296 口径：新增表单第一个字段是**调用名**，不得把内部字段名 `model_id` 直接标给人看
    //（编辑表单已如此，见下方 `editForm.text()).not.toContain('model_id')`）。
    expect(addForm.text()).not.toContain('model_id');
    expect(addForm.find('[data-test="add-model-call-name"]').exists()).toBe(true);
    await addForm.findAll('input')[0].setValue('gpt-4o-mini');
    const addUpstreamModel = addForm.get('[data-test="add-model-upstream-id"]');
    expect(addUpstreamModel.attributes('required')).toBeDefined();
    expect(addUpstreamModel.attributes('placeholder')).toBe('openai/<model>');
    await addUpstreamModel.setValue('openai/gpt-4o-mini');
    await addForm.findAll('input')[2].setValue('GPT-4o mini');
    const addMaxTokens = addForm.get('[data-test="add-model-max-tokens"]');
    expect(addMaxTokens.attributes('type')).toBe('number');
    expect(addMaxTokens.attributes('min')).toBe('1');
    await addMaxTokens.setValue('2048');
    await addForm.get('select').setValue('text');
    await addForm.find('input[type="checkbox"]').setValue(true);
    await addForm.trigger('submit.prevent');
    await flushPromises();
    const post = callsTo(fetchFn, 'POST', '/api/admin/llm/providers/p1/models')[0];
    expect(JSON.parse(String(post[1]?.body))).toEqual({
      model_id: 'gpt-4o-mini', model: 'openai/gpt-4o-mini', name: 'GPT-4o mini', type: 'text', tool_calling: true, context_window: null, max_tokens: 2048,
    });

    const refreshedRow = wrapper.get('[data-test="model-row"]');
    await refreshedRow.get('[data-test="edit-model"]').trigger('click');
    const editForm = wrapper.get('[data-test="edit-model-form"]');
    expect(editForm.text()).not.toContain('model_id');
    expect(wrapper.get('[role="dialog"]').text()).toContain('编辑模型 GPT-4o');
    const editType = editForm.get('[data-test="edit-model-type"]');
    expect((editType.element as HTMLSelectElement).value).toBe('text');
    const editUpstreamModel = editForm.get('[data-test="edit-model-upstream-id"]');
    expect((editUpstreamModel.element as HTMLInputElement).value).toBe('openai/gpt-4o');
    const editMaxTokens = editForm.get('[data-test="edit-model-max-tokens"]');
    expect(editMaxTokens.attributes('min')).toBe('1');
    expect((editMaxTokens.element as HTMLInputElement).value).toBe('16384');
    await editUpstreamModel.setValue('openai/gpt-4o-edited');
    await editMaxTokens.setValue('4096');
    await editForm.get('[data-test="edit-model-display-name"]').setValue('GPT-4o edited');
    await editForm.get('[data-test="edit-model-context-window"]').setValue('65536');
    await editType.setValue('embedding');
    await editForm.find('input[type="checkbox"]').setValue(false);
    await editForm.trigger('submit.prevent');
    await flushPromises();
    const patch = callsTo(fetchFn, 'PATCH', '/api/admin/llm/models/m1').find(
      ([, init]) => JSON.parse(String(init?.body)).name === 'GPT-4o edited',
    );
    expect(JSON.parse(String(patch?.[1]?.body))).toEqual({
      model: 'openai/gpt-4o-edited', name: 'GPT-4o edited', type: 'embedding', tool_calling: false, context_window: 65536, max_tokens: 4096,
    });

    const deleteButton = wrapper.get('[data-test="model-row"]').findAll('button')
      .find((button) => button.text() === '删除')!;
    await deleteButton.trigger('click');
    expect(wrapper.find('[role="dialog"]').text()).toContain('确认删除模型 GPT-4o？');
    await wrapper.find('[role="dialog"]').findAll('button')
      .find((button) => button.text() === '取消')!.trigger('click');
    expect(callsTo(fetchFn, 'DELETE', '/api/admin/llm/models/m1')).toHaveLength(0);

    await wrapper.get('[data-test="model-row"]').findAll('button')
      .find((button) => button.text() === '删除')!.trigger('click');
    await wrapper.get('[data-test="confirm-delete"]').trigger('click');
    await flushPromises();
    expect(callsTo(fetchFn, 'DELETE', '/api/admin/llm/models/m1')).toHaveLength(1);
  });

  it('编辑模型的上游模型 id 留空时保持不变', async () => {
    const { wrapper, fetchFn } = await mountAdmin('/admin/llm', (url, init) => {
      if (url === '/api/admin/llm/models/m1' && init?.method === 'PATCH') return jsonResponse(200, {});
      return undefined;
    });
    await wrapper.get('[data-test="model-row"]').get('[data-test="edit-model"]').trigger('click');
    const editForm = wrapper.get('[data-test="edit-model-form"]');
    await editForm.get('[data-test="edit-model-upstream-id"]').setValue('');
    await editForm.get('[data-test="edit-model-max-tokens"]').setValue('');
    await editForm.trigger('submit.prevent');
    await flushPromises();
    const patch = callsTo(fetchFn, 'PATCH', '/api/admin/llm/models/m1')[0];
    expect(JSON.parse(String(patch[1]?.body))).not.toHaveProperty('model');
    expect(JSON.parse(String(patch[1]?.body))).not.toHaveProperty('max_tokens');
    // #309：同口径——输出预算上限留空也是「不带键 = 保持现有值」，不会被误清空。
    expect(JSON.parse(String(patch[1]?.body))).not.toHaveProperty('max_output_tokens');
    wrapper.unmount();
  });

  // --- issue #1181：退役 max_output_tokens，只剩一个 max_tokens 字段（推荐填充 + 软提醒，均不阻断）----------
  // 前端不再有任何 max_output_tokens 输入框/列/重设按钮；只剩单字段 max_tokens，配「填入推荐值」
  // 按钮（min(floor(ctx/4),65536)，只填值不自动保存）与一组软提醒。硬 1/4 校验仍在服务端（前端不复制）。
  const PROVIDERS_MAXTOKENS = {
    items: [
      {
        id: 'p1', name: 'openai', base_url: 'https://api.openai.com/v1', enabled: true, credential_ok: true,
        models: [
          { id: 'm1', provider_id: 'p1', model_id: 'gpt-4o', model_name: 'gpt-4o', name: 'GPT-4o', type: 'text', tool_calling: true, context_window: 200000, max_tokens: 50000, enabled: true, litellm_params: { model: 'openai/gpt-4o' } },
          { id: 'm2', provider_id: 'p1', model_id: 'gpt-4o-mini', model_name: 'gpt-4o-mini', name: 'GPT-4o mini', type: 'text', tool_calling: false, context_window: null, max_tokens: null, enabled: true, litellm_params: { model: 'openai/gpt-4o-mini' } },
        ],
      },
    ],
  };

  it('#1181 模型表只有一个 max_tokens 列，不再有 max_output_tokens 列', async () => {
    const { wrapper } = await mountAdmin('/admin/llm', (url) => (url === '/api/admin/llm/providers' ? jsonResponse(200, PROVIDERS_MAXTOKENS) : undefined));
    await flushPromises();
    expect(wrapper.find('[data-test="model-max-output-tokens"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-test="model-row"]')).toHaveLength(2);
    wrapper.unmount();
  });

  it('#1181 新建表单：去掉 max_output 框，「填入推荐值」按 min(floor(ctx/4),65536) 填值且只填不存；保存不带 max_output_tokens', async () => {
    const { wrapper, fetchFn } = await mountAdmin('/admin/llm', (url, init) => {
      if (url === '/api/admin/llm/providers') return jsonResponse(200, PROVIDERS_MAXTOKENS);
      if (url === '/api/admin/llm/providers/p1/models' && init?.method === 'POST') return jsonResponse(200, { model_id: 'm-new' });
      return undefined;
    });
    await flushPromises();
    await wrapper.get('[data-test="open-add-model"]').trigger('click');
    const addForm = wrapper.get('[data-test="add-model-form"]');
    expect(addForm.find('[data-test="add-model-max-output-tokens"]').exists()).toBe(false);
    const maxTokens = addForm.get('[data-test="add-model-max-tokens"]');
    const fillBtn = addForm.get('[data-test="fill-recommended-add-max-tokens"]');
    expect((fillBtn.element as HTMLButtonElement).disabled).toBe(true);
    expect(addForm.find('[data-test="add-recommended-hint"]').exists()).toBe(false);
    await addForm.get('[data-test="add-model-context-window"]').setValue('200000');
    expect((fillBtn.element as HTMLButtonElement).disabled).toBe(false);
    expect(addForm.get('[data-test="add-recommended-hint"]').text()).toContain('50000');
    await fillBtn.trigger('click');
    expect((maxTokens.element as HTMLInputElement).value).toBe('50000');
    await addForm.findAll('input')[0].setValue('new-model');
    await addForm.get('[data-test="add-model-upstream-id"]').setValue('openai/new-model');
    await addForm.trigger('submit.prevent');
    await flushPromises();
    const post = callsTo(fetchFn, 'POST', '/api/admin/llm/providers/p1/models')[0];
    const body = JSON.parse(String(post?.[1]?.body));
    expect(body.max_tokens).toBe(50000);
    expect(body).not.toHaveProperty('max_output_tokens');
    wrapper.unmount();
  });

  it('#1181 新建表单软提醒：缺失 / <8192 / >65536 / 小窗口 / 设了值缺窗口 都不阻断（渲染提醒文案）', async () => {
    const { wrapper } = await mountAdmin('/admin/llm', (url) => (url === '/api/admin/llm/providers' ? jsonResponse(200, PROVIDERS_MAXTOKENS) : undefined));
    await flushPromises();
    await wrapper.get('[data-test="open-add-model"]').trigger('click');
    const addForm = wrapper.get('[data-test="add-model-form"]');
    const window = addForm.get('[data-test="add-model-context-window"]');
    const maxTokens = addForm.get('[data-test="add-model-max-tokens"]');
    expect(addForm.find('[data-test="add-max-tokens-warn-maxTokensWarnMissing"]').exists()).toBe(true);
    await window.setValue('262144');
    await maxTokens.setValue('1024');
    expect(addForm.find('[data-test="add-max-tokens-warn-maxTokensWarnTruncate"]').exists()).toBe(true);
    expect(addForm.find('[data-test="add-max-tokens-warn-maxTokensWarnMissing"]').exists()).toBe(false);
    await maxTokens.setValue('100000');
    expect(addForm.find('[data-test="add-max-tokens-warn-maxTokensWarnOverBudget"]').exists()).toBe(true);
    await window.setValue('100000');
    await maxTokens.setValue('20000');
    expect(addForm.find('[data-test="add-max-tokens-warn-maxTokensWarnSmallWindow"]').exists()).toBe(true);
    await window.setValue('');
    expect(addForm.find('[data-test="add-max-tokens-warn-maxTokensWarnNoWindow"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('#1181 编辑表单：去掉 max_output 框与重设按钮，「填入推荐值」填进 max_tokens，保存带 max_tokens 且不带 max_output_tokens', async () => {
    const { wrapper, fetchFn } = await mountAdmin('/admin/llm', (url, init) => {
      if (url === '/api/admin/llm/providers') return jsonResponse(200, PROVIDERS_MAXTOKENS);
      if (url === '/api/admin/llm/models/m1' && init?.method === 'PATCH') return jsonResponse(200, {});
      return undefined;
    });
    await flushPromises();
    await wrapper.findAll('[data-test="model-row"]')[0].get('[data-test="edit-model"]').trigger('click');
    const editForm = wrapper.get('[data-test="edit-model-form"]');
    expect(editForm.find('[data-test="edit-model-max-output-tokens"]').exists()).toBe(false);
    expect(editForm.find('[data-test="reset-max-output-tokens"]').exists()).toBe(false);
    const maxTokens = editForm.get('[data-test="edit-model-max-tokens"]');
    await editForm.get('[data-test="edit-model-context-window"]').setValue('262144');
    expect(editForm.get('[data-test="edit-recommended-hint"]').text()).toContain('65536');
    await editForm.get('[data-test="fill-recommended-max-tokens"]').trigger('click');
    expect((maxTokens.element as HTMLInputElement).value).toBe('65536');
    await editForm.trigger('submit.prevent');
    await flushPromises();
    const patch = callsTo(fetchFn, 'PATCH', '/api/admin/llm/models/m1')[0];
    const body = JSON.parse(String(patch?.[1]?.body));
    expect(body.max_tokens).toBe(65536);
    expect(body.context_window).toBe(262144);
    expect(body).not.toHaveProperty('max_output_tokens');
    wrapper.unmount();
  });

  it('删除请求失败时确认 modal 保持打开并展示错误', async () => {
    const { wrapper } = await mountAdmin('/admin/llm', (url, init) => {
      if (url === '/api/admin/llm/providers/p1' && init?.method === 'DELETE') {
        return jsonResponse(500, { error: { message: 'delete failed' } });
      }
      return undefined;
    });
    const deleteButton = wrapper.findAll('[data-test="provider-card"]')[0].findAll('button')
      .find((button) => button.text() === '删除')!;
    await deleteButton.trigger('click');
    await wrapper.get('[data-test="confirm-delete"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(true);
    expect(wrapper.find('[role="dialog"]').text()).toContain('delete failed');
  });

  // issue #164：定价（虚拟 key spend 恒 0）
  it('定价：按 USD/1M 填写并换算成每 token；未设定价显式提示；可清空', async () => {
    const providers = {
      items: [
        {
          id: 'p1', name: 'openai', base_url: 'https://api.openai.com/v1',
          models: [
            {
              id: 'm1', provider_id: 'p1', model_id: 'deepseek-v4-pro', model_name: 'deepseek-v4-pro', name: 'V4', type: 'text',
              tool_calling: true, context_window: 128000, max_tokens: 16384, enabled: true,
              litellm_params: { model: 'openai/deepseek-flash' },
              input_cost_per_token: 0.00000028, output_cost_per_token: 0.0000011,
              pricing_configured: true, pricing_source: 'override',
            },
            {
              id: 'm2', provider_id: 'p1', model_id: 'glm-5.3-flash-awq', model_name: 'glm-5.3-flash-awq', name: 'GLM', type: 'text',
              tool_calling: false, context_window: null, max_tokens: null, enabled: true,
              pricing_configured: false, pricing_source: 'none',
            },
          ],
        },
      ],
    };
    const { wrapper, fetchFn } = await mountAdmin('/admin/llm', (url, init) => {
      if (url === '/api/admin/llm/providers') return jsonResponse(200, providers);
      if (url === '/api/admin/llm/providers/p1/models' && init?.method === 'POST') return jsonResponse(201, {});
      if (url === '/api/admin/llm/models/m1' && init?.method === 'PATCH') return jsonResponse(200, {});
      return undefined;
    });
    const rows = wrapper.findAll('[data-test="model-row"]');
    // 已设定价：展示 USD/1M
    expect(rows[0].get('[data-test="model-pricing"]').text()).toContain('$0.28');
    // 未设定价：显式提示，不静默为 0
    expect(rows[1].get('[data-test="model-pricing-missing"]').text()).toBe('未设定价');

    // 新增：填 USD/1M → 提交为每 token（0.5 / 1.5 → 5e-7 / 1.5e-6）
    await wrapper.get('[data-test="open-add-model"]').trigger('click');
    const addForm = wrapper.get('[data-test="add-model-form"]');
    await addForm.findAll('input')[0].setValue('new-model');
    await addForm.get('[data-test="add-model-upstream-id"]').setValue('openai/new-model');
    await addForm.findAll('input')[2].setValue('New');
    await addForm.get('[data-test="add-model-input-cost"]').setValue('0.5');
    await addForm.get('[data-test="add-model-output-cost"]').setValue('1.5');
    await addForm.trigger('submit.prevent');
    await flushPromises();
    const post = callsTo(fetchFn, 'POST', '/api/admin/llm/providers/p1/models')[0];
    const postBody = JSON.parse(String(post[1]?.body));
    expect(postBody.input_cost_per_token).toBeCloseTo(0.0000005, 12);
    expect(postBody.output_cost_per_token).toBeCloseTo(0.0000015, 12);

    // 编辑：回填显式定价（2.8e-7 → 0.28）
    await rows[0].get('[data-test="edit-model"]').trigger('click');
    const editForm = wrapper.get('[data-test="edit-model-form"]');
    expect((editForm.get('[data-test="edit-model-input-cost"]').element as HTMLInputElement).value).toBe('0.28');
    // 清空定价 → PATCH 发 null
    await editForm.get('[data-test="edit-model-clear-pricing"]').setValue(true);
    await editForm.trigger('submit.prevent');
    await flushPromises();
    const patch = callsTo(fetchFn, 'PATCH', '/api/admin/llm/models/m1')[0];
    const patchBody = JSON.parse(String(patch[1]?.body));
    expect(patchBody.input_cost_per_token).toBeNull();
    expect(patchBody.output_cost_per_token).toBeNull();
    wrapper.unmount();
  });

  // issue #1174：cache read / cache write 单价，四价齐全才可用
  it('#1174 定价：四价换算与极小值、逐字段回填（价目表值不冻结）、清空四字段、列表四价与定价不全徽标', async () => {
    const providers = {
      items: [
        {
          id: 'p1', name: 'openai', base_url: 'https://api.openai.com/v1',
          models: [
            {
              // 四价都有生效值，但来源混合：input/cache read 是显式覆盖，output/cache write 来自价目表
              id: 'm1', provider_id: 'p1', model_id: 'mixed-model', model_name: 'mixed-model', name: 'Mixed', type: 'text',
              tool_calling: true, context_window: 128000, max_tokens: 16384, enabled: true,
              litellm_params: { model: 'openai/mixed' },
              input_cost_per_token: 0.00000028, output_cost_per_token: 0.0000011,
              cache_read_input_token_cost: 0.000000028, cache_creation_input_token_cost: 0.00000035,
              pricing_configured: true, pricing_source: 'override',
              cache_pricing_configured: true, available: true,
              pricing_sources: {
                input_cost_per_token: 'override', output_cost_per_token: 'cost_map',
                cache_read_input_token_cost: 'override', cache_creation_input_token_cost: 'cost_map',
              },
            },
            {
              // input/output 显式、cache 没设 ⇒ 生效值由 input 兜底 ⇒ 定价不全、不可用
              id: 'm2', provider_id: 'p1', model_id: 'no-cache-model', model_name: 'no-cache-model', name: 'NoCache', type: 'text',
              tool_calling: true, context_window: null, max_tokens: null, enabled: true,
              input_cost_per_token: 0.000001, output_cost_per_token: 0.000002,
              cache_read_input_token_cost: 0.000001, cache_creation_input_token_cost: 0.000001,
              pricing_configured: true, pricing_source: 'override',
              cache_pricing_configured: false, available: false,
              pricing_sources: {
                input_cost_per_token: 'override', output_cost_per_token: 'override',
                cache_read_input_token_cost: 'fallback_input', cache_creation_input_token_cost: 'fallback_input',
              },
            },
          ],
        },
      ],
    };
    const { wrapper, fetchFn } = await mountAdmin('/admin/llm', (url, init) => {
      if (url === '/api/admin/llm/providers') return jsonResponse(200, providers);
      if (url === '/api/admin/llm/providers/p1/models' && init?.method === 'POST') return jsonResponse(201, {});
      if (url === '/api/admin/llm/models/m1' && init?.method === 'PATCH') return jsonResponse(200, {});
      return undefined;
    });
    const rows = wrapper.findAll('[data-test="model-row"]');
    // 四价齐全：价格列展示四个 USD/1M 价
    const priced = rows[0].get('[data-test="model-pricing"]').text();
    expect(priced).toContain('$0.28');
    expect(priced).toContain('$1.1');
    expect(priced).toContain('$0.028');
    expect(priced).toContain('$0.35');
    // cache 只有兜底值：徽标「定价不全」，不展示价格
    expect(rows[1].get('[data-test="model-pricing-incomplete"]').text()).toBe('定价不全（缺 cache 单价）');
    expect(rows[1].find('[data-test="model-pricing"]').exists()).toBe(false);

    // 新增：USD/1M → 每 token，含极小值（cache read 0.1 → 1e-7）与 0（cache write 合法值）
    await wrapper.get('[data-test="open-add-model"]').trigger('click');
    const addForm = wrapper.get('[data-test="add-model-form"]');
    await addForm.findAll('input')[0].setValue('four-price');
    await addForm.get('[data-test="add-model-upstream-id"]').setValue('openai/four-price');
    await addForm.findAll('input')[2].setValue('Four');
    await addForm.get('[data-test="add-model-input-cost"]').setValue('0.5');
    await addForm.get('[data-test="add-model-output-cost"]').setValue('1.5');
    await addForm.get('[data-test="add-model-cache-read-cost"]').setValue('0.1');
    await addForm.get('[data-test="add-model-cache-write-cost"]').setValue('0');
    await addForm.trigger('submit.prevent');
    await flushPromises();
    const postBody = JSON.parse(String(callsTo(fetchFn, 'POST', '/api/admin/llm/providers/p1/models')[0][1]?.body));
    expect(postBody.input_cost_per_token).toBeCloseTo(0.0000005, 12);
    expect(postBody.output_cost_per_token).toBeCloseTo(0.0000015, 12);
    expect(postBody.cache_read_input_token_cost).toBeCloseTo(0.0000001, 12);
    expect(postBody.cache_creation_input_token_cost).toBe(0);

    // 编辑：逐字段回填——只有 source=override 的字段回填，价目表值留空（不冻结成覆盖值）
    await rows[0].get('[data-test="edit-model"]').trigger('click');
    const editForm = wrapper.get('[data-test="edit-model-form"]');
    const inputValue = (sel: string) => (editForm.get(sel).element as HTMLInputElement).value;
    expect(inputValue('[data-test="edit-model-input-cost"]')).toBe('0.28');
    expect(inputValue('[data-test="edit-model-output-cost"]')).toBe('');
    expect(inputValue('[data-test="edit-model-cache-read-cost"]')).toBe('0.028');
    expect(inputValue('[data-test="edit-model-cache-write-cost"]')).toBe('');
    // 只有一个字段是 override 也要给出「清空定价」
    expect(editForm.find('[data-test="edit-model-clear-pricing"]').exists()).toBe(true);

    // 只补 cache write（3.75 USD/1M）：回填过的 override 字段原值重发，**没回填的价目表字段一个键都不带**
    // ⇒ 不会被冻结成覆盖值。
    await editForm.get('[data-test="edit-model-cache-write-cost"]').setValue('3.75');
    await editForm.trigger('submit.prevent');
    await flushPromises();
    const patchBody = JSON.parse(String(callsTo(fetchFn, 'PATCH', '/api/admin/llm/models/m1')[0][1]?.body));
    expect(patchBody.cache_creation_input_token_cost).toBeCloseTo(0.00000375, 12);
    expect(patchBody.input_cost_per_token).toBeCloseTo(0.00000028, 12);
    expect(patchBody.cache_read_input_token_cost).toBeCloseTo(0.000000028, 12);
    expect(Object.hasOwn(patchBody, 'output_cost_per_token')).toBe(false);

    // 清空定价：四个字段一起发 null
    await wrapper.findAll('[data-test="model-row"]')[0].get('[data-test="edit-model"]').trigger('click');
    const clearForm = wrapper.get('[data-test="edit-model-form"]');
    await clearForm.get('[data-test="edit-model-clear-pricing"]').setValue(true);
    await clearForm.trigger('submit.prevent');
    await flushPromises();
    const cleared = JSON.parse(String(callsTo(fetchFn, 'PATCH', '/api/admin/llm/models/m1')[1][1]?.body));
    expect(cleared.input_cost_per_token).toBeNull();
    expect(cleared.output_cost_per_token).toBeNull();
    expect(cleared.cache_read_input_token_cost).toBeNull();
    expect(cleared.cache_creation_input_token_cost).toBeNull();
    wrapper.unmount();
  });

  // --- #296：两个名字分开（调用名 = 数据面 model_name，显示名 = display_name） -----------------
  const TWO_NAMES_PROVIDERS = {
    items: [
      {
        id: 'p1', name: 'openai', base_url: 'https://api.openai.com/v1',
        models: [
          { id: 'm1', provider_id: 'p1', model_id: 'gpt-4o', model_name: 'gpt-4o', name: 'GPT-4o 展示名', type: 'text', tool_calling: true, context_window: 128000, max_tokens: 16384, enabled: true, litellm_params: { model: 'openai/gpt-4o' } },
        ],
      },
      {
        id: 'p2', name: 'anthropic', base_url: 'https://api.anthropic.com',
        models: [
          { id: 'm2', provider_id: 'p2', model_id: 'claude别名', model_name: 'gpt-4o', name: '跨供应商重名', type: 'text', tool_calling: false, context_window: null, max_tokens: null, enabled: true },
        ],
      },
    ],
  };

  it('#296 列表：调用名与显示名两列都可见，调用名是操作面；重名被标出来（网关不拦重名）', async () => {
    const { wrapper } = await mountAdmin('/admin/llm', (url) => {
      if (url === '/api/admin/llm/providers') return jsonResponse(200, TWO_NAMES_PROVIDERS);
      return undefined;
    });
    const head = wrapper.get('[data-test="provider-card"]').get('table thead');
    expect(head.text()).toContain('调用名');
    expect(head.text()).toContain('显示名');

    const first = wrapper.findAll('[data-test="model-row"]')[0];
    expect(first.findAll('td')[0].get('[data-test="model-call-name"]').text(), '调用名列（第一列）').toBe('gpt-4o');
    expect(first.findAll('td')[1].text(), '显示名列').toBe('GPT-4o 展示名');

    // 跨供应商同名（LiteLLM 的路由名是全局的）⇒ 两边都标出来（重名是对称事实，只标一个会看漏）
    const second = wrapper.findAll('[data-test="model-row"]')[1];
    expect(second.get('[data-test="model-call-name"]').text()).toBe('gpt-4o');
    expect(second.get('[data-test="model-call-name-duplicate"]').text()).toContain('调用名重复');
    expect(first.get('[data-test="model-call-name-duplicate"]').text()).toContain('调用名重复');
    expect(wrapper.findAll('[data-test="model-call-name-duplicate"]')).toHaveLength(2);
    wrapper.unmount();
  });

  it('#296 编辑表单：两个字段分开，各自带说明；调用名回填的是数据面 model_name', async () => {
    const { wrapper } = await mountAdmin('/admin/llm', (url) => {
      if (url === '/api/admin/llm/providers') return jsonResponse(200, TWO_NAMES_PROVIDERS);
      return undefined;
    });
    await wrapper.get('[data-test="model-row"]').get('[data-test="edit-model"]').trigger('click');
    const editForm = wrapper.get('[data-test="edit-model-form"]');
    const callName = editForm.get('[data-test="edit-model-call-name"]');
    const displayName = editForm.get('[data-test="edit-model-display-name"]');
    expect((callName.element as HTMLInputElement).value, '调用名预填 model_name（不是显示名）').toBe('gpt-4o');
    expect((displayName.element as HTMLInputElement).value).toBe('GPT-4o 展示名');
    expect(callName.attributes('required')).toBeDefined();
    const labels = editForm.text();
    expect(labels).toContain('FDE 请求实际发的名字');
    expect(labels, '显示名一句说明要点明它只影响展示').toContain('不影响 FDE 请求里发的名字');
    wrapper.unmount();
  });

  it('#296 改调用名：点提交先出确认（点名旧名→新名），**确认前一个 PATCH 都不发**；取消也不发', async () => {
    const { wrapper, fetchFn } = await mountAdmin('/admin/llm', (url, init) => {
      if (url === '/api/admin/llm/models/m1' && init?.method === 'PATCH') return jsonResponse(200, {});
      return undefined;
    });
    await wrapper.get('[data-test="model-row"]').get('[data-test="edit-model"]').trigger('click');
    const editForm = wrapper.get('[data-test="edit-model-form"]');
    await editForm.get('[data-test="edit-model-call-name"]').setValue('gpt-4o-new');
    await editForm.trigger('submit.prevent');
    await flushPromises();

    const confirm = wrapper.get('[data-test="call-name-confirm"]');
    expect(confirm.attributes('role')).toBe('alertdialog');
    expect(confirm.text()).toContain('把调用名从 gpt-4o 改成 gpt-4o-new');
    expect(confirm.text()).toContain('FDE 请求里实际发的名字会跟着变');
    expect(confirm.text()).toContain('仍在发旧名的请求会失败');
    expect(callsTo(fetchFn, 'PATCH', '/api/admin/llm/models/m1')).toHaveLength(0);

    await wrapper.get('[data-test="cancel-call-name"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="call-name-confirm"]').exists()).toBe(false);
    expect(callsTo(fetchFn, 'PATCH', '/api/admin/llm/models/m1')).toHaveLength(0);
    wrapper.unmount();
  });

  it('#296 确认后发出的 PATCH 同时带 call_name 与 name（两个字段各写各的位置）', async () => {
    const { wrapper, fetchFn } = await mountAdmin('/admin/llm', (url, init) => {
      if (url === '/api/admin/llm/models/m1' && init?.method === 'PATCH') return jsonResponse(200, {});
      return undefined;
    });
    await wrapper.get('[data-test="model-row"]').get('[data-test="edit-model"]').trigger('click');
    const editForm = wrapper.get('[data-test="edit-model-form"]');
    await editForm.get('[data-test="edit-model-call-name"]').setValue('  gpt-4o-new  ');
    await editForm.get('[data-test="edit-model-display-name"]').setValue('新展示名');
    await editForm.trigger('submit.prevent');
    await flushPromises();
    expect(callsTo(fetchFn, 'PATCH', '/api/admin/llm/models/m1')).toHaveLength(0);

    await wrapper.get('[data-test="confirm-call-name"]').trigger('click');
    await flushPromises();

    const patch = callsTo(fetchFn, 'PATCH', '/api/admin/llm/models/m1')[0];
    expect(JSON.parse(String(patch?.[1]?.body))).toEqual({
      model: 'openai/gpt-4o', call_name: 'gpt-4o-new', name: '新展示名', type: 'text',
      tool_calling: true, context_window: 128000, max_tokens: 16384,
    });
    expect(wrapper.find('[data-test="call-name-confirm"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('#296 只改显示名 ⇒ 不出确认、直接提交，且 body 不带 call_name（服务端因此不触发立即对账）', async () => {
    const { wrapper, fetchFn } = await mountAdmin('/admin/llm', (url, init) => {
      if (url === '/api/admin/llm/models/m1' && init?.method === 'PATCH') return jsonResponse(200, {});
      return undefined;
    });
    await wrapper.get('[data-test="model-row"]').get('[data-test="edit-model"]').trigger('click');
    const editForm = wrapper.get('[data-test="edit-model-form"]');
    await editForm.get('[data-test="edit-model-display-name"]').setValue('只是换个展示名');
    await editForm.trigger('submit.prevent');
    await flushPromises();

    expect(wrapper.find('[data-test="call-name-confirm"]').exists()).toBe(false);
    const patch = callsTo(fetchFn, 'PATCH', '/api/admin/llm/models/m1')[0];
    const body = JSON.parse(String(patch?.[1]?.body));
    expect(body.name).toBe('只是换个展示名');
    expect(body, '没改调用名就不要带它（带了服务端会去做一次对账）').not.toHaveProperty('call_name');
    wrapper.unmount();
  });

  it('#296 调用名留空 ⇒ 不提交并点名必填（不许静默回退成旧名）', async () => {
    const { wrapper, fetchFn } = await mountAdmin('/admin/llm', (url, init) => {
      if (url === '/api/admin/llm/models/m1' && init?.method === 'PATCH') return jsonResponse(200, {});
      return undefined;
    });
    await wrapper.get('[data-test="model-row"]').get('[data-test="edit-model"]').trigger('click');
    const editForm = wrapper.get('[data-test="edit-model-form"]');
    await editForm.get('[data-test="edit-model-call-name"]').setValue('   ');
    await editForm.trigger('submit.prevent');
    await flushPromises();

    expect(wrapper.get('[data-test="edit-model-call-name-error"]').text()).toContain('调用名不能为空');
    expect(callsTo(fetchFn, 'PATCH', '/api/admin/llm/models/m1')).toHaveLength(0);
    wrapper.unmount();
  });

});

describe('Admin modals', () => {
  it('Esc closes the modal, focuses its first input, restores the trigger, and unlocks prior scroll state', async () => {
    const { wrapper } = await mountAdmin('/admin/llm');
    const trigger = wrapper.get('[data-test="open-add-provider"]');
    document.body.style.overflow = 'clip';
    (trigger.element as HTMLElement).focus();
    await trigger.trigger('click');
    await flushPromises();

    const input = wrapper.get('[data-test="add-provider-form"] input').element;
    expect(document.activeElement).toBe(input);
    expect(document.body.style.overflow).toBe('hidden');
    await wrapper.get('[data-test="add-provider-form"] input').trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    expect(document.activeElement).toBe(trigger.element);
    expect(document.body.style.overflow).toBe('clip');
    wrapper.unmount();
  });

  it('clicking the backdrop closes the modal but clicking its contents does not', async () => {
    const { wrapper } = await mountAdmin('/admin/llm');
    await wrapper.get('[data-test="open-add-provider"]').trigger('click');
    await flushPromises();
    await wrapper.get('[role="dialog"]').trigger('click');
    expect(wrapper.find('[role="dialog"]').exists()).toBe(true);
    await wrapper.get('[data-test="modal-backdrop"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('failed create does not close the form or discard its input', async () => {
    const { wrapper } = await mountAdmin('/admin/llm', (url, init) => {
      if (url === '/api/admin/llm/providers' && init?.method === 'POST') {
        return jsonResponse(500, { error: { message: 'provider create failed' } });
      }
      return undefined;
    });
    await wrapper.get('[data-test="open-add-provider"]').trigger('click');
    const form = wrapper.get('[data-test="add-provider-form"]');
    await form.findAll('input')[0].setValue('kept-name');
    await form.findAll('input')[1].setValue('https://provider.example/v1');
    await form.trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.find('[role="dialog"]').exists()).toBe(true);
    expect(form.text()).toContain('provider create failed');
    expect((wrapper.get('[data-test="add-provider-form"] input').element as HTMLInputElement).value)
      .toBe('kept-name');
    wrapper.unmount();
  });
});

describe('AdminView · FDE 用户', () => {
  it('编辑 modal 展示用户与 LLM 提示、最近登录；新用户成功后展示一次性 TOTP modal', async () => {
    const created = {
      user: { id: 'u3', login: 'carol', display_name: 'Carol', role: 'fde', fde_name: 'carol', status: 'active' },
      totp_uri: 'otpauth://totp/erix-station:carol?secret=JBSWY3DPEHPK3PXP&issuer=erix-station',
      totp_secret: 'JBSWY3DPEHPK3PXP',
    };
    const { wrapper, fetchFn } = await mountAdmin('/admin/users', (url, init) => {
      if ((url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && init?.method === 'POST') return jsonResponse(201, created);
      return undefined;
    });
    const list = wrapper.find('[data-test="user-list"]');
    expect(list.text()).toContain('alice');
    expect(list.findAll('[data-test="user-row"]')).toHaveLength(2);
    expect(list.text()).toContain('✓');
    expect(list.findAll('thead th')).toHaveLength(11);
    // 列序账（#817 重排后只改了「工位」那一列的**文案**，列序/下标一个没动）：
    // 0 登录名 / 1 显示名 / 2 角色 / 3 默认语言 / 4 FDE / 5 MFA / 6 状态 / 7 工位 / 8 周期·用量 / 9 最后活动 / 10 操作。
    // 下标 7 旧文案是「开户 / 下线」（三行话），#817 收成四态一行的「工位」。
    expect(list.findAll('thead th')[7].text()).toBe('工位');
    // issue #497：第 10 列的语义从「最近登录」换成「最后活动」。
    // issue #800 插了「周期 / 用量」、#828 又插了「默认语言」⇒ 活动列再往后顺一位（下标 9）。
    expect(list.findAll('thead th')).toHaveLength(11);
    expect(list.findAll('thead th')[9].text()).toBe('最后活动');
    const rows = list.findAll('[data-test="user-row"]');
    expect(rows[0].findAll('td')).toHaveLength(11);
    expect(rows[0].findAll('td')[7].text()).toContain('失败');
    expect(rows[0].findAll('td')[7].find('span').attributes('title')).toBe('Docker unavailable');
    // —— 第 10 格（issue #497）：两行同格，值与顺序都由**精确等值**钉死（不是 toContain / not.toBe）——
    const activityAlice = rows[0].findAll('td')[9];
    const mainAlice = activityAlice.get('[data-test="user-activity-main"]').text();
    const subAlice = activityAlice.get('[data-test="user-login-sub"]').text();
    expect(mainAlice).toBe(new Date('2026-10-04T08:30:00.000Z').toLocaleString('zh-CN'));
    expect(subAlice).toBe(`登录于 ${new Date('2026-10-03T12:00:00.000Z').toLocaleString('zh-CN')}`);
    // 整格文本 = 主行 + 副行，一字不多：一次同时钉住「两行都在」「活动在前」「没有第三行偷进来」
    expect(activityAlice.text()).toBe(`${mainAlice}${subAlice}`);
    // 副行是小字（「副行」是设计判据，不是随便两个 span）
    expect(activityAlice.get('[data-test="user-login-sub"]').attributes('class')).toContain('text-xs');

    const activityBob = rows[1].findAll('td')[9];
    expect(activityBob.get('[data-test="user-activity-main"]').text()).toBe('从未活动');
    expect(activityBob.find('[data-test="user-login-sub"]').exists()).toBe(false);
    // 红线：空值既不是「今天」也不是空串，而且**整格**就只有这两个字
    expect(activityBob.text()).toBe('从未活动');
    expect(rows[0].findAll('button')).toHaveLength(3);
    expect(list.find('[data-test="user-menu-button"]').exists()).toBe(false);
    expect(rows[0].attributes('tabindex')).toBeUndefined();
    await rows[0].trigger('click');
    expect(wrapper.find('[data-test="user-details-modal"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="view-user"]').exists()).toBe(false);
    await rows[1].get('[data-test="edit-user"]').trigger('click');
    await flushPromises();
    const editor = wrapper.get('[data-test="user-edit-modal"]');
    expect(editor.text()).toContain('bob');
    expect((editor.get('[data-test="user-profile-form"] input').element as HTMLInputElement).value).toBe('Bob');
    expect(editor.get('[data-test="edit-tab-profile"]').attributes('aria-selected')).toBe('true');
    await editor.get('[data-test="edit-tab-llm"]').trigger('click');
    expect(editor.get('[data-test="edit-panel-llm"]').text()).toContain('该用户未配置 fde_name，无需 LLM 配置。');
    await editor.get('[aria-label="关闭"]').trigger('click');

    await wrapper.get('[data-test="open-add-user"]').trigger('click');
    const form = wrapper.get('[data-test="add-user-form"]');
    await form.findAll('input')[0].setValue('carol');
    await form.findAll('input')[1].setValue('Carol');
    await form.get('[data-test="generate-password"]').trigger('click');
    const generatedPassword = (form.get('#new-user-password').element as HTMLInputElement).value;
    expect(generatedPassword).toHaveLength(16);
    expect(generatedPassword).toMatch(/[a-z]/);
    expect(generatedPassword).toMatch(/[A-Z]/);
    expect(generatedPassword).toMatch(/[0-9]/);
    await form.get('#new-user-password').setValue('pass123');
    await form.get('[data-test="user-email"]').setValue('carol@example.test');
    await form.get('[data-test="user-fde-name"]').setValue('carol');
    await form.get('[data-test="new-user-git-host"]').setValue('gh1');
    await form.get('[data-test="new-user-llm-provider"]').setValue('p1');
    // 模型选项给人看的是「展示名 (调用名)」，不是主键 model_id（真实环境那是 LiteLLM 的 UUID）。
    expect(form.get('[data-test="new-user-main-model"]').findAll('option').map((o) => o.text()))
      .toEqual(['选择主模型', 'GPT-4o (gpt-4o)']);
    await form.get('[data-test="new-user-main-model"]').setValue('m1');
    await form.get('[data-test="user-totp-enabled"]').setValue(true);
    await form.trigger('submit.prevent');
    await flushPromises();

    expect(JSON.parse(String(callsTo(fetchFn, 'POST', '/api/admin/users')[0][1]?.body))).toEqual({
      login: 'carol', display_name: 'Carol', password: 'pass123', email: 'carol@example.test',
      fde_name: 'carol', git_host_id: 'gh1',
      llm: { provider_id: 'p1', main_model_id: 'm1', embedding_model_id: null, vision_model_id: null },
      totp_enabled: true,
    });
    const totp = wrapper.get('[data-test="totp-box"]');
    expect(totp.text()).toContain('仅此一次显示');
    expect(totp.text()).toContain(created.totp_uri);
    expect(totp.text()).toContain(created.totp_secret);
    expect(totp.find('img').attributes('src')).toBe('data:image/png;base64,MOCKQR');
    expect(totp.find('[data-test="copy-totp-uri"]').exists()).toBe(true);
    expect(totp.find('[data-test="copy-totp-secret"]').exists()).toBe(true);
    await wrapper.get('[data-test="totp-saved"]').trigger('click');
    expect(wrapper.find('[data-test="totp-box"]').exists()).toBe(false);
    wrapper.unmount();
  });

  // issue #497（迁移 0031）：「最后活动」与「最近登录」是两条时间线，管理台必须分得开。
  // 三格逐个钉（每格都是**可失败**的精确等值：改回旧实现、或把 null 渲染成「今天」/空串，都会红）。
  it('issue #497：第 9 格（#800 插列后）两行——活动时刻、从未活动、以及「有登录但从未活动」的第三种形状', async () => {
    const zh = (iso: string) => new Date(iso).toLocaleString('zh-CN');
    const mk = (over: Record<string, unknown>) => ({
      id: `u-${String(over.login)}`, display_name: null, role: 'fde' as const, fde_name: null,
      status: 'active' as const, totp_enabled: false, git_host_id: null,
      onboarding: null, offboarding: undefined,
      last_login_at: null, last_activity_at: null,
      ...over,
    });
    const { wrapper } = await mountAdmin('/admin/users', (url, init) => (url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && !init?.method
      ? jsonResponse(200, {
        items: [
          mk({ login: 'spoke', last_activity_at: '2026-11-11T01:32:38.000Z', last_login_at: '2026-10-03T12:00:00.000Z' }),
          mk({ login: 'lurker', last_activity_at: null, last_login_at: '2026-11-11T09:00:00.000Z' }),
          mk({ login: 'ghost', last_activity_at: null, last_login_at: null }),
        ],
      })
      : undefined);

    const cellOf = (login: string) => {
      const row = wrapper.findAll('[data-test="user-row"]').find((r) => r.get('td').text().includes(login));
      if (!row) throw new Error(`没有 ${login} 这一行（判据会空转）`);
      return row.findAll('td')[9];
    };

    // ① 说过话，而且**活动比登录新** ⇒ 两行都在，主行是活动、副行是登录
    const spoke = cellOf('spoke');
    expect(spoke.get('[data-test="user-activity-main"]').text()).toBe(zh('2026-11-11T01:32:38.000Z'));
    expect(spoke.get('[data-test="user-login-sub"]').text()).toBe(`登录于 ${zh('2026-10-03T12:00:00.000Z')}`);
    expect(spoke.text()).toBe(`${zh('2026-11-11T01:32:38.000Z')}登录于 ${zh('2026-10-03T12:00:00.000Z')}`);

    // ② 只登录没说话（**这一格才是本单存在的理由**：旧形态在这里显示登录时刻，等于把「挂机」读成「还在用」）
    const lurker = cellOf('lurker');
    expect(lurker.get('[data-test="user-activity-main"]').text()).toBe('从未活动');
    expect(lurker.get('[data-test="user-login-sub"]').text()).toBe(`登录于 ${zh('2026-11-11T09:00:00.000Z')}`);
    expect(lurker.text()).toBe(`从未活动登录于 ${zh('2026-11-11T09:00:00.000Z')}`);
    // 活动那一行**没有**被登录时刻污染（旧实现就是拿 last_login_at 填这一格）
    expect(lurker.get('[data-test="user-activity-main"]').text()).not.toContain(zh('2026-11-11T09:00:00.000Z'));

    // ③ 两个都没有 ⇒ 只有主行「从未活动」，副行整行不渲染（不是「登录于 从未登录」）
    const ghost = cellOf('ghost');
    expect(ghost.get('[data-test="user-activity-main"]').text()).toBe('从未活动');
    expect(ghost.find('[data-test="user-login-sub"]').exists()).toBe(false);
    expect(ghost.text()).toBe('从未活动');

    // ④ **hover 全文**（M5 补的回归：真机 e2e 里副行被列宽截断成「登录于 2026/11/12,…」，
    //    而旧版是 `<td :title=…>` 整格能看全文 ⇒ 两行化之后这个既有能力丢了，本 PR 必须自己补回）。
    //    判据写成「title == 那一行被截断前的全文」，两行各自成立；时间源也必须各归各的。
    const spokeMain = spoke.get('[data-test="user-activity-main"]');
    const spokeSub = spoke.get('[data-test="user-login-sub"]');
    expect(spokeMain.attributes('title')).toBe(zh('2026-11-11T01:32:38.000Z'));
    expect(spokeSub.attributes('title')).toBe(`登录于 ${zh('2026-10-03T12:00:00.000Z')}`);
    expect(spokeMain.attributes('title')).toBe(spokeMain.text());
    expect(spokeSub.attributes('title')).toBe(spokeSub.text());
    // 副行那条 title 必须来自**登录**这一侧：不许拿活动时刻去填（两行各说各话，hover 也一样）
    expect(spokeSub.attributes('title')).not.toContain(zh('2026-11-11T01:32:38.000Z'));

    // 空值那一格 hover 也得说话：主行 title = 「从未活动」，副行仍是完整登录时刻
    expect(lurker.get('[data-test="user-activity-main"]').attributes('title')).toBe('从未活动');
    expect(lurker.get('[data-test="user-login-sub"]').attributes('title'))
      .toBe(`登录于 ${zh('2026-11-11T09:00:00.000Z')}`);
    expect(ghost.get('[data-test="user-activity-main"]').attributes('title')).toBe('从未活动');

    // 红线：任何一格都不许把空值渲染成「今天」/空串（没数据就没资格承诺）
    for (const cell of [spoke, lurker, ghost]) {
      const main = cell.get('[data-test="user-activity-main"]').text();
      expect(main).not.toBe('');
      expect(main).not.toMatch(/今天|昨天|now|today/i);
    }
    wrapper.unmount();
  });

  it('编辑 modal 默认显示资料 tab；四个 tab 可访问切换且保留资料表单输入', async () => {
    const { wrapper } = await mountAdmin('/admin/users', (url) =>
      url === '/api/admin/fdes/alpha-fde/llm'
        ? jsonResponse(200, { config: null, active_run: false })
        : undefined);
    const row = wrapper.findAll('[data-test="user-row"]').find((item) => item.text().includes('alice'));
    if (!row) throw new Error('alice row not found');
    await row.get('[data-test="edit-user"]').trigger('click');

    const editor = wrapper.get('[data-test="user-edit-modal"]');
    // feat-261110-02：新增「二次验证」一档（在安全之后、LLM 之前）⇒ 循环名单跟着走，
    // 否则新 tab 既没被选中过、也没被「其它 tab 选中时它必须不选中」兼顾到。
    const tabNames = ['profile', 'security', 'mfa', 'llm', 'danger'] as const;
    expect(editor.get('[role="tablist"]').classes()).toContain('flex-wrap');
    expect(wrapper.find('[data-test="view-user"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="user-details-modal"]').exists()).toBe(false);
    expect(editor.get('[data-test="edit-panel-profile"]').isVisible()).toBe(true);
    await editor.get('[data-test="user-profile-form"] input').setValue('Edited but not saved');
    setLocale('en');
    await flushPromises();
    expect(editor.get('[data-test="edit-tab-profile"]').text()).toBe('Profile');
    expect(editor.get('[data-test="edit-tab-security"]').text()).toBe('Security');
    expect(editor.get('[data-test="edit-tab-mfa"]').text()).toBe('Sign-in methods');
    expect(editor.get('[data-test="edit-tab-llm"]').text()).toBe('LLM & Repository');
    expect(editor.get('[data-test="edit-tab-danger"]').text()).toBe('Danger zone');
    setLocale('zh-CN');
    await flushPromises();

    for (const name of tabNames) {
      const tab = editor.get(`[data-test="edit-tab-${name}"]`);
      const panel = editor.get(`[data-test="edit-panel-${name}"]`);
      await tab.trigger('click');
      if (name === 'llm') await flushPromises();
      expect(tab.attributes('aria-selected')).toBe('true');
      expect(tab.attributes('aria-controls')).toBe(`edit-panel-${name}`);
      expect(panel.attributes('role')).toBe('tabpanel');
      expect(panel.attributes('aria-labelledby')).toBe(`edit-tab-${name}`);
      expect(panel.isVisible()).toBe(true);
      if (name === 'security') {
        expect(panel.text()).toContain('重置用户密码');
        // feat-261110-02：TOTP 与邮件码已整块搬走 ⇒ 「安全」里不得再残留它们（同屏两份就是两套真相）。
        expect(panel.text()).toContain('文件上传');
        expect(panel.text()).not.toContain('TOTP 设置');
        expect(panel.find('[data-test="mail-otp-section"]').exists()).toBe(false);
      } else if (name === 'mfa') {
        // feat-261110-03：这一档现在是「两个勾选框 + 勾上才展开」⇒ 先各自勾上（驱动方式），
        // 再断「mfa 必须**同时**含两块」（一个 tab 只放一块就是把第二因素拆了两处）。
        expect(panel.find('[data-test="totp-settings-section"]').exists(), 'TOTP 那一位的勾选框初值来自 DTO')
          .toBe(true);
        await panel.get('[data-test="mail-otp-enabled"]').setValue(true);
        expect(panel.text()).toContain('TOTP 设置');
        expect(panel.find('[data-test="mail-otp-section"]').exists()).toBe(true);
      } else if (name === 'llm') {
        await panel.get('[data-test="provider-select"]').setValue('p2');
      }
      for (const otherName of tabNames.filter((candidate) => candidate !== name)) {
        expect(editor.get(`[data-test="edit-tab-${otherName}"]`).attributes('aria-selected')).toBe('false');
        expect(editor.get(`[data-test="edit-panel-${otherName}"]`).isVisible()).toBe(false);
      }
    }

    await editor.get('[data-test="edit-tab-llm"]').trigger('click');
    expect((editor.get('[data-test="edit-panel-llm"] [data-test="provider-select"]').element as HTMLSelectElement).value)
      .toBe('p2');
    await editor.get('[data-test="edit-tab-profile"]').trigger('click');
    expect((editor.get('[data-test="user-profile-form"] input').element as HTMLInputElement).value)
      .toBe('Edited but not saved');
    await editor.get('[data-test="edit-tab-danger"]').trigger('click');
    await editor.get('[aria-label="关闭"]').trigger('click');
    await row.get('[data-test="edit-user"]').trigger('click');
    expect(wrapper.get('[data-test="user-edit-modal"] [data-test="edit-tab-profile"]').attributes('aria-selected'))
      .toBe('true');
    wrapper.unmount();
  });

  it('默认不勾选 TOTP；重激活响应显示提示且不展示一次性盒', async () => {
    const created = {
      user: { id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alpha-fde', status: 'active', totp_enabled: false },
      reactivated: true,
    };
    const { wrapper, fetchFn } = await mountAdmin('/admin/users', (url, init) => {
      if ((url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && init?.method === 'POST') return jsonResponse(201, created);
      return undefined;
    });
    try {
      await wrapper.get('[data-test="open-add-user"]').trigger('click');
      const form = wrapper.get('[data-test="add-user-form"]');
      const totpCheckbox = form.get('[data-test="user-totp-enabled"]').element as HTMLInputElement;
      expect(totpCheckbox.checked).toBe(false);
      await form.findAll('input')[0].setValue('dave');
      await form.get('#new-user-password').setValue('pass123');
      await form.get('[data-test="user-email"]').setValue('dave@example.test');
      await form.get('[data-test="user-fde-name"]').setValue('dave');
      await form.get('[data-test="new-user-git-host"]').setValue('gh1');
      await form.get('[data-test="new-user-llm-provider"]').setValue('p1');
      await form.get('[data-test="new-user-main-model"]').setValue('m1');
      await form.trigger('submit.prevent');
      await flushPromises();

      expect(JSON.parse(String(callsTo(fetchFn, 'POST', '/api/admin/users')[0][1]?.body))).toEqual({
        login: 'dave', display_name: '', password: 'pass123', email: 'dave@example.test',
        fde_name: 'dave', git_host_id: 'gh1',
        llm: { provider_id: 'p1', main_model_id: 'm1', embedding_model_id: null, vision_model_id: null },
        totp_enabled: false,
      });
      expect(wrapper.find('[data-test="add-user-form"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="totp-box"]').exists()).toBe(false);
      expect(wrapper.text()).toContain('已重新激活既有 FDE 账号');
    } finally {
      wrapper.unmount();
    }
  });

  it('创建用户表单必须先选择有效主模型；目录不可用时显示错误并禁止提交', async () => {
    const { wrapper, fetchFn, pinia } = await mountAdmin();
    try {
      await wrapper.get('[data-test="open-add-user"]').trigger('click');
      await flushPromises();
      const form = wrapper.get('[data-test="add-user-form"]');
      await form.findAll('input')[0].setValue('no-model');
      await form.get('#new-user-password').setValue('pass123');
      await form.get('[data-test="user-email"]').setValue('no-model@example.test');
      await form.get('[data-test="user-fde-name"]').setValue('no-model');
      await form.get('[data-test="new-user-git-host"]').setValue('gh1');
      const submit = form.get('button[type="submit"]');
      expect((submit.element as HTMLButtonElement).disabled).toBe(true);
      await form.trigger('submit.prevent');
      expect(callsTo(fetchFn, 'POST', '/api/admin/users')).toHaveLength(0);

      await form.get('[data-test="new-user-llm-provider"]').setValue('p1');
      await form.get('[data-test="new-user-main-model"]').setValue('m1');
      expect((submit.element as HTMLButtonElement).disabled).toBe(false);

      const store = useAdminStore(pinia);
      store.providersLoaded = false;
      store.llmErr = 'LiteLLM is unavailable';
      await flushPromises();
      expect(form.find('[role="alert"]').text()).toMatch(/启用或修复|Enable or repair/i);
      expect((submit.element as HTMLButtonElement).disabled).toBe(true);
      await form.trigger('submit.prevent');
      expect(callsTo(fetchFn, 'POST', '/api/admin/users')).toHaveLength(0);
    } finally {
      wrapper.unmount();
    }
  });

  it('在编辑 modal 中绑定或重绑 TOTP 后只展示一次新密钥', async () => {
    const enrolled = {
      user: { ...USERS.items[1], totp_enabled: true },
      totp_uri: 'otpauth://totp/erix-station:bob?secret=TEST_ONLY_TOTP_SEED&issuer=erix-station',
      totp_secret: 'TEST_ONLY_TOTP_SEED',
    };
    const { wrapper, fetchFn } = await mountAdmin('/admin/users', (url, init) => {
      if (url === '/api/admin/users/u2/totp-enroll' && init?.method === 'POST') {
        return jsonResponse(200, enrolled);
      }
      return undefined;
    });
    const bobRow = wrapper.findAll('[data-test="user-row"]').find((row) => row.text().includes('bob'));
    if (!bobRow) throw new Error('bob row not found');
    await bobRow.get('[data-test="edit-user"]').trigger('click');
    const editor = wrapper.get('[data-test="user-edit-modal"]');
    await editor.get('[data-test="edit-tab-mfa"]').trigger('click');
    expect(editor.text()).toContain('TOTP 设置');
    expect(editor.text()).toContain('绑定 TOTP');
    expect(editor.find('[data-test="confirm-totp-reset"]').exists()).toBe(false);
    expect(callsTo(fetchFn, 'POST', '/api/admin/users/u2/totp-enroll')).toHaveLength(0);

    await editor.get('[data-test="confirm-totp-enroll"]').trigger('click');
    await flushPromises();
    const post = callsTo(fetchFn, 'POST', '/api/admin/users/u2/totp-enroll')[0];
    expect(post).toBeDefined();
    expect(post?.[1]?.body).toBeUndefined();
    const totp = wrapper.get('[data-test="totp-box"]');
    expect(totp.text()).toContain('仅此一次显示');
    expect(totp.text()).toContain(enrolled.totp_uri);
    expect(totp.text()).toContain(enrolled.totp_secret);
    expect(totp.find('img').attributes('src')).toBe('data:image/png;base64,MOCKQR');
    expect(totp.find('[data-test="copy-totp-uri"]').exists()).toBe(true);
    expect(totp.find('[data-test="copy-totp-secret"]').exists()).toBe(true);
    await wrapper.get('[data-test="totp-saved"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="totp-box"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain(enrolled.totp_secret);
    const resumedEditor = wrapper.get('[data-test="user-edit-modal"]');
    // feat-261110-02：TOTP 那一块已搬进「二次验证」⇒ 确认一次性密钥后回到的是那一档（目标块动了）。
    expect(resumedEditor.get('[data-test="edit-tab-mfa"]').attributes('aria-selected')).toBe('true');
    expect(resumedEditor.get('[data-test="edit-panel-mfa"]').isVisible()).toBe(true);

    const aliceRow = wrapper.findAll('[data-test="user-row"]').find((row) => row.text().includes('alice'));
    if (!aliceRow) throw new Error('alice row not found');
    await resumedEditor.get('[aria-label="关闭"]').trigger('click');
    await aliceRow.get('[data-test="edit-user"]').trigger('click');
    const aliceEditor = wrapper.get('[data-test="user-edit-modal"]');
    await aliceEditor.get('[data-test="edit-tab-mfa"]').trigger('click');
    expect(aliceEditor.text()).toContain('重绑 TOTP（旧码作废）');
    expect(wrapper.find('[data-test="confirm-totp-reset"]').exists()).toBe(true);
    expect(callsTo(fetchFn, 'POST', '/api/admin/users/u2/totp-enroll')).toHaveLength(1);
    wrapper.unmount();
  });

  it('重置 TOTP 保留编辑 modal 并按最新状态隐藏重置动作', async () => {
    let users = USERS.items.map((user) => ({ ...user }));
    const { wrapper, fetchFn } = await mountAdmin('/admin/users', (url, init) => {
      if ((url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && !init?.method) return jsonResponse(200, { items: users });
      if (url === '/api/admin/users/u1/totp-reset' && init?.method === 'POST') {
        users = users.map((user) => user.id === 'u1' ? { ...user, totp_enabled: false } : user);
        return new Response(null, { status: 204 });
      }
      return undefined;
    });
    const aliceRow = wrapper.findAll('[data-test="user-row"]').find((row) => row.text().includes('alice'));
    if (!aliceRow) throw new Error('alice row not found');
    await aliceRow.get('[data-test="edit-user"]').trigger('click');
    const editor = wrapper.get('[data-test="user-edit-modal"]');
    await editor.get('[data-test="edit-tab-mfa"]').trigger('click');
    expect(editor.text()).toContain('重绑 TOTP（旧码作废）');
    const reset = editor.get('[data-test="confirm-totp-reset"]');
    expect(reset.classes()).toContain('bg-red-700');
    await reset.trigger('click');
    await flushPromises();
    expect(callsTo(fetchFn, 'POST', '/api/admin/users/u1/totp-reset')).toHaveLength(1);
    expect(wrapper.get('[data-test="user-edit-modal"]').text()).toContain('TOTP 已重置');
    expect(wrapper.get('[data-test="user-edit-modal"]').text()).toContain('绑定 TOTP');
    expect(wrapper.find('[data-test="confirm-totp-reset"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('用户资料与密码分区独立提交并各自反馈', async () => {
    const { wrapper, fetchFn } = await mountAdmin('/admin/users', (url, init) => {
      if (url === '/api/admin/users/u1' && init?.method === 'PATCH') return jsonResponse(200, {});
      if (url === '/api/admin/users/u1/reset-password' && init?.method === 'POST') {
        return new Response(null, { status: 204 });
      }
      return undefined;
    });
    const aliceRow = wrapper.findAll('[data-test="user-row"]').find((row) => row.text().includes('alice'));
    if (!aliceRow) throw new Error('alice row not found');
    await aliceRow.get('[data-test="edit-user"]').trigger('click');

    const profileForm = wrapper.get('[data-test="user-profile-form"]');
    await profileForm.findAll('input')[0].setValue('Alice Updated');
    // 2026-11-06：email 输入框插在 role 之前 ⇒ **不能按位置取**（按位置会把工位名填进邮箱）。
    // 用 `data-test` 精确选，顺带钉住「这个字段真的在表单里」。
    await profileForm.get('[data-test="edit-email"]').setValue('alice@example.test');
    await profileForm.findAll('input')[2].setValue('alpha-renamed');
    await profileForm.trigger('submit.prevent');
    await flushPromises();
    const patch = callsTo(fetchFn, 'PATCH', '/api/admin/users/u1')[0];
    expect(JSON.parse(String(patch[1]?.body))).toEqual({
      display_name: 'Alice Updated', email: 'alice@example.test', role_id: 'r-fde', fde_name: 'alpha-renamed',
      // 工单 261214-21：「跟随浏览器」这一档已取消 ⇒ 没设过（旧数据 null）按平台默认 zh-CN 提交。
      locale: 'zh-CN',
    });
    expect(profileForm.text()).toContain('资料已更新');

    await wrapper.get('[data-test="user-edit-modal"] [data-test="edit-tab-security"]').trigger('click');
    const passwordForm = wrapper.get('[data-test="user-password-form"]');
    await passwordForm.get('input').setValue('new-password');
    await passwordForm.trigger('submit.prevent');
    await flushPromises();
    expect(JSON.parse(String(callsTo(fetchFn, 'POST', '/api/admin/users/u1/reset-password')[0][1]?.body)))
      .toEqual({ password: 'new-password' });
    expect(passwordForm.text()).toContain('密码已重置');
    await wrapper.get('[data-test="user-edit-modal"] [data-test="edit-tab-profile"]').trigger('click');
    expect(profileForm.text()).toContain('资料已更新');
    expect(wrapper.find('[data-test="user-edit-modal"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('编辑 modal 的 LLM tab 按用户切换配置面板或无 FDE 提示', async () => {
    const { wrapper } = await mountAdmin('/admin/users', (url) =>
      url === '/api/admin/fdes/alpha-fde/llm'
        ? jsonResponse(200, { config: null, active_run: false })
        : undefined);
    const rows = wrapper.findAll('[data-test="user-row"]');

    await rows[0].trigger('click');
    expect(wrapper.find('[data-test="user-details-modal"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="view-user"]').exists()).toBe(false);

    await rows[0].get('[data-test="edit-user"]').trigger('click');
    const aliceEditor = wrapper.get('[data-test="user-edit-modal"]');
    await aliceEditor.get('[data-test="edit-tab-llm"]').trigger('click');
    await flushPromises();
    expect(aliceEditor.text()).toContain('alice');
    expect((aliceEditor.get('[data-test="user-profile-form"] input').element as HTMLInputElement).value).toBe('Alice');
    expect(aliceEditor.get('[data-test="edit-panel-llm"]').findAll('[data-test="provider-select"]')).toHaveLength(1);
    await aliceEditor.get('[aria-label="关闭"]').trigger('click');

    await rows[1].get('[data-test="edit-user"]').trigger('click');
    const bobEditor = wrapper.get('[data-test="user-edit-modal"]');
    await bobEditor.get('[data-test="edit-tab-llm"]').trigger('click');
    expect(bobEditor.get('[data-test="edit-panel-llm"]').text()).toContain('该用户未配置 fde_name，无需 LLM 配置。');
    expect(bobEditor.findAll('[data-test="provider-select"]')).toHaveLength(0);
    wrapper.unmount();
  });

  it('用户搜索走服务端：输入经防抖后发 ?q=（login/display_name/fde_name 匹配在服务端）', async () => {
    // issue #1213 第一片：搜索不再客户端过滤——浏览器只把 q 交给服务端，
    // 下面这个桩模拟服务端按三类字段不区分大小写匹配。
    const urls: string[] = [];
    const { wrapper } = await mountAdmin('/admin/users', (url, init) => {
      if ((url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && !init?.method) {
        urls.push(url);
        const q = (new URL(url, 'http://x').searchParams.get('q') ?? '').toLowerCase();
        const items = (USERS.items as Array<Record<string, unknown>>).filter((u) =>
          [u.login, u.display_name ?? '', u.fde_name ?? '']
            .some((v) => String(v).toLowerCase().includes(q)));
        return jsonResponse(200, { items, next_cursor: null });
      }
      return undefined;
    });
    const search = wrapper.get('[data-test="user-search"]');
    const waitSearch = async () => {
      await new Promise((r) => setTimeout(r, 350)); // 防抖 300ms + 余量
      await flushPromises();
    };

    await search.setValue('ALIce');
    await waitSearch();
    expect(new URL(urls[urls.length - 1]!, 'http://x').searchParams.get('q')).toBe('ALIce');
    expect(wrapper.findAll('[data-test="user-row"]')).toHaveLength(1);
    expect(wrapper.find('[data-test="user-row"]').text()).toContain('alice');

    await search.setValue('bOB');
    await waitSearch();
    expect(wrapper.findAll('[data-test="user-row"]')).toHaveLength(1);
    expect(wrapper.find('[data-test="user-row"]').text()).toContain('bob');

    await search.setValue('ALPHA-FDE');
    await waitSearch();
    expect(wrapper.findAll('[data-test="user-row"]')).toHaveLength(1);
    expect(wrapper.find('[data-test="user-row"]').text()).toContain('alpha-fde');
    wrapper.unmount();
  });

  it('切换状态向用户 PATCH status 并刷新表格', async () => {
    let users = USERS.items.map((user) => ({ ...user }));
    const { wrapper, fetchFn } = await mountAdmin('/admin/users', (url, init) => {
      if ((url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && !init?.method) return jsonResponse(200, { items: users });
      if (url === '/api/admin/users/u1' && init?.method === 'PATCH') {
        const fields = JSON.parse(String(init.body)) as { status: string };
        users = users.map((user) => user.id === 'u1' ? { ...user, ...fields } : user);
        return jsonResponse(200, { user: users[0] });
      }
      return undefined;
    });
    await wrapper.find('[data-test="user-row"] button[aria-label="停用"]').trigger('click');
    await flushPromises();
    const patch = callsTo(fetchFn, 'PATCH', '/api/admin/users/u1')[0];
    expect(JSON.parse(String(patch[1]?.body))).toEqual({ status: 'disabled' });
    expect(wrapper.find('[data-test="user-row"]').text()).toContain('停用');
    expect(wrapper.find('[data-test="user-row"] button[aria-label="启用"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('删除必须输入登录名确认；409 原样显示在确认弹窗与用户行内', async () => {
    const { wrapper, fetchFn } = await mountAdmin('/admin/users', (url, init) => {
      if (url === '/api/admin/users/u1' && init?.method === 'DELETE') {
        return jsonResponse(409, {
          error: { code: 'user_has_active_fde', message: 'user still has an active FDE container' },
        });
      }
      return undefined;
    });
    await wrapper.get('[data-test="user-row"]').get('[data-test="edit-user"]').trigger('click');
    await wrapper.get('[data-test="user-edit-modal"] [data-test="edit-tab-danger"]').trigger('click');
    await wrapper.get('[data-test="open-user-delete"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="user-edit-modal"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="user-delete-modal"]').text()).toContain('账号将立即停用并开始 FDE 下线');
    expect(document.body.style.overflow).toBe('hidden');
    const confirmation = wrapper.get('[data-test="delete-login-confirmation"]');
    const confirmButton = wrapper.get('[data-test="confirm-user-delete"]');
    expect((confirmButton.element as HTMLButtonElement).disabled).toBe(true);
    expect(callsTo(fetchFn, 'DELETE', '/api/admin/users/u1')).toHaveLength(0);

    await confirmation.setValue('alice');
    expect((confirmButton.element as HTMLButtonElement).disabled).toBe(false);
    await confirmButton.trigger('click');
    await flushPromises();
    expect(callsTo(fetchFn, 'DELETE', '/api/admin/users/u1')).toHaveLength(1);
    expect(wrapper.get('[data-test="user-delete-modal"] [role="alert"]').text())
      .toContain('user still has an active FDE container');
    expect(wrapper.find('[data-test="user-list"]').text()).toContain('user still has an active FDE container');
    await wrapper.get('[data-test="user-delete-modal"] button').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="user-delete-modal"]').exists()).toBe(false);
    const resumedEditor = wrapper.get('[data-test="user-edit-modal"]');
    expect(resumedEditor.get('[data-test="edit-tab-danger"]').attributes('aria-selected')).toBe('true');
    expect(resumedEditor.get('[data-test="edit-panel-danger"]').isVisible()).toBe(true);
    expect(document.body.style.overflow).toBe('hidden');
    wrapper.unmount();
  });

  it('当前登录者的编辑 modal 不显示删除入口；行内菜单不存在', async () => {
    const self = {
      ...ADMIN_USER,
      status: 'active',
      totp_enabled: true,
      last_login_at: null,
    };
    const { wrapper } = await mountAdmin('/admin/users', (url, init) =>
      (url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && !init?.method ? jsonResponse(200, { items: [self] }) : undefined);
    expect(wrapper.find('[data-test="user-menu-button"]').exists()).toBe(false);
    await wrapper.get('[data-test="user-row"]').get('[data-test="edit-user"]').trigger('click');
    const editor = wrapper.get('[data-test="user-edit-modal"]');
    await editor.get('[data-test="edit-tab-danger"]').trigger('click');
    expect(editor.find('[data-test="open-user-delete"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="view-user"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="user-details-modal"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('空列表显示创建引导；用户请求加载中显示三条 skeleton 行', async () => {
    const empty = await mountAdmin('/admin/users', (url, init) =>
      (url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && !init?.method ? jsonResponse(200, { items: [] }) : undefined);
    expect(empty.wrapper.find('[data-test="user-list"]').text()).toContain('暂无用户。');
    expect(empty.wrapper.find('[data-test="user-list"] [data-test="open-add-user"]').exists()).toBe(false);
    expect(empty.wrapper.find('[data-test="open-add-user"]').exists()).toBe(true);
    empty.wrapper.unmount();

    let resolveUsers: ((response: Response) => void) | undefined;
    const loading = await mountAdmin('/admin/users', (url, init) =>
      (url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && !init?.method
        ? new Promise<Response>((resolve) => { resolveUsers = resolve; })
        : undefined);
    expect(loading.wrapper.get('[data-test="user-skeleton"]').findAll('div')).toHaveLength(3);
    resolveUsers?.(jsonResponse(200, USERS));
    await flushPromises();
    expect(loading.wrapper.find('[data-test="user-skeleton"]').exists()).toBe(false);
    expect(loading.wrapper.findAll('[data-test="user-row"]')).toHaveLength(2);
    loading.wrapper.unmount();
  });

  it('开户必填字段有原生校验；没有可用 Git host 时提示并禁用提交', async () => {
    const { wrapper } = await mountAdmin('/admin/users', (url) =>
      url.startsWith('/api/admin/git-hosts') ? jsonResponse(200, { items: [] }) : undefined);
    await wrapper.get('[data-test="open-add-user"]').trigger('click');
    const form = wrapper.get('[data-test="add-user-form"]');
    expect(form.get('[data-test="user-email"]').attributes('type')).toBe('email');
    expect(form.get('[data-test="user-email"]').attributes('required')).toBeDefined();
    expect(form.get('[data-test="user-fde-name"]').attributes('required')).toBeDefined();
    expect(form.get('[data-test="new-user-git-host"]').attributes('required')).toBeDefined();
    expect(form.text()).toContain('没有可用的 Git host');
    expect((form.get('button[type="submit"]').element as HTMLButtonElement).disabled).toBe(true);
    wrapper.unmount();
  });

  it('失败开户状态显示错误并可重试，编辑资料 tab 同样展示状态', async () => {
    type TestUser = Omit<typeof USERS.items[number], 'onboarding'> & {
      onboarding: { state: string; step: string | null; error: string | null };
    };
    let users: TestUser[] = USERS.items.map((user) => ({ ...user }));
    const { wrapper, fetchFn } = await mountAdmin('/admin/users', (url, init) => {
      if ((url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && !init?.method) return jsonResponse(200, { items: users });
      if (url === '/api/admin/users/u1/onboard/retry' && init?.method === 'POST') {
        users = users.map((user) => user.id === 'u1'
          ? { ...user, onboarding: { state: 'pending', step: 'provision', error: null } }
          : user);
        return jsonResponse(200, { onboarding: users[0]?.onboarding });
      }
      return undefined;
    });
    const row = wrapper.findAll('[data-test="user-row"]').find((item) => item.text().includes('alice'));
    if (!row) throw new Error('alice row not found');
    expect(row.text()).toContain('失败');
    await row.get('[data-test="edit-user"]').trigger('click');
    const editor = wrapper.get('[data-test="edit-panel-profile"]');
    expect(editor.get('[data-test="profile-onboarding"]').text()).toContain('失败');
    expect(editor.text()).toContain('Docker unavailable');
    expect(editor.findAll('[data-test="retry-onboarding-profile"]')).toHaveLength(1);
    await wrapper.get('[data-test="user-edit-modal"] button[aria-label="关闭"]').trigger('click');

    await row.get('[data-test="retry-onboarding"]').trigger('click');
    await flushPromises();
    expect(callsTo(fetchFn, 'POST', '/api/admin/users/u1/onboard/retry')).toHaveLength(1);
    expect(row.text()).toContain('开户中');
    expect(row.findAll('[data-test="retry-onboarding"]')).toHaveLength(0);
    wrapper.unmount();
  });

  // issue #1086 评审必修②：后端把失败原因存成**两条腿**（`error` = 中文原文，`errorEn` = 新增可选英文），
  // 界面只在「选哪个字符串」这一层按当前 locale 选——**不是**用 errorEn 替掉 error，
  // 也不新增任何 i18n 键（文案本身来自后端）。
  it('开户/下线失败原因按 locale 选中英两条腿（两腿都在才切换）', async () => {
    const users: AdminUser[] = [{
      id: 'u-en', login: 'bob', display_name: 'Bob', role: 'fde', fde_name: 'bob-fde',
      status: 'disabled', totp_enabled: false, last_login_at: null, last_activity_at: null,
      onboarding: {
        state: 'failed', step: 'provision',
        error: 'gitea API 请求失败（HTTP 502）', errorEn: 'gitea API request failed (HTTP 502)',
      },
      offboarding: {
        state: 'failed', step: 'delete-git-credential',
        error: 'Git 凭据文件无法删除', errorEn: 'unable to delete the git credential file',
        workspace_purge_after: null,
      },
    }];
    const { wrapper } = await mountAdmin('/admin/users', (url, init) => {
      if ((url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && !init?.method) return jsonResponse(200, { items: users });
      return undefined;
    });
    await wrapper.get('[data-test="edit-user"]').trigger('click');
    const panel = wrapper.get('[data-test="edit-panel-profile"]');
    // 缺省 zh-CN：中文原文（渲染结果与改前逐字相同，英文不得漏进去）。
    expect(panel.get('[data-test="profile-onboarding"]').text()).toContain('gitea API 请求失败（HTTP 502）');
    expect(panel.get('[data-test="profile-offboarding"]').text()).toContain('Git 凭据文件无法删除');
    expect(panel.text()).not.toContain('gitea API request failed');

    setLocale('en');
    await flushPromises();
    expect(panel.get('[data-test="profile-onboarding"]').text()).toContain('gitea API request failed (HTTP 502)');
    expect(panel.get('[data-test="profile-offboarding"]').text()).toContain('unable to delete the git credential file');
    expect(panel.text()).not.toContain('Git 凭据文件无法删除');
    wrapper.unmount();
  });

  // issue #1086 复审第 2 轮应修：**工位列表的悬浮提示**原来直取 `ob.error` / `ib.error` /
  //   `ib.llm_binding.error`，绕过了 `workflowErrorText` ⇒ 英文管理员 hover 看到中文腿。
  //   这里钉两条腿，且断言「另一条腿的字面不得出现」。
  it('工位列表悬浮提示按 locale 选中英两条腿（含 LLM 绑定单步失败）', async () => {
    const users: AdminUser[] = [{
      id: 'u-hover', login: 'bob', display_name: 'Bob', role: 'fde', fde_name: 'bob-fde',
      status: 'disabled', totp_enabled: false, last_login_at: null, last_activity_at: null,
      onboarding: {
        state: 'failed', step: 'provision',
        error: 'gitea API 请求失败（HTTP 502）', errorEn: 'gitea API request failed (HTTP 502)',
      },
      offboarding: {
        state: 'failed', step: 'delete-git-credential',
        error: 'Git 凭据文件无法删除', errorEn: 'unable to delete the git credential file',
        workspace_purge_after: null,
      },
    }];
    const { wrapper } = await mountAdmin('/admin/users', (url, init) => {
      if ((url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && !init?.method) return jsonResponse(200, { items: users });
      return undefined;
    });
    // 该行 offboarding 失败 ⇒ `seatCell` 的优先级是 `ob` 先于 `ib`（源码 `:750-760`），
    //   所以工位格是 `offboarding-status` 那格，标题取的是**下线**错误，不是开户错误。
    const anchor = wrapper.get('[data-test="offboarding-status"]');
    // 缺省 zh-CN ⇒ 中文原文（与改前逐字相同）。
    expect(anchor.attributes('title')).toContain('Git 凭据文件无法删除');
    expect(anchor.attributes('title')).not.toContain('unable to delete the git credential file');

    setLocale('en');
    await flushPromises();
    expect(anchor.attributes('title')).toContain('unable to delete the git credential file');
    expect(anchor.attributes('title')).not.toContain('Git 凭据文件无法删除');
    wrapper.unmount();
  });

  it('LLM 绑定单步失败：资料面板显示嵌套错误，且按 locale 选腿', async () => {
    const users: AdminUser[] = [{
      id: 'u-llm', login: 'bob', display_name: 'Bob', role: 'fde', fde_name: 'bob-fde',
      status: 'disabled', totp_enabled: false, last_login_at: null, last_activity_at: null,
      onboarding: {
        state: 'failed', step: 'llm-binding', error: null, errorEn: null,
        llm_binding: {
          state: 'failed',
          error: 'LLM 路由发布失败', errorEn: 'failed to publish the LLM route',
        },
      },
    }];
    const { wrapper } = await mountAdmin('/admin/users', (url, init) => {
      if ((url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && !init?.method) return jsonResponse(200, { items: users });
      return undefined;
    });
    await wrapper.get('[data-test="edit-user"]').trigger('click');
    const panel = wrapper.get('[data-test="profile-onboarding"]');
    // 外层 error 为 null，但嵌套错误必须显示出来（改前这里什么都不显示）。
    expect(panel.text()).toContain('LLM 路由发布失败');
    setLocale('en');
    await flushPromises();
    expect(panel.text()).toContain('failed to publish the LLM route');
    expect(panel.text()).not.toContain('LLM 路由发布失败');
    wrapper.unmount();
  });

  it('整体开户已完成但 LLM 绑定失败时仍显示错误并可重试', async () => {
    let users: AdminUser[] = [{
      id: 'u-llm', login: 'llm-user', display_name: 'LLM User', role: 'fde', fde_name: 'llm-user',
      status: 'awaiting_credential', totp_enabled: false, last_login_at: null, last_activity_at: null,
      onboarding: {
        state: 'awaiting_credential', step: null, error: null,
        llm_binding: { state: 'failed', error: 'LiteLLM virtual-key setup failed (HTTP 502)' },
      },
    }];
    const { wrapper, fetchFn } = await mountAdmin('/admin/users', (url, init) => {
      if ((url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && !init?.method) return jsonResponse(200, { items: users });
      if (url === '/api/admin/users/u-llm/onboard/retry' && init?.method === 'POST') {
        users = users.map((user) => ({
          ...user,
          onboarding: {
            state: 'pending', step: 'llm-binding', error: null,
            llm_binding: { state: 'pending', error: null },
          },
        }));
        return jsonResponse(200, { onboarding: users[0]?.onboarding });
      }
      return undefined;
    });
    const row = wrapper.get('[data-test="user-row"]');
    const status = row.get('[data-test="onboarding-status"]');
    expect(status.text()).toMatch(/待凭据\s+·\s+LLM 绑定失败/);
    expect(status.attributes('title'))
      .toBe('LiteLLM virtual-key setup failed (HTTP 502)');
    await row.get('[data-test="retry-onboarding"]').trigger('click');
    await flushPromises();
    expect(callsTo(fetchFn, 'POST', '/api/admin/users/u-llm/onboard/retry')).toHaveLength(1);
    expect(row.text()).toContain('开户中');
    expect(row.find('[data-test="retry-onboarding"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('下线 DELETE 返回 202 后保留用户并显示下线中状态', async () => {
    let users: AdminUser[] = [{
      id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alpha-fde',
      status: 'active',
      totp_enabled: true, last_login_at: '2026-10-03T12:00:00.000Z', last_activity_at: null,
      onboarding: null,
      offboarding: null,
    }];
    const { wrapper, fetchFn } = await mountAdmin('/admin/users', (url, init) => {
      if ((url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && !init?.method) return jsonResponse(200, { items: users });
      if (url === '/api/admin/users/u1' && init?.method === 'DELETE') {
        users = users.map((user) => ({
          ...user,
          status: 'disabled',
          offboarding: {
            state: 'pending', step: 'disable-user', error: null, workspace_purge_after: null,
          },
        }));
        return jsonResponse(202, { offboarding: users[0]?.offboarding });
      }
      return undefined;
    });
    const row = wrapper.get('[data-test="user-row"]');
    await row.get('[data-test="edit-user"]').trigger('click');
    await wrapper.get('[data-test="user-edit-modal"] [data-test="edit-tab-danger"]').trigger('click');
    await wrapper.get('[data-test="open-user-delete"]').trigger('click');
    await flushPromises();
    await wrapper.get('[data-test="delete-login-confirmation"]').setValue('alice');
    await wrapper.get('[data-test="confirm-user-delete"]').trigger('click');
    await flushPromises();

    expect(callsTo(fetchFn, 'DELETE', '/api/admin/users/u1')).toHaveLength(1);
    expect(wrapper.findAll('[data-test="user-row"]')).toHaveLength(1);
    expect(row.get('[data-test="offboarding-status"]').text()).toContain('下线中');
    expect(wrapper.text()).toContain('已开始下线；账号立即停用');
    expect(row.text()).toContain('停用');
    wrapper.unmount();
  });

  it('失败下线状态展示失败步骤并可重试', async () => {
    let users: AdminUser[] = [{
      id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alpha-fde',
      status: 'disabled',
      totp_enabled: true, last_login_at: '2026-10-03T12:00:00.000Z', last_activity_at: null,
      onboarding: null,
      offboarding: {
        state: 'failed', step: 'stop-container', error: 'Docker unavailable',
        workspace_purge_after: null,
      },
    }];
    const { wrapper, fetchFn } = await mountAdmin('/admin/users', (url, init) => {
      if ((url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && !init?.method) return jsonResponse(200, { items: users });
      if (url === '/api/admin/users/u1/offboarding/retry' && init?.method === 'POST') {
        users = users.map((user) => ({
          ...user,
          offboarding: {
            state: 'pending', step: 'stop-container', error: null, workspace_purge_after: null,
          },
        }));
        return jsonResponse(200, { offboarding: users[0]?.offboarding });
      }
      return undefined;
    });
    const row = wrapper.get('[data-test="user-row"]');
    expect(row.get('[data-test="offboarding-status"]').text()).toContain('下线失败');
    expect(row.get('[data-test="offboarding-status"]').text()).toContain('停止 FDE 容器');
    expect(row.get('[data-test="offboarding-status"]').attributes('title')).toBe('Docker unavailable');
    await row.get('[data-test="retry-offboarding"]').trigger('click');
    await flushPromises();
    expect(callsTo(fetchFn, 'POST', '/api/admin/users/u1/offboarding/retry')).toHaveLength(1);
    expect(row.get('[data-test="offboarding-status"]').text()).toContain('下线中');
    expect(row.find('[data-test="retry-offboarding"]').exists()).toBe(false);
    wrapper.unmount();
  });

  it('shared header identity continues to update with the English locale', async () => {
    const { wrapper } = await mountAdmin();
    setLocale('en');
    const auth = useAuthStore();
    auth.user = { ...ADMIN_USER, fde_name: 'alice' };
    await flushPromises();
    expect(wrapper.get('h1').text()).toBe('FDE Station Admin Console');
    expect(wrapper.get('header').text()).toContain('root (admin / alice)');
    expect(wrapper.find('a[aria-current="page"]').text()).toBe('User management');
    wrapper.unmount();
  });
});

// ---------------------------------------------------------------------------
// 2026-11-06：per-user「邮件验证码」开关（迁移 0028）。
// 为什么值得单独钉：这是「全局 transport 不再是功能闸」之后**唯一**的判据来源，
// 而它同时有两条交叉防护（没邮箱不许开 / 开关开着不许清邮箱）—— 都在后端，这里钉界面这一侧。
// ---------------------------------------------------------------------------
describe('AdminView · 邮件验证码开关（per-user）', () => {
  it('二次验证 tab 有该 section；开关值来自 DTO；拨上后保存发 PATCH {mail_otp_enabled:true}', async () => {
    const patches: Array<{ url: string; body: unknown }> = [];
    const { wrapper } = await mountAdmin('/admin/users', (url, init) => {
      if (url === '/api/admin/users/u1' && init?.method === 'PATCH') {
        patches.push({ url, body: JSON.parse(String(init.body)) });
        return jsonResponse(200, { user: { ...USERS.items[0], mail_otp_enabled: true } });
      }
      return undefined;
    });
    const row = wrapper.findAll('[data-test="user-row"]').find((r) => r.text().includes('alice'));
    if (!row) throw new Error('alice row not found');
    await row.get('[data-test="edit-user"]').trigger('click');
    // feat-261110-02：这一块已从「安全」搬进「二次验证」。面板是 v-show，选错 tab 也拿得到元素，
    // 所以这里必须**真点那一档**并断可见，否则「它在哪个 tab」就没有任何用例钉着。
    await wrapper.get('[data-test="edit-tab-mfa"]').trigger('click');
    await flushPromises();

    const section = wrapper.get('[data-test="user-edit-modal"]');
    // feat-261110-03：勾选框从折叠块里搬到了顶部的勾选框行（勾上才展开邮件码那块），
    // 所以这里取**整个抽屉**；断言一条没删。
    expect(section.isVisible(), '面板未展开就不算真看得到').toBe(true);
    // i18n 真的解析了（不是把键名打到界面上 —— 2026-11-06 就踩过这次：键插错层级）
    expect(section.text()).not.toContain('admin.fde.mailOtp');
    expect(section.text()).toContain('邮件验证码');

    const checkbox = section.get('[data-test="mail-otp-enabled"]');
    // feat-261110-03：控制件是原生勾选框（上一版那个手搓的轨道+滑块开关已按用户要求退场）
    // ⇒ **只换驱动方式**（读 `.checked`、用 setValue 拨），断言语义一条没删。
    expect(checkbox.attributes('type'), '必须是原生 checkbox').toBe('checkbox');
    expect(checkbox.attributes('role'), '不得再是自实现的 switch').toBeUndefined();
    expect(isChecked(checkbox), 'DTO 里是 false').toBe(false);

    await checkbox.setValue(true);
    expect(isChecked(checkbox), '勾上必须当场生效').toBe(true);
    expect(wrapper.get('[data-test="mail-otp-section"]').isVisible(), '勾上才展开对应块').toBe(true);
    // feat-261111-01：块内那个「保存邮件码设置」按钮已删（它的载荷严格是下面那一份 diff 的子集），
    // 保存的唯一出口改成勾选框行上的 `save-mfa-settings` —— **下面那两条断言一字没动**，它们钉的正是
    // 「只带改动那一位（exact keys）」：这一位改了就只有 `mail_otp_enabled` 一个键。
    await section.get('[data-test="save-mfa-settings"]').trigger('click');
    await flushPromises();

    expect(patches).toHaveLength(1);
    expect(patches[0].body).toEqual({ mail_otp_enabled: true });
  });
});

// ---------------------------------------------------------------------------
// 工单 feat-261110-03：「二次验证」那一档 = 两个勾选框 + 勾上才展开。
// 钉的是四件容易做错的事：① 控制件形态（原生 checkbox，不是手搓 switch）；② 展开关系真的是
// v-if（不是 v-show，也不是“只销颜色”）；③ 未绑定那一位的禁用与出口；④ 保存只带改动那一位。
// ---------------------------------------------------------------------------
describe('AdminView · 登录认证方式 tab（三个勾选框 + 勾选展开，#1214 片 2b）', () => {
  /** 把 `totp_login_enabled` / `mail_otp_enabled` 接成任意形状的用户（后端 DTO 恒带这两个键）。 */
  function usersPayload(totpLogin: boolean, mailOtp: boolean, overrides: Record<string, unknown> = {}) {
    return { items: USERS.items.map((user) => ({ ...user, totp_login_enabled: totpLogin, mail_otp_enabled: mailOtp, ...overrides })) };
  }

  /** 打开 alice 的抽屉并切到「登录认证方式」；PATCH 按体回写到 GET（跟服务端同语义）。 */
  async function openMfaTab(totpLogin = true, mailOtp = false, patchDelay = false, overrides: Record<string, unknown> = {}) {
    let current: unknown = usersPayload(totpLogin, mailOtp, overrides);
    const patches: Array<Record<string, unknown>> = [];
    const mounted = await mountAdmin('/admin/users', (url, init) => {
      if ((url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && !init?.method) return jsonResponse(200, current);
      if (url === '/api/admin/users/u1' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patches.push(body);
        current = {
          items: (current as { items: Array<Record<string, unknown>> }).items.map((user) =>
            user.id === 'u1' ? { ...user, ...body } : user),
        };
        // 永不完结算 ⇒ `mfaBusy` 永远停着，用来钉「在途时保存禁用且不再发第二个请求」。
        return patchDelay ? new Promise<Response>(() => {}) : jsonResponse(200, {
          user: (current as { items: Array<Record<string, unknown>> }).items[0],
        });
      }
      return undefined;
    });
    await mounted.wrapper.get('[data-test="edit-user"]').trigger('click');
    await mounted.wrapper.get('[data-test="edit-tab-mfa"]').trigger('click');
    await flushPromises();
    return { ...mounted, patches, panel: () => mounted.wrapper.get('[data-test="edit-panel-mfa"]') };
  }

  it('两个勾选框都在且不是 switch；未勾的那一位不把自己的设置块留在 DOM 里', async () => {
    const { wrapper, panel } = await openMfaTab(true, false);
    const box = panel();
    expect(box.isVisible(), '不在这档就不算看到').toBe(true);
    expect(box.find('[role="switch"]').exists(), '本档不得有手搓 switch').toBe(false);
    expect(wrapper.findAll('[data-test="user-edit-modal"] [role="switch"]'), '整个抽屉都不该有 switch')
      .toHaveLength(0);

    const totp = box.get('[data-test="mfa-totp-checkbox"]');
    const mail = box.get('[data-test="mail-otp-enabled"]');
    expect(totp.attributes('type')).toBe('checkbox');
    expect(mail.attributes('type')).toBe('checkbox');
    // 两个框互相独立：TOTP 已绑且允许 ⇒ 勾着；邮件码关着（同一屏上完全可以一勾一不勾）。
    expect(isChecked(totp), 'DTO 里是 true').toBe(true);
    expect(isChecked(mail), 'DTO 里是 false').toBe(false);
    expect(box.text()).not.toContain('admin.fde.totp');
    expect(box.find('[data-test="totp-settings-section"]').exists(), '勾着的位该展开自己的块').toBe(true);
    expect(box.find('[data-test="mail-otp-section"]').exists(), '没勾的位不该把块留在 DOM 里').toBe(false);
    wrapper.unmount();
  });

  it('勾 / 不勾 ⇒ 对应块的显与隐（v-if，不是颜感）；两位互不牵连', async () => {
    const { wrapper, panel } = await openMfaTab(true, false);
    const box = panel();
    await box.get('[data-test="mfa-totp-checkbox"]').setValue(false);
    expect(box.find('[data-test="totp-settings-section"]').exists(), '取消勾选 ⇒ TOTP 块消失').toBe(false);
    expect(box.find('[data-test="mail-otp-section"]').exists(), '邮件码本来就没展开').toBe(false);

    await box.get('[data-test="mail-otp-enabled"]').setValue(true);
    expect(box.find('[data-test="mail-otp-section"]').exists(), '勾上邮件码 ⇒ 它的块出现').toBe(true);
    expect(box.find('[data-test="totp-settings-section"]').exists(), 'TOTP 仍没勾').toBe(false);

    await box.get('[data-test="mfa-totp-checkbox"]').setValue(true);
    expect(box.find('[data-test="totp-settings-section"]').exists(), '两位可同时展开（不互斥）').toBe(true);
    expect(box.find('[data-test="mail-otp-section"]').exists()).toBe(true);

    await box.get('[data-test="mail-otp-enabled"]').setValue(false);
    expect(box.find('[data-test="mail-otp-section"]').exists(), '邮件码取消不影响 TOTP 块').toBe(false);
    expect(box.find('[data-test="totp-settings-section"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it('只勾了密码认证、拿不出第二因素 ⇒ tab 顶部红字（允许保存）；勾任一 ⇒ 红字消失', async () => {
    const { wrapper, panel } = await openMfaTab(false, false);
    const box = panel();
    const warning = box.get('[data-test="mfa-no-factor"]');
    expect(warning.classes(), '红字用既有 .syserr 形态').toContain('syserr');
    expect(warning.attributes('role')).toBe('alert');
    // #1214 片 2b：口径改成「只勾了密码认证」——红字在，但**不禁保存**（现状警告）。
    expect(warning.text()).toContain('只用口令');
    expect(warning.text()).toContain('密码认证');
    expect(box.find('[data-test="mfa-no-usable-factor"]').exists(), '密码还勾着 ⇒ 不是空有效因素集').toBe(false);
    expect(warning.text()).not.toMatch(/undefined|admin\.fde\./);

    await box.get('[data-test="mail-otp-enabled"]').setValue(true);
    expect(box.find('[data-test="mfa-no-factor"]').exists(), '勾上邮件码 ⇒ 警告消失').toBe(false);
    await box.get('[data-test="mail-otp-enabled"]').setValue(false);
    await box.get('[data-test="mfa-totp-checkbox"]').setValue(true);
    expect(box.find('[data-test="mfa-no-factor"]').exists(), '勾上验证器（已绑）⇒ 警告消失').toBe(false);
    await box.get('[data-test="mfa-totp-checkbox"]').setValue(false);
    expect(box.find('[data-test="mfa-no-factor"]').exists(), '两个都关掉 ⇒ 警告回来').toBe(true);

    // #1214 片 2b：再把密码认证也取消（三位都没勾）⇒ 有效因素集为空 ⇒ 红字换成另一档，且**禁用保存**。
    await box.get('[data-test="password-login-checkbox"]').setValue(false);
    expect(box.find('[data-test="mfa-no-factor"]').exists(), '只勾密码那一档的红字退场').toBe(false);
    expect(box.find('[data-test="mfa-no-usable-factor"]').exists(), '空有效因素集 ⇒ 另一句红字').toBe(true);
    expect((box.get('[data-test="save-mfa-settings"]').element as HTMLButtonElement).disabled,
      '空有效因素集 ⇒ 保存禁用').toBe(true);
    wrapper.unmount();
  });

  it('未绑定 TOTP ⇒ 那一位禁用 + 「未绑定」+ 既有绑定按钮在这一行；邮件码仍可勾', async () => {
    // bob：`totp_enabled: false` 但 `totp_login_enabled: true`（迁移 0030 的列默认）。
    const { wrapper, fetchFn } = await mountAdmin('/admin/users', (url, init) => {
      if ((url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && !init?.method) {
        return jsonResponse(200, { items: USERS.items.map((user) => ({
          ...user, totp_login_enabled: true, password_login_enabled: true,
          // #1214 片 2b：邮箱码勾选框的前提是「有邮箱」⇒ 这条用例钉的是「TOTP 不约制邮件码」，
          // 所以先给 bob 补上邮箱，不要把它和被邮箱前提置灰混为一谈。
          email: (user as { email?: string }).email ?? `${user.login}@example.test`,
        })) });
      }
      return undefined;
    });
    const bobRow = wrapper.findAll('[data-test="user-row"]').find((row) => row.text().includes('bob'));
    if (!bobRow) throw new Error('bob row not found');
    await bobRow.get('[data-test="edit-user"]').trigger('click');
    await wrapper.get('[data-test="edit-tab-mfa"]').trigger('click');
    await flushPromises();
    const box = wrapper.get('[data-test="edit-panel-mfa"]');

    const totp = box.get('[data-test="mfa-totp-checkbox"]');
    expect((totp.element as HTMLInputElement).disabled, '未绑定 ⇒ 这一位拨不动').toBe(true);
    expect(box.get('[data-test="mfa-totp-bound"]').text(), '必须说清是“没绑”而不是“已关”')
      .toBe('未绑定');
    const enroll = box.get('[data-test="confirm-totp-enroll"]');
    expect(enroll.isVisible(), '禁用态的唯一出口就在这一行').toBe(true);
    expect(enroll.text()).toBe('绑定 TOTP');
    // 未绑定且没有邮件码 ⇒ 没有第二因素，红字照旧（迁移默认 true 不能假装“有因素”）。
    expect(box.find('[data-test="mfa-no-factor"]').exists()).toBe(true);
    // 邮件码那一位不受 TOTP 约制（#449 红线：不得因为 TOTP 把邮件码置灰）。
    expect((box.get('[data-test="mail-otp-enabled"]').element as HTMLInputElement).disabled).toBe(false);
    // feat-261111-01：这里原来钉的是块内那个「保存邮件码设置」按钮（`save-mail-otp`），它随按钮本体一起删了。
    // 钉的东西不变——**v-if 不是 v-show**：没勾上就连块本身都不该在 DOM 里 ⇒ 直接钉 section 本体，比钉
    // 「块里某个按钮」更直接（同一强度，不是放宽）。
    expect(box.find('[data-test="mail-otp-section"]').exists(), '未勾选就没有邮件码块').toBe(false);
    await box.get('[data-test="mail-otp-enabled"]').setValue(true);
    expect(box.find('[data-test="mfa-no-factor"]').exists(), '勾上邮件码就有第二因素了').toBe(false);
    expect(callsTo(fetchFn, 'PATCH', '/api/admin/users/u1')).toHaveLength(0);
    wrapper.unmount();
  });

  it('保存只带改动那一位（exact keys）；没改动时禁用且零请求', async () => {
    const { wrapper, fetchFn, patches, panel } = await openMfaTab(true, false);
    const box = panel();
    const save = box.get('[data-test="save-mfa-settings"]');
    expect((save.element as HTMLButtonElement).disabled, '刚打开时什么都没改 ⇒ 禁用').toBe(true);
    await save.trigger('click');
    await flushPromises();
    expect(callsTo(fetchFn, 'PATCH', '/api/admin/users/u1')).toHaveLength(0);

    // 只动 TOTP 那一位 ⇒ 只带 totp_login_enabled（不频带 mail_otp_enabled，也不夹带 display_name 等）。
    await box.get('[data-test="mfa-totp-checkbox"]').setValue(false);
    expect((save.element as HTMLButtonElement).disabled).toBe(false);
    await save.trigger('click');
    await flushPromises();
    expect(patches).toEqual([{ totp_login_enabled: false }]);
    expect(Object.keys(patches[0]).sort()).toEqual(['totp_login_enabled']);

    // 只动邮件码 ⇒ 只带 mail_otp_enabled。
    await box.get('[data-test="mail-otp-enabled"]').setValue(true);
    await box.get('[data-test="save-mfa-settings"]').trigger('click');
    await flushPromises();
    expect(patches[1]).toEqual({ mail_otp_enabled: true });

    // 两位一起改 ⇒ 两个键，仍然只有这两个键。
    await box.get('[data-test="mfa-totp-checkbox"]').setValue(true);
    await box.get('[data-test="mail-otp-enabled"]').setValue(false);
    await box.get('[data-test="save-mfa-settings"]').trigger('click');
    await flushPromises();
    expect(Object.keys(patches[2]).sort()).toEqual(['mail_otp_enabled', 'totp_login_enabled']);
    expect(patches).toHaveLength(3);
    expect(box.text()).toContain('登录认证方式已保存');
    wrapper.unmount();
  });

  it('#1214 片 2b：取消密码认证 ⇒ PATCH 只带 {password_login_enabled:false}（还有 TOTP 兑底）', async () => {
    const { wrapper, panel, patches } = await openMfaTab(true, false);
    const box = panel();
    const pwd = box.get('[data-test="password-login-checkbox"]');
    expect(pwd.attributes('type')).toBe('checkbox');
    // DTO 是 true ⇒ 初始已勾；密码认证勾上才展开自己的说明块。
    expect(isChecked(pwd), 'DTO 里 password_login_enabled 是 true').toBe(true);
    expect(box.find('[data-test="password-login-section"]').exists(), '勾着就展开自己的块').toBe(true);
    expect(box.find('[data-test="login-methods-and"]').text(), 'AND 口径句写在勾选框行里')
      .toContain('勾选的每一项都必须通过');
    // TOTP 已绑且勾着 ⇒ 取消密码仍有一个可用因素，不落进「空有效因素集」。
    await pwd.setValue(false);
    expect(box.find('[data-test="password-login-section"]').exists(), '取消勾选 ⇒ 块一起收起').toBe(false);
    expect(box.find('[data-test="mfa-no-usable-factor"]').exists()).toBe(false);
    await box.get('[data-test="save-mfa-settings"]').trigger('click');
    await flushPromises();
    expect(patches).toEqual([{ password_login_enabled: false }]);
    wrapper.unmount();
  });

  // feat-261111-01：删掉块内那个「保存邮件码设置」按钮后，「没邮箱不许启用邮件码」这条交叉防护
  // **只剩 `save-mfa-settings` 一个出口**，而它有两道闸（两道都得钉）：
  //   闸一 = 按钮 `:disabled` 里的 `mfaMailNeedsEmail`（用户点不动）；
  //   闸二 = `saveMfaSettings()` 函数体里那句 `if (mfaMailNeedsEmail.value) { mfaError = …; return; }`。
  // ⚠ 闸二只能靠**绕过闸一**才能验到：本机实测 jsdom 里「禁用按钮 + element.click() / VTU trigger('click')」
  // 根本不会把事件递到 @click（spy 调用数恒为 0，而裸 `dispatchEvent(new MouseEvent('click'))` 会）
  // ⇒ 所以下面把 disabled 摘掉再硬点一次：删了闸二 ⇒ 这一步会真发 PATCH，本用例当场红。
  it('没邮箱 ⇒ 保存禁用；绕过禁用硬点也不发 PATCH，并回一句「还没有邮箱」（两道闸各自钉住）', async () => {
    const { wrapper, fetchFn, panel } = await openMfaTab(true, false, false, { email: null });
    const box = panel();
    // #1214 片 2b：无邮箱 ⇒ 邮箱码勾选框本身禁用（前提状态就地显示，与「未绑 TOTP」同形）。
    const mailBox = box.get('[data-test="mail-otp-enabled"]');
    expect((mailBox.element as HTMLInputElement).disabled, '无邮箱 ⇒ 这一位拨不动').toBe(true);
    // 绕过这一道（摘掉 disabled）才能把邮件码勾上，下面两道闸才能验得到。
    (mailBox.element as HTMLInputElement).disabled = false;
    await mailBox.setValue(true);
    const save = box.get('[data-test="save-mfa-settings"]');

    // 闸一：按钮禁用，普通点击不排队。
    expect((save.element as HTMLButtonElement).disabled, '本次要提交邮件码而账号没邮箱 ⇒ 必须禁用').toBe(true);
    await save.trigger('click');
    await flushPromises();
    expect(callsTo(fetchFn, 'PATCH', '/api/admin/users/u1'), '禁用态点击不发请求').toHaveLength(0);

    // 闸二：把禁用摘掉⇒事件真的能递到 @click，函数体必须自己拦下来。
    (save.element as HTMLButtonElement).disabled = false;
    await save.trigger('click');
    await flushPromises();
    expect(callsTo(fetchFn, 'PATCH', '/api/admin/users/u1'), '函数体第二道闸必须也拦得住').toHaveLength(0);
    expect(box.findAll('.syserr').map((node) => node.text()).join(' '),
      '拦下来要留下一句能看的说明（不是静默失败）').toContain('该用户还没有邮箱');

    // 同一位上那句背景提示也得在（块内 `v-else` 那一行），而且不能把键名直接打到界面上。
    expect(box.get('[data-test="mail-otp-section"]').text()).toContain('该用户还没有邮箱');
    expect(box.text()).not.toContain('admin.fde.mailOtpNeedsEmail');
    wrapper.unmount();
  });

  it('保存请求在途 ⇒ 按钮禁用且再点不再发第二个请求（现有 mfaBusy 语义不回归）', async () => {
    const { wrapper, fetchFn, panel } = await openMfaTab(true, false, true);
    const box = panel();
    await box.get('[data-test="mfa-totp-checkbox"]').setValue(false);
    const save = box.get('[data-test="save-mfa-settings"]');
    await save.trigger('click');
    await flushPromises();
    expect(callsTo(fetchFn, 'PATCH', '/api/admin/users/u1')).toHaveLength(1);
    expect((save.element as HTMLButtonElement).disabled, '在途时必须禁用').toBe(true);
    expect((box.get('[data-test="mfa-totp-checkbox"]').element as HTMLInputElement).disabled,
      '在途时拨不动勾选框').toBe(true);
    await save.trigger('click');
    await box.get('[data-test="mfa-totp-checkbox"]').trigger('click');
    await flushPromises();
    expect(callsTo(fetchFn, 'PATCH', '/api/admin/users/u1'), '再点不排队').toHaveLength(1);
    wrapper.unmount();
  });
});

// ---------------------------------------------------------------------------
// 2026-11-09（#472 片 A）：per-user「文件上传」开关（迁移 0029）。
// 钉的是**三态**（评审 blocker 3）：`true` / `false` 可编辑，**缺键 ⇒ 禁用 + 显示「未知」+ 保存禁用**；
// 以及 A-9：保存只发一个 PATCH，载荷**只含该字段**（不夹带 display_name / email 等未保存的编辑）。
// 为什么不复用邮件验证码那条用例的夹具：那一格的 DTO 恒有值，本单要的恰恰是「DTO 里没这个键」的形态。
// ---------------------------------------------------------------------------
describe('AdminView · 文件上传开关（per-user，#472 片 A）', () => {
  type Flag = boolean | undefined;

  /** 造一个 `file_upload_enabled` 为 true / false / **缺键**的用户列表（缺键 = 未知那一态）。 */
  function payloadFor(flag: Flag, overrides: Record<string, unknown> = {}) {
    const alice = { ...(USERS.items[0] as unknown as Record<string, unknown>), ...overrides };
    if (flag === undefined) delete alice.file_upload_enabled;
    else alice.file_upload_enabled = flag;
    return { items: [alice, USERS.items[1]] };
  }

  /** 打开 alice 的 Edit → Security，返回该节 + 全部 PATCH 载荷（body 已解析）。 */
  async function openSecurity(flag: Flag) {
    let current: unknown = payloadFor(flag);
    const patches: Array<{ url: string; method: string | undefined; body: Record<string, unknown> }> = [];
    const { wrapper, fetchFn } = await mountAdmin('/admin/users', (url, init) => {
      if ((url === '/api/admin/users' || url.startsWith('/api/admin/users?')) && !init?.method) return jsonResponse(200, current);
      if (url === '/api/admin/users/u1' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patches.push({ url, method: init.method, body });
        // 服务端语义：接受该字段 ⇒ 下一次 GET 回读就是新值（fake 因此照 PATCH 更新列表）。
        current = {
          items: (current as { items: Array<Record<string, unknown>> }).items.map((u) =>
            u.id === 'u1' ? { ...u, ...body } : u),
        };
        return jsonResponse(200, { user: (current as { items: Array<Record<string, unknown>> }).items[0] });
      }
      return undefined;
    });
    const row = wrapper.findAll('[data-test="user-row"]').find((r) => r.text().includes('alice'));
    if (!row) throw new Error('alice row not found');
    await row.get('[data-test="edit-user"]').trigger('click');
    await wrapper.get('[data-test="edit-tab-security"]').trigger('click');
    await flushPromises();
    return { wrapper, fetchFn, patches, section: () => wrapper.get('[data-test="file-upload-section"]') };
  }

  const isDisabled = (w: { element: Element }) => (w.element as HTMLButtonElement | HTMLInputElement).disabled;

  it('DTO=true ⇒ 勾选且可编辑，无「未知」提示，保存可用（A-8 之一）', async () => {
    const { wrapper, section } = await openSecurity(true);
    const box = section().get('[data-test="edit-file-upload"]');
    expect(isChecked(box)).toBe(true);
    expect(isDisabled(box)).toBe(false);
    expect(section().find('[data-test="file-upload-unknown"]').exists()).toBe(false);
    expect(isDisabled(section().get('[data-test="save-file-upload"]'))).toBe(false);
    // i18n 真的解析了（键插错层级的老事故：界面上直接出现键名）
    expect(section().text()).not.toContain('admin.fde.fileUpload');
    expect(section().text()).toContain('文件上传');
    wrapper.unmount();
  });

  it('DTO=false ⇒ 未勾选但可编辑，无「未知」提示，保存可用（A-8 之二）', async () => {
    const { wrapper, section } = await openSecurity(false);
    const box = section().get('[data-test="edit-file-upload"]');
    expect(isChecked(box)).toBe(false);
    expect(isDisabled(box)).toBe(false);
    expect(section().find('[data-test="file-upload-unknown"]').exists()).toBe(false);
    expect(isDisabled(section().get('[data-test="save-file-upload"]'))).toBe(false);
    wrapper.unmount();
  });

  it('DTO 缺键 ⇒ 勾选框禁用 + 显示「未知」+ 保存禁用，且点保存**零请求**（A-8 之三，评审 blocker 3）', async () => {
    const { wrapper, fetchFn, section } = await openSecurity(undefined);
    const box = section().get('[data-test="edit-file-upload"]');
    expect(isDisabled(box), '缺键时开关必须禁用（不许把未知当 false 让人编辑）').toBe(true);
    expect(section().find('[data-test="file-upload-unknown"]').exists()).toBe(true);
    expect(section().text()).toContain('未知');
    const save = section().get('[data-test="save-file-upload"]');
    expect(isDisabled(save), '缺键时保存必须禁用').toBe(true);
    await save.trigger('click');
    await flushPromises();
    expect(callsTo(fetchFn, 'PATCH', '/api/admin/users/u1')).toHaveLength(0);
    wrapper.unmount();
  });

  it('保存只发一个 PATCH，载荷只含 file_upload_enabled（A-9：不夹带 display_name / email）', async () => {
    // 基本资料那一格故意留着未保存的编辑 ⇒ 若上传保存"顺手"把整个 editForm 发出去，这里就会红。
    const { wrapper, fetchFn, patches, section } = await openSecurity(false);
    await section().get('[data-test="edit-file-upload"]').trigger('click');
    await section().get('[data-test="save-file-upload"]').trigger('click');
    await flushPromises();

    expect(callsTo(fetchFn, 'PATCH', '/api/admin/users/u1')).toHaveLength(1);
    expect(patches).toHaveLength(1);
    expect(patches[0].body).toEqual({ file_upload_enabled: true });
    // 服务端回读后勾选框对齐（不是只改本地）
    expect(isChecked(section().get('[data-test="edit-file-upload"]'))).toBe(true);
    expect(section().text()).toContain('已保存');
    wrapper.unmount();
  });

  it('关掉开关同样是单个 PATCH {file_upload_enabled:false}', async () => {
    const { wrapper, patches, section } = await openSecurity(true);
    await section().get('[data-test="edit-file-upload"]').trigger('click');
    await section().get('[data-test="save-file-upload"]').trigger('click');
    await flushPromises();
    expect(patches).toHaveLength(1);
    expect(patches[0].body).toEqual({ file_upload_enabled: false });
    wrapper.unmount();
  });

  it('#1187 列出上游模型：打开 Modal 渲染上游 id、搜索过滤生效、点行带入新建表单且上游 id 预填', async () => {
    const { wrapper } = await mountAdmin('/admin/llm', (url) => {
      if (url === '/api/admin/llm/providers/p1/upstream-models') {
        return jsonResponse(200, { items: [{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }] });
      }
      return undefined;
    });
    await flushPromises();
    await wrapper.get('[data-test="open-upstream-models"]').trigger('click');
    await flushPromises();
    let rows = wrapper.findAll('[data-test="upstream-model-row"]');
    expect(rows.map((row) => row.text())).toEqual(['gpt-4o', 'gpt-4o-mini']);

    await wrapper.get('[data-test="upstream-models-filter"]').setValue('mini');
    await flushPromises();
    rows = wrapper.findAll('[data-test="upstream-model-row"]');
    expect(rows.map((row) => row.text())).toEqual(['gpt-4o-mini']);

    await rows[0].trigger('click');
    await flushPromises();
    const addForm = wrapper.get('[data-test="add-model-form"]');
    // 评审 #1187（MAJOR-1）：`litellm_params.model` 必须带 provider 前缀（= credential 名 = provider.id），
    // LiteLLM 不自动加；而**调用名/展示名仍是不带前缀的裸上游 id**。
    expect((addForm.get('[data-test="add-model-upstream-id"]').element as HTMLInputElement).value).toBe('p1/gpt-4o-mini');
    expect((addForm.get('[data-test="add-model-call-name"]').element as HTMLInputElement).value).toBe('gpt-4o-mini');
    wrapper.unmount();
  });

  it('#1187 上游模型列表失败：Modal 内 role="alert" 显出服务端 error.message', async () => {
    const { wrapper } = await mountAdmin('/admin/llm', (url) => {
      if (url === '/api/admin/llm/providers/p1/upstream-models') {
        return jsonResponse(502, {
          error: { code: 'llm_gateway_error', message: '上游 provider 模型列表请求失败' },
        });
      }
      return undefined;
    });
    await flushPromises();
    await wrapper.get('[data-test="open-upstream-models"]').trigger('click');
    await flushPromises();
    const alert = wrapper.get('[role="alert"]');
    expect(alert.text()).toContain('上游 provider 模型列表请求失败');
    // 错误态不假装有数据，也不停在 loading
    expect(wrapper.findAll('[data-test="upstream-model-row"]')).toHaveLength(0);
    wrapper.unmount();
  });
});

// issue #1213 切片 4：LLM provider/model 目录的**客户端**分页（`GET /api/admin/llm/*` 仍是全量下发）。
// 判据：默认每页 10、翻页只渲染该页行、切条数回第 1 页、搜索过滤后重置页码、模型数 ≤10 单页、
// 增删模型后页码夹回有效页。⚠ 断言走 DOM（不用 `w.emitted()`）。
describe('#1213 切片 4：LLM 模型目录客户端分页', () => {
  /** n 个模型（调用名 `m-01`…`m-NN`）。 */
  function modelsOf(count: number) {
    return Array.from({ length: count }, (_, i) => {
      const n = String(i + 1).padStart(2, '0');
      return {
        id: `m${n}`, provider_id: 'p1', model_id: `m-${n}`, model_name: `m-${n}`,
        name: `Model ${n}`, type: 'text', tool_calling: false,
        context_window: null, max_tokens: null, enabled: true,
      };
    });
  }

  function providersWith(count: number) {
    return {
      items: [{ id: 'p1', name: 'openai', base_url: 'https://api.openai.com/v1', models: modelsOf(count) }],
    };
  }

  function rowNames(wrapper: VueWrapper): string[] {
    return wrapper.findAll('[data-test="model-row"]')
      .map((row) => row.get('[data-test="model-call-name"]').text());
  }

  it('默认每页 10 条：25 个模型只渲染前 10 行，分页条报 25 / 3 页', async () => {
    const { wrapper } = await mountAdmin('/admin/llm', (url) =>
      (url === '/api/admin/llm/providers' ? jsonResponse(200, providersWith(25)) : undefined));
    try {
      expect(rowNames(wrapper)).toEqual(modelsOf(10).map((m) => m.model_name));
      expect(wrapper.get('[data-test="models-pagination"]').find('[data-test="pagination-summary"]').text())
        .toContain('25');
      expect(wrapper.find('[data-test="pagination-page-2"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="pagination-page-3"]').exists()).toBe(true);
    } finally {
      wrapper.unmount();
    }
  });

  it('翻页只渲染该页的行，再翻回第 1 页仍是前 10 行', async () => {
    const { wrapper } = await mountAdmin('/admin/llm', (url) =>
      (url === '/api/admin/llm/providers' ? jsonResponse(200, providersWith(25)) : undefined));
    try {
      await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
      expect(rowNames(wrapper)).toEqual(modelsOf(25).slice(10, 20).map((m) => m.model_name));
      await wrapper.get('[data-test="pagination-page-3"]').trigger('click');
      expect(rowNames(wrapper)).toEqual(modelsOf(25).slice(20).map((m) => m.model_name));
      await wrapper.get('[data-test="pagination-page-1"]').trigger('click');
      expect(rowNames(wrapper)).toEqual(modelsOf(10).map((m) => m.model_name));
    } finally {
      wrapper.unmount();
    }
  });

  it('切「每页 20 条」⇒ 页码回到第 1 页（不是停在第 2 页上）', async () => {
    const { wrapper } = await mountAdmin('/admin/llm', (url) =>
      (url === '/api/admin/llm/providers' ? jsonResponse(200, providersWith(25)) : undefined));
    try {
      await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
      expect(rowNames(wrapper)).toHaveLength(10);
      await wrapper.get('[data-test="pagination-size"]').setValue('20');
      await flushPromises();
      // 回第 1 页 = 头 20 行（不是第 2 页的 20..25 那 5 行）。
      expect(rowNames(wrapper)).toEqual(modelsOf(25).slice(0, 20).map((m) => m.model_name));
      expect(wrapper.get('[data-test="pagination-page-1"]').attributes('aria-current')).toBe('page');
    } finally {
      wrapper.unmount();
    }
  });

  it('搜索过滤后页码重置为 1，total 来自过滤后的列表', async () => {
    const { wrapper } = await mountAdmin('/admin/llm', (url) =>
      (url === '/api/admin/llm/providers' ? jsonResponse(200, providersWith(25)) : undefined));
    try {
      await wrapper.get('[data-test="pagination-page-3"]').trigger('click');
      expect(rowNames(wrapper)).toHaveLength(5);

      // `m-1` 命中 m-01 / m-10..m-19（共 11 个）；再收紧到 `m-1` 且看第 1 页的前 10 行。
      await wrapper.get('[data-test="model-search"]').setValue('m-1');
      await flushPromises();
      const filtered = modelsOf(25).filter((m) => m.model_name.includes('m-1'));
      expect(rowNames(wrapper)).toEqual(filtered.slice(0, 10).map((m) => m.model_name));
      expect(wrapper.get('[data-test="models-pagination"]').find('[data-test="pagination-summary"]').text())
        .toContain(String(filtered.length));
      expect(wrapper.get('[data-test="pagination-page-1"]').attributes('aria-current')).toBe('page');

      // 搜不到 ⇒ 表体给「没有匹配的模型」，不是空白也不是拿别的行顶。
      await wrapper.get('[data-test="model-search"]').setValue('不存在的名字');
      await flushPromises();
      expect(wrapper.find('[data-test="model-row"]').exists()).toBe(false);
      expect(wrapper.get('[data-test="model-search-empty"]').text()).toContain('没有匹配');
    } finally {
      wrapper.unmount();
    }
  });

  it('模型数 ≤ 10 ⇒ 单页：全部渲染且没有第 2 页按钮', async () => {
    const { wrapper } = await mountAdmin('/admin/llm', (url) =>
      (url === '/api/admin/llm/providers' ? jsonResponse(200, providersWith(10)) : undefined));
    try {
      expect(rowNames(wrapper)).toHaveLength(10);
      expect(wrapper.find('[data-test="pagination-page-2"]').exists()).toBe(false);
      expect(wrapper.get('[data-test="pagination-next"]').attributes('disabled')).toBeDefined();
    } finally {
      wrapper.unmount();
    }
  });

  it('删掉最后一页唯一那行 ⇒ 页码夹回有效页（不留在空页上）', async () => {
    let deleted = false;
    const { wrapper, fetchFn } = await mountAdmin('/admin/llm', (url, init) => {
      if (url === '/api/admin/llm/providers') {
        // 删除后 store 会重读 providers：桩也得把删掉的那条拿掉。
        return jsonResponse(200, providersWith(deleted ? 10 : 11));
      }
      if (url === '/api/admin/llm/models/m11' && init?.method === 'DELETE') {
        deleted = true;
        return new Response(null, { status: 204 });
      }
      return undefined;
    });
    try {
      await wrapper.get('[data-test="pagination-page-2"]').trigger('click');
      expect(rowNames(wrapper)).toEqual(['m-11']);

      await wrapper.get('[data-test="model-row"]').findAll('button')
        .find((button) => button.text() === '删除')!.trigger('click');
      await wrapper.get('[data-test="confirm-delete"]').trigger('click');
      await flushPromises();
      expect(callsTo(fetchFn, 'DELETE', '/api/admin/llm/models/m11')).toHaveLength(1);

      // 只剩 10 条 ⇒ 只有 1 页：渲染第 1 页的 10 行，页码条不再有第 2 页。
      expect(rowNames(wrapper)).toHaveLength(10);
      expect(wrapper.find('[data-test="pagination-page-2"]').exists()).toBe(false);
      expect(wrapper.get('[data-test="pagination-page-1"]').attributes('aria-current')).toBe('page');
    } finally {
      wrapper.unmount();
    }
  });
});
