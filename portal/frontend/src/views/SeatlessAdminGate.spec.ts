// issue #332：入口拦截的**挂载级**证据（工单 §二.2「拦截之后一条都不该发」）。
// 分工：`lib/workbenchGate.spec.ts` 钉判据算得对，`router.spec.ts` 钉守卫接对了地方，
// **本文件钉后果**：WorkbenchView 整棵子树根本没挂载 ⇒
// `GET /api/applications` + `GET /api/sessions` + `GET /api/me/ports` 三趟一条都不发。
//
// 为什么必须挂 App 而不是 WorkbenchView：`WorkbenchView.spec.ts` / `WorkbenchPreviewPorts.spec.ts`
// 那两类用例是**直接 mount 视图组件**的，全局守卫压根不参与 ⇒ 它们验不到「不挂载」。
// 只有「真路由 + 真守卫 + 挂 App」这一条路径能证明「改写发生在挂载之前」。
// 挂载与否的标记取侧栏根节点（WorkbenchView 挂载时恒在）。
// ⚠ #468 追加 A：原先两条都用 `[data-test="preview-ports-toggle"]`，那条**端口池段已退役** ⇒ 与
// `ForcePasswordChangeView.spec.ts` 同步换标记。这里选 `sidebar-aside` 而不是新折叠条
// `process-watch-toggle`：后者带 `observationsAvailable || listError` 的闸，而本文件的桩把
// /api/me/ports 回成 `{items: []}` ⇒ 折叠条本就不存在，拿它当挂载标记会**假红**（第 ② 类人的对照用例）。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createMemoryHistory } from 'vue-router';
import App from '../App.vue';
import { createAppRouter } from '../router';
import { useAuthStore, type AuthUser } from '../stores/auth';
import { useSiteStore } from '../stores/site';
import { i18n, setLocale } from '../i18n';
import { nextRouteLanding } from '../test-utils/navigation';

// #473 family B：本文件的夹具挂整个 App，历史上用例里 **0 次 unmount** ⇒ 上一例的子树活到下一例。
enableAutoUnmount(afterEach);

/** 第 ③ 类人：`role='admin'` 且 `fde_name` 为 null ⇒ 没有工位。 */
const SEATLESS_ADMIN = {
  id: 'u0', login: 'root', display_name: 'Root', role: 'admin', role_id: 'r-admin', role_name: 'admin', is_admin: true, fde_name: null, auth_source: 'local',
} as AuthUser;
/** 第 ② 类人：`role='admin'` 但 `fde_name` 有值 ⇒ 有工位，该照常挂在工作台里。 */
const ADMIN_WITH_SEAT = {
  ...SEATLESS_ADMIN, id: 'u9', login: 'root2', display_name: 'Root2', fde_name: 'root',
} as AuthUser;
/** 第 ① 类人：普通 FDE。 */
const FDE_USER = {
  id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice', auth_source: 'local',
} as AuthUser;
/** 第 ④ 类人（#648）：`role='fde'` 但 `fde_name` 为 null ⇒ 同样没有工位。 */
const SEATLESS_FDE = {
  id: 'u4', login: 'carol', display_name: 'Carol', role: 'fde', fde_name: null, auth_source: 'local',
} as AuthUser;

