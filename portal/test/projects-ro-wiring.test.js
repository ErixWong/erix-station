// issue #1244 切片 10（生产挂接）：projects_ro 的授权/撤销在**生产调用点**生效的钉死用例。
// 覆盖（注入假池 + mkdtemp 假盘，AGENTS §4 测试隔离，零真 DB/容器）：
//   · admin.updateUser 改 supervisor_id ⇒ 库里真相与审计同事务先落，提交后才动文件系统：
//     旧上级 revoke（停活跃 run → 删拷贝 → 审计）先、新上级 sync 补拷贝后；四步序对 admin 不重测
//     （revoke 内部顺序由 projects-ro.test.js 钉死），这里钉的是**接线顺序**与真盘效果。
//   · 上级判据：自指 400 / 不存在 400 / 二元成环 409（supervisor_cycle）。
//   · claim 点（internal.claimRun→tryClaim）：授权已撤 ⇒ 票不送达 + run 就地终态 + 审计，claim 空手归。
//   · execute 点（internal.setRunState 'running'）：同上 ⇒ {state:'finished', readonly_revoked:true}。
//   · 入队点（sessions.postMessage）：授权已撤 ⇒ SessionError(subject_forbidden) + 事务 ROLLBACK
//     （无 run/队列行落账）+ 审计。
//   · 建会话点（sessions.createSession mode=readonly）：拷贝不在盘 ⇒ 拒建（不 INSERT chat_sessions）。
// 非只读路径不变由既有 700+ 条 internal/sessions/routes/admin 用例整体守着（cwd 折叠形态不命中闸口）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AdminError, updateUser } from '../src/admin.js';
import { PROJECTS_RO_DEST } from '../shared/jail-mounts.js';
import { claimRun, setRunState } from '../src/internal.js';
import { createSession, postMessage, SessionError } from '../src/sessions.js';

const TARGET = 'a1000000-0000-4000-8000-000000000001'; // 被改上级的下级（alice）
const SUP_OLD = 'b2000000-0000-4000-8000-000000000002'; // 旧上级（bossold）
const SUP_NEW = 'c3000000-0000-4000-8000-000000000003'; // 新上级（bossnew）
const APP = 'app_abcdefghijklmnpq';

function mkRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pro10-wire-'));
  fs.mkdirSync(path.join(root, 'alice', 'projects', APP), { recursive: true });
  fs.writeFileSync(path.join(root, 'alice', 'projects', APP, 'README.md'), 'v1');
  fs.mkdirSync(path.join(root, 'bossold', 'projects_ro', TARGET, APP), { recursive: true });
  fs.writeFileSync(path.join(root, 'bossold', 'projects_ro', TARGET, APP, 'README.md'), 'v1');
  fs.mkdirSync(path.join(root, 'bossnew', 'projects_ro'), { recursive: true });
  return root;
}
const cleanup = (root) => fs.rmSync(root, { recursive: true, force: true });

/** 通用记录器：所有语句按序 push；分支按 SQL 指纹给最小真实响应（与 projects-ro.test 同法）。 */
function recordingDispatch() {
  const calls = [];
  const dispatch = {
    calls,
    handler: () => ({ rows: [] }),
  };
  dispatch.run = async (sql, params) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    calls.push({ sql: text, params });
    return dispatch.handler(text, params);
  };
  return dispatch;
}
const idxOf = (calls, re, from = 0) => calls.findIndex((c, i) => i >= from && re.test(c.sql));

// ---------------------------------------------------------------------------
// ① admin.updateUser：supervisor_id 变更的提交期收敛（假盘 + 假池）
// ---------------------------------------------------------------------------

test('#1244-P10 改 supervisor_id：UPDATE+审计同事务先提交，提交后旧上级 revoke（停 run→删拷贝→审计）再新上级 sync 补拷贝', async () => {
  const root = mkRoot();
  try {
    const d = recordingDispatch();
    const FDE = { [TARGET]: 'alice', [SUP_OLD]: 'bossold', [SUP_NEW]: 'bossnew' };
    const CURRENT = {
      id: TARGET, login: 'alice', display_name: null, email: null, mail_otp_enabled: false,
      file_upload_enabled: false, totp_login_enabled: false, password_login_enabled: true,
      must_change_password: false, has_totp_enrollment: false, internet_access_enabled: false,
      role_id: 'role-fde', role_name: 'fde', is_admin: false, fde_name: 'alice', status: 'active',
      locale: 'zh-CN', supervisor_id: SUP_OLD,
    };
    const audits = [];
    d.handler = (sql, params) => {
      if (/FROM users JOIN roles r ON r\.id = users\.role_id\s+WHERE users\.id = \$1 FOR UPDATE OF users/.test(sql)) return { rows: [{ ...CURRENT }] };
      if (/SELECT id, supervisor_id, account_type FROM users WHERE id = \$1/.test(sql)) return { rows: [{ id: params[0], supervisor_id: null, account_type: 'human' }] };
      if (/WITH updated AS/.test(sql) && /UPDATE users SET/.test(sql)) {
        return { rows: [{ ...CURRENT, supervisor_id: SUP_NEW, created_at: new Date(), last_activity_at: null, totp_enabled: false }] };
      }
      if (/INSERT INTO audit_log/.test(sql)) {
        const row = JSON.parse(params[3]);
        audits.push({ actor: params[0], action: params[1], details: row });
        // 钉 fs 时机：user_updated 审计落账时旧拷贝**必须还在**（fs 只许在 COMMIT 后动）。
        if (params[1] === 'admin.user_updated') row.__old_copy_present = fs.existsSync(path.join(root, 'bossold', 'projects_ro', TARGET, APP));
        return { rows: [] };
      }
      if (/SELECT fde_name FROM users WHERE id = \$1/.test(sql)) return { rows: [{ fde_name: FDE[params[0]] ?? null }] };
      if (/FROM applications a/.test(sql)) {
        // 授权集合按 supervisor 参数分岔：旧上级已撤（空集），新上级有一条直属应用。
        if (params[0] === SUP_NEW) return { rows: [{ application_id: APP, report_user_id: TARGET, owner_fde_name: 'alice', supervisor_fde_name: 'bossnew', kind: 'playground', updated_at: 'x' }] };
        return { rows: [] };
      }
      if (/FROM runs r/.test(sql)) return { rows: [{ id: 'run-ro-1', session_id: 'sess-ro', run_status: 'running', queue_status: 'claimed', claimed_at: 'ts', attempts: 1 }] };
      if (/UPDATE chat_sessions SET last_seq/.test(sql)) return { rows: [{ last_seq: 9 }] };
      return { rows: [] };
    };
    const pool = { query: d.run, async connect() { return { query: d.run, release() {} }; } };

    const out = await updateUser(pool, TARGET, { supervisor_id: SUP_NEW }, {
      actorId: 'admin-1', config: { userSpaceRoot: root }, log: { warn() {} },
    });
    assert.ok(out.user, 'PATCH 正常返回用户 DTO');

    const c = d.calls;
    const iUpdate = idxOf(c, /UPDATE users SET/);
    const iAudit1 = idxOf(c, /INSERT INTO audit_log/);
    const iCommit = idxOf(c, /^COMMIT$/);
    const iAppOld = c.findIndex((x, i) => i > iCommit && /FROM applications a/.test(x.sql) && x.params?.[0] === SUP_OLD);
    const iCancel = idxOf(c, /UPDATE runs SET status='finished'/, iCommit);
    const iRevokeAudit = c.findIndex((x, i) => i > iCommit && /INSERT INTO audit_log/.test(x.sql) && String(x.params?.[1]) === 'projects_ro.revoke');
    const iAppNew = c.findIndex((x, i) => i > iCommit && /FROM applications a/.test(x.sql) && x.params?.[0] === SUP_NEW);
    // 写与审计同事务、COMMIT 前；文件系统动作全部在 COMMIT 之后（硬删货架同法）。
    assert.ok(iUpdate >= 0 && iUpdate < iAudit1 && iAudit1 < iCommit, `写与审计必须同事务先于 COMMIT：${iUpdate}/${iAudit1}/${iCommit}`);
    // 旧上级先撤（授权空集 → 停活跃 run → revoke 审计），新上级的 sync 在撤销之后。
    assert.ok(iCommit < iAppOld && iAppOld < iCancel && iCancel < iRevokeAudit && iRevokeAudit < iAppNew,
      `顺序必须为 COMMIT < revoke①授权 < ②停 run < revoke 审计 < 新上级 sync：${[iCommit, iAppOld, iCancel, iRevokeAudit, iAppNew]}`);
    const revokeAudit = audits.find((a) => a.action === 'projects_ro.revoke');
    assert.equal(revokeAudit.details.reason, 'supervisor_id_revoked');
    // PR #1396 评审 S2：撤销台账的 actor 是操作的管理员，不是旧主管本人（旧形状把主管记成撤销人）。
    assert.equal(revokeAudit.actor, 'admin-1', 'revoke 审计的 actor 必须是操作管理员');
    assert.deepEqual(revokeAudit.details.stopped_runs, ['run-ro-1'], '活跃只读 run 的取消必须进撤销台账');
    // user_updated 审计落账时旧拷贝还在（fs 没抢在 COMMIT 前动）。
    assert.equal(JSON.parse(JSON.stringify(audits.find((a) => a.action === 'admin.user_updated').details)).__old_copy_present, true);
    // 真盘效果：旧上级的拷贝没了，新上级的拷贝在了（源内容真的复制过来）。
    assert.ok(!fs.existsSync(path.join(root, 'bossold', 'projects_ro', TARGET)), '旧上级手里的拷贝已移除');
    assert.equal(fs.readFileSync(path.join(root, 'bossnew', 'projects_ro', TARGET, APP, 'README.md'), 'utf8'), 'v1', '新上级已补上拷贝');
  } finally { cleanup(root); }
});

