// issue #946 阶段 3c：能力调用（hub 代打）的**进程内计数器**。
//
// 为什么是「进程内计数器 + 塞进既有管理台读面」，而不是新开 `/metrics`：
// portal **今天没有 Prometheus 面**，也不该为一个观测需求新开一个公开面——对外入口只有 ingress
// 那一条路（"ingress 是唯一的路"），多开一个面就多一份鉴权/脱敏/暴露面的账。而现成的管理面
// `GET /api/admin/system/metrics`（已过 `requireAdmin`）本来就在报读数，指标以 **additive 字段**
// `capabilities` 这个 additive 字段加进它的 payload 即可（见 system-metrics.js 的 `metricsApiPayload`）。
// 因此这里**不引入 prom-client，也不引入任何新依赖**：本模块只有一个模块级状态对象和四个函数。
//
// 计数器的键（这是本模块唯一的安全边界）：
//   · `outcome`（`ok` / `error`）、`errorClass`（稳定错误码）、`reason`（稳定拒绝原因）——三类**闭集**标签；
//   · ⚠ **绝不**把 `slug` / `fde` / `fde_id` 放进键里：那是「基数爆炸 + 身份泄露」两件事一次做全
//     ——一台新 FDE 或一个新条目都会多出一个时间序列（基数），而条目 slug 与 FDE 名字本身是业务身份，
//     会顺着读数面漏到看数的人眼前（这两个字段的账已经由审计在记，`details` 里有，不需要指标再记一遍）。
//   · 这条口径由 `portal/test/capability-metrics.test.js` 的「键里不含 slug/fde」那一格钉住。
//
// 快照的**确定形状**（键序稳定、无时间戳、无随机量）：空计数器 ⇒ 所有值是 `0`、
// `byErrorClass` / `denied` 是 `{}`（**不是 `undefined`**）。理由是消费方只有两种：
// 管理台前端和未来的对账脚本，两者都写 `snapshot.hub.calls.ok` 这种直取路径；
// 少一个键就是一条 TypeError，而「0」和「没这一项」在观测面上必须是同一件事。

import { ownValue } from './dict.js'; // 查表只认自有属性（见 `dict.js#ownValue`）

/** 有计数能力的面。目前只有 hub（形态③代打）；新增面要同时改快照形状与测试的期望字面量。 */
export const CAPABILITY_SURFACES = Object.freeze({ HUB: 'hub' });

/** 调用结果（闭集）：只有这两种进 `calls`。 */
export const CAPABILITY_OUTCOMES = Object.freeze({ OK: 'ok', ERROR: 'error' });

/** `error` 但调用方没给出可用错误码时的兜底桶（**不猜**它是哪一类失败）。 */
export const UNKNOWN_ERROR_CLASS = 'unknown';

/** 标签不合格（见 `labelOf`）时的兜底桶。 */
export const OTHER_LABEL = 'other';

/**
 * 评审 `cp-2611300321-e7hq23` 必修：`errorClass` / `reason` 必须是**闭集白名单**，
 * 不能只校验字符格式。
 *
 * 为什么格式校验不够：`err.code` 来自运行时的任意异常（`loadServerSpec` 的 DB 错误也会
 * 冒泡到路由的 catch），`constructor`/`toString` 这类**格式合法**的字符串一样能过
 * `LABEL_RE`，落进 `{}` 之后就是「原型键 + 无界基数」。观测面的键必须是**有限、稳定**的
 * 枚举，所以这里显式列白名单，**表外的值一律进 `other`**。
 */
export const ERROR_CLASSES = Object.freeze([
  'mcp_unreachable', 'mcp_call_timeout', 'mcp_bad_response', 'mcp_backoff',
  'mcp_frame_too_large',
  'mcp_hub_closed', 'mcp_credential_missing', 'mcp_item_not_found', 'mcp_not_mcp_kind',
  'unknown',
]);
/** 拒绝原因：与 `mcp-hub.js` 的 `DENY_REASONS` 取值一致（表外 ⇒ `other`）。 */
export const DENY_REASON_LABELS = Object.freeze([
  // 与 mcp-hub.js 的 DENY_REASONS **逐字一致**（不要在这里发明新名字）
  'item_not_found', 'item_not_published', 'item_not_mcp', 'not_installed', 'install_disabled',
  'container_identity_missing',
]);
const ERROR_CLASS_SET = new Set(ERROR_CLASSES);
const DENY_REASON_SET = new Set(DENY_REASON_LABELS);

/** 闭集标签：表内 ⇒ 原样；表外/非法 ⇒ `other`。 */
function closedLabelOf(value, allowed) {
  const s = String(value ?? '').trim().toLowerCase();
  return allowed.has(s) ? s : OTHER_LABEL;
}

// 标签字符集：小写字母/数字/下划线，首字符是字母，长度 ≤64。
// 为什么这么严：这三个标签会成为**序列的键**，所以只接受「稳定闭集名字」这一种形状。
// 具体挡掉两类脏东西：① 有人把整条 `err.message`（带空格、冒号、stderr 尾巴）当 `errorClass` 递进来
// ⇒ 每条不同的消息都会变成一条新序列；② 有人把 `slug`（`SKILL_SLUG_RE` 允许 `-`，见 market.js）
// 当标签传进来 ⇒ 每个条目一条序列。两类都会落到 `other` 桶里**照样有总数**，但不会撑爆基数。
const LABEL_RE = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * 把任意入参折成一个合法标签；不合法 ⇒ `OTHER_LABEL`（不抛：观测面不许把业务请求打死）。
 * @param {unknown} value @returns {string}
 */
function labelOf(value) {
  const s = String(value ?? '').trim().toLowerCase();
  return LABEL_RE.test(s) ? s : OTHER_LABEL;
}

