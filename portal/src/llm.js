// LLM binding and LiteLLM admin API adapters (issue #117 phase 2).
// LiteLLM owns credentials and the model catalog; Station stores only per-FDE
// bindings and the virtual key returned once by /key/generate.

import { enqueueRouteChange } from './outbox.js';
import { createLlmGatewayClient, LlmGatewayError } from './llm-gateway.js';
import { SLOT_MODEL_TYPES, slotAcceptsType, slotRequiresToolCalling } from '../shared/llm-slots.js'; // #1091 槽位判据单源（先例：admin.js 的 ../shared/audit-actions.js）

export { LlmGatewayError };

export const LLM_MODEL_TYPES = ['text', 'embedding', 'vision', 'rerank', 'audio-tts', 'audio-stt', 'image-gen'];

export function typeToMode(type) {
  switch (type) {
    case 'embedding':
      return 'embedding';
    case 'rerank':
      return 'rerank';
    case 'audio-tts':
      return 'audio_speech';
    case 'audio-stt':
      return 'audio_transcription';
    case 'image-gen':
      return 'image_generation';
    case 'text':
    case 'vision':
    default:
      return 'chat';
  }
}

export class LlmError extends Error {
  constructor(code, message, { httpStatus = 400, details, retryable = false, en } = {}) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    // issue #261014 切片 B2：调用方（http.js 的 LlmError 分支）据此填 `error.retryable`。
    // 缺省 false ⇒ 既有 LlmError 的响应面逐字节不变。
    this.retryable = retryable;
    // issue #803 S2-D：可选英文对（同 AdminError/HttpError/SessionError/DirError 口径）。`super(message)` 仍传中文原文，
    // http.js 的 pickMessage 按 locale 读 `err.en`，缺省照旧出中文——错误体形状、message 与 retryable 语义一字不动。
    this.en = en;
  }
}

/**
 * issue #905：「这个 FDE 的 LLM 上游到底配好没有」这条预检的**领域层**错误载体。
 *
 * 为什么单独一个类而不复用 `LlmError`：这条判据从 http 层挪进了「写 `runs` 的唯一出口」
 * （`sessions.postMessage`），三条调用路（人发消息 / 宏任务 run / 只读审查 run）共用它，
 * 而**领域层不许 `import` `http.js`**（否则 http 的类被拽进领域层，方向反了）。
 * 于是错误自己带齐出口需要的四格 `{ status, code, message, en }`，由 `http.js` 的映射点翻成
 * `HttpError` —— 对外 API 响应与挪动之前**逐字一致**（同 status、同 code、同中/英文案，
 * 错误体键集合不变）。
 *
 * `code` 只有两种取值（本单的契约面，不多不少）：
 *   * `llm_not_configured`：没有可用的 active LiteLLM 绑定（压根没配 / 虚拟 key 空 / 主模型槽空）。
 *   * `llm_model_not_found`：配过，但绑定的 `model_info.id` 在网关里已不存在。
 */
export class FdeLlmPrecheckError extends Error {
  constructor(code, message, { status = 409, details, retryable = false, en } = {}) {
    super(message);
    this.name = 'FdeLlmPrecheckError';
    this.code = code;
    // `status`（不是 `httpStatus`）：本单定的四格形状，出口按 `status` 读。
    this.status = status;
    this.details = details;
    this.retryable = retryable;
    // 英文对（口径同 LlmError/SessionError：`super(message)` 是中文原文，`en` 只在 locale=en 时替换文案）。
    this.en = en;
  }
}

export function maskKey(key) {
  if (typeof key !== 'string' || key.length < 8) return '***';
  return `sk-...${key.slice(-4)}`;
}

// 周期额度（USD / 周期）的写侧口径：有限正数且 ≤ 上限才算「设了额度」；
// null / 0 / 负数 / NaN / 超上限都不算（0 会撞 LiteLLM「一分都不能花」的语义，故不当额度）。
// 周期由 LiteLLM 的 budget_duration 决定，白名单只允许 '1d' 与 '1mo'（默认 '1mo'）。
// ⚠️ 绝不能自己换算周期（主 agent 在 LiteLLM v1.103.2 实测）：'1mo' = 每月 1 日重置且只支持 1 个月
//   （value!=1 抛错，duration_parser.py:355 _handle_month_reset）；'30d' 被特判成月、'7d' = 每周一、
//   '1m' = 1 分钟——所以只把白名单字符串原样透传，任何自己换算都会踩坑。
export const BUDGET_PERIODS = ['1d', '1mo'];
export const DEFAULT_BUDGET_PERIOD = '1mo';
const BUDGET_MAX_USD = 100_000;
function isFinitePositiveBudget(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= BUDGET_MAX_USD;
}
function isValidBudgetPeriod(value) {
  return typeof value === 'string' && BUDGET_PERIODS.includes(value);
}

function getGatewayClient(candidate) {
  if (candidate && typeof candidate === 'object' && [
    'listModels', 'generateKey', 'updateKey', 'deleteKey', 'listCredentials', 'createCredential',
  ].some((method) => typeof candidate[method] === 'function')) {
    return candidate;
  }
  const config = candidate ?? {};
  return createLlmGatewayClient({
    adminUrl: config.llmGatewayAdminUrl ?? process.env.LLM_GATEWAY_ADMIN_URL ?? 'http://station-litellm:4000',
    masterKey: config.llmGatewayMasterKey ?? process.env.LLM_GATEWAY_MASTER_KEY ?? '',
    fetchImpl: config.fetchImpl ?? fetch,
    timeoutMs: config.timeoutMs,
  });
}

function rowsFrom(payload, keys) {
  if (Array.isArray(payload)) return payload;
  for (const key of keys) {
    if (Array.isArray(payload?.[key])) return payload[key];
  }
  return [];
}

function credentialName(row) {
  return row?.credential_name ?? row?.name ?? row?.credential_info?.credential_name ?? '';
}

function credentialValues(row) {
  return row?.credential_values ?? row?.values ?? {};
}

function redactCredential(value) {
  if (Array.isArray(value)) return value.map(redactCredential);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [
    key,
    /^(api[_-]?key|master[_-]?key)$/i.test(key) && typeof child === 'string' ? maskKey(child) : redactCredential(child),
  ]));
}

function gatewayModels(payload) {
  return rowsFrom(payload, ['data', 'models']);
}

function modelCredentialName(model) {
  return model?.litellm_params?.litellm_credential_name
    ?? model?.litellm_params?.credential_name
    ?? model?.model_info?.litellm_credential_name
    ?? model?.model_info?.metadata?.credential_name
    ?? '';
}

function modelType(model) {
  const info = model?.model_info ?? {};
  const metadata = info.metadata ?? {};
  const mode = String(info.mode ?? model?.litellm_params?.mode ?? '').toLowerCase();
  const explicit = info.type ?? info.model_type ?? metadata.type ?? metadata.model_type;
  if (LLM_MODEL_TYPES.includes(explicit)) return explicit;
  if (mode === 'embedding') return 'embedding';
  if (mode === 'image_generation') return 'image-gen';
  if (mode === 'rerank') return 'rerank';
  return 'text';
}

function modelToolCalling(model) {
  const info = model?.model_info ?? {};
  const metadata = info.metadata ?? {};
  const value = info.tool_calling ?? info.supports_function_calling ?? metadata.tool_calling;
  return value === undefined ? modelType(model) === 'text' : value === true;
}

function isModelBlocked(model) {
  return model?.model_info?.blocked === true;
}

function modelId(model) {
  return model?.model_info?.id ?? model?.id ?? null;
}

/**
 * A finite, **non-negative** number, or null for anything else (LiteLLM may echo null/strings).
 * ⚠ #1174 评审：读侧必须与写侧 `validateCost()` **同一条口径**（那边拒负数）。读回一个负价说明它不是
 * 一个配置过的价，而不是「配了个负价」⇒ 按未配置处理，否则会把半套定价算成已配置、把模型放行成可用。
 */
function costOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function pricingOverrideFields(model) {
  const overrides = model?.model_info?.pricing_overrides;
  return Array.isArray(overrides) ? overrides : [];
}

/** The four cost fields the portal manages end to end (issue #1174). */
const PRICING_COST_FIELDS = Object.freeze([
  'input_cost_per_token',
  'output_cost_per_token',
  'cache_read_input_token_cost',
  'cache_creation_input_token_cost',
]);

/**
 * Custom per-model pricing (issue #164, cache rates added in issue #1174).
 *
 * LiteLLM v1.103.2 resolves cost by model name against its built-in cost map; a custom
 * catalog name is not in that map, so the virtual key's `spend` stays 0. The authoritative
 * place to declare a rate for a custom deployment is `litellm_params` (the server mirrors
 * those fields onto `model_info` and strips any pricing echoed back in `model_info`).
 *
 * `pricing_configured` is true only when both per-token rates are known, because LiteLLM
 * needs both to bill a request completely. When false the caller must surface it explicitly
 * instead of letting usage silently record 0.
 *
 * issue #1174 — cache rates. LiteLLM v1.103.2 resolves a model's cost from `litellm_params`
 * alone once **any** explicit pricing field is set (custom pricing): the built-in cost map is
 * then bypassed, and a cache field that was never set is billed at the **full input rate**
 * (measured on dev with cache read/creation tokens). That fallback is not "configured": it is
 * silently wrong money. So each of the four rates carries a provenance in `pricing_sources`:
 *   * `override`        — written into `litellm_params` (or listed in `model_info.pricing_overrides`)
 *   * `cost_map`        — no custom pricing in effect, value read from the built-in cost map
 *   * `fallback_input`  — LiteLLM actually bills this at the effective input rate (custom pricing
 *                         in effect with the cache field unset, or a cost-map hit with no cache row)
 *   * `none`            — not even the input rate is available
 * ⚠ Under custom pricing the cost map is bypassed for **every** field of that deployment, so an
 * unset input/output is `none` (billed as 0), never `cost_map` — the `model_info` value is a
 * display leftover (see the comment inside the function for the measured probe).
 * `cache_pricing_configured` is true only when both cache rates are `override`/`cost_map`, and
 * `toModel().available` demands all four rates — an incompletely priced model must not be bindable.
 */
function modelPricing(model) {
  const params = model?.litellm_params ?? {};
  const info = model?.model_info ?? {};
  const overrides = pricingOverrideFields(model);
  // Explicit override wins per field: `litellm_params` first, then `model_info` when the server
  // listed the field in `pricing_overrides` (the mirror of a params value we could not read back).
  const override = {};
  const catalog = {};
  for (const field of PRICING_COST_FIELDS) {
    const explicit = costOrNull(params[field]);
    override[field] = explicit ?? (overrides.includes(field) ? costOrNull(info[field]) : null);
    catalog[field] = costOrNull(info[field]);
  }
  // ⚠ #1174 独立评审（blocker）：custom pricing 的开关不是「门户管的那四个 token 价」，而是 LiteLLM
  // `use_custom_pricing_for_model` 看的 `CustomPricingLiteLLMParams` **全部字段**（`input_cost_per_second`、
  // `output_cost_per_second`、`input_cost_per_audio_token`、`tiered_pricing` …）。其中任一字段显式设置，
  // 该 deployment 就进入 custom pricing ⇒ 内置价目表对**所有**字段都不再生效，价目表四价只是 `model_info`
  // 展示残留。网关已把「显式覆盖的字段」汇总在 `model_info.pricing_overrides`（`pricing_override_fields()`
  // 覆盖 CustomPricingLiteLLMParams 全字段、且不含价目表展示值；实测：只设 input 的探针回
  // `['input_cost_per_token']`，纯价目表命中的模型回 `[]`）⇒ 非空即意味着 custom pricing 生效，
  // 哪怕里面一个门户认识的字段都没有。`pricing_source` 随之报 `override`。
  const hasOverride = PRICING_COST_FIELDS.some((field) => override[field] !== null) || overrides.length > 0;
  // A cost map row may hold only cache rates; counting it keeps `pricing_source` honest.
  const hasCostMap = PRICING_COST_FIELDS.some((field) => catalog[field] !== null);
  // ⚠ 复审修正（#1174，dev 网关 v1.103.2 实测）：custom pricing 生效时，LiteLLM 对该 deployment 的
  // **所有**字段都不再查内置价目表。探针：`openai/gpt-4o` 只设 `litellm_params.input_cost_per_token=1e-6`
  // ⇒ `model_info.output_cost_per_token` 仍显示价目表的 `1e-5`（展示残留），而真请求的 `cost_breakdown` 是
  // `input_cost=1e-5, output_cost=0.0`（completion 20 tokens 计 0）。所以未显式覆盖的 input/output **不是**
  // 「命中价目表」而是「没配、按 0 计」⇒ 不能回退 catalog，否则会把半套定价误判成 `pricing_configured=true`。
  const input = override.input_cost_per_token ?? (hasOverride ? null : catalog.input_cost_per_token);
  const output = override.output_cost_per_token ?? (hasOverride ? null : catalog.output_cost_per_token);
  const sources = {};
  for (const field of ['input_cost_per_token', 'output_cost_per_token']) {
    if (override[field] !== null) sources[field] = 'override';
    else if (hasOverride) sources[field] = 'none';
    else sources[field] = catalog[field] !== null ? 'cost_map' : 'none';
  }
  for (const field of ['cache_read_input_token_cost', 'cache_creation_input_token_cost']) {
    // Under custom pricing LiteLLM never consults the cost map for this model, so an unset cache
    // field resolves to the input rate no matter what `model_info` displays (that value is a
    // catalog display artefact, not what gets billed) — hence `hasOverride` is checked first.
    if (override[field] !== null) sources[field] = 'override';
    else if (hasOverride) sources[field] = input === null ? 'none' : 'fallback_input';
    else if (catalog[field] !== null) sources[field] = 'cost_map';
    else sources[field] = input === null ? 'none' : 'fallback_input';
  }
  const cacheRate = (field) => override[field] ?? (hasOverride ? input : (catalog[field] ?? input));
  const configured = (field) => sources[field] === 'override' || sources[field] === 'cost_map';
  return {
    input_cost_per_token: input,
    output_cost_per_token: output,
    cache_read_input_token_cost: cacheRate('cache_read_input_token_cost'),
    cache_creation_input_token_cost: cacheRate('cache_creation_input_token_cost'),
    pricing_configured: input !== null && output !== null,
    pricing_source: hasOverride ? 'override' : (hasCostMap ? 'cost_map' : 'none'),
    pricing_sources: sources,
    cache_pricing_configured: configured('cache_read_input_token_cost') && configured('cache_creation_input_token_cost'),
  };
}

/**
 * #309 切片 1.5（决策者定稿）：`max_output_tokens` 的**回退值** = `floor(context_window / 4)`。
 *
 * 为什么要回退（issue #309 的根因）：erix-agent 0.20.0 要 `contextWindowTokens` **和**
 * `maxOutputTokens` 同时到位才推得出 `budgetTokens`（压缩总开关），缺任一 ⇒ 压缩与单轮聚合输出
 * 预算一起关闭 ⇒ 长会话无压缩一路涨到 `ContextWindowExceededError`，run `failed`。而「从来没在
 * 门户手填过这个数」才是存量模型的常态，所以**缺元数据不再等于关压缩**：门户总会算出一个生效值
 * 并下发，引擎的压缩开关因此默认是开的。⚠ **三种**还关着压缩的情形（#317：原文写的「唯一一种」不对）：
 * ① 连 `context_window` 都没配；② 窗口形态 runner 不认（真小数 / `≤0` / 非数字 ⇒ `positiveIntOrNull()`
 * 判不可得 ⇒ 回退也算不出，口径见 `runner/lib/llm-models.js`）；③ 窗口小到 1/4 兜底仍算不出正预算
 * （`ctx ≤ 2666`，那道闸在 runner）。前两种上游的 `model_metadata_missing`
 * 诊断事件照发，就是它的告警。
 *
 * 1/4 这个数不是随手取的：**它恰好等于门户手填时的硬上限**（`validateMaxOutputTokens()` 里同为
 * `floor(window / 4)`）⇒ 平台自己永远不会造出一个被自己校验拒掉的值，回退算出来的数再提交回去也
 * 合法（同一条 `positiveIntOrNull()` 判据、同一个 `Math.floor`）——「1/4 既是上限又是回退」的
 * 一致性依据就是这条，两处若要改数必须一起改。
 *
 * 决策者明确否决了「区分配置值 vs 假定值」的字段拆分（原话：这有什么关系呢，不管怎么来的，有个
 * 数字就行）⇒ **不加** `effective_max_output_tokens` / `max_output_tokens_source` 之类的字段，
 * 门户 DTO、表单、心跳下行始终只有 `max_output_tokens` 这一列数字。
 */
function maxOutputTokensFallback(contextWindow) {
  // 窗口判据复用现成的 positiveIntOrNull()（函数声明提升 ⇒ 可前向引用），不另写一份：
  // 真小数 / 0 / 负数 / 非数字串一律算「窗口不可得」⇒ 交回 null，绝不硬算出 0 或 NaN 下发（#316：
  // 这里算得出而 runner 不认 = 压缩静默关）；历史上存成数字串的窗口（"128000"）照样能算。
  const window = positiveIntOrNull(contextWindow);
  return window === null ? null : Math.floor(window / 4);
}

