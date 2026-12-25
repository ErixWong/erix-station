<script setup lang="ts">
// 预览端口列表（#246 交付② 单 B）：工作台「预览端口」区块与管理台 FDE 详情共用同一块 UI。
// 无状态：数据与动作全在调用方（工作台侧栏用 usePreviewPorts 在进视图时拉；管理台在打开面板时拉），
// 本组件只画四态（加载中 / 空 / 失败带错误码 / 列表）+ 每行的「打开预览」「复制域名」。
//
// state 文案口径（§4.7a + 工单红线）：`active` 只代表**首次凭证放行过**，不代表容器里有应用在监听
// ⇒ 一律不写「健康 / 运行中」，未知取值原样透传（不猜语义）。
//
// issue #308：两种形态共用本组件（**状态/错误/空态口径只有一份**，防漂移）：
//   variant='table'（默认，管理台 FdePreviewPortsPane 与 #246 原形态）= 4 列表格；
//   variant='list'（工作台左侧栏紧凑形态）= 每行「端口 + 短状态标签 + 打开按钮」+ 第二行可截断
//   hostname（点击复制完整 url）。侧栏最窄档内容宽约 163px，表格装不下（工单 §3.1）⇒ 紧凑形态里
//   状态用短标签，**完整口径以 title/aria-label 可达**（不得只靠颜色传达），错误仍给「码 + 服务端原文」。
import { onScopeDispose, computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  asPreviewPortState,
  duplicateObservedGroups,
  formatStartedAgo,
  groupByProject,
  projectRootOf,
  retryAfterSeconds,
  unknownProjectItems,
  type PreviewApiError,
  type PreviewObserved,
  type PreviewPortItem,
} from '../lib/previewPorts';

const props = withDefaults(defineProps<{
  items: PreviewPortItem[];
  loading: boolean;
  loaded: boolean;
  error?: PreviewApiError | null;
  ticketBusyId?: string | null;
  ticketError?: PreviewApiError | null;
  popupBlockedUrl?: string | null;
  // #247 的「打开全部预览」与批量签票链已整体下线（观测层时代用户裁定：10 标签页盲开是探测时代的遗产）；
  // composable/后端批量端点保留，面板不再接收批量态 props。
  /** 'me' = 本人端口（GET /api/me/ports）；'fde' = 管理员代看某个 FDE。 */
  scope?: 'me' | 'fde';
  fdeName?: string | null;
  /**
   * 形态：'table' = 宽容器（管理台，默认）；'list' = 侧栏紧凑行（#308，约 163px 宽）。
   * 两种形态共用状态文案、错误文案、空态与拦截兜底——只是行内布局分叉。
   */
  variant?: 'table' | 'list';
  /**
   * 观测层 MVP：当前目录（工作台 store.applicationCwd，`~/projects/<name>` 形，与观测 cwd 同口径）。
   * 传了 ⇒ 本目录在用的端口排最前；不传（管理台代看）⇒ 只做「有观测优先」，组内维持后端 port ASC。
   */
  currentCwd?: string | null;
  /**
   * 双面板拆分（用户裁定）：侧栏不再按当前目录过滤，而是**按项目根分组**展示——
   * 面板①端口池（url 非空）、面板②进程监听（有观测）各自传子集；当前目录组排最前挂徒章，
   * 池内未用端口收进「空闲」组（仅池面板）。旧后端无观测 ⇒ 分组自动失效，退回平铺。
   */
  groupByProject?: boolean;
  /** 空态文案覆盖（进程面板需要自己的口径，不能拿「你还没有预览端口」凑数）。 */
  emptyLabel?: string | null;
}>(), {
  error: null,
  ticketBusyId: null,
  ticketError: null,
  popupBlockedUrl: null,
  scope: 'me',
  fdeName: null,
  variant: 'table',
  currentCwd: null,
  groupByProject: false,
  emptyLabel: null,
});

const emit = defineEmits<{
  (e: 'open', item: PreviewPortItem): void;
}>();

const { t } = useI18n();

const copiedId = ref<string | null>(null);
const copyError = ref('');
let copiedTimer: ReturnType<typeof setTimeout> | undefined;

