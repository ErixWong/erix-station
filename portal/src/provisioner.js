// FDE 容器 provisioning：经自研 admission proxy 调 Docker API（DOCKER_HOST），创建/启动/停止/删除 FDE 容器。
// 依据：docs/design/deploy-contract.md §5（B6 创建字段 allowlist / socket-proxy 白名单）/§6（容器创建契约）、
//       docs/design/topology.md §3（每 FDE 一条 /29）、docs/design/user-space.md §2/§6（bind mount / UID / 权限）、
//       docs/data/schema.sql §2/§9（containers / fde_networks）。
//
// 三条不变式落地：
//   1. FDE 容器不 publish 端口（HostConfig.PortBindings 恒空）；
//   2. portal 不挂 docker.sock（只经 DOCKER_HOST=tcp://station-docker-proxy:2375 访问自研 admission proxy）；
//   3. DB 是状态真相（容器状态回写 containers；启动/定时对账 DB↔Docker）。
//
// 代码层 Docker API 白名单（DOCKER_ALLOWED_PATHS）：只允许下列路径，多余路径一律拒绝（B6 落地）。

import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { ensureDirSafe } from './fsutil.js';
import { parseCidr, intToIp, allocateNetwork } from './ipam.js';
import { hashToken } from './auth.js';
// #1339 切片 0a：容器令牌双写到统一的 api_tokens（kind='container'）。
// #1339 评审阻断项 2：另引入 ensureContainerToken——adopt/复用分支幂等补写当前令牌的统一行。
import { mintToken, revokeContainerTokens, ensureContainerToken } from './api-tokens.js';
import { enqueueRouteChange } from './outbox.js';
import { provisionFdePreviewPorts } from './portalloc.js';
import { allocSeq } from './seq.js';
import { broadcastRevoke, drainQueueAfterRun, runEndPartialKeys, retirePartialBuffer } from './internal.js';
// issue #676：bind mount 表（含宿主子目录 / 容器目标）的单一真值——不再在本文件拄一遍。
import { buildJailBinds, JAIL_MOUNTS, JAIL_RUN_CWD_HOST_SUFFIXES, HOST_CA_SOURCE, HOST_CA_DEST, PROJECTS_RO_DEST } from '../shared/jail-mounts.js';
import { userSpaceDir } from '../shared/user-space-dir.js';
import { revokeFdeLlmConfigTx, syncFdeLlmBindingOnOnboard } from './llm.js';
import { removeGitCredentialFile, setGitCredential, platformCredentialPresent, migrateLegacyCredential, assertNotLastActiveAdminOnDeactivate } from './git-credential.js';
// issue #1001：复用 admin.js 的「最后一名 active admin」advisory 锁与 WHERE 护栏（同一把锁）。
// 循环依赖（admin.js→offboarding.js→provisioner.js→admin.js）安全：两个导出都是函数声明、只在调用时取。
import { lockLastAdminGuard, lastAdminGuardSql } from './admin.js';
import { mintGitAccount } from './git-mint.js';
import { attachLoopWatch, envInt, idleDelayMs, MAX_BACKOFF_MS_SAFE, sleepCancellable } from './loop-timing.js';
import { markPendingCallsCancelledTx, insertToolResultLedgerTx } from './agent-tools.js'; // #1362 切片 3b：offboard 时收敛该用户 portal run 的 pending caller 工具调用
// BLOCKER-2 同族漏点（PR #1403）：停用/清空间按 `chat_sessions.user_id = $1` 收 run，**服务账号也命中**
// ⇒ reviewer 服务账号的评审作业会被这里终态化。不回写就留下「run 已死、release 永追 pending_precheck」。
import { settlePrecheckRunOutcome } from './application-releases.js';
// #677 P3 第六批：对账的空闲退避上限是**现读**的（不是启动快照）。
// #677 P3 第七批：delegate 子 run 的三个数值旋钮也从「启动期 env 快照」改成**建容器时现读**：
// DB > env（过闸）> registry 默认。它们进的是**容器**的 env（容器内的 worker 读），所以
// `applyMode` 是 `restart`：新值只落在**之后新建的容器**上，已在跑的容器要重建才生效。
import {
  readProvisionerIdleBackoffMaxMs,
  readDelegateMax, readDelegateChildTimeoutMs,
  DELEGATE_MAX_DEFAULT, DELEGATE_CHILD_TIMEOUT_MS_DEFAULT,
  // #677 P3 第八批：FDE env 旋钮 7 根同样从「启动期 env 快照」改成建容器时现读（DB > env（过闸）> 默认）。
  readFdeMaxRounds, readFdeShellTimeoutMs, readFdeShellMaxTimeoutMs, readFdeShellOutputMaxBytes,
  readFdeArtifactCaptureBudgetMs, readFdeMcpConfigTimeoutMs, readFdeAgentdCapacity,
  FDE_MAX_ROUNDS_DEFAULT, FDE_SHELL_TIMEOUT_MS_DEFAULT, FDE_SHELL_MAX_TIMEOUT_MS_DEFAULT,
  FDE_SHELL_OUTPUT_MAX_BYTES_DEFAULT, FDE_ARTIFACT_CAPTURE_BUDGET_MS_DEFAULT,
  FDE_MCP_CONFIG_TIMEOUT_MS_DEFAULT, FDE_AGENTD_CAPACITY_DEFAULT,
} from './runtime-settings.js';

// ---------------------------------------------------------------------------
// 代码层 Docker API 白名单（写死）
// ---------------------------------------------------------------------------
const NAME_RE = '[a-zA-Z0-9_.-]+';

export const DOCKER_ALLOWED_PATHS = [
  { method: 'GET', re: /^\/_ping$/ },
  { method: 'GET', re: /^\/version$/ },
  { method: 'GET', re: /^\/containers\/json$/ },
  { method: 'POST', re: /^\/containers\/create$/ },
  { method: 'GET', re: new RegExp(`^/containers/${NAME_RE}/json$`) },
  { method: 'POST', re: new RegExp(`^/containers/${NAME_RE}/start$`) },
  { method: 'POST', re: new RegExp(`^/containers/${NAME_RE}/stop$`) },
  { method: 'DELETE', re: new RegExp(`^/containers/${NAME_RE}$`) },
  { method: 'GET', re: /^\/networks$/ },
  { method: 'POST', re: /^\/networks\/create$/ },
  { method: 'GET', re: new RegExp(`^/networks/${NAME_RE}$`) },
  { method: 'DELETE', re: new RegExp(`^/networks/${NAME_RE}$`) },
];

/** 断言 method+path 在代码层白名单内；越界一律抛错（绝不透传到 socket-proxy）。 */
export function assertAllowedDockerPath(method, path) {
  const p = String(path).split('?')[0];
  for (const rule of DOCKER_ALLOWED_PATHS) {
    if (rule.method === method && rule.re.test(p)) return true;
  }
  const err = new Error(`docker API path not in code-level allowlist: ${method} ${path}`);
  err.code = 'docker_path_denied';
  throw err;
}

/** DOCKER_HOST（tcp://host:port）→ http base URL（portal 只经 socket-proxy，不接受 unix socket）。 */
export function dockerBaseUrl(dockerHost) {
  if (!dockerHost) throw new Error('DOCKER_HOST is required');
  if (dockerHost.startsWith('tcp://')) return `http://${dockerHost.slice('tcp://'.length)}`;
  if (dockerHost.startsWith('http://') || dockerHost.startsWith('https://')) return dockerHost;
  const err = new Error(`unsupported DOCKER_HOST (must be tcp:// via socket-proxy): ${dockerHost}`);
  err.code = 'docker_host_unsupported';
  throw err;
}

async function defaultRequest(baseUrl, method, path, body) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  return { status: res.status, data };
}

/** Docker 客户端（每次 call 前强制过代码层白名单）。 */
export function createDockerClient({ dockerHost, request = defaultRequest } = {}) {
  const baseUrl = dockerBaseUrl(dockerHost).replace(/\/+$/, '');
  async function call(method, path, body) {
    assertAllowedDockerPath(method, path);
    return request(baseUrl, method, path, body);
  }
  return {
    baseUrl,
    call,
    ping: () => call('GET', '/_ping'),
    listContainers: (filters) =>
      call('GET', filters ? `/containers/json?filters=${encodeURIComponent(JSON.stringify(filters))}` : '/containers/json'),
    createContainer: (body, name) =>
      call('POST', name ? `/containers/create?name=${encodeURIComponent(name)}` : '/containers/create', body),
    inspectContainer: (idOrName) => call('GET', `/containers/${idOrName}/json`),
    startContainer: (idOrName) => call('POST', `/containers/${idOrName}/start`),
    stopContainer: (idOrName) => call('POST', `/containers/${idOrName}/stop`),
    removeContainer: (idOrName) => call('DELETE', `/containers/${idOrName}`),
    listNetworks: (filters) =>
      call('GET', filters ? `/networks?filters=${encodeURIComponent(JSON.stringify(filters))}` : '/networks'),
    inspectNetwork: (idOrName) => call('GET', `/networks/${idOrName}`),
    createNetwork: (body) => call('POST', '/networks/create', body),
    removeNetwork: (idOrName) => call('DELETE', `/networks/${idOrName}`),
  };
}

// ---------------------------------------------------------------------------
// 纯函数：容器 / 网络创建 body（契约 §6.1/§6.2/§6.4）
// ---------------------------------------------------------------------------

/** 内存限额字符串（如 '512m' / '1g' / '0'）→ 字节数（0 = 不限）。 */
export function parseMemoryLimit(value) {
  if (value == null || value === '' || value === '0') return 0;
  if (typeof value === 'number') return Math.max(0, Math.floor(value));
  const m = String(value).trim().toLowerCase().match(/^(\d+)([kmg])?$/);
  if (!m) return 0;
  const n = Number(m[1]);
  const mult = { k: 1024, m: 1024 * 1024, g: 1024 * 1024 * 1024 }[m[2]] ?? 1;
  return Math.floor(n * mult);
}

/** 断言 bind source realpath 仍在 userSpaceRoot 内（防 symlink 逃逸；不存在则交给 docker 报错）。 */
function assertBindSourceInsideRoot(userSpaceRoot, bindSource) {
  // #1253：全局宿主源（宿主 CA 库 `/etc/ssl/certs`）本就不在用户空间下——按白名单放行这一条，
  // 不进越界判定；其它越界源（symlink 逃逸等）仍拒。
  if (bindSource && path.resolve(bindSource) === HOST_CA_SOURCE) return;
  let resolved;
  try {
    resolved = fs.realpathSync(bindSource);
  } catch {
    return; // 目录尚未物化：ensureUserSpaceMountDirs 之后才创建；交给 docker 报错。
  }
  const root = path.resolve(userSpaceRoot);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    const err = new Error(`bind source escapes user space (symlink?): ${bindSource} -> ${resolved}`);
    err.code = 'bind_source_escaped';
    throw err;
  }
}

/** #399：判断 inspect 返回的容器是否已带平台凭据的 ro bind（新代次运行时的标志）。 */
export function containerHasPlatformGitBind(inspectData) {
  const binds = inspectData?.HostConfig?.Binds ?? [];
  if (binds.some((b) => typeof b === 'string' && b.includes(':/run/erix/git'))) return true;
  const mounts = inspectData?.Mounts ?? [];
  return mounts.some((m) => m?.Destination === '/run/erix/git');
}

/**
 * PR #1387 评审 S6：判断 inspect 返回的容器是否已带主管只读副本的稳定 ro bind
 *（`<fde>/projects_ro` → `/run/erix/projects_ro`，#1244 切片 6）。判据形状照 `containerHasPlatformGitBind`：
 * Binds 字符串与 Mounts 两种 inspect 形态都认；dest 从单一真值 `PROJECTS_RO_DEST` 取，不再手抄字面。
 * ⚠ 这条挂载只在新建/recreate 时下发（复用分支不比较 mounts、不改容器）——存量容器缺它时，
 * 主管只读 run 会在容器内因 cwd 不存在而响亮失败；一次性销毁重建的步骤见 `jail-mounts.js` 的
 * `PROJECTS_RO_DEST` 注记。这里只把「缺挂载」从静默变成每轮 reconcile 一条 warn。
 */
export function containerHasProjectsRoBind(inspectData) {
  const binds = inspectData?.HostConfig?.Binds ?? [];
  if (binds.some((b) => typeof b === 'string' && b.includes(`:${PROJECTS_RO_DEST}`))) return true;
  const mounts = inspectData?.Mounts ?? [];
  return mounts.some((m) => m?.Destination === PROJECTS_RO_DEST);
}

/**
 * FDE 容器的 Docker API create body（契约 §6.2/§6.4）。
 * 不变式：不 publish 端口（无 PortBindings）、不挂 docker.sock、bind mount 只允许本 FDE 用户空间。
 * @param user 容器内用户（erix）；user 兜底（--user）单独给。
 */
/**
 * delegation 开关下发值（**2026-11-09 决策者：默认开**）。
 *
 * 口径必须与 runner 侧 `isDelegateEnabled`（`runner/lib/config.js`）同源：
 * **未设 / 空串 ⇒ `'1'`（开）**；显式值只有字符串 `'1'` 算开，其它（`'0'` / `'true'` / `'yes'`）一律折成 `'0'`。
 * 与 `ERIX_SESSION_AUTO_TITLE` 那行的差别只在「未设」这一支（那个是默认关）——有意的不对称：
 * delegation 的缺省语义是「能力在、模型可以不用」，而不是「默认就花 token」。
 */
function delegateEnvValue() {
  const raw = process.env.ERIX_DELEGATE_ENABLED;
  if (raw === undefined || raw === '') return '1';
  return raw === '1' ? '1' : '0';
}

/**
 * issue #557：把「终局正文其实是被文本化的工具调用」的**特征集**旋钮透传给 FDE 容器。
 *
 * 名字与默认值的真相在 **`runner/lib/final-text-toolcall.js`**（`TOOLCALL_MARKERS_ENV` /
 * `DEFAULT_TOOLCALL_MARKERS`），这里只做「宿主设了就说一句，没设就一个字都不说」的透传。
 *
 * ⚠ **未设 / 空串 ⇒ 返回 `undefined` ⇒ 容器 env 里不带这个键**（不是下发空串、更不是下发一份默认清单）：
 * 与 `ERIX_SESSION_AUTO_TITLE` 那行的区别在于那行的默认值 `'0'` 是 **portal 的决定**，而这行的默认值
 * （五条特征）是 **runner 的决定**——在这里硬写一份就是**第二本账**，runner 改了默认、容器还压着旧值。
 * 值**原样透传**（逗号分隔清单，`off` = 显式关闭），合法性判定在 runner 侧 `parseToolCallMarkers`
 * （非法条目逐条点名并回退缺省，不静默）。
 */
function toolCallMarkersEnvValue() {
  const raw = process.env.ERIX_FINAL_TEXT_TOOLCALL_MARKERS;
  return raw === undefined || raw === '' ? undefined : raw;
}

/**
 * issue #579：agentd / worker 侧旋钮族的「透传光纤」（与 `toolCallMarkersEnvValue` 同族，一族键共用一个读形）。
 *
 * 口径：**宿主设了（非空串）才带键；未设 / 空串 ⇒ `undefined` ⇒ 容器 env 连键都不带**。
 * 默认值的唯一真值在 **`runner/agentd.js`**（心跳 15000、hb-init gate = 2×心跳、批窗口 / 背压 / TTL、
 * 路径类默认）——在 portal 侧硬写一份就是**第二本账**（#557 记过的同形账：runner 改了默认、容器还压着旧值）。
 * 值**原样透传**，合法性与钳制都在 runner 侧（`Number(...)` / `parseIntEnv`），portal 不改语义。
 *
 * ⚠ 依赖关系：`ERIX_HEARTBEAT_MS` 是 `ERIX_AGENTD_HB_INIT_MAX_WAIT_MS` 缺省推导的**基数**
 * （`agentd.js` 里 `2 * heartbeat`）⇒ 两键必须**同组下发**；只接派生值会做出「基数默认 + 派生自定义」的错组合。
 */
