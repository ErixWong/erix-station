// per-user LLM 配置 pane 单测（issue #61 P3）：
//   ② 409 active_run_conflict → 展示服务端拒绝原因 + 「确认无影响，强制保存」显式确认按钮；
//      首次提交绝不带 force 字段，点击确认后才带 force=true 重试（不静默 force）。
//   附带：活跃 run warnbox、供应商下拉联动过滤模型下拉、provision 成功文案。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import UserLlmPane from './UserLlmPane.vue';
import { SLOT_MODEL_TYPES } from '@shared/llm-slots';
import type { AdminUser, GitHost, LlmModel, LlmProvider } from '../stores/admin';
import { i18n, setLocale } from '../i18n';

const FDE_USER = {
  id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice', status: 'active',
  totp_enabled: true, last_login_at: null,
} as AdminUser;

const PROVIDERS = [
  {
    id: 'p1', name: 'openai', base_url: 'https://api.openai.com/v1',
    models: [
      { id: 'm1', provider_id: 'p1', model_id: 'pk-m1', model_name: 'gpt-4o', name: 'GPT-4o', type: 'text', tool_calling: true, context_window: 128000, enabled: true },
      { id: 'm2', provider_id: 'p1', model_id: 'pk-m2', model_name: 'text-embedding-3', name: 'Embedding 3', type: 'embedding', tool_calling: false, context_window: null, enabled: true },
      { id: 'm3', provider_id: 'p1', model_id: 'pk-m3', model_name: 'claude-x', name: 'Claude X', type: 'text', tool_calling: false, context_window: null, enabled: true },
      // fix-261211-05：type=vision 且 tool_calling 的启用模型（能看图的对话模型）——主模型与 vision 两个下拉都该有它。
      { id: 'm5', provider_id: 'p1', model_id: 'pk-m5', model_name: 'kimi-vision', name: 'Kimi Vision', type: 'vision', tool_calling: true, context_window: null, enabled: true },
    ],
  },
  {
    id: 'p2', name: 'anthropic', base_url: 'https://api.anthropic.com',
    models: [
      { id: 'm4', provider_id: 'p2', model_id: 'pk-m4', model_name: 'claude-sonnet', name: 'Sonnet', type: 'text', tool_calling: true, context_window: 200000, enabled: false },
    ],
  },
] as LlmProvider[];

const GIT_HOSTS: GitHost[] = [
  {
    id: 'gh1',
    name: 'GitHub',
    provider: 'github',
    base_url: 'https://github.com',
    admin_key: null,
    admin_key_configured: false,
    mode: 'per_fde_pat',
    enabled: true,
  },
];

const GET_CONFIG = {
  config: {
    provider_id: 'p1',
    api_key: 'sk•••',
    main: { model_id: 'pk-m1', name: 'gpt-4o', type: 'text' },
    embedding: { model_id: 'pk-m2', name: 'text-embedding-3', type: 'embedding' },
    vision: null,
  },
  active_run: true,
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function fetchMock(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return handler(url, init);
  });
}

function putCalls(fetchFn: ReturnType<typeof fetchMock>) {
  return fetchFn.mock.calls.filter(([u, i]) =>
    String(u).includes('/api/admin/fdes/alice/llm') && i?.method === 'PUT');
}

async function mountPane(
  extra?: (url: string, init?: RequestInit) => Response | Promise<Response> | undefined,
  user: AdminUser = FDE_USER,
  gitHosts: GitHost[] = [],
  providers: LlmProvider[] = PROVIDERS,
) {
  const fetchFn = fetchMock((url, init) => extra?.(url, init)
    ?? (url === '/api/admin/fdes/alice/llm' && !init?.method
      ? jsonResponse(200, GET_CONFIG)
      // issue #1213 第一片：用户列表是分页端点（带 ?q=&limit=）⇒ 按路径前缀匹配。
      : url === '/api/admin/users' || url.startsWith('/api/admin/users?')
        ? jsonResponse(200, { items: [user] })
      : jsonResponse(404, { error: { code: 'not_found', message: 'not found' } })));
  vi.stubGlobal('fetch', fetchFn);
  const pinia = createPinia();
  setActivePinia(pinia);
  const wrapper = mount(UserLlmPane, {
    props: { user, providers, gitHosts },
    global: { plugins: [pinia, i18n] },
  });
  await flushPromises();
  return { wrapper, fetchFn };
}

beforeEach(() => {
  // issue #101 P3：装配真实 i18n 单例（不 mock t()），每例重置为 zh-CN（既有中文断言逐字不变）。
  localStorage.clear();
  setLocale('zh-CN');
  vi.unstubAllGlobals();
});
afterEach(() => vi.unstubAllGlobals());

