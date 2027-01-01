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
//   ⑦ 在飞唯一预检 409 + 部分唯一索引 23505 兜底翻明确错误码；
//   ⑧ 审计动作与顺序（requested → precheck_ran；approved/rejected；precondition_failed）；
//   ⑨ createGitHostReader 两种 mode（minted admin_key / per_fde_pat 属主凭据文件）+ 全部 fail-closed 分支。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createApplicationReleases, createGitHostReader,
  evaluatePreconditions, checkDocsGate, RELEASE_DEFAULT_BRANCH,
} from '../src/application-releases.js';

const OWNER = 'u-owner';
const ADMIN = 'u-admin';
const SUP = 'u-sup';
const PEER = 'u-peer';
const APP_ID = 'app_aaaaaaaaaaaaaaaa';
const HEAD = 'a'.repeat(39) + '1';
const HEAD2 = 'b'.repeat(39) + '2';

function sqlErr(code, msg) { const e = new Error(msg); e.code = code; return e; }

function cleanFacts(overrides = {}) {
  return {
    snapshot_available: true, partial: false,
    repos: [{ rel: '', branch: 'main', tracked_count: 0, untracked_count: 0, push_state: 'synced', ...overrides.root }],
    ...overrides.top,
  };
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
    hideInflight: false,  // 模拟「预检看不见、INSERT 撞 23505」的并发窗口
    failNoOnce: false,    // 模拟 approved UPDATE 第一次撞 (app, release_no) 23505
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
      if (s === 'BEGIN') store.__snap = JSON.parse(JSON.stringify({ apps: store.apps, releases: store.releases, docs: store.docs, issues: store.issues, audit: store.audit }));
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
    // 预检的 JOIN（特征：select 列里带 a.repo_host）
    [(s) => s.includes('FROM application_releases r JOIN applications a ON a.id = r.application_id') && s.includes('a.repo_host'), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      if (!r) return { rows: [] };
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
    [(s) => s.includes("SET status = 'precheck_failed'"), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      r.status = 'precheck_failed'; r.precheck_note = p[1]; r.precheck_attempts += 1;
      return { rows: [releaseView(r)] };
    }],
    [(s) => s.includes("SET status = 'pending_approval'"), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      r.status = 'pending_approval'; r.precheck_note = null; r.precheck_attempts += 1;
      return { rows: [releaseView(r)] };
    }],
    [(s) => s.includes("SET status = 'approved'"), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      const nextNo = Number(p[1]);
      if (store.failNoOnce) { store.failNoOnce = false; throw sqlErr('23505', 'application_releases_app_no_uq'); }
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
    [(s) => s.startsWith('INSERT INTO application_issues'), (s, p) => {
      const [id, application_id, title, body_md, line_key, created_by, created_at] = p;
      store.issues.push({ id, application_id, source: 'precheck', title, body_md, status: 'open', severity: 'blocking', line_key, created_by, created_by_kind: 'agent', created_at });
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
  });
  return { service, store, calls, pool };
}

async function rejects(promise) {
  try { await promise; } catch (e) { return e; }
  throw new Error('expected rejection but resolved');
}

// 帮助函数：走完「申请 + 内联预检」到 pending_approval。
async function toPendingApproval(svcObj, { actorId = OWNER, releaseId } = {}) {
  const out = await svcObj.service.requestRelease({ applicationId: APP_ID, actorId, releaseId });
  return out;
}

// ---------------------------------------------------------------------------
// 纯判据
// ---------------------------------------------------------------------------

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
  assert.equal(out.precheck.outcome, 'passed');
  assert.equal(out.release.status, 'pending_approval');
  assert.equal(out.release.commit_sha, HEAD);
  assert.equal(out.release.release_no, null);
  assert.equal(out.release.precheck_attempts, 1);
  assert.match(out.release.id, /^rel_[23456789abcdefghjkmnpqrstuvwxyz]{16}$/);
  assert.equal(s.store.releases.length, 1);
  // 钉死读的是远端 source_branch（缺省 main），带属主 fde_name；两次读 = 受理钉死 + 预检远端核对（§9.2 各一次）
  assert.deepEqual(s.calls.pin.map((c) => [c.application.repo_host, c.branch]),
    [['git.example', RELEASE_DEFAULT_BRANCH], ['git.example', RELEASE_DEFAULT_BRANCH]]);
  assert.equal(s.calls.pin[0].fdeName, 'alice');
  assert.deepEqual(s.store.audit.map((a) => a.action), ['user.release_requested', 'user.release_precheck_ran']);
  assert.deepEqual(s.store.audit[0].details, {
    application_id: APP_ID, release_id: out.release.id, source_branch: 'main', commit_sha: HEAD, notes: null,
  });
  assert.equal(s.store.audit[1].details.outcome, 'passed');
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
  assert.equal(out.release.status, 'pending_approval');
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
  const r2 = (await s.service.requestRelease({ applicationId: APP_ID, actorId: OWNER })).release;
  await s.service.decideRelease({ releaseId: r2.id, decision: 'rejected', actorId: ADMIN });
  pinned();
  const r3 = (await s.service.requestRelease({ applicationId: APP_ID, actorId: OWNER })).release;
  const a3 = await s.service.decideRelease({ releaseId: r3.id, decision: 'approved', actorId: ADMIN });
  assert.equal(a3.release_no, 2); // rejected 没有把 2 让出去 ⇒ MAX+1=2
  assert.deepEqual(s.store.audit.filter((x) => x.action.startsWith('admin.release')).map((x) => [x.action, x.details.release_no]),
    [['admin.release_approved', 1], ['admin.release_rejected', null], ['admin.release_approved', 2]]);

  // 23505 重试：第一次 UPDATE approved 撞号（并发窗口），重读 MAX 后成功
  pinned();
  const r4 = (await s.service.requestRelease({ applicationId: APP_ID, actorId: OWNER })).release;
  s.store.failNoOnce = true;
  const a4 = await s.service.decideRelease({ releaseId: r4.id, decision: 'approved', actorId: ADMIN });
  assert.equal(a4.release_no, 3);
});

// ---------------------------------------------------------------------------
// createGitHostReader（两种 mode + fail-closed 面）
// ---------------------------------------------------------------------------

function readerHarness({ hostRow, credentialFile = '', fetchImpl }) {
  const pool = { async query() { return { rows: [hostRow] }; } };
  return createGitHostReader({
    pool, config: { userSpaceRoot: '/userspace' }, fetchImpl,
    readFileImpl: (p) => { if (p !== '/userspace/alice/platform/git/credentials') throw new Error('unexpected path'); if (credentialFile === null) throw new Error('ENOENT'); return credentialFile; },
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

test('工厂入参 fail-fast：缺 pool / 缺 gitHost.readBranchHead 当场抛', () => {
  assert.throws(() => createApplicationReleases({}), /pool/);
  assert.throws(() => createApplicationReleases({ pool: { query() {} } }), /readBranchHead/);
});
