<script setup lang="ts">
// 应用书架（issue #1244 切片 4，设计 `docs/design/application-shelf.md` §4.1 / §6 / §13 切片 4）。
//
// 布局（§6）：**左 2/3** 按 kind（playground / idea / project）分组的 icon 网格，每张 icon 下挂
// 小号显示名 caption；**右 1/3** 选中应用的详情面板（owner 见「进入对话」，非 owner 只读）。
// 归档不进架（判据在 `api/applications.ts` 归一化层，这里只呈现界面事实）。
//
// 本片边界（纯前端，后端切片 3 未落地）：
//   · 数据只走 `GET /api/applications`（fetch 桩可测，不发真请求）；
//   · 「进入对话」= 带着应用 ID 跳工作台（`#/?app=<id>`）。工作台消费该参数（按 subject 开会话）
//     是后端 subject 绑定落地后的后续切片，这里**不**抢跑 `POST /api/sessions`（cwd 语义会被 §8.5 退役）；
//   · 顶栏目录下拉**保留**（撤除是后端 + 迁移落地后的事，工单红线）；`/` 落点不变。
// 加载/空态/错误态照 `MarketView` 的站内惯例（role=status / role=alert / syserr）。
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import { useAuthStore } from '../stores/auth';
import { toDisplayText } from '../api';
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

function onSelect(id: string): void {
  selectedId.value = id;
}

/**
 * 「进入对话」（§6：owner 的 writable 入口）。本片只把应用 ID 带进工作台 URL——
 * 真正的 subject 绑定建会话等后端切片 3 落地后由工作台消费（红线：不猜 cwd 语义、不建会话）。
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
      </div>
      <p class="text-xs text-black/55">{{ t('shelf.intro') }}</p>
    </header>

    <p v-if="loading" data-test="shelf-loading" class="text-sm text-black/50" role="status">
      {{ t('shelf.loading') }}
    </p>
    <p v-if="loadError" data-test="shelf-load-error" class="syserr text-sm" role="alert">
      {{ loadError }}
    </p>
    <p
      v-if="!loading && !loadError && apps.length === 0"
      data-test="shelf-empty"
      class="text-sm text-black/50"
    >{{ t('shelf.empty') }}</p>

    <div v-if="apps.length > 0" class="flex flex-col gap-4 lg:flex-row lg:items-start">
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
  </section>
</template>
