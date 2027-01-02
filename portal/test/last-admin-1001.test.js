// issue #1001：「至少留一名 active admin」这条不变量在**三条自动写路径**上必须与 admin.js 的
// updateUser/deleteUser 共用**同一把** advisory 锁 + WHERE 护栏。这里钉的是**顺序单测**（issue 明说
// 是硬判据）：唯一 active admin 走这三条路 ⇒ 抛 last_admin、status 仍是 active，且
// **BEGIN → 目标行 FOR UPDATE → pg_advisory_xact_lock → 带护栏的 UPDATE 四件事有序且同一个 client**。
//
// 锁序红线（评审必修①）：管理台 updateUser/deleteUser 恒定是「先目标行 FOR UPDATE、后 advisory」
// （admin.js:670→771、938→962）。三条自动路径若反过来（先 advisory、后行锁）就与管理台**方向相反**，
// 并发时互等成环 ⇒ PG 判死锁回滚其中一个。所以顺序格必须钉到「行锁在 advisory 之前」这一格，
// 只比「advisory 在 UPDATE 前」是不够的（变异①：删掉 `SELECT ... FOR UPDATE` 那行 ⇒ 必须红）。
//
// fake 红线（与 admin-last-admin-648.test.js 同口径，并按评审必修④加强）：**按 SQL 文本真执行**。
// 护栏子句被抠出来**翻译成 JS 真跑一遍**（`<内层别名>.col` → 候选行、`<外层别名>.col` → 目标行），
// 而不是「见到 last_admin_guard 这个标记就套『唯一 admin ⇒ 0 行』这条预期规则」。于是把
// `id <> users.id` 删掉、或改成 `id <> users.id OR true`，fake 的判定会**跟着变**（谓词格见下）。
//
// 对照格（非最后一名）：还有别的 active admin ⇒ 放行、status 变到目标值，**且仍然取了锁**（锁是无条件取的，
// 不是「只在最后一名才取」）。防漂移格：三条路径源码都调 lockLastAdminGuard；LAST_ADMIN_LOCK_KEY 全仓只有
// admin.js 一处定义；除 admin.js 外没有第二个文件写死字面量 74452313。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LAST_ADMIN_LOCK_KEY, lockLastAdminGuard, lastAdminGuardSql } from '../src/admin.js';
import { deleteGitCredential, GitCredentialError } from '../src/git-credential.js';
import { onboardFde } from '../src/provisioner.js';
import { runOffboardingOnce } from '../src/offboarding.js';

const GUARD_MARK = 'last_admin_guard';
// pool.query（非事务）与 client.query（事务内）的调用必须可区分：事务边界判据靠它。
const POOL_CLIENT = 'pool';

// ---- fake 内核：把 SQL 里的谓词**真的执行**一遍 ----
// 切片 1（迁移 0064）：users 不再有 `role` 列，管理员语义 = `users.role_id → roles.is_admin`。
// 所以 fake 的数据模型也跟着换：users 行带 `role_id`，另有真 `roles` 表（两条真数据行：
// admin is_admin=true / fde is_admin=false）。谓词**按 SQL 文本与数据真值求值**——不是
// 「见到 last_admin_guard 就套『唯一 admin ⇒ 0 行』的预期规则」。于是把相关性条件改坏
// （`id <> users.id OR true`）或整段删掉，判定结果会跟着变（谓词格见文件末尾）。
//
// 支持的是一个**很小的 SQL 子集**（够本题用）：布尔 AND/OR/NOT、比较 `= <> < > <= >=`、
// `IS [NOT] NULL`、`true/false/null`、字面量、`$N` 参数、`别名.列`，以及
// `EXISTS (SELECT 1 FROM <表> <别名> [JOIN <表> <别名> ON <谓词>]* [WHERE <谓词>])` 和
// `SELECT <别名.列列表|(SELECT count(*) ...)::int AS x> FROM ... [WHERE ...]`。
// 解析不了就**直接抛**：宁可 fake 报错，也不要它「猜一个预期答案」把格子洗成假绿。
const ROLE_ADMIN = 'role-admin';
const ROLE_FDE = 'role-fde';
const FAKE_ROLES = [
  { id: ROLE_ADMIN, name: 'admin', display_name: '管理员', description: '', is_admin: true },
  { id: ROLE_FDE, name: 'fde', display_name: 'FDE', description: '', is_admin: false },
];
// fake 的「库」：只有这两张表会被查（roles 是真数据行，不是硬编码语义）。
const fakeDb = (users) => ({ users, roles: FAKE_ROLES });

const truthy = (v) => v === true || (v !== false && v !== null && v !== undefined);
const isNull = (v) => v === null || v === undefined;

function compareOp(l, op, r) {
  if (isNull(l) || isNull(r)) return null; // SQL 三值逻辑：与 NULL 比较得 NULL
  switch (op) {
    case '=': return l === r;
    case '<>': case '!=': return l !== r;
    case '<': return l < r;
    case '>': return l > r;
    case '<=': return l <= r;
    case '>=': return l >= r;
    default: throw new Error(`fake 谓词不认识比较符 ${op}`);
  }
}

/** 词法：只认本题 SQL 里会出现的记号（裸标识符/数字/字符串/$N/比较符/标点 ::）。 */
function sqlTokens(text) {
  const toks = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === "'") {
      let j = i + 1;
      let s = '';
      while (j < text.length) {
        if (text[j] === "'" && text[j + 1] === "'") { s += "'"; j += 2; continue; }
        if (text[j] === "'") break;
        s += text[j];
        j += 1;
      }
      toks.push({ t: 'str', v: s });
      i = j + 1;
      continue;
    }
    if (ch === '$' && /\d/.test(text[i + 1] ?? '')) {
      let j = i + 1;
      while (/\d/.test(text[j] ?? '')) j += 1;
      toks.push({ t: 'param', v: Number(text.slice(i + 1, j)) });
      i = j;
      continue;
    }
    const two = text.slice(i, i + 2);
    if (['<>', '!=', '<=', '>=', '::'].includes(two)) { toks.push({ t: 'op', v: two }); i += 2; continue; }
    if ('=<>'.includes(ch)) { toks.push({ t: 'op', v: ch }); i += 1; continue; }
    if ('(),.*'.includes(ch)) { toks.push({ t: 'punct', v: ch }); i += 1; continue; }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j += 1;
      toks.push({ t: 'ident', v: text.slice(i, j) });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i;
      while (j < text.length && /[0-9]/.test(text[j])) j += 1;
      toks.push({ t: 'num', v: Number(text.slice(i, j)) });
      i = j;
      continue;
    }
    throw new Error(`fake SQL 词法无法识别「${ch}」（谓词形状变了？请同步 fake）：${text.slice(Math.max(0, i - 40), i + 40)}`);
  }
  return toks;
}

