// 单测：application-shelf 切片 7 后半 **M2** —— 评审 agent 的 run 排队（application-releases + internal.claimRun）。
//
// 覆盖（工单第「测试」节）：
//   ① 预检通过 ⇒ 往**既有** `run_queue` 排一条评审作业（`runs` + `chat_sessions` + `messages` +
//      `run_queue(pending)`）、`application_releases.precheck_run_id` 关联上、release **停在 pending_precheck**；
//   ② 没有 reviewer 工位 ⇒ 不入队、不静默放行（停 pending_precheck + 留原因）；
//   ③ 领取鉴权（双向）：人类容器领评审作业 ⇒ 拒；reviewer 领普通作业 ⇒ 拒；reviewer 领评审作业 ⇒ 成功；
//      人类领普通作业 ⇒ 成功（旧行为零变化）；同类优先 ⇒ 不会被异类卡住队头；
//   ④ 终态回写两条路：通过 ⇒ `pending_approval` + 关 `source='precheck'` 的 open issue；
//      失败/超时 ⇒ `precheck_failed` + `precheck_note` + 开 issue（`created_by_kind='agent'`）。
//
// 假 pool（零 PG / 零网络）：BEGIN 快照 + ROLLBACK 恢复；`run_queue` 的 claim 桩**按 SQL 说的做**
// （实现 ORDER BY 的「同类优先」与 attempts/lease 语义），否则「越权被拒」这条判据在 fake 里会假绿。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createApplicationReleases, settlePrecheckRunOutcome,
  PRECHECK_REVIEW_RUN_KEY, PRECHECK_REVIEW_RUN_KIND, precheckReviewCwd, RELEASE_PRECHECK_ATTEMPTS_CAP,
} from '../src/application-releases.js';
import { claimRun, isReviewerWorkstation } from '../src/internal.js';
// BLOCKER-1（PR #1403）：评审 cwd 的形态要两边都能认——runner 的 `parseProjectsRoRunCwd`（worker 侧
// 唯一入口，红线不许改）与 portal 侧 `projectsRoRunCwdParts`。这两个解析器就是「评审 agent 真的
// 在应用代码目录里跑」的全部承重，以字面钉住。
import { parseProjectsRoRunCwd } from '../../runner/lib/file-tools.js';
import { projectsRoRunCwdParts, PROJECTS_RO_DEST } from '../src/projects-ro.js';
import { SESSION_BOUND_MODEL_COLUMN } from '../src/llm.js';
// 评审暂存（切片 7 最后一环）：预检通过腿现在会在入队前发布只读副本（宿主 fs）；本文件的假库流程
// 测试不钉磁盘形状（那是 reviewer-staging.test.js 的活），用零副作用桩把发布固定成成功，与真盘/环境解耦。
import { makeStagingNoopFs } from './fake-staging-fs.js';

const OWNER = 'u-owner';
const ADMIN = 'u-admin';
const REVIEWER_UID = 'u-reviewer';
const REVIEWER_CONTAINER = 'c-reviewer';
const HUMAN_CONTAINER = 'c-human';
const APP_ID = 'app_aaaaaaaaaaaaaaaa';
const HEAD = 'a'.repeat(39) + '1';
const REVIEW_RUN = 'r'.repeat(36) + '0001';

function makeStore(over = {}) {
  return {
    users: [
      { id: OWNER, fde_name: 'alice', supervisor_id: null, is_admin: false, account_type: 'human', role_name: 'user' },
      { id: ADMIN, fde_name: 'root', supervisor_id: null, is_admin: true, account_type: 'human', role_name: 'admin' },
      { id: REVIEWER_UID, fde_name: 'reviewer-1', supervisor_id: null, is_admin: false, account_type: 'service', role_name: 'reviewer' },
    ],
    apps: [{ id: APP_ID, owner_user_id: OWNER, kind: 'project', status: 'active', display_name: 'Widget', repo_host: 'git.example', repo_org: 'acme', repo_name: 'widget', repo_branch: 'main' }],
    releases: [], docs: [], issues: [], audit: [],
    sessions: [], runs: [], queue: [], messages: [],
    reviewerSeat: { reviewer_user_id: REVIEWER_UID, fde_name: 'reviewer-1', container_id: REVIEWER_CONTAINER },
    seatAbsent: false,
    ...over,
  };
}

const COLS = ['id', 'application_id', 'release_no', 'source_branch', 'commit_sha', 'notes', 'status',
  'precheck_run_id', 'precheck_attempts', 'precheck_note', 'requested_by', 'decided_by', 'decided_at',
  'decision_note', 'created_at'];
const view = (r) => { const o = {}; for (const c of COLS) o[c] = r[c]; return o; };
const isReviewRun = (run) => run?.run_state?.[PRECHECK_REVIEW_RUN_KEY] === PRECHECK_REVIEW_RUN_KIND;