describe('UserLlmPane · LLM 配置表单', () => {
  it('加载 config + active_run：warnbox 与只读虚拟 key 展示；模型下拉按类型/能力过滤并回填', async () => {
    const { wrapper } = await mountPane();
    expect(wrapper.text()).toContain('⚠️ 有活跃 run：更换供应商或 API key 会被服务端拒绝');
    expect(wrapper.find('[data-test="virtual-key"]').text()).toBe('当前虚拟 key：sk•••');
    expect(wrapper.find('[data-test="virtual-key"] span[title]').attributes('title')).toBe('sk•••');
    expect(wrapper.find('[data-test="virtual-key"] span[title]').classes()).toContain('truncate');
    expect(wrapper.find('input[type="password"]').exists()).toBe(false);

    // 主模型下拉：text/vision 且 tool_calling 的启用模型（m1 gpt-4o、m5 kimi-vision；m3 无 tool_calling 被过滤）
    const mainOpts = wrapper.find('[data-test="main-model"]').findAll('option');
    expect(mainOpts.map((o) => o.text())).toEqual(['（不配置）', 'GPT-4o (gpt-4o)', 'Kimi Vision (kimi-vision)']);
    expect((wrapper.find('[data-test="main-model"]').element as HTMLSelectElement).value).toBe('m1');
    expect(wrapper.find('[data-test="main-model"]').attributes('title')).toBe('GPT-4o (gpt-4o)');
    // 回归：主键（model_id = LiteLLM model_info.id，真实环境是 UUID）不得出现在下拉文本/标题里。
    expect(wrapper.find('[data-test="main-model"]').text()).not.toContain('pk-m1');
    expect(wrapper.find('[data-test="embedding-model"]').text()).not.toContain('pk-m2');
    expect(wrapper.find('[data-test="main-model"]').classes()).toContain('truncate');

    // embedding 下拉回填 m2；vision 唯一候选是 m5 但未配置 → 回填仍为「不配置」
    expect((wrapper.find('[data-test="embedding-model"]').element as HTMLSelectElement).value).toBe('m2');
    expect((wrapper.find('[data-test="vision-model"]').element as HTMLSelectElement).value).toBe('');
    // fix-261211-05：m5 同时出现在主模型下拉（上面已钉）与 vision 下拉里。
    expect(wrapper.find('[data-test="vision-model"]').findAll('option').map((o) => o.text()))
      .toEqual(['（不配置）', 'Kimi Vision (kimi-vision)']);
    const actionButtons = wrapper.find('form').findAll('button');
    for (const button of actionButtons) {
      expect(button.classes()).toEqual(expect.arrayContaining(['min-h-8', 'px-2.5', 'py-1.5', 'text-sm']));
    }

    // 供应商切到 anthropic：主模型只剩「（不配置）」（其唯一模型未启用）
    await wrapper.find('[data-test="provider-select"]').setValue('p2');
    expect(wrapper.find('[data-test="main-model"]').findAll('option').map((o) => o.text())).toEqual(['（不配置）']);
  });

  it('保存成功：不提交上游 key，展示保存状态和只读的虚拟 key 掩码', async () => {
    const { wrapper, fetchFn } = await mountPane((url, init) => {
      if (String(url).includes('/llm') && init?.method === 'PUT') {
        return jsonResponse(200, { config: { provider_id: 'p1', api_key: 'sk•••', main: { model_id: 'pk-m1', name: 'gpt-4o', type: 'text' } } });
      }
      return undefined;
    });
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.text()).toContain('已保存：主模型 GPT-4o (gpt-4o)');
    expect(wrapper.find('[data-test="virtual-key"]').text()).toBe('当前虚拟 key：sk•••');
    expect(wrapper.find('input[type="password"]').exists()).toBe(false);
    const puts = putCalls(fetchFn);
    expect(puts).toHaveLength(1);
    expect('api_key' in JSON.parse(String(puts[0][1]?.body))).toBe(false);
  });

  it('409 active_run_conflict：首次 PUT 不带 force 字段；显式点击「确认无影响，强制保存」才带 force=true 重试', async () => {
    let putCount = 0;
    const { wrapper, fetchFn } = await mountPane((url, init) => {
      if (String(url).includes('/llm') && init?.method === 'PUT') {
        putCount += 1;
        if (putCount === 1) {
          return jsonResponse(409, {
            error: {
              code: 'active_run_conflict',
              message: '该 FDE 有进行中的 run：更换供应商或 API key 会改变运行中 run 的上游/凭据。确认无影响请带 force=true 重试。',
            },
          });
        }
        return jsonResponse(200, { config: { provider_id: 'p1', api_key: 'sk•••', main: { model_id: 'pk-m1', name: 'gpt-4o', type: 'text' } } });
      }
      return undefined;
    });

    // ① 首次保存 → 409：展示服务端拒绝原因 + 显式确认按钮（绝不静默 force）
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    const firstPut = putCalls(fetchFn)[0];
    const firstBody = JSON.parse(String(firstPut[1]?.body));
    expect('force' in firstBody).toBe(false); // 首次提交绝不带 force 字段
    expect('api_key' in firstBody).toBe(false);
    expect(wrapper.text()).toContain('已拒绝（409）：该 FDE 有进行中的 run');
    const forceBtn = wrapper.find('[data-test="force-save"]');
    expect(forceBtn.exists()).toBe(true);
    expect(wrapper.text()).not.toContain('已保存：主模型');

    // ② 显式点击确认 → 第二次 PUT 带 force=true → 成功文案
    await forceBtn.trigger('click');
    await flushPromises();
    const secondPut = putCalls(fetchFn)[1];
    expect(JSON.parse(String(secondPut[1]?.body)).force).toBe(true);
    expect(wrapper.text()).toContain('已保存：主模型 GPT-4o (gpt-4o)');
    expect(wrapper.find('[data-test="force-save"]').exists()).toBe(false);
  });

  it('非 409 错误：普通错误文案，不出现强制保存按钮', async () => {
    const { wrapper } = await mountPane((url, init) => {
      if (String(url).includes('/llm') && init?.method === 'PUT') {
        return jsonResponse(400, { error: { code: 'validation_failed', message: 'fde_name 非法' } });
      }
      return undefined;
    });
    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.text()).toContain('错误：fde_name 非法');
    expect(wrapper.find('[data-test="force-save"]').exists()).toBe(false);
  });

  it('provision 容器：POST 成功展示 container/network/subnet', async () => {
    const { wrapper, fetchFn } = await mountPane((url, init) => {
      if (String(url).includes('/provision') && init?.method === 'POST') {
        return jsonResponse(200, { fde: 'alice', network: 'fde-alice', subnet: '10.0.0.0/29', container: 'fde-alice' });
      }
      return undefined;
    });
    const buttons = wrapper.findAll('form button');
    await buttons[1].trigger('click'); // provision 容器
    await flushPromises();
    expect(wrapper.text()).toContain('provision 完成：fde-alice（fde-alice 10.0.0.0/29）');
    expect(fetchFn.mock.calls.some(([u, i]) =>
      String(u).includes('/api/admin/fdes/alice/provision') && i?.method === 'POST')).toBe(true);
  });

  it('选择 per_fde_pat host 后录入凭据；token 成功提交后清空且不再显示表单', async () => {
    const { wrapper, fetchFn } = await mountPane((url, init) => {
      if (String(url).includes('/provision') && init?.method === 'POST') {
        return jsonResponse(200, {
          fde: 'alice', network: 'fde-alice', subnet: '10.0.0.0/29', container: 'fde-alice',
          status: 'awaiting_credential',
        });
      }
      if (String(url).endsWith('/git-credential') && init?.method === 'PUT') return jsonResponse(200, {});
      return undefined;
    }, FDE_USER, GIT_HOSTS);

    await wrapper.get('[data-test="git-host-select"]').setValue('gh1');
    await wrapper.findAll('form button')[1].trigger('click');
    await flushPromises();
    const provisionCall = fetchFn.mock.calls.find(([url]) => String(url).includes('/provision'));
    expect(JSON.parse(String(provisionCall?.[1]?.body))).toEqual({ git_host_id: 'gh1' });
    expect(wrapper.find('[data-test="git-credential-form"]').exists()).toBe(true);

    const form = wrapper.get('[data-test="git-credential-form"]');
    await form.findAll('input')[0].setValue('alice-gh');
    await form.findAll('input')[1].setValue('ghp-secret-value');
    await form.trigger('submit.prevent');
    await flushPromises();
    const credentialCall = fetchFn.mock.calls.find(([url, init]) =>
      String(url).endsWith('/git-credential') && init?.method === 'PUT');
    expect(JSON.parse(String(credentialCall?.[1]?.body))).toEqual({
      host: 'github.com',
      username: 'alice-gh',
      token: 'ghp-secret-value',
    });
    expect(wrapper.find('[data-test="git-credential-form"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('ghp-secret-value');
    expect(wrapper.text()).toContain('凭据已保存，FDE 账号已启用。');
  });

  it('awaiting_credential 时 git host 选项为空 / 失败 ⇒ 显示错误与重试，不静默隐藏凭据表单（#1213 评审返修）', async () => {
    const AWAITING = {
      ...FDE_USER, status: 'awaiting_credential', git_host_id: 'gh1',
    } as unknown as AdminUser;
    const fetchFn = fetchMock((url) => (url === '/api/admin/fdes/alice/llm'
      ? jsonResponse(200, GET_CONFIG)
      : jsonResponse(404, { error: { code: 'not_found', message: 'not found' } })));
    vi.stubGlobal('fetch', fetchFn);
    const pinia = createPinia();
    setActivePinia(pinia);
    // 事件观测用父级回调（仓库红线：spec 里不许取走 `emitted()`，NODE_ENV=production 下恒空）。
    const onRetryGitHosts = vi.fn();
    const wrapper = mount(UserLlmPane, {
      props: {
        user: AWAITING, providers: PROVIDERS, gitHosts: [],
        'onRetry-git-hosts': onRetryGitHosts,
      },
      global: { plugins: [pinia, i18n] },
    });
    await flushPromises();

    // 选项为空：不得静默隐藏凭据表单 ⇒ 显示错误 + 重试。
    expect(wrapper.find('[data-test="git-credential-form"]').exists()).toBe(false);
    const missing = wrapper.find('[data-test="git-credential-git-hosts-error"]');
    expect(missing.exists()).toBe(true);
    expect(missing.text()).toContain(String(i18n.global.t('admin.repos.credentialGitHostMissing')));
    await wrapper.get('[data-test="retry-git-hosts"]').trigger('click');
    expect(onRetryGitHosts).toHaveBeenCalledTimes(1);

    // 加载中 ⇒ 显示 loading，不报错。
    await wrapper.setProps({ gitHostsLoading: true, gitHostsError: null });
    expect(wrapper.find('[data-test="git-credential-git-hosts-loading"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="git-credential-git-hosts-error"]').exists()).toBe(false);

    // 加载失败 ⇒ 错误原文 + 重试按钮。
    await wrapper.setProps({ gitHostsLoading: false, gitHostsError: '服务不可达' });
    const errBox = wrapper.find('[data-test="git-credential-git-hosts-error"]');
    expect(errBox.exists()).toBe(true);
    expect(errBox.text()).toContain('服务不可达');
    expect(errBox.find('[data-test="retry-git-hosts"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="git-credential-form"]').exists()).toBe(false);
  });
});

