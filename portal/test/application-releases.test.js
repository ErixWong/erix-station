// 单测：portal/src/application-releases.js —— application-shelf 切片 7 的发布流（§9.2）。
//
// 假 pool（口径同 port-claims.test.js）：BEGIN 打快照 / ROLLBACK 恢复 / COMMIT 丢弃；
// 0081 的 DB 保证真建模——在飞部分唯一索引（INSERT 撞 pending_precheck/pending_approval ⇒ 23505）、
// `UNIQUE(application_id, release_no)`（approved UPDATE 撞号 ⇒ 23505）、`commit_sha` 40-hex CHECK（23514）。
// git host 客户端与容器侧事实（readSnapshot）全部注入假件 ⇒ 零网络、零 git、零 PG。
//
// 覆盖（工单第「测试」节）：
//   ① 权限矩阵（owner 申请 / 非 owner 403 / kind≠project 409 / status≠active 409 / 读侧
//      owner|直属主管|admin 可见、同事 403 / 审批队列仅 admin）；
//   ② 自批禁止 403；非 pending_approval 裁决 409；非 admin 裁决 403；
//   ③ 预置条件各失败分支（快照不可用/partial/无仓库/分支不符/未提交/未跟踪/未推送）⇒
//      拒绝 + application_issues(source=precheck) + 审计照常落账（issue 是要留下的）；
//   ④ commit 钉死 fail-closed（不可达 / 非 40-hex / 绑定缺失 ⇒ 502/409，零残留）；
//   ⑤ 文档门禁失败 ⇒ precheck_failed + note + 开 issue；远端头漂移/重跑不可达同样留原因；
//   ⑥ release_no 批准时 COALESCE(MAX,0)+1 原子递增；被拒不耗号；23505 冲突重试成功；
//   ⑦ 在飞唯一预检 409 + 部分唯一索引 23505 兜底翻明确错误码（**按约束名**，非在飞约束不翻）；
//   ⑧ 审计动作与顺序（requested → precheck_ran；approved/rejected；precondition_failed）；
//   ⑨ createGitHostReader 两种 mode（minted admin_key / per_fde_pat 属主凭据文件）+ 全部 fail-closed 分支；
//      per_fde_pat 路径复用 git-credential#getPlatformCredentialPath（PR #1388 N3）；Gitea 实形 commit.id（BLOCKER-2）；
//   ⑩ PR #1388 评审回归：重跑集 REPRO-1/REPRO-2（precheck_failed 可重跑；owner 不能打回 pending_approval，
//      admin 可复检）；TOCTOU REPRO-3/3b（锁后重读 + 状态守卫，绝不覆盖已批准行）；issue 语义（system 开单/
//      同检查项不堆 open/通过即关）；已批准发布公开读口（§4.3）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createApplicationReleases, createGitHostReader,
  evaluatePreconditions, evaluatePublishWindowDrift, checkDocsGate, RELEASE_DEFAULT_BRANCH, RELEASE_PRECHECK_RERUN,
  settlePrecheckRunOutcome, PRECHECK_REVIEW_RUN_KIND,
} from '../src/application-releases.js';
import { getPlatformCredentialPath } from '../src/git-credential.js';
import { projectGitLightFacts } from '../src/gitlight.js'; // B-1 复现判据：钉住「灯投影键集合不含 head_sha」这个根因
// 评审暂存（切片 7 最后一环）：预检通过腿入队前会发布只读副本（宿主 fs），终态回写会删副本；
// 本文件只钉假库流程，磁盘形状归 reviewer-staging.test.js——用零副作用桩固定发布/移除，与真盘解耦。
import { makeStagingNoopFs } from './fake-staging-fs.js';

const OWNER = 'u-owner';
const ADMIN = 'u-admin';
const SUP = 'u-sup';
const PEER = 'u-peer';
const APP_ID = 'app_aaaaaaaaaaaaaaaa';
const HEAD = 'a'.repeat(39) + '1';
const HEAD2 = 'b'.repeat(39) + '2';

function sqlErr(code, constraint) { const e = new Error(constraint); e.code = code; e.constraint = constraint; return e; }

function cleanFacts(overrides = {}) {
  return {
    snapshot_available: true, partial: false,
    // head_sha 默认钉到 HEAD：发布窗口 TOCTOU 复核（copilot B2）要求事实的 root.head_sha === 钉死 commit；
    // 缺格的存量夹具会在复核腿 fail-closed ⇒ 这里按契约补齐（internal.js GIT_LIGHT_REPO_FIELDS 含 head_sha）。
    repos: [{ rel: '', branch: 'main', tracked_count: 0, untracked_count: 0, push_state: 'synced', head_sha: HEAD, ...overrides.root }],
    ...overrides.top,
  };
}

/** `git_light_snapshots.facts` **原表行**的形状（写侧契约 internal.js#GIT_LIGHT_REPO_FIELDS，head_sha 只在这里有；灯投影不含）。 */
function rawGitFacts(sha = HEAD, rootOver = {}) {
  return { repos: [{ rel: '', branch: 'main', check_state: 'ok', no_commits: false, head_sha: sha, tracked_count: 0, untracked_count: 0, push_state: 'synced', ...rootOver }] };
}

/** `readLocalGitFacts` 的输出形状（B-1 后发布窗口复核腿的缺省数据面）。 */
function localFacts(sha = HEAD, over = {}) {
  return { present: true, fresh: true, reason: 'ok', has_commit: true, head_sha: sha, clean: true, ...over };
}

function makeDocs(commitSha) {
  return ['overview', 'requirements', 'design', 'operations'].map((t) => ({
    application_id: APP_ID, doc_type: t, content_md: `# ${t}`, source_commit: commitSha,
  }));
}

/** 假库：apps/users/releases/docs/issues/audit；BEGIN 快照 + ROLLBACK 恢复；索引/CHECK 真判。 */
function makeStore(over = {}) {
  return {
    users: [
      { id: OWNER, fde_name: 'alice', supervisor_id: SUP, is_admin: false },
      { id: ADMIN, fde_name: 'root', supervisor_id: null, is_admin: true },
      { id: SUP, fde_name: 'boss', supervisor_id: null, is_admin: false },
      { id: PEER, fde_name: 'bob', supervisor_id: null, is_admin: false },
    ],
    apps: [{
      id: APP_ID, owner_user_id: OWNER, kind: 'project', status: 'active', display_name: 'Widget',
      repo_host: 'git.example', repo_org: 'acme', repo_name: 'widget', repo_branch: 'main',
    }],
    releases: [], docs: [], issues: [], audit: [],
    // M2：评审工位的种子（`account_type='service'` + reviewer 角色 + running 容器）。`seatAbsent: true`
    // 扮演「平台上还没起 reviewer 容器」⇒ 预检过了但入不了队（停在 pending_precheck）。
    reviewerSeat: { reviewer_user_id: 'u-reviewer', fde_name: 'reviewer-1', container_id: 'c-reviewer' },
    seatAbsent: false,
    sessions: [], runs: [], queue: [], msgs: [],
    hideInflight: false,   // 模拟「预检看不见、INSERT 撞 23505」的并发窗口
    // B-1（PR #1421）：发布窗口复核腿缺省走 `readLocalGitFacts`（真读 `git_light_snapshots` 原表）⇒ 假库要能回原表行。
    // 缺省行新鲜（相对 svc 假钟 2026-01-01）且 head_sha 钉到 HEAD ⇒ 既有 happy path 在缺省数据面下照走。
    gitSnapshot: { fde_id: OWNER, cwd: `~/projects/${APP_ID}`, received_at: new Date('2026-01-01T00:00:00Z'), facts: rawGitFacts() },
    containerRow: null, // 只有不注入 readSnapshot（走真缺省 readGitLightSnapshot）的用例才需要
    failNoOnce: false,     // 模拟 approved UPDATE 第一次撞 (app, release_no) 23505
    failNoConstraint: null, // 发号 UPDATE 撞的约束名（缺省 app_no_uq；注入异名验证「不重试不翻码」）
    failOtherUq: false,    // INSERT release 撞异约束 23505（验证不按「任意 23505」翻在飞码）
    raceApprovedOnReread: false, // 预检锁后重读时：并发批准已落账（REPRO-3）
    raceApprovedOnUpdate: false, // 预检锁后重读之后、UPDATE 之前：并发批准抢先（REPRO-3b，验状态守卫 0 行）
    failAudit: false,
    ...over,
  };
}

const COLS = ['id', 'application_id', 'release_no', 'source_branch', 'commit_sha', 'notes', 'status',
  'precheck_run_id', 'precheck_attempts', 'precheck_note', 'requested_by', 'decided_by', 'decided_at',
  'decision_note', 'created_at'];
function releaseView(row) { const o = {}; for (const c of COLS) o[c] = row[c]; return o; }

