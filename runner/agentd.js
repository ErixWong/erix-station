#!/usr/bin/env node
// station-agentd：FDE 容器内常驻守护/桥接进程。
// 依据：docs/design/runner-integration.md §2/§3/§4/§6/§7/§11/§12。
//
// 职责（§3）：
//   - 唯一持 per-container token（env ERIX_STATION_TOKEN，仅本进程内存，fork worker 时从 env 剔除）；
//   - 全出站：SSE 下行 + POST 上行 → portal（internal API）；
//   - 心跳循环（15s）：续租 + stop 兜底 + revoked 收敛；
//   - claim 长轮询领任务 → 准备工作目录 → fork worker 子进程（UID 1002）；
//   - 事件批量上报（250ms/2KB，§7.2）+ store_request 转发（加 Authorization + X-Claim-Token）；
//   - 终态 barrier（§7.6）：事件批全部 200 后才 PUT 终态；
//   - lease_lost → 本地 abort worker、丢缓冲（方案 B，§6.4）；revoked → 收敛后退出。
//
// P1 范围（任务约定）：approvals 路径留空（P2）、spool 不落盘（§7.5 待定）。
// P5 去项目化（directory-as-project §2）：同项目并行放行——capacity 默认 1 → 2（pi 对齐，不加锁；
// env ERIX_AGENTD_CAPACITY 可调），同 cwd 两个 run 各自隔离（run 数据/notes/transcript/artifacts
// 全 per-run/per-session），工作文件碰撞由用户 git 自治。

import { fork, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MSG, normalizeRoundRecord, sendIpc } from './lib/ipc.js';
import { readBuildInfo } from './lib/build-info.js';
import { drainRuns } from './lib/drain.js';
import { parseHeartbeatModels } from './lib/llm-models.js';
// delegation P1：开关的**唯一解析口径**与 worker 侧同源（两面各自 `=== '1'` 就会分叉）。
import { isDelegateEnabled } from './lib/config.js';
// issue #1244 切片 6：主管只读 run 的 cwd 白名单（`/run/erix/projects_ro/<report>/<app>` 字面两段，
// 平台已物化的 ro 副本目录）——与 portal `validateRunCwd` 只读支同口径（常量单一来源在 lib/file-tools）。
import { parseProjectsRoRunCwd } from './lib/file-tools.js';
// issue #243 返工（PR #555 MED-2）：marker 片段的长度上界与 runner 侧同一个常量、与 portal 同名同值。
// 这里**必须**用它：agentd 是 worker → U2 的最后一道宿主关口，超长 marker 若在 portal 侧被 400，
// 被打回的是**整条终态**（终态不写、不重试），一个显示片段不该有那种权力。
import { TEXTUALIZED_MARKER_MAX_CHARS } from './lib/final-text-toolcall.js';
import { archiveRunData, prepareRunDataDir, prepareSessionNotesDir, prepareDelegationDirs, delegationDir as delegationRootDir, sweepRunDataDir, touchRunDataDir } from './lib/run-data.js';
// issue #1303 T9（erix-agent 0.40.1 脱离式后台子）：终态跨进程写的**唯一入口**（不依赖工具实例闭包，
// 任何看得见同一名册/租约目录的进程都能调）。agentd 就是那个看得见父 `delegationDir` 的进程：
// 子在 agentd 的独立 worker 里跑完后，由这里替已可退出的父写名册终态 + 还租约槽。
import { recordChildTerminal } from 'erix-agent/tools';
// termination reason 的本站归一（与 worker 侧**同一个函数**：两边各写一份就会分叉，名册词汇要一致）。
import { normalizeChildTermination } from './lib/delegation.js';
import { captureAndUploadArtifact } from './lib/artifacts.js';
// 端口呈现优化·观测层 MVP（迁移 0022）：/proc 采样当前真实监听，随 U4 heartbeat 捐带 `listeners`。
// 只读展示用途，不做管控（#246 不变式）；采样失败只报空数组，绝不拖死心跳。
import { collectListeners } from './lib/listeners.js';
// application-shelf 切片 8（§10.2）：非法监听周期清扫。采样复用同一套 /proc 口径，执法（SIGTERM→SIGKILL）
// 在本模块；claim 集经 U4 心跳下行（agentd 无 DB），默认 warn-only，ERIX_PORT_SWEEP_ENFORCE=1 才杀。
import { collectListenerSample, sweepOnce, SWEEP_GRACE_MS_DEFAULT } from './lib/port-sweep.js';
// issue #288 启动不变式：只取 shell 超时上限的**解析口径**（与 worker 侧同源），不引入 shell 执行本身。
import { resolveShellMaxTimeoutMs } from './lib/shell-tools.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = path.join(__dirname, 'worker.js');
// issue #1275：git-light 扫描子进程入口（agentd spawn **自己**执行这个文件，降权 + 最小 env）。
const GIT_LIGHT_PATH = path.join(__dirname, 'lib', 'git-light.js');

// ---------------------------------------------------------------------------
// 配置（env §10 / deploy-contract §6.2）
// ---------------------------------------------------------------------------
const CFG = {
  token: process.env.ERIX_STATION_TOKEN || '',
  baseUrl: (process.env.ERIX_STATION_BASE_URL || 'https://station.localhost/api/internal').replace(/\/+$/, ''),
  fdeName: process.env.ERIX_FDE_NAME || 'unknown',
  // issue #404 结案：版本是**构建产物**，不是 env 兜底。原先这里是
  // `process.env.ERIX_AGENT_VERSION || '0.1.0'`，而那个 env **从来没被任何地方设过**
  // （provisioner / Dockerfile / compose 全无）⇒ 每次心跳都在报 `'0.1.0'` 这个假值。
  // 现在读镜像里烘的 build-info.json（见 Dockerfile），拿不到就是 `unknown`，不再猜一个像样的版本。
  ...(() => { const b = readBuildInfo(); return { agentVersion: b.agentVersion, runnerVersion: b.runnerVersion, buildRevision: b.revision, buildInfoSource: b.source }; })(),
  homeUser: process.env.FDE_CONTAINER_USER || 'erix',
  home: process.env.FDE_HOME || `/home/${process.env.FDE_CONTAINER_USER || 'erix'}`,
  workerUid: Number(process.env.FDE_WORKER_UID || process.env.ERIX_WORKER_UID || 1002),
  workerGid: Number(process.env.FDE_WORKER_GID || process.env.ERIX_WORKER_GID || 1000),
  capacity: Number(process.env.ERIX_AGENTD_CAPACITY || 2),
  // issue #1301 item 9：子 run（独立 worker）的并发上限，与父 capacity 分开计（不占父坑）。
  // #1314 S5：非法值（NaN/小数/负数）回落默认 2——`count + reserved >= NaN` 恒 false 会让容量闸形同虚设。
  childCapacity: parseChildCapacity(process.env.ERIX_AGENTD_CHILD_CAPACITY || process.env.ERIX_DELEGATE_MAX),
  hbOkPath: process.env.ERIX_HB_OK_PATH || '/run/station/hb-ok',
  heartbeatMs: Number(process.env.ERIX_HEARTBEAT_MS || 15000),
  // /proc 采样根目录（测试可注入 fixture；非 Linux / /proc 不可读 ⇒ listeners 恒空，不影响其余心跳语义）。
  procPath: process.env.ERIX_PROC_PATH || '/proc',
  // application-shelf 切片 8（§10.2）：端口清扫周期与执法开关。**默认 warn-only**（迁移后旧监听全属
  // 「未 claim」，先告警给用户重 claim 窗口）；claim 集超过 staleMs 未随心跳刷新 ⇒ 也只告警不杀。
  portSweepMs: Number(process.env.ERIX_PORT_SWEEP_MS || 45000) || 45000,
  portSweepEnforce: process.env.ERIX_PORT_SWEEP_ENFORCE === '1',
  portSweepGraceMs: Number(process.env.ERIX_PORT_SWEEP_GRACE_MS || SWEEP_GRACE_MS_DEFAULT) || SWEEP_GRACE_MS_DEFAULT,
  portClaimsStaleMs: Number(process.env.ERIX_PORT_SWEEP_CLAIMS_STALE_MS || 60000) || 60000,
  // PR #1381 评审 S4：warn-only 下同一个非法监听每个周期（45s）都会产生一条同形事件 ⇒ audit_log 无界增长。
  // 同 {event,port,pid,reason} 在冷却窗内只上报一次（默认 10min）；状态跳变（reason/pid/事件型变了）照常上报。
  portSweepEventDedupeMs: Number(process.env.ERIX_PORT_SWEEP_EVENT_DEDUPE_MS || 600000) || 600000,
  // issue #79：冷启动 gate 的最长等待——最多 2 个心跳周期（默认 30s）。超时后放行 claim
  // 并 warn「llmModels 未就绪，run 将回退 config 占位模型」，防心跳故障时永久卡死。
  hbInitMaxWaitMs: Number(process.env.ERIX_AGENTD_HB_INIT_MAX_WAIT_MS || 2 * (Number(process.env.ERIX_HEARTBEAT_MS || 15000))),
  batchWindowMs: Number(process.env.ERIX_BATCH_WINDOW_MS || 250),
  batchBytes: Number(process.env.ERIX_BATCH_BYTES || 2048),
  maxEventsPerBatch: 200,
  maxBatchBytes: 256 * 1024,
  // F6：worker 无响应 watchdog——超过此时间无任何 IPC 消息（事件/store/log）→ SIGKILL worker + release requeue。
  // 默认 5min：runToolLoop 在 LLM 流式等待期间也可能长时间无 IPC，阈值必须远大于正常模型等待；env 可调。
  watchdogMs: Number(process.env.ERIX_AGENTD_WATCHDOG_MS || 300000),
  maxPendingEvents: Number(process.env.ERIX_MAX_PENDING_EVENTS || 20000),
  // issue #46：启动清扫 run 数据目录的 mtime 保留期（小时）；0 = 禁用清扫。
  // 必须保留窗口远大于「崩溃 → portal re-claim 同 run（resume）」的间隔，否则会把待 resume
  // 的 notes 当残留删光（race 推导见 runner/lib/run-data.js sweepRunDataDir 头注释）。
  runDataTtlHours: Number(process.env.ERIX_RUN_DATA_TTL_HOURS || 24),
  // issue #64 R1 配套（conversation-state.md §5 P1）：runs-archive/ 归档保留期（小时），
  // 默认 168h=7 天；0 = 禁用归档清扫（一律保留，纯人工/运维兜底）。
  // 用 ?? 而非 ||：显式 0 必须生效（禁用语义），不能被默认值覆盖。
  archiveTtlHours: Number(process.env.ERIX_ARCHIVE_TTL_HOURS ?? 168),
};

// 批处理单批上限（§7.2）。
const BATCH_BYTES_MAX = CFG.maxBatchBytes;
const BATCH_EVENTS_MAX = CFG.maxEventsPerBatch;

// ---------------------------------------------------------------------------
// 日志（单行 JSON，runner §14）
// ---------------------------------------------------------------------------
function log(level, msg, extra = {}) {
  const line = { ts: new Date().toISOString(), level, msg, fde: CFG.fdeName, ...extra };
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(line));
}

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------
const state = {
  // 审计 #34 评审 A：未完成的终态补报（PUT）——退出前必须等（否则被 process.exit 截断，
  // 退化为 90s reaper 兜底，违背 issue #25 第 4 项「省掉兜底等待」的目的）。
  pendingReports: new Set(),
  // issue #1303（评审 #1322 P1-2）：detached 子终态写失败后的退避重试 timer——登记在此，关停时统一取消（
  // 防 process.exit 前 timer 抢跑把已关停的 detached 子写终态/还槽）。
  detachedRetryTimers: new Set(),
  // issue #1303（评审 #1322 三轮 P1-1）：待完成终态的 detached 子（runId→ctx）。终态写成功才出表；写失败/耗尽
  // 留在表里 ⇒ 父 worker（崩溃重排后）在 WORKER_READY 可从本表播种这些子进 detachedLive（即使已从 state.runs 移除）。
  detachedPendingTerminal: new Map(),
  sseOk: false,
  sawPing: false,
  revokeReason: null, // 非空 → 停领新任务、收敛后退出
  shutdown: false,
  runs: new Map(), // runId -> RunCtx
  // issue #1301 item 10：子容量**同步预留**计数（await ticket 前先占坑，防并发都过检；入表后转由 state.runs 计）。
  reservedSubagents: 0,
  // issue #38 Phase B2：心跳下行的模型集（{main,embedding,vision} 或 null）。仅 IPC 内存传递，
  // **不落文件/日志**。每次心跳刷新；进行中的 run 不受影响（run 边界生效，见 spawnWorker 快照）。
  llmModels: null,
  // application-shelf 切片 8（§10.2）：端口 claim 集（portal 经 U4 心跳下行）与清扫事件上行队列。
  // claims=null ⇒ 「claim 集合缺失」（旧 portal / 下行失败）⇒ 清扫只告警不杀；receivedAt 驱动过期判定。
  portClaims: { claims: null, receivedAt: 0 },
  // 清扫执法留痕（warn/killed 事件）：agentd 无 DB，经下一次心跳 `sweep_events` 上行转 portal 落 audit_log。
  portSweepEvents: [],
  // S4 去重窗：`event|port|pid|reason` → 上次入队时刻（ms）；同键在 portSweepEventDedupeMs 内不重复入队。
  portSweepEventSeen: new Map(),
};

/** RunCtx：单个活跃 run 的本地上下文。 */
function makeRunCtx(runId) {
  return {
    runId,
    claimToken: null,
    attempt: 1,
    resume: false,
    // issue #81 P2：transcript key = sessionId（portal ticket 下行）；null = 旧 portal，回退 run 作用域。
    sessionId: null,
    worker: null,
    workerPid: null,
    // issue #1290：worker 是否已到过 IPC 握手（spawn 失败判据的分界线）；spawn 期失败是否已报过（去重）。
    workerReady: false,
    spawnFailed: false,
    // 审计 #34 F-A：worker 退出的可等待句柄（drain 用它等「真退出」而非盲退）
    exited: null,
    // 事件批量缓冲
    events: [],
    eventBytes: 0,
    flushTimer: null,
    inflight: false,
    // 终态 barrier
    finishing: false,
    // 已被租约/停止裁决，丢弃后续写
    dropped: false,
    abortSignaled: false, // #1314 W1：中止副作用是否已执行（与 dropped 拆开，防 lease-lost 先置 dropped 把后续 abortRun 吞成 no-op）
    // issue #1301（M1）：子 run 是**独立 worker 进程**。以下字段仅在子 ctx 上有值：
    // sessionKind（'subagent' 或 null）、parentRunId（父 DB runId）、parentWorker（回包目标）、
    // parentReqId（父 SUBAGENT_RUN_REQUEST 的 req_id）、childKey（引擎 sub-<uuid>，账本镜像文件名）、
    // foreground（M1 恒 true）、deadlineTimer（agentd 侧权威超时）、childResultSent（回父去重）。
    sessionKind: null,
    parentRunId: null,
    parentWorker: null,
    parentReqId: null,
    childKey: null,
    foreground: false,
    deadlineTimer: null,
    childResultSent: false,
    // 父 ctx 侧：活着的前台子 run 的 DB runId 集合（watchdog 豁免父：父等子时零 IPC 合法）。
    foregroundChildren: new Set(),
    // F6：最后一次 IPC 活动（watchdog 用）。D8 修订（2026-09-24）：cwd = 项目目录，无 worktree 清理路径。
    lastIpcAt: Date.now(),
    projectDir: null,
    // issue #288（缺陷 D）：本次 attempt 内 worker 报上来的 shell 子进程组 id（pgid = child.pid，
    // 源于 `spawn(..., {detached:true})` 使子命令自成进程组）。**不在 worker 的进程组里**，
    // 所以 watchdog/abort 的 `-workerPid` 组杀不到它们（dev 真机实测：第一次 kill 后同时存在
    // attempt 1 的孤儿 `bash -c sleep 360` 与 attempt 2 新起的）⇒ 每一条终止路径补杀整组。
    // Set 而非单值：同一次 attempt 内可以多次 shell 调用（并发/串行都有）。随 attempt 结束清空。
    shellPgids: new Set(),
    // issue #288（缺陷 B）：本 attempt 的死因（watchdog 写入）；null = 还没杀过。
    killReport: null,
  };
}

// ---------------------------------------------------------------------------
// 内部 HTTP 客户端（零依赖，Node 22 fetch；§4.5 重试/错误分类）
// ---------------------------------------------------------------------------
const BACKOFF = [1000, 2000, 5000, 10000, 30000];

/**
 * 等未完成的终态补报（评审 A：fire-and-forget 的 PUT 不得被 process.exit 截断）。
 * 循环等待（非单次快照）：等待期间 onWorkerExit 仍可能把新的补报放进 pendingReports；
 * 总预算 graceMs 封顶，超时即放行（不阻塞容器停止）。调用顺序：**drainRuns 之后**调用。
 */
