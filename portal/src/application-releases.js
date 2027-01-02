// application 发布流（application-shelf.md §9.2/§3.2；#1244 切片 7 的「发布」半）。
//
// 只管 `kind='project'` 的应用：申请发布 → 平台侧预检 → 管理员审批 → `release_no` 发放。
//   · **版本号由平台生成**（每应用单调 `release_no`，批准时原子发放；被拒/预检失败不耗号，§9.2）；
//     owner 不填版本、不建 tag。
//   · **commit 收请求即钉死**：请求受理时经 Git host **只读 API** 读远端 `source_branch` 头写进
//     `commit_sha`（不可达 ⇒ fail-closed 拒绝，绝不猜；此后不再回读动枝，§9.2）。
//   · **预置条件**（branch/干净/已推送）用容器侧新鲜事实 `git_light_snapshots` 判——**portal 不跑
//     git、不读 `.git`**（D9/#1272 口径）；失败 ⇒ 拒绝请求并开 `application_issues`
//     （`source='precheck'`）说明原因（commit、清理干净、推送，然后重新申请）。
//   · **平台侧预检**：Git host API 核对钉死的 `commit_sha` 仍等于远端 `source_branch` 头 +
//     仓库可达 + **文档门禁**（`application_docs` 四类齐全、非空、`source_commit == commit_sha`）。
//     失败 ⇒ `precheck_failed` + `precheck_note` + 开 issue；通过 ⇒ `pending_approval`。
//   · **审批**：仅 `roles.is_admin`；**禁止自批**（申请人自己批 ⇒ 403）；只有 `pending_approval`
//     可批；批准时同事务 + 每应用 advisory lock 原子发放 `release_no = COALESCE(MAX,0)+1`
//     （唯一索引冲突重试）；被拒不耗号。
//
// 每应用至多一条在飞（`pending_precheck`/`pending_approval`）：预检 + 部分唯一索引
// `application_releases_inflight_uq` 兜底（23505 按**约束名**翻 `release_inflight_exists`，别把任意 23505 当在飞）。
//
// **预检重跑判据集合（PR #1388 评审 BLOCKER-1）**：`RELEASE_PRECHECK_RERUN = [pending_precheck, precheck_failed]`。
// `precheck_failed` 必须可重跑（否则 409 死路）；`pending_approval` **不在**重跑集（owner 重跑会把审批队列的
// 单子打回 pending）。owner 只能对重跑集两态触发；admin 额外可在 `pending_approval` 复检（§9.2「管理员可
// 重排队/重触发预检」，记审计）。预检通过时同事务关闭本应用 `source='precheck'` 的 open issue；同检查项
// （line_key）重复失败不堆 open（先关旧再开新；`application_issues_eval_line_uq` 只在 evaluation_id 非空时生效，不可依赖）。
//
// 依赖注入（假库单测零 PG/零网络）：pool / gitHost（只读分支头客户端）/ now（时间源，0081 的
// 时间列由应用侧写）/ readSnapshot（预置条件腿，缺省 `gitlight-snapshot.js#readGitLightSnapshot`）/
// readDriftFacts（发布窗口复核腿，缺省 `application-transitions.js#readLocalGitFacts`，B-1）/ log。
//
// **M2（切片 7 后半）：评审 agent 的 run 排队已接线**——确定性预检通过**不再**直接跳
// `pending_approval`，而是把评审作业排进**既有** `run_queue`（`enqueuePrecheckReviewRun`：一条
// `runs` + 一条 `run_queue(pending)`，作业标记落既有 jsonb 列 `runs.run_state.review_kind`），
// `application_releases.precheck_run_id` 就此关联上那条 run，release **停在 `pending_precheck`**；
// 终态由 `settlePrecheckRunOutcome` 回写（通过 ⇒ `pending_approval` + 关 open 的 precheck issue；
// 失败/超时 ⇒ `precheck_failed` + `precheck_note` + 开 issue）。领取鉴权在 `internal.js#tryClaim`。
//
// 未做（M3，见交付报告）：评审 agent 的**结构化裁决通道**（现在「run 正常收尾 = 通过」，
// 评审意见/清单结论还没有能表达「跑完了但判不通过」的载体）；§9.3 手工交接不在核心内。
//
// ⚠ 文档门禁：切片 5（`application-transitions.js` 的 checkDocsGate）在并发分支上、本分支不可
// import；本模块自带最小判据 `checkDocsGate`，**合流后可改为复用切片 5 的实现**。
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { newId } from './id.js';
import { ACTIONS } from '../shared/audit-actions.js';
import { allocSeq } from './seq.js'; // 评审会话的输入消息要按 §7.3 同一口径发号
import { readGitLightSnapshot } from './gitlight-snapshot.js';
// B-1（PR #1421 评审 BLOCKER）：发布窗口 TOCTOU 复核腿要 `head_sha`，而灯投影 `gitlight.js#projectRepo`
// 的键集合固定**不含** `head_sha`（灯 DTO 是给前端/DTO 用的）——复核腿若吃灯投影，生产缺省数据面
// （`http.js` 不注入 `readSnapshot` ⇒ `readGitLightSnapshot`）恒判「没有 head_sha 格」⇒ 每次预检被拒、
// 评审作业永不入队。故复核腿缺省改用 `application-transitions.js#readLocalGitFacts`（直读
// `git_light_snapshots.facts` 原表；新鲜度与灯共用 `GIT_LIGHT_FRESH_MS` 一份口径，#1276）。
// 无环：application-transitions 不 import application-releases（见其 import 清单）。
import { readLocalGitFacts } from './application-transitions.js';
// BLOCKER-1（PR #1403 评审）：评审会话的 cwd 形态**必须**是 runner 认得了的那一种，所以复用
// `projects-ro.js` 的唯一拼法（`projectsRoContainerCwd`），绝不在本模块再拼一遍字面。
// 评审只读副本的发布/移除（§9.2 评审暂存）同样复用 `projects-ro.js` 的拷贝机制（realpath 拒链/
// 原子发布/终态移除），**不在本模块另写第二套 cpSync**。
// 循环引用（application-releases → projects-ro → internal → application-releases）安全：
// 只在函数体里取用（模块顶层取会踩 ESM 部分初始化的 TDZ）。
import { projectsRoContainerCwd, publishReviewerReviewCopy, removeReviewerReviewCopy } from './projects-ro.js';
// PR #1388 评审 N3：per_fde_pat 凭据路径/读取复用 git-credential 的同一条路（逃逸检查 + O_NOFOLLOW）。
import { getPlatformCredentialPath, readCredentialFile } from './git-credential.js';
// 宿主用户空间根的缺省源（http.js 不传 config 给本工厂，红线不许改 http.js；单测从注入参数走）。
import { loadConfig } from './config.js';

let envUserSpaceRootCache;
/** 懒取 `loadConfig(process.env).userSpaceRoot`（配置炸了当「拿不到」，调用侧 fail-closed；单测不碰）。 */
function envUserSpaceRoot() {
  if (envUserSpaceRootCache === undefined) {
    try { envUserSpaceRootCache = loadConfig(process.env)?.userSpaceRoot || null; } catch { envUserSpaceRootCache = null; }
  }
  return envUserSpaceRootCache;
}

/** 发布域错误载体：形状与 `SessionError`/`DirError` 一致（code/httpStatus/details/en），http.js 边界翻成 HTTP。 */
export class ReleaseError extends Error {
  constructor(code, message, { httpStatus = 400, details, en } = {}) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    this.en = en;
  }
}

/**
 * 发布域错误码登记（PR #1388 评审 N2「登记新码」；http.js 边界按 ReleaseError 自带 httpStatus 翻 HTTP，
 * 形状同 MacroError/DelegationError 域内码惯例）：
 *   · 400 `release_invalid_args`；404 `release_not_found` / `release_application_not_found`；
 *   · 403 `release_not_owner` / `release_forbidden` / `release_not_admin` / `release_self_approval_forbidden`；
 *   · 409 `release_bad_status` / `release_inflight_exists` / `release_not_project` / `release_application_not_active`
 *     / `release_precondition_failed` / `release_repo_unbound` / `release_repo_host_unregistered`；
 *   · 502 `release_owner_seat_missing` / `release_owner_pat_missing` / `release_admin_key_missing`
 *     / `release_git_host_unreachable` / `release_git_response_invalid` / `release_git_request_failed`
 *     / `release_provider_unsupported`。
 * ⚠ `release_not_admin`（admin-only 接口）与 http.js `requireAdmin` 的通用 `forbidden` **不同码是有意的**：
 * UI 要能区分「不是管理员」与其它 403（同 macro/delegation 域先例）；新增域码必须同步登记在本清单。
 */

/** 状态机（0081 CHECK 逐字同集）：在飞 = 两个 pending 态；终态 = precheck_failed/approved/rejected。 */
export const RELEASE_STATUSES = Object.freeze(['pending_precheck', 'precheck_failed', 'pending_approval', 'approved', 'rejected']);
/** 在飞占坑集（与 0081 部分唯一索引 `application_releases_inflight_uq` 同口径）：只用于**新申请受理**的在飞闸。 */
export const RELEASE_INFLIGHT = Object.freeze(['pending_precheck', 'pending_approval']);
/**
 * 预检可跑/可重跑判据集合（PR #1388 评审 BLOCKER-1）：`precheck_failed` 必须能重跑（修好文档/推送后），
 * `pending_approval` 不属于重跑集（否则 owner 重跑会把审批队列里的单子打回）。owner 只能对这两态触发；
 * admin 额外可在 `pending_approval` 复检（§9.2「管理员可重排队/重触发预检」，记审计）。
 */
export const RELEASE_PRECHECK_RERUN = Object.freeze(['pending_precheck', 'precheck_failed']);
/** 文档门禁必查的四类（§8.2.1「required docs」逐字；decisions/links 不在门禁内）。 */
export const RELEASE_DOCS_REQUIRED = Object.freeze(['overview', 'requirements', 'design', 'operations']);
/** `source_branch` 默认值（0081 DDL DEFAULT 同值；无 tag/git_ref 输入，§3.2）。 */
export const RELEASE_DEFAULT_BRANCH = 'main';
export const RELEASE_NOTES_MAX = 2000;

function badInput(message, en, field) {
  return new ReleaseError('release_invalid_args', `releases: ${message}`, { en: `releases: ${en}`, details: { field } });
}

/** 状态守卫 UPDATE 影响行数 0：拿锁重读后又被并发裁决抢先 ⇒ 409（事务回滚，不写脏行）。 */
function lostStatusRace(releaseId, guardStatus) {
  return new ReleaseError('release_bad_status', `发布 ${releaseId} 在本次预检写入前状态已离开 ${guardStatus}（并发裁决抢先）：本次预检作废，请重读后重试`, {
    httpStatus: 409, en: `the release left status ${guardStatus} before this precheck wrote (a concurrent decision won): this precheck attempt is void`,
  });
}

