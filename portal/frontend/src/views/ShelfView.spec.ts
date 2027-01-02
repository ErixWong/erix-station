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
//   ⑧ 细节钉：加载恰好一次 GET；不认识的值不猜（未知 kind / 未知 status 都不进架，缺键才按 active）；
//      initializing 在详情标注且**不出**「进入对话」（评审 ④）；icon 三选一（预设键走 SVG / emoji 走字形 / 认不出回退 kind，评审 ①）
//   ⑨ 主管页签（切片 6）：下级栏渲染（成员判据 = owner_supervisor_id，评审 B1）+ 只读提问会话 + 服务端 message 透传
//   ⑩ 双语成对：`shelf.*` 叶子键两边一致，zh 真中文、en 真英文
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
      // 书架头部现在挂「审批工作台」入口（切片 5/7）：测试路由表得带这条命名路由，
      // 否则 router-link 解析 `{name:'approvals'}` 直接抛「No match」（夹具补齐，非断言改动）。
      { path: '/approvals', name: 'approvals', component: { template: '<div />' } },
      // 切片 6：只读提问会话建好后跳 `/session/<id>`（与 router.ts 同名路由），故测试路由表也得带它。
      { path: '/session/:id', name: 'session', component: { template: '<div />' } },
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

  it('自定义 icon 按字形渲染；预设键走站内 SVG；没给 icon 回退 kind 的图标（⑧ 同族判据）', async () => {
    const preset = { ...MINE_PLAYGROUND, id: 'app_pres0000000000007', icon: 'flask' };
    const { wrapper } = await mountShelf(json(200, { applications: [...ALL_APPS, preset] }));
    // emoji ⇒ 文本字形（原样下发，不换成图）。
    expect(wrapper.get(`[data-test="shelf-icon-${MINE_PLAYGROUND.id}"]`).text()).toBe('🧪');
    expect(wrapper.get(`[data-test="shelf-card-${MINE_PLAYGROUND.id}"]`).find('[data-test="app-icon"]').exists()).toBe(false);
    // 预设键 ⇒ 走 `AppIcon`，**不许把键名当字形打印**（PR #1377 评审 ①：旧写法卡上写的是 `flask` 这个单词）。
    const presetCard = wrapper.get(`[data-test="shelf-card-${preset.id}"]`);
    expect(presetCard.get('[data-test="app-icon"]').attributes('data-icon')).toBe('flask');
    expect(wrapper.get(`[data-test="shelf-icon-${preset.id}"]`).text()).not.toContain('flask');
    // MINE_IDEA 没有 icon ⇒ 卡片里是 AppIcon 的 svg（data-icon 按 kind 回退）。
    const ideaCard = wrapper.get(`[data-test="shelf-card-${MINE_IDEA.id}"]`);
    expect(ideaCard.find('[data-test="app-icon"]').exists()).toBe(true);
    expect(ideaCard.get('[data-test="app-icon"]').attributes('data-icon')).toBe('bulb');
  });

  it('认不出的 icon（托管图引用 / 未知键名）回退 kind 图标，不打印原文（评审 ①）', async () => {
    const hosted = { ...MINE_IDEA, id: 'app_host0000000000008', icon: 'appicons/ab12cd34.png' };
    const unknown = { ...MINE_IDEA, id: 'app_unkn0000000000009', icon: 'widget' };
    const proto = { ...MINE_IDEA, id: 'app_prot0000000000010', icon: 'constructor' };
    const { wrapper } = await mountShelf(json(200, { applications: [hosted, unknown, proto] }));
    for (const app of [hosted, unknown, proto]) {
      const iconSlot = wrapper.get(`[data-test="shelf-icon-${app.id}"]`);
      // 三种认不出的值 ⇒ 全部回退 idea 的 kind 图标（bulb），且 icon 位不出现原文。
      expect(iconSlot.get('[data-test="app-icon"]').attributes('data-icon'), app.icon).toBe('bulb');
      expect(iconSlot.text(), app.icon).toBe('');
    }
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
    // 仓库行是 `host/org/name` 三段（评审 ③：旧写法只拼了 org/name，丢了 host）。
    expect(wrapper.get('[data-test="shelf-detail-repo"]').text()).toBe('git.test/acme/one');
    await select(wrapper, OTHER_PROJECT.id);
    expect(wrapper.get('[data-test="shelf-detail-owner"]').text()).toBe('bob');
    // 缺 updated_at ⇒ 「—」而不是空（不编值）。
    expect(wrapper.get('[data-test="shelf-detail-updated"]').text()).toBe('—');
  });

  it('仓库缺段就跳段：没 host ⇒ `org/name`；name 为空 ⇒ `host/org`；只剩 branch ⇒ 整段不出', async () => {
    const noHost = { ...MINE_IDEA, id: 'app_nojs0000000000012', repo_host: undefined };
    // `repo_name: ''` 仍是「说了」⇒ 成段，但 name 段收为 null ⇒ 只拼 host/org（不拖一个空尾斜杠）。
    const emptyName = { ...MINE_IDEA, id: 'app_nonm0000000000013', repo_name: '', repo_branch: undefined };
    // 只有 branch 不算「绑定了仓库」（`normalizeApplication` 要求至少有个 repo_name）⇒ 整段不出。
    const onlyBranch = { ...MINE_IDEA, id: 'app_br000000000000014', repo_org: undefined, repo_name: undefined };
    const { wrapper } = await mountShelf(json(200, { applications: [noHost, emptyName, onlyBranch] }));
    await select(wrapper, noHost.id);
    expect(wrapper.get('[data-test="shelf-detail-repo"]').text()).toBe('acme/one');
    await select(wrapper, emptyName.id);
    expect(wrapper.get('[data-test="shelf-detail-repo"]').text()).toBe('git.test/acme');
    await select(wrapper, onlyBranch.id);
    expect(exists(wrapper, 'shelf-detail-repo')).toBe(false);
  });

  it('initializing 的应用在详情标注初始化中（⑧）', async () => {
    const initializing = { ...MINE_PLAYGROUND, id: 'app_init0000000000005', status: 'initializing' };
    const { wrapper } = await mountShelf(json(200, { applications: [initializing] }));
    await select(wrapper, initializing.id);
    expect(wrapper.get('[data-test="shelf-detail-initializing"]').text()).toContain('初始化中');
  });

  it('initializing 的 owner 也不出「进入对话」（文案与入口不矛盾，评审 ④）', async () => {
    const initializing = { ...MINE_PLAYGROUND, id: 'app_init0000000000005', status: 'initializing' };
    const { wrapper } = await mountShelf(json(200, { applications: [initializing] }));
    await select(wrapper, initializing.id);
    // 按钮整段不出（不是 disabled）：点下去只会是一跳不存在的会话。
    expect(exists(wrapper, 'shelf-enter')).toBe(false);
    // 但要说人话：为什么没有入口。
    expect(wrapper.get('[data-test="shelf-enter-unavailable"]').text())
      .toBe('初始化完成后才能进入对话。');
    // 也不拿「你不是属主」的只读说明冒充（他是属主）。
    expect(exists(wrapper, 'shelf-readonly-hint')).toBe(false);
    // 状态文案与上面那句共存且不打架（同一件事只说一遍口径，不互相矛盾）。
    expect(wrapper.get('[data-test="shelf-detail-initializing"]').text()).toContain('初始化中');
  });

  it('就绪（active）的 owner 照旧出「进入对话」：初始化门不改正常路径', async () => {
    const { wrapper } = await mountShelf(json(200, { applications: [MINE_PLAYGROUND] }));
    await select(wrapper, MINE_PLAYGROUND.id);
    expect(wrapper.get('[data-test="shelf-enter"]').text()).toBe('进入对话');
    expect(exists(wrapper, 'shelf-enter-unavailable')).toBe(false);
  });

  it('initializing 且非 owner ⇒ 只给只读说明，不叠加「初始化」那句（两种缺席原因不串）', async () => {
    const initializingOther = {
      ...OTHER_PROJECT, id: 'app_init0000000000011', kind: 'idea', status: 'initializing', owner_user_id: 'u-other',
    };
    const { wrapper } = await mountShelf(json(200, { applications: [initializingOther] }));
    await select(wrapper, initializingOther.id);
    expect(exists(wrapper, 'shelf-enter')).toBe(false);
    expect(exists(wrapper, 'shelf-readonly-hint')).toBe(true);
    expect(exists(wrapper, 'shelf-enter-unavailable')).toBe(false);
  });
});

