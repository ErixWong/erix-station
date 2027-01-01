// portal/src/agent-run.js —— 外部 Agent 能力的 **portal 执行器核心**（issue #1362 切片 3a，§5.1–§5.7）。
//
// 消费 `runs.executor='portal'` 的 queued run：in-process 队列 + 并发上限拾取（DB 是真相，单副本），
// 标 `running`，用 `node:worker_threads` Worker（`resourceLimits` heap 上限）跑 `runToolLoop`。
//
// ── store 落主线程、经 IPC 驱动（§5.5/§5.7/§6.6，取舍写清）─────────────────────────────
// pg client 不能跨 Worker 结构化克隆共享。两条可选路线：
//   (A) Worker 自开一个 pg 池当 store —— 每 run 多一条连接、且 heap 上限的隔离意义被 pg 池削弱；
//   (B) **store 落主线程、Worker 经 MessagePort 异步 RPC 驱动**（本实现）。
// 选 B 的理由：① §6.6「单写者 = portal 执行器」——所有 DB 写收敛到主线程一处（seq 分配、run_end、
// usage_ledger、终态全在主线程）；② 单 pg 池，不在 Worker 里每 run 开新连接（heap 上限才真正约束
// LLM/tool-loop 的内存，而不是被连接池稀释）；③ portal 是唯一 seq 分配者。代价：store 调用是
// MessagePort 异步往返——但 store 面本就是异步契约（`agent-store.js` 全 async），往返不改变语义。
//
// ── 与其它模块的边界 ──────────────────────────────────────────────────────────────────
//   · 事件 sink：durable 事件写 `run_events`（`allocSeq` 发号，portal 是唯一 seq 分配者、唯一 run_end
//     写者）；stream 碎片（`eventTierOf === EVENT_TIER_STREAM`）只经 `notifySessionEvents` 推 SSE、不落库。
//   · 终态收敛：复用 `internal.js#convergeTerminalState`（与容器路径共享同一份 runs/usage_ledger/
//     run_end/锚点实现），容器专属的 run_queue/claim 逻辑由 `runQueueStatus:null` 跳过。
//   · 取消：轮询/直连发现 `status='cancelling'` ⇒ 向 Worker 发 `abort`；`runToolLoop` 走
//     `termination.reason='aborted'` ⇒ 终态记 `finished` + aborted（§5.3 item 5）。
//   · 超时：per-run wall timeout（`options.wallTimeoutMs`，无新 env 旋钮）⇒ abort + `failed` + timeout error。
//   · 崩溃：Worker `exit` 非 0 且未收到 terminal ⇒ `failed` + `worker_crashed`。
//   · 恢复：启动 `recoverPortalRuns` 把无 live Worker 的遗留 run 标 `failed(portal_restarted)`；周期 backstop
//     sweep 兜 running 崩溃 / cancel 已完成；优雅关闭 abort + settle in-flight（§5.3 item 8–9）。
//   · 3b（本片）：caller 工具中继——`pickup` 取 `runs.tool_snapshot`，裁剪后随 init 下发给 Worker；
//     Worker 的 `tool_call` 由 `agent-tools.js` 落「pending 行 + 同 seq 事件 + 审计」并等 §2.18.7 的结果，
//     回带成 `tool_result`。超时/取消/崩溃 ⇒ 该 run 的 pending 一律收敛 `cancelled`（§6.3/§6.6）。
import { Worker } from 'node:worker_threads';
import { EVENT_TIER_STREAM, eventTierOf } from 'erix-agent';

import { createAgentStore } from './agent-store.js';
import { resolveAgentProviderConfig } from './agent-provider.js';
import { allocSeq } from './seq.js';
import { convergeTerminalState, notifySessionEvents } from './internal.js';
import { partialOutputs } from './run-partial-buffer.js'; // 缺口#4：stream 档正文的进程内缓冲（与容器 finishRun 同口径）
import { sanitizeToolDeclarations, createToolRelay, markPendingCallsCancelledTx, insertToolResultLedgerTx, notifyToolResultSettled, DEFAULT_TOOL_TIMEOUT_MS } from './agent-tools.js'; // #1362 切片 3b：caller 工具中继（3c-2 另用它的唤醒入口）
import { audit as auditLog } from './auth.js'; // #1362 3c-2：取消在途 run 的审计（站内口径：变更与账同事务）

const WORKER_URL = new URL('./agent-run-worker.js', import.meta.url);

// 合理默认（无新 env 旋钮；测试经 options 注入覆盖）。并发上限是进程内、单副本假设。
const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_POLL_INTERVAL_MS = 2000;
const DEFAULT_WALL_TIMEOUT_MS = 30 * 60 * 1000;          // 30min wall timeout（长 run 兜底）
const DEFAULT_MAX_OLD_GEN_MB = 512;                       // Worker heap 上限
const SHUTDOWN_GRACE_MS = 3000;

// Worker → portal 消息 type / portal → Worker 消息 type（§5.7）。
const MSG = Object.freeze({
  STORE: 'store', STORE_RESULT: 'store_result', EVENT: 'event',
  TOOL_CALL: 'tool_call', TOOL_RESULT: 'tool_result',
  TERMINAL: 'terminal', ABORT: 'abort', SHUTDOWN: 'shutdown',
});

const TERMINAL_RUN_STATES = new Set(['finished', 'failed']);

/** run 是否已终态（status 落在 finished/failed）。 */
function isTerminalStatus(status) {
  return TERMINAL_RUN_STATES.has(status);
}

/** 从引擎 termination/状态裁决 portal 终态：failed 类 ⇒ failed，其余（含 aborted）⇒ finished（§5.3 item 5）。 */
function decideOutcome(termination, reportedStatus) {
  if (reportedStatus === 'failed') return 'failed';
  const reason = termination && typeof termination === 'object' ? termination.reason : undefined;
  if (reason === 'failed') return 'failed';
  return 'finished';
}

/**
 * 建一个 portal 执行器。返回 `{ start, stop, done, tick, requestCancel, activeCount, recoverOnStart }`，
 * 其中 `stop()` + `done` 对齐 `cli.js` 的 loop 关停约定（缺 `done` 者被 gracefulShutdown 跳过）。
 *
 * @param {object} opts
 * @param {{connect:Function,query:Function}} opts.pool pg 池（真相）
 * @param {string} [opts.gatewayUrl] LLM 数据面 base URL（provider init 用；缺省回落默认数据面地址）
 * @param {(init:object, h:{onMessage:Function,onExit:Function})=>{postMessage:Function,terminate:Function}} [opts.spawnWorker] Worker 起法（测试注入 fake）
 * @param {number} [opts.concurrency] 并发上限
 * @param {number} [opts.pollIntervalMs] 拾取/取消/backstop 轮询间隔
 * @param {number} [opts.wallTimeoutMs] per-run wall timeout
 * @param {number} [opts.maxOldGenerationSizeMb] Worker heap 上限
 * @param {number} [opts.toolTimeoutMs] 单次 caller 工具调用等结果上限（默认 60s，§6.3；**不是** env 旋钮）
 * @param {number} [opts.toolPollMs] 等结果的兜底轮询间隔（测试用）
 * @param {object} [opts.toolRelay] 中继实例（测试注入；缺省由本执行器用同一 pool 建）
 * @param {boolean} [opts.recoverOnBoot] start() 内是否先跑一次 recoverPortalRuns（生产 true、单测 false）
 * @param {object} [opts.timers] 可注入 {setInterval,clearInterval,setTimeout,clearTimeout}
 * @param {Function} [opts.notify] 事件推送（默认 notifySessionEvents）
 * @param {object} [opts.log]
 */
