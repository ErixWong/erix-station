// portal/src/agent-run-worker.js —— portal 执行器的 **Worker 脚本**（issue #1362 切片 3a，§5.7）。
//
// 由 `agent-run.js` 用 `node:worker_threads` 起（每 run 一个），`workerData` 携带本 run 的 init：
//   { runId, sessionId, storeKey, provider:{baseUrl,apiKey,model}, toolDeclarations:[], timeouts }。
// 职责（只 report、不写库——单写者 = portal 主线程，§6.6）：
//   · 用 `createAgentProvider` 造 provider（api key 只在 Worker 内存，§5.7）；
//   · 用 **store 代理**（把每个 store 方法经 MessagePort 转发主线程、await 回包）跑 `runToolLoop`——
//     pg client 不能跨 Worker 共享，故 store 落主线程（取舍见 `agent-run.js` 头注，§5.7/§6.6）；
//   · 事件经 IPC 上报（碎片/事实由主线程按 `eventTierOf` 分流，Worker 不带 seq——seq 由 portal 分配）；
//   · 收到 `abort` 消息 ⇒ `signal.abort()`：`runToolLoop` 不抛，resolve `termination.reason='aborted'`；
//   · 终态经 `{type:'terminal', ...}` 上报；异常经 `{type:'terminal', status:'failed', ...}` 上报后退出。
//
// 3a 范围已补上 3b：`tools: toolDeclarations`（portal 把 `tool_snapshot` 裁剪后随 init 下发），
// `executeTool` 经 `tool_call`/`tool_result` 消息中继到主线程（§6.2），并行上限 4（§5.7）。

import { parentPort, workerData } from 'node:worker_threads';
import { runToolLoop } from 'erix-agent';
import { createAgentProvider } from './agent-provider.js';

const init = workerData ?? {};
const { runId, storeKey, provider: providerCfg, toolDeclarations = [] } = init;

// ── store 代理：每个方法 → MessagePort 一问一答（主线程是唯一 DB 边）──────────────────
let seqCounter = 0;
const pending = new Map();
function callStore(method, args) {
  return new Promise((resolve, reject) => {
    const requestId = `s${++seqCounter}`;
    pending.set(requestId, { resolve, reject });
    parentPort.postMessage({ type: 'store', requestId, method, args });
  });
}
const STORE_METHODS = [
  'appendRound', 'load', 'loadRawRows', 'appendEvent', 'loadEvents',
  'appendMessage', 'loadMessages', 'appendFold', 'loadFolds',
  'loadByDedupKey', 'loadMaxRound',
  'appendRecoveryRow', 'listRecoveryRows', 'clearRecoveryRows', 'recall',
];
function buildStoreProxy() {
  const store = { __requestIdFromParent: true };
  for (const method of STORE_METHODS) {
    store[method] = (...args) => callStore(method, args);
  }
  return store;
}

// ── abort：主线程发 `abort` ⇒ 断 controller（runToolLoop 走 aborted 终态，不抛）───────
const controller = new AbortController();

// ── 事件上报：不带 seq（主线程分配）；碎片/事实由主线程按 tier 分流──────────────────
function emit(event) {
  parentPort.postMessage({ type: 'event', runId, event });
}

// ── caller 工具中继的 Worker 侧（§5.7/§6.2，切片 3b）────────────────────────────────────
// 引擎调用形状 `{ id, name, input, context, signal }`，结果只认三种规范形：`string` /
// `{ content, metadata?, success? }` / 抛错。本通道只做三件事：把调用经 IPC 转给主线程（那边
// 落账 + 等 caller）、按 callId 等回包、把回包翻成引擎认识的形（失败用 `success:false` 而不是
// 抛错——工具错误不能弄死 run，§6.3）。
//
// 并行上限 4（§5.7）：闸门在 Worker 侧。主线程不为「等」占任何额度（中继不占 live/并发），
// 所以不限并发就是「多少个远端调用同时挂着」的真相——上限留在发起侧才限得住。
//
// 做成**可注入的工厂**（`post` / `timers` / `runId` / 超时都可换）而不是散在模块顶层的闭包：
// 这一段是「并行配对、abort 断等、回包丢了兜一条工具错误」的判据所在，之前只能靠 fake Worker
// 的执行器测试间接触碰，钉不住它自己的分支（评审 cp-2701011744-5p9h4c P2②）。
export const TOOL_PARALLEL_LIMIT = 4;
// 等主线程回包的兜底上限：portal 自己的工具超时（`init.toolTimeoutMs`）+ 一段宽限。
// 超过它就是「回包丢了 / 主线程忘了发」这种 bug 面：给模型一条工具错误比让 run 挂死好。
export const TOOL_REPLY_GRACE_MS = 15_000;

