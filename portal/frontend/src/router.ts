// 路由：hash 模式（createWebHashHistory）——portal 静态服务无 pathname 通配，
// 子路径由 hash 承担（与旧 index.html #/session/<id> 深链同一先例，issue #55 B1）。
import {
  createRouter,
  createWebHashHistory,
  type Router,
  type RouterHistory,
  type RouteRecordRaw,
} from 'vue-router';
import { useAuthStore } from './stores/auth';
import { useSiteStore } from './stores/site';
import { FORCE_PASSWORD_PATH, createRedirectBudget, restrictedNavigationDecision } from './lib/forcePasswordGuard';
// #332/#648 / feat-261202-01：工位判据（用户面：无工位 ⇒ 守卫就地登出）。判据本体在 lib/seat.ts，这里只接线。
import { hasNoSeat } from './lib/seat';
// #450 A2 / feat-261202-01：host 闸（只管管理台 host，同 host 改道）+ 用户面 `/admin*` 回 `/`。判据在 lib/hostGate.ts。
import { hostGateDecision, isAdminPath, isOnAdminHost, isOnUserHost } from './lib/hostGate';
import { setRestrictedSessionListener } from './lib/restrictedSession';

// #255 强制改密屏的路径：唯一真相在 lib/forcePasswordGuard.ts（守卫判据与它同处）。
// 这里原样再导一次，保住既有调用方的 `import { FORCE_PASSWORD_PATH } from './router'` 写法。
export { FORCE_PASSWORD_PATH } from './lib/forcePasswordGuard';

