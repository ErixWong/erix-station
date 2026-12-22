// admin 用户管理（issue #38 Phase B2 / issue #128）：用户 CRUD / 凭据重置 / active run 判定。
//
// 密码 hash 与 TOTP 生成**复用** auth.js / totp.js 的既有逻辑（与 cli.js bootstrap-admin 同口径：
// scrypt 自描述哈希 + 20 字节 base32 种子）。totp_secret 只在创建响应出现一次（红线），
// 列表与任何其它端点不回显；密码哈希永不出现。

import * as auth from './auth.js';
import * as totp from './totp.js';
import * as projects from './projects.js';
import { onboardingStatus } from './onboarding.js';
import { enqueueOffboarding, offboardingStatus, workspaceExists } from './offboarding.js';
import { removeGitCredentialFile } from './git-credential.js';
import { normalizeUserLocale } from './db.js'; // #828 P1：语言偏好写侧归一化（纯函数，db.js 只依 pg，无环）
import { enqueueMaterializeChange } from './outbox.js'; // #1008：语言变了要按新语言重物化该工位的 `~/AGENTS.md`
import { changes } from '../shared/audit-actions.js'; // #986 片 A3：admin.user_updated 的新旧值差分唯一口径（纯函数、零 IO）
import { requiredFactors } from './login-email-code.js'; // #1214 片 1c：管理台写侧前置闸复用登录同源的合取判据（纯函数，无环）

// issue #1219 片 3a-2（C-2）：把「一组开关 + 邮箱事实」⇒「**有效因素集合**」收敛成一个本地小函数
// （内部就是登录侧那个纯函数 `requiredFactors`，不另写一份判据）。策略版本号 bump 的判据从「三个开关
// 任一改了值」改成「有效集合变了」，靠的就是它前后各算一次。
function effectiveFactors({
  passwordLoginEnabled, hasTotpEnrollment, totpLoginEnabled, mailOtpEnabled, email,
} = {}) {
  return requiredFactors({
    passwordLoginEnabled, hasTotpEnrollment, totpLoginEnabled, mailOtpEnabled, email,
  }).factors;
}

// **按内容比较**集合：`requiredFactors` 每次返回一个新数组，比引用恒 false；排序后 join 成一把键
// （顺序无关，`requiredFactors` 本身也按固定顺序产出，排序只是纵深防御）。
const factorKey = (factors) => [...factors].sort().join(',');

export class AdminError extends Error {
  constructor(code, message, { httpStatus = 400, details, en } = {}) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    this.en = en;
  }
}

// #986 片 A4（二轮评审 MERGE_NO 必修2）：串行化「会让 active admin 集合变小」的更新的
// **事务级 advisory lock** 固定键。用单一全局键把所有此类更新串到一条队上（不区分具体用户），
// 因为它们争的是同一条全局不变量「至少留一名 active admin」。与仓内既有先例同形（
// ipam.js 的 `IPAM_LOCK_KEY=74452312` / migrate.js 的 `MIGRATION_LOCK_KEY=74452311`），本键取
// 下一个未占用的 74452313，不撞既有键位。
//
// ⚠ 锁的覆盖范围（四轮评审必修1，现状声明）：这把锁覆盖管理台的 `updateUser` / `deleteUser`
// 两条路径，以及**三条自动写路径**（issue #1001 已接入：下面导出的 `lockLastAdminGuard` /
// `lastAdminGuardSql` 与**同一把** `LAST_ADMIN_LOCK_KEY`，绝不另起新键）：
//   • `git-credential.js`（`updateAssignedAccount` 撤销凭据 active→awaiting_credential）、
//   • `provisioner.js`（`onboardFde` 对齐 git 状态 active→awaiting_credential）、
//   • `offboarding.js`（`disableUser` 下线流水置 disabled）。
// 这五条争的是**同一条**全局不变量「至少留一名 role='admin' AND status='active'」，故必须走
// 同一把锁；任一条漏取锁 ⇒ 跨路径仍可并发把集合清零。
export const LAST_ADMIN_LOCK_KEY = 74452313;

/**
 * issue #1001：把「最后一名 active admin」的全局串行锁抽成导出，供三条自动写路径复用
 * （git-credential / provisioner / offboarding）。
 *
 * ⚠ 必须是**同一把** advisory 锁（键位 = `LAST_ADMIN_LOCK_KEY`，绝不另起）——新键＝两条路径
 * 各锁各的、跨路径照样能把 active admin 集合清零。事务级锁（`_xact_`），COMMIT/ROLLBACK 才释放；
 * **必须在事务内、在任何「集合是否会被清空」的判定之前取**（与 admin.js 的 updateUser/deleteUser 同序）。
 */
export async function lockLastAdminGuard(client) {
  await client.query('SELECT pg_advisory_xact_lock($1)', [LAST_ADMIN_LOCK_KEY]);
}

/**
 * issue #1001：拼进 UPDATE 的 WHERE 片段——目标行若会让 active admin 集合清零 ⇒ 过滤掉它。
 * 与 `updateUser` 里那段逐字同义（默认 alias=`users` 时与原片段字节一致）。0 行由调用方翻成
 * 409 `last_admin`（补判定见各调用点）。子查询用独立别名 `last_admin_guard` 并 `id <> <alias>.id`
 * 把目标行自己排掉，否则「它自己」会被当成「还有别人」。
 */
export function lastAdminGuardSql(alias = 'users') {
  return `AND (${alias}.role <> 'admin' OR ${alias}.status <> 'active'
              OR EXISTS (SELECT 1 FROM users last_admin_guard
                          WHERE last_admin_guard.role = 'admin'
                            AND last_admin_guard.status = 'active'
                            AND last_admin_guard.id <> ${alias}.id))`;
}

const safeUser = (row) => ({
  id: row.id,
  login: row.login,
  display_name: row.display_name,
  // 2026-11-06：email 进 DTO。它**不是**秘密（管理员开户时就填过），而列表里看不到它导致
  // 「管理台无法维护邮箱」——`admin` / `<fde_name>` 至今没有邮箱，一旦想给这个账号开邮件验证码就不行
  // （合取模型下 `email_code` 的有效性是「开关 × 有邮箱」，缺邮箱这个因素根本不算数），而管理员连在
  // 哪儿补都不知道。
  // 仍**不**进 DTO 的：`password_hash` / `totp_secret`（真正的秘密）。
  email: row.email ?? null,
  // 2026-11-06：per-user「邮件验证码」开关（迁移 0028）。默认 false = 不启用，
  // 由管理员在 Edit → Security 里显式打开（与 TOTP 对称）。全局 transport=disabled 仍压过它。
  mail_otp_enabled: Boolean(row.mail_otp_enabled),
  // 2026-11-09（#472 片 A）：per-user「文件上传」开关（迁移 0029）。**必须 `=== true`，不是 `Boolean(...)`**：
  // `Boolean('f') === true`（非空字符串都是真值），而 fake/旧驱动可能给 `'f'` / `0` / `undefined` 这些形状，
  // 消费方（片 B 的 403 闸门、管理台三态）判据都是 `=== true` ⇒ 这里折叠成两态就是把陷阱留给下游。
  // `mail_otp_enabled` 用 `Boolean()` 是既有形状，**不动**（改它会顺手改变既有行为）。
  file_upload_enabled: row.file_upload_enabled === true,
  // 工单 feat-261110-02（迁移 0030）：**允许用 TOTP 登录**，与「绑过 TOTP」（`totp_enabled`）是两件事。
  // 关掉它**不清 `totp_secret`** ⇒ `totp_enabled` 仍为 true，随时可以再打开。
  // 口径按要求用 `=== true`（不是 `Boolean()`）：fake/旧驱动给 `'f'` / `0` / `undefined` 时
  // `Boolean()` 会把非空字符串折成 true，而下游判据全是 `=== true`。
  // ⚠ 代价是「SELECT 漏列 ⇒ DTO 说 false」，所以五个 safeUser 生产点的列清单都必须带上这一列
  //    （portal/test/user-totp-login-enabled.test.js 的 T-3 逐个钉）。
  totp_login_enabled: row.totp_login_enabled === true,
  // issue #1214 片 1c（迁移 0063）：per-user「允许用口令登录」开关。`false` = 该账号免口令登录
  //（合取模型的其余开关仍需全过）。口径同 `totp_login_enabled`：**必须 `=== true`**（不是 `Boolean()`），
  // 所以所有 safeUser 生产点的 SELECT / RETURNING 列清单都必须带上 `password_login_enabled`
  //（漏列 ⇒ DTO 误报 false），由 portal/test/login-auth-methods-admin-1214.test.js 逐个钉住。
  password_login_enabled: row.password_login_enabled === true,
  // issue #1163（Milestone A，迁移 0060）：per-user「外网访问」开关。`true` = 允许访问外网（= 今天的现状），
  // `false` = 只允许内网——执行已落地：portal reconciler 据这一位生成 rules.v4，宿主 `deploy/firewall/` 的 systemd
  // 单元按该用户 FDE 子网应用（前提宿主已装该单元）。消费方还有管理台 DTO。默认 true ⇒ 上线零行为变化。
  // 判据同 `file_upload_enabled` / `totp_login_enabled`：**必须 `=== true`，不是 `Boolean()`**
  //（`Boolean('f') === true`，fake/旧驱动会给 `'f'` / `0` / `undefined` 这些形状）。
  // ⚠ 同一代价：「SELECT 漏列 ⇒ DTO 说 false」⇒ 所有 safeUser 生产点的列清单都必须带上这一列。
  internet_access_enabled: row.internet_access_enabled === true,
  // #828 P1：账号级语言偏好（迁移 0048 建列；迁移 0058 起 `NOT NULL DEFAULT 'zh-CN'`，不再有「跟随浏览器」那一档）。
  // 取不到列时给 `null`（读侧防御兜底）；与管理台表单的「默认语言」下拉对应（简体中文 / English 两档）。
  locale: row.locale ?? null,
  role: row.role,
  fde_name: row.fde_name ?? null,
  // issue #648：FDE 名**漂移**体检结果。只有 `listUsers` 会算并注入它（见 `computeFdeNameDrift`）；
  // 其余 safeUser 生产点（updateUser / createUser / enrollUserTotp …）不带这个键 ⇒ 透传 `null`，
  // 前端按「未知 ⇒ 不标红」处理（缺键 / null 都不是漂移）。形状：`{ ok, reasons[] }`。
  fde_name_drift: row.fde_name_drift ?? null,
  git_host_id: row.git_host_id ?? null,
  auth_source: row.auth_source,
  status: row.status,
  totp_enabled: Boolean(row.totp_enabled),
  last_login_at: row.last_login_at instanceof Date ? row.last_login_at.toISOString() : row.last_login_at ?? null,
  // issue #497（工单 feat-261112-01，迁移 0031）：「最近一次用户输入」——与 `last_login_at`（最近一次登录）
  // 是**两条独立时间线**：本列只由 `sessions.js#postMessage` 与 `queued-inputs.js#enqueueQueuedInput` 写，
  // 所以它**允许比 `last_login_at` 旧**（登录了但一句话没说）。形状与上一行刻意同形：两侧都可能是
  // `Date`（真驱动）/ ISO 串（旧驱动与 fake）/ `null`（从未活动）——新开户与从未发言的账号就该是 `null`，
  // 界面上「从未活动」与「从未登录」是两个措辞（`docs/api/portal.md` §12）。
  last_activity_at: row.last_activity_at instanceof Date
    ? row.last_activity_at.toISOString()
    : row.last_activity_at ?? null,
  created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  onboarding: row.onboarding_state
    ? onboardingStatus({
      state: row.onboarding_state,
      steps: row.onboarding_steps,
      last_error: row.onboarding_error,
    })
    : null,
  offboarding: row.offboarding_state
    ? offboardingStatus({
      state: row.offboarding_state,
      steps: row.offboarding_steps,
      last_error: row.offboarding_error,
      workspace_purge_after: row.workspace_purge_after,
    })
    : null,
});

/**
 * 口令策略：**只校验「非空 + ≤上限」，没有最小长度**（现状保持——本单不引入最小长度，
 * 引入会让所有既有 e2e/账号的口令突然不合法，是另一件事）。
 *
 * `field` 只改错误信封里的 `details.field`（默认 `'password'` ⇒ admin 面行为一字不变）。
 * #255 的自助改密端点要用 `'new_password'` / `'current_password'`：同一个约束在两个字段上，
 * 前端要靠 field 决定标红哪一格，写死 `'password'` 会让人去改错的那一格。
 */
export function validatePassword(password, limits = {}, { field = 'password' } = {}) {
  const maxPassword = limits.maxPasswordLength ?? 256;
  if (typeof password !== 'string' || password.length === 0) {
    throw new AdminError('validation_failed', `${field} 为必填字段`, { en: `${field} is required`, details: { field } });
  }
  if (password.length > maxPassword) {
    throw new AdminError('validation_failed', `${field} 长度超过上限 ${maxPassword}`, { en: `${field} exceeds the limit of ${maxPassword} characters`, details: { field } });
  }
}

export function recordAdminAudit(pool, actorId, action, target, details = {}) {
  return pool.query(
    `INSERT INTO audit_log (actor_id, action, target, details) VALUES ($1, $2, $3, $4)`,
    [actorId, action, target, JSON.stringify(details)],
  ).catch(() => {});
}

