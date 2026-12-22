// issue #648 交付①（判据）：`listUsers` 每行带 `fde_name_drift:{ok, reasons[]}`，
// 让 `users.fde_name` 被改名后、5 张表里嵌着旧名的值**立刻可见**（改名不做 DB 触发器，改为可见）。
//
// 取证边界（照工单里活库实测的值形状，不自行推断）：
//   - containers.container_name = 'fde-' || users.fde_name（且 containers.fde_name 同值），user_id → users.id
//   - fde_networks.network_name = 'fde-' || users.fde_name；主键 fde_id = users.id
//   - fde_llm_bindings.key_alias = 'fde-' || users.fde_name；fde_id = users.id
//   - port_allocations.hostname LIKE users.fde_name || '-p-%'；fde_id = users.id，有 released_at
//   - fde_offboarding.fde_name = users.fde_name；fde_id = users.id
//   - usage_ledger.key_alias 是历史账 ⇒ 豁免（listUsers 根本不查它）；已释放端口同样豁免。
//
// 手法（docs/testing.md §2.1）：注入 fake pool，零真 DB。fake 的红线：
//   **只按 SQL join 回原始行**（u.fde_name 与表里存的那一列），**判定全在产品 JS**——
//   这样「把某表判据删掉 ⇒ 对应格红」这类变异能被单测直接抓死；port 分支**照 SQL 说的做**
//   （SQL 里写了 released_at IS NULL 才筛未释放行），产品删掉那半 SQL ⇒ 已释放旧名行就露出来 ⇒ 格 C 红。
import test from 'node:test';
import assert from 'node:assert/strict';

import { listUsers } from '../src/admin.js';

const A_ID = '648d0000-0000-4000-8000-0000000000a1';

/** listUsers 主查询要回的行（safeUser 只读点名列，其余 `?? null` / `=== true` 兜底）。 */
function baseRow(u) {
  return {
    id: u.id, login: u.login, display_name: u.display_name ?? u.login,
    email: u.email ?? null, role: u.role ?? 'fde', fde_name: u.fde_name ?? null,
    auth_source: u.auth_source ?? 'local', status: u.status ?? 'active',
    created_at: u.created_at ?? new Date(), last_activity_at: null, last_login_at: null,
  };
}

class DriftPool {
  /**
   * @param users [{id, login, fde_name}]
   * @param tables {containers:[{user_id,container_name}], networks:[{fde_id,network_name}],
   *   bindings:[{fde_id,key_alias}], ports:[{fde_id,hostname,released_at}],
   *   offboardings:[{fde_id,fde_name}], usageLedger:[{fde_id,key_alias}]}
   */
  constructor(users, tables = {}) {
    this.users = users;
    this.containers = tables.containers ?? [];
    this.networks = tables.networks ?? [];
    this.bindings = tables.bindings ?? [];
    this.ports = tables.ports ?? [];
    this.offboardings = tables.offboardings ?? [];
    this.usageLedger = tables.usageLedger ?? [];
    this.statements = [];
  }