function passthroughRunnerEnvValue(key) {
  const raw = process.env[key];
  return raw === undefined || raw === '' ? undefined : raw;
}

/**
 * delegate 子 run 的三个数值旋钮：在建容器那一刻**现读** registry（#677 P3 第七批）。
 *
 * 为什么要这一层：旧写法是 `Number(process.env.ERIX_DELEGATE_MAX) || 2` 那种**启动期 env 快照**，
 * 它有三处不对：① 不读 `runtime_settings` ⇒ 管理台改了也没用；② `|| 2` 会把垃圾值与 0 一律折成
 * 默认（`Number('abc') || 2`）；③ env 侧完全不经过闸。现读后三档统一走 registry 的 `parse`/`validate`：
 * DB 有效值 > env（过闸）> 默认（判据：`portal/test/deploy-env-delegate.test.js` 的
 * 「注入容器的值 == registry 现读值」那一组）。
 *
 * 三个读各自一份缓存与在飞槽（不共用），所以这一层是 `Promise.all` 三趟而不是共用一个结果。
 * `pool` 缺失（旧调用方 / 单测）⇒ 热读自己会落到 env/默认那一档，不抛（口径 1）。
 *
 * @param {object} opts `{ pool?, config?, env?, log?, now?, readMax?, readChildTimeoutMs? }`
 *   两个 `read*` 是单测注入缝（钉「注入的值就是现读的值」不靠真库）。
 * @returns {Promise<{max:number, childTimeoutMs:number}>}
 */
export async function resolveDelegateEnv({
  pool = null, config = null, env = process.env, log = console, now = Date.now,
  readMax = readDelegateMax, readChildTimeoutMs = readDelegateChildTimeoutMs,
} = {}) {
  const [max, childTimeoutMs] = await Promise.all([
    readMax({ pool, config, env, log, now }),
    readChildTimeoutMs({ pool, config, env, log, now }),
  ]);
  return { max, childTimeoutMs };
}

/**
 * FDE 容器 env 旋钮的 7 个数值（#677 P3 第八批）：与 `resolveDelegateEnv` 同族同口径，
 * 在建容器那一刻**现读** registry，把生效值递回 `buildContainerConfig` 写进容器 env。
 * 7 格均 `applyMode: 'restart'`（含工单原列 A 组的 max_rounds / shell.max_timeout_ms）：
 * 唯一能每 run 覆盖容器 env 的通道是 claim ticket（`runner/agentd.js#buildWorkerEnv`，只带
 * `max_rounds`/`review_only`，且由宏/自动化按 run 语义驱动），心跳不下发这些数；不为它们
 * 新造每-run 通道 ⇒ 诚实降级为「改 DB 后重建容器才生效」，不假装每-run。
 * 7 读各自一份缓存与在飞槽（不共用），所以是 `Promise.all` 七趟。
 * @returns {Promise<{maxRounds, shellTimeoutMs, shellMaxTimeoutMs, shellOutputMaxBytes, artifactCaptureBudgetMs, mcpConfigTimeoutMs, agentdCapacity}>}
 */
export async function resolveFdeEnv({
  pool = null, config = null, env = process.env, log = console, now = Date.now,
  readMaxRounds = readFdeMaxRounds, readShellTimeoutMs = readFdeShellTimeoutMs,
  readShellMaxTimeoutMs = readFdeShellMaxTimeoutMs, readShellOutputMaxBytes = readFdeShellOutputMaxBytes,
  readArtifactCaptureBudgetMs = readFdeArtifactCaptureBudgetMs,
  readMcpConfigTimeoutMs = readFdeMcpConfigTimeoutMs, readAgentdCapacity = readFdeAgentdCapacity,
} = {}) {
  const [maxRounds, shellTimeoutMs, shellMaxTimeoutMs, shellOutputMaxBytes,
    artifactCaptureBudgetMs, mcpConfigTimeoutMs, agentdCapacity] = await Promise.all([
    readMaxRounds({ pool, config, env, log, now }),
    readShellTimeoutMs({ pool, config, env, log, now }),
    readShellMaxTimeoutMs({ pool, config, env, log, now }),
    readShellOutputMaxBytes({ pool, config, env, log, now }),
    readArtifactCaptureBudgetMs({ pool, config, env, log, now }),
    readMcpConfigTimeoutMs({ pool, config, env, log, now }),
    readAgentdCapacity({ pool, config, env, log, now }),
  ]);
  return { maxRounds, shellTimeoutMs, shellMaxTimeoutMs, shellOutputMaxBytes,
    artifactCaptureBudgetMs, mcpConfigTimeoutMs, agentdCapacity };
}

export function buildContainerConfig({
  fdeName,
  containerName,
  image,
  agentVersion = null,
  cmd,
  networkName,
  ip,
  gateway,
  baseDomain,
  llmHost,
  portalPublicBaseUrl,
  userSpaceRoot,
  homeUser = 'erix',
  env = [],
  labels = {},
  stackId = 'default', // F9：栈所有权标签（orphan 清扫按 station.stack 过滤；缺省 default）
  memoryLimit = '4g', // issue #27 已决 2026-09-18（B 档镜像下 dotnet build/chromium 峰值；0 不限）
  runUser = null, // '1001:1000' 等；镜像不具备双 UID 用户时用 --user 兜底（FDE_DEV_USER，⚠️ dev 偏差）
  capAdd = ['SETUID', 'SETGID', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'KILL'], // 契约 §6.2：root 启动→drop 1001、fork 1002 所需最小集（含跨 UID kill 的 CAP_KILL）
  // #677 P3 第七批：delegate 三格的**现读结果**（由 `ensureFdeContainer` 递进来）。
  // 不递就只拿到 registry 默认（**不再**自己抄一份 `process.env` 快照——那份快照就是本批要搬走的东西）：
  // 调用方没现读 ⇒ 宁可给一个说得出名字的默认，也不要在两个地方各读一次 env（两套真相）。
  delegateEnv = null,
  // #677 P3 第八批：FDE env 旋钮 7 格的**现读结果**（`resolveFdeEnv` 递进来）。不递就只拿 registry 默认。
  fdeEnv = null,
}) {
  const hostRoot = userSpaceDir(userSpaceRoot, fdeName);
  // #676：挂载点单一真值表（`shared/jail-mounts.js`）——home / projects / cache + 平台 git（ro）。
  //   #399：平台托管的 git 凭据——挂目录不挂文件、只读（bind 不存在的文件 Docker 会造目录）。
  const binds = buildJailBinds({ hostRoot, homeUser });
  // P3 纵深防御：bind source realpath 后必须仍在 userSpaceRoot 内（防 symlink 逃逸）。
  for (const b of binds) assertBindSourceInsideRoot(userSpaceRoot, b.split(':')[0]);
  const body = {
    Image: image,
    Cmd: cmd,
    Env: [
      ...(env ?? []),
      // F4：容器内 agentd 依赖的 internal API base URL（契约 §6.2）。dev http + 高端口 / prod https + 443。
      `ERIX_STATION_BASE_URL=${String(portalPublicBaseUrl || `https://station.${baseDomain}`).replace(/\/+$/, '')}/api/internal`,
      // issue #84 P5：agentd/worker 可调参数下发（portal env → FDE 容器 env；改值重建容器即可，无需镜像）。
      `ERIX_MAX_ROUNDS=${fdeEnv?.maxRounds ?? FDE_MAX_ROUNDS_DEFAULT}`,
      `ERIX_AGENTD_CAPACITY=${fdeEnv?.agentdCapacity ?? FDE_AGENTD_CAPACITY_DEFAULT}`,
      `ERIX_ARTIFACT_MAX_BYTES=${Number(process.env.ERIX_ARTIFACT_MAX_BYTES) || (100 * 1024 * 1024)}`,
      `ERIX_ARTIFACT_CAPTURE_BUDGET_MS=${fdeEnv?.artifactCaptureBudgetMs ?? FDE_ARTIFACT_CAPTURE_BUDGET_MS_DEFAULT}`,
      `ERIX_SHELL_TIMEOUT_MS=${fdeEnv?.shellTimeoutMs ?? FDE_SHELL_TIMEOUT_MS_DEFAULT}`,
      `ERIX_SHELL_MAX_TIMEOUT_MS=${fdeEnv?.shellMaxTimeoutMs ?? FDE_SHELL_MAX_TIMEOUT_MS_DEFAULT}`,
      `ERIX_SHELL_OUTPUT_MAX_BYTES=${fdeEnv?.shellOutputMaxBytes ?? FDE_SHELL_OUTPUT_MAX_BYTES_DEFAULT}`,
      // issue #331：**不再下发** `ERIX_SESSION_AUTO_TITLE`。它原本是「worker 侧标题生成」的开关
      // （#88），但 #114 把标题生成搬回 portal（`portal/src/session-title.js`，读 portal 自己的
      // env：`config.js` 的 `sessionAutoTitle`）⇒ 容器里**没有任何读者**（`runner/` 非测试源码
      // 只剩一句注释提到它）。继续下发只会让「注入 / 放行 / 消费」三腿里多一条死腿；清点工具
      // `npm run inventory:env-knobs` 现在报「在白名单但没人读 = 0」。
      // delegation P1（2026-11-08）：子 run（`delegate` 工具）的四个下发面。**值一律来自 portal 自己的
      // env**（不硬编码）：四个都下发 ⇒ FDE 容器内的 worker/agentd 是唯一的默认值执行点
      // （`runner/lib/config.js` 钳位）。⚠ **三处同改**（compose → 这里 → `fde-proxy` 的 `ENV_KEY_ALLOW`）：
      // §8.70 那个同型事故的形状就是「注入方加了键、放行方没加」⇒ 现网 `create_policy_denied`。
      // 判据：`portal/test/deploy-env-delegate.test.js`。
      `ERIX_DELEGATE_ENABLED=${delegateEnvValue()}`,
      // ↑ 上面那个开关仍走 portal env。下面**三个数值旋钮**自 #677 P3 第七批起是**现读值** `delegateEnv`
      //（`resolveDelegateEnv`：DB > env（过闸）> registry 默认），不再是 `Number(process.env.X) || 默认`
      // 那种启动期快照。⚠ 新值只落在**之后新建的容器**（已在跑的容器自带那份 env ⇒ `applyMode: restart`，
      // 要重建才生效）。runner 侧 `runner/lib/config.js` 的钳位作为最后一道防线**保留不动**。
      `ERIX_DELEGATE_MAX=${delegateEnv?.max ?? DELEGATE_MAX_DEFAULT}`,
      `ERIX_MCP_CONFIG_TIMEOUT_MS=${fdeEnv?.mcpConfigTimeoutMs ?? FDE_MCP_CONFIG_TIMEOUT_MS_DEFAULT}`,
      `ERIX_DELEGATE_CHILD_TIMEOUT_MS=${delegateEnv?.childTimeoutMs ?? DELEGATE_CHILD_TIMEOUT_MS_DEFAULT}`,
      // issue #557：终局正文「文本化工具调用」特征集（runner 读 `ERIX_FINAL_TEXT_TOOLCALL_MARKERS`）。
      // ⚠ **宿主未设 ⇒ 这一项整个不出现**（连键都不带，见 `toolCallMarkersEnvValue` 的理由：默认清单的
      //   唯一真值在 `runner/lib/final-text-toolcall.js`）——这一条与上面四行的「未设也下发默认」是有意的差别。
      // ⚠ 同样是**三处同改**（compose → 这里 → `fde-proxy` 的 `ENV_KEY_ALLOW`）；判据：`portal/test/deploy-env-delegate.test.js`。
      ...(toolCallMarkersEnvValue() === undefined
        ? []
        : [`ERIX_FINAL_TEXT_TOOLCALL_MARKERS=${toolCallMarkersEnvValue()}`]),
      // issue #579 里程碑①（agentd 心跳组）腿②：与 #557 同口径——**宿主未设 ⇒ 整项不出现**（见
      // `passthroughRunnerEnvValue` 的理由）。⚠ 每加一行必须同步 `deploy/fde-proxy/server.js` 的
      // `ENV_KEY_ALLOW`（腿③），漏了 = `create_policy_denied`；判据同 `portal/test/deploy-env-delegate.test.js`。
      ...(passthroughRunnerEnvValue('ERIX_HEARTBEAT_MS') === undefined
        ? [] : [`ERIX_HEARTBEAT_MS=${passthroughRunnerEnvValue('ERIX_HEARTBEAT_MS')}`]),
      ...(passthroughRunnerEnvValue('ERIX_AGENTD_HB_INIT_MAX_WAIT_MS') === undefined
        ? [] : [`ERIX_AGENTD_HB_INIT_MAX_WAIT_MS=${passthroughRunnerEnvValue('ERIX_AGENTD_HB_INIT_MAX_WAIT_MS')}`]),
      ...(passthroughRunnerEnvValue('ERIX_HB_OK_PATH') === undefined
        ? [] : [`ERIX_HB_OK_PATH=${passthroughRunnerEnvValue('ERIX_HB_OK_PATH')}`]),
      ...(passthroughRunnerEnvValue('ERIX_PROC_PATH') === undefined
        ? [] : [`ERIX_PROC_PATH=${passthroughRunnerEnvValue('ERIX_PROC_PATH')}`]),
      // issue #579 里程碑②（批量 / 背压 / TTL 组）腿②：同口径透传；两个 TTL 的 `0` = 禁用语义，
      // 不改值直透（`archiveTtlHours` 在 agentd 用 `??` 读，显式 0 必须生效）。
      ...(passthroughRunnerEnvValue('ERIX_BATCH_WINDOW_MS') === undefined
        ? [] : [`ERIX_BATCH_WINDOW_MS=${passthroughRunnerEnvValue('ERIX_BATCH_WINDOW_MS')}`]),
      ...(passthroughRunnerEnvValue('ERIX_BATCH_BYTES') === undefined
        ? [] : [`ERIX_BATCH_BYTES=${passthroughRunnerEnvValue('ERIX_BATCH_BYTES')}`]),
      ...(passthroughRunnerEnvValue('ERIX_MAX_PENDING_EVENTS') === undefined
        ? [] : [`ERIX_MAX_PENDING_EVENTS=${passthroughRunnerEnvValue('ERIX_MAX_PENDING_EVENTS')}`]),
      ...(passthroughRunnerEnvValue('ERIX_RUN_DATA_TTL_HOURS') === undefined
        ? [] : [`ERIX_RUN_DATA_TTL_HOURS=${passthroughRunnerEnvValue('ERIX_RUN_DATA_TTL_HOURS')}`]),
      ...(passthroughRunnerEnvValue('ERIX_ARCHIVE_TTL_HOURS') === undefined
        ? [] : [`ERIX_ARCHIVE_TTL_HOURS=${passthroughRunnerEnvValue('ERIX_ARCHIVE_TTL_HOURS')}`]),
      // issue #579 里程碑③（watchdog / shell 保活）腿②：同口径透传；与 ERIX_SHELL_MAX_TIMEOUT_MS 的
      // 配置关系（watchdog 盖过 shell 上限、liveness 钳 ≤60s）由 runner 侧不变式把关，这里不改值。
      ...(passthroughRunnerEnvValue('ERIX_AGENTD_WATCHDOG_MS') === undefined
        ? [] : [`ERIX_AGENTD_WATCHDOG_MS=${passthroughRunnerEnvValue('ERIX_AGENTD_WATCHDOG_MS')}`]),
      ...(passthroughRunnerEnvValue('ERIX_SHELL_LIVENESS_MS') === undefined
        ? [] : [`ERIX_SHELL_LIVENESS_MS=${passthroughRunnerEnvValue('ERIX_SHELL_LIVENESS_MS')}`]),
      // issue #1244 切片 8（端口 claim + 非法监听清扫）腿②：同口径透传五个旋钮（默认值唯一真值在
      // `runner/agentd.js`；`ENFORCE` 默认关 = warn-only，不改值直透）。
      ...(passthroughRunnerEnvValue('ERIX_PORT_SWEEP_MS') === undefined
        ? [] : [`ERIX_PORT_SWEEP_MS=${passthroughRunnerEnvValue('ERIX_PORT_SWEEP_MS')}`]),
      ...(passthroughRunnerEnvValue('ERIX_PORT_SWEEP_ENFORCE') === undefined
        ? [] : [`ERIX_PORT_SWEEP_ENFORCE=${passthroughRunnerEnvValue('ERIX_PORT_SWEEP_ENFORCE')}`]),
      ...(passthroughRunnerEnvValue('ERIX_PORT_SWEEP_GRACE_MS') === undefined
        ? [] : [`ERIX_PORT_SWEEP_GRACE_MS=${passthroughRunnerEnvValue('ERIX_PORT_SWEEP_GRACE_MS')}`]),
      ...(passthroughRunnerEnvValue('ERIX_PORT_SWEEP_CLAIMS_STALE_MS') === undefined
        ? [] : [`ERIX_PORT_SWEEP_CLAIMS_STALE_MS=${passthroughRunnerEnvValue('ERIX_PORT_SWEEP_CLAIMS_STALE_MS')}`]),
      ...(passthroughRunnerEnvValue('ERIX_PORT_SWEEP_EVENT_DEDUPE_MS') === undefined
        ? [] : [`ERIX_PORT_SWEEP_EVENT_DEDUPE_MS=${passthroughRunnerEnvValue('ERIX_PORT_SWEEP_EVENT_DEDUPE_MS')}`]),
      // issue #1253：CA 环境变量注入——覆盖那些**不读系统默认库、只认 env** 的运行时（node/python/pip/curl/git/openssl）。
      // 值一律指向**镜像内的标准路径**（不是挂载点 /run/station/ca）：entrypoint 已在 drop 之前把宿主 CA 合并进这些库，
      // 所以 env 指标准路径即可。常量注入、不设宿主旋钮 ⇒ 不进三腿下发面（只需注入方⊆放行方，判据见 deploy-env-delegate）。
      `NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt`,
      `SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt`,
      `SSL_CERT_DIR=/etc/ssl/certs`,
      `REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt`,
      `PIP_CERT=/etc/ssl/certs/ca-certificates.crt`,
      `CURL_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt`,
      `GIT_SSL_CAINFO=/etc/ssl/certs/ca-certificates.crt`,
    ],
    Labels: { 'station.managed': 'true', 'fde.name': fdeName, 'station.stack': stackId, ...labels },
    HostConfig: {
      Binds: binds,
      NetworkMode: networkName,
      RestartPolicy: { Name: 'unless-stopped' },
      SecurityOpt: ['no-new-privileges'],
      CapDrop: ['ALL'],
      CapAdd: capAdd,
      Init: true,
      Memory: parseMemoryLimit(memoryLimit),
      // 契约 §6.2：容器内 station.<base> / llm.<base> 解析到本 FDE bridge 网关（Traefik host 网络入口）。
      ExtraHosts: [`station.${baseDomain}:${gateway}`, `${llmHost}:${gateway}`],
      // 不变式一：不 publish 端口 —— 不携带 PortBindings 字段（proxy P1 字段级 allowlist 拒绝任何 PortBindings）。
    },
    // R2：不再携带 NetworkingConfig（--ip）——proxy 第三轮加固已直接拒绝该字段；
    // 单容器/单网络下默认 IPAM 顺序分配即固定位 .2（topology §3）。
  };
  if (runUser) body.User = runUser;
  // issue #404 结案：`FDE_AGENT_VERSION` 从"版本的来源"降级成"显式 override"。
  // 默认不设 ⇒ 容器里的版本真相来自镜像内 build-info.json（runner/lib/build-info.js 读）。
  // 'dev' 是 docs/env.md 写明的开发期占位，**不算钉值**：把它注进容器等于让占位冒充上报值——
  // 账上那个 0.1.32-088e41e 正是"占位没人撤"的形状。
  if (agentVersion && agentVersion !== 'dev') body.Env.push(`ERIX_AGENT_VERSION=${agentVersion}`);

  return body;
}

