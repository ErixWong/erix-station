// 单测：issue #38 Phase B2 admin UI 服务端——用户管理端点 / provision 端点 /
//       GET llm 的 active_run 字段 / GET /admin 兼容跳转（302 → /#/admin，issue #61 P4）/ 非 admin 403。
// 隔离约定（docs/testing.md §2.1）：内存 fake pool，不碰真实 DB / docker。
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deleteUser, updateUser } from '../src/admin.js';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import * as auth from '../src/auth.js';
import { FakePool } from './fake-pool.js';

// ---- 夹具生命周期（#880）：谁建谁收尾，不靠进程退出 ----
// startAdminServer 建的 staticDir（`station-admin-static-`）进 tmpDirs，afterEach 逐格 rm（**不带 force**）。
// 另一处建目录点 `station-delete-user-`（deleteUser 那格）**本来就有自己的 t.after 收尾**（既有写法，
// 建它的同一层已挂上），本单不重复登记；还有一处 `station-delete-missing-*` 是**故意不存在**的路径，不算建目录。
const tmpDirs = [];
function trackTmp(dir) {
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, maxRetries: 3 });
  }
});

/**
 * #255 fake helper：`UPDATE ... SET ... must_change_password = <literal>` 里该列被赋成指定字面量吗？
 * fake 必须**按 SQL 说的做**：判定只从 SQL 文本读，不另写一套语义。
 */
function assignsMustChange(sql, literal) {
  return new RegExp(`must_change_password\\s*=\\s*${literal}\\b`).test(sql);
}

/**
 * #255 fake helper：INSERT 是否把 must_change_password 显式写成 true——
 * 列清单里有这一列 **且** VALUES 段对应位是字面量 true。删列 ⇒ false（等价真库的 DEFAULT false）。
 */
function insertSetsMustChange(sql) {
  const [columnsPart, valuesPart = ''] = sql.split(/VALUES/i);
  const columns = columnsPart.slice(columnsPart.lastIndexOf('(') + 1);
  if (!/must_change_password/.test(columns)) return false;
  return /,\s*true\s*\)/.test(valuesPart);
}

const ADMIN = {
  id: 'a0000000-0000-4000-8000-000000000001', login: 'root', display_name: 'root',
  role: 'admin', fde_name: null, auth_source: 'local', status: 'active',
};
const FDE_USER = {
  id: 'b0000000-0000-4000-8000-000000000002', login: 'alice', display_name: 'Alice',
  role: 'fde', fde_name: 'alice', auth_source: 'local', status: 'active',
};
const ADMIN_TOKEN = 'tok-admin-b2-test';
const TEST_GIT_HOST_ID = 'c0000000-0000-4000-8000-000000000011';
const TEST_LLM = { provider_id: 'mock-provider', main_model_id: 'mock-main' };

function createTestLlmGateway() {
  return {
    async listCredentials() {
      return { credentials: [{ credential_name: 'mock-provider', credential_info: { credential_name: 'mock-provider' } }] };
    },
    async listModels() {
      return {
        data: [{
          model_name: 'mock-chat',
          litellm_params: { litellm_credential_name: 'mock-provider' },
          // issue #1174：四价齐全（这里走内置价目表命中的形状）才可被绑定；缺任一 cache 价 ⇒ 400。
          model_info: {
            id: 'mock-main', type: 'text', tool_calling: true,
            input_cost_per_token: 0.000001, output_cost_per_token: 0.000002,
            cache_read_input_token_cost: 0.0000001, cache_creation_input_token_cost: 0,
          },
        }],
      };
    },
  };
}

/** admin 测试 pool：FakePool（会话/audit）+ users CRUD / active run / llm echo 的最小模拟。 */
class AdminPool extends FakePool {
  constructor(seed = {}) {
    super({ users: (seed.users ?? [ADMIN, FDE_USER]).map((user) => ({ ...user })) });
    this.runs = seed.runs ?? [];               // [{id, session_id, status}]
    this.chatSessions = seed.chatSessions ?? []; // [{id, user_id}]
    this.containers = seed.containers ?? [];     // [{user_id, status}]
    this.llm = seed.llm ?? null;               // { binding, provider, models } | null
    this.nextUser = 0;
    this.sqlLog = [];
    this.gitHosts = seed.gitHosts ?? [{
      id: TEST_GIT_HOST_ID, provider: 'gitea', enabled: true, base_url: 'https://git.example.test',
    }];
    this.gitAccounts = seed.gitAccounts ?? [];
    this.onboardings = seed.onboardings ?? [];
    this.offboardings = seed.offboardings ?? [];
    this.forceEmailConflict = false;
    // #1011：login 侧的唯一载体同样是表达式索引（真库实测 23505 就报 `users_login_lower_ux`），
    // 要能单独造出“预检没命中、INSERT 撞索引”的并发形状。
    this.forceLoginConflict = false;
    // #1011 反向断言用：伪造旧约束名 users_email_key（无 detail），验证映射已锈在新索引名上。
    this.forceLegacyEmailConflict = false;
    this.apiTokens = seed.apiTokens ?? [];
    this.sessions.push({
      id: 'ls-admin', user_id: ADMIN.id, token_hash: auth.hashToken(ADMIN_TOKEN),
      created_at: new Date(), expires_at: new Date(Date.now() + 86_400_000), last_seen_at: new Date(), revoked_at: null,
    });
  }