function makePool(store) {
  const handlers = [
    [(s) => s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK', (s) => {
      if (s === 'BEGIN') {
        store.__snap = JSON.parse(JSON.stringify({
          releases: store.releases, docs: store.docs, issues: store.issues, audit: store.audit,
          sessions: store.sessions, runs: store.runs, queue: store.queue, messages: store.messages,
        }));
      }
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
    // reviewer 工位（M2）
    [(s) => s.includes('JOIN containers c ON c.user_id = u.id'), () => ({ rows: store.seatAbsent ? [] : [store.reviewerSeat] })],
    [(s) => s.includes('FROM application_releases WHERE application_id = $1 AND status IN'), (s, p) => ({
      rows: store.releases.filter((r) => r.application_id === p[0] && ['pending_precheck', 'pending_approval'].includes(r.status)),
    })],
    [(s) => s.startsWith('INSERT INTO application_releases'), (s, p) => {
      const [id, application_id, source_branch, commit_sha, notes, requested_by, created_at] = p;
      const row = {
        id, application_id, release_no: null, source_branch, commit_sha, notes, status: 'pending_precheck',
        precheck_run_id: null, precheck_attempts: 0, precheck_note: null,
        requested_by, decided_by: null, decided_at: null, decision_note: null, created_at,
      };
      store.releases.push(row);
      return { rows: [view(row)] };
    }],
    [(s) => s.startsWith('SELECT id, application_id FROM application_releases WHERE id = $1'), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      return { rows: r ? [{ id: r.id, application_id: r.application_id }] : [] };
    }],
    [(s) => s.includes('FOR UPDATE OF r'), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      if (!r) return { rows: [] };
      const a = store.apps.find((x) => x.id === r.application_id);
      return { rows: [{ ...view(r), owner_user_id: a?.owner_user_id ?? null, repo_host: a?.repo_host, repo_org: a?.repo_org, repo_name: a?.repo_name }] };
    }],
    [(s) => s.includes('owner_u.supervisor_id AS owner_supervisor_id'), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      if (!r) return { rows: [] };
      const a = store.apps.find((x) => x.id === r.application_id);
      return { rows: [{ ...view(r), owner_user_id: a?.owner_user_id ?? null, owner_supervisor_id: null }] };
    }],
    [(s) => s.includes('FROM application_docs WHERE application_id = $1'), (s, p) => ({ rows: store.docs.filter((d) => d.application_id === p[0]) })],
    [(s) => s.startsWith('INSERT INTO chat_sessions'), (s, p) => {
      store.sessions.push({ id: p[0], user_id: p[1], title: p[2], status: 'active', cwd: p[3], origin: 'reviewer', subject_type: 'application', subject_id: p[4], mode: 'review', last_seq: 0 });
      return { rows: [{ id: p[0] }] };
    }],
    [(s) => s.startsWith('UPDATE chat_sessions SET last_seq'), (s, p) => {
      const ses = store.sessions.find((x) => x.id === p[0]);
      if (!ses) return { rows: [] };
      ses.last_seq += 1;
      return { rows: [{ last_seq: ses.last_seq }] };
    }],
    // 入队腿的三张表（既有列，形状逐字照 sessions.js#postMessage）
    [(s) => s.startsWith('INSERT INTO runs'), (s, p) => {
      store.runs.push({ id: p[0], session_id: p[1], status: 'queued', trigger_kind: 'synthetic', run_state: JSON.parse(p[2]) });
      return { rows: [{ id: p[0] }] };
    }],
    [(s) => s.startsWith('INSERT INTO messages'), (s, p) => {
      store.messages.push({ id: `msg_${store.messages.length + 1}`, session_id: p[0], run_id: p[1], seq: p[2], role: 'user', content: p[3] });
      return { rows: [] };
    }],
    [(s) => s.startsWith('INSERT INTO run_queue'), (s, p) => {
      // status 是 SQL 字面量（形状逐字照 sessions.js#postMessage：只有两个参数）
      assert.match(s, /VALUES \(\$1, \$2, .pending.\)/, 'run_queue 插入必须沿用既有 pending 形状');
      store.queue.push({ id: `q_${store.queue.length + 1}`, run_id: p[0], container_id: p[1], status: 'pending', attempts: 0, max_attempts: 3, claim_token: null, owner_container_id: null, lease_until: null, claimed_at: null, created_at: store.queue.length + 1 });
      return { rows: [] };
    }],
    [(s) => s.startsWith('SELECT s.user_id AS reviewer_user_id FROM runs r JOIN chat_sessions s'), (s, p) => {
      const run = store.runs.find((x) => x.id === p[0]);
      const ses = store.sessions.find((x) => x.id === run?.session_id);
      return { rows: ses ? [{ reviewer_user_id: ses.user_id }] : [] };
    }],
    // 入队迁移 / 无工位腿
    [(s) => s.includes("SET status = 'pending_precheck', precheck_note = NULL, precheck_run_id = $2"), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      if (r.status !== p[2]) return { rows: [] };
      r.status = 'pending_precheck'; r.precheck_note = null; r.precheck_run_id = p[1]; r.precheck_attempts += 1;
      return { rows: [view(r)] };
    }],
    [(s) => s.includes("SET status = 'pending_precheck', precheck_note = $2"), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      if (r.status !== p[2]) return { rows: [] };
      r.status = 'pending_precheck'; r.precheck_note = p[1];
      // nit（PR #1403）：无工位腿的 attempts 不再裸 `+1`，而是 `LEAST(precheck_attempts + 1, $4)`——
      // fake 按 SQL 说的做（产品代码把 LEAST 删回 `+ 1` ⇒ 本行参数变成 undefined ⇒ 计数照涨，用例红）。
      r.precheck_attempts = Math.min(r.precheck_attempts + 1, Number(p[3]));
      r.precheck_run_id = null;
      return { rows: [view(r)] };
    }],
    // 终态回写（两条路都按 `precheck_run_id` 命中 + 状态守卫）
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
      if (r.status !== p[2]) return { rows: [] };
      r.status = 'precheck_failed'; r.precheck_note = p[1]; r.precheck_attempts += 1;
      return { rows: [view(r)] };
    }],
    [(s) => s.startsWith('UPDATE application_issues'), (s, p) => {
      const [applicationId, closedBy, closedAt, closedNote] = p;
      const lineKey = p.length > 4 ? p[4] : null;
      for (const i of store.issues) {
        if (i.application_id === applicationId && i.source === 'precheck' && i.status === 'open' && (lineKey === null || i.line_key === lineKey)) {
          i.status = 'closed'; i.closed_by = closedBy ?? null; i.closed_at = closedAt; i.closed_note = closedNote;
        }
      }
      return { rows: [] };
    }],
    [(s) => s.startsWith('INSERT INTO application_issues'), (s, p) => {
      const [id, application_id, title, body_md, line_key, created_by, created_by_kind, created_at] = p;
      store.issues.push({ id, application_id, source: 'precheck', title, body_md, status: 'open', severity: 'blocking', line_key, created_by, created_by_kind, created_at });
      return { rows: [] };
    }],
    [(s) => s.startsWith('INSERT INTO audit_log'), (s, p) => {
      store.audit.push({ actor_id: p[0], action: p[1], target: p[2], details: JSON.parse(p[3]) });
      return { rows: [] };
    }],
    // ---- claim 链路 ----
    [(s) => s.startsWith('UPDATE run_queue q') && s.includes('FOR UPDATE SKIP LOCKED'), (s, p) => {
      const [containerId, claimToken, userId, reviewerCaller] = p;
      const now = Date.now();
      const eligible = store.queue.filter((q) => {
        const r = store.runs.find((x) => x.id === q.run_id);
        const ses = store.sessions.find((x) => x.id === r?.session_id);
        return ses?.user_id === userId
          && ['queued', 'running'].includes(r.status)
          && q.attempts < q.max_attempts
          && (q.status === 'pending' || (q.status === 'claimed' && q.lease_until != null && q.lease_until < now));
      });
      if (eligible.length === 0) return { rows: [] };
      // 「同类优先」（SQL 里的 ORDER BY 表达式）：同类在前，同类为空才让异类被领到（然后被门禁拒掉）。
      const sameKind = (q) => Boolean(isReviewRun(store.runs.find((x) => x.id === q.run_id))) === Boolean(reviewerCaller);
      eligible.sort((a, b) => (Number(sameKind(b)) - Number(sameKind(a))) || (a.created_at - b.created_at));
      const q = eligible[0];
      Object.assign(q, { status: 'claimed', claimed_at: now, lease_until: now + 90000, owner_container_id: containerId, claim_token: claimToken, attempts: q.attempts + 1 });
      return { rows: [{ queue_id: q.id, run_id: q.run_id, claim_token: q.claim_token, lease_until: q.lease_until, attempts: q.attempts }] };
    }],
    [(s) => s.startsWith('UPDATE run_queue') && s.includes('GREATEST(attempts - 1, 0)'), (s, p) => {
      const q = store.queue.find((x) => x.run_id === p[0] && x.claim_token === p[1] && x.status === 'claimed');
      if (q) Object.assign(q, { status: 'pending', claimed_at: null, lease_until: null, owner_container_id: null, claim_token: null, attempts: Math.max(q.attempts - 1, 0) });
      return { rows: [] };
    }],
    [(s) => /^UPDATE runs\b/.test(s) && s.includes('FROM chat_sessions s') && s.includes('RETURNING'), (s, p) => {
      const r = store.runs.find((x) => x.id === p[0]);
      if (!r) return { rows: [] };
      const ses = store.sessions.find((x) => x.id === r.session_id);
      if (!ses) return { rows: [] };
      return {
        rows: [{
          id: r.id, session_id: r.session_id, [SESSION_BOUND_MODEL_COLUMN]: 'test-model', cwd: ses.cwd ?? null,
          subject_type: ses.subject_type ?? null, subject_id: ses.subject_id ?? null, mode: ses.mode ?? null,
          trigger_kind: r.trigger_kind ?? null,
          // RETURNING 点了 review_kind 才回这列（与真库同一纪律：漏列 ⇒ 门禁看不见 ⇒ 用例必红）
          ...(s.includes('review_kind') ? { is_review_job: isReviewRun(r) } : {}),
          // copilot B1：真库这列是 `(r.run_state ->> 'host_review_only')::boolean AS review_only`——
          // 假池按 SQL 说的做（从 run_state 取），否则「ticket 导出 review_only:true」这条判据在假库里假绿。
          max_rounds: null, review_only: r.run_state?.host_review_only === true ? true : null,
        }],
      };
    }],
    [(s) => s.includes('FROM messages') && s.includes("role = 'user'") && s.includes('run_id = $1'), (s, p) => ({
      rows: store.messages.filter((m) => m.run_id === p[0]).map((m) => ({ id: m.id, content: m.content, attachments: [] })),
    })],
    // 其余（transcript 投影 / 提示词渲染 / 子 run 快照 / heartbeat 等）：空结果 = 走既有回退分支
    [() => true, () => ({ rows: [] })],
  ];
  const run = (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    const hit = handlers.find(([pred]) => pred(s));
    return Promise.resolve(hit[1](s, params));
  };
  return { query: run, connect: async () => ({ query: run, release() {} }) };
}

