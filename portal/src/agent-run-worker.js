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
// 3a 范围：`tools: []`（caller 工具中继是 3b），`executeTool` 留结构化 tool_error 桩不崩。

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

// ── executeTool（3a 桩）：caller 工具中继是 3b，这里只回结构化 tool_error 不崩 ─────────
async function executeTool() {
  return {
    ok: false,
    error: {
      name: 'ToolUnavailable',
      message: 'caller-provided tools are not wired in this slice (3a)',
      code: 'tool_not_available',
      retryable: false,
    },
  };
}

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
    return;
  }
  // 3b 预留：tool_result（caller 工具回带）——3a 不产生 tool_call，收到先忽略。
});

if (parentPort) main().catch((err) => {
  postTerminal({
    status: 'failed',
    termination: { reason: 'failed' },
    error: { name: err?.name ?? 'Error', message: String(err?.message ?? err), code: 'worker_fatal', retryable: false },
  });
});
