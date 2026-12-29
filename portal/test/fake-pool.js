// 共享 in-memory fake pool：模拟 auth.js / http.js 用到的 SQL，**真校验过期/吊销/单次消费**。
// 隔离约定（docs/testing.md §2.1）：注入 fake pool，不碰真实 DB。

/**
 * #1214 片 1a：按**顶层逗号**切字符串（允许嵌套括号 / 子查询）。
 * 用在「INSERT 的列清单」与「VALUES 槽位」的对齐上：两者都含嵌套括号
 *（如 `(SELECT auth_epoch FROM users WHERE id = $1)`），朴素 `split(',')` 会把一个槽位切碎。
 */
function splitTopLevel(text) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim() !== '') out.push(cur.trim());
  return out;
}

/**
 * #1214 片 1a：取 `INSERT INTO <tbl> (…cols) VALUES (…slots)` 里**某一列**落下去的值。
 *
 * fake 红线「按 SQL 说的做」（写在这里是为了让两种形状**同一个口径**）：
 *   · 列清单里没写这一列 ⇒ `undefined`（产品漏列 ⇒ 行里没这一键 ⇒ 用例看得见）；
 *   · 槽位是 `$n` ⇒ `params[n-1]`；
 *   · 槽位是 `(SELECT <col> FROM users WHERE id = $k)` 子查询 ⇒ 取该用户行**当下**的值（与真 PG 同义）。
 * `userFor()` 由调用方给（拿哪个用户行由那条语句自己的语义定）。
 */
function insertColumnValue(sql, col, params, userFor) {
  const head = /INSERT INTO\s+\w+\s*\(([^)]*)\)\s*VALUES\s*\(/i.exec(sql);
  if (!head) return undefined;
  const cols = splitTopLevel(head[1]).map((c) => c.toLowerCase());
  const idx = cols.indexOf(col.toLowerCase());
  if (idx < 0) return undefined;
  // 从 `VALUES (` 之后取到与之配对的右括号（槽位里可能有子查询，必须数括号）。
  const rest = sql.slice(head.index + head[0].length);
  let depth = 1;
  let body = '';
  for (const ch of rest) {
    if (ch === '(') depth += 1;
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) break;
    }
    body += ch;
  }
  const slot = (splitTopLevel(body)[idx] ?? '').trim();
  const paramRef = /^\$(\d+)$/.exec(slot);
  if (paramRef) return params[Number(paramRef[1]) - 1];
  if (new RegExp(`SELECT\\s+${col}\\s+FROM\\s+users`, 'i').test(slot)) {
    const u = userFor();
    return u ? Number(u[col] ?? 0) : 0;
  }
  return undefined;
}

export class FakePool {
  constructor({ users = [], containers = [] } = {}) {
    this.users = users; // [{id, login, display_name, role, fde_name, auth_source, status, password_hash, totp_secret, last_totp_step}]
    this.pending = [];
    this.sessions = [];
    this.grants = [];   // #429：revokeSession 的 CTE 会按 login_session_id 血缘撤这里的 active 行
    this.audit = [];
    // #449：登录邮箱验证码（`login_email_codes`）。按 SQL 文本真模拟：取「最新未消费」、attempts 累加、
    // 成功消费、重发作废旧码——不把新 SQL 当未知放行（否则「码错也放行」这类变异在单测里是绿的）。
    this.emailCodes = [];
    // #1034：自助重设口令的码（`password_reset_codes`，迁移 0054）。与 `emailCodes` 同口径真模拟：
    // 「按名取账号不过滤状态」/「最新未消费」/ attempts 累加 / 事务里原子消费（带撤销账）。
    this.passwordResetCodes = [];
    // #449：邮件通道配置（单行表 `mail_settings`）。默认无行 = 未配置 = 第二因素不生效。
    this.mailSettings = null;
    // #485 片 A：单文件上传上限（单行表 `upload_settings`）。默认无行 = 未配置 = 回落 env/默认。
    // 存的是 `{ max_file_bytes, updated_at, updated_by }`（max_file_bytes 存 **number**，
    // 出参时再按真驱动的形状转成字符串，见下面 `FROM upload_settings` 分支的长注）。
    this.uploadSettings = null;
    // #485 复 audit（活二）：注入「审计 `INSERT` 失败」。保存现在是一个**事务** ⇒ 注入成立时产品侧
    // `ROLLBACK` ⇒ 设置**一格没变**、审计零行（事务级原子，US-21）。默认 false = 不注入。
    this.failAudit = false;
    // #698b：**连接级事务的撤销账**（只在「本连接当前正在一个事务里」时非 null，见 `connect()`）。
    // fake 原本完全不模拟事务：`ROLLBACK` 落空 ⇒ 「审计写不进去 ⇒ 设置也没改」在 fake 里不可表示
    //（而那是硬口径 6 的一半）。这里只补**最小的一块**：事务里的写记下怎么撤销，`ROLLBACK` 逐条撤销、
    // `COMMIT` 丢弃。⚠ **刻意不模拟 MVCC / 行锁**（见 `connect()` 的注）——并发可见性不在 fake 的口径里。
    this._txUndo = null;
    // #456：证书台账（`tls_certificates`）。**不是真相源**（真相是盘上证书文件），只记「谁什么时候装了什么」。
    this.tlsCerts = [];
    // #736：API 令牌（`api_tokens`）。按 SQL 文本真模拟：INSERT（含 UNIQUE(user_id,name) 撞名）、
    // 按 hash 取活跃行、条件 UPDATE last_used_at、UPDATE revoked_at、列表。列名写错真库才报（见工单）。
    this.apiTokens = [];
    // #1340：listTokens 的 LEFT JOIN containers 需要容器行（id/fde_name/container_name）；默认空 ⇒ 不影响既有测试。
    this.containers = containers;
    // #456 M2：**语句流水**（`{sql, params}`，每条进来的语句）。只给「零副作用」这类判据用：
    // `POST /api/admin/tls/inspect` 必须一条写语句都不发（`SELECT` 可以，鉴权本身要查会话）。
    // ⚠ 刻意**不叫** `sqlLog`：子类（admin/must-change-password/…）自带同名字段并在自己的 `query` 里
    // 记一份，而它们未处理的语句会落到 `super.query` ⇒ 共用一个数组会多出重复条目，把「每请求恰查一次」
    // 那类计数判据误打红（实测 7 条）。
    this.statements = [];
    // 切片 1（迁移 0064）：roles 表（普通数据行）。种子用户仍写 `role: 'admin'|'fde'`，
    // FakePool 按 name 解析到这里的角色行（roleFields）。
    const now = new Date('2026-01-01T00:00:00.000Z');
    this.roles = [
      { id: 'role-admin', name: 'admin', display_name: '管理员', description: '', is_admin: true, created_at: now, updated_at: now },
      { id: 'role-fde', name: 'fde', display_name: 'FDE', description: '', is_admin: false, created_at: now, updated_at: now },
    ];
  }

  /** 切片 1：把用户行折成 roles 投影（role_id / role_name / is_admin），按 role_id 或旧 role 名找角色行。 */
  roleFields(user) {
    const role = this.roles.find((r) => r.id === user.role_id)
      ?? this.roles.find((r) => r.name === (user.role ?? 'fde'))
      ?? null;
    return {
      role_id: role?.id ?? user.role_id ?? null,
      role_name: role?.name ?? user.role ?? null,
      is_admin: role ? role.is_admin === true : user.role === 'admin',
    };
  }

  /**
   * #472 片 A：fake 的「按 SQL 说的做」—— 只有 SELECT 里真的写了 `file_upload_enabled`
   * 才回这一列。产品代码漏补列 ⇒ 行里拿不到它 ⇒ `=== true` 得 false ⇒ 用例会红，
   * 而不是被 fake 好心兼平成假绿。
   *
   * ⚠ **必须覆盖成 `undefined` 而不是「不带这个键」**：这些分支的行是 `{ ...u }` 展开出来的，
   * 而种子用户对象本身就有这个键 —— 只删不补的话，「SELECT 里漏了列」会被展开值兼平，
   * 变异测试（把 `authenticate` 的 SELECT 补列删掉）实测绿着过 = 假绿。
   * 值**不做布尔兼平**：`'f'` / `0` / `undefined` 这些形状留着，那正是 A-3 要钉的东西。
   */
  projectFileUpload(sql, user) {
    return { file_upload_enabled: /\bfile_upload_enabled\b/.test(sql) ? user.file_upload_enabled : undefined };
  }

  /**
   * #828 P1：与 `projectFileUpload` 同口径的语言偏好投影——只有 SELECT 里真的写了
   * `locale` 才回这一列（`findSessionUser` 的 SELECT 写了 `u.locale`）。值**不做兼平**：
   * 直接透传 `user.locale`（可为 `null`），产品侧 `row.locale ?? null` 自己兼平。
   */
  projectLocale(sql, user) {
    return /\blocale\b/.test(sql) ? { locale: user.locale ?? null } : {};
  }

  /**
   * feat-261110-02（迁移 0030）「允许用 TOTP 登录」这一列，同一条 fake 红线：SELECT 里点了名才回，
   * 漏选 ⇒ 值恒 `undefined` ⇒ 产品侧 `!== false` 会得 true（存量默认），而 `=== true`（admin DTO）得 false
   * ⇒ 漏补列在两侧都有用例会红，不是被 fake 兼平成假绿。同样**不做布尔兼平**。
   */
  projectTotpLogin(sql, user) {
    return { totp_login_enabled: /\btotp_login_enabled\b/.test(sql) ? user.totp_login_enabled : undefined };
  }

