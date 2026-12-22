<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import ModalShell from '../components/ModalShell.vue';
import Pagination from '../components/Pagination.vue';
import type { PaginationMeta } from '../lib/pagination';
import { MODEL_TYPES, useAdminStore, type LlmModel, type LlmPricingField, type LlmProvider } from '../stores/admin';

const { t } = useI18n();
const admin = useAdminStore();

const showAddProvider = ref(false);
const editingProvider = ref<LlmProvider | null>(null);
const upstreamModelsProvider = ref<LlmProvider | null>(null);
const upstreamModels = ref<string[]>([]);
const upstreamModelsLoading = ref(false);
const upstreamModelsErr = ref('');
const upstreamModelsFilter = ref('');
const selectedProviderId = ref<string | null>(null);
const editingModel = ref<LlmModel | null>(null);
const deleting = ref(false);

const providerForm = reactive({ name: '', base_url: '', api_key: '' });
const providerEditForm = reactive({ base_url: '', api_key: '' });
// issue #164：定价以「USD / 1M tokens」呈现（LiteLLM 存的是每 token 单价，提交前换算）。
const PER_MILLION = 1_000_000;
const modelForm = reactive({
  model_id: '',
  model: '',
  name: '',
  type: 'text',
  tool_calling: false,
  context_window: '',
  max_tokens: '',
  input_cost_per_1m: '' as string | number,
  output_cost_per_1m: '' as string | number,
  // issue #1174：cache 读写单价同样以 USD/1M 输入（换算复用 inputToPerToken / perTokenToInput，
  // **前端不额外加数字校验**——判据只在后端一处）。
  cache_read_cost_per_1m: '' as string | number,
  cache_creation_cost_per_1m: '' as string | number,
});
const modelEditForm = reactive({
  model: '', call_name: '', name: '', type: 'text', tool_calling: false, context_window: '', max_tokens: '',
  input_cost_per_1m: '' as string | number, output_cost_per_1m: '' as string | number,
  cache_read_cost_per_1m: '' as string | number, cache_creation_cost_per_1m: '' as string | number,
  clear_pricing: false,
});
// #296：改「调用名」= 改 FDE 手里正在用的那个名字 ⇒ 必须点一次确认（确认前零请求，同 #246 改块先例）。
// 非 null 就渲染确认框；payload 是已组装好、等确认后才发出去的那一份 PATCH。
type ModelPatch = Parameters<typeof admin.updateModel>[1];
const pendingCallName = ref<{ from: string; to: string; payload: ModelPatch } | null>(null);
const callNameError = ref('');

/** 调用名重复集（跳供应商：LiteLLM 的路由名是全局的）。网关不拦重名 ⇒ 至少让人看出来。 */
const duplicateCallNames = computed(() => {
  const counts = new Map<string, number>();
  for (const provider of admin.providers) {
    for (const model of provider.models) counts.set(model.model_name, (counts.get(model.model_name) ?? 0) + 1);
  }
  return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([name]) => name));
});

// ── 模型目录的**客户端**分页（issue #1213 切片 4）───────────────────────────────
// `GET /api/admin/llm/models` 是**全量**下发（不改后端形状）：分页、过滤全在前端做。
// 页态**按 provider 记账**（卡片里的模型表各自一套 page / page_size / 搜索）：
//   • 搜过滤 / 切每页条数 ⇒ 页码归 1（`Pagination.vue` 切条数时会同时发 page=1）；
//   • 增删改模型后条数变了 ⇒ 页码**夹回有效页**（`modelPageOf` 里夹，不信任存着的 page）；
//   • 折叠/再展开该 provider ⇒ 页码归 1（`toggleProvider` 会清）。
const MODELS_PAGE_SIZE_DEFAULT = 10;
const MODELS_PAGE_SIZE_OPTIONS = [10, 20, 50, 100];
const modelPage = reactive<Record<string, number>>({});
const modelPageSize = reactive<Record<string, number>>({});
const modelSearch = reactive<Record<string, string>>({});

/** 当前过滤后的模型列表（搜调用名 / 展示名 / 上游 model id，大小写不敏感）。 */
function modelsFiltered(provider: LlmProvider): LlmModel[] {
  const needle = (modelSearch[String(provider.id)] ?? '').trim().toLowerCase();
  if (!needle) return provider.models;
  return provider.models.filter((m) =>
    `${m.model_name} ${m.name} ${m.model_id}`.toLowerCase().includes(needle));
}

function modelPageSizeOf(provider: LlmProvider): number {
  return modelPageSize[String(provider.id)] ?? MODELS_PAGE_SIZE_DEFAULT;
}

/** 生效的页码：存着的 page 越界（数据缩水/删完最后一页）⇒ 夹回最后一页（至少 1）。 */
function modelPageOf(provider: LlmProvider): number {
  const size = modelPageSizeOf(provider);
  const total = modelsFiltered(provider).length;
  const last = Math.max(1, Math.ceil(total / size));
  const want = modelPage[String(provider.id)] ?? 1;
  return Math.min(Math.max(1, want), last);
}

/** 当前页要渲染的那些行。 */
function modelsOnPage(provider: LlmProvider): LlmModel[] {
  const size = modelPageSizeOf(provider);
  const page = modelPageOf(provider);
  return modelsFiltered(provider).slice((page - 1) * size, page * size);
}

/** 给 `Pagination.vue` 的元数据（total 来自当前过滤后的列表，不是全量）。 */
function modelPaginationOf(provider: LlmProvider): PaginationMeta {
  const size = modelPageSizeOf(provider);
  const total = modelsFiltered(provider).length;
  return {
    page: modelPageOf(provider),
    page_size: size,
    total,
    total_pages: total === 0 ? 0 : Math.ceil(total / size),
  };
}

function setModelPage(provider: LlmProvider, page: number): void {
  modelPage[String(provider.id)] = page;
}

function setModelPageSize(provider: LlmProvider, size: number): void {
  modelPageSize[String(provider.id)] = size;
  modelPage[String(provider.id)] = 1;
}

function setModelSearch(provider: LlmProvider, value: string): void {
  modelSearch[String(provider.id)] = value;
  modelPage[String(provider.id)] = 1;
}

/** 展开/折叠 provider：再展开时页码归 1（搜索词保留，不悄悄吃掉人的输入）。 */
function toggleProviderModels(provider: LlmProvider): void {
  const id = String(provider.id);
  if (!admin.expandedProviders.includes(id)) modelPage[id] = 1;
  admin.toggleExpandedProvider(id);
}

