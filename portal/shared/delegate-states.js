/**
 * 子 run 名册 `state` 词汇表的**单一真源**（issue #1213 切片 4 / 独立评审 MAJOR ①）。
 *
 * 为什么在 `portal/shared/` 而不是 `portal/frontend/src/lib/`：后端不能 import 前端，
 * 而「全名册有几个活态子 run」这条聚合（`portal/src/delegation.js#listDelegates` 的 `live_count`）
 * 必须与前端徽标/停轮询判据（`portal/frontend/src/lib/delegate.ts#DELEGATE_LIVE_STATES`）
 * **逐值同尺**——两边各抄一份字面量就是「徽标说 0、服务端说 1」那类漂移的起源。
 *
 * 纪律：纯 ESM、零依赖、`Object.freeze`；**不许 import 任何 Node 内置模块或 npm 包**
 * （前端 vite 会原样打进浏览器包）。
 */

/** 名册 `state` 的封闭 7 值（引擎 `roster.js#ROSTER_STATES`，portal 读侧同源）。 */
/** @type {readonly ['queued', 'running', 'completed', 'failed', 'aborted', 'timeout', 'interrupted']} */
export const DELEGATE_ROSTER_STATES = Object.freeze([
  'queued',
  'running',
  'completed',
  'failed',
  'aborted',
  'timeout',
  'interrupted',
]);

/**
 * 活态（还要继续刷新、且算「在跑」的两种 state）。**只有这两种**算活态：
 * `queued` 在 P1 之后其实已经被引擎改成写 `running`，留它是为名册里的旧记录兜底，
 * 不是为了「将来可能有」。
 */
/** @type {ReadonlySet<string>} */
export const DELEGATE_LIVE_STATES = Object.freeze(new Set(['queued', 'running']));

/**
 * 终态（轮询**必须**停下来的一组 state）。与活态互斥，且**逐值**由 7 值封闭集减去活态导出，
 * 不手抄第二份清单（将来引擎加第 8 个 state 时这里会自己长出来，而不是悄悄漏掉一种不停的）。
 */
/** @type {ReadonlySet<string>} */
export const DELEGATE_TERMINAL_STATES = Object.freeze(
  new Set(DELEGATE_ROSTER_STATES.filter((state) => !DELEGATE_LIVE_STATES.has(state))),
);

/** 活态判据（两边共用；7 值以外的 state 一律按非活态）。 */
export function isDelegateLive(state) {
  return typeof state === 'string' && DELEGATE_LIVE_STATES.has(state);
}

/** 终态判据（活态的补集在 7 值内的部分；不认识的值既非活态也非终态）。 */
export function isDelegateTerminal(state) {
  return typeof state === 'string' && DELEGATE_TERMINAL_STATES.has(state);
}

/** 7 值封闭集内？（出界的 state 照原样下发，读侧只拿它决定分档） */
export function isDelegateRosterState(state) {
  return typeof state === 'string' && DELEGATE_ROSTER_STATES.includes(state);
}