  async query(sql, params = []) {
    this.statements.push({ sql, params });
    if (sql.includes('schema_migrations')) {
      return { rows: [{ version: '0000_baseline' }] };
    }

    // 切片 1（迁移 0064）：`deleteRole` 的「仍被 users 引用」计数（`SELECT count(*)::int AS n FROM users WHERE role_id = $1`）。
    // 真库按 SQL 聚合，fake 按 SQL 说的算同一口径（不建模 ⇒ “引用中就绝删”在单测里永远测不出来）。
    if (/SELECT count\(\*\)::int AS n FROM users WHERE role_id = \$1/.test(sql)) {
      const n = this.users.filter((u) => this.roleFields(u).role_id === params[0]).length;
      return { rows: [{ n }] };
    }

    // 切片 1（迁移 0064）：`updateRole` 的 last_admin 预检（`role_active` / `others` 两个聚合）与
    // `deleteRole` 的「删掉后还有没有别的活跃管理员」（`AS n`）。
    // ❗ 必须排在下面那个 `FROM roles` 大块**之前、并在块外**：这些语句写的是 `JOIN roles r`（不是
    // `FROM roles`），落到默认分支就成了空行集 —— `last_admin` 用例会变成永远不触发的假绿。
    // 口径全是「活跃管理员 = is_admin 角色且 status='active' 的用户」。
    if (/\bAS role_active\b/.test(sql)) {
      const roleId = params[0];
      const roleActive = this.users.filter((u) => this.roleFields(u).role_id === roleId && u.status === 'active').length;
      const others = this.users.filter((u) => this.roleFields(u).role_id !== roleId
        && this.roleFields(u).is_admin === true && u.status === 'active').length;
      return { rows: [{ role_active: roleActive, others }] };
    }
    if (/SELECT count\(\*\)::int AS n FROM users u JOIN roles r/.test(sql)) {
      const roleId = params[0];
      const n = this.users.filter((u) => this.roleFields(u).role_id !== roleId
        && this.roleFields(u).is_admin === true && u.status === 'active').length;
      return { rows: [{ n }] };
    }

    // 切片 1（迁移 0064）：roles 表的最小建模（所有 FakePool 子类共享）。
    if (/\bFROM roles\b|\bINSERT INTO roles\b|\bUPDATE roles\b|\bDELETE FROM roles\b/.test(sql)) {
      // 切片 6：默认角色解析带 is_admin 谓词（`name='fde' AND is_admin=false` / `name='admin' AND is_admin=true`）。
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
      if (sql.includes('SELECT 1 FROM roles WHERE name = $1')) {
        const r = this.roles.find((x) => x.name === params[0] && (params.length < 2 || x.id !== params[1]));
        return { rows: r ? [{ '?column?': 1 }] : [] };
      }
      if (/DELETE FROM roles WHERE id = \$1/.test(sql)) {
        const idx = this.roles.findIndex((x) => x.id === params[0]);
        if (idx >= 0) this.roles.splice(idx, 1);
        return { rows: [], rowCount: idx >= 0 ? 1 : 0 };
      }
      if (/FROM roles WHERE id = \$1|FROM roles WHERE name = \$1/.test(sql)) {
        const byName = /WHERE name = \$1/.test(sql);
        const r = byName ? this.roles.find((x) => x.name === params[0]) : this.roles.find((x) => x.id === params[0]);
        return { rows: r ? [{ id: r.id, name: r.name, display_name: r.display_name, is_admin: r.is_admin }] : [] };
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
        Object.assign(r, { name: params[1], display_name: params[2], description: params[3], is_admin: params[4] === true, updated_at: new Date() });
        return { rows: [{ id: r.id, name: r.name, display_name: r.display_name, description: r.description, is_admin: r.is_admin, created_at: r.created_at, updated_at: r.updated_at }] };
      }
      // 带统计的 listRoles
      return {
        rows: this.roles.map((r) => ({
          ...r,
          user_count: this.users.filter((u) => this.roleFields(u).role_id === r.id).length,
          mcp_grant_count: 0,
        })),
      };
    }

    // #1011：管理员开户/改号的**按名占用预检**（`SELECT 1 FROM users WHERE lower(login|email) = lower($1)`，
    // 重激活/改号时带 `AND id <> $2`）。以前基类不建模它 ⇒ 各测试文件各自补、补不到就静默回空
    //（= “永远不撞”，在单测里根本测不出大小写无关）。现在基类统一按小写比建模。
    // ❗ 必须排在下面 authenticate 那条**之前**：占用查询的字面同样含 `FROM users WHERE lower(login) = lower($1)`，
    // 晚一步就会被那条分支当“查活跃用户”接走、回错形状。
    if (sql.includes('SELECT 1 FROM users WHERE lower(login) = lower($1)')
        || sql.includes('SELECT 1 FROM users WHERE lower(email) = lower($1)')) {
      const byLogin = sql.includes('lower(login)');
      const needle = String(params[0] ?? '').toLowerCase();
      const excludeId = params.length > 1 ? params[1] : undefined;
      const hit = this.users.some((u) => (excludeId === undefined || u.id !== excludeId)
        && (byLogin
          ? typeof u.login === 'string' && u.login.toLowerCase() === needle
          : typeof u.email === 'string' && u.email.toLowerCase() === needle));
      return { rows: hit ? [{ '?column?': 1 }] : [] };
    }

    // #1034 `findAccountForReset`：重设口令按名取账号。**排在下面 authenticate 那条之前**，
    // 因为那条无条件只回 `status='active'`（既有简化，`api-tokens` 等调用方依赖它），而本条 SQL
    // **没写**状态谓词 ⇒ 停用账号也要回行：HTTP 层要靠「有行但 status≠active」在审计里区分 reason，
    // 对外仍给同一个 200（防枚举）。在假库里被提前分流 = `account_disabled` 这条分支永不可达。
    if (sql.includes('SELECT id, login, email, status, locale')
        && sql.includes('FROM users WHERE lower(login) = lower($1)')) {
      const login = String(params[0] ?? '').toLowerCase();
      const u = this.users.find((x) => typeof x.login === 'string' && x.login.toLowerCase() === login);
      if (!u) return { rows: [], rowCount: 0 };
      // 按 SQL 的列清单投影（同族红线：产品侧漏选一列就必须看得见）。
      const m = /SELECT ([\s\S]*?) FROM users WHERE lower\(login\)/.exec(sql);
      const cols = (m?.[1] ?? 'id, login, email, status, locale').split(',').map((c) => c.trim());
      const projected = {};
      for (const c of cols) if (Object.hasOwn(u, c)) projected[c] = u[c];
      return { rows: [projected], rowCount: 1 };
    }

    if (sql.includes('FROM users') && sql.includes('WHERE lower(u.login) = lower($1)')) {
      const login = String(params[0] ?? '').toLowerCase();
      const u = this.users.find((x) => x.login.toLowerCase() === login && x.status === 'active');
      if (!u) return { rows: [] };
      const m = /SELECT ([\s\S]*?) FROM users/.exec(sql);
      if (!m) return { rows: [u] };
      const full = { ...u, ...this.roleFields(u) };
      const cols = m[1].split(',').map((c) => {
        const t = c.trim();
        const as = /\s+AS\s+(\w+)$/i.exec(t);
        return as ? as[1] : t.split('.').pop();
      });
      const projected = {};
      for (const c of cols) if (Object.hasOwn(full, c)) projected[c] = full[c];
      return { rows: [projected] };
    }

    // authenticate：按 login 查活跃用户（#1011 后 SQL 走 `lower(login) = lower($1)` ⇒ fake 同步按小写比）。
    if (sql.includes('FROM users WHERE lower(login) = lower($1)')) {
      const login = String(params[0] ?? '').toLowerCase();
      const u = this.users.find((x) => x.login.toLowerCase() === login && x.status === 'active');
      // #472 合并注记：两边都在修同一类问题——**fake 必须按 SQL 的列清单回列**，不许用整行兼平。
      // origin/main 那版（#449 回归）把投影做成通用的（从 SELECT 里解析列名），比本分支原来的
      // 单列 `projectFileUpload` 更强 ⇒ 这里取通用版；`projectFileUpload` 仍服务另外三处分支
      // （loadActiveUser / verifyTotpForUser / findSessionUser），那三处 origin/main 没动。
      if (!u) return { rows: [] };
      // **按 SQL 的列清单投影**（#449 回归）：真 PG 只回 SELECT 里点名的列，
      // 而过去这里直接回整行 ⇒ 「SELECT 漏掉 mail_otp_enabled」这类 bug 在单测里永远看不见
      // （生产上 `row.mail_otp_enabled` 恒 undefined ⇒ per-user 邮件验证码开关整条死掉）。
      // 同理覆盖 #472 的 `file_upload_enabled`：漏选该列 ⇒ 行里没有它 ⇒ `=== true` 得 false ⇒ 用例红。
      const m = /SELECT ([\s\S]*?) FROM users WHERE lower\(login\)/.exec(sql);
      if (!m) return { rows: [u] };
      const cols = m[1].split(',').map((c) => {
        const t = c.trim();
        const as = /\s+AS\s+(\w+)$/i.exec(t);
        return as ? as[1] : t.split('.').pop();
      });
      const projected = {};
      for (const c of cols) if (Object.hasOwn(u, c)) projected[c] = u[c];
      return { rows: [projected] };
    }

    // #1087：管理员 `resetUserPassword` 的前置查行（存在性 + 回 id/login 供审计）。此前只有
    //   admin.test.js / must-change-password.test.js 自己那份 subclass fake 认它，公共 fake 不认
    //   ⇒ 默认回空行 ⇒ 「管理员重设」在只用 FakePool 的用例里恒为 404，#2 的判据无法表达。
    //   锁死整句开头（按 SQL 说的做），免得日后加列时静默失配又退回“永远不存在”。
    if (/^SELECT id, login FROM users WHERE id = \$1\b/.test(sql.trimStart())) {
      const u = this.users.find((x) => x.id === params[0]);
      return { rows: u ? [{ id: u.id, login: u.login }] : [], rowCount: u ? 1 : 0 };
    }
    // #1087：自助改密 `changeOwnPassword` 验旧口令的那一条（要 `password_hash`）。
    //   同理锁开头；带 `status = 'active'` 就按真表那样只认 active 行。
    if (/^SELECT id, login, password_hash, auth_source FROM users WHERE id/.test(sql.trimStart())) {
      const u = this.users.find((x) => x.id === params[0]
        && (!/status\s*=\s*'active'/.test(sql) || x.status === 'active'));
      return {
        rows: u ? [{ id: u.id, login: u.login, password_hash: u.password_hash, auth_source: u.auth_source }] : [],
        rowCount: u ? 1 : 0,
      };
    }

    // hasTotpEnrollment：NULL 与空字符串均表示未注册。
    if (sql.includes("SELECT 1 FROM users WHERE id") && sql.includes("NULLIF(totp_secret, '') IS NOT NULL")) {
      const userId = params[0];
      const u = this.users.find(
        (x) => x.id === userId && x.status === 'active' && x.totp_secret != null && x.totp_secret !== '',
      );
      return { rows: u ? [{ '?column?': 1 }] : [] };
    }

    // loadActiveUser / verifyTotpForUser（切片 1 后都改走 `FROM users u JOIN roles r … WHERE u.id = $1`）。
    if ((/FROM users(?: u)? JOIN roles r ON r\.id = u\.role_id\s+WHERE u\.id = \$1/.test(sql) || sql.includes('FROM users WHERE id'))
        && sql.includes('must_change_password') && !sql.includes('totp_secret')) {
      const userId = params[0];
      const u = this.users.find((x) => x.id === userId && x.status === 'active');
      if (!u) return { rows: [] };
      return {
        rows: [{
          id: u.id,
          login: u.login,
          display_name: u.display_name,
          ...this.roleFields(u),
          fde_name: u.fde_name,
          auth_source: u.auth_source,
          email: u.email ?? null,
          must_change_password: u.must_change_password === true,
          // #1031 第 1 片：`loadActiveUser` 的 SELECT 里带 `locale`（生产 `auth.js:317`），重发路径靠它
          // 定发信语言。漏投影这一列 ⇒ `loaded.user.locale` 恒 undefined ⇒ 账号语言整条失效而用例看不见。
          locale: u.locale ?? null,
          // #472：同上（`loadActiveUser` 的 SELECT）。
          ...this.projectFileUpload(sql, u),
          // feat-261110-02：同理（第二步与审计要读这一位）。
          ...this.projectTotpLogin(sql, u),
        }],
      };
    }

    // #1214 片 1b：`loadLoginPolicyState`（第二/三步在事务里用「当刻事实」重算 required）。
    //   锁在 `has_totp_enrollment` 这个别名上：只有这一条查询会点它的名（同理：产品漏写这一列 ⇒
    //   这里回归普通分支 ⇒ `has_totp_enrollment` 恒 undefined ⇒ 用例看得见）。
    if (sql.includes('FROM users WHERE id') && sql.includes('has_totp_enrollment')) {
      const userId = params[0];
      const u = this.users.find((x) => x.id === userId && x.status === 'active');
      if (!u) return { rows: [] };
      return {
        rows: [{
          email: u.email ?? null,
          mail_otp_enabled: u.mail_otp_enabled === true,
          totp_login_enabled: u.totp_login_enabled !== false,
          password_login_enabled: u.password_login_enabled !== false,
          auth_policy_epoch: Number(u.auth_policy_epoch ?? 0),
          has_totp_enrollment: u.totp_secret != null && u.totp_secret !== '',
        }],
      };
    }

    // 切片 1（迁移 0064）：`updateUser` 的**锁内预读**（`FROM users JOIN roles r ON r.id = users.role_id
    // WHERE users.id = $1 FOR UPDATE OF users`，选的是 users.* + `r.name AS role_name` + `r.is_admin`）。
    //   按 SQL 说的做：行里的 `role_id` / `role_name` / `is_admin` 一定来自 `roleFields(u)`（角色真值），
    //   只有 SQL 里点了 `has_totp_enrollment` 才给这一别名（产品漏写 ⇒ 合取模型算错）。
    if (/FROM users JOIN roles r ON r\.id = users\.role_id\s+WHERE users\.id = \$1/.test(sql)) {
      const userId = params[0];
      const u = this.users.find((x) => x.id === userId);
      if (!u) return { rows: [] };
      return {
        rows: [{
          ...u,
          ...this.roleFields(u),
          ...(sql.includes('has_totp_enrollment')
            ? { has_totp_enrollment: u.totp_secret != null && u.totp_secret !== '' }
            : {}),
          ...this.projectFileUpload(sql, u),
          ...this.projectTotpLogin(sql, u),
        }],
      };
    }

    // verifyTotpForUser：按 id 查活跃用户（含 totp_secret/last_totp_step）
    if ((/FROM users(?: u)? JOIN roles r ON r\.id = u\.role_id\s+WHERE u\.id = \$1/.test(sql) || sql.includes('FROM users WHERE id'))
        && sql.includes('totp_secret') && !sql.includes('has_totp_enrollment')) {
      const userId = params[0];
      const u = this.users.find((x) => x.id === userId && x.status === 'active');
      // #472：同上（`verifyTotpForUser` 的 SELECT）。
      return { rows: u ? [{ ...u, ...this.roleFields(u), ...this.projectFileUpload(sql, u) }] : [] };
    }

    // createPendingToken
    if (sql.includes('INSERT INTO login_pending')) {
      const [userId, tokenHash, createdAt, expiresAt] = params;
      // #1087 阻断项 #1：**按 SQL 说的做**——只有列清单里真的写了 `auth_epoch` 才落这一列。
      //   产品漏写 ⇒ pending 行不带版本号 ⇒ consumePendingToken 带回 0 ⇒ 建会话按 0 比 ⇒ 竞态用例转红。
      //   两种形状：`$n` 参数（登录路径携带**口令那一刻**的版本号）与 `(SELECT auth_epoch FROM users …)`
      //   子查询（非登录旧调用点，现读当前值）——后者按用户当前 auth_epoch 落值。
      // #1214 片 1a：同一口径推广到 `auth_policy_epoch` 与 `verified_factors`（同一个 `insertColumnValue`）。
      const userFor = () => this.users.find((x) => x.id === userId);
      const row = {
        user_id: userId, token_hash: tokenHash, created_at: createdAt, expires_at: expiresAt, used_at: null,
      };
      for (const col of ['auth_epoch', 'auth_policy_epoch', 'verified_factors']) {
        const v = insertColumnValue(sql, col, params, userFor);
        if (v !== undefined) row[col] = v;
      }
      this.pending.push(row);
      return { rows: [] };
    }

    // findPendingUser：非消费读取（过期/已用拒绝）
    // #1219 片 3a：返回形状扩成 `{ userId, authPolicyEpoch }`——SQL 里写了 `auth_policy_epoch` 才回这一列
    //   （产品漏选列 ⇒ 恒 undefined ⇒ `Number(?? 0)` 归 0 ⇒ 「发码前校验策略版本」的用例会红）。
    if (sql.includes('FROM login_pending') && sql.includes('SELECT user_id')) {
      const [tokenHash, now] = params;
      const p = this.pending.find(
        (x) => x.token_hash === tokenHash && x.used_at === null && new Date(x.expires_at) > new Date(now),
      );
      if (!p) return { rows: [] };
      return {
        rows: [{
          user_id: p.user_id,
          ...(sql.includes('auth_policy_epoch') ? { auth_policy_epoch: Number(p.auth_policy_epoch ?? 0) } : {}),
        }],
      };
    }

    // #1034 #3：重设口令事务里作废该用户全部**未消费**的待决登录（按 `user_id` 命中，非 token_hash）。
    //   必须排在下面 consumePendingToken 那条**之前**：那条把 `params[0]` 当 token_hash 解读，会把这条误接走。
    //   事务内的写要登记 `_txUndo`（fix#6「审计写失败⇒全回滚」要求回滚后 pending 仍未消费）。
    if (sql.includes('UPDATE login_pending SET used_at') && sql.includes('user_id = $1')) {
      const [userId, now] = params;
      let n = 0;
      for (const p of this.pending) {
        if (p.user_id === userId && p.used_at === null) {
          const before = p.used_at;
          p.used_at = now;
          n += 1;
          if (this._txUndo) this._txUndo.push(() => { p.used_at = before; });
        }
      }
      return { rows: [], rowCount: n };
    }

    // #1214 片 1a：`recordVerifiedFactor` —— 单条原子 UPDATE 把 factor 并进 `verified_factors`。
    //   必须排在 consumePendingToken 那条**之前**：那条把 `params[0]` 当 token_hash、且只认 `SET used_at`；
    //   这里认的是「`UPDATE login_pending` + 提到 `verified_factors`」。
    //   fake 红线「按 SQL 说的做」：
    //     · 去重那一半（`(',' || verified_factors || ',') LIKE …`）**写在 SQL 里才算**——
    //       产品把那半句删掉/写错 ⇒ 这里就无脑追加 ⇒ 重复项看得见 ⇒ 去重用例红；
    //     · 谓词 `used_at IS NULL AND expires_at > $n` 在 SQL 里就真校验（过期/已消费 ⇒ 命中 0 行）；
    //     · RETURNING 里点了哪一列才回哪一列（漏 `auth_policy_epoch` 之类 ⇒ 产品侧拿到的恒 undefined）。
    //   ⚠ 判据必须锁在 **SET 子句**上（`SET verified_factors = …`）：consumePendingToken 的 `RETURNING`
    //   里也点了 `verified_factors`，按 `includes('verified_factors')` 会把那条误接走（它才是后面那条）。
    if (/\bUPDATE\s+login_pending\b/i.test(sql) && /\bSET\s+verified_factors\b/i.test(sql)) {
      const [tokenHash, factor, now] = params;
      const p = this.pending.find(
        (x) => x.token_hash === tokenHash && x.used_at === null && new Date(x.expires_at) > new Date(now),
      );
      if (!p) return { rows: [], rowCount: 0 };
      const cur = typeof p.verified_factors === 'string' ? p.verified_factors : '';
      const before = cur;
      const guardsDedupe = /LIKE/i.test(sql) && /\|\|\s*','/.test(sql);
      const already = cur.split(',').includes(factor);
      if (cur === '') p.verified_factors = factor;
      else if (!(guardsDedupe && already)) p.verified_factors = `${cur},${factor}`;
      if (this._txUndo) this._txUndo.push(() => { p.verified_factors = before; });
      const returning = /RETURNING([\s\S]*)$/i.exec(sql)?.[1] ?? '';
      const row = {};
      if (/\buser_id\b/.test(returning)) row.user_id = p.user_id;
      if (/\bverified_factors\b/.test(returning)) row.verified_factors = p.verified_factors;
      if (/\bauth_epoch\b/.test(returning)) row.auth_epoch = Number(p.auth_epoch ?? 0);
      if (/\bauth_policy_epoch\b/.test(returning)) row.auth_policy_epoch = Number(p.auth_policy_epoch ?? 0);
      return { rows: [row], rowCount: 1 };
    }

    // consumePendingToken：单次消费 + 过期校验
    if (sql.includes('UPDATE login_pending SET used_at')) {
      const [tokenHash, now] = params;
      const p = this.pending.find(
        (x) => x.token_hash === tokenHash && x.used_at === null && new Date(x.expires_at) > new Date(now),
      );
      if (!p) return { rows: [] };
      p.used_at = now;
      // #1087 阻断项 #1：`RETURNING` 里点了 `auth_epoch` 才回这一列（同一条 fake 红线：漏选列必须看得见）。
      //   产品侧靠它拿到**第一步那刻**的版本号去建会话；fake 直接透传 pending 行里携带来那一版。
      return {
        rows: [{
          user_id: p.user_id,
          ...(/\bauth_epoch\b/.test(sql) ? { auth_epoch: Number(p.auth_epoch ?? 0) } : {}),
          // #1214 片 1a：同理，RETURNING 里点了 `verified_factors` / `auth_policy_epoch` 才回这两列。
          ...(/\bverified_factors\b/.test(sql) ? { verified_factors: p.verified_factors ?? '' } : {}),
          ...(/\bauth_policy_epoch\b/.test(sql) ? { auth_policy_epoch: Number(p.auth_policy_epoch ?? 0) } : {}),
        }],
      };
    }

    // verifyTotpForUser：原子推进 last_totp_step
    if (sql.includes('UPDATE users SET last_totp_step')) {
      const [userId, step] = params;
      const u = this.users.find((x) => x.id === userId);
      if (!u) return { rows: [] };
      const last = u.last_totp_step == null ? null : Number(u.last_totp_step);
      if (last === null || last < Number(step)) {
        u.last_totp_step = Number(step);
        if (this._txUndo) this._txUndo.push(() => { u.last_totp_step = last; });
        return { rows: [{ id: userId }] };
      }
      return { rows: [] };
    }

    // #1082 `createSession` 的**条件插入**：一条 INSERT…SELECT，谓词命中才插。
    //   #1219 片 3a：产品侧只剩这一条（两个版本号均必填，不再有 VALUES 裸插的旧分支），这里是唯一的建会话分支。
    //   「按 SQL 说的做」：只有当 SQL 真的写了 `u.auth_epoch = $7` 才据此判命中；产品若把这半句删了
    //   （变异验证），这里就无条件插 ⇒ rowCount:1 ⇒ createSession 返回会话而非 null ⇒ 竞态用例转红。
    if (sql.includes('INSERT INTO login_sessions') && sql.includes('FROM users u')) {
      const [userId, tokenHash, createdAt, expiresAt, , , authEpoch, authPolicyEpoch] = params;
      const u = this.users.find((x) => x.id === userId);
      const gatesOnEpoch = /u\.auth_epoch\s*=\s*\$7/.test(sql);
      // #1214 片 1a：「按 SQL 说的做」同理——SQL 里真的写了 `u.auth_policy_epoch = $8` 才校这一道。
      //   产品若把那半句删了（变异验证）⇒ 这里不校 ⇒ 策略变更后的条件插入照命中 ⇒ 用例转红。
      const gatesOnPolicy = /u\.auth_policy_epoch\s*=\s*\$8/.test(sql);
      if (u
        && (!gatesOnEpoch || Number(u.auth_epoch ?? 0) === Number(authEpoch))
        && (!gatesOnPolicy || Number(u.auth_policy_epoch ?? 0) === Number(authPolicyEpoch))) {
        const s = {
          id: 's' + (this.sessions.length + 1),
          user_id: userId,
          token_hash: tokenHash,
          created_at: createdAt,
          expires_at: expiresAt,
          last_seen_at: createdAt,
          revoked_at: null,
          // #1087 应修项 #3：会话行的 `auth_epoch` 也只「按 SQL 说的做」——列清单里写了才落值（产品写的是 `$7`）。
          //   产品漏写 ⇒ 会话不带版本号 ⇒ 读取时被 `s.auth_epoch = u.auth_epoch` 拒掉（真实库里也是这个方向）。
          ...(/INSERT INTO login_sessions \([^)]*\bauth_epoch\b/i.test(sql) ? { auth_epoch: Number(authEpoch ?? 0) } : {}),
        };
        this.sessions.push(s);
        return { rows: [{ id: s.id }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    // findSessionUser：过期 + 吊销 + 用户 active 全真校验
    if (sql.includes('FROM login_sessions s') && sql.includes('JOIN users')) {
      const [tokenHash, now] = params;
      const s = this.sessions.find(
        (x) => x.token_hash === tokenHash && x.revoked_at === null && new Date(x.expires_at) > new Date(now),
      );
      if (!s) return { rows: [] };
      const u = this.users.find((x) => x.id === s.user_id && x.status === 'active');
      if (!u) return { rows: [] };
      // #1087 应修项 #3（**写偏斜的正面防线**）：SQL 里写了 `s.auth_epoch = u.auth_epoch` 才校这一道。
      //   「按 SQL 说的做」：产品删掉那半句（变异验证）⇒ 带旧版本号的会话照样能读出 ⇒ #3 用例转红。
      if (/s\.auth_epoch\s*=\s*u\.auth_epoch/.test(sql)
          && Number(s.auth_epoch ?? 0) !== Number(u.auth_epoch ?? 0)) {
        return { rows: [] };
      }
      return {
        rows: [
          {
            id: u.id,
            login: u.login,
            display_name: u.display_name,
            role_id: this.roleFields(u).role_id,
            role: this.roleFields(u).role_name,
            role_name: this.roleFields(u).role_name,
            is_admin: this.roleFields(u).is_admin,
            fde_name: u.fde_name,
            auth_source: u.auth_source,
            status: u.status,
            // #255：受限会话门的判据就读这一列。**按 SQL 说的做**：SELECT 里没这一列
            // 就不回这一列（=> 产品代码 `=== true` 得 false）⇒ 实现漏选这一列时门会失效、用例会红，
            // 而不是由 fake 好心兼平。没声明该列的 users 行一律按 false（不被要求改密）。
            must_change_password: sql.includes('must_change_password') ? u.must_change_password === true : undefined,
            session_id: s.id,
            expires_at: s.expires_at,
            last_seen_at: s.last_seen_at,
            // #472：同上（`findSessionUser` 的 SELECT 里写的是 `u.file_upload_enabled`）。
            ...this.projectFileUpload(sql, u),
            // #828 P1：同上口径（`findSessionUser` 的 SELECT 里写的是 `u.locale`）。SQL 里没这一列
            // 就不回（=> 产品代码 `row.locale ?? null` 得 null），实现漏选这一列时用例会红，不由 fake 兼平。
            ...this.projectLocale(sql, u),
          },
        ],
      };
    }

    // renewSession：滚动续期（距上次续期超阈值才写库；last_seen_at=本次活动时间，expires_at=本次活动+TTL）
    if (sql.includes('UPDATE login_sessions') && sql.includes('last_seen_at <')) {
      const [sessionId, expiresAt, lastSeenAt, cutoff] = params;
      const s = this.sessions.find(
        (x) => x.id === sessionId && x.revoked_at === null && new Date(x.last_seen_at) < new Date(cutoff),
      );
      if (!s) return { rows: [] };
      s.expires_at = expiresAt;
      s.last_seen_at = lastSeenAt;
      return { rows: [{ expires_at: expiresAt }] };
    }

    // ---- #1034：自助重设口令（password_reset_codes + 重设事务的三条写） ----
    // 整个块必须排在下面 `revokeSession` 那条**之前**：事务里「全量吊销」的 SQL 也含
    // `UPDATE login_sessions SET revoked_at`，被那条按 `token_hash` 解读的分支接走就会静默不做。
    // 同样严格：没认出来的 `password_reset_codes` SQL 直接炸，不静默空集。

    // 事务①：原子消费（谓词按 SQL 文本真解析——少一条谓词就要有用例变红，同 0026 那条纪律）。
    if (sql.includes('UPDATE password_reset_codes') && sql.includes('code_hash = $3')) {
      const [userId, now, codeHash] = params;
      const requireUnconsumed = sql.includes('consumed_at IS NULL');
      const requireUnexpired = /expires_at\s*>\s*\$2/.test(sql);
      const requireAttemptsLeft = /attempts\s*<\s*max_attempts/.test(sql);
      const row = this.passwordResetCodes.find((x) => x.user_id === userId
        && x.code_hash === codeHash
        && (!requireUnconsumed || x.consumed_at === null)
        && (!requireUnexpired || new Date(x.expires_at) > new Date(now))
        && (!requireAttemptsLeft || x.attempts < x.max_attempts));
      if (!row) return { rows: [], rowCount: 0 };
      const before = row.consumed_at;
      row.consumed_at = now;
      if (this._txUndo) this._txUndo.push(() => { row.consumed_at = before; });
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    // 码错：attempts + 1；达到上限同时作废（与产品 SQL 的 CASE 同语义）。
    if (sql.includes('UPDATE password_reset_codes') && sql.includes('attempts = attempts + 1')) {
      const [id, now] = params;
      const row = this.passwordResetCodes.find((x) => x.id === id && x.consumed_at === null);
      if (!row) return { rows: [], rowCount: 0 };
      row.attempts += 1;
      if (row.attempts >= row.max_attempts) row.consumed_at = now;
      return { rows: [], rowCount: 1 };
    }

    // 按 id 作废（尝试次数用尽时的幂等标记）。
    if (sql.includes('UPDATE password_reset_codes') && sql.includes('WHERE id = $1 AND consumed_at IS NULL')) {
      const [id, now] = params;
      const row = this.passwordResetCodes.find((x) => x.id === id && x.consumed_at === null);
      if (!row) return { rows: [], rowCount: 0 };
      row.consumed_at = now;
      return { rows: [], rowCount: 1 };
    }

    // 重发：作废旧码、保留新码。
    if (sql.includes('UPDATE password_reset_codes') && sql.includes('code_hash <> $3')) {
      const [userId, now, keepCodeHash] = params;
      let n = 0;
      for (const row of this.passwordResetCodes) {
        if (row.user_id === userId && row.consumed_at === null && row.code_hash !== keepCodeHash) {
          row.consumed_at = now;
          n += 1;
        }
      }
      return { rows: [], rowCount: n };
    }

    // 写侧：只接受 sha256 hex（契约是「绝不存明文码」，假库按契约拒明文）。
    if (sql.includes('INSERT INTO password_reset_codes')) {
      const [userId, codeHash, createdAt, expiresAt, maxAttempts, resendCount, ip, ua] = params;
      if (userId == null || userId === '') throw new Error('fake: password_reset_codes.user_id NOT NULL');
      if (!/^[0-9a-f]{64}$/.test(String(codeHash))) throw new Error('fake: code_hash 必须是 sha256 hex（绝不存明文码）');
      if (!Number.isInteger(Number(maxAttempts))) throw new Error('fake: max_attempts NOT NULL');
      const row = {
        id: `prc${this.passwordResetCodes.length + 1}`,
        user_id: userId,
        code_hash: codeHash,
        created_at: createdAt,
        expires_at: expiresAt,
        attempts: 0,
        max_attempts: Number(maxAttempts),
        resend_count: Number(resendCount ?? 0),
        consumed_at: null,
        created_ip: ip ?? null,
        created_ua: ua ?? null,
      };
      this.passwordResetCodes.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    // 校验读：该账号下「最新一条未消费」。
    if (sql.includes('FROM password_reset_codes') && sql.includes('user_id = $1 AND consumed_at IS NULL')) {
      const [userId] = params;
      const rows = this.passwordResetCodes
        .filter((x) => x.user_id === userId && x.consumed_at === null)
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at) || String(b.id).localeCompare(String(a.id)));
      const row = rows[0];
      return {
        rows: row
          ? [{
            id: row.id, code_hash: row.code_hash, expires_at: row.expires_at,
            attempts: row.attempts, max_attempts: row.max_attempts,
          }]
          : [],
        rowCount: row ? 1 : 0,
      };
    }

    if (sql.includes('password_reset_codes')) {
      throw new Error(`fake: 未识别的 password_reset_codes SQL：${sql.replace(/\s+/g, ' ').slice(0, 160)}`);
    }

    // 事务②：本人重设口令。**只认「整条语句就是一条 UPDATE users」**：管理面的改密/重置是
    // `WITH target AS (UPDATE users …), revoked AS (UPDATE login_sessions …) SELECT …` 单语句 CTE，
    // 文本里同样含 `SET password_hash = $2` 与 `must_change_password = false` —— 不锁死开头就会把
    // 那条 CTE 抢走（既有假库对它是「不识别 ⇒ 空行」，管理面据此报 401；改了就是改既有行为）。
    // 也不认 `must_change_password = true`（管理员重置），两边形状不同 ⇒ 既有管理台用例一字不变。
    if (sql.trimStart().startsWith('UPDATE users')
        && sql.includes('SET password_hash = $2') && /must_change_password\s*=\s*false/.test(sql)) {
      const [userId, passwordHash] = params;
      const requireActive = /status\s*=\s*'active'/.test(sql);
      const u = this.users.find((x) => x.id === userId && (!requireActive || x.status === 'active'));
      if (!u) return { rows: [], rowCount: 0 };
      // #1082：口令重设那条 UPDATE 若带了 `auth_epoch = auth_epoch + 1`，就据此 bump（「按 SQL 说的做」）；
      //   管理员重置那条 SQL 不带这半句 ⇒ auth_epoch 不动，形状与既有用例逐字不变。回滚一并撤销。
      const bumpEpoch = /auth_epoch\s*=\s*auth_epoch\s*\+\s*1/.test(sql);
      const before = { password_hash: u.password_hash, must_change_password: u.must_change_password, auth_epoch: u.auth_epoch };
      u.password_hash = passwordHash;
      u.must_change_password = false;
      if (bumpEpoch) u.auth_epoch = Number(u.auth_epoch ?? 0) + 1;
      if (this._txUndo) this._txUndo.push(() => { u.password_hash = before.password_hash; u.must_change_password = before.must_change_password; u.auth_epoch = before.auth_epoch; });
      return { rows: [{ id: u.id, login: u.login }], rowCount: 1 };
    }

    // #1087 阻断项 #2 `auth.bumpAuthEpoch`：口令变更 → 版本号 +1。**按 SQL 说的做**：SQL 里没有
    //   `auth_epoch = auth_epoch + 1` 就不 bump ⇒「某一处漏了 bump」的变异用例直接转红。
    //   排在事务②那条之后（那条认 `SET password_hash = $2`，与这条的窄形状不互掠）；事务内登记撤销账。
    if (sql.trimStart().startsWith('UPDATE users')
        && /auth_epoch\s*=\s*auth_epoch\s*\+\s*1/.test(sql) && !sql.includes('SET password_hash')) {
      const u = this.users.find((x) => x.id === params[0]);
      if (!u) return { rows: [], rowCount: 0 };
      const before = u.auth_epoch;
      u.auth_epoch = Number(u.auth_epoch ?? 0) + 1;
      if (this._txUndo) this._txUndo.push(() => { u.auth_epoch = before; });
      return { rows: [{ auth_epoch: u.auth_epoch }], rowCount: 1 };
    }

    // #1087：管理员 `resetUserPassword` 由单语句 CTE 改成**显式事务**后，这条是裸的 `UPDATE users`
    //   （`must_change_password = true`，与自助改密那条同族）。假库以前只认 CTE 形状（不识别 ⇒ 空行），
    //   现在必须自己接住：否则管理员重设在用例里恒为 404，「重置后旧 pending 作废」这类判据无法表达。
    if (sql.trimStart().startsWith('UPDATE users')
        && sql.includes('SET password_hash = $2') && /must_change_password\s*=\s*true/.test(sql)) {
      const [userId, passwordHash] = params;
      const u = this.users.find((x) => x.id === userId && (/status\s*=\s*'active'/.test(sql) ? x.status === 'active' : true));
      if (!u) return { rows: [], rowCount: 0 };
      const before = { password_hash: u.password_hash, must_change_password: u.must_change_password };
      u.password_hash = passwordHash;
      u.must_change_password = true;
      if (this._txUndo) {
        this._txUndo.push(() => { u.password_hash = before.password_hash; u.must_change_password = before.must_change_password; });
      }
      return { rows: [{ id: u.id, login: u.login }], rowCount: 1 };
    }

    // 事务③：全量吊销该用户的会话（与管理员重置同口径：旧口令的副本必须当场失效）。
    // 同样锁死开头：admin 的 CTE 里那句 `UPDATE login_sessions` 缩在 WITH 子句里，不该被这里接走。
    if (sql.trimStart().startsWith('UPDATE login_sessions')
        && sql.includes('SET revoked_at = now()') && sql.includes('user_id = $1')) {
      const [userId, excludeSessionId] = params;
      // #1087（自助改密 §2.6a）：SQL 写了 `id <> $2` 就必须**留下当前会话**（按 SQL 说的做）。
      //   产品漏了这半句 ⇒ 当前会话也被吊销 ⇒「改完密当前会话仍可用」的用例转红。
      const excludesCurrent = /\bid\s*<>\s*\$2/.test(sql);
      const hit = this.sessions.filter((x) => x.user_id === userId && x.revoked_at === null
        && !(excludesCurrent && x.id === excludeSessionId));
      for (const s of hit) s.revoked_at = new Date();
      if (this._txUndo && hit.length > 0) {
        this._txUndo.push(() => { for (const s of hit) s.revoked_at = null; });
      }
      return { rows: [], rowCount: hit.length };
    }

    // #1087 阻断项 #2（自助改密的「保留当前会话」靠这一笔成立）：把当前会话行的版本号刷成 bump 后的新值
    //   = 同一枚 token **随新 epoch 重签**。按 SQL 说的做：产品漏这一笔 ⇒ 当前会话带旧版本号
    //   ⇒ 被 `findSessionUser` 的 `s.auth_epoch = u.auth_epoch` 拒掉 ⇒ §2.6a 用例转红（而不是假绿）。
    if (sql.trimStart().startsWith('UPDATE login_sessions SET auth_epoch')) {
      const [sessionId, authEpoch] = params;
      const s = this.sessions.find((x) => x.id === sessionId
        && (!/revoked_at\s+IS\s+NULL/.test(sql) || x.revoked_at === null));
      if (!s) return { rows: [], rowCount: 0 };
      const before = s.auth_epoch;
      s.auth_epoch = Number(authEpoch ?? 0);
      if (this._txUndo) this._txUndo.push(() => { s.auth_epoch = before; });
      return { rows: [], rowCount: 1 };
    }

    // revokeSession（#429 后是实现里的同语句 CTE：吊销会话 + 按 login_session_id 血缘撤 active 预览 grant）。
    // fake 按 SQL 说的做：血缘谓词从 SQL 文本里认（只撤 active，撤 used 就是篡改历史 #252）。
    if (sql.includes('UPDATE login_sessions SET revoked_at')) {
      const [tokenHash] = params;
      const s = this.sessions.find((x) => x.token_hash === tokenHash && x.revoked_at === null);
      if (s) {
        s.revoked_at = new Date();
        if (sql.includes('UPDATE preview_grants')) {
          if (!sql.includes("state = 'active'")) {
            throw new Error('fake：revokeSession 的预览回收必须只撤 state = active（#252 口径）');
          }
          for (const g of this.grants ?? []) {
            if (g.state === 'active' && g.login_session_id === s.id) {
              g.state = 'revoked';
              g.revoked_at = g.revoked_at ?? new Date();
            }
          }
        }
      }
      return { rows: [] };
    }

    // ---- #698b：保存 = **一个事务**（`BEGIN` → `SELECT … FOR UPDATE` → upsert → 审计 → `COMMIT`）----
    // 旧版这里是一条 `WITH prev … upd … aud` 的 CTE 语句（`SAVE_SQL`），fake 在这一条语句里一次性做完
    // 「读旧值 + 写设置 + 写审计」。产品侧改成事务后，那套模拟整块作废：
    //   * 「同一语句内 `FOR UPDATE` 看不见本语句要改的行」（上一版硬闸的依据）不再是产品形状；
    //   * `previous_*` 由 JS 单点派生，fake 不再自己算一份区间判定（那正是"比产品更宽容"的第二套策略）；
    //   * 原子性改由 `connect()` 里的**撤销账**表达（`ROLLBACK` ⇒ 写回去，见那里）。
    // 留下的只有两条**形状闸**（都比真库松，不在 fake 里判语义）：
    //   ① `FOR UPDATE` 不许出现在 upsert 那条语句里（`INSERT INTO upload_settings` 分支）；
    //   ② `upload_settings` 的审计必须落在事务里（`INSERT INTO audit_log` 分支）。
    // ⚠ **fake 不模拟行锁与可见性**：并发保存的链（谁记谁的旧值）在 fake 里没有意义，判据在
    //   `portal/test/upload-settings-real-db.test.js`。在 fake 上测并发 = 拿 fake 的调度当 PG 的语义。
    // audit（best-effort；`auth.audit` 与 #698b 的保存事务都走这一条）
    if (sql.includes('INSERT INTO audit_log')) {
      // 形状闸（#698b）：一条语句同时写两张表 = 上一版 `SAVE_SQL` 那条 CTE（硬口径 6 已作废），
      // 在这里挡下来比“诚 quietly 吞掉 upsert”好：不挡的话设置没改、只多一条审计，用例却绿。
      if (sql.includes('INSERT INTO upload_settings')) {
        throw new Error('fake：写设置与写审计必须是**事务里的两条语句**（硬口径 6）；'
          + '一条语句同时写两张表是上一版的 CTE 形状（#698：它既拿不到行锁又看不见本语句要改的那行）');
      }
      const [actorId, action, target, details] = params;
      // 形状闸（#698b，对应硬口径 6「审计与设置同生共死」）：`upload_settings` 的审计必须落在事务里。
      // 真库允许审计在事务外插（不报），所以这道闸**只为这一张表的审计服务**——其它 action 走
      // `auth.audit`（本就无事务）⇒ 不管。拿不到事务上下文 = 产品把审计挪到了 COMMIT 之后。
      if (target === 'upload_settings' && !this._txUndo) {
        throw new Error('fake：upload_settings 的审计必须在 `BEGIN`…`COMMIT` 之间（硬口径 6）；'
          + '事务外写审计就是「设置已生效而审计一行没有」那个窗口（#698 活二）');
      }
      if (this.failAudit) throw new Error('fake：audit_log 写入失败（注入）');
      const row = { actor_id: actorId, action, target, details };
      this.audit.push(row);
      // 事务里插的审计 → 记一条撤销（`ROLLBACK` 只摸本事务插的那几行，按对象身份删，
      // 不会误删同期另一条路径（如 `auth.audit`）插的无辜行）。
      if (this._txUndo) {
        this._txUndo.push(() => {
          const i = this.audit.indexOf(row);
          if (i >= 0) this.audit.splice(i, 1);
        });
      }
      // `rowCount: 1` 是真库形状（单行 INSERT）：产品侧拿它当「审计必须落一行」的闸（US-21 同族）。
      return { rows: [], rowCount: 1 };
    }

    // ---- #449：邮件通道配置（mail_settings 单行表） ----
    // 写侧（管理台 PUT）：**单条 upsert**，按 SQL 文本真模拟——不把新 SQL 当未知放行。
    // 同时把迁移 0026 的两条约束当 DB 事实执行：① 只能有一行（id = 1）；② `transport='smtp'` 时
    // host/from 必须非空（半套配置不许落库）。产品侧校验漏了这两条时这里会炸 ⇒ 用例变红而不是静默绿。
    if (sql.includes('INSERT INTO mail_settings')) {
      if (!/ON CONFLICT \(id\) DO UPDATE/.test(sql)) {
        throw new Error('fake：mail_settings 写入必须是单条 upsert（INSERT … ON CONFLICT (id) DO UPDATE）');
      }
      if (!/VALUES \(1,/.test(sql)) throw new Error('fake：mail_settings 是单行表，插入必须写死 id = 1');
      const [transport, host, port, secure, user, password, from, connMs, greetMs, sockMs, updatedBy] = params;
      if (params.length !== 11) throw new Error(`fake：mail_settings upsert 应带 11 个参数，实际 ${params.length}`);
      if (password !== null && typeof password !== 'string') {
        throw new Error('fake：smtp_password 必须是字符串或 null（键缺席时应回落到原值）');
      }
      if (transport !== 'smtp' && transport !== 'disabled') throw new Error('fake：transport 违反 CHECK 约束');
      if (transport === 'smtp' && (host == null || from == null)) {
        throw new Error('fake：CHECK (transport <> \'smtp\' OR (smtp_host IS NOT NULL AND smtp_from IS NOT NULL)) 被违反');
      }
      this.mailSettings = {
        transport,
        smtp_host: host,
        smtp_port: port,
        smtp_secure: secure,
        smtp_user: user,
        smtp_password: password,
        smtp_from: from,
        connection_timeout_ms: connMs,
        greeting_timeout_ms: greetMs,
        socket_timeout_ms: sockMs,
        updated_at: new Date(),
        updated_by: updatedBy,
      };
      return { rows: [{ ...this.mailSettings }], rowCount: 1 };
    }

    if (sql.includes('FROM mail_settings')) {
      // 回副本：避免产品代码拿到 fake 的内部对象引用后就地改（那会让「没落库」的 bug 测不出来）。
      return { rows: this.mailSettings ? [{ ...this.mailSettings }] : [], rowCount: this.mailSettings ? 1 : 0 };
    }

    // ---- #485 片 A：单文件上传上限（upload_settings 单行表，迁移 0035/0036）----
    // 写侧按 SQL 文本真模拟（ “不把新 SQL 当未知放行”），并把迁移 0035 的两条
    // 约束当 **DB 事实**执行：① 只能有一行（id = 1）；② `CHECK (max_file_bytes > 0)`。
    // 产品侧漏了这两条时 fake 会炸 ⇒ 用例变红，而不是静默存下一个“半个值”。
    if (sql.includes('INSERT INTO upload_settings')) {
      if (!/ON CONFLICT \(id\) DO UPDATE/.test(sql)) {
        throw new Error('fake：upload_settings 写入必须是单条 upsert（INSERT … ON CONFLICT (id) DO UPDATE）');
      }
      if (!/VALUES \(1,/.test(sql)) throw new Error('fake：upload_settings 是单行表，插入必须写死 id = 1');
      // 形状闸（#698b）：`FOR UPDATE` 不许出现在 upsert 那条语句里。真库不报（比它松的不是这条闸，
      // 而是“拿不到旧值”这个事实）：同一条含 data-modifying 的语句里 `FOR UPDATE` 看不见本语句要改的
      // 那行（#698 第一轮实测）⇒ 锁白拿、旧值拿不到。行锁必须在 `PREVIOUS_SQL` 那一条单独语句里。
      if (/\bFOR UPDATE\b/.test(sql)) {
        throw new Error('fake：`FOR UPDATE` 不许嵌在 upsert 语句里（#698：同一条含 data-modifying 的语句里'
          + '它看不见本语句要改的那行）——它必须是事务里单独的那条 SELECT');
      }
      if (params.length !== 2) throw new Error(`fake：upload_settings upsert 应带 2 个参数，实际 ${params.length}`);
      const [maxFileBytes, updatedBy] = params;
      const value = Number(maxFileBytes);
      if (!Number.isFinite(value)) throw new Error('fake：max_file_bytes 是 bigint NOT NULL，不能是 undefined/null/NaN');
      if (value <= 0) throw new Error('fake：CHECK (max_file_bytes > 0) 被违反');
      // 事务里写的 → 记下“怎么写回去”（US-21：审计写不进去 ⇒ 设置一格没变）。
      const before = this.uploadSettings;
      if (this._txUndo) this._txUndo.push(() => { this.uploadSettings = before; });
      this.uploadSettings = { max_file_bytes: value, updated_at: new Date(), updated_by: updatedBy };
      return { rows: [{ ...this.uploadSettings, max_file_bytes: String(value) }], rowCount: 1 };
    }

    // #698b：保存事务的第 1 条 —— 单独一条 `SELECT … FOR UPDATE`（拿锁 + 拿最新已提交值）。
    // fake **不模拟锁**（它只把当前状态回出去），但必须按 SQL 的列清单回列（#472 同一条红线）：
    // 产品要的是 `AS raw`，那它就只拿得 `raw`；漏了别名 ⇒ 拿不到旧值 ⇒ 用例会红，不是被兼平成假绿。
    if (/FROM upload_settings/.test(sql) && /\bFOR UPDATE\b/.test(sql)) {
      const alias = /\bAS\s+(\w+)\s+FROM/i.exec(sql)?.[1] ?? 'max_file_bytes';
      // bigint → 字符串（与下面 `FROM upload_settings` 分支同一理由：不拿驱动默认行为当语义）。
      const raw = this.uploadSettings === null ? null : String(this.uploadSettings.max_file_bytes);
      return { rows: raw === null ? [] : [{ [alias]: raw }], rowCount: raw === null ? 0 : 1 };
    }

    if (sql.includes('FROM upload_settings')) {
      // ⚠ **`max_file_bytes` 回字符串**，这不是手误：它是 `bigint`（int8），node-pg 对 int8 **默认就回
      // 字符串**（不自动转 number，怕超 2^53 丢精度）。fake 必须复制这个形状，否则产品侧一个
      // `Number(row.max_file_bytes)` / `parseInt(row.max_file_bytes)` 的错误在单测里是绿的，到真库上才锈
      // （`parseInt('1e4') === 1` 那族）。
      return {
        rows: this.uploadSettings
          ? [{ ...this.uploadSettings, max_file_bytes: String(this.uploadSettings.max_file_bytes) }]
          : [],
        rowCount: this.uploadSettings ? 1 : 0,
      };
    }

    // ---- #449：登录邮箱验证码（login_email_codes） ----
    // 写侧：只接受 sha256 hex（产品代码的契约是「绝不存明文码」，fake 按契约拒明文）。
    if (sql.includes('INSERT INTO login_email_codes')) {
      // #1219 片 3a-2（D-1）：`adoptEmailCode` 已删 ⇒ 只剩 `createEmailCode` 一种列形
      // （INSERT 里没有 `attempts` 列，新码的尝试预算从 0 起算）。
      const [pendingTokenHash, codeHash, createdAt, expiresAt, maxAttempts, resendCount, ip, ua] = params;
      const attempts = 0;
      if (!/^[0-9a-f]{64}$/.test(String(pendingTokenHash))) throw new Error('fake: pending_token_hash 必须是 sha256 hex');
      if (!/^[0-9a-f]{64}$/.test(String(codeHash))) throw new Error('fake: code_hash 必须是 sha256 hex（绝不存明文码）');
      if (!Number.isInteger(Number(maxAttempts))) throw new Error('fake: max_attempts NOT NULL');
      const row = {
        id: `ec${this.emailCodes.length + 1}`,
        pending_token_hash: pendingTokenHash,
        code_hash: codeHash,
        created_at: createdAt,
        expires_at: expiresAt,
        attempts,
        max_attempts: Number(maxAttempts),
        resend_count: Number(resendCount ?? 0),
        consumed_at: null,
        created_ip: ip ?? null,
        created_ua: ua ?? null,
      };
      this.emailCodes.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    // 校验读：该 pending 下「最新一条未消费」。
    if (sql.includes('FROM login_email_codes') && sql.includes('pending_token_hash = $1 AND consumed_at IS NULL')) {
      const [pendingTokenHash] = params;
      const rows = this.emailCodes
        .filter((x) => x.pending_token_hash === pendingTokenHash && x.consumed_at === null)
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at) || String(b.id).localeCompare(String(a.id)));
      const row = rows[0];
      return {
        rows: row
          ? [{
            id: row.id, code_hash: row.code_hash, expires_at: row.expires_at,
            attempts: row.attempts, max_attempts: row.max_attempts,
          }]
          : [],
        rowCount: row ? 1 : 0,
      };
    }

    // 重发闸门读：该 pending 下「最新一条」（含已消费——冷却按最近一次发信算）。
    if (sql.includes('FROM login_email_codes') && sql.includes('resend_count')) {
      const [pendingTokenHash] = params;
      const rows = this.emailCodes
        .filter((x) => x.pending_token_hash === pendingTokenHash)
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at) || String(b.id).localeCompare(String(a.id)));
      const row = rows[0];
      return {
        rows: row ? [{ id: row.id, resend_count: row.resend_count, created_at: row.created_at }] : [],
        rowCount: row ? 1 : 0,
      };
    }

    // 码错：attempts + 1；达到上限同时作废（与产品 SQL 的 CASE 同语义）。
    if (sql.includes('UPDATE login_email_codes') && sql.includes('attempts = attempts + 1')) {
      const [id, now] = params;
      const row = this.emailCodes.find((x) => x.id === id && x.consumed_at === null);
      if (!row) return { rows: [], rowCount: 0 };
      row.attempts += 1;
      if (row.attempts >= row.max_attempts) row.consumed_at = now;
      return { rows: [], rowCount: 1 };
    }

    // 成功消费：单条原子 UPDATE。谓词**按 SQL 文本真解析**：产品侧少写
    // `AND consumed_at IS NULL` / 少写过期或次数谓词时，fake 必须跟着放宽 ⇒ 「重放保护」这条防线
    // 才在单测里有牙（评审返修 ③ 的变异就落在这里：删掉 consumed_at 谓词必须让重放用例变红）。
    if (sql.includes('UPDATE login_email_codes') && sql.includes('code_hash = $3')) {
      const [pendingTokenHash, now, codeHash] = params;
      const requireUnconsumed = sql.includes('consumed_at IS NULL');
      const requireUnexpired = /expires_at\s*>\s*\$2/.test(sql);
      const requireAttemptsLeft = /attempts\s*<\s*max_attempts/.test(sql);
      const row = this.emailCodes.find((x) => x.pending_token_hash === pendingTokenHash
        && x.code_hash === codeHash
        && (!requireUnconsumed || x.consumed_at === null)
        && (!requireUnexpired || new Date(x.expires_at) > new Date(now))
        && (!requireAttemptsLeft || x.attempts < x.max_attempts));
      if (!row) return { rows: [], rowCount: 0 };
      const before = row.consumed_at;
      row.consumed_at = now;
      if (this._txUndo) this._txUndo.push(() => { row.consumed_at = before; });
      return { rows: [{ id: row.id }], rowCount: 1 };
    }

    // 重发作废旧码（保留新码）。
    if (sql.includes('UPDATE login_email_codes') && sql.includes('code_hash <> $3')) {
      const [pendingTokenHash, now, keepCodeHash] = params;
      let n = 0;
      for (const row of this.emailCodes) {
        if (row.pending_token_hash === pendingTokenHash && row.consumed_at === null && row.code_hash !== keepCodeHash) {
          row.consumed_at = now;
          n += 1;
        }
      }
      return { rows: [], rowCount: n };
    }

    // 按 id 作废（尝试次数用尽时的幂等标记）。
    if (sql.includes('UPDATE login_email_codes') && sql.includes('WHERE id = $1 AND consumed_at IS NULL')) {
      const [id, now] = params;
      const row = this.emailCodes.find((x) => x.id === id && x.consumed_at === null);
      if (!row) return { rows: [], rowCount: 0 };
      row.consumed_at = now;
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes('login_email_codes')) {
      // 严格 fake：没认出来的 SQL 直接炸，不静默返回空行。
      throw new Error(`fake: 未识别的 login_email_codes SQL：${sql.replace(/\s+/g, ' ').slice(0, 160)}`);
    }

    // ---- #456：证书台账（tls_certificates） ----
    // 写侧：按 SQL 文本真模拟，并把迁移 0027 的约束当 DB 事实执行——
    //   ① `fingerprint_sha256` 必须是**冒号分隔大写**（与 Node fingerprint256 同形，verify 端点直接逐字符比）；
    //   ② `kind` 只有 upload/rollback（CHECK）；
    //   ③ `sans` 是 `text[]` ⇒ 必须传数组。
    // 产品侧把指纹小写化、或把 PEM 当指纹写进去，这里会炸（而不是静默绿）。
    // 项目内部 id（仅供需要合法 uuid 形状的分支用）：`decodeAdminUserUuid` 要过 UUID_RE。
    // #736：api_tokens 的 id 在真库里是 uuid；假库给一个合法形状的固定号即可。
    // ---- #736：API 令牌（api_tokens）----
    // 假库不校 SQL 列名（列名写错只有真库会报），所以这里**按 SQL 说的做**；列面/类型对账在
    // M2 真库事务里跑一次（见工单）。分支顺序：INSERT / 按 hash 联查 / touch / revoke / 存在探测 / 列表。
    if (sql.includes('INSERT INTO api_tokens')) {
      const [userId, name, tokenHash, kind = 'agent_api', containerId = null] = params;
      // 库事实：`token_hash` 只存 sha256 hex —— 产品侧把明文写进来这里就该炸（明文只出一次）。
      if (!/^[0-9a-f]{64}$/.test(String(tokenHash))) {
        throw new Error('fake: api_tokens.token_hash 必须是 sha256 hex（明文不得落库）');
      }
      // 0074 部分唯一索引：只约束 kind='agent_api' 的 (user_id, name)；容器令牌 name=NULL 不互撞。
      if (kind === 'agent_api' && name != null
        && this.apiTokens.some((t) => t.user_id === userId && t.name === name && t.kind === 'agent_api')) {
        return { rows: [], rowCount: 0 };
      }
      if (this.apiTokens.some((t) => t.token_hash === tokenHash)) {
        return { rows: [], rowCount: 0 }; // token_hash UNIQUE（极小概率撞 hash）
      }
      this._apiTokenSeq = (this._apiTokenSeq || 0) + 1;
      const hex = this._apiTokenSeq.toString(16).padStart(12, '0');
      const row = {
        id: `00000000-0000-4000-8000-${hex}`,
        user_id: userId,
        name,
        token_hash: tokenHash,
        kind,
        container_id: containerId ?? null,
        scopes: [],
        created_at: new Date(),
        last_used_at: null,
        revoked_at: null,
      };
      this.apiTokens.push(row);
      return {
        rows: [{ id: row.id, name: row.name, scopes: row.scopes, created_at: row.created_at }],
        rowCount: 1,
      };
    }

    // findActiveByToken：按 token_hash 取「未吊销令牌 + 活跃用户」（JOIN users）。
    if (sql.includes('FROM api_tokens t') && sql.includes('JOIN users')) {
      const [tokenHash] = params;
      // #1339 评审阻断项 1：按 SQL 说的做——生产 WHERE 含 `kind = 'agent_api'` 时只匹配 agent_api；
      // 不含则任意 kind 都能命中。故生产一旦漏了该谓词，本 fake 会放行 kind='container' 行
      // ⇒ 上层用例（断言容器令牌被拒）会变红，不会被 fake 自说自话掩盖。
      const requireAgentApi = /kind\s*=\s*'agent_api'/.test(sql);
      // #1340 评审 should-fix：revoked / 用户活跃两个过滤也按 SQL 文本裁决（与上面 kind 同纪律）——
      // 仅当 SQL 含 `t.revoked_at IS NULL` 才排除已吊销行、仅当含 `u.status = 'active'` 才要求属主活跃。
      // 缺谓词时放行 ⇒ 生产一旦漏了该谓词，本 fake 会放行已吊销/停用行，上层「吊销/停用应 401」用例变红。
      const requireNotRevoked = /t\.revoked_at\s+IS\s+NULL/i.test(sql);
      const requireActiveUser = /u\.status\s*=\s*'active'/i.test(sql);
      const t = this.apiTokens.find((x) => x.token_hash === tokenHash
        && (!requireNotRevoked || x.revoked_at === null)
        && (!requireAgentApi || x.kind === 'agent_api'));
      if (!t) return { rows: [] };
      const u = this.users.find((x) => x.id === t.user_id && (!requireActiveUser || x.status === 'active'));
      if (!u) return { rows: [] };
      return {
        rows: [{
          token_id: t.id,
          name: t.name,
          scopes: t.scopes,
          created_at: t.created_at,
          last_used_at: t.last_used_at,
          // #1339 切片 0a：findActiveByToken 的 SELECT 点了名才回（与真库同形）。
          ...( /\bt\.kind\b/.test(sql) ? { kind: t.kind ?? 'agent_api' } : {} ),
          ...( /\bt\.container_id\b/.test(sql) ? { container_id: t.container_id ?? null } : {} ),
          id: u.id,
          login: u.login,
          display_name: u.display_name,
          // #1340 评审 should-fix：`is_admin` 按 SQL 文本裁决（仅当 SQL 点了 `r.is_admin` 才回该列，
          // 值仍取自 roles 种子）。生产漏选 `r.is_admin` ⇒ 本列缺席 ⇒ 认证缝 admin-属主 403 用例因
          // row.is_admin 变 undefined 而红（fake 有判别力）；role_id / role_name 两条 SQL 都点名⇒恒回。
          role_id: this.roleFields(u).role_id,
          role_name: this.roleFields(u).role_name,
          ...( /\br\.is_admin\b/.test(sql) ? { is_admin: this.roleFields(u).is_admin } : {} ),
          fde_name: u.fde_name,
          auth_source: u.auth_source,
          status: u.status,
          must_change_password: sql.includes('must_change_password')
            ? u.must_change_password === true : undefined,
          ...this.projectFileUpload(sql, u),
          // #828 P1：同口径（`findActiveByToken` 的 SELECT 写了 `u.locale`）——SELECT 点了名才回，不兼平。
          ...this.projectLocale(sql, u),
        }],
      };
    }

    // touchToken：条件 UPDATE last_used_at（从未用过或距上次超 5 分钟才写）。
    if (sql.includes('UPDATE api_tokens SET last_used_at')) {
      const [tokenId] = params;
      const t = this.apiTokens.find((x) => x.id === tokenId);
      if (!t) return { rows: [], rowCount: 0 };
      const cutoff = Date.now() - 5 * 60 * 1000;
      if (t.last_used_at === null || new Date(t.last_used_at).getTime() < cutoff) {
        t.last_used_at = new Date();
        return { rows: [{ id: tokenId }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }

    // revokeContainerTokens（#1339 切片 0a）：按 container_id 吊销 kind='container' 未吊销行。
    //   必须在通用 revokeToken 分支之前（两条都含 `UPDATE api_tokens SET revoked_at`）。
    if (sql.includes('UPDATE api_tokens SET revoked_at') && sql.includes('container_id = $1')) {
      const [containerId] = params;
      const hit = this.apiTokens.filter(
        (x) => x.kind === 'container' && x.container_id === containerId && x.revoked_at === null,
      );
      for (const t of hit) t.revoked_at = new Date();
      return { rows: hit.map((t) => ({ id: t.id })), rowCount: hit.length };
    }

    // revokeToken step1：置 revoked_at（仅未吊销、按 user_id 维度）。
    if (sql.includes('UPDATE api_tokens SET revoked_at')) {
      const [userId, tokenId] = params;
      const t = this.apiTokens.find(
        (x) => x.user_id === userId && x.id === tokenId && x.revoked_at === null,
      );
      if (!t) return { rows: [], rowCount: 0 };
      t.revoked_at = new Date();
      // 产品 SQL 是 `RETURNING id, name`（name 供审计 details）⇒ fake 照形状回。
      return { rows: [{ id: tokenId, name: t.name }], rowCount: 1 };
    }

    // ensureContainerToken（#1339 评审阻断项 2）：查该容器当前令牌的活跃统一行是否已存在
    //（kind='container' AND container_id=$1 AND token_hash=$2 AND revoked_at IS NULL）。
    if (sql.includes('FROM api_tokens') && sql.includes('container_id = $1')
        && sql.includes('token_hash = $2') && !sql.includes('UPDATE api_tokens')) {
      const [containerId, tokenHash] = params;
      const rows = this.apiTokens
        .filter((x) => x.kind === 'container' && x.container_id === containerId
          && x.token_hash === tokenHash && x.revoked_at === null)
        .map((x) => ({ id: x.id }));
      return { rows, rowCount: rows.length };
    }

    // revokeToken step2：存在探测（已吊销但仍在本账号下 ⇒ 幂等 200）。
    if (sql.includes('SELECT 1 FROM api_tokens')) {
      const [userId, tokenId] = params;
      const found = this.apiTokens.some((x) => x.user_id === userId && x.id === tokenId);
      return { rows: found ? [{ '?column?': 1 }] : [], rowCount: found ? 1 : 0 };
    }

    // listTokens：某用户全部令牌（含已吊销），按 created_at 升序；可选 kind 过滤（params[1]）。
    if (sql.includes('FROM api_tokens') && sql.includes('ORDER BY')) {
      const [userId, kind] = params;
      // #1340 评审 should-fix：kind 过滤按 SQL 文本裁决——仅当 SQL 真写了 `kind = $2` 谓词才应用
      // 过滤（params 带了值但 SQL 没写谓词也**不过滤**）。生产漏了该谓词 ⇒ 带 kind 参数也返全列
      // ⇒ listTokens 的 kind 过滤用例变红（fake 有判别力）。
      const applyKindFilter = /kind\s*=\s*\$2/.test(sql);
      const rows = this.apiTokens
        .filter((x) => x.user_id === userId && (!applyKindFilter || kind === undefined || kind === null || x.kind === kind))
        .slice()
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
        .map((x) => ({
          id: x.id,
          name: x.name,
          scopes: x.scopes,
          created_at: x.created_at,
          last_used_at: x.last_used_at,
          revoked_at: x.revoked_at,
          // #1339 切片 0a：listTokens 的 SELECT 点了名才回（与真库同形）。
          ...( /\bkind\b/.test(sql) ? { kind: x.kind ?? 'agent_api' } : {} ),
          ...( /\bcontainer_id\b/.test(sql) ? { container_id: x.container_id ?? null } : {} ),
          // #1340：SQL 含 `LEFT JOIN containers` 时按 LEFT JOIN 语义带出容器坐标（无匹配 ⇒ null）。
          ...(/\bcontainers\b/.test(sql) ? (() => {
            const c = x.container_id == null ? null : this.containers.find((cc) => cc.id === x.container_id);
            return { container_fde_name: c ? c.fde_name : null, container_name: c ? c.container_name : null };
          })() : {}),
        }));
      return { rows, rowCount: rows.length };
    }

    // 既有产品行为（admin.js，早于 #736）：重建/重绑账号时整账号清令牌。
    if (sql.includes('DELETE FROM api_tokens')) {
      const [userId] = params;
      const before = this.apiTokens.length;
      this.apiTokens = this.apiTokens.filter((t) => t.user_id !== userId);
      return { rows: [], rowCount: before - this.apiTokens.length };
    }

    if (sql.includes('api_tokens')) {
      // 其余 api_tokens SQL（新读法/新谓词）一律报错，**不许静默空集**（同 login_email_codes 口径）。
      throw new Error(`fake: 未识别的 api_tokens SQL：${sql.replace(/\s+/g, ' ').slice(0, 160)}`);
    }

    if (sql.includes('INSERT INTO tls_certificates')) {
      const [subjectCn, sans, issuerCn, notBefore, notAfter, fingerprint, kind, uploadedBy] = params;
      if (!/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(String(fingerprint))) {
        throw new Error(`fake: fingerprint_sha256 必须是冒号分隔大写（与 fingerprint256 同形），实际 ${String(fingerprint).slice(0, 24)}…`);
      }
      if (!Array.isArray(sans)) throw new Error('fake: sans 是 text[]，必须传数组');
      if (kind !== 'upload' && kind !== 'rollback') throw new Error(`fake: kind 违反 CHECK (${kind})`);
      const row = {
        id: `tls${this.tlsCerts.length + 1}`,
        subject_cn: subjectCn,
        sans,
        issuer_cn: issuerCn,
        not_before: notBefore,
        not_after: notAfter,
        fingerprint_sha256: fingerprint,
        kind,
        uploaded_by: uploadedBy,
        uploaded_at: new Date(),
      };
      this.tlsCerts.push(row);
      return { rows: [{ id: row.id, uploaded_at: row.uploaded_at }], rowCount: 1 };
    }

    if (sql.includes('FROM tls_certificates')) {
      const rows = [...this.tlsCerts].sort((a, b) => b.uploaded_at - a.uploaded_at);
      return { rows, rowCount: rows.length };
    }

    // #1011：兵底不再对**按名（login/email）查 users** 的查询静默回空。旧写法的问题：改了 SQL 措辞
    // （比如加 `lower()` 归一）⇒ 上面所有分支都不再命中 ⇒ 那条查询在假库里悄悄变空结果——
    // 不报错也不红，「按名查人」这类判据就在单测里失去意义（假绿）。现在当场抛错。
    // ❗ 范围 = 「users 查询里带 login/email 谓词」（`lower(col)=…`、裸 `col =`、任意表别名都算）。
    // 实测这个宽度**全量闸零代价**（4214 tests / 0 fail），所以不再只认 `lower()` 形状：
    // 若将来有人把归一化退回裸等值，即使那条查询在别处没建模，也会在这里当场抛，而不是静默回空。
    // 再往外扩（`WHERE fde_name` / `WHERE id` 查 users）实测会把全量闸从 4 格红顶到 30 格 / 12 文件，
    // 那些是本单之外的既有假绿 ⇒ 记 issue #1015，不在这里还债。
    if (/\bFROM\s+users\b/i.test(sql)
        && (/(?:\w+\.)?\b(?:login|email)\s*=/i.test(sql) || /lower\(\s*(?:\w+\.)?(?:login|email)\s*\)\s*=/i.test(sql))) {
      throw new Error(`fake：未认领的按名 users 查询——SQL 文案变了就补建模分支，别放行：${sql.replace(/\s+/g, ' ').slice(0, 180)}`);
    }

    return { rows: [] };
  }

  async end() {}

  /**
   * 事务入口。两类使用者：
   *   * #183（git-credential）等：拿它当一个能跑 `BEGIN`/`COMMIT` 的普通句柄（行为不变）；
   *   * #698b（保存上传上限）：需要 fake **真的能回滚** —— 否则「审计写不进去 ⇒ 设置也没改」
   *     这条硬口径（US-21）在 fake 里不可表示（旧版它是靠“一条语句要么全做要么全不做”兼平的，
   *     产品改成事务后那个兼平就没了 ⇒ 必须补事务形状本身）。
   *
   * 只补三件事：`BEGIN` 开一份撤销账、`COMMIT` 丢账、`ROLLBACK` 逐条撤销。
   * ⚠ **刻意不模拟 MVCC / 行锁**（不去做“事务间互相看不见未提交写”）：做了就是拿 fake 的调度
   *   当 PG 的语义，而 #698 的 MED 正是这么漏过去的——并发审计链的判据在真库文件里。`BEGIN` 重复
   *   与无事务时的 `COMMIT`/`ROLLBACK` 都**不报错**（PG 只给 warning）：不要比真库更严。
   */
  async connect() {
    const pool = this;
    const client = {
      /** 本连接当前事务的撤销账；null = 不在事务里。 */
      _undo: null,
      async query(sql, params) {
        const head = String(sql).trim().split(/\s+/)[0].toUpperCase();
        if (head === 'BEGIN') client._undo = client._undo ?? [];
        // 只把记账窗口开在**同步分发那一段**（基类 `query` 的分支全是同步的）：窗口再宽就会把
        // 同期另一条路径（`auth.audit` 走 `pool.query`）的写也记到本事务账上，`ROLLBACK` 就会误伤。
        const outer = pool._txUndo;
        pool._txUndo = client._undo;
        let pending;
        try {
          pending = pool.query(sql, params);
        } finally {
          pool._txUndo = outer;
        }
        const out = await pending;
        if (head === 'COMMIT') client._undo = null;
        if (head === 'ROLLBACK') {
          const undo = client._undo ?? [];
          client._undo = null;
          for (const fn of undo.reverse()) fn();
        }
        return out;
      },
      release() {},
    };
    return client;
  }
}
