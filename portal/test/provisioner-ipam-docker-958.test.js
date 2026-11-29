// issue #958 测试：IPAM 分配必须把 **docker 实际在用的段**算进去（A），
// 以及 403 overlap 当成可重试的分配冲突、**只重试一次**（B）。
//
// 判据（工单第「判据」一节，逐条对应下面的格子）：
//   格A：docker 在用但库里没有的段 ⇒ 分配结果不得是那个段；
//   格B（反向格）：docker 里空 ⇒ 分配结果仍是池内第一块（防「为了跳过而跳过」）；
//   格C：listNetworks 抛错 ⇒ 开户照常继续（退回 config.reservedSubnets），只多一条 warn；
//   格D：第一次 createNetwork 回 403 overlap、第二次 201 ⇒ 最终成功且**两次段不同**；
//   格E：两次都 403 overlap ⇒ 抛错，且 createNetwork **只被调 2 次**（证明只重试一次）；
//   格F/G：#958 两个 helper 自己的形状（IPv6/空值过滤、黑名单 FIFO 上限）。
//
// 全部用注入的假 docker：本工具面不许真的在宿主上建/删网络。
import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'path';
import {
  onboardFde,
  dockerInUseSubnets,
  noteSubnetOverlap,
  listSubnetOverlapBlacklist,
  resetSubnetOverlapBlacklist,
} from '../src/provisioner.js';

const USER_SPACE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'station-958-users-'));
after(() => fs.rmSync(USER_SPACE_ROOT, { recursive: true, force: true }));

const SELF_UID = process.getuid?.() ?? 1000;
const SELF_GID = process.getgid?.() ?? 1000;

/** docker 真的这么回（本机实测复现过的原文）。 */
const OVERLAP_MESSAGE = 'invalid pool request: Pool overlaps with other one on this address space';
const OVERLAP_403 = { status: 403, data: { message: OVERLAP_MESSAGE } };
const CREATED_201 = { status: 201, data: { Id: 'net-created' } };

/** 默认池（10.200.0.0/16 里的 /29）的头两块，格子们按字面量对照。 */
const POOL_FIRST = '10.200.0.0/29';
const POOL_SECOND = '10.200.0.8/29';
const POOL_THIRD = '10.200.0.16/29';

/** 假 docker 的一个网络：`dockerNet(name, ...subnets)` ⇒ IPAM.Config 每条一个 Subnet。 */
function dockerNet(name, ...subnets) {
  return {
    Name: name,
    Labels: { 'station.managed': 'false' }, // 别的栈/手工建的：正是库里看不见的那批
    IPAM: { Config: subnets.map((s) => (s === null ? {} : { Subnet: s, Gateway: null })) },
  };
}

