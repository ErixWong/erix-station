// portal/test/mcp-default-role-and-bootstrap.test.js —— 切片 6 评审阻断项：
//   · 默认角色（admin.js `resolveDefaultRole`，cli.js create-user 共用）**必须是 is_admin=false**：
//     `fde` 角色被改成 is_admin=true 时，默认建用户/重新激活不得落到管理员角色上；
//   · `bootstrap-admin` 的 `--role` 必须解析到 `is_admin=true` 的角色（非管理员角色直接拒），
//     且「取 last-admin 锁 → 解析角色 → 检查 → INSERT」全在**同一事务**里、按这个顺序。
// 隔离约定：纯内存 fake（不连真 DB / 不连网）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveDefaultRole,
  resolveBootstrapAdminRole,
  LAST_ADMIN_LOCK_KEY,
} from '../src/admin.js';
import { bootstrapAdminAccount, BootstrapError } from '../src/cli.js';

const norm = (sql) => sql.replace(/\s+/g, ' ').trim();

/** 只实现 roles 解析用到的几条 SQL。`roles` 按数组顺序（created_at, id 序）。 */
function roleClient(roles) {
  return {
    roles,
    async query(sql, params = []) {
      const s = norm(sql);
      if (s === "SELECT id, name, is_admin FROM roles WHERE name = 'fde' AND is_admin = false") {
        const r = this.roles.find((x) => x.name === 'fde' && x.is_admin === false);
        return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 };
      }
      if (s === "SELECT id, name, is_admin FROM roles WHERE name = 'admin' AND is_admin = true") {
        const r = this.roles.find((x) => x.name === 'admin' && x.is_admin === true);
        return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 };
      }
      if (s.startsWith('SELECT id, name, is_admin FROM roles WHERE is_admin = false ORDER BY created_at')) {
        const r = this.roles.find((x) => x.is_admin === false);
        return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 };
      }
      if (s.startsWith('SELECT id, name, is_admin FROM roles WHERE is_admin = true ORDER BY created_at')) {
        const r = this.roles.find((x) => x.is_admin === true);
        return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 };
      }
      if (s === 'SELECT id, name, is_admin FROM roles WHERE id = $1') {
        const r = this.roles.find((x) => x.id === params[0]);
        return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 };
      }
      if (s === 'SELECT id, name, is_admin FROM roles WHERE name = $1') {
        const r = this.roles.find((x) => x.name === params[0]);
        return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 };
      }
      if (s === "SELECT 1 FROM roles WHERE name = 'fde'") {
        const r = this.roles.find((x) => x.name === 'fde');
        return { rows: r ? [{ '?column?': 1 }] : [], rowCount: r ? 1 : 0 };
      }
      if (s === 'SELECT 1 FROM roles WHERE name = $1') {
        const r = this.roles.find((x) => x.name === params[0]);
        return { rows: r ? [{ '?column?': 1 }] : [], rowCount: r ? 1 : 0 };
      }
      if (s.startsWith('INSERT INTO roles (name, display_name, description, is_admin)')) {
        const row = {
          id: `r-new-${this.roles.length + 1}`,
          name: params[0],
          display_name: params[1],
          is_admin: /, true\)/.test(s),
        };
        this.roles.push(row);
        return { rows: [{ id: row.id, name: row.name, is_admin: row.is_admin }], rowCount: 1 };
      }
      assert.fail(`roleClient 未预期的 SQL：${s}`);
    },
  };
}

function role(id, name, isAdmin) {
  return { id, name, is_admin: isAdmin };
}

// ---------------------------------------------------------------------------
// 1. resolveDefaultRole
// ---------------------------------------------------------------------------

test('resolveDefaultRole：fde 被提成管理员（is_admin=true）⇒ 绝不落到管理员角色，退到其它非管理员角色', async () => {
  const client = roleClient([
    role('r-fde', 'fde', true), // 被管理员改成 is_admin=true
    role('r-member', 'member', false),
    role('r-admin', 'admin', true),
  ]);
  const picked = await resolveDefaultRole(client);
  assert.equal(picked.id, 'r-member');
  assert.equal(picked.is_admin, false, '默认角色必须是非管理员');
});

test('resolveDefaultRole：优先 name=fde 且 is_admin=false；fde 被改名时退到任一非管理员角色', async () => {
  const withFde = roleClient([role('r-admin', 'admin', true), role('r-fde', 'fde', false)]);
  assert.equal((await resolveDefaultRole(withFde)).id, 'r-fde');

  const renamed = roleClient([role('r-admin', 'admin', true), role('r-dev', 'developer', false)]);
  const picked = await resolveDefaultRole(renamed);
  assert.equal(picked.id, 'r-dev');
  assert.equal(picked.is_admin, false);
});