/** `source_branch` 的机械形态：git ref 保守子集（拒绝空白/控制字符与 git 保留字面）。 */
function cleanSourceBranch(value) {
  if (value === undefined || value === null || value === '') return RELEASE_DEFAULT_BRANCH;
  if (typeof value !== 'string' || value !== value.trim()
      || value.length > 200
      || /[\s\u0000-\u001f\u007f~^:?*[\\]/.test(value)
      || value.includes('..') || value.startsWith('/') || value.startsWith('-')
      || value.endsWith('/') || value.endsWith('.lock')) {
    throw badInput('source_branch 形态不合法（非空、无空白/git 保留字面、≤200）', 'source_branch is invalid (non-empty, no whitespace or git-reserved characters, ≤200)', 'source_branch');
  }
  return value;
}

function cleanOptionalText(value, field, max) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    throw badInput(`${field} 若提供必须是非空字符串（≤${max}）`, `${field}, when provided, must be a non-empty string (≤${max})`, field);
  }
  return value.trim();
}

// ---------------------------------------------------------------------------
// M2：评审作业（评审 agent 的 run）的队列标记与终态回写
// ---------------------------------------------------------------------------

/**
 * 评审作业打在 `runs.run_state`（既有 jsonb 列，迁移 0003）上的作业标记：
 * `{"review_kind": "release_precheck", ...}`。领取侧（`internal.js#tryClaim`）据此做**双向**门禁
 * （评审作业只有 reviewer 服务账号能领、reviewer 只能领评审作业）——用既有列，不新造第二套队列/列。
 */
export const PRECHECK_REVIEW_RUN_KEY = 'review_kind';
export const PRECHECK_REVIEW_RUN_KIND = 'release_precheck';

/** 「无 reviewer 工位」腿的 `precheck_attempts` 上限（nit，PR #1403）：那条腿是平台基础设施等待，
 *  不是 owner 的真实尝试次数；封顶只为不让 admin 反复点把计数顶天。失败腿不封顶。 */
export const RELEASE_PRECHECK_ATTEMPTS_CAP = 20;

/**
 * 评审会话的 cwd（BLOCKER-1，PR #1403 评审）：**必须是 runner `resolveRunCwd` 认得的形态**。
 *
 * `runner/agentd.js#resolveRunCwd` 只认两种：`/run/erix/projects_ro/<uid>/<app>`（只读工位形态，
 * 走 `PROJECTS_RO_DEST`）与 `^~/projects/([^/]+)$`。旧实现返回 `~/reviews/<app>` 两条都不匹配 ⇒
 * 静默回落 `prepareProjectCwd(run.project.name)`，而 ticket 的 `project.name` 由
 * `internal.js` 的 `cwd.replace(/^~\/projects\//,'')` 推导，对 `~/reviews/...` 原样返回 ⇒ 评审 agent
 * 在 `~/projects/~/reviews/<app>` **空目录**里跑（零实质评审也「正常收尾 = 通过」），还在 `~/projects/`
 * 下留下名为 `~` 的垃圾目录被 git-light 扫描收进快照。故改走与主管只读 run **同一套** projects_ro
 * 只读形态，拼法复用 `projectsRoContainerCwd`（唯一真值，不在此再抄一份字面）。
 *
 * ⚠ runner 对该形态做 `existsSync`：拷贝不在盘 ⇒ 抛错 ⇒ `prepare_cwd_failed` 重排队（fail-closed，
 * 正是想要的行为，**别在这里兜**）。评审副本的发布已接线：`runPlatformPrecheck` 通过腿在**入队前**
 * 把申请人应用目录发布进 reviewer 自己的 `projects_ro/<reviewerUserId>/<appId>`（§9.2 评审暂存，
 * 排除 `node_modules`/`.git`/`dist` 等）；评审 run 终态（`settlePrecheckRunOutcome` 两条路）即删。
 */
export function precheckReviewCwd(reportUserId, applicationId) {
  return projectsRoContainerCwd(reportUserId, applicationId);
}

/**
 * 评审 run 终态后移除其只读副本（§9.2/checklist-gate「终态立即删」；best-effort：删失败只告警，
 * 过期拷贝永不被信任 ⇒ 没有「留着更坏」的分支；下一次重跑会原子覆盖）。参数不够/查不到 fde_name
 * ⇒ 跳过（不猜拷贝根）；绝不从本函数抛错出去拖垮终态。
 */
async function settleReviewerStagingCleanup(clientOrPool, { applicationId, reviewerUserId, fs: fsImpl, userSpaceRoot, log }) {
  if (!applicationId || !reviewerUserId) return;
  const root = userSpaceRoot || envUserSpaceRoot();
  if (!root) { log?.warn?.(`[releases] 无 userSpaceRoot ⇒ 跳过评审副本清理（app=${applicationId}）`); return; }
  try {
    // 「副本在哪个 FDE 根下」只有 users.fde_name 能说实话（reaper 不传；fake 库查不到 ⇒ 跳过，不猜）。
    const res = await clientOrPool.query('SELECT fde_name FROM users WHERE id = $1', [reviewerUserId]);
    const fdeName = res.rows?.[0]?.fde_name ?? null;
    if (!fdeName) { log?.warn?.(`[releases] reviewer ${reviewerUserId} 无 fde_name ⇒ 无从定位拷贝根，跳过清理`); return; }
    const out = removeReviewerReviewCopy({ userSpaceRoot: root, reviewerFdeName: fdeName, reviewerUserId, applicationId, fs: fsImpl });
    log?.log?.(`[releases] 评审副本已移除（app=${applicationId}，removed=${out.removed}）`);
  } catch (err) {
    log?.warn?.(`[releases] 评审副本清理失败（不拖垮终态；过期拷贝永不被信任）：${err?.message ?? err}`);
  }
}

/**
 * 评审 run 终态 ⇒ 回写 release（M2 的最小闭环：`runs.termination.reason` 就是裁决载体）。
 *
 * 只在 `precheck_run_id` 命中且 release 仍 `pending_precheck` 时生效（状态守卫 ⇒ 幂等，重复回写
 * 与「已被裁决/已被重排队」的单子都是 0 行空操作）：
 *   · 通过 ⇒ `pending_approval` + 清 `precheck_note` + 关本应用 `source='precheck'` 的 open issue；
 *   · 失败/超时 ⇒ `precheck_failed` + `precheck_note` + 开 issue（口径同平台侧机械预检失败腿）。
 * 调用方：`internal.js#convergeTerminalState`（容器 `finishRun` 与 portal 执行器共用）与 reaper 的
 * 两个终态分支（租约过期/崩溃循环耗尽 = 「超时」）。best-effort：调用点包 try/catch，绝不拖垮 run 收尾。
 * 终态后顺带删除评审只读副本（§9.2「终态即删」；`fs`/`userSpaceRoot` 单测注入，生产缺省真 fs +
 * `loadConfig().userSpaceRoot`；清理 best-effort，绝不从这里抛出去）。
 */
export async function settlePrecheckRunOutcome(clientOrPool, {
  runId, passed, note = null, reviewerUserId = null, actorId = null, now = () => new Date(), log,
  fs: fsImpl = fs, userSpaceRoot = null,
} = {}) {
  if (!runId) return { settled: false, reason: 'no_run_id' };
  // 「谁跑的评审」只有顺着 run→session→属主才能说实话（reaper 的锁后重读不 JOIN，拿不到 user_id）；
  // **只在命中评审作业后才查**（非评审 run 在下面的状态守卫处就 0 行退出，不碰这条）。
  const reviewerOf = async () => {
    if (reviewerUserId !== null && reviewerUserId !== undefined) return reviewerUserId;
    const res = await clientOrPool.query(
      `SELECT s.user_id AS reviewer_user_id FROM runs r JOIN chat_sessions s ON s.id = r.session_id WHERE r.id = $1`,
      [runId],
    );
    return res.rows?.[0]?.reviewer_user_id ?? null;
  };
  if (passed) {
    const updated = await clientOrPool.query(
      `UPDATE application_releases
          SET status = 'pending_approval', precheck_note = NULL
        WHERE precheck_run_id = $1 AND status = 'pending_precheck'
        RETURNING id, application_id, commit_sha, precheck_attempts`,
      [runId],
    );
    const row = updated.rows?.[0];
    if (!row) return { settled: false, reason: 'not_pending' };
    const reviewer = await reviewerOf();
    await clientOrPool.query(
      `UPDATE application_issues
          SET status = 'closed', closed_by = $2, closed_at = $3, closed_note = $4
        WHERE application_id = $1 AND source = 'precheck' AND status = 'open'`,
      [row.application_id, reviewer ?? actorId ?? null, now(),
        `评审 agent 已通过（run ${runId}，commit ${String(row.commit_sha).slice(0, 12)}…），历史失败原因随本次通过关闭`],
    );
    await insertAudit(clientOrPool, {
      actorId: reviewer ?? actorId ?? null,
      action: ACTIONS.USER_RELEASE_PRECHECK_RAN, target: row.id,
      details: { application_id: row.application_id, release_id: row.id, outcome: 'review_passed', run_id: runId, reviewer_user_id: reviewer, attempts: Number(row.precheck_attempts) },
    });
    log?.log?.(`[releases] 评审 run=${runId} 通过 → release ${row.id} pending_approval`);
    await settleReviewerStagingCleanup(clientOrPool, { applicationId: row.application_id, reviewerUserId: reviewer, fs: fsImpl, userSpaceRoot, log });
    return { settled: true, outcome: 'review_passed', release: row };
  }
  const failNote = String(note ?? '评审 agent 未通过（未给出通过结论）');
  const updated = await clientOrPool.query(
    `UPDATE application_releases
        SET status = 'precheck_failed', precheck_note = $2
      WHERE precheck_run_id = $1 AND status = 'pending_precheck'
      RETURNING id, application_id, commit_sha, precheck_attempts`,
    [runId, failNote],
  );
  const row = updated.rows?.[0];
  if (!row) return { settled: false, reason: 'not_pending' };
  const reviewer = await reviewerOf();
  const issueId = await openPrecheckIssue(clientOrPool, {
    // 评审 agent 的开单者是「跑评审的那个服务账号」⇒ created_by_kind='agent' + created_by=它（§3.5）。
    applicationId: row.application_id, note: failNote, reason: 'review_agent', actorId: reviewer, reviewerUserId: reviewer, now,
  });
  await insertAudit(clientOrPool, {
    actorId: reviewer ?? actorId ?? null,
    action: ACTIONS.USER_RELEASE_PRECHECK_RAN, target: row.id,
    details: { application_id: row.application_id, release_id: row.id, outcome: 'review_failed', run_id: runId, reviewer_user_id: reviewer, note: failNote.slice(0, 400), issue_id: issueId },
  });
  log?.warn?.(`[releases] 评审 run=${runId} 未通过 → release ${row.id} precheck_failed`);
  await settleReviewerStagingCleanup(clientOrPool, { applicationId: row.application_id, reviewerUserId: reviewer, fs: fsImpl, userSpaceRoot, log });
  return { settled: true, outcome: 'review_failed', release: row, issue_id: issueId };
}

const RELEASE_COLUMNS = `id, application_id, release_no, source_branch, commit_sha, notes, status,
  precheck_run_id, precheck_attempts, precheck_note, requested_by, decided_by, decided_at, decision_note, created_at`;

function toReleaseDto(row) {
  const t = (v) => (v instanceof Date ? v.toISOString() : v ?? null);
  return {
    id: row.id,
    application_id: row.application_id,
    release_no: row.release_no ?? null,
    source_branch: row.source_branch,
    commit_sha: row.commit_sha,
    notes: row.notes ?? null,
    status: row.status,
    precheck_run_id: row.precheck_run_id ?? null,
    precheck_attempts: Number(row.precheck_attempts ?? 0),
    precheck_note: row.precheck_note ?? null,
    requested_by: row.requested_by,
    decided_by: row.decided_by ?? null,
    decided_at: t(row.decided_at),
    decision_note: row.decision_note ?? null,
    created_at: t(row.created_at),
  };
}