/** 复制的是完整 `url`（含 scheme 与 dev 端口后缀），显示的是 hostname（§4.7a 两字段各自用途）。 */
async function copyUrl(item: PreviewPortItem) {
  if (!item.url) return; // 观测合成行无地址可复制（本不该渲染按钮，防御性兜底）
  try {
    await navigator.clipboard.writeText(item.url);
    copiedId.value = item.id;
    copyError.value = '';
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => { copiedId.value = null; }, 1500);
  } catch (err) {
    copiedId.value = null;
    copyError.value = t('previewPorts.copyFailed') + (err instanceof Error ? err.message : String(err));
  }
}

function stateLabel(state: string): string {
  const known = asPreviewPortState(state);
  return known ? t(`previewPorts.state.${known}`) : t('previewPorts.stateUnknown', { state });
}

/**
 * 紧凑形态的**短**标签（#308 §3.1）：长口径「已放行过（仅表示首次放行过）」单格就 168px > 163px，
 * 装不进侧栏 ⇒ 行内只放短标签，完整口径挂在同一个元素的 title/aria-label 上（不靠颜色传达）。
 */
function stateShortLabel(state: string): string {
  const known = asPreviewPortState(state);
  return known ? t(`previewPorts.stateShort.${known}`) : t('previewPorts.stateShortUnknown');
}

/** 错误条文案：错误码 + 服务端 message 原文（不许吞成「操作失败」）。 */
function loadErrorText(error: PreviewApiError): string {
  return t('previewPorts.loadFailed', { code: error.code, message: error.message });
}

/**
 * 签票错误文案（issue #256 交付②）：`Retry-After` 拿得到秒数就说「约 N 秒后可重试」，
 * 拿不到（缺头 / 不可解 / 非 429）退到不带秒数的既有文案——**绝不**显示 `undefined 秒` / `NaN`。
 */
function ticketErrorText(error: PreviewApiError): string {
  const seconds = retryAfterSeconds(error);
  return seconds === null
    ? t('previewPorts.ticketFailed', { code: error.code, message: error.message })
    : t('previewPorts.ticketFailedRetry', { code: error.code, message: error.message, seconds });
}

// ---------------------------------------------------------------------------
// 观测层 MVP（迁移 0022）：`observed` 只回答「此刻真有没有进程在听、在哪个目录/分支、起了多久」。
// ⚠ null ≠ 空闲（旧 agentd / 未跑 0022 的部署也是 null）⇒ 无观测的行**不加任何反向文案**。
// ---------------------------------------------------------------------------

function observedHere(item: PreviewPortItem): boolean {
  const dir = props.currentCwd?.replace(/\/+$/, '');
  const cwd = item.observed?.cwd;
  if (!dir || !cwd) return false;
  // 精确或子目录命中：agent 常在项目子目录里起服务（frontend/、apps/web/），
  // 只比全串会把「这个项目起的」误判成「与本目录无关」。
  return cwd === dir || cwd.startsWith(`${dir}/`);
}

/**
 * 旧后端（未跑 0022）的 DTO 里**没有** `observed` 键 ⇒ undefined；新后端恒有（可能为 null）。
 * 旧后端 ⇒ 分组自动失效（无观测可分），退回平铺全量。
 */
const observationsAvailable = computed(() => props.items.some((i) => 'observed' in i));

/** 当前目录的项目根（子目录/绝对形都归一到 `~/projects/<name>`；非项目目录为 null）。 */
const currentRoot = computed(() => projectRootOf(props.currentCwd ?? undefined));

interface DisplayGroup {
  /**
   * 分组类型（#468）：`root === null` 不再单独表达「空闲」——未知项目组同样没有项目根，
   * 只靠 root 分不开两者（文案与语义都不同），所以显式加 `kind`。
   * `flat` = 非分组模式/旧后端的单平铺组（不出 header）。
   */
  kind: 'project' | 'unknown' | 'spare' | 'flat';
  root: string | null;
  showHeader: boolean;
  isCurrent: boolean;
  items: PreviewPortItem[];
}

/**
 * 展示分组：分组模式（侧栏面板）⇒ 在用目录组按项目根分桶（当前项目排最前挂徒章）
 * → **未知项目组**（#468 D2：反推不出项目的观测单列，不丢）→ 池内未用（url 非空且无观测）收进尾部「空闲」组。
 * 非分组模式/旧后端 ⇒ 单平铺组（行为与改动前逐字相同）。
 */