/**
 * 读侧**生效值**：四级回退链（切片 1.5 定稿的最终形态）
 *   1. `model_info.max_output_tokens`            —— 上游 LiteLLM 配了什么就是什么（权威位）
 *   2. `litellm_params.max_tokens`               —— 同上（今天真正被网关注进请求体的那个）
 *   3. `floor(正数 context_window / 4)`           —— 都没配 ⇒ 按窗口的 1/4 假定
 *   4. `null`                                     —— 连 `context_window` 都没有 ⇒ 真的没有
 *
 * 回退到 `litellm_params.max_tokens`（第 2 级）是**刻意的**：写侧两者绑死同值，而存量模型只有
 * 后者，不回退就会把已经配好的模型显示成「没配」⇒ 管理员重存一次反而把数据面值改掉。
 * legacy `max_tokens` 字段自身的语义**一字未改**：这里只读它，不写它。
 */
function effectiveMaxOutputTokens({ info, params, contextWindow }) {
  return info.max_output_tokens ?? params.max_tokens ?? maxOutputTokensFallback(contextWindow) ?? null;
}

function toModel(model) {
  const id = modelId(model);
  const modelName = model?.model_name ?? '';
  const params = model?.litellm_params ?? {};
  const info = model?.model_info ?? {};
  const metadata = info.metadata ?? {};
  const type = modelType(model);
  // 口径沿用切片 1 那一行（`model_info.context_window` 优先，历史值可能落在 `metadata.context_window`）
  // ⇒ 回退值与门户显示的窗口**必然同源**，不会出现「显示 200000 却按别的数算预算」。
  const contextWindow = info.context_window ?? metadata.context_window ?? null;
  const pricing = modelPricing(model);
  return {
    id,
    provider_id: modelCredentialName(model),
    model_id: id,
    model_name: modelName,
    name: info.display_name ?? metadata.display_name ?? modelName,
    type,
    tool_calling: modelToolCalling(model),
    context_window: contextWindow,
    max_tokens: params.max_tokens ?? null,
    // issue #309 切片 1：模型「单次响应输出预算上限」的权威位是 `model_info.max_output_tokens`；
    // 切片 1.5 补上后两级回退（`floor(正数 ctx/4)` → `null`）⇒ 存量未配的模型也拿得到一个数。
    // 值与心跳下行是**同一个 toModel() 生效值**（`indexGatewayModels()` 直接吃 toModel 的产物），
    // 别在别处再算一次除法。
    max_output_tokens: effectiveMaxOutputTokens({ info, params, contextWindow }),
    enabled: !isModelBlocked(model),
    // issue #1174: 可绑定判据 = 启用 且 四价齐全（input/output/cache read/cache write）。
    // 定价不全的模型仍可保存（草稿态），但不得进入 FDE 绑定；管理台与 FDE 面板都按此字段告警。
    available: !isModelBlocked(model) && pricing.pricing_configured && pricing.cache_pricing_configured,
    ...pricing,
    litellm_params: redactCredential(params),
    model_info: redactCredential(info),
  };
}

function toProvider(credential, models) {
  const name = credentialName(credential);
  const values = credentialValues(credential);
  const info = credential?.credential_info ?? {};
  return {
    id: name,
    name: info.display_name ?? info.name ?? name,
    base_url: values.api_base ?? values.base_url ?? '',
    api_format: 'openai',
    credential_info: redactCredential(info),
    credential_values: redactCredential(values),
    models,
  };
}

function toProviderMutationResult(result, { name, info = {}, values = {} }) {
  const credential = result?.credential ?? result;
  return toProvider(
    credentialName(credential)
      ? credential
      : { credential_name: name, credential_info: info, credential_values: values },
    [],
  );
}

export async function listModels(gateway) {
  const client = getGatewayClient(gateway);
  return { items: gatewayModels(await client.listModels()).map(toModel) };
}

export async function listProviders(gateway) {
  const client = getGatewayClient(gateway);
  const [credentialPayload, modelPayload] = await Promise.all([client.listCredentials(), client.listModels()]);
  const models = gatewayModels(modelPayload).map(toModel);
  return {
    items: rowsFrom(credentialPayload, ['credentials', 'data']).map((credential) => {
      const name = credentialName(credential);
      return toProvider(credential, models.filter((model) => model.provider_id === name));
    }),
  };
}

export async function validateFdeLlmSelection(gateway, input = {}) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new LlmError('validation_failed', 'llm 必须是对象', {
      en: 'llm must be an object',
      details: { field: 'llm' },
    });
  }
  const {
    provider_id,
    main_model_id,
    embedding_model_id = null,
    vision_model_id = null,
  } = input;
  if (typeof provider_id !== 'string' || provider_id.trim() === '') {
    throw new LlmError('validation_failed', 'provider_id 为必填字段', {
      en: 'provider_id is required',
      details: { field: 'llm.provider_id' },
    });
  }
  if (typeof main_model_id !== 'string' || main_model_id.trim() === '') {
    throw new LlmError('validation_failed', 'main_model_id 为必填字段', {
      en: 'main_model_id is required',
      details: { field: 'llm.main_model_id' },
    });
  }
  for (const [field, value] of [
    ['embedding_model_id', embedding_model_id],
    ['vision_model_id', vision_model_id],
  ]) {
    if (value != null && value !== '' && typeof value !== 'string') {
      throw new LlmError('validation_failed', `${field} 必须是字符串或空值`, {
        en: `${field} must be a string or an empty value`,
        details: { field: `llm.${field}` },
      });
    }
  }

  let providers;
  try {
    providers = (await listProviders(gateway)).items;
  } catch {
    throw new LlmError(
      'llm_catalog_unavailable',
      'LiteLLM 模型目录不可用；请先启用或修复可选 LiteLLM profile 后再开户',
      { httpStatus: 503, en: 'The LiteLLM model catalog is unavailable; enable or fix an optional LiteLLM profile before provisioning' },
    );
  }
  const provider = providers.find((item) => item.id === provider_id);
  if (!provider) {
    throw new LlmError('validation_failed', '所选 LiteLLM credential 不存在', {
      en: 'the selected LiteLLM credential does not exist',
      details: { field: 'llm.provider_id' },
    });
  }
  // #1091：第一个形参是**槽位键**（main/embedding/vision），允许类型与是否要 tool_calling 全由单源推得。
  const select = (slot, slotName, id) => {
    if (id == null || id === '') return null;
    const model = provider.models.find((item) => String(modelId(item)) === id);
    if (!model) {
      throw new LlmError('validation_failed', `${slotName} 模型不存在或不属于所选 provider`, {
        en: `the ${slotName} model does not exist or does not belong to the selected provider`,
        details: { field: `llm.${slotName}`, model_id: id },
      });
    }
    return validateSlotModel(model, {
      slot,
      slotName: `llm.${slotName}`,
      modelId: id,
      providerId: provider_id,
    });
  };
  select('main', 'main_model_id', main_model_id);
  select('embedding', 'embedding_model_id', embedding_model_id);
  select('vision', 'vision_model_id', vision_model_id);
  return {
    provider_id,
    main_model_id,
    embedding_model_id: embedding_model_id || null,
    vision_model_id: vision_model_id || null,
  };
}

export async function createProvider(gateway, input = {}) {
  const client = getGatewayClient(gateway);
  const name = input.credential_name ?? input.name;
  if (typeof name !== 'string' || !name.trim()) {
    throw new LlmError('validation_failed', 'name 为必填字段', { en: 'name is required', details: { field: 'name' } });
  }
  const info = input.credential_info ?? {
    credential_name: name.trim(),
    description: input.description ?? name.trim(),
  };
  const values = { ...(input.credential_values ?? {}) };
  if (input.base_url !== undefined) values.api_base = input.base_url;
  if (input.api_key !== undefined) values.api_key = input.api_key;
  const result = await client.createCredential({
    credential_name: name.trim(),
    credential_info: info,
    credential_values: values,
  });
  // credential 变更会改模型目录里的条目（模型归属、api_base）⇒ 失效 TTL 缓存
  invalidateDataPlaneNameCache();
  return toProviderMutationResult(result, { name: name.trim(), info, values });
}

export async function updateProvider(gateway, name, { base_url, api_key, enabled, credential_info, credential_values } = {}) {
  const client = getGatewayClient(gateway);
  if (enabled !== undefined) {
    throw new LlmError('validation_failed', 'LiteLLM credential 不支持启停；请删除 credential 或管理其模型', {
      en: 'LiteLLM credentials do not support enable/disable; delete the credential or manage its models',
      details: { field: 'enabled' },
    });
  }
  // 评审返修：`credential_values` **出现了就必须是对象**（非 null、非数组）。旧写法把它当成「没给」⇒
  // `{credential_values: null}` 静默不发给上游、`{base_url, credential_values: null}` 还多打一次
  // `GET /credentials` 预检，而且 HTTP 层是 200——成功形状的静默忽略最难查。非法形状当场拒。
  // ⚠ 必须在**任何网关请求之前**（含预检的那一次 `GET /credentials`）。
  if (credential_values !== undefined
      && (typeof credential_values !== 'object' || credential_values === null || Array.isArray(credential_values))) {
    throw new LlmError('validation_failed', 'credential_values 必须是对象', {
      en: 'credential_values must be an object',
      details: { field: 'credential_values' },
    });
  }
  // #1179：上游 body **必须带 `credential_name`**——它是 LiteLLM v1.103.2 `UpdateCredentialItem`
  // （`litellm/models/credentials.py:34-38`）的必填字段，缺它上游当场 `422`
  // （`{"type":"missing","loc":["body","credential_name"],"msg":"Field required"}`，dev 网关实测），
  // 补上之后才走到正常的「凭据不存在 ⇒ 404」路径。
  // `api_key` 是门户简写，落到 `credential_values.api_key`（与 `createProvider` 同一个口径）；
  // 旧版没解构这个字段 ⇒ 前端「轮换密钥」发出去被静默丢弃，界面显示成功而上游凭据没动。
  let values;
  if (credential_values !== undefined) {
    // 显式给了 credential_values：以它为基础，简写字段按给定值覆盖（`api_key` 覆盖其中的 `api_key`）。
    // 这一支**不预查** credentials：调用方给了完整形状，本站不替它判断凭据在不在。
    values = { ...credential_values };
    if (base_url !== undefined) values.api_base = base_url;
    if (api_key !== undefined) values.api_key = api_key;
  } else if (base_url !== undefined || api_key !== undefined) {
    // 只给了简写字段：先查现状（找不到 ⇒ 404，保留原预检语义），再只发被改的那几格。
    const payload = await client.listCredentials();
    const current = rowsFrom(payload, ['credentials', 'data']).find((item) => credentialName(item) === name);
    if (!current) throw new LlmError('not_found', '凭据不存在', { httpStatus: 404, en: 'credential not found' });
    values = {
      ...(base_url !== undefined ? { api_base: base_url } : {}),
      ...(api_key !== undefined ? { api_key } : {}),
    };
  }
  const body = {
    credential_name: name,
    credential_info: credential_info ?? {},
    ...(values === undefined ? {} : { credential_values: values }),
  };
  const result = await client.updateCredential(name, body);
  // credential 变更（api_base / 凭据）会改模型目录里的条目 ⇒ 失效 TTL 缓存
  // ⚠ 必须在 return **之前**（261118 第一版写成 return 之后的死代码，靠自检 grep 抓到）
  invalidateDataPlaneNameCache();
  return toProviderMutationResult(result, { name, info: body.credential_info, values });
}

export async function deleteProvider(gateway, name) {
  const result = await getGatewayClient(gateway).deleteCredential(name);
  // credential 删除会连带删掉它名下的模型 ⇒ 目录变了。⚠ 必须在 return 之前（同 updateProvider）
  invalidateDataPlaneNameCache();
  return result;
}

function validateMaxTokens(value) {
  if (value === undefined || value === null) return;
  if (!Number.isInteger(value) || value < 1) {
    throw new LlmError('validation_failed', 'max_tokens 必须为正整数', { en: 'max_tokens must be a positive integer', details: { field: 'max_tokens' } });
  }
}

/**
 * issue #318：门户**写侧**的上下文窗口硬下限（与 `validateMaxOutputTokens()` 的 1/4 上限并列）。
 *
 * ⚠ **定性：这是产品约束，不是引擎安全必需**（与 1/4 上限同一条定性，别当安全不变量）。
 * 引擎唯一的致命判据是「压缩预算非正」（`erix-agent/src/compact/budget.js`：
 * `ctx − maxOut − max(2000, ⌈10%·ctx⌉) ≤ 0` ⇒ `KitError invalid_budget`）。
 * `ctx=32768 / maxOut=8192` 的预算约 **21,507**——引擎**跑得动**，我们拒它是产品决定。
 * 真正兜住致命面的仍然是 runner 那道上游闸（带外配置根本不经过门户写侧，#309 切片 2b）。
 *
 * 为什么恰好是 65,536（2026-10-20 dev 栈实测，不是估的；**下一个人要改这个数请先看这三个数**）：
 *   * 固定前缀（系统提示词 + 工具定义，实测 `usage.cacheRead`）≈ **3,328 tokens**；
 *   * 一个「只回两个字」的最省单轮回回来回 = **3,829–4,404 tokens**；
 *   * 近 7 天 35 条终态 run 的单 run 输入：**平均 27,641 / 最小 3,555 / 最大 257,207**。
 * ⇒ 64 Ki ≈ 16 个最省的来回、≈ 平均单 run 用量的 **2.3 倍**；**32 Ki 只有 1.2 倍**（约第 8 个来回起
 * 就开始反复压缩）。引擎「预算非正」的临界在 `ctx ≤ 2666`——那条才是致命线，64k 是**产品地板**。
 *
 * 病症（#318）：管理员把窗口手滑配成 2048、输出上限留空 ⇒ 门户**保存成功、零提示**，而 runner 的
 * 上游闸把整对元数据不发给引擎 ⇒ **压缩静默关闭**（界面上看不见，只有 runner 一条 warn）。
 * 有了这条下限，`ctx ≤ 2666` 那个死区**在门户里根本进不来**，不需要额外的提示逻辑。
 */
export const CONTEXT_WINDOW_MIN = 65_536;

/**
 * issue #318 + #325：`context_window` 的写侧校验。**三态**与其它字段同口径：
 *   * `undefined`（PATCH 没带这个键）⇒ 不校验、不改写；
 *   * `null` ⇒ 「没配窗口」（既有口径，读侧退到 `floor(ctx/4)` 也算不出 ⇒ `context_window_missing`）⇒
 *     不设下限（#318 正文第 3 条：缺窗口是另一条既有口径，本单不收紧它）；
 *   * 其它值 ⇒ ① **形态可得**（唯一判据 `positiveIntOrNull()`，#316/#325）② **`>= CONTEXT_WINDOW_MIN`**，
 *     否则 `400 validation_failed` + `details={field:'context_window', reason:'too_small'|'not_positive_integer', min, value}`
 *     ——**零新错误码**（§8.20），细分只靠 `details.reason`。
 *
 * ⚠ **返回值是归一后的 number**（#325）：调用方一律写这个返回值给网关，**不写原值**——今天写侧是
 * 原样透传（带外 `PATCH {"context_window":"262144"}` 网关就存成字符串 `'262144'`），于是脏形态会永久
 * 留在目录里。校验不过 ⇒ 抛错，**在发网关请求之前**返回（与 #296 的 `model_name_conflict` 同形状，
 * 网关零部分写入）。
 *
 * @returns {number|null|undefined} 归一后的窗口值（`undefined` = 本次不改，`null` = 清空/没配）
 */
function validateContextWindow(value) {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const window = positiveIntOrNull(value);
  if (window === null) {
    throw new LlmError('validation_failed', `上下文窗口必须是正整数（传入 ${value}）`, {
      en: `context_window must be a positive integer (received ${value})`,
      details: { field: 'context_window', reason: 'not_positive_integer', min: CONTEXT_WINDOW_MIN, value },
    });
  }
  if (window < CONTEXT_WINDOW_MIN) {
    throw new LlmError('validation_failed',
      `上下文窗口不能低于 ${CONTEXT_WINDOW_MIN}（传入 ${value}）。低于此值平台算不出正的压缩预算` +
      '（`窗口 − 输出上限 − max(2000, 10%×窗口)`），压缩会静默关闭', {
      en: `the context window cannot be below ${CONTEXT_WINDOW_MIN} (received ${value}). Below this value the platform cannot compute a positive compaction budget, so compaction would be silently disabled`,
      details: { field: 'context_window', reason: 'too_small', min: CONTEXT_WINDOW_MIN, value },
    });
  }
  return window;
}

