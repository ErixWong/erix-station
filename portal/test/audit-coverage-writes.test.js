/**
 * issue #986 片 A 验收：6 个管理台写侧动作补审计（`docs/design/admin-audit.md` §1.3 加粗行 / §3 值面 / §5 原子性）。
 *
 * 这里**不连真库**：用一个记录型假池捕获「真正发给 DB 的那条 SQL + 参数」，逐字面量钉住
 * ① action 常量正确、② target / details 形状正确、③ actor_id = 传入 actorId；
 * 再加一条原子性（审计 INSERT 抛 ⇒ 业务函数抛、且**只发了一条**语句 = 业务写与审计写不可能分两次提交）
 * 与一条 `changes()` 纯函数用例。真库口径（PG 能否执行这些 CTE）由 `macros.test.js` / `git-hosts.test.js` 在带
 * `TEST_DATABASE_URL` 时兜底。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createGitHost, updateGitHost, deleteGitHost } from '../src/git-hosts.js';
import { createTemplate, updateTemplate, deleteTemplate } from '../src/macros.js';
import { ACTIONS, changes, isKnownAction, stableStringify } from '../shared/audit-actions.js';

const ACTOR = '00000000-0000-4000-8000-000000000a01';
const TEMPLATE_ID = '00000000-0000-4000-8000-000000000b02';

/** 记录所有 `query` 调用的假池；`handler` 决定返回行；`connect()` 给 `deleteTemplate` 的事务用。 */
class RecorderPool {
  constructor(handler) {
    this.handler = handler;
    this.calls = [];
  }

  async query(sql, params = []) {
    this.calls.push({ sql, params });
    return this.handler(sql, params, this.calls);
  }

  connect() {
    return {
      query: (sql, params = []) => this.query(sql, params),
      release() {},
    };
  }
}

/** 找到「带审计 INSERT」的那一条（CTE 把审计拼在业务语句里，所以命中同一条）。 */
function auditCall(pool) {
  return pool.calls.filter((c) => /INSERT INTO audit_log/.test(c.sql));
}
function firstAuditCall(pool) {
  const hits = auditCall(pool);
  assert.equal(hits.length, 1, '应恰好有一条带 audit_log 的语句');
  return hits[0];
}

// ── git_host_created ──────────────────────────────────────────────────────────
test('admin.git_host_created：单条 CTE，actor/target/details 形状正确、admin_key 不入 details', async () => {
  const store = { hosts: [] };
  const pool = new RecorderPool((sql, params) => {
    if (sql.includes('INSERT INTO git_hosts')) {
      const [name, provider, base_url, admin_key, mode, enabled] = params;
      const row = { id: 'h1', name, provider, base_url, admin_key, mode, enabled, created_at: new Date(), updated_at: new Date() };
      store.hosts.push(row);
      return { rows: [row] };
    }
    return { rows: [] };
  });
  const secret = 'gitea-secret-9931';
  await createGitHost(pool, { name: 'Gitea A', provider: 'gitea', base_url: 'https://git.example.test', admin_key: secret }, { actorId: ACTOR });

  assert.equal(pool.calls.length, 1, 'createGitHost 应只发一条语句（单语句 CTE，不存在先业务再审计两条）');
  const { sql, params } = firstAuditCall(pool);
  assert.ok(sql.trim().startsWith('WITH'), '应是数据修改 CTE');
  assert.ok(/INSERT INTO git_hosts/.test(sql) && /INSERT INTO audit_log/.test(sql), '业务 INSERT 与审计 INSERT 同条');
  assert.ok(/SELECT \* FROM w/.test(sql), 'SELECT * FROM w 仍返回业务行');
  assert.ok(/w\.name/.test(sql), 'target 取自 w.name');
  // 参数：[name, provider, base_url, admin_key, mode, enabled, actorId, action, details]
  assert.equal(params[6], ACTOR, 'actor_id = 传入 actorId');
  assert.equal(params[7], ACTIONS.ADMIN_GIT_HOST_CREATED, 'action 字面量正确');
  const details = JSON.parse(params[8]);
  assert.deepEqual(Object.keys(details).sort(), ['base_url', 'enabled', 'mode', 'name', 'provider']);
  assert.equal(details.name, 'Gitea A');
  assert.equal(details.provider, 'gitea');
  assert.equal(details.mode, 'minted');
  assert.equal(details.enabled, true);
  assert.ok(!('admin_key' in details) && !JSON.stringify(details).includes(secret), 'admin_key 绝不入 details');
});

