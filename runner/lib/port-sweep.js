// 非法监听者周期清扫（application-shelf 草案切片 8；docs/design/application-shelf.md §10.2）。
//
// 定位（必须显式记录）：本模块**取代** #246/#361 的「平台只观测、不做容器侧端口管控」不变式——
// 观测层（lib/listeners.js，迁移 0022）继续只读上报；本模块在其之上做**执法**：容器内周期采样
// 监听者并与 claim 集合比对，非回环的非法监听按 SIGTERM → 宽限 → SIGKILL 处置。
//
// 判据（§10.2 逐条落点）：
//   - **回环一律忽略**：`127.0.0.0/8`（含 `127.0.0.1`、Docker 内嵌 DNS `127.0.0.11`）与 `::1` 直接跳过，
//     不杀也不告警（用户可以在容器里跑自己的本地服务）；`0.0.0.0` / `::` 通配监听**不是**回环，参与执法。
//   - **claim 集合缺失/过期 ⇒ 只告警不杀**：claim 集由 portal 经 U4 心跳响应下发（agentd 无 DB）；
//     缺失（旧 portal / 下行失败）或过期（心跳断了太久）时一切非法只产生 warn 事件。
//   - 已 claim 端口：进程 cwd 必须在该 application 目录内且 cmdline 匹配 launch_command，否则非法。
//   - **击杀安全闸**：观测完整可靠（监听地址、pid+启动时刻、cwd、cmdline 全齐、同端口无跨 uid 歧义）
//     才允许杀；PID 1 / agentd 自身 / 平台进程（`/opt/erix` 运行时，#468 D4 同判据）一律跳过；
//     击杀前复核 pid 启动时刻，防 PID 复用误杀新租户。
//   - 默认 **warn-only**（rollout 先告警；`ERIX_PORT_SWEEP_ENFORCE=1` 打开执法），迁移后旧监听全属
//     「未 claim」（旧 allocation 已整批 released），warn-only 期正好给用户重 claim 的窗口。
//
// launch_command 匹配规则（§14 未决项在此定标一版，可改）：把两边按空白切成 argv token 序列，
// **launch_command 的 token 作为观测 cmdline token 的连续子序列**即算匹配；token 里任一边含 `/` 时
// 按 basename 比较（claim `npm run dev` 匹配观测 `/usr/local/bin/npm run dev`）。⚠ 这是宽松规则的初版，
// 收紧（严格 argv 相等）只需替换 `launchCommandMatches`，判据面在测试里逐条钉住。
//
// 采样：监听地址维度自建（listeners.js 的采样按端口归并、不带地址），进程身份富化**复用**
// listeners.js 的 collectListeners（setuid/Yama/Docker DNS 的裁决都在那边，不复制第二份）；
// 采样器可注入（单测用假 /proc 夹具，AGENTS.md §4 测试隔离）。
import fs from 'node:fs';
import path from 'node:path';
import { collectListeners } from './listeners.js';

const LISTEN_STATE = '0A';            // /proc/net/tcp 的 st 列：0A = TCP_LISTEN
/** `127.0.0.11` 在 /proc/net/tcp 里的地址段（Docker 内嵌 DNS，#468 D5；它也在 127/8 里 ⇒ 回环判据天然覆盖）。 */
const DOCKER_EMBEDDED_DNS_ADDR = '0B00007F';
/** 平台代码目录（agentd/worker 运行时；与 portalloc.js 的 isPlatformCodeDir / #468 D4 同一判据）。 */
export const PLATFORM_CODE_DIR = '/opt/erix';
/** SIGTERM → SIGKILL 的默认宽限（ms）；§14 未决项的初值，env 可调。 */
export const SWEEP_GRACE_MS_DEFAULT = 5_000;

function readOrNull(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return null; }
}

/** /proc/net/tcp 的 v4 地址段（小端 8 hex）→ 点分十进制。 */
export function decodeV4Addr(hex) {
  if (!/^[0-9a-fA-F]{8}$/.test(hex)) return null;
  const octets = [];
  for (let i = 6; i >= 0; i -= 2) octets.push(parseInt(hex.slice(i, i + 2), 16));
  return octets.join('.');
}