/**
 * issue #316：**token 数的唯一形态判据 = 正整数**，与 `runner/lib/llm-models.js` 的 `positiveIntOrNull()`
 * 是**同一条规则**（镜像测试在对面：`portal/test/llm.test.js` ↔ `runner/test/llm-models.test.js`）：
 *   * **数字串**（`"262144"`、带空白的 `" 262144 "`、`"262144.0"`、`"1e3"`）与**整值浮点** → **归一成正整数**（返回 `number`）；
 *   * **真小数**（`262144.5`）/ `≤ 0` / `NaN` / `Infinity` / 非数字串 / 布尔 / 对象 → `null` = **不可得**。
 *     ⚠ 判不可得**不是**取整、**不是**兜底成 0：`262144.5` 是配错，floor 是在替管理员编一个他没填的数。
 *
 * 旧名字 `positiveNumberOrNull()` 写着「正数」、判据也确实只要求「正数」（注释原话「兼容历史上存成
 * 数字串的值」），于是 `262144.5` 这类值能在门户算出一个回退值、而 runner 不认它 ⇒
 * **门户显示着窗口、压缩静默关**（#316 的病症）。今天起「窗口可得」与「runner 能算出预算」是同一件事。
 *
 * 影响面（工单 feat-261019-06 定稿）：读侧的**生效值**（`effectiveMaxOutputTokens()` 的第三级回退）与
 * **心跳下行的取值**（`attachHeartbeatModelMetadata()`）。写侧的 1/4 硬上限本身（`≤ floor(ctx/4)`、
 * `model_info`/`litellm_params` 双写、`validation_failed`）**一字未动**，只是它读「窗口」用的就是这
 * 唯一一条判据（不另写一份 ⇒「1/4 既是上限又是回退」的同源性仍成立；真小数窗口现在在写侧也算
 * 「没窗口」⇒ `context_window_missing`，那是同一个口径的必然结果，不是放宽也不是收紧上限）。
 */
function positiveIntOrNull(value) {
  let raw = value;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return null;
    raw = Number(trimmed);
  }
  return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
}

/**
 * issue #309 切片 1：`max_output_tokens`（引擎侧单次 `generate_response` 的**输出预算上限**）。
 *
 * 三态与 `max_tokens`/定价同一口径：`undefined` = 不动、`null` = 清空、正整数 = 设定。
 *
 * 硬上限（决策者定稿）：**不得超过 `context_window` 的 1/4**。⚠ **它的定性是「产品约束」，
 * 不是「引擎安全的必需条件」**（2026-10-20 独立审计判过我们原来的措辞过度，按它改口）：
 *  1. 引擎真正的致命判据只有 `ctx - max(2000, ⌈10%·ctx⌉) - maxOutputTokens ≤ 0` ⇒ 抛
 *     `KitError code=invalid_budget`（`retryable=false`，实测文案 `Computed context budget must be
 *     positive (got -71)`，`src/compact/budget.js:23-25`，调用点 `src/loop/orchestrator.js:1141-1148`
 *     **没有 try/catch** ⇒ 第 1 轮之前就死，且错误现场只指向引擎、不指向门户那个输入框）。
 *  2. 本上限比那条临界**更严**（`ctx=262144`：临界 ≈235928，1/4 = 65536）⇒ 它会拒掉**引擎其实跑得动**
 *     的值（同一个例子填 `200000`：预算 35929 为正、能跑，只是几乎每轮都在压缩）。所以「不拦就会启动即死」
 *     只对**超过临界**的值成立，对「超过 1/4 但未超临界」的值不成立 —— 别拿它当安全不变量。
 *  3. 而且**带外配置根本不经过这里**（直接在 LiteLLM 上改的数、历史存量）⇒ 真正兜住致命面的是
 *     runner 侧那道注入的上游闸（切片 2b，`runner/lib/llm-models.js`），不是这条写侧校验。
 * 留着的理由是**产品性的**（决策者 #309 原话：1/4 是管理员能心算的数，不必先去翻预算公式；同时给输入
 * 留出窗口空间）。**要改这个比例得过决策者**，不要以「引擎兜得住」为理由自行放宽或拆掉。
 *
 * 零新错误码（§8.20）：一律 `validation_failed`，细分靠 `details.field` / `details.reason`。
 *
 * ⚠ **它读「窗口」只走 `positiveIntOrNull()`（#316），且它拿到的窗口已是 `validateContextWindow()` 的归一结果。**
 * 返回值是给写侧用的**归一后正整数**（#325：落库写归一结果、不写调用方原值）。本函数的入口闸仍比
 * `positiveIntOrNull()` **更严**（数字串 `"2000"` 今天照旧拒，`#309` 既有用例钉着）⇒ 这一步归一对本字段是
 * 恒等的，保留它的理由是「写侧永远不拿原值」这条形状不变量，而不是为了兼容数字串。
 */
function validateMaxOutputTokens(value, contextWindow) {
  if (value === undefined || value === null) return value;
  if (!Number.isInteger(value) || value < 1) {
    throw new LlmError('validation_failed', 'max_output_tokens 必须为正整数', {
      en: 'max_output_tokens must be a positive integer',
      details: { field: 'max_output_tokens' },
    });
  }
  const window = positiveIntOrNull(contextWindow);
  if (window === null) {
    // 没窗口就判不了 1/4 ⇒ 不能只改一半：放行了就是一个「配了预算却没配窗口」的半套配置落库，
    // 而且这个值能否成立根本无法审计。
    throw new LlmError('validation_failed', '设置 max_output_tokens 前必须先配置 context_window'
      + '（或窗口形态非法：token 数必须是正整数，真小数按未配置处理）', {
      en: 'context_window must be set before max_output_tokens (or its form is invalid: the token count must be a positive integer, and a fractional value is treated as unset)',
      details: { field: 'max_output_tokens', reason: 'context_window_missing' },
    });
  }
  const maxAllowed = Math.floor(window / 4);
  if (value > maxAllowed) {
    throw new LlmError(
      'validation_failed',
      `max_output_tokens 不能超过上限 = context_window 的 1/4（context_window=${window} ⇒ 上限 ${maxAllowed}，传入 ${value}）`,
      { en: `max_output_tokens must not exceed the limit of one quarter of context_window (context_window=${window} ⇒ limit ${maxAllowed}, received ${value})`, details: { field: 'max_output_tokens', max_allowed: maxAllowed, context_window: window } },
    );
  }
  // #325：归一后才是**落库的值**（本函数的入口闸已保证它是正整数 ⇒ 这里是恒等归一，但写侧不再拿原值）。
  return positiveIntOrNull(value);
}

/**
 * #309 定稿：`max_output_tokens` 与 `litellm_params.max_tokens` **绑死同值**（一处写、两处落）。
 *
 * 为什么必须双写——与 #296 的 `call_name`/`name`「各写各的」结论**相反**：本字段是**数据面参数**
 * 而不是展示元数据。`litellm_params.max_tokens` 是「调用方没发 `max_tokens` 时由 LiteLLM 注入给
 * 上游的那个值」（#309 事故里那个 131072 就是这么来的）；只写
 * `model_info.max_output_tokens` 就是「门户显示 2000、数据面仍旧默认值」的第二套真相源
 * （#296 拆的正是这类坑）。反过来只写 `litellm_params.max_tokens` 则门户列表与心跳下行
 * 没有权威可读。所以：**设定同值双写、清空一起清**，不存在「只改了一处」的中间态。
 *
 * 写入顺序上的约定：本函数**必须在 legacy `max_tokens` 处理之后调用**，同一次请求里两个字段
 * 都传时以绑定字段为准（不留半套）。`isCreate`：新建无旧值可清，`null` 就是不写该键。
 *
 * 为什么今天还要留着 `litellm_params.max_tokens`（切片 1.5 补的口径）：自 #309 切片 2 起 runner
 * 会在请求体里**显式**发 `max_tokens`，所以网关这份 `litellm_params.max_tokens` 已经**不再是引擎
 * 取值的来源**，它退化为「非平台调用方」的兜底 —— FDE 自己 curl 这个 endpoint、或在网关 UI 里
 * 试跑，都不会带 `max_tokens`，靠的就是它。**保留它的理由是这个，不是「引擎读它」**。
 */
function applyMaxOutputTokensWrite(params, modelInfo, value, { isCreate }) {
  if (value === undefined) return;
  if (value === null) {
    // 显式 null 是**门户发给网关的请求形状**里的清空语义（NULL_CLEARABLE_LITELLM_PARAMS 会从
    // litellm_params 与 model_info 两处移除）；params 侧用 delete，两边一起消失。
    // ⚠ 但那是**单测里的 fake** 的行为：真 LiteLLM v1.103.2 对 JSON `null` 是**忽略**语义（手工与门户
    // 两条路各实测一次：返 200 但值一字未动，issue #314）⇒ 真网关上今天**清不掉**，这个字段实际
    // 是「只能设值」。本文件保留这条形状（钉的是我们发什么，不是网关做什么）；要改行为就改这里
    // 并同步 portal.md §4.9（口径单一真相），别去把单测改松。
    if (isCreate) delete modelInfo.max_output_tokens;
    else modelInfo.max_output_tokens = null;
    delete params.max_tokens;
    return;
  }
  modelInfo.max_output_tokens = value;
  params.max_tokens = value;
}

/**
 * Validate a per-token USD rate. `undefined` means "leave unchanged"; `null` means "clear";
 * a finite non-negative number sets the rate. Units are USD per token, matching LiteLLM's
 * `input_cost_per_token` / `output_cost_per_token`.
 */
function validateCost(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new LlmError('validation_failed', `${field} 必须为非负数字（USD / token）`, { en: `${field} must be a non-negative number (USD per token)`, details: { field } });
  }
  return value;
}

export async function createModel(gateway, input = {}) {
  const client = getGatewayClient(gateway);
  validateMaxTokens(input.max_tokens);
  // #318：**次序**——窗口自身的两条判据（形态 + 下限）排在「输出上限 ≤ 窗口 1/4」**之前**。
  // 否则「窗口 1000 + 上限 500」会先报上限错（上限 250），把真正的病因（窗口配错了）藏起来。
  // 与 #325 一起：拿到的就是归一后的 number，下面落库一律用它，**不再拿 `input.context_window` 原值**。
  const contextWindow = validateContextWindow(input.context_window);
  // #309：新建只能拿本次提交的 context_window 判 1/4（没有「现存值」可退）。
  const maxOutputTokens = validateMaxOutputTokens(input.max_output_tokens, contextWindow);
  const inputCost = validateCost(input.input_cost_per_token, 'input_cost_per_token');
  const outputCost = validateCost(input.output_cost_per_token, 'output_cost_per_token');
  // #1174：两个 cache 费率走同一条 `validateCost`（0 合法），且同样只写 `litellm_params`。
  const cacheReadCost = validateCost(input.cache_read_input_token_cost, 'cache_read_input_token_cost');
  const cacheCreationCost = validateCost(input.cache_creation_input_token_cost, 'cache_creation_input_token_cost');
  const modelName = input.model_name ?? input.model_id;
  if (typeof modelName !== 'string' || !modelName.trim()) {
    throw new LlmError('validation_failed', 'model_id 为必填字段', { en: 'model_id is required', details: { field: 'model_id' } });
  }
  const upstreamModel = input.model ?? input.litellm_params?.model;
  if (typeof upstreamModel !== 'string' || !upstreamModel.trim()) {
    throw new LlmError('validation_failed', 'model 为必填字段', { en: 'model is required', details: { field: 'model' } });
  }
  const params = input.litellm_params == null
    ? { model: upstreamModel.trim(), litellm_credential_name: input.provider_id }
    : { ...input.litellm_params, model: upstreamModel.trim() };
  if (input.max_tokens === null) delete params.max_tokens;
  else if (input.max_tokens !== undefined) params.max_tokens = input.max_tokens;
  // Pricing belongs on litellm_params (LiteLLM strips pricing echoed back in model_info).
  if (inputCost !== null) params.input_cost_per_token = inputCost;
  if (outputCost !== null) params.output_cost_per_token = outputCost;
  if (cacheReadCost !== null) params.cache_read_input_token_cost = cacheReadCost;
  if (cacheCreationCost !== null) params.cache_creation_input_token_cost = cacheCreationCost;
  const suppliedInfo = input.model_info ?? {};
  const metadata = {
    ...(suppliedInfo.metadata ?? {}),
    ...(input.type === undefined ? {} : { type: input.type }),
    ...(input.tool_calling === undefined ? {} : { tool_calling: input.tool_calling === true }),
    ...(input.context_window === undefined ? {} : { context_window: contextWindow }),
  };
  const model_info = {
    ...suppliedInfo,
    mode: typeToMode(input.type),
    ...(input.name === undefined ? {} : { display_name: input.name }),
    ...(input.type === undefined ? {} : { type: input.type }),
    ...(input.tool_calling === undefined ? {} : { tool_calling: input.tool_calling === true }),
    ...(input.context_window === undefined ? {} : { context_window: contextWindow }),
    ...(Object.keys(metadata).length === 0 ? {} : { metadata }),
  };
  // #309：绑死双写必须在 legacy `max_tokens` 之后（见 applyMaxOutputTokensWrite）。
  applyMaxOutputTokensWrite(params, model_info, maxOutputTokens, { isCreate: true });
  const normalizedModelName = modelName.trim();
  const existingIds = new Set(
    gatewayModels(await client.listModels())
      .map(modelId)
      .filter((id) => id != null)
      .map(String),
  );
  try {
    const created = await client.createModel({
      model_name: normalizedModelName,
      litellm_params: params,
      model_info,
    });
    // 新模型已进目录 ⇒ 让 TTL 缓存立刻跟上（否则用户 60s 内会收到误导性的
    // 「模型已不存在」409，261118 实测）
    invalidateDataPlaneNameCache();
    return created;
  } catch (createError) {
    try {
      const modelsAfterFailure = gatewayModels(await client.listModels());
      const newlyAddedModels = modelsAfterFailure.filter((model) => {
        const id = modelId(model);
        return model?.model_name === normalizedModelName
          && id != null
          && !existingIds.has(String(id));
      });
      for (const model of newlyAddedModels) {
        const id = modelId(model);
        try {
          await client.deleteModel(id);
        } catch (rollbackError) {
          console.error('[llm] LiteLLM model create rollback failed', {
            model_id: id,
            status: rollbackError?.status ?? null,
          });
        }
      }
    } catch (rollbackError) {
      console.error('[llm] LiteLLM model create rollback failed', {
        stage: 'list_models',
        status: rollbackError?.status ?? null,
      });
    }
    throw createError;
  }
}

async function findGatewayModel(client, id) {
  const models = gatewayModels(await client.listModels());
  const found = models.find((model) => String(modelId(model)) === String(id));
  if (!found) throw new LlmError('not_found', '模型不存在', { httpStatus: 404, en: 'model not found' });
  return found;
}

/**
 * #296 定稿：模型有两个名字，职责不同，**不得互相顶替**。
 *   * `name` → `model_info.display_name`：**纯展示名**（既有语义，一字未改，兼容面保留）。
 *   * `call_name` → **顶层 `model_name`**：数据面调用名，即 FDE 请求实际发的那个名字
 *     （`fde_llm_bindings.*_model_name` 与 per-FDE 虚拟 key 的 `models` 白名单存的都是它）。
 * 门户改 `call_name` 会真的改数据面 ⇒ 从「只改展示名的误导面」变成**受管改名**，传播走
 * `reconcileDataPlaneNameRename()`（复用 #289 心跳对账那条路径，不另写并集逻辑）。
 */