/** 每 token 单价 → 「每 1M tokens」输入框字符串（空值保持为空）。 */
function perTokenToInput(value?: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '';
  return String(Number((value * PER_MILLION).toPrecision(6)));
}

/** 「每 1M tokens」输入 → 每 token 单价；空值返回 undefined（表示「不变/不填」）。 */
function inputToPerToken(raw: string | number | null | undefined): number | undefined {
  if (raw === null || raw === undefined || raw === '') return undefined;
  const value = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isFinite(value) || value < 0) return undefined;
  return value / PER_MILLION;
}

/** 表格展示：每 token 单价 → 每 1M tokens 的可读字符串。 */
function formatPerMillion(value?: number | null): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return `$${Number((value * PER_MILLION).toPrecision(6))}`;
}

const editPricingFromCostMap = computed(() => editingModel.value?.pricing_source === 'cost_map');

// --- issue #1174：四价（input / output / cache read / cache write）逐字段来源 --------------
// 回填**只认 override**：价目表命中或 input 兜底出来的数都不是管理员设过的，回填进表单就等于
// 把当日价目表冻结成覆盖值（旧行为已为此踩过坑）。逐字段判，不按 pricing_source 一刀切。
const PRICING_FIELDS: LlmPricingField[] = [
  'input_cost_per_token', 'output_cost_per_token', 'cache_read_input_token_cost', 'cache_creation_input_token_cost',
];

/** 该字段是不是管理员显式设过的价（旧数据没有 `pricing_sources` 时退回 `pricing_source === 'override'`，且只给 input/output）。 */
function isOverridePricing(model: LlmModel, field: LlmPricingField): boolean {
  if (model.pricing_sources) return model.pricing_sources[field] === 'override';
  return model.pricing_source === 'override' && (field === 'input_cost_per_token' || field === 'output_cost_per_token');
}

/** 「清空定价」复选框：任一价是显式覆盖就给出（清空 = 四个字段一起发 null）。 */
const editPricingHasOverride = computed(() => {
  const model = editingModel.value;
  return model !== null && PRICING_FIELDS.some((field) => isOverridePricing(model, field));
});

type DeleteTarget = { type: 'provider'; provider: LlmProvider } | { type: 'model'; model: LlmModel };
const deleteTarget = ref<DeleteTarget | null>(null);
const deleteMessage = computed(() => {
  const target = deleteTarget.value;
  if (!target) return '';
  return target.type === 'provider'
    ? t('admin.llm.confirmDeleteProvider', { name: target.provider.name })
    : t('admin.llm.confirmDeleteModel', { model: target.model.name });
});

function clearProviderForm() {
  providerForm.name = '';
  providerForm.base_url = '';
  providerForm.api_key = '';
}

function closeEditProvider() {
  editingProvider.value = null;
  providerEditForm.base_url = '';
  providerEditForm.api_key = '';
}

function closeAddProvider() {
  showAddProvider.value = false;
  clearProviderForm();
}

async function onAddProvider() {
  const err = await admin.addProvider(
    providerForm.name.trim(),
    providerForm.base_url.trim(),
    providerForm.api_key,
  );
  if (!err && !admin.llmErr) closeAddProvider();
}

function openEditProvider(provider: LlmProvider) {
  providerEditForm.base_url = provider.base_url;
  providerEditForm.api_key = '';
  editingProvider.value = provider;
}

async function onUpdateProvider() {
  const provider = editingProvider.value;
  if (!provider) return;
  const err = await admin.updateProvider(
    provider,
    providerEditForm.base_url.trim(),
    providerEditForm.api_key,
  );
  if (!err) closeEditProvider();
}

function openAddModel(providerId: string) {
  modelForm.model_id = '';
  modelForm.model = '';
  modelForm.name = '';
  modelForm.type = 'text';
  modelForm.tool_calling = false;
  modelForm.context_window = '';
  modelForm.max_tokens = '';
  modelForm.input_cost_per_1m = '';
  modelForm.output_cost_per_1m = '';
  modelForm.cache_read_cost_per_1m = '';
  modelForm.cache_creation_cost_per_1m = '';
  selectedProviderId.value = providerId;
}

function closeAddModel() {
  selectedProviderId.value = null;
}

// issue #1187：弹出当前 provider 的上游模型列表（只读）；选中某行后带入已有的「新增模型」表单。
// 竞态守卫用**递增请求序号**，不比对象引用：关掉再重开**同一个** provider 时引用相同，
// 只比引用会让上一次的慢响应覆盖新列表、或提前把 loading 置 false。
let upstreamModelsSeq = 0;

async function openUpstreamModels(provider: LlmProvider) {
  const seq = ++upstreamModelsSeq;
  upstreamModelsProvider.value = provider;
  upstreamModels.value = [];
  upstreamModelsErr.value = '';
  upstreamModelsFilter.value = '';
  upstreamModelsLoading.value = true;
  try {
    const { ids, error } = await admin.fetchUpstreamModels(String(provider.id));
    // 竞态守卫：等待期间 Modal 已关/已重开/已换到别的 provider ⇒ 旧响应不得写进当前视图。
    if (seq !== upstreamModelsSeq) return;
    upstreamModels.value = ids;
    upstreamModelsErr.value = error ?? '';
  } finally {
    if (seq === upstreamModelsSeq) upstreamModelsLoading.value = false;
  }
}

function closeUpstreamModels() {
  upstreamModelsSeq += 1; // 作废在途请求：关闭之后它回来也不许再写视图
  upstreamModelsProvider.value = null;
  upstreamModels.value = [];
  upstreamModelsErr.value = '';
  upstreamModelsFilter.value = '';
}

const filteredUpstreamModels = computed<string[]>(() => {
  const needle = upstreamModelsFilter.value.trim().toLowerCase();
  if (!needle) return upstreamModels.value;
  return upstreamModels.value.filter((id) => id.toLowerCase().includes(needle));
});

// openAddModel 会清空 modelForm，所以必须**在它之后**再赋值（不改它既有语义）。
function pickUpstreamModel(id: string) {
  const provider = upstreamModelsProvider.value;
  if (!provider) return;
  const providerId = String(provider.id);
  closeUpstreamModels();
  openAddModel(providerId);
  // 评审 #1187（MAJOR-1）：`litellm_params.model` 必须是 `<provider 前缀>/<上游模型 id>`——LiteLLM 不自动加
  // 前缀（docs/design/fde-platform.md），而本项目的 provider 前缀就是 credential 名（= `provider.id`）。
  // 上游已自带斜杠的 id 不重复加。**只有这一格带前缀**：调用名/展示名用的仍是裸上游 id。
  modelForm.model = id.includes('/') ? id : `${providerId}/${id}`;
  modelForm.model_id = id;
  modelForm.name = id;
}

