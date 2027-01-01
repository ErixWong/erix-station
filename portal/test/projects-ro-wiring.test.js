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
      if (/SELECT id, supervisor_id FROM users WHERE id = \$1/.test(sql)) return { rows: [{ id: params[0], supervisor_id: null }] };
      if (/WITH updated AS/.test(sql) && /UPDATE users SET/.test(sql)) {
        return { rows: [{ ...CURRENT, supervisor_id: SUP_NEW, created_at: new Date(), last_activity_at: null, totp_enabled: false }] };
      }
      if (/INSERT INTO audit_log/.test(sql)) {
        const row = JSON.parse(params[3]);
        audits.push({ action: params[1], details: row });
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
      if (/SELECT id, supervisor_id FROM users WHERE id = \$1/.test(sql)) return { rows: supRow ? [{ ...supRow }] : [] };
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
  const audit = d.calls.find((c) => /INSERT INTO audit_log/.test(c.sql));
  assert.ok(audit, '复验拒答必须记审计');
  assert.equal(audit.params[1], 'projects_ro.revoke');
  assert.match(JSON.parse(audit.params[3]).reason, /revalidate_rejected@claim:subject_forbidden/);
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
      if (/SELECT id, supervisor_id FROM users WHERE id = \$1/.test(sql)) return { rows: [{ id: params[0], supervisor_id: params[0] === TARGET ? SUP_NEW : null }] };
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
