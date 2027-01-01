// 单测：应用 kind 跃迁 + 审批 + 文档门禁 + 应用文档写侧（#1244 切片 5，portal/src/application-transitions.js）。
// 纪律（AGENTS §4）：注入假 pool / 假 fs / 固定时间源，**零真库零真盘**；期望全部钉字面量。
// 权限矩阵、自批禁止、确定性检查各失败分支、23505 翻码、门禁缺/空/stale 各一例 + issue 开/关、
// 乐观并发冲突（提案修订必须先 COMMIT 再抛）、修订追加、审计落账——逐条钉死。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TransitionError,
  TRANSITION_KINDS,
  DOC_TYPES,
  GATED_DOC_TYPES,
  DOC_CONTENT_MAX,
  DOCS_GATE_LINE_PREFIX,
  requestTransition,
  decideTransition,
  checkDocsGate,
  upsertApplicationDoc,
  listApplicationDocs,
  getApplicationDoc,
  listTransitions,
  listApplicationIssues,
  listApprovalQueue,
  readLocalGitFacts,
  applicationCwd,
} from '../src/application-transitions.js';
import { newId, ID_BODY_PATTERN_SOURCE } from '../src/id.js';

// ── 假件（口径同 applications.test.js：SQL 片段 → 处理器，插入序首命中）─────────

function makePool(handlers = {}) {
  const calls = [];
  const run = (sql, params) => {
    calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
    for (const [key, fn] of Object.entries(handlers)) {
      if (sql.includes(key)) {
        if (typeof fn === 'function') return fn(params, calls);
        if (Array.isArray(fn)) return { rows: fn, rowCount: fn.length };
        return fn;
      }
    }
    return { rows: [], rowCount: 1 }; // 写腿默认成功
  };
  return {
    calls,
    query: async (sql, params) => run(sql, params),
    connect: async () => ({
      query: async (sql, params) => run(sql, params),
      release() {},
    }),
  };
}

/** 假 fs：只实现 lstatSync（本模块对文件系统只有这一个动作）。 */
function makeFs({ dirs = [] } = {}) {
  const present = new Set(dirs);
  const ops = [];
  return {
    ops,
    lstatSync(p) {
      ops.push(['lstat', p]);
      if (present.has(p)) return { isDirectory: () => true };
      const err = new Error(`ENOENT: no such file or directory, lstat '${p}'`);
      err.code = 'ENOENT';
      throw err;
    },
  };
}

const NOW = new Date('2026-03-01T00:00:00.000Z');
const NOW_MS = NOW.getTime();
const now = () => NOW;

const OWNER = '11111111-1111-1111-1111-111111111111';
const SUP = '22222222-2222-2222-2222-222222222222';
const ADMIN = '33333333-3333-3333-3333-333333333333';
const OTHER = '44444444-4444-4444-4444-444444444444';
const SVC = '55555555-5555-5555-5555-555555555555';
const APP_ID = 'app_2abcdefg3hjkmnpq';
const ROOT = '/users-root';
const APP_DIR = `${ROOT}/alice/projects/${APP_ID}`;
const HEAD = 'a'.repeat(40);
const HEAD2 = 'b'.repeat(40);
// sha256('hello') 与 sha256('更新后的正文')（字面钉死，防「sha 是怎么算的」漂移）。
const SHA_HELLO = '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824';
const SHA_UPDATED = 'a722efde5dfaad03e090ab7aa963dc4924d7eba9ce54091c92c7fdd3d2efcdaa';

function appRow(over = {}) {
  return {
    id: APP_ID, display_name: '我的想法', kind: 'playground', status: 'active', summary: null,
    owner_user_id: OWNER,
    repo_host: null, repo_org: null, repo_name: null, repo_branch: null, repo_verified_at: null,
    owner_supervisor_id: SUP, owner_fde_name: 'alice',
    ...over,
  };
}

const ideaAppRow = (over = {}) => appRow({
  kind: 'idea',
  repo_host: 'git.example.test', repo_org: 'acme', repo_name: 'widget', repo_branch: 'main',
  repo_verified_at: NOW,
  ...over,
});

/** 新鲜快照事实（缺省：有仓库、有提交、干净、HEAD=HEAD；**含 head_sha** = 设计 §8.2.1 要的格位）。 */
function freshFacts(over = {}) {
  return {
    facts: { repos: [{ rel: '', check_state: 'ok', no_commits: false, head_sha: HEAD, tracked_count: 0, untracked_count: 0 }] },
    received_at: NOW_MS,
    ...over,
  };
}

/** 历史快照（PR #1385 评审补格前上报，未含 head_sha 格）：门禁必须 fail-closed。 */
const factsNoHead = {
  facts: { repos: [{ rel: '', check_state: 'ok', no_commits: false, tracked_count: 0, untracked_count: 0 }] },
  received_at: NOW_MS,
};

const gatedDoc = (docType, over = {}) => ({
  doc_type: docType, content_md: 'hello', source_commit: HEAD, ...over,
});
const allGatedDocs = (over = {}) => GATED_DOC_TYPES.map((t) => gatedDoc(t, typeof over === 'function' ? over(t) : over));

const actorRow = (over = {}) => ({ id: OWNER, display_name: 'x', account_type: 'human', is_admin: false, ...over });

const fetchRowHandler = (row) => ({ 'AS owner_supervisor_id': () => ({ rows: row ? [row] : [], rowCount: row ? 1 : 0 }) });
const ACTOR = 'LEFT JOIN roles r ON r.id = u.role_id';
const GIT_SNAP = 'FROM git_light_snapshots';
const DOC_GATE_READ = 'doc_type = ANY($2::text[])';
const ISSUE_DUP = 'SELECT id FROM application_issues';
const ISSUE_INSERT = 'INSERT INTO application_issues';
const ISSUE_CLOSE = 'UPDATE application_issues';
const TRANS_INSERT = 'INSERT INTO application_transitions';
const TRANS_UPDATE = 'UPDATE application_transitions';
const KIND_UPDATE = 'UPDATE applications SET kind';
const DOC_SELECT = 'SELECT id, content_sha256 FROM application_docs';
const DOC_INSERT = 'INSERT INTO application_docs';
const REV_INSERT = 'INSERT INTO application_doc_revisions';
const DOC_UPDATE = 'UPDATE application_docs';
const AUDIT = 'INSERT INTO audit_log';

const sqlCalls = (pool, fragment) => pool.calls.filter((c) => c.sql.includes(fragment));
const auditCalls = (pool) => sqlCalls(pool, AUDIT);
const committed = (pool) => sqlCalls(pool, 'COMMIT').length;
const rolledBack = (pool) => sqlCalls(pool, 'ROLLBACK').length;

async function rejectWith(promise, { code, httpStatus }) {
  let caught = null;
  await promise.then(() => {}, (err) => { caught = err; });
  assert.ok(caught instanceof TransitionError, `期望 TransitionError，实得 ${String(caught)}`);
  assert.equal(caught.code, code);
  assert.equal(caught.httpStatus, httpStatus);
  return caught;
}

/** requestTransition 的通用底装：应用行 + 新鲜快照 + 目录在。 */
function requestKit({ row = appRow(), facts = freshFacts(), dirs = [APP_DIR], extra = {} } = {}) {
  // 插入序：fetch 行在前，快照次之，extra 最后可覆盖。
  const merged = { [GIT_SNAP]: () => ({ rows: [facts], rowCount: 1 }), ...extra };
  return { pool: makePool({ ...fetchRowHandler(row), ...merged }), fs: makeFs({ dirs }) };
}

// ── 有序 ID 形态 ─────────────────────────────────────────────────────────────

test('有序 ID 形态：atr/ais/doc/dcr 与 DDL CHECK 同一把尺（31 字符集 + 定长 16）', () => {
  for (const prefix of ['atr', 'ais', 'doc', 'dcr']) {
    const re = new RegExp(`^${prefix}_[23456789abcdefghjkmnpqrstuvwxyz]{16}$`);
    assert.equal(re.source, `^${prefix}_${ID_BODY_PATTERN_SOURCE}$`);
    const id = newId(prefix);
    assert.match(id, re);
    assert.equal(id.length, 20);
  }
});