test('resolveDefaultRole：一个非管理员角色都没有 ⇒ 新建非管理员角色（fde 名被管理员占着就用 member）', async () => {
  const onlyAdminNamedFde = roleClient([role('r-fde', 'fde', true)]);
  const created = await resolveDefaultRole(onlyAdminNamedFde);
  assert.equal(created.is_admin, false, '新建的默认角色必须是非管理员');
  assert.equal(created.name, 'member', 'fde 这个名已被管理员角色占用时不得复用（否则又会拿到管理员行）');

  const noRoles = roleClient([]);
  const first = await resolveDefaultRole(noRoles);
  assert.equal(first.name, 'fde');
  assert.equal(first.is_admin, false);
});

// ---------------------------------------------------------------------------
// 2. resolveBootstrapAdminRole
// ---------------------------------------------------------------------------

test('resolveBootstrapAdminRole：--role 指向非管理员角色（按名/按 id）⇒ 拒（validation_failed）', async () => {
  const client = roleClient([role('r-admin', 'admin', true), role('r-fde', 'fde', false)]);
  for (const value of ['fde', 'r-fde']) {
    await assert.rejects(
      () => resolveBootstrapAdminRole(client, value),
      (e) => e?.code === 'validation_failed' && e.details?.field === '--role',
      `--role=${value} 必须被拒`,
    );
  }
  await assert.rejects(() => resolveBootstrapAdminRole(client, 'nope'),
    (e) => e?.code === 'validation_failed' && /不存在/.test(e.message));
});

test('resolveBootstrapAdminRole：--role 指向管理员角色 ⇒ 通过；不指定时优先 admin 名，否则任一 is_admin=true，否则新建 admin', async () => {
  const client = roleClient([role('r-admin', 'admin', true), role('r-fde', 'fde', false)]);
  assert.equal((await resolveBootstrapAdminRole(client, 'admin')).id, 'r-admin');
  const byId = roleClient([role('11111111-1111-4111-8111-111111111111', 'admin', true)]);
  assert.equal((await resolveBootstrapAdminRole(byId, '11111111-1111-4111-8111-111111111111')).id,
    '11111111-1111-4111-8111-111111111111', '--role 也接受 uuid（按 id 解析）');
  assert.equal((await resolveBootstrapAdminRole(client, null)).id, 'r-admin');

  const renamed = roleClient([role('r-root', 'root', true), role('r-fde', 'fde', false)]);
  assert.equal((await resolveBootstrapAdminRole(renamed, null)).id, 'r-root');

  const none = roleClient([role('r-fde', 'fde', false)]);
  const created = await resolveBootstrapAdminRole(none, null);
  assert.equal(created.name, 'admin');
  assert.equal(created.is_admin, true);
});

// ---------------------------------------------------------------------------
// 3. bootstrapAdminAccount：事务 + 锁序 + 角色校验
// ---------------------------------------------------------------------------

class BootstrapPool {
  constructor({ roles = [], users = [] } = {}) {
    this.roles = roles.map((r) => ({ ...r }));
    this.users = users.map((u) => ({ ...u }));
    this.statements = [];
    this.client = {
      query: (sql, params = []) => this.query(sql, params),
      release: () => {},
    };
  }

  async connect() {
    return this.client;
  }

  async query(sql, params = []) {
    const s = norm(sql);
    this.statements.push(s);
    if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [], rowCount: 0 };
    if (s === 'SELECT pg_advisory_xact_lock($1)') {
      this.lockParams = params;
      return { rows: [], rowCount: 0 };
    }
    if (s === "SELECT id, name, is_admin FROM roles WHERE name = 'admin' AND is_admin = true") {
      const r = this.roles.find((x) => x.name === 'admin' && x.is_admin === true);
      return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 };
    }
    if (s.startsWith('SELECT id, name, is_admin FROM roles WHERE is_admin = true ORDER BY created_at')) {
      const r = this.roles.find((x) => x.is_admin === true);
      return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 };
    }
    if (s === 'SELECT id, name, is_admin FROM roles WHERE name = $1') {
      const r = this.roles.find((x) => x.name === params[0]);
      return { rows: r ? [{ ...r }] : [], rowCount: r ? 1 : 0 };
    }
    if (s === 'SELECT 1 FROM users WHERE lower(login) = lower($1)') {
      const hit = this.users.some((u) => u.login.toLowerCase() === String(params[0]).toLowerCase());
      return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 };
    }
    if (s.includes("WHERE r.is_admin AND u.status = 'active'")) {
      const admins = this.roles.filter((r) => r.is_admin === true).map((r) => r.id);
      const hit = this.users.some((u) => admins.includes(u.role_id) && u.status === 'active');
      return { rows: hit ? [{ '?column?': 1 }] : [], rowCount: hit ? 1 : 0 };
    }
    if (s.startsWith('INSERT INTO users (login, display_name, role_id, auth_source, status, password_hash, totp_secret)')) {
      this.users.push({
        login: params[0], display_name: params[1], role_id: params[2], status: 'active', password_hash: params[3],
      });
      return { rows: [], rowCount: 1 };
    }
    assert.fail(`BootstrapPool 未预期的 SQL：${s}`);
  }
}

