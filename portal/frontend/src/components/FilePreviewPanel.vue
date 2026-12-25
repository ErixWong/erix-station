<script setup lang="ts">
// 文件预览面板（issue #84 P6 第一版；#366 P0/P1/P2 扩通道；#1041 由居中 modal 改成右侧面板）：
// 目录树文件节点点击 → 本面板。**形态两档**（断点取 lg=1024px，不是 md=768px）：
//   桌面 ≥1024px —— <main> 内消息 <section> 的**兄弟**（inline 面板）：宽度默认 lg:w-[var(--preview-w,42rem)]
//                  （**可被压缩**，42rem 是回退默认；#1246 起可由 WorkbenchView 拖拽把手经 CSS 变量 --preview-w 调整），
//                  配合消息区的 lg:min-w-[24rem] 保证消息流恒留 ≥24rem）、满高、左边框；消息流被
//                  **压缩**而不是被遮住，**无遮罩**、**不锁背景滚动**；
//   移动 <1024px —— 全屏 sheet（max-lg:fixed max-lg:inset-0 max-lg:z-50）+ 遮罩（点遮罩关闭）。
// **为什么用 lg 不用 md**（#1044 F1）：侧栏可拖到 480px（useSidebarWidth 的 SIDEBAR_MAX），
//   768–1023px 视口放不下「侧栏 480 + 消息 24rem + inline 面板」，硬开面板会横向溢出；
//   故 inline 面板从 ≥1024px 才开始，窄于此一律走全屏 sheet。
// **视口分档的语义**：宽屏（>=1024px）是**并列 region**——无 aria-modal、不锁背景滚动、Tab 不受约束
// （要能 Tab 到旁边的对话）；窄屏（<1024px）有全屏遮罩，语义就是**真模态**：role=dialog +
// aria-modal=true + 锁背景滚动（引用计数共享锁，见 useBodyScrollLock）+ Tab 在面板内循环。
// 档位由 useIsWide（matchMedia）告知；jsdom 无 matchMedia 实现 ⇒ 降级为宽屏（不做额外约束）。
// 断点与 useViewport 的 WIDE_QUERY（1024px）必须一致，改一处要改两处。
// 渲染通道（lib/previewRoute.ts 的纯函数按扩展名分流）：
//   native-json —— 文本/Markdown/图片：/api/file JSON 契约，逐字节沿用 #84 行为
//                  （Markdown 复用 lib/markdown.ts + mermaid；文本 <pre>；图片 base64 <img>）；
//   native-stream — PDF/音视频：浏览器原生 <object>/<video>/<audio>，src=/api/file?mode=stream；
//   native-office — docx/xlsx/xls/pptx：前端库直接渲染（#795），字节走 mode=stream，>20MB 降级；
//   native-zip —— zip：jszip 只列目录（不解压、不单项下载）；
//   other —— 清单外：不发任何请求，直接给下载。
// 失败态（413/415/502/网络）：错误 message 直显 + 「下载」按钮（P0：死路页的出口）。
// 交互：Esc 关闭、打开焦点移入面板容器、关闭归还触发按钮（对齐 SessionPickerModal 的**焦点**部分；
// 它的居中 dialog 布局与背景滚动锁定都不是本面板的语义——inline 面板不锁整页滚动）。
import { computed, defineAsyncComponent, defineComponent, h, nextTick, onMounted, onUnmounted, ref, shallowRef, useTemplateRef, watch, type Component } from 'vue';
import { useI18n } from 'vue-i18n';
import { api } from '../api';
import { renderMarkdown } from '../lib/markdown';
// 与 StreamPanel 同口径：.md 预览里的 ```mermaid 块也挂图（v-html 落定后 DOM 后处理）。
import { vMermaid } from '../directives/mermaid';
// #1044 F4：宽屏 = 并列 region（不锁滚动、无 aria-modal）；窄屏 = 模态 sheet（锁滚动 + 焦点约束）。
import { useIsWide } from '../composables/useViewport';
import { acquireBodyScrollLock } from '../composables/useBodyScrollLock';
import {
  downloadUrl, extOf, isDelimitedName, isMarkdownName, jsonPreviewUrl, previewChannel, streamMediaKind,
  streamPreviewUrl,
} from '../lib/previewRoute';
// #795：前端渲染通道（docx/xlsx/xls/pptx/zip）。四个组件各自经 useFileBytes 取字节，
// 失败/超限只 emit failed，提示与下载出口统一在本面板出（组件自己不做下载按钮）。
// #1269：这四个组件改**异步挂载**。它们只在点开对应文件时才需要，静态 import 会把
// pptx-preview / xlsx / jszip / docx-preview 全并进 WorkbenchView 首屏静态闭包（实测 gzip ≈555kB），
// 于是「从不预览 Office/ZIP」的用户也要在登录后先付这笔钱。口径同 #1030 A1 的 SourceCodeView：
// 落独立 chunk、只在真打开时拉。但异步挂载带出一个静态版没有的洞：chunk 下载失败时子组件
// **永不挂载**，父层监听的 @failed 根本不触发（父层降级只接子组件事件）⇒ 用户看到空白或永远等。
// 故不用裸 defineAsyncComponent，而包一层可观测三态的 loader：
//   loading → 复用 AsyncLoading（chunk 未到不留白，语义等价 delay:0：没到就立刻显示占位）；
//   error   → 可见失败出口（提示 + 重新加载 + 下载）：浏览器会按模块表缓存失败的 dynamic import，
//              同一 URL 原地再 import() 是假重试 ⇒ 出口用 location.reload()（真恢复：拿新 index.html + 新 chunk 名）；
//   ready   → 真组件，继续透传 cwd/path 与 @failed，父层降级口径逐字不变。
// 注意：jszip 是 docx/pptx/zip 的共享依赖，不是重复库，异步化只是把它从首屏闭包里挪出去。
function asyncOfficePreview(importer: () => Promise<unknown>) {
  return defineComponent({
    props: { cwd: { type: String, required: true }, path: { type: String, required: true } },
    emits: ['failed'],
    setup(props, { emit }) {
      const Inner = shallowRef<Component | null>(null);
      const state = ref<0 | 1 | 2>(0); // 0 loading / 1 ready / 2 error：三态都不留白
      let token = 0;
      function load() {
        const my = ++token;
        state.value = 0;
        importer()
          .then((mod) => {
            if (my !== token) return; // 换目标/卸载后旧请求作废（与 loadSeq 同口径）
            Inner.value = (mod as { default?: Component }).default ?? (mod as Component);
            state.value = 1;
          })
          .catch(() => { if (my === token) state.value = 2; });
      }
      onMounted(load);
      // 卸载后让在飞请求作废：token 递增 ⇒ 未决 import 回来时 my !== token，不再往已卸载实例的
      // ref 写（组件已消失，续一条状态变更既无意义、也可能触发对已销毁渲染效应的写入）。
      onUnmounted(() => { token += 1; });
      return () => {
        if (state.value === 1 && Inner.value) {
          return h(Inner.value, {
            cwd: props.cwd,
            path: props.path,
            // 子组件 failed 原样透传给父层（父层 officeFail 降级口径逐字不变）。
            onFailed: (reason: 'too_large' | 'render_failed') => emit('failed', reason),
          });
        }
        if (state.value === 2) {
          return h('div', { role: 'alert', 'data-testid': 'preview-chunk-error', class: 'py-6 text-center' }, [
            h('p', { class: 'syserr text-sm' }, t('preview.chunkLoadFailed')),
            h('button', {
              type: 'button',
              'data-testid': 'preview-chunk-reload',
              class: 'mt-3 mr-2 inline-block rounded-md border border-black/15 px-3 py-1.5 text-sm hover:bg-black/5',
              // 浏览器会按模块表缓存**失败的** dynamic import：同一 URL 再 import() 立刻返回同一个
              // rejected promise ⇒ 原地重试永远失败。真实成因多是「部署把旧 chunk 删了」⇒ reload
              // 拿到新 index.html + 新 chunk 名才是真恢复。
              onClick: () => location.reload(),
            }, t('preview.chunkLoadReload')),
            h('a', {
              href: downloadUrl(props.cwd, props.path),
              class: 'inline-block rounded-md border border-black/15 px-3 py-1.5 text-sm hover:bg-black/5',
              download: props.path.split('/').pop(),
            }, t('preview.downloadInstead')),
          ]);
        }
        return h('div', { 'data-testid': 'preview-async-loading' }, h(AsyncLoading));
      };
    },
  });
}
const OfficeDocxPreview = asyncOfficePreview(() => import('./OfficeDocxPreview.vue'));
const OfficeSheetPreview = asyncOfficePreview(() => import('./OfficeSheetPreview.vue'));
const OfficePptxPreview = asyncOfficePreview(() => import('./OfficePptxPreview.vue'));
const ZipListing = asyncOfficePreview(() => import('./ZipListing.vue'));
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
// #1044 F2：换目标必须**完整重载**。面板不再随目标卸载（v-if 只看 previewTarget 是否为真），
// 旧实现只在 onMounted 拉一次 ⇒ 点第二个文件会出现「标题变、内容还是上一个文件」。
// 顺带清掉上一个文件的降级态与 Markdown 源码态（否则新文件一挂载就先显示旧状态）。
watch(() => [props.cwd, props.path], () => {
  // #1044 终评 F1：换目标时**无条件**让在飞请求失效。
  // 只在 native-json 分支里 ++ 是不够的：JSON 预览切到非 JSON（PDF/音视频/office）时
  // 不会再调 loadJson，序号不变 ⇒ 旧响应回来仍被判「当前」，把标题写成上一个文件
  // （实测：切到 b.pdf 后头部仍显示 📄 a.txt）。
  loadSeq += 1;
  officeFail.value = '';
  mdSourceMode.value = false;
  preview.value = null;
  error.value = '';
  loading.value = true;
  if (channel.value === 'native-json') {
    const seq = loadSeq + 1; // loadJson 内部会再 ++，这里预判本次序号
    void loadJson().finally(() => { if (seq === loadSeq) loading.value = false; });
  } else {
    // native-office / native-zip：字节由子组件自己取，靠模板上的 :key 重挂；
    // native-stream / other：不发请求。
    loading.value = false;
  }
});