  /** joined 原始行：只回 `{user_id, name(当前名), actual(表里存的那一列)}`；名字为空的用户按 SQL 的 WHERE 被滤掉。 */
  #join(rows, idKey, valueFn) {
    const byId = new Map(this.users.map((u) => [u.id, u]));
    return rows
      .map((r) => ({ u: byId.get(r[idKey]), actual: valueFn(r) }))
      .filter(({ u }) => u && u.fde_name != null)
      .map(({ u, actual }) => ({ user_id: u.id, name: u.fde_name, actual }));
  }

  async query(sql, params = []) {
    const text = String(sql);
    this.statements.push({ sql: text, params });

    // listUsers 主查询（带 ORDER BY users.created_at）——漂移体检的 join 查询没有这段 ORDER BY，不会误命中。
    // 页码式 COUNT（#1213）：total=0 时产品不再跑主查询（越界页不 GET）；fake 不认 COUNT 就会假红。
    if (/SELECT COUNT\(\*\)::int AS total/.test(text) && /FROM users/.test(text)) {
      return { rows: [{ total: this.users.length }] };
    }
    if (/FROM users/.test(text) && /ORDER BY users\.created_at/.test(text)) {
      return { rows: this.users.map(baseRow) };
    }
    if (/JOIN containers c/.test(text)) {
      // containers 有**两列**要查：`container_name`（派生名）与 `fde_name`（直接存的名）。
      // fake 按 SQL 说的做：只有 SQL 真投影了 `c.fde_name` 才回 `stored_name`
      //（评审 #951：无条件构造会让「删掉投影」这条变异测不出来）。
      const rows = this.#join(this.containers, 'user_id', (c) => c.container_name);
      if (/c\.fde_name AS stored_name/.test(text)) {
        const byId = new Map(this.users.map((u) => [u.id, u]));
        for (const row of rows) {
          const c = this.containers.find((x) => x.user_id === row.user_id);
          row.stored_name = c?.fde_name ?? byId.get(row.user_id)?.fde_name ?? null;
        }
      }
      return { rows };
    }
    if (/JOIN fde_networks n/.test(text)) {
      return { rows: this.#join(this.networks, 'fde_id', (n) => n.network_name) };
    }
    if (/JOIN fde_llm_bindings b/.test(text)) {
      return { rows: this.#join(this.bindings, 'fde_id', (b) => b.key_alias) };
    }
    if (/JOIN port_allocations p/.test(text)) {
      const withPort = /p\.port AS port/.test(text);
      // fake 按 SQL 说的做：只有 SQL 里写了 released_at IS NULL 才筛未释放行（产品删这半 ⇒ 已释放旧名露出）。
      const rows = /released_at IS NULL/.test(text)
        ? this.ports.filter((p) => p.released_at == null)
        : this.ports;
      const joined = this.#join(rows, 'fde_id', (p) => p.hostname);
      if (withPort) {
        for (const row of joined) {
          const p = rows.find((x) => x.fde_id === row.user_id);
          row.port = p?.port ?? null;
        }
      }
      return { rows: joined };
    }
    if (/JOIN fde_offboarding o/.test(text)) {
      return { rows: this.#join(this.offboardings, 'fde_id', (o) => o.fde_name) };
    }
    // usage_ledger：产品**不该**查它（历史账豁免）。真查了就带回旧名行（会进 reasons ⇒ 误报被抓）。
    if (/FROM usage_ledger/.test(text)) {
      return { rows: this.#join(this.usageLedger, 'fde_id', (l) => l.key_alias) };
    }
    return { rows: [] };
  }
}

const driftOf = (items, id) => items.find((x) => x.id === id)?.fde_name_drift;
const tablesOf = (drift) => drift.reasons.map((r) => r.table);

test('#648 格A 值全一致 ⇒ ok:true、reasons 空（反向格，防恒红）', async () => {
  const pool = new DriftPool(
    [{ id: A_ID, login: 'alice', fde_name: 'alice' }],
    {
      containers: [{ user_id: A_ID, container_name: 'fde-alice' }],
      networks: [{ fde_id: A_ID, network_name: 'fde-alice' }],
      bindings: [{ fde_id: A_ID, key_alias: 'fde-alice' }],
      ports: [{ fde_id: A_ID, hostname: 'alice-p-8001', port: 8001, released_at: null }],
    },
  );
  const { items } = await listUsers(pool);
  const drift = driftOf(items, A_ID);
  assert.ok(drift, 'listUsers 的每行必须带 fde_name_drift');
  assert.equal(drift.ok, true);
  assert.deepEqual(drift.reasons, []);
});

test('#648 格B 只改 users.fde_name（模拟改名）⇒ ok:false，且点名 containers 与 fde_networks', async () => {
  // 改名：users.fde_name 变 'alice-new'，但 containers/networks 里嵌的还是旧名 'alice'。
  const pool = new DriftPool(
    [{ id: A_ID, login: 'alice', fde_name: 'alice-new' }],
    {
      containers: [{ user_id: A_ID, container_name: 'fde-alice' }],
      networks: [{ fde_id: A_ID, network_name: 'fde-alice' }],
    },
  );
  const { items } = await listUsers(pool);
  const drift = driftOf(items, A_ID);
  assert.equal(drift.ok, false);
  const tables = tablesOf(drift);
  assert.ok(tables.includes('containers'), `reasons 必须点名 containers（实得 ${JSON.stringify(tables)}）`);
  assert.ok(tables.includes('fde_networks'), `reasons 必须点名 fde_networks（实得 ${JSON.stringify(tables)}）`);
  const c = drift.reasons.find((r) => r.table === 'containers');
  assert.equal(c.expected, 'fde-alice-new');
  assert.equal(c.actual, 'fde-alice');
});

test('#648 格C 豁免格：usage_ledger 旧名 + 已释放端口旧名 ⇒ 仍 ok:true', async () => {
  const pool = new DriftPool(
    [{ id: A_ID, login: 'alice', fde_name: 'alice' }],
    {
      // 一致的活动容器（证明这不是「整表为空才 ok:true」）。
      containers: [{ user_id: A_ID, container_name: 'fde-alice' }],
      // 历史账：key_alias 是旧名，但它绝不该被 listUsers 查询。
      usageLedger: [{ fde_id: A_ID, key_alias: 'fde-alice-old' }],
      // 已释放端口：hostname 嵌旧名，但 released_at 非空 ⇒ 豁免。
      ports: [{ fde_id: A_ID, hostname: 'alice-old-p-8001', released_at: new Date('2026-01-01') }],
    },
  );
  const { items } = await listUsers(pool);
  const drift = driftOf(items, A_ID);
  assert.equal(drift.ok, true, `历史账 / 已释放端口不得因改名标红（实得 reasons=${JSON.stringify(drift.reasons)}）`);
  assert.deepEqual(drift.reasons, []);
  // 反向护栏：确认真跑过 listUsers 且**没去查** usage_ledger（查了就等于把历史账算成漂移）。
  assert.ok(
    !pool.statements.some((s) => /FROM usage_ledger/.test(s.sql)),
    'listUsers 不该查 usage_ledger（历史账豁免）',
  );
});

test('#648 格D fde_name IS NULL ⇒ ok:true、reasons 空', async () => {
  const pool = new DriftPool([{ id: A_ID, login: 'ghost', fde_name: null }], {});
  const { items } = await listUsers(pool);
  const drift = driftOf(items, A_ID);
  assert.equal(drift.ok, true);
  assert.deepEqual(drift.reasons, []);
});

test('#648 格E containers.fde_name 留旧名、但 container_name 已对新名 ⇒ 仍要报（只查派生名会漏）', async () => {
  const pool = new DriftPool(
    [{ id: A_ID, login: 'alice', fde_name: 'alice2' }],
    { containers: [{ user_id: A_ID, container_name: 'fde-alice2', fde_name: 'alice' }] },
  );
  const { items } = await listUsers(pool);
  const drift = driftOf(items, A_ID);
  assert.equal(drift.ok, false, 'fde_name 旧值必须报出来');
  assert.ok(tablesOf(drift).includes('containers'), `必须点名 containers：${JSON.stringify(drift.reasons)}`);
  assert.ok(drift.reasons.some((r) => r.actual === 'alice' && r.expected === 'alice2'),
    `原因里要能看出「期望 alice2 / 实际 alice」：${JSON.stringify(drift.reasons)}`);
});

test('#648 格F fde_llm_bindings 的 key_alias 留旧名 ⇒ 必须报（这一条判据不许只靠 A/C 兜）', async () => {
  const pool = new DriftPool(
    [{ id: A_ID, login: 'alice', fde_name: 'alice2' }],
    { bindings: [{ fde_id: A_ID, key_alias: 'fde-alice' }] },
  );
  const { items } = await listUsers(pool);
  const drift = driftOf(items, A_ID);
  assert.equal(drift.ok, false, 'bindings 漂移必须报');
  assert.ok(tablesOf(drift).includes('fde_llm_bindings'), `必须点名 fde_llm_bindings：${JSON.stringify(drift.reasons)}`);
});

test('#648 格G 活动端口 hostname 留旧名 ⇒ 必须报；且**前缀碰撞**也要报（`alice-p` → `alice`）', async () => {
  // 评审 #951 必修：`fde_name` 允许连字符，从 `alice-p` 改名成 `alice` 后，旧 hostname
  // `alice-p-p-8001.…` 仍以新前缀 `alice-p-` 开头 ⇒ 只比前缀会漏报。
  const pool = new DriftPool(
    [{ id: A_ID, login: 'alice', fde_name: 'alice' }],
    { ports: [{ fde_id: A_ID, hostname: 'alice-p-p-8001.fde.example', port: 8001, released_at: null }] },
  );
  const { items } = await listUsers(pool);
  const drift = driftOf(items, A_ID);
  assert.equal(drift.ok, false, '前缀碰撞必须报出来');
  assert.ok(tablesOf(drift).includes('port_allocations'), `必须点名 port_allocations：${JSON.stringify(drift.reasons)}`);
});

test('#648 格H fde_offboarding.fde_name 留旧名 ⇒ 必须报', async () => {
  const pool = new DriftPool(
    [{ id: A_ID, login: 'alice', fde_name: 'alice2' }],
    { offboardings: [{ fde_id: A_ID, fde_name: 'alice' }] },
  );
  const { items } = await listUsers(pool);
  const drift = driftOf(items, A_ID);
  assert.equal(drift.ok, false, 'offboarding 漂移必须报');
  assert.ok(tablesOf(drift).includes('fde_offboarding'), `必须点名 fde_offboarding：${JSON.stringify(drift.reasons)}`);
});

test('#648 格I 活动端口 hostname 与新名一致 ⇒ 不报（反向格，防格G恒红）', async () => {
  const pool = new DriftPool(
    [{ id: A_ID, login: 'alice', fde_name: 'alice' }],
    { ports: [{ fde_id: A_ID, hostname: 'alice-p-22040.fde.example', port: 22040, released_at: null }] },
  );
  const { items } = await listUsers(pool);
  const drift = driftOf(items, A_ID);
  assert.equal(drift.ok, true, `一致的端口不该报：${JSON.stringify(drift.reasons)}`);
});

test('#648 格J 端口行**缺 port 列**时：正常 hostname 不许误报、前缀碰撞仍要报', async () => {
  // 评审 #951 复审指出的边界：缺 `port` 时
  //   ① 只比前缀 ⇒ `alice-p-p-8001.…` 漏报；
  //   ② 前缀 + 紧跟点 ⇒ 正常的 `alice-p-8001.fde.example` 误报。
  // 正解是「`-p-` 之后必须是纯数字」，两种形状都要判对。
  const okPool = new DriftPool(
    [{ id: A_ID, login: 'alice', fde_name: 'alice' }],
    { ports: [{ fde_id: A_ID, hostname: 'alice-p-8001.fde.example', released_at: null }] },
  );
  const okDrift = driftOf((await listUsers(okPool)).items, A_ID);
  assert.equal(okDrift.ok, true, `缺 port 的正常 hostname 不该报：${JSON.stringify(okDrift.reasons)}`);

  const collisionPool = new DriftPool(
    [{ id: A_ID, login: 'alice', fde_name: 'alice' }],
    { ports: [{ fde_id: A_ID, hostname: 'alice-p-p-8001.fde.example', released_at: null }] },
  );
  const collisionDrift = driftOf((await listUsers(collisionPool)).items, A_ID);
  assert.equal(collisionDrift.ok, false, '缺 port 时前缀碰撞仍必须报');
  assert.ok(tablesOf(collisionDrift).includes('port_allocations'),
    `必须点名 port_allocations：${JSON.stringify(collisionDrift.reasons)}`);
});

test('#648 格K 端口段前导零 ⇒ 同一个端口，不许误报（按数值判等，不按字符串）', async () => {
  const pool = new DriftPool(
    [{ id: A_ID, login: 'alice', fde_name: 'alice' }],
    { ports: [{ fde_id: A_ID, hostname: 'alice-p-08001.fde.example', port: 8001, released_at: null }] },
  );
  const drift = driftOf((await listUsers(pool)).items, A_ID);
  assert.equal(drift.ok, true, `前导零是同一个端口，不该报：${JSON.stringify(drift.reasons)}`);
});
