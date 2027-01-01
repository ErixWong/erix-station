<script setup lang="ts">
// 平台级业务看板（issue #1244 切片 9，设计 `docs/design/application-shelf.md` §4.3；路由 `#/dashboard`，
// 与 `/` 同属用户面：登录即可，无 requiresRole）。
//
// v1 内容逐条对 §4.3（后端 `GET /api/dashboard` 已合入，形状见 `api/dashboard.ts` 的逐键收口）：
//   · 顶部摘要计数：公开应用总数 / idea / project / 已批准发布的项目数（可选条目，后端给了就画）；
//   · 按 kind 分组的应用卡片：icon / display_name / owner / summary / updated_at / project 仓库链接 /
//     最新已批准 `release_no`；
//   · 搜索/过滤（kind / owner / 关键词）、排序（updated_at / name）、分页（站内 `Pagination` 组件惯例）；
//   · 只读详情走既有 `GET /api/applications/:id`（不新造接口）；
//   · 最近已批准发布列表（应用名、release_no、批准时刻、短 SHA）。
//
// 红线（§4.3）：**无任何排名**——这一页不画 rank/leaderboard，也不从现有字段自己算「访问榜/活跃榜」；
// playground 不进看板（后端谓词 + `normalizeDashboardCard` 白名单双保险）。
// 缺键纪律与书架同一套：「不知道」显示 `—`，不写「没有」（#390-A）。
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { api } from '../api';
import AppIcon from '../components/AppIcon.vue';
import Pagination from '../components/Pagination.vue';
import { clampPageOf, normalizePagination } from '../lib/pagination';
import { renderMarkdown } from '../lib/markdown';
import { ICON_PATHS } from '../lib/icons';
import { hasOwnKey } from '../lib/ownValue';
import { normalizeApplication } from '../api/applications';
import { DOC_TYPES, fetchApplicationDocs, type ApplicationDoc, type DocType } from '../api/approvals';
import {
  DASHBOARD_PATH,
  DASHBOARD_SORTS,
  dashboardQuery,
  normalizeDashboard,
  type DashboardCard,
  type DashboardKind,
  type DashboardPage,
  type DashboardSort,
} from '../api/dashboard';

const { t } = useI18n();

/** 空页占位（未加载/加载失败共用；normalizeDashboard 保证形状永远合法）。 */
function emptyPage(): DashboardPage {
  return {
    summary: { total: null, ideaCount: null, projectCount: null, releasedProjectCount: null },
    groups: { idea: [], project: [] },
    recentReleases: [],
    pagination: normalizePagination(undefined, { page: 1, pageSize: 10, itemCount: 0 }),
  };
}

const page = ref<DashboardPage>(emptyPage());
const loading = ref(false);
const loadError = ref<string | null>(null);

// ── 过滤 / 排序 / 分页状态（§1.3 页码式；请求代次防交错串味，口径同 MarketView）──
const kind = ref<'' | DashboardKind>('');
const owner = ref('');
const keyword = ref('');
const sort = ref<'' | DashboardSort>('');
const pageNo = ref(1);
const pageSize = ref(10);
let loadSeq = 0;

/** owner 下拉的候选：**从已加载过的卡片里累积**（没有「列 owner」端点，不新造接口；显示名 + id 双写以免同名）。
 *  只存原始数据不存拼好的文案：括号形状是文案的一部分，写死全角会让 en 界面出现全角括号（PR #1389 nit），
 *  改由 `dashboard.filter.ownerOption` 双语各自给；在模板里现拼，切语言后选项文案也跟着切。 */
const ownerChoices = ref<Array<{ id: string; name: string | null }>>([]);