// Markdown 分支（.md/.markdown）复用既有渲染器；CSV/TSV 走表格；其余文本走源码视图。
const isMarkdown = computed(() => isMarkdownName(preview.value?.name ?? ''));
const isDelimited = computed(() => isDelimitedName(preview.value?.name ?? ''));
const html = computed(() =>
  preview.value && isMarkdown.value ? renderMarkdown(preview.value.data) : '',
);

/** 请求序号：#1044 复审反例——A 未返回时切到 B，B 先回、A 后回会把内容覆盖回 A。 */
let loadSeq = 0;

/** native-json 通道：#84 的原逻辑（成功进 preview，失败进 error + 下载出口）。 */
async function loadJson(): Promise<void> {
  const seq = ++loadSeq;
  try {
    const data = await api<FilePreview>(jsonPreviewUrl(props.cwd, props.path));
    if (seq !== loadSeq) return; // 过期响应：丢弃，不许覆盖当前文件
    preview.value = data;
  } catch (e) {
    if (seq !== loadSeq) return;
    error.value = e instanceof Error ? e.message : String(e);
  }
}

/** 宽屏（>=1024px）：与组件里 `lg:` 断点同源。jsdom 无 matchMedia 则恒 true（见 useViewport 头注）。 */
const isWide = useIsWide();