/**
 * 严格写审计：与 `recordAdminAudit` 同一条 INSERT，但**不吞错**——失败向上抛，供同事务调用方 ROLLBACK。
 *
 * 用途是类 1 / 类 2 的「写与审计同生共死」：调用方在 `BEGIN`…`COMMIT` 之间用它，审计写失败 ⇒ 事务回滚 ⇒
 * 业务写一并撤销，不留「改成了而账没记」的窗口（#986 片 A3：updateUser 正是这条）。
 * ⚠ 与 `recordAdminAudit` 的分工是**有意的**：读审计那批（`admin.fde_*_listed` 等）是「读了别人的资源留个痕」
 * 的反记账，失败无害，继续走 `recordAdminAudit` 的吞错语义；不要把读审计也换成会抛的它。
 *
 * @param {{query: Function}} db pool 或事务 client 皆可（同 `writeUserCreatedAudit`）。
 */
export async function writeAuditOrThrow(db, actorId, action, target, details = {}) {
  await db.query(
    `INSERT INTO audit_log (actor_id, action, target, details) VALUES ($1, $2, $3, $4)`,
    [actorId, action, target, JSON.stringify(details)],
  );
}

/**
 * issue #648：FDE 名**漂移体检**——`users.fde_name` 被改名（psql / 迁移 / 未来代码）后，另有 5 张表里
 * **嵌着旧名的值**不会跟着变（家目录也按名字拼 ⇒ 工作区变空目录）。用户已裁决**不做 DB 触发器**
 *（挡不住有写权的人），改为让漂移**立刻可见**：这里逐表比对「按当前名应得的值」与「库里存着的值」，
 * 只要**行存在且值不对**就记一条原因。行不存在（未开户 / 已注销）不算漂移。
 *
 * 实现取向：SQL **只取 joined 原始行**（用 `users.id` 关联，不用名字——名字正是被改的那个），
 * **判定与豁免全在 JS**——这样「删掉某表判据 ⇒ 对应格红」这类变异能被单测直接抓死。
 *
 * 为什么豁免 `usage_ledger`：**它是历史账**——`key_alias` 记的是当时账单的身份，改名不该改写历史，
 * 把它算成漂移就是**误报**（工单明确豁免），所以这里**根本不查**它。
 * 同理 `port_allocations` **只算未释放的行**（`released_at IS NULL`）：已释放端口是历史占用记录，
 * 也不该因改名被标红 ⇒ SQL 里就把它筛掉，JS 拿不到已释放行。
 * `fde_name IS NULL` 的用户（无工位名）没有可比的值 ⇒ 不产原因（上层折叠成 `ok:true`）。
 *
 * @returns {Promise<Map<string, Array<{table:string, expected:string, actual:string}>>>} user_id → 原因列表
 */
async function computeFdeNameDrift(pool) {
  /** user_id -> reasons[]。 */
  const byUser = new Map();
  const push = (userId, reason) => {
    const list = byUser.get(userId) ?? [];
    list.push(reason);
    byUser.set(userId, list);
  };

  // containers：container_name = 'fde-' || users.fde_name；user_id → users.id。
  const containers = await pool.query(
    `SELECT u.id AS user_id, u.fde_name AS name,
            c.container_name AS actual, c.fde_name AS stored_name
       FROM users u JOIN containers c ON c.user_id = u.id
      WHERE u.fde_name IS NOT NULL`);
  for (const row of containers.rows) {
    // 两条判据都查：容器名里的**派生名**（`fde-<name>`）与容器行上**直接存的** `fde_name`。
    // 只查前者会漏掉「容器名对、但 `containers.fde_name` 还留着旧名」这一半。
    const expected = `fde-${row.name}`;
    if (row.actual !== expected) push(row.user_id, { table: 'containers', expected, actual: row.actual });
    if (row.stored_name !== undefined && row.stored_name !== null && row.stored_name !== row.name) {
      push(row.user_id, { table: 'containers', expected: row.name, actual: row.stored_name });
    }
  }

  // fde_networks：network_name = 'fde-' || users.fde_name；主键 fde_id = users.id。
  const networks = await pool.query(
    `SELECT u.id AS user_id, u.fde_name AS name, n.network_name AS actual
       FROM users u JOIN fde_networks n ON n.fde_id = u.id
      WHERE u.fde_name IS NOT NULL`);
  for (const row of networks.rows) {
    const expected = `fde-${row.name}`;
    if (row.actual !== expected) push(row.user_id, { table: 'fde_networks', expected, actual: row.actual });
  }

  // fde_llm_bindings：key_alias = 'fde-' || users.fde_name；fde_id = users.id。
  const bindings = await pool.query(
    `SELECT u.id AS user_id, u.fde_name AS name, b.key_alias AS actual
       FROM users u JOIN fde_llm_bindings b ON b.fde_id = u.id
      WHERE u.fde_name IS NOT NULL`);
  for (const row of bindings.rows) {
    const expected = `fde-${row.name}`;
    if (row.actual !== expected) push(row.user_id, { table: 'fde_llm_bindings', expected, actual: row.actual });
  }

  // port_allocations：hostname LIKE users.fde_name || '-p-%'；fde_id = users.id。**只算未释放的行**
  //（released_at IS NULL）：已释放端口是历史占用，改名不改历史 ⇒ 即便 hostname 仍是旧名也不算漂移。
  const ports = await pool.query(
    `SELECT u.id AS user_id, u.fde_name AS name, p.hostname AS actual, p.port AS port
       FROM users u JOIN port_allocations p ON p.fde_id = u.id
      WHERE u.fde_name IS NOT NULL AND p.released_at IS NULL`);
  for (const row of ports.rows) {
    // **必须锚到端口号**，不能只比前缀 `<name>-p-`：`fde_name` 允许连字符，
    // 从 `alice-p` 改名成 `alice` 时旧 hostname `alice-p-p-8001.…` 仍以新前缀
    // `alice-p-` 开头 ⇒ 只比前缀会**漏报**（评审 #951 必修）。用行上的 `port` 拼
    // 出 `<name>-p-<port>` 再要求后面紧跟 `.`（或字符串结束），`alice-p-p-8001` 里
    // `-p-` 之后不是数字 ⇒ 不匹配 ⇒ 如实报漂移。
    const hasPort = row.port !== null && row.port !== undefined;
    const expectedPrefix = hasPort ? `${row.name}-p-${String(row.port)}` : `${row.name}-p-`;
    const actual = row.actual;
    // 缺 `port` 时**不能**退回「只比前缀 + 紧跟点」，也不能退回「纯前缀」：
    //   - 纯前缀 ⇒ `alice-p-p-8001.…` 漏报（前缀碰撞）；
    //   - 前缀 + 紧跟点 ⇒ 正常的 `alice-p-8001.fde.example` 误报（评审 #951 复审）。
    // 正解：`<name>-p-` 之后必须是**纯数字**（到点或结尾为止）；有 `port` 时还要求数字
    // 等于行上的端口。这样 `alice-p-p-8001` 里 `-p-` 后是 `p` ⇒ 报漂移，正常形状 ⇒ 不报。
    const afterPrefix = typeof actual === 'string' && actual.startsWith(`${row.name}-p-`)
      ? actual.slice(row.name.length + 3)
      : null;
    const portSegment = afterPrefix === null ? null : (afterPrefix.split('.')[0] ?? '');
    const okShape = afterPrefix !== null
      && /^\d+$/.test(portSegment)
      && (afterPrefix.length === portSegment.length || afterPrefix[portSegment.length] === '.')
      // 有 `port` 时按**数值**判等，不按字符串：`alice-p-08001.…` 与行上的 `8001` 是同一个
      // 端口，字符串比会把它当成漂移（新误报，评审 #951 复审）。「数字等于」就是数字等于。
      && (!hasPort || Number(portSegment) === Number(row.port));
    if (!okShape) {
      push(row.user_id, { table: 'port_allocations', expected: hasPort ? `${expectedPrefix}.…` : `${expectedPrefix}…`, actual });
    }
  }

  // fde_offboarding：fde_name = users.fde_name；fde_id = users.id。
  const offboarding = await pool.query(
    `SELECT u.id AS user_id, u.fde_name AS name, o.fde_name AS actual
       FROM users u JOIN fde_offboarding o ON o.fde_id = u.id
      WHERE u.fde_name IS NOT NULL`);
  for (const row of offboarding.rows) {
    if (row.actual !== row.name) push(row.user_id, { table: 'fde_offboarding', expected: row.name, actual: row.actual });
  }

  return byUser;
}

/** LIKE/ILIKE 通配符转义（与 `sessions.js#escapeLikePattern` 同口径；`\` 必须第一个转）。 */
function escapeLikePattern(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/** `listUsers` 的页长默认值与上限（issue #1213；口径同 docs/api/portal.md §1.3：默认 20、上限 100）。 */
export const LIST_USERS_DEFAULT_LIMIT = 20;
export const LIST_USERS_MAX_LIMIT = 100;

/**
 * `listUsers` 的 keyset 游标（不透明串）：`base64url(JSON({ c: created_at, l: login, i: id }))`。
 *
 * ⚠ 为什么不用 OFFSET：用户表在翻页期间会被建号/改名插入或挪位，OFFSET 会让同一行被翻两次、
 * 或整行被跳过；keyset 按全序 `(created_at, login, id)` 走，翻页与写入并发也不重不漏——
 * **但这句承诺的前提是排序键 `(created_at, login, id)` 在翻页期间未变**。
 *（`users.id` 是兜底位：`created_at` 可撞（同批建号）、`login` 唯一但历史行可能被改过，
 * 补上主键后这个序是全序 ⇒ 游标断点唯一）。
 * ⚠ 已知例外：`login` 会在**重新激活**时被改写（下面 `createUser` 的重新激活分支
 * `UPDATE users SET login = $2 …`），因此跨重新激活改名不保证不重不漏（被改名的行会落到
 * 新位置，可能重复或被跳过）。
 * 形状与 `macros.js#encodeMacroRunCursor` 同法（base64url(JSON)），只是键位不同。
 */
export function encodeUserCursor(row) {
  if (!row) return null;
  const c = row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at);
  return Buffer.from(JSON.stringify({ c, l: row.login, i: row.id }), 'utf8').toString('base64url');
}

/** 解 `cursor`；解不开 / 形状不对 ⇒ 400 `validation_failed`（不静默当第一页：那会默默重复上一页）。 */
export function decodeUserCursor(cursor) {
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
  } catch {
    throw new AdminError('validation_failed', 'cursor 无法解析', {
      en: 'the cursor cannot be parsed', details: { field: 'cursor' },
    });
  }
  const c = parsed?.c;
  const l = parsed?.l;
  const i = parsed?.i;
  if (typeof c !== 'string' || c === '' || Number.isNaN(Date.parse(c))
      || typeof l !== 'string' || l === ''
      || typeof i !== 'string' || i === '') {
    throw new AdminError('validation_failed', 'cursor 形状非法', {
      en: 'invalid cursor shape', details: { field: 'cursor' },
    });
  }
  // `i` 是 users.id，下面会 cast 成 `::uuid`：非 UUID 会让 SQL 抛错升成 500，
  // 与文档承诺的 400 validation_failed 不符 ⇒ 这里先按 UUID 正则拦（与 http.js 同口径）。
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(i)) {
    throw new AdminError('validation_failed', 'cursor 的 id 不是合法 UUID', {
      en: 'the cursor id is not a valid UUID', details: { field: 'cursor' },
    });
  }
  return { createdAt: c, login: l, id: i };
}

/**
 * 用户列表（无**秘密**字段：无 password_hash / totp_secret；email 是管理员可维护的运维信息，已在 DTO 里）。
 *
 * issue #1213 第一片：改为**服务端分页**（keyset，见上 `encodeUserCursor`）。
 *   - `q`：对 `login` / `display_name` / `fde_name` 做大小写无关子串匹配（`ILIKE '%' || $n || '%'`）；
 *     空串 / 纯空白 = 未给筛选。
 *   - `limit`：默认 20、上限 100（§1.3 同口径；非法/缺省回落默认，与既有端点做法一致）。
 *   - `cursor`：`next_cursor` 原样回传；非法 ⇒ 400 `validation_failed` + `details.field='cursor'`。
 *   - 排序仍是 `created_at ASC, login ASC`（补 `id ASC` 兜底成**全序**，游标断点才唯一）。
 *   - 返回 `{ items, next_cursor }`；`next_cursor === null` 表示到底。
 * ⚠ **兼容面**：不传任何参数时只回第一页（20 条）——既有调用点（管理台旧版、测试）拿到的
 *   仍是 `{ items }` 形状，只是长表会被截到 20 条（新前端用 `next_cursor` 续页）。
 */
