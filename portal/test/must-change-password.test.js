// issue #255（工单 feat-261013-03）**后端片**：首登强制改密。
//
// 覆盖四段（与提交一一对应）：
//   ① 旗标的**写入面**：管理员开户（新建 / 重新激活）与管理员重置口令 ⇒ `must_change_password=true`；
//      `cli.js bootstrap-admin` ⇒ **不置 true**（否则 dev/CI 的 bootstrap 账号被锁进改密屏，而本单不含前端）。
//   ② 自助改密端点 `POST /api/me/password`：错当前口令 401（复用 `invalid_credentials`）且哈希不变、
//      新==旧 400、成功 ⇒ 哈希变 + 旗标清 + **当前会话保留** + 只吊销其它会话、未登录 401、审计恰一条且不含口令。
//      ②b（#255 收尾）：可选的 `confirm_password` 服务端校验——带了就必须等于 `new_password`（否则
//      400 `validation_failed` + `details.field='confirm_password'`），没带则行为一字不变（向后兼容）。
//   ③ 受限会话门：`must_change_password=true` 时除放行清单外的 `/api/*` 一律 403 `password_change_required`；
//      清单里的 `GET /api/me`、`POST /api/me/password`、登出、`/api/forward-auth`、`/api/internal/*` 不受影响。
//   ④ 登录响应增字段 `password_change_required`（两个发会话的分支都有，纯 additive）。
//
// 隔离约定（docs/testing.md §2.1）：内存 fake pool + `server.listen(0)`，不碰真实 dev 库/容器。
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, RESTRICTED_SESSION_ALLOWLIST, restrictedSessionAllows } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import * as admin from '../src/admin.js';
import * as auth from '../src/auth.js';
import * as totp from '../src/totp.js';
import { FakePool } from './fake-pool.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = (name) => fs.readFileSync(path.join(HERE, '../src', name), 'utf8');

// ---- 夹具生命周期（#880）：谁建谁收尾，不靠进程退出 ----
// startServer 建的两个 /tmp 目录（station-255-static- / station-255-space-）一律进 tmpDirs，
// afterEach 逐格 rm（**不带 force**：rm 失败当场红，不拿「尽力了」冒充清干净）。
// `overrides` 里换了这两个路径也不矛盾：本文件建过的那一份照样登记（它是空的，rm 不会弄坏东西）。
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

const ADMIN = {
  id: 'a0000000-0000-4000-8000-000000000001', login: 'root', display_name: 'root',
  role: 'admin', fde_name: null, auth_source: 'local', status: 'active', must_change_password: false,
};

// ---------------------------------------------------------------------------
// fake 的两个旗标判定 helper：**按 SQL 说的做**，不另写一套语义
// ---------------------------------------------------------------------------

/** `SET ... must_change_password = <literal>`：该列被赋成指定字面量吗？ */
function assignsMustChange(sql, literal) {
  return new RegExp(`must_change_password\\s*=\\s*${literal}\\b`).test(sql);
}

/** INSERT 是否把 must_change_password 显式写成 true（列清单里有它 **且** VALUES 对应位是 true）。 */
function insertSetsMustChange(sql) {
  const [columnsPart, valuesPart = ''] = sql.split(/VALUES/i);
  const columns = columnsPart.slice(columnsPart.lastIndexOf('(') + 1).replace(/\)\s*$/, '');
  if (!/must_change_password/.test(columns)) return false;
  // **按位对位**（PR #1401 起 VALUES 末尾还跟着 `account_type` 字面量，旧的「结尾恰是 `, true)`」
  // 形状判据会把「值没错、只是后面多了一列」误判成假）。列清单与 VALUES 一一对位，取本列那一位。
  const cols = columns.split(',').map((c) => c.trim());
  const valuesPartBody = valuesPart.slice(valuesPart.indexOf('(') + 1).replace(/\)\s*$/, '');
  const values = valuesPartBody.split(',').map((v) => v.trim());
  return values[cols.indexOf('must_change_password')] === 'true';
}

/**
 * 建用户 / 改密 / forward-auth 用的 fake pool：FakePool（会话、pending、audit）
 * + users CRUD + port_allocations 的 hostname 查表（forward-auth 用）。
 * 旗标一律从 SQL 文本读（见上面两个 helper），所以「实现里把 true 写成 false」会当场红。
 */
class MustChangePool extends FakePool {
  constructor({ users = [], allocations = [] } = {}) {
    super({ users: users.map((user) => ({ must_change_password: false, ...user })) });
    this.allocations = allocations;
    this.nextUser = 0;
    this.sqlLog = [];
  }

  async query(sql, params = []) {
    this.sqlLog.push({ sql, params });

    // ---- users 查重 / 查行（createUser、resetUserPassword、自助改密）----
    if (sql.includes('FROM users WHERE fde_name') && sql.includes('FOR UPDATE')) {
      const user = this.users.find((u) => u.fde_name === params[0]);
      return { rows: user ? [{ id: user.id, status: user.status, account_type: user.account_type ?? 'human' }] : [] };
    }
    // #1011：占用预检已改 SQL 侧 `lower(...) = lower($1)` ⇒ 假库必须两侧折小写再比。
    // 条件文案也得跟着改，否则这里不命中 → 落到 `super.query` 静默回空（= “永远不撞”）。
    if (sql.includes('SELECT 1 FROM users WHERE lower(login) = lower($1)')) {
      const needle = String(params[0] ?? '').toLowerCase();
      return {
        rows: this.users
          .filter((u) => typeof u.login === 'string'
            && u.login.toLowerCase() === needle
            && (!sql.includes('id <>') || u.id !== params[1]))
          .map(() => ({ '?column?': 1 })),
      };
    }
    if (sql.includes('SELECT 1 FROM users WHERE lower(email) = lower($1)')) {
      const needle = String(params[0] ?? '').toLowerCase();
      return {
        rows: this.users
          .filter((u) => typeof u.email === 'string'
            && u.email.toLowerCase() === needle
            && (!sql.includes('id <>') || u.id !== params[1]))
          .map(() => ({ '?column?': 1 })),
      };
    }
    if (sql.includes('SELECT id, login FROM users WHERE id')) {
      const user = this.users.find((u) => u.id === params[0]);
      return { rows: user ? [{ id: user.id, login: user.login }] : [] };
    }
    // 自助改密取当前哈希（含 auth_source / must_change_password）
    if (sql.includes('SELECT id, login, password_hash')) {
      const user = this.users.find((u) => u.id === params[0] && u.status === 'active');
      if (!user) return { rows: [] };
      return {
        rows: [{
          id: user.id, login: user.login, password_hash: user.password_hash ?? null,
          auth_source: user.auth_source, must_change_password: user.must_change_password === true,
        }],
      };
    }

    // ---- 建用户（新建 INSERT / 同名 disabled 行重新激活 UPDATE）----
    // cli.js bootstrap-admin 的形状：列清单里**没有** must_change_password ⇒ 按真库语义吃 DEFAULT false。
    if (sql.includes('INSERT INTO users (login, display_name, role')) {
      this.nextUser += 1;
      const row = {
        id: `u-bootstrap-${this.nextUser}`, login: params[0], display_name: params[1], role_id: params[2],
        auth_source: 'local', status: 'active', password_hash: params[3], totp_secret: params[4],
        email: null, fde_name: null, created_at: new Date(),
        must_change_password: insertSetsMustChange(sql),
      };
      this.users.push(row);
      return { rows: [{ id: row.id, login: row.login }] };
    }
    if (sql.includes('INSERT INTO users (login, email')) {
      if (!insertSetsMustChange(sql)) {
        assert.fail('MustChangePool: createUser 的 INSERT 必须显式写 must_change_password=true（#255）');
      }
      this.nextUser += 1;
      const row = {
        id: `u-new-${this.nextUser}`, login: params[0], email: params[1], display_name: params[2],
        role_id: params[3], fde_name: params[6], auth_source: 'local', status: 'active',
        password_hash: params[4], totp_secret: params[5], created_at: new Date(),
        must_change_password: true,
      };
      this.users.push(row);
      return {
        rows: [{
          id: row.id, login: row.login, display_name: row.display_name, ...this.roleFields(row),
          fde_name: row.fde_name, auth_source: row.auth_source, status: row.status,
          created_at: row.created_at, totp_enabled: row.totp_secret !== null,
        }],
      };
    }
    if (sql.includes('UPDATE users') && sql.includes('SET login = $2')) {
      const [id, login, email, displayName, passwordHash, totpSecret, roleId] = params;
      const user = this.users.find((u) => u.id === id && u.status === 'disabled');
      if (!user) return { rows: [] };
      Object.assign(user, {
        login, email, display_name: displayName, password_hash: passwordHash, totp_secret: totpSecret,
        last_totp_step: null, status: 'active', disabled_at: null,
        ...(roleId !== undefined ? { role_id: roleId } : {}),
        must_change_password: assignsMustChange(sql, 'true'),
      });
      return {
        rows: [{
          id: user.id, login: user.login, display_name: user.display_name, ...this.roleFields(user),
          fde_name: user.fde_name, auth_source: user.auth_source, status: user.status,
          created_at: user.created_at ?? new Date(), totp_enabled: user.totp_secret != null,
        }],
      };
    }

    // ---- 单语句 CTE：管理员重置（true + 全量吊销）/ 本人改密（false + 保留当前会话）----
    if (sql.includes('WITH target AS') && sql.includes('UPDATE users SET')) {
      const user = this.users.find((u) => u.id === params[0]);
      if (!user) return { rows: [] };
      if (sql.includes('password_hash')) user.password_hash = params[1];
      if (assignsMustChange(sql, 'true')) user.must_change_password = true;
      if (assignsMustChange(sql, 'false')) user.must_change_password = false;
      // 排除当前会话的谓词必须**从 SQL 里解析**（fake 不自己决定保留哪条）：
      //   `id <> $n` / `s.id <> $n` → 参数 n 就是当前会话的 login_sessions.id。
      const excludeMatch = sql.match(/\bs?\.?id\s*<>\s*\$(\d+)/);
      const keepId = excludeMatch ? params[Number(excludeMatch[1]) - 1] : undefined;
      let revoked = 0;
      for (const session of this.sessions) {
        if (session.user_id !== user.id || session.revoked_at !== null) continue;
        if (keepId !== undefined && session.id === keepId) continue;
        session.revoked_at = new Date();
        revoked += 1;
      }
      return { rows: [{ id: user.id, login: user.login, revoked_sessions: revoked }] };
    }

    // ---- forward-auth 的 hostname 查表（preview.js：活行优先 + INNER JOIN users）----
    if (sql.includes('FROM port_allocations a') && sql.includes('JOIN users u')) {
      const host = params[0];
      const allocation = this.allocations
        .filter((row) => row.hostname === host)
        .sort((a, b) => Number(b.state !== 'released') - Number(a.state !== 'released'))
        .map((row) => {
          const user = this.users.find((u) => u.id === row.fde_id);
          return user ? { ...row, fde_name: user.fde_name ?? null, user_status: user.status } : null;
        })
        .find(Boolean);
      return { rows: allocation ? [allocation] : [] };
    }
    if (sql.includes('UPDATE port_allocations SET state')) return { rows: [] };

    return super.query(sql, params);
  }
}

async function startServer({ pool, overrides = {} } = {}) {
  const staticDir = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'station-255-static-')));
  fs.writeFileSync(path.join(staticDir, 'index.html'), 'SECRET_INDEX');
  fs.mkdirSync(path.join(staticDir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'app', 'index.html'), 'SECRET_VUE_INDEX');
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    previewCookie: cookieSettings('dev-http', 3600),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 10000 },
    totpRateLimit: {
      maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, perTokenMaxFailures: 5, maxEntries: 10000,
    },
    kdfConcurrency: 2,
    kdfQueueLimit: 100,
    kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128,
    maxPasswordLength: 256,
    staticDir,
    userSpaceRoot: trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'station-255-space-'))),
    ...overrides,
  };
  const server = createServer({ pool, config, llmGateway: { async listCredentials() { return { credentials: [] }; }, async listModels() { return { data: [] }; } } });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, pool, config, base, close: () => new Promise((res) => server.close(res)) };
}

/** 建一个带口令的用户并（可选）铸一枚登录会话。 */
async function seedUser(pool, { login, password, role = 'fde', fdeName = null, mustChange = false, totpSecret = null }) {
  const user = {
    id: `u-${login}`, login, display_name: login, role, fde_name: fdeName,
    auth_source: 'local', status: 'active', email: `${login}@example.test`,
    password_hash: await auth.hashPassword(password), totp_secret: totpSecret,
    last_totp_step: null, must_change_password: mustChange, created_at: new Date(),
  };
  pool.users.push(user);
  return user;
}

async function loginCookieFor({ base, config, login, password }) {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ login, password }),
  });
  assert.equal(res.status, 200, `登录应成功（实际 ${res.status}）`);
  const setCookie = res.headers.get('set-cookie') ?? '';
  const token = (setCookie.match(/([^=]+)=([^;]+)/) ?? [])[2];
  assert.ok(token, '登录响应必须带 session cookie');
  return { cookie: `${config.cookie.name}=${token}`, token, body: await res.json() };
}

// ---------------------------------------------------------------------------
// ① 旗标的写入面（提交 2）
// ---------------------------------------------------------------------------

const CREATE_ARGS = {
  login: 'carol', display_name: 'Carol', password: 'init-secret', email: 'carol@example.test',
  fde_name: 'carol',
};

test('#255① 管理员开户（createUser 新建分支）置 must_change_password=true', async () => {
  const pool = new MustChangePool({ users: [ADMIN] });
  const created = await admin.createUser(pool, { actorId: ADMIN.id, ...CREATE_ARGS });
  const row = pool.users.find((u) => u.login === 'carol');
  assert.ok(row, '用户已建');
  assert.equal(row.must_change_password, true, '管理员代设初始口令 ⇒ 必须要求本人改密');
  assert.ok(created.user.login, 'createUser 正常返回');
  // SQL 侧也钉住：写成参数或漏列都会让上面那条变红，这里再钉住「按字面量 true 写」这一形状。
  const insert = pool.sqlLog.find(({ sql }) => sql.includes('INSERT INTO users (login, email'));
  assert.ok(insert, '走的是 INSERT 分支');
  // `must_change_password` 之后还跟着 `account_type` 字面量（PR #1401），所以结尾允许 `'human'`——
  // 真值本身按位对位由 `insertSetsMustChange` 钉，这里只钉「不是参数、是字面量」这一形状。
  assert.match(insert.sql, /must_change_password[\s\S]*VALUES[^\n]*,\s*true(?:,\s*'human')?\)/);
});

