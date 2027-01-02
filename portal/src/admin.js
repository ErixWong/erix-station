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
import fs from 'node:fs';
import { revokeReadonlyAccess, syncAuthorizedCopies } from './projects-ro.js'; // 应用货架片 10：supervisor_id/停用变更后的只读拷贝面同步/撤销（§5.2/§8.6）
import { requiredFactors } from './login-email-code.js'; // #1214 片 1c：管理台写侧前置闸复用登录同源的合取判据（纯函数，无环）
import {
  DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, parsePageNumber, parsePageSize, paginationOf,
} from './pagination.js'; // #1213：页码式分页 helpers（共享一份口径，见 pagination.js 头注释）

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
  return `AND (NOT EXISTS (SELECT 1 FROM roles last_admin_guard_role
                            WHERE last_admin_guard_role.id = ${alias}.role_id
                              AND last_admin_guard_role.is_admin)
              OR ${alias}.status <> 'active'
              OR EXISTS (SELECT 1 FROM users last_admin_guard
                           JOIN roles last_admin_guard_role2 ON last_admin_guard_role2.id = last_admin_guard.role_id
                          WHERE last_admin_guard_role2.is_admin
                            AND last_admin_guard.status = 'active'
                            AND last_admin_guard.id <> ${alias}.id))`;
}

/** 角色存在性/解析：值可以是角色 id（uuid）或角色名。找不到 ⇒ 400 validation_failed。 */
async function resolveRoleByIdOrName(client, value, { field = 'role_id' } = {}) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new AdminError('validation_failed', '角色必须是有效的角色 id 或角色名', { en: 'role must be a valid role id or role name', details: { field } });
  }
  const role = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? (await client.query(`SELECT id, name, display_name, is_admin FROM roles WHERE id = $1`, [value])).rows[0]
    : (await client.query(`SELECT id, name, display_name, is_admin FROM roles WHERE name = $1`, [value])).rows[0];
  if (!role) {
    throw new AdminError('validation_failed', `角色 ${value} 不存在`, { en: `role ${value} does not exist`, details: { field } });
  }
  return role;
}

/**
 * 创建用户时的默认角色：**必须是非管理员**（`is_admin=false`）——评审红线：
 * 以前只按 `name='fde'` 找，管理员把 `fde` 改成 `is_admin=true` 后默认建用户 / 重新激活
 * 就会悄悄造出管理员。现口径：
 *   ① `name='fde' AND is_admin=false`；
 *   ② 否则任一 `is_admin=false` 角色（按 `created_at, id` —— 新建的 `fde` 一定排在老角色之后）；
 *   ③ 都没有 ⇒ 新建一个非管理员角色（name 用 `fde` 若空，否则 `member`，保证唯一且 `is_admin=false`）。
 * （roles 是普通数据行，允许管理员改名/删行；这里保证「总有非管理员角色可用」而不是写死）。
 * 导出以供 `cli.js create-user` 共用（两处同一口径）。
 */
export async function resolveDefaultRole(client) {
  let row = (await client.query(
    `SELECT id, name, is_admin FROM roles WHERE name = 'fde' AND is_admin = false`,
  )).rows[0];
  if (row) return row;
  row = (await client.query(
    `SELECT id, name, is_admin FROM roles WHERE is_admin = false ORDER BY created_at ASC, id ASC LIMIT 1`,
  )).rows[0];
  if (row) return row;
  // 一个非管理员角色都没有：新建一个（名字不得重名，且绝不复用 is_admin=true 的行）。
  const fdeTaken = (await client.query(`SELECT 1 FROM roles WHERE name = 'fde'`)).rows.length > 0;
  const base = fdeTaken ? 'member' : 'fde';
  let name = base;
  for (let i = 1; i < 100; i += 1) {
    const taken = (await client.query(`SELECT 1 FROM roles WHERE name = $1`, [name])).rows.length > 0;
    if (!taken) break;
    name = `${base}-${i + 1}`;
  }
  row = (await client.query(
    `INSERT INTO roles (name, display_name, description, is_admin) VALUES ($1, $2, '', false)
     RETURNING id, name, is_admin`,
    [name, name === 'fde' ? 'FDE' : 'Member'],
  )).rows[0];
  return row;
}

/**
 * `bootstrap-admin` 的角色解析（与 `resolveDefaultRole` 相反：这里**只要管理员角色**）：
 *   · 给了 `--role`（名字或 uuid）⇒ 必须解析到 `is_admin=true` 的角色，否则报`role_not_admin`/`role_not_found`；
 *   · 未指定 ⇒ 先找 `name='admin' AND is_admin=true`；否则任一 `is_admin=true`（按 created_at, id）；
 *     都没有 ⇒ 建默认 `admin` 角色（`is_admin=true`，重名时若已存在同名非管理员角色则改名避开）。
 * 返回 `{ id, name, is_admin }`；失败抛 `AdminError`。
 */
export async function resolveBootstrapAdminRole(client, value = null) {
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  if (value !== null && value !== undefined && String(value) !== '') {
    const role = uuidRe.test(String(value))
      ? (await client.query(`SELECT id, name, is_admin FROM roles WHERE id = $1`, [String(value)])).rows[0]
      : (await client.query(`SELECT id, name, is_admin FROM roles WHERE name = $1`, [String(value)])).rows[0];
    if (!role) {
      throw new AdminError('validation_failed', `--role: 角色 ${value} 不存在`, {
        en: `--role: role ${value} does not exist`, details: { field: '--role' },
      });
    }
    if (role.is_admin !== true) {
      throw new AdminError('validation_failed', `--role: 角色 ${role.name} 不是管理员角色（is_admin=false）`, {
        en: `--role: role ${role.name} is not an administrator role`, details: { field: '--role', role: role.name },
      });
    }
    return role;
  }
  let row = (await client.query(
    `SELECT id, name, is_admin FROM roles WHERE name = 'admin' AND is_admin = true`,
  )).rows[0];
  if (row) return row;
  row = (await client.query(
    `SELECT id, name, is_admin FROM roles WHERE is_admin = true ORDER BY created_at ASC, id ASC LIMIT 1`,
  )).rows[0];
  if (row) return row;
  // 一个管理员角色都没有：建默认 `admin`（避开已存在的同名非管理员角色）。
  let name = 'admin';
  for (let i = 1; i < 100; i += 1) {
    const taken = (await client.query(`SELECT 1 FROM roles WHERE name = $1`, [name])).rows.length > 0;
    if (!taken) break;
    name = i === 1 ? 'admin-1' : `admin-${i}`;
  }
  row = (await client.query(
    `INSERT INTO roles (name, display_name, description, is_admin) VALUES ($1, '管理员', '', true)
     RETURNING id, name, is_admin`,
    [name],
  )).rows[0];
  return row;
}

/**
 * 主体类别（`users.account_type`，迁移 0081）：`human` | `service`，**建后不可变**（无转换路径）。
 * 本常量是写侧的取值域（DB 的 CHECK 是兵）；`service` 的语义（不可登录、不可当主管/审批人、
 * 不进人类组织选择器）在 `auth.js` / `admin.js` / `application-transitions.js` 各自落判据。
 */
export const ACCOUNT_TYPES = Object.freeze(['human', 'service']);

/**
 * `reviewer` 专用角色（application-shelf.md §3.5）：**非管理员**，只授权平台评审/预检工具面。
 * docs 对 reviewer 只读（无 `docs.update`——缺文档由评审开 `application_issues`，owner 修）。
 * 角色行是数据（`roles` 表，管理员建），这里的常量是「角色 → 工具面」的**唯一代码事实源**。
 * ⚠ **尚未接线**（PR #1401 评审建议 1）：claim/工具分派路径上**没有任何调用点**消费下面三个符号，
 * 它们目前只是事实源 + 单测钉子，**不声称已有强制力**（待 claim/工具分派落地时消费）。
 */
export const REVIEWER_ROLE_NAME = 'reviewer';
export const REVIEWER_TOOL_SURFACE = Object.freeze([
  'evaluation.submit', 'repo.verify', 'checklist.get', 'application.get', 'issue.create',
]);

/** 某角色是否只能使用评审/预检工具面（`reviewer` 之外恒 false ⇒ 调用方不改行为）。**尚未接线**，见上方注释。 */
export function isReviewerOnlyRole(roleName) {
  return String(roleName ?? '') === REVIEWER_ROLE_NAME;
}