export async function listUsers(pool, { q = null, limit = LIST_USERS_DEFAULT_LIMIT, cursor = null } = {}) {
  const params = [];
  const where = [];
  const keyword = typeof q === 'string' ? q.trim() : '';
  // 口径同 `sessions.listSessions`（#727）：q 超长（>100 字符）⇒ 400，不把任意长串丢给 ILIKE。
  if (keyword.length > 100) {
    throw new AdminError('validation_failed', 'q 超过 100 字符', {
      en: 'q exceeds 100 characters', details: { field: 'q' },
    });
  }
  if (keyword !== '') {
    // `%` / `_` / `\` 按字面匹配（转义 + ESCAPE '\\'），与 `sessions.js#escapeLikePattern` 同口径：
    // 否则搜一个 `%` 会匹配所有人（不是注入，但「搜什么就是什么」必须成立）。
    params.push(`%${escapeLikePattern(keyword)}%`);
    const p = `$${params.length}`;
    where.push(`(users.login ILIKE ${p} ESCAPE '\\' OR users.display_name ILIKE ${p} ESCAPE '\\' OR users.fde_name ILIKE ${p} ESCAPE '\\')`);
  }
  if (cursor != null && cursor !== '') {
    const c = decodeUserCursor(cursor);
    params.push(c.createdAt, c.login, c.id);
    // 行值比较 = `(created_at, login, id) > (…)`，与下面的 ORDER BY 同序（keyset 口径）。
    // 显式 cast：游标里全是文本，`created_at` 是 timestamptz、`id` 是 uuid。
    where.push(`(users.created_at, users.login, users.id) > ($${params.length - 2}::timestamptz, $${params.length - 1}::text, $${params.length}::uuid)`);
  }
  // 口径（§1.3）：非法/缺省 ⇒ 回落默认 20，超上限 ⇒ 夹到 100。
  // ⚠ 不用 `Math.max(1, …)`：那会把 `limit=-1` 夹成 1（请求方要越界值，却拿到「只要一条」）。
  const rawLimit = Math.floor(Number(limit));
  const safeLimit = (!Number.isFinite(rawLimit) || rawLimit < 1)
    ? LIST_USERS_DEFAULT_LIMIT
    : Math.min(rawLimit, LIST_USERS_MAX_LIMIT);
  params.push(safeLimit + 1); // 多取 1 行探针（§1.3 keyset 口径，对齐 macros.js / admin-seat-content.js）
  const r = await pool.query(
    `SELECT users.id, users.login, users.display_name, users.email, users.mail_otp_enabled,
            users.file_upload_enabled, users.totp_login_enabled, users.password_login_enabled, users.internet_access_enabled, users.locale,
            users.role, users.fde_name,
            users.auth_source, users.status, users.created_at,
            (users.totp_secret IS NOT NULL) AS totp_enabled,
            -- issue #497：本列就在 users 表上，直接选它（不像 last_login_at 那样要从 login_sessions 聚合）
            users.last_activity_at,
            sessions.last_login_at,
            (SELECT git_host_id FROM fde_git_accounts a WHERE a.fde_id = users.id) AS git_host_id,
            onboarding.state AS onboarding_state, onboarding.steps AS onboarding_steps,
            onboarding.last_error AS onboarding_error,
            offboarding.state AS offboarding_state, offboarding.steps AS offboarding_steps,
            offboarding.last_error AS offboarding_error,
            offboarding.workspace_purge_after
       FROM users
       LEFT JOIN fde_onboarding onboarding ON onboarding.fde_id = users.id
       LEFT JOIN fde_offboarding offboarding ON offboarding.fde_id = users.id
       LEFT JOIN (
         SELECT user_id, MAX(created_at) AS last_login_at
           FROM login_sessions
          GROUP BY user_id
       ) sessions ON sessions.user_id = users.id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY users.created_at ASC, users.login ASC, users.id ASC
      LIMIT $${params.length}`,
    params,
  );
  // issue #648：额外跑一次**漂移体检**（按 users.id 关联，不改上面主查询的字段与排序），
  // 把结果按 id 注回每一行。无名字 / 无任何漂移的用户 ⇒ `{ ok:true, reasons: [] }`。
  const drift = await computeFdeNameDrift(pool);
  const rows = r.rows;
  const hasMore = rows.length > safeLimit;
  const page = hasMore ? rows.slice(0, safeLimit) : rows;
  return {
    items: page.map((row) => {
      const reasons = drift.get(row.id) ?? [];
      return safeUser({ ...row, fde_name_drift: { ok: reasons.length === 0, reasons } });
    }),
    next_cursor: hasMore ? encodeUserCursor(page[page.length - 1]) : null,
  };
}

/**
 * issue #1213 第一片：管理台 FDE 下拉的**专用**读面 `GET /api/admin/fdes`。
 *
 * 为什么另开端点而不是复用 `listUsers`：`listUsers` 现在是分页的（默认一页 20 条），
 * 下拉里少 20 个工位是静默错误（管理员看不出少了谁）；为了让下拉永远完整，又不想让
 * 前端循环翻页/请求全量 DTO（含邮箱等运维字段），就给一个只含 `{ fde_name, login }` 的
 * 最小投影：恒全量、字段最小、按 `fde_name` 升序（`login` 位兜底，保证有序可复现）。
 * 只列 `fde_name` 非空的用户（没工位就没有内容可看，同前端旧口径）。
 */
export async function listAdminFdes(pool) {
  const r = await pool.query(
    `SELECT users.fde_name, users.login
       FROM users
      WHERE users.fde_name IS NOT NULL AND users.fde_name <> ''
      ORDER BY users.fde_name ASC, users.login ASC`,
  );
  return {
    items: r.rows.map((row) => ({ fde_name: row.fde_name, login: row.login })),
  };
}

/**
 * 建用户 / 重激活的审计。**#986 片 A3：不再吞错**——旧 `.catch(() => {})` 会造出
 * 「建号成功而账缺」（正是 #698 在 settings 上修掉、用户类一直漏的同一个病）。
 *
 * @param {{query: Function}} db **pool 或事务 client 皆可**（旧签名叫 `pool`，现改名 `db` 以明志）：
 *   - CLI / 脚本（`createUser` 内 `deferAudit=false`）传 pool ⇒ 本函数自己发一条独立 INSERT；
 *     写失败现在会向上抛（不再静默）。
 *   - HTTP 建用户（`deferAudit=true`）由 `http.js` 在**同一事务 client 上、COMMIT 之前**调用 ⇒
 *     审计 INSERT 失败连带用户 INSERT 一起 ROLLBACK（用户不存在），不再有「号在、账没」的窗口。
 */
export async function writeUserCreatedAudit(db, {
  actorId = null, login, fde_name, reactivated = false,
} = {}) {
  await db.query(
    `INSERT INTO audit_log (actor_id, action, target, details) VALUES ($1, $2, $3, $4)`,
    [
      actorId,
      reactivated ? 'admin.user_reactivated' : 'admin.user_created',
      login,
      JSON.stringify({ login, fde_name, ...(reactivated ? { reactivated: true } : {}) }),
    ],
  );
}

/**
 * 预览端口列端点（issue #246 交付②）的读审计：**admin 读别人的资源必须留痕**。
 * 不假定框架已自动写——评审已查实现有 admin GET（`/api/admin/users`、`/api/admin/fdes/:name/llm` 等）
 * 并未一致落实审计，所以本端点显式调一次 helper（**恰好一行**，多写也算噪声）。
 * action 命名照本文件既有风格（`admin.user_*`），target = 被读的 FDE 名（同 `writeUserCreatedAudit` 用 login）。
 */
export async function recordFdePortsListedAudit(pool, { actorId = null, fdeName, itemCount = 0 } = {}) {
  await recordAdminAudit(pool, actorId, 'admin.fde_ports_listed', fdeName, {
    fde_name: fdeName, item_count: itemCount,
  });
}

/**
 * 号池占用总览（issue #256 交付①）的读审计：`GET /api/admin/preview-ports/usage` 只读全池快照，
 * 也算「读他人的资源」⇒ 照 `recordFdePortsListedAudit` 的先例显式留一行。
 * `details` **只放计数**（`free_count` / `occupied_block_count` 等）：整份响应体是一张号池快照，
 * 抄进审计表等于多一份会漂移的副本。
 */
export async function recordPreviewPortsUsageListedAudit(pool, {
  actorId = null, totalBlocks = 0, freeCount = 0, occupiedBlockCount = 0, limit = 0,
} = {}) {
  await recordAdminAudit(pool, actorId, 'admin.preview_ports_usage_listed', 'preview_port_pool', {
    total_blocks: totalBlocks,
    free_count: freeCount,
    occupied_block_count: occupiedBlockCount,
    limit,
  });
}

/** 预览端口改块（搬迁）的写审计；只在**真的搬了**时写（幂等空操作按契约零写库，portal.md §4.7a）。 */
export async function recordFdePortsBlockMovedAudit(pool, {
  actorId = null, fdeName, fromBlockStart = null, toBlockStart, releasedAllocations = 0, inserted = 0, revokedGrants = 0,
} = {}) {
  await recordAdminAudit(pool, actorId, 'admin.fde_ports_block_moved', fdeName, {
    fde_name: fdeName,
    from_block_start: fromBlockStart,
    to_block_start: toBlockStart,
    released_allocations: releasedAllocations,
    inserted_allocations: inserted,
    revoked_grants: revokedGrants,
  });
}

/**
 * 建 FDE 用户，或复用同名 disabled 用户行重新激活；默认不启用 TOTP，见 issue #139。
 * @returns { { user, reactivated } | { user, reactivated, totp_secret, totp_uri } }
 * —— 启用时种子仅此一次下发（调用方不得再读/再显）。
 */