/** 类 1 同事务审计（口径同 `port-claims.js#insertAudit`：审计失败 ⇒ 整笔回滚）。 */
async function insertAudit(client, { actorId = null, action, target = '', details = {} } = {}) {
  await client.query(
    'INSERT INTO audit_log (actor_id, action, target, details) VALUES ($1, $2, $3, $4)',
    [actorId ?? null, action, target, JSON.stringify(details ?? {})],
  );
}

// ---------------------------------------------------------------------------
// 纯判据（导出给单测直接钉字面期望；口径同 gitlight.js 的「判据必须可脱离 DB 钉」）
// ---------------------------------------------------------------------------

/**
 * 预置条件判据（§9.2，全部来自容器侧新鲜事实的投影 DTO，portal 零 git）：
 *   ① 快照可用（容器活着 + 新鲜）——不可用 ⇒ 没资格判，fail-closed；
 *   ② 扫描完整（`partial` ⇒ 没完整结论就没资格承诺「干净且已推送」）；
 *   ③ 根仓库存在（rel=''）；④ 当前分支 = source_branch；⑤ 工作树干净（无未提交、无未跟踪）；
 *   ⑥ 已推送（push_state==='synced'；`unknown` 同样不过——拿不到上游就没资格承诺已同步）。
 * @returns {{ok:true}|{ok:false, reason:string, note:string}}
 */
export function evaluatePreconditions(dto, { sourceBranch }) {
  const fail = (reason, note) => ({ ok: false, reason, note });
  if (!dto || dto.snapshot_available !== true) {
    return fail('snapshot_unavailable', '容器侧 git 事实不可用（容器不在线、无快照或快照过期）：平台不猜工作区状态，请让容器上线并上报后重试');
  }
  if (dto.partial === true) {
    return fail('scan_partial', '容器侧扫描未完成（partial）：没有完整结论就没资格承诺「工作区干净且已推送」，请重试');
  }
  const root = (dto.repos ?? []).find((r) => r && r.rel === '');
  if (!root) {
    return fail('no_repo', '应用目录里没有本地仓库（或仓库被外层仓库覆盖）：project 必须先有本地 git 仓库');
  }
  if (root.branch !== sourceBranch) {
    return fail('wrong_branch', `当前分支是 ${root.branch ?? '(无分支/detached)'}，不是申请的目标分支 ${sourceBranch}：请切回 ${sourceBranch} 后重新申请`);
  }
  if (root.tracked_count > 0) {
    return fail('uncommitted', `工作树有 ${root.tracked_count} 个未提交修改：commit 后重新申请（§9.2 预置条件「工作树干净」）`);
  }
  if (root.untracked_count > 0) {
    return fail('untracked', `工作树有 ${root.untracked_count} 个未跟踪文件：提交或清理后重新申请（§9.2 预置条件「工作树干净」）`);
  }
  if (root.push_state !== 'synced') {
    return fail('not_pushed', `本地 ${sourceBranch} 未确认与远端同步（push_state=${root.push_state}）：推送到远端后重新申请（§9.2 预置条件「已推送」）`);
  }
  return { ok: true };
}

/**
 * 发布窗口 TOCTOU 复核（copilot 独立验收 B2 + PR #1421 评审 B-1，纯函数好测）：入队评审作业前用**现查**的容器侧事实
 * 确认「预置条件仍然成立且工作区 HEAD 就是钉死的那个 commit」。
 * 入参支持**两种形状**（B-1 的教训：缺省复核数据面不能是灯投影——`projectRepo` 键集合没有 head_sha 格）：
 *  · **原表 facts 形状**（缺省复核面 `application-transitions.js#readLocalGitFacts`）：`{present, fresh, reason, has_commit, head_sha, clean}`。
 *    fail-closed 判据：`reason !== 'ok'`（no_snapshot/stale/no_repo/unchecked）∨ `clean !== true` ∨ `head_sha !== commitSha`。
 *    新鲜度在读取器内部按 `GIT_LIGHT_FRESH_MS` 判（与灯同口径），这里不另判；该投影不带 branch——
 *    「head_sha 等于钉死 commit + 工作区干净」是比分支名更强的内容锚，分支/已推送仍由预置条件腿判。
 *  · **灯 DTO 形状**（测试注入 `readSnapshot` 等现查面）：`{snapshot_available, partial, repos[]}` 原判据。
 * @returns {string|null} 漂移描述（供 fail-closed note）；`null` = 未漂移、可入队。
 */
export function evaluatePublishWindowDrift(dto, { sourceBranch, commitSha }) {
  if (!dto || typeof dto !== 'object') return '容器侧 git 事实不可用（容器不在线/无新鲜快照），无法确认发布副本期间工作区未变（fail-closed，不猜）';
  if ('present' in dto) { // 原表 facts 形状（readLocalGitFacts；'present' 是它的形状判别键，灯 DTO 没有这格）
    if (dto.reason !== 'ok') return `容器侧 git 事实不可确认（reason=${dto.reason}），无法确认发布副本期间工作区未变（fail-closed，不猜）`;
    if (dto.clean !== true) return '工作区已不再干净（未提交/未跟踪非零）：副本与钉死 commit 未必一致';
    if (typeof dto.head_sha !== 'string' || dto.head_sha.length === 0) return '事实里没有 head_sha 格（旧版上报），无法确认 HEAD 就是钉死 commit（口径同 application-transitions 的 no_commit，fail-closed）';
    if (dto.head_sha !== commitSha) return `工作区 HEAD 已漂：事实 ${dto.head_sha} ≠ 钉死 commit ${commitSha}：副本内容未必就是被钉死的那份代码`;
    return null;
  }
  if (dto.snapshot_available !== true) return '容器侧 git 事实不可用（容器不在线/无新鲜快照），无法确认发布副本期间工作区未变（fail-closed，不猜）';
  if (dto.partial === true) return '容器侧扫描未完成（partial），没有完整结论就没资格确认工作区仍干净';
  const root = (dto.repos ?? []).find((r) => r && r.rel === '');
  if (!root) return '应用目录里没有了本地仓库（事实窗口内被删/被外层仓覆盖）';
  if (root.branch !== sourceBranch) return `当前分支已是 ${root.branch ?? '(无分支/detached)'}，不是申请的目标分支 ${sourceBranch}`;
  if (root.tracked_count > 0 || root.untracked_count > 0) return `工作区已不再干净（未提交 ${root.tracked_count ?? '?'} / 未跟踪 ${root.untracked_count ?? '?'}）：副本与钉死 commit 未必一致`;
  if (typeof root.head_sha !== 'string' || root.head_sha.length === 0) return '事实里没有 head_sha 格（旧版上报），无法确认 HEAD 就是钉死 commit（口径同 application-transitions 的 no_commit，fail-closed）';
  if (root.head_sha !== commitSha) return `工作区 HEAD 已漂：事实 ${root.head_sha} ≠ 钉死 commit ${commitSha}：副本内容未必就是被钉死的那份代码`;
  return null;
}

/**
 * 文档门禁最小判据（§8.2.1「required docs」；切片 5 的 checkDocsGate 合流后可替换为它的超集）：
 * `overview/requirements/design/operations` 四类都在 `application_docs`、`content_md` 非空、
 * `source_commit == commit_sha`（「docs 不能悄悄描述一个旧提交」）。
 * @returns {{ok:true}|{ok:false, missing:string[], empty:string[], stale:string[]}}
 */
export function checkDocsGate(docs, commitSha) {
  const byType = new Map((docs ?? []).map((d) => [d.doc_type, d]));
  const missing = [];
  const empty = [];
  const stale = [];
  for (const type of RELEASE_DOCS_REQUIRED) {
    const row = byType.get(type);
    if (!row) { missing.push(type); continue; }
    const content = typeof row.content_md === 'string' ? row.content_md.trim() : '';
    if (content === '') { empty.push(type); continue; }
    if (row.source_commit !== commitSha) stale.push(type);
  }
  if (missing.length === 0 && empty.length === 0 && stale.length === 0) return { ok: true };
  return { ok: false, missing, empty, stale };
}

// ---------------------------------------------------------------------------
// 服务工厂（http.js 用缺省依赖；单测注入全部）
// ---------------------------------------------------------------------------

/**
 * @param {object} deps
 * @param {object} deps.pool pg 池（或假 pool；本模块自管事务：pool.connect()）
 * @param {{readBranchHead: (ctx:{application:object, branch:string, fdeName:string|null}) => Promise<string>}} deps.gitHost
 *   只读 Git host 客户端（两种 mode 由 createGitHostReader 实现；单测注入假件）
 * @param {() => Date} [deps.now] 时间源（0081 时间列由应用侧写）
 * @param {(ctx:{fdeId:string, cwd:string}) => Promise<object>} [deps.readSnapshot]
 *   预置条件腿缺省 `gitlight-snapshot.js#readGitLightSnapshot`（读 `git_light_snapshots` + 判容器存活）
 * @param {(ctx:{fdeId:string, cwd:string, nowMs:number}) => Promise<object>} [deps.readDriftFacts]
 *   发布窗口 TOCTOU 复核腿（B-1）缺省 `application-transitions.js#readLocalGitFacts`——直读
 *   `git_light_snapshots.facts` **原表**（`head_sha` 只在原表里有；灯投影键集合固定不含它）。
 * @param {string} [deps.userSpaceRoot] 宿主用户空间根（评审只读副本发布用；缺省 `loadConfig().userSpaceRoot`）
 * @param {object} [deps.fs] fs 实现（单测注入；缺省 node:fs）
 */
/**
 * 开预检失败 issue（`source='precheck'`，§9.2）。平台侧机械预检不是评审 agent ⇒
 * `created_by_kind='system'` + `created_by=NULL`（PR #1388 评审：`agent` 配人类 actor id 是错的）；
 * M2 之后只有 `reason='review_agent'`（真跑了评审 agent 的 run）才写 `agent` + `created_by=` 那个服务账号。
 * 同检查项重复失败不堆 open（PR #1388 评审：`application_issues_eval_line_uq` 只在
 * `evaluation_id IS NOT NULL` 时生效，指望不上）：先把同 `(application_id, line_key)` 的 open 旧单带
 * note 关掉再开新 ⇒ 每检查项至多一条 open。actorId（触发人）只当 `closed_by`，不当 `created_by`。
 */
async function openPrecheckIssue(client, { applicationId, note, reason, actorId, reviewerUserId = null, now = () => new Date() }) {
  const lineKey = `precheck:${reason}`;
  await client.query(
    `UPDATE application_issues
        SET status = 'closed', closed_by = $2, closed_at = $3, closed_note = $4
      WHERE application_id = $1 AND source = 'precheck' AND status = 'open' AND line_key = $5`,
    [applicationId, actorId ?? null, now(), '已由同一检查项新一轮预检结果取代', lineKey],
  );
  const issueId = newId('ais');
  // 评审 agent 跑出来的失败（M2）⇒ `created_by_kind='agent'` + `created_by=` 那个服务账号；
  // 平台侧机械预检仍恒 `system` + NULL（PR #1388 评审：agent 配人类 actor id 是错的）。
  const byAgent = reason === 'review_agent' && reviewerUserId != null;
  await client.query(
    `INSERT INTO application_issues
       (id, application_id, source, title, body_md, status, severity, line_key, created_by, created_by_kind, created_at)
     VALUES ($1, $2, 'precheck', $3, $4, 'open', 'blocking', $5, $6, $7, $8)`,
    [issueId, applicationId, `发布预检未通过：${reason}`,
      `${note}\n\n处置顺序（§9.2）：commit → 清理未跟踪 → push → 重新申请发布。平台不跑 git、不猜状态（D9）。`,
      lineKey, byAgent ? reviewerUserId : null, byAgent ? 'agent' : 'system', now()],
  );
  return issueId;
}

