<script setup lang="ts">
// 通用页码分页组件（issue #1213）：后台表格类列表的「第 X / Y 页」+ 每页条数选择。
//
// 职责边界：**只渲染分页条**——不取数、不懂搜索、不管响应形状。页码状态与请求全在调用方
// （`stores/admin.ts` / view），本组件只把下面几条口径收紧：
//   1. 页码窗口 = **当前页前后各 4 个**（最多 9 个数字页）；首页与末页始终显示，
//      窗口与首/尾之间的缺口用 `…` 占位（不出现两个连续 `…`，也不重复页码）。
//   2. 「上一页 / 下一页」：第 1 页禁用上一页、最后一页禁用下一页、`loading` 时全禁用。
//   3. 当前页**高亮且** `aria-current="page"`，并且按钮本身禁用（点自己不发请求）。
//   4. 切「每页 N 条」时**同时** emit `update:pageSize` 与 `update:page`(1)——口径只有一份：
//      调用方监听两个事件（或只监听 page）时都不会拿到「新 page_size 配旧页码」的组合。
//   5. `loading` 时点击一律不 emit（连点不会重复发同一页请求）。
//
// `data-test` 钩子（稳定契约，供 view spec 与集成脚本定位）：
//   `pagination`（根，调用方可传自己的 data-test 覆盖它）、`pagination-prev`、`pagination-next`、
//   `pagination-page-<n>`、`pagination-ellipsis-<index>`（index = 该省略号在页码序列里的位置，
//   与页码按钮混排的 0 起下标）、`pagination-size`、`pagination-summary`。
import { computed, useAttrs } from 'vue';
import { useI18n } from 'vue-i18n';

defineOptions({ inheritAttrs: false });

const props = withDefaults(defineProps<{
  page: number;
  page_size: number;
  total: number;
  total_pages: number;
  pageSizeOptions?: number[];
  loading?: boolean;
  // issue #1240 窄档：不渲染「每页 N 条」下拉，摘要文案写对象名（如「会话」）；缺省宽档（管理台表格行为逐字不变）。
  compact?: boolean;
  objectLabel?: string;
}>(), {
  pageSizeOptions: () => [10, 20, 50, 100],
  loading: false,
  compact: false,
  objectLabel: '',
});

const emit = defineEmits<{
  (e: 'update:page', value: number): void;
  (e: 'update:pageSize', value: number): void;
}>();

const { t } = useI18n();
const attrs = useAttrs();

/** 调用方写的 `data-test` 覆盖根钩子（没写就是 `pagination`）。 */
const rootTestId = computed(() => {
  const given = attrs['data-test'];
  return typeof given === 'string' && given !== '' ? given : 'pagination';
});

/** 末页号（非法 / 非正 ⇒ 0 = 一页都没有，此时不渲染任何数字页）。 */
const lastPage = computed(() => {
  const n = Math.floor(Number(props.total_pages));
  return Number.isFinite(n) && n > 0 ? n : 0;
});

/** 生效的当前页（请求越界时不夹回——那时数字页只剩首尾，按钮仍可点走）。 */
const current = computed(() => {
  const n = Math.floor(Number(props.page));
  return Number.isFinite(n) && n >= 1 ? n : 1;
});

type PageItem =
  | { kind: 'page'; page: number; testId: string }
  | { kind: 'ellipsis'; index: number; testId: string };

/** 页码序列：{1, total_pages} ∪ 当前页 ±4，升序；相邻缺口插 `…`。 */
const items = computed<PageItem[]>(() => {
  const last = lastPage.value;
  if (last < 1) return [];
  const numbers = new Set<number>([1, last]);
  const centre = current.value;
  for (let i = centre - 4; i <= centre + 4; i += 1) {
    if (i >= 1 && i <= last) numbers.add(i);
  }
  const out: PageItem[] = [];
  let previous = 0;
  for (const n of [...numbers].sort((a, b) => a - b)) {
    if (previous !== 0 && n - previous > 1) {
      out.push({ kind: 'ellipsis', index: out.length, testId: `pagination-ellipsis-${out.length}` });
    }
    out.push({ kind: 'page', page: n, testId: `pagination-page-${n}` });
    previous = n;
  }
  return out;
});