export async function createUser(pool, { actorId = null, login, display_name, password, email, fde_name, totp_enabled = false, totpIssuer = 'erix-station', limits = {}, baseDomain = null, deferAudit = false } = {}) {
  const maxLogin = limits.maxLoginLength ?? 128;
  const maxPassword = limits.maxPasswordLength ?? 256;
  if (typeof login !== 'string' || login.trim() === '') {
    throw new AdminError('validation_failed', 'login 为必填字段', { en: 'login is required', details: { field: 'login' } });
  }
  const trimmedLogin = login.trim();
  if (trimmedLogin.length > maxLogin) {
    throw new AdminError('validation_failed', `login 长度超过上限 ${maxLogin}`, { en: `login exceeds the limit of ${maxLogin} characters`, details: { field: 'login' } });
  }
  validatePassword(password, { maxPasswordLength: maxPassword });
  if (typeof email !== 'string' || email.trim() === '' || email.trim().length > 320
      || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    throw new AdminError('validation_failed', 'email 必须是有效邮箱地址', { en: 'email must be a valid email address', details: { field: 'email' } });
  }
  const trimmedEmail = email.trim();
  if (typeof fde_name !== 'string' || !projects.validateFdeName(fde_name).ok) {
    throw new AdminError('validation_failed', 'fde_name 非法（小写字母/数字/连字符，≤63）', { en: 'invalid fde_name (lowercase letters, digits, hyphens, ≤63)', details: { field: 'fde_name' } });
  }
  // #202：开户口径提前到与路由生成（routes.js isValidHostname）同源——按 buildHostname 语法拼出
  // 最终预览 hostname 后**整体**校验（逐标签 ≤63 + 总长 ≤253），不是只验各段。
  // 不改 FDE_NAME_RE（≤63）本身：它还被目录名/容器名/git-credential 路径复用，那些不受 DNS 标签
  // 约束；预览域名预算只适用于「参与拼域名」——首标签固定段 `-p-<port>` 占 **8** 字符（#246 起端口
  // 在号池 22000–29999，5 位；#240 时代是 4 位 ⇒ 7 字符）⇒ **FDE 名预算 55**（63 − 8；两个数都从
  // portal/src/previewpool.js 的池边界推导，不在这里写死，理由详见 projects.js #202 注释）。
  // 56..63 字符的名字过去要等到路由生成阶段才爆（用户只见「预览打不开」），现在开户即 400，文案可操作。
  // baseDomain 缺省时退化为只校验首标签（预算与 base 无关）。
  const hostnameCheck = projects.validateFdeNameForHostname(fde_name, { baseDomain });
  if (!hostnameCheck.ok) {
    // #803 返修①：`validateFdeNameForHostname` 是 **return** 一个 `{ok,message,en}`，不是 throw；
    // 早先按 `throw new XError` 扫的批次看不见它 ⇒ 这里没给 `en` ⇒ `locale=en` 直出中文。
    // 现在把校验器算好的英文对原样透传（中文仍是 `message`，既有断言钉着）。
    throw new AdminError('validation_failed', hostnameCheck.message, { en: hostnameCheck.en, details: { field: 'fde_name' } });
  }

  const existingResult = await pool.query(
    `SELECT id, status FROM users WHERE fde_name = $1 FOR UPDATE`,
    [fde_name],
  );
  const existing = existingResult.rows[0] ?? null;
  if (existing && existing.status !== 'disabled') {
    throw new AdminError('fde_name_conflict', `fde_name ${fde_name} 已被占用`, { en: `fde_name ${fde_name} is already taken`, httpStatus: 409 });
  }
  let previousGitAccount = null;
  if (existing) {
    const offboarding = await pool.query(
      `SELECT state FROM fde_offboarding
        WHERE fde_id = $1 AND state IN ('pending', 'running')
        FOR UPDATE`,
      [existing.id],
    );
    if (offboarding.rows.length > 0) {
      throw new AdminError('user_offboarding', '用户下线任务仍在运行，不能重新激活', { en: 'the user offboarding task is still running, so reactivation is not allowed', httpStatus: 409 });
    }
    const gitAccount = await pool.query(
      `SELECT git_host_id, token_ref FROM fde_git_accounts WHERE fde_id = $1`,
      [existing.id],
    );
    previousGitAccount = gitAccount.rows[0] ?? null;
  }

  const duplicateLogin = await pool.query(
    existing
      ? `SELECT 1 FROM users WHERE lower(login) = lower($1) AND id <> $2`
      : `SELECT 1 FROM users WHERE lower(login) = lower($1)`,
    existing ? [trimmedLogin, existing.id] : [trimmedLogin],
  );
  if (duplicateLogin.rows.length > 0) {
    throw new AdminError('login_conflict', `login ${trimmedLogin} 已被占用`, { en: `login ${trimmedLogin} is already taken`,
      httpStatus: 409, details: { field: 'login' },
    });
  }
  const duplicateEmail = await pool.query(
    existing
      ? `SELECT 1 FROM users WHERE lower(email) = lower($1) AND id <> $2`
      : `SELECT 1 FROM users WHERE lower(email) = lower($1)`,
    existing ? [trimmedEmail, existing.id] : [trimmedEmail],
  );
  if (duplicateEmail.rows.length > 0) {
    throw new AdminError('email_conflict', `email ${trimmedEmail} 已被占用`, { en: `email ${trimmedEmail} is already taken`, httpStatus: 409 });
  }

  const passwordHash = await auth.hashPassword(password); // 与 bootstrap-admin 同口径（scrypt 自描述）
  const totpSecret = totp_enabled === true ? totp.generateSecret(20) : null;
  // #255（首登强制改密）：**两条分支都写 must_change_password = true**，且写成 SQL 字面量而不是参数
  //（这条语句永远代表「管理员代设初始口令」，不该由调用方选择要不要置）。新建与「同名 disabled 行
  // 重新激活」是同一个场景：两条都往 password_hash 里塞了一个**别人知道**的口令，差别只在是否复用旧行
  // ⇒ 只治新建会漏掉「离职回来重新开户」那条路。
  // ⚠ 与 `cli.js bootstrap-admin` 的**不对称是刻意的**：bootstrap 的 INSERT 不写这一列（吃 DEFAULT false），
  //    否则 dev/CI 的 bootstrap 账号会一登录就被锁进改密屏（AGENTS §4.1）。默认值契约由迁移 0021 的守卫钉住。
  //
  // #472 片 A：重激活分支**显式 `file_upload_enabled = false`**（评审 blocker 2）。这条分支走的是 UPDATE，
  // 列默认值根本碰不到它 ⇒ 不写零就会让「曾开过上传 → 被停用 → 重新开户」的账号**继承旧权限**。
  // 口径：重新开户 = 重新授权，不许继承旧权限（与上面 must_change_password 置 true 同一个理由：
  // 复用旧行不等于复用旧授权）。
  // 新建分支不需要（INSERT 不带该列 ⇒ 吃 `DEFAULT false`），且 `createUser` **不接受** `file_upload_enabled`
  // 入参：开户是批量/脚本路径，多一个可选参数就多一条「脚本写错把上传开给所有人」的路。
  //
  // issue #1163（迁移 0060）：「外网访问」同一形状、默认值相反：重激活分支**显式 `internet_access_enabled = true`**。
  // 理由与上面完全同构——权限不跨任期继承，重新开户 = 回到默认值；而这一位的默认值是 `true`，所以这里是
  // 「置回 true」而不是「清零」。新建分支不写这一列 ⇒ 吃 `DEFAULT true`，且 `createUser` 同样**不接受**
  // `internet_access_enabled` 入参：只有 `PATCH /api/admin/users/:id` 能改。
  let r;
  try {
    if (existing) {
      r = await pool.query(
        `UPDATE users
            SET login = $2, email = $3, display_name = $4, password_hash = $5,
                totp_secret = $6, last_totp_step = NULL, status = 'active', disabled_at = NULL,
                must_change_password = true, file_upload_enabled = false,
                internet_access_enabled = true, password_login_enabled = true
          WHERE id = $1 AND status = 'disabled'
          RETURNING id, login, display_name, role, fde_name, auth_source, status, created_at, file_upload_enabled,
                    internet_access_enabled,
                    password_login_enabled,
                    totp_login_enabled, last_activity_at,
                    (totp_secret IS NOT NULL) AS totp_enabled`,
        [
          existing.id, trimmedLogin, trimmedEmail,
          typeof display_name === 'string' && display_name.trim() !== '' ? display_name.trim() : trimmedLogin,
          passwordHash, totpSecret,
        ],
      );
      if (!r.rows[0]) {
        throw new AdminError('fde_name_conflict', `fde_name ${fde_name} 已被占用`, { en: `fde_name ${fde_name} is already taken`, httpStatus: 409 });
      }
      await pool.query(`DELETE FROM login_sessions WHERE user_id = $1`, [existing.id]);
      await pool.query(`DELETE FROM login_pending WHERE user_id = $1`, [existing.id]);
      await pool.query(`DELETE FROM api_tokens WHERE user_id = $1`, [existing.id]);
      await pool.query(
        `UPDATE fde_git_accounts
            SET remote_login = NULL, token_ref = NULL, updated_at = now()
          WHERE fde_id = $1`,
        [existing.id],
      );
    } else {
      r = await pool.query(
        `INSERT INTO users (login, email, display_name, role, auth_source, status, password_hash, totp_secret, fde_name, must_change_password)
         VALUES ($1, $2, $3, 'fde', 'local', 'active', $4, $5, $6, true)
         RETURNING id, login, display_name, email, mail_otp_enabled, file_upload_enabled, internet_access_enabled, totp_login_enabled, password_login_enabled, role, fde_name, auth_source, status, created_at, last_activity_at,
                   (totp_secret IS NOT NULL) AS totp_enabled`,
        [
          trimmedLogin, trimmedEmail,
          typeof display_name === 'string' && display_name.trim() !== '' ? display_name.trim() : trimmedLogin,
          passwordHash, totpSecret, fde_name,
        ],
      );
    }
  } catch (err) {
    if (err instanceof AdminError) throw err;
    if (err?.code === '23505') {
      // 表达式唯一索引 0053 生效后，唯一冲突的约束名变成索引名 users_login_lower_ux。
      // detail 子串兜底保留，但它是**巧合式命中**（实测表达式索引报错形如 `Key (lower(login))=(eric) already exists.`，
      // `(lower(login))` 里恰含 `(login)`），不能当判据——判据是点名下面的新索引名。
      if (err.constraint === 'users_login_lower_ux' || String(err.detail ?? '').includes('(login)')) {
        throw new AdminError('login_conflict', `login ${trimmedLogin} 已被占用`, { en: `login ${trimmedLogin} is already taken`,
          httpStatus: 409, details: { field: 'login' },
        });
      }
      // 同上：email 唯一冲突现落在表达式索引 users_email_lower_ux（旧名 users_email_key 已被 0053 删除）。
      if (err.constraint === 'users_email_lower_ux' || String(err.detail ?? '').includes('(email)')) {
        throw new AdminError('email_conflict', `email ${trimmedEmail} 已被占用`, { en: `email ${trimmedEmail} is already taken`, httpStatus: 409 });
      }
      if (err.constraint === 'users_fde_name_key' || String(err.detail ?? '').includes('(fde_name)')) {
        throw new AdminError('fde_name_conflict', `fde_name ${fde_name} 已被占用`, { en: `fde_name ${fde_name} is already taken`, httpStatus: 409 });
      }
    }
    throw err;
  }
  const user = safeUser(r.rows[0]);
  const totpUri = totpSecret ? totp.otpauthUri(totpSecret, { issuer: totpIssuer, label: user.login }) : null;
  // 审计：details 不含口令/种子（红线）。
  if (!deferAudit) {
    await writeUserCreatedAudit(pool, { actorId, login: trimmedLogin, fde_name, reactivated: Boolean(existing) });
  }
  return {
    user,
    reactivated: Boolean(existing),
    ...(previousGitAccount?.token_ref != null ? {
      previousTokenRef: previousGitAccount.token_ref,
      previousGitHostId: previousGitAccount.git_host_id,
    } : {}),
    ...(totpSecret ? { totp_secret: totpSecret, totp_uri: totpUri } : {}),
  };
}