// ── 申请：权限与状态矩阵 ─────────────────────────────────────────────────────

test('申请矩阵：非 owner 403 / archived 409 / kind 不符 409（details 钉两态）/ 非法 kind 400 / 查无 404', async () => {
  const { pool, fs } = requestKit();
  await rejectWith(requestTransition({
    pool, fsImpl: fs, userSpaceRoot: ROOT, now, actorId: OTHER, applicationId: APP_ID, kind: 'playground_to_idea',
  }), { code: 'forbidden', httpStatus: 403 });
  assert.equal(pool.calls.length, 1, '权限失败必须发生在读 git 事实之前（不多打查询）');

  await rejectWith(requestTransition({
    pool: requestKit({ row: appRow({ status: 'archived' }) }).pool, fsImpl: fs, userSpaceRoot: ROOT, now,
    actorId: OWNER, applicationId: APP_ID, kind: 'playground_to_idea',
  }), { code: 'application_archived', httpStatus: 409 });

  const mismatch = requestKit({ row: ideaAppRow() });
  const err = await rejectWith(requestTransition({
    pool: mismatch.pool, fsImpl: mismatch.fs, userSpaceRoot: ROOT, now,
    actorId: OWNER, applicationId: APP_ID, kind: 'playground_to_idea',
  }), { code: 'transition_kind_mismatch', httpStatus: 409 });
  assert.deepEqual(err.details, { current_kind: 'idea', requires_kind: 'playground' });

  await rejectWith(requestTransition({
    pool, fsImpl: fs, userSpaceRoot: ROOT, now,
    actorId: OWNER, applicationId: APP_ID, kind: 'idea_to_playground',
  }), { code: 'validation_failed', httpStatus: 400 });

  await rejectWith(requestTransition({
    pool: requestKit({ row: null }).pool, fsImpl: fs, userSpaceRoot: ROOT, now,
    actorId: OWNER, applicationId: 'app_missing0000000x', kind: 'playground_to_idea',
  }), { code: 'not_found', httpStatus: 404 });
});

test('申请 playground→idea：owner 无直属主管 ⇒ 409 no_supervisor_route（§8.1 无审批通道；admin 也不补路由）', async () => {
  const { pool, fs } = requestKit({ row: appRow({ owner_supervisor_id: null }) });
  const err = await rejectWith(requestTransition({
    pool, fsImpl: fs, userSpaceRoot: ROOT, now, actorId: OWNER, applicationId: APP_ID, kind: 'playground_to_idea',
  }), { code: 'no_supervisor_route', httpStatus: 409 });
  assert.deepEqual(err.details, { field: 'supervisor_id' });
});

// ── 申请：确定性检查的每个失败分支 ───────────────────────────────────────────

test('确定性检查：目录缺失 409 directory_missing（有行无目录不可进入，§2.1）；属主无工位同判但 reason 点名', async () => {
  const kit = requestKit({ dirs: [] });
  await rejectWith(requestTransition({
    pool: kit.pool, fsImpl: kit.fs, userSpaceRoot: ROOT, now, actorId: OWNER, applicationId: APP_ID, kind: 'playground_to_idea',
  }), { code: 'directory_missing', httpStatus: 409 });

  const seatless = requestKit({ row: appRow({ owner_fde_name: null }) });
  const err = await rejectWith(requestTransition({
    pool: seatless.pool, fsImpl: seatless.fs, userSpaceRoot: ROOT, now, actorId: OWNER, applicationId: APP_ID, kind: 'playground_to_idea',
  }), { code: 'directory_missing', httpStatus: 409 });
  assert.deepEqual(err.details, { reason: 'owner_seat_missing' });
});

test('确定性检查：git 事实的四种「没证据」各自点名（缺快照/过期/无仓库/没判完/无提交）', async () => {
  const cases = [
    { facts: null, code: 'git_facts_missing' },
    { facts: freshFacts({ received_at: NOW_MS - 61_001 }), code: 'git_facts_stale' },
    { facts: { facts: { repos: [] }, received_at: NOW_MS }, code: 'no_local_git_repo' },
    { facts: freshFacts({ facts: { repos: [{ rel: '', check_state: 'busy', no_commits: false }] } }), code: 'git_facts_unchecked' },
    { facts: freshFacts({ facts: { repos: [{ rel: '', check_state: 'ok', no_commits: true }] } }), code: 'git_no_commit' },
  ];
  for (const { facts, code } of cases) {
    const pool = makePool({
      ...fetchRowHandler(appRow()),
      [GIT_SNAP]: () => (facts ? { rows: [facts], rowCount: 1 } : { rows: [], rowCount: 0 }),
    });
    await rejectWith(requestTransition({
      pool, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
      actorId: OWNER, applicationId: APP_ID, kind: 'playground_to_idea',
    }), { code, httpStatus: 409 });
  }
});

test('readLocalGitFacts：查询走 git_light_snapshots 的 (fde_id, cwd) 键，cwd 是派生的 ~/projects/<短ID>；portal 零 git 命令（D9/#359）', async () => {
  const pool = makePool({ [GIT_SNAP]: { rows: [freshFacts()] } });
  const out = await readLocalGitFacts({ pool, fdeId: OWNER, cwd: applicationCwd(APP_ID), nowMs: NOW_MS });
  assert.deepEqual(pool.calls[0].params, [OWNER, `~/projects/${APP_ID}`]);
  assert.equal(out.reason, 'ok');
  assert.equal(out.head_sha, HEAD);
  assert.equal(out.has_commit, true);
  assert.equal(out.clean, true);
  // 脏值口径：no_commits 缺格（无证据）⇒ 按「无提交」保守侧；head_sha 形状不对 ⇒ null（不猜）。
  const dirty = makePool({ [GIT_SNAP]: { rows: [freshFacts({ facts: { repos: [{ rel: '', check_state: 'ok', head_sha: 'nope' }] } })] } });
  const out2 = await readLocalGitFacts({ pool: dirty, fdeId: OWNER, cwd: applicationCwd(APP_ID), nowMs: NOW_MS });
  assert.equal(out2.has_commit, false);
  assert.equal(out2.head_sha, null);
});

test('申请 idea→project：仓库绑定缺哪几键就点名哪几键（§8.2 required columns present）', async () => {
  const kit = requestKit({ row: ideaAppRow({ repo_host: null, repo_verified_at: null }) });
  const err = await rejectWith(requestTransition({
    pool: kit.pool, fsImpl: kit.fs, userSpaceRoot: ROOT, now,
    actorId: OWNER, applicationId: APP_ID, kind: 'idea_to_project',
  }), { code: 'repo_not_verified', httpStatus: 409 });
  assert.deepEqual(err.details, { missing: ['repo_host', 'repo_verified_at'] });
});

test('申请 idea→project：工作区不干净（未提交或未跟踪同罪，D9/#359 口径）⇒ 409 working_tree_dirty', async () => {
  const kit = requestKit({
    row: ideaAppRow(),
    facts: freshFacts({ facts: { repos: [{ rel: '', check_state: 'ok', no_commits: false, head_sha: HEAD, tracked_count: 0, untracked_count: 3 }] } }),
  });
  await rejectWith(requestTransition({
    pool: kit.pool, fsImpl: kit.fs, userSpaceRoot: ROOT, now,
    actorId: OWNER, applicationId: APP_ID, kind: 'idea_to_project',
  }), { code: 'working_tree_dirty', httpStatus: 409 });
});

test('部分唯一索引兜底：INSERT 撞 23505（pending_uq）翻 409 transition_pending_exists；别的 23505 原样上抛', async () => {
  const { pool, fs } = requestKit({ extra: {
    [TRANS_INSERT]: () => { const e = new Error('dup'); e.code = '23505'; e.constraint = 'application_transitions_pending_uq'; throw e; },
  } });
  const err = await rejectWith(requestTransition({
    pool, fsImpl: fs, userSpaceRoot: ROOT, now, actorId: OWNER, applicationId: APP_ID, kind: 'playground_to_idea',
  }), { code: 'transition_pending_exists', httpStatus: 409 });
  assert.deepEqual(err.details, { application_id: APP_ID, kind: 'playground_to_idea' });

  const kit2 = requestKit({ extra: {
    [TRANS_INSERT]: () => { const e = new Error('dup'); e.code = '23505'; e.constraint = 'application_transitions_pkey'; throw e; },
  } });
  let caught = null;
  await requestTransition({ pool: kit2.pool, fsImpl: kit2.fs, userSpaceRoot: ROOT, now, actorId: OWNER, applicationId: APP_ID, kind: 'playground_to_idea' })
    .then(() => {}, (e) => { caught = e; });
  assert.ok(!(caught instanceof TransitionError), '非 pending_uq 的 23505 不许被翻译（不许吞别人的约束）');
  assert.equal(caught.code, '23505');
  assert.equal(caught.constraint, 'application_transitions_pkey');
});

