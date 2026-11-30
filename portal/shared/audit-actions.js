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
    fields: Object.freeze(['kind', 'name', 'audience', 'scope', 'enabled']),
  }),
  Object.freeze({
    action: 'admin.macro_template_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.macro_template_updated',
    fields: Object.freeze(['kind', 'name', 'audience', 'scope', 'enabled']),
  }),
  Object.freeze({
    action: 'admin.macro_template_deleted', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', labelKey: 'audit.action.admin.macro_template_deleted',
    fields: Object.freeze(['kind', 'name', 'audience', 'scope', 'enabled']),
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

/**
 * 新旧值差分的**唯一口径**（§3「记什么/不记什么」）。纯函数、零 IO，单测直接钉（不碰 DB）。
 *
 * 只收录 `before[key] !== after[key]` 的键：没变的键不进 `details`——
 * 一条「只是没勾上 enabled」的更新不该把五个字段全量抄一遍，读侧也就看不出「改了啥」。
 *
 * `sensitive` 里的键**只记形状不记值**：返回 `{ changed: true }` 而非 `{from,to}`。
 * 口令 / 密钥 / ticket 这类值一旦 `{from,to}` 回显，就把 §8「脱敏重放」那条红线翻回来了。
 *
 * ⚠ 复杂值（如 jsonb 的 `params`）的比较**由调用方归一化后再传进来**（例如两边都 `JSON.stringify`），
 *   本函数只认 `!==`——它不猜「两个形状不同的对象算不算相等」，猜就会漂。
 *
 * @param {Record<string, unknown>} before 旧值
 * @param {Record<string, unknown>} after 新值
 * @param {string[]} keys 参与比较的键（其余键一律不看）
 * @param {{sensitive?: string[]}} [opts] `sensitive` 中的键只记形状
 * @returns {Record<string, {from: unknown, to: unknown} | {changed: true}>}
 */
export function changes(before = {}, after = {}, keys = [], { sensitive = [] } = {}) {
  const sensitiveSet = new Set(sensitive);
  const out = {};
  for (const key of keys) {
    if (before[key] !== after[key]) {
      out[key] = sensitiveSet.has(key) ? { changed: true } : { from: before[key], to: after[key] };
    }
  }
  return out;
}