/** 更新管理员允许编辑的用户字段；禁用时原子吊销已有登录会话。 */
export async function updateUser(pool, userId, updates, { actorId = null } = {}) {
  if (updates === null || typeof updates !== 'object' || Array.isArray(updates)) {
    throw new AdminError('validation_failed', '请求体必须是对象', { en: 'the request body must be an object' });
  }
  // #648 B：`confirm_last_admin` 是**控制位**，不是可更新列（API 纯增量：旧客户端不传 ⇒ 行为一字不变）。
  // 必须在「至少一格」与「允许字段」两道校验**之前**摘掉：
  //   - 不摘 ⇒ 它会被当成未知字段 400（`{confirm_last_admin:true}` 明明该报「至少一格」）；
  //   - 摘了但只摘不判 ⇒ `{confirm_last_admin:'true'}` 这种「看起来像布尔」会一路走到 SQL。
  const fields = Object.keys(updates).filter((field) => field !== 'confirm_last_admin');
  const confirmLastAdmin = Object.hasOwn(updates, 'confirm_last_admin')
    ? updates.confirm_last_admin
    : false;
  if (fields.length === 0) {
    throw new AdminError('validation_failed', '至少提供一个可更新字段', { en: 'provide at least one updatable field' });
  }
  const allowed = new Set(['display_name', 'email', 'mail_otp_enabled', 'file_upload_enabled',
    'password_login_enabled', 'totp_login_enabled', 'internet_access_enabled', 'role', 'fde_name', 'status', 'locale']);
  for (const field of fields) {
    if (field === 'login') {
      throw new AdminError('validation_failed', 'login 不可修改', { en: 'login cannot be modified', details: { field: 'login' } });
    }
    if (!allowed.has(field)) {
      throw new AdminError('validation_failed', `不支持更新字段 ${field}`, { en: `updating field ${field} is not supported`, details: { field } });
    }
  }
  // 控制位只认真布尔（与 `mail_otp_enabled` / `file_upload_enabled` 同形状的既有红线）。
  if (Object.hasOwn(updates, 'confirm_last_admin') && typeof confirmLastAdmin !== 'boolean') {
    throw new AdminError('validation_failed', 'confirm_last_admin 必须是布尔值', { en: 'confirm_last_admin must be a boolean', details: { field: 'confirm_last_admin' } });
  }

  // email 可改可清（`null` / 空串 ⇒ 清空）。校验口径与 createUser 同源（同一正则、同一长度上限）——
  // #449 的邮箱验证码通道吃这一列，格式错了到登录时才炸，代价比这里拦下大得多。
  let trimmedEmail = null;
  if (Object.hasOwn(updates, 'email')) {
    if (updates.email === null || (typeof updates.email === 'string' && updates.email.trim() === '')) {
      trimmedEmail = null;
    } else if (typeof updates.email !== 'string' || updates.email.trim().length > 320
        || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(updates.email.trim())) {
      throw new AdminError('validation_failed', 'email 必须是有效邮箱地址', { en: 'email must be a valid email address', details: { field: 'email' } });
    } else {
      trimmedEmail = updates.email.trim();
    }
  }
  if (Object.hasOwn(updates, 'mail_otp_enabled') && typeof updates.mail_otp_enabled !== 'boolean') {
    throw new AdminError('validation_failed', 'mail_otp_enabled 必须是布尔值', { en: 'mail_otp_enabled must be a boolean', details: { field: 'mail_otp_enabled' } });
  }
  // #472 片 A：上传开关同样是布尔（照上面那条的形状）。`'true'` / `1` / `null` 都是「看起来像布尔但不是」，
  // 放进 PG 的 boolean 列会在驱动层报 22P02（人不话），这里当场 400 并点名 field。
  if (Object.hasOwn(updates, 'file_upload_enabled') && typeof updates.file_upload_enabled !== 'boolean') {
    throw new AdminError('validation_failed', 'file_upload_enabled 必须是布尔值', { en: 'file_upload_enabled must be a boolean', details: { field: 'file_upload_enabled' } });
  }
  // feat-261110-02：「允许用 TOTP 登录」同样是布尔（同一形状）。**没有**「必须已绑 TOTP」的交叉防护：
  // 没绑时这一位本来就不起作用（有效因素里的 `totp` 还要看 `hasTotpEnrollment`），
  // 拒绝一个无害的值只会把「先绑 TOTP 再打开」这个顺序变成两次往返。
  if (Object.hasOwn(updates, 'totp_login_enabled') && typeof updates.totp_login_enabled !== 'boolean') {
    throw new AdminError('validation_failed', 'totp_login_enabled 必须是布尔值', { en: 'totp_login_enabled must be a boolean', details: { field: 'totp_login_enabled' } });
  }
  // issue #1214 片 1c：「允许用口令登录」开关（迁移 0063）同样是布尔（照 `totp_login_enabled` 的形状）。
  // `'true'` / `1` / `null` 都是「看起来像布尔但不是」⇒ 当场 400 并点名 field。
  if (Object.hasOwn(updates, 'password_login_enabled') && typeof updates.password_login_enabled !== 'boolean') {
    throw new AdminError('validation_failed', 'password_login_enabled 必须是布尔值', { en: 'password_login_enabled must be a boolean', details: { field: 'password_login_enabled' } });
  }
  // issue #1163（迁移 0060）：「外网访问」开关同样是布尔（照上面 `file_upload_enabled` 的形状）。
  // `'true'` / `1` / `null` 都是「看起来像布尔但不是」，放进 PG 的 boolean 列会在驱动层报 22P02（人不话），
  // 这里当场 400 并点名 field。**没有**交叉防护：这一位今天不拦任何东西（执行在后续里程碑）。
  if (Object.hasOwn(updates, 'internet_access_enabled') && typeof updates.internet_access_enabled !== 'boolean') {
    throw new AdminError('validation_failed', 'internet_access_enabled 必须是布尔值', { en: 'internet_access_enabled must be a boolean', details: { field: 'internet_access_enabled' } });
  }
  // #828 P1：语言偏好。走白名单归一化（`en-US`→`en`、`zh_CN`→`zh-CN` …）；`null` / 空串 / 其他非法值
  // （`fr`、数字）当场 400 并点名 field（与 `file_upload_enabled` 同形状）。迁移 0058 取消「跟随浏览器」
  // ⇒ `null` 不再是「清除」，它现在就是个非法值。
  let nextLocale;
  if (Object.hasOwn(updates, 'locale')) {
    const norm = normalizeUserLocale(updates.locale);
    if (!norm.ok) {
      throw new AdminError('validation_failed', "locale 只允许 'zh-CN' 或 'en'（必须选一个语言）", { en: "locale must be 'zh-CN' or 'en' (a language is required)", details: { field: 'locale' } });
    }
    nextLocale = norm.value;
  }
  // 两条交叉防护（都在写库之前）：开了开关却没邮箱 / 清空邮箱却还开着开关 ⇒ 都会让人**登不进去**
  // （开了开关却没邮箱时 `email_code` 在合取模型下不算有效因素）。这里拒绝保存，而不是让它在登录时才炸。
  // #986 片 A3（第三方评审 MERGE_NO 必修）：updateUser 过去完全不在事务里——SELECT 与 UPDATE 之间没有
  // BEGIN/COMMIT，审计又走 `recordAdminAudit` 的 `.catch(() => {})` ⇒ 审计失败时用户已改、账缺失；并发
  // PATCH 下 SELECT 到的旧值会过期（`from === to` 还会把真实变化滤成不记）。现按类 1 形状重做：
  // `BEGIN` → 行锁读（`FOR UPDATE`，并发 PATCH 串行、from 不再过期）→ 写 → 严格审计 → `COMMIT`；
  // 任一步失败 `ROLLBACK` 并抛（写与审计同生共死）。纯校验（字段白名单 / 布尔 / 邮箱格式 / 语言）留在
  // 事务外——它们不碰库，没必要为一次 400 占用一条连接与行锁；依赖存量行值的交叉校验（邮箱×邮件
  // 验证码）不在这里做——它要读锁内的行，已移到 `FOR UPDATE` 读到 `current` 之后（#986 片 A4 必修1）。
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // 邮箱 / 邮件验证码的交叉校验**依赖存量行值**，已下移到下方 `FOR UPDATE` 读到锁内 `current` 之后
    // 重验（#986 片 A4 二轮评审必修1）：放在拿锁之前读的是事务外非锁快照，并发下不可信。
    if (Object.hasOwn(updates, 'role') && !['fde', 'admin'].includes(updates.role)) {
      throw new AdminError('validation_failed', "role 只允许 'fde' 或 'admin'", { en: "role must be 'fde' or 'admin'", details: { field: 'role' } });
    }
    if (Object.hasOwn(updates, 'status') && !['active', 'disabled'].includes(updates.status)) {
      throw new AdminError('validation_failed', "status 只允许 'active' 或 'disabled'", { en: "status must be 'active' or 'disabled'", details: { field: 'status' } });
    }
    if (Object.hasOwn(updates, 'fde_name')
        && updates.fde_name !== null
        && !projects.validateFdeName(updates.fde_name).ok) {
      throw new AdminError('validation_failed', 'fde_name 非法（小写字母/数字/连字符，≤63）', { en: 'invalid fde_name (lowercase letters, digits, hyphens, ≤63)', details: { field: 'fde_name' } });
    }
    if (Object.hasOwn(updates, 'display_name') && typeof updates.display_name !== 'string') {
      throw new AdminError('validation_failed', 'display_name 必须是字符串', { en: 'display_name must be a string', details: { field: 'display_name' } });
    }

    // #986 片 A3：这条 SELECT 是**审计 before 的唯一来源**（不为审计再查一次库），故把可审计列全读齐；
    // fde_name 兼作改名判据、login 兼作 target。`FOR UPDATE` 是行锁：并发 PATCH 在此串行，读到的
    // before 与本事务即将改的行一致 ⇒ changes 的 from 不再过期（评审必修的第一半）。
    const existing = await client.query(
      `SELECT id, login, display_name, email, mail_otp_enabled, file_upload_enabled, totp_login_enabled,
              password_login_enabled, must_change_password,
              (NULLIF(totp_secret, '') IS NOT NULL) AS has_totp_enrollment,
              internet_access_enabled,
              role, fde_name, status, locale FROM users WHERE id = $1 FOR UPDATE`,
      [userId],
    );
    if (!existing.rows[0]) throw new AdminError('not_found', '用户不存在', { en: 'user does not exist', httpStatus: 404 });
    const current = existing.rows[0];
    // #986 片 A4（二轮评审 MERGE_NO 必修1）：邮箱 / 邮件验证码的交叉校验**依赖存量行值**，必须
    // 在 `FOR UPDATE` 读到锁内 `current` **之后**做。放在拿锁之前读的是事务外非锁快照：并发下
    // 「A 开 `mail_otp_enabled`（当时有邮箱）× B 同时清空 `email`」两个请求的前置校验会双双通过，
    // 落库成「开关开着、邮箱为空、登不进去」。两条输入都以**锁内值**为准：
    //   · 有效邮箱 = 本次写了 email 用本次归一后的 `trimmedEmail`（清空⇒null），没写用 `current.email`；
    //   · 有效开关 = 本次写了 `mail_otp_enabled` 用本次值，没写用 `current.mail_otp_enabled`。
    // 判据不变：有效开关 `=== true` 时要求有效邮箱非空。失败照旧 400 `validation_failed` + `details.field`。
    if (Object.hasOwn(updates, 'mail_otp_enabled') || Object.hasOwn(updates, 'email')) {
      const nextEnabled = Object.hasOwn(updates, 'mail_otp_enabled')
        ? updates.mail_otp_enabled
        : Boolean(current.mail_otp_enabled);
      const nextEmail = Object.hasOwn(updates, 'email') ? trimmedEmail : (current.email ?? null);
      if (nextEnabled === true && (typeof nextEmail !== 'string' || nextEmail.trim() === '')) {
        throw new AdminError('validation_failed', '启用邮件验证码前必须先填写邮箱', { en: 'an email address is required before enabling email verification codes',
          details: { field: 'mail_otp_enabled' },
        });
      }
    }
    const changesFdeName = Object.hasOwn(updates, 'fde_name') && updates.fde_name !== current.fde_name;

    if (changesFdeName && updates.fde_name != null) {
      const duplicate = await client.query(
        `SELECT 1 FROM users WHERE fde_name = $1 AND id <> $2`,
        [updates.fde_name, userId],
      );
      if (duplicate.rows.length > 0) {
        throw new AdminError('fde_name_conflict', `fde_name ${updates.fde_name} 已被占用`, { en: `fde_name ${updates.fde_name} is already taken`, httpStatus: 409 });
      }
    }

    const params = [userId];
    const assignments = [];
    // #986 片 A3：镜像「本次真正写进去的值」，供 changes(before,after) 的 after；只收写过的列。
    const auditAfter = {};
    const setField = (column, value) => {
      params.push(value);
      assignments.push(`${column} = $${params.length}`);
      auditAfter[column] = value;
    };
    if (Object.hasOwn(updates, 'display_name')) {
      const value = updates.display_name.trim();
      setField('display_name', value || current.login);
    }
    if (Object.hasOwn(updates, 'email')) {
      if (trimmedEmail !== null) {
        const duplicate = await client.query(
          `SELECT 1 FROM users WHERE lower(email) = lower($1) AND id <> $2`,
          [trimmedEmail, userId],
        );
        if (duplicate.rows.length > 0) {
          throw new AdminError('email_conflict', `email ${trimmedEmail} 已被占用`, { en: `email ${trimmedEmail} is already taken`, httpStatus: 409 });
        }
      }
      setField('email', trimmedEmail);
    }
    if (Object.hasOwn(updates, 'mail_otp_enabled')) setField('mail_otp_enabled', updates.mail_otp_enabled);
    if (Object.hasOwn(updates, 'file_upload_enabled')) setField('file_upload_enabled', updates.file_upload_enabled);
    if (Object.hasOwn(updates, 'totp_login_enabled')) setField('totp_login_enabled', updates.totp_login_enabled);
    // issue #1214 片 1c：`password_login_enabled` 走同一个 setField ⇒ `admin.user_updated` 的 changes
    // 自动带上它的 `{from, to}`（current 里已读到锁内旧值）。
    if (Object.hasOwn(updates, 'password_login_enabled')) setField('password_login_enabled', updates.password_login_enabled);
    if (Object.hasOwn(updates, 'internet_access_enabled')) setField('internet_access_enabled', updates.internet_access_enabled);
    if (Object.hasOwn(updates, 'locale')) setField('locale', nextLocale);
    if (Object.hasOwn(updates, 'role')) setField('role', updates.role);
    if (Object.hasOwn(updates, 'fde_name')) setField('fde_name', updates.fde_name);
    if (Object.hasOwn(updates, 'status')) {
      params.push(updates.status);
      assignments.push(`status = $${params.length}`);
      auditAfter.status = updates.status; // 与 setField 同口径（status 走原始 push，不经 setField）
      assignments.push(`disabled_at = CASE WHEN $${params.length} = 'disabled' THEN now() ELSE NULL END`);
    }

    // issue #1214 片 1c（三开关「合取」模型的管理台写侧）：**有效因素集合不能为空**。
    // 登录侧（片 1b）对「一个方式都过不了」的死配置是拒登；管理台如果照样让它存进库，
    // 管理员就等于把账号锁死在外面。这里拿**锁内 `current` + 本次 updates** 算出写入后的
    // 有效值，交给与登录**同一纯函数** `requiredFactors` 判（不另写一份判据，避免两处漂移）。
    const nextPasswordLoginEnabled = Object.hasOwn(updates, 'password_login_enabled')
      ? updates.password_login_enabled
      : current.password_login_enabled !== false;
    const nextTotpLoginEnabled = Object.hasOwn(updates, 'totp_login_enabled')
      ? updates.totp_login_enabled
      : current.totp_login_enabled !== false;
    const nextMailOtpEnabled = Object.hasOwn(updates, 'mail_otp_enabled')
      ? updates.mail_otp_enabled
      : Boolean(current.mail_otp_enabled);
    // 有效邮箱口径与上面 `mail_otp_enabled × email` 交叉防护完全一致。
    const nextEmail = Object.hasOwn(updates, 'email') ? trimmedEmail : (current.email ?? null);
    // `must_change_password === true` 时不许关口令登录：管理员刚重置过口令（`resetUserPassword` 会同时
    // 置 `must_change_password = true` 与 `password_login_enabled = true`），此时把口令认证关掉会造出
    // 「既不能免口令登录、也不能改密」的账号。
    if (Object.hasOwn(updates, 'password_login_enabled') && updates.password_login_enabled === false
        && current.must_change_password === true) {
      throw new AdminError('validation_failed', '该账号必须先修改口令，在此之前不能关闭口令登录',
        { en: 'this account must change its password first, so password login cannot be turned off yet',
          details: { field: 'password_login_enabled' } });
    }
    const nextFactors = requiredFactors({
      passwordLoginEnabled: nextPasswordLoginEnabled,
      hasTotpEnrollment: current.has_totp_enrollment === true,
      totpLoginEnabled: nextTotpLoginEnabled,
      mailOtpEnabled: nextMailOtpEnabled,
      email: nextEmail,
    }).factors;
    if (nextFactors.length === 0) {
      // `details.field` 指到「本次关掉的那一位」（真正触发的那一格），都没关（例如只清了邮箱）则回落到
      // `password_login_enabled`（合取模型的默认落点）。
      const turnedOff = ['password_login_enabled', 'totp_login_enabled', 'mail_otp_enabled']
        .find((k) => Object.hasOwn(updates, k) && updates[k] === false && current[k] !== false);
      throw new AdminError('validation_failed', '至少要保留一种登录认证方式（口令 / 邮件验证码 / TOTP）',
        { en: 'at least one login method (password / email code / TOTP) must remain enabled',
          details: { field: turnedOff ?? 'password_login_enabled' } });
    }
    // issue #1219 片 3a-2（C-2）：判据由「三个开关任一真的改了值」收敛成「**有效因素集合**变了」
    // （同一个 UPDATE 里裸推 `auth_policy_epoch`，不进 `auditAfter`：它不是用户可见字段、不属审计 changes）。
    //   · before = 锁内 `current` 的运行时事实（与登录侧算 `requiredFactors` 的输入同口径：开关「没被关」
    //     就是开/勾，邮箱为空串/NULL 一律算未登记）；
    //   · after  = 本次写入后的值（`updates` 优先，没写就用 `current`）。
    //   bump 条件：① 集合成员不同；② 成员看着一样但 `email_code` 在 before/after **任一侧**有效且邮箱身份
    //   变了（换了信箱就是在换投递目标，在飞挂起登录里算出的旧 required 不能继续用）。
    // 写回同值 / 只改 display_name 等别的字段 ⇒ 集合不变 ⇒ 不 bump。**不动 `auth_epoch`**——改登录策略
    // 不吊销已签会话（与既有 `totp_login_enabled` 口径一致）。
    const beforeEmail = current.email ?? null;
    const beforeFactors = effectiveFactors({
      passwordLoginEnabled: current.password_login_enabled !== false,
      hasTotpEnrollment: current.has_totp_enrollment === true,
      totpLoginEnabled: current.totp_login_enabled !== false,
      mailOtpEnabled: current.mail_otp_enabled === true,
      email: beforeEmail,
    });
    const afterFactors = effectiveFactors({
      passwordLoginEnabled: nextPasswordLoginEnabled,
      hasTotpEnrollment: current.has_totp_enrollment === true,
      totpLoginEnabled: nextTotpLoginEnabled,
      mailOtpEnabled: nextMailOtpEnabled,
      email: nextEmail,
    });
    const emailIdentityChanged = (beforeEmail ?? '') !== (nextEmail ?? '');
    const policyChanged = factorKey(beforeFactors) !== factorKey(afterFactors)
      || (emailIdentityChanged
        && (beforeFactors.includes('email_code') || afterFactors.includes('email_code')));
    if (policyChanged) assignments.push('auth_policy_epoch = auth_policy_epoch + 1');

    let result;
    // #648 B（判据来自 issue #648）：**最后一名 active admin 不能消失**。
    //   本次更新会把这一行移出「role='admin' AND status='active'」集合时——**降级与停用同一条判据**（关心的是
    //   “改完之后还有没有 active admin”，与它是被降级还是被停用无关）——必须还有第二名 active admin 留下。
    //   按**目标账号**判，不按 actor：actor 自己是不是 admin 与本判据无关（既有的 `self_delete` 在 deleteUser
    //   里、只管“不能停用自己”；这里新增的是“不能把最后一名 admin 改没了”，两条互不干涉）。
    // ⚠ **同一条 SQL**：「还有没有别人」写在 UPDATE 的 WHERE 里，而不是先 SELECT 数一遍再 UPDATE。
    //   先查后改在并发下会双双通过（两个请求各自降级一名 admin，数的时候对方都还活着）；写进 WHERE 后
    //   判定与写入共用同一语句快照，不留下跨往返的窗口。
    //   `users.role`/`users.status` 在 UPDATE 的 WHERE 里看到的是**改前值**（PG 语义），子查询里那个同名表
    //   同理——所以子查询必须 `id <> users.id` 把目标行本身排掉，否则“它自己”会被当成“还有别人”。
    // 两个触发条件**分开留名**：错误里的 `details.field` 必须指到**真正在改的那一格**
    // （`docs/api/portal.md` PATCH 用户端点写的就是这个口径）。只看「请求里有没有 role」会指错：
    // `{role:'admin', status:'disabled'}` 里 role 根本没离开集合，触发者是 status。
    const leavesByRole = Object.hasOwn(updates, 'role') && updates.role !== 'admin';
    const leavesByStatus = Object.hasOwn(updates, 'status') && updates.status !== 'active';
    const leavesActiveAdminSet = leavesByRole || leavesByStatus;
    // #986 片 A4（二轮评审 MERGE_NO 必修2）：把「会让 active admin 集合变小」的更新在全局串行化。
    //   为什么需要它：`lastAdminGuard` 的 `EXISTS（还有没有别的 active admin）` 写在 UPDATE 的 WHERE 里，
    //   旧注释以为「写进 WHERE 就不留跨往返窗口」——这在 READ COMMITTED 下**不成立**：两个事务各自降级
    //   仅剩的两名 admin 时，双方语句快照里对方都还 active ⇒ 双双通过 ⇒ 最后 0 个 admin。
    //   `pg_advisory_xact_lock` 是事务级锁（COMMIT/ROLLBACK 才释放）；拿到它之后再跑 UPDATE，`EXISTS`
    //   读到的一定是**前一个已提交事务**的结果 ⇒ 第二个事务看到「已没别人」⇒ WHERE 过滤 ⇒ 0 行 ⇒ 409。
    //   为什么只在这条路径加：只有「让 active admin 集合变小」的更新会动摇这条不变量；普通改昵称/邮箱
    //   等不涉及集合缩小，若也上这把全局锁会把所有用户更新白白串行化。判据 `leavesActiveAdminSet` 只由
    //   请求体（role/status）决定、不依赖存量行值，故能在拿锁前算出。锁序固定为「先 FOR UPDATE 行锁、
    //   后这把 advisory」，且本路径是唯一持有者且顺序恒定 ⇒ 无死锁。WHERE 里的 lastAdminGuard 保留作纵深防御。
    if (leavesActiveAdminSet) {
      await lockLastAdminGuard(client);   // issue #1001：抽成导出（行为不变），三条自动路径复用同一把锁
    }
    // #648 D：actor 自己就是目标 ⇒ 自降级/自停用。最后一名 active admin 把自己改没了以后，
    //   管理台只有 admin 进得去 ⇒ 再没人能把他升回来，这一刀不可逆。`confirm_last_admin` 是为
    //   「另一名 admin 处置最后一名 admin」设计的，救不了自锁死 ⇒ 对**自**降级确认位不生效，
    //   护栏照旧（即使 confirmLastAdmin === true 也必须把自降级拦下）。
    const isSelf = actorId != null && String(actorId) === String(userId);
    const lastAdminGuard = leavesActiveAdminSet && (confirmLastAdmin !== true || isSelf)
      ? lastAdminGuardSql('users')   // issue #1001：抽成导出（默认 alias='users' 时与原片段逐字同义，行为不变）
      : '';
    try {
      const offboardingGuard = updates.status === 'active' || changesFdeName
        ? `AND NOT EXISTS (SELECT 1 FROM fde_offboarding WHERE fde_id = users.id)`
        : '';
      // #648 A：工位（seat）一旦实体化，`fde_name` 就是它的物理身份——`containers.fde_name`
      //   （schema.sql:148 冗余列）、`containers.container_name = fde-<name>`、`fde_networks.network_name = fde-<name>`、
      //   家目录 `userSpaceRoot/<fde_name>`、以及 docker 容器/网络本体，全部钉在旧名上。portal 事务里只改
      //   `users.fde_name` 一列会留下新旧名并存的静默不一致；要诚实连带就得改 docker + 文件系统，那是
      //   runner/deploy 的范畴（本单红线），不是这一列能原子带走的 ⇒ 对已实体化的工位**拒绝改名**。
      //   未实体化（无容器/无网络，例如尚未 provisioning 的账号）时名字还没绑到任何物理资源 ⇒ 允许，
      //   `fde_name_conflict` 查重路径原样不变。判据写进 UPDATE 的 WHERE（与 offboarding 护栏同法），
      //   判定与写入共用同一语句快照，不留跨往返窗口。
      const immutableGuard = changesFdeName
        ? `AND NOT EXISTS (SELECT 1 FROM containers WHERE user_id = users.id)
               AND NOT EXISTS (SELECT 1 FROM fde_networks WHERE fde_id = users.id)`
        : '';
      result = await client.query(
        `WITH updated AS (
           UPDATE users SET ${assignments.join(', ')}
            WHERE id = $1 ${offboardingGuard} ${immutableGuard} ${lastAdminGuard}
            RETURNING id, login, display_name, email, mail_otp_enabled, file_upload_enabled, totp_login_enabled, password_login_enabled, internet_access_enabled, role, fde_name, auth_source, status, created_at, last_activity_at, locale,
                      (totp_secret IS NOT NULL) AS totp_enabled
         ), revoked AS (
           UPDATE login_sessions SET revoked_at = now()
            WHERE user_id = (SELECT id FROM updated)
              AND revoked_at IS NULL
              AND EXISTS (SELECT 1 FROM updated WHERE status = 'disabled')
            RETURNING id
         )
         -- issue #497：last_activity_at 已在上面 RETURNING 的列清单里（它是 users 的真列 ⇒ 拿真实值）。
         -- 这里不许再补 NULL::timestamptz AS last_activity_at：同名列会赢过真值
         --   （node-pg 里重复列名后者覆盖前者）⇒ DTO 永远报「从未活动」，而库里明明存着时刻。
         --   last_login_at 必须继续写 NULL：它不是列，是 listUsers 里从 login_sessions 聚合出来的派生量。
         SELECT updated.*, NULL::timestamptz AS last_login_at FROM updated`,
        params,
      );
    } catch (err) {
      if (err?.code === '23505' && err?.constraint === 'users_fde_name_key') {
        throw new AdminError('fde_name_conflict', `fde_name ${updates.fde_name} 已被占用`, { en: `fde_name ${updates.fde_name} is already taken`, httpStatus: 409 });
      }
      // 并发下「先查后写」会漏（两个请求同时通过上面的 SELECT）⇒ 唯一索引是最后一道，映射成同一个错误码。
      // 0053 后唯一载体是表达式索引 users_email_lower_ux（旧名 users_email_key 已删）；这里漏点名就会暴成 500。
      if (err?.code === '23505' && err?.constraint === 'users_email_lower_ux') {
        throw new AdminError('email_conflict', `email ${trimmedEmail} 已被占用`, { en: `email ${trimmedEmail} is already taken`, httpStatus: 409 });
      }
      throw err;
    }
    if (!result.rows[0]) {
      const offboarding = updates.status === 'active' || changesFdeName
        ? await client.query(`SELECT 1 FROM fde_offboarding WHERE fde_id = $1`, [userId])
        : { rows: [] };
      if (offboarding.rows.length > 0) {
        throw new AdminError('user_offboarding', '用户正在下线或处于保留期，不能重新启用或修改 FDE 名称', { en: 'the user is being offboarded or in the retention period, so re-enabling or changing the FDE name is not allowed', httpStatus: 409 });
      }
      // #648 A：改名一格未命中且不是下线中 ⇒ 是因为工位已实体化（容器/网络存在）。
      //   回查只为选对错误码（判据本身已在上面 UPDATE 的 WHERE 里跑过，与 offboarding 同法）。
      if (changesFdeName) {
        const seat = await client.query(
          `SELECT 1 AS hit FROM containers WHERE user_id = $1
           UNION ALL
           SELECT 1 AS hit FROM fde_networks WHERE fde_id = $1
           LIMIT 1`,
          [userId],
        );
        if (seat.rows.length > 0) {
          throw new AdminError('fde_name_immutable',
            '工位名不可改，需新建（改名要连带迁移 docker 容器/网络与家目录，本端点不跨 runner/deploy）',
            { en: 'the workstation (FDE) name cannot be renamed once provisioned—renaming it would have to migrate the Docker container/network and home directory, which this endpoint does not do across runner/deploy; create a new one instead',
              httpStatus: 409, details: { field: 'fde_name' } });
        }
      }
      // UPDATE 一行没命中 ⇒ 回查一次，只为**选对错误码**（判据本身已经在上面那条语句里跑过了，
      // 与 offboarding 那条既有写法同法）。护栏没参与时不多花这一次查询。
      if (lastAdminGuard) {
        const lastOne = await client.query(
          `SELECT 1 FROM users guarded
            WHERE guarded.id = $1
              AND guarded.role = 'admin' AND guarded.status = 'active'
              AND NOT EXISTS (SELECT 1 FROM users other
                               WHERE other.role = 'admin' AND other.status = 'active'
                                 AND other.id <> guarded.id)`,
          [userId],
        );
        if (lastOne.rows.length > 0) {
          // #648 D：目标就是自己 ⇒ 确认位也救不了（降完没人能把自己升回），文案据 isSelf 分支；
          //   错误码仍是 `last_admin`（与「另一名 admin 处置最后一名」共用同一条判据与同一码，
          //   契约不为 D 新增码），但自降级的文案不再建议「带 confirm」，因为它带不上。
          throw new AdminError('last_admin',
            isSelf
              ? '这是最后一名 active 管理员，不能把自己降级或停用（降完无人能把你升回管理台，确认位也救不了）'
              : '这是最后一名 active 管理员，降级或停用后无人在管理台（确认请带 confirm_last_admin: true）',
            { en: isSelf
              ? 'this is the last active administrator, so you cannot demote or disable your own account (no one would be left to restore it; confirm_last_admin does not override)'
              : 'this is the last active administrator, so demoting or disabling the account would leave no one in the admin console (send confirm_last_admin: true to override)',
              httpStatus: 409,
              details: { field: leavesByRole ? 'role' : 'status' } });
        }
      }
      throw new AdminError('not_found', '用户不存在', { en: 'user does not exist', httpStatus: 404 });
    }
    await writeAuditOrThrow(client, actorId, 'admin.user_updated', current.login, {
      // #986 片 A3：details 记「改成了什么」而非只记字段名。before=current（更新前读到的行），
      // after=auditAfter（本次写库值），键集=auditAfter 的键（= 真正写过的列；changes 会滤掉没变的）。
      // sensitive 目前为空：updateUser 不能改口令/种子，可审计列全是短标量 ⇒ 记真值。
      // ⚠ 若将来加入凭据类字段（口令 / TOTP 种子 / API key 等），必须把它的列名放进 sensitive：
      //    changes() 对它只记 {changed:true}，绝不把值写进账上（§3/§8 脱敏红线）。
      changes: changes(current, auditAfter, Object.keys(auditAfter), { sensitive: [] }),
    });
    // #648 B：显式确认位**真的救下了一次拦截**才多落这一行。#986 片 A3：这行**也在同一事务里、同样严格**
    // （走 `writeAuditOrThrow`）——过去它跟 `admin.user_updated` 一样是 COMMIT 后吞错的 `recordAdminAudit`，
    // 审计失败时确认台账会缺。事实仍取**更新之后**的存量数，不拿请求体当事实：带确认位但本来就没拦住
    //（库里还有别人）时不多写一行假台账。
    if (confirmLastAdmin === true && leavesActiveAdminSet) {
      const remaining = await client.query(
        `SELECT count(*)::int AS active_admins FROM users WHERE role = 'admin' AND status = 'active'`,
      );
      if (Number(remaining.rows[0]?.active_admins ?? 0) === 0) {
        await writeAuditOrThrow(client, actorId, 'admin.user_last_admin_confirmed', current.login, {
          confirm_last_admin: true,
          remaining_active_admins: 0,
          role: result.rows[0].role,
          status: result.rows[0].status,
        });
      }
    }
    // #828 P1：语言偏好单独留一条台账。值写**人读**名称。迁移 0058 取消「跟随浏览器」后写侧 `null` 已
    // 被 400 拒 ⇒ 下面的 `nextLocale === null` 分支不可达，留着只是别把值写成字符串 "null" 的兜底。
    if (Object.hasOwn(updates, 'locale')) {
      await writeAuditOrThrow(client, actorId, 'admin.user_locale_updated', current.login, {
        locale: nextLocale === null ? '跟随浏览器' : nextLocale,
      });
      // #1008：语言变了 ⇒ 该工位的 `~/AGENTS.md` 要按新语言重物化（物化时才读 `users.locale`）。
      // 与语言写入**同一条事务**：要么「改了语言且排了重物化」，要么两件事一起回滚——
      // 否则会出现「库里已是英文、盘上永远中文」那种没人看得出来的不一致。
      if (result.rows[0]?.fde_name) {
        await enqueueMaterializeChange(client, { fdeId: result.rows[0].id, op: 'upsert' });
      }
    }
    await client.query('COMMIT');
    return { user: safeUser(result.rows[0]) };
  } catch (err) {
    // 任一步失败（校验/写/严格审计）⇒ 回滚，业务写与审计一并撤销，再原样抛给上层（PATCH 处理器）映射成响应。
    // 这里绝不吞：吞了就是「到底改没改成」无人知晓，正是评审要修的那个病。
    await client?.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client?.release();
  }
}

