// issue #1339 / #1345 / #1324：`onboardFde` 生成/轮换容器令牌时写 api_tokens（kind='container'）。
// #1345（切片 0c contract）后旧列 containers.runner_token_hash / token_generation / rotated_at 已随迁移 0079 删除
//   ⇒ 容器令牌唯一真值就是 api_tokens：轮换 = 按 container_id 吊销旧行 + 插新行（不再“双写旧列”）。
// 判据：
//   · 新建（库里没有 containers 行）→ INSERT containers 行（身份/状态）之后，插一条 kind='container' 的 api_tokens 行；
//   · 轮换（库里有行、需重建）→ 先按 container_id 吊销旧容器令牌，再插新行；
//   · 容器令牌 name=NULL（不参与 agent_api 的重名唯一约束）；container_id = 本次容器号。
// 夹具沿用 provisioner-proxy-stale-960 的 onboardFde 全链假 pool（够跑到成功返回）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { onboardFde } from '../src/provisioner.js';

const USER_SPACE_ROOT = '/tmp/erix-1339-user-space';
const SELF_UID = process.getuid?.() ?? 1000;
const SELF_GID = process.getgid?.() ?? 1000;
const CONFIG = {
  stackId: 'default',
  userSpaceRoot: USER_SPACE_ROOT,
  userSpaceRootHost: USER_SPACE_ROOT,
  fdeUid: SELF_UID, fdeGid: SELF_GID,
  fdeImage: 'erix/fde:test',
  fdeCmd: ['-port', '4000'],
  fdeMemoryLimit: '512m',
  baseDomain: 'example.test',
  llmHost: 'llm.example.test',
  portalPublicBaseUrl: 'http://station.example.test',
  reservedSubnets: [],
};
const quietLog = () => ({ log() {}, warn() {}, error() {} });

/** 记录型假 pool：跑通 onboardFde 全链，并把 api_tokens 的两条写路径（revoke / insert）记下来。
 * 评审阻断项 2 增强：
 *   · 维一个**真实** api_tokens 存（seedApiTokens 可预置旧令牌行），供原子性/回滚断言；
 *   · connect() 支持 BEGIN 快照 / COMMIT 丢弃 / ROLLBACK 还原（能真的撤销 revoke+insert）；
 *   · failMintOnce=true 让下一条 INSERT INTO api_tokens 招错（模拟轮换中途失败 ⇒ 验证 ROLLBACK）。 */