const WORKBENCH_MARKER = '[data-test="sidebar-aside"]';
/** 用户面 host（地址栏与 `/api/site` 的 `userBaseUrl` 必须一致，守卫才认得出「这是用户面」）。 */
const USER_ORIGIN = 'http://station.test';
/** 工单 §二.2 点名要省下的那三趟。 */
const WORKBENCH_FETCHES = ['/api/applications', '/api/sessions', '/api/me/ports'];

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** 真路由 + 真守卫 + 挂 App；返回全部被请求过的 URL（顺序即时间序）。 */
async function mountAppAt(initialPath: string, user: AuthUser) {
  const pinia = createPinia();
  setActivePinia(pinia);
  // 两面严格隔离后「用户面无工位 ⇒ 就地登出」只在**确认是用户面**（`userBaseUrl` 的 hostname 命中当前
  // 地址栏）时由守卫 ④ 判定——判不出 host 一律 fail-open（见 `lib/hostGate.ts` 的 `isOnUserHost`）。
  // 所以这里站点与地址栏都假成同一个用户面 host。
  useSiteStore().info = { userBaseUrl: USER_ORIGIN };
  const urls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    urls.push(url);
    // ⚠ `/api/me/ports` 必须以 `/api/me` 之前判（前缀包含关系）。
    if (url.startsWith('/api/me/ports')) return jsonResponse(200, { items: [] });
    if (url.startsWith('/api/me')) return jsonResponse(200, { user });
    if (url.startsWith('/api/applications')) {
      // B-1：`loadApplications` 只收 `owner_user_id === auth.user.id` 的行 ⇒ 桩里的目录必须属于挂载者本人
      return jsonResponse(200, { dirs: [{ name: 'demo', cwd: '~/projects/demo', running_count: 0, queued_count: 0, owner_user_id: user.id }] });
    }
    // 深链的会话详情给 404 ⇒ 走 `resolveRouteSession` 的「静默回退」分支（workbench.ts:747-751）。
    // 给 200 但形状不对会踩到它未 catch 的 `session.cwd`（已另单的产品缺陷，见
    // `ForcePasswordErrors.spec.ts` 顶部那段）——本文件不想掺进与本单无关的 stderr 噪声。
    if (/^\/api\/sessions\//.test(url)) {
      return jsonResponse(404, { error: { code: 'not_found', message: 'not found' } });
    }
    if (url.startsWith('/api/sessions')) return jsonResponse(200, { items: [] });
    // 管理台侧（落在 /admin/users 时 AdminUsersView 会拉自己的列表）：形状对不对不影响本文件的判据，
    // 且 store 的 loadUsers 自己 catch，不会漏成 unhandled rejection。
    return jsonResponse(200, { items: [], users: [] });
  }));
  const auth = useAuthStore();
  auth.user = user;
  auth.ready = true; // 已探测过 ⇒ 守卫不再打 /api/me（本文件只数那三趟，多不多打 /api/me 无关）
  const router = createAppRouter(createMemoryHistory(), { currentOrigin: () => USER_ORIGIN });
  // A 类（夹具级订阅）：导航由**本夹具这一发 push** 触发 ⇒ 必须在 push **之前**订阅，
  // 拿到的就是这一次导航的落地地址（#473 family B：原先用例里用 vi.waitFor 墙钟轮询，默认 1000ms）。
  const landed = nextRouteLanding(router);
  router.push(initialPath);
  await router.isReady();
  const wrapper = mount(App, { global: { plugins: [pinia, router, i18n] } });
  await flushPromises();
  await new Promise((r) => setTimeout(r, 30));
  await flushPromises();
  return { wrapper, router, urls, landed };
}

const countOf = (urls: string[], prefix: string) => urls.filter((u) => u.startsWith(prefix)).length;

beforeEach(() => {
  localStorage.clear();
  setLocale('zh-CN');
  vi.unstubAllGlobals();
});
afterEach(() => vi.unstubAllGlobals());