function makeFakePool(store) {
  let clock = Date.parse('2026-01-01T00:00:00Z');
  const handlers = [
    [(s) => s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK', (s, snapshot, restore) => {
      if (s === 'BEGIN') store.__snap = JSON.parse(JSON.stringify({ apps: store.apps, releases: store.releases, docs: store.docs, issues: store.issues, audit: store.audit, sessions: store.sessions, runs: store.runs, queue: store.queue, msgs: store.msgs }));
      if (s === 'COMMIT') store.__snap = null;
      if (s === 'ROLLBACK' && store.__snap) { Object.assign(store, JSON.parse(JSON.stringify(store.__snap))); store.__snap = null; }
      return { rows: [] };
    }],
    [(s) => s.includes('pg_advisory_xact_lock'), () => ({ rows: [] })],
    [(s) => s.includes('FROM applications WHERE id = $1'), (s, p) => ({ rows: store.apps.filter((a) => a.id === p[0]) })],
    [(s) => s.includes('FROM users u JOIN roles r ON r.id = u.role_id WHERE u.id = $1'), (s, p) => {
      const u = store.users.find((x) => x.id === p[0]);
      return { rows: u ? [{ id: u.id, fde_name: u.fde_name, supervisor_id: u.supervisor_id, is_admin: u.is_admin }] : [] };
    }],
    [(s) => s.includes('FROM application_releases WHERE application_id = $1 AND status IN'), (s, p) => ({
      rows: store.hideInflight ? [] : store.releases.filter((r) => r.application_id === p[0] && ['pending_precheck', 'pending_approval'].includes(r.status)),
    })],
    [(s) => s.startsWith('INSERT INTO application_releases'), (s, p) => {
      const [id, application_id, source_branch, commit_sha, notes, requested_by, created_at] = p;
      if (store.failOtherUq) throw sqlErr('23505', 'application_docs_app_type_uq'); // 异约束 23505：不得被翻成在飞码
      if (!/^[0-9a-f]{40}$/.test(commit_sha)) throw sqlErr('23514', 'commit_sha CHECK');
      if (store.releases.some((r) => r.application_id === application_id && ['pending_precheck', 'pending_approval'].includes(r.status))) {
        throw sqlErr('23505', 'application_releases_inflight_uq');
      }
      const row = {
        id, application_id, release_no: null, source_branch, commit_sha, notes, status: 'pending_precheck',
        precheck_run_id: null, precheck_attempts: 0, precheck_note: null,
        requested_by, decided_by: null, decided_at: null, decision_note: null, created_at,
      };
      store.releases.push(row);
      return { rows: [releaseView(row)] };
    }],
    // 单条读（特征：owner_u.supervisor_id；必须排在其它 JOIN 前——'owner_user_id' 也含 'owner_u' 子串）
    [(s) => s.includes('owner_u.supervisor_id AS owner_supervisor_id'), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      if (!r) return { rows: [] };
      const a = store.apps.find((x) => x.id === r.application_id);
      const owner = store.users.find((u) => u.id === a?.owner_user_id);
      return { rows: [{ ...releaseView(r), owner_user_id: a?.owner_user_id ?? null, owner_supervisor_id: owner?.supervisor_id ?? null }] };
    }],
    // 预检探针（只为拿锁键；特征：SELECT id, application_id 两列，无 JOIN、无 FOR UPDATE）
    [(s) => s.startsWith('SELECT id, application_id FROM application_releases WHERE id = $1'), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      return { rows: r ? [{ id: r.id, application_id: r.application_id }] : [] };
    }],
    // 预检的锁后重读（特征：FOR UPDATE OF r）。raceApprovedOnReread：模拟「并发批准已在探针与重读之间
    // 落账」（REPRO-3）；同步改快照 ⇒ ROLLBACK 也不会抹掉那条**外部已提交**的事实（真语义）。
    [(s) => s.includes('FOR UPDATE OF r'), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      if (!r) return { rows: [] };
      if (store.raceApprovedOnReread) {
        store.raceApprovedOnReread = false;
        Object.assign(r, { status: 'approved', release_no: 1, decided_by: ADMIN, decided_at: new Date('2026-01-02T00:00:00Z') });
        const snap = store.__snap?.releases?.find((x) => x.id === r.id);
        if (snap) Object.assign(snap, { status: 'approved', release_no: 1, decided_by: ADMIN });
      }
      const a = store.apps.find((x) => x.id === r.application_id);
      return { rows: [{ ...releaseView(r), owner_user_id: a?.owner_user_id ?? null, repo_host: a?.repo_host ?? null, repo_org: a?.repo_org ?? null, repo_name: a?.repo_name ?? null }] };
    }],
    // 裁决的 JOIN（特征：r.requested_by + a.owner_user_id 相邻、不带 repo_host）
    [(s) => s.includes('FROM application_releases r JOIN applications a ON a.id = r.application_id') && s.includes('r.requested_by, a.owner_user_id'), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      if (!r) return { rows: [] };
      const a = store.apps.find((x) => x.id === r.application_id);
      return { rows: [{ id: r.id, application_id: r.application_id, release_no: r.release_no, source_branch: r.source_branch, commit_sha: r.commit_sha, status: r.status, requested_by: r.requested_by, owner_user_id: a?.owner_user_id ?? null }] };
    }],
    // 单条读（特征：owner_u.supervisor_id）
    [(s) => s.includes('owner_u.supervisor_id AS owner_supervisor_id'), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      if (!r) return { rows: [] };
      const a = store.apps.find((x) => x.id === r.application_id);
      const owner = store.users.find((u) => u.id === a?.owner_user_id);
      return { rows: [{ ...releaseView(r), owner_user_id: a?.owner_user_id ?? null, owner_supervisor_id: owner?.supervisor_id ?? null }] };
    }],
    [(s) => s.includes('FROM application_docs WHERE application_id = $1'), (s, p) => ({ rows: store.docs.filter((d) => d.application_id === p[0]) })],
    [(s) => s.includes('SELECT COALESCE(MAX(release_no), 0) + 1 AS next_no'), (s, p) => {
      const nos = store.releases.filter((r) => r.application_id === p[0] && r.release_no != null).map((r) => r.release_no);
      return { rows: [{ next_no: (nos.length ? Math.max(...nos) : 0) + 1 }] };
    }],
    [(s) => s.includes('FROM application_releases WHERE id = $1 FOR UPDATE'), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      return { rows: r ? [releaseView(r)] : [] };
    }],
    // ---- M2：评审作业入队（reviewer 工位 + session/run/message/queue）与终态回写 ----
    [(s) => s.includes('JOIN containers c ON c.user_id = u.id'), () => ({ rows: store.seatAbsent ? [] : [store.reviewerSeat] })],
    // B-1：缺省数据面的两条读 SQL（gitlight-snapshot.js：原表快照 + 容器存活），让真读取器在假库上可跑。
    [(s) => s.startsWith('SELECT facts, received_at FROM git_light_snapshots'), (s, p) => ({
      rows: store.gitSnapshot && store.gitSnapshot.fde_id === p[0] && store.gitSnapshot.cwd === p[1]
        ? [{ facts: store.gitSnapshot.facts, received_at: store.gitSnapshot.received_at }]
        : [],
    })],
    [(s) => s.includes('FROM containers WHERE user_id = $1 AND status'), () => ({ rows: store.containerRow ? [store.containerRow] : [] })],
    [(s) => s.startsWith('INSERT INTO chat_sessions'), (s, p) => {
      // 参数就四个（title/cwd/origin/subject_type/mode 与 'active'/'reviewer'/'application'/'review' 都是 SQL 字面量）
      const row = { id: p[0], user_id: p[1], project_id: null, title: p[2], status: 'active', cwd: p[3], origin: 'reviewer', subject_type: 'application', subject_id: p[4], mode: 'review', last_seq: 0 };
      if (store.sessions.some((x) => x.id === row.id)) throw sqlErr('23505', 'chat_sessions_pkey');
      store.sessions.push(row);
      return { rows: [{ id: row.id }] };
    }],
    [(s) => s.startsWith('UPDATE chat_sessions SET last_seq'), (s, p) => {
      const ses = store.sessions.find((x) => x.id === p[0]);
      if (!ses) return { rows: [] };
      ses.last_seq += 1;
      return { rows: [{ last_seq: ses.last_seq }] };
    }],
    [(s) => s.startsWith('INSERT INTO runs'), (s, p) => {
      store.runs.push({ id: p[0], session_id: p[1], status: 'queued', trigger_kind: 'synthetic', run_state: JSON.parse(p[2]) });
      return { rows: [{ id: p[0] }] };
    }],
    [(s) => s.startsWith('INSERT INTO messages'), (s, p) => {
      store.msgs.push({ id: `msg_${store.msgs.length + 1}`, session_id: p[0], run_id: p[1], seq: p[2], role: 'user', content: p[3] });
      return { rows: [] };
    }],
    [(s) => s.startsWith('INSERT INTO run_queue'), (s, p) => {
      store.queue.push({ run_id: p[0], container_id: p[1], status: p[2], attempts: 0, max_attempts: 3, claim_token: null, lease_until: null, owner_container_id: null });
      return { rows: [] };
    }],
    [(s) => s.startsWith('SELECT s.user_id AS reviewer_user_id FROM runs r JOIN chat_sessions s'), (s, p) => {
      const run = store.runs.find((x) => x.id === p[0]);
      const ses = store.sessions.find((x) => x.id === run?.session_id);
      return { rows: ses ? [{ reviewer_user_id: ses.user_id }] : [] };
    }],
    // 入队腿的迁移（状态守卫）：`precheck_run_id = $2` 带上 + 停在 pending_precheck。
    [(s) => s.includes("SET status = 'pending_precheck', precheck_note = NULL, precheck_run_id = $2"), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      if (store.raceApprovedOnUpdate) { // REPRO-3b：重读之后、UPDATE 之前被并发批准 ⇒ 守卫落空
        store.raceApprovedOnUpdate = false;
        Object.assign(r, { status: 'approved', release_no: 1, decided_by: ADMIN });
      }
      if (r.status !== p[2]) return { rows: [] };
      r.status = 'pending_precheck'; r.precheck_note = null; r.precheck_run_id = p[1]; r.precheck_attempts += 1;
      return { rows: [releaseView(r)] };
    }],
    // 无 reviewer 工位腿：原地不动，只留原因。
    [(s) => s.includes("SET status = 'pending_precheck', precheck_note = $2"), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      if (r.status !== p[2]) return { rows: [] };
      r.status = 'pending_precheck'; r.precheck_note = p[1]; r.precheck_attempts += 1; r.precheck_run_id = null;
      return { rows: [releaseView(r)] };
    }],
    // 终态回写（settlePrecheckRunOutcome）：按 `precheck_run_id` 命中且仍 pending_precheck 才动。
    [(s) => s.includes("SET status = 'pending_approval', precheck_note = NULL") && s.includes('precheck_run_id = $1'), (s, p) => {
      const r = store.releases.find((x) => x.precheck_run_id === p[0] && x.status === 'pending_precheck');
      if (!r) return { rows: [] };
      r.status = 'pending_approval'; r.precheck_note = null;
      return { rows: [{ id: r.id, application_id: r.application_id, commit_sha: r.commit_sha, precheck_attempts: r.precheck_attempts }] };
    }],
    [(s) => s.includes("SET status = 'precheck_failed', precheck_note = $2") && s.includes('precheck_run_id = $1'), (s, p) => {
      const r = store.releases.find((x) => x.precheck_run_id === p[0] && x.status === 'pending_precheck');
      if (!r) return { rows: [] };
      r.status = 'precheck_failed'; r.precheck_note = p[1];
      return { rows: [{ id: r.id, application_id: r.application_id, commit_sha: r.commit_sha, precheck_attempts: r.precheck_attempts }] };
    }],
    [(s) => s.includes("SET status = 'precheck_failed'"), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      if (r.status !== p[2]) return { rows: [] }; // `AND status = $3` 状态守卫：行已被并发裁决挪走 ⇒ 0 行（影响行数 0 ⇒ 上层 409）
      r.status = 'precheck_failed'; r.precheck_note = p[1]; r.precheck_attempts += 1;
      return { rows: [releaseView(r)] };
    }],
    [(s) => s.includes("SET status = 'pending_approval'"), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      if (store.raceApprovedOnUpdate) { // REPRO-3b：重读之后、UPDATE 之前被并发批准 ⇒ 守卫落空
        store.raceApprovedOnUpdate = false;
        Object.assign(r, { status: 'approved', release_no: 1, decided_by: ADMIN });
      }
      if (r.status !== p[1]) return { rows: [] }; // `AND status = $2` 状态守卫
      r.status = 'pending_approval'; r.precheck_note = null; r.precheck_attempts += 1;
      return { rows: [releaseView(r)] };
    }],
    [(s) => s.includes("SET status = 'approved'"), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      const nextNo = Number(p[1]);
      if (store.failNoOnce) { store.failNoOnce = false; throw sqlErr('23505', store.failNoConstraint ?? 'application_releases_app_no_uq'); }
      if (store.releases.some((x) => x.id !== r.id && x.application_id === r.application_id && x.release_no === nextNo)) {
        throw sqlErr('23505', 'application_releases_app_no_uq');
      }
      r.status = 'approved'; r.release_no = nextNo; r.decided_by = p[2]; r.decided_at = p[3]; r.decision_note = p[4];
      return { rows: [releaseView(r)] };
    }],
    [(s) => s.includes("SET status = 'rejected'"), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      r.status = 'rejected'; r.decided_by = p[1]; r.decided_at = p[2]; r.decision_note = p[3];
      return { rows: [releaseView(r)] };
    }],
    // issue 关闭（预检通过后关全部 / 同 line_key 去重先关旧；5 参 = 带去重过滤）
    [(s) => s.startsWith('UPDATE application_issues'), (s, p) => {
      const [applicationId, closedBy, closedAt, closedNote] = p;
      const lineKey = p.length > 4 ? p[4] : null;
      for (const i of store.issues) {
        if (i.application_id === applicationId && i.source === 'precheck' && i.status === 'open'
            && (lineKey === null || i.line_key === lineKey)) {
          i.status = 'closed'; i.closed_by = closedBy ?? null; i.closed_at = closedAt; i.closed_note = closedNote;
        }
      }
      return { rows: [] };
    }],
    [(s) => s.startsWith('INSERT INTO application_issues'), (s, p) => {
      const [id, application_id, title, body_md, line_key, created_at] = p;
      // 机械预检是平台侧 ⇒ created_by NULL + kind system（PR #1388 评审第 4 条）
      store.issues.push({ id, application_id, source: 'precheck', title, body_md, status: 'open', severity: 'blocking', line_key, created_by: null, created_by_kind: 'system', created_at });
      return { rows: [] };
    }],
    [(s) => s.startsWith('INSERT INTO audit_log'), (s, p) => {
      if (store.failAudit) throw new Error('injected audit failure');
      store.audit.push({ actor_id: p[0], action: p[1], target: p[2], details: JSON.parse(p[3]) });
      return { rows: [] };
    }],
    [(s) => s.includes('FROM application_releases') && s.includes('WHERE application_id = $1 ORDER BY created_at DESC'), (s, p) => ({
      rows: store.releases.filter((r) => r.application_id === p[0]).map(releaseView),
    })],
    // 已批准发布公开读口（§4.3：status 字面量 + LIMIT；排在通用 `WHERE r.status = $1` 前）
    [(s) => s.includes("WHERE r.status = 'approved'"), (s, p) => {
      const [applicationId, limit] = p;
      const rows = store.releases
        .filter((r) => r.status === 'approved' && (applicationId == null || r.application_id === applicationId))
        .slice()
        .sort((x, y) => Number(y.decided_at ?? 0) - Number(x.decided_at ?? 0))
        .slice(0, Number(limit))
        .map((r) => {
          const a = store.apps.find((x) => x.id === r.application_id);
          return { ...releaseView(r), display_name: a?.display_name ?? null };
        });
      return { rows };
    }],
    [(s) => s.includes('WHERE r.status = $1'), (s, p) => ({
      rows: store.releases.filter((r) => r.status === p[0]).map((r) => {
        const a = store.apps.find((x) => x.id === r.application_id);
        return { ...releaseView(r), display_name: a?.display_name ?? null, owner_user_id: a?.owner_user_id ?? null };
      }),
    })],
  ];
  const run = (sql, params = []) => {
    const s = sql.replace(/\s+/g, ' ').trim();
    const h = handlers.find(([pred]) => pred(s));
    if (!h) throw new Error(`fake pool: unmatched SQL: ${s.slice(0, 120)}`);
    return Promise.resolve(h[1](s, params));
  };
  const client = { query: run, release() {} };
  return { pool: { query: run, connect: async () => client }, store };
}

