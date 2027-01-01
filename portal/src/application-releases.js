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
// `application_releases_inflight_uq` 兜底（23505 ⇒ `release_inflight_exists`）。
//
// 依赖注入（假库单测零 PG/零网络）：pool / gitHost（只读分支头客户端）/ now（时间源，0081 的
// 时间列由应用侧写）/ readSnapshot（缺省 `gitlight-snapshot.js#readGitLightSnapshot`）/ log。
//
// 未做（切片 7 后半，依赖切片 5/6 落地，见交付报告）：reviewer 服务账号 + 长驻 reviewer 容器 +
// 评审 agent 的 run 排队（`precheck_run_id` 本切片恒 NULL）；§9.3 手工交接不在核心内。
//
// ⚠ 文档门禁：切片 5（`application-transitions.js` 的 checkDocsGate）在并发分支上、本分支不可
// import；本模块自带最小判据 `checkDocsGate`，**合流后可改为复用切片 5 的实现**。
import fs from 'node:fs';
import { newId } from './id.js';
import { ACTIONS } from '../shared/audit-actions.js';
import { readGitLightSnapshot } from './gitlight-snapshot.js';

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

/** 状态机（0081 CHECK 逐字同集）：在飞 = 两个 pending 态；终态 = precheck_failed/approved/rejected。 */
export const RELEASE_STATUSES = Object.freeze(['pending_precheck', 'precheck_failed', 'pending_approval', 'approved', 'rejected']);
export const RELEASE_INFLIGHT = Object.freeze(['pending_precheck', 'pending_approval']);
/** 文档门禁必查的四类（§8.2.1「required docs」逐字；decisions/links 不在门禁内）。 */
export const RELEASE_DOCS_REQUIRED = Object.freeze(['overview', 'requirements', 'design', 'operations']);
/** `source_branch` 默认值（0081 DDL DEFAULT 同值；无 tag/git_ref 输入，§3.2）。 */
export const RELEASE_DEFAULT_BRANCH = 'main';
export const RELEASE_NOTES_MAX = 2000;