test('#1244-P10 上级判据：自指 400 / 上级不存在 400 / 二元成环 409 supervisor_cycle / 非法形状 400', async () => {
  const mkPool = (supRow) => {
    const d = recordingDispatch();
    d.handler = (sql, params) => {
      if (/FOR UPDATE OF users/.test(sql)) return { rows: [{ id: TARGET, login: 'alice', display_name: null, email: null, mail_otp_enabled: false, file_upload_enabled: false, totp_login_enabled: false, password_login_enabled: true, must_change_password: false, has_totp_enrollment: false, internet_access_enabled: false, role_id: 'r', role_name: 'fde', is_admin: false, fde_name: 'alice', status: 'active', locale: 'zh-CN', supervisor_id: null }] };
      if (/SELECT id, supervisor_id, account_type FROM users WHERE id = \$1/.test(sql)) return { rows: supRow ? [{ account_type: 'human', ...supRow }] : [] };
      return { rows: [] };
    };
    return { pool: { query: d.run, async connect() { return { query: d.run, release() {} }; } }, d };
  };
  const cfg = { config: {}, log: { warn() {} } };
  await assert.rejects(updateUser((await mkPool(null)).pool, TARGET, { supervisor_id: TARGET }, cfg),
    (e) => e instanceof AdminError && e.httpStatus === 400 && /不能是用户自己/.test(e.message));
  await assert.rejects(updateUser((await mkPool(null)).pool, TARGET, { supervisor_id: SUP_NEW }, cfg),
    (e) => e.httpStatus === 400 && /不存在/.test(e.message));
  await assert.rejects(updateUser((await mkPool({ id: SUP_NEW, supervisor_id: TARGET })).pool, TARGET, { supervisor_id: SUP_NEW }, cfg),
    (e) => e.code === 'supervisor_cycle' && e.httpStatus === 409);
  await assert.rejects(updateUser((await mkPool(null)).pool, TARGET, { supervisor_id: 'not-a-uuid' }, cfg),
    (e) => e.httpStatus === 400 && e.details?.field === 'supervisor_id');
});

// ---------------------------------------------------------------------------
// ② claim / execute 点（internal.js）
// ---------------------------------------------------------------------------

const RO_CWD = `${PROJECTS_RO_DEST}/${TARGET}/${APP}`;
const SESS_UUID = '7d000000-0000-4000-8000-000000000005'; // fetchSession 有 uuid 形状闸，假 id 必须是合法 uuid

function claimPool(handler) {
  const d = recordingDispatch();
  d.handler = handler;
  return { pool: { query: d.run, async connect() { return { query: d.run, release() {} }; } }, d };
}
const CLAIMED = { queue_id: 'q1', run_id: 'run-1', claim_token: 'tok', lease_until: 'future', attempts: 1 };
const RUN_ROW = {
  id: 'run-1', session_id: 'sess-1', bound_model_name: null, cwd: RO_CWD,
  subject_type: 'application', subject_id: APP, mode: 'readonly', trigger_kind: 'user_send',
  max_rounds: null, review_only: null,
};

test('#1244-P10 claim 点：授权已撤 ⇒ 票不送达（return null）+ run 就地终态（撤销 ② 同源 SQL）+ projects_ro.revoke 审计', async () => {
  const { pool, d } = claimPool((sql) => {
    if (/UPDATE run_queue q/.test(sql) && /FOR UPDATE SKIP LOCKED/.test(sql)) return { rows: [{ ...CLAIMED }] };
    if (/^UPDATE runs r SET model/.test(sql)) return { rows: [{ ...RUN_ROW }] };
    if (/FROM applications a/.test(sql)) return { rows: [] }; // 授权已撤
    if (/UPDATE chat_sessions SET last_seq/.test(sql)) return { rows: [{ last_seq: 3 }] };
    return { rows: [] };
  });
  const ticket = await claimRun(pool, {
    container: { id: 'c1', fde_name: 'bossnew' }, user: { id: SUP_NEW },
    signal: { aborted: true }, userSpaceRoot: '/srv/erix/users', log: { warn() {} },
  });
  assert.equal(ticket, null, '被撤销的只读 run 不许把票交给 worker');
  assert.ok(idxOf(d.calls, /UPDATE runs SET status='finished'/) >= 0, '必须走与撤销 ② 同一条终态 SQL');
  assert.ok(idxOf(d.calls, /UPDATE run_queue SET status='cancelled'/) >= 0);
  assert.ok(idxOf(d.calls, /client_event_id/) >= 0 && idxOf(d.calls, /run_end/) >= 0, '终态必须合成 run_end（事务 B 同源）');
  // N3（PR #1396 评审）：CLAIMED.attempts=1 ⇒ 首次领取、输入从未送达 ⇒ 要打未执行标记。
  assert.ok(idxOf(d.calls, /UPDATE messages SET cancelled_at/) >= 0, '首次领取被撤 ⇒ 输入打 cancelled_at');
  const audit = d.calls.find((c) => /INSERT INTO audit_log/.test(c.sql));
  assert.ok(audit, '复验拒答必须记审计');
  assert.equal(audit.params[1], 'projects_ro.revoke');
  assert.match(JSON.parse(audit.params[3]).reason, /revalidate_rejected@claim:subject_forbidden/);
});