// ── git_host_updated ──────────────────────────────────────────────────────────
test('admin.git_host_updated：只记变化的键、admin_key 绝不出现、只给 admin_key_replaced', async () => {
  const secret = 'gitea-secret-4410';
  const store = { hosts: [{ id: 'h1', name: 'Gitea', provider: 'gitea', base_url: 'https://git.example.test', admin_key: secret, mode: 'minted', enabled: true, created_at: new Date(), updated_at: new Date() }] };
  const pool = new RecorderPool((sql, params) => {
    if (sql.includes('SELECT 1 FROM fde_git_accounts')) return { rows: [] };
    if (sql.includes('FROM git_hosts WHERE id')) return { rows: store.hosts.filter((h) => h.id === params[0]) };
    if (sql.includes('UPDATE git_hosts')) {
      const [id, name, provider, base_url, admin_key, mode, enabled] = params;
      const row = store.hosts.find((h) => h.id === id);
      Object.assign(row, { name, provider, base_url, admin_key, mode, enabled, updated_at: new Date() });
      return { rows: [row] };
    }
    return { rows: [] };
  });
  await updateGitHost(pool, 'h1', { enabled: false }, { actorId: ACTOR });

  const { sql, params } = firstAuditCall(pool);
  assert.ok(sql.trim().startsWith('WITH') && /UPDATE git_hosts/.test(sql) && /INSERT INTO audit_log/.test(sql), 'UPDATE 与审计同条 CTE');
  assert.ok(/w\.name/.test(sql), 'target 取自 w.name');
  // 参数：[id, name, provider, base_url, admin_key, mode, enabled, actorId, action, details]
  assert.equal(params[7], ACTOR, 'actor_id = 传入 actorId');
  assert.equal(params[8], ACTIONS.ADMIN_GIT_HOST_UPDATED, 'action 字面量正确');
  const details = JSON.parse(params[9]);
  assert.deepEqual(details, { enabled: { from: true, to: false }, admin_key_replaced: false },
    '只记 enabled 变化；admin_key 未换 ⇒ admin_key_replaced:false');
  assert.ok(!('admin_key' in details) && !JSON.stringify(details).includes(secret), 'admin_key 值绝不出现在 details');
});

// ── git_host_deleted ──────────────────────────────────────────────────────────
test('admin.git_host_deleted：DELETE 包成 CTE、target/details 都取自 w（不预读、无竞态）', async () => {
  const store = { hosts: [{ id: 'h1', name: 'GitLab', provider: 'gitlab', base_url: 'https://gl.example.test', admin_key: null, mode: 'per_fde_pat', enabled: true }] };
  const pool = new RecorderPool((sql, params) => {
    if (sql.includes('SELECT 1 FROM fde_git_accounts')) return { rows: [] };
    if (sql.includes('DELETE FROM git_hosts')) {
      const row = store.hosts.find((h) => h.id === params[0]);
      return { rows: row ? [{ id: row.id }] : [] };
    }
    return { rows: [] };
  });
  await deleteGitHost(pool, 'h1', { actorId: ACTOR });

  // 预读已拆掉：DELETE 之前不该再有第二条 SELECT（否则并发改名会让账上记旧名字）。
  assert.equal(pool.calls.filter((c) => /SELECT[\s\S]*FROM git_hosts WHERE id/.test(c.sql)).length, 0,
    '不得在 DELETE 之前预读 host 行（DELETE 自己就是 `DELETE FROM git_hosts WHERE id`，故只抓 SELECT）');
  const { sql, params } = firstAuditCall(pool);
  assert.ok(sql.trim().startsWith('WITH') && /DELETE FROM git_hosts/.test(sql) && /INSERT INTO audit_log/.test(sql), 'DELETE 与审计同条 CTE');
  assert.ok(/SELECT id FROM w/.test(sql), 'delete 只回 id');
  assert.ok(/RETURNING id, name, provider/.test(sql), 'name/provider 由 DELETE 自己带回（不预读）');
  assert.ok(/w\.name/.test(sql) && /jsonb_build_object\('name', w\.name, 'provider', w\.provider\)/.test(sql),
    'target 与 details 都取自 w 的真值');
  // 参数：[id, actorId, action]
  assert.equal(params[1], ACTOR, 'actor_id = 传入 actorId');
  assert.equal(params[2], ACTIONS.ADMIN_GIT_HOST_DELETED, 'action 字面量正确');
  assert.equal(params.length, 3, '不再有 target/details 的绑定参数（都从 w 拼）');
});