const displayGroups = computed<DisplayGroup[]>(() => {
  const rank = (item: PreviewPortItem) => (observedHere(item) ? 0 : item.observed ? 1 : 2);
  const flat = [...props.items].sort((a, b) => rank(a) - rank(b) || a.port - b.port);
  if (props.variant !== 'list' || !props.groupByProject || !observationsAvailable.value) {
    return [{ kind: 'flat' as const, root: null, showHeader: false, isCurrent: false, items: flat }];
  }
  const observed = props.items.filter((i) => i.observed);
  const spare = props.items.filter((i) => !i.observed && i.url);
  const groups: DisplayGroup[] = groupByProject(observed).map((g) => ({
    kind: 'project' as const,
    root: g.root as string | null,
    showHeader: true,
    isCurrent: g.root === currentRoot.value,
    items: g.items,
  }));
  groups.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) || a.root!.localeCompare(b.root!));
  // #468 D2：未知项目单列一组（不丢、不只写进 tooltip）。排在所有已知项目组之后、空闲组之前：
  // 它同样是「真有进程在听」的事实，不许退到「空闲」那类地址语义后面。
  const unknown = unknownProjectItems(observed);
  if (unknown.length > 0) {
    groups.push({ kind: 'unknown', root: null, showHeader: true, isCurrent: false, items: unknown });
  }
  if (spare.length > 0) {
    groups.push({ kind: 'spare', root: null, showHeader: true, isCurrent: false, items: spare.sort((a, b) => a.port - b.port) });
  }
  return groups;
});

/** 分组头文案（三类组各一套口径；组名只从 kind 分叉，不再拿 `root === null` 当「空闲」的同义词）。 */
function groupHeaderLabel(group: DisplayGroup): string {
  if (group.kind === 'unknown') return t('previewPorts.unknownGroup', { count: group.items.length });
  if (group.kind === 'spare') return t('previewPorts.spareGroup', { count: group.items.length });
  return group.root === null ? '' : dirName(group.root);
}

/** 行内观测文案：紧凑形态分组头已给目录，行内不重复报 cwd，只报 cmd/分支/已运行。 */
function rowObservedText(item: PreviewPortItem): string {
  return observedText(item.observed!, props.variant === 'list' || observedHere(item));
}

/** 分组头显示名：取目录段（~/projects/shop → shop），完整根挂 title。 */
function dirName(root: string): string {
  return root.split('/').pop() ?? root;
}

/**
 * 同项目根 ≥2 个监听 = 「两个分支各占一口 / 子目录又开一口」的现场；顶部显性警告不让人靠猜。
 * duplicateObservedGroups 已按项目根归并（含池外合成口）。
 */
const duplicateGroups = computed(() => duplicateObservedGroups(props.items));

/**
 * 观测行的行内文案。三个不可让的点：
 *   - 紧凑形态的分组头已给了目录 ⇒ 行内不重复报 cwd，只报 cmd / 分支 / 已运行；
 *   - **无内容也要有内容**（#468 **D7**）：跨 uid 时 pid/cwd/cmd/branch 四个全 null，
 *     两支都必须兜到 `observedOpaque`（「进程细节不可读（跨用户）」）——空白行会被读成「面板坏了」；
 *   - `started_at` 可读时仍追加「已运行」（它本身就是信息）。
 */
function observedText(obs: PreviewObserved, hereContext = false): string {
  const parts: string[] = [];
  if (hereContext) {
    // 主区行（目录已定）：cmd 比 cwd 有信息量（vite 还是 uvicorn）；cwd 冗余就不重复报。
    if (obs.branch) parts.push(`@${obs.branch}`);
    if (obs.cmd) parts.push(obs.cmd);
    if (!parts.length) parts.push(obs.cwd ?? (obs.pid !== null ? `pid ${obs.pid}` : ''));
  } else {
    parts.push(obs.cwd ?? (obs.pid !== null ? `pid ${obs.pid}` : ''));
    if (obs.branch) parts.push(`@${obs.branch}`);
  }
  // 四个细节全不可读 ⇒ 上面两支只能交出空串：当场换成 D7 的口径，而不是让后面的 filter 默默吞掉整行。
  if (parts.every((p) => !p)) parts.push(t('previewPorts.observedOpaque'));
  const ago = obs.started_at ? formatStartedAgo(obs.started_at) : null;
  if (ago) parts.push(t('previewPorts.observedUptime', { ago }));
  return parts.filter(Boolean).join(' ');
}