test('#1244-P10 claim 点 N3（PR #1396 评审）：attempts≥2 的重领取被撤 ⇒ 输入已送达过，不打 cancelled_at', async () => {
  const d = recordingDispatch();
  d.handler = (sql) => {
    if (/UPDATE run_queue q/.test(sql) && /FOR UPDATE SKIP LOCKED/.test(sql)) return { rows: [{ ...CLAIMED, attempts: 2 }] };
    if (/^UPDATE runs r SET model/.test(sql)) return { rows: [{ ...RUN_ROW }] };
    if (/FROM applications a/.test(sql)) return { rows: [] }; // 授权已撤
    if (/UPDATE chat_sessions SET last_seq/.test(sql)) return { rows: [{ last_seq: 3 }] };
    return { rows: [] };
  };
  const pool = { query: d.run, async connect() { return { query: d.run, release() {} }; } };
  const ticket = await claimRun(pool, {
    container: { id: 'c1', fde_name: 'bossnew' }, user: { id: SUP_NEW },
    signal: { aborted: true }, userSpaceRoot: '/srv/erix/users', log: { warn() {} },
  });
  assert.equal(ticket, null);
  assert.ok(idxOf(d.calls, /UPDATE runs SET status='finished'/) >= 0, '终态化照旧');
  assert.ok(idxOf(d.calls, /UPDATE messages SET cancelled_at/) === -1, 'attempt≥2 的输入已执行过，不得误标未执行');
});

test('#1244-P10 execute 点（setRunState running）：授权已撤 ⇒ 就地终态 + 审计，回报 finished(readonly_revoked)', async () => {
  const { pool, d } = claimPool((sql) => {
    if (/FROM runs r/.test(sql) && /JOIN chat_sessions s/.test(sql) && /WHERE r\.id = \$1/.test(sql)) {
      return { rows: [{ id: 'run-1', session_id: 'sess-1', status: 'queued', cancel_requested_at: null, rounds: 0, usage: null, error: null, termination: null, user_id: SUP_NEW, project_id: null, cwd: RO_CWD, subject_type: 'application', subject_id: APP, mode: 'readonly' }] };
    }
    if (/FROM applications a/.test(sql)) return { rows: [] }; // 撤销发生在 claim 之后、开跑之前
    if (/UPDATE chat_sessions SET last_seq/.test(sql)) return { rows: [{ last_seq: 3 }] };
    return { rows: [] };
  });
  const res = await setRunState(pool, {
    container: { id: 'c1', fde_name: 'bossnew' }, user: { id: SUP_NEW }, runId: 'run-1', claimToken: 'tok',
    body: { state: 'running' }, config: { userSpaceRoot: '/srv/erix/users' },
  });
  assert.deepEqual(res, { state: 'finished', readonly_revoked: true });
  assert.ok(idxOf(d.calls, /UPDATE runs SET status='finished'/) >= 0);
  assert.ok(d.calls.some((c) => /INSERT INTO audit_log/.test(c.sql) && /revalidate_rejected@execute/.test(String(c.params?.[3]))));
});

// ---------------------------------------------------------------------------
// ③ 入队点 / 建会话点（sessions.js）
// ---------------------------------------------------------------------------

test('#1244-P10 入队点（postMessage）：授权已撤 ⇒ subject_forbidden，事务 ROLLBACK（run/队列行零落账）+ 审计', async () => {
  const d = recordingDispatch();
  d.handler = (sql) => {
    if (/FROM chat_sessions s/.test(sql) && /WHERE s\.id = \$1/.test(sql)) {
      return { rows: [{ id: 'sess-1', user_id: SUP_NEW, project_id: null, cwd: RO_CWD, title: 't', title_source: 'manual', status: 'active', last_seq: 5, origin: 'human', subject_type: 'application', kind: 'main', parent_session_id: null, parent_run_id: null, message_count: 1 }] };
    }
    if (/FROM fde_llm_bindings b/.test(sql)) return { rows: [{ '?column?': 1 }] };
    if (/SELECT id FROM runs WHERE session_id/.test(sql)) return { rows: [] };
    if (/SELECT fde_name FROM users WHERE id = \$1/.test(sql)) return { rows: [{ fde_name: 'bossnew' }] };
    if (/FROM containers/.test(sql)) return { rows: [{ id: 'c1' }] };
    if (/UPDATE chat_sessions SET last_seq/.test(sql)) return { rows: [{ last_seq: 6 }] };
    if (/SELECT subject_type, subject_id, mode FROM chat_sessions/.test(sql)) return { rows: [{ subject_type: 'application', subject_id: APP, mode: 'readonly' }] };
    if (/FROM applications a/.test(sql)) return { rows: [] }; // 授权已撤
    return { rows: [] };
  };
  const pool = { query: d.run, async connect() { return { query: d.run, release() {} }; } };
  await assert.rejects(
    postMessage(pool, { userId: SUP_NEW, sessionId: SESS_UUID, content: '还有多久收尾', config: { userSpaceRoot: '/srv/erix/users' } }),
    (e) => e instanceof SessionError && e.code === 'subject_forbidden' && e.httpStatus === 403,
  );
  assert.ok(idxOf(d.calls, /^ROLLBACK$/) >= 0, '拒答必须连带回滚本事务');
  assert.ok(idxOf(d.calls, /INSERT INTO runs/) === -1 && idxOf(d.calls, /INSERT INTO run_queue/) === -1, 'run/队列行一律不许落账');
  assert.ok(d.calls.some((c) => /INSERT INTO audit_log/.test(c.sql) && /revalidate_rejected@enqueue/.test(String(c.params?.[3]))), '入队点拒答要记审计');
});

test('#1244-P10 建会话点（createSession mode=readonly）：授权已撤/拷贝不在盘 ⇒ 拒建，不写 chat_sessions', async () => {
  const root = mkRoot();
  try {
    const d = recordingDispatch();
    d.handler = (sql, params) => {
      if (/FROM applications WHERE id = \$1/.test(sql)) return { rows: [{ id: APP, owner_user_id: TARGET, kind: 'playground', status: 'active' }] };
      // resolver 的 getUser 现在带 status（PR #1396 B1：停用=撤销授权真值）；本用例两边都 active，
      // 拒因必须仍是**复验闸口**的授权已撤（/FROM applications a/ 空集），不是 resolver 提前拒。
      if (/SELECT id, supervisor_id, status FROM users WHERE id = \$1/.test(sql)) return { rows: [{ id: params[0], supervisor_id: params[0] === TARGET ? SUP_NEW : null, status: 'active' }] };
      if (/SELECT fde_name FROM users WHERE id = \$1/.test(sql)) return { rows: [{ fde_name: 'bossnew' }] };
      if (/FROM applications a/.test(sql)) return { rows: [] }; // 复验时刻授权已撤（resolver 与闸口之间被撤销）
      return { rows: [] };
    };
    const pool = { query: d.run, async connect() { return { query: d.run, release() {} }; } };
    await assert.rejects(
      createSession(pool, {
        userId: SUP_NEW, subjectType: 'application', subjectId: APP, mode: 'readonly', config: { userSpaceRoot: root },
      }),
      (e) => e instanceof SessionError && e.code === 'subject_forbidden',
    );
    assert.ok(idxOf(d.calls, /INSERT INTO chat_sessions/) === -1, '被拒的建会话不许留下半截行');
  } finally { cleanup(root); }
});