/** 工具面判据（纯函数）：reviewer 角色只准调评审/预检工具；其他角色不受本判据限制。**尚未接线**。 */
export function reviewerToolAllowed(roleName, toolName) {
  if (!isReviewerOnlyRole(roleName)) return true;
  return REVIEWER_TOOL_SURFACE.includes(String(toolName ?? ''));
}

/**
 * `reviewer` 角色行的幂等建档（§3.5：管理员建/维护账号与角色）。
 * 只建不返：`is_admin=false` 恒建立（评审红线：服务账号不得拿到管理台）；已存在 ⇒ 原样返回（不覆盖管理员的改名/描述）。
 * PR #1401 评审建议 2：
 *   · **两条分支都要过 `is_admin === true` 红线**——`ON CONFLICT (name) DO NOTHING` 后回落的那条
 *     `SELECT ... WHERE name=$1` 拿到的是**别人已经建好的同名行**，不看它就把服务账号绑上去，等于
 *     「同名 admin 角色」静默升权（入口那条 SELECT 只看得见并发窗口外的现状）；
 *   · 真的建了行 ⇒ 同事务记 `admin.role_created`（与 `createRole` 同口径：复用已登记动作，不另登记）。
 *     没建（已存在）就不记：本函数对存量行零写入，无事可记。
 */
export async function ensureReviewerRole(client, { actorId = null } = {}) {
  const rejectAdminRole = (row) => {
    if (row && row.is_admin === true) {
      throw new AdminError('role_admin_not_allowed', `角色 ${REVIEWER_ROLE_NAME} 已是管理员角色，不能当评审专用角色`, {
        en: `role ${REVIEWER_ROLE_NAME} is an administrator role and cannot serve as the review-only role`,
        details: { field: 'role', role: REVIEWER_ROLE_NAME },
      });
    }
    return row;
  };
  const existing = (await client.query(
    `SELECT id, name, is_admin FROM roles WHERE name = $1`,
    [REVIEWER_ROLE_NAME],
  )).rows[0];
  if (existing) return rejectAdminRole(existing);
  const inserted = (await client.query(
    `INSERT INTO roles (name, display_name, description, is_admin)
     VALUES ($1, $2, $3, false)
     ON CONFLICT (name) DO NOTHING
     RETURNING id, name, is_admin`,
    [REVIEWER_ROLE_NAME, '平台评审', `application-shelf §3.5 评审/预检专用角色，工具面：${REVIEWER_TOOL_SURFACE.join(' / ')}`],
  )).rows[0];
  if (inserted) {
    // 与 `createRole` 同一个已登记动作（`admin.role_created`）、同一 `writeAuditOrThrow` 口径：
    // 审计写失败就连带回滚（不吞错），消灭「角色建了而账缺」。
    await writeAuditOrThrow(client, actorId, 'admin.role_created', inserted.name, {
      name: inserted.name,
      display_name: '平台评审',
      description: `application-shelf §3.5 评审/预检专用角色，工具面：${REVIEWER_TOOL_SURFACE.join(' / ')}`,
      is_admin: inserted.is_admin === true,
    });
    return inserted;
  }
  // 并发窗口：同名行刚被别人建下 ⇒ 那行我们没见过，**必须重新过一遍红线**才能当评审角色用。
  return rejectAdminRole((await client.query(
    `SELECT id, name, is_admin FROM roles WHERE name = $1`,
    [REVIEWER_ROLE_NAME],
  )).rows[0]);
}

/** 给只含 `role_id` 的行补水 `role_name` / `is_admin`（safeUser 的 role 字段需要）。 */
async function attachRole(client, row) {
  if (!row) return row;
  if (row.role_name !== undefined || row.is_admin !== undefined) return row;
  if (!row.role_id) return { ...row, role_name: null, is_admin: false };
  const role = (await client.query(`SELECT name, is_admin FROM roles WHERE id = $1`, [row.role_id])).rows[0];
  return { ...row, role_name: role?.name ?? null, is_admin: role?.is_admin === true };
}

/** 角色行 → 管理台 DTO。 */
const roleDto = (row) => ({
  id: row.id,
  name: row.name,
  display_name: row.display_name,
  description: row.description ?? '',
  is_admin: row.is_admin === true,
  user_count: Number(row.user_count ?? 0),
  mcp_grant_count: Number(row.mcp_grant_count ?? 0),
  created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at ?? null,
  updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at ?? null,
});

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
  // 切片 1（迁移 0064）：role_id 是真列；`role` 是兼容字段（值 = 角色名）；`is_admin` 来自 roles.is_admin。
  role_id: row.role_id ?? null,
  role: row.role_name ?? row.role ?? null,
  role_name: row.role_name ?? row.role ?? null,
  is_admin: row.is_admin === true,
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

// ---------------------------------------------------------------------------
// 应用货架片 10：直属关系/状态变更后的 projects_ro 收敛（提交后执行，§5.2/§8.6）
// ---------------------------------------------------------------------------

// `syncAuthorizedCopies` 的签名缓存（supervisor id → state）：跨请求复用，避免每次 PATCH 都全量重发；
// 孤儿扫描不依赖它（每轮都读盘），缓存只省签名比对。
const projectsRoSyncStates = new Map();

/**
 * DB 真相提交后把文件系统面收敛到真相：换上级 ⇒ 旧上级撤拷贝（revoke 四步序在其内部）、新上级补拷贝；
 * 停用 ⇒ 目标在下级手里的拷贝 + 下级在目标手里的拷贝全撤；启用/改名 ⇒ 重跑 sync 收敛。
 * 调用约束：只能在 COMMIT 之后跑；失败只 log.warn（不回滚已提交的真相；run 生命周期各点的复验会
 * fail-closed 拦住过期拷贝面，不会因这里的失败变成权限逃逸）。测试缝：`fsImpl` 注入假盘。
 */
