// portal/src/mcp-hub.js —— 平台侧 stdio MCP **进程池**（issue #946 阶段 2a，形态③「hub」）
//
// 契约：`docs/design/mcp-integration.md` §「形态③ hub」。一句话口径：
// **私网 MCP server 的凭据只在平台手里**，FDE 容器既不持凭据也不直连私网；
// 容器把 `tools/call` 交给平台，平台按「这个 FDE 有没有装且启用这个条目」放行，
// 自己维持常驻的 stdio 子进程池并转发调用。
//
// 为什么不 `import '../../runner/lib/mcp-client.js'`（**别当成疏忽去重构**）：
// portal 镜像的构建上下文与 `runner/` 隔离（见 `portal/src/build-info.js:1-9` 同一口径：
// 「跳包不 import，测试钉同步」）。runner 那份是**每 run 一次**的传输层（run 结束就 close），
// 而 hub 要的是**跨 run 常驻 + 懒启动 + 崩溃重启**，生命周期语义本来就不同。
// 因此这里自带一份最小 stdio 客户端，但**进程纪律照抄 runner**（不发明第二套）：
//   ① `detached:true` 自成进程组 ⇒ kill 打 `-pgid`（runner/lib/mcp-client.js:295）；
//   ② 关闭顺序 `stdin.end()` → `SIGTERM(-pgid)` → grace → `SIGKILL(-pgid)`，幂等（同文件 :442）；
//   ③ 组长自然退出**不补刀**（pgid 可能被 OS 复用，同文件 :323-326）；
//   ④ env **白名单** + 槽位值，不继承平台全量 env（同文件 :35-36 `STDIO_ENV_ALLOWLIST`）；
//   ⑤ `tools/call` **永不重试**（同文件 :9-10：工具可能已执行完副作用）；
//   ⑥ 日志与错误里**只许出现槽位名**，值一律 `***`（同文件 :133 `redactValues`）。
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---- 常量（默认值可注入，测试注入短退避/短宽限） ----

/** 凭据目录 env 名；缺省 `~/.config/mcp/creds`（口径：不进库、不进镜像、不下发 FDE）。 */
export const CREDS_DIR_ENV = 'MCP_CREDS_DIR';
export const DEFAULT_CREDS_DIR = '.config/mcp/creds';
/** stdio 子进程 env 白名单（与 `runner/lib/mcp-client.js:36` 同步）。 */
export const STDIO_ENV_ALLOWLIST = Object.freeze(['PATH', 'HOME', 'LANG', 'TZ', 'TMPDIR']);
/** 单请求默认超时（与 runner 同口径 60 s）。 */
export const DEFAULT_CALL_TIMEOUT_MS = 60_000;
export const MAX_CALL_TIMEOUT_MS = 300_000;
/** `SIGTERM → SIGKILL` 宽限（与 runner `CLOSE_GRACE_MS` 同值）。 */
export const CLOSE_GRACE_MS = 200;
/** stderr 只留末 4 KiB（与 runner `STDERR_KEEP_BYTES` 同值）。 */
export const STDERR_KEEP_BYTES = 4 * 1024;
/** 重启退避：起步 250 ms，指数 ×2，封顶 30 s（**有上限**：别无限重试打爆私网）。 */
export const BACKOFF_BASE_MS = 250;
export const BACKOFF_FACTOR = 2;
export const BACKOFF_MAX_MS = 30_000;
/** 连续启动失败到这个数就停在封顶退避上（不再加大，也不再省掉）。 */
export const BACKOFF_CEILING_FAILURES = 8;

export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const MCP_CLIENT_INFO = Object.freeze({ name: 'station-portal-mcp-hub', version: '1.0.0' });

/**
 * issue #981 ⑥：**单帧字节上限**。stdio 的 `stdoutBuf` 与 SSE 的 `buf` 都是「攒到分隔符才解析」，
 * 没有上限时一个不吐换行的 server 就能把宿主内存吃满。
 * 定在 32 MiB（评审必修④）：一帧超过 32 MiB 基本只可能是 server 在吐垃圾；而旧默认的 8 MiB 会
 * **截断既有的大工具结果通路**（runner 的 `clipLargeResult` 从 20 KiB 起就落盘，说明「大结果」合法）。
 * **代价**：合法的超大工具结果（>32 MiB 单帧）会被拒——需要那种规模就该走 artifact / 分片通路，
 * 不是靠一帧 JSON-RPC 硬扛。
 * 超限**直接失败并回收进程组**，不尝试从半帧恢复（半帧里的内容不可信）。
 * 与 `runner/lib/mcp-client.js` 的 `MCP_MAX_FRAME_BYTES` **同名同值**。
 */
export const MCP_MAX_FRAME_BYTES = 32 * 1024 * 1024;

/** 稳定错误码：端点把它原样放进 `{ ok:false, error:{ code } }`，绝不放值。 */
export const HUB_ERRORS = Object.freeze({
  UNREACHABLE: 'mcp_unreachable',
  TIMEOUT: 'mcp_call_timeout',
  BAD_RESPONSE: 'mcp_bad_response',
  BACKOFF: 'mcp_backoff',
  CLOSED: 'mcp_hub_closed',
  CREDS_MISSING: 'mcp_credential_missing',
  ITEM_NOT_FOUND: 'mcp_item_not_found',
  NOT_MCP: 'mcp_not_mcp_kind',
  /** issue #981 ⑥：拼帧缓冲（stdio `stdoutBuf` / SSE `buf`）超过单帧上限 ⇒ 整组回收，不从半帧恢复。 */
  FRAME_TOO_LARGE: 'mcp_frame_too_large',
});

