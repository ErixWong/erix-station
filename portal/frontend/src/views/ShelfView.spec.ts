// 应用书架单测（issue #1244 切片 4，`ShelfView.vue`；设计 §4.1 / §6 / §13 切片 4）。
//
// 装配照 `MarketView.spec.ts`：直接挂视图 + 真实 i18n 单例 + 按 URL 分派的 fetch 桩（不发真请求）；
// 本页读 auth store 判 owner，所以补 pinia（照 `WorkbenchView.spec.ts` 的 `auth.user = ...` 直塞写法）。
// 红线（AGENTS §4）：**不用 `w.emitted()`**，全部判据走 DOM 与请求桩。
//
// 用例编号就是交付报告里引用的编号：
//   ① 按 kind 分组：playground / idea / project 三组各就各位，组序固定，组内互不串
//   ② caption 在 icon 下：显示名原文（中文/英文/大小写/空格）渲染在 icon 的**下方**（DOM 顺序判据）
//   ③ owner：详情面板出「进入对话」（writable 入口）；点击 = 跳工作台带 `?app=<id>`，**零多余请求**
//   ④ 非 owner：只读详情，`shelf-enter` **不存在**（不是禁用），给中性只读说明
//   ⑤ 归档不进架：`status=archived` 的行不出卡片；整批都是归档 ⇒ 空态
//   ⑥ 空态：空列表给空态文案（不是空白页）
//   ⑦ 错误态：500 信封的服务端 message 原样上屏（role=alert）
//   ⑧ 细节钉：加载恰好一次 GET；不认识的值不猜（未知 kind 不进架）；initializing 在详情标注；
//      自定义 icon 按字形渲染
//   ⑨ 双语成对：`shelf.*` 叶子键两边一致，zh 真中文、en 真英文
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createRouter, createWebHashHistory, type Router } from 'vue-router';
import ShelfView from './ShelfView.vue';
import { i18n, setLocale } from '../i18n';
import { zhCN } from '../i18n/locales/zh-CN';
import { en } from '../i18n/locales/en';
import { APPLICATIONS_PATH } from '../api/applications';
import { useAuthStore, type AuthUser } from '../stores/auth';

const CJK = /[\u4e00-\u9fff]/;

// ── fetch 桩（照 MarketView.spec 的分派写法）──────────────────────────────────
interface Recorded { url: string; method: string }

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function stubFetch(listResponse: Response): Recorded[] {
  const calls: Recorded[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ url, method });
    if (url === APPLICATIONS_PATH && method === 'GET') return listResponse;
    throw new Error(`fetch 桩没有处理 ${method} ${url}`);
  }));
  return calls;
}

// ── 夹具 ─────────────────────────────────────────────────────────────────────
const ME = 'u-mine';
const ME_USER = {
  id: ME, login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice', auth_source: 'local',
} as AuthUser;

/** 我的 playground：自定义 icon + 混合大小写/空格/中文的显示名（② 的判据素材）。 */
const MINE_PLAYGROUND = {
  id: 'app_play0000000000001', display_name: 'My 应用 Demo A', icon: '🧪',
  kind: 'playground', status: 'active', owner_user_id: ME,
  summary: '试验用目录', updated_at: '2026-01-05T00:00:00Z',
};
/** 我的 idea（无 icon ⇒ kind 回退图标；带仓库绑定 ⇒ 详情仓库段）。 */
const MINE_IDEA = {
  id: 'app_idea0000000000002', display_name: 'Idea One',
  kind: 'idea', status: 'active', owner_user_id: ME,
  repo_host: 'git.test', repo_org: 'acme', repo_name: 'one', repo_branch: 'main',
};
/** 别人的 project ⇒ 非 owner（④ 的素材）。 */
const OTHER_PROJECT = {
  id: 'app_proj0000000000003', display_name: 'Project B 二',
  kind: 'project', status: 'active', owner_user_id: 'u-other', owner_login: 'bob',
};
/** 已归档：书架上不许出现（⑤）。 */
const ARCHIVED = {
  id: 'app_arch0000000000004', display_name: 'Archived C',
  kind: 'project', status: 'archived', owner_user_id: ME,
};

