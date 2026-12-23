<script setup lang="ts">
// 管理台 · MCP 平台（issue #1237 切片 4；设计 `docs/design/mcp-platform.md` §6，契约 `docs/api/portal.md` §4.26）。
//
// 三个子 tab：服务器 / 授权矩阵 / 调用历史。判据：
//   ① 凭据**只写不读**：界面只有 已设置/未设置 + 一个 type=password 的输入框；提交后输入框清空，
//      任何地方都不显示也不回读值（后端同样只回 `has_value`）。
//   ② 启用闸不吞 409：`mcp_not_ready` 的 `details.reasons` 逐条翻成人话，并告诉人下一步做什么。
//   ③ 授权矩阵每次点击都是真请求（`PUT /api/admin/mcp/grants`），失败**回滚**并把错误写在表上方。
//   ④ 历史列表不带全文（后端如此），点行才 `GET /api/admin/mcp/logs/:id` 拉 request/response；
//      大文本默认折叠（`<details>`），不把一屏塞满。
//   ⑤ 历史占用是**逻辑数据大小**（`SUM(bytes)`），文案里说清楚，不冒充磁盘占用。
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import ModalShell from '../components/ModalShell.vue';
import { useAdminMcpStore } from '../stores/adminMcp';
import {
  MCP_PROTOCOLS,
  credentialDeclsOf,
  formatStamp,
  gateReasonsOf,
  grantKeySet,
  grantKey,
  humanBytes,
  isLargeText,
  type McpCredentialDecl,
  type McpCredential,
  type McpCallLog,
  type McpLogFilter,
  type McpServer,
} from '../lib/mcpPlatform';

const { t } = useI18n();
const store = useAdminMcpStore();

type Tab = 'servers' | 'grants' | 'history';
const tab = ref<Tab>('servers');
const TABS: readonly Tab[] = ['servers', 'grants', 'history'];

function switchTab(next: Tab): void {
  tab.value = next;
  if (next === 'grants' && !store.grantsLoaded && !store.grantsLoading) void store.loadGrants();
  if (next === 'history' && store.logs.length === 0 && !store.logsLoading) {
    // 历史页的角色下拉靠矩阵里的 `roles`（不另造一份列表）⇒ 没拉过就顺手拉一次。
    if (!store.grantsLoaded && !store.grantsLoading) void store.loadGrants();
    void applyLogFilters();
  }
}

// ── 服务器：选中 / 详情 ──────────────────────────────────────────────────────────
const selectedId = ref<string | null>(null);
const detail = computed(() => store.detail);

async function selectServer(row: McpServer): Promise<void> {
  selectedId.value = row.id;
  await store.loadServerDetail(row.id);
  await store.loadServerLogs(row.id, 10);
  if (store.serverLogsErr) void 0;
}

function isBusy(key: string): boolean {
  return store.busy === key;
}

const gateReasons = computed(() => (detail.value ? gateReasonsOf(detail.value) : []));

// ── 服务器：新建 / 编辑表单 ──────────────────────────────────────────────────────
interface ServerForm {
  mark: string;
  name: string;
  description: string;
  url: string;
  protocol: string;
  timeout_ms: number;
  credentials: McpCredentialDecl[];
}

const emptyForm = (): ServerForm => ({
  mark: '', name: '', description: '', url: '', protocol: 'auto', timeout_ms: 60000, credentials: [],
});

const formOpen = ref(false);
const formMode = ref<'create' | 'edit'>('create');
const form = ref<ServerForm>(emptyForm());
const formErr = ref<string | null>(null);
const formEditingId = ref<string | null>(null);

function openCreate(): void {
  formMode.value = 'create';
  form.value = emptyForm();
  formEditingId.value = null;
  formErr.value = null;
  formOpen.value = true;
}

async function openEdit(row: McpServer): Promise<void> {
  const err = await store.loadServerDetail(row.id);
  if (err) {
    store.serversErr = err;
    return;
  }
  const d = store.detail;
  if (!d || d.id !== row.id) return;
  selectedId.value = row.id;
  formMode.value = 'edit';
  formEditingId.value = row.id;
  form.value = {
    mark: d.mark,
    name: d.name,
    description: d.description ?? '',
    url: d.url,
    protocol: d.protocol,
    timeout_ms: d.timeout_ms,
    credentials: credentialDeclsOf(d),
  };
  formErr.value = null;
  formOpen.value = true;
}

function closeForm(): void {
  formOpen.value = false;
  formErr.value = null;
}

function addSlot(): void {
  // 新增槽：无 id（后端生成），value 可填（只写）。
  form.value.credentials.push({ target: '', required: false, description: '', value: '' });
}
function removeSlot(index: number): void {
  form.value.credentials.splice(index, 1);
}

async function submitForm(): Promise<void> {
  formErr.value = null;
  const payload = {
    mark: form.value.mark.trim(),
    name: form.value.name.trim(),
    description: form.value.description.trim(),
    url: form.value.url.trim(),
    protocol: form.value.protocol,
    timeout_ms: Number(form.value.timeout_ms),
    credentials: form.value.credentials.map((c) => {
      const decl: McpCredentialDecl = {
        target: c.target.trim(),
        required: c.required === true,
        description: (c.description ?? '').trim(),
      };
      // 已有槽带 id（后端据此对齐、保留值）；新增槽无 id。
      if (c.id) decl.id = c.id;
      // value 只写：只有用户输了非空串才提交（不提交空串/null，空代“不修改”）。
      if ((c.value ?? '') !== '') decl.value = c.value;
      return decl;
    }),
  };
  const err = formMode.value === 'create'
    ? await store.createServer(payload)
    : await store.updateServer(formEditingId.value ?? '', payload);
  if (err) {
    formErr.value = err;
    return;
  }
  formOpen.value = false;
  if (formMode.value === 'create' && store.detail) {
    const created = store.detail;
    selectedId.value = created.id;
    await store.loadServerLogs(created.id, 10);
  } else if (formEditingId.value) {
    await store.loadServerLogs(formEditingId.value, 10);
  }
}

// ── 服务器：启停 / 测试 / 刷新 / 删除 ───────────────────────────────────────────
const confirmDeleteId = ref<string | null>(null);

async function toggleEnabled(row: McpServer): Promise<void> {
  await store.setEnabled(row.id, !row.enabled);
  if (selectedId.value === row.id) await store.loadServerDetail(row.id);
}

async function runTest(row: McpServer): Promise<void> {
  await store.testServer(row.id);
}

async function runRefresh(row: McpServer): Promise<void> {
  await store.refreshTools(row.id);
}

async function confirmDelete(row: McpServer): Promise<void> {
  const err = await store.deleteServer(row.id);
  confirmDeleteId.value = null;
  if (!err && selectedId.value === row.id) {
    selectedId.value = null;
    store.detail = null;
    store.serverLogs = [];
  }
}

