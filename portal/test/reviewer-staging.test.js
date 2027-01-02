// 单测：application-shelf 切片 7 最后一环 —— **评审只读副本 staging**（issue #1244，§9.2 / checklist-gate §3.3）。
//
// 判据（任务「测试」节逐条）：
//   ① 预检通过 ⇒ 申请人应用目录的**只读副本**发布进 reviewer 自己的
//      `<userSpaceRoot>/<reviewerFde>/projects_ro/<reviewerUserId>/<applicationId>`（段一=容器归属人），
//      且排除清单生效（`.git`/`node_modules`/`dist`/`.venv`/缓存，含任意深度）；
//   ② 评审 run 终态（`settlePrecheckRunOutcome` 两条路）⇒ 副本消失；
//   ③ 源目录不存在 / 不是目录 ⇒ fail-closed：`precheck_failed` + `precheck_note`，**不开 issue**、不入队；
//   ④ 源被符号链接换根 ⇒ realpath 判据拒（口径同 `projects-ro.js` 既有 `assertRealDirectory`）；
//   ⑤ 重跑预检 ⇒ 原子覆盖（新内容就位、旧内容消失、不留 `.tmp-*`）。
//
// 手段：假 pool（零 PG）+ `mkdtemp` **真盘**（磁盘形状是本切片的本体，桩 fs 只会把要验的东西桩掉）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createApplicationReleases, settlePrecheckRunOutcome } from '../src/application-releases.js';
import { REVIEWER_COPY_EXCLUDES, projectsRoContainerCwd, publishReviewerReviewCopy } from '../src/projects-ro.js';
import { makeStagingNoopFs } from './fake-staging-fs.js';

const OWNER = 'u-owner';
const OWNER_FDE = 'alice';
const ADMIN = 'u-admin';
const REVIEWER_UID = 'u-reviewer';
const REVIEWER_FDE = 'reviewer-1';
const REVIEWER_CONTAINER = 'c-reviewer';
const APP_ID = 'app_aaaaaaaaaaaaaaaa';
const HEAD = 'a'.repeat(39) + '1';

// 真盘舞台：<ROOT>/users/<fde>/{projects,projects_ro}（realpath 化：macOS /var→/private/var 之类不坑判据）
const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'revstage-')));
const USERSPACE = path.join(ROOT, 'users');

