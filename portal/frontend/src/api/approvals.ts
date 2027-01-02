// 审批工作台 + 应用生命周期（kind 跃迁 / 发布 / 文档 / issue）的数据访问
// （issue #1244 切片 5/7 前端片，设计 `docs/design/application-shelf.md` §4.2 / §8 / §9.2）。
//
// 后端契约（已合入 main，字段逐键照代码读出来的，不是猜的）：
//   · `GET  /api/approvals/transitions?status=pending` → `{items: transitionDto[], duplicate_check}`
//     （`portal/src/application-transitions.js#listApprovalQueue`：只回当前 actor **有权审批**的——
//      主管看直属下级的 playground_to_idea；admin 看所有 idea_to_project；自批与已归档不进队列）；
//   · `POST /api/applications/:id/transitions`（仅 owner）body `{kind}`；
//   · `POST /api/applications/transitions/:transitionId/decide` body `{decision, note?, duplicate_override_reason?}`；
//   · `GET  /api/approvals/releases?status=pending_approval` → `{items: releaseDto[] + display_name + owner_user_id}`（admin 专用）；
//   · `POST /api/applications/:id/releases` body `{notes?, source_branch?}`（仅 owner，project + active）→ `{release, precheck}`；
//   · `GET  /api/applications/:id/releases` → `{items: releaseDto[]}`（owner / 直属主管 / admin 可见）；
//   · `POST /api/releases/:releaseId/decide` body `{decision, note?}`（仅 admin，禁自批）；
//   · `GET/PUT /api/applications/:id/docs[/:docType]`（PUT 带乐观并发 `base_sha256`，冲突 409 `doc_conflict`）；
//   · `GET  /api/applications/:id/issues?status=open`。
//
// 归一化口径照 `api/applications.ts` 的三条硬纪律：
//   1. **归一化永不抛**：视图只吃收窄后的 DTO，不碰 snake_case 原始键；
//   2. **不认识的值不猜**：kind / status / doc_type / severity 等不在表内 ⇒ 该行整行不进列表
//      （画不出状态徽标的行比少一行危险；服务端明明说了但不认识的枚举不拿缺省洗掉）;
//   3. **缺键退 null，不编值**：界面据此显示 `—`（「不知道」而不是「没有」）。
//
// 请求本身照 `api/applications.ts`：走 `api()`，非 2xx 抛 ApiError（服务端 error.message 原样透传，
// 由视图按站内口径上屏）；单测用 fetch 桩打这些路径，不发真请求（AGENTS §4 测试纪律）。
import { api } from '../api';

// ── 端点路径（唯一拼法，视图与单测共用）──────────────────────────────────────

/** 审批工作台的跃迁队列（§4.2 业务面；不依赖容器）。 */
export const APPROVAL_TRANSITIONS_PATH = '/api/approvals/transitions';
/** 审批工作台的发布队列（`status` 查询参数由 `fetchApprovalReleases` 固定带 pending_approval）。 */
export const APPROVAL_RELEASES_PATH = '/api/approvals/releases';

export function applicationTransitionsPath(applicationId: string): string {
  return `/api/applications/${encodeURIComponent(applicationId)}/transitions`;
}
export function transitionDecisionPath(transitionId: string): string {
  return `/api/applications/transitions/${encodeURIComponent(transitionId)}/decide`;
}
export function applicationReleasesPath(applicationId: string): string {
  return `/api/applications/${encodeURIComponent(applicationId)}/releases`;
}
export function releaseDecisionPath(releaseId: string): string {
  return `/api/releases/${encodeURIComponent(releaseId)}/decide`;
}
export function applicationDocsPath(applicationId: string): string {
  return `/api/applications/${encodeURIComponent(applicationId)}/docs`;
}
export function applicationDocPath(applicationId: string, docType: string): string {
  return `${applicationDocsPath(applicationId)}/${encodeURIComponent(docType)}`;
}
export function applicationIssuesPath(applicationId: string): string {
  return `/api/applications/${encodeURIComponent(applicationId)}/issues`;
}
/** 名字是 path 就只是 path（PR #1391 评审 nit）：`?status=open` 属于查询，拼在 `fetchApplicationIssues` 里。 */
export const OPEN_ISSUES_QUERY = '?status=open';

// ── 枚举（逐字照后端 `application-transitions.js` / `application-releases.js` 与迁移 0081 的 CHECK）──

export const TRANSITION_KINDS = ['playground_to_idea', 'idea_to_project'] as const;
export type TransitionKind = (typeof TRANSITION_KINDS)[number];
export const TRANSITION_STATUSES = ['pending', 'approved', 'rejected'] as const;
export type TransitionStatus = (typeof TRANSITION_STATUSES)[number];