/**
 * #1044 F4：窄屏是**模态** sheet —— 锁背景滚动；宽屏是并列 region —— 不锁。
 * 锁必须走**引用计数**的共享锁（composables/useBodyScrollLock）：会话选择器会同时开，
 * 各自 save/restore 会在「面板先锁 → 视口变宽解锁 → Picker 关闭」这条路径上把 body 永久锁死
 * （复审反例）。计数锁只在**最后一个持有者**释放时还原最初的值。
 */
let releaseLock: (() => void) | null = null;
function syncScrollLock(lock: boolean) {
  if (lock && releaseLock === null) releaseLock = acquireBodyScrollLock();
  else if (!lock && releaseLock !== null) { releaseLock(); releaseLock = null; }
}
watch(isWide, (wide) => syncScrollLock(!wide), { immediate: true });

onMounted(async () => {
  // 焦点管理：打开焦点进面板，关闭归还触发按钮。
  // 滚动锁**只在窄屏**加（由 isWide 的 watch 统一管）：宽屏是并列面板，锁了就没法边看边聊。
  previousFocus = document.activeElement;
  await nextTick();
  panelEl.value?.focus();
  if (channel.value === 'native-json') {
    // #1044 三轮复审反例：这里的 loading 收尾也必须按序号判——A 还悬着时用户切到 B，
    // A 的迟到响应会被丢弃，但若末尾无条件 `loading = false`，B 还在加载时转圈就消失了。
    const mountSeq = loadSeq + 1; // loadJson 内部会再 ++，这里预判本次序号
    await loadJson();
    if (mountSeq === loadSeq) loading.value = false;
  } else {
    // native-office / native-zip：字节由子组件自己加载（含 20MB 上限判定），这里不发请求；
    // native-stream / other：媒体元素自加载 / 只给下载。这些通道不涉及请求序号，直接收掉加载态。
    loading.value = false;
  }
});
onUnmounted(() => {
  // 还原滚动锁（只在锁过时），并把焦点归还触发按钮。
  syncScrollLock(false);
  const prev = previousFocus as HTMLElement | null;
  if (!prev || !prev.isConnected) return;
  prev.focus?.();
  // #1044 四轮复审反例：窄屏切会话时侧栏被隐藏（`max-md:hidden`），触发按钮仍 isConnected
  // 但**浏览器会静默忽略**对 `display:none` 元素的 focus ⇒ 焦点掉到 <body>，键盘/读屏用户失去位置。
  // 判据用「focus 有没有真的落地」而不是算样式可见性（jsdom 没有布局，任何可见性判断都测不出来）。
  if (document.activeElement !== prev) {
    // 交给一个稳定可见的锚点：窄屏下顶栏第一颗按钮就是抽屉开关。
    document.querySelector<HTMLElement>('header button')?.focus?.();
  }
});

