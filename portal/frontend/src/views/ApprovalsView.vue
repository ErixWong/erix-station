<script setup lang="ts">
// 审批工作台（issue #1244 切片 5/7 前端片，设计 §4.2「审批属业务面」+ §8.1 + §9.2，`#/approvals`）。
//
// 两个队列（服务端是唯一权限判据，前端只呈现）：
//   · kind 跃迁队列 `GET /api/approvals/transitions?status=pending`（listApprovalQueue）：
//     主管看直属下级的 playground_to_idea、admin 看所有 idea_to_project；**自批与已归档不进队列**
//     （服务端已滤，前端仍对 requested_by === 我 的行做防御性标注、不给假按钮）；
//   · 发布队列 `GET /api/approvals/releases?status=pending_approval`（仅 admin，服务端 403 收口）：
//     该队列服务端**不**滤自批行（decide 时才 403），所以自批标注必须在前端做——这是「别给假按钮」的正身。
//
// 每条显示：应用名（跃迁行经书架列表 join；join 不到 ⇒ 直接显 application_id，那是真实信息不是编造）、
// owner、跃迁方向或 release（短 commit / notes / 预检状态）、发起时间；操作：批准（备注可选）/
// 拒绝（**必填备注**：空备注点拒绝 ⇒ 只出提示，零请求）。失败原因原样显示服务端 message。
// 与 `/`、`#/shelf` 同属业务面：登录即可，不依赖容器（本页不调任何容器侧 API）。
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useAuthStore } from '../stores/auth';
import { toDisplayText } from '../api';
import { fetchShelfApplications, type ShelfApplication } from '../api/applications';
import {
  decideReleaseApi,
  decideTransitionApi,
  fetchApprovalReleases,
  fetchApprovalTransitions,
  shortSha,
  type ApprovalQueueCheck,
  type ApprovalTransition,
  type ApplicationRelease,
} from '../api/approvals';

const { t } = useI18n();
const auth = useAuthStore();

/** 管理判据照 auth 切片 1 口径：只认 `is_admin === true`（缺键不放大权限）。 */
const isAdmin = computed(() => auth.user?.is_admin === true);
const myId = computed(() => auth.user?.id ?? '');

// ── 队列状态（transitions 人人可查——服务端只回有权的；releases 仅 admin 请求）──
const transitions = ref<ApprovalTransition[]>([]);
const duplicateCheck = ref<ApprovalQueueCheck>({ status: null, pendingEvaluation: false });
const transitionsLoading = ref(false);
const transitionsError = ref<string | null>(null);

const releases = ref<ApplicationRelease[]>([]);
const releasesLoading = ref(false);
const releasesError = ref<string | null>(null);

/** 应用名 join 源（书架列表；取失败 ⇒ 空表，跃迁行退化成显 application_id——真实信息，不编名字）。 */
const shelfApps = ref<ShelfApplication[]>([]);
const appById = computed(() => new Map(shelfApps.value.map((a) => [a.id, a])));
const appDisplay = (applicationId: string): string => appById.value.get(applicationId)?.displayName ?? applicationId;
const ownerDisplay = (applicationId: string): string =>
  appById.value.get(applicationId)?.ownerName ?? '—';
/** release 行服务端自带 display_name（队列投影）；缺 ⇒ 退 application_id（真实信息）。 */
const releaseAppName = (r: ApplicationRelease): string => r.displayName ?? r.applicationId;

/** 自批标注：后端跃迁队列已滤掉自发行、发布队列没滤——统一在前端挡住「按不动的卡变假按钮」。 */
const isSelf = (requestedBy: string): boolean => myId.value !== '' && requestedBy === myId.value;

// ── 请求代次（MarketView/ShelfView 同款）：迟到回包不许盖新账 ──────────────────
let transitionSeq = 0;
let releaseSeq = 0;

async function loadTransitions(): Promise<void> {
  const seq = ++transitionSeq;
  transitionsLoading.value = true;
  transitionsError.value = null;
  try {
    const out = await fetchApprovalTransitions();
    if (seq !== transitionSeq) return;
    transitions.value = out.items;
    duplicateCheck.value = out.duplicateCheck;
    ensureUi(out.items);
  } catch (e) {
    if (seq !== transitionSeq) return;
    transitions.value = [];
    transitionsError.value = toDisplayText((e as { message?: unknown })?.message ?? e);
  } finally {
    if (seq === transitionSeq) transitionsLoading.value = false;
  }
}

