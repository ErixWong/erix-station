// 路由 reconciler：消费 route_outbox（route_revisions head 语义）→ 生成 Traefik file provider 动态配置。
// 依据：docs/design/topology.md §5/§5.1/§8、docs/data/schema.sql §9（route_outbox/revisions）。
// 每 allocation 一条显式 router + service（否决单通配 service）；来源规则从 fde_networks 精确 subnet 派生（禁 /16 聚合）。
// 原子替换（tmp → 校验 → rename）。发布顺序与回滚见 rebuildRoutes 注释：先发含密 llm-routes.yml、
// 再无密 routes.yml，任一环节失败按 fail-closed 处置（绝不让旧/半截含密文件继续被 Traefik 使用）。
//
// issue #38 Phase B1：LLM 段拆独立文件 llm-routes.yml（mode 600，含 per-FDE virtual key）——
// 主文件 routes.yml 保持 0644（无密钥）。两文件同目录、同 atomicWriteFile、同一次全量重建，
// Traefik file provider 按目录 watch 自动合并生效。outbox 消费对 aggregate 无感（claimRouteRows
// 通用），aggregate='llm_binding' 行与 port_allocation 走同一条领取/租约/全量重建链路。

import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFile } from './fsutil.js';
import { materializeTlsAssets } from './tlsassets.js';
import { parseCidr } from './ipam.js';
import { buildPreviewBackend, assertFdeSubnet, assertRenderedRouteText } from './routebackends.js';
import { enqueueRouteChange } from './outbox.js';

const BACKOFF_MS = [1000, 2000, 5000, 10000, 30000];
const MAX_ATTEMPTS = 5;

// issue #506（空闲退避）：**旧行为**是两条与「有没有活」无关的固定节拍——每 250ms 一拍跑
// `recoverRouteOrphans()`（一条 UPDATE）+ `claimRouteRows()`（BEGIN / 2×UPDATE / COMMIT），
// `BACKOFF_MS` 只服务异常分支。平台完全空闲时实测 **26.4 事务/秒、64.2 次表扫/秒**
//（2026-11-14 主 agent 现测，30s 窗口，无浏览器无 run）——全是空转。
//
// 新行为：节拍由**认领结果**驱动。
//   · 认领 0 行 ⇒ 250 → 500 → 1000 → `ROUTE_IDLE_BACKOFF_MAX_MS`（默认 2000）封顶；
//   · 认领 >0 行 ⇒ 立刻回 250ms（有积压时吞吐一秒不让）；
//   · 孤儿回收与「有没有活」无关，改**独立节拍**（`ROUTE_ORPHAN_RECOVERY_INTERVAL_MS`，默认 10s），
//     否则那条 UPDATE 每拍照跑，退避收益直接被吃掉一半以上。
// 没动的东西（红线）：认领 SQL 的语义、`lease_until` 租约逻辑、失败重试状态机（`BACKOFF_MS`）。
const IDLE_TICK_MS = 250;
const IDLE_BACKOFF_MAX_MS_DEFAULT = 2000;
const ORPHAN_RECOVERY_INTERVAL_MS_DEFAULT = 10000;

// issue #506 评审（copilot 验收意见①）：**光校验「正整数」不够**——退避时长最终是交给 `setTimeout`
// 的，而 Node 的 timer 只吃 **32 位有符号整数**：现查 Node v22.23.2 跑 `setTimeout(()=>{}, 3e9)`
// 直接打印 `Timeout duration was set to 1.`，即 `ROUTE_IDLE_BACKOFF_MAX_MS=3000000000` 的后果不是
// 「退避变长」，而是**退化成 1ms 空转**——比本单要修的 250ms 空转还严重 250 倍。所以旋钮必须带
// **安全上限**，且越界时**回落默认 + warn**（不静默夹取：夹取会让运维以为那行配置真的生效了）。
const NODE_TIMER_MAX_MS = 2147483647;
// 业务上限：空闲退避超过 60s 对 outbox 消费已经没意义（人手工入队的一条变更要等一分钟才生效，
// 不如直接重启）。取 `min(Node timer 上限, 60s)`；要放宽请连同这条理由一起改。
export const MAX_BACKOFF_MS_SAFE = Math.min(NODE_TIMER_MAX_MS, 60_000);
// 孤儿回收间隔不是退避而是「崩溃恢复的最长延迟」，放大到 10min 仍可接受，但同样不许越 Node timer 上限。
const ORPHAN_RECOVERY_INTERVAL_MS_SAFE = Math.min(NODE_TIMER_MAX_MS, 600_000);

// 严格正整数：**trim 后整串**必须全是十进制数字（copilot 第四轮复审③）。
// 改前用 `parseInt(raw, 10)`（前缀匹配），它吃的是**前缀**⇒ `'1e4'` → **1**、`'10000abc'` → **10000**，两种都**静默**：
//   · `*_ORPHAN_RECOVERY_INTERVAL_MS=1e4`（运维习惯把 10000 写成 `1e4`）的真实后果是回收间隔变成 **1ms**
//     ⇒ 那条与有没有活无关的回收**每拍都跑**，把 #506 刚省下来的空闲开销原样吐回去；
//   · `'10000abc'` 则是「配了一个垃圾值，却按 10000 生效」——比直接不认更难查。
// 口径：**先 trim 再整串匹配**——前后空格算合法（compose / env-file 里带空格很常见，与既有 `.trim()` 一致），
// 但 `+10000` / `1_0000` / `0x10` / `1e4` / `10000abc` 一律不认 ⇒ 回落默认 + warn（与越界同一口径）。
const STRICT_POSITIVE_INT_RE = /^\d+$/;


// F3'（Round B 评审）：route_revisions / route_outbox 的 aggregate_id 是 uuid NOT NULL
//（schema.sql §9），非 UUID 字符串在真实 DB 上会报 invalid input syntax for type uuid。
// full_rebuild 的 outbox 行只是「触发一次全量重建」的信号、不对应真实聚合行，用固定 nil UUID 哨兵：
// 满足 uuid 类型约束，且多次重试复用同一聚合 → 复用既有 revision head / 租约 / 重试链路。
export const FULL_REBUILD_AGGREGATE_ID = '00000000-0000-0000-0000-000000000000';

/**
 * 正整数 env（issue #506 评审①）。三种情形一律**回落默认并 warn 一句**，绝不静默：
 *   · 非法值（`abc` / `-1` / `0` / `1e4` / `10000abc`）——旧行为是静默回落，本单改成看得见；
 *     「非法」的判定在第四轮复审③ 从「parseInt 能出个数」改成**整串严格匹配**（前缀匹配会静默误读）；
 *   · 越界（> `max`）——`max` 的存在理由见上面 `NODE_TIMER_MAX_MS` 的实测注释；
 *   · 没配（空串）——静默用默认（这不是错误，不该每次启动都刷一条噪声）。
 * @param {string} name @param {number} fallback @param {{max?: number, log?: object}} [opts]
 */
function envInt(name, fallback, { max = MAX_BACKOFF_MS_SAFE, log = console } = {}) {
  const raw = String(process.env[name] ?? '').trim();
  if (raw === '') return fallback;
  // 不认前缀匹配：整串不是纯数字就当 NaN，与「非法值」走同一条回落分支（copilot 第四轮复审③）。
  const n = STRICT_POSITIVE_INT_RE.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(n) || n <= 0) {
    log.warn?.(`[env] ${name}=${raw} 不是严格正整数（trim 后整串必须是十进制数字；'1e4' / '10000abc' 这类科数或带尾巴的值不认）`
      + ` ⇒ 回落默认 ${fallback}ms（这行配置没生效）`);
    return fallback;
  }
  if (n > max) {
    log.warn?.(`[env] ${name}=${n} 超过安全上限 ${max}ms ⇒ 回落默认 ${fallback}ms`
      + `（不夹取：夹取会让人以为这行配置生效了）`);
    return fallback;
  }
  return n;
}

/**
 * issue #506：第 `idleTicks` 个**连续空闲拍**该等多久。`idleTicks = 0` 表示上一拍认领到了活
 * ⇒ 回基准 250ms；否则 250 起指数翻倍、夹在 `maxMs`（默认 2000）封顶。
 * 导出的理由：判据是「退避真的发生」，阶梯必须能被直接读出而不是靠间接推。
 *
 * issue #506 评审①：这里**自己也夹一次**（不假定调用方已经过 `envInt`）——直接调用方传 3e9 就会
 * 造出 1ms 空转。返回值恒在 `[IDLE_TICK_MS, MAX_BACKOFF_MS_SAFE]`。
 */