export function createPortalRunExecutor(opts = {}) {
  const {
    pool,
    gatewayUrl,
    concurrency = DEFAULT_MAX_CONCURRENCY,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    wallTimeoutMs = DEFAULT_WALL_TIMEOUT_MS,
    maxOldGenerationSizeMb = DEFAULT_MAX_OLD_GEN_MB,
    recoverOnBoot = false,
    log = console,
  } = opts;
  const spawnWorker = opts.spawnWorker ?? defaultSpawnWorker;
  const notify = opts.notify ?? notifySessionEvents;
  const timers = opts.timers ?? {
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (id) => clearInterval(id),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (id) => clearTimeout(id),
  };
  // caller 工具中继（3b）：等待中的调用不占 live/并发额度，但**必须**在 run 终态前收敛（见 cancelPendingToolCalls）。
  // `timers` 复用执行器同一个注入时钟（假时钟测试里 abort/超时的调度口径与 run 一致）。
  const toolRelay = opts.toolRelay ?? createToolRelay({
    pool, log, notify, timers,
    toolTimeoutMs: opts.toolTimeoutMs,
    pollMs: opts.toolPollMs,
  });

  const store = createAgentStore(pool); // 主线程唯一 store（key=sessionId 每次调用传）
  /** @type {Map<string,{sessionId:string,userId:string,handle:object,abortSent:boolean,finalizing:boolean,timer:object|null,finalized:boolean}>} */
  const live = new Map();
  let stopping = false;
  let intervalId = null;
  let resolveDone = null;
  const done = new Promise((resolve) => { resolveDone = resolve; });

  // ── 终态收敛（复用共享事务；portal 无 run_queue）──────────────────────────────────
  async function finalizeTerminal(runId, { sessionId, userId, state, termination, usage, rounds, error, finalText, finalTextFallback, textualizedToolCall }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const cur = await client.query(`SELECT id, status FROM runs WHERE id = $1 FOR UPDATE`, [runId]);
      const row = cur.rows[0];
      if (!row || isTerminalStatus(row.status)) {
        await client.query('COMMIT');
        return null; // 幂等：已终态/不存在 ⇒ 迟到上报丢弃
      }
      const storedTermination = finalTextFallback && termination && typeof termination === 'object'
        ? { ...termination, finalTextFallback: true }
        : termination;
      // §6.3/§6.6：任何经本函数写下的终态都顺手收敛该 run 的 pending caller 工具调用。
      // 位置在三件事之间，每一件都是有意的：
      //   ① 已持有 runs 锁 ⇒ 锁序仍是 runs → chat_sessions（与容器路径/reaper 同序，不新增死锁面）；
      //   ② 在 converge 之前 ⇒ 取消事件的 seq 天然排在 `run_end` 之前；
      //   ③ 写在收敛里而不是各调用点 ⇒ backstop 扫到、Worker 崩了、优雅关闭这几条**没有别的挂钩点**
      //      的路径也一定覆盖；漏一次就是行永久 pending + SSE 每次重连都补发一条死调用。
      const { toolEvents } = await cancelPendingCallsInTx(client, { sessionId, runId, userId });
      const { runEndSeq, runEndPayload, textualizedEvent } = await convergeTerminalState(client, {
        runId, sessionId, userId, state,
        storedTermination,
        usage: usage ?? null,
        rounds: rounds ?? 0,
        error: error ?? null,
        attempt: 1,                 // portal 无 run_queue：单 attempt
        runQueueStatus: null,       // 跳 run_queue 收敛
        finalText: typeof finalText === 'string' ? finalText : '',
        textualizedToolCall: textualizedToolCall === true,
        rawToolCallMarker: null,
      });
      await client.query('COMMIT');
      const events = [];
      // 工具取消事件先推（seq 比 run_end 小 ⇒ 与账本同序）。
      events.push(...toolEvents);
      if (textualizedEvent) events.push(textualizedEvent);
      events.push({ seq: runEndSeq, ts: new Date().toISOString(), run_id: runId, type: 'run_end', payload: runEndPayload });
      try { notify(sessionId, events); } catch { /* 尽力推送 */ }
      return { runEndSeq, runEndPayload };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      log.warn?.(`[agent-run] finalize ${runId} 失败：${err?.message ?? err}`);
      return null;
    } finally {
      client.release();
    }
  }

  /**
   * 在**调用方的事务里**收敛该 run 的 pending 中继：CAS `pending → cancelled` + 审计（行变更在哪、
   * 账就记在哪）+ 每条补一条 `agent_tool_result` 事件（`audit:false`，不重记）。
   * 调用方必须已持 runs 锁（锁序 runs → chat_sessions）。@returns {Promise<{cancelled:Array,toolEvents:Array}>}
   */
  async function cancelPendingCallsInTx(client, { sessionId, runId, userId, detail = 'run reached its terminal state before the caller answered' }) {
    const cancelled = await markPendingCallsCancelledTx(client, { sessionId, runId, actorId: userId, detail });
    const toolEvents = [];
    for (const call of cancelled) {
      const t = await insertToolResultLedgerTx(client, { sessionId, runId, callId: call.call_id, status: 'cancelled', ok: false, audit: false });
      toolEvents.push({ seq: t.seq, ts: t.ts, run_id: runId, type: 'agent_tool_result', payload: t.payload });
    }
    return { cancelled, toolEvents };
  }

  // ── 事件 sink：stream 只推 SSE、durable 写 run_events（portal 是唯一 seq 分配者）──────
  const durableCounter = new Map(); // runId → seq for client_event_id
  async function handleEvent(runId, sessionId, event) {
    if (!event || typeof event.type !== 'string') return;
    if (eventTierOf(event.type) === EVENT_TIER_STREAM) {
      // 喂 partial-output 缓冲（口径照 internal.js U3）：observe 返回真 = 该碎片确实计入正文/推理（按重投去重）
      // ⇒ 才转发 SSE；取消/崩溃在 round_end 前也能从缓冲拿已流出的半截正文写进 run_end.partial_text。
      let applied = false;
      try { applied = partialOutputs.observe(runId, { type: event.type, payload: event.payload ?? {}, session_id: sessionId }); } catch { /* 尽力 */ }
      if (applied) {
        try {
          notify(sessionId, [{ seq: null, ts: new Date().toISOString(), run_id: runId, type: event.type, payload: event.payload ?? {} }]);
        } catch { /* 尽力 */ }
      }
      return;
    }
    const seqNo = (durableCounter.get(runId) ?? 0) + 1;
    durableCounter.set(runId, seqNo);
    const clientEventId = event.client_event_id ?? `${runId}:ev:${seqNo}`;
    const client = await pool.connect();
    try {
      const seq = await allocSeq(client, sessionId);
      const ins = await client.query(
        `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
         VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now()))
         ON CONFLICT (run_id, client_event_id) DO NOTHING
         RETURNING id`,
        [runId, sessionId, seq, clientEventId, event.type, JSON.stringify(event.payload ?? {}), event.ts ?? null],
      );
      if (ins.rows.length > 0) {
        try { notify(sessionId, [{ seq, ts: (event.ts ?? new Date().toISOString()), run_id: runId, type: event.type, payload: event.payload ?? {} }]); } catch { /* 尽力 */ }
        // partial 缓冲轮边界（口径照 internal.js:1707/1714）：durable round_start 带 seq 建轮起点、
        // round_end 清正文槽（防已完成轮正文再被 runEndPartialKeys 重写一遍 ⇒ 界面重复一轮）。
        try {
          if (event.type === 'round_start') partialOutputs.observe(runId, { type: 'round_start', payload: event.payload ?? {}, seq, session_id: sessionId });
          else if (event.type === 'round_end') partialOutputs.closeRound(runId);
        } catch { /* 尽力 */ }
      }
    } catch (err) {
      log.warn?.(`[agent-run] durable event ${runId}/${event.type} 失败：${err?.message ?? err}`);
    } finally {
      client.release();
    }
  }

  // ── Worker 消息分发 ───────────────────────────────────────────────────────────────
  // 每 run 一条串行 promise 链：Worker postMessage 先 event 后 terminal，若各自 async 并发，
  // `handleEvent`（DB 写）与 `onWorkerTerminal`（终态事务/run_end）可能乱序 ⇒ run_end 先于前面的事件
  // 落库。所有消息与 exit 都排到 `entry.chain` 后，按到达顺序逐条处理（不依赖调用方 await）。
  function enqueue(runId, task) {
    const entry = live.get(runId);
    if (!entry) return Promise.resolve(); // 已 settle ⇒ 迟到消息丢弃（终态幂等另由 finalize 兜）
    entry.chain = entry.chain.then(task).catch(() => {});
    return entry.chain; // 返回新链尾：真实 Worker 忽略，单测 `await emit(...)` 可等队列排空。
  }

  function makeMessageHandler(runId) {
    return (msg) => {
      if (!msg || typeof msg !== 'object') return Promise.resolve();
      return enqueue(runId, () => dispatchMessage(runId, msg));
    };
  }

  async function dispatchMessage(runId, msg) {
    const entry = live.get(runId);
    if (!entry) return;
    if (msg.type === MSG.STORE) {
      await replyStore(runId, msg);
      return;
    }
    if (msg.type === MSG.EVENT) {
      await handleEvent(runId, entry.sessionId, msg.event);
      return;
    }
    if (msg.type === MSG.TOOL_CALL) {
      // 3b：caller 工具中继（见 handleToolCall）——故意不进 entry.chain 串行链：
      // 等结果最长 60s，排在链上会把 Worker 的主线程 DB 通道（store 代理）与事件上报全顶住。
      handleToolCall(runId, msg);
      return;
    }
    if (msg.type === MSG.TERMINAL) {
      await onWorkerTerminal(runId, msg);
      return;
    }
  }

  /**
   * 一次 caller 工具调用的中继（§6.2）：落账 → 等结果 → 按 callId 回带 Worker。
   *
   * 两个故意：
   *   · **不进 `entry.chain` 串行链**（见 dispatchMessage）：结果按 callId 配对，不依赖频道顺序。
   *   · **中继抛错不弄死 run**：回一条结构化 tool-error，模型下一轮自己处理（§6.3 与工具超时同口径）。
   */
  async function handleToolCall(runId, msg) {
    const entry = live.get(runId);
    if (!entry) return;
    const callId = typeof msg?.callId === 'string' ? msg.callId : '';
    let result;
    try {
      result = await toolRelay.relayCall({
        sessionId: entry.sessionId,
        runId,
        actorId: entry.userId, // 审计 actor：工具是替会话属主调的（中继自 Worker 上报，无 token 请求体可取）
        name: typeof msg?.name === 'string' ? msg.name : '',
        args: msg?.args ?? {},
      });
    } catch (err) {
      log.warn?.(`[agent-run] 工具中继异常 ${runId}/${callId}：${err?.message ?? err}`);
      result = {
        ok: false,
        error: { name: err?.name ?? 'Error', message: String(err?.message ?? err), code: err?.code ?? 'tool_relay_failed', retryable: false },
        // §5.7：失败回包必带 `status`（中继自己抛错 = 工具错误，不是超时也不是本次被取消）。
        status: 'error',
      };
    }
    // 回带时 run 可能已 settle（终态已收敛）——那时 `live` 里没有 entry，结果就丢掉（账已落，
    // caller 的回带仍会被结果端点正常接住；不往已 terminate 的 Worker 发）。
    try {
      live.get(runId)?.handle?.postMessage?.({ type: MSG.TOOL_RESULT, callId, ...result });
    } catch { /* Worker 已终止：结果没人收 */ }
  }

  /**
   * 仅供 `stopLiveRun` 用（那条路径的终态是**别人**写的，本进程的 finalizeTerminal 不会跑）：经中继
   * 自己开事务收敛 pending（fire-and-forget：那边 DB 已终态，本进程不等它）。其余终态路径的收敛已
   * 内置在 finalizeTerminal 的事务里（那处才能把取消事件的 seq 排在 run_end 之前）。
   */
  async function cancelPendingToolCalls(runId, entry, detail) {
    try {
      await toolRelay.cancelPending({ sessionId: entry.sessionId, runId, actorId: entry.userId, detail });
    } catch (err) {
      log.warn?.(`[agent-run] 取消 pending 工具调用失败 ${runId}：${err?.message ?? err}`);
    }
  }

  async function replyStore(runId, msg) {
    const entry = live.get(runId);
    const handle = entry?.handle;
    try {
      const method = msg.method;
      const fn = store[method];
      if (typeof fn !== 'function') throw Object.assign(new Error(`unknown store method: ${method}`), { code: 'store_method' });
      const result = await fn.apply(store, msg.args ?? []);
      handle?.postMessage?.({ type: MSG.STORE_RESULT, requestId: msg.requestId, ok: true, result });
    } catch (err) {
      handle?.postMessage?.({
        type: MSG.STORE_RESULT, requestId: msg.requestId, ok: false,
        error: { name: err?.name ?? 'Error', message: String(err?.message ?? err), code: err?.code ?? 'store_error' },
      });
    }
  }

  async function onWorkerTerminal(runId, msg) {
    const entry = live.get(runId);
    if (!entry) return;
    clearWallTimer(entry);
    const state = decideOutcome(msg.termination, msg.status);
    const error = state === 'failed'
      ? (msg.error ?? { code: 'run_failed', message: 'run failed', retryable: false })
      : (msg.error ?? null);
    entry.finalizing = true;
    await finalizeTerminal(runId, {
      sessionId: entry.sessionId, userId: entry.userId, state,
      termination: msg.termination ?? { reason: 'end_turn' },
      usage: msg.usage, rounds: msg.rounds, error,
      finalText: msg.finalText, finalTextFallback: msg.finalTextFallback, textualizedToolCall: msg.textualizedToolCall,
    });
    settleRun(runId, { terminateWorker: true });
  }

  async function onWorkerExit(runId, { code }) {
    const entry = live.get(runId);
    if (!entry || entry.finalizing || entry.finalized) { settleRun(runId); return; }
    clearWallTimer(entry);
    // 崩溃：未收到 terminal 就退出 ⇒ failed(worker_crashed)。
    entry.finalizing = true;
    await finalizeTerminal(runId, {
      sessionId: entry.sessionId, userId: entry.userId, state: 'failed',
      termination: { reason: 'worker_crashed' },
      usage: null, rounds: 0,
      error: { code: 'worker_crashed', message: `worker exited (code ${code})`, retryable: false },
      finalText: '', finalTextFallback: false, textualizedToolCall: false,
    });
    settleRun(runId);
  }

  function clearWallTimer(entry) {
    if (entry.timer) { timers.clearTimeout(entry.timer); entry.timer = null; }
  }

  function settleRun(runId, { terminateWorker = false } = {}) {
    const entry = live.get(runId);
    if (!entry) return;
    clearWallTimer(entry);
    entry.finalized = true;
    live.delete(runId);
    durableCounter.delete(runId);
    try { partialOutputs.drop(runId); } catch { /* 尽力：内存缓冲回收 */ } // 缺口#4：finalize 已读过缓冲 ⇒ 此处统一释放（所有终态路径共用）
    if (terminateWorker) { Promise.resolve(entry.handle?.terminate?.()).catch(() => {}); }
    maybeResolveDone();
  }

  // ── per-run wall timeout ──────────────────────────────────────────────────────────
  function armWallTimer(runId) {
    const entry = live.get(runId);
    if (!entry || !Number.isFinite(wallTimeoutMs) || wallTimeoutMs <= 0) return;
    entry.timer = timers.setTimeout(() => onWallTimeout(runId), wallTimeoutMs);
    if (typeof entry.timer?.unref === 'function') entry.timer.unref();
  }

  async function onWallTimeout(runId) {
    const entry = live.get(runId);
    if (!entry || entry.finalizing || entry.finalized) return;
    entry.abortSent = true;
    entry.finalizing = true;
    try { entry.handle?.postMessage?.({ type: MSG.ABORT }); } catch { /* 忽略 */ }
    await finalizeTerminal(runId, {
      sessionId: entry.sessionId, userId: entry.userId, state: 'failed',
      termination: { reason: 'timeout' },
      usage: null, rounds: 0,
      error: { code: 'timeout', message: `run exceeded wall timeout (${wallTimeoutMs}ms)`, retryable: false },
      finalText: '', finalTextFallback: false, textualizedToolCall: false,
    });
    settleRun(runId, { terminateWorker: true });
  }

  // ── 取消 ───────────────────────────────────────────────────────────────────────────
  function requestCancel(runId) {
    const entry = live.get(runId);
    if (!entry || entry.abortSent) return;
    entry.abortSent = true; // 占位阶段 handle 可能为 null：先标记待发，`startWorker` 挂上 handle 后会补发 abort（评审 P1）。
    try { entry.handle?.postMessage?.({ type: MSG.ABORT }); } catch { /* 忽略 */ }
  }

  // 缺口#2：DB 已被外部（offboardUser/provisioner）标为终态，但本进程还有 live Worker ⇒ 停掉它：
  // 发 abort + terminate + settleRun（**不再 finalize**——run_end 已由 provisioner 写过，不能双写）。
  function stopLiveRun(runId) {
    const entry = live.get(runId);
    if (!entry || entry.finalizing || entry.finalized) return;
    entry.finalizing = true;
    clearWallTimer(entry);
    // 不等：本函数是 tick 里的 fire-and-forget，而 DB 已终态（offboard/reaper 写过 run_end）。
    // pending 中继仍要收敛（否则行永远好不了、caller 永远能回带），只是它的 `agent_tool_result`
    // 事件 seq 会落在别人写的 run_end 之后 —— 可接受：那边本来就不是本进程写的终态。
    cancelPendingToolCalls(runId, entry, 'run was terminated by another writer (offboard / reaper)');
    try { entry.handle?.postMessage?.({ type: MSG.ABORT }); } catch { /* 忽略 */ }
    settleRun(runId, { terminateWorker: true }); // settleRun 内 drop partial 缓冲
  }

  // ── 拾取 queued run ────────────────────────────────────────────────────────────────
  async function pickup() {
    const capacity = concurrency - live.size;
    if (capacity <= 0) return;
    const res = await pool.query(
      `SELECT r.id, r.session_id, cs.user_id, r.tool_snapshot
         FROM runs r
         JOIN chat_sessions cs ON cs.id = r.session_id
         -- #1362 3c-2（评审 cp-2701020232-tmy58q）：**拾取这一侧自己安全**——已吊销（或令牌行已失踪）
         -- 的 agent_api 会话不拾取。不能只靠兜底扫：它每拍有 LIMIT（默认 100），超出额度的、以及
         -- 取消事务与兜底置 cancelling 都失败的 queued run，都会在**同一拍**被拾起来白跑一轮 Worker。
         -- 类型：chat_sessions.subject_id 是 text、api_tokens.id 是 uuid ⇒ 只把 uuid 侧 cast 成 text
         --（反向 cast 会被非-uuid 的历史值炸成 22P02）。失踪令牌也算已失效 ⇒ fail-closed 不拾。
         LEFT JOIN api_tokens t ON cs.subject_type = 'agent_api' AND t.id::text = cs.subject_id
        WHERE r.executor = 'portal' AND r.status = 'queued'
          AND NOT (cs.subject_type = 'agent_api' AND (t.id IS NULL OR t.revoked_at IS NOT NULL))
        ORDER BY r.queued_at ASC
        LIMIT $1`,
      [capacity * 3],
    );
    for (const row of res.rows) {
      if (live.size >= concurrency) break;
      if (stopping) break;
      // 单会话不重复：同会话已有 live run ⇒ 跳过（DB 里它排 queued 也先不动）。
      if ([...live.values()].some((e) => e.sessionId === row.session_id)) continue;
      // CAS：queued → running（并发/重入下只有一个赢家）。
      const cas = await pool.query(
        `UPDATE runs SET status = 'running', started_at = now()
          WHERE id = $1 AND executor = 'portal' AND status = 'queued'
          RETURNING id`,
        [row.id],
      );
      if (cas.rows.length === 0) continue;
      await startWorker({ runId: row.id, sessionId: row.session_id, userId: row.user_id, toolSnapshot: row.tool_snapshot });
    }
  }

  async function startWorker({ runId, sessionId, userId, toolSnapshot }) {
    // 缺口#3：CAS 已成功 ⇒ **立刻占位**（handle 待挂），使其计入 live.size/并发上限/backstop 的
    // 「live 持有」与 shutdown 的 drain——否则 provider resolve 期间的重叠 tick 会把它误标 portal_restarted。
    live.set(runId, { sessionId, userId, handle: null, starting: true, abortSent: false, finalizing: false, timer: null, finalized: false, chain: Promise.resolve() });

    const resolveProvider = opts.resolveProvider ?? resolveAgentProviderConfig;
    let providerCfg = null;
    let lookupFailed = false;
    try {
      providerCfg = await resolveProvider(pool, userId, { gatewayUrl });
    } catch (err) {
      lookupFailed = true; // 缺口#5：DB/查询异常 ≠ 未配置 ⇒ 独立错误码（可重试）
      log.warn?.(`[agent-run] provider 查询异常 ${runId}：${err?.message ?? err}`);
    }

    // resolve 期间可能被 stop()/offboard/取消处理掉或已终态 ⇒ 不再起 Worker（占位已被清则直接返回）。
    const entry = live.get(runId);
    if (!entry || entry.finalized) return;

    // 缺口#5：区分「未配置」（null）与「DB 查询异常」（throw）；两者都起不来但是两个不同的错误码。
    const fail = lookupFailed
      ? { code: 'llm_binding_lookup_failed', message: 'failed to read owner LLM binding', retryable: true }
      : (providerCfg ? null : { code: 'llm_not_configured', message: 'owner has no active LLM binding', retryable: false });
    if (fail || stopping) {
      entry.finalizing = true;
      const spec = fail
        ? { state: 'failed', termination: { reason: 'failed' }, error: fail }
        : { state: 'failed', termination: { reason: 'portal_restarted' }, error: { code: 'portal_restarted', message: 'portal shutting down before worker start', retryable: false } };
      await finalizeTerminal(runId, {
        sessionId, userId, state: spec.state,
        termination: spec.termination, usage: null, rounds: 0, error: spec.error,
        finalText: '', finalTextFallback: false, textualizedToolCall: false,
      });
      settleRun(runId);
      return;
    }

    // §6.1/§6.4（3b）：工具面 = 本 run 冻结的 `tool_snapshot` 经裁剪后的引擎声明（空快照 ⇒ 空数组）。
    const init = { runId, sessionId, storeKey: sessionId, provider: providerCfg, toolDeclarations: sanitizeToolDeclarations(toolSnapshot), toolTimeoutMs: Number(toolRelay?.timeoutMs) || DEFAULT_TOOL_TIMEOUT_MS, timeouts: opts.providerTimeouts, resourceLimits: { maxOldGenerationSizeMb } };
    // 缺口(P2)：spawnWorker 同步抛（真 Worker 构造/选项非法）⇒ 不能把 starting 占位留在 live
    // （否则 tick 只 warn、backstop 因在 live 而跳过 ⇒ 永久 running 占并发）。catch 后终态 + 清占位。
    let handle;
    try {
      handle = spawnWorker(init, { onMessage: makeMessageHandler(runId), onExit: (info) => enqueue(runId, () => onWorkerExit(runId, info)) });
    } catch (err) {
      entry.finalizing = true;
      log.warn?.(`[agent-run] spawnWorker 抛 ${runId}：${err?.message ?? err}`);
      await finalizeTerminal(runId, {
        sessionId, userId, state: 'failed', termination: { reason: 'failed' }, usage: null, rounds: 0,
        error: { code: 'worker_spawn_failed', message: String(err?.message ?? err), retryable: false },
        finalText: '', finalTextFallback: false, textualizedToolCall: false,
      });
      settleRun(runId);
      return;
    }
    entry.handle = handle;
    entry.starting = false;
    // 缺口(P1)：resolve 期间取消已到（requestCancel 置了 abortSent 但当时 handle 为 null、abort 没送达），
    // 挂上 handle 后必须立刻补发——否则新 Worker 会跑到底/超时，而后续轮询因 abortSent 已 true 提前 return。
    if (entry.abortSent) { try { entry.handle?.postMessage?.({ type: MSG.ABORT }); } catch { /* 忽略 */ } }
    armWallTimer(runId);
  }

  // ── backstop sweep：running 崩溃 / cancel 已完成（不在 live map）─────────────────────
  async function backstopSweep() {
    const liveIds = [...live.keys()];
    const res = await pool.query(
      `SELECT r.id, r.session_id, cs.user_id, r.status
         FROM runs r
         JOIN chat_sessions cs ON cs.id = r.session_id
        WHERE r.executor = 'portal' AND r.status IN ('running', 'cancelling')`,
    );
    for (const row of res.rows) {
      if (liveIds.includes(row.id)) continue;
      if (row.status === 'cancelling') {
        // 用户已取消但没有（或已失去）Worker ⇒ finished + aborted（§5.3 item 5）。
        await finalizeTerminal(row.id, {
          sessionId: row.session_id, userId: row.user_id, state: 'finished',
          termination: { reason: 'aborted' }, usage: null, rounds: 0, error: null,
          finalText: '', finalTextFallback: false, textualizedToolCall: false,
        });
      } else {
        await finalizeTerminal(row.id, {
          sessionId: row.session_id, userId: row.user_id, state: 'failed',
          termination: { reason: 'portal_restarted' }, usage: null, rounds: 0,
          error: { code: 'portal_restarted', message: 'portal executor lost this run (no live worker)', retryable: false },
          finalText: '', finalTextFallback: false, textualizedToolCall: false,
        });
      }
    }
  }

  // ── 一拍：吊销兜底扫 + 取消信号下发 + 拾取 + backstop ──────────────────────────────────────
  async function tick() {
    // #1362 3c-2（评审 cp-2701020150-hps6de #1）：吊销令牌的兜底扫放在**拾取之前**——否则一个被吊销
    // 令牌的 queued run 会在同一拍被拾起来白跑一轮。幂等 ⇒ 没有吊销时零行零成本（失败只告警：
    // 这一拍没扫成就下一拍，不拖垮取消/拾取/backstop）。
    try {
      const revoked = await cancelRunsOfRevokedTokens(pool, { log });
      if (revoked.length > 0) log.info?.(`[agent-run] 吊销兜底扫收敛 ${revoked.length} 个 run`);
    } catch (err) { log.warn?.(`[agent-run] 吊销兜底扫失败：${err?.message ?? err}`); }
    // 缺口#2：查 live run 的 DB 当前状态——终态（finished/failed）⇒ 已被 provisioner/offboard 终态化但
    // Worker 还活着 ⇒ 停 Worker；cancelling ⇒ 发 abort。不再只盯 cancelling（否则 offboard 后 Worker 继续调 LLM/写事件）。
    if (live.size > 0) {
      try {
        const res = await pool.query(
          `SELECT id, status FROM runs WHERE executor = 'portal' AND id = ANY($1::uuid[])`,
          [[...live.keys()]],
        );
        for (const row of res.rows) {
          if (isTerminalStatus(row.status)) stopLiveRun(row.id);
          else if (row.status === 'cancelling') requestCancel(row.id);
        }
      } catch (err) { log.warn?.(`[agent-run] status poll 失败：${err?.message ?? err}`); }
    }
    await backstopSweep();
    if (!stopping) {
      try { await pickup(); } catch (err) { log.warn?.(`[agent-run] pickup 失败：${err?.message ?? err}`); }
    }
  }

  function maybeResolveDone() {
    if (stopping && live.size === 0 && resolveDone) { const r = resolveDone; resolveDone = null; r(); }
  }

  function start() {
    if (intervalId == null) {
      intervalId = timers.setInterval(() => { tick().catch(() => {}); }, pollIntervalMs);
      if (typeof intervalId?.unref === 'function') intervalId.unref();
    }
    return { stop, done, tick, requestCancel, activeCount: () => live.size };
  }

  async function stop() {
    stopping = true;
    if (intervalId != null) { timers.clearInterval(intervalId); intervalId = null; }
    // abort + settle 在途 run：给每个 Worker 发 abort/shutdown，宽限期内等其 terminal/exit；到点强终态 + terminate。
    const runIds = [...live.keys()];
    for (const id of runIds) {
      const entry = live.get(id);
      if (!entry) continue;
      try { entry.handle?.postMessage?.({ type: MSG.SHUTDOWN }); } catch { /* 忽略 */ }
      try { entry.handle?.postMessage?.({ type: MSG.ABORT }); } catch { /* 忽略 */ }
    }
    // 有界等待：最多 SHUTDOWN_GRACE_MS 让在途 run 收敛；到点仍 live ⇒ 逐条标 portal_restarted。
    await drainWithGrace(runIds);
    for (const id of [...live.keys()]) {
      const entry = live.get(id);
      clearWallTimer(entry);
      await finalizeTerminal(id, {
        sessionId: entry.sessionId, userId: entry.userId, state: 'failed',
        termination: { reason: 'portal_restarted' }, usage: null, rounds: 0,
        error: { code: 'portal_restarted', message: 'portal shutting down with in-flight run', retryable: false },
        finalText: '', finalTextFallback: false, textualizedToolCall: false,
      });
      try { entry.handle?.terminate?.(); } catch { /* 忽略 */ }
      settleRun(id);
    }
    maybeResolveDone();
  }

  async function drainWithGrace(runIds) {
    const grace = Math.max(0, opts.shutdownGraceMs ?? SHUTDOWN_GRACE_MS);
    const startMs = Date.now();
    // 轮询等 live 清空（Worker 处理 abort/shutdown 后经 terminal/exit 触发 settleRun）。
    while (live.size > 0 && Date.now() - startMs < grace) {
      await new Promise((r) => timers.setTimeout(r, 25));
    }
  }

  function activeCount() { return live.size; }

  return {
    start, stop, done, tick, requestCancel, activeCount,
    __toolRelay: toolRelay,
    __live: live, // 测试内省
  };
}

