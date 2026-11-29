<script setup lang="ts">
// 审计日志 · 管理台 tab（issue #964 读取面，后端 `GET /api/admin/audit`）。
//
// 这一页是**只读**的：`audit_log` 一直在被各处写（admin / git-credential / mcp-credentials / mcp-hub），
// 但此前没有任何读面。四条口径：
//   ① 分页走后端 keyset：`加载更多` 带上一页 `next_before` 再发一次请求；不满页时后端给 `null` ⇒ 按钮隐藏。
//   ② 动作前缀过滤是**纯客户端**的（只在已加载的行里 `startsWith` 筛），不发请求——
//      真正的历史翻页仍由「加载更多」这条 keyset 通道负责。
//   ③ `details` 原样 `<pre>` 折叠展示，前端不改形状（写侧已保证值面只存形状不存值）。
//   ④ 错误态口径同其余管理页：`admin.errorPrefix` + 服务端 `error.message` **原文**（不翻译）。
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { api, ApiError } from '../api';

const { t } = useI18n();

/** 后端返回的审计条目形状（`details` 是不定形 jsonb，前端不猜结构）。 */
interface AuditItem {
  id: string;
  at: string;
  actor: string | null;
  action: string;
  target: string;
  details: unknown;
}

const AUDIT_PATH = '/api/admin/audit';
/** 每页条数；与后端默认同量级，翻页体验与 50 一致。 */
const PAGE_LIMIT = 50;

const items = ref<AuditItem[]>([]);
const nextBefore = ref<string | null>(null);
const loading = ref(false);
const loadError = ref<string | null>(null);
/** 已展开 `details` 的行 id 集合（点行切换）。 */
const expanded = ref<Set<string>>(new Set());
/** 动作前缀过滤（客户端，不发请求）。 */
const actionFilter = ref('');

function normalizeItems(raw: unknown): AuditItem[] {
  const list = (raw as { items?: unknown })?.items;
  if (!Array.isArray(list)) return [];
  return list.map((entry) => {
    const e = entry as Record<string, unknown>;
    return {
      id: String(e.id ?? ''),
      at: String(e.at ?? ''),
      actor: e.actor == null ? null : String(e.actor),
      action: String(e.action ?? ''),
      target: String(e.target ?? ''),
      details: e.details,
    };
  });
}

function errorText(e: unknown): string {
  const message = e instanceof ApiError ? e.message : String(e);
  return `${t('admin.errorPrefix')}${message}`;
}

function auditUrl(before: string | null): string {
  const qs = new URLSearchParams({ limit: String(PAGE_LIMIT) });
  if (before !== null) qs.set('before', before);
  return `${AUDIT_PATH}?${qs.toString()}`;
}

/** 拉一页。`append=true` 时接到已有列表尾部（加载更多）。 */
async function load(append = false): Promise<void> {
  loading.value = true;
  loadError.value = null;
  try {
    const body = await api<{ items?: unknown; next_before?: unknown }>(
      auditUrl(append ? nextBefore.value : null),
    );
    const page = normalizeItems(body);
    items.value = append ? [...items.value, ...page] : page;
    nextBefore.value = typeof body?.next_before === 'string' ? body.next_before : null;
  } catch (e) {
    if (!append) items.value = [];
    loadError.value = errorText(e);
  } finally {
    loading.value = false;
  }
}

onMounted(() => { void load(); });

/** 客户端按动作前缀过滤已加载的行；空串 = 全部。 */
const visible = computed<AuditItem[]>(() => {
  const prefix = actionFilter.value.trim();
  if (prefix === '') return items.value;
  return items.value.filter((it) => it.action.startsWith(prefix));
});

/** 时间格式化：`at` 是后端给的 ISO(UTC)，取 `YYYY-MM-DD HH:mm:ss`（不依赖运行器时区，测试可断字面量）。 */
function formatAt(at: string): string {
  if (at.length < 19) return at;
  return `${at.slice(0, 10)} ${at.slice(11, 19)}`;
}

function toggle(id: string): void {
  const next = new Set(expanded.value);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  expanded.value = next;
}

function detailsText(details: unknown): string {
  try {
    return JSON.stringify(details ?? null, null, 2);
  } catch {
    return String(details);
  }
}

function actorText(actor: string | null): string {
  return actor === null ? '—' : actor;
}

function loadMore(): void {
  if (nextBefore.value === null) return;
  void load(true);
}
</script>

<template>
  <section data-test="admin-audit" class="space-y-4">
    <header class="flex flex-wrap items-center justify-between gap-2">
      <h2 class="text-lg font-semibold">{{ t('admin.audit.title') }}</h2>
      <input
        v-model="actionFilter"
        data-test="audit-filter"
        type="search"
        class="rounded border px-2 py-1 text-sm"
        :placeholder="t('admin.audit.filterPlaceholder')"
      />
    </header>

    <p v-if="loadError" class="syserr" data-test="audit-error" role="alert">{{ loadError }}</p>

    <div v-if="loading" data-test="audit-loading" class="text-sm opacity-70">
      {{ t('admin.audit.loading') }}
    </div>

    <!-- 空态：仅在既没数据也没错误时出现「暂无」（错误态不伪装成空态）。 -->
    <p
      v-if="!loading && !loadError && visible.length === 0"
      data-test="audit-empty"
      class="text-sm opacity-70"
    >
      {{ t('admin.audit.empty') }}
    </p>

    <table v-if="visible.length > 0" class="w-full border-collapse text-sm">
      <thead>
        <tr class="text-left">
          <th class="border-b py-1 pr-3">{{ t('admin.audit.colTime') }}</th>
          <th class="border-b py-1 pr-3">{{ t('admin.audit.colAction') }}</th>
          <th class="border-b py-1 pr-3">{{ t('admin.audit.colTarget') }}</th>
          <th class="border-b py-1">{{ t('admin.audit.colActor') }}</th>
        </tr>
      </thead>
      <tbody>
        <template v-for="it in visible" :key="it.id">
          <tr
            data-test="audit-row"
            class="cursor-pointer align-top hover:bg-neutral-100"
            @click="toggle(it.id)"
          >
            <td data-test="audit-cell-time" class="py-1 pr-3 whitespace-nowrap">{{ formatAt(it.at) }}</td>
            <td data-test="audit-cell-action" class="py-1 pr-3 font-mono">{{ it.action }}</td>
            <td data-test="audit-cell-target" class="py-1 pr-3 font-mono">{{ it.target }}</td>
            <td data-test="audit-cell-actor" class="py-1">{{ actorText(it.actor) }}</td>
          </tr>
          <tr v-if="expanded.has(it.id)" data-test="audit-details-row">
            <td colspan="4" class="py-1">
              <div class="mb-1 text-xs opacity-70">{{ t('admin.audit.detailsLabel') }}</div>
              <pre data-test="audit-details" class="overflow-auto rounded bg-neutral-100 p-2 text-xs">{{ detailsText(it.details) }}</pre>
            </td>
          </tr>
        </template>
      </tbody>
    </table>

    <button
      v-if="nextBefore !== null && !loadError"
      data-test="audit-load-more"
      class="rounded border px-3 py-1 text-sm disabled:opacity-50"
      :disabled="loading"
      @click="loadMore"
    >
      {{ t('admin.audit.loadMore') }}
    </button>
  </section>
</template>