/** FDE 网络的 Docker API create body（契约 §6.1：显式 subnet + gateway）。 */
export function buildNetworkConfig({ name, subnet, gateway, fdeName, stackId = 'default' }) {
  return {
    Name: name,
    Driver: 'bridge',
    IPAM: { Driver: 'default', Config: [{ Subnet: subnet, Gateway: gateway }] },
    Labels: { 'station.managed': 'true', 'fde.name': fdeName, 'station.stack': stackId },
  };
}

/** 确保 FDE 用户空间 bind mount 宿主目录存在（mode 传 2770、落盘 0770 + uid/gid，user-space §2.4/§6.2）。
 *  setgid 位不会落盘也不承载行为（口径 0770，issue #273）——别补 CAP_FSETID，详见 fsutil.ensureDirSafe 注释。
 *  D8 修订：worktrees 挂载已拆除（#81 P2.5，cwd 直达项目目录）。 */
export function ensureUserSpaceMountDirs({ userSpaceRoot, fdeName, uid, gid, log = console }) {
  const root = path.resolve(userSpaceRoot);
  const fdeRoot = userSpaceDir(userSpaceRoot, fdeName);
  for (const sub of JAIL_RUN_CWD_HOST_SUFFIXES) { // home / projects / cache（单一真值，#676）
    ensureDirSafe(root, path.join(fdeRoot, sub), { mode: 0o2770, uid, gid, log });
  }
  // #399：平台托管凭据目录（portal 独占写；ro bind 进容器 /run/erix/git）。
  // 属主跟 portal 进程（root），不给 FDE uid——FDE 在容器内本来就写不动（ro），宿主侧也不该可写。
  // 0755：容器内 agentd(1001)/worker(1002) 需要穿越+读（ro bind 不改权限，只拦写）。
  ensureDirSafe(root, path.join(fdeRoot, 'platform', 'git'), { mode: 0o755, uid: null, gid: null, log });
  // #946：平台技能只读快照目录（portal/market 独占写：snapshots/<hash>/ + active.json；ro bind 进容器
  // /run/erix/skills）。属主同 git：跟 portal 进程（root），不给 FDE uid——容器内 worker(1002) 只需穿越+读
  // （ro bind 不改权限，只拦写），宿主侧也不该让 FDE 可写（用户不能再自己放技能，#946 裁决）。
  ensureDirSafe(root, path.join(fdeRoot, 'platform', 'skills'), { mode: 0o755, uid: null, gid: null, log });
  // #1244 切片 6：主管只读副本的宿主目录（ro bind 进容器 /run/erix/projects_ro）。属主同 git/skills：
  // 跟 portal 进程（root），不给 FDE uid —— 宿主侧只有平台（projects-ro.js）写，容器内经 :ro bind
  // 穿越+读（0755）。⚠ 迁移面：这条挂载只在**新建/recreate** 时下发（ensureFdeContainer 的复用分支
  // 不比较 mounts），存量 FDE 上线本条后需一次性销毁重建才能看到挂载（判据/步骤见
  // `shared/jail-mounts.js` 的 PROJECTS_RO_DEST 注记）；重建之外的授权/内容变化全部是宿主侧文件操作。
  ensureDirSafe(root, path.join(fdeRoot, 'projects_ro'), { mode: 0o755, uid: null, gid: null, log });
  return fdeRoot;
}

// ---------------------------------------------------------------------------
// Docker 编排（按 name 幂等；404 = 不存在）
// ---------------------------------------------------------------------------

/** 校验 inspect 返回的网络满足契约（managed + fde.name + subnet + gateway）。不满足抛错。 */
function assertNetworkContract(data, { name, subnet, gateway, fdeName }) {
  const labels = data?.Labels ?? {};
  const ipam = data?.IPAM?.Config?.[0] ?? {};
  const managedOk = labels['station.managed'] === 'true';
  const fdeNameOk = labels['fde.name'] === fdeName;
  const subnetOk = ipam.Subnet === subnet;
  const gatewayOk = ipam.Gateway === gateway;
  if (!managedOk || !fdeNameOk || !subnetOk || !gatewayOk) {
    throw new Error(
      `network ${name} exists but mismatches contract (managed=${labels['station.managed']}, fde.name=${labels['fde.name']}, subnet=${ipam.Subnet}, gateway=${ipam.Gateway}); expected managed=true, fde.name=${fdeName}, ${subnet}, ${gateway}`,
    );
  }
}

/** 确保 docker 网络存在（不存在则按契约创建）。返回 { created, id }。 */
export async function ensureFdeNetwork(docker, { name, subnet, gateway, fdeName, stackId = 'default', log = console }) {
  const existing = await docker.inspectNetwork(name);
  if (existing.status === 200) {
    // F11：inspect 200 后必须校验 managed label + fde.name + subnet/gateway 与 DB 一致；不一致 → 报错（不静默采用）。
    assertNetworkContract(existing.data ?? {}, { name, subnet, gateway, fdeName });
    return { created: false, id: existing.data?.Id ?? null };
  }
  if (existing.status !== 404) {
    throw new Error(`inspect network ${name} failed: HTTP ${existing.status}`);
  }
  const res = await docker.createNetwork(buildNetworkConfig({ name, subnet, gateway, fdeName, stackId }));
  if (res.status === 409) {
    // 并发下另一 reconcile/onboard 已创建 → 必须 re-inspect 并做同样契约校验（F11/P4）。
    const now = await docker.inspectNetwork(name);
    if (now.status !== 200) {
      throw new Error(`re-inspect network ${name} after 409 failed: HTTP ${now.status}`);
    }
    assertNetworkContract(now.data ?? {}, { name, subnet, gateway, fdeName });
    return { created: false, id: now.data?.Id ?? null };
  }
  if (res.status !== 201 && res.status !== 200) {
    // #953 回滚：建网络失败时尝试删除刚建的网络（幂等；removeFdeNetwork 404/204 当成功）
    await removeFdeNetwork(docker, name, { log }).catch(() => {});
    const docker_message = (res.data?.message) || JSON.stringify(res.data).slice(0, 500);
    // #958 B：403 且 docker 报「Pool overlaps with other one on this address space」不是「建网失败」
    // 这种死路，而是**分配冲突**——换个段就能成（那个段是宿主上别人家的网络，DB 不知情）。
    // 给调用方一个能判定、能重试的码；`status` / `docker_message` 照旧保留，回滚照旧已经发生。
    if (res.status === 403 && /overlap/i.test(String(docker_message))) {
      const overlapErr = new Error(`create network ${name} failed: HTTP ${res.status} ${JSON.stringify(res.data)}`);
      overlapErr.code = 'ipam_subnet_overlap';
      overlapErr.status = res.status;
      overlapErr.docker_message = docker_message;
      throw overlapErr;
    }
    const err = new Error(`create network ${name} failed: HTTP ${res.status} ${JSON.stringify(res.data)}`);
    err.code = 'network_create_failed';
    err.status = res.status;
    err.docker_message = docker_message;
    throw err;
  }
  log.log?.(`[provisioner] network created: ${name} (${subnet})`);
  return { created: true, id: res.data?.Id ?? null };
}

/**
 * issue #953 B（评审 `cp-2611300120-czf55q` 必修）：建网络失败的审计。
 *
 * **为什么是独立函数而不是内联**：`ensureFdeNetwork` 有**两个**调用方
 * （`reconcileOnce` 与 `onboardFde`，后者是管理 API 与 CLI 的入口）。内联写一份时
 * 只有前者会记事件 ⇒ 同一个失败事件在不同入口下有无审计不一致。抽出来两边都调，
 * 判据也只需钉一处形状。
 *
 * best-effort（`.catch(() => {})`）：审计失败不许把「建网络失败」这条真错误盖掉。
 * `details` **不放任何凭据**（这一层本来就没有）。
 */
export async function auditNetworkCreateFailure(pool, {
  fdeName, networkName, subnet, status, dockerMessage, log = console,
} = {}) {
  if (!pool || typeof pool.query !== 'function') return;
  await pool.query(
    `INSERT INTO audit_log (actor_id, action, target, details)
     VALUES (NULL, 'fde.network_create_failed', $1, $2)`,
    [`fde:${fdeName}`, JSON.stringify({
      fde: fdeName, network: networkName, subnet, status, docker_message: dockerMessage,
    })],
  ).catch((err) => {
    log?.log?.(`[provisioner] audit network_create_failed 写入失败（忽略）：${String(err?.message ?? err)}`);
  });
}

// ---------------------------------------------------------------------------
// issue #958：docker 的地址空间是宿主全局的 —— 分配前看现场，建网后还能换段重试
// ---------------------------------------------------------------------------

/**
 * #958 A：取「docker 实际在用的段」（`docker.listNetworks()` 不带 filters = 全部网络）。
 *
 * 为什么必须问 docker、不能只信库：`fde_networks` 只记得**本平台**建的网络，而 docker 的地址
 * 空间是宿主全局的——另一个平台栈、残留网络、手工建的段都不在库里。分到那些段上，docker
 * 直接回 403（`invalid pool request: Pool overlaps with other one on this address space`，已实测
 * 复现），开户当场失败 ⇒ 「库里已占」只是 docker 地址空间的一个**子集**。
 *
 * 降级口径（和 `reconcileOnce` 的孤儿网络快照同一个口径：读不到就当成空，不把手上的活弄挂）：
 * `listNetworks` 抛错或非 200 **不许**让开户失败——docker 是开户的依赖，不是子网分配的前提；
 * 退回到「只用 `config.reservedSubnets`」+ 一行 warn（真撞上还有 #958 B 的换段重试兼底）。
 *
 * 形状过滤：只留 `a.b.c.d/nn` 形态——`ipam.parseCidr` 只认 IPv4，把 IPv6 段传下去会直接抛错
 * （真宿主上会出现 IPv6 段）；而 IPv6 与 IPv4 池本就不可能重叠，丢掉不损失任何判定。
 */
export async function dockerInUseSubnets(docker, { log = console } = {}) {
  let res = null;
  let failure = null;
  try {
    res = await docker.listNetworks();
  } catch (err) {
    failure = String(err?.message ?? err);
  }
  if (!failure && res?.status !== 200) failure = `HTTP ${res?.status}`;
  if (failure) {
    log.warn?.(`[provisioner] docker listNetworks 不可用（${failure}）：IPAM 降级为只用 config.reservedSubnets 分配`);
    return [];
  }
  const out = [];
  for (const net of res.data ?? []) {
    // 一个网络的 IPAM.Config 可以有多条，也可能整个缺失（host/none）。
    for (const cfg of net?.IPAM?.Config ?? []) {
      const subnet = typeof cfg?.Subnet === 'string' ? cfg.Subnet.trim() : '';
      if (subnet && /^\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}$/.test(subnet)) out.push(subnet);
    }
  }
  return out;
}

/**
 * #958 B：进程内的「刚被 docker 判为 overlap 的段」黑名单。
 *
 * 只在**本进程**有效，**进程重启即失效——够用**：跳进程的真相本来就有两路在供（`fde_networks`
 * 与 `dockerInUseSubnets` 的现场），黑名单只管一件事：别让同一个进程里的下一次开户再一头撞回
 * 同一个刚被证明有坑的段（那种段通常是别人家的网络，短时间内不会消失）。
 * 容量上限 + FIFO 淘汰：`Set` 保持插入序，超限挤掉最早进来的（越老的段越可能已被回收）。
 */
const SUBNET_OVERLAP_BLACKLIST_LIMIT = 64;
const subnetOverlapBlacklist = new Set();

/** 把一个刚被 docker 判为 overlap 的段拉黑（重复上报 ⇒ 重新排队，保持 FIFO 语义）。 */
export function noteSubnetOverlap(subnet) {
  if (!subnet) return subnetOverlapBlacklist.size;
  subnetOverlapBlacklist.delete(subnet);
  subnetOverlapBlacklist.add(subnet);
  while (subnetOverlapBlacklist.size > SUBNET_OVERLAP_BLACKLIST_LIMIT) {
    subnetOverlapBlacklist.delete(subnetOverlapBlacklist.values().next().value);
  }
  return subnetOverlapBlacklist.size;
}