// ── 申请：落行 + 审计 + 响应形状 ─────────────────────────────────────────────

test('申请成功落账（playground→idea）：pending 行 + 同事务审计（动作名、target、details 全部钉字面）', async () => {
  const { pool, fs } = requestKit();
  const out = await requestTransition({
    pool, fsImpl: fs, userSpaceRoot: ROOT, now, actorId: OWNER, applicationId: APP_ID, kind: 'playground_to_idea',
  });
  const ins = sqlCalls(pool, TRANS_INSERT);
  assert.equal(ins.length, 1);
  assert.match(ins[0].params[0], /^atr_[23456789abcdefghjkmnpqrstuvwxyz]{16}$/);
  assert.deepEqual(ins[0].params.slice(1), [APP_ID, 'playground_to_idea', OWNER, NOW]);
  assert.ok(ins[0].sql.includes("'pending'"), 'status 只能是 pending（字面在 SQL 里）');
  const aud = auditCalls(pool);
  assert.equal(aud.length, 1);
  assert.equal(aud[0].params[0], OWNER);
  assert.equal(aud[0].params[1], 'user.application_transition_requested');
  assert.equal(aud[0].params[2], ins[0].params[0], 'target = 跃迁行 id');
  assert.deepEqual(JSON.parse(aud[0].params[3]), {
    application_id: APP_ID, kind: 'playground_to_idea',
    pinned_commit_sha: null, docs_gate: 'not_applicable', docs_gate_failures: [],
    duplicate_check: 'unavailable',
  });
  assert.equal(committed(pool), 1);
  assert.equal(rolledBack(pool), 0);
  assert.deepEqual(out.transition, {
    id: ins[0].params[0], application_id: APP_ID, kind: 'playground_to_idea', status: 'pending',
    requested_by: OWNER, decided_by: null, decided_at: null, decision_note: null, created_at: NOW,
  });
  assert.equal(out.docs_gate, null, 'playground→idea 没有门禁');
  assert.deepEqual(out.duplicate_check, { status: 'unavailable', pending_evaluation: true }, 'v1 查重：agent 评估缺位 = 待评估，不许拿关键词冒充');
});

test('申请 idea→project：历史快照未含 head_sha 格（PR #1385 补格前的旧版上报）⇒ commit 钉不住，门禁 fail-closed：四类全开 blocking issue，但 pending 行照落（§8.2.1 挡批准不挡申请）', async () => {
  const { pool, fs } = requestKit({ row: ideaAppRow(), facts: factsNoHead });
  const out = await requestTransition({
    pool, fsImpl: fs, userSpaceRoot: ROOT, now, actorId: OWNER, applicationId: APP_ID, kind: 'idea_to_project',
  });
  const issues = sqlCalls(pool, ISSUE_INSERT);
  assert.deepEqual(issues.map((c) => c.params[5]), ['docs_gate:overview', 'docs_gate:requirements', 'docs_gate:design', 'docs_gate:operations']);
  for (const c of issues) {
    assert.match(c.params[0], /^ais_[23456789abcdefghjkmnpqrstuvwxyz]{16}$/);
    assert.equal(c.params[1], APP_ID);
    assert.equal(c.params[2], 'transition');
    assert.ok(c.sql.includes("'open', 'blocking'"), 'severity blocking + status open 是字面');
    // PR #1385 评审第 9 条：created_by 恒 NULL 配 created_by_kind='system'（系统判定开张，不是触发人开的；
    // 触发人归申请/审批的审计账），两格语义不再打架。
    assert.ok(c.sql.includes("NULL, 'system'"), 'created_by=NULL 配 kind=system（SQL 字面里）');
    assert.equal(c.params.length, 7, 'created_by 不再是参数（只剩 7 个参数）');
    assert.equal(c.params[6], NOW);
  }
  assert.equal(out.pinned_commit_sha, null);
  assert.equal(out.docs_gate.status, 'failed');
  assert.deepEqual(out.docs_gate.failures.map((f) => `${f.doc_type}:${f.reason}`),
    ['overview:no_commit', 'requirements:no_commit', 'design:no_commit', 'operations:no_commit']);
  assert.equal(sqlCalls(pool, TRANS_INSERT).length, 1, '门禁失败不挡申请');
  const aud = auditCalls(pool)[0];
  assert.equal(JSON.parse(aud.params[3]).docs_gate, 'failed');
});

test('申请失败零副作用（PR #1385 评审第 10 条）：门禁与 pending 落账同事务，撞 23505 回 409 时开的 issue 一并回滚', async () => {
  const { pool, fs } = requestKit({
    row: ideaAppRow(),
    facts: factsNoHead, // 钉不住 commit ⇒ 门禁失败，每条都想开 issue
    extra: {
      [TRANS_INSERT]: () => { const e = new Error('dup'); e.code = '23505'; e.constraint = 'application_transitions_pending_uq'; throw e; },
    },
  });
  await rejectWith(requestTransition({
    pool, fsImpl: fs, userSpaceRoot: ROOT, now, actorId: OWNER, applicationId: APP_ID, kind: 'idea_to_project',
  }), { code: 'transition_pending_exists', httpStatus: 409 });
  // 假池不真回滚，但它按调用序记账：issue 的 INSERT 必须落在 BEGIN 与 ROLLBACK 之间（同事务），
  // 且全程无 COMMIT——真 PG 下这就是「失败请求不留已提交的 issue」；门禁在事务外跑时本断言会红。
  const seq = pool.calls.map((c) => c.sql);
  const iIssue = seq.findIndex((s) => s.includes(ISSUE_INSERT));
  const iBegin = seq.findIndex((s) => s === 'BEGIN');
  const iRoll = seq.findIndex((s) => s === 'ROLLBACK');
  assert.ok(iIssue >= 0, '门禁确实尝试过开 issue');
  assert.ok(iBegin >= 0 && iIssue > iBegin && iIssue < iRoll, 'issue 的开张在事务内（BEGIN…ROLLBACK 之间），随回滚一并抹掉');
  assert.equal(committed(pool), 0);
  assert.equal(rolledBack(pool), 1);
});

// ── 文档门禁（§8.2.1）：缺 / 空 / stale 各一例 + issue 开与关 ─────────────────

test('门禁·缺：缺 overview ⇒ 开一张 blocking issue（line_key=title 都钉字面），body_md 带出路指引', async () => {
  const pool = makePool({
    [DOC_GATE_READ]: allGatedDocs((t) => (t === 'overview' ? { doc_type: 'requirements' } : gatedDoc(t))).filter((r) => r.doc_type !== 'overview'),
  });
  const out = await checkDocsGate({ pool, applicationId: APP_ID, commitSha: HEAD, actorId: OWNER, now });
  assert.equal(out.status, 'failed');
  assert.deepEqual(out.failures.map((f) => `${f.doc_type}:${f.reason}`), ['overview:missing']);
  assert.match(out.failures[0].issue_id, /^ais_/);
  const ins = sqlCalls(pool, ISSUE_INSERT);
  assert.equal(ins.length, 1);
  assert.equal(ins[0].params[3], '文档门禁未通过：overview');
  assert.match(ins[0].params[4], /缺少 overview 文档/);
  assert.match(ins[0].params[4], new RegExp(HEAD), 'body 里带钉住的 commit（读的人知道要对哪个提交）');
});