// ---------------------------------------------------------------------------
// 假 pool：够跑通 onboardFde 全链（withFdeLock → users → IPAM → containers →
// 预览域名 → 审计），fde_networks 是**内存表**，分配结果可查（判据都看它）
// ---------------------------------------------------------------------------
function makeFakePool({ dbNetworks = [], dbContainers = [] } = {}) {
  const fdeNetworks = dbNetworks.map((r) => ({ ...r }));
  // 既有容器行（评审必修的格G 要「旧容器在、token 一致」这个现场）
  const containers = dbContainers.map((r) => ({ ...r }));
  const routeOutbox = [];
  const auditEntries = [];
  let portSeq = 0;

  async function query(sql, params = []) {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (s.includes('INSERT INTO audit_log')) {
      auditEntries.push({
        action: s.match(/'([a-z_]+\.[a-z_]+)'/)?.[1],
        target: params[0],
        details: JSON.parse(params[1]),
      });
      return { rows: [] };
    }
    if (s.includes('FROM users WHERE fde_name')) {
      return { rows: [{ id: 'u-alice', fde_name: 'alice', login: 'alice', status: 'active' }] };
    }
    // --- IPAM（ipam.js 的四条查询 + 两条写路径）---
    if (s.includes("FROM fde_networks WHERE fde_id = $1 AND state IN ('allocated', 'active')")) {
      const r = fdeNetworks.find((x) => x.fde_id === params[0] && (x.state === 'allocated' || x.state === 'active'));
      return { rows: r ? [{ ...r }] : [] };
    }
    if (s.startsWith('SELECT subnet FROM fde_networks')) {
      return { rows: fdeNetworks.map((x) => ({ subnet: x.subnet })) };
    }
    if (s.startsWith('SELECT fde_id FROM fde_networks')) {
      const r = fdeNetworks.find((x) => x.fde_id === params[0] && x.state === 'released');
      return { rows: r ? [{ fde_id: r.fde_id }] : [] };
    }
    if (s.startsWith('UPDATE fde_networks')) {
      const releasedOnly = s.includes("WHERE fde_id = $1 AND state = 'released'");
      const [fdeId, networkName, subnet, prefixLen, gateway, poolName] = params;
      const r = fdeNetworks.find((x) => x.fde_id === fdeId
        && (releasedOnly ? x.state === 'released' : x.state !== 'released'));
      if (!r) return { rows: [] };
      Object.assign(r, {
        network_name: networkName, subnet, prefix_len: prefixLen, gateway,
        pool: poolName, state: 'allocated', revision: (r.revision ?? 0) + 1, released_at: null,
      });
      return { rows: [{ ...r }] };
    }
    if (s.startsWith('INSERT INTO fde_networks')) {
      const [fdeId, networkName, subnet, prefixLen, gateway, poolName] = params;
      const r = {
        fde_id: fdeId, network_name: networkName, subnet, prefix_len: prefixLen, gateway,
        pool: poolName, state: 'allocated', revision: 0, released_at: null,
      };
      fdeNetworks.push(r);
      return { rows: [{ ...r }] };
    }
    // --- containers：没有既有行 ⇒ 走重建路径 ---
    if (s.includes('FROM containers WHERE user_id')) return { rows: containers.map((c) => ({ ...c })) };
    if (s.includes('UPDATE containers SET')) return { rows: [] };
    if (s.startsWith('INSERT INTO containers')) return { rows: [{ id: 'c-alice' }] };
    // --- route / materialize outbox（bumpRouteRevision 与 bumpMaterializeRevision 都要拿回 revision）---
    if (s.startsWith('INSERT INTO route_revisions')) return { rows: [{ revision: 1 }] };
    if (s.startsWith('INSERT INTO route_outbox')) {
      // 记下路由派生行：换段之后 Traefik 的 backend 必须指向新网段
      routeOutbox.push({ op: params[2], payload: JSON.parse(params[4]) });
      return { rows: [] };
    }
    if (s.startsWith('INSERT INTO materialize_revisions')) return { rows: [{ revision: 1 }] };
    // --- 预览域名号池（#240/#246）：空池 ⇒ 头一块 ---
    if (s.startsWith('SELECT DISTINCT port FROM port_allocations')) return { rows: [] };
    if (s.startsWith('INSERT INTO port_allocations')) return { rows: [{ id: `pa-${++portSeq}`, port: params[2] }] };
    return { rows: [] };
  }

  const client = { query, release() {} };
  return {
    fdeNetworks,
    containers,
    routeOutbox,
    auditEntries,
    pool: { query, connect: async () => client, end: async () => {} },
  };
}

/**
 * 假 docker。`createNetworkResponses` 按调用次序给回包（用完即回落 201），
 * `listNetworks*` 三档：正常回全部网络 / 非 200 / 直接抛错。
 */
function makeFakeDocker({
  networks = [], listNetworksThrows = false, listNetworksStatus = 200, createNetworkResponses = [],
} = {}) {
  const calls = { listNetworks: 0, createNetwork: [], removeNetwork: [], createContainer: 0 };
  return {
    calls,
    async listNetworks() {
      calls.listNetworks += 1;
      if (listNetworksThrows) throw new Error('docker daemon unreachable');
      return { status: listNetworksStatus, data: networks };
    },
    async inspectContainer() { return { status: 404, data: null }; },
    async createContainer() { calls.createContainer += 1; return { status: 201, data: { Id: 'ctr-alice' } }; },
    async startContainer() { return { status: 204 }; },
    async stopContainer() { return { status: 404 }; },
    async removeContainer() { return { status: 404 }; },
    async inspectNetwork() { return { status: 404, data: null }; },
    async createNetwork(body) {
      calls.createNetwork.push(body);
      return createNetworkResponses[calls.createNetwork.length - 1] ?? CREATED_201;
    },
    async removeNetwork(name) { calls.removeNetwork.push(name); return { status: 204 }; },
  };
}