// 这些关键字（大小写无关）在深度 0 处会**终止**一个 FROM 项 / WHERE 谓词。
const SQL_STOP = new Set(['JOIN', 'INNER', 'LEFT', 'WHERE', 'ON', 'GROUP', 'ORDER', 'LIMIT', 'RETURNING', 'SET', 'SELECT', 'VALUES']);

/** 递归下降求值器：边解析边对给定行环境求值（EXISTS/JOIN 会按数据展开成多行环境）。 */
class SqlEval {
  constructor(toks, ctx, env = {}) {
    this.toks = toks;
    this.i = 0;
    this.ctx = ctx;
    this.env = env;
  }

  peek(k = 0) { return this.toks[this.i + k]; }

  next() {
    const t = this.toks[this.i];
    if (!t) throw new Error(`fake SQL 意外结束（谓词形状变了？请同步 fake）：${this.ctx.sql}`);
    this.i += 1;
    return t;
  }

  kw(w) { const t = this.peek(); return Boolean(t) && t.t === 'ident' && t.v.toUpperCase() === w; }

  eatKw(w) { if (this.kw(w)) { this.i += 1; return true; } return false; }

  expectKw(w) {
    if (!this.eatKw(w)) {
      throw new Error(`fake SQL 期望 ${w}，实际 ${JSON.stringify(this.peek())}（谓词形状变了？请同步 fake）：${this.ctx.sql}`);
    }
  }

  expectPunct(v) {
    const t = this.peek();
    if (!t || t.v !== v) {
      throw new Error(`fake SQL 期望「${v}」，实际 ${JSON.stringify(t)}（谓词形状变了？请同步 fake）：${this.ctx.sql}`);
    }
    this.i += 1;
  }

  parseOr(env = this.env) {
    let v = this.parseAnd(env);
    while (this.eatKw('OR')) { const r = this.parseAnd(env); v = truthy(v) || truthy(r); }
    return v;
  }

  parseAnd(env = this.env) {
    let v = this.parseNot(env);
    while (this.eatKw('AND')) { const r = this.parseNot(env); v = truthy(v) && truthy(r); }
    return v;
  }

  parseNot(env) {
    if (this.eatKw('NOT')) return !truthy(this.parseNot(env));
    return this.parseAtom(env);
  }

  parseAtom(env) {
    if (this.eatKw('EXISTS')) {
      this.expectPunct('(');
      const v = this.parseSubqueryExists(env);
      this.expectPunct(')');
      return v;
    }
    const t = this.peek();
    if (t && t.v === '(') {
      this.i += 1;
      const v = this.parseOr(env);
      this.expectPunct(')');
      return v;
    }
    const left = this.parseOperand(env);
    if (this.eatKw('IS')) {
      const neg = this.eatKw('NOT');
      this.expectKw('NULL');
      return neg ? !isNull(left) : isNull(left);
    }
    const op = this.peek();
    if (op && op.t === 'op' && ['=', '<>', '!=', '<', '>', '<=', '>='].includes(op.v)) {
      this.i += 1;
      const right = this.parseOperand(env);
      return compareOp(left, op.v, right);
    }
    return left;
  }

  parseOperand(env) {
    const t = this.next();
    if (t.t === 'str' || t.t === 'num') return t.v;
    if (t.t === 'param') return this.ctx.params[t.v - 1];
    if (t.t === 'ident') {
      const up = t.v.toUpperCase();
      if (up === 'TRUE') return true;
      if (up === 'FALSE') return false;
      if (up === 'NULL') return null;
      if (this.peek()?.v === '.') {
        this.i += 1;
        const col = this.next();
        if (col.t !== 'ident') throw new Error(`fake 谓词里的列名非法：${JSON.stringify(col)}（${this.ctx.sql}）`);
        const row = env[t.v];
        if (!row) throw new Error(`fake 谓词里的别名 ${t.v} 没有绑定行（谓词形状变了？请同步 fake）：${this.ctx.sql}`);
        return row[col.v];
      }
      // 裸列名（如 WHERE id = $1 里的 `id`）：按「内层优先」在该作用域的行绑定里找同名列
      // （env 的插入顺序 = 外层 → 内层，所以倒着找）。找不到 / 多处歧义就抛。
      const keys = Object.keys(env).reverse();
      const hits = keys.filter((k) => env[k] && Object.prototype.hasOwnProperty.call(env[k], t.v));
      if (hits.length >= 1) return env[hits[0]][t.v]; // 最内层作用域优先（与 SQL 的作用域解析同序）
      throw new Error(`fake 谓词里出现裸标识符「${t.v}」（没有行绑定持该列；谓词形状变了？请同步 fake）：${this.ctx.sql}`);
    }
    throw new Error(`fake 谓词无法求值：${JSON.stringify(t)}（${this.ctx.sql}）`);
  }

  /** 深度 0 扫到终止关键字（或配平不了的同层 `)`）为止，返回该区间 token 切片。 */
  scanUntil() {
    const start = this.i;
    let depth = 0;
    while (this.i < this.toks.length) {
      const t = this.toks[this.i];
      if (t.v === '(') depth += 1;
      else if (t.v === ')') { if (depth === 0) break; depth -= 1; }
      else if (depth === 0 && t.t === 'ident' && SQL_STOP.has(t.v.toUpperCase())) break;
      this.i += 1;
    }
    return this.toks.slice(start, this.i);
  }