function makeService(store, { head = HEAD } = {}) {
  const pool = makePool(store);
  const service = createApplicationReleases({
    pool,
    gitHost: { async readBranchHead() { return head; } },
    now: () => new Date('2026-01-01T00:00:00Z'),
    readSnapshot: async () => ({ snapshot_available: true, partial: false, repos: [{ rel: '', branch: 'main', tracked_count: 0, untracked_count: 0, push_state: 'synced', head_sha: HEAD }] }),
    // B-1（PR #1421）后发布窗口复核腿缺省改读原表（readLocalGitFacts）；本文件只钉排队/领取/回写，
    // 事实形状归 application-releases.test.js ⇒ 注入原表形状的零副作用假件（head 钉到 HEAD）。
    readDriftFacts: async () => ({ present: true, fresh: true, reason: 'ok', has_commit: true, head_sha: HEAD, clean: true }),
    log: { log() {}, warn() {} },
    userSpaceRoot: '/fake-userspace', fs: makeStagingNoopFs(),
  });
  return { service, pool, store };
}

const docs = (sha = HEAD) => ['overview', 'requirements', 'design', 'operations']
  .map((t) => ({ application_id: APP_ID, doc_type: t, content_md: `# ${t}`, source_commit: sha }));

async function rejects(promise) {
  try { await promise; } catch (e) { return e; }
  throw new Error('expected rejection but resolved');
}