export async function updateModel(gateway, id, {
  name, call_name, type, enabled, tool_calling, context_window, max_tokens, model,
  max_output_tokens,
  input_cost_per_token, output_cost_per_token,
  cache_read_input_token_cost, cache_creation_input_token_cost,
} = {}) {
  const client = getGatewayClient(gateway);
  validateMaxTokens(max_tokens);
  // #318：**次序与位置**——窗口自身的两条判据（形态 + 下限）既排在「输出上限 ≤ 窗口 1/4」**之前**，
  // 也排在**任何网关请求之前**（PATCH 要读的 `findGatewayModel` 也算请求）⇒ 窗口配错时网关**零请求**、
  // 零部分写入（与 #296 的 `model_name_conflict` 同一个形状）。理由：否则「窗口 1000 + 上限 500」会先报
  // 上限错（上限 250），把真正的病因（窗口配错了）藏起来。
  // #325：拿到的就是归一后的 number ⇒ 下面 `metadata` / `model_info` 一律写它，**不写调用方原值**。
  const contextWindow = validateContextWindow(context_window);
  const inputCost = validateCost(input_cost_per_token, 'input_cost_per_token');
  const outputCost = validateCost(output_cost_per_token, 'output_cost_per_token');
  const cacheReadCost = validateCost(cache_read_input_token_cost, 'cache_read_input_token_cost');
  const cacheCreationCost = validateCost(cache_creation_input_token_cost, 'cache_creation_input_token_cost');
  const pricingTouched = input_cost_per_token !== undefined || output_cost_per_token !== undefined
    || cache_read_input_token_cost !== undefined || cache_creation_input_token_cost !== undefined;
  // #296: 调用名非空且 trim 后非空；空串/空白/非字符串一律拒（数据面名不能为空，静默清空更不行）。
  let callName;
  if (call_name !== undefined) {
    if (typeof call_name !== 'string' || call_name.trim() === '') {
      throw new LlmError('validation_failed', 'call_name 必须是非空字符串（数据面调用名）', {
        en: 'call_name must be a non-empty string (the data-plane call name)',
        details: { field: 'call_name' },
      });
    }
    callName = call_name.trim();
  }
  let upstreamModel;
  if (model !== undefined) {
    if (typeof model !== 'string') {
      throw new LlmError('validation_failed', 'model 必须为字符串', { en: 'model must be a string', details: { field: 'model' } });
    }
    upstreamModel = model.trim() || undefined;
  }
  const current = await findGatewayModel(client, id);
  // #309：1/4 校验用的**有效** context_window——本次提交的新值优先（同一条 PATCH 里两者都改时
  // 不能拿旧窗口判新预算），否则退到该模型现存的 model_info.context_window（走 toModel，与门户
  // 列表同一个口径，不另取字段）。两者都没有 ⇒ 拒绝，不写半套。
  // ⚠ 本函数在 `validateContextWindow()` **之后**（#318 D2 的次序），且拿的是已归一的窗口值。
  const maxOutputTokens = validateMaxOutputTokens(
    max_output_tokens,
    context_window !== undefined ? contextWindow : toModel(current).context_window,
  );
  // #296 实测：LiteLLM **不拦同名**（两个 deployment 改成同一个 model_name 都返 200），而数据面
  // 按名字选 deployment ⇒ 同名之后同一个名字的请求会在两个 deployment 间轮询（真机探针 5 发
  // 打出 PROBE_B/PROBE_A 交替），且 `GET /v1/models` 只列一个 ⇒ 完全看不出来。故门户必须拦。
  // （改名不动 `model_info.id`，所以只有「别的模型占用同名」才算冲突。）
  if (callName !== undefined && callName !== current.model_name) {
    const conflicting = gatewayModels(await client.listModels())
      .filter((model) => String(modelId(model) ?? '') !== String(modelId(current) ?? ''))
      .find((model) => model?.model_name === callName);
    if (conflicting) {
      // 给人看的文案用【撞车模型的名字】（展示名优光，退到调用名），不要把 LiteLLM 主键
      // UUID 直接摊到管理员界面上（id 仍在 details 里，机器/运维要用它）。
      const clash = toModel(conflicting);
      const clashLabel = clash.name || clash.model_name || String(modelId(conflicting));
      throw new LlmError('model_name_conflict', `调用名「${callName}」已被模型「${clashLabel}」占用`, {
        en: `the call name "${callName}" is already taken by model "${clashLabel}"`,
        httpStatus: 409,
        details: { field: 'call_name', call_name: callName, conflicting_model_id: String(modelId(conflicting)) },
      });
    }
  }
  const currentEnabled = !isModelBlocked(current);
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    throw new LlmError('validation_failed', 'enabled 必须为 boolean', { en: 'enabled must be a boolean', details: { field: 'enabled' } });
  }
  if (enabled !== undefined && enabled !== currentEnabled) {
    if (enabled) await client.unblockModel(id);
    else await client.blockModel(id);
  }
  if (
    name !== undefined
    || callName !== undefined
    || type !== undefined
    || tool_calling !== undefined
    || context_window !== undefined
    || max_tokens !== undefined
    || max_output_tokens !== undefined
    || upstreamModel !== undefined
    || pricingTouched
  ) {
    const info = current.model_info ?? {};
    const metadata = { ...(info.metadata ?? {}) };
    if (type !== undefined) metadata.type = type;
    if (tool_calling !== undefined) metadata.tool_calling = tool_calling === true;
    if (context_window !== undefined) metadata.context_window = contextWindow;
    // #296: `call_name` 只进**顶层** `model_name`（数据面）。实测：LiteLLM 改数据面名**不会**
    // 顺手改或清 `model_info.display_name`（探针：改名后 display_name 原值仍在），所以两个字段
    // 可以同一条 PATCH 各写各的。
    const update = { model_id: id, ...(callName === undefined ? {} : { model_name: callName }) };
    if (name !== undefined || type !== undefined || tool_calling !== undefined || context_window !== undefined
      || max_output_tokens !== undefined) {
      update.model_info = {
        ...info,
        ...(type === undefined ? {} : { type, mode: typeToMode(type) }),
        ...(name === undefined ? {} : { display_name: name }),
        ...(tool_calling === undefined ? {} : { tool_calling: tool_calling === true }),
        ...(context_window === undefined ? {} : { context_window: contextWindow }),
        metadata,
      };
    }
    if (upstreamModel !== undefined || max_tokens !== undefined || max_output_tokens !== undefined || pricingTouched) {
      const params = { ...(current.litellm_params ?? {}) };
      if (upstreamModel !== undefined) params.model = upstreamModel;
      if (max_tokens === null) delete params.max_tokens;
      else if (max_tokens !== undefined) params.max_tokens = max_tokens;
      // #309：绑死双写——同一份规则把值落到**两处**：`model_info.max_output_tokens`（权威位，
      // 门户列表与心跳下行读它）与 `litellm_params.max_tokens`（引擎真正送到 provider 的那个），
      // 传 null 则两处一起消失（见 applyMaxOutputTokensWrite 的「为什么与 #296 相反」）。
      // 前提：上面 model_info 块的触发条件已包含 `max_output_tokens !== undefined` ⇒ 这里
      // `update.model_info` 一定存在，不需要再兼容缺失分支。
      if (max_output_tokens !== undefined) {
        applyMaxOutputTokensWrite(params, update.model_info, maxOutputTokens, { isCreate: false });
      }
      // Explicit null clears the rate: LiteLLM removes a field that arrives as null from
      // both litellm_params and model_info (NULL_CLEARABLE_LITELLM_PARAMS). Omitting it
      // would instead leave the stored value untouched.
      if (input_cost_per_token === null) params.input_cost_per_token = null;
      else if (inputCost !== null) params.input_cost_per_token = inputCost;
      if (output_cost_per_token === null) params.output_cost_per_token = null;
      else if (outputCost !== null) params.output_cost_per_token = outputCost;
      // #1174：两个 cache 费率同一三态（显式 null 写 null 清空 / 非 null 值写值 / undefined 不碰）。
      if (cache_read_input_token_cost === null) params.cache_read_input_token_cost = null;
      else if (cacheReadCost !== null) params.cache_read_input_token_cost = cacheReadCost;
      if (cache_creation_input_token_cost === null) params.cache_creation_input_token_cost = null;
      else if (cacheCreationCost !== null) params.cache_creation_input_token_cost = cacheCreationCost;
      update.litellm_params = params;
    }
    await client.updateModel(update);
    // ⚠ 失效必须紧跟**写成功**那一刻，不能等下面那次读回：读回（findGatewayModel）自己也会
    // 失败（网关抖/条目刚改完还没稳定），一失败就 throw ⇒ 写已落地而缓存还是旧的，正是
    // 本 PR 要修的那个 bug 换个入口（261118 审计 MED①）。
    invalidateDataPlaneNameCache();
  }
  const updated = toModel(await findGatewayModel(client, id));
  return updated;
}

export async function deleteModel(gateway, id) {
  const client = getGatewayClient(gateway);
  const current = await findGatewayModel(client, id);
  const result = await client.deleteModel(current.model_info?.id ?? id);
  invalidateDataPlaneNameCache();
  return result;
}

function slot(model_id, name, type) {
  if (model_id == null) return null;
  if (typeof name !== 'string' || name.length === 0) {
    throw new LlmGatewayError(502, '当前生效的 LiteLLM 绑定缺少数据面模型名', { en: 'Active LiteLLM binding is missing the data-plane model name' });
  }
  return { model_id, name, type };
}

/** Internal full binding read. api_key is the LiteLLM virtual key and must not be logged or exposed. */
export async function getFdeLlmConfig(pool, userId) {
  const r = await pool.query(
    `SELECT provider_id, api_key, gateway, gateway_user_id, key_id, key_alias, state,
            main_model_id, main_model_name, embedding_model_id, embedding_model_name,
            vision_model_id, vision_model_name, budget_usd, budget_period
       FROM fde_llm_bindings
      WHERE fde_id = $1 AND state = 'active' AND gateway = 'litellm'`,
    [userId],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    provider_id: row.provider_id,
    provider_name: row.provider_id,
    gateway: row.gateway,
    gateway_user_id: row.gateway_user_id ?? null,
    key_id: row.key_id ?? null,
    key_alias: row.key_alias,
    api_key: row.api_key ?? null,
    budget_usd: row.budget_usd == null ? null : Number(row.budget_usd),
    budget_period: row.budget_period ?? null,
    main: slot(row.main_model_id, row.main_model_name, 'text'),
    embedding: slot(row.embedding_model_id, row.embedding_model_name, 'embedding'),
    vision: slot(row.vision_model_id, row.vision_model_name, 'vision'),
  };
}

/**
 * Data-plane model name drift reconciliation (issue #261014 slice A).
 *
 * Both `fde_llm_bindings.*_model_name` and the per-FDE virtual key's `models` allow-list are
 * snapshots taken at bind time. When LiteLLM's data-plane `model_name` is renamed out-of-band
 * (model_info.id unchanged) both go stale, and every request is then rejected with a misleading
 * `auth` error ("The requested model '…' is not available for this API key").
 *
 * Order matters: widen the key allow-list **first**, then write the DB back. The reverse order
 * produces "DB already says the new name, key allow-list still holds the old one" ⇒ still 403.
 * If `/key/update` fails we do **not** write anything: 宁可继续 403，也不要造出 DB/key 分叉。
 */
const HEARTBEAT_NAME_SLOTS = [
  { slot: 'main', idColumn: 'main_model_id', nameColumn: 'main_model_name' },
  { slot: 'embedding', idColumn: 'embedding_model_id', nameColumn: 'embedding_model_name' },
  { slot: 'vision', idColumn: 'vision_model_id', nameColumn: 'vision_model_name' },
];

/** Single-slot module TTL cache for the gateway model catalog (name map + per-name metadata). */
const dataPlaneNameCache = { client: null, at: 0, map: null };

/**
 * 缓存代际号：只在 `invalidateDataPlaneNameCache()` 里自增。
 *
 * 为什么要它（261118 审计自查发现的 race）：`dataPlaneNameMap()` 会 `await listModels()`，
 * 而在这次 await 期间可能有人写模型并失效缓存；等它回来，**旧快照**会被无条件写回缓存，
 * 于是「失效」被这趟在飞的读悄悄撤销，用户继续吃 60s 的过期快照。
 * 修法：读侧在 await **之前**记下代际号，写回缓存时**只有代际没变**才落盘；变了就只把
 * 这一趟的结果返回给当前调用方（它拿到的是它自己那趟的真实读数），不污染缓存。
 */
let dataPlaneNameCacheGeneration = 0;

/**
 * 丢弃「数据面名 / id 映射」的 TTL 缓存。
 *
 * 为什么必须显式失效（261118 实测的真 bug）：缓存只有 TTL（60s）过期这一条出路，
 * **写路径从不失效** ⇒ 管理员刚建好的模型，用户在最多 60 秒内发消息会撞
 * `409 llm_model_not_found`，而文案是「绑定的主模型在 LLM 网关里**已不存在**」——
 * 模型明明在目录里（同一时刻 `GET /model/info` 能查到），错误信息把「缓存旧」说成了
 * 「模型没了」，运维会去查错方向。删除模型时反向同理（旧缓存里还在 ⇒ 放行）。
 *
 * 口径：**只在写路径调用**（create/update/delete model、credential 变更）；
 * 读路径一律靠 TTL，别在热路径上加失效（心跳每 15s 一趟，失效等于每趟都打网关）。
 */
export function invalidateDataPlaneNameCache() {
  dataPlaneNameCacheGeneration += 1;
  dataPlaneNameCache.client = null;
  dataPlaneNameCache.at = 0;
  dataPlaneNameCache.map = null;
}

function errorStatus(error) {
  return error?.httpStatus ?? error?.status ?? error?.cause?.httpStatus ?? null;
}

function configuredNameSlots(row) {
  return HEARTBEAT_NAME_SLOTS.filter(({ idColumn, nameColumn }) => Boolean(row[idColumn]) && Boolean(row[nameColumn]));
}

/**
 * 一次 `GET /model/info` 同时产出两份索引 ⇒ **只打网关一趟**（缓存只有一份，不能为了元数据再跳一次）：
 *   * `names`：`model_info.id → model_name`（#289 名字漂移除账用）
 *   * `byName`：`model_name → toModel(model)`（#309 切片 1：心跳下行元数据用）
 *
 * `byName` 特意以**数据面名**为键：心跳要带的是「按对账后的新名选中的那个 deployment」的值，
 * 按旧名取会带错部署（改名之后旧名根本不存在或已属于另一个）。
 * 值直接走 `toModel()` ⇒ 与门户模型列表**同一份读侧语义**，不另取字段。
 */
function indexGatewayModels(payload) {
  const names = new Map();
  const byName = new Map();
  for (const model of gatewayModels(payload)) {
    const id = modelId(model);
    const name = model?.model_name;
    if (id == null || typeof name !== 'string' || name.length === 0) continue;
    names.set(String(id), name);
    // 同名多 deployment（LiteLLM 不拦同名，#296 实测）时取目录里第一个：不猜轮询结果，
    // 取确定性的那一份，同一个输入永远得同一个输出。
    if (!byName.has(name)) byName.set(name, toModel(model));
  }
  return { names, byName };
}

/** Reuse the module's own response parsing: gatewayModels() + modelId(), never a second parser. */
async function loadDataPlaneNameMap(client, { listModels }) {
  const payload = listModels ? await listModels() : await client.listModels();
  return indexGatewayModels(payload);
}

/** @returns {Promise<{names: Map<string,string>, byName: Map<string,object>}>} */
async function dataPlaneNameMap(client, { now, ttlMs, listModels }) {
  const at = now();
  if (ttlMs > 0 && dataPlaneNameCache.client === client && dataPlaneNameCache.map
    && at - dataPlaneNameCache.at <= ttlMs) {
    return dataPlaneNameCache.map;
  }
  const generationAtStart = dataPlaneNameCacheGeneration;
  const map = await loadDataPlaneNameMap(client, { listModels });
  // 在飞的这一趟期间有人失效过缓存（写模型/credential）⇒ 本次读数可能已经过期，
  // **只返回给当前调用方，不写回缓存**（否则等于把失效悄悄撤销掉）。
  if (generationAtStart === dataPlaneNameCacheGeneration) {
    dataPlaneNameCache.client = client;
    dataPlaneNameCache.at = at;
    dataPlaneNameCache.map = map;
  }
  return map;
}

/**
 * @returns {Promise<{effective: Record<string,string>, byName: Map<string,object>|null}>}
 *          `effective`：slot → 下行用的数据面名（只对账成功的槽位是新名，其余仍是存量）；
 *          `byName`：数据面名 → `toModel()` 视图（#309 心跳元数据），**取不到目录时为 null**。
 */
async function reconcileHeartbeatNames(pool, userId, row, client, { now, ttlMs, listModels, updateKey }) {
  const slots = configuredNameSlots(row);
  const effective = Object.fromEntries(slots.map(({ slot, nameColumn }) => [slot, row[nameColumn]]));
  let index;
  try {
    index = await dataPlaneNameMap(client, { now, ttlMs, listModels });
  } catch (error) {
    // Gateway is unreachable: the heartbeat path must not be dragged down by gateway flapping.
    console.warn('[llm] binding model name reconcile skipped', {
      fde_id: userId, reason: 'model_list_unavailable', error_status: errorStatus(error),
    });
    // 目录拿不到 ⇒ 元数据也无从谈起：交回 null，调用方按「无值」处理（键不出现），不抛错。
    return { effective, byName: null };
  }
  const map = index.names;

  const drifts = [];
  for (const { slot, idColumn, nameColumn } of slots) {
    const current = map.get(String(row[idColumn]));
    if (current == null) {
      // Slice A stays silent-fail on purpose: this is the heartbeat path, so throwing only hits
      // agentd, never the user. The user-visible fail-fast lives in slice B's message precheck.
      console.warn('[llm] binding model name reconcile skipped', {
        fde_id: userId, slot, reason: 'unknown_model_id', model_id: String(row[idColumn]),
      });
      continue;
    }
    if (current !== row[nameColumn]) drifts.push({ slot, nameColumn, from: row[nameColumn], to: current });
  }
  if (drifts.length === 0) return { effective, byName: index.byName };

  // Keep the old names in the allow-list: dropping them is not required to fix the 403 and would
  // risk rejecting in-flight traffic that still carries the stale name.
  const allowModels = [...new Set([...slots.map(({ nameColumn }) => row[nameColumn]), ...drifts.map((d) => d.to)])];
  const writeAllowList = updateKey ? (body) => updateKey(body) : (body) => client.updateKey(body);
  try {
    await writeAllowList({ key: row.api_key, models: allowModels });
  } catch (error) {
    console.warn('[llm] binding model name reconcile failed', {
      fde_id: userId, slots: drifts.map((d) => d.slot), error_status: errorStatus(error),
    });
    return { effective, byName: index.byName };
  }

  const params = [userId, ...drifts.map((d) => d.to)];
  const setClauses = drifts.map((d, index) => `${d.nameColumn} = $${index + 2}`);
  try {
    await pool.query(
      `UPDATE fde_llm_bindings SET ${setClauses.join(', ')}, updated_at = now()
        WHERE fde_id = $1 AND state = 'active'`,
      params,
    );
  } catch (error) {
    // The allow-list now accepts both names, so keeping the old name downstream stays servable.
    console.warn('[llm] binding model name reconcile failed', {
      fde_id: userId, slots: drifts.map((d) => d.slot), reason: 'binding_update_failed', error_status: errorStatus(error),
    });
    return { effective, byName: index.byName };
  }

  for (const drift of drifts) effective[drift.slot] = drift.to;
  return { effective, byName: index.byName };
}