/**
 * 启动孤儿回收：把无 live Worker 的遗留 portal run（进程重启前的 queued/running/cancelling）标
 * `failed(portal_restarted)` + 合成 `run_end`（§5.3 item 9）。在 poll 启动**之前**跑一次。
 * @returns {Promise<number>} 收敛掉的 run 数
 */
export async function recoverPortalRuns(pool, { log = console } = {}) {
  const executor = createPortalRunExecutor({ pool, log });
  const res = await pool.query(
    `SELECT r.id, r.session_id, cs.user_id
       FROM runs r
       JOIN chat_sessions cs ON cs.id = r.session_id
      WHERE r.executor = 'portal' AND r.status IN ('queued', 'running', 'cancelling')`,
  );
  let n = 0;
  for (const row of res.rows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const cur = await client.query(`SELECT status FROM runs WHERE id = $1 FOR UPDATE`, [row.id]);
      if (!cur.rows[0] || isTerminalStatus(cur.rows[0].status)) { await client.query('COMMIT'); continue; }
      // §6.6（#1362 3b）：崩溃恢复也要收敛遗留的 pending 中继——那一行若留在 pending，caller 永远
      // 能回带、SSE 每次重连都会补发一条死调用。已持 runs 锁 ⇒ 锁序仍是 runs → chat_sessions；在
      // converge 之前做 ⇒ 取消事件排在 run_end 之前。启动期没人连着 SSE ⇒ 只落账不推。
      const cancelledCalls = await markPendingCallsCancelledTx(client, {
        sessionId: row.session_id,
        runId: row.id,
        actorId: row.user_id,
        detail: 'portal restarted while a caller tool call was in flight',
      });
      for (const call of cancelledCalls) {
        await insertToolResultLedgerTx(client, { sessionId: row.session_id, runId: row.id, callId: call.call_id, status: 'cancelled', ok: false, audit: false });
      }
      await convergeTerminalState(client, {
        runId: row.id, sessionId: row.session_id, userId: row.user_id, state: 'failed',
        storedTermination: { reason: 'portal_restarted' }, usage: null, rounds: 0,
        error: { code: 'portal_restarted', message: 'portal restarted; in-flight portal run dropped', retryable: false },
        attempt: 1, runQueueStatus: null, finalText: '', textualizedToolCall: false, rawToolCallMarker: null,
      });
      await client.query('COMMIT');
      n += 1;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      log.warn?.(`[agent-run] recover ${row.id} 失败：${err?.message ?? err}`);
    } finally {
      client.release();
    }
  }
  executor.stop().catch(() => {}); // executor 未 start（无 interval），stop 只是收尾
  return n;
}