function makeLog() {
  const lines = { log: [], warn: [], error: [] };
  return {
    lines,
    log: (m) => lines.log.push(String(m)),
    warn: (m) => lines.warn.push(String(m)),
    error: (m) => lines.error.push(String(m)),
  };
}

const CONFIG = {
  stackId: 'default',
  userSpaceRoot: USER_SPACE_ROOT,
  userSpaceRootHost: USER_SPACE_ROOT,
  fdeUid: SELF_UID,
  fdeGid: SELF_GID,
  fdeImage: 'erix/fde:test',
  fdeCmd: ['-port', '4000'],
  fdeMemoryLimit: '512m',
  baseDomain: 'example.test',
  llmHost: 'llm.example.test',
  portalPublicBaseUrl: 'http://station.example.test',
  reservedSubnets: [],
};

/** createNetwork body 里的段（buildNetworkConfig 的形状：IPAM.Config[0].Subnet）。 */
function requestedSubnet(body) {
  return body?.IPAM?.Config?.[0]?.Subnet ?? null;
}

// 黑名单是**模块级**状态（#958 B 故意如此）⇒ 每格先清空，否则格子之间串味。
beforeEach(() => resetSubnetOverlapBlacklist());

// ---------------------------------------------------------------------------
// 格A：docker 在用、库里没有的段 ⇒ 分配必须避开
// ---------------------------------------------------------------------------
test('#958-A: docker 在用而库里没有的段 ⇒ 分配结果不得是它（onboardFde 全链）', async () => {
  const f = makeFakePool(); // 库里一条 fde_networks 都没有
  const docker = makeFakeDocker({
    networks: [
      dockerNet('other-stack-frontnet', POOL_FIRST), // ← 别的平台栈占的段，DB 不知情
      dockerNet('bridge', '172.17.0.0/16'),          // 与 FDE 池无关，纯噪声
    ],
  });
  const log = makeLog();

  const out = await onboardFde(f.pool, CONFIG, { fdeName: 'alice', docker, log });

  assert.notEqual(out.subnet, POOL_FIRST, `分到了 docker 已经在用的段 ${POOL_FIRST} ⇒ docker 会回 403 overlap`);
  assert.equal(out.subnet, POOL_SECOND, '避开之后应是池内下一块空闲段');
  assert.equal(docker.calls.createNetwork.length, 1);
  assert.equal(requestedSubnet(docker.calls.createNetwork[0]), POOL_SECOND, '建网用的必须是换过的那一段');
  assert.deepEqual(listSubnetOverlapBlacklist(), [], '本格没有 overlap，黑名单应当是空的');
  assert.deepEqual(log.lines.warn, [], 'docker 可用时不该出现降级 warn');
});

// ---------------------------------------------------------------------------
// 格B（反向格）：docker 里空 ⇒ 与今天一致，仍拿池内第一块
// ---------------------------------------------------------------------------
test('#958-B（反向格）: docker 没有任何网络 ⇒ 仍分配池内第一块（防「为了跳过而跳过」）', async () => {
  const f = makeFakePool();
  const docker = makeFakeDocker({ networks: [] });
  const log = makeLog();

  const out = await onboardFde(f.pool, CONFIG, { fdeName: 'alice', docker, log });

  assert.equal(out.subnet, POOL_FIRST);
  assert.equal(requestedSubnet(docker.calls.createNetwork[0]), POOL_FIRST);
  assert.deepEqual(log.lines.warn, [], '空数组不是失败，不该 warn');
});