describe('④ 非 owner 只读', () => {
  it('评审 S5：本人页签选中非 owner 公开件 ⇒ 既无 shelf-enter 也无 shelf-enter-readonly（公开件不给只读会话入口）', async () => {
    const { wrapper } = await mountShelf(json(200, { applications: ALL_APPS }));
    await select(wrapper, OTHER_PROJECT.id);
    expect(exists(wrapper, 'shelf-enter')).toBe(false);
    expect(exists(wrapper, 'shelf-enter-readonly')).toBe(false);
  });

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

  it('未知 status 的行也不进架（与 kind 同一条纪律，评审 ②：旧写法把它洗成 active）', async () => {
    const paused = { ...MINE_PLAYGROUND, id: 'app_paus0000000000015', status: 'paused', display_name: 'Paused D' };
    const legacy = { ...MINE_IDEA, id: 'app_lega0000000000016', display_name: 'Legacy E', status: undefined };
    // 夹具经 `JSON.stringify` 上桩 ⇒ `status: undefined` 在报文里就是**没这个键**（真·旧后端形状），
    // 归一化层那边的缺键行为另在 `api/applications.spec.ts` 用 `Object.hasOwn` 自证过。
    const { wrapper } = await mountShelf(json(200, { applications: [paused, legacy] }));
    expect(exists(wrapper, `shelf-card-${paused.id}`)).toBe(false);
    expect(wrapper.html()).not.toContain('Paused D');
    // 缺键的那条照旧在架上（不退化成「看不见」）。
    expect(exists(wrapper, `shelf-card-${legacy.id}`)).toBe(true);
  });
});