test('#255① 同名 disabled 行重新激活也置 true（漏这条 = 离职回来的人逃过改密）', async () => {
  const rehired = {
    id: 'u-rehired', login: 'alice-old', email: 'alice@x.test', display_name: 'Alice', role: 'fde',
    fde_name: 'alice', auth_source: 'local', status: 'disabled', password_hash: 'old-hash',
    totp_secret: null, must_change_password: false,
  };
  const pool = new MustChangePool({ users: [ADMIN, rehired] });
  const { reactivated } = await admin.createUser(pool, {
    actorId: ADMIN.id, login: 'alice-new', password: 'welcome-back', email: 'alice@x.test', fde_name: 'alice',
  });
  assert.equal(reactivated, true, '走的是重新激活分支');
  assert.equal(pool.users.find((u) => u.id === 'u-rehired').must_change_password, true);
});

test('#255① 管理员重置口令置 true 并吊销全部现存会话（对照：本人改密保留当前会话）', async () => {
  const pool = new MustChangePool({ users: [ADMIN] });
  const user = await seedUser(pool, { login: 'dave', password: 'old-secret', fdeName: 'dave' });
  // #1219 片 3a：两个版本号均必填 —— 传该用户当刻的值（起手都是 0）。
  const epochs = { expectedAuthEpoch: Number(user.auth_epoch ?? 0), expectedAuthPolicyEpoch: Number(user.auth_policy_epoch ?? 0) };
  const s1 = await auth.createSession(pool, user.id, epochs);
  const s2 = await auth.createSession(pool, user.id, epochs);
  assert.equal(user.must_change_password, false, '起手：未被要求改密');

  await admin.resetUserPassword(pool, user.id, 'admin-chosen', { actorId: ADMIN.id });

  assert.equal(user.must_change_password, true, '管理员重置后仍欠一次改密');
  assert.equal(pool.sessions.find((s) => s.token_hash === auth.hashToken(s1.token)).revoked_at !== null, true);
  assert.equal(pool.sessions.find((s) => s.token_hash === auth.hashToken(s2.token)).revoked_at !== null, true,
    '管理员重置是**全量**吊销（与自助改密的「保留当前会话」相反）');
});

test('#255① bootstrap-admin 不置 true：INSERT 不写这一列（吃 DEFAULT false），dev/CI 账号不被锁', async () => {
  // ① 把 cli.js 里**真实那条** bootstrap INSERT 抽出来，灌进按语义建模的 fake（列清单没有这一列 ⇒ false）。
  const cli = SRC('cli.js');
  const start = cli.indexOf('INSERT INTO users (login, display_name, role');
  assert.notEqual(start, -1, 'cli.js 里找得到 bootstrap-admin 的 INSERT INTO users');
  const stmt = cli.slice(start, cli.indexOf('`', start));
  assert.doesNotMatch(stmt, /must_change_password/,
    'bootstrap-admin 的 INSERT 一旦写这一列（尤其写 true），dev/CI 的 bootstrap 账号就会被锁进改密屏');
  // 决策依据必须留在代码里（否则下一个人会「顺手补上」）。
  assert.match(cli, /#255[\s\S]{0,400}不写 `?must_change_password/, 'cli.js 要注释「故意不写这一列」及其后果');

  const pool = new MustChangePool({ users: [] });
  await pool.query(stmt, ['bootstrap-root', 'Bootstrap', 'hash', 'secret']);
  assert.equal(pool.users[0].must_change_password, false,
    'bootstrap 账号必须落在 false（吃迁移 0021 的 DEFAULT false）——true 就等于把它锁进改密屏');

  // ② 同一份旗标在 admin.js 侧是 true：**两侧不对称是刻意的**，钉在同一条用例里防「顺手对齐」。
  // 注释里也提这个词 ⇒ 先剔行注释与块注释，只留代码（否则「解释」会被当成「实现」，计数虚高）。
  const adminSrc = SRC('admin.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal((adminSrc.match(/must_change_password\s*=\s*true/g) ?? []).length, 2,
    'admin.js 里要恰有两处 `must_change_password = true`（重新激活 UPDATE + 管理员重置 CTE）');
  // 列清单尾部允许再跟别的列（PR #1401 追加了 `account_type`），但 `must_change_password` 那一位
  // 必须仍是字面量 `true`（对位判据由上面的 `insertSetsMustChange` 负责，这里是源码形状的钉）。
  assert.match(adminSrc, /INSERT INTO users \([^)]*must_change_password[^)]*\)\s*VALUES[^\n]*,\s*true(?:,\s*'human')?\)/,
    'admin.js 的新建分支要在 INSERT 列清单里写这一列并给字面量 true');
});

test('#255① 迁移 0021 的默认值 = false ⇒ 存量行与新 bootstrap 行都不被要求改密（契约与实现对齐）', () => {
  const sql = fs.readFileSync(path.join(HERE, '../../deploy/migrations/0021-user-must-change-password.sql'), 'utf8');
  assert.match(sql, /ADD COLUMN IF NOT EXISTS must_change_password boolean NOT NULL DEFAULT false/);
  // 默认值守卫在（漂移即拒启）：bootstrap 与存量行都靠这个默认值保持 false。
  assert.match(sql, /默认值不是 false/);
});

// ---------------------------------------------------------------------------
// ② 自助改密端点 `POST /api/me/password`（提交 3）
// ---------------------------------------------------------------------------

const OLD_PW = 'old-secret-1';
const NEW_PW = 'new-secret-2';

/** 一个有两条现存会话的用户（当前 + 待吊销），返回 cookie 与 pool 里的用户行。 */
async function setupSelfService({ mustChange = true } = {}) {
  const pool = new MustChangePool({ users: [ADMIN] });
  const user = await seedUser(pool, {
    login: 'erin', password: OLD_PW, fdeName: 'erin', mustChange,
  });
  const s = await startServer({ pool });
  const current = await loginCookieFor({ ...s, login: 'erin', password: OLD_PW });
  // #1219 片 3a：两个版本号均必填 —— 传该用户当刻的值。
  const other = await auth.createSession(pool, user.id, {
    expectedAuthEpoch: Number(user.auth_epoch ?? 0), expectedAuthPolicyEpoch: Number(user.auth_policy_epoch ?? 0),
  });
  return { pool, user, server: s.server, config: s.config, base: s.base, close: s.close,
    cookie: current.cookie, currentToken: current.token, otherToken: other.token };
}