/** 授权拒绝的 reason（进审计，只有这几个稳定名字）。 */
export const DENY_REASONS = Object.freeze({
  ITEM_NOT_FOUND: 'item_not_found',
  NOT_PUBLISHED: 'item_not_published',
  NOT_MCP: 'item_not_mcp',
  NOT_INSTALLED: 'not_installed',
  DISABLED: 'install_disabled',
  /** 容器身份里没 `fde_name`（无法回答“这个容器属于哪个 FDE”）⇒ 无法判据 ⇒ 只能拒。 */
  IDENTITY_MISSING: 'container_identity_missing',
});

/**
 * 错误码 → HTTP 状态（映射放这里而不是埋在 http.js 里：单测能直接钉住映射本身）。
 * 判据：hub 侧的失败都是「上游没答上来」⇒ 5xx；超时 ⇒ 504；退避 ⇒ 429（客户端可稍后重试）。
 */
export const HTTP_STATUS_FOR_HUB_ERROR = Object.freeze({
  [HUB_ERRORS.TIMEOUT]: 504,
  [HUB_ERRORS.BACKOFF]: 429,
  [HUB_ERRORS.UNREACHABLE]: 502,
  [HUB_ERRORS.BAD_RESPONSE]: 502,
  // issue #981 ⑥：单帧超限是「上游没给出可用响应」的一种（server 不吐换行）⇒ 同 502。
  [HUB_ERRORS.FRAME_TOO_LARGE]: 502,
  [HUB_ERRORS.CREDS_MISSING]: 502,
  [HUB_ERRORS.ITEM_NOT_FOUND]: 404,
  [HUB_ERRORS.NOT_MCP]: 404,
  [HUB_ERRORS.CLOSED]: 503,
});

export function hubError(code, message) {
  const err = new Error(message);
  err.name = 'McpHubError';
  err.code = code;
  return err;
}

/** env → 凭据目录（`~` 展开；相对路径按 cwd 解析，便于测试注入绝对临时目录）。 */
export function resolveCredsDir(env = process.env, homedir = os.homedir()) {
  const raw = String(env?.[CREDS_DIR_ENV] ?? '').trim();
  const value = raw === '' ? path.join(homedir ?? '', DEFAULT_CREDS_DIR) : raw;
  if (value === '~') return homedir ?? value;
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homedir ?? '', value.slice(2));
  return path.resolve(value);
}

/** 凭据文件路径：`<credsDir>/<slug>.<slot>`（600，不进库/镜像/FDE）。 */
export function credFilePath(dir, slug, slot) {
  return path.join(String(dir), `${String(slug)}.${String(slot)}`);
}


/** 日志脱敏兜底（与 runner `redactValues` 同口径）：值 → `***<槽位名>`。 */
export function redactValues(text, values = {}) {
  let out = String(text ?? '');
  for (const [name, value] of Object.entries(values ?? {})) {
    // 评审 #950 必修②：**任何非空值都要脱**。原先照 runner 抄了 `length < 4` 的阈值，
    // 但那在凭据面是错的：短口令/短 token（3 字符）会原样进 `stderr_tail` 与错误消息。
    // 阈值省下的那点噪声不值得一个「短凭据外泄」的口子。
    if (typeof value !== 'string' || value === '') continue;
    out = out.split(value).join(`***${name}`);
  }
  return out;
}

/** stderr 末 N **字节**（与 runner 同口径：按 length 裁会在中文上裁出越界尾巴）。 */
export function appendStderrTail(tail, chunk, maxBytes = Number.POSITIVE_INFINITY) {
  const merged = `${String(tail ?? '')}${String(chunk ?? '')}`;
  const bytes = Buffer.byteLength(merged, 'utf8');
  if (bytes <= maxBytes) return merged;
  return Buffer.from(merged, 'utf8').subarray(bytes - maxBytes).toString('utf8');
}

/**
 * 读凭据：对**声明过**的槽位逐个读 `<credsDir>/<slug>.<slot>`。
 * ⚠ 返回值只进子进程 env；返回值本身绝不进日志/审计/HTTP 响应（契约 §凭据载体）。
 * 文件内容原样（仅裁掉行尾换行——凭据文件常由 `echo > file` 生成）。
 * @returns {{values: Record<string,string>, missing: string[]}} `missing` 只含**槽位名**
 */
export function readSlotCredentials({ dir, slug, slots = [], fsImpl = fs } = {}) {
  const values = {};
  const missing = [];
  for (const slot of slots) {
    const name = String(slot?.name ?? '');
    if (!name) continue;
    const file = credFilePath(dir, slug, name);
    let raw;
    try {
      raw = fsImpl.readFileSync(file, 'utf8');
    } catch {
      missing.push(name);
      continue;
    }
    values[name] = String(raw).replace(/\r?\n$/, '');
  }
  return { values, missing };
}

/**
 * 读服务规格：manifest（command/args/transport）+ **槽位声明**。
 * 本片**不读 `capability_param_values`**（口径：hub 的凭据载体是凭据文件），
 * 只读 `capability_params` 的「声明」来知道要读哪几个 `<slug>.<slot>` 文件。
 */
export async function loadServerSpec({ pool, slug } = {}) {
  const r = await pool.query(
    `SELECT id, slug, kind, state, manifest FROM capability_items WHERE slug = $1`, [slug]);
  const row = r.rows?.[0];
  if (!row) throw hubError(HUB_ERRORS.ITEM_NOT_FOUND, `MCP 条目不存在：${String(slug)}`);
  if (row.kind !== 'mcp') throw hubError(HUB_ERRORS.NOT_MCP, `条目 ${String(slug)} 不是 mcp 类型`);
  const manifest = asJson(row.manifest, {});
  const slots = (await pool.query(
    `SELECT name, inject, required FROM capability_params WHERE item_id = $1 ORDER BY name`, [row.id])).rows;
  return {
    itemId: row.id,
    slug: row.slug,
    state: row.state,
    transport: manifest.transport ?? 'stdio',
    command: manifest.command ?? null,
    args: Array.isArray(manifest.args) ? manifest.args.map(String) : [],
    // issue #981 ④（评审必修）：manifest **没配** `timeout_ms` 时必须保持 `null`，
    // 让调用点用构造参数 `callTimeoutMs` 当缺省。旧写法在这里就 `clampTimeout(undefined)`
    // ⇒ 永远烘成 60 s，于是 `spec.timeoutMs ?? callTimeoutMs` 里的 `?? callTimeoutMs`
    // 成了死代码（自定义缺省不生效，HA-7 也因此从 0.3 s 退化成真等 60 s）。
    timeoutMs: manifest.timeout_ms == null || manifest.timeout_ms === ''
      ? null
      : clampTimeout(manifest.timeout_ms),
    slots: slots.map((s) => ({ name: s.name, inject: s.inject, required: s.required === true })),
  };
}