// ── macro_template_created ────────────────────────────────────────────────────
test('admin.macro_template_created：单条 CTE，target=w.id、details 记形状', async () => {
  const pool = new RecorderPool((sql, params) => {
    if (sql.includes('INSERT INTO macro_templates')) {
      const [kind, name, paramsJson, audience, scope, enabled, created_by] = params;
      return { rows: [{ id: TEMPLATE_ID, kind, name, params: JSON.parse(paramsJson), audience, scope, enabled, created_by, created_at: new Date(), updated_at: new Date(), deleted_at: null }] };
    }
    return { rows: [] };
  });
  await createTemplate(pool, { kind: 'run-review', name: 'T', scope: 'session', params: {}, createdBy: ACTOR, actorId: ACTOR });

  assert.equal(pool.calls.length, 1, 'createTemplate 应只发一条语句');
  const { sql, params } = firstAuditCall(pool);
  assert.ok(sql.trim().startsWith('WITH') && /INSERT INTO macro_templates/.test(sql) && /INSERT INTO audit_log/.test(sql), '业务 INSERT 与审计 INSERT 同条');
  assert.ok(/w\.id::text/.test(sql), 'target 取自新建模板 id（w.id）');
  // 参数：[kind, name, params, audience, scope, enabled, created_by, actorId, action, details]
  assert.equal(params[7], ACTOR, 'actor_id = 传入 actorId');
  assert.equal(params[8], ACTIONS.ADMIN_MACRO_TEMPLATE_CREATED, 'action 字面量正确');
  const details = JSON.parse(params[9]);
  assert.deepEqual(details, { kind: 'run-review', name: 'T', audience: 'all', scope: 'session', enabled: true });
});

// ── macro_template_updated ────────────────────────────────────────────────────
test('admin.macro_template_updated：CTE、target=$1、只记 changes 的键（params 走 JSON.stringify 比）', async () => {
  const existing = { kind: 'run-review', name: 'T', params: { review_depth: 1, on_fail: 'reflow', max_rounds: 24 }, audience: 'all', enabled: true };
  const pool = new RecorderPool((sql, params) => {
    if (sql.startsWith('SELECT kind') && sql.includes('FROM macro_templates WHERE id = $1 AND deleted_at IS NULL')) {
      return { rows: [existing] };
    }
    if (sql.includes('UPDATE macro_templates')) {
      return { rows: [{ id: TEMPLATE_ID, kind: 'run-review', name: 'Renamed', params: existing.params, audience: 'all', enabled: false, created_at: new Date(), updated_at: new Date(), deleted_at: null }] };
    }
    return { rows: [] };
  });
  await updateTemplate(pool, { templateId: TEMPLATE_ID, patch: { name: 'Renamed', enabled: false }, actorId: ACTOR });

  const { sql, params } = firstAuditCall(pool);
  assert.ok(sql.trim().startsWith('WITH') && /UPDATE macro_templates/.test(sql) && /INSERT INTO audit_log/.test(sql), 'UPDATE 与审计同条 CTE');
  assert.ok(/\$1::text/.test(sql), 'target = templateId');
  // 末尾三参固定：[actorId, action, details]
  assert.equal(params.at(-3), ACTOR, 'actor_id = 传入 actorId');
  assert.equal(params.at(-2), ACTIONS.ADMIN_MACRO_TEMPLATE_UPDATED, 'action 字面量正确');
  const details = JSON.parse(params.at(-1));
  assert.deepEqual(Object.keys(details).sort(), ['enabled', 'name'], '只记 name/enabled 两个改动的键（audience/params 未改 ⇒ 不出现）');
  assert.deepEqual(details.name, { from: 'T', to: 'Renamed' });
  assert.deepEqual(details.enabled, { from: true, to: false });
  assert.ok(!('params' in details) && !('audience' in details), '未改的键不进 details');
});