function makePool({ dbRow = null, seedApiTokens = [], failMintOnce = false } = {}) {
  let portSeq = 22000;
  const calls = [];
  const apiTokenInserts = [];
  const apiTokenRevs = [];
  const containerWrites = [];
  let apiTokens = seedApiTokens.map((r) => ({ name: null, revoked_at: null, ...r }));
  let seq = 0;
  let mintShouldFail = failMintOnce;
  let snapshot = null; // 事务撤销快照（BEGIN 拍、COMMIT 丢、ROLLBACK 还原）。
  const query = async (text, params = []) => {
    const s = String(text).replace(/\s+/g, ' ').trim();
    calls.push(s);
    const head = s.split(' ')[0].toUpperCase();
    if (head === 'BEGIN') { snapshot = apiTokens.map((r) => ({ ...r })); return { rows: [] }; }
    if (head === 'COMMIT') { snapshot = null; return { rows: [] }; }
    if (head === 'ROLLBACK') { if (snapshot) apiTokens = snapshot.map((r) => ({ ...r })); snapshot = null; return { rows: [] }; }
    if (s.includes('FROM users WHERE fde_name')) {
      return { rows: [{ id: 'u-alice', fde_name: 'alice', login: 'alice', status: 'active' }] };
    }
    if (s.startsWith('SELECT id, fde_name, status')) return { rows: [] };
    // onboardFde 的 dbRow 探测：`SELECT id, revoked_at, (子查询) AS active_token_hash FROM containers WHERE user_id = $1`
    if (s.includes('FROM containers WHERE user_id')) return { rows: dbRow ? [{ ...dbRow }] : [] };
    if (s.includes("FROM fde_networks WHERE fde_id = $1 AND state IN ('allocated', 'active')")) return { rows: [] };
    if (s.startsWith('SELECT subnet FROM fde_networks')) return { rows: [] };
    if (s.startsWith('SELECT fde_id FROM fde_networks')) return { rows: [] };
    if (s.startsWith('UPDATE fde_networks')) return { rows: [] };
    if (s.startsWith('INSERT INTO fde_networks')) {
      const [fdeId, networkName, subnet, prefixLen, gateway, poolName] = params;
      return { rows: [{ fde_id: fdeId, network_name: networkName, subnet, prefix_len: prefixLen, gateway, pool: poolName, state: 'allocated', revision: 0, released_at: null }] };
    }
    // containers 行写入（身份/状态；令牌真值另在 api_tokens）：INSERT ... RETURNING id / UPDATE ...
    if (s.startsWith('INSERT INTO containers')) {
      containerWrites.push({ kind: 'insert', s });
      return { rows: [{ id: 'ctr-alice' }] };
    }
    if (s.startsWith('UPDATE containers SET')) {
      containerWrites.push({ kind: 'update', s });
      return { rows: [] };
    }
    // ensureContainerToken 的存在探测（#1339 评审阻断项 2）：kind='container' AND container_id=$1 AND token_hash=$2。
    if (s.includes('FROM api_tokens') && s.includes('container_id = $1') && s.includes('token_hash = $2')) {
      const rows = apiTokens
        .filter((x) => x.kind === 'container' && x.container_id === params[0] && x.token_hash === params[1] && x.revoked_at === null)
        .map((x) => ({ id: x.id }));
      return { rows, rowCount: rows.length };
    }
    // 双写的两条 api_tokens 语句：
    //   吊销旧容器令牌（revokeContainerTokens：按 container_id）——真实作用于存。
    if (s.includes('UPDATE api_tokens SET revoked_at') && s.includes('container_id = $1')) {
      apiTokenRevs.push({ containerId: params[0], s });
      let n = 0; const now = new Date();
      for (const t of apiTokens) if (t.kind === 'container' && t.container_id === params[0] && t.revoked_at === null) { t.revoked_at = now; n++; }
      return { rows: [], rowCount: n };
    }
    //   插一条新容器令牌（mintToken kind='container'）——真实落存；failMintOnce 时招错。
    if (s.includes('INSERT INTO api_tokens')) {
      const [userId, name, tokenHash, kind, containerId] = params;
      apiTokenInserts.push({ userId, name, tokenHash, kind, containerId, s });
      if (mintShouldFail) { mintShouldFail = false; throw new Error('fake: mint INSERT 失败（模拟轮换中途出错）'); }
      const id = `at-${++seq}`;
      apiTokens.push({ id, user_id: userId, name, token_hash: tokenHash, kind, container_id: containerId ?? null, revoked_at: null });
      return { rows: [{ id, name, scopes: [], created_at: new Date() }] };
    }
    if (s.startsWith('INSERT INTO materialize_revisions')) return { rows: [{ revision: 1 }] };
    if (s.startsWith('INSERT INTO route_revisions')) return { rows: [{ revision: 1 }] };
    if (s.startsWith('SELECT DISTINCT port FROM port_allocations')) return { rows: [] };
    if (s.startsWith('INSERT INTO port_allocations')) return { rows: [{ id: `pa-${++portSeq}`, port: portSeq }] };
    return { rows: [] };
  };
  const client = { query, release() {} };
  return {
    pool: { query, connect: async () => client, end: async () => {} },
    calls, apiTokenInserts, apiTokenRevs, containerWrites,
    get apiTokens() { return apiTokens; },
  };
}

function makeDocker() {
  return {
    async listNetworks() { return { status: 200, data: [] }; },
    async inspectContainer() { return { status: 404, data: null }; }, // 无既有容器 ⇒ 走轮换/新建
    async createContainer() { return { status: 201, data: { Id: 'ctr-alice' } }; },
    async startContainer() { return { status: 204 }; },
    async stopContainer() { return { status: 404 }; },
    async removeContainer() { return { status: 404 }; },
    async inspectNetwork() { return { status: 404, data: null }; },
    async createNetwork() { return { status: 201, data: { Id: 'net-alice' } }; },
    async removeNetwork() { return { status: 204 }; },
  };
}

