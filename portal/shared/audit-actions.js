/**
 * 管理台审计**动作名**的单一真源（issue #986 / 契约 `docs/design/admin-audit.md` §3）。
 *
 * 为什么单独一个文件、放在 `portal/shared/`：动作名是**跨端面的契约**——
 * 写侧（`git-hosts.js` / `macros.js` 的审计 INSERT）、读侧（`GET /api/admin/audit`、面板筛选清单）、
 * 覆盖闸（片 C 的 `check-audit-coverage.mjs`）、前端 label 都要按同一张表取值。
 * 散在各写侧文件里各写一份字符串，迟早漂成「写了 `git_host_created`、查的人写 `git-host.created`」。
 * 契约红线（`principles.md`）：**一个事实一个源**，所以这张表只在这里有一份。
 *
 * 纪律：纯 ESM、零依赖、`Object.freeze`；**不许 import 任何 Node 内置模块或 npm 包**
 * （`portal/shared/` 同 `macro-kinds.js` 一样会被前端 vite 原样打进浏览器包，片 B 的面板要读 labelKey/fields）。
 *
 * 本片（issue #986 片 A）只登记补齐的这 6 个动作（§1.3 加粗行）；
 * 其余既有动作（`admin.user_*` / `auth.*` 等）在片 C 接入覆盖闸时再一并登记，
 * 现在**不预先塞进**——清单必须与「实际已按此口径写审计」的动作一一对应，否则覆盖闸会先红在历史债上。
 */

/**
 * 6 个管理台写侧动作的注册表。字段口径（§3）：
 * - `action`：写进 `audit_log.action` 的字面量（点号分隔，全小写）；
 * - `namespace`：命名空间（本片全是 `admin`），读侧按它分组；
 * - `severity`：严重级（`normal` / `high`）；这 6 类都是「改了平台配置」，非破坏性 ⇒ `normal`；
 * - `readAudit`：读这类动作**要不要**「谁查了审计」的反记账（§4）；`not_required` = 不需要；
 * - `labelKey`：前端 i18n 的 label key，形如 `audit.action.<action>`（**点号原样保留**，不做转义）；
 * - `fields`：这类动作 `details` 里**可能**出现的键（读侧据此渲染列、覆盖闸据此核对形状）。
 *   ⚠ `fields` 是「允许的键集」，不是「每条必有的键」——`updated` 只记变化的键（见 `changes`），
 *   `admin_key_replaced` 恒在（布尔，**只记形状不记值**，`admin_key` 本身永不入 `details`）。
 */