/**
 * #309 切片 1：心跳下行的模型元数据（决策者定稿）。
 *
 * **只在非 null 时带键**：没有值就整个键都不出现，而不是写 `key: null`（runner 切片 2 用「键在不
 * 在」判有无，不解析 null）。#316/#317 之后「没值」是**三种**：① 连 `context_window` 都没配；
 * ② 窗口形态两侧都不认（真小数 / ≤0 / 非数字 ⇒ `positiveIntOrNull()` 判不可得）；③（下行侧不会发生，
 * 但压缩侧会）窗口小到 1/4 兜底仍算不出正预算 ⇒ runner 那道上游闸把整对拦掉——
 * ⚠ 行为变化（有意）：`context_window` 配了但没手填过预算的存量部署，现在会**开始带**
 * `context_window` + `max_output_tokens=ctx/4` 两个键，不再与 #309 之前逐字节相同；而**不传
 * gateway 的老调用形状**一个字节都不变（兼容面，llm.test.js / llm-reconcile.test.js 钉着）。
 * 值直接取 `toModel()` 的生效值 ⇒ **不在心跳里另算一次除法**，回退生效后这里自然带上。
 * 只给 `main`：embedding / vision 的上下文窗口不进 output 预算，切片 1 不下发。
 * 元数据缺席（网关抖动 / 未注入 client / 目录里找不到这个名字）都走同一条「不写键」路径。
 */
function attachHeartbeatModelMetadata(target, model) {
  if (!model) return;
  // #316：下行的是**归一后的正整数**（同一个 positiveIntOrNull）：真小数 / 非数字串算不出就不带键，
  // 而不是把一个 runner 一定会丢掉的值发下去（那正是「门户显示着窗口、runner 丢键 ⇒ 压缩静默关」）。
  const contextWindow = positiveIntOrNull(model.context_window);
  const maxOutputTokens = positiveIntOrNull(model.max_output_tokens);
  if (contextWindow !== null) target.context_window = contextWindow;
  if (maxOutputTokens !== null) target.max_output_tokens = maxOutputTokens;
}

/**
 * issue #1081：会话 `model` 的**派生** SQL 片段——唯一真相源 `fde_llm_bindings.main_model_name`。
 *
 * 谓词与下面 `getFdeLlmHeartbeatModels` 的 WHERE **逐字同源**（active + litellm + 非空虚拟 key），
 * 并把心跳在 JS 侧的两条 falsy 判据一并写进 WHERE（SQL 侧没有 JS，必须等价落到谓词里）：
 *   * `main_model_id IS NOT NULL AND <> ''`：对应心跳 `if (!row?.main_model_id) return null`——
 *     空串 `''` 在 JS 是 falsy，`IS NOT NULL` 单独不足以等价，故补 `<> ''`，否则空串两边结论相反。
 *   * `main_model_name IS NOT NULL AND <> ''`：心跳对「id 有、名缺/空」是**抛错**（整次心跳失败、
 *     runner 退回占位 config），派生侧没有抛错这条路 ⇒ 最诚实的对应行为是**不显示**（子查询落空 =
 *     null），绝不把空串当模型名显示出去。
 * 两处任一侧改动都必须同步另一侧（心跳 ⇒ runner 真正用的模型；本片段 ⇒ 门户展示 + claim ticket 下发）。
 *
 * ⚠ 这是**标量子查询**而非 JOIN：`RETURNING` 不能 JOIN，而会话读侧五处（fetchSession /
 * listSessions / 三处 RETURNING）必须口径一致，故统一用子查询 + 同一份片段常量，避免五份手写漂移。
 * `fde_llm_bindings.fde_id` 是 PRIMARY KEY ⇒ 等值命中主键，每行一次索引查找，无行数放大。
 *
 * @param {string} userIdExpr 关联到会话属主（= fde_id）的 SQL 表达式：读侧 SELECT 传 `'s.user_id'`，
 *        `INSERT/UPDATE … RETURNING` 里传 `'chat_sessions.user_id'`（RETURNING 的相关子查询按目标行解析）。
 *
 * ⚠ 语义口径（与前端顶标同源，别当 run 级真值）：这一列回答的是「**下一个 run 会用哪个模型**」，
 * **不是**「当前这个 run 正在用哪个」——后者前端拿不到（`runs` 表没有 model 列，`run_start` 也不在
 * SSE 白名单，运行态语义事件一律不下发）。三条时间线：
 *   * **run 内部永不变**：`runner/worker.js:650` 的 `resolveRunModel` 在 run 开始处算一次、只塞进
 *     引擎 config（`:718`），引擎每轮 LLM 调用复用它 ⇒ 长 run 全程锁在 RUN_START 那一刻的快照上；
 *   * **下一个 run 生效**：心跳默认 15000ms（`runner/agentd.js:62` 的 `ERIX_HEARTBEAT_MS`）
 *     ⇒ 改绑定后最多 15s，下一个 RUN_START 带新名；
 *   * **护栏**：run 进行中改绑定后端直接拒（本文件 `409 active_run_conflict`，需 `force=true`）。
 *
 * ⚠ 与心跳抛错分支的等价（#1081 评审）：`getFdeLlmHeartbeatModels` 除了主模型判据，还对
 *   **embedding / vision 槽**有一条抛错分支（约 1222 行）：
 *     `if ((row.embedding_model_id && !row.embedding_model_name) || (row.vision_model_id && !row.vision_model_name)) throw 502`
 *   ——即「某副槽有 id 但 name 缺失/空串」时**整次心跳抛错**，runner 拿不到 models、退回占位 config。
 *   心跳用的是 JS falsy（`''` 也算缺），故下面用 `COALESCE(..., '')` 把 NULL 折成空串后比空串，逐字等价。
 *   派生侧最诚实的对应是**不显示**（子查询落空 = null），绝不宣称「下一个 run 会用这个模型」：
 *   这种脏绑定下 runner 根本不会用主模型名跑，若仍显示主名等于撒谎。
 */
export function fdeActiveBindingModelNameSql(userIdExpr) {
  return `(SELECT b.main_model_name FROM fde_llm_bindings b
             WHERE b.fde_id = ${userIdExpr} AND b.state = 'active' AND b.gateway = 'litellm'
               AND b.api_key IS NOT NULL AND b.api_key <> ''
               AND b.main_model_id IS NOT NULL AND b.main_model_id <> ''
               AND b.main_model_name IS NOT NULL AND b.main_model_name <> ''
               AND NOT (COALESCE(b.embedding_model_id, '') <> '' AND COALESCE(b.embedding_model_name, '') = '')
               AND NOT (COALESCE(b.vision_model_id, '') <> '' AND COALESCE(b.vision_model_name, '') = ''))`;
}

/** issue #1081：会话 DTO 的派生模型列名（**五处读侧 + rowToSession 必须同这一份**）。 */
export const SESSION_BOUND_MODEL_COLUMN = 'bound_model_name';

/** issue #1081：把派生子查询装成 SELECT/RETURNING 里的一列（列名见 `SESSION_BOUND_MODEL_COLUMN`）。 */
export function sessionBoundModelSelectSql(userIdExpr) {
  return `${fdeActiveBindingModelNameSql(userIdExpr)} AS ${SESSION_BOUND_MODEL_COLUMN}`;
}

/** Model ids are LiteLLM model_info.id strings and need no join to a Station-owned catalog. */
export async function getFdeLlmHeartbeatModels(pool, userId, opts = {}) {
  const r = await pool.query(
    `SELECT main_model_id, main_model_name,
            embedding_model_id, embedding_model_name,
            vision_model_id, vision_model_name,
            api_key
       FROM fde_llm_bindings
      WHERE fde_id = $1 AND state = 'active' AND gateway = 'litellm'
        AND api_key IS NOT NULL AND api_key <> ''`,
    [userId],
  );
  const row = r.rows[0];
  if (!row?.main_model_id) return null;
  if (!row.main_model_name) {
    throw new LlmGatewayError(502, '当前生效的 LiteLLM 绑定缺少数据面模型名', { en: 'Active LiteLLM binding is missing the data-plane model name' });
  }
  if ((row.embedding_model_id && !row.embedding_model_name) || (row.vision_model_id && !row.vision_model_name)) {
    throw new LlmGatewayError(502, '当前生效的 LiteLLM 绑定缺少数据面模型名', { en: 'Active LiteLLM binding is missing a data-plane model name' });
  }
  // Backward compatibility: without an injected gateway client nothing is reconciled, so the
  // heartbeat keeps returning exactly the stored snapshot (internal.js behaviour is unchanged).
  const { gateway = null, now = Date.now, ttlMs = 60_000, listModels = null, updateKey = null } = opts ?? {};
  let names = null;
  // #309：数据面名 → 模型元数据（`toModel` 视图）。**只有注了 gateway 才会有**：旧的两参调用形状
  // 不碰网关，也就一个字节都不变（兼容面，llm.test.js / llm-reconcile.test.js 钉着）。
  let metaByName = null;
  if (gateway) {
    const reconciled = await reconcileHeartbeatNames(pool, userId, row, getGatewayClient(gateway), { now, ttlMs, listModels, updateKey });
    names = reconciled.effective;
    metaByName = reconciled.byName;
  }
  const nameFor = (slot, stored) => names?.[slot] ?? stored;
  const mainName = nameFor('main', row.main_model_name);
  const models = { main: { model: mainName, type: 'text' } };
  // #309 切片 1：按**对账后的名字**取同一个 deployment 的元数据（按存量旧名取会在改名后带错部署）。
  attachHeartbeatModelMetadata(models.main, metaByName?.get(mainName) ?? null);
  if (row.embedding_model_id) {
    models.embedding = { model: nameFor('embedding', row.embedding_model_name), type: 'embedding' };
  }
  if (row.vision_model_id) {
    models.vision = { model: nameFor('vision', row.vision_model_name), type: 'vision' };
  }
  return models;
}

/**
 * #296：门户「受管改名」（PATCH `call_name` → 数据面 `model_name`）之后的**立即**对账。
 *
 * 为什么要它：#289 的对账只挂在 U4 心跳上，最坏 ≈15s（心跳）+ 60s（TTL）才铺平；管理员改完名
 * 立刻去试仍会拿到误导性的 auth 403。本函数把同一条对账推到改名后立即发生。
 *
 * **它是复用者，不是第二份实现**：只负责「哪些绑定受影响」这一句 SELECT，动作逐个交给
 * `getFdeLlmHeartbeatModels(...)`——判据、**先 `updateKey` 把白名单扩成新旧名并集、后回写
 * `fde_llm_bindings`** 的顺序、四种保守放行全部沿用 #289。另写一份并集就是第二个会过期的真相源。
 *
 * ⚠ **`gateway` 必须是 `ctx.llmGateway` 单例**（§8.25：`model_list` 映射的 TTL 缓存按 client 对象
 *   身份分槽，现造 client ⇒ 每个受影响绑定多打一次 `GET /model/info`）。
 * 参数位置单独摆 `gateway` 而不是塞进 opts，就是为了让「接线传 null」在 http.js 里显眼可审。
 *
 * 两个刻意的细节：
 *   * 改名前刚跑过的心跳会把**旧名**留在 TTL 缓存里 ⇒ 直接走默认 TTL 会得出「没漂移」的空对账，
 *     所以**第一条**绑定用 `ttlMs: 0` 强制重取映射（顺手把共享缓存刷成新名），其余条走默认 TTL
 *     ⇒ 整次改名**只打一次** `GET /model/info`（有用例钉住）。
 *   * 改名本身已经在 LiteLLM 落定 ⇒ 对账失败**不得**把 PATCH 拖成 500：整体 try/catch，只结构化
 *     warn，最坏退回「心跳 ≤15s+60s 自愈」的旧口径。
 *
 * @returns {Promise<{status: 'reconciled'|'no_bindings'|'skipped', reason?: string, bindings: string[]}>}
 *          可观测汇总（不进响应体，与 #289 切片 B2 同一口径）；本函数**不抛错**。
 */
export async function reconcileDataPlaneNameRename(pool, gateway, modelId, opts = {}) {
  if (!gateway) {
    // 接线缺席（例如没起 LiteLLM profile）：改名照样生效，漂移交心跳。
    return { status: 'skipped', reason: 'no_gateway_client', bindings: [] };
  }
  const { now = Date.now, listModels = null, updateKey = null } = opts ?? {};
  // 谓词逐字同 getFdeLlmHeartbeatModels（active + litellm + 非空虚拟 key），只多一条「哪个槽位引用了这个 id」。
  let affected;
  try {
    affected = await pool.query(
      `SELECT fde_id FROM fde_llm_bindings
        WHERE state = 'active' AND gateway = 'litellm'
          AND api_key IS NOT NULL AND api_key <> ''
          AND ($1 IN (main_model_id, embedding_model_id, vision_model_id))`,
      [String(modelId)],
    );
  } catch (error) {
    console.warn('[llm] rename reconcile skipped', {
      model_id: String(modelId), reason: 'binding_lookup_failed', error_status: errorStatus(error),
    });
    return { status: 'skipped', reason: 'binding_lookup_failed', bindings: [] };
  }
  const rows = affected.rows ?? [];
  if (rows.length === 0) return { status: 'no_bindings', bindings: [] };

  const bindings = [];
  let primed = false;
  for (const row of rows) {
    const fdeId = row.fde_id;
    try {
      // 首跳 ttlMs=0：绕过改名前那份旧映射；后续跳复用刚被刷新的缓存。
      await getFdeLlmHeartbeatModels(pool, fdeId, {
        gateway, now, ttlMs: primed ? 60_000 : 0, listModels, updateKey,
      });
      bindings.push(String(fdeId));
    } catch (error) {
      // getFdeLlmHeartbeatModels 里只有「槽位缺数据面名」会抛（502）；对账本体自己 warn 不抛。
      console.warn('[llm] rename reconcile skipped', {
        model_id: String(modelId), fde_id: fdeId, reason: 'binding_unreconcilable', error_status: errorStatus(error),
      });
    }
    primed = true; // 映射已被强制取过一次（成不成都不再重取）：N 个受影响绑定只打一次网关
  }
  return { status: 'reconciled', bindings };
}

/**
 * 发消息路径的「绑定的模型 id 还在不在网关里」预检（issue #261014 切片 B2）。
 *
 * 为什么需要它：Station 存的是 LiteLLM `model_info.id`。模型被删除/重建 ⇒ **id 变**，
 * 绑定里的 id 成为孤儿。心跳路径（切片 A）对这种情形只 `warn`（`reason: 'unknown_model_id'`，
 * 那里只有 agentd 看得见），用户发消息仍会入队，然后在 run 里撞一个看不懂的错。
 * 本函数把同一判据搬到**发消息**这条路上，变成用户看得见的 409。
 *
 * 口径（与切片 A 的三条保守放行同源，但方向相反：这里是 fail-fast）：
 *   * 只读**活绑定**（谓词逐字同心跳那条 SELECT）；无活绑定 ⇒ 直接放行——「没配 LLM」
 *     是 `409 llm_not_configured`（§4.3）的既有职责，本函数不插它的队。
 *   * **逐个已配置槽位**查 `model_info.id`：命中 ⇒ 过；不命中 ⇒ 抛 `llm_model_not_found`。
 *   * **拿映射本身失败（网关不可达）⇒ 一律放行**：网关抖一下不能让用户发不出消息。
 *   * **只读**：零写库、零 `updateKey`——名字漂移的回写是心跳对账的事（切片 A/B1）。
 *
 * TTL 缓存按 client 对象身份分槽，所以调用方必须复用 `ctx.llmGateway` 单例（同 B1）。
 *
 * @param gateway `ctx.llmGateway` 单例（或任何带 `listModels` 的 client）；缺失 ⇒ 不检（`skipped`）。
 * @param listModels 注入的网关列表替身（测试用，避开真 HTTP）。
 * @returns {Promise<{status: 'pass'|'skipped', reason: string, slots?: string[], error_status?: number|null}>}
 *          可观测标记（不放响应体，只供调用方记日志）；抛错才是失败信号。
 */