async function loadReleases(): Promise<void> {
  if (!isAdmin.value) return; // 发布队列仅 admin（服务端 release_not_admin 403）：非 admin 零请求
  const seq = ++releaseSeq;
  releasesLoading.value = true;
  releasesError.value = null;
  try {
    const items = await fetchApprovalReleases();
    if (seq !== releaseSeq) return;
    releases.value = items;
    ensureUi(items);
  } catch (e) {
    if (seq !== releaseSeq) return;
    releases.value = [];
    releasesError.value = toDisplayText((e as { message?: unknown })?.message ?? e);
  } finally {
    if (seq === releaseSeq) releasesLoading.value = false;
  }
}

async function loadNames(): Promise<void> {
  try {
    shelfApps.value = await fetchShelfApplications();
  } catch {
    shelfApps.value = []; // join 源失败只影响显示名退化，不弹错（队列本体另有错误态）
  }
}

async function loadAll(): Promise<void> {
  await Promise.allSettled([loadTransitions(), loadReleases(), loadNames()]);
}

onMounted(() => { void loadAll(); });

// ── 裁决交互（每行一份 note 状态；拒绝必填备注在**发送前**判，空备注零请求）────
// 行状态在装载后一次性预建（`ensureUi`），模板只读 `ui[row.id]`——渲染期不往 reactive Map 里写，
// 避免「render 期改 reactive 状态」的重渲染尾巴。
interface RowUi { note: string; error: string | null; busy: boolean; needNote: boolean }
const EMPTY_UI: RowUi = { note: '', error: null, busy: false, needNote: false };
const ui = ref<Record<string, RowUi>>({});
/** 模板访问器：装载前理论上碰不到未预建的行，兼容退化成一份只读空态（不报错）。 */
function uiOf(id: string): RowUi {
  return ui.value[id] ?? EMPTY_UI;
}
function ensureUi(rows: Array<{ id: string }>): void {
  const next = { ...ui.value };
  for (const row of rows) {
    if (next[row.id] === undefined) next[row.id] = { note: '', error: null, busy: false, needNote: false };
  }
  ui.value = next;
}

async function decide(
  id: string,
  decision: 'approved' | 'rejected',
  run: (id: string, decision: 'approved' | 'rejected', note: string | null) => Promise<void>,
  reload: () => Promise<void>,
): Promise<void> {
  const row = ui.value[id];
  if (row === undefined || row.busy) return;
  const note = row.note.trim();
  row.error = null;
  row.needNote = false;
  if (decision === 'rejected' && note === '') {
    // 拒绝必填备注：拦在发送前（服务端会把空备注记成 null，那就成了「没理由的拒绝」）。
    row.needNote = true;
    return;
  }
  row.busy = true;
  try {
    await run(id, decision, note === '' ? null : note);
    row.note = '';
    await reload();
  } catch (e) {
    // 失败原因原样显示服务端 message（docs_gate_failed / duplicate_found / transition_already_decided …）。
    row.error = toDisplayText((e as { message?: unknown })?.message ?? e);
  } finally {
    row.busy = false;
  }
}

const approveTransition = (row: ApprovalTransition) =>
  decide(row.id, 'approved', decideTransitionApi, loadTransitions);
const rejectTransition = (row: ApprovalTransition) =>
  decide(row.id, 'rejected', decideTransitionApi, loadTransitions);
const approveRelease = (row: ApplicationRelease) =>
  decide(row.id, 'approved', decideReleaseApi, loadReleases);
const rejectRelease = (row: ApplicationRelease) =>
  decide(row.id, 'rejected', decideReleaseApi, loadReleases);
</script>