export function createApplicationReleases({ pool, gitHost, now = () => new Date(), readSnapshot, readDriftFacts, log = console, userSpaceRoot = null, fs: fsImpl = fs } = {}) {
  if (!pool || typeof pool.query !== 'function') throw new ReleaseError('release_invalid_args', 'releases: pool required', { en: 'releases: pool is required' });
  if (!gitHost || typeof gitHost.readBranchHead !== 'function') throw new ReleaseError('release_invalid_args', 'releases: gitHost.readBranchHead required', { en: 'releases: gitHost.readBranchHead is required' });
  const readFacts = readSnapshot ?? (({ fdeId, cwd }) => readGitLightSnapshot(pool, { fdeId, cwd }));
  // B-1：复核腿**必须**读原表 facts（灯投影没有 head_sha ⇒ 拿投影复核会让生产缺省面恒 precheck_failed、永不入队）。
  const readWindowFacts = readDriftFacts ?? (({ fdeId, cwd, nowMs }) => readLocalGitFacts({ pool, fdeId, cwd, nowMs }));

  /** 角色事实（is_admin / supervisor_id / fde_name）——一次查询取全（形状同 auth.js 的 users JOIN roles）。 */
  async function loadUserFacts(clientOrPool, userId) {
    const res = await clientOrPool.query(
      `SELECT u.id, u.fde_name, u.supervisor_id, r.is_admin
         FROM users u JOIN roles r ON r.id = u.role_id
        WHERE u.id = $1`,
      [userId],
    );
    return res.rows?.[0] ?? null;
  }

  async function loadApplication(clientOrPool, applicationId) {
    const res = await clientOrPool.query(
      `SELECT id, owner_user_id, kind, status, repo_host, repo_org, repo_name, repo_branch
         FROM applications WHERE id = $1`,
      [applicationId],
    );
    return res.rows?.[0] ?? null;
  }

  /** 每应用一把 advisory lock：在飞唯一预检与 `release_no` 单调发放都串行在这把锁上。 */
  async function lockApplication(client, applicationId) {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`application-releases:${applicationId}`]);
  }

  /** 工厂内的 issue 开单腿：绑上注入的 `now`（真现在住在模块层 `openPrecheckIssue`）。 */
  const openPrecheckIssueInTx = (client, args) => openPrecheckIssue(client, { ...args, now });

  /** commit 钉死/远端核对的共用腿：Git host 只读 API 读 `source_branch` 头；一切失败都抛 ReleaseError。 */
  async function readPinnedHead({ application, branch, fdeName }) {
    if (!application?.repo_host || !application?.repo_org || !application?.repo_name) {
      throw new ReleaseError('release_repo_unbound', 'project 缺少仓库绑定（repo_host/org/name 不全）：先在应用详情完成仓库绑定（§8.4）', {
        httpStatus: 409, en: 'the project has no complete repository binding (repo_host/org/name): complete the binding first (§8.4)',
      });
    }
    let sha;
    try {
      sha = await gitHost.readBranchHead({ application, branch, fdeName });
    } catch (err) {
      if (err instanceof ReleaseError) throw err;
      throw new ReleaseError('release_git_host_unreachable', 'Git host 只读 API 不可达（§9.2 fail-closed，绝不猜 SHA）', {
        httpStatus: 502, en: 'the git host read-only API is unreachable (§9.2 fail-closed, never guess a SHA)',
      });
    }
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
      throw new ReleaseError('release_git_response_invalid', 'Git host API 未返回合法的 40 位分支头 SHA', {
        httpStatus: 502, en: 'the git host API did not return a valid 40-hex branch head SHA',
      });
    }
    return sha;
  }

  /** 锁后全量重读（`FOR UPDATE`）：行 + 应用绑定事实。写入腿只准用这行（口径同 loadReleaseForUpdate）。 */
  const RELEASE_LOCKED_REREAD_SQL = `SELECT r.id, r.application_id, r.release_no, r.source_branch, r.commit_sha, r.notes, r.status,
         r.precheck_run_id, r.precheck_attempts, r.precheck_note, r.requested_by, r.decided_by, r.decided_at, r.decision_note, r.created_at,
         a.owner_user_id, a.repo_host, a.repo_org, a.repo_name
    FROM application_releases r JOIN applications a ON a.id = r.application_id
   WHERE r.id = $1 FOR UPDATE OF r`;

  /**
   * reviewer 工位（M2）：同时满足「`users.account_type='service'` + `roles.name='reviewer'`（§3.5，
   * 恒非管理员，M1 的 `ensureReviewerRole` 建）」与「`containers.status='running'` 且未吐销」的
   * 唯一作业入口。取不到 ⇒ **不**默默放行（§9.2「基础设施失败不得绕过门禁」），也不把平台侧缺工位
   * 算成 owner 的错（不开 issue）。
   */
  async function loadReviewerSeat(client) {
    const res = await client.query(
      `SELECT u.id AS reviewer_user_id, u.fde_name, c.id AS container_id
         FROM users u
         JOIN roles r ON r.id = u.role_id
         JOIN containers c ON c.user_id = u.id
        WHERE u.account_type = 'service' AND r.name = 'reviewer' AND u.status IN ('active', 'awaiting_credential')
          AND c.status = 'running' AND c.revoked_at IS NULL
        ORDER BY c.last_heartbeat DESC NULLS LAST, c.id
        LIMIT 1`,
    );
    return res.rows?.[0] ?? null;
  }

  /**
   * **入队一条评审作业**（M2，§9.2「reviewer 的 run 排队」）——全部用既有列/既有队列语义：
   *   · `chat_sessions`：属主=reviewer 服务账号（`s.user_id` 是 claim 的天然作用域）；
   *     `subject_type/subject_id`（0075）挂应用、`origin='reviewer'`、`mode='review'`、
   *     `cwd=projects_ro` 只读形态（BLOCKER-1：与主管只读 run 同一套，拼法走 `precheckReviewCwd`）；
   *   · `runs`：`status='queued'` + `trigger_kind='synthetic'`（0024 值域里的「审查」那一档）+ 作业上下文
   *     写既有 jsonb 列 `run_state`（`review_kind`/`release_id`/`commit_sha`/`source_branch`/应用）；
   *   · `run_queue`：`INSERT … ('pending')` 与 `sessions.js#postMessage` 逐字同形状 ⇒ lease/attempts/reaper
   *     全复用，**没新造第二套队列**；
   *   · `messages`：一行 user 输入 = ticket 的 task 文本（§7.3 同一 seq 口径）。
   * 调用方须已持本应用 advisory lock + release 行锁（与预检同一事务）。
   */
  async function enqueuePrecheckReviewRun(client, { row, releaseId, seat }) {
    const sessionId = randomUUID();
    // id 由 portal 显式给（口径同 `runs.id`「禁止派生」）：后面 allocSeq/messages 要用它，不能靠回读。
    await client.query(
      `INSERT INTO chat_sessions (id, user_id, project_id, title, status, cwd, origin, subject_type, subject_id, mode)
       VALUES ($1, $2, NULL, $3, 'active', $4, 'reviewer', 'application', $5, 'review')`,
      [sessionId, seat.reviewer_user_id, `发布评审 ${releaseId}`, precheckReviewCwd(seat.reviewer_user_id, row.application_id), row.application_id],
    );
    const runId = randomUUID();
    await client.query(
      `INSERT INTO runs (id, session_id, status, trigger_kind, run_state)
       VALUES ($1, $2, 'queued', 'synthetic', $3)`,
      [runId, sessionId, JSON.stringify({
        [PRECHECK_REVIEW_RUN_KEY]: PRECHECK_REVIEW_RUN_KIND,
        // copilot 独立验收 B1：评审 run 必须走**既有** per-run 只读通道（`host_review_only`，
        // issue #662 同一机制，不新造第二套）。键名与 `internal.js` claim SQL 的
        // `(r.run_state ->> 'host_review_only')::boolean AS review_only` 逐字对齐：下行到 ticket 的
        // `review_only` ⇒ `runner/agentd.js` 仅 `=== true` 置 `RUN_REVIEW_ONLY='1'` ⇒
        // `runner/lib/review-tools.js#isReviewOnly()` ⇒ worker 工具面收窄成只读三件套
        // （readFile/searchText/tree，无 shell/无写/无端口/无 mcp/无 recall）——§3.5「docs 只读、
        // 只读 staging 副本」由此落地；缺这个键评审 run 会拿到普通 run 全套工具（BLOCKER）。
        host_review_only: true,
        release_id: releaseId,
        application_id: row.application_id,
        commit_sha: row.commit_sha,
        source_branch: row.source_branch,
        requested_by: row.requested_by,
        reviewer_container_id: seat.container_id,
      })],
    );
    const seq = await allocSeq(client, sessionId);
    await client.query(
      `INSERT INTO messages (session_id, run_id, seq, role, content, synthetic)
       VALUES ($1, $2, $3, 'user', $4, false)`,
      [sessionId, runId, seq,
        `【平台评审作业】应用 ${row.application_id} 的发布 ${releaseId}（分支 ${row.source_branch}，commit ${row.commit_sha}）\n`
        + '确定性预检（仓库可达 + commit 钉死未漂 + 文档门禁）已过；请核对实现与文档、给出结论。\n'
        + '正常收尾（end_turn）= 通过；run 失败/租约过期/重试耗尽 = 不通过，release 会回到 precheck_failed 并自动开 issue。'],
    );
    await client.query(
      `INSERT INTO run_queue (run_id, container_id, status) VALUES ($1, $2, 'pending')`,
      [runId, seat.container_id],
    );
    return { runId, sessionId };
  }

  /**
   * **平台侧预检**（§9.2）：Git host API 核对钉死的 `commit_sha` 仍等于远端 `source_branch` 头、
   * 仓库可达 + 文档门禁。通过 ⇒ `pending_approval`，并同事务关闭本应用 `source='precheck'` 的 open
   * issue（带 note，PR #1388 评审）；失败 ⇒ `precheck_failed` + `precheck_note` + `application_issues`
   * （同 line_key 不堆 open）；`precheck_attempts` 递增；同事务审计（`user.release_precheck_ran`）。
   * 状态判据（PR #1388 评审 BLOCKER-1）：owner 只能对 `RELEASE_PRECHECK_RERUN`（pending_precheck/
   * precheck_failed）触发；admin 额外可在 `pending_approval` 复检（§9.2「管理员可重排队/重触发预检」）。
   * **TOCTOU（PR #1388 评审 BLOCKER-3，照 decideRelease 口径）**：先探针拿 application_id → 每应用
   * advisory lock → `SELECT … FOR UPDATE` 重读，鉴权/判据/写入全用锁后行；两条 UPDATE 都带
   * `AND status = $n` 状态守卫，影响行数 0 ⇒ 409（绝不把已批准的行覆盖回 pending_approval）。
   * Git host 不可达按「失败并留下原因」处理（fail-closed；§9.2「基础设施失败不得绕过门禁」——
   * 状态落成 precheck_failed、原因入 precheck_note，修好后重跑，不静默放行）。
   * @returns {Promise<{outcome:'passed'|'failed', release:object, note?:string, issue_id?:string}>}
   */
  async function runPlatformPrecheck({ releaseId, actorId } = {}) {
    if (!releaseId || typeof releaseId !== 'string') throw badInput('releaseId 必填', 'releaseId is required', 'release_id');
    if (!actorId || typeof actorId !== 'string') throw badInput('actorId 必填', 'actorId is required', 'actor_id');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // 探针只为拿锁键（application_id）；**锁前的行不得参与写入判断**（并发 decideRelease 可能在
      // 读与拿锁之间把单子批准掉，PR #1388 评审 REPRO-3）。
      const probe = await client.query(
        'SELECT id, application_id FROM application_releases WHERE id = $1',
        [releaseId],
      );
      const probeRow = probe.rows?.[0];
      if (!probeRow) throw new ReleaseError('release_not_found', `发布 ${releaseId} 不存在`, { httpStatus: 404, en: `release ${releaseId} does not exist` });
      await lockApplication(client, probeRow.application_id);
      const locked = await client.query(RELEASE_LOCKED_REREAD_SQL, [releaseId]);
      const row = locked.rows?.[0];
      if (!row) throw new ReleaseError('release_not_found', `发布 ${releaseId} 在锁窗口内被删除`, { httpStatus: 404, en: `release ${releaseId} vanished inside the lock window` });

      // 鉴权先于状态机（403 不被 409 遮蔽）：requestRelease 内联腿的 actor 就是 owner；endpoint
      // 重跑腿允许 owner 或 admin（§9.2「管理员可重排队/重触发预检」）。全用锁后行判。
      const actor = await loadUserFacts(client, actorId);
      const isAdmin = actor?.is_admin === true;
      if (!isAdmin && row.requested_by !== actorId && row.owner_user_id !== actorId) {
        throw new ReleaseError('release_forbidden', '只有应用 owner 或管理员能跑（重跑）预检', {
          httpStatus: 403, en: 'only the application owner or an admin can run (or rerun) the precheck',
        });
      }
      if (!RELEASE_PRECHECK_RERUN.includes(row.status) && !(isAdmin && row.status === 'pending_approval')) {
        throw new ReleaseError('release_bad_status', `发布当前状态是 ${row.status}，只有 pending_precheck/precheck_failed 可跑（重跑）预检（pending_approval 仅管理员可复检）`, {
          httpStatus: 409, en: `release status is ${row.status}; only pending_precheck/precheck_failed can run (or rerun) the precheck (admins may also re-check pending_approval)`,
        });
      }
      /** 锁后状态快照：两条 UPDATE 都带 `AND status = $` 守卫，被并发裁决抢先 ⇒ 0 行 ⇒ 409。 */
      const guardStatus = row.status;

      // ① 钉死 commit 的远端核对（不可达 ⇒ fail-closed 的「失败并留原因」；仓库不可达同理）。
      let failNote = null;
      let docsGateFailed = false;
      let remoteHead = null;
      try {
        const owner = await loadUserFacts(client, row.owner_user_id);
        remoteHead = await readPinnedHead({
          application: { repo_host: row.repo_host, repo_org: row.repo_org, repo_name: row.repo_name },
          branch: row.source_branch,
          fdeName: owner?.fde_name ?? null,
        });
      } catch (err) {
        failNote = `Git host 核对失败（fail-closed，§9.2）：${err.message}`;
      }
      if (!failNote && remoteHead !== row.commit_sha) {
        failNote = `钉死的 commit 已不等于远端 ${row.source_branch} 头（钉死 ${row.commit_sha}，远端现在 ${remoteHead}）：分支在钉死后又动了，请重新申请`;
      }

      // ② 文档门禁。
      if (!failNote) {
        const docsRes = await client.query(
          `SELECT doc_type, content_md, source_commit FROM application_docs WHERE application_id = $1`,
          [row.application_id],
        );
        const gate = checkDocsGate(docsRes.rows ?? [], row.commit_sha);
        if (!gate.ok) {
          docsGateFailed = true;
          const parts = [];
          if (gate.missing.length > 0) parts.push(`缺失：${gate.missing.join('、')}`);
          if (gate.empty.length > 0) parts.push(`空文档：${gate.empty.join('、')}`);
          if (gate.stale.length > 0) parts.push(`source_commit 不是本次钉死的 commit（需更新到 ${row.commit_sha.slice(0, 12)}…）：${gate.stale.join('、')}`);
          failNote = `文档门禁未通过（§8.2.1）。${parts.join('；')}。owner 在 UI 或让自己的 agent 更新文档后重跑/重新申请`;
        }
      }

      if (failNote) {
        const issueId = await openPrecheckIssueInTx(client, {
          applicationId: row.application_id, note: failNote, reason: docsGateFailed ? 'docs_gate' : 'remote_pin', actorId,
        });
        const updated = await client.query(
          `UPDATE application_releases
              SET status = 'precheck_failed', precheck_note = $2, precheck_attempts = precheck_attempts + 1
            WHERE id = $1 AND status = $3
            RETURNING ${RELEASE_COLUMNS}`,
          [releaseId, failNote, guardStatus],
        );
        // 守卫落空 = 拿锁重读后被并发裁决抢先（理论上 advisory lock + FOR UPDATE 已排他，兜底）：
        // 整笔回滚（issue/审计都不留），绝不把已批准的行覆盖回 precheck_failed。
        if (updated.rows?.length !== 1) throw lostStatusRace(releaseId, guardStatus);
        await insertAudit(client, {
          actorId, action: ACTIONS.USER_RELEASE_PRECHECK_RAN, target: releaseId,
          details: {
            application_id: row.application_id, release_id: releaseId, outcome: 'failed',
            attempts: Number(updated.rows[0].precheck_attempts), note: failNote.slice(0, 400), issue_id: issueId,
          },
        });
        await client.query('COMMIT');
        return { outcome: 'failed', release: toReleaseDto(updated.rows[0]), note: failNote, issue_id: issueId };
      }

      // ③ **M2：确定性预检过了 ≠ 评审过了**。不再直接跳 `pending_approval`，而是把评审 agent 的
      // 作业排进既有 `run_queue`，release **停在 `pending_precheck`**（`precheck_run_id` 就此不再是死 NULL）。
      // 没有可用 reviewer 工位 ⇒ 原地不动（只多一条原因 + attempts）：既不静默放行（§9.2 基础设施
      // 失败不得绕过门禁），也不把平台缺工位算成 owner 的错（不开 issue）。
      const seat = await loadReviewerSeat(client);
      if (!seat) {
        const waitingNote = '确定性预检已过，但平台上没有可用的 reviewer 工位（account_type=service + reviewer 角色 + running 容器）：release 停在 pending_precheck，等工位上线后重跑预检即可入队';
        const waiting = await client.query(
          `UPDATE application_releases
              SET status = 'pending_precheck', precheck_note = $2,
                  precheck_attempts = LEAST(precheck_attempts + 1, $4::int),
                  precheck_run_id = NULL
            WHERE id = $1 AND status = $3
            RETURNING ${RELEASE_COLUMNS}`,
          // nit（PR #1403）：无工位是**平台基础设施**状态，不是 owner 的尝试次数——admin 反复点预检
          // 会让 `precheck_attempts` 无限涨（那列的口径是「平台侧预检跑了几次」）。封顶在
          // `RELEASE_PRECHECK_ATTEMPTS_CAP`：只封顶「无工位」这条腿（失败腿照旧递增，那是真尝试）。
          [releaseId, waitingNote, guardStatus, RELEASE_PRECHECK_ATTEMPTS_CAP],
        );
        if (waiting.rows?.length !== 1) throw lostStatusRace(releaseId, guardStatus);
        await insertAudit(client, {
          actorId, action: ACTIONS.USER_RELEASE_PRECHECK_RAN, target: releaseId,
          details: { application_id: row.application_id, release_id: releaseId, outcome: 'waiting_reviewer', attempts: Number(waiting.rows[0].precheck_attempts), note: waitingNote },
        });
        await client.query('COMMIT');
        log?.warn?.(`[releases] release=${releaseId} 预检已过但无 reviewer 工位 → 停在 pending_precheck`);
        return { outcome: 'waiting_reviewer', release: toReleaseDto(waiting.rows[0]), note: waitingNote };
      }

      // ③.5 **评审暂存（§9.2 / checklist-gate §3.3，切片 7 最后一环）**：runner 对
      // `projects_ro/<reviewerUserId>/<appId>` 做 existsSync，拷贝不在盘 ⇒ `prepare_cwd_failed` 重排队
      // 烧 attempts ⇒ 重试耗尽 `precheck_failed`。所以**入队之前**把申请人应用目录发布进 reviewer
      // 自己的 projects_ro（复用 `projects-ro.js` 的同一套拷贝机制：realpath 拒链/原子发布/重跑覆盖；
      // 排除清单 `REVIEWER_COPY_EXCLUDES`）。fs 纪律：不在 DB 事务里做——先提交这条只读事务
      // （通过腿零写入，提交只为放锁），fs 完再开**事务 2** 拿锁重读做入队写。
      const ownerFacts = await loadUserFacts(client, row.owner_user_id);
      const prevRunId = row.precheck_run_id ?? null;
      await client.query('COMMIT'); // 事务 1（只读）到此为止；下面的写全部在事务 2

      const stageRoot = userSpaceRoot || envUserSpaceRoot();
      if (stageRoot) {
        try {
          // 目标形状与 `precheckReviewCwd(seat.reviewer_user_id, app)` 逐字同序：段一 = 容器归属人
          // （评审腿 = reviewer 自己的 user id），段二 = 应用 id；源 = owner 的 `projects/<appId>`。
          publishReviewerReviewCopy({
            userSpaceRoot: stageRoot,
            reviewerFdeName: seat.fde_name,
            reviewerUserId: seat.reviewer_user_id,
            ownerFdeName: ownerFacts?.fde_name ?? null,
            applicationId: row.application_id,
            fs: fsImpl, log,
          });
        } catch (err) {
          // 发布失败 ⇒ fail-closed 的失败腿（口径同「钉死 commit 漂移」腿）：`precheck_failed` +
          // `precheck_note`，**不开 issue**（发布环节的基础设施错，不归 owner 的错；owner 侧无新处置
          // 动作可教，note 里带真实原因即可）。评审作业未入队，重跑预检会重新发布（原子覆盖）。
          const failNote = `评审只读副本发布失败（fail-closed，评审作业未入队）：${err?.message ?? err}`;
          await client.query('BEGIN');
          await lockApplication(client, row.application_id);
          const stagedFailed = await client.query(
            `UPDATE application_releases
                SET status = 'precheck_failed', precheck_note = $2, precheck_attempts = precheck_attempts + 1
              WHERE id = $1 AND status = $3
              RETURNING ${RELEASE_COLUMNS}`,
            [releaseId, failNote, guardStatus],
          );
          if (stagedFailed.rows?.length !== 1) throw lostStatusRace(releaseId, guardStatus);
          await insertAudit(client, {
            actorId, action: ACTIONS.USER_RELEASE_PRECHECK_RAN, target: releaseId,
            details: {
              application_id: row.application_id, release_id: releaseId, outcome: 'staging_failed',
              attempts: Number(stagedFailed.rows[0].precheck_attempts), note: failNote.slice(0, 400),
            },
          });
          await client.query('COMMIT');
          log?.warn?.(`[releases] release=${releaseId} 评审副本发布失败 → precheck_failed：${err?.message ?? err}`);
          return { outcome: 'failed', release: toReleaseDto(stagedFailed.rows[0]), note: failNote };
        }
      } else {
        // 拿不到宿主根（配置炸了/旧调用方显式置空）：不发布，runner 的 existsSync fail-closed 链兜住
        // （宁可 `prepare_cwd_failed` 重排队烧尽后 `precheck_failed`，不可静默放行）。
        log?.warn?.(`[releases] release=${releaseId} 无 userSpaceRoot ⇒ 跳过评审副本发布（runner 侧 fail-closed 兜底）`);
      }

      // 事务 2（入队写腿）：重新拿锁 + 全量重读，判据只认锁后行（TOCTOU 口径同事务 1）；fs 窗口里
      // 并发重跑可能已抢先入队 ⇒ 状态 + `precheck_run_id` 双守卫，输了 ⇒ 409（已发布的副本不脏：
      // 赢家 run 终态时同路径删除，或下次重跑原子覆盖）。
      await client.query('BEGIN');
      await lockApplication(client, row.application_id);
      const reread = await client.query(RELEASE_LOCKED_REREAD_SQL, [releaseId]);
      const row2 = reread.rows?.[0];
      if (!row2) throw new ReleaseError('release_not_found', `发布 ${releaseId} 在副本发布窗口内被删除`, { httpStatus: 404, en: `release ${releaseId} vanished while the reviewer copy was being published` });
      if (row2.status !== guardStatus || (row2.precheck_run_id ?? null) !== prevRunId) throw lostStatusRace(releaseId, guardStatus);

      // copilot 独立验收 B2 的第二条腿（TOCTOU 收窗，事实侧）：预置条件事实与钉 SHA 都发生在**发布副本
      // 之前**；若 owner 的 run 在「读事实 → cpSync → 入队」窗口里改了工作区/漂了 HEAD，副本内容就与钉住的
      // commit 对不上。这里在发布副本**之后**、入队之前，现查 `git_light_snapshots` 的**原表 facts**
      // （缺省 `readLocalGitFacts`，读原表不跑 git，新鲜度与灯共用 `GIT_LIGHT_FRESH_MS` 一份口径 D9/#1276；
      // B-1：不能读灯投影——`projectRepo` 键集合不含 head_sha，读投影会让生产缺省数据面恒判「没有 head_sha 格」）
      // 复核两条：① 工作区仍干净；② 事实的 head_sha === 钉死的 commit_sha。
      // 不满足 ⇒ 既有 fail-closed 腿（precheck_failed + note，不入队，不开 issue：基础设施/竞态窗口，
      // 非 owner 的新处置动作；重跑预检会重新发布副本再复核）。
      // 取舍：事实是 runner 周期上报的，不是实时 git —— 这里只能保证「最后一次上报时仍一致」，把窗口从
      // 「申请→入队」收到「最后一次上报→入队」；零窗口要求 portal 跑 git，那违反 D9（平台不跑 git）。另：
      // 无 userSpaceRoot（上面跳过发布）时不复核：runner 的 existsSync fail-closed 链本就兑住那条腿。
      if (stageRoot) {
        const factsNow = await readWindowFacts({ fdeId: row2.owner_user_id, cwd: `~/projects/${row2.application_id}`, nowMs: now().getTime() });
        const drift = evaluatePublishWindowDrift(factsNow, { sourceBranch: row2.source_branch, commitSha: row2.commit_sha });
        if (drift) {
          const driftNote = `发布副本后的 TOCTOU 复核未通过（fail-closed，评审作业未入队）：${drift}`;
          const drifted = await client.query(
            `UPDATE application_releases
                SET status = 'precheck_failed', precheck_note = $2, precheck_attempts = precheck_attempts + 1
              WHERE id = $1 AND status = $3
              RETURNING ${RELEASE_COLUMNS}`,
            [releaseId, driftNote, guardStatus],
          );
          if (drifted.rows?.length !== 1) throw lostStatusRace(releaseId, guardStatus);
          await insertAudit(client, {
            actorId, action: ACTIONS.USER_RELEASE_PRECHECK_RAN, target: releaseId,
            details: {
              application_id: row2.application_id, release_id: releaseId, outcome: 'toctou_recheck_failed',
              attempts: Number(drifted.rows[0].precheck_attempts), note: driftNote.slice(0, 400),
            },
          });
          await client.query('COMMIT');
          log?.warn?.(`[releases] release=${releaseId} 发布窗口 TOCTOU 复核失败 → precheck_failed：${drift}`);
          return { outcome: 'failed', release: toReleaseDto(drifted.rows[0]), note: driftNote };
        }
      }

      const { runId: reviewRunId, sessionId: reviewSessionId } = await enqueuePrecheckReviewRun(client, { row: row2, releaseId, seat });

      const updated = await client.query(
        `UPDATE application_releases
            SET status = 'pending_precheck', precheck_note = NULL, precheck_run_id = $2,
                precheck_attempts = precheck_attempts + 1
          WHERE id = $1 AND status = $3 AND precheck_run_id IS NOT DISTINCT FROM $4
          RETURNING ${RELEASE_COLUMNS}`,
        [releaseId, reviewRunId, guardStatus, prevRunId],
      );
      if (updated.rows?.length !== 1) throw lostStatusRace(releaseId, guardStatus);
      // 确定性预检通过 ⇒ 同事务关闭本应用 `source='precheck'` 的 open issue（带 note，PR #1388 评审：
      // 失败原因修好后不许永久挂着；owner 页面只该看到还欠的）。
      await client.query(
        `UPDATE application_issues
            SET status = 'closed', closed_by = $2, closed_at = $3, closed_note = $4
          WHERE application_id = $1 AND source = 'precheck' AND status = 'open'`,
        [row2.application_id, actorId, now(), `平台侧确定性预检已通过（release ${releaseId}，commit ${String(row2.commit_sha).slice(0, 12)}…）；评审作业已入队 run ${reviewRunId}`],
      );
      await insertAudit(client, {
        actorId, action: ACTIONS.USER_RELEASE_PRECHECK_RAN, target: releaseId,
        details: {
          application_id: row2.application_id, release_id: releaseId, outcome: 'queued',
          attempts: Number(updated.rows[0].precheck_attempts), commit_sha: row2.commit_sha,
          precheck_run_id: reviewRunId, reviewer_user_id: seat.reviewer_user_id,
        },
      });
      await client.query('COMMIT');
      log.log?.(`[releases] release=${releaseId} 确定性预检通过 → 评审副本已发布 + 评审作业入队 run=${reviewRunId}（session ${reviewSessionId}），release 停在 pending_precheck`);
      return { outcome: 'queued', release: toReleaseDto(updated.rows[0]), review_run_id: reviewRunId };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * **申请发布**（owner 业务面提交，§9.2）。事务序：BEGIN → 每应用锁 → 应用闸（owner/kind/status）
   * → 在飞闸 → 预置条件（新鲜容器侧事实）→ Git host 只读 API 钉 commit（fail-closed）
   * → INSERT（status=pending_precheck, release_no=NULL）→ 审计 → COMMIT。
   * 预置条件失败 ⇒ 同事务落 `application_issues` + 审计并**照常提交**（issue 是要留下的），再抛 409；
   * Git host 不可达 ⇒ 回滚（没有可留下的东西）抛 502（fail-closed，不猜 SHA）。
   * 受理后**同一次调用内顺带跑平台侧预检**（评审 agent 的 run 排队属未做的后半；本切片的预检是
   * 平台侧机械判据），预检自身的迁移/审计在 runPlatformPrecheck 自己的事务里。
   */
  async function requestRelease({ applicationId, actorId, notes, sourceBranch } = {}) {
    if (!applicationId || typeof applicationId !== 'string') throw badInput('applicationId 必填', 'applicationId is required', 'application_id');
    if (!actorId || typeof actorId !== 'string') throw badInput('actorId 必填', 'actorId is required', 'actor_id');
    const branch = cleanSourceBranch(sourceBranch);
    const cleanNotesValue = cleanOptionalText(notes, 'notes', RELEASE_NOTES_MAX);

    const client = await pool.connect();
    let releaseId = null;
    let pinnedSha = null;
    let committed = false;
    try {
      await client.query('BEGIN');
      await lockApplication(client, applicationId);

      const app = await loadApplication(client, applicationId);
      if (!app) {
        throw new ReleaseError('release_application_not_found', `application ${applicationId} 不存在`, { httpStatus: 404, en: `application ${applicationId} does not exist` });
      }
      if (app.owner_user_id !== actorId) {
        throw new ReleaseError('release_not_owner', '只有应用 owner 能提交发布申请（§9.2：owner 从业务面提交）', {
          httpStatus: 403, en: 'only the application owner can submit a release request (§9.2)',
        });
      }
      if (app.kind !== 'project') {
        throw new ReleaseError('release_not_project', `只有 kind=project 的应用进入发布生命周期（当前 kind=${app.kind}，§9.1）`, {
          httpStatus: 409, en: `only kind=project applications enter the release lifecycle (current kind=${app.kind}, §9.1)`,
        });
      }
      if (app.status !== 'active') {
        throw new ReleaseError('release_application_not_active', `应用状态是 ${app.status}，只有 active 可申请发布`, {
          httpStatus: 409, en: `application status is ${app.status}; only active applications can request a release`,
        });
      }

      // 在飞唯一（§3.2 部分唯一索引的应用侧预检；INSERT 处 23505 兜底）。
      const inflight = await client.query(
        `SELECT id FROM application_releases WHERE application_id = $1 AND status IN ('pending_precheck','pending_approval')`,
        [applicationId],
      );
      if (inflight.rows?.length > 0) {
        throw new ReleaseError('release_inflight_exists', `应用已有在飞发布 ${inflight.rows[0].id}（pending_precheck/pending_approval 占坑）：先走完或等它落终态再申请`, {
          httpStatus: 409, en: `the application already has an in-flight release ${inflight.rows[0].id}: wait for it to reach a terminal state before requesting again`,
        });
      }

      // 预置条件：新鲜容器侧事实（不跑 git、不读 .git，D9）。
      const facts = await readFacts({ fdeId: app.owner_user_id, cwd: `~/projects/${applicationId}` });
      const pre = evaluatePreconditions(facts, { sourceBranch: branch });
      if (!pre.ok) {
        const issueId = await openPrecheckIssueInTx(client, { applicationId, note: pre.note, reason: pre.reason, actorId });
        await insertAudit(client, {
          actorId, action: ACTIONS.USER_RELEASE_PRECONDITION_FAILED, target: `app:${applicationId}`,
          details: { application_id: applicationId, reason: pre.reason, issue_id: issueId, source_branch: branch },
        });
        await client.query('COMMIT');
        // issue + 审计已随 COMMIT 落账（失败原因必须留下，§9.2「stored reason + issue」）。
        throw new ReleaseError('release_precondition_failed', pre.note, {
          httpStatus: 409,
          en: 'the release preconditions are not met (fresh container-side facts say so); an issue was opened with the reason',
          details: { reason: pre.reason, issue_id: issueId },
        });
      }

      // commit 钉死：远端 source_branch 头（只读 API；不可达 ⇒ fail-closed 拒绝，不落行）。
      const ownerFacts = await loadUserFacts(client, app.owner_user_id);
      pinnedSha = await readPinnedHead({ application: app, branch, fdeName: ownerFacts?.fde_name ?? null });

      releaseId = newId('rel');
      const inserted = await client.query(
        `INSERT INTO application_releases
           (id, application_id, release_no, source_branch, commit_sha, notes, status, precheck_attempts, requested_by, created_at)
         VALUES ($1, $2, NULL, $3, $4, $5, 'pending_precheck', 0, $6, $7)
         RETURNING ${RELEASE_COLUMNS}`,
        [releaseId, applicationId, branch, pinnedSha, cleanNotesValue, actorId, now()],
      );
      await insertAudit(client, {
        actorId, action: ACTIONS.USER_RELEASE_REQUESTED, target: releaseId,
        details: {
          application_id: applicationId, release_id: releaseId, source_branch: branch, commit_sha: pinnedSha,
          notes: cleanNotesValue === null ? null : cleanNotesValue.slice(0, 200),
        },
      });
      await client.query('COMMIT');
      committed = true;
    } catch (err) {
      // COMMIT 已成 ⇒ **不再补 ROLLBACK**（PR #1388 评审 N5：预置条件腿「COMMIT 后照常抛 409」曾走
      // catch 打一次伪回滚）；只回滚真没提交的事务。
      if (!committed) await client.query('ROLLBACK').catch(() => {});
      // 23505 按**约束名**翻码（PR #1388 评审）：只有在飞部分唯一索引翻 `release_inflight_exists`；
      // 其它约束名的 23505（外键/其它唯一）是程序/数据问题，原样上抛（边界 500），不伪装成业务 409。
      if (err?.code === '23505' && err?.constraint === 'application_releases_inflight_uq' && err.httpStatus === undefined) {
        throw new ReleaseError('release_inflight_exists', '在飞唯一被部分唯一索引兜住（并发申请撞车）：整笔事务已回滚', {
          httpStatus: 409, en: 'the in-flight partial unique index caught a concurrent request: the transaction rolled back',
        });
      }
      throw err;
    } finally {
      // 预检**不占这条连接**（PR #1388 评审 N5）：事务腿结束就归还，runPlatformPrecheck 自己另拿一条，
      // 同一请求不再同时持两条连接。
      client.release();
    }
    // COMMIT 之后的腿（日志 + 预检）在事务 try/catch **外面**：预检出错不再碰这条已归还的连接，
    // 也没有「COMMIT 后又走 catch 的 ROLLBACK」这种伪回滚。预检在自己的事务里迁移状态并记自己的审计。
    log.log?.(`[releases] app=${applicationId} release=${releaseId} 受理：commit ${pinnedSha.slice(0, 12)}… @ ${branch}（钉死）`);
    const checked = await runPlatformPrecheck({ releaseId, actorId });
    return { release: checked.release, precheck: { outcome: checked.outcome, note: checked.note ?? null, issue_id: checked.issue_id ?? null, review_run_id: checked.review_run_id ?? null } };
  }

  async function loadReleaseForUpdate(client, releaseId) {
    const first = await client.query(
      `SELECT r.id, r.application_id, r.release_no, r.source_branch, r.commit_sha, r.status, r.requested_by,
              a.owner_user_id
         FROM application_releases r JOIN applications a ON a.id = r.application_id
        WHERE r.id = $1`,
      [releaseId],
    );
    const row = first.rows?.[0];
    if (!row) throw new ReleaseError('release_not_found', `发布 ${releaseId} 不存在`, { httpStatus: 404, en: `release ${releaseId} does not exist` });
    await lockApplication(client, row.application_id);
    const again = await client.query(
      `SELECT ${RELEASE_COLUMNS} FROM application_releases WHERE id = $1 FOR UPDATE`,
      [releaseId],
    );
    const locked = again.rows?.[0];
    if (!locked) throw new ReleaseError('release_not_found', `发布 ${releaseId} 在锁窗口内被删除`, { httpStatus: 404, en: `release ${releaseId} vanished inside the lock window` });
    return { ...row, ...locked };
  }

  /**
   * **审批**（§9.2：admin 在业务面审批台批准/驳回）。
   * 仅 roles.is_admin；**禁止自批**（403）；只有 pending_approval 可裁决（其余 409）。
   * 批准：每应用锁内 `release_no = COALESCE(MAX,0)+1` 原子发放（唯一索引冲突重试）；
   * 驳回：不耗号（release_no 保持 NULL，记录留原因）。同事务审计。
   */
  async function decideRelease({ releaseId, decision, actorId, note } = {}) {
    if (!releaseId || typeof releaseId !== 'string') throw badInput('releaseId 必填', 'releaseId is required', 'release_id');
    if (decision !== 'approved' && decision !== 'rejected') {
      throw badInput('decision 只能是 approved 或 rejected', 'decision must be approved or rejected', 'decision');
    }
    if (!actorId || typeof actorId !== 'string') throw badInput('actorId 必填', 'actorId is required', 'actor_id');
    const cleanNote = cleanOptionalText(note, 'note', RELEASE_NOTES_MAX);

    const actor = await loadUserFacts(pool, actorId);
    if (actor?.is_admin !== true) {
      throw new ReleaseError('release_not_admin', '只有管理员能裁决发布（roles.is_admin，§9.2）', {
        httpStatus: 403, en: 'only admins can decide a release (roles.is_admin, §9.2)',
      });
    }

    const client = await pool.connect();
    const MAX_NO_RETRIES = 2;
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await client.query('BEGIN');
          const row = await loadReleaseForUpdate(client, releaseId);
          if (row.requested_by === actorId) {
            throw new ReleaseError('release_self_approval_forbidden', '禁止自批：申请人不能裁决自己的发布（§13.1）', {
              httpStatus: 403, en: 'self-approval is forbidden: the requester cannot decide their own release (§13.1)',
            });
          }
          if (row.status !== 'pending_approval') {
            throw new ReleaseError('release_bad_status', `发布当前状态是 ${row.status}，只有 pending_approval 可裁决`, {
              httpStatus: 409, en: `release status is ${row.status}; only pending_approval can be decided`,
            });
          }
          let updated;
          if (decision === 'approved') {
            const next = await client.query(
              `SELECT COALESCE(MAX(release_no), 0) + 1 AS next_no FROM application_releases WHERE application_id = $1`,
              [row.application_id],
            );
            updated = await client.query(
              `UPDATE application_releases
                  SET status = 'approved', release_no = $2, decided_by = $3, decided_at = $4, decision_note = $5
                WHERE id = $1
                RETURNING ${RELEASE_COLUMNS}`,
              [releaseId, Number(next.rows[0].next_no), actorId, now(), cleanNote],
            );
          } else {
            updated = await client.query(
              `UPDATE application_releases
                  SET status = 'rejected', decided_by = $2, decided_at = $3, decision_note = $4
                WHERE id = $1
                RETURNING ${RELEASE_COLUMNS}`,
              [releaseId, actorId, now(), cleanNote],
            );
          }
          await insertAudit(client, {
            actorId,
            action: decision === 'approved' ? ACTIONS.ADMIN_RELEASE_APPROVED : ACTIONS.ADMIN_RELEASE_REJECTED,
            target: releaseId,
            details: {
              application_id: row.application_id, release_id: releaseId,
              release_no: updated.rows[0].release_no ?? null,
              commit_sha: row.commit_sha,
              note: cleanNote === null ? null : cleanNote.slice(0, 200),
            },
          });
          await client.query('COMMIT');
          log.log?.(`[releases] release=${releaseId} → ${decision}${decision === 'approved' ? `（release_no=${updated.rows[0].release_no}）` : '（不耗号）'}`);
          return toReleaseDto(updated.rows[0]);
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          // (application_id, release_no) 唯一索引冲突 ⇒ 重读 MAX 重试（advisory lock 下理论不该发生，兜底）。
          // **只认约束名 `application_releases_app_no_uq`**（PR #1388 评审）：其它 23505 不是发号冲突，
          // 不重试也不翻码，原样上抛（重试只会把真冲突拖成多次往返）。
          if (err?.code === '23505' && err?.constraint === 'application_releases_app_no_uq'
              && decision === 'approved' && attempt < MAX_NO_RETRIES) continue;
          throw err;
        }
      }
    } finally {
      client.release();
    }
  }

  /** 读侧可见性（owner / 直属主管 / admin；口径同 §4.1/subject-resolver「只认直属、不递归」）。 */
  async function assertCanRead(clientOrPool, { appRow, actorId }) {
    if (!actorId || typeof actorId !== 'string') throw badInput('actorId 必填', 'actorId is required', 'actor_id');
    const actor = await loadUserFacts(clientOrPool, actorId);
    if (actor?.is_admin === true) return actor;
    if (appRow.owner_user_id === actorId) return actor;
    if (appRow.owner_supervisor_id != null && appRow.owner_supervisor_id === actorId) return actor;
    throw new ReleaseError('release_forbidden', '发布仅对 owner、直属主管与管理员可见（§4.1 口径）', {
      httpStatus: 403, en: 'a release is visible only to its owner, the direct supervisor, and admins (§4.1)',
    });
  }

  /** 读侧：某应用的发布列表（owner/主管/admin 可见；最新在前）。 */
  async function listReleasesForApplication({ applicationId, actorId } = {}) {
    if (!applicationId || typeof applicationId !== 'string') throw badInput('applicationId 必填', 'applicationId is required', 'application_id');
    const app = await loadApplication(pool, applicationId);
    if (!app) throw new ReleaseError('release_application_not_found', `application ${applicationId} 不存在`, { httpStatus: 404, en: `application ${applicationId} does not exist` });
    const ownerRow = await loadUserFacts(pool, app.owner_user_id);
    await assertCanRead(pool, { appRow: { owner_user_id: app.owner_user_id, owner_supervisor_id: ownerRow?.supervisor_id ?? null }, actorId });
    const res = await pool.query(
      `SELECT ${RELEASE_COLUMNS} FROM application_releases
        WHERE application_id = $1 ORDER BY created_at DESC, id DESC`,
      [applicationId],
    );
    return { items: (res.rows ?? []).map(toReleaseDto) };
  }

  /** 读侧：单条发布（同可见性）。 */
  async function getRelease({ releaseId, actorId } = {}) {
    if (!releaseId || typeof releaseId !== 'string') throw badInput('releaseId 必填', 'releaseId is required', 'release_id');
    const res = await pool.query(
      `SELECT r.id, r.application_id, r.release_no, r.source_branch, r.commit_sha, r.notes, r.status,
              r.precheck_run_id, r.precheck_attempts, r.precheck_note, r.requested_by,
              r.decided_by, r.decided_at, r.decision_note, r.created_at,
              a.owner_user_id, owner_u.supervisor_id AS owner_supervisor_id
         FROM application_releases r
         JOIN applications a ON a.id = r.application_id
         JOIN users owner_u ON owner_u.id = a.owner_user_id
        WHERE r.id = $1`,
      [releaseId],
    );
    const row = res.rows?.[0];
    if (!row) throw new ReleaseError('release_not_found', `发布 ${releaseId} 不存在`, { httpStatus: 404, en: `release ${releaseId} does not exist` });
    await assertCanRead(pool, { appRow: { owner_user_id: row.owner_user_id, owner_supervisor_id: row.owner_supervisor_id }, actorId });
    return { release: toReleaseDto(row) };
  }

  /** 审批队列（§4.2/§9.2：审批属业务面、admin 专用；默认只列 pending_approval）。 */
  async function listPendingApprovals({ actorId, status = 'pending_approval' } = {}) {
    if (!actorId || typeof actorId !== 'string') throw badInput('actorId 必填', 'actorId is required', 'actor_id');
    if (!RELEASE_STATUSES.includes(status)) throw badInput('status 不在发布状态枚举内', 'status is not a release status', 'status');
    const actor = await loadUserFacts(pool, actorId);
    if (actor?.is_admin !== true) {
      throw new ReleaseError('release_not_admin', '发布审批队列仅管理员可见', { httpStatus: 403, en: 'the release approval queue is admin-only' });
    }
    const res = await pool.query(
      `SELECT r.id, r.application_id, r.release_no, r.source_branch, r.commit_sha, r.notes, r.status,
              r.precheck_run_id, r.precheck_attempts, r.precheck_note, r.requested_by,
              r.decided_by, r.decided_at, r.decision_note, r.created_at,
              a.display_name, a.owner_user_id
         FROM application_releases r JOIN applications a ON a.id = r.application_id
        WHERE r.status = $1
        ORDER BY r.created_at ASC, r.id ASC`,
      [status],
    );
    return { items: (res.rows ?? []).map((row) => ({ ...toReleaseDto(row), display_name: row.display_name, owner_user_id: row.owner_user_id })) };
  }

  /**
   * 读侧：**最近批准发布**列表（§4.3「recent approved releases」，即 0081 `application_releases_approved_idx`
   * 的读腿；PR #1388 评审第 7 条）。只有 `status='approved'` 的行对**任何登录用户**开放（应用名 /
   * release_no / 批准时间 / commit 是批准后的平台事实）；pending / rejected / precheck_failed 不外泄
   * （仍走 listReleasesForApplication / getRelease 的 owner/主管/admin 可见性）。
   * `actorId` 仅要求存在（鉴权到「已登录」在 http.js requireSession 边界）；可选按应用过滤；缺省 20 条、上限 100。
   */
  async function listApprovedReleases({ actorId, applicationId = null, limit } = {}) {
    if (!actorId || typeof actorId !== 'string') throw badInput('actorId 必填', 'actorId is required', 'actor_id');
    if (applicationId !== null && typeof applicationId !== 'string') {
      throw badInput('applicationId 若提供必须是字符串', 'applicationId, when provided, must be a string', 'application_id');
    }
    let capped = 20;
    if (limit !== undefined && limit !== null && limit !== '') {
      const n = Number(limit);
      if (!Number.isInteger(n) || n < 1) throw badInput('limit 必须是正整数', 'limit must be a positive integer', 'limit');
      capped = Math.min(n, 100);
    }
    const res = await pool.query(
      `SELECT r.id, r.application_id, r.release_no, r.source_branch, r.commit_sha, r.notes, r.status,
              r.precheck_run_id, r.precheck_attempts, r.precheck_note, r.requested_by,
              r.decided_by, r.decided_at, r.decision_note, r.created_at,
              a.display_name
         FROM application_releases r JOIN applications a ON a.id = r.application_id
        WHERE r.status = 'approved' AND ($1::text IS NULL OR r.application_id = $1)
        ORDER BY r.decided_at DESC NULLS LAST, r.id DESC
        LIMIT $2`,
      [applicationId, capped],
    );
    return { items: (res.rows ?? []).map((row) => ({ ...toReleaseDto(row), display_name: row.display_name ?? null })) };
  }

  return { requestRelease, runPlatformPrecheck, decideRelease, listReleasesForApplication, getRelease, listPendingApprovals, listApprovedReleases };
}