test('bootstrapAdminAccount：--role 非管理员 ⇒ 拒（exitCode 2）且不 INSERT、事务回滚', async () => {
  const pool = new BootstrapPool({
    roles: [role('r-admin', 'admin', true), role('r-fde', 'fde', false)],
    users: [],
  });
  await assert.rejects(
    () => bootstrapAdminAccount(pool, { login: 'root', passwordHash: 'h', totpSecret: 't', role: 'fde' }),
    (e) => e instanceof BootstrapError && e.reason === 'role_invalid' && e.exitCode === 2,
  );
  assert.equal(pool.users.length, 0, '角色不合法的 --role 绝不能建出账号');
  assert.ok(pool.statements.includes('ROLLBACK'), '失败走 ROLLBACK');
});

test('bootstrapAdminAccount：取锁顺序 = 锁 → 角色 → 检查 → INSERT（同一事务）', async () => {
  const pool = new BootstrapPool({ roles: [role('r-admin', 'admin', true)], users: [] });
  const out = await bootstrapAdminAccount(pool, { login: 'root', passwordHash: 'h', totpSecret: 't' });
  assert.equal(out.roleId, 'r-admin');
  assert.equal(out.isAdmin, true);
  const idx = (pat) => pool.statements.findIndex((s) => (pat instanceof RegExp ? pat.test(s) : s.includes(pat)));
  const iBegin = idx('BEGIN');
  const iLock = idx('pg_advisory_xact_lock');
  const iRole = idx(/FROM roles/);
  const iDup = idx(/FROM users WHERE lower\(login\)/);
  const iAdmin = idx("u.status = 'active'");
  const iInsert = idx('INSERT INTO users');
  assert.ok(iBegin === 0, 'BEGIN 打头');
  assert.ok(iLock > iBegin, '锁在 BEGIN 之后');
  assert.ok(iLock < iRole, '先取锁再解析角色');
  assert.ok(iRole < iDup && iDup < iAdmin && iAdmin < iInsert, '角色 → 占位检查 → 已有 admin 检查 → INSERT');
  assert.deepEqual(pool.lockParams, [LAST_ADMIN_LOCK_KEY], '用的是 admin.js 那把 last-admin 锁（同一键位）');
  assert.ok(pool.statements.includes('COMMIT'), '成功走 COMMIT');
  assert.equal(pool.users.length, 1);
  assert.equal(pool.users[0].role_id, 'r-admin');
  assert.ok(!('must_change_password' in pool.users[0]), 'bootstrap 的 INSERT 不写 must_change_password（吃 DEFAULT false）');
});

test('bootstrapAdminAccount：已有 active admin 且无 allowExtra ⇒ 拒（admin_exists）；allowExtra=true 才放行', async () => {
  const base = {
    roles: [role('r-admin', 'admin', true)],
    users: [{ login: 'root', role_id: 'r-admin', status: 'active' }],
  };
  const pool = new BootstrapPool(base);
  await assert.rejects(
    () => bootstrapAdminAccount(pool, { login: 'root2', passwordHash: 'h', totpSecret: 't' }),
    (e) => e instanceof BootstrapError && e.reason === 'admin_exists' && e.exitCode === 1,
  );
  assert.equal(pool.users.length, 1);

  const pool2 = new BootstrapPool(base);
  const out = await bootstrapAdminAccount(pool2, { login: 'root2', passwordHash: 'h', totpSecret: 't', allowExtra: true });
  assert.equal(out.roleId, 'r-admin');
  assert.equal(pool2.users.length, 2);
});

test('bootstrapAdminAccount：login 已存在（大小写无关）⇒ 拒（login_taken），不 INSERT', async () => {
  const pool = new BootstrapPool({
    roles: [role('r-admin', 'admin', true)],
    users: [{ login: 'Root', role_id: 'r-fde', status: 'disabled' }],
  });
  await assert.rejects(
    () => bootstrapAdminAccount(pool, { login: 'root', passwordHash: 'h', totpSecret: 't' }),
    (e) => e instanceof BootstrapError && e.reason === 'login_taken' && e.exitCode === 1,
  );
  assert.equal(pool.users.length, 1);
  assert.ok(pool.statements.includes('ROLLBACK'));
});

// issue #1295：login 字符集与 `admin.createUser` / 迁移 0072 同一口径（ASCII 字母/数字 + . _ - @ +）。
test('bootstrapAdminAccount：login 含非法字符（非 ASCII / 空格）⇒ 拒（login_invalid，exitCode 2），不 INSERT', async () => {
  for (const bad of ['İsmail', '张三', 'foo bar', 'alice ', ' alice', 'alice\t']) {
    const pool = new BootstrapPool({ roles: [role('r-admin', 'admin', true)], users: [] });
    await assert.rejects(
      () => bootstrapAdminAccount(pool, { login: bad, passwordHash: 'h', totpSecret: 't' }),
      (e) => e instanceof BootstrapError && e.reason === 'login_invalid' && e.exitCode === 2,
      `login=${JSON.stringify(bad)} 必须被拒`,
    );
    assert.equal(pool.users.length, 0, `login=${JSON.stringify(bad)} 绝不能建出账号`);
    assert.equal(pool.statements.some((s) => s.includes('INSERT INTO users')), false, '不能发 INSERT');
  }
});