// ── macro_template_deleted ────────────────────────────────────────────────────
test('admin.macro_template_deleted：审计写在同事务、COMMIT 之前，target=templateId、details={kind,name}', async () => {
  const pool = new RecorderPool((sql, params) => {
    if (/FOR UPDATE/.test(sql)) return { rows: [{ id: TEMPLATE_ID, deleted_at: null, kind: 'run-review', name: 'T' }] };
    if (sql.includes('macro_assignments a WHERE a.template_id')) return { rows: [{ assignments: '0', macro_runs: '0' }] };
    if (sql.includes('information_schema.columns')) return { rows: [] };
    return { rows: [] };
  });
  await deleteTemplate(pool, { templateId: TEMPLATE_ID, actorId: ACTOR });

  const order = pool.calls.map((c) => c.sql.slice(0, 20));
  const idxAudit = pool.calls.findIndex((c) => /INSERT INTO audit_log/.test(c.sql));
  const idxCommit = pool.calls.findIndex((c) => /^\s*COMMIT\b/.test(c.sql));
  assert.ok(idxAudit >= 0, '写了审计');
  assert.ok(idxCommit >= 0, '提交了事务');
  assert.ok(idxAudit < idxCommit, `审计必须在 COMMIT 之前（顺序：${order.join(' | ')}）`);
  assert.equal(pool.calls.filter((c) => /INSERT INTO audit_log/.test(c.sql)).length, 1, '只写一条审计');
  const { params } = pool.calls[idxAudit];
  // 参数：[actorId, action, target, details]
  assert.equal(params[0], ACTOR, 'actor_id = 传入 actorId');
  assert.equal(params[1], ACTIONS.ADMIN_MACRO_TEMPLATE_DELETED, 'action 字面量正确');
  assert.equal(params[2], TEMPLATE_ID, 'target = templateId');
  assert.deepEqual(JSON.parse(params[3]), { kind: 'run-review', name: 'T' });
});

// ── 原子性：审计 INSERT 抛 ⇒ 业务函数抛、且不存在「先业务再审计」的第二条写 ──────
test('原子性：审计 INSERT 抛错 ⇒ createGitHost 抛错、业务与审计只有一条语句（不可能只提交了业务）', async () => {
  let wroteHost = false;
  const pool = new RecorderPool((sql) => {
    // 关键：审计 INSERT 失败（模拟 audit_log 写不进）。CTE 里它和业务 INSERT 是同一条语句 ⇒ 整条抛。
    if (/INSERT INTO audit_log/.test(sql)) throw new Error('audit insert boom');
    if (sql.includes('INSERT INTO git_hosts')) {
      wroteHost = true; // 若真按「先写业务再写审计」建模，业务会被单独提交一次
      return { rows: [{ id: 'h1', name: 'x', provider: 'gitea', base_url: 'https://x', admin_key: null, mode: 'per_fde_pat', enabled: true, created_at: new Date(), updated_at: new Date() }] };
    }
    return { rows: [] };
  });
  await assert.rejects(
    createGitHost(pool, { name: 'x', provider: 'gitea', base_url: 'https://x' }, { actorId: ACTOR }),
    /audit insert boom/,
  );
  // 单语句 CTE ⇒ 发给 DB 的写只有一条（同一条里既含业务 INSERT 又含审计 INSERT）。
  const writes = pool.calls.filter((c) => /INSERT INTO|UPDATE |DELETE FROM/.test(c.sql));
  assert.equal(writes.length, 1, '只发了一条写语句');
  assert.ok(/INSERT INTO git_hosts/.test(writes[0].sql) && /INSERT INTO audit_log/.test(writes[0].sql),
    '这一条同时是业务写与审计写 ⇒ 审计失败时业务写也一并回滚，不会只提交业务');
  assert.equal(wroteHost, false, '审计失败 ⇒ 业务写没有各自独立地落库（同语句）');
});

