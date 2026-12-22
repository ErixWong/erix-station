<script setup lang="ts">
// 审计日志 · 管理台 tab（issue #964 读取面 + #986 片 B 读面增强，后端 `GET /api/admin/audit`）。
//
// 这一页是**只读**的。口径（#986 片 B 收敛后）：
//   ① 分页走**页码式**（#1213 §1.3）：`?page=&page_size=` ⇒ `{ items, pagination }`；底部页码条走通用 `Pagination.vue`。
//      旧 keyset「加载更多」（`next_before`/`before`）已退役。
//   ② 筛选**全部服务端**（action 下拉 + actor/target 输入 + from/to）：改任一项 ⇒ **页码归 1** 重拉。
//      输入类 300ms debounce；下拉/时间区间立即重拉。**不再有客户端前缀过滤**（一份真相）。
//      debounce 窗口内**旧请求立即作废**（序号 +1、列表清空并置 loading）：
//      否则旧响应晚到会覆盖新结果（评审 `cp-26120106` 必修 2）。
//   ②' 动作/字段的展示元数据来自 `GET /api/admin/audit/actions`（registry 只读投影、零审计）：
//      动作列主显示 `t(labelKey)`、次要小字保留原动作名（可 grep）；映射里没有的动作回落显示原动作名（不报错、不吞行）。
//   ③ `details` 按 registry 的 `fields` 顺序渲染成 key-value 小表；`fields` 里没有的键仍原样列在末尾（不丢信息）。
//   ④ 错误态口径同其余管理页：`admin.errorPrefix` + 服务端 `error.message` **原文**（不翻译）。
//   ⑤ 导出走 `format=csv`（带当前全部筛选），导出的那一行由后端记账 `admin.audit_exported`；导出后**不刷新列表**。
import { onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { api, ApiError } from '../api';
import Pagination from '../components/Pagination.vue';
import type { PaginationMeta } from '../lib/pagination';

const { t, te } = useI18n();

/** 后端返回的审计条目形状（`details` 是不定形 jsonb，前端不猜结构）。 */
interface AuditItem {
  id: string;
  at: string;
  actor: string | null;
  action: string;
  target: string;
  details: unknown;
}

/** `GET /api/admin/audit/actions` 的单条投影（labelKey / fields 由后端 registry 给）。 */
interface AuditActionMeta {
  action: string;
  labelKey: string;
  severity: string;
  fields: string[];
}

const AUDIT_PATH = '/api/admin/audit';
const AUDIT_ACTIONS_PATH = '/api/admin/audit/actions';
/** 每页条数缺省；与后端 §1.3 口径一致（十进一页）。 */
const PAGE_SIZE_DEFAULT = 10;
/** 输入类筛选改动的 debounce（毫秒）：连打不逐字发请求。 */
const FILTER_DEBOUNCE_MS = 300;

const items = ref<AuditItem[]>([]);
const loading = ref(false);
const loadError = ref<string | null>(null);
/** 页码式分页状态（#1213）：当前页 1-based / 每页条数 / 后端给的 total 与 total_pages。 */
const page = ref(1);
const pageSize = ref(PAGE_SIZE_DEFAULT);
const total = ref(0);
const totalPages = ref(0);
/** 已展开 `details` 的行 id 集合（点行切换）。 */
const expanded = ref<Set<string>>(new Set());

// 筛选状态（全部服务端）：动作下拉 / actor 输入 / target 输入 / 时间区间。
const actionFilter = ref('');
const actorFilter = ref('');
const targetFilter = ref('');
const fromLocal = ref('');
const toLocal = ref('');

// registry 只读投影：下拉选项 + labelKey/fields 映射（每次挂载发一次，失败不阻断列表）。
const actionOptions = ref<AuditActionMeta[]>([]);
const metaByAction = ref<Record<string, AuditActionMeta>>({});

/** 导出失败提示（仅当 `window.open` 被弹窗拦截时出现，与列表错误态分开，不互相伪装）。 */
const exportError = ref<string | null>(null);

function normalizeItems(raw: unknown): AuditItem[] {
  const list = (raw as { items?: unknown })?.items;
  if (!Array.isArray(list)) return [];
  return list.map((entry) => {
    const e = entry as Record<string, unknown>;
    return {
      id: String(e.id ?? ''),
      at: String(e.at ?? ''),
      actor: e.actor == null ? null : String(e.actor),
      action: String(e.action ?? ''),
      target: String(e.target ?? ''),
      details: e.details,
    };
  });
}

function errorText(e: unknown): string {
  const message = e instanceof ApiError ? e.message : String(e);
  return `${t('admin.errorPrefix')}${message}`;
}

/** `datetime-local` 的 `2026-11-16T08:30` → ISO（后端 `new Date()` 可解析；非法/空 ⇒ null ⇒ 不发该参数）。 */
function toIso(local: string): string | null {
  if (!local) return null;
  const d = new Date(local);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** 当前筛选 → query（列表与导出共用这一份，避免两处真相）。空值不发。 */
function filterParams(): URLSearchParams {
  const qs = new URLSearchParams();
  const action = actionFilter.value.trim();
  if (action) qs.set('action', action);
  const actor = actorFilter.value.trim();
  if (actor) qs.set('actor', actor);
  const target = targetFilter.value.trim();
  if (target) qs.set('target', target);
  const from = toIso(fromLocal.value);
  if (from) qs.set('from', from);
  const to = toIso(toLocal.value);
  if (to) qs.set('to', to);
  return qs;
}

function auditUrl(toPage: number, size: number): string {
  const qs = filterParams();
  qs.set('page', String(toPage));
  qs.set('page_size', String(size));
  return `${AUDIT_PATH}?${qs.toString()}`;
}

/** 响应里的 `pagination` 写回（缺键/旧后端 ⇒ 用本地兜底算，不留 0 页）。 */
function applyPagination(raw: unknown, toPage: number, size: number, itemCount: number): void {
  const p = (raw ?? {}) as Partial<PaginationMeta>;
  const t = Number(p.total);
  const safeTotal = Number.isFinite(t) && t >= 0 ? t : itemCount;
  page.value = Number.isFinite(Number(p.page)) && Number(p.page) >= 1 ? Number(p.page) : toPage;
  pageSize.value = Number.isFinite(Number(p.page_size)) && Number(p.page_size) >= 1 ? Number(p.page_size) : size;
  total.value = safeTotal;
  totalPages.value = Number.isFinite(Number(p.total_pages))
    ? Number(p.total_pages)
    : Math.ceil(safeTotal / pageSize.value);
}

/** 导出 URL：当前筛选 + `format=csv`（不带分页参数：导的是「当前筛选全量」，上限与截断由后端负责）。 */
function exportUrl(): string {
  const qs = filterParams();
  qs.set('format', 'csv');
  return `${AUDIT_PATH}?${qs.toString()}`;
}

/** 时间/下拉变化 ⇒ 数据集变了：**页码归 1** 后立即重拉（无需 debounce）。 */
function onRangeChange(): void {
  page.value = 1;
  void load();
}

/** 输入类筛选的 debounce 重拉：**请求**等 debounce，**作废**不等（见 `invalidateInFlight`）。 */
let reloadTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleReload(): void {
  if (reloadTimer !== null) clearTimeout(reloadTimer);
  // 数据集从输入这一刻起就已经变了：不能等 300ms 才作废（评审 `cp-26120106` 必修 2）。
  invalidateInFlight();
  reloadTimer = setTimeout(() => {
    reloadTimer = null;
    page.value = 1;
    void load();
  }, FILTER_DEBOUNCE_MS);
}

/**
 * 请求序号：只有**最新一次**请求的响应能落地。连续改筛选/翻页时两个请求同时在飞，
 * 先发的那条可能后到——它的 `items`/`pagination` 属于旧筛选或旧页，
 * 一旦写进去，页面就会拿旧筛选的行配上新区间的筛选（评审 `cp-2611302045` major）。
 */
let loadSeq = 0;

/**
 * **立即**作废在飞请求（debounce 窗口里也要生效）——评审 `cp-26120106` 必修 2。
 * 只设定时器不作废会有串味路径：旧筛选的请求还在飞，它**后到**就会把旧行写进新数据集。
 * 递增序号（旧请求回来时 `seq !== loadSeq` ⇒ 直接丢弃）、清列表并置 loading；
 * 请求本身仍等 debounce 到点才发。
 */
function invalidateInFlight(): void {
  loadSeq += 1;
  items.value = [];
  loadError.value = null;
  // 数据集已变：旧 total 不属新数据集 ⇒ 页码条一并消失（否则旧页数会残在页脚上）。
  total.value = 0;
  totalPages.value = 0;
  loading.value = true;
}

/** 拉当前页（`page` / `pageSize` 就是本次请求要带的值）。 */
async function load(): Promise<void> {
  const seq = ++loadSeq;
  const wantPage = page.value;
  const wantSize = pageSize.value;
  loading.value = true;
  loadError.value = null;
  try {
    const body = await api<{ items?: unknown; pagination?: unknown }>(auditUrl(wantPage, wantSize));
    if (seq !== loadSeq) return;
    const pageItems = normalizeItems(body);
    items.value = pageItems;
    applyPagination(body?.pagination, wantPage, wantSize, pageItems.length);
  } catch (e) {
    if (seq !== loadSeq) return;
    items.value = [];
    loadError.value = errorText(e);
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

/** 拉 registry 投影（下拉选项 + labelKey/fields 映射）。失败 ⇒ 留空，不阻断审计列表本身。 */
async function loadActions(): Promise<void> {
  try {
    const list = await api<unknown>(AUDIT_ACTIONS_PATH);
    const arr = Array.isArray(list) ? (list as AuditActionMeta[]) : [];
    actionOptions.value = arr;
    const map: Record<string, AuditActionMeta> = {};
    for (const a of arr) {
      if (a && typeof a.action === 'string') map[a.action] = a;
    }
    metaByAction.value = map;
  } catch {
    actionOptions.value = [];
    metaByAction.value = {};
  }
}

onMounted(() => {
  void load();
  void loadActions();
});

/** 该动作在 registry 里的 labelKey（没有 ⇒ null ⇒ 回落原动作名）。 */
function labelKeyFor(action: string): string | null {
  const m = metaByAction.value[action];
  return m && typeof m.labelKey === 'string' && m.labelKey !== '' ? m.labelKey : null;
}

/** 动作主显示：有 labelKey 且 **该 i18n 文案存在** ⇒ `t(labelKey)`；否则回落原动作名。
 * ⚠ 回填 registry 后大量动作有 labelKey 但**没有**对应文案（`audit.action.*`）：
 *   直接 `t(labelKey)` 会把键名当值显示（“显示成键名”）并刷控制台告警 ⇒ 先 `te()` 判存在性，不存在就回落原动作名（不报错、不吞行）。 */
function actionLabel(action: string): string {
  const key = labelKeyFor(action);
  return key && te(key) ? t(key) : action;
}

/** `details` 单元格值收成展示字符串：对象/数组 JSON，其余 String；null ⇒ 'null'。 */
function detailValue(v: unknown): string {
  if (v === null) return 'null';
  if (typeof v === 'object') {
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }
  return String(v);
}

/**
 * 按 registry `fields` 顺序排 `details` 的 key-value；`fields` 里没有（或该动作不在 registry）的键
 * 原样追加在末尾——不丢信息。
 */
function detailEntries(details: unknown, action: string): [string, string][] {
  const obj = (details && typeof details === 'object' ? details : {}) as Record<string, unknown>;
  const fields = metaByAction.value[action]?.fields ?? [];
  const out: [string, string][] = [];
  const seen = new Set<string>();
  for (const k of fields) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) {
      out.push([k, detailValue(obj[k])]);
      seen.add(k);
    }
  }
  for (const k of Object.keys(obj)) {
    if (!seen.has(k)) out.push([k, detailValue(obj[k])]);
  }
  return out;
}

/** 时间格式化：`at` 是后端给的 ISO(UTC)，取 `YYYY-MM-DD HH:mm:ss`（不依赖运行器时区，测试可断字面量）。 */
function formatAt(at: string): string {
  if (at.length < 19) return at;
  return `${at.slice(0, 10)} ${at.slice(11, 19)}`;
}

function toggle(id: string): void {
  const next = new Set(expanded.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expanded.value = next;
}

function actorText(actor: string | null): string {
  return actor === null ? '—' : actor;
}

/** 翻页：页码变化后重拉（当前筛选不变）。 */
function onPageChange(next: number): void {
  // 切每页条数时组件会同发 `update:page`(1)：页码已经归 1 了，不能再发一次重复请求。
  if (next === page.value) return;
  page.value = next;
  void load();
}

/** 切每页条数：页码归 1（配对的那个 `update:page`(1) 被上面吞掉）。 */
function onPageSizeChange(next: number): void {
  if (reloadTimer !== null) {
    clearTimeout(reloadTimer);
    reloadTimer = null;
  }
  pageSize.value = next;
  page.value = 1;
  void load();
}

/**
 * 导出 CSV：`window.open(exportUrl)`（同域带 cookie，后端按 `format=csv` 走下载头并记 `admin.audit_exported`）。
 * `window.open` 返回 falsy（弹窗被拦截）⇒ 显示导出失败提示。**不刷新列表**（列表是另一条数据，导出是带走快照）。
 */
function exportCsv(): void {
  exportError.value = null;
  const url = exportUrl();
  const win = window.open(url, '_blank');
  if (!win) exportError.value = t('admin.audit.exportFailed');
}
</script>

<template>
  <section data-test="admin-audit" class="space-y-4">
    <header class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="text-lg font-semibold">{{ t('admin.audit.title') }}</h2>
      <div class="flex flex-wrap items-center gap-2">
        <label class="flex items-center gap-1 text-xs opacity-70">
          {{ t('admin.audit.filterActionLabel') }}
          <select
            v-model="actionFilter"
            data-test="audit-filter-action"
            class="rounded border px-2 py-1 text-sm"
            @change="onRangeChange"
          >
            <option value="">{{ t('admin.audit.actionAllOption') }}</option>
            <option v-for="opt in actionOptions" :key="opt.action" :value="opt.action">
              {{ te(opt.labelKey) ? t(opt.labelKey) : opt.action }}
            </option>
          </select>
        </label>
        <label class="flex items-center gap-1 text-xs opacity-70">
          {{ t('admin.audit.filterActorLabel') }}
          <input
            v-model="actorFilter"
            data-test="audit-filter-actor"
            type="search"
            class="rounded border px-2 py-1 text-sm"
            :placeholder="t('admin.audit.actorPlaceholder')"
            @input="scheduleReload"
          />
        </label>
        <label class="flex items-center gap-1 text-xs opacity-70">
          {{ t('admin.audit.filterTargetLabel') }}
          <input
            v-model="targetFilter"
            data-test="audit-filter-target"
            type="search"
            class="rounded border px-2 py-1 text-sm"
            :placeholder="t('admin.audit.targetPlaceholder')"
            @input="scheduleReload"
          />
        </label>
        <label class="flex items-center gap-1 text-xs opacity-70">
          {{ t('admin.audit.fromLabel') }}
          <input
            v-model="fromLocal"
            data-test="audit-from"
            type="datetime-local"
            class="rounded border px-2 py-1 text-sm"
            @change="onRangeChange"
          />
        </label>
        <label class="flex items-center gap-1 text-xs opacity-70">
          {{ t('admin.audit.toLabel') }}
          <input
            v-model="toLocal"
            data-test="audit-to"
            type="datetime-local"
            class="rounded border px-2 py-1 text-sm"
            @change="onRangeChange"
          />
        </label>
        <button
          data-test="audit-export"
          class="rounded border px-3 py-1 text-sm disabled:opacity-50"
          :disabled="loading"
          @click="exportCsv"
        >
          {{ t('admin.audit.exportCsv') }}
        </button>
      </div>
    </header>

    <p v-if="exportError" class="syserr text-xs" data-test="audit-export-error" role="alert">{{ exportError }}</p>

    <p v-if="loadError" class="syserr" data-test="audit-error" role="alert">{{ loadError }}</p>

    <div v-if="loading" data-test="audit-loading" class="text-sm opacity-70">
      {{ t('admin.audit.loading') }}
    </div>

    <!-- 空态：仅在既没数据也没错误时出现「暂无」（错误态不伪装成空态）。 -->
    <p
      v-if="!loading && !loadError && items.length === 0"
      data-test="audit-empty"
      class="text-sm opacity-70"
    >
      {{ t('admin.audit.empty') }}
    </p>

    <table v-if="items.length > 0" class="w-full border-collapse text-sm">
      <thead>
        <tr class="text-left">
          <th class="border-b py-1 pr-3">{{ t('admin.audit.colTime') }}</th>
          <th class="border-b py-1 pr-3">{{ t('admin.audit.colAction') }}</th>
          <th class="border-b py-1 pr-3">{{ t('admin.audit.colTarget') }}</th>
          <th class="border-b py-1">{{ t('admin.audit.colActor') }}</th>
        </tr>
      </thead>
      <tbody>
        <template v-for="it in items" :key="it.id">
          <tr
            data-test="audit-row"
            class="cursor-pointer align-top hover:bg-neutral-100"
            @click="toggle(it.id)"
          >
            <td data-test="audit-cell-time" class="py-1 pr-3 whitespace-nowrap">{{ formatAt(it.at) }}</td>
            <td data-test="audit-cell-action" class="py-1 pr-3" :title="it.action">
              <div data-test="audit-action-label">{{ actionLabel(it.action) }}</div>
              <div
                v-if="labelKeyFor(it.action)"
                data-test="audit-action-raw"
                class="font-mono text-xs opacity-60"
              >{{ it.action }}</div>
            </td>
            <td data-test="audit-cell-target" class="py-1 pr-3 font-mono">{{ it.target }}</td>
            <td data-test="audit-cell-actor" class="py-1">{{ actorText(it.actor) }}</td>
          </tr>
          <tr v-if="expanded.has(it.id)" data-test="audit-details-row">
            <td colspan="4" class="py-1">
              <div class="mb-1 text-xs opacity-70">{{ t('admin.audit.detailsLabel') }}</div>
              <!-- details 按 registry fields 顺序成表；fields 外的键原样列末尾（不丢信息）。 -->
              <table data-test="audit-details" class="border-collapse text-xs">
                <tbody>
                  <tr v-for="[k, v] in detailEntries(it.details, it.action)" :key="k" data-test="audit-detail-row">
                    <td data-test="audit-detail-key" class="border-b pr-3 font-mono opacity-70 align-top">{{ k }}</td>
                    <td data-test="audit-detail-val" class="border-b font-mono align-top">{{ v }}</td>
                  </tr>
                  <tr v-if="detailEntries(it.details, it.action).length === 0">
                    <td class="opacity-50">—</td>
                  </tr>
                </tbody>
              </table>
            </td>
          </tr>
        </template>
      </tbody>
    </table>

    <!-- 页码条（#1213）：`total > 0` 才显示；越界页（items 空而 total 真）也保留页码条，
         否则管理员翻过头就无路可退。 -->
    <Pagination
      v-if="!loadError && total > 0"
      :page="page"
      :page_size="pageSize"
      :total="total"
      :total_pages="totalPages"
      :loading="loading"
      data-test="audit-pagination"
      @update:page="onPageChange"
      @update:page-size="onPageSizeChange"
    />
  </section>
</template>