function svc(over = {}) {
  const store = over.store ?? makeStore();
  const { pool } = makeFakePool(store);
  const calls = { pin: [] };
  const head = over.head ?? HEAD;
  const gitHost = {
    async readBranchHead(ctx) {
      calls.pin.push(ctx);
      if (typeof head === 'function') return head(ctx);
      if (head instanceof Error) throw head;
      return head;
    },
  };
  const service = createApplicationReleases({
    pool, gitHost,
    now: () => new Date(Date.parse('2026-01-01T00:00:00Z') + (calls.pin.length * 1000)),
    readSnapshot: (over.extra?.readSnapshot) ?? (async () => ('facts' in over ? over.facts : cleanFacts())),
    log: { log() {}, warn() {} },
    userSpaceRoot: '/fake-userspace', fs: makeStagingNoopFs(),
  });
  return { service, store, calls, pool };
}

async function rejects(promise) {
  try { await promise; } catch (e) { return e; }
  throw new Error('expected rejection but resolved');
}

// 帮助函数：走完「申请 + 内联预检 + 评审作业入队 + 评审通过回写」到 pending_approval（M2）。
// 评审通过不再发生在预检自己那一枪里，而是评审 run 终态 ⇒ 本 helper 代跑「评审通过」那一步。
async function toPendingApproval(svcObj, { actorId = OWNER, passed = true, note = null } = {}) {
  const out = await svcObj.service.requestRelease({ applicationId: APP_ID, actorId });
  if (out.precheck?.outcome !== 'queued') return out;
  await settlePrecheckRunOutcome(svcObj.pool, {
    runId: out.precheck.review_run_id, passed, note, reviewerUserId: svcObj.store.reviewerSeat?.reviewer_user_id ?? null,
    log: { log() {}, warn() {} },
    userSpaceRoot: '/fake-userspace', fs: makeStagingNoopFs(),
  });
  const reread = await svcObj.service.getRelease({ releaseId: out.release.id, actorId });
  return { ...out, release: reread.release };
}

// ---------------------------------------------------------------------------
// 纯判据
// ---------------------------------------------------------------------------

// copilot 独立验收 B2（纯判据）：发布窗口 TOCTOU 复核的五条 fail-closed 分支 + 干净未漂放行。
test('evaluatePublishWindowDrift：head_sha 漂/缺格/变脏/换分支/快照不可用都报漂移；干净且 head_sha==commit 才 null', () => {
  assert.equal(evaluatePublishWindowDrift(cleanFacts(), { sourceBranch: 'main', commitSha: HEAD }), null);
  const driftCases = [
    [cleanFacts({ root: { head_sha: HEAD2 } }), /已漂/],
    [cleanFacts({ root: { head_sha: undefined } }), /head_sha/],
    [cleanFacts({ root: { tracked_count: 1 } }), /不再干净/],
    [cleanFacts({ root: { untracked_count: 3 } }), /不再干净/],
    [cleanFacts({ root: { branch: 'dev' } }), /分支/],
    [cleanFacts({ top: { snapshot_available: false } }), /不可用/],
    [null, /不可用/],
  ];
  for (const [facts, re] of driftCases) {
    const msg = evaluatePublishWindowDrift(facts, { sourceBranch: 'main', commitSha: HEAD });
    assert.ok(typeof msg === 'string' && msg.length > 0, '漂移必须给人可读描述（进 precheck_note）');
    assert.match(msg, re);
  }
});