/** 种子：一条已入队的评审作业（run + pending 队列行 + reviewer 属主会话）。 */
function seedReviewJob(store, { runId = REVIEW_RUN, reviewerCaller } = {}) {
  const sessionId = 'sess-review-1';
  const owner = reviewerCaller === true ? REVIEWER_UID : OWNER;
  store.sessions.push({ id: sessionId, user_id: owner, cwd: precheckReviewCwd(REVIEWER_UID, APP_ID), subject_type: 'application', subject_id: APP_ID, mode: 'review', last_seq: 1 });
  store.runs.push({ id: runId, session_id: sessionId, status: 'queued', trigger_kind: 'synthetic', run_state: { [PRECHECK_REVIEW_RUN_KEY]: PRECHECK_REVIEW_RUN_KIND, host_review_only: true, release_id: 'rel_x', commit_sha: HEAD, source_branch: 'main' } });
  store.queue.push({ id: 'q-review', run_id: runId, container_id: REVIEWER_CONTAINER, status: 'pending', attempts: 0, max_attempts: 3, claim_token: null, owner_container_id: null, lease_until: null, claimed_at: null, created_at: 1 });
  store.messages.push({ id: 'm-review', run_id: runId, session_id: sessionId, role: 'user', content: '评审作业', seq: 1 });
  const release = {
    id: 'rel_x', application_id: APP_ID, release_no: null, source_branch: 'main', commit_sha: HEAD, notes: null,
    status: 'pending_precheck', precheck_run_id: runId, precheck_attempts: 1, precheck_note: null,
    requested_by: OWNER, decided_by: null, decided_at: null, decision_note: null, created_at: new Date('2026-01-01T00:00:00Z'),
  };
  store.releases.push(release);
  return { sessionId, runId, release };
}

