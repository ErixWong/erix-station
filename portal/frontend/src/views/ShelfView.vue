<script setup lang="ts">
// 应用书架（issue #1244 切片 4，设计 `docs/design/application-shelf.md` §4.1 / §6 / §13 切片 4）。
//
// 布局（§6）：**左 2/3** 按 kind（playground / idea / project）分组的 icon 网格，每张 icon 下挂
// 小号显示名 caption；**右 1/3** 选中应用的详情面板（owner 见「进入对话」，非 owner 只读）。
// 归档不进架（判据在 `api/applications.ts` 归一化层，这里只呈现界面事实）。
//
// 本片边界（纯前端）：
//   · 数据只走 `GET /api/applications`（fetch 桩可测，不发真请求）；
//   · 「进入对话」= 带着应用 ID 跳工作台（`#/workbench?app=<id>`，§8.5 起工作台在 `/workbench`）：
//     工作台在 `initWorkspace` 里按该 ID 选中应用（找不到回退第一个）；建会话仍是工作台自己的事，
//     书架不抢跑 `POST /api/sessions`；
//   · 顶栏目录下拉**已撤**（§8.5 一次性切换），书架是唯一的入口，而「＋ 扫描磁盘建架」的入口就在本页
//     空态与工具条上；`/` 现在也落到这里（书架是唯一应用入口）。
// 加载/空态/错误态照 `MarketView` 的站内惯例（role=status / role=alert / syserr）。
//
// 切片 6（主管视角，§7）：新增「我的下级」页签。下级成员判据与后端 resolver **同源**：list DTO 的
// `owner_supervisor_id`（= `users.supervisor_id`，等值、不递归）——`ownerId !== me && ownerSupervisorId === me`
// 的应用，其 owner 就是我的直属下级，其名下全部可见应用归入其名下栏（PR #1407 评审 B1：旧判据
// 「非本人 playground ⇒ 其 owner 是下级」会被正常晋升摧毁——批准 `playground_to_idea` 原地翻 kind，
// 下级批完第一条晋升后就再无 playground，页签永久变空）。只读提问会话
// 照 resolver 契约发 `POST /api/sessions {subject_type:'application', subject_id, mode:'readonly'}`
// 授权真值（supervisor_id 等值 +
// owner 停用腿）在服务端，非主管照 403 上屏。
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import { useAuthStore } from '../stores/auth';
import { api, toDisplayText } from '../api';
import {
  APPLICATION_KINDS,
  fetchShelfApplications,
  groupByKind,
  isApplicationOwner,
  type ApplicationKind,
  type ShelfApplication,
} from '../api/applications';
import ShelfAppCard from '../components/ShelfAppCard.vue';
import ShelfAppOpsPanel from '../components/ShelfAppOpsPanel.vue';
import ShelfDetailPanel from '../components/ShelfDetailPanel.vue';

const { t } = useI18n();
const router = useRouter();
const auth = useAuthStore();

const apps = ref<ShelfApplication[]>([]);
const loading = ref(false);
const loadError = ref<string | null>(null);
// 选中项的声明**必须在 `load()` 之前**（PR #1377 评审 ⑥ nit）：`load()` 里读 `selectedId.value`，
// 现在靠「onMounted 晚于整段 setup」这个调用时序才不踩 TDZ；把正确性建在时序上，下一个
// 在 `load()` 与 `onMounted` 之间插一行「顺手 await 一下」的人就会拿到 ReferenceError。
const selectedId = ref<string | null>(null);
/** 请求代次（MarketView 同款）：↻ 连点/登出后迟到回包不许盖新账。 */
let loadSeq = 0;