/**
 * #1362 切片 3c-2（§7.1）：**token 吊销 ⇒ 取消这把令牌名下仍在跑的 portal run**。
 *
 * 为什么必须有它：吊销只是把 `api_tokens.revoked_at` 写上，认证缝按 `revoked_at IS NULL` 查表 ⇒
 * 它挡得住**下一个**请求，挡不住**已经起来**的 run——那个 run 是 portal 进程里的 Worker，不再拿这把
 * 钥匙敲门，于是出现「令牌已吊销、run 还在替它烧 LLM、还在等 caller 回带工具结果」的悬空态。
 * §7.1 要的语义是「立即挡新请求**并**取消在途 run，pending 工具调用置 cancelled」。
 *
 * 作用域精确到**这把令牌**：`chat_sessions.subject_type='agent_api' AND subject_id=$tokenId`（会话就是
 * 按 `session.token.id` 建起来的，§5.2）。容器令牌（`kind='container'`）从不建这种会话 ⇒ 天然不误伤；
 * 用户 disable/offboard 走 `provisioner.js#terminateActiveRuns`（按 user 的另一条路径），两者不重叠。
 *
 * 每 run 一个事务，锁序 `runs → agent_tool_calls/run_events → chat_sessions`（与
 * `finalizeTerminal` / `terminateActiveRuns` / `beginCall` 同序，3b 的真库腿已钉住）：
 *   ① `SELECT ... FOR UPDATE` 锁 run 行——与「正在插 pending」或「正在 finalize」的写者二选一；
 *   ② `markPendingCallsCancelledTx`（CAS pending→cancelled + 审计）+ 每条补一条 `agent_tool_result`
 *      事件（`audit:false`：账已在 ② 记过）。写在 ③ **之前** ⇒ 取消事件的 seq 天然排在 `run_end` 前；
 *   ③ `convergeTerminalState` 落 `finished` + `termination.reason='aborted'`（与 offboard 同一形态，
 *      §5.3 item 5），`run_end` 的 `client_event_id=${runId}:final:run_end` + ON CONFLICT ⇒ 恰一条；
 *   ④ 一条 `agent_api.run_cancelled` 审计（details 只放 id）。
 *
 * **不碰进程内状态**：live Worker 由执行器 tick 的「DB 已终态」检测 `stopLiveRun` 停掉（3a 已有），
 * 所以本函数可以被任意调用方（HTTP handler / 脚本 / 另一个进程）安全调用。
 *
 * 幂等：查不到活跃 run 就什么都不做；重复调用时第二次拿锁看见的已是终态 ⇒ 跳过（`run_end` 另有
 * ON CONFLICT 兜）。失败不向上冒（口径同 `terminateActiveRuns`）：吊销这个安全事实已经提交，
 * 不能因收尾失败被反向推翻。**但不只告警就算完**（评审 cp-2701020150-hps6de #1）：每 run 失败先重试
 * 一次；仍失败则 best-effort 把该 run 置 `cancelling`（`queued` 也进去）——那一格是执行器 tick /
 * backstop 能接手的形状。再加一层：执行器每拍调 `cancelRunsOfRevokedTokens`（本文件下面导出），
 * 所以「HTTP 侧取消彻底失败 / 进程重启 / 调用方崩溃」都不会让被吊销令牌的 run 永远活着。
 *
 * @param {object} pool pg 池
 * @param {object} opts
 * @param {string} opts.tokenId 被吊销的 api_tokens.id（agent_api 会话的 subject_id）
 * @param {string|null} [opts.actorId] 审计 actor（管理员吊销时传管理员 id）；缺省回落 run 属主
 * @param {object} [opts.log]
 * @param {(sessionId:string, events:Array)=>void} [opts.notify] SSE 推送（默认 `notifySessionEvents`）
 * @returns {Promise<Array<{runId:string, sessionId:string, cancelledToolCalls:number}>>} 本次收敛的 run
 */
