<script setup lang="ts">
// 管理台 · 运维视图（issue #1244 切片 9，设计 `docs/design/application-shelf.md` §4.4 + §3.6；
// 路由 `admin/ops`，`meta.requiresRole:'admin'`）。**只读**（v1 没有任何写操作，事件处置除外）。
//
// 四块内容逐条对 §4.4（后端契约 `portal/src/ops-view.js` / `platform-events.js`，字段以代码为准）：
//   ① 平台健康 GET /api/admin/ops/health —— Gitea 可达性 / 库状态与大小 / 容器计数 / agentd 心跳 /
//      评审与预检队列 / 端口清扫执法事件；
//   ② 每 FDE 资源表 GET /api/admin/ops/fdes —— 磁盘 / 仓库 / 端口 claim / 容器 CPU/内存；
//   ③ 运维告警 GET /api/admin/ops/warnings —— 陈旧 projects_ro / offboarding 失败 / Gitea fail-closed
//      横幅 / 清扫告警 / 失败预检；
//   ④ 平台事件收件箱 GET /api/admin/events + POST …/{acknowledge,resolve,dismiss}。
//
// 三条渲染红线（与 `AdminSystemView` 同源）：
//   1. **缺值一律 `—`**，绝不 `?? 0`：探针没注入的 Gitea 是「不知道」，不是「不可达」更不是「可达」；
//      checklist_evaluations 恒 null（表未落地）⇒ 明说「未落地」，不编 0。
//   2. **平台库总大小只是平台指标**（§4.4 明文）：不做按应用的库大小排名，也没有任何排行榜区块。
//   3. 事件收件箱：处置后**一律重读列表**（屏上是库里的状态，不是「我以为处置好了」）；
//      resolve/dismiss 必填备注（后端同口径 400 兜底），acknowledge 可空。
import { onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import Pagination from '../components/Pagination.vue';
import { clampPageOf, type PaginationMeta } from '../lib/pagination';
import { formatBytes } from '../lib/uploadSettings';
import {
  dispositionEvent,
  dispositionRequiresNote,
  eventActionsFor,
  eventStatusIsTerminal,
  EVENT_SEVERITIES,
  EVENT_SOURCES,
  EVENT_STATUSES,
  fetchEvents,
  fetchOpsFdes,
  fetchOpsHealth,
  fetchOpsWarnings,
  type EventsFilters,
  type EventDisposition,
  type OpsFdesPage,
  type OpsHealth,
  type OpsWarnings,
  type OrphanWorkspaceRow,
  type PlatformEvent,
  type StaleCopyRow,
} from '../api/ops';

const PAGE_SIZE_DEFAULT = 10;
const DASH = '—';

const { t } = useI18n();
const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const countText = (value: number | null): string => (value === null ? DASH : String(value));
const bytesText = (value: number | null): string => (value === null ? DASH : formatBytes(value) ?? DASH);
const textOrNull = (value: string | null): string => value ?? DASH;

// ── ① 平台健康 ────────────────────────────────────────────────────────────────
const health = ref<OpsHealth | null>(null);
const healthLoading = ref(false);
const healthError = ref<string | null>(null);
let healthSeq = 0;

async function loadHealth(): Promise<void> {
  const seq = ++healthSeq;
  healthLoading.value = true;
  healthError.value = null;
  try {
    const next = await fetchOpsHealth();
    if (seq === healthSeq) health.value = next;
  } catch (e) {
    if (seq === healthSeq) healthError.value = errorText(e);
  } finally {
    if (seq === healthSeq) healthLoading.value = false;
  }
}

// ── ② 每 FDE 资源（页码式，§1.3）──────────────────────────────────────────────
const fdes = ref<OpsFdesPage | null>(null);
const fdesPage = ref(1);
const fdesPageSize = ref(PAGE_SIZE_DEFAULT);
const fdesLoading = ref(false);
const fdesError = ref<string | null>(null);
let fdesSeq = 0;

async function loadFdes(allowClamp = true): Promise<void> {
  const seq = ++fdesSeq;
  const wantPage = fdesPage.value;
  const wantSize = fdesPageSize.value;
  fdesLoading.value = true;
  fdesError.value = null;
  try {
    const next = await fetchOpsFdes(wantPage, wantSize);
    if (seq !== fdesSeq) return;
    fdes.value = next;
    const clampTo = clampPageOf(next.pagination);
    if (allowClamp && clampTo !== null) {
      fdesPage.value = clampTo;
      return loadFdes(false);
    }
  } catch (e) {
    if (seq === fdesSeq) fdesError.value = errorText(e);
  } finally {
    if (seq === fdesSeq) fdesLoading.value = false;
  }
}

function onFdesPageChange(next: number): void {
  if (next === fdesPage.value) return;
  fdesPage.value = next;
  void loadFdes();
}

function onFdesPageSizeChange(next: number): void {
  fdesPageSize.value = next;
  fdesPage.value = 1;
  void loadFdes();
}

// ── ③ 运维告警 ────────────────────────────────────────────────────────────────
const warnings = ref<OpsWarnings | null>(null);
const warningsLoading = ref(false);
const warningsError = ref<string | null>(null);
let warningsSeq = 0;

async function loadWarnings(): Promise<void> {
  const seq = ++warningsSeq;
  warningsLoading.value = true;
  warningsError.value = null;
  try {
    const next = await fetchOpsWarnings();
    if (seq === warningsSeq) warnings.value = next;
  } catch (e) {
    if (seq === warningsSeq) warningsError.value = errorText(e);
  } finally {
    if (seq === warningsSeq) warningsLoading.value = false;
  }
}

// ── ④ 平台事件收件箱 ──────────────────────────────────────────────────────────
const eventRows = ref<PlatformEvent[]>([]);
const eventPagination = ref<PaginationMeta>({
  page: 1, page_size: PAGE_SIZE_DEFAULT, total: 0, total_pages: 0,
});
const eventFilters = ref<EventsFilters>({ status: '', severity: '', source: '' });
const eventsPage = ref(1);
const eventsPageSize = ref(PAGE_SIZE_DEFAULT);
const eventsLoading = ref(false);
const eventsError = ref<string | null>(null);
const eventActionError = ref<string | null>(null);
const eventActionNote = ref<Record<string, string>>({});
/** 正在处置的 `${id}:${action}`：同一时刻只禁一组按钮，防连点双发。 */
const busyEventAction = ref<string | null>(null);
let eventsSeq = 0;

async function loadEvents(allowClamp = true): Promise<void> {
  const seq = ++eventsSeq;
  const wantPage = eventsPage.value;
  const wantSize = eventsPageSize.value;
  eventsLoading.value = true;
  eventsError.value = null;
  try {
    const next = await fetchEvents(eventFilters.value, wantPage, wantSize);
    if (seq !== eventsSeq) return;
    eventRows.value = next.items;
    eventPagination.value = next.pagination;
    const clampTo = clampPageOf(next.pagination);
    if (allowClamp && clampTo !== null) {
      eventsPage.value = clampTo;
      return loadEvents(false);
    }
  } catch (e) {
    if (seq === eventsSeq) eventsError.value = errorText(e);
  } finally {
    if (seq === eventsSeq) eventsLoading.value = false;
  }
}

function applyEventFilters(): void {
  eventsPage.value = 1;
  void loadEvents();
}

function onEventsPageChange(next: number): void {
  if (next === eventsPage.value) return;
  eventsPage.value = next;
  void loadEvents();
}

function onEventsPageSizeChange(next: number): void {
  eventsPageSize.value = next;
  eventsPage.value = 1;
  void loadEvents();
}

/**
 * 一次处置 = 一趟 POST + 一次列表重读（屏上永远是库里的状态）。
 * resolve/dismiss **前端先拦必填**（备注空白 ⇒ 不发请求，页面上点名「必须填写备注」）；
 * acknowledge 允许空备注（后端同口径：备注可空）。
 */
const noteBlockedFor = ref<string | null>(null);

async function runDisposition(event: PlatformEvent, action: EventDisposition): Promise<void> {
  const note = eventActionNote.value[event.id] ?? '';
  if (dispositionRequiresNote(action) && note.trim() === '') {
    noteBlockedFor.value = `${event.id}:${action}`;
    return;
  }
  noteBlockedFor.value = null;
  const key = `${event.id}:${action}`;
  if (busyEventAction.value !== null) return;
  busyEventAction.value = key;
  eventActionError.value = null;
  try {
    await dispositionEvent(event.id, action, note);
    delete eventActionNote.value[event.id];
    await loadEvents();
  } catch (e) {
    eventActionError.value = errorText(e);
  } finally {
    busyEventAction.value = null;
  }
}

// 四块各自独立加载/报错：一块取挂了其余三块照常渲染（最需要读数的时刻反而没读数 = AdminSystemView 的教训）。
function loadAll(): void {
  void loadHealth();
  void loadFdes();
  void loadWarnings();
  void loadEvents();
}

onMounted(loadAll);

/** Gitea 三态文案（null 是「探针没接/探针失败」，不是可达也不是不可达）。 */
function reachableText(reachable: boolean | null): string {
  if (reachable === true) return t('admin.ops.reachableYes');
  if (reachable === false) return t('admin.ops.reachableNo');
  return t('admin.ops.reachableUnknown');
}

/** 事件枚举的显示口径：已知值走 i18n，不认识的值**显示原文**（不猜语义、也不藏事件）。 */
function enumText(value: string | null, table: readonly string[], keyPrefix: string): string {
  if (value === null) return DASH;
  return table.includes(value) ? t(`${keyPrefix}.${value}` as never) : value;
}

function severityText(severity: string | null): string {
  return enumText(severity, EVENT_SEVERITIES, 'admin.ops.severity');
}
function statusText(status: string | null): string {
  return enumText(status, EVENT_STATUSES, 'admin.ops.status');
}
function sourceText(source: string | null): string {
  return enumText(source, EVENT_SOURCES, 'admin.ops.source');
}

function subjectText(event: PlatformEvent): string {
  if (event.subjectType === null && event.subjectId === null) return DASH;
  return [event.subjectType, event.subjectId].filter((part): part is string => part !== null).join(' / ');
}

/** 陈旧拷贝一行的文案：字符串行原样；对象行按字段拼（缺的字段不进文案，不编占位词）。
 *  拼接是机械的「读数罗列」不是语义改写，无需 i18n；键用归一化层算好的稳定 `key`。 */
function staleCopyText(row: StaleCopyRow): string {
  if (row.text !== null) return row.text;
  const parts = [row.fdeName, row.reportUserId, row.applicationId, row.reason]
    .filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join(' / ') : DASH;
}

function orphanWorkspaceText(row: OrphanWorkspaceRow): string {
  if (row.text !== null) return row.text;
  const parts = [row.fdeName, row.entry].filter((part): part is string => part !== null);
  if (row.ageMs !== null) parts.push(`${row.ageMs}ms`);
  return parts.length > 0 ? parts.join(' / ') : DASH;
}

const cpuText = (value: number | null): string => (value === null ? DASH : `${value}%`);
</script>

<template>
  <section data-test="admin-ops" class="grid gap-4">
    <header class="flex flex-wrap items-center gap-3">
      <div>
        <h2 class="text-lg font-medium">{{ t('admin.ops.title') }}</h2>
        <p class="mt-1 text-xs text-black/60">{{ t('admin.ops.intro') }}</p>
      </div>
      <button
        data-test="ops-reload"
        type="button"
        class="rounded-md border border-black/20 px-2.5 py-1 text-sm hover:bg-black/5"
        @click="loadAll()"
      >{{ t('admin.ops.reload') }}</button>
    </header>

    <!-- ① 平台健康 -->
    <section data-test="ops-health" class="grid gap-2 rounded-lg border border-black/10 p-3">
      <h3 class="text-sm font-medium">{{ t('admin.ops.healthTitle') }}</h3>
      <p v-if="healthLoading" data-test="ops-health-loading" class="text-sm text-black/50" role="status">{{ t('admin.ops.loading') }}</p>
      <p v-if="healthError" data-test="ops-health-error" class="syserr text-sm" role="alert">{{ healthError }}</p>
      <template v-if="health !== null">
        <div class="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-3">
          <div>
            <span class="text-xs text-black/55">{{ t('admin.ops.gitea') }}</span>
            <p data-test="ops-gitea-reachable" class="font-mono" :class="health.gitea.reachable === false ? 'text-red-700' : ''">
              {{ reachableText(health.gitea.reachable) }}
            </p>
            <p v-if="health.gitea.probeAvailable === false" data-test="ops-gitea-probe-missing" class="text-xs text-black/45">
              {{ t('admin.ops.giteaProbeMissing') }}
            </p>
            <p v-else-if="health.gitea.probeFailed === true" data-test="ops-gitea-probe-failed" class="text-xs text-black/45">
              {{ t('admin.ops.giteaProbeFailed') }}
            </p>
          </div>
          <div>
            <span class="text-xs text-black/55">{{ t('admin.ops.db') }}</span>
            <p data-test="ops-db-status" class="font-mono">{{ textOrNull(health.db.status) }}</p>
            <p class="text-xs text-black/55">
              {{ t('admin.ops.dbSize') }}：
              <span data-test="ops-db-size" class="font-mono">{{ bytesText(health.db.sizeBytes) }}</span>
            </p>
          </div>
          <div>
            <span class="text-xs text-black/55">{{ t('admin.ops.containers') }}</span>
            <p class="font-mono text-sm">
              <span data-test="ops-containers-running">{{ t('admin.ops.running', { count: countText(health.containers.running) }) }}</span>
              ·
              <span data-test="ops-containers-stopped">{{ t('admin.ops.stopped', { count: countText(health.containers.stopped) }) }}</span>
              ·
              <span data-test="ops-containers-unhealthy">{{ t('admin.ops.unhealthy', { count: countText(health.containers.unhealthy) }) }}</span>
            </p>
            <p v-if="health.containers.unhealthy === null" data-test="ops-containers-unhealthy-note" class="text-xs text-black/45">
              {{ t('admin.ops.unhealthyNotInDb') }}
            </p>
          </div>
        </div>
        <div class="grid gap-x-4 gap-y-2 text-sm sm:grid-cols-3">
          <div>
            <span class="text-xs text-black/55">{{ t('admin.ops.agentd') }}</span>
            <p class="font-mono text-sm">
              <span data-test="ops-agentd-fresh">{{ t('admin.ops.fresh', { count: countText(health.agentd.fresh) }) }}</span>
              ·
              <span data-test="ops-agentd-stale">{{ t('admin.ops.stale', { count: countText(health.agentd.stale) }) }}</span>
            </p>
          </div>
          <div>
            <span class="text-xs text-black/55">{{ t('admin.ops.reviewQueue') }}</span>
            <p data-test="ops-queue" class="font-mono text-sm">
              {{ t('admin.ops.queueCounts', {
                precheck: countText(health.reviewQueue.releasesByStatus.pendingPrecheck),
                approval: countText(health.reviewQueue.releasesByStatus.pendingApproval),
                failed: countText(health.reviewQueue.releasesByStatus.precheckFailed),
                runQueue: countText(health.reviewQueue.runQueuePending),
              }) }}
            </p>
            <p v-if="health.reviewQueue.checklistEvaluations === null" data-test="ops-checklist-notlanded" class="text-xs text-black/45">
              {{ t('admin.ops.checklistNotLanded') }}
            </p>
          </div>
          <div>
            <span class="text-xs text-black/55">{{ t('admin.ops.portSweep') }}</span>
            <p class="font-mono text-sm">
              {{ t('admin.ops.sweepCounts', {
                killed: countText(health.portSweep.killed24h),
                warned: countText(health.portSweep.warned24h),
              }) }}
            </p>
            <p data-test="ops-sweep-last" class="text-xs text-black/55">
              {{ t('admin.ops.sweepLast', { at: textOrNull(health.portSweep.lastEventAt) }) }}
            </p>
            <ul v-if="health.portSweep.recentEvents.length" class="mt-1 grid gap-0.5 text-xs text-black/60">
              <li
                v-for="(ev, index) in health.portSweep.recentEvents"
                :key="index"
                data-test="ops-sweep-event"
                class="flex gap-2"
              >
                <span class="font-mono">{{ textOrNull(ev.action) }}</span>
                <span class="break-all">{{ textOrNull(ev.target) }}</span>
                <span>{{ textOrNull(ev.createdAt) }}</span>
              </li>
            </ul>
          </div>
        </div>
      </template>
    </section>

    <!-- ③ Gitea fail-closed 横幅（探针说 false 才拉横幅；探针没接 ⇒ 说「不知道」，不假阴性） -->
    <p
      v-if="warnings !== null && warnings.giteaFailClosed.banner === true"
      data-test="ops-gitea-banner"
      class="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-800"
      role="alert"
    >{{ t('admin.ops.giteaFailClosedBanner') }}</p>
    <p
      v-else-if="warnings !== null && warnings.giteaFailClosed.banner === null"
      data-test="ops-gitea-banner-unknown"
      class="text-xs text-black/45"
    >{{ t('admin.ops.giteaBannerUnknown') }}</p>

    <!-- ② 每 FDE 资源表 -->
    <section data-test="ops-fdes" class="grid gap-2 rounded-lg border border-black/10 p-3">
      <h3 class="text-sm font-medium">{{ t('admin.ops.fdesTitle') }}</h3>
      <p class="text-xs text-black/55">
        {{ t('admin.ops.platformDbSize') }}：
        <span data-test="ops-platform-db-size" class="font-mono">{{ bytesText(fdes?.platformDbSizeBytes ?? null) }}</span>
        （{{ t('admin.ops.platformDbSizeNote') }}）
      </p>
      <p v-if="fdesLoading" data-test="ops-fdes-loading" class="text-sm text-black/50" role="status">{{ t('admin.ops.loading') }}</p>
      <p v-if="fdesError" data-test="ops-fdes-error" class="syserr text-sm" role="alert">{{ fdesError }}</p>
      <p
        v-if="!fdesLoading && fdesError === null && (fdes === null || fdes.items.length === 0)"
        data-test="ops-fdes-empty"
        class="text-sm text-black/60"
      >{{ t('admin.ops.fdesEmpty') }}</p>
      <table v-if="fdes !== null && fdes.items.length" data-test="ops-fdes-table" class="w-full border-collapse text-left text-sm">
        <thead>
          <tr class="text-xs text-black/55">
            <th class="py-1 pr-2">{{ t('admin.ops.colFde') }}</th>
            <th class="py-1 pr-2">{{ t('admin.ops.colContainer') }}</th>
            <th class="py-1 pr-2">{{ t('admin.ops.colCpuMem') }}</th>
            <th class="py-1 pr-2">{{ t('admin.ops.colHeartbeat') }}</th>
            <th class="py-1 pr-2">{{ t('admin.ops.colPorts') }}</th>
            <th class="py-1 pr-2">{{ t('admin.ops.colDisk') }}</th>
            <th class="py-1 pr-2">{{ t('admin.ops.colRepos') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in fdes.items" :key="row.userId" data-test="ops-fde-row" :data-fde="row.fdeName">
            <td class="py-1 pr-2">
              {{ row.displayName }}
              <span class="text-xs text-black/45">（{{ row.fdeName }}{{ row.login ? ' / ' + row.login : '' }}）</span>
            </td>
            <td class="py-1 pr-2 font-mono text-xs" :data-test="`ops-fde-container-${row.fdeName}`">{{ textOrNull(row.container.status) }}</td>
            <td class="py-1 pr-2 font-mono text-xs" :data-test="`ops-fde-cpumem-${row.fdeName}`">
              {{ cpuText(row.container.cpuPercent) }} / {{ bytesText(row.container.memoryBytes) }}
              <span v-if="row.container.health !== null"> · {{ row.container.health }}</span>
            </td>
            <td class="py-1 pr-2 font-mono text-xs" :data-test="`ops-fde-heartbeat-${row.fdeName}`">{{ textOrNull(row.container.lastHeartbeat) }}</td>
            <td class="py-1 pr-2 font-mono text-xs" :data-test="`ops-fde-ports-${row.fdeName}`">
              {{ t('admin.ops.portsActive', { count: countText(row.ports.active) }) }}
              ·
              {{ t('admin.ops.portsPending', { count: countText(row.ports.pending) }) }}
            </td>
            <td class="py-1 pr-2 font-mono text-xs" :data-test="`ops-fde-disk-${row.fdeName}`">
              <template v-if="row.disk.scanned">
                {{ bytesText(row.disk.projectsBytes) }} / {{ bytesText(row.disk.projectsRoBytes) }} / {{ bytesText(row.disk.cachesBytes) }}
              </template>
              <template v-else>{{ t('admin.ops.diskNotScanned') }}</template>
            </td>
            <td class="py-1 pr-2 text-xs">
              <ul v-if="row.repos.length" class="grid gap-0.5">
                <li v-for="repo in row.repos" :key="repo.applicationId" :data-test="`ops-fde-repo-${repo.applicationId}`">
                  <a
                    v-if="repo.repoUrl !== null"
                    :href="repo.repoUrl"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="underline"
                  >{{ repo.displayName }}</a>
                  <span v-else>{{ repo.displayName }}</span>
                  <span class="font-mono text-black/55"> · {{ bytesText(repo.sizeBytes) }}</span>
                </li>
              </ul>
              <span v-else class="text-black/45">{{ t('admin.ops.reposNone') }}</span>
            </td>
          </tr>
        </tbody>
      </table>
      <Pagination
        v-if="fdes !== null && fdes.pagination.total > 0"
        :page="fdes.pagination.page"
        :page_size="fdes.pagination.page_size"
        :total="fdes.pagination.total"
        :total_pages="fdes.pagination.total_pages"
        :loading="fdesLoading"
        data-test="ops-fdes-pagination"
        @update:page="onFdesPageChange"
        @update:page-size="onFdesPageSizeChange"
      />
    </section>

    <!-- ③ 运维告警 -->
    <section data-test="ops-warnings" class="grid gap-2 rounded-lg border border-black/10 p-3">
      <h3 class="text-sm font-medium">{{ t('admin.ops.warningsTitle') }}</h3>
      <p v-if="warningsLoading" data-test="ops-warnings-loading" class="text-sm text-black/50" role="status">{{ t('admin.ops.loading') }}</p>
      <p v-if="warningsError" data-test="ops-warnings-error" class="syserr text-sm" role="alert">{{ warningsError }}</p>
      <template v-if="warnings !== null">
        <div data-test="ops-projects-ro">
          <span class="text-xs font-medium text-black/55">{{ t('admin.ops.projectsRo') }}</span>
          <p v-if="!warnings.projectsRo.scanned" data-test="ops-projects-ro-unknown" class="text-xs text-black/45">
            {{ t('admin.ops.projectsRoNotScanned') }}
          </p>
          <template v-else>
            <p data-test="ops-projects-ro-stale">
              {{ t('admin.ops.projectsRoStale', { count: warnings.projectsRo.staleCopies === null ? DASH : warnings.projectsRo.staleCopies.length }) }}
            </p>
            <ul v-if="warnings.projectsRo.staleCopies !== null && warnings.projectsRo.staleCopies.length" class="ml-4 list-disc text-xs text-black/60">
              <li v-for="copy in warnings.projectsRo.staleCopies" :key="copy.key" data-test="ops-projects-ro-stale-item" class="break-all">{{ staleCopyText(copy) }}</li>
            </ul>
            <p data-test="ops-projects-ro-orphans">
              {{ t('admin.ops.projectsRoOrphans', { count: warnings.projectsRo.orphanReviewWorkspaces === null ? DASH : warnings.projectsRo.orphanReviewWorkspaces.length }) }}
            </p>
            <ul v-if="warnings.projectsRo.orphanReviewWorkspaces !== null && warnings.projectsRo.orphanReviewWorkspaces.length" class="ml-4 list-disc text-xs text-black/60">
              <li v-for="orphan in warnings.projectsRo.orphanReviewWorkspaces" :key="orphan.key" data-test="ops-projects-ro-orphan-item" class="break-all">{{ orphanWorkspaceText(orphan) }}</li>
            </ul>
          </template>
        </div>
        <div data-test="ops-offboarding">
          <span class="text-xs font-medium text-black/55">{{ t('admin.ops.offboarding') }}</span>
          <p v-if="warnings.offboardingExceptions.length === 0" class="text-xs text-black/45">{{ t('admin.ops.none') }}</p>
          <ul v-else class="grid gap-0.5 text-xs text-black/65">
            <li v-for="row in warnings.offboardingExceptions" :key="`${row.fdeId}-${row.updatedAt}`" data-test="ops-offboarding-row">
              {{ row.fdeName ?? DASH }} · {{ row.state ?? DASH }} · {{ t('admin.ops.attempts', { count: countText(row.attempt) }) }}
              <span v-if="row.lastError" class="break-all text-red-700"> — {{ row.lastError }}</span>
            </li>
          </ul>
        </div>
        <div data-test="ops-sweep-warnings">
          <span class="text-xs font-medium text-black/55">{{ t('admin.ops.sweepWarnings') }}</span>
          <p v-if="warnings.sweepWarnings.length === 0" class="text-xs text-black/45">{{ t('admin.ops.none') }}</p>
          <ul v-else class="grid gap-0.5 text-xs text-black/65">
            <li v-for="(row, index) in warnings.sweepWarnings" :key="index" data-test="ops-sweep-warning-row">
              <span class="font-mono">{{ textOrNull(row.action) }}</span> {{ textOrNull(row.target) }} · {{ textOrNull(row.createdAt) }}
            </li>
          </ul>
        </div>
        <div data-test="ops-prechecks">
          <span class="text-xs font-medium text-black/55">{{ t('admin.ops.failedPrechecks') }}</span>
          <p v-if="warnings.failedPrechecks.length === 0" class="text-xs text-black/45">{{ t('admin.ops.none') }}</p>
          <ul v-else class="grid gap-0.5 text-xs text-black/65">
            <li v-for="row in warnings.failedPrechecks" :key="row.releaseId" :data-test="`ops-precheck-${row.releaseId}`">
              {{ row.applicationName }}
              <span class="font-mono">{{ row.releaseNo === null ? DASH : `#${row.releaseNo}` }}</span>
              · {{ t('admin.ops.attempts', { count: countText(row.precheckAttempts) }) }}
              <span v-if="row.precheckNote" class="break-all text-red-700"> — {{ row.precheckNote }}</span>
            </li>
          </ul>
        </div>
        <p v-if="warnings.checklistEvaluations === null" data-test="ops-warnings-checklist-notlanded" class="text-xs text-black/45">
          {{ t('admin.ops.checklistNotLanded') }}
        </p>
      </template>
    </section>

    <!-- ④ 平台事件收件箱（§3.6） -->
    <section data-test="ops-events" class="grid gap-2 rounded-lg border border-black/10 p-3">
      <h3 class="text-sm font-medium">{{ t('admin.ops.eventsTitle') }}</h3>
      <p class="text-xs text-black/55">{{ t('admin.ops.eventsIntro') }}</p>
      <div class="flex flex-wrap items-center gap-2 text-sm">
        <label class="flex items-center gap-1">
          <span class="text-xs text-black/55">{{ t('admin.ops.eventStatus') }}</span>
          <select v-model="eventFilters.status" data-test="ops-event-filter-status" class="rounded-md border border-black/20 px-1.5 py-1" @change="applyEventFilters()">
            <option value="">{{ t('admin.ops.filterAll') }}</option>
            <option v-for="s in EVENT_STATUSES" :key="s" :value="s">{{ t(`admin.ops.status.${s}` as never) }}</option>
          </select>
        </label>
        <label class="flex items-center gap-1">
          <span class="text-xs text-black/55">{{ t('admin.ops.eventSeverity') }}</span>
          <select v-model="eventFilters.severity" data-test="ops-event-filter-severity" class="rounded-md border border-black/20 px-1.5 py-1" @change="applyEventFilters()">
            <option value="">{{ t('admin.ops.filterAll') }}</option>
            <option v-for="s in EVENT_SEVERITIES" :key="s" :value="s">{{ t(`admin.ops.severity.${s}` as never) }}</option>
          </select>
        </label>
        <label class="flex items-center gap-1">
          <span class="text-xs text-black/55">{{ t('admin.ops.eventSource') }}</span>
          <select v-model="eventFilters.source" data-test="ops-event-filter-source" class="rounded-md border border-black/20 px-1.5 py-1" @change="applyEventFilters()">
            <option value="">{{ t('admin.ops.filterAll') }}</option>
            <option v-for="s in EVENT_SOURCES" :key="s" :value="s">{{ t(`admin.ops.source.${s}` as never) }}</option>
          </select>
        </label>
      </div>
      <p v-if="eventsLoading" data-test="ops-events-loading" class="text-sm text-black/50" role="status">{{ t('admin.ops.loading') }}</p>
      <p v-if="eventsError" data-test="ops-events-error" class="syserr text-sm" role="alert">{{ eventsError }}</p>
      <p v-if="eventActionError" data-test="ops-event-action-error" class="syserr text-sm" role="alert">{{ eventActionError }}</p>
      <p
        v-if="!eventsLoading && eventsError === null && eventRows.length === 0"
        data-test="ops-events-empty"
        class="text-sm text-black/60"
      >{{ t('admin.ops.eventsEmpty') }}</p>
      <ul v-if="eventRows.length" class="grid gap-2">
        <li
          v-for="event in eventRows"
          :key="event.id"
          :data-test="`ops-event-${event.id}`"
          class="grid gap-1 rounded-md border border-black/10 p-2"
        >
          <div class="flex flex-wrap items-baseline gap-2">
            <span
              :data-test="`ops-event-severity-${event.id}`"
              class="rounded border border-black/15 px-1.5 text-xs"
              :class="event.severity === 'critical' ? 'text-red-700' : 'text-black/60'"
            >{{ severityText(event.severity) }}</span>
            <span :data-test="`ops-event-status-${event.id}`" class="text-xs text-black/55">{{ statusText(event.status) }}</span>
            <span class="text-xs text-black/45">{{ sourceText(event.source) }}</span>
            <span class="min-w-0 flex-1 truncate font-medium" :title="event.title ?? undefined">{{ event.title ?? DASH }}</span>
          </div>
          <p class="text-xs text-black/55">
            <span class="font-mono">{{ event.type ?? DASH }}</span>
            · {{ t('admin.ops.eventSubject') }}：<span :data-test="`ops-event-subject-${event.id}`">{{ subjectText(event) }}</span>
            · {{ t('admin.ops.eventSeen', { first: textOrNull(event.firstSeenAt), last: textOrNull(event.lastSeenAt) }) }}
            · <span :data-test="`ops-event-count-${event.id}`">{{ t('admin.ops.eventOccurrences', { count: countText(event.occurrenceCount) }) }}</span>
          </p>
          <p v-if="event.body" class="text-xs text-black/60">{{ event.body }}</p>
          <p v-if="event.resolutionNote" :data-test="`ops-event-note-${event.id}`" class="text-xs text-black/55">
            {{ t('admin.ops.eventResolutionNote', { note: event.resolutionNote }) }}
          </p>
          <div v-if="eventActionsFor(event.status).length" class="flex flex-wrap items-center gap-2">
            <input
              v-model="eventActionNote[event.id]"
              type="text"
              :data-test="`ops-event-note-input-${event.id}`"
              class="min-w-40 flex-1 rounded-md border border-black/20 px-2 py-1 text-sm"
              :placeholder="t('admin.ops.notePlaceholder')"
            >
            <button
              v-for="action in eventActionsFor(event.status)"
              :key="action"
              type="button"
              :data-test="`ops-event-${action}-${event.id}`"
              class="rounded-md border border-black/20 px-2 py-1 text-sm hover:bg-black/5 disabled:opacity-50"
              :disabled="busyEventAction !== null"
              @click="runDisposition(event, action)"
            >{{ t(`admin.ops.action.${action}` as never) }}</button>
            <p
              v-if="noteBlockedFor === `${event.id}:resolve` || noteBlockedFor === `${event.id}:dismiss`"
              :data-test="`ops-event-note-required-${event.id}`"
              class="w-full text-xs text-red-700"
            >{{ t('admin.ops.noteRequired') }}</p>
          </div>
          <p v-else-if="eventStatusIsTerminal(event.status)" data-test="ops-event-terminal" class="text-xs text-black/40">{{ t('admin.ops.eventTerminal') }}</p>
          <p v-else :data-test="`ops-event-status-unknown-${event.id}`" class="text-xs text-black/40">{{ t('admin.ops.eventStatusUnknown', { status: statusText(event.status) }) }}</p>
        </li>
      </ul>
      <Pagination
        v-if="eventPagination.total > 0"
        :page="eventPagination.page"
        :page_size="eventPagination.page_size"
        :total="eventPagination.total"
        :total_pages="eventPagination.total_pages"
        :loading="eventsLoading"
        data-test="ops-events-pagination"
        @update:page="onEventsPageChange"
        @update:page-size="onEventsPageSizeChange"
      />
    </section>
  </section>
</template>