/** 黑名单快照（每轮分配重取一次：上一轮刚拉黑的段立即生效）。 */
export function listSubnetOverlapBlacklist() {
  return [...subnetOverlapBlacklist];
}

/** 清空黑名单（测试隔离用：模块级状态会跳用例串味）。 */
export function resetSubnetOverlapBlacklist() {
  subnetOverlapBlacklist.clear();
}

/** #958 B：overlap 换段重试的上限——**只重试一次**，不无限重试。 */
const MAX_NETWORK_OVERLAP_RETRY = 1;

/** 生成 per-container token（原文只注入容器 env，DB 只存哈希，issue #12）。 */
export function generateRunnerToken() {
  const token = crypto.randomBytes(32).toString('base64url');
  return { token, tokenHash: hashToken(token) };
}

/** 从 Docker inspect 返回的 Config.Env 中读取 ERIX_STATION_TOKEN 原文（用于对账校验 hash 一致）。 */
export function readContainerEnv(inspectData, key = 'ERIX_STATION_TOKEN') {
  const env = inspectData?.Config?.Env ?? [];
  const prefix = `${key}=`;
  const line = env.find((e) => typeof e === 'string' && e.startsWith(prefix));
  return line ? line.slice(prefix.length) : null;
}

/**
 * 确保 FDE 容器存在并 running（不存在则创建+启动）。
 * @param opts.runnerToken 可选：单点生成的 token 原文；不传则内部新生成。
 * 返回 { created, started, id, token, envToken }（envToken = 容器内实际 ERIX_STATION_TOKEN 原文，供对账校验）。
 *
 * #677 P3 第七批：建容器那一刻**现读** delegate 三格（`resolveDelegateEnv`）并把结果递给
 * `buildContainerConfig` ⇒ 管理台改完，下一个新建的容器就拿新值（已在跑的容器要重建才生效）。
 * `pool`/`config` 是可选的（旧调用方与单测不传 ⇒ 热读落到 env/默认，不抛）；但生产调用方
 * （`reconcileOnce` / `onboardFde`）**都递**，否则 DB 那一档就读不到。
 * `resolveDelegateEnvValues` 是单测注入缝（钉「注进容器的值 == 现读的值」，不靠真库）。
 */
/**
 * issue #960：把「proxy 镜像的白名单缺这条平台挂载点」从一段原始 403 里认出来。
 *
 * 只在**目的地址恰好是 `JAIL_MOUNTS` 里的固定容器目标**时才认（`/run/erix/git`、`/run/erix/skills`）：
 * 那种地址不可能是用户写错的（用户碰不到 `containerFixed`），只可能是**放行方**（proxy）不认识它。
 * 认出来的两种 reason 形状（都是 proxy `validateContainerDest` / bind 校验的原文）：
 * - `bind destination not under container home: <dest>`
 * - `bind mode must be "rw" or empty: <src>:<dest>:<mode>`
 *
 * @returns {{dest: string}|null}
 */
export function detectStaleProxyMount(data) {
  if (!data || typeof data !== 'object') return null;
  if (data.error !== 'create_policy_denied') return null;
  const reasons = Array.isArray(data.reasons) ? data.reasons : [];
  const fixedDests = JAIL_MOUNTS.map((m) => m.containerFixed).filter((d) => typeof d === 'string');
  for (const reason of reasons) {
    if (typeof reason !== 'string') continue;
    const dest = parseReasonDest(reason);
    // ⚠ **精确相等**，不是 `includes`（评审 `cp-2611300653-xz8wnu` 必修）：
    // `/run/erix/skills-extra` 这种带后缀的目的地不该被当成 `/run/erix/skills`——前缀碰撞
    // 在 #951 的端口主机名判据上已经咬过一次（`alice-p` vs `alice`），别重犯。
    if (dest && fixedDests.includes(dest)) return { dest };
  }
  return null;
}

/**
 * 从一条 proxy 的 reason 里**解析出目的地址**（解析不出来就回 null，绝不做子串猜）。
 *
 * 两种形状（proxy `server.js` 的原文）：
 * - `bind destination not under container home: /run/erix/skills`
 * - `bind mode must be "rw" or empty: /host/src:/run/erix/skills:ro`
 */
function parseReasonDest(reason) {
  const m1 = /^bind destination not under container home: (\S+)$/.exec(reason);
  if (m1) return m1[1];
  // `<src>:<dest>[:<mode>]`，src / dest 都是绝对路径（不含冒号），mode 是**闭集** `ro|rw`（可缺省）。
  // ⚠ mode 段不能写成 `\w*`（评审 `cp-2611300704-xc4awm` 必修）：那样 `/run/erix/skills:foo` 会被
  // 拆成「dest=/run/erix/skills + mode=foo」⇒ 一个**带冒号的路径**被误认成固定目标。proxy 只认
  // `ro`/`rw`（`bind mode must be "rw" or empty` 这条 reason 自己就说明了），所以这里也照闭集收窄。
  const m2 = /^bind mode must be "[^"]*" or empty: \/[^:]+:(\/[^:]+)(?::(?:ro|rw))?$/.exec(reason);
  if (m2) return m2[1];
  // #1253：旧 proxy 不认识全局宿主源（宿主 CA 库不在用户空间下）⇒ 走的是源越界那条 reason，
  // 里面没有 dest。**只有源恰为宿主 CA 库时才认成 `/run/station/ca`**（其它越界源是真问题，不是镜像旧了）。
  const m3 = /^bind source not under this FDE's user space: (\S+)$/.exec(reason);
  if (m3) return path.resolve(m3[1]) === HOST_CA_SOURCE ? HOST_CA_DEST : null;
  return null;
}

export async function ensureFdeContainer(docker, opts, {
  log = console, pool = null, config = null, env = process.env, now = Date.now,
  resolveDelegateEnvValues = resolveDelegateEnv,
  resolveFdeEnvValues = resolveFdeEnv,
} = {}) {
  const { containerName } = opts;
  const existing = await docker.inspectContainer(containerName);
  if (existing.status === 200) {
    const status = existing.data?.State?.Status;
    let started = false;
    if (status !== 'running') {
      const r = await docker.startContainer(containerName);
      // issue #404：**409 是 Docker 在说「它已经在跑了」**——这正是本函数要的终态，不是故障。
      // 原先只认 204/304，于是并发（reconcile 与 provision-fde 同时动同一个名字）时赢的那一方
      // 会拿到 409 并抛错，reconcile 因此每轮抱怨一条 `start container … failed: HTTP 409`，
      // 把真故障淹在噪音里。started 保持 false：我们确实没有把它"启动起来"，它本来就在跑。
      if (r.status !== 204 && r.status !== 304 && r.status !== 409) {
        throw new Error(`start container ${containerName} failed: HTTP ${r.status}`);
      }
      started = r.status !== 409;
    }
    // issue #404：adopt 路径必须把容器**实际**在跑的镜像引用带出去，供调用方把账写对
    //（写"期望值"是另一种说谎：容器可能是上一个版本遗留的）。
    // PR #1387 评审 S6：存量容器（早于 #1244 切片 6 建立）缺 projects_ro ro bind 时不再静默——
    // 每轮 adopt 一条 warn，把「主管只读 run 会在容器内响亮失败」提前落到日志面。
    if (!containerHasProjectsRoBind(existing.data)) {
      log.warn?.(`[provisioner] ${containerName} 缺 ${PROJECTS_RO_DEST} ro bind（存量容器未重建）：主管只读 run 会在容器内因 cwd 不存在而响亮失败，一次性销毁重建步骤见 shared/jail-mounts.js 的 PROJECTS_RO_DEST 注记`);
    }
    return {
      created: false,
      started,
      id: existing.data?.Id ?? null,
      token: null,
      envToken: readContainerEnv(existing.data),
      image: existing.data?.Config?.Image ?? existing.data?.Image ?? null,
    };
  }
  if (existing.status !== 404) {
    throw new Error(`inspect container ${containerName} failed: HTTP ${existing.status}`);
  }

  // F6：单点生成——onboard 传入的 token 与 DB hash 同源；未传入则此处生成（reconcile 重建路径）。
  const token = opts.runnerToken ?? generateRunnerToken().token;
  // #677 P3 第七批：三格在**建容器这一刻**现读（不是启动快照）：位置就在此处——`body.Env` 算出来之前。
  // 三格各自一份热读实例（各自缓存与在飞槽）⇒ 这里是**三趟**读；`createHotReader` 的在飞合并只发生在
  // **同一格**的并发调用之间（槽按 pool 分键），不同格之间不合并发 SQL。建容器是低频路径，压成一趟
  // 要改 `createHotReader` 的共用读，属跨批复用改造，本批没动。
  const delegateEnv = await resolveDelegateEnvValues({ pool, config, env, log, now });
  // #677 P3 第八批：FDE env 旋钮 7 格同样在建容器这一刻现读（DB > env（过闸）> registry 默认）。
  const fdeEnv = await resolveFdeEnvValues({ pool, config, env, log, now });
  const body = buildContainerConfig({
    ...opts,
    env: [...(opts.env ?? []), `ERIX_STATION_TOKEN=${token}`, `ERIX_FDE_NAME=${opts.fdeName}`],
    delegateEnv,
    fdeEnv,
  });
  const created = await docker.createContainer(body, containerName);
  if (created.status === 409) {
    // 并发下另一 reconcile/onboard 已创建同名容器 → 视为已存在，回退到 ensure running。
    const now = await docker.inspectContainer(containerName);
    if (now.status === 200) {
      const status = now.data?.State?.Status;
      if (status !== 'running') await docker.startContainer(containerName);
      return { created: false, started: status !== 'running', id: now.data?.Id ?? null, token: null, envToken: readContainerEnv(now.data) };
    }
  }
  if (created.status !== 201) {
    // issue #960：`create_policy_denied` 最常见的**运维**成因是「**钉住的 proxy 镜像早于**某次 jail
    // mount 改动」——代码里加了挂载点，镜像里的白名单没有它 ⇒ 建容器时被字段级 allowlist 拒。
    // 原始 403 只回一段 `reasons[]`，看不出该去动哪个旋钮（活栈实测：开户第一步就撞，而 `reasons`
    // 里写着 `bind destination not under container home: /run/erix/skills`，没人会想到是镜像版本）。
    // 这里把它识别成 `proxy_image_stale` 并给出**可执行**的下一步；其余 403 原样抛出。
    const stale = detectStaleProxyMount(created.data);
    if (stale) {
      const err = new Error(
        `create container ${containerName} failed: HTTP ${created.status} ` +
        `code=proxy_image_stale mount=${stale.dest} ` +
        `（钉住的 proxy 镜像里没有这条平台挂载点的白名单：重建镜像并提 STATION_DOCKER_PROXY_IMAGE 的 pin；` +
        `原始响应：${JSON.stringify(created.data)}）`,
      );
      err.code = 'proxy_image_stale';
      err.mount = stale.dest;
      throw err;
    }
    throw new Error(`create container ${containerName} failed: HTTP ${created.status} ${JSON.stringify(created.data)}`);
  }
  const id = created.data?.Id;
  const started = await docker.startContainer(id ?? containerName);
  if (started.status !== 204 && started.status !== 304) {
    throw new Error(`start container ${containerName} failed: HTTP ${started.status}`);
  }
  log.log?.(`[provisioner] container created: ${containerName} (${id})`);
  // issue #404：新建路径的"实际镜像"就是我们传进去的那个引用（body.Image），照样带出去——
  // 让调用方只有一条写法：拿 res.image 写账，不必自己区分 created/adopt。
  return { created: true, started: true, id, token, envToken: token, image: body?.Image ?? opts.image ?? null };
}

/** 停止并删除 FDE 容器（404 视为已删）。返回 { ok, stopped, removed }（F9：删除失败时 ok=false，供调用方保留 desired state）。 */
export async function removeFdeContainer(docker, containerName, { log = console } = {}) {
  const stop = await docker.stopContainer(containerName).catch((e) => ({ status: 500, error: e }));
  if (stop.status !== 204 && stop.status !== 304 && stop.status !== 404) {
    log.warn?.(`[provisioner] stop ${containerName} returned ${stop.status}`);
  }
  const rm = await docker.removeContainer(containerName).catch((e) => ({ status: 500, error: e }));
  if (rm.status !== 204 && rm.status !== 404) {
    log.warn?.(`[provisioner] rm ${containerName} returned ${rm.status}`);
  }
  return {
    ok: rm.status === 204 || rm.status === 404,
    stopped: stop.status === 204 || stop.status === 304 || stop.status === 404,
    removed: rm.status === 204 || rm.status === 404,
  };
}

/** 删除 FDE 网络（404 视为已删；不删仍被容器占用的网络）。返回 { ok, removed }。 */
export async function removeFdeNetwork(docker, networkName, { log = console } = {}) {
  const rm = await docker.removeNetwork(networkName).catch((e) => ({ status: 500, error: e }));
  if (rm.status !== 204 && rm.status !== 404) {
    log.warn?.(`[provisioner] rm network ${networkName} returned ${rm.status}`);
  }
  return { ok: rm.status === 204 || rm.status === 404, removed: rm.status === 204 || rm.status === 404 };
}

// ---------------------------------------------------------------------------
// DB 是状态真相：对账 / onboarding / offboarding
// ---------------------------------------------------------------------------

/** 该 FDE 应「有容器」的 desired state（fde_networks allocated/active + user 活 + fde_name）。
 *  issue #185：`awaiting_credential` 也是「活」状态（工位/容器/工作区都在，只是 Git 凭据待补），
 *  必须留在期望集内——否则删/换凭据把状态翻成 `awaiting_credential` 时，reconcileOnce 会把既有容器
 *  判为 orphan 删除重建（正在跑的 run 被杀）。口径与 materializer（#183）、llm.js:650、下方 onboard 一致。
 *  **`disabled` 仍必须排除**：offboarding 后不该再保容器（容器应被当孤儿清掉）。 */
export async function readFdeDesired(pool) {
  const r = await pool.query(
    `SELECT u.id AS user_id, u.fde_name,
            n.subnet, n.gateway, n.network_name,
            c.id AS container_id, c.container_name, c.status AS container_status,
             (SELECT t.token_hash FROM api_tokens t
                WHERE t.container_id = c.id AND t.kind = 'container' AND t.revoked_at IS NULL
                ORDER BY t.created_at DESC LIMIT 1) AS active_token_hash
       FROM users u
       JOIN fde_networks n ON n.fde_id = u.id AND n.state IN ('allocated', 'active')
       LEFT JOIN containers c ON c.user_id = u.id
      WHERE u.status IN ('active', 'awaiting_credential') AND u.fde_name IS NOT NULL
      ORDER BY n.subnet`,
  );
  return r.rows;
}

/** 该 FDE 的主容器 IP = gateway+1（.2，topology §3）。 */
export function fdeContainerIp(subnet) {
  const parsed = parseCidr(subnet);
  return intToIp((parsed.base + 2) >>> 0);
}

/** per-fde advisory lock：串行化同一 FDE 的 Docker 变更（provision/reconcile/deprovision），F7/F10。
 *  单测 fake pool 无 connect 时跳过（进程内互斥仍靠 ON CONFLICT / 409）。 */
async function withFdeLock(pool, fdeName, fn, { requireLock = false } = {}) {
  let client;
  try {
    client = await pool.connect();
  } catch {
    // requireLock（评审 major）：孤儿网络清理的安全性依赖本锁——连接失败时**跳过**比无锁执行安全
    // （无锁执行会与 onboard/deprovision 并发，TOCTOU 防护失效）。默认保持旧 fallback 语义。
    if (requireLock) throw new Error(`fde lock ${fdeName}: pool connect failed (requireLock)`);
    return fn();
  }
  const key = `fde:${fdeName}`;
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
    return await fn();
  } finally {
    await client.query('SELECT pg_advisory_unlock(hashtext($1))', [key]).catch(() => {});
    client.release();
  }
}