export const AUDIT_ACTIONS = Object.freeze([
  Object.freeze({
    action: 'admin.git_host_created', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.git_host_created',
    fields: Object.freeze(['name', 'provider', 'base_url', 'mode', 'enabled', 'admin_key_replaced']),
  }),
  Object.freeze({
    action: 'admin.git_host_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.git_host_updated',
    fields: Object.freeze(['name', 'provider', 'base_url', 'mode', 'enabled', 'admin_key_replaced']),
  }),
  Object.freeze({
    action: 'admin.git_host_deleted', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.git_host_deleted',
    fields: Object.freeze(['name', 'provider', 'base_url', 'mode', 'enabled', 'admin_key_replaced']),
  }),
  Object.freeze({
    action: 'admin.macro_template_created', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.macro_template_created',
    // ⚠ **不加** `params`：`fields` 是「可能出现的键集」，而 createTemplate 的 details 恒为
    // {kind,name,audience,scope,enabled} 固定形状、从不记 params（create 无差分语义，值面见 macros.js）。
    // 加一个「实际永不出现」的键会让读侧列/覆盖闸（片 C）预期一个从不出现的键 ⇒ 契约失真。
    fields: Object.freeze(['kind', 'name', 'audience', 'scope', 'enabled']),
  }),
  Object.freeze({
    action: 'admin.macro_template_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.macro_template_updated',
    // `params` 参与差分（jsonb ⇒ 比较走 `changes` 的 `canonical` 口径），键序见 `stableStringify`。
    fields: Object.freeze(['kind', 'name', 'params', 'audience', 'scope', 'enabled']),
  }),
  Object.freeze({
    action: 'admin.macro_template_deleted', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.macro_template_deleted',
    fields: Object.freeze(['kind', 'name', 'audience', 'scope', 'enabled']),
  }),
  // ── issue #986 片 A2：LLM 管理面四类写操作（providers / models / block-unblock / budget）。
  // 这些写操作打的是远端 LiteLLM（providers/models/block-unblock）或本地 fde_llm_bindings（budget），
  // 审计一律走 §5 **类 3**（远端已生效 ⇒ `auditBestEffort` best-effort + error 日志）；值面照 §3「只记形状不记值」：
  // **凭据 / api_key 值永不入 details**，只记键名（`credential_keys`）或布尔形状（`credential_rotated`）。
  Object.freeze({
    action: 'admin.llm_provider_created', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.llm_provider_created',
    // `credential_keys` 只列 credential_values 的**键名**；值（api_key 等）绝不入账。
    // `base_url_host` 只到 host（`new URL(...).host`）：`base_url` 是全自由串，userinfo / query 都是合法的
    // （`https://user:pass@host/v1?token=…`），整串入账就是把凭据记进审计。不可解析 / 未传 ⇒ null。
    // **没有 `enabled`**：LiteLLM credential 无启停语义（`llm.createProvider` 根本不读这个字段）。
    fields: Object.freeze(['name', 'base_url_host', 'credential_keys']),
  }),
  Object.freeze({
    action: 'admin.llm_provider_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.llm_provider_updated',
    // `fields` = 本次 patch 里出现的**键名**；`base_url_changed`/`credential_rotated` 是布尔形状
    // （base_url 值可记但这里只给「改没改」；凭据值一律不记，只给 `credential_rotated`）。
    fields: Object.freeze(['fields', 'base_url_changed', 'credential_rotated']),
  }),
  Object.freeze({
    action: 'admin.llm_provider_deleted', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.llm_provider_deleted',
    fields: Object.freeze(['name']),
  }),
  Object.freeze({
    action: 'admin.llm_model_created', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.llm_model_created',
    // `call_name` = 数据面调用名（顶层 `model_name`，#296 口径）；**不记任何 api key / 凭据**。
    // `call_name` / `provider_id` / `blocked` 均取**创建结果**（不是请求体）：`createModel` 会 trim 模型名，
    // 且调用方给了 `litellm_params` 时请求里的 `provider_id` 不会被采纳成凭据名——记请求体就是记错值。
    // `blocked` 是事实值 `model_info.blocked ?? null`（不用 `!blocked` 反推：`model_info` 缺失时那会记出一个编造的 true）。
    fields: Object.freeze(['model_id', 'provider_id', 'call_name', 'blocked']),
  }),
  Object.freeze({
    action: 'admin.llm_model_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.llm_model_updated',
    // 与 created 同口径：`blocked` 取 `model_info.blocked ?? null`（事实值，读不到不猜）。
    fields: Object.freeze(['model_id', 'provider_id', 'call_name', 'blocked']),
  }),
  Object.freeze({
    action: 'admin.llm_model_deleted', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.llm_model_deleted',
    fields: Object.freeze(['model_id']),
  }),
  Object.freeze({
    action: 'admin.llm_model_blocked', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.llm_model_blocked',
    fields: Object.freeze(['model_id']),
  }),
  Object.freeze({
    action: 'admin.llm_model_unblocked', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.llm_model_unblocked',
    fields: Object.freeze(['model_id']),
  }),
  Object.freeze({
    action: 'admin.llm_budget_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.llm_budget_updated',
    // 额度是本地 DB 写（金额可记、非凭据）；`previous_*` 让「改了什么」可读出旧值（§3 新旧值口径）。
    fields: Object.freeze(['budget_usd', 'budget_period', 'previous_budget_usd', 'previous_budget_period']),
  }),
  // ── issue #986 片 D：登录失败审计（用户 2026-12-01 点名「包括登录失败」，§2 第四类 / §9 片 D）。
  // 现状只有 `auth.login_success` / `auth.login_malformed_hash`，失败一条不记 ⇒ 补这一条。
  // `severity:'high'` 只作 UI 高亮，**不触发外发告警**（§10 决策 2：「告警没必要」）。
  // `readAudit:'not_required'`：登录失败本身不是「读他人私域」，不需反记账。
  // `fields`（= `details` 的键集合，片 C 覆盖闸按它核对）：
  //   - `reason`：`invalid_credentials`（口令错 / 用户不存在 / 账号停用，三者同形、**审计里不许区分**，
  //     否则等于泄漏「这个账号存在」）/ `totp_invalid` / `totp_replay` / `email_code_invalid` / `rate_limited`；
  //   - `suppressed_count`：防刷去重期间被合并掉、未单独入账的条数（0 = 本次未去重）。
  // ⚠ 只记形状：口令 / TOTP 码 / 邮箱验证码 / pending token / cookie **一律不入 `details`**；
  //   `ip` 只作去重键、**不入账**（见 `portal/src/login-audit.js` 头注）。
  // ⚠ 设计 §9 的粗略草图写 `details={reason, method?}`；实现按现验口径收敛成 `{reason, suppressed_count}`
  //   —— `method` 是成功侧的概念，失败侧无会话、无 method，去重计数才是失败侧真正需要的形状（用户 2026-12-01 现验事实「直接改」）。
  Object.freeze({
    action: 'auth.login_failed', namespace: 'auth', severity: 'high',
    readAudit: 'not_required', labelKey: 'audit.action.auth.login_failed',
    fields: Object.freeze(['reason', 'suppressed_count']),
  }),
  // #986 片 B：审计读面**导出**自身的记账（审计页 CSV 导出）。它读的是别人私域操作记录 ⇒ 每次导出记一行。
  // `filter` 是导出时生效的筛选形状（见 http.js handleAdminAudit）。读面动作，`readAudit: not_required`。
  Object.freeze({
    action: 'admin.audit_exported', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.audit_exported',
    fields: Object.freeze(['rows', 'truncated', 'filter']),
  }),
]);