export async function assertBindingModelsResolvable(pool, userId, opts = {}) {
  const { gateway = null, now = Date.now, ttlMs = 60_000, listModels = null } = opts ?? {};
  if (!gateway) return { status: 'skipped', reason: 'no_gateway_client' };
  // 谓词逐字同 getFdeLlmHeartbeatModels（active + litellm + 非空虚拟 key）；只读，不加 FOR UPDATE。
  const r = await pool.query(
    `SELECT main_model_id, main_model_name,
            embedding_model_id, embedding_model_name,
            vision_model_id, vision_model_name,
            api_key
       FROM fde_llm_bindings
      WHERE fde_id = $1 AND state = 'active' AND gateway = 'litellm'
        AND api_key IS NOT NULL AND api_key <> ''`,
    [userId],
  );
  const row = r.rows[0];
  // 无活绑定（或旧数据没主模型槽）：交给 `409 llm_not_configured` 说，本预检不拦截。
  if (!row?.main_model_id) return { status: 'pass', reason: 'no_active_binding' };
  const slots = configuredNameSlots(row);
  if (slots.length === 0) return { status: 'pass', reason: 'no_configured_slot' };

  // #309：同一个 TTL 缓存现在携两份索引（`names` + `byName`）——本预检是第二个消费者，
  // 拿的是**同一趟** `GET /model/info`（不因为心跳要元数据就多打一次，用例钉着）。
  let index;
  try {
    index = await dataPlaneNameMap(getGatewayClient(gateway), { now, ttlMs, listModels });
  } catch (error) {
    // fail-open（故意）：网关不可达时用户照常发消息，错误在 run 里由 worker 面报。
    const observed = { status: 'pass', reason: 'model_list_unavailable', error_status: errorStatus(error) };
    console.warn('[llm] message precheck skipped', { fde_id: userId, ...observed });
    return observed;
  }

  for (const { slot, idColumn, nameColumn } of slots) {
    const modelId = String(row[idColumn]);
    if (index.names.has(modelId)) continue;
    // 给人看的名词优先用绑定里存的调用名（用户就认得这个名字），**模型 id 是 UUID**（LiteLLM
    // 主键）只当排障引用放在括号里；details 两个都给（前端文案要名字，日志/运维要 id）。
    const boundName = typeof row[nameColumn] === 'string' ? row[nameColumn].trim() : '';
    throw new LlmError(
      'llm_model_not_found',
      `绑定的${SLOT_LABELS[slot] ?? slot}${boundName ? `「${boundName}」` : ''}在 LLM 网关里已不存在（模型 id ${modelId}）：请到管理台 /admin 重新选模型后再发送（无权限请联系管理员）`,
      {
        en: `the bound ${slot} model${boundName ? ` "${boundName}"` : ''} no longer exists in the LLM gateway (model id ${modelId}): pick a model again in the /admin console before sending (contact an administrator if you lack permission)`,
        httpStatus: 409,
        details: { slot, model_id: modelId, ...(boundName ? { model_name: boundName } : {}) },
        // 「管理员改配后可重试」：本预检零副作用且不写幂等台账，同 key 原样重试能重新占位（§1.4）；
        // 但盲目立即重试仍是同一码——解法只有一个（改配）。
        retryable: true,
      },
    );
  }
  return { status: 'pass', reason: 'all_slots_resolved', slots: slots.map(({ slot }) => slot) };
}

const SLOT_LABELS = { main: '主模型', embedding: '嵌入模型', vision: '视觉模型' };

/**
 * issue #905：「该 FDE 的 LLM 上游配好了吗」——建 run 前的**唯一一道**预检（两道串调）。
 *
 * 为什么住在这里（而不是 http 层）：`INSERT INTO runs` 的唯一出口是 `sessions.postMessage`，
 * 而它有**三条**调用路（`http.js` 人发消息 / `macro-scheduled.js` 宏任务 run /
 * `macro-dispatcher.js` 只读审查 run）。判据写在 http 层只盖住第一条 ⇒ 后两条在无 active
 * binding 的 FDE 上照样建得出 run，然后走 #802 那条老路：runner 拿不到 endpoint/apiKey，
 * run 要么卡着、要么跑出一个看不懂的错。收口到出口 = 三条路一次覆盖，第四条路以后加进来也自动受益。
 *
 * 两道口径（与 #41 / #261014 B2 逐字同源，**一条语义都没改**）：
 *   1. **绑定存在性（硬拦）**：谓词逐字照搬原先 `http.js` 里那条 `SELECT 1 FROM fde_llm_bindings …`
 *      （`state='active'` + `gateway='litellm'` + `api_key` 非空 + `main_model_id IS NOT NULL`）。
 *      不命中 ⇒ 抛 `llm_not_configured`。**三处调用方都必须硬拦**，拿不到网关也一样。
 *   2. **模型 id 可解析性**：直接转交既有 `assertBindingModelsResolvable`，`gateway` **原样透传**
 *      （它的 `model_info.id → model_name` TTL 缓存按 client 对象身份分槽，包一层就会假绿）。
 *      网关不可达时它一律放行（fail-open）；`gateway` 缺失 ⇒ 它自己 `skipped`——宏侧拿不到网关
 *      就只过第二道，与 fail-open 同一取向。
 *
 * 失败面（位置红线由调用方保证）：本函数**只读**、零副作用；调用点必须在**开业务事务与写
 * transcript 之前**，失败不留用户消息、不入队 run、幂等层走 `release` 不把失败钉进台账。
 *
 * @param {object} pool 读绑定的连接池/客户端
 * @param {string} userId 会话属主（= FDE 的 users.id）
 * @param {object} [opts]
 * @param {object} [opts.gateway] `ctx.llmGateway` 单例本体（**不许包一层**）；缺省 ⇒ 只过第一道。
 * @param {Function} [opts.listModels] 注入的网关列表替身（测试用，透给第二道）。
 * @returns {Promise<object|undefined>} 第二道的可观测标记（第一道不过 ⇒ 抛错）。
 * @throws {FdeLlmPrecheckError} `llm_not_configured`（第一道）
 * @throws {LlmError} `llm_model_not_found`（第二道，既有形状不变）
 */
export async function assertFdeLlmReady(pool, userId, { gateway = null, listModels = null } = {}) {
  // 第一道：谓词逐字照搬原先 `http.js` 的 `handlePostMessage` 里那条（issue #41，一字不改；文案与状态码也逐字不变）。
  const bound = await pool.query(
    `SELECT 1
       FROM fde_llm_bindings b
      WHERE b.fde_id = $1 AND b.state = 'active' AND b.gateway = 'litellm'
        AND b.api_key IS NOT NULL AND b.api_key <> '' AND b.main_model_id IS NOT NULL
      LIMIT 1`,
    [userId],
  );
  if (!bound.rows?.length) {
    throw new FdeLlmPrecheckError(
      'llm_not_configured',
      '该 FDE 未配置 LLM 上游，请在管理台配置',
      { status: 409, en: 'This FDE has no LLM upstream configured; please configure it in the admin console' },
    );
  }
  // 第二道：gateway **原样透传**（缓存按 client 对象身份分槽）；不可达时它自己 fail-open 放行。
  return assertBindingModelsResolvable(pool, userId, { gateway, listModels });
}

export async function getFdeLlmEcho(pool, fdeName) {
  const u = await pool.query(`SELECT id FROM users WHERE fde_name = $1 AND status = 'active'`, [fdeName]);
  if (u.rows.length === 0) throw new LlmError('not_found', '不存在', { httpStatus: 404, en: 'not found' });
  const config = await getFdeLlmConfig(pool, u.rows[0].id);
  if (!config) return null;
  return { ...config, api_key: config.api_key == null ? null : maskKey(config.api_key) };
}

// ── issue #719：每 FDE 周期额度（USD / 周期）的读写 ───────────────────────────────
// 口径：额度单位 USD / 周期，周期由 LiteLLM 的 budget_duration 决定（白名单 '1d'/'1mo'，默认 '1mo'），金额落 max_budget；
// portal **绝不自算 token、也绝不换算周期**，用量全读 LiteLLM 自己的端点。

function numOrNull(value) {
  // 空白串必须算「没有读数」而不是 0（`Number('  ') === 0`）：钱没有「空白」这种值，只有「有」和「无」，
  // 而 0 会被前端读成「一分没花」（issue #800 评审 SHOULD-2）。
  if (value == null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return !Number.isFinite(n) ? null : n;
}

function intOr0(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

// 把 keyInfo 的响应（形如 { info: { max_budget, budget_duration, budget_reset_at, spend } }，
// 也可能是平铺）收成额度视图；budget_usd/budget_period 一律取 DB（真相），其余取网关读数。
// spend_scope 是前端标签的**唯一依据**：网关 spend 是运行计数器——只有 key 上存在 budget_duration
// 时才按周期归零（⇒ 'period'，本周期已用）；无 budget_duration（无额度）时是终身累计（⇒ 'lifetime'）。
// 实测 dev <fde_name> 的 key spend=0.084178176，而近 14 天日聚合合计只有 0.038631168 ⇒ 无额度时把
// spend 当「今日已用」是错的，必须按 spend_scope 区分；前端不要自己重新推导。
//
// 第 4 个参数 `model`（#1092）：**会话详情 DTO 的 `model` 的同一份真相源** ——
// `fde_llm_bindings.main_model_name`（`getFdeLlmConfig` 的 `config.main.name`，见 slot()），只是**搭 quota 的便车**
// 顺带带出来，好让「当前主模型」这个纯 FDE 级信息在**无会话**时也能渲染（顶栏徽标是全局位置，数据本就不该绑会话）。
// 传 `config.main?.name ?? null`（getFdeBudget）⇒ 有 active 绑定即为主模型名；
// 无 active 绑定时 getFdeBudget 在打网关 keyInfo 之前就抛 `not_found`（压根走不到这里）⇒ 端点响应是
// `{ quota: null, reason: 'no_binding' }`，本就没有 quota、自然无 model，语义正确。
function projectQuota(dbBudgetUsd, dbBudgetPeriod, infoPayload, model) {
  const info = (infoPayload && typeof infoPayload === 'object' && infoPayload.info
    && typeof infoPayload.info === 'object') ? infoPayload.info : (infoPayload ?? {});
  const maxBudget = numOrNull(info.max_budget);
  const budgetDuration = info.budget_duration ?? null;
  const spend = numOrNull(info.spend);
  const remaining = maxBudget == null ? null : maxBudget - (spend ?? 0);
  return {
    budget_usd: dbBudgetUsd,
    budget_period: dbBudgetPeriod,
    max_budget: maxBudget,
    budget_duration: budgetDuration,
    budget_reset_at: info.budget_reset_at ?? null,
    spend,
    remaining,
    spend_scope: budgetDuration ? 'period' : 'lifetime',
    // #1092：与会话 DTO `model` 同源（main_model_name）；未显式传（如管理侧 key-usage 复用本投影）⇒ null。
    model: model ?? null,
  };
}

/**
 * 设一个 FDE 的周期额度（USD / 周期，周期白名单 '1d'/'1mo'）。顺序：先网关 updateKey（含额度或清空），
 * 后回写 DB；网关失败**不写 DB**（宁可保持旧值，也不造 DB/key 分叉）；非法值在打网关前就拒（零网关调用）。
 */
export async function setFdeBudget(pool, { fdeName, budgetUsd, budgetPeriod = DEFAULT_BUDGET_PERIOD, gateway } = {}) {
  if (!(budgetUsd === null || isFinitePositiveBudget(budgetUsd))) {
    throw new LlmError('validation_failed',
      `budget_usd 必须为 null（不限额）或 ≤ ${BUDGET_MAX_USD} 的有限正数`,
      { en: `budget_usd must be null (no limit) or a finite positive number ≤ ${BUDGET_MAX_USD}`, details: { field: 'budget_usd' } });
  }
  // 设了额度才校验周期；budgetUsd===null（清空额度）时周期被忽略并一并清空，故不必校验。
  if (budgetUsd !== null && !isValidBudgetPeriod(budgetPeriod)) {
    throw new LlmError('validation_failed',
      `budget_period 必须是 ${BUDGET_PERIODS.map((p) => `'${p}'`).join(' 或 ')}（不能自己换算：'30d'⇒月、'7d'⇒每周一、'1m'⇒1 分钟）`,
      { en: `budget_period must be one of ${BUDGET_PERIODS.map((p) => `'${p}'`).join(' or ')} (do not convert yourself: '30d' means a month, '7d' means every Monday, '1m' means one minute)`, details: { field: 'budget_period' } });
  }
  const hasBudget = isFinitePositiveBudget(budgetUsd);
  const period = hasBudget ? budgetPeriod : null;
  const gatewayClient = getGatewayClient(gateway);

  // 建议 4：事务**不跨网关调用**（updateKey 有 10s 超时，不该在持 advisory lock 时网络 I/O）。
  // ① 先读 binding（不持锁）拿 api_key + generation；网关失败 ⇒ 什么都没写（事务尚未开）。
  const u = await pool.query(`SELECT id FROM users WHERE fde_name = $1 AND status = 'active'`, [fdeName]);
  if (u.rows.length === 0) throw new LlmError('not_found', '不存在', { httpStatus: 404, en: 'not found' });
  const userId = u.rows[0].id;
  const before = await pool.query(
    `SELECT api_key, generation FROM fde_llm_bindings WHERE fde_id = $1 AND state = 'active' AND gateway = 'litellm'`,
    [userId],
  );
  const beforeRow = before.rows[0];
  if (!beforeRow || !beforeRow.api_key) {
    throw new LlmError('not_found', '没有生效的 LiteLLM 绑定', { httpStatus: 404, en: 'no active litellm binding' });
  }
  const apiKeyBefore = beforeRow.api_key;
  const generationBefore = beforeRow.generation;

  // ② 事务外调 updateKey（有额度⇒原样下发白名单周期；无额度⇒显式清空两项，主 agent 真机验过 200 且两列清空）。
  const body = hasBudget
    ? { key: apiKeyBefore, max_budget: budgetUsd, budget_duration: budgetPeriod }
    : { key: apiKeyBefore, max_budget: null, budget_duration: null };
  await gatewayClient.updateKey(body);

  // ③ 短事务：advisory lock → 重读 binding（api_key + generation）；变了⇒说明期间发生了 key 轮换/重绑，
  //    刚才的 updateKey 可能打在了旧 key 上 ⇒ 抛 409 让调用方重试；未变才 UPDATE。**网关失败不写 DB** 仍成立
  //    （updateKey 在上面已报，根本不会走到这）。
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`llm-binding:${fdeName}`]);
    const cur = await client.query(
      `SELECT api_key, generation FROM fde_llm_bindings WHERE fde_id = $1 FOR UPDATE`,
      [userId],
    );
    const curRow = cur.rows[0];
    if (!curRow || curRow.api_key !== apiKeyBefore || curRow.generation !== generationBefore) {
      await client.query('COMMIT').catch(() => {});
      throw new LlmError('conflict',
        '写入额度期间该 FDE 的 key 被轮换/重绑，请重试', { httpStatus: 409, en: 'the key for this FDE was rotated or rebound while the budget was being written; please retry' });
    }
    // 周期列：有额度才写，无额度随金额一并清空（保持配对 CHECK）。
    await client.query(
      `UPDATE fde_llm_bindings SET budget_usd = $2, budget_period = $3, updated_at = now() WHERE fde_id = $1`,
      [userId, hasBudget ? budgetUsd : null, period],
    );
    await client.query('COMMIT');
  } catch (err) {
    // ROLLBACK 失败不静默吞（写侧已尽力，但回滚异常要留痕）。
    await client.query('ROLLBACK').catch((rerr) => console.warn('setFdeBudget ROLLBACK failed:', rerr?.message ?? rerr));
    throw err;
  } finally {
    client.release();
  }

  // ④ COMMIT 后回读 quota 失败**不让整个 PUT 报错**（写入已生效）：返回 DB 里的值并忽略回读失败。
  try {
    return await getFdeBudget(pool, { fdeName, gateway });
  } catch (readbackErr) {
    console.warn('setFdeBudget: commit 后回读网关额度失败，返回 DB 口径（spend/remaining 置 null）:', readbackErr?.message ?? readbackErr);
    // #1092 评审修 1：回读失败只是**网关不可达**，DB 仍在 ⇒ model 仍要带（与成功路径 getFdeBudget→projectQuota
    // 同形，否则同一 PUT 端点两种形状，违背「形状同 GET」的文档承诺）。**不碰网关**，只再查一次 DB，且复用
    // #1081 的同源片段 fdeActiveBindingModelNameSql（谓词与心跳/会话派生同源，不手抄第二份）：有 active 绑定即真值，否则 null。
    // ⚠ 这次 DB 查询**自身也要兜住**（#1092 评审修 1）：本分支的全部意义是「写入已生效，别让回读失败把 PUT 变成错误」。
    //   若再取 model 也抛（DB 抖动），绝不能让它把 PUT 拖成 500 ⇒ 降级 model=null 并留 warn（不静默吞）。
    let model = null;
    try {
      const modelRow = await pool.query(`SELECT ${fdeActiveBindingModelNameSql('$1')} AS model`, [userId]);
      model = modelRow.rows?.[0]?.model ?? null;
    } catch (modelErr) {
      console.warn('setFdeBudget: 回读失败后再取 model 也失败，model 降级为 null（不影响已生效的写入）:', modelErr?.message ?? modelErr);
    }
    return {
      budget_usd: hasBudget ? budgetUsd : null,
      budget_period: period,
      max_budget: hasBudget ? budgetUsd : null,
      budget_duration: period,
      budget_reset_at: null,
      spend: null,
      remaining: null,
      spend_scope: hasBudget ? 'period' : 'lifetime',
      model,
    };
  }
}