function testResultText(row: McpServer): string | null {
  const res = store.testResults[row.id];
  if (!res) return null;
  if (res.ok) {
    return t('admin.mcp.testResultOk', { latencyMs: res.latencyMs, toolCount: res.toolCount });
  }
  return t('admin.mcp.testResultFail', { errorCode: res.errorCode ?? 'unknown' });
}

function refreshResultText(row: McpServer): string | null {
  const res = store.refreshResults[row.id];
  if (!res) return null;
  if (res.ok) return t('admin.mcp.refreshResultOk', { count: res.count });
  return t('admin.mcp.refreshResultFail', { errorCode: res.errorCode ?? 'unknown' });
}

function lastCheckText(row: McpServer): string {
  if (!row.last_check_at) return t('admin.mcp.lastCheckNever');
  const when = formatStamp(row.last_check_at);
  if (row.last_check_ok) return t('admin.mcp.lastCheckOk', { when });
  return t('admin.mcp.lastCheckFail', { when, code: row.last_error_code ?? 'unknown' });
}

// ── 凭据只写弹窗 ────────────────────────────────────────────────────────────────
const credId = ref<string | null>(null);
const credTarget = ref('');
const credValue = ref('');
const credErr = ref<string | null>(null);
const credBusy = ref(false);

function openCredential(cred: McpCredential): void {
  // 弹窗标题用注入头 target（不露不透明 id）；值从空开始（只写不读，不回显）。
  credId.value = cred.id;
  credTarget.value = cred.target ?? '';
  credValue.value = '';
  credErr.value = null;
}

function closeCredential(): void {
  credId.value = null;
  credTarget.value = '';
  credValue.value = ''; // 关窗也清空：值绝不留在内存里过夜
  credErr.value = null;
}

async function submitCredential(): Promise<void> {
  const serverId = detail.value?.id ?? selectedId.value;
  const id = credId.value;
  if (!serverId || !id) return;
  const value = credValue.value;
  credValue.value = ''; // 提交后立刻清空（无论成败，输入框里都不再留值）
  if (value === '') {
    credErr.value = t('admin.mcp.credValueRequired');
    return;
  }
  credErr.value = null;
  credBusy.value = true;
  try {
    const err = await store.setCredential(serverId, id, value);
    if (err) {
      credErr.value = err;
      return;
    }
    credId.value = null;
    credTarget.value = '';
  } finally {
    credBusy.value = false;
  }
}

// 清除凭据值：不直接 DELETE，先开确认弹窗（标题用注入头 target，不露不透明 id/槽名）。
const credClearTarget = ref<{ id: string; target: string } | null>(null);
const credClearBusy = ref(false);

function openCredClear(cred: McpCredential): void {
  credClearTarget.value = { id: cred.id, target: cred.target ?? '' };
}

function closeCredClear(): void {
  if (credClearBusy.value) return;
  credClearTarget.value = null;
}

async function confirmClearCredential(): Promise<void> {
  const serverId = detail.value?.id ?? selectedId.value;
  const target = credClearTarget.value;
  if (!serverId || !target) return;
  credClearBusy.value = true;
  try {
    await store.clearCredential(serverId, target.id);
    credClearTarget.value = null;
  } finally {
    credClearBusy.value = false;
  }
}

// ── 授权矩阵 ────────────────────────────────────────────────────────────────────
const matrix = computed(() => store.matrix);
const grantedKeys = computed(() => grantKeySet(matrix.value.grants));

function isGranted(roleId: string, serverId: string): boolean {
  return grantedKeys.value.has(grantKey(roleId, serverId));
}

async function toggleGrant(roleId: string, serverId: string): Promise<void> {
  await store.setGrant(roleId, serverId, !isGranted(roleId, serverId));
}

// ── 调用历史 ────────────────────────────────────────────────────────────────────
const filters = ref<{ server_id: string; role_id: string; user_id: string; kind: string; outcome: string }>({
  server_id: '', role_id: '', user_id: '', kind: '', outcome: '',
});
const clearConfirm = ref<'all' | string | null>(null);

function activeLogFilter(before?: string): McpLogFilter {
  const f: McpLogFilter = {};
  if (filters.value.server_id) f.server_id = filters.value.server_id;
  if (filters.value.role_id) f.role_id = filters.value.role_id;
  if (filters.value.user_id.trim() !== '') f.user_id = filters.value.user_id.trim();
  if (filters.value.kind) f.kind = filters.value.kind;
  if (filters.value.outcome) f.outcome = filters.value.outcome;
  if (before) f.before = before;
  return f;
}

async function applyLogFilters(): Promise<void> {
  await store.loadLogs(activeLogFilter());
}

const lastLogCursor = computed(() => {
  const rows = store.logs;
  if (rows.length === 0) return null;
  return rows[rows.length - 1]?.created_at ?? null;
});

async function loadMoreLogs(): Promise<void> {
  const cursor = lastLogCursor.value;
  if (!cursor) return;
  await store.loadLogs(activeLogFilter(cursor), { append: true });
}

function logRowText(row: McpCallLog, key: 'server_mark' | 'role_name' | 'user_login' | 'kind' | 'tool' | 'outcome' | 'error_code'): string {
  const value = row[key];
  return typeof value === 'string' && value !== '' ? value : t('admin.mcp.logEmptyCell');
}

function logKindLabel(kind: string): string {
  return t(`admin.mcp.logKind.${kind}`, kind);
}
function logOutcomeLabel(outcome: string): string {
  return t(`admin.mcp.logOutcome.${outcome}`, outcome);
}

async function openLogDetail(row: McpCallLog): Promise<void> {
  await store.loadLogDetail(row.id);
}

async function clearLogs(serverId: string | null): Promise<void> {
  const deleted = await store.clearLogs(serverId, { onHistoryTab: true });
  clearConfirm.value = null;
  // 失败时不再重拉列表：重拉会把 `logsErr` 冲成 null，错误就看不见了（也不谎报清理成功）。
  if (deleted !== null) await applyLogFilters();
}

/** 历史占用：服务器列表里每台的 `history_bytes`（+ 合计）。 */
const occupancy = computed(() => store.servers.map((s) => ({ id: s.id, mark: s.mark, bytes: s.history_bytes })));
const totalBytes = computed(() => occupancy.value.reduce((sum, row) => sum + row.bytes, 0));

onMounted(() => {
  void store.loadServers();
});
</script>