export function clampTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_CALL_TIMEOUT_MS;
  return Math.min(Math.floor(n), MAX_CALL_TIMEOUT_MS);
}

function asJson(value, fallback) {
  if (value && typeof value === 'object') return value;
  if (typeof value === 'string' && value !== '') {
    try {
      return JSON.parse(value);
    } catch {
      return fallback;
    }
  }
  return fallback;
}

/**
 * 授权判据（契约 §形态③ 授权判据；三条**全部**成立才放行）：
 *   ① `fde_capability_installs` 有该 FDE 对该 item 的行且 `enabled = true`
 *   ② `capability_items.state = 'published'`
 *   ③ `capability_items.kind = 'mcp'`
 * 拆成独立函数是为了让「拒绝 ⇒ 零上游请求」这条能被单测直接钉住：
 * 调用方**必须**在它返回拒绝时**完全不碰 hub**（不 spawn、不发帧）。
 */
export async function authorizeMcpCall({ pool, fdeId, slug } = {}) {
  const r = await pool.query(
    `SELECT i.id, i.slug, i.kind, i.state,
            (inst.enabled IS NOT NULL AND inst.enabled) AS installed_and_enabled,
            (inst.item_id IS NULL) AS no_install_row
       FROM capability_items i
       LEFT JOIN fde_capability_installs inst ON inst.item_id = i.id AND inst.fde_id = $2
      WHERE i.slug = $1
      LIMIT 1`, [slug, fdeId ?? null]);
  const row = r.rows?.[0];
  if (!row) return deny(DENY_REASONS.ITEM_NOT_FOUND, slug);
  if (row.kind !== 'mcp') return deny(DENY_REASONS.NOT_MCP, slug);
  if (row.state !== 'published') return deny(DENY_REASONS.NOT_PUBLISHED, slug);
  if (row.no_install_row === true) return deny(DENY_REASONS.NOT_INSTALLED, slug);
  if (row.installed_and_enabled !== true) return deny(DENY_REASONS.DISABLED, slug);
  return { allowed: true, itemId: row.id, slug: row.slug };
}

function deny(reason, slug) {
  return { allowed: false, reason, slug: String(slug ?? '') };
}

/**
 * 进程池。生命周期：`callTool` 懒启动 → 常驻复用 → 崩溃/超时后**下次调用**重启（指数退避、有上限）。
 * @param {{pool: object, credsDir?: string, log?: Function|null,
 *   spawnImpl?: Function, killImpl?: Function, delay?: Function, fsImpl?: object,
 *   now?: Function, callTimeoutMs?: number, closeGraceMs?: number,
 *   backoffBaseMs?: number, backoffMaxMs?: number}} options
 */
