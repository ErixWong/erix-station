<script setup lang="ts">
// 文件预览 · 源码视图（issue #1030 A1）：逐行 + 行号 + Prism 高亮的文本渲染组件。
// 渲染结构是被单测钉住的契约（FilePreviewModal.spec 的文本分支）：最外层 <pre>；每行一个
// span.file-source-line[data-line-number=<1-based>]；行号是独立 aria-hidden span；正文在
// span.file-source-line-content。高亮不可用（语言未注册 / 命中退化闸）时正文退纯文本，行号照常。
// 高亮 HTML 来自 Prism 自身转义输出，安全面与 markdown 渲染同口径；纯文本分支走插值（Vue 自动转义），
// 绝不把原始输入丢进 v-html。
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { extOf } from '../lib/previewRoute';
import { PRISM_LANGS, hasGrammar, highlightToLines, shouldUseLightweight } from '../lib/syntaxHighlight';

const props = defineProps<{ code: string; path: string }>();
const { t } = useI18n();

/** 按 \n 切出的原始行（纯文本正文与行数都从它来）。 */
const lines = computed(() => String(props.code ?? '').split('\n'));

/** 单行字节数：UTF-8。UTF-16 .length 每单元至多 3 字节 ⇒ 字符数 ≤ 阈值/3 的行字节必不越界，省掉 encode。 */
const maxLineBytes = computed(() => {
  const arr = lines.value;
  let max = 0;
  let enc: TextEncoder | null = null;
  for (const line of arr) {
    let bytes: number;
    if (line.length > 8192) return line.length * 3; // 已明显越界，快速判大
    if (line.length <= 8192 / 3) bytes = line.length;
    else bytes = (enc ??= new TextEncoder()).encode(line).length;
    if (bytes > max) max = bytes;
  }
  return max;
});

/** 该文件的 Prism 语言 id（.md/.txt/未知扩展名 ⇒ undefined）。 */
const langId = computed(() => PRISM_LANGS[extOf(props.path)]);

/** 命中退化闸（太大不划算同步高亮）。 */
const tooBig = computed(() => shouldUseLightweight(lines.value.length, maxLineBytes.value));

/** 逐行高亮 HTML；语言缺失 / 闸门 / Prism 抛错 ⇒ null（退纯文本）。 */
const highlighted = computed<string[] | null>(() => {
  const lang = langId.value;
  if (!lang || tooBig.value) return null;
  return highlightToLines(props.code, lang);
});

/** 「本可高亮却没高亮出来」（闸门或抛错）才提示；纯文本/Markdown 无语言、或该扩展名本就无语法（如 .lock）都不算退化，不提示。 */
const degraded = computed(() => !!langId.value && hasGrammar(langId.value) && highlighted.value === null);

type Row = { n: number; html?: string; text?: string };
const rows = computed<Row[]>(() => {
  const h = highlighted.value;
  if (h) return h.map((html, i) => ({ n: i + 1, html }));
  return lines.value.map((text, i) => ({ n: i + 1, text }));
});
</script>

<template>
  <div class="file-source">
    <p v-if="degraded" class="muted file-source-degraded">{{ t('preview.highlightDegraded') }}</p>
    <pre class="file-source-pre overflow-auto whitespace-pre font-mono text-xs"><span
      v-for="r in rows"
      :key="r.n"
      class="file-source-line"
      :data-line-number="r.n"
    ><span class="file-source-line-number" aria-hidden="true">{{ r.n }}</span><span
      v-if="r.html !== undefined"
      class="file-source-line-content"
      v-html="r.html"
    ></span><span v-else class="file-source-line-content">{{ r.text }}</span></span></pre>
  </div>
</template>