test('copilot B2：入队评审作业的 run_state 带 host_review_only:true（评审 run 只读隔离的开关）', async () => {
  const t = svc();
  t.store.docs = makeDocs(HEAD);
  const out = await t.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  assert.equal(out.precheck.outcome, 'queued');
  const run = t.store.runs.find((r) => r.id === out.precheck.review_run_id);
  assert.equal(run.run_state.host_review_only, true, '缺这键 ⇒ ticket.review_only 恒 null ⇒ worker 拿到全套工具（B1 回归）');
});

test('evaluatePreconditions：七条判据各钉字面 reason（含快照不可用与 partial 的 fail-closed）', () => {
  const ok = evaluatePreconditions(cleanFacts(), { sourceBranch: 'main' });
  assert.deepEqual(ok, { ok: true });
  const cases = [
    [null, 'snapshot_unavailable'],
    [{ snapshot_available: false }, 'snapshot_unavailable'],
    [cleanFacts({ top: { partial: true } }), 'scan_partial'],
    [cleanFacts({ top: { repos: [] } }), 'no_repo'],
    [cleanFacts({ root: { branch: 'dev' } }), 'wrong_branch'],
    [cleanFacts({ root: { tracked_count: 2 } }), 'uncommitted'],
    [cleanFacts({ root: { untracked_count: 1 } }), 'untracked'],
    [cleanFacts({ root: { push_state: 'unpushed_or_diverged' } }), 'not_pushed'],
    [cleanFacts({ root: { push_state: 'unknown' } }), 'not_pushed'],
  ];
  for (const [dto, reason] of cases) {
    const got = evaluatePreconditions(dto, { sourceBranch: 'main' });
    assert.equal(got.ok, false, reason);
    assert.equal(got.reason, reason);
    assert.ok(typeof got.note === 'string' && got.note.length > 0);
  }
});

test('checkDocsGate：四类齐全非空且 source_commit==commit_sha 才过；缺失/空/陈旧分别点名', () => {
  assert.deepEqual(checkDocsGate(makeDocs(HEAD), HEAD), { ok: true });
  const gone = checkDocsGate(makeDocs(HEAD).filter((d) => d.doc_type !== 'overview'), HEAD);
  assert.deepEqual(gone, { ok: false, missing: ['overview'], empty: [], stale: [] });
  const empty = checkDocsGate(makeDocs(HEAD).map((d) => (d.doc_type === 'design' ? { ...d, content_md: '   ' } : d)), HEAD);
  assert.deepEqual(empty, { ok: false, missing: [], empty: ['design'], stale: [] });
  const stale = checkDocsGate(makeDocs(HEAD).map((d) => (d.doc_type === 'operations' ? { ...d, source_commit: 'f'.repeat(40) } : d)), HEAD);
  assert.deepEqual(stale, { ok: false, missing: [], empty: [], stale: ['operations'] });
  // decisions/links 不在门禁内（§8.2.1 required docs 只有四类）
  assert.deepEqual(checkDocsGate([], HEAD), { ok: false, missing: ['overview', 'requirements', 'design', 'operations'], empty: [], stale: [] });
});

// ---------------------------------------------------------------------------
// 权限矩阵
// ---------------------------------------------------------------------------

test('requestRelease：仅 owner；kind/status 闸；应用不存在 404', async () => {
  const t1 = svc();
  let err = await rejects(t1.service.requestRelease({ applicationId: APP_ID, actorId: PEER }));
  assert.equal(err.code, 'release_not_owner'); assert.equal(err.httpStatus, 403);
  assert.equal(t1.store.releases.length, 0);

  const s2 = makeStore(); s2.apps[0].kind = 'idea';
  err = await rejects(svc({ store: s2 }).service.requestRelease({ applicationId: APP_ID, actorId: OWNER }));
  assert.equal(err.code, 'release_not_project'); assert.equal(err.httpStatus, 409);

  const s3 = makeStore(); s3.apps[0].status = 'archived';
  err = await rejects(svc({ store: s3 }).service.requestRelease({ applicationId: APP_ID, actorId: OWNER }));
  assert.equal(err.code, 'release_application_not_active'); assert.equal(err.httpStatus, 409);

  err = await rejects(t1.service.requestRelease({ applicationId: 'app_missing', actorId: OWNER }));
  assert.equal(err.code, 'release_application_not_found'); assert.equal(err.httpStatus, 404);
});

test('读侧可见性：owner/直属主管/admin 可见，同事 403；审批队列仅 admin', async () => {
  const s = svc();
  s.store.docs = makeDocs(HEAD);
  const { release } = await toPendingApproval(s);
  // 先推到 pending_approval 才能进队列；此处先手工推进（预检已在 toPendingApproval 中跑完）
  assert.equal(release.status, 'pending_approval');
  const listOwner = await s.service.listReleasesForApplication({ applicationId: APP_ID, actorId: OWNER });
  assert.equal(listOwner.items.length, 1);
  await s.service.listReleasesForApplication({ applicationId: APP_ID, actorId: SUP });
  await s.service.listReleasesForApplication({ applicationId: APP_ID, actorId: ADMIN });
  let err = await rejects(s.service.listReleasesForApplication({ applicationId: APP_ID, actorId: PEER }));
  assert.equal(err.code, 'release_forbidden'); assert.equal(err.httpStatus, 403);
  err = await rejects(s.service.getRelease({ releaseId: release.id, actorId: PEER }));
  assert.equal(err.code, 'release_forbidden');

  const q = await s.service.listPendingApprovals({ actorId: ADMIN });
  assert.deepEqual(q.items.map((i) => i.id), [release.id]);
  assert.equal(q.items[0].display_name, 'Widget');
  err = await rejects(s.service.listPendingApprovals({ actorId: SUP }));
  assert.equal(err.code, 'release_not_admin'); assert.equal(err.httpStatus, 403);
  err = await rejects(s.service.listPendingApprovals({ actorId: ADMIN, status: 'bogus' }));
  assert.equal(err.code, 'release_invalid_args');
});

// ---------------------------------------------------------------------------
// happy path + commit 钉死
// ---------------------------------------------------------------------------

test('happy path：钉死远端头落 pending_precheck→预检通过 pending_approval；release_no=NULL；审计两条有序', async () => {
  const s = svc();
  s.store.docs = makeDocs(HEAD);
  const out = await toPendingApproval(s);
  assert.equal(out.precheck.outcome, 'queued'); // M2：预检过了 ⇒ 排评审作业（不再直跳 pending_approval）
  assert.ok(out.precheck.review_run_id, '评审作业的 run id 必须随回体下发');
  assert.equal(s.store.releases[0].precheck_run_id, out.precheck.review_run_id); // 关联落库
  assert.equal(out.release.status, 'pending_approval'); // helper 已代跑「评审通过」那一腿
  assert.equal(out.release.commit_sha, HEAD);
  assert.equal(out.release.release_no, null);
  assert.equal(out.release.precheck_attempts, 1);
  assert.match(out.release.id, /^rel_[23456789abcdefghjkmnpqrstuvwxyz]{16}$/);
  assert.equal(s.store.releases.length, 1);
  // 钉死读的是远端 source_branch（缺省 main），带属主 fde_name；两次读 = 受理钉死 + 预检远端核对（§9.2 各一次）
  assert.deepEqual(s.calls.pin.map((c) => [c.application.repo_host, c.branch]),
    [['git.example', RELEASE_DEFAULT_BRANCH], ['git.example', RELEASE_DEFAULT_BRANCH]]);
  assert.equal(s.calls.pin[0].fdeName, 'alice');
  assert.deepEqual(s.store.audit.map((a) => a.action), ['user.release_requested', 'user.release_precheck_ran', 'user.release_precheck_ran']);
  assert.deepEqual(s.store.audit[0].details, {
    application_id: APP_ID, release_id: out.release.id, source_branch: 'main', commit_sha: HEAD, notes: null,
  });
  assert.equal(s.store.audit[1].details.outcome, 'queued'); // M2：预检那一枪的产出是「评审作业已入队」
  assert.equal(s.store.issues.length, 0);
});

test('commit 钉死 fail-closed：不可达/形状不合/绑定缺失 ⇒ 零残留（行/issue/审计都不留）', async () => {
  let err = await rejects(svc({ head: new Error('ECONNREFUSED') }).service.requestRelease({ applicationId: APP_ID, actorId: OWNER }));
  assert.equal(err.code, 'release_git_host_unreachable'); assert.equal(err.httpStatus, 502);

  const s2 = svc({ head: () => 'not-a-sha' });
  err = await rejects(s2.service.requestRelease({ applicationId: APP_ID, actorId: OWNER }));
  assert.equal(err.code, 'release_git_response_invalid'); assert.equal(err.httpStatus, 502);

  const s3 = makeStore(); s3.apps[0].repo_org = null;
  err = await rejects(svc({ store: s3 }).service.requestRelease({ applicationId: APP_ID, actorId: OWNER }));
  assert.equal(err.code, 'release_repo_unbound'); assert.equal(err.httpStatus, 409);
  for (const st of [s2.store, s3]) {
    assert.deepEqual(st.releases, []); assert.deepEqual(st.issues, []); assert.deepEqual(st.audit, []);
  }
});

// ---------------------------------------------------------------------------
// 预置条件失败分支（拒绝 + issue 照常落账）
// ---------------------------------------------------------------------------