// ---------------------------------------------------------------------------
// ⑤ PR #1396 评审 B1：停用必须走通撤销序 + 新建只读会话/run 被拒（假池按 status 语义建模）
// ---------------------------------------------------------------------------

/**
 * 假池按 **users.status 语义**建模授权查询：只有 SQL 带了活状态谓词
 * `o.status IN ('active','awaiting_credential')` / `v.status IN (...)`（PR #1396 复审建议 1/2：
 * 两条判据同源共一段 SQL，口径与全仓对齐 #183/#185），停用侧（disabled）才被过滤掉。这样若判据
 * 漏掉 status 谓词或漂回只认 active 的旧口径（回归），停用者的授权行照样命中 ⇒ 撤销 ① 抛
 * revocation_not_persisted / claim 票照发 / 断言必红——过滤不掩盖真失败；awaiting_credential 侧
 * 命中与否同样受真值控制（建议 2：它是活状态，误删拷贝的用例在这里钉）。
 */
const LIVE_STATUSES = ['active', 'awaiting_credential'];
function statusAwareAuthHandler(truth, row) {
  return (sql) => {
    if (/FROM applications a/.test(sql)) {
      const keepOwner = !/o\.status IN \('active', 'awaiting_credential'\)/.test(sql) || LIVE_STATUSES.includes(truth.ownerStatus);
      const keepSup = !/v\.status IN \('active', 'awaiting_credential'\)/.test(sql) || LIVE_STATUSES.includes(truth.supStatus);
      return { rows: keepOwner && keepSup ? [{ ...row }] : [] };
    }
    return null; // 未命中：交回调用方兜底
  };
}

test('#1244-P10 B1（PR #1396）：报告人停用 ⇒ reconcile 撤销四步序走通（停 run→删拷贝→审计 actor=管理员），不再 409 revocation_not_persisted', async () => {
  const root = mkRoot(); // bossold（直属主管）此刻持有 TARGET 的拷贝
  try {
    const d = recordingDispatch();
    const FDE = { [TARGET]: 'alice', [SUP_OLD]: 'bossold', [SUP_NEW]: 'bossnew' };
    const CURRENT = {
      id: TARGET, login: 'alice', display_name: null, email: null, mail_otp_enabled: false,
      file_upload_enabled: false, totp_login_enabled: false, password_login_enabled: true,
      must_change_password: false, has_totp_enrollment: false, internet_access_enabled: false,
      role_id: 'role-fde', role_name: 'fde', is_admin: false, fde_name: 'alice', status: 'active',
      locale: 'zh-CN', supervisor_id: SUP_OLD,
    };
    // 真值账（假池语义数据源）：PATCH 提交时翻成 disabled ⇒ 授权查询按谓词过滤。
    const truth = { ownerStatus: 'active', supStatus: 'active' };
    const audits = [];
    const warnings = [];
    const auth = statusAwareAuthHandler(truth, { application_id: APP, report_user_id: TARGET, owner_fde_name: 'alice', supervisor_fde_name: 'bossold', kind: 'playground', updated_at: 'x' });
    d.handler = (sql, params) => {
      if (/FROM users JOIN roles r ON r\.id = users\.role_id\s+WHERE users\.id = \$1 FOR UPDATE OF users/.test(sql)) return { rows: [{ ...CURRENT }] };
      if (/WITH updated AS/.test(sql) && /UPDATE users SET/.test(sql)) {
        truth.ownerStatus = 'disabled'; // DB 真相落账（COMMIT 前）：停用不改 supervisor_id、不动应用
        return { rows: [{ ...CURRENT, status: 'disabled', created_at: new Date(), last_activity_at: null, totp_enabled: false }] };
      }
      if (/INSERT INTO audit_log/.test(sql)) { audits.push({ actor: params[0], action: params[1], details: JSON.parse(params[3]) }); return { rows: [] }; }
      if (/SELECT fde_name FROM users WHERE id = \$1/.test(sql)) return { rows: [{ fde_name: FDE[params[0]] ?? null }] };
      if (/SELECT id FROM users WHERE supervisor_id = \$1/.test(sql)) return { rows: [] }; // 目标名下无下级
      const hit = auth(sql);
      if (hit) return hit;
      if (/FROM runs r/.test(sql)) return { rows: [{ id: 'run-ro-1', session_id: 'sess-ro', run_status: 'running', queue_status: 'claimed', claimed_at: 'ts', attempts: 1 }] };
      if (/UPDATE chat_sessions SET last_seq/.test(sql)) return { rows: [{ last_seq: 9 }] };
      return { rows: [] };
    };
    const pool = { query: d.run, async connect() { return { query: d.run, release() {} }; } };
    await updateUser(pool, TARGET, { status: 'disabled' }, { actorId: 'admin-1', config: { userSpaceRoot: root }, log: { warn: (m) => warnings.push(String(m)) } });

    const c = d.calls;
    const iCommit = idxOf(c, /^COMMIT$/);
    const iApp = idxOf(c, /FROM applications a/, iCommit);
    const iCancel = idxOf(c, /UPDATE runs SET status='finished'/, iCommit);
    const iRevokeAudit = c.findIndex((x, i) => i > iCommit && /INSERT INTO audit_log/.test(x.sql) && String(x.params?.[1]) === 'projects_ro.revoke');
    // 撤销四步序：①授权现查 → ②停活跃 run → ④审计（③删拷贝看盘）；任何一环缺 status 谓词都会让 ① 抛、后面全没。
    assert.ok(iCommit >= 0 && iApp >= 0 && iApp < iCancel && iCancel < iRevokeAudit,
      `停用路径必须走通 revoke ①→②→④：${[iCommit, iApp, iCancel, iRevokeAudit]}`);
    assert.match(c[iApp].sql, /o\.status IN \('active', 'awaiting_credential'\)/, '授权集合判据必须带报告人活状态谓词（复审建议 2 口径）');
    assert.match(c[iApp].sql, /v\.status IN \('active', 'awaiting_credential'\)/, '授权集合判据必须带主管活状态谓词（复审建议 2 口径）');
    const revokeAudit = audits.find((a) => a.action === 'projects_ro.revoke');
    assert.equal(revokeAudit.details.reason, 'report_disabled');
    assert.equal(revokeAudit.actor, 'admin-1', 'S2：撤销审计 actor = 操作管理员');
    assert.deepEqual(revokeAudit.details.stopped_runs, ['run-ro-1'], '② 的停 run 必须落账');
    assert.ok(!fs.existsSync(path.join(root, 'bossold', 'projects_ro', TARGET)), '③ 旧拷贝必须删除');
    assert.equal(warnings.filter((w) => w.includes('reconcile after user update failed')).length, 0,
      `reconcile 不许降级（撤销 ① 抛错会被 catch 成 warn）：${JSON.stringify(warnings)}`);
  } finally { cleanup(root); }
});

