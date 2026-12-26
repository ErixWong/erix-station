<script setup lang="ts">
// 子 run（delegation）**活动面板**（issue #592 交付 2 的展开态；设计 §4.3）。
//
// 落点：`RunStatusBar` **下方**、`QueuedInputsBar` **上方**（`WorkbenchView` 的读序
// 「现在在跑什么 → 还排队说什么 → 输入框」正好容得下这一段）。收起态那颗徽标在状态条里
// （`DelegateActivityBadge.vue`），两边读写 store 里的同一个 `delegatePanelOpen`。
//
// 三处口径不许在这里重写：
//   * 分级/颜色：`delegateBadgeKind` + `DELEGATE_BADGE_CLASS`（`lib/delegate.ts` 唯一入口）；
//   * 短码：`shortRunId`；状态文案：`delegateStateKey` → i18n `delegate.state.*`（已存在，复用）；
//   * 时长：`formatDuration`（`lib/toolSummary.ts`）+ store 的 1s 时钟（`createdAt` + 客户端时钟，
//     §2 的结论：名册没有 `deadlineAt` ⇒ 画不了预算进度条，只能画「已跑多久」）。
//
// **「最近动作」这一格本单不渲染**：字段（`activity`）是阶段 1（#593/W2）才有的东西，
// 现在后端压根不给 ⇒ 留一个空位比留一句假话好（设计 §4.3 行内容与「不许拿假数据填空白」的仓规）。
//
// 失败面：只有**一行灰字**（`delegate.activity.unreadable`），**不许**渲染 ⚠ 告警底色——
// 子 run 是加分项，读不到不该把父界面打成故障态（设计 §4.2 末段）。
import { computed, onMounted, onUnmounted, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useWorkbenchStore } from '../stores/workbench';
import {
  DELEGATE_BADGE_CLASS,
  DELEGATE_LIVE_STATES,
  delegateBadgeKind,
  delegateStateKey,
  shortRunId,
} from '../lib/delegate';
import { formatDuration } from '../lib/toolSummary';
import Pagination from './Pagination.vue';
import type { DelegateActivityItem } from '../composables/useDelegateActivity';

const store = useWorkbenchStore();
const { t } = useI18n();

const rows = computed(() => store.delegateRows);
const unavailable = computed(() => store.delegateRowsUnavailable);
/** 名册分页（#1213 切片 4）：一页装得下时整条页码条不出（不占空白）。 */
const pagination = computed(() => store.delegatePagination);
const paged = computed(() => pagination.value.total_pages > 1);
/** 翻页请求在途 ⇒ 页码条禁用（独立评审 MINOR③：连点不发重复请求，翻页有反馈）。 */
const paginationLoading = computed(() => store.delegateLoading);
/** 挂不挂：徽标点开了且有内容，或者已经降级成「暂不可读」那一行（那时徽标可能已经没了）。
 * ⚠ issue #1302 E1：这里**不**拿 `activeRunId` 当条件——「父空闲、子还在跑」恰好就是 `activeRunId`
 * 已被 `run_end` 置空的那个时刻，拿它当条件会把停子入口在唯一需要它的状态下抽掉。 */
const visible = computed(() => store.delegatePanelOpen
  && (rows.value.length > 0 || unavailable.value || staleCount.value > 0));

/**
 * 没有值得盯的子了就自己收起来：徽标在「没活态也没孤儿」时整段不出，面板要是继续挂着就成了
 * 「关不掉的孤儿」（它的唯一开关就是那颗徽标）。终态子 run 的归属是工具卡，不是这里。
 *
 * ⚠ 分页（独立评审 MAJOR ①）：`liveCount` 现在是**全名册**聚合（服务端 `live_count`，旧后端才回退
 * 到当前页）⇒ 当前页全是终态、活态子在第 2 页时**不**收起，否则用户永远翻不到那一页。
 *
 * ⚠ issue #1302 F1（评审 cp-2612262331）：收起判据必须算上 `staleCount`。父 run 终态时服务端
 * `live_count` 就是 0（那些行是「状态未知」而不是「在跑」），只看它就会在唯一需要停子的时刻
 * 把面板收起。口径：**没有任何值得盯的行（活态 0 且 孤儿 0）才收**。
 */