async function drainPendingReports(graceMs = 2000) {
  const deadline = Date.now() + graceMs;
  while (state.pendingReports.size > 0 && Date.now() < deadline) {
    const pending = [...state.pendingReports].map((p) => p.catch(() => {}));
    await Promise.race([Promise.all(pending), sleep(Math.max(1, deadline - Date.now()))]);
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function backoffFor(n) {
  return BACKOFF[Math.min(n, BACKOFF.length - 1)];
}

class InternalError extends Error {
  constructor(status, code, message, retryable) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

async function internalRequest(method, p, { body, claimToken, retries = 0, timeoutMs = 30000, contentType, headers: extraHeaders } = {}) {
  const headers = {
    Authorization: `Bearer ${CFG.token}`,
  };
  let payload;
  if (body !== undefined) {
    if (Buffer.isBuffer(body)) {
      // issue #64：artifact 上传等二进制端点（U13）。
      payload = body;
      headers['Content-Type'] = contentType ?? 'application/octet-stream';
    } else {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
    }
    // ⚠️ Content-Length 必须按 UTF-8 字节数：JSON.stringify 返回 string，`.length` 数的是
    //    UTF-16 码元——含中文等多字节字符时小于实际字节数，server 会等永远等不完的字节
    //    → 请求挂起 → 客户端 30s 超时 → network_error 无限重试（#77 真机风暴根因，实测复现）。
    headers['Content-Length'] = Buffer.byteLength(payload);
  } else {
    headers['Content-Type'] = 'application/json';
  }
  if (claimToken) headers['X-Claim-Token'] = claimToken;
  if (extraHeaders) Object.assign(headers, extraHeaders);

  let res;
  try {
    res = await fetch(`${CFG.baseUrl}${p}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // 网络错误 → 可重试
    throw new InternalError(0, 'network_error', String(err?.message ?? err), true);
  }

  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }

  if (res.status >= 200 && res.status < 300) return { status: res.status, data };

  const code = data?.error?.code ?? `http_${res.status}`;
  const message = data?.error?.message ?? text;
  // §4.5 错误分类
  const retryable = res.status >= 500 || res.status === 429;
  const err = new InternalError(res.status, code, message, retryable);
  // issue #1275：把服务端带的 `error.details` 挂上（否则采集侧拿不到 409 `version_conflict` 的
  // `details.current_version`，只能盲置 0）。**只加属性，不改错误语义**。
  if (data && typeof data === 'object' && data.error && data.error.details !== undefined) err.details = data.error.details;

  // lease_lost / run_terminal / 其余 4xx → 不重试（由调用方按语义处理）。
  // （旧 `checkpoint_stale` 同批退役：那是快照表的 revision CAS 专有的 409，issue #640。）
  if (res.status === 409) err.retryable = false;
  throw err;
}

/** 无限指数退避重试（仅对可重试错误）。onRetry 用于观测。 */
async function withRetry(fn, { what, retryable = () => true, maxRetries = Infinity } = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      const canRetry = err instanceof InternalError && err.retryable && retryable(err) && attempt < maxRetries;
      if (!canRetry) throw err;
      const delay = backoffFor(attempt) * (0.8 + Math.random() * 0.4);
      log('warn', `retry ${what}`, { attempt: attempt + 1, code: err.code, delayMs: Math.round(delay) });
      await sleep(delay);
      attempt += 1;
    }
  }
}

// ---------------------------------------------------------------------------
// SSE 下行（§4.3）：ping 保活 / stop_request / revoke / approval_decision（P2）
// ---------------------------------------------------------------------------
function openSse() {
  let stopped = false;
  const run = async () => {
    let attempt = 0;
    while (!stopped && !state.revokeReason && !state.shutdown) {
      if (attempt > 0) {
        const delay = backoffFor(attempt - 1) * (0.8 + Math.random() * 0.4);
        log('info', 'sse reconnect', { attempt, delayMs: Math.round(delay) });
        await sleep(delay);
      }
      try {
        const res = await fetch(`${CFG.baseUrl}/stream`, {
          headers: { Authorization: `Bearer ${CFG.token}`, Accept: 'text/event-stream' },
        });
        if (!res.ok || !res.body) {
          const text = await res.text().catch(() => '');
          if (res.status === 401) {
            beginRevoke('token_revoked');
            log('warn', 'sse 401 token_revoked');
            return;
          }
          throw new InternalError(res.status, 'sse', text, true);
        }
        state.sseOk = true;
        attempt = 0;
        log('info', 'sse connected');
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const raw = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            handleSseChunk(raw);
          }
        }
        state.sseOk = false;
        log('warn', 'sse stream ended', {});
        attempt += 1;
      } catch (err) {
        state.sseOk = false;
        log('warn', 'sse disconnected', { reason: String(err?.message ?? err) });
        attempt += 1;
      }
    }
  };
  return { run, stop: () => { stopped = true; } };
}

function handleSseChunk(raw) {
  let event = 'message';
  const data = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith(':')) continue; // 注释心跳
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data.push(line.slice(5).trim());
  }
  if (data.length === 0) return;
  let payload;
  try { payload = JSON.parse(data.join('\n')); } catch { return; }

  if (event === 'ping') {
    if (!state.sawPing) {
      state.sawPing = true;
      log('info', 'sse ping received', {});
    }
    return;
  }
  if (event === 'run_assigned') {
    // 唤醒 hint：不携带权威载荷；claim 长轮询本身会被 portal 侧 NOTIFY 唤醒，此处仅日志。
    log('debug', 'run_assigned hint', { run_id: payload?.run_id });
    return;
  }
  if (event === 'stop_request') {
    const runId = payload?.run_id;
    const ctx = runId ? state.runs.get(runId) : null;
    if (ctx) abortRun(ctx, 'stop_request');
    return;
  }
  // #370：转向下行。**不走 abortRun**——那会起 5s SIGKILL 宽限并砍掉正在跑的工具，正是本轮边界
  // 停止要避免的事（口径见 lib/ipc.js MSG.STEER_ARM 的注释）。找不到 ctx = 该 run 不在本容器跑
  // （已结束/别的容器），忽略即可：portal 侧的队列不因此丢失，终态出队会把它投成新 run。
  if (event === 'steer_request') {
    const runId = payload?.run_id;
    const ctx = runId ? state.runs.get(runId) : null;
    if (ctx?.worker?.connected) {
      sendIpc(ctx.worker, { type: MSG.STEER_ARM, run_id: runId });
      log('info', 'steer armed', { run_id: runId });
    } else {
      log('debug', 'steer_request ignored (no live worker)', { run_id: runId });
    }
    return;
  }
  if (event === 'revoke') {
    log('warn', 'revoke received', { reason: payload?.reason ?? 'revoked' });
    beginRevoke(payload?.reason ?? 'revoked');
    return;
  }
  if (event === 'approval_decision') {
    // P1 不实现审批；忽略（P2 接入）。
    return;
  }
}

// ---------------------------------------------------------------------------
// 冷启动 gate（issue #79）：先完成首次心跳（拿到 models 下行写入 state.llmModels）
// 再启动 claimLoop——否则容器冷启动时排队 run 会在首跳前被立刻 claim，RUN_START.models
// 仍是 null → worker 回退 config.json 占位模型名（relay 拒绝「Model ... is not supported」）。
// 心跳持续故障按超时兜底放行（走占位回退 + warn，不永久卡死）。
// deps 全部可注入（heartbeatOnce/sleep/now/log/maxWaitMs）——单测用桩断言启动顺序，非对外契约。
// ---------------------------------------------------------------------------
async function initialHeartbeatGate(deps = {}) {
  const hb = deps.heartbeatOnce ?? heartbeatOnce;
  const sleepImpl = deps.sleep ?? sleep;
  const now = deps.now ?? Date.now;
  const logImpl = deps.log ?? log;
  const maxWaitMs = deps.maxWaitMs ?? CFG.hbInitMaxWaitMs;
  const deadline = now() + maxWaitMs;
  let attempt = 0;
  for (;;) {
    try {
      const data = await hb();
      touchHbOk(); // M5：与 heartbeatLoop 同语义——心跳成功刷新健康标记
      // Phase B2：下行模型集（与 heartbeatLoop 同语义）。此后 claim 出的 run 的
      // RUN_START.models 快照取到的即是真实下行模型名，不再回退占位。
      state.llmModels = parseHeartbeatModels(data);
      if (data?.revoked) beginRevoke('revoked'); // 同径兜底，与 heartbeatLoop 一致
      return;
    } catch (err) {
      if (err instanceof InternalError && err.code === 'token_revoked') {
        // 与 claim/heartbeat 同径（issue #22 方案②）：吊销即收敛退出，claimLoop 会因
        // revokeReason 首圈即返回，不存在卡死。
        beginRevoke('token_revoked');
        return;
      }
      attempt += 1;
      if (now() >= deadline) {
        logImpl('warn', 'llmModels 未就绪，run 将回退 config 占位模型（initial heartbeat gate timeout）', {
          waited_ms: maxWaitMs, attempts: attempt, err: String(err?.message ?? err),
        });
        return;
      }
      await sleepImpl(Math.min(backoffFor(attempt), Math.max(0, deadline - now())));
    }
  }
}

// ---------------------------------------------------------------------------
// claim 长轮询（§4.2 U1）
// ---------------------------------------------------------------------------
async function claimOnce() {
  // hold_ms=30000 是服务端长轮询上限；客户端超时必须显著大于 hold，否则会在 204 返回前被 AbortSignal
  // 掐断（30s vs 30s 竞态 → claim 永远拿不到响应）。留 10s 缓冲。
  const holdMs = 30000;
  return internalRequest('POST', '/claim', {
    body: { capacity: CFG.capacity, hold_ms: holdMs },
    timeoutMs: holdMs + 10000,
  });
}

// M5：心跳成功 → 刷新健康标记文件 mtime（healthcheck.sh 检查 180s 内新鲜度）。
// 放 agentd 侧（进程内）而非 cron：与心跳节奏一致，失败不影响心跳主流程。
function touchHbOk() {
  try { fs.utimesSync(CFG.hbOkPath, new Date(), new Date()); } catch {}
}

// ---------------------------------------------------------------------------
// 心跳（§4.2 U4）
// ---------------------------------------------------------------------------
/**
 * 心跳回包里的租约裁决（§4.2 U4 / §6.4 + issue #1288 评审 #4）。
 * 从 `heartbeatLoop` 里抽出来是为了**可判据**：原先整段埋在循环里、单测进不去，
 * 于是心跳那条「子丢租 ⇒ 只中止那个子」的生产路径一条判据都没有（评审 261226-05 #4/#10）。
 */
export function applyHeartbeatLeaseLost(data) {
  for (const item of data?.runs ?? []) {
    if (item?.lease !== 'lease_lost') continue;
    const ctx = state.runs.get(item.run_id);
    if (!ctx) continue; // issue #1301：子 run 现在也是 state.runs 的一行，lease_lost 走下面通用分支（abortRun + dropped），由 cleanupRun 兜回父。
    log('warn', 'lease_lost from heartbeat', { run_id: item.run_id, reason: item.reason });
    abortRun(ctx, 'lease_lost');
    // 丢弃缓冲与 spool（§6.4）；run 由新租约持有者/portal 收敛。
    ctx.dropped = true;
  }
}

/**
 * 心跳回包里的「该停了」（U4 `stop_run_ids`）——#261227-08 从 `heartbeatLoop` 里抽出来是为了**可判据**。
 *
 * 为什么这条链现在尤其重要：**所有子都是后台 detached**，父 worker 派完就退，停子只剩这一条路：
 * 用户 stop 父会话 → portal `stopSession` 级联把子 run 置 `cancelling`（`sessions.js`）
 * → 下一次心跳把子 runId 带在 `stop_run_ids` 里（谓词：`status='cancelling'` 且 `cancel_requested_at` 非空
 * 且该 run 在 worker 上报列表里，`internal.js`）→ 这里 `abortRun(子 ctx, 'stop_heartbeat')`。
 * ⚠ detached **不影响这一条**：`cascadeAbortForegroundChildren` 跳过 detached 子（父退出不杀它），
 * 而用户主动停止走的是上面这条以 runId 为键的路，不看父还在不在。
 * 子 ctx 自己就是 `state.runs` 的一行（#1301），所以同一个循环就能查到它，无需反查父。
 */
export function applyHeartbeatStopRunIds(data) {
  for (const runId of data?.stop_run_ids ?? []) {
    const ctx = state.runs.get(runId);
    if (!ctx) continue; // 本容器没在跑这个 run（已清场 / 已易主）：没什么可 abort 的
    abortRun(ctx, 'stop_heartbeat');
  }
}

async function heartbeatOnce() {
  const runs = [];
  for (const ctx of state.runs.values()) {
    if (!ctx.worker) continue;
    runs.push({ run_id: ctx.runId, status: 'running', worker_pid: ctx.workerPid, claim_token: ctx.claimToken });
    // issue #1301：子 run 现在是 `state.runs` 里**自己的一行**（自己的 ctx/pid/claim_token）⇒ 上面的通用循环
    // 已经把它带进心跳（用子自己的 token 续自己的租约），不再需要父心跳顺带替子续租的子循环。
  }
  // 观测层 MVP：真实监听快照（绝不 throw，双保险再包一层；旧 portal 不认识该字段会直接忽略，additive）。
  let listeners = [];
  try { listeners = collectListeners({ procPath: CFG.procPath, home: CFG.home }); } catch { listeners = []; }
  const r = await internalRequest('POST', '/heartbeat', {
    // agent_version = 引擎（erix-agent）版本，口径见 docs/api/portal.md U4；runner 自身版本与构建
    // revision 各占一个字段（旧 portal 不认识会忽略，见上一行注释的同一约定）。
    body: {
      agent_version: CFG.agentVersion,
      runner_version: CFG.runnerVersion,
      build_revision: CFG.buildRevision,
      runs,
      listeners,
      // 切片 8：清扫执法留痕上行（取走即清；心跳失败丢事件 = best-effort，留痕层不重发）。
      sweep_events: drainPortSweepEvents(),
    },
  });
  return r.data;
}

// ---------------------------------------------------------------------------
// application-shelf 切片 8（§10.2）：端口 claim 集下行与清扫循环（均为单测可见面，非对外契约）。
// ---------------------------------------------------------------------------

/**
 * 心跳回包里的 claim 集（`port_claims`，切片 8，可注入单测直接驱动）。区分两态：
 * · `claims` 是数组（含空数组）⇒ 「claim 已知」：空数组 = 该 FDE 确实一个 claim 都没有 ⇒ 执法可杀；
 * · 字段缺失/null（旧 portal 或 portal 下行失败时置 null）⇒ 「claim 集缺失」⇒ 只告警不杀（§10.2 红线）。
 */
export function applyHeartbeatPortClaims(data) {
  const pc = data?.port_claims;
  if (pc && Array.isArray(pc.claims)) {
    state.portClaims = { claims: pc.claims, receivedAt: Date.now(), at: pc.at ?? null };
  } else {
    state.portClaims = { claims: null, receivedAt: 0, at: null };
  }
}

/** 清扫事件上行取走（封顶 16/批，与 portal sanitizeSweepEvents 同口径；溢出丢最旧，留痕层宁缺不堵）。 */
export function drainPortSweepEvents(max = 16) {
  return state.portSweepEvents.splice(0, max);
}

/** 去重键（S4）：同 {事件型,端口,pid,原因} 视为同一件事的重复上报；任一键变（状态跳变）即重新上报。 */
export function sweepEventDedupeKey(ev) {
  return `${ev?.event}|${ev?.port}|${ev?.pid ?? ''}|${ev?.reason ?? ''}`;
}

/**
 * 入队（带 S4 去重冷却）：同键在 cooldownMs 内只留第一条；溢出丢最旧。
 * 代价（故意）：冷却窗内同一非法监听的重复事实不再重复记账——留痕层要的是「发生过+还在发生」的
 * 信号，周期重复对审计零增量信息；真状态变化（换了 pid/原因/从 warn 转 killed）键不同，照常上报。
 * 可注入 now/cooldownMs（单测直接钉），默认走 CFG 旋钮与 Date.now。
 */
export function queuePortSweepEvents(events, { now = Date.now(), cooldownMs = CFG.portSweepEventDedupeMs } = {}) {
  const seen = state.portSweepEventSeen;
  for (const ev of events) {
    const key = sweepEventDedupeKey(ev);
    const last = seen.get(key);
    if (last !== undefined && now - last < cooldownMs) continue;
    seen.set(key, now);
    // 防 Map 无界：超 64 键时清掉已过窗的条目（存活键 = 还在重复的那批，量级自然很小）。
    if (seen.size > 64) {
      for (const [k, t] of seen) { if (now - t >= cooldownMs) seen.delete(k); }
    }
    state.portSweepEvents.push(ev);
    if (state.portSweepEvents.length > 48) state.portSweepEvents.shift();
  }
}

/** claim 集视图（缺失/过期都在此判定；过期 = 距上次心跳下发超 CFG.portClaimsStaleMs）。 */
export function portClaimsView(now = Date.now()) {
  const { claims, receivedAt } = state.portClaims;
  if (!Array.isArray(claims)) return { present: false, stale: true, claims: null };
  return { present: true, stale: now - receivedAt > CFG.portClaimsStaleMs, claims };
}

/** 单轮清扫（循环体与单测共用的入口；依赖可注入，默认接真 /proc 与真信号）。 */
export async function portSweepOnce(deps = {}) {
  const view = portClaimsView(deps.now ? deps.now() : Date.now());
  const events = await sweepOnce({
    sample: deps.sample ?? (() => collectListenerSample({ procPath: CFG.procPath, home: CFG.home })),
    claims: view.claims,
    claimsPresent: view.present,
    claimsStale: view.stale,
    warnOnly: deps.warnOnly ?? !CFG.portSweepEnforce,
    graceMs: deps.graceMs ?? CFG.portSweepGraceMs,
    selfPid: process.pid,
    home: CFG.home,
    // S7：把采样根目录透传给击杀前的启动时刻复核（ERIX_PROC_PATH 注入 fixture 时不再错配真 /proc）。
    procPath: CFG.procPath,
    signal: deps.signal ?? ((pid, sig) => { try { process.kill(pid, sig); return true; } catch { return false; } }),
    sleep: deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    ...(deps.procStartMs ? { procStartMs: deps.procStartMs } : {}),
  });
  if (events.length > 0) {
    queuePortSweepEvents(events);
    log('info', 'port sweep produced events', { count: events.length, warn_only: deps.warnOnly ?? !CFG.portSweepEnforce });
  }
  return events;
}

/** 清扫周期循环（照 gitLightLoop 的切片刻睡：shutdown/revoke 即返，不拖退出）。 */
async function portSweepLoop({ intervalMs = CFG.portSweepMs, sliceMs = 1000, sweepOnceImpl = portSweepOnce } = {}) {
  for (;;) {
    if (state.shutdown || state.revokeReason) return;
    for (let waited = 0; waited < intervalMs; waited += sliceMs) {
      await sleep(Math.min(sliceMs, intervalMs - waited));
      if (state.shutdown || state.revokeReason) return;
    }
    try {
      await sweepOnceImpl();
    } catch (err) {
      // sweepOnce 内部已吃掉采样/击杀的逐项失败；这里只防结构性异常打断循环。
      log('warn', 'port-sweep loop iteration failed', { msg: String(err?.message ?? err) });
    }
  }
}

// ---------------------------------------------------------------------------
// 项目目录准备（§6.2，D8 修订 2026-09-24，AGENTS.md §7）：确保 ~/projects/<name> 存在，
// agent 直接在项目目录工作（pi 参照系），不再做 git worktree add。
// ⚠️ 项目目录是用户资产：任何路径不得删除（原 cleanupWorktree 已整体拆除）。
// ---------------------------------------------------------------------------
function prepareProjectCwd(projectName) {
  const projectDir = path.join(CFG.home, 'projects', projectName || 'default');
  fs.mkdirSync(projectDir, { recursive: true });
  return projectDir;
}

/**
 * 解析 run 工作目录（P5）：优先 run.cwd（portal 下发的 ~/projects/<name> 相对形式，权威）；
 * 缺失/非法时回退 run.project?.name（旧 portal 部署序错位兼容）并 warn。任何路径不得删除。
 */
function resolveRunCwd(run) {
  const raw = run?.cwd;
  if (typeof raw === 'string' && raw.length > 0) {
    // issue #1244 切片 6：主管只读 run 的 cwd = 容器内稳定 ro 挂载根下的两段安全段（portal 已校验并
    // 原子发布拷贝）。**不 mkdir**（ro 挂载上 mkdir 必 EROFS）；目录不在（撤销已生效/未发布）⇒ 响亮
    // 失败交 handleTicket 的 prepare_cwd_failed 重排队，绝不静默回退 project name（#890 的三层不一致）。
    const projectsRo = parseProjectsRoRunCwd(raw);
    if (projectsRo !== null) {
      if (!fs.existsSync(projectsRo) || !fs.statSync(projectsRo).isDirectory()) {
        throw new Error(`readonly run cwd missing on ro mount (stale copy / not published): ${projectsRo}`);
      }
      return projectsRo;
    }
    const m = /^~\/projects\/([^/]+)$/.exec(raw);
    // 形态防线：只认 ~/projects/<name> 一级目录（含 . / .. 拒收），绝不接受任意绝对路径。
    if (m && m[1] !== '.' && m[1] !== '..') {
      const dir = path.join(CFG.home, 'projects', m[1]);
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    }
    log('warn', 'run.cwd 形态非法，回退 project name', { run_id: run?.id ?? null, cwd: raw });
  } else {
    log('warn', 'run.cwd 缺失（旧 portal），回退 project name', { run_id: run?.id ?? null, project: run?.project?.name ?? null });
  }
  return prepareProjectCwd(run?.project?.name ?? 'default');
}

// ---------------------------------------------------------------------------
// store_request → internal 端点映射（§9.1；issue #81 P2 起 session 维度）
// ---------------------------------------------------------------------------
// transcript key = ctx.sessionId（引擎 store key，worker 以它调用 TranscriptStore 方法并自检）。
// P2 起 transcript、快照、run-state/status 方法走新 session 端点 `/transcript/:key/...`；writer fencing = 真 runId 经
// ?run_id= query 参数 + X-Claim-Token（portal 校验 writer run 属于该 session 且持有效租约）。
// U2 真 runId 的 `PUT /runs/:id/state`（markRunning / 终态）保留（runs 表生命周期，sessionId 绝不进 U2）；
// store 侧的 markRunState/saveRunState/loadRunState/loadRunStateStatus 已随 #1347 切片 B 删除。
// 旧 portal（ctx.sessionId = null）→ 全部回退 run 作用域旧端点（向后兼容，语义 = main 现状）。

/** session 键一致性自检：worker 传来的引擎 key 必须等于 RUN_START 下行的 sessionId。 */
function assertSessionKey(ctx, args) {
  if (args?.runId !== ctx.sessionId) {
    throw new Error(`transcript key mismatch: worker sent ${String(args?.runId)}, expect session ${ctx.sessionId}`);
  }
  return ctx.sessionId;
}

/**
 * `subagent_run_request` 第一步 → `POST /api/internal/subagent-sessions`（带 `task`），要回一张**完整的子 run
 * ticket**（形状同 claim ticket）。这里**允许**无限退避：幂等键是 child_run_id，重放回到同一张子 run 与
 * **同一个** claim_token，不会多生一个 run（`5xx/网络` 才重试，4xx 由 `withRetry` 直接放行）。不再记子账本——
 * 子从此是 `state.runs` 里一行真正的 run（自己的 ctx/pid/claimToken）。
 */
// item P1c（issue #1301 复核）：子 ticket 请求的重试预算与宽限。portal 持续 5xx 时——
//   · **父 worker 侧的 IPC timeout** 是「父在 deadline+宽限内见到工具错误」的硬保证（worker.js ipcRequest）；
//   · **本预算**是 agentd 侧的自律：不无限重试、不长期占 `state.reservedSubagents`、不给一个已死的父起孤儿子。
const SUBAGENT_REQUEST_GRACE_MS = 30_000;
// 正常 worker 总会带 deadlineMs；拿不到时用这个兜底预算（与父 watchdog 同量级）。
const SUBAGENT_REQUEST_DEFAULT_MS = 120_000;

/**
 * 父是否还「活着且能接收回包」：state.runs 里仍是这个父 ctx、没被裁决 dropped、worker IPC 仍连着。
 * 父一旦被 stop / lease-lost / revoke / 崩溃 / 断链，就不该再替它去 portal 要子 ticket、起子 worker。
 */
function parentCanReceiveChild(parentCtx) {
  return !!parentCtx
    && state.runs.get(parentCtx.runId) === parentCtx
    && parentCtx.dropped !== true
    && parentCtx.worker?.connected === true;
}

async function requestSubagentTicket(parentCtx, { child_run_id: childRunId, task, deadlineMs, background }, deps = {}) {
  const request = deps.request ?? internalRequest;
  if (typeof childRunId !== 'string' || childRunId === '') {
    throw Object.assign(new Error('subagent_run_request requires child_run_id'), { code: 'invalid_message' });
  }
  // item P1c：重试只在「父还活着」且「未超预算」时进行——任一不成立即停止重试（withRetry 抛出最后错误），
  // 交给 subagentRunRequest 兜底（父没了就静默；预留由 finally 释放；不再起子）。
  const startedAt = Date.now();
  const requestBudgetMs = (Number.isFinite(deadlineMs) && deadlineMs > 0 ? deadlineMs : SUBAGENT_REQUEST_DEFAULT_MS) + SUBAGENT_REQUEST_GRACE_MS;
  const r = await withRetry(
    () => request('POST', '/subagent-sessions', {
      body: {
        parent_session_id: parentCtx.sessionId,
        parent_run_id: parentCtx.runId,
        child_run_id: childRunId,
        task: typeof task === 'string' ? task : '',
        // issue #1303（跨 PR T10）：后台/脱离子 ⇒ 透传 `background:true`，portal 给子 run 记后台标记，
        // T10 的 outbox 只对后台子写终态通知（避免前台子终态重复通知父）。前台不带（“不给的字段不写”）。
        ...(background === true ? { background: true } : {}),
      },
      claimToken: parentCtx.claimToken,
    }),
    {
      what: `subagentTicket child=${childRunId}`,
      retryable: () => parentCanReceiveChild(parentCtx) && Date.now() - startedAt < requestBudgetMs,
    },
  );
  return r.data ?? null;
}

/** `termination` 可以是 `{reason}`（引擎/U2 口径）也可以是裸词 ⇒ 两种都吃。 */
function terminationReasonOfMessage(termination) {
  if (typeof termination === 'string') return termination === '' ? undefined : termination;
  const reason = termination?.reason;
  return typeof reason === 'string' && reason !== '' ? reason : undefined;
}

/** 当前活着/在跑的**子 run** 数（state.runs 里 session_kind==='subagent' 的行）。 */
function countSubagentRuns() {
  let n = 0;
  for (const ctx of state.runs.values()) if (ctx.sessionKind === 'subagent') n += 1;
  return n;
}

/**
 * 向**父** worker 回一条 `SUBAGENT_RUN_RESPONSE`（幂等：`childResultSent` 去重；顺手销死线计时器、
 * 从父的活着子集合里摘掉本行）。父可能已先退场（worker 断开）⇒ 发不出去就默默丢弃，不报错。
 */
function replyToParent(childCtx, { ok, result, error }, deps = {}) {
  if (!childCtx || childCtx.sessionKind !== 'subagent') return;
  if (childCtx.childResultSent) return;
  childCtx.childResultSent = true;
  if (childCtx.deadlineTimer) { clearTimeout(childCtx.deadlineTimer); childCtx.deadlineTimer = null; }
  const parent = state.runs.get(childCtx.parentRunId);
  if (parent) parent.foregroundChildren.delete(childCtx.runId);
  // issue #1303 T9：脱离式后台子的终态**不走 IPC 给父**（父可能已退出，且 detached ack 已在 spawn 时回过）；
  // 改走 `recordChildTerminal` 直接写父名册 + 还租约。这是本 ctx 终态收敛的**唯一**入口（
  // onWorkerFinished / deadline 定时器 / onWorkerExit 崩溃都经这里）；recordChildTerminal 幂等（已终态
  // ⇒ alreadyTerminal、不重写/不还槽），所以多路径并发收敛也只写一次。
  if (childCtx.detachedBackground) {
    // issue #1303（评审 #1322 P1-2）：agent 关停 ⇒ 对 detached 子**不写终态、不发终态通知、不排重试**。
    // 关停属“容器是牲口”，detached 子的终态交给 re-claim 后新 worker 的 reconcile 兜底（portal reaper 只收敛 DB run 行，不碰容器本地名册）；这里写 failed + 还槽会谎报终态、丢恢复。
    //（childResultSent 已在顶部置位，幂等旗照置；未执行的重试 timer 由 shutdown() 统一清。）
    if (state.shutdown) return;
    // 子已 ack ⇒ 父已拿到 detached ack、可能已退出，不再发终态 IPC；只走 recordChildTerminal 写名册 + 还租约。
    // 子**未** ack（ack 前失败：父没了/预算耗尽/fork 失败）⇒ 额外把这条失败回父，否则父侧 runChild 挂到兵超时。
    if (!childCtx.detachedAckSent) {
      const target = childCtx.parentWorker;
      if (target && target.connected && childCtx.parentReqId != null) {
        sendIpc(target, {
          type: MSG.SUBAGENT_RUN_RESPONSE,
          req_id: childCtx.parentReqId,
          ok,
          ...(ok ? { result } : { error }),
        });
      }
    }
    // 评审 #1322 P1-1：`SUBAGENT_CHILD_TERMINAL` 通知**只在 recordChildTerminal 成功后**发（成功可能发生在退避
    // 重试里），故交给 `reportDetachedChildTerminal` 内部发；这里不再无条件发。deps 透传仅供单测注入 record/调度。
    reportDetachedChildTerminal(childCtx, { ok, result, error }, deps);
    return;
  }
  const target = childCtx.parentWorker;
  if (!target || !target.connected || childCtx.parentReqId == null) return;
  sendIpc(target, {
    type: MSG.SUBAGENT_RUN_RESPONSE,
    req_id: childCtx.parentReqId,
    ok,
    ...(ok ? { result } : { error }),
  });
}

/**
 * issue #1303 T9：向**父**发一个脱离式后台子的**立即 ack**（子已 fork、在跑）。直接发 IPC，
 * **不设 `childResultSent`**（那是终态去重的旗；ack 不是终态）。父侧 `runChild` 的 IPC 请求据此
 * 立即 resolve，父 worker 不等子终态即可结束。
 */
function sendDetachedAck(childCtx) {
  const target = childCtx.parentWorker;
  if (!target || !target.connected || childCtx.parentReqId == null) return;
  childCtx.detachedAckSent = true;
  sendIpc(target, {
    type: MSG.SUBAGENT_RUN_RESPONSE,
    req_id: childCtx.parentReqId,
    ok: true,
    // issue #1369（评审 BLOCKER-1）：ack 载荷只给父侧 `runChild` 消费，必须用**引擎 id**（`sub-<uuid>`
    //   = `childKey`），不是 DB run id（`ticket.run.id`）——否则宿主屏障 `childRunId===runId` 恒不等 ⇒ 每次
    //   成功派发都退化成 dispatch_unconfirmed。回退到 runId 只为兼容无 childKey 的旧形状。
    result: { state: 'running', background: true, detached: true, childRunId: childCtx.childKey ?? childCtx.runId },
  });
}

/**
 * issue #1303 T9：把子终态用 `recordChildTerminal` 写进父名册 + 还租约。
 * outcome 形状**忠实镜像父侧 `runChild` 会给库的那一份**（不谎报）：
 * · 正常收尾（ok:true）：`{ok:true, text, termination:<归一>, verification?, usage?}` ⇒ 库按 TERMINATION_TO_STATE 落 completed/aborted/timeout/failed；
 * · 异常：`code` 映射到真停止（用户/级联）时走 `{ok:true, text:'', termination:'aborted'}`；timeout 与真失败走
 *   `{ok:false, error}` ⇒ 名册 `failed`（引擎 reason 无 `timeout`，`aborted` 只给用户/级联停止）。
 * rosterDir / leaseDir / maxConcurrent 与父 worker 侧同一布局（`delegationDir/roster/<parentRunId>` + `delegationDir/leases`）；
 * `max_concurrent` 由派发请求带下来（release 只扫 [0,maxConcurrent) 的槽，必须与 acquire 同值）。名册记录不存在
 * ⇒ not_found（不凭空造记，与跨进程调用方一致：不传 createIfMissing）。
 * @returns {object|undefined} recordChildTerminal 的返回（便于单测断言）。
 */
/**
 * issue #1303（评审 #1322）：宿主权威终止原因。宿主已因 deadline/取消/停止裁决该子时，
 * portal 终态、roster（`recordChildTerminal`）、以及回父都用**同一个**归一值，不让 worker 合作回报的
 * aborted 把 deadline(timeout)/cancel(aborted) 冲掉 ⇒ 两边一致、不谎报。无宿主裁决 ⇒ 返回 `null`
 *（调用方回落到 worker 消息口径）。
 */
function hostAuthoritativeChildReason(ctx) {
  const dr = ctx.dropReason;
  if (dr === 'child_timeout') return 'timeout';
  if (dr === 'child_cancel') return 'aborted';
  if (dr === 'stop_request' || dr === 'stop_heartbeat' || dr === 'revoked' || dr === 'parent_run_not_active') return 'aborted';
  return null;
}

/**
 * issue #1303（评审 #1322 P2-4）：子强杀/cleanup 路径的终止码——与 `hostAuthoritativeChildReason` **同源**，
 * 不再各自维护一份表（旧表漏 `parent_run_not_active` ⇒ onWorkerFinished 写 aborted、onWorkerExit 写 failed 分叉）。
 * 无宿主裁决（非 lease_lost 的纯崩溃）⇒ 'failed'；lease_lost ⇒ 'lease_lost'（写必 409，上层跳过 U2）。
 */
function subagentExitCode(ctx) {
  const host = hostAuthoritativeChildReason(ctx);
  if (host !== null) return host;
  return ctx.dropReason === 'lease_lost' ? 'lease_lost' : 'failed';
}

/**
 * issue #1303（评审 #1322 三轮 P1-2）：错误码 → 名册 `termination` 的**唯一**归一表。portal 终态
 * （`onWorkerExit` 的 `failBody.termination.reason`）与 detached 名册回报（`reportDetachedChildTerminal`
 * 的 `outcome.termination`）都走它 ⇒ 强杀路径两边逐字同值。评审 #1322 五轮 P1：引擎 `termination.reason` 全集是
 * **十值**（end_turn/no_tool/stall/max_rounds_cap/judge_done/continuation_exhausted/final_guard_unverified/aborted/failed/**persistence_failed**），**无 `timeout`**；且前端把 `aborted` 语义定为“用户主动停止”（中性分隔条），
 * 把 timeout 归 `aborted` 会误显为用户停止 ⇒ timeout 家族（`child_timeout`/`ipc_timeout`）统一归为合法值 **`failed`**
 *（`rosterTerminationForCode` 默认分支），事实留在 `error.code`（timeout）与 `dropReason`（child_timeout）；`aborted` 只给真用户/级联停止。
 */
function rosterTerminationForCode(code) {
  // 引擎 `termination.reason` 全集十值（end_turn/no_tool/stall/max_rounds_cap/judge_done/continuation_exhausted/
  // final_guard_unverified/aborted/failed/persistence_failed），**无 `timeout`**。评审 #1322 五轮 P1：`aborted` 在前端 = 用户
  // 主动停止（中性分隔条），把 timeout 归 `aborted` 会误显为用户停止 ⇒ timeout 家族**不归 aborted**，而是落到下面默认
  // `failed`（红色、与真失败同格），事实留在 `error.code`。`aborted` 只给真用户/级联停止。
  if (code === 'aborted' || code === 'parent_gone' || code === 'parent_run_not_active' || code === 'revoked' || code === 'stop_request' || code === 'stop_heartbeat' || code === 'child_cancel' || code === 'cancelled_before_start') return 'aborted';
  // timeout 家族（timeout/child_timeout/ipc_timeout）与其余额外值 ⇒ 引擎合法值 `failed`（不谎报为用户停止）。
  return 'failed';
}

/**
 * issue #1303（评审 #1322 P1-1）：向还连着的父 worker 发一条 detached 子终态通知（`{ child_run_id }`），
 * worker 收到后从 `detachedLive` 删除。**只能在 `recordChildTerminal` 成功后调**——否则名册未落盘就置 isRunAlive=false，
 * 若父在重试前 reconcile 会把运行中记录误判 interrupted。best-effort：父已退出/断连就忽略。
 */
function notifyDetachedChildTerminal(childCtx) {
  const target = childCtx.parentWorker;
  if (!target || !target.connected) return;
  // issue #1369（评审 BLOCKER-2）：宿主 `markChildTerminal` 按引擎 id 从 `detachedLive` 删 ⇒ 发 `childKey`（引擎 `sub-<uuid>`），不是 DB run id。
  try { sendIpc(target, { type: MSG.SUBAGENT_CHILD_TERMINAL, child_run_id: childCtx.childKey ?? childCtx.runId }); } catch { /* best-effort */ }
}

/**
 * issue #1303（评审 #1322 P1-2）：取消全部未执行的 detached 终态重试 timer（关停时调）。
 * 关停属“容器是牲口”，detached 子终态交给 re-claim 后 reconcile 兜底（portal reaper 不碰本地名册），不让 timer 在 process.exit 前抢跑写终态/还槽。
 */
function clearDetachedRetryTimers() {
  for (const t of state.detachedRetryTimers) { try { clearTimeout(t); } catch { /* ignore */ } }
  state.detachedRetryTimers.clear();
  // 评审 #1322 三轮 P1-1：关停同时清待报终态集（detached 子终态交给 portal re-claim，不再靠重排播种）。
  state.detachedPendingTerminal.clear();
}

function reportDetachedChildTerminal(childCtx, { ok, result, error }, deps = {}) {
  const delegationDir = childCtx.delegationDir;
  const parentRunId = childCtx.parentRunId;
  // issue #1369（评审 BLOCKER-2）：父名册/租约/pending 的键是**引擎 id**（`sub-<uuid>` = `childKey`），不是 DB run id
  //   （`ticket.run.id`）。用 `childKey` 调 `recordChildTerminal` / 登记 pending / 日志 ⇒ 记录命中、槽位真还。
  //   （面向 portal DB 的 U2/行状态/claimToken 仍用 `childCtx.runId`，在别的函数里，不在此处。）
  const runId = childCtx.childKey ?? childCtx.runId;
  if (typeof delegationDir !== 'string' || delegationDir === '' || typeof parentRunId !== 'string' || parentRunId === '') {
    log('warn', 'detached child terminal report skipped (no roster path)', { run_id: runId, parent_run_id: parentRunId ?? null });
    return undefined;
  }
  const rosterDir = path.join(delegationDir, 'roster', parentRunId);
  const leaseDir = path.join(delegationDir, 'leases');
  let outcome;
  if (ok) {
    outcome = {
      ok: true,
      text: typeof result?.final_text === 'string' ? result.final_text : (typeof result?.text === 'string' ? result.text : ''),
      termination: normalizeChildTermination(result?.termination ?? result?.terminationReason) ?? 'end_turn',
      ...(result?.verification !== undefined ? { verification: result.verification } : {}),
      ...(result?.usage !== undefined ? { usage: result.usage } : {}),
    };
  } else {
    // 评审 #1322 三轮 P1-2 + 五轮 P1：aborted/failed 的归一走 `rosterTerminationForCode`（与 onWorkerExit portal 同源）。
    // timeout 家族现在归 `failed` ⇒ 走下面 `{ok:false,error}`（recordChildTerminal 对 ok:false 恒写 failed）⇒ portal termination.reason
    // 与 roster outcome 逐字同值 `failed`；真用户/级联停止（aborted）走 `{ok:true, termination:'aborted'}`。
    const term = rosterTerminationForCode(error?.code);
    if (term === 'aborted') outcome = { ok: true, text: '', termination: 'aborted' };
    else outcome = { ok: false, error };
  }
  // 终态写只走 recordChildTerminal（幂等：已终态⇒alreadyTerminal、不重写）。**成功 = ok:true（含 alreadyTerminal）**；
  // `ok:false`（not_found 等）与抛错都视作**未完成** ⇒ 纳入重试。`SUBAGENT_CHILD_TERMINAL` 通知**只在成功后发**。
  const recordFn = deps.recordFn ?? recordChildTerminal;
  const delays = Array.isArray(deps.retryDelays) ? deps.retryDelays : [100, 500]; // 首次 + 最多 delays.length 次重试
  // 关停⇒不排重试、不通知（detached 子终态交给 re-claim 后 reconcile 兜底；已排的 timer 由 shutdown() 统一清）。
  const isShutdown = deps.isShutdown ?? (() => state.shutdown);
  // 重试 timer 默认登记进 state.detachedRetryTimers（触发时自摘），关停可统一 clearTimeout。
  const scheduleRetry = deps.scheduleRetry ?? ((fn, ms) => {
    const t = setTimeout(() => { state.detachedRetryTimers.delete(t); fn(); }, ms);
    t.unref?.();
    state.detachedRetryTimers.add(t);
    return t;
  });
  // 评审 #1322 四轮 P1-2 / 五轮 P1-1：快重试耗尽后进「慢速持续重试」——每 slowMs（默认 30s）一次，最多 slowMax 次（默认 20 ⇒ ~10min），
  // 写成功即删表 + 通知；**上限到顶后从表里删条目**（不再播种；兜底 = 父 run 被 re-claim 后新 worker reconcile 判 interrupted，且该子槽位在父 worker 存活期内不会被回收）。慢 timer 同样登记进 detachedRetryTimers（shutdown 统一 clearTimeout）。
  const scheduleSlow = deps.scheduleSlow ?? scheduleRetry;
  const slowMs = Number.isInteger(deps.slowRetryMs) && deps.slowRetryMs > 0 ? deps.slowRetryMs : 30_000;
  const slowMax = Number.isInteger(deps.slowRetryMax) && deps.slowRetryMax >= 0 ? deps.slowRetryMax : 20;
  // 通知回调：只在成功后调（默认发 SUBAGENT_CHILD_TERMINAL）；可注入供测驱动“成功后才发”时序。
  const onRecorded = deps.onRecorded ?? (() => notifyDetachedChildTerminal(childCtx));
  // issue #1303（评审 #1322 三轮 P1-1）：待完成终态登记表（runId→ctx）。终态**写成功**才出表；写失败/耗尽**留在表里**，
  // 供重排后的父 worker 在 WORKER_READY 播种进 detachedLive（名册仍 running，不能被 reconcile 判 interrupted），直到成功或关停。
  const pending = deps.pendingRegistry ?? state.detachedPendingTerminal;
  // 硬上限（评审 #1322 五轮 P1-1）：防表无限增长——满时淘汰最旧（Map 保持插入序），给最新让位；只在实际淘汰时告警一条，不再“每条新增都刷告警”。
  const HARD_CAP = Number.isInteger(deps.maxPending) && deps.maxPending > 0 ? deps.maxPending : 1000;
  const markPending = () => {
    if (!pending) return;
    if (!pending.has(runId)) {
      while (pending.size >= HARD_CAP) {
        const oldest = pending.keys().next().value; // Map 按插入序 ⇒ 首个即最旧
        if (oldest === undefined) break;
        pending.delete(oldest);
        log('warn', 'detached pending-terminal registry at hard cap, evicted oldest (re-claim reconcile backstops; local slot reclaim limited)', { evicted_run_id: oldest, cap: HARD_CAP });
      }
    }
    pending.set(runId, childCtx);
  };
  const succeed = (res) => { if (pending) pending.delete(runId); onRecorded(); return res; };
  const callOnce = () => recordFn({
    rosterDir,
    leaseDir,
    ...(Number.isInteger(childCtx.delegateMaxConcurrent) && childCtx.delegateMaxConcurrent >= 1 ? { maxConcurrent: childCtx.delegateMaxConcurrent } : {}),
    runId,
    outcome,
  });
  const isSuccess = (res) => !!res && res.ok === true; // alreadyTerminal 也随 ok:true
  const attempt = (which) => {
    try {
      const res = callOnce();
      if (isSuccess(res)) {
        log('info', 'detached child terminal recorded', {
          run_id: runId, parent_run_id: parentRunId, state: res?.record?.state ?? null,
          alreadyTerminal: res?.alreadyTerminal === true, attempt: which,
        });
        return { done: true, res };
      }
      log('warn', 'detached child terminal record not accepted (will retry)', { run_id: runId, attempt: which, reason: res?.reason ?? null });
      return { done: false };
    } catch (err) {
      log('warn', 'detached child terminal report failed (will retry)', { run_id: runId, attempt: which, err: String(err?.message ?? err) });
      return { done: false };
    }
  };
  // 首次同步执行（成功时保持原有同步语义，不拖测）。
  const first = attempt(0);
  if (first.done) return succeed(first.res);
  // 首次未完成（抛错或 ok:false）：若关停 ⇒ 不排重试、不通知（detachedPendingTerminal 由 shutdown() 统一清）。
  if (isShutdown()) {
    log('warn', 'detached child terminal report aborted by shutdown', { run_id: runId });
    return undefined;
  }
  // 进入待报终态集：重排播种源；成功才出表，耗尽仍留在（不谎报已终态）。
  markPending();
  // 有限退避重试（setTimeout 不阻事件循环）；**成功才通知**；耗尽后进慢速持续重试。
  const startSlowLoop = () => {
    let n = 0;
    const tick = () => scheduleSlow(() => {
      if (isShutdown()) return;
      const r = attempt(-1);
      if (r.done) { succeed(r.res); return; }
      n += 1;
      if (n >= slowMax) {
        // 评审 #1322 五轮 P1-1：慢重试到顶 ⇒ **从待报终态表删条目**（之后不再播种，交 re-claim 后 reconcile 判 interrupted 兜底（portal reaper 不碰本地名册；槽位回收受限）），避免条目永久滞留。
        if (pending) pending.delete(runId);
        log('error', 'detached child terminal slow retries exhausted, dropped from pending (re-claim reconcile backstops; local slot reclaim limited)', { run_id: runId, slowAttempts: n });
        return;
      }
      tick();
    }, slowMs);
    tick();
  };
  let i = 0;
  const retry = () => {
    const delay = delays[i];
    i += 1;
    scheduleRetry(() => {
      const r = attempt(i);
      if (r.done) { succeed(r.res); return; }
      if (i >= delays.length) {
        // 评审 #1322 四轮 P1-2：快重试耗尽 ⇒ 进慢速持续重试（每 slowMs，成功即删表+通知；上限 slowMax）。仍不通知（isRunAlive 保持 true）。
        log('warn', 'detached child terminal fast retries exhausted → slow retry', { run_id: runId, attempts: delays.length + 1 });
        startSlowLoop();
        return;
      }
      if (isShutdown()) {
        log('warn', 'detached child terminal retry aborted by shutdown', { run_id: runId });
        return;
      }
      retry();
    }, delay);
  };
  retry();
  return undefined;
}

/**
 * 启动一个**子 worker**（独立进程，用子 ticket 装配，形状同 `handleTicket` 但跳过子不该做的事）。
 * 返回子 ctx；返回 `null` ⇒ 已在内部直接回父失败（mark-running lease_lost / 装配错 / fork 败）。
 */
async function startSubagentWorker(ticket, opts) {
  const { parentCtx, childKey, task, cwd, deadlineMs, deadlineAt, reqId, background, maxConcurrent, deliverReservation } = opts;
  const childRunId = ticket.run.id;
  const failParent = (code, message, retryable = false) => {
    if (parentCtx.worker?.connected && reqId != null) {
      sendIpc(parentCtx.worker, {
        type: MSG.SUBAGENT_RUN_RESPONSE, req_id: reqId, ok: false,
        error: { code, message, retryable: Boolean(retryable) },
      });
    }
  };
  if (state.runs.has(childRunId)) {
    const existing = state.runs.get(childRunId);
    // #1314 S3：同一 child key 重放。同 req_id（IPC 重投）⇒ 幂等不回包；不同 req_id ⇒ 新一次 delegate
    // 撞上一个仍在跑的同名子 ⇒ 明确回 child_already_running，不让新 req 挂到 worker 本地 timeout。
    if (reqId != null && existing.parentReqId !== reqId) failParent('child_already_running', `子 ${childKey} 已在跑（另一次 delegate）`);
    return existing;
  }
  const ctx = makeRunCtx(childRunId);
  ctx.claimToken = typeof ticket.claim_token === 'string' ? ticket.claim_token : null;
  ctx.sessionId = typeof ticket.run.session_id === 'string' && ticket.run.session_id ? ticket.run.session_id : null;
  ctx.attempt = Number(ticket.run.attempt ?? 1);
  ctx.sessionKind = 'subagent';
  ctx.parentRunId = parentCtx.runId;
  ctx.parentWorker = parentCtx.worker;
  ctx.parentReqId = reqId;
  ctx.childKey = childKey;
  ctx.foreground = true;
  // issue #1303 T9：脱离式后台子——终态由 `recordChildTerminal` 写（见 replyToParent 里的分流），
  // 且**不能因父退出被级联杀**（cascadeAbortForegroundChildren 会跳过它）。`delegateMaxConcurrent` 供终态 release 扫槽。
  ctx.detachedBackground = background === true;
  ctx.delegateMaxConcurrent = maxConcurrent;
  state.runs.set(childRunId, ctx);
  // issue #1369 M2.3：ctx 已同步入 `state.runs` ⇒ `countSubagentRuns()` 现在数得到它。**同一同步步**
  // 把预留转成交付（无 await 隔），保证 `countSubagentRuns() + reservedSubagents` 不双算。
  if (typeof deliverReservation === 'function') deliverReservation();
  // issue #1303 T9（评审 #1322）：**detached 子不记进父的 foregroundChildren**。那个集合的语义是
  // 「父在等这些子」：sweepWatchdog 见非空就给父刷活免死（:1783）、abortRun 会级联停它。
  // 父发出 detached ack 后已不等该子 ⇒ 不该因它免死（否则父挂了也不被 watchdog 处理）。cascade 本来就跳过 detached。
  // 前台子（background 非 true）行为逐字不变：仍入集、仍受 watchdog 豁免与级联停。
  if (!ctx.detachedBackground) parentCtx.foregroundChildren.add(childRunId);
  // 子 cwd 已由调用方 realpath 校验在父项目目录内（item 6），直接继承、不再 prepareProjectCwd。
  ctx.projectDir = cwd;
  try {
    ctx.runDataPath = prepareRunDataDir(CFG.home, childRunId, { workerUid: CFG.workerUid, workerGid: CFG.workerGid });
  } catch (err) {
    log('warn', 'subagent run data dir prep failed', { run_id: childRunId, err: String(err?.message ?? err) });
    state.runs.delete(childRunId);
    parentCtx.foregroundChildren.delete(childRunId);
    // #1314 B5：子行已在 portal 建好 ⇒ 用子 token 终结它（否则留 running 到 reaper）。
    trackTerminal(failChildRowBestEffort({ runId: childRunId, claimToken: ctx.claimToken }, 'run_data_failed', String(err?.message ?? err)));
    failParent('run_data_failed', String(err?.message ?? err));
    return null;
  }
  ctx.notesDir = null;
  // item 9：子**不自建** delegation 目录（子不递归 delegate）；直接继承父的共享镜像目录（worker 写 mirror 用）。
  // 父的 delegation_dir 缺席（`prepareDelegationDirs` 降级/旧 agentd）⇒ 退回 worker 自己的缺省路径
  // （`$HOME/delegation`，与 worker.js 的 fallback 同一句），别让子 worker 的账本镜像因空值静默不接线。
  ctx.delegationDir = parentCtx.delegationDir ?? delegationRootDir(CFG.home);
  // 先 PUT running（子自己的行、子自己的 token）；lease_lost ⇒ 直接判失、回父。
  // issue #1369 M2.2（取消竞争）：portal `setRunState`（`internal.js`）对用户 stop 已置 `cancelling` 的行，
  //   这次**正常** markRunning 回 **200 + `{state:'cancelling', idempotent:true}`**（不抛、不改回 running）；
  //   已被别处收敛成终态则回 `{state:'finished'|'failed', idempotent:true}`。两种都**不能 spawn**（否则起
  //   一个 portal 已判取消/终态的孤儿子 worker）。
  let putState;
  try {
    const putRes = await internalRequest('PUT', `/runs/${childRunId}/state`, { body: { state: 'running' }, claimToken: ctx.claimToken });
    putState = typeof putRes?.data?.state === 'string' ? putRes.data.state : undefined;
  } catch (err) {
    if (err instanceof InternalError && err.code === 'lease_lost') {
      state.runs.delete(childRunId);
      parentCtx.foregroundChildren.delete(childRunId);
      failParent('lease_lost', '子 run 租约已失');
      return null;
    }
    log('warn', 'subagent mark running failed', { run_id: childRunId, code: err?.code, msg: String(err?.message ?? err) });
  }
  // issue #1369 M2.2：PUT 回体 state 已是 cancelling / 终态（非 running）⇒ **不得 spawn**。
  if (putState && putState !== 'running') {
    log('warn', 'subagent skip spawn (run cancelling/terminal before spawn)', { run_id: childRunId, put_state: putState, parent_run_id: parentCtx.runId });
    state.runs.delete(childRunId);
    parentCtx.foregroundChildren.delete(childRunId);
    // portal 行已 cancelling/终态 ⇒ **不重复写终态**（留给 reaper / 已有终态收敛）；子未 ack ⇒ 回父一条
    //   失败，让父侧 runChild 立刻拿到结果（不等兵超时）；replyToParent 会顺带 recordChildTerminal。
    replyToParent(ctx, { ok: false, error: { code: 'cancelled_before_start', message: `子 run 在启动前已被取消（state=${putState}），未起用`, retryable: false } });
    cleanupRun(ctx, { archiveRunData: false });
    return null;
  }
  // #1314 X1/X2：PUT running **之后、spawn 之前**重算权威预算并复检父存活。PUT 自身可能耗掉剩余预算
  //   （X1），await 期间父也可能被 stop 级联把子 ctx abortRun ⇒ dropped（X2）；此时照样 spawn
  //   出的 worker 杀不掉（abortSignaled 已置 ⇒ deadline 回调的 abortRun 会被幂等守卫挡掉，见 W1）。
  if (deadlineAt != null && Date.now() >= deadlineAt) {
    state.runs.delete(childRunId);
    parentCtx.foregroundChildren.delete(childRunId);
    trackTerminal(failChildRowBestEffort({ runId: childRunId, claimToken: ctx.claimToken }, 'timeout', `子 run 超时（预算 ${deadlineMs}ms 在 PUT running 期间已耗尽）`));
    replyToParent(ctx, { ok: false, error: { code: 'timeout', message: `子 run 超时（预算 ${deadlineMs}ms 在起子前已耗尽）`, retryable: false } });
    cleanupRun(ctx, { archiveRunData: false });
    return null;
  }
  if (ctx.dropped || !parentCanReceiveChild(parentCtx)) {
    // #1314 X2：父在 PUT running 窗口内被停/退出 ⇒ 别 spawn 一个杀不掉的孤儿子。dropReason 是
    //   lease_lost/revoked 时 failChildRowBestEffort 内部会跳过（终态已别处收敛）；replyToParent 只在父仍 connected 时回。
    state.runs.delete(childRunId);
    parentCtx.foregroundChildren.delete(childRunId);
    // #1314 Z2：stop 类（父被 stop_request/stop_heartbeat）写 aborted 形状（与「子启动后被 stop」一致）；
    //   parent_gone / child_timeout / 其它启动失败仍写 failed + error。lease_lost/revoked 仍走 failed（其 PUT 会因子 token 正常而落 failed；子自身租约未失）。
    if (isStopLikeReason(ctx.dropReason)) {
      trackTerminal(finishChildRowAbortedBestEffort({ runId: childRunId, claimToken: ctx.claimToken }));
    } else {
      trackTerminal(failChildRowBestEffort({ runId: childRunId, claimToken: ctx.claimToken }, ctx.dropReason ?? 'parent_gone', '父 run 已停止/结束，子 run 不再启动'));
    }
    replyToParent(ctx, { ok: false, error: { code: ctx.dropReason ?? 'parent_gone', message: '父 run 已停止，子 run 不再启动', retryable: false } });
    cleanupRun(ctx, { archiveRunData: false }); // childResultSent 已置 ⇒ 不重复回包
    return null;
  }
  // X1：重算后的**剩余预算**才给 deadlineTimer（不能用调用方在 PUT 前算的旧值）。
  const remainingMs = deadlineAt != null ? Math.max(1, deadlineAt - Date.now()) : null;
  // 子 runStart 与父同形状（子 ticket 由 portal 渲染好 git_identity/role 等），额外带 session_kind + 子账本镜像名，
  // 并**覆盖** delegation_dir 为继承的共享目录。子 profile 的具体剪裁在 worker 侧（据 session_kind）。
  const childRunStart = {
    run_id: childRunId,
    session_id: ctx.sessionId,
    message_id: ticket.run.message_id ?? null,
    attempt: ctx.attempt,
    task,
    cwd,
    project: ticket.run.project?.name ?? parentCtx.projectName ?? 'default',
    model: ticket.run.model ?? null,
    resume: false,
    attachments: [],
    agents_md: typeof ticket.run.agents_md === 'string' ? ticket.run.agents_md : null,
    ...(ticket.run.engine_prompts && typeof ticket.run.engine_prompts === 'object' && !Array.isArray(ticket.run.engine_prompts)
      && Object.keys(ticket.run.engine_prompts).length > 0 ? { engine_prompts: ticket.run.engine_prompts } : {}),
    ...buildRoleStartFields(ticket.run),
    notes_dir: path.join(ctx.runDataPath, 'notes'),
    ...(ctx.delegationDir ? { delegation_dir: ctx.delegationDir } : {}),
    config: { model_config_path: path.join(CFG.home, '.erix', 'config.json') },
    models: state.llmModels,
    ...(ticket.run.git_identity ? { git_identity: ticket.run.git_identity } : {}),
    ...perRunKnobs(ticket.run),
    // issue #1301：子 profile 的唯一开关 + 账本镜像文件名（= childKey，与父名册 transcriptPath 同名）。
    session_kind: 'subagent',
    subagent_child_key: childKey,
  };
  // item 5：agentd 侧**权威 deadline**——到点先回父 timeout（子可能因在跑长工具而不立刻回 RUN_FINISHED），
  // 再 abortRun（SIGTERM→宽限→SIGKILL）。
  if (Number.isFinite(remainingMs) && remainingMs > 0) {
    ctx.deadlineTimer = setTimeout(() => {
      if (state.runs.get(childRunId) === ctx && !ctx.childResultSent) {
        log('warn', 'subagent deadline exceeded', { run_id: childRunId, parent_run_id: ctx.parentRunId, deadline_ms: deadlineMs, remaining_ms: remainingMs });
        replyToParent(ctx, { ok: false, error: { code: 'timeout', message: `子 run 超时（${deadlineMs}ms）`, retryable: false } });
        ctx.killReport = { killed_by: 'deadline', deadline_ms: deadlineMs };
        abortRun(ctx, 'child_timeout');
      }
    }, remainingMs);
    ctx.deadlineTimer.unref?.();
  }
  try {
    spawnWorker(ctx, childRunStart);
    log('info', 'subagent worker spawned', { run_id: childRunId, parent_run_id: parentCtx.runId, child_key: childKey, pid: ctx.workerPid, cwd });
  } catch (err) {
    log('warn', 'subagent fork failed', { run_id: childRunId, err: String(err?.message ?? err) });
    if (ctx.deadlineTimer) clearTimeout(ctx.deadlineTimer);
    state.runs.delete(childRunId);
    parentCtx.foregroundChildren.delete(childRunId);
    // #1314 B5：同步 fork 失败同样要终结 portal 子行（异步失败由 failWorkerSpawn 的 finishRun 兜）。
    trackTerminal(failChildRowBestEffort({ runId: childRunId, claimToken: ctx.claimToken }, 'fork_failed', String(err?.message ?? err)));
    failParent('fork_failed', String(err?.message ?? err));
    return null;
  }
  // issue #1303 T9：脱离式后台子——子已 fork、在跑 ⇒ **立即**回一个 detached ack（不等子终态），
  // 父 worker 据此结束这条 IPC 请求、可提前退出。子继续在本 agentd 的独立 worker 里跑完，
  // 终态由 replyToParent 里的 `recordChildTerminal` 分支落盘。
  if (ctx.detachedBackground) sendDetachedAck(ctx);
  return ctx;
}

/**
 * issue #1303 T9（评审 #1322 收紧）：`subagent_cancel_request`（父 worker 发来，取消一个**本进程不持有**的
 * 脱离式后台子）。**只允许取消本父 run 自己派发、且尚未进入终态收敛的 detached 子**：
 * · 归属：`childCtx.parentRunId === ctx.runId`（任一父知道别的父的子 runId 也不能跨父取消）；
 * · 只针对 detached：前台子在父的 `owned` 表里、库直接 abort，不会走到 `cancelChild`，故这条路只服务 detached；
 * · 未收敛：`childResultSent` 已置位 / `finishing` / `dropped` 的子已进入或完成终态收敛，取消不能谎报成功。
 * 命中⇒ `abortRun(child,'child_cancel')` + 回 `{ok:true, aborted:true}`；否则回 `{ok:false, reason:'not_found'}`
 *（worker 侧 `cancelChild` 抛错 → 库归一成 `cancel_failed`）。abortRun 会让子走 aborted 终态。
 */
function subagentCancelRequest(ctx, msg) {
  const reqId = msg.req_id;
  const childKey = typeof msg.child_run_id === 'string' ? msg.child_run_id : ''; // issue #1369：父发来的是引擎 `sub-<uuid>`（childKey），不是 DB run id
  const reply = (payload) => {
    if (ctx.worker?.connected && reqId != null) {
      sendIpc(ctx.worker, { type: MSG.SUBAGENT_CANCEL_RESPONSE, req_id: reqId, ...payload });
    }
  };
  if (childKey === '') return reply({ ok: false, reason: 'invalid_message' });
  // issue #1369（评审 BLOCKER-2）：`state.runs` 以 DB run id 为键，而 `msg.child_run_id` 是引擎 `sub-<uuid>`（childKey）
  //   ⇒ 旧代码 `state.runs.get(msg.child_run_id)` 生产上恒 not_found。改按 childKey 遍历（childKey 全局唯一）。
  const childCtx = [...state.runs.values()].find((c) => c.sessionKind === 'subagent' && c.childKey === childKey);
  if (!childCtx
    || childCtx.sessionKind !== 'subagent'
    || childCtx.parentRunId !== ctx.runId        // 跨父越权：只能停本父自己的子
    || childCtx.detachedBackground !== true      // 只针对 detached（前台由 owned 直接 abort，不经此路）
    || childCtx.dropped
    || childCtx.finishing                        // 已在收敛（onWorkerFinished 在途）
    || childCtx.childResultSent) {               // 已发过终态（名册已写）⇒ 不再接受取消
    return reply({ ok: false, reason: 'not_found' });
  }
  abortRun(childCtx, 'child_cancel');
  return reply({ ok: true, aborted: true });
}

/**
 * issue #1304 M3 T11a：`subagent_control_request` 总入口（父 worker 发来）。
 *
 * delegate 控制面（`list`/`status`/`result`/`tail`/`cancel`）的**读侧真相在 DB**，而 worker 不持
 * per-container token / 父 `claimToken`（都在 agentd 手里）⇒ 由这里代发一条 portal 内部请求：
 * `POST /api/internal/subagent-control`（`parent_run_id = ctx.runId`、`claim_token = ctx.claimToken`）。portal
 * 按父会话作用域读子 run 并返回逐字对齐上游工具形状的结果。异步不阻塞消息循环（调用方 `.catch` 兵底）。
 *
 * 边界：`action` 非空字符串以外⇒回 `invalid_message`；portal 报错（包括 `lease_lost`/4xx/5xx）⇒ 回
 * `{ok:false, error:{code,message,retryable}}`，worker 侧 `submitControlRequest` 把 `{ok:false}` 归一成工具错误。
 * `ctx` 非父/已终态：本请求只在父 worker 活跳时发（它是从父 worker 的 `execute` 发出的），无需额外 ctx 闸；
 * 真正的归属/作用域校验在 portal（按 `parent_session_id` + 认领）。
 */
async function subagentControlRequest(ctx, msg, deps = {}) {
  const request = deps.request ?? internalRequest;
  const reqId = msg.req_id;
  const reply = (payload) => {
    if (ctx.worker?.connected && reqId != null) {
      sendIpc(ctx.worker, { type: MSG.SUBAGENT_CONTROL_RESPONSE, req_id: reqId, ...payload });
    }
  };
  const action = typeof msg.action === 'string' ? msg.action : '';
  if (action === '') return reply({ ok: false, error: { code: 'invalid_message', message: 'action 必填', retryable: false } });
  const childRunId = typeof msg.child_run_id === 'string' && msg.child_run_id !== '' ? msg.child_run_id : undefined;
  const limit = Number.isFinite(msg.limit) ? msg.limit : undefined;
  const body = {
    parent_run_id: ctx.runId,
    action,
    ...(childRunId !== undefined ? { child_run_id: childRunId } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
  const r = await request('POST', '/subagent-control', { body, claimToken: ctx.claimToken }).then(
    (res) => reply({ ok: true, result: res.data }),
    (err) => reply({ ok: false, error: { code: err?.code ?? 'internal', message: String(err?.message ?? err), retryable: err instanceof InternalError ? err.retryable : false } }),
  );
  return r;
}

/**
 * `subagent_run_request` 总入口（父 worker 发来）。**失败就地回父**（深度/容量/越界/ticket 缺失/启动失败）；
 * 成功则**不回包**，子的终态在 `onWorkerFinished`（正常）/`cleanupRun`（崩溃/超时）里回。
 */
async function subagentRunRequest(parentCtx, msg, deps = {}) {
  const reqId = msg.req_id;
  const replyFail = (code, message, retryable = false) => {
    if (parentCtx.worker?.connected && reqId != null) {
      sendIpc(parentCtx.worker, {
        type: MSG.SUBAGENT_RUN_RESPONSE, req_id: reqId, ok: false,
        error: { code, message, retryable: Boolean(retryable) },
      });
    }
  };
  const childKey = typeof msg.child_run_id === 'string' ? msg.child_run_id : '';
  const task = typeof msg.task === 'string' ? msg.task : '';
  if (childKey === '' || task === '') return replyFail('invalid_message', 'child_run_id 与 task 必填');
  // item 2（执行层服务端闸）：子 run 不能再派生子 run（深度 1）。
  if (parentCtx.sessionKind === 'subagent') return replyFail('subagent_depth_exceeded', '子 run 不能再派生子 run');
  // item 9/10：子容量闸 + **同步预留**（await ticket 前先占坑，防并发都过检）。
  if (countSubagentRuns() + state.reservedSubagents >= CFG.childCapacity) {
    return replyFail('child_capacity_full', `并发子 run 已达上限 ${CFG.childCapacity}`);
  }
  state.reservedSubagents += 1;
  // issue #1369 M2.3：预留**只占一处**。`ctx` 同步进 `state.runs`（`startSubagentWorker` 里
  // `state.runs.set` 那一行）时，`countSubagentRuns()` 开始数它；同一同步步里把预留转成交付（
  // `deliverReservation`），保证 `countSubagentRuns() + reservedSubagents` 在并发/慢 PUT 下不双算。
  // 未交付（早退/异常）⇒ 下面 `finally` 释放；已交付 ⇒ no-op。
  let reservationDelivered = false;
  const deliverReservation = () => { if (!reservationDelivered) { reservationDelivered = true; state.reservedSubagents -= 1; } };
  try {
    // item 6：child cwd **越界校验**（realpath 后必须在父项目目录内或相等）。
    const requestedCwd = typeof msg.cwd === 'string' && msg.cwd !== '' ? msg.cwd : parentCtx.projectDir;
    if (!requestedCwd) return replyFail('invalid_cwd', '无可用子 cwd');
    let realCwd;
    try { realCwd = fs.realpathSync(requestedCwd); } catch { return replyFail('invalid_cwd', `子 cwd 不可解析: ${requestedCwd}`); }
    // #1314 B2：fail **closed**——父项目目录缺失/不可解析时不能拿「请求目录」当根（那会让任何 cwd 都过）。
    if (!parentCtx.projectDir) return replyFail('invalid_cwd', '父 run 无项目目录，无法校验子 cwd 归属');
    let root;
    try { root = fs.realpathSync(parentCtx.projectDir); }
    catch { return replyFail('invalid_cwd', `父项目目录不可解析 ⇒ 拒绝子 cwd（fail closed）: ${parentCtx.projectDir}`); }
    if (!(realCwd === root || realCwd.startsWith(root + path.sep))) {
      return replyFail('cwd_out_of_project', `子 cwd 越出父项目目录: ${realCwd}`);
    }
    const deadlineMs = Number.isFinite(msg.deadlineMs) && msg.deadlineMs > 0 ? msg.deadlineMs : null;
    // #1314 B3：权威 deadline 从**收到请求**起算（portal 响应也要时间，不能等拿到 ticket 再计时）。
    const deadlineAt = deadlineMs != null ? Date.now() + deadlineMs : null;
    let resp;
    try {
      resp = await requestSubagentTicket(parentCtx, { child_run_id: childKey, task, deadlineMs, background: msg.background === true }, deps);
    } catch (err) {
      // #1314 Z1/W2：requestSubagentTicket 用**父**的 claim token ⇒ portal 对父侧状态回 409。不能把
      //   所有 409 一律当租约丢失，也不该一律只回包：
      //   ① lease_lost / parent_container_mismatch（父租约不在本容器）⇒ 同租约丢失：回父 + abortRun（父不再跑）。
      //   ② parent_run_not_active（父已不在可派生态 = cancelling/terminal）⇒ 父不该继续跑：回父 + abortRun
      //      （reason=parent_run_not_active，onWorkerExit 据此走 reportTerminalAfterDrop 立即收敛）。
      //   ③ 其它错误码（child_capacity_full / idempotency_conflict / subagent_session_finished / validation_failed(400)
      //      / network_error 等，不限于 409）⇒ 只回包，不动父 ctx（不 dropped、不 abort）。
      const pcode = err instanceof InternalError ? err.code : undefined;
      if (pcode === 'lease_lost' || pcode === 'parent_container_mismatch') {
        replyFail(pcode, String(err?.message ?? err), false);
        // abortRun 自己会置 dropped/dropReason（W1 后不再被预先 dropped 短路）；container_mismatch 同归 lease_lost。
        abortRun(parentCtx, 'lease_lost');
        parentCtx.dropReason ??= 'lease_lost';
        return;
      }
      if (pcode === 'parent_run_not_active') {
        replyFail('parent_run_not_active', String(err?.message ?? err), false);
        abortRun(parentCtx, 'parent_run_not_active');
        return;
      }
      return replyFail(err?.code ?? 'internal', String(err?.message ?? err), err instanceof InternalError ? err.retryable : false);
    }
    // portal §9.12a 的真实响应形状：**平铺五键 + 一个嵌套的 `ticket` 对象**
    //（`{session_id, run_id, claim_token, lease_until, replayed, ticket: {run, claim_token, …}}`；
    //  ticket 由 `assembleSubagentTicket` 产出，与 claim 给主 run 的 ticket 同形 + `session_kind`/`lease_until`）。
    // ⚠ 真机 e2e 抓出的缺陷：这里曾把**顶层响应**当 ticket 用（`resp.run`）⇒ `!resp.run` 恒真 ⇒ 每个子 run
    //   都被判 `subagent_session_unsupported` 秒死；两边单测各自 mock 对方的形状（runner 测 mock 成平铺
    //   `{run, claim_token}`、portal 测断言嵌套 `ticket`），所以谁都没红。契约以 portal.md §9.12a 为准。
    const ticket = resp && resp.ticket && resp.ticket.run ? resp.ticket : null;
    // item 12：新 agentd + 旧 portal（回包无 `ticket`）⇒ **不用父 ticket 兜底**。若旧 portal 平铺回了
    // run_id/claim_token（子行已在 portal 建好）⇒ 用子 token 把它标 failed（#1314 B5），否则回 unsupported。
    if (!ticket || !ticket.run.id || typeof ticket.claim_token !== 'string') {
      const legacyRunId = resp && (resp.run_id ?? resp.ticket?.run?.id);
      const legacyToken = resp && resp.claim_token;
      if (legacyRunId && typeof legacyToken === 'string' && legacyToken !== '') {
        trackTerminal(failChildRowBestEffort({ runId: legacyRunId, claimToken: legacyToken }, 'subagent_session_unsupported', '旧 portal 未回完整子 ticket，子 run 无法启动'));
      }
      return replyFail('subagent_session_unsupported', 'portal 未返回完整子 run ticket（旧 portal？），子 run 无法启动');
    }
    // item P1c：portal 恢复得晚、ticket 拿到时父可能已经走了（被停/退出）⇒ 起子前再核一次父存活，
    // 否则为一个已不存在的父 spawn 子 worker = 孤儿 + 占子槽。父没了就不起子（预留由 finally 释放、回包由 worker 侧 timeout 兜底）。
    if (!parentCanReceiveChild(parentCtx)) {
      // #1314 B5：子行已由 portal 建好 ⇒ 用子 token 终结它，别留 running 到 reaper。
      trackTerminal(failChildRowBestEffort({ runId: ticket.run.id, claimToken: ticket.claim_token }, 'parent_gone', '父 run 已结束，子 run 不再启动'));
      return replyFail('parent_gone', '父 run 已结束，子 run 不再启动');
    }
    if (deadlineAt != null && Date.now() >= deadlineAt) {
      // #1314 B3：ticket 晚到、预算在起子前已耗尽 ⇒ 不 spawn（否则为一个已放弃的父起子）：终结子行 + 回 timeout。
      trackTerminal(failChildRowBestEffort({ runId: ticket.run.id, claimToken: ticket.claim_token }, 'timeout', `子 run 超时（预算 ${deadlineMs}ms 在起子前已耗尽）`));
      return replyFail('timeout', `子 run 超时（预算 ${deadlineMs}ms 在起子前已耗尽）`);
    }
    // X1：把**绝对** deadlineAt + 原始 deadlineMs 传下去（startSubagentWorker 在 PUT running 后自己重算剩余，
    //   不在这里预先扣减——PUT 自己也要时间）。
    // issue #1303 T9：`background`（脱离式后台子）+ `max_concurrent`（父侧 delegate 并发上限，终态 release 用）透传。
    await startSubagentWorker(ticket, {
      parentCtx, childKey, task, cwd: realCwd, deadlineMs, deadlineAt, reqId,
      background: msg.background === true,
      maxConcurrent: Number.isInteger(msg.max_concurrent) && msg.max_concurrent >= 1 ? msg.max_concurrent : undefined,
      // issue #1369 M2.3：ctx 入 `state.runs` 的**同步点**把预留转成交付（原子，与计数同一同步步）。
      deliverReservation,
    });
    // 成功（返回子 ctx）或内部已回父失败，这里都不再回包。
  } finally {
    // 未交付（早退 / 抛错 / child_already_running 早返）⇒ 释放预留；已交付（ctx 已在 runs）⇒ no-op。
    deliverReservation();
  }
}

/**
 * 恢复行三个方法的**有限**重试上限（只对可重试错误生效：5xx / 429 / 网络错误）。
 *
 * 为什么不能沿用其余 store 方法的**无限**退避（`withRetry` 缺省 `maxRetries = Infinity`）：
 * 那条口径在恢复行这一族上是**语义错误**，不是保守。
 *   · **读**（`listRecoveryRows`）：契约把「方法在而 reject」定成终局
 *     `recovery_rows_unreadable`（`reason: persistence_failed` / `operation: listRecoveryRows` /
 *     `phase: resume_recovery_rows` / `sideEffect: not_started`）——因为吞掉这一次读就等于
 *     「把唯一的执行证据当成没证据」，而下一次重放付的是真副作用。portal 持续挂 ⇒ 5xx
 *     ⇒ 无限重试 ⇒ **reject 永不到达引擎** ⇒ 那条终局根本不发生，现场从「run 以明确原因失败」
 *     变成「resume 无声卡死 + agentd 每 30s 一条 retry 日志」。这是 issue #500 红线 2。
 *   · **清盘**（`clearRecoveryRows`）：契约同样定成终局（`phase: recovery_rows_clear`），理由是一句
 *     承诺而不是堆栈：缺席 = 宿主从未承诺这项能力（契约要求这种宿主自己换新 `runId`），
 *     **在而失败** = 承诺过而这次的「已清理」是假话 ⇒ 下一次续跑会把**上一代**的 `tool-executed`
 *     当本代证据 ⇒ 跳过本该发生的副作用。无限重试就是把这句假话撑下去。
 *   · **写**（`appendRecoveryRow`）：本站不特殊（仍走 `withRetry` 缺省无限），与其余账本写
 *     （`appendRound`；旧同名账本写 `saveRunState` 已随 #1347 切片 B 退役）同口径 —— 引擎自己那一层
 *     （`persistClassified` 的 `retryAttempts` + 退避）已给「写坏了的账本」定了终局 `phase: transcript`，
 *     本站不在中间加第二层重试预算（两层各重试一轮 = 排障时看不出是谁在等）。
 *
 * 取 2：一次初始尝试 + 两次重试 ⇒ 能走完 portal 一次重启的窗口（本站 portal 重启实测几秒），
 * 叠上 `runner/lib/store.js` 自己那三层重试 ⇒ 单次引擎调用的最坏墙钟在十几秒量级，之后把错误
 * **原样抛出去**（不吞、不改写 code）。改这个数请同时看上面那段：调大 = 拿「明确失败」换「多试几次」。
 */
const RECOVERY_ROWS_MAX_RETRIES = 2;

/**
 * 恢复行只有 session 语义：引擎传来的 `runId` 在本站就是 transcript key（= sessionId）。
 * 没有 run 作用域的旧端点可退——那张表只有一个键列（迁移 0036），所以旧 portal 回退面
 * （`ctx.sessionId = null`，上面每个 case 都有）**不是**「换个端点」，而是「本站还没给这个 run 建过
 * 恢复行通道」⇒ 当场抛错，让错误里有 session 键，而不是发一个注定 404 的请求。
 */
function assertRecoverySessionKey(ctx, args) {
  if (!ctx.sessionId) {
    throw new Error(`recovery rows require a session transcript key (run=${ctx.runId}, `
      + `worker sent runId=${String(args?.runId)}): transcript_recovery_rows 只有 session 作用域`);
  }
  return assertSessionKey(ctx, args);
}

/**
 * `load` 与 `loadRawRows` **共用**的那一条分页读（issue #501）：按 portal 给的**不透明游标**
 * `<round>:<append_seq>` 循环拉全量（issue #338 的真 keyset；旧 portal 无 session key 时回退
 * run 作用域端点），把各页 records 拼成一个数组返回 `{records}`。
 *
 * 返回的是**折叠前的原始行**：读侧折叠在 `runner/lib/store.js#load`（#351——那是 store 的
 * `load()` 职责，且必须接在**全量拉齐之后**，接在分页端点的页内会在「一轮跨两页」时漏折）。
 * ⇒ 这正是 `loadRawRows` **不需要新端点**的原因：它要的就是这条 HTTP 响应的原生形状。
 *
 * ⚠ 游标原样回传 + `encodeURIComponent`，**绝不 Number()**（`Number('1:1070')` = NaN ⇒ 第二页
 *   从头重读 ⇒ 死循环）；#338 的源码锚点断言在 `portal/test/transcript-keyset-wiring.test.js`
 *   （#501 把循环从 `case 'load'` 抽到这里，那边的锚点同步改指本函数）。
 */
async function fetchAllTranscriptRecords(ctx, args, {
  request, runId = ctx.runId, sessionKey = ctx.sessionId,
} = {}) {
  const records = [];
  let cursor = null;
  let pages = 0;
  let maxRound = null;
  const basePath = sessionKey
    ? `/transcript/${encodeURIComponent(assertSessionKey(ctx, args))}`
    : `/runs/${runId}/transcript`;
  for (;;) {
    const paging = cursor == null ? 'limit=10000' : `limit=10000&cursor=${encodeURIComponent(cursor)}`;
    const qs = sessionKey ? `?${paging}&run_id=${encodeURIComponent(runId)}` : `?${paging}`;
    const r = await withRetry(
      () => request('GET', `${basePath}${qs}`, { claimToken: ctx.claimToken }),
      { what: `load ${sessionKey ? `key=${sessionKey}` : `run=${runId}`}` },
    );
    const page = r.data?.records ?? [];
    pages += 1;
    records.push(...page);
    for (const rec of page) {
      if (Number.isFinite(rec?.round) && (maxRound === null || rec.round > maxRound)) maxRound = rec.round;
    }
    cursor = r.data?.next_cursor ?? null;
    if (cursor == null) break;
  }
  // 纯可观测：分页真的发生过才记一条（不是 run event、不前进 run_events、零新错误码）。
  if (pages > 1) {
    log('warn', 'transcript load paged', {
      key: sessionKey ?? runId, run_id: runId, pages, rows: records.length, max_round: maxRound,
    });
  }
  return { records };
}

async function handleStoreRequest(ctx, method, args, deps = {}, writer = null) {
  const request = deps.request ?? internalRequest;
  // issue #1288（设计 §6）：**每请求的写者身份**（wire 字段名：`sessionId` / `runId` / `claimToken`）。
  // 子的 transcript 走同一条转发，但它的 sessionId / runId / claim_token 全是子自己的。不覆盖就被拒两次：
  // `assertSessionKey` 拿**父**会话比对 worker 传来的 key（不等 ⇒ 抛），而 `?run_id=` 带父 run
  // ⇒ portal 答 400 transcript_key_mismatch。缺省（父自己的 store 调用）逐字等于旧行为。
  // ⚠ 早期版本 worker 下行的是 `sessionKey`，而这里读 `sessionId` ⇒ 覆盖**静默失效**（症状是子写入
  //   必抛键不一致）。现在只用 `sessionId`，但**继续认 `sessionKey`**：旧 worker + 新 agentd 的部署序
  //   里，认不出就等于没有。
  const w = { runId: ctx.runId, sessionId: ctx.sessionId, claimToken: ctx.claimToken };
  if (writer) {
    const { sessionId, sessionKey, ...rest } = writer;
    Object.assign(w, rest);
    const writerKey = sessionId ?? sessionKey;
    if (writerKey !== undefined) w.sessionId = writerKey;
  }
  const runId = w.runId;
  const sessionKey = w.sessionId;
  // session 端点公共 query：writer run（租约 fencing）。
  const writerQs = `?run_id=${encodeURIComponent(runId)}`;
  switch (method) {
    case 'appendRound': {
      if (sessionKey) {
        const key = assertSessionKey(w, args);
        const record = normalizeRoundRecord(key, args?.record);
        const round = record.round;
        const r = await withRetry(
          () => request('PUT', `/transcript/${encodeURIComponent(key)}/rounds/${round}${writerQs}`, { body: record, claimToken: w.claimToken }),
          { what: `appendRound key=${key} round=${round}` },
        );
        return r.data;
      }
      const record = normalizeRoundRecord(runId, args?.record);
      const round = record.round;
      const r = await withRetry(
        () => request('PUT', `/runs/${runId}/transcript/rounds/${round}`, { body: record, claimToken: w.claimToken }),
        { what: `appendRound run=${runId} round=${round}` },
      );
      return r.data;
    }
    case 'load': {
      // 分页循环拉全量已抽给 `fetchAllTranscriptRecords`（issue #501：与 `loadRawRows` 共用同一条读
      // 路径，两边不许各留一份翻页实现）。本层只管把全量行拉齐，**不折叠**（#351：折叠是
      // `runner/lib/store.js#load` 的职责）。
      // ⚠ 第一参传的是**写者身份** `w`，不是 `ctx`：`fetchAllTranscriptRecords` 用它算 session key、
      // `run_id` query 与 `claimToken`，还把 `args.runId` 拿去 `assertSessionKey` 比对（传 ctx ⇒ 子读到
      // 父的账本，且自检还会先抛）。
      return fetchAllTranscriptRecords(w, args, { request });
    }
    // ── issue #501：`loadRawRows` 这一支**必须存在**，不是可选装饰 ──
    // 走到本 switch 的调用者是 **runner 侧的引擎**（`runner/worker.js` 把这份 IPC store 交给 `runToolLoop`），
    // 它调这根探针的位置是 **resume**：恢复中途挂起的 `tool_use` 时要在**落盘行**上找 `partOf` 锚点
    // （`erix-agent/src/loop/resume-manager.js:889-892`；缺这根探针就退回 `load()` 的折叠行 = 修前口径）。
    // 另一处调用者在 **portal 进程内**（预写 `appendUserTurn` 的 MISS 分支，`append-user-turn.js:310-313`，
    // HIT 提前返回不探针），用的是 `portal/src/transcript-store.js` 那份 store，**不经过本文件**。
    // 探针**缺席**只是软降级（resume 退回修前口径 / 预写只带 `ledger_probe_absent`）；
    // 但 `runner/lib/ipc.js` 的 `STORE_METHODS` 白名单与 `runner/lib/store.js` 的探针实现都已就位
    // ⇒ 请求会一路打到本 switch。这里**少了 case 就落到 switch 末尾那条 `default`**
    // ——`throw new Error(`unknown store method: ${method}`)`（现位于 `runner/agentd.js:772`；
    // 工单 #501 记的 `:735` 是抽 helper 之前的行号，会随本文件漂移 ⇒ 认那条抛的**内容**，别认行号）
    // ⇒ 生产里**每次 resume 走到这一步都抛**（不是退回修前口径，而是整次 resume 直接挂掉）——比「探针缺席」更糟。
    // 走 `load` 那条分页读即可：端点回的本就是**未折叠原始行**（折叠只在 `store.js#load` 做），
    // 所以这一支不需要新端点，也不许复制第二份翻页实现（判据 3 条见
    // `runner/test/agentd-store-route.test.js` 的 `#501` 用例族）。
    case 'loadRawRows': {
      // 同 `load`：写者身份必须是 `w`（子读自己的账本）。
      return fetchAllTranscriptRecords(w, args, { request });
    }
    case 'recall': {
      const qs = new URLSearchParams();
      if (args?.fromRound != null) qs.set('from_round', String(args.fromRound));
      if (args?.toRound != null) qs.set('to_round', String(args.toRound));
      qs.set('pattern', String(args?.pattern ?? ''));
      const r = await withRetry(
        () => request('GET', `/runs/${runId}/transcript/recall?${qs.toString()}`, { claimToken: w.claimToken }),
        { what: `recall run=${runId}` },
      );
      return r.data;
    }
    // ⚠ `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四个 case（各两条转发：
    //   session 与 run 作用域）已随 **issue #1347 切片 B** 删除：erix-agent 0.42 起引擎不再调它们
    //   （上游 #1261 阶段 2-d 把 run-state 从契约面移出）⇒ IPC 白名单、portal 的 `/transcript/:key/runstate*`
    //   与 `/runs/:runId/runstate*` 六个端点、`chat_sessions.engine_run_state` / `engine_run_state_status`
    //   两列（迁移 `0077` DROP）同批退役。未知 method 会由下面的 `default` 抛 `unknown store method: …`
    //   （引擎已不会发出这四个 method ⇒ 真抛出来就是回退，该红）。
    //   **保留**：run 生命周期 U2 通道（`run_finished` → `PUT /runs/:id/state`、markRunning / 终态）——
    //   那不是 store 快照，本文件自己发，不经 store method。
    // ⚠ `saveRunSnapshot` / `loadLatestRunSnapshot` 两个 case（各两条转发：session 与 run 作用域）已随
    //   issue #640 删除：erix-agent 0.33.0 起引擎不再调它们 ⇒ agentd 的转发、portal 的四个
    //   `/checkpoint*` 端点与快照表（迁移 `0041`）同批退役。未知 method 会由下面的
    //   `default` 抛 `unknown store method: …`（引擎已不会发出该 method ⇒ 真抛出来就是回退，该红）。
    // ── issue #500：账本恢复行三件套（引擎 0.33.0 可选能力；**只走 session 端点**）──
    // 三个都只有一句转发 + 有限重试（为何有限见 `RECOVERY_ROWS_MAX_RETRIES` 那段）。
    // 返回体**原样透传**（`{added}` / `{rows}` / `{cleared}`）：判据与「非数组 ⇒ 抛」都在
    // `runner/lib/store.js` 那一层，本层不拆包也不兜底（这里改形状 = 两层对形状各有理解）。
    case 'appendRecoveryRow': {
      const key = assertRecoverySessionKey(w, args);
      // 线上传输名与 `appendRound` 一致（`args.record`）：只有一个名字，不写 `?? args.row` 这种
      // 「两个都试试」的兼容——那会让两层对形状的理解各走各的（真出问题时报错指不到人）。
      const row = args?.record ?? null;
      const r = await withRetry(
        () => request('PUT', `/transcript/${encodeURIComponent(key)}/recovery-rows${writerQs}`, { body: row, claimToken: w.claimToken }),
        { what: `appendRecoveryRow key=${key} dedup=${String(row?.dedupKey)}`, maxRetries: RECOVERY_ROWS_MAX_RETRIES },
      );
      return r.data; // {added:true|false}
    }
    case 'listRecoveryRows': {
      const key = assertRecoverySessionKey(w, args);
      const r = await withRetry(
        () => request('GET', `/transcript/${encodeURIComponent(key)}/recovery-rows${writerQs}`, { claimToken: w.claimToken }),
        { what: `listRecoveryRows key=${key}`, maxRetries: RECOVERY_ROWS_MAX_RETRIES },
      );
      // 只留一条观测：resume 读是「引擎到底拿到没拿到证据」的唯一现场，与 loadRunState 那条同口径。
      log('info', 'store listRecoveryRows', {
        session_key: key, rows: Array.isArray(r?.data?.rows) ? r.data.rows.length : null,
      });
      return r.data; // {rows:[…]}；空 = {rows:[]}（**不是** 204/null，本站端点永不返 204）
    }
    case 'clearRecoveryRows': {
      const key = assertRecoverySessionKey(w, args);
      const r = await withRetry(
        () => request('DELETE', `/transcript/${encodeURIComponent(key)}/recovery-rows${writerQs}`, { claimToken: w.claimToken }),
        { what: `clearRecoveryRows key=${key}`, maxRetries: RECOVERY_ROWS_MAX_RETRIES },
      );
      log('info', 'store clearRecoveryRows', { session_key: key, cleared: r?.data?.cleared === true });
      return r.data; // {cleared:true|false}
    }
    // ── issue #1347 切片 A：messages / events 两条**必需**通道（erix-agent 0.42/0.44）──
    // 写者身份与轮通道完全同源（`assertSessionKey` + `writerQs` + `X-Claim-Token`），**只走 session 端点**：
    // 这两张新表只有 transcript key 一列，没有 run 作用域兼容面（同恢复行的处置，别自己编一条旧路）。
    // 返回体**原样透传**（写 `{inserted}` / 读 `{rows}`）：幂等判据、「非数组 ⇒ 抛」与冲突码的解读都在
    // `runner/lib/store.js` 那一层，本层不拆包也不兜底（这里改形状 = 两层对形状各有理解）。
    // 重试沿用 `withRetry` 缺省（无限退避）：这两条是**账本写**，与 `appendRound` 同档，
    // 不是恢复行那种「写不上就换下一种降级」的辅助证据（那才有 `RECOVERY_ROWS_MAX_RETRIES`）。
    case 'appendMessage': {
      const key = assertSessionKey(w, args);
      // 线上传输名与 `appendRecoveryRow` 一致（`args.record`），只有一个名字，不写 `?? args.row`。
      const row = args?.record ?? null;
      const r = await withRetry(
        () => request('PUT', `/transcript/${encodeURIComponent(key)}/messages${writerQs}`, { body: row, claimToken: w.claimToken }),
        { what: `appendMessage key=${key} pos=${String(row?.round)}:${String(row?.seq)}` },
      );
      return r.data; // {inserted:true|false}（幂等命中 = false，不是 2xx 空体）
    }
    case 'loadMessages': {
      const key = assertSessionKey(w, args);
      const r = await withRetry(
        () => request('GET', `/transcript/${encodeURIComponent(key)}/messages${writerQs}`, { claimToken: w.claimToken }),
        { what: `loadMessages key=${key}` },
      );
      log('info', 'store loadMessages', {
        session_key: key, rows: Array.isArray(r?.data?.rows) ? r.data.rows.length : null,
      });
      return r.data; // {rows:[…]}；空 = {rows:[]}（**不是** 204/null，本站端点永不返 204）
    }
    case 'appendEvent': {
      const key = assertSessionKey(w, args);
      const row = args?.record ?? null;
      const r = await withRetry(
        () => request('PUT', `/transcript/${encodeURIComponent(key)}/events${writerQs}`, { body: row, claimToken: w.claimToken }),
        { what: `appendEvent key=${key} event=${String(row?.eventKey)}` },
      );
      return r.data; // {inserted:true|false}
    }
    case 'loadEvents': {
      const key = assertSessionKey(w, args);
      const r = await withRetry(
        () => request('GET', `/transcript/${encodeURIComponent(key)}/events${writerQs}`, { claimToken: w.claimToken }),
        { what: `loadEvents key=${key}` },
      );
      log('info', 'store loadEvents', {
        session_key: key, rows: Array.isArray(r?.data?.rows) ? r.data.rows.length : null,
      });
      return r.data; // {rows:[…]}
    }
    // issue #1347 切片 C（erix-agent 0.44）：折叠事实**独立通道**（session 作用域，同四方法模式）。
    // appendFold 返回**落账整行**（含 store 分配的 `seq`）透传；loadFolds 透传 `{rows}`（空 = 空数组）。
    case 'appendFold': {
      const key = assertSessionKey(w, args);
      const row = args?.record ?? null;
      const r = await withRetry(
        () => request('PUT', `/transcript/${encodeURIComponent(key)}/folds${writerQs}`, { body: row, claimToken: w.claimToken }),
        { what: `appendFold key=${key} fold=${String(row?.foldId)}` },
      );
      return r.data; // 落账整行（含 seq）
    }
    case 'loadFolds': {
      const key = assertSessionKey(w, args);
      const r = await withRetry(
        () => request('GET', `/transcript/${encodeURIComponent(key)}/folds${writerQs}`, { claimToken: w.claimToken }),
        { what: `loadFolds key=${key}` },
      );
      log('info', 'store loadFolds', {
        session_key: key, rows: Array.isArray(r?.data?.rows) ? r.data.rows.length : null,
      });
      return r.data; // {rows:[…]}
    }
    default:
      throw new Error(`unknown store method: ${method}`);
  }
}

// ---------------------------------------------------------------------------
// 事件批量上报（§7.2/§7.6）
// ---------------------------------------------------------------------------
function scheduleFlush(ctx) {
  if (ctx.flushTimer || ctx.dropped) return;
  ctx.flushTimer = setTimeout(() => {
    ctx.flushTimer = null;
    flushEvents(ctx).catch((err) => {
      if (!ctx.dropped) log('warn', 'flush events failed', { run_id: ctx.runId, err: String(err?.message ?? err) });
    });
  }, CFG.batchWindowMs);
}

async function flushEvents(ctx) {
  if (ctx.dropped || ctx.inflight || ctx.events.length === 0) return;
  ctx.inflight = true;
  // F7：按字节切批——单批 ≤ BATCH_BYTES_MAX 且 ≤ BATCH_EVENTS_MAX（评审 F7：原实现只按条数，
  // portal 端 256KiB 拒收 → 整批退回无限重试风暴）。
  const batch = [];
  let batchBytes = 0;
  while (ctx.events.length > 0 && batch.length < BATCH_EVENTS_MAX) {
    const evSize = Buffer.byteLength(JSON.stringify(ctx.events[0]), 'utf8');
    // F7：单事件超批上限 → 丢弃 + 告警，不毒化整个队列（portal 400 非可重试 → 原实现会无限重试风暴）。
    if (evSize > BATCH_BYTES_MAX) {
      const ev = ctx.events.shift();
      ctx.eventBytes = Math.max(0, ctx.eventBytes - evSize);
      log('warn', 'event exceeds batch byte limit, dropped', {
        run_id: ctx.runId, bytes: evSize, limit: BATCH_BYTES_MAX, type: ev?.type });
      continue;
    }
    if (batch.length > 0 && batchBytes + evSize > BATCH_BYTES_MAX) break;
    const ev = ctx.events.shift();
    batch.push(ev);
    batchBytes += evSize;
  }
  const body = {
    batch_id: `${ctx.runId}:b${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`,
    events: batch,
  };
  try {
    const r = await internalRequest('POST', `/runs/${ctx.runId}/events`, { body, claimToken: ctx.claimToken });
    log('debug', 'events stored', { run_id: ctx.runId, stored: r.data?.stored, count: batch.length });
  } catch (err) {
    // 不可重试的 409 lease_lost/run_terminal → 丢弃该 run 缓冲（§4.5/§6.5）。
    if (err instanceof InternalError && !err.retryable && err.status === 409) {
      ctx.dropped = true;
      // #1314 Y1：lease_lost 才补 dropReason（与 finishRun/onWorkerFinished 的跳过+重试判据一致）；
      //   run_terminal 不冒充租约易主 ⇒ 不设（终态已由别处收敛，dropReason 保持原样）。
      if (err.code === 'lease_lost') ctx.dropReason ??= 'lease_lost';
      log('warn', 'events dropped (409)', { run_id: ctx.runId, code: err.code });
      ctx.events.length = 0;
      ctx.eventBytes = 0;
    } else {
      // 可重试：放回队首，退避重试。
      ctx.events.unshift(...batch);
      if (err instanceof InternalError && err.retryable) {
        await sleep(backoffFor(0));
      }
    }
  } finally {
    ctx.inflight = false;
    if (ctx.events.length > 0) scheduleFlush(ctx);
  }
}

function enqueueEvent(ctx, ev) {
  if (ctx.dropped) return;
  ctx.events.push(ev);
  // F7：待发事件总量设上限（env ERIX_MAX_PENDING_EVENTS，默认 20000），防止队列无界增长。
  if (ctx.events.length > CFG.maxPendingEvents) {
    const ev2 = ctx.events.shift();
    ctx.eventBytes = Math.max(0, ctx.eventBytes - Buffer.byteLength(JSON.stringify(ev2), 'utf8'));
    log('warn', 'pending event queue overflow, oldest dropped', { run_id: ctx.runId, pending: ctx.events.length });
  }
  ctx.eventBytes += Buffer.byteLength(JSON.stringify(ev), 'utf8');
  if (ctx.eventBytes >= CFG.batchBytes || ctx.events.length >= BATCH_EVENTS_MAX) {
    if (ctx.flushTimer) { clearTimeout(ctx.flushTimer); ctx.flushTimer = null; }
    flushEvents(ctx).catch(() => {});
  } else {
    scheduleFlush(ctx);
  }
}

/** 终态 barrier（§7.6）：排空事件批 → PUT 终态。 */
async function drainEvents(ctx) {
  if (ctx.flushTimer) { clearTimeout(ctx.flushTimer); ctx.flushTimer = null; }
  for (let i = 0; i < 200 && ctx.events.length > 0; i++) {
    await flushEvents(ctx);
    if (ctx.dropped) break;
    if (ctx.events.length === 0) break;
  }
  // 若仍有余量且未被丢弃 → 最后一搏（切多批）。
  while (ctx.events.length > 0 && !ctx.dropped) {
    await flushEvents(ctx);
    if (ctx.events.length === 0) break;
    await sleep(backoffFor(0));
  }
}

// ---------------------------------------------------------------------------
// 终态收敛（U2，§7.6）
// ---------------------------------------------------------------------------
// item P1d（issue #1301 复核）：子 run 终态 U2 的重试上限。portal 持续不可达时子不能永久占子槽
// （父早已在 RUN_FINISHED 时拿到回包）；指数退避到上限后放弃，靠 portal reaper 兜底收敛终态。父 run 口径不变。
const SUBAGENT_U2_MAX_RETRIES = 5;

async function finishRun(ctx, payload) {
  // M1：终态上报必须 transient 重试（网络闪断/5xx 时丢终态 → run 卡 running 只能靠 reaper 收敛）。
  // item P1d / #1314 Y3：子 ctx 有界；父 ctx 按 dropReason 分档（停止类有界 5、其它非 dropped 无限）——见下方三档。
  const isSub = ctx.sessionKind === 'subagent';
  // #1314 Y3：重试预算按 dropReason 分三档——
  //   ① 子：非租约已失就允许有界重试（maxRetries=5）；
  //   ② 父且是停止类（stop_request/stop_heartbeat）：停止不夺租约（token 仍在我方），真实 payload 遇 5xx
  //      不能只试一次丢给 reaper ⇒ 同样有界重试 5 次；
  //   ③ 其它 dropped（lease_lost/revoked）：U2 必 409/401 ⇒ 不重试；非 dropped 的父正常终态维持无限重试。
  const isStop = ctx.dropReason === 'stop_request' || ctx.dropReason === 'stop_heartbeat';
  let maxRetries;
  let retryable;
  if (isSub) {
    maxRetries = SUBAGENT_U2_MAX_RETRIES;
    retryable = () => ctx.dropReason !== 'lease_lost' && ctx.dropReason !== 'revoked';
  } else if (isStop) {
    maxRetries = SUBAGENT_U2_MAX_RETRIES;
    retryable = () => true;
  } else {
    maxRetries = Infinity;
    retryable = () => !ctx.dropped;
  }
  const r = await withRetry(
    () => internalRequest('PUT', `/runs/${ctx.runId}/state`, {
      body: payload,
      claimToken: ctx.claimToken,
    }),
    { what: `finishRun run=${ctx.runId}`, retryable, maxRetries },
  );
  return r.data;
}

/**
 * revoke 统一入口（issue #22 评审 F2）：置位 + abort 全部在跑 run。
 * 三个信号源（SSE revoke / claim 401 token_revoked / heartbeat 401 token_revoked）必须同径，
 * 否则某个循环先行退出时会遗留 detached worker 与未清理的 runs（评审实测：心跳 401 原实现无 abort）。
 * 补报语义：abort 后 onWorkerExit 对 stop_* 补报 U2；revoked 场景不补报——token 已吊销，U2 必 401，
 * 终态由 portal 侧收敛（active runs 收敛属 issue #22 F6 follow-up）。
 */
function beginRevoke(reason) {
  state.revokeReason = reason;
  log('warn', 'revoke begin', { reason, active_runs: state.runs.size });
  for (const ctx of state.runs.values()) {
    abortRun(ctx, 'revoked');
  }
}

/**
 * #1314 B5：子行已在 portal 建好（有子 runId + 子 claim_token）但 agentd 未能起子 ⇒ 用**子 token**
 * 就地把它标 failed，别留 running 到 reaper。**有界（一次尝试，不重试）**，失败只 warn；
 * lease_lost/run_terminal/token_revoked 幂等跳过（终态已由别处收敛 / 租约已易主 / token 已吐）。
 */
async function failChildRowBestEffort(o, code, message, deps = {}) {
  const request = deps.request ?? internalRequest;
  const runId = o?.runId ?? o?.run_id ?? o?.run?.id;
  const claimToken = o?.claimToken ?? o?.claim_token;
  if (!runId || typeof claimToken !== 'string' || claimToken === '') return;
  try {
    await request('PUT', `/runs/${runId}/state`, {
      body: {
        state: 'failed',
        termination: { reason: 'failed' },
        usage: { input_tokens: 0, output_tokens: 0 },
        rounds: 0,
        final_text: '',
        error: { code, message, retryable: false },
      },
      claimToken,
    });
  } catch (err) {
    if (err instanceof InternalError && (err.code === 'lease_lost' || err.code === 'run_terminal' || err.code === 'token_revoked')) {
      log('info', 'child row terminal skipped', { run_id: runId, code: err.code });
    } else {
      log('warn', 'child row terminal failed', { run_id: runId, code: err?.code, msg: String(err?.message ?? err) });
    }
  }
}

/** #1314 Z2：停止类 dropReason（stop_request/stop_heartbeat）——子行要写「aborted 形状」，
 *  与「子已启动后被 stop」的既有路径（onWorkerExit 的 subagent !finishing 分支 → finished/aborted）口径一致。*/
function isStopLikeReason(r) {
  return r === 'stop_request' || r === 'stop_heartbeat';
}

/** #1314 Z2：以**aborted 形状**（finished/aborted、零用量、**不带 error**）终结 portal 子行——
 *  用于 X2（父在 PUT running 窗口被 stop）等「子还没跑起来就被停」的情形，与真被 stop 的子同口径。
 *  （parent_gone / child_timeout / 其它启动失败仍走 `failChildRowBestEffort` 的 failed + error。）
 *  与 failChildRowBestEffort 同：子行用子**自己**的 token，409 lease_lost/run_terminal/token_revoked 幂吞掉。*/
async function finishChildRowAbortedBestEffort(o, deps = {}) {
  const request = deps.request ?? internalRequest;
  const runId = o?.runId ?? o?.run_id ?? o?.run?.id;
  const claimToken = o?.claimToken ?? o?.claim_token;
  if (!runId || typeof claimToken !== 'string' || claimToken === '') return;
  try {
    await request('PUT', `/runs/${runId}/state`, {
      body: {
        state: 'finished',
        termination: { reason: 'aborted' },
        usage: { input_tokens: 0, output_tokens: 0 },
        rounds: 0,
        final_text: '',
      },
      claimToken,
    });
  } catch (err) {
    if (err instanceof InternalError && (err.code === 'lease_lost' || err.code === 'run_terminal' || err.code === 'token_revoked')) {
      log('info', 'child row terminal skipped', { run_id: runId, code: err.code });
    } else {
      log('warn', 'child row terminal failed', { run_id: runId, code: err?.code, msg: String(err?.message ?? err) });
    }
  }
}

/** #1314 Y2：把**不阻塞回包/预留释放**的终态写收进 state.pendingReports（退出前由 drainPendingReports 排空），
 *  这样 `failChildRowBestEffort` 的 PUT 再慢也不会拖住父回包或占住 reservedSubagents。promise 永不 reject（内部已兑）。*/
function trackTerminal(promise) {
  const p = Promise.resolve(promise)
    .catch(() => {})
    .finally(() => { state.pendingReports.delete(p); });
  state.pendingReports.add(p);
  return p;
}

/**
 * 方案②（issue #25 第 4 项）：abort 后 worker 被 SIGKILL/未回 U2 消息时的显式终态补报。
 * 语义与 reaper A2 对齐：cancelling → runs finished + termination aborted（用户停止）。
 * best-effort：重试预算同 finishRun（#1314 Y3）——停止类有界 5 次重试、lease_lost/revoked 不重试；409 run_terminal（已收敛）/lease_lost（fencing）
 * 幂等吞掉；上报失败仍有 90s reaper 兑底（双保险，不丢终态）。
 */
async function reportTerminalAfterDrop(ctx) {
  try {
    // #1314 Y3：本函数只在**没收到 RUN_FINISHED**（!finishing）时由 onWorkerExit 调用 ⇒ 真实终态载荷
    // 无从取得，按「abort ⇒ aborted/零用量」补报（真实 usage 的情形走 onWorkerFinished 自己的 finishRun，
    // 不再有 lastRunFinishedMsg 复用分支——那在生产里是死代码）。
    await finishRun(ctx, {
      state: 'finished',
      termination: { reason: 'aborted' },
      usage: { input_tokens: 0, output_tokens: 0 },
      rounds: 0,
      final_text: '',
    });
    log('info', 'terminal reported after abort', { run_id: ctx.runId, drop_reason: ctx.dropReason });
  } catch (err) {
    if (err instanceof InternalError && (err.code === 'run_terminal' || err.code === 'lease_lost')) {
      log('info', 'terminal report skipped after abort', { run_id: ctx.runId, code: err.code });
    } else {
      log('warn', 'terminal report failed after abort', { run_id: ctx.runId, msg: String(err?.message ?? err) });
    }
  }
}

// ---------------------------------------------------------------------------
// abort（§6.4/§6.5）：SIGTERM worker，标记丢弃
// ---------------------------------------------------------------------------
// M2：杀整个进程组（worker 以 detached fork 创建，负 pid = 组）；回退单 pid。
// issue #288：`kill` 可注入（watchdog 单测要「先杀 -workerPid、再杀登记的每个 -pgid」的**真实顺序**，
// 只靠真进程做不到确定性观测）；缺省仍是 `process.kill`，既有调用点（drain / abort / cleanup）行为不变。
const defaultProcessKill = (pid, sig) => { process.kill(pid, sig); };

function killProcessGroup(pid, sig, kill = defaultProcessKill) {
  try { kill(-pid, sig); return; } catch {}
  try { kill(pid, sig); } catch {}
}

/**
 * issue #288（缺陷 D）：补杀本 attempt 内 worker 报上来的**全部 shell 子进程组**。
 *
 * 为什么需要：`runner/lib/shell-tools.js:138` 用 `spawn(..., {detached:true})`，子命令因此
 * **自成一个进程组**，不是 worker 组的成员 ⇒ `killProcessGroup(workerPid)` 杀不到它。
 * dev 真机（run `e480a06f…`）：第一次 watchdog kill 后同时存在 attempt 1 的孤儿 `bash -c sleep 360`
 * （etime 05:46）与 attempt 2 新起的（etime 00:18）；`sleep` 自己会退出所以相安无事，
 * **常驻服务命令会跨 attempt 无限累加**。
 *
 * 为什么不能放在 worker 侧 `process.on('exit')`：watchdog 用的是 **SIGKILL**，worker 没机会跑任何
 * handler（该前提由 `runner/test/shell-liveness.test.js` 的真进程用例钉住）。
 *
 * @param {{runId:string, shellPgids?:Set<number>}} ctx
 * @param {{kill?:(pid:number,sig:string)=>void, log?:(level:string,msg:string,extra?:object)=>void}} [deps]
 * @returns {number[]} 实际发了信号的 pgid 列表（已清空登记集，重复调用为空）
 */
function killShellChildGroups(ctx, { kill = defaultProcessKill, logImpl = log } = {}) {
  const pgids = [...(ctx.shellPgids ?? [])];
  if (pgids.length === 0) return [];
  // 先清空再杀：同一次终止会在多条路径上过（watchdog kill → onWorkerExit → cleanupRun），
  // 登记集只能被消费一次；杀不掉的（ESRCH=自然退出）也不需要重试。
  ctx.shellPgids = new Set();
  const killed = [];
  for (const pgid of pgids) {
    try {
      kill(-pgid, 'SIGKILL');
      killed.push(pgid);
    } catch (err) {
      // ESRCH = 组已自然退出（竞态，正常）；其它失败也不能阻断终止流程，但要留痕。
      logImpl('warn', 'shell child group kill failed (ignored)', {
        run_id: ctx.runId, pgid, code: err?.code ?? null, msg: String(err?.message ?? err),
      });
    }
  }
  if (killed.length > 0) {
    logImpl('warn', 'orphan shell child groups killed', { run_id: ctx.runId, pgids: killed, count: killed.length });
  }
  return killed;
}

/**
 * `shell_liveness` 消息的宿主侧账本（issue #288 缺陷 A + D）。**不是**事件通道：绝不进
 * `enqueueEvent`（⇒ 不产生 U3/run_events 行，模型与前端都看不见它），只刷活动戳 + 记 pgid。
 * @param {object} ctx RunCtx
 * @param {{phase?:string, pgid?:number, command?:string}} msg
 * @param {{now?:()=>number, log?:(level:string,msg:string,extra?:object)=>void}} [deps]
 * @returns {'spawn'|'exit'|'heartbeat'|'ignored'} 记账结果（`ignored` = 字段不合法，已丢）
 */
function applyShellLiveness(ctx, msg, { now = Date.now, logImpl = log } = {}) {
  const phase = msg?.phase;
  if (phase !== 'spawn' && phase !== 'exit' && phase !== 'heartbeat') return 'ignored';
  // 保活的承重动作就是这一行：心跳到达 ⇒ watchdog 的静默计时归零。
  ctx.lastIpcAt = now();
  if (phase === 'heartbeat') {
    logImpl('debug', 'shell liveness heartbeat', { run_id: ctx.runId, pgid: msg.pgid ?? null, silent_ms: 0 });
    return 'heartbeat';
  }
  const pgid = Number(msg.pgid);
  if (!Number.isInteger(pgid) || pgid <= 0) {
    logImpl('warn', 'shell liveness without usable pgid', { run_id: ctx.runId, phase, pgid: msg.pgid ?? null });
    return 'ignored';
  }
  if (!ctx.shellPgids) ctx.shellPgids = new Set();
  if (phase === 'spawn') ctx.shellPgids.add(pgid);
  else ctx.shellPgids.delete(pgid);
  logImpl('debug', 'shell child group registered', {
    run_id: ctx.runId, phase, pgid, pending: ctx.shellPgids.size, command: typeof msg.command === 'string' ? msg.command.slice(0, 120) : undefined,
  });
  return phase;
}

/**
 * 两类 detached 子进程组的一次性补杀（§6.8）。**所有终止路径统一走这里**，新增路径时
 * 只需记得一个函数名——漏一条就是「跨 attempt 无限累加的常驻服务」（#288 的真机形状）。
 * 切片 3（MCP 平台）：MCP 侧已无 stdio 子进程（连接与凭据都在平台侧），这里只剩 shell 一本账。
 */
function killChildGroups(ctx, deps = {}) {
  const shell = killShellChildGroups(ctx, deps);
  return { shell };
}

/**
 * 代 worker 取 MCP 服务器目录（切片 3 §5）：worker 不持 per-container token（`buildWorkerEnv`
 * 删掉了 `ERIX_STATION_TOKEN`），只能由 agentd 用**自己的** token 调
 * `GET /api/internal/mcp/servers`。响应 `{servers:[{id, mark, name, description, tools:[...]}]}`
 * （只含已授权 + 启用 + 闸通过，**不含 URL、不含凭据值**）。
 * ⚠ 失败 ⇒ `{ok:false}` 回给 worker（worker 降级为「本次 run 无 MCP」），**绝不把 run 打死**。
 */
async function mcpCatalogResponse(ctx, msg, { request = internalRequest, logImpl = log } = {}) {
  let out;
  try {
    const { data } = await request('GET', '/mcp/servers', { retries: 0 });
    out = {
      req_id: msg.req_id,
      ok: true,
      servers: Array.isArray(data?.servers) ? data.servers : [],
    };
    logImpl('info', 'mcp catalog proxied for run', {
      run_id: ctx.runId, servers: out.servers.length,
    });
  } catch (err) {
    out = {
      req_id: msg.req_id, ok: false, servers: [],
      error: `${err?.code ?? 'internal'}:${String(err?.message ?? err)}`,
    };
    // 401 的两种语义要分开（与本站其它内部调用同径）：run 的 claim 被抢 ≠ token 被吊。
    if (err?.code === 'lease_lost') { ctx.dropped = true; ctx.dropReason ??= 'lease_lost'; } // #1314 Y1
    logImpl('warn', 'mcp catalog proxy failed, run continues without mcp', {
      run_id: ctx.runId, code: err?.code ?? null, msg: String(err?.message ?? err),
    });
  }
  sendIpc(ctx.worker, { type: MSG.MCP_CATALOG_RESPONSE, ...out });
  return out;
}

/**
 * 代 worker 跑一次平台 MCP 工具调用（切片 3 §5）：`POST /api/internal/mcp/call`，
 * body **只带 mark / tool / args**——身份由 per-container token ⇒ FDE ⇒ 用户 ⇒ 角色决定，
 * body 从不提供身份；授权判据由平台侧**再查一遍**（禁用服务器/撤权在下次调用即生效）。
 * 回包 `{ok:true, result}` 或 `{ok:false, error:{code,message}}`；`lease_lost` 置 `ctx.dropped=true`；
 * **失败只记日志、不抛**（任何异常都在本函数内内化成 `ok:false`）。
 * 脱敏：`args` 只往平台递、不回写日志；日志行只记 mark/tool/code，不记参数体与结果正文。
 */
async function mcpPlatformCallResponse(ctx, msg, { request = internalRequest, logImpl = log } = {}) {
  const mark = typeof msg.mark === 'string' ? msg.mark : '';
  const tool = typeof msg.tool === 'string' ? msg.tool : '';
  const args = msg.args && typeof msg.args === 'object' && !Array.isArray(msg.args) ? msg.args : {};
  let out;
  try {
    const { data } = await request('POST', '/mcp/call', { body: { mark, tool, args }, retries: 0 });
    if (data && data.ok === true) {
      out = { req_id: msg.req_id, ok: true, result: data.result ?? { content: [] } };
    } else {
      out = {
        req_id: msg.req_id,
        ok: false,
        error: {
          code: data?.error?.code ?? 'mcp_bad_response',
          message: data?.error?.message ?? 'mcp platform call failed',
        },
      };
    }
    logImpl('info', 'mcp platform call proxied for run', {
      run_id: ctx.runId, mark, tool, ok: out.ok,
    });
  } catch (err) {
    // lease_lost（claim 被抢）与目录代取一致：置 dropped；其余失败只降级这一次调用。
    // （判据按 `err.code`：注入的假 request 也能走到这里，口径与 InternalError 一致。）
    if (err?.code === 'lease_lost') { ctx.dropped = true; ctx.dropReason ??= 'lease_lost'; } // #1314 Y1
    // 403 拒绝的响应体是 `{ok:false,error:{code,reason}}`，`internalRequest` 把整段文本当 message 抛出来
    // ⇒ 压成一行并截短（模型读的是这行：要能看出「被拒 + 理由」，不能是 2KB 的 JSON 串）。
    const rawMsg = String(err?.message ?? err).replace(/\s+/g, ' ').trim();
    out = {
      req_id: msg.req_id,
      ok: false,
      error: { code: err?.code ?? 'internal', message: rawMsg.slice(0, 300) },
    };
    logImpl('warn', 'mcp platform call proxy failed', {
      run_id: ctx.runId, mark, tool, code: err?.code ?? null,
    });
  }
  sendIpc(ctx.worker, { type: MSG.MCP_PLATFORM_CALL_RESPONSE, ...out });
  return out;
}

/**
 * 代 worker 跑一次**端口 claim runner 工具**调用（application-shelf 切片 8，§10.1/§11）。
 * worker 不持 per-container token ⇒ 只递 `{tool, args}`，由 agentd 按工具名分派到 portal internal 端点：
 *   · `port.list`   → `GET  /port-claims`
 *   · `port.claim`  → `POST /port-claims`（body `{application_id, port, launch_command}`）
 *   · `port.revoke` → `POST /port-claims/revoke`（body `{claim_id, reason}`）
 * 身份 = 容器令牌属主（portal 侧 `authenticateContainer`），**body 从不提供身份**；「能动谁」在 portal
 * 模块内 fail-closed。回包 `{ok:true, data}` 或 `{ok:false, error:{code,message}}`；`lease_lost` 置
 * `ctx.dropped`；**失败只记日志、不抛**（内化成 `ok:false`）。`retries: 0`（claim 有副作用，不重试）。
 */
async function portToolsCallResponse(ctx, msg, { request = internalRequest, logImpl = log } = {}) {
  const tool = typeof msg.tool === 'string' ? msg.tool : '';
  const args = msg.args && typeof msg.args === 'object' && !Array.isArray(msg.args) ? msg.args : {};
  let out;
  try {
    if (tool === 'port.list') {
      const { data } = await request('GET', '/port-claims', { retries: 0 });
      out = { req_id: msg.req_id, ok: true, data };
    } else if (tool === 'port.claim') {
      const { data } = await request('POST', '/port-claims', {
        body: { application_id: args.application_id, port: args.port, launch_command: args.launch_command },
        retries: 0,
      });
      out = { req_id: msg.req_id, ok: true, data };
    } else if (tool === 'port.revoke') {
      const { data } = await request('POST', '/port-claims/revoke', {
        body: { claim_id: args.claim_id, reason: args.reason ?? null },
        retries: 0,
      });
      out = { req_id: msg.req_id, ok: true, data };
    } else {
      out = { req_id: msg.req_id, ok: false, error: { code: 'port_tool_unknown', message: `未知端口工具：${tool || '(空)'}` } };
    }
    logImpl('info', 'port tools call proxied for run', {
      run_id: ctx.runId, tool, ok: out.ok, error_code: out.error?.code ?? null,
    });
  } catch (err) {
    if (err?.code === 'lease_lost') { ctx.dropped = true; ctx.dropReason ??= 'lease_lost'; }
    const rawMsg = String(err?.message ?? err).replace(/\s+/g, ' ').trim();
    out = {
      req_id: msg.req_id,
      ok: false,
      error: { code: err?.code ?? 'internal', message: rawMsg.slice(0, 300) },
    };
    logImpl('warn', 'port tools call proxy failed', {
      run_id: ctx.runId, tool, code: err?.code ?? null,
    });
  }
  sendIpc(ctx.worker, { type: MSG.PORT_TOOLS_CALL_RESPONSE, ...out });
  return out;
}

/**
 * F6 watchdog 单轮巡检（从 heartbeatLoop 里抽出：「谁被杀、按什么顺序杀」必须可被单测确定性驱动）。
 * 行为与抽出前逐字一致：跳过无 worker / 正在收尾的 ctx → 刷 run 数据目录活动戳 → 静默超阈值则
 * **先 SIGKILL worker 组，再补杀登记的 shell 子进程组**（issue #288 缺陷 D 的顺序红线）。
 * @returns {Array<{run_id:string, silent_ms:number}>} 本轮判死的 run
 */
function sweepWatchdog({
  runs = state.runs.values(),
  now = Date.now(),
  watchdogMs = CFG.watchdogMs,
  kill = defaultProcessKill,
  refreshActivity = (ctx) => touchRunDataDir(CFG.home, ctx.runId),
  logImpl = log,
} = {}) {
  const killedRuns = [];
  for (const ctx of runs) {
    if (!ctx.worker || ctx.finishing) continue;
    // issue #1301 item 3：父等**活着的**前台子 run 时零 IPC 是合法的（子在自己进程里跑）——只要父还有
    // 活着的前台子就刷新 lastIpcAt、本轮不杀父；子自己有自己的 deadline/watchdog，卡住的子会自行到点。
    if (ctx.foregroundChildren && ctx.foregroundChildren.size > 0) { ctx.lastIpcAt = now; continue; }
    try {
      refreshActivity(ctx);
    } catch (err) {
      logImpl('warn', 'run data activity refresh failed', { run_id: ctx.runId, err: String(err?.message ?? err) });
    }
    const silentMs = now - ctx.lastIpcAt;
    if (silentMs > watchdogMs) {
      logImpl('warn', 'watchdog: worker silent, killing', {
        run_id: ctx.runId, silent_ms: silentMs, threshold_ms: watchdogMs });
      // issue #288（缺陷 B）：记下「怎么死的」，供随后真正发生在 `onWorkerExit` 里的 release 上报
      // （watchdog 只负责杀，release 在 worker 退出之后，两者不同帧）。
      ctx.killReport = { killed_by: 'watchdog', silent_ms: silentMs };
      if (ctx.workerPid) killProcessGroup(ctx.workerPid, 'SIGKILL', kill);
      // 顺序：worker 组先走，否则 shell 子进程还能被活着的 worker 自己收一轮。
      killChildGroups(ctx, { kill, logImpl });
      killedRuns.push({ run_id: ctx.runId, silent_ms: silentMs });
    }
  }
  return killedRuns;
}

/**
 * issue #288 启动不变式：`watchdogMs < shell 超时上限` 时打一条 **warn**，点名本容器对
 * 「shell 执行期心跳保活」的依赖（心跳通道失效时仍会误杀）并打印两个数值。
 * ⚠ **故意不自动抬高 watchdogMs**：抬高会同时拖长「worker 真死」的发现时间（F6 watchdog 的存在理由），
 * 拿一个洞换另一个洞。默认形态（300s / 600s）就落在这条 warn 上——那是设计内的常态，不是故障。
 * @returns {boolean} 是否打了 warn
 */
function warnIfWatchdogBelowShellMax({
  watchdogMs = CFG.watchdogMs,
  shellMaxTimeoutMs = resolveShellMaxTimeoutMs(),
  logImpl = log,
} = {}) {
  if (watchdogMs >= shellMaxTimeoutMs) return false;
  logImpl('warn', 'watchdog threshold below shell max timeout: shell liveness heartbeat is the only guard', {
    watchdog_ms: watchdogMs,
    shell_max_timeout_ms: shellMaxTimeoutMs,
    hint: '长命令（shell 工具 timeout_ms 可到 shell_max_timeout_ms）执行期零引擎 IPC，'
      + '不误杀全靠 worker 侧 shell 心跳保活（runner/lib/shell-tools.js → agentd `shell_liveness`）；'
      + '心跳通道失效（worker 被 SIGSTOP / IPC 通道死）时仍会误杀并 requeue。'
      + '要么抬 ERIX_AGENTD_WATCHDOG_MS ≥ ERIX_SHELL_MAX_TIMEOUT_MS（代价：worker 真死发现得更慢），'
      + '要么降 ERIX_SHELL_MAX_TIMEOUT_MS。',
  });
  return true;
}

// item 4/11（issue #1301 复核）：级联停父的前台子。父被 stop / lease-lost / revoke（都经 abortRun）或
// 父 worker 崩溃/被杀（经 onWorkerExit）时，父的前台子 worker 必须一起停，否则成孤儿一路跑到自己的
// deadline，违背「父等子时点停止：父 aborted、子终态、无残留进程」验收。
// 幂等：abortRun 的 `if (ctx.abortSignaled) return`（W1）保证重复调用 no-op；子没有 foregroundChildren ⇒ 递归天然一层终止。
function cascadeAbortForegroundChildren(ctx, reason) {
  if (!ctx.foregroundChildren || ctx.foregroundChildren.size === 0) return;
  for (const childRunId of [...ctx.foregroundChildren]) {
    const childCtx = state.runs.get(childRunId);
    if (!childCtx) continue;
    // issue #1303 T9：脱离式后台子**不随父退出而停**（这正是 detached 的全部要点：子比父活得久）。
    // 它的取消只能走 `cancelChild` → SUBAGENT_CANCEL（父显式发起）；父自然退出 / 被 stop 都不级联到它。
    if (childCtx.detachedBackground) continue;
    abortRun(childCtx, reason);
  }
}

function abortRun(ctx, reason) {
  // #1314 W1：「已裁决丢弃（dropped）」与「中止副作用已执行」拆成两个幂等位——MCP/STORE_REQUEST/events 409
  //   等 lease-lost 路径只置 dropped=true 不调 abortRun；若它们先于 ticket 的 lease_lost，旧版
  //   `if (ctx.dropped) return` 会把本次 abortRun 吞成 no-op（不发 ABORT、不杀 worker、不级联停子）。
  //   改用 abortSignaled 幂等：重复调仍只执行一次副作用；先 dropped 后 abortRun 现在也会真中止 worker。
  if (ctx.abortSignaled) return;
  ctx.abortSignaled = true;
  if (!ctx.dropped) { ctx.dropped = true; ctx.dropReason = reason; } // 方案②（issue #25）：onWorkerExit 按原因决定是否补报终态
  else if (ctx.dropReason == null) { ctx.dropReason = reason; } // 已被别处置 dropped 但未写原因：补上
  if (ctx.worker && ctx.worker.connected) {
    sendIpc(ctx.worker, { type: MSG.ABORT, run_id: ctx.runId, reason });
    // 5s 宽限后 SIGKILL（§2.4）；M2：按进程组杀，防孑遗子进程
    const pid = ctx.workerPid;
    setTimeout(() => {
      // 审计 #36-4：只在「仍是同一个在跑的 worker」时强杀——5s 后 pid 可能已被 OS 回收复用给无关进程。
      // 退出时 onWorkerExit 置 ctx.workerPid = null，cleanupRun 使 ctx 离开 state.runs → 两个条件都不成立。
      if (pid && ctx.workerPid === pid && state.runs.get(ctx.runId) === ctx) {
        killProcessGroup(pid, 'SIGKILL');
        // issue #288 缺陷 D：worker 组里没有 shell 子命令（detached 自成一族），跟着补一刀。
        killChildGroups(ctx);
      }
    }, 5000);
  } else {
    // 无 IPC 通道（worker 已退出或从未连上）：没有宽限可等，登记过的 shell 组当场就成孤儿。
    killChildGroups(ctx);
  }
  // item 4/11（issue #1301 复核）：级联停仍在跑的前台子（父被 stop/lease-lost/revoke 时一起停；
  // 幂等靠 abortRun 的 abortSignaled 守卫（W1），子无 foregroundChildren 故递归一层即止；子随后自己回父/清场）。
  cascadeAbortForegroundChildren(ctx, reason);
  log('info', 'abort run', { run_id: ctx.runId, reason });
}

// ---------------------------------------------------------------------------
// worker 生命周期（§5/§6）
// ---------------------------------------------------------------------------
/**
 * per-run 旋钮：从 ticket 的 `run` 里挑出「本 run 专属」的两个字段，供 `runStart` 字面量展开。
 *
 * issue #693：这两个字段曾经**根本不在 `runStart` 里**，导致 `buildWorkerEnv` 读到的永远是
 * `undefined` ⇒ #627 ③（per-run 轮数）与 #662（只读审查）在真机上从未生效，而且完全静默。
 *
 * 为什么抽成函数：`runStart` 那个字面量在一个巨型函数里，没法直接测；抽出来之后
 * 用例可以走「ticket 形状 → childEnv」的整条，并用源码级守卫钉住「字面量真的展开了它」。
 *
 * ⚠ `max_rounds` 用 `!= null`（`null` 才是「没给」；`0`/负数由 worker 的 `parseMaxRounds` 兜）；
 *   `review_only` 严格 `=== true`（区分「没声明」与「声明关」，与 `buildWorkerEnv` 同一口径）。
 */
export function perRunKnobs(run) {
  const out = {};
  if (run?.max_rounds != null) out.max_rounds = run.max_rounds;
  if (run?.review_only === true) out.review_only = true;
  // issue #1031：账号语言。白名单严格收（与 `buildWorkerEnv` 同一口径）——这里漏一个字段，
  // 整条 `run_state → ticket → runStart → childEnv` 就在最后一米静默断开（#627/#662 的真机事故）。
  if (run?.locale === 'zh-CN' || run?.locale === 'en') out.locale = run.locale;
  return out;
}

/**
 * 切片 3（MCP 平台 §4）：RUN_START 的**当前用户角色**字段（来自 claim ticket 的
 * `run.role_name` / `run.role_description`）。
 * 与 `perRunKnobs` 同一手法抽出：字面量在巨型函数里没法直接测，抽出来才能单测 + 用源码锁钉住
 * 「字面量真的展开了它」。
 * 非空字符串才带（缺字段 / 旧 portal / 空角色 ⇒ 整个键不出现）——worker 那边视为空 ⇒
 * system prompt 逐字节不变（prompt 缓存前缀不许漂）。
 */
export function buildRoleStartFields(run) {
  const out = {};
  if (typeof run?.role_name === 'string' && run.role_name !== '') out.role_name = run.role_name;
  if (typeof run?.role_description === 'string' && run.role_description !== '') {
    out.role_description = run.role_description;
  }
  return out;
}

function buildWorkerEnv(runStart, baseEnv = process.env) {
  const childEnv = { ...baseEnv };
  // §11：worker 无凭据——剔除 token；HOME 指向 erix（工作区属主）。
  delete childEnv.ERIX_STATION_TOKEN;
  // issue #1031 评审返修：**先剔掉**再从本次 run 设。`{ ...baseEnv }` 会把 agentd 自己的
  // 环境原样带给子进程；若容器级 env 里有人写了 `RUN_LOCALE`（compose 全容器注入、或运维
  // 手工 `docker exec -e`），那么本次 run 的账号没设语言时会**继承**上一层的值，于是
  // 「没声明 ⇒ 不注入账号语言指令」变成「没声明 ⇒ 被别人的设定强制」。区分「没声明」与「声明了」：
  // 不声明就一个字都不能留。
  delete childEnv.RUN_LOCALE;
  childEnv.HOME = CFG.home;
  childEnv.FDE_CONTAINER_USER = CFG.homeUser;
  const identity = runStart?.git_identity;
  if (typeof identity?.name === 'string' && typeof identity.email === 'string') {
    childEnv.GIT_AUTHOR_NAME = identity.name;
    childEnv.GIT_AUTHOR_EMAIL = identity.email;
    childEnv.GIT_COMMITTER_NAME = identity.name;
    childEnv.GIT_COMMITTER_EMAIL = identity.email;
  }
  // issue #627 ③：per-run 轮数上限。ticket 带了 `max_rounds`（宏 / 自动化起的 run）就覆盖
  // 容器级默认——worker 本来就读 `ERIX_MAX_ROUNDS`（worker.js:1105 parseMaxRounds），
  // 所以只需在这里把环境量换成本次的值，runner 侧零改动、且与容器默认同一解析口径。
  // 区间 1..200 与 `lib/config.js` parseMaxRounds 一致；越界/非整数不覆盖（宁可回到容器默认，
  // 也不要把一个脏值当预算传给引擎——引擎拿到 `maxRounds: 0` 会启动期 TypeError）。
  const perRunMaxRounds = Number(runStart?.max_rounds);
  if (Number.isInteger(perRunMaxRounds) && perRunMaxRounds >= 1 && perRunMaxRounds <= 200) {
    childEnv.ERIX_MAX_ROUNDS = String(perRunMaxRounds);
  }
  // issue #662：per-run 只读审查标志。ticket 带 `review_only: true`（宏审查 run）⇒ 置
  // `RUN_REVIEW_ONLY='1'`，worker.js 的 `isReviewOnly()` 就是读这个 env（判 `=== '1'`）。
  // ⚠ 严格布尔：只有 true 才置 `'1'`；`false`/缺失**不设**（而不是写 `'0'`）——区分「没声明」
  //   与「声明关」，不设时 worker 回落到容器默认（baseEnv 里本来就没这个变量）。
  if (runStart?.review_only === true) {
    childEnv.RUN_REVIEW_ONLY = '1';
  }
  // issue #1031：账号语言偏好（portal 侧 ticket.run.locale）⇒ worker 强制回复语言。
  // 白名单严格收（只认 zh-CN / en）：脏值/缺失一律不设 ⇒ worker 不注入账号语言指令（system 与不拼该段时逐字节相同）。
  if (runStart?.locale === 'zh-CN' || runStart?.locale === 'en') {
    childEnv.RUN_LOCALE = runStart.locale;
  }
  return childEnv;
}

/**
 * issue #1290 P1：worker 的 spawn 规格（**纯函数**，argv 可被单测直接断言）。
 *
 * 为什么不是裸 `fork({uid, gid})`：agentd 自己被 `runner/entrypoint.sh` 以 ambient caps 启起了
 * `SETUID|SETGID|KILL`（它需要 SETUID/SETGID 切 UID、KILL 跨 UID 杀 worker）。而 Node 的
 * `fork({uid})` 只调 setuid(2)、**不动 capability** ⇒ 实测 worker（UID 1002）的 CapEff/CapAmb 仍是
 * `0xe0`，`setpriv --reuid=0 id` 直接变 `uid=0(root)`，`lib/shell-tools.js` 的 `spawn('bash')` 再
 * 整体继承下去 ⇒ 「worker 是低权限 UID」这条边界（runner §11.3）形同不存在。
 * UID 切换与清 caps 必须在**同一次 exec** 里完成（先 setuid 再清会被 setuid 重新点亮），所以走
 * `setpriv`：它做完身份/能力变更后 exec 真正的命令。
 *
 * argv 形状由 `child_process.fork` 决定：`file = options.execPath`、`args = [...options.execArgv, modulePath]`
 * ⇒ `execArgv` 末尾必须是 node 可执行路径，setpriv 最终 exec 的是 `node <workerPath>`。
 * IPC 通道靠 env 里的 `NODE_CHANNEL_FD` 加继承的 fd 传递（setpriv 不关 fd）⇒ 通道仍通。
 * 本机实测（dev 分支形状，`node` 直接跑一份读 `/proc/self/status` 并 `process.send` 的子脚本）：
 * 子侧 `CapInh/CapPrm/CapEff/CapAmb` 全为 `0000000000000000`、IPC 消息正常收到。副作用一个：
 * fork 还会在 `execArgv` 之后再追加一次 `modulePath` ⇒ 子的 `process.argv` 是
 * `[node, workerPath, workerPath]`（多一个重复参数）。本站无害——`worker.js` 不读 `process.argv`
 * （全仓只有 `agentd.js` 的 direct-run 守卫与 `lib/run-data.js` 自己的 helper 子进程读），
 * 但改这里时别只拆一半：拆掉 `execArgv` 末尾的 `workerPath` 就得同时改单测的 argv 判据。
 *
 * 本机开发（`currentUid === workerUid`：开发机上直跑 agentd，既没 root 也没 erix-worker 用户）：
 * 省掉 `--reuid/--regid/--init-groups`（非 root 下 setpriv 换身份会失败，且那本来就是无操作），
 * 但**清 caps 三项保留**——它们不需要特权，也正是本单要的效果。
 */
export function buildWorkerSpawn({
  workerUid,
  workerGid,
  nodePath = process.execPath,
  workerPath = WORKER_PATH,
  currentUid = (typeof process.getuid === 'function' ? process.getuid() : null),
} = {}) {
  const execArgv = [];
  const skipIdSwitch = currentUid !== null && workerUid === currentUid;
  if (!skipIdSwitch) {
    execArgv.push(`--reuid=${workerUid}`, `--regid=${workerGid}`, '--init-groups');
  }
  execArgv.push(
    // agentd 保留的那三件就是这样漏进 worker 的：inh + ambient 一起清成空集。
    '--inh-caps=-all',
    '--ambient-caps=-all',
    // 关掉「exec 时借 setuid-bit 提权」这条路（exec 的是 node，不该拿到任何新特权）。
    '--no-new-privs',
    nodePath,
    workerPath,
  );
  return { execPath: 'setpriv', execArgv };
}

function spawnWorker(ctx, runStart) {
  // issue #1290：切 UID 的同一次 exec 里清掉 ambient/inh caps（裸 fork 的 uid/gid 只切 UID、不清 caps）。
  const spec = buildWorkerSpawn({ workerUid: CFG.workerUid, workerGid: CFG.workerGid });
  const child = fork(WORKER_PATH, [], {
    execPath: spec.execPath,
    execArgv: spec.execArgv,
    detached: true, // M2：独立进程组，watchdog/abort 可整组杀
    env: buildWorkerEnv(runStart),
    cwd: runStart.cwd,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  ctx.worker = child;
  ctx.workerPid = child.pid ?? null;
  ctx.lastIpcAt = Date.now();
  // 审计 #34 F-A：可等待的退出句柄（与下面 onWorkerExit 并存——exit 事件可多监听）
  ctx.exited = new Promise((resolve) => { child.once('exit', () => resolve()); });

  child.stdout?.on('data', (d) => process.stdout.write(`[worker ${ctx.runId.slice(0, 8)}] ${d}`));
  child.stderr?.on('data', (d) => process.stderr.write(`[worker ${ctx.runId.slice(0, 8)}] ${d}`));

  child.on('message', (msg) => onWorkerMessage(ctx, runStart, msg));
  child.on('error', (err) => onWorkerSpawnError(ctx, err));
  child.on('exit', (code, signal) => onWorkerExit(ctx, code, signal));
}

/**
 * issue #1290：**fail-closed**。`setpriv` 起不来（镜像里没有 setpriv / 参数被拒 ⇒ ENOENT·EINVAL，
 * child 只发 'error'、通常**没有** 'exit'）时，旧代码只 warn 一行 ⇒ ctx 永远留在 `state.runs` 里占
 * capacity，run 既不终态也不 release（症状就是「静默继续」）。这里**不**回退成裸 fork——裸 fork 带的
 * ambient caps 正是本单要修的洞，宁可让这条 run 按现有 fork 失败路径 release/重排队。
 * 已经就绪（收过 `worker_ready`）之后才来的 'error' 是 IPC 通道错误，语义不变，仍交回 exit 路径裁决。
 */
function onWorkerSpawnError(ctx, err) {
  log('error', 'worker spawn error', {
    run_id: ctx.runId, err: String(err?.message ?? err), worker_ready: ctx.workerReady === true,
  });
  if (ctx.workerReady) return;
  failWorkerSpawn(ctx);
}

/** spawn 期失败的单次清场：按 `fork_failed` release + 释放 capacity（'error'/'exit' 都来也只报一次）。 */
function failWorkerSpawn(ctx) {
  if (ctx.spawnFailed) return;
  ctx.spawnFailed = true;
  // 进程根本没起来就别再对它发信号（cleanupRun 会走「已退出」分支，只补杀登记集里的孤儿）。
  if (ctx.worker) { ctx.worker = null; ctx.workerPid = null; }
  // item P1b（issue #1301 复核）：子 run 不走队列（max_attempts=1）——fork 异步失败（worker 的 'error' 事件）
  // 绝不能走 releaseAndRequeue：portal 会把子当普通 run 记成 max_attempts_exceeded + kill 事件（错形状），
  // 而子本没有重排语义。就地判失败：finishRun failed + 回父 + 清场（**不**发 /release）。
  if (ctx.sessionKind === 'subagent') {
    if (ctx.deadlineTimer) { clearTimeout(ctx.deadlineTimer); ctx.deadlineTimer = null; }
    if (ctx.claimToken) {
      const p = finishRun(ctx, {
        state: 'failed',
        termination: { reason: 'failed' },
        usage: { input_tokens: 0, output_tokens: 0 }, rounds: 0, final_text: '',
        error: { code: 'fork_failed', message: '子 worker 起进程失败（fork_failed）', retryable: false },
      }).catch(() => {});
      state.pendingReports.add(p);
      p.finally(() => state.pendingReports.delete(p));
    }
    replyToParent(ctx, { ok: false, error: { code: 'failed', message: '子 worker 起进程失败（fork_failed）', retryable: false } });
    cleanupRun(ctx);
    return;
  }
  void releaseAndRequeue(ctx, 'fork_failed');
}

function onWorkerMessage(ctx, runStart, msg, deps = {}) {
  // `deps.handleStore` 只是**单测接缝**（要能造一次 409 lease_lost 而不打真 HTTP）；生产不传。
  const handleStore = deps.handleStore ?? handleStoreRequest;
  if (!msg || typeof msg !== 'object') return;
  ctx.lastIpcAt = Date.now(); // F6：任意 IPC 消息都算 worker 活着
  switch (msg.type) {
    case MSG.WORKER_READY:
      // issue #1290：就绪标记是 fail-closed 的分界线——只有「worker 从没跑到握手」的 'error'
      // 才按 spawn 失败清场；就绪后的 'error' 是 IPC 通道错误，仍由 exit 路径裁决。
      ctx.workerReady = true;
      // issue #1303（评审 #1322 P1-3）：启动父 worker 时先播种它名下仍在跑的 detached 子（RUN_START 之前），
      // 新 worker 首个 reconcile 前 `detachedLive` 就已含它们（否则父崩溃重排后被保留、仍在跑的子会被误判 interrupted）。
      // 评审 #1322 三轮 P1-1：播种条件 = 在跑 OR 待报终态（重试中/耗尽）——后者名册仍 running，且 ctx 可能已从 state.runs 移除。
      // issue #1369 M2.4（评估）：播种**仍只按本父 `parentRunId === ctx.runId` 分片**，不补别的父的活子。
      //   理由：`isRunAlive` 三态后，**别的父的活子**在本 worker 里既不在 detachedLive 也不在 knownDead
      //   ⇒ 答 `undefined` ⇒ 上游 `sweep`/`reconcile` 保守**保留**其租约（不再误回收）。把别的父的子播进本
      //   worker 的 detachedLive 反而会让它们被当作本 worker「已知活」而错误享受 watchdog 免死/级联语义。
      //   所以 M2.4 的修复落在 isRunAlive 三态（见 delegation.js），播种面逐字不变（测试：delegation-admission 的 sweep 用例）。
      const liveDetached = new Set();
      for (const c of state.runs.values()) {
        if (c.sessionKind === 'subagent' && c.detachedBackground === true && c.parentRunId === ctx.runId
          && c.dropped !== true && c.finishing !== true && c.childResultSent !== true) liveDetached.add(c.childKey ?? c.runId);
      }
      // issue #1369（评审 BLOCKER-2）：播种发引擎 id（childKey）——宿主 `markChildLive`/`detachedLive` 按引擎 id 记账。
      for (const c of state.detachedPendingTerminal.values()) {
        if (c.sessionKind === 'subagent' && c.parentRunId === ctx.runId) liveDetached.add(c.childKey ?? c.runId);
      }
      const liveIds = [...liveDetached];
      if (liveIds.length > 0) sendIpc(ctx.worker, { type: MSG.SUBAGENT_LIVE_CHILDREN, child_run_ids: liveIds });
      sendIpc(ctx.worker, { type: MSG.RUN_START, ...runStart });
      break;
    case MSG.EVENT:
      if (msg.run_id === ctx.runId) enqueueEvent(ctx, msg.event);
      break;
    case MSG.STORE_REQUEST: {
      handleStore(ctx, msg.method, msg.args, {}, msg.writer ?? null)
        .then((result) => sendIpc(ctx.worker, { type: MSG.STORE_RESPONSE, req_id: msg.req_id, ok: true, result }))
        .catch((err) => {
          const isLeaseLost = err instanceof InternalError && err.code === 'lease_lost';
          // issue #1301：子 run 现在是**自己一个 worker / 自己一个 ctx**，它的 store 请求不带 writer，
          // lease_lost 就置自己（子）的 dropped——不再需要「带 writer ⇒ 中止那个子」的分岔（子已在自己 ctx 里）。
          if (isLeaseLost) { ctx.dropped = true; ctx.dropReason ??= 'lease_lost'; } // #1314 Y1：dropReason 同步置，供子 U2 跳过/重试判据一致
          sendIpc(ctx.worker, {
            type: MSG.STORE_RESPONSE,
            req_id: msg.req_id,
            ok: false,
            error: {
              code: err?.code ?? 'internal',
              message: String(err?.message ?? err),
              retryable: err instanceof InternalError ? err.retryable : false,
            },
          });
        });
      break;
    }
    // issue #1301（M1）：子 run 由 **agentd 另起一个 worker 进程**执行（不再同进程嵌套）。父 worker 的
    // `delegate` 工具发一条 `subagent_run_request`（带 child_run_id/task/cwd/deadlineMs），**只有 agentd 能答**
    // （容器 token 在它手里）：要子 ticket → 起子 worker → 回包**在子终态时**发（不等 U2）。
    case MSG.SUBAGENT_RUN_REQUEST:
      subagentRunRequest(ctx, msg).catch((err) => sendIpc(ctx.worker, {
        type: MSG.SUBAGENT_RUN_RESPONSE,
        req_id: msg.req_id,
        ok: false,
        error: {
          code: err?.code ?? 'internal',
          message: String(err?.message ?? err),
          retryable: err instanceof InternalError ? err.retryable : false,
        },
      }));
      break;
    case MSG.SUBAGENT_CANCEL_REQUEST:
      // issue #1303 T9：取消一个不在本进程 owned 的（脱离式）后台子（父可能已退出）。
      subagentCancelRequest(ctx, msg);
      break;
    case MSG.SUBAGENT_CONTROL_REQUEST:
      // issue #1304 M3 T11a：delegate 控制面读 DB——代父 worker 发一条 portal 内部请求（容器 token 在 agentd 手里）。
      // handler 内部已回包（成功/失败都回）；这里的 `.catch` 只兵底未预期抛错（不让挂消息循环）。
      subagentControlRequest(ctx, msg, deps).catch((err) => sendIpc(ctx.worker, {
        type: MSG.SUBAGENT_CONTROL_RESPONSE,
        req_id: msg.req_id,
        ok: false,
        error: { code: err?.code ?? 'internal', message: String(err?.message ?? err), retryable: err instanceof InternalError ? err.retryable : false },
      }));
      break;
    case MSG.APPROVAL_REQUEST:
      // P1：approvals 路径留空（runner §10 端点 P2 接入）。
      sendIpc(ctx.worker, { type: MSG.APPROVAL_DECISION, req_id: msg.req_id, decision: 'denied', note: 'approvals not implemented (P1)' });
      break;
    case MSG.RUN_FINISHED:
      onWorkerFinished(ctx, msg);
      break;
    case MSG.LOG:
      log('info', 'worker log', { run_id: ctx.runId, level: msg.level, msg: msg.msg });
      break;
    case MSG.SHELL_LIVENESS: {
      // issue #288（缺陷 A + D）：shell 执行期保活 + 子进程组登记。
      // ⚠ 上面已统一刷过 `ctx.lastIpcAt = Date.now()`（任意 IPC 都算 worker 活着），
      // 保活的「刷活动戳」一半是免费的；这里只负责另一半（pgid 账本）。applyShellLiveness 自己
      // 也会刷一次（单测直接驱动它时不能依赖调用点），两次赋值同义、幂等。
      // **本分支绝不往事件队列里塞东西**：它是宿主内部信号，不是 run_events/U3 事件。
      if (msg.run_id === ctx.runId) applyShellLiveness(ctx, msg);
      break;
    }
    case MSG.MCP_CATALOG_REQUEST: {
      // 切片 3（MCP 平台）：代 worker 取目录（worker 没 token）。异步回包，**不卡住消息循环**；
      // 任何失败都在 `mcpCatalogResponse` 里内化成 `ok:false`，不会把 agentd 抛进未处理拒绝。
      void mcpCatalogResponse(ctx, msg);
      break;
    }
    case MSG.MCP_PLATFORM_CALL: {
      // 切片 3：代 worker 跑一次平台 MCP 调用（worker 没 token，也看不到凭据）。
      // 同目录代取：异步回包不卡消息循环，失败在 `mcpPlatformCallResponse` 内内化成 `ok:false`。
      void mcpPlatformCallResponse(ctx, msg);
      break;
    }
    case MSG.PORT_TOOLS_CALL: {
      // 切片 8：代 worker 跑一次端口 claim 工具调用（port.list/port.claim/port.revoke，worker 没 token）。
      // 异步回包不卡消息循环，失败在 `portToolsCallResponse` 内内化成 `ok:false`。
      void portToolsCallResponse(ctx, msg);
      break;
    }
    default:
      break;
  }
}

function onWorkerExit(ctx, code, signal) {
  log('info', 'worker exit', { run_id: ctx.runId, code, signal });
  // issue #1290：spawn 期失败已经按 `fork_failed` 报过并清场（setpriv 起了又非零退出会同时来
  // 'error' 与 'exit'）⇒ 不能再 release 一次（二次 release 会多打一次 U2、把 attempts 搅乱）。
  if (ctx.spawnFailed) return;
  // item 4/11（issue #1301 复核）：父 worker 已消失（崩溃/被杀/未走 abortRun 就退出）——残留的前台子就地级联停。
  // stop 路径 abortRun 已用原始 reason 级联过，这里对已 dropped 的子是幂等 no-op；崩溃路径靠这里兜底（'parent_gone'）。
  cascadeAbortForegroundChildren(ctx, 'parent_gone');
  // issue #1301：子 run（独立 worker）。M1 语义 max_attempts=1：子不是队列认领来的，任何**非正常收尾**
  // （崩溃/被杀/超时且没回 RUN_FINISHED，即 !finishing）都就地判失败、回父、清场，**绝不 releaseAndRequeue**
  //（否则 portal 会把它当普通 run 重新排队，而它本就没有重排的语义）。正常收尾时 finishing=true → 走下面通用路。
  if (ctx.sessionKind === 'subagent' && !ctx.finishing) {
    if (ctx.deadlineTimer) { clearTimeout(ctx.deadlineTimer); ctx.deadlineTimer = null; }
    if (ctx.worker) { ctx.worker = null; ctx.workerPid = null; }
    const code = subagentExitCode(ctx); // 评审 #1322 P2-4：与 hostAuthoritativeChildReason 同源（parent_run_not_active→aborted）
    // 评审 #1322 三轮 P1-2：portal 终态的 termination.reason 用与 detached roster **同一个** 归一值
    //（`rosterTerminationForCode(code)`），否则强杀 timeout 会 portal=failed / roster=timeout 分叉。
    const term = rosterTerminationForCode(code);
    if (ctx.claimToken && ctx.dropReason !== 'lease_lost' && ctx.dropReason !== 'revoked') {
      // item P1a（issue #1301 复核）：state/error 与 onWorkerFinished 的 body 口径一致——
      // 用户中止（aborted）同 finished；timeout/failed 是 failed 且带 error。评审 #1322 五轮 P1：termination 归一为
      // 引擎合法值（timeout→failed，不再归 aborted），但 aborted/finished 的区分按**事实**（code），timeout 事实留在 error.code。
      const aborted = code === 'aborted';
      const failBody = {
        state: aborted ? 'finished' : 'failed',
        termination: { reason: term },
        usage: { input_tokens: 0, output_tokens: 0 }, rounds: 0, final_text: '',
      };
      if (!aborted) failBody.error = { code, message: `子 run 未正常收尾（${code}）`, retryable: false };
      const p = finishRun(ctx, failBody).catch(() => {});
      state.pendingReports.add(p);
      p.finally(() => { state.pendingReports.delete(p); });
    }
    replyToParent(ctx, { ok: false, error: { code, message: `子 run 未正常收尾（${code}）`, retryable: false } });
    cleanupRun(ctx, { archiveRunData: false });
    return;
  }
  if (ctx.worker) { ctx.worker = null; ctx.workerPid = null; }
  // F4：dropped（stop/lease_lost 裁决）也必须清理 ctx——否则 state.runs 永不移除，
  // capacity=1 下 claim 循环永久停摆（评审实测路径）。dropped 不写 U2（租约已易主，写必 409），
  // 但 capacity 必须释放、本地上下文必须回收。
  if (ctx.dropped) {
    // 方案②（issue #25 第 4 项）：stop 场景租约仍在我方 → 显式上报终态，省掉 90s 租约 reaper
    // 兑底等待（「停止」体验立竿见影）。lease_lost 场景租约已易主，写必 409 → 仅清理；
    // revoked 场景 token 已吊销，U2 必 401 → 也不补报（issue #22 评审 F3，终态由 portal 收敛）。
    if (ctx.dropReason === 'stop_request' || ctx.dropReason === 'stop_heartbeat' || ctx.dropReason === 'parent_run_not_active') {
      // #1314 B4：若 onWorkerFinished 已在途中（finishing=true，正 drainEvents/U2，带真实 usage）⇒
      // 零 usage 的补报会抢先锁终态、把真实 usage 挤成 run_terminal 丢弃。这里什么都不做，
      // 产物捕获/终态/清场全交给 onWorkerFinished（它自己会 cleanupRun）。
      if (ctx.finishing) {
        // no-op：交给 onWorkerFinished 收敛
      } else {
        // 审计 #34 评审 A：track 未完成的补报（见 state.pendingReports），退出前由 drainPendingReports 等待。
        const p = reportTerminalAfterDrop(ctx).finally(() => state.pendingReports.delete(p));
        state.pendingReports.add(p);
        // issue #64 R1：stop 路径是终态（补报 aborted）→ 清场前先捕获产物（best-effort）。
        captureRunArtifact(ctx).finally(() => cleanupRun(ctx, { archiveRunData: true }));
      }
    } else {
      cleanupRun(ctx, { archiveRunData: false });
    }
    return;
  }
  // 非预期退出且未终态 → release + 重新认领（§6.4 worker 崩溃）。
  if (!ctx.finishing && (code !== 0 || signal)) {
    log('warn', 'worker crashed', { run_id: ctx.runId, code, signal });
    // issue #288（缺陷 B）：被 watchdog 杀掉的也走这条 exit 路（SIGKILL ⇒ 非零退出），**不得**仍按
    // 「worker 自己崩了」上报，否则用户看到的仍是一个误诊的理由。portal 捨 killed_by 写 attempt_killed。
    const report = ctx.killReport ?? { killed_by: 'crash' };
    const reason = report.killed_by === 'watchdog' ? 'watchdog_silent' : 'worker_crashed';
    releaseAndRequeue(ctx, reason, report);
  }
}

async function onWorkerFinished(ctx, msg) {
  // F4：dropped（stop/lease_lost 已裁决）时仍尝试 U2——若租约仍在我方则终态收敛；
  // 已易主则 U2 得 409 lease_lost（fencing），run 由新租约持有者收敛（§6.4/§12）。
  // 无论 U2 是否成功，worker 退出后都必须 cleanupRun 释放 capacity（评审 F4：dropped ctx 永留 state.runs）。
  if (ctx.finishing) return;
  ctx.finishing = true;

  // issue #1301 item 4/8：子 run 的终态**第一时间回父**（不等 U2、不等 artifact）。回包用子的
  // final_text/termination/usage/rounds；父侧 runChild 据此归一（replyToParent 幂等，超时/崩溃先到也不会重复）。
  if (ctx.sessionKind === 'subagent') {
    // issue #1303（评审 #1322）：宿主权威优先——deadline/cancel/stop 已裁决 ⇒ 用宿主原因，
    // 不让 worker 合作回报的消息冲掉；与 portal body 用同一个归一（`hostAuthoritativeChildReason`）。
    // 无宿主裁决 ⇒ 逐字回落 worker 消息。
    const hostR = hostAuthoritativeChildReason(ctx);
    const rsn = hostR ?? terminationReasonOfMessage(msg.termination) ?? (msg.ok ? 'end_turn' : 'failed');
    const ok = msg.ok === true || rsn === 'aborted' || rsn === 'end_turn' || rsn === 'judge_done';
    replyToParent(ctx, ok
      ? { ok: true, result: { text: msg.final_text ?? '', termination: rsn, usage: msg.usage ?? { input_tokens: 0, output_tokens: 0 }, rounds: msg.rounds ?? 0 } }
      : { ok: false, error: { code: rsn, message: msg.final_text || 'child run failed', retryable: false } });
    // #1314 S1：子已 lease_lost/revoked（回父已在上）⇒ 跳过 U2（写必 409/401），直接清场释放子槽。
    if (ctx.dropReason === 'lease_lost' || ctx.dropReason === 'revoked') {
      cleanupRun(ctx, { archiveRunData: false });
      triggerGitLightAfterRun(); // #1314 Y6：与正常路径末尾一致（终态后补采一次 git 轻状态，fire-and-forget）
      return;
    }
  }

  // 终态 barrier：先排空事件（§7.6 ①）。
  await drainEvents(ctx);

  const body = {
    // 状态机口径（issue #25 方案②）：用户主动停止（abort）与自然结束同为 finished——
    // termination.reason 区分（aborted/end_turn），与 reaper A2 口径一致（此前 aborted 走 failed，
    // 与 reaper 收敛结果不一致）。
    state: msg.ok || msg.termination?.reason === 'aborted' ? 'finished' : 'failed',
    termination: msg.termination ?? (msg.ok ? { reason: 'end_turn' } : { reason: 'failed' }),
    usage: msg.usage ?? { input_tokens: 0, output_tokens: 0 },
    rounds: msg.rounds ?? 0,
    final_text: msg.final_text ?? '',
    // issue #442（erix-agent 0.30.0 / 上游 #476）：worker 只在**真的兜底**时才带这个键（`=== true`）。
    // 本行**逐字透传**、绝不补 `false`：U2 那边「缺席」与「false」是两件事（缺席 = 不是兜底 /
    // 旧 worker 不知道这个键）。落点见 `portal/src/internal.js` 的 `finishRun`（写进
    // `runs.termination.finalTextFallback`，由 `run_termination` 合成项投影给界面）。
    ...(msg.final_text_fallback === true ? { final_text_fallback: true } : {}),
    // issue #243：worker 只在**命中**「终局正文是一段被文本化的工具调用」时才带这两个键
    //（缺席 = 没命中，绝不补 `false`）⇒ 这里同样**逐字透传**。落点见 `portal/src/internal.js` 的
    // `finishRun`：在同一个终态事务里合成 `textualized_tool_call` 诊断事件（additive，不改终态语义）。
    ...(msg.textualized_tool_call === true
      ? {
        textualized_tool_call: true,
        // 只丢这个**显示片段**，布尔照传：非串 / 空串 / 超长（> 上界）都不许把整条终态拖下水。
        ...(typeof msg.textualized_tool_call_marker === 'string'
          && msg.textualized_tool_call_marker !== ''
          && msg.textualized_tool_call_marker.length <= TEXTUALIZED_MARKER_MAX_CHARS
          ? { textualized_tool_call_marker: msg.textualized_tool_call_marker }
          : {}),
      }
      : {}),
    // issue #322：标题**归 portal 生成**（`session-title.js` → `title-llm.js` → `llm-chat.js`），worker
    // 侧不再起标题 ⇒ 这个字段现在恒是空串。本行只保留**透传**（契约形状一字未改：旧 portal + 新 agentd
    // 的组合下拿到空串即走降级链），`title` 在 U2 上的口径见 `docs/api/portal.md` §9.6。
    title: typeof msg.title === 'string' ? msg.title : '',
  };
  if (!msg.ok && msg.termination?.reason !== 'aborted') {
    body.error = msg.error ?? { code: 'failed', message: 'run failed', retryable: false };
  }
  // issue #1303（评审 #1322）：宿主已裁决（deadline/cancel/stop）⇒ portal 终态用**宿主权威原因**覆盖，
  // 与 roster（`recordChildTerminal`）写同一个归一值——否则 deadline 已把 roster 写成 timeout，
  // worker 合作回报 aborted 会把 portal 写成 aborted，两边不一致（deadline 的 replyToParent 先到、roster
  // 已是 timeout，这里不能再让 portal 落 aborted）。无宿主裁决（hostReasonOverride=null）⇒ body 逐字不变。
  const hostReasonOverride = ctx.sessionKind === 'subagent' ? hostAuthoritativeChildReason(ctx) : null;
  if (hostReasonOverride) {
    // 评审 #1322 五轮 P1：termination 用引擎**合法值**（timeout→failed，不再归 aborted——前端把 aborted 当用户停止），事实留在下面的 error.code；state 按事实（timeout→failed）。
    body.termination = { reason: rosterTerminationForCode(hostReasonOverride) };
    body.state = hostReasonOverride === 'aborted' ? 'finished' : 'failed';
    if (hostReasonOverride === 'timeout') {
      body.error = { code: 'timeout', message: '子 run 超时（宿主权威判定）', retryable: false };
    } else {
      delete body.error;
    }
  }

  // issue #46：仅当 U2 确认终态收敛（成功或 run_terminal 幂等命中）才清 run 数据目录；
  // lease_lost（已易主）/其他失败 → 保留（易主后由新持有者重建，本地残留由启动 sweep 兜底）。
  let runTerminalConfirmed = false;
  try {
    const r = await finishRun(ctx, body);
    runTerminalConfirmed = true;
    log('info', 'run finished', { run_id: ctx.runId, state: body.state, run_end_seq: r?.run_end_seq });
  } catch (err) {
    // 409 run_terminal 幂等命中 → 视为成功；lease_lost → 已易主，不再写。
    if (err instanceof InternalError && err.code === 'run_terminal') {
      runTerminalConfirmed = true;
      log('info', 'run finish idempotent', { run_id: ctx.runId });
    } else {
      log('warn', 'run finish failed', { run_id: ctx.runId, code: err?.code, msg: String(err?.message ?? err) });
    }
  }
  // issue #64 R1：终态确认后、清场前捕获产物（best-effort，不阻塞）。
  if (runTerminalConfirmed) await captureRunArtifact(ctx);
  cleanupRun(ctx, { archiveRunData: runTerminalConfirmed });
  // issue #1275：run 大概率改了仓库 ⇒ 终态后补采一次（fire-and-forget，不阻塞终态与 capacity 释放）。
  triggerGitLightAfterRun();
}

/**
 * issue #64 R1：run 终态产物回收——清场（run 数据目录归档）前捕获并上传（U13）。
 * 仅由「终态已确认」路径调用：onWorkerFinished 收敛成功 / 409 run_terminal 幂等命中、
 * stop 路径（stop_request/stop_heartbeat，补报 aborted 的分支）。
 * 崩溃/lease_lost/revoke/resume 路径**不捕获**——run 还会继续，产物回收只发生在确认终态时。
 * best-effort：lib 内已全量兜底不抛出，失败仅 warn 日志，绝不得阻塞清场。
 *
 * issue #626（只读闸第四条旁路的排查结论）：**本函数不违反 review-only，故意不加闸**。
 * 查清依据：`captureArtifact`（lib/artifacts.js:142）对 `cwd` 只做**读**——`git -C cwd diff HEAD`
 * / `status --porcelain` / `readFileSync` 快照，不写不 checkout；落盘在 portal 侧
 * `putRunArtifact`（portal/src/artifacts.js:65-103）写 `config.artifactsRoot/<runId>.tar.gz`，
 * 默认 `/docker/fde-station/portal/artifacts`（portal/src/config.js:340，portal 持久卷 bind mount），
 * **不在用户空间**（不碰 `~/projects`）。⇒ 审查 run 上传产物 = 读**项目目录**（审查 run 的 cwd，D8 修订后没有 worktree 这层）+ 写平台卷，
 * 不弄脏用户目录，且产物本身就是审查要看的东西——跳过反而丢审查面。
 */
async function captureRunArtifact(ctx) {
  // issue #1301 item 9：子 run 不捕获产物（子只写文件/shell，产物回收只对父 run 有意义）。
  if (ctx.sessionKind === 'subagent') return { ok: true, skipped: 'subagent' };
  const result = await captureAndUploadArtifact({
    runId: ctx.runId,
    cwd: ctx.projectDir,
    log,
    upload: ({ buffer, sha256, size }) => internalRequest('PUT', `/runs/${ctx.runId}/artifact`, {
      body: buffer,
      contentType: 'application/gzip',
      timeoutMs: 60000, // 20MB 上传，放宽超时
      headers: { 'X-Sha-256': sha256, 'X-Artifact-Size': String(size) },
    }),
  });
  if (!result.ok) {
    log('warn', 'artifact capture failed (cleanup continues)', { run_id: ctx.runId, error: result.error });
  }
  return result;
}

function cleanupRun(ctx, { archiveRunData: shouldArchive = false } = {}) {
  // issue #1301 item 4/8：子 run 如果没走到 onWorkerFinished（崩溃/被杀/超时没回 RUN_FINISHED）就在此
  // 兜底回父一条失败（childResultSent 去重；父 worker 若已断则默默丢弃）。
  if (ctx.sessionKind === 'subagent' && !ctx.childResultSent) {
    const code = subagentExitCode(ctx); // 评审 #1322 P2-4：同源映射（parent_run_not_active→aborted）
    replyToParent(ctx, { ok: false, error: { code, message: `子 run 未正常收尾（${code}）`, retryable: false } });
  }
  if (ctx.flushTimer) { clearTimeout(ctx.flushTimer); ctx.flushTimer = null; }
  if (ctx.worker) {
    const pid = ctx.workerPid;
    try { if (ctx.worker.connected) ctx.worker.kill('SIGTERM'); } catch {}
    if (pid) {
      // M2：SIGTERM 后短宽限整组 SIGKILL，防 worker 忽略信号残留。
      // 审计 #37 评审：与 abortRun 的 5s timer 同样的 PID 复用防护——worker 已退出（workerPid=null）
      // 或 ctx 已不在跑（state.runs 移除）时不得杀。
      // 评审 #37 二轮 major：cleanup 语境下不能用 state.runs 校验（cleanupRun 随后立即移除该条目，
      // 条件永假 → 强杀失效）。正确判据 = worker 仍未退出（onWorkerExit 会把 workerPid 置 null）。
      setTimeout(() => {
        if (pid && ctx.workerPid === pid) killProcessGroup(pid, 'SIGKILL');
        // issue #288 缺陷 D：组杀不到 detached 的 shell 子命令，补一刀（登记集已消费过则空操作）。
        killChildGroups(ctx);
      }, 2000);
    }
  } else {
    // worker 已退出：还挂在登记集里的就是孤儿（worker 被 SIGKILL 时没机会自己收），当场补杀。
    killChildGroups(ctx);
  }
  // issue #46 + #64 R1 配套：run 数据目录仅在终态清理（archiveRunData=true，onWorkerFinished 收敛成功后）
  // **归档**（runs/ → runs-archive/，conversation-state.md §5 P1 真相层归档 TTL 替代物理删除）；
  // releaseAndRequeue（resume/崩溃重排队）与 lease_lost 路径绝不归档——attempt 间 notes 必须保留。
  if (shouldArchive) archiveRunData({ home: CFG.home, runId: ctx.runId, workerUid: CFG.workerUid, workerGid: CFG.workerGid, log });
  state.runs.delete(ctx.runId);
  log('info', 'run cleaned up', { run_id: ctx.runId, archived: shouldArchive });
}

// run 数据目录生命周期（issue #46 选项 A + #64 R1 配套归档修正）实现在 ./lib/run-data.js：
// <CFG.home>/runs/<runId>/notes/ 跨 attempt 保留（resume 可读前序 attempt 的 notes），与 run
// 工作区（D8 修订后 = 项目目录，用户资产不删）生命周期完全解耦；终态确认后归档（runs-archive/），
// 启动 sweep 双扫描（runs/ 残留 TTL + runs-archive/ 归档 TTL，race 推导见该文件头注释）。

async function releaseAndRequeue(ctx, reason, killReport = null) {
  // issue #288（缺陷 B）：additive 上报「本 attempt 是怎么死的」，portal 同事务写 attempt_killed。
  // 无 killReport（fork_failed / prepare_cwd_failed / run_data_failed）⇒ **一个额外字段都不发**，
  // portal 也不写事件（「无 kill 时零事件」两面都得成立）。
  // next_retry_in_ms 本站**故意不发**：下一次 attempt 由同一容器的 claim 循环立即接走，没有固定
  // 延迟可报，拿 0 冒充「立即」就是伪装（portal 侧支持该键，有则写）。
  const body = { reason };
  if (killReport?.killed_by) body.killed_by = killReport.killed_by;
  if (Number.isFinite(killReport?.silent_ms)) body.silent_ms = killReport.silent_ms;
  try {
    const r = await internalRequest('POST', `/runs/${ctx.runId}/release`, { body, claimToken: ctx.claimToken });
    log('info', 'release run', { run_id: ctx.runId, reason, outcome: r.data?.outcome });
  } catch (err) {
    log('warn', 'release failed', { run_id: ctx.runId, code: err?.code, msg: String(err?.message ?? err) });
  }
  // 回 pending 后立即 re-claim 同一 run（attempt+1、resume=true）由主 claim 循环完成。
  cleanupRun(ctx);
}

// ---------------------------------------------------------------------------
// claim → 准备 → fork worker（§6.1）
// ---------------------------------------------------------------------------
async function handleTicket(ticket) {
  const run = ticket.run ?? {};
  const runId = run.id;
  if (!runId) return;
  if (state.runs.has(runId)) return; // 已在跑（幂等）

  const ctx = makeRunCtx(runId);
  ctx.claimToken = ticket.claim_token;
  ctx.attempt = Number(run.attempt ?? 1);
  ctx.resume = run.resume === true;
  ctx.sessionId = typeof run.session_id === 'string' && run.session_id.length > 0 ? run.session_id : null;
  state.runs.set(runId, ctx);

  let cwd;
  try {
    cwd = resolveRunCwd(run);
  } catch (err) {
    log('warn', 'project cwd prep failed', { run_id: runId, err: String(err?.message ?? err) });
    await releaseAndRequeue(ctx, 'prepare_cwd_failed');
    return;
  }
  // D8 修订：cwd 即项目目录（单一事实来源；产物捕获、spawnWorker 均用它）。
  ctx.projectDir = cwd;

  // issue #46（选项 A）：备 run 数据目录（notes 落点，跨 attempt 保留）。
  try {
    ctx.runDataPath = prepareRunDataDir(CFG.home, runId, {
      workerUid: CFG.workerUid,
      workerGid: CFG.workerGid,
    });
  } catch (err) {
    log('warn', 'run data dir prep failed', { run_id: runId, err: String(err?.message ?? err) });
    await releaseAndRequeue(ctx, 'run_data_failed');
    return;
  }

  // issue #392（B 片）：会话 notes 目录（与 run 数据目录并列的**第二条**准备路径，两种语义：
  // run 级目录随终态归档、会话级目录与会话同命）。失败只降级不 requeue，理由见下面下行处注释。
  ctx.notesDir = null;
  if (typeof run.session_id === 'string' && run.session_id.length > 0) {
    try {
      ctx.notesDir = prepareSessionNotesDir(CFG.home, run.session_id, {
        workerUid: CFG.workerUid, workerGid: CFG.workerGid,
      });
    } catch (err) {
      log('warn', 'session notes dir prep failed, fall back to run-scoped notes',
        { run_id: runId, err: String(err?.message ?? err) });
    }
  }

  // delegation P1（2026-11-08）：**预建子 run 的名册 / 租约 / 账本三个目录**。
  // 不能指望 worker 自己建：agentd 跑 1001、worker 跑 1002，agentd 建的 755 目录 worker 写不进
  // （同 notes 目录的先例）。**只在开关开时建**（不开就别落三个没人用的空目录）。
  // ⚠ 失败**只 warn、不 requeue**：delegation 是加分项，不能因此把 run 打死（同 notes 的降级口径），
  // 情同 `session notes dir prep failed`。worker 拿到空 `delegation_dir` 会退回 `$HOME/delegation` 并 warn。
  ctx.delegationDir = null;
  if (isDelegateEnabled(process.env.ERIX_DELEGATE_ENABLED)) {
    try {
      ctx.delegationDir = prepareDelegationDirs(CFG.home, {
        workerUid: CFG.workerUid, workerGid: CFG.workerGid,
      });
    } catch (err) {
      log('warn', 'delegation dirs prep failed, delegate may fall back to an unwritable path',
        { run_id: runId, err: String(err?.message ?? err) });
    }
  }

  // 先 PUT running（§6.1：准备就绪后）。erix-agent 0.42 起引擎不再发 `markRunState('running')`
  // （#1347 切片 B 删了那四个 store 方法）⇒ 本行是本 run 唯一的 running 上报点。
  try {
    await internalRequest('PUT', `/runs/${runId}/state`, { body: { state: 'running' }, claimToken: ctx.claimToken });
  } catch (err) {
    log('warn', 'mark running failed', { run_id: runId, code: err?.code, msg: String(err?.message ?? err) });
    if (err instanceof InternalError && err.code === 'lease_lost') {
      cleanupRun(ctx);
      return;
    }
  }

  const runStart = {
    run_id: runId,
    session_id: run.session_id ?? null,
    // issue #81 P2：message_id 下行（transcript 预写 dedupKey = `<sessionId>:input:<messageId>`）。
    message_id: run.message_id ?? null,
    attempt: ctx.attempt,
    task: run.task ?? '',
    cwd,
    project: run.project?.name ?? 'default',
    model: run.model ?? null,
    resume: ctx.resume,
    attachments: Array.isArray(run.attachments) ? run.attachments : [],
    // 工单 261214-21：**平台提示词正文**（DB 一份，portal 在 claim 时渲染好放进 ticket）。
    // 原样递给 worker；缺席/非字符串 ⇒ null（旧 portal ⇒ worker 的平台段为空，不再读 `~/AGENTS.md`）。
    agents_md: typeof run.agents_md === 'string' ? run.agents_md : null,
    // issue #1177 片 B：**引擎提示词**透传（`{judge?,summarizer?}`，portal 已只装非空键）。
    // 与 `agents_md` 同一手法：是**非空对象**才带（空对象 / 缺字段 / 旧 portal ⇒ 整个键不出现）。
    ...(run.engine_prompts && typeof run.engine_prompts === 'object' && !Array.isArray(run.engine_prompts)
      && Object.keys(run.engine_prompts).length > 0
      ? { engine_prompts: run.engine_prompts }
      : {}),
    // 切片 3（MCP 平台 §4）：**当前用户角色**（portal 在 claim 时从 `roles` 表 JOIN 出来放进 ticket
    // 的 `run.role_name` / `run.role_description`）。
    // 与 `agents_md` 同一手法：非空字符串才带（缺字段 / 旧 portal / 角色无名 ⇒ 整个键不出现，
    // worker 那边视为空 ⇒ system prompt 逐字节不变）。
    ...buildRoleStartFields(run),
    // P3 PR③（issue #69 下行退役）：ticket 无 `history`、RUN_START 也不再透传——会话上下文
    // 唯一来源 = transcript resume（conversation-state.md §6 契约③）。
    // issue #46 → #392（B 片）：notesDir 下行。**作用域 = 会话**（`<home>/sessions/<sessionId>/notes`），
    // 不再随 run 终态归档搬走 ⇒ 同一会话的下一个 run 看得见上一个 run 写的笔记（旧语义下
    // `scopeRef=runId`，而本站一条用户消息就是一个 run ⇒ 笔记天然无效）。
    // 无 session_id（无本子的工单/旧下行）⇒ 逐字退回旧的 run 级目录。会话目录备不出来时
    // **降级到 run 级 + warn**，不因此把 run 打死（笔记是加分项，`run_data_failed` 那种崩法不适用于它）。
    notes_dir: ctx.notesDir ?? path.join(ctx.runDataPath, 'notes'),
    // delegation P1：**路径只有一个真相源**（agentd 预建并改属主 ⇒ 1002 的 worker 写得进去）。
    // 不给下行面就不预建、只建不属主是同一个坑的两个面 ⇒ 这里与上面是**同一个判断**的两种说法。
    ...(ctx.delegationDir ? { delegation_dir: ctx.delegationDir } : {}),
    config: { model_config_path: path.join(CFG.home, '.erix', 'config.json') },
    // issue #38 Phase B2：模型快照，run 边界生效——此处取的是 **run 启动瞬间**的 state.llmModels，
    // 之后心跳刷新 state.llmModels 不影响本 run（进行中 run 的模型名在其生命周期内锁定）。
    models: state.llmModels,
    ...(run.git_identity ? { git_identity: run.git_identity } : {}),
    // issue #693：per-run 旋钮必须**真的进 runStart**。`buildWorkerEnv(runStart)` 里读的是
    // `runStart.max_rounds` / `runStart.review_only`，而本字面量是个**白名单** —— 漏一个字段，
    // 那一整条链路（`runs.run_state` → ticket → childEnv）就在最后一米静默断开。
    // 实测：#627 ③（per-run 轮数）与 #662（只读审查）**从未生效过**，因为这里没有它们。
    // ⚠ 抽成 `perRunKnobs` 是为了可测（见 `runner/test/agentd-perrun-knobs.test.js`）；
    //   那个用例会断言**本行真的展开了它** —— 把这一行删了就会红。
    ...perRunKnobs(run),
  };
  try {
    spawnWorker(ctx, runStart);
    log('info', 'worker spawned', { run_id: runId, attempt: ctx.attempt, resume: ctx.resume, pid: ctx.workerPid, cwd });
  } catch (err) {
    log('warn', 'fork failed', { run_id: runId, err: String(err?.message ?? err) });
    await releaseAndRequeue(ctx, 'fork_failed');
  }
}

// ---------------------------------------------------------------------------
// 主循环：claim + heartbeat（并行的两个长任务）
// ---------------------------------------------------------------------------
async function claimLoop() {
  for (;;) {
    if (state.revokeReason || state.shutdown) return;
    // issue #1301 item 9：子 run 不占父 capacity 坑（父 capacity 只算非子 run）。
    let activeParents = 0;
    for (const c of state.runs.values()) if (c.sessionKind !== 'subagent') activeParents += 1;
    const available = CFG.capacity - activeParents;
    if (available <= 0) {
      await sleep(1000);
      continue;
    }
    try {
      const r = await claimOnce();
      if (r.status === 200 && r.data) {
        await handleTicket(r.data);
      }
      // 204 → 立即再 claim
    } catch (err) {
      if (err instanceof InternalError && err.code === 'token_revoked') {
        beginRevoke('token_revoked'); // issue #22 评审 F2：与 SSE/heartbeat 同径，abort 全部在跑 run
        return;
      }
      if (err instanceof InternalError && !err.retryable) {
        log('warn', 'claim non-retryable', { code: err.code, msg: String(err.message) });
        await sleep(backoffFor(0));
        continue;
      }
      log('warn', 'claim failed', { msg: String(err?.message ?? err) });
      await sleep(backoffFor(0));
    }
  }
}

async function heartbeatLoop() {
  for (;;) {
    if (state.shutdown) return;
    // 评审 PR#23（reviewer M1）：revoke 后必须停心跳——否则 heartbeatLoop 永不返回、
    // Promise.all 不 resolve，'agentd exiting' 不可达，agentd 只能靠 SIGTERM 兕底。
    if (state.revokeReason) return;
    await sleep(CFG.heartbeatMs);
    // F6：watchdog——worker 长时间无任何 IPC（SIGSTOP/死循环/管道卡死）→ SIGKILL 整组，
    // exit 路径会 releaseAndRequeue（attempt+1、resume）。阈值远大于正常 LLM 等待。
    // issue #288：巡检本体已抽成 sweepWatchdog（可注入 kill，单测能钉「先 worker 组后 shell 组」的顺序）。
    sweepWatchdog({ now: Date.now() });
    try {
      const data = await heartbeatOnce();
      touchHbOk(); // M5：心跳成功 → 刷新健康标记（healthcheck.sh 读 mtime）
      // Phase B2：刷新下行模型集。旧 portal 不下行 / 无配置 → null（行为与现状一致）。
      state.llmModels = parseHeartbeatModels(data);
      if (data?.revoked) {
        // 审计 #34 F-C：此分支当前不可达（authenticateContainer 对 revoked_at 非空的行先返回
        // 401 token_revoked，吊销走下面的 catch）。保留为**同径兜底**：若将来 portal 改回 200
        // 语义，行为必须与 401 路径一致——abort 全部在跑 run + drain 退出（旧实现只置
        // revokeReason 不 abort，与 runner-integration.md 的 revoke 口径不符）。
        beginRevoke('revoked');
        return;
      }
      applyHeartbeatStopRunIds(data);
      applyHeartbeatLeaseLost(data);
      applyHeartbeatPortClaims(data); // 切片 8：claim 集随每次心跳刷新（下行缺失 ⇒ null ⇒ 清扫只告警）
    } catch (err) {
      if (err instanceof InternalError && err.code === 'token_revoked') {
        // issue #22 方案②：token_revoked 即显式 revoke 信号——心跳路径不能像 claim 那样吞成
        // 普通错误继续转。beginRevoke 统一处理：停心跳 + abort 全部在跑 run + 收敛退出。
        beginRevoke('token_revoked');
        return;
      }
      log('warn', 'heartbeat failed', { msg: String(err?.message ?? err) });
    }
  }
}

// ---------------------------------------------------------------------------
// issue #1275：git-light 周期采集（采集侧；聚合在 portal 读侧 #1276）
//
//   agentd（唯一持 token、唯一 HTTP 客户端）
//     └─ 每 30s 单飞 + run 完成时补采 → spawn 降权扫描子进程（worker UID、caps 清空、最小 env 无 token）
//           → 子进程 stdout 打 facts JSON → agentd 校验 → PUT /api/internal/git-light
//
// 为什么多一道子进程：git 要看用户仓库（外部输入），而 agentd 的 env 里就躺着 `ERIX_STATION_TOKEN`；
// 把扫描放进**降权 + 清 caps + 自己拼 env** 的子进程，token 就不会经由 `/proc/<pid>/environ`
// 或子进程继承链泄露给 git（与 #1273 artifacts / #1290 worker spawn 同一个思路）。
// ---------------------------------------------------------------------------

/** 扫描子进程的硬闸：超时与 stdout 上限（超限即杀，不喂无限内存）。 */
const GIT_LIGHT_SCAN_TIMEOUT_MS = 15_000;
const GIT_LIGHT_SCAN_MAX_STDOUT_BYTES = 1024 * 1024;
/**
 * 周期间隔（issue #1275 定为 30s）。**故意不做成 env**：本站有个闸要求「runner 读的每个 env 名
 * 三腿齐（compose / provisioner / fde-proxy 放行）」（`portal/test/deploy-env-delegate.test.js` 活二①），
 * 而本单只许改 `runner/`；一个不要求现场可调的间隔，不值得拉三腿。真要改就改这一行。
 */
const GIT_LIGHT_INTERVAL_MS = 30_000;

/** 单飞与版本账本（版本按 cwd 各记一份；首次 0）。单测直接读写本对象。 */
export const gitLightState = {
  inFlight: false,
  /** run 完成时的补采请求落在飞的那一轮结束后补一轮（不能因为“正在扫”就丢掉“刚跑完”这一次）。 */
  pendingAfter: false,
  /** `~/projects/<name>` → 上一次成功的版本号（或 409 回读到的真相）。 */
  versions: new Map(),
  counters: { scans: 0, reported: 0, conflicts: 0, skipped: 0, failed: 0 },
};

/**
 * 扫描子进程的 spawn 规格（纯函数，便于单测钉 argv/env）。
 * dev 分支与 #1290 `buildWorkerSpawn` 同口径：同 uid 时省 `--reuid/--regid/--init-groups`，
 * **清 caps 三项永不省**。
 */
export function buildGitLightScanSpawnSpec({
  workerUid,
  workerGid,
  cwdAbs,
  name,
  nodePath = process.execPath,
  modulePath = GIT_LIGHT_PATH,
  pathEnv = process.env.PATH,
  currentUid = (typeof process.getuid === 'function' ? process.getuid() : null),
} = {}) {
  const execArgv = [];
  if (!(currentUid !== null && workerUid === currentUid)) {
    execArgv.push(`--reuid=${workerUid}`, `--regid=${workerGid}`, '--init-groups');
  }
  // 清 caps 三项：agentd 持有的 capability 不能随 fork 漏进看用户仓库的进程。
  execArgv.push('--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs', nodePath, modulePath, '--cwd', cwdAbs);
  if (name) execArgv.push('--name', name);
  // ⚠ 必须把目标 uid 同步给子进程：子进程本身就是降权后的那个 uid（容器里 = 1002），
  // 它里面的 git 只能走「同 uid ⇒ 只清 caps」分支；不传则子进程会再试一次 `--reuid` 而 EPERM
  // ⇒ 所有仓库全部 `unchecked_partial`（假「没判完」，不假绿但等于采集不到）。
  execArgv.push('--worker-uid', String(workerUid), '--worker-gid', String(workerGid));
  return {
    execPath: 'setpriv',
    execArgv,
    // ⚠ env 是**拼出来的**，不是 `process.env`：agentd 的 env 里有 `ERIX_STATION_TOKEN`。
    // `NODE_OPTIONS` / `LD_*` 也一律进不来（拼不出 = 带不进）。
    env: { PATH: pathEnv, HOME: '/nonexistent', LC_ALL: 'C' },
  };
}

/** 枚举要扫的 cwd：`<home>/projects` 下的一级目录（跳过点目录 / 非目录 / symlink）。 */
export function listGitLightProjects({ home = CFG.home } = {}) {
  const projectsRoot = path.join(home, 'projects');
  let entries;
  try { entries = fs.readdirSync(projectsRoot, { withFileTypes: true }); } catch { return []; }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.isSymbolicLink()) continue;
    if (!e.name || e.name.startsWith('.') || e.name === '..' || e.name.includes('/')) continue;
    out.push({ name: e.name, abs: path.join(projectsRoot, e.name), cwd: `~/projects/${e.name}` });
  }
  return out.sort((a, b) => (a.cwd < b.cwd ? -1 : a.cwd > b.cwd ? 1 : 0));
}

/**
 * spawn 一次扫描子进程。**任何异常都 resolve `{ok:false,reason}`**（本轮该 cwd 跳过）——
 * 扫描失败绝不能抛到心跳/事件循环里。
 */
export function runGitLightScan({
  cwdAbs,
  name,
  spawnImpl = spawn,
  timeoutMs = GIT_LIGHT_SCAN_TIMEOUT_MS,
  maxStdoutBytes = GIT_LIGHT_SCAN_MAX_STDOUT_BYTES,
  workerUid = CFG.workerUid,
  workerGid = CFG.workerGid,
} = {}) {
  return new Promise((resolve) => {
    const spec = buildGitLightScanSpawnSpec({ workerUid, workerGid, cwdAbs, name });
    let child;
    try {
      // cwd 给文件系统根：不要把 agentd 自己的目录当作子进程 cwd（那也是一个用户可见的仓库候选）。
      child = spawnImpl(spec.execPath, spec.execArgv, { cwd: '/', env: spec.env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ ok: false, reason: `spawn_threw:${err?.code ?? err?.message ?? 'error'}` });
      return;
    }
    let buf = '';
    let bytes = 0;
    let stderrTail = '';
    let settled = false;
    let timer = null;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      finish({ ok: false, reason: 'timeout' });
    }, Math.max(1, timeoutMs));
    child.stdout?.on('data', (d) => {
      bytes += d.length;
      if (bytes > maxStdoutBytes) {
        try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
        finish({ ok: false, reason: 'stdout_too_large' });
        return;
      }
      buf += d.toString('utf8');
    });
    // stderr 只留末尾 2KB（诊断用，**不上报**，避免把仓库内容透传给 portal）。
    child.stderr?.on('data', (d) => { stderrTail = (stderrTail + d.toString('utf8')).slice(-2048); });
    child.on('error', (err) => finish({ ok: false, reason: `spawn_error:${err?.code ?? err?.message ?? 'error'}` }));
    child.on('close', (code) => {
      if (code !== 0) { finish({ ok: false, reason: `exit_${code}`, stderrTail }); return; }
      let parsed;
      try { parsed = JSON.parse(buf); } catch { finish({ ok: false, reason: 'bad_json' }); return; }
      if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.repos)) { finish({ ok: false, reason: 'bad_shape' }); return; }
      finish({ ok: true, facts: parsed });
    });
  });
}

/**
 * 扫 + 报一轮（单飞）。返回 `{ skipped } | { scanned, reported, conflicts, failed }`。
 * 失败一律**不重试**（不排队）：git-light 快照是易失状态，丢掉一份的归宿就是被下一轮覆盖（#1274 同理）。
 */
export async function gitLightScanOnce({
  request = internalRequest,
  home = CFG.home,
  scanImpl = runGitLightScan,
  logImpl = log,
  store = gitLightState,
} = {}) {
  if (store.inFlight) {
    store.counters.skipped += 1;
    return { skipped: 'in_flight' };
  }
  store.inFlight = true;
  const summary = { scanned: 0, reported: 0, conflicts: 0, failed: 0 };
  try {
    for (const p of listGitLightProjects({ home })) {
      // issue #1275 复 audit（独立评审 2026-12-26）：revoke / shutdown 期间不再继续扫下一个项目——
      // 一轮串行扫描（每项目一个子进程）会把退出时间拖过 30s 的等待。
      if (state.shutdown || state.revokeReason) break;
      summary.scanned += 1;
      // eslint-disable-next-line no-await-in-loop —— 一个 cwd 一个子进程，串行才叫“单飞”
      const scan = await scanImpl({ cwdAbs: p.abs, name: p.name });
      if (!scan?.ok) {
        summary.failed += 1;
        store.counters.failed += 1;
        logImpl('warn', 'git-light scan skipped', { cwd: p.cwd, reason: String(scan?.reason ?? 'unknown') });
        continue; // 本轮该 cwd 跳过：不发 PUT、不动版本号
      }
      const baseVersion = store.versions.get(p.cwd) ?? 0;
      try {
        // `retries: 0`：`internalRequest` 本身不重试（重试在 `withRetry`），这里显式写死以免将来有人
        // 给它加重试默认值时静默变成“排队重试”。
        const res = await request('PUT', '/git-light', {
          body: { cwd: p.cwd, base_version: baseVersion, facts: scan.facts },
          retries: 0,
        });
        const next = Number.isInteger(res?.data?.version) ? res.data.version : baseVersion + 1;
        store.versions.set(p.cwd, next);
        summary.reported += 1;
        store.counters.reported += 1;
      } catch (err) {
        if (err?.status === 409 && err?.code === 'version_conflict') {
          // CAS 冲突 ⇒ **丢弃本次 DTO**，用服务端回读到的真相作下一轮的 base（拿不到 ⇒ 置 0，下一轮再试）。
          const cur = Number(err?.details?.current_version);
          store.versions.set(p.cwd, Number.isInteger(cur) ? cur : 0);
          summary.conflicts += 1;
          store.counters.conflicts += 1;
          logImpl('info', 'git-light version conflict', { cwd: p.cwd, base: baseVersion, current: Number.isInteger(cur) ? cur : null });
          continue;
        }
        // 其它失败（网络/5xx/400）：记 log 丢弃本轮，不排队、不重试。
        summary.failed += 1;
        store.counters.failed += 1;
        logImpl('warn', 'git-light report failed', { cwd: p.cwd, code: String(err?.code ?? 'unknown'), msg: String(err?.message ?? err) });
      }
    }
    return summary;
  } finally {
    store.inFlight = false;
    if (store.pendingAfter) {
      store.pendingAfter = false;
      // 在飞期间发生过 run 完成 ⇒ 补一轮（否则“刚跑完的那个 run 改了仓库”会被错过）。
      void gitLightScanOnce({ request, home, scanImpl, logImpl, store }).catch(() => {});
    }
  }
}

/** run 终态后的补采：fire-and-forget（热路径上绝不阻塞），在飞则置 pendingAfter 补一轮。 */
function triggerGitLightAfterRun() {
  if (gitLightState.inFlight) { gitLightState.pendingAfter = true; return; }
  void gitLightScanOnce().catch((err) => log('warn', 'git-light post-run scan failed', { msg: String(err?.message ?? err) }));
}

/** 周期采集循环（与 heartbeatLoop 同样：shutdown / revoke 即返，不拖退出）。 */
async function gitLightLoop({ intervalMs = GIT_LIGHT_INTERVAL_MS, sliceMs = 1000, scanOnce = gitLightScanOnce } = {}) {
  // issue #1275 复 audit（独立评审 2026-12-26）：**不能** 一次 `sleep(30s)` 再查 revoke——`beginRevoke`
  // 只置 `revokeReason`（不打断 sleep），而 `main` 的 `Promise.all` 在等本循环返回 ⇒ revoke 被拖到
  // 最多 30s+（再加一轮串行扫描）。改成按 1s 切片睡，每片都查 shutdown/revoke，收敛延迟 ≤1s。
  for (;;) {
    if (state.shutdown || state.revokeReason) return;
    for (let waited = 0; waited < intervalMs; waited += sliceMs) {
      await sleep(Math.min(sliceMs, intervalMs - waited));
      if (state.shutdown || state.revokeReason) return;
    }
    try {
      await scanOnce();
    } catch (err) {
      // `gitLightScanOnce` 内部已吃掉逐 cwd 的失败；这里只是防“结构性异常”打断循环。
      log('warn', 'git-light loop iteration failed', { msg: String(err?.message ?? err) });
    }
  }
}

// ---------------------------------------------------------------------------
// 优雅退出（§2/§14）
// ---------------------------------------------------------------------------
function shutdown() {
  if (state.shutdown) return;
  state.shutdown = true;
  // issue #1303（评审 #1322 P1-2）：取消所有未执行的 detached 终态重试 timer。
  clearDetachedRetryTimers();
  log('info', 'shutdown: draining runs');
  const ctxs = [...state.runs.values()];
  for (const ctx of ctxs) {
    abortRun(ctx, 'agent_shutdown');
    // 崩溃恢复方案 B（§6.4/§9.6）：agent 关停属「容器是牲口」——不写终态（U2），
    // 让租约过期后由 portal re-claim（attempt+1、resume）收敛。finishing=true 挡住
    // onWorkerFinished 的 U2 写入（F4 修复后 dropped 也会尝试 U2，这里必须显式豁免），
    // 否则容器 restart 会被误判为永久 failed、恢复路径被劫持（e2e 实测回归）。
    ctx.finishing = true;
  }
  // 审计 #34 F-A：等 worker 真退出（含 SIGKILL 兜底）再退；hard deadline 防“死等”卡住容器停止。
  // 兜底 15s > drain 的 5s + kill grace 2s。tini 仍会 reap 孤儿进程。
  const hardExit = setTimeout(() => {
    log('warn', 'shutdown hard exit (drain did not finish)');
    // issue #288 缺陷 D：process.exit 之后没人再跑 drain/cleanup，孤儿 shell 组必须在这里先杀完。
    for (const c of ctxs) killChildGroups(c);
    process.exit(0);
  }, 15000);
  void drainRuns(ctxs, { deadlineMs: 5000, kill: killProcessGroup, log: (m, e) => log('warn', m, e) })
    .then((r) => {
      log('info', 'shutdown drain done', { drained: r.drained, pending: r.pending });
      // issue #288 缺陷 D：drain 的 kill 只能杀 worker 组；pending（SIGKILL 都杀不掉的 D 态 worker）
      // 场景下 onWorkerExit 跑不到 ⇒ cleanupRun 也跑不到 ⇒ 这里兼底。
      for (const c of ctxs) killChildGroups(c);
      return drainPendingReports(); // 同上：drain 期间才产生的新补报
    })
    .finally(() => { clearTimeout(hardExit); process.exit(0); });
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------
async function main() {
  if (!CFG.token) {
    log('error', 'ERIX_STATION_TOKEN missing');
    // 此处无需 drain：尚无 worker（评审 A 指出的例外路径，此处显式说明）。
    process.exit(1);
  }
  // user-space §6.2：容器内进程 umask = 0002（新建文件 664/目录 775，配合同 GID 1000 组协作）。
  // agentd 建项目目录、fork worker（继承 umask）的文件都需跨 UID（1001/1002）组可写。
  process.umask(0o002);
  log('info', 'agentd starting', { base: CFG.baseUrl, capacity: CFG.capacity, worker_uid: CFG.workerUid });
  // issue #288 启动不变式：watchdog 阈值 < shell 超时上限 ⇒ 长命令的存活全靠 shell 心跳保活，打 warn 点名。
  warnIfWatchdogBelowShellMax();

  // issue #46 + #64 R1 配套：清扫上次运行残留的 run 数据目录（终态归档失败/异常退出遗留）与
  // 超归档 TTL 的 runs-archive/ 目录。必须在 claimLoop 之前调用；只删 mtime 超过保留期的目录
  // ——崩溃后待 resume re-claim 的 run 目录 mtime 新鲜必然保留（race 推导见 runner/lib/run-data.js 头注释）。
  sweepRunDataDir({
    home: CFG.home,
    ttlHours: CFG.runDataTtlHours,
    archiveTtlHours: CFG.archiveTtlHours,
    workerUid: CFG.workerUid,
    workerGid: CFG.workerGid,
    log,
  });

  const sse = openSse();

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  const sseTask = sse.run(); // 后台运行，不 await——SSE 流由 portal 主动关闭，token 吊销后流不会断
  // （评审 PR#23 reviewer M1：不能把它挂进 Promise.all，否则 revoke 后 agentd 永不退出）。
  // issue #79：冷启动 gate——首次心跳成功（models 下行就位）后才放行 claimLoop；
  // 心跳持续故障按 hbInitMaxWaitMs 超时兜底放行（warn，走占位回退），不阻塞启动。
  await initialHeartbeatGate();
  await Promise.all([claimLoop(), heartbeatLoop(), gitLightLoop(), portSweepLoop()]);
  // 两个决策循环返回（正常退出/revoke/token_revoked）即收敛退出，残留流由 process.exit 关断。
  sse.stop();
  void sseTask;
  // 审计 #34 F-A（major）：不能盲退——先 drain（等 worker 真退出、deadline 后强杀）
  // 再退出，否则：① abortRun 的 5s SIGKILL timer 随进程消失 → 挂住的 worker 进程组残留；
  // ② onWorkerExit 不跑 → cleanupRun 不跑 → capacity 不释放、run 数据目录残留（D8 修订后
  //    项目目录是用户资产，本就无 worktree 清理义务）。
  const drained = await drainRuns([...state.runs.values()], { kill: killProcessGroup, log: (m, e) => log('warn', m, e) });
  // 顺序（评审 A 定向复核）：必须**先 drain runs 再等补报**——onWorkerExit 在 drain 期间才把新的补报
  // 放进 pendingReports；反序（先等补报）会漏掉这一批，drainRuns 返回后立即 exit 即截断 PUT。
  await drainPendingReports();
  log('info', 'agentd exiting', { revoke: state.revokeReason, drained: drained.drained, pending: drained.pending });
  process.exit(0);
}

// 仅直接执行（`node agentd.js` / 容器入口）时启动主循环；被测试 import 时不启动。
const isDirectRun = typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  main().catch(async (err) => {
    log('error', 'agentd fatal', { err: String(err?.stack ?? err) });
    // 审计 #34 评审 A（major）：fatal 可能发生在 worker 已启动之后——与正常退出同等要求：
    // 先给未完成的补报留时间，再 drain worker（短 deadline：已是异常路径，不拖长容器退出）。
    await drainRuns([...state.runs.values()], {
      deadlineMs: 3000, killGraceMs: 1000, kill: killProcessGroup, log: (m, e) => log('warn', m, e),
    }).catch(() => {});
    await drainPendingReports(1000).catch(() => {}); // 同上：drain 期间才产生的新补报
    process.exit(1);
  });
}

// 测试导出（issue #64：终态清场路径的捕获触发用 node:test + stub fetch 覆盖；非对外契约）。
// issue #79：initialHeartbeatGate/state 供冷启动顺序单测注入桩断言（非对外契约）。
// P5：resolveRunCwd 供 cwd 解析/回退语义单测；testConfig 仅暴露 capacity 默认值断言（非对外契约）。
/** #1314 S5：解析子容量旋钮的**取值**（由调用点传入 `process.env.ERIX_AGENTD_CHILD_CAPACITY || process.env.ERIX_DELEGATE_MAX`，
 *  回落已在调用点完成，这里只管校验）。只接受**非负安全整数**；其它（NaN / 小数 / 负数 / 非数字串）一律
 *  回落 2——否则 `count + reserved >= NaN` 恒 false 会令容量闸形同虚设（无限起子）。`0` 合法。纯函数，便于行为测。
 *  注：读形必须留在调用点的 `process.env.*` 字面量上（env 扫描器只认 `process.env.`，参数成员 `env.X` 认不到）。*/
function parseChildCapacity(raw) {
  const n = raw === undefined || raw === null || raw === '' ? 2 : Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : 2;
}

export {
  onWorkerFinished, onWorkerExit, initialHeartbeatGate, state, handleStoreRequest,
  // issue #1288：子会话身份与终态收敛（`deps.request` 可注入假 HTTP，同 handleStoreRequest 的口径）。
  subagentRunRequest, requestSubagentTicket, startSubagentWorker, replyToParent, makeRunCtx as testMakeRunCtx,
  // issue #1303 T9：脱离式后台子的三个单测可见面（非对外契约）：立即 ack、终态写名册、跨进程取消。
  sendDetachedAck, reportDetachedChildTerminal, subagentCancelRequest,
  // issue #1304 M3 T11a：delegate 控制面读 DB 的 agentd 转发入口（`deps.request` 可注入假 HTTP，同上口径）。
  subagentControlRequest,
  // issue #1303（评审 #1322）：宿主权威终止归一（portal/roster/回父共用的单一真相）供单测直接驱动。
  hostAuthoritativeChildReason, subagentExitCode,
  // issue #1303（评审 #1322 四轮）：错误码→termination 唯一归一表（timeout 家族→引擎合法值 aborted）。
  rosterTerminationForCode,
  // issue #1303（评审 #1322 P1-2）：关停清重试 timer 的入口（供单测直接驱动，免跑真 shutdown()/process.exit）。
  clearDetachedRetryTimers,
  // issue #1303（评审 #1322 三轮）：关停入口本身（供单测驱动验证 shutdown() 真调用清理）。
  shutdown,
  // issue #1301 复核：级联停前台子的入口（abortRun）是单测可见面（非对外契约）。
  abortRun,
  // #1314 B5：子行终结入口（旧 portal/parent_gone/各种早退都走它）。
  failChildRowBestEffort,
  // 子租约裁决的两条入口都在这个消息处理器里（评审 #4 的判据要驱动真消息）。
  onWorkerMessage,
  resolveRunCwd, buildWorkerEnv, CFG as testConfig, parseChildCapacity,
  // issue #1290：worker spawn 规格（argv 纯函数，就地 `export function buildWorkerSpawn`）与 spawn
  // 失败的单次清场，均为单测可见面（非对外契约）。
  failWorkerSpawn,
  // issue #288：watchdog 巡检 / shell 子进程组账本 / 启动不变式，均为**单测可见面**（非对外契约）。
  sweepWatchdog, killShellChildGroups, applyShellLiveness, warnIfWatchdogBelowShellMax, makeRunCtx,
  // 切片 3：MCP 侧的代理（目录 + 平台调用）与 shell 侧同一批测试入口。
  killChildGroups, mcpCatalogResponse, mcpPlatformCallResponse,
  // 切片 8：端口 claim runner 工具的 agentd 代发（`deps.request` 可注入假 HTTP，同 mcp 口径）。
  portToolsCallResponse,
  // 「代 worker 取配置」的**承重项是 token**，所以必须能让单测注入假 fetch 验一遍请求头。
  internalRequest as testInternalRequest,
  // issue #1275：git-light 采集侧的单测可见面（非对外契约）。函数本身就地 `export function`，
  // 这里只补三个模块内常量（不上对外契约，只是让单测能钉“超时/上限不是随手写的数”）。
  GIT_LIGHT_PATH, GIT_LIGHT_SCAN_TIMEOUT_MS, GIT_LIGHT_SCAN_MAX_STDOUT_BYTES, GIT_LIGHT_INTERVAL_MS, gitLightLoop,
  // application-shelf 切片 8：端口清扫的单测可见面已在就地 `export function`（applyHeartbeatPortClaims /
  // drainPortSweepEvents / portClaimsView / portSweepOnce），这里只需补内部循环名供注入。
  portSweepLoop,
  // issue #500：`withRetry` 的重试判据是 `err instanceof InternalError && err.retryable`，
  // 所以「有限重试」那条用例必须能造**真**实例（造一个只长得像的错误对象会被判成不可重试 ⇒ 假绿）。
  InternalError,
};