const ALL_APPS = [MINE_PLAYGROUND, MINE_IDEA, OTHER_PROJECT, ARCHIVED];

// ── 装配 ─────────────────────────────────────────────────────────────────────
/** 与 router.ts 同用 hash 历史（MarketView.spec 的理由：memory 历史下 router-link 的 href 形态不同）。 */
function makeRouter(): Router {
  return createRouter({
    history: createWebHashHistory(),
    routes: [
      { path: '/', name: 'workbench', component: { template: '<div />' } },
      { path: '/shelf', name: 'shelf', component: ShelfView },
    ],
  });
}

async function mountShelf(
  listResponse: Response,
  user: AuthUser | null = ME_USER,
): Promise<{ wrapper: VueWrapper; calls: Recorded[]; router: Router }> {
  const calls = stubFetch(listResponse);
  const pinia = createPinia();
  setActivePinia(pinia);
  const auth = useAuthStore();
  auth.user = user;
  const router = makeRouter();
  const wrapper = mount(ShelfView, { global: { plugins: [pinia, router, i18n] } });
  await flushPromises();
  return { wrapper, calls, router };
}

const exists = (w: VueWrapper, testId: string): boolean => w.find(`[data-test="${testId}"]`).exists();

async function select(w: VueWrapper, id: string): Promise<void> {
  await w.get(`[data-test="shelf-card-${id}"]`).trigger('click');
}

