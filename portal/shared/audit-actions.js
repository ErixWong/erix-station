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
    readAudit: 'not_required', why: 'git host 配置写操作，非读他人私域；写侧已同事务记审计。', labelKey: 'audit.action.admin.git_host_created',
    fields: Object.freeze(['name', 'provider', 'base_url', 'mode', 'enabled', 'admin_key_replaced']),
  }),
  Object.freeze({
    action: 'admin.git_host_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'git host 配置写操作，非读他人私域；写侧已同事务记审计。', labelKey: 'audit.action.admin.git_host_updated',
    fields: Object.freeze(['name', 'provider', 'base_url', 'mode', 'enabled', 'admin_key_replaced']),
  }),
  Object.freeze({
    action: 'admin.git_host_deleted', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'git host 配置写操作，非读他人私域；写侧已同事务记审计。', labelKey: 'audit.action.admin.git_host_deleted',
    fields: Object.freeze(['name', 'provider', 'base_url', 'mode', 'enabled', 'admin_key_replaced']),
  }),
  Object.freeze({
    action: 'admin.macro_template_created', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '宏模板写操作，列表读不涉他人私域；写侧同事务记审计。', labelKey: 'audit.action.admin.macro_template_created',
    // ⚠ **不加** `params`：`fields` 是「可能出现的键集」，而 createTemplate 的 details 恒为
    // {kind,name,audience,scope,enabled} 固定形状、从不记 params（create 无差分语义，值面见 macros.js）。
    // 加一个「实际永不出现」的键会让读侧列/覆盖闸（片 C）预期一个从不出现的键 ⇒ 契约失真。
    fields: Object.freeze(['kind', 'name', 'audience', 'scope', 'enabled']),
  }),
  Object.freeze({
    action: 'admin.macro_template_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '宏模板写操作，列表读不涉他人私域；写侧同事务记审计。', labelKey: 'audit.action.admin.macro_template_updated',
    // `params` 参与差分（jsonb ⇒ 比较走 `changes` 的 `canonical` 口径），键序见 `stableStringify`。
    fields: Object.freeze(['kind', 'name', 'params', 'audience', 'scope', 'enabled']),
  }),
  Object.freeze({
    action: 'admin.macro_template_deleted', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '宏模板写操作，列表读不涉他人私域；写侧同事务记审计。', labelKey: 'audit.action.admin.macro_template_deleted',
    fields: Object.freeze(['kind', 'name', 'audience', 'scope', 'enabled']),
  }),
  // ── issue #986 片 A2：LLM 管理面四类写操作（providers / models / block-unblock / budget）。
  // 这些写操作打的是远端 LiteLLM（providers/models/block-unblock）或本地 fde_llm_bindings（budget），
  // 审计一律走 §5 **类 3**（远端已生效 ⇒ `auditBestEffort` best-effort + error 日志）；值面照 §3「只记形状不记值」：
  // **凭据 / api_key 值永不入 details**，只记键名（`credential_keys`）或布尔形状（`credential_rotated`）。
  Object.freeze({
    action: 'admin.llm_provider_created', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'LLM 管理面写操作（远端网关），非读他人私域；§5 类3 best-effort 记账。', labelKey: 'audit.action.admin.llm_provider_created',
    // `credential_keys` 只列 credential_values 的**键名**；值（api_key 等）绝不入账。
    // `base_url_host` 只到 host（`new URL(...).host`）：`base_url` 是全自由串，userinfo / query 都是合法的
    // （`https://user:pass@host/v1?token=…`），整串入账就是把凭据记进审计。不可解析 / 未传 ⇒ null。
    // **没有 `enabled`**：LiteLLM credential 无启停语义（`llm.createProvider` 根本不读这个字段）。
    fields: Object.freeze(['name', 'base_url_host', 'credential_keys']),
  }),
  Object.freeze({
    action: 'admin.llm_provider_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'LLM 管理面写操作（远端网关），非读他人私域；§5 类3 best-effort 记账。', labelKey: 'audit.action.admin.llm_provider_updated',
    // `fields` = 本次 patch 里出现的**键名**；`base_url_changed`/`credential_rotated` 是布尔形状
    // （base_url 值可记但这里只给「改没改」；凭据值一律不记，只给 `credential_rotated`）。
    fields: Object.freeze(['fields', 'base_url_changed', 'credential_rotated']),
  }),
  Object.freeze({
    action: 'admin.llm_provider_deleted', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'LLM 管理面写操作（远端网关），非读他人私域；§5 类3 best-effort 记账。', labelKey: 'audit.action.admin.llm_provider_deleted',
    fields: Object.freeze(['name']),
  }),
  Object.freeze({
    action: 'admin.llm_model_created', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'LLM 模型管理面写操作（远端网关），非读他人私域；§5 类3 best-effort 记账。', labelKey: 'audit.action.admin.llm_model_created',
    // `call_name` = 数据面调用名（顶层 `model_name`，#296 口径）；**不记任何 api key / 凭据**。
    // `call_name` / `provider_id` / `blocked` 均取**创建结果**（不是请求体）：`createModel` 会 trim 模型名，
    // 且调用方给了 `litellm_params` 时请求里的 `provider_id` 不会被采纳成凭据名——记请求体就是记错值。
    // `blocked` 是事实值 `model_info.blocked ?? null`（不用 `!blocked` 反推：`model_info` 缺失时那会记出一个编造的 true）。
    fields: Object.freeze(['model_id', 'provider_id', 'call_name', 'blocked']),
  }),
  Object.freeze({
    action: 'admin.llm_model_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'LLM 模型管理面写操作（远端网关），非读他人私域；§5 类3 best-effort 记账。', labelKey: 'audit.action.admin.llm_model_updated',
    // 与 created 同口径：`blocked` 取 `model_info.blocked ?? null`（事实值，读不到不猜）。
    fields: Object.freeze(['model_id', 'provider_id', 'call_name', 'blocked']),
  }),
  Object.freeze({
    action: 'admin.llm_model_deleted', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'LLM 模型管理面写操作（远端网关），非读他人私域；§5 类3 best-effort 记账。', labelKey: 'audit.action.admin.llm_model_deleted',
    fields: Object.freeze(['model_id']),
  }),
  Object.freeze({
    action: 'admin.llm_model_blocked', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'LLM 模型启停写操作（远端网关），非读他人私域；§5 类3 best-effort 记账。', labelKey: 'audit.action.admin.llm_model_blocked',
    fields: Object.freeze(['model_id']),
  }),
  Object.freeze({
    action: 'admin.llm_model_unblocked', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'LLM 模型启停写操作（远端网关），非读他人私域；§5 类3 best-effort 记账。', labelKey: 'audit.action.admin.llm_model_unblocked',
    fields: Object.freeze(['model_id']),
  }),
  Object.freeze({
    action: 'admin.llm_budget_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'FDE LLM 额度写操作（本地额度表），非读他人私域内容；写侧同事务记审计。', labelKey: 'audit.action.admin.llm_budget_updated',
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
    readAudit: 'not_required', why: '登录失败是写侧安全信号，本身不是读他人私域，无需读面反记账。', labelKey: 'audit.action.auth.login_failed',
    fields: Object.freeze(['reason', 'suppressed_count']),
  }),
  // #986 片 B：审计读面**导出**自身的记账（审计页 CSV 导出）。它读的是别人私域操作记录 ⇒ 每次导出记一行。
  // `filter` 是导出时生效的筛选形状（见 http.js handleAdminAudit）。读面动作，`readAudit: not_required`。
  Object.freeze({
    action: 'admin.audit_exported', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '导出动作已在处理内显式记一行（每次导出记一行），不需 readAudit 反向要求。', labelKey: 'audit.action.admin.audit_exported',
    fields: Object.freeze(['rows', 'truncated', 'filter']),
  }),

  // ══════════════════════════════════════════════════════════════════════
  // issue #986 片 C：全量回填——代码里真实写了 `INSERT INTO audit_log` / `audit(` /
  // `recordAdminAudit(` / `writeUserCreatedAudit(` 的其余动作全部登记（此前只登了片 A/A2/D 的 17 条）。
  // 每条 `fields` 是**从写侧源码逐个核出的 `details` 键集**（不猜）；`severity: 'high'` 只给
  // 安全信号（登录/令牌/凭据/TLS/口令/TOTP/删除），其余 `normal`；`readAudit: 'required'` 只给
  // 「读他人私域内容」的那批 `admin.fde_*` 读端点，其余 `not_required` 并写 `why`。
  // ══════════════════════════════════════════════════════════════════════

  // ── admin.user_*：用户生命周期写操作（`portal/src/admin.js`）。口令/TOTP/删除/下线属安全信号 ⇒ high。
  Object.freeze({
    action: 'admin.user_created', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '建号是写操作，非读他人私域；写侧同事务记审计。', labelKey: 'audit.action.admin.user_created',
    // 值面：`login`/`fde_name` 是身份事实，可记；不含口令/种子。
    fields: Object.freeze(['login', 'fde_name']),
  }),
  Object.freeze({
    action: 'admin.user_reactivated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '复用既存行重激活，是写操作；建号路径同事务记审计。', labelKey: 'audit.action.admin.user_reactivated',
    fields: Object.freeze(['login', 'fde_name', 'reactivated']),
  }),
  Object.freeze({
    action: 'admin.user_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '改用户属性是写操作，非读他人私域；写侧记审计。', labelKey: 'audit.action.admin.user_updated',
    // `changes` = 本次**真正改动**的字段 → `{from,to}`（凭据类字段只记 `{changed:true}`）；
    // 没改的键不进账。它的键集合就是「改了哪些字段」，不再另存 `fields`（一份事实一个源）。
    fields: Object.freeze(['changes']),
  }),
  Object.freeze({
    action: 'admin.user_last_admin_confirmed', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '「最后一个管理员」确认位的留痕，写操作；#648 B 真救下拦截才记。', labelKey: 'audit.action.admin.user_last_admin_confirmed',
    fields: Object.freeze(['confirm_last_admin', 'remaining_active_admins', 'role', 'status']),
  }),
  Object.freeze({
    action: 'admin.user_locale_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '语言偏好写操作，非读他人私域；#828 单独留一行。', labelKey: 'audit.action.admin.user_locale_updated',
    fields: Object.freeze(['locale']),
  }),
  Object.freeze({
    action: 'admin.user_offboarding_started', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '有 FDE 资源用户排队下线，是写操作；只记发起，非读私域。', labelKey: 'audit.action.admin.user_offboarding_started',
    fields: Object.freeze(['user_id', 'fde_name']),
  }),
  // 必修1（issue #986 片 C 二轮）：重试**真写库**（retryOnboarding/retryOffboarding 里
  // `UPDATE … SET state = 'pending'`），不是「只重置不写」——故不豁免，各记一笔 best-effort 审计。
  Object.freeze({
    action: 'admin.onboarding_retried', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '重试把已存在的开户任务重置为待跑（UPDATE fde_onboarding SET state=pending），是真写库；非读他人私域，§5 类3 best-effort 记账。', labelKey: 'audit.action.admin.onboarding_retried',
    fields: Object.freeze(['state']),
  }),
  Object.freeze({
    action: 'admin.offboarding_retried', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '重试把已存在的下线任务重置为待跑（UPDATE fde_offboarding SET state=pending），是真写库；非读他人私域，§5 类3 best-effort 记账。', labelKey: 'audit.action.admin.offboarding_retried',
    fields: Object.freeze(['state']),
  }),
  Object.freeze({
    action: 'admin.user_disabled', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '无资源用户立即禁用，是写操作；用户行永久保留（非硬删）。', labelKey: 'audit.action.admin.user_disabled',
    fields: Object.freeze(['user_id']),
  }),
  Object.freeze({
    action: 'admin.user_password_reset', namespace: 'admin', severity: 'high',
    readAudit: 'not_required', why: '管理员重置口令是安全信号（high），写操作；不记口令值只记发生。', labelKey: 'audit.action.admin.user_password_reset',
    // 无 details（`recordAdminAudit` 默认 `{}`）：重置动作本身即信号，口令明文/哈希一律不入账。
    fields: Object.freeze([]),
  }),
  Object.freeze({
    action: 'admin.user_totp_enroll', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '绑 TOTP 写操作；种子仅本次响应下发、不入账（非 reset 类安全信号，normal）。', labelKey: 'audit.action.admin.user_totp_enroll',
    fields: Object.freeze([]),
  }),
  Object.freeze({
    action: 'admin.user_totp_reset', namespace: 'admin', severity: 'high',
    readAudit: 'not_required', why: '清除 TOTP 是安全信号（绕过二因子），high；不记种子。', labelKey: 'audit.action.admin.user_totp_reset',
    fields: Object.freeze([]),
  }),

  // ── admin.role_*：角色（roles 表）管理写操作（portal/src/admin.js）。
  // 值面只记元数据（name / display_name / description / is_admin），不记任何凭据。
  Object.freeze({
    action: 'admin.role_created', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '角色配置写操作，非读他人私域；写侧同事务记审计。', labelKey: 'audit.action.admin.role_created',
    fields: Object.freeze(['name', 'display_name', 'description', 'is_admin']),
  }),
  Object.freeze({
    action: 'admin.role_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '角色配置写操作，非读他人私域；写侧同事务记审计。', labelKey: 'audit.action.admin.role_updated',
    fields: Object.freeze(['changes']),
  }),
  Object.freeze({
    action: 'admin.role_deleted', namespace: 'admin', severity: 'high',
    readAudit: 'not_required', why: '删除角色是安全相关配置变更（可能影响授权面），写侧同事务记审计；只记元数据。', labelKey: 'audit.action.admin.role_deleted',
    fields: Object.freeze(['name', 'display_name', 'is_admin']),
  }),

  // ── admin.fde_*：管理台**读他人私域内容**的读面留痕（§2 口径，readAudit: required）。
  // 这批是 GET：admin 看别人的目录/会话/文件，必须反记一行；否则「谁在何时读了谁的内容」查无实据。
  Object.freeze({
    action: 'admin.fde_dirs_listed', namespace: 'admin', severity: 'normal',
    readAudit: 'required', labelKey: 'audit.action.admin.fde_dirs_listed',
    fields: Object.freeze(['fde_name', 'item_count']),
  }),
  Object.freeze({
    action: 'admin.fde_sessions_listed', namespace: 'admin', severity: 'normal',
    readAudit: 'required', labelKey: 'audit.action.admin.fde_sessions_listed',
    fields: Object.freeze(['fde_name', 'item_count', 'cwd', 'include_archived']),
  }),
  Object.freeze({
    action: 'admin.fde_session_read', namespace: 'admin', severity: 'normal',
    readAudit: 'required', labelKey: 'audit.action.admin.fde_session_read',
    // 会话详情与事件历史两条 GET 都用这个动作（同形状：读了谁的哪个会话）。
    fields: Object.freeze(['fde_name', 'session_id']),
  }),
  Object.freeze({
    action: 'admin.fde_folded_read', namespace: 'admin', severity: 'normal',
    readAudit: 'required', labelKey: 'audit.action.admin.fde_folded_read',
    fields: Object.freeze(['fde_name', 'session_id', 'round']),
  }),
  Object.freeze({
    action: 'admin.fde_files_tree', namespace: 'admin', severity: 'normal',
    readAudit: 'required', labelKey: 'audit.action.admin.fde_files_tree',
    fields: Object.freeze(['fde_name', 'path', 'item_count']),
  }),
  Object.freeze({
    action: 'admin.fde_file_read', namespace: 'admin', severity: 'normal',
    readAudit: 'required', labelKey: 'audit.action.admin.fde_file_read',
    // 只记 path + mode，不记文件内容（读的是内容，但审计只记「读了哪个」的形状）。
    fields: Object.freeze(['fde_name', 'path', 'mode']),
  }),
  Object.freeze({
    action: 'admin.fde_ports_listed', namespace: 'admin', severity: 'normal',
    readAudit: 'required', labelKey: 'audit.action.admin.fde_ports_listed',
    // 读某台 FDE 的端口分配 = 读他人资源 ⇒ required。
    fields: Object.freeze(['fde_name', 'item_count']),
  }),
  // 端口**改块（搬迁）**是 POST 写操作，非 GET 读面 ⇒ not_required（readAudit 是读面概念，写侧不受其约束）。
  Object.freeze({
    action: 'admin.fde_ports_block_moved', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '端口改块搬迁是 POST 写操作，非读他人私域内容；仅真搬了才记。', labelKey: 'audit.action.admin.fde_ports_block_moved',
    fields: Object.freeze(['fde_name', 'from_block_start', 'to_block_start', 'released_allocations', 'inserted_allocations', 'revoked_grants']),
  }),
  // 号池占用总览读的是**平台全局快照**（不是某个特定他人的私域），故 not_required；仍在 GET 处理内主动记一行。
  Object.freeze({
    action: 'admin.preview_ports_usage_listed', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '读的是平台号池全局快照，非某个他人的私域内容；已在 GET 处理内主动记一行。', labelKey: 'audit.action.admin.preview_ports_usage_listed',
    fields: Object.freeze(['total_blocks', 'free_count', 'occupied_block_count', 'limit']),
  }),
  // FDE provision 是 POST 写操作（管理员建了一张 FDE 网络 + 一台容器）——属 §2 必须审计的变更；
  //   写侧不受 readAudit 约束，故 not_required（不是「读他人私域」，是建资源）。失败侧另有
  //   provisioner 的 fde.network_create_failed；成功侧只在这一处记，details 只记形状（网络/子网/容器名/状态/来源），无凭据。
  Object.freeze({
    action: 'admin.fde_provisioned', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '管理员 provision 建 FDE 网络+容器是 POST 写操作，非读他人私域内容；只记资源形状，不含凭据。', labelKey: 'audit.action.admin.fde_provisioned',
    fields: Object.freeze(['fde_name', 'network', 'subnet', 'container', 'status', 'git_provider']),
  }),

  // ── admin 凭据 / 密钥类写操作（安全信号 ⇒ high）。凭据值一律不入账，只记形状。
  Object.freeze({
    action: 'admin.git_credential_set', namespace: 'admin', severity: 'high',
    readAudit: 'not_required', why: '设 FDE git 凭据是安全信号（high）；token 明文绝不入 details。', labelKey: 'audit.action.admin.git_credential_set',
    fields: Object.freeze(['fde_name', 'host']),
  }),
  Object.freeze({
    action: 'admin.git_credential_deleted', namespace: 'admin', severity: 'high',
    readAudit: 'not_required', why: '删 FDE git 凭据是安全信号（high）；只记 host + 是否真删。', labelKey: 'audit.action.admin.git_credential_deleted',
    fields: Object.freeze(['fde_name', 'host', 'deleted']),
  }),
  // ── MCP 平台配置面（issue #1237 切片 2a-1；`portal/src/mcp-platform.js` 写侧同事务记账）。
  // 值面红线（设计契约 §7）：凭据值/URL 全文/查询串永不入 details，只记字段名、槽名与主机名。
  Object.freeze({
    action: 'admin.mcp_server_created', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'MCP 服务器配置写操作，非读他人私域；写侧同事务记审计。', labelKey: 'audit.action.admin.mcp_server_created',
    // `url_host` 只到 host（不是整条 URL：query 里可能有 token）；`credential_slots` 只列槽名、不含值。
    fields: Object.freeze(['mark', 'name', 'url_host', 'credential_slots']),
  }),
  Object.freeze({
    action: 'admin.mcp_server_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'MCP 服务器配置写操作，非读他人私域；写侧同事务记审计。', labelKey: 'audit.action.admin.mcp_server_updated',
    // `changed` 是本次变化字段的**名字**列表（mark/name/description/url/protocol/timeout_ms/credentials），不含值。
    fields: Object.freeze(['changed']),
  }),
  Object.freeze({
    action: 'admin.mcp_server_deleted', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'MCP 服务器配置写操作，非读他人私域；写侧同事务记审计。', labelKey: 'audit.action.admin.mcp_server_deleted',
    fields: Object.freeze(['mark']),
  }),
  Object.freeze({
    action: 'admin.mcp_server_enabled', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'MCP 服务器启停写操作，非读他人私域；写侧同事务记审计。', labelKey: 'audit.action.admin.mcp_server_enabled',
    fields: Object.freeze(['mark', 'enabled']),
  }),
  Object.freeze({
    action: 'admin.mcp_server_disabled', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'MCP 服务器启停写操作，非读他人私域；写侧同事务记审计。', labelKey: 'audit.action.admin.mcp_server_disabled',
    fields: Object.freeze(['mark', 'enabled']),
  }),
  Object.freeze({
    action: 'admin.mcp_credential_set', namespace: 'admin', severity: 'high',
    readAudit: 'not_required', why: '写 MCP 平台敏感请求头值是安全信号（high）；只记 {key, set}，值/长度/哈希绝不入账。', labelKey: 'audit.action.admin.mcp_credential_set',
    fields: Object.freeze(['key', 'set']),
  }),
  Object.freeze({
    action: 'admin.mcp_credential_cleared', namespace: 'admin', severity: 'high',
    readAudit: 'not_required', why: '删 MCP 平台敏感请求头是安全信号（high）；只记 {key, set:false}。', labelKey: 'audit.action.admin.mcp_credential_cleared',
    fields: Object.freeze(['key', 'set']),
  }),
  Object.freeze({
    action: 'admin.mcp_grant_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'MCP 授权矩阵写操作，非读他人私域；写侧同事务记审计。', labelKey: 'audit.action.admin.mcp_grant_updated',
    fields: Object.freeze(['role_id', 'server_id', 'allowed']),
  }),
  Object.freeze({
    action: 'admin.mcp_logs_cleared', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'MCP 调用历史清理写操作（只记删除计数，不含任何 payload）；写侧同事务记审计。', labelKey: 'audit.action.admin.mcp_logs_cleared',
    fields: Object.freeze(['server_id', 'deleted']),
  }),
  // ── issue #1237 切片 2a-2：连通性测试 / 工具刷新（写服务器行 + 调用历史，同事务记审计）。
  Object.freeze({
    action: 'admin.mcp_server_tested', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'MCP 服务器连通性测试写操作（写 last_check_* 与一条调用历史）；不记凭据值/报文。', labelKey: 'audit.action.admin.mcp_server_tested',
    // `error_code` 仅失败时出现。
    fields: Object.freeze(['server_id', 'mark', 'ok', 'error_code']),
  }),
  Object.freeze({
    action: 'admin.mcp_tools_refreshed', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'MCP 服务器工具缓存刷新写操作（写 tools_cache 与一条调用历史）；只记工具个数。', labelKey: 'audit.action.admin.mcp_tools_refreshed',
    fields: Object.freeze(['server_id', 'mark', 'tool_count']),
  }),

  // ── admin 平台配置写操作（本地单行配置，同事务记审计）。
  Object.freeze({
    action: 'admin.runtime_settings_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '运行时设置写操作，类1同事务记审计；非读他人私域。', labelKey: 'audit.action.admin.runtime_settings_updated',
    // `previous_value` 让「改了什么」可读旧值（§3 新旧值口径）。
    fields: Object.freeze(['key', 'value', 'previous_value']),
  }),
  Object.freeze({
    action: 'admin.upload_settings_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '上传上限写操作，类1同事务记审计；非读他人私域。', labelKey: 'audit.action.admin.upload_settings_updated',
    fields: Object.freeze(['max_file_bytes', 'previous_max_bytes', 'previous_source']),
  }),
  Object.freeze({
    action: 'admin.platform_prompts_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '平台提示词写操作，类1同事务记审计；只记 sha/字节数不记全文。', labelKey: 'audit.action.admin.platform_prompts_updated',
    // 只记形状：`text_sha256`/`previous_sha256` + 字节数，绝不把 addendum/override 全文抄进账。
    fields: Object.freeze(['field', 'text_bytes', 'text_sha256', 'previous_bytes', 'previous_sha256']),
  }),

  // ── admin 邮件 / TLS / capability 市场写操作。
  Object.freeze({
    action: 'admin.mail_settings_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: 'SMTP 配置写操作；口令明文不入账，只记改了哪些键 + 口令是否变。', labelKey: 'audit.action.admin.mail_settings_updated',
    fields: Object.freeze(['changed', 'password_changed', 'transport']),
  }),
  Object.freeze({
    action: 'admin.mail_test_sent', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '发测试邮件成功；不含正文/口令，只记收件人与时刻。', labelKey: 'audit.action.admin.mail_test_sent',
    fields: Object.freeze(['to', 'at']),
  }),
  Object.freeze({
    action: 'admin.mail_test_failed', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '发测试邮件失败；只记 reason 摘要，不含正文/口令。', labelKey: 'audit.action.admin.mail_test_failed',
    fields: Object.freeze(['to', 'at', 'reason']),
  }),
  Object.freeze({
    action: 'admin.tls_updated', namespace: 'admin', severity: 'high',
    readAudit: 'not_required', why: '换 TLS 证书是安全信号（high）；只有元数据，PEM/私钥绝不入账。', labelKey: 'audit.action.admin.tls_updated',
    fields: Object.freeze(['subjectCN', 'sans', 'fingerprintSha256', 'notAfter', 'backupCreated', 'chainWarnings']),
  }),
  Object.freeze({
    action: 'admin.tls_rolled_back', namespace: 'admin', severity: 'high',
    readAudit: 'not_required', why: '回滚 TLS 证书是安全信号（high）；只回滚不产生新备份（backupCreated 恒 false）。', labelKey: 'audit.action.admin.tls_rolled_back',
    fields: Object.freeze(['subjectCN', 'sans', 'fingerprintSha256', 'notAfter', 'backupCreated']),
  }),
  Object.freeze({
    action: 'admin.capability_created', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '能力市场上架写操作；只记账面事实，不含包内容/base64。', labelKey: 'audit.action.admin.capability_created',
    fields: Object.freeze(['id', 'version', 'state', 'security_score']),
  }),
  // 模板字面量 `admin.capability_${publish|retire}`（`http.js` 的 `adminMarketStateMatch`）展开成下面两条真名。
  Object.freeze({
    action: 'admin.capability_publish', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '能力发布（draft→published）写操作；只记 id + 状态。', labelKey: 'audit.action.admin.capability_publish',
    fields: Object.freeze(['id', 'state']),
  }),
  Object.freeze({
    action: 'admin.capability_retire', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '能力退役（→retired）写操作；只记 id + 状态。', labelKey: 'audit.action.admin.capability_retire',
    fields: Object.freeze(['id', 'state']),
  }),
  Object.freeze({
    action: 'admin.capability_updated', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '能力更新写操作；`has_bundle` 区分「只改文案」与「出了新版」。', labelKey: 'audit.action.admin.capability_updated',
    fields: Object.freeze(['id', 'version', 'has_bundle']),
  }),
  Object.freeze({
    action: 'admin.capability_secrets_updated', namespace: 'admin', severity: 'high',
    readAudit: 'not_required', why: '写能力凭据槽是安全信号（high）；只记改了哪几个槽 + 作用域，绝不记值/长度。', labelKey: 'audit.action.admin.capability_secrets_updated',
    fields: Object.freeze(['scope', 'fde_id', 'names', 'changed']),
  }),

  // ── admin 路由面（生成拒绝 / 漂移 / 漂移恢复）：只记文件名/阶段/sha8/字节数，绝不记内容。
  Object.freeze({
    action: 'admin.routes_generation_rejected', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '路由生成被拒的运维留痕；红线只允许 file/stage/reason/count，不记内容。', labelKey: 'audit.action.admin.routes_generation_rejected',
    fields: Object.freeze(['file', 'stage', 'reason', 'count']),
  }),
  Object.freeze({
    action: 'admin.routes_drift_detected', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '路由文件漂移被检出的运维留痕；只记 sha8/字节数，不记文件内容。', labelKey: 'audit.action.admin.routes_drift_detected',
    // `mode_*`/`owner_*` 仅在有期望值比对时才出现（见 `routesdrift.driftAuditDetails`）。
    fields: Object.freeze(['file', 'kind', 'stage', 'sha_before8', 'sha_after8', 'bytes', 'mode_expected', 'mode_actual', 'owner_expected', 'owner_actual']),
  }),
  Object.freeze({
    action: 'admin.routes_drift_cleared', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '上一轮漂移本轮恢复干净的运维留痕；同 detected 形状。', labelKey: 'audit.action.admin.routes_drift_cleared',
    fields: Object.freeze(['file', 'kind', 'stage', 'sha_before8', 'sha_after8', 'bytes', 'mode_expected', 'mode_actual', 'owner_expected', 'owner_actual']),
  }),

  // ── auth 命名空间：令牌 / 邮箱验证码 / 转发鉴权 / 预览票 / 登录成功。
  Object.freeze({
    action: 'auth.token_created', namespace: 'auth', severity: 'high',
    readAudit: 'not_required', why: '代 FDE 签发 API 令牌是安全信号（high）；记 hash 不记令牌明文。', labelKey: 'audit.action.auth.token_created',
    fields: Object.freeze(['token_id', 'name', 'user']),
  }),
  Object.freeze({
    action: 'auth.token_revoked', namespace: 'auth', severity: 'high',
    readAudit: 'not_required', why: '吊销 API 令牌是安全信号（high）；只记 token_id/name/user。', labelKey: 'audit.action.auth.token_revoked',
    fields: Object.freeze(['token_id', 'name', 'user']),
  }),
  Object.freeze({
    action: 'auth.csrf_denied', namespace: 'auth', severity: 'high',
    readAudit: 'not_required', why: 'CSRF 拒绝本身就是安全信号（high）；§2 明列的「本身就是信号的拒绝」。', labelKey: 'audit.action.auth.csrf_denied',
    fields: Object.freeze([]),
  }),
  Object.freeze({
    action: 'auth.login_malformed_hash', namespace: 'auth', severity: 'normal',
    readAudit: 'not_required', why: '登录哈希格式非法的拒绝留痕（未认证面）；不记哈希原文，只记 login。', labelKey: 'audit.action.auth.login_malformed_hash',
    fields: Object.freeze(['login']),
  }),
  Object.freeze({
    action: 'auth.login_success', namespace: 'auth', severity: 'normal',
    readAudit: 'not_required', why: '登录成功（写侧）；非读他人私域。与 `auth.login_failed` 成对。', labelKey: 'audit.action.auth.login_success',
    fields: Object.freeze(['login', 'factors', 'passwordless', 'at']),
  }),
  Object.freeze({
    action: 'auth.forward_auth', namespace: 'auth', severity: 'normal',
    readAudit: 'not_required', why: '每次转发鉴权判定都记（§2.7）；不记 ticket/cookie 明文与 query，只记 path。', labelKey: 'audit.action.auth.forward_auth',
    fields: Object.freeze(['uri', 'method', 'exposure', 'result', 'grant_kind', 'subject_id', 'issuer_id', 'grant_id']),
  }),
  Object.freeze({
    action: 'auth.preview_ticket_issued', namespace: 'auth', severity: 'normal',
    readAudit: 'not_required', why: '签发预览票写操作；记 hash 前缀不记票明文。', labelKey: 'audit.action.auth.preview_ticket_issued',
    fields: Object.freeze(['grant_kind', 'allocation_id', 'port', 'token_hash_prefix', 'expires_at']),
  }),
  Object.freeze({
    action: 'auth.email_code_sent', namespace: 'auth', severity: 'normal',
    readAudit: 'not_required', why: '邮箱验证码下发写侧留痕；记脱敏收件人 + 码哈希前缀，绝不出现明文码。', labelKey: 'audit.action.auth.email_code_sent',
    fields: Object.freeze(['login', 'email_hint', 'code_hash_prefix', 'expires_at', 'at']),
  }),
  Object.freeze({
    action: 'auth.email_code_verified', namespace: 'auth', severity: 'normal',
    readAudit: 'not_required', why: '邮箱验证码校验通过（写侧）；不记码，只记 method/at。', labelKey: 'audit.action.auth.email_code_verified',
    fields: Object.freeze(['login', 'method', 'at']),
  }),
  Object.freeze({
    action: 'auth.email_code_failed', namespace: 'auth', severity: 'normal',
    readAudit: 'not_required', why: '邮箱通道失败（发信失败 / 校验不可用）；只记 reason，不记码。', labelKey: 'audit.action.auth.email_code_failed',
    fields: Object.freeze(['login', 'reason', 'at']),
  }),
  // #1034：自助重设口令（忘记口令）。两条都与登录邮箱码同族，但 **fields 里一个与码有关的键都没有**：
  // 这枚码能直接改口令（登录码只能登进去），所以连 12 位哈希前缀也不记——外泄面越小越好。
  Object.freeze({
    action: 'auth.password_reset_requested', namespace: 'auth', severity: 'normal',
    readAudit: 'not_required', why: '重设口令验证码下发（未认证面）；只记 login/sent/reason（四种不发信分叉靠 reason 区分，响应上看不出来），绝不记码。', labelKey: 'audit.action.auth.password_reset_requested',
    fields: Object.freeze(['login', 'sent', 'reason']),
  }),
  Object.freeze({
    action: 'auth.password_reset_completed', namespace: 'auth', severity: 'high',
    readAudit: 'not_required', why: '口令被本人重设且全量会话吊销（安全信号 high）；不记口令也不记码，只记 login。', labelKey: 'audit.action.auth.password_reset_completed',
    fields: Object.freeze(['login']),
  }),

  // ── user 命名空间：自助改密 + 用户面能力市场动作。
  Object.freeze({
    action: 'user.password_changed', namespace: 'user', severity: 'normal',
    readAudit: 'not_required', why: '本人自助改密（写侧）；actor 是本人，非读他人私域。', labelKey: 'audit.action.user.password_changed',
    fields: Object.freeze(['login', 'self_service', 'sessions_revoked']),
  }),
  // 模板字面量 `user.capability_${install|uninstall|enabled}`（`http.js` marketActionMatch）展开成下面三条真名。
  Object.freeze({
    action: 'user.capability_install', namespace: 'user', severity: 'normal',
    readAudit: 'not_required', why: '用户面装能力写操作；只记结果与版本，不记磁盘路径。', labelKey: 'audit.action.user.capability_install',
    fields: Object.freeze(['changed', 'version', 'enabled']),
  }),
  Object.freeze({
    action: 'user.capability_uninstall', namespace: 'user', severity: 'normal',
    readAudit: 'not_required', why: '用户面卸能力写操作；只记结果与版本。', labelKey: 'audit.action.user.capability_uninstall',
    fields: Object.freeze(['changed', 'version', 'enabled']),
  }),
  Object.freeze({
    action: 'user.capability_enabled', namespace: 'user', severity: 'normal',
    readAudit: 'not_required', why: '用户面启用/停用能力写操作；只记结果与版本。', labelKey: 'audit.action.user.capability_enabled',
    fields: Object.freeze(['changed', 'version', 'enabled']),
  }),

  // ── llm 命名空间：FDE 侧 LLM 配置（绑定）写操作。
  Object.freeze({
    action: 'llm.config_updated', namespace: 'llm', severity: 'normal',
    readAudit: 'not_required', why: 'FDE LLM 绑定写操作；记模型名/虚拟 key 动作形状，不记 api key 值。', labelKey: 'audit.action.llm.config_updated',
    fields: Object.freeze(['fde_name', 'provider_id', 'main_model', 'embedding_model', 'vision_model', 'virtual_key_action', 'virtual_key_rotated']),
  }),
  Object.freeze({
    action: 'llm.config_deleted', namespace: 'llm', severity: 'normal',
    readAudit: 'not_required', why: 'FDE LLM 绑定删除写操作；只记 fde_name。', labelKey: 'audit.action.llm.config_deleted',
    fields: Object.freeze(['fde_name']),
  }),

  // ── run / approval 命名空间：runner 领取 / 收尾 / 释放、审批创建（`internal.js`，best-effort）。
  Object.freeze({
    action: 'run.claim', namespace: 'run', severity: 'normal',
    readAudit: 'not_required', why: 'runner 领取任务的运行时事件；target=run.id，非读他人私域。', labelKey: 'audit.action.run.claim',
    fields: Object.freeze(['attempt']),
  }),
  Object.freeze({
    action: 'run.finish', namespace: 'run', severity: 'normal',
    readAudit: 'not_required', why: '任务收尾的运行时事件；只记状态与队列态。', labelKey: 'audit.action.run.finish',
    fields: Object.freeze(['state', 'queue_status']),
  }),
  Object.freeze({
    action: 'run.release', namespace: 'run', severity: 'normal',
    readAudit: 'not_required', why: '任务释放的运行时事件；只记 reason/outcome。', labelKey: 'audit.action.run.release',
    fields: Object.freeze(['reason', 'outcome']),
  }),
  Object.freeze({
    action: 'approval.create', namespace: 'approval', severity: 'normal',
    readAudit: 'not_required', why: '审批请求创建的运行时事件；只记 run_id/tool_call_id。', labelKey: 'audit.action.approval.create',
    fields: Object.freeze(['run_id', 'tool_call_id']),
  }),

  // ── container / network / fde 命名空间：provisioner 自愈与失败留痕（actor NULL）。
  Object.freeze({
    action: 'container.orphan_removed', namespace: 'container', severity: 'normal',
    readAudit: 'not_required', why: '孤儿容器清理的运维事件；只记 reason，非读他人私域。', labelKey: 'audit.action.container.orphan_removed',
    fields: Object.freeze(['reason']),
  }),
  Object.freeze({
    action: 'network.orphan_removed', namespace: 'network', severity: 'normal',
    readAudit: 'not_required', why: '孤儿网络清理的运维事件；只记 reason。', labelKey: 'audit.action.network.orphan_removed',
    fields: Object.freeze(['reason']),
  }),
  Object.freeze({
    action: 'fde.network_create_failed', namespace: 'fde', severity: 'normal',
    readAudit: 'not_required', why: '建 FDE 网络失败的运维留痕（#953）；本层无凭据，details 无密钥。', labelKey: 'audit.action.fde.network_create_failed',
    fields: Object.freeze(['fde', 'network', 'subnet', 'status', 'docker_message']),
  }),

  // ── application-shelf 应用注册表（#1244 切片 3，docs/design/application-shelf.md §3.1/§13）。
  // 写侧全在 `portal/src/applications.js`：事务内的变更与账同生共死（审计失败即回滚）；
  // details 只记形状与计数，**不记目录绝对路径**（坐标红线）与正文。
  Object.freeze({
    action: 'user.application_created', namespace: 'user', severity: 'normal',
    readAudit: 'not_required', why: 'FDE 建自己的应用（注册行 + 目录）；actor 是本人，非读他人私域。', labelKey: 'audit.action.user.application_created',
    fields: Object.freeze(['kind', 'display_name', 'status']),
  }),
  Object.freeze({
    action: 'user.application_updated', namespace: 'user', severity: 'normal',
    readAudit: 'not_required', why: '属主改自己的应用元数据（display_name/icon/summary）；actor 是本人，非读他人私域。', labelKey: 'audit.action.user.application_updated',
    // `changes` = `shared/audit-actions.js#changes` 的新旧差分（只收变化键；无变化不记账）。
    fields: Object.freeze(['changes']),
  }),
  Object.freeze({
    action: 'user.application_archived', namespace: 'user', severity: 'normal',
    readAudit: 'not_required', why: '属主软归档自己的应用（保留行与文件）；actor 是本人，非读他人私域。', labelKey: 'audit.action.user.application_archived',
    // `from_status` = 归档前状态（真值只在这一处留，恢复不回读它）；`runs_cancelled` = 归档时取消的活跃 run 数。
    fields: Object.freeze(['from_status', 'runs_cancelled']),
  }),
  Object.freeze({
    action: 'user.application_restored', namespace: 'user', severity: 'normal',
    readAudit: 'not_required', why: '属主从归档恢复自己的应用；actor 是本人，非读他人私域。', labelKey: 'audit.action.user.application_restored',
    fields: Object.freeze(['to_status']),
  }),
  Object.freeze({
    action: 'admin.application_hard_deleted', namespace: 'admin', severity: 'high',
    readAudit: 'not_required', why: '管理员硬删（写侧破坏性动作，severity=high）；details 只记形状与处置计数（目录处置/会话数/子表条数），非读他人私域。', labelKey: 'audit.action.admin.application_hard_deleted',
    fields: Object.freeze(['kind', 'owner_user_id', 'fde_name', 'directory', 'sessions', 'purged']),
  }),
  Object.freeze({
    action: 'admin.fde_applications_listed', namespace: 'admin', severity: 'normal',
    readAudit: 'required', labelKey: 'audit.action.admin.fde_applications_listed',
    fields: Object.freeze(['fde_name', 'item_count']),
  }),
  // ── application-shelf kind 跃迁 + 审批 + 文档门禁/应用文档（#1244 切片 5，docs/design/application-shelf.md §8.1–§8.2.1）。
  // 写侧全在 `portal/src/application-transitions.js`：事务内的变更与账同生共死（审计失败即回滚）；
  // details 只记形状与 id/sha（不记文档正文、不记目录绝对路径——坐标红线）。
  // 审批动作归 `user` 命名空间的理由（§4.2）：「审批是业务逻辑，不是系统配置」——主管/管理员在**业务面**行使裁决，
  // 不是管理台配置动作；approver_kind 区分两格资格，读侧可读。
  Object.freeze({
    action: 'user.application_transition_requested', namespace: 'user', severity: 'normal',
    readAudit: 'not_required', why: '属主申请 kind 跃迁（确定性检查 + 钉 commit + 门禁评估都在这一步落账）；actor 是属主本人，非读他人私域。', labelKey: 'audit.action.user.application_transition_requested',
    // `docs_gate` 三态：passed / failed / not_applicable（playground→idea 无门禁）；`docs_gate_failures` 是
    // `"<doc_type>:<reason>"` 的形状串（reason ∈ missing|empty|stale|no_commit），**不记文档正文**。
    fields: Object.freeze(['application_id', 'kind', 'pinned_commit_sha', 'docs_gate', 'docs_gate_failures', 'duplicate_check', 'duplicate_override']),
  }),
  Object.freeze({
    action: 'user.application_transition_decided', namespace: 'user', severity: 'normal',
    readAudit: 'not_required', why: '主管/管理员在业务面裁决跃迁（批准翻 applications.kind，拒绝保留原 kind；禁止自批在写侧挡）；actor 是裁决人本人，非读他人私域。', labelKey: 'audit.action.user.application_transition_decided',
    // `approver_kind`：supervisor | admin（两格资格在写侧各自验过）；`kind_after` = 裁决后的应用 kind（拒绝=原 kind）。
    fields: Object.freeze(['application_id', 'kind', 'decision', 'kind_after', 'approver_kind', 'pinned_commit_sha', 'docs_gate', 'duplicate_check']),
  }),
  Object.freeze({
    action: 'user.application_doc_updated', namespace: 'user', severity: 'normal',
    readAudit: 'not_required', why: '属主写自己的应用文档（UI 或 owner-agent 工具；每次更新另追追加式修订行）；actor 是属主本人，非读他人私域。', labelKey: 'audit.action.user.application_doc_updated',
    // `action` 子字段：created | updated；只记 `content_sha256`（形状），**不记正文**。
    fields: Object.freeze(['application_id', 'doc_type', 'action', 'content_sha256', 'source_commit', 'updated_by_kind']),
  }),
  Object.freeze({
    action: 'user.application_doc_conflict', namespace: 'user', severity: 'normal',
    readAudit: 'not_required', why: '乐观并发冲突（base_sha256 与现行不符）：新内容存为提案修订、现行行不动，留痕供属主复核；非读他人私域。', labelKey: 'audit.action.user.application_doc_conflict',
    fields: Object.freeze(['application_id', 'doc_type', 'base_sha256', 'current_sha256', 'proposal_revision_id']),
  }),

  // ── application-shelf 切片 9（#1244：业务 dashboard + 运维视图 + 平台事件收件箱，§3.6/§4.3/§4.4）。
  // 事件收件箱的列表读的是**平台自身的运维账**（非某个他人的私域）：照 `admin.preview_ports_usage_listed`
  // 先例登记为 not_required，但 GET 处理内仍主动记一行（吞错腿，`platform-events.listEvents`）。
  Object.freeze({
    action: 'admin.events_listed', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '事件收件箱读的是平台自身的事件账（非某个他人的私域内容）；已在 GET 处理内主动记一行。', labelKey: 'audit.action.admin.events_listed',
    // details 只记过滤形状与条数，不记事件正文。
    fields: Object.freeze(['item_count', 'status', 'severity', 'source']),
  }),
  // 事件处置三条是 POST 写操作（写侧在 `platform-events.js`，状态变更与账同事务，审计失败即回滚）。
  // §3.6 明文 Resolution/dismissal is audited；ack 也记（它是收件箱归属人的变更）。
  // details 只记 id/形状与处置备注（note 是 admin 写的处置说明，与 release 的 decision_note 同类，可入账）。
  Object.freeze({
    action: 'admin.event_acknowledged', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '管理员确认事件是 POST 写操作（记 acknowledged_by/at）；非读他人私域，写侧同事务记审计。', labelKey: 'audit.action.admin.event_acknowledged',
    fields: Object.freeze(['event_id', 'type', 'severity', 'note']),
  }),
  Object.freeze({
    action: 'admin.event_resolved', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '管理员解决事件是 POST 写操作（§3.6：处置必须留审计）；非读他人私域，写侧同事务记审计。', labelKey: 'audit.action.admin.event_resolved',
    fields: Object.freeze(['event_id', 'type', 'severity', 'note']),
  }),
  Object.freeze({
    action: 'admin.event_dismissed', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '管理员驳回/忽略事件是 POST 写操作（§3.6：处置必须留审计）；非读他人私域，写侧同事务记审计。', labelKey: 'audit.action.admin.event_dismissed',
    fields: Object.freeze(['event_id', 'type', 'severity', 'note']),
  }),
  // 运维视图三条读口（§4.4）：健康/告警读平台全局运维账 ⇒ not_required 但处理内主动记一行；
  // 按 FDE 的资源视图读的是**他人资源**（磁盘用量/仓库/端口/容器）⇒ 与 `admin.fde_ports_listed` 同口径
  // 登记 required（读反记账在 `ops-view.opsFdes`，details 只记条数，不记路径）。
  Object.freeze({
    action: 'admin.ops_health_viewed', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '读的是平台全局健康快照（非某个他人的私域内容）；已在 GET 处理内主动记一行。', labelKey: 'audit.action.admin.ops_health_viewed',
    fields: Object.freeze([]),
  }),
  Object.freeze({
    action: 'admin.ops_warnings_viewed', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '读的是平台全局运维告警快照（非某个他人的私域内容）；已在 GET 处理内主动记一行。', labelKey: 'audit.action.admin.ops_warnings_viewed',
    fields: Object.freeze(['item_count']),
  }),
  Object.freeze({
    action: 'admin.fde_resources_viewed', namespace: 'admin', severity: 'normal',
    readAudit: 'required', labelKey: 'audit.action.admin.fde_resources_viewed',
    // 读每 FDE 的资源用量 = 读他人资源（与 admin.fde_ports_listed 同口径）；只记条数，不记路径/字节值。
    fields: Object.freeze(['fde_count']),
  }),

  // ── application-shelf 切片 6（#1244/#1387，docs/design/application-shelf.md §5.2/§8.6）：主管只读副本撤销。
  // 写侧 = `portal/src/projects-ro.js#revokeReadonlyAccess` 的第④步（撤了哪些、停了哪些 run）。
  // ⚠ details 只记形状与计数（reason / 两个 id / run 计数 / 步骤序列），无路径、无正文、无凭据。
  Object.freeze({
    action: 'projects_ro.revoke', namespace: 'projects_ro', severity: 'normal',
    readAudit: 'not_required', why: '主管撤销对整个下级（或单应用）的只读访问（写侧动作：取消活跃 run + 移除拷贝）；actor 是主管本人，details 只记撤销形状与计数，非读他人私域。', labelKey: 'audit.action.projects_ro.revoke',
    fields: Object.freeze(['reason', 'report_user_id', 'application_id', 'stopped_runs', 'steps']),
  }),

  // ── internal 命名空间：MCP 平台调用 / 策略拒绝（actor NULL，best-effort，不记 args）。
  // 旧 MCP hub 的 `internal.mcp_servers_resolved` / `internal.mcp_hub_call` 已随切片 5 退役删除。
  // 旧 MCP hub 的 `capability_policy_denied`（无点号裸名）也已随切片 5 退役删除。
  // issue #1237 切片 2a-2：MCP 平台策略拒绝（internal 调用面）。
  // ⚠ 只记 `{fde, mark, tool, reason}`——**绝不记 args**（参数体可能带用户数据，而审计是长期留存面）。
  Object.freeze({
    action: 'mcp_policy_denied', namespace: 'internal', severity: 'normal',
    readAudit: 'not_required', why: 'MCP 平台调用被策略拒绝的 403 留痕；只记 fde/mark/tool/reason，不记 args、不记凭据值。', labelKey: 'audit.action.mcp_policy_denied',
    fields: Object.freeze(['fde', 'mark', 'tool', 'reason']),
  }),

  // ── agent_api 命名空间：对外 Agent 能力面（`/api/agent/*`，issue #1356 / 评审 cp-2612310958-m6d9g5 #6）。
  // 三个写侧变更（建会话 / 发消息起 run / 取消 run）必须在各自业务事务内同事务记账；
  // ⚠ details 只放 id 与计数——**绝不放 API token 明文、工具入参/结果与会话正文**（审计是管理员可读的长期留存面）。
  Object.freeze({
    action: 'agent_api.session_created', namespace: 'agent_api', severity: 'normal',
    readAudit: 'not_required', why: '外部 token 建 agent-api 会话；target=session_id，details 只记 id 与工具条数，不记正文/凭据。', labelKey: 'audit.action.agent_api.session_created',
    fields: Object.freeze(['session_id', 'run_id', 'tools_count']),
  }),
  Object.freeze({
    action: 'agent_api.message_posted', namespace: 'agent_api', severity: 'normal',
    readAudit: 'not_required', why: '外部 token 向 agent-api 会话发消息并起新 run；只记 id 与工具条数。', labelKey: 'audit.action.agent_api.message_posted',
    fields: Object.freeze(['session_id', 'run_id', 'tools_count']),
  }),
  Object.freeze({
    action: 'agent_api.run_cancelled', namespace: 'agent_api', severity: 'normal',
    readAudit: 'not_required', why: '外部 token 取消 agent-api 会话上的活跃 run；target=run_id，details 记 session_id。', labelKey: 'audit.action.agent_api.run_cancelled',
    fields: Object.freeze(['session_id', 'run_id']),
  }),
  Object.freeze({
    action: 'agent_api.tool_call', namespace: 'agent_api', severity: 'normal',
    readAudit: 'not_required', why: 'portal 执行体把一次 caller 工具调用落成中继账（pending 行 + 同 seq 事件）；target=call_id，details 只记 id 与工具名，**不记 args 正文**（§6.4：审计是长期留存面）。', labelKey: 'audit.action.agent_api.tool_call',
    fields: Object.freeze(['session_id', 'run_id', 'call_id', 'tool']),
  }),
  Object.freeze({
    action: 'agent_api.tool_result', namespace: 'agent_api', severity: 'normal',
    readAudit: 'not_required', why: '外部 token 回带一个 caller 工具结果（CAS pending→done|error）或迟到结果被拒（status=timeout/cancelled）；target=call_id，details 只记 id/status/ok，不记结果正文。', labelKey: 'audit.action.agent_api.tool_result',
    fields: Object.freeze(['session_id', 'run_id', 'call_id', 'status', 'ok']),
  }),
  Object.freeze({
    action: 'agent_api.sse_connected', namespace: 'agent_api', severity: 'normal',
    readAudit: 'not_required', why: '外部 token 成功连上 agent-api 会话 SSE 事件流；target=session_id，details 只记 id 与游标。', labelKey: 'audit.action.agent_api.sse_connected',
    fields: Object.freeze(['session_id', 'last_event_id']),
  }),

  // ── application-shelf 切片 8（端口 claim 模型 + 非法监听清扫，docs/design/application-shelf.md §10）。
  // claim 生命周期四条：登记/撤销走用户面或 agent runner tool（`user.*`，actor=本人），
  // 超额裁决走管理员（`admin.*`）。⚠ details 只记形状：`launch_command` 是用户输入，可能含 token 类参数，
  //   记账前截断（写侧 `port-claims.js` 统一 ≤512）；除此之外无凭据。
  Object.freeze({
    action: 'user.port_claim_created', namespace: 'user', severity: 'normal',
    readAudit: 'not_required', why: '端口 claim 登记是写操作（≤10 自动 active、超额 pending），非读他人私域；写侧同事务记审计。', labelKey: 'audit.action.user.port_claim_created',
    fields: Object.freeze(['application_id', 'port', 'status', 'launch_command', 'allocation_id']),
  }),
  Object.freeze({
    action: 'user.port_claim_revoked', namespace: 'user', severity: 'normal',
    readAudit: 'not_required', why: '撤销端口 claim 是写操作（active+pending 均可撤，撤后号码可再 claim）；非读他人私域。', labelKey: 'audit.action.user.port_claim_revoked',
    fields: Object.freeze(['application_id', 'port', 'from_status']),
  }),
  Object.freeze({
    action: 'admin.port_claim_approved', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '管理员批准超额 pending claim 是写操作（批准后可超 10 上限）；非读他人私域。', labelKey: 'audit.action.admin.port_claim_approved',
    fields: Object.freeze(['application_id', 'port', 'note']),
  }),
  Object.freeze({
    action: 'admin.port_claim_rejected', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '管理员驳回超额 pending claim 是写操作；非读他人私域。', labelKey: 'audit.action.admin.port_claim_rejected',
    fields: Object.freeze(['application_id', 'port', 'note']),
  }),

  // ── application-shelf 切片 7（发布流，docs/design/application-shelf.md §9.2）。
  // 生命周期五条：申请受理（钉死 commit）、预置条件拒绝（开了 issue 没落 release 行）、平台预检
  // （通过/失败都记，failed 带 note 与 issue）、admin 批准（记发放的 release_no）、admin 驳回（不耗号）。
  // details 只记形状：notes/note 是用户输入，入账前截断（写侧 ≤200/400）；commit_sha/branch 非凭据。
  Object.freeze({
    action: 'user.release_requested', namespace: 'user', severity: 'normal',
    readAudit: 'not_required', why: 'owner 提交发布申请（钉死远端 commit_sha 落 pending_precheck 行），写操作非读他人私域；写侧同事务记审计。', labelKey: 'audit.action.user.release_requested',
    fields: Object.freeze(['application_id', 'release_id', 'source_branch', 'commit_sha', 'notes']),
  }),
  Object.freeze({
    action: 'user.release_precondition_failed', namespace: 'user', severity: 'normal',
    readAudit: 'not_required', why: '申请受理前的预置条件（分支/干净/已推送，来自容器侧新鲜事实）失败 ⇒ 拒绝请求并开 application_issues；原因必须可审。', labelKey: 'audit.action.user.release_precondition_failed',
    fields: Object.freeze(['application_id', 'reason', 'issue_id', 'source_branch']),
  }),
  Object.freeze({
    action: 'user.release_precheck_ran', namespace: 'user', severity: 'normal',
    readAudit: 'not_required', why: '平台侧预检执行（钉死 commit 远端核对 + 文档门禁），owner/admin 均可触发重跑；结果（passed/failed+原因）是审批依据，必须可审。', labelKey: 'audit.action.user.release_precheck_ran',
    // PR #1403 建议 5：补「哪条评审 run / 哪个 reviewer 账号跑的」三个字段——入队腿写 `precheck_run_id`
    // + `reviewer_user_id`，终态回写腿写 `run_id`；没它们则审计里看不出「这条预检结论出自哪次评审作业」，
    // 而出 issue / 改状态的动作主体正是那个服务账号。
    fields: Object.freeze(['application_id', 'release_id', 'outcome', 'attempts', 'note', 'issue_id', 'commit_sha', 'run_id', 'precheck_run_id', 'reviewer_user_id']),
  }),
  Object.freeze({
    action: 'admin.release_approved', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '管理员批准发布并原子发放 release_no（每应用单调，同事务）；写操作非读他人私域。', labelKey: 'audit.action.admin.release_approved',
    fields: Object.freeze(['application_id', 'release_id', 'release_no', 'commit_sha', 'note']),
  }),
  Object.freeze({
    action: 'admin.release_rejected', namespace: 'admin', severity: 'normal',
    readAudit: 'not_required', why: '管理员驳回发布（不耗版本号）；驳回原因是 owner 可见的业务记录，必须可审。', labelKey: 'audit.action.admin.release_rejected',
    fields: Object.freeze(['application_id', 'release_id', 'release_no', 'commit_sha', 'note']),
  }),
  // 清扫执法事件（§10.2 未决项取 audit_log：`platform_events` 是后续切片的表、今日无表可落；
  // 执法事件本质是「平台在谁的容器里处置了谁的进程」的运维留痕，与 `container.orphan_removed` 同类，
  // 且 audit_log 已有覆盖闸与管理员读面。将来 §3.6 事件表落地时可迁移归家）。
  // actor NULL = 系统动作（agentd 经 U4 心跳上报，portal 落账）。
  Object.freeze({
    action: 'internal.port_sweep_killed', namespace: 'internal', severity: 'high',
    readAudit: 'not_required', why: '端口清扫击杀非法监听是平台执法信号（high）；只记观测形状（port/pid/cwd/cmd/reason），不记进程内容。', labelKey: 'audit.action.internal.port_sweep_killed',
    fields: Object.freeze(['fde', 'port', 'listen_addr', 'pid', 'cwd', 'cmd', 'reason', 'signals', 'at']),
  }),
  Object.freeze({
    action: 'internal.port_sweep_warned', namespace: 'internal', severity: 'normal',
    readAudit: 'not_required', why: '端口清扫告警（warn-only / 观测不完整 / claim 集合缺失过期时不杀只报）；只记观测形状。', labelKey: 'audit.action.internal.port_sweep_warned',
    // PR #1381 评审 N3：与写侧（internal.js recordSweepEvents）的 details 键对齐——warn 事件的 `signals`
    // 当前恒 null，但上行消毒面（sanitizeSweepEvents）允许 warn 带 signals，字段集与 killed 同形。
    fields: Object.freeze(['fde', 'port', 'listen_addr', 'pid', 'cwd', 'cmd', 'reason', 'signals', 'at']),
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

/**
 * 全部已登记动作名的有序清单（数组感知：`AUDIT_ACTIONS` 是数组，这里取其 `action` 投影）。
 * 覆盖闸的模板字面量前缀展开校验要用「展开值 ⊆ 全集」，需要这份可枚举的清单。
 */
export const AUDIT_ACTION_LIST = Object.freeze(AUDIT_ACTIONS.map((entry) => entry.action));

/**
 * 某动作 `details` 里允许的键集（读侧据此渲染列、覆盖闸据此核对形状）；未登记动作返回 `[]`。
 * `fields` 是「允许的键集」不是「每条必有的键」——`updated` 只记变化的键（见 `changes`）。
 */
export function readAuditFields(action) {
  const entry = AUDIT_ACTIONS.find((e) => e.action === action);
  return entry ? entry.fields : [];
}

/** 全部 labelKey（前端 i18n 自检用：登记了动作却没补文案时，前端按 `te()` 回落到原动作名）。 */
export function auditActionLabelKeys() {
  return AUDIT_ACTIONS.map((entry) => entry.labelKey);
}