/** 有 FDE 资源时排队下线；无资源用户立即禁用。用户行永久保留。 */
export async function deleteUser(pool, { actorId, userId, config, log = console } = {}) {
  if (actorId === userId) {
    throw new AdminError('self_delete', '管理员不能停用自己的账号', { en: 'an admin is not allowed to disable their own account', httpStatus: 409 });
  }

  let userLogin;
  let fdeName;
  let offboarding = null;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const target = await client.query(
      `SELECT id, login, fde_name, role, status FROM users WHERE id = $1 FOR UPDATE`,
      [userId],
    );
    if (!target.rows[0]) throw new AdminError('not_found', '用户不存在', { en: 'user does not exist', httpStatus: 404 });
    userLogin = target.rows[0].login;
    fdeName = target.rows[0].fde_name;

    // #986 片 A4（三轮评审 MERGE_NO 必修）：`deleteUser` 与 `updateUser` 共用同一把 advisory lock。
    // 为什么必须共用：`deleteUser` 把目标置 `status = 'disabled'`——一名 active admin 被停用就是从
    // active admin 集合里减一人，它争的是与 `updateUser` 的 `lastAdminGuard` **同一条**全局不变量
    // 「users 里至少留一名 `role='admin' AND status='active'`」。两条入口必须落到**同一把**锁上
    // （复用 `LAST_ADMIN_LOCK_KEY`，绝不再起新键——新键＝没串行化：两条路径各锁各的，照样能清零）。
    // 反例：两名 active admin 互相 `deleteUser` 对方——两个事务锁的是**不同**的用户行（行锁互不阻塞），
    // `self_delete` 又因 actor ≠ target 拦不住 ⇒ 缺这把锁就是各自提交、0 名 active admin。
    //
    // 锁序（防死锁）：先目标行 `... FOR UPDATE`（上面已取），后这把 `pg_advisory_xact_lock`——与
    // `updateUser` 恒定同序（它也是 FOR UPDATE 之后才取 advisory）。两条路径取锁顺序一致 ⇒ 不会交叉
    // 等待 ⇒ 无死锁；advisory 是事务级（`_xact_`），COMMIT/ROLLBACK 才释放，绝不跨事务持有。
    //
    // 只在目标**当前确为 active admin** 时才上锁：目标本就不是 admin、或早已停用 ⇒ 减不出人，既无需
    // 串行化，也不该为一台无关账号的下线上一把全局锁。护栏按**目标账号**判、不按 actor（与 updateUser
    // 同口径）；上面的 `self_delete` 自停用护栏**保留**——两者互不替代（self_delete 管“别停自己”，
    // 本护栏管“别把最后一名停掉”，交叠但不等价）。
    if (target.rows[0].role === 'admin' && target.rows[0].status === 'active') {
      await lockLastAdminGuard(client);   // issue #1001：抽成导出（行为不变），与 updateUser 复用同一把锁
      // 判定用**锁内**事实，不是请求体（请求体里没有集合信息）。目标行已被本事务 `FOR UPDATE` 锁住、
      // advisory 又把其它“缩集合”写者挡在门外 ⇒ 这个 count 在本事务提交前不会变。数的是“除目标外还有
      // 几名 active admin”：0 ⇒ 这次停用会让集合归零 ⇒ 拒。与 updateUser 的 `last_admin` 同码、同 409、
      // 同 details.field='status'（前端已能处理）。
      const remaining = await client.query(
        `SELECT count(*)::int AS remaining_active_admins
           FROM users
          WHERE role = 'admin' AND status = 'active' AND id <> $1`,
        [userId],
      );
      if (Number(remaining.rows[0]?.remaining_active_admins ?? 0) === 0) {
        throw new AdminError('last_admin',
          '这是最后一名 active 管理员，停用（下线）后无人在管理台',
          {
            en: 'this is the last active administrator, so disabling this account would leave no one in the admin console',
            httpStatus: 409,
            details: { field: 'status' },
          });
      }
    }

    const resources = await client.query(
      `SELECT (
         EXISTS (SELECT 1 FROM containers WHERE user_id = $1)
         OR EXISTS (SELECT 1 FROM fde_networks WHERE fde_id = $1)
         OR EXISTS (SELECT 1 FROM port_allocations WHERE fde_id = $1)
         OR EXISTS (SELECT 1 FROM fde_llm_bindings WHERE fde_id = $1)
         OR EXISTS (SELECT 1 FROM fde_git_accounts WHERE fde_id = $1)
         OR EXISTS (SELECT 1 FROM fde_onboarding WHERE fde_id = $1)
         OR EXISTS (SELECT 1 FROM fde_offboarding WHERE fde_id = $1)
         OR EXISTS (SELECT 1 FROM projects WHERE user_id = $1)
         OR EXISTS (SELECT 1 FROM chat_sessions WHERE user_id = $1)
         OR EXISTS (SELECT 1 FROM usage_ledger WHERE user_id = $1)
         OR EXISTS (SELECT 1 FROM materialize_revisions WHERE fde_id = $1)
       ) AS has_resources`,
      [userId],
    );

    if (resources.rows[0]?.has_resources || workspaceExists(config, fdeName)) {
      if (!fdeName || !projects.validateFdeName(fdeName).ok) {
        throw new AdminError('user_fde_name_missing', '有关联资源的用户缺少有效 fde_name，无法安全下线', { en: 'the user has associated resources but no valid fde_name, so it cannot be safely offboarded', httpStatus: 409 });
      }
      offboarding = await enqueueOffboarding(client, { fdeId: userId, fdeName });
      await client.query(
        `UPDATE users SET status = 'disabled', disabled_at = COALESCE(disabled_at, now()) WHERE id = $1`,
        [userId],
      );
      await client.query(`DELETE FROM login_sessions WHERE user_id = $1`, [userId]);
      await client.query(`DELETE FROM login_pending WHERE user_id = $1`, [userId]);
      await client.query(`DELETE FROM api_tokens WHERE user_id = $1`, [userId]);
      // 撤预览 grant 的口径与 offboarding / 改块**完全一致**（#252）：只撤 `state = 'active'`。
      // 旧写法把 `used` 一起抓并顺手 `used_at = NULL`：能过双向 CHECK，但抹掉了「这张票何时被消费」
      // 的审计事实（篡改历史）；而 used 本身早已不授予访问（forwardAuth 只认 active），抓它没有收益。
      await client.query(
        `UPDATE preview_grants
            SET state = 'revoked', revoked_at = COALESCE(revoked_at, now())
          WHERE state = 'active'
            AND (user_id = $1 OR issuer_id = $1
              OR allocation_id IN (SELECT id FROM port_allocations WHERE fde_id = $1))`,
        [userId],
      );
      // #986 片 A4（四轮评审 MERGE_NO 必修3）：offboarding 审计与「置 disabled」同事务、COMMIT 之前，
      // 用本文件既有的 writeAuditOrThrow（与 updateUser 同口径）。旧写法在 COMMIT 之后走吞错的
      // recordAdminAudit ⇒ 用户已停用而 `admin.user_offboarding_started` 可能缺失，正是本单在修的病。
      await writeAuditOrThrow(client, actorId, 'admin.user_offboarding_started', userLogin, {
        user_id: userId,
        fde_name: fdeName,
      });
    } else {
      await client.query(
        `UPDATE users SET status = 'disabled', disabled_at = COALESCE(disabled_at, now()) WHERE id = $1`,
        [userId],
      );
      await client.query(`DELETE FROM login_sessions WHERE user_id = $1`, [userId]);
      await client.query(`DELETE FROM login_pending WHERE user_id = $1`, [userId]);
      await client.query(`DELETE FROM api_tokens WHERE user_id = $1`, [userId]);
      // 同上：只撤 active，不动 used（#252 口径）。
      await client.query(
        `UPDATE preview_grants
            SET state = 'revoked', revoked_at = COALESCE(revoked_at, now())
          WHERE state = 'active' AND (user_id = $1 OR issuer_id = $1)`,
        [userId],
      );
      // 同上（#986 片 A4 四轮评审必修3）：立即禁用的审计也在同事务、COMMIT 前写，失败 ⇒ 整笔回滚
      // ⇒ 用户仍是 active，不留「已停用而账没记」窗口。每个分支各写自己那一笔，绝不两笔都写。
      await writeAuditOrThrow(client, actorId, 'admin.user_disabled', userLogin, { user_id: userId });
    }
    await client.query('COMMIT');
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => {});
    if (err instanceof AdminError) throw err;
    if (err?.code === '23503') {
      throw new AdminError('user_has_related_data', '用户仍有关联记录，无法直接删除', { en: 'the user still has related records, so it cannot be deleted directly', httpStatus: 409 });
    }
    throw err;
  } finally {
    client?.release();
  }
  if (offboarding) return { ok: true, offboarding };
  if (fdeName) {
    try {
      removeGitCredentialFile({ config, fdeName });
    } catch (err) {
      log.warn?.(`[admin] disabled user git credential cleanup failed for ${fdeName}: ${String(err?.message ?? err)}`);
    }
  }
  return { ok: true };
}

