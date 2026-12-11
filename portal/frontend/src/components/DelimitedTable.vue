<script setup lang="ts">
// 文件预览 · 分隔符表格视图（issue #1030 A2）：CSV/TSV → <table>。首行当表头，宽表横向可滚
// （外层 overflow-auto），超过 MAX_TABLE_ROWS 只渲染前 N 行并在下方给「仅显示前 N 行，共 M 行」，
// 空文件给「空表格」。单元格全部走插值（Vue 自动转义），无 v-html、无注入面。
//
// 列数也有上限（#1033 评审）：只限行数挡不住「一行两百万个逗号」（2MB 单行 CSV 可构造），
// 那会一次造出上百万个 <th>。上限在解析层就生效（parseDelimitedTable 只存前 MAX_TABLE_COLS 列），
// 这里再按「是否被截过」给提示，不让用户以为文件只有这么多列。
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { extOf } from '../lib/previewRoute';
import { MAX_TABLE_COLS, MAX_TABLE_ROWS, parseDelimitedTable, truncateRows } from '../lib/delimitedTable';

const props = defineProps<{ text: string; path: string }>();
const { t } = useI18n();

/** 按扩展名选分隔符：.tsv 用制表符，其余（.csv）用逗号。 */
const delimiter = computed<',' | '\t'>(() => (extOf(props.path) === 'tsv' ? '\t' : ','));
const parsed = computed(() => parseDelimitedTable(props.text, delimiter.value));
const rows = computed(() => parsed.value.rows);
const isEmpty = computed(() => rows.value.length === 0);
const shown = computed(() => truncateRows(rows.value, MAX_TABLE_ROWS));
const truncated = computed(() => rows.value.length > MAX_TABLE_ROWS);
const colsTruncated = computed(() => parsed.value.colsTruncated);
const header = computed(() => shown.value[0] ?? []);
const body = computed(() => shown.value.slice(1));
</script>

<template>
  <div class="delimited-table">
    <p v-if="isEmpty" class="muted py-6 text-center text-sm">{{ t('preview.tableEmpty') }}</p>
    <template v-else>
      <div class="overflow-auto">
        <table class="w-full border-collapse text-xs">
          <thead>
            <tr>
              <th
                v-for="(cell, ci) in header"
                :key="`h${ci}`"
                class="border-b border-black/15 bg-black/5 px-2 py-1 text-left font-semibold"
              >{{ cell }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(r, ri) in body" :key="`r${ri}`">
              <td
                v-for="(cell, ci) in r"
                :key="`r${ri}c${ci}`"
                class="border-b border-black/10 px-2 py-1 align-top"
              >{{ cell }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p v-if="colsTruncated" class="muted mt-2 text-xs">
        {{ t('preview.tableColsTruncated', { max: MAX_TABLE_COLS }) }}
      </p>
      <p v-if="truncated" class="muted mt-2 text-xs">
        {{ t('preview.tableTruncated', { shown: shown.length, total: rows.length }) }}
      </p>
    </template>
  </div>
</template>