test('预置条件失败：拒绝 409 + application_issues(source=precheck, blocking, line_key 点名) + 审计照常提交，不落 release 行', async () => {
  for (const [facts, reason] of [
    [cleanFacts({ root: { untracked_count: 3 } }), 'untracked'],
    [cleanFacts({ root: { tracked_count: 1 } }), 'uncommitted'],
    [cleanFacts({ root: { push_state: 'unpushed_or_diverged' } }), 'not_pushed'],
    [null, 'snapshot_unavailable'],
  ]) {
    const s = svc({ facts });
    const err = await rejects(s.service.requestRelease({ applicationId: APP_ID, actorId: OWNER }));
    assert.equal(err.code, 'release_precondition_failed', reason);
    assert.equal(err.httpStatus, 409);
    assert.equal(err.details.reason, reason);
    // 失败原因必须留下：issue + 审计随 COMMIT 提交（这是「照常落账」的真判据——回滚会清空）
    assert.equal(s.store.releases.length, 0, reason);
    assert.equal(s.store.issues.length, 1, reason);
    const issue = s.store.issues[0];
    assert.equal(issue.source, 'precheck'); assert.equal(issue.status, 'open');
    assert.equal(issue.created_by_kind, 'system'); assert.equal(issue.created_by, null); // 机械预检不是 agent（PR #1388 评审第 4 条）
    assert.equal(issue.severity, 'blocking'); assert.equal(issue.line_key, `precheck:${reason}`);
    assert.match(issue.id, /^ais_[23456789abcdefghjkmnpqrstuvwxyz]{16}$/);
    assert.deepEqual(s.store.audit.map((a) => a.action), ['user.release_precondition_failed']);
    assert.equal(s.store.audit[0].details.issue_id, issue.id);
    // 没跑钉死（预置条件先于远端读）
    assert.equal(s.calls.pin.length, 0);
  }
});

// ---------------------------------------------------------------------------
// 在飞唯一
// ---------------------------------------------------------------------------

test('在飞唯一：pending_precheck/pending_approval 占坑 409；precheck_failed 不挡新申请', async () => {
  const s = svc(); s.store.docs = makeDocs(HEAD); // 占坑的是 pending_approval（预检已过）
  await toPendingApproval(s); // → pending_approval 占坑
  const err = await rejects(s.service.requestRelease({ applicationId: APP_ID, actorId: OWNER }));
  assert.equal(err.code, 'release_inflight_exists'); assert.equal(err.httpStatus, 409);

  // 终态（rejected）不挡：把现有行落终态再申请 ⇒ 成功
  await s.service.decideRelease({ releaseId: s.store.releases[0].id, decision: 'rejected', actorId: ADMIN });
  s.store.docs = makeDocs(HEAD);
  const out = await s.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  assert.equal(out.release.status, 'pending_precheck'); // M2：预检过了也停在 pending_precheck（等评审）
  assert.equal(s.store.releases.length, 2);
});

test('在飞唯一兜底：预检看不见（并发窗口）⇒ INSERT 撞部分唯一索引 23505 翻明确错误码，整笔回滚', async () => {
  const store = makeStore({ hideInflight: true });
  store.releases = [{
    id: 'rel_seedseedseedse1', application_id: APP_ID, release_no: null, source_branch: 'main',
    commit_sha: HEAD, notes: null, status: 'pending_approval', precheck_run_id: null, precheck_attempts: 1,
    precheck_note: null, requested_by: OWNER, decided_by: null, decided_at: null, decision_note: null,
    created_at: new Date('2025-12-31T00:00:00Z'),
  }];
  const s = svc({ store });
  const err = await rejects(s.service.requestRelease({ applicationId: APP_ID, actorId: OWNER }));
  assert.equal(err.code, 'release_inflight_exists');
  assert.equal(err.httpStatus, 409);
  assert.equal(store.releases.length, 1); // 只有种子行（新行随 23505 回滚）
  assert.deepEqual(store.audit, []);
});

// ---------------------------------------------------------------------------
// 预检失败分支（含 docs 门禁开 issue、漂移、不可达留原因）
// ---------------------------------------------------------------------------

test('文档门禁失败 ⇒ precheck_failed + note + 开 issue（合流后可复用切片 5 的 checkDocsGate）', async () => {
  const s = svc();
  s.store.docs = makeDocs('f'.repeat(40)); // 四类都在但 source_commit 陈旧
  const out = await toPendingApproval(s);
  assert.equal(out.precheck.outcome, 'failed');
  assert.equal(out.release.status, 'precheck_failed');
  assert.match(out.release.precheck_note, /文档门禁未通过/);
  assert.match(out.release.precheck_note, /operations/); // 陈旧的四类都要点名
  assert.equal(s.store.issues.length, 1);
  assert.equal(s.store.issues[0].line_key, 'precheck:docs_gate');
  assert.equal(s.store.audit[1].details.outcome, 'failed');
  // 门禁没过就不许进审批队列（§9.2：precheck 与 docs gate 都过了才能批）
  const err = await rejects(s.service.decideRelease({ releaseId: out.release.id, decision: 'approved', actorId: ADMIN }));
  assert.equal(err.code, 'release_bad_status');
});

// copilot 独立验收 B2（TOCTOU 事实腿集成）+ PR #1421 B-1：复核腿不再吃灯投影（投影无 head_sha，生产缺省面恒拒）
// ——缺省直读 `git_light_snapshots` 原表 facts（`readLocalGitFacts`）。这两条用例改用**真实缺省数据面**
// （假库原表行）控制窗口里的变化，而不是往复核腿注入假对象（那正是 B-1 的假绿根源）。
test('copilot B2：预置条件后原表 facts 的 HEAD 已漂离钉死 commit ⇒ 发布窗口复核 fail-closed（不入队/不开 issue/审计留痕）', async () => {
  const t = svc();
  t.store.docs = makeDocs(HEAD);
  // 预置条件腿（注入的灯投影）仍干净；发布副本后的复核腿现查原表 ⇒ 窗口里 owner 的 run 把 HEAD 漂到了 HEAD2。
  t.store.gitSnapshot = { ...t.store.gitSnapshot, facts: rawGitFacts(HEAD2) };
  const out = await t.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  assert.equal(out.precheck.outcome, 'failed', '预置条件过了但发布窗口复核飘红 ⇒ 整次预检记 failed');
  assert.match(out.precheck.note, /TOCTOU 复核未通过/);
  assert.match(out.precheck.note, /已漂/);
  assert.equal(out.release.status, 'precheck_failed');
  assert.equal(t.store.queue.length, 0, '评审作业未入队（副本带新内容而任务带旧 SHA，不可信）');
  assert.equal(t.store.issues.length, 0, '窗口竞态不是 owner 的新处置动作 ⇒ 不开 issue（口径同发布失败腿）');
  const audit = t.store.audit.filter((a) => a.action === 'user.release_precheck_ran').at(-1);
  assert.equal(audit.details.outcome, 'toctou_recheck_failed');

  // 重跑自愈：原表事实回到钉死 HEAD ⇒ 同一单子重新预检能入队。
  t.store.releases[0].status = 'pending_precheck';
  t.store.gitSnapshot = { ...t.store.gitSnapshot, facts: rawGitFacts(HEAD) };
  const retry = await t.service.runPlatformPrecheck({ releaseId: out.release.id, actorId: OWNER });
  assert.equal(retry.outcome, 'queued', '事实恢复 ⇒ 重跑能入队（fail-closed 不是一棒子打死）');
});

test('copilot B2：发布窗口内工作区变脏（原表 facts tracked_count>0）⇒ 同一条复核腿 fail-closed', async () => {
  const t = svc();
  t.store.docs = makeDocs(HEAD);
  t.store.gitSnapshot = { ...t.store.gitSnapshot, facts: rawGitFacts(HEAD2, { tracked_count: 2 }) };
  const out = await t.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  assert.equal(out.precheck.outcome, 'failed');
  assert.match(out.precheck.note, /不再干净/);
  assert.equal(t.store.queue.length, 0);
});

// ── PR #1421 B-1（BLOCKER）回归：复核腿曾吃灯投影 DTO——`gitlight.js#projectRepo` 键集合固定**不含** head_sha
// ⇒ 生产缺省数据面（http.js 不注入 readSnapshot ⇒ readGitLightSnapshot）恒命中「没有 head_sha 格」⇒ 每次发布预检
// 被拒、评审作业永不入队。修法：复核腿缺省改吃 `application-transitions.js#readLocalGitFacts` 的原表形状。 ──
test('B-1 复现判据（评审实跑的那条）：同一份原表 facts（head_sha=HEAD2、干净、push synced）⇒ 预置条件腿过，但旧复核面（灯投影）恒报「没有 head_sha 格」；新缺省面（原表）过', () => {
  const facts = rawGitFacts(HEAD2);
  const clock = Date.parse('2026-01-01T00:00:00Z');
  const dto = projectGitLightFacts(facts, { cwd: `~/projects/${APP_ID}`, receivedAt: clock, now: () => clock + 1000 });
  assert.deepEqual(evaluatePreconditions(dto, { sourceBranch: 'main' }), { ok: true }, '预置条件腿吃灯投影没问题（它不需要 head_sha）');
  assert.equal(dto.repos[0].head_sha, undefined, '根因钉住：灯投影键集合里没有 head_sha 格，拿它复核就是恒拒');
  assert.match(evaluatePublishWindowDrift(dto, { sourceBranch: 'main', commitSha: HEAD2 }), /head_sha 格/);
  assert.equal(evaluatePublishWindowDrift(localFacts(HEAD2), { sourceBranch: 'main', commitSha: HEAD2 }), null, '新缺省面（原表 facts 形状）同一条事实过');
});

test('evaluatePublishWindowDrift（原表 facts 形状 = readLocalGitFacts 输出）：reason 非 ok/脏/缺 head_sha/head_sha 不一致都拒；ok+干净+等于钉死 commit 才 null', () => {
  assert.equal(evaluatePublishWindowDrift(localFacts(), { sourceBranch: 'main', commitSha: HEAD }), null);
  const cases = [
    [{ present: false, fresh: false, reason: 'no_snapshot' }, /不可确认（reason=no_snapshot）/],
    [{ present: true, fresh: false, reason: 'stale' }, /reason=stale/],
    [{ present: true, fresh: true, reason: 'no_repo' }, /reason=no_repo/],
    [{ present: true, fresh: true, reason: 'unchecked', check_state: 'unreadable' }, /reason=unchecked/],
    [localFacts(HEAD, { clean: false }), /不再干净/],
    [localFacts(HEAD, { head_sha: null }), /head_sha 格/],
    [localFacts(HEAD2), /已漂/],
  ];
  for (const [facts, re] of cases) {
    const msg = evaluatePublishWindowDrift(facts, { sourceBranch: 'main', commitSha: HEAD });
    assert.ok(typeof msg === 'string' && msg.length > 0, '漂移必须给人可读描述（进 precheck_note）');
    assert.match(msg, re);
  }
});