/** 种子：一条普通（人类）作业。 */
function seedHumanJob(store, { runId = 'humanrun1', created_at = 2 } = {}) {
  const sessionId = `sess-${runId}`;
  store.sessions.push({ id: sessionId, user_id: OWNER, cwd: '~/projects/demo', last_seq: 1 });
  store.runs.push({ id: runId, session_id: sessionId, status: 'queued', trigger_kind: 'user_send', run_state: null });
  store.queue.push({ id: `q-${runId}`, run_id: runId, container_id: HUMAN_CONTAINER, status: 'pending', attempts: 0, max_attempts: 3, claim_token: null, owner_container_id: null, lease_until: null, claimed_at: null, created_at });
  store.messages.push({ id: `m-${runId}`, run_id: runId, session_id: sessionId, role: 'user', content: 'hello', seq: 1 });
  return { sessionId, runId };
}

const reviewerUser = { id: REVIEWER_UID, login: 'reviewer-1', role_name: 'reviewer', account_type: 'service' };
const humanUser = { id: OWNER, login: 'alice', role_name: 'user', account_type: 'human' };

// ---------------------------------------------------------------------------
// ① 入队
// ---------------------------------------------------------------------------

test('预检通过 ⇒ 评审作业进既有 run_queue + precheck_run_id 关联 + release 停在 pending_precheck', async () => {
  const s = makeService(makeStore());
  s.store.docs = docs();
  const out = await s.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });

  assert.equal(out.precheck.outcome, 'queued');
  const runId = out.precheck.review_run_id;
  assert.ok(runId, '回体带出评审作业的 run id');
  assert.equal(out.release.status, 'pending_precheck', 'M2：预检过了也不再直跳 pending_approval');
  assert.equal(out.release.precheck_run_id, runId, 'precheck_run_id 不再是死 NULL');
  assert.equal(out.release.precheck_attempts, 1);

  // 队列侧三张表都写到了，且用的是既有列/既有语义（无新表）
  const run = s.store.runs.find((r) => r.id === runId);
  assert.ok(run);
  assert.equal(run.status, 'queued');
  assert.equal(run.trigger_kind, 'synthetic');
  assert.equal(run.run_state[PRECHECK_REVIEW_RUN_KEY], PRECHECK_REVIEW_RUN_KIND);
  // copilot 独立验收 B1：评审 run 的只读隔离必须入队就声明（键名与 internal.js claim SQL 的
  // `(r.run_state ->> 'host_review_only')` 逐字同）——链路：run_state → ticket.review_only →
  // agentd RUN_REVIEW_ONLY=1 → worker 工具面只剩只读三件套（无 shell/写/端口）。
  assert.equal(run.run_state.host_review_only, true, '评审 run 必须声明 host_review_only（§3.5 只读面的唯一开关）');
  assert.equal(run.run_state.release_id, out.release.id);
  assert.equal(run.run_state.commit_sha, HEAD);
  assert.equal(run.run_state.source_branch, 'main');
  assert.equal(run.run_state.application_id, APP_ID);

  const ses = s.store.sessions.find((x) => x.id === run.session_id);
  assert.equal(ses.user_id, REVIEWER_UID, '会话属主必须是 reviewer 服务账号（claim 的天然作用域）');
  assert.equal(ses.subject_type, 'application');
  assert.equal(ses.subject_id, APP_ID);
  assert.equal(ses.cwd, precheckReviewCwd(REVIEWER_UID, APP_ID));
  // BLOCKER-1（PR #1403）：cwd 必须是 runner `resolveRunCwd` 认得的**只读工位形态**（旧值
  // `~/reviews/<app>` 两条形态都不匹配 ⇒ 静默回落到 `~/projects/~/reviews/<app>` 空目录）。
  assert.equal(ses.cwd, `${PROJECTS_RO_DEST}/${REVIEWER_UID}/${APP_ID}`, '评审 cwd = projects_ro 两段安全段');
  assert.ok(parseProjectsRoRunCwd(ses.cwd) === ses.cwd, 'runner 侧解析器必须逐字认下这个 cwd');
  assert.ok(projectsRoRunCwdParts(ses.cwd)?.applicationId === APP_ID, 'portal 侧只读形态解析也要命中');

  const q = s.store.queue.find((x) => x.run_id === runId);
  assert.equal(q.status, 'pending');
  assert.equal(q.container_id, REVIEWER_CONTAINER);
  assert.equal(q.attempts, 0);
  assert.equal(s.store.messages.filter((m) => m.run_id === runId).length, 1, 'ticket 的 task 文本要有');

  const audit = s.store.audit.find((a) => a.action === 'user.release_precheck_ran');
  assert.equal(audit.details.outcome, 'queued');
  assert.equal(audit.details.precheck_run_id, runId);
});

