// 应用 kind 跃迁 + 审批 + 文档门禁 + 应用文档写侧（application-shelf.md §8.1/§8.2/§8.2.1/§8.3/§13 切片 5；#1244）。
//
// 本模块是纯逻辑 + 依赖注入（pool / fs / 时间源 / duplicateCheck 钩子）：
//   · 查询与写侧全部走注入的 pool（假库单测零 PG）；时间列由应用侧写入（0081 的 DDL 无 DEFAULT，照 0080 口径）；
//   · 文件系统只做一个动作（lstat 判目录在否），实现经 `fsImpl` 注入（缺省 `node:fs`）——口径同 `applications.js`；
//   · 「本地 git 仓库/提交存在」的事实只读 `git_light_snapshots`（容器侧上报，#1275/#1276），
//     **portal 零 git 命令、零 `.git` 文件读**（AGENTS §7 D9/#359；§8.2.1 明文「the portal runs no git command and reads no `.git` file」）。
//
// 跃迁（§8.1/§8.2，检查硬编码在代码，v1 无 checklist 表）：
//   · `playground_to_idea`：仅 owner 可提；owner 必须有直属主管（`users.supervisor_id` 非空——`NULL` = 无上级 = 无审批通道，
//     含「内置 admin 按惯例居顶层」的账号；admin 身份不补出审批路由）；仅直属主管可批。
//   · `idea_to_project`：仅 owner 可提；仓库绑定四键 + `repo_verified_at` 必须已核（缺失当场拒绝，§8.4 的验证写侧归 Git-host 切片）；
//     文档门禁（§8.2.1）在申请与批准两个时点都跑；仅 `roles.is_admin` 可批。
//   · 两个时点共用的确定性检查：应用存在且 kind 与跃迁源态吻合、目录存在（有行无目录 ⇒ 不可进入，§2.1）、
//     本地 git 仓库/提交存在（新鲜快照 + 根仓库 `check_state='ok'` + `no_commits=false`）、无冲突 pending 跃迁
//     （部分唯一索引 `application_transitions_pending_uq` 兜底，23505 翻成 409 `transition_pending_exists`）。
//   · **禁止自批**（§8.2「approvers cannot approve their own request」）：actor === requested_by ⇒ 403。
//   · 服务账号不可当审批人（§3.5「service accounts … are not selectable as supervisors/approvers」）。
//   · 批准 ⇒ `applications.kind` CAS 翻到目标态（WHERE 带原 kind，并发改 kind 赢在先到）；拒绝保留原 kind；
//     已决的跃迁不可再决（409）。
//
// 提交钉死（§8.2.1）：`idea → project` 的「目标 commit」= 申请/批准时点从**新鲜容器扫描事实**里取的本地 HEAD
// （git-light `facts.repos[]` 的 `head_sha`）。该格位是 PR #1385 评审补进的契约（`internal.js#GIT_LIGHT_REPO_FIELDS`
// 与 runner 采集侧 `runner/lib/git-light.js` 同步落）；库里没有该格的历史快照（补格前上报的）⇒ 门禁按
// fail-closed 处理（`docs_gate_failed` + 开 blocking issue，不猜、不降级放行），等一轮新鲜上报即自愈；
// 本模块**不**跑 git 命令去造一个 HEAD（D9/#359：portal 零 git）。
//
// 文档门禁（§8.2.1）：`idea → project` 要求 `overview`/`requirements`/`design`/`operations` 四类文档
// 存在、非空、`source_commit` == 钉住的 commit。不满足 ⇒ 写 `application_issues`（`source='transition'`，
// severity `blocking`，`line_key='docs_gate:<doc_type>'`，同线未决 issue 复用不重开）+ 返回带原因的失败结果；
// 门禁失败**不挡申请**（pending 落账 + issue 开张），但**挡批准**（「blocks admin approval until fixed/resubmitted」）。
// 门禁通过 ⇒ 关闭该应用 `line_key ~ '^docs_gate:'` 的 open issue（写 `closed_by/closed_at/closed_note`）。
//
// 查重（§8.3）：v1 平台内查重是 **agent 语义评估**（评审服务账号，属切片 7），本模块**不做** agent 调用，
// 也不许用关键词/字符串匹配冒充语义查重（设计明文）。只留可注入的 `duplicateCheck` 钩子：
// 未注入 ⇒ 结果恒 `{ status: 'unavailable', pending_evaluation: true }`（审批界面据此标「待评估」）；
// 注入后返回 `{status:'ok'|'duplicate'|'unavailable', ...}`。**硬拦与 IT override 在批准侧**（decideTransition，
// PR #1385 评审裁决）：duplicate 结论**不挡申请**（结果 surface 给审批人，§8.3「surfaced to the approver」，
// 进申请审计），但**挡批准**——管理员批准时必须带 `duplicate_override_reason`（理由进审计；硬拦必须留
// override 通道，§8.3）。override 不放申请侧的理由：申请侧只有 owner 能提，override 又只属于管理员，
// 挂在申请侧就只对「管理员自己拥有的应用」可达（非 admin 属主永远用不上这条通道）。
//
// 文档写侧（§8.2.1，只 owner 可写）：`upsertApplicationDoc` 带乐观并发 `base_sha256`——
// 与现行 `content_sha256` 不一致 ⇒ **存一条提案修订**（追加 `application_doc_revisions`，现行行不动）并回 409 `doc_conflict`；
// 每次更新追加一条修订；`updated_by_kind` 区分 user/agent；`content_sha256` 由内容计算；长度上限 fail-closed。
// 读侧可见性随应用（§4.1 三档：owner 任何状态 / 直属主管非 archived / 登录用户看非 archived 的 idea|project）。
//
// 写侧全部落 `audit_log`（同事务、失败即回滚，严格腿口径同 `admin.writeAuditOrThrow`）；动作名从
// `shared/audit-actions.js` 的 registry 常量取（不拼字符串，#986 必修3）；details 只记形状与 id，
// **不记文档正文、不记目录绝对路径**（坐标红线）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { newId } from './id.js';
import { userSpaceDir } from '../shared/user-space-dir.js';
import { ACTIONS } from '../shared/audit-actions.js';
import { GIT_LIGHT_SNAPSHOT_SQL } from './gitlight-snapshot.js';
import { GIT_LIGHT_FRESH_MS } from './gitlight.js';

/** 域错误载体：形状与 `ApplicationError`/`SessionError` 一致（code/httpStatus/details/en），http.js 边界翻成 HTTP。 */
export class TransitionError extends Error {
  constructor(code, message, { httpStatus = 400, details, en } = {}) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    this.en = en;
  }
}

/** 跃迁类型（枚举逐字照 0081 的 `application_transitions.kind` CHECK）。 */
export const TRANSITION_KINDS = Object.freeze(['playground_to_idea', 'idea_to_project']);
/** 跃迁的源态/目标态（kind 两两相邻，§3.2「no from_kind/to_kind」——两向映射只有这一份真值）。 */
export const TRANSITION_SOURCE_KIND = Object.freeze({ playground_to_idea: 'playground', idea_to_project: 'idea' });
export const TRANSITION_TARGET_KIND = Object.freeze({ playground_to_idea: 'idea', idea_to_project: 'project' });
export const TRANSITION_DECISIONS = Object.freeze(['approved', 'rejected']);

/** 文档类型（逐字照 0081 的 `application_docs.doc_type` CHECK）。 */
export const DOC_TYPES = Object.freeze(['overview', 'requirements', 'design', 'operations', 'decisions', 'links']);
/** `idea → project` 门禁要求的四类（§8.2.1 点名清单，逐字）。 */
export const GATED_DOC_TYPES = Object.freeze(['overview', 'requirements', 'design', 'operations']);

/** 正文长度上限（§3.2「Markdown content is length-limited」；超限 400 响亮拒绝，不静默截断）。 */
export const DOC_CONTENT_MAX = 262_144;
export const DOC_TITLE_MAX = 200;
/** issue 标题/正文的上限（title 短、body_md 允许长一点，都是 fail-closed 的形状闸）。 */
export const ISSUE_TITLE_MAX = 200;
export const ISSUE_BODY_MAX = 8_192;
/** 审批备注 / 关账说明的上限。 */
export const NOTE_MAX = 2_000;

/** 门禁 issue 的 `line_key` 前缀（开/关/幂等复用全按这一把尺认线；DDL 的部分唯一索引只管 evaluation 线，这里靠读侧复用）。 */
export const DOCS_GATE_LINE_PREFIX = 'docs_gate:';

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;