  async query(sql, params = []) {
    this.sqlLog.push({ sql, params });
    // 切片 1（迁移 0064）：roles 查询（缺省角色解析 / role_id 存在性 / 角色 CRUD 用）。
    if (sql.includes('FROM roles')) {
      const byId = /WHERE id = \$1/.test(sql) || /WHERE r\.id = \$1/.test(sql);
      if (sql.includes("WHERE name = 'fde' AND is_admin = false")) {
        const r = this.roles.find((x) => x.name === 'fde' && x.is_admin !== true);
        return { rows: r ? [{ id: r.id, name: r.name, is_admin: r.is_admin }] : [] };
      }
      if (sql.includes("WHERE name = 'admin' AND is_admin = true")) {
        const r = this.roles.find((x) => x.name === 'admin' && x.is_admin === true);
        return { rows: r ? [{ id: r.id, name: r.name, is_admin: r.is_admin }] : [] };
      }
      if (sql.includes("WHERE name = 'fde'")) {
        const r = this.roles.find((x) => x.name === 'fde');
        return { rows: r ? [{ id: r.id, name: r.name, is_admin: r.is_admin }] : [] };
      }
      if (sql.includes('WHERE is_admin = false')) {
        const r = this.roles.find((x) => x.is_admin !== true);
        return { rows: r ? [{ id: r.id, name: r.name, is_admin: r.is_admin }] : [] };
      }
      if (sql.includes('WHERE is_admin = true')) {
        const r = this.roles.find((x) => x.is_admin === true);
        return { rows: r ? [{ id: r.id, name: r.name, is_admin: r.is_admin }] : [] };
      }
      if (/FROM roles WHERE id = \$1|FROM roles WHERE name = \$1/.test(sql)) {
        const byName = /WHERE name = \$1/.test(sql);
        const r = byName ? this.roles.find((x) => x.name === params[0]) : this.roles.find((x) => x.id === params[0]);
        return { rows: r ? [{ id: r.id, name: r.name, display_name: r.display_name, is_admin: r.is_admin }] : [] };
      }
      if (sql.includes('SELECT 1 FROM roles WHERE name = $1')) {
        const r = this.roles.find((x) => x.name === params[0] && (params.length < 2 || x.id !== params[1]));
        return { rows: r ? [{ '?column?': 1 }] : [] };
      }
      if (sql.includes('SELECT id, name, name') || /SELECT id, name, display_name, is_admin FROM roles WHERE/.test(sql)) {
        return { rows: [] };
      }
      if (sql.includes('SELECT id, name, display_name, is_admin FROM roles')) {
        const r = byId ? this.roles.find((x) => x.id === params[0]) : this.roles.find((x) => x.name === params[0]);
        return { rows: r ? [{ id: r.id, name: r.name, display_name: r.display_name, is_admin: r.is_admin }] : [] };
      }
      if (sql.includes('SELECT r.id, r.name, r.display_name, r.description, r.is_admin, r.created_at, r.updated_at')) {
        return {
          rows: this.roles.map((r) => ({
            ...r,
            user_count: this.users.filter((u) => this.roleFields(u).role_id === r.id).length,
            mcp_grant_count: 0,
          })),
        };
      }
      if (/INSERT INTO roles/.test(sql)) {
        const [name, displayName, description, isAdmin] = params;
        const r = {
          id: `role-${this.roles.length + 1}`, name, display_name: displayName,
          description: description ?? '', is_admin: isAdmin === true, created_at: new Date(), updated_at: new Date(),
        };
        this.roles.push(r);
        return { rows: [{ id: r.id, name: r.name, display_name: r.display_name, description: r.description, is_admin: r.is_admin, created_at: r.created_at, updated_at: r.updated_at }] };
      }
      if (/UPDATE roles/.test(sql)) {
        const r = this.roles.find((x) => x.id === params[0]);
        if (!r) return { rows: [] };
        Object.assign(r, {
          name: params[1], display_name: params[2], description: params[3],
          is_admin: params[4] === true, updated_at: new Date(),
        });
        return { rows: [{ id: r.id, name: r.name, display_name: r.display_name, description: r.description, is_admin: r.is_admin, created_at: r.created_at, updated_at: r.updated_at }] };
      }
      if (/DELETE FROM roles WHERE id = \$1/.test(sql)) {
        const idx = this.roles.findIndex((x) => x.id === params[0]);
        if (idx >= 0) this.roles.splice(idx, 1);
        return { rows: [], rowCount: idx >= 0 ? 1 : 0 };
      }
    }
    // 建用户：login / fde_name 唯一性核查（含非 active 行——真实 DB 有 UNIQUE 约束）。
    // 0053 后 login 预检走 `lower(login) = lower($1)`（大小写无关）⇒ fake 同步按小写比，与下方 email 预检同口径。
    if (sql.includes('SELECT 1 FROM users WHERE lower(login) = lower($1)')) {
      const needle = String(params[0] ?? '').toLowerCase();
      return {
        rows: this.users
          .filter((u) => u.login.toLowerCase() === needle && (!sql.includes('id <>') || u.id !== params[1]))
          .map(() => ({ '?column?': 1 })),
      };
    }
    // #1011：删了旧的 `SELECT 1 FROM users WHERE email` 分支——新 SQL 文案是
    // `SELECT 1 FROM users WHERE lower(email) = lower($1)`，该子串已不命中（死分支）；
    // email 占用预检统一由下面那个按小写比的 handler 接住（createUser / updateUser 两条都适配）。
    if (sql.includes('FROM users WHERE fde_name') && sql.includes('FOR UPDATE')) {
      // copilot B4：createUser 的重名锁查现在取 `account_type`（建后不可变的判据）⇒ 假池按 SQL 说的回。
      const user = this.users.find((u) => u.fde_name === params[0]);
      return { rows: user ? [{ id: user.id, status: user.status, account_type: user.account_type ?? 'human' }] : [] };
    }
    if (sql.includes('SELECT git_host_id, token_ref FROM fde_git_accounts')) {
      const account = this.gitAccounts.find((item) => item.fde_id === params[0]);
      return { rows: account ? [{ git_host_id: account.git_host_id, token_ref: account.token_ref }] : [] };
    }
    if (sql.includes('FROM fde_offboarding') && sql.includes("state IN ('pending', 'running')")) {
      const row = this.offboardings.find((entry) =>
        entry.fde_id === params[0] && ['pending', 'running'].includes(entry.state));
      return { rows: row ? [{ state: row.state }] : [] };
    }
    if (sql.includes('SELECT 1 FROM users WHERE fde_name')) {
      return {
        rows: this.users
          .filter((u) => u.fde_name === params[0] && (!sql.includes('id <>') || u.id !== params[1]))
          .map(() => ({ '?column?': 1 })),
      };
    }
    if (sql.includes('SELECT id, login FROM users WHERE id')) {
      const user = this.users.find((u) => u.id === params[0]);
      return { rows: user ? [{ id: user.id, login: user.login }] : [] };
    }
    if (sql.includes('SELECT users.id, users.login, users.display_name') && sql.includes('FOR UPDATE OF users')) {
      const user = this.users.find((u) => u.id === params[0]);
      return {
        rows: user ? [{
          id: user.id, login: user.login, display_name: user.display_name ?? null,
          email: user.email ?? null, mail_otp_enabled: user.mail_otp_enabled ?? false,
          file_upload_enabled: user.file_upload_enabled ?? false, totp_login_enabled: user.totp_login_enabled ?? false,
          ...(sql.includes('internet_access_enabled') ? { internet_access_enabled: user.internet_access_enabled ?? true } : {}),
          ...this.roleFields(user), fde_name: user.fde_name ?? null, status: user.status ?? 'active', locale: user.locale ?? null,
        }] : [],
      };
    }
    // #986 片 A3：updateUser 的「更新前当前行」（审计 before 唯一源）现在一次读齐可审计列。
    // fake 按真库 DEFAULT 诚实兜底：布尔列缺省 false、可空文本列缺省 null（否则 before 会是
    // undefined ⇒ JSON.stringify 把 `from: undefined` 丢掉，审计口径在单测里就失真了）。
    if (sql.includes('SELECT id, login, display_name, email, mail_otp_enabled, file_upload_enabled, totp_login_enabled')) {
      const user = this.users.find((u) => u.id === params[0]);
      return {
        rows: user ? [{
          id: user.id, login: user.login, display_name: user.display_name ?? null,
          email: user.email ?? null, mail_otp_enabled: user.mail_otp_enabled ?? false,
          file_upload_enabled: user.file_upload_enabled ?? false, totp_login_enabled: user.totp_login_enabled ?? false,
          // issue #1163（迁移 0060）：SELECT 里写了这一列才回（同 `file_upload_enabled` 口径）；
          // 真库该列的 DEFAULT 是 **true** ⇒ fake 的诚实兼平值是 true，不是 false。
          ...(sql.includes('internet_access_enabled') ? { internet_access_enabled: user.internet_access_enabled ?? true } : {}),
          ...this.roleFields(user), fde_name: user.fde_name ?? null, status: user.status ?? 'active', locale: user.locale ?? null,
        }] : [],
      };
    }
    // deleteUser 的目标行（#986 A4：现在多读 `role, status` 供末位 admin 护栏判定）。
    if (sql.includes('SELECT u.id, u.login, u.fde_name, u.role_id, r.is_admin') || sql.includes('SELECT id, login, fde_name, role, status FROM users WHERE id')) {
      const user = this.users.find((u) => u.id === params[0]);
      return { rows: user ? [{ id: user.id, login: user.login, fde_name: user.fde_name ?? null,
        ...this.roleFields(user), status: user.status ?? 'active' }] : [] };
    }
    // deleteUser 的末位 admin 护栏（#986 A4）：锁内数「除目标外还有几名 active admin」。
    if (sql.includes('remaining_active_admins')) {
      const n = this.users.filter((u) => this.roleFields(u).is_admin === true && u.status === 'active' && u.id !== params[0]).length;
      return { rows: [{ remaining_active_admins: n }] };
    }
    if (sql.includes('SELECT id, provider, enabled FROM git_hosts WHERE id')) {
      return { rows: this.gitHosts.filter((host) => host.id === params[0]) };
    }
    if (sql.includes('INSERT INTO fde_onboarding')) {
      const [fdeId, steps] = params;
      const row = {
        fde_id: fdeId, state: 'pending', steps: JSON.parse(steps), last_error: null, attempt: 0,
      };
      const existing = this.onboardings.find((item) => item.fde_id === fdeId);
      if (existing) Object.assign(existing, row);
      else this.onboardings.push(row);
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO fde_git_accounts')) {
      const [fdeId, gitHostId] = params;
      const existing = this.gitAccounts.find((item) => item.fde_id === fdeId);
      if (existing) existing.git_host_id = gitHostId;
      else this.gitAccounts.push({ fde_id: fdeId, git_host_id: gitHostId });
      return { rows: [] };
    }
    if (sql.includes('UPDATE fde_git_accounts') && sql.includes('token_ref = NULL')) {
      const account = this.gitAccounts.find((item) => item.fde_id === params[0]);
      if (account) {
        account.remote_login = null;
        account.token_ref = null;
      }
      return { rows: [] };
    }
    if (sql.includes('UPDATE users') && sql.includes('SET login = $2')) {
      const [id, login, email, displayName, passwordHash, totpSecret, roleId] = params;
      const user = this.users.find((u) => u.id === id && u.status === 'disabled');
      if (!user) return { rows: [] };
      Object.assign(user, {
        login, email, display_name: displayName, password_hash: passwordHash,
        totp_secret: totpSecret, last_totp_step: null, status: 'active', disabled_at: null,
        ...(roleId !== undefined ? { role_id: roleId } : {}),
        // #255：重新激活也是「管理员代设口令」⇒ 与新建同口径置 true（按 SQL 文本判定，不另写一套谓词）。
        must_change_password: assignsMustChange(sql, 'true'),
        // #472 片 A：重激活的上传开关**同样按 SQL 文本落**（SQL 里没写 `file_upload_enabled = false`
        // 就保持原值——即「没写零就会继承旧权限」这个缺陷在 fake 里是真的能重现的，不是被兼平了）。
        ...(new RegExp(`file_upload_enabled\\s*=\\s*false\\b`).test(sql) ? { file_upload_enabled: false } : {}),
        // issue #1163（迁移 0060）：「外网访问」**同样按 SQL 文本落**：写了 `internet_access_enabled = true`
        // 才置回；没写就继承旧值 ⇒「权限跨任期继承」这个缺陷在 fake 里能真重现，不是被兼平了。
        ...(new RegExp('internet_access_enabled\\s*=\\s*true\\b').test(sql) ? { internet_access_enabled: true } : {}),
      });
      return {
        rows: [{
          id: user.id, login: user.login, display_name: user.display_name,
          ...this.roleFields(user),
          fde_name: user.fde_name, auth_source: user.auth_source, status: user.status,
          created_at: user.created_at, totp_enabled: user.totp_secret != null,
          //  RETURNING 里写了这一列才回（fake 不好心兼平，见 FakePool.projectFileUpload 同一口径）。
          ...(/RETURNING[^)]*\bfile_upload_enabled\b/i.test(sql) ? { file_upload_enabled: user.file_upload_enabled === true } : {}),
          ...(new RegExp('RETURNING[^)]*\\binternet_access_enabled\\b', 'i').test(sql)
            ? { internet_access_enabled: (user.internet_access_enabled ?? true) === true } : {}),
        }],
      };
    }
    if (sql.includes('SELECT state, steps, last_error FROM fde_onboarding')) {
      const row = this.onboardings.find((item) => item.fde_id === params[0]);
      return { rows: row ? [{ state: row.state, steps: row.steps, last_error: row.last_error }] : [] };
    }
    if (sql.includes('UPDATE fde_onboarding') && sql.includes('SET state = \'pending\'')) {
      const row = this.onboardings.find((item) => item.fde_id === params[0]);
      if (!row) return { rows: [] };
      row.state = 'pending';
      row.steps = JSON.parse(params[1]);
      row.last_error = null;
      return { rows: [{ state: row.state, steps: row.steps, last_error: row.last_error }] };
    }
    // 2026-11-06：updateUser 的 email 唯一性预检（`lower(email) = lower($1) AND id <> $2`）。
    // fake 必须按 SQL 说的做 —— 不模拟这一条，`email_conflict` 那条判据在单测里永远是绿的假象。
    if (sql.includes('FROM users') && sql.includes('lower(email) = lower($1)')) {
      const [email, excludeId] = params;
      const needle = String(email ?? '').toLowerCase();
      const hit = this.users.some((u) => u.id !== excludeId
        && typeof u.email === 'string' && u.email.toLowerCase() === needle);
      return { rows: hit ? [{ '?column?': 1 }] : [] };
    }
    if (sql.includes('WITH updated AS') && sql.includes('UPDATE users SET')) {
      const user = this.users.find((u) => u.id === params[0]);
      if (user && sql.includes('NOT EXISTS (SELECT 1 FROM fde_offboarding')
        && this.offboardings.some((row) => row.fde_id === user.id)) {
        return { rows: [] };
      }
      if (!user) return { rows: [] };
      const field = (name) => {
        const match = sql.match(new RegExp(`${name} = \\$([0-9]+)`));
        return match ? params[Number(match[1]) - 1] : undefined;
      };
      // 2026-11-06：email 也在这条 SET 里（可改可清）；fake 按 SQL 的列清单走，不自己另写一套。
      for (const name of ['display_name', 'email', 'role_id', 'fde_name', 'file_upload_enabled', 'mail_otp_enabled', 'totp_login_enabled', 'internet_access_enabled', 'locale']) {
        const value = field(name);
        if (value !== undefined) user[name] = value;
      }
      const status = field('status');
      if (status !== undefined) {
        user.status = status;
        user.disabled_at = status === 'disabled' ? new Date() : null;
      }
      if (user.status === 'disabled') {
        for (const session of this.sessions) {
          if (session.user_id === user.id && session.revoked_at === null) session.revoked_at = new Date();
        }
      }
      // 唯一索引的模拟（真库 0053 后是表达式索引 `users_email_lower_ux`）：先查后写会漏并发，映射的是同一条约束。
      const emailValue = field('email');
      if (emailValue !== undefined && emailValue !== null) {
        const clash = this.users.some((u) => u.id !== user.id
          && typeof u.email === 'string' && u.email.toLowerCase() === String(emailValue).toLowerCase());
        if (clash) {
          const error = new Error('duplicate email');
          error.code = '23505';
          error.constraint = 'users_email_lower_ux';
          throw error;
        }
      }
      const retHasEmail = /RETURNING[^`]*\bemail\b/.test(sql);
      return {
        rows: [{
          id: user.id, login: user.login, display_name: user.display_name,
          ...(retHasEmail ? { email: user.email ?? null } : {}),
          ...this.roleFields(user),
          fde_name: user.fde_name ?? null, auth_source: user.auth_source, status: user.status,
          created_at: user.created_at ?? new Date(), totp_enabled: user.totp_secret != null,
          last_login_at: null,
          // #472：RETURNING 里写了这一列才回（否则产品代码漏补列时 DTO 会缺键，用例会红）。
          ...(/RETURNING[^)]*\bfile_upload_enabled\b/i.test(sql)
            ? { file_upload_enabled: user.file_upload_enabled === true }
            : {}),
          ...(/RETURNING[^)]*\binternet_access_enabled\b/i.test(sql)
            ? { internet_access_enabled: (user.internet_access_enabled ?? true) === true }
            : {}),
        }],
      };
    }
    if (sql.includes('WITH target AS') && sql.includes('UPDATE users SET')) {
      const user = this.users.find((u) => u.id === params[0]);
      if (!user) return { rows: [] };
      if (sql.includes('password_hash')) user.password_hash = params[1];
      // #255：旗标按 SQL 的字面量落（true = 管理员重置 / false = 本人自助改密），fake 不自己判。
      if (assignsMustChange(sql, 'true')) user.must_change_password = true;
      if (assignsMustChange(sql, 'false')) user.must_change_password = false;
      if (sql.includes('totp_secret = $2')) {
        user.totp_secret = params[1];
        user.last_totp_step = null;
      }
      if (sql.includes('totp_secret = NULL')) {
        user.totp_secret = null;
        user.last_totp_step = null;
      }
      for (const session of this.sessions) {
        if (session.user_id === user.id && session.revoked_at === null) session.revoked_at = new Date();
      }
      if (sql.includes('totp_secret = $2')) {
        return {
          rows: [{
            id: user.id, login: user.login, display_name: user.display_name, ...this.roleFields(user),
            fde_name: user.fde_name ?? null, auth_source: user.auth_source, status: user.status,
            created_at: user.created_at ?? new Date(), totp_enabled: true, last_login_at: null,
            // #472：`enrollUserTotp` 的 RETURNING 里写了这一列才回。
            ...(/RETURNING[^)]*\bfile_upload_enabled\b/i.test(sql)
              ? { file_upload_enabled: user.file_upload_enabled === true }
              : {}),
            ...(/RETURNING[^)]*\binternet_access_enabled\b/i.test(sql)
              ? { internet_access_enabled: (user.internet_access_enabled ?? true) === true }
              : {}),
          }],
        };
      }
      return { rows: [{ id: user.id, login: user.login }] };
    }
    if (sql.includes('SELECT 1 FROM containers WHERE user_id') && !sql.includes('AS has_resources')) {
      return { rows: this.containers.some((container) => container.user_id === params[0] && container.status !== 'removed') ? [{ '?column?': 1 }] : [] };
    }
    if (sql.includes('AS has_resources')) {
      const userId = params[0];
      const hasResources = this.containers.some((container) => container.user_id === userId)
        || this.chatSessions.some((session) => session.user_id === userId)
        || this.onboardings.some((row) => row.fde_id === userId)
        || this.offboardings.some((row) => row.fde_id === userId);
      return { rows: [{ has_resources: hasResources }] };
    }
    if (sql.includes('SELECT id, login, fde_name, role, status FROM users WHERE id = $1 FOR UPDATE')) {
      const user = this.users.find((u) => u.id === params[0]);
      return { rows: user ? [{ id: user.id, login: user.login, fde_name: user.fde_name, role: user.role ?? null, status: user.status ?? 'active' }] : [] };
    }
    if (sql.includes('SELECT state FROM fde_onboarding WHERE fde_id = $1 FOR UPDATE')) {
      const row = this.onboardings.find((item) => item.fde_id === params[0]);
      return { rows: row ? [{ state: row.state }] : [] };
    }
    if (sql.includes('DELETE FROM login_sessions WHERE user_id')) {
      this.sessions = this.sessions.filter((session) => session.user_id !== params[0]);
      return { rows: [] };
    }
    if (sql.includes('DELETE FROM login_pending WHERE user_id')) {
      this.pending = this.pending.filter((pending) => pending.user_id !== params[0]);
      return { rows: [] };
    }
    if (sql.includes('DELETE FROM api_tokens WHERE user_id')) {
      this.apiTokens = this.apiTokens.filter((token) => token.user_id !== params[0]);
      return { rows: [] };
    }
    if (sql.includes("UPDATE users SET status = 'disabled'")) {
      const user = this.users.find((item) => item.id === params[0]);
      if (user) {
        user.status = 'disabled';
        user.disabled_at = new Date();
      }
      return { rows: [] };
    }
    if (sql.includes('INSERT INTO fde_offboarding')) {
      const [fdeId, fdeName, steps] = params;
      if (!this.offboardings.some((row) => row.fde_id === fdeId)) {
        this.offboardings.push({
          fde_id: fdeId, fde_name: fdeName, state: 'pending', steps: JSON.parse(steps),
          last_error: null, workspace_purge_after: null,
        });
      }
      return { rows: [] };
    }
    if (sql.includes('FROM fde_offboarding WHERE fde_id = $1')) {
      const row = this.offboardings.find((item) => item.fde_id === params[0]);
      if (sql.includes('SELECT 1')) return { rows: row ? [{ '?column?': 1 }] : [] };
      return {
        rows: row ? [{
          state: row.state, steps: row.steps, last_error: row.last_error,
          workspace_purge_after: row.workspace_purge_after,
        }] : [],
      };
    }
    if (sql.includes('UPDATE fde_offboarding') && sql.includes("SET state = 'pending'")) {
      const row = this.offboardings.find((item) => item.fde_id === params[0]);
      if (!row) return { rows: [] };
      row.state = 'pending';
      row.steps = JSON.parse(params[1]);
      row.last_error = null;
      return {
        rows: [{
          state: row.state, steps: row.steps, last_error: row.last_error,
          workspace_purge_after: row.workspace_purge_after,
        }],
      };
    }
    if (sql.includes('DELETE FROM users')) assert.fail('user rows must never be deleted');
    // 建用户 INSERT（RETURNING 安全字段）
    if (sql.includes('INSERT INTO users (login, email, display_name, role_id, auth_source, status, password_hash, totp_secret, fde_name')) {
      // #1011：「先查后写」漏掉的并发只能靠索引兵→ 必须映成 409 `login_conflict`，而不是 500。
      if (this.forceLoginConflict) {
        const error = new Error('duplicate login');
        error.code = '23505';
        error.constraint = 'users_login_lower_ux';
        throw error;
      }
      if (this.forceEmailConflict) {
        const error = new Error('duplicate email');
        error.code = '23505';
        error.constraint = 'users_email_lower_ux';
        throw error;
      }
      // #1011 反向断言：旧约束名 users_email_key（无 detail）——映射不再当它是 email 冲突（不锈旧名）。
      if (this.forceLegacyEmailConflict) {
        const error = new Error('duplicate email (legacy constraint name)');
        error.code = '23505';
        error.constraint = 'users_email_key';
        throw error;
      }
      this.nextUser += 1;
      const row = {
        // UUID 形态（真库 id 是 uuid；端点会校验，fake 用 `u-new-N` 会让 PATCH 一律 400 —— 假绿/假红都从这里来）。
        id: `b0000000-0000-4000-8000-${String(this.nextUser).padStart(12, '0')}`,
        login: params[0], email: params[1], display_name: params[2],
        role_id: params[3], fde_name: params[6], auth_source: 'local', status: 'active',
        password_hash: params[4], totp_secret: params[5], created_at: new Date(),
        // #255：旗标按 SQL 说的做——INSERT 的列清单里有这一列且 VALUES 对应位是 true 才置；
        // 删掉列 ⇒ false（与真库 DEFAULT 一致），fake 不自己另写一套判定。
        must_change_password: insertSetsMustChange(sql),
        // issue #1163（迁移 0060）：INSERT 的列清单里没有 `internet_access_enabled` ⇒ 吃库默认值 **true**。
        // 不写死 true：列一旦被人写进 INSERT 就按参数位取，否则「默认 true」会被 fake 掩盖。
        internet_access_enabled: (() => {
          const cols = /INSERT INTO users \(([^)]*)\)/i.exec(sql)?.[1] ?? '';
          if (!/\binternet_access_enabled\b/i.test(cols)) return true;
          const idx = cols.split(',').map((c) => c.trim().toLowerCase()).indexOf('internet_access_enabled');
          return params[idx];
        })(),
      };
      this.users.push(row);
      // #986 片 A3：事务里的用户 INSERT 记一条撤销 ⇒ ROLLBACK 真把用户撤掉，使「审计 INSERT 失败
      // ⇒ 用户未落库」这个判据在假池里可表示（与 fake-pool 的 audit 撤销、#698b 的上传设置撤销同族）。
      if (this._txUndo) {
        this._txUndo.push(() => {
          const i = this.users.indexOf(row);
          if (i >= 0) this.users.splice(i, 1);
        });
      }
      // 2026-11-06：RETURNING 里有 email 就回 email（fake 按 SQL 说的做，不自己另写一套形状）。
      const returningHasEmail = /RETURNING[^`]*\bemail\b/.test(sql);
      return {
        rows: [{
          id: row.id, login: row.login, display_name: row.display_name,
          ...(returningHasEmail ? { email: row.email ?? null } : {}),
          ...this.roleFields(row), fde_name: row.fde_name, auth_source: row.auth_source, status: row.status,
          created_at: row.created_at, totp_enabled: row.totp_secret !== null,
          // #472：INSERT 的列清单里没有 `file_upload_enabled` ⇒ 吃库默认值 false（与真库一致）；
          // RETURNING 里写了这一列才回。
          ...(/RETURNING[^)]*\bfile_upload_enabled\b/i.test(sql)
            ? { file_upload_enabled: row.file_upload_enabled === true }
            : {}),
          ...(/RETURNING[^)]*\binternet_access_enabled\b/i.test(sql)
            ? { internet_access_enabled: row.internet_access_enabled === true }
            : {}),
        }],
      };
    }
    // 用户列表的页码式 COUNT（#1213）：total 与主查询同 WHERE（本 fake 不筛 q ⇒ 全量条数）。
    // 不认 COUNT 的话 total=0 ⇒ 产品会按「越界页」直接跳过主查询，列表干脆空（假红）。
    if (/SELECT COUNT\(\*\)::int AS total/.test(sql) && sql.includes('FROM users') && !sql.includes('LEFT JOIN')) {
      return { rows: [{ total: this.users.length }] };
    }
    // 用户列表
    if (sql.includes('FROM users') && sql.includes('LEFT JOIN')) {
      const listHasEmail = /SELECT[^`]*users\.email/.test(sql);
      const listHasFileUpload = /SELECT[^`]*users\.file_upload_enabled/.test(sql);
      const listHasInternetAccess = /SELECT[^`]*users\.internet_access_enabled/.test(sql);
      const rows = this.users.map((u) => ({
        id: u.id, login: u.login, display_name: u.display_name,
        ...(listHasEmail ? { email: u.email ?? null } : {}), ...this.roleFields(u),
        fde_name: u.fde_name ?? null, auth_source: u.auth_source, status: u.status, created_at: u.created_at ?? new Date(),
        totp_enabled: u.totp_secret != null,
        last_login_at: this.sessions
          .filter((session) => session.user_id === u.id)
          .map((session) => session.created_at)
          .filter(Boolean)
          .sort((a, b) => new Date(b) - new Date(a))[0] ?? null,
        git_host_id: this.gitAccounts.find((account) => account.fde_id === u.id)?.git_host_id ?? null,
        onboarding_state: this.onboardings.find((entry) => entry.fde_id === u.id)?.state ?? null,
        onboarding_steps: this.onboardings.find((entry) => entry.fde_id === u.id)?.steps ?? null,
        onboarding_error: this.onboardings.find((entry) => entry.fde_id === u.id)?.last_error ?? null,
        offboarding_state: this.offboardings.find((entry) => entry.fde_id === u.id)?.state ?? null,
        offboarding_steps: this.offboardings.find((entry) => entry.fde_id === u.id)?.steps ?? null,
        offboarding_error: this.offboardings.find((entry) => entry.fde_id === u.id)?.last_error ?? null,
        workspace_purge_after: this.offboardings.find((entry) => entry.fde_id === u.id)?.workspace_purge_after ?? null,
        // #472：SELECT 里写了 `users.file_upload_enabled` 才回这一列。
        ...(listHasFileUpload ? { file_upload_enabled: u.file_upload_enabled === true } : {}),
        // issue #1163：SELECT 里写了 `users.internet_access_enabled` 才回这一列；默认 true（迁移 0060 的 DEFAULT）。
        ...(listHasInternetAccess ? { internet_access_enabled: (u.internet_access_enabled ?? true) === true } : {}),
      }));
      return { rows };
    }
    // 按 fde_name 查 active 用户（provision / GET llm active_run）
    if (sql.includes('FROM users WHERE fde_name') && sql.includes('status = \'active\'')) {
      return { rows: this.users.filter((u) => u.fde_name === params[0] && u.status === 'active') };
    }
    // active run 判定（口径同 sessions.js ACTIVE_RUN_STATES）
    if (sql.includes('FROM runs r') && sql.includes('JOIN chat_sessions')) {
      const hit = this.chatSessions.some(
        (s) => s.user_id === params[0] && this.runs.some((r) => r.session_id === s.id && ['queued', 'running', 'cancelling'].includes(r.status)),
      );
      return { rows: hit ? [{ '?column?': 1 }] : [] };
    }
    // getFdeLlmConfig 的直接 binding 读取（id 与数据面 model_name 分列保存）。
    if (sql.includes('FROM fde_llm_bindings') && sql.includes('main_model_id')) {
      if (!this.llm?.binding) return { rows: [] };
      const b = this.llm.binding;
      return {
        rows: [{
          provider_id: b.provider_id, api_key: b.api_key ?? null, gateway: b.gateway ?? 'litellm',
          gateway_user_id: b.gateway_user_id ?? null, key_id: b.key_id ?? null, key_alias: b.key_alias ?? null,
          state: b.state, main_model_id: b.main_model_id, main_model_name: b.main_model_name ?? null,
          embedding_model_id: b.embedding_model_id ?? null, vision_model_id: b.vision_model_id ?? null,
          embedding_model_name: b.embedding_model_name ?? null, vision_model_name: b.vision_model_name ?? null,
        }],
      };
    }
    return super.query(sql, params);
  }

  async connect() {
    // #986 片 A3：委托基类 FakePool.connect()——它才带事务撤销账（BEGIN 开账 / COMMIT 丢账 /
    // ROLLBACK 逐条撤销）与 `_txUndo` 窗口。旧的裸 client 把事务当普通透传 ⇒「审计失败 ⇒ 用户
    // ROLLBACK」在假池里不可表示。基类 wrapper 内部调 `this.query`（= AdminPool.query），列覆盖全保留。
    return super.connect();
  }
}

async function startAdminServer({ seed = {}, docker = null, llmGateway = createTestLlmGateway() } = {}) {
  // P4：旧 index.html/admin.html 静态页已退役（serveStatic 只服务注入的 app/），fixture 不再写文件。
  const staticDir = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'station-admin-static-')));
  const config = {
    cookie: cookieSettings('dev-admin', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    loginRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, maxEntries: 10000 },
    totpRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, perTokenMaxFailures: 100, maxEntries: 10000 },
    kdfConcurrency: 2,
    kdfQueueLimit: 100,
    kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128,
    maxPasswordLength: 256,
    totp: { issuer: 'erix-station-test', digits: 6, period: 30, window: 1 },
    dockerHost: 'tcp://127.0.0.1:1',
    staticDir,
  };
  const pool = new AdminPool(seed);
  const server = createServer({
    pool, config, docker, llmGateway, log: { error: () => {}, warn: () => {}, log: () => {} },
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  const cookie = `${config.cookie.name}=${ADMIN_TOKEN}`;
  return {
    pool, base, cookie,
    close: () => new Promise((res) => server.close(res)),
  };
}

test('admin 用户管理：创建用户默认不启用 TOTP，响应与列表无种子', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  try {
    const H = { cookie, 'content-type': 'application/json' };
    const res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({
        login: 'bob', display_name: 'Bob', password: 'secret-pass-1',
        email: 'bob@example.test', fde_name: 'bob', git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
      }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.user.login, 'bob');
    assert.equal(body.user.role, 'fde');
    assert.equal(body.user.fde_name, 'bob');
    assert.equal(body.user.status, 'active');
    assert.deepEqual(body.onboarding, {
      state: 'pending', step: 'provision', error: null, llm_binding: { state: 'pending', error: null },
    });
    assert.equal(pool.gitAccounts.find((row) => row.fde_id === body.user.id)?.git_host_id, TEST_GIT_HOST_ID);
    assert.equal(body.user.totp_enabled, false);
    assert.equal(pool.users.find((u) => u.login === 'bob').totp_secret, null, '未启用时 DB totp_secret 为 NULL');
    assert.ok(!Object.hasOwn(body, 'totp_secret') && !Object.hasOwn(body, 'totp_uri'), '未启用时响应不含一次性种子字段');
    assert.ok(!('password_hash' in body.user) && !('totp_secret' in body.user), 'user 对象无敏感字段');

    // 列表：含新用户，但绝不回显 totp_secret / password_hash
    const olderLogin = new Date('2026-10-03T01:00:00.000Z');
    const latestLogin = new Date('2026-10-04T01:00:00.000Z');
    const createdUser = pool.users.find((u) => u.login === 'bob');
    pool.sessions.push(
      { id: 'ls-bob-old', user_id: createdUser.id, created_at: olderLogin, revoked_at: null },
      { id: 'ls-bob-new', user_id: createdUser.id, created_at: latestLogin, revoked_at: new Date(0) },
    );
    const list = await (await fetch(`${base}/api/admin/users`, { headers: { cookie } })).json();
    const bob = list.items.find((u) => u.login === 'bob');
    assert.ok(bob, '列表含新用户');
    assert.equal(bob.fde_name, 'bob');
    assert.equal(bob.totp_enabled, false);
    assert.equal(bob.last_login_at, latestLogin.toISOString());
    const root = list.items.find((u) => u.login === 'root');
    assert.equal(root.totp_enabled, false);
    assert.ok(root.last_login_at);
    const raw = JSON.stringify(list);
    assert.ok(!raw.includes('totp_secret'), '列表响应无 totp_secret 键');
    assert.ok(!raw.includes('password_hash'), '列表响应无口令哈希键');
    assert.ok(!raw.includes('secret-pass-1'), '任何响应不含明文口令');
    // 2026-11-06 口径变更：email **进**列表 DTO（管理台要能看/改；#449 邮件通道吃这一列）。
    // 仍不许出现的是**秘密**：口令哈希与 TOTP secret（上面两条）。
    assert.ok(raw.includes('bob@example.test'), '用户列表**要**返回 email（管理员可维护）');
    assert.deepEqual(bob.onboarding, {
      state: 'pending', step: 'provision', error: null, llm_binding: { state: 'pending', error: null },
    });
    assert.equal(pool.users.find((u) => u.login === 'bob').password_hash.startsWith('scrypt$'), true, 'DB 侧 scrypt 哈希（bootstrap-admin 同口径）');
  } finally {
    await close();
  }
});

test('admin 用户管理：同名 disabled FDE 原行重新激活、清凭据并完整重排开户', async () => {
  const disabledUser = {
    ...FDE_USER,
    id: 'b0000000-0000-4000-8000-000000000022',
    login: 'alice-old',
    email: 'alice-old@example.test',
    status: 'disabled',
    disabled_at: new Date(),
    password_hash: 'old-hash',
    totp_secret: 'old-totp-secret',
    last_totp_step: 123,
  };
  const gitAccount = {
    fde_id: disabledUser.id, git_host_id: TEST_GIT_HOST_ID,
    remote_login: 'alice', token_ref: 'old-gitea-token-id',
  };
  const onboarding = {
    fde_id: disabledUser.id,
    state: 'done',
    steps: {
      provision: { state: 'done' },
      materialize: { state: 'done' },
      'llm-binding': { state: 'done', models: TEST_LLM },
    },
    last_error: null,
    attempt: 3,
  };
  const offboarding = {
    fde_id: disabledUser.id, fde_name: 'alice', state: 'done',
    steps: { 'disable-user': { state: 'done' } }, last_error: null,
  };
  const { base, cookie, pool, close } = await startAdminServer({
    seed: {
      users: [ADMIN, disabledUser],
      gitAccounts: [gitAccount],
      onboardings: [onboarding],
      offboardings: [offboarding],
      apiTokens: [{ id: 'api-old', user_id: disabledUser.id }],
    },
  });
  pool.sessions.push({ id: 'ls-old-user', user_id: disabledUser.id, revoked_at: null });
  pool.pending.push({ id: 'lp-old-user', user_id: disabledUser.id });
  try {
    const response = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        login: 'alice-rehired', display_name: 'Alice Rehired', password: 'new-secret-1',
        email: 'alice-rehired@example.test', fde_name: 'alice',
        git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
      }),
    });
    const responseText = await response.text();
    assert.equal(response.status, 201, responseText);
    const body = JSON.parse(responseText);
    const reactivatedUser = pool.users.find((user) => user.id === disabledUser.id);
    assert.equal(body.reactivated, true);
    assert.equal(Object.hasOwn(body, 'previousTokenRef'), false);
    assert.equal(Object.hasOwn(body, 'previousGitHostId'), false);
    assert.equal(body.user.id, disabledUser.id, 'the permanent user row is reused');
    assert.equal(body.user.login, 'alice-rehired');
    assert.equal(body.user.status, 'active');
    assert.equal(body.user.totp_enabled, false);
    assert.deepEqual(body.onboarding, {
      state: 'pending', step: 'provision', error: null,
      llm_binding: { state: 'pending', error: null },
    });
    assert.equal(reactivatedUser.email, 'alice-rehired@example.test');
    assert.equal(reactivatedUser.display_name, 'Alice Rehired');
    assert.match(reactivatedUser.password_hash, /^scrypt\$/);
    assert.equal(reactivatedUser.totp_secret, null);
    assert.equal(reactivatedUser.last_totp_step, null);
    assert.equal(reactivatedUser.disabled_at, null);
    assert.equal(pool.sqlLog.some(({ sql }) => sql.includes('INSERT INTO users (login, email')), false);
    const update = pool.sqlLog.find(({ sql }) => sql.includes('UPDATE users') && sql.includes('SET login = $2'));
    assert.ok(update, 'reactivation updates users in place');
    assert.ok(pool.sqlLog.some(({ sql }) => sql.includes('DELETE FROM login_sessions WHERE user_id')));
    assert.ok(pool.sqlLog.some(({ sql }) => sql.includes('DELETE FROM login_pending WHERE user_id')));
    assert.ok(pool.sqlLog.some(({ sql }) => sql.includes('DELETE FROM api_tokens WHERE user_id')));
    assert.equal(pool.sessions.some((session) => session.user_id === disabledUser.id), false);
    assert.equal(pool.pending.some((pending) => pending.user_id === disabledUser.id), false);
    assert.equal(pool.apiTokens.some((token) => token.user_id === disabledUser.id), false);
    assert.equal(gitAccount.token_ref, null);
    assert.equal(gitAccount.remote_login, null);
    assert.equal(onboarding.state, 'pending');
    assert.deepEqual(onboarding.steps, {
      provision: { state: 'pending', previousTokenRef: 'old-gitea-token-id' },
      materialize: { state: 'pending' },
      'llm-binding': {
        state: 'pending',
        models: { ...TEST_LLM, embedding_model_id: null, vision_model_id: null },
      },
    });
    assert.equal(offboarding.state, 'done', 'offboarding history remains intact');
    assert.ok(pool.audit.some((entry) =>
      entry.action === 'admin.user_reactivated' && entry.target === 'alice-rehired'
        && JSON.parse(entry.details).reactivated === true));
  } finally {
    await close();
  }
});

// copilot 独立验收 B4：停用行重激活必须同类型才允许——`account_type` 建后不可变，而重激活 UPDATE
// 不写这列 ⇒ human 请求顶停用 service 行会重活出一个「登录闸按 account_type 拒登」的账号（用户懵）。
test('copilot B4：停用 service 行 + human 建号 ⇒ 409 account_type_immutable，绝不静默重激活', async () => {
  const disabledService = {
    ...FDE_USER,
    id: 'b0000000-0000-4000-8000-000000000051',
    login: 'svc-reviewer-old',
    email: 'svc-old@example.test',
    fde_name: 'svc-seat',
    status: 'disabled',
    disabled_at: new Date(),
    account_type: 'service',
  };
  const { base, cookie, pool, close } = await startAdminServer({ seed: { users: [ADMIN, disabledService] } });
  try {
    const res = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        login: 'human-new', display_name: 'New Human', password: 'secret-pass-9',
        email: 'human-new@example.test', fde_name: 'svc-seat', git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
      }),
    });
    assert.equal(res.status, 409, 'human 建号不得顶停用 service 行');
    const body = await res.json();
    assert.equal(body.error.code, 'account_type_immutable', '错误码沿用既有 account_type_immutable');
    assert.match(body.error.message, /service/);
    const row = pool.users.find((u) => u.fde_name === 'svc-seat');
    assert.equal(row.status, 'disabled', '被拒的建号不得把停用行重激活');
    assert.equal(row.login, 'svc-reviewer-old', '停用行一字不动');
    // 线上错误体只带按 locale 挑好的 message（#1031 pickMessage：en 不外露）；英文腿的自带性由
    // admin.js 抛出点的 `en:` 保证——这里改成扫源码钉住（与本文件既有 i18n 断言同法）。
    const adminSrc = fs.readFileSync(new URL('../src/admin.js', import.meta.url), 'utf8');
    const at = adminSrc.indexOf("'account_type_immutable', `fde_name ${seatName} 是一个停用的");
    assert.ok(at > 0, 'B4 的新护栏必须存在');
    assert.match(adminSrc.slice(at, at + 1200), /en: `fde_name \$\{seatName\} belongs to a retired/, '英文腿自带（#803）');
  } finally { await close(); }
});

test('copilot B4 对照组：停用 human 行 + human 建号 ⇒ 照旧重激活成功（account_type 不变仍是 human）', async () => {
  const disabledHuman = {
    ...FDE_USER,
    id: 'b0000000-0000-4000-8000-000000000052',
    login: 'alice-old',
    email: 'alice-old2@example.test',
    fde_name: 'alice-comeback',
    status: 'disabled',
    disabled_at: new Date(),
    account_type: 'human',
  };
  const { base, cookie, pool, close } = await startAdminServer({ seed: { users: [ADMIN, disabledHuman] } });
  try {
    const res = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        login: 'alice-new', display_name: 'Alice Back', password: 'secret-pass-9',
        email: 'alice-new@example.test', fde_name: 'alice-comeback', git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
      }),
    });
    assert.equal(res.status, 201, '同类型（human←停用 human 行）重激活是既有合法路径');
    const row = pool.users.find((u) => u.fde_name === 'alice-comeback');
    assert.equal(row.status, 'active');
    assert.equal(row.login, 'alice-new');
    assert.equal(row.account_type ?? 'human', 'human', '重激活不改 account_type（建后不可变）');
  } finally { await close(); }
});

test('admin 用户管理：显式启用 TOTP 时一次性下发种子与 URI，审计不含种子', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  try {
    const res = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        login: 'totp-bob', password: 'secret-pass-1', email: 'totp-bob@example.test',
        fde_name: 'totp-bob', git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM, totp_enabled: true,
      }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.user.totp_enabled, true);
    assert.match(body.totp_secret, /^[A-Z2-7]{32}$/, 'TOTP 种子仍为 20 字节 base32');
    assert.match(body.totp_uri, new RegExp(`secret=${body.totp_secret}`));
    assert.match(body.totp_uri, /issuer=erix-station-test/);
    assert.equal(pool.users.find((u) => u.login === 'totp-bob').totp_secret, body.totp_secret);
    assert.ok(!('totp_secret' in body.user), 'user 对象仍无敏感字段');
    const audit = pool.sqlLog.find(({ sql, params }) =>
      sql.includes('INSERT INTO audit_log') && params[1] === 'admin.user_created' && params[2] === 'totp-bob');
    assert.ok(audit, '用户创建仍写审计');
    assert.ok(!JSON.stringify(audit).includes(body.totp_secret), '审计不含 TOTP 种子');
  } finally {
    await close();
  }
});

test('admin 用户管理：disabled 同名重激活时，登录名被其他用户占用会返回字段冲突', async () => {
  const disabledUser = {
    ...FDE_USER, id: 'b0000000-0000-4000-8000-000000000022',
    login: 'alice-old', status: 'disabled',
  };
  const otherUser = {
    ...FDE_USER, id: 'b0000000-0000-4000-8000-000000000033',
    login: 'taken-login', fde_name: 'other-fde',
  };
  const { base, cookie, pool, close } = await startAdminServer({
    seed: { users: [ADMIN, disabledUser, otherUser] },
  });
  try {
    const response = await fetch(`${base}/api/admin/users`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        login: 'taken-login', password: 'new-secret-1', email: 'new@example.test',
        fde_name: 'alice', git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
      }),
    });
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.equal(body.error.code, 'login_conflict');
    assert.equal(body.error.details.field, 'login');
    assert.equal(disabledUser.status, 'disabled');
    assert.equal(pool.sqlLog.some(({ sql }) => sql.includes('UPDATE users') && sql.includes('SET login = $2')), false);
  } finally {
    await close();
  }
});

test('admin 用户管理：email / fde_name 必填校验与重复 login、email 冲突', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  try {
    const H = { cookie, 'content-type': 'application/json' };
    const fields = { email: 'carol@example.test', git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM };
    // 重复 login
    let res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ ...fields, login: 'alice', password: 'whatever-1', fde_name: 'carol' }),
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'login_conflict');
    // 缺 password
    res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ login: 'carol', password: 'whatever-1', fde_name: 'carol', git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.details.field, 'email');
    // 邮箱格式错误。
    res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ ...fields, email: 'not-an-email', login: 'carol', password: 'whatever-1', fde_name: 'carol' }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.details.field, 'email');
    // fde_name 缺失也拒绝。
    res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ ...fields, login: 'carol', password: 'whatever-1' }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.details.field, 'fde_name');
    // 非法 fde_name
    res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ ...fields, login: 'carol', password: 'whatever-1', fde_name: 'BAD_NAME' }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.details.field, 'fde_name');
    // 尾随连字符会被 DB CHECK 拒绝，必须在落库前返回 validation_failed
    res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ ...fields, login: 'dave', password: 'whatever-1', fde_name: 'abc-' }),
    });
    assert.equal(res.status, 400);
    const invalidFde = await res.json();
    assert.equal(invalidFde.error.code, 'validation_failed');
    assert.equal(invalidFde.error.details.field, 'fde_name');
    // fde_name 被占用
    res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ ...fields, login: 'carol', password: 'whatever-1', fde_name: 'alice' }),
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'fde_name_conflict');
    // email 冲突
    res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ ...fields, login: 'carol', password: 'whatever-1', fde_name: 'carol' }),
    });
    assert.equal(res.status, 201);
    res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ ...fields, login: 'carol-2', password: 'whatever-1', fde_name: 'carol-2' }),
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'email_conflict');
    pool.forceEmailConflict = true;
    res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({
        email: 'race@example.test', git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
        login: 'email-race', password: 'whatever-1', fde_name: 'email-race',
      }),
    });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'email_conflict');
    // #1011 反向断言：伪造旧约束名 `users_email_key`（无 detail）时不再被当 email 冲突。
    // 旧世界：createUser 靠 `constraint === 'users_email_key'` 会把它映成 409 email_conflict；
    // 0053 后唯一载体是 users_email_lower_ux，旧名既不命中名字判据也无 detail 子串可兜 ⇒ 不再当冲突。
    // （这不是自我实现：只有当映射确实锈在新索引名上、且旧名不再被点名时才会成立。）
    // #1011：login 侧同样要测到。真库 0053 后唯一载体是 `users_login_lower_ux`；
    // 预检没命中而 INSERT 撞索引时，必须落 409 `login_conflict`（不是 500）。
    pool.forceEmailConflict = false;
    pool.forceLoginConflict = true;
    res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({
        email: 'login-race@example.test', git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
        login: 'login-race', password: 'whatever-1', fde_name: 'login-race',
      }),
    });
    assert.equal(res.status, 409, '并发撞 login 索引必须 409');
    assert.equal((await res.json()).error.code, 'login_conflict', '必须映射成 login_conflict');
    pool.forceLoginConflict = false;
    pool.forceEmailConflict = false;
    pool.forceLegacyEmailConflict = true;
    res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({
        email: 'legacy@example.test', git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
        login: 'legacy-race', password: 'whatever-1', fde_name: 'legacy-race',
      }),
    });
    assert.notEqual(res.status, 409, '旧约束名不得再被映成 409 email_conflict');
    assert.notEqual((await res.json()).error.code, 'email_conflict', '旧约束名不再归为 email_conflict（应暴成未映射的 500）');
  } finally {
    await close();
  }
});

// #202 引入、#246 交付①改口径：FDE 名过长会让预览域名首标签（<fde>-p-<port>）超 DNS 单标签上限 63。
// 预算 = 63 − 固定段宽度；#240 时代端口恒 4 位 ⇒ 预算 56，#246 起端口在号池 22000–29999（5 位）
// ⇒ 固定段 8 字符 ⇒ **预算 55** ⇒ **56 字符从「能过关」变成「开户即 400」**（本单相对现状的行为变化）。
// 开户（POST /api/admin/users）必须当场 400 且文案可操作，而不是事后「预览打不开」（裸 23514）。
test('admin 用户管理：FDE 名超长（预览域名预算 55）开户即 400，≤55 正常建号（#202/#246）', async () => {
  const { base, cookie, close } = await startAdminServer();
  try {
    const H = { cookie, 'content-type': 'application/json' };
    const fields = { git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM, password: 'whatever-1', email: 'long@example.test' };
    // 56 字符：首标签 64 > 63 → 400（#246 前这条会放行，然后到 INSERT 被 0017 的 CHECK 炸成裸 23514）。
    let res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ ...fields, login: 'longname', fde_name: 'a'.repeat(56) }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, 'validation_failed');
    assert.equal(body.error.details.field, 'fde_name');
    assert.match(body.error.message, /FDE 名过长/);
    assert.match(body.error.message, /64 字符/);
    assert.match(body.error.message, /超过 DNS 上限 63/);
    assert.match(body.error.message, /缩短到 55 以内/);
    // 55 字符（预算内，首标签恰 63）→ 正常建号 201。
    res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ ...fields, login: 'maxname', email: 'max@example.test', fde_name: 'b'.repeat(55) }),
    });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).user.fde_name, 'b'.repeat(55));
  } finally {
    await close();
  }
});

test('admin 用户管理：开户重试只重排 failed，running 返回 409，未知用户返回 404', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  try {
    const H = { cookie, 'content-type': 'application/json' };
    pool.onboardings.push({
      fde_id: FDE_USER.id, state: 'failed',
      steps: { provision: { state: 'failed', error: 'docker unavailable' }, materialize: { state: 'pending' } },
      last_error: 'docker unavailable', attempt: 1,
    });
    let response = await fetch(`${base}/api/admin/users/${FDE_USER.id}/onboard/retry`, { method: 'POST', headers: H });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).onboarding, { state: 'pending', step: 'provision', error: null, retried: true });
    assert.equal(pool.onboardings[0].steps.provision.state, 'pending');

    pool.onboardings[0].state = 'running';
    response = await fetch(`${base}/api/admin/users/${FDE_USER.id}/onboard/retry`, { method: 'POST', headers: H });
    assert.equal(response.status, 409);

    response = await fetch(`${base}/api/admin/users/c0000000-0000-4000-8000-000000000099/onboard/retry`, {
      method: 'POST', headers: H,
    });
    assert.equal(response.status, 404);
  } finally {
    await close();
  }
});

// 必修1（三轮 fail-closed）：只有真的重排（UPDATE → state='pending'）才记重试审计；no-op（返回原状态、无 UPDATE）不记账。
test('必修1 三轮：onboarding 重试真重排(→pending)记一条 admin.onboarding_retried，no-op(→done)不记账', async () => {
  // 真重排：failed → UPDATE state='pending' ⇒ 记一笔。
  const t = await startAdminServer();
  try {
    const H = { cookie: t.cookie, 'content-type': 'application/json' };
    t.pool.onboardings.push({
      fde_id: FDE_USER.id, state: 'failed',
      steps: { provision: { state: 'failed', error: 'docker unavailable' }, materialize: { state: 'pending' } },
      last_error: 'docker unavailable', attempt: 1,
    });
    const res = await fetch(`${t.base}/api/admin/users/${FDE_USER.id}/onboard/retry`, { method: 'POST', headers: H });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).onboarding.state, 'pending');
    const retried = t.pool.audit.filter((e) => e.action === 'admin.onboarding_retried');
    assert.equal(retried.length, 1, `真重排应写一条 admin.onboarding_retried，实际 ${retried.length}`);
  } finally {
    await t.close();
  }

  // no-op：done（非 failed、无 llm-binding 失败）⇒ retryOnboarding 原样返回 done、没有 UPDATE ⇒ 不记账。
  const t2 = await startAdminServer();
  try {
    const H = { cookie: t2.cookie, 'content-type': 'application/json' };
    t2.pool.onboardings.push({
      fde_id: FDE_USER.id, state: 'done',
      steps: { provision: { state: 'done' }, materialize: { state: 'done' } },
      last_error: null, attempt: 1,
    });
    const res = await fetch(`${t2.base}/api/admin/users/${FDE_USER.id}/onboard/retry`, { method: 'POST', headers: H });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).onboarding.state, 'done', 'no-op 原样返回 done');
    assert.equal(t2.pool.audit.filter((e) => e.action === 'admin.onboarding_retried').length, 0,
      'no-op 不是变更 ⇒ 不写审计');
  } finally {
    await t2.close();
  }
});

test('必修1 三轮：offboarding 重试 no-op（非 failed → 原状态）不记 admin.offboarding_retried', async () => {
  const { base, cookie, pool, close } = await startAdminServer({
    seed: {
      offboardings: [{
        fde_id: FDE_USER.id, fde_name: FDE_USER.fde_name, state: 'done',
        steps: { 'stop-container': { state: 'done' } }, last_error: null, workspace_purge_after: null,
      }],
    },
  });
  try {
    const res = await fetch(`${base}/api/admin/users/${FDE_USER.id}/offboarding/retry`, { method: 'POST', headers: { cookie } });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).offboarding.state, 'done', 'no-op 原样返回原状态');
    assert.equal(pool.audit.filter((e) => e.action === 'admin.offboarding_retried').length, 0,
      'offboarding no-op 不是变更 ⇒ 不写审计');
  } finally {
    await close();
  }
});

// 四轮必修1：`state === 'pending'` 不能证明真的 UPDATE 了——判据改用数据层显式返回的 `retried` 布尔。
test('四轮必修1：onboarding 重试原状态就是 pending（no-op，retried:false）不记账', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  try {
    pool.onboardings.push({
      fde_id: FDE_USER.id, state: 'pending',
      steps: { provision: { state: 'pending' }, materialize: { state: 'pending' } },
      last_error: null, attempt: 0,
    });
    const res = await fetch(`${base}/api/admin/users/${FDE_USER.id}/onboard/retry`, { method: 'POST', headers: { cookie } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.onboarding.state, 'pending', '返回原状态 pending（根本没有 UPDATE）');
    assert.equal(body.onboarding.retried, false, '数据层明确报告：没有重排');
    assert.equal(pool.audit.filter((e) => e.action === 'admin.onboarding_retried').length, 0,
      '原状态就是 pending ⇒ state==="pending" 不能证明 UPDATE ⇒ 不得记账');
  } finally {
    await close();
  }
});

test('四轮必修1：onboarding 重试 done+llm-binding 失败（真 UPDATE，retried:true）记一条', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  try {
    pool.onboardings.push({
      fde_id: FDE_USER.id, state: 'done',
      steps: {
        provision: { state: 'done' }, materialize: { state: 'done' },
        'llm-binding': { state: 'failed', error: 'LLM binding setup failed; check LiteLLM' },
      },
      last_error: null, attempt: 1,
    });
    const res = await fetch(`${base}/api/admin/users/${FDE_USER.id}/onboard/retry`, { method: 'POST', headers: { cookie } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.onboarding.state, 'pending');
    assert.equal(body.onboarding.retried, true, 'done 上 llm-binding 失败也会真执行 UPDATE ⇒ retried:true');
    assert.equal(pool.audit.filter((e) => e.action === 'admin.onboarding_retried').length, 1,
      '真重排 ⇒ 记一条 admin.onboarding_retried');
  } finally {
    await close();
  }
});

test('四轮必修1：offboarding 重试原状态就是 pending（no-op，retried:false）不记账', async () => {
  const { base, cookie, pool, close } = await startAdminServer({
    seed: {
      offboardings: [{
        fde_id: FDE_USER.id, fde_name: FDE_USER.fde_name, state: 'pending',
        steps: { 'stop-container': { state: 'pending' } }, last_error: null, workspace_purge_after: null,
      }],
    },
  });
  try {
    const res = await fetch(`${base}/api/admin/users/${FDE_USER.id}/offboarding/retry`, { method: 'POST', headers: { cookie } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.offboarding.state, 'pending', '返回原状态 pending（根本没有 UPDATE）');
    assert.equal(body.offboarding.retried, false, '数据层明确报告：没有重排');
    assert.equal(pool.audit.filter((e) => e.action === 'admin.offboarding_retried').length, 0,
      '原状态就是 pending ⇒ 不能证明 UPDATE ⇒ 不得记账');
  } finally {
    await close();
  }
});

test('四轮必修1：offboarding 重试 failed→真重排（retried:true）记一条 admin.offboarding_retried', async () => {
  const { base, cookie, pool, close } = await startAdminServer({
    seed: {
      offboardings: [{
        fde_id: FDE_USER.id, fde_name: FDE_USER.fde_name, state: 'failed',
        steps: { 'stop-container': { state: 'failed', error: 'docker unavailable' } },
        last_error: 'docker unavailable', workspace_purge_after: null,
      }],
    },
  });
  try {
    const res = await fetch(`${base}/api/admin/users/${FDE_USER.id}/offboarding/retry`, { method: 'POST', headers: { cookie } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.offboarding.state, 'pending');
    assert.equal(body.offboarding.retried, true);
    assert.equal(pool.audit.filter((e) => e.action === 'admin.offboarding_retried').length, 1,
      '真重排 ⇒ 记一条 admin.offboarding_retried');
  } finally {
    await close();
  }
});

test('admin 用户管理：PATCH 更新资料并在禁用时吊销会话；重新启用清空 disabled_at', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  pool.sessions.push(
    { id: 'ls-alice-active', user_id: FDE_USER.id, created_at: new Date(), revoked_at: null },
    { id: 'ls-alice-revoked', user_id: FDE_USER.id, created_at: new Date(), revoked_at: new Date(0) },
  );
  try {
    const res = await fetch(`${base}/api/admin/users/${FDE_USER.id}`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ display_name: ' Alice Demo ', role: 'admin', fde_name: 'alice-new', status: 'disabled' }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(
      { display_name: body.user.display_name, role: body.user.role, fde_name: body.user.fde_name, status: body.user.status },
      { display_name: 'Alice Demo', role: 'admin', fde_name: 'alice-new', status: 'disabled' },
    );
    assert.ok(pool.users.find((user) => user.id === FDE_USER.id).disabled_at instanceof Date);
    assert.ok(pool.sessions.find((session) => session.id === 'ls-alice-active').revoked_at);
    assert.equal(pool.sessions.find((session) => session.id === 'ls-alice-revoked').revoked_at.getTime(), 0);
    assert.ok(pool.sqlLog.some(({ sql }) => sql.includes('UPDATE login_sessions SET revoked_at = now()')));

    const enabled = await fetch(`${base}/api/admin/users/${FDE_USER.id}`, {
      method: 'PATCH',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    assert.equal(enabled.status, 200);
    assert.equal((await enabled.json()).user.status, 'active');
    assert.equal(pool.users.find((user) => user.id === FDE_USER.id).disabled_at, null);
  } finally {
    await close();
  }
});

test('admin 用户管理：PATCH 至少一个字段且拒绝不可改 login、非法字段与重复 fde_name', async () => {
  const { base, cookie, close } = await startAdminServer();
  try {
    const patch = (id, body) => fetch(`${base}/api/admin/users/${id}`, {
      method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    for (const body of [{}, { login: 'alice-2' }, { role: 'owner' }, { status: 'pending' }, { fde_name: 'BAD_NAME' }]) {
      const res = await patch(FDE_USER.id, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal((await res.json()).error.code, 'validation_failed');
    }
    let res = await patch(ADMIN.id, { fde_name: 'alice' });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'fde_name_conflict');

    res = await fetch(`${base}/api/admin/users/not-a-uuid`, { headers: { cookie } });
    assert.equal(res.status, 400);
    res = await patch('c0000000-0000-4000-8000-000000000003', { role: 'admin' });
    assert.equal(res.status, 404);
  } finally {
    await close();
  }
});

test('admin 用户管理：DELETE 自停用冲突；有资源时入队，无资源时立即禁用但保留用户行', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  pool.sessions.push({ id: 'ls-alice-delete', user_id: FDE_USER.id, created_at: new Date(), revoked_at: null });
  pool.pending.push({ id: 'pending-alice', user_id: FDE_USER.id });
  try {
    let res = await fetch(`${base}/api/admin/users/${ADMIN.id}`, { method: 'DELETE', headers: { cookie } });
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, 'self_delete');

    const withContainer = await startAdminServer({ seed: { containers: [{ user_id: FDE_USER.id, status: 'running' }] } });
    try {
      const userSession = {
        id: 'ls-fde-delete', user_id: FDE_USER.id, token_hash: auth.hashToken('fde-delete-token'),
        created_at: new Date(), expires_at: new Date(Date.now() + 86_400_000),
        last_seen_at: new Date(), revoked_at: null,
      };
      withContainer.pool.sessions.push(userSession);
      res = await fetch(`${withContainer.base}/api/admin/users/${FDE_USER.id}`, {
        method: 'DELETE', headers: { cookie: withContainer.cookie },
      });
      assert.equal(res.status, 202);
      assert.equal((await res.json()).offboarding.state, 'pending');
      assert.equal(withContainer.pool.users.find((user) => user.id === FDE_USER.id).status, 'disabled');
      assert.equal(withContainer.pool.sessions.some((session) => session.id === userSession.id), false);
      assert.equal(withContainer.pool.offboardings[0].fde_name, FDE_USER.fde_name);
    } finally {
      await withContainer.close();
    }
    const withRun = await startAdminServer({
      seed: { chatSessions: [{ id: 's1', user_id: FDE_USER.id }], runs: [{ id: 'r1', session_id: 's1', status: 'cancelling' }] },
    });
    try {
      res = await fetch(`${withRun.base}/api/admin/users/${FDE_USER.id}`, {
        method: 'DELETE', headers: { cookie: withRun.cookie },
      });
      assert.equal(res.status, 202);
      assert.equal(withRun.pool.users.find((user) => user.id === FDE_USER.id).status, 'disabled');
    } finally {
      await withRun.close();
    }

    res = await fetch(`${base}/api/admin/users/${FDE_USER.id}`, { method: 'DELETE', headers: { cookie } });
    assert.equal(res.status, 204);
    assert.equal(pool.users.some((user) => user.id === FDE_USER.id), true);
    assert.equal(pool.users.find((user) => user.id === FDE_USER.id).status, 'disabled');
    assert.equal(pool.sessions.some((session) => session.user_id === FDE_USER.id), false);
    assert.equal(pool.pending.some((pending) => pending.user_id === FDE_USER.id), false);

    res = await fetch(`${base}/api/admin/users/c0000000-0000-4000-8000-000000000003`, {
      method: 'DELETE', headers: { cookie },
    });
    assert.equal(res.status, 404);
  } finally {
    await close();
  }
});

test('admin 用户管理：offboarding 失败任务可重试且不可重新启用或改 FDE 名称', async () => {
  const steps = {
    'disable-user': { state: 'done' },
    'stop-container': { state: 'failed', error: 'Docker unavailable' },
    'revoke-runner-token': { state: 'pending' },
    'revoke-llm-key': { state: 'pending' },
    'delete-git-credential': { state: 'pending' },
    'revoke-git-account-access': { state: 'pending' },
    'release-network-routes': { state: 'pending' },
    'schedule-workspace-purge': { state: 'pending' },
  };
  const { base, cookie, pool, close } = await startAdminServer({
    seed: {
      offboardings: [{
        fde_id: FDE_USER.id, fde_name: FDE_USER.fde_name, state: 'failed', steps,
        last_error: 'Docker unavailable', workspace_purge_after: null,
      }],
    },
  });
  try {
    let response = await fetch(`${base}/api/admin/users/${FDE_USER.id}/offboarding/retry`, {
      method: 'POST', headers: { cookie },
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).offboarding.state, 'pending');
    assert.equal(pool.offboardings[0].steps['stop-container'].state, 'pending');
    assert.equal(pool.offboardings[0].last_error, null);

    response = await fetch(`${base}/api/admin/users/${FDE_USER.id}`, {
      method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ display_name: 'Alice 2', fde_name: FDE_USER.fde_name }),
    });
    assert.equal(response.status, 200, 'unchanged FDE name must not block unrelated profile edits');

    response = await fetch(`${base}/api/admin/users/${FDE_USER.id}`, {
      method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'active' }),
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, 'user_offboarding');

    response = await fetch(`${base}/api/admin/users/${FDE_USER.id}`, {
      method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ fde_name: 'alice-renamed' }),
    });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, 'user_offboarding');
  } finally {
    await close();
  }
});

function makeDeleteUserPool(fdeName) {
  const calls = [];
  const user = { id: FDE_USER.id, login: FDE_USER.login, fde_name: fdeName, role: 'fde', status: 'active' };
  const client = {
    async query(sql, params = []) {
      calls.push(sql);
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      if (sql.includes('SELECT u.id, u.login, u.fde_name, u.role_id, r.is_admin') || sql.includes('SELECT id, login, fde_name, role, status FROM users WHERE id = $1 FOR UPDATE')) {
        return { rows: [{ ...user, role_id: 'role-fde', role_name: 'fde', is_admin: false }] };
      }
      if (sql.includes('AS has_resources')) return { rows: [{ has_resources: false }] };
      if (sql.includes('DELETE FROM login_sessions') || sql.includes('DELETE FROM login_pending')) return { rows: [] };
      if (sql.includes('DELETE FROM api_tokens') || sql.includes('DELETE FROM preview_grants')
        || sql.includes('UPDATE preview_grants')) return { rows: [] };
      if (sql.includes("UPDATE users SET status = 'disabled'")) {
        user.status = 'disabled';
        return { rows: [] };
      }
      // #986 片 A4 四轮评审必修3：审计已挪进事务内（COMMIT 前）走 client，不再是 COMMIT 后的 pool 吞错写。
      if (sql.includes('INSERT INTO audit_log')) return { rows: [] };
      throw new Error(`Unexpected transaction query: ${sql}`);
    },
    release() {},
  };
  return {
    calls,
    user,
    pool: {
      async connect() { return client; },
      async query(sql) {
        calls.push(sql);
        if (sql.includes('INSERT INTO audit_log')) return { rows: [] };
        throw new Error(`Unexpected pool query: ${sql}`);
      },
    },
  };
}

test('deleteUser：只按配置的用户空间根判断 workspace，禁用后保留用户行', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'station-delete-user-'));
  const home = path.join(root, 'alice', 'home');
  fs.mkdirSync(home, { recursive: true });
  const credentialPath = path.join(home, '.git-credentials');
  fs.writeFileSync(credentialPath, 'https://alice:secret@github.com\n', { mode: 0o640 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { pool, calls, user } = makeDeleteUserPool('alice');

  assert.deepEqual(await deleteUser(pool, {
    actorId: ADMIN.id,
    userId: FDE_USER.id,
    config: { userSpaceRoot: path.join(root, 'configured-users') },
    log: { warn() {} },
  }), { ok: true });
  assert.ok(calls.some((sql) => sql.includes("UPDATE users SET status = 'disabled'")));
  assert.equal(user.status, 'disabled');
  assert.equal(calls.some((sql) => sql.includes('DELETE FROM users')), false);
  assert.equal(fs.existsSync(credentialPath), true, '路径不在配置的用户空间根内时不得触碰');
});

test('deleteUser：用户空间已不存在时凭据清理按幂等成功处理', async () => {
  const missingRoot = path.join(os.tmpdir(), `station-delete-missing-${Date.now()}-${Math.random()}`);
  const { pool } = makeDeleteUserPool('alice');
  const warnings = [];
  assert.deepEqual(await deleteUser(pool, {
    actorId: ADMIN.id,
    userId: FDE_USER.id,
    config: { userSpaceRoot: missingRoot },
    log: { warn: (message) => warnings.push(message) },
  }), { ok: true });
  // 应用货架片 10：停用后的 projects_ro 收敛需要真库的 users/reports 查询，这个窄 fake 池会对其意外 SQL
  // 抛错（→ reconcile 降级告警）。本用例的契约仍是「凭据清理幂等、不围未存在的路径报警」：
  // 只容忍**这一条** reconcile 提交后兑底降级告警（PR #1396 评审：不得泛过滤 'projects_ro'，
  // 否则 revoke 内部其它告警（拷贝删除失败等）会被一起滤掉、掩盖真失败；B1 停用路径的正向钉死
  // 在 projects-ro-wiring.test.js，那里断言无降级告警 + 四步序完整）。
  assert.deepEqual(warnings.filter((w) => !/^\[admin\] projects_ro reconcile after user disable failed/.test(w)), [],
    'workspace 根目录或凭据已不存在时按幂等清理成功处理');
});

test('deleteUser（#986 片 A4 四轮评审必修3）：审计 INSERT 抛 ⇒ deleteUser 抛错、用户 status 仍是 active（审计已挪进事务内、COMMIT 前，失败即整笔回滚）', async () => {
  const calls = [];
  const auditError = Object.assign(new Error('audit insert failed'), { code: '25P02' });
  // 事务语义模拟：pending 写只在 COMMIT 时落地、ROLLBACK 丢弃 ⇒ 忠实复现「审计失败 ⇒ 停用一并撤销」。
  let pendingStatus = 'active';
  let userStatus = 'active';
  const client = {
    async query(sql) {
      calls.push({ executor: 'client', sql });
      if (sql === 'BEGIN') return { rows: [] };
      if (sql.includes('SELECT u.id, u.login, u.fde_name, u.role_id, r.is_admin') || sql.includes('SELECT id, login, fde_name, role, status FROM users WHERE id = $1 FOR UPDATE')) {
        return { rows: [{ id: 'deleted-user', login: 'alice', fde_name: null, role_id: 'role-fde', role_name: 'fde', is_admin: false, status: 'active' }] };
      }
      if (sql.includes('AS has_resources')) return { rows: [{ has_resources: false }] };
      if (sql.includes("UPDATE users SET status = 'disabled'")) { pendingStatus = 'disabled'; return { rows: [] }; }
      // 审计已在事务内（writeAuditOrThrow），直接抛 ⇒ 事务进 aborted 态。
      if (sql.includes('INSERT INTO audit_log')) throw auditError;
      if (sql === 'COMMIT') { userStatus = pendingStatus; return { rows: [] }; }
      if (sql === 'ROLLBACK') { pendingStatus = userStatus; return { rows: [] }; }
      if (sql.includes('DELETE FROM login_sessions') || sql.includes('DELETE FROM login_pending')
        || sql.includes('DELETE FROM api_tokens') || sql.includes('UPDATE preview_grants')) {
        return { rows: [] };
      }
      throw new Error(`Unexpected transaction query: ${sql}`);
    },
    release() {
      calls.push({ executor: 'client', sql: 'RELEASE' });
    },
  };
  const pool = {
    async connect() {
      return client;
    },
    async query(sql, params) {
      calls.push({ executor: 'pool', sql, params });
      throw new Error(`Unexpected pool query: ${sql}`);
    },
  };

  await assert.rejects(
    () => deleteUser(pool, { actorId: 'missing-admin', userId: 'deleted-user' }),
    (err) => err === auditError || err?.code === '25P02',
    '审计 INSERT 抛 ⇒ deleteUser 必须把错向上抛（不再吞错）',
  );
  assert.equal(userStatus, 'active', '审计失败 ⇒ 整笔回滚 ⇒ 用户仍是 active，不留「已停用而账没记」');
  // 顺序断言：审计 INSERT 走事务内 client，且在 ROLLBACK、RELEASE 之前，COMMIT 根本不出现。
  const auditIndex = calls.findIndex((c) => c.executor === 'client' && c.sql.includes('INSERT INTO audit_log'));
  const commitIndex = calls.findIndex((c) => c.executor === 'client' && c.sql === 'COMMIT');
  const rollbackIndex = calls.findIndex((c) => c.executor === 'client' && c.sql === 'ROLLBACK');
  const releaseIndex = calls.findIndex((c) => c.executor === 'client' && c.sql === 'RELEASE');
  assert.ok(auditIndex >= 0, '审计必须走事务内 client（writeAuditOrThrow），不是 COMMIT 后的 pool');
  assert.ok(commitIndex === -1, '审计抛后不得 COMMIT');
  assert.ok(rollbackIndex >= 0 && auditIndex < rollbackIndex, '审计抛 ⇒ 必须 ROLLBACK（整笔回滚）');
  assert.ok(releaseIndex >= 0 && rollbackIndex < releaseIndex, 'finally 必须 release');
  assert.equal(calls.some((c) => c.executor === 'pool' && c.sql.includes('INSERT INTO audit_log')), false,
    '不得再出现 COMMIT 后用 pool 吞错写的审计（变异①回退成 recordAdminAudit 则此处变红）');
});

test('admin 用户管理：重置口令校验长度、更新 scrypt hash 并吊销会话', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  const user = pool.users.find((row) => row.id === FDE_USER.id);
  user.password_hash = 'scrypt$old';
  pool.sessions.push(
    { id: 'ls-alice-password', user_id: user.id, created_at: new Date(), revoked_at: null },
    { id: 'ls-alice-password-old', user_id: user.id, created_at: new Date(), revoked_at: new Date(0) },
  );
  try {
    let res = await fetch(`${base}/api/admin/users/${user.id}/reset-password`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ password: '' }),
    });
    assert.equal(res.status, 400);
    res = await fetch(`${base}/api/admin/users/${user.id}/reset-password`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'x'.repeat(257) }),
    });
    assert.equal(res.status, 400);

    res = await fetch(`${base}/api/admin/users/${user.id}/reset-password`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'new-secret-1' }),
    });
    assert.equal(res.status, 200);
    const response = await res.text();
    assert.equal(response, '{"ok":true}');
    assert.ok(user.password_hash.startsWith('scrypt$'));
    assert.notEqual(user.password_hash, 'new-secret-1');
    assert.ok(pool.sessions.find((session) => session.id === 'ls-alice-password').revoked_at);
    assert.equal(pool.sessions.find((session) => session.id === 'ls-alice-password-old').revoked_at.getTime(), 0);
    assert.ok(pool.sqlLog.some(({ sql }) => sql.includes('UPDATE login_sessions SET revoked_at = now()')));

    res = await fetch(`${base}/api/admin/users/c0000000-0000-4000-8000-000000000003/reset-password`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ password: 'new-secret-1' }),
    });
    assert.equal(res.status, 404);
  } finally {
    await close();
  }
});

test('admin 用户管理：重置 TOTP 清空重放步并吊销会话，绝不回显种子', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  const user = pool.users.find((row) => row.id === FDE_USER.id);
  user.totp_secret = 'JBSWY3DPEHPK3PXP';
  user.last_totp_step = 1234;
  pool.sessions.push({ id: 'ls-alice-totp', user_id: user.id, created_at: new Date(), revoked_at: null });
  try {
    const res = await fetch(`${base}/api/admin/users/${user.id}/totp-reset`, { method: 'POST', headers: { cookie } });
    assert.equal(res.status, 200);
    const raw = await res.text();
    assert.equal(raw, '{"ok":true}');
    assert.equal(raw.includes('JBSWY3DPEHPK3PXP'), false);
    assert.equal(user.totp_secret, null);
    assert.equal(user.last_totp_step, null);
    assert.ok(pool.sessions.find((session) => session.id === 'ls-alice-totp').revoked_at);

    const missing = await fetch(`${base}/api/admin/users/c0000000-0000-4000-8000-000000000003/totp-reset`, {
      method: 'POST', headers: { cookie },
    });
    assert.equal(missing.status, 404);
  } finally {
    await close();
  }
});

test('admin 用户管理：补绑/重绑 TOTP 只响应一次下发种子，清重放步、吊销会话并审计', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  const user = pool.users.find((row) => row.id === FDE_USER.id);
  user.totp_secret = 'PREVIOUS_TEST_TOTP_SEED';
  user.last_totp_step = 1234;
  pool.sessions.push(
    { id: 'ls-alice-enroll', user_id: user.id, created_at: new Date(), revoked_at: null },
    { id: 'ls-alice-enroll-old', user_id: user.id, created_at: new Date(), revoked_at: new Date(0) },
  );
  try {
    const res = await fetch(`${base}/api/admin/users/${user.id}/totp-enroll`, {
      method: 'POST', headers: { cookie },
    });
    assert.equal(res.status, 200);
    const raw = await res.text();
    const body = JSON.parse(raw);
    assert.match(body.totp_secret, /^[A-Z2-7]{32}$/, '新种子为 20 字节 base32');
    assert.notEqual(body.totp_secret, 'PREVIOUS_TEST_TOTP_SEED');
    assert.match(body.totp_uri, new RegExp(`secret=${body.totp_secret}`));
    assert.match(body.totp_uri, /issuer=erix-station-test/);
    assert.equal(body.user.login, 'alice');
    assert.equal(body.user.totp_enabled, true);
    assert.ok(!('totp_secret' in body.user) && !('password_hash' in body.user));
    assert.equal(user.totp_secret, body.totp_secret);
    assert.equal(user.last_totp_step, null);
    assert.ok(pool.sessions.find((session) => session.id === 'ls-alice-enroll').revoked_at);
    assert.equal(pool.sessions.find((session) => session.id === 'ls-alice-enroll-old').revoked_at.getTime(), 0);
    const enrollAudit = pool.audit.find((event) => event.action === 'admin.user_totp_enroll');
    assert.deepEqual(enrollAudit, {
      actor_id: ADMIN.id, action: 'admin.user_totp_enroll', target: 'alice', details: '{}',
    });
    assert.ok(pool.sqlLog.some(({ sql }) => sql.includes('UPDATE login_sessions SET revoked_at = now()')));

    const list = await (await fetch(`${base}/api/admin/users`, { headers: { cookie } })).text();
    assert.ok(!list.includes(body.totp_secret), '后续列表不再回显种子');
    assert.ok(!list.includes(body.totp_uri), '后续列表不再回显 otpauth URI');

    const missing = await fetch(`${base}/api/admin/users/c0000000-0000-4000-8000-000000000003/totp-enroll`, {
      method: 'POST', headers: { cookie },
    });
    assert.equal(missing.status, 404);
  } finally {
    await close();
  }
});

test('admin 用户管理 + provision + llm：非 admin 一律 403，无 cookie 401', async () => {
  const { base, pool, cookie, close } = await startAdminServer();
  try {
    const cookieName = cookie.split('=')[0];
    pool.sessions.push({
      id: 'ls-fde', user_id: FDE_USER.id, token_hash: auth.hashToken('tok-fde-b2'),
      created_at: new Date(), expires_at: new Date(Date.now() + 86_400_000), last_seen_at: new Date(), revoked_at: null,
    });
    const endpoints = [
      ['GET', '/api/admin/users'],
      ['POST', '/api/admin/users', '{}'],
      ['PATCH', `/api/admin/users/${FDE_USER.id}`, '{}'],
      ['DELETE', `/api/admin/users/${FDE_USER.id}`],
      ['POST', `/api/admin/users/${FDE_USER.id}/reset-password`, '{}'],
      ['POST', `/api/admin/users/${FDE_USER.id}/totp-reset`],
      ['POST', `/api/admin/users/${FDE_USER.id}/totp-enroll`],
      ['POST', '/api/admin/fdes/alice/provision', '{}'],
      ['GET', '/api/admin/fdes/alice/llm'],
    ];
    for (const [method, p, body] of endpoints) {
      const anon = await fetch(`${base}${p}`, { method, headers: { 'content-type': 'application/json' }, body });
      assert.equal(anon.status, 401, `${method} ${p} 无 cookie → 401`);
      const fde = await fetch(`${base}${p}`, {
        method, headers: { 'content-type': 'application/json', cookie: `${cookieName}=tok-fde-b2` }, body,
      });
      assert.equal(fde.status, 403, `${method} ${p} fde role → 403`);
      assert.equal((await fde.json()).error.code, 'forbidden');
    }
  } finally {
    await close();
  }
});

test('admin provision：未知 fde → 500 provision_failed（对账循环后台兜底，错误信息回显）', async () => {
  const { base, cookie, close } = await startAdminServer();
  try {
    const invalid = await fetch(`${base}/api/admin/fdes/abc-/provision`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(invalid.status, 400);
    const invalidBody = await invalid.json();
    assert.equal(invalidBody.error.code, 'validation_failed');
    assert.equal(invalidBody.error.details.field, 'fde_name');

    const res = await fetch(`${base}/api/admin/fdes/ghost/provision`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}',
    });
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.error.code, 'provision_failed');
    assert.match(body.error.message, /no active user with fde_name=ghost/);
  } finally {
    await close();
  }
});

test('GET llm 响应附加 active_run：有 queued/running/cancelling run → true，否则 false', async () => {
  const llm = {
    binding: { fde_id: FDE_USER.id, state: 'active', gateway: 'litellm', api_key: 'sk-test-1234', provider_id: 'p1', main_model_id: 'm1', main_model_name: 'deepseek-flash', embedding_model_id: null, vision_model_id: null },
    provider: { id: 'p1', name: 'openai', base_url: 'https://api.openai.com/v1' },
    models: [{ id: 'm1', provider_id: 'p1', model_id: 'gpt-4o', name: 'GPT-4o', type: 'text' }],
  };
  // 无活跃 run
  const a = await startAdminServer({ seed: { llm, chatSessions: [{ id: 's1', user_id: FDE_USER.id }], runs: [{ id: 'r1', session_id: 's1', status: 'finished' }] } });
  try {
    const res = await fetch(`${a.base}/api/admin/fdes/alice/llm`, { headers: { cookie: a.cookie } });
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal(body.active_run, false);
    assert.equal(body.config.main.model_id, 'm1');
    assert.equal(body.config.main.name, 'deepseek-flash');
    assert.equal(body.config.api_key, 'sk-...1234', 'key 只给掩码');
  } finally {
    await a.close();
  }
  // 有 running run → true
  const b = await startAdminServer({ seed: { llm, chatSessions: [{ id: 's1', user_id: FDE_USER.id }], runs: [{ id: 'r1', session_id: 's1', status: 'running' }] } });
  try {
    const res = await fetch(`${b.base}/api/admin/fdes/alice/llm`, { headers: { cookie: b.cookie } });
    const body = await res.json();
    assert.equal(body.active_run, true);
  } finally {
    await b.close();
  }
  // 无配置 → config null，active_run false
  const c = await startAdminServer();
  try {
    const res = await fetch(`${c.base}/api/admin/fdes/alice/llm`, { headers: { cookie: c.cookie } });
    const body = await res.json();
    assert.equal(body.config, null);
    assert.equal(body.active_run, false);
  } finally {
    await c.close();
  }
});

test('GET /admin 兼容跳转（P4）：一律 302 /#/admin；POST → 405；认证/角色交给前端路由守卫', async () => {
  const { base, cookie, close } = await startAdminServer();
  try {
    // 未登录 / 已登录 / admin：后端一律 302 到 SPA hash 路由（认证与角色判断由前端守卫承担）。
    for (const headers of [{}, { cookie }]) {
      const res = await fetch(`${base}/admin`, { redirect: 'manual', headers });
      assert.equal(res.status, 302);
      assert.equal(res.headers.get('location'), '/#/admin');
    }
    const head = await fetch(`${base}/admin`, { method: 'HEAD', redirect: 'manual' });
    assert.equal(head.status, 302);
    assert.equal(head.headers.get('location'), '/#/admin');
    // POST 非幂等方法维持 405（不 302，避免改写非幂等请求语义——http.js /admin 注释）。
    const post = await fetch(`${base}/admin`, { method: 'POST', redirect: 'manual' });
    assert.equal(post.status, 405);
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 2026-11-06：email 进 DTO + 可编辑。
// 此前 `listUsers` 不 SELECT 它、`updateUser` 的白名单也没有它 ⇒ 管理台**既看不到也改不了**邮箱，
// 而 #449 的邮箱验证码通道吃这一列（`admin` / `<fde_name>` 至今没有邮箱，开 smtp 就会被 409 锁在门外）。
// 判据走**真 HTTP 端点**（不是直接调 admin.js）：DTO 形状与 PATCH 校验都是端点契约的一部分。
// ---------------------------------------------------------------------------
test('email：列表 DTO 带它、PATCH 可改可清、格式错 400、与他人重复 409', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  const H = { cookie, 'content-type': 'application/json' };
  try {
    const created = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({
        login: 'emailprobe', display_name: 'Email Probe', password: 'ProbePassw0rd!',
        email: 'probe@example.test', fde_name: 'emailprobe',
        git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
      }),
    });
    assert.equal(created.status, 201, `创建必须成功（否则后面全是空断言）：${created.status}`);
    const createdUser = (await created.json()).user;
    assert.equal(createdUser.email, 'probe@example.test', '创建响应就要带 email');
    for (const key of ['password_hash', 'totp_secret']) {
      assert.equal(Object.hasOwn(createdUser, key), false, `${key} 不许进 DTO`);
    }

    const list = await (await fetch(`${base}/api/admin/users`, { headers: H })).json();
    const row = list.items.find((u) => u.login === 'emailprobe');
    assert.ok(row, '列表里必须有它');
    assert.equal(row.email, 'probe@example.test', '**列表 DTO 必须带 email**（这条是本次修复的主判据）');

    // ① 改
    const patched = await fetch(`${base}/api/admin/users/${createdUser.id}`, {
      method: 'PATCH', headers: H, body: JSON.stringify({ email: 'renamed@example.test' }),
    });
    assert.equal(patched.status, 200, `PATCH email 失败：${patched.status} ${await patched.clone().text()}`);
    assert.equal((await patched.json()).user.email, 'renamed@example.test');

    // ② 格式错 ⇒ 400 + details.field
    const bad = await fetch(`${base}/api/admin/users/${createdUser.id}`, {
      method: 'PATCH', headers: H, body: JSON.stringify({ email: 'not-an-email' }),
    });
    assert.equal(bad.status, 400);
    const badBody = await bad.json();
    assert.equal(badBody.error.code, 'validation_failed');
    assert.equal(badBody.error.details.field, 'email');

    // ③ 与他人重复 ⇒ 409 email_conflict
    const other = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({
        login: 'emailprobe2', display_name: 'Email Probe 2', password: 'ProbePassw0rd!',
        email: 'taken@example.test', fde_name: 'emailprobe2',
        git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
      }),
    });
    assert.equal(other.status, 201);
    const clash = await fetch(`${base}/api/admin/users/${createdUser.id}`, {
      method: 'PATCH', headers: H, body: JSON.stringify({ email: 'taken@example.test' }),
    });
    assert.equal(clash.status, 409);
    assert.equal((await clash.json()).error.code, 'email_conflict');

    // ④ 清空
    const cleared = await fetch(`${base}/api/admin/users/${createdUser.id}`, {
      method: 'PATCH', headers: H, body: JSON.stringify({ email: null }),
    });
    assert.equal(cleared.status, 200);
    assert.equal((await cleared.json()).user.email, null, 'null ⇒ 清空');
  } finally {
    await close();
    void pool;
  }
});

// ---------------------------------------------------------------------------
// 2026-11-09（#472 片 A）：per-user「文件上传」开关 —— **端点级**证据（工单 A-1 / A-2 的 HTTP 半边）。
// 单测（`user-file-upload-flag.test.js`）钉的是函数契约；这里钉的是「管理员点保存」那条真实链路：
// PATCH 的载荷要能落到列里、错误要带 `details.field`（前端靠它标红那一格，§1.1 分支只能用 code+field）。
// ---------------------------------------------------------------------------
test('#472 管理台 PATCH file_upload_enabled ⇒ 200 且 DTO/库里都是 true；再关也落库', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  const patch = (body) => fetch(`${base}/api/admin/users/${FDE_USER.id}`, {
    method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    const on = await patch({ file_upload_enabled: true });
    assert.equal(on.status, 200, await on.clone().text());
    assert.equal((await on.json()).user.file_upload_enabled, true, 'DTO 必须回读 true');
    assert.equal(pool.users.find((u) => u.id === FDE_USER.id).file_upload_enabled, true, '库里也要是 true');

    // 列表也要带（前端表格与三态判据的输入；漏补列时这里会缺键而不是 false）
    const list = await (await fetch(`${base}/api/admin/users`, { headers: { cookie } })).json();
    assert.equal(list.items.find((u) => u.id === FDE_USER.id).file_upload_enabled, true);

    const off = await patch({ file_upload_enabled: false });
    assert.equal(off.status, 200);
    assert.equal((await off.json()).user.file_upload_enabled, false);
    assert.equal(pool.users.find((u) => u.id === FDE_USER.id).file_upload_enabled, false);
  } finally {
    await close();
  }
});

test('#472 管理台 PATCH 非布尔 file_upload_enabled ⇒ 400 validation_failed + details.field', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  try {
    for (const bad of ['true', 1, null]) {
      const res = await fetch(`${base}/api/admin/users/${FDE_USER.id}`, {
        method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ file_upload_enabled: bad }),
      });
      assert.equal(res.status, 400, `${JSON.stringify(bad)} 必须 400`);
      const body = await res.json();
      assert.equal(body.error.code, 'validation_failed');
      assert.equal(body.error.details.field, 'file_upload_enabled', '必须点名是哪一格');
      assert.equal(pool.users.find((u) => u.id === FDE_USER.id).file_upload_enabled ?? false, false,
        '被拒的载荷不许落库');
    }
  } finally {
    await close();
  }
});

test('#472 开户（POST /api/admin/users）不接受 file_upload_enabled：新建与重激活都回 false', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  try {
    const res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        login: 'erin', display_name: 'Erin', password: 'secret-pass-1',
        email: 'erin@example.test', fde_name: 'erin', file_upload_enabled: true,
        git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
      }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    const body = await res.json();
    assert.equal(body.user.file_upload_enabled, false, '开户入参被忽略 ⇒ false');

    // 停用 → 重新开户：曾开过的权限不许继承（评审 blocker 2 的端点半边）
    await fetch(`${base}/api/admin/users/${body.user.id}`, {
      method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    });
    pool.users.find((u) => u.id === body.user.id).file_upload_enabled = true;
    const again = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        login: 'erin', display_name: 'Erin', password: 'secret-pass-2',
        email: 'erin@example.test', fde_name: 'erin',
        git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
      }),
    });
    assert.equal(again.status, 201, await again.clone().text());
    const againBody = await again.json();
    assert.equal(againBody.reactivated, true);
    assert.equal(againBody.user.file_upload_enabled, false, 'DTO 必须报 false');
    assert.equal(pool.users.find((u) => u.id === againBody.user.id).file_upload_enabled, false, '库里必须被清零');
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------------------
// 2026-12-14（issue #1163，Milestone A）：per-user「外网访问」`users.internet_access_enabled`（迁移 0060）。
// 口径：默认 true（= 今天的现状）；只有 PATCH 能改；非布尔当场 400 并点名 field；
// 开户不吃该入参（新建吃 DEFAULT true）；重新开户显式置回 true（权限不跨任期继承）。
// ---------------------------------------------------------------------------
test('#1163 管理台 PATCH internet_access_enabled ⇒ 200 且 DTO/库里一致（默认 true，关与开都落库）', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  const patch = (body) => fetch(`${base}/api/admin/users/${FDE_USER.id}`, {
    method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    // 存量行（库里没写这一列）⇒ DTO 报 true：迁移 0060 的 DEFAULT true，零回填零行为变化。
    const list0 = await (await fetch(`${base}/api/admin/users`, { headers: { cookie } })).json();
    assert.equal(list0.items.find((u) => u.id === FDE_USER.id).internet_access_enabled, true,
      '列表 DTO 必须带这一键且为 true（SELECT 漏列 ⇒ 这里是 false，不是缺键）');

    const off = await patch({ internet_access_enabled: false });
    assert.equal(off.status, 200, await off.clone().text());
    assert.equal((await off.json()).user.internet_access_enabled, false, 'DTO 必须回读 false');
    assert.equal(pool.users.find((u) => u.id === FDE_USER.id).internet_access_enabled, false, '库里也要是 false');

    const list = await (await fetch(`${base}/api/admin/users`, { headers: { cookie } })).json();
    assert.equal(list.items.find((u) => u.id === FDE_USER.id).internet_access_enabled, false, '列表要反改后的值');

    const on = await patch({ internet_access_enabled: true });
    assert.equal(on.status, 200);
    assert.equal((await on.json()).user.internet_access_enabled, true);
    assert.equal(pool.users.find((u) => u.id === FDE_USER.id).internet_access_enabled, true);
  } finally {
    await close();
  }
});

test('#1163 管理台 PATCH 非布尔 internet_access_enabled ⇒ 400 validation_failed + details.field', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  try {
    for (const bad of ['true', 1, null]) {
      const res = await fetch(`${base}/api/admin/users/${FDE_USER.id}`, {
        method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ internet_access_enabled: bad }),
      });
      assert.equal(res.status, 400, `${JSON.stringify(bad)} 必须 400`);
      const body = await res.json();
      assert.equal(body.error.code, 'validation_failed');
      assert.equal(body.error.details.field, 'internet_access_enabled', '必须点名是哪一格');
      assert.equal(pool.users.find((u) => u.id === FDE_USER.id).internet_access_enabled ?? true, true,
        '被拒的载荷不许落库');
    }
  } finally {
    await close();
  }
});

test('#1163 开户（POST /api/admin/users）不接受 internet_access_enabled：新建吃 DEFAULT true；重激活显式置回 true', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  try {
    const res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        login: 'finn', display_name: 'Finn', password: 'secret-pass-1',
        email: 'finn@example.test', fde_name: 'finn', internet_access_enabled: false,
        git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
      }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    const body = await res.json();
    assert.equal(body.user.internet_access_enabled, true, '开户入参被忽略 ⇒ 新建吃 DEFAULT true');
    assert.equal(pool.users.find((u) => u.id === body.user.id).internet_access_enabled, true, '库里也必须是 true');

    // 曾关掉外网 → 停用 → 重新开户：不得继承旧任期（重激活分支必须显式置 true）。
    await fetch(`${base}/api/admin/users/${body.user.id}`, {
      method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ internet_access_enabled: false }),
    });
    assert.equal(pool.users.find((u) => u.id === body.user.id).internet_access_enabled, false, '前置条件：已关掉');
    await fetch(`${base}/api/admin/users/${body.user.id}`, {
      method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'disabled' }),
    });
    const again = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        login: 'finn', display_name: 'Finn', password: 'secret-pass-2',
        email: 'finn@example.test', fde_name: 'finn',
        git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
      }),
    });
    assert.equal(again.status, 201, await again.clone().text());
    const againBody = await again.json();
    assert.equal(againBody.reactivated, true);
    assert.equal(againBody.user.internet_access_enabled, true, 'DTO 必须报 true（不跨任期继承）');
    assert.equal(pool.users.find((u) => u.id === againBody.user.id).internet_access_enabled, true,
      '库里必须被置回 true');
  } finally {
    await close();
  }
});

test('#1163 safeUser 生产点逐个钉：listUsers / updateUser / createUser / enrollUserTotp 的 DTO 都带 internet_access_enabled', async () => {
  const { base, cookie, close } = await startAdminServer();
  try {
    const list = await (await fetch(`${base}/api/admin/users`, { headers: { cookie } })).json();
    for (const item of list.items) {
      assert.equal(typeof item.internet_access_enabled, 'boolean', `listUsers 的 SELECT 漏列 ⇒ ${item.login} 缺键`);
    }
    const patched = await (await fetch(`${base}/api/admin/users/${FDE_USER.id}`, {
      method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ internet_access_enabled: false }),
    })).json();
    assert.equal(patched.user.internet_access_enabled, false, 'updateUser 的 RETURNING 漏列 ⇒ 这里是 true');
    const enrolled = await (await fetch(`${base}/api/admin/users/${FDE_USER.id}/totp-enroll`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    })).json();
    assert.equal(enrolled.user.internet_access_enabled, false,
      'enrollUserTotp 的 RETURNING 漏列 ⇒ 这里是 true（列清单逐个钉）');
  } finally {
    await close();
  }
});

// ---- #803 S2-A：从 HTTP 面钉住管理面错误文案的双语（英文态出英文、缺省出中文原文）与错误体形状 ----
// 6 类最常撞的报错各跑两腿：带 `Cookie: locale=en` ⇒ error.message 逐字 = 抛点写的英文；
// 不带 cookie ⇒ error.message 逐字 = 原中文（这条就是「既有行为不破」的钉子）。
// 另钉：错误体键集合不变（code/message/retryable，有 details 时才有 details），且 en 不外泄。
test('admin 面错误文案双语：英文态出英文、缺省出中文原文，错误体形状不破（#803 S2-A）', async () => {
  const { base, cookie, close } = await startAdminServer();
  try {
    const enCookie = `${cookie}; locale=en`;
    const jsonH = (c) => ({ cookie: c, 'content-type': 'application/json' });
    const cases = [
      { name: '缺必填字段',
        req: (c) => fetch(`${base}/api/admin/users`, { method: 'POST', headers: jsonH(c), body: JSON.stringify({ llm: TEST_LLM, git_host_id: TEST_GIT_HOST_ID }) }),
        zh: 'login 为必填字段', en: 'login is required' },
      { name: '字段超长（login）',
        req: (c) => fetch(`${base}/api/admin/users`, { method: 'POST', headers: jsonH(c), body: JSON.stringify({ login: 'l'.repeat(200), llm: TEST_LLM, git_host_id: TEST_GIT_HOST_ID }) }),
        zh: 'login 长度超过上限 128', en: 'login exceeds the limit of 128 characters' },
      { name: 'login 字符集（非 ASCII）',
        req: (c) => fetch(`${base}/api/admin/users`, { method: 'POST', headers: jsonH(c), body: JSON.stringify({ login: 'İsmail', llm: TEST_LLM, git_host_id: TEST_GIT_HOST_ID }) }),
        zh: 'login 只能包含 ASCII 字母、数字与 . _ - @ +，且必须以字母或数字开头',
        en: 'login may only contain ASCII letters, digits and . _ - @ +, and must start with a letter or digit' },
      { name: 'login 重复',
        req: (c) => fetch(`${base}/api/admin/users`, { method: 'POST', headers: jsonH(c), body: JSON.stringify({ login: 'root', password: 'ValidPass123', email: 'brandnew@example.test', fde_name: 'freshfde-9', llm: TEST_LLM, git_host_id: TEST_GIT_HOST_ID }) }),
        zh: 'login root 已被占用', en: 'login root is already taken' },
      { name: '未知用户 id',
        req: (c) => fetch(`${base}/api/admin/users/d0000000-0000-4000-8000-000000000099`, { method: 'PATCH', headers: jsonH(c), body: JSON.stringify({ display_name: 'x' }) }),
        zh: '用户不存在', en: 'user does not exist' },
      { name: '口令校验（password 超长）',
        req: (c) => fetch(`${base}/api/admin/users`, { method: 'POST', headers: jsonH(c), body: JSON.stringify({ login: 'pwuser', password: 'p'.repeat(300), llm: TEST_LLM, git_host_id: TEST_GIT_HOST_ID }) }),
        zh: 'password 长度超过上限 256', en: 'password exceeds the limit of 256 characters' },
      { name: 'fde_name_required（http.js 直抛）',
        req: (c) => fetch(`${base}/api/me/git-credential`, { method: 'GET', headers: { cookie: c } }),
        zh: '当前用户未分配 fde_name，无法管理 Git 凭据', en: 'the current user has no fde_name assigned, so managing Git credentials is not available' },
    ];
    for (const c of cases) {
      const bodyEn = await (await c.req(enCookie)).json();
      assert.equal(bodyEn.error.message, c.en, `${c.name}：locale=en 必须逐字出英文`);
      assert.ok(!Object.hasOwn(bodyEn.error, 'en'), `${c.name}：en 不得泄漏进响应体（英文腿）`);

      const bodyZh = await (await c.req(cookie)).json();
      assert.equal(bodyZh.error.message, c.zh, `${c.name}：缺省 locale 必须逐字出中文原文（既有行为不破）`);
      assert.ok(!Object.hasOwn(bodyZh.error, 'en'), `${c.name}：en 不得泄漏进响应体（中文腿）`);
    }

    // 错误体键集合：code/message/retryable 恒在，details 只在抛点给了 details 时才有；永不出现 en。
    const withDetails = await (await fetch(`${base}/api/admin/users`, { method: 'POST', headers: jsonH(enCookie), body: JSON.stringify({ llm: TEST_LLM, git_host_id: TEST_GIT_HOST_ID }) })).json();
    assert.deepEqual(Object.keys(withDetails.error).sort(), ['code', 'details', 'message', 'retryable']);
    assert.equal(withDetails.error.code, 'validation_failed');
    assert.equal(withDetails.error.retryable, false);

    const noDetails = await (await fetch(`${base}/api/admin/users/d0000000-0000-4000-8000-000000000099`, { method: 'PATCH', headers: jsonH(enCookie), body: JSON.stringify({ display_name: 'x' }) })).json();
    assert.deepEqual(Object.keys(noDetails.error).sort(), ['code', 'message', 'retryable']);
    assert.equal(noDetails.error.code, 'not_found');
    assert.equal(noDetails.error.retryable, false);
  } finally {
    await close();
  }
});

// ---- issue #1295：login 字符集限制（ASCII 字母/数字 + . _ - @ +，首字符必须是字母或数字）----
// 只收 ASCII 的另一个原因：PG 的 lower()（简单映射）与 JS 的 toLowerCase()（完整映射）在 4 个
// 非 ASCII 字母上结果不同（İ 最典型），限成 ASCII 后两侧在合法 login 上完全一致。
test('#1295 login 字符集：非 ASCII / 空格 / 控制字符 / 首字符非字母数字 ⇒ 400；邮箱形状照常 201', async () => {
  const { base, cookie, close } = await startAdminServer();
  try {
    const H = { cookie, 'content-type': 'application/json' };
    const post = (body) => fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ password: 'whatever-1', git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM, ...body }),
    });

    // 拒绝：非 ASCII（土耳其 İ / 中文）、空白、控制字符、首字符不是字母数字
    const badLogins = ['İsmail', '张三', 'foo bar', 'foo\u0000bar', '-leading', '.dot', '_under', '@at', '+plus', ''];
    for (const [i, bad] of badLogins.entries()) {
      const res = await post({
        login: bad, email: `bad${i}@example.test`, fde_name: `bad-fde-${i}`,
      });
      const body = await res.json();
      assert.equal(res.status, 400, `login=${JSON.stringify(bad)} 必须被拒：${JSON.stringify(body)}`);
      assert.equal(body.error.code, 'validation_failed', `login=${JSON.stringify(bad)} 的错码`);
      assert.equal(body.error.details?.field, 'login', `login=${JSON.stringify(bad)} 的 details.field`);
    }

    // 接受：字母数字 + . _ - @ +（login 可以是邮箱），首字符字母或数字
    const goodLogins = ['alice-2', 'alice.test', 'alice_1', 'alice@example.com', 'alice+tag@example.com', '50xxa-b'];
    for (const [i, good] of goodLogins.entries()) {
      const res = await post({
        login: good, email: `good${i}@example.test`, fde_name: `good-fde-${i}`,
      });
      const body = await res.json();
      assert.equal(res.status, 201, `login=${good} 必须能建（${JSON.stringify(body)}）`);
      assert.equal(body.user.login, good, `login=${good} 原样存`);
    }
  } finally {
    await close();
  }
});

// ---- #986 片 A3：admin.user_updated 记 changes{from,to} + 建用户审计同事务 ----

test('#986 A3 updateUser 审计记 changes{from,to}：mail_otp_enabled false→true、未改字段不出现、无 fields 键', async () => {
  // #986 片 A4：开 mail_otp_enabled 的交叉校验现在读锁内行——目标必须真有邮箱才会成功
  // （与真库 A3 用例同口径，那条真库用例本就给 target 配了 email）。这里给目标补邮箱、保留 FDE_USER.id。
  const pool = new AdminPool({ users: [ADMIN, { ...FDE_USER, email: 'a4audit@erix.test' }] });
  // alice（FDE_USER）默认 mail_otp_enabled=false（假池按真库 DEFAULT 兜底）。
  await updateUser(pool, FDE_USER.id, { mail_otp_enabled: true }, { actorId: ADMIN.id });
  const row = pool.audit.find((entry) => entry.action === 'admin.user_updated');
  assert.ok(row, '必须写恰好一条 admin.user_updated');
  const details = JSON.parse(row.details);
  assert.ok(!('fields' in details), 'details 不再含 fields 键（一份事实一个源）');
  assert.deepEqual(
    Object.keys(details.changes), ['mail_otp_enabled'],
    'changes 只收录真正改动的字段，没改的一律不出现',
  );
  assert.deepEqual(
    details.changes.mail_otp_enabled, { from: false, to: true },
    '必须读得出「开关从 false 变成 true」',
  );
});

test('#986 A3 updateUser 审计：改了 role 时 changes 只含 role（from→to 真值），且不影响 mail_otp_enabled', async () => {
  const pool = new AdminPool();
  await updateUser(pool, FDE_USER.id, { role: 'admin' }, { actorId: ADMIN.id });
  const details = JSON.parse(pool.audit.find((entry) => entry.action === 'admin.user_updated').details);
  assert.deepEqual(details.changes, { role: { from: 'fde', to: 'admin' } });
});

test('#986 A3 建用户审计与用户 INSERT 同事务：审计 INSERT 失败 ⇒ 用户未落库（ROLLBACK）', async () => {
  const { base, cookie, pool, close } = await startAdminServer();
  try {
    pool.failAudit = true;
    const res = await fetch(`${base}/api/admin/users`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        login: 'zoe', display_name: 'Zoe', password: 'secret-pass-9',
        email: 'zoe@example.test', fde_name: 'zoe', git_host_id: TEST_GIT_HOST_ID, llm: TEST_LLM,
      }),
    });
    assert.ok(res.status >= 400, `审计写失败应报错，实际 ${res.status}`);
    assert.ok(!pool.users.some((u) => u.login === 'zoe'), '审计 INSERT 失败 ⇒ 用户不得落库（同事务 ROLLBACK）');
    assert.ok(!pool.audit.some((e) => e.action === 'admin.user_created'), '审计写失败 ⇒ 不得有 admin.user_created 行');
  } finally {
    pool.failAudit = false;
    await close();
  }
});

// ---- #986 A3（评审 MERGE_NO 必修）：updateUser 必须在事务里（行锁 + 严格审计同事务）----

// 从完整语句流水里按谓词取首次出现的下标（没有 ⇒ -1）。
// AdminPool.query 在顶部无条件把每一条进来的语句（含 BEGIN/COMMIT/ROLLBACK）推进 sqlLog，
// 而 updateUser 现在走 client（base connect 内部调 this.query）⇒ 事务语句也在这一条流水里。
const firstIdx = (sqlLog, pred) => sqlLog.findIndex(({ sql }) => pred(sql));

test('#986 A3 updateUser SQL 顺序：BEGIN → SELECT … FOR UPDATE → UPDATE → INSERT INTO audit_log → COMMIT', async () => {
  // #986 片 A4：开开关的交叉校验读锁内行 ⇒ 目标需带邮箱才能走到 UPDATE（同真库 A3 用例）。
  const pool = new AdminPool({ users: [ADMIN, { ...FDE_USER, email: 'a4order@erix.test' }] });
  await updateUser(pool, FDE_USER.id, { mail_otp_enabled: true }, { actorId: ADMIN.id });
  const log = pool.sqlLog;
  const begin = firstIdx(log, (s) => s.trim() === 'BEGIN');
  const lock = firstIdx(log, (s) => /FROM users JOIN roles r ON r\.id = users\.role_id\s+WHERE users\.id = \$1 FOR UPDATE OF users/.test(s));
  const upd = firstIdx(log, (s) => s.includes('WITH updated AS') && s.includes('UPDATE users SET'));
  const audit = firstIdx(log, (s) => s.includes('INSERT INTO audit_log'));
  const commit = firstIdx(log, (s) => s.trim() === 'COMMIT');
  assert.ok(begin >= 0, '必须发 BEGIN');
  assert.ok(lock >= 0, '审计 before 的那条 SELECT 必须带 FOR UPDATE（行锁）');
  assert.ok(upd >= 0, '必须发 UPDATE');
  assert.ok(audit >= 0, '必须发 INSERT INTO audit_log');
  assert.ok(commit >= 0, '必须发 COMMIT');
  assert.ok(begin < lock && lock < upd && upd < audit && audit < commit,
    `事务顺序必须 BEGIN→锁→写→审计→COMMIT，实际下标 begin=${begin} lock=${lock} update=${upd} audit=${audit} commit=${commit}`);
});

test('#986 A3 updateUser 失败注入：审计 INSERT 抛 ⇒ updateUser 抛错且 ROLLBACK 被调用（无 COMMIT）', async () => {
  // #986 片 A4：开开关的交叉校验读锁内行 ⇒ 目标需带邮箱才能走到 UPDATE/审计（同真库 A3 用例）。
  const pool = new AdminPool({ users: [ADMIN, { ...FDE_USER, email: 'a4fail@erix.test' }] });
  pool.failAudit = true; // base fake：INSERT INTO audit_log 在事务里注入失败
  try {
    await assert.rejects(
      () => updateUser(pool, FDE_USER.id, { mail_otp_enabled: true }, { actorId: ADMIN.id }),
      /audit_log 写入失败/,
      '审计写失败必须向上抛（不再吞错）',
    );
  } finally {
    pool.failAudit = false;
  }
  const log = pool.sqlLog;
  assert.ok(firstIdx(log, (s) => s.trim() === 'BEGIN') >= 0, '事务已 BEGIN');
  assert.ok(firstIdx(log, (s) => /FROM users JOIN roles r ON r\.id = users\.role_id\s+WHERE users\.id = \$1 FOR UPDATE OF users/.test(s)) >= 0, '已拿到行锁');
  assert.ok(firstIdx(log, (s) => s.includes('WITH updated AS') && s.includes('UPDATE users SET')) >= 0, '已发 UPDATE');
  assert.ok(firstIdx(log, (s) => s.includes('INSERT INTO audit_log')) >= 0, '已尝试写审计');
  assert.ok(firstIdx(log, (s) => s.trim() === 'ROLLBACK') >= 0, '审计失败必须 ROLLBACK');
  assert.equal(firstIdx(log, (s) => s.trim() === 'COMMIT'), -1, '审计失败 ⇒ 绝不能有 COMMIT');
});


// ============================================================================
// #986 片 A4（二轮评审 MERGE_NO）：邮箱/邮件验证码交叉校验必须读**锁内**行；
// 「会让 active admin 集合变小」的更新必须先拿 advisory lock 再写。
// ============================================================================

// 两条 seed 行：一条库里没邮箱，一条有邮箱（其余形状同 AdminPool 约定）。
const A4_NOEMAIL = {
  id: 'd0000000-0000-4000-8000-000000000001', login: 'novel', display_name: 'NoEmail',
  role: 'fde', fde_name: 'novel', auth_source: 'local', status: 'active', email: null, mail_otp_enabled: false,
};
const A4_WITHEMAIL = {
  id: 'd0000000-0000-4000-8000-000000000002', login: 'withmail', display_name: 'WithMail',
  role: 'fde', fde_name: 'withmail', auth_source: 'local', status: 'active', email: 'have@erix.test', mail_otp_enabled: false,
};
const A4_ADMIN1 = {
  id: 'd0000000-0000-4000-8000-000000000003', login: 'adm1', display_name: 'Adm1',
  role: 'admin', fde_name: null, auth_source: 'local', status: 'active', email: null, mail_otp_enabled: false,
};
const A4_ADMIN2 = {
  id: 'd0000000-0000-4000-8000-000000000004', login: 'adm2', display_name: 'Adm2',
  role: 'admin', fde_name: null, auth_source: 'local', status: 'active', email: null, mail_otp_enabled: false,
};

// 变异②判据：邮箱交叉校验被挪回「拿锁之前」时，admin.js 会重新发出那条**不带 FOR UPDATE 的
// 两列预读**（`SELECT email, mail_otp_enabled FROM users WHERE id = $1`）——这条谓词只认那种形状，
// 认不出 FOR UPDATE 那条（它以 `SELECT id, login,` 开头）。
const UNLOCKED_EMAIL_PREREAD = (sql) => /^\s*SELECT\s+email,\s*mail_otp_enabled\s+FROM users\b/i.test(sql);

test('#986 A4 必修1 库里 email 为空 ⇒ PATCH {mail_otp_enabled:true} 被拒 400（读锁内 current 而非事务外快照）', async () => {
  const pool = new AdminPool({ users: [A4_NOEMAIL, ADMIN] });
  await assert.rejects(
    () => updateUser(pool, A4_NOEMAIL.id, { mail_otp_enabled: true }, { actorId: ADMIN.id }),
    (err) => err.code === 'validation_failed'
      && err.httpStatus === 400
      && err.details && err.details.field === 'mail_otp_enabled',
    '应 400 validation_failed + details.field=mail_otp_enabled',
  );
  const log = pool.sqlLog;
  assert.ok(firstIdx(log, (s) => /FROM users JOIN roles r ON r\.id = users\.role_id\s+WHERE users\.id = \$1 FOR UPDATE OF users/.test(s)) >= 0,
    '交叉校验前必须已拿到 FOR UPDATE 行锁（读的是锁内 current）');
  assert.ok(firstIdx(log, (s) => s.includes('WITH updated AS') && s.includes('UPDATE users SET')) === -1,
    '校验失败必须拦在 UPDATE 之前，绝不落库');
  assert.ok(firstIdx(log, (s) => s.trim() === 'ROLLBACK') >= 0, '校验失败 ⇒ 事务 ROLLBACK');
});

test('#986 A4 必修1 库里 email 非空、同一次 PATCH 同时清空 email ⇒ {mail_otp_enabled:true, email:null} 被拒 400', async () => {
  const pool = new AdminPool({ users: [A4_WITHEMAIL, ADMIN] });
  await assert.rejects(
    () => updateUser(pool, A4_WITHEMAIL.id, { mail_otp_enabled: true, email: null }, { actorId: ADMIN.id }),
    (err) => err.code === 'validation_failed'
      && err.httpStatus === 400
      && err.details && err.details.field === 'mail_otp_enabled',
    '应 400 validation_failed + details.field=mail_otp_enabled',
  );
});

test('#986 A4 必修1 变异②判据：开开关的交叉校验读的是 FOR UPDATE 锁内行，不再有事务外两列预读', async () => {
  const pool = new AdminPool({ users: [A4_WITHEMAIL, ADMIN] });
  // 库里确有邮箱 ⇒ 开开关成功。
  await updateUser(pool, A4_WITHEMAIL.id, { mail_otp_enabled: true }, { actorId: ADMIN.id });
  const log = pool.sqlLog;
  assert.ok(firstIdx(log, (s) => /FROM users JOIN roles r ON r\.id = users\.role_id\s+WHERE users\.id = \$1 FOR UPDATE OF users/.test(s)) >= 0,
    '交叉校验所依据的读必须来自 FOR UPDATE 行锁');
  assert.ok(firstIdx(log, (s) => s.includes('WITH updated AS') && s.includes('UPDATE users SET')) >= 0,
    '有邮箱时开开关应真正落库');
  assert.equal(firstIdx(log, UNLOCKED_EMAIL_PREREAD), -1,
    '不得再有「拿锁之前的两列非锁预读」——校验已移到锁内；若此断言变红，说明交叉校验被挪回了 FOR UPDATE 之前');
});

test('#986 A4 必修2 advisory lock：会让 active admin 集合变小的更新 ⇒ 写之前先 SELECT pg_advisory_xact_lock', async () => {
  const pool = new AdminPool({ users: [A4_ADMIN1, A4_ADMIN2] });
  await updateUser(pool, A4_ADMIN1.id, { role: 'fde' }, { actorId: A4_ADMIN2.id });
  const log = pool.sqlLog;
  const advisory = firstIdx(log, (s) => s.includes('pg_advisory_xact_lock'));
  const upd = firstIdx(log, (s) => s.includes('WITH updated AS') && s.includes('UPDATE users SET'));
  assert.ok(advisory >= 0, '降级（离开 active admin 集合）必须先发 advisory lock');
  assert.ok(upd >= 0, '必须有 UPDATE');
  assert.ok(advisory < upd, `advisory lock 必须在 UPDATE 之前，实际 advisory=${advisory} update=${upd}`);
  assert.strictEqual(log[advisory].params?.[0], 74452313,
    `advisory lock 必须带固定键位 74452313（LAST_ADMIN_LOCK_KEY），实得 ${log[advisory].params?.[0]}`);
});

test('#986 A4 必修2 advisory lock：不涉及 admin 集合变化的 PATCH 不得出现 pg_advisory_xact_lock（不能把所有更新都串行化）', async () => {
  const cases = [
    { label: 'display_name', updates: { display_name: 'Renamed' } },
    { label: "role:'admin'（仍是 admin，未离开集合）", updates: { role: 'admin' } },
    { label: 'mail_otp_enabled', updates: { mail_otp_enabled: false } },
  ];
  for (const { label, updates } of cases) {
    const pool = new AdminPool({ users: [A4_ADMIN1, A4_ADMIN2] });
    await updateUser(pool, A4_ADMIN1.id, updates, { actorId: A4_ADMIN2.id });
    assert.equal(firstIdx(pool.sqlLog, (s) => s.includes('pg_advisory_xact_lock')), -1,
      `「${label}」不涉及 active admin 集合变小 ⇒ 不该上全局 advisory lock`);
  }
});

// ============================================================================
// #986 片 A4（三轮评审 MERGE_NO 必修）：`deleteUser` 与 `updateUser` 共用同一把
// advisory lock + 同一条「末位 active admin」护栏。判据（全部走记录型假池 + 直调 deleteUser）：
//   ① 唯一 active admin 被下线（无资源/有资源两条分支）⇒ 409 last_admin、status 仍 active、
//      未落停用 UPDATE、未 enqueue offboarding，且**确实取过** pg_advisory_xact_lock；
//   ② 目标是非 admin(fde) ⇒ 正常停用，SQL 里**绝不含** pg_advisory_xact_lock，也不跑末位计数；
//   ③ 目标是 admin 但还有别的 active admin ⇒ 取同一把锁、正常放行（护栏不误伤）。
// 真库并发（两名 admin 互删）见 `audit-user-writes-real-db.test.js`。
// ============================================================================

const DL_ROOT = () => path.join(os.tmpdir(), `dl-nosuch-${process.pid}-${Math.random().toString(36).slice(2)}`);
const DL_LOG = { warn() {} };
// 唯一 active admin（无 fde_name / 无资源）→ direct-disable 分支。
const DL_SOLO_ADMIN = {
  id: 'e0000000-0000-4000-8000-0000000000a1', login: 'dlsole', display_name: 'DlSole',
  role: 'admin', fde_name: null, auth_source: 'local', status: 'active',
};
// 唯一 active admin 但带资源（containers + 合法 fde_name）→ enqueueOffboarding 分支。
const DL_SOLO_ADMIN_RES = {
  id: 'e0000000-0000-4000-8000-0000000000a2', login: 'dlsolres', display_name: 'DlSolRes',
  role: 'admin', fde_name: 'dlsolres', auth_source: 'local', status: 'active',
};
// 非 admin 的 actor（删 admin 时用；deleteUser 不校验 actor 角色，只拦 actor===target）。
const DL_FDE_ACTOR = {
  id: 'e0000000-0000-4000-8000-0000000000b1', login: 'dlactor', display_name: 'DlActor',
  role: 'fde', fde_name: 'dlactor', auth_source: 'local', status: 'active',
};
// 非 admin 目标（fde）：验证「非 admin 不取锁」。
const DL_FDE_TARGET = {
  id: 'e0000000-0000-4000-8000-0000000000b2', login: 'dltgt', display_name: 'DlTgt',
  role: 'fde', fde_name: 'dltgt', auth_source: 'local', status: 'active',
};
// 两名 active admin：一名作目标、一名作 actor（互删时序的单元近似）。
const DL_ADMIN_A = {
  id: 'e0000000-0000-4000-8000-0000000000c1', login: 'dladma', display_name: 'DlAdmA',
  role: 'admin', fde_name: null, auth_source: 'local', status: 'active',
};
const DL_ADMIN_B = {
  id: 'e0000000-0000-4000-8000-0000000000c2', login: 'dladmb', display_name: 'DlAdmB',
  role: 'admin', fde_name: null, auth_source: 'local', status: 'active',
};
// 有资源的非末位 admin：验证 enqueueOffboarding 分支正常放行。
const DL_ADMIN_RES = {
  id: 'e0000000-0000-4000-8000-0000000000c3', login: 'dladmres', display_name: 'DlAdmRes',
  role: 'admin', fde_name: 'dladmres', auth_source: 'local', status: 'active',
};

test('#986 A4 deleteUser 末位 admin：唯一 active admin（无资源）⇒ 409 last_admin、status 仍 active、取了 advisory lock 却不落停用', async () => {
  const pool = new AdminPool({ users: [DL_SOLO_ADMIN, DL_FDE_ACTOR] });
  await assert.rejects(
    () => deleteUser(pool, { actorId: DL_FDE_ACTOR.id, userId: DL_SOLO_ADMIN.id, config: { userSpaceRoot: DL_ROOT() }, log: DL_LOG }),
    (err) => err.code === 'last_admin' && err.httpStatus === 409
      && err.details && err.details.field === 'status',
    '唯一 active admin 被下线必须 409 last_admin（details.field=status）',
  );
  assert.equal(pool.users.find((u) => u.id === DL_SOLO_ADMIN.id).status, 'active',
    '被拒 ⇒ status 仍是 active（没被停用）');
  const advisory = firstIdx(pool.sqlLog, (s) => s.includes('pg_advisory_xact_lock'));
  assert.ok(advisory >= 0, '删 active admin 必须先取 advisory lock（与 updateUser 同一把）');
  assert.strictEqual(pool.sqlLog[advisory].params?.[0], 74452313,
    `advisory lock 必须带与 updateUser 同一把的固定键位 74452313，实得 ${pool.sqlLog[advisory].params?.[0]}`);
  assert.equal(firstIdx(pool.sqlLog, (s) => s.includes("UPDATE users SET status = 'disabled'")), -1,
    '护栏必须在置 disabled 之前 ⇒ 绝不发停用 UPDATE');
});

test('#986 A4 deleteUser 末位 admin：唯一 active admin（有资源）⇒ 409 last_admin、未 enqueue offboarding（护栏挡在两条分支之前）', async () => {
  const pool = new AdminPool({
    users: [DL_SOLO_ADMIN_RES, DL_FDE_ACTOR],
    containers: [{ user_id: DL_SOLO_ADMIN_RES.id, status: 'active' }],
  });
  await assert.rejects(
    () => deleteUser(pool, { actorId: DL_FDE_ACTOR.id, userId: DL_SOLO_ADMIN_RES.id, config: { userSpaceRoot: DL_ROOT() }, log: DL_LOG }),
    (err) => err.code === 'last_admin' && err.httpStatus === 409,
    '有资源的唯一 active admin 被下线也必须 409 last_admin',
  );
  assert.equal(pool.users.find((u) => u.id === DL_SOLO_ADMIN_RES.id).status, 'active', '被拒 ⇒ 未停用');
  assert.equal(pool.offboardings.length, 0, '护栏先于 enqueueOffboarding ⇒ 不得入下线队列');
  assert.ok(firstIdx(pool.sqlLog, (s) => s.includes('pg_advisory_xact_lock')) >= 0, '删 active admin 必须取 advisory lock');
});

test('#986 A4 deleteUser：目标是非 admin(fde) ⇒ 正常停用，SQL 里绝不含 pg_advisory_xact_lock（非 admin 不取锁）', async () => {
  const pool = new AdminPool({ users: [DL_ADMIN_A, DL_FDE_TARGET] });
  const res = await deleteUser(pool, { actorId: DL_ADMIN_A.id, userId: DL_FDE_TARGET.id, config: { userSpaceRoot: DL_ROOT() }, log: DL_LOG });
  assert.deepEqual(res, { ok: true });
  assert.equal(pool.users.find((u) => u.id === DL_FDE_TARGET.id).status, 'disabled', 'fde 正常下线');
  assert.equal(firstIdx(pool.sqlLog, (s) => s.includes('pg_advisory_xact_lock')), -1,
    '删 fde 不得取全局 advisory lock（变异②判据：让 fde 也取锁则此断言变红）');
  assert.equal(firstIdx(pool.sqlLog, (s) => s.includes('remaining_active_admins')), -1,
    '删 fde 不得跑末位 admin 计数');
});

test('#986 A4 deleteUser：目标是 admin 但还有别的 active admin ⇒ 取同一把 advisory lock、正常停用（护栏不误伤）', async () => {
  const pool = new AdminPool({ users: [DL_ADMIN_A, DL_ADMIN_B] });
  const res = await deleteUser(pool, { actorId: DL_ADMIN_B.id, userId: DL_ADMIN_A.id, config: { userSpaceRoot: DL_ROOT() }, log: DL_LOG });
  assert.deepEqual(res, { ok: true });
  assert.equal(pool.users.find((u) => u.id === DL_ADMIN_A.id).status, 'disabled', '还有别人 ⇒ 允许停用');
  const advisory = firstIdx(pool.sqlLog, (s) => s.includes('pg_advisory_xact_lock'));
  assert.ok(advisory >= 0, '删 admin（即便不是最后一名）也必须先取同一把 advisory lock');
  assert.strictEqual(pool.sqlLog[advisory].params?.[0], 74452313,
    `advisory lock 带固定键位 74452313，实得 ${pool.sqlLog[advisory].params?.[0]}`);
});

test('#986 A4 deleteUser：目标是有资源的非末位 admin ⇒ enqueueOffboarding 分支正常执行、取 advisory lock', async () => {
  const pool = new AdminPool({
    users: [DL_ADMIN_RES, DL_ADMIN_B],
    containers: [{ user_id: DL_ADMIN_RES.id, status: 'active' }],
  });
  const res = await deleteUser(pool, { actorId: DL_ADMIN_B.id, userId: DL_ADMIN_RES.id, config: { userSpaceRoot: DL_ROOT() }, log: DL_LOG });
  assert.equal(res.ok, true, '有资源非末位 admin ⇒ 正常返回 ok');
  assert.ok(res.offboarding, '有资源 ⇒ 返回 offboarding');
  assert.equal(pool.offboardings.length, 1, '有资源 ⇒ 入下线队列');
  assert.equal(pool.users.find((u) => u.id === DL_ADMIN_RES.id).status, 'disabled');
  assert.ok(firstIdx(pool.sqlLog, (s) => s.includes('pg_advisory_xact_lock')) >= 0, '删 admin ⇒ 取 advisory lock');
});
