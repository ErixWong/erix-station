<script setup lang="ts">
// 文件预览 modal（issue #84 P6 第一版；#366 P0/P1/P2 扩通道）：目录树文件节点点击 → 本 modal。
// 渲染通道（lib/previewRoute.ts 的纯函数按扩展名分流）：
//   native-json —— 文本/Markdown/图片：/api/file JSON 契约，逐字节沿用 #84 行为
//                  （Markdown 复用 lib/markdown.ts + mermaid；文本 <pre>；图片 base64 <img>）；
//   native-stream — PDF/音视频：浏览器原生 <object>/<video>/<audio>，src=/api/file?mode=stream；
//   native-office — docx/xlsx/xls/pptx：前端库直接渲染（#795），字节走 mode=stream，>20MB 降级；
//   native-zip —— zip：jszip 只列目录（不解压、不单项下载）；
//   other —— 清单外：不发任何请求，直接给下载。
// 失败态（413/415/502/网络）：错误 message 直显 + 「下载」按钮（P0：死路页的出口）。
// 交互对齐 SessionPickerModal：dialog 语义（role/aria-modal）、Esc 关闭、打开焦点进 dialog、
// 关闭归还触发按钮、锁背景滚动。
import { computed, defineAsyncComponent, defineComponent, h, nextTick, onMounted, onUnmounted, ref, useTemplateRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { api } from '../api';
import { renderMarkdown } from '../lib/markdown';
// 与 StreamPanel 同口径：.md 预览里的 ```mermaid 块也挂图（v-html 落定后 DOM 后处理）。
import { vMermaid } from '../directives/mermaid';
import {
  downloadUrl, extOf, isDelimitedName, isMarkdownName, jsonPreviewUrl, previewChannel, streamMediaKind,
  streamPreviewUrl,
} from '../lib/previewRoute';
// #795：前端渲染通道（docx/xlsx/xls/pptx/zip）。四个组件各自经 useFileBytes 取字节，
// 失败/超限只 emit failed，提示与下载出口统一在本模态框出（组件自己不做下载按钮）。
import OfficeDocxPreview from './OfficeDocxPreview.vue';
import OfficeSheetPreview from './OfficeSheetPreview.vue';
import OfficePptxPreview from './OfficePptxPreview.vue';
import ZipListing from './ZipListing.vue';
// #1030 A2：CSV/TSV 表格视图（无重依赖，静态 import 即可）。
import DelimitedTable from './DelimitedTable.vue';

// #1030 A1：非 Markdown 文本源码视图（逐行 + 行号 + Prism 代码高亮）。
// **必须异步挂载**：Prism 本体 + 40 个语言组件实测首次 import ≈520ms（vitest/jsdom 口径），
// 静态 import 会把它们全并进 WorkbenchView 主 chunk（实测 1929kB → 2022kB，gzip +29kB），
// 于是「从不预览文件」的用户也要在登录后付这笔钱。defineAsyncComponent 让它落到独立 chunk，
// 只在真打开一个文本文件时才拉。
// 带 loadingComponent：chunk 未到时内容区不得留白（#1033 评审），否则用户看到一片空白。
const AsyncLoading = defineComponent({
  setup() {
    const { t } = useI18n();
    return () => h('p', { class: 'muted py-6 text-center text-sm' }, t('common.loading'));
  },
});
const SourceCodeView = defineAsyncComponent({
  loader: () => import('./SourceCodeView.vue'),
  loadingComponent: AsyncLoading,
  // delay **必须为 0**：Vue 的 delay 是「延迟多久才显示占位」，不是「最快显示多久」。
  // 设 200 会让 chunk 未到的前 200ms 内容区**一片空白**（三处评审 #1033 二轮的反例），
  // 与「不得留白」直接矛盾；0 = chunk 没到就立刻显示「加载中」，宁可短暂占位也不给空白。
  delay: 0,
});

// issue #101 P2：用户可见文案走 i18n（preview.* / common.*）；错误 message 来自后端（原样展示）。
const { t } = useI18n();

const props = defineProps<{ cwd: string; path: string }>(); // path = 相对 tree 根（= cwd）的路径
const emit = defineEmits<{ (e: 'close'): void }>();

interface FilePreview {
  name: string;
  path: string;
  kind: 'image' | 'text';
  data: string;
}

const channel = computed(() => previewChannel(props.path));
const mediaKind = computed(() => streamMediaKind(props.path));
const dlUrl = computed(() => downloadUrl(props.cwd, props.path));

const loading = ref(true);
const error = ref('');
const preview = ref<FilePreview | null>(null);
// #795：native-office / native-zip 的降级位（子组件 emit failed 后置位，非空 ⇒ 只给提示+下载）。
const officeFail = ref<'' | 'too_large' | 'render_failed'>('');
/** 选哪个 office 子组件：按扩展名（xls/xlsx 共用 SheetJS 那个）。 */
const officeKind = computed(() => {
  const ext = extOf(props.path);
  return ext === 'docx' || ext === 'xlsx' || ext === 'xls' || ext === 'pptx' ? ext : '';
});
// #1030 A3：Markdown 预览/源码两态，默认 preview（零回归）；换文件时复位。
const mdSourceMode = ref(false);
// 换文件时清掉上一个文件的降级态与 Markdown 源码态（否则新文件一挂载就先显示旧状态）。
watch(() => [props.cwd, props.path], () => { officeFail.value = ''; mdSourceMode.value = false; });

// Markdown 分支（.md/.markdown）复用既有渲染器；CSV/TSV 走表格；其余文本走源码视图。
const isMarkdown = computed(() => isMarkdownName(preview.value?.name ?? ''));
const isDelimited = computed(() => isDelimitedName(preview.value?.name ?? ''));
const html = computed(() =>
  preview.value && isMarkdown.value ? renderMarkdown(preview.value.data) : '',
);

/** native-json 通道：#84 的原逻辑（成功进 preview，失败进 error + 下载出口）。 */
async function loadJson(): Promise<void> {
  try {
    preview.value = await api<FilePreview>(jsonPreviewUrl(props.cwd, props.path));
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

onMounted(async () => {
  // 焦点管理 + 背景滚动锁定：打开焦点进 dialog，关闭归还触发按钮（对齐 SessionPickerModal）。
  previousFocus = document.activeElement;
  previousOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';
  await nextTick();
  dialogEl.value?.focus();
  if (channel.value === 'native-json') await loadJson();
  else if (channel.value === 'native-office' || channel.value === 'native-zip') {
    // #795：字节由子组件自己加载（含 20MB 上限判定），这里**不发任何请求**，只收掉加载态。
    loading.value = false;
  }
  // native-stream / other 不发请求：媒体元素自加载；other 只给下载。
  loading.value = false;
});
onUnmounted(() => {
  document.body.style.overflow = previousOverflow;
  (previousFocus as HTMLElement | null)?.focus?.();
});

const dialogEl = useTemplateRef<HTMLElement>('dialogEl');
let previousFocus: Element | null = null;
let previousOverflow = '';

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.preventDefault();
    emit('close');
  }
}
</script>

<template>
  <!-- 遮罩 + dialog 同一固定容器：移动端全屏层、桌面居中 dialog（对齐 SessionPickerModal 布局） -->
  <div class="fixed inset-0 z-50" @keydown="onKeydown">
    <div class="absolute inset-0 bg-black/40" @click="emit('close')"></div>
    <div
      ref="dialogEl"
      role="dialog"
      aria-modal="true"
      :aria-label="t('preview.title', { path: props.path })"
      tabindex="-1"
      class="absolute inset-x-0 top-10 bottom-0 flex flex-col bg-white shadow-xl outline-none max-md:rounded-t-lg md:inset-auto md:left-1/2 md:top-1/2 md:w-[52rem] md:max-w-[92vw] md:h-[80vh] md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-lg"
    >
      <!-- 头：文件名 + 相对路径 + 下载 + 关闭 -->
      <div class="flex items-center gap-2 border-b border-black/10 px-3 py-2">
        <span class="shrink-0 text-sm">📄 {{ preview?.name ?? props.path.split('/').pop() }}</span>
        <span class="muted min-w-0 truncate text-xs" :title="props.path">{{ props.path }}</span>
        <!-- 右侧操作区整体靠右：`ml-auto` 必须挂在**容器**上。挂在切换按钮上会让非 Markdown
             预览（图片/PDF/office/zip/纯文本）的下载与关闭失去靠右推力（#1030 评审自查发现）。 -->
        <div class="ml-auto flex shrink-0 items-center gap-2">
          <button
            v-if="isMarkdown"
            type="button"
            :aria-pressed="mdSourceMode"
            :title="t('preview.modeSource')"
            class="shrink-0 rounded-md border border-black/15 px-2 py-1 text-sm hover:bg-black/5 aria-pressed:bg-black/10 aria-pressed:font-semibold"
            @click="mdSourceMode = !mdSourceMode"
          >{{ t('preview.modeSource') }}</button>
          <a
            :href="dlUrl"
            class="shrink-0 rounded-md px-2 py-1 text-sm hover:bg-black/5"
            :download="props.path.split('/').pop()"
          >{{ t('preview.download') }}</a>
          <button
            type="button"
            :aria-label="t('common.close')"
            class="shrink-0 rounded-md px-2 py-1 text-sm hover:bg-black/5"
            @click="emit('close')"
          >✕</button>
        </div>
      </div>

      <!-- 通道内容：加载中 / 失败（带下载）/ 四通道渲染 -->
      <div class="min-h-0 flex-1 overflow-auto px-3 py-2">
        <p v-if="loading" class="muted py-6 text-center text-sm">{{ t('common.loading') }}</p>
        <div v-else-if="error" class="py-6 text-center" role="alert">
          <p class="syserr text-sm">{{ error }}</p>
          <a :href="dlUrl" class="mt-3 inline-block rounded-md border border-black/15 px-3 py-1.5 text-sm hover:bg-black/5" :download="props.path.split('/').pop()">
            {{ t('preview.downloadInstead') }}
          </a>
        </div>
        <template v-else-if="channel === 'native-json' && preview">
          <img v-if="preview.kind === 'image'" :src="preview.data" :alt="preview.name" class="mx-auto max-h-full max-w-full">
          <!-- Markdown：渲染器输出走 v-html（先转义后格式化，无注入面），.md 类复用全局样式 -->
          <!-- #1030 A3：Markdown 默认 preview；切到源码态（mdSourceMode）则不走渲染器，落到下面 v-else 的 SourceCodeView -->
          <div v-else-if="isMarkdown && !mdSourceMode" v-mermaid class="md text-sm" v-html="html"></div>
          <!-- #1030 A2：CSV/TSV → 表格渲染（首行表头、超行 truncation、空表提示） -->
          <DelimitedTable v-else-if="isDelimited" :text="preview.data" :path="props.path" />
          <!-- #1030 A1：其余文本 → 逐行 + 行号 + 代码高亮 -->
          <SourceCodeView v-else :code="preview.data" :path="props.path" />
        </template>
        <!-- native-stream：浏览器原生渲染；src 后端 MIME 白名单兜底（html 一律 attachment，不在此渲染） -->
        <object v-else-if="channel === 'native-stream' && mediaKind === 'pdf'" type="application/pdf" :data="streamPreviewUrl(props.cwd, props.path)" class="h-full w-full">
          <p class="muted py-6 text-center text-sm">{{ t('preview.pdfUnsupported') }}</p>
        </object>
        <video v-else-if="channel === 'native-stream' && mediaKind === 'video'" controls class="mx-auto max-h-full max-w-full" :src="streamPreviewUrl(props.cwd, props.path)"></video>
        <audio v-else-if="channel === 'native-stream' && mediaKind === 'audio'" controls class="mx-auto mt-6 w-full" :src="streamPreviewUrl(props.cwd, props.path)"></audio>
        <!-- #795：前端渲染通道的降级面（子组件 emit failed ⇒ 统一提示 + 下载，复用 role=alert 那套） -->
        <p v-else-if="officeFail" role="alert" class="muted py-6 text-center text-sm">
          {{ officeFail === 'too_large'
            ? t('preview.officeTooLarge') : t('preview.officeRenderFailed') }}
          <a
            :href="dlUrl"
            class="ml-2 text-sky-600 underline"
            :download="props.path.split('/').pop()"
          >{{ t('preview.downloadInstead') }}</a>
        </p>
        <OfficeDocxPreview
          v-else-if="channel === 'native-office' && officeKind === 'docx'"
          :cwd="props.cwd" :path="props.path" @failed="(r) => { officeFail = r; }"
        />
        <OfficeSheetPreview
          v-else-if="channel === 'native-office' && (officeKind === 'xlsx' || officeKind === 'xls')"
          :cwd="props.cwd" :path="props.path" @failed="(r) => { officeFail = r; }"
        />
        <OfficePptxPreview
          v-else-if="channel === 'native-office'"
          :cwd="props.cwd" :path="props.path" @failed="(r) => { officeFail = r; }"
        />
        <ZipListing
          v-else-if="channel === 'native-zip'"
          :cwd="props.cwd" :path="props.path" @failed="(r) => { officeFail = r; }"
        />
        <!-- other：清单外不猜格式，唯一出口是下载 -->
        <div v-else class="py-6 text-center">
          <p class="muted text-sm">{{ t('preview.notPreviewable') }}</p>
          <a :href="dlUrl" class="mt-3 inline-block rounded-md border border-black/15 px-3 py-1.5 text-sm hover:bg-black/5" :download="props.path.split('/').pop()">
            {{ t('preview.download') }}
          </a>
        </div>
      </div>
    </div>
  </div>
</template>