function postPassword({ base, cookie, body }) {
  return fetch(`${base}/api/me/password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

test('#255② 成功改密：哈希变、旗标清 false、当前会话保留、其它会话被吊销', async () => {
  const t = await setupSelfService();
  try {
    const before = t.user.password_hash;
    const res = await postPassword({ base: t.base, cookie: t.cookie, body: { current_password: OLD_PW, new_password: NEW_PW } });
    assert.equal(res.status, 200, `应 200（实际 ${res.status}：${await res.clone().text()}）`);
    const body = await res.json();
    assert.deepEqual(body, { ok: true, password_change_required: false, sessions_revoked: 1 });

    assert.notEqual(t.user.password_hash, before, 'password_hash 已换');
    assert.equal(t.user.must_change_password, false, '旗标已清（这就是改密屏的出口）');

    // 当前会话**必须还活着**：照抄管理员那条的全量吊销会把人当场踢下线 = 体感改密失败。
    const me = await fetch(`${t.base}/api/me`, { headers: { cookie: t.cookie } });
    assert.equal(me.status, 200, '当前会话改完仍可用（不得被吊销）');
    assert.equal((await me.json()).user.login, 'erin');

    // 其它会话必须被吊销（换口令的意义之一就是让别人的副本失效）。
    const stale = await fetch(`${t.base}/api/me`, { headers: { cookie: `${t.config.cookie.name}=${t.otherToken}` } });
    assert.equal(stale.status, 401, '该用户其它 login_sessions 已吊销');

    // 新口令真的能登录、旧口令真的不能。
    const reLogin = await fetch(`${t.base}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'erin', password: NEW_PW }),
    });
    assert.equal(reLogin.status, 200, '新口令可登录');
    const oldLogin = await fetch(`${t.base}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'erin', password: OLD_PW }),
    });
    assert.equal(oldLogin.status, 401, '旧口令已失效');
  } finally {
    await t.close();
  }
});

test('#255② 当前口令不对 → 401 invalid_credentials（复用登录码）且哈希与旗标一字不动', async () => {
  const t = await setupSelfService();
  try {
    const before = t.user.password_hash;
    const res = await postPassword({ base: t.base, cookie: t.cookie, body: { current_password: 'wrong-' + OLD_PW, new_password: NEW_PW } });
    assert.equal(res.status, 401);
    const body = await res.json();
    // 复用登录的错误码（不是新造码）——与 §1.2 里 `invalid_credentials` 的语义一致。
    assert.equal(body.error.code, 'invalid_credentials');
    assert.equal(t.user.password_hash, before, '哈希未变');
    assert.equal(t.user.must_change_password, true, '旗标未被误清');
    const me = await fetch(`${t.base}/api/me`, { headers: { cookie: t.cookie } });
    assert.equal(me.status, 200, '改密失败不得动当前会话');
  } finally {
    await t.close();
  }
});

test('#255② 新口令与当前相同 → 400 validation_failed + details.field=new_password（哈希不变）', async () => {
  const t = await setupSelfService();
  try {
    const before = t.user.password_hash;
    const res = await postPassword({ base: t.base, cookie: t.cookie, body: { current_password: OLD_PW, new_password: OLD_PW } });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, 'validation_failed');
    assert.equal(body.error.details.field, 'new_password', '前端要靠 field 标红正确的那一格');
    assert.equal(t.user.password_hash, before);
    assert.equal(t.user.must_change_password, true, '被拒的改密不得清旗标');
  } finally {
    await t.close();
  }
});

test('#255② 字段缺失/畸形一律 400 validation_failed 且不消耗 scrypt；非 POST 405', async () => {
  const t = await setupSelfService();
  try {
    for (const [body, field] of [
      [{ new_password: NEW_PW }, 'current_password'],
      [{ current_password: OLD_PW }, 'new_password'],
      [{ current_password: OLD_PW, new_password: '' }, 'new_password'],
      [{ current_password: '', new_password: NEW_PW }, 'current_password'],
      [{ current_password: OLD_PW, new_password: 'x'.repeat(257) }, 'new_password'],
    ]) {
      const res = await postPassword({ base: t.base, cookie: t.cookie, body });
      assert.equal(res.status, 400, `${JSON.stringify(body)} 应 400`);
      const json = await res.json();
      assert.equal(json.error.code, 'validation_failed');
      assert.equal(json.error.details?.field, field, `details.field 必须是 ${field}`);
    }
    const get = await fetch(`${t.base}/api/me/password`, { headers: { cookie: t.cookie } });
    assert.equal(get.status, 405);
  } finally {
    await t.close();
  }
});

test('#255② 未登录 → 401 unauthorized（复用既有码，不新造）', async () => {
  const t = await setupSelfService();
  try {
    const res = await postPassword({ base: t.base, body: { current_password: OLD_PW, new_password: NEW_PW } });
    assert.equal(res.status, 401);
    assert.equal((await res.json()).error.code, 'unauthorized');
    const badCookie = await postPassword({ base: t.base, cookie: `${t.config.cookie.name}=nope`, body: { current_password: OLD_PW, new_password: NEW_PW } });
    assert.equal(badCookie.status, 401, '会话不存在同样 401');
  } finally {
    await t.close();
  }
});

test('#255② 审计恰好一条 user.password_changed（actor=本人），details 绝不写口令明文', async () => {
  const t = await setupSelfService();
  try {
    const res = await postPassword({ base: t.base, cookie: t.cookie, body: { current_password: OLD_PW, new_password: NEW_PW } });
    assert.equal(res.status, 200);
    const entries = t.pool.audit.filter((a) => a.action === 'user.password_changed');
    assert.equal(entries.length, 1, '恰一条（不多写噪声、不少写）');
    assert.equal(entries[0].actor_id, t.user.id, 'actor = 本人');
    assert.equal(entries[0].target, 'erin');
    const details = JSON.parse(entries[0].details);
    assert.equal(details.self_service, true);
    assert.equal(details.sessions_revoked, 1);
    const serialized = JSON.stringify(entries[0]);
    assert.ok(!serialized.includes(OLD_PW), '审计不得出现当前口令明文');
    assert.ok(!serialized.includes(NEW_PW), '审计不得出现新口令明文');
    assert.ok(!/password_hash|token_hash/i.test(serialized), '不得把哈希/令牌塞进审计');

    // 失败路径不写这条审计（否则爆破会把审计表刷满噪声）。
    await postPassword({ base: t.base, cookie: t.cookie, body: { current_password: 'nope', new_password: 'another-3' } });
    assert.equal(t.pool.audit.filter((a) => a.action === 'user.password_changed').length, 1,
      '改密失败不得再写 user.password_changed');
  } finally {
    await t.close();
  }
});

test('#255② 当前口令被连续猜错会限流（防「会话 cookie 被偷后爆破当前口令」）', async () => {
  const t = await setupSelfService();
  try {
    let last = null;
    for (let i = 0; i < 6; i += 1) {
      last = await postPassword({ base: t.base, cookie: t.cookie, body: { current_password: `guess-${i}`, new_password: NEW_PW } });
    }
    assert.equal(last.status, 429, `第 6 次应 429（实际 ${last.status}）`);
    assert.equal((await last.json()).error.code, 'rate_limited');
    assert.ok(last.headers.get('retry-after'), '带 Retry-After');
  } finally {
    await t.close();
  }
});

// ---------------------------------------------------------------------------
// ②b `confirm_password`（#255 收尾）：服务端补上客户端一致性校验，但**保持可选**
//
// 背景：前端表单会多发这一格，而服务端历史上忽略未知键 ⇒「两次新口令是否一致」只在前端判，
// 绕过前端的调用可以把两个不同的新口令发上去照样成功。这三条用例各自钉住一个方向：
//   ① 带了且相等 ⇒ 200（成功路径不回退，也钉住「比的是 new_password 而不是 current_password」：
//      拿它跟 current_password 比的写法在这条上就会报 400）；
//   ② 带了但不等 ⇒ 400 validation_failed + details.field='confirm_password'（含 confirm==旧口令 这一格，
//      它是「比错了对象」最直接的探针：跟 current_password 比就会误放行）；
//   ③ 完全没带 ⇒ 仍 200（向后兼容；把它改成必填就是红在这里）。
// 另加两条顺序守卫：旧口令错误的响应**不得因这条新规则而改变**（不向未通过旧口令校验的人泄露）。
// ---------------------------------------------------------------------------

test('#255②b 带了 confirm_password 且与 new_password 相同 → 200（成功路径不回退）且审计仍无明文', async () => {
  const t = await setupSelfService();
  try {
    const before = t.user.password_hash;
    const res = await postPassword({
      base: t.base, cookie: t.cookie,
      body: { current_password: OLD_PW, new_password: NEW_PW, confirm_password: NEW_PW },
    });
    assert.equal(res.status, 200, `应 200（实际 ${res.status}：${await res.clone().text()}）`);
    assert.deepEqual(await res.json(), { ok: true, password_change_required: false, sessions_revoked: 1 });
    assert.notEqual(t.user.password_hash, before, '哈希已换');
    assert.equal(t.user.must_change_password, false, '旗标已清');

    // 审计仍恰一条、仍不含明文（confirm_password 走的是校验，不是「多一个要落库的字段」）。
    const entries = t.pool.audit.filter((a) => a.action === 'user.password_changed');
    assert.equal(entries.length, 1);
    const serialized = JSON.stringify(entries[0]);
    assert.ok(!serialized.includes(OLD_PW) && !serialized.includes(NEW_PW), '审计不得出现口令明文');
    assert.ok(!serialized.includes('confirm_password'), '审计 details 形状不变（不新增字段）');
  } finally {
    await t.close();
  }
});

test('#255②b 带了 confirm_password 但与 new_password 不同 → 400 validation_failed + details.field=confirm_password', async () => {
  const t = await setupSelfService();
  try {
    const before = t.user.password_hash;
    for (const [body, why] of [
      // 两个不同的新口令：就是本单要挡的那个洞（以前服务端照单全收）。
      [{ current_password: OLD_PW, new_password: NEW_PW, confirm_password: 'typo-' + NEW_PW }, '拼写不一致'],
      // confirm == **旧**口令：钉住「比的对象是 new_password」——写成比 current_password 就会在这条上误放行。
      [{ current_password: OLD_PW, new_password: NEW_PW, confirm_password: OLD_PW }, 'confirm 填的是旧口令'],
      // 畸形值（空串 / null / 非字符串）都是「带了且不等」，同一个口径，不拆成两套判据。
      [{ current_password: OLD_PW, new_password: NEW_PW, confirm_password: '' }, '空串'],
      [{ current_password: OLD_PW, new_password: NEW_PW, confirm_password: null }, 'null'],
      [{ current_password: OLD_PW, new_password: NEW_PW, confirm_password: 123 }, '非字符串'],
    ]) {
      const res = await postPassword({ base: t.base, cookie: t.cookie, body });
      assert.equal(res.status, 400, `${why}：应 400（实际 ${res.status}：${await res.clone().text()}）`);
      const json = await res.json();
      assert.equal(json.error.code, 'validation_failed', `${why}：错误码沿用既有口径，不新造码`);
      assert.equal(json.error.details?.field, 'confirm_password', `${why}：前端要靠 field 标红确认那一格`);
    }

    assert.equal(t.user.password_hash, before, '被拒的改密不得换哈希');
    assert.equal(t.user.must_change_password, true, '被拒的改密不得清旗标');
    assert.equal(t.pool.audit.filter((a) => a.action === 'user.password_changed').length, 0,
      '校验失败不写 user.password_changed（与其它失败路径同一个口径）');
    const me = await fetch(`${t.base}/api/me`, { headers: { cookie: t.cookie } });
    assert.equal(me.status, 200, '改密被拒不得动当前会话');
  } finally {
    await t.close();
  }
});

test('#255②b 完全没带 confirm_password → 仍 200（向后兼容：**不得变成必填**）', async () => {
  const t = await setupSelfService();
  try {
    const res = await postPassword({ base: t.base, cookie: t.cookie, body: { current_password: OLD_PW, new_password: NEW_PW } });
    assert.equal(res.status, 200, `老调用方（不带这一格）应仍 200（实际 ${res.status}：${await res.clone().text()}）`);
    assert.deepEqual(await res.json(), { ok: true, password_change_required: false, sessions_revoked: 1 });
    assert.equal(t.user.must_change_password, false, '旗标照旧被清（与带 confirm 的成功路径同一结果）');
  } finally {
    await t.close();
  }
});

test('#255②b 旧口令错误的响应一字不变（带不带 confirm、confirm 对不对都不例外）', async () => {
  const t = await setupSelfService();
  try {
    const before = t.user.password_hash;
    const without = await postPassword({ base: t.base, cookie: t.cookie, body: { current_password: 'nope', new_password: NEW_PW } });
    const baselineStatus = without.status;
    const baselineBody = JSON.stringify(await without.json());

    for (const body of [
      { current_password: 'nope', new_password: NEW_PW },
      // 旧口令错 **且** 两次新口令也不一致：必须先报旧口令（401），不得因为新加的这条变成 400。
      { current_password: 'nope', new_password: NEW_PW, confirm_password: 'typo-' + NEW_PW },
      { current_password: 'nope', new_password: NEW_PW, confirm_password: NEW_PW },
      // 旧口令错 + confirm 畸形：同理。
      { current_password: 'nope', new_password: NEW_PW, confirm_password: null },
    ]) {
      const res = await postPassword({ base: t.base, cookie: t.cookie, body });
      assert.equal(res.status, baselineStatus, `${JSON.stringify(body)}：状态码与不带这一格时相同`);
      assert.equal(JSON.stringify(await res.json()), baselineBody, `${JSON.stringify(body)}：响应体一字不变`);
    }

    assert.equal(baselineStatus, 401, '基线就是既有的 401 invalid_credentials');
    assert.ok(baselineBody.includes('invalid_credentials'), '错误码复用登录那一个（不新造）');
    assert.ok(!baselineBody.includes('confirm_password'), '旧口令错的人看不到 confirm 那一格的任何信息');
    assert.equal(t.user.password_hash, before, '哈希未动');
    assert.equal(t.user.must_change_password, true, '旗标未动');
  } finally {
    await t.close();
  }
});

test('#255②b confirm_password 不参与限流计数（它是客户端自洽问题，不是凭据猜测）', async () => {
  const t = await setupSelfService();
  try {
    for (let i = 0; i < 6; i += 1) {
      const res = await postPassword({
        base: t.base, cookie: t.cookie,
        body: { current_password: OLD_PW, new_password: NEW_PW, confirm_password: `typo-${i}` },
      });
      assert.equal(res.status, 400, `第 ${i + 1} 次仍应是 400（实际 ${res.status}）`);
    }
    const ok = await postPassword({
      base: t.base, cookie: t.cookie,
      body: { current_password: OLD_PW, new_password: NEW_PW, confirm_password: NEW_PW },
    });
    assert.equal(ok.status, 200, '连错 6 次 confirm 不得把限流器打进 429（只有凭据猜错才计数）');
  } finally {
    await t.close();
  }
});

// ---------------------------------------------------------------------------
// ③ 受限会话门（提交 4）：`must_change_password=true` ⇒ 除放行清单外的 `/api/*` 一律 403
// ---------------------------------------------------------------------------

const PREVIEW_HOST = 'erin-p-22000.fde.erix.vip';

/** 受限会话 + 一片预览端口（forward-auth 要用）。 */
async function setupGate({ mustChange = true, login = 'erin', role = 'fde' } = {}) {
  const pool = new MustChangePool({
    users: [ADMIN],
    allocations: [{
      id: 'pa-255', fde_id: `u-${login}`, state: 'active', exposure: 'public',
      hostname: PREVIEW_HOST, url: `https://${PREVIEW_HOST}`, port: 22000,
    }],
  });
  const s = await startServer({ pool });
  const user = await seedUser(pool, { login, password: OLD_PW, role, fdeName: login, mustChange });
  const { cookie } = await loginCookieFor({ ...s, login, password: OLD_PW });
  return { pool, user, ...s, cookie, loginAuditCount: pool.audit.length };
}

const get = (base, path, cookie) => fetch(`${base}${path}`, { headers: { cookie } });

/** 断言「这个 403 是 forward-auth 自己的判定，不是 #255 的门」——门的 403 一定带这个码。 */
function expectNotGate(body) {
  assert.notEqual(body?.error?.code, 'password_change_required',
    `被受限会话门挡了（清单漏了这一项）：${JSON.stringify(body)}`);
}

test('#255③ 放行清单是显式常量：每条都有 method/path/reason，必需端点一条不能少', () => {
  assert.ok(Array.isArray(RESTRICTED_SESSION_ALLOWLIST) && RESTRICTED_SESSION_ALLOWLIST.length >= 8,
    '清单必须是非空常量数组');
  for (const entry of RESTRICTED_SESSION_ALLOWLIST) {
    assert.ok(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', '*'].includes(entry.method), `method 非法：${entry.method}`);
    assert.ok(typeof entry.path === 'string' && entry.path.startsWith('/api/'), `path 必须是 /api/ 开头：${entry.path}`);
    assert.ok(typeof entry.reason === 'string' && entry.reason.length >= 20,
      `${entry.method} ${entry.path} 缺理由——清单就是契约，没有理由的条目会被下一个人顺手删掉`);
    assert.ok(Object.isFrozen(entry), `${entry.method} ${entry.path} 必须冻结（防运行时被改）`);
  }
  // 必需项（工单判据）：少任何一条都是「把自己锁在门外」。
  for (const [method, path] of [
    ['GET', '/api/me'], ['POST', '/api/me/password'],
    ['POST', '/api/auth/logout'], ['POST', '/api/logout'],
    ['POST', '/api/auth/login'], ['POST', '/api/auth/login/preflight'], ['POST', '/api/auth/login/totp'], ['POST', '/api/login'],
    ['GET', '/api/forward-auth'], ['POST', '/api/forward-auth'],
  ]) {
    assert.ok(restrictedSessionAllows(method, path), `放行清单少了 ${method} ${path}`);
  }
  assert.ok(restrictedSessionAllows('GET', '/api/internal/claim'), '/api/internal/* 必须整段放行（不带 cookie）');
  // forward-auth 的理由必须留在清单里（它不在浏览器语义里，最容易被「顺手收紧」）。
  const fa = RESTRICTED_SESSION_ALLOWLIST.find((e) => e.path === '/api/forward-auth');
  assert.match(fa.reason, /Traefik|预览/, 'forward-auth 的条目要写明「挡住 = 整片预览挂」');
});

test('#255③ 纯判据：清单外一律挡，清单内一律放（HEAD 按 GET 判）', () => {
  assert.equal(restrictedSessionAllows('GET', '/api/sessions'), false);
  assert.equal(restrictedSessionAllows('POST', '/api/sessions'), false);
  assert.equal(restrictedSessionAllows('GET', '/api/admin/users'), false);
  assert.equal(restrictedSessionAllows('GET', '/api/me/ports'), false);
  assert.equal(restrictedSessionAllows('GET', '/api/sessions/x/events'), false);
  assert.equal(restrictedSessionAllows('GET', '/api/me'), true);
  assert.equal(restrictedSessionAllows('HEAD', '/api/me'), true, 'HEAD 是 GET 的子集，同一份放行理由');
  assert.equal(restrictedSessionAllows('GET', '/api/me/password'), true, '不限方法：非 POST 该拿 405，不是 403');
  // `/api/me` 的前缀不能顺手写成 startsWith，否则 `/api/me/ports` 会被误放。
  assert.equal(restrictedSessionAllows('GET', '/api/meeee'), false);
  // #450 A2：`/api/site` 本身是公开端点（无会话也 200），拿「欠不欠改密」挡它不自洽；
  // 被挡的后果还是**静默降级**（前端 host 闸 fail-open ⇒ 受限会话在错的 host 上照样渲染出一片 404）。
  assert.equal(restrictedSessionAllows('GET', '/api/site'), true, '/api/site 必须在放行清单里（#450 A2）');
});

test('#255③ 清单内不被挡：GET /api/site 200（#450 A2 的 host 信息端点，公开零秘密）', async () => {
  const t = await setupGate();
  try {
    const res = await get(t.base, '/api/site', t.cookie);
    assert.equal(res.status, 200, `应 200（实际 ${res.status}：${await res.clone().text()}）`);
    const body = await res.json();
    assert.notEqual(body?.error?.code, 'password_change_required', '受限会话不该被 host 信息端点挡在门外');
    // 键集合（零秘密）与两个值的来源在 portal/test/http.test.js 里逐条钉住（那里给了完整 config）；
    // 本例只关心「门有没有把它挡掉」。
    assert.equal(body.error, undefined, `不是错误信封（实际 ${JSON.stringify(body)}）`);
  } finally {
    await t.close();
  }
});

test('#255③ 旗标为真 ⇒ 清单外的 GET /api/sessions 一律 403 password_change_required（且不写审计）', async () => {
  const t = await setupGate();
  try {
    const res = await get(t.base, '/api/sessions', t.cookie);
    assert.equal(res.status, 403, `应 403（实际 ${res.status}）`);
    const body = await res.json();
    assert.equal(body.error.code, 'password_change_required');
    assert.equal(body.error.retryable, false);
    assert.equal(body.error.details.endpoint, 'POST /api/me/password', 'details 要告诉前端去哪儿解锁');
    assert.equal(t.pool.audit.length, t.loginAuditCount,
      '门不写审计：受限会话下 SPA 每个轮询都会撞门，审计会被客户端重试刷成噪声（刻意的，理由写在 http.js）');

    const adminRes = await fetch(`${t.base}/api/admin/users`, { headers: { cookie: t.cookie } });
    assert.equal(adminRes.status, 403, '/api/admin/* 同样受限（本例用户不是 admin，但门排在鉴权之前）');
    assert.equal((await adminRes.json()).error.code, 'password_change_required');
  } finally {
    await t.close();
  }
});

test('#255③ 清单内不被挡：GET /api/me 200（旗标随 user 下发）', async () => {
  const t = await setupGate();
  try {
    const res = await get(t.base, '/api/me', t.cookie);
    assert.equal(res.status, 200, `应 200（实际 ${res.status}：${await res.clone().text()}）`);
    const body = await res.json();
    assert.equal(body.user.login, 'erin');
    // 前端就是靠这一列决定把用户弹到改密屏（§2.6）；挡掉 /api/me = SPA 只看见一片 403。
    assert.equal(body.user.must_change_password, true, 'findSessionUser 必须把旗标带出来');
  } finally {
    await t.close();
  }
});

test('#255③ 出口不被挡：POST /api/me/password 到得了 handler（删掉清单里这条 ⇒ 本例必须红）', async () => {
  const t = await setupGate();
  try {
    // 用「错当前口令」探：到得了 handler 就是 401 invalid_credentials；被门挡则是 403。
    const res = await postPassword({ base: t.base, cookie: t.cookie, body: { current_password: 'nope', new_password: NEW_PW } });
    const body = await res.json();
    assert.notEqual(body?.error?.code, 'password_change_required', '改密出口不得被门挡住（挡住 = 死锁）');
    assert.equal(res.status, 401, `handler 自己的 401 invalid_credentials（实际 ${res.status}：${JSON.stringify(body)}）`);
    assert.equal(body.error.code, 'invalid_credentials');
  } finally {
    await t.close();
  }
});

test('#255③ ⚠ forward-auth 不受限：带着受限会话的 cookie 也照常放行（把 forward-auth 纳入受限 ⇒ 本例必须红）', async () => {
  const t = await setupGate();
  try {
    // Traefik 的 authRequestHeaders 白名单里带 `Cookie`（routes.js），所以这枚受限会话的登录 cookie
    // 会原样出现在 forward-auth 请求上；本例故意把它发出去，模拟「portal 与预览共享 cookie 作用域」。
    const edge = { 'x-forwarded-host': PREVIEW_HOST, 'x-forwarded-method': 'GET', 'x-forwarded-uri': '/', cookie: t.cookie };
    const res = await fetch(`${t.base}/api/forward-auth`, { headers: edge });
    const body = await res.json().catch(() => ({}));
    expectNotGate(body);
    assert.equal(res.status, 200, `public 预览应放行（实际 ${res.status}：${JSON.stringify(body)}）`);
    assert.equal(res.headers.get('x-auth-user'), 'erin', 'X-Auth-User 照旧下发');

    // 反向确认「不是所有 403 都算过」：private + 无凭证时的 403 必须是 forward-auth 自己的码（§2.7）。
    t.pool.allocations[0].exposure = 'private';
    const denied = await fetch(`${t.base}/api/forward-auth`, {
      headers: { 'x-forwarded-host': PREVIEW_HOST, 'x-forwarded-method': 'GET', 'x-forwarded-uri': '/' },
    });
    const deniedBody = await denied.json();
    expectNotGate(deniedBody);
    assert.equal(denied.status, 403);
    assert.equal(deniedBody.error.code, 'preview_ticket_required', 'deny 走 §2.7 自己的码，不是门的码');
  } finally {
    await t.close();
  }
});

test('#255③ 登录/登出新旧两条路径都不被挡（受限用户必须能退出、能重新登录）', async () => {
  const t = await setupGate();
  try {
    // 旧路径（307）：门在 307 重写**之前**，所以这两条也在清单里。
    const legacyLogin = await fetch(`${t.base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: t.cookie },
      body: JSON.stringify({ login: 'erin', password: OLD_PW }),
      redirect: 'manual',
    });
    assert.equal(legacyLogin.status, 307, `旧登录路径不得被门挡（实际 ${legacyLogin.status}）`);
    assert.equal(legacyLogin.headers.get('location'), '/api/auth/login');

    const legacyLogout = await fetch(`${t.base}/api/logout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: t.cookie },
      body: '{}',
      redirect: 'manual',
    });
    assert.equal(legacyLogout.status, 307, `旧登出路径不得被门挡（实际 ${legacyLogout.status}）`);
    assert.equal(legacyLogout.headers.get('location'), '/api/auth/logout');

    // 新路径：登出真身 204 + 会话吊销；重新登录（同一条口令，旗标仍在）照样拿得到会话。
    const logout = await fetch(`${t.base}/api/auth/logout`, { method: 'POST', headers: { cookie: t.cookie } });
    assert.equal(logout.status, 204, '登出永远可达');
    assert.equal((await get(t.base, '/api/me', t.cookie)).status, 401, '会话已吊销');

    const again = await loginCookieFor({ ...t, login: 'erin', password: OLD_PW });
    assert.equal(again.body.status, 'authenticated', '重新登录不被门挡');
    assert.equal((await get(t.base, '/api/sessions', again.cookie)).status, 403, '新会话仍然受限（旗标没清）');
  } finally {
    await t.close();
  }
});