test('onboardFde 新建：containers INSERT 之后写一条 kind=container 的 api_tokens（name=NULL、container_id=容器号）', async () => {
  const f = makePool({ dbRow: null }); // 库里没有 containers 行 ⇒ INSERT ... RETURNING id
  await onboardFde(f.pool, CONFIG, { fdeName: 'alice', docker: makeDocker(), log: quietLog() });

  assert.equal(f.containerWrites.some((w) => w.kind === 'insert'), true, 'containers INSERT 必须仍写（行身份/状态；令牌真值在 api_tokens）');
  assert.equal(f.apiTokenInserts.length, 1, '应恰插入一条 api_tokens 容器令牌');
  const ins = f.apiTokenInserts[0];
  assert.equal(ins.kind, 'container', 'kind 必须是 container');
  assert.equal(ins.name, null, '容器令牌 name 必须 NULL（不参与 agent_api 重名唯一）');
  assert.equal(ins.containerId, 'ctr-alice', 'container_id = 本次 RETURNING 的容器号');
  assert.equal(ins.userId, 'u-alice', 'user_id 归容器属主');
  // 新建前也要先吊销（幂等：此时通常 0 行），顺序 = 先 revoke 再 insert。
  assert.ok(f.calls.indexOf(f.calls.find((c) => c.includes('UPDATE api_tokens SET revoked_at') && c.includes('container_id = $1')))
    < f.calls.indexOf(f.calls.find((c) => c.includes('INSERT INTO api_tokens'))),
  '双写顺序：先吊销旧容器令牌，再插新行');
});

test('onboardFde 轮换：库里有行需重建 → 先按 container_id 吊销旧容器令牌，再插 kind=container 新行', async () => {
  // dbRow 存在但容器 env 对不上（inspect 404）⇒ 走轮换 UPDATE containers 分支。
  const f = makePool({ dbRow: { id: 'c-old', active_token_hash: 'stale-hash', revoked_at: null } });
  await onboardFde(f.pool, CONFIG, { fdeName: 'alice', docker: makeDocker(), log: quietLog() });

  assert.equal(f.containerWrites.some((w) => w.kind === 'update'), true, '轮换必须写 containers UPDATE（置 status/revoked_at/image；#1345 后不再写旧列）');
  assert.equal(f.apiTokenRevs.length, 1, '轮换应先吊销旧容器令牌');
  assert.equal(f.apiTokenRevs[0].containerId, 'c-old', '吊销按 dbRow 的 container_id');
  assert.equal(f.apiTokenInserts.length, 1, '轮换后应插一条新容器令牌');
  assert.equal(f.apiTokenInserts[0].kind, 'container');
  assert.equal(f.apiTokenInserts[0].containerId, 'c-old', '新行挂同一 container_id');
  // 顺序：revoke 在 insert 之前。
  const revokeIdx = f.calls.findIndex((c) => c.includes('UPDATE api_tokens SET revoked_at') && c.includes('container_id = $1'));
  const insertIdx = f.calls.findIndex((c) => c.includes('INSERT INTO api_tokens'));
  assert.ok(revokeIdx >= 0 && insertIdx >= 0 && revokeIdx < insertIdx, '先吊销再插新行');
});

// 事务窗口定位：拿紧邻 revoke 之前的 BEGIN、紧邻 insert 之后的 COMMIT（避开 allocateNetwork 自己的 BEGIN/COMMIT）。
function txWindow(calls, revokeIdx, insertIdx) {
  let begin = -1;
  for (let i = 0; i < revokeIdx; i++) if (calls[i] === 'BEGIN') begin = i;
  let commit = -1;
  for (let i = insertIdx; i < calls.length; i++) if (calls[i] === 'COMMIT') { commit = i; break; }
  return { begin, commit };
}