async function load(): Promise<void> {
  const seq = ++loadSeq;
  loading.value = true;
  loadError.value = null;
  try {
    const list = await fetchShelfApplications();
    if (seq !== loadSeq) return;
    apps.value = list;
    // 选中的应用从这一批里消失（被归档/删除）⇒ 详情面板跟着收，不悬浮一份过期详情。
    if (selectedId.value !== null && !list.some((a) => a.id === selectedId.value)) {
      selectedId.value = null;
    }
  } catch (e) {
    if (seq !== loadSeq) return;
    apps.value = [];
    // 服务端 error.message 原样透传（站内口径：不在前端翻译范围）；网络级失败兜进收口文本。
    loadError.value = toDisplayText((e as { message?: unknown })?.message ?? e);
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

onMounted(() => { void load(); });

// ── 分组（§6 固定组序；空组不出）──────────────────────────────────────────────
const grouped = computed(() => groupByKind(apps.value));
const groups = computed(() =>
  APPLICATION_KINDS
    .map((kind): { kind: ApplicationKind; items: ShelfApplication[] } => ({
      kind,
      items: grouped.value[kind],
    }))
    .filter((g) => g.items.length > 0),
);

// ── 选中与详情 ────────────────────────────────────────────────────────────────
const selected = computed<ShelfApplication | null>(
  () => apps.value.find((a) => a.id === selectedId.value) ?? null,
);
const selectedIsOwner = computed(
  () => selected.value !== null && isApplicationOwner(selected.value, auth.user?.id),
);

// ── 只读提问会话的共享态（声明须在 `onSelect` 之前：后者要 bump/清空它们，PR #1377 评审 ⑥ 同口径）──
const readonlyBusy = ref(false);
const readonlyError = ref<string | null>(null);
/** 请求代次：↻ 迟到回包不许导航/挂错；`onSelect`、`selectTab` 也会 bump（评审 S1：换选中即作废在途请求）。 */
let readonlySeq = 0;

function onSelect(id: string): void {
  selectedId.value = id;
  // 评审 S1：换选中就作废在途只读请求（seq++ ⇒ 迟到回包既不导航也不挂错），并清掉错误与 busy——
  // 否则上一个应用迟到的 403 会挂到新选应用的详情面板上（面板不分 app 地读 `readonlyError`）。
  readonlySeq += 1;
  readonlyError.value = null;
  readonlyBusy.value = false;
}

// ── 主管页签（切片 6，§7）────────────────────────────────────────────────────────
type ShelfTab = 'own' | 'sub';
const activeTab = ref<ShelfTab>('own');
/**
 * 下级 owner 集：与后端 resolver **同源**判据 —— `owner_supervisor_id` 等值（`users.supervisor_id`，
 * 不递归）。评审 B1：旧判据「非本人 playground ⇒ 其 owner 是下级」被 `playground_to_idea` 的
 * 原地翻 kind 摧毁（下级批完第一条晋升后页签永久变空）；评审 S6：未登录 ⇒ 空集早退。
 */
const subordinateOwnerIds = computed(() => {
  const me = auth.user?.id;
  const ids = new Set<string>();
  if (me === undefined || me === '') return ids;
  for (const app of apps.value) {
    if (app.ownerId !== '' && app.ownerId !== me && app.ownerSupervisorId === me) ids.add(app.ownerId);
  }
  return ids;
});
/** 下级应用 = 下级 owner 名下的全部可见应用（archived 已在归一化层剔除）；按 owner 分组、组内按 kind。 */
const subGroups = computed(() => {
  const ids = subordinateOwnerIds.value;
  if (ids.size === 0) return [];
  const me = auth.user?.id;
  const byOwner = new Map<string, ShelfApplication[]>();
  for (const app of apps.value) {
    if (app.ownerId === '' || app.ownerId === me || !ids.has(app.ownerId)) continue;
    const list = byOwner.get(app.ownerId) ?? [];
    list.push(app);
    byOwner.set(app.ownerId, list);
  }
  return [...byOwner.entries()].map(([ownerId, items]) => {
    const grouped = groupByKind(items);
    return {
      ownerId,
      ownerName: items.map((a) => a.ownerName).find((n) => n !== null) ?? null,
      kinds: APPLICATION_KINDS
        .map((kind): { kind: ApplicationKind; items: ShelfApplication[] } => ({ kind, items: grouped[kind] }))
        .filter((g) => g.items.length > 0),
    };
  });
});
const selectedIsSubordinate = computed(
  () =>
    activeTab.value === 'sub'
    && selected.value !== null
    && selected.value.ownerId !== ''
    && subordinateOwnerIds.value.has(selected.value.ownerId),
);

/**
 * 「只读提问会话」：按 §4.27.2 的 subject 路径建会话（不带 cwd：resolver 派生
 * `/run/erix/projects_ro/<report>/<app>`），成功后跳会话视图。失败把服务端 message 上屏
 *（403 `subject_forbidden`/`mode_not_allowed`、409 `subject_archived`、409 `directory_missing` 等，
 * 原样透传不在前端翻译）；请求代次守卫同 `load()`：迟到的回包不许导航新账。
 */
async function onEnterReadonly(): Promise<void> {
  const app = selected.value;
  if (app === null || readonlyBusy.value) return;
  const seq = ++readonlySeq;
  readonlyBusy.value = true;
  readonlyError.value = null;
  try {
    const { session } = await api<{ session?: { id?: unknown } }>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ subject_type: 'application', subject_id: app.id, mode: 'readonly' }),
    });
    if (seq !== readonlySeq) return;
    const sessionId = typeof session?.id === 'string' ? session.id : '';
    if (sessionId === '') return; // 服务端说了成功但没给 id ⇒ 不编一个跳转，不报错也不导航
    await router.push(`/session/${encodeURIComponent(sessionId)}`);
  } catch (e) {
    if (seq !== readonlySeq) return;
    readonlyError.value = toDisplayText((e as { message?: unknown })?.message ?? e);
  } finally {
    if (seq === readonlySeq) readonlyBusy.value = false;
  }
}

