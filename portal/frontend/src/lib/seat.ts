// issue #332 + #648 + feat-261202-01：**工位（seat）判据**（纯函数，零依赖 vue-router）。
//
// 「有没有工位」= 有没有 `users.fde_name`，**与 `role` 无关**（`fde_name` 是独立列，见
// docs/data/schema.sql）。四类人四个组合都真存在：
//   ① `fde` + 有 `fde_name`：有工位 ⇒ 能进工作台。
//   ② `admin` + 有 `fde_name`：既管台又有工位 ⇒ 照常进得来（#332 钉死）。
//   ③ `admin` + 无 `fde_name`：没工位的管理员 ⇒ 只能用管理台。
//   ④ `fde` + 无 `fde_name`：没工位的 FDE ⇒ 也只能用管理台（#648；他上工作台每趟 API 都 500/400）。
//
// 两面严格隔离后，「没工位去哪」按面分：
//   · **管理台面**：没工位的管理员/无工位用户登录后落地管理台（`seatAwareLanding` ⇒ `/admin`）。
//   · **用户面**：没工位的人一律在**登录闸**（LoginView）与**路由守卫**（router）拦下——登出 + `/login`，
//     不给他在用户面停留的机会（不再有「送到管理台」这种跨面动作，两面互不给链接/地址）。
//
// 为什么抽成独立模块（照 lib/forcePasswordGuard.ts 先例）：判据落在不 import vue-router、不挂载组件的
// 模块里，单测直接调函数即可秒级变红；守卫/视图只负责接线。落点 `/admin` 从 `hostGate` import，不抄第二份。

import { ADMIN_CONSOLE_PATH } from './hostGate';

/**
 * 判据本体：**没有工位**（`!fde_name`）。与 `role` 无关（③④ 两类都算）。
 * 参数取最小形状（不看 id/login），`user` 为 null/undefined（未登录）时返回 false——「未登录」归
 * 守卫的 /login 规则管，不在本判据里。空串也算没工位（真库里未开户账号可能是空串而非 null）。
 */
export function hasNoSeat(user: { role: string; fde_name: string | null } | null | undefined): boolean {
  return !!user && !user.fde_name;
}

/**
 * 「这个人在管理台面该落地在哪」——`afterLoginRoute` 用的同一条判据（登录后默认落点）。
 * 没工位 ⇒ 管理台（`/admin`）；其余（含有工位的 `admin` + `fde`）⇒ 工作台（`/`）。
 * ⚠ 这只在**管理台面**有意义；用户面对没工位的人走登出 + `/login`，不落到这里。
 */
export function seatAwareLanding(user: { role: string; fde_name: string | null } | null | undefined): string {
  return hasNoSeat(user) ? ADMIN_CONSOLE_PATH : '/';
}