const liveCount = computed(() => store.delegateLiveCount);
const staleCount = computed(() => store.delegateStaleCount);
/** 还有什么值得盯：在跑的 + 停在跑里的孤儿（两者都得看得见、能停）。 */
const worthWatching = computed(() => liveCount.value + staleCount.value);
watch(worthWatching, (n) => {
  if (n === 0) store.collapseDelegatePanel();
});
/** 读不到且一行都没有 ⇒ 标题也说「子任务 ?」（与徽标同一说法，不拿 0 冒充「没有」）。 */
const unknown = computed(() => store.delegateDegraded && rows.value.length === 0);
/** 标题：有活态报活态；一个活态也没有但还有孤儿 ⇒ 说「N 个状态未知」（不报「子任务 0」那种谎）。 */
const panelTitle = computed(() => {
  if (unknown.value) return t('delegate.activity.titleUnknown');
  if (liveCount.value === 0 && staleCount.value > 0) {
    return t('delegate.activity.panelTitleStale', { count: staleCount.value });
  }
  return t('delegate.activity.panelTitle', { count: liveCount.value });
});

function dotClass(item: DelegateActivityItem): string {
  // `stale`（父 run 已终态而名册还写着活态）⇒ **中性灰**（取 `DELEGATE_BADGE_CLASS.unknown`，
  // 颜色仍只有一个来源）：它不是「在跑」也不是「失败」，而是「不知道」（D9 的 ⚪ 不得显绿）。
  if (item.activity.stale === true) return DELEGATE_BADGE_CLASS.unknown;
  return DELEGATE_BADGE_CLASS[delegateBadgeKind(item.state, item.termination)];
}

function badgeKind(item: DelegateActivityItem) {
  if (item.activity.stale === true) return 'unknown' as const;
  return delegateBadgeKind(item.state, item.termination);
}

function stateText(item: DelegateActivityItem): string {
  // 状态未知时不拿名册那个旧 `running` 继续报「运行中」（那是谎报）：说「状态未知」。
  if (item.activity.stale === true) return t(`delegate.state.${delegateStateKey('')}`);
  return t(`delegate.state.${delegateStateKey(item.state)}`);
}

/**
 * 「最近动作」那一格的文本（#593 的 `activity`，设计 §4.3 行内容）。**两种情整格不渲染**：
 * `kind:'none'`（终态子只有这个）与**该 kind 依赖的字段缺席**（比如 `kind:'tool'` 但 `tool` 没给）
 * ——宁可不出这一格，也不出一个空框或一句「未知」（仓规：不拿假数据填空白）。
 */
function activityText(item: DelegateActivityItem): string | null {
  const activity = item.activity;
  if (activity.kind === 'tool') {
    const tool = activity.tool ?? '';
    if (tool === '') return null;
    const args = activity.args ?? '';
    return args === '' ? `🔧 ${tool}` : `🔧 ${tool} · ${args}`;
  }
  if (activity.kind === 'text') return activity.text ? `💬 ${activity.text}` : null;
  if (activity.kind === 'tool_result') return activity.text ? `✓ ${activity.text}` : null;
  return null;
}

/** 「已跑 42s」；`createdAt` 缺席 ⇒ 整段不出（不写 0s 假时长）。 */
function elapsedText(item: DelegateActivityItem): string {
  const ms = store.delegateElapsedMs(item);
  const dur = formatDuration(ms ?? NaN);
  return dur === '' ? '' : t('delegate.activity.elapsed', { dur });
}

/** 「查看」⇒ 打开**共享的**只读抽屉（挂载点只有 StreamPanel 那一处；这里只写状态）。 */
function openViewer(item: DelegateActivityItem): void {
  store.openDelegateViewer({
    // F3（评审 cp-2612262331）：父 run id 取**名册当前在用的那一个**（含父空闲时保留的那个），
    // 不能取 `store.es.activeRunId`——它在 `run_end` 后就是空串，而抽屉的 transcript 端点要求合法的
    // 父 run id（`delegation.js` 的 `resolveScope`）⇒ 传空串就坏在「父空闲时查看」这个入口上。
    parentRunId: store.delegateRosterParentRunId
      || (typeof store.es.activeRunId === 'string' ? store.es.activeRunId : ''),
    childRunId: item.childRunId,
    label: 'delegate',
    termination: item.termination === '' ? undefined : item.termination,
  });
}

function collapse(): void {
  store.collapseDelegatePanel();
}

// ---------------------------------------------------------------------------
// issue #1302 D1：「父空闲时停子」——本面板是它在界面上的**唯一入口**。
// 为什么不是父页顶上那个停止按钮：那个按钮在 `activeRunId` 为空时直接 return，而「父已终态、
// 子还在跑」恰好就是 `activeRunId` 为空的情形。活态尺规用 `lib/delegate.ts#DELEGATE_LIVE_STATES`
//（= `portal/shared/delegate-states.js`）单一真源，不在本文件另造一份。
// ---------------------------------------------------------------------------