test('没有 reviewer 工位 ⇒ 不入队也不静默放行：停 pending_precheck + 留原因 + 不开 issue', async () => {
  const s = makeService(makeStore({ seatAbsent: true }));
  s.store.docs = docs();
  const out = await s.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  assert.equal(out.precheck.outcome, 'waiting_reviewer');
  assert.equal(out.release.status, 'pending_precheck');
  assert.equal(out.release.precheck_run_id, null);
  assert.match(out.precheck.note, /reviewer 工位/);
  assert.equal(s.store.queue.length, 0);
  assert.equal(s.store.issues.length, 0, '平台缺工位不是 owner 的错');
  assert.equal(s.store.audit.at(-1).details.outcome, 'waiting_reviewer');
  // nit（PR #1403）：无工位是平台状态，不是 owner 的尝试次数 ⇒ admin 反复点不会把计数顶天。
  for (let i = 0; i < 40; i += 1) await s.service.runPlatformPrecheck({ releaseId: out.release.id, actorId: OWNER });
  assert.equal(s.store.releases[0].precheck_attempts, RELEASE_PRECHECK_ATTEMPTS_CAP,
    'waiting_reviewer 腿的 precheck_attempts 封顶（不随重复点击无限涨）');
});

// ---------------------------------------------------------------------------
// ③ 领取鉴权（双向）
// ---------------------------------------------------------------------------

test('isReviewerWorkstation：service+reviewer 才是评审工位（人类挂 reviewer 角色也不算 / 缺列按人类）', () => {
  assert.equal(isReviewerWorkstation(reviewerUser), true);
  assert.equal(isReviewerWorkstation(humanUser), false);
  assert.equal(isReviewerWorkstation({ id: 'x', account_type: 'human', role_name: 'reviewer' }), false);
  assert.equal(isReviewerWorkstation({ id: 'x', account_type: 'service', role_name: 'user' }), false);
  assert.equal(isReviewerWorkstation({ id: 'x' }), false, '旧调用方手拼的 user 没有列 ⇒ fail-closed 当人类');
});

test('人类容器领评审作业 ⇒ 拒（403 review_claim_forbidden），且认领原样退回不烧 attempts', async () => {
  const store = makeStore();
  const { runId } = seedReviewJob(store);
  const pool = makePool(store);
  const err = await rejects(claimRun(pool, {
    container: { id: HUMAN_CONTAINER, user_id: OWNER }, user: humanUser, capacity: 1, holdMs: 10,
  }));
  assert.equal(err.status, 403);
  assert.equal(err.code, 'review_claim_forbidden');
  assert.match(err.message, /评审作业只允许 reviewer/);
  const q = store.queue.find((x) => x.run_id === runId);
  assert.equal(q.status, 'pending', '拒答必须把认领退回（否则人类 poll 一次就吃掉一次 attempts/租约）');
  assert.equal(q.attempts, 0);
  assert.equal(q.claim_token, null);
});

test('reviewer 容器领评审作业 ⇒ 成功（ticket + claimed + attempts=1）', async () => {
  const store = makeStore();
  const { runId } = seedReviewJob(store, { reviewerCaller: true });
  const pool = makePool(store);
  const ticket = await claimRun(pool, {
    container: { id: REVIEWER_CONTAINER, user_id: REVIEWER_UID }, user: reviewerUser, capacity: 1, holdMs: 10,
  });
  assert.ok(ticket, 'reviewer 领评审作业必须成功');
  assert.equal(ticket.run.id, runId);
  assert.equal(ticket.run.attempt, 1);
  assert.equal(ticket.run.cwd, precheckReviewCwd(REVIEWER_UID, APP_ID));
  // copilot 独立验收 B1（ticket 腿）：入队写的 host_review_only 必须经 claim SQL 导出成票面的
  // review_only:true（下游 agentd 仅认这个才置 RUN_REVIEW_ONLY='1'；worker 工具面由此收窄）。
  assert.equal(ticket.run.review_only, true, '评审作业 ticket 必须带 review_only:true');
  // BLOCKER-1：ticket 的 `project.name` 对 projects_ro 形态**不承重**（runner 先匹配只读形态，
  // 绝不拿 project.name 去拼目录）；这里钉住「它是原样透传的全路径」，免人误以为它被剥了前缀。
  assert.equal(ticket.run.project.name, ticket.run.cwd);
  const q = store.queue.find((x) => x.run_id === runId);
  assert.equal(q.status, 'claimed');
  assert.equal(q.attempts, 1);
});