<template>
  <section data-test="admin-mcp" class="grid gap-3">
    <header>
      <h2 class="text-lg font-medium">{{ t('admin.mcp.title') }}</h2>
      <p class="mt-1 text-xs text-black/60">{{ t('admin.mcp.intro') }}</p>
    </header>

    <div role="tablist" :aria-label="t('admin.mcp.tabsAria')" class="flex shrink-0 flex-wrap gap-1 border-b border-black/10 pb-1">
      <button
        v-for="name in TABS"
        :key="name"
        type="button"
        role="tab"
        :data-test="'mcp-tab-' + name"
        :aria-selected="tab === name"
        :class="tab === name
          ? 'rounded-t border-b-2 border-brand px-3 py-1 text-sm font-semibold text-brand'
          : 'rounded-t px-3 py-1 text-sm text-black/60 hover:bg-black/5 hover:text-black'"
        @click="switchTab(name)"
      >{{ t(`admin.mcp.tab.${name}`) }}</button>
    </div>

    <!-- ──────────────────────────── ① 服务器 ──────────────────────────── -->
    <div v-if="tab === 'servers'" class="grid gap-3" data-test="mcp-panel-servers">
      <div class="flex items-center gap-2">
        <button
          type="button"
          data-test="mcp-create-open"
          class="rounded border border-black/15 px-2 py-1 text-xs hover:bg-black/5"
          @click="openCreate"
        >{{ t('admin.mcp.createTitle') }}</button>
        <button
          type="button"
          data-test="mcp-servers-reload"
          class="rounded border border-black/15 px-2 py-1 text-xs hover:bg-black/5"
          @click="store.loadServers()"
        >{{ t('admin.mcp.reload') }}</button>
      </div>

      <p v-if="store.serversLoading" data-test="mcp-servers-loading" class="text-sm text-black/60" role="status">
        {{ t('admin.mcp.loading') }}
      </p>
      <p v-if="store.serversErr" data-test="mcp-error" class="syserr text-sm" role="alert">{{ store.serversErr }}</p>

      <table v-if="store.servers.length" data-test="mcp-servers-table" class="w-full border-collapse text-left text-sm">
        <thead>
          <tr class="text-xs text-black/55">
            <th class="py-1 pr-2">{{ t('admin.mcp.colMark') }}</th>
            <th class="py-1 pr-2">{{ t('admin.mcp.colName') }}</th>
            <th class="py-1 pr-2">{{ t('admin.mcp.colDescription') }}</th>
            <th class="py-1 pr-2">{{ t('admin.mcp.colUrl') }}</th>
            <th class="py-1 pr-2">{{ t('admin.mcp.colEnabled') }}</th>
            <th class="py-1 pr-2">{{ t('admin.mcp.colToolCount') }}</th>
            <th class="py-1 pr-2">{{ t('admin.mcp.colGrantedRoles') }}</th>
            <th class="py-1 pr-2">{{ t('admin.mcp.colLastCheck') }}</th>
            <th class="py-1 pr-2">{{ t('admin.mcp.colHistoryBytes') }}</th>
            <th class="py-1 pr-2">{{ t('admin.mcp.colActions') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in store.servers"
            :key="row.id"
            data-test="mcp-server-row"
            :data-server-id="row.id"
            :data-server-mark="row.mark"
            :class="selectedId === row.id ? 'bg-brand/5' : ''"
          >
            <td class="py-1 pr-2 font-mono" data-test="row-mark">{{ row.mark }}</td>
            <td class="py-1 pr-2" data-test="row-name">{{ row.name }}</td>
            <td class="py-1 pr-2 text-xs text-black/70" data-test="row-description">{{ row.description }}</td>
            <td class="py-1 pr-2 font-mono text-xs" data-test="row-url">{{ row.url }}</td>
            <td class="py-1 pr-2" data-test="row-enabled">
              {{ row.enabled ? t('admin.mcp.enabled') : t('admin.mcp.disabled') }}
            </td>
            <td class="py-1 pr-2 font-mono" data-test="row-tool-count">{{ row.tool_count }}</td>
            <td class="py-1 pr-2 font-mono" data-test="row-granted">{{ row.granted_role_count }}</td>
            <td class="py-1 pr-2 text-xs" data-test="row-last-check">{{ lastCheckText(row) }}</td>
            <td class="py-1 pr-2 font-mono text-xs" data-test="row-history-bytes">{{ humanBytes(row.history_bytes) }}</td>
            <td class="py-1 pr-2">
              <div class="flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  :data-test="'select-' + row.id"
                  class="rounded border border-black/15 px-2 py-0.5 text-xs hover:bg-black/5"
                  @click="selectServer(row)"
                >{{ t('admin.mcp.detail') }}</button>
                <button
                  type="button"
                  :data-test="'edit-' + row.id"
                  class="rounded border border-black/15 px-2 py-0.5 text-xs hover:bg-black/5"
                  @click="openEdit(row)"
                >{{ t('admin.mcp.edit') }}</button>
                <button
                  type="button"
                  :data-test="'toggle-' + row.id"
                  class="rounded border border-black/15 px-2 py-0.5 text-xs hover:bg-black/5 disabled:opacity-50"
                  :disabled="isBusy(`enabled:${row.id}`)"
                  @click="toggleEnabled(row)"
                >{{ row.enabled ? t('admin.mcp.disable') : t('admin.mcp.enable') }}</button>
                <button
                  type="button"
                  :data-test="'test-' + row.id"
                  class="rounded border border-black/15 px-2 py-0.5 text-xs hover:bg-black/5 disabled:opacity-50"
                  :disabled="isBusy(`test:${row.id}`)"
                  @click="runTest(row)"
                >{{ t('admin.mcp.test') }}</button>
                <button
                  type="button"
                  :data-test="'refresh-' + row.id"
                  class="rounded border border-black/15 px-2 py-0.5 text-xs hover:bg-black/5 disabled:opacity-50"
                  :disabled="isBusy(`refresh:${row.id}`)"
                  @click="runRefresh(row)"
                >{{ t('admin.mcp.refresh') }}</button>
                <button
                  type="button"
                  :data-test="'delete-' + row.id"
                  class="rounded border border-red-300 px-2 py-0.5 text-xs text-red-700 hover:bg-red-50"
                  @click="confirmDeleteId = row.id"
                >{{ t('admin.mcp.del') }}</button>
              </div>
              <p v-if="testResultText(row)" :data-test="'test-result-' + row.id" class="mt-1 text-xs text-black/70" role="status">
                {{ testResultText(row) }}
              </p>
              <p v-if="refreshResultText(row)" :data-test="'refresh-result-' + row.id" class="mt-1 text-xs text-black/70" role="status">
                {{ refreshResultText(row) }}
              </p>
              <!-- 删除确认：两步，不弹窗（表里就地确认） -->
              <div
                v-if="confirmDeleteId === row.id"
                :data-test="'delete-confirm-' + row.id"
                class="mt-1 grid gap-1 rounded border border-red-300 bg-red-50 p-1.5 text-xs"
                role="dialog"
              >
                <span>{{ t('admin.mcp.confirmDeleteHint', { mark: row.mark }) }}</span>
                <div class="flex gap-1">
                  <button
                    type="button"
                    :data-test="'delete-confirm-yes-' + row.id"
                    class="rounded border border-red-400 bg-white px-2 py-0.5 text-red-700 hover:bg-red-100"
                    @click="confirmDelete(row)"
                  >{{ t('admin.mcp.confirmDelete') }}</button>
                  <button
                    type="button"
                    :data-test="'delete-confirm-no-' + row.id"
                    class="rounded border border-black/15 bg-white px-2 py-0.5 hover:bg-black/5"
                    @click="confirmDeleteId = null"
                  >{{ t('admin.mcp.cancel') }}</button>
                </div>
              </div>
            </td>
          </tr>
        </tbody>
      </table>

      <p v-else-if="!store.serversLoading && !store.serversErr" data-test="mcp-servers-empty" class="text-sm text-black/60">
        {{ t('admin.mcp.empty') }}
      </p>

      <!-- 详情区 -->
      <section v-if="selectedId || detail" data-test="mcp-detail" class="grid gap-2 rounded-md border border-black/10 p-3">
        <h3 class="text-sm font-semibold">{{ t('admin.mcp.detailTitle') }}</h3>
        <p v-if="store.detailLoading" data-test="mcp-detail-loading" class="text-sm text-black/60" role="status">
          {{ t('admin.mcp.loading') }}
        </p>
        <p v-if="store.detailErr" data-test="mcp-detail-error" class="syserr text-sm" role="alert">{{ store.detailErr }}</p>

        <template v-if="detail">
          <dl class="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-sm">
            <dt class="text-black/55">{{ t('admin.mcp.colMark') }}</dt>
            <dd class="font-mono" data-test="detail-mark">{{ detail.mark }}</dd>
            <dt class="text-black/55">{{ t('admin.mcp.colName') }}</dt>
            <dd data-test="detail-name">{{ detail.name }}</dd>
            <dt class="text-black/55">{{ t('admin.mcp.colDescription') }}</dt>
            <dd data-test="detail-description">{{ detail.description }}</dd>
            <dt class="text-black/55">{{ t('admin.mcp.colUrl') }}</dt>
            <dd class="font-mono text-xs" data-test="detail-url">{{ detail.url }}</dd>
            <dt class="text-black/55">{{ t('admin.mcp.formProtocol') }}</dt>
            <dd class="font-mono" data-test="detail-protocol">{{ detail.protocol }}</dd>
            <dt class="text-black/55">{{ t('admin.mcp.formTimeout') }}</dt>
            <dd class="font-mono" data-test="detail-timeout">{{ detail.timeout_ms }} ms</dd>
            <dt class="text-black/55">{{ t('admin.mcp.colHistoryBytes') }}</dt>
            <dd class="font-mono" data-test="detail-history-bytes">{{ humanBytes(detail.history_bytes) }}</dd>
            <dt class="text-black/55">{{ t('admin.mcp.toolsCacheAt') }}</dt>
            <dd class="font-mono text-xs" data-test="detail-tools-cache-at">{{ formatStamp(detail.tools_cache_at) }}</dd>
          </dl>

          <!-- 启用闸提示 -->
          <div data-test="mcp-gate-hint" class="rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900">
            <p v-if="gateReasons.length === 0" data-test="gate-ready">{{ t('admin.mcp.gateReady') }}</p>
            <template v-else>
              <p class="font-semibold">{{ t('admin.mcp.gateTitle') }}</p>
              <ul class="ml-4 list-disc">
                <li v-for="reason in gateReasons" :key="reason" :data-test="'gate-reason-' + reason">
                  {{ t(`admin.mcp.gateReason.${reason}`) }}
                </li>
              </ul>
              <p class="mt-1">{{ t('admin.mcp.gateActionHint') }}</p>
            </template>
          </div>

          <!-- 凭据槽（只写不读） -->
          <div class="grid gap-1">
            <h4 class="text-sm font-semibold">{{ t('admin.mcp.credTitle') }}</h4>
            <p v-if="(detail.credentials ?? []).length === 0" data-test="cred-empty" class="text-xs text-black/60">
              {{ t('admin.mcp.credEmpty') }}
            </p>
            <table v-else data-test="cred-table" class="w-full border-collapse text-left text-sm">
              <thead>
                <tr class="text-xs text-black/55">
                  <th class="py-1 pr-2">{{ t('admin.mcp.slotTarget') }}</th>
                  <th class="py-1 pr-2">{{ t('admin.mcp.slotRequired') }}</th>
                  <th class="py-1 pr-2">{{ t('admin.mcp.slotDescription') }}</th>
                  <th class="py-1 pr-2">{{ t('admin.mcp.credState') }}</th>
                  <th class="py-1 pr-2">{{ t('admin.mcp.colActions') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="cred in detail.credentials ?? []" :key="cred.id" data-test="cred-row" :data-cred-id="cred.id">
                  <td class="py-1 pr-2 font-mono text-xs" data-test="cred-target">{{ cred.target }}</td>
                  <td class="py-1 pr-2 text-xs">{{ cred.required ? t('admin.mcp.yes') : t('admin.mcp.no') }}</td>
                  <td class="py-1 pr-2 text-xs">{{ cred.description }}</td>
                  <td class="py-1 pr-2 text-xs" data-test="cred-state">
                    {{ cred.has_value ? t('admin.mcp.credSet') : t('admin.mcp.credUnset') }}
                  </td>
                  <td class="py-1 pr-2">
                    <div class="flex items-center gap-1">
                      <button
                        type="button"
                        :data-test="'cred-set-' + cred.id"
                        class="rounded border border-black/15 px-2 py-0.5 text-xs hover:bg-black/5"
                        @click="openCredential(cred)"
                      >{{ t('admin.mcp.credSetBtn') }}</button>
                      <button
                        type="button"
                        :data-test="'cred-clear-' + cred.id"
                        class="rounded border border-red-300 px-2 py-0.5 text-xs text-red-700 hover:bg-red-50"
                        :disabled="isBusy(`cred:${detail.id}:${cred.id}`)"
                        @click="openCredClear(cred)"
                      >{{ t('admin.mcp.credClearBtn') }}</button>
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <!-- 工具清单 -->
          <div class="grid gap-1">
            <h4 class="text-sm font-semibold">
              {{ t('admin.mcp.toolsTitle') }}
              <span class="ml-1 font-mono text-xs text-black/55" data-test="detail-tool-count">{{ detail.tool_count }}</span>
            </h4>
            <p v-if="(detail.tools ?? []).length === 0" data-test="tools-empty" class="text-xs text-black/60">
              {{ t('admin.mcp.toolsEmpty') }}
            </p>
            <div v-else data-test="tool-list" class="grid gap-1">
              <details v-for="tool in detail.tools ?? []" :key="tool.name" data-test="tool-item" class="rounded border border-black/10 p-1.5">
                <summary class="cursor-pointer text-sm">
                  <span class="font-mono" data-test="tool-name">{{ tool.name }}</span>
                  <span class="ml-2 text-xs text-black/60" data-test="tool-description">{{ tool.description ?? '' }}</span>
                </summary>
                <pre class="mt-1 max-h-48 overflow-auto rounded bg-black/5 p-1.5 text-xs" data-test="tool-schema">{{ JSON.stringify(tool.inputSchema ?? {}, null, 2) }}</pre>
              </details>
            </div>
          </div>

          <!-- 该服务器最近的历史 + 清理 -->
          <div class="grid gap-1">
            <div class="flex items-center gap-2">
              <h4 class="text-sm font-semibold">{{ t('admin.mcp.serverHistoryTitle') }}</h4>
              <span class="font-mono text-xs text-black/55" data-test="detail-history-bytes-2">{{ humanBytes(detail.history_bytes) }}（{{ t('admin.mcp.logicalSizeNote') }}）</span>
              <button
                type="button"
                data-test="clear-server-logs"
                class="rounded border border-red-300 px-2 py-0.5 text-xs text-red-700 hover:bg-red-50"
                @click="clearLogs(detail.id)"
              >{{ t('admin.mcp.clearServerLogs') }}</button>
            </div>
            <p v-if="store.serverLogsErr" data-test="server-logs-error" class="syserr text-sm" role="alert">{{ store.serverLogsErr }}</p>
            <p v-if="store.serverLogsLoading" data-test="server-logs-loading" class="text-xs text-black/60" role="status">
              {{ t('admin.mcp.loading') }}
            </p>
            <p v-else-if="store.serverLogs.length === 0" data-test="server-logs-empty" class="text-xs text-black/60">
              {{ t('admin.mcp.serverHistoryEmpty') }}
            </p>
            <table v-else data-test="server-logs-table" class="w-full border-collapse text-left text-xs">
              <thead>
                <tr class="text-black/55">
                  <th class="py-1 pr-2">{{ t('admin.mcp.colTime') }}</th>
                  <th class="py-1 pr-2">{{ t('admin.mcp.colKind') }}</th>
                  <th class="py-1 pr-2">{{ t('admin.mcp.colTool') }}</th>
                  <th class="py-1 pr-2">{{ t('admin.mcp.colOutcome') }}</th>
                  <th class="py-1 pr-2">{{ t('admin.mcp.colDuration') }}</th>
                  <th class="py-1 pr-2">{{ t('admin.mcp.colBytes') }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="log in store.serverLogs" :key="log.id" data-test="server-log-row">
                  <td class="py-1 pr-2 font-mono">{{ formatStamp(log.created_at) }}</td>
                  <td class="py-1 pr-2">{{ logKindLabel(log.kind) }}</td>
                  <td class="py-1 pr-2 font-mono">{{ logRowText(log, 'tool') }}</td>
                  <td class="py-1 pr-2">{{ logOutcomeLabel(log.outcome) }}</td>
                  <td class="py-1 pr-2 font-mono">{{ log.duration_ms ?? '—' }}</td>
                  <td class="py-1 pr-2 font-mono">{{ humanBytes(log.bytes) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </section>
    </div>

    <!-- ──────────────────────────── ② 授权矩阵 ──────────────────────────── -->
    <div v-if="tab === 'grants'" class="grid gap-2" data-test="mcp-panel-grants">
      <p data-test="grants-hint" class="text-xs text-black/60">{{ t('admin.mcp.grantsHint') }}</p>
      <p v-if="store.grantsLoading" data-test="grants-loading" class="text-sm text-black/60" role="status">
        {{ t('admin.mcp.loading') }}
      </p>
      <p v-if="store.grantsErr" data-test="grants-error" class="syserr text-sm" role="alert">{{ store.grantsErr }}</p>

      <p v-if="matrix.roles.length === 0 || matrix.servers.length === 0" data-test="grants-empty" class="text-sm text-black/60">
        {{ t('admin.mcp.grantsEmpty') }}
      </p>

      <table v-else data-test="grants-table" class="w-full border-collapse text-left text-sm">
        <thead>
          <tr class="text-xs text-black/55">
            <th class="py-1 pr-2">{{ t('admin.mcp.grantsRoleCol') }}</th>
            <th v-for="server in matrix.servers" :key="server.id" class="py-1 pr-2" :data-test="'grants-col-' + server.id">
              <span class="font-mono">{{ server.mark }}</span>
              <span class="ml-1 text-black/70">{{ server.name }}</span>
              <span v-if="!server.enabled" class="ml-1 text-amber-700" :data-test="'grants-col-disabled-' + server.id">
                （{{ t('admin.mcp.grantsServerDisabled') }}）
              </span>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="role in matrix.roles" :key="role.id" data-test="grant-row" :data-role-id="role.id">
            <td class="py-1 pr-2">
              <span class="font-mono" data-test="grant-role-name">{{ role.name }}</span>
              <span class="ml-1 text-xs text-black/70">{{ role.display_name }}</span>
              <span v-if="role.is_admin" data-test="grant-role-admin" class="ml-1 rounded bg-brand/10 px-1 text-xs text-brand">
                {{ t('admin.mcp.grantsAdminBadge') }}
              </span>
            </td>
            <td v-for="server in matrix.servers" :key="server.id" class="py-1 pr-2">
              <input
                type="checkbox"
                :data-test="'grant-' + role.id + '-' + server.id"
                :checked="isGranted(role.id, server.id)"
                :aria-label="t('admin.mcp.grantCellAria', { role: role.name, server: server.mark })"
                @change="toggleGrant(role.id, server.id)"
              >
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- ──────────────────────────── ③ 调用历史 ──────────────────────────── -->
    <div v-if="tab === 'history'" class="grid gap-2" data-test="mcp-panel-history">
      <div class="flex flex-wrap items-end gap-2 text-xs">
        <label class="flex flex-col gap-0.5">
          <span class="text-black/55">{{ t('admin.mcp.filterServer') }}</span>
          <select v-model="filters.server_id" data-test="log-filter-server" class="rounded border border-black/15 px-1 py-0.5">
            <option value="">{{ t('admin.mcp.filterAll') }}</option>
            <option v-for="s in store.servers" :key="s.id" :value="s.id">{{ s.mark }}</option>
          </select>
        </label>
        <label class="flex flex-col gap-0.5">
          <span class="text-black/55">{{ t('admin.mcp.filterRole') }}</span>
          <select v-model="filters.role_id" data-test="log-filter-role" class="rounded border border-black/15 px-1 py-0.5">
            <option value="">{{ t('admin.mcp.filterAll') }}</option>
            <option v-for="r in matrix.roles" :key="r.id" :value="r.id">{{ r.name }}</option>
          </select>
        </label>
        <label class="flex flex-col gap-0.5">
          <span class="text-black/55">{{ t('admin.mcp.filterUser') }}</span>
          <input
            v-model="filters.user_id"
            data-test="log-filter-user"
            :placeholder="t('admin.mcp.filterUserPlaceholder')"
            class="w-40 rounded border border-black/15 px-1 py-0.5"
          >
        </label>
        <label class="flex flex-col gap-0.5">
          <span class="text-black/55">{{ t('admin.mcp.colKind') }}</span>
          <select v-model="filters.kind" data-test="log-filter-kind" class="rounded border border-black/15 px-1 py-0.5">
            <option value="">{{ t('admin.mcp.filterAll') }}</option>
            <option value="call">{{ t('admin.mcp.logKind.call') }}</option>
            <option value="tools_list">{{ t('admin.mcp.logKind.tools_list') }}</option>
            <option value="test">{{ t('admin.mcp.logKind.test') }}</option>
          </select>
        </label>
        <label class="flex flex-col gap-0.5">
          <span class="text-black/55">{{ t('admin.mcp.colOutcome') }}</span>
          <select v-model="filters.outcome" data-test="log-filter-outcome" class="rounded border border-black/15 px-1 py-0.5">
            <option value="">{{ t('admin.mcp.filterAll') }}</option>
            <option value="ok">{{ t('admin.mcp.logOutcome.ok') }}</option>
            <option value="error">{{ t('admin.mcp.logOutcome.error') }}</option>
          </select>
        </label>
        <button
          type="button"
          data-test="log-filter-apply"
          class="rounded border border-black/15 px-2 py-1 hover:bg-black/5"
          @click="applyLogFilters"
        >{{ t('admin.mcp.filterApply') }}</button>
      </div>

      <!-- 历史占用 + 清理（按服务器 / 全局） -->
      <div data-test="log-occupancy" class="grid gap-1 rounded border border-black/10 p-2 text-xs">
        <div class="flex items-center gap-2">
          <span class="font-semibold">{{ t('admin.mcp.occupancyTitle') }}</span>
          <span class="font-mono" data-test="log-total-bytes">{{ humanBytes(totalBytes) }}</span>
          <span class="text-black/55">{{ t('admin.mcp.logicalSizeNote') }}</span>
          <button
            type="button"
            data-test="logs-clear-all"
            class="ml-auto rounded border border-red-300 px-2 py-0.5 text-red-700 hover:bg-red-50"
            @click="clearConfirm = 'all'"
          >{{ t('admin.mcp.clearAllLogs') }}</button>
        </div>
        <div class="flex flex-wrap gap-2">
          <span v-for="row in occupancy" :key="row.id" :data-test="'occupancy-' + row.id" class="flex items-center gap-1">
            <span class="font-mono">{{ row.mark }}</span>
            <span class="font-mono">{{ humanBytes(row.bytes) }}</span>
            <button
              type="button"
              :data-test="'clear-server-logs-' + row.id"
              class="rounded border border-red-200 px-1 text-red-700 hover:bg-red-50"
              @click="clearConfirm = row.id"
            >{{ t('admin.mcp.clear') }}</button>
          </span>
        </div>
        <div
          v-if="clearConfirm !== null"
          data-test="logs-clear-confirm"
          class="flex flex-wrap items-center gap-2 rounded border border-red-300 bg-red-50 p-1.5"
          role="dialog"
        >
          <span>{{ clearConfirm === 'all' ? t('admin.mcp.clearAllConfirm') : t('admin.mcp.clearServerConfirm') }}</span>
          <button
            type="button"
            data-test="logs-clear-confirm-yes"
            class="rounded border border-red-400 bg-white px-2 py-0.5 text-red-700 hover:bg-red-100"
            @click="clearLogs(clearConfirm === 'all' ? null : clearConfirm)"
          >{{ t('admin.mcp.confirmDelete') }}</button>
          <button
            type="button"
            data-test="logs-clear-confirm-no"
            class="rounded border border-black/15 bg-white px-2 py-0.5 hover:bg-black/5"
            @click="clearConfirm = null"
          >{{ t('admin.mcp.cancel') }}</button>
        </div>
        <p v-if="store.lastCleared !== null" data-test="logs-cleared-count" class="text-emerald-700" role="status">
          {{ t('admin.mcp.clearedCount', { count: store.lastCleared }) }}
        </p>
      </div>

      <p v-if="store.logsErr" data-test="logs-error" class="syserr text-sm" role="alert">{{ store.logsErr }}</p>
      <p v-if="store.logsLoading && store.logs.length === 0" data-test="logs-loading" class="text-sm text-black/60" role="status">
        {{ t('admin.mcp.loading') }}
      </p>
      <p v-else-if="store.logs.length === 0" data-test="logs-empty" class="text-sm text-black/60">
        {{ t('admin.mcp.logsEmpty') }}
      </p>

      <table v-if="store.logs.length" data-test="logs-table" class="w-full border-collapse text-left text-sm">
        <thead>
          <tr class="text-xs text-black/55">
            <th class="py-1 pr-2">{{ t('admin.mcp.colTime') }}</th>
            <th class="py-1 pr-2">{{ t('admin.mcp.colServer') }}</th>
            <th class="py-1 pr-2">{{ t('admin.mcp.colRole') }}</th>
            <th class="py-1 pr-2">{{ t('admin.mcp.colUser') }}</th>
            <th class="py-1 pr-2">{{ t('admin.mcp.colKind') }}</th>
            <th class="py-1 pr-2">{{ t('admin.mcp.colTool') }}</th>
            <th class="py-1 pr-2">{{ t('admin.mcp.colOutcome') }}</th>
            <th class="py-1 pr-2">{{ t('admin.mcp.colDuration') }}</th>
            <th class="py-1 pr-2">{{ t('admin.mcp.colBytes') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in store.logs"
            :key="row.id"
            data-test="log-row"
            :data-log-id="row.id"
            class="cursor-pointer hover:bg-black/5"
            @click="openLogDetail(row)"
          >
            <td class="py-1 pr-2 font-mono text-xs" data-test="log-time">{{ formatStamp(row.created_at) }}</td>
            <td class="py-1 pr-2 font-mono" data-test="log-server">{{ logRowText(row, 'server_mark') }}</td>
            <td class="py-1 pr-2" data-test="log-role">{{ logRowText(row, 'role_name') }}</td>
            <td class="py-1 pr-2" data-test="log-user">{{ logRowText(row, 'user_login') }}</td>
            <td class="py-1 pr-2" data-test="log-kind">{{ logKindLabel(row.kind) }}</td>
            <td class="py-1 pr-2 font-mono text-xs" data-test="log-tool">{{ logRowText(row, 'tool') }}</td>
            <td class="py-1 pr-2" data-test="log-outcome">
              {{ logOutcomeLabel(row.outcome) }}<span v-if="row.error_code" class="ml-1 font-mono text-xs text-red-700">{{ row.error_code }}</span>
            </td>
            <td class="py-1 pr-2 font-mono text-xs" data-test="log-duration">{{ row.duration_ms ?? '—' }}</td>
            <td class="py-1 pr-2 font-mono text-xs" data-test="log-bytes">{{ humanBytes(row.bytes) }}</td>
          </tr>
        </tbody>
      </table>

      <button
        v-if="store.logs.length > 0 && lastLogCursor"
        type="button"
        data-test="logs-load-more"
        class="justify-self-start rounded border border-black/15 px-2 py-1 text-xs hover:bg-black/5 disabled:opacity-50"
        :disabled="store.logsLoading"
        @click="loadMoreLogs"
      >{{ t('admin.mcp.loadMore') }}</button>
    </div>

    <!-- ──────────────────────────── 新建 / 编辑表单 ──────────────────────────── -->
    <ModalShell
      v-if="formOpen"
      :label="formMode === 'create' ? t('admin.mcp.createTitle') : t('admin.mcp.editTitle')"
      dialog-class="md:w-[52rem] max-md:w-full max-w-[95vw] max-h-[85vh] overflow-auto"
      @close="closeForm"
    >
      <div data-test="mcp-form" class="grid gap-2 p-4 text-sm">
        <h3 class="text-base font-semibold">
          {{ formMode === 'create' ? t('admin.mcp.createTitle') : t('admin.mcp.editTitle') }}
        </h3>
        <p v-if="formErr" data-test="mcp-form-error" class="syserr text-sm" role="alert">{{ formErr }}</p>

        <label class="grid gap-0.5 text-xs">
          <span class="text-black/55">{{ t('admin.mcp.formMark') }}</span>
          <input v-model="form.mark" data-test="form-mark" class="rounded border border-black/15 px-2 py-1 font-mono">
        </label>
        <label class="grid gap-0.5 text-xs">
          <span class="text-black/55">{{ t('admin.mcp.formName') }}</span>
          <input v-model="form.name" data-test="form-name" class="rounded border border-black/15 px-2 py-1">
        </label>
        <label class="grid gap-0.5 text-xs">
          <span class="text-black/55">{{ t('admin.mcp.formDescription') }}</span>
          <textarea v-model="form.description" data-test="form-description" rows="2" class="rounded border border-black/15 px-2 py-1"></textarea>
        </label>
        <label class="grid gap-0.5 text-xs">
          <span class="text-black/55">{{ t('admin.mcp.formUrl') }}</span>
          <input v-model="form.url" data-test="form-url" class="rounded border border-black/15 px-2 py-1 font-mono">
        </label>
        <div class="grid grid-cols-2 gap-2">
          <label class="grid gap-0.5 text-xs">
            <span class="text-black/55">{{ t('admin.mcp.formProtocol') }}</span>
            <select v-model="form.protocol" data-test="form-protocol" class="rounded border border-black/15 px-2 py-1">
              <option v-for="p in MCP_PROTOCOLS" :key="p" :value="p">{{ p }}</option>
            </select>
          </label>
          <label class="grid gap-0.5 text-xs">
            <span class="text-black/55">{{ t('admin.mcp.formTimeout') }}</span>
            <input v-model.number="form.timeout_ms" data-test="form-timeout" type="number" class="rounded border border-black/15 px-2 py-1 font-mono">
          </label>
        </div>

        <div class="grid gap-1">
          <div class="flex items-center gap-2">
            <span class="text-xs text-black/55">{{ t('admin.mcp.formCredentials') }}</span>
            <button
              type="button"
              data-test="form-add-slot"
              class="rounded border border-black/15 px-2 py-0.5 text-xs hover:bg-black/5"
              @click="addSlot"
            >{{ t('admin.mcp.addSlot') }}</button>
          </div>
          <p class="text-xs text-black/50">{{ t('admin.mcp.slotNameImmutable') }}</p>
          <div
            v-for="(cred, index) in form.credentials"
            :key="index"
            data-test="form-slot-row"
            :data-existing="cred.id ? 'true' : 'false'"
            class="grid grid-cols-1 gap-2 rounded border border-black/10 p-2 sm:grid-cols-2"
          >
            <label class="grid gap-0.5 text-xs">
              <span class="text-black/55">{{ t('admin.mcp.slotTarget') }}</span>
              <input
                v-model="cred.target"
                :data-test="'form-slot-target-' + index"
                :placeholder="t('admin.mcp.slotTarget')"
                class="rounded border border-black/15 px-1 py-0.5 font-mono text-xs"
              >
            </label>
            <label class="grid gap-0.5 text-xs">
              <span class="text-black/55">{{ t('admin.mcp.slotValueLabel') }}</span>
              <input
                v-model="cred.value"
                type="password"
                autocomplete="new-password"
                :data-test="'form-slot-value-' + index"
                :placeholder="cred.id ? t('admin.mcp.slotValueKeep') : ''"
                class="rounded border border-black/15 px-1 py-0.5 font-mono text-xs"
              >
            </label>
            <label class="grid gap-0.5 text-xs sm:col-span-2">
              <span class="text-black/55">{{ t('admin.mcp.slotDescription') }}</span>
              <input
                v-model="cred.description"
                :data-test="'form-slot-description-' + index"
                :placeholder="t('admin.mcp.slotDescription')"
                class="rounded border border-black/15 px-1 py-0.5 text-xs"
              >
            </label>
            <div class="flex items-center justify-between sm:col-span-2">
              <label class="flex items-center gap-1 text-xs">
                <input v-model="cred.required" :data-test="'form-slot-required-' + index" type="checkbox">
                {{ t('admin.mcp.slotRequired') }}
              </label>
              <button
                type="button"
                :data-test="'form-slot-remove-' + index"
                class="rounded border border-red-300 px-1 py-0.5 text-xs text-red-700 hover:bg-red-50"
                @click="removeSlot(index)"
              >{{ t('admin.mcp.removeSlot') }}</button>
            </div>
          </div>
        </div>

        <div class="mt-1 flex justify-end gap-2">
          <button
            type="button"
            data-test="mcp-form-cancel"
            class="rounded border border-black/15 px-3 py-1 text-xs hover:bg-black/5"
            @click="closeForm"
          >{{ t('admin.mcp.cancel') }}</button>
          <button
            type="button"
            data-test="mcp-form-submit"
            class="rounded bg-brand px-3 py-1 text-xs font-semibold text-white hover:bg-brand/90 disabled:opacity-50"
            :disabled="store.busy !== null"
            @click="submitForm"
          >{{ t('admin.mcp.save') }}</button>
        </div>
      </div>
    </ModalShell>

    <!-- ──────────────────────────── 凭据值（只写）──────────────────────────── -->
    <ModalShell
      v-if="credId !== null"
      :label="t('admin.mcp.credModalTitle', { target: credTarget })"
      dialog-class="md:w-[26rem]"
      @close="closeCredential"
    >
      <div data-test="cred-modal" class="grid gap-2 p-4 text-sm">
        <h3 data-test="cred-modal-title" class="text-base font-semibold">{{ t('admin.mcp.credModalTitle', { target: credTarget }) }}</h3>
        <p class="text-xs text-black/60">{{ t('admin.mcp.credModalHint') }}</p>
        <p v-if="credErr" data-test="cred-modal-error" class="syserr text-sm" role="alert">{{ credErr }}</p>
        <label class="grid gap-0.5 text-xs">
          <span class="text-black/55">{{ t('admin.mcp.credValueLabel') }}</span>
          <input
            v-model="credValue"
            data-test="cred-value-input"
            type="password"
            autocomplete="new-password"
            class="rounded border border-black/15 px-2 py-1 font-mono"
          >
        </label>
        <div class="flex justify-end gap-2">
          <button
            type="button"
            data-test="cred-modal-cancel"
            class="rounded border border-black/15 px-3 py-1 text-xs hover:bg-black/5"
            @click="closeCredential"
          >{{ t('admin.mcp.cancel') }}</button>
          <button
            type="button"
            data-test="cred-value-submit"
            class="rounded bg-brand px-3 py-1 text-xs font-semibold text-white hover:bg-brand/90 disabled:opacity-50"
            :disabled="credBusy"
            @click="submitCredential"
          >{{ t('admin.mcp.save') }}</button>
        </div>
      </div>
    </ModalShell>

    <!-- ──────────────────────── 清除凭据值确认 ──────────────────────── -->
    <ModalShell
      v-if="credClearTarget !== null"
      :label="t('admin.mcp.credClearModalTitle', { target: credClearTarget.target })"
      dialog-class="md:w-[26rem]"
      @close="closeCredClear"
    >
      <div data-test="cred-clear-modal" class="grid gap-2 p-4 text-sm">
        <h3 data-test="cred-clear-modal-title" class="text-base font-semibold">{{ t('admin.mcp.credClearModalTitle', { target: credClearTarget.target }) }}</h3>
        <p class="text-xs text-black/60">{{ t('admin.mcp.credClearModalHint') }}</p>
        <div class="flex justify-end gap-2">
          <button
            type="button"
            data-test="cred-clear-cancel"
            class="rounded border border-black/15 px-3 py-1 text-xs hover:bg-black/5 disabled:opacity-50"
            :disabled="credClearBusy"
            @click="closeCredClear"
          >{{ t('admin.mcp.cancel') }}</button>
          <button
            type="button"
            data-test="cred-clear-confirm"
            class="rounded bg-red-600 px-3 py-1 text-xs font-semibold text-white hover:bg-red-700 disabled:opacity-50"
            :disabled="credClearBusy"
            @click="confirmClearCredential"
          >{{ t('admin.mcp.credClearConfirm') }}</button>
        </div>
      </div>
    </ModalShell>

    <!-- ──────────────────────────── 调用历史详情 ──────────────────────────── -->
    <ModalShell
      v-if="store.logDetail !== null || store.logDetailLoading || store.logDetailErr !== null"
      :label="t('admin.mcp.logDetailTitle')"
      dialog-class="md:w-[46rem] max-h-[85vh] overflow-auto"
      @close="store.clearLogDetail()"
    >
      <div data-test="log-detail-modal" class="grid gap-2 p-4 text-sm">
        <h3 class="text-base font-semibold">{{ t('admin.mcp.logDetailTitle') }}</h3>
        <p v-if="store.logDetailLoading" data-test="log-detail-loading" class="text-black/60" role="status">
          {{ t('admin.mcp.loading') }}
        </p>
        <p v-if="store.logDetailErr" data-test="log-detail-error" class="syserr" role="alert">{{ store.logDetailErr }}</p>
        <template v-if="store.logDetail">
          <dl class="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-xs">
            <dt class="text-black/55">{{ t('admin.mcp.colTime') }}</dt>
            <dd class="font-mono" data-test="log-detail-time">{{ formatStamp(store.logDetail.created_at) }}</dd>
            <dt class="text-black/55">{{ t('admin.mcp.colServer') }}</dt>
            <dd class="font-mono">{{ logRowText(store.logDetail, 'server_mark') }}</dd>
            <dt class="text-black/55">{{ t('admin.mcp.colKind') }}</dt>
            <dd>{{ logKindLabel(store.logDetail.kind) }}</dd>
            <dt class="text-black/55">{{ t('admin.mcp.colTool') }}</dt>
            <dd class="font-mono">{{ logRowText(store.logDetail, 'tool') }}</dd>
            <dt class="text-black/55">{{ t('admin.mcp.colOutcome') }}</dt>
            <dd>{{ logOutcomeLabel(store.logDetail.outcome) }}<span v-if="store.logDetail.error_code" class="ml-1 font-mono text-red-700">{{ store.logDetail.error_code }}</span></dd>
          </dl>

          <div data-test="log-detail-request" class="grid gap-1">
            <h4 class="text-xs font-semibold">{{ t('admin.mcp.logDetailRequest') }}</h4>
            <p v-if="store.logDetail.request === null" data-test="log-request-none" class="text-xs text-black/55">
              {{ t('admin.mcp.logDetailNone') }}
            </p>
            <details
              v-else
              :open="!isLargeText(store.logDetail.request)"
              data-test="log-request-details"
            >
              <summary class="cursor-pointer text-xs text-black/60">{{ t('admin.mcp.logDetailToggle') }}</summary>
              <pre data-test="log-request-text" class="mt-1 max-h-64 overflow-auto rounded bg-black/5 p-2 text-xs">{{ store.logDetail.request }}</pre>
            </details>
          </div>

          <div data-test="log-detail-response" class="grid gap-1">
            <h4 class="text-xs font-semibold">{{ t('admin.mcp.logDetailResponse') }}</h4>
            <p v-if="store.logDetail.response === null" data-test="log-response-none" class="text-xs text-black/55">
              {{ t('admin.mcp.logDetailNone') }}
            </p>
            <details
              v-else
              :open="!isLargeText(store.logDetail.response)"
              data-test="log-response-details"
            >
              <summary class="cursor-pointer text-xs text-black/60">{{ t('admin.mcp.logDetailToggle') }}</summary>
              <pre data-test="log-response-text" class="mt-1 max-h-64 overflow-auto rounded bg-black/5 p-2 text-xs">{{ store.logDetail.response }}</pre>
            </details>
          </div>
        </template>
        <div class="flex justify-end">
          <button
            type="button"
            data-test="log-detail-close"
            class="rounded border border-black/15 px-3 py-1 text-xs hover:bg-black/5"
            @click="store.clearLogDetail()"
          >{{ t('admin.mcp.close') }}</button>
        </div>
      </div>
    </ModalShell>
  </section>
</template>