/** 读一个 FDE 的周期额度 + 额度态（binding 取 DB 真相，额度明细取网关 keyInfo）。绝不外汋完整 api_key。 */
export async function getFdeBudget(pool, { fdeName, gateway } = {}) {
  const u = await pool.query(`SELECT id FROM users WHERE fde_name = $1 AND status = 'active'`, [fdeName]);
  if (u.rows.length === 0) throw new LlmError('not_found', '不存在', { httpStatus: 404, en: 'not found' });
  const config = await getFdeLlmConfig(pool, u.rows[0].id);
  if (!config || !config.api_key) {
    throw new LlmError('not_found', '没有生效的 LiteLLM 绑定', { httpStatus: 404, en: 'no active litellm binding' });
  }
  const info = await getGatewayClient(gateway).keyInfo(config.api_key);
  // #1092：顺手把「当前主模型」搭在 quota 上带出（与会话 DTO model 同源 = main_model_name），供无会话时的顶栏徽标。
  return projectQuota(config.budget_usd ?? null, config.budget_period ?? null, info, config.main?.name ?? null);
}

/**
 * **只为审计取旧额度**：只读本地 DB（`fde_llm_bindings.budget_usd / budget_period`），**绝不打网关**。
 *
 * 为什么不是 `getFdeBudget`（PR #991 返修 / issue #986）：`getFdeBudget` 为了投影额度明细（spend /
 * remaining / reset_at）会拿 binding 的 api_key 去 `getGatewayClient(gateway).keyInfo(...)`。拿它取审计
 * 旧值有两个代价：
 *   1. **为记一笔账多打一次 LiteLLM**（写操作本身已经打过 updateKey，读侧再搭一次）；
 *   2. keyInfo 抖一下会抛 ⇒ `previous_*` 被记成 `null`，而 `null` 在额度面里同时是「不限额」的
 *      意思——「网关没读到」与「本来就没额度」被混成一坨，把一个**已知的** DB 真相记成了假账。
 *
 * 口径：用户不存在 / 无 active litellm binding ⇒ `null`，**不抛**（审计取旧值失败不许影响业务写）。
 * 只 SELECT 那两列：不拉 api_key（本函数的理由就是「不碰凭据、不打网关」），不拼 quota 视图。
 */
export async function getFdeBudgetFromDb(pool, { fdeName } = {}) {
  const u = await pool.query(`SELECT id FROM users WHERE fde_name = $1 AND status = 'active'`, [fdeName]);
  if (u.rows.length === 0) return null;
  const b = await pool.query(
    `SELECT budget_usd, budget_period FROM fde_llm_bindings
      WHERE fde_id = $1 AND state = 'active' AND gateway = 'litellm'`,
    [u.rows[0].id],
  );
  const row = b.rows[0];
  if (!row) return null;
  // NUMERIC 列 PG 以字符串回，与 `getFdeLlmConfig` 同口径转数字；未设额度⇒ null（不猜 0）。
  return {
    budget_usd: row.budget_usd == null ? null : Number(row.budget_usd),
    budget_period: row.budget_period ?? null,
  };
}

/** 近 N 天（默认 30，上限 90）每日用量，读 LiteLLM 自己的聚合端点；日期区间按本地 UTC+8（timezone=480）。 */
export async function getFdeBudgetUsage(pool, { fdeName, gateway, days = 30 } = {}) {
  const d = Number.isFinite(days) && days >= 1 ? Math.min(Math.floor(days), 90) : 30;
  const u = await pool.query(`SELECT id FROM users WHERE fde_name = $1 AND status = 'active'`, [fdeName]);
  if (u.rows.length === 0) throw new LlmError('not_found', '不存在', { httpStatus: 404, en: 'not found' });
  const config = await getFdeLlmConfig(pool, u.rows[0].id);
  if (!config || !config.gateway_user_id) {
    throw new LlmError('not_found', '没有生效的 LiteLLM 绑定', { httpStatus: 404, en: 'no active litellm binding' });
  }
  // 本地 UTC+8：把 UTC 时刻平移 480 分钟后取 ISO 日期前缀，得到的就是北京时间那一天。
  const nowMs = Date.now();
  const isoDaysAgo = (n) => new Date(nowMs + 480 * 60_000 - n * 86_400_000).toISOString().slice(0, 10);
  const payload = await getGatewayClient(gateway).userDailyActivity({
    user_id: config.gateway_user_id,
    start_date: isoDaysAgo(d - 1),
    end_date: isoDaysAgo(0),
    timezone: 480,
  });
  const results = Array.isArray(payload?.results) ? payload.results : (Array.isArray(payload) ? payload : []);
  const dayRows = results
    .map((r) => {
      const m = (r && typeof r.metrics === 'object' && r.metrics !== null) ? r.metrics : (r ?? {});
      return {
        date: r?.date ?? r?.timestamp ?? null,
        spend: numOrNull(m.spend) ?? 0,
        prompt_tokens: intOr0(m.prompt_tokens),
        completion_tokens: intOr0(m.completion_tokens),
        total_tokens: intOr0(m.total_tokens),
        api_requests: intOr0(m.api_requests),
      };
    })
    .filter((row) => row.date != null)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const totals = {
    spend: dayRows.reduce((sum, row) => sum + (numOrNull(row.spend) ?? 0), 0),
    total_tokens: dayRows.reduce((sum, row) => sum + row.total_tokens, 0),
  };
  return { days: dayRows, totals };
}

// ── issue #808：用户面「我自己的额度 / 用量」──────────────────────────────────
// 与 §4.10 管理侧**同源投影**：字段口径、spend_scope 判据、「查不到 / 无读数一律 null 不得猜 0」
// 全部走 getFdeBudget / getFdeBudgetUsage，本模块**只加一层身份语义**（人取 session 的 fde_name，
// 没有参数面），不复制一份投影逻辑。

/**
 * 读「当前用户自己」的周期额度。三态，且**绝不把网关故障吞成空态**：
 *  - 有 active litellm 绑定 ⇒ `{ quota, reason: null }`，quota 与 getFdeBudget 逐字同形（复用，不复制）；
 *  - 无 active 绑定 ⇒ `{ quota: null, reason: 'no_binding' }`。判据是底层 getFdeBudget 抛的
 *    `LlmError` 且 `code === 'not_found'`（getFdeBudget 对「用户不存在」与「无 active litellm binding」
 *    都抛 not_found；用户面这里 session 已带 fde_name 且账号必为 active，故 not_found ⇔ 无绑定）。
 *  - 网关错误（`LlmGatewayError` / 其他任何异常）**原样向上抛**，绝不收成空态——吞了就把「网关挂了」
 *    显示成「你还没绑定」，那是撒谎（与 listFdeKeyUsage「无读数≠0」同源纪律）。
 */
export async function getSelfQuota(pool, { fdeName, gateway } = {}) {
  try {
    const quota = await getFdeBudget(pool, { fdeName, gateway });
    return { quota, reason: null };
  } catch (err) {
    // 只认「无绑定」这一种业务空态；其余（含 LlmGatewayError、未知 code）一律原样抛出。
    if (err instanceof LlmError && err.code === 'not_found') {
      return { quota: null, reason: 'no_binding' };
    }
    throw err;
  }
}

/** 读「当前用户自己」的近 N 天用量。**直接委托** getFdeBudgetUsage，不复制逻辑（同投影、同 days 上限）。 */
export async function getSelfUsage(pool, { fdeName, gateway, days = 30 } = {}) {
  return getFdeBudgetUsage(pool, { fdeName, gateway, days });
}

/**
 * 进程内额度缓存（按 fde_name 分桶 + TTL），给 `GET /api/me/llm-quota` 用。
 * - 默认 ttlMs = 30s：网关把 key 花费写回聚合态默认 60s 一拍，比这更快的缓存/轮询只会**放大网关压力
 *   而不增加信息**，30s 是「够新、不放大」的折中。
 * - 注入 `now` 只为单测能推进时钟过 TTL；实现里除默认参数外**不直接读 `Date.now()`**。
 * - **绝不缓存错误**：缓存只在调用方拿到成功值后 `set`；抛错时调用方不调 `set`，故下一次仍会真打网关
 *   （缓存本体只存成功值，`get` 未命中/过期一律 `undefined`）。
 */
export function createQuotaCache({ ttlMs = 30_000, now = () => Date.now() } = {}) {
  const store = new Map();
  return {
    get(fdeName) {
      const hit = store.get(fdeName);
      if (!hit) return undefined;
      // 到点即过期（>=）：过期顺手删除，避免无界增长。
      if (now() - hit.storedAt >= ttlMs) {
        store.delete(fdeName);
        return undefined;
      }
      return hit.value;
    },
    set(fdeName, value) {
      store.set(fdeName, { value, storedAt: now() });
    },
    clear() {
      store.clear();
    },
  };
}

// ── issue #800：整表读「本周期已用金额」（管理台用户列表「周期 / 用量」列）────────────────
// 一次 `/key/list` 覆盖全部虚拟 key（实测 v1.103.2：size 上限 100，对象带 spend / max_budget /
// budget_duration / budget_reset_at / token）。匹配键是 **`fde_llm_bindings.key_id` == 网关 `token`**
// （实测 key_id 存的就是虚拟 key 明文的 sha256 hex，与 token 逐字相等）；**不用 key_alias 匹配**
// ——重铸/吊销会留下同别名旧行，按别名匹配会串到别人的钱上。
const KEY_USAGE_PAGE_SIZE = 100;   // 网关 `/key/list` 的 size 上限
const KEY_USAGE_MAX_PAGES = 20;    // 保险丝：20 页 = 2000 个 key，远超本项目规模

/** 全部 active litellm 绑定的额度态一览；每行复用 projectQuota 的字段与 spend_scope 判据。 */
export async function listFdeKeyUsage(pool, { gateway } = {}) {
  const client = getGatewayClient(gateway);
  const byToken = new Map();
  let pages = 0;
  let declaredPages = 0;
  let lastCount = 0;
  for (let page = 1; page <= KEY_USAGE_MAX_PAGES; page += 1) {
    const payload = await client.listKeys({ page, size: KEY_USAGE_PAGE_SIZE, return_full_object: true });
    const keys = Array.isArray(payload?.keys) ? payload.keys : [];
    for (const item of keys) {
      if (item && typeof item === 'object' && item.token != null) byToken.set(String(item.token), item);
    }
    pages = page;
    lastCount = keys.length;
    const total = intOr0(payload?.total_pages);
    if (total > 0) declaredPages = total;
    if (keys.length === 0 || page >= (declaredPages > 0 ? declaredPages : 1)) break;
  }
  // 「这是部分结果」必须说出来，不能混在 200 里当全量：网关报了总页数却没取完（保险丝到顶）、
  // 或它干脆没报总页数却给了满满一页（下一轮可能还有）——两种都算 truncated。
  // 没匹配上的绑定走「无读数」分支（前端渲染 `—`），**不谎称一分没花**。
  const truncated = declaredPages > 0 ? declaredPages > pages : lastCount >= KEY_USAGE_PAGE_SIZE;
  const bindings = await pool.query(
    `SELECT u.fde_name, b.budget_usd, b.budget_period, b.key_id
       FROM fde_llm_bindings b
       JOIN users u ON u.id = b.fde_id
      WHERE b.state = 'active' AND b.gateway = 'litellm'
      ORDER BY u.fde_name ASC`,
  );
  return {
    truncated,
    rows: bindings.rows.map((row) => {
      const dbBudgetUsd = row.budget_usd == null ? null : Number(row.budget_usd);
      const dbPeriod = row.budget_period ?? null;
      const key = row.key_id == null ? null : (byToken.get(String(row.key_id)) ?? null);
      // 网关里没有这条 key ⇒ 只有 DB 口径，spend/remaining 一律 null（**不得猜 0**，0 会被读成「没花钱」）。
      if (!key) {
        return {
          fde_name: row.fde_name,
          budget_usd: dbBudgetUsd,
          budget_period: dbPeriod,
          max_budget: null,
          budget_duration: null,
          budget_reset_at: null,
          spend: null,
          remaining: null,
          spend_scope: null,
          model: null, // #1092：与下方 projectQuota 分支同形（管理侧不显式传 model ⇒ null）。
        };
      }
      return { fde_name: row.fde_name, ...projectQuota(dbBudgetUsd, dbPeriod, key) };
    }),
  };
}

function validateSlotModel(model, { slot, slotName, modelId, providerId }) {
  // #1091：允许类型走 slotAcceptsType、tool_calling 要求走 slotRequiresToolCalling（单源），
  // ⚠ 错误文案逐字不变（已被既有用例钉住）：期望列表由 SLOT_MODEL_TYPES[slot].join('/') 拼出。
  const allowedTypes = SLOT_MODEL_TYPES[slot];
  const fail = (message, en) => {
    // issue #803 S2-D3：本处 fail 是局部闭包（仅一个形参 message），英文对加为第二个可选形参；省略时行为逐字不变。
    throw new LlmError('validation_failed', message, {
      en,
      details: { field: slotName, model_id: modelId },
    });
  };
  if (isModelBlocked(model)) fail(`${slotName} 模型已停用`, `the ${slotName} model is disabled`);
  // #1174：四价不全（缺 input/output 或任一 cache 费率）的模型一律不可绑定。这是唯一的后端硬闸，
  // 同时覆盖管理员开户（validateFdeLlmSelection）与 FDE 改配（selectGatewayModels）两条入口；
  // 存量绑定不经过这里，所以存量照旧可跑，只在面板告警。
  const pricing = modelPricing(model);
  if (!pricing.pricing_configured || !pricing.cache_pricing_configured) {
    fail(`${slotName} 模型定价不全，不可用`, `the ${slotName} model has incomplete pricing and is unavailable`);
  }
  const actualCredential = modelCredentialName(model);
  if (providerId && actualCredential !== providerId) fail(`${slotName} 模型与 credential 不匹配`, `the ${slotName} model does not match the credential`);
  const type = modelType(model);
  if (!slotAcceptsType(slot, type)) fail(`${slotName} 模型类型不匹配（期望 ${allowedTypes.join('/')}，实际 ${type}）`, `the ${slotName} model type does not match (expected one of ${allowedTypes.join('/')}, got ${type})`);
  if (slotRequiresToolCalling(slot) && !modelToolCalling(model)) fail(`${slotName} 模型不支持 tool_calling`, `the ${slotName} model does not support tool_calling`);
  return model;
}

async function selectGatewayModels(gateway, { providerId, mainModelId, embeddingModelId, visionModelId }) {
  const client = getGatewayClient(gateway);
  const models = gatewayModels(await client.listModels());
  const select = (slot, slotName, id) => {
    if (id == null) return null;
    const model = models.find((item) => String(modelId(item)) === String(id));
    if (!model) {
      throw new LlmError('validation_failed', `${slotName} 模型不存在`, {
        en: `the ${slotName} model does not exist`,
        details: { field: slotName, model_id: id },
      });
    }
    return validateSlotModel(model, {
      slot, slotName, modelId: id, providerId,
    });
  };
  return {
    client,
    main: select('main', 'main', mainModelId),
    embedding: select('embedding', 'embedding', embeddingModelId),
    vision: select('vision', 'vision', visionModelId),
  };
}

async function ensureGatewayUser(client, { fdeName, userId }) {
  const result = await client.createUser({ user_email: `fde-${fdeName}@station.invalid` });
  const gatewayUserId = result?.user_id ?? result?.id;
  if (typeof gatewayUserId !== 'string' || !gatewayUserId) {
    throw new LlmGatewayError(502, 'LiteLLM 未返回 user_id', { en: 'LiteLLM did not return a user_id' });
  }
  return gatewayUserId;
}

function selectedModelNames(selectedModels) {
  return [...new Set([selectedModels.main, selectedModels.embedding, selectedModels.vision]
    .filter(Boolean)
    .map((model) => model.model_name)
    .filter((name) => typeof name === 'string' && name.length > 0))];
}

function isMissingGatewayKeyError(error) {
  const message = [error?.upstreamMessage, error?.message, error?.code]
    .filter((value) => typeof value === 'string')
    .join(' ');
  return /(?:\b(?:virtual\s+)?key\b|\btoken\b).{0,80}\b(?:not found|does not exist|doesn't exist|not exist|unknown|missing|not present|could not be found|cannot be found)\b|\b(?:not found|does not exist|doesn't exist|not exist|unknown|missing|not present|could not be found|cannot be found).{0,80}\b(?:key|token)\b|\bno (?:such )?(?:virtual )?key\b/i.test(message);
}

async function generateFdeKey(client, { fdeId, fdeName, gatewayUserId, selectedModels, budgetUsd, budgetPeriod }) {
  const userId = gatewayUserId || await ensureGatewayUser(client, { fdeName, userId: fdeId });
  const result = await client.generateKey({
    models: selectedModelNames(selectedModels),
    user_id: userId,
    key_alias: `fde-${fdeName}`,
    metadata: { fde_id: fdeId, fde_name: fdeName },
    // 坑 2（key 轮换丢额度）：重铸 key 时必须把 DB 里的额度 + 周期重新下发到新 key，
    // 否则轮换一次丢一次（不变式 3：DB 是真相、key 是牲口）。周期原样透传，绝不换算。
    ...(isFinitePositiveBudget(budgetUsd)
      ? { max_budget: budgetUsd, budget_duration: budgetPeriod }
      : {}),
  });
  if (typeof result?.key !== 'string' || !result.key) {
    throw new LlmGatewayError(502, 'LiteLLM 未返回虚拟密钥', { en: 'LiteLLM did not return a virtual key' });
  }
  return {
    gatewayUserId: userId,
    apiKey: result.key,
    keyId: result.key_id ?? result.token_id ?? result.id ?? null,
    keyAlias: result.key_alias ?? `fde-${fdeName}`,
  };
}