describe('⑨ 主管页签（切片 6，§7：下级视图 + 只读提问会话）', () => {
  /** 最近一次 POST /api/sessions 的请求体（只读入口断言用；由 stubSessions 桩写入；评审 S5：闭包不外泄）。 */
  const lastSessionBody: { value: unknown } = { value: undefined };
  /** 下级的 playground：DTO 带 owner_supervisor_id = 我（评审 B1：与 resolver 同源判据，不再由 kind 反推）。 */
  const SUB_PLAYGROUND = {
    id: 'app_sub00000000000a1', display_name: 'Sub Playground', kind: 'playground', status: 'active',
    owner_user_id: 'u-sub', owner_login: 'carol', owner_supervisor_id: ME,
  };
  /** 同一 lower 的 project：DTO 明说 owner 是我的直属下级 ⇒ 进同一栏。 */
  const SUB_PROJECT = {
    id: 'app_sub00000000000a2', display_name: 'Sub Project', kind: 'project', status: 'active',
    owner_user_id: 'u-sub', owner_login: 'carol', owner_supervisor_id: ME,
  };
  /** 下级的归档件：后端已滤，前端再兑一层（归一化层剔 archived），页签里不许出现。 */
  const SUB_ARCHIVED = {
    id: 'app_sub00000000000a3', display_name: 'Sub Archived', kind: 'idea', status: 'archived',
    owner_user_id: 'u-sub',
  };
  /** 下级的「晋升后」project：playground 已被原地批成 project（列表里再无 playground）⇒ 旧判据下它消失，新判据（owner_supervisor_id）下仍在栏。 */
  const PROMOTED_PROJECT = {
    id: 'app_amb00000000000a4', display_name: 'Promoted Project', kind: 'project', status: 'active',
    owner_user_id: 'u-ambig', owner_login: 'dave', owner_supervisor_id: ME,
  };

  function stubSessions(listResponse: Response, sessionResponse: Response): Recorded[] {
    const calls: Recorded[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ url, method });
      if (url === APPLICATIONS_PATH && method === 'GET') return listResponse;
      if (url === '/api/sessions' && method === 'POST') {
        lastSessionBody.value = init?.body === undefined ? undefined : JSON.parse(String(init.body));
        return sessionResponse;
      }
      throw new Error(`fetch 桩没有处理 ${method} ${url}`);
    }));
    return calls;
  }

  async function mountSub(
    list: unknown[],
    sessionResponse = json(201, { session: { id: 'sess-ro-1' } }),
  ): Promise<{ wrapper: VueWrapper; calls: Recorded[]; router: Router }> {
    const calls = stubSessions(json(200, { applications: list }), sessionResponse);
    const pinia = createPinia();
    setActivePinia(pinia);
    useAuthStore().user = ME_USER;
    const router = makeRouter();
    const wrapper = mount(ShelfView, { global: { plugins: [pinia, router, i18n] } });
    await flushPromises();
    await wrapper.get('[data-test="shelf-tab-sub"]').trigger('click');
    await flushPromises();
    return { wrapper, calls, router };
  }

  it('有下级 ⇒ 每个下级一栏（ownerName 上屏），栏内按 kind 分组；archived 不渲染；公开件（无 owner_supervisor_id）不猜关系', async () => {
    const { wrapper } = await mountSub([MINE_PLAYGROUND, SUB_PLAYGROUND, SUB_PROJECT, SUB_ARCHIVED, PROMOTED_PROJECT, OTHER_PROJECT]);
    const col = wrapper.get('[data-test="shelf-sub-owner-u-sub"]');
    expect(col.text()).toContain('下级：carol');
    expect(col.find(`[data-test="shelf-card-${SUB_PLAYGROUND.id}"]`).exists()).toBe(true);
    expect(col.find(`[data-test="shelf-card-${SUB_PROJECT.id}"]`).exists()).toBe(true);
    expect(col.find('[data-test="shelf-sub-group-u-sub-playground"]').exists()).toBe(true);
    expect(col.find('[data-test="shelf-sub-group-u-sub-project"]').exists()).toBe(true);
    // archived 不渲染（后端已滤 + 归一化层再兑）；栏内也没有本人的应用。
    expect(wrapper.html()).not.toContain('Sub Archived');
    expect(wrapper.find('[data-test="shelf-sub-owner-u-mine"]').exists()).toBe(false);
    // 评审 B1：晋升后的下级（DTO 明说 owner_supervisor_id = 我，列表里已无 playground）仍是下级 ⇒ 渲染
    // （旧断言「不渲染」钉的是缺陷本身）。评审 S5：公开件（无 owner_supervisor_id）不是下级，不猜关系。
    const promoted = wrapper.get('[data-test="shelf-sub-owner-u-ambig"]');
    expect(promoted.text()).toContain('下级：dave');
    expect(promoted.find(`[data-test="shelf-card-${PROMOTED_PROJECT.id}"]`).exists()).toBe(true);
    expect(wrapper.find('[data-test="shelf-sub-owner-u-other"]').exists()).toBe(false);
    // 空态不出（有下级栏）。
    expect(exists(wrapper, 'shelf-sub-empty')).toBe(false);
  });

  it('评审 B1 回归：下级应用已晋升为 idea/project（完全不再有 playground）仍出现在下级页签', async () => {
    const { wrapper } = await mountSub([MINE_PLAYGROUND, PROMOTED_PROJECT]);
    expect(exists(wrapper, 'shelf-sub-owner-u-ambig')).toBe(true);
    expect(exists(wrapper, `shelf-card-${PROMOTED_PROJECT.id}`)).toBe(true);
    expect(exists(wrapper, 'shelf-sub-empty')).toBe(false);
  });

  it('无下级 ⇒ 空态文案（不是空白页）', async () => {
    const { wrapper } = await mountSub([MINE_PLAYGROUND, MINE_IDEA]);
    expect(wrapper.get('[data-test="shelf-sub-empty"]').text())
      .toBe('当前没有直属下级的应用。');
  });

  it('只读入口：下级应用详情出「只读提问会话」；点击 = POST /api/sessions 带 subject_type/subject_id/mode=readonly，成功后跳会话视图；本人应用无此入口', async () => {
    const { wrapper, calls, router } = await mountSub([MINE_PLAYGROUND, SUB_PLAYGROUND]);
    await select(wrapper, SUB_PLAYGROUND.id);
    expect(wrapper.get('[data-test="shelf-enter-readonly"]').text()).toBe('只读提问会话');
    // writable 入口在主管视角的下级应用上整段不出（只属于 owner）。
    expect(exists(wrapper, 'shelf-enter')).toBe(false);
    await wrapper.get('[data-test="shelf-enter-readonly"]').trigger('click');
    await flushPromises();
    expect(calls.filter((c) => c.url === '/api/sessions' && c.method === 'POST')).toHaveLength(1);
    expect(lastSessionBody.value).toEqual({ subject_type: 'application', subject_id: SUB_PLAYGROUND.id, mode: 'readonly' });
    expect(router.currentRoute.value.path).toBe('/session/sess-ro-1');
  });

  it('非主管/未授权腿：403 的服务端 message 原样上屏 role=alert，不导航', async () => {
    const { wrapper, router } = await mountSub(
      [SUB_PLAYGROUND],
      json(403, { error: { code: 'subject_forbidden', message: '无权在该主体上开会话' } }),
    );
    // hash 历史在套件内共享 window.location（前一条用例可能把 hash 停在会话路由）⇒ 断言「点击后路由
    // 没动」用**本用例自己的起点**作基准，而不是硬编码 '/'（那会把套件执行顺序编进断言）。
    const before = router.currentRoute.value.path;
    await select(wrapper, SUB_PLAYGROUND.id);
    await wrapper.get('[data-test="shelf-enter-readonly"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-test="shelf-enter-readonly-error"]').text()).toContain('无权在该主体上开会话');
    expect(router.currentRoute.value.path).toBe(before);
  });

  it('initializing 的下级应用不出只读入口（目录未就绪，resolver 同样拒，不给必败入口）', async () => {
    const { wrapper } = await mountSub([{ ...SUB_PLAYGROUND, status: 'initializing' }]);
    await select(wrapper, SUB_PLAYGROUND.id);
    expect(exists(wrapper, 'shelf-enter-readonly')).toBe(false);
    expect(exists(wrapper, 'shelf-readonly-hint')).toBe(true);
  });
});