test('B-1 回归自查（真实缺省数据面，零读取器注入）：申请→预检→复核→入队走通；head_sha 不一致/过期/无快照全 fail-closed', async () => {
  const mkSvc = ({ pinnedHead = HEAD, rawHead = HEAD, receivedAgoMs = 1_000, snapshot = true, readSnapshot = null } = {}) => {
    const store = makeStore();
    store.docs = makeDocs(HEAD); // 钉死的是 HEAD（gitHost 恒回 HEAD）
    store.containerRow = { status: 'running', last_heartbeat: new Date() }; // readGitLightSnapshot 判存活走真实墙钟
    store.gitSnapshot = snapshot
      ? { fde_id: OWNER, cwd: `~/projects/${APP_ID}`, received_at: new Date(Date.now() - receivedAgoMs), facts: rawGitFacts(rawHead) }
      : null;
    const { pool, store: _s } = makeFakePool(store);
    const service = createApplicationReleases({
      pool,
      gitHost: { async readBranchHead() { return pinnedHead; } },
      log: { log() {}, warn() {} },
      userSpaceRoot: '/fake-userspace', fs: makeStagingNoopFs(),
      ...(readSnapshot ? { readSnapshot } : {}), // ⚠ 不传 ⇒ 预置条件腿也是真缺省 readGitLightSnapshot
    });
    return { service, store };
  };
  // ① 缺省面 happy path（B-1 前这里恒 precheck_failed「没有 head_sha 格」）
  const s1 = mkSvc();
  const out1 = await s1.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  assert.equal(out1.precheck.outcome, 'queued', '缺省数据面正常路径必须走通（别又造出一条恒拒）');
  assert.equal(out1.release.status, 'pending_precheck');
  assert.equal(s1.store.queue.length, 1, '评审作业真的入了队');
  // ② 原表 head_sha ≠ 钉死 commit ⇒ 复核 fail-closed（预置条件腿看不见 head_sha，不会提前拦）
  const s2 = mkSvc({ rawHead: HEAD2 });
  const out2 = await s2.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  assert.equal(out2.precheck.outcome, 'failed');
  assert.match(out2.precheck.note, /已漂/);
  assert.equal(s2.store.queue.length, 0);
  // ③④ 复核腿遇过期/无快照 ⇒ fail-closed（预置条件腿注入干净假件，把变量隔离到复核腿）
  const clean = async () => cleanFacts();
  const s3 = mkSvc({ receivedAgoMs: 10 * 60_000, readSnapshot: clean });
  const out3 = await s3.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  assert.equal(out3.precheck.outcome, 'failed');
  assert.match(out3.precheck.note, /reason=stale/);
  assert.equal(s3.store.queue.length, 0);
  const s4 = mkSvc({ snapshot: false, readSnapshot: clean });
  const out4 = await s4.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  assert.equal(out4.precheck.outcome, 'failed');
  assert.match(out4.precheck.note, /reason=no_snapshot/);
  assert.equal(s4.store.queue.length, 0);
});

test('重跑预检：远端头漂移 ⇒ precheck_failed 留原因；不可达 fail-closed 同样留原因；attempts 递增', async () => {
  const s = svc(); s.store.docs = makeDocs(HEAD);
  const { release } = await toPendingApproval(s);
  assert.equal(release.status, 'pending_approval');
  s.store.docs = []; // 钉死后的重跑不再依赖 docs 是否已更新（漂移/不可达先于 docs 判）
  // 钉死后远端又动了：手工退回 pending_precheck 再重跑（模拟「管理员重排队」）
  s.store.releases[0].status = 'pending_precheck';
  const head2 = HEAD2;
  s.service = createApplicationReleases({
    pool: s.pool, log: { log() {}, warn() {} },
    gitHost: { async readBranchHead() { return head2; } },
    readSnapshot: async () => cleanFacts(),
  });
  const rerun = await s.service.runPlatformPrecheck({ releaseId: release.id, actorId: ADMIN });
  assert.equal(rerun.outcome, 'failed');
  assert.match(rerun.release.precheck_note, /钉死的 commit 已不等于远端 main 头/);
  assert.equal(rerun.release.precheck_attempts, 2);
  assert.equal(rerun.release.status, 'precheck_failed');

  s.store.releases[0].status = 'pending_precheck';
  s.service = createApplicationReleases({
    pool: s.pool, log: { log() {}, warn() {} },
    gitHost: { async readBranchHead() { throw new Error('down'); } },
    readSnapshot: async () => cleanFacts(),
  });
  const rerun2 = await s.service.runPlatformPrecheck({ releaseId: release.id, actorId: OWNER });
  assert.equal(rerun2.outcome, 'failed');
  assert.match(rerun2.release.precheck_note, /Git host 核对失败（fail-closed，§9.2）/);
  assert.equal(rerun2.release.status, 'precheck_failed'); // 基础设施失败不绕过门禁（也不静默放行）

  // 无关人重跑 ⇒ 403
  s.service = createApplicationReleases({
    pool: s.pool, log: { log() {}, warn() {} },
    gitHost: { async readBranchHead() { return HEAD; } },
    readSnapshot: async () => cleanFacts(),
  });
  const err = await rejects(s.service.runPlatformPrecheck({ releaseId: release.id, actorId: PEER }));
  assert.equal(err.code, 'release_forbidden');
});

// ---------------------------------------------------------------------------
// 审批 + release_no
// ---------------------------------------------------------------------------

test('decideRelease：仅 admin；禁自批 403（申请人兼 admin 时也拦）；仅 pending_approval 可批 409', async () => {
  const store = makeStore();
  store.users.find((u) => u.id === OWNER).is_admin = true; // 申请人同时是 admin：自批闸必须在 admin 闸之后仍拦住
  const s = svc({ store }); s.store.docs = makeDocs(HEAD);
  const { release } = await toPendingApproval(s);
  let err = await rejects(s.service.decideRelease({ releaseId: release.id, decision: 'approved', actorId: PEER }));
  assert.equal(err.code, 'release_not_admin'); assert.equal(err.httpStatus, 403);
  err = await rejects(s.service.decideRelease({ releaseId: release.id, decision: 'approved', actorId: OWNER }));
  assert.equal(err.code, 'release_self_approval_forbidden'); assert.equal(err.httpStatus, 403);
  err = await rejects(s.service.decideRelease({ releaseId: release.id, decision: 'maybe', actorId: ADMIN }));
  assert.equal(err.code, 'release_invalid_args');
  // 落一次 rejected ⇒ 再批 409
  const rej = await s.service.decideRelease({ releaseId: release.id, decision: 'rejected', actorId: ADMIN, note: 'docs 太薄' });
  assert.equal(rej.status, 'rejected');
  assert.equal(rej.release_no, null); // 被拒不耗号
  assert.equal(rej.decision_note, 'docs 太薄');
  err = await rejects(s.service.decideRelease({ releaseId: release.id, decision: 'approved', actorId: ADMIN }));
  assert.equal(err.code, 'release_bad_status'); assert.equal(err.httpStatus, 409);
});

test('release_no：批准时 COALESCE(MAX,0)+1 单调递增；被拒不耗号；(app,release_no) 23505 冲突重试成功', async () => {
  const s = svc(); s.store.docs = makeDocs(HEAD);
  const pinned = () => { s.store.docs = makeDocs(HEAD); }; // 每次新申请都沿用同一钉死 commit（假远端头不动）
  const r1 = (await toPendingApproval(s)).release;
  const a1 = await s.service.decideRelease({ releaseId: r1.id, decision: 'approved', actorId: ADMIN });
  assert.equal(a1.release_no, 1);
  assert.equal(a1.status, 'approved');
  assert.ok(a1.decided_at); assert.equal(a1.decided_by, ADMIN);

  // 被拒一条（不占号）
  pinned();
  const r2 = (await toPendingApproval(s)).release;
  await s.service.decideRelease({ releaseId: r2.id, decision: 'rejected', actorId: ADMIN });
  pinned();
  const r3 = (await toPendingApproval(s)).release;
  const a3 = await s.service.decideRelease({ releaseId: r3.id, decision: 'approved', actorId: ADMIN });
  assert.equal(a3.release_no, 2); // rejected 没有把 2 让出去 ⇒ MAX+1=2
  assert.deepEqual(s.store.audit.filter((x) => x.action.startsWith('admin.release')).map((x) => [x.action, x.details.release_no]),
    [['admin.release_approved', 1], ['admin.release_rejected', null], ['admin.release_approved', 2]]);

  // 23505 重试：第一次 UPDATE approved 撞号（并发窗口），重读 MAX 后成功
  pinned();
  const r4 = (await toPendingApproval(s)).release;
  s.store.failNoOnce = true;
  const a4 = await s.service.decideRelease({ releaseId: r4.id, decision: 'approved', actorId: ADMIN });
  assert.equal(a4.release_no, 3);
});

// ---------------------------------------------------------------------------
// createGitHostReader（两种 mode + fail-closed 面）
// ---------------------------------------------------------------------------