// ── 扫描磁盘并创建书架（issue #1244 §8.5 一次性切换：旧 cwd 路径退役后的冷启动入口）──────────
// 契约：`POST /api/applications/scan` ⇒ 200 `{ created[], skipped[], errors[] }`（幂等）。
// 界面口径：成功后**刷新书架**并给结果摘要；errors **不许藏**（逐条上屏，不只报数）；
// 失败服务端 message 上屏（role=alert）；请求期间按钮禁用 + 文字转 loading。
const scanning = ref(false);
const scanSummary = ref<{ created: number; skipped: number; errors: number } | null>(null);
const scanErrors = ref<{ dir: string; message: string }[]>([]);
const scanError = ref<string | null>(null);

async function onScan(): Promise<void> {
  if (scanning.value) return; // 双击双发拦截（同站内 in-flight 闸口径）
  scanning.value = true;
  // 评审 N-4：三个结果槽一起清——只清 `scanError` 会让上一次的摘要/逐条 errors 与这次的新错误同屏。
  scanError.value = null;
  scanSummary.value = null;
  scanErrors.value = [];
  try {
    const res = await api<{ created?: unknown; skipped?: unknown; errors?: unknown }>(
      '/api/applications/scan', { method: 'POST' },
    );
    const arr = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
    scanErrors.value = arr(res.errors).map((e) => {
      const o = (e ?? {}) as Record<string, unknown>;
      return {
        dir: typeof o.dir === 'string' && o.dir !== '' ? o.dir : '—',
        message: typeof o.message === 'string' && o.message !== '' ? o.message : String(o.code ?? '—'),
      };
    });
    scanSummary.value = { created: arr(res.created).length, skipped: arr(res.skipped).length, errors: scanErrors.value.length };
    await load(); // 新建的行当场进架（刷新走既有 `load()`，迟到回包守卫同口径）
  } catch (e) {
    scanError.value = t('shelf.scanFailed', { message: toDisplayText((e as { message?: unknown })?.message ?? e) });
  } finally {
    scanning.value = false;
  }
}

function selectTab(tab: ShelfTab): void {
  activeTab.value = tab;
  selectedId.value = null; // 两页签的选中集不重叠（本人 vs 下级），切页签就收详情，不悬浮过期选中
  // 评审 S1：与 `onSelect` 同一口径——切页签也作废在途只读请求，并清错误与 busy。
  readonlySeq += 1;
  readonlyError.value = null;
  readonlyBusy.value = false;
}

/**
 * 「进入对话」（§6：owner 的 writable 入口）：把应用 ID 带进工作台 URL（`#/workbench?app=<id>`），
 * 工作台用它选中该应用；**这里不建会话**（红线：不猜 cwd 语义，建会话是工作台的事）。
 */
function onEnter(): void {
  if (selected.value === null) return;
  void router.push({ name: 'workbench', query: { app: selected.value.id } });
}
</script>