// ---------------------------------------------------------------------------
// 格C：listNetworks 抛错 ⇒ 开户照常，只用 config.reservedSubnets，只多一条 warn
// ---------------------------------------------------------------------------
test('#958-C: listNetworks 抛错 ⇒ 开户照常继续（退回 config.reservedSubnets）+ 恰好一条 warn', async () => {
  const f = makeFakePool();
  const docker = makeFakeDocker({ networks: [dockerNet('whatever', POOL_SECOND)], listNetworksThrows: true });
  const log = makeLog();
  // 配置保留段占掉第一块：结果落在第二块 ⇒ 证明「降级后仍按 config.reservedSubnets 分配」，
  // 而第二块正是 docker（如果读得到）会报的段 ⇒ 也同时证明这里**没有**偷用 docker 的现场。
  const config = { ...CONFIG, reservedSubnets: [POOL_FIRST] };

  const out = await onboardFde(f.pool, config, { fdeName: 'alice', docker, log });

  assert.equal(out.subnet, POOL_SECOND, '降级为只用 config.reservedSubnets：第一块被配置占掉 ⇒ 取第二块');
  assert.equal(docker.calls.createContainer, 1, '开户必须照常把容器建起来（docker 读不到 ≠ 开户失败）');
  assert.equal(log.lines.warn.length, 1, `只许多一条 warn，实际：${JSON.stringify(log.lines.warn)}`);
  assert.match(log.lines.warn[0], /listNetworks/);
});

test('#958-C2: listNetworks 非 200 ⇒ 同样降级（不抛、不挂开户）', async () => {
  const f = makeFakePool();
  const docker = makeFakeDocker({ networks: [dockerNet('whatever', POOL_FIRST)], listNetworksStatus: 500 });
  const log = makeLog();

  const out = await onboardFde(f.pool, CONFIG, { fdeName: 'alice', docker, log });

  assert.equal(out.subnet, POOL_FIRST, '读不到现场 ⇒ 与今天一致，退回池内第一块');
  assert.equal(log.lines.warn.length, 1);
  assert.match(log.lines.warn[0], /HTTP 500/);
});

// ---------------------------------------------------------------------------
// 格D：第一次 403 overlap、第二次 201 ⇒ 成功，且两次用的段不同
// ---------------------------------------------------------------------------
test('#958-D: 第一次 createNetwork 回 403 overlap、第二次 201 ⇒ 换段重试一次后成功', async () => {
  const f = makeFakePool();
  const docker = makeFakeDocker({
    networks: [],                       // 现场读不到这个坑（并发窗口）：靠 overlap 重试兜
    createNetworkResponses: [OVERLAP_403, CREATED_201],
  });
  const log = makeLog();

  const out = await onboardFde(f.pool, CONFIG, { fdeName: 'alice', docker, log });

  assert.equal(docker.calls.createNetwork.length, 2, '应当正好重试一次');
  const [first, second] = docker.calls.createNetwork.map(requestedSubnet);
  assert.equal(first, POOL_FIRST);
  assert.equal(second, POOL_SECOND, '第二次必须换段（同一块段再建一次只会再撞一次 403）');
  assert.equal(out.subnet, POOL_SECOND, '回报与库里写的都必须是**真正建成了**的那一段');
  assert.equal(f.fdeNetworks.length, 1, '换段是改写同一行（fde_id 是主键），不许多出一行');
  assert.equal(f.fdeNetworks[0].subnet, POOL_SECOND, 'DB 必须与 docker 实际建成的一致');
  assert.deepEqual(listSubnetOverlapBlacklist(), [POOL_FIRST], '撞过的段进了进程内黑名单');
  // 失败那一轮照样落审计（#953 的口径：建网失败要有痕迹，且记下撞的是哪一段）
  assert.equal(f.auditEntries.length, 1);
  assert.equal(f.auditEntries[0].action, 'fde.network_create_failed');
  assert.equal(f.auditEntries[0].details.subnet, POOL_FIRST);
  assert.equal(f.auditEntries[0].details.status, 403);
});