/** /proc/net/tcp6 的地址段（4 个 32bit 小端字）→ 16 字节数组；解析不了 ⇒ null。 */
export function decodeV6Bytes(hex) {
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) return null;
  const bytes = [];
  for (let w = 0; w < 4; w += 1) {
    const word = hex.slice(w * 8, w * 8 + 8);
    for (let b = 3; b >= 0; b -= 1) bytes.push(parseInt(word.slice(b * 2, b * 2 + 2), 16));
  }
  return bytes;
}

/** v6 的展示形（简版：全零 `::`、回环 `::1` 用缩写，其余逐组）。 */
function formatV6(bytes) {
  if (bytes.every((b) => b === 0)) return '::';
  if (bytes.slice(0, 15).every((b) => b === 0) && bytes[15] === 1) return '::1';
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16));
  return groups.join(':');
}

/**
 * 回环 v6 判据（PR #1381 评审 S8）：`::1`，或 IPv4-mapped 回环段 `::ffff:127.0.0.0/8`——
 * 前 10 字节全 0 + 第 11/12 字节 `ff ff` + 第 13 字节 127（末 4 字节首字节）。双栈监听（v6 上
 * bind `[::]` 后对端走 v4）在内核里常以 ::ffff:x 形态出现，漏判会把回环服务误判成非法监听。
 */
export function isV6LoopbackBytes(bytes) {
  if (bytes.length !== 16) return false;
  if (bytes.slice(0, 15).every((b) => b === 0) && bytes[15] === 1) return true; // ::1
  return bytes.slice(0, 10).every((b) => b === 0) && bytes[10] === 0xff && bytes[11] === 0xff && bytes[12] === 127;
}

/**
 * 从 /proc/net/tcp{,6} 读 LISTEN 行 → [{port, listen_addr, is_loopback, uid}]。
 * 回环判据：v4 首字节 127（覆盖 127.0.0.1 与 127.0.0.11）；v6 `::1` 与 IPv4-mapped `::ffff:127/8`（S8）。
 * 通配 `0.0.0.0` / `::` 是「可被外部到达」的监听 ⇒ is_loopback=false，参与执法（§10.2 wild listener）。
 */
export function listenSocketsWithAddr(procPath) {
  const out = [];
  for (const f of ['net/tcp', 'net/tcp6']) {
    const text = readOrNull(path.join(procPath, f));
    if (!text) continue;
    for (const line of text.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10 || cols[3] !== LISTEN_STATE) continue;
      const [addrHex, portHex] = (cols[1] || '').split(':');
      const port = portHex ? parseInt(portHex, 16) : NaN;
      if (!Number.isFinite(port) || port <= 0) continue;
      const uid = Number(cols[7]);
      if (f === 'net/tcp') {
        if ((addrHex || '').toUpperCase() === DOCKER_EMBEDDED_DNS_ADDR) continue; // 运行时解析器，永不是用户服务
        const addr = decodeV4Addr(addrHex || '');
        if (!addr) continue;
        out.push({ port, listen_addr: addr, is_loopback: addr.startsWith('127.'), uid: Number.isFinite(uid) ? uid : null });
      } else {
        const bytes = decodeV6Bytes(addrHex || '');
        if (!bytes) continue;
        const isLoop = isV6LoopbackBytes(bytes);
        out.push({ port, listen_addr: formatV6(bytes), is_loopback: isLoop, uid: Number.isFinite(uid) ? uid : null });
      }
    }
  }
  return out;
}

/**
 * 扫样一次：地址维度（本模块）+ 进程身份维度（复用 listeners.js）按端口合并。
 * 同一端口多地址（v4+v6 / 多 bind）⇒ 任一非回环地址即参与执法；`ambiguous` = 同端口出现多个
 * 不同 owner uid（SO_REUSEPORT / 跨用户撞车）⇒ 进程归属不可靠，击杀闸会挡下。绝不 throw。
 */