function sha256Hex(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

// ── 小载体与通用件 ──────────────────────────────────────────────────────────

function actorRequired() {
  return new TransitionError('internal', '缺少请求者身份', { httpStatus: 500, en: 'actor identity is missing' });
}

function notFound(what = '资源', en = 'not found') {
  return new TransitionError('not_found', `${what}不存在`, { httpStatus: 404, en });
}

function forbidden(message = '无权访问', en = 'forbidden') {
  return new TransitionError('forbidden', message, { httpStatus: 403, en });
}

function validation(field, message, en, extra = {}) {
  return new TransitionError('validation_failed', message, {
    details: { field, ...extra }, en,
  });
}

/** 时间格归一成 ms（pg 给 Date；假库可能给 number/ISO 串；脏值 ⇒ null）。口径同 `gitlight-snapshot.js#toMs`。 */
function toMs(v) {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const n = Date.parse(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/**
 * actor 行（审批资格的唯一取数点）：`is_admin` 照 `auth.js` 的 JOIN（`roles.is_admin`，迁移 0064 口径），
 * `account_type` 照 0081（§3.5：service 账号不可当审批人）。查无 ⇒ null（调用方映 404/500）。
 */
export async function fetchApproverActorRow(pool, actorId) {
  const res = await pool.query(
    `SELECT u.id, u.display_name, u.account_type, r.is_admin
       FROM users u
       LEFT JOIN roles r ON r.id = u.role_id
      WHERE u.id = $1`,
    [actorId],
  );
  return res.rows?.[0] ?? null;
}

/** 注册行 + 属主侧判据（主管关系、工位名）一次取全（列集与 `applications.js#fetchApplicationRow` 同形——那里不可 import，理由见文件头）。 */
async function fetchApplicationRow(db, applicationId) {
  const res = await db.query(
    `SELECT a.id, a.display_name, a.kind, a.status, a.summary, a.owner_user_id,
            a.repo_host, a.repo_org, a.repo_name, a.repo_branch, a.repo_verified_at,
            owner.supervisor_id AS owner_supervisor_id, owner.fde_name AS owner_fde_name
       FROM applications a
       LEFT JOIN users owner ON owner.id = a.owner_user_id
      WHERE a.id = $1`,
    [applicationId],
  );
  return res.rows?.[0] ?? null;
}

/** 派生 cwd（§5.3：目录名即应用短 ID；git-light 快照按 `(fde_id, cwd)` 键存，cwd 就是这一串）。 */
export function applicationCwd(applicationId) {
  return `~/projects/${applicationId}`;
}

/** 应用目录绝对路径（段名单一真值 `userSpaceDir`，#1197；同 `applications.js#applicationDir` 的拼法）。 */
export function applicationDir({ userSpaceRoot, fdeName, applicationId }) {
  try {
    return path.join(userSpaceDir(userSpaceRoot, fdeName), 'projects', applicationId);
  } catch (err) {
    const internal = err?.code === 'internal';
    throw new TransitionError(internal ? 'internal' : 'validation_failed', err?.message ?? String(err), {
      httpStatus: internal ? 500 : 400,
      en: internal ? 'userSpaceRoot is not configured' : 'the fde_name cannot address a user-space directory',
    });
  }
}

/** 有行无目录的判定（§2.1）：目录不存在、或被换成 symlink/文件 ⇒ 一律「不可进入」；属主无工位 ⇒ 同判（无目录可进）。 */
function assertDirectoryPresent({ row, userSpaceRoot, fsImpl }) {
  if (!row.owner_fde_name) {
    throw new TransitionError('directory_missing', '属主未分配工位，应用目录不可推导', {
      httpStatus: 409, details: { reason: 'owner_seat_missing' },
      en: 'the owner has no seat assigned, so the application directory cannot be resolved',
    });
  }
  const dir = applicationDir({ userSpaceRoot, fdeName: row.owner_fde_name, applicationId: row.id });
  let present = false;
  try {
    present = fsImpl.lstatSync(dir).isDirectory(); // symlink 的 lstat 不是目录 ⇒ 同判不可进入
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (!present) {
    throw new TransitionError('directory_missing', '注册表有记录但目录缺失，应用不可进入', {
      httpStatus: 409, details: { application_id: row.id },
      en: 'the registry row exists but the directory is missing; the application cannot be entered',
    });
  }
}

/** 严格腿审计（同事务、失败即回滚）：与 `applications.js#auditOrThrow` / `admin.writeAuditOrThrow` 同一条 INSERT。 */
async function auditOrThrow(db, actorId, { action, target = '', details = {} }) {
  await db.query(
    `INSERT INTO audit_log (actor_id, action, target, details) VALUES ($1, $2, $3, $4)`,
    [actorId, action, target, JSON.stringify(details)],
  );
}

function withTx(pool, fn) {
  return (async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* 连接已断：回滚随连接销毁 */ }
      throw err;
    } finally {
      client.release?.();
    }
  })();
}

/** 23505 的点名（部分唯一索引兜底翻译）：约束名以 0081 的 `application_transitions_pending_uq` 为准。
 *  ⚠ 只认**点名约束**（PR #1385 评审：原来的 `constraint === undefined` 兜底会把别人的 23505 也翻成
 *  「已有待决跃迁」——PG 的唯一冲突必带约束名，拿不到名字就不是我们的约束，宁可原样上抛当 500 响）。 */
function isPendingUniqueViolation(err) {
  return err?.code === '23505' && err.constraint === 'application_transitions_pending_uq';
}

/** 同上口径的通用版：文档写侧要认 `application_docs_app_type_uq`（PR #1385 评审第 5 条）。 */
function isUniqueViolationOn(err, constraint) {
  return err?.code === '23505' && err.constraint === constraint;
}

// ── 确定性检查：本地 git 事实（只读 `git_light_snapshots`，portal 零 git 命令，D9/#359）──

/**
 * 读一份新鲜快照并投影跃迁要用的三格事实：仓库在否（`check_state='ok'`）、有提交否（`no_commits=false`）、
 * HEAD sha（`head_sha`，40 位小写 hex；契约已含该格，缺格/形状不对的历史快照 ⇒ null，门禁按 fail-closed 处理）。
 * 根仓库 = `rel === ''`（git-light 的根仓库约定，同 `gitlight.js#repoName`）；子仓库不参与（§494 扫描深度另论，跃迁只认应用根）。
 * `nowMs` 由调用方给（时间源注入）；`freshMs` 缺省 `GIT_LIGHT_FRESH_MS`（与灯共用同一份新鲜度口径，#1276）。
 */
export async function readLocalGitFacts({ pool, fdeId, cwd, nowMs, freshMs = GIT_LIGHT_FRESH_MS } = {}) {
  const res = await pool.query(GIT_LIGHT_SNAPSHOT_SQL, [fdeId, cwd]);
  const row = res.rows?.[0] ?? null;
  if (!row) return { present: false, fresh: false, reason: 'no_snapshot' };
  const receivedAt = toMs(row.received_at);
  const fresh = receivedAt !== null && nowMs - receivedAt <= freshMs && nowMs - receivedAt >= -(freshMs);
  if (!fresh) return { present: true, fresh: false, reason: 'stale' };
  const facts = row.facts && typeof row.facts === 'object' ? row.facts : {};
  const repos = Array.isArray(facts.repos) ? facts.repos : [];
  const root = repos.find((r) => (typeof r?.rel === 'string' ? r.rel : '') === '');
  if (!root) return { present: true, fresh: true, reason: 'no_repo' };
  if (root.check_state !== 'ok') return { present: true, fresh: true, reason: 'unchecked', check_state: root.check_state };
  const hasCommit = root.no_commits === false; // **只有 `false` 算有提交**（脏值/缺格 ⇒ 无证据 ⇒ 无提交，保守侧）
  const headSha = typeof root.head_sha === 'string' && COMMIT_SHA_RE.test(root.head_sha) ? root.head_sha : null;
  const tracked = Number(root.tracked_count);
  const untracked = Number(root.untracked_count);
  // 「工作区干净」= 无未提交且无未跟踪（D9/#359 同罪口径：untracked 与 uncommitted 一样有罪）。
  const clean = (Number.isFinite(tracked) ? tracked : 1) === 0 && (Number.isFinite(untracked) ? untracked : 1) === 0;
  return { present: true, fresh: true, reason: 'ok', has_commit: hasCommit, head_sha: headSha, clean };
}

/** 两个时点（申请/批准）共用的确定性检查。`targetKind` 为 `project` 时额外要求已核的仓库绑定（§8.4 的验证写侧归 Git-host 切片）。 */
async function assertDeterministicChecks({ pool, row, userSpaceRoot, fsImpl, nowMs, kind }) {
  // 1. 目录存在（§2.1：有行无目录 ⇒ 不可进入）。
  assertDirectoryPresent({ row, userSpaceRoot, fsImpl });
  // 2. 本地 git 仓库/提交存在（新鲜容器扫描事实，D9/#359：不跑 git、不读 .git）。
  const facts = await readLocalGitFacts({
    pool, fdeId: row.owner_user_id, cwd: applicationCwd(row.id), nowMs,
  });
  if (facts.reason === 'no_snapshot') {
    throw new TransitionError('git_facts_missing', '容器侧 git 扫描事实缺失，无法确认本地仓库（容器离线或从未上报）', {
      httpStatus: 409, details: { reason: 'no_snapshot' },
      en: 'no container-side git scan facts; the local repository cannot be confirmed (container offline or never reported)',
    });
  }
  if (facts.reason === 'stale') {
    throw new TransitionError('git_facts_stale', '容器侧 git 扫描事实已过期，无法确认本地仓库（等一轮新鲜上报再试）', {
      httpStatus: 409, details: { reason: 'stale', fresh_ms: GIT_LIGHT_FRESH_MS },
      en: 'container-side git scan facts are stale; wait for a fresh scan report and retry',
    });
  }
  if (facts.reason === 'no_repo') {
    throw new TransitionError('no_local_git_repo', '应用目录里没有本地 git 仓库（初始化 run 还没完成 git init）', {
      httpStatus: 409, details: { reason: 'no_repo' },
      en: 'the application directory has no local git repository (the init run has not completed git init)',
    });
  }
  if (facts.reason === 'unchecked') {
    throw new TransitionError('git_facts_unchecked', `本地仓库这一轮没判完（check_state=${facts.check_state}），不给结论`, {
      httpStatus: 409, details: { reason: 'unchecked', check_state: facts.check_state ?? null },
      en: `the local repository check did not complete (check_state=${facts.check_state})`,
    });
  }
  if (!facts.has_commit) {
    throw new TransitionError('git_no_commit', '本地 git 仓库还没有提交（跃迁要求「仓库/提交存在」）', {
      httpStatus: 409, details: { reason: 'no_commits' },
      en: 'the local git repository has no commits yet (transitions require a repository with a commit)',
    });
  }
  // 3. `→ project`：仓库绑定四键 + `repo_verified_at` 已核（缺失当场拒绝并给出缺哪几键，§8.2「required columns present」）；
  //    工作区必须干净（§8.2.1「the working tree must be clean」——uncommitted/untracked 同罪，D9/#359 同口径，
  //    钉住的 HEAD 必须如实代表当前内容，否则文档门禁对着旧提交也能「通过」）。
  if (TRANSITION_TARGET_KIND[kind] === 'project') {
    const missing = [];
    for (const col of ['repo_host', 'repo_org', 'repo_name', 'repo_branch']) {
      if (typeof row[col] !== 'string' || row[col] === '') missing.push(col);
    }
    if (row.repo_verified_at === null || row.repo_verified_at === undefined) missing.push('repo_verified_at');
    if (missing.length > 0) {
      throw new TransitionError('repo_not_verified', '仓库绑定未核验完整，不能申请转 project', {
        httpStatus: 409, details: { missing },
        en: 'repository binding is incomplete; the project transition cannot be requested',
      });
    }
    if (facts.clean !== true) {
      throw new TransitionError('working_tree_dirty', '工作区不干净（有未提交或未跟踪改动），先落定再继续', {
        httpStatus: 409, details: { reason: 'uncommitted_or_untracked' },
        en: 'the working tree is not clean (uncommitted or untracked changes); commit or clean before proceeding',
      });
    }
  }
  return facts;
}

// ── 文档门禁（§8.2.1）───────────────────────────────────────────────────────

function gateLineKey(docType) {
  return `${DOCS_GATE_LINE_PREFIX}${docType}`;
}

const GATE_REASON_TEXT = Object.freeze({
  missing: (t) => `缺少 ${t} 文档（idea → project 门禁要求 overview/requirements/design/operations 四类齐）`,
  empty: (t) => `${t} 文档为空（门禁要求非空正文）`,
  stale: (t) => `${t} 文档的 source_commit 与钉住的 commit 不一致（文档不许悄悄描述旧提交）`,
  no_commit: () => '钉住的 commit 不可得（快照里没有 head_sha 格或形状不对——历史上报未含该格；门禁 fail-closed，不猜 commit）',
});

function docDto(row) {
  return {
    id: row.id,
    application_id: row.application_id,
    doc_type: row.doc_type,
    title: row.title,
    content_md: row.content_md,
    content_sha256: row.content_sha256,
    source_commit: row.source_commit ?? null,
    updated_by: row.updated_by,
    updated_by_kind: row.updated_by_kind,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

const DOC_COLUMNS = `id, application_id, doc_type, title, content_md, content_sha256, source_commit,
       updated_by, updated_by_kind, created_at, updated_at`;

/** 门禁失败 → 开 blocking issue（同 `line_key` 已有 open issue 就复用，不重开第二张）。
 *  ⚠ `created_by` 恒 NULL 配 `created_by_kind='system'`（PR #1385 评审第 9 条：原来是「created_by=触发人
 *  但 kind=system」两格语义打架——这是系统判定开张的 issue，不是那个人开的；触发人归申请/审批的审计账）。 */
async function openGateIssue(db, { applicationId, docType, reason, commitSha, now }) {
  const title = `文档门禁未通过：${docType}`;
  const dup = await db.query(
    `SELECT id FROM application_issues
      WHERE application_id = $1 AND status = 'open' AND line_key = $2
      ORDER BY created_at DESC LIMIT 1`,
    [applicationId, gateLineKey(docType)],
  );
  const existing = dup.rows?.[0];
  if (existing) return { id: existing.id, reused: true };
  const id = newId('ais');
  const bodyMd = [
    `门禁判定：${GATE_REASON_TEXT[reason](docType)}`,
    commitSha ? `钉住的 commit：${commitSha}` : '钉住的 commit：不可得',
    '出路：owner（或预填会话里的 owner-agent）补齐/更新该文档后重新申请；门禁通过时本 issue 自动关闭。',
  ].join('\n\n');
  await db.query(
    `INSERT INTO application_issues (id, application_id, source, title, body_md, status, severity,
                                     line_key, created_by, created_by_kind, created_at)
     VALUES ($1, $2, $3, $4, $5, 'open', 'blocking', $6, NULL, 'system', $7)`,
    [id, applicationId, 'transition', title.slice(0, ISSUE_TITLE_MAX), bodyMd.slice(0, ISSUE_BODY_MAX),
      gateLineKey(docType), now],
  );
  return { id, reused: false };
}

/** 门禁通过 → 关闭该应用所有 `docs_gate:` 线的 open issue（写 closed_by/closed_at/closed_note）。 */
async function closeGateIssues(db, { applicationId, commitSha, actorId, now }) {
  const res = await db.query(
    `UPDATE application_issues
        SET status = 'closed', closed_by = $2, closed_at = $3, closed_note = $4
      WHERE application_id = $1 AND status = 'open' AND line_key ~ '^docs_gate:'
      RETURNING id`,
    [applicationId, actorId ?? null, now,
      `文档门禁通过（commit ${commitSha ?? 'n/a'}），自动关闭`.slice(0, NOTE_MAX)],
  );
  return (res.rows ?? []).map((r) => r.id);
}

/**
 * 文档门禁（§8.2.1）：`idea → project`（及切片 7 的 release precheck）对 `overview/requirements/design/operations`
 * 的机械判定——存在、非空、`source_commit === commitSha`。
 * - 不满足：逐条失败开/复用 `application_issues`（`source='transition'`，severity `blocking`），返回带原因的结果；
 * - 通过：关闭该应用的 open doc gate issues（`closed_by/closed_at/closed_note`）。
 * `closeOnPass=false` 用于「批准前探」：只判与开 issue，关账留到真正批准的那个事务里。
 * ⚠ reviewer agent（切片 7）同样用这条线开 issue；这里的写侧是「门禁执行体」（created_by_kind='system'）。
 */
export async function checkDocsGate({ pool, applicationId, commitSha, actorId = null, now = () => new Date(),
  closeOnPass = true, db = null } = {}) {
  const dbOrPool = db ?? pool;
  if (!applicationId) throw validation('application_id', 'application_id 必填', 'application_id is required');
  if (commitSha !== null && !COMMIT_SHA_RE.test(commitSha ?? '')) {
    throw validation('commit_sha', 'commit_sha 必须是 40 位小写十六进制', 'commit_sha must be a 40-character lowercase hex string');
  }
  const ts = now();
  const failures = [];
  if (commitSha === null) {
    // 钉不住 commit ⇒ 整个门禁 fail-closed（「docs cannot silently describe an older commit」的反面：不能对着未知 commit 判相符）。
    for (const docType of GATED_DOC_TYPES) failures.push({ doc_type: docType, reason: 'no_commit' });
  } else {
    const res = await dbOrPool.query(
      `SELECT doc_type, content_md, source_commit FROM application_docs
        WHERE application_id = $1 AND doc_type = ANY($2::text[])`,
      [applicationId, [...GATED_DOC_TYPES]],
    );
    const byType = new Map((res.rows ?? []).map((r) => [r.doc_type, r]));
    for (const docType of GATED_DOC_TYPES) {
      const row = byType.get(docType);
      if (!row) { failures.push({ doc_type: docType, reason: 'missing' }); continue; }
      if (typeof row.content_md !== 'string' || row.content_md.trim() === '') {
        failures.push({ doc_type: docType, reason: 'empty' }); continue;
      }
      if (row.source_commit !== commitSha) {
        failures.push({ doc_type: docType, reason: 'stale', doc_source_commit: row.source_commit ?? null });
      }
    }
  }
  if (failures.length > 0) {
    const opened = [];
    for (const f of failures) {
      const issue = await openGateIssue(dbOrPool, {
        applicationId, docType: f.doc_type, reason: f.reason, commitSha, now: ts,
      });
      opened.push({ ...f, issue_id: issue.id, issue_reused: issue.reused });
    }
    return { status: 'failed', commit_sha: commitSha, failures: opened, closed_issue_ids: [] };
  }
  const closed = closeOnPass
    ? await closeGateIssues(dbOrPool, { applicationId, commitSha, actorId, now: ts })
    : [];
  return { status: 'passed', commit_sha: commitSha, failures: [], closed_issue_ids: closed };
}

// ── 申请跃迁（§8.1/§8.2）────────────────────────────────────────────────────

function transitionDto(row) {
  return {
    id: row.id,
    application_id: row.application_id,
    kind: row.kind,
    status: row.status,
    requested_by: row.requested_by,
    decided_by: row.decided_by ?? null,
    decided_at: row.decided_at ?? null,
    decision_note: row.decision_note ?? null,
    created_at: row.created_at,
  };
}

/** §8.3 边界：未注入钩子 ⇒ 「待评估」；**不许**用关键词匹配冒充语义查重。 */
function unavailableDuplicateCheck() {
  return { status: 'unavailable', pending_evaluation: true };
}

async function evaluateDuplicate(hook, ctx) {
  if (typeof hook !== 'function') return unavailableDuplicateCheck();
  const out = await hook(ctx);
  if (!out || typeof out !== 'object' || !['ok', 'duplicate', 'unavailable'].includes(out.status)) {
    // 钩子返回脏形状 ⇒ 按「评估不可用」处理（宁标待评估，不拿脏值放行、也不拿脏值硬拦）。
    return unavailableDuplicateCheck();
  }
  return out;
}

/**
 * 申请跃迁（`POST /api/applications/:id/transitions`，仅 owner）。
 * 确定性检查全部在落行**之前**（检查即判据，不先落行再补救）；23505（同应用同类型已有 pending）由部分唯一索引兜底翻 409。
 * `idea → project` 在申请时点跑一次文档门禁：失败**不挡申请**（pending 落账 + blocking issue 开张，
 * 「blocks admin approval」发生在审批时点）；通过则关闭历史 doc issues。门禁与落账**同事务**：
 * 撞 pending 唯一索引回 409 的失败请求不留「issue 已开张」副作用（PR #1385 评审第 10 条）。
 * 查重钩子判 `duplicate` **不拦申请**：结果进审计与响应 surface 给审批人；硬拦与 IT override 在批准侧
 * （decideTransition，PR #1385 评审裁决：申请侧只有 owner，override 又只属管理员，放申请侧对非 admin
 * 属主不可达）。申请体的 `duplicate_override_reason` 在这里不再消费（旧口径遗留，真行使在批准体）。
 */
export async function requestTransition({ pool, actorId, applicationId, kind, body = {}, // body 暂不消费（override 已移批准侧），保留形参不动路由透传
  userSpaceRoot, fsImpl = fs, now = () => new Date(), duplicateCheck = null } = {}) {
  if (typeof actorId !== 'string' || actorId === '') throw actorRequired();
  if (!TRANSITION_KINDS.includes(kind)) {
    throw validation('kind', `kind 只能是 ${TRANSITION_KINDS.join(' / ')} 之一`,
      `kind must be one of ${TRANSITION_KINDS.join(', ')}`);
  }
  const row = await fetchApplicationRow(pool, applicationId);
  if (!row) throw notFound('应用', 'application not found');
  if (row.owner_user_id !== actorId) {
    throw forbidden('只有应用属主能申请 kind 跃迁', 'only the application owner may request a kind transition');
  }
  if (row.status === 'archived') {
    throw new TransitionError('application_archived', '应用已归档，先恢复再申请跃迁', {
      httpStatus: 409, en: 'the application is archived; restore it before requesting a transition',
    });
  }
  // kind 合法且与跃迁源态吻合（`playground_to_idea` 要求现在就是 playground）。
  if (row.kind !== TRANSITION_SOURCE_KIND[kind]) {
    throw new TransitionError('transition_kind_mismatch',
      `当前 kind 是 ${row.kind}，${kind} 要求当前 kind 是 ${TRANSITION_SOURCE_KIND[kind]}`, {
      httpStatus: 409, details: { current_kind: row.kind, requires_kind: TRANSITION_SOURCE_KIND[kind] },
      en: `current kind ${row.kind} does not match the transition source kind`,
    });
  }
  // §8.1：无直属主管 ⇒ 无审批通道，连申请都不开（admin 身份不补路由；含「admin 自己 owning playground」这一格）。
  if (kind === 'playground_to_idea' && (row.owner_supervisor_id === null || row.owner_supervisor_id === undefined)) {
    throw new TransitionError('no_supervisor_route', '没有直属主管，playground → idea 没有审批通道（§8.1）', {
      httpStatus: 409, details: { field: 'supervisor_id' },
      en: 'the owner has no direct supervisor, so playground → idea has no approval route (§8.1)',
    });
  }
  const ts = now();
  const nowMs = ts.getTime();
  const facts = await assertDeterministicChecks({ pool, row, userSpaceRoot, fsImpl, nowMs, kind });

  // 查重（§8.3）：agent 语义评估的注入点；v1 缺省不跑。duplicate 结论**不拦申请**（裁决口径见函数头：
  // 结果进审计与响应，surface 给审批人；硬拦 + IT override 归批准侧，PR #1385 评审）。
  const duplicate = await evaluateDuplicate(duplicateCheck, { pool, application: row, transitionKind: kind, actorId });

  // 门禁（idea → project）：commit 钉在「本次申请时点的新鲜 HEAD」；钉不住 ⇒ fail-closed。
  const commitSha = kind === 'idea_to_project' ? facts.head_sha : null;

  const id = newId('atr');
  let gate = null; // 结果需在事务外回给调用方；**执行**在事务内（见下注）
  try {
    await withTx(pool, async (client) => {
      // 门禁跑在落账事务**内**（PR #1385 评审第 10 条）：开/关 issue 与 pending 行同命运——
      // 撞 23505 回 409 时 ROLLBACK 一并抹掉本次开的 issue，失败请求零副作用。
      gate = kind === 'idea_to_project'
        ? await checkDocsGate({ pool, db: client, applicationId: row.id, commitSha, actorId, now })
        : null;
      await client.query(
        `INSERT INTO application_transitions (id, application_id, kind, status, requested_by, created_at)
         VALUES ($1, $2, $3, 'pending', $4, $5)`,
        [id, row.id, kind, actorId, ts],
      );
      await auditOrThrow(client, actorId, {
        action: ACTIONS.USER_APPLICATION_TRANSITION_REQUESTED,
        target: id,
        details: {
          application_id: row.id,
          kind,
          pinned_commit_sha: commitSha,
          docs_gate: gate ? gate.status : 'not_applicable',
          docs_gate_failures: gate && gate.status === 'failed'
            ? gate.failures.map((f) => `${f.doc_type}:${f.reason}`) : [],
          duplicate_check: duplicate.status,
        },
      });
    });
  } catch (err) {
    if (isPendingUniqueViolation(err)) {
      throw new TransitionError('transition_pending_exists', '同一应用同一类型已有待决跃迁（部分唯一索引兜底）', {
        httpStatus: 409, details: { application_id: row.id, kind },
        en: 'a pending transition of the same kind already exists for this application',
      });
    }
    throw err;
  }
  return {
    transition: {
      id, application_id: row.id, kind, status: 'pending', requested_by: actorId,
      decided_by: null, decided_at: null, decision_note: null, created_at: ts,
    },
    pinned_commit_sha: commitSha,
    docs_gate: gate, // playground_to_idea ⇒ null（门禁只属于 idea → project）
    duplicate_check: duplicate,
  };
}

// ── 审批（§8.1/§8.2/§4.2）──────────────────────────────────────────────────

/**
 * 审批跃迁（`POST /api/applications/transitions/:transitionId/decide`）。
 * 权限矩阵（§4.2/§13.1）：`playground_to_idea` 仅 owner 的**直属**主管；`idea_to_project` 仅 `roles.is_admin`；
 * 一律禁止自批（actor === requested_by ⇒ 403）；服务账号不可当审批人（§3.5）。
 * 批准 ⇒ `applications.kind` CAS 翻到目标态（`WHERE kind = 源态`，行被并行改过 ⇒ 409 `transition_stale_kind`）；
 * 拒绝保留原 kind。`idea → project` 批准前**重跑**确定性检查 + 门禁（新鲜事实重读，fail-closed：
 * 「blocks admin approval until fixed/resubmitted」）；申请后 HEAD 动了 ⇒ 文档要重钉，门禁会挡下来。
 * 查重（§8.3）：**硬拦与 IT override 都在这里行使**（PR #1385 评审裁决）：批准时点重评，判 duplicate ⇒
 * 批准被挡（409 `duplicate_found`）；管理员可带 `duplicate_override_reason`（非空、进审计）代批——
 * 非 admin 的直属主管遇 duplicate 只能拒（override 是 IT/管理员的动作；钩子由 http.js 注入真生产者
 * `duplicate-check.js#createDuplicateCheck`，评估不可用时仍落 unavailable ⇒ 不触发硬拦）。
 * ⚠ 0081 的 transitions 表没有 commit 列（§3.2 明文无 evidence 列），钉住的 commit 只能逐次从新鲜事实重取并记进审计。
 */
export async function decideTransition({ pool, actorId, transitionId, decision, note, body = {},
  userSpaceRoot, fsImpl = fs, now = () => new Date(), duplicateCheck = null } = {}) {
  if (typeof actorId !== 'string' || actorId === '') throw actorRequired();
  const decisionValue = decision ?? body?.decision;
  if (!TRANSITION_DECISIONS.includes(decisionValue)) {
    throw validation('decision', `decision 只能是 ${TRANSITION_DECISIONS.join(' / ')} 之一`,
      `decision must be one of ${TRANSITION_DECISIONS.join(', ')}`);
  }
  const rawNote = note ?? body?.note;
  const decisionNote = rawNote === undefined || rawNote === null ? null : String(rawNote).trim();
  if (decisionNote !== null && decisionNote.length > NOTE_MAX) {
    throw validation('note', `note 超过 ${NOTE_MAX} 字符`, `note exceeds ${NOTE_MAX} characters`, { max: NOTE_MAX });
  }
  // IT override 理由（PR #1385 评审：通道从申请侧搬到批准侧）。形状闸：给了就必须是非空字符串且不超长；
  // 拒绝腿不接受（override 只在批准 duplicate 判定时有意义，悄悄收下比响亮拒绝好不了多少）。
  const rawOverride = body?.duplicate_override_reason;
  let overrideReason = null;
  if (rawOverride !== undefined && rawOverride !== null) {
    if (typeof rawOverride !== 'string' || rawOverride.trim() === '') {
      throw validation('duplicate_override_reason', 'duplicate_override_reason 必须是非空字符串（IT override 要把理由写清楚）',
        'duplicate_override_reason must be a non-empty string (the IT override reason must be explicit)');
    }
    if (decisionValue === 'rejected') {
      throw validation('duplicate_override_reason', '拒绝不接受 duplicate_override_reason（override 只在批准重复判定时行使）',
        'duplicate_override_reason is only meaningful when approving a duplicate conclusion');
    }
    overrideReason = rawOverride.trim();
    if (overrideReason.length > NOTE_MAX) {
      throw validation('duplicate_override_reason', `duplicate_override_reason 超过 ${NOTE_MAX} 字符`,
        `duplicate_override_reason exceeds ${NOTE_MAX} characters`, { max: NOTE_MAX });
    }
  }

  const tRes = await pool.query(
    `SELECT t.id, t.application_id, t.kind, t.status, t.requested_by, t.created_at,
            a.kind AS app_kind, a.status AS app_status, a.owner_user_id, a.display_name,
            a.repo_host, a.repo_org, a.repo_name, a.repo_branch, a.repo_verified_at,
            owner.supervisor_id AS owner_supervisor_id, owner.fde_name AS owner_fde_name
       FROM application_transitions t
       JOIN applications a ON a.id = t.application_id
       LEFT JOIN users owner ON owner.id = a.owner_user_id
      WHERE t.id = $1`,
    [transitionId],
  );
  const t = tRes.rows?.[0];
  if (!t) throw notFound('跃迁', 'transition not found');
  if (t.status !== 'pending') {
    throw new TransitionError('transition_already_decided', '该跃迁已经裁决过，不可再决', {
      httpStatus: 409, details: { status: t.status },
      en: 'the transition has already been decided',
    });
  }

  // 审批人资格。
  if (actorId === t.requested_by) {
    throw forbidden('禁止自批（申请与批准不能是同一个人）', 'approvers cannot approve their own request');
  }
  const actor = await fetchApproverActorRow(pool, actorId);
  if (!actor) throw actorRequired();
  if (actor.account_type === 'service') {
    throw forbidden('服务账号不能作为审批人（§3.5）', 'service accounts are not eligible as approvers');
  }
  if (t.kind === 'playground_to_idea') {
    if (t.owner_supervisor_id === null || t.owner_supervisor_id !== actorId) {
      throw forbidden('playground → idea 只能由属主的直属主管批准',
        'playground → idea can only be approved by the owner\'s direct supervisor');
    }
  } else { // idea_to_project
    if (actor.is_admin !== true) {
      throw forbidden('idea → project 只能由管理员批准', 'idea → project can only be approved by an admin');
    }
  }
  if (t.app_status === 'archived') {
    throw new TransitionError('application_archived', '应用已归档，跃迁裁决关闭（先恢复再批）', {
      httpStatus: 409, en: 'the application is archived; restore before deciding the transition',
    });
  }
  if (t.app_kind !== TRANSITION_SOURCE_KIND[t.kind]) {
    throw new TransitionError('transition_stale_kind',
      `应用当前 kind 是 ${t.app_kind}，与该跃迁的源态 ${TRANSITION_SOURCE_KIND[t.kind]} 已不吻合`, {
      httpStatus: 409, details: { current_kind: t.app_kind, requires_kind: TRANSITION_SOURCE_KIND[t.kind] },
      en: 'the application kind no longer matches the transition source kind',
    });
  }

  const ts = now();
  const appRow = {
    id: t.application_id, kind: t.app_kind, status: t.app_status, owner_user_id: t.owner_user_id,
    repo_host: t.repo_host, repo_org: t.repo_org, repo_name: t.repo_name, repo_branch: t.repo_branch,
    repo_verified_at: t.repo_verified_at, owner_fde_name: t.owner_fde_name,
  };
  const targetKind = TRANSITION_TARGET_KIND[t.kind];

  const approveGateChecks = decisionValue === 'approved';
  // 查重重评（§8.3，批准侧）：duplicate 硬拦在这里生效，IT override 也由这里行使。
  // 拦在门禁**之前**：被重复判定挡住的批准不该去开文档门禁的 issue（失败请求零副作用，同申请侧口径）。
  const duplicate = typeof duplicateCheck === 'function'
    ? await evaluateDuplicate(duplicateCheck, { pool, application: appRow, transitionKind: t.kind, actorId })
    : unavailableDuplicateCheck();
  let duplicateOverride = null; // 进审计/响应：true = 本次批准是带 override 的代批；null = 没发生过 override
  if (approveGateChecks && duplicate.status === 'duplicate') {
    if (!overrideReason) {
      throw new TransitionError('duplicate_found', '平台查重判定为重复应用，批准被挡（修复后重新申请，或由管理员带 duplicate_override_reason 代批）', {
        httpStatus: 409,
        details: { reason: duplicate.reason ?? null, matched: duplicate.matched ?? duplicate.matches ?? null },
        en: 'the platform duplicate assessment concluded duplicate; approval is blocked until resubmission or an admin override',
      });
    }
    if (actor.is_admin !== true) {
      throw forbidden('IT override 只有管理员能行使（直属主管遇 duplicate 判定只能拒，不能代批）',
        'only an admin may exercise the IT override at approval time');
    }
    duplicateOverride = true;
  }
  const facts = approveGateChecks
    ? await assertDeterministicChecks({ pool, row: appRow, userSpaceRoot, fsImpl, nowMs: ts.getTime(), kind: t.kind })
    : null;
  const commitSha = t.kind === 'idea_to_project' && approveGateChecks ? facts.head_sha : null;
  // 批准前探（在裁决事务**外**跑，这是有意为之：挡批准时开的 issue 不能随裁决回滚蒸发——
  // 「挡批准的理由必须落成 issue」；门禁通过时它不开 issue，失败请求也就无副作用可言）。
  let gate = null;
  if (t.kind === 'idea_to_project' && approveGateChecks) {
    gate = await checkDocsGate({ pool, applicationId: t.application_id, commitSha, actorId, now, closeOnPass: false });
    if (gate.status === 'failed') {
      throw new TransitionError('docs_gate_failed', '文档门禁未通过，批准被挡（修复后重新批准即可）', {
        httpStatus: 409,
        details: { failures: gate.failures.map((f) => `${f.doc_type}:${f.reason}`), issue_ids: gate.failures.map((f) => f.issue_id) },
        en: 'the documentation gate failed; approval is blocked until the docs are fixed',
      });
    }
  }

  const out = await withTx(pool, async (client) => {
    // CAS 裁决：只认 pending（并发双批赢在先到，输家拿 409）。
    // ⚠ 两种竞态都**在事务内 throw**（throw 穿过 withTx 会 ROLLBACK）——若改成 return 标记，
    // 半截的裁决 UPDATE 会被 COMMIT，留下「跃迁已决但 kind 没翻」的裂缝。
    const upd = await client.query(
      `UPDATE application_transitions
          SET status = $2, decided_by = $3, decided_at = $4, decision_note = $5
        WHERE id = $1 AND status = 'pending'
        RETURNING id, application_id, kind, status, requested_by, decided_by, decided_at, decision_note, created_at`,
      [t.id, decisionValue, actorId, ts, decisionNote],
    );
    const decided = upd.rows?.[0];
    if (!decided) {
      throw new TransitionError('transition_already_decided', '该跃迁已经裁决过，不可再决', {
        httpStatus: 409, en: 'the transition has already been decided',
      });
    }
    let kindAfter = t.app_kind;
    if (decisionValue === 'approved') {
      // kind CAS 翻转：WHERE 带源态，行被并行改过 ⇒ 谁也别悄悄覆盖谁（409 `transition_stale_kind`）。
      const kindUpd = await client.query(
        `UPDATE applications SET kind = $2, updated_at = $3
          WHERE id = $1 AND kind = $4`,
        [t.application_id, targetKind, ts, TRANSITION_SOURCE_KIND[t.kind]],
      );
      if ((kindUpd.rowCount ?? 0) !== 1) {
        throw new TransitionError('transition_stale_kind', '应用 kind 已被并行改动，本次批准作废（重新申请）', {
          httpStatus: 409, details: { application_id: t.application_id },
          en: 'the application kind changed concurrently; this approval was discarded',
        });
      }
      kindAfter = targetKind;
      // 门禁通过才走到这里：关账（doc issues 的关闭与 kind 翻转同事务——§8.2.1「issue closes when the gate passes」）。
      const gateClosedIssueIds = t.kind === 'idea_to_project'
        ? await closeGateIssues(client, { applicationId: t.application_id, commitSha, actorId, now: ts })
        : [];
      await auditOrThrow(client, actorId, {
        action: ACTIONS.USER_APPLICATION_TRANSITION_DECIDED,
        target: t.id,
        details: {
          application_id: t.application_id, kind: t.kind, decision: decisionValue,
          kind_after: kindAfter, approver_kind: actor.is_admin === true ? 'admin' : 'supervisor',
          pinned_commit_sha: commitSha,
          docs_gate: gate ? gate.status : 'not_applicable',
          duplicate_check: duplicate.status,
          duplicate_override: duplicateOverride,
          duplicate_override_reason: duplicateOverride ? overrideReason : null,
        },
      });
      return { decided, kindAfter, gateClosedIssueIds };
    }
    // 拒绝：保留原 kind，只落账。
    await auditOrThrow(client, actorId, {
      action: ACTIONS.USER_APPLICATION_TRANSITION_DECIDED,
      target: t.id,
      details: {
        application_id: t.application_id, kind: t.kind, decision: decisionValue,
        kind_after: kindAfter, approver_kind: actor.is_admin === true ? 'admin' : 'supervisor',
        pinned_commit_sha: null,
        docs_gate: 'not_applicable',
        duplicate_check: duplicate.status,
        duplicate_override: null,
        duplicate_override_reason: null,
      },
    });
    return { decided, kindAfter, gateClosedIssueIds: [] };
  });
  return {
    transition: transitionDto(out.decided),
    application_kind: out.kindAfter,
    pinned_commit_sha: commitSha,
    docs_gate: gate ? { ...gate, closed_issue_ids: out.gateClosedIssueIds } : null,
    duplicate_check: duplicate,
    duplicate_override: duplicateOverride,
  };
}

// ── 读侧可见性（§4.1 三档；与 `applications.js#assertDetailVisible` 同判据——那边不可 import，这一份是镜像；
// PR #1385 评审第 1 条：两处必须同口径，这一份已照那边补齐后的实现对齐）──

/** §4.1 详情可见性：owner（任何状态）/ 直属主管（非 archived）/ 登录用户（非 archived 的 idea|project）。
 *  三档之外一律按「不存在」处理（含他人的 playground 与任何人的 archived）：不给存在性留探测面。 */
function assertDetailVisible(row, actorId) {
  if (row.owner_user_id === actorId) return; // owner 任何状态可见（含 archived 的恢复入口）
  if (row.status === 'archived') throw notFound('应用', 'application not found'); // archived 对外按「不存在」处理
  if (row.kind === 'idea' || row.kind === 'project') return; // 公开只读（playground 永不公开）
  if (row.owner_supervisor_id != null && row.owner_supervisor_id === actorId) return; // 只认直属，不递归
  // 他人的 playground（PR #1385 评审第 1 条：原 403 与 applications.js 补正后的 404 口径分叉）：
  // 与 archived 同口径回 404——§4.1 没给 playground 设第三方只读入口，403 会把「这一行存在」
  // 泄露给本来无权看见它的人；这一行对他就该是「查无此行」。
  throw notFound('应用', 'application not found');
}

// ── 应用文档写侧（§8.2.1，只 owner 可写）────────────────────────────────────

/** 写体机械校验：doc_type 枚举、title 缺省派生、content 字符串 + 长度上限、source_commit 形状、乐观基线形状。 */
function assertDocBody(body, docType) {
  if (!DOC_TYPES.includes(docType)) {
    throw validation('doc_type', `doc_type 只能是 ${DOC_TYPES.join(' / ')} 之一`,
      `doc_type must be one of ${DOC_TYPES.join(', ')}`);
  }
  const b = body && typeof body === 'object' ? body : {};
  const content = b.content_md;
  if (typeof content !== 'string') {
    throw validation('content_md', 'content_md 必填（字符串，允许空串——「空文档」由门禁判，不由 NULL 承载）',
      'content_md is required (a string; empty string is allowed — the gate judges emptiness, not NULL)');
  }
  if (content.length > DOC_CONTENT_MAX) {
    throw validation('content_md', `content_md 超过 ${DOC_CONTENT_MAX} 字符`,
      `content_md exceeds ${DOC_CONTENT_MAX} characters`, { max: DOC_CONTENT_MAX });
  }
  const titleRaw = b.title === undefined || b.title === null ? '' : String(b.title).trim();
  const title = (titleRaw || docType).slice(0, DOC_TITLE_MAX); // 缺省派生：title = doc_type（§3.2 title 必填，形状简单不造第二套真值）
  const sourceCommit = b.source_commit === undefined || b.source_commit === null || b.source_commit === ''
    ? null : b.source_commit;
  if (sourceCommit !== null && !COMMIT_SHA_RE.test(sourceCommit)) {
    throw validation('source_commit', 'source_commit 必须是 40 位小写十六进制（文档所描述的仓库提交）',
      'source_commit must be a 40-character lowercase hex string');
  }
  const base = b.base_sha256 === undefined || b.base_sha256 === null || b.base_sha256 === ''
    ? null : b.base_sha256;
  if (base !== null && !/^[0-9a-f]{64}$/.test(base)) {
    throw validation('base_sha256', 'base_sha256 必须是 64 位小写十六进制（乐观并发基线）',
      'base_sha256 must be a 64-character lowercase hex string');
  }
  return { content, title, source_commit: sourceCommit, base_sha256: base };
}

/**
 * 冲突落账（乐观并发的唯一交账形状，§8.2.1）：现行行不动，新内容追加为「提案修订」+ 审计；
 * 调用方拿到返回值后先 COMMIT 再翻 409（throw-in-tx 会把提案与账一起 ROLLBACK）。
 */
async function recordDocConflict(client, { applicationId, docType, existing, fields, contentSha, actorId, updatedByKind, ts }) {
  const proposalRevId = newId('dcr');
  await client.query(
    `INSERT INTO application_doc_revisions (id, doc_id, content_md, content_sha256, source_commit,
                                            updated_by, updated_by_kind, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [proposalRevId, existing.id, fields.content, contentSha, fields.source_commit, actorId, updatedByKind, ts],
  );
  await auditOrThrow(client, actorId, {
    action: ACTIONS.USER_APPLICATION_DOC_CONFLICT,
    target: existing.id,
    details: { application_id: applicationId, doc_type: docType,
      base_sha256: fields.base_sha256, current_sha256: existing.content_sha256,
      proposal_revision_id: proposalRevId },
  });
  return {
    conflict: {
      doc_id: existing.id, current_sha256: existing.content_sha256, proposal_revision_id: proposalRevId,
    },
  };
}

/**
 * 写侧（`PUT /api/applications/:id/docs/:docType`，只 owner）：
 *  · 新建：无现行行 ⇒ INSERT doc + 追加修订 + 审计（同事务）。
 *  · 更新：乐观并发——`base_sha256` 必须等于现行 `content_sha256`；不一致 ⇒ **现行行不动**，
 *    新内容作为「提案修订」追加进 `application_doc_revisions`（owner 复核，agent 不得静默覆盖更新的
 *    human 修订），并回 409 `doc_conflict`。更新成功 ⇒ UPDATE（CAS 带基线）+ 追加修订 + 审计。
 *  · `updated_by_kind`：'user'（UI）| 'agent'（owner runner 工具）——只认这两值，缺省 'user'。
 */
export async function upsertApplicationDoc({ pool, actorId, applicationId, docType, body = {},
  updatedByKind = 'user', now = () => new Date() } = {}) {
  if (typeof actorId !== 'string' || actorId === '') throw actorRequired();
  if (!['user', 'agent'].includes(updatedByKind)) {
    throw validation('updated_by_kind', "updated_by_kind 只能是 'user' / 'agent'",
      "updated_by_kind must be 'user' or 'agent'");
  }
  const fields = assertDocBody(body, docType);
  const appRow = await fetchApplicationRow(pool, applicationId);
  if (!appRow) throw notFound('应用', 'application not found');
  if (appRow.owner_user_id !== actorId) {
    throw forbidden('只有应用属主能写文档（评审 agent 对文档只读，只能开 issue）',
      'only the application owner may write docs (reviewer agents are read-only and open issues instead)');
  }
  const ts = now();
  const contentSha = sha256Hex(fields.content);
  let out;
  try {
    out = await withTx(pool, async (client) => {
      const cur = await client.query(
        `SELECT id, content_sha256 FROM application_docs
        WHERE application_id = $1 AND doc_type = $2`,
      [applicationId, docType],
    );
    const existing = cur.rows?.[0] ?? null;
    if (!existing) {
      // 新建不接受乐观基线（无行可比）。
      if (fields.base_sha256 !== null) {
        throw validation('base_sha256', '该类型还没有现行文档，base_sha256 应为空',
          'no current doc of this type yet; base_sha256 must be absent');
      }
      const docId = newId('doc');
      const revId = newId('dcr');
      await client.query(
        `INSERT INTO application_docs (id, application_id, doc_type, title, content_md, content_sha256,
                                       source_commit, updated_by, updated_by_kind, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [docId, applicationId, docType, fields.title, fields.content, contentSha,
          fields.source_commit, actorId, updatedByKind, ts, ts],
      );
      await client.query(
        `INSERT INTO application_doc_revisions (id, doc_id, content_md, content_sha256, source_commit,
                                                updated_by, updated_by_kind, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [revId, docId, fields.content, contentSha, fields.source_commit, actorId, updatedByKind, ts],
      );
      await auditOrThrow(client, actorId, {
        action: ACTIONS.USER_APPLICATION_DOC_UPDATED,
        target: docId,
        details: { application_id: applicationId, doc_type: docType, action: 'created',
          content_sha256: contentSha, source_commit: fields.source_commit, updated_by_kind: updatedByKind },
      });
      return {
        doc: {
          id: docId, application_id: applicationId, doc_type: docType, title: fields.title,
          content_md: fields.content, content_sha256: contentSha, source_commit: fields.source_commit,
          updated_by: actorId, updated_by_kind: updatedByKind, created_at: ts, updated_at: ts,
        },
        revision_id: revId,
        created: true,
      };
    }
    // 更新必须有乐观基线（「docs cannot silently overwrite」——UI 也要先 GET 拿 sha 再 PUT）。
    if (fields.base_sha256 === null) {
      throw validation('base_sha256', '更新既有文档必须带 base_sha256（乐观并发基线，先 GET 取现行 content_sha256）',
        'updating an existing doc requires base_sha256 (fetch the current content_sha256 first)');
    }
    if (fields.base_sha256 !== existing.content_sha256) {
      // 冲突：现行行不动，新内容落成「提案修订」供 owner 复核（§8.2.1）；先提交再抛（见 recordDocConflict 注）。
      return recordDocConflict(client, { applicationId, docType, existing, fields, contentSha, actorId, updatedByKind, ts });
    }
    const revId = newId('dcr');
    const upd = await client.query(
      `UPDATE application_docs
          SET title = $2, content_md = $3, content_sha256 = $4, source_commit = $5,
              updated_by = $6, updated_by_kind = $7, updated_at = $8
        WHERE id = $1 AND content_sha256 = $9
        RETURNING ${DOC_COLUMNS}`,
      [existing.id, fields.title, fields.content, contentSha, fields.source_commit,
        actorId, updatedByKind, ts, fields.base_sha256],
    );
    const row = upd.rows?.[0];
    if (!row) {
      // 基线在 SELECT 与 UPDATE 之间被并行改动 ⇒ 同一冲突语义（CAS 带基线，UPDATE 没命中就是被人抢先；
      // 交账形状与主冲突分支逐字同形：提案修订 + 审计，提交后翻 409）。
      // ⚠ 先**重读一次现行 sha**（PR #1385 评审第 3 条）：SELECT 时拿的 `existing.content_sha256` 到这里
      // 已可能是旧值——409 的 `details.current_sha256` 与审计必须报「现在」的 sha，否则调用方拿着
      // 过期基线重试会永远对不上。
      const re = await client.query(
        `SELECT id, content_sha256 FROM application_docs
          WHERE application_id = $1 AND doc_type = $2`,
        [applicationId, docType],
      );
      const current = re.rows?.[0] ?? existing; // 极端情形下行不见了就退回 SELECT 时那份（本域无删行路径，不报空即可）
      return recordDocConflict(client, { applicationId, docType, existing: current, fields, contentSha, actorId, updatedByKind, ts });
    }
    await client.query(
      `INSERT INTO application_doc_revisions (id, doc_id, content_md, content_sha256, source_commit,
                                              updated_by, updated_by_kind, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [revId, existing.id, fields.content, contentSha, fields.source_commit, actorId, updatedByKind, ts],
    );
    await auditOrThrow(client, actorId, {
      action: ACTIONS.USER_APPLICATION_DOC_UPDATED,
      target: existing.id,
      details: { application_id: applicationId, doc_type: docType, action: 'updated',
        content_sha256: contentSha, source_commit: fields.source_commit, updated_by_kind: updatedByKind },
    });
    return { doc: docDto(row), revision_id: revId, created: false };
    });
  } catch (err) {
    // 并发「同类型新建」撞 `application_docs_app_type_uq`（(application_id, doc_type) 部分唯一索引，0081）
    // ⇒ 翻 409（PR #1385 评审第 5 条：不翻就是 500；事务已回滚，无半截账）。语义是「有人已建」：
    // GET 拿现行 content_sha256 后带基线重 PUT 走更新腿。别的 23505 不翻译（同 pending 索引入选口径）。
    if (isUniqueViolationOn(err, 'application_docs_app_type_uq')) {
      throw new TransitionError('doc_exists', '该类型已有现行文档（并发新建先落行）；先 GET 取 content_sha256 再带 base_sha256 重 PUT', {
        httpStatus: 409,
        details: { application_id: applicationId, doc_type: docType },
        en: 'a current doc of this type was created concurrently; fetch its content_sha256 and retry the update with base_sha256',
      });
    }
    throw err;
  }
  // 冲突结果在 COMMIT 之后才翻成 409（提案修订与审计已落盘；见冲突分支的注）。
  if (out?.conflict) {
    throw new TransitionError('doc_conflict', '乐观并发冲突：现行文档已被更新，本次内容已存为提案修订待属复核', {
      httpStatus: 409,
      details: out.conflict,
      en: 'optimistic-concurrency conflict: the current doc changed; this content was stored as a proposal revision for owner review',
    });
  }
  return out;
}

/** 列表（读侧可见性随应用）：只回元数据 + 正文（正文有长度上限兜底，公开面读 idea/project 无泄漏增量）。 */
export async function listApplicationDocs({ pool, actorId, applicationId } = {}) {
  if (typeof actorId !== 'string' || actorId === '') throw actorRequired();
  const appRow = await fetchApplicationRow(pool, applicationId);
  if (!appRow) throw notFound('应用', 'application not found');
  assertDetailVisible(appRow, actorId);
  const res = await pool.query(
    `SELECT ${DOC_COLUMNS} FROM application_docs WHERE application_id = $1 ORDER BY doc_type`,
    [applicationId],
  );
  return { items: (res.rows ?? []).map(docDto) };
}

/** 单篇（读侧可见性同上）。 */
export async function getApplicationDoc({ pool, actorId, applicationId, docType } = {}) {
  if (typeof actorId !== 'string' || actorId === '') throw actorRequired();
  if (!DOC_TYPES.includes(docType)) {
    throw validation('doc_type', `doc_type 只能是 ${DOC_TYPES.join(' / ')} 之一`,
      `doc_type must be one of ${DOC_TYPES.join(', ')}`);
  }
  const appRow = await fetchApplicationRow(pool, applicationId);
  if (!appRow) throw notFound('应用', 'application not found');
  assertDetailVisible(appRow, actorId);
  const res = await pool.query(
    `SELECT ${DOC_COLUMNS} FROM application_docs WHERE application_id = $1 AND doc_type = $2`,
    [applicationId, docType],
  );
  const row = res.rows?.[0];
  if (!row) throw notFound('文档', 'document not found');
  return docDto(row);
}

// ── 跃迁 / issue 列表与审批工作台 ───────────────────────────────────────────

const TRANSITION_COLUMNS = `t.id, t.application_id, t.kind, t.status, t.requested_by,
       t.decided_by, t.decided_at, t.decision_note, t.created_at`;

/** 应用跃迁历史（列表：owner / 直属主管 / admin 可见——跃迁是审批事实，公开用户不可见，§4.1/§4.2）。 */
export async function listTransitions({ pool, actorId, applicationId } = {}) {
  if (typeof actorId !== 'string' || actorId === '') throw actorRequired();
  const appRow = await fetchApplicationRow(pool, applicationId);
  if (!appRow) throw notFound('应用', 'application not found');
  const isOwner = appRow.owner_user_id === actorId;
  const isSup = appRow.owner_supervisor_id != null && appRow.owner_supervisor_id === actorId;
  if (!isOwner && !isSup) {
    const actor = await fetchApproverActorRow(pool, actorId);
    if (actor?.is_admin !== true) {
      throw forbidden('跃迁历史只有属主、直属主管与管理员可见',
        'transition history is visible to the owner, the direct supervisor, and admins only');
    }
  }
  const res = await pool.query(
    `SELECT ${TRANSITION_COLUMNS} FROM application_transitions t
      WHERE t.application_id = $1
      ORDER BY t.created_at DESC, t.id DESC`,
    [applicationId],
  );
  return { items: (res.rows ?? []).map(transitionDto) };
}

const ISSUE_COLUMNS = `id, application_id, source, title, body_md, status, severity,
       evaluation_id, line_key, created_by, created_by_kind, created_at,
       closed_by, closed_at, closed_note`;

function issueDto(row) {
  return {
    id: row.id, application_id: row.application_id, source: row.source, title: row.title,
    body_md: row.body_md ?? null, status: row.status, severity: row.severity,
    evaluation_id: row.evaluation_id ?? null, line_key: row.line_key ?? null,
    created_by: row.created_by ?? null, created_by_kind: row.created_by_kind,
    created_at: row.created_at,
    closed_by: row.closed_by ?? null, closed_at: row.closed_at ?? null, closed_note: row.closed_note ?? null,
  };
}

/** 应用 issue 列表（§8.2.1：open 项显示在应用页；读侧可见性随应用；`status` 可筛 open|closed|all，缺省 open）。 */
export async function listApplicationIssues({ pool, actorId, applicationId, status = 'open' } = {}) {
  if (typeof actorId !== 'string' || actorId === '') throw actorRequired();
  if (!['open', 'closed', 'all'].includes(status)) {
    throw validation('status', 'status 只能是 open / closed / all', 'status must be open, closed, or all');
  }
  const appRow = await fetchApplicationRow(pool, applicationId);
  if (!appRow) throw notFound('应用', 'application not found');
  assertDetailVisible(appRow, actorId);
  const res = await pool.query(
    `SELECT ${ISSUE_COLUMNS} FROM application_issues
      WHERE application_id = $1 AND ($2 = 'all' OR status = $2)
      ORDER BY created_at DESC, id DESC`,
    [applicationId, status],
  );
  return { items: (res.rows ?? []).map(issueDto) };
}

/**
 * 审批工作台（§4.2「审批属于业务面」：`GET /api/approvals/transitions`，不依赖容器）。
 * 只回当前 actor **有权审批**的：直属主管看直属下级的 `playground_to_idea`；admin 看所有 `idea_to_project`。
 * 一格都不多给：主管看不到别人的申请，非 admin 主管也不接 `idea_to_project`。
 * 也不摆按不动的卡（PR #1385 评审第 8 条）：**自己发起的**不进自己的队列（自批本就 403，
 * `decideTransition` 会拦；摆出来只是展示层噪音）；**已归档应用**的不进队列（裁决会 409，先恢复再说）。
 * `status` 可筛 `pending`（缺省）/ `decided` / `all`。
 */
export async function listApprovalQueue({ pool, actorId, status = 'pending' } = {}) {
  if (typeof actorId !== 'string' || actorId === '') throw actorRequired();
  if (!['pending', 'decided', 'all'].includes(status)) {
    throw validation('status', 'status 只能是 pending / decided / all', 'status must be pending, decided, or all');
  }
  const actor = await fetchApproverActorRow(pool, actorId);
  if (!actor) throw actorRequired();
  if (actor.account_type === 'service') {
    // 服务账号（评审 agent）不进审批工作台：它没有裁决资格（§3.5），队列视图对它无意义。
    return { items: [], duplicate_check: unavailableDuplicateCheck() };
  }
  const isAdmin = actor.is_admin === true;
  const res = await pool.query(
    `SELECT ${TRANSITION_COLUMNS}
       FROM application_transitions t
       JOIN applications a ON a.id = t.application_id
       JOIN users owner ON owner.id = a.owner_user_id
      WHERE (($2::boolean AND t.kind = 'idea_to_project')
              OR (t.kind = 'playground_to_idea' AND owner.supervisor_id = $1))
        AND ($3 = 'all' OR ($3 = 'pending' AND t.status = 'pending')
             OR ($3 = 'decided' AND t.status IN ('approved', 'rejected')))
        AND t.requested_by <> $1
        AND a.status <> 'archived'
      ORDER BY t.created_at ASC, t.id ASC`,
    [actorId, isAdmin, status],
  );
  return {
    items: (res.rows ?? []).map(transitionDto),
    // §8.3 边界：v1 无平台内 agent 评估（切片 7）；审批界面据此把结果标为「待评估」，不拿关键词匹配冒充。
    duplicate_check: unavailableDuplicateCheck(),
  };
}