/** 「每页 N 条」的选项：props 给的列表 + 当前生效值（当前值不在选项里时也要能显示出来）。 */
const sizeOptions = computed<number[]>(() => {
  const set = new Set<number>();
  for (const n of props.pageSizeOptions) {
    const v = Math.floor(Number(n));
    if (Number.isFinite(v) && v > 0) set.add(v);
  }
  const active = Math.floor(Number(props.page_size));
  if (Number.isFinite(active) && active > 0) set.add(active);
  return [...set].sort((a, b) => a - b);
});

const prevDisabled = computed(() => props.loading || current.value <= 1);
const nextDisabled = computed(() => props.loading || lastPage.value < 1 || current.value >= lastPage.value);

/** 摘要文本：宽档用通用文案；窄档带对象名（issue #1240：`会话 共 N 条 · 第 X / Y 页`）。 */
const summaryText = computed(() => {
  const params = { total: props.total, page: current.value, totalPages: lastPage.value };
  if (props.compact) {
    return t('common.paginationSummaryCompact', { ...params, object: props.objectLabel });
  }
  return t('common.paginationSummary', params);
});

function goTo(requested: number) {
  if (props.loading) return;
  if (!Number.isFinite(requested) || requested < 1) return;
  // 越界页（数据缩水后的 page > total_pages）：点「上一页」落回末页，而不是无反应。
  const target = lastPage.value >= 1 ? Math.min(requested, lastPage.value) : requested;
  if (target === current.value) return;
  emit('update:page', target);
}

/** 切每页条数：先报新 page_size，再把页码归 1（两个事件同发，见文件头第 4 条）。 */
function onSizeChange(event: Event) {
  if (props.loading) return;
  const next = Math.floor(Number((event.target as HTMLSelectElement | null)?.value));
  if (!Number.isFinite(next) || next < 1) return;
  emit('update:pageSize', next);
  emit('update:page', 1);
}
</script>

<template>
  <div
    v-bind="$attrs"
    :data-test="rootTestId"
    class="flex flex-wrap items-center gap-3 px-2 py-2 text-xs"
  >
    <span data-test="pagination-summary" class="muted">
      {{ summaryText }}
    </span>

    <label v-if="!props.compact" class="flex items-center gap-1">
      <span class="sr-only">{{ t('common.paginationPageSize') }}</span>
      <select
        data-test="pagination-size"
        class="rounded border border-slate-300 bg-transparent px-1 py-0.5"
        :value="String(props.page_size)"
        :disabled="props.loading"
        :aria-label="t('common.paginationPageSize')"
        @change="onSizeChange"
      >
        <option v-for="n in sizeOptions" :key="n" :value="String(n)">
          {{ t('common.paginationPageSizeOption', { size: n }) }}
        </option>
      </select>
    </label>

    <nav class="flex flex-wrap items-center gap-1" :aria-label="t('common.paginationLabel')">
      <button
        type="button"
        data-test="pagination-prev"
        class="rounded px-2 py-0.5 disabled:opacity-40"
        :disabled="prevDisabled"
        @click="goTo(current - 1)"
      >{{ t('common.paginationPrev') }}</button>

      <template v-for="item in items" :key="item.kind === 'page' ? `page-${item.page}` : `ellipsis-${item.index}`">
        <span v-if="item.kind === 'ellipsis'" :data-test="item.testId" class="px-1 muted">…</span>
        <button
          v-else
          type="button"
          :data-test="item.testId"
          class="rounded px-2 py-0.5"
          :class="item.page === current ? 'font-bold underline bg-slate-200' : ''"
          :disabled="props.loading || item.page === current"
          :aria-current="item.page === current ? 'page' : undefined"
          @click="goTo(item.page)"
        >{{ item.page }}</button>
      </template>

      <button
        type="button"
        data-test="pagination-next"
        class="rounded px-2 py-0.5 disabled:opacity-40"
        :disabled="nextDisabled"
        @click="goTo(current + 1)"
      >{{ t('common.paginationNext') }}</button>
    </nav>
  </div>
</template>