<template>
  <section data-test="approvals-view" class="grid gap-3 p-3">
    <header class="grid gap-1">
      <div class="flex flex-wrap items-center gap-3">
        <router-link
          data-test="approvals-back"
          :to="{ name: 'shelf' }"
          class="text-sm underline text-black/60"
        >{{ t('approvals.backToShelf') }}</router-link>
        <h2 class="text-lg font-medium">{{ t('approvals.title') }}</h2>
        <button
          data-test="approvals-reload"
          type="button"
          class="rounded-md border border-black/20 px-2.5 py-1 text-sm hover:bg-black/5"
          @click="loadAll()"
        >{{ t('approvals.reload') }}</button>
      </div>
      <p class="text-xs text-black/55">{{ t('approvals.intro') }}</p>
    </header>

    <!-- ── 队列一：kind 跃迁（主管 / admin；服务端只回有权的）────────────────── -->
    <section data-test="approvals-transition-queue" class="grid gap-2">
      <div class="flex flex-wrap items-center gap-2">
        <h3 class="text-sm font-medium">{{ t('approvals.transitionsTitle') }}</h3>
        <span
          v-if="duplicateCheck.pendingEvaluation"
          data-test="approvals-duplicate-pending"
          class="rounded border border-black/10 px-1.5 text-xs text-black/55"
        >{{ t('approvals.duplicatePending') }}</span>
      </div>
      <p v-if="transitionsLoading" data-test="approvals-transitions-loading" class="text-sm text-black/50" role="status">
        {{ t('approvals.loading') }}
      </p>
      <p v-if="transitionsError" data-test="approvals-transitions-error" class="syserr text-sm" role="alert">
        {{ transitionsError }}
      </p>
      <p
        v-if="!transitionsLoading && transitionsError === null && transitions.length === 0"
        data-test="approvals-transitions-empty"
        class="text-sm text-black/50"
      >{{ t('approvals.transitionEmpty') }}</p>
      <ul class="grid gap-2">
        <li
          v-for="row in transitions"
          :key="row.id"
          :data-test="`approval-transition-${row.id}`"
          class="grid gap-1.5 rounded-lg border border-black/10 p-3"
        >
          <div class="flex flex-wrap items-baseline gap-2">
            <span data-test="approval-transition-app" class="min-w-0 flex-1 break-words text-sm font-medium">
              {{ appDisplay(row.applicationId) }}
            </span>
            <span
              :data-test="`approval-transition-direction-${row.id}`"
              class="rounded border border-black/10 px-1.5 text-xs text-black/55"
            >{{ t(`approvals.direction.${row.kind}`) }}</span>
            <span class="rounded border border-black/10 px-1.5 text-xs text-black/55">
              {{ t(`approvals.transitionStatus.${row.status}`) }}
            </span>
          </div>
          <p class="text-xs text-black/55">
            {{ t('approvals.fieldOwner') }}: {{ ownerDisplay(row.applicationId) }}
            · {{ t('approvals.fieldRequestedAt') }}: {{ row.createdAt ?? '—' }}
          </p>
          <!-- 自批防御标注（服务端跃迁队列已滤自发行；万一混进来也不给按不动的假按钮） -->
          <p
            v-if="isSelf(row.requestedBy)"
            :data-test="`approval-transition-self-${row.id}`"
            class="text-xs text-black/45"
          >{{ t('approvals.selfHint') }}</p>
          <template v-else>
            <textarea
              :data-test="`approval-transition-note-${row.id}`"
              v-model="uiOf(row.id).note"
              rows="2"
              :placeholder="t('approvals.notePlaceholder')"
              class="rounded border border-black/20 p-1.5 text-sm"
            ></textarea>
            <div class="flex flex-wrap gap-2">
              <button
                :data-test="`approval-transition-approve-${row.id}`"
                type="button"
                class="rounded-md bg-brand px-3 py-1.5 text-sm text-white disabled:opacity-50"
                :disabled="uiOf(row.id).busy"
                @click="approveTransition(row)"
              >{{ t('approvals.approve') }}</button>
              <button
                :data-test="`approval-transition-reject-${row.id}`"
                type="button"
                class="rounded-md border border-black/20 px-3 py-1.5 text-sm hover:bg-black/5 disabled:opacity-50"
                :disabled="uiOf(row.id).busy"
                @click="rejectTransition(row)"
              >{{ t('approvals.reject') }}</button>
            </div>
            <p
              v-if="uiOf(row.id).needNote"
              :data-test="`approval-transition-need-note-${row.id}`"
              class="text-xs text-black/60"
              role="status"
            >{{ t('approvals.noteRequired') }}</p>
            <p
              v-if="uiOf(row.id).error"
              :data-test="`approval-transition-error-${row.id}`"
              class="syserr text-xs"
              role="alert"
            >{{ uiOf(row.id).error }}</p>
          </template>
        </li>
      </ul>
    </section>

    <!-- ── 队列二：发布审批（仅 admin；非 admin 整段不渲染，也不发请求）──────── -->
    <section v-if="isAdmin" data-test="approvals-release-queue" class="grid gap-2">
      <h3 class="text-sm font-medium">{{ t('approvals.releasesTitle') }}</h3>
      <p v-if="releasesLoading" data-test="approvals-releases-loading" class="text-sm text-black/50" role="status">
        {{ t('approvals.loading') }}
      </p>
      <p v-if="releasesError" data-test="approvals-releases-error" class="syserr text-sm" role="alert">
        {{ releasesError }}
      </p>
      <p
        v-if="!releasesLoading && releasesError === null && releases.length === 0"
        data-test="approvals-releases-empty"
        class="text-sm text-black/50"
      >{{ t('approvals.releaseEmpty') }}</p>
      <ul class="grid gap-2">
        <li
          v-for="row in releases"
          :key="row.id"
          :data-test="`approval-release-${row.id}`"
          class="grid gap-1.5 rounded-lg border border-black/10 p-3"
        >
          <div class="flex flex-wrap items-baseline gap-2">
            <span data-test="approval-release-app" class="min-w-0 flex-1 break-words text-sm font-medium">
              {{ releaseAppName(row) }}
            </span>
            <span
              data-test="approval-release-status"
              class="rounded border border-black/10 px-1.5 text-xs text-black/55"
            >
              {{ t(`approvals.releaseStatus.${row.status}`) }}
            </span>
          </div>
          <p class="text-xs text-black/55">
            {{ t('approvals.fieldOwner') }}: {{ ownerDisplay(row.applicationId) }}
            · {{ t('approvals.pinnedCommit') }}: {{ shortSha(row.commitSha) ?? '—' }}
            · {{ t('approvals.fieldBranch') }}: {{ row.sourceBranch ?? '—' }}
            · {{ t('approvals.precheckLabel') }}: {{ t('approvals.precheckPassed') }}
          </p>
          <p class="text-xs text-black/55">
            {{ t('approvals.fieldNotes') }}: {{ row.notes ?? '—' }}
            · {{ t('approvals.fieldRequestedAt') }}: {{ row.createdAt ?? '—' }}
          </p>
          <p
            v-if="isSelf(row.requestedBy)"
            :data-test="`approval-release-self-${row.id}`"
            class="text-xs text-black/45"
          >{{ t('approvals.selfHint') }}</p>
          <template v-else>
            <textarea
              :data-test="`approval-release-note-${row.id}`"
              v-model="uiOf(row.id).note"
              rows="2"
              :placeholder="t('approvals.notePlaceholder')"
              class="rounded border border-black/20 p-1.5 text-sm"
            ></textarea>
            <div class="flex flex-wrap gap-2">
              <button
                :data-test="`approval-release-approve-${row.id}`"
                type="button"
                class="rounded-md bg-brand px-3 py-1.5 text-sm text-white disabled:opacity-50"
                :disabled="uiOf(row.id).busy"
                @click="approveRelease(row)"
              >{{ t('approvals.approve') }}</button>
              <button
                :data-test="`approval-release-reject-${row.id}`"
                type="button"
                class="rounded-md border border-black/20 px-3 py-1.5 text-sm hover:bg-black/5 disabled:opacity-50"
                :disabled="uiOf(row.id).busy"
                @click="rejectRelease(row)"
              >{{ t('approvals.reject') }}</button>
            </div>
            <p
              v-if="uiOf(row.id).needNote"
              :data-test="`approval-release-need-note-${row.id}`"
              class="text-xs text-black/60"
              role="status"
            >{{ t('approvals.noteRequired') }}</p>
            <p
              v-if="uiOf(row.id).error"
              :data-test="`approval-release-error-${row.id}`"
              class="syserr text-xs"
              role="alert"
            >{{ uiOf(row.id).error }}</p>
          </template>
        </li>
      </ul>
    </section>
  </section>
</template>