async function onAddModel() {
  const providerId = selectedProviderId.value;
  if (!providerId) return;
  const inputCost = inputToPerToken(modelForm.input_cost_per_1m);
  const outputCost = inputToPerToken(modelForm.output_cost_per_1m);
  const cacheReadCost = inputToPerToken(modelForm.cache_read_cost_per_1m);
  const cacheCreationCost = inputToPerToken(modelForm.cache_creation_cost_per_1m);
  const err = await admin.addModel(providerId, {
    model_id: modelForm.model_id.trim(),
    model: modelForm.model.trim(),
    name: modelForm.name.trim(),
    type: modelForm.type,
    tool_calling: modelForm.tool_calling,
    context_window: modelForm.context_window ? Number(modelForm.context_window) : null,
    // #1181：唯一输出上限字段（退役 max_output_tokens）。没填就发 null（后端「不写」语义）；填了就原样发，超限由服务端判。
    max_tokens: modelForm.max_tokens ? Number(modelForm.max_tokens) : null,
    ...(inputCost === undefined ? {} : { input_cost_per_token: inputCost }),
    ...(outputCost === undefined ? {} : { output_cost_per_token: outputCost }),
    ...(cacheReadCost === undefined ? {} : { cache_read_input_token_cost: cacheReadCost }),
    ...(cacheCreationCost === undefined ? {} : { cache_creation_input_token_cost: cacheCreationCost }),
  });
  if (!err && !admin.llmErr) closeAddModel();
}

function openEditModel(model: LlmModel) {
  modelEditForm.model = model.litellm_params?.model ?? '';
  // #296：两个名字分开回填——调用名取数据面 model_name，展示名取 name（后端缺省回退成调用名）。
  modelEditForm.call_name = model.model_name ?? '';
  modelEditForm.name = model.name;
  modelEditForm.type = model.type;
  modelEditForm.tool_calling = model.tool_calling;
  modelEditForm.context_window = model.context_window === null ? '' : String(model.context_window);
  modelEditForm.max_tokens = model.max_tokens === null ? '' : String(model.max_tokens);
  // 只回填本模型「显式」定价，且**逐字段**判（#1174）：价目表命中或 input 兜底出来的数都不回填，
  // 避免把当日价目表冻结成覆盖值。
  modelEditForm.input_cost_per_1m = isOverridePricing(model, 'input_cost_per_token') ? perTokenToInput(model.input_cost_per_token) : '';
  modelEditForm.output_cost_per_1m = isOverridePricing(model, 'output_cost_per_token') ? perTokenToInput(model.output_cost_per_token) : '';
  modelEditForm.cache_read_cost_per_1m = isOverridePricing(model, 'cache_read_input_token_cost') ? perTokenToInput(model.cache_read_input_token_cost) : '';
  modelEditForm.cache_creation_cost_per_1m = isOverridePricing(model, 'cache_creation_input_token_cost') ? perTokenToInput(model.cache_creation_input_token_cost) : '';
  modelEditForm.clear_pricing = false;
  pendingCallName.value = null;
  callNameError.value = '';
  editingModel.value = model;
}

/** 组装 PATCH：调用名**只在真的改了才带**（没改就不去碰数据面，更不触发立即对账）。 */
function buildModelPatch(callName: string | null): ModelPatch {
  const inputCost = modelEditForm.clear_pricing ? null : inputToPerToken(modelEditForm.input_cost_per_1m);
  const outputCost = modelEditForm.clear_pricing ? null : inputToPerToken(modelEditForm.output_cost_per_1m);
  // #1174：四个价同一三态（留空 = 不带键 = 保持现值；勾选清空 = 四个一起发 null）。
  const cacheReadCost = modelEditForm.clear_pricing ? null : inputToPerToken(modelEditForm.cache_read_cost_per_1m);
  const cacheCreationCost = modelEditForm.clear_pricing ? null : inputToPerToken(modelEditForm.cache_creation_cost_per_1m);
  return {
    ...(modelEditForm.model.trim() ? { model: modelEditForm.model.trim() } : {}),
    ...(callName === null ? {} : { call_name: callName }),
    name: modelEditForm.name.trim(),
    type: modelEditForm.type,
    tool_calling: modelEditForm.tool_calling,
    ...(modelEditForm.context_window ? { context_window: Number(modelEditForm.context_window) } : {}),
    ...(modelEditForm.max_tokens ? { max_tokens: Number(modelEditForm.max_tokens) } : {}),
    ...(inputCost === undefined ? {} : { input_cost_per_token: inputCost }),
    ...(outputCost === undefined ? {} : { output_cost_per_token: outputCost }),
    ...(cacheReadCost === undefined ? {} : { cache_read_input_token_cost: cacheReadCost }),
    ...(cacheCreationCost === undefined ? {} : { cache_creation_input_token_cost: cacheCreationCost }),
  };
}

// --- issue #1181：单字段 max_tokens 的推荐填充值 + 保存提醒 ----------------------------------
// 退役 max_output_tokens 后只剩一个输出上限字段 `max_tokens`。这里只帮管理员「按一下计算器」：
// 推荐值 = min(floor(窗口/4), 65536)；提醒只是软提示（不阻断保存），硬校验（正整数 + ≤ floor(窗口/4)）
// 的唯一真相源在服务端 `portal/src/llm.js`——⚠ 这里不复制第二套服务端数字校验，超限仍由服务端拒、文案透传。
const RECOMMEND_CAP = 65536;          // 推荐值封顶（也用作「挤占折叠预算」提醒阈值）
const WARN_TRUNCATE = 8192;           // 小于此值提醒「回复可能被截断」
const WARN_SMALL_WINDOW = 128000;     // 窗口小于此值提醒「小窗口」