export const routes: RouteRecordRaw[] = [
  { path: '/login', name: 'login', component: () => import('./views/LoginView.vue'), meta: { public: true } },
  // #255 首登强制改密（受限会话唯一出口）。`forcePassword` 不在 meta 上控制（它靠 store 旗标驱动，
  // 而旗标只能在服务端回答上变），这里只给路由一个名字，便于守卫判定与直链。meta.public：不受
  // 「未登录→/login」规则管辖（本屏自己处理无会话情形，见下方守卫）。
  // #255 首登强制改密（受限会话的唯一出口）。本屏的**画面**由 App.vue 的闸门渲染（唯一渲染点），
  // 路由表里这里挂的是一个空壳 ForcePasswordRouteShim——只需要这个地址存在（守卫改写 / 深链 /
  // router.replace 的落点）。不在这里再挂一次本体的理由见那个文件顶部的注释（① 的残余风险）。
  {
    path: FORCE_PASSWORD_PATH,
    name: 'change-password',
    component: () => import('./views/ForcePasswordRouteShim.vue'),
    meta: { public: true },
  },
  // issue #1244 §8.5 一次性切换：书架成为唯一应用入口——`/` 落到书架；工作台迁到 `/workbench`
  //（name 仍是 `workbench`，`{ name: 'workbench' }` 的既有跳转/返回链接逐处沿用；`/session/:id`
  // 深链、admin 路径、`/login` 回跳均不受影响）。
  { path: '/', name: 'home', redirect: { name: 'shelf' } },
  { path: '/workbench', name: 'workbench', component: () => import('./views/WorkbenchView.vue') },
  // issue #1244 切片 4：应用书架（设计 §6）`#/shelf`（登录即可，无 requiresRole）。§8.5 起它同时是 `/` 的落点。
  { path: '/shelf', name: 'shelf', component: () => import('./views/ShelfView.vue') },
  // issue #1244 切片 9：平台级业务看板（设计 §4.3）`#/dashboard`。与 `/` / `/shelf` 同属用户面
  //（登录即可，无 requiresRole）；只读展示公开 idea/project，无排名。
  { path: '/dashboard', name: 'dashboard', component: () => import('./views/DashboardView.vue') },
  // issue #1244 切片 5/7：审批工作台（设计 §4.2「审批属业务面」）`#/approvals`。与 `/`、`/shelf` 同属
  // 业务面登录即可（无 requiresRole：主管批 playground_to_idea 不是管理员专属；发布队列的 admin 判据在
  // 服务端 403，前端只据此控制渲不渲染）。审批不依赖容器：本页不调任何容器侧 API。
  { path: '/approvals', name: 'approvals', component: () => import('./views/ApprovalsView.vue') },
  // issue #595 M1：能力市场用户面（`#/market`）。与 `/` 同属用户面（登录即可，无 requiresRole）。
  // issue #1051：顶栏入口已撤（用户面不再有入口），深链仍可达；页面自带「← 返回工作台」。
  { path: '/market', name: 'market', component: () => import('./views/MarketView.vue') },
  // issue #55 B1 深链迁入路由层：#/session/<id>（hash 模式下与旧版 URL 形态一致，刷新/分享安全）。
  { path: '/session/:id', name: 'session', component: () => import('./views/WorkbenchView.vue') },
  {
    path: '/admin',
    component: () => import('./views/AdminLayout.vue'),
    meta: { requiresRole: 'admin' },
    children: [
      { path: '', redirect: { name: 'admin-users' }, meta: { requiresRole: 'admin' } },
      {
        path: 'users',
        name: 'admin-users',
        component: () => import('./views/AdminUsersView.vue'),
        meta: { requiresRole: 'admin' },
      },
      // issue #727 片 2：「工位内容」（该 FDE 的会话与文件，只读，契约 §4.22）。紧跟 users：
      // 它是「看人」的延伸——users 行上的「会话/文件」链接直接跳到这里（`?fde=<fde_name>`）。
      // 懒加载 + requiresRole 照邻居；请求只在 `AdminSeatContentView` 里发（未选 FDE 一个请求都不发）。
      {
        path: 'seat-content',
        name: 'admin-seat-content',
        component: () => import('./views/AdminSeatContentView.vue'),
        meta: { requiresRole: 'admin' },
      },
      {
        path: 'llm',
        name: 'admin-llm',
        component: () => import('./views/AdminView.vue'),
        meta: { requiresRole: 'admin' },
      },
      {
        path: 'repos',
        name: 'admin-repos',
        component: () => import('./views/AdminReposView.vue'),
        meta: { requiresRole: 'admin' },
      },
      // issue #449 管理台切片：邮件通道配置（§4.12）。照 `admin-repos` 的写法（懒加载 + requiresRole）。
      // 请求只在本视图挂载时发（`AdminMailView` 的 onMounted 是唯一触发点）。
      {
        path: 'mail',
        name: 'admin-mail',
        component: () => import('./views/AdminMailView.vue'),
        meta: { requiresRole: 'admin' },
      },
      // issue #456 M2：证书页（§4.13）。导航顺序：users → llm → repos → mail → **certs** → pool。
      // 请求只在本视图挂载时发（`AdminTlsView` 的 onMounted 是唯一触发点）。
      {
        path: 'tls',
        name: 'admin-tls',
        component: () => import('./views/AdminTlsView.vue'),
        meta: { requiresRole: 'admin' },
      },
      // issue #350：预览号池占用总览（只读）。懒加载组件 + 照邻居写 requiresRole；
      // 请求只在本视图挂载时发（判据①：进管理台不请求，切到这一 tab 才恰好 1 次）。
      // issue #485 片 A：上传上限（§4.15）。导航顺序：users → llm → repos → mail → certs → **upload** → pool。
      // 请求只在本视图挂载时发（`AdminUploadView` 的 onMounted 是唯一触发点）。
      {
        path: 'upload',
        name: 'admin-upload',
        component: () => import('./views/AdminUploadView.vue'),
        meta: { requiresRole: 'admin' },
      },
      // issue #596 片 B：提示词面板（§4.19）。导航顺序：… → certs → upload → **prompts** → pool。
      // 与 upload 相邻的理由同一条：两者都是「改一行而不必重建 station-portal」的平台配置。
      // 请求只在本视图挂载时发（`AdminPromptsView` 的 onMounted 是唯一触发点 ⇒ 判据 F1）。
      {
        path: 'prompts',
        name: 'admin-prompts',
        component: () => import('./views/AdminPromptsView.vue'),
        meta: { requiresRole: 'admin' },
      },
      // issue #677 P2b：运行时设置列表（§4.21）。导航顺序：… → upload → prompts → **runtime** → market。
      // 与 upload / prompts 同族：都是「改一行而不必重建 station-portal」的平台配置。
      // 懒加载 + requiresRole 照邻居；**请求只在视图挂载时发**（`AdminRuntimeSettingsView` 的
      // onMounted 是唯一触发点 ⇒ 进管理台不请求，切到这一 tab 才恰好 1 次）。
      {
        path: 'runtime',
        name: 'admin-runtime',
        component: () => import('./views/AdminRuntimeSettingsView.vue'),
        meta: { requiresRole: 'admin' },
      },
      // issue #595 M2：能力市场发布台（§7 管理面）。导航顺序：… → upload → prompts → **market** → pool。
      // 请求只在本视图挂载时发（`AdminMarketView` 的 onMounted 是唯一触发点）。
      {
        path: 'market',
        name: 'admin-market',
        component: () => import('./views/AdminMarketView.vue'),
        meta: { requiresRole: 'admin' },
      },
      // issue #350：预览号池占用总览（只读）。懒加载组件 + 照邻居写 requiresRole；
      // 请求只在本视图挂载时发（判据①：进管理台不请求，切到这一 tab 才恰好 1 次）。
      {
        path: 'preview-pool',
        name: 'admin-preview-pool',
        component: () => import('./views/PreviewPoolUsageView.vue'),
        meta: { requiresRole: 'admin' },
      },
      // issue #586：「关于」（版本三格，只读）。放在**最后**：它不帮人做任何决定，只在「现在跑的到底是
      // 哪份构建」出问题时被人点开。懒加载 + `requiresRole`，请求只在 `AdminAboutView` 的 onMounted 发。
      {
        path: 'about',
        name: 'admin-about',
        component: () => import('./views/AdminAboutView.vue'),
        meta: { requiresRole: 'admin' },
      },
      // issue #650：「系统」（宿主 CPU / 内存 / 磁盘 / 容器数，只读，§4.20）。与 `admin-about` 同级写法：
      // 懒加载 + `requiresRole`，轮询只在 `AdminSystemView` 挂载后起（不挂载就不请求）。
      {
        path: 'system',
        name: 'admin-system',
        component: () => import('./views/AdminSystemView.vue'),
        meta: { requiresRole: 'admin' },
      },
      // issue #964：「审计日志」（`audit_log` 只读分页面，GET /api/admin/audit）。
      // 与只读观测同族，懒加载 + `requiresRole:'admin'`。
      {
        path: 'audit',
        name: 'admin-audit',
        component: () => import('./views/AdminAuditView.vue'),
        meta: { requiresRole: 'admin' },
      },
      // issue #529（事件平台 W6）：宏模板配置 + 宏执行历史。懒加载 + 照邻居 requiresRole:'admin'。
      {
        path: 'macros',
        name: 'admin-macros',
        component: () => import('./views/AdminMacrosView.vue'),
        meta: { requiresRole: 'admin' },
      },
      {
        path: 'macro-runs',
        name: 'admin-macro-runs',
        component: () => import('./views/AdminMacroRunsView.vue'),
        meta: { requiresRole: 'admin' },
      },
      // issue #1244 切片 9：运维视图（设计 §4.4/§3.6；GET /api/admin/ops/* + /api/admin/events）。
      // 懒加载 + requiresRole 照邻居；请求只在本视图挂载时发（onMounted 是唯一触发点）。
      {
        path: 'ops',
        name: 'admin-ops',
        component: () => import('./views/AdminOpsView.vue'),
        meta: { requiresRole: 'admin' },
      },
      // issue #1237 切片 4：MCP 平台管理（服务器 / 授权矩阵 / 调用历史，设计 §6、契约 §4.26）。
      {
        path: 'mcp',
        name: 'admin-mcp',
        component: () => import('./views/AdminMcpView.vue'),
        meta: { requiresRole: 'admin' },
      },
      // issue #1237 切片 4：角色管理（`roles` CRUD，设计 §6.4）。
      {
        path: 'roles',
        name: 'admin-roles',
        component: () => import('./views/AdminRolesView.vue'),
        meta: { requiresRole: 'admin' },
      },
    ],
  },
];