/** Hold the same per-FDE lock used by provisioning while an offboarding workflow runs. */
export async function withFdeProvisioningLock(pool, fdeName, fn) {
  return withFdeLock(pool, fdeName, fn, { requireLock: true });
}

/** #1339 评审阻断项 2：把一个回调跑在**同一个数据库事务**里。
 *  - `pool.connect` 不存在（只实现 query 的测试替身）⇒ 退化直调 `pool.query`（无事务）；
 *  - `pool.connect` 存在 ⇒ BEGIN / fn(client) / COMMIT，失败 ROLLBACK 后重抛；
 *    **connect 本身报错（池耗尽/DB 不可达）原样抛出不退化**（#1339 复审阻断项：退化会让
 *    写 containers 与吊销/插入 api_tokens 散成多条独立语句，原子性失效、旧令牌可能继续有效）。
 * @param fn 接一个带 .query 的查询面（client 或直调门面）。
 */
async function runInTx(pool, fn) {
  if (typeof pool.connect !== 'function') {
    return fn({ query: (text, params) => pool.query(text, params) });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* 撤销失败不掩盖原错 */ }
    throw err;
  } finally {
    client.release?.();
  }
}

/** #1339 评审阻断项 2：事务化地「写 containers 行 + 吊销旧容器令牌 + 插新容器令牌」。
 * writeContainer(q) 在事务内写 containers（INSERT/UPDATE），返回 { containerId, ownerUserId }；
 * 拿到 containerId 后同事务内 revokeContainerTokens + mintToken(kind='container')。
 * 拿不到 containerId（旧 fake 不回 RETURNING）⇒ 只写 containers、不双写（与旧行为一致）。
 * @returns {Promise<string|null|undefined>} 容器 id（供调用方记录）。
 */
async function writeContainerTokenTx(pool, { userId, tokenHash, writeContainer }) {
  return runInTx(pool, async (q) => {
    const { containerId, ownerUserId } = await writeContainer(q);
    if (containerId) {
      await revokeContainerTokens(q, { containerId });
      await mintToken(q, { userId: ownerUserId ?? userId, name: null, tokenHash, kind: 'container', containerId });
    }
    return containerId;
  });
}

/** 同步 upsert containers 行（F7/F8：ON CONFLICT 幂等），消除 DB/容器分裂。
 * #1345 切片 0c（contract）：旧列 runner_token_hash/token_generation/rotated_at 已由迁移 0079 删除；
 * 令牌真值在 api_tokens（writeContainerTokenTx 同事务吊销旧 kind='container' 行 + 插新行，即轮换）。
 * RETURNING id, user_id 供拿回容器号（ON CONFLICT 两条分支都回行）。 */
async function upsertContainerRow(pool, { userId, fdeName, containerName, tokenHash, image, agentVersion }) {
  // #1339 评审阻断项 2：写 containers 行 + 吊销旧容器令牌 + 插新行放同一事务（runInTx）。
  // #1345：containers 不再写令牌列，tokenHash 仅供事务内 mintToken 写 api_tokens。
  // RETURNING id,user_id 供拿回容器号（ON CONFLICT 两分支都回行）。
  await writeContainerTokenTx(pool, {
    userId,
    tokenHash,
    writeContainer: async (q) => {
      const res = await q.query(
        `INSERT INTO containers (user_id, fde_name, container_name, status, image, agent_version)
         VALUES ($1, $2, $3, 'creating', $4, $5)
         ON CONFLICT (fde_name) DO UPDATE SET
           container_name = EXCLUDED.container_name,
           status = 'creating',
           revoked_at = NULL,  -- issue #22 F1：deprovision→重新 provision 的同一行必须清吊销标记，否则新 agentd 永久 401 DOA
           image = EXCLUDED.image,
           agent_version = EXCLUDED.agent_version,
           updated_at = now()
         RETURNING id, user_id`,
        [userId, fdeName, containerName, image, agentVersion],
      );
      const row = res.rows?.[0];
      return { containerId: row?.id, ownerUserId: row?.user_id };
    },
  });
}

/**
 * 对账一轮：① DB 说该有而 Docker 没有 → 重建；② Docker 多出孤儿容器 → 按策略删除 + 告警。
 * 容器状态回写 DB（running/stopped/removed）。返回统计供测试/观测。
 */
export async function reconcileOnce(pool, config, { docker, log = console } = {}) {
  // F9：本栈所有权 id——孤儿清扫只清 station.stack === stackId 的资源（无标签视为 default）。
  const stackId = config.stackId ?? 'default';
  const desired = await readFdeDesired(pool);
  const stats = { ensured: 0, rebuilt: 0, orphansRemoved: 0, orphanNetworksRemoved: 0, statusUpdates: 0 };

  for (const row of desired) {
    const fdeName = row.fde_name;
    const containerName = `fde-${fdeName}`;
    const networkName = row.network_name;
    const subnet = row.subnet;
    const gateway = row.gateway;
    const ip = fdeContainerIp(subnet);

    try {
      await withFdeLock(pool, fdeName, async () => {
        // F10：锁内重新确认仍是 desired（deprovision 可能已 release，旧快照不再重建）。
        const still = await pool.query(
          `SELECT 1 FROM fde_networks WHERE fde_id = $1 AND state IN ('allocated','active')`,
          [row.user_id],
        );
        if (still.rows.length === 0) return;

        ensureUserSpaceMountDirs({
          userSpaceRoot: config.userSpaceRoot,
          fdeName,
          uid: config.fdeUid ?? 1000,
          gid: config.fdeGid ?? 1000,
          log,
        });
        // #953 B：建网络失败时写审计并原样重抛（与 `onboardFde` 同一 helper，见上）
        try {
          await ensureFdeNetwork(docker, { name: networkName, subnet, gateway, fdeName, stackId, log });
        } catch (netErr) {
          if (netErr.code === 'network_create_failed') {
            await auditNetworkCreateFailure(pool, {
              fdeName, networkName, subnet,
              status: netErr.status, dockerMessage: netErr.docker_message, log,
            });
          }
          throw netErr;
        }

        const opts = {
          fdeName,
          containerName,
          image: config.fdeImage,
          // #404 结案：版本的真相在镜像里，这里只把"显式钉值"当 override 传下去（默认 null）。
          agentVersion: config.fdeAgentVersion ?? null,
          cmd: config.fdeCmd,
          networkName,
          ip,
          gateway,
          baseDomain: config.baseDomain,
          llmHost: config.llmHost,
          portalPublicBaseUrl: config.portalPublicBaseUrl,
          userSpaceRoot: config.userSpaceRootHost, // F3：bind source 用宿主路径（与容器内 userSpaceRoot 解耦）
          memoryLimit: config.fdeMemoryLimit,
          runUser: config.fdeDevUser ?? null, // F5：生产留空（镜像 entrypoint 降权）；dev 用 FDE_DEV_USER 兜底
          stackId, // F9：创建即打 station.stack 所有权标签
        };

        // #677 P3 第七批：`pool`/`config` 递下去 ⇒ `ensureFdeContainer` 建容器时才能现读 delegate 三格。
        let res = await ensureFdeContainer(docker, opts, { log, pool, config });

        // F6：容器 env token 与 DB hash 必须一致；缺失/失配 → 重建。
        const dbHash = row.active_token_hash;
        if (!res.created && (res.envToken == null || !dbHash || hashToken(res.envToken) !== dbHash)) {
          await removeFdeContainer(docker, containerName, { log });
          res = await ensureFdeContainer(docker, opts, { log, pool, config });
        }

        if (res.created) {
          // F8：对账创建容器时同步 upsert containers 行（含 token hash），消除 DB/容器分裂。
          await upsertContainerRow(pool, {
            userId: row.user_id,
            fdeName,
            containerName,
            tokenHash: hashToken(res.token),
            image: config.fdeImage,
            agentVersion: config.fdeAgentVersion ?? 'dev',
          });
          stats.rebuilt += 1;
        } else {
          // issue #404：adopt（容器已存在、本轮没创建）同样要让账跟上**实际**镜像。
          // PR #1394 评审 BLOCKER（择 A 案）：**有差异才写**。此前这条每拍无条件执行（空闲退避下也是
          // ≤15s 一拍），`updated_at` 年龄恒 ≤15s < 心跳新鲜度阈值 60s ⇒ 「这行什么时候真变过」被对账
          // 刷成噪音，platform-watchdog `agent_dead` 的启动宽限谓词（`updated_at < cutoff`，见
          // platform-watchdog.js 文件头）永远成立不了 ⇒ agent 真死也静音——恰在最该报警处失声。
          // 口径逐字照 internal.js 心跳写面的 `agent_version IS DISTINCT FROM`（「同值不写，否则 15s
          // 一次的心跳会把 updated_at 刷成噪音」）。右侧重复 SET 表达式 `COALESCE($2, image)`：$2 为空
          // ⇒ 新值即旧值 ⇒ 不触发、不写。
          await pool.query(
            `UPDATE containers SET image = COALESCE($2, image), updated_at = now()
              WHERE user_id = $1 AND status <> 'removed'
                AND image IS DISTINCT FROM COALESCE($2, image)`,
            [row.user_id, res.image ?? null],
          );
          // #1339 评审阻断项 2：adopt（本轮没创建）也要幂等补上统一令牌——迁移前旧容器 /
          // 之前双写失败的容器会一直缺 kind='container' 的 api_tokens 行。进 adopt 分支意味着
          // 容器 env token 与 dbHash 一致（否则上方已重建），故用 dbHash 作当前令牌 hash。
          if (row.container_id && dbHash) {
            await runInTx(pool, (q) => ensureContainerToken(q, {
              containerId: row.container_id, userId: row.user_id, tokenHash: dbHash,
            }));
          }
          if (res.started) {
            // PR #1394 评审复核：这条也刷 updated_at，但它只在**本轮真的把容器启动起来**时执行
            // （ensureFdeContainer 的 started=true 要求 inspect 非 running 且 start 拿到 204/304；
            // 409「本来就在跑」不算）⇒ 是真实状态变化的时刻，不是每拍噪音，宽限信号语义正确，不加守卫。
            await pool.query(
              `UPDATE containers SET status = 'running', updated_at = now()
                WHERE user_id = $1 AND status <> 'removed'`,
              [row.user_id],
            );
            stats.statusUpdates += 1;
          }
        }
        // 兑底：确保 status 收敛到 running。
        // PR #1394 评审复核：这条谓词自带守卫——`status IN ('creating','stopped','exited')` 命中即
        // 状态真的在收敛；已是 running 的行不命中 ⇒ 空闲拍 rowCount=0，不刷 updated_at。
        await pool.query(
          `UPDATE containers SET status = 'running', updated_at = now()
            WHERE user_id = $1 AND status IN ('creating','stopped','exited')`,
          [row.user_id],
        );
        stats.ensured += 1;
      });
    } catch (err) {
      log.warn?.(`[provisioner] reconcile fde=${fdeName} failed: ${err.message}`);
    }
  }

  // 审计 #36-3：孤儿判定改用**重新读取**的 desired 快照（此前用循环开始前的快照）——缩小
  // 「窗口内 onboard 的新容器被误删」与「deprovision 残留容器多等一轮」的抖动窗口。仍非严格锁内，
  // 属最终一致（残余记 #36）。
  const orphanDesired = await readFdeDesired(pool);
  const freshContainerNames = new Set(orphanDesired.map((r) => `fde-${r.fde_name}`));
  const freshNetworkNames = new Set(orphanDesired.map((r) => r.network_name));

  // 孤儿容器：带 station.managed 标签、但不在 desired 容器集合 → 删除 + 告警。
  const listed = await docker.listContainers({ label: ['station.managed=true'] }).catch(() => ({ status: 200, data: [] }));
  for (const c of listed.data ?? []) {
    const name = (c.Names?.[0] || '').replace(/^\//, '');
    if (!name.startsWith('fde-')) continue;
    if (freshContainerNames.has(name)) continue;
    // F9：只清本栈孤儿——station.stack 缺失视为 default（既有资产兼容）；异栈标签一律跳过。
    if (((c.Labels ?? {})['station.stack'] ?? 'default') !== stackId) continue;
    log.warn?.(`[provisioner] orphan container detected: ${name} (removing)`);
    await pool.query(
      `INSERT INTO audit_log (actor_id, action, target, details)
       VALUES (NULL, 'container.orphan_removed', $1, $2)`,
      [name, JSON.stringify({ reason: 'docker has managed container not present in DB desired state' })],
    ).catch(() => {});
    const rm = await removeFdeContainer(docker, name, { log }).catch(() => ({ ok: false }));
    if (rm.ok) {
      stats.orphansRemoved += 1;
      // F-B（审计 #34）：自愈收尾——容器已删，把对应 DB 行收敛为 removed（否则 status 停在 running，
      // 「DB 是状态真相」在失败路径上不成立）。deprovision 删除失败后的残留容器走的正是这条路
      // （前置事务已吊销 token 并释放网段 → 该 FDE 已不在 desired → 下一轮即被此处清理）。
      await pool.query(
        `UPDATE containers c SET status = 'removed', updated_at = now()
           FROM users u
          WHERE c.user_id = u.id AND u.fde_name = $1 AND c.status <> 'removed'`,
        [name.replace(/^fde-/, '')],
      ).catch(() => {});
    }
  }

  // 孤儿网络（审计 #36-1）：带 station.managed 标签、不在 desired 的 fde-* 网络 → 删除。
  // 背景：deprovision 的前置事务先释放网段（该 FDE 离开 desired），若删网络失败则残留——容器有孤儿
  // 分支自愈，**网络此前没有任何清理路径**；残留网络会让同 FDE re-onboard 时 allocateNetwork 分配
  // 新 subnet，而残留网络的旧 subnet 触发 assertNetworkContract 失配 → re-onboard 被阻断（需人工删）。
  // 安全性：只删不在 desired 的网络；仍被容器使用的网络 docker 会拒绝删除（记 warn，不重试风暴）。
  const nets = await docker.listNetworks({ label: ['station.managed=true'] })
    .catch(() => ({ status: 200, data: [] }));
  for (const n of nets.data ?? []) {
    const name = n?.Name;
    if (!name || !name.startsWith('fde-')) continue;
    if ((n?.Labels ?? {})['station.managed'] !== 'true') continue;
    // F9：只清本栈孤儿网络——station.stack 缺失视为 default；异栈标签一律跳过。
    if (((n?.Labels ?? {})['station.stack'] ?? 'default') !== stackId) continue;
    if (freshNetworkNames.has(name)) continue;
    // 审计 #37 评审（TOCTOU）：快照可能过期——onboardFde 持 FDE 锁期间创建的网络不能凭旧快照判死。
    // 与 deprovision/onboard 同锁串行化，并**锁内重读** desired 二次确认后才删。
    const fdeName = name.replace(/^fde-/, '');
    try {
      await withFdeLock(pool, fdeName, async () => {
        const still = await pool.query(
          `SELECT 1 FROM fde_networks n
            JOIN users u ON u.id = n.fde_id
           WHERE u.fde_name = $1 AND n.state IN ('allocated', 'active')`,
          [fdeName],
        );
        // （requireLock：连接失败时上方抛错 → 外层 catch 跳过该网络，本轮不清理）
        if (still.rows.length > 0) return; // 锁内确认：已是 desired → 不删
        log.warn?.(`[provisioner] orphan network detected: ${name} (removing)`);
        await pool.query(
          `INSERT INTO audit_log (actor_id, action, target, details)
           VALUES (NULL, 'network.orphan_removed', $1, $2)`,
          [name, JSON.stringify({ reason: 'managed network not present in DB desired state' })],
        ).catch(() => {});
        const rm = await removeFdeNetwork(docker, name, { log });
        if (rm.ok) stats.orphanNetworksRemoved += 1;
      }, { requireLock: true });
    } catch (err) {
      log.warn?.(`[provisioner] orphan network ${name} cleanup failed: ${err.message}`);
    }
  }

  return stats;
}

// issue #1001：provisioner 以前无事务助手（所有写走 pool.query）。只为「最后一名 active admin」
// 护栏引入与仓内既有实现（market.js / offboarding.js）**同形**的 withTransaction——只包下面那一条
// UPDATE，**不把整个 onboardFde 流程包进事务**（副作用面太大）。
async function withTransaction(pool, work) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await work(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* 连接已断，回滚失败不改写原始错误 */ }
    throw e;
  } finally {
    client.release();
  }
}

