// 单测（#1011 / fix-261202-03）：login / email 大小写无关。
//
// 两类判据，分工不同，别混：
//   ① 「发出的 SQL 字面」两条（authenticate / findUserIdByLogin）——**只有它能钉住「归一化发生在
//      SQL 侧」这条决定**。假库为了跑得起，自己也在两侧折小写，所以行为用例分不出「PG 归一」与
//      「JS 先归一再发」；而这两条路的差异是真事故源（实测 PG `lower('İ')`=`i`、JS `'İ'.toLowerCase()`
//      =`i̇`，两侧各归一一次会造出登不进去的账号）。所以这里断的是**发给驱动的 SQL**，不是源码文本。
//   ② 行为用例（大小写无关登录成功、大小写变体算占用冲突）——判「做对了没有」。
//
// ⚠ 本文件原先还有三条「`fs.readFileSync(portal/src/*.js)` + 正则」的断言（占用查询文案、错误映射
// 索引名、CLI 查询文案）与一条「全仓不许出现裸 `WHERE login = $`」的形状闸。按项目规则（脚本只看
// 形状、审不出语义）**全部删除**：它们会在 SQL 换个等价写法时假红，在语义真错时假绿。占用与冲突
// 的判据改由下面的行为用例承担；唯一冲突的约束名由真库腿钉（issue #1011 已实测
// `err.constraint = users_login_lower_ux` / `users_email_lower_ux`）。
//
// 隔离约定（docs/testing.md §2.1）：注入 in-memory fake pool，不碰真实 DB。
import test from 'node:test';
import assert from 'node:assert/strict';

import * as auth from '../src/auth.js';
import * as apiTokens from '../src/api-tokens.js';
import { createUser, AdminError } from '../src/admin.js';
import { FakePool } from './fake-pool.js';

// —— ① 契约：登录查询走 SQL 侧归一 ——
test('auth.authenticate 的按名查询走 lower(login) = lower($1)', async () => {
  const pool = new FakePool(); // 空库：查不到人，但 SQL 已进流水
  await auth.authenticate(pool, 'Eric', 'whatever-1');
  const sent = pool.statements.find((s) => /FROM users/.test(s.sql));
  const loginSql = sent?.sql ?? '';
  // 切片 1（迁移 0064）后登录查询走 `FROM users u JOIN roles r …` ⇒ 列名带表别名 `u.`。
  assert.match(loginSql, /lower\((?:u\.)?login\)\s*=\s*lower\(\$1\)/, '登录查询必须按 lower(login)=lower($1) 归一');
  assert.ok(/status = 'active'/.test(loginSql), '仍保留 status = active 过滤');
  // 补刀（评审建议）：**参数必须是原样输入**。只断 SQL 文案含 `lower()` 分不出「PG 归一」与
  // 「JS 先小写化再发」——后者文案照样通过，而那条路正是本单实测否掉的（PG `lower('İ')`=`i`、
  // JS `'İ'.toLowerCase()`=`i̇`，两边各归一一次会造出登不进去的账号）。
  assert.equal(sent?.params?.[0], 'Eric', '发给驱动的必须是原样输入：归一化只发生在 SQL 侧');
});

// —— ② 契约：管理员代签令牌按 login 找人，同样 SQL 侧归一 ——
test('apiTokens.findUserIdByLogin 的按名查询走 lower(login) = lower($1)', async () => {
  const pool = new FakePool();
  await apiTokens.findUserIdByLogin(pool, 'Eric');
  const sent = pool.statements.find((s) => /FROM users/.test(s.sql));
  const sql = sent?.sql ?? '';
  assert.match(sql, /lower\(login\)\s*=\s*lower\(\$1\)/, 'findUserIdByLogin 必须按 lower(login)=lower($1) 归一');
  assert.equal(sent?.params?.[0], 'Eric', '同样：参数原样下发，不在 JS 侧预归一');
});