/** 结果正文（已被结果端点按 §6.4 裁到 20KiB）→ 引擎要的 `content`（字符串）。 */
export function toToolContent(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try { return JSON.stringify(value); } catch { return String(value); }
}

/** 工具错误 → 模型看得懂的正文（保留 code，不拼 stack）。 */
export function toToolErrorText(err) {
  if (typeof err === 'string' && err !== '') return err;
  if (err && typeof err === 'object') {
    const message = typeof err.message === 'string' && err.message !== '' ? err.message : 'caller tool call failed';
    const code = typeof err.code === 'string' && err.code !== '' ? err.code : 'tool_error';
    return `${message} (code: ${code})`;
  }
  return err === null || err === undefined ? 'caller tool call failed' : String(err);
}

/**
 * 建一条 Worker→portal 的工具通道。
 * @param {object} opts
 * @param {(msg: object) => void} opts.post 往主线程发一条消息（真 Worker 里是 parentPort.postMessage）
 * @param {string|null} [opts.runId] 随消息带上，主线程按它找 run
 * @param {number} [opts.toolTimeoutMs] portal 侧工具超时；回包兜底上限 = 它 + `TOOL_REPLY_GRACE_MS`
 * @param {number} [opts.limit] 同时在飞的上限（§5.7 缺省 4）
 * @param {{setTimeout?:Function,clearTimeout?:Function}} [opts.timers] 可注入时钟（测试用）
 */
export function createToolChannel({ post, runId = null, toolTimeoutMs = 60_000, limit = TOOL_PARALLEL_LIMIT, timers = globalThis } = {}) {
  if (typeof post !== 'function') throw new TypeError('createToolChannel: post must be a function');
  const replyCeilingMs = Math.max(1, Number(toolTimeoutMs) || 60_000) + TOOL_REPLY_GRACE_MS;
  const maxInFlight = Math.max(1, Number(limit) || TOOL_PARALLEL_LIMIT);
  /** callId → { resolve, reject }（callId = 引擎的 tool_use id，缺省时用本地序号）。 */
  const waiting = new Map();
  let freeSlots = maxInFlight;
  const slotQueue = [];
  let localCallSeq = 0;

  function acquireSlot() {
    if (freeSlots > 0) { freeSlots -= 1; return Promise.resolve(); }
    return new Promise((resolve) => { slotQueue.push(resolve); });
  }
  function releaseSlot() {
    const next = slotQueue.shift();
    if (next) next(); else freeSlots += 1;
  }
  function settle(callId, msg) {
    const waiter = waiting.get(callId);
    if (!waiter) return false; // 找不到等待者 = 已被 abort/兜底结清 ⇒ 丢掉（账在主线程，不重复结）
    waiting.delete(callId);
    waiter.resolve(msg);
    return true;
  }
  function rejectOne(callId, message) {
    const waiter = waiting.get(callId);
    if (!waiter) return;
    waiting.delete(callId);
    waiter.reject(Object.assign(new Error(message), { code: 'tool_aborted' }));
  }

  async function executeTool(options = {}) {
    const { id, name, input, signal } = options ?? {};
    const callId = typeof id === 'string' && id !== '' ? id : `local-${++localCallSeq}`;
    await acquireSlot();
    try {
      if (signal?.aborted) throw Object.assign(new Error('tool call aborted'), { code: 'tool_aborted' });
      const reply = new Promise((resolve, reject) => { waiting.set(callId, { resolve, reject }); });
      const onAbort = () => rejectOne(callId, 'tool call aborted');
      let ceilingTimer = null;
      const ceiling = new Promise((resolve) => {
        ceilingTimer = timers.setTimeout(() => resolve({
          ok: false,
          error: { name: 'ToolRelayLost', message: 'portal relay did not answer in time', code: 'tool_relay_lost', retryable: false },
        }), replyCeilingMs);
        if (typeof ceilingTimer?.unref === 'function') ceilingTimer.unref();
      });
      if (signal) signal.addEventListener?.('abort', onAbort, { once: true });
      try {
        post({ type: 'tool_call', runId, callId, name, args: input ?? {} });
        const msg = await Promise.race([reply, ceiling]);
        if (msg?.ok) return { content: toToolContent(msg.content), success: true };
        return { content: toToolErrorText(msg?.error), success: false };
      } finally {
        if (ceilingTimer) timers.clearTimeout(ceilingTimer);
        if (signal) signal.removeEventListener?.('abort', onAbort);
        waiting.delete(callId);
      }
    } finally {
      releaseSlot();
    }
  }

  return {
    executeTool,
    /** 主线程的 `tool_result` 回包入口（按 callId 配对）。@returns {boolean} 有没有结掉一个等待 */
    handleResult: (msg) => settle(msg?.callId, msg),
    /** abort/shutdown：在途等待全拒（signal 已 abort 时引擎把它当 aborted 终态，不报工具错误）。 */
    rejectAll: (message = 'tool call aborted') => { for (const callId of [...waiting.keys()]) rejectOne(callId, message); },
    pendingSize: () => waiting.size,
    freeSlots: () => freeSlots,
    replyCeilingMs,
  };
}