export const TRANSITION_DECISIONS = ['approved', 'rejected'] as const;
export const RELEASE_DECISIONS = ['approved', 'rejected'] as const;

export const RELEASE_STATUSES = [
  'pending_precheck', 'precheck_failed', 'pending_approval', 'approved', 'rejected',
] as const;
export type ReleaseStatus = (typeof RELEASE_STATUSES)[number];

/** `application_docs.doc_type` 六类（§3.2 逐字）。 */
export const DOC_TYPES = ['overview', 'requirements', 'design', 'operations', 'decisions', 'links'] as const;
export type DocType = (typeof DOC_TYPES)[number];

export const ISSUE_STATUSES = ['open', 'closed'] as const;
export const ISSUE_SEVERITIES = ['blocking', 'advisory'] as const;

/**
 * 文档门禁失败原因枚举（逐字照后端 `application-transitions.js` 的 failures.reason：
 * missing / empty / stale / no_commit 四值，超出表外的新值不猜 ⇒ 界面原样显码，见 gateLine）。
 */
export const GATE_FAILURE_REASONS = ['missing', 'empty', 'stale', 'no_commit'] as const;

// ── 收窄后的 DTO（视图只吃这一份）────────────────────────────────────────────

/** 审批队列/历史里的一条 kind 跃迁（transitionDto 逐键，camelCase）。 */
export interface ApprovalTransition {
  id: string;
  applicationId: string;
  kind: TransitionKind;
  status: TransitionStatus;
  /** 发起人（后端队列已排除「自己发起的」，前端仍拿它做防御性自批标注）。 */
  requestedBy: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  createdAt: string | null;
}

/** releaseDto（列表 / 队列共用；队列行服务端额外下发 display_name / owner_user_id）。 */
export interface ApplicationRelease {
  id: string;
  applicationId: string;
  /** 审批通过时原子发放（§9.2）；未批准 ⇒ null（显示 `—`，不编「v0」）。 */
  releaseNo: number | null;
  sourceBranch: string | null;
  commitSha: string | null;
  notes: string | null;
  status: ReleaseStatus;
  precheckNote: string | null;
  requestedBy: string;
  decidedAt: string | null;
  decisionNote: string | null;
  createdAt: string | null;
  /** 仅审批队列下发；其它场景走书架 join 补名。 */
  displayName: string | null;
  ownerId: string;
}

/** 现行文档（`application_docs` 一行；正文有上限，读侧随详情可见性）。 */
export interface ApplicationDoc {
  id: string;
  applicationId: string;
  docType: DocType;
  title: string | null;
  contentMd: string;
  /** 乐观并发基线（64 位 hex）；缺失 ⇒ 编辑保存不带 base_sha256（服务端会拒更新，原样上屏）。 */
  contentSha256: string | null;
  sourceCommit: string | null;
  updatedAt: string | null;
}

/** 未决 issue（§8.2.1：显示在应用页；open 列表）。 */
export interface ApplicationIssue {
  id: string;
  applicationId: string;
  source: string | null;
  title: string;
  bodyMd: string | null;
  severity: (typeof ISSUE_SEVERITIES)[number] | null;
  createdAt: string | null;
}

/** 申请跃迁的返回（docs_gate 在 idea_to_project 申请时点可能已开 issue；不挡申请）。 */
export interface TransitionRequestResult {
  docsGateStatus: 'passed' | 'failed' | 'not_applicable' | null;
  gateFailures: Array<{ docType: string; reason: string }>;
  duplicateCheck: 'ok' | 'duplicate' | 'unavailable' | null;
}

/** 申请发布的返回（预检同调用内跑；失败不抛而是带 note）。
 * PR #1403 建议 2（契约与前端漂移）：M2 起服务端的 `outcome` 是 `{queued, waiting_reviewer, failed}`
 * ——确定性预检过了**不再**等于「预检通过、待审批」，而是排一条评审作业（`queued`），缺 reviewer
 * 工位则 `waiting_reviewer`；终态由评审 run 的终态异步回写（本响应里拿不到）。`passed` 只剩
 * 「旧服务端兼容」意义（现行代码已不产），保留是为了不对旧部署直接降级成 null。 */
export interface ReleaseRequestResult {
  release: ApplicationRelease | null;
  precheckOutcome: 'queued' | 'waiting_reviewer' | 'failed' | 'passed' | null;
  precheckNote: string | null;
}