export async function cancelPortalRunsForToken(pool, { tokenId, actorId = null, log = console, notify = notifySessionEvents } = {}) {
  if (!tokenId) return [];
  // `subject_id` 是 text 列（migration 0075），令牌 id 按字符串比对。
  const found = await pool.query(
    `SELECT r.id, r.session_id, cs.user_id, cs.subject_id AS token_id
       FROM runs r
       JOIN chat_sessions cs ON cs.id = r.session_id
      WHERE cs.subject_type = 'agent_api'
        AND cs.subject_id = $1
        AND r.executor = 'portal'
        AND r.status IN ('queued', 'running', 'cancelling')
      ORDER BY r.queued_at ASC`,
    [String(tokenId)],
  );
  return settleRevokedRunRows(pool, found.rows ?? [], { actorId, log, notify });
}

/**
 * **吊销兜底扫**（#1362 3c-2，评审 cp-2701020150-hps6de #1）：不分令牌，把所有「属主令牌已被吊销」的
 * 活跃 portal run 收敛掉——口径与 `cancelPortalRunsForToken` 逐字同，只是作用域换成「所有已吊销的令牌」。
 *
 * 存在理由：`cancelPortalRunsForToken` 是 HTTP 侧的一次性动作。它失败（DB 抖、连接池取不到连接）、
 * 进程在它之前重启、或吊销走的是另一条路（批量脚本），都不能让被吊销令牌的 run 永远活着。执行器每拍
 * 调一次就做到「最迟下一拍收敛」；幂等使重复扫几乎零成本（收敛后这些行不在活跃集里了）。
 *
 * join 写 `t.id::text = cs.subject_id` 而不是反过来：`subject_id` 是 text 列，把它的值 cast 成 uuid
 * 会被非-uuid 的历史值当场 22P02（join 与谓词求值顺序不由我们保证）。
 *
 * @param {object} pool pg 池
 * @param {object} [opts]
 * @param {string|null} [opts.actorId] 审计 actor；缺省回落 run 属主（兜底扫背后没有管理员）
 * @param {object} [opts.log]
 * @param {(sessionId:string, events:Array)=>void} [opts.notify]
 * @param {number} [opts.limit] 一拍最多处理多少 run（默认 100；多出来的下一拍接着收）
 * @returns {Promise<Array<{runId:string, sessionId:string, cancelledToolCalls:number}>>}
 */
