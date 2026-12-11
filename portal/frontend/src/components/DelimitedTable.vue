<script setup lang="ts">
// 文件预览 · 分隔符表格视图（issue #1030 A2）：CSV/TSV → <table>。首行当表头，宽表横向可滚
// （外层 overflow-auto），超过 MAX_TABLE_ROWS 只渲染前 N 行并在下方给「仅显示前 N 行，共 M 行」，
// 空文件给「空表格」。单元格全部走插值（Vue 自动转义），无 v-html、无注入面。
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { extOf } from '../lib/previewRoute';
import { MAX_TABLE_ROWS, parseDelimited, truncateRows } from '../lib/delimitedTable';

const props = defineProps<{ text: string; path: string }>();
const { t } = useI18n();

/** 按扩展名选分隔符：.tsv 用制表符，其余（.csv）用逗号。 */
const delimiter = computed<',' | '\t'>(() => (extOf(props.path) === 'tsv' ? '\t' : ','));
const rows = computed(() => parseDelimited(props.text, delimiter.value));
const isEmpty = computed(() => rows.value.length === 0);
const shown = computed(() => truncateRows(rows.value, MAX_TABLE_ROWS));
const truncated = computed(() => rows.value.length > MAX_TABLE_ROWS);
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
      <p v-if="truncated" class="muted mt-2 text-xs">
        {{ t('preview.tableTruncated', { shown: shown.length, total: rows.length }) }}
      </p>
    </template>
  </div>
</template>
