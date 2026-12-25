// issue #960（第二片）：`create_policy_denied` 里「proxy 镜像缺平台挂载点白名单」的**可诊断**化。
//
// 病根：代码里加了 jail mount（`#947` 的 `skills`），但**钉住的 proxy 镜像**早于那次改动 ⇒
// 建容器时被字段级 allowlist 拒，原始 403 只回一段 `reasons[]`：
//
//   create container fde-x failed: HTTP 403 {"error":"create_policy_denied","reasons":[
//     "bind destination not under container home: /run/erix/skills",
//     "bind mode must be \"rw\" or empty: /srv/.../platform/skills:/run/erix/skills:ro"]}
//
// 现场（活栈实测）：开户第一步就撞，而这段文案里**看不出**该去动哪个旋钮——真正的修法是
// 「重建 proxy 镜像 + 提 `STATION_DOCKER_PROXY_IMAGE` 的 pin」，跟容器、跟用户目录都无关。
//
// 这一片只做**识别 + 可执行提示**，不做自动修（换镜像不是进程内能做的事）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { detectStaleProxyMount, onboardFde } from '../src/provisioner.js';
import { JAIL_MOUNTS } from '../shared/jail-mounts.js';

const USER_SPACE_ROOT = '/tmp/erix-960-user-space';
const SELF_UID = process.getuid?.() ?? 1000;
const SELF_GID = process.getgid?.() ?? 1000;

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

/** 活栈上真实拿到的那个 403 形状（原样抄，别改写成"更像测试"的样子）。 */
function staleSkillsDenial() {
  return {
    status: 403,
    data: {
      error: 'create_policy_denied',
      reasons: [
        'bind destination not under container home: /run/erix/skills',
        'bind mode must be "rw" or empty: /srv/erix/users/alice/platform/skills:/run/erix/skills:ro',
      ],
    },
  };
}

function makePool() {
  let portSeq = 22000;
  const query = async (text, params = []) => {
    // ⚠ 先把空白压平：真实 SQL 是多行模板串，不压平的话 `includes('FROM users WHERE …')` 永远不命中
    const s = String(text).replace(/\s+/g, ' ').trim();
    // 开户要有一个 active 用户（照 #958 那个夹具的形状）
    if (s.includes('FROM users WHERE fde_name')) {
      return { rows: [{ id: 'u-alice', fde_name: 'alice', login: 'alice', status: 'active' }] };
    }
    if (s.startsWith('SELECT id, fde_name, status')) return { rows: [] };
    if (s.includes("FROM fde_networks WHERE fde_id = $1 AND state IN ('allocated', 'active')")) return { rows: [] };
    if (s.startsWith('SELECT subnet FROM fde_networks')) return { rows: [] };
    if (s.startsWith('SELECT fde_id FROM fde_networks')) return { rows: [] };
    if (s.startsWith('UPDATE fde_networks')) return { rows: [] };
    // 参数次序（照 ipam.js 的写路径）：fde_id, network_name, subnet, prefix_len, gateway, pool
    if (s.startsWith('INSERT INTO fde_networks')) {
      const [fdeId, networkName, subnet, prefixLen, gateway, poolName] = params;
      return {
        rows: [{
          fde_id: fdeId, network_name: networkName, subnet, prefix_len: prefixLen, gateway,
          pool: poolName, state: 'allocated', revision: 0, released_at: null,
        }],
      };
    }
    if (s.startsWith('INSERT INTO containers')) return { rows: [{ id: 'ctr-alice' }] };
    if (s.startsWith('INSERT INTO materialize_revisions')) return { rows: [{ revision: 1 }] };
    if (s.startsWith('INSERT INTO route_revisions')) return { rows: [{ revision: 1 }] };
    if (s.startsWith('SELECT DISTINCT port FROM port_allocations')) return { rows: [] };
    if (s.startsWith('INSERT INTO port_allocations')) return { rows: [{ id: `pa-${++portSeq}`, port: portSeq }] };
    return { rows: [] };
  };
  const client = { query, release() {} };
  return { pool: { query, connect: async () => client, end: async () => {} } };
}