test('reviewer 容器领普通作业 ⇒ 拒（403），并把普通作业原样退回给人类', async () => {
  const store = makeStore();
  const { runId } = seedHumanJob(store);
  // 会话属主改成 reviewer，否则它连候选都看不到（作用域天然隔离）
  store.sessions[0].user_id = REVIEWER_UID;
  const pool = makePool(store);
  const err = await rejects(claimRun(pool, {
    container: { id: REVIEWER_CONTAINER, user_id: REVIEWER_UID }, user: reviewerUser, capacity: 1, holdMs: 10,
  }));
  assert.equal(err.code, 'review_claim_forbidden');
  assert.match(err.message, /只能领评审作业/);
  const q = store.queue.find((x) => x.run_id === runId);
  assert.equal(q.status, 'pending');
  assert.equal(q.attempts, 0);
});

test('人类容器领普通作业 ⇒ 成功（旧行为零变化）', async () => {
  const store = makeStore();
  const { runId } = seedHumanJob(store);
  const ticket = await claimRun(makePool(store), {
    container: { id: HUMAN_CONTAINER, user_id: OWNER }, user: humanUser, capacity: 1, holdMs: 10,
  });
  assert.equal(ticket.run.id, runId);
  assert.equal(ticket.run.review_only, null, '普通作业未声明 host_review_only ⇒ 票面 review_only 恒 null（不把只读面漏给普通 run）');
});

test('同类优先：reviewer 同时有普通与评审作业 ⇒ 领走评审作业（不被异类卡队头）', async () => {
  const store = makeStore();
  seedReviewJob(store, { reviewerCaller: true });
  seedHumanJob(store, { runId: 'humanrun1', created_at: 5 }); // 更晚，但先塞进同一属主
  store.sessions[1].user_id = REVIEWER_UID;
  const ticket = await claimRun(makePool(store), {
    container: { id: REVIEWER_CONTAINER, user_id: REVIEWER_UID }, user: reviewerUser, capacity: 1, holdMs: 10,
  });
  assert.equal(ticket.run.id, REVIEW_RUN, '同类必须优先，不能先撞上普通作业再 403');
  assert.equal(store.queue.find((q) => q.run_id === 'humanrun1').status, 'pending');
});

// ---------------------------------------------------------------------------
// ④ 终态回写
// ---------------------------------------------------------------------------

test('评审通过 ⇒ pending_approval + 清 note + 关 open precheck issue（幂等：重复回写是空操作）', async () => {
  const store = makeStore();
  const { runId, release } = seedReviewJob(store, { reviewerCaller: true });
  release.precheck_note = '旧的失败原因';
  store.issues.push({ id: 'ais_1', application_id: APP_ID, source: 'precheck', title: '旧账', body_md: '', status: 'open', severity: 'blocking', line_key: 'precheck:docs_gate', created_by: null, created_by_kind: 'system', created_at: new Date() });
  const pool = makePool(store);

  const out = await settlePrecheckRunOutcome(pool, { runId, passed: true, log: { log() {}, warn() {} } });
  assert.equal(out.settled, true);
  assert.equal(out.outcome, 'review_passed');
  assert.equal(release.status, 'pending_approval');
  assert.equal(release.precheck_note, null);
  assert.equal(store.issues[0].status, 'closed');
  assert.match(store.issues[0].closed_note, /评审 agent 已通过/);
  assert.equal(store.issues[0].closed_by, REVIEWER_UID, '关单人是跑评审的服务账号');
  assert.equal(store.audit.at(-1).details.outcome, 'review_passed');

  const again = await settlePrecheckRunOutcome(pool, { runId, passed: true });
  assert.equal(again.settled, false, '重复回写（幂等）⇒ 0 行空操作');
  assert.equal(release.status, 'pending_approval');
});

test('评审失败/超时 ⇒ precheck_failed + precheck_note + 开 issue（created_by_kind=agent + created_by=服务账号）', async () => {
  const store = makeStore();
  const { runId, release } = seedReviewJob(store, { reviewerCaller: true });
  const pool = makePool(store);

  const out = await settlePrecheckRunOutcome(pool, {
    runId, passed: false, note: '评审 agent 未通过（state=failed，termination.reason=lease_expired）', log: { log() {}, warn() {} },
  });
  assert.equal(out.settled, true);
  assert.equal(out.outcome, 'review_failed');
  assert.equal(release.status, 'precheck_failed');
  assert.match(release.precheck_note, /lease_expired/);
  const issue = store.issues.find((i) => i.status === 'open');
  assert.ok(issue);
  assert.equal(issue.source, 'precheck');
  assert.equal(issue.line_key, 'precheck:review_agent');
  assert.equal(issue.created_by_kind, 'agent');
  assert.equal(issue.created_by, REVIEWER_UID);
  assert.equal(store.audit.at(-1).details.outcome, 'review_failed');
  assert.equal(store.audit.at(-1).details.issue_id, issue.id);
});