/**
 * 重置口令并吊销全部现存登录会话。
 * #255：同时置 `must_change_password = true`——管理员重置的口令是「管理员选一个、转告本人」的，
 * 不经过本人之手 ⇒ 重置后仍欠一次改密（清旗标的唯一出口是 `POST /api/me/password`，portal.md §2.6a）。
 * 对照：同文件的 `enrollUserTotp`/`resetUserTotp` 不动口令 ⇒ 不置旗标。
 *
 * #1087 阻断项 #2：**本函数此前不 bump `auth_epoch`、也不作废 `login_pending`**（只有 `password-reset.js` 会）。
 * 典型事故：账号被盗 → 管理员重设口令 → 攻击者手上那枚**尚未完成二因素**的 pending 照样能换出会话；
 * 而旧版只改哈希 ⇒ 即使它正卡在「pending 已消费、会话未建」的窗口里，那条条件 INSERT 也照插。
 * ⇒ 现在走共用函数 `auth.bumpAuthEpoch`（同事务）：bump 作废旧凭据证明 + 作废全部未消费 pending。
 * 因为 bump 需要 client（与换口令同事务），原先那条单语句 CTE 改成显式事务；错误码与响应形状逐字不变。
 */
export async function resetUserPassword(pool, userId, password, { actorId = null, limits = {} } = {}) {
  validatePassword(password, limits);
  const existing = await pool.query(`SELECT id, login FROM users WHERE id = $1`, [userId]);
  if (!existing.rows[0]) throw new AdminError('not_found', '用户不存在', { en: 'user does not exist', httpStatus: 404 });
  const passwordHash = await auth.hashPassword(password);
  const now = new Date();
  const client = await pool.connect();
  let result;
  try {
    await client.query('BEGIN');
    // ① 换哈希 + 置首登改密旗标。
    // issue #1214 片 1c：同一条 UPDATE 里同时 `password_login_enabled = true` 且 `auth_policy_epoch` +1。
    // 为什么：重置口令的前提是「这个人还能用口令登进来改密」——若该账号已被设为免口令（片 1c 的开关），
    // 重置后管理员给的新口令就永远用不上（`must_change_password` 变成一条无出口的锁）。策略版本号同事务
    // 裸推（与登录侧 `login_pending.auth_policy_epoch` 闸同口径，改策略即失效在飞挂起登录）。
    result = await client.query(
      `UPDATE users
          SET password_hash = $2, must_change_password = true,
              password_login_enabled = true, auth_policy_epoch = auth_policy_epoch + 1
        WHERE id = $1 RETURNING id, login`,
      [userId, passwordHash],
    );
    if (!result.rows[0]) {
      await client.query('ROLLBACK');
      throw new AdminError('not_found', '用户不存在', { en: 'user does not exist', httpStatus: 404 });
    }
    // ② #1087：bump 认证版本号 + 作废未消费的待决登录（同事务，两件事要么都成立）。
    await auth.bumpAuthEpoch(client, userId, { now });
    // ③ 全量吊销现存会话（旧口令登进来的副本必须当场失效；留任何一条都等于没重置）。
    await client.query(
      `UPDATE login_sessions SET revoked_at = now()
        WHERE user_id = $1 AND revoked_at IS NULL`,
      [userId],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release?.();
  }
  await recordAdminAudit(pool, actorId, 'admin.user_password_reset', result.rows[0].login);
  return { ok: true };
}

/**
 * 本人自助改密（#255 首登强制改密的唯一出口，portal.md §2.6a）。与 `resetUserPassword` 的三点差别：
 *   ① 要先验**当前口令**（复用 `auth.verifyPassword`——它才是校验 scrypt 自描述哈希的那把尺子，
 *      自己再写一份就等于给同一个凭据两套判据）；
 *   ② **保留当前会话**，只吊销该用户**其它** `login_sessions`（`id <> 当前会话`）——
 *      管理员那条是全量吊销，本端点照抄会把人当场踢下线，「改完密又要重新登录」= 体感改密失败，
 *      而受限会话门此时已经放行（旗标刚清），用户只会看到「登录又过期了」；
 *   ③ 成功后清 `must_change_password=false`（这就是改密屏的出口）。
 *
 * #1087 阻断项 #2：自助改密也是一次**口令变更** ⇒ 与管理员重置同口径走 `auth.bumpAuthEpoch`（bump 版本号
 * + 作废未消费 pending，挡住「攻击者手上未完成的半程登录」）。它与管理员那条的唯一差别就在**当前会话**：
 * bump 会把所有旧会话（含当前这枚）作废，所以同事务里把当前会话行的 `auth_epoch` 刷到新值（= 随新 epoch
 * 重签），② 的「保留当前会话」才能在新读取闸下仍然成立（portal.md §2.6a）。
 *
 * 错误码复用（**不新造**）：
 *   - 当前口令不对 → `invalid_credentials` + 401，与登录失败同一个码：语义完全相同
 *     （同一个主体、同一份凭据、同一个失败原因），新造一个码只会让前端多一条分支、
 *     并额外泄露「会话有效但口令错」这个此前不存在的事实；
 *   - 新口令不合规 / 与当前相同 → `validation_failed` + `details.field='new_password'`；
 *   - `confirm_password` 带了但与 `new_password` 不同 → `validation_failed` + `details.field='confirm_password'`。
 *
 * `confirmPassword`（#255 收尾）：**可选**的客户端一致性校验，见下面 `changeOwnPassword` 体内的注释。
 * 判定与 `new_password` 走**同一组**（旧口令校验之后的那一组），不另起一套路径。
 *
 * 口令明文**绝不入审计**（details 只有 login / 计数）。
 *
 * @returns {{ok: true, password_change_required: false, sessions_revoked: number}}
 */
export async function changeOwnPassword(pool, userId, currentPassword, newPassword, {
  currentSessionId = null, confirmPassword, limits = {}, log = console,
} = {}) {
  // 形状先校验：不合规就不该去跑 scrypt（失败路径也便宜）。
  validatePassword(newPassword, limits, { field: 'new_password' });
  if (!currentSessionId) {
    // 没有会话 id 就没法「保留当前会话」——宁可不改，也不要退化成把人踢下线。
    throw new AdminError('unauthorized', '未认证', { httpStatus: 401, en: 'unauthorized' });
  }
  const existing = await pool.query(
    `SELECT id, login, password_hash, auth_source FROM users WHERE id = $1 AND status = 'active'`,
    [userId],
  );
  const row = existing.rows[0];
  // `password_hash IS NULL`（OIDC 账号 / 未设口令）也落这里：verifyPassword 对 NULL 返回 false。
  if (!row || !(await auth.verifyPassword(currentPassword, row.password_hash, { log }))) {
    throw new AdminError('invalid_credentials', '用户名或口令错误', { en: 'invalid username or password', httpStatus: 401 });
  }
  // ---- 新口令那一组（**旧口令校验之后**才走到，顺序是有意的，见下）----
  // 客户端一致性校验（#255 收尾）：请求体**带了** `confirm_password` 就必须与 `new_password` 相同。
  // 「带了」= 传进来的值不是 `undefined`（JSON 里没这个键 ⇒ `undefined` ⇒ 完全不参与）；
  // `null` / 数字 / 任何不相等的字符串都算「带了且不等」⇒ 400。反向**不要求必填**：
  // 契约 §2.6a 过去只有两个字段，已有绕过前端的调用方（脚本/集成测试），变成必填就是把它们打挂。
  //
  // 为什么挂在这一组（旧口令校验之后），而不是像形状校验那样放在最前面：
  //   ① 不泄露——这一条比较的两个值都是调用方自己给的，跟库里那枚哈希无关；放在旧口令校验
  //      **之前**会让「旧口令填错 + 两次新口令也没对齐」的人拿到 400 `validation_failed` 而不是
  //      401 `invalid_credentials`，即一个还没通过旧口令校验的人因为这条新规则看到了一种新响应，
  //      而这条新规则本身（「confirm 不等」）成了他唯一能撬开的信号。
  //   ② 既有语义零漂移——挂在之后 ⇒ 「旧口令错误」那条响应（状态码、code、details、限流计数、
  //      哈希、旗标、会话）**一字不变**，无论请求带不带 `confirm_password`、带的是什么值。
  //   ③ 与「新口令不得等于当前口令」同组：两条都是「新口令这一格合不合规」，错误形态同一个口径
  //      （`validation_failed` + `details.field`，前端靠 field 决定标红哪一格）。
  // 这条放在 `newPassword === currentPassword` **之前**：它只依赖请求自身，不依赖库里状态，
  // 先报它泄露的信息最少（「你自己两格打得不一样」是纯客户端事实）。
  if (confirmPassword !== undefined && confirmPassword !== newPassword) {
    throw new AdminError('validation_failed', '两次输入的新口令不一致', { en: 'the new password and its confirmation do not match', details: { field: 'confirm_password' } });
  }
  if (newPassword === currentPassword) {
    throw new AdminError('validation_failed', '新口令不得与当前口令相同', { en: 'the new password must not be the same as the current password', details: { field: 'new_password' } });
  }
  const passwordHash = await auth.hashPassword(newPassword);
  // #1087：**一个事务**里办完四件事（原单语句 CTE 不够用：bump 要单独一条语句，那就必须靠事务保原子）：
  //   ① 换哈希 + 清旗标 → ② bump `auth_epoch` 并作废未消费 pending（`auth.bumpAuthEpoch`，阻断项 #2）
  //   → ③ 吊销该用户**其它**会话（`id <> 当前会话`，§2.6a 的「保留当前会话」）
  //   → ④ 把**当前这枚会话**的 `auth_epoch` 刷到新值。
  //
  // ⚠ ④ 是「改完密自己不被踢」的唯一保障：bump 之后当前会话行还带着旧 epoch，而 `findSessionUser` 现在会
  //   比 `s.auth_epoch = u.auth_epoch`（#3 的读取时兜底闸）——不刷这一笔，用户自己马上 401，§2.6a 就形同虚设。
  //   所以自助改密的语义是「**当前会话随新 epoch 重签**（同一枚 token，版本号跟上），其它会话一律吊销」。
  const client = await pool.connect();
  const now = new Date();
  let updated;
  let sessionsRevoked = 0;
  try {
    await client.query('BEGIN');
    updated = await client.query(
      `UPDATE users SET password_hash = $2, must_change_password = false WHERE id = $1 RETURNING id, login`,
      [userId, passwordHash],
    );
    if (!updated.rows[0]) {
      await client.query('ROLLBACK');
      throw new AdminError('unauthorized', '未认证', { httpStatus: 401, en: 'unauthorized' });
    }
    const newAuthEpoch = await auth.bumpAuthEpoch(client, userId, { now });
    const revoked = await client.query(
      `UPDATE login_sessions SET revoked_at = now()
        WHERE user_id = $1
          AND revoked_at IS NULL
          AND id <> $2`,
      [userId, currentSessionId],
    );
    sessionsRevoked = revoked.rowCount ?? revoked.rows?.length ?? 0;
    await client.query(
      `UPDATE login_sessions SET auth_epoch = $2
        WHERE id = $1 AND revoked_at IS NULL`,
      [currentSessionId, newAuthEpoch ?? 0],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release?.();
  }
  await recordAdminAudit(pool, userId, 'user.password_changed', updated.rows[0].login, {
    login: updated.rows[0].login, self_service: true, sessions_revoked: sessionsRevoked,
  });
  return { ok: true, password_change_required: false, sessions_revoked: sessionsRevoked };
}

/** 铸造新的 TOTP 绑定并吊销全部现存登录会话；种子仅在本次响应下发。 */
export async function enrollUserTotp(pool, userId, { actorId = null, totpIssuer = 'erix-station' } = {}) {
  const totpSecret = totp.generateSecret(20);
  const result = await pool.query(
    `WITH target AS (
       UPDATE users SET totp_secret = $2, last_totp_step = NULL,
              -- issue #1214 评审返修 / #1219 片 3a-2：绑定 TOTP **可能改变有效因素集合**（totp_login_enabled
              -- 为真时 totp 会被加进集合）⇒ 无条件**保守 bump**（这里只有一条 SQL、没有拿到行内开关，不判是否
              -- 真的变了）。不 bump 就会留下一条已算出旧 required 的直通登录路径：会话被吊销了、
              -- 条件插入仍命中 ⇒ 签出一枚绕过新生效 TOTP 要求的会话。同语句裸推（原子，不动 auth_epoch）。
              auth_policy_epoch = auth_policy_epoch + 1
        WHERE id = $1
        RETURNING id, login, display_name, role, fde_name, auth_source, status, created_at, file_upload_enabled,
                  internet_access_enabled,
                  password_login_enabled,
                  totp_login_enabled, last_activity_at,
                  (totp_secret IS NOT NULL) AS totp_enabled
     ), revoked AS (
       UPDATE login_sessions SET revoked_at = now()
        WHERE user_id = (SELECT id FROM target)
          AND revoked_at IS NULL
        RETURNING id
     )
     -- issue #497：同 updateUser——真列在 RETURNING 里拿，NULL 补位只留给派生量 last_login_at。
     -- 写成 NULL::timestamptz AS last_activity_at 会把真值覆盖成「从未活动」（重绑不该改活动时间）。
     SELECT target.*, NULL::timestamptz AS last_login_at FROM target`,
    [userId, totpSecret],
  );
  if (!result.rows[0]) throw new AdminError('not_found', '用户不存在', { en: 'user does not exist', httpStatus: 404 });
  const user = safeUser(result.rows[0]);
  const totpUri = totp.otpauthUri(totpSecret, { issuer: totpIssuer, label: user.login });
  await recordAdminAudit(pool, actorId, 'admin.user_totp_enroll', user.login);
  return { user, totp_secret: totpSecret, totp_uri: totpUri };
}

/** 清除 TOTP 绑定并吊销全部现存登录会话，不返回种子。 */
export async function resetUserTotp(pool, userId, { actorId = null } = {}) {
  const result = await pool.query(
    `WITH target AS (
       UPDATE users SET totp_secret = NULL, last_totp_step = NULL,
              -- issue #1214 评审返修 / #1219 片 3a-2：删种子同样**可能改变有效因素集合**（totp 退出）
              -- ⇒ 与 enrollUserTotp 一样保守 bump（不判本行 totp_login_enabled，无条件推）。
              auth_policy_epoch = auth_policy_epoch + 1
        WHERE id = $1 RETURNING id, login
     ), revoked AS (
       UPDATE login_sessions SET revoked_at = now()
        WHERE user_id = (SELECT id FROM target) AND revoked_at IS NULL
        RETURNING id
     )
     SELECT id, login FROM target`,
    [userId],
  );
  if (!result.rows[0]) throw new AdminError('not_found', '用户不存在', { en: 'user does not exist', httpStatus: 404 });
  await recordAdminAudit(pool, actorId, 'admin.user_totp_reset', result.rows[0].login);
  return { ok: true };
}

/**
 * 该 FDE 是否有 queued/running/cancelling 的 run（口径同 sessions.js ACTIVE_RUN_STATES）。
 * admin UI 用它提示「换 provider 影响进行中的 run」。
 */
export async function fdeHasActiveRun(pool, userId) {
  const r = await pool.query(
    `SELECT 1
       FROM runs r
       JOIN chat_sessions s ON s.id = r.session_id
      WHERE s.user_id = $1 AND r.status IN ('queued', 'running', 'cancelling')
      LIMIT 1`,
    [userId],
  );
  return r.rows.length > 0;
}