  /** `FROM t a [JOIN t2 b ON <谓词>]* [WHERE <谓词>]` —— 返回 from 项与 WHERE 的 token 切片。 */
  parseFrom() {
    const readItem = () => {
      const table = this.next();
      if (table.t !== 'ident') throw new Error(`fake SQL FROM 期望表名，实际 ${JSON.stringify(table)}（${this.ctx.sql}）`);
      let alias = table.v;
      const a = this.peek();
      if (a && a.t === 'ident' && !SQL_STOP.has(a.v.toUpperCase())) { this.i += 1; alias = a.v; }
      return { table: table.v, alias };
    };
    const items = [{ ...readItem(), on: null }];
    for (;;) {
      if (this.eatKw('JOIN')) { items.push({ ...readItem(), on: this.eatKw('ON') ? this.scanUntil() : null }); continue; }
      if (this.eatKw('INNER') || this.eatKw('LEFT')) {
        this.expectKw('JOIN');
        items.push({ ...readItem(), on: this.eatKw('ON') ? this.scanUntil() : null });
        continue;
      }
      break;
    }
    const where = this.eatKw('WHERE') ? this.scanUntil() : null;
    return { items, where };
  }

  /** 按数据把 FROM 项展开成若干「行环境」（outer 别名仍可被相关子查询看到）。 */
  buildCombos(items, outerEnv) {
    let combos = [outerEnv];
    for (const it of items) {
      const rows = this.ctx.db?.[it.table];
      if (!Array.isArray(rows)) throw new Error(`fake 没有表 ${it.table}（谓词形状变了？请同步 fake）：${this.ctx.sql}`);
      const next = [];
      for (const env of combos) {
        for (const row of rows) {
          const e2 = { ...env, [it.alias]: row };
          if (it.on && it.on.length > 0 && !truthy(new SqlEval(it.on, this.ctx, e2).parseOr())) continue;
          next.push(e2);
        }
      }
      combos = next;
    }
    return combos;
  }

  /** `EXISTS (SELECT 1 FROM ... [WHERE ...])` 的真值（按数据真跑）。 */
  parseSubqueryExists(outerEnv) {
    this.expectKw('SELECT');
    while (!this.kw('FROM')) {
      if (this.i >= this.toks.length) throw new Error(`fake SQL 的 EXISTS 子查询缺 FROM：${this.ctx.sql}`);
      this.i += 1;
    }
    this.i += 1;
    const { items, where } = this.parseFrom();
    const combos = this.buildCombos(items, outerEnv);
    if (!where) return combos.length > 0;
    return combos.some((e) => truthy(new SqlEval(where, this.ctx, e).parseOr()));
  }
}

/** `(SELECT count(*) FROM ... [WHERE ...])` 的计数（按数据真跑，外层别名可见）。 */
function countSubquery(ctx, toks, outerEnv) {
  const p = new SqlEval(toks, ctx, outerEnv);
  p.expectKw('SELECT');
  p.expectKw('COUNT');
  p.expectPunct('(');
  p.expectPunct('*');
  p.expectPunct(')');
  p.expectKw('FROM');
  const { items, where } = p.parseFrom();
  const combos = p.buildCombos(items, outerEnv);
  if (!where) return combos.length;
  return combos.filter((e) => truthy(new SqlEval(where, ctx, e).parseOr())).length;
}

/**
 * 在 fake 数据上真跑一条 `SELECT <别名.列,...> FROM ... [WHERE ...]`
 * （另支持 select list 里的 `(SELECT count(*) ...)::int AS x` 标量子查询）。
 */
function miniSelect(db, sql, params) {
  const ctx = { db, params, sql };
  const p = new SqlEval(sqlTokens(sql), ctx, {});
  p.expectKw('SELECT');
  const cols = [];
  for (;;) {
    if (p.peek()?.v === '(') {
      p.i += 1;
      const start = p.i;
      let depth = 0;
      while (p.i < p.toks.length) {
        const t = p.toks[p.i];
        if (t.v === '(') depth += 1;
        else if (t.v === ')') { if (depth === 0) break; depth -= 1; }
        p.i += 1;
      }
      const inner = p.toks.slice(start, p.i);
      p.expectPunct(')');
      if (p.peek()?.v === '::') { p.i += 1; p.next(); } // ::int
      let name = null;
      if (p.eatKw('AS')) name = p.next().v;
      cols.push({ kind: 'count', inner, name });
    } else {
      const alias = p.next();
      if (alias.t !== 'ident') throw new Error(`fake SELECT 列表项无法识别：${JSON.stringify(alias)}（${sql}）`);
      p.expectPunct('.');
      const col = p.next();
      let name = col.v;
      if (p.eatKw('AS')) name = p.next().v;
      cols.push({ kind: 'col', alias: alias.v, col: col.v, name });
    }
    if (p.peek()?.v === ',') { p.i += 1; continue; }
    break;
  }
  p.expectKw('FROM');
  const { items, where } = p.parseFrom();
  const combos = p.buildCombos(items, {});
  const out = [];
  for (const env of combos) {
    if (where && !truthy(new SqlEval(where, ctx, env).parseOr())) continue;
    const row = {};
    for (const c of cols) {
      if (c.kind === 'col') {
        const r = env[c.alias];
        if (!r) throw new Error(`fake SELECT 里的别名 ${c.alias} 没有绑定行（${sql}）`);
        row[c.name] = r[c.col];
      } else {
        row[c.name] = countSubquery(ctx, c.inner, env);
      }
    }
    out.push(row);
  }
  return out;
}

/**
 * 执行一条带护栏的 `UPDATE users ... WHERE ... RETURNING id`：
 * 把 WHERE 整段**按 SQL 文本在 users/roles 上真跑**，命中才落库。
 * 返回 `{ guarded }`：guarded=false 表示这条 SQL 根本没有护栏（护栏被删 ⇒ 无条件落库）。
 */