test('门禁·空：content_md 全空白 ⇒ reason empty（「空文档」由门禁判，不由 NULL 承载）', async () => {
  const pool = makePool({
    [DOC_GATE_READ]: allGatedDocs((t) => (t === 'design' ? gatedDoc('design', { content_md: '   \n ' }) : gatedDoc(t))),
  });
  const out = await checkDocsGate({ pool, applicationId: APP_ID, commitSha: HEAD, actorId: OWNER, now });
  assert.deepEqual(out.failures.map((f) => `${f.doc_type}:${f.reason}`), ['design:empty']);
});

test('门禁·stale：source_commit 不等于钉住的 commit ⇒ reason stale 且带 doc_source_commit（文档不许悄悄描述旧提交）', async () => {
  const pool = makePool({
    [DOC_GATE_READ]: allGatedDocs((t) => (t === 'operations' ? gatedDoc('operations', { source_commit: HEAD2 }) : gatedDoc(t))),
  });
  const out = await checkDocsGate({ pool, applicationId: APP_ID, commitSha: HEAD, actorId: OWNER, now });
  assert.deepEqual(out.failures, [{ doc_type: 'operations', reason: 'stale', doc_source_commit: HEAD2,
    issue_id: out.failures[0].issue_id, issue_reused: false }]);
});

test('门禁开 issue 幂等：同线已有 open issue ⇒ 复用不重开（不刷第二张）', async () => {
  const pool = makePool({
    [DOC_GATE_READ]: [],
    [ISSUE_DUP]: { rows: [{ id: 'ais_existing00000000' }], rowCount: 1 },
  });
  const out = await checkDocsGate({ pool, applicationId: APP_ID, commitSha: HEAD, actorId: OWNER, now });
  assert.equal(out.failures.length, 4);
  assert.ok(out.failures.every((f) => f.issue_id === 'ais_existing00000000' && f.issue_reused === true));
  assert.equal(sqlCalls(pool, ISSUE_INSERT).length, 0);
});

test('门禁通过：关闭该应用 open 的 docs_gate issue（closed_by/closed_at/closed_note 三格全钉）；closeOnPass=false 只探不关', async () => {
  const pool = makePool({
    [DOC_GATE_READ]: allGatedDocs(),
    [ISSUE_CLOSE]: { rows: [{ id: 'ais_open1000000000' }, { id: 'ais_open2000000000' }], rowCount: 2 },
  });
  const out = await checkDocsGate({ pool, applicationId: APP_ID, commitSha: HEAD, actorId: OWNER, now });
  assert.equal(out.status, 'passed');
  assert.deepEqual(out.closed_issue_ids, ['ais_open1000000000', 'ais_open2000000000']);
  const close = sqlCalls(pool, ISSUE_CLOSE)[0];
  assert.ok(close.sql.includes(`line_key ~ '^${DOCS_GATE_LINE_PREFIX}'`.replace(DOCS_GATE_LINE_PREFIX, 'docs_gate:')));
  assert.deepEqual(close.params, [APP_ID, OWNER, NOW, `文档门禁通过（commit ${HEAD}），自动关闭`]);
  assert.equal(auditCalls(pool).length, 0, '门禁本体不开新审计（动作归申请/审批的账）');

  const probe = makePool({
    [DOC_GATE_READ]: allGatedDocs(),
    [ISSUE_CLOSE]: { rows: [{ id: 'ais_open1000000000' }], rowCount: 1 },
  });
  const out2 = await checkDocsGate({ pool: probe, applicationId: APP_ID, commitSha: HEAD, actorId: ADMIN, now, closeOnPass: false });
  assert.deepEqual(out2.closed_issue_ids, []);
  assert.equal(sqlCalls(probe, ISSUE_CLOSE).length, 0);
});

// ── 审批（decide）───────────────────────────────────────────────────────────

function transitionRow(over = {}) {
  return {
    id: 'atr_2abcdefg3hjkmnpq', application_id: APP_ID, kind: 'playground_to_idea', status: 'pending',
    requested_by: OWNER, created_at: NOW,
    app_kind: 'playground', app_status: 'active', owner_user_id: OWNER, display_name: '我的想法',
    repo_host: null, repo_org: null, repo_name: null, repo_branch: null, repo_verified_at: null,
    owner_supervisor_id: SUP, owner_fde_name: 'alice',
    ...over,
  };
}

const TRANS_FETCH = 'a.kind AS app_kind';

function decideKit({ tRow = transitionRow(), facts = freshFacts(), extra = {} } = {}) {
  return makePool({
    [TRANS_FETCH]: { rows: [tRow], rowCount: 1 },
    ...extra,
  });
}

test('审批矩阵：直属主管批 playground→idea（kind 翻到 idea + 审计钉字面）；别的任何人都不行', async () => {
  // 主管批准：
  const kit = decideKit({ extra: {
    [GIT_SNAP]: { rows: [freshFacts()] },
    [ACTOR]: [actorRow({ id: SUP })],
    [TRANS_UPDATE]: { rows: [{ ...transitionRow(), status: 'approved', decided_by: SUP, decided_at: NOW, decision_note: '可以做' }], rowCount: 1 },
  } });
  const out = await decideTransition({
    pool: kit, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved', note: '可以做',
  });
  const upd = sqlCalls(kit, TRANS_UPDATE)[0];
  assert.deepEqual(upd.params, ['atr_2abcdefg3hjkmnpq', 'approved', SUP, NOW, '可以做']);
  assert.ok(upd.sql.includes(`WHERE id = $1 AND status = 'pending'`), 'CAS：只认 pending');
  const kind = sqlCalls(kit, KIND_UPDATE)[0];
  assert.deepEqual(kind.params, [APP_ID, 'idea', NOW, 'playground'], 'kind 翻转必须 CAS 带源态');
  assert.equal(out.application_kind, 'idea');
  const aud = auditCalls(kit)[0];
  assert.equal(aud.params[1], 'user.application_transition_decided');
  assert.deepEqual(JSON.parse(aud.params[3]), {
    application_id: APP_ID, kind: 'playground_to_idea', decision: 'approved',
    kind_after: 'idea', approver_kind: 'supervisor', pinned_commit_sha: null,
    docs_gate: 'not_applicable', duplicate_check: 'unavailable',
    duplicate_override: null, duplicate_override_reason: null,
  });

  // admin 不是直属主管 ⇒ 不能批 playground→idea（主管专属，§4.2）。
  const kit2 = decideKit({ extra: { [GIT_SNAP]: { rows: [freshFacts()] }, [ACTOR]: [actorRow({ id: ADMIN, is_admin: true })] } });
  await rejectWith(decideTransition({
    pool: kit2, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: ADMIN, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved',
  }), { code: 'forbidden', httpStatus: 403 });
  assert.equal(sqlCalls(kit2, TRANS_UPDATE).length, 0);

  // 服务账号（评审 agent）不可当审批人（§3.5）。
  const kit3 = decideKit({ extra: { [ACTOR]: [actorRow({ id: SVC, account_type: 'service' })] } });
  await rejectWith(decideTransition({
    pool: kit3, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SVC, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved',
  }), { code: 'forbidden', httpStatus: 403 });
});

test('禁止自批：actor === requested_by ⇒ 403（哪怕他是 admin）', async () => {
  const kit = decideKit({
    tRow: transitionRow({ kind: 'idea_to_project', requested_by: ADMIN, app_kind: 'idea', owner_supervisor_id: null,
      repo_host: 'git.example.test', repo_org: 'acme', repo_name: 'w', repo_branch: 'main', repo_verified_at: NOW }),
    extra: { [ACTOR]: [actorRow({ id: ADMIN, is_admin: true })] },
  });
  const err = await rejectWith(decideTransition({
    pool: kit, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: ADMIN, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved',
  }), { code: 'forbidden', httpStatus: 403 });
  assert.match(err.message, /自批/);
});

test('idea→project 审批：非 admin 的直属主管也不能批（两格审批权互不通用）', async () => {
  const kit = decideKit({
    tRow: transitionRow({ kind: 'idea_to_project', app_kind: 'idea',
      repo_host: 'git.example.test', repo_org: 'acme', repo_name: 'w', repo_branch: 'main', repo_verified_at: NOW }),
    extra: { [ACTOR]: [actorRow({ id: SUP })] },
  });
  await rejectWith(decideTransition({
    pool: kit, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved',
  }), { code: 'forbidden', httpStatus: 403 });
});