export function collectListenerSample({ procPath = '/proc', home = null, setuid = null, maxEntries = 64 } = {}) {
  try {
    const sockets = listenSocketsWithAddr(procPath);
    if (sockets.length === 0) return [];
    const detailed = collectListeners({ procPath, home, ...(setuid ? { setuid } : {}) });
    const detailByPort = new Map(detailed.map((e) => [e.port, e]));
    const merged = new Map();
    for (const s of sockets) {
      let m = merged.get(s.port);
      if (!m) {
        const d = detailByPort.get(s.port) ?? {};
        m = {
          port: s.port, addrs: [], uids: [], is_loopback: true,
          pid: d.pid ?? null, uid: d.uid ?? null, cwd: d.cwd ?? null, cmd: d.cmd ?? null,
          started_at: d.started_at ?? null, started_ms: d.started_at ? Date.parse(d.started_at) : null,
        };
        merged.set(s.port, m);
      }
      m.addrs.push(s.listen_addr);
      if (s.uid !== null && s.uid !== undefined) m.uids.push(s.uid);
      if (!s.is_loopback) m.is_loopback = false;
    }
    for (const m of merged.values()) {
      m.listen_addr = [...new Set(m.addrs)].join(',');
      m.ambiguous = new Set(m.uids).size > 1;
      delete m.addrs;
      delete m.uids;
    }
    return [...merged.values()].sort((a, b) => a.port - b.port).slice(0, maxEntries);
  } catch {
    return [];
  }
}

/** `~/x` 形态在已知 home 时展开（obs/app_dir 两侧同法；home 未知时保持 `~` 原样做字面比较）。 */
function resolveTilde(p, home) {
  if (typeof p !== 'string' || !home) return p;
  if (p === '~') return home;
  return p.startsWith('~/') ? home + p.slice(1) : p;
}

/** cwd 是否在 application 目录内（目录本身或其任意子目录）。 */
export function cwdInsideAppDir(cwd, appDir, home = null) {
  const a = resolveTilde(cwd, home);
  const b = resolveTilde(appDir, home);
  if (typeof a !== 'string' || typeof b !== 'string' || b === '') return false;
  return a === b || a.startsWith(b + '/');
}

function tokenEq(want, got) {
  if (want === got) return true;
  // 含 `/` 的 token 按 basename 比较（claim 里的 `npm` 匹配观测里的 `/usr/local/bin/npm`）。
  if (want.includes('/') || got.includes('/')) {
    return path.basename(want) === path.basename(got);
  }
  return false;
}

/**
 * launch_command ↔ 观测 cmdline 的匹配（未决项初版规则，见文件头）：launch_command 的 token 序列
 * 是观测 cmdline token 序列的**连续子序列** ⇒ 匹配。两边都先折叠空白。
 */