/** `admin.git_host_created` → `ADMIN_GIT_HOST_CREATED`（点号转下划线后大写）。 */
function constantName(action) {
  return action.toUpperCase().replace(/\./g, '_');
}

/**
 * `action` 常量名 → `action` 字面量的映射，写侧 import 它、不再抄字符串。
 * 例：`ACTIONS.ADMIN_GIT_HOST_CREATED === 'admin.git_host_created'`。
 */
export const ACTIONS = Object.freeze(
  AUDIT_ACTIONS.reduce((acc, entry) => {
    acc[constantName(entry.action)] = entry.action;
    return acc;
  }, {}),
);

const KNOWN = new Set(AUDIT_ACTIONS.map((entry) => entry.action));

/** 是不是已登记的动作名（覆盖闸与读侧筛选用；写侧新动作必须先登记再 import 常量）。 */
export function isKnownAction(action) {
  return KNOWN.has(action);
}

/** 递归重排对象键（数组保序；带 `toJSON` 的值如 Date 原样交给 JSON.stringify 处理）。 */
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object' && typeof value.toJSON !== 'function') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  return value;
}

/**
 * 顺序无关的稳定序列化（PR #989 返修 / issue #986）：对象键**递归排序**后再 `JSON.stringify`，
 * 数组**保序**（数组的序有语义），`null`/标量原样。
 *
 * 为什么需要它：`params` 这类 jsonb 列里**键序无语义**（PG jsonb 本就不按键序比较），
 * 而 `JSON.stringify` 的输出跟 JS 对象的键插入序走——同一个值换一种键插入序，
 * 朴素 `JSON.stringify(a) === JSON.stringify(b)` 会判成「改了」⇒ **没改却记成改了（假账）**。
 * 纯函数、零依赖（本文件会被前端 vite 原样打进浏览器包）。
 */
export function stableStringify(value) {
  return JSON.stringify(canonicalize(value));
}

/**
 * 新旧值差分的**唯一口径**（§3「记什么/不记什么」）。纯函数、零 IO，单测直接钉（不碰 DB）。
 *
 * 只收录 `before[key] !== after[key]` 的键：没变的键不进 `details`——
 * 一条「只是没勾上 enabled」的更新不该把五个字段全量抄一遍，读侧也就看不出「改了啥」。
 *
 * `sensitive` 里的键**只记形状不记值**：返回 `{ changed: true }` 而非 `{from,to}`。
 * 口令 / 密钥 / ticket 这类值一旦 `{from,to}` 回显，就把 §8「脱敏重放」那条红线翻回来了。
 *
 * ⚠ 复杂值（如 jsonb 的 `params`）：把键名放进 `canonical` 即可——这些键的比较改用
 *   `stableStringify(before[k]) === stableStringify(after[k])`（jsonb 键序无语义，键序不同、值相同
 *   必须判「没改」，否则就是假账）；但**输出仍存原值**（`{from: <原对象>, to: <原对象>}`，
 *   不是字符串）。没进 `canonical` 的键一律只认 `!==`——本函数不猜「两个形状不同的对象算不算
 *   相等」，猜就会漂。
 *
 * @param {Record<string, unknown>} before 旧值
 * @param {Record<string, unknown>} after 新值
 * @param {string[]} keys 参与比较的键（其余键一律不看）
 * @param {{sensitive?: string[], canonical?: string[]}} [opts] `sensitive` 中的键只记形状；`canonical` 中的键用 `stableStringify` 比较、输出存原值
 * @returns {Record<string, {from: unknown, to: unknown} | {changed: true}>}
 */
export function changes(before = {}, after = {}, keys = [], { sensitive = [], canonical = [] } = {}) {
  const sensitiveSet = new Set(sensitive);
  const canonicalSet = new Set(canonical);
  const out = {};
  for (const key of keys) {
    const from = before[key];
    const to = after[key];
    const changed = canonicalSet.has(key) ? stableStringify(from) !== stableStringify(to) : from !== to;
    if (changed) {
      out[key] = sensitiveSet.has(key) ? { changed: true } : { from, to };
    }
  }
  return out;
}