// #1242：本 describe 下用例经 `mountAppAt` 挂**整个 App**；有工位的那两条会渲染侧栏整棵子树
// （真路由 + 真守卫 + 真组件树，实测冷启动 ~3.4s），吃 vitest 默认 5000ms 墙钟预算；机器满载抢 CPU
// 时这套跑不完 5 秒 ⇒ 判 `Test timed out`，但真判据（数三趟各 ≥1 条）当时并未失败 ⇒ 假红。
// 故在此**单独**抬这一处的墙钟预算。
// 边界（#830 既有裁定，见 `router.spec.ts:5-15`）：① 不在 vite.config.ts 动全局 testTimeout（会遮掉别的文件真挂死）；② 不改回 vi.waitFor
// 墙钟轮询（#473 family B 已裁定订阅式取代轮询，本单只动"给多少预算"不动"等到什么算成"）；
// ③ 不动 isolate/pool/environment 全局池化；④ 不预防性改别的 mount(App) spec（只抬实测撞过线的）。
describe(
  '#332 用户面无工位账号：就地登出、工作台整棵子树不挂载（§二.2 零空请求）',
  { timeout: 20_000 },
  () => {
  it('用户面访问 / ⇒ 登出到 /login，工作台标记不存在，三趟各 0 条', async () => {
    const { wrapper, urls, landed } = await mountAppAt('/', SEATLESS_ADMIN);
    expect(await landed).toBe('/login');
    expect(wrapper.find(WORKBENCH_MARKER).exists()).toBe(false);
    for (const path of WORKBENCH_FETCHES) {
      expect(countOf(urls, path), `${path} 被请求了 ${countOf(urls, path)} 次（应为 0）`).toBe(0);
    }
  });

  it('用户面深链 /session/:id（别人名下的会话）⇒ 同样登出到 /login，三趟各 0 条', async () => {
    const { wrapper, urls, landed } = await mountAppAt('/session/alice-session-1', SEATLESS_ADMIN);
    expect(await landed).toBe('/login');
    expect(wrapper.find(WORKBENCH_MARKER).exists()).toBe(false);
    for (const path of WORKBENCH_FETCHES) {
      expect(countOf(urls, path), `${path} 被请求了 ${countOf(urls, path)} 次（应为 0）`).toBe(0);
    }
  });

  // ↓↓ 反空操作对照：证明上面的「0 条」不是夹具坏了（fetch 桩没接上 / 标记选错也会得到 0）。
  it('对照：第 ② 类人（admin + 有工位）访 / ⇒ 工作台挂载，三趟各 ≥1 条', async () => {
    const { wrapper, urls, landed } = await mountAppAt('/workbench', ADMIN_WITH_SEAT);
    expect(await landed).toBe('/workbench');
    expect(wrapper.find(WORKBENCH_MARKER).exists()).toBe(true);
    for (const path of WORKBENCH_FETCHES) {
      expect(countOf(urls, path), `${path} 一条都没打 ⇒ 对照失效（判据将失去意义）`).toBeGreaterThanOrEqual(1);
    }
  });

  it('对照：FDE 深链 /session/:id ⇒ 工作台照样挂载（本单零回归）', async () => {
    const { wrapper, router, urls } = await mountAppAt('/session/alice-session-1', FDE_USER);
    // 会话详情被测试桩回 404 ⇒ `resolveRouteSession` 的静默回退会把 URL 收回 `/`（既有语义），
    // 所以这里只断言「落在工作台这一侧」（`/` 或 `/session/:id`）+ 真的挂载了，不死盯具体地址。
    await vi.waitFor(() => expect(wrapper.find(WORKBENCH_MARKER).exists()).toBe(true));
    expect(['/', '/workbench', '/session/alice-session-1']).toContain(router.currentRoute.value.path);
    expect(countOf(urls, '/api/me/ports')).toBeGreaterThanOrEqual(1);
  });

  // ---- #648：第 ④ 类人（`role='fde'` 且 `fde_name` 为 null）同样没有工位 ----
  // 他以前能进来，代价是工单点名的那三趟：`/api/applications` ⇒ 500 `internal`（dirs.js:57）、
  // `/api/sessions` ⇒ `validation_failed`（sessions.js:333）。断言形状照抄上面 ③ 类人那三条。
  it('#648 第 ④ 类人（无工位 fde）访 / ⇒ 登出到 /login，工作台不挂载，三趟各 0 条', async () => {
    const { wrapper, urls, landed } = await mountAppAt('/', SEATLESS_FDE);
    expect(await landed).toBe('/login');
    expect(wrapper.find(WORKBENCH_MARKER).exists()).toBe(false);
    for (const path of WORKBENCH_FETCHES) {
      expect(countOf(urls, path), `${path} 被请求了 ${countOf(urls, path)} 次（应为 0）`).toBe(0);
    }
  });

  it('#648 第 ④ 类人深链 /session/:id ⇒ 同样登出到 /login，三趟各 0 条', async () => {
    const { wrapper, urls, landed } = await mountAppAt('/session/carol-session-1', SEATLESS_FDE);
    expect(await landed).toBe('/login');
    expect(wrapper.find(WORKBENCH_MARKER).exists()).toBe(false);
    for (const path of WORKBENCH_FETCHES) {
      expect(countOf(urls, path), `${path} 被请求了 ${countOf(urls, path)} 次（应为 0）`).toBe(0);
    }
  });
});