test('#1244-P10 B1（PR #1396）enabled 分支：disabled→active 启用 ⇒ reconcile 按授权真值重新发布拷贝', async () => {
  const root = mkRoot();
  try {
    // 模拟已停用后的收口结果：拷贝已不在盘，truth.status=disabled。
    fs.rmSync(path.join(root, 'bossold', 'projects_ro', TARGET), { recursive: true, force: true });
    const d = recordingDispatch();
    const FDE = { [TARGET]: 'alice', [SUP_OLD]: 'bossold' };
    const CURRENT = {
      id: TARGET, login: 'alice', display_name: null, email: null, mail_otp_enabled: false,
      file_upload_enabled: false, totp_login_enabled: false, password_login_enabled: true,
      must_change_password: false, has_totp_enrollment: false, internet_access_enabled: false,
      role_id: 'role-fde', role_name: 'fde', is_admin: false, fde_name: 'alice', status: 'disabled',
      locale: 'zh-CN', supervisor_id: SUP_OLD,
    };
    const truth = { ownerStatus: 'disabled', supStatus: 'active' };
    const auth = statusAwareAuthHandler(truth, { application_id: APP, report_user_id: TARGET, owner_fde_name: 'alice', supervisor_fde_name: 'bossold', kind: 'playground', updated_at: 'x' });
    d.handler = (sql, params) => {
      if (/FROM users JOIN roles r ON r\.id = users\.role_id\s+WHERE users\.id = \$1 FOR UPDATE OF users/.test(sql)) return { rows: [{ ...CURRENT }] };
      if (/WITH updated AS/.test(sql) && /UPDATE users SET/.test(sql)) {
        truth.ownerStatus = 'active';
        return { rows: [{ ...CURRENT, status: 'active', created_at: new Date(), last_activity_at: null, totp_enabled: false }] };
      }
      if (/INSERT INTO audit_log/.test(sql)) return { rows: [] };
      if (/SELECT fde_name FROM users WHERE id = \$1/.test(sql)) return { rows: [{ fde_name: FDE[params[0]] ?? null }] };
      if (/SELECT id FROM users WHERE supervisor_id = \$1/.test(sql)) return { rows: [] };
      const hit = auth(sql);
      if (hit) return hit;
      if (/UPDATE chat_sessions SET last_seq/.test(sql)) return { rows: [{ last_seq: 1 }] };
      return { rows: [] };
    };
    const pool = { query: d.run, async connect() { return { query: d.run, release() {} }; } };
    await updateUser(pool, TARGET, { status: 'active' }, { actorId: 'admin-1', config: { userSpaceRoot: root }, log: { warn() {} } });
    assert.equal(fs.readFileSync(path.join(root, 'bossold', 'projects_ro', TARGET, APP, 'README.md'), 'utf8'), 'v1',
      '启用 ⇒ 授权真值恢复，sync 必须把拷贝重新发布回主管面');
  } finally { cleanup(root); }
});

test('#1244-P10 B1（PR #1396）：报告人停用 ⇒ 新建只读会话被 resolver 拒（user_disabled，403），零 INSERT', async () => {
  const d = recordingDispatch();
  d.handler = (sql, params) => {
    if (/FROM applications WHERE id = \$1/.test(sql)) return { rows: [{ id: APP, owner_user_id: TARGET, kind: 'playground', status: 'active' }] };
    // resolver 的 getUser 现在带 status；owner(TARGET) 已停用 ⇒ 主管只读支必须拒。
    if (/SELECT id, supervisor_id, status FROM users WHERE id = \$1/.test(sql)) {
      return { rows: [{ id: params[0], supervisor_id: params[0] === TARGET ? SUP_NEW : null, status: params[0] === TARGET ? 'disabled' : 'active' }] };
    }
    if (/SELECT fde_name FROM users WHERE id = \$1/.test(sql)) return { rows: [{ fde_name: 'bossnew' }] };
    return { rows: [] };
  };
  const pool = { query: d.run, async connect() { return { query: d.run, release() {} }; } };
  await assert.rejects(
    createSession(pool, { userId: SUP_NEW, subjectType: 'application', subjectId: APP, mode: 'readonly', config: {} }),
    (e) => e instanceof SessionError && e.code === 'user_disabled' && e.httpStatus === 403,
  );
  assert.ok(idxOf(d.calls, /INSERT INTO chat_sessions/) === -1, '停用者的新只读会话不许落库');
});

test('#1244-P10 B1（PR #1396）：报告人停用 ⇒ 新只读 run 在 claim 点被拒（授权查询按 status 语义过滤，缺谓词此用例必红）', async () => {
  const d = recordingDispatch();
  d.handler = (sql) => {
    if (/UPDATE run_queue q/.test(sql) && /FOR UPDATE SKIP LOCKED/.test(sql)) return { rows: [{ ...CLAIMED }] };
    if (/^UPDATE runs r SET model/.test(sql)) return { rows: [{ ...RUN_ROW }] };
    if (/FROM applications a/.test(sql)) {
      // 报告人停用：带活状态谓词 ⇒ 空集（授权已撤）；不带谓词（回归）⇒ 行返回、票照发。
      const honorsOwnerStatus = /o\.status IN \('active', 'awaiting_credential'\)/.test(sql);
      return { rows: honorsOwnerStatus ? [] : [{ application_id: APP, report_user_id: TARGET, owner_fde_name: 'alice' }] };
    }
    if (/UPDATE chat_sessions SET last_seq/.test(sql)) return { rows: [{ last_seq: 3 }] };
    return { rows: [] };
  };
  const pool = { query: d.run, async connect() { return { query: d.run, release() {} }; } };
  const ticket = await claimRun(pool, {
    container: { id: 'c1', fde_name: 'bossnew' }, user: { id: SUP_NEW },
    signal: { aborted: true }, log: { warn() {} },
  });
  assert.equal(ticket, null, '停用报告人的授权真值已撤 ⇒ 票不许送达（若判据漏 status，此处会拿到票）');
  assert.ok(idxOf(d.calls, /UPDATE runs SET status='finished'/) >= 0, '被拒 ⇒ 就地终态化');
  assert.ok(d.calls.some((c) => /INSERT INTO audit_log/.test(c.sql) && /revalidate_rejected@claim:subject_forbidden/.test(String(c.params?.[3]))));
});

// ---------------------------------------------------------------------------
// ⑥ PR #1396 复审建议 1/2：主管侧 status 谓词与「活状态」口径在生产调用点的语义钉死
// ---------------------------------------------------------------------------