/**
 * 可以看见「停止」那一颗的状态：活态（`queued` / `running`，尺规仍是 `DELEGATE_LIVE_STATES`）
 * 再加上**已在收尾**的 `cancelling`——它按共享词汇表不属活态（轮询要停），但界面上仍要让
 * 用户看见「停止已经在了」，而不是把按钮抽掉（抽掉就成了「停不了」）。
 */
const STOP_VISIBLE_STATES: ReadonlySet<string> = new Set([...DELEGATE_LIVE_STATES, 'cancelling']);

/** 这一行是不是活态子（queued / running）。终态子不给「停止」（它已经结束了）。 */
function isLive(item: DelegateActivityItem): boolean {
  return STOP_VISIBLE_STATES.has(item.state);
}

/** 本行自己的那一发停止请求在途（E4：逐子守卫 ⇒ 只有那一行显示「停止中…」）。 */
function isStopping(item: DelegateActivityItem): boolean {
  return store.stoppingDelegateChild.includes(item.childRunId);
}

/**
 * 「为什么不能停」的那句话（E4/F4：禁用态必须把原因说在面上——禁用了就点不到，只靠
 * `workbench.stopDelegateChild` 里的 alert 永远不可达）。优先级先说本行自己的事实：
 * 本行在途 > 无子会话 > 已在收尾 > 全局单飞（另一行在停）。空串 = 没有要解释的（可以停）。
 */
function stopReason(item: DelegateActivityItem): string {
  if (isStopping(item)) return t('delegate.activity.stopping');
  if (item.childSessionId === '') return t('delegate.activity.stopUnavailable');
  if (item.state === 'cancelling') return t('delegate.activity.stopPending');
  // F4：上一版漏了这一格 ⇒ 另一行在途时本行按钮仍写着「停止」、title 空（按不动但不知为何）。
  if (store.delegateStopInFlight) return t('delegate.activity.stopBusyOther');
  return '';
}

/** 按钮文案：能停 ⇒「停止」；不能停 ⇒ 把原因当文案（禁用态下 tooltip 未必悬得到）。 */
function stopText(item: DelegateActivityItem): string {
  const reason = stopReason(item);
  return reason === '' ? t('delegate.activity.stop') : reason;
}

/**
 * 禁用条件（E4）：本行在途、**任意一发在途**（全局单飞时其它行也不得静默返 false）、
 * 已在 `cancelling`（再点只是重复请求），或这个子**没有子会话 id**（旧数据）。
 * 后者仍**渲染**按钮而不是静默不给：活态子就该看得见「停不了」，而不是「根本没有这个按钮」。
 */
function stopDisabled(item: DelegateActivityItem): boolean {
  return isStopping(item)
    || store.delegateStopInFlight
    || item.state === 'cancelling'
    || item.childSessionId === '';
}

function stopItem(item: DelegateActivityItem): void {
  void store.stopDelegateChild(item);
}

// Esc 收起（照站内弹层的键盘出口口径，#1043 前还有宏 chip/抽屉同一约定）。⚠ 子 run 抽屉也听 Esc ⇒ 它开着时**让位**给它，
// 一次 Esc 只该关掉最上层那一样。
function onKeydown(e: KeyboardEvent): void {
  if (e.key !== 'Escape' || !visible.value) return;
  if (store.delegateViewer !== null) return;
  collapse();
}

