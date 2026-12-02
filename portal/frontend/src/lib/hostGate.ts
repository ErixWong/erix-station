// #450 A2 / feat-261202-01：**host 闸**（纯函数，零 vue-router / 零 pinia 依赖）。
//
// 两面严格隔离（本工单口径）：每个 host 只服务一个应用——用户面 `station.<伞域>` 只跑工作台/会话，
// 管理台 `admin.<伞域>:9443` 只跑 Admin Console。两者之间**不互相跳转、不互相给链接、不互相暴露地址**。
// 本模块**只管管理台 host**：判「当前在不在管理台 host 上」；若在，就把不属于管理台的路径**在同一个
// host 上改道**到 `/admin/users`（vue-router 路由改写，**不是跨 host URL 跳转**——跨 host 那套已删）。
// 用户面对 `/admin*` 的处理在 `router.ts`（回 `/`，不跨 host），不经本闸。
//
// 判据矩阵（逐行都有单测，`hostGate.spec.ts`）：
// | 当前 host | 目标 `toPath` | 结果 |
// |---|---|---|
// | **不在**管理台 host（用户面 / 陌生 host / `/api/site` 拿不到 ⇒ 判不出） | 任意 | `{ action: 'allow' }`（本闸不管，**fail-open**） |
// | 管理台 | `/login`、`/change-password` | allow（管理台也要登录；受限会话的第一屏是改密屏） |
// | 管理台 | `/admin*` | allow（就地渲染） |
// | 管理台 | 其它（`/`、`/session/*`、未知路径） | **同 host** rewrite 到 `/admin/users` |
//
// 三条硬要求（都是历史真机教训，勿回退）：
//  ① **fail-open**：`/api/site` 拿不到 / `adminBaseUrl` 解析不出 URL ⇒ 判不出 host ⇒ `{ action: 'allow' }`
//     （**不跳**）。跳错方向比不跳更糟：拿不到信息时最坏是「这一下没跳」，不是「跳到错的地方」。
//     用户面「拿不到管理台地址」是**设计**（两面互不暴露），不是降级——所以判不出 ⇒ 留在原地最安全。
//  ② **判「我在哪个面」按 hostname，不按 origin**（真实教训，2026-11-06）：用户面同时有 `…:8090` 与
//     `…:8443`，管理台配置也可能「写 :443 隐式、实际走 :9443」。用 origin 精确比较会把同 hostname 的另一
//     种端口/协议当成「认不出的 host」⇒ fail-open ⇒ 管理台页面在用户面渲染出来。`URL` 会把默认端口
//     规范化掉（`https://admin.x:443` → `https://admin.x`），所以只比 **hostname** 最稳；比 origin 必错。
//     同 hostname ⇒ 同面（端口/协议不同也算同一个面）。
//  ③ **比较必须剥 query**（真实教训，2026-11-07 代码审查）：守卫传来的是 `to.fullPath`，含 query。管理台
//     未登录时守卫跳 `/login?redirect=/admin/users` ⇒ `toPath === '/login?redirect=%2Fadmin%2Fusers'`；
//     若写成精确等于 `/login` 会漏判，于是它落进「其余」分支被改道到 `/admin/users` ⇒ 守卫再送去 `/login`
//     ……`/login` ⇄ `/admin/users` 来回跳，最终撞 vue-router 的死循环保护。`isAdminPath('/admin?x=1')` 同理。
//     所以所有命中判定都先过 `pathOf()` 剥掉 `?` 与 `#`。

/** 管理台入口路径（`/admin` 的默认子路由 redirect 到 `/admin/users`，见 router.ts 的路由表）。 */
export const ADMIN_CONSOLE_PATH = '/admin';

/** 管理台首页（管理台 host 上不属于管理台的路径都改道到这里）。 */
export const ADMIN_USERS_PATH = `${ADMIN_CONSOLE_PATH}/users`;

/**
 * 登录页路径。**必须与 `router.ts` 里 `LOGIN_PATH` 同一个值**——守卫未登录时跳的就是它。
 * 值若分叉，「已登录访问非管理路径」会被改写，守卫再跳回 `/login`，形成来回跳。
 * 跨模块一致性用单测钉住（`hostGate.spec.ts` 引 `router.ts` 的导出比对）。
 */
export const LOGIN_PATH = '/login';

/**
 * 改密页路径。**必须与 `lib/forcePasswordGuard.ts` 的 `FORCE_PASSWORD_PATH` 同一个值**——受限会话
 * 强制改密跳的就是它（用单测钉住，见 `hostGate.spec.ts`）。
 *
 * 为什么这条**必须**留在矩阵里 allow：受限会话登录后落点是改密页（`afterLoginRoute`）。若把它当成
 * 「不是管理路径」送去改道 ⇒ 改密页永远进不去 ⇒ 改密后回跳 `/change-password?next=…` 又被改道 ⇒ 死环。
 */
export const CHANGE_PASSWORD_PATH = '/change-password';