test('#1244-P10 复审建议 1：主管停用（报告人 active）⇒ 单条形判据不命中，claim 点拒票 + 就地终态（修复前单条形缺 v 谓词，此处会照发）', async () => {
  const truth = { ownerStatus: 'active', supStatus: 'disabled' };
  const auth = statusAwareAuthHandler(truth, { application_id: APP, report_user_id: TARGET, owner_fde_name: 'alice' });
  const { pool, d } = claimPool((sql) => {
    if (/UPDATE run_queue q/.test(sql) && /FOR UPDATE SKIP LOCKED/.test(sql)) return { rows: [{ ...CLAIMED }] };
    if (/^UPDATE runs r SET model/.test(sql)) return { rows: [{ ...RUN_ROW }] };
    const hit = auth(sql);
    if (hit) return hit;
    if (/UPDATE chat_sessions SET last_seq/.test(sql)) return { rows: [{ last_seq: 3 }] };
    return { rows: [] };
  });
  const ticket = await claimRun(pool, {
    container: { id: 'c1', fde_name: 'bossnew' }, user: { id: SUP_NEW },
    signal: { aborted: true }, log: { warn() {} },
  });
  assert.equal(ticket, null, '主管停用 ⇒ 授权真值已撤，票不许送达（单条形判据必须带 v.status 谓词）');
  assert.ok(idxOf(d.calls, /UPDATE runs SET status='finished'/) >= 0, '被拒 ⇒ 就地终态化');
  assert.ok(d.calls.some((c) => /INSERT INTO audit_log/.test(c.sql) && /revalidate_rejected@claim:subject_forbidden/.test(String(c.params?.[3]))));
});

test('#1244-P10 复审建议 2：两侧 awaiting_credential（活状态，#183/#185）⇒ 授权仍命中，claim 票照发（判据漂回只认 active 时此处误撤）', async () => {
  const truth = { ownerStatus: 'awaiting_credential', supStatus: 'awaiting_credential' };
  const auth = statusAwareAuthHandler(truth, { application_id: APP, report_user_id: TARGET, owner_fde_name: 'alice' });
  const { pool, d } = claimPool((sql) => {
    if (/UPDATE run_queue q/.test(sql) && /FOR UPDATE SKIP LOCKED/.test(sql)) return { rows: [{ ...CLAIMED }] };
    if (/^UPDATE runs r SET model/.test(sql)) return { rows: [{ ...RUN_ROW }] };
    const hit = auth(sql);
    if (hit) return hit;
    if (/UPDATE chat_sessions SET last_seq/.test(sql)) return { rows: [{ last_seq: 3 }] };
    return { rows: [] };
  });
  const ticket = await claimRun(pool, {
    container: { id: 'c1', fde_name: 'bossnew' }, user: { id: SUP_NEW },
    signal: { aborted: true }, log: { warn() {} },
  });
  assert.notEqual(ticket, null, 'awaiting_credential 是活状态 ⇒ 票必须送达（缺凭据 ≠ 撤销）');
  assert.ok(idxOf(d.calls, /UPDATE runs SET status='finished'/) === -1, '活状态不得触发就地终态');
  assert.ok(!d.calls.some((c) => /INSERT INTO audit_log/.test(c.sql) && /revalidate_rejected/.test(String(c.params?.[3]))), '活状态不记撤销审计');
});

test('#1244-P10 复审建议 2（口径对齐）：PATCH awaiting_credential→disabled ⇒ disabledNow 按「非 disabled → disabled」触发，撤销四步序走通（旧口径 from 只认 active 会漏撤）', async () => {
  const root = mkRoot(); // bossold（直属主管）此刻持有 TARGET 的拷贝
  try {
    const d = recordingDispatch();
    const FDE = { [TARGET]: 'alice', [SUP_OLD]: 'bossold' };
    const CURRENT = {
      id: TARGET, login: 'alice', display_name: null, email: null, mail_otp_enabled: false,
      file_upload_enabled: false, totp_login_enabled: false, password_login_enabled: true,
      must_change_password: false, has_totp_enrollment: false, internet_access_enabled: false,
      role_id: 'role-fde', role_name: 'fde', is_admin: false, fde_name: 'alice', status: 'awaiting_credential',
      locale: 'zh-CN', supervisor_id: SUP_OLD,
    };
    const truth = { ownerStatus: 'awaiting_credential', supStatus: 'active' };
    const audits = [];
    const auth = statusAwareAuthHandler(truth, { application_id: APP, report_user_id: TARGET, owner_fde_name: 'alice', supervisor_fde_name: 'bossold', kind: 'playground', updated_at: 'x' });
    d.handler = (sql, params) => {
      if (/FROM users JOIN roles r ON r\.id = users\.role_id\s+WHERE users\.id = \$1 FOR UPDATE OF users/.test(sql)) return { rows: [{ ...CURRENT }] };
      if (/WITH updated AS/.test(sql) && /UPDATE users SET/.test(sql)) {
        truth.ownerStatus = 'disabled';
        return { rows: [{ ...CURRENT, status: 'disabled', created_at: new Date(), last_activity_at: null, totp_enabled: false }] };
      }
      if (/INSERT INTO audit_log/.test(sql)) { audits.push({ actor: params[0], action: params[1], details: JSON.parse(params[3]) }); return { rows: [] }; }
      if (/SELECT fde_name FROM users WHERE id = \$1/.test(sql)) return { rows: [{ fde_name: FDE[params[0]] ?? null }] };
      if (/SELECT id FROM users WHERE supervisor_id = \$1/.test(sql)) return { rows: [] };
      const hit = auth(sql);
      if (hit) return hit;
      if (/FROM runs r/.test(sql)) return { rows: [{ id: 'run-ro-1', session_id: 'sess-ro', run_status: 'running', queue_status: 'claimed', claimed_at: 'ts', attempts: 1 }] };
      if (/UPDATE chat_sessions SET last_seq/.test(sql)) return { rows: [{ last_seq: 9 }] };
      return { rows: [] };
    };
    const pool = { query: d.run, async connect() { return { query: d.run, release() {} }; } };
    await updateUser(pool, TARGET, { status: 'disabled' }, { actorId: 'admin-1', config: { userSpaceRoot: root }, log: { warn() {} } });
    const revokeAudit = audits.find((a) => a.action === 'projects_ro.revoke');
    assert.ok(revokeAudit, 'from=awaiting_credential 的停用也是撤销：四步序审计必须落账（旧 disabledNow 只认 from active ⇒ 漏撤）');
    assert.equal(revokeAudit.details.reason, 'report_disabled');
    assert.ok(!fs.existsSync(path.join(root, 'bossold', 'projects_ro', TARGET)), '主管手里的拷贝已移除');
  } finally { cleanup(root); }
});

// ---------------------------------------------------------------------------
// ⑦ PR #1396 复审建议 3：revokePair 的空值守卫与「逐条不互相拖累」
// ---------------------------------------------------------------------------

const BOB = 'd4000000-0000-4000-8000-000000000007'; // TARGET 的直属下级（bob）