function makeDocker(createContainerResponse) {
  return {
    async listNetworks() { return { status: 200, data: [] }; },
    async inspectContainer() { return { status: 404, data: null }; },
    async createContainer() { return createContainerResponse; },
    async startContainer() { return { status: 204 }; },
    async stopContainer() { return { status: 404 }; },
    async removeContainer() { return { status: 404 }; },
    async inspectNetwork() { return { status: 404, data: null }; },
    async createNetwork() { return { status: 201, data: { Id: 'net-alice' } }; },
    async removeNetwork() { return { status: 204 }; },
  };
}

const quietLog = () => ({ log() {}, warn() {}, error() {} });

// ---------------------------------------------------------------------------
// 格A：识别（`detectStaleProxyMount` 纯函数）
// ---------------------------------------------------------------------------
test('#960b-A: 活栈那条 403 ⇒ 认出 mount=/run/erix/skills', () => {
  const out = detectStaleProxyMount(staleSkillsDenial().data);
  assert.deepEqual(out, { dest: '/run/erix/skills' });
});

test('#960b-A2: 只认 `JAIL_MOUNTS` 里的固定容器目标（用户写错的目的地不冒充镜像问题）', () => {
  const fixed = JAIL_MOUNTS.map((m) => m.containerFixed).filter(Boolean);
  assert.ok(fixed.includes('/run/erix/skills'), `夹具前提：${JSON.stringify(fixed)}`);

  // 用户自己写的目的地（不是平台固定目标）⇒ 不认，避免把真·配置错误盖成"镜像旧了"
  const userDest = detectStaleProxyMount({
    error: 'create_policy_denied',
    reasons: ['bind destination not under container home: /opt/whatever'],
  });
  assert.equal(userDest, null);

  // 固定目标但**不是**这两种 reason 形状（例如源路径越界）⇒ 也不认
  const otherShape = detectStaleProxyMount({
    error: 'create_policy_denied',
    reasons: ['bind source escapes USERSPACE_ROOT (symlink?): /run/erix/skills -> /etc'],
  });
  assert.equal(otherShape, null);

  // 别的 error 类型 ⇒ 一律不认
  assert.equal(detectStaleProxyMount({ error: 'create_denied', reasons: ['bind destination not under container home: /run/erix/skills'] }), null);
  // 畸形入参不崩
  assert.equal(detectStaleProxyMount(null), null);
  assert.equal(detectStaleProxyMount({ error: 'create_policy_denied', reasons: 'oops' }), null);
  assert.equal(detectStaleProxyMount({ error: 'create_policy_denied', reasons: [42, null] }), null);
});

test('#960b-A4: 旧 proxy 不认宿主 CA 全局源（#1253）⇒ 认出 mount=/run/station/ca，其它越界源不认', () => {
  // 旧 proxy 的原文：`bind source not under this FDE's user space: <src>`（没有 dest 字段）。
  const out = detectStaleProxyMount({
    error: 'create_policy_denied',
    reasons: ['bind source not under this FDE\'s user space: /etc/ssl/certs'],
  });
  assert.deepEqual(out, { dest: '/run/station/ca' }, '宿主 CA 源被旧 proxy 拒 ⇒ 应认成 proxy 镜像旧了');
  // 别的越界源不是版本问题 ⇒ 不得冒充镜像旧了
  assert.equal(detectStaleProxyMount({
    error: 'create_policy_denied',
    reasons: ['bind source not under this FDE\'s user space: /etc/ssl/private'],
  }), null);
});

test('#960b-A3: 前缀碰撞不算（`/run/erix/skills-extra` 不是 `/run/erix/skills`）', () => {
  // 评审 `cp-2611300653-xz8wnu` 必修：子串匹配会把带后缀的目的地误认成固定目标。
  // 这与 #951 端口主机名的前缀碰撞是同一类错误（`alice-p` vs `alice`），判据必须**精确相等**。
  const suffix = detectStaleProxyMount({
    error: 'create_policy_denied',
    reasons: ['bind destination not under container home: /run/erix/skills-extra'],
  });
  assert.equal(suffix, null, '带后缀的目的地不得被认成 /run/erix/skills');

  const suffixMode = detectStaleProxyMount({
    error: 'create_policy_denied',
    reasons: ['bind mode must be "rw" or empty: /srv/erix/users/alice/platform/skills-extra:/run/erix/skills-extra:ro'],
  });
  assert.equal(suffixMode, null, '`bind mode` 形状同样要精确比');

  const prefix = detectStaleProxyMount({
    error: 'create_policy_denied',
    reasons: ['bind destination not under container home: /run/erix/git-old'],
  });
  assert.equal(prefix, null, '另一条固定目标也不能被子串吃进来');

  // 正向：`bind mode` 形状的**真**目的地址（活栈第二条 reason）必须认出
  const real = detectStaleProxyMount({
    error: 'create_policy_denied',
    reasons: ['bind mode must be "rw" or empty: /srv/erix/users/alice/platform/skills:/run/erix/skills:ro'],
  });
  assert.deepEqual(real, { dest: '/run/erix/skills' });
});