<template>
  <section data-test="shelf-view" class="grid gap-3 p-3">
    <header class="grid gap-1">
      <div class="flex flex-wrap items-center gap-3">
        <!-- 返回工作台：与 `#/market` 同款（相对 hash 就够，不涉及 #450 跨 host） -->
        <router-link
          data-test="shelf-back"
          :to="{ name: 'workbench' }"
          class="text-sm underline text-black/60"
        >{{ t('shelf.backToWorkbench') }}</router-link>
        <h2 class="text-lg font-medium">{{ t('shelf.title') }}</h2>
        <!-- 审批工作台入口（切片 5/7）：书架头部的并列链接，不动顶栏下拉（工单红线）。 -->
        <router-link
          data-test="shelf-approvals-entry"
          :to="{ name: 'approvals' }"
          class="text-sm underline text-black/60"
        >{{ t('shelf.approvalsEntry') }}</router-link>
        <button
          data-test="shelf-reload"
          type="button"
          class="rounded-md border border-black/20 px-2.5 py-1 text-sm hover:bg-black/5 disabled:opacity-50"
          :disabled="loading"
          @click="load()"
        >{{ t('shelf.reload') }}</button>
        <!-- §8.5：扫描入口不只藏在空态——非空书架也给工具条小入口（补扫新目录） -->
        <button
          data-test="shelf-scan"
          type="button"
          class="rounded-md border border-black/20 px-2.5 py-1 text-sm hover:bg-black/5 disabled:opacity-50"
          :disabled="scanning || loading"
          @click="onScan"
        >{{ scanning ? t('shelf.scanning') : t('shelf.scanToolbar') }}</button>
      </div>
      <p class="text-xs text-black/55">{{ t('shelf.intro') }}</p>
      <!-- 页签（§7）：本人书架 / 主管的下级视图。无下级时页签照出，页内给空态（入口存在性不靠猜）。 -->
      <div class="flex gap-2" role="tablist">
        <button
          data-test="shelf-tab-own"
          type="button"
          role="tab"
          :aria-selected="activeTab === 'own'"
          class="rounded-md border px-2.5 py-1 text-sm" :class="activeTab === 'own' ? 'border-black/40 bg-black/5' : 'border-black/15'"
          @click="selectTab('own')"
        >{{ t('shelf.tabOwn') }}</button>
        <button
          data-test="shelf-tab-sub"
          type="button"
          role="tab"
          :aria-selected="activeTab === 'sub'"
          class="rounded-md border px-2.5 py-1 text-sm" :class="activeTab === 'sub' ? 'border-black/40 bg-black/5' : 'border-black/15'"
          @click="selectTab('sub')"
        >{{ t('shelf.tabSub') }}</button>
      </div>
    </header>

    <p v-if="loading" data-test="shelf-loading" class="text-sm text-black/50" role="status">
      {{ t('shelf.loading') }}
    </p>
    <p v-if="loadError" data-test="shelf-load-error" class="syserr text-sm" role="alert">
      {{ loadError }}
    </p>
    <p v-if="scanning" data-test="shelf-scanning" class="text-sm text-black/50" role="status">
      {{ t('shelf.scanning') }}
    </p>
    <p v-if="scanError" data-test="shelf-scan-error" class="syserr text-sm" role="alert">
      {{ scanError }}
    </p>
    <template v-if="scanSummary !== null">
      <p data-test="shelf-scan-result" role="status" class="text-sm text-black/70">
        {{ t('shelf.scanResult', scanSummary) }}
      </p>
      <!-- errors 不许藏：有错逐条上屏（dir + message 原样透传，服务端文案不译） -->
      <ul v-if="scanErrors.length > 0" data-test="shelf-scan-errors" class="grid gap-1">
        <li
          v-for="(e, i) in scanErrors"
          :key="i"
          data-test="shelf-scan-error-item"
          class="syserr text-xs"
          role="alert"
        >{{ t('shelf.scanErrorItem', e) }}</li>
      </ul>
    </template>
    <!-- §8.5 空态引导：扫描磁盘并创建书架（一次性切换后的冷启动入口） -->
    <div v-if="!loading && !loadError && apps.length === 0" data-test="shelf-empty-guide" class="grid gap-2">
      <p
        data-test="shelf-empty"
        class="text-sm text-black/50"
      >{{ t('shelf.empty') }}</p>
      <p data-test="shelf-scan-hint" class="text-xs text-black/55">{{ t('shelf.scanHint') }}</p>
      <div>
        <button
          data-test="shelf-scan-cta"
          type="button"
          class="rounded-md border border-black/25 bg-black/[.04] px-3 py-1.5 text-sm hover:bg-black/10 disabled:opacity-50"
          :disabled="scanning"
          @click="onScan"
        >{{ scanning ? t('shelf.scanning') : t('shelf.scan') }}</button>
      </div>
    </div>

    <div v-if="activeTab === 'own' && apps.length > 0" class="flex flex-col gap-4 lg:flex-row lg:items-start">
      <!-- 左 2/3：按 kind 分组的 icon 网格（§6） -->
      <div class="grid min-w-0 content-start gap-4 lg:w-2/3">
        <section
          v-for="group in groups"
          :key="group.kind"
          :data-test="`shelf-group-${group.kind}`"
          class="grid gap-2"
        >
          <h3 class="text-sm font-medium text-black/70">{{ t(`shelf.group.${group.kind}`) }}</h3>
          <ul class="grid grid-cols-[repeat(auto-fill,minmax(88px,1fr))] gap-2">
            <li v-for="app in group.items" :key="app.id">
              <ShelfAppCard
                :app="app"
                :selected="app.id === selectedId"
                @select="onSelect"
              />
            </li>
          </ul>
        </section>
      </div>

      <!-- 右 1/3：选中应用的详情面板（未选中给占位说明）+ 生命周期面板（切片 5/7：跃迁/文档/发布/issue） -->
      <aside class="lg:sticky lg:top-3 lg:w-1/3 grid gap-3">
        <template v-if="selected">
          <ShelfDetailPanel
            :app="selected"
            :is-owner="selectedIsOwner"
            @enter="onEnter"
          />
          <ShelfAppOpsPanel
            :key="selected.id"
            :app="selected"
            :is-owner="selectedIsOwner"
          />
        </template>
        <p
          v-else
          data-test="shelf-detail-placeholder"
          class="rounded-lg border border-dashed border-black/15 p-3 text-sm text-black/45"
        >{{ t('shelf.detail.placeholder') }}</p>
      </aside>
    </div>

    <!-- 主管视图（切片 6，§7）：每个下级一栏（只读），栏内按 kind 分组；空态明说。 -->
    <template v-else-if="activeTab === 'sub'">
      <p
        v-if="!loading && !loadError && subGroups.length === 0"
        data-test="shelf-sub-empty"
        class="text-sm text-black/50"
      >{{ t('shelf.subEmpty') }}</p>
      <div v-if="subGroups.length > 0" class="flex flex-col gap-4 lg:flex-row lg:items-start">
        <div class="grid min-w-0 content-start gap-4 lg:w-2/3">
          <section
            v-for="group in subGroups"
            :key="group.ownerId"
            :data-test="`shelf-sub-owner-${group.ownerId}`"
            class="grid gap-2"
          >
            <h3 class="text-sm font-medium text-black/70">
              {{ t('shelf.subOwner', { name: group.ownerName ?? '—' }) }}
            </h3>
            <section v-for="kg in group.kinds" :key="kg.kind" :data-test="`shelf-sub-group-${group.ownerId}-${kg.kind}`" class="grid gap-2">
              <h4 class="text-xs text-black/55">{{ t(`shelf.group.${kg.kind}`) }}</h4>
              <ul class="grid grid-cols-[repeat(auto-fill,minmax(88px,1fr))] gap-2">
                <li v-for="app in kg.items" :key="app.id">
                  <ShelfAppCard :app="app" :selected="app.id === selectedId" @select="onSelect" />
                </li>
              </ul>
            </section>
          </section>
        </div>
        <aside class="lg:sticky lg:top-3 lg:w-1/3 grid gap-3">
          <ShelfDetailPanel
            v-if="selected"
            :app="selected"
            :is-owner="selectedIsOwner"
            :is-supervisor="selectedIsSubordinate"
            :readonly-busy="readonlyBusy"
            :readonly-error="readonlyError"
            @enter="onEnter"
            @enter-readonly="onEnterReadonly"
          />
          <p
            v-else
            data-test="shelf-detail-placeholder"
            class="rounded-lg border border-dashed border-black/15 p-3 text-sm text-black/45"
          >{{ t('shelf.detail.placeholder') }}</p>
        </aside>
      </div>
    </template>
  </section>
</template>