function execGuardedUsersUpdate(users, sql, params, newStatus, id) {
  const db = fakeDb(users);
  const ctx = { db, params, sql };
  const guarded = sql.includes(GUARD_MARK);
  const target = users.find((u) => u.id === id);
  if (!target) return { rows: [], guarded };
  const outerAlias = (sql.match(/UPDATE\s+(\w+)/i) ?? [])[1] ?? 'users';
  const m = sql.match(/\bWHERE([\s\S]*?)\bRETURNING\b/i);
  if (!m) throw new Error(`fake 无法从 UPDATE 里切出 WHERE ... RETURNING：${sql}`);
  const hit = truthy(new SqlEval(sqlTokens(m[1]), ctx, { [outerAlias]: target }).parseOr());
  if (!hit) return { rows: [], guarded }; // 谓词把目标过滤掉 ⇒ 0 行，status 一格不动
  target.status = newStatus;
  return { rows: [{ id: target.id }], guarded };
}

// 兼容旧名字的薄壳（护栏语义全在 execGuardedUsersUpdate 里，这里只保留 pg 的返回形状）。
function guardAwareUsersUpdate(users, sql, params, newStatus, id) {
  return { rows: execGuardedUsersUpdate(users, sql, params, newStatus, id).rows };
}

// ---- fake pool：每个 connect() 给一个**新 client**（clientId 递增）----
// 若所有 connect() 共用一个对象，「四件事必须同一个 client」这格永远真 ⇒ 事务边界判据会被洗白。
function fakeClientPool(handle, extra = {}) {
  const calls = [];
  let seq = 0;
  const mkQuery = (clientId) => async (sql, params = []) => {
    const text = String(sql);
    calls.push({ clientId, sql: text, params });
    return handle(text, params, clientId);
  };
  return {
    calls,
    query: mkQuery(POOL_CLIENT),
    async connect() {
      seq += 1;
      const clientId = `client-${seq}`;
      return { clientId, query: mkQuery(clientId), release() {} };
    },
    ...extra,
  };
}

/**
 * 评审必修④：同一 client 上的**四件事有序**——
 * BEGIN → 目标行 `SELECT ... FOR UPDATE` → `pg_advisory_xact_lock` → 带 `last_admin_guard` 的 UPDATE。
 * 以「带护栏的 UPDATE 所在的那个 client」为锚（一次流程会开好几个事务，拿第一个 BEGIN 比会串到
 * 别的事务上去），四者的 clientId 必须相同且按此顺序出现，且不许是 pool.query（非事务连接）。
 */
function assertRowLockThenGuard(calls, label) {
  const guard = calls.reduce((acc, c, i) => (c.sql.includes('UPDATE users') && c.sql.includes(GUARD_MARK) ? i : acc), -1);
  assert.ok(guard >= 0, `${label}：缺少带护栏的 UPDATE（WHERE 含 ${GUARD_MARK}）`);
  const clientId = calls[guard].clientId;
  assert.notEqual(clientId, POOL_CLIENT, `${label}：护栏 UPDATE 必须在事务连接上，不是 pool.query`);
  const mine = calls.map((c, i) => ({ ...c, i })).filter((c) => c.clientId === clientId);
  const idx = (pred, what) => {
    const hit = mine.find(pred);
    assert.ok(hit, `${label}：事务 ${clientId} 内缺少${what}`);
    return hit.i;
  };
  const begin = idx((c) => /^\s*BEGIN\s*$/i.test(c.sql), '`BEGIN`（护栏 UPDATE 必须在事务里）');
  const rowLock = idx((c) => /\bSELECT id FROM users WHERE id = \$1 FOR UPDATE\b/i.test(c.sql),
    '目标行行锁 `SELECT id FROM users WHERE id = $1 FOR UPDATE`（评审必修①：锁序与管理台同序）');
  const advisory = idx((c) => c.sql.includes('pg_advisory_xact_lock') && c.params?.[0] === LAST_ADMIN_LOCK_KEY,
    `advisory 锁 pg_advisory_xact_lock(键=${LAST_ADMIN_LOCK_KEY})`);
  assert.ok(begin < rowLock, `${label}：必须先 BEGIN（行锁要在事务里，事务外的 FOR UPDATE 会立刻释放）`);
  assert.ok(rowLock < advisory, `${label}：必须先取目标行 FOR UPDATE、再取 advisory——反过来会与 admin.js updateUser/deleteUser（行锁→advisory）互等成环`);
  assert.ok(advisory < guard, `${label}：advisory 必须在带护栏的 UPDATE **之前**`);
}

// 只要「护栏在 UPDATE 上」+「取了锁」，不比顺序（用于事务已被提前预判挡在前面的用例）。
function assertGuardPresent(calls, label) {
  assert.ok(calls.some((c) => c.sql.includes('pg_advisory_xact_lock') && c.params?.[0] === LAST_ADMIN_LOCK_KEY),
    `${label}：必须取到 LAST_ADMIN advisory 锁（键=${LAST_ADMIN_LOCK_KEY}）`);
  assert.ok(calls.some((c) => c.sql.includes(GUARD_MARK) && c.sql.includes('UPDATE users')),
    `${label}：UPDATE 必须带 last_admin 护栏（WHERE 含 ${GUARD_MARK}）`);
}

// ============================================================================
// 路径 ①：git-credential.updateAssignedAccount（经 deleteGitCredential，configured=false）
// ============================================================================
function gcFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'station-1001-gitcred-'));
  const home = path.join(root, 'admin1', 'home');
  const platform = path.join(root, 'admin1', 'platform', 'git');
  fs.mkdirSync(home, { recursive: true, mode: 0o2770 });
  fs.mkdirSync(platform, { recursive: true, mode: 0o755 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, target: path.join(platform, 'credentials'), config: { userSpaceRoot: root } };
}