/** onboarding：分配子网（IPAM）→ 可选配置 Git host → 建网络 + 容器。幂等。 */
export async function onboardFde(pool, config, {
  fdeName, gitHostId = null, previousTokenRef = null, docker, log = console,
} = {}) {
  return withFdeLock(pool, fdeName, async () => {
    const stackId = config.stackId ?? 'default'; // F9：本栈所有权 id
    const user = await pool.query(
      `SELECT id, fde_name, login, status FROM users
        WHERE fde_name = $1 AND status IN ('active', 'awaiting_credential')`,
      [fdeName],
    );
    const u = user.rows[0];
    if (!u) throw new Error(`no active user with fde_name=${fdeName}`);
    const userId = u.id;

    let gitHost = null;
    let gitAccount = null;
    if (gitHostId) {
      const hostResult = await pool.query(
        `SELECT id, provider, base_url, admin_key, mode, enabled FROM git_hosts WHERE id = $1`,
        [gitHostId],
      );
      gitHost = hostResult.rows[0] ?? null;
      if (!gitHost) throw new Error('git host does not exist');
      if (!gitHost.enabled) throw new Error('git host is disabled');
      gitAccount = (await pool.query(
        `SELECT git_host_id, remote_login, token_ref FROM fde_git_accounts WHERE fde_id = $1`,
        [userId],
      )).rows[0] ?? null;
      if (gitAccount && gitAccount.git_host_id !== gitHost.id) {
        throw new Error('FDE is already assigned to another git host');
      }
    }

    // issue #1001（评审必修③）：下面「对齐 git 状态」那段（else→else 的 active→awaiting_credential）
    // 可能撞 last_admin；而它**前面**的分配网络（`allocateFdeNetwork` 走独立事务）与
    // `INSERT INTO containers` 都是**已提交**的副作用 ⇒ 409 若只在护栏事务里报，网络行/容器行已经落库。
    // 这里在分配网络**之前**做一次**只读**预判，把拒绝尽量推到副作用之前；权威判定仍在护栏事务里
    // （纵深防御，两道都保留）。与下方同条件：只有「拿不到 remote_login 也拿不到 token_ref」那一支
    // 会把 active 翻成 awaiting_credential（minted 模式与已有账户那一支只会置 active）。
    if (gitHost && gitHost.mode !== 'minted' && !(gitAccount?.token_ref || gitAccount?.remote_login)) {
      await assertNotLastActiveAdminOnDeactivate(pool, userId, { host: new URL(gitHost.base_url).host });
    }

    // #958 A：docker 的地址空间是**宿主全局**的——别的平台栈 / 残留网络 / 手工建的网段都不在
    // `fde_networks` 里 ⇒ 分配前把 docker **现场在用**的段并进 reservedSubnets（否则分到别人家的段上
    // docker 回 403 overlap，开户当场失败）。docker 调不通时 `dockerInUseSubnets` 自己降级（只留
    // `config.reservedSubnets` + 一行 warn），不拖挂开户。
    // #958 B：本进程刚被 docker 判为 overlap 的段也一并避开（每轮重取：上一轮刚拉黑的立即生效）。
    const dockerSubnets = await dockerInUseSubnets(docker, { log });
    const allocateFdeNetwork = (reallocate = false) => allocateNetwork(pool, userId, fdeName, {
      poolName: config.fdePool ?? 'default',
      reservedSubnets: [...new Set([
        ...(config.reservedSubnets ?? []),
        ...dockerSubnets,
        ...listSubnetOverlapBlacklist(),
      ])],
      reallocate, // #958 B 换段重试：不复用活跃行，换一块空闲段并改写同一行
      log,
    });
    let net = await allocateFdeNetwork();

    const containerName = `fde-${fdeName}`;
    // F6：单点 token——检查既有 DB 行与既有容器 env token 是否一致，一致则复用（幂等，不轮换）。
    const dbRow = (await pool.query(
      `SELECT id, revoked_at,
              (SELECT t.token_hash FROM api_tokens t
                 WHERE t.container_id = containers.id AND t.kind = 'container' AND t.revoked_at IS NULL
                 ORDER BY t.created_at DESC LIMIT 1) AS active_token_hash
         FROM containers WHERE user_id = $1`,
      [userId],
    )).rows[0];
    const existing = await docker.inspectContainer(containerName);
    const envToken = existing.status === 200 ? readContainerEnv(existing.data) : null;

    let token;
    let tokenHash;
    let containerId;
    let needRecreate;
    if (dbRow && existing.status === 200 && envToken && hashToken(envToken) === dbRow.active_token_hash && dbRow.revoked_at == null) {
      // 复用条件含 revoked_at IS NULL（issue #22 评审硬化）：被吊销的行即使容器/env token 侥幸
      // 一致也不得复用——authenticateContainer 对 revoked_at!=null 一律 401，复用即 DOA。
      token = envToken;
      tokenHash = dbRow.active_token_hash;
      containerId = dbRow.id;
      needRecreate = false;
      // issue #404（病根本体）：`image` 此前**只在「DB 没有行」那条 INSERT 上写一次**，此后
      // 无论换多少个镜像都不再更新 ⇒ `containers.image` 永远停在开户那一刻，运维问「这个 FDE
      // 在跑哪个 runner」只能人肉 `docker inspect`（实测：容器已是 v0.1.38 的 digest，库里还写着
      // v0.1.37 的）。复用路径就写**容器实际**的引用——期望值在这里可能是假话。
      await pool.query(
        `UPDATE containers SET image = COALESCE($2, image), updated_at = now()
          WHERE id = $1 AND status <> 'removed'`,
        [dbRow.id, existing.data?.Config?.Image ?? existing.data?.Image ?? null],
      );
      // #1339 评审阻断项 2：复用（未重建）也要幂等补上统一令牌——迁移前旧容器 / 之前双写失败的
      // 容器会一直缺 kind='container' 的 api_tokens 行。tokenHash = 当前复用的 dbRow.active_token_hash；
      // 事务化（与轮换同口径）：已有则无操作，缺则同事务内吊销旧行+插新行。
      await runInTx(pool, (q) => ensureContainerToken(q, {
        containerId: dbRow.id, userId, tokenHash: dbRow.active_token_hash,
      }));
    } else {
      ({ token, tokenHash } = generateRunnerToken());
      needRecreate = true;
      // #1339 评审阻断项 2：写 containers 行 + 吊销旧容器令牌 + 插新行放同一事务（writeContainerTokenTx）。
      // 旧列 UPDATE/INSERT 原样保留；拿不到 containerId 时只写 containers、不双写（与旧行为一致）。
      containerId = await writeContainerTokenTx(pool, {
        userId,
        tokenHash,
        writeContainer: async (q) => {
          if (dbRow) {
            await q.query(
              `UPDATE containers SET status = 'creating', revoked_at = NULL,
                  image = COALESCE($2, image), updated_at = now() WHERE id = $1`,
              // issue #404：这条 UPDATE 马上会跟一次 create（用的就是 config.fdeImage），所以此刻写
              // 期望值是真话；status='creating' 也已经把"还没起来"标了出来。
              // #1345：旧列 runner_token_hash/token_generation/rotated_at 已删 ⇒ 令牌真值只由
              // writeContainerTokenTx 写 api_tokens（吊销旧 kind='container' 行 + 插新行 = 轮换）。
              [dbRow.id, config.fdeImage ?? null],
            );
            return { containerId: dbRow.id };
          }
          const inserted = await q.query(
            `INSERT INTO containers
               (user_id, fde_name, container_name, status, image, agent_version, git_provider)
             VALUES ($1, $2, $3, 'creating', $4, $5, $6)
             RETURNING id`,
            [userId, fdeName, containerName, config.fdeImage, config.fdeAgentVersion ?? 'dev', gitHost?.provider ?? null],
          );
          return { containerId: inserted.rows[0].id };
        },
      });
    }

    ensureUserSpaceMountDirs({
      userSpaceRoot: config.userSpaceRoot,
      fdeName,
      uid: config.fdeUid ?? 1000,
      gid: config.fdeGid ?? 1000,
      log,
    });

    let accountStatus = u.status;
    if (gitHost) {
      const hostName = new URL(gitHost.base_url).host;
      if (gitHost.mode === 'minted') {
        // #399 存在性判据：不再信 token_ref 非空（那只是远端 token 的 ID，与文件真实状态零耦合），
        // 改问「平台那份文件里这一行在不在」。但判据只对**新代次运行时**成立：旧镜像容器只读
        // legacy home/.git-credentials，拿平台文件判「缺」会误重铸。旧代次下沿用旧口径（token_ref 在即算在），
        // 并顺手把存量搬进平台文件——搬了旧容器也照读 legacy，不会断（搬运幂等、token 不变）。
        const newGenRuntime = needRecreate || containerHasPlatformGitBind(existing.status === 200 ? existing.data : null);
        let credPresent = platformCredentialPresent({ config, fdeName, host: hostName });
        if (!credPresent && gitAccount?.token_ref) {
          credPresent = migrateLegacyCredential({ config, fdeName, host: hostName, log }) > 0;
        }
        let lostTokenRef = null;
        if (newGenRuntime && gitAccount?.token_ref && !credPresent) {
          lostTokenRef = gitAccount.token_ref;
          log.warn?.(`[provisioner] ${fdeName}: platform git credential line missing for ${hostName}; re-minting (revoking old token_ref=${lostTokenRef})`);
        }
        if (!gitAccount?.token_ref || lostTokenRef) {
          // #996 reactivation fix: reactivation clears fde_git_accounts.remote_login/token_ref but
          // hands back the old token_ref as previousTokenRef, so a re-employment can have NO ledger
          // row yet still be platform-owned. Ownership therefore = a ledger row is present OR we
          // hold a prior token_ref sourced from the platform's own ledger (previousTokenRef from
          // reactivation / lostTokenRef from a missing credential line). Passing Boolean(remote_login)
          // alone would make mintGitea fail such an account closed as git_login_not_platform_owned.
          const ledgerOwned = Boolean(gitAccount?.remote_login) || previousTokenRef != null || lostTokenRef != null;
          const minted = await mintGitAccount({
            provider: gitHost.provider,
            mode: gitHost.mode,
            baseUrl: gitHost.base_url,
            adminKey: gitHost.admin_key,
            login: fdeName,
            previousTokenRef: previousTokenRef ?? lostTokenRef,
            locallyRegistered: ledgerOwned,
          });
          await setGitCredential({
            pool,
            config,
            fdeName,
            host: hostName,
            username: minted.remoteLogin,
            token: minted.tokenPlaintext,
          });
          await pool.query(
            `INSERT INTO fde_git_accounts (fde_id, git_host_id, remote_login, token_ref)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (fde_id) DO UPDATE
               SET git_host_id = EXCLUDED.git_host_id, remote_login = EXCLUDED.remote_login,
                   token_ref = EXCLUDED.token_ref, updated_at = now()`,
            [userId, gitHost.id, minted.remoteLogin, minted.tokenRef],
          );
        }
        await pool.query(`UPDATE users SET status = 'active' WHERE id = $1 AND status = 'awaiting_credential'`, [userId]);
        accountStatus = 'active';
      } else {
        if (!gitAccount) {
          await pool.query(
            `INSERT INTO fde_git_accounts (fde_id, git_host_id, remote_login, token_ref)
             VALUES ($1, $2, NULL, NULL)`,
            [userId, gitHost.id],
          );
          gitAccount = { remote_login: null, token_ref: null };
        }
        if (gitAccount.token_ref || gitAccount.remote_login) {
          await pool.query(`UPDATE users SET status = 'active' WHERE id = $1 AND status = 'awaiting_credential'`, [userId]);
          accountStatus = 'active';
        } else {
          // issue #1001：active→awaiting_credential 会把 active admin 集合减一人 ⇒ 需护栏。
          // 本条以前不在事务里（pool.query）；只把这一条 UPDATE 及其护栏包进事务（不包整个流程）。
          await withTransaction(pool, async (client) => {
            // issue #1001（评审必修①）：锁序与管理台一致（先目标行 `FOR UPDATE`、后 advisory），
            // 否则与 admin.js updateUser/deleteUser（FOR UPDATE → pg_advisory_xact_lock）互等成环。
            await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [userId]);
            await lockLastAdminGuard(client);
            const r = await client.query(
              `UPDATE users SET status = 'awaiting_credential'
                WHERE id = $1 AND status = 'active' ${lastAdminGuardSql('users')}
                RETURNING id`, [userId]);
            // 0 行：护栏把目标过滤掉，或目标本就非 active（幂等）。同事务补判定区分二者：
            // 目标此刻确为唯一 active admin ⇒ 抛 last_admin（provisioner 无专错类，按本文件惯例
            // 用 plain Error + .code/.httpStatus；**http 层的 provision 端点有专支，把它映射成 409
            // `last_admin`**（http.js 的 catch 排在 `500 provision_failed` 兜底之前），而不是被扫成 500。
            // 本条 UPDATE 已回滚 ⇒ status 仍为 active；但更早在 onboardFde 里的网络分配/容器行可能已提交
            // （任何失败都有的既有形状，不是 last_admin 特有）。
            if (r.rows.length === 0) {
              const still = await client.query(
                `SELECT r.is_admin, u.status FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1`,
                [userId],
              );
              if (still.rows[0]?.is_admin === true && still.rows[0]?.status === 'active') {
                // #1031 第 4 片：这条是**手搓错误对象**（不经 AdminError 类），`en` 得自己挂上——
                //   `http.js:3092` 把它重包成 HttpError 时透传 `err.en`，缺了英文腿中文管理员就只能看英文。
                //   中文口径与 `admin.js` 的 last_admin 两条同族（「至少留一名 active admin」）。
                const err = new Error('这会让系统里没有 active 管理员，因此不能把该账号的 Git 凭据对齐到 awaiting_credential');
                err.en = 'this is the last active administrator, so aligning the git credential to awaiting_credential would leave no one in the admin console';
                err.code = 'last_admin';
                err.httpStatus = 409;
                err.details = { userId };
                throw err;
              }
            }
          });
          accountStatus = 'awaiting_credential';
        }
      }
      await pool.query(`UPDATE containers SET git_provider = $2, updated_at = now() WHERE id = $1`, [containerId, gitHost.provider]);
    }

    // #953 B（评审必修）：`onboardFde` 是**管理 API 与 CLI 的入口**，与 `reconcileOnce` 共用
    // 同一个建网函数 ⇒ 同一个失败事件必须同样落审计，否则两个入口的审计覆盖不一致。
    // #958 B：但 docker 报 overlap 不是「建网失败」这种死路，而是**分配冲突** ⇒ 把该段拉进
    // 进程内黑名单、换一块段再来一次；**只重试一次**，第二次还失败照旧抛出（不无限重试：那只会
    // 把 daemon 按在同一个坑里反复撞，还会把真故障掩盖成超时）。两种失败码都落审计——运维要能
    // 在库里看到撞的是哪一段。
    // #958 B / 评审必修：换过段 ⇒ 旧容器不许复用（见下面 `subnetChanged` 的用法）
    let subnetChanged = false;
    for (let attempt = 0; ; attempt++) {
      try {
        await ensureFdeNetwork(docker, {
          name: net.network_name, subnet: net.subnet, gateway: net.gateway, fdeName, stackId, log,
        });
        break;
      } catch (netErr) {
        if (netErr.code === 'network_create_failed' || netErr.code === 'ipam_subnet_overlap') {
          await auditNetworkCreateFailure(pool, {
            fdeName, networkName: net.network_name, subnet: net.subnet,
            status: netErr.status, dockerMessage: netErr.docker_message, log,
          });
        }
        if (netErr?.code !== 'ipam_subnet_overlap' || attempt >= MAX_NETWORK_OVERLAP_RETRY) throw netErr;
        noteSubnetOverlap(net.subnet);
        // 评审 `cp-2611300413-cmr95t` 必修：**换段之后旧容器必须重建**。
        // 理由：复用条件是「DB 行 + 容器 env token 一致」，它**不校验容器的网络配置**；
        // 而这次重试会把 `fde_networks` 那一行改写成新 subnet ⇒ 若沿用旧容器，就会出现
        // 「新网段建好了、容器还在旧网段（或挂在已消失的网络上），却报告复用成功」。
        subnetChanged = true;
        log.warn?.(`[provisioner] ${fdeName}: docker 说 ${net.subnet} 与宿主上别的网络重叠 ⇒ 拉黑该段，换段重试一次`);
        net = await allocateFdeNetwork(true);
      }
    }
    const subnet = net.subnet;
    const gateway = net.gateway;
    const ip = fdeContainerIp(subnet);
    if (needRecreate || subnetChanged) {
      // `subnetChanged`：见上面那条评审必修——换段后旧容器的网络配置与 DB 不再一致，
      // 必须重建，否则「新网段 + 旧容器」会静默地跑在错的地方。
      await removeFdeContainer(docker, containerName, { log }); // 删除失配旧容器（若有）
    }
    const res = await ensureFdeContainer(
      docker,
      {
        fdeName,
        containerName,
        image: config.fdeImage,
        // #404 结案：版本的真相在镜像里，这里只把"显式钉值"当 override 传下去（默认 null）。
        agentVersion: config.fdeAgentVersion ?? null,
        cmd: config.fdeCmd,
        networkName: net.network_name,
        ip,
        gateway,
        baseDomain: config.baseDomain,
        llmHost: config.llmHost,
        portalPublicBaseUrl: config.portalPublicBaseUrl,
        userSpaceRoot: config.userSpaceRootHost, // F3
        memoryLimit: config.fdeMemoryLimit,
        runUser: config.fdeDevUser ?? null, // F5
        stackId, // F9：创建即打 station.stack 所有权标签
        runnerToken: token,
      },
      { log, pool, config }, // #677 P3 第七批：delegate 三格要现读 DB 那一档 ⇒ pool/config 必须递下去
    );

    await pool.query(`UPDATE containers SET status = 'running', updated_at = now() WHERE id = $1`, [containerId]);

    // issue #240：开户即预分配 FDE 级预览域名，**写库与 route outbox / materialize revision 入队
    // 同一事务** ⇒ Traefik 路由与容器内 ~/.erix/ports.json 自动跟上，不再需要人工
    // enqueueFullRebuild + runMaterializerOnce（此前 port_allocations 从没被产品代码写过，手工插完
    // 之后派生链一律不动）。
    // 位置：网络与容器都已落地之后（路由的 backend 依赖本 FDE 网段）、LLM 联动之前——预览域名
    // 的正确性不依赖 LiteLLM 是否可达，LiteLLM 挂了也先把预览域名与派生链交付出。
    // 端口：issue #246 交付①——不再是固定的 4000–4009，而是**全局号池 22000–29999 里最小的未占用
    // 对齐块**（每段 10 个）；跨 FDE 不重叠由迁移 0019 的全局部分唯一索引保证（抢号失败 ⇒
    // preview_port_block_taken，整笔开户回滚，调用方重试）。
    // 幂等：部分唯一索引 + ON CONFLICT DO NOTHING ⇒ `cli.js provision-fde` 重跑只补缺口（#240 裁决 7）；
    // 重跑时块起点也从已有活行反推，不会新开一段。
    const previewPorts = await provisionFdePreviewPorts(pool, config, { fdeId: userId, fdeName, log });

    // issue #38 Phase B1：复用分支（needRecreate=false）可恢复 revoked binding；
    // 需要重建时只发布 active binding，后续 onboarding 的 llm-binding 步骤负责创建/恢复选中配置。
    // 放在容器就绪之后：LLM 路由的 ClientIP 条件依赖本 FDE 网段，先保证网络/容器落地再发布。
    // F1（Round B 评审）：参数名必须叫 fdeId——llm.js 的 syncFdeLlmBindingOnOnboard 按
    // { fdeId, fdeName, restoreRevoked } 解构，传 userId 会被静默丢弃 → fde_id=NULL → 无行命中，
    // 恢复/重发布静默 no-op。此处 userId 即该 FDE 的 users.id（= fde_llm_bindings.fde_id）。
    await syncFdeLlmBindingOnOnboard(pool, { fdeId: userId, fdeName, restoreRevoked: !(needRecreate || subnetChanged) });

    return {
      userId,
      containerId,
      networkName: net.network_name,
      subnet,
      gateway,
      containerName,
      gitProvider: gitHost?.provider ?? null,
      status: accountStatus,
      // issue #240：本次开户新写的预览域名条数（重跑时为 0 ⇒ 已齐备，派生链没动）。
      // issue #246：额外带上**分到的块**（`blockStart/blockEnd`），运维与面板都靠它看号段。
      previewPorts: {
        requested: previewPorts.requested,
        created: previewPorts.inserted.length,
        skipped: previewPorts.skipped,
        blockStart: previewPorts.blockStart,
        blockEnd: previewPorts.blockEnd,
        ports: previewPorts.ports,
      },
    };
  });
}

