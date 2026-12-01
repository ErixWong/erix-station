// 单测（#1011 / fix-261202-03）：login/email 大小写无关——钉「SQL 侧归一」的字面形状。
// 口径：库里原样存、匹配走 SQL `lower(col) = lower($1)`；假库跑不了真的 `lower()` 比较，
// 所以这里断的是**发给驱动的 SQL 字面**（本仓库既有手法，见 auth.test.js 头部）。
// 隔离约定（docs/testing.md §2.1）：注入 in-memory fake pool，不碰真实 DB。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as auth from '../src/auth.js';
import * as apiTokens from '../src/api-tokens.js';
import { FakePool } from './fake-pool.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.join(HERE, '../src');

// —— ① auth.authenticate：登录查询串含 lower(login) = lower($1)（真发出去的 SQL 字面）——
test('auth.authenticate 的按名查询走 lower(login) = lower($1)', async () => {
  const pool = new FakePool(); // 空库：row 取不到，authenticate 早退，但 SQL 已进流水
  await auth.authenticate(pool, 'Eric', 'whatever-1');
  const loginSql = pool.statements.find((s) => /FROM users/.test(s.sql))?.sql ?? '';
  assert.match(loginSql, /lower\(login\)\s*=\s*lower\(\$1\)/, '登录查询必须按 lower(login)=lower($1) 归一');
  assert.ok(/status = 'active'/.test(loginSql), '仍保留 status = active 过滤');
});

// —— ② apiTokens.findUserIdByLogin：同样 lower(login) = lower($1) ——
test('apiTokens.findUserIdByLogin 的按名查询走 lower(login) = lower($1)', async () => {
  const pool = new FakePool();
  await apiTokens.findUserIdByLogin(pool, 'Eric');
  const sql = pool.statements.find((s) => /FROM users/.test(s.sql))?.sql ?? '';
  assert.match(sql, /lower\(login\)\s*=\s*lower\(\$1\)/, 'findUserIdByLogin 必须按 lower(login)=lower($1) 归一');
});

// admin.createUser / cli 的全流程要 admin.test.js 那套专用 fake（含事务/RETURNING），
// 这里不重造整套 fake，改为对源码断「占用查询与错误映射的字面」——SQL 形状闸的合法降级，
// 断的是具体子串（不是 toBeDefined 那种空断言），照样能在回归时变红。
function readSrc(name) { return fs.readFileSync(path.join(SRC_DIR, name), 'utf8'); }

// —— ③ admin.createUser：login/email 占用查询各含 lower(...) = lower(...) ——
test('admin.js 的 login/email 占用查询按 lower(...) = lower($1) 归一', () => {
  const src = readSrc('admin.js');
  assert.match(src, /SELECT 1 FROM users WHERE lower\(login\) = lower\(\$1\)/, 'login 占用查询须按 lower 归一');
  assert.match(src, /SELECT 1 FROM users WHERE lower\(email\) = lower\(\$1\)/, 'email 占用查询须按 lower 归一');
});

// —— ④ admin.js 唯一冲突映射：点名 0053 的两条表达式索引名（旧列约束名不再是判据）——
test('admin.js 唯一冲突映射点名新表达式索引 users_login_lower_ux / users_email_lower_ux', () => {
  const src = readSrc('admin.js');
  assert.match(src, /constraint === 'users_login_lower_ux'/, 'login 冲突须按新索引名映射');
  assert.match(src, /constraint === 'users_email_lower_ux'/, 'email 冲突（含 updateUser 并发兜底）须按新索引名映射');
});

// —— ⑤ cli.js bootstrap-admin：占用查询按 lower(login) = lower($1) ——
test('cli.js 的 login 占用查询按 lower(login) = lower($1) 归一', () => {
  const src = readSrc('cli.js');
  assert.match(src, /SELECT 1 FROM users WHERE lower\(login\) = lower\(\$1\)/, 'CLI 占用查询须按 lower 归一');
});

// —— ⑥ 形状闸（反向）：全仓 portal/src/*.js 不得再出现裸的按名等值 ——
// 只看形状不审语义：这三条形状是「JS 侧没归一、直接 = $」的指纹，0053 后必须绝迹。
test('portal/src 里不得再出现裸的 WHERE login = $ / WHERE email = $ / u.login = $', () => {
  const banned = [
    /WHERE\s+login\s*=\s*\$/,
    /WHERE\s+email\s*=\s*\$/,
    /\bu\.login\s*=\s*\$/,
  ];
  const files = fs.readdirSync(SRC_DIR).filter((f) => f.endsWith('.js'));
  assert.ok(files.length > 0, '至少扫到一个 src js');
  for (const f of files) {
    const src = readSrc(f);
    for (const re of banned) {
      const m = re.exec(src);
      assert.equal(m, null, `${f} 里仍有裸形状 ${re}：${m ? src.slice(m.index, m.index + 40) : ''}`);
    }
  }
});