test('#255③ 旗标为假 ⇒ 一切照旧（不得把所有人挡在门外）', async () => {
  const t = await setupGate({ mustChange: false });
  try {
    const res = await get(t.base, '/api/sessions', t.cookie);
    assert.equal(res.status, 200, `flag=false 必须照旧 200（实际 ${res.status}：${await res.clone().text()}）`);
    assert.deepEqual(await res.json(), { items: [], next_cursor: null });
    assert.equal((await get(t.base, '/api/me', t.cookie)).status, 200);
    assert.equal((await fetch(`${t.base}/api/forward-auth`, {
      headers: { 'x-forwarded-host': PREVIEW_HOST, 'x-forwarded-method': 'GET', cookie: t.cookie },
    })).status, 200);
  } finally {
    await t.close();
  }
});

test('#255③ 门不改既有语义：无 cookie / 坏 cookie 仍是 401 unauthorized；静态资源与健康检查不受管', async () => {
  const t = await setupGate();
  try {
    for (const headers of [{}, { cookie: `${t.config.cookie.name}=nope` }]) {
      const res = await fetch(`${t.base}/api/sessions`, { headers });
      assert.equal(res.status, 401, `未认证仍走 handler 的 401（实际 ${res.status}）`);
      assert.equal((await res.json()).error.code, 'unauthorized');
    }
    // 门只管 `/api/*`：SPA 外壳必须照常（否则「改密屏」这个页面本身都打不开）；
    // /api/health 在 routeApi **之前**就被 `route()` 接走 ⇒ 根本进不了门（本 fake 的迁移台账不全，
    // 健康检查自己会回 503，那与门无关）⇒ 这里钉的是「不是 403」，不是 200。
    assert.equal((await fetch(`${t.base}/`, { headers: { cookie: t.cookie } })).status, 200);
    const health = await fetch(`${t.base}/api/health`, { headers: { cookie: t.cookie } });
    assert.notEqual(health.status, 403, '健康检查/探针绝不允许被受限会话门挡（挡了会把「全员欠改密」误判成站点故障）');
    assert.notEqual((await health.json()).error?.code, 'password_change_required');
  } finally {
    await t.close();
  }
});

test('#255③ 每请求恰查一次 login_sessions（门与 requireSession 共用请求内缓存，不是每请求两次）', async () => {
  const gated = await setupGate({ mustChange: false }); // flag=false ⇒ 走到 handler，两边都会要会话
  try {
    await get(gated.base, '/api/sessions', gated.cookie);
    const lookups = gated.pool.sqlLog.filter(({ sql }) => sql.includes('FROM login_sessions s')).length;
    assert.equal(lookups, 1, `放行清单外的请求应只查一次会话（实际 ${lookups} 次）`);
  } finally {
    await gated.close();
  }
  const blocked = await setupGate({ mustChange: true });
  try {
    await get(blocked.base, '/api/sessions', blocked.cookie);
    assert.equal(blocked.pool.sqlLog.filter(({ sql }) => sql.includes('FROM login_sessions s')).length, 1,
      '被挡的请求也只查一次（门查完就返回，不会再进 handler）');
  } finally {
    await blocked.close();
  }
});

test('#255③ 端到端闭环：改完密门立即解锁（清旗标后同一会话可用），错口令期间始终 403', async () => {
  const t = await setupGate({ mustChange: true });
  try {
    assert.equal((await get(t.base, '/api/sessions', t.cookie)).status, 403);
    const wrong = await postPassword({ base: t.base, cookie: t.cookie, body: { current_password: 'nope', new_password: NEW_PW } });
    assert.equal(wrong.status, 401);
    assert.equal((await get(t.base, '/api/sessions', t.cookie)).status, 403, '改密失败 ⇒ 仍然受限');

    const ok = await postPassword({ base: t.base, cookie: t.cookie, body: { current_password: OLD_PW, new_password: NEW_PW } });
    assert.equal(ok.status, 200, `改密应成功（实际 ${ok.status}：${await ok.clone().text()}）`);
    const unlocked = await get(t.base, '/api/sessions', t.cookie);
    assert.equal(unlocked.status, 200, '旗标已清 ⇒ 同一会话立刻解锁（不得要求重新登录）');
  } finally {
    await t.close();
  }
});

// ---------------------------------------------------------------------------
// ④ 登录响应增字段 `password_change_required`（提交 5，纯 additive）
// ---------------------------------------------------------------------------

// #472 片 A：登录/会话的 user DTO 多一个 `file_upload_enabled`（四条路径共用的 `toSessionUser`）。
// 这一行就是「新增键必须同时改这条用例」的那一处：删掉它 ⇒ 新用例（user-file-upload-flag.test.js）该红。
// 切片 1（迁移 0064）：同一个 `toSessionUser` 的 user DTO 多了 `role_id` / `role_name` / `is_admin`（`role` 兼容保留）。
const USER_DTO_KEYS = ['id', 'login', 'display_name', 'role', 'role_id', 'role_name', 'is_admin', 'fde_name', 'auth_source', 'file_upload_enabled', 'locale'].sort();

test('#255④ 口令直通分支：flag 真 / 假两种用户的 password_change_required 各为 true / false', async () => {
  for (const mustChange of [true, false]) {
    const t = await setupGate({ mustChange, login: mustChange ? 'flagged' : 'plain' });
    try {
      const res = await fetch(`${t.base}/api/auth/login`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ login: t.user.login, password: OLD_PW }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok('password_change_required' in body, '字段必须**存在**（false 也要出现，不能靠缺省省掉）');
      assert.equal(typeof body.password_change_required, 'boolean', '必须是布尔，不是 undefined/字符串');
      assert.equal(body.password_change_required, mustChange, `flag=${mustChange} 时字段必须是 ${mustChange}`);
      // 既有契约不回退（§2.2）：status 与 user DTO 形状一字未动。
      assert.equal(body.status, 'authenticated');
      assert.deepEqual(Object.keys(body.user).sort(), USER_DTO_KEYS, 'user DTO 不得被这次增字段改动');
      assert.ok(res.headers.get('set-cookie')?.includes(t.config.cookie.name), 'cookie 照旧下发');
    } finally {
      await t.close();
    }
  }
});

test('#255④ TOTP 分支（第二步才发会话）同样带该字段；中间的 totp_required 响应不受影响', async () => {
  for (const mustChange of [true, false]) {
    const pool = new MustChangePool({ users: [ADMIN] });
    const login = mustChange ? 'totp-flagged' : 'totp-plain';
    const secret = totp.generateSecret(20);
    await seedUser(pool, { login, password: OLD_PW, mustChange, totpSecret: secret });
    const s = await startServer({ pool });
    try {
      const step1 = await fetch(`${s.base}/api/auth/login`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ login, password: OLD_PW }),
      });
      const body1 = await step1.json();
      // #1214 片 1b：第一步状态一律 `pending`（`required`/`verified` 说清进度）。
      assert.equal(body1.status, 'pending');
      assert.deepEqual(body1.required, ['password', 'totp']);
      assert.deepEqual(body1.verified, ['password']);
      assert.equal(step1.headers.get('set-cookie'), null, '第一步尚未登录，不发 cookie');
      // 中间响应**不加**这一位：此刻还没有会话，谈不上受限（口径写进 §2.2/§2.3）。
      assert.deepEqual(
        Object.keys(body1).sort(),
        ['expires_in', 'pending_token', 'required', 'status', 'verified'],
        'pending 响应不带 password_change_required（此刻无会话）',
      );

      const step2 = await fetch(`${s.base}/api/auth/login/totp`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pending_token: body1.pending_token, code: totp.totp(secret) }),
      });
      assert.equal(step2.status, 200, `第二步应成功（实际 ${step2.status}：${await step2.clone().text()}）`);
      const body2 = await step2.json();
      assert.equal(body2.password_change_required, mustChange,
        `注册了 TOTP 的受限账号必须在第二步就拿到旗标（否则只能靠第一个 403 发现自己要改密）`);
      assert.deepEqual(Object.keys(body2.user).sort(), USER_DTO_KEYS);
      assert.ok(step2.headers.get('set-cookie')?.includes(s.config.cookie.name));
    } finally {
      await s.close();
    }
  }
});