/** title 里给全量细节（紧凑行会被 truncate 掉）。 */
function observedTitle(obs: PreviewObserved): string {
  const bits = [t('previewPorts.observedTitle')];
  if (obs.cwd) bits.push(obs.cwd);
  if (obs.branch) bits.push(`@${obs.branch}`);
  if (obs.cmd) bits.push(obs.cmd);
  if (obs.started_at) bits.push(new Date(obs.started_at).toLocaleString());
  return bits.join(' · ');
}

// 卸载时收掉复制回显的定时器（复制提示是纯本地态，组件都没了就没必要再改 ref）
onScopeDispose(() => clearTimeout(copiedTimer));
</script>

<template>
  <div data-test="preview-ports-panel-body" class="min-w-0">
    <!-- 操作按钮全部退场：重试被自动轮询取代（usePreviewPorts 30s + 回到前台即刷），
         「打开全部预览」随 #247 批量链下线（观测层时代 10 标签页盲开是探测时代的遗产）。 -->
    <h3 v-if="props.variant === 'table'" class="mb-1.5 text-sm font-semibold">{{ props.scope === 'fde' ? t('previewPorts.adminTitle', { fde: props.fdeName ?? '' }) : t('previewPorts.title') }}</h3>

    <!-- 加载中（首屏骨架；已有列表时刷新不抽掉列表，只在按钮上体现） -->
    <div v-if="props.loading && !props.loaded" data-test="preview-ports-loading" role="status">
      <p class="muted text-sm">{{ t('common.loading') }}</p>
      <div v-for="n in 3" :key="n" class="my-1 h-6 animate-pulse rounded bg-black/[0.07]"></div>
    </div>

    <!-- 失败：错误码 + 服务端原文 + 重试（admin 无 FDE 不算失败，那是空列表） -->
    <p v-if="props.error" data-test="preview-ports-error" class="syserr mb-1.5 flex flex-wrap items-center gap-2" role="alert">
      <span>{{ loadErrorText(props.error) }}</span>
    </p>

    <!-- 空态：本人（还没分段 / admin 自己没有 FDE）与他人（已下线）两种口径 -->
    <p
      v-if="!props.error && props.loaded && props.items.length === 0"
      data-test="preview-ports-empty"
      class="muted py-2 text-sm"
      role="status"
    >{{ props.emptyLabel ?? (props.scope === 'fde' ? t('previewPorts.emptyFde') : t('previewPorts.emptySelf')) }}</p>

    <template v-if="props.items.length > 0">
      <!-- 观测层 MVP：同一目录/仓库 ≥2 个监听（真机实证：两个分支的 dev server 各占一口）。
           不能阻止就显性呈现：哪个号上是哪个分支、起了多久，让人自己判断要点哪个。 -->
      <div
        v-if="duplicateGroups.length > 0"
        data-test="preview-observed-duplicates"
        class="mb-1.5 rounded-md border border-amber-500/60 bg-amber-50 px-2 py-1 text-[11px] leading-[1.5] text-amber-900"
        role="alert"
      >
        <p v-for="group in duplicateGroups" :key="group.cwd" data-test="preview-observed-duplicate-line">
          {{ t('previewPorts.duplicateWarn', { cwd: group.cwd, ports: group.ports.join(', ') }) }}
        </p>
      </div>
      <table v-if="props.variant === 'table'" data-test="preview-ports-table" class="w-full table-fixed text-left text-sm">
        <colgroup>
          <col class="w-[14%]">
          <col class="w-[52%]">
          <col class="w-[20%]">
          <col class="w-[14%]">
        </colgroup>
        <thead class="border-b border-black/10 text-xs text-black/55">
          <tr>
            <th scope="col" class="py-1 font-medium">{{ t('previewPorts.colPort') }}</th>
            <th scope="col" class="py-1 font-medium">{{ t('previewPorts.colHostname') }}</th>
            <th scope="col" class="py-1 font-medium">{{ t('previewPorts.colState') }}</th>
            <th scope="col" class="py-1 text-right font-medium">{{ t('previewPorts.colActions') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in displayGroups[0].items" :key="item.id" data-test="preview-port-row" class="border-b border-black/10 last:border-b-0">
            <td class="py-1.5 font-medium" data-test="preview-port-value">{{ item.port }}</td>
            <td class="truncate py-1.5">
              <button
                v-if="item.url"
                type="button"
                data-test="preview-port-hostname"
                class="w-full truncate rounded px-1 py-0.5 text-left hover:bg-black/5"
                :title="t('previewPorts.hostnameCopyTitle', { url: item.url })"
                @click="copyUrl(item)"
              >{{ item.hostname }}</button>
              <span v-else data-test="preview-port-unrouted" class="text-black/45">—</span>
              <p
                v-if="item.observed"
                data-test="preview-port-observed"
                class="truncate px-1 text-[11px] text-black/55"
                :title="observedTitle(item.observed)"
              >{{ rowObservedText(item) }}</p>
            </td>
            <td class="py-1.5">
              <span
                data-test="preview-port-state"
                class="rounded-full border px-2 py-0.5 text-xs"
                :class="item.state === 'active'
                  ? 'border-sky-500/40 bg-sky-50 text-sky-800'
                  : 'border-black/20 bg-black/5 text-black/60'"
              >{{ stateLabel(item.state) }}</span>
            </td>
            <td class="py-1.5 text-right">
              <button
                v-if="item.url"
                type="button"
                data-test="preview-port-open"
                class="rounded-md bg-brand px-2 py-0.5 text-xs text-white hover:bg-brand-hover disabled:opacity-50"
                :disabled="props.ticketBusyId !== null"
                @click="emit('open', item)"
              >{{ props.ticketBusyId === item.id ? t('previewPorts.signing') : t('previewPorts.openAction') }}</button>
            </td>
          </tr>
        </tbody>
      </table>

      <!-- 紧凑形态（#308，左侧栏约 163px 宽）：一行 = 端口 + 短状态（完整口径在 title/aria-label）+ 打开按钮；
           第二行 = 可截断 hostname（点击复制**完整 url**，title 里也是完整 url）。
           宽度纪律：每一层都带 min-w-0，hostname 是 block w-full truncate ⇒ 再长的域名也不会横向撑破面板。 -->
      <ul v-else data-test="preview-ports-list" class="min-w-0">
        <template v-for="group in displayGroups" :key="`${group.kind}:${group.root ?? ''}`">
        <li
          v-if="group.showHeader"
          data-test="preview-port-group-header"
          class="flex min-w-0 items-center gap-1 pb-0.5 pt-2 text-[10px] font-semibold tracking-[0.04em] text-black/55 first:pt-0"
        >
          <!-- #468 D2：未知项目组额外挂一个自己的钩子（文案里同时点名「未知项目」与数量） -->
          <span
            class="min-w-0 truncate"
            :data-test="group.kind === 'unknown' ? 'preview-port-group-unknown' : undefined"
            :title="group.root ?? undefined"
          >{{ groupHeaderLabel(group) }}</span>
          <span
            v-if="group.isCurrent"
            data-test="preview-port-group-current"
            class="shrink-0 rounded-full border border-emerald-600/40 bg-emerald-50 px-1 text-emerald-800"
          >{{ t('previewPorts.currentBadge') }}</span>
        </li>
        <li
          v-for="item in group.items"
          :key="item.id"
          data-test="preview-port-row"
          class="min-w-0 border-b border-black/10 py-1.5 last:border-b-0"
        >
          <div class="flex min-w-0 items-center gap-1.5">
            <span data-test="preview-port-value" class="shrink-0 text-[11px] font-medium leading-[1.4]">{{ item.port }}</span>
            <!-- #468：未知项目组里的行挂一个黄色叹号 —— 一句话告诉人「这个进程不是你这个项目的」，
                 但不另占一行、不重复组头那句话（title/aria-label 给完整口径）。 -->
            <span
              v-if="group.kind === 'unknown'"
              data-test="preview-port-unknown-mark"
              class="shrink-0 text-[11px] font-bold leading-none text-amber-600"
              :title="t('previewPorts.unknownMarkTitle')"
              :aria-label="t('previewPorts.unknownMarkTitle')"
            >!</span>
            <span
              v-if="item.url"
              data-test="preview-port-state"
              class="min-w-0 shrink truncate rounded-full border px-1.5 py-[1px] text-[10px] leading-[1.4]"
              :class="item.state === 'active'
                ? 'border-sky-500/40 bg-sky-50 text-sky-800'
                : 'border-black/20 bg-black/5 text-black/60'"
              :title="stateLabel(item.state)"
              :aria-label="stateLabel(item.state)"
            >{{ stateShortLabel(item.state) }}</span>
            <button
              v-if="item.url"
              type="button"
              data-test="preview-port-open"
              class="ml-auto flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] border border-black/15 bg-white text-black/60 hover:bg-black/10 disabled:opacity-50"
              :disabled="props.ticketBusyId !== null"
              :title="props.ticketBusyId === item.id ? t('previewPorts.signing') : t('previewPorts.openAction')"
              :aria-label="props.ticketBusyId === item.id ? t('previewPorts.signing') : t('previewPorts.openAction')"
              @click="emit('open', item)"
            >
              <svg
                v-if="props.ticketBusyId === item.id"
                class="animate-spin"
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                aria-hidden="true"
              >
                <path d="M21 12a9 9 0 1 1-6.219-8.56" />
              </svg>
              <svg
                v-else
                width="12"
                height="12"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
              >
                <path d="M15 3h6v6" />
                <path d="M10 14 21 3" />
                <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
              </svg>
            </button>
          </div>
          <button
            v-if="item.url"
            type="button"
            data-test="preview-port-hostname"
            class="mt-0.5 block w-full min-w-0 truncate rounded px-0.5 py-0.5 text-left text-[11px] leading-[1.4] text-black/70 hover:bg-black/5"
            :title="t('previewPorts.hostnameCopyTitle', { url: item.url })"
            @click="copyUrl(item)"
          >{{ item.hostname }}</button>
          <p
            v-else
            data-test="preview-port-unrouted"
            class="mt-0.5 text-[10px] leading-[1.4] text-black/50"
          >{{ t('previewPorts.unroutedNote') }}</p>
          <!-- 观测注解（有则显，无观测不加任何反向文案——null ≠ 空闲）；目录由分组头承担，行内不重复。 -->
          <p
            v-if="item.observed"
            data-test="preview-port-observed"
            class="mt-0.5 flex min-w-0 items-center gap-1 text-[10px] leading-[1.4] text-black/55"
            :title="observedTitle(item.observed)"
          >
            <span class="min-w-0 truncate">{{ rowObservedText(item) }}</span>
          </p>
        </li>
        </template>
      </ul>

      <!-- 无折叠区（用户实证裁定）：工作台列表 = 当前目录在用的端口，其余（含原 10 端口全量）
           都是干扰项，不显示也不提供展开入口。旧后端无观测时不过滤（filterToDir=false），全量照常。 -->

      <!-- 放行语义注释只给管理台（table）：工作台列表只画「当前目录真有进程在听」的端口，
           监听事实已由观测注解回答，向业务用户解释 allocated/active 是噪音（用户裁定）。 -->
      <p v-if="props.variant === 'table'" class="muted mt-1 text-xs">{{ t('previewPorts.stateHint') }}</p>
      <p v-if="copyError" data-test="preview-port-copy-error" class="syserr mt-1 text-xs" role="alert">{{ copyError }}</p>
      <p v-else-if="copiedId" data-test="preview-port-copied" class="mt-1 text-xs text-green-700" role="status">
        {{ t('previewPorts.copiedUrl') }}
      </p>
    </template>

    <!-- 签票失败（429 rate_limited / 404 等）：错误码 + 服务端原文 -->
    <p
      v-if="props.ticketError"
      data-test="preview-ticket-error"
      class="syserr mt-1.5 text-sm"
      role="alert"
    >{{ ticketErrorText(props.ticketError) }}</p>

    <!-- 弹窗被拦截：给同一条带票地址的兜底链接（ticket 仍然只在这条链接里，不进当前页 URL） -->
    <p
      v-if="props.popupBlockedUrl"
      data-test="preview-popup-blocked"
      class="mt-1.5 rounded-md border border-amber-500/60 bg-amber-50 px-2 py-1 text-xs text-amber-900"
      role="status"
    >
      {{ t('previewPorts.popupBlocked') }}
      <a
        class="underline"
        :href="props.popupBlockedUrl"
        target="_blank"
        rel="noopener"
        data-test="preview-popup-fallback-link"
      >{{ t('previewPorts.popupBlockedLink') }}</a>
    </p>
  </div>
</template>