/** `scheme://host[:port]` → **hostname**（不带端口/协议、小写）。判「我在哪个面」用它。 */
export function parseHostname(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * 当前 origin 是否打在**管理台 host** 上（按 hostname 比较）。
 * 任一侧解析不出 URL ⇒ `false`（= 不在管理台，本闸放行，fail-open）。
 * 同 hostname 的不同端口/协议算同一个面（见文件头 ②）。
 */
export function isOnAdminHost(
  currentOrigin: string | null | undefined,
  adminBaseUrl: string | null | undefined,
): boolean {
  return sameHostname(currentOrigin, adminBaseUrl);
}

/**
 * 当前 origin 是否打在**用户面 host** 上（按 hostname 比较；任一侧解析不出 ⇒ `false`）。
 *
 * 为什么「确认是用户面」比「不是管理台」更严格（feat-261202-01 审查修正）：`/api/site` 只按面下发，
 * 判不出 host 时（站点抖动 / 管理台面 `adminBaseUrl` 拿不到）若用 `!isOnAdminHost` 当作「在用户面」，
 * 用户面的 `/admin*` → `/` 与「无工位登出」就会在**管理台面**误触发——管理台的所有 `/admin*` 被弹到 `/`，
 * 整个管理台打不开。所以两条用户面规则都要求**正面证据**（`userBaseUrl` 的 hostname 命中当前 host），
 * 判不出 ⇒ 一律 fail-open（留在原地）。
 */
export function isOnUserHost(
  currentOrigin: string | null | undefined,
  userBaseUrl: string | null | undefined,
): boolean {
  return sameHostname(currentOrigin, userBaseUrl);
}

/** 两个 `scheme://host[:port]` 的 hostname 是否相同（解析不出 / 空 ⇒ false）。 */
function sameHostname(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = parseHostname(a);
  const right = parseHostname(b);
  if (left === null || right === null) return false;
  return left === right;
}

/**
 * `to.fullPath` → 纯路径（剥掉 `?query` 与 `#hash`，取最先出现的那个）。
 *
 * 单独成函数是为了把「命中判定必须剥 query」钉成一个可单测的点（见文件头 ③）。
 * `to.path` 其实已经是纯路径，但 host 闸收的是 `to.fullPath`（要原样带进改道目标），所以自己剥。
 */
export function pathOf(toPath: string): string {
  const cut = toPath.search(/[?#]/);
  return cut === -1 ? toPath : toPath.slice(0, cut);
}

/** `/admin` 及其子路径（管理台）。同样剥 query，口径与上面一致。 */
export function isAdminPath(toPath: string): boolean {
  const path = pathOf(toPath);
  return path === ADMIN_CONSOLE_PATH || path.startsWith(`${ADMIN_CONSOLE_PATH}/`);
}

/** host 闸结论：`allow` 放行 / `rewrite` 在**同 host** 改到 `path`（同 host 路由改写，不是跨 host URL）。 */
export type HostGateDecision = { action: 'allow' } | { action: 'rewrite'; path: string };

export interface HostGateInput {
  /** `window.location.origin`；`null`/`undefined`/不可解析 ⇒ 判不出 host ⇒ fail-open。 */
  currentOrigin: string | null | undefined;
  /** `/api/site` 的 `adminBaseUrl`；`null`（取不到）⇒ 判不出管理台 host ⇒ fail-open。 */
  adminBaseUrl: string | null | undefined;
  /** `to.fullPath`。 */
  toPath: string | null | undefined;
}

/**
 * 判据本体（见文件头矩阵）。纯函数：不读 window、不碰 router，单测直接喂参数即可。
 *
 * 只在**管理台 host** 上动作；不在管理台（含判不出 host）一律 `allow`——用户面的 `/admin*` 由 router 回 `/`。
 */
export function hostGateDecision(input: HostGateInput): HostGateDecision {
  // 不在管理台 host（含判不出 host）⇒ 本闸不管（用户面 / 陌生 host 一律放行，跳了就是越权跨面）。
  if (!isOnAdminHost(input.currentOrigin, input.adminBaseUrl)) return { action: 'allow' };

  const toPath = input.toPath;
  // 脏输入（不是「以 / 开头的路径」）不是本闸该管的：`to.fullPath` 契约上恒为 `/...`，出现别的形状就是
  // 调用点错了。跳一个认不出的目标比不跳更危险，所以这里也放行。
  if (typeof toPath !== 'string' || !toPath.startsWith('/')) return { action: 'allow' };

  // 管理台 host 上：登录页与改密屏留在原地（剥 query 比较）。
  const path = pathOf(toPath);
  if (path === LOGIN_PATH || path === CHANGE_PASSWORD_PATH) return { action: 'allow' };
  // 管理路径就地渲染。
  if (isAdminPath(toPath)) return { action: 'allow' };

  // 其余 ⇒ **同 host** 改道到管理台首页（vue-router 路由改写；未登录再由守卫送去 /login）。
  return { action: 'rewrite', path: ADMIN_USERS_PATH };
}