beforeEach(() => {
  localStorage.clear();
  setLocale('zh-CN');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('① 按 kind 分组', () => {
  it('三种 kind 各自成组，卡片只出现在自己的组里，组序 playground → idea → project', async () => {
    const { wrapper } = await mountShelf(json(200, { applications: ALL_APPS }));
    const html = wrapper.html();
    expect(exists(wrapper, 'shelf-group-playground')).toBe(true);
    expect(exists(wrapper, 'shelf-group-idea')).toBe(true);
    expect(exists(wrapper, 'shelf-group-project')).toBe(true);
    expect(html.indexOf('shelf-group-playground'))
      .toBeLessThan(html.indexOf('shelf-group-idea'));
    expect(html.indexOf('shelf-group-idea'))
      .toBeLessThan(html.indexOf('shelf-group-project'));

    const playground = wrapper.get('[data-test="shelf-group-playground"]');
    expect(playground.find(`[data-test="shelf-card-${MINE_PLAYGROUND.id}"]`).exists()).toBe(true);
    expect(playground.find(`[data-test="shelf-card-${MINE_IDEA.id}"]`).exists()).toBe(false);

    const project = wrapper.get('[data-test="shelf-group-project"]');
    expect(project.find(`[data-test="shelf-card-${OTHER_PROJECT.id}"]`).exists()).toBe(true);
    expect(project.find(`[data-test="shelf-card-${MINE_PLAYGROUND.id}"]`).exists()).toBe(false);
  });

  it('分组头是 i18n 文案（zh 具体字面期望）', async () => {
    const { wrapper } = await mountShelf(json(200, { applications: ALL_APPS }));
    expect(wrapper.get('[data-test="shelf-group-playground"]').text()).toContain('试验场（playground）');
    expect(wrapper.get('[data-test="shelf-group-idea"]').text()).toContain('想法（idea）');
    expect(wrapper.get('[data-test="shelf-group-project"]').text()).toContain('项目（project）');
  });
});

describe('② caption 在 icon 下方', () => {
  it('显示名原文（中文/英文/大小写/空格）渲染，且 DOM 顺序在 icon 之后', async () => {
    const { wrapper } = await mountShelf(json(200, { applications: ALL_APPS }));
    const caption = wrapper.get(`[data-test="shelf-caption-${MINE_PLAYGROUND.id}"]`).text();
    // 原文：不 lower、不截语义、不裁空格。
    expect(caption).toBe('My 应用 Demo A');
    const cardHtml = wrapper.get(`[data-test="shelf-card-${MINE_PLAYGROUND.id}"]`).html();
    expect(cardHtml.indexOf(`shelf-icon-${MINE_PLAYGROUND.id}`))
      .toBeLessThan(cardHtml.indexOf(`shelf-caption-${MINE_PLAYGROUND.id}`));
  });

  it('自定义 icon 按字形渲染；没给 icon 回退 kind 的站内 SVG（⑧ 同族判据）', async () => {
    const { wrapper } = await mountShelf(json(200, { applications: ALL_APPS }));
    expect(wrapper.get(`[data-test="shelf-icon-${MINE_PLAYGROUND.id}"]`).text()).toBe('🧪');
    // MINE_IDEA 没有 icon ⇒ 卡片里是 AppIcon 的 svg（data-icon 按 kind 回退）。
    const ideaCard = wrapper.get(`[data-test="shelf-card-${MINE_IDEA.id}"]`);
    expect(ideaCard.find('[data-test="app-icon"]').exists()).toBe(true);
    expect(ideaCard.get('[data-test="app-icon"]').attributes('data-icon')).toBe('bulb');
  });
});

describe('③ owner 的 writable 入口', () => {
  it('选中自己的应用 ⇒ 详情面板出「进入对话」（具体字面）', async () => {
    const { wrapper } = await mountShelf(json(200, { applications: ALL_APPS }));
    expect(exists(wrapper, 'shelf-enter')).toBe(false); // 未选中 ⇒ 只有占位
    expect(exists(wrapper, 'shelf-detail-placeholder')).toBe(true);
    await select(wrapper, MINE_PLAYGROUND.id);
    expect(wrapper.get('[data-test="shelf-detail-name"]').text()).toBe('My 应用 Demo A');
    expect(wrapper.get('[data-test="shelf-enter"]').text()).toBe('进入对话');
  });

  it('点「进入对话」= 跳工作台并带 app=<id>；除列表外零请求（不抢跑建会话）', async () => {
    const { wrapper, calls, router } = await mountShelf(json(200, { applications: ALL_APPS }));
    await select(wrapper, MINE_PLAYGROUND.id);
    await wrapper.get('[data-test="shelf-enter"]').trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.name).toBe('workbench');
    expect(router.currentRoute.value.query.app).toBe(MINE_PLAYGROUND.id);
    expect(calls.filter((c) => c.url === APPLICATIONS_PATH && c.method === 'GET')).toHaveLength(1);
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
  });

  it('详情面板渲染 owner 名/仓库/更新时间（下发什么显什么）', async () => {
    const { wrapper } = await mountShelf(json(200, { applications: ALL_APPS }));
    await select(wrapper, MINE_IDEA.id);
    expect(wrapper.get('[data-test="shelf-detail-repo"]').text()).toBe('acme/one');
    await select(wrapper, OTHER_PROJECT.id);
    expect(wrapper.get('[data-test="shelf-detail-owner"]').text()).toBe('bob');
    // 缺 updated_at ⇒ 「—」而不是空（不编值）。
    expect(wrapper.get('[data-test="shelf-detail-updated"]').text()).toBe('—');
  });

  it('initializing 的应用在详情标注初始化中（⑧）', async () => {
    const initializing = { ...MINE_PLAYGROUND, id: 'app_init0000000000005', status: 'initializing' };
    const { wrapper } = await mountShelf(json(200, { applications: [initializing] }));
    await select(wrapper, initializing.id);
    expect(wrapper.get('[data-test="shelf-detail-initializing"]').text()).toContain('初始化中');
  });
});

describe('④ 非 owner 只读', () => {
  it("别人的应用：'进入对话' 整段不渲染（不是禁用），只读说明在屏", async () => {
    const { wrapper } = await mountShelf(json(200, { applications: ALL_APPS }));
    await select(wrapper, OTHER_PROJECT.id);
    expect(exists(wrapper, 'shelf-enter')).toBe(false);
    expect(exists(wrapper, 'shelf-readonly-hint')).toBe(true);
    expect(wrapper.get('[data-test="shelf-readonly-hint"]').text())
      .toBe('只读详情：你不是这个应用的属主。');
  });
});

describe('⑤ 归档不进架 / ⑥ 空态', () => {
  it('archived 的行不出卡片（组里也没有、整页也没有）', async () => {
    const { wrapper } = await mountShelf(json(200, { applications: ALL_APPS }));
    expect(exists(wrapper, `shelf-card-${ARCHIVED.id}`)).toBe(false);
    expect(wrapper.html()).not.toContain('Archived C');
    expect(wrapper.html()).not.toContain(ARCHIVED.id);
  });

  it('整批都是归档 ⇒ 与空列表同样进空态', async () => {
    const { wrapper } = await mountShelf(json(200, { applications: [ARCHIVED] }));
    expect(exists(wrapper, 'shelf-empty')).toBe(true);
    expect(exists(wrapper, 'shelf-group-project')).toBe(false);
  });

  it('空列表给空态文案（不是空白页），且不渲染分组与详情栏', async () => {
    const { wrapper } = await mountShelf(json(200, { applications: [] }));
    expect(exists(wrapper, 'shelf-empty')).toBe(true);
    expect(wrapper.get('[data-test="shelf-empty"]').text()).toBe('书架还是空的：还没有已注册的应用。');
    expect(exists(wrapper, 'shelf-detail-placeholder')).toBe(false);
  });
});

describe('⑦ 错误态', () => {
  it('500 信封：服务端 message 原样上屏（role=alert），分组不渲染', async () => {
    const { wrapper } = await mountShelf(json(500, { error: { code: 'db_down', message: '数据库不可用' } }));
    expect(exists(wrapper, 'shelf-load-error')).toBe(true);
    expect(wrapper.get('[data-test="shelf-load-error"]').text()).toContain('数据库不可用');
    expect(exists(wrapper, 'shelf-group-playground')).toBe(false);
    expect(exists(wrapper, 'shelf-empty')).toBe(false); // 错误 ≠ 空（两态不互相冒充）
  });
});

describe('⑧ 请求与不认识的值', () => {
  it('挂载恰好发一次 GET /api/applications', async () => {
    const { calls } = await mountShelf(json(200, { applications: ALL_APPS }));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({ url: APPLICATIONS_PATH, method: 'GET' });
  });

  it('未知 kind 的行不进架（不认识的值不猜，没有它的分组）', async () => {
    const weird = { id: 'app_weir0000000000006', display_name: 'Weird', kind: 'widget', owner_user_id: ME };
    const { wrapper } = await mountShelf(json(200, { applications: [weird] }));
    expect(exists(wrapper, `shelf-card-${weird.id}`)).toBe(false);
    expect(exists(wrapper, 'shelf-empty')).toBe(true);
  });
});

describe('⑨ shelf.* 双语成对', () => {
  it('叶子键集合两边一致，zh 真中文、en 真英文', () => {
    const leaves = (value: unknown, prefix = ''): string[] =>
      value !== null && typeof value === 'object'
        ? Object.entries(value as Record<string, unknown>).flatMap(([k, c]) => leaves(c, prefix ? `${prefix}.${k}` : k))
        : [prefix];
    const read = (root: object, path: string): string => path.split('.').reduce<unknown>(
      (node, seg) => (node as Record<string, unknown>)[seg], root,
    ) as string;
    const zhKeys = leaves(zhCN.shelf, 'shelf').sort();
    const enKeys = leaves(en.shelf, 'shelf').sort();
    expect(enKeys).toEqual(zhKeys);
    expect(zhKeys.length).toBeGreaterThanOrEqual(14);
    for (const path of zhKeys) {
      expect(read(zhCN, path), path).toMatch(CJK);
      expect(read(en, path), path).not.toMatch(CJK);
    }
  });
});