/** 正整数解析（软提示用，与服务端同一形状判据；不是拦截，只决定提醒该不该亮）。 */
function positiveInt(raw: string | number): number | null {
  if (raw === '' || raw === null || raw === undefined) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** 提醒集合（软提示，返回 i18n key 列表）：缺失 / 截断风险 / 挤占预算 / 小窗口 / 设了值却缺窗口。 */
function maxTokenWarnings(window: number | null, rawMaxTokens: string | number): string[] {
  const hasCtx = window !== null;
  const hasMt = rawMaxTokens !== '' && rawMaxTokens !== null && rawMaxTokens !== undefined;
  const mt = hasMt ? Number(rawMaxTokens) : null;
  const out: string[] = [];
  if (!hasMt) out.push('admin.llm.maxTokensWarnMissing');
  if (hasMt && mt !== null && Number.isFinite(mt)) {
    if (mt < WARN_TRUNCATE) out.push('admin.llm.maxTokensWarnTruncate');
    if (mt > RECOMMEND_CAP) out.push('admin.llm.maxTokensWarnOverBudget');
  }
  if (hasCtx && (window as number) < WARN_SMALL_WINDOW) out.push('admin.llm.maxTokensWarnSmallWindow');
  if (hasMt && !hasCtx) out.push('admin.llm.maxTokensWarnNoWindow');
  return out;
}

// 编辑表单：窗口取这一行现值（同一次编辑里改了窗口就用改后的数）。
const editWindowValue = computed<number | null>(() => {
  const raw = modelEditForm.context_window;
  return raw === '' ? (editingModel.value?.context_window ?? null) : positiveInt(raw);
});
const editRecommended = computed<number | null>(
  () => (editWindowValue.value === null ? null : Math.min(Math.floor(editWindowValue.value / 4), RECOMMEND_CAP)));
const editMaxTokensWarnings = computed<string[]>(() => maxTokenWarnings(editWindowValue.value, modelEditForm.max_tokens));
/** 只把推荐值填进输入框（不提交、不发请求）；用户仍可继续改，改完自己点保存。 */
function fillEditRecommended() {
  const v = editRecommended.value;
  if (v !== null) modelEditForm.max_tokens = String(v);
}

// 新建表单：窗口取新建表单现值。
const addWindowValue = computed<number | null>(() => positiveInt(modelForm.context_window));
const addRecommended = computed<number | null>(
  () => (addWindowValue.value === null ? null : Math.min(Math.floor(addWindowValue.value / 4), RECOMMEND_CAP)));
const addMaxTokensWarnings = computed<string[]>(() => maxTokenWarnings(addWindowValue.value, modelForm.max_tokens));
function fillAddRecommended() {
  const v = addRecommended.value;
  if (v !== null) modelForm.max_tokens = String(v);
}

async function submitModelEdit(payload: ModelPatch) {
  const model = editingModel.value;
  if (!model) return;
  const err = await admin.updateModel(model, payload);
  if (!err) {
    editingModel.value = null;
    pendingCallName.value = null;
  }
}

async function onUpdateModel() {
  const model = editingModel.value;
  if (!model) return;
  const callName = modelEditForm.call_name.trim();
  if (!callName) {
    // 不静默回退成旧名：留空就是没填（服务端也会 `validation_failed` + details.field=call_name）。
    callNameError.value = t('admin.llm.callNameRequired');
    return;
  }
  callNameError.value = '';
  if (callName !== model.model_name) {
    // 只到「确认」为止：此刻还一个请求都没发。
    pendingCallName.value = { from: model.model_name, to: callName, payload: buildModelPatch(callName) };
    return;
  }
  pendingCallName.value = null;
  await submitModelEdit(buildModelPatch(null));
}

async function onConfirmCallName() {
  const pending = pendingCallName.value;
  if (!pending) return;
  await submitModelEdit(pending.payload);
}

function cancelCallName() {
  pendingCallName.value = null;
}

async function onConfirmDelete() {
  const target = deleteTarget.value;
  if (!target || deleting.value) return;
  deleting.value = true;
  try {
    if (target.type === 'provider') await admin.removeProvider(target.provider);
    else await admin.removeModel(target.model);
    if (!admin.llmErr) deleteTarget.value = null;
  } finally {
    deleting.value = false;
  }
}

onMounted(() => {
  void admin.loadProviders();
});
</script>

<template>
  <section class="rounded-lg border border-black/10 bg-white">
    <div class="p-3">
      <div class="flex items-center gap-3">
        <h2 class="text-base font-semibold">{{ t('admin.llm.sectionTitle') }}</h2>
        <span class="flex-1"></span>
        <button
          type="button"
          data-test="open-add-provider"
          class="rounded-md bg-brand px-2.5 py-1 text-sm text-white hover:bg-brand-hover"
          @click="showAddProvider = true"
        >{{ t('admin.llm.addProvider') }}</button>
      </div>
      <p v-if="admin.llmErr" class="syserr my-1" role="alert">{{ admin.llmErr }}</p>

      <div data-test="provider-list">
        <p v-if="!admin.providersLoaded" class="muted">{{ t('common.loading') }}</p>
        <p v-else-if="admin.providers.length === 0" class="muted">{{ t('admin.llm.emptyProviders') }}</p>

        <div
          v-for="p in admin.providers"
          :key="p.id"
          data-test="provider-card"
          class="mt-2 rounded-lg border border-black/15"
        >
          <div data-test="provider-header" class="flex flex-wrap items-center gap-3 px-3 py-2">
            <span class="font-semibold">{{ p.name }}</span>
            <span class="text-black/50 text-xs break-all">{{ p.base_url }}</span>
            <span class="flex-1"></span>
            <button
              type="button"
              data-test="open-add-model"
              class="rounded-md bg-brand px-2 py-0.5 text-xs text-white hover:bg-brand-hover"
              @click="openAddModel(String(p.id))"
            >{{ t('admin.llm.addModel') }}</button>
            <button
              type="button"
              data-test="toggle-provider-models"
              class="rounded-md border border-black/20 px-2 py-0.5 text-xs hover:bg-black/5"
              @click="toggleProviderModels(p)"
            >{{ admin.expandedProviders.includes(String(p.id)) ? t('admin.llm.collapseModels') : t('admin.llm.modelsCount', { count: p.models.length }) }}</button>
            <button
              type="button"
              data-test="open-upstream-models"
              class="rounded-md border border-black/20 px-2 py-0.5 text-xs hover:bg-black/5"
              @click="openUpstreamModels(p)"
            >{{ t('admin.llm.listUpstreamModels') }}</button>
            <button
              type="button"
              data-test="edit-provider"
              class="rounded-md border border-black/20 px-2 py-0.5 text-xs hover:bg-black/5"
              @click="openEditProvider(p)"
            >{{ t('admin.edit') }}</button>
            <button
              type="button"
              class="rounded-md border border-red-600/60 px-2 py-0.5 text-xs text-red-700 hover:bg-red-50"
              @click="deleteTarget = { type: 'provider', provider: p }"
            >{{ t('admin.delete') }}</button>
          </div>

          <div v-if="admin.expandedProviders.includes(String(p.id))" class="border-t border-dashed border-black/15 px-3 py-2">
            <div class="mb-1 flex flex-wrap items-center gap-2">
              <input
                data-test="model-search"
                type="search"
                class="w-56 rounded border border-black/15 px-2 py-0.5 text-xs"
                :value="modelSearch[String(p.id)] ?? ''"
                :placeholder="t('admin.llm.modelSearchPlaceholder')"
                :aria-label="t('admin.llm.modelSearchPlaceholder')"
                @input="setModelSearch(p, ($event.target as HTMLInputElement).value)"
              >
            </div>
            <table class="w-full text-sm">
              <thead>
                <tr class="text-left text-black/60">
                  <th class="py-1 pr-3 font-medium">{{ t('admin.llm.colCallName') }}</th>
                  <th class="py-1 pr-3 font-medium">{{ t('admin.llm.colDisplayName') }}</th>
                  <th class="py-1 pr-3 font-medium">{{ t('admin.llm.colType') }}</th>
                  <th class="py-1 pr-3 font-medium">tool_calling</th>
                  <th class="py-1 pr-3 font-medium">{{ t('admin.llm.colContextWindow') }}</th>
                  <th class="py-1 pr-3 font-medium">{{ t('admin.llm.colMaxTokens') }}</th>
                  <th class="py-1 pr-3 font-medium">{{ t('admin.llm.colPricing') }}</th>
                  <th class="py-1 pr-3 font-medium">{{ t('admin.llm.colStatus') }}</th>
                  <th class="py-1 font-medium"></th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="p.models.length === 0">
                  <td colspan="9" class="muted py-1">{{ t('admin.llm.emptyModels') }}</td>
                </tr>
                <tr v-else-if="modelsFiltered(p).length === 0">
                  <td colspan="9" data-test="model-search-empty" class="muted py-1">
                    {{ t('admin.llm.modelSearchEmpty') }}
                  </td>
                </tr>
                <tr v-for="m in modelsOnPage(p)" :key="m.id" data-test="model-row" class="border-t border-black/5">
                  <td class="py-1 pr-3">
                    <!-- #296：调用名是**操作面**（FDE 请求实际发的名字）；网关不拦重名 ⇒ 重复就标出来 -->
                    <span data-test="model-call-name" class="font-mono text-xs">{{ m.model_name }}</span>
                    <span
                      v-if="duplicateCallNames.has(m.model_name)"
                      data-test="model-call-name-duplicate"
                      :title="t('admin.llm.duplicateCallNameHint')"
                      class="ml-1 rounded border border-amber-600 bg-amber-50 px-1.5 py-0.5 text-xs font-medium text-amber-700"
                    >{{ t('admin.llm.duplicateCallName') }}</span>
                  </td>
                  <td class="py-1 pr-3">{{ m.name }}</td>
                  <td class="py-1 pr-3">
                    <span class="rounded border border-sky-600 bg-sky-50 px-1.5 py-0.5 text-xs font-medium text-sky-700">{{ m.type }}</span>
                  </td>
                  <td class="py-1 pr-3">{{ m.tool_calling ? '✓' : '—' }}</td>
                  <td class="py-1 pr-3">{{ m.context_window ?? '—' }}</td>
                  <td class="py-1 pr-3">{{ m.max_tokens ?? '—' }}</td>
                  <td class="py-1 pr-3">
                    <span
                      v-if="!m.pricing_configured"
                      data-test="model-pricing-missing"
                      class="rounded border border-amber-600 bg-amber-50 px-1.5 py-0.5 text-xs font-medium text-amber-700"
                    >{{ t('admin.llm.pricingMissing') }}</span>
                    <span
                      v-else-if="m.cache_pricing_configured === false"
                      data-test="model-pricing-incomplete"
                      class="rounded border border-amber-600 bg-amber-50 px-1.5 py-0.5 text-xs font-medium text-amber-700"
                    >{{ t('admin.llm.pricingIncomplete') }}</span>
                    <span v-else data-test="model-pricing" class="text-xs text-black/70">
                      {{ formatPerMillion(m.input_cost_per_token) }} / {{ formatPerMillion(m.output_cost_per_token) }} / {{ formatPerMillion(m.cache_read_input_token_cost) }} / {{ formatPerMillion(m.cache_creation_input_token_cost) }}<span class="text-black/40"> · /1M</span>
                    </span>
                  </td>
                  <td class="py-1 pr-3">
                    <span
                      class="rounded border px-1.5 py-0.5 text-xs font-medium"
                      :class="m.enabled ? 'border-green-600 bg-green-50 text-green-700' : 'border-black/30 bg-black/5 text-black/50'"
                    >{{ m.enabled ? t('admin.enabled') : t('admin.disabled') }}</span>
                  </td>
                  <td class="py-1 whitespace-nowrap">
                    <button
                      type="button"
                      class="mr-1 rounded-md border border-black/20 px-2 py-0.5 text-xs hover:bg-black/5"
                      @click="admin.toggleModel(m)"
                    >{{ m.enabled ? t('admin.disabled') : t('admin.enabled') }}</button>
                    <button
                      type="button"
                      data-test="edit-model"
                      class="mr-1 rounded-md border border-black/20 px-2 py-0.5 text-xs hover:bg-black/5"
                      @click="openEditModel(m)"
                    >{{ t('admin.edit') }}</button>
                    <button
                      type="button"
                      class="rounded-md border border-red-600/60 px-2 py-0.5 text-xs text-red-700 hover:bg-red-50"
                      @click="deleteTarget = { type: 'model', model: m }"
                    >{{ t('admin.delete') }}</button>
                  </td>
                </tr>
              </tbody>
            </table>
            <Pagination
              data-test="models-pagination"
              :page="modelPaginationOf(p).page"
              :page_size="modelPaginationOf(p).page_size"
              :total="modelPaginationOf(p).total"
              :total_pages="modelPaginationOf(p).total_pages"
              :page-size-options="MODELS_PAGE_SIZE_OPTIONS"
              @update:page="setModelPage(p, $event)"
              @update:pageSize="setModelPageSize(p, $event)"
            />
          </div>
        </div>
      </div>

    </div>
  </section>

  <ModalShell
    v-if="showAddProvider"
    :label="t('admin.llm.addProviderTitle')"
    @close="closeAddProvider"
  >
    <div class="flex items-center gap-2 border-b border-black/10 px-3 py-2">
      <h2 class="text-sm font-medium">{{ t('admin.llm.addProviderTitle') }}</h2>
      <button type="button" :aria-label="t('common.close')" class="ml-auto rounded-md px-2 py-1 text-sm hover:bg-black/5" @click="closeAddProvider">✕</button>
    </div>
    <form data-test="add-provider-form" class="grid gap-3 px-3 py-3" @submit.prevent="onAddProvider">
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.providerName') }}
        <input v-model="providerForm.name" required placeholder="openai" class="rounded-md border border-black/20 px-2 py-1 text-sm">
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        Base URL
        <input v-model="providerForm.base_url" required placeholder="https://api.openai.com/v1" class="rounded-md border border-black/20 px-2 py-1 text-sm">
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.providerApiKeyLabel') }}
        <input
          v-model="providerForm.api_key"
          data-test="add-provider-api-key"
          type="password"
          autocomplete="new-password"
          class="rounded-md border border-black/20 px-2 py-1 text-sm"
        >
        <span class="text-[0.7rem] text-black/45">{{ t('admin.llm.providerApiKeyAddHint') }}</span>
      </label>
      <p v-if="admin.llmErr" class="syserr" role="alert">{{ admin.llmErr }}</p>
      <div class="flex gap-2">
        <button type="submit" class="flex-1 rounded-md bg-brand px-2.5 py-1 text-sm text-white hover:bg-brand-hover">{{ t('admin.llm.addProvider') }}</button>
        <button type="button" class="flex-1 rounded-md border border-black/20 px-2.5 py-1 text-sm hover:bg-black/5" @click="closeAddProvider">{{ t('common.cancel') }}</button>
      </div>
    </form>
  </ModalShell>

  <ModalShell
    v-if="editingProvider"
    :label="t('admin.llm.editProviderTitle', { name: editingProvider.name })"
    @close="closeEditProvider"
  >
    <div class="flex items-center gap-2 border-b border-black/10 px-3 py-2">
      <h2 class="text-sm font-medium">{{ t('admin.llm.editProviderTitle', { name: editingProvider.name }) }}</h2>
      <button type="button" :aria-label="t('common.close')" class="ml-auto rounded-md px-2 py-1 text-sm hover:bg-black/5" @click="closeEditProvider">✕</button>
    </div>
    <form data-test="edit-provider-form" class="grid gap-3 px-3 py-3" @submit.prevent="onUpdateProvider">
      <p class="text-sm">{{ editingProvider.name }}</p>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        Base URL
        <input v-model="providerEditForm.base_url" required class="rounded-md border border-black/20 px-2 py-1 text-sm">
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.providerApiKeyLabel') }}
        <input
          v-model="providerEditForm.api_key"
          data-test="edit-provider-api-key"
          type="password"
          autocomplete="new-password"
          class="rounded-md border border-black/20 px-2 py-1 text-sm"
        >
        <span class="text-[0.7rem] text-black/45">{{ t('admin.llm.providerApiKeyEditHint') }}</span>
      </label>
      <p v-if="admin.llmErr" class="syserr" role="alert">{{ admin.llmErr }}</p>
      <div class="flex gap-2">
        <button type="submit" class="flex-1 rounded-md bg-brand px-2.5 py-1 text-sm text-white hover:bg-brand-hover">{{ t('admin.save') }}</button>
        <button type="button" class="flex-1 rounded-md border border-black/20 px-2.5 py-1 text-sm hover:bg-black/5" @click="closeEditProvider">{{ t('common.cancel') }}</button>
      </div>
    </form>
  </ModalShell>

  <ModalShell
    v-if="upstreamModelsProvider"
    :label="t('admin.llm.upstreamModelsTitle', { name: upstreamModelsProvider.name })"
    dialog-class="max-h-[90vh] overflow-y-auto md:w-[32rem]"
    @close="closeUpstreamModels"
  >
    <div class="flex items-center gap-2 border-b border-black/10 px-3 py-2">
      <h2 class="text-sm font-medium">{{ t('admin.llm.upstreamModelsTitle', { name: upstreamModelsProvider.name }) }}</h2>
      <button type="button" :aria-label="t('common.close')" class="ml-auto rounded-md px-2 py-1 text-sm hover:bg-black/5" @click="closeUpstreamModels">✕</button>
    </div>
    <div class="grid gap-2 px-3 py-3">
      <input
        v-model="upstreamModelsFilter"
        data-test="upstream-models-filter"
        type="search"
        :placeholder="t('admin.llm.upstreamModelsSearch')"
        class="rounded-md border border-black/20 px-2 py-1 text-sm"
      >
      <p v-if="upstreamModelsErr" class="syserr" role="alert">{{ upstreamModelsErr }}</p>
      <p v-else-if="upstreamModelsLoading" class="text-sm text-black/55">{{ t('admin.llm.upstreamModelsLoading') }}</p>
      <template v-else>
        <p v-if="filteredUpstreamModels.length === 0" class="text-sm text-black/55">{{ t('admin.llm.upstreamModelsEmpty') }}</p>
        <ul v-else class="grid gap-1">
          <li v-for="id in filteredUpstreamModels" :key="id">
            <button
              type="button"
              data-test="upstream-model-row"
              class="w-full rounded-md border border-black/15 px-2 py-1 text-left text-sm hover:bg-black/5"
              @click="pickUpstreamModel(id)"
            >{{ id }}</button>
          </li>
        </ul>
      </template>
    </div>
  </ModalShell>

  <ModalShell
    v-if="selectedProviderId"
    :label="t('admin.llm.addModelTitle')"
    dialog-class="max-h-[90vh] overflow-y-auto md:w-[36rem]"
    @close="closeAddModel"
  >
    <div class="flex items-center gap-2 border-b border-black/10 px-3 py-2">
      <h2 class="text-sm font-medium">{{ t('admin.llm.addModelTitle') }}</h2>
      <button type="button" :aria-label="t('common.close')" class="ml-auto rounded-md px-2 py-1 text-sm hover:bg-black/5" @click="closeAddModel">✕</button>
    </div>
    <form data-test="add-model-form" class="grid gap-3 px-3 py-3 sm:grid-cols-2" @submit.prevent="onAddModel">
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.colCallName') }}
        <input
          v-model="modelForm.model_id"
          data-test="add-model-call-name"
          required
          placeholder="gpt-4o"
          class="rounded-md border border-black/20 px-2 py-1 text-sm"
        >
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.upstreamModelId') }}
        <input
          v-model="modelForm.model"
          data-test="add-model-upstream-id"
          required
          placeholder="openai/&lt;model&gt;"
          class="rounded-md border border-black/20 px-2 py-1 text-sm"
        >
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.colDisplayName') }}
        <input v-model="modelForm.name" required placeholder="GPT-4o" class="rounded-md border border-black/20 px-2 py-1 text-sm">
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.colType') }}
        <select v-model="modelForm.type" class="rounded-md border border-black/20 bg-white px-2 py-1 text-sm">
          <option v-for="type in MODEL_TYPES" :key="type" :value="type">{{ type }}</option>
        </select>
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.colContextWindow') }}
        <input v-model="modelForm.context_window" data-test="add-model-context-window" type="number" min="1" placeholder="128000" class="rounded-md border border-black/20 px-2 py-1 text-sm">
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.colMaxTokens') }}
        <input v-model="modelForm.max_tokens" data-test="add-model-max-tokens" type="number" min="1" placeholder="16384" class="rounded-md border border-black/20 px-2 py-1 text-sm">
        <button
          type="button"
          data-test="fill-recommended-add-max-tokens"
          :disabled="addRecommended === null"
          :title="addRecommended === null ? t('admin.llm.maxTokensFillNeedsWindow') : t('admin.llm.maxTokensRecommended', { value: addRecommended })"
          class="self-start rounded-md border border-black/20 px-2 py-1 text-xs hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-50"
          @click="fillAddRecommended"
        >{{ t('admin.llm.maxTokensFillRecommended') }}</button>
        <span v-if="addRecommended !== null" data-test="add-recommended-hint" class="text-[0.7rem] text-black/45">{{ t('admin.llm.maxTokensRecommended', { value: addRecommended }) }}</span>
        <span v-for="w in addMaxTokensWarnings" :key="w" :data-test="`add-max-tokens-warn-${w.split('.').pop()}`" class="text-[0.7rem] text-amber-600">{{ t(w) }}</span>
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.inputCostLabel') }}
        <input v-model="modelForm.input_cost_per_1m" data-test="add-model-input-cost" type="number" min="0" step="any" placeholder="0.28" class="rounded-md border border-black/20 px-2 py-1 text-sm">
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.outputCostLabel') }}
        <input v-model="modelForm.output_cost_per_1m" data-test="add-model-output-cost" type="number" min="0" step="any" placeholder="1.10" class="rounded-md border border-black/20 px-2 py-1 text-sm">
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.cacheReadCostLabel') }}
        <input v-model="modelForm.cache_read_cost_per_1m" data-test="add-model-cache-read-cost" type="number" min="0" step="any" placeholder="0.30" class="rounded-md border border-black/20 px-2 py-1 text-sm">
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.cacheWriteCostLabel') }}
        <input v-model="modelForm.cache_creation_cost_per_1m" data-test="add-model-cache-write-cost" type="number" min="0" step="any" placeholder="3.75" class="rounded-md border border-black/20 px-2 py-1 text-sm">
      </label>
      <p class="text-[0.7rem] text-black/45 sm:col-span-2">{{ t('admin.llm.pricingHintAdd') }}</p>
      <label class="flex items-center gap-1 text-xs text-black/55">
        <input v-model="modelForm.tool_calling" type="checkbox" class="accent-brand"> tool_calling
      </label>
      <p v-if="admin.llmErr" class="syserr sm:col-span-2" role="alert">{{ admin.llmErr }}</p>
      <div class="flex gap-2 sm:col-span-2">
        <button type="submit" class="flex-1 rounded-md bg-brand px-2.5 py-1 text-sm text-white hover:bg-brand-hover">{{ t('admin.llm.addModel') }}</button>
        <button type="button" class="flex-1 rounded-md border border-black/20 px-2.5 py-1 text-sm hover:bg-black/5" @click="closeAddModel">{{ t('common.cancel') }}</button>
      </div>
    </form>
  </ModalShell>

  <ModalShell
    v-if="editingModel"
    :label="t('admin.llm.editModelTitle', { model: editingModel.name })"
    dialog-class="max-h-[90vh] overflow-y-auto md:w-[36rem]"
    @close="editingModel = null"
  >
    <div class="flex items-center gap-2 border-b border-black/10 px-3 py-2">
      <h2 class="text-sm font-medium">{{ t('admin.llm.editModelTitle', { model: editingModel.name }) }}</h2>
      <button type="button" :aria-label="t('common.close')" class="ml-auto rounded-md px-2 py-1 text-sm hover:bg-black/5" @click="editingModel = null">✕</button>
    </div>
    <form data-test="edit-model-form" class="grid gap-3 px-3 py-3 sm:grid-cols-2" @submit.prevent="onUpdateModel">
      <label class="flex flex-col gap-1 text-xs text-black/55 sm:col-span-2">
        {{ t('admin.llm.upstreamModelId') }}
        <input
          v-model="modelEditForm.model"
          data-test="edit-model-upstream-id"
          placeholder="openai/&lt;model&gt;"
          class="rounded-md border border-black/20 px-2 py-1 text-sm"
        >
        <span class="text-[0.7rem] text-black/45">{{ t('admin.llm.editUpstreamModelHint') }}</span>
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55 sm:col-span-2">
        {{ t('admin.llm.colCallName') }}
        <input
          v-model="modelEditForm.call_name"
          data-test="edit-model-call-name"
          required
          class="rounded-md border border-black/20 px-2 py-1 text-sm font-mono"
        >
        <span class="text-[0.7rem] text-black/45">{{ t('admin.llm.editCallNameHint') }}</span>
        <span
          v-if="editingModel && duplicateCallNames.has(modelEditForm.call_name.trim()) && modelEditForm.call_name.trim() !== editingModel.model_name"
          data-test="edit-model-call-name-duplicate"
          class="text-[0.7rem] text-amber-800"
          role="status"
        >{{ t('admin.llm.duplicateCallNameHint') }}</span>
        <span v-if="callNameError" data-test="edit-model-call-name-error" class="text-[0.7rem] text-red-700" role="alert">{{ callNameError }}</span>
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55 sm:col-span-2">
        {{ t('admin.llm.colDisplayName') }}
        <input
          v-model="modelEditForm.name"
          data-test="edit-model-display-name"
          required
          class="rounded-md border border-black/20 px-2 py-1 text-sm"
        >
        <span class="text-[0.7rem] text-black/45">{{ t('admin.llm.editDisplayNameHint') }}</span>
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.colType') }}
        <select v-model="modelEditForm.type" data-test="edit-model-type" class="rounded-md border border-black/20 bg-white px-2 py-1 text-sm">
          <option v-for="type in MODEL_TYPES" :key="type" :value="type">{{ type }}</option>
        </select>
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.colContextWindow') }}
        <input v-model="modelEditForm.context_window" data-test="edit-model-context-window" type="number" min="1" placeholder="128000" class="rounded-md border border-black/20 px-2 py-1 text-sm">
        <span class="text-[0.7rem] text-black/45">{{ t('admin.llm.editContextWindowHint') }}</span>
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.colMaxTokens') }}
        <input v-model="modelEditForm.max_tokens" data-test="edit-model-max-tokens" type="number" min="1" placeholder="16384" class="rounded-md border border-black/20 px-2 py-1 text-sm">
        <span class="text-[0.7rem] text-black/45">{{ t('admin.llm.editMaxTokensHint') }}</span>
        <button
          type="button"
          data-test="fill-recommended-max-tokens"
          :disabled="editRecommended === null"
          :title="editRecommended === null ? t('admin.llm.maxTokensFillNeedsWindow') : t('admin.llm.maxTokensRecommended', { value: editRecommended })"
          class="self-start rounded-md border border-black/20 px-2 py-1 text-xs hover:bg-black/5 disabled:cursor-not-allowed disabled:opacity-50"
          @click="fillEditRecommended"
        >{{ t('admin.llm.maxTokensFillRecommended') }}</button>
        <span v-if="editRecommended !== null" data-test="edit-recommended-hint" class="text-[0.7rem] text-black/45">{{ t('admin.llm.maxTokensRecommended', { value: editRecommended }) }}</span>
        <span v-for="w in editMaxTokensWarnings" :key="w" :data-test="`edit-max-tokens-warn-${w.split('.').pop()}`" class="text-[0.7rem] text-amber-600">{{ t(w) }}</span>
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.inputCostLabel') }}
        <input v-model="modelEditForm.input_cost_per_1m" data-test="edit-model-input-cost" type="number" min="0" step="any" :disabled="modelEditForm.clear_pricing" class="rounded-md border border-black/20 px-2 py-1 text-sm disabled:bg-black/5">
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.outputCostLabel') }}
        <input v-model="modelEditForm.output_cost_per_1m" data-test="edit-model-output-cost" type="number" min="0" step="any" :disabled="modelEditForm.clear_pricing" class="rounded-md border border-black/20 px-2 py-1 text-sm disabled:bg-black/5">
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.cacheReadCostLabel') }}
        <input v-model="modelEditForm.cache_read_cost_per_1m" data-test="edit-model-cache-read-cost" type="number" min="0" step="any" :disabled="modelEditForm.clear_pricing" class="rounded-md border border-black/20 px-2 py-1 text-sm disabled:bg-black/5">
      </label>
      <label class="flex flex-col gap-1 text-xs text-black/55">
        {{ t('admin.llm.cacheWriteCostLabel') }}
        <input v-model="modelEditForm.cache_creation_cost_per_1m" data-test="edit-model-cache-write-cost" type="number" min="0" step="any" :disabled="modelEditForm.clear_pricing" class="rounded-md border border-black/20 px-2 py-1 text-sm disabled:bg-black/5">
      </label>
      <p class="text-[0.7rem] text-black/45 sm:col-span-2">
        <template v-if="editPricingFromCostMap">{{ t('admin.llm.pricingFromCostMap') }} </template>{{ t('admin.llm.pricingHintEdit') }}
      </p>
      <label class="flex items-center gap-1 text-xs text-black/55">
        <input v-model="modelEditForm.tool_calling" type="checkbox" class="accent-brand"> tool_calling
      </label>
      <label
        v-if="editPricingHasOverride"
        class="flex items-center gap-1 text-xs text-black/55"
      >
        <input v-model="modelEditForm.clear_pricing" data-test="edit-model-clear-pricing" type="checkbox" class="accent-brand"> {{ t('admin.llm.pricingClear') }}
      </label>
      <!-- #296：改调用名的二次确认——弹出即说明「FDE 手里正在用的名字会变」，**此时仍未发出 PATCH** -->
      <div
        v-if="pendingCallName"
        data-test="call-name-confirm"
        role="alertdialog"
        aria-labelledby="call-name-confirm-title"
        class="rounded-md border border-red-300 bg-white p-2.5 sm:col-span-2"
      >
        <h5 id="call-name-confirm-title" class="text-sm font-semibold text-red-800">{{ t('admin.llm.confirmCallNameTitle') }}</h5>
        <p class="mt-1 text-sm">{{ t('admin.llm.confirmCallNameBody', { from: pendingCallName.from, to: pendingCallName.to }) }}</p>
        <p class="mt-1 text-sm font-medium text-red-800">{{ t('admin.llm.confirmCallNameWarning') }}</p>
        <div class="mt-2 flex gap-2">
          <button
            type="button"
            data-test="confirm-call-name"
            class="flex-1 rounded-md bg-red-700 px-2.5 py-1 text-sm text-white hover:bg-red-800"
            @click="onConfirmCallName"
          >{{ t('admin.llm.confirmCallNameAction') }}</button>
          <button
            type="button"
            data-test="cancel-call-name"
            class="flex-1 rounded-md border border-black/20 px-2.5 py-1 text-sm hover:bg-black/5"
            @click="cancelCallName"
          >{{ t('common.cancel') }}</button>
        </div>
      </div>
      <p v-if="admin.llmErr" class="syserr sm:col-span-2" role="alert">{{ admin.llmErr }}</p>
      <div class="flex gap-2 sm:col-span-2">
        <button type="submit" class="flex-1 rounded-md bg-brand px-2.5 py-1 text-sm text-white hover:bg-brand-hover">{{ t('admin.save') }}</button>
        <button type="button" class="flex-1 rounded-md border border-black/20 px-2.5 py-1 text-sm hover:bg-black/5" @click="editingModel = null">{{ t('common.cancel') }}</button>
      </div>
    </form>
  </ModalShell>

  <ModalShell
    v-if="deleteTarget"
    :label="t('admin.confirmDeleteTitle')"
    @close="deleteTarget = null"
  >
    <div class="flex items-center gap-2 border-b border-black/10 px-3 py-2">
      <h2 class="text-sm font-medium">{{ t('admin.confirmDeleteTitle') }}</h2>
      <button type="button" :aria-label="t('common.close')" class="ml-auto rounded-md px-2 py-1 text-sm hover:bg-black/5" @click="deleteTarget = null">✕</button>
    </div>
    <div class="p-3">
      <p>{{ deleteMessage }}</p>
      <p v-if="admin.llmErr" class="syserr mt-2" role="alert">{{ admin.llmErr }}</p>
      <div class="mt-3 flex gap-2">
        <button
          type="button"
          data-test="confirm-delete"
          :disabled="deleting"
          class="flex-1 rounded-md bg-red-700 px-2.5 py-1 text-sm text-white hover:bg-red-800 disabled:opacity-50"
          @click="onConfirmDelete"
        >{{ t('admin.delete') }}</button>
        <button
          type="button"
          class="flex-1 rounded-md border border-black/20 px-2.5 py-1 text-sm hover:bg-black/5"
          @click="deleteTarget = null"
        >{{ t('common.cancel') }}</button>
      </div>
    </div>
  </ModalShell>
</template>
