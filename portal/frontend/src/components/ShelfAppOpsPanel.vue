<script setup lang="ts">
// 应用详情栏的生命周期面板（issue #1244 切片 5/7 前端片，设计 §8 / §8.2.1 / §9.2 / §4.1）。
//
// 挂在 `ShelfView.vue` 的详情栏（ShelfDetailPanel 之下），选中应用时按 `app.id` 取数：
//   · owner 动作区：申请 `playground → idea` / `idea → project`（按当前 kind 出钮；「有没有直属主管」
//     前端不知道——服务端按 §8.1 拒 `no_supervisor_route`，message 原样上屏）；提交发布（project 且 active）；
//   · 文档区：六类文档（§3.2 的枚举）固定成行；owner 可编辑/新建，保存走 PUT 乐观并发——
//     已有现行文档 ⇒ 必带 `base_sha256` 与现行 `title`（两者都取**保存时点** docsByType 的现值，同一行同一时点）；
//     新建 ⇒ 都不带（服务端拒「新建带基线」，title 缺省派生 doc_type 是「创建」不是「改写」）；
//     409 `doc_conflict`/`doc_exists` ⇒ 服务端 message 原样上屏 + 重读列表拿新基线（显式冲突才换基线，
//     编辑器开着期间没有别的路径会动 docs——发布失败腿只重读 issue，见 `refreshIssues`）；
//   · 发布记录区：该应用的 release（状态/编号/commit/notes/决定备注）；
//   · issue 区：open 的 `application_issues`（§8.2.1：门禁开的 blocking 单显示在应用页）。
//
// 非 owner **只读**（§4.1）：写入口整段不渲染（不是禁用）——与 ShelfDetailPanel 的只读口径一致。
// 发布列表的可见性（owner/直属主管/admin）前端判不出「直属主管」，交给服务端：403 是可见性设计 ⇒
// 中性灰字说明（`releasesHidden`）；只有真故障（5xx/网络）才红色错误态、message 原样上屏（PR #1391 评审 nit）。
// 加载/错误态照站内惯例（role=status / role=alert / syserr）；请求代次防迟到回包盖新账（MarketView 同款）。
import { computed, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { ApiError, toDisplayText } from '../api';
import type { ShelfApplication } from '../api/applications';
import {
  DOC_TYPES,
  GATE_FAILURE_REASONS,
  fetchApplicationDocs,
  fetchApplicationIssues,
  fetchApplicationReleases,
  putApplicationDoc,
  requestReleaseApi,
  requestTransitionApi,
  shortSha,
  type ApplicationDoc,
  type ApplicationIssue,
  type ApplicationRelease,
  type DocType,
  type TransitionKind,
} from '../api/approvals';

const props = defineProps<{ app: ShelfApplication; isOwner: boolean }>();

const { t } = useI18n();

// ── 取数（docs / releases / issues 各自独立收口，互不牵连）────────────────────
const docs = ref<ApplicationDoc[]>([]);
const docsError = ref<string | null>(null);
const releases = ref<ApplicationRelease[]>([]);
const releasesError = ref<string | null>(null);
// 发布区可见性 403（PR #1391 评审 nit）：普通登录用户看公开 project 时这是可见性设计不是故障，
// 用中性灰字说明（syserr/role=alert 只留给真错误）。
const releasesHidden = ref(false);
const issues = ref<ApplicationIssue[]>([]);
const issuesError = ref<string | null>(null);
const loading = ref(false);
/** 请求代次：切应用/↻ 连点时迟到的旧回包不许盖新应用的账。 */
let loadSeq = 0;

/**
 * 失败文案：服务端 message 原样（ApiError.message 就是 body.error.message，站内不翻译）；
 * 其余（TypeError/非 Error 拒绝值）退化 toDisplayText。不能直接拿 toDisplayText 吃 ApiError——
 * 那会把 Error 对象 JSON 化，message 丢干净（测试抓到过）。
 */
function errorText(e: unknown): string {
  return e instanceof ApiError ? e.message : toDisplayText(e instanceof Error ? e.message : e);
}

async function load(keepEditor = false): Promise<void> {
  const seq = ++loadSeq;
  loading.value = true;
  // keepEditor：保存冲突后的基线刷新留着编辑器与内容（用户改完重试）；切应用/首读照常收摊。
  if (!keepEditor) closeEditor();
  const [docsRes, releasesRes, issuesRes] = await Promise.allSettled([
    fetchApplicationDocs(props.app.id),
    fetchApplicationReleases(props.app.id),
    fetchApplicationIssues(props.app.id),
  ]);
  if (seq !== loadSeq) return;
  docs.value = docsRes.status === 'fulfilled' ? docsRes.value : [];
  docsError.value = docsRes.status === 'rejected' ? errorText(docsRes.reason) : null;
  releases.value = releasesRes.status === 'fulfilled' ? releasesRes.value : [];
  // 403 = 「这条面对你本来就不开」（服务端可见性判据，非 owner/主管/admin 必然撞 403）⇒ 中性说明；
  // 其余失败（5xx/网络）仍是红色错误态，口径不变。
  const releasesReason = releasesRes.status === 'rejected' ? releasesRes.reason : null;
  releasesHidden.value = releasesReason instanceof ApiError && releasesReason.status === 403;
  releasesError.value = releasesReason === null || releasesHidden.value
    ? null
    : errorText(releasesReason);
  issues.value = issuesRes.status === 'fulfilled' ? issuesRes.value : [];
  issuesError.value = issuesRes.status === 'rejected' ? errorText(issuesRes.reason) : null;
  loading.value = false;
}

onMounted(() => { void load(); });
watch(() => props.app.id, () => { void load(); });

/**
 * 只重读 issue 腿（PR #1392 评审建议 1）：发布预置条件失败时服务端已把 blocking issue 随事务
 * COMMIT（§9.2），issue 区必须当场补上（PR #1391 评审 S3）；但这条失败腿过去整表 `load(true)`，
 * 会顺手把 docs 也重读——打开中的文档编辑器的乐观并发基线是保存时才从 `docsByType` 现取
 * `content_sha256` 的，中途被静默刷成新值 ⇒ 并发写过的文档会被用户的旧编辑内容盖掉且不再出
 * `doc_conflict`。预置条件失败不落 release 行、docs 也没动 ⇒ 失败腿只补 issue 账，不动 docs/releases。
 * 请求代次与整表 `load` 共用 `loadSeq`（迟到回包不许盖新账）。
 */
async function refreshIssues(): Promise<void> {
  const seq = ++loadSeq;
  try {
    const items = await fetchApplicationIssues(props.app.id);
    if (seq !== loadSeq) return;
    issues.value = items;
    issuesError.value = null;
    // 本腿是最新代次 ⇒ 没有更晚的整表 load 在飞；补上被它抢了 seq 而早退的 load 欠的 loading 收尾。
    loading.value = false;
  } catch (e) {
    if (seq !== loadSeq) return;
    issues.value = [];
    issuesError.value = errorText(e);
    loading.value = false;
  }
}

// ── owner 动作：kind 跃迁申请（§8.1；判据全在服务端，这里只管出钮与上屏）──────
const transitioning = ref<TransitionKind | null>(null);
const transitionMsg = ref<string | null>(null);
const transitionError = ref<string | null>(null);
const transitionGate = ref<string[] | null>(null);

/** 出钮判据只认当前 kind（archived 不进架、initializing 也可申请——服务端拒什么 message 原样显）。 */
const canRequestP2I = computed(() => props.isOwner && props.app.kind === 'playground');
const canRequestI2P = computed(() => props.isOwner && props.app.kind === 'idea');

/**
 * 门禁失败行（PR #1391 评审 nit）：后端回的是枚举码（`design: stale`）⇒ 本地化成人话：
 * docType 走 `appOps.docType.*`，reason 走 `appOps.gateReason.*`；表外的新值不猜 ⇒ 原样显码
 * （新枚举冒出来时显码比编一个错文案诚实，与归一化层同一条纪律）。
 */
function gateLine(f: { docType: string; reason: string }): string {
  const doc = (DOC_TYPES as readonly string[]).includes(f.docType) ? t(`appOps.docType.${f.docType}`) : f.docType;
  const reason = (GATE_FAILURE_REASONS as readonly string[]).includes(f.reason)
    ? t(`appOps.gateReason.${f.reason}`)
    : f.reason;
  return `${doc}: ${reason}`;
}

async function onRequest(kind: TransitionKind): Promise<void> {
  if (transitioning.value !== null) return;
  transitioning.value = kind;
  transitionMsg.value = null;
  transitionError.value = null;
  transitionGate.value = null;
  try {
    const out = await requestTransitionApi(props.app.id, kind);
    transitionMsg.value = t('appOps.requested');
    // 申请不挡门禁，但门禁开的 issue 要立刻在 issue 区看见（§8.2.1）。
    if (out.docsGateStatus === 'failed' && out.gateFailures.length > 0) {
      transitionGate.value = out.gateFailures.map(gateLine);
    }
    await load();
  } catch (e) {
    // 失败原因原样显示服务端 message（no_supervisor_route / transition_pending_exists / git_facts_* …）。
    transitionError.value = errorText(e);
  } finally {
    transitioning.value = null;
  }
}

// ── owner 动作：提交发布（§9.2；仅 project 且 active 出表单）─────────────────
const canRelease = computed(
  () => props.isOwner && props.app.kind === 'project' && props.app.status === 'active',
);
const releaseNotes = ref('');
const releasing = ref(false);
const releaseMsg = ref<string | null>(null);
const releaseError = ref<string | null>(null);
const releasePrecheckNote = ref<string | null>(null);

async function onSubmitRelease(): Promise<void> {
  if (releasing.value) return;
  releasing.value = true;
  releaseMsg.value = null;
  releaseError.value = null;
  releasePrecheckNote.value = null;
  try {
    // 仓库绑定分支跟着请求走（PR #1391 评审 S2）：不是 `main` 的绑定分支不递上去 ⇒ 服务端永远拿
    // `main` 去对 ⇒ 预置条件恒 `wrong_branch`。没绑仓库/无分支 ⇒ 传 null ⇒ 不带键，服务端回落 `main`。
    const out = await requestReleaseApi(props.app.id, releaseNotes.value, props.app.repo?.branch ?? null);
    // PR #1403 建议 2：不再对「已入队」弹「预检通过，现待审批」——M2 起确定性预检过了只是
    // **排了一条评审作业**（`queued`），终态由评审 run 异步回写；缺工位是 `waiting_reviewer`。
    // 未知/旧值（含旧服务端的 `passed`）仍回旧文案，不因前端先发而把成功说成错。
    releaseMsg.value = out.precheckOutcome === 'failed'
      ? t('appOps.releasePrecheckFailed')
      : out.precheckOutcome === 'queued'
        ? t('appOps.releaseQueuedForReview')
        : out.precheckOutcome === 'waiting_reviewer'
          ? t('appOps.releaseWaitingReviewer')
          : t('appOps.releaseAccepted');
    releasePrecheckNote.value = out.precheckNote;
    releaseNotes.value = '';
    await load();
  } catch (e) {
    // 预置条件失败（409 release_precondition_failed）等的服务端 message 原样上屏（里面就是修复步骤）。
    // 后端失败时已把 blocking issue 随事务 COMMIT（§9.2「stored reason + issue」）⇒ 必须重读，
    // 否则这条 issue 要刷新页面才看得见（PR #1391 评审 S3）。
    // 只重读 issue（`refreshIssues`，PR #1392 评审建议 1）：不许整表 load(true)——那会把打开中的
    // 文档编辑器的乐观并发基线静默刷新，并发写过的文档会被旧编辑内容盖掉且不再撞 409。
    releaseError.value = errorText(e);
    await refreshIssues();
  } finally {
    releasing.value = false;
  }
}

// ── 文档区（六类固定成行；owner 可编辑）──────────────────────────────────────
const docsByType = computed(() => {
  const map = new Map<DocType, ApplicationDoc>();
  for (const d of docs.value) map.set(d.docType, d);
  return map;
});
const docRows = computed(() =>
  DOC_TYPES.map((docType) => ({ docType, doc: docsByType.value.get(docType) ?? null })),
);

const editingType = ref<DocType | null>(null);
const editContent = ref('');
const editSourceCommit = ref('');
// title 不在这里快照：保存时与 base_sha256 同点从 docsByType 现取（见 onSaveDoc 注释；PR #1392 评审建议 2）。
const docSaving = ref(false);
const docMsg = ref<string | null>(null);
const docError = ref<string | null>(null);

function startEdit(docType: DocType): void {
  const existing = docsByType.value.get(docType);
  editingType.value = docType;
  editContent.value = existing?.contentMd ?? '';
  editSourceCommit.value = existing?.sourceCommit ?? '';
  docMsg.value = null;
  docError.value = null;
}

function closeEditor(): void {
  editingType.value = null;
  editContent.value = '';
  editSourceCommit.value = '';
}

async function onSaveDoc(): Promise<void> {
  const docType = editingType.value;
  if (docType === null || docSaving.value) return;
  docSaving.value = true;
  docMsg.value = null;
  docError.value = null;
  const existing = docsByType.value.get(docType);
  const body: { content_md: string; title?: string; base_sha256?: string; source_commit?: string } = {
    content_md: editContent.value,
  };
  // title 与 base_sha256 都从**保存时点**的 `existing` 这一行现取（同一行、同一时点）：
  // ① title：后端 assertDocBody 对缺省 title 派生 `title = doc_type`，更新腿不带 ⇒ 自定义标题被静默
  //    洗成枚举码（PR #1391 评审 S4）。但也不能在 startEdit 快照：新建保存撞 409 `doc_exists` → 冲突腿
  //    重读出抢先创建的文档后，快照仍是 null ⇒ 二次保存走更新腿不带 title ⇒ 把刚读到的自定义标题洗成
  //    doc_type（PR #1392 评审建议 2）。编辑器开着期间 docs 只会在显式 409 后被重读（发布失败腿只走
  //    refreshIssues），所以 `existing` 是唯一不会落后于冲突重读的源。
  // ② base_sha256：乐观并发基线只属于「更新」腿（服务端对「新建带基线」直接 400；对「更新缺基线」也 400）。
  if (existing !== undefined && existing.title !== null && existing.title.trim() !== '') {
    body.title = existing.title;
  }
  if (existing !== undefined && existing.contentSha256 !== null) body.base_sha256 = existing.contentSha256;
  const commit = editSourceCommit.value.trim();
  if (commit !== '') body.source_commit = commit;
  try {
    await putApplicationDoc(props.app.id, docType, body);
    docMsg.value = t('appOps.docSaved');
    closeEditor();
    await load();
  } catch (e) {
    // 409 doc_conflict / doc_exists：服务端 message 原样上屏（冲突提示），并立即重读列表换新基线，
    // 编辑器留着让用户改完重试——这是「显式冲突后换基线」，也是编辑器开着期间唯一会重读 docs 的路径
    // （PR #1392 评审建议 1 之后，发布失败腿不再动 docs）。
    docError.value = errorText(e);
    await load(true);
  } finally {
    docSaving.value = false;
  }
}

// ── 展示小件 ──────────────────────────────────────────────────────────────────
const display = (value: string | null): string => value ?? '—';
const commitText = (sha: string | null): string => shortSha(sha) ?? '—';
const releaseNoText = (no: number | null): string => (no === null ? '—' : `v${no}`);
</script>

<template>
  <div data-test="app-ops" class="grid gap-3 rounded-lg border border-black/10 p-3">
    <h3 class="text-sm font-medium text-black/70">{{ t('appOps.title') }}</h3>

    <p v-if="loading" data-test="app-ops-loading" class="text-xs text-black/50" role="status">
      {{ t('appOps.loading') }}
    </p>

    <!-- owner 动作区（非 owner 整段不渲染：读只读，不给假按钮） -->
    <section v-if="isOwner" data-test="app-ops-actions" class="grid gap-2">
      <h4 class="text-xs font-semibold text-black/55">{{ t('appOps.actionsTitle') }}</h4>
      <div class="flex flex-wrap gap-2">
        <button
          v-if="canRequestP2I"
          data-test="app-ops-request-p2i"
          type="button"
          class="rounded-md border border-black/20 px-2.5 py-1 text-sm hover:bg-black/5 disabled:opacity-50"
          :disabled="transitioning !== null"
          @click="onRequest('playground_to_idea')"
        >{{ t('appOps.requestP2I') }}</button>
        <button
          v-if="canRequestI2P"
          data-test="app-ops-request-i2p"
          type="button"
          class="rounded-md border border-black/20 px-2.5 py-1 text-sm hover:bg-black/5 disabled:opacity-50"
          :disabled="transitioning !== null"
          @click="onRequest('idea_to_project')"
        >{{ t('appOps.requestI2P') }}</button>
      </div>
      <p data-test="app-ops-actions-hint" class="text-xs text-black/45">{{ t('appOps.actionsHint') }}</p>
      <p v-if="transitionMsg" data-test="app-ops-transition-msg" class="text-xs text-black/60" role="status">
        {{ transitionMsg }}
      </p>
      <ul v-if="transitionGate" data-test="app-ops-transition-gate" class="text-xs text-black/60 list-disc pl-4">
        <li v-for="line in transitionGate" :key="line">{{ line }}</li>
      </ul>
      <p v-if="transitionError" data-test="app-ops-transition-error" class="syserr text-xs" role="alert">
        {{ transitionError }}
      </p>

      <!-- 提交发布：project 且 active 才出表单（§9.2；其它 kind/状态的写入口不出） -->
      <div v-if="canRelease" data-test="app-ops-release-form" class="grid gap-1">
        <label class="text-xs font-semibold text-black/55" for="app-ops-release-notes">{{ t('appOps.releaseNotesLabel') }}</label>
        <textarea
          id="app-ops-release-notes"
          data-test="app-ops-release-notes"
          v-model="releaseNotes"
          rows="2"
          class="rounded border border-black/20 p-1.5 text-sm"
        ></textarea>
        <button
          data-test="app-ops-release-submit"
          type="button"
          class="justify-self-start rounded-md bg-brand px-3 py-1.5 text-sm text-white disabled:opacity-50"
          :disabled="releasing"
          @click="onSubmitRelease"
        >{{ t('appOps.submitRelease') }}</button>
        <p v-if="releaseMsg" data-test="app-ops-release-msg" class="text-xs text-black/60" role="status">
          {{ releaseMsg }}
        </p>
        <p v-if="releasePrecheckNote" data-test="app-ops-release-precheck-note" class="text-xs text-black/60">
          {{ releasePrecheckNote }}
        </p>
        <p v-if="releaseError" data-test="app-ops-release-error" class="syserr text-xs" role="alert">
          {{ releaseError }}
        </p>
      </div>
    </section>

    <!-- 文档区（六类固定行；owner 可编辑，非 owner 只读正文） -->
    <section class="grid gap-1.5">
      <h4 class="text-xs font-semibold text-black/55">{{ t('appOps.docsTitle') }}</h4>
      <p v-if="docsError" data-test="app-ops-docs-error" class="syserr text-xs" role="alert">{{ docsError }}</p>
      <div
        v-for="row in docRows"
        :key="row.docType"
        :data-test="`app-ops-doc-${row.docType}`"
        class="grid gap-1 border-t border-black/5 pt-1.5"
      >
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-sm">{{ t(`appOps.docType.${row.docType}`) }}</span>
          <span class="text-xs text-black/45">
            {{ row.doc ? `${t('appOps.docUpdatedAt')}: ${display(row.doc.updatedAt)}` : t('appOps.docMissing') }}
          </span>
          <span v-if="row.doc && row.doc.sourceCommit" class="text-xs text-black/45">
            {{ t('appOps.docSourceCommit') }}: {{ commitText(row.doc.sourceCommit) }}
          </span>
          <button
            v-if="isOwner"
            :data-test="`app-ops-doc-edit-${row.docType}`"
            type="button"
            class="rounded-md border border-black/20 px-2 py-0.5 text-xs hover:bg-black/5"
            @click="startEdit(row.docType)"
          >{{ row.doc ? t('appOps.docEdit') : t('appOps.docCreate') }}</button>
        </div>
        <pre
          v-if="row.doc && editingType !== row.docType"
          data-test="app-ops-doc-content"
          class="max-h-32 overflow-auto whitespace-pre-wrap break-words rounded bg-black/[0.03] p-1.5 text-xs text-black/70"
        >{{ row.doc.contentMd }}</pre>
        <div v-if="editingType === row.docType" class="grid gap-1">
          <textarea
            data-test="app-ops-doc-editor"
            v-model="editContent"
            rows="5"
            class="rounded border border-black/20 p-1.5 text-sm font-mono"
          ></textarea>
          <input
            data-test="app-ops-doc-commit-input"
            v-model="editSourceCommit"
            type="text"
            :placeholder="t('appOps.sourceCommitPlaceholder')"
            class="rounded border border-black/20 p-1.5 text-sm"
          />
          <div class="flex gap-2">
            <button
              data-test="app-ops-doc-save"
              type="button"
              class="rounded-md bg-brand px-2.5 py-1 text-sm text-white disabled:opacity-50"
              :disabled="docSaving"
              @click="onSaveDoc"
            >{{ t('appOps.docSave') }}</button>
            <button
              data-test="app-ops-doc-cancel"
              type="button"
              class="rounded-md border border-black/20 px-2.5 py-1 text-sm hover:bg-black/5"
              @click="closeEditor()"
            >{{ t('appOps.docCancel') }}</button>
          </div>
        </div>
      </div>
      <p v-if="docMsg" data-test="app-ops-doc-msg" class="text-xs text-black/60" role="status">{{ docMsg }}</p>
      <p v-if="docError" data-test="app-ops-doc-error" class="syserr text-xs" role="alert">{{ docError }}</p>
    </section>

    <!-- 发布记录区 -->
    <section class="grid gap-1.5">
      <h4 class="text-xs font-semibold text-black/55">{{ t('appOps.releasesTitle') }}</h4>
      <p v-if="releasesHidden" data-test="app-ops-releases-hidden" class="text-xs text-black/45">
        {{ t('appOps.releasesHidden') }}
      </p>
      <p v-else-if="releasesError" data-test="app-ops-releases-error" class="syserr text-xs" role="alert">{{ releasesError }}</p>
      <p v-else-if="releases.length === 0 && !loading" data-test="app-ops-releases-empty" class="text-xs text-black/45">
        {{ t('appOps.releasesEmpty') }}
      </p>
      <ul class="grid gap-1">
        <li
          v-for="r in releases"
          :key="r.id"
          :data-test="`app-ops-release-${r.id}`"
          class="border-t border-black/5 pt-1.5 text-xs text-black/70"
        >
          <span data-test="app-ops-release-status" class="mr-2 rounded border border-black/10 px-1 text-black/55">
            {{ t(`appOps.releaseStatus.${r.status}`) }}
          </span>
          <span class="mr-2 font-medium">{{ releaseNoText(r.releaseNo) }}</span>
          <span class="mr-2">{{ t('appOps.commitLabel') }}: {{ commitText(r.commitSha) }}</span>
          <span class="mr-2">{{ t('appOps.notesLabel') }}: {{ display(r.notes) }}</span>
          <span>{{ t('appOps.decisionNoteLabel') }}: {{ display(r.decisionNote) }}</span>
        </li>
      </ul>
    </section>

    <!-- issue 区（open 未决项） -->
    <section class="grid gap-1.5">
      <h4 class="text-xs font-semibold text-black/55">{{ t('appOps.issuesTitle') }}</h4>
      <p v-if="issuesError" data-test="app-ops-issues-error" class="syserr text-xs" role="alert">{{ issuesError }}</p>
      <p v-else-if="issues.length === 0 && !loading" data-test="app-ops-issues-empty" class="text-xs text-black/45">
        {{ t('appOps.issuesEmpty') }}
      </p>
      <ul class="grid gap-1">
        <li
          v-for="issue in issues"
          :key="issue.id"
          :data-test="`app-ops-issue-${issue.id}`"
          class="border-t border-black/5 pt-1.5 text-xs text-black/70"
        >
          <span
            v-if="issue.severity"
            :data-test="`app-ops-issue-severity-${issue.id}`"
            class="mr-2 rounded border border-black/10 px-1 text-black/55"
          >{{ t(`appOps.severity.${issue.severity}`) }}</span>
          <span>{{ issue.title }}</span>
        </li>
      </ul>
    </section>
  </div>
</template>