// ---------------------------------------------------------------------------
// 格E：两次都 403 overlap ⇒ 抛错，且 createNetwork 只被调 2 次（只重试一次）
// ---------------------------------------------------------------------------
test('#958-E: 两次都 403 overlap ⇒ 抛出且 createNetwork 恰好 2 次（不许无限重试）', async () => {
  const f = makeFakePool();
  const docker = makeFakeDocker({
    networks: [],
    createNetworkResponses: [OVERLAP_403, OVERLAP_403, OVERLAP_403, OVERLAP_403, OVERLAP_403],
  });
  const log = makeLog();

  let err;
  try {
    await onboardFde(f.pool, CONFIG, { fdeName: 'alice', docker, log });
  } catch (e) { err = e; }

  assert.ok(err, '必须抛出');
  assert.equal(err.code, 'ipam_subnet_overlap');
  assert.equal(err.status, 403);
  assert.match(err.docker_message, /overlap/i);
  assert.equal(docker.calls.createNetwork.length, 2, `只重试一次 ⇒ createNetwork 应当恰好 2 次，实际 ${docker.calls.createNetwork.length}`);
  assert.equal(docker.calls.createContainer, 0, '网络没建成就不该建容器');
  assert.deepEqual(docker.calls.removeNetwork, ['fde-alice', 'fde-alice'], '每次失败都照 #953 回滚刚建的网络');
  assert.equal(f.auditEntries.length, 2, '两轮失败各一条审计');
  assert.deepEqual(listSubnetOverlapBlacklist(), [POOL_FIRST], '只拉黑第一轮那段（第二轮的段在它之后进队）');
});

// ---------------------------------------------------------------------------
// 格F：dockerInUseSubnets 的形状与降级（单元级）
// ---------------------------------------------------------------------------
test('#958-F: dockerInUseSubnets 取全部网络的 IPAM.Config[].Subnet，丢掉空值与非 IPv4 段', async () => {
  const log = makeLog();
  const docker = makeFakeDocker({
    networks: [
      dockerNet('multi', POOL_FIRST, POOL_SECOND), // 一个网络多条 IPAM.Config
      dockerNet('host-or-none'),                    // IPAM.Config 缺失/为空
      { Name: 'broken', IPAM: {} },                 // 整个 IPAM 缺失
      dockerNet('v6', 'fd00::/64'),                 // parseCidr 只认 IPv4 ⇒ 必须丢掉，否则分配当场抛
      dockerNet('empty', '', null, '   ', 'not-a-cidr'),
      dockerNet('trimmed', `  ${POOL_THIRD}  `),
    ],
  });

  assert.deepEqual(await dockerInUseSubnets(docker, { log }),
    [POOL_FIRST, POOL_SECOND, POOL_THIRD]);
  assert.deepEqual(log.lines.warn, [], '正常返回不该 warn');
});

test('#958-F2: dockerInUseSubnets 自身对抛错/非 200 的降级（空数组 + 一行 warn）', async () => {
  const a = makeLog();
  assert.deepEqual(await dockerInUseSubnets({ async listNetworks() { throw new Error('socket hang up'); } }, { log: a }), []);
  assert.equal(a.lines.warn.length, 1);
  assert.match(a.lines.warn[0], /socket hang up/);

  const b = makeLog();
  assert.deepEqual(await dockerInUseSubnets({ async listNetworks() { return { status: 404, data: null }; } }, { log: b }), []);
  assert.match(b.lines.warn[0], /HTTP 404/);

  const c = makeLog();
  assert.deepEqual(await dockerInUseSubnets({ async listNetworks() { return { status: 200, data: [] }; } }, { log: c }), []);
  assert.deepEqual(c.lines.warn, [], '空网络表是正常事实，不是故障');
});