// issue #101 P3：切 English 的双向断言（zh 基线断言在上面各用例中逐字未改）。
describe('UserLlmPane · 语言切换（issue #101 P3）', () => {
  it('切 English：表单标签/占位符/选项/按钮与活跃 run 告警变英文', async () => {
    const { wrapper } = await mountPane();
    setLocale('en');
    await flushPromises();

    expect(wrapper.text()).toContain('⚠️ Active run: changing the provider or API key');
    expect(wrapper.find('[data-test="virtual-key"]').text()).toContain('Current virtual key:');
    expect(wrapper.find('[data-test="virtual-key"]').text()).toContain('sk•••');
    expect(wrapper.find('input[type="password"]').exists()).toBe(false);

    const form = wrapper.find('form').text();
    expect(form).toContain('Provider');
    expect(form).toContain('Main model');
    expect(form).toContain('text / vision · tool_calling');
    expect(form).toContain('Embedding (optional)');
    expect(form).toContain('Vision (optional)');
    expect(form).toContain('Save LLM config');
    expect(form).toContain('Provision container');

    // 「（不配置）」选项英文（三个下拉）
    for (const sel of ['main-model', 'embedding-model', 'vision-model']) {
      expect(wrapper.find(`[data-test="${sel}"]`).findAll('option')[0].text()).toBe('(not configured)');
    }
    expect(wrapper.find('[data-test="main-model"]').findAll('option').map((o) => o.text()))
      .toEqual(['(not configured)', 'GPT-4o (gpt-4o)', 'Kimi Vision (kimi-vision)']);
  });

  it('切 English：保存成功 / 409 拒绝 / provision 完成 / 错误前缀文案英文', async () => {
    // ① 保存成功；虚拟 key 在独立只读区域展示，不拼入保存状态文案。
    const { wrapper, fetchFn } = await mountPane((url, init) => {
      if (String(url).includes('/llm') && init?.method === 'PUT') {
        return jsonResponse(200, { config: { provider_id: 'p1', api_key: 'sk•••', main: { model_id: 'pk-m1', name: 'gpt-4o', type: 'text' } } });
      }
      if (String(url).includes('/provision') && init?.method === 'POST') {
        return jsonResponse(200, { fde: 'alice', network: 'fde-alice', subnet: '10.0.0.0/29', container: 'fde-alice' });
      }
      return undefined;
    });
    setLocale('en');
    await flushPromises();

    await wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(wrapper.text()).toContain('Saved: main model GPT-4o (gpt-4o)');
    expect(wrapper.find('[data-test="virtual-key"]').text()).toContain('Current virtual key:');
    expect(wrapper.find('[data-test="virtual-key"]').text()).toContain('sk•••');

    // ② provision 完成文案
    await wrapper.findAll('form button')[1].trigger('click');
    await flushPromises();
    expect(wrapper.text()).toContain('Provisioned: fde-alice (fde-alice 10.0.0.0/29)');
    expect(putCalls(fetchFn)).toHaveLength(1);

    // ③ 409 拒绝前缀英文（其后仍为服务端原文，不译）
    let putCount = 0;
    const conflict = await mountPane((url, init) => {
      if (String(url).includes('/llm') && init?.method === 'PUT') {
        putCount += 1;
        return jsonResponse(409, {
          error: { code: 'active_run_conflict', message: '该 FDE 有进行中的 run：更换供应商或 API key 会改变运行中 run 的上游/凭据。确认无影响请带 force=true 重试。' },
        });
      }
      return undefined;
    });
    setLocale('en');
    await flushPromises();
    await conflict.wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(putCount).toBe(1);
    expect(conflict.wrapper.text()).toContain('Rejected (409): 该 FDE 有进行中的 run');
    expect(conflict.wrapper.find('[data-test="force-save"]').text()).toBe('No impact — force save');

    // ④ 非 409 错误：「Error: 」前缀 + 服务端原文
    const err = await mountPane((url, init) => {
      if (String(url).includes('/llm') && init?.method === 'PUT') {
        return jsonResponse(400, { error: { code: 'validation_failed', message: 'fde_name 非法' } });
      }
      return undefined;
    });
    setLocale('en');
    await flushPromises();
    await err.wrapper.find('form').trigger('submit.prevent');
    await flushPromises();
    expect(err.wrapper.text()).toContain('Error: fde_name 非法');
  });
});