test('批准 idea→project（门禁通过）：新鲜事实重读、commit 重钉、doc issues 与 kind 翻转同事务关闭、审计带 pinned_commit_sha', async () => {
  const tRow = transitionRow({ kind: 'idea_to_project', app_kind: 'idea',
    repo_host: 'git.example.test', repo_org: 'acme', repo_name: 'w', repo_branch: 'main', repo_verified_at: NOW });
  const kit = decideKit({
    tRow,
    extra: {
      [ACTOR]: [actorRow({ id: ADMIN, is_admin: true })],
      [GIT_SNAP]: { rows: [freshFacts()] },
      [DOC_GATE_READ]: allGatedDocs(),
      [ISSUE_CLOSE]: { rows: [{ id: 'ais_open1000000000' }], rowCount: 1 },
      [TRANS_UPDATE]: { rows: [{ ...tRow, status: 'approved', decided_by: ADMIN, decided_at: NOW, decision_note: null }], rowCount: 1 },
    },
  });
  const out = await decideTransition({
    pool: kit, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: ADMIN, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved',
  });
  assert.equal(out.application_kind, 'project');
  assert.equal(out.pinned_commit_sha, HEAD);
  assert.equal(out.docs_gate.status, 'passed');
  assert.deepEqual(out.docs_gate.closed_issue_ids, ['ais_open1000000000']);
  const kind = sqlCalls(kit, KIND_UPDATE)[0];
  assert.deepEqual(kind.params, [APP_ID, 'project', NOW, 'idea']);
  const aud = auditCalls(kit)[0];
  assert.equal(JSON.parse(aud.params[3]).pinned_commit_sha, HEAD);
  assert.equal(JSON.parse(aud.params[3]).approver_kind, 'admin');
  // 批准前探 closeOnPass=false ⇒ 门禁读只发生一次；关账只发生在事务里（UPDATE application_issues 恰一次）。
  assert.equal(sqlCalls(kit, DOC_GATE_READ).length, 1);
  assert.equal(sqlCalls(kit, ISSUE_CLOSE).length, 1);
});

test('门禁挡住批准：批准时门禁失败 ⇒ 409 docs_gate_failed，issue 已落账（独立于裁决事务，不会随回滚蒸发），裁决 UPDATE 没发生', async () => {
  const tRow = transitionRow({ kind: 'idea_to_project', app_kind: 'idea',
    repo_host: 'git.example.test', repo_org: 'acme', repo_name: 'w', repo_branch: 'main', repo_verified_at: NOW });
  const kit = decideKit({
    tRow,
    extra: {
      [ACTOR]: [actorRow({ id: ADMIN, is_admin: true })],
      [GIT_SNAP]: { rows: [freshFacts()] },
      [DOC_GATE_READ]: allGatedDocs((t) => (t === 'requirements' ? { doc_type: 'overview' } : gatedDoc(t))).filter((r) => r.doc_type !== 'requirements'),
    },
  });
  const err = await rejectWith(decideTransition({
    pool: kit, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: ADMIN, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved',
  }), { code: 'docs_gate_failed', httpStatus: 409 });
  assert.deepEqual(err.details.failures, ['requirements:missing']);
  assert.match(err.details.issue_ids[0], /^ais_/);
  assert.equal(sqlCalls(kit, ISSUE_INSERT).length, 1, '挡批准的理由必须落成 issue');
  assert.equal(sqlCalls(kit, TRANS_UPDATE).length, 0);
});

test('拒绝保留原 kind：不 UPDATE applications，只落裁决与账（details.kind_after=原 kind）', async () => {
  const kit = decideKit({ extra: {
    [ACTOR]: [actorRow({ id: SUP })],
    [TRANS_UPDATE]: { rows: [{ ...transitionRow(), status: 'rejected', decided_by: SUP, decided_at: NOW, decision_note: '方向重复' }], rowCount: 1 },
  } });
  const out = await decideTransition({
    pool: kit, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'rejected', note: '方向重复',
  });
  assert.equal(sqlCalls(kit, KIND_UPDATE).length, 0);
  assert.equal(sqlCalls(kit, GIT_SNAP).length, 0, '拒绝不重跑门禁/事实（少一次假事实的机会）');
  assert.equal(out.application_kind, 'playground');
  const aud = auditCalls(kit)[0];
  assert.equal(JSON.parse(aud.params[3]).decision, 'rejected');
  assert.equal(JSON.parse(aud.params[3]).kind_after, 'playground');
});

test('已决不可再决：读侧 409；并发抢跑（CAS 没命中）⇒ ROLLBACK + 409（半截账不许留下）', async () => {
  const kit = decideKit({ tRow: transitionRow({ status: 'approved', decided_by: SUP }), extra: { [ACTOR]: [actorRow({ id: SUP })] } });
  await rejectWith(decideTransition({
    pool: kit, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'rejected',
  }), { code: 'transition_already_decided', httpStatus: 409 });

  const race = decideKit({ extra: {
    [GIT_SNAP]: { rows: [freshFacts()] },
    [ACTOR]: [actorRow({ id: SUP })],
    [TRANS_UPDATE]: { rows: [], rowCount: 0 },
  } });
  await rejectWith(decideTransition({
    pool: race, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved',
  }), { code: 'transition_already_decided', httpStatus: 409 });
  assert.equal(committed(race), 0, 'CAS 失败必须回滚，不许 COMMIT 半截');
  assert.equal(rolledBack(race), 1);

  // kind CAS 没命中（应用被并行改 kind）⇒ 同口径回滚 + stale_kind。
  const kindRace = decideKit({ extra: {
    [GIT_SNAP]: { rows: [freshFacts()] },
    [ACTOR]: [actorRow({ id: SUP })],
    [TRANS_UPDATE]: { rows: [{ ...transitionRow(), status: 'approved', decided_by: SUP, decided_at: NOW, decision_note: null }], rowCount: 1 },
    [KIND_UPDATE]: { rows: [], rowCount: 0 },
  } });
  await rejectWith(decideTransition({
    pool: kindRace, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved',
  }), { code: 'transition_stale_kind', httpStatus: 409 });
  assert.equal(committed(kindRace), 0);
});