// ---------------------------------------------------------------------------
// 格G：黑名单的 FIFO 容量上限
// ---------------------------------------------------------------------------
test('#958-G: overlap 黑名单容量上限 64，超限挤掉最早进来的（重复上报重新排队）', () => {
  const N = 64;
  const subnetAt = (i) => `10.200.${Math.floor(i / 32)}.${(i % 32) * 8}/29`;

  for (let i = 0; i < N; i++) noteSubnetOverlap(subnetAt(i));
  assert.deepEqual(listSubnetOverlapBlacklist(), Array.from({ length: N }, (_, i) => subnetAt(i)));

  noteSubnetOverlap(subnetAt(N)); // 挤掉最早那条
  const after1 = listSubnetOverlapBlacklist();
  assert.equal(after1.length, N, '容量上限不许被突破');
  assert.equal(after1[0], subnetAt(1), 'FIFO：最早进来的那条被挤掉');
  assert.equal(after1[N - 1], subnetAt(N));

  noteSubnetOverlap(subnetAt(1)); // 重复上报 ⇒ 重新排队到队尾，不重复、不超容量
  const after2 = listSubnetOverlapBlacklist();
  assert.equal(after2.length, N);
  assert.equal(new Set(after2).size, N, '同一个段不许出现两次');
  assert.equal(after2[N - 1], subnetAt(1));

  resetSubnetOverlapBlacklist();
  assert.deepEqual(listSubnetOverlapBlacklist(), []);
});

// ---------------------------------------------------------------------------
// 格G（评审 `cp-2611300413-cmr95t` 必修）：**换段之后旧容器必须重建**
// 复用条件是「DB 行 + 容器 env token 一致」，它不校验容器的网络配置；换段会把
// `fde_networks` 那行改成新 subnet ⇒ 若沿用旧容器，就是「新网段 + 旧容器」还报成功。
// ---------------------------------------------------------------------------
test('#958-G: 旧容器在、token 一致、但换段重试成功 ⇒ 旧容器必须被删除重建', async () => {
  const TOKEN = 'tok-reuse-958g';
  const { hashToken } = await import('../src/auth.js');
  // 造「已开户」的现场：DB 行 + 容器 env 里同一个 token（复用路径的必要条件）
  const f = makeFakePool({
    dbContainers: [{
      id: 'ctr-old', user_id: 'u-alice', fde_name: 'alice', container_name: 'fde-alice',
      runner_token_hash: hashToken(TOKEN), token_generation: 1, status: 'running', revoked_at: null,
    }],
    dbNetworks: [{
      fde_id: 'u-alice', network_name: 'fde-alice', subnet: POOL_FIRST, prefix_len: 29,
      gateway: '10.200.0.1', pool: 'default', state: 'allocated', revision: 1,
    }],
  });

  const removed = [];
  const docker = makeFakeDocker({
    networks: [],
    createNetworkResponses: [OVERLAP_403, CREATED_201],
  });
  // 旧容器存在 + env token 一致 ⇒ 旧代码会 `needRecreate=false` 直接复用
  // 假 docker 必须**自洽**：容器被删掉之后 `inspectContainer` 就该回 404，
  // 否则 `ensureFdeContainer` 会以为容器还在、直接复用（那样这一格测的就不是重建）。
  let containerExists = true;
  docker.inspectContainer = async () => (containerExists
    ? {
      status: 200,
      data: {
        Id: 'ctr-old',
        Config: { Env: [`ERIX_STATION_TOKEN=${TOKEN}`, 'ERIX_FDE_NAME=alice'] },
        NetworkSettings: { Networks: { 'fde-alice': {} } },
      },
    }
    : { status: 404, data: null });
  docker.removeContainer = async (name) => {
    removed.push(name);
    containerExists = false;
    return { status: 204 };
  };

  const out = await onboardFde(f.pool, CONFIG, { fdeName: 'alice', docker, log: makeLog() });

  assert.equal(out.subnet, POOL_SECOND, '换段后 DB 记的必须是新段');
  assert.deepEqual(removed, ['fde-alice'], `换段后旧容器必须被删掉重建，实际删除 ${JSON.stringify(removed)}`);
  assert.ok(docker.calls.createContainer >= 1, '重建必须真的建了新容器');
  // 评审 `cp-2611300423-2fyxku` 第 1 问：换段之后**路由派生必须跟上**（否则 Traefik 的
  // backend 还指着旧网段）。`ipam.js` 的 reallocate 分支会 enqueue 一条 `fde_network` upsert
  // ——这里断言它真的发生了，且带的是新网段。
  const netUpserts = f.routeOutbox.filter((r) => r.payload?.subnet === POOL_SECOND);
  assert.ok(netUpserts.length >= 1,
    `换段必须产生指向新网段的路由派生，实际 ${JSON.stringify(f.routeOutbox)}`);
});