export async function cancelRunsOfRevokedTokens(pool, { actorId = null, log = console, notify = notifySessionEvents, limit = 100 } = {}) {
  const found = await pool.query(
    `SELECT r.id, r.session_id, cs.user_id, cs.subject_id AS token_id
       FROM runs r
       JOIN chat_sessions cs ON cs.id = r.session_id
       JOIN api_tokens t ON t.id::text = cs.subject_id
      WHERE cs.subject_type = 'agent_api'
        AND t.revoked_at IS NOT NULL
        AND r.executor = 'portal'
        AND r.status IN ('queued', 'running', 'cancelling')
      ORDER BY r.queued_at ASC
      LIMIT $1`,
    [limit],
  );
  return settleRevokedRunRows(pool, found.rows ?? [], { actorId, log, notify });
}

/**
 * 逐 run 收敛（两个入口共用）。每行带 `token_id`（审计 details 用）。失败不向上冒，但**不只告警**：
 *   ① 重试一次（同一套事务，重新拿连接——第一次的写已经 ROLLBACK，重试不会双写）；
 *   ② 仍失败 ⇒ best-effort 把该 run 置 `cancelling`（`queued` 也进去），这是执行器 tick / backstop
 *      能接手的形状：拾取只看 `queued` ⇒ 不会再被当新 run 起来；backstop 看见没有 live Worker 的
 *      `cancelling` ⇒ 收 `finished` + `aborted`；有 live Worker 的 ⇒ tick 的先发 abort。
 * 见 `docs/design/agent-api.md` §7.1。
 */