test('#255④ 闭环：改完密再登录 ⇒ 该位翻成 false（与受限会话门的解锁同一件事实在两处一致）', async () => {
  const t = await setupGate({ mustChange: true });
  try {
    assert.equal((await loginCookieFor({ ...t, login: 'erin', password: OLD_PW })).body.password_change_required, true);
    const changed = await postPassword({ base: t.base, cookie: t.cookie, body: { current_password: OLD_PW, new_password: NEW_PW } });
    assert.equal(changed.status, 200);
    const after = await loginCookieFor({ ...t, login: 'erin', password: NEW_PW });
    assert.equal(after.body.password_change_required, false, '改密后再登录 ⇒ 不再受限');
    assert.equal((await get(t.base, '/api/sessions', after.cookie)).status, 200, '登录响应与门的判定必须一致');
  } finally {
    await t.close();
  }
});

test('#255④ 登录失败路径不受影响：错口令仍 401 invalid_credentials（不新增错误码、不泄露旗标）', async () => {
  const t = await setupGate({ mustChange: true });
  try {
    const res = await fetch(`${t.base}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'erin', password: 'wrong-' + OLD_PW }),
    });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.error.code, 'invalid_credentials');
    assert.equal('password_change_required' in body, false, '失败响应不发这一位（口令错的人本就还没会话）');
    assert.equal(res.headers.get('set-cookie'), null);
  } finally {
    await t.close();
  }
});

// ---------------------------------------------------------------------------
// ⑤ 文档与实现不漂移（提交 6）：口径的单一真相在 docs/api/portal.md，代码清单必须逐条出现在文档里
// ---------------------------------------------------------------------------

test('#255⑤ portal.md：新端点、新错误码、登录新字段、§2.11a 门与放行清单逐条对齐（防漂移）', () => {
  const doc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.md'), 'utf8');
  const section = (start, end) => {
    const a = doc.indexOf(start);
    assert.notEqual(a, -1, `docs/api/portal.md 找不到锚点 ${start}`);
    const b = doc.indexOf(end, a);
    assert.notEqual(b, -1, `docs/api/portal.md 锚点 ${start} 之后找不到 ${end}`);
    return doc.slice(a, b);
  };

  // §0.1 端点清单
  const toc = section('### 0.1 The endpoint inventory', '## 1. General conventions');
  assert.match(toc, /POST \/api\/me\/password/, '新端点必须进端点表');
  // #1220 片 3：identifier-first preflight 也必须进端点表（英文 + 中文镜像各钉一次）。
  assert.match(toc, /POST \/api\/auth\/login\/preflight/, '#1220 preflight 必须进 §0.1 端点表（英文）');
  {
    const zhDoc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.zh.md'), 'utf8');
    const zhTocStart = zhDoc.indexOf('### 0.1 端点清单');
    assert.notEqual(zhTocStart, -1, 'portal.zh.md 的 §0.1 中文抬头必须还在');
    const zhToc = zhDoc.slice(zhTocStart, zhDoc.indexOf('## 1. 通用约定', zhTocStart));
    assert.match(zhToc, /POST \/api\/auth\/login\/preflight/, '#1220 preflight 必须进 §0.1 端点表（中文镜像）');
  }

  // §1.2 错误码表
  const codes = section('### 1.2 The general error codes', '### 1.3 Pagination');
  assert.match(codes, /403 \| `password_change_required`/, '错误码表必须有这一行（前端只按 code 分支）');
  assert.match(codes, /the restricted session is blocked/);

  // 中文钉（只增不删）：镜像 portal.zh.md 仍保留中文标题与中文原语，防有人误把中文文档一起改掉。
  {
    const zhDoc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.zh.md'), 'utf8');
    assert.ok(zhDoc.includes('### 1.2 通用错误码'), 'portal.zh.md 的 §1.2 标题必须仍是中文');
    assert.match(zhDoc, /受限会话被拦/, 'portal.zh.md 的受限会话原语必须仍是中文');
  }

  // §2.2 / §2.3 登录响应新字段（两个发会话的分支都要写）
  const login = section('### 2.2 `POST /api/auth/login`', '### 2.4 `POST /api/auth/logout`');
  assert.match(login, /"password_change_required"/, '§2.2 的直通响应示例要带这一位');
  // M-7：§2.2 的字段说明行已英文化 ⇒ 锚点换成英文字面（ASCII 括号 + 空格 + 工单号），中文原语挪进下面的镜像钉。
  assert.match(login, /`password_change_required` \(#255, ticket `feat-261013-03`, purely additive\)/, '§2.2 要有这一位的字段说明行（英文原语）');
  assert.match(login, /the `pending` intermediate response and all failure responses \(401\) \*\*do not carry it at all\*\*/, '§2.2 的字段表必须明写英文的「都不带」（M-7：防 §2.3 译完后这条否定整段消失）');
  assert.match(login, /is a \*\*restricted session\*\*/, '§2.2 的字段表要留下「受限会话」的英文原语（M-7）');
  assert.match(login, /a person who has no session yet cannot be called restricted/, '要写明中间响应不带这一位的理由（英文原语，M-10：§2.3c 英文化后不再蹭旧 §2.3c 的中文「不带」）');

  // M-6c：§2.2 的示例区已英文化，钉英文原语，防有人把「中间响应不带这一位」的否定断言整段删掉（只增不删）。
  assert.match(login, /does \*\*not carry\*\* `password_change_required`/, '§2.2 的 pending 中间响应必须明写英文的「不带」');
  assert.match(login, /likewise does \*\*not carry\*\* `password_change_required`/, '§2.3 的「没过齐」pending 响应也要明写「不带」（#1214 合取模型：只剩一枚 pending 形状的中间响应）');
  assert.match(login, /at `pending` the user is not logged in yet/, '中间响应不带的理由（尚未登录）要留在英文文档里');

  // 中文钉（只增不删）：镜像 portal.zh.md 仍保留中文原语，防有人误把中文文档一起改掉。
  {
    const zhDoc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.zh.md'), 'utf8');
    assert.ok(zhDoc.includes('### 2.2 `POST /api/auth/login`'), 'portal.zh.md 的 §2.2 标题必须仍是原样');
    assert.match(zhDoc, /本响应\*\*不带\*\* `password_change_required`/, 'portal.zh.md 的中间响应「不带」原语必须仍是中文');
    assert.ok(zhDoc.includes('`password_change_required`（#255，工单 `feat-261013-03`，纯 additive）'), 'portal.zh.md 的 §2.2 字段说明行必须仍是中文原语（M-7）');
    assert.match(zhDoc, /\*\*都不带\*\*——还没会话的人谈不上受限/, 'portal.zh.md 的字段表「都不带」原语必须仍是中文（M-7）');
  }

  // M-8a/b：§2.3 与 §2.3a 的发会话段已英文化 ⇒ 锚点换英文字面，中文原语挪进下面的镜像钉（条数只增不减）。
  assert.match(login, /\*\*step two is where this branch really issues the session\*\*/, '§2.3 必须留下「第二步才是真正发会话的地方」的英文原语（M-8：防受限旗标的理由被译丢）');
  assert.match(login, /the restricted flag must be carried out here/, '§2.3 要写明受限旗标必须在这里带出去（M-8）');
  assert.match(login, /could only find out that it owes a password change by "the first request returning 403"/, '§2.3 的「只能靠第一个请求返 403 才发现」那条否定要留在英文文档里（M-8）');
  assert.match(login, /\*\*does not change because this field was added\*\*/, '§2.3 的 user 键集不因增字段而变（M-8 英文原语）');
  assert.match(login, /`password_change_required` \(#255\) \*\*must appear and is always a boolean\*\*/, '§2.3a 的 200 响应必须明写「必须出现且恒为布尔」（M-8 英文原语）');
  assert.match(login, /## 2\.3a|### 2\.3a `POST \/api\/auth\/login\/email-code` \(issue #449/, '§2.3a 标题的英文括号必须仍在（M-8 标题已英文化）');
  {
    const zhDoc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.zh.md'), 'utf8');
    assert.match(zhDoc, /\*\*第二步才是本分支真正发会话的地方\*\*/, 'portal.zh.md 的 §2.3「第二步才是真正发会话的地方」原语必须仍是中文（M-8）');
    assert.match(zhDoc, /\*\*不因这次增字段而变\*\*/, 'portal.zh.md 的 §2.3 user 键集原语必须仍是中文（M-8）');
    assert.match(zhDoc, /`password_change_required`（#255）\*\*必须出现且恒为布尔\*\*/, 'portal.zh.md 的 §2.3a「必须出现且恒为布尔」原语必须仍是中文（M-8）');
    assert.ok(zhDoc.includes('### 2.3a `POST /api/auth/login/email-code`（issue #449：邮箱验证码第二步）'), 'portal.zh.md 的 §2.3a 标题必须仍是中文原语（M-8）');
  }

  // M-9：§2.3a 末尾的 SMTP 来源 / fail-open / 认证版本号 / §2.3b resend 已英文化 ⇒ 锚点换英文字面，中文原语挪进下面的镜像钉（条数只增不减）。
  assert.ok(login.includes('an internal email relay and the passphrase is not high-value'), '§2.3a 的 SMTP 块必须留下「目标是内网 email relay、口令非高价值」的英文因果（M-9）');
  assert.ok(login.includes('if it is later switched to a public SMTP, an encrypted column is added then'), '§2.3a 的 SMTP 块「若将来换成公网 SMTP 再上加密」条件句必须是英文且仍是条件句（M-9）');
  assert.ok(login.includes('Never fail-closed to "nobody can log in"'), '§2.3a 的 fail-open 块必须留下「绝不 fail-closed 到所有人登不进」的英文原语（M-9：防 fail-open 被误写成 fail-closed）');
  assert.ok(login.includes('#1082 → #1087 review rework'), '认证版本号块的 issue 链 #1082 → #1087 与 review rework 性质必须留在英文文档（M-9）');
  assert.ok(login.includes('the 60s cooldown does not apply'), '§2.3b 必须留下「零码行 = 首次发信、不套 60s 冷却」的英文原语（M-9）');
  assert.ok(login.includes('### 2.3b `POST /api/auth/login/email-code/resend` (issue #449'), '§2.3b 标题的英文括号与端点路径必须仍在（M-9 标题已英文化）');
  {
    const zhDoc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.zh.md'), 'utf8');
    assert.ok(zhDoc.includes('目标是内网 email relay'), 'portal.zh.md 的 SMTP 块「内网 email relay」原语必须仍是中文（M-9）');
    assert.ok(zhDoc.includes('若将来换成公网 SMTP 再上加密列'), 'portal.zh.md 的 SMTP 块条件句必须仍是中文（M-9）');
    assert.ok(zhDoc.includes('绝不 fail-closed 到「所有人登不进」'), 'portal.zh.md 的 fail-open 块原语必须仍是中文（M-9）');
    assert.ok(zhDoc.includes('#1082 → #1087 返修'), 'portal.zh.md 的认证版本号块 issue 链与「返修」必须仍是中文（M-9）');
    assert.ok(zhDoc.includes('不套 60s 冷却'), 'portal.zh.md 的 §2.3b「不套 60s 冷却」原语必须仍是中文（M-9）');
  }

  // M-10：§2.3c 自助重设口令已英文化 ⇒ 锚点换英文字面（两条否定 / 日期化用户决策 / 三条合取 / 三道闸 / 程序真发消息），中文原语挪进下面的镜像钉（条数只增不减）。
  assert.ok(login.includes('needs neither the old passphrase nor a session'), '§2.3c 开头两条否定（不需要旧口令、也不需要会话）必须都在英文原语里（M-10 #1）');
  assert.ok(login.includes('user decision 2026-12-12, accepted'), '§2.3c「没有邮箱的账号怎么办」的日期与「用户决策 / 接受」性质必须是英文且仍是该性质（M-10 #2）');
  assert.ok(login.includes('cannot self-reset'), '§2.3c 无邮箱账号「无法自助重设」的后果必须留在英文原语里（M-10 #2）');
  assert.ok(login.includes('all three must hold at the same time'), '§2.3c 防枚举「三条必须同时成立」的合取必须是英文原语（M-10 #3）');
  assert.ok(login.includes('missing any one still leaves it probeable'), '§2.3c「缺一件就仍可探测」必须留在英文原语里，不许弱化成「通常能防住」（M-10 #3）');
  assert.ok(login.includes('all of them are new gates'), '§2.3c 限流「全部是新闸」必须是英文原语（M-10 #4）');
  assert.ok(login.includes('it does not reuse the login\'s `emailSendLimiter`'), '§2.3c「不复用登录的 emailSendLimiter」必须是英文原语（M-10 #4）');
  assert.ok(login.includes('weld the quotas of two features together'), '§2.3c「复用等于把两个功能的配额焊在一起」的理由必须留在英文原语里（M-10 #4）');
  assert.ok(login.includes('this is the password-reset code, not the login code'), '§2.3c 邮件正文「这是重设口令的验证码，不是登录验证码」的英文注解必须留在跨度外（M-10 #5）');
  assert.ok(login.includes('portal/src/http.js:6003'), '§2.3c 401 程序真发中文消息必须带 file:line 锚 portal/src/http.js:6003（M-10 #5）');
  assert.ok(login.includes('portal/src/mail-templates.js:28'), '§2.3c 邮件正文「不是登录验证码」程序真发必须带 file:line 锚 portal/src/mail-templates.js:28（M-10 #5）');
  assert.match(login, /`401 password_reset_code_invalid`/, '§2.3c verify 错误表的 401 code 必须逐字在（M-10 #6）');
  {
    const zhDoc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.zh.md'), 'utf8');
    assert.ok(zhDoc.includes('不需要旧口令、也不需要会话'), 'portal.zh.md 的 §2.3c 两条否定原语必须仍是中文（M-10）');
    assert.ok(zhDoc.includes('用户决策 2026-12-12，接受'), 'portal.zh.md 的 §2.3c 日期化用户决策原语必须仍是中文（M-10）');
    assert.ok(zhDoc.includes('无法自助重设'), 'portal.zh.md 的 §2.3c「无法自助重设」原语必须仍是中文（M-10）');
    assert.ok(zhDoc.includes('三条必须同时成立'), 'portal.zh.md 的 §2.3c 防枚举三条合取原语必须仍是中文（M-10）');
    assert.ok(zhDoc.includes('缺一件就仍可探测'), 'portal.zh.md 的 §2.3c「缺一件就仍可探测」原语必须仍是中文（M-10）');
    assert.ok(zhDoc.includes('三道闸，全部是新闸'), 'portal.zh.md 的 §2.3c「三道闸，全部是新闸」原语必须仍是中文（M-10）');
    assert.ok(zhDoc.includes('焊在一起'), 'portal.zh.md 的 §2.3c「焊在一起」理由原语必须仍是中文（M-10）');
    assert.ok(zhDoc.includes('不是登录验证码'), 'portal.zh.md 的 §2.3c 邮件「不是登录验证码」原语必须仍是中文（M-10）');
    assert.ok(zhDoc.includes('验证码无效或已过期'), 'portal.zh.md 的 §2.3c 401 程序真发中文原语必须仍是中文（M-10）');
  }

  // §2.6 /api/me 增列
  const me = section('### 2.6 `GET /api/me`', '### 2.6a ');
  assert.match(me, /"must_change_password"/);
  assert.match(me, /`must_change_password` \(#255, purely additive\)/, '§2.6 的字段行必须带英文的 (#255, purely additive)（M-11：旧的全角括号钉改指英文原语，中文钉在下面镜像里补）');
  assert.match(me, /Whether the current session is \*\*restricted\*\*/, '§2.6 必须写明当前会话是否受限（英文原语，M-11）');
  assert.match(me, /same source and same value as `password_change_required` in the §2\.2 login response/, '§2.6 与 §2.2 同源同值的互指不许改号（M-11）');
  assert.match(me, /single data source for rebuilding the change-passphrase screen after an SPA refresh/, '§2.6「SPA 刷新后重建改密屏的唯一数据源」必须留在英文原语里（M-11）');
  assert.match(me, /the frontend sees nothing but a wall of 403s/, '§2.6「挡住它，前端只看见一片 403」的后果必须留在英文原语里（M-11）');
  assert.match(me, /one and the same constructor/, '§2.6 四条 user DTO 路径共用同一构造函数的约定必须留在英文原语里（M-11）');
  assert.match(me, /\*\*do not re-fetch `\/api\/me`\*\*/, '§2.6「不重拉 /api/me」的原因必须留在英文原语里（M-11）');
  assert.match(me, /\(\*\*session state\*\*, not user state\)/, '§2.6 must_change_password 是会话态、不属用户态的定性必须留在英文原语里（M-11）');
  {
    const zhDoc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.zh.md'), 'utf8');
    assert.ok(zhDoc.includes('`must_change_password`（#255，纯 additive）'), 'portal.zh.md 的 §2.6 全角括号标注必须仍是中文（M-11）');
    assert.ok(zhDoc.includes('SPA 刷新后重建改密屏的唯一数据源'), 'portal.zh.md 的 §2.6「唯一数据源」原语必须仍是中文（M-11）');
    assert.ok(zhDoc.includes('当前会话是否**受限**'), 'portal.zh.md 的 §2.6「受限」原语必须仍是中文（M-11）');
    assert.ok(zhDoc.includes('不属用户态'), 'portal.zh.md 的 §2.6「不属用户态」原语必须仍是中文（M-11）');
  }

  // M-11：§2.4 登出与 §2.5 cookie 属性表已英文化 ⇒ 锚点/期望换成写下的英文原语，中文原语挪进镜像钉（条数只增不减）。
  const logout = section('### 2.4 `POST /api/auth/logout`', '### 2.5 Session cookie attributes');
  assert.match(logout, /\*\*the row is not deleted\*\*/, '§2.4「不删行」必须留在英文原语里，不许被写成删行（M-11）');
  assert.match(logout, /`401 unauthorized`/, '§2.4 未登录调用的 `401 unauthorized` 必须逐字在（M-11）');
  assert.match(logout, /`401 preview_session_invalid`/, '§2.4 登出后旧预览 cookie 打 forwardAuth 的 401 code 必须逐字在（M-11）');
  assert.match(logout, /only `active` is revoked/, '§2.4「只撤 active」的限定必须留在英文原语里（M-11）');
  assert.match(logout, /`used` is a historical fact/, '§2.4「used 是历史事实不动」必须留在英文原语里（M-11）');
  assert.match(logout, /it does not implicate by `user_id`/, '§2.4 多设备按血缘命中、不按 user_id 连坐必须留在英文原语里（M-11）');
  assert.match(logout, /\*\*not\*\* an absolute lifetime/, '§2.4 闲置上限不是绝对寿命必须留在英文原语里，不许弱化（M-11）');
  assert.match(logout, /migration `0025`, no backfill/, '§2.4 发布窗口 0025 不回填必须留在英文原语里（M-11）');

  const cookieAttrs = section('### 2.5 Session cookie attributes', '### 2.6 `GET /api/me`');
  assert.ok(cookieAttrs.includes('| Name | `__Host-fde_session` |'), '§2.5 名称行必须保住「属性名列 + cookie 字面值」形状（M-11）');
  assert.ok(cookieAttrs.includes('| `Domain` | **not set** (host-only) |'), '§2.5 Domain 不设（host-only）的取值必须留在英文原语里（M-11）');
  assert.ok(cookieAttrs.includes('| `Path` | `/` |'), '§2.5 Path 取值必须逐字是 /（M-11）');
  assert.ok(cookieAttrs.includes('| `HttpOnly` | yes |'), '§2.5 HttpOnly 取值必须是 yes（M-11）');
  assert.ok(cookieAttrs.includes('| `Secure` | yes |'), '§2.5 Secure 取值必须是 yes（M-11）');
  assert.ok(cookieAttrs.includes('| `SameSite` | `Lax` |'), '§2.5 SameSite 取值必须逐字是 Lax（M-11）');
  assert.ok(cookieAttrs.includes('| `Max-Age` | 7 days, rolling refresh'), '§2.5 Max-Age 7 天滚动续签必须留在英文原语里（M-11）');
  assert.match(cookieAttrs, /`Lax` is not this site's only cross-site defense line/, '§2.5「Lax 不是本站唯一的跨站防线」的注必须留在英文原语里（M-11）');
  assert.match(cookieAttrs, /judge by the registrable domain/, '§2.5 注 2「SameSite 与 Sec-Fetch-Site 判的都是注册域」必须留在英文原语里（M-11）');
  assert.match(cookieAttrs, /must not let it through directly because of `same-site`/, '§2.5 判据 b 不得因 same-site 直接放行必须留在英文原语里（M-11）');
  assert.match(cookieAttrs, /the old `cookie\.sub` in the terms of is retired/, '§2.5 旧 cookie.sub 口径作废必须留在英文原语里（M-11）');
  assert.match(cookieAttrs, /`fde_session_dev` \(drops the `__Host-` prefix\)/, '§2.5 dev-http 行必须保住去前缀名称与方向（M-11）');
  assert.match(cookieAttrs, /forbidden from entering deployment configuration/, '§2.5 dev-http 仅限本机联调、禁止进部署配置必须留在英文原语里（M-11）');
  {
    const zhDoc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.zh.md'), 'utf8');
    assert.ok(zhDoc.includes('**不删行**'), 'portal.zh.md 的 §2.4「不删行」原语必须仍是中文（M-11）');
    assert.ok(zhDoc.includes('不按 `user_id` 连坐'), 'portal.zh.md 的 §2.4「不按 user_id 连坐」原语必须仍是中文（M-11）');
    assert.ok(zhDoc.includes('这是闲置上限**不是**绝对寿命'), 'portal.zh.md 的 §2.4 闲置上限原语必须仍是中文（M-11）');
    assert.ok(zhDoc.includes('**不设**（host-only）'), 'portal.zh.md 的 §2.5 Domain 原语必须仍是中文（M-11）');
    assert.ok(zhDoc.includes('不是本站唯一的跨站防线'), 'portal.zh.md 的 §2.5 跨站防线原语必须仍是中文（M-11）');
    assert.ok(zhDoc.includes('判的都是注册域'), 'portal.zh.md 的 §2.5 注册域原语必须仍是中文（M-11）');
    assert.ok(zhDoc.includes('旧 `cookie.sub` 口径作废'), 'portal.zh.md 的 §2.5 cookie.sub 作废原语必须仍是中文（M-11）');
    assert.ok(zhDoc.includes('仅限本机联调、禁止进入部署配置'), 'portal.zh.md 的 §2.5 dev-http 限制原语必须仍是中文（M-11）');
  }

  // M-12a：§2.6b 语言偏好端点已英文化 ⇒ 锚点改钉英文原语（取值逐字、归一化链的两个箭头、cookie 优先级链、
  // 「不在放行清单内」这条否定），中文原语挪进下面的镜像钉（只增不删）。
  const localeSec = section('### 2.6b `PATCH /api/me/locale`', '### 2.6a `POST /api/me/password`');
  assert.match(localeSec, /`PATCH \/api\/me\/locale`/, '§2.6b 的 method 与 path 必须原样');
  assert.match(localeSec, /#828 P1/, '§2.6b 的 issue 号与 P1 标记必须原样');
  assert.match(localeSec, /only `'zh-CN'` \/ `'en'` are accepted/, '§2.6b 只收两个合法值（0058 取消「跟随浏览器」后不再有 null 一标）');
  assert.match(localeSec, /account-level language preference/, '§2.6b 要写「账号级语言偏好」的英文原语');
  assert.match(localeSec, /`null` is rejected and cannot clear the account-level memory/, 'null 已被拒（不能再用它清掉账号级记忆），方向不许反');
  assert.match(localeSec, /`en-US`\/`en-GB`→`en`, `zh`\/`zh-Hans`\/`zh_CN`→`zh-CN`/, '写侧归一化映射的两条箭头方向不许反');
  assert.match(localeSec, /No third "auto" sentinel/, '「不引入第三个自动哨兵」这条否定必须留在英文文档里');
  assert.match(localeSec, /cookie → `Accept-Language` → `zh-CN`/, '浏览器读侧优先级链的顺序不许改（§0.1 读侧不变）');
  assert.match(localeSec, /`\/api\/internal\/\*`, #853/, '内部通道是这一约定的例外，#853 要留着');
  assert.match(localeSec, /\*\*not\*\* in §2\.11a's restricted-session allowlist/, '§2.6b 不在受限会话放行清单内（英文原语）');
  assert.match(localeSec, /`db\.js#normalizeUserLocale`/, '写侧白名单归一的出处必须留在文档里');
  {
    const zhDoc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.zh.md'), 'utf8');
    assert.ok(zhDoc.includes('### 2.6b `PATCH /api/me/locale`（#828 P1：本人改账号级语言偏好）'), 'portal.zh.md 的 §2.6b 标题必须仍是中文原语（M-12a）');
    assert.ok(zhDoc.includes('不能用它清除账号级记忆'), 'portal.zh.md 的「null 已被拒」原语必须仍是中文（M-12a）');
    assert.ok(zhDoc.includes('不引入第三个「自动」哨兵'), 'portal.zh.md 的「不引入第三个自动哨兵」必须仍是中文（M-12a）');
    assert.ok(zhDoc.includes('本端点**不在** §2.11a 受限会话放行清单内'), 'portal.zh.md 的「不在放行清单内」必须仍是中文（M-12a）');
    assert.ok(zhDoc.includes('库是「跨设备的真相」'), 'portal.zh.md 的库/cookie 分工原语必须仍是中文（M-12a）');
  }

  // §2.6a 自助改密端点：请求/响应/错误码/会话语义（http.js 的注释直接引用这一节，锚点必须在）
  const ep = section('### 2.6a `POST /api/me/password`', '### 2.7 `GET /api/forward-auth`');
  assert.match(ep, /current_password/);
  // M-12b：§2.6a 的请求侧已英文化 ⇒ 锚点改钉英文原语（三个字段名逐字、可选性、两条错误分支的 HTTP+code、
  // 「没带 ⇒ 行为一字不差」这条不回归承诺），中文原语挪进下面的镜像钉（只增不删）。
  assert.match(ep, /self-service passphrase change/, '§2.6a 标题要留下「本人自助改密」的英文原语（M-12b）');
  assert.match(ep, /the way out of the restricted session/, '§2.6a 是受限会话的出口，这条不许丢（M-12b）');
  assert.match(ep, /does \*\*not require\*\* being in the restricted state first/, '不要求先处于受限状态（英文原语，M-12b）');
  assert.match(ep, /\| `current_password` \| yes \|/, 'current_password 的必填要写出来（M-12b）');
  assert.match(ep, /wrong ⇒ `401 invalid_credentials` \(no new code is invented/, '旧口令错的 HTTP+code 与「不新造码」理由逐字（M-12b）');
  assert.match(ep, /non-compliant or identical to the current one ⇒ `400 validation_failed` \+ `details\.field='new_password'`/, '新口令不合规/与旧相同的 HTTP+code+details.field 逐字（M-12b）');
  assert.match(ep, /`confirm_password` \(#255 wrap-up, purely additive\)/, 'confirm_password 的 #255 与 purely additive 标注要留着（M-12b）');
  assert.match(ep, /\*\*no\*\* \| \*\*Client-side consistency check\*\*/, 'confirm_password 非必填 + 只做客户端一致性校验（英文原语，M-12b）');
  assert.match(ep, /if it is sent it must equal `new_password`/, '带了就必须等于 new_password（英文原语，M-12b）');
  assert.match(ep, /`400 validation_failed` \+ `details\.field='confirm_password'`/, 'confirm 不一致的 HTTP+code+details.field 逐字（M-12b）');
  assert.match(ep, /not sent ⇒ the behavior is identical to before, word for word/, '没带 ⇒ 行为与以前一字不差的不回归承诺（M-12b）');
  assert.match(ep, /frontend ①\/②/, '与前端 ①/② 的协调段要留着，符号不 ASCII 化（M-12b）');
  assert.match(ep, /the normal path never sees this 400/, '正常路径看不到这个 400（英文原语，M-12b）');
  assert.match(ep, /forcePasswordErrors\.ts/, '映射表与用例的出处要留在文档里（M-12b）');
  {
    const zhDoc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.zh.md'), 'utf8');
    assert.ok(zhDoc.includes('### 2.6a `POST /api/me/password`（#255：本人自助改密，受限会话的出口）'), 'portal.zh.md 的 §2.6a 标题必须仍是中文原语（M-12b）');
    assert.ok(zhDoc.includes('受限会话（§2.11a）的唯一出口；但**不要求**先处于受限状态'), 'portal.zh.md 的「唯一出口/不要求先受限」必须仍是中文（M-12b）');
    assert.ok(zhDoc.includes('管理员代设的那一枚'), 'portal.zh.md 的请求示例中文原语必须仍在（M-12b）');
    assert.ok(zhDoc.includes('本人自己选的（可省）'), 'portal.zh.md 的 confirm_password 示例「可省」必须仍是中文（M-12b）');
    assert.ok(zhDoc.includes('`confirm_password`（#255 收尾，纯 additive）'), 'portal.zh.md 的全角括号标注必须仍是中文（M-12b）');
    assert.ok(zhDoc.includes('客户端一致性校验'), 'portal.zh.md 的「客户端一致性校验」必须仍是中文（M-12b）');
    assert.ok(zhDoc.includes('带了就必须等于 `new_password`'), 'portal.zh.md 的「带了就必须等于」必须仍是中文（M-12b）');
    assert.ok(zhDoc.includes('与前端 ①/② 的协调口径'), 'portal.zh.md 的「与前端 ①/② 的协调口径」必须仍是中文（M-12b）');
  }
  assert.match(ep, /confirm_password/, '§2.6a 要把可选的 confirm_password 写清（服务端已校，契约不能接着漏）');
  assert.match(ep, /sessions_revoked/);
  assert.match(ep, /invalid_credentials/);
  // M-12c：§2.6a 的会话与副作用侧已英文化 ⇒ 两条旧中文钉（保留当前会话 / 全量吊销）改钉英文原语，
  // 它们的中文原语现在由下面镜像块的同名钉覆盖（只增不删）。
  assert.match(ep, /hard-coded `false`: finishing the change clears `users\.must_change_password` ⇒ the restricted gate is \*\*lifted on the spot\*\*/, '清 must_change_password 的时机与后果：改完即清、门当场解除（英文原语，M-12c）');
  assert.match(ep, /\(no re-login needed\)/, '无需重新登录（英文原语，M-12c）');
  assert.match(ep, /\*\*keeps the current session\*\* \(`id <> the current session` is hard-coded in the SQL\)/, '本人改密保留当前会话 + SQL 写死 id <> 当前会话（覆盖旧中文钉「保留当前会话」，M-12c）');
  assert.match(ep, /revokes only the user's \*\*other\*\* active sessions/, '只吊销其它活跃会话（英文原语，M-12c）');
  assert.match(ep, /\(admin, §12\)\| → `true` \| \*\*revokes everything\*\*/, '管理员重置置 true 且全量吊销（覆盖旧中文钉「全量吊销」，M-12c）');
  assert.match(ep, /bump `auth_epoch` \(which also invalidates the unconsumed `login_pending`\)/, '必须 bump auth_epoch 并连带作废未消费的 login_pending（英文原语，M-12c）');
  assert.match(ep, /refresh the current session row's `auth_epoch` to the new value/, '当前会话行跟着刷到新 epoch（英文原语，M-12c）');
  assert.match(ep, /completes atomically \*\*in one transaction\*\* \(since #1087/, '五件事同事务原子完成，#1087 的来历要留着（英文原语，M-12c）');
  assert.match(ep, /\*\*the current session is re-signed under the new epoch\*\*" \(the token does not change/, '当前会话随新 epoch 重签、token 不变（英文原语，M-12c）');
  assert.match(ep, /the second gate, "the authentication version number" at the end of §2\.3a/, '互指 §2.3a「认证版本号」第二道闸的 § 号不许改（M-12c）');
  assert.match(ep, /\| 401 \| `unauthorized` \| not logged in \/ the session is invalid \|/, '错误表 401 unauthorized 行逐字（M-12c）');
  assert.match(ep, /\| 401 \| `invalid_credentials` \| `current_password` is wrong \(the same code as a login failure/, '错误表 401 invalid_credentials 行与同一个码的理由逐字（M-12c）');
  assert.match(ep, /\| 400 \| `validation_failed` \| the new passphrase is missing \/ empty \/ over the upper limit, or \*\*identical to the current passphrase\*\*/, '错误表 400 行：上限、与旧相同两类场景逐字（M-12c）');
  assert.match(ep, /when the old-passphrase check \*\*fails it is always `401`\*\*/, '顺序：旧口令校验失败一律 401（英文原语，M-12c）');
  assert.match(ep, /the consistency check is reported only \*\*after\*\* the old-passphrase check has passed/, '一致性校验只在旧口令校验之后（方向不许反，M-12c）');
  assert.match(ep, /\| 405 \| `method_not_allowed` \| not `POST`\. This endpoint is in §2\.11a's allowlist \*\*without a method restriction\*\*/, '405 行与「不限方法以免被门改写成 403」的理由（M-12c）');
  assert.match(ep, /\| 429 \| `rate_limited` \| the current passphrase is guessed wrong repeatedly \(reuses the login rate limiter, key prefix `password:`, the `login:` namespace stays unpolluted/, '429 行、限流器复用与 key 前缀命名空间逐字（M-12c）');
  assert.match(ep, /\| 503 \| `kdf_busy` \| the scrypt concurrency gate is full \(one request runs scrypt twice/, '503 行与「一次请求跑两次 scrypt」逐字（M-12c）');
  assert.match(ep, /carries `Retry-After`/, '429/503 带 Retry-After（字段名不动，M-12c）');
  assert.match(ep, /shape validation runs \*\*before\*\* the rate limiter and scrypt/, '形状校验在限流与 scrypt 之前（顺序不许反，M-12c）');
  assert.match(ep, /\*\*no minimum length\*\*, this ticket does not introduce one/, '沿用 §2.9.4：无最小长度，本单不引入（M-12c）');
  assert.match(ep, /audit_log\.action='user\.password_changed'/, '审计动作名逐字（M-12c）');
  assert.match(ep, /`details` = `\{login, self_service: true, sessions_revoked\}`/, '审计 details 三个键逐字（M-12c）');
  assert.match(ep, /\*\*the plaintext passphrase and the hash never enter the database\*\*/, '口令明文与哈希绝不入库（英文原语，M-12c）');
  assert.match(ep, /the failure path does not write this row/, '失败路径不写审计（英文原语，M-12c）');
  {
    const zhDoc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.zh.md'), 'utf8');
    assert.ok(zhDoc.includes('受限门**当场解除**（无需重新登录）'), 'portal.zh.md 的「当场解除」必须仍是中文（M-12c）');
    assert.ok(zhDoc.includes('**保留当前会话**（SQL 里写死 `id <> 当前会话`）'), 'portal.zh.md 的旧中文钉原语「保留当前会话」现在由这条镜像钉覆盖（M-12c）');
    assert.ok(zhDoc.includes('**全量吊销**——管理员知道旧口令'), 'portal.zh.md 的旧中文钉原语「全量吊销」现在由这条镜像钉覆盖（M-12c）');
    assert.ok(zhDoc.includes('连带作废未消费的 `login_pending`'), 'portal.zh.md 的「连带作废未消费」必须仍是中文（M-12c）');
    assert.ok(zhDoc.includes('在**一个事务**里原子完成'), 'portal.zh.md 的「一个事务里原子完成」必须仍是中文（M-12c）');
    assert.ok(zhDoc.includes('上表「保留当前会话、只吊销其它会话」'), 'portal.zh.md 的上表回指原语必须仍是中文（M-12c）');
    assert.ok(zhDoc.includes('旧口令校验**失败时一律 `401`**'), 'portal.zh.md 的顺序原语必须仍是中文（M-12c）');
    assert.ok(zhDoc.includes('**口令明文与哈希绝不入库**'), 'portal.zh.md 的「绝不入库」必须仍是中文（M-12c）');
    assert.ok(zhDoc.includes('审计恰一条'), 'portal.zh.md 的「审计恰一条」必须仍是中文（M-12c）');
    assert.ok(zhDoc.includes('scrypt 并发闸满'), 'portal.zh.md 的 503 原语必须仍是中文（M-12c）');
  }

  // §2.7 forward-auth 不受门管辖的理由必须留在它自己那一节（M-13 起本节已英文化：改钉英文原语，中文镜像另钉）
  const fa = section('### 2.7 `GET /api/forward-auth`', '### 2.8 ');
  assert.match(fa, /not a browser API/); // 抬头性质句：Traefik 回调，非浏览器 API
  assert.match(fa, /Not governed by the #255 restricted-session gate/);
  assert.match(fa, /the whole preview area goes down/);
  assert.match(fa, /does not query `login_sessions`/);
  // 信任边界：客户端自报头必须被 Traefik 覆盖、不得信任；X-Forwarded-Host 以真实 Host 覆盖
  assert.match(fa, /client self-reported values must not be trusted/);
  assert.match(fa, /Traefik overrides it with the real `Host`/);
  // 放行/拒绝：放行带 X-Auth-User，拒绝状态码 401/403 不互换；fail-closed 具体表现 = Traefik 侧 deny-all
  assert.match(fa, /`X-Auth-User: <fde_name>`/);
  assert.match(fa, /`401` \| ticket invalid/);
  assert.match(fa, /`403` \| no credential \(`preview_ticket_required`\)/);
  assert.match(fa, /deny-all on the Traefik side/);
  assert.match(fa, /reject by default, never allow through/);
  // 中文镜像（portal.zh.md §2.7 原语仍在，承接被换下的旧中文钉 不受 #255…/整片预览挂 → 现由 zhFa 覆盖）
  {
    const zhDoc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.zh.md'), 'utf8');
    const zhFaStart = zhDoc.indexOf('### 2.7 `GET /api/forward-auth`');
    const zhFa = zhDoc.slice(zhFaStart, zhDoc.indexOf('### 2.8 ', zhFaStart));
    assert.match(zhFa, /不受 #255 受限会话门管辖/);
    assert.match(zhFa, /整片预览挂/);
    assert.match(zhFa, /不查 `login_sessions`/);
    assert.match(zhFa, /不得信任客户端自报/);
    assert.match(zhFa, /默认拒绝，绝不放行/);
  }

  // §2.11a：门本体 + 放行清单**逐条**对齐代码常量（少写一条就是文档漂移）
  // （M-16c/d/e 起本节已英文化 ⇒ 锚点换成英文抬头，被换下的中文原语全部挪进下面的镜像块，断言条数只增不减）
  const gate = section('### 2.11a The restricted-session gate', '## 3. Projects');
  assert.match(gate, /403/);
  assert.match(gate, /RESTRICTED_SESSION_ALLOWLIST/);
  for (const entry of RESTRICTED_SESSION_ALLOWLIST) {
    const shown = entry.prefix ? `${entry.path}*` : entry.path;
    assert.ok(gate.includes(shown), `§2.11a 的清单表少了 ${entry.method} ${shown}`);
  }
  // M-16f：原中文钉「新旧两条都覆盖」「不写审计」改钉英文里真正写的原语（镜像侧另钉中文，见下方 zhGate 块）。
  assert.match(gate, /both the old entry and the new one are covered/, '新旧登录路径的 307 顺序契约要写进英文文档（M-16f 改钉英文原语）');
  assert.match(gate, /No audit row is written/, '「门不写审计」是刻意决定，理由要在英文文档里（M-16f 改钉英文原语）');
  // M-16f 新增：本节的安全面原语一条都不许在翻译中消失（只增不减）。
  assert.match(gate, /`users\.must_change_password = true` ⇒ that session is \*\*restricted\*\*/, '进受限态的条件要留在英文文档里（M-16f）');
  assert.match(gate, /it does not change the identity, does not revoke the session and does not affect the preview/, '受限只改可达面、不吊销会话、不影响预览要留在英文文档里（M-16f）');
  assert.match(gate, /right after the #234 CSRF gate and before dispatching to any handler/, '本门挂在 #234 之后、handler 之前要留在英文文档里（M-16f）');
  assert.match(gate, /\*\*The two gates do not share an exemption table\*\*/, '两道门不共用豁免表要留在英文文档里（M-16f）');
  assert.match(gate, /the \*\*only way out\*\* of the restricted state \(§2\.6a\)/, '出口只有 §2.6a 一条要留在英文文档里（M-16f）');
  assert.match(gate, /`details = \{action:"change_password", endpoint:"POST \/api\/me\/password"\}`/, '清单之外的 403 的 details 字面量要逐字留在英文文档里（M-16f）');
  assert.match(gate, /so it \*\*does not\*\* turn any existing 401 into a 403/, '本门不把既有 401 改成 403 这条否定要留在英文文档里（M-16f）');
  assert.match(gate, /is an \*\*exact match\*\* rather than a prefix/, '`/api/me` 精确匹配而非前缀要留在英文文档里（M-16f）');
  assert.match(gate, /\*\*`admin` is blocked too\*\*/, 'admin 也被挡这条边界要留在英文文档里（M-16f）');
  assert.match(gate, /the whole chain still does \*\*one\*\* `login_sessions` lookup per request, not two/, '每请求只查一次 login_sessions 的成本口径要留在英文文档里（M-16f）');
  assert.match(gate, /`每请求恰查一次 login_sessions`/, '程序真发的用例名原语必须逐字留在英文文档里（M-16f）');
  assert.match(gate, /Traefik treats it only as an authentication failure/, 'forward-auth 被挡会让整片预览平面一起挂的雷要留在英文文档里（M-16f）');
  assert.match(gate, /the only way out inside this ticket is a `curl`\/API call\*\*/, '本单不含前端时唯一出口是 curl/API 要留在英文文档里（M-16f）');
  {
    // 中文镜像（portal.zh.md §2.11a 的中文原语仍在：被换下的中文钉只能落在镜像侧）。
    const zhDoc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.zh.md'), 'utf8');
    const zhGateStart = zhDoc.indexOf('### 2.11a 受限会话门');
    assert.notEqual(zhGateStart, -1, 'portal.zh.md 的 §2.11a 中文抬头必须还在（被换下的中文原语只能落在镜像侧）');
    const zhGate = zhDoc.slice(zhGateStart, zhDoc.indexOf('### 2.12 ', zhGateStart));
    assert.match(zhGate, /新旧两条都覆盖/, 'portal.zh.md 的「新旧两条都覆盖」必须仍是中文（M-16f）');
    assert.match(zhGate, /不写审计/, 'portal.zh.md 的「不写审计」必须仍是中文（M-16f）');
    assert.match(zhGate, /唯一出口/, 'portal.zh.md 的「唯一出口」必须仍是中文（M-16f）');
    assert.match(zhGate, /精确匹配/, 'portal.zh.md 的「精确匹配」必须仍是中文（M-16f）');
    assert.match(zhGate, /本单最大的雷/, 'portal.zh.md 的「本单最大的雷」必须仍是中文（M-16f）');
    assert.match(zhGate, /\*\*不会\*\*把任何既有 401 变成 403/, 'portal.zh.md 的「不把既有 401 变成 403」必须仍是中文（M-16f）');
    assert.match(zhGate, /每请求恰查一次 login_sessions/, 'portal.zh.md 的用例名原语必须仍是中文（M-16f）');
  }

  {
    // M-20：§3 抬头英文化后，被换下的中文锚 `## 3. 项目（Projects）` 只能落在镜像侧（断言只增不减）。
    const zhDoc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.zh.md'), 'utf8');
    assert.ok(zhDoc.includes('## 3. 项目（Projects）'), 'portal.zh.md 的 §3 中文抬头必须仍是中文（M-20 §3 英文化后，被换下的中文锚只能在镜像侧）');
  }

  // §2.12 `GET /api/site`：公开、零秘密、按面下发（M-17 起本节已英文化：改钉英文原语，中文镜像另钉）。
  const site = section('### 2.12 `GET /api/site`', '### 2.13 ');
  assert.match(site, /\*\*delivered per face\*\*/, '§2.12 抬头的「按面下发」必须逐个译出、不许并掉（M-17）');
  assert.match(site, /\*\*public, zero secrets, the two faces never expose each other\*\*/, '§2.12 抬头的公开 / 零秘密 / 两面互不暴露三个定性要逐条在英文抬头里（M-17）');
  assert.match(site, /\*\*public\*\*: it answers `200` even with no session cookie/, '公开 = 无会话也 200，不许写成需要登录（M-17）');
  assert.match(site, /it is also in the #255 restricted-session gate's allow-through list \(§2\.11a\)/, '§2.12 ↔ §2.11a 的互指与「公开端点不该被门挡」的理由不许改（M-17）');
  assert.match(site, /\*\*zero secrets \+ strict isolation\*\*/, '零秘密 + 严格隔离要留在英文文档里（M-17）');
  assert.match(site, /\*\*The two faces never expose each other's address\*\*/, '两面互不暴露对方地址要留在英文文档里（M-17）');
  assert.match(site, /the user face's key set is exactly `\['userBaseUrl'\]` and the admin face's is exactly `\['adminBaseUrl'\]`/, '每面恰一键的键集合要逐字留在英文文档里（M-17）');
  assert.match(site, /is \*\*by design\*\*, not degradation/, '用户面拿不到管理台地址是设计、不是降级（方向不许反）（M-17）');
  assert.match(site, /does not hand back version numbers, images, a host list, `ADMIN_IP_ALLOWLIST`/, '零秘密的具体清单不许扩大成「不返回任何信息」（M-17）');
  assert.match(site, /`config\.portalPublicBaseUrl`, i\.e\. what `resolvePublicBaseUrl\(\)` produces/, 'userBaseUrl 的取值来源要逐字留在英文文档里（M-17）');
  assert.match(site, /`ERIX_STATION_BASE_URL`/, 'userBaseUrl 与喂给 agentd 的 env 同源这条要留（M-17）');
  assert.match(site, /`config\.adminPublicBaseUrl` \(A1's `resolveAdminPublicBaseUrl`/, 'adminBaseUrl 的取值来源要逐字留在英文文档里（M-17）');
  assert.match(site, /\*\*only delivered on the user face\*\*/, 'userBaseUrl 只在用户面下发要留（M-17）');
  assert.match(site, /\*\*only delivered on the admin face\*\*/, 'adminBaseUrl 只在管理台面下发要留（M-17）');
  assert.match(site, /non-`GET` ⇒ `405 method_not_allowed`/, '非 GET ⇒ 405 的口径要留（M-17）');
  assert.match(site, /\*\*no new error code\*\*/, '不新增错误码这条要留（M-17）');
  assert.match(site, /`请求方法不被允许` at portal\/src\/http\.js:135/, '程序真发的 405 中文原文 + file:line 锚要留在英文文档里（M-17）');
  assert.match(site, /\*\*fail-open, no reroute, no redirect\*\*/, '客户端拿不到时 fail-open、不改道不跳转要留（M-17）');
  assert.match(site, /\*\*accepts only positive evidence\*\*/, '用户面只认正面证据要留（M-17）');
  assert.match(site, /\*\*the default must still be `zh-CN`\*\*/, '缺省必须还是 zh-CN 的既有契约要留（M-17）');
  assert.match(site, /`分派失败：未知的模板类型`/, '程序真发的界面中文原语必须按代码发出的标点逐字留在英文文档里（M-17；评审 cp-2612131916-z9bm9r 抓到英文侧把全角冒号写成 ASCII，那样 grep 不回字面串）');
  {
    // 把这条钉从「文本相等」升级成「与代码发出值相等」：直接读 i18n 里的 dispatchUnknownKind。
    const locale = fs.readFileSync(path.join(HERE, '../../portal/frontend/src/i18n/locales/zh-CN.ts'), 'utf8');
    const emitted = locale.match(/dispatchUnknownKind:\s*'([^']+)'/);
    assert.ok(emitted, 'zh-CN.ts 里必须有 dispatchUnknownKind 的中文值（这条钉的前提）');
    assert.ok(site.includes('`' + emitted[1] + '`'), '英文文档引用的这条界面中文必须与代码发出的字面串逐字相同（含全角标点）');
  }
  assert.match(site, /`服务器内部错误`, the literal at portal\/src\/http\.js:1258/, '程序真发的兜底中文原文 + file:line 锚要留在英文文档里（M-17）');
  assert.match(site, /Dispatch failed: unknown template kind\./, '程序真发的 en 界面串要逐字留在英文文档里（M-17）');
  assert.match(site, /\*\*never cuts in on the browser path\*\*/, '账号值绝不在浏览器路径插队（#828 P2b 不许被 #845 回退）要留（M-17）');
  assert.match(site, /\*\*does not look at request headers\*\*/, '内部通道不看请求头、取属主 users.locale（#845）要留（M-17）');
  {
    // 中文镜像（portal.zh.md §2.12 的中文原语仍在：被换下的中文钉只能落在镜像侧）。
    const zhDoc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.zh.md'), 'utf8');
    const zhSiteStart = zhDoc.indexOf('### 2.12 ');
    assert.notEqual(zhSiteStart, -1, 'portal.zh.md 的 §2.12 中文抬头必须还在（被换下的中文原语只能落在镜像侧）');
    const zhSite = zhDoc.slice(zhSiteStart, zhDoc.indexOf('### 2.13 ', zhSiteStart));
    assert.match(zhSite, /\*\*按面下发\*\*/, 'portal.zh.md 的「按面下发」必须仍是中文（M-17）');
    assert.match(zhSite, /\*\*公开、零秘密、两面互不暴露\*\*/, 'portal.zh.md 的三个定性必须仍是中文（M-17）');
    assert.match(zhSite, /无 session cookie 也 `200`/, 'portal.zh.md 的「无 cookie 也 200」必须仍是中文（M-17）');
    assert.match(zhSite, /\*\*不新增错误码\*\*/, 'portal.zh.md 的「不新增错误码」必须仍是中文（M-17）');
    assert.match(zhSite, /只在用户面下发/, 'portal.zh.md 的「只在用户面下发」必须仍是中文（M-17）');
    assert.match(zhSite, /只在管理台面下发/, 'portal.zh.md 的「只在管理台面下发」必须仍是中文（M-17）');
    assert.match(zhSite, /缺省必须还是/, 'portal.zh.md 的「缺省必须还是 zh-CN」必须仍是中文（M-17）');
    assert.match(zhSite, /绝不在浏览器路径上插队/, 'portal.zh.md 的「绝不在浏览器路径上插队」必须仍是中文（M-17）');
    assert.match(zhSite, /「服务器内部错误」/, 'portal.zh.md 的兜底中文原文必须仍是中文（M-17）');
    assert.match(zhSite, /「分派失败：未知的模板类型」/, 'portal.zh.md 的界面中文原语必须仍是中文（M-17）');
  }

  // §2.9.4 策略表：从「规格愿望」改成「已实现口径」，并保住 bootstrap 不对称这条决策
  // （M-15c 起本节已英文化：改钉英文原语，中文镜像另钉）
  const policy = section('#### 2.9.4 Password / TOTP policy', '### 2.10 The authorization matrix (P1)');
  assert.match(policy, /Forced password change on first login \(#255/);
  assert.match(policy, /0021/);
  assert.match(policy, /bootstrap-admin` deliberately does not set it/);
  // 只有两条代设路径会置 true（新建 + 同名 disabled 重新激活两条分支都置），存量行吃 DEFAULT false ⇒ 升级不锁死
  assert.match(policy, /\*\*both branches set it\*\*: creating new and reactivating a disabled row of the same login/);
  assert.match(policy, /Existing rows are not backfilled \(they take `DEFAULT false`\)/);
  {
    const zhDoc = fs.readFileSync(path.join(HERE, '../../docs/api/portal.zh.md'), 'utf8');
    const zhPolicyStart = zhDoc.indexOf('#### 2.9.4 密码 / TOTP 策略');
    assert.notEqual(zhPolicyStart, -1, 'portal.zh.md 的 §2.9.4 中文抬头必须还在（被换下的中文原语只能落在镜像侧）');
    const zhPolicy = zhDoc.slice(zhPolicyStart, zhDoc.indexOf('### 2.10 授权矩阵（P1）', zhPolicyStart));
    assert.match(zhPolicy, /首登强制改密（#255/);
    assert.match(zhPolicy, /0021/);
    assert.match(zhPolicy, /bootstrap-admin` 故意不置/);
  }
});

// ---------------------------------------------------------------------------
// #1087 返修：自助改密在新加的 auth_epoch 读取闸下必须仍然守住 §2.6a
// ---------------------------------------------------------------------------

/**
 * #1087 阻断项 #2 把「自助改密」也纳入 bump `auth_epoch` 的口令变更路径，而 #3 又给 `findSessionUser`
 * 加了读取时的版本校验（`s.auth_epoch = u.auth_epoch`）。两者叠加的后果是：**光 bump 不重签当前会话，
 * 用户改完密自己就被踢下线**，§2.6a「保留当前会话、只吊销其它会话」当场失效。
 * 这条用例钉住实现口径：改密事务里把当前会话行的 `auth_epoch` 一起刷到新值（= 同一枚 token 随新 epoch
 * 重签），于是「当前会话仍可用」与「其它会话 401」在新机制下同时成立。
 * 变异验证：删掉 `admin.changeOwnPassword` 里那条 `UPDATE login_sessions SET auth_epoch = $2` ⇒ 下面
 * 三条判据（会话行 epoch、GET /api/me 200）同时转红。
 */
test('#1087 自助改密：bump auth_epoch 之后当前会话随新 epoch 重签（§2.6a「保留当前会话」仍成立）', async () => {
  const t = await setupSelfService({ mustChange: false });
  try {
    const epochBefore = Number(t.user.auth_epoch ?? 0);
    const curRow = t.pool.sessions.find((s) => s.token_hash === auth.hashToken(t.currentToken));
    const otherRow = t.pool.sessions.find((s) => s.token_hash === auth.hashToken(t.otherToken));
    assert.ok(curRow && otherRow, '前置：当前会话与另一枚会话都在库里');
    assert.equal(Number(curRow.auth_epoch ?? 0), epochBefore, '起手：会话行与账号版本号同源');

    const res = await postPassword({ base: t.base, cookie: t.cookie, body: { current_password: OLD_PW, new_password: NEW_PW } });
    assert.equal(res.status, 200, `应 200（实际 ${res.status}：${await res.clone().text()}）`);
    assert.deepEqual(await res.json(), { ok: true, password_change_required: false, sessions_revoked: 1 });

    // ① #2：自助改密是一次口令变更 ⇒ 必须 bump（起手 0 ⇒ 1；这一位不是「顺手写的 0」）。
    assert.equal(Number(t.user.auth_epoch), epochBefore + 1, '自助改密必须 bump auth_epoch');
    // ② §2.6a 的实现口径：当前会话**跟着新 epoch 重签**（同一枚 token，版本号跟上），且没被吊销。
    assert.equal(Number(curRow.auth_epoch), epochBefore + 1, '当前会话行的 auth_epoch 必须刷到新值（否则下面 GET /api/me 会 401）');
    assert.equal(curRow.revoked_at, null, '当前会话不得被吊销');
    // ③ 其它会话既被吊销、版本号也对不上（双保险）。
    assert.notEqual(otherRow.revoked_at, null, '其它会话必须吊销');
    assert.equal(await auth.findSessionUser(t.pool, t.otherToken), null, '另一枚会话读取侧必须拒');

    // ④ 端点面（用户可见的结果）：当前 cookie 改完仍然可用。
    const me = await fetch(`${t.base}/api/me`, { headers: { cookie: t.cookie } });
    assert.equal(me.status, 200, '当前会话改完仍可用（§2.6a；不重签就会在这里变成 401）');
    assert.equal((await me.json()).user.login, 'erin');
    // 旧口令随即失效（对照：新口令能登进来）。
    const relogin = await fetch(`${t.base}/api/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ login: 'erin', password: OLD_PW }),
    });
    assert.equal(relogin.status, 401, '旧口令不能再登录');
  } finally { await t.close(); }
});