/**
 * offboard 时收敛该用户全部 active run（issue #33，源自 #22 评审 F6）。
 *
 * 为什么必须做：容器被删后无人上报 U2 终态；非 cancelling 的过期租约还会被 reaper 回退
 * `pending`（容器已删、无人能 claim）→ run 长期非终态；且 `sessions.js` 的 ACTIVE_RUN_STATES 会让
 * `deleteProject` 409。
 *
 * 口径**对齐 reaper A2**（internal.js reapExpiredRuns 的 cancelling 分支）：
 * `run_queue → cancelled`（清 claim 字段）＋ `runs → finished` + `termination.reason='aborted'`
 * ＋合成 `run_end`（client_event_id = `<runId>:final:run_end`，seq 用 §7.3 统一分配器）。
 * best-effort：失败只告警、不回滚已提交的吊销（安全优先）；返回合成的 run_end 供调用方推 SSE。
 */
/**
 * 锁顺序说明（评审 blocker，两轮）：三方事务必须同序才能避免 deadlock——
 *   reaper（internal.js）：runs → run_queue → chat_sessions(allocSeq)
 *   stopSession（sessions.js）：chat_sessions → runs
 *   postMessage（sessions.js）：chat_sessions → llm-binding advisory（#38 N3，与 LLM 配置写入全序）
 *                            → containers（FOR UPDATE，#37）→ runs（新插入）
 * offboard 若在一个事务里「锁 runs 再 allocSeq 锁 sessions」，与 stopSession 反序；若「先锁 sessions
 * 再锁 runs」，与 reaper 反序——**任何单事务全序都会与某一方成环**。
 * 解法：拆两步。事务 A 只按 reaper 同序（runs → queue）终态化，**不碰 sessions**；
 * run_end 合成放独立小事务 B（只碰 sessions 单行），锁持有时间极短、不与 runs 锁共存 → 无环。
 * 代价：A 与 B 之间存在「runs 已 finished 但 run_end 未合成」的毫秒级窗口——进程恰好死在中间则
 * run_end 缺失（DB 状态仍是 finished，前端刷新可见；offboard 场景罕见，记 #36 残余）。
 */
export async function terminateActiveRuns(pool, { userId, log = console } = {}) {
  // 事务 A：终态化（锁序 runs → run_queue，与 reaper 完全同序；不碰 chat_sessions）
  const runEnds = [];
  let client;
  try {
    // 连接获取也要在 best-effort 范围内（评审 major）：池耗尽/连接失败时只告警，
    // 不得让 offboard 在「token 已吊销、资源未清理」的中间态抛出。
    client = await pool.connect();
    await client.query('BEGIN');
    const active = await client.query(
      `SELECT r.id, r.session_id, q.attempts, r.status AS run_status, q.status AS queue_status,
              q.claimed_at
         FROM runs r
         JOIN run_queue q ON q.run_id = r.id
        WHERE r.session_id IN (SELECT id FROM chat_sessions WHERE user_id = $1)
          AND r.status IN ('queued', 'running', 'cancelling')
        FOR UPDATE OF r`,
      [userId],
    );
    for (const row of active.rows ?? []) {
      await client.query(
        `UPDATE run_queue SET status='cancelled', claim_token=NULL, owner_container_id=NULL,
                              lease_until=NULL, claimed_at=NULL
          WHERE run_id=$1`,
        [row.id],
      );
      await client.query(
        `UPDATE runs SET status='finished', termination='{"reason":"aborted"}'::jsonb,
                         cancel_requested_at=COALESCE(cancel_requested_at, now()), ended_at=now()
          WHERE id=$1 AND status IN ('queued', 'running', 'cancelling')`,
        [row.id],
      );
      // #346（评审 #948 必修②）：**只有「从未被领走」的那条路径**才给用户消息打「未执行」标记。
      // 判据用租约事实而不是 run 状态：`queued` 且队列行仍是 `pending`、`claimed_at` 为空
      // ⇒ 没有任何执行体会去跑它，那句输入客观上没被执行（与 `stopSession` 的
      // `cancelled_before_start` 同一口径）。`running` / `cancelling` / 已认领过的 `queued`
      // 可能已经执行了一部分，把它们判成「未执行」是撒谎 ⇒ 一律不标。
      // 必须与终态化同事务：终态落了标记没落 ⇒ 下一次 run 仍把这句话当待办重做。
      if (row.run_status === 'queued' && row.queue_status === 'pending' && row.claimed_at == null) {
        await client.query(
          `UPDATE messages SET cancelled_at = now()
            WHERE run_id = $1 AND role = 'user' AND cancelled_at IS NULL`,
          [row.id],
        );
      }
      runEnds.push({ session_id: row.session_id, run_id: row.id, attempt: Number(row.attempts ?? 1) });
      // BLOCKER-2 同族漏点：本次终态化的若是评审作业 ⇒ fail-closed 回写 release（自守卫 SQL ⇒
      // 非评审 run 恒 0 行空操作；失败不吞：吞下会让事务 aborted 后的 `COMMIT` 静默变 ROLLBACK）。
      await settlePrecheckRunOutcome(client, {
        runId: row.id, passed: false,
        note: '评审 run 已随用户停用/清空间被终止（未给出通过结论）：工位上线后重跑预检可重新入队',
      });
    }
    // issue #1362 切片 3a：`terminateActiveRuns` 的上面的查询 JOIN `run_queue` ⇒ 天然漏掉
    // `executor='portal'` 的 run（无 run_queue 行）。用户 disable/offboard 时 portal run 不能泄漏（§5.3
    // item 10）：这里补一道 portal 分支，在**同一事务**里把它们收敛为 finished + aborted（无 run_queue ⇒
    // 只改 runs）。live Worker 的 abort 是尽力而为（executor 后续 finalize 幂等，run_end 靠
    // `${runId}:final:run_end` 的 ON CONFLICT 保证只一条）。
    const portalActive = await client.query(
      `SELECT r.id, r.session_id
         FROM runs r
        WHERE r.executor = 'portal'
          AND r.status IN ('queued', 'running', 'cancelling')
          AND r.session_id IN (SELECT id FROM chat_sessions WHERE user_id = $1)
        FOR UPDATE OF r`,
      [userId],
    );
    for (const row of portalActive.rows ?? []) {
      await client.query(
        `UPDATE runs SET status = 'finished', termination = '{"reason":"aborted"}'::jsonb,
                         cancel_requested_at = COALESCE(cancel_requested_at, now()), ended_at = now()
          WHERE id = $1 AND status IN ('queued', 'running', 'cancelling')`,
        [row.id],
      );
      // §6.3/§6.6（#1362 3b）：offboard = 系统发起的 stop ⇒ 这个 run 在途的 caller 工具调用已经
      // 没有应答者了（token 刚被吊销，caller 再也拿不到 200）。CAS `pending → cancelled` + 审计与
      // 终态化**同事务**（行变更在哪、账就记在哪）；事件行留给事务 B——
      // `markPendingCallsCancelledTx` 故意不发号，才能待进这个「只锁 runs、不碰 chat_sessions」的事务。
      const cancelledCalls = await markPendingCallsCancelledTx(client, {
        sessionId: row.session_id,
        runId: row.id,
        actorId: userId,
        detail: 'user was disabled or offboarded while a caller tool call was in flight',
      });
      runEnds.push({ session_id: row.session_id, run_id: row.id, attempt: 1, cancelledCalls });
      // 同上：portal 执行体的评审 run（若有）也要 fail-closed 回写 release。
      await settlePrecheckRunOutcome(client, {
        runId: row.id, passed: false,
        note: '评审 run 已随用户停用/清空间被终止（未给出通过结论）：工位上线后重跑预检可重新入队',
      });
    }
    await client.query('COMMIT');
  } catch (err) {
    await client?.query('ROLLBACK').catch(() => {});
    // 不抛：offboard 的安全语义（token 已吊销）不因业务收敛失败而回滚。
    log.warn?.(`[provisioner] offboard terminate active runs failed (user ${userId}): ${err.message}`);
    return [];
  } finally {
    client?.release();
  }
  if (runEnds.length === 0) return [];

  // 事务 B：合成 run_end（每 run 一个小事务，只锁 chat_sessions 单行；不持 runs 锁 → 无环）
  const events = [];
  for (const e of runEnds) {
    let c2;
    try {
      c2 = await pool.connect();
      await c2.query('BEGIN');
      // 取消事件的号在**这里**发（事务 A 只锁 runs，不能碰 chat_sessions）⇒ 天然排在同事务的 run_end 之前。
      // `audit:false`：取消的账已在事务 A 记过，这里只补事件。
      const toolEvents = [];
      for (const call of e.cancelledCalls ?? []) {
        const t = await insertToolResultLedgerTx(c2, {
          sessionId: e.session_id, runId: e.run_id, callId: call.call_id,
          status: 'cancelled', ok: false, audit: false,
        });
        toolEvents.push({ seq: t.seq, ts: t.ts, run_id: e.run_id, type: 'agent_tool_result', payload: t.payload });
      }
      const seq = await allocSeq(c2, e.session_id);
      // issue #502 形态 M（M-2）：offboard 的 run 完全可能已经流式过一段正文（用户拔容器 /
      // 管理员吊销时它正在回答），而这条路径**从不写 assistant 锚点** ⇒ 不把那半截落下来，
      // 界面就只剩一条「已中止」分隔行（§8.34 那条不许空白的红线）。
      // 落点 = **既有 `run_end` 行的 payload**（additive 两键 `partial_text`/`partial_round`），
      // 不新增事件行；helper 与 `finishRun` 用的是**同一个** `runEndPartialKeys`（自己写一份
      // 「什么时候该写、写什么」就是第二把尺，而五处终态点一旦漂了就只能靠真库发现）。
      const payload = {
        termination: { reason: 'aborted' },
        usage: { input_tokens: 0, output_tokens: 0 },
        rounds: 0,
        attempt: e.attempt,
        // 本路径无锚点 ⇒ `hasAssistantAnchor` 取默认的 false；缓冲只读，**收尾在 COMMIT 之后**。
        ...runEndPartialKeys(e.run_id),
      };
      await c2.query(
        `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
         VALUES ($1, $2, $3, $4, 'run_end', $5, now())
         ON CONFLICT (run_id, client_event_id) DO NOTHING`,
        [e.run_id, e.session_id, seq, `${e.run_id}:final:run_end`, JSON.stringify(payload)],
      );
      await c2.query('COMMIT');
      // 缓冲的变更（标终态 + 丢弃）只能在 COMMIT 之后（审计 B-4）：提交失败 ⇒ 一个字节都不改。
      retirePartialBuffer(e.run_id);
      events.push({ session_id: e.session_id, run_id: e.run_id, seq, payload, toolEvents });
    } catch (err) {
      await c2?.query('ROLLBACK').catch(() => {});
      // run_end 缺失不回滚终态（runs 已 finished 是真相）；记告警。
      log.warn?.(`[provisioner] offboard run_end synthesis failed (run ${e.run_id}): ${err.message}`);
    } finally {
      c2?.release();
    }
  }
  return events;
}