test('#960b-A4: mode 段是闭集 `ro|rw`——带冒号的路径不得被拆成「固定目标 + mode」', () => {
  // 评审 `cp-2611300704-xc4awm` 必修：`(?::\w*)?` 会把 `/run/erix/skills:foo` 拆成
  // dest=/run/erix/skills + mode=foo ⇒ 带冒号的路径被误认成固定目标。proxy 只认 ro/rw。
  const colonPath = detectStaleProxyMount({
    error: 'create_policy_denied',
    reasons: ['bind mode must be "rw" or empty: /srv/x:/run/erix/skills:foo'],
  });
  assert.equal(colonPath, null, '`…:/run/erix/skills:foo` 不得被认成固定目标');

  // 三种合法形态都必须认（ro / rw / 缺省 mode）
  for (const reason of [
    'bind mode must be "rw" or empty: /srv/x:/run/erix/skills:ro',
    'bind mode must be "rw" or empty: /srv/x:/run/erix/skills:rw',
    'bind mode must be "rw" or empty: /srv/x:/run/erix/skills',
  ]) {
    assert.deepEqual(detectStaleProxyMount({ error: 'create_policy_denied', reasons: [reason] }),
      { dest: '/run/erix/skills' }, `应认出：${reason}`);
  }
});

// ---------------------------------------------------------------------------
// 格B：端到端（onboardFde）——错误码与可执行提示
// ---------------------------------------------------------------------------
test('#960b-B: 开户撞上这种 403 ⇒ 错误带 code=proxy_image_stale / mount / 旋钮名', async () => {
  const { pool } = makePool();
  const docker = makeDocker(staleSkillsDenial());

  const err = await onboardFde(pool, CONFIG, { fdeName: 'alice', docker, log: quietLog() })
    .then(() => null, (e) => e);

  assert.ok(err, '必须抛错（不能静默当成功）');
  assert.equal(err.code, 'proxy_image_stale', `实际 code=${err.code}`);
  assert.equal(err.mount, '/run/erix/skills');
  assert.match(err.message, /STATION_DOCKER_PROXY_IMAGE/, '提示里必须点名要动的旋钮');
  assert.match(err.message, /proxy_image_stale/, '错误码要出现在文案里（日志检索用）');
  assert.match(err.message, /\/run\/erix\/skills/, '文案要点名那条挂载点');
});

test('#960b-B2（反向格）: 其它 403 ⇒ 仍走原来的原始错误（不被误分类）', async () => {
  const { pool } = makePool();
  const docker = makeDocker({
    status: 403,
    data: { error: 'create_policy_denied', reasons: ['env key not allowed: FOO'] },
  });

  const err = await onboardFde(pool, CONFIG, { fdeName: 'alice', docker, log: quietLog() })
    .then(() => null, (e) => e);

  assert.ok(err);
  assert.equal(err.code, undefined, `不得带 proxy_image_stale：实际 ${err.code}`);
  assert.match(err.message, /create container .* failed: HTTP 403/);
  assert.ok(!/STATION_DOCKER_PROXY_IMAGE/.test(err.message), '反向格不得出现镜像旋钮的提示');
});

test('#960b-B3（反向格）: 201 正常建容器 ⇒ 不抛、也不误报', async () => {
  const { pool } = makePool();
  const docker = makeDocker({ status: 201, data: { Id: 'ctr-alice' } });

  const out = await onboardFde(pool, CONFIG, { fdeName: 'alice', docker, log: quietLog() });
  // `onboardFde` 的返回形状是**开户结果**（containerName / networkName / previewPorts…），
  // 不是 `ensureFdeContainer` 的 `{created}`——别拿内层形状断言外层。
  assert.equal(out.containerName, 'fde-alice');
  assert.equal(out.networkName, 'fde-alice');
  assert.equal(out.subnet, '10.200.0.0/29');
  assert.equal(out.previewPorts.created, 10, '每个 FDE 预分配 10 条预览域名（#240）');
});