const panelEl = useTemplateRef<HTMLElement>('panelEl');
let previousFocus: Element | null = null;

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.preventDefault();
    emit('close');
    return;
  }
  // #1044 F4：窄屏是模态 sheet ⇒ Tab 必须在面板内循环，不许游走到被遮住的背景。
  // 宽屏是并列面板 ⇒ 不做约束（用户本来就该能 Tab 到旁边的对话）。
  if (isWide.value || e.key !== 'Tab') return;
  const root = panelEl.value;
  if (!root) return;
  const focusables = [...root.querySelectorAll<HTMLElement>(
    // 必须带原生媒体控件：窄屏预览视频/音频时 `video[controls]` / `audio[controls]` 也是可聚焦元素，
    // 漏了它们会把关闭按钮当成末位 ⇒ Tab 直接回绕，媒体控件永远 Tab 不到（复审反例）。
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), video[controls], audio[controls], [tabindex]:not([tabindex="-1"])',
  )];
  if (focusables.length === 0) { e.preventDefault(); root.focus(); return; }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (e.shiftKey && (active === first || active === root)) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
}
</script>

<template>
  <!-- 外层容器：桌面 = lg:contents（**自己不生成盒子**，让面板直接成为 <main> 的 flex item ⇒
       宽度类里的百分比对着 <main> 确实定宽度解析，不会对着内容宽度打自己）；移动 = 全屏固定层。
       遮罩只在 max-lg 下存在（桌面 lg:hidden）。 -->
  <!-- 宽度红线（两处配合，缺一不可）：面板 `lg:shrink`（可被压缩）+ 消息 section `lg:min-w-[24rem]`。
       面板宽度默认 42rem；#1246 起可由 WorkbenchView 的拖拽把手经 CSS 变量 --preview-w 调整（class 写作
       lg:w-[var(--preview-w,42rem)]，无变量时回退 42rem），仍配合消息区 lg:min-w-[24rem]。
       **不要**用 `max-w-[55%]` 或 `max-w-[calc(100%-24rem)]`：百分比对着的是整个 <main>（含可拖拽的侧栏），
       实测真 Chromium 900px 视口下消息流分别只剩 161px / 140px，等于把对话压死，与「边看边聊」相反。
       flex 语义下：消息区撞到 24rem 下限后，压缩全部由面板承担。 -->
  <div class="max-lg:fixed max-lg:inset-0 max-lg:z-50 lg:contents" @keydown="onKeydown">
    <div class="max-lg:absolute max-lg:inset-0 max-lg:bg-black/40 lg:hidden" @click="emit('close')"></div>
    <div
      id="file-preview-panel"
      ref="panelEl"
      :role="isWide ? 'region' : 'dialog'"
      :aria-modal="isWide ? undefined : 'true'"
      :aria-label="t('preview.title', { path: props.path })"
      tabindex="-1"
      class="flex flex-col bg-white shadow-xl outline-none max-lg:absolute max-lg:inset-x-0 max-lg:top-0 max-lg:bottom-0 max-lg:rounded-none lg:shrink lg:w-[var(--preview-w,42rem)] lg:h-full lg:min-w-0 lg:border-l lg:border-black/10 lg:shadow-none"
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
          :key="props.cwd + '\n' + props.path"
          v-else-if="channel === 'native-office' && officeKind === 'docx'"
          :cwd="props.cwd" :path="props.path" @failed="(r) => { officeFail = r; }"
        />
        <OfficeSheetPreview
          :key="props.cwd + '\n' + props.path"
          v-else-if="channel === 'native-office' && (officeKind === 'xlsx' || officeKind === 'xls')"
          :cwd="props.cwd" :path="props.path" @failed="(r) => { officeFail = r; }"
        />
        <OfficePptxPreview
          :key="props.cwd + '\n' + props.path"
          v-else-if="channel === 'native-office'"
          :cwd="props.cwd" :path="props.path" @failed="(r) => { officeFail = r; }"
        />
        <ZipListing
          :key="props.cwd + '\n' + props.path"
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
