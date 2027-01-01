// portal/src/agent-provider.js —— 外部 Agent 执行器（portal executor）的 LLM provider 构造（issue #1362 切片 3a）。
//
// 依据 `docs/design/agent-api.md` §5.4「LLM binding and accounting」与 §5.7「Worker IPC messages」：
// 执行体的 provider 从 **token 属主的活绑定**（`fde_llm_bindings`：`state='active' AND gateway='litellm'`）
// 取 `api_key`（per-FDE 虚拟 key）与主模型 `model_name`，base URL 来自 **gateway 配置**（数据面，不是
// admin URL）。本模块做两件事，且**刻意不含任何 DB/HTTP 客户端的顶层 import**：
//
//   ① `createAgentProvider(config, deps)`：**纯函数**地把 `{baseUrl, apiKey, model}` 变成引擎 provider
//      （同步跑 `validateProviderConfig`：三者必须非空 trim 字符串否则抛）。`apiKey` 只落 provider 内存，
//      **绝不进日志/盘**（§5.7「api key 只在 init 消息、只在 Worker 内存、绝不进日志/持久」）。
//      `createProvider` 可注入（测试塞 fake，不真调 LLM）。
//   ② `resolveAgentProviderConfig(pool, userId, { gatewayUrl })`：读 `getFdeLlmConfig` 拼出 provider 的
//      **init 形态**（不构造 provider），供主线程在起 Worker 前解析后随 init 消息下发。
//
// ⚠ **不把 runner 的 `resolveLlmTimeouts` 跨包 import 进来**：portal 部署镜像不含 `runner/` 目录
//（既有口径见 `portal/src/build-info.js` 抬头——portal 与 runner 是同一 npm 包 `erix-station` 的两个部署，
// 但 portal 侧对 runner/lib 一律「镜像副本、不跨目录 import」）。这里镜像同一组**阶段超时默认值**
// （见 `runner/lib/llm-timeouts.js`），使 provider 携带显式相超时、绕开引擎 120s legacy 总闸。
// 数值镜像由 `portal/test/agent-provider.test.js` 钉住，改一处必须同步另一处。

import { createOpenAIProvider } from 'erix-agent';

// 阶段超时默认（镜像 `runner/lib/llm-timeouts.js` 的 `DEFAULT_LLM_TIMEOUTS`，勿改一处漏一处）。
// `streamTotalTimeoutMs` 用 setTimeout 域内最大安全整数（> 它会被折成 1ms）。
const MIRROR_STREAM_TOTAL_MAX_MS = 2 ** 31 - 1;
const DEFAULT_AGENT_LLM_TIMEOUTS = Object.freeze({
  firstByteTimeoutMs: 240_000,
  streamIdleTimeoutMs: 180_000,
  streamTotalTimeoutMs: MIRROR_STREAM_TOTAL_MAX_MS,
  requestTimeoutMs: 300_000,
});

/** 阶段超时归一：非有限/≤0 的项回落默认；`streamTotalTimeoutMs` 夹到 timer 域内上限。 */
function normalizeTimeouts(timeouts) {
  const t = timeouts && typeof timeouts === 'object' ? timeouts : {};
  const pick = (key) => {
    const n = Number(t[key]);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_AGENT_LLM_TIMEOUTS[key];
  };
  return {
    firstByteTimeoutMs: pick('firstByteTimeoutMs'),
    streamIdleTimeoutMs: pick('streamIdleTimeoutMs'),
    streamTotalTimeoutMs: Math.min(pick('streamTotalTimeoutMs'), MIRROR_STREAM_TOTAL_MAX_MS),
    requestTimeoutMs: pick('requestTimeoutMs'),
  };
}

/**
 * 把 provider init 形态构造成引擎 provider（`createOpenAIProvider`）。**同步**、无副作用、不记 apiKey。
 *
 * @param {{baseUrl:string, apiKey:string, model:string}} config 至少三字段非空（否则 `createProvider` 抛）。
 * @param {{createProvider?:Function, timeouts?:object, fetchImpl?:Function}} [deps]
 *        `createProvider` 默认引擎 `createOpenAIProvider`；测试注入 fake 即可不起真 provider。
 * @returns provider 对象（`{chat}` 形态，`runToolLoop` 直接吃）。
 */
export function createAgentProvider(config, deps = {}) {
  const createProvider = deps.createProvider ?? createOpenAIProvider;
  const { baseUrl, apiKey, model } = config ?? {};
  return createProvider({
    endpoint: baseUrl,
    apiKey,
    model,
    timeouts: normalizeTimeouts(deps.timeouts ?? DEFAULT_AGENT_LLM_TIMEOUTS),
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
  });
}

/**
 * 从属主的活 LLM 绑定拼 provider init 形态 `{baseUrl, apiKey, model}`（不构造 provider、不落日志）。
 *
 * 与 `title-llm.js#resolveTitleLlmProvider` 同源口径：只认 `fde_llm_bindings` 的 `active + litellm` 行
 * （`getFdeLlmConfig` 已按此过滤），`apiKey` = per-FDE 虚拟 key，`model` = `main.name`；base URL 由调用方
 * 按 `config.llmGatewayAdminUrl ?? config.llmGatewayUrl` 传入（§5.4 走数据面）。缺 key 或缺主模型 ⇒ `null`
 * （调用方据此 fail run，不静默）。
 *
 * `getFdeLlmConfig` **延迟 import**：本模块同时被 Worker 静态 import（只用 `createAgentProvider`），
 * 而 `llm.js` 会拉起 pg/配置——延迟 import 让 Worker 侧不必在装载期触碰这些模块。
 *
 * @param {{query:Function}} pool pg 池/客户端
 * @param {string} userId token 属主 id
 * @param {{gatewayUrl?:string}} [opts] 数据面 base URL（缺省用网关默认数据面地址）
 */
export async function resolveAgentProviderConfig(pool, userId, { gatewayUrl = 'http://station-litellm:4000' } = {}) {
  const { getFdeLlmConfig, LlmGatewayError } = await import('./llm.js');
  // 区分两类失败（不伪装）：
  //   · 「确实未配置」（无 active 绑定行 / 缺 key / 缺主模型名）⇒ 返回 null（调用方记 llm_not_configured，不可重试）；
  //     其中「缺主模型名」在 `getFdeLlmConfig` 里经 slot() 抛 `LlmGatewayError`，getFdeLlmConfig 是纯 DB 读，
  //     所以 `LlmGatewayError` 只可能来自这个「绑定存在但不完整」分支 ⇒ 归入未配置。
  //   · DB/查询异常（pg 报错/连接断）⇒ **原样抛**，由调用方记 `llm_binding_lookup_failed`（可重试），不伪装未配置。
  let cfg = null;
  try {
    cfg = await getFdeLlmConfig(pool, userId);
  } catch (err) {
    if (err instanceof LlmGatewayError) return null;
    throw err;
  }
  const model = cfg?.main?.name;
  const apiKey = cfg?.api_key;
  if (!apiKey || !model) return null;
  return { baseUrl: gatewayUrl, apiKey, model };
}

export { DEFAULT_AGENT_LLM_TIMEOUTS };