async function settleRevokedRunRows(pool, rows, { actorId = null, log = console, notify = notifySessionEvents } = {}) {
  const settled = [];
  for (const row of rows ?? []) {
    // `done` = 本 run 已经处理完（收敛成功，或拿锁看见已是终态 ⇒ 什么都不用做）。
    let done = false;
    let lastErr = null;
    // 评审 #3：`pool.connect()` 必须在 try **内**——它在循环外时一次连接失败会跳出整循环
    //（后面的 run 一个都不试），而 finally 里的 `client.release()` 还会摸到 undefined。
    for (let attempt = 1; attempt <= 2 && !done; attempt += 1) {
      let client = null;
      try {
        client = await pool.connect();
        await client.query('BEGIN');
        const cur = await client.query(`SELECT status FROM runs WHERE id = $1 FOR UPDATE`, [row.id]);
        if (!cur.rows?.[0] || isTerminalStatus(cur.rows[0].status)) { await client.query('COMMIT'); done = true; continue; }
        // ② 先收敛 pending（②→③ 的先后就是事件顺序：取消结果在 run_end 之前）。
        const cancelledCalls = await markPendingCallsCancelledTx(client, {
          sessionId: row.session_id,
          runId: row.id,
          actorId: actorId ?? row.user_id,
          detail: 'token was revoked while a caller tool call was in flight',
        });
        const toolEvents = [];
        for (const call of cancelledCalls) {
          const t = await insertToolResultLedgerTx(client, { sessionId: row.session_id, runId: row.id, callId: call.call_id, status: 'cancelled', ok: false, audit: false });
          toolEvents.push({ seq: t.seq, ts: t.ts, run_id: row.id, type: 'agent_tool_result', payload: t.payload });
        }
        // ③ 终态：与 offboard 同形态（`finished` + aborted；无 usage/rounds 可取，Worker 侧的用量随
        // 它的终止一起丢，不编数）。live Worker 稍后由 tick 的 terminal 检测停掉。
        const { runEndSeq, runEndPayload } = await convergeTerminalState(client, {
          runId: row.id, sessionId: row.session_id, userId: row.user_id, state: 'finished',
          storedTermination: { reason: 'aborted' }, usage: null, rounds: 0, error: null,
          attempt: 1, runQueueStatus: null, finalText: '', textualizedToolCall: false, rawToolCallMarker: null,
        });
        // ④ 变更与账同事务（details 只放 id，口径同 `agent_api.run_cancelled` 的既有调用点）。
        await auditLog(client, {
          actorId: actorId ?? row.user_id,
          action: 'agent_api.run_cancelled',
          target: row.id,
          details: { session_id: row.session_id, run_id: row.id, token_id: String(row.token_id ?? '') },
        });
        await client.query('COMMIT');
        done = true;
        const events = [...toolEvents, { seq: runEndSeq, ts: new Date().toISOString(), run_id: row.id, type: 'run_end', payload: runEndPayload }];
        try { notify(row.session_id, events); } catch { /* 尽力推送：账已落，重连由 SSE 补发兜 */ }
        // 同进程的等待者也要叫醒（否则它只能等兜底轮询下一轮才发现行已终态；DB 仍是真相，
        // 唤醒只是加速器，口径同 `agent-tools.js#createToolRelay().cancelPending`）。跨进程的等待者没人能推，靠它自己轮询。
        for (const call of cancelledCalls) { try { notifyToolResultSettled(call.call_id); } catch { /* 尽力 */ } }
        settled.push({ runId: row.id, sessionId: row.session_id, cancelledToolCalls: cancelledCalls.length });
      } catch (err) {
        lastErr = err;
        // client 可能是 undefined（connect 就失败了）——这时没有事务要回滚，也没有连接要还。
        if (client) await client.query('ROLLBACK').catch(() => {});
        log.warn?.(`[agent-run] revoke-cancel ${row.id} 第 ${attempt} 次失败：${err?.message ?? err}`);
      } finally {
        client?.release?.();
      }
    }
    // 两次都没收敛 ⇒ 至少把它推到 `cancelling`，让执行器接手（P1：否则 run 永远 active 而没人再试）。
    if (!done) await markRunCancellingBestEffort(pool, row, log, lastErr);
  }
  return settled;
}