test('回写只认「自己那条 run + 仍在 pending_precheck」：别的 run / 已被裁决的单子一律不动', async () => {
  const store = makeStore();
  const { runId, release } = seedReviewJob(store, { reviewerCaller: true });
  const pool = makePool(store);
  assert.equal((await settlePrecheckRunOutcome(pool, { runId: 'some-other-run', passed: true })).settled, false);
  release.status = 'pending_approval';
  assert.equal((await settlePrecheckRunOutcome(pool, { runId, passed: false, note: '迟到的失败' })).settled, false);
  assert.equal(release.status, 'pending_approval', '已进审批队列的单子不许被迟到的终态打回');
  assert.equal(store.issues.length, 0);
});

test('完整闭环：申请 → 入队 → reviewer 领走 → 终态通过 ⇒ 进审批队列', async () => {
  const s = makeService(makeStore());
  s.store.docs = docs();
  const out = await s.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  const runId = out.precheck.review_run_id;
  // 评审作业会话的属主改挂到 reviewer 工位名下（假库里种子会话就是 REVIEWER_UID ⇒ 直接领）
  const ticket = await claimRun(s.pool, {
    container: { id: REVIEWER_CONTAINER, user_id: REVIEWER_UID }, user: reviewerUser, capacity: 1, holdMs: 10,
  });
  assert.equal(ticket.run.id, runId);
  const settled = await settlePrecheckRunOutcome(s.pool, { runId, passed: true });
  assert.equal(settled.outcome, 'review_passed');
  assert.equal(s.store.releases[0].status, 'pending_approval');
  assert.equal(s.store.audit.map((a) => a.action).join(','),
    'user.release_requested,user.release_precheck_ran,run.claim,user.release_precheck_ran',
    '入队 → 领取（既有 run.claim 审计）→ 终态回写，四步都要有账');
});

// ---------------------------------------------------------------------------
// copilot 独立验收 B1：只读隔离整链的源码钉（入队 run_state 的数据断言见 ①；ticket 导出断言见 ③）。
// 这里钉剩下的两侧：portal claim SQL 的键名、runner 的 env 下行与 worker 的工具面收窄。
// 跨侧读源码是本文件既有纪律（`parseProjectsRoRunCwd` 同一手法）；任何一环掉线 ⇒ 对应正则变红。
// ---------------------------------------------------------------------------

test('copilot B1：host_review_only → claim SQL → RUN_REVIEW_ONLY → worker 只读装配，逐环钉死', async () => {
  const { readFileSync } = await import('node:fs');
  const { REVIEW_ONLY_TOOL_NAMES } = await import('../../runner/lib/review-tools.js');
  // ① portal claim SQL：键名必须与 enqueuePrecheckReviewRun 写的逐字同（漂一个字符 ⇒ review_only 恒 null）。
  const internalSrc = readFileSync(new URL('../src/internal.js', import.meta.url), 'utf8');
  assert.match(internalSrc, /\(r\.run_state ->> 'host_review_only'\)::boolean AS review_only/,
    'internal.js 的 review_only 导出 SQL 变了 ⇒ 同步评审作业链');
  // ② agentd：仅 `=== true` 才置 RUN_REVIEW_ONLY='1'（区分「没声明」与「声明关」）。
  const agentdSrc = readFileSync(new URL('../../runner/agentd.js', import.meta.url), 'utf8');
  assert.match(agentdSrc, /runStart\?\.review_only === true[\s\S]{0,80}childEnv\.RUN_REVIEW_ONLY = '1'/);
  // ③ worker：审查 run 的 registry 与 baseToolSchemas 两处装配点共用只读过滤（少一处 = 没改）。
  const workerSrc = readFileSync(new URL('../../runner/worker.js', import.meta.url), 'utf8');
  assert.match(workerSrc, /executors: reviewOnly \? filterReviewExecutors\(fileTools\.executors\)/,
    'registry 装配点必须过 filterReviewExecutors（审查 run 不给 shell）');
  assert.match(workerSrc, /schemas: reviewOnly \? filterReviewSchemas\(fileTools\.schemas\)/,
    'registry 的 schemas 装配点必须过 filterReviewSchemas');
  assert.match(workerSrc, /const portTools = \(reviewOnly \|\| isSubagent\) \? null : createPortTools/,
    '审查 run 不给端口工具');
  // ④ 工具面事实源：只读三件套，§3.5「docs 只读、只看 staging 副本」的字面落点（无 shell/无写/无端口）。
  assert.deepEqual([...REVIEW_ONLY_TOOL_NAMES].sort(), ['readFile', 'searchText', 'tree']);
});