// 唯一的 active admin 带 fde_name + fde_git_accounts（token_ref IS NULL）——deleteGitCredential 会
// 经 updateAssignedAccount 把它 active→awaiting_credential（缩集合）。fake 按 SQL 说的做。
function gitAssignedPool(users, { baseUrl = 'https://github.com', afterPrecheck = null } = {}) {
  const fdeId = users[0].id;
  const handle = async (sql, params) => {
    if (sql === 'SELECT base_url, provider FROM git_hosts') return { rows: [] };
    // 评审必修②的提前预判：按 fde_name 解析目标 user id（**fde_name 不是 uuid**，两回事）
    if (/^SELECT id FROM users WHERE fde_name = \$1$/i.test(sql.trim())) {
      const u = users.find((x) => x.fde_name === params[0]);
      return { rows: u ? [{ id: u.id }] : [] };
    }
    // 提前预判（只读）：数「除目标外还有几名 active admin」。切片 1 后 SQL 走 roles.is_admin，
    // 这里**不套预期规则**，而是把那句 SQL 在 fake 库（users + roles 两张真表）上真跑。
    if (/AS others/i.test(sql)) {
      const rows = miniSelect(fakeDb(users), sql, params);
      if (afterPrecheck) afterPrecheck();
      return { rows };
    }
    if (sql.includes('SELECT u.id AS fde_id')) {
      return { rows: [{ fde_id: fdeId, git_host_id: 'host-1', base_url: baseUrl }] };
    }
    if (/SELECT id FROM users WHERE id = \$1 FOR UPDATE/i.test(sql)) return { rows: [{ id: params[0] }] };
    if (sql.includes('UPDATE users SET status') && sql.includes('RETURNING id')) {
      return guardAwareUsersUpdate(users, sql, params, params[1] /* status = $2 */, params[0]);
    }
    // 同事务补判定：`SELECT r.is_admin, u.status FROM users u JOIN roles r ... WHERE u.id = $1`（真跑）。
    if (/FROM users u JOIN roles r/i.test(sql)) {
      return { rows: miniSelect(fakeDb(users), sql, params) };
    }
    return { rows: [] };
  };
  return fakeClientPool(handle, { async end() {} });
}

async function runDeleteCredential(users, { afterPrecheck = null } = {}) {
  // 用一个包壳记录 pool.query 与 connect().query 的同一有序日志。
  const t = { after() {} };
  const f = gcFixture(t);
  fs.writeFileSync(f.target, 'https://admin1:old-secret@github.com\n', { mode: 0o640 });
  const pool = gitAssignedPool(users, { afterPrecheck });
  let err = null;
  try {
    await deleteGitCredential({ pool, actorId: 'actor-1', config: f.config, fdeName: 'admin1', host: 'github.com' });
  } catch (e) { err = e; }
  return { pool, err, users, file: f.target };
}

test('#1001 ① git-credential：唯一 active admin 撤销凭据 ⇒ last_admin、status 仍 active、锁序与管理台同序', async () => {
  const admin = { id: 'u-solo-admin', role_id: ROLE_ADMIN, status: 'active', fde_name: 'admin1' };
  const { pool, err, users, file } = await runDeleteCredential([admin]);
  assert.ok(err instanceof GitCredentialError, `应抛 GitCredentialError，实际 ${err && err.constructor.name}: ${err && err.message}`);
  assert.equal(err.code, 'last_admin');
  assert.equal(err.httpStatus, 409);
  assert.equal(err.details?.userId, 'u-solo-admin');
  assert.equal(users.find((u) => u.id === 'u-solo-admin').status, 'active', 'status 必须仍是 active');
  // 评审必修②：拒绝必须发生在**不可回滚的副作用之前** ⇒ 凭据文件还在、一条审计也没写。
  assert.match(fs.readFileSync(file, 'utf8'), /github\.com/, '被拒时凭据文件必须还在（文件删除不可回滚）');
  assert.equal(pool.calls.filter((c) => c.sql.includes('INSERT INTO audit_log')).length, 0, '被拒时不许写审计');
  assert.equal(pool.calls.filter((c) => c.sql.includes('UPDATE users')).length, 0,
    '拒绝必须早于写路径：护栏事务根本没跑到（提前预判已拦住）');
});

test('#1001 ① git-credential 对照：还有第二名 active admin ⇒ 放行、status→awaiting_credential、四件事同 client 有序', async () => {
  const admin = { id: 'u-admin-a', role_id: ROLE_ADMIN, status: 'active', fde_name: 'admin1' };
  const other = { id: 'u-admin-b', role_id: ROLE_ADMIN, status: 'active', fde_name: 'admin2' };
  const { pool, err, users } = await runDeleteCredential([admin, other]);
  assert.equal(err, null, `还有别人时不该抛错，实际 ${err && err.code}: ${err && err.message}`);
  assert.equal(users.find((u) => u.id === 'u-admin-a').status, 'awaiting_credential', '目标应被翻成 awaiting_credential');
  assertRowLockThenGuard(pool.calls, 'git-credential(非末位)');
});

test('#1001 ① git-credential 纵深防御：提前预判放行、事务内护栏仍拦住（竞态下第二道判据不是摆设）', async () => {
  const admin = { id: 'u-admin-a', role_id: ROLE_ADMIN, status: 'active', fde_name: 'admin1' };
  const other = { id: 'u-admin-b', role_id: ROLE_ADMIN, status: 'active', fde_name: 'admin2' };
  // 只读预判看到「还有别人」⇒ 放行到写路径；预判之后、事务之前另一人退出 active ⇒ 护栏必须兜住。
  let flipped = false;
  const { pool, err, users } = await runDeleteCredential([admin, other], {
    afterPrecheck: () => { if (!flipped) { flipped = true; other.status = 'disabled'; } },
  });
  assert.ok(err instanceof GitCredentialError, `事务内护栏应抛 last_admin，实际 ${err && err.code}`);
  assert.equal(err.code, 'last_admin');
  assert.equal(err.httpStatus, 409);
  assert.equal(users.find((u) => u.id === 'u-admin-a').status, 'active', '护栏拦下 ⇒ status 一格不落');
  assertGuardPresent(pool.calls, 'git-credential(预判放行/护栏兜底)');
  assertRowLockThenGuard(pool.calls, 'git-credential(预判放行/护栏兜底)');
});