test('#1339 阻断项2：轮换在一个事务内完成——旧令牌立即失效、新行已插、且 BEGIN…COMMIT 包裹', async () => {
  const f = makePool({
    dbRow: { id: 'c-old', active_token_hash: 'stale-hash', revoked_at: null },
    seedApiTokens: [{ id: 'at-old', user_id: 'u-alice', token_hash: 'old-container-hash', kind: 'container', container_id: 'c-old' }],
  });
  await onboardFde(f.pool, CONFIG, { fdeName: 'alice', docker: makeDocker(), log: quietLog() });

  const revokeIdx = f.calls.findIndex((c) => c.includes('UPDATE api_tokens SET revoked_at') && c.includes('container_id = $1'));
  const insertIdx = f.calls.findIndex((c) => c.includes('INSERT INTO api_tokens'));
  const { begin, commit } = txWindow(f.calls, revokeIdx, insertIdx);
  assert.ok(begin >= 0, '写 containers + revoke + insert 必须包在 BEGIN 事务内');
  assert.ok(commit > insertIdx, '事务必须 COMMIT');
  assert.ok(begin < revokeIdx && revokeIdx < insertIdx && insertIdx < commit, 'revoke+insert 落在同一事务窗口内（旧行与新行同事务可见）');

  // 旧令牌已吊销 + 新行活跃 ⇒ 轮换后旧令牌立即失效。
  const old = f.apiTokens.find((t) => t.token_hash === 'old-container-hash');
  assert.ok(old && old.revoked_at !== null, '旧容器令牌必须被吊销（轮换后旧令牌立即失效）');
  const fresh = f.apiTokens.filter((t) => t.kind === 'container' && t.container_id === 'c-old' && t.revoked_at === null);
  assert.equal(fresh.length, 1, '恰有一条新的活跃容器令牌');
  assert.notEqual(fresh[0].token_hash, 'old-container-hash', '新行是当前 token、不是旧行复活');
});

test('#1339 阻断项2：轮换中途 mint 失败 ⇒ ROLLBACK，旧令牌仍有效、不留半写', async () => {
  const f = makePool({
    dbRow: { id: 'c-old', active_token_hash: 'stale-hash', revoked_at: null },
    seedApiTokens: [{ id: 'at-old', user_id: 'u-alice', token_hash: 'old-container-hash', kind: 'container', container_id: 'c-old' }],
    failMintOnce: true,
  });
  await assert.rejects(
    () => onboardFde(f.pool, CONFIG, { fdeName: 'alice', docker: makeDocker(), log: quietLog() }),
  );
  // ROLLBACK 后：旧令牌的吊销被撤销（仍有效）、且不留下未配对的半写新行。
  const old = f.apiTokens.find((t) => t.token_hash === 'old-container-hash');
  assert.ok(old, '旧令牌行仍在（吊销未删行）');
  assert.equal(old.revoked_at ?? null, null, 'ROLLBACK 后旧令牌仍有效（吊销被撤销）');
  assert.equal(
    f.apiTokens.filter((t) => t.kind === 'container' && t.container_id === 'c-old' && t.revoked_at === null).length,
    1, '只剩旧这一条活跃令牌，没有半写的新行',
  );
});

test('#1339 复审阻断项：runInTx 的 pool.connect 报错必须原样抛出、绝不退化成非事务写', async () => {
  const f = makePool({ dbRow: { id: 'c-old', active_token_hash: 'stale-hash', revoked_at: null } });
  // 前两次 connect 属 withFdeLock 与 IPAM allocateNetwork（正常放行），第 3 次起是 runInTx 的 connect：
  // 让它报错（池耗尽 / DB 不可达）。若 runInTx 吞错退化，就会继续用 pool.query 写 containers + 插
  // api_tokens ⇒ 下面的 0 断言变红（用例有判别力）。
  const realConnect = f.pool.connect;
  let connects = 0;
  f.pool.connect = async () => {
    connects += 1;
    if (connects >= 3) throw new Error('connect 失败（模拟池耗尽）');
    return realConnect();
  };
  await assert.rejects(
    () => onboardFde(f.pool, CONFIG, { fdeName: 'alice', docker: makeDocker(), log: quietLog() }),
    /connect 失败/,
  );
  assert.ok(connects >= 3, '失败发生在 runInTx 的 connect（前两次 withFdeLock/IPAM 已通过）');
  assert.ok(f.calls.includes('BEGIN'), '前序 IPAM 事务已执行 ⇒ 不是更早的 connect 失败');
  assert.equal(f.containerWrites.length, 0, 'connect 失败时不得写 containers（不退化执行）');
  assert.equal(f.apiTokenInserts.length, 0, 'connect 失败时不得插 api_tokens');
});