// —— ②b 行为：按名找用户 id 也大小写无关（不能只钉 SQL 文案）——
test('库里存 eric，用 ERIC 找用户 id ⇒ 拿到同一个人', async () => {
  const pool = new FakePool();
  pool.users.push({
    id: 'u-eric2', login: 'eric', display_name: '', role: 'fde', fde_name: 'eric',
    auth_source: 'local', status: 'active', email: 'eric@example.test',
    mail_otp_enabled: false, file_upload_enabled: false, totp_login_enabled: false, locale: null,
  });
  const id = await apiTokens.findUserIdByLogin(pool, 'ERIC');
  assert.equal(id, 'u-eric2', '管理员代签令牌不能因大小写而 404');
});

// —— ③ 行为：原样存 + 大小写无关命中 ——
// 库里存的是 `Eric`（混合大小写，证明「原样存」没被偷偷改成小写），输入 `eRiC` 必须登得进去，
// 且回显仍是库里那份 `Eric`（显示保真）。
test('库里存 Eric，输入 eRiC ⇒ 登录成功，且返回的 login 是原样的 Eric', async () => {
  const pool = new FakePool();
  const stored = await auth.hashPassword('secret-pass-1');
  pool.users.push({
    id: 'u-mixed', login: 'Eric', display_name: 'Eric', role: 'fde', fde_name: 'eric',
    auth_source: 'local', status: 'active', password_hash: stored, must_change_password: false,
    email: 'eric@example.test', mail_otp_enabled: false, file_upload_enabled: false,
    totp_login_enabled: false, locale: null,
  });
  const res = await auth.authenticate(pool, 'eRiC', 'secret-pass-1');
  assert.equal(res.ok, true, `大小写变体必须登得进去（reason=${res.reason ?? '-'}）`);
  assert.equal(res.user.login, 'Eric', '库里那份原样值必须原样回显（原样存，不是小写化入库）');
});

// —— ④ 行为：login 的大小写变体算占用（不是第二个账号）——
test('已有 eric 时建 ERIC ⇒ login_conflict 409（而不是建成第二个账号）', async () => {
  const pool = new FakePool();
  pool.users.push({
    id: 'u-eric', login: 'eric', email: 'eric@example.test', status: 'active',
    fde_name: 'eric', role: 'fde', auth_source: 'local',
  });
  await assert.rejects(
    () => createUser(pool, {
      login: 'ERIC', password: 'secret-pass-1', email: 'fresh@example.test', fde_name: 'caseprobe-a',
    }),
    (err) => err instanceof AdminError && err.code === 'login_conflict' && err.httpStatus === 409,
    '必须按「已被占用」拒，而不是静默建出第二个同名账号',
  );
});

// —— ⑤ 行为：email 的大小写变体同样算占用（login 不同也一样撞）——
test('已有 a@x.com 时建另一账号填 A@X.COM ⇒ email_conflict 409', async () => {
  const pool = new FakePool();
  pool.users.push({
    id: 'u-aaa', login: 'aaa', email: 'a@x.com', status: 'active',
    fde_name: 'aaa', role: 'fde', auth_source: 'local',
  });
  await assert.rejects(
    () => createUser(pool, {
      login: 'zoe', password: 'secret-pass-1', email: 'A@X.COM', fde_name: 'caseprobe-b',
    }),
    (err) => err instanceof AdminError && err.code === 'email_conflict' && err.httpStatus === 409,
    '邮箱大小写变体必须撞占用（邮箱大小写不影响投递，两个人填同址不同写法是同一只信箱）',
  );
});

// —— ⑥ 反向对照：同一名用原样大小写也要照常命中（防止把比较写死成只认某一侧）——
test('对照：库里存 eric，输入 eric 照常命中（大小写无关不是只认大写输入）', async () => {
  const pool = new FakePool();
  const stored = await auth.hashPassword('secret-pass-1');
  pool.users.push({
    id: 'u-plain', login: 'eric', display_name: '', role: 'fde', fde_name: 'eric',
    auth_source: 'local', status: 'active', password_hash: stored, must_change_password: false,
    email: null, mail_otp_enabled: false, file_upload_enabled: false,
    totp_login_enabled: false, locale: null,
  });
  const res = await auth.authenticate(pool, 'eric', 'secret-pass-1');
  assert.equal(res.ok, true, '同形输入必须照常成功');
  assert.equal(res.user.login, 'eric');
});