function badInput(message, en, field) {
  return new ReleaseError('release_invalid_args', `releases: ${message}`, { en: `releases: ${en}`, details: { field } });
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
 *   缺省 `gitlight-snapshot.js#readGitLightSnapshot`（读 `git_light_snapshots` + 判容器存活）
 */
export function createApplicationReleases({ pool, gitHost, now = () => new Date(), readSnapshot, log = console } = {}) {
  if (!pool || typeof pool.query !== 'function') throw new ReleaseError('release_invalid_args', 'releases: pool required', { en: 'releases: pool is required' });
  if (!gitHost || typeof gitHost.readBranchHead !== 'function') throw new ReleaseError('release_invalid_args', 'releases: gitHost.readBranchHead required', { en: 'releases: gitHost.readBranchHead is required' });
  const readFacts = readSnapshot ?? (({ fdeId, cwd }) => readGitLightSnapshot(pool, { fdeId, cwd }));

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

  async function openPrecheckIssue(client, { applicationId, note, reason, actorId }) {
    const issueId = newId('ais');
    await client.query(
      `INSERT INTO application_issues
         (id, application_id, source, title, body_md, status, severity, line_key, created_by, created_by_kind, created_at)
       VALUES ($1, $2, 'precheck', $3, $4, 'open', 'blocking', $5, $6, 'agent', $7)`,
      [issueId, applicationId, `发布预检未通过：${reason}`,
        `${note}\n\n处置顺序（§9.2）：commit → 清理未跟踪 → push → 重新申请发布。平台不跑 git、不猜状态（D9）。`,
        `precheck:${reason}`, actorId ?? null, now()],
    );
    return issueId;
  }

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
      throw new ReleaseError('release_git_host_unreachable', 'Git host 只读 API 不可达：commit 钉死 fail-closed 拒绝申请（§9.2，绝不猜 SHA）', {
        httpStatus: 502, en: 'the git host read-only API is unreachable: commit pinning fails closed and the request is refused (§9.2, never guess a SHA)',
      });
    }
    if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
      throw new ReleaseError('release_git_response_invalid', 'Git host API 未返回合法的 40 位分支头 SHA', {
        httpStatus: 502, en: 'the git host API did not return a valid 40-hex branch head SHA',
      });
    }
    return sha;
  }

  /**
   * **平台侧预检**（§9.2）：Git host API 核对钉死的 `commit_sha` 仍等于远端 `source_branch` 头、
   * 仓库可达 + 文档门禁。通过 ⇒ `pending_approval`；失败 ⇒ `precheck_failed` + `precheck_note` +
   * `application_issues`；`precheck_attempts` 递增；同事务审计（`user.release_precheck_ran`）。
   * endpoint 腿（重跑）权限：owner 或 admin（§9.2「管理员可重排队/重触发预检，记审计」）。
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
      const first = await client.query(
        `SELECT r.id, r.application_id, r.release_no, r.source_branch, r.commit_sha, r.notes, r.status,
                r.precheck_run_id, r.precheck_attempts, r.precheck_note, r.requested_by,
                r.decided_by, r.decided_at, r.decision_note, r.created_at,
                a.owner_user_id, a.repo_host, a.repo_org, a.repo_name
           FROM application_releases r JOIN applications a ON a.id = r.application_id
          WHERE r.id = $1`,
        [releaseId],
      );
      const head = first.rows?.[0];
      if (!head) throw new ReleaseError('release_not_found', `发布 ${releaseId} 不存在`, { httpStatus: 404, en: `release ${releaseId} does not exist` });
      await lockApplication(client, head.application_id);
      const row = head;

      if (!RELEASE_INFLIGHT.includes(row.status)) {
        throw new ReleaseError('release_bad_status', `发布当前状态是 ${row.status}，只有 pending_precheck/precheck_failed 可跑（重跑）预检`, {
          httpStatus: 409, en: `release status is ${row.status}; only pending_precheck/precheck_failed can run (or rerun) the precheck`,
        });
      }
      // 权限：requestRelease 内联腿的 actor 就是 owner；endpoint 重跑腿允许 owner 或 admin。
      const actor = await loadUserFacts(client, actorId);
      const isAdmin = actor?.is_admin === true;
      if (!isAdmin && row.requested_by !== actorId && row.owner_user_id !== actorId) {
        throw new ReleaseError('release_forbidden', '只有应用 owner 或管理员能跑（重跑）预检', {
          httpStatus: 403, en: 'only the application owner or an admin can run (or rerun) the precheck',
        });
      }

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
        const issueId = await openPrecheckIssue(client, {
          applicationId: row.application_id, note: failNote, reason: docsGateFailed ? 'docs_gate' : 'remote_pin', actorId,
        });
        const updated = await client.query(
          `UPDATE application_releases
              SET status = 'precheck_failed', precheck_note = $2, precheck_attempts = precheck_attempts + 1
            WHERE id = $1
            RETURNING ${RELEASE_COLUMNS}`,
          [releaseId, failNote],
        );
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

      const updated = await client.query(
        `UPDATE application_releases
            SET status = 'pending_approval', precheck_note = NULL, precheck_attempts = precheck_attempts + 1
          WHERE id = $1
          RETURNING ${RELEASE_COLUMNS}`,
        [releaseId],
      );
      await insertAudit(client, {
        actorId, action: ACTIONS.USER_RELEASE_PRECHECK_RAN, target: releaseId,
        details: {
          application_id: row.application_id, release_id: releaseId, outcome: 'passed',
          attempts: Number(updated.rows[0].precheck_attempts), commit_sha: row.commit_sha,
        },
      });
      await client.query('COMMIT');
      log.log?.(`[releases] release=${releaseId} 平台侧预检通过 → pending_approval`);
      return { outcome: 'passed', release: toReleaseDto(updated.rows[0]) };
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
    let appOwnerId = null;
    let appOwnerFdeName = null;
    let appRepo = null;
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
        const issueId = await openPrecheckIssue(client, { applicationId, note: pre.note, reason: pre.reason, actorId });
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
      appOwnerId = app.owner_user_id;
      appOwnerFdeName = ownerFacts?.fde_name ?? null;
      appRepo = { repo_host: app.repo_host, repo_org: app.repo_org, repo_name: app.repo_name };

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
      log.log?.(`[releases] app=${applicationId} release=${releaseId} 受理：commit ${pinnedSha.slice(0, 12)}… @ ${branch}（钉死）`);

      // 平台侧预检（同一次申请内跑完；它在自己的事务里迁移状态并记自己的审计）。
      const checked = await runPlatformPrecheck({ releaseId, actorId });
      return { release: checked.release, precheck: { outcome: checked.outcome, note: checked.note ?? null, issue_id: checked.issue_id ?? null } };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      // COMMIT 之后的腿（预检）出错时 ROLLBACK 是无害空转；在飞唯一 23505 兜底翻明确错误码。
      if (err?.code === '23505' && err.httpStatus === undefined) {
        throw new ReleaseError('release_inflight_exists', '在飞唯一被部分唯一索引兜住（并发申请撞车）：整笔事务已回滚', {
          httpStatus: 409, en: 'the in-flight partial unique index caught a concurrent request: the transaction rolled back',
        });
      }
      throw err;
    } finally {
      client.release();
    }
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
          if (err?.code === '23505' && decision === 'approved' && attempt < MAX_NO_RETRIES) continue;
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

  return { requestRelease, runPlatformPrecheck, decideRelease, listReleasesForApplication, getRelease, listPendingApprovals };
}

// ---------------------------------------------------------------------------
// 缺省 Git host 只读客户端（两种 mode，§8.4「不假设 admin key 存在」）
// ---------------------------------------------------------------------------

/**
 * 只读分支头客户端：`readBranchHead({ application, branch, fdeName }) → 40-hex sha`。
 *   · `mode='minted'`：用 `git_hosts.admin_key` 走管理 API 的**读**路径（gitea `token` 头 /
 *     gitlab `private-token` 头，形状同 git-mint.js 的写侧请求）；
 *   · `mode='per_fde_pat'`：用**应用属主自己的 PAT**——从平台独占凭据文件
 *     （`<userSpaceRoot>/<fde>/platform/git/credentials`，#399）里取该 host 那一行的 token；
 *     属主没配凭据 ⇒ 抛错（fail-closed，绝不回退到 admin key，也不跑 git）。
 * 任何网络/超时/非 2xx/形状不合 ⇒ 抛 ReleaseError（调用方 fail-closed）。凭据值绝不进错误消息。
 */
export function createGitHostReader({
  pool, config = {}, fetchImpl = fetch, timeoutMs = 10_000,
  readFileImpl = (p) => fs.readFileSync(p, 'utf8'), log = console,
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

  /** per_fde_pat：从属主的平台凭据文件里取该 host 行的 token（`scheme://user:token@host`）。 */
  function readOwnerPat({ fdeName, host }) {
    if (!fdeName) {
      throw new ReleaseError('release_owner_seat_missing', '应用属主没有 fde_name，无法定位其 Git 凭据（per_fde_pat 模式）', {
        httpStatus: 502, en: 'the application owner has no fde_name, so their git credential cannot be located (per_fde_pat mode)',
      });
    }
    const root = String(config.userSpaceRoot ?? '').replace(/\/+$/, '');
    const contents = root === '' ? '' : (() => { try { return readFileImpl(`${root}/${fdeName}/platform/git/credentials`); } catch { return ''; } })();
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
        shaFrom = (data) => data?.commit?.sha;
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