async function reconcileProjectsRoAfterCommit(pool, { config, fsImpl, log = console } = {}, before, after, { targetUserId, actorId = null }) {
  const userSpaceRoot = config?.userSpaceRoot;
  if (!userSpaceRoot || !after) return;
  const fsx = fsImpl ?? fs;
  const auditFn = (row) => auth.audit(pool, row);
  const fdeOf = async (uid) => (await pool.query(`SELECT fde_name FROM users WHERE id = $1`, [uid])).rows?.[0]?.fde_name ?? null;
  const b = before ?? {};
  const supOld = b.supervisor_id ?? null;
  const supNew = after.supervisor_id ?? null;
  const syncSupervisor = async (supervisorId) => {
    const supervisorFdeName = await fdeOf(supervisorId);
    if (!supervisorFdeName) return; // 无工位 ⇒ 拷贝域根本不存在（挂载源也没有），无同步面
    if (!projectsRoSyncStates.has(supervisorId)) projectsRoSyncStates.set(supervisorId, {});
    await syncAuthorizedCopies({ pool, fs: fsx, userSpaceRoot, supervisorUserId: supervisorId, supervisorFdeName, state: projectsRoSyncStates.get(supervisorId) });
  };
  const revokePair = async (supervisorId, reportUserId, reason) => {
    const supervisorFdeName = await fdeOf(supervisorId);
    // PR #1396 复审建议 3：**无工位名 ⇒ 直接返回**（与 syncSupervisor 同形）。旧注释说「无工位名时
    // revoke 内部删拷贝会跳过拼接域」是错的：revoke ③ 的 projectsRoCopyPath 对非字符串 fde 名
    // 当场抛 validation_failed 400（userSpaceDir 段名判据），冒到 reconcile 外只会留一条降级告警，
    // 还把同轮后面每一条 revokePair 全带死（for 循环不再执行）。拷贝域根本不存在（挂载源也没有）
    // ⇒ 无目录可删、无新 run 可拦（④/⑤ 复验对无工位主管本就 fail-closed），早返回才是真话。
    if (!supervisorFdeName) return;
    // PR #1396 评审 S2：撤销台账的 actor 是**操作的管理员**（调用方透传），不再把旧主管本人记成撤销人。
    await revokeReadonlyAccess({ pool, fs: fsx, userSpaceRoot, supervisorUserId: supervisorId, supervisorFdeName, reportUserId, reason, actorId, audit: auditFn, log });
  };
  const reportsOf = async (supervisorId) => (await pool.query(`SELECT id FROM users WHERE supervisor_id = $1`, [supervisorId])).rows.map((r) => r.id);
  const supChanged = String(supOld ?? '') !== String(supNew ?? '');
  // PR #1396 复审建议 2（口径对齐）：「活状态」全仓口径是 users.status ∈ {active, awaiting_credential}
  //（issue #183/#185；projects-ro 授权 SQL 与 subject-resolver 的 owner 判据同源）。PATCH 只能写
  // active/disabled（awaiting_credential 只由 provisioner/git-credential 翻），故对 reconcile 而言：
  // 「进 disabled」= 撤销（**不论 from 是 active 还是 awaiting_credential**——旧写法只认 from active，
  // 停用一名 awaiting_credential 的用户会漏撤其拷贝）；「出 disabled」= 恢复授权。
  const disabledNow = b.status !== 'disabled' && after.status === 'disabled';
  const enabledNow = b.status === 'disabled' && after.status !== 'disabled';
  const fdeRenamed = typeof b.fde_name === 'string' && b.fde_name !== after.fde_name;
  if (supChanged) {
    if (supOld) await revokePair(supOld, targetUserId, 'supervisor_id_revoked');
    if (supNew) await syncSupervisor(supNew);
  }
  if (disabledNow) {
    // PR #1396 复审建议 3：停用收口是**多条独立撤销**（目标在下级手里的拷贝 + 下级在目标手里的拷贝），
    // 逐条 try/catch 不互相拖累：一条失败（rm EIO / 假盘/真盘抖）只告警，后面的下级照常收敛——
    // 拷贝面是幂等派生物，生命周期各点复验 fail-closed 兑底，一条残拷贝不是权限逃逸。
    const safeRevokePair = async (supervisorId, reportUserId, reason) => {
      try { await revokePair(supervisorId, reportUserId, reason); }
      catch (err) { log.warn?.(`[admin] projects_ro revoke failed (${reason}: supervisor=${supervisorId} report=${reportUserId}): ${String(err?.message ?? err)}`); }
    };
    if (supNew) await safeRevokePair(supNew, targetUserId, 'report_disabled');
    for (const reportId of await reportsOf(targetUserId)) await safeRevokePair(targetUserId, reportId, 'supervisor_disabled');
  } else if (enabledNow) {
    if (supNew) await syncSupervisor(supNew);
    if ((await reportsOf(targetUserId)).length > 0) await syncSupervisor(targetUserId);
  }
  // 改名只能在未实体化时发生（#648 A），路径根随之变 ⇒ 重跑 sync 收敛（新名重发、旧名目录由运维/下线收；
  // 旧名残留拷贝无人能进：挂载源按新名拼）。
  if (fdeRenamed) {
    if (supNew) await syncSupervisor(supNew);
    if ((await reportsOf(targetUserId)).length > 0) await syncSupervisor(targetUserId);
  }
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

/** `listUsers` 的每页条数默认值与上限（issue #1213；口径同 `docs/api/portal.md` §1.3 页码式）。
 *  helpers 已搬到 `pagination.js`（`admin.js` 仍 re-export 同名/同值，旧 import 路径不破）。 */
export const LIST_USERS_DEFAULT_PAGE_SIZE = DEFAULT_PAGE_SIZE;
export const LIST_USERS_MAX_PAGE_SIZE = MAX_PAGE_SIZE;
// 共享分页 helpers（issue #1213，§1.3）：实现见 `pagination.js`；这里 re-export 保持旧 import 路径可用。
export { parsePageNumber, parsePageSize, paginationOf };

/**
 * 用户列表（无**秘密**字段：无 password_hash / totp_secret；email 是管理员可维护的运维信息，已在 DTO 里）。
 *
 * issue #1213：**页码式**服务端分页（`docs/api/portal.md` §1.3 页码式子节）。
 *   - `q`：对 `login` / `display_name` / `fde_name` 做大小写无关子串匹配（`ILIKE '%' || $n || '%'`）；
 *     空串 / 纯空白 = 未给筛选；>100 字符 ⇒ 400 `validation_failed` + `details.field='q'`。
 *   - `page`：从 1 开始；非法（非数字 / <1）⇒ 回落 1。
 *   - `page_size`：默认 10、上限 100；非法/缺省 ⇒ 10；超上限 ⇒ 夹到 100。
 *   - 排序 `created_at ASC, login ASC, id ASC`（全序兜底位，页间不重不漏）；`OFFSET = (page - 1) * page_size`。
 *   - 返回 `{ items, pagination: { page, page_size, total, total_pages } }`；`total` 是与主查询**同 WHERE**
 *     的 `COUNT(*)`；越界页（`page > total_pages`）⇒ 空 `items` + 真实元数据（不 404、不报错）。
 */
export async function listUsers(pool, { q = null, page = 1, page_size = LIST_USERS_DEFAULT_PAGE_SIZE } = {}) {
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
  const safePage = parsePageNumber(page);
  const safePageSize = parsePageSize(page_size);
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  // `total` 必须与主查询同一套 where/params（参数先拷一份再追加 LIMIT/OFFSET 的位）。
  const countResult = await pool.query(
    `SELECT COUNT(*)::int AS total\n       FROM users\n      ${whereSql}`,
    [...params],
  );
  const total = Number(countResult.rows?.[0]?.total ?? 0);
  const pagination = paginationOf({ page: safePage, pageSize: safePageSize, total });
  // 越界页（含 total === 0）不跑主查询：极大 `page` 的 OFFSET 会超出 PostgreSQL 可表示范围报 DB 错；
  // items 为空也无需跑漂移体检（漂移是按主查询行回填的）。
  if (pagination.total_pages === 0 || safePage > pagination.total_pages) {
    return { items: [], pagination };
  }
  params.push(safePageSize, (safePage - 1) * safePageSize);
  const limitParam = `$${params.length - 1}`;
  const offsetParam = `$${params.length}`;
  const r = await pool.query(
    `SELECT users.id, users.login, users.display_name, users.email, users.mail_otp_enabled,
            users.file_upload_enabled, users.totp_login_enabled, users.password_login_enabled, users.internet_access_enabled, users.locale,
            users.role_id, roles.name AS role_name, roles.is_admin,
            users.fde_name,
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
       JOIN roles ON roles.id = users.role_id
       LEFT JOIN fde_onboarding onboarding ON onboarding.fde_id = users.id
       LEFT JOIN fde_offboarding offboarding ON offboarding.fde_id = users.id
       LEFT JOIN (
         SELECT user_id, MAX(created_at) AS last_login_at
           FROM login_sessions
          GROUP BY user_id
       ) sessions ON sessions.user_id = users.id
      ${whereSql}
      ORDER BY users.created_at ASC, users.login ASC, users.id ASC
      LIMIT ${limitParam} OFFSET ${offsetParam}`,
    params,
  );
  // issue #648：额外跑一次**漂移体检**（按 users.id 关联，不改上面主查询的字段与排序），
  // 把结果按 id 注回每一行。无名字 / 无任何漂移的用户 ⇒ `{ ok:true, reasons: [] }`。
  const drift = await computeFdeNameDrift(pool);
  return {
    items: r.rows.map((row) => {
      const reasons = drift.get(row.id) ?? [];
      return safeUser({ ...row, fde_name_drift: { ok: reasons.length === 0, reasons } });
    }),
    pagination,
  };
}

/**
 * issue #1213 第一片：管理台 FDE 下拉的**专用**读面 `GET /api/admin/fdes`。
 *
 * 为什么另开端点而不是复用 `listUsers`：`listUsers` 是分页的（一页只回 10 条），
 * 下拉里少 10 个工位是静默错误（管理员看不出少了谁）；为了让下拉永远完整，又不想让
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
 * `login` 字符集（issue #1295）：**ASCII 字母 / 数字 + `.` `_` `-` `@` `+`**，且必须以字母或
 * 数字开头（login 可以是邮箱地址 ⇒ `@` `+` 要放行）。
 *
 * 为什么只收 ASCII：PG 的 `lower()`（Unicode 简单映射）与 JS 的 `toLowerCase()`（完整映射）
 * 实测在 1166 个大写字母里有 4 个结果不同（`İ`：PG → `i`（1 码点），JS → `i` + 组合点
 * （2 码点））。限制成 ASCII 后两侧在合法 login 上完全一致，#1011 那套 SQL 侧 `lower(col)` 归一
 * 与登录限流键的 JS 近似归一不再有分歧面。
 * 约束名与迁移 `0072-login-charset.sql` 的 `users_login_charset_ck` 同一口径（DB 是兵）。
 */
export const LOGIN_CHARSET_RE = /^[A-Za-z0-9][A-Za-z0-9._@+-]*$/;
export const LOGIN_CHARSET_MESSAGE_ZH = 'login 只能包含 ASCII 字母、数字与 . _ - @ +，且必须以字母或数字开头';
export const LOGIN_CHARSET_MESSAGE_EN = 'login may only contain ASCII letters, digits and . _ - @ +, and must start with a letter or digit';

/**
 * 建 FDE 用户，或复用同名 disabled 用户行重新激活；默认不启用 TOTP，见 issue #139。
 *
 * **服务账号（application-shelf.md §3.5，`accountType='service'`）**：同一入口的另一种主体形态——
 *   · `account_type` 写进 INSERT（建后不可变，见 `updateUser` 的同一名字护栏）；
 *   · 不可登录：`password_hash` 可缺（写 NULL）、`must_change_password=false`、三个登录开关（口令 / TOTP /
 *     邮件码）全部写 false，且登录路径在 `auth.js` 按 `account_type` 直接拒；
 *   · `totp_enabled` 对服务账号永远为 false（传 true ⇒ 400，不开「设了种子但永远登不进」这种静默坑）；
 *   · `fde_name` 可空（§3.5：manager 无容器；reviewer 才有工位），非空时校验照旧；
 *   · 默认角色 = `reviewer`（非 admin）；给了 `role`/`roleId` 则必须解析到 `is_admin=false` 的角色
 *     （服务账号拿不到管理台，§3.5「do not get admin console access」）。
 * @returns { { user, reactivated } | { user, reactivated, totp_secret, totp_uri } }
 * —— 启用时种子仅此一次下发（调用方不得再读/再显）。
 */
export async function createUser(pool, {
  actorId = null, login, display_name, password, email, fde_name, totp_enabled = false, totpIssuer = 'erix-station',
  limits = {}, baseDomain = null, deferAudit = false,
  accountType = 'human', role = null, roleId = null,
} = {}) {
  const maxLogin = limits.maxLoginLength ?? 128;
  const maxPassword = limits.maxPasswordLength ?? 256;
  // 主体类别：只认两个值（DB 的 CHECK 是兵，这里是报错形状的人话）。缺省 `human` ⇒ 存量调用方零变化。
  if (!ACCOUNT_TYPES.includes(accountType)) {
    throw new AdminError('validation_failed', `account_type 只允许 ${ACCOUNT_TYPES.join(' | ')}`, {
      en: `account_type must be one of ${ACCOUNT_TYPES.join(' | ')}`,
      details: { field: 'account_type', allowed: [...ACCOUNT_TYPES] },
    });
  }
  const isServiceAccount = accountType === 'service';
  if (isServiceAccount && totp_enabled === true) {
    throw new AdminError('validation_failed', '服务账号不能登录，不得绑定 TOTP', {
      en: 'a service account cannot log in, so it cannot have a TOTP enrollment',
      details: { field: 'totp_enabled' },
    });
  }
  if (typeof login !== 'string' || login.trim() === '') {
    throw new AdminError('validation_failed', 'login 为必填字段', { en: 'login is required', details: { field: 'login' } });
  }
  const trimmedLogin = login.trim();
  if (trimmedLogin.length > maxLogin) {
    throw new AdminError('validation_failed', `login 长度超过上限 ${maxLogin}`, { en: `login exceeds the limit of ${maxLogin} characters`, details: { field: 'login' } });
  }
  if (!LOGIN_CHARSET_RE.test(trimmedLogin)) {
    throw new AdminError('validation_failed', LOGIN_CHARSET_MESSAGE_ZH, { en: LOGIN_CHARSET_MESSAGE_EN, details: { field: 'login' } });
  }
  // 服务账号无口令可验（§3.5：no password/TOTP/OIDC/login sessions）⇒ 口令可以缺；传了口令也照旧存（不拒，
  // 管理员可能拿同一张表单走两条路径），但登录路径永远先按 `account_type` 拦下。
  if (!isServiceAccount || password !== null && password !== undefined) {
    validatePassword(password, { maxPasswordLength: maxPassword });
  }
  if (typeof email !== 'string' || email.trim() === '' || email.trim().length > 320
      || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    throw new AdminError('validation_failed', 'email 必须是有效邮箱地址', { en: 'email must be a valid email address', details: { field: 'email' } });
  }
  const trimmedEmail = email.trim();
  // §3.5：service 账号可带工位（reviewer，带容器）也可不带（manager：`fde_name NULL`）。
  // `fde_name` 为空时不参与开户查重/预览域名校验（没工位就没域名可拼），其余校验逐字不变。
  // PR #1401 评审 nit 3：`''` 与 `null` 同处理——空串就是「无工位」（不显式写 `fde_name: null` 的表单
  // 交上来的是空串，旧写法会拿它去过 `validateFdeName` ⇒ 400「fde_name 非法」，与不填不一致）。
  // 只放宽 service 分支：人类账号的 `''` 照旧 400（开户必须带工位，这是存量契约）。
  const seatName = isServiceAccount && (fde_name === null || fde_name === undefined || fde_name === '')
    ? null
    : fde_name;
  if (seatName !== null && (!projects.validateFdeName(seatName).ok)) {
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
  const hostnameCheck = seatName === null ? { ok: true }
    : projects.validateFdeNameForHostname(seatName, { baseDomain });
  if (!hostnameCheck.ok) {
    // #803 返修①：`validateFdeNameForHostname` 是 **return** 一个 `{ok,message,en}`，不是 throw；
    // 早先按 `throw new XError` 扫的批次看不见它 ⇒ 这里没给 `en` ⇒ `locale=en` 直出中文。
    // 现在把校验器算好的英文对原样透传（中文仍是 `message`，既有断言钉着）。
    throw new AdminError('validation_failed', hostnameCheck.message, { en: hostnameCheck.en, details: { field: 'fde_name' } });
  }

  const existingResult = seatName === null ? { rows: [] } : await pool.query(
    // copilot 独立验收 B4：补取 `account_type`——不取它就拦不住「human 建号重激活停用 service 行」
    // （重激活 UPDATE 不写 account_type ⇒ 重活出来的仍是 service，随后被 auth.js 按类型拒登，用户一脸懵）。
    `SELECT id, status, account_type FROM users WHERE fde_name = $1 FOR UPDATE`,
    [seatName],
  );
  const existing = existingResult.rows[0] ?? null;
  if (existing && existing.status !== 'disabled') {
    throw new AdminError('fde_name_conflict', `fde_name ${seatName} 已被占用`, { en: `fde_name ${seatName} is already taken`, httpStatus: 409 });
  }
  // 服务账号不走「复用停用行重激活」那条路：那条腿的语义是把一个**人**重新开户（它写 `must_change_password=true`
  // 等口令开关），而 `account_type` 建后不可变 ⇒ 拿服务账号去顶一个曾是人类物的行就是一个静默主体转换。
  if (existing && isServiceAccount) {
    throw new AdminError('account_type_immutable', `fde_name ${seatName} 是一个已存在的账号（已停用），服务账号不复用停用行重激活`, {
      en: `fde_name ${seatName} belongs to an existing (disabled) account; a service account never reactivates a retired row`,
      httpStatus: 409, details: { field: 'account_type' },
    });
  }
  // copilot 独立验收 B4 的另一半：human 请求也不得顶替停用的 **service** 行——`account_type` 建后不可变
  // 对两个方向都成立。缺列（迁移 0081 之前的历史假池/存量旧行）按 `human` 处置（与列 DEFAULT 同口径，
  // 不拿缺列当「非 human」误拒存量重激活）。错误码沿用既有 `account_type_immutable`（409）。
  if (existing && (existing.account_type ?? 'human') !== accountType) {
    throw new AdminError('account_type_immutable', `fde_name ${seatName} 是一个停用的 ${existing.account_type ?? 'human'} 账号，不能被 ${accountType} 建号重激活：account_type 建后不可变（要重开 service 工位请走 service 建号/服务账号流程）`, {
      en: `fde_name ${seatName} belongs to a retired ${existing.account_type ?? 'human'} account and cannot be reactivated by a ${accountType} request: account_type is immutable after creation (to reuse the seat for a service workload, go through the service-account flow)`,
      httpStatus: 409, details: { field: 'account_type', row_account_type: existing.account_type ?? 'human', requested_account_type: accountType },
    });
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

  // 服务账号可以不带口令（§3.5 无口令概）⇒ `password_hash` 写 NULL（与 oidc 账号同形状）；人类账号必非空。
  const passwordHash = isServiceAccount && (password === null || password === undefined || password === '')
    ? null
    : await auth.hashPassword(password); // 与 bootstrap-admin 同口径（scrypt 自描述）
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
  // 切片 1（迁移 0064）：新建用户的默认角色（name='fde' 且 is_admin=false，否则第一个非管理员角色，
  // 否则建一个；**绝不落到 is_admin=true 的角色**。口径与 cli.js create-user 共用 admin.resolveDefaultRole）。
  // 服务账号走另一条默认（§3.5）：缺省角色 = `reviewer`（不存在则建，恒 is_admin=false）；显式给了
  // `role`/`roleId` 则解析它，但 **service 账号不得拿 is_admin=true 的角色**（服务账号无管理台访问面）。
  let defaultRole;
  // PR #1401 评审 nit 2：`&&` 优先于 `||`，混用不补括号就是「靠读者记住优先级」——补上（语义一字不动）。
  const hasRoleId = (roleId !== null && roleId !== undefined);
  const hasRoleName = (role !== null && role !== undefined);
  if (hasRoleId || hasRoleName) {
    defaultRole = await resolveRoleByIdOrName(pool, roleId ?? role, { field: hasRoleId ? 'role_id' : 'role' });
    if (isServiceAccount && defaultRole.is_admin === true) {
      throw new AdminError('role_admin_not_allowed', `服务账号不能指派管理员角色 ${defaultRole.name}（服务账号不开管理台）`, {
        en: `a service account cannot be assigned the administrator role ${defaultRole.name} (service accounts get no admin console access)`,
        details: { field: hasRoleId ? 'role_id' : 'role', role: defaultRole.name },
      });
    }
  } else {
    // 评审建议 2：把审计责任人也透下去（建了 reviewer 角色行就要留痕）。
    defaultRole = isServiceAccount
      ? await ensureReviewerRole(pool, { actorId })
      : await resolveDefaultRole(pool);
  }
  let r;
  try {
    if (existing) {
      r = await pool.query(
        `UPDATE users
            SET login = $2, email = $3, display_name = $4, password_hash = $5, role_id = $7,
                totp_secret = $6, last_totp_step = NULL, status = 'active', disabled_at = NULL,
                must_change_password = true, file_upload_enabled = false,
                internet_access_enabled = true, password_login_enabled = true
          WHERE id = $1 AND status = 'disabled'
          RETURNING id, login, display_name, role_id, fde_name, auth_source, status, created_at, file_upload_enabled,
                    internet_access_enabled,
                    password_login_enabled,
                    totp_login_enabled, last_activity_at,
                    (totp_secret IS NOT NULL) AS totp_enabled`,
        [
          existing.id, trimmedLogin, trimmedEmail,
          typeof display_name === 'string' && display_name.trim() !== '' ? display_name.trim() : trimmedLogin,
          passwordHash, totpSecret, defaultRole.id,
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
      // 服务账号的登录三面（口令 / TOTP / 邮件码）全部写 false：列默认值都是 true，不显式写就会
      // 留下「看起来能登、实际被 `account_type` 拒」的不一致（登录拒它是事实，开关位得跟着事实走）。
      // `account_type` 末位追加（存量假池按列清单前缀匹配，补在后面才不扰它）。
      r = isServiceAccount
        ? await pool.query(
            `INSERT INTO users (login, email, display_name, role_id, auth_source, status, password_hash, totp_secret, fde_name, must_change_password,
                                account_type, password_login_enabled, totp_login_enabled, mail_otp_enabled)
             VALUES ($1, $2, $3, $4, 'local', 'active', $5, $6, $7, false,
                     'service', false, false, false)
             RETURNING id, login, display_name, email, mail_otp_enabled, file_upload_enabled, internet_access_enabled, totp_login_enabled, password_login_enabled, role_id, fde_name, auth_source, status, created_at, last_activity_at, account_type,
                       (totp_secret IS NOT NULL) AS totp_enabled`,
            [
              trimmedLogin, trimmedEmail,
              typeof display_name === 'string' && display_name.trim() !== '' ? display_name.trim() : trimmedLogin,
              defaultRole.id, passwordHash, totpSecret, seatName,
            ],
          )
        : await pool.query(
        `INSERT INTO users (login, email, display_name, role_id, auth_source, status, password_hash, totp_secret, fde_name, must_change_password, account_type)
         VALUES ($1, $2, $3, $4, 'local', 'active', $5, $6, $7, true, 'human')
         RETURNING id, login, display_name, email, mail_otp_enabled, file_upload_enabled, internet_access_enabled, totp_login_enabled, password_login_enabled, role_id, fde_name, auth_source, status, created_at, last_activity_at, account_type,
                   (totp_secret IS NOT NULL) AS totp_enabled`,
        [
          trimmedLogin, trimmedEmail,
          typeof display_name === 'string' && display_name.trim() !== '' ? display_name.trim() : trimmedLogin,
          defaultRole.id, passwordHash, totpSecret, seatName,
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
  const user = safeUser(await attachRole(pool, r.rows[0]));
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
export async function updateUser(pool, userId, updates, { actorId = null, config = {}, fsImpl, log = console } = {}) {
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
    'password_login_enabled', 'totp_login_enabled', 'internet_access_enabled', 'role', 'role_id', 'fde_name', 'status', 'locale',
    'supervisor_id']);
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
  // 应用货架片 10：`supervisor_id`（迁移 0081）进 PATCH 面。纯形状校验在事务外（uuid 或 null/''=清除；
  // '' 当清除处理，同 email）；自指/存在性/二元成环这三条依赖存量行值的判据下移到锁内（与邮箱×开关同法）。
  let nextSupervisorId; // undefined = 本次不改；null = 清除
  if (Object.hasOwn(updates, 'supervisor_id')) {
    const v = updates.supervisor_id;
    if (v === null || (typeof v === 'string' && v.trim() === '')) nextSupervisorId = null;
    else if (typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v.trim())) nextSupervisorId = v.trim();
    else throw new AdminError('validation_failed', 'supervisor_id 必须是用户 uuid 或 null（清除直属关系）', { en: 'supervisor_id must be a user uuid or null (to clear the reporting relationship)', details: { field: 'supervisor_id' } });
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
    // 切片 1（迁移 0064）：角色由「角色名枚举」改成 roles 表引用。`role_id` 是主入参；
    // `role`（角色名）保留兼容，二者都解析成真实存在的角色行，找不到 ⇒ 400 validation_failed。
    const hasRoleId = Object.hasOwn(updates, 'role_id');
    const hasRoleName = Object.hasOwn(updates, 'role');
    if (hasRoleId && hasRoleName) {
      throw new AdminError('validation_failed', 'role 与 role_id 只能提供其一', { en: 'provide either role or role_id, not both', details: { field: 'role_id' } });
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
    // PR #1401 评审 BLOCKER 1：`users.account_type` 必须进这条锁内 SELECT——下方「有效因素集合不能为空」
    // 的闸要按主体类别放行（service 三开关恒 false ⇒ 集合恒空，与 PATCH 哪个字段无关，不给它开口子
    // 就连停用/改名都改不动），反向闸（service 不得开登录开关）同样吃这一列。
    const existing = await client.query(
      `SELECT users.id, users.login, users.display_name, users.email, users.mail_otp_enabled, users.file_upload_enabled, users.totp_login_enabled,
              users.password_login_enabled, users.must_change_password,
              (NULLIF(users.totp_secret, '') IS NOT NULL) AS has_totp_enrollment,
              users.internet_access_enabled,
              users.role_id, r.name AS role_name, r.is_admin, users.fde_name, users.status, users.locale, users.supervisor_id,
              users.account_type
         FROM users JOIN roles r ON r.id = users.role_id
        WHERE users.id = $1 FOR UPDATE OF users`,
      [userId],
    );
    if (!existing.rows[0]) throw new AdminError('not_found', '用户不存在', { en: 'user does not exist', httpStatus: 404 });
    const current = existing.rows[0];
    // PR #1401 评审 BLOCKER 1（反向闸）：本模块自述的不变量是「service 账号三个登录开关恒 false」（
    // `createUser` 写死 false，登录侧 `auth.js` 按 `account_type` 恒拒）。PATCH 把任一开关置 true 就在
    // 制造「看着能登、实际永远登不进」的假开关 ⇒ service 账号一律 400（置 false 是无害幂等写，不拦）。
    // 读的是锁内 `current`：主体类别建后不可变，但判据一律吃锁内快照（与邮箱×开关同法）。
    if (current.account_type === 'service') {
      const turnedOn = ['password_login_enabled', 'totp_login_enabled', 'mail_otp_enabled']
        .find((k) => Object.hasOwn(updates, k) && updates[k] === true);
      if (turnedOn) {
        throw new AdminError('validation_failed', '服务账号不能登录，不得开启登录认证方式（口令 / 邮件验证码 / TOTP）', {
          en: 'a service account cannot log in, so no login method (password / email code / TOTP) may be enabled',
          details: { field: turnedOn, account_type: 'service' },
        });
      }
    }
    const roleField = hasRoleId ? 'role_id' : 'role';
    const nextRole = hasRoleId
      ? await resolveRoleByIdOrName(client, updates.role_id, { field: 'role_id' })
      : (hasRoleName ? await resolveRoleByIdOrName(client, updates.role, { field: 'role' }) : null);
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
    if (nextRole) {
      // 列写 role_id（真列）；审计键保留 `role`（角色名 from→to）以兼容既有台账口径。
      params.push(nextRole.id);
      assignments.push(`role_id = $${params.length}`);
      auditAfter.role = nextRole.name;
    }
    if (Object.hasOwn(updates, 'fde_name')) setField('fde_name', updates.fde_name);
    // 应用货架片 10：直属上级写侧（锁内判据，与邮箱×开关同法）：
    //   · 自指（supervisor_id = 自己）⇒ 400（DB 有 CHECK 兑底，这里给是人话错误）；
    //   · 新上级必须存在（FK 23503 兑底成 400，这里先查给清楚文案）；
    //   · 二元成环（新上级的上级正是目标）⇒ 400（§5.2 只允许直属一层；多节点环不在本单范围）。
    if (Object.hasOwn(updates, 'supervisor_id')) {
      if (nextSupervisorId != null && String(nextSupervisorId) === String(userId)) {
        throw new AdminError('validation_failed', 'supervisor_id 不能是用户自己', { en: 'supervisor_id cannot be the user themselves', httpStatus: 400, details: { field: 'supervisor_id' } });
      }
      if (nextSupervisorId != null) {
        // PR #1396 评审 N1：成环判据必须**在锁内**——不加 FOR UPDATE 时，两个并发 PATCH（A 挂 B、B 挂 A）
        // 各自读到「对方无上级」双双通过，落库成二元环（目标行已锁串行不了对方的目标=我的上级）。
        // 锁序固定「目标 → 新上级」；并发互挂（A→B × B→A）时这是真死锁形态（PG 40P01）：死锁方
        // 整体回滚，输的那次 PATCH 的结局与「串行执行」相同——对方已先落库，自己再落就是二元成环，
        // 所以把锁获取点的 40P01 翻成同一条 supervisor_cycle 409（PR #1396 复审 nit 1：不再暴 500）。
        // 只在这一句兜：它是本路径已知的唯一互挂点，其余死锁照旧上抛（长度 ≥3 的环不在本单范围）。
        // 服务账号不可当主管（application-shelf §3.5）。PR #1401 评审 nit：不再用 SQL 谓词把 service 行
        // 滤成「用户不存在」（报错与真因不同），而是把 `account_type` **一并 SELECT 出来**（不加谓词），
        // 命中后报「…不是人类账号，不能作为上级」（400，`details.field='supervisor_id'`）。
        // ⚠ 锁（`FOR UPDATE`）与 `40P01 → supervisor_cycle 409` 的翻译一字不动（那是死锁形状的处理）。
        let supRow;
        try {
          supRow = await client.query(`SELECT id, supervisor_id, account_type FROM users WHERE id = $1 FOR UPDATE`, [nextSupervisorId]);
        } catch (err) {
          if (err?.code === '40P01') {
            throw new AdminError('supervisor_cycle', '并发互挂：A 的上级是 B 时，B 的上级不能再是 A（事务已回滚，未写入）', { en: 'concurrent mutual supervision (deadlock detected, rolled back): two users cannot supervise each other', httpStatus: 409, details: { field: 'supervisor_id' } });
          }
          throw err;
        }
        if (!supRow.rows[0]) {
          throw new AdminError('validation_failed', `supervisor_id ${nextSupervisorId} 对应的用户不存在`, { en: `user ${nextSupervisorId} does not exist to be a supervisor`, httpStatus: 400, details: { field: 'supervisor_id' } });
        }
        // `account_type` 缺列（旧假池/旧视图补水不到位）时不拦：宁可用 DB 的 FK/CHECK 兑底，也不因
        // 观测面缺列而误拒存量人类上级（与「观测不承重」同口径）。
        if (supRow.rows[0].account_type != null && supRow.rows[0].account_type !== 'human') {
          throw new AdminError('validation_failed', `supervisor_id ${nextSupervisorId} 是服务账号（不能登录），不是人类账号，不能作为上级`, {
            en: `user ${nextSupervisorId} is a service account (it cannot log in), not a human account, so it cannot be a supervisor`,
            httpStatus: 400, details: { field: 'supervisor_id', account_type: supRow.rows[0].account_type },
          });
        }
        if (supRow.rows[0].supervisor_id != null && String(supRow.rows[0].supervisor_id) === String(userId)) {
          throw new AdminError('supervisor_cycle', '不能互为上级（A 的上级是 B 时，B 的上级不能再是 A）', { en: 'two users cannot supervise each other (a two-node cycle)', httpStatus: 409, details: { field: 'supervisor_id' } });
        }
      }
      setField('supervisor_id', nextSupervisorId);
    }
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
    if (nextFactors.length === 0 && current.account_type !== 'service') {
      // PR #1401 评审 BLOCKER 1：这条闸的语义是「**人类**账号不能把自己锁在门外」；service 账号三开关
      // 恒 false ⇒ 集合恒空是它的常态（拒登靠 `account_type`，不靠开关），所以整条闸只对 human 生效。
      // 上面的反向闸已挡掉「给 service 打开某一位」；两者合起来才守住不变量（缺前者 ⇒ 连停用都要 400）。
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
    const leavesByRole = nextRole !== null && nextRole.is_admin !== true;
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
            RETURNING id, login, display_name, email, mail_otp_enabled, file_upload_enabled, totp_login_enabled, password_login_enabled, internet_access_enabled, role_id, fde_name, auth_source, status, created_at, last_activity_at, locale, supervisor_id,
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
          `SELECT 1 FROM users guarded JOIN roles gr ON gr.id = guarded.role_id
            WHERE guarded.id = $1
              AND gr.is_admin AND guarded.status = 'active'
              AND NOT EXISTS (SELECT 1 FROM users other JOIN roles orl ON orl.id = other.role_id
                               WHERE orl.is_admin AND other.status = 'active'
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
              details: { field: leavesByRole ? roleField : 'status' } });
        }
      }
      throw new AdminError('not_found', '用户不存在', { en: 'user does not exist', httpStatus: 404 });
    }
    const resultingRole = nextRole ?? { name: current.role_name, is_admin: current.is_admin };
    await writeAuditOrThrow(client, actorId, 'admin.user_updated', current.login, {
      // #986 片 A3：details 记「改成了什么」而非只记字段名。before=current（更新前读到的行），
      // after=auditAfter（本次写库值），键集=auditAfter 的键（= 真正写过的列；changes 会滤掉没变的）。
      // sensitive 目前为空：updateUser 不能改口令/种子，可审计列全是短标量 ⇒ 记真值。
      // ⚠ 若将来加入凭据类字段（口令 / TOTP 种子 / API key 等），必须把它的列名放进 sensitive：
      //    changes() 对它只记 {changed:true}，绝不把值写进账上（§3/§8 脱敏红线）。
      changes: changes({ ...current, role: current.role_name }, auditAfter, Object.keys(auditAfter), { sensitive: [] }),
    });
    // #648 B：显式确认位**真的救下了一次拦截**才多落这一行。#986 片 A3：这行**也在同一事务里、同样严格**
    // （走 `writeAuditOrThrow`）——过去它跟 `admin.user_updated` 一样是 COMMIT 后吞错的 `recordAdminAudit`，
    // 审计失败时确认台账会缺。事实仍取**更新之后**的存量数，不拿请求体当事实：带确认位但本来就没拦住
    //（库里还有别人）时不多写一行假台账。
    if (confirmLastAdmin === true && leavesActiveAdminSet) {
      const remaining = await client.query(
        `SELECT count(*)::int AS active_admins FROM users u JOIN roles r ON r.id = u.role_id WHERE r.is_admin AND u.status = 'active'`,
      );
      if (Number(remaining.rows[0]?.active_admins ?? 0) === 0) {
        await writeAuditOrThrow(client, actorId, 'admin.user_last_admin_confirmed', current.login, {
          confirm_last_admin: true,
          remaining_active_admins: 0,
          role: resultingRole.name,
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
    // 应用货架片 10：库里真相（写+审计）已同事务提交 ⇒ 提交后才动文件系统（硬删货架同法：fs 在 commit
    // 后，失败不回滚已提交真相、只告警）。revoke 的 fail-closed 序（拒新→停活跃→删拷贝→审计）在
    // `projects-ro.js#revokeReadonlyAccess` 内部；走到这里时授权真相已撤/已换，它只执行收尾。
    // fs 面收敛失败 ≠ 权限逃逸（run 生命周期各点复验 fail-closed 拦新 run），但绝不静默：log.warn 留痕。
    await reconcileProjectsRoAfterCommit(pool, { config, fsImpl, log }, current, result.rows[0], { actorId, targetUserId: userId }).catch((err) => {
      log.warn?.(`[admin] projects_ro reconcile after user update failed (copy surface may be stale; lifecycle gates stay fail-closed): ${String(err?.message ?? err)}`);
    });
    const updatedRow = { ...result.rows[0], role_name: resultingRole.name, is_admin: resultingRole.is_admin === true };
    return { user: safeUser(updatedRow) };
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
  let supervisorIdOfTarget = null;
  let targetStatus = 'active';
  let offboarding = null;
  let client;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    const target = await client.query(
      `SELECT u.id, u.login, u.fde_name, u.role_id, r.is_admin, u.status, u.supervisor_id
         FROM users u JOIN roles r ON r.id = u.role_id
        WHERE u.id = $1 FOR UPDATE OF u`,
      [userId],
    );
    if (!target.rows[0]) throw new AdminError('not_found', '用户不存在', { en: 'user does not exist', httpStatus: 404 });
    userLogin = target.rows[0].login;
    fdeName = target.rows[0].fde_name;
    supervisorIdOfTarget = target.rows[0].supervisor_id ?? null;
    targetStatus = target.rows[0].status ?? 'active';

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
    if (target.rows[0].is_admin === true && target.rows[0].status === 'active') {
      await lockLastAdminGuard(client);   // issue #1001：抽成导出（行为不变），与 updateUser 复用同一把锁
      // 判定用**锁内**事实，不是请求体（请求体里没有集合信息）。目标行已被本事务 `FOR UPDATE` 锁住、
      // advisory 又把其它“缩集合”写者挡在门外 ⇒ 这个 count 在本事务提交前不会变。数的是“除目标外还有
      // 几名 active admin”：0 ⇒ 这次停用会让集合归零 ⇒ 拒。与 updateUser 的 `last_admin` 同码、同 409、
      // 同 details.field='status'（前端已能处理）。
      const remaining = await client.query(
        `SELECT count(*)::int AS remaining_active_admins
           FROM users u JOIN roles r ON r.id = u.role_id
          WHERE r.is_admin AND u.status = 'active' AND u.id <> $1`,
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
  // 应用货架片 10：停用真相已提交 ⇒ 只读拷贝面在提交后收（与 updateUser 同一条 reconcile：目标在下级
  // 手里的拷贝、下级在目标手里的拷贝全走 revoke 四步序；失败只告警，生命周期闸口仍 fail-closed）。
  await reconcileProjectsRoAfterCommit(pool, { config, log },
    { status: targetStatus, supervisor_id: supervisorIdOfTarget, fde_name: fdeName },
    { status: 'disabled', supervisor_id: supervisorIdOfTarget, fde_name: fdeName },
    { targetUserId: userId, actorId }).catch((err) => {
    log.warn?.(`[admin] projects_ro reconcile after user disable failed (copy surface may be stale; lifecycle gates stay fail-closed): ${String(err?.message ?? err)}`);
  });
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
 * PR #1401 评审建议 4：service 账号不得再拿登录凭据（否则口令重置会把 `password_login_enabled`
 * 打开、TOTP 绑定会留下「有种子但永远登不进」的静默坑）。
 * 只读 `account_type` 一列（不拼入现有 SQL：那些语句的列清单/文案被存量假池钉着）。
 * fail-open 口径：查不到行/缺列 ⇒ 不拦（后面的写语句自己会 404）——本闸只针对**已知是 service** 的行，
 * 不因观测面缺列而误拒存量人类账号。
 */
async function rejectServiceAccount(pool, userId, what) {
  const { rows } = await pool.query(`SELECT account_type FROM users WHERE id = $1`, [userId]);
  if (rows?.[0]?.account_type === 'service') {
    throw new AdminError('validation_failed', `服务账号不能登录，无需${what}`,
      { en: `a service account cannot log in, so ${what} does not apply`,
        details: { field: 'account_type', account_type: 'service' } });
  }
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
  await rejectServiceAccount(pool, userId, '重置口令（它不开口令登录）');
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
  // 建议 4：给一个永远登不进的账号绑二因子 = 埋一个「有种子、无登录面」的静默坑 ⇒ 当场 400。
  await rejectServiceAccount(pool, userId, '绑定 TOTP');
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
        RETURNING id, login, display_name, role_id, fde_name, auth_source, status, created_at, file_upload_enabled,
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
  const user = safeUser(await attachRole(pool, result.rows[0]));
  const totpUri = totp.otpauthUri(totpSecret, { issuer: totpIssuer, label: user.login });
  await recordAdminAudit(pool, actorId, 'admin.user_totp_enroll', user.login);
  return { user, totp_secret: totpSecret, totp_uri: totpUri };
}

/** 清除 TOTP 绑定并吊销全部现存登录会话，不返回种子。 */
export async function resetUserTotp(pool, userId, { actorId = null } = {}) {
  // 建议 4：与 `enrollUserTotp` 同闸（service 账号根本不该有 TOTP 可清）。
  await rejectServiceAccount(pool, userId, '清除 TOTP');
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

// ══════════════════════════════════════════════════════════════════════
// 切片 1（迁移 0064）：角色（roles 表）CRUD
// 全部经 HTTP 层的 requireAdmin 保护；写操作同事务记审计（admin.role_created/updated/deleted）；
// 涉及 is_admin 的修改/删除一律先取 LAST_ADMIN_LOCK_KEY（与 updateUser/deleteUser 同一把锁）。
// ══════════════════════════════════════════════════════════════════════

const ROLE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

function validateRoleFields(input, { partial = false } = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new AdminError('validation_failed', '请求体必须是对象', { en: 'the request body must be an object' });
  }
  const out = {};
  if (Object.hasOwn(input, 'name') || !partial) {
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (!ROLE_NAME_RE.test(name)) {
      throw new AdminError('validation_failed', 'name 必填（字母/数字/下划线/连字符，1..64）', { en: 'name is required (letters, digits, underscore, hyphen; 1..64)', details: { field: 'name' } });
    }
    out.name = name;
  }
  if (Object.hasOwn(input, 'display_name') || !partial) {
    const displayName = typeof input.display_name === 'string' ? input.display_name.trim() : '';
    if (displayName.length < 1 || displayName.length > 120) {
      throw new AdminError('validation_failed', 'display_name 必填且 1..120 字符', { en: 'display_name is required and must be 1..120 characters', details: { field: 'display_name' } });
    }
    out.display_name = displayName;
  }
  if (Object.hasOwn(input, 'description')) {
    if (input.description !== null && typeof input.description !== 'string') {
      throw new AdminError('validation_failed', 'description 必须是字符串', { en: 'description must be a string', details: { field: 'description' } });
    }
    out.description = typeof input.description === 'string' ? input.description : '';
  } else if (!partial) {
    out.description = '';
  }
  if (Object.hasOwn(input, 'is_admin') || !partial) {
    if (Object.hasOwn(input, 'is_admin') && typeof input.is_admin !== 'boolean') {
      throw new AdminError('validation_failed', 'is_admin 必须是布尔值', { en: 'is_admin must be a boolean', details: { field: 'is_admin' } });
    }
    out.is_admin = input.is_admin === true;
  }
  return out;
}

/** `GET /api/admin/roles`：列表（含用户数与已授权 MCP 数（本切片固定 0））。 */
export async function listRoles(pool) {
  const r = await pool.query(
    `SELECT r.id, r.name, r.display_name, r.description, r.is_admin, r.created_at, r.updated_at,
            (SELECT count(*)::int FROM users u WHERE u.role_id = r.id) AS user_count,
            -- 切片 4（issue #1237）：授权数不再硬编 0，按 mcp_role_grants 真算（切片 2a-1 已落表）。
            (SELECT count(*)::int FROM mcp_role_grants g WHERE g.role_id = r.id) AS mcp_grant_count
       FROM roles r
      ORDER BY r.created_at ASC, r.name ASC`,
  );
  return { items: r.rows.map(roleDto) };
}

/** `POST /api/admin/roles`：新建角色（撞名 ⇒ 409 `role_name_conflict`）。 */
export async function createRole(pool, input, { actorId = null } = {}) {
  const fields = validateRoleFields(input);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const dup = await client.query(`SELECT 1 FROM roles WHERE name = $1`, [fields.name]);
    if (dup.rows.length > 0) {
      throw new AdminError('role_name_conflict', `角色名 ${fields.name} 已被占用`, { en: `role name ${fields.name} is already taken`, httpStatus: 409, details: { field: 'name' } });
    }
    let row;
    try {
      row = (await client.query(
        `INSERT INTO roles (name, display_name, description, is_admin)
         VALUES ($1, $2, $3, $4)
         RETURNING id, name, display_name, description, is_admin, created_at, updated_at`,
        [fields.name, fields.display_name, fields.description, fields.is_admin],
      )).rows[0];
    } catch (err) {
      if (err?.code === '23505') {
        throw new AdminError('role_name_conflict', `角色名 ${fields.name} 已被占用`, { en: `role name ${fields.name} is already taken`, httpStatus: 409, details: { field: 'name' } });
      }
      throw err;
    }
    await writeAuditOrThrow(client, actorId, 'admin.role_created', row.name, {
      name: row.name,
      display_name: row.display_name,
      description: row.description ?? '',
      is_admin: row.is_admin === true,
    });
    await client.query('COMMIT');
    return { role: roleDto({ ...row, user_count: 0, mcp_grant_count: 0 }) };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** `PUT /api/admin/roles/:id`：改 name/display_name/description/is_admin。关掉 is_admin 若会让活跃管理员归零 ⇒ 409 last_admin。 */
export async function updateRole(pool, roleId, input, { actorId = null } = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new AdminError('validation_failed', '请求体必须是对象', { en: 'the request body must be an object' });
  }
  const fields = validateRoleFields(input, { partial: true });
  if (Object.keys(fields).length === 0) {
    throw new AdminError('validation_failed', '至少提供一个可更新字段', { en: 'provide at least one updatable field' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = (await client.query(
      `SELECT id, name, display_name, description, is_admin, created_at, updated_at FROM roles WHERE id = $1 FOR UPDATE`,
      [roleId],
    )).rows[0];
    if (!current) throw new AdminError('not_found', '角色不存在', { en: 'role does not exist', httpStatus: 404 });

    const turnsAdminOff = current.is_admin === true && Object.hasOwn(fields, 'is_admin') && fields.is_admin === false;
    if (turnsAdminOff || (current.is_admin === true && Object.hasOwn(fields, 'is_admin'))) {
      await lockLastAdminGuard(client);
    }
    if (turnsAdminOff) {
      const counts = (await client.query(
        `SELECT (SELECT count(*)::int FROM users WHERE role_id = $1 AND status = 'active') AS role_active,
                (SELECT count(*)::int FROM users u JOIN roles r ON r.id = u.role_id
                  WHERE r.is_admin AND u.status = 'active' AND u.role_id <> $1) AS others`,
        [roleId],
      )).rows[0];
      if (Number(counts?.role_active ?? 0) > 0 && Number(counts?.others ?? 0) === 0) {
        throw new AdminError('last_admin',
          '关闭 is_admin 后系统将没有活跃管理员，不能关闭这个角色（可先给其他角色开启 is_admin 或调整用户角色）',
          { en: 'turning off is_admin would leave no active administrator, so this role cannot be de-administered', httpStatus: 409, details: { field: 'is_admin' } });
      }
    }
    if (Object.hasOwn(fields, 'name') && fields.name !== current.name) {
      const dup = await client.query(`SELECT 1 FROM roles WHERE name = $1 AND id <> $2`, [fields.name, roleId]);
      if (dup.rows.length > 0) {
        throw new AdminError('role_name_conflict', `角色名 ${fields.name} 已被占用`, { en: `role name ${fields.name} is already taken`, httpStatus: 409, details: { field: 'name' } });
      }
    }
    const after = {
      name: Object.hasOwn(fields, 'name') ? fields.name : current.name,
      display_name: Object.hasOwn(fields, 'display_name') ? fields.display_name : current.display_name,
      description: Object.hasOwn(fields, 'description') ? fields.description : (current.description ?? ''),
      is_admin: Object.hasOwn(fields, 'is_admin') ? fields.is_admin : (current.is_admin === true),
    };
    let row;
    try {
      row = (await client.query(
        `UPDATE roles
            SET name = $2, display_name = $3, description = $4, is_admin = $5, updated_at = now()
          WHERE id = $1
          RETURNING id, name, display_name, description, is_admin, created_at, updated_at`,
        [roleId, after.name, after.display_name, after.description, after.is_admin],
      )).rows[0];
    } catch (err) {
      if (err?.code === '23505') {
        throw new AdminError('role_name_conflict', `角色名 ${after.name} 已被占用`, { en: `role name ${after.name} is already taken`, httpStatus: 409, details: { field: 'name' } });
      }
      throw err;
    }
    await writeAuditOrThrow(client, actorId, 'admin.role_updated', row.name, {
      changes: changes(current, after, ['name', 'display_name', 'description', 'is_admin']),
    });
    await client.query('COMMIT');
    return { role: roleDto(row) };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** `DELETE /api/admin/roles/:id`：仍被 users 引用 ⇒ 409 role_in_use；会破坏最后管理员不变量 ⇒ 409 last_admin。 */
export async function deleteRole(pool, roleId, { actorId = null } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const current = (await client.query(
      `SELECT id, name, display_name, is_admin FROM roles WHERE id = $1 FOR UPDATE`,
      [roleId],
    )).rows[0];
    if (!current) throw new AdminError('not_found', '角色不存在', { en: 'role does not exist', httpStatus: 404 });
    // is_admin 角色的删除可能动摇「至少一名 active admin」不变量 ⇒ 先取与 updateUser 同一把锁。
    if (current.is_admin === true) await lockLastAdminGuard(client);
    const inUse = (await client.query(`SELECT count(*)::int AS n FROM users WHERE role_id = $1`, [roleId])).rows[0];
    if (Number(inUse?.n ?? 0) > 0) {
      throw new AdminError('role_in_use', '仍有用户属于该角色，不能删除', { en: 'the role is still assigned to users and cannot be deleted', httpStatus: 409, details: { user_count: Number(inUse?.n ?? 0) } });
    }
    if (current.is_admin === true) {
      const others = (await client.query(
        `SELECT count(*)::int AS n FROM users u JOIN roles r ON r.id = u.role_id
          WHERE r.is_admin AND u.status = 'active' AND r.id <> $1`,
        [roleId],
      )).rows[0];
      if (Number(others?.n ?? 0) === 0) {
        throw new AdminError('last_admin', '删除这个角色会让系统失去唯一的管理员角色，不能删除', { en: 'deleting this role would remove the last administrator role', httpStatus: 409 });
      }
    }
    await client.query(`DELETE FROM roles WHERE id = $1`, [roleId]);
    await writeAuditOrThrow(client, actorId, 'admin.role_deleted', current.name, {
      name: current.name,
      display_name: current.display_name,
      is_admin: current.is_admin === true,
    });
    await client.query('COMMIT');
    return { deleted: true };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