const toolChannel = createToolChannel({ post: (msg) => parentPort.postMessage(msg), runId, toolTimeoutMs: init.toolTimeoutMs });
const executeTool = toolChannel.executeTool;
function postTerminal(msg) {
  parentPort.postMessage({ type: 'terminal', runId, ...msg });
}

// ── LoopEvent → 事件 payload 的映射（portal 镜像，口径照 `runner/worker.js#loopEventPayload`）───
// portal 部署镜像不含 `runner/`，不能跨目 import，故在 portal 内实现**同口径最小等价映射**：
// 只取契约字段、缺值不伪装成 0/''（`null` = “不知道”）。主线程按 `eventTierOf` 分流：stream 只推 SSE、
// 其余落 `run_events`（portal 是唯一 seq 分配者）。引擎给的事件名与本站事件名一致（round_start/round_end/
// usage/tool_use/tool_result/judge/compaction/run_outcome/...），只是 payload 需从引擎事件对象洗成契约形。
function str(v) { return typeof v === 'string' && v !== '' ? v : null; }
export function mapLoopEvent(event, meta = {}) {
  switch (event?.type) {
    case 'round_start':
      return { round: event.round };
    case 'attempt':
    case 'recovering':
      return { round: event.round, attempt: event.attempt, maxAttempts: event.maxAttempts };
    case 'recovered':
      return { round: event.round, attempt: event.attempt };
    case 'usage': {
      const payload = { round: event.round, usage: event.usage };
      if (Number.isSafeInteger(meta.contextWindow) && meta.contextWindow > 0) payload.context_window = meta.contextWindow;
      return payload;
    }
    case 'tool_use':
      return {
        tool_call_id: event.toolUse?.id ?? null,
        round: event.round,
        name: event.toolUse?.name ?? null,
        input: event.toolUse?.input ?? {},
      };
    case 'tool_result': {
      const tr = event.toolResult ?? {};
      return {
        tool_call_id: tr.tool_use_id ?? null,
        round: event.round,
        name: null,
        result_digest: String(tr.content ?? '').slice(0, 500),
        // 引擎 0.20.0+：耗时事实从块顶层搬进 `erix.durationMs`（顶层 `duration` 已退役）；缺 ⇒ null（不是 0）。
        duration_ms: Number.isFinite(tr.erix?.durationMs) ? tr.erix.durationMs : null,
        ok: tr.is_error !== true,
      };
    }
    case 'round_end':
      return {
        round: event.round,
        final_text: event.finalText ?? '',
        stop_reason: event.stopReason ?? null,
        usage: event.usage ?? null,
      };
    case 'tool_replay_decision_required':
      return {
        tool_call_id: event.toolUseId ?? null,
        engine_run_id: event.runId ?? null,
        round: event.round,
        name: event.toolName ?? null,
        replay: typeof event.replay === 'string' ? event.replay : null,
        requires_host_decision: event.requiresHostDecision === true,
        partial_output_available: event.partialOutputAvailable === true,
      };
    case 'persistence_error': {
      // ❗ 不走 onEvent、走 `diagnostics.error`（runner #371-A 先例）。`runId` 是引擎 store key（=sessionId），
      // 落名 `engine_run_id`；`stack` 不透（宿主日志的东西）；`fatal` 归一为布尔且缺字段算致命。
      const err = event.error && typeof event.error === 'object' ? event.error : {};
      return {
        port: str(event.port) ?? 'transcript',
        phase: str(event.phase),
        operation: str(event.operation) ?? 'unknown',
        engine_run_id: str(event.runId),
        fatal: event.fatal !== false,
        sideEffect: event.sideEffect ?? null,
        error: { name: str(err.name) ?? 'Error', message: str(err.message) ?? '' },
        ts: str(event.ts),
      };
    }
    default:
      // judge / compaction / run_outcome / 其余：原样透传事件对象（除 type 外）。
      return event ?? {};
  }
}

// tool_call_delta 规范化（镜像 runner `toolCallDeltaPayload`，#1206）：引擎 fragment 是 camelCase，
// 必须洗成契约三键再发（原样转发 ⇒ 前端 `d.tool_call_id` 恒 undefined）。无 id 的片 ⇒ null（不发）。
export function toolCallDeltaPayload(fragment) {
  if (typeof fragment !== 'object' || fragment === null || Array.isArray(fragment)) return null;
  if (typeof fragment.id !== 'string' || fragment.id === '') return null;
  const payload = {
    tool_call_id: fragment.id,
    arguments_delta: typeof fragment.argumentsDelta === 'string' ? fragment.argumentsDelta : '',
  };
  if (typeof fragment.name === 'string' && fragment.name !== '') payload.name = fragment.name;
  return payload;
}