// ============================================================================
// 路径 ②：provisioner.onboardFde（git-align else→else 的 active→awaiting_credential 那条）
// 只需 fake 到走到该分支即可；护栏块在该分支内、早于 docker 建网/建容器，抛错即提前退出。
// ============================================================================
function provUsersPool(users, { gitMode = 'shared' } = {}) {
  const admin = users[0];
  const containerInserted = { id: 'c-1' };
  const handle = async (sql, params) => {
    // users 主查询（onboardFde 开头）
    if (sql.includes('FROM users') && sql.includes("status IN ('active', 'awaiting_credential')")) {
      return { rows: [{ id: admin.id, fde_name: admin.fde_name, login: 'admin1', status: admin.status }] };
    }
    // git_hosts：非 minted，enabled，host 可解析
    if (sql.includes('FROM git_hosts WHERE id = $1')) {
      return { rows: [{ id: 'h1', provider: 'gitea', base_url: 'https://git.example.test', admin_key: 'k', mode: gitMode, enabled: true }] };
    }
    // fde_git_accounts：无 → gitAccount=null（走 else 分支的 !gitAccount → 插一条 null 账户 → 落到我的护栏块）
    if (sql.includes('FROM fde_git_accounts WHERE fde_id = $1')) return { rows: [] };
    // containers 主查询（dbRow 探测）：无行 → INSERT 分支
    if (sql.includes('FROM containers WHERE user_id = $1')) return { rows: [] };
    if (sql.includes('INSERT INTO containers') && sql.includes('RETURNING id')) return { rows: [containerInserted] };
    // IPAM：allocateNetwork 内层事务——existing/taken/released 全空 → 走 INSERT 一条活跃行
    if (sql.includes('SELECT fde_id, network_name, subnet, prefix_len, gateway, pool, state')) return { rows: [] };
    if (sql.includes('SELECT subnet FROM fde_networks')) return { rows: [] };
    if (sql.includes("FROM fde_networks WHERE fde_id = $1 AND state = 'released'")) return { rows: [] };
    if (sql.includes('INSERT INTO fde_networks') && sql.includes('RETURNING')) {
      return { rows: [{ fde_id: admin.id, network_name: `fde-${admin.fde_name}`, subnet: '10.200.1.0/29', prefix_len: 29, gateway: '10.200.1.1', pool: 'default', state: 'active' }] };
    }
    // IPAM/入队会顺带 bump 一个 route revision（RETURNING revision）。
    if (sql.includes('INSERT INTO route_revisions')) return { rows: [{ revision: 1 }] };
    // 评审必修③的提前预判（只读）：整句 SQL 在 fake 库（users + roles）上真跑，不套预期规则。
    if (/AS others/i.test(sql)) {
      return { rows: miniSelect(fakeDb(users), sql, params) };
    }
    if (/SELECT id FROM users WHERE id = \$1 FOR UPDATE/i.test(sql)) return { rows: [{ id: params[0] }] };
    // 目标：active→awaiting_credential 的护栏 UPDATE
    if (sql.includes("SET status = 'awaiting_credential'") && sql.includes('UPDATE users')) {
      return guardAwareUsersUpdate(users, sql, params, 'awaiting_credential', params[0]);
    }
    // 同事务补判定：`SELECT r.is_admin, u.status FROM users u JOIN roles r ... WHERE u.id = $1`（真跑）。
    if (/FROM users u JOIN roles r/i.test(sql)) {
      return { rows: miniSelect(fakeDb(users), sql, params) };
    }
    return { rows: [] };
  };
  return fakeClientPool(handle, { async end() {} });
}

function provDocker() {
  return {
    async listNetworks() { return { status: 200, data: [] }; },
    async inspectNetwork() { return { status: 404, data: null }; },
    async createNetwork() { return { status: 201, data: { Id: 'nid1' } }; },
    async connectNetwork() { return { status: 204 }; },
    async inspectContainer() { return { status: 404, data: null }; },
    async createContainer() { return { status: 201, data: { Id: 'cid1' } }; },
    async startContainer() { return { status: 204 }; },
    // 对照格（非末位）会一路跑到「重建旧容器」⇒ stop/rm 必须给个号。
    async stopContainer() { return { status: 404 }; },
    async removeContainer() { return { status: 404 }; },
  };
}

async function runOnboard(users, t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'station-1001-prov-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pool = provUsersPool(users);
  const config = {
    userSpaceRoot: root, userSpaceRootHost: root,
    fdeUid: process.getuid?.() ?? 1000, fdeGid: process.getgid?.() ?? 1000,
    fdeImage: 'traefik/whoami', fdeCmd: ['-port', '4000'], fdeMemoryLimit: '512m',
    fdeAgentVersion: 'dev', fdeDevUser: '1001:1000', baseDomain: 'localhost', llmHost: 'llm.localhost',
  };
  let err = null;
  try {
    await onboardFde(pool, config, { fdeName: users[0].fde_name, gitHostId: 'h1', docker: provDocker(), log: { warn() {} } });
  } catch (e) { err = e; }
  return { pool, err, users };
}

test('#1001 ② provisioner：唯一 active admin 对齐 git→awaiting_credential ⇒ last_admin、status 仍 active', async (t) => {
  const admin = { id: 'u-solo-admin', role_id: ROLE_ADMIN, status: 'active', fde_name: 'admin1' };
  const { pool, err, users } = await runOnboard([admin], t);
  assert.ok(err, '应抛错');
  assert.equal(err.code, 'last_admin', `期望 last_admin，实际 ${err.code}: ${err.message}`);
  assert.equal(err.httpStatus, 409);
  assert.equal(users.find((u) => u.id === 'u-solo-admin').status, 'active', 'status 必须仍是 active');
  // 评审必修③：拒绝必须早于**已提交**的副作用。allocateFdeNetwork 走独立事务、`INSERT INTO containers`
  // 直接 pool.query ⇒ 一旦越过它们，409 只能报「被拒了但网络行/容器行已经在库里」。
  assert.equal(pool.calls.filter((c) => c.sql.includes('INSERT INTO fde_networks')).length, 0,
    '提前预判必须早于 allocateFdeNetwork（独立事务已提交，不可回滚）');
  assert.equal(pool.calls.filter((c) => c.sql.includes('INSERT INTO containers')).length, 0,
    '提前预判必须早于 INSERT INTO containers');
});