// ── changes() 纯函数口径 ──────────────────────────────────────────────────────
test('changes()：改的键给 from/to、没改的不出现、sensitive 只给 {changed:true}', async () => {
  assert.deepEqual(changes({ a: 1, b: 2, c: 3 }, { a: 9, b: 2, c: 3 }, ['a', 'b', 'c']), { a: { from: 1, to: 9 } },
    '只有变化的键进结果');
  assert.deepEqual(changes({ a: 1 }, { a: 1 }, ['a']), {}, '没改 ⇒ 空');
  assert.deepEqual(
    changes({ token: 'old', name: 'n' }, { token: 'new', name: 'n' }, ['name', 'token'], { sensitive: ['token'] }),
    { token: { changed: true } },
    'sensitive 键只记形状、不回显值',
  );
  // admin_key 从不出现在输出：调用方按 git-host 口径根本不把 admin_key 传成比较键 ⇒ 结果里没有它，值也不出现。
  const gitDiff = changes({ admin_key: 'old-k', enabled: true }, { admin_key: 'new-k', enabled: false }, ['enabled']);
  assert.ok(!('admin_key' in gitDiff) && !JSON.stringify(gitDiff).includes('old-k') && !JSON.stringify(gitDiff).includes('new-k'));
  assert.deepEqual(gitDiff, { enabled: { from: true, to: false } });
  // ── canonical（PR #989 返修）：jsonb 键序无语义 ⇒ 用 stableStringify 比较，输出存**原值** ──
  // 键序不同、值相同 ⇒ 判「没改」（旧口径 JSON.stringify 直比会假账；不传 canonical 时同形对象恒判「改了」）。
  assert.deepEqual(
    changes({ p: { a: 1, b: { c: 2, d: 3 } } }, { p: { b: { d: 3, c: 2 }, a: 1 } }, ['p'], { canonical: ['p'] }),
    {}, 'canonical 键：键序不同、值相同 ⇒ 没改，不记（假账回归位）');
  assert.ok('p' in changes({ p: { a: 1 } }, { p: { a: 1 } }, ['p']),
    '对照组：同一对值不进 canonical 则按 !== 恒判「改了」（对象身份比较）');
  const canonDiff = changes({ p: { a: 1 } }, { p: { z: { y: 1 }, a: 1 } }, ['p'], { canonical: ['p'] });
  assert.deepEqual(canonDiff, { p: { from: { a: 1 }, to: { z: { y: 1 }, a: 1 } } },
    'canonical 键真改了 ⇒ 存**原对象**而非序列化串');
  assert.equal(typeof canonDiff.p.to, 'object', 'to 是对象不是字符串');
  // stableStringify 自身口径：对象键递归排序、数组保序、null/标量原样。
  assert.equal(stableStringify({ b: 2, a: { d: 4, c: 3 } }), stableStringify({ a: { c: 3, d: 4 }, b: 2 }),
    '嵌套对象键序无关');
  assert.notEqual(stableStringify([1, 2]), stableStringify([2, 1]), '数组保序：换序即不同');
  assert.equal(stableStringify({ l: [1, { x: 1, y: 2 }, 3] }), stableStringify({ l: [1, { y: 2, x: 1 }, 3] }),
    '数组内部的对象同样被递归排序（键序无关，但元素序保留）');
  assert.equal(stableStringify(null), 'null');
  assert.equal(stableStringify(7), '7');
  assert.equal(stableStringify('s'), '"s"');
  // 登记健全性（顺带）：6 个动作已登记、ACTIONS 常量与 isKnownAction 对齐。
  assert.equal(isKnownAction(ACTIONS.ADMIN_GIT_HOST_CREATED), true);
  assert.equal(isKnownAction('admin.nope'), false);
});
