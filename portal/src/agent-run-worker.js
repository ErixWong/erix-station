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
      tools: toolDeclarations,
      executeTool,
      signal: controller.signal,
      onDelta: (d) => emit({ type: 'assistant_delta', payload: { text: d?.text ?? d ?? '' } }),
      onReasoningDelta: (d) => emit({ type: 'reasoning_delta', payload: { text: d?.text ?? d ?? '' } }),
      onToolOutputDelta: (d) => emit({ type: 'tool_output_delta', payload: d ?? {} }),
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

parentPort.on('message', (msg) => {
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

main().catch((err) => {
  postTerminal({
    status: 'failed',
    termination: { reason: 'failed' },
    error: { name: err?.name ?? 'Error', message: String(err?.message ?? err), code: 'worker_fatal', retryable: false },
  });
});