test('#1244-P10 复审建议 3：主管（被停用的目标）无 fde_name ⇒ revokePair 直接跳过（不再 400 冒泡、不产生半截撤销），同轮其余撤销照常', async () => {
  const root = mkRoot(); // bossold（TARGET 的上级）此刻持有 TARGET 的拷贝
  try {
    const d = recordingDispatch();
    // TARGET 是「没工位的主管」：fde_name NULL（未注册），fdeOf(TARGET)=null。
    const FDE = { [TARGET]: null, [SUP_OLD]: 'bossold' };
    const CURRENT = {
      id: TARGET, login: 'alice', display_name: null, email: null, mail_otp_enabled: false,
      file_upload_enabled: false, totp_login_enabled: false, password_login_enabled: true,
      must_change_password: false, has_totp_enrollment: false, internet_access_enabled: false,
      role_id: 'role-fde', role_name: 'fde', is_admin: false, fde_name: null, status: 'active',
      locale: 'zh-CN', supervisor_id: SUP_OLD,
    };
    const truth = { ownerStatus: 'active', supStatus: 'active' };
    const audits = [];
    const warnings = [];
    const auth = statusAwareAuthHandler(truth, { application_id: APP, report_user_id: TARGET, owner_fde_name: 'x', supervisor_fde_name: 'bossold', kind: 'playground', updated_at: 'x' });
    d.handler = (sql, params) => {
      if (/FROM users JOIN roles r ON r\.id = users\.role_id\s+WHERE users\.id = \$1 FOR UPDATE OF users/.test(sql)) return { rows: [{ ...CURRENT }] };
      if (/WITH updated AS/.test(sql) && /UPDATE users SET/.test(sql)) {
        truth.ownerStatus = 'disabled'; truth.supStatus = 'disabled';
        return { rows: [{ ...CURRENT, status: 'disabled', created_at: new Date(), last_activity_at: null, totp_enabled: false }] };
      }
      if (/INSERT INTO audit_log/.test(sql)) { audits.push({ actor: params[0], action: params[1], details: JSON.parse(params[3]) }); return { rows: [] }; }
      if (/SELECT fde_name FROM users WHERE id = \$1/.test(sql)) return { rows: [{ fde_name: FDE[params[0]] ?? null }] };
      if (/SELECT id FROM users WHERE supervisor_id = \$1/.test(sql)) return { rows: params[0] === TARGET ? [{ id: BOB }] : [] };
      const hit = auth(sql);
      if (hit) return hit;
      if (/FROM runs r/.test(sql)) return { rows: [] };
      return { rows: [] };
    };
    const pool = { query: d.run, async connect() { return { query: d.run, release() {} }; } };
    await updateUser(pool, TARGET, { status: 'disabled' }, { actorId: 'admin-1', config: { userSpaceRoot: root }, log: { warn: (m) => warnings.push(String(m)) } });
    // 上级的撤销照常走通（report_disabled）；以无工位主管为轴的 supervisor_disabled 整对跳过：
    // 修复前 revoke ③ 对 fde_name=null 拼路径抛 validation_failed 400，从 reconcile 冒出来只会留
    // 一条降级告警（本用例钉「无告警、无半截撤销查询」——旧形状在这里先查了 ①② 再炸 ③）。
    assert.ok(audits.some((a) => a.action === 'projects_ro.revoke' && a.details.reason === 'report_disabled'), '上级手里的拷贝撤销照常');
    assert.ok(!fs.existsSync(path.join(root, 'bossold', 'projects_ro', TARGET)));
    const iCommit = idxOf(d.calls, /^COMMIT$/);
    assert.ok(!d.calls.some((c, i) => i > iCommit && /FROM applications a/.test(c.sql) && c.params?.[0] === TARGET),
      '无工位主管 ⇒ 这一对连撤销 ① 都不该发起（syncSupervisor 同形的早返回，而不是查了半截再抛）');
    assert.deepEqual(warnings, [], `reconcile 不许有任何降级/告警：${JSON.stringify(warnings)}`);
  } finally { cleanup(root); }
});