describe('UserLlmPane · 周期额度（#719）', () => {
  const QUOTA = {
    quota: {
      budget_usd: 5, budget_period: '1mo', max_budget: 5, budget_duration: '1mo',
      budget_reset_at: '2026-11-24T16:00:00Z', spend: 1.25, remaining: 3.75, spend_scope: 'period',
    },
  };
  const USAGE = {
    days: [
      { date: '2026-11-22', spend: 2, prompt_tokens: 100, completion_tokens: 50, total_tokens: 150, api_requests: 3 },
      { date: '2026-11-23', spend: 1.5, prompt_tokens: 200, completion_tokens: 100, total_tokens: 300, api_requests: 5 },
    ],
    totals: { spend: 3.5, total_tokens: 450 },
  };

  function quotaProviders(mainPricing: boolean | undefined) {
    return [
      {
        id: 'p1', name: 'openai', base_url: 'https://api.openai.com/v1',
        models: [
          { id: 'm1', provider_id: 'p1', model_id: 'pk-m1', model_name: 'gpt-4o', name: 'GPT-4o', type: 'text', tool_calling: true, context_window: 128000, enabled: true, pricing_configured: mainPricing },
          { id: 'm2', provider_id: 'p1', model_id: 'pk-m2', model_name: 'text-embedding-3', name: 'Embedding 3', type: 'embedding', tool_calling: false, context_window: null, enabled: true, pricing_configured: true },
        ],
      },
    ] as unknown as LlmProvider[];
  }

  async function mountQuota(
    extra?: (url: string, init?: RequestInit) => Response | undefined,
    providers: LlmProvider[] = PROVIDERS,
  ) {
    const fetchFn = fetchMock((url, init) => extra?.(url, init)
      ?? (url === '/api/admin/fdes/alice/llm' && !init?.method
        ? jsonResponse(200, GET_CONFIG)
        : url === '/api/admin/fdes/alice/llm/budget' && !init?.method
          ? jsonResponse(200, QUOTA)
        : url.startsWith('/api/admin/fdes/alice/llm/usage') && !init?.method
          ? jsonResponse(200, USAGE)
        : url === '/api/admin/users' || url.startsWith('/api/admin/users?')
          ? jsonResponse(200, { items: [FDE_USER] })
          : jsonResponse(404, { error: { code: 'not_found', message: 'not found' } })));
    vi.stubGlobal('fetch', fetchFn);
    const pinia = createPinia();
    setActivePinia(pinia);
    const wrapper = mount(UserLlmPane, {
      props: { user: FDE_USER, providers, gitHosts: [] },
      global: { plugins: [pinia, i18n] },
    });
    await flushPromises();
    return { wrapper, fetchFn };
  }

  const quotaPuts = (fetchFn: ReturnType<typeof fetchMock>) =>
    fetchFn.mock.calls.filter(([u, i]) => String(u).includes('/llm/budget') && i?.method === 'PUT');

  it('渲染本周期已用（spend_scope=period）/ 剩余 / 本地重置时刻；周期下拉默认 1mo；近 30 天表与 UTC 桶注释', async () => {
    const { wrapper } = await mountQuota();
    expect(wrapper.find('[data-test="daily-budget"]').exists()).toBe(true);
    // spend_scope=period ⇒ 标签「本周期已用」
    expect(wrapper.find('[data-test="budget-state"]').text()).toContain('本周期已用');
    expect(wrapper.find('[data-test="budget-spend"]').text()).toBe('1.25');
    expect(wrapper.find('[data-test="budget-remaining"]').text()).toBe('3.75');
    // 周期下拉：默认 1mo（GET budget 回显 budget_period=1mo），两个选项每月/每日
    const periodSel = wrapper.find('[data-test="budget-period"]').element as HTMLSelectElement;
    expect(periodSel.value).toBe('1mo');
    expect(wrapper.find('[data-test="budget-period"]').findAll('option').map((o) => o.text()))
      .toEqual(['未设置', '每月', '每日']);
    // 重置时刻：本地时区格式化（不是原始 ISO 串）
    const expectedReset = new Date('2026-11-24T16:00:00Z').toLocaleString();
    expect(wrapper.find('[data-test="budget-reset"]').text()).toBe(expectedReset);
    expect(wrapper.find('[data-test="budget-reset"]').text()).not.toContain('2026-11-24T16:00:00Z');
    // 近 30 天表：两行 + UTC 日桶说明
    const rows = wrapper.findAll('[data-test="usage-row"]');
    expect(rows).toHaveLength(2);
    expect(rows[0].text()).toContain('2026-11-22');
    expect(rows[0].text()).toContain('150');
    expect(wrapper.find('[data-test="daily-budget"]').text()).toContain('按 UTC 日分桶，与额度周期无关');
    // 额度回显：GET budget 的 budget_usd 进输入框
    expect((wrapper.find('[data-test="budget-input"]').element as HTMLInputElement).value).toBe('5');
  });

  it('spend_scope=lifetime（无额度）⇒ 已用标签为「累计已用（未设额度）」，不是「本周期已用」', async () => {
    const { wrapper } = await mountQuota((url, init) => {
      if (String(url).includes('/llm/budget') && !init?.method) {
        return jsonResponse(200, { quota: { budget_usd: null, budget_period: null, max_budget: null, budget_duration: null, budget_reset_at: null, spend: 0.084178176, remaining: null, spend_scope: 'lifetime' } });
      }
      return undefined;
    });
    expect(wrapper.find('[data-test="budget-state"]').text()).toContain('累计已用（未设额度）');
    expect(wrapper.find('[data-test="budget-state"]').text()).not.toContain('本周期已用');
    expect(wrapper.find('[data-test="budget-spend"]').text()).toBe('0.084178');   // 显示层截到 6 位小数
  });

  it('保存发出正确 body {budget_usd:number, budget_period}；保存成功后回显', async () => {
    const { wrapper, fetchFn } = await mountQuota((url, init) => {
      if (String(url).includes('/llm/budget') && init?.method === 'PUT') {
        return jsonResponse(200, { quota: { budget_usd: 10, budget_period: '1mo', max_budget: 10, budget_duration: '1mo', budget_reset_at: '2026-11-24T16:00:00Z', spend: 0, remaining: 10, spend_scope: 'period' } });
      }
      return undefined;
    });
    await wrapper.find('[data-test="budget-input"]').setValue('10');
    await wrapper.find('[data-test="budget-period"]').setValue('1mo');
    await wrapper.find('[data-test="budget-save"]').trigger('click');
    await flushPromises();
    const puts = quotaPuts(fetchFn);
    expect(puts).toHaveLength(1);
    expect(JSON.parse(String(puts[0][1]?.body))).toEqual({ budget_usd: 10, budget_period: '1mo' });
    expect(wrapper.find('[data-test="budget-msg"]').text()).toBe('额度已保存');
    // 回显：PUT 响应的 quota.budget_usd=10 回填输入框与剩余
    expect((wrapper.find('[data-test="budget-input"]').element as HTMLInputElement).value).toBe('10');
    expect(wrapper.find('[data-test="budget-remaining"]').text()).toBe('10.00');   // 至少 2 位小数
  });

  it('输入框留空 → 保存发 {budget_usd:null}（清空 = 不限，period 一并清空不发送）', async () => {
    const { wrapper, fetchFn } = await mountQuota((url, init) => {
      if (String(url).includes('/llm/budget') && init?.method === 'PUT') {
        return jsonResponse(200, { quota: { budget_usd: null, budget_period: null, max_budget: null, budget_duration: null, budget_reset_at: null, spend: 0, remaining: null, spend_scope: 'lifetime' } });
      }
      return undefined;
    });
    await wrapper.find('[data-test="budget-input"]').setValue('');
    await wrapper.find('[data-test="budget-save"]').trigger('click');
    await flushPromises();
    const puts = quotaPuts(fetchFn);
    expect(JSON.parse(String(puts[0][1]?.body))).toEqual({ budget_usd: null });
    // 清空后 remaining = null ⇒ 显示「不限」
    expect(wrapper.find('[data-test="budget-remaining"]').text()).toBe('不限');
  });

  it('金额显示：浮点噪声截到 6 位小数、大数至少 2 位；用量表花费同口径', async () => {
    const noisy = {
      quota: {
        budget_usd: 0.5, budget_period: '1mo', max_budget: 0.5, budget_duration: '1mo',
        budget_reset_at: '2026-11-30T16:00:00Z', spend: 0.08440703999999999, remaining: 0.41559296, spend_scope: 'period',
      },
    };
    const { wrapper } = await mountQuota((url, init) => (
      url === '/api/admin/fdes/alice/llm/budget' && !init?.method ? jsonResponse(200, noisy) : undefined
    ));
    expect(wrapper.find('[data-test="budget-spend"]').text()).toBe('0.084407');
    expect(wrapper.find('[data-test="budget-remaining"]').text()).toBe('0.415593');
    // 用量表花费同口径（2 → 2.00、1.5 → 1.50）
    const rows = wrapper.findAll('[data-test="usage-row"]');
    expect(rows[0].text()).toContain('2.00');
    expect(rows[1].text()).toContain('1.50');
  });

  it('未定价警告：已选模型 pricing_configured=false 时出现', async () => {
    const { wrapper } = await mountQuota(undefined, quotaProviders(false));
    expect(wrapper.find('[data-test="unpriced-warning"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="unpriced-warning"]').text()).toContain('未定价');
  });

  it('未定价警告：已选模型都定价（undefined/true）时不出现', async () => {
    const { wrapper } = await mountQuota(undefined, quotaProviders(true));
    expect(wrapper.find('[data-test="unpriced-warning"]').exists()).toBe(false);
    // 默认 PROVIDERS（无 pricing_configured 字段 = 未知）也不告警（只报 === false）
    const dflt = await mountQuota();
    expect(dflt.wrapper.find('[data-test="unpriced-warning"]').exists()).toBe(false);
  });

  it('quota GET 500 ⇒ 显式报错（budget-load-error）：不渲染 budget-state/budget-spend、不伪造 0、不出现「不限」；写控件仍可用', async () => {
    const { wrapper } = await mountQuota((url, init) => {
      if (url === '/api/admin/fdes/alice/llm/budget' && !init?.method) {
        return jsonResponse(500, { error: { code: 'server_error', message: 'gateway down' } });
      }
      return undefined;
    });
    expect(wrapper.find('[data-test="budget-load-error"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="budget-load-error"]').text()).toContain('无法读取额度');
    expect(wrapper.find('[data-test="budget-state"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="budget-spend"]').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('不限');
    // 读失败不影响写：保存按钮与输入框照旧可用
    expect(wrapper.find('[data-test="budget-input"]').exists()).toBe(true);
    const saveBtn = wrapper.find('[data-test="budget-save"]').element as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(false);
  });

  it('usage GET 500 ⇒ 显式报错（usage-load-error）：不显示「暂无用量数据」；额度区不受牵连', async () => {
    const { wrapper } = await mountQuota((url, init) => {
      if (url.startsWith('/api/admin/fdes/alice/llm/usage') && !init?.method) {
        return jsonResponse(500, { error: { code: 'server_error', message: 'gateway down' } });
      }
      return undefined;
    });
    expect(wrapper.find('[data-test="usage-load-error"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="usage-load-error"]').text()).toContain('无法读取用量');
    expect(wrapper.text()).not.toContain('暂无用量');
    expect(wrapper.find('[data-test="usage-table"]').exists()).toBe(false);
    // 两个读互相独立：用量读失败不影响额度区正常渲染
    expect(wrapper.find('[data-test="budget-load-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="budget-spend"]').text()).toBe('1.25');
  });

  it('quota GET 404（无 active binding）⇒ 静默降级：既不报错也不渲染额度区', async () => {
    // 真实无绑定态：config 无 api_key ⇒ 额度区整块隐藏；budget/usage 404 也不报错。
    const { wrapper } = await mountQuota((url, init) => {
      if (url === '/api/admin/fdes/alice/llm' && !init?.method) {
        return jsonResponse(200, { config: { provider_id: 'p1', api_key: null }, active_run: false });
      }
      if ((url === '/api/admin/fdes/alice/llm/budget' || url.startsWith('/api/admin/fdes/alice/llm/usage')) && !init?.method) {
        return jsonResponse(404, { error: { code: 'not_found', message: 'no active binding' } });
      }
      return undefined;
    });
    expect(wrapper.find('[data-test="daily-budget"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="budget-load-error"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="usage-load-error"]').exists()).toBe(false);

    // 更强守卫：即便额度区可见（有 api_key），budget 404（not_found）也不得置 budgetLoadErr ⇒ 静默降级。
    const vis = await mountQuota((url, init) => {
      if (url === '/api/admin/fdes/alice/llm/budget' && !init?.method) {
        return jsonResponse(404, { error: { code: 'not_found', message: 'no active binding' } });
      }
      return undefined;
    });
    expect(vis.wrapper.find('[data-test="budget-load-error"]').exists()).toBe(false);
    expect(vis.wrapper.find('[data-test="budget-state"]').exists()).toBe(true);
  });

  // issue #800：修「未设额度却显示每月」的误导默认。
  it('未设额度（budget_period=null）⇒ 周期下拉选中空串且出现「未设置」选项（不再伪装成每月）', async () => {
    const { wrapper } = await mountQuota((url, init) => {
      if (String(url).includes('/llm/budget') && !init?.method) {
        return jsonResponse(200, { quota: { budget_usd: null, budget_period: null, max_budget: null, budget_duration: null, budget_reset_at: null, spend: 1, remaining: null, spend_scope: 'lifetime' } });
      }
      return undefined;
    });
    const sel = wrapper.find('[data-test="budget-period"]').element as HTMLSelectElement;
    expect(sel.value).toBe('');
    const optTexts = wrapper.find('[data-test="budget-period"]').findAll('option').map((o) => o.text());
    expect(optTexts).toEqual(['未设置', '每月', '每日']);
  });

  it('设了 1mo 时下拉仍显示「每月」（回显 budget_period=1mo）', async () => {
    const { wrapper } = await mountQuota(); // QUOTA.budget_period='1mo'
    const sel = wrapper.find('[data-test="budget-period"]').element as HTMLSelectElement;
    expect(sel.value).toBe('1mo');
  });

  // issue #800：保存额度后必须重拉 bulk 端点，否则用户列表那一格的「周期」停在旧标签。
  it('保存额度成功后重拉一次 key-usage（列表那一列跟着变，不等重进页面）', async () => {
    const { wrapper, fetchFn } = await mountQuota((url, init) => {
      if (String(url).includes('/llm/budget') && init?.method === 'PUT') {
        return jsonResponse(200, { quota: { budget_usd: 1, budget_period: '1d', max_budget: 1, budget_duration: '1d', budget_reset_at: '2026-11-27T00:00:00+08:00', spend: 0.3, remaining: 0.7, spend_scope: 'period' } });
      }
      return undefined;
    });
    await wrapper.find('[data-test="budget-input"]').setValue('1');
    await wrapper.find('[data-test="budget-period"]').setValue('1d');
    await wrapper.find('[data-test="budget-save"]').trigger('click');
    await flushPromises();
    const usageCalls = fetchFn.mock.calls.filter(([u]) => String(u) === '/api/admin/llm/key-usage');
    expect(usageCalls.length).toBeGreaterThanOrEqual(1);
    expect(quotaPuts(fetchFn)).toHaveLength(1);
  });

  // 评审 SHOULD-3：读额度失败时也不得把「猜的默认值」当现状举着（初值与失败分支都必须是空）。
  it('读额度失败（5xx）⇒ 周期下拉仍是空（未设置），不得回落到「每月」', async () => {
    const { wrapper } = await mountQuota((url, init) => {
      if (String(url).includes('/llm/budget') && !init?.method) {
        return jsonResponse(502, { error: { code: 'llm_gateway_error', message: '网关不可达' } });
      }
      return undefined;
    });
    const sel = wrapper.find('[data-test="budget-period"]').element as HTMLSelectElement;
    expect(sel.value).toBe('');
  });

  it('保存时周期为空 ⇒ body 不带 budget_period（后端缺省按每月兜）；有金额+周期未设置时出现提示行', async () => {
    const { wrapper, fetchFn } = await mountQuota((url, init) => {
      if (String(url).includes('/llm/budget') && init?.method === 'PUT') {
        return jsonResponse(200, { quota: { budget_usd: 3, budget_period: '1mo', max_budget: 3, budget_duration: '1mo', budget_reset_at: '2026-12-01T00:00:00Z', spend: 0, remaining: 3, spend_scope: 'period' } });
      }
      return undefined;
    });
    await wrapper.find('[data-test="budget-input"]').setValue('3');
    await wrapper.find('[data-test="budget-period"]').setValue('');   // 选「未设置」
    expect(wrapper.find('[data-test="budget-period-hint"]').exists()).toBe(true); // 有金额 + 未设置
    await wrapper.find('[data-test="budget-save"]').trigger('click');
    await flushPromises();
    const puts = quotaPuts(fetchFn);
    expect(puts).toHaveLength(1);
    expect(JSON.parse(String(puts[0][1]?.body))).toEqual({ budget_usd: 3 }); // 无 budget_period
  });
});

// ── #1091 修复轮（切片 3，评审第 5 条）：三个下拉的候选项必须「恰好等于」单源表推出的集合─────
// 上面那些既有用例钉的是「vision 模型应该出现」；本例钉的是「除此之外一个都不许多、一个都不许少」。
// 期望集合当场由 `@shared/llm-slots` 推（本文件不写第二份类型白名单），所以「import 了单源但
// 判据仍写死类型字面量」这种漂移会当场红。不用 w.emitted()，只看 DOM。
const ALL_TYPE_MODELS: LlmModel[] = [
  { id: 'at-text', provider_id: 'p1', model_id: 'pk-at-text', model_name: 'n-text', name: 'N Text', type: 'text', tool_calling: true, context_window: null, enabled: true },
  { id: 'at-emb', provider_id: 'p1', model_id: 'pk-at-emb', model_name: 'n-emb', name: 'N Emb', type: 'embedding', tool_calling: true, context_window: null, enabled: true },
  { id: 'at-vis', provider_id: 'p1', model_id: 'pk-at-vis', model_name: 'n-vis', name: 'N Vis', type: 'vision', tool_calling: true, context_window: null, enabled: true },
  { id: 'at-rerank', provider_id: 'p1', model_id: 'pk-at-rerank', model_name: 'n-rerank', name: 'N Rerank', type: 'rerank', tool_calling: true, context_window: null, enabled: true },
  { id: 'at-tts', provider_id: 'p1', model_id: 'pk-at-tts', model_name: 'n-tts', name: 'N Tts', type: 'audio-tts', tool_calling: true, context_window: null, enabled: true },
  { id: 'at-stt', provider_id: 'p1', model_id: 'pk-at-stt', model_name: 'n-stt', name: 'N Stt', type: 'audio-stt', tool_calling: true, context_window: null, enabled: true },
  { id: 'at-img', provider_id: 'p1', model_id: 'pk-at-img', model_name: 'n-img', name: 'N Img', type: 'image-gen', tool_calling: true, context_window: null, enabled: true },
  // 类型在主槽那一行里，但不支持工具调用 → 只能被 tool_calling 这条筛掉，不能靠类型字面量。
  { id: 'at-text-no-tc', provider_id: 'p1', model_id: 'pk-at-no-tc', model_name: 'n-no-tc', name: 'N NoTc', type: 'text', tool_calling: false, context_window: null, enabled: true },
] as LlmModel[];

const ALL_TYPE_PROVIDERS = [
  { id: 'p1', name: 'alltypes', base_url: 'https://alltypes.example.com/v1', models: ALL_TYPE_MODELS },
] as LlmProvider[];

type PaneWrapper = Awaited<ReturnType<typeof mountPane>>['wrapper'];

/** 下拉里的候选主键（排除「（不配置）」那个空值 option）。 */
const optionIds = (wrapper: PaneWrapper, selector: string) => wrapper
  .find(selector)
  .findAll('option')
  .map((option) => option.attributes('value'))
  .filter((value) => value !== undefined && value !== '');

/** 期望集合：启用中 && 类型在该槽那一行 && （主槽）支持工具调用 —— 全部从单源表推。 */
const expectedIdsFor = (slot: keyof typeof SLOT_MODEL_TYPES) => ALL_TYPE_MODELS
  .filter((model) => model.enabled === true
    && SLOT_MODEL_TYPES[slot].includes(model.type)
    && (slot !== 'main' || model.tool_calling === true))
  .map((model) => model.id);

describe('UserLlmPane · 三个下拉与单源表逐项对齐（#1091 切片 3）', () => {
  it('挂上覆盖全部网关类型的 provider 后，三个下拉的候选项恰好等于表推出的集合', async () => {
    const { wrapper } = await mountPane(undefined, FDE_USER, [], ALL_TYPE_PROVIDERS);

    expect(optionIds(wrapper, '[data-test="main-model"]').sort()).toEqual(expectedIdsFor('main').sort());
    expect(optionIds(wrapper, '[data-test="embedding-model"]').sort()).toEqual(expectedIdsFor('embedding').sort());
    expect(optionIds(wrapper, '[data-test="vision-model"]').sort()).toEqual(expectedIdsFor('vision').sort());

    // 防自证：表推出来的集合不能是空的（否则上面的对比退化成「两边都空」）。
    expect(expectedIdsFor('main').length).toBeGreaterThan(0);
    expect(expectedIdsFor('embedding').length).toBeGreaterThan(0);
    expect(expectedIdsFor('vision').length).toBeGreaterThan(0);
    // 夹具完整性：必须真的挂上了所有网关类型，否则「恰好等于」只是小集合的巧合。
    expect(new Set(ALL_TYPE_MODELS.map((model) => model.type)).size).toBe(7);
  });
});

// ── #1091 二轮评审：专用槽的**回填**路径也要真的被走到（旧夹具 vision=null，那条循环没被 vision 跑过）──
describe('UserLlmPane · 三个槽位的回填按单源谓词解析（#1091 二轮）', () => {
  it('config 三个槽位都配了模型时，三个下拉各自回填到该槽位那一行里的模型', async () => {
    const cfgAll = {
      config: {
        ...GET_CONFIG.config,
        main: { model_id: 'pk-at-text', name: 'N Text', type: 'text' },
        embedding: { model_id: 'pk-at-emb', name: 'N Emb', type: 'embedding' },
        vision: { model_id: 'pk-at-vis', name: 'N Vis', type: 'vision' },
      },
      active_run: false,
    };
    const { wrapper } = await mountPane(
      (url, init) => (url === '/api/admin/fdes/alice/llm' && !init?.method ? jsonResponse(200, cfgAll) : undefined),
      FDE_USER,
      [],
      ALL_TYPE_PROVIDERS,
    );
    const valueOf = (selector: string) => (wrapper.find(selector).element as HTMLSelectElement).value;

    expect(valueOf('[data-test="main-model"]')).toBe('at-text');
    expect(valueOf('[data-test="embedding-model"]')).toBe('at-emb');
    // 本轮新增的重点是这一条：把循环里误写成 `slotAcceptsType('main', m.type)`（槽位拿错）之类
    // 的漂移当场抓红。⚠ 它**不能**区分 `m.type === slot`（两个专用槽上与谓词今天等价），
    // 那种等价写法的回归由闸的第 4 条（禁消费点出现任何 `.type` 比较）负责。
    expect(valueOf('[data-test="vision-model"]')).toBe('at-vis');
  });

  it('配进专用槽的类型不在那一行里时不回填（钉住循环用的是**该槽**那一行，不是主槽那一行）', async () => {
    // 上一那条分不出「循环里把槽位写成 'main'」：主槽那一行也含 vision，所以 at-vis 照样能回填。
    // 本例把「主槽行里有、专用槽行里没有」的类型配进专用槽：误用主槽判据就会错填，这里当场红。
    // （它仍然分不出 `m.type === slot`——两个专用槽上与谓词今天等价，那类回归由闸的第 4 条负责。）
    const cfgMismatch = {
      config: {
        ...GET_CONFIG.config,
        main: { model_id: 'pk-at-text', name: 'N Text', type: 'text' },
        embedding: { model_id: 'pk-at-vis', name: 'N Vis', type: 'vision' },
        vision: { model_id: 'pk-at-text', name: 'N Text', type: 'text' },
      },
      active_run: false,
    };
    const { wrapper } = await mountPane(
      (url, init) => (url === '/api/admin/fdes/alice/llm' && !init?.method ? jsonResponse(200, cfgMismatch) : undefined),
      FDE_USER,
      [],
      ALL_TYPE_PROVIDERS,
    );
    const valueOf = (selector: string) => (wrapper.find(selector).element as HTMLSelectElement).value;

    expect(valueOf('[data-test="main-model"]')).toBe('at-text');
    expect(valueOf('[data-test="embedding-model"]')).toBe('');
    expect(valueOf('[data-test="vision-model"]')).toBe('');
  });
});

// ── issue #1174：定价不全（后端 available=false）的模型不可选，存量绑定要告警 ──────────────
describe('UserLlmPane · 定价不全的模型不进下拉（#1174）', () => {
  const MIXED_PROVIDERS = [
    {
      id: 'p1', name: 'openai', base_url: 'https://api.openai.com/v1',
      models: [
        // 四价不全（GET_CONFIG 里正是它被绑着）：存量可跑，但不再可选
        { id: 'm1', provider_id: 'p1', model_id: 'pk-m1', model_name: 'gpt-4o', name: 'GPT-4o', type: 'text', tool_calling: true, context_window: 128000, enabled: true, pricing_configured: true, cache_pricing_configured: false, available: false },
        { id: 'm3', provider_id: 'p1', model_id: 'pk-m3', model_name: 'claude-x', name: 'Claude X', type: 'text', tool_calling: true, context_window: null, enabled: true, pricing_configured: true, cache_pricing_configured: true, available: true },
      ],
    },
  ] as LlmProvider[];

  it('仅被 LiteLLM blocked（available=false 但四价齐全）的存量绑定不触发定价告警', async () => {
    const BLOCKED_PROVIDERS = [
      {
        id: 'p1', name: 'openai', base_url: 'https://api.openai.com/v1',
        // GET_CONFIG 的主模型正是它：blocked ⇒ available=false，但定价四项齐全 ⇒ 不该报「定价不全」
        models: [
          { id: 'm1', provider_id: 'p1', model_id: 'pk-m1', model_name: 'gpt-4o', name: 'GPT-4o', type: 'text', tool_calling: true, context_window: 128000, enabled: false, pricing_configured: true, cache_pricing_configured: true, available: false },
        ],
      },
    ] as LlmProvider[];
    const { wrapper } = await mountPane(undefined, FDE_USER, [], BLOCKED_PROVIDERS);
    expect(wrapper.find('[data-test="unpriced-warning"]').exists()).toBe(false);
  });

  it('available=false 不在主模型下拉里；存量绑定指向它时面板告警', async () => {
    const { wrapper } = await mountPane(undefined, FDE_USER, [], MIXED_PROVIDERS);
    expect(optionIds(wrapper, '[data-test="main-model"]')).toEqual(['m3']);
    // 存量绑定仍指向定价不全的模型 ⇒ 必须告警，否则「下次保存会被拒」在界面上看不出来
    expect(wrapper.find('[data-test="unpriced-warning"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="unpriced-warning"]').text()).toContain('定价不全');
  });
});