test('裁决的机械校验：decision 枚举 400；note 超长 400；跃迁查无 404；应用已归档/ kind 漂移都 409 且各有名目', async () => {
  const kit = decideKit({ extra: { [ACTOR]: [actorRow({ id: SUP })] } });
  await rejectWith(decideTransition({
    pool: kit, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'maybe',
  }), { code: 'validation_failed', httpStatus: 400 });
  await rejectWith(decideTransition({
    pool: kit, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved', note: 'x'.repeat(2001),
  }), { code: 'validation_failed', httpStatus: 400 });

  const missing = makePool({ [TRANS_FETCH]: { rows: [], rowCount: 0 } });
  await rejectWith(decideTransition({
    pool: missing, fsImpl: makeFs({ dirs: [] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_missing0000000x', decision: 'approved',
  }), { code: 'not_found', httpStatus: 404 });

  const archived = decideKit({ tRow: transitionRow({ app_status: 'archived' }), extra: { [ACTOR]: [actorRow({ id: SUP })] } });
  await rejectWith(decideTransition({
    pool: archived, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved',
  }), { code: 'application_archived', httpStatus: 409 });

  const drift = decideKit({ tRow: transitionRow({ app_kind: 'idea' }), extra: { [ACTOR]: [actorRow({ id: SUP })] } });
  await rejectWith(decideTransition({
    pool: drift, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved',
  }), { code: 'transition_stale_kind', httpStatus: 409 });
});

// ── 查重钩子（§8.3 边界；PR #1385 评审裁决：硬拦与 IT override 在批准侧）────────────────────

test('查重·申请侧不拦：duplicate 结论不拒申请（落 pending + 进审计 + 响应 surface 给审批人）；脏返回按待评估', async () => {
  const dupHook = async () => ({ status: 'duplicate', reason: '与 app_x 同题', matched: ['app_x'] });
  const kit = requestKit();
  const out = await requestTransition({
    pool: kit.pool, fsImpl: kit.fs, userSpaceRoot: ROOT, now,
    actorId: OWNER, applicationId: APP_ID, kind: 'playground_to_idea', duplicateCheck: dupHook,
  });
  assert.equal(sqlCalls(kit.pool, TRANS_INSERT).length, 1, 'duplicate 结论不拦申请（申请侧只有 owner，拦了就没有任何 override 通道可达）');
  assert.deepEqual(out.duplicate_check, { status: 'duplicate', reason: '与 app_x 同题', matched: ['app_x'] });
  assert.equal(JSON.parse(auditCalls(kit.pool)[0].params[3]).duplicate_check, 'duplicate');

  // 钩子给脏形状 ⇒ 按待评估（不拿脏值放行也不拿脏值硬拦）；申请体的 duplicate_override_reason 不再被消费。
  const junkHook = async () => ({ status: 'definitely_duplicate_maybe' });
  const kitJunk = requestKit();
  const out2 = await requestTransition({
    pool: kitJunk.pool, fsImpl: kitJunk.fs, userSpaceRoot: ROOT, now,
    actorId: OWNER, applicationId: APP_ID, kind: 'playground_to_idea',
    body: { duplicate_override_reason: '申请侧不消费这格' }, duplicateCheck: junkHook,
  });
  assert.deepEqual(out2.duplicate_check, { status: 'unavailable', pending_evaluation: true });
});

test('查重·批准侧硬拦 + IT override（PR #1385 评审的裁决口径进测试）：无理由 409 duplicate_found；只 admin 能带理由代批且理由进审计；主管只能拒；拒绝腿不挡', async () => {
  const dupHook = async () => ({ status: 'duplicate', reason: '与 app_x 同题', matched: ['app_x'] });
  // 主管批 playground→idea，重评仍 duplicate，没带理由 ⇒ 409（裁决 UPDATE 没发生）。
  const kit = decideKit({ extra: {
    [GIT_SNAP]: { rows: [freshFacts()] },
    [ACTOR]: [actorRow({ id: SUP })],
  } });
  const err = await rejectWith(decideTransition({
    pool: kit, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved', duplicateCheck: dupHook,
  }), { code: 'duplicate_found', httpStatus: 409 });
  assert.deepEqual(err.details, { reason: '与 app_x 同题', matched: ['app_x'] });
  assert.equal(sqlCalls(kit, TRANS_UPDATE).length, 0, '硬拦必须挡在落裁决之前');
  assert.equal(sqlCalls(kit, GIT_SNAP).length, 0, '被重复判定挡住的批准不去跑门禁/事实（失败请求零副作用，拦在门禁之前）');

  // 主管带理由也不行：IT override 是管理员的动作 ⇒ 403。
  await rejectWith(decideTransition({
    pool: kit, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved',
    body: { duplicate_override_reason: '我以为主管也能抬' }, duplicateCheck: dupHook,
  }), { code: 'forbidden', httpStatus: 403 });

  // duplicate 结论不挡拒绝（放行是审批人的权利）。
  const kitRej = decideKit({ extra: {
    [ACTOR]: [actorRow({ id: SUP })],
    [TRANS_UPDATE]: { rows: [{ ...transitionRow(), status: 'rejected', decided_by: SUP, decided_at: NOW, decision_note: '重复' }], rowCount: 1 },
  } });
  await decideTransition({
    pool: kitRej, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'rejected', note: '重复', duplicateCheck: dupHook,
  });
  assert.equal(sqlCalls(kitRej, AUDIT).length, 1, '拒绝照落账');

  // admin 批 idea→project，带理由 ⇒ 放行；override 与理由进审计（§8.3「reason + audit」）。
  const tRow = transitionRow({ kind: 'idea_to_project', app_kind: 'idea',
    repo_host: 'git.example.test', repo_org: 'acme', repo_name: 'w', repo_branch: 'main', repo_verified_at: NOW });
  const kitAdm = decideKit({ tRow, extra: {
    [ACTOR]: [actorRow({ id: ADMIN, is_admin: true })],
    [GIT_SNAP]: { rows: [freshFacts()] },
    [DOC_GATE_READ]: allGatedDocs(),
    [TRANS_UPDATE]: { rows: [{ ...tRow, status: 'approved', decided_by: ADMIN, decided_at: NOW, decision_note: null }], rowCount: 1 },
  } });
  const out = await decideTransition({
    pool: kitAdm, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: ADMIN, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved',
    body: { duplicate_override_reason: '场景不同，放行' }, duplicateCheck: dupHook,
  });
  assert.equal(out.duplicate_override, true);
  assert.equal(out.application_kind, 'project');
  const audAdm = JSON.parse(auditCalls(kitAdm)[0].params[3]);
  assert.equal(audAdm.duplicate_check, 'duplicate');
  assert.equal(audAdm.duplicate_override, true);
  assert.equal(audAdm.duplicate_override_reason, '场景不同，放行');

  // 形状闸：空串理由 400；拒绝腿带理由 400（悄悄收下比响亮拒绝更坑）。
  const kitShapes = decideKit({ extra: { [ACTOR]: [actorRow({ id: SUP })] } });
  await rejectWith(decideTransition({
    pool: kitShapes, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'approved',
    body: { duplicate_override_reason: '   ' }, duplicateCheck: dupHook,
  }), { code: 'validation_failed', httpStatus: 400 });
  await rejectWith(decideTransition({
    pool: kitShapes, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, now,
    actorId: SUP, transitionId: 'atr_2abcdefg3hjkmnpq', decision: 'rejected',
    body: { duplicate_override_reason: '拒绝不收' }, duplicateCheck: dupHook,
  }), { code: 'validation_failed', httpStatus: 400 });
});

// ── 文档写侧（乐观并发 + 提案修订 + 审计）────────────────────────────────────

test('文档新建：doc 行 + 修订追加 + 审计三件事同事务；content_sha256 是内容的 sha256（字面钉）；title 缺省 = doc_type', async () => {
  const kit = requestKit({ row: appRow() });
  const out = await upsertApplicationDoc({
    pool: kit.pool, actorId: OWNER, applicationId: APP_ID, docType: 'overview',
    body: { content_md: 'hello' }, now,
  });
  const ins = sqlCalls(kit.pool, DOC_INSERT)[0];
  assert.match(ins.params[0], /^doc_[23456789abcdefghjkmnpqrstuvwxyz]{16}$/);
  assert.deepEqual(ins.params.slice(1), [APP_ID, 'overview', 'overview', 'hello', SHA_HELLO, null, OWNER, 'user', NOW, NOW]);
  const rev = sqlCalls(kit.pool, REV_INSERT)[0];
  assert.match(rev.params[0], /^dcr_[23456789abcdefghjkmnpqrstuvwxyz]{16}$/);
  assert.equal(rev.params[1], ins.params[0]);
  assert.deepEqual(rev.params.slice(2), ['hello', SHA_HELLO, null, OWNER, 'user', NOW]);
  const aud = auditCalls(kit.pool)[0];
  assert.equal(aud.params[1], 'user.application_doc_updated');
  assert.equal(aud.params[2], ins.params[0]);
  assert.deepEqual(JSON.parse(aud.params[3]), {
    application_id: APP_ID, doc_type: 'overview', action: 'created',
    content_sha256: SHA_HELLO, source_commit: null, updated_by_kind: 'user',
  });
  assert.equal(committed(kit.pool), 1);
  assert.equal(out.created, true);
  assert.equal(out.doc.content_sha256, SHA_HELLO);
});

test('文档写侧机械闸：非 owner 403（不多打查询）/ 非法 doc_type 400 / 缺 content_md 400 / 超长 400 / 形状不对的 sha 与 commit 400', async () => {
  const kit = requestKit({ row: appRow() });
  await rejectWith(upsertApplicationDoc({ pool: kit.pool, actorId: OTHER, applicationId: APP_ID, docType: 'overview', body: { content_md: 'x' }, now }),
    { code: 'forbidden', httpStatus: 403 });
  await rejectWith(upsertApplicationDoc({ pool: requestKit().pool, actorId: OWNER, applicationId: APP_ID, docType: 'manifesto', body: { content_md: 'x' }, now }),
    { code: 'validation_failed', httpStatus: 400 });
  await rejectWith(upsertApplicationDoc({ pool: requestKit().pool, actorId: OWNER, applicationId: APP_ID, docType: 'design', body: {}, now }),
    { code: 'validation_failed', httpStatus: 400 });
  const lenErr = await rejectWith(upsertApplicationDoc({
    pool: requestKit().pool, actorId: OWNER, applicationId: APP_ID, docType: 'design', body: { content_md: 'x'.repeat(DOC_CONTENT_MAX + 1) }, now,
  }), { code: 'validation_failed', httpStatus: 400 });
  assert.equal(lenErr.details.max, DOC_CONTENT_MAX);
  await rejectWith(upsertApplicationDoc({
    pool: requestKit().pool, actorId: OWNER, applicationId: APP_ID, docType: 'design', body: { content_md: 'x', source_commit: 'ZZZ' }, now,
  }), { code: 'validation_failed', httpStatus: 400 });
  await rejectWith(upsertApplicationDoc({
    pool: requestKit().pool, actorId: OWNER, applicationId: APP_ID, docType: 'design', body: { content_md: 'x', base_sha256: 'nothex' }, now,
  }), { code: 'validation_failed', httpStatus: 400 });
});

test('文档更新：base_sha256 相符 ⇒ CAS UPDATE（基线在 WHERE）+ 修订追加 + 审计 action=updated', async () => {
  const kit = requestKit({ extra: {
    [DOC_SELECT]: { rows: [{ id: 'doc_exist0000000000', content_sha256: SHA_HELLO }], rowCount: 1 },
    [DOC_UPDATE]: { rows: [{ id: 'doc_exist0000000000', application_id: APP_ID, doc_type: 'overview', title: 'Overview',
      content_md: '更新后的正文', content_sha256: SHA_UPDATED, source_commit: HEAD, updated_by: OWNER, updated_by_kind: 'agent',
      created_at: NOW, updated_at: NOW }], rowCount: 1 },
  } });
  const out = await upsertApplicationDoc({
    pool: kit.pool, actorId: OWNER, applicationId: APP_ID, docType: 'overview',
    body: { title: 'Overview', content_md: '更新后的正文', source_commit: HEAD, base_sha256: SHA_HELLO },
    updatedByKind: 'agent', now,
  });
  const upd = sqlCalls(kit.pool, DOC_UPDATE)[0];
  assert.deepEqual(upd.params, ['doc_exist0000000000', 'Overview', '更新后的正文', SHA_UPDATED, HEAD, OWNER, 'agent', NOW, SHA_HELLO]);
  assert.ok(upd.sql.includes('AND content_sha256 = $9'), '乐观并发：基线在 WHERE 里');
  assert.equal(sqlCalls(kit.pool, REV_INSERT).length, 1, '每次更新追加一条修订');
  assert.equal(auditCalls(kit.pool)[0].params[1], 'user.application_doc_updated');
  assert.equal(JSON.parse(auditCalls(kit.pool)[0].params[3]).action, 'updated');
  assert.equal(JSON.parse(auditCalls(kit.pool)[0].params[3]).updated_by_kind, 'agent');
  assert.equal(out.created, false);
  assert.equal(out.doc.content_sha256, SHA_UPDATED);
});

test('乐观并发冲突（base 不符）：现行行不动，新内容存为提案修订 + 审计，**先 COMMIT 落账再抛 409 doc_conflict**（agent 不得静默覆盖 human 修订）', async () => {
  const kit = requestKit({ extra: {
    [DOC_SELECT]: { rows: [{ id: 'doc_exist0000000000', content_sha256: SHA_HELLO }], rowCount: 1 },
  } });
  const err = await rejectWith(upsertApplicationDoc({
    pool: kit.pool, actorId: OWNER, applicationId: APP_ID, docType: 'overview',
    body: { content_md: 'agent 的新稿', base_sha256: 'f'.repeat(64) }, updatedByKind: 'agent', now,
  }), { code: 'doc_conflict', httpStatus: 409 });
  assert.equal(sqlCalls(kit.pool, DOC_UPDATE).length, 0, '冲突时现行行一律不动');
  const rev = sqlCalls(kit.pool, REV_INSERT)[0];
  assert.equal(rev.params[1], 'doc_exist0000000000');
  assert.match(err.details.proposal_revision_id, /^dcr_/);
  assert.equal(err.details.current_sha256, SHA_HELLO);
  const aud = auditCalls(kit.pool)[0];
  assert.equal(aud.params[1], 'user.application_doc_conflict');
  assert.equal(JSON.parse(aud.params[3]).proposal_revision_id, err.details.proposal_revision_id);
  // 交付的是「提案已存」——如果这里看到的是 ROLLBACK，提案修订就被吞了（这是本条用例钉的那颗钉）。
  assert.equal(committed(kit.pool), 1);
  assert.equal(rolledBack(kit.pool), 0);
});

test('乐观并发的窄竞态（SELECT 与 UPDATE 之间被人抢先）⇒ 重读现行 sha 再交账（PR #1385 评审第 3 条：409/审计不许报过期基线）+ 同一冲突交账形状', async () => {
  let selectN = 0;
  const kit = requestKit({ extra: {
    // 第一次读：基线相符；重读：已被并行改写成 SHA_UPDATED——交账必须拿重读值。
    [DOC_SELECT]: () => ({ rows: [{ id: 'doc_exist0000000000', content_sha256: selectN++ === 0 ? SHA_HELLO : SHA_UPDATED }], rowCount: 1 }),
    [DOC_UPDATE]: { rows: [], rowCount: 0 },
  } });
  const err = await rejectWith(upsertApplicationDoc({
    pool: kit.pool, actorId: OWNER, applicationId: APP_ID, docType: 'design',
    body: { content_md: 'hello', base_sha256: SHA_HELLO }, now,
  }), { code: 'doc_conflict', httpStatus: 409 });
  assert.equal(sqlCalls(kit.pool, DOC_SELECT).length, 2, '冲突分支必须重读一次现行 sha');
  assert.equal(err.details.current_sha256, SHA_UPDATED, '409 报的是「现在」的 sha，不是 SELECT 时的过期值');
  assert.equal(sqlCalls(kit.pool, REV_INSERT).length, 1);
  assert.equal(committed(kit.pool), 1);
  assert.equal(err.details.doc_id, 'doc_exist0000000000');
  const aud = auditCalls(kit.pool)[0];
  assert.equal(JSON.parse(aud.params[3]).current_sha256, SHA_UPDATED, '审计同口径报现行 sha');
});

test('新建文档并发撞 application_docs_app_type_uq（23505）⇒ 翻 409 doc_exists，不泄漏 500（PR #1385 评审第 5 条）；别的约束不翻译', async () => {
  const kit = requestKit({ extra: {
    [DOC_INSERT]: () => { const e = new Error('dup'); e.code = '23505'; e.constraint = 'application_docs_app_type_uq'; throw e; },
  } });
  const err = await rejectWith(upsertApplicationDoc({
    pool: kit.pool, actorId: OWNER, applicationId: APP_ID, docType: 'overview', body: { content_md: 'hello' }, now,
  }), { code: 'doc_exists', httpStatus: 409 });
  assert.deepEqual(err.details, { application_id: APP_ID, doc_type: 'overview' });
  assert.equal(committed(kit.pool), 0, '事务已回滚');
  assert.equal(rolledBack(kit.pool), 1, '不留半截账（修订/审计随回滚一并消失）');

  const other = requestKit({ extra: {
    [DOC_INSERT]: () => { const e = new Error('dup'); e.code = '23505'; e.constraint = 'application_docs_pkey'; throw e; },
  } });
  let caught = null;
  await upsertApplicationDoc({ pool: other.pool, actorId: OWNER, applicationId: APP_ID, docType: 'overview', body: { content_md: 'hello' }, now })
    .then(() => {}, (e) => { caught = e; });
  assert.ok(!(caught instanceof TransitionError), '非 docs_app_type_uq 的 23505 不许被翻译');
  assert.equal(caught.constraint, 'application_docs_pkey');
});

test('既有文档必须带 base_sha256 才能更新；新建不许带基线', async () => {
  const kit = requestKit({ extra: { [DOC_SELECT]: { rows: [{ id: 'doc_exist0000000000', content_sha256: SHA_HELLO }], rowCount: 1 } } });
  await rejectWith(upsertApplicationDoc({ pool: kit.pool, actorId: OWNER, applicationId: APP_ID, docType: 'overview', body: { content_md: 'x' }, now }),
    { code: 'validation_failed', httpStatus: 400 });
  const fresh = requestKit();
  await rejectWith(upsertApplicationDoc({ pool: fresh.pool, actorId: OWNER, applicationId: APP_ID, docType: 'overview', body: { content_md: 'x', base_sha256: 'e'.repeat(64) }, now }),
    { code: 'validation_failed', httpStatus: 400 });
});

// ── 读侧与列表（可见性 + 参数）──────────────────────────────────────────────

test('文档读侧可见性随应用（§4.1 三档；PR #1385 评审第 1 条：他人的 playground 与 applications.js 同口径回 404，不留存在性探测面）；直属主管可进（只认直属），公开 idea 人人可读', async () => {
  const pgKit = makePool({ ...fetchRowHandler(appRow()), 'FROM application_docs WHERE application_id = $1 ORDER BY doc_type': [] });
  await rejectWith(listApplicationDocs({ pool: pgKit, actorId: OTHER, applicationId: APP_ID }), { code: 'not_found', httpStatus: 404 },
    '他人的 playground：对外按「查无此行」（403 会把存在性泄露给无权看见它的人）');
  await listApplicationDocs({ pool: makePool({ ...fetchRowHandler(appRow()), 'FROM application_docs WHERE application_id = $1 ORDER BY doc_type': [] }), actorId: SUP, applicationId: APP_ID });
  await rejectWith(listApplicationDocs({ pool: makePool(fetchRowHandler(appRow({ status: 'archived' }))), actorId: SUP, applicationId: APP_ID }), { code: 'not_found', httpStatus: 404 }, 'archived 从主管视野消失（四隐同口径）');
  const pubPool = makePool({ ...fetchRowHandler(ideaAppRow()), 'FROM application_docs WHERE application_id = $1 ORDER BY doc_type': [] });
  const out = await listApplicationDocs({ pool: pubPool, actorId: OTHER, applicationId: APP_ID });
  assert.deepEqual(out, { items: [] });
  // 单篇同判据：他人的 playground 也是 404（镜像与 assertDetailVisible 只有一份真值）。
  await rejectWith(getApplicationDoc({ pool: makePool(fetchRowHandler(appRow())), actorId: OTHER, applicationId: APP_ID, docType: 'overview' }),
    { code: 'not_found', httpStatus: 404 });
  await rejectWith(getApplicationDoc({ pool: makePool(fetchRowHandler(ideaAppRow())), actorId: OTHER, applicationId: APP_ID, docType: 'nope' }),
    { code: 'validation_failed', httpStatus: 400 });
  await rejectWith(getApplicationDoc({ pool: makePool({ ...fetchRowHandler(ideaAppRow()), 'WHERE application_id = $1 AND doc_type = $2': { rows: [], rowCount: 0 } }), actorId: OTHER, applicationId: APP_ID, docType: 'overview' }),
    { code: 'not_found', httpStatus: 404 });
});

test('跃迁历史可见性：owner / 直属主管 / admin 三格放行，公开用户 403（跃迁是审批事实，不随 kind 公开）', async () => {
  const listKey = 'FROM application_transitions t';
  await rejectWith(listTransitions({ pool: makePool({ ...fetchRowHandler(appRow()), [ACTOR]: [actorRow({ id: OTHER })], [listKey]: [] }), actorId: OTHER, applicationId: APP_ID }),
    { code: 'forbidden', httpStatus: 403 });
  await rejectWith(listTransitions({ pool: makePool({ ...fetchRowHandler(appRow()), [ACTOR]: [actorRow({ id: OTHER })], [listKey]: [] }), actorId: OTHER, applicationId: APP_ID }),
    { code: 'forbidden', httpStatus: 403 });
  const adminPool = makePool({ ...fetchRowHandler(appRow()), [ACTOR]: [actorRow({ id: ADMIN, is_admin: true })], [listKey]: [{ id: 'atr_2abcdefg3hjkmnpq', application_id: APP_ID, kind: 'playground_to_idea', status: 'pending', requested_by: OWNER, decided_by: null, decided_at: null, decision_note: null, created_at: NOW }] });
  const out = await listTransitions({ pool: adminPool, actorId: ADMIN, applicationId: APP_ID });
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0].status, 'pending');
  const ownerDirect = await listTransitions({ pool: makePool({ ...fetchRowHandler(appRow()), [listKey]: [] }), actorId: OWNER, applicationId: APP_ID });
  assert.deepEqual(ownerDirect, { items: [] });
});