test('#1001 ② provisioner 对照：还有第二名 active admin ⇒ 放行到目标值、四件事同 client 有序', async (t) => {
  const admin = { id: 'u-admin-a', role_id: ROLE_ADMIN, status: 'active', fde_name: 'admin1' };
  const other = { id: 'u-admin-b', role_id: ROLE_ADMIN, status: 'active', fde_name: 'admin2' };
  const { pool, err, users } = await runOnboard([admin, other], t);
  assert.equal(err, null, `还有别人时不该抛错，实际 ${err && err.code}: ${err && err.message}`);
  // 放行后流程会继续到建网/建容器（本 fake 只喂到护栏那步），status 已在护栏事务里落到目标值。
  assert.equal(users.find((u) => u.id === 'u-admin-a').status, 'awaiting_credential', '目标应被翻成 awaiting_credential');
  assertRowLockThenGuard(pool.calls, 'provisioner(非末位)');
});

// ============================================================================
// 路径 ③：offboarding.disableUser（runOffboardingOnce 的 'disable-user' 首步）
// ============================================================================
function offbPool(users) {
  const offbRow = { fde_id: users[0].id, fde_name: users[0].fde_name, steps: {}, container_name: null, network_name: null };
  const handle = async (sql, params) => {
    // claimOne：SELECT ... FOR UPDATE SKIP LOCKED
    if (sql.includes('FROM fde_offboarding') && sql.includes('FOR UPDATE OF o SKIP LOCKED')) {
      return { rows: [offbRow] };
    }
    if (sql.includes("UPDATE fde_offboarding") && sql.includes("SET state = 'running'")) return { rows: [{ attempt: 1 }] };
    if (/SELECT id FROM users WHERE id = \$1 FOR UPDATE/i.test(sql)) return { rows: [{ id: params[0] }] };
    // disableUser 的目标 UPDATE：置 disabled（带护栏）
    if (sql.includes("SET status = 'disabled'") && sql.includes('UPDATE users')) {
      return guardAwareUsersUpdate(users, sql, params, 'disabled', params[0]);
    }
    // 同事务补判定：`SELECT r.is_admin, u.status FROM users u JOIN roles r ... WHERE u.id = $1`（真跑）。
    if (/FROM users u JOIN roles r/i.test(sql)) {
      return { rows: miniSelect(fakeDb(users), sql, params) };
    }
    return { rows: [] };
  };
  return fakeClientPool(handle, { async end() {} });
}

const offbStubs = () => ({
  docker: { async removeFdeContainer() {}, async removeFdeNetwork() {} },
  stop: async () => {},
  revokeKey: async () => {},
  removeCredential: () => {},
  disableGitAccount: async () => ({ ok: true }),
  releaseRoutes: async () => {},
});

async function runOffboard(users) {
  const pool = offbPool(users);
  const res = await runOffboardingOnce(pool, { dockerHost: 'tcp://x', workspaceRetentionDays: 0 }, offbStubs());
  return { pool, res, users };
}

test('#1001 ③ offboarding.disableUser：唯一 active admin 下线 ⇒ 步骤失败 last_admin、status 仍 active、锁序与管理台同序', async () => {
  const admin = { id: 'u-solo-admin', role_id: ROLE_ADMIN, status: 'active', fde_name: 'admin1' };
  const { pool, res, users } = await runOffboard([admin]);
  assert.equal(res.state, 'failed', `期望步骤失败，实际 ${res.state}`);
  assert.equal(res.step, 'disable-user');
  // #1031 第 4 片：这条 last_admin 是**手搓错误对象**，message 已改中文原文、英文移到 `err.en`。
  //   断言从「英文原文」改成「中文 + en 两条腿都在」（只钉中文会让「en 被删」静默通过）。
  assert.match(String(res.error), /没有 active 管理员/);
  assert.match(String(res.error), /销号/);
  assert.equal(users.find((u) => u.id === 'u-solo-admin').status, 'active', 'status 必须仍是 active');
  assertRowLockThenGuard(pool.calls, 'offboarding');
});

test('#1001 ③ offboarding.disableUser 对照：还有第二名 active admin ⇒ 放行、status→disabled、四件事同 client 有序', async () => {
  const admin = { id: 'u-admin-a', role_id: ROLE_ADMIN, status: 'active', fde_name: 'admin1' };
  const other = { id: 'u-admin-b', role_id: ROLE_ADMIN, status: 'active', fde_name: 'admin2' };
  const { pool, res, users } = await runOffboard([admin, other]);
  assert.equal(users.find((u) => u.id === 'u-admin-a').status, 'disabled', '目标应被置 disabled');
  assert.equal(res.state, 'done', `全流程应跑完，实际 ${res.state} step=${res.step} err=${res.error}`);
  assertRowLockThenGuard(pool.calls, 'offboarding(非末位)');
});