export function createMcpHub(options = {}) {
  const {
    pool,
    credsDir = resolveCredsDir(),
    log = null,
    spawnImpl = nodeSpawn,
    killImpl = (pid, sig) => process.kill(pid, sig),
    delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    fsImpl = fs,
    now = () => Date.now(),
    callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
    closeGraceMs = CLOSE_GRACE_MS,
    backoffBaseMs = BACKOFF_BASE_MS,
    backoffMaxMs = BACKOFF_MAX_MS,
    // issue #981 ⑥：单帧字节上限。**只为测试注入短上限**；生产不传（走 `MCP_MAX_FRAME_BYTES`）。
    maxFrameBytes = MCP_MAX_FRAME_BYTES,
  } = options;

  const entries = new Map();   // slug -> entry
  let hubClosed = false;

  // **进程表上的子进程登记**（与 `process.on('exit')` 兜底）：组长 `detached:true` 自成进程组
  // ⇒ 它**不随宿主退出**（runner 同口径，那边靠 agentd 补杀），而平台进程没有 agentd。
  // 不兜底的话：任何一条没走到 `shutdown()` 的退出路径（测试文件跑完、崩溃、`process.exit`）
  // 都会留下一个孤儿 MCP，而它**拿着继承来的 stdout 管道写端**⇒ 下游读端永远等不到 EOF
  //（实测：`node --test` 因一个孤儿假 server 而整片挂死）。
  const live = new Map();        // pid -> { kill, name }
  // 评审 #950 必修③：**进程组集合与 live 分开维护**。组长自然退出时会从 `live` 摘掉
  //（`dead()` 里 `live.delete(pid)`），但同组的后代可能还活着；宿主退出时的兜底必须仍能
  // 按 pgid 打整组，否则就是「组长走了、后代留着」的孤儿（正是 HA-10 那类）。
  // 只在**显式整组回收**（`killChild` 走完 SIGKILL）时从集合里删，自然退出不删。
  const killAllLive = () => {
    // 先按 `live` 记录的 kill 打（带 name 便于排障），再对**进程组集合**兜一遍：
    // 组长已自然退出的那些 pgid 只能靠这一遍（`live` 里已经没有它们了）。
    for (const [pid, rec] of live) {
      try {
        rec.kill(-pid, 'SIGKILL');   // 打**进程组**（组长 `detached:true`）
      } catch { /* ESRCH：整组已退，正常竞态 */ }
    }
    live.clear();
  };
  let exitHookInstalled = false;
  const installExitHook = () => {
    if (exitHookInstalled) return;
    exitHookInstalled = true;
    process.on('exit', killAllLive);   // `exit` 里只能跑同步代码 ⇒ SIGKILL（SIGTERM 已来不及）
  };

  const emit = (level, msg, fields = {}) => {
    if (typeof log !== 'function') return;
    try {
      log(level, msg, fields);
    } catch { /* 日志器坏掉不许把池带倒 */ }
  };

  function entryFor(slug) {
    let e = entries.get(slug);
    if (!e) {
      e = {
        slug,
        state: 'idle',           // idle | starting | ready | failed | closed
        child: null,
        gone: null,              // {code, signal}
        stdoutBuf: '',
        stderrTail: '',
        nextId: 1,
        pending: new Map(),
        values: {},              // 槽位名 -> 值（只在内存；不进日志/审计/响应）
        pid: null,
        lastErrorCode: null,
        lastSeenAt: null,        // 最后一次成功调用的 ISO 时间
        lastFailureAt: null,
        consecutiveStartFailures: 0,
        nextStartAt: 0,          // 退避闸门：now() < 它 ⇒ 直接 429，不 spawn
        lock: Promise.resolve(), // per-slug 互斥（同 slug 并发不重复 spawn）
        invalidating: null,      // Promise|null：正在进行的失效回收（启动前必须等它结束）
        generation: 0,           // 每次 invalidate +1（**没有子进程也加**）：调用方据此判断「我读到的 spec 已过期」
      };
      entries.set(slug, e);
    }
    return e;
  }

  function withLock(e, fn) {
    const run = e.lock.then(fn, fn);
    // 将互斥链续上但**吞掉 rejection**：否则一次失败会让后续所有排队调用拿到上一个错。
    e.lock = run.then(() => {}, () => {});
    return run;
  }

  function backoffMs(e) {
    const n = Math.min(e.consecutiveStartFailures, BACKOFF_CEILING_FAILURES);
    return Math.min(backoffBaseMs * (BACKOFF_FACTOR ** Math.max(0, n - 1)), backoffMaxMs);
  }

  function settleAll(e, err) {
    for (const [, entry] of e.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    e.pending.clear();
  }

  function resetChild(e) {
    e.child = null;
    e.gone = null;
    e.stdoutBuf = '';
    // 评审 #950 必修②：`stderrTail` 必须跨重启清空——否则上一代进程的 stderr（可能含旧凭据
    // 的残片）会出现在**新一代**的错误消息里，脱敏也只认得当前 `values`。
    e.stderrTail = '';
    e.nextId = 1;
    e.pid = null;
    e.ownsGroup = false;   // 条目重置 ⇒ 旧 pgid 与我们无关（下一条 spawn 会重新置 true）
    e.state = 'idle';
  }

  /** 整组回收（幂等）：`stdin.end()` → `SIGTERM(-pgid)` → grace → `SIGKILL(-pgid)`。 */
  async function killChild(e, why) {
    settleAll(e, why);
    // 评审必修①：**捕获本代 child**——宽限窗口里并发的 `ensureReadyLocked` 可能已 `startLocked`
    // 改写 `e.child` 为新一代；后续所有对管道的操作必须打在**这一代**上，不得误伤新一代。
    const child = e.child;
    const pid = child?.pid ?? null;
    try {
      child?.stdin?.end();
    } catch { /* 已关 */ }
    if (!pid) {
      if (e.child === child) resetChild(e);
      return;
    }
    // 组长**已经自己退出**、且 `dead()` 当场扫过整组（`e.ownsGroup` 已置 false）⇒ 这一组
    // 我们不再持有，**一个信号都不许再发**：此时 pgid 可能已被系统复用，任何 `-pgid`
    // 都可能打到无关进程组上（复审④）。
    //
    // 评审 #950 复审⑤：所有权**必须是条目自己的布尔**，不能用任何「可淘汰的集合」证明
    // ——上一版用 `groups.has(pid)`，而那个集合有 512 上限，活组数超上限时最老的会被
    // 淘汰，于是**还活着**的组被当成「不归我们」⇒ 后代没人杀。所有权是**事实**，不是容量问题。
    const ownsGroup = e.ownsGroup === true;
    if (e.gone && !ownsGroup) {
      if (e.child === child) resetChild(e);
      return;
    }
    try {
      killImpl(-pid, 'SIGTERM');
    } catch { /* ESRCH：自然退出，正常竞态（runner 同口径） */ }
    await delay(closeGraceMs);
    // 评审 #950 复审③：**即使 `e.gone` 也要对整组补一发 SIGKILL**。原先写成
    // `if (!e.gone)`：组长被 SIGTERM 收掉后 `e.gone` 置位 ⇒ 跳过 SIGKILL，而同组
    // 后代可能还活着，随后又把唯一的兜底线索（组所有权）也清掉 ⇒ 后代彻底没人杀。
    // 没人杀。整组 kill 打在已空的组上只会 ESRCH，代价为零。
    // 整组补 SIGKILL **只发一次**：组长自己退出时 `dead()` 已经当场扫过并把 pgid 摘掉，
    // 这里看到 `ownsGroup` 已为 false ⇒ 不再重复打（重复打正是 PID 复用误杀的另一个入口）。
    // 注意：这里要**重新读** `e.ownsGroup`，不能用 grace 之前的快照——组长可能在
    // grace 期间自己退出，`dead()` 已当场扫过整组并把所有权置 false；再用快照就会
    // 对同一个 pgid 打第二发（复用误杀的另一个入口）。
    if (e.ownsGroup === true) {
      try {
        killImpl(-pid, 'SIGKILL');
      } catch { /* ESRCH：整组已退，正常竞态 */ }
    }
    live.delete(pid);
    e.ownsGroup = false;   // 整组已扫（或本就不归我们）⇒ 从此不再对这个 pgid 发任何信号
    // 把三个管道销毁：否则杀不干净的子进程会把**继承来的 stdout 写端**握在手里，
    // 而任何一个拿着同一个写端的进程都能让「读端永远不 EOF」。
    for (const s of [child?.stdin, child?.stdout, child?.stderr]) {
      try { s?.destroy?.(); } catch { /* 已销毁 */ }
    }
    if (e.child === child) resetChild(e);
  }

  function handleLine(e, line) {
    const trimmed = line.trim();
    if (trimmed === '') return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      // server 往 stdout 漏日志：只记字节数，**不记内容**（内容里可能带凭据值）。
      emit('debug', 'mcp-hub stdio line is not JSON-RPC, ignored', { slug: e.slug, bytes: Buffer.byteLength(trimmed) });
      return;
    }
    if (msg && msg.id !== undefined && e.pending.has(msg.id)) {
      const entry = e.pending.get(msg.id);
      e.pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        entry.reject(hubError(HUB_ERRORS.BAD_RESPONSE,
          `MCP 返回错误 ${String(msg.error?.code ?? '?')}：${redactValues(String(msg.error?.message ?? '未知'), e.values)}`));
      } else entry.resolve(msg.result);
      return;
    }
    emit('debug', 'mcp-hub stdio notification', { slug: e.slug, method: String(msg?.method ?? '?') });
  }

  function spawnChild(e, spec) {
    let child;
    try {
      child = spawnImpl(spec.command, spec.args, {
        detached: true,
        env: buildStdioEnv({ spec, values: e.values }),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      throw hubError(HUB_ERRORS.UNREACHABLE, `MCP server 启动失败：${redactValues(String(err?.message ?? err), e.values)}`);
    }
    e.child = child;
    e.gone = null;
    e.pid = Number.isInteger(child.pid) ? child.pid : null;
    e.state = 'starting';
    // 评审 #950 复审⑧：**新代开跑前把上一代的流缓冲清掉**。
    // 只靠 `resetChild` 清是不够的——子进程**空闲时自然退出**走的是 `dead()`，那条路
    // 不经过 `killChild` ⇒ `resetChild` 不跑 ⇒ 旧的 `stdoutBuf`（可能是半行）会拼到新代
    // 的第一帧上（`partial + {...}` ⇒ JSON 解析失败 ⇒ 新一代的握手永远等不到），旧的
    // `stderrTail` 也会污染新一代的错误摘要。
    e.stdoutBuf = '';
    e.stderrTail = '';
    if (e.pid != null) {
      live.set(e.pid, { kill: killImpl, name: e.slug });
      e.ownsGroup = true;   // 我们 spawn 的组 ⇒ 归我们；只有「整组扫过」才置 false
      installExitHook();
    }
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      // 评审 #950 复审⑦：**管道回调也要代际闸**。`e.stdoutBuf` / `e.stderrTail` 是跨代共享的，
      // 上一代迟到的 stdout 若被解析，会拿旧代的 `id` 去结算**新一代**的 pending 请求
      //（`resetChild` 会把 `nextId` 归 1 ⇒ id 撞车），stderr 则会污染新一代的错误摘要。
      if (e.child !== child) return;
      e.stdoutBuf += chunk;
      let idx = e.stdoutBuf.indexOf('\n');
      while (idx >= 0) {
        const line = e.stdoutBuf.slice(0, idx);
        e.stdoutBuf = e.stdoutBuf.slice(idx + 1);
        handleLine(e, line);
        idx = e.stdoutBuf.indexOf('\n');
      }
      // issue #981 ⑥：完整行已经消费完，剩下的就是「还没等到换行的残帧」。超过单帧上限 ⇒
      // 这个 server 要么在吐垃圾、要么根本不打算换行 ⇒ 失败并回收整组，**不**尝试从半帧恢复。
      if (Buffer.byteLength(e.stdoutBuf, 'utf8') > maxFrameBytes) {
        e.stdoutBuf = '';
        // issue #981 ⑥（评审必修①）：回收必须**同步**登记——否则宽限窗口里下一次调用会复用
        // 正在被杀的进程（`e.state` 还是 'ready'）。复用 `invalidate()` 的同一套闸：
        // 代际 +1（排队中的调用据此重读 spec）、置 `invalidating`、`ensureReadyLocked` 会等它结束。
        e.generation += 1;
        if (!e.invalidating) {
          e.state = 'invalidating';
          e.invalidating = killChild(e, hubError(HUB_ERRORS.FRAME_TOO_LARGE,
            `MCP 单帧超过上限（${maxFrameBytes} 字节，未等到换行），进程已回收`))
            .finally(() => {
              e.invalidating = null;
              e.lastErrorCode = HUB_ERRORS.FRAME_TOO_LARGE;
              e.state = 'failed';
            });
        }
      }
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => {
      if (e.child !== child) return;   // 同上：旧代的 stderr 不许进新一代的错误摘要
      e.stderrTail = appendStderrTail(e.stderrTail, chunk, STDERR_KEEP_BYTES);
    });
    // 评审 #950 复审⑥：**把清理目标绑到「这一代子进程」**。
    // `dead`/`error` 是每代 spawn 各自的闭包，但它们读写的是**条目** `e`（跨代共享）。
    // 若上一代的 `exit` 事件迟到（我们已经 SIGKILL + reset + 重启了新一代），旧回调
    // 会读到新代的 `e.pid` / `e.ownsGroup` ⇒ **误杀新组**、并把新代的 `live` 记录删掉。
    // 所以先比 `e.child === child`：条目已经换人 ⇒ 这个回调什么都不做。
    const myPid = child.pid;
    const dead = (code, signal, prefix) => {
      if (e.child !== child) return;   // 旧代回调：条目已换人，一个字节都不许改
      e.gone = { code, signal };
      if (myPid != null) live.delete(myPid);
      // 评审 #950 复审④：**组长退出的这一刻当场扫一遍整组**，而不是把这个 pgid 留到宿主
      // 退出时再扫。留着的代价是「pgid 在等待期间可能被系统复用 ⇒ 宿主退出时那一发 SIGKILL
      // 打到无关进程组上」，而「只会 ESRCH」并没有保证。当场扫的窗口只有一次 reap 那么长，
      // 扫完立刻置 false ⇒ 这个 pgid 再也不归我们（PID 复用误杀面消失）。
      if (myPid != null && e.ownsGroup === true) {
        try {
          killImpl(-myPid, 'SIGKILL');   // 后代还活着就一起收；整组已空 ⇒ ESRCH
        } catch { /* ESRCH：整组已退，正常竞态 */ }
        e.ownsGroup = false;             // 当场扫完 ⇒ 这个 pgid 再也不归我们（复用面消失）
      }
      const why = hubError(HUB_ERRORS.UNREACHABLE,
        `${prefix}（code=${String(code)} signal=${String(signal)}）stderr_tail=`
        + `${redactValues(e.stderrTail, e.values).slice(-200)}`);
      settleAll(e, why);
    };
    child.on('exit', (code, signal) => dead(code, signal, 'MCP server 进程退出'));
    child.on('error', (err) => {
      if (e.child !== child) return;   // 同上：旧代回调不许碰条目
      e.gone = { code: null, signal: null };
      settleAll(e, hubError(HUB_ERRORS.UNREACHABLE,
        `MCP 子进程错误：${redactValues(String(err?.message ?? err), e.values)}`));
    });
    return child;
  }

  function writeMessage(e, msg) {
    const c = e.child;
    if (!c || e.gone || !c.stdin?.writable) {
      throw hubError(HUB_ERRORS.UNREACHABLE, 'MCP server stdin 不可写');
    }
    c.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  /** 发一帧并等响应；超时只摘账不重试（`tools/call` 永不重试）。 */
  function request(e, method, params, timeoutMs) {
    // issue #981 ④：`callTimeoutMs` 只是**缺省值**，不是上限。上限由 `clampTimeout` 统一给
    // （非法/非正 ⇒ 缺省；否则夹到 `MAX_CALL_TIMEOUT_MS` = 300 s）。
    // 旧写法 `min(clampTimeout(...), callTimeoutMs)` 会把 manifest 里 60–300 s 的 `timeout_ms`
    // 一律截回 60 s（默认 `callTimeoutMs`），即「配了也不生效」。
    const limit = clampTimeout(timeoutMs ?? callTimeoutMs);
    const id = e.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!e.pending.has(id)) return;
        e.pending.delete(id);
        reject(hubError(HUB_ERRORS.TIMEOUT, `MCP 请求超时（${method}，${limit} ms）`));
      }, limit);
      e.pending.set(id, {
        timer,
        resolve,
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      // 账**先登记再写帧**（runner :398 同口径：同进程假 server 会在同一调用栈里就回响应）。
      try {
        writeMessage(e, { jsonrpc: '2.0', id, method, params: params ?? {} });
      } catch (err) {
        e.pending.delete(id);
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  async function startLocked(e, spec) {
    const gate = e.nextStartAt;
    if (gate > now()) {
      e.state = 'failed';
      e.lastErrorCode = HUB_ERRORS.BACKOFF;
      throw hubError(HUB_ERRORS.BACKOFF,
        `MCP server 重启退避中（${gate - now()} ms 后重试，连续失败 ${e.consecutiveStartFailures} 次）`);
    }
    // 凭据：只读**声明过**的槽位；缺失 ⇒ 不 spawn（零上游请求），且错误里只有槽位名。
    const { values, missing } = readSlotCredentials({ dir: credsDir, slug: e.slug, slots: spec.slots, fsImpl });
    const requiredMissing = spec.slots.filter((s) => s.required && missing.includes(s.name)).map((s) => s.name);
    if (requiredMissing.length > 0) {
      e.lastErrorCode = HUB_ERRORS.CREDS_MISSING;
      e.lastFailureAt = new Date(now()).toISOString();
      throw hubError(HUB_ERRORS.CREDS_MISSING,
        `MCP 凭据缺失：${e.slug} 缺槽位 ${requiredMissing.join(', ')}（文件 ${String(credsDir)}/${e.slug}.<slot>）`);
    }
    e.values = values;
    if (!spec.command) {
      e.lastErrorCode = HUB_ERRORS.UNREACHABLE;
      throw hubError(HUB_ERRORS.UNREACHABLE, `MCP 条目 ${e.slug} 的 manifest 缺 command（hub 只支持 stdio）`);
    }
    if (spec.transport !== 'stdio') {
      e.lastErrorCode = HUB_ERRORS.NOT_MCP;
      throw hubError(HUB_ERRORS.NOT_MCP, `hub 只代管 stdio 传输，${e.slug} 是 ${String(spec.transport)}`);
    }

    try {
      spawnChild(e, spec);
      const init = await request(e, 'initialize', {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: MCP_CLIENT_INFO,
      }, spec.timeoutMs ?? callTimeoutMs);
      if (init?.protocolVersion && init.protocolVersion !== MCP_PROTOCOL_VERSION) {
        emit('info', 'mcp-hub server negotiated a different protocolVersion, accepted',
          { slug: e.slug, theirs: String(init.protocolVersion) });
      }
      // 通知不带 id 但**要占号**（runner 同口径：避免同会话上响应 id 撞车）。
      e.nextId += 1;
      try {
        writeMessage(e, { jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
      } catch (err) {
        emit('debug', 'mcp-hub initialized notify dropped',
          { slug: e.slug, err: redactValues(String(err?.message ?? err), e.values) });
      }
    } catch (err) {
      // **启动/握手**失败才计退避（进程起来之后死掉不计：否则一次崩溃就把下次调用压住）。
      e.consecutiveStartFailures += 1;
      const wait = backoffMs(e);
      e.nextStartAt = now() + wait;
      e.lastErrorCode = err.code ?? HUB_ERRORS.UNREACHABLE;
      e.lastFailureAt = new Date(now()).toISOString();
      await killChild(e, err);
      e.state = 'failed';
      throw err;
    }
    e.consecutiveStartFailures = 0;
    e.nextStartAt = 0;
    e.state = 'ready';
    emit('info', 'mcp-hub server ready', { slug: e.slug, pid: e.pid });
  }

  /** 懒启动 + 常驻复用：已 ready 就直接复用同一个 child。 */
  async function ensureReadyLocked(e, spec) {
    // issue #981 ②（评审必修①）：回收正在进行时**必须等它结束**再判断——否则会复用/重建一个正在被杀掉的进程，
    // 而旧回收随后会把新一代的管道销毁、把条目置空 ⇒ 孤儿进程组。
    if (e.invalidating) await e.invalidating;
    if (e.child && !e.gone && e.state === 'ready') return;
    await startLocked(e, spec);
  }

  /**
   * 一次工具调用（授权由调用方做完——见 `authorizeMcpCall`）。
   * @returns {Promise<object>} MCP `tools/call` 的 `result` 原样
   */
  async function callTool({ slug, tool, args } = {}) {
    const key = String(slug ?? '');
    if (!key) throw hubError(HUB_ERRORS.ITEM_NOT_FOUND, '缺少 slug');
    if (typeof tool !== 'string' || tool === '') throw hubError(HUB_ERRORS.BAD_RESPONSE, '缺少 tool');
    if (hubClosed) throw hubError(HUB_ERRORS.CLOSED, 'MCP hub 已关闭');
    const e = entryFor(key);
    const gen = e.generation;
    let spec = await loadServerSpec({ pool, slug: key });
    // issue #981 ③：计时**从进队列那一刻**开始（`withLock` 是按 slug 串行排队，排在别人后面
    // 等掉的时间也是这次调用的时间）。取到锁时已过期 ⇒ 直接超时，**不得**再发 `tools/call`
    // ——否则调用方早就放弃了，副作用却照打。
    const limit = clampTimeout(spec.timeoutMs ?? callTimeoutMs);
    const deadline = now() + limit;
    return withLock(e, async () => {
      if (hubClosed) throw hubError(HUB_ERRORS.CLOSED, 'MCP hub 已关闭');
      // issue #981 ②（评审必修②）：排队期间条目可能被改过（manifest 更新/凭据轮换）⇒ 代际变了就重读 spec，
      // 别拿排队前的旧 spec 去 spawn。deadline 仍按**进入时**的期限算（不因重读而延长调用方的时间预算）。
      if (e.generation !== gen) spec = await loadServerSpec({ pool, slug: key });
      // 评审必修②：锁内**冷启动**（spawn + initialize）也占掉调用方的时间 ⇒ 启动完再算一次，
      // 已过期同样不发帧（进程留着，下次调用照用）。
      const expired = (phase) => {
        e.lastErrorCode = HUB_ERRORS.TIMEOUT;
        e.lastFailureAt = new Date(now()).toISOString();
        return hubError(HUB_ERRORS.TIMEOUT, `MCP 请求超时（${phase}已耗尽 ${limit} ms 期限，未发出）`);
      };
      if (deadline - now() <= 0) throw expired('排队');
      try {
        await ensureReadyLocked(e, spec);
        const remaining = deadline - now();
        if (remaining <= 0) throw expired('启动');
        const result = await request(e, 'tools/call', { name: tool, arguments: args ?? {} }, remaining);
        e.lastSeenAt = new Date(now()).toISOString();
        e.lastErrorCode = null;
        return result;
      } catch (err) {
        e.lastErrorCode = err.code ?? HUB_ERRORS.UNREACHABLE;
        e.lastFailureAt = new Date(now()).toISOString();
        // 进程死了/卡住 ⇒ 整组回收，下次调用再起来（**不**在本次调用里重试）。
        if (e.child) await killChild(e, hubError(HUB_ERRORS.UNREACHABLE, 'MCP 调用失败，进程已回收'));
        e.state = 'failed';
        throw err;
      }
    });
  }

  /**
   * 一次 `tools/list`（issue #946 阶段 2b 必修①）：走与 `callTool` **同一条**懒启动/进程池路径
   * （`ensureReadyLocked` 一带），让平台常驻条目也能拿到工具清单并回填 `manifest.tools_cache`。
   * 与 `callTool` 同口径：失败不重试、错误脱敏且不含凭据；超时用条目自己的 `timeout_ms`。
   * @returns {Promise<{tools: Array<object>}>} 形状与 stdio `tools/list` 的 result 一致
   */
  async function listTools({ slug } = {}) {
    const key = String(slug ?? '');
    if (!key) throw hubError(HUB_ERRORS.ITEM_NOT_FOUND, '缺少 slug');
    if (hubClosed) throw hubError(HUB_ERRORS.CLOSED, 'MCP hub 已关闭');
    const e = entryFor(key);
    const gen = e.generation;
    let spec = await loadServerSpec({ pool, slug: key });
    // issue #981 ③：同 `callTool`——计时从进队列那刻开始；取锁时/冷启动后已过期 ⇒ 直接超时且**不发帧**。
    const limit = clampTimeout(spec.timeoutMs ?? callTimeoutMs);
    const deadline = now() + limit;
    return withLock(e, async () => {
      if (hubClosed) throw hubError(HUB_ERRORS.CLOSED, 'MCP hub 已关闭');
      // issue #981 ②（评审必修②）：排队期间条目可能被改过（manifest 更新/凭据轮换）⇒ 代际变了就重读 spec，
      // 别拿排队前的旧 spec 去 spawn。deadline 仍按**进入时**的期限算（不因重读而延长调用方的时间预算）。
      if (e.generation !== gen) spec = await loadServerSpec({ pool, slug: key });
      const expired = (phase) => {
        e.lastErrorCode = HUB_ERRORS.TIMEOUT;
        e.lastFailureAt = new Date(now()).toISOString();
        return hubError(HUB_ERRORS.TIMEOUT, `MCP 请求超时（${phase}已耗尽 ${limit} ms 期限，未发出）`);
      };
      if (deadline - now() <= 0) throw expired('排队');
      try {
        await ensureReadyLocked(e, spec);
        const remaining = deadline - now();
        if (remaining <= 0) throw expired('启动');
        const result = await request(e, 'tools/list', {}, remaining);
        e.lastSeenAt = new Date(now()).toISOString();
        e.lastErrorCode = null;
        return { tools: Array.isArray(result?.tools) ? result.tools : [] };
      } catch (err) {
        e.lastErrorCode = err.code ?? HUB_ERRORS.UNREACHABLE;
        e.lastFailureAt = new Date(now()).toISOString();
        // 与 callTool 同口径：进程死了/卡住 ⇒ 整组回收，下次调用再起（本次不重试）。
        if (e.child) await killChild(e, hubError(HUB_ERRORS.UNREACHABLE, 'MCP listTools 失败，进程已回收'));
        e.state = 'failed';
        throw err;
      }
    });
  }

  /**
   * 主动失效某个 slug 的常驻进程（issue #981 ②/⑦）：凭据轮换/撤销、条目 manifest 更新后调用。
   *
   * **不取互斥锁**：撤销要**立即**生效，不能等一个可能挂住的在飞调用跑完（单请求上限 300 s）。
   * 代价说清：在飞的那一次调用会以 `mcp_unreachable` 失败（`settleAll` 带这条 why），
   * 下一次调用重新 spawn ⇒ 读到新凭据 / 新 spec。
   *
   * 幂等：没条目 / 没子进程 ⇒ `{ invalidated: false }`，不抛。
   * @returns {Promise<{invalidated: boolean, state: string}>}
   */
  async function invalidate(slug, { why = '凭据或条目配置已更新，常驻进程已回收' } = {}) {
    const e = entries.get(String(slug ?? ''));
    if (!e) return { invalidated: false, state: 'absent' };
    // 代际**先**加：即使没有子进程也要让排队中的调用知道「它手里的 spec 已经过期」（评审必修②）。
    e.generation += 1;
    if (!e.child) return { invalidated: false, state: e.state };
    if (!e.invalidating) {
      e.state = 'invalidating';
      e.invalidating = killChild(e, hubError(HUB_ERRORS.UNREACHABLE, why))
        .finally(() => {
          e.invalidating = null;
          if (e.state === 'invalidating') e.state = 'idle';
        });
    }
    await e.invalidating;
    return { invalidated: true, state: e.state };
  }

  /**
   * 管理面用（阶段 3）：`{ state, lastErrorCode, lastSeenAt, pid? }`。
   * ⚠ `state` **如实反映进程表实**：child 在但已 exit ⇒ `exited`（而不是继续报 `ready`）——
   * 否则运维看管理面会得到一个与事实相反的答案（runner `mcp-client.js:455` 同口径）。
   */
  function health(slug) {
    const e = entries.get(String(slug ?? ''));
    if (!e) return { state: 'absent', lastErrorCode: null, lastSeenAt: null };
    let state = e.state;
    if (e.child && e.gone) state = 'exited';
    else if (!e.child && state !== 'closed') state = e.lastErrorCode ? 'failed' : 'idle';
    const out = {
      state,
      lastErrorCode: e.lastErrorCode,
      lastSeenAt: e.lastSeenAt,
    };
    if (e.pid != null) out.pid = e.pid;
    return out;
  }

  /** 整池回收（测试与优雅退出）。幂等。 */
  async function shutdown() {
    hubClosed = true;
    const list = [...entries.values()];
    for (const e of list) {
      await withLock(e, () => (e.child ? killChild(e, hubError(HUB_ERRORS.CLOSED, 'MCP hub 关闭')) : Promise.resolve()));
      e.state = 'closed';
    }
    entries.clear();
    // 兜底：走到这里还在册的（互斥链里刚报出来的、或销组失败的）直接 SIGKILL，
    // 并把 `exit` 钩子摘掉（不让一个已关的池把钩子留在进程上）。
    killAllLive();
    if (exitHookInstalled) {
      exitHookInstalled = false;
      process.removeListener('exit', killAllLive);
    }
  }

  return { callTool, listTools, health, invalidate, shutdown, healthAll: () => [...entries.keys()].map((s) => ({ slug: s, ...health(s) })) };
}

/** stdio 子进程 env：白名单 + 槽位值（`ERIX_*`/`STATION_*` 不传，runner §10.9 同口径）。 */
export function buildStdioEnv({ spec, values = {}, baseEnv = process.env }) {
  const out = {};
  for (const key of STDIO_ENV_ALLOWLIST) {
    const v = baseEnv?.[key];
    if (typeof v === 'string' && v !== '') out[key] = v;
  }
  for (const slot of spec?.slots ?? []) {
    if (slot?.inject !== 'env') continue;
    const name = String(slot.name ?? '').trim();
    const value = values[slot.name];
    if (name && typeof value === 'string' && value !== '') out[name] = value;
  }
  return out;
}

/** 单例（http.js 用；测试各自 `createMcpHub`）。 */
let sharedHub = null;
export function getSharedMcpHub({ pool, log = null } = {}) {
  if (!sharedHub) sharedHub = createMcpHub({ pool, log });
  return sharedHub;
}
export function resetSharedMcpHub() {
  const prev = sharedHub;
  sharedHub = null;
  return prev;
}