export function launchCommandMatches(cmdline, launchCommand) {
  if (typeof cmdline !== 'string' || typeof launchCommand !== 'string') return false;
  const got = cmdline.trim().replace(/\s+/g, ' ').split(' ').filter(Boolean);
  const want = launchCommand.trim().replace(/\s+/g, ' ').split(' ').filter(Boolean);
  if (want.length === 0 || got.length < want.length) return false;
  for (let i = 0; i + want.length <= got.length; i += 1) {
    let ok = true;
    for (let j = 0; j < want.length; j += 1) {
      if (!tokenEq(want[j], got[i + j])) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

/** 击杀安全闸的「观测完整可靠」判据：地址/身份/cwd/cmdline 全齐、无 uid 歧义、有启动时刻（PID 复用复核的前提）。 */
export function observationComplete(obs) {
  return !!obs
    && !!obs.listen_addr
    && Number.isInteger(obs.pid) && obs.pid > 0
    && obs.started_ms !== null && obs.started_ms !== undefined
    && typeof obs.cwd === 'string' && obs.cwd !== ''
    && typeof obs.cmd === 'string' && obs.cmd !== ''
    && obs.ambiguous !== true;
}

/** 平台进程（不许杀）：cwd 在 /opt/erix 下或 cmdline 里出现 /opt/erix 路径（#468 D4 同判据）。 */
export function isPlatformProcess(obs, platformDir = PLATFORM_CODE_DIR) {
  const hit = (v) => typeof v === 'string' && (v === platformDir || v.startsWith(`${platformDir}/`) || v.includes(`${platformDir}/`));
  return hit(obs?.cwd) || hit(obs?.cmd);
}

/**
 * 纯判定：给观测样本 + claim 集合，逐端口出裁决（不执行任何副作用，单测直接钉）。
 * ⚠ claimsPresent 的默认值是**派生**的（PR #1381 评审 S5，fail-closed）：缺省 = `Array.isArray(claims)`；
 *   且无论调用方传什么，`claims` 非数组一律按「缺失」处理（只告警不杀）——旧默认 `true` 在 claims
 *   缺失时是 fail-open 的（拿空 claim 集去杀进程）。
 * @param {{sample:object[], claims:object[]|null, claimsPresent?:boolean, claimsStale?:boolean,
 *          selfPid?:number, platformDir?:string, home?:string|null}} input
 * @returns {{obs:object, verdict:'ignore'|'ok'|'warn'|'kill', reason:string}[]}
 */
export function decideSweep({ sample, claims, claimsPresent = Array.isArray(claims), claimsStale = false, selfPid = null, platformDir = PLATFORM_CODE_DIR, home = null }) {
  // S5：「claim 已知」的事实判据只能来自 claims 本身是数组；显式 claimsPresent=true 也翻不响这个事实。
  const claimsKnown = Array.isArray(claims) && claimsPresent !== false;
  const claimsByPort = new Map((Array.isArray(claims) ? claims : []).map((c) => [Number(c.port), c]));
  const out = [];
  for (const obs of sample ?? []) {
    if (obs.is_loopback) { out.push({ obs, verdict: 'ignore', reason: 'loopback' }); continue; }
    const claim = claimsByPort.get(obs.port);
    let illegal = null;
    if (!claim) {
      illegal = 'unclaimed_port';
    } else if (!claim.app_dir || !cwdInsideAppDir(obs.cwd, claim.app_dir, home)) {
      illegal = 'claim_cwd_mismatch';
    } else if (!claim.launch_command || !launchCommandMatches(obs.cmd, claim.launch_command)) {
      illegal = 'claim_cmd_mismatch';
    }
    if (illegal === null) { out.push({ obs, verdict: 'ok', reason: 'claimed_match' }); continue; }
    // 击杀闸（任一不满足 ⇒ warn）：claim 集缺失/过期、观测不完整、受保护进程、claim 数据不完整。
    let gate = null;
    if (!claimsKnown) gate = 'claims_missing';
    else if (claimsStale) gate = 'claims_stale';
    else if (!observationComplete(obs)) gate = obs.ambiguous === true ? 'ambiguous_owner' : 'observation_incomplete';
    else if (obs.pid === 1 || (selfPid !== null && obs.pid === selfPid) || isPlatformProcess(obs, platformDir)) gate = 'protected_process';
    else if (claim && !claim.app_dir) gate = 'claim_no_app_dir';
    // claim 数据不完整（无 launch_command）⇒ 判据本身不可靠 ⇒ 不杀（写侧要求必填，这里只兜并发/脏数据）。
    else if (claim && !claim.launch_command) gate = 'claim_no_launch_command';
    out.push({ obs, verdict: gate ? 'warn' : 'kill', reason: gate ? `${illegal}:${gate}` : illegal });
  }
  return out;
}

/** 默认的信号发送（false = 进程已不存在/无权限，杀不动就交回上层只告警）。 */
export function defaultSignal(pid, signal) {
  try { process.kill(pid, signal); return true; } catch { return false; }
}

/** 默认「该 pid 此刻的启动时刻」（/proc/<pid>/stat 第 22 列 + btime）；读不到 ⇒ null。 */
export function defaultProcStartMs(procPath = '/proc', pid = null) {
  try {
    const stat = readOrNull(path.join(procPath, 'stat'));
    const b = stat ? /^btime\s+(\d+)/m.exec(stat) : null;
    if (!b || !Number.isInteger(pid)) return null;
    const pidStat = readOrNull(path.join(procPath, String(pid), 'stat'));
    if (!pidStat) return null;
    const close = pidStat.lastIndexOf(')');
    if (close === -1) return null;
    const fields = pidStat.slice(close + 1).trim().split(/\s+/);
    const ticks = Number(fields[19]);
    if (!Number.isFinite(ticks)) return null;
    return Math.round(Number(b[1]) * 1000 + (ticks / 100) * 1000);
  } catch {
    return null;
  }
}

function sweepEvent(d, { action, reason, signals = null }) {
  return {
    event: action,
    at: new Date().toISOString(),
    port: d.obs.port,
    listen_addr: d.obs.listen_addr ?? null,
    pid: d.obs.pid ?? null,
    cwd: d.obs.cwd ?? null,
    cmd: d.obs.cmd ?? null,
    reason,
    signals,
  };
}

/**
 * 一轮清扫：采样 → 判定 → 执行（SIGTERM → 宽限 → 复核启动时刻防 PID 复用 → SIGKILL）。
 * 全依赖可注入（sample/claims/signal/sleep/procStartMs/procPath/warnOnly/graceMs），单测不碰真 /proc 与真信号。
 * claimsPresent 缺省由 `Array.isArray(claims)` 派生（S5，同 decideSweep）；procPath 透传给默认的启动时刻
 * 复核（S7：`ERIX_PROC_PATH` 注入 fixture 时不再拿真 /proc 复核 ⇒ 不会恒判 `pid_reuse_or_gone`）。
 * @returns 事件数组（agentd 攒进心跳上行队列）：`{event:'warn'|'killed', port, listen_addr, pid, cwd, cmd, reason, signals, at}`
 */
export async function sweepOnce({
  sample, claims = null, claimsPresent = Array.isArray(claims), claimsStale = false,
  warnOnly = true, graceMs = SWEEP_GRACE_MS_DEFAULT, selfPid = null, home = null, platformDir = PLATFORM_CODE_DIR,
  signal = defaultSignal, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  procStartMs = null, procPath = '/proc', now = () => new Date(),
} = {}) {
  const listeners = typeof sample === 'function' ? (() => { try { return sample() ?? []; } catch { return []; } })() : (sample ?? []);
  const procMs = procStartMs ?? ((pid) => defaultProcStartMs(procPath, pid));
  void now;
  const decisions = decideSweep({ sample: listeners, claims, claimsPresent, claimsStale, selfPid, platformDir, home });
  const events = [];
  for (const d of decisions) {
    if (d.verdict === 'ignore' || d.verdict === 'ok') continue;
    if (d.verdict === 'warn') { events.push(sweepEvent(d, { action: 'warn', reason: d.reason })); continue; }
    if (warnOnly) { events.push(sweepEvent(d, { action: 'warn', reason: `${d.reason}:warn_only` })); continue; }
    // 击杀前置复核：pid 此刻仍在且启动时刻与采样一致（否则可能已是「复用同一 pid 的新进程」⇒ 不杀）。
    const liveMs = procMs(d.obs.pid);
    if (liveMs === null || (d.obs.started_ms != null && liveMs !== d.obs.started_ms)) {
      events.push(sweepEvent(d, { action: 'warn', reason: `${d.reason}:pid_reuse_or_gone` }));
      continue;
    }
    const signals = [];
    if (!signal(d.obs.pid, 'SIGTERM')) {
      events.push(sweepEvent(d, { action: 'warn', reason: `${d.reason}:sigterm_failed` }));
      continue;
    }
    signals.push('SIGTERM');
    await sleep(graceMs);
    const stillMs = procMs(d.obs.pid);
    if (stillMs !== null && (d.obs.started_ms == null || stillMs === d.obs.started_ms)) {
      // 还活着且还是「同一个进程」⇒ 升级 SIGKILL（复核不过 ⇒ 已退/被复用，不追杀）。
      if (signal(d.obs.pid, 'SIGKILL')) signals.push('SIGKILL');
    }
    events.push(sweepEvent(d, { action: 'killed', reason: d.reason, signals }));
  }
  return events;
}