// ── 归一化小件（与 applications.ts 同一口径）──────────────────────────────────

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function oneOf<T extends string>(value: unknown, table: readonly T[]): T | null {
  return typeof value === 'string' && (table as readonly string[]).includes(value) ? (value as T) : null;
}

/** 时间格：只认非空字符串（pg 序列化的 ISO 文本）；Date 对象/脏值 ⇒ null（不参与渲染）。 */
function timeOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** 短 SHA（界面只展示前 8 位；脏值 ⇒ null，不打印半个词）。 */
export function shortSha(sha: string | null): string | null {
  return sha === null ? null : sha.slice(0, 8);
}

// ── 行归一化（永不抛；不认识 ⇒ null ⇒ 该行不进列表）─────────────────────────

/** transitionDto → 收窄行。下限：id + application_id + kind 认识 + status 认识 + requested_by。 */
export function normalizeTransition(raw: unknown): ApprovalTransition | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const id = strOrNull(v.id);
  const applicationId = strOrNull(v.application_id);
  const kind = oneOf(v.kind, TRANSITION_KINDS);
  const status = oneOf(v.status, TRANSITION_STATUSES);
  const requestedBy = strOrNull(v.requested_by);
  if (id === null || applicationId === null || kind === null || status === null || requestedBy === null) return null;
  return {
    id,
    applicationId,
    kind,
    status,
    requestedBy,
    decidedBy: strOrNull(v.decided_by),
    decidedAt: timeOrNull(v.decided_at),
    decisionNote: strOrNull(v.decision_note),
    createdAt: timeOrNull(v.created_at),
  };
}

/** releaseDto → 收窄行。下限：id + application_id + status 认识 + requested_by；其余缺键退 null。 */
export function normalizeRelease(raw: unknown): ApplicationRelease | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const id = strOrNull(v.id);
  const applicationId = strOrNull(v.application_id);
  const status = oneOf(v.status, RELEASE_STATUSES);
  const requestedBy = strOrNull(v.requested_by);
  if (id === null || applicationId === null || status === null || requestedBy === null) return null;
  const no = typeof v.release_no === 'number' && Number.isInteger(v.release_no) && v.release_no >= 1
    ? v.release_no
    : null;
  return {
    id,
    applicationId,
    releaseNo: no,
    sourceBranch: strOrNull(v.source_branch),
    commitSha: strOrNull(v.commit_sha),
    notes: strOrNull(v.notes),
    status,
    precheckNote: strOrNull(v.precheck_note),
    requestedBy,
    decidedAt: timeOrNull(v.decided_at),
    decisionNote: strOrNull(v.decision_note),
    createdAt: timeOrNull(v.created_at),
    displayName: strOrNull(v.display_name),
    ownerId: strOrNull(v.owner_user_id) ?? '',
  };
}

/** docDto → 收窄行。下限：id + application_id + doc_type 认识 + content_md 是字符串（缺 ⇒ 整行不进）。 */
export function normalizeDoc(raw: unknown): ApplicationDoc | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const id = strOrNull(v.id);
  const applicationId = strOrNull(v.application_id);
  const docType = oneOf(v.doc_type, DOC_TYPES);
  if (id === null || applicationId === null || docType === null) return null;
  if (typeof v.content_md !== 'string') return null;
  return {
    id,
    applicationId,
    docType,
    title: strOrNull(v.title),
    contentMd: v.content_md,
    contentSha256: strOrNull(v.content_sha256),
    sourceCommit: strOrNull(v.source_commit),
    updatedAt: timeOrNull(v.updated_at),
  };
}

/** issueDto → 收窄行（open 列表；status 不认识 ⇒ 不进；severity 不认识 ⇒ null 不挡行）。 */
export function normalizeIssue(raw: unknown): ApplicationIssue | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const id = strOrNull(v.id);
  const applicationId = strOrNull(v.application_id);
  const title = strOrNull(v.title);
  if (id === null || applicationId === null || title === null) return null;
  // 列表按 status=open 请求；行里的 status 不认识时宁可整行不进（画不出严重度徽标可以先不画，
  // 但「unknown status 被当成 open」会把已关的账显成还欠着——方向性说谎，不收录）。
  const status = oneOf(v.status, ISSUE_STATUSES);
  if (status === null) return null;
  return {
    id,
    applicationId,
    source: strOrNull(v.source),
    title,
    bodyMd: strOrNull(v.body_md),
    severity: oneOf(v.severity, ISSUE_SEVERITIES),
    createdAt: timeOrNull(v.created_at),
  };
}