/**
 * Save a binding and reconcile its model-restricted virtual key. `api_key` is no
 * longer an upstream credential; upstream secrets belong to LiteLLM credentials.
 */
export async function setFdeLlmConfig(pool, {
  actorId = null, fdeName, provider_id, api_key, main_model_id, embedding_model_id = null, vision_model_id = null,
  force = false, allowAwaitingCredential = false, onlyIfMissing = false, gateway,
} = {}) {
  if (typeof provider_id !== 'string' || provider_id === '') {
    throw new LlmError('validation_failed', 'provider_id 为必填字段', { en: 'provider_id is required', details: { field: 'provider_id' } });
  }
  if (typeof main_model_id !== 'string' || main_model_id === '') {
    throw new LlmError('validation_failed', 'main_model_id 为必填字段', { en: 'main_model_id is required', details: { field: 'main_model_id' } });
  }
  if (api_key !== undefined && api_key !== null && api_key !== '') {
    throw new LlmError('validation_failed', '上游 API key 必须保存在 LiteLLM credential 中，不得按 FDE 提交', {
      en: 'the upstream API key must be stored in a LiteLLM credential and must not be submitted per FDE',
      details: { field: 'api_key' },
    });
  }

  const gatewayClient = getGatewayClient(gateway);
  let selected;
  if (!onlyIfMissing) {
    selected = await selectGatewayModels(gatewayClient, {
      providerId: provider_id, mainModelId: main_model_id, embeddingModelId: embedding_model_id, visionModelId: vision_model_id,
    });
  }
  const client = await pool.connect();
  let oldKey = null;
  let oldWasGatewayKey = false;
  let generated = null;
  let updatedExistingKey = false;
  let oldKeyMissing = false;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`llm-binding:${fdeName}`]);
    const statusFilter = allowAwaitingCredential
      ? `status IN ('active', 'awaiting_credential')`
      : `status = 'active'`;
    const u = await client.query(`SELECT id, fde_name FROM users WHERE fde_name = $1 AND ${statusFilter}`, [fdeName]);
    if (u.rows.length === 0) throw new LlmError('not_found', '不存在', { httpStatus: 404, en: 'not found' });
    const userId = u.rows[0].id;
    const existing = await client.query(
      `SELECT provider_id, api_key, gateway, gateway_user_id, key_id, key_alias, state,
              main_model_id, main_model_name, embedding_model_id, embedding_model_name,
              vision_model_id, vision_model_name, budget_usd, budget_period, generation
         FROM fde_llm_bindings WHERE fde_id = $1 FOR UPDATE`,
      [userId],
    );
    const current = existing.rows[0] ?? null;
    if (onlyIfMissing && current?.state === 'active') {
      await client.query('COMMIT');
      return { skipped: true };
    }
    selected ??= await selectGatewayModels(gatewayClient, {
      providerId: provider_id, mainModelId: main_model_id, embeddingModelId: embedding_model_id, visionModelId: vision_model_id,
    });
    const sameBinding = current?.state === 'active'
      && current.gateway === 'litellm'
      && current.api_key
      && current.provider_id === provider_id
      && current.main_model_id === main_model_id
      && (current.embedding_model_id ?? null) === (embedding_model_id ?? null)
      && (current.vision_model_id ?? null) === (vision_model_id ?? null)
      && current.main_model_name === selected.main.model_name
      && (current.embedding_model_name ?? null) === (selected.embedding?.model_name ?? null)
      && (current.vision_model_name ?? null) === (selected.vision?.model_name ?? null);

    if (!sameBinding && force !== true && current?.state === 'active') {
      const activeRun = await client.query(
        `SELECT 1 FROM runs r
          JOIN chat_sessions s ON s.id = r.session_id
         WHERE s.user_id = $1 AND r.status IN ('queued', 'running', 'cancelling')
         LIMIT 1`,
        [userId],
      );
      if (activeRun.rows.length > 0) {
        throw new LlmError('active_run_conflict',
          '该 FDE 有进行中的 run：更改模型白名单会在 run 执行中途生效，影响后续请求。确认无影响请带 force=true 重试。',
          { httpStatus: 409, en: 'this FDE has a run in progress: changing the model allowlist takes effect mid-run and affects subsequent requests; if you are sure this is safe, retry with force=true' });
      }
    }

    if (sameBinding) {
      await client.query('COMMIT');
      return {
        provider_id,
        provider_name: provider_id,
        gateway: 'litellm',
        key_id: current.key_id ?? null,
        key_alias: current.key_alias,
        api_key: maskKey(current.api_key),
        main: { model_id: modelId(selected.main), name: selected.main.model_name, type: 'text' },
        embedding: selected.embedding ? { model_id: modelId(selected.embedding), name: selected.embedding.model_name, type: 'embedding' } : null,
        vision: selected.vision ? { model_id: modelId(selected.vision), name: selected.vision.model_name, type: 'vision' } : null,
      };
    }

    oldKey = current?.api_key ?? null;
    oldWasGatewayKey = current?.gateway === 'litellm' && oldKey !== null;
    if (current?.state === 'active' && current.gateway === 'litellm'
      && typeof current.api_key === 'string' && current.api_key.length > 0) {
      try {
        const dbBudget = current.budget_usd == null ? null : Number(current.budget_usd);
        const dbPeriod = current.budget_period ?? null;
        await gatewayClient.updateKey({
          key: current.api_key,
          models: selectedModelNames(selected),
          // 坑 2：改白名单重存已有 key 时一并把 DB 里的额度下发（DB 有额度→设，无→显式清空）。
          ...(isFinitePositiveBudget(dbBudget)
            ? { max_budget: dbBudget, budget_duration: dbPeriod }
            : { max_budget: null, budget_duration: null }),
        });
        generated = {
          gatewayUserId: current.gateway_user_id ?? null,
          apiKey: current.api_key,
          keyId: current.key_id ?? null,
          keyAlias: current.key_alias,
        };
        updatedExistingKey = true;
      } catch (err) {
        if (!isMissingGatewayKeyError(err)) throw err;
        oldKeyMissing = true;
        oldKey = null;
      }
    }
    if (!updatedExistingKey) {
      generated = await generateFdeKey(gatewayClient, {
        fdeId: userId,
        fdeName,
        gatewayUserId: current?.gateway_user_id ?? null,
        selectedModels: selected,
        budgetUsd: current?.budget_usd == null ? null : Number(current.budget_usd),
        budgetPeriod: current?.budget_period ?? DEFAULT_BUDGET_PERIOD,
      });
    }
    if (current) {
      await client.query(
        `UPDATE fde_llm_bindings
            SET provider_id = $2, api_key = $3, key_id = $4, key_alias = $5, gateway = 'litellm',
                gateway_user_id = $6, state = 'active', revoked_at = NULL,
                main_model_id = $7, main_model_name = $8,
                embedding_model_id = $9, embedding_model_name = $10,
                vision_model_id = $11, vision_model_name = $12,
                generation = CASE WHEN $13 THEN generation + 1 ELSE generation END,
                rotated_at = CASE WHEN $13 THEN now() ELSE rotated_at END,
                updated_at = now()
          WHERE fde_id = $1`,
        [userId, provider_id, generated.apiKey, generated.keyId, generated.keyAlias, generated.gatewayUserId,
          modelId(selected.main), selected.main.model_name,
          selected.embedding ? modelId(selected.embedding) : null, selected.embedding?.model_name ?? null,
          selected.vision ? modelId(selected.vision) : null, selected.vision?.model_name ?? null,
          oldWasGatewayKey && !updatedExistingKey],
      );
    } else {
      await client.query(
        `INSERT INTO fde_llm_bindings
           (fde_id, gateway, gateway_user_id, key_id, key_alias, state, generation, provider_id, api_key,
            main_model_id, main_model_name, embedding_model_id, embedding_model_name, vision_model_id, vision_model_name)
         VALUES ($1, 'litellm', $2, $3, $4, 'active', 1, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [userId, generated.gatewayUserId, generated.keyId, generated.keyAlias, provider_id, generated.apiKey,
          modelId(selected.main), selected.main.model_name,
          selected.embedding ? modelId(selected.embedding) : null, selected.embedding?.model_name ?? null,
          selected.vision ? modelId(selected.vision) : null, selected.vision?.model_name ?? null],
      );
    }
    await enqueueRouteChange(client, {
      aggregate: 'llm_binding',
      aggregateId: userId,
      op: 'upsert',
      payload: {
        fde_name: fdeName,
        provider_id,
        gateway: 'litellm',
        main_model_id: modelId(selected.main),
        embedding_model_id: selected.embedding ? modelId(selected.embedding) : null,
        vision_model_id: selected.vision ? modelId(selected.vision) : null,
        has_api_key: true,
      },
    });
    await client.query(
      `INSERT INTO audit_log (actor_id, action, target, details)
       VALUES ($1, 'llm.config_updated', $2, $3)`,
      [actorId, fdeName, JSON.stringify({
        fde_name: fdeName,
        provider_id,
        main_model: selected.main.model_name,
        embedding_model: selected.embedding?.model_name ?? null,
        vision_model: selected.vision?.model_name ?? null,
        virtual_key_action: updatedExistingKey ? 'allowlist_updated' : (oldWasGatewayKey ? 'rotated' : 'created'),
        virtual_key_rotated: oldWasGatewayKey && !updatedExistingKey,
      })],
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (generated?.apiKey && !updatedExistingKey) {
      try {
        await gatewayClient.deleteKey({ keys: [generated.apiKey] });
      } catch {
        throw new LlmGatewayError(502, '绑定保存失败，且新生成的 LiteLLM 密钥未能清理', { en: 'Binding save failed and the newly generated LiteLLM key could not be cleaned up' });
      }
    }
    throw err;
  } finally {
    client.release();
  }

  if (oldWasGatewayKey && oldKey && !oldKeyMissing && oldKey !== generated.apiKey) {
    await gatewayClient.deleteKey({ keys: [oldKey] });
  }
  return {
    provider_id,
    provider_name: provider_id,
    gateway: 'litellm',
    key_id: generated.keyId,
    key_alias: generated.keyAlias,
    api_key: maskKey(generated.apiKey),
    main: { model_id: modelId(selected.main), name: selected.main.model_name, type: 'text' },
    embedding: selected.embedding ? { model_id: modelId(selected.embedding), name: selected.embedding.model_name, type: 'embedding' } : null,
    vision: selected.vision ? { model_id: modelId(selected.vision), name: selected.vision.model_name, type: 'vision' } : null,
  };
}

/** Delete the LiteLLM key before committing offboarding; a failed revoke aborts the DB transaction. */
export async function revokeFdeLlmConfigTx(client, { fdeId, fdeName, gateway } = {}) {
  const current = await client.query(
    `SELECT api_key, key_alias, gateway FROM fde_llm_bindings
      WHERE fde_id = $1 AND state = 'active' FOR UPDATE`,
    [fdeId],
  );
  const row = current.rows[0];
  if (!row) return false;
  if (row.gateway === 'litellm') {
    await getGatewayClient(gateway).deleteKey({ keys: [row.api_key ?? row.key_alias] });
  }
  const result = await client.query(
    `UPDATE fde_llm_bindings
        SET state = 'revoked', api_key = NULL, revoked_at = now(), updated_at = now()
      WHERE fde_id = $1 AND state = 'active'`,
    [fdeId],
  );
  if (result.rowCount === 0) return false;
  await enqueueRouteChange(client, {
    aggregate: 'llm_binding',
    aggregateId: fdeId,
    op: 'delete',
    payload: { fde_name: fdeName },
  });
  return true;
}

/** Onboard republishes an existing virtual key or rotates one after a revoked binding is restored. */
export async function syncFdeLlmBindingOnOnboard(pool, { fdeId, fdeName, restoreRevoked = false, gateway } = {}) {
  const gatewayClient = getGatewayClient(gateway);
  const client = await pool.connect();
  let oldKey = null;
  let oldWasGatewayKey = false;
  let generated = null;
  let restored = false;
  let republished = false;
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`llm-binding:${fdeName}`]);
    const r = await client.query(
      `SELECT state, provider_id, api_key, key_id, key_alias, gateway, gateway_user_id,
              main_model_id, main_model_name, embedding_model_id, embedding_model_name,
              vision_model_id, vision_model_name, budget_usd, budget_period
         FROM fde_llm_bindings WHERE fde_id = $1 FOR UPDATE`,
      [fdeId],
    );
    const row = r.rows[0];
    if (!row) {
      await client.query('COMMIT');
      return { restored: false, republished: false };
    }
    const shouldRestore = row.state === 'revoked' && restoreRevoked && row.main_model_id != null;
    const needsKey = shouldRestore
      || (row.state === 'active' && (
        row.gateway !== 'litellm'
        || !row.api_key
        || !row.main_model_name
        || (row.embedding_model_id && !row.embedding_model_name)
        || (row.vision_model_id && !row.vision_model_name)
      ));
    let effective = row.state === 'active';
    if (needsKey) {
      const selected = await selectGatewayModels(gatewayClient, {
        providerId: row.provider_id,
        mainModelId: row.main_model_id,
        embeddingModelId: row.embedding_model_id,
        visionModelId: row.vision_model_id,
      });
      if (!selected.main) {
        await client.query('COMMIT');
        return { restored: false, republished: false };
      }
      generated = await generateFdeKey(gatewayClient, {
        fdeId,
        fdeName,
        gatewayUserId: row.gateway_user_id ?? null,
        selectedModels: selected,
        budgetUsd: row.budget_usd == null ? null : Number(row.budget_usd),
        budgetPeriod: row.budget_period ?? DEFAULT_BUDGET_PERIOD,
      });
      oldKey = row.api_key ?? null;
      oldWasGatewayKey = row.gateway === 'litellm' && oldKey !== null;
      await client.query(
        `UPDATE fde_llm_bindings
            SET gateway = 'litellm', gateway_user_id = $2, key_id = $3, key_alias = $4,
                api_key = $5, state = 'active', revoked_at = NULL,
                main_model_name = $6, embedding_model_name = $7, vision_model_name = $8,
                generation = CASE WHEN $9 THEN generation + 1 ELSE generation END,
                rotated_at = CASE WHEN $9 THEN now() ELSE rotated_at END,
                updated_at = now()
          WHERE fde_id = $1`,
        [fdeId, generated.gatewayUserId, generated.keyId, generated.keyAlias, generated.apiKey,
          selected.main.model_name, selected.embedding?.model_name ?? null, selected.vision?.model_name ?? null,
          row.state === 'active' && oldWasGatewayKey],
      );
      restored = shouldRestore;
      effective = true;
    } else if (shouldRestore) {
      restored = true;
      effective = true;
      await client.query(
        `UPDATE fde_llm_bindings SET state = 'active', revoked_at = NULL, updated_at = now()
          WHERE fde_id = $1`,
        [fdeId],
      );
    }
    if (effective) {
      await enqueueRouteChange(client, {
        aggregate: 'llm_binding',
        aggregateId: fdeId,
        op: 'upsert',
        payload: { fde_name: fdeName, restored, gateway: 'litellm' },
      });
      republished = true;
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (generated?.apiKey) {
      try {
        await gatewayClient.deleteKey({ keys: [generated.apiKey] });
      } catch {
        throw new LlmGatewayError(502, '开户失败，且新生成的 LiteLLM 密钥未能清理', { en: 'Onboard failed and the newly generated LiteLLM key could not be cleaned up' });
      }
    }
    throw err;
  } finally {
    client.release();
  }
  if (oldWasGatewayKey && oldKey && generated?.apiKey !== oldKey) {
    await gatewayClient.deleteKey({ keys: [oldKey] });
  }
  return { restored, republished };
}

export async function deleteFdeLlmConfig(pool, { actorId = null, fdeName, gateway } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`llm-binding:${fdeName}`]);
    const u = await client.query(`SELECT id FROM users WHERE fde_name = $1 AND status = 'active'`, [fdeName]);
    if (!u.rows.length) throw new LlmError('not_found', '不存在', { httpStatus: 404, en: 'not found' });
    const binding = await client.query(
      `SELECT api_key, key_alias, gateway FROM fde_llm_bindings WHERE fde_id = $1 FOR UPDATE`,
      [u.rows[0].id],
    );
    if (!binding.rows.length) {
      await client.query('COMMIT');
      return false;
    }
    const row = binding.rows[0];
    if (row.gateway === 'litellm') await getGatewayClient(gateway).deleteKey({ keys: [row.api_key ?? row.key_alias] });
    await client.query(`DELETE FROM fde_llm_bindings WHERE fde_id = $1`, [u.rows[0].id]);
    await enqueueRouteChange(client, {
      aggregate: 'llm_binding', aggregateId: u.rows[0].id, op: 'delete', payload: { fde_name: fdeName },
    });
    await client.query(
      `INSERT INTO audit_log (actor_id, action, target, details)
       VALUES ($1, 'llm.config_deleted', $2, $3)`,
      [actorId, fdeName, JSON.stringify({ fde_name: fdeName })],
    );
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