describe('⑩ shelf.* 双语成对', () => {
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

// ── ⑪ 扫描磁盘并创建书架（issue #1244 §8.5 一次性切换：空书架冷启动 + 工具条小入口）──
describe('⑪ 扫描磁盘并创建书架（§8.5）', () => {
  const SCAN_BODY = {
    created: [
      { id: 'app_scan0000000000001', display_name: 'Scanned One', kind: 'project', renamed_from: 'one', kind_reason: 'remote_git' },
      { id: 'app_scan0000000000002', display_name: 'Scanned Two', kind: 'playground', renamed_from: 'two', kind_reason: 'no_remote' },
    ],
    skipped: [{ dir: '~/projects/skipme', reason: 'hidden' }],
    errors: [{ dir: '~/projects/broken', code: 'EACCES', message: '磁盘不可读' }],
  };
  const SCANNED_LIST = [
    { id: 'app_scan0000000000001', display_name: 'Scanned One', kind: 'project', status: 'active', owner_user_id: ME },
    { id: 'app_scan0000000000002', display_name: 'Scanned Two', kind: 'playground', status: 'active', owner_user_id: ME },
  ];

  /** GET 书架（第一次 mount、第二次 = 扫描成功后的刷新）+ POST scan（可换回包/延迟释放）。 */
  async function mountScan(opts: {
    initial?: unknown[];
    afterScan?: unknown[];
    scanResponse?: () => Response | Promise<Response>;
  } = {}): Promise<{ wrapper: VueWrapper; calls: Recorded[] }> {
    const initial = opts.initial ?? [];
    const afterScan = opts.afterScan ?? SCANNED_LIST;
    const scanResponse = opts.scanResponse ?? (() => json(200, SCAN_BODY));
    const calls: Recorded[] = [];
    let getList = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      calls.push({ url, method });
      if (url === APPLICATIONS_PATH && method === 'GET') return json(200, { applications: getList++ === 0 ? initial : afterScan });
      if (url === '/api/applications/scan' && method === 'POST') return scanResponse();
      throw new Error(`fetch 桩没有处理 ${method} ${url}`);
    }));
    const pinia = createPinia();
    setActivePinia(pinia);
    useAuthStore().user = ME_USER;
    const router = makeRouter();
    const wrapper = mount(ShelfView, { global: { plugins: [pinia, router, i18n] } });
    await flushPromises();
    return { wrapper, calls };
  }

  const disabled = (w: VueWrapper, testId: string): boolean =>
    (w.get(`[data-test="${testId}"]`).element as HTMLButtonElement).disabled;

  it('空书架 ⇒ 空态引导 + 「扫描磁盘并创建书架」按钮在场（不是空白页，初始可点）', async () => {
    const { wrapper } = await mountScan();
    expect(exists(wrapper, 'shelf-empty')).toBe(true);
    expect(exists(wrapper, 'shelf-empty-guide')).toBe(true);
    expect(wrapper.get('[data-test="shelf-scan-hint"]').text()).toContain('扫描磁盘');
    expect(wrapper.get('[data-test="shelf-scan-cta"]').text()).toContain('扫描磁盘并创建书架');
    expect(disabled(wrapper, 'shelf-scan-cta')).toBe(false);
  });

  it('点击扫描 ⇒ 发出 POST /api/applications/scan；在途 ⇒ 按钮禁用 + loading 态', async () => {
    let release: (r: Response) => void = () => {};
    const { wrapper, calls } = await mountScan({ scanResponse: () => new Promise<Response>((r) => { release = r; }) });
    await wrapper.get('[data-test="shelf-scan-cta"]').trigger('click');
    await flushPromises();
    expect(calls.filter((c) => c.url === '/api/applications/scan' && c.method === 'POST')).toHaveLength(1);
    expect(disabled(wrapper, 'shelf-scan-cta')).toBe(true);
    expect(disabled(wrapper, 'shelf-scan')).toBe(true); // 工具条小入口同步禁用（双击不双发）
    expect(exists(wrapper, 'shelf-scanning')).toBe(true);
    release(json(200, SCAN_BODY));
    await flushPromises();
    // 成功后空态整块退场（新应用进架）⇒ 收摊判据落在恒在的工具条小入口上：解除禁用、loading 消失。
    expect(disabled(wrapper, 'shelf-scan')).toBe(false);
    expect(exists(wrapper, 'shelf-scanning')).toBe(false);
  });

  it('成功 ⇒ 刷新书架（第二次 GET）并展示 created/skipped/errors 摘要；errors 逐条上屏不藏', async () => {
    const { wrapper, calls } = await mountScan();
    await wrapper.get('[data-test="shelf-scan-cta"]').trigger('click');
    await flushPromises();
    expect(calls.filter((c) => c.url === APPLICATIONS_PATH && c.method === 'GET')).toHaveLength(2); // 扫描成功后刷新
    const summary = wrapper.get('[data-test="shelf-scan-result"]').text();
    expect(summary).toContain('新建 2 个');
    expect(summary).toContain('跳过 1 个');
    expect(summary).toContain('错误 1 个');
    // errors 不许藏：逐条（dir + message 原样）上屏，且带 role=alert
    const errs = wrapper.findAll('[data-test="shelf-scan-error-item"]');
    expect(errs).toHaveLength(1);
    expect(errs[0]!.attributes('role')).toBe('alert');
    expect(errs[0]!.text()).toContain('~/projects/broken');
    expect(errs[0]!.text()).toContain('磁盘不可读');
    // 刷新后的新应用真的进架（不是只改了摘要）
    expect(exists(wrapper, 'shelf-card-app_scan0000000000001')).toBe(true);
    expect(exists(wrapper, 'shelf-empty')).toBe(false);
  });

  it('失败 ⇒ 服务端 message 上屏（role=alert），不刷新书架', async () => {
    const { wrapper, calls } = await mountScan({ scanResponse: () => json(500, { error: { code: 'scan_failed', message: '磁盘不可读' } }) });
    await wrapper.get('[data-test="shelf-scan-cta"]').trigger('click');
    await flushPromises();
    expect(exists(wrapper, 'shelf-scan-error')).toBe(true);
    expect(wrapper.get('[data-test="shelf-scan-error"]').attributes('role')).toBe('alert');
    expect(wrapper.get('[data-test="shelf-scan-error"]').text()).toContain('磁盘不可读');
    expect(exists(wrapper, 'shelf-scan-result')).toBe(false);
    expect(calls.filter((c) => c.url === APPLICATIONS_PATH && c.method === 'GET')).toHaveLength(1); // 失败不刷新
  });

  it('评审 N-4：先成功后失败 ⇒ 上一次的摘要与逐条 errors 一起退场（不与新错误同屏）', async () => {
    let n = 0;
    const { wrapper } = await mountScan({
      scanResponse: () => {
        n += 1;
        return n === 1 ? json(200, SCAN_BODY) : json(500, { error: { code: 'scan_failed', message: '扫描第二次炸了' } });
      },
    });
    await wrapper.get('[data-test="shelf-scan-cta"]').trigger('click');
    await flushPromises();
    expect(exists(wrapper, 'shelf-scan-result')).toBe(true); // 前置：第一次的摘要在场
    expect(wrapper.findAll('[data-test="shelf-scan-error-item"]')).toHaveLength(1);

    await wrapper.get('[data-test="shelf-scan"]').trigger('click'); // 工具条小入口再扫一次
    await flushPromises();
    expect(exists(wrapper, 'shelf-scan-error'), '新的失败必须上屏').toBe(true);
    expect(wrapper.get('[data-test="shelf-scan-error"]').text()).toContain('扫描第二次炸了');
    expect(exists(wrapper, 'shelf-scan-result'), '上一次的摘要不得与新错误同屏').toBe(false);
    expect(wrapper.findAll('[data-test="shelf-scan-error-item"]'), '上一次的逐条 errors 也要清').toHaveLength(0);
  });

  it('非空书架 ⇒ 工具条小入口「扫描磁盘」也在场（不只藏在空态）', async () => {
    const { wrapper } = await mountScan({ initial: SCANNED_LIST });
    expect(exists(wrapper, 'shelf-empty-guide')).toBe(false);
    expect(wrapper.get('[data-test="shelf-scan"]').text()).toBe('扫描磁盘');
    expect(disabled(wrapper, 'shelf-scan')).toBe(false);
  });
});