/** 取消事务两次都失败后的兜底：把 run 推到 `cancelling`（不写审计——什么也没真的收敛，别造双账）。 */
async function markRunCancellingBestEffort(pool, row, log, lastErr) {
  try {
    const r = await pool.query(
      `UPDATE runs
          SET status = 'cancelling', cancel_requested_at = COALESCE(cancel_requested_at, now())
        WHERE id = $1 AND status IN ('queued', 'running', 'cancelling')`,
      [row.id],
    );
    log.warn?.(`[agent-run] revoke-cancel ${row.id} 两次失败（${lastErr?.message ?? lastErr}）⇒ 已置 cancelling 交给执行器接手（影响 ${r?.rowCount ?? 0} 行）`);
  } catch (err) {
    log.warn?.(`[agent-run] revoke-cancel ${row.id} 连兜底置 cancelling 也失败：${err?.message ?? err}`);
  }
}

/** 默认 Worker 起法：node:worker_threads + resourceLimits heap 上限（§5.1/§5.2）。 */
function defaultSpawnWorker(init, { onMessage, onExit }) {
  const worker = new Worker(WORKER_URL, {
    workerData: init,
    resourceLimits: { maxOldGenerationSizeMb: init?.resourceLimits?.maxOldGenerationSizeMb ?? DEFAULT_MAX_OLD_GEN_MB },
  });
  worker.on('message', onMessage);
  worker.on('error', () => { /* exit 里统一记 worker_crashed */ });
  let onExitCb = onExit;
  worker.on('exit', (code) => { onExitCb?.({ code }); });
  return {
    postMessage: (m) => worker.postMessage(m),
    terminate: async () => { await worker.terminate(); },
  };
}