onMounted(() => {
  if (typeof document !== 'undefined') document.addEventListener('keydown', onKeydown);
});
onUnmounted(() => {
  if (typeof document !== 'undefined') document.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <section
    v-if="visible"
    data-testid="delegate-activity-panel"
    class="delegate-activity-bar border-t border-black/10 bg-black/[0.02] px-3 py-1 text-xs dark:border-white/10 dark:bg-white/[0.03]"
    :aria-label="panelTitle"
  >
    <header class="flex items-center gap-2">
      <span aria-hidden="true">🤖</span>
      <span class="min-w-0 flex-1 truncate font-medium">{{ panelTitle }}</span>
      <span class="hidden shrink-0 text-black/40 sm:inline dark:text-white/40">{{ t('delegate.activity.hint') }}</span>
      <button
        type="button"
        data-testid="delegate-activity-collapse"
        class="shrink-0 rounded px-1.5 py-0.5 text-brand hover:bg-black/5 dark:hover:bg-white/10"
        :aria-expanded="'true'"
        :aria-label="t('delegate.activity.toggle', { count: liveCount })"
        @click="collapse()"
      >{{ t('delegate.activity.collapse') }}</button>
    </header>

    <p
      v-if="unavailable"
      data-testid="delegate-activity-unavailable"
      class="mt-0.5 text-black/40 dark:text-white/40"
    >{{ t('delegate.activity.unreadable') }}</p>

    <ul v-if="rows.length" class="mt-0.5 space-y-0.5">
      <li
        v-for="item in rows"
        :key="item.childRunId"
        class="delegate-activity-row flex min-w-0 items-center gap-2"
        :data-child-run-id="item.childRunId"
      >
        <!-- 状态点：颜色唯一来源 DELEGATE_BADGE_CLASS[delegateBadgeKind(...)]；形状（●）+ data 属性
             与颜色三路共存，不靠颜色单独承载语义（同抽屉徽标的口径）。 -->
        <span
          class="delegate-activity-dot shrink-0"
          :class="dotClass(item)"
          :data-badge-kind="badgeKind(item)"
          aria-hidden="true"
        >●</span>
        <span class="shrink-0 font-mono">{{ shortRunId(item.childRunId) || item.childRunId }}</span>
        <span class="shrink-0 text-black/50 dark:text-white/50">{{ stateText(item) }}</span>
        <span v-if="elapsedText(item)" class="shrink-0 text-black/50 dark:text-white/50">{{ elapsedText(item) }}</span>
        <!-- 「最近动作」那一格（#593 的 `activity`）：kind 决定图标（🔧 工具 / 💬 正文 / ✓ 结果）；
             `none` 或字段缺席 ⇒ **整格不渲染**（占位元素仍然撑住右侧布局，但不写任何文字）。 -->
        <span
          v-if="activityText(item) !== null"
          class="delegate-activity-action min-w-0 flex-1 truncate font-mono text-black/60 dark:text-white/60"
          :title="activityText(item) ?? undefined"
        >{{ activityText(item) }}</span>
        <span v-else class="min-w-0 flex-1"></span>
        <!-- 状态未知（父 run 已结束而名册还写着活态）：小字说明，**不是**告警（中性灰，无 ⚠）。 -->
        <span
          v-if="item.activity.stale === true"
          data-testid="delegate-activity-stale"
          class="delegate-activity-stale shrink-0 text-black/50 dark:text-white/50"
        >{{ t('delegate.activity.staleParentEnded') }}</span>
        <!-- issue #1302 D1：「停子」入口。只对**活态**子渲染（终态子没什么可停）；
             `cancelling` / 在途 / 旧子无会话 id ⇒ 禁用并在文案里说清为什么（不默默灰色）。 -->
        <button
          v-if="isLive(item)"
          type="button"
          data-testid="delegate-activity-stop"
          class="delegate-activity-stop shrink-0 rounded px-1.5 py-0.5 text-black/60 hover:bg-black/5 dark:text-white/60 dark:hover:bg-white/10 disabled:text-black/35 dark:disabled:text-white/35"
          :disabled="stopDisabled(item)"
          :title="stopReason(item)"
          :aria-label="stopReason(item) === ''
            ? t('delegate.activity.stopAria', { id: shortRunId(item.childRunId) || item.childRunId })
            : t('delegate.activity.stopAriaBlocked', {
              id: shortRunId(item.childRunId) || item.childRunId,
              reason: stopReason(item),
            })"
          @click="stopItem(item)"
        >{{ stopText(item) }}</button>
        <button
          type="button"
          class="delegate-activity-view shrink-0 rounded px-1.5 py-0.5 text-brand hover:bg-black/5 dark:hover:bg-white/10"
          :aria-label="t('delegate.activity.viewAria', { id: shortRunId(item.childRunId) || item.childRunId })"
          @click="openViewer(item)"
        >{{ t('delegate.activity.view') }}</button>
      </li>
    </ul>
    <!-- 页码条：只有多页时才渲染（一页装得下就不给一条无用的翻页条）。轮询只刷当前页。 -->
    <Pagination
      v-if="paged"
      data-test="delegate-activity-pagination"
      :page="pagination.page"
      :page_size="pagination.page_size"
      :total="pagination.total"
      :total_pages="pagination.total_pages"
      :loading="paginationLoading"
      @update:page="store.delegateSetPage"
      @update:pageSize="store.delegateSetPageSize"
    />
  </section>
</template>