// ============================================================================
// 护栏谓词格（评审必修④的第二半）：fake 是**真执行** SQL 里的谓词，不是「见到标记就套规则」
// ============================================================================
test('#1001 ④ 谓词格：护栏谓词被改坏（id <> users.id → id <> users.id OR true）⇒ 保护必须失效', () => {
  const mkSql = () => `UPDATE users SET status = 'disabled', disabled_at = COALESCE(disabled_at, now())
        WHERE id = $1 ${lastAdminGuardSql('users')}
        RETURNING id`;
  // (a) 真谓词 + 唯一 active admin ⇒ 目标被 WHERE 过滤 ⇒ 0 行、一格不落
  const solo = [{ id: 'u1', role_id: ROLE_ADMIN, status: 'active' }];
  assert.deepEqual(execGuardedUsersUpdate(solo, mkSql(), ['u1'], 'disabled', 'u1').rows, [],
    '真谓词下唯一 active admin 必须被护栏过滤');
  assert.equal(solo[0].status, 'active');
  // (b) 真谓词 + 还有第二名 ⇒ 放行
  const pair = [{ id: 'u1', role_id: ROLE_ADMIN, status: 'active' }, { id: 'u2', role_id: ROLE_ADMIN, status: 'active' }];
  assert.equal(execGuardedUsersUpdate(pair, mkSql(), ['u1'], 'disabled', 'u1').rows.length, 1);
  assert.equal(pair[0].status, 'disabled');
  // (c) 把相关性条件改坏成恒真 ⇒ 「别人」把自己也算进去 ⇒ 护栏形同虚设。
  //     fake 若只是「见到 last_admin_guard 就套预期规则」，这一格会假绿。
  const brokenSql = mkSql().replace('last_admin_guard.id <> users.id', 'last_admin_guard.id <> users.id OR true');
  assert.notEqual(brokenSql, mkSql(), '谓词原文必须含 `last_admin_guard.id <> users.id`（形状变了请同步本格子）');
  const brokenSolo = [{ id: 'u1', role_id: ROLE_ADMIN, status: 'active' }];
  assert.equal(execGuardedUsersUpdate(brokenSolo, brokenSql, ['u1'], 'disabled', 'u1').rows.length, 1,
    '谓词被改坏 ⇒ 唯一 active admin 也放行（＝管理台与三条路径都会把集合清零）');
  assert.equal(brokenSolo[0].status, 'disabled');
  // (d) 整段护栏被删（guarded=false）⇒ fake 老老实实落库，不许「自己补一条护栏」。
  const noGuard = `UPDATE users SET status = 'disabled' WHERE id = $1 RETURNING id`;
  const naked = [{ id: 'u1', role_id: ROLE_ADMIN, status: 'active' }];
  const r = execGuardedUsersUpdate(naked, noGuard, ['u1'], 'disabled', 'u1');
  assert.equal(r.guarded, false, 'SQL 里没有护栏时必须报“没护栏”');
  assert.equal(naked[0].status, 'disabled');
});

// ============================================================================
// 防漂移格（源码级）
// ============================================================================
test('#1001 防漂移：三条路径都调 lockLastAdminGuard，锁键仅 admin.js 一处定义、无第二处字面量', () => {
  // 相对 import.meta 解析（原来按 process.cwd() 拼 'portal/src/…'：`cd portal && node --test` 下 ENOENT）。
  const src = (rel) => fs.readFileSync(new URL(`../src/${rel.replace('portal/src/', '')}`, import.meta.url), 'utf8');
  for (const rel of ['portal/src/git-credential.js', 'portal/src/provisioner.js', 'portal/src/offboarding.js']) {
    assert.match(src(rel), /lockLastAdminGuard\(/, `${rel} 必须调用 lockLastAdminGuard(`);
    assert.match(src(rel), /lastAdminGuardSql\(/, `${rel} 必须调用 lastAdminGuardSql(`);
    // 评审必修①：三条路径都必须**先取目标行 FOR UPDATE**，再取 advisory（与管理台同序）。
    assert.match(src(rel), /SELECT id FROM users WHERE id = \$1 FOR UPDATE/,
      `${rel} 必须先取目标行行锁（先 advisory 后行锁会与 updateUser/deleteUser 互等成环）`);
    const iRow = src(rel).indexOf('SELECT id FROM users WHERE id = $1 FOR UPDATE');
    const iAdvisory = src(rel).indexOf('lockLastAdminGuard(client)');
    assert.ok(iRow < iAdvisory, `${rel}：源码顺序必须是「行锁 → advisory」`);
  }
  // 锁键定义唯一：只在 admin.js 里 `export const LAST_ADMIN_LOCK_KEY`
  const adminSrc = src('portal/src/admin.js');
  assert.match(adminSrc, /export const LAST_ADMIN_LOCK_KEY = 74452313;/);
  // 除 admin.js 外，任何源文件不许再写死字面量 74452313
  const offenders = fs.readdirSync(new URL('../src', import.meta.url), { recursive: true })
    .filter((f) => typeof f === 'string' && f.endsWith('.js') && f !== 'admin.js')
    .filter((f) => src(`portal/src/${f}`).includes('74452313'));
  assert.deepEqual(offenders, [], `这些文件不该写死锁键字面量：${offenders.join(', ')}`);
  // 抽出的导出确实是同一把键
  assert.equal(LAST_ADMIN_LOCK_KEY, 74452313);
});

// ---------------------------------------------------------------------------
// issue #1001（主 agent 补）：provision 端点的错误映射——`last_admin` 必须是 409 同码，
// 不能被扫成 500 `provision_failed`（否则管理员看到的是「provision 失败」，而这次拒绝**真正
// 拦住的那一条**（status 列）其实一格没动）。
// 端到端夹具要造「唯一 active admin + 走 git-credential 分支」，成本过高 ⇒ 这里用源码级控制流断言
// （可机械判定的形状：映射分支必须存在且排在 500 之前）。
// ---------------------------------------------------------------------------
test('#1001 provision 端点：last_admin 映射到 409 且排在 provision_failed 之前', async () => {
  const src = fs.readFileSync(new URL('../src/http.js', import.meta.url), 'utf8');
  const iMap = src.indexOf("if (err?.code === 'last_admin')");
  const i500 = src.indexOf("throw new HttpError(500, 'provision_failed'");
  assert.ok(iMap > 0, 'provision 的 catch 必须先把 last_admin 映射出去');
  assert.ok(i500 > 0, 'provision_failed 的 500 兜底必须还在');
  assert.ok(iMap < i500, 'last_admin 的映射必须排在 500 兜底之前（否则永远走不到）');
  assert.ok(src.slice(iMap, iMap + 400).includes('409'), '映射出来的状态码必须是 409');
});