export function idleDelayMs(idleTicks, maxMs = IDLE_BACKOFF_MAX_MS_DEFAULT) {
  if (!(idleTicks > 0)) return IDLE_TICK_MS;
  const cap = Number.isFinite(maxMs) && maxMs > 0
    ? Math.min(Math.max(IDLE_TICK_MS, maxMs), MAX_BACKOFF_MS_SAFE) // 下限：配置不许把基准节拍压低
    : IDLE_BACKOFF_MAX_MS_DEFAULT;                                 // NaN / Infinity / 负数 ⇒ 生产默认
  return Math.min(IDLE_TICK_MS * 2 ** (idleTicks - 1), cap);
}

/**
 * issue #506：可中断 sleep —— `stop()` 不许再等满一个退避窗口（旧代码退避到 2s 时，优雅关闭
 * 最多要白等 2s，测试里也会挂住）。resolve(true)=睡满了，resolve(false)=被 abort。
 * @param {number} ms @param {AbortSignal} [signal]
 */
export function sleepCancellable(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve(false);
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// DNS label：小写字母数字，不以 - 开头/结尾（hostname grammar，fde-platform §8.5）。
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_LITERAL_SHAPE_RE = /^\d+(?:\.\d+){3}$/;

/** 严格 hostname grammar 校验（拒绝换行/控制字符/大写/下划线/非法字符；DB 无 CHECK，代码层先挡）。 */
export function isValidHostname(h) {
  if (typeof h !== 'string' || h.length === 0 || h.length > 253) return false;
  return h.split('.').every((label) => DNS_LABEL_RE.test(label));
}

function isValidInternalHost(host) {
  if (typeof host !== 'string') return false;
  if (!IPV4_LITERAL_SHAPE_RE.test(host)) return isValidHostname(host);
  try {
    parseCidr(`${host}/32`);
    return true;
  } catch {
    return false;
  }
}

/** allocation/router key：`fde-<hostname 首段>`（需先 isValidHostname，否则拒绝）。 */
export function routerNameFor(hostname) {
  return `fde-${String(hostname).split('.')[0]}`;
}

/** 来源规则唯一口径（topology §5.1）：state ∈ {allocated,active} 的每行取精确 subnet（/29 或 /28），禁止写 /16 池。 */
export function deriveSourceRanges(networkRows) {
  return networkRows.map((r) => r.subnet).sort();
}

/**
 * revision head 过滤（latest-wins）：revision < head 的晚到旧事件/旧 tombstone 丢弃；
 * revision == head 的当前行才发布。
 * @param rows   route_outbox 行 [{ aggregate, aggregate_id, revision }]
 * @param heads  Map<`aggregate:aggregate_id`, revision>
 */
export function filterCurrentHead(rows, heads) {
  const current = [];
  const stale = [];
  for (const row of rows) {
    const key = `${row.aggregate}:${row.aggregate_id}`;
    const head = heads.get(key);
    if (head === undefined || Number(row.revision) === Number(head)) {
      current.push(row);
    } else {
      stale.push(row);
    }
  }
  return { current, stale };
}

function yq(s) {
  return `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function ylist(items) {
  return `[${items.map(yq).join(', ')}]`;
}

// 所有进 yml 的字符串值先过控制字符/换行拒绝（yq 不转义换行，防 YAML 注入；M3）。
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;

export function assertSafeString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (CONTROL_CHARS_RE.test(value)) {
    throw new Error(`${label} contains control characters`);
  }
  return value;
}

/**
 * F5：YAML 裸写 token 白名单——凡直接裸拼进 YAML（不加引号/不进 yq）的值（entryPoints flow list、
 * providerId 前缀的 service key）必须命中 ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$，否则视为注入直接抛错。
 * 控制字符/换行仍由 assertSafeString 先行拒绝（报错信息区分两层原因）。
 */
const SAFE_TOKEN_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export function assertSafeToken(value, label) {
  assertSafeString(value, label);
  if (!SAFE_TOKEN_RE.test(value)) {
    throw new Error(`${label} must be a safe token (^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$): ${JSON.stringify(value)}`);
  }
  return value;
}

export function assertHttpUrl(value, label) {
  assertSafeString(value, label);
  let u;
  try {
    u = new URL(value);
  } catch {
    throw new Error(`${label} is not a valid URL: ${JSON.stringify(value)}`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error(`${label} must use http/https scheme`);
  }
  return value;
}

/**
 * 生成 Traefik 主动态配置（YAML 文本，无密钥，mode 0644）。含 portal 路由、internal 路由
 * （ipAllowList 精确派生）、每 allocation 一条 router+service（带 forwardAuth + strip-cookie）。
 * LLM 段（含 LiteLLM virtual key 明文）由 generateLlmTraefikConfig 单独生成 llm-routes.yml（mode 600）。
 * 所有 hostname/router key/subnet 严格校验（F9）；非法输入直接抛错（fail-closed）。
 */
export function generateTraefikConfig({
  portalHost,
  portalInternalHosts = [],
  portalBackendUrl,
  entryPoint,
  allocations,
  sourceRanges,
  // issue #450（feat-261105-01）：管理台独立入口。三者缺省（adminHost == null）时**不生成管理台段**——
  // 单入口老部署的 routes.yml 字节不变（既有字节快照继续成立）；生产路径由 config.js 恒提供（adminHost
  // 永远有值：显式 env 或 admin.<baseDomain>），所以「没生成」只可能是调用方显式不带。
  adminHost = null,
  adminEntryPoint = null,
  adminIpAllowlist = [],
  // 2026-11-06：用户面（工作台 + 预览 host）加 HTTPS 入口。缺省 null ⇒ **不生成**，老部署的
  // routes.yml 字节不变（既有字节快照继续成立）。生产路径由 config.js 按 `TRAEFIK_SECURE_ENTRYPOINT`
  // 决定：设了才挂（本机是 `websecure` = :8443，因为 443 被本机 nginx 占着）。
  // ⚠ 只挂 **用户面** 两类 router：`portal`（SPA + /api/*）与预览 host。`internal`（agentd 的
  // `/api/internal`，容器内经 http 直连）与 LLM 路由（容器内 http://station-litellm:4000）**不挂**——
  // 给它们加 `tls: {}` 会让容器里的 http 请求当场失败。
  secureEntryPoint = null,
  // #1193：LiteLLM 管理面 host（litellm.<base>）与其后端 service URL。两者缺省（llmAdminHost == null
  // 或空串）⇒ **不生成**管理面 router/service，老部署的 routes.yml 字节不变（与 adminHost/secureEntryPoint
  // 同一 fail-closed 缺省口径）。生产路径由 config.js 按 LLM_ADMIN_HOST 决定。
  llmAdminHost = null,
  llmGatewayUrl = null,
}) {
  // F9：渲染边界严格校验，拒绝换行/控制字符/非法字符（DB 无 CHECK，代码层挡）。
  if (!isValidHostname(portalHost)) throw new Error(`invalid portal hostname: ${JSON.stringify(portalHost)}`);
  for (const host of portalInternalHosts) {
    if (!isValidInternalHost(host)) throw new Error(`invalid portal internal hostname: ${JSON.stringify(host)}`);
  }
  for (const a of allocations) {
    if (!isValidHostname(a.hostname)) throw new Error(`invalid allocation hostname: ${JSON.stringify(a.hostname)}`);
  }
  for (const r of sourceRanges) parseCidr(r); // 非法/含控制字符的 CIDR 直接拒绝

  // M3/F5：非 hostname 值同样拒绝控制字符/换行（yq 不转义换行）；URL 额外要求 http/https 可解析；
  // entryPoint 裸拼进 entryPoints flow list（不加引号），须命中安全 token 白名单（F5 注入面收口）。
  assertSafeToken(entryPoint, 'entryPoint');
  assertHttpUrl(portalBackendUrl, 'portalBackendUrl');
  const secure = typeof secureEntryPoint === 'string' && secureEntryPoint !== '' ? secureEntryPoint : null;
  if (secure !== null) assertSafeToken(secure, 'secureEntryPoint');
  // #450：管理台入口/白名单同一口径校验（fail-closed：非法 host/entrypoint/CIDR 直接拒渲染，不落半截配置）。
  const adminEnabled = adminHost != null && adminHost !== '';
  if (adminEnabled) {
    if (!isValidHostname(adminHost)) throw new Error(`invalid admin hostname: ${JSON.stringify(adminHost)}`);
    assertSafeToken(adminEntryPoint, 'adminEntryPoint');
    for (const r of adminIpAllowlist) parseCidr(r);
  }
  // #1193：LiteLLM 管理面 host 与其 service URL 同一 fail-closed 口径——非法 host（含换行/控制字符）或
  // 非法/缺失的网关 URL 直接拒渲染（不落半截配置）。host 缺省/空串 ⇒ 整段不生成。
  const llmAdminEnabled = typeof llmAdminHost === 'string' && llmAdminHost !== '';
  if (llmAdminEnabled) {
    if (!isValidHostname(llmAdminHost)) throw new Error(`invalid llm admin hostname: ${JSON.stringify(llmAdminHost)}`);
    assertHttpUrl(llmGatewayUrl, 'llmGatewayUrl');
  }

  const forwardAuthAddress = `${portalBackendUrl.replace(/\/$/, '')}/api/forward-auth`;
  const lines = ['http:'];
  lines.push('  routers:');
  lines.push('    portal:');
  lines.push(`      entryPoints: [${entryPoint}]`);
  lines.push(`      rule: ${yq(`Host(\`${portalHost}\`)`)}`);
  lines.push('      priority: 100');
  lines.push('      service: portal');
  // ⚠ 必须是**两个独立 router**，不能写成「一个 router 挂两个 entrypoint + tls」——真机实测
  // （traefik v3.7.13，2026-11-06）：router 一旦带 `tls: {}`，它在**非 TLS entrypoint 上就不再匹配**
  // （`web:8090` 直接回 Traefik 自己的 `404 page not found`，连 forwardAuth 都不走）。
  // 症状是「https 通了、http 全挂」，而 http 是当前 FDE 的唯一入口 ⇒ 必须分两份。
  if (secure !== null) {
    lines.push('    portal-secure:');
    lines.push(`      entryPoints: [${secure}]`);
    lines.push(`      rule: ${yq(`Host(\`${portalHost}\`)`)}`);
    lines.push('      priority: 100');
    lines.push('      service: portal');
    lines.push('      tls: {}');
  }
  lines.push('    internal:');
  lines.push(`      entryPoints: [${entryPoint}]`);
  const internalHostRule = portalInternalHosts.length === 0
    ? `Host(\`${portalHost}\`)`
    : `(${[portalHost, ...portalInternalHosts].map((host) => `Host(\`${host}\`)`).join(' || ')})`;
  lines.push(`      rule: ${yq(`${internalHostRule} && PathPrefix(\`/api/internal\`)`)}`);
  lines.push('      priority: 200');
  lines.push('      middlewares: [internal-allow]');
  lines.push('      service: portal');

  // ---- issue #450 D2：管理台独立入口（adminsecure）与双向 deny ----
  // 边界口径：「能力由 host + entrypoint 的交集决定」——管理台入口只挂 ① SPA 静态 ② /api/admin/*
  // ③ /api/auth/* + /api/me；用户入口则把 /api/admin/* 用更高优先级的 deny 路由抬走。
  // 优先级取 300（> internal 200 > portal 100）：internal 的规则只匹配 /api/internal、与 /api/admin
  // 路径不交，本可以取 150；但那样「deny 是否生效」就取决于「路径永不重叠」这条隐式前提，改天有人给
  // internal 扩前缀就会静默失效。300 把不变量写成「deny 永远压过一切本地路由」，不依赖路径互斥推理。
  //
  // deny 实现 = ipAllowList(空集) + rejectStatusCode: 404，service 指 noop@internal：
  //   · Traefik v3.7 没有「直接返状态码」的中间件（headers 只有 customResponseHeaders，实测 binary
  //     里无 customResponseCode）；能稳定产出 404 且**不碰任何后端**的就这一条。
  //   · sourceRange 用 RFC 5737 TEST-NET-1（192.0.2.0/24，文档专用、永不可路由）⇒ 永不匹配真实客户端；
  //     ⚠ 不能用空数组：实测 Traefik 会 `ERR sourceRange is empty, IPAllowLister not created`（中间件
  //     根本不存在，路由回落 catch-all → 静默放行）。
  //   · service noop@internal 是 Traefik 内建服务（永远不会被真正请求到；万一 deny 中间件没生效，
  //     得到的是 Traefik 自己的 418，而不是把请求代理给 portal——fail-closed）。
  if (adminEnabled) {
    // allowlist 为空 ⇒ 三条管理台路由**不带任何 middlewares 行**（不是 `[]`、也不是空 sourceRange：
    // 后者实测会被 Traefik 拒建中间件并打 ERR，前者只是无意义的噪音）。
    const adminMw = adminIpAllowlist.length > 0 ? ['      middlewares: [admin-allow]'] : [];
    lines.push('    admin-api:');
    lines.push(`      entryPoints: [${adminEntryPoint}]`);
    lines.push(`      rule: ${yq(`Host(\`${adminHost}\`) && PathPrefix(\`/api/admin\`)`)}`);
    lines.push('      priority: 200');
    lines.push(...adminMw);
    lines.push('      service: portal');
    lines.push('      tls: {}');
    lines.push('    admin-auth:');
    lines.push(`      entryPoints: [${adminEntryPoint}]`);
    // #450 A2：`/api/site`（公开的 host 信息端点）也走这条「允许面」路由——**登录页也要用它**，
    // 而登录页在管理台 host 上必须拿得到它，否则「不知道自己该不该在这」就是死锁。
    // ⚠ 本规则的允许面与下面 `admin-deny-api` 的排除列表**必须严格互补**：deny 优先级 300 > 本路由 200，
    // 漏一处就是「deny 把允许的那条吃掉」（A1 真机矩阵里 `/api/sessions` 在管理台入口 404 就是这个机制）。
    lines.push(`      rule: ${yq(`Host(\`${adminHost}\`) && (PathPrefix(\`/api/auth\`) || PathPrefix(\`/api/me\`) || PathPrefix(\`/api/site\`))`)}`);
    lines.push('      priority: 200');
    lines.push(...adminMw);
    lines.push('      service: portal');
    lines.push('      tls: {}');
    lines.push('    admin-spa:');
    lines.push(`      entryPoints: [${adminEntryPoint}]`);
    lines.push(`      rule: ${yq(`Host(\`${adminHost}\`)`)}`);
    lines.push('      priority: 100');
    lines.push(...adminMw);
    lines.push('      service: portal');
    lines.push('      tls: {}');
    // 用户入口：挡掉 /api/admin/*（#450 D2/D6）。**两个用户入口都要挂**（#450 A3，2026-11-09）：
    // 用户面路由由 `entryPoint`（web）与 `secureEntryPoint`（websecure，2026-11-06 加的用户面 HTTPS）
    // 共同决定，所以 deny 必须跟着**两者**走 —— 只挂一个，另一个入口上 `/api/admin/*` 就会直达 portal。
    // ⚠ 这段注释原来写着「websecure 今天一条路由都不挂（8443 本来就是全 404），在那里加 deny 没有保护价值」：
    // 那句话在用户面上 HTTPS 上线的那一刻就过期了，而 deny 没跟着加 ⇒ 8443 上 /api/admin/* 一直是
    // 「无票 401 / FDE 403 / **管理员 200**」（2026-11-09 真机实测），一个洞挂了大半天没人发现。
    // ⇒ 教训：**「某入口今天没有路由」不是「永远没有」**，凡按入口生成的安全规则都必须覆盖全部用户入口。
    const denyUserEntries = [entryPoint, secureEntryPoint].filter((ep, i, arr) => (
      typeof ep === 'string' && ep !== '' && arr.indexOf(ep) === i
    ));
    denyUserEntries.forEach((ep, idx) => {
      lines.push(`    admin-deny-user${idx === 0 ? '' : `-${ep}`}:`);
      lines.push(`      entryPoints: [${ep}]`);
      lines.push(`      rule: ${yq(`Host(\`${portalHost}\`) && PathPrefix(\`/api/admin\`)`)}`);
      lines.push('      priority: 300');
      lines.push('      middlewares: [admin-deny]');
      lines.push('      service: noop@internal');
      // ⚠ 安全入口上**必须带 `tls: {}`**：本仓的 websecure（:8443）没有全局 tls 配置，
      // 是「逐 router 开 TLS」的形态（见 portal-secure / admin-* 三条）⇒ 不带 tls 的 router
      // 只匹配该入口上的**明文**请求，HTTPS 请求根本不命中它（第一版就是这么错的：
      // router 生成了、entryPoints 也对，但 8443 上 /api/admin/* 仍是 401/200）。
      if (ep !== entryPoint) lines.push('      tls: {}');
    });
    // 管理台入口：除白名单（`/api/admin`、`/api/auth`、`/api/me`、`/api/site`）外的所有 /api/* 也走同一个 deny
    // （「每个入口只够得到自己那套 API」）。
    // 用**显式排除规则**而不是「先匹配 catch-all 再靠顺序」：规则本身可读、可断言。
    // ⚠ #450 A2：排除列表与上面 `admin-auth` 的允许面**逐条互补**——两边同时增删，
    // 少一条就是「deny（300）把允许（200）吃掉」；`portal/test/routes.test.js` 的规则求值器把这条不变量写成断言。
    lines.push('    admin-deny-api:');
    lines.push(`      entryPoints: [${adminEntryPoint}]`);
    lines.push(`      rule: ${yq(`Host(\`${adminHost}\`) && PathPrefix(\`/api\`) && !PathPrefix(\`/api/admin\`) && !PathPrefix(\`/api/auth\`) && !PathPrefix(\`/api/me\`) && !PathPrefix(\`/api/site\`)`)}`);
    lines.push('      priority: 300');
    lines.push('      middlewares: [admin-deny]');
    lines.push('      service: noop@internal');
    lines.push('      tls: {}');
  }

  const routerNames = [];
  for (const a of allocations) {
    const name = routerNameFor(a.hostname);
    routerNames.push(name);
    lines.push(`    ${name}:`);
    lines.push(`      entryPoints: [${entryPoint}]`);
    lines.push(`      rule: ${yq(`Host(\`${a.hostname}\`)`)}`);
    lines.push('      priority: 200');
    lines.push('      middlewares: [fde-auth, strip-cookie]');
    lines.push(`      service: ${name}`);
    if (secure !== null) {
      // 同上：TLS 与非 TLS 必须两个 router（一个 router 带 tls 会从 web 上消失）。
      lines.push(`    ${name}-secure:`);
      lines.push(`      entryPoints: [${secure}]`);
      lines.push(`      rule: ${yq(`Host(\`${a.hostname}\`)`)}`);
      lines.push('      priority: 200');
      lines.push('      middlewares: [fde-auth, strip-cookie]');
      lines.push(`      service: ${name}`);
      lines.push('      tls: {}');
    }
  }

  // ---- #1193：LiteLLM 管理面 host（litellm.<base>）----
  // 给管理员从外部访问 LiteLLM 管理 API 与**内置 UI**（`/ui`；用户裁决反转了旧「不暴露自带 UI」口径）。
  // · 双 router 形态同 portal：router 带 `tls: {}` 会从**非 TLS 入口消失**，故 web 一条不带 tls、
  //   secure 入口一条带 `tls: {}`（本仓 websecure 无全局 tls，逐 router 开 TLS）。
  // · rule 只有 `Host(...)`，**无 middlewares**：不加 ClientIP、不注入 headers ⇒ 客户端自带 Authorization
  //   原样透传给 LiteLLM，管理端点无 key 时由 LiteLLM 自己回 401（管理面鉴权归 LiteLLM，不在边缘做）。
  // · priority 200（Host 互斥，与 internal/预览同档，不互相抢注）。
  if (llmAdminEnabled) {
    lines.push('    litellm-admin:');
    lines.push(`      entryPoints: [${entryPoint}]`);
    lines.push(`      rule: ${yq(`Host(\`${llmAdminHost}\`)`)}`);
    lines.push('      priority: 200');
    lines.push('      service: llm-admin-gateway');
    if (secure !== null) {
      // 同上：TLS 与非 TLS 必须两个 router（一个 router 带 tls 会从 web 上消失）。
      lines.push('    litellm-admin-secure:');
      lines.push(`      entryPoints: [${secure}]`);
      lines.push(`      rule: ${yq(`Host(\`${llmAdminHost}\`)`)}`);
      lines.push('      priority: 200');
      lines.push('      service: llm-admin-gateway');
      lines.push('      tls: {}');
    }
  }

  lines.push('  middlewares:');
  lines.push('    fde-auth:');
  lines.push('      forwardAuth:');
  lines.push(`        address: ${yq(forwardAuthAddress)}`);
  // #57：trustForwardHeader 是 **forwardAuth 中间件**字段（非 entryPoint 级）：host 网络直连，
  // 不信入站 X-Forwarded-*，由 Traefik 自己按真实连接覆写（同时消 station-edge 启动 WRN）。
  lines.push('        trustForwardHeader: false');
  // #241：authRequestHeaders 是**白名单**——列出的头原样转发进 auth 子请求，其余全丢。
  // Origin / Access-Control-Request-Method 必须在列：前者是 portal 在 deny 响应里回显 ACAO 的
  // 唯一来源，后者是它识别 CORS 预检（免凭证）的唯一依据（缺一个则 #241 对应一半默默失效）。
  // #1031：`Accept-Language` 也在列。理由：预览 host 的 deny 响应（未分配域名 / 票无效 / 已释放…）
  // 是**用户在浏览器里直接看到的**，文案要按读者语言出；而 auth 子请求只拿得到白名单里的头
  // ⇒ 不列它，`resolveRequestLocale` 就只剩 `Cookie: locale` 一条腿（没设过语言的用户恒落回中文）。
  // 它不带任何凭据，加进白名单不扩大信任面。
  lines.push('        authRequestHeaders: [X-Forwarded-Host, X-Forwarded-Uri, X-Forwarded-Method, X-Forwarded-Proto, Cookie, Origin, Access-Control-Request-Method, Accept-Language]');
  lines.push('        authResponseHeaders: [X-Auth-User]');
  lines.push('    strip-cookie:');
  lines.push('      headers:');
  lines.push('        customRequestHeaders:');
  lines.push('          Cookie: ""');
  lines.push('    internal-allow:');
  lines.push('      ipAllowList:');
  lines.push(`        sourceRange: ${ylist(sourceRanges)}`);
  if (adminEnabled) {
    // #450 D2：隔离 deny——恒拒 + 返 404 + **不代理到任何后端**。
    // 为何是 ipAllowList 而不是别的：v3.7 没有「直接返状态码」的中间件；ipAllowList 的
    // rejectStatusCode 是唯一能指定 404 的旋钮，而 sourceRange 取 RFC 5737 文档网段（192.0.2.0/24，
    // 不可路由、永不出现真实客户端）即「恒拒」。空 sourceRange 实测被 Traefik 拒建（见上方注释）。
    lines.push('    admin-deny:');
    lines.push('      # #450 隔离 deny：恒拒并返 404（不代理到 portal，也不落任何服务）');
    lines.push('      ipAllowList:');
    lines.push('        sourceRange: ["192.0.2.0/24"]');
    lines.push('        rejectStatusCode: 404');
    if (adminIpAllowlist.length > 0) {
      // #450 D4：来源白名单（空清单时**根本不输出本中间件**——空 sourceRange 会被 Traefik 拒建，
      // 且「挂了一个不存在的中间件」比不挂更危险：路由会被禁用）。
      lines.push('    admin-allow:');
      lines.push('      # #450 D4：管理台入口来源白名单（ADMIN_IP_ALLOWLIST）；空清单时不生成本中间件');
      lines.push('      ipAllowList:');
      lines.push(`        sourceRange: ${ylist(adminIpAllowlist)}`);
    }
  }

  lines.push('  services:');
  lines.push('    portal:');
  lines.push('      loadBalancer:');
  lines.push('        servers:');
  lines.push(`          - url: ${yq(portalBackendUrl)}`);
  // #1193：管理面 service。⚠ **不能复用 llm-gateway**——那条 service 定义在 llm-routes.yml，而零 active
  // binding 时整份文件会被 unlink（见 generateLlmTraefikConfig / LLM_EMPTY_CONFIG），复用的话管理面会随
  // 「无 FDE 数据面绑定」一起消失。故新建独立 service 指向同一 LiteLLM 网关 URL，并同样保留 flushInterval
  // （内置 UI 的流式响应需要短 flush）。
  if (llmAdminEnabled) {
    lines.push('    llm-admin-gateway:');
    lines.push('      loadBalancer:');
    lines.push('        servers:');
    lines.push(`          - url: ${yq(llmGatewayUrl)}`);
    lines.push('        responseForwarding:');
    lines.push('          flushInterval: 100ms');
  }
  for (let i = 0; i < allocations.length; i++) {
    const name = routerNames[i];
    const a = allocations[i];
    lines.push(`    ${name}:`);
    lines.push('      loadBalancer:');
    lines.push('        servers:');
    lines.push(`          - url: ${yq(a.backendUrl)}`);
  }

  return `${lines.join('\n')}\n`;
}

/**
 * 生成 LLM 段 Traefik 动态配置（YAML 文本，**含 per-FDE LiteLLM key 明文**——文件 mode 600）。
 * 每个 FDE 使用独立的来源网段路由和 key 注入 middleware，所有路由共用 LiteLLM 数据面 service。
 *
 * 结构（与 issue 定稿一致）：
 *   routers:    llm-<fdeName>           rule: Host(`<llmHost>`) && ClientIP(`<精确 subnet>`)
 *   middlewares: llm-key-<fdeName>      headers.customRequestHeaders.Authorization = Bearer <api_key>
 *   services:   llm-gateway              loadBalancer.servers.url = LiteLLM data-plane URL
 *
 * fail-closed：virtual key 为 NULL（未配置）的 binding 不生成路由（该 FDE 无 LLM 可用，不注入空凭据）；
 * 无 ClientIP 条件的兜底路由禁止生成。所有值过控制字符/URL/hostname 校验；virtual key 只进返回值，
 * **绝不写日志/错误消息**（调用方同责）。
 *
 * @param llmBindings [{ fdeName, subnet, apiKey }]（apiKey=null 跳过）
 */
// 零 active binding 的空产物 = **不写文件**（rebuildRoutes unlink）。实测口径（wp4 e2e，Traefik v3 file provider）：
//   - 'http: {}' / 纯注释 / 空 map 子键（routers: {} 等）→ 全部被拒（"cannot be a standalone element"，
//     YAML null 同样报错）且**连坐同目录 routes.yml**——整个目录加载失败，全部路由 404（wp4 断言②实锤）。
//   → 唯一安全的「无 LLM 配置」形态是文件不存在：file provider 对缺失文件无感知。
// 返回 null 表示零 binding（调用方负责 unlink）。
export const LLM_EMPTY_CONFIG = null;

export function generateLlmTraefikConfig({ entryPoint, llmHost, llmGatewayUrl, llmBindings = [] }) {
  // F5：entryPoint 裸拼进每 router 的 entryPoints flow list（不加引号）——合法与否与 binding 数量无关，
  // 入口处先校验（fail-fast，先校验后写）。
  assertSafeToken(entryPoint, 'entryPoint');
  const active = [];
  for (const b of llmBindings) {
    if (b == null) continue;
    if (b.apiKey == null) continue; // 未配置 key → 无 LLM 可用，fail-closed 不发布
    if (!isValidHostname(b.fdeName)) throw new Error(`invalid fde name: ${JSON.stringify(b.fdeName)}`);
    parseCidr(b.subnet);
    assertSafeString(b.apiKey, 'apiKey');
    active.push(b);
  }
  if (active.length === 0) return LLM_EMPTY_CONFIG;
  if (!isValidHostname(llmHost)) throw new Error(`invalid llm hostname: ${JSON.stringify(llmHost)}`);
  assertHttpUrl(llmGatewayUrl, 'llmGatewayUrl');

  // 确定性输出：binding 按 fdeName 排序——同 DB 状态两次渲染字节相同（幂等）。
  active.sort((x, y) => x.fdeName.localeCompare(y.fdeName));

  const lines = ['http:'];
  lines.push('  routers:');
  for (const b of active) {
    lines.push(`    llm-${b.fdeName}:`);
    lines.push(`      entryPoints: [${entryPoint}]`);
    lines.push(`      rule: ${yq(`Host(\`${llmHost}\`) && ClientIP(\`${b.subnet}\`)`)}`);
    lines.push('      priority: 200');
    lines.push(`      middlewares: [llm-key-${b.fdeName}]`);
    lines.push('      service: llm-gateway');
  }

  lines.push('  middlewares:');
  for (const b of active) {
    lines.push(`    llm-key-${b.fdeName}:`);
    lines.push('      headers:');
    // Traefik v3 headers middleware 注入请求头 = customRequestHeaders（Phase C e2e 实测：
    // v2 风格 request.set 在 v3.7 报 "field not found, node: request"，整份动态配置被拒）。
    lines.push('        customRequestHeaders:');
    lines.push(`          Authorization: ${yq(`Bearer ${b.apiKey}`)}`);
  }

  lines.push('  services:');
  lines.push('    llm-gateway:');
  lines.push('      loadBalancer:');
  lines.push('        servers:');
  lines.push(`          - url: ${yq(llmGatewayUrl)}`);
  // 流式必需：保持较短 flush interval，避免 token 流被缓冲成整段。
  lines.push('        responseForwarding:');
  lines.push('          flushInterval: 100ms');

  return `${lines.join('\n')}\n`;
}

/** 轻量结构断言（LLM 段）：控制字符拒绝 + 关键节存在 + router/middleware 成对 + service 去重无重复。 */
export function validateLlmTraefikConfig(text, llmBindings) {
  const fdeNames = llmBindings.filter((b) => b?.apiKey != null).map((b) => b.fdeName).sort();
  if (text === LLM_EMPTY_CONFIG) {
    // null 契约：零 active binding 时不写文件（rebuildRoutes 负责 unlink）。
    if (fdeNames.length > 0) throw new Error('generated llm config empty with active bindings');
    return true;
  }
  if (typeof text !== 'string' || text.trim().length === 0) throw new Error('generated llm config empty');
  if (/[\x00-\x09\x0b-\x1f\x7f]/.test(text)) throw new Error('generated llm config contains control characters');
  if (fdeNames.length === 0) throw new Error('generated llm config not empty for zero bindings');
  if (!text.includes('  routers:') || !text.includes('  middlewares:') || !text.includes('  services:')) {
    throw new Error('generated llm config missing sections');
  }
  const lines = text.split('\n');
  const seen = new Set();
  for (const name of fdeNames) {
    if (seen.has(name)) throw new Error(`duplicate llm router name: ${name}`);
    seen.add(name);
    if (!lines.includes(`    llm-${name}:`)) throw new Error(`missing llm router for ${name}`);
    if (!lines.includes(`    llm-key-${name}:`)) throw new Error(`missing llm middleware for ${name}`);
    if (!lines.some((l) => l === `      middlewares: [llm-key-${name}]`)) {
      throw new Error(`llm router ${name} missing key middleware reference`);
    }
  }
  if (lines.filter((l) => l === '    llm-gateway:').length !== 1) {
    throw new Error('llm service llm-gateway must exist exactly once');
  }
  for (const name of fdeNames) {
    if (!lines.includes(`      service: llm-gateway`)) throw new Error(`llm router ${name} missing gateway service`);
  }
  return true;
}

/** 轻量结构断言（F9）：非空 + 无控制字符 + 关键节存在 + 每 allocation 的 router/service 成对存在 + 无重复 router 名。 */
export function validateTraefikConfig(text, allocations) {
  if (typeof text !== 'string' || text.trim().length === 0) throw new Error('generated config empty');
  // 除 \n 行分隔符外，其余控制字符（含 \t、\r、\0）一律拒绝；\n 注入已在 generateTraefikConfig 的取值边界被拒绝。
  if (/[\x00-\x09\x0b-\x1f\x7f]/.test(text)) throw new Error('generated config contains control characters');
  if (!text.includes('http:') || !text.includes('routers:') || !text.includes('services:')) {
    throw new Error('generated config missing sections');
  }
  const lines = text.split('\n');
  const names = new Set();
  for (const a of allocations) {
    const name = routerNameFor(a.hostname);
    if (names.has(name)) throw new Error(`duplicate router name: ${name}`);
    names.add(name);
    // 同名字段必须同时出现在 routers 与 services 两节（各一次，成对）。
    const count = lines.filter((l) => l === `    ${name}:`).length;
    if (count < 2) throw new Error(`missing router or service for ${name}`);
  }
  return true;
}

/**
 * 从 DB 读取路由所需 desired state（active/allocated 网络 + 未释放 allocation → backend URL
 * + active LiteLLM binding → 发布事实：fde_name/subnet/virtual key）。
 * virtual key 明文只进返回值（渲染进 mode 600 文件），**绝不写日志/错误消息**（调用方同责）。
 *
 * issue #474 S2：本函数是「DB 行 → 边缘后端」的唯一咽喉，所以后端 URL / hostname / 网段
 * 三样**全部在这里过白名单**（`routebackends.js`），不再是内联拼一个字符串：
 *   · 预览后端走 `buildPreviewBackend()`（网段规范 + 池归属 + 前缀 + base+2 + 端口闭区间 + hostname 重算）；
 *   · hostname 与「该 FDE 在 fde_networks 里那一行」做**交叉**判据（allocation.subnet 必须等于该 FDE
 *     自己的分配网段）——单看 allocation 行自己，脏行与正行长得一样，必须换个来源比；
 *   · LLM binding 的 subnet 同一判据（它进 `ClientIP()`，决定虚拟 key 的注入范围）。
 * 任一不满足 ⇒ 抛错（调用方按「读取或校验失败」处理：保留 last-known-good，绝不写盘）。
 */
export async function readRouteDesiredState(pool, config) {
  const networks = await pool.query(
    `SELECT n.fde_id, n.subnet, u.fde_name
       FROM fde_networks n
       JOIN users u ON u.id = n.fde_id
      WHERE n.state IN ('allocated', 'active')
      ORDER BY n.subnet`,
  );
  const llmRows = await pool.query(
    `SELECT b.fde_id, b.api_key, u.fde_name, n.subnet
       FROM fde_llm_bindings b
       JOIN users u ON u.id = b.fde_id
       JOIN fde_networks n ON n.fde_id = b.fde_id AND n.state IN ('allocated', 'active')
      WHERE b.state = 'active' AND b.gateway = 'litellm'
        AND b.api_key IS NOT NULL AND b.api_key <> ''
      ORDER BY u.fde_name`,
  );
  const allocs = await pool.query(
    `SELECT a.id, a.fde_id, a.hostname, a.port, n.subnet, u.fde_name
       FROM port_allocations a
       JOIN fde_networks n ON n.fde_id = a.fde_id AND n.state IN ('allocated', 'active')
       JOIN users u ON u.id = a.fde_id
      WHERE a.state <> 'released'
      ORDER BY a.hostname`,
  );
  // 每 FDE 自己的分配网段（hostname 重算与前缀的交叉判据来源；同一 fde 多行取首行，与 JOIN 语义一致）。
  const subnetByFde = new Map();
  const prefixByFde = new Map();
  for (const n of networks.rows) {
    if (!subnetByFde.has(n.fde_id)) {
      subnetByFde.set(n.fde_id, n.subnet);
      prefixByFde.set(n.fde_id, parseCidr(n.subnet).prefixLen);
    }
  }
  const allocations = allocs.rows.map((a) => {
    // FDE 关联（评审 F2 第 4 条）：allocation 关联到的网段必须就是该 FDE 自己那一行。
    if (!subnetByFde.has(a.fde_id)) {
      const err = new Error(`allocation ${a.id} references fde ${a.fde_id} without an allocated network`);
      err.code = 'fde_subnet_association_missing';
      throw err;
    }
    if (a.subnet !== subnetByFde.get(a.fde_id)) {
      const err = new Error(
        `allocation ${a.id} subnet ${JSON.stringify(a.subnet)} does not match fde ${a.fde_id} allocated subnet ${JSON.stringify(subnetByFde.get(a.fde_id))}`,
      );
      err.code = 'fde_subnet_association_mismatch';
      throw err;
    }
    // 后端 = FDE 主容器固定位 .2（topology §3/§4-L2）；构造与校验同处（#474 S2）。
    const backendUrl = buildPreviewBackend({
      subnet: a.subnet,
      prefix: prefixByFde.get(a.fde_id),
      port: Number(a.port),
      hostname: a.hostname,
      fdeName: a.fde_name,
      baseDomain: config.baseDomain,
    });
    return {
      id: a.id,
      fde_id: a.fde_id,
      hostname: a.hostname,
      port: Number(a.port),
      backendUrl,
    };
  });
  return {
    allocations,
    sourceRanges: deriveSourceRanges(networks.rows),
    llmBindings: llmRows.rows.map((r) => {
      // LLM binding 的 subnet 同一判据：它是 `ClientIP()` 的实参 = 虚拟 key 的注入范围（评审 F2 第 5 条）。
      assertFdeSubnet(r.subnet, { expectedPrefix: prefixByFde.get(r.fde_id) ?? undefined });
      return {
        fdeName: r.fde_name,
        subnet: r.subnet,
        apiKey: r.api_key ?? null,
      };
    }),
  };
}

/** 领取 route_outbox head 行（revision==head），丢弃 revision<head 的晚到旧事件。 */
async function claimRouteRows(pool, workerId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `UPDATE route_outbox o
         SET state = 'published', published_at = now(), last_error = NULL
        FROM route_revisions r
       WHERE o.aggregate = r.aggregate AND o.aggregate_id = r.aggregate_id
         AND o.revision < r.revision AND o.state = 'pending'`,
    );
    const rows = await client.query(
      `UPDATE route_outbox o
          SET state = 'processing', claimed_at = now(), lease_until = now() + interval '60 seconds', worker_id = $1
        WHERE o.state = 'pending'
          AND o.id IN (
            SELECT o2.id FROM route_outbox o2
            JOIN route_revisions r ON r.aggregate = o2.aggregate AND r.aggregate_id = o2.aggregate_id AND r.revision = o2.revision
            WHERE o2.state = 'pending'
            ORDER BY o2.created_at
            FOR UPDATE OF o2 SKIP LOCKED
            LIMIT 100
          )
        RETURNING o.id, o.aggregate, o.aggregate_id, o.revision, o.op`,
      [workerId],
    );
    await client.query('COMMIT');
    return rows.rows;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function markRoutePublished(pool, id) {
  await pool.query(
    `UPDATE route_outbox SET state = 'published', published_at = now(), last_error = NULL WHERE id = $1`,
    [id],
  );
}

async function markRouteFailed(pool, id, error) {
  await pool.query(
    `UPDATE route_outbox SET attempts = attempts + 1, last_error = $2,
       state = CASE WHEN attempts + 1 >= $3 THEN 'failed' ELSE 'pending' END,
       claimed_at = NULL, lease_until = NULL, worker_id = NULL
     WHERE id = $1`,
    [id, String(error?.message ?? error), MAX_ATTEMPTS],
  );
}

/**
 * F3-5（启动重建失败补偿）：写一条全量重建 outbox 行（aggregate='full_rebuild'）作为重试信号。
 * 选 (a)「写 pending outbox 行触发循环重试」而非 (b)「定时兜底全量重建」的理由：复用既有
 * claim/租约/重试/标记链路（含 crash 恢复），不引入新的时间轮询维度；无 pending 行时循环照常 250ms 低耗空转。
 */
export async function enqueueFullRebuild(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await enqueueRouteChange(client, {
      aggregate: 'full_rebuild',
      aggregateId: FULL_REBUILD_AGGREGATE_ID,
      op: 'upsert',
      payload: { reason: 'startup_rebuild_failed' },
    });
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * issue #474 S2 失败语义（三态，绝不合并）：
 *   · **合法空**——零 active LLM binding ⇒ `llmText === null`：这是**盘上不该有 llm-routes.yml** 的稳态，
 *     所以允许（且必须）unlink；
 *   · **有效配置**——两份文本都算出来且过了两道校验；
 *   · **读取或校验失败**——抛错（带 `stage`），调用方**保留 last-known-good**：一个字节都不写、
 *     也**绝不 unlink**（否则「DB 抖一下」就会把一份正在生效的含密配置抬成「无 LLM 可用」）。
 * 本函数只做「算 + 校」，不碰盘：「失败不写盘」在结构上而不是靠异常路径写得巧。
 */
async function renderRouteFiles(pool, config, { assertText = assertRenderedRouteText } = {}) {
  const state = await readRouteDesiredState(pool, config).catch((err) => {
    err.stage = 'read_desired_state';
    throw err;
  });
  let text;
  let llmText;
  try {
    text = generateTraefikConfig({
      portalHost: config.portalHost,
      portalInternalHosts: config.portalInternalHosts,
      portalBackendUrl: config.portalBackendUrl,
      entryPoint: config.traefikEntryPoint,
      secureEntryPoint: config.traefikSecureEntryPoint ?? null,
      allocations: state.allocations,
      sourceRanges: state.sourceRanges,
      // #450：管理台入口（config.js 恒提供；直接调用本函数且不带 adminHost 的老测试保持单入口快照）。
      adminHost: config.adminHost,
      adminEntryPoint: config.traefikAdminEntryPoint,
      adminIpAllowlist: config.adminIpAllowlist ?? [],
      // #1193：管理面 host + 其 service URL（config.js 提供；缺省空 ⇒ 不生成，老测试快照不变）。
      llmAdminHost: config.llmAdminHost ?? null,
      llmGatewayUrl: config.llmGatewayUrl,
    });
    validateTraefikConfig(text, state.allocations);
    llmText = generateLlmTraefikConfig({
      entryPoint: config.traefikEntryPoint,
      llmHost: config.llmHost,
      llmGatewayUrl: config.llmGatewayUrl,
      llmBindings: state.llmBindings,
    });
    validateLlmTraefikConfig(llmText, state.llmBindings);
  } catch (err) {
    err.stage = err.stage ?? 'render';
    throw err;
  }
  // 第二道（#474 评审 §4.4）：对**最终文本**的结构断言。不引 YAML parser，用严格文本判据：
  // 每个 `url:` 必命中「portal / LLM 网关 / 池内预览」三者的允许集合、每个 `Host()` 必在允许集合、
  // 每个 `ClientIP()` 必在 FDE 池内。与第一道（构造期）独立实现，所以能抦住「第一道被改坏」。
  try {
    assertText({
      text,
      llmText,
      config: {
        baseDomain: config.baseDomain,
        portalHost: config.portalHost,
        portalInternalHosts: config.portalInternalHosts,
        portalBackendUrl: config.portalBackendUrl,
        adminHost: config.adminHost,
        llmHost: config.llmHost,
        llmGatewayUrl: config.llmGatewayUrl,
        // #1193：让 assertText 把 `Host(litellm.<base>)` 当合法保留 host（见 reservedPlatformHosts）。
        llmAdminHost: config.llmAdminHost ?? null,
      },
      file: config.traefikDynamicFile ?? 'routes.yml',
      llmFile: config.traefikLlmDynamicFile ?? 'llm-routes.yml',
    });
  } catch (err) {
    err.stage = 'assert_final_text';
    throw err;
  }
  return { text, llmText, state };
}

/**
 * #474 审计（best-effort）：只允许 `{file, stage, reason, count}` 四个字段，**绝不记内容**。
 * `reason` 取 `err.code`（没有则固定哨兵）而不是 `err.message`：消息可能携带配置字面值，
 * 而红线只允许文件名 / kind / 时间 / sha8 / 字节数 / 失败阶段。审计自身失败不得拖垮主流程。
 */
async function auditGenerationRejected(pool, details) {
  try {
    await pool.query(
      `INSERT INTO audit_log (actor_id, action, target, details) VALUES ($1, $2, $3, $4)`,
      [null, 'admin.routes_generation_rejected', details.file, JSON.stringify(details)],
    );
  } catch {
    // 审计面不可用（DB 抖动的典型副产品）：不反串主流程的失败原因。
  }
}

/**
 * 全量重生成 Traefik 动态配置并原子替换（启动/定时对账用，不依赖 outbox 行）。
 * 拆两份文件：routes.yml（无密钥，0644）+ llm-routes.yml（含 virtual key 明文，**0600**，#38 B1）。
 *
 * F3 发布语义（fail-closed 硬红线：任何失败都不允许让「已撤销/已停用」的 key 继续被 Traefik 使用）。发布顺序与回滚：
 *   1. 先发含密文件 llm-routes.yml（**仅合法空** → unlink；有 binding → 写新内容 0600）；
 *   2. 再无密主文件 routes.yml（0644）——若第 2 步失败，主文件保持上一版不动，回滚删除
 *      llm-routes.yml（宁可不给 LLM 路由，也不让旧 key 在新主配置下继续生效），再抛错；
 *   3. 若第 1 步含密文件发布本身失败（写或 unlink）→ 主文件不动（保持上一版），并尽力摘除盘上
 *      旧含密文件；摘除失败属异常态，错误/日志必须明示「含密文件可能残留」，绡不静默。
 *
 * #474：在第 1 步**之前**还有一道「算+校」（`renderRouteFiles`）：它失败 ⇒ 上面三步**一步也不跑**
 * （保留 last-known-good），并记 `admin.routes_generation_rejected` + warn（只记元数据）。
 */
export async function rebuildRoutes(pool, config, { log = console, assertText = assertRenderedRouteText } = {}) {
  const target = path.join(config.traefikDynamicDir, config.traefikDynamicFile ?? 'routes.yml');
  const llmTarget = path.join(config.traefikDynamicDir, config.traefikLlmDynamicFile ?? 'llm-routes.yml');

  // 第 0 步：算 + 两道校。失败 = **一个字节不写、一个文件不抹**（last-known-good）。
  // `assertText` 是测试缝（不是旋钮：默认就是真断言，生产不传）——第二道在写盘前真的被调到，
  // 需要一个能直接观察的入口，否则「删掉第二道」这种变异只能靠间接推。
  let rendered;
  try {
    rendered = await renderRouteFiles(pool, config, { assertText });
  } catch (err) {
    const stage = err.stage ?? 'unknown';
    const count = err.count ?? null;
    await auditGenerationRejected(pool, {
      file: stage === 'render' || stage === 'assert_final_text' ? path.basename(llmTarget) : path.basename(target),
      stage,
      reason: err.code ?? 'route_generation_rejected',
      count,
    });
    // 红线：warn 只有阶段与 code，**没有 err.message**（消息可能带配置字面值）。
    log.warn?.(`[routes] 路由生成被拒（stage=${stage} reason=${err.code ?? 'unknown'}）⇒ 保留 last-known-good，不写盘`);
    // 向上**原样抱**原错（保留可诊断的 code/消息）但补上 stage；日志面自己负责不印正文。
    // （生成器的消息口径：只 echo hostname / entryPoint / cidr / URL，**从不 echo apiKey**。）
    err.stage = stage;
    err.code = err.code ?? 'route_generation_rejected';
    throw err;
  }
  const { text, llmText, state } = rendered;

  // 第 1 步：先发含密文件（零 binding → unlink；有 binding → 写新内容）。
  try {
    if (llmText === null) {
      // 零 binding：文件不得存在（见 LLM_EMPTY_CONFIG 注释——任何形式的空文件都会连坐整个目录）。
      // unlink 原子；ENOENT 幂等。
      await fs.promises.unlink(llmTarget).catch((e) => { if (e?.code !== 'ENOENT') throw e; });
    } else {
      // 红线：本文件含 LiteLLM virtual key 明文，必须 0600（key 只存在于 DB → 内存 → mode 600 文件）。
      atomicWriteFile(llmTarget, llmText, { mode: 0o600, root: config.traefikDynamicDir });
    }
  } catch (err) {
    // 第 1 步失败：主文件保持上一版不动（不进入第 2 步）；尽力摘除盘上旧含密文件，
    // 绝不静默——摘除失败必须明示「含密文件可能残留」异常态（旧 virtual key 可能仍被 Traefik 使用）。
    try {
      await fs.promises.unlink(llmTarget);
      log.warn?.(`[routes] llm-routes.yml publish failed (${err.message}); 已摘除含密文件，主文件保持上一版`);
    } catch (e2) {
      // D3（Round D 评审）：ENOENT = 含密文件本就不在 = fail-closed 已达成（无任何含 key 文件
      // 可被 Traefik 使用），视为摘除成功，绝不误报「可能残留」。
      if (e2?.code === 'ENOENT') {
        log.warn?.(`[routes] llm-routes.yml publish failed (${err.message}); 含密文件本就不存在（fail-closed 状态达成），主文件保持上一版`);
        throw new Error(`llm-routes.yml publish failed: ${err.message}; 主文件保持上一版`);
      }
      log.error?.(`[routes] llm-routes.yml publish failed (${err.message}) 且旧含密文件摘除失败: ${e2.message} —— 含密文件可能残留，旧 virtual key 可能仍被 Traefik 使用（异常态）`);
      throw new Error(`llm-routes.yml publish failed: ${err.message}; 含密文件可能残留（摘除失败: ${e2.message}）`);
    }
    throw new Error(`llm-routes.yml publish failed: ${err.message}; 已摘除含密文件，主文件保持上一版`);
  }

  // 第 2 步：再无密主文件。失败 → fail-closed 回滚：删除 llm-routes.yml（宁可无 LLM 路由，
  // 也不让含 key 的 llm 文件与旧/新主文件组合被 Traefik 继续使用），再抛错。
  try {
    atomicWriteFile(target, text, { mode: 0o644, root: config.traefikDynamicDir });
  } catch (err) {
    // N4（Round C 评审）：回滚摘除失败与第 1 步**同一严格口径**——绝不谎称「已摘除」：
    // 旧代码 unlink 失败被 .catch(() => {}) 吞掉后仍 warn「已摘除」，撒谎（旧 key 文件可能仍被
    // Traefik 使用）。摘除失败必须 error 级明示「含密文件可能残留」，并把该事实带进抛出的错误。
    try {
      await fs.promises.unlink(llmTarget);
      log.warn?.(`[routes] routes.yml publish failed (${err.message}); fail-closed：已摘除 llm-routes.yml，含密文件不再被 Traefik 使用`);
    } catch (e2) {
      // D3（Round D 评审）：ENOENT = 含密文件本就不在 = fail-closed 已达成，视为摘除成功，
      // 只抛原始的主文件发布错误，绝不误报「可能残留」。
      if (e2?.code === 'ENOENT') {
        log.warn?.(`[routes] routes.yml publish failed (${err.message}); fail-closed：含密文件本就不存在（fail-closed 状态达成）`);
        throw err;
      }
      log.error?.(`[routes] routes.yml publish failed (${err.message}) 且含密文件 llm-routes.yml 摘除失败: ${e2.message} —— 含密文件可能残留，旧 virtual key 可能仍被 Traefik 使用（异常态）`);
      throw new Error(`routes.yml publish failed: ${err.message}; 含密文件可能残留（摘除失败: ${e2.message}）`);
    }
    throw err;
  }

  // 第 3 步：#450 D5 证书装载面。与上面两份路由文件同一轮物化，但**失败隔离**：
  // 证书面坏了只降级成「管理台入口用 Traefik 内建自签证书」，不许拖垮用户面与全部预览。
  let tlsOut;
  try {
    tlsOut = await materializeTlsAssets({ dynamicDir: config.traefikDynamicDir, log });
  } catch (err) {
    log.warn?.(`[routes] tls.yml 物化异常（不影响路由）：${err.message}`);
    tlsOut = { target: '', published: false, reason: err.message };
  }

  return {
    target,
    llmTarget,
    llmPublished: llmText !== null,
    // #450 D5：tls.yml 与两份路由文件**互不重叠、各自独立物化**（证书换新不需重启边缘）。
    tlsTarget: tlsOut.target,
    tlsPublished: tlsOut.published,
    allocations: state.allocations.length,
    sourceRanges: state.sourceRanges,
    llmBindings: state.llmBindings.length,
  };
}

/** 消费一轮 route_outbox：全量重生成一份 Traefik 动态配置并原子替换。 */
export async function runRoutesOnce(pool, config, { log = console, workerId = 'routes-1' } = {}) {
  const rows = await claimRouteRows(pool, workerId);
  // #506：`claimed` 是给消费循环看的**退避信号**（本次认领了几行）。与 `processed` 分开是有意的：
  // 发布失败时 processed=0 而 claimed>0，那种情行由异常分支的 BACKOFF_MS 接管，不该走空闲退避。
  if (rows.length === 0) return { processed: 0, claimed: 0 };
  try {
    const out = await rebuildRoutes(pool, config, { log });
    for (const row of rows) await markRoutePublished(pool, row.id);
    return { processed: rows.length, claimed: rows.length, target: out.target };
  } catch (err) {
    log.warn?.(`[routes] publish failed: ${err.message}`);
    for (const row of rows) await markRouteFailed(pool, row.id, err);
    throw err;
  }
}

/** 崩溃恢复：回收 processing 且租约过期的孤儿行。 */
export async function recoverRouteOrphans(pool) {
  await pool.query(
    `UPDATE route_outbox
        SET state = 'pending', attempts = attempts + 1, claimed_at = NULL, lease_until = NULL, worker_id = NULL
      WHERE state = 'processing' AND lease_until < now()`,
  );
}

/** 启动常驻消费循环（由 cli serve 调用）。 */
export function startRoutesLoop(pool, config, {
  log = console,
  workerId = 'routes-1',
  onPause,
  // issue #506 旋钮与可测缝：生产不传 ⇒ 真 setTimeout / Date.now / env 默认值；
  // 单测注入假时钟与假 sleep（判据是「退避真的发生」，不是「代码里有 sleep」）。
  sleep = sleepCancellable,
  now = () => Date.now(),
  // #506 评审①：旋钮带上安全上限；越界/非法 ⇒ 回落默认 + warn（`log` 在同一参数列表里已先绑定）。
  idleBackoffMaxMs = envInt('ROUTE_IDLE_BACKOFF_MAX_MS', IDLE_BACKOFF_MAX_MS_DEFAULT, { max: MAX_BACKOFF_MS_SAFE, log }),
  orphanRecoveryIntervalMs = envInt('ROUTE_ORPHAN_RECOVERY_INTERVAL_MS', ORPHAN_RECOVERY_INTERVAL_MS_DEFAULT, { max: ORPHAN_RECOVERY_INTERVAL_MS_SAFE, log }),
} = {}) {
  let consecutiveFailures = 0;
  // #506：连续空闲拍数（认领到活就清 0）与孤儿回收上次跑的时刻。
  let idleTicks = 0;
  let lastOrphanRecoveryAt = Number.NEGATIVE_INFINITY; // 首拍必跑一次（保留原语义：启动就回收孤儿）
  const abort = new AbortController();
  // N5（Round C 评审）：启动重建失败且 full_rebuild 入队**也**失败（如 DB 抖动）时，旧代码只 warn——
  // DB 恢复后不会再有任何全量重建触发。保留内存标记 needsFullRebuild：此后每次循环迭代
  // （消费 outbox 之前）重试入队，成功即清位。退避只拉长**等待**，不改变这条重试与消费顺序。
  let needsFullRebuild = false;
  const done = (async () => {
    // 启动全量重建（portal/Traefik 重启后从 DB 重建缺失状态，topology §8）。
    try {
      await rebuildRoutes(pool, config, { log });
    } catch (err) {
      log.warn?.(`[routes] startup rebuild failed: ${err.message}`);
      // F3-5：启动重建失败必须可重试——写一条 full_rebuild outbox 行，循环消费到即重试全量重建
      //（不改成高频轮询；outbox 行本身带 claim/租约/重试语义，见 enqueueFullRebuild 注释）。
      try {
        await enqueueFullRebuild(pool);
        log.warn?.('[routes] startup rebuild 失败：已写入 full_rebuild outbox 行，等待循环重试');
      } catch (e2) {
        needsFullRebuild = true;
        log.warn?.(`[routes] enqueue full_rebuild row failed: ${e2.message}；已置 needsFullRebuild 标记，循环内将持续重试入队`);
      }
    }
    while (!abort.signal.aborted) {
      try {
        // N5：标记为真 → 消费 outbox 之前先重试入队（成功清位；失败保持标记，下轮继续）。
        if (needsFullRebuild) {
          try {
            await enqueueFullRebuild(pool);
            needsFullRebuild = false;
            log.warn?.('[routes] full_rebuild 入队重试成功：循环将消费该行走全量重建');
          } catch (e2) {
            log.warn?.(`[routes] full_rebuild 入队重试仍失败: ${e2.message}（needsFullRebuild 保持，下轮继续）`);
          }
        }
        // #506：孤儿回收是一条 UPDATE，与「本轮有没有活」无关 ⇒ 独立节拍，不每拍跑。
        const tickAt = now();
        if (tickAt - lastOrphanRecoveryAt >= orphanRecoveryIntervalMs) {
          await recoverRouteOrphans(pool);
          lastOrphanRecoveryAt = tickAt;
        }
        const { claimed = 0 } = await runRoutesOnce(pool, config, { log, workerId });
        consecutiveFailures = 0;
        idleTicks = claimed > 0 ? 0 : idleTicks + 1;
        if (!(await sleep(idleDelayMs(idleTicks, idleBackoffMaxMs), abort.signal))) break;
      } catch (err) {
        consecutiveFailures += 1;
        log.warn?.(`[routes] loop error: ${err.message}`);
        onPause?.('routes', err);
        const backoff = BACKOFF_MS[Math.min(consecutiveFailures - 1, BACKOFF_MS.length - 1)];
        if (!(await sleep(backoff, abort.signal))) break;
      }
    }
  })();
  // issue #506 评审③：`done` 是裸 async IIFE 的 Promise，`cli.js` 过去不消费它 ⇒ 循环里
  // `onPause` / `log.warn` / 注入的 `sleep` 在异常分支抛错时，`done` 变 rejected 且无人 catch
  // = **未捕获拒绝**（本仓已知陷阱：测试摘要全绿，进程却 rc=1）。所以启动时**立刻**挂处理器。
  // 语义没动：`done` 仍是同一个 promise（await 它照样看到 resolve/reject），`settled` 是
  // 「永不拒绝」的那份，给只想等退出、不关心失败细节的调用方用。
  let loopFailure = null;
  const settled = done.catch((err) => {
    loopFailure = err;
    try {
      log.warn?.(`[routes] 消费循环异常退出（已就地接住，未成为未捕获拒绝）：${err?.message ?? err}`);
    } catch {
      // 日志面自己坏了（注入的 log.warn 抛错）不许再制造第二条未捕获拒绝
    }
  });
  return {
    stop() {
      abort.abort(); // 可中断：退避等待中的那一拍必须立刻断开，否则关闭最多白等 idleBackoffMaxMs
    },
    done, // 循环真正退出时 resolve（优雅关闭与单测可 await；拒绝也照原样冒给 await 它的人）
    // #506 评审③：已挂拒绝处理器的版本（永不拒绝）。优雅关闭走 `stopLoopsAndWait` 用它也行，
    // 单测想断言「没有未捕获拒绝」时 await 这一份，不会自己把拒绝吃掉又漏掉别的。
    settled,
    /** #506 评审③：循环异常退出时的那个错误（正常退出为 null）。 */
    failure: () => loopFailure,
  };
}