/** 模块级状态（单进程一份）。`resetCapabilityMetrics()` 把它清回复初形状。 */
const state = {
  // `Object.create(null)`：桶的键来自外部标签，普通对象会被 `__proto__` 之类影响；
  // 无原型对象连这个面都不存在（配合上面的闭集白名单是双保险）。
  hub: { calls: { ok: 0, error: 0 }, byErrorClass: Object.create(null), denied: Object.create(null) },
};

/**
 * 记一次能力调用。`outcome==='error'` 时 `errorClass` 决定落进哪个错误类桶。
 * 多余的字段（`slug` / `fde` / `fde_id` / `kind` …）**接受但忽略**——调用方不需要为了计数把参数拆掉，
 * 但传了也不会变成键（判据：把 `slug:'x'` / `fde:'y'` 传进来，快照的 JSON 里查不到这两个值）。
 * @param {{surface?: string, kind?: string, outcome?: string, errorClass?: string|null, [k: string]: unknown}} [fields]
 * @returns {void}
 */
export function incCapabilityCall({ surface, outcome, errorClass } = {}) {
  // 未知面 / 未知 outcome ⇒ **不计**（不是计到某个兜底桶里）：快照形状是钉死的，
  // 把不认识的东西塞进 `ok`/`error` 之外的地方会让「所有值都是数」这个口径失效。
  if (surface !== CAPABILITY_SURFACES.HUB) return;
  if (outcome === CAPABILITY_OUTCOMES.OK) {
    state.hub.calls.ok += 1;
    return;
  }
  if (outcome === CAPABILITY_OUTCOMES.ERROR) {
    state.hub.calls.error += 1;
    // `errorClass` 缺失/空 ⇒ 兜底桶：`calls.error` 是总数，桶只是分布，两件事不许互相顶掉。
    const key = errorClass === undefined || errorClass === null || String(errorClass).trim() === ''
      ? UNKNOWN_ERROR_CLASS
      : closedLabelOf(errorClass, ERROR_CLASS_SET);
    // 这里是**计数器**不是文案：`'constructor'` 被读成函数时 `函数 + 1` 会退化成字符串拼接，指标当场烂掉。
    // ⚠ 覆盖缺口（#1097 复审 nit，已核）：`key` 在上面被 `closedLabelOf(errorClass, ERROR_CLASS_SET)`
    //   折成闭集标签，所以**任何用例都打不红这一行**——把 `ownValue` 退回 `map[key] ?? 0` 不会有用例红。
    //   这里的 `ownValue` 是**纵深防御**（防将来有人绕过白名单直接调本函数），不是当前可达路径的修复。
    // 主护是桶的 `Object.create(null)`（见上面 `state` 的注）：写侧只能靠无原型——普通对象上
    // `map['__proto__'] = n` 根本不建自有属性，`ownValue` 只救得了读侧。读侧也走 `ownValue`
    // （见 `dict.js#ownValue`），这样将来谁把桶换回 `{}` 也不会把继承来的函数当计数。
    state.hub.byErrorClass[key] = ownValue(state.hub.byErrorClass, key, 0) + 1;
    return;
  }
  // 其余 outcome（拼错的、`undefined`）：丢弃。调用方是本仓自己（http.js 的两个分支），
  // 出现这一支就是代码写错了——由单测钉住，不靠运行时兜底把它蒙过去。
}

/**
 * 记一次**授权拒绝**（403）。`reason` 必须是 `mcp-hub.js` 的 `DENY_REASONS` 里的值（别自造）。
 * @param {{surface?: string, kind?: string, reason?: string, [k: string]: unknown}} [fields]
 */
export function incPolicyDenied({ surface, reason } = {}) {
  if (surface !== CAPABILITY_SURFACES.HUB) return;
  const key = closedLabelOf(reason, DENY_REASON_SET);
  // 同上：无原型的桶保写侧（`__proto__` 这类键根本不会写进桶），`ownValue` 保读侧（见 `dict.js#ownValue`）。
  state.hub.denied[key] = ownValue(state.hub.denied, key, 0) + 1;
}

/** 键按字典序复制一份：快照的 JSON 文本因此**逐字节稳定**（否则键序取决于谁先到，刷新一次图就"跳"一次）。 */
function sortedCounts(src) {
  const out = {};
  for (const key of Object.keys(src).sort()) out[key] = src[key];
  return out;
}

/**
 * 当前计数快照：**确定形状**（键序稳定、无时间戳、无随机量），且是**深拷贝**——
 * 调用方改返回值不会改到计数器（否则「读一次读数」会变成一次写）。
 * @returns {{hub: {calls: {ok: number, error: number}, byErrorClass: Record<string, number>, denied: Record<string, number>}}}
 */
export function capabilityMetricsSnapshot() {
  return {
    hub: {
      calls: { ok: state.hub.calls.ok, error: state.hub.calls.error },
      byErrorClass: sortedCounts(state.hub.byErrorClass),
      denied: sortedCounts(state.hub.denied),
    },
  };
}

/** 清空计数（测试隔离用；生产代码不许调——它是「进程从这一刻重新数」，不是「读零」）。 */
export function resetCapabilityMetrics() {
  state.hub.calls.ok = 0;
  state.hub.calls.error = 0;
  // 评审 `cp-2611300335-ydkxdy` 必修①：**重置也要用无原型对象**。
  // 原来这里赋 `{}` ⇒ 重置之后桶又变回普通对象，`__proto__` 那个面回来了（前门堵住、
  // 后门开着）。改成 `Object.create(null)`，与初始形状**逐字一致**。
  state.hub.byErrorClass = Object.create(null);
  state.hub.denied = Object.create(null);
}