function rememberOwners(cards: DashboardCard[]): void {
  const known = new Map(ownerChoices.value.map((c) => [c.id, c.name]));
  for (const card of cards) {
    if (card.ownerId !== '' && !known.has(card.ownerId)) {
      known.set(card.ownerId, card.ownerName);
    }
  }
  ownerChoices.value = [...known.entries()].map(([id, name]) => ({ id, name }));
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function load(allowClamp = true): Promise<void> {
  const seq = ++loadSeq;
  loading.value = true;
  loadError.value = null;
  const wantPage = pageNo.value;
  const wantSize = pageSize.value;
  try {
    const qs = dashboardQuery({
      kind: kind.value,
      owner: owner.value.trim(),
      q: keyword.value.trim(),
      sort: sort.value,
      page: wantPage,
      pageSize: wantSize,
    });
    const body = await api<unknown>(`${DASHBOARD_PATH}${qs}`);
    if (seq !== loadSeq) return;
    const next = normalizeDashboard(body, { page: wantPage, pageSize: wantSize });
    page.value = next;
    rememberOwners([...next.groups.idea, ...next.groups.project]);
    const clampTo = clampPageOf(next.pagination);
    if (allowClamp && clampTo !== null) {
      // 过滤/删除后页码越界：夹到末页重拉一次（只一次，防循环）。
      pageNo.value = clampTo;
      return load(false);
    }
  } catch (e) {
    if (seq !== loadSeq) return;
    page.value = emptyPage();
    loadError.value = errorText(e);
  } finally {
    if (seq === loadSeq) loading.value = false;
  }
}

onMounted(() => { void load(); });

/** 过滤/排序一变：页码归 1 再拉（否则「新过滤 + 旧页码」大概率是一页空的）。 */
function applyFilters(): void {
  pageNo.value = 1;
  void load();
}

function onPageChange(next: number): void {
  if (next === pageNo.value) return;
  pageNo.value = next;
  void load();
}

function onPageSizeChange(next: number): void {
  pageSize.value = next;
  pageNo.value = 1;
  void load();
}

// ── 只读详情（走既有 GET /api/applications/:id，不新造接口）────────────────────
const selected = ref<DashboardCard | null>(null);
const detail = ref<ReturnType<typeof normalizeApplication>>(null);
const detailLoading = ref(false);
const detailError = ref<string | null>(null);

// ── 公开文档区（§4.3 v1：六类 public docs，读侧可见性随应用详情；**只读，无编辑入口**）──
// 复用审批片已合入的 `fetchApplicationDocs`（`GET /api/applications/:id/docs`）；六类固定成行
// （口径同 ShelfAppOpsPanel 文档区），缺的类显示 `—`；正文走站内统一 markdown 出口 `lib/markdown`（不自造渲染器）。
const docs = ref<ApplicationDoc[]>([]);
const docsLoading = ref(false);
const docsError = ref<string | null>(null);
/** 详情面板两条腿的请求代次：切应用/收起后迟到的旧回包不许盖新账（口径同 `load()` 的 loadSeq）。 */
let detailSeq = 0;

function openDetail(card: DashboardCard): void {
  const seq = ++detailSeq;
  selected.value = card;
  detail.value = null;
  detailError.value = null;
  detailLoading.value = true;
  docs.value = [];
  docsError.value = null;
  docsLoading.value = true;
  // 两条腿各自落地、互不拖延（PR #1397 评审建议 1：此前 `await Promise.allSettled` 后才统一写回，
  // docs 慢/挂住会把简介/owner/仓库/最新发布一起钉死在 loading）。详情腿只写 detail/detailError/
  // detailLoading，docs 腿只写 docs/docsError/docsLoading；`detailSeq` 代次守卫照旧：
  // 切应用/收起后迟到的旧回包不许盖新账（口径同 `load()` 的 loadSeq）。
  api(`/api/applications/${encodeURIComponent(card.id)}`)
    .then((raw) => {
      if (seq !== detailSeq) return;
      detail.value = normalizeApplication(raw);
      detailLoading.value = false;
    })
    .catch((e: unknown) => {
      if (seq !== detailSeq) return;
      detailError.value = errorText(e);
      detailLoading.value = false;
    });
  fetchApplicationDocs(card.id)
    .then((rows) => {
      if (seq !== detailSeq) return;
      docs.value = rows;
      docsLoading.value = false;
    })
    .catch((e: unknown) => {
      if (seq !== detailSeq) return;
      docsError.value = errorText(e);
      docsLoading.value = false;
    });
}

function closeDetail(): void {
  detailSeq += 1; // 作废在途回包
  selected.value = null;
  detail.value = null;
  detailError.value = null;
  detailLoading.value = false; // 与 docsLoading 对称复位（PR #1397 评审建议 5）：在途详情腿作废后不许留 spinning 残影
  docs.value = [];
  docsError.value = null;
  docsLoading.value = false;
}

const docsByType = computed(() => {
  const map = new Map<DocType, ApplicationDoc>();
  for (const d of docs.value) map.set(d.docType, d);
  return map;
});
/** 六类固定成行（§3.2 枚举）；缺行 ⇒ 界面画 `—`（「不知道/未创建」不拿空壳冒充正文）。
 *  markdown 渲染烘进 computed（PR #1397 评审建议 4）：此前模板每次重渲染都现调 `docHtml(row.doc)`
 *  ⇒ 搜索框每敲一键 `renderMarkdown` 全体重跑一遍；现在只在 `docs` 变化（新回包落地）时重算，
 *  缓存按 docs 内容走。 */
const docRows = computed(() =>
  DOC_TYPES.map((docType) => {
    const doc = docsByType.value.get(docType) ?? null;
    return { docType, doc, html: doc === null ? '' : renderMarkdown(doc.contentMd) };
  }),
);

// ── 卡片图标（画法逐条同 ShelfAppCard：① 预设键 → 站内 SVG；② emoji/短非 ASCII → 文本字形；③ 其余 → kind 回退）──
const KIND_ICON: Record<DashboardKind, string> = { idea: 'bulb', project: 'folder' };

function presetIcon(icon: string | null): string | null {
  return icon !== null && hasOwnKey(ICON_PATHS, icon) ? icon : null;
}

const GLYPH_MAX_CODEPOINTS = 8;

function glyphIcon(icon: string | null): string | null {
  if (icon === null || presetIcon(icon) !== null) return null;
  const codePoints = [...icon];
  return codePoints.length > 0 && codePoints.length <= GLYPH_MAX_CODEPOINTS
    && codePoints.some((c) => (c.codePointAt(0) ?? 0) > 0x7f) ? icon : null;
}

// ── 显示文案收口：缺值一律 `—`（不写 0、不写「未知」编出来的词）─────────────────
const dash = '—';
const countText = (value: number | null): string => (value === null ? dash : String(value));
const ownerText = (card: DashboardCard): string => card.ownerName ?? dash;
const updatedAtText = (value: string | null): string => value ?? dash;
const releaseText = (no: number | null): string => (no === null ? dash : `#${no}`);

const allCards = computed(() => [...page.value.groups.idea, ...page.value.groups.project]);
const isEmpty = computed(() => !loading.value && loadError.value === null && allCards.value.length === 0);
</script>

<template>
  <section data-test="dashboard-view" class="grid gap-3 p-3">
    <header class="grid gap-1">
      <div class="flex flex-wrap items-center gap-3">
        <router-link
          data-test="dashboard-back"
          :to="{ name: 'workbench' }"
          class="text-sm underline text-black/60"
        >{{ t('dashboard.backToWorkbench') }}</router-link>
        <h2 class="text-lg font-medium">{{ t('dashboard.title') }}</h2>
        <button
          data-test="dashboard-reload"
          type="button"
          class="rounded-md border border-black/20 px-2.5 py-1 text-sm hover:bg-black/5 disabled:opacity-50"
          :disabled="loading"
          @click="load()"
        >{{ t('dashboard.reload') }}</button>
      </div>
      <p class="text-xs text-black/55">{{ t('dashboard.intro') }}</p>
    </header>

    <!-- 顶部摘要计数（缺键 ⇒ —，不拿 0 冒充「没有应用」） -->
    <div data-test="dashboard-summary" class="grid gap-x-4 gap-y-2 rounded-lg border border-black/10 p-3 text-sm sm:grid-cols-4">
      <div>
        <span class="text-xs text-black/55">{{ t('dashboard.summary.total') }}</span>
        <div data-test="dashboard-summary-total" class="font-mono text-base">{{ countText(page.summary.total) }}</div>
      </div>
      <div>
        <span class="text-xs text-black/55">{{ t('dashboard.summary.idea') }}</span>
        <div data-test="dashboard-summary-idea" class="font-mono text-base">{{ countText(page.summary.ideaCount) }}</div>
      </div>
      <div>
        <span class="text-xs text-black/55">{{ t('dashboard.summary.project') }}</span>
        <div data-test="dashboard-summary-project" class="font-mono text-base">{{ countText(page.summary.projectCount) }}</div>
      </div>
      <div>
        <span class="text-xs text-black/55">{{ t('dashboard.summary.released') }}</span>
        <div data-test="dashboard-summary-released" class="font-mono text-base">{{ countText(page.summary.releasedProjectCount) }}</div>
      </div>
    </div>

    <p v-if="loading" data-test="dashboard-loading" class="text-sm text-black/50" role="status">
      {{ t('dashboard.loading') }}
    </p>
    <p v-if="loadError" data-test="dashboard-load-error" class="syserr text-sm" role="alert">{{ loadError }}</p>
    <p v-if="isEmpty" data-test="dashboard-empty" class="text-sm text-black/50">{{ t('dashboard.empty') }}</p>

    <!-- 搜索 / 过滤 / 排序 -->
    <div data-test="dashboard-filters" class="flex flex-wrap items-center gap-2 text-sm">
      <label class="flex items-center gap-1">
        <span class="text-xs text-black/55">{{ t('dashboard.filter.kind') }}</span>
        <select v-model="kind" data-test="dashboard-filter-kind" class="rounded-md border border-black/20 px-1.5 py-1" @change="applyFilters()">
          <option value="">{{ t('dashboard.filter.kindAll') }}</option>
          <option value="idea">{{ t('dashboard.group.idea') }}</option>
          <option value="project">{{ t('dashboard.group.project') }}</option>
        </select>
      </label>
      <label class="flex items-center gap-1">
        <span class="text-xs text-black/55">{{ t('dashboard.filter.owner') }}</span>
        <select v-model="owner" data-test="dashboard-filter-owner" class="max-w-56 rounded-md border border-black/20 px-1.5 py-1" @change="applyFilters()">
          <option value="">{{ t('dashboard.filter.ownerAll') }}</option>
          <option v-for="choice in ownerChoices" :key="choice.id" :value="choice.id">
            {{ choice.name === null ? choice.id : t('dashboard.filter.ownerOption', { owner: choice.name, id: choice.id }) }}
          </option>
        </select>
      </label>
      <label class="flex items-center gap-1">
        <span class="text-xs text-black/55">{{ t('dashboard.filter.sortLabel') }}</span>
        <select v-model="sort" data-test="dashboard-filter-sort" class="rounded-md border border-black/20 px-1.5 py-1" @change="applyFilters()">
          <option value="">{{ t('dashboard.filter.sortUpdated') }}</option>
          <option v-for="s in DASHBOARD_SORTS" :key="s" :value="s">{{ t(`dashboard.filter.sort.${s}`) }}</option>
        </select>
      </label>
      <label class="flex min-w-48 flex-1 items-center gap-1">
        <input
          v-model="keyword"
          type="search"
          data-test="dashboard-filter-q"
          class="min-w-0 flex-1 rounded-md border border-black/20 px-2 py-1"
          :placeholder="t('dashboard.filter.qPlaceholder')"
          @keyup.enter="applyFilters()"
        >
      </label>
      <button
        data-test="dashboard-filter-apply"
        type="button"
        class="rounded-md bg-brand px-2.5 py-1 text-white"
        @click="applyFilters()"
      >{{ t('dashboard.filter.apply') }}</button>
    </div>

    <Pagination
      v-if="!loadError && page.pagination.total > 0"
      :page="page.pagination.page"
      :page_size="page.pagination.page_size"
      :total="page.pagination.total"
      :total_pages="page.pagination.total_pages"
      :loading="loading"
      data-test="dashboard-pagination"
      @update:page="onPageChange"
      @update:page-size="onPageSizeChange"
    />

    <div class="flex flex-col gap-4 lg:flex-row lg:items-start">
      <div class="grid min-w-0 flex-1 gap-4">
        <!-- 按 kind 分组的应用卡片（组序固定 idea → project；空组不出组头） -->
        <section v-for="groupKind in (['idea', 'project'] as DashboardKind[])" :key="groupKind" data-test="dashboard-group">
          <template v-if="page.groups[groupKind].length > 0">
            <h3 :data-test="`dashboard-group-title-${groupKind}`" class="text-sm font-medium text-black/70">
              {{ t(`dashboard.group.${groupKind}`) }}
              <span class="text-xs text-black/45">· {{ page.groups[groupKind].length }}</span>
            </h3>
            <ul class="mt-1 grid gap-2 md:grid-cols-2">
              <li
                v-for="card in page.groups[groupKind]"
                :key="card.id"
                :data-test="`dashboard-card-${card.id}`"
                class="grid gap-1.5 rounded-lg border border-black/10 p-3"
              >
                <div class="flex items-center gap-2">
                  <span :data-test="`dashboard-card-icon-${card.id}`" class="grid h-9 w-9 shrink-0 place-items-center rounded-md bg-black/[.04] text-xl leading-none text-black/70">
                    <AppIcon v-if="presetIcon(card.icon)" :name="presetIcon(card.icon) as string" />
                    <span v-else-if="glyphIcon(card.icon)" class="select-none">{{ glyphIcon(card.icon) }}</span>
                    <AppIcon v-else :name="KIND_ICON[card.kind]" />
                  </span>
                  <h4 class="min-w-0 flex-1 truncate text-base font-medium" :title="card.displayName">{{ card.displayName }}</h4>
                  <button
                    :data-test="`dashboard-card-detail-${card.id}`"
                    type="button"
                    class="shrink-0 rounded-md border border-black/20 px-2 py-0.5 text-xs hover:bg-black/5"
                    @click="openDetail(card)"
                  >{{ t('dashboard.detail.open') }}</button>
                </div>
                <p :data-test="`dashboard-card-owner-${card.id}`" class="text-xs text-black/55">
                  {{ t('dashboard.card.owner', { owner: ownerText(card) }) }}
                  ·
                  <span :data-test="`dashboard-card-updated-${card.id}`">{{ t('dashboard.card.updated', { at: updatedAtText(card.updatedAt) }) }}</span>
                </p>
                <p :data-test="`dashboard-card-summary-${card.id}`" class="text-sm text-black/70">{{ card.summary ?? dash }}</p>
                <p class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-black/60">
                  <a
                    v-if="card.repoUrl !== null"
                    :data-test="`dashboard-card-repo-${card.id}`"
                    :href="card.repoUrl"
                    target="_blank"
                    rel="noopener noreferrer"
                    class="underline break-all"
                  >{{ t('dashboard.card.repo') }}</a>
                  <span v-else-if="card.kind === 'project'" :data-test="`dashboard-card-repo-missing-${card.id}`" class="text-black/45">
                    {{ t('dashboard.card.repo') }}：{{ dash }}
                  </span>
                  <span :data-test="`dashboard-card-release-${card.id}`">
                    {{ t('dashboard.card.latestRelease', { release: releaseText(card.latestReleaseNo) }) }}
                  </span>
                </p>
              </li>
            </ul>
          </template>
        </section>

        <!-- 最近已批准发布（§4.3 可选条目：只含 approved；无 pending/rejected） -->
        <section v-if="page.recentReleases.length > 0" data-test="dashboard-releases">
          <h3 class="text-sm font-medium text-black/70">{{ t('dashboard.releases.title') }}</h3>
          <ul class="mt-1 grid gap-1">
            <li
              v-for="release in page.recentReleases"
              :key="release.releaseId"
              :data-test="`dashboard-release-${release.releaseId}`"
              class="flex flex-wrap gap-x-2 text-xs text-black/65"
            >
              <span class="font-medium">{{ release.applicationName }}</span>
              <span class="font-mono">{{ release.releaseNo === null ? dash : `#${release.releaseNo}` }}</span>
              <span>{{ release.approvedAt ?? dash }}</span>
              <code :data-test="`dashboard-release-sha-${release.releaseId}`">{{ release.commitShortSha ?? dash }}</code>
            </li>
          </ul>
        </section>
      </div>

      <!-- 只读详情（既有 GET /api/applications/:id；非 owner 也只有这一份只读投影） -->
      <aside
        v-if="selected !== null"
        data-test="dashboard-detail"
        class="grid w-full gap-3 rounded-lg border border-black/10 p-3 lg:sticky lg:top-3 lg:w-96"
      >
        <div class="flex items-center gap-2">
          <h3 class="min-w-0 flex-1 break-words text-base font-medium" data-test="dashboard-detail-name">
            {{ detail?.displayName ?? selected.displayName }}
          </h3>
          <button
            data-test="dashboard-detail-close"
            type="button"
            class="rounded-md border border-black/20 px-2 py-0.5 text-xs hover:bg-black/5"
            @click="closeDetail"
          >{{ t('dashboard.detail.close') }}</button>
        </div>
        <p data-test="dashboard-detail-kind" class="text-xs text-black/55">{{ t(`dashboard.group.${selected.kind}`) }}</p>
        <p v-if="detailLoading" data-test="dashboard-detail-loading" class="text-sm text-black/50">{{ t('dashboard.detail.loading') }}</p>
        <p v-if="detailError" data-test="dashboard-detail-error" class="syserr text-sm" role="alert">{{ detailError }}</p>
        <template v-if="detail !== null">
          <section>
            <h4 class="text-xs font-semibold text-black/55">{{ t('dashboard.detail.summary') }}</h4>
            <p data-test="dashboard-detail-summary" class="text-sm text-black/75">{{ detail.summary ?? dash }}</p>
          </section>
          <section>
            <h4 class="text-xs font-semibold text-black/55">{{ t('dashboard.detail.owner') }}</h4>
            <p data-test="dashboard-detail-owner" class="break-all text-sm text-black/75">{{ selected.ownerName ?? dash }}</p>
          </section>
          <section>
            <h4 class="text-xs font-semibold text-black/55">{{ t('dashboard.detail.updated') }}</h4>
            <p data-test="dashboard-detail-updated" class="text-sm text-black/75">{{ detail.updated_at ?? dash }}</p>
          </section>
          <section>
            <h4 class="text-xs font-semibold text-black/55">{{ t('dashboard.detail.repo') }}</h4>
            <p data-test="dashboard-detail-repo" class="break-all text-sm text-black/75">
              {{ detail.repo === null ? dash : [detail.repo.host, detail.repo.org, detail.repo.name].filter(Boolean).join('/') || dash }}
            </p>
            <p v-if="detail.repo?.branch" data-test="dashboard-detail-branch" class="text-xs text-black/55">
              {{ t('dashboard.detail.branch', { branch: detail.repo.branch }) }}
            </p>
          </section>
          <section>
            <h4 class="text-xs font-semibold text-black/55">{{ t('dashboard.detail.latestRelease') }}</h4>
            <p data-test="dashboard-detail-release" class="text-sm text-black/75">{{ releaseText(selected.latestReleaseNo) }}</p>
          </section>
        </template>

        <!-- 公开文档区（§4.3：六类固定成行；只读——没有编辑/新建按钮；缺类 ⇒ —） -->
        <section data-test="dashboard-detail-docs" class="grid gap-1.5">
          <h4 class="text-xs font-semibold text-black/55">{{ t('dashboard.detail.docsTitle') }}</h4>
          <p v-if="docsLoading" data-test="dashboard-detail-docs-loading" class="text-sm text-black/50" role="status">
            {{ t('dashboard.detail.docsLoading') }}
          </p>
          <p v-if="docsError" data-test="dashboard-detail-docs-error" class="syserr text-xs" role="alert">{{ docsError }}</p>
          <template v-if="!docsLoading && docsError === null">
            <div
              v-for="row in docRows"
              :key="row.docType"
              :data-test="`dashboard-detail-doc-${row.docType}`"
              class="grid gap-1 border-t border-black/5 pt-1.5"
            >
              <div class="flex flex-wrap items-baseline gap-2">
                <span class="text-sm">{{ t(`appOps.docType.${row.docType}`) }}</span>
                <span
                  v-if="row.doc"
                  :data-test="`dashboard-detail-doc-title-${row.docType}`"
                  class="min-w-0 flex-1 truncate text-xs text-black/55"
                  :title="row.doc.title ?? ''"
                >{{ row.doc.title ?? dash }}</span>
                <span v-else :data-test="`dashboard-detail-doc-missing-${row.docType}`" class="text-xs text-black/45">{{ dash }}</span>
              </div>
              <!-- eslint-disable-next-line vue/no-v-html —— 站内统一的 markdown 出口（lib/markdown：先整体转义再替换，白名单标签）-->
              <div
                v-if="row.doc"
                :data-test="`dashboard-detail-doc-content-${row.docType}`"
                class="md-body max-h-40 overflow-auto break-words rounded bg-black/[0.03] p-1.5 text-xs text-black/70"
                v-html="row.html"
              ></div>
            </div>
          </template>
        </section>
        <p data-test="dashboard-detail-readonly" class="text-xs text-black/45">{{ t('dashboard.detail.readonly') }}</p>
      </aside>
    </div>

    <p class="max-w-prose text-xs text-black/40">{{ t('dashboard.footnote') }}</p>
  </section>
</template>