test('issue 列表：status 过滤走参数（缺省 open），非法值 400；跃迁与 issue 都过应用可见性', async () => {
  const pool = makePool({ ...fetchRowHandler(ideaAppRow()), 'FROM application_issues': { rows: [{
    id: 'ais_2abcdefg3hjkmnpq', application_id: APP_ID, source: 'transition', title: '文档门禁未通过：overview',
    body_md: null, status: 'open', severity: 'blocking', evaluation_id: null, line_key: 'docs_gate:overview',
    created_by: null, created_by_kind: 'system', created_at: NOW, closed_by: null, closed_at: null, closed_note: null,
  }], rowCount: 1 } });
  const out = await listApplicationIssues({ pool, actorId: OTHER, applicationId: APP_ID });
  assert.deepEqual(pool.calls[pool.calls.length - 1].params, [APP_ID, 'open']);
  assert.equal(out.items[0].line_key, 'docs_gate:overview');
  await rejectWith(listApplicationIssues({ pool, actorId: OTHER, applicationId: APP_ID, status: 'zombie' }), { code: 'validation_failed', httpStatus: 400 });
});

test('审批工作台：SQL 谓词钉死「主管=直属下级的 playground_to_idea；admin=所有 idea_to_project」，参数 [me, isAdmin, status]', async () => {
  const pool = makePool({ [ACTOR]: [actorRow({ id: SUP })] });
  await listApprovalQueue({ pool, actorId: SUP });
  const q = pool.calls[1];
  assert.deepEqual(q.params, [SUP, false, 'pending']);
  assert.ok(q.sql.includes(`($2::boolean AND t.kind = 'idea_to_project')`), 'admin 支路必须是 is_admin 参数化');
  assert.ok(q.sql.includes(`(t.kind = 'playground_to_idea' AND owner.supervisor_id = $1)`), '主管支路只认直属（等值，不递归）');
  assert.ok(q.sql.includes(`($3 = 'all' OR ($3 = 'pending' AND t.status = 'pending')`));
  // PR #1385 评审第 8 条：展示层不摆按不动的卡——自己发起的（自批必 403）与已归档应用的（裁决必 409）不进队列。
  assert.ok(q.sql.includes('t.requested_by <> $1'), '自己发起的不进自己的队列');
  assert.ok(q.sql.includes(`a.status <> 'archived'`), '已归档应用不进队列');
  const out = await listApprovalQueue({ pool: makePool({ [ACTOR]: [actorRow({ id: SVC, account_type: 'service' })] }) , actorId: SVC });
  assert.deepEqual(out, { items: [], duplicate_check: { status: 'unavailable', pending_evaluation: true } }, '服务账号没有审批工作台');
  await rejectWith(listApprovalQueue({ pool: makePool({ [ACTOR]: [actorRow({ id: SUP })] }), actorId: SUP, status: 'zzz' }), { code: 'validation_failed', httpStatus: 400 });
});

test('枚举与 DDL 对齐（字面抄录 0081 的 CHECK）', () => {
  assert.deepEqual([...TRANSITION_KINDS], ['playground_to_idea', 'idea_to_project']);
  assert.deepEqual([...DOC_TYPES], ['overview', 'requirements', 'design', 'operations', 'decisions', 'links']);
  assert.deepEqual([...GATED_DOC_TYPES], ['overview', 'requirements', 'design', 'operations']);
});