test('#1244-P10 复审建议 3：disabledNow 逐条 try/catch——第一条撤销（report_disabled）失败不拖死后续下级的 supervisor_disabled 撤销', async () => {
  const root = mkRoot(); // bossold 持有 TARGET 的拷贝；再给 TARGET（作为主管）挂上 bob 的拷贝
  fs.mkdirSync(path.join(root, 'alice', 'projects_ro', BOB, 'app_zzzzzzzzzzzzzzqr'), { recursive: true });
  try {
    const d = recordingDispatch();
    const FDE = { [TARGET]: 'alice', [SUP_OLD]: 'bossold', [BOB]: 'bob' };
    const CURRENT = {
      id: TARGET, login: 'alice', display_name: null, email: null, mail_otp_enabled: false,
      file_upload_enabled: false, totp_login_enabled: false, password_login_enabled: true,
      must_change_password: false, has_totp_enrollment: false, internet_access_enabled: false,
      role_id: 'role-fde', role_name: 'fde', is_admin: false, fde_name: 'alice', status: 'active',
      locale: 'zh-CN', supervisor_id: SUP_OLD,
    };
    const truth = { ownerStatus: 'disabled', supStatus: 'disabled' }; // COMMIT 即撤销（两侧视角都是 disabled=alice）
    const audits = [];
    const warnings = [];
    const auth = statusAwareAuthHandler(truth, { application_id: APP, report_user_id: TARGET, owner_fde_name: 'alice', supervisor_fde_name: 'bossold', kind: 'playground', updated_at: 'x' });
    d.handler = (sql, params) => {
      if (/FROM users JOIN roles r ON r\.id = users\.role_id\s+WHERE users\.id = \$1 FOR UPDATE OF users/.test(sql)) return { rows: [{ ...CURRENT }] };
      if (/WITH updated AS/.test(sql) && /UPDATE users SET/.test(sql)) {
        return { rows: [{ ...CURRENT, status: 'disabled', created_at: new Date(), last_activity_at: null, totp_enabled: false }] };
      }
      if (/INSERT INTO audit_log/.test(sql)) { audits.push({ actor: params[0], action: params[1], details: JSON.parse(params[3]) }); return { rows: [] }; }
      if (/SELECT fde_name FROM users WHERE id = \$1/.test(sql)) return { rows: [{ fde_name: FDE[params[0]] ?? null }] };
      if (/SELECT id FROM users WHERE supervisor_id = \$1/.test(sql)) return { rows: params[0] === TARGET ? [{ id: BOB }] : [] };
      const hit = auth(sql);
      if (hit) return hit;
      if (/FROM runs r/.test(sql)) {
        if (params?.[0] === SUP_OLD) { const e = new Error('db down'); throw e; } // 第一条撤销死在 ②（模拟真盘/DB 抖）
        return { rows: [] };
      }
      return { rows: [] };
    };
    const pool = { query: d.run, async connect() { return { query: d.run, release() {} }; } };
    await updateUser(pool, TARGET, { status: 'disabled' }, { actorId: 'admin-1', config: { userSpaceRoot: root }, log: { warn: (m) => warnings.push(String(m)) } });
    // ① 第一条失败 ⇒ 只留一条告警（旧形状在这里整段冒泡 ⇒ 后面的 for 全不执行 ⇒ ② 必红）。
    assert.ok(warnings.some((w) => /revoke failed \(report_disabled/.test(w)), `第一条撤销失败要留痕：${JSON.stringify(warnings)}`);
    // ② 后续下级照常收敛：bob 在停用主管（alice）手里的拷贝被移除，且撤销审计落账。
    assert.ok(!fs.existsSync(path.join(root, 'alice', 'projects_ro', BOB)), '后续下级的拷贝必须移除（不被第一条的失败拖死）');
    assert.ok(audits.some((a) => a.action === 'projects_ro.revoke' && a.details.reason === 'supervisor_disabled'), 'supervisor_disabled 审计必须落账');
    // ③ 失败那条 fail-closed：② 没成 ⇒ 不碰拷贝（bossold 手里的 TARGET 拷贝原样留着），也不许把整轮
    // 升格成 reconcile 级告警（逐条 catch 后 reconcile 自身不再抛）。
    assert.ok(fs.existsSync(path.join(root, 'bossold', 'projects_ro', TARGET)), '② 失败的撤销不碰拷贝（fail-closed 序不回退）');
    assert.ok(!warnings.some((w) => /reconcile after user update failed/.test(w)), '逐条 catch 后 reconcile 不再整段冒泡');
  } finally { cleanup(root); }
});

// PR #1396 复审 nit 1：锁序「目标行 FOR UPDATE → 新上级行 FOR UPDATE」在并发互挂（A→B × B→A）时是
// 真死锁形态（PG 40P01）。死锁方整体回滚后，它的结局与串行执行相同（对方已先落库 ⇒ 自己再落就是
// 二元成环），所以锁获取点的 40P01 必须翻成 supervisor_cycle 409，不再暴 500。
test('#1244-P10 复审 nit 1：并发互挂 deadlock 40P01 ⇒ supervisor_cycle 409（回滚干净，无 COMMIT/审计）', async () => {
  const d = recordingDispatch();
  d.handler = (sql) => {
    if (/FOR UPDATE OF users/.test(sql)) return { rows: [{ id: TARGET, login: 'alice', display_name: null, email: null, mail_otp_enabled: false, file_upload_enabled: false, totp_login_enabled: false, password_login_enabled: true, must_change_password: false, has_totp_enrollment: false, internet_access_enabled: false, role_id: 'r', role_name: 'fde', is_admin: false, fde_name: 'alice', status: 'active', locale: 'zh-CN', supervisor_id: null }] };
    if (/SELECT id, supervisor_id, account_type FROM users WHERE id = \$1/.test(sql)) { const e = new Error('deadlock detected'); e.code = '40P01'; throw e; }
    return { rows: [] };
  };
  const pool = { query: d.run, async connect() { return { query: d.run, release() {} }; } };
  await assert.rejects(
    updateUser(pool, TARGET, { supervisor_id: SUP_NEW }, { config: {}, log: { warn() {} } }),
    (e) => e instanceof AdminError && e.code === 'supervisor_cycle' && e.httpStatus === 409 && e.details?.field === 'supervisor_id',
  );
  assert.ok(idxOf(d.calls, /^ROLLBACK$/) >= 0 && idxOf(d.calls, /^COMMIT$/) === -1, '死锁后整笔回滚，不得带半截提交');
  assert.ok(!d.calls.some((c) => /INSERT INTO audit_log/.test(c.sql)), '失败路径零审计');
});

// PR #1396 复审 nit 2：复验拒答的 best-effort 审计告警必须走**注入的 log**（http 侧接 ctx.log 的缝）：
// 透传断链时，auditRevalidateRejection 的告默默默走 console，注入的 spy 什么都收不到 ⇒ 本用例红。
test('#1244-P10 复审 nit 2：入队点/建会话点拒答且审计写失败 ⇒ 降级告警落在注入 log（不经 console）', async () => {
  // 入队点（postMessage）：授权撤 ⇒ subject_forbidden；audit INSERT 抛 ⇒ best-effort 告警进注入 log。
  const d1 = recordingDispatch();
  d1.handler = (sql) => {
    if (/FROM chat_sessions s/.test(sql) && /WHERE s\.id = \$1/.test(sql)) {
      return { rows: [{ id: 'sess-1', user_id: SUP_NEW, project_id: null, cwd: RO_CWD, title: 't', title_source: 'manual', status: 'active', last_seq: 5, origin: 'human', subject_type: 'application', kind: 'main', parent_session_id: null, parent_run_id: null, message_count: 1 }] };
    }
    if (/FROM fde_llm_bindings b/.test(sql)) return { rows: [{ '?column?': 1 }] };
    if (/SELECT id FROM runs WHERE session_id/.test(sql)) return { rows: [] };
    if (/SELECT fde_name FROM users WHERE id = \$1/.test(sql)) return { rows: [{ fde_name: 'bossnew' }] };
    if (/FROM containers/.test(sql)) return { rows: [{ id: 'c1' }] };
    if (/UPDATE chat_sessions SET last_seq/.test(sql)) return { rows: [{ last_seq: 6 }] };
    if (/SELECT subject_type, subject_id, mode FROM chat_sessions/.test(sql)) return { rows: [{ subject_type: 'application', subject_id: APP, mode: 'readonly' }] };
    if (/FROM applications a/.test(sql)) return { rows: [] }; // 授权已撤
    if (/INSERT INTO audit_log/.test(sql)) throw new Error('audit down');
    return { rows: [] };
  };
  const pool1 = { query: d1.run, async connect() { return { query: d1.run, release() {} }; } };
  const w1 = [];
  await assert.rejects(
    postMessage(pool1, { userId: SUP_NEW, sessionId: SESS_UUID, content: 'x', config: { userSpaceRoot: '/srv/erix/users' }, log: { warn: (m) => w1.push(String(m)) } }),
    (e) => e instanceof SessionError && e.code === 'subject_forbidden',
  );
  assert.ok(w1.some((m) => /revalidate rejection audit failed \(point enqueue/.test(m)), `审计写失败的告警必须走注入 log：${JSON.stringify(w1)}`);

  // 建会话点（createSession → createSubjectSession）：同一条缝的另一头。
  const d2 = recordingDispatch();
  d2.handler = (sql, params) => {
    if (/FROM applications WHERE id = \$1/.test(sql)) return { rows: [{ id: APP, owner_user_id: TARGET, kind: 'playground', status: 'active' }] };
    if (/SELECT id, supervisor_id, status FROM users WHERE id = \$1/.test(sql)) return { rows: [{ id: params[0], supervisor_id: params[0] === TARGET ? SUP_NEW : null, status: 'active' }] };
    if (/SELECT fde_name FROM users WHERE id = \$1/.test(sql)) return { rows: [{ fde_name: 'bossnew' }] };
    if (/FROM applications a/.test(sql)) return { rows: [] }; // 复验时刻授权已撤
    if (/INSERT INTO audit_log/.test(sql)) throw new Error('audit down');
    return { rows: [] };
  };
  const pool2 = { query: d2.run, async connect() { return { query: d2.run, release() {} }; } };
  const w2 = [];
  await assert.rejects(
    createSession(pool2, { userId: SUP_NEW, subjectType: 'application', subjectId: APP, mode: 'readonly', config: {}, log: { warn: (m) => w2.push(String(m)) } }),
    (e) => e instanceof SessionError && e.code === 'subject_forbidden',
  );
  assert.ok(w2.some((m) => /revalidate rejection audit failed \(point create_session/.test(m)), `建会话点的告警同样必须走注入 log：${JSON.stringify(w2)}`);
});