// history 可注入（单测用 createMemoryHistory）；默认 hash 模式。
// #450 A2 / feat-261202-01：`deps` 只为「读当前页面 origin」这一件事存在——两面严格隔离后**不再有跨 host
// 整页跳转**（host 闸只做同 host 的路由改写），所以 `navigate` / `window.location.replace` 已删；仍要能在单测
// 里桩 `window.location.origin`（判「我在哪个面」用它）。生产缺省 `window.location.origin`，没有别的分支。
export interface RouterDeps {
  /** 当前页面 origin（缺省 `window.location.origin`）。 */
  currentOrigin?: () => string;
}

export function createAppRouter(
  history: RouterHistory = createWebHashHistory(),
  deps: RouterDeps = {},
): Router {
  const currentOrigin = deps.currentOrigin ?? (() => window.location.origin);
  const router = createRouter({
    history,
    routes,
  });

  // 全局守卫（auth = session cookie；/api/me 401/403 → /login）——**两面严格隔离**（feat-261202-01）：
  //   ① host 闸（只管管理台 host，判据在 lib/hostGate.ts）：在管理台 host 上把不属于管理台的路径**在同一个
  //      host 上**改道 `/admin/users`（`return { path }` = 同 host 路由改写；**不再有跨 host 整页跳转**）。
  //      排在 `ensureMe()` 之前：「我在哪个 host」与「我是谁」是两件事，前者不该先花一次 `/api/me` 往返。
  //      `ensureSite()` **永不抛**：拿不到 `/api/site` ⇒ null ⇒ host 闸 fail-open（不跳）。
  //   ② 用户面不知道管理台：用户面 host 上访问 `/admin*` ⇒ 回 `/`（不渲染管理台、不跨 host）。
  //   ③ 首次导航探测 /api/me；已登录访问 /login → 回落地页。
  //   ④ 身份 × 入口不符 ⇒ **就地登出 + /login**：管理台 host 挂着非管理员会话、用户面挂着无工位会话
  //      （admin 或 fde 都算）都在本面毫无用处，留着只会被守卫推来推去成环；登出后下一跳是干净登录页。
  //   ⑤ #255 受限会话：一切导航先被改写到 /change-password（「绕不过」的第二道机制，第一道在 App.vue）。
  // 死循环熔断（判据与理由见 lib/forcePasswordGuard.createRedirectBudget）：环转不起来 ⇒ 测试变红、
  // 线上停住 + 一条 warn，而不是把 CPU 与 CI 预算一起烧掉。
  const budget = createRedirectBudget();
  router.beforeEach(async (to) => {
    if (!budget.notePass()) {
      budget.reset();
      console.warn(`[router] 守卫重定向链条超过预算，已终止本次导航（目标 ${to.fullPath}）`);
      return false;
    }
    const auth = useAuthStore();
    // ① host 闸（只管管理台 host）：**同 host 路由改写**（管理台 host 的非管理路径 ⇒ /admin/users），
    //    不跨 host、不整页重载，所以 `return { path }` 就是对的（不存在「当前 origin 是错的」这回事）。
    //    `ensureSite()` **永不抛**：拿不到 ⇒ siteInfo null ⇒ hostGate fail-open（allow）。排在 ensureMe 前：
    //    判 host 不该先花一次 `/api/me` 往返。
    const siteInfo = await useSiteStore().ensureSite();
    const gate = hostGateDecision({
      currentOrigin: currentOrigin(),
      // `siteInfo` 为 null（端点挂 / 超时 / 形状不对）⇒ `undefined` ⇒ hostGate fail-open（allow）。
      adminBaseUrl: siteInfo?.adminBaseUrl,
      // `fullPath`（路径 + query）参与判定：`/login?redirect=…` 不能因带 query 被误改道（hostGate 内部剥 query 比较）。
      toPath: to.fullPath,
    });
    if (gate.action === 'rewrite') return { path: gate.path };

    // ② 用户面 host 上访问 `/admin*` ⇒ 回 `/`（用户面不渲染管理台，也不把人送去另一个 host）。
    //    ⚠ 只认**正面证据**（`userBaseUrl` 命中当前 host）：判不出 host 时不能把「不是管理台」当成
    //    「就是用户面」——管理台面 `adminBaseUrl` 拿不到时那样做会把 `/admin*` 全弹走、管理台直接打不开。
    const here = currentOrigin();
    const onAdmin = isOnAdminHost(here, siteInfo?.adminBaseUrl);
    const onUser = isOnUserHost(here, siteInfo?.userBaseUrl);
    if (onUser && isAdminPath(to.path)) return { path: '/' };

    // ③ 首次导航探测身份（host 判定已在上面完成，不白跑；只有确认要渲染本面才花这次往返）。
    if (!auth.ready) {
      try {
        await auth.ensureMe();
      } catch {
        // /api/me 网络级失败：按未登录处理（登录页内重试语义更清晰）。
        auth.user = null;
      }
    }

    // ④ 两面严格隔离：不属于本面的会话**就地登出 + /login**（两面互不给地址，不做跨面送人）。
    //    为什么用登出而不是改写：留着会被守卫推去本面一个并不存在的目的地（改写目标又被守卫再改写），
    //    最终撞上预算。登出后下一跳是干净的登录页，**没有环**。
    //    只在**拿到了 site 信息**时执行（判不出 host 就不知道自己在哪个面 ⇒ 宁可不拦）。
    if (siteInfo && auth.user) {
      // 管理台 host 挂着非管理员会话 ⇒ 登出（他在管理台没有目的地，任何跳转都会成环）。
      // 切片 1（迁移 0064）：管理员判据是 `is_admin === true`（roles.is_admin），不再看角色名。
      if (onAdmin && auth.user.is_admin !== true) {
        await auth.logout();
        return { path: '/login' };
      }
      // 用户面 host 挂着无工位会话（admin 与 fde 都算）⇒ 登出（用户面每个 API 都会因缺 fde_name 报错）。
      // 同样只认正面证据（见上面 ② 的 fail-open 理由）。
      if (onUser && hasNoSeat(auth.user)) {
        await auth.logout();
        return { path: '/login' };
      }
    }

    // 受限态（服务端旗标）：除改密屏本身，其余一律拦回去。判据本体在 lib/forcePasswordGuard.ts
    // （可直接单测，不靠挂载），这里只负责接线。**它排在 public 判定之前**，
    // 所以 /login 也不能成为绕过口（登录后访问 /login 会被改写到改密屏）。
    const decision = restrictedNavigationDecision({
      restricted: auth.passwordChangeRequired,
      signedIn: !!auth.user,
      toPath: to.path,
      // ⚠ 送进去仅供「它不参与判定」这一事实可被断言；改这条判据请同步改 lib 的单测。
      metaPublic: to.meta.public === true,
      user: auth.user,
    });
    if (decision.action === 'rewrite') return { path: decision.path };
    // `allow` = 受限态下改密屏本身（它 meta.public，交给下面的分支会被当成「已登录访 public ⇒ 回落地页」）。
    if (decision.action === 'allow') return true;
    if (to.meta.public) {
      // 已登录访问 /login → 回落地页（§8.5 起 `/` = 书架；带 redirect 时优先回跳原目标）。
      if (!auth.user) return true;
      const redirect = typeof to.query.redirect === 'string' ? to.query.redirect : '/';
      // 评审 N-5：必须用**字符串**形式的目标。对象形式 `{ path }` 只取 path 段，回跳目标自带的 query
      // 会被丢掉（`?redirect=/workbench?app=app_x` 落地就变成没有 app 的工作台）。
      return redirect.startsWith('/') ? redirect : '/';
    }
    // 未登录访问受保护路由 → /login，并带 redirect 回跳（登录后恢复原目标，如深链会话）。
    if (!auth.user) return { path: '/login', query: { redirect: to.fullPath } };
    // requiresRole 不满足 → 回 `/`（§8.5 起 = 书架；旧版 /admin 403 的 SPA 等价）。两面隔离后无工位/非管理员会话已在④
    // 被就地登出，能走到这条的要么是命中的 admin、要么是有工位的人访了别的 requiresRole 路由 ⇒ 不再需要 `!hasNoSeat` 兜环。
    if (to.meta.requiresRole) {
      // 当前只有 `admin` 一个 requiredRole；切片 1 起判据是 `is_admin === true`（不是角色名）。
      const allowed = to.meta.requiresRole === 'admin'
        ? auth.user.is_admin === true
        : auth.user.role === to.meta.requiresRole;
      if (!allowed) return { path: '/' };
    }
    return true;
  });


  // 链条只在「一次导航真正落地」后归零（重定向期间 beforeEach 反复进来，afterEach 不会跑）。
  router.afterEach(() => budget.reset());
  router.onError(() => budget.reset());

  // #255 全局兜底的导航侧（§2.11a）：任意请求返回 403 password_change_required ⇒ 除了 store 置旗标
  // （App 闸门负责换画面），这里把 URL 也改到改密屏，否则地址栏会停在 #/session/<id> 上骗人。
  // 判据在 lib/restrictedSession.ts（**不散在视图里**）；旗标的唯一写点是 store 的动作。
  setRestrictedSessionListener(() => {
    const auth = useAuthStore();
    auth.markRestrictedSession();
    if (router.currentRoute.value.path !== FORCE_PASSWORD_PATH) {
      // 改写后的导航同样会过一遍上面的守卫（受限 ⇒ 正是改密屏）；重复导航当成功处理。
      void router.replace(FORCE_PASSWORD_PATH).catch(() => undefined);
    }
  });

  return router;
}

export const router = createAppRouter();