/** offboarding（容器+网络）：**先吊销 token + 释放网段（一个事务）→ 再删 Docker 资源 → status 收敛**。
 *
 * F-B（审计 #34，major）：安全优先——token 必须先于资源删除失效，否则「Docker 删除成功但 DB 写失败」
 * 的窗口里 DB 仍认为 token 有效，泄漏的旧 token 可继续访问 internal API（违反不变式三「DB 是状态真相」）。
 * 且「释放网段」必须与「吊销」同事务：readFdeDesired 按 `fde_networks.state IN ('allocated','active')`
 * 判定 desired，若只提吊销而不离开 desired，下一次 reconcile 会 ensure 容器 → upsertContainerRow
 * 重写 token 并清空 revoked_at（PR #32 的 F1 修复）→ **FDE 被复活**。
 *
 * 删除失败的收敛路径（不假装成功，但也不留垃圾）：容器已不在 desired → reconcile 的孤儿分支删除
 * 容器并把 DB 行收敛为 removed（自愈）；status 不提前标 removed（F9：删除失败不标 removed）。
 */
export async function deprovisionFde(pool, config, { fdeName, docker, log = console, notify } = {}) {
  return withFdeLock(pool, fdeName, async () => {
    const user = await pool.query(`SELECT id, fde_name FROM users WHERE fde_name = $1`, [fdeName]);
    const u = user.rows[0];
    if (!u) throw new Error(`no user with fde_name=${fdeName}`);
    const containerRow = await pool.query(`SELECT id FROM containers WHERE user_id = $1`, [u.id]);
    const containerId = containerRow.rows[0]?.id ?? null;

    const containerName = `fde-${fdeName}`;
    const networkName = `fde-${fdeName}`;

    // ① 前置事务（原子）：吊销 token + 释放网段 + 路由收敛。
    //    token 立即失效（后续心跳/claim 401 token_revoked）；FDE 立即脱离 reconcile 的 desired 集合。
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE containers SET revoked_at = now(), updated_at = now()
          WHERE user_id = $1 AND revoked_at IS NULL`,
        [u.id],
      );
      await client.query(
        `UPDATE fde_networks SET state = 'released', released_at = now()
          WHERE fde_id = $1 AND state IN ('allocated', 'active')`,
        [u.id],
      );
      // FDE 网络释放 → 触发路由 reconciler 重生成（internal ipAllowList 收敛）。
      await enqueueRouteChange(client, { aggregate: 'fde_network', aggregateId: u.id, op: 'delete', payload: { network_name: networkName } });
      // issue #38 Phase B1：LLM 配置吊销与容器/token 吊销**同事务**（revokeFdeLlmConfigTx 只吃本事务
      // client）——凭据失效必须原子发生，不允许「token 已吊销、Traefik 仍注入上游 key」的中间窗口。
      await revokeFdeLlmConfigTx(client, { fdeId: u.id, fdeName });
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    // ①b 收敛该用户全部 active run（issue #33）——offboard = 系统发起的 stop；口径对齐 reaper A2。
    //     放在吊销事务提交之后：业务收敛失败不回滚安全吊销（best-effort，失败仅告警）。
    const runEnds = await terminateActiveRuns(pool, { userId: u.id, log });
    // #370：offboard 也是终态产出点之一（五条出队接线里的第五条）。这里**几乎总是**被容器闸门挡下
    // ——步骤 ① 刚把 token 吊销（`revoked_at` 非空），闸门正是要认这个事实。接线的价值恰恰是
    // 「五处同一个判定」这条纪律：漏掉这一处，将来某条不吊销容器的收敛路径就会让队列静默卡死。
    for (const e of runEnds) {
      await drainQueueAfterRun(pool, e.run_id, log).catch(() => {});
    }
    if (runEnds.length > 0) {
      if (typeof notify === 'function') {
        for (const e of runEnds) {
          try {
            // 先推工具取消事件（seq 更小 ⇒ 与账本同序），再推 run_end。
            if (e.toolEvents?.length) notify(e.session_id, e.toolEvents);
            notify(e.session_id, [{ seq: e.seq, ts: new Date().toISOString(), run_id: e.run_id, type: 'run_end', payload: e.payload }]);
          } catch { /* 尽力推送；跨进程时 hub 为空，live SSE 不实时（重连/刷新后由 backlog 补发） */ }
        }
      } else {
        log.warn?.(`[provisioner] offboard closed ${runEnds.length} active run(s); SSE notify 未注入（离线 CLI：前端由 backlog 补发）`);
      }
    }

    // ② 删 Docker 资源。失败 → throw 供重试；token 已吊销、网段已释放，残留容器由 reconcile 孤儿分支自愈。
    const containerRm = await removeFdeContainer(docker, containerName, { log });
    if (!containerRm.ok) {
      log.warn?.(`[provisioner] deprovision ${fdeName}: container removal failed; token already revoked, container left for reconciler cleanup`);
      throw new Error(`deprovision ${fdeName}: container removal failed (token already revoked; container left for reconciler cleanup)`);
    }
    const networkRm = await removeFdeNetwork(docker, networkName, { log });
    if (!networkRm.ok) {
      // 注：容器有 reconcile 孤儿分支自愈，**网络没有**对账清理路径（评审 B）——需重跑 deprovision-fde
      // 或人工 `docker network rm`；且残留网络会因 `assertNetworkContract` 子网校验阻断同 FDE 的 re-onboard。
      log.warn?.(`[provisioner] deprovision ${fdeName}: network removal failed; token already revoked, rerun deprovision or remove the network manually`);
      throw new Error(`deprovision ${fdeName}: network removal failed (token already revoked)`);
    }

    // ②b 凭据不在 DB/materializer 对账集中：Docker 资源移除后显式清理；失败时保留状态以便重试。
    try {
      removeGitCredentialFile({ config, fdeName });
    } catch (err) {
      log.warn?.(`[provisioner] deprovision ${fdeName}: git credential file removal failed; Docker resources already removed`);
      throw new Error(`deprovision ${fdeName}: git credential file removal failed (Docker resources already removed)`, { cause: err });
    }

    // ③ 资源已清理 → status 收敛（F9：只有删干净才标 removed）。
    await pool.query(
      `UPDATE containers SET status = 'removed', updated_at = now()
        WHERE user_id = $1 AND status <> 'removed'`,
      [u.id],
    );
    // F7：进程内广播 revoke（agentd 收到即停领新任务并收敛退出）——**仅作低延迟提示，不是安全边界**
    // （安全边界是 ① 的 DB 吊销：agentd 心跳/claim 的 401 token_revoked）。当前唯一调用者是 CLI
    // 独立进程，内存 hub 跨进程不可达 → issue #22 方案②。
    if (containerId) broadcastRevoke(containerId, { reason: 'offboarded' });
    return { userId: u.id, containerName, networkName };
  });
}

const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];

// issue #520：对账循环的空闲退避。
// **这个循环是空闲开销的头号来源**（不是估的：dev 真库 30.29s 窗口现测 `containers` 被扫 107 次
// 丩约 40 次写、`fde_networks` 63 次、`users` 133 次，见 `docs/ops/db-idle-load.md` §2 的逐表读数）。
// 量对得上：对账周期 5s（拍/秒 0.2）× 当时 6 个 FDE × 每 FDE 约 4 条语句（advisory lock
// + `SELECT 1 FROM fde_networks` + adopt 分支那条 `UPDATE containers SET image=...`（PR #1394 评审后
// 已带 `image IS DISTINCT FROM` 守卫：同值拍 rowCount=0 不刷 updated_at，但语句本身仍每拍发）
// + 兼底的 `UPDATE ... status IN (...)`）+ 每拍两次 `readFdeDesired()`。
// **改后**：本轮没发生任何收敛动作 ⇒ 5000 → 10000 → 15000 封顶（`PROVISIONER_IDLE_BACKOFF_MAX_MS`，
// 缺省 15000）；发生了一次收敛就退回 5000。
// 代价（本单唯一一处真实的行为差，要改缺省值请连这段一起改）：**盘外漂移的发现延迟**从
// 「≤5s」变成「≤ 当前退避值」。上限取 15s（不是另外两个循环的 30s）就是为这件事：本循环的职责是
// 「漂移即修」（topology.md §8），延迟是它的**业务承诺**；而开户/销号两个循环退让的是「人刚点
// 的任务多等一会儿」，量级不同。要回到旧行为直接配 `PROVISIONER_IDLE_BACKOFF_MAX_MS=5000`
// （退避阶梯会被 `idleDelayMs` 夹成恒定 5s = 改前语义），这是运维上的逃生口。
export const LOOP_INTERVAL_MS = 5000;
/** 代码缺省（运维面用例钉的就是它：`deploy/docker-compose.yml` 的插值缺省必须与此逐字相等）。 */
export const IDLE_BACKOFF_MAX_MS_DEFAULT = 15000;

// PR #552 审计 LOW-2：**15000 不只是缺省，它是本循环的业务硬上限**。
// 改前只拿共享的 `MAX_BACKOFF_MS_SAFE`（60s）校这个旋钮 ⇒ 运维写 `PROVISIONER_IDLE_BACKOFF_MAX_MS=60000`
// 会**真的**拿到 60s（实测），而注释里却把它叫「上限」——那不是一个东西：一个 env 就能把
// 「漂移即修」的发现延迟静悄悄放宽到 4 倍。现在按**本循环的业务上限**钳：越界 ⇒ 钳到 15000 + warn
// 点名旋钮（不静默）。与开户/销号两个循环的区别是故意的：那两个的业务上限就是 60s（共享上限），
// 所以它们仍是「越界 ⇒ 回落缺省」；这里必须钳，因为缺省（15000）比共享上限（60000）小。
// 判据：`portal/test/deploy-env-idle-backoff.test.js`（env=60000 ⇒ 生效 15000 且 warn 点名旋钮）。
export const IDLE_BACKOFF_MAX_MS_BUSINESS_CAP = 15000;

/**
 * 本循环的空闲退避上限：**先过共享的严格正整数校验，再按本循环的业务上限钳**。
 * 导出的理由：运维面用例（compose 缺省 == 代码缺省）与钳位用例都要读它，不能自己抄一个 15000。
 * @param {{log?: object, env?: Record<string,string|undefined>}} [opts] env 只给单测注入用（生产不传 ⇒ `process.env`）
 */
export function resolveIdleBackoffMaxMs({ log = console, env = process.env } = {}) {
  const shared = envInt('PROVISIONER_IDLE_BACKOFF_MAX_MS', IDLE_BACKOFF_MAX_MS_DEFAULT, { max: MAX_BACKOFF_MS_SAFE, log, env });
  if (shared > IDLE_BACKOFF_MAX_MS_BUSINESS_CAP) {
    log.warn?.(`[env] PROVISIONER_IDLE_BACKOFF_MAX_MS=${shared} 超过本循环的业务上限 ${IDLE_BACKOFF_MAX_MS_BUSINESS_CAP}ms`
      + ` ⇒ 已钳到 ${IDLE_BACKOFF_MAX_MS_BUSINESS_CAP}ms（对账的发现延迟是业务承诺，不许被一个 env 放宽到 4 倍；`
      + '要更快发现漂移就调小，例如 5000 = #520 之前的固定节拍）');
    return IDLE_BACKOFF_MAX_MS_BUSINESS_CAP;
  }
  return shared;
}

/**
 * 「本轮对账到底有没有动手」——`reconcileOnce` 的 `stats.ensured` **不能**当这个信号：
 * 它对每个 desired 行都 `+= 1`（包括完全没收敛动作的那一轮），拿它判活会让退避**永不生效**。
 * 真正的动作是这四个计数器：重建了容器 / 扫掉了孤儿容器 / 扫掉了孤儿网络 / 改了容器状态。
 * @param {{ensured?: number, rebuilt?: number, orphansRemoved?: number, orphanNetworksRemoved?: number, statusUpdates?: number}} stats
 */
export function reconcileDidWork(stats = {}) {
  return (stats.rebuilt ?? 0) + (stats.orphansRemoved ?? 0)
    + (stats.orphanNetworksRemoved ?? 0) + (stats.statusUpdates ?? 0) > 0;
}

/**
 * 启动常驻对账循环（由 cli serve 调用）。
 * issue #520：节拍由「本轮有没有动手」驱动（见上面 `LOOP_INTERVAL_MS` 附近的注释）；
 * 句柄补成 #506 同形（`stop` / `done` / `settled` / `failure`）。
 *
 * issue #677 P3 第六批：`PROVISIONER_IDLE_BACKOFF_MAX_MS` 从**启动快照**（旧的默认参数
 * `resolveIdleBackoffMaxMs({ log, env })`）改成**每一拍现读**，位置在**决定这一拍睡多久之前**。
 *   * 钳位行为逐字保留：本格的 registry 值域上界 = 业务上限 15000（不是共享的 60000），
 *     而它的默认值恰好也等于 15000 ⇒ 「越界 ⇒ 回落默认」与旧的「warn + 钳到 15000」是同一个
 *     生效值（判据：`deploy-env-idle-backoff.test.js` G4）；`resolveIdleBackoffMaxMs` 本体未动。
 *   * 三个退避旋钮各自一份热读实例（不共用）；本循环只拿自己那一格。
 */
export function startProvisionerLoop(pool, config, {
  docker,
  log = console,
  onPause,
  sleep = sleepCancellable,
  env = process.env, // 单测注入旋钮用；生产不传 ⇒ process.env
  now = () => Date.now(), // 注入缝：热读的 5s 缓存要能在假时钟下推得动
  idleBackoffMaxMs = null, // 显式覆盖 ⇒ 不现读；不传则走下面的热读入口
  readIdleBackoffMaxMs = readProvisionerIdleBackoffMaxMs, // 注入缝：钉「下一拍用新值」不靠真库
} = {}) {
  if (!docker) docker = createDockerClient({ dockerHost: config.dockerHost });
  let consecutiveFailures = 0;
  let idleTicks = 0; // 连续「没动手」的拍数（动手了就清 0）
  const abort = new AbortController();
  const done = (async () => {
    while (!abort.signal.aborted) {
      try {
        const stats = await reconcileOnce(pool, config, { docker, log });
        consecutiveFailures = 0;
        idleTicks = reconcileDidWork(stats) ? 0 : idleTicks + 1;
        // #677 P3：这一拍的上限是**现读**的（位置在算 delay 之前，不是启动时算一次）；
        // 读不到就落 env/默认 15000，越界被闸拦下后也是 15000（= 旧路径钳到业务上限的同一个值）。
        const maxMs = idleBackoffMaxMs
          ?? await readIdleBackoffMaxMs({ pool, config, now, log, env });
        if (!(await sleep(idleDelayMs(idleTicks, { baseMs: LOOP_INTERVAL_MS, maxMs }), abort.signal))) break;
      } catch (err) {
        consecutiveFailures += 1;
        log.warn?.(`[provisioner] loop error: ${err.message}`);
        onPause?.('provisioner', err);
        const backoff = BACKOFF_MS[Math.min(consecutiveFailures - 1, BACKOFF_MS.length - 1)];
        if (!(await sleep(backoff, abort.signal))) break;
      }
    }
  })();
  const { settled, failure } = attachLoopWatch(done, (msg) => log.warn?.(`[provisioner] ${msg}`));
  return {
    stop() {
      abort.abort();
    },
    done,
    settled,
    failure,
  };
}
