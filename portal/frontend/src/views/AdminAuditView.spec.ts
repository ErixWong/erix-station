// issue #964 审计日志只读分页面（views/AdminAuditView.vue）的前端单测。
// 装配风格照 AdminAboutView.spec.ts：真实 i18n 单例 + App + createAppRouter(memory) + 按 URL 分派的 fetch 桩。
//
// 工单要求三格：① 正常渲染（**字面量**断言动作/目标/时间格式化）② 空态 ③ 展开 details。
// 另加两条高价值：④ 错误态走 admin.errorPrefix 口径、⑤「加载更多」走后端 keyset（不满页时按钮隐藏）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory } from 'vue-router';
import App from '../App.vue';
import { createAppRouter } from '../router';
import { useSiteStore } from '../stores/site';
import { i18n, setLocale } from '../i18n';

const AUDIT_PATH = '/api/admin/audit';
const AUDIT_ACTIONS_PATH = '/api/admin/audit/actions';
const ADMIN_USER = {
  id: 'u0', login: 'root', display_name: 'Root', role: 'admin', fde_name: null, auth_source: 'local',
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function defaultHandler(url: string): Response | undefined {
  if (url === '/api/me') return jsonResponse(200, { user: ADMIN_USER });
  if (url === '/api/admin/users' || url.startsWith('/api/admin/users?')) return jsonResponse(200, { items: [] });
  if (url === '/api/admin/git-hosts') return jsonResponse(200, { items: [] });
  if (url === '/api/admin/llm/providers') return jsonResponse(200, { items: [] });
  if (url === AUDIT_ACTIONS_PATH) return jsonResponse(200, []);
  return undefined;
}

type Handler = (url: string, init?: RequestInit) => Response | undefined | Promise<Response | undefined>;

/** 挂到 /admin/users（管理员默认页），随后导航到审计页。 */
/** 两面严格隔离后 admin UI 只在管理台 host 渲染：测试假装地址栏与站点都指向管理台。 */
const ADMIN_ORIGIN = 'https://admin.test';

async function mountAndOpenAudit(handler: Handler) {
  const pinia = createPinia();
  setActivePinia(pinia);
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return (await handler(url, init)) ?? defaultHandler(url)
      ?? jsonResponse(404, { error: { code: 'not_found', message: 'not found' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  useSiteStore().info = { adminBaseUrl: ADMIN_ORIGIN };
  const router = createAppRouter(createMemoryHistory(), { currentOrigin: () => ADMIN_ORIGIN });

  await router.push('/admin/users');
  await router.isReady();
  const wrapper = mount(App, { global: { plugins: [pinia, router, i18n] }, attachTo: document.body });
  await flushPromises();
  await router.push('/admin/audit');
  await flushPromises();
  return { wrapper, fetchMock, router };
}

function auditCalls(fetchMock: ReturnType<typeof vi.fn>) {
  // ⚠ `/api/admin/audit/actions` 与 `/api/admin/audit` 共享前缀：只数列表分页请求，不把 actions 混进来。
  return fetchMock.mock.calls.filter(
    ([url]) => String(url).startsWith(AUDIT_PATH) && !String(url).startsWith(AUDIT_ACTIONS_PATH),
  );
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

const PAGE = {
  items: [
    {
      id: '42', at: '2026-01-02T03:04:05.000Z', actor: 'alice',
      action: 'admin.user_created', target: 'user:alice', details: { role: 'fde' },
    },
    {
      id: '41', at: '2026-01-02T02:00:00.000Z', actor: null,
      action: 'internal.mcp_hub_call', target: 'fde:eric', details: { slug: 'x', tool: 'echo', outcome: 'ok' },
    },
  ],
  next_before: null,
};

// registry 投影 fixture：admin.user_created 被映射（labelKey 指向一个真存在的 i18n 键 + fields 指定顺序）。
const ACTIONS_FIXTURE = [
  {
    action: 'admin.user_created', labelKey: 'audit.action.admin.llm_model_blocked', severity: 'normal',
    fields: ['role', 'extra'],
  },
];

describe('① 正常渲染：时间格式化 / 动作 / 目标 / 操作者（字面量断言）', () => {
  it('三行各列显示后端原值；时间被格式化成 `YYYY-MM-DD HH:mm:ss`（UTC，不依赖运行器时区）', async () => {
    const { wrapper, fetchMock } = await mountAndOpenAudit(
      (url) => (url.startsWith(AUDIT_PATH) ? jsonResponse(200, PAGE) : undefined),
    );
    expect(wrapper.find('[data-test="admin-audit"]').exists()).toBe(true);
    // 恰好一次初始加载（挂载即拉一页）
    expect(auditCalls(fetchMock)).toHaveLength(1);
    expect(auditCalls(fetchMock)[0][1]?.method ?? 'GET').toBe('GET');

    const rows = wrapper.findAll('[data-test="audit-row"]');
    expect(rows).toHaveLength(2);

    const r0 = rows[0];
    expect(r0.get('[data-test="audit-cell-time"]').text()).toBe('2026-01-02 03:04:05');
    expect(r0.get('[data-test="audit-cell-action"]').text()).toBe('admin.user_created');
    expect(r0.get('[data-test="audit-cell-target"]').text()).toBe('user:alice');
    expect(r0.get('[data-test="audit-cell-actor"]').text()).toBe('alice');

    // 无 actor 的行回落显示占位符，而不是空串/undefined
    expect(rows[1].get('[data-test="audit-cell-actor"]').text()).toBe('—');
    expect(rows[1].get('[data-test="audit-cell-action"]').text()).toBe('internal.mcp_hub_call');

    // 不满页（next_before=null）⇒ 「加载更多」隐藏
    expect(wrapper.find('[data-test="audit-load-more"]').exists()).toBe(false);
    // 有数据时不显示空态
    expect(wrapper.find('[data-test="audit-empty"]').exists()).toBe(false);
  });

  it('动作下拉改选 ⇒ 服务端发请求（URL 带 action），不再是客户端筛已加载行', async () => {
    const { wrapper, fetchMock } = await mountAndOpenAudit((url) => {
      if (url.startsWith(AUDIT_ACTIONS_PATH)) return jsonResponse(200, ACTIONS_FIXTURE);
      if (url.startsWith(AUDIT_PATH)) return jsonResponse(200, PAGE);
      return undefined;
    });
    // 下拉选项来自 /actions（fixture 里的动作）；选中后 change 立即重拉（服务端筛）
    await wrapper.get('[data-test="audit-filter-action"]').setValue('admin.user_created');
    await flushPromises();
    const qs = lastAuditQuery(fetchMock);
    expect(qs.get('action')).toBe('admin.user_created');
  });
});

describe('⑧ 筛选全走服务端（#986 片 B）：actor/target 入 URL、改筛选清游标', () => {
  it('actor / target 输入 ⇒ 带 action/actor/target 的服务端请求；输入 debounce 300ms', async () => {
    vi.useFakeTimers();
    const { wrapper, fetchMock } = await mountAndOpenAudit((url) => {
      if (url.startsWith(AUDIT_PATH)) return jsonResponse(200, PAGE);
      return undefined;
    });
    await wrapper.get('[data-test="audit-filter-actor"]').setValue('alice');
    await wrapper.get('[data-test="audit-filter-target"]').setValue('user:');
    // debounce：未到 300ms 不发
    const before = auditCalls(fetchMock).length;
    await vi.advanceTimersByTimeAsync(299);
    expect(auditCalls(fetchMock).length).toBe(before);
    await vi.advanceTimersByTimeAsync(2);
    const qs = lastAuditQuery(fetchMock);
    expect(auditCalls(fetchMock).length).toBeGreaterThan(before);
    expect(qs.get('actor')).toBe('alice');
    expect(qs.get('target')).toBe('user:');
    expect(qs.has('before')).toBe(false);
    vi.useRealTimers();
  });

  it('改任一项筛选 ⇒ 清游标、从第一页重拉（上一满页的 before 不再带上）', async () => {
    const fullPage = {
      items: [{ id: '9', at: '2026-01-02T00:00:00.000Z', actor: 'a', action: 'admin.a', target: 't', details: {} }],
      next_before: '9',
    };
    const { wrapper, fetchMock } = await mountAndOpenAudit((url) => {
      if (url.startsWith(AUDIT_PATH)) return jsonResponse(200, fullPage);
      return undefined;
    });
    // 满页 ⇒ next_before 非空（加载更多可见）
    expect(wrapper.find('[data-test="audit-load-more"]').exists()).toBe(true);
    // 改筛选 ⇒ 重拉不带旧游标
    await wrapper.get('[data-test="audit-filter-actor"]').setValue('bob');
    await new Promise((r) => setTimeout(r, 320));
    await flushPromises();
    const qs = lastAuditQuery(fetchMock);
    expect(qs.has('before')).toBe(false);
    expect(qs.get('actor')).toBe('bob');
  });

  // 评审 `cp-26120106` 必修 2：debounce 的 300ms 窗口里，旧请求与旧游标必须**立即**作废。
  // 下面两条分别钉住两条串味路径（旧游标被拼进新筛选 / 旧响应晚到覆盖新结果）。
  it('输入 ⇒ 立刻点「加载更多」：窗口内旧游标已作废（按钮消失、不会请求旧页），列表只来自新筛选', async () => {
    vi.useFakeTimers();
    const oldFirst = { id: '9', at: '2026-01-02T00:00:00.000Z', actor: 'a', action: 'old.first', target: 't', details: {} };
    const oldPage2 = { id: '8', at: '2026-01-01T00:00:00.000Z', actor: 'a', action: 'old.page2', target: 't', details: {} };
    const fresh = { id: '5', at: '2026-01-02T06:00:00.000Z', actor: 'carol', action: 'fresh.only', target: 't', details: {} };
    const { wrapper, fetchMock } = await mountAndOpenAudit((url) => {
      if (!url.startsWith(AUDIT_PATH)) return undefined;
      const qs = new URL(url, 'http://x').searchParams;
      // 旧游标 9 被拼进任何请求都当作「旧数据集的第二页」返回，一旦出现在列表里就能被发现
      if (qs.get('before') === '9') return jsonResponse(200, { items: [oldPage2], next_before: null });
      if (qs.get('actor') === 'carol') return jsonResponse(200, { items: [fresh], next_before: null });
      return jsonResponse(200, { items: [oldFirst], next_before: '9' });
    });
    expect(wrapper.find('[data-test="audit-load-more"]').exists()).toBe(true);

    await wrapper.get('[data-test="audit-filter-actor"]').setValue('carol');
    // 不等 debounce：旧游标已作废 ⇒ 按钮消失、列表已清空并置 loading
    expect(wrapper.find('[data-test="audit-load-more"]').exists()).toBe(false);
    expect(wrapper.findAll('[data-test="audit-row"]')).toHaveLength(0);
    expect(wrapper.find('[data-test="audit-loading"]').exists()).toBe(true);

    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    const qs = lastAuditQuery(fetchMock);
    expect(qs.get('actor')).toBe('carol');
    expect(qs.has('before')).toBe(false);
    // 旧游标绝不允许被拼进新筛选的请求（任何一条分页请求都不能带 before=9）
    expect(auditCalls(fetchMock).some((c) => String(c[0]).includes('before=9'))).toBe(false);
    expect(wrapper.findAll('[data-test="audit-cell-action"]').map((c) => c.text())).toEqual(['fresh.only']);
    vi.useRealTimers();
  });

  it('输入 ⇒ 在飞的旧筛选响应晚到：不得覆盖新结果，也不得把旧 next_before 落地', async () => {
    vi.useFakeTimers();
    const pending: Array<(r: Response) => void> = [];
    const initial = { id: '9', at: '2026-01-02T00:00:00.000Z', actor: 'a', action: 'init', target: 't', details: {} };
    const stale = { id: '7', at: '2026-01-02T01:00:00.000Z', actor: 'b', action: 'stale.b', target: 't', details: {} };
    const fresh = { id: '6', at: '2026-01-02T02:00:00.000Z', actor: 'bo', action: 'fresh.bo', target: 't', details: {} };
    const { wrapper } = await mountAndOpenAudit((url) => {
      if (!url.startsWith(AUDIT_PATH)) return undefined;
      const actor = new URL(url, 'http://x').searchParams.get('actor');
      // actor=b 这条挂起（模拟慢响应）；actor=bo 这条立即返回
      if (actor === 'b') return new Promise<Response>((resolve) => { pending.push(resolve); });
      if (actor === 'bo') return jsonResponse(200, { items: [fresh], next_before: null });
      return jsonResponse(200, { items: [initial], next_before: '9' });
    });

    // ① 输入 `b` ⇒ debounce 后发出 R1（挂起，还在飞）
    await wrapper.get('[data-test="audit-filter-actor"]').setValue('b');
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(pending).toHaveLength(1);

    // ② 再输入一个字符 ⇒ 旧结果/旧游标**当场**作废（列表已空、按钮已消失）
    await wrapper.get('[data-test="audit-filter-actor"]').setValue('bo');
    expect(wrapper.findAll('[data-test="audit-row"]')).toHaveLength(0);
    expect(wrapper.find('[data-test="audit-load-more"]').exists()).toBe(false);

    // ③ 旧筛选 R1 在 **debounce 窗口内**返回（新请求还没发出 ⇒ 仅靠 `load()` 里的序号保护顶不住）
    pending[0](jsonResponse(200, { items: [stale], next_before: '7' }));
    await flushPromises();
    // 旧响应的行不得写进来（窗口内落地也算旧）
    expect(wrapper.findAll('[data-test="audit-cell-action"]').map((c) => c.text())).toEqual([]);
    // 旧响应的 next_before 不得落地（否则会把旧数据集游标带进新筛选）
    expect(wrapper.find('[data-test="audit-load-more"]').exists()).toBe(false);

    // ④ debounce 到点 ⇒ 新筛选结果落地
    await vi.advanceTimersByTimeAsync(300);
    await flushPromises();
    expect(wrapper.findAll('[data-test="audit-cell-action"]').map((c) => c.text())).toEqual(['fresh.bo']);
    expect(wrapper.find('[data-test="audit-load-more"]').exists()).toBe(false);
    vi.useRealTimers();
  });
});

describe('② 空态：无数据时显示「暂无」，不伪装成错误', () => {
  it('items 为空 ⇒ audit-empty 可见、无数据行、无错误', async () => {
    const { wrapper } = await mountAndOpenAudit(
      (url) => (url.startsWith(AUDIT_PATH) ? jsonResponse(200, { items: [], next_before: null }) : undefined),
    );
    expect(wrapper.findAll('[data-test="audit-row"]')).toHaveLength(0);
    const empty = wrapper.find('[data-test="audit-empty"]');
    expect(empty.exists()).toBe(true);
    expect(empty.text()).toContain('暂无');
    expect(wrapper.find('[data-test="audit-error"]').exists()).toBe(false);
  });
});

describe('③ 展开 details：按 registry fields 成 key-value 小表', () => {
  it('默认不展开；点第一行出现 key-value 行，内含 details 的键与值', async () => {
    const { wrapper } = await mountAndOpenAudit(
      (url) => (url.startsWith(AUDIT_PATH) ? jsonResponse(200, PAGE) : undefined),
    );
    expect(wrapper.find('[data-test="audit-details"]').exists()).toBe(false);
    await wrapper.findAll('[data-test="audit-row"]')[0].trigger('click');
    expect(wrapper.find('[data-test="audit-details"]').exists()).toBe(true);
    const keys = wrapper.findAll('[data-test="audit-detail-key"]').map((c) => c.text());
    const vals = wrapper.findAll('[data-test="audit-detail-val"]').map((c) => c.text());
    expect(keys).toEqual(['role']);
    expect(vals).toEqual(['fde']);
  });
});

describe('④ 错误态：admin.errorPrefix + 服务端 message 原文', () => {
  it('后端 500 ⇒ 一行 .syserr，前缀「错误：」+ 原文 message', async () => {
    const { wrapper } = await mountAndOpenAudit(
      (url) => (url.startsWith(AUDIT_PATH)
        ? jsonResponse(500, { error: { code: 'internal', message: 'db down' } })
        : undefined),
    );
    const err = wrapper.get('[data-test="audit-error"]');
    expect(err.classes()).toContain('syserr');
    expect(err.text()).toBe('错误：db down');
    // 错误态不伪装成空态
    expect(wrapper.find('[data-test="audit-empty"]').exists()).toBe(false);
  });
});

describe('⑤「加载更多」：走后端 keyset，不满页时隐藏', () => {
  it('满页(next_before 非空) ⇒ 显示按钮，点击带 before 再拉一页并追加', async () => {
    const page1 = {
      items: [{ id: '9', at: '2026-01-02T00:00:00.000Z', actor: 'a', action: 'admin.a', target: 't', details: {} }],
      next_before: '9',
    };
    const page2 = {
      items: [{ id: '8', at: '2026-01-01T00:00:00.000Z', actor: 'b', action: 'admin.b', target: 'u', details: {} }],
      next_before: null,
    };
    const { wrapper, fetchMock } = await mountAndOpenAudit((url) => {
      if (!url.startsWith(AUDIT_PATH)) return undefined;
      // 第二页（带 before）返回 page2，否则返回 page1
      return url.includes('before=') ? jsonResponse(200, page2) : jsonResponse(200, page1);
    });
    // 满页 ⇒ 加载更多可见
    const more = wrapper.get('[data-test="audit-load-more"]');
    expect(wrapper.findAll('[data-test="audit-row"]')).toHaveLength(1);

    await more.trigger('click');
    await flushPromises();

    // 第二趟请求必须带 before 游标
    const calls = auditCalls(fetchMock);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(String(calls[1][0])).toContain('before=9');
    // 追加而非替换：现在两行
    expect(wrapper.findAll('[data-test="audit-row"]')).toHaveLength(2);
    // 第二页不满 ⇒ 按钮消失
    expect(wrapper.find('[data-test="audit-load-more"]').exists()).toBe(false);
  });
});

/** 最后一次审计请求的 query（供时间区间用例断言）。 */
function lastAuditQuery(fetchMock: ReturnType<typeof vi.fn>): URLSearchParams {
  const calls = auditCalls(fetchMock);
  return new URL(String(calls[calls.length - 1][0]), 'http://x').searchParams;
}

describe('⑦ 时间区间（#946 ④）：服务端过滤、清游标从第一页重拉', () => {
  it('时间区间 ⇒ 服务端过滤：from/to 以 ISO 发出，且清掉游标从第一页重拉', async () => {
    const { wrapper, fetchMock } = await mountAndOpenAudit((url) => {
      if (url.startsWith(AUDIT_PATH)) return jsonResponse(200, { items: PAGE.items, next_before: '41' });
      return undefined;
    });
    // 首屏不带时间参数
    expect(auditCalls(fetchMock)[0][0]).not.toContain('from=');

    const from = wrapper.get('[data-test="audit-from"]');
    await from.setValue('2026-01-02T03:04');
    await from.trigger('change');
    await flushPromises();
    let qs = lastAuditQuery(fetchMock);
    expect(qs.get('from')).toBe(new Date('2026-01-02T03:04').toISOString());
    expect(qs.get('to')).toBeNull();
    expect(qs.has('before')).toBe(false);

    const to = wrapper.get('[data-test="audit-to"]');
    await to.setValue('2026-01-03T00:00');
    await to.trigger('change');
    await flushPromises();
    qs = lastAuditQuery(fetchMock);
    expect(qs.get('from')).toBe(new Date('2026-01-02T03:04').toISOString());
    expect(qs.get('to')).toBe(new Date('2026-01-03T00:00').toISOString());
    expect(qs.has('before')).toBe(false);
    // 表格仍然渲染（时间过滤不破坏渲染）
    expect(wrapper.findAll('[data-test="audit-row"]').length).toBe(PAGE.items.length);
  });

  it('连续改区间 ⇒ 先发的旧请求晚到时不得覆盖新结果（乱序响应）', async () => {
    // 首屏立即返回；带 from/to 的两条区间请求挂起，由本格控制完成顺序。
    const pending: Array<(r: Response) => void> = [];
    const { wrapper } = await mountAndOpenAudit((url) => {
      if (!url.startsWith(AUDIT_PATH)) return undefined;
      if (url.includes('from=') || url.includes('to=')) {
        return new Promise<Response>((resolve) => { pending.push(resolve); });
      }
      return jsonResponse(200, { items: PAGE.items, next_before: '41' });
    });

    // `setValue` 对 `datetime-local` 会同时触发 input（v-model）与 change（本组件的重拉），
    // 所以这里**不要**再补一次 `trigger('change')`——那会多发一次请求。
    const from = wrapper.get('[data-test="audit-from"]');
    await from.setValue('2026-01-02T03:04');
    await flushPromises();
    const to = wrapper.get('[data-test="audit-to"]');
    await to.setValue('2026-01-03T00:00');
    await flushPromises();
    expect(pending.length).toBe(2);

    const stale = {
      id: '7', at: '2026-01-02T03:04:05.000Z', actor: null,
      action: 'stale.action', target: '', details: {},
    };
    const fresh = {
      id: '8', at: '2026-01-03T00:00:00.000Z', actor: null,
      action: 'fresh.action', target: '', details: {},
    };
    // 新请求（结束时间那条）先落地，旧请求（起始时间那条）后落地
    pending[1](jsonResponse(200, { items: [fresh], next_before: null }));
    await flushPromises();
    pending[0](jsonResponse(200, { items: [stale], next_before: '7' }));
    await flushPromises();

    const actions = wrapper.findAll('[data-test="audit-cell-action"]').map((c) => c.text());
    expect(actions).toEqual(['fresh.action']);
    // 旧响应的 next_before 也不许落地（否则「加载更多」会把旧区间的游标带进新区间）
    expect(wrapper.find('[data-test="audit-load-more"]').exists()).toBe(false);
  });
});

describe('⑨ 动作列：registry label + 次要原动作名 + 无映射回落（不报错、不吞行）', () => {
  it('有映射：主显示 t(labelKey)、次要小字保留原动作名；无映射：回落原动作名且无次要行', async () => {
    const { wrapper } = await mountAndOpenAudit((url) => {
      if (url.startsWith(AUDIT_ACTIONS_PATH)) return jsonResponse(200, ACTIONS_FIXTURE);
      if (url.startsWith(AUDIT_PATH)) return jsonResponse(200, PAGE);
      return undefined;
    });
    const rows = wrapper.findAll('[data-test="audit-row"]');
    // 第一行 admin.user_created 在 fixture 里 → 主显示 zh 文案，副行原动作名
    expect(rows[0].get('[data-test="audit-action-label"]').text()).toBe('封禁 LLM 模型');
    expect(rows[0].get('[data-test="audit-action-raw"]').text()).toBe('admin.user_created');
    // 第二行 internal.mcp_hub_call 不在 registry → 回落原动作名、无副行
    expect(rows[1].get('[data-test="audit-action-label"]').text()).toBe('internal.mcp_hub_call');
    expect(rows[1].find('[data-test="audit-action-raw"]').exists()).toBe(false);
  });

  it('回填后有 labelKey 但**无对应 i18n 文案**：主显示回落原动作名（不显成键名）、无控制台告警、下拉也回落', async () => {
    // 片 C 回填 registry 后大量动作有 labelKey（`audit.action.*`）但 i18n 尚无文案。
    // 旧写法 `t(labelKey)` 会把键名当值显示并刷告警；新写法先 `te()` 判存在性。
    // `admin.mail_test_sent` 的 labelKey 在 locales 里**不存在**（只登记了旧 17 条）。
    const fixture = [{
      action: 'admin.mail_test_sent', labelKey: 'audit.action.admin.mail_test_sent', severity: 'normal', fields: ['to', 'at'],
    }];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = {
      items: [{ id: '7', at: '2026-01-02T03:04:05.000Z', actor: 'admin', action: 'admin.mail_test_sent', target: 'mail_settings', details: {} }],
      next_before: null,
    };
    const { wrapper } = await mountAndOpenAudit((url) => {
      if (url.startsWith(AUDIT_ACTIONS_PATH)) return jsonResponse(200, fixture);
      if (url.startsWith(AUDIT_PATH)) return jsonResponse(200, page);
      return undefined;
    });
    const row = wrapper.get('[data-test="audit-row"]');
    // 主显示：回落成原动作名，而不是键名 `audit.action.admin.mail_test_sent`
    expect(row.get('[data-test="audit-action-label"]').text()).toBe('admin.mail_test_sent');
    // 下拉选项同样回落原动作名（而不是键名）
    const opt = wrapper.findAll('[data-test="audit-filter-action"] option').find((o) => o.text().includes('mail_test_sent'));
    expect(opt?.text()).toBe('admin.mail_test_sent');
    // 无「缺键」告警（te 判存在性后不调 t ⇒ 不触发 vue-i18n missing 告警）
    expect(warn.mock.calls.some((args) => args.some((a) => String(a).includes('admin.mail_test_sent')))).toBe(false);
    warn.mockRestore();
  });
});

describe('⑩ details 按 fields 顺序渲染、fields 外的键列末尾（不丢信息）', () => {
  it('fields=[role,extra]：先 role 后 extra；未列在 fields 里的键接在末尾', async () => {
    const page = {
      items: [{
        id: '1', at: '2026-01-02T03:04:05.000Z', actor: 'a',
        action: 'admin.user_created', target: 't',
        // 插入顺序 extra→role→other，fields 只声明 role,extra ⇒ 先 role、extra，再 other
        details: { extra: 'X', role: 'fde', other: 'Z' },
      }],
      next_before: null,
    };
    const { wrapper } = await mountAndOpenAudit((url) => {
      if (url.startsWith(AUDIT_ACTIONS_PATH)) return jsonResponse(200, ACTIONS_FIXTURE);
      if (url.startsWith(AUDIT_PATH)) return jsonResponse(200, page);
      return undefined;
    });
    await wrapper.findAll('[data-test="audit-row"]')[0].trigger('click');
    const keys = wrapper.findAll('[data-test="audit-detail-key"]').map((c) => c.text());
    const vals = wrapper.findAll('[data-test="audit-detail-val"]').map((c) => c.text());
    expect(keys).toEqual(['role', 'extra', 'other']);
    expect(vals).toEqual(['fde', 'X', 'Z']);
  });
});

describe('⑪ 导出按钮：走 format=csv（带当前筛选）、不刷新列表', () => {
  it('点击导出 ⇒ window.open 收到带 format=csv 与当前筛选的 URL；不发列表请求', async () => {
    const { wrapper, fetchMock } = await mountAndOpenAudit((url) => {
      if (url.startsWith(AUDIT_PATH)) return jsonResponse(200, PAGE);
      return undefined;
    });
    const openSpy = vi.fn((_url?: string | URL, _target?: string) => ({} as Window));
    window.open = openSpy;
    const callsBefore = auditCalls(fetchMock).length;
    await wrapper.get('[data-test="audit-export"]').trigger('click');
    await flushPromises();
    expect(openSpy).toHaveBeenCalledTimes(1);
    const url = String(openSpy.mock.calls[0][0]);
    expect(url.startsWith(AUDIT_PATH)).toBe(true);
    expect(new URL(url, 'http://x').searchParams.get('format')).toBe('csv');
    // 导出后不刷新列表（没有新的分页请求）
    expect(auditCalls(fetchMock).length).toBe(callsBefore);
  });

  it('window.open 被拦截（返回 null）⇒ 显示导出失败提示', async () => {
    const { wrapper } = await mountAndOpenAudit((url) => {
      if (url.startsWith(AUDIT_PATH)) return jsonResponse(200, PAGE);
      return undefined;
    });
    window.open = vi.fn(() => null);
    expect(wrapper.find('[data-test="audit-export-error"]').exists()).toBe(false);
    await wrapper.get('[data-test="audit-export"]').trigger('click');
    await flushPromises();
    expect(wrapper.find('[data-test="audit-export-error"]').exists()).toBe(true);
  });
});