// per_fde_pat 的凭据路径现在走 git-credential#getPlatformCredentialPath 的**真路**（内含 realpath
// 逃逸检查）⇒ harness 必须给真目录：在 tmp 里造出 <root>/alice/platform/git/ 树；读注入仍在
// readFileImpl 层面（只验路径与内容），路径字面值由 getPlatformCredentialPath 亲算钉死（N3）。
const CRED_ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rel-cred-')));
fs.mkdirSync(path.join(CRED_ROOT, 'alice', 'platform', 'git'), { recursive: true });
const CRED_PATH = path.join(CRED_ROOT, 'alice', 'platform', 'git', 'credentials');

function readerHarness({ hostRow, credentialFile = '', fetchImpl }) {
  const pool = { async query() { return { rows: [hostRow] }; } };
  return createGitHostReader({
    pool, config: { userSpaceRoot: CRED_ROOT }, fetchImpl,
    readFileImpl: (p) => { if (p !== CRED_PATH) throw new Error(`unexpected path: ${p}`); if (credentialFile === null) throw new Error('ENOENT'); return credentialFile; },
    log: { log() {}, warn() {} },
  });
}
const okFetch = (payload) => async (url, opts) => ({
  ok: true, status: 200, url, opts, async text() { return JSON.stringify(payload); },
});

test('createGitHostReader：minted（admin_key，gitea/gitlab 的读路径与头逐字钉）', async () => {
  const seen = [];
  const fetchImpl = async (url, opts) => { seen.push([url, opts.headers]); return { ok: true, status: 200, async text() { return JSON.stringify({ commit: { sha: HEAD } }); } }; };
  const r1 = readerHarness({ hostRow: { base_url: 'https://git.example/', provider: 'gitea', admin_key: 'AK', mode: 'minted' }, fetchImpl });
  const sha = await r1.readBranchHead({ application: { repo_host: 'git.example', repo_org: 'acme', repo_name: 'widget' }, branch: 'release/v2', fdeName: 'alice' });
  assert.equal(sha, HEAD);
  assert.deepEqual(seen[0], ['https://git.example/api/v1/repos/acme/widget/branches/release%2Fv2', { accept: 'application/json', authorization: 'token AK' }]);

  const fetchGitlab = async (url, opts) => { seen.push([url, opts.headers]); return { ok: true, status: 200, async text() { return JSON.stringify({ commit: { id: HEAD } }); } }; };
  const r2 = readerHarness({ hostRow: { base_url: 'https://gl.example', provider: 'gitlab', admin_key: 'GK', mode: 'minted' }, fetchImpl: fetchGitlab });
  await r2.readBranchHead({ application: { repo_host: 'gl.example', repo_org: 'grp/sub', repo_name: 'w' }, branch: 'main', fdeName: null });
  assert.deepEqual(seen[1], ['https://gl.example/api/v4/projects/grp%2Fsub%2Fw/repository/branches/main', { accept: 'application/json', 'private-token': 'GK' }]);
});

test('createGitHostReader：per_fde_pat 用属主凭据文件里的 PAT（不碰 admin key；github 走 api.github.com）', async () => {
  const seen = [];
  const fetchImpl = async (url, opts) => { seen.push([url, opts.headers]); return { ok: true, status: 200, async text() { return JSON.stringify({ commit: { sha: HEAD } }); } }; };
  const r = readerHarness({
    hostRow: { base_url: 'https://git.example', provider: 'gitea', admin_key: null, mode: 'per_fde_pat' },
    credentialFile: 'https://alice:tok%20en@git.example\nhttps://carol:other@elsewhere.test\n',
    fetchImpl,
  });
  assert.equal(await r.readBranchHead({ application: { repo_host: 'git.example', repo_org: 'o', repo_name: 'n' }, branch: 'main', fdeName: 'alice' }), HEAD);
  assert.equal(seen[0][1].authorization, 'token tok en'); // PAT 逐字（percent 解码后）
  const rg = readerHarness({
    hostRow: { base_url: 'https://github.com', provider: 'github', admin_key: null, mode: 'per_fde_pat' },
    credentialFile: 'https://alice:ghp@git.example\nhttps://alice:ghp@github.com\n',
    fetchImpl: async (url, opts) => { seen.push([url, opts.headers]); return { ok: true, status: 200, async text() { return JSON.stringify({ sha: HEAD }); } }; },
  });
  await rg.readBranchHead({ application: { repo_host: 'github.com', repo_org: 'o', repo_name: 'n' }, branch: 'main', fdeName: 'alice' });
  assert.equal(seen[1][0], 'https://api.github.com/repos/o/n/branches/main');
});

test('createGitHostReader：全链 fail-closed（host 未注册 / PAT 缺失 / minted 无 key / 非 2xx / 形状不合 / 网络炸）', async () => {
  const app = { repo_host: 'git.example', repo_org: 'o', repo_name: 'n' };
  let err = await rejects(readerHarness({ hostRow: { base_url: 'https://other.test', provider: 'gitea', admin_key: 'A', mode: 'minted' }, fetchImpl: okFetch({}) })
    .readBranchHead({ application: app, branch: 'main', fdeName: 'alice' }));
  assert.equal(err.code, 'release_repo_host_unregistered');

  err = await rejects(readerHarness({ hostRow: { base_url: 'https://git.example', provider: 'gitea', admin_key: null, mode: 'per_fde_pat' }, credentialFile: null, fetchImpl: okFetch({}) })
    .readBranchHead({ application: app, branch: 'main', fdeName: 'alice' }));
  assert.equal(err.code, 'release_owner_pat_missing');

  err = await rejects(readerHarness({ hostRow: { base_url: 'https://git.example', provider: 'gitea', admin_key: '', mode: 'minted' }, fetchImpl: okFetch({}) })
    .readBranchHead({ application: app, branch: 'main', fdeName: 'alice' }));
  assert.equal(err.code, 'release_admin_key_missing');

  err = await rejects(readerHarness({ hostRow: { base_url: 'https://git.example', provider: 'gitea', admin_key: 'A', mode: 'minted' }, fetchImpl: async () => ({ ok: false, status: 503, async text() { return 'boom'; } }) })
    .readBranchHead({ application: app, branch: 'main', fdeName: 'alice' }));
  assert.equal(err.code, 'release_git_request_failed');

  err = await rejects(readerHarness({ hostRow: { base_url: 'https://git.example', provider: 'gitea', admin_key: 'A', mode: 'minted' }, fetchImpl: okFetch({ commit: {} }) })
    .readBranchHead({ application: app, branch: 'main', fdeName: 'alice' }));
  assert.equal(err.code, 'release_git_response_invalid');

  err = await rejects(readerHarness({ hostRow: { base_url: 'https://git.example', provider: 'gitea', admin_key: 'A', mode: 'minted' }, fetchImpl: async () => { throw new Error('socket hang up'); } })
    .readBranchHead({ application: app, branch: 'main', fdeName: 'alice' }));
  assert.equal(err.code, 'release_git_host_unreachable');

  // 上游错误文本不外泄（可能带凭据）
  assert.ok(!String(err.message).includes('socket hang up'));
});

// ---------------------------------------------------------------------------
// PR #1388 评审回归：重跑状态集（REPRO-1/REPRO-2）
// ---------------------------------------------------------------------------

test('REPRO-1：precheck_failed 不是 409 死路——owner 修好后重跑得通（重跑集 = pending_precheck/precheck_failed）', async () => {
  assert.deepEqual(RELEASE_PRECHECK_RERUN, ['pending_precheck', 'precheck_failed']);
  const s = svc();
  s.store.docs = makeDocs('f'.repeat(40)); // 陈旧文档 ⇒ 内联预检失败
  const { release } = await toPendingApproval(s);
  assert.equal(release.status, 'precheck_failed');
  s.store.docs = makeDocs(HEAD); // owner 更新文档后重跑（旧代码这里永远 409）
  const out = await s.service.runPlatformPrecheck({ releaseId: release.id, actorId: OWNER });
  assert.equal(out.outcome, 'queued'); // M2：跑通了 = 评审作业已入队（评审通过才进 pending_approval）
  assert.equal(out.release.status, 'pending_precheck');
  assert.equal(out.release.precheck_attempts, 2);
  assert.equal(s.store.releases[0].status, 'pending_precheck');
  assert.equal(s.store.queue.length, 1); // 既有 run_queue 里多了一条 pending 作业
});

test('REPRO-2：owner 重跑不再把 pending_approval 打回（409）；admin 可复检（§9.2 重排队，记审计）', async () => {
  const s = svc(); s.store.docs = makeDocs(HEAD);
  const { release } = await toPendingApproval(s);
  const err = await rejects(s.service.runPlatformPrecheck({ releaseId: release.id, actorId: OWNER }));
  assert.equal(err.code, 'release_bad_status'); assert.equal(err.httpStatus, 409);
  assert.equal(s.store.releases[0].status, 'pending_approval'); // 单子原地不动，没被打回
  const out = await s.service.runPlatformPrecheck({ releaseId: release.id, actorId: ADMIN }); // admin 复检（重新排队）
  assert.equal(out.outcome, 'queued');
  assert.equal(out.release.status, 'pending_precheck'); // 复检 ⇒ 单子回到 pending_precheck 等新一轮评审（§9.2 重排队）
  assert.equal(out.release.precheck_attempts, 2); // 受理 1 + admin 复检 1（终态回写不动 attempts）
  assert.deepEqual(s.store.audit.map((a) => a.action), ['user.release_requested', 'user.release_precheck_ran', 'user.release_precheck_ran', 'user.release_precheck_ran']);
  assert.equal(s.store.audit[3].actor_id, ADMIN);
});

// ---------------------------------------------------------------------------
// PR #1388 评审回归：TOCTOU（REPRO-3：拿锁后重读 + UPDATE 状态守卫）
// ---------------------------------------------------------------------------