// ---------------------------------------------------------------------------
// 缺省 Git host 只读客户端（两种 mode，§8.4「不假设 admin key 存在」）
// ---------------------------------------------------------------------------

/**
 * 只读分支头客户端：`readBranchHead({ application, branch, fdeName }) → 40-hex sha`。
 *   · `mode='minted'`：用 `git_hosts.admin_key` 走管理 API 的**读**路径（gitea `token` 头 /
 *     gitlab `private-token` 头，形状同 git-mint.js 的写侧请求）；
 *   · `mode='per_fde_pat'`：用**应用属主自己的 PAT**——从平台独占凭据文件取该 host 那一行的 token；
 *     路径解析与读取复用 `git-credential.js#getPlatformCredentialPath` / `readCredentialFile`
 *     （PR #1388 评审 N3：逃逸检查与 `O_NOFOLLOW` 只在那边有，本模块不自己拼路径；#399）；
 *     属主没配凭据 ⇒ 抛错（fail-closed，绝不回退到 admin key，也不跑 git）。
 * 任何网络/超时/非 2xx/形状不合 ⇒ 抛 ReleaseError（调用方 fail-closed）。凭据值绝不进错误消息。
 */
export function createGitHostReader({
  pool, config = {}, fetchImpl = fetch, timeoutMs = 10_000,
  readFileImpl = (p) => readCredentialFile(p), log = console,
} = {}) {
  async function findHostRow(repoHost) {
    const res = await pool.query('SELECT id, base_url, provider, admin_key, mode FROM git_hosts');
    const want = String(repoHost ?? '').toLowerCase();
    for (const row of res.rows ?? []) {
      try {
        if (new URL(row.base_url).host.toLowerCase() === want) return row;
      } catch { /* 脏配置行认不出 host，跳过（不猜） */ }
    }
    throw new ReleaseError('release_repo_host_unregistered', `repo_host=${repoHost} 不在已配置的 git hosts 里（§8.4 绑定前提）`, {
      httpStatus: 409, en: `repo_host=${repoHost} is not a configured git host (§8.4 binding precondition)`,
    });
  }

  /**
   * per_fde_pat：从属主的平台凭据文件里取该 host 行的 token（`scheme://user:token@host`）。
   * 路径/读取复用 git-credential（N3）：`getPlatformCredentialPath` 做逃逸检查，`readCredentialFile`
   * 带 `O_NOFOLLOW`（缺省 readFileImpl；测试可注入）。路径解析/读取的一切失败（根未配置、fde_name
   * 非法、目录被篡改、文件不存在）都按「没有可用 PAT」处理（fail-closed；路径与凭据值不进错误消息）。
   */
  function readOwnerPat({ fdeName, host }) {
    if (!fdeName) {
      throw new ReleaseError('release_owner_seat_missing', '应用属主没有 fde_name，无法定位其 Git 凭据（per_fde_pat 模式）', {
        httpStatus: 502, en: 'the application owner has no fde_name, so their git credential cannot be located (per_fde_pat mode)',
      });
    }
    let contents = '';
    try {
      contents = readFileImpl(getPlatformCredentialPath(config, fdeName).target);
    } catch { contents = ''; }
    for (const line of String(contents).split('\n')) {
      const m = /^[a-z][a-z0-9+.-]*:\/\/([^:@/]+):([^@/]+)@(.+)$/i.exec(line.trim());
      if (!m) continue;
      if (m[3].toLowerCase() === host) {
        try { return decodeURIComponent(m[2]); } catch { return m[2]; }
      }
    }
    throw new ReleaseError('release_owner_pat_missing', '应用属主在该 Git host 上没有可用的 PAT（per_fde_pat 模式 fail-closed）', {
      httpStatus: 502, en: 'the application owner has no usable PAT on this git host (per_fde_pat mode fails closed)',
    });
  }

  return {
    async readBranchHead({ application, branch, fdeName }) {
      const hostRow = await findHostRow(application.repo_host);
      const base = String(hostRow.base_url).replace(/\/+$/, '');
      const host = new URL(hostRow.base_url).host.toLowerCase();
      const branchSeg = encodeURIComponent(branch);
      let url; let headers; let shaFrom;
      const minted = hostRow.mode === 'minted';
      const token = minted ? hostRow.admin_key : readOwnerPat({ fdeName, host });
      if (minted && (typeof token !== 'string' || token.trim() === '')) {
        throw new ReleaseError('release_admin_key_missing', `git host ${hostRow.provider} 是 minted 模式但 admin_key 未配置`, { httpStatus: 502, en: `git host ${hostRow.provider} is minted mode but has no admin key configured` });
      }
      if (hostRow.provider === 'gitea') {
        url = `${base}/api/v1/repos/${application.repo_org}/${application.repo_name}/branches/${branchSeg}`;
        headers = { authorization: `token ${token}` };
        // Gitea/Forgejo 的分支对象里是 `PayloadCommit`，字段叫 **`id`**（没有 `commit.sha`；PR #1388
        // 评审 BLOCKER-2：只读 `commit.sha` 对真 Gitea 永远 502）；`sha` 放前面兼容自造变体。
        shaFrom = (data) => data?.commit?.sha ?? data?.commit?.id;
      } else if (hostRow.provider === 'gitlab') {
        url = `${base}/api/v4/projects/${encodeURIComponent(`${application.repo_org}/${application.repo_name}`)}/repository/branches/${branchSeg}`;
        headers = { 'private-token': token };
        shaFrom = (data) => data?.commit?.id;
      } else if (hostRow.provider === 'github') {
        // github 无 minted（git-hosts.js modeFor 口径：minted 仅 gitea/gitlab）⇒ 必是 per_fde_pat。
        const apiBase = host === 'github.com' ? 'https://api.github.com' : `${base}/api/v3`;
        url = `${apiBase}/repos/${application.repo_org}/${application.repo_name}/branches/${branchSeg}`;
        headers = { authorization: `token ${token}` };
        shaFrom = (data) => data?.sha ?? data?.commit?.sha;
      } else {
        throw new ReleaseError('release_provider_unsupported', `provider=${hostRow.provider} 不支持只读分支头`, { httpStatus: 502, en: `provider=${hostRow.provider} does not support the read-only branch head endpoint` });
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref?.();
      try {
        const response = await fetchImpl(url, { method: 'GET', headers: { accept: 'application/json', ...headers }, signal: controller.signal });
        const text = await response.text();
        if (!response.ok) {
          throw new ReleaseError('release_git_request_failed', `Git host API 返回 HTTP ${response.status}`, { httpStatus: 502, en: `the git host API returned HTTP ${response.status}` });
        }
        let data;
        try { data = JSON.parse(text); } catch { data = null; }
        const sha = shaFrom(data);
        if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
          throw new ReleaseError('release_git_response_invalid', 'Git host API 未返回合法的分支头 SHA', { httpStatus: 502, en: 'the git host API did not return a valid branch head SHA' });
        }
        return sha;
      } catch (err) {
        if (err instanceof ReleaseError) throw err;
        // 不透传上游错误文本（可能含凭据），只记形状（口径同 git-mint.js）。
        log.warn?.(`[releases] git host 请求失败：${err?.name === 'AbortError' ? 'timeout' : 'network'}`);
        throw new ReleaseError('release_git_host_unreachable', 'Git host 只读 API 不可达', { httpStatus: 502, en: 'the git host read-only API is unreachable' });
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