async function main() {
  let provider;
  try {
    provider = createAgentProvider(providerCfg, { timeouts: init.timeouts });
  } catch (err) {
    // provider 配置非法（缺 key/模型）：等价于 run 起不来 ⇒ 结构化 failed，不带 stack。
    postTerminal({
      status: 'failed',
      termination: { reason: 'failed' },
      error: { name: err?.name ?? 'Error', message: String(err?.message ?? err), code: 'provider_config', retryable: false },
    });
    return;
  }

  const store = buildStoreProxy();
  try {
    const result = await runToolLoop({
      provider,
      store,
      // 引擎 store key = transcript key = sessionId（#81 P2，口径照 runner/worker.js 的 config.run）；
      // stream 必须为布尔 true，否则 onDelta/onReasoningDelta 不出。runId 用 storeKey（已解构）。
      config: { run: { runId: storeKey, stream: true } },
      tools: toolDeclarations,
      executeTool,
      signal: controller.signal,
      // 所有引擎事实都经 emit 上报（不带 seq）；主线程按 tier 分流。照 runner/worker.js 接线。
      // onEvent：round_start/round_end/usage/tool_use/tool_result/judge/compaction/run_outcome/... 全量转发。
      onEvent: (event) => { if (event && typeof event.type === 'string') emit({ type: event.type, payload: mapLoopEvent(event, { contextWindow: init.contextWindow }) }); },
      onDelta: (chunk) => { if (typeof chunk === 'string' && chunk.length > 0) emit({ type: 'assistant_delta', payload: { text: chunk } }); },
      onReasoningDelta: (chunk) => { if (typeof chunk === 'string' && chunk.length > 0) emit({ type: 'reasoning_delta', payload: { text: chunk } }); },
      onToolCall: (fragment) => { const p = toolCallDeltaPayload(fragment); if (p !== null) emit({ type: 'tool_call_delta', payload: p }); },
      onJudge: (info) => { if (info && typeof info === 'object') emit({ type: 'judge', payload: info }); },
      onUsage: () => {}, // 记账以 runToolLoop 返回值的 usage 为准（§7.3）。
      // 引擎落盘失败事件走 diagnostics.error（不走 onEvent）：runner #371-A 先例，不传则整条隐形。
      diagnostics: {
        error: (event) => { const type = typeof event?.type === 'string' && event.type !== '' ? event.type : 'persistence_error'; emit({ type, payload: mapLoopEvent(event) }); },
      },
      // 终态字段透传（status/error 由主线程裁决，Worker 只报引擎返回值）。
    });
    postTerminal({
      status: 'terminal',
      termination: result.termination ?? { reason: 'end_turn' },
      usage: result.usage ?? { input_tokens: 0, output_tokens: 0 },
      rounds: result.rounds ?? 0,
      finalText: result.finalText ?? '',
      finalTextFallback: result.finalTextFallback === true,
      textualizedToolCall: result.finalTextShape?.textualizedToolCall === true,
    });
  } catch (err) {
    // load 失败 / 引擎抛 ⇒ 崩溃语义（§5.7：错误序列化 {name,message,code}，无 stack）。
    postTerminal({
      status: 'failed',
      termination: { reason: 'failed' },
      error: {
        name: err?.name ?? 'Error',
        message: String(err?.message ?? err),
        code: err?.code ?? 'worker_error',
        retryable: Boolean(err?.retryable),
      },
    });
  }
}

// bootstrap 只在真 Worker 里跑（主线程 import 只为取导出的纯函数 mapLoopEvent/toolCallDeltaPayload）。
if (parentPort) parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'store_result') {
    const p = pending.get(msg.requestId);
    if (!p) return;
    pending.delete(msg.requestId);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(Object.assign(new Error(msg.error?.message ?? 'store error'), { code: msg.error?.code, name: msg.error?.name }));
    return;
  }
  if (msg.type === 'abort' || msg.type === 'shutdown') {
    controller.abort();
    // 在途的工具调用也要断掉：否则 Worker 会停在 `executeTool` 里等一个永远不会来的回包。
    toolChannel.rejectAll();
    return;
  }
  if (msg.type === 'tool_result') {
    // 按 callId 配对（§5.7：并行调用也靠它）。回包找不到等待者 = 那次调用已被 abort/兜底超时
    // 结清 ⇒ 丢掉即可（账已在主线程落好，不重复结）。
    toolChannel.handleResult(msg);
  }
});

if (parentPort) main().catch((err) => {
  postTerminal({
    status: 'failed',
    termination: { reason: 'failed' },
    error: { name: err?.name ?? 'Error', message: String(err?.message ?? err), code: 'worker_fatal', retryable: false },
  });
});