test('REPRO-3：预检探针与锁后重读之间被并发批准 ⇒ 重读看到 approved ⇒ 409，批准事实（含 release_no）不被覆盖', async () => {
  const s = svc(); s.store.docs = makeDocs(HEAD);
  const { release } = await toPendingApproval(s);
  s.store.raceApprovedOnReread = true; // admin 复检：探针看到 pending_approval，但重读时并发裁决已落账（release_no=1 已耗）
  const err = await rejects(s.service.runPlatformPrecheck({ releaseId: release.id, actorId: ADMIN }));
  assert.equal(err.code, 'release_bad_status'); assert.equal(err.httpStatus, 409);
  const row = s.store.releases[0];
  assert.equal(row.status, 'approved'); // 旧代码在这里会把 approved 覆盖回 pending_approval（「在飞但已耗号」脏行）
  assert.equal(row.release_no, 1);
  assert.equal(row.precheck_attempts, 1); // 本次预检什么都没写
});

test('REPRO-3b：重读之后、UPDATE 之前被批准 ⇒ 状态守卫 0 行 ⇒ 409；不留下「pending_approval 且已耗号」脏行', async () => {
  const s = svc(); s.store.docs = makeDocs(HEAD);
  const { release } = await toPendingApproval(s);
  s.store.releases[0].status = 'pending_precheck'; // 手工退回，让 owner 进入重跑腿
  s.store.raceApprovedOnUpdate = true;
  const err = await rejects(s.service.runPlatformPrecheck({ releaseId: release.id, actorId: OWNER }));
  assert.equal(err.code, 'release_bad_status'); assert.equal(err.httpStatus, 409);
  const row = s.store.releases[0]; // 守卫落空 ⇒ 整笔回滚，绝不出现「在飞但已耗号」的组合
  assert.ok(!(row.status === 'pending_approval' && row.release_no != null), `脏行：${row.status}/${row.release_no}`);
  assert.deepEqual(s.store.audit.map((a) => a.action), ['user.release_requested', 'user.release_precheck_ran', 'user.release_precheck_ran']); // 本次预检审计随事务回滚
});

// ---------------------------------------------------------------------------
// PR #1388 评审回归：issue 语义（system 开单 / 同检查项不堆 open / 通过即关）
// ---------------------------------------------------------------------------

test('issue 语义：机械预检开 system 单（created_by=NULL）；同 line_key 重复失败不堆 open；预检通过关闭全部 open precheck 单', async () => {
  const s = svc();
  s.store.docs = makeDocs('f'.repeat(40));
  const { release } = await toPendingApproval(s); // 第一次失败：docs 门禁
  assert.equal(s.store.issues.length, 1);
  assert.equal(s.store.issues[0].created_by_kind, 'system'); // 机械预检 ≠ agent；人类 actor 不进 created_by
  assert.equal(s.store.issues[0].created_by, null);
  await s.service.runPlatformPrecheck({ releaseId: release.id, actorId: OWNER }); // 同样原因再失败
  const first = s.store.issues[0];
  assert.equal(first.status, 'closed'); // 同检查项旧单被带 note 关闭，不堆 open
  assert.match(first.closed_note, /取代/);
  assert.equal(first.closed_by, OWNER);
  assert.equal(s.store.issues.filter((i) => i.status === 'open' && i.line_key === 'precheck:docs_gate').length, 1);
  s.store.docs = makeDocs(HEAD); // 修好后重跑通过 ⇒ open 单全关（带 note）
  const passed = await s.service.runPlatformPrecheck({ releaseId: release.id, actorId: OWNER });
  assert.equal(passed.outcome, 'queued');
  assert.equal(s.store.issues.filter((i) => i.status === 'open').length, 0);
  const latest = s.store.issues[1];
  assert.equal(latest.status, 'closed');
  assert.match(latest.closed_note, /预检已通过/);
  assert.equal(latest.closed_by, OWNER);
});

// ---------------------------------------------------------------------------
// PR #1388 评审回归：23505 按约束名翻码 / 重试
// ---------------------------------------------------------------------------

test('23505 按约束名：异约束不翻 release_inflight_exists（原样 500），发号重试也只认 app_no_uq', async () => {
  // ① requestRelease 撞异约束 23505 ⇒ 不伪装成在飞 409
  const s1 = svc({ store: makeStore({ failOtherUq: true }) }); s1.store.docs = makeDocs(HEAD);
  const err1 = await rejects(s1.service.requestRelease({ applicationId: APP_ID, actorId: OWNER }));
  assert.equal(err1.code, '23505');
  assert.equal(err1.constraint, 'application_docs_app_type_uq');
  assert.equal(err1.httpStatus, undefined); // 裸库错⇒边界 500，不是业务 409
  assert.equal(s1.store.releases.length, 0); // 事务已回滚

  // ② decideRelease：异约束 23505 不触发发号重试（不拖成多次往返，也不当「发号冲突」）
  const s2 = svc(); s2.store.docs = makeDocs(HEAD);
  const r = (await toPendingApproval(s2)).release;
  s2.store.failNoOnce = true; s2.store.failNoConstraint = 'application_public_idx';
  const err2 = await rejects(s2.service.decideRelease({ releaseId: r.id, decision: 'approved', actorId: ADMIN }));
  assert.equal(err2.code, '23505');
  assert.equal(err2.constraint, 'application_public_idx');
  assert.equal(s2.store.releases[0].status, 'pending_approval'); // 裁决回滚，行未动
});

// ---------------------------------------------------------------------------
// PR #1388 评审回归：已批准发布公开读口（§4.3）
// ---------------------------------------------------------------------------

test('listApprovedReleases：任何登录用户可读 approved 行（§4.3）；pending/rejected 不外泄；可选按应用过滤', async () => {
  const s = svc(); s.store.docs = makeDocs(HEAD);
  const r1 = (await toPendingApproval(s)).release;
  const approved = await s.service.decideRelease({ releaseId: r1.id, decision: 'approved', actorId: ADMIN });
  const r2 = (await toPendingApproval(s)).release; // 同 HEAD 钉死，预检仍过
  await s.service.decideRelease({ releaseId: r2.id, decision: 'rejected', actorId: ADMIN });
  const out = await s.service.listApprovedReleases({ actorId: PEER }); // 同事（读侧本来 403 的人）也能读
  assert.deepEqual(out.items.map((i) => i.id), [approved.id]);
  assert.equal(out.items[0].display_name, 'Widget');
  assert.equal(out.items[0].release_no, 1);
  assert.equal(out.items[0].status, 'approved');
  assert.deepEqual((await s.service.listApprovedReleases({ actorId: PEER, applicationId: 'app_missing' })).items, []);
  let err = await rejects(s.service.listApprovedReleases({}));
  assert.equal(err.code, 'release_invalid_args');
  err = await rejects(s.service.listApprovedReleases({ actorId: PEER, limit: '0' }));
  assert.equal(err.code, 'release_invalid_args');
  err = await rejects(s.service.listApprovedReleases({ actorId: PEER, applicationId: 42 }));
  assert.equal(err.code, 'release_invalid_args');
});

// ---------------------------------------------------------------------------
// PR #1388 评审回归：Gitea 实形（commit.id）与 readOwnerPat 路径复用（N3）
// ---------------------------------------------------------------------------

test('createGitHostReader：Gitea/Forgejo 实形 PayloadCommit 给的是 commit.id（只读 commit.sha 永远 502 是旧 bug）', async () => {
  const app = { repo_host: 'git.example', repo_org: 'acme', repo_name: 'widget' };
  const hostRow = { base_url: 'https://git.example', provider: 'gitea', admin_key: 'AK', mode: 'minted' };
  // Gitea API 实形：branches 返回 { name, commit: { id, message, ... } }（无 sha 字段）
  const gitea = readerHarness({ hostRow, fetchImpl: okFetch({ name: 'main', commit: { id: HEAD, message: 'x' } }) });
  assert.equal(await gitea.readBranchHead({ application: app, branch: 'main', fdeName: 'alice' }), HEAD);
  // 自造的 commit.sha 形状仍兼容（前向优先读 sha）
  const legacy = readerHarness({ hostRow, fetchImpl: okFetch({ commit: { sha: HEAD2 } }) });
  assert.equal(await legacy.readBranchHead({ application: app, branch: 'main', fdeName: 'alice' }), HEAD2);
  // 两者都没有 ⇒ 仍是形状不合 502（校验门不松）
  const err = await rejects(readerHarness({ hostRow, fetchImpl: okFetch({ commit: { message: 'x' } }) })
    .readBranchHead({ application: app, branch: 'main', fdeName: 'alice' }));
  assert.equal(err.code, 'release_git_response_invalid');
});

test('readOwnerPat 的路径字面复用 git-credential#getPlatformCredentialPath（N3：不自己拼路径）', async () => {
  const seenPaths = [];
  const pool = { async query() { return { rows: [{ base_url: 'https://git.example', provider: 'gitea', admin_key: null, mode: 'per_fde_pat' }] }; } };
  const reader = createGitHostReader({
    pool, config: { userSpaceRoot: CRED_ROOT },
    fetchImpl: okFetch({ commit: { id: HEAD } }),
    readFileImpl: (p) => { seenPaths.push(p); return 'https://alice:tok@git.example\n'; },
    log: { log() {}, warn() {} },
  });
  assert.equal(await reader.readBranchHead({ application: { repo_host: 'git.example', repo_org: 'o', repo_name: 'n' }, branch: 'main', fdeName: 'alice' }), HEAD);
  assert.deepEqual(seenPaths, [getPlatformCredentialPath({ userSpaceRoot: CRED_ROOT }, 'alice').target]);
});

test('工厂入参 fail-fast：缺 pool / 缺 gitHost.readBranchHead 当场抛', () => {
  assert.throws(() => createApplicationReleases({}), /pool/);
  assert.throws(() => createApplicationReleases({ pool: { query() {} } }), /readBranchHead/);
});