/** `{items: [...]}` 信封 → 行数组（永不抛；items 缺席/不是数组 ⇒ 空表）。 */
function itemsAs(rows: unknown): unknown[] {
  if (rows === null || typeof rows !== 'object' || Array.isArray(rows)) return [];
  const items = (rows as Record<string, unknown>).items;
  return Array.isArray(items) ? items : [];
}

function mapItems<T>(raw: unknown, norm: (row: unknown) => T | null): T[] {
  return itemsAs(raw).flatMap((row) => {
    const r = norm(row);
    return r === null ? [] : [r];
  });
}

// ── 审批工作台 ───────────────────────────────────────────────────────────────

/** 队列附带的查重评估状态（§8.3：v1 恒 unavailable + pending_evaluation，界面标「待评估」）。 */
export interface ApprovalQueueCheck {
  status: 'ok' | 'duplicate' | 'unavailable' | null;
  pendingEvaluation: boolean;
}

export function normalizeQueueCheck(raw: unknown): ApprovalQueueCheck {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: null, pendingEvaluation: false };
  }
  const v = raw as Record<string, unknown>;
  return {
    status: oneOf(v.status, ['ok', 'duplicate', 'unavailable'] as const),
    pendingEvaluation: v.pending_evaluation === true,
  };
}

/** `GET /api/approvals/transitions?status=pending`（缺省 pending；后端已按权限/自批/归档过滤）。 */
export async function fetchApprovalTransitions(): Promise<{
  items: ApprovalTransition[];
  duplicateCheck: ApprovalQueueCheck;
}> {
  const raw = await api<unknown>(`${APPROVAL_TRANSITIONS_PATH}?status=pending`);
  const check = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? normalizeQueueCheck((raw as Record<string, unknown>).duplicate_check)
    : { status: null, pendingEvaluation: false };
  return { items: mapItems<ApprovalTransition>(raw, normalizeTransition), duplicateCheck: check };
}

/** `GET /api/approvals/releases?status=pending_approval`（admin 专用；非 admin 服务端 403）。 */
export async function fetchApprovalReleases(): Promise<ApplicationRelease[]> {
  const raw = await api<unknown>(`${APPROVAL_RELEASES_PATH}?status=pending_approval`);
  return mapItems<ApplicationRelease>(raw, normalizeRelease);
}

/** 裁决跃迁（`POST /api/applications/transitions/:id/decide`）；note 为空 ⇒ 不带键（服务端把缺省记成 null）。 */
export async function decideTransitionApi(
  transitionId: string,
  decision: (typeof TRANSITION_DECISIONS)[number],
  note: string | null,
): Promise<void> {
  const body: Record<string, unknown> = { decision };
  if (note !== null && note.trim() !== '') body.note = note.trim();
  await api(transitionDecisionPath(transitionId), { method: 'POST', body: JSON.stringify(body) });
}

/** 裁决发布（`POST /api/releases/:id/decide`；仅 admin、禁自批、仅 pending_approval 可决——全在服务端）。 */
export async function decideReleaseApi(
  releaseId: string,
  decision: (typeof RELEASE_DECISIONS)[number],
  note: string | null,
): Promise<void> {
  const body: Record<string, unknown> = { decision };
  if (note !== null && note.trim() !== '') body.note = note.trim();
  await api(releaseDecisionPath(releaseId), { method: 'POST', body: JSON.stringify(body) });
}

// ── 应用详情面板的生命周期动作 ───────────────────────────────────────────────

function normalizeGateFailures(raw: unknown): Array<{ docType: string; reason: string }> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((f): Array<{ docType: string; reason: string }> => {
    if (f === null || typeof f !== 'object' || Array.isArray(f)) return [];
    const v = f as Record<string, unknown>;
    const docType = strOrNull(v.doc_type);
    const reason = strOrNull(v.reason);
    return docType === null || reason === null ? [] : [{ docType, reason }];
  });
}

/** `POST /api/applications/:id/transitions` body `{kind}`（仅 owner；失败抛 ApiError，message 原样上屏）。 */
export async function requestTransitionApi(
  applicationId: string,
  kind: TransitionKind,
): Promise<TransitionRequestResult> {
  const raw = await api<unknown>(applicationTransitionsPath(applicationId), {
    method: 'POST',
    body: JSON.stringify({ kind }),
  });
  const v = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const gate = v.docs_gate !== null && typeof v.docs_gate === 'object' && !Array.isArray(v.docs_gate)
    ? (v.docs_gate as Record<string, unknown>)
    : null;
  return {
    docsGateStatus: gate === null ? null : oneOf(gate.status, ['passed', 'failed', 'not_applicable'] as const),
    gateFailures: gate === null ? [] : normalizeGateFailures(gate.failures),
    duplicateCheck: oneOf(v.duplicate_check, ['ok', 'duplicate', 'unavailable'] as const)
      ?? (v.duplicate_check !== null && typeof v.duplicate_check === 'object' && !Array.isArray(v.duplicate_check)
        ? oneOf((v.duplicate_check as Record<string, unknown>).status, ['ok', 'duplicate', 'unavailable'] as const)
        : null),
  };
}