function seedWorld({ src = 'ok' } = {}) {
  // src: ok | missing | file | symlink —— 申请人应用目录的四种形态（①③④的用例矩阵）。
  // 整盘先抓后盖：同一舞台串行复用，用例间零串扰（上例留下的目录/链/残留不会泄到下例）。
  fs.rmSync(USERSPACE, { recursive: true, force: true });
  fs.rmSync(path.join(ROOT, 'elsewhere-app'), { recursive: true, force: true });
  const projectsRoot = path.join(USERSPACE, OWNER_FDE, 'projects');
  const srcDir = path.join(projectsRoot, APP_ID);
  fs.mkdirSync(projectsRoot, { recursive: true });
  fs.mkdirSync(path.join(USERSPACE, REVIEWER_FDE, 'projects_ro'), { recursive: true });
  if (src === 'ok' || src === 'symlink') {
    const real = src === 'symlink' ? path.join(ROOT, 'elsewhere-app') : srcDir;
    fs.mkdirSync(path.join(real, 'src'), { recursive: true });
    fs.writeFileSync(path.join(real, 'keep.txt'), 'review me');
    fs.writeFileSync(path.join(real, 'src', 'main.py'), 'print(1)');
    // 排除项（顶层 + 任意深度都要被剪）：
    fs.mkdirSync(path.join(real, '.git'), { recursive: true });
    fs.writeFileSync(path.join(real, '.git', 'HEAD'), 'ref: refs/heads/main');
    fs.mkdirSync(path.join(real, 'node_modules', 'left-pad'), { recursive: true });
    fs.writeFileSync(path.join(real, 'node_modules', 'left-pad', 'index.js'), 'x');
    fs.mkdirSync(path.join(real, 'src', 'node_modules', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(real, 'src', 'node_modules', 'deep', 'inner.txt'), 'deep');
    fs.mkdirSync(path.join(real, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(real, 'dist', 'bundle.js'), 'x');
    fs.mkdirSync(path.join(real, '.venv'), { recursive: true });
    fs.mkdirSync(path.join(real, '__pycache__'), { recursive: true });
    fs.mkdirSync(path.join(real, 'target'), { recursive: true });
    fs.mkdirSync(path.join(real, '.next'), { recursive: true });
    if (src === 'symlink') fs.symlinkSync(real, srcDir, 'dir'); // 源被换成指向别处的符号链（逃逸面）
  } else if (src === 'file') {
    fs.writeFileSync(srcDir, '有行无目录：一个文件冒充应用目录');
  }
  // src === 'missing'：什么都不建（注册表有行、盘上没目录）
  return { srcDir };
}

const cleanFacts = (over = {}) => ({ snapshot_available: true, partial: false, repos: [{ rel: '', branch: 'main', tracked_count: 0, untracked_count: 0, push_state: 'synced', head_sha: HEAD, ...over }] });
const makeDocs = () => ['overview', 'requirements', 'design', 'operations'].map((t) => ({ application_id: APP_ID, doc_type: t, content_md: `# ${t}`, source_commit: HEAD }));

function makeStore() {
  return {
    users: [
      { id: OWNER, fde_name: OWNER_FDE, supervisor_id: null, is_admin: false },
      { id: ADMIN, fde_name: 'root', supervisor_id: null, is_admin: true },
      { id: REVIEWER_UID, fde_name: REVIEWER_FDE, supervisor_id: null, is_admin: false },
    ],
    apps: [{ id: APP_ID, owner_user_id: OWNER, kind: 'project', status: 'active', repo_host: 'git.example', repo_org: 'acme', repo_name: 'widget', repo_branch: 'main' }],
    releases: [], docs: makeDocs(), issues: [], audit: [],
    sessions: [], runs: [], queue: [], messages: [],
    reviewerSeat: { reviewer_user_id: REVIEWER_UID, fde_name: REVIEWER_FDE, container_id: REVIEWER_CONTAINER },
  };
}

const COLS = ['id', 'application_id', 'release_no', 'source_branch', 'commit_sha', 'notes', 'status',
  'precheck_run_id', 'precheck_attempts', 'precheck_note', 'requested_by', 'decided_by', 'decided_at',
  'decision_note', 'created_at'];
const view = (r) => { const o = {}; for (const c of COLS) o[c] = r[c]; return o; };

// 假 pool：形状口径照 precheck-run-queue.test.js，两处**按新 SQL 收紧**——
//   · 入队 UPDATE 多了第 4 参守卫（`precheck_run_id IS NOT DISTINCT FROM $4`）⇒ fake 照做；
//   · settle 清理腿新增 `SELECT fde_name FROM users WHERE id = $1` ⇒ 给它真答案（不建 = 跳过清理，
//     「副本消失」的断言就假绿）。
function makePool(store) {
  const handlers = [
    [(s) => s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK', (s) => {
      if (s === 'BEGIN') {
        store.__snap = JSON.parse(JSON.stringify({ releases: store.releases, docs: store.docs, issues: store.issues, audit: store.audit, sessions: store.sessions, runs: store.runs, queue: store.queue, messages: store.messages }));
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
    // settle 清理腿：「副本在哪个 FDE 根下」的 fde_name 现查。
    [(s) => s === 'SELECT fde_name FROM users WHERE id = $1', (s, p) => {
      const u = store.users.find((x) => x.id === p[0]);
      return { rows: u?.fde_name ? [{ fde_name: u.fde_name }] : [] };
    }],
    [(s) => s.includes('JOIN containers c ON c.user_id = u.id'), () => ({ rows: [store.reviewerSeat] })],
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
    [(s) => s.startsWith('INSERT INTO runs'), (s, p) => {
      store.runs.push({ id: p[0], session_id: p[1], status: 'queued', trigger_kind: 'synthetic', run_state: JSON.parse(p[2]) });
      return { rows: [{ id: p[0] }] };
    }],
    [(s) => s.startsWith('INSERT INTO messages'), (s, p) => {
      store.messages.push({ id: `msg_${store.messages.length + 1}`, session_id: p[0], run_id: p[1], seq: p[2], role: 'user', content: p[3] });
      return { rows: [] };
    }],
    [(s) => s.startsWith('INSERT INTO run_queue'), (s, p) => {
      store.queue.push({ run_id: p[0], container_id: p[1], status: 'pending' });
      return { rows: [] };
    }],
    [(s) => s.startsWith('SELECT s.user_id AS reviewer_user_id FROM runs r JOIN chat_sessions s'), (s, p) => {
      const run = store.runs.find((x) => x.id === p[0]);
      const ses = store.sessions.find((x) => x.id === run?.session_id);
      return { rows: ses ? [{ reviewer_user_id: ses.user_id }] : [] };
    }],
    // 无工位腿（LEAST 封顶）：fake 按 SQL 说的做，否则 waiting 腿永远 0 行 ⇒ lostStatusRace 假摔
    [(s) => s.includes("SET status = 'pending_precheck', precheck_note = $2") && s.includes('LEAST'), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      if (!r || r.status !== p[2]) return { rows: [] };
      r.status = 'pending_precheck'; r.precheck_note = p[1];
      r.precheck_attempts = Math.min(r.precheck_attempts + 1, Number(p[3]));
      r.precheck_run_id = null;
      return { rows: [view(r)] };
    }],
    // 终态回写两条路（按 precheck_run_id 命中 + 状态守卫）
    [(s) => s.includes("SET status = 'pending_approval', precheck_note = NULL") && s.includes('precheck_run_id = $1'), (s, p) => {
      const r = store.releases.find((x) => x.precheck_run_id === p[0] && x.status === 'pending_precheck');
      if (!r) return { rows: [] };
      r.status = 'pending_approval'; r.precheck_note = null;
      return { rows: [{ id: r.id, application_id: r.application_id, commit_sha: r.commit_sha, precheck_attempts: r.precheck_attempts }] };
    }],
    // 入队腿（含第 4 参守卫：`precheck_run_id` 被并发重跑改过 ⇒ 0 行 ⇒ lostStatusRace）
    [(s) => s.includes("SET status = 'pending_precheck', precheck_note = NULL, precheck_run_id = $2"), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      if (!r || r.status !== p[2]) return { rows: [] };
      if ((r.precheck_run_id ?? null) !== (p[3] ?? null)) return { rows: [] };
      r.status = 'pending_precheck'; r.precheck_note = null; r.precheck_run_id = p[1]; r.precheck_attempts += 1;
      return { rows: [view(r)] };
    }],
    // 无工位腿 / 暂存失败腿（同一 SQL 形状：`precheck_failed` + note + attempts+1，按 id + 状态守卫）
    [(s) => s.includes("SET status = 'precheck_failed', precheck_note = $2") && s.includes('precheck_run_id = $1'), (s, p) => {
      const r = store.releases.find((x) => x.precheck_run_id === p[0] && x.status === 'pending_precheck');
      if (!r) return { rows: [] };
      r.status = 'precheck_failed'; r.precheck_note = p[1];
      return { rows: [{ id: r.id, application_id: r.application_id, commit_sha: r.commit_sha, precheck_attempts: r.precheck_attempts }] };
    }],
    [(s) => s.includes("SET status = 'precheck_failed'"), (s, p) => {
      const r = store.releases.find((x) => x.id === p[0]);
      if (!r || r.status !== p[2]) return { rows: [] };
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
    [() => true, () => ({ rows: [] })],
  ];
  const run = (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    const hit = handlers.find(([pred]) => pred(s));
    return Promise.resolve(hit[1](s, params));
  };
  return { query: run, connect: async () => ({ query: run, release() {} }) };
}

function makeHarness({ src = 'ok' } = {}) {
  const world = seedWorld({ src });
  const store = makeStore();
  const pool = makePool(store);
  const service = createApplicationReleases({
    pool,
    gitHost: { async readBranchHead() { return HEAD; } },
    now: () => new Date('2026-01-01T00:00:00Z'),
    readSnapshot: async () => cleanFacts(),
    // B-1（PR #1421）后复核腿缺省读原表 facts（readLocalGitFacts）；本文件钉磁盘副本形状，事实形状归
    // application-releases.test.js ⇒ 注入原表形状的零副作用假件（head 钉到 HEAD）。
    readDriftFacts: async () => ({ present: true, fresh: true, reason: 'ok', has_commit: true, head_sha: HEAD, clean: true }),
    log: { log() {}, warn() {} },
    userSpaceRoot: USERSPACE,
    fs, // 真 fs：磁盘形状就是本切片的判据本体
  });
  // 副本落点 = reviewer 容器归属段 + 应用段（与 `projectsRoContainerCwd` 的容器形状逐字同序）
  const dest = path.join(USERSPACE, REVIEWER_FDE, 'projects_ro', REVIEWER_UID, APP_ID);
  return { service, pool, store, world, dest };
}

test('排除清单常量钉死 §9.2/checklist-gate §3.3 的字面（单一真值，别处不许再抄）', () => {
  for (const name of ['node_modules', '.git', 'dist', 'build', '.venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.cache', '.next', '.nuxt', 'target']) {
    assert.ok(REVIEWER_COPY_EXCLUDES.includes(name), `排除清单缺 ${name}`);
  }
});

test('① 预检通过 ⇒ 副本落进 reviewer 的 projects_ro/<容器归属人 uid>/<appId>，排除项全部缺席', async () => {
  const h = makeHarness();
  const out = await h.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  assert.equal(out.precheck.outcome, 'queued');
  assert.equal(h.store.queue.length, 1, '评审作业仍照常入队（副本发布在入队之前完成）');

  // 落点形状：宿主对应物与容器 cwd 逐字同序（uid 段 = reviewer 自己，第二段 = 应用 id）
  assert.ok(fs.existsSync(path.join(h.dest, 'keep.txt')), '副本必须在盘（runner existsSync 才不炸）');
  assert.equal(fs.readFileSync(path.join(h.dest, 'keep.txt'), 'utf8'), 'review me');
  assert.ok(fs.existsSync(path.join(h.dest, 'src', 'main.py')), '子目录内容跟着进');
  // 排除清单：顶层 + 任意深度
  for (const gone of ['.git', 'node_modules', 'dist', '.venv', '__pycache__', 'target', '.next', path.join('src', 'node_modules')]) {
    assert.ok(!fs.existsSync(path.join(h.dest, gone)), `${gone} 不该进评审副本`);
  }
  // 不留临时目录/旧拷贝残骸（原子发布的落点面干净）
  const reportDir = path.dirname(h.dest);
  assert.deepEqual(fs.readdirSync(reportDir), [APP_ID]);
  assert.equal(path.basename(path.dirname(h.dest)), REVIEWER_UID, '段一 = reviewer 的 user id（容器归属人语义）');
});

test('② 评审终态（通过腿）⇒ 副本消失', async () => {
  const h = makeHarness();
  const out = await h.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  assert.ok(fs.existsSync(h.dest));
  const settled = await settlePrecheckRunOutcome(h.pool, {
    runId: out.precheck.review_run_id, passed: true,
    log: { log() {}, warn() {} }, userSpaceRoot: USERSPACE, fs,
  });
  assert.equal(settled.outcome, 'review_passed');
  assert.ok(!fs.existsSync(h.dest), '终态即删（§9.2/checklist-gate「终态立即删」）');
  assert.ok(!fs.existsSync(path.dirname(h.dest)), '空的报告目录也不留孤儿');
});

test('② 评审终态（失败腿）⇒ 副本同样消失（两条路都要删）', async () => {
  const h = makeHarness();
  const out = await h.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  assert.ok(fs.existsSync(h.dest));
  const settled = await settlePrecheckRunOutcome(h.pool, {
    runId: out.precheck.review_run_id, passed: false, note: '评审 agent 判不通过',
    log: { log() {}, warn() {} }, userSpaceRoot: USERSPACE, fs,
  });
  assert.equal(settled.outcome, 'review_failed');
  assert.ok(!fs.existsSync(h.dest), '失败腿同样删');
});

test('③ 源目录不存在 ⇒ fail-closed：precheck_failed + note，不开 issue、不入队、不落副本', async () => {
  const h = makeHarness({ src: 'missing' });
  const out = await h.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  assert.equal(out.precheck.outcome, 'failed');
  assert.equal(out.release.status, 'precheck_failed');
  assert.match(out.precheck.note, /评审只读副本发布失败/);
  assert.match(out.precheck.note, /目录不存在/);
  assert.equal(h.store.queue.length, 0, '发布失败 ⇒ 评审作业不入队（runner 永远不会被丢进缺目录的 cwd）');
  assert.equal(h.store.issues.length, 0, '发布环节的基础设施错，不开 issue 归 owner 的错');
  assert.ok(!fs.existsSync(path.join(USERSPACE, REVIEWER_FDE, 'projects_ro', REVIEWER_UID)), '失败不留半个目录');
  assert.equal(h.store.audit.at(-1).details.outcome, 'staging_failed');
});

test('③ 源不是目录（有行无目录：文件冒充）⇒ 同样 fail-closed', async () => {
  const h = makeHarness({ src: 'file' });
  const out = await h.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  assert.equal(out.precheck.outcome, 'failed');
  assert.equal(out.release.status, 'precheck_failed');
  assert.match(out.precheck.note, /不是目录/);
  assert.equal(h.store.issues.length, 0);
});

test('④ 源被符号链接换根 ⇒ realpath 判据拒（口径同 projects-ro 既有 assertRealDirectory）', async () => {
  const h = makeHarness({ src: 'symlink' });
  const out = await h.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  assert.equal(out.precheck.outcome, 'failed');
  assert.equal(out.release.status, 'precheck_failed');
  assert.match(out.precheck.note, /符号链接/, '原因里点名链（拒链不拒盘的既有判据）');
  assert.ok(!fs.existsSync(path.join(USERSPACE, REVIEWER_FDE, 'projects_ro', REVIEWER_UID)), '链逃逸的树没进 reviewer 空间');
});

test('⑤ 重跑预检 ⇒ 副本原子覆盖（新内容就位、旧内容消失、不留 tmp/old 残骸）', async () => {
  const h = makeHarness();
  const out1 = await h.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  assert.equal(out1.precheck.outcome, 'queued');
  // owner 修好内容后重跑（状态还在 pending_precheck ⇒ 重跑集内）
  fs.writeFileSync(path.join(h.world.srcDir, 'keep.txt'), 'v2 content');
  fs.writeFileSync(path.join(h.world.srcDir, 'added.txt'), 'new file');
  fs.rmSync(path.join(h.world.srcDir, 'src', 'main.py'));
  const out2 = await h.service.runPlatformPrecheck({ releaseId: out1.release.id, actorId: OWNER });
  assert.equal(out2.outcome, 'queued');
  assert.equal(fs.readFileSync(path.join(h.dest, 'keep.txt'), 'utf8'), 'v2 content', '新内容就位');
  assert.ok(fs.existsSync(path.join(h.dest, 'added.txt')));
  assert.ok(!fs.existsSync(path.join(h.dest, 'src', 'main.py')), '旧内容不残留（整树重发布，不是增量糊）');
  const reportDir = path.dirname(h.dest);
  assert.deepEqual(fs.readdirSync(reportDir), [APP_ID], '不留 .tmp-*/.old-* 残骸');
  // 覆盖后终态删除仍然生效（清理判的是路径，不判内容；runPlatformPrecheck 直接回 review_run_id）
  const settled = await settlePrecheckRunOutcome(h.pool, {
    runId: out2.review_run_id, passed: true,
    log: { log() {}, warn() {} }, userSpaceRoot: USERSPACE, fs,
  });
  assert.equal(settled.outcome, 'review_passed');
  assert.ok(!fs.existsSync(h.dest));
});

test('容器 cwd 与宿主落点逐字同序（段一=容器归属人=评审腿的 reviewer 自己）', async () => {
  const h = makeHarness();
  const out = await h.service.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  const runId = out.precheck.review_run_id;
  const run = h.store.runs.find((r) => r.id === runId);
  const ses = h.store.sessions.find((x) => x.id === run.session_id);
  // 容器内 cwd：/run/erix/projects_ro/<uid>/<appId>
  assert.equal(ses.cwd, projectsRoContainerCwd(REVIEWER_UID, APP_ID));
  // 宿主对应物：<userSpaceRoot>/<reviewerFde>/projects_ro/<uid>/<appId>（bind 源 ↔ 容器目标同两段）
  assert.equal(path.relative(USERSPACE, h.dest), path.join(REVIEWER_FDE, 'projects_ro', REVIEWER_UID, APP_ID));
});

test('无工位腿不受暂存影响（seat 缺席 ⇒ 连副本都不发布，停在 pending_precheck）', async () => {
  seedWorld(); // 抓台：上一例的副本不能泄进本例的「不落副本」断言
  const store = makeStore();
  const pool = makePool(store);
  const orig = pool.query;
  // 把 reviewer 工位查询掰成空集（其余查询原样透传）；⚠ 预检走的是 `pool.connect()` 的 client，
  // 只换 pool.query 拦不到 ⇒ query/connect 一起换。
  const q = (sql, params) => (String(sql).includes('JOIN containers') ? Promise.resolve({ rows: [] }) : orig(sql, params));
  pool.query = q;
  pool.connect = async () => ({ query: q, release() {} });
  const svc = createApplicationReleases({
    pool,
    gitHost: { async readBranchHead() { return HEAD; } },
    now: () => new Date('2026-01-01T00:00:00Z'),
    readSnapshot: async () => cleanFacts(),
    readDriftFacts: async () => ({ present: true, fresh: true, reason: 'ok', has_commit: true, head_sha: HEAD, clean: true }),
    log: { log() {}, warn() {} },
    userSpaceRoot: USERSPACE, fs,
  });
  const out = await svc.requestRelease({ applicationId: APP_ID, actorId: OWNER });
  assert.equal(out.precheck.outcome, 'waiting_reviewer');
  assert.ok(!fs.existsSync(path.join(USERSPACE, REVIEWER_FDE, 'projects_ro', REVIEWER_UID)), '无工位 ⇒ 不发布副本（发布只属于有座的通过腿）');
  assert.match(out.precheck.note, /reviewer 工位/);
});

// ---------------------------------------------------------------------------
// copilot 独立验收 B2（复制侧）：cpSync 期间 owner 的 run 改工作区 ⇒ 复制完复算的源签名与复制前
// 不一致 ⇒ 重试一次；仍在变 ⇒ `reviewer_copy_source_drift` 抛错（调用方走既有 fail-closed 腿）。
// ---------------------------------------------------------------------------

/** 包一层假 fs：`cpSync` 每跑一次就把源根的 stat 结果推进一格（模拟复制期间的目录写入）。 */
function makeDriftFs({ changesAfterFirstCopy = Infinity }) {
  let copyCount = 0;
  let stamps = 0;
  const base = makeStagingNoopFs();
  return {
    ...base,
    statSync: () => ({ mtimeMs: stamps, size: 0 }),
    cpSync: (...args) => {
      copyCount += 1;
      base.cpSync(...args);
      // 第一次复制后源根 mtime 必变；第二次起按参数决定是否继续变（Infinity=一直变，1=只撞一次）。
      if (copyCount === 1 || copyCount < changesAfterFirstCopy) stamps += 1000;
    },
  };
}

test('copilot B2：复制期间源目录一直在变 ⇒ 重试一次后抛 reviewer_copy_source_drift（不发布可疑副本）', () => {
  const driftFs = makeDriftFs({ changesAfterFirstCopy: Infinity });
  assert.throws(
    () => publishReviewerReviewCopy({
      userSpaceRoot: USERSPACE, reviewerFdeName: REVIEWER_FDE, reviewerUserId: REVIEWER_UID,
      ownerFdeName: OWNER_FDE, applicationId: APP_ID, fs: driftFs, log: { log() {}, warn() {} },
    }),
    (err) => err.name === 'ProjectsRoError' && err.code === 'reviewer_copy_source_drift'
      && /重试一次/.test(err.message),
  );
});

test('copilot B2：只在第一次复制时撞上源变更 ⇒ 重试一次发布成功（不因为一次抖动打死单子）', () => {
  const driftFs = makeDriftFs({ changesAfterFirstCopy: 1 });
  const out = publishReviewerReviewCopy({
    userSpaceRoot: USERSPACE, reviewerFdeName: REVIEWER_FDE, reviewerUserId: REVIEWER_UID,
    ownerFdeName: OWNER_FDE, applicationId: APP_ID, fs: driftFs, log: { log() {}, warn() {} },
  });
  assert.ok(out.dest.endsWith(path.join('projects_ro', REVIEWER_UID, APP_ID)), '重试成功的落点形状不变');
});