/**
 * `POST /api/applications/:id/releases` body `{notes?, source_branch?}`（owner / project / active 的判据在服务端）。
 * `source_branch`（PR #1391 评审 S2）：仓库绑定分支不是 `main` 的 project 必须把绑定分支递上去，
 * 否则服务端永远拿 `main` 去对 ⇒ 预置条件恒 `wrong_branch`。空/缺 ⇒ 不带键（服务端回落 `main`，旧行为不变）。
 */
export async function requestReleaseApi(
  applicationId: string,
  notes: string | null,
  sourceBranch?: string | null,
): Promise<ReleaseRequestResult> {
  const body: Record<string, unknown> = {};
  if (notes !== null && notes.trim() !== '') body.notes = notes.trim();
  const branch = typeof sourceBranch === 'string' ? sourceBranch.trim() : '';
  if (branch !== '') body.source_branch = branch;
  const raw = await api<unknown>(applicationReleasesPath(applicationId), {
    method: 'POST',
    body: JSON.stringify(body),
  });
  const v = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const precheck = v.precheck !== null && typeof v.precheck === 'object' && !Array.isArray(v.precheck)
    ? (v.precheck as Record<string, unknown>)
    : null;
  return {
    release: normalizeRelease(v.release),
    precheckOutcome: precheck === null
      ? null
      : oneOf(precheck.outcome, ['queued', 'waiting_reviewer', 'failed', 'passed'] as const),
    precheckNote: precheck === null ? null : strOrNull(precheck.note),
  };
}

/** `GET /api/applications/:id/releases`（owner / 直属主管 / admin 可见；其它人服务端 403，由调用方收口）。 */
export async function fetchApplicationReleases(applicationId: string): Promise<ApplicationRelease[]> {
  const raw = await api<unknown>(applicationReleasesPath(applicationId));
  return mapItems<ApplicationRelease>(raw, normalizeRelease);
}

/** `GET /api/applications/:id/docs`（读侧可见性随应用详情）。 */
export async function fetchApplicationDocs(applicationId: string): Promise<ApplicationDoc[]> {
  const raw = await api<unknown>(applicationDocsPath(applicationId));
  return mapItems<ApplicationDoc>(raw, normalizeDoc);
}

/**
 * `PUT /api/applications/:id/docs/:docType`：
 *   · 已有现行文档 ⇒ 必带 `base_sha256`（乐观并发基线，取自 GET 回来的 content_sha256）；
 *   · 新建 ⇒ 不带（服务端对「新建带基线」直接 400 validation_failed）；
 *   · `source_commit` 编辑态给了什么就交什么（缺省 ⇒ 不带键，服务端把缺省记成 null）；
 *   · `title`（PR #1391 评审 S4）：更新已有文档必须把现行 title 带上——后端 `assertDocBody` 对缺省
 *     title 派生 `title = doc_type`，不带 ⇒ 每次 UI 保存都把用户自定义标题悄悄洗成枚举码。
 * 冲突 409 `doc_conflict` / 并发新建 409 `doc_exists` 都抛 ApiError（服务端 message 是文案的唯一来源）。
 */
export async function putApplicationDoc(
  applicationId: string,
  docType: DocType,
  body: { content_md: string; title?: string; base_sha256?: string; source_commit?: string },
): Promise<ApplicationDoc | null> {
  const raw = await api<unknown>(applicationDocPath(applicationId, docType), {
    method: 'PUT',
    body: JSON.stringify(body),
  });
  const v = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  // PUT 成功回的是 `{doc: <现行行>}`（形状同 docDto）；不认识 ⇒ null（调用方重读列表为准）。
  // （PR #1391 评审 nit：原 `normalizeReleaseDocOk` 包装名与语义无关，去掉——这里就是 normalizeDoc。）
  return normalizeDoc(v.doc);
}

/** `GET /api/applications/:id/issues?status=open`（open 未决项；可见性随应用详情）。 */
export async function fetchApplicationIssues(applicationId: string): Promise<ApplicationIssue[]> {
  const raw = await api<unknown>(`${applicationIssuesPath(applicationId)}${OPEN_ISSUES_QUERY}`);
  return mapItems<ApplicationIssue>(raw, normalizeIssue);
}
