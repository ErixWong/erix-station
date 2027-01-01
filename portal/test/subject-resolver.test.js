// 单测：会话主体解析器（application-shelf §5.1/§5.2/§5.3/§8.5/§8.6 的 resolver 部分）。
// 钉具体字面期望：授权矩阵 / cwd 派生 / 归档拒绝 / 未知主体拒绝 / legacy 只读 / agent_api 契约。
// 隔离约定：行查询全部注入假函数，不碰真实 DB / fs。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SUBJECT_TYPES, SUBJECT_RESOLVERS, resolveSessionSubject, subjectAllowsNewRun, isSubjectType,
  SubjectError, PROJECTS_RO_ROOT,
} from '../src/subject-resolver.js';
import { createSession, SessionError } from '../src/sessions.js';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import * as auth from '../src/auth.js';
import { FakePool } from './fake-pool.js';

const APP_ID = 'app_23456789abcdefg';        // 形如 ordered ID（本单只看形状安全，不校 DDL 正则）
const OWNER = '11111111-1111-1111-1111-111111111111';
const SUP = '22222222-2222-2222-2222-222222222222';
const STRANGER = '33333333-3333-3333-3333-333333333333';

function appDeps({ status = 'active', kind = 'playground', supervisorOfOwner = SUP, ownerStatus = 'active' } = {}) {
  return {
    calls: [],
    async getApplication(id) {
      this.calls.push(['getApplication', id]);
      if (id !== APP_ID) return null;
      return { id: APP_ID, owner_user_id: OWNER, kind, status };
    },
    async getUser(id) {
      this.calls.push(['getUser', id]);
      // PR #1396 B1：status 进 application 授权判据（停用=撤销），假注入默认两侧都 active。
      if (id === OWNER) return { id: OWNER, supervisor_id: supervisorOfOwner, status: ownerStatus };
      return { id, supervisor_id: null, status: 'active' };
    },
  };
}

// ── 注册表 ──────────────────────────────────────────────────────────────────────

test('主体类型注册表：v1 七类逐字钉死；future transition/release 不进注册表', () => {
  assert.deepEqual([...SUBJECT_TYPES], ['application', 'evaluation', 'macro', 'system', 'documentation', 'agent_api', 'legacy']);
  assert.equal(isSubjectType('application'), true);
  assert.equal(isSubjectType('transition'), false);
  assert.equal(isSubjectType('release'), false);
});

test('未知主体类型 → 400 unknown_subject_type（future 的 transition 也当场拒）', async () => {
  for (const t of ['transition', 'release', 'bogus_type', 'application2']) {
    await assert.rejects(
      () => resolveSessionSubject({ subjectType: t, subjectId: 'x', actorId: OWNER, deps: appDeps() }),
      (e) => e instanceof SubjectError && e.code === 'unknown_subject_type' && e.httpStatus === 400
        && e.details.field === 'subject_type' && e.details.known.includes('application'),
      `应拒 ${t}`,
    );
  }
});

test('mode 值域：只认 writable/readonly；subject_id 必填', async () => {
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, mode: 'readwrite', actorId: OWNER, deps: appDeps() }),
    (e) => e.code === 'validation_failed' && e.httpStatus === 400 && e.details.field === 'mode',
  );
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'application', subjectId: '  ', actorId: OWNER, deps: appDeps() }),
    (e) => e.code === 'validation_failed' && e.details.field === 'subject_id',
  );
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: '', subjectId: APP_ID, actorId: OWNER }),
    (e) => e.code === 'validation_failed' && e.details.field === 'subject_type',
  );
});

test('deps 未注入（已接线类型 application/macro/agent_api）→ 500 subject_source_invalid，fail-closed 不建会话', async () => {
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, actorId: OWNER, deps: {} }),
    (e) => e.code === 'subject_source_invalid' && e.httpStatus === 500 && e.details.dep === 'getApplication',
  );
});

test('未接线类型（evaluation/system/legacy，查询实现属后续切片）缺注入 → 501 subject_type_unavailable（#1379 评审：不是 500；仍 fail-closed）', async () => {
  for (const t of ['evaluation', 'system', 'legacy']) {
    await assert.rejects(
      () => resolveSessionSubject({ subjectType: t, subjectId: 'x_1', actorId: OWNER, deps: {} }),
      (e) => e.code === 'subject_type_unavailable' && e.httpStatus === 501 && e.details.subject_type === t && typeof e.details.dep === 'string',
      `${t} 未接线应 501`,
    );
  }
  // 接线状态是 resolver 注册表上的声明（与 defaultSubjectDeps 的实供逐一对账），不是运行时猜测。
  assert.deepEqual(
    Object.fromEntries(Object.entries(SUBJECT_RESOLVERS).map(([t, r]) => [t, r.defaultDepsWired === false ? 'unwired' : 'wired'])),
    {
      application: 'wired', macro: 'wired', agent_api: 'wired',
      evaluation: 'unwired', system: 'unwired', legacy: 'unwired', documentation: 'unwired',
    },
  );
});

// ── application 授权矩阵（§5.1/§5.3）────────────────────────────────────────────

test('application：owner → writable，cwd 派生 ~/projects/<applicationId>', async () => {
  const r = await resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, actorId: OWNER, deps: appDeps() });
  assert.deepEqual(r, {
    subject_type: 'application',
    subject_id: APP_ID,
    mode: 'writable',
    cwd: '~/projects/app_23456789abcdefg',
    allowed_roots: ['~/projects/app_23456789abcdefg'],
    visibility: 'owner_and_direct_supervisor_readonly',
    origin: null,
  });
});

test('application：owner 显式要 readonly → mode_not_allowed（可写主体的 mode 不缺省降级）', async () => {
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, mode: 'readonly', actorId: OWNER, deps: appDeps() }),
    (e) => e.code === 'mode_not_allowed' && e.httpStatus === 403 && Array.isArray(e.details.allowed) && e.details.allowed.includes('writable') && !e.details.allowed.includes('readonly'),
  );
});

test('application：直属主管（users.supervisor_id = 我）→ readonly，cwd 指 projects_ro 副本', async () => {
  const deps = appDeps();
  const r = await resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, actorId: SUP, deps });
  assert.equal(r.mode, 'readonly');
  assert.equal(r.cwd, `/run/erix/projects_ro/${OWNER}/${APP_ID}`);
  assert.equal(PROJECTS_RO_ROOT, '/run/erix/projects_ro');
  assert.deepEqual(r.allowed_roots, [`/run/erix/projects_ro/${OWNER}/${APP_ID}`]);
  // 「只认直属」的机械证据：主管支只查 owner 一行（getApplication + getUser(owner)，共 2 次），无任何祖先链查询。
  assert.deepEqual(deps.calls, [['getApplication', APP_ID], ['getUser', OWNER]]);
});

test('application：主管显式要 writable → mode_not_allowed（副本挂载级只读）', async () => {
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, mode: 'writable', actorId: SUP, deps: appDeps() }),
    (e) => e.code === 'mode_not_allowed' && e.httpStatus === 403,
  );
});

test('application：其他人一律无会话——公开 idea/project 只读详情不给会话（§4.1/§5.1）', async () => {
  for (const kind of ['playground', 'idea', 'project']) {
    await assert.rejects(
      () => resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, actorId: STRANGER, deps: appDeps({ kind }) }),
      (e) => e.code === 'subject_forbidden' && e.httpStatus === 403,
      `kind=${kind} 的公开只读不给陌生人会话`,
    );
  }
});

test('application：间接主管（隔一级）无会话——supervisor 判定不递归', async () => {
  // 请求者是「owner 的主管的主管」：owner.supervisor_id = SUP，而 deps.getUser(SUP).supervisor_id = STRANGER。
  const deps = appDeps();
  deps.getUser = async (id) => {
    if (id === OWNER) return { id: OWNER, supervisor_id: SUP, status: 'active' };
    if (id === SUP) return { id: SUP, supervisor_id: STRANGER, status: 'active' };
    return { id, supervisor_id: null, status: 'active' };
  };
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, actorId: STRANGER, deps }),
    (e) => e.code === 'subject_forbidden' && e.httpStatus === 403,
  );
});

test('application：停用即撤销（PR #1396 B1）——owner 停用后主管只读会话与本人可写会话都拒；陌生人仍先撞 403 不泄露状态；awaiting_credential 是活状态不拒（复审建议 2）', async () => {
  // 报告人（owner）停用 ⇒ 主管新建只读会话被拒（fail-closed，与 listAuthorizedCopies/authorizedReadonlySubject 同源）。
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, mode: 'readonly', actorId: SUP, deps: appDeps({ ownerStatus: 'disabled' }) }),
    (e) => e.code === 'user_disabled' && e.httpStatus === 403 && e.details.field === 'owner_status' && e.details.status === 'disabled',
  );
  // owner 本人停用 ⇒ 本人的可写新会话也拒（停用者不再持有任何新会话授权）。
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, actorId: OWNER, deps: appDeps({ ownerStatus: 'disabled' }) }),
    (e) => e.code === 'user_disabled' && e.httpStatus === 403,
  );
  // PR #1396 复审建议 2：awaiting_credential 与全仓「活状态」口径同源（#183/#185：工位/容器/工作区
  // 都在，只待补 Git 凭据）⇒ **不是撤销态**，主管只读支与本人可写支都照常放行（旧口径只认 active，
  // 会在删/换凭据时误拒会话、误删拷贝）。缺 status 仍拒（fail-closed，见下一断言）。
  const roAwait = await resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, mode: 'readonly', actorId: SUP, deps: appDeps({ ownerStatus: 'awaiting_credential' }) });
  assert.equal(roAwait.mode, 'readonly', '复审 2：owner awaiting_credential ⇒ 主管只读会话仍授权');
  const rwAwait = await resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, actorId: OWNER, deps: appDeps({ ownerStatus: 'awaiting_credential' }) });
  assert.equal(rwAwait.mode, 'writable', '复审 2：owner awaiting_credential ⇒ 本人可写会话仍授权');
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, mode: 'readonly', actorId: SUP, deps: { async getApplication() { return { id: APP_ID, owner_user_id: OWNER, kind: 'playground', status: 'active' }; }, async getUser() { return { id: OWNER, supervisor_id: SUP }; } } }),
    (e) => e.code === 'user_disabled', '假注入不建模 status ⇒ 未知真相也拒（fail-closed）');
  // 闸序：陌生人对停用 owner 的主体仍先撞通用 forbidden（不因停用分支泄露「owner 存在且停用」）。
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, actorId: STRANGER, deps: appDeps({ ownerStatus: 'disabled' }) }),
    (e) => e.code === 'subject_forbidden' && e.httpStatus === 403,
  );
});

test('application：查无此行 → 404 subject_not_found（未注册目录不能进）', async () => {
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'application', subjectId: 'app_missing0000000', actorId: OWNER, deps: appDeps() }),
    (e) => e.code === 'subject_not_found' && e.httpStatus === 404,
  );
});

test('application 生命周期：archived 拒新会话（owner 也一样拒）；闸序——陌生人先 403（归档态不可枚举，#1379 评审）', async () => {
  for (const actor of [OWNER, SUP]) {
    await assert.rejects(
      () => resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, actorId: actor, deps: appDeps({ status: 'archived' }) }),
      (e) => e.code === 'subject_archived' && e.httpStatus === 409 && e.details.status === 'archived',
      `actor=${actor} 应被归档闸拒`,
    );
  }
  // 闸序：authorize 在前、生命周期闸在后——陌生人对 archived 主体不得先拿 409（否则可枚举归档态）。
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, actorId: STRANGER, deps: appDeps({ status: 'archived' }) }),
    (e) => e.code === 'subject_forbidden' && e.httpStatus === 403,
    '陌生人应先撞授权闸（403），不是生命周期闸（409）',
  );
});

test('application 生命周期钩子：archived 拒新 run；active 放行；未知主体 fail-closed', () => {
  assert.equal(subjectAllowsNewRun('application', { status: 'archived' }), false);
  assert.equal(subjectAllowsNewRun('application', { status: 'active' }), true);
  assert.equal(subjectAllowsNewRun('application', { status: 'initializing' }), true);
  assert.equal(subjectAllowsNewRun('application', null), false);
  assert.equal(subjectAllowsNewRun('nope', { status: 'active' }), false);
});

test('application：主体行 id 含路径穿越 ⇒ 拒（cwd 派生的路径安全闸）', async () => {
  const deps = appDeps();
  deps.getApplication = async () => ({ id: '../escape', owner_user_id: OWNER, kind: 'playground', status: 'active' });
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, actorId: OWNER, deps }),
    (e) => e.code === 'validation_failed' && e.details.field === 'subject_id',
  );
});

// ── agent_api（agent-api.md §2 契约）────────────────────────────────────────────

function tokenDeps(token) {
  return { async getToken() { return token; } };
}

test('agent_api：令牌属主 → writable、cwd null、origin=agent_api（§2 绑定形状）', async () => {
  const tok = { id: 'tok1', user_id: OWNER, kind: 'agent_api', revoked_at: null };
  const r = await resolveSessionSubject({ subjectType: 'agent_api', subjectId: 'tok1', actorId: OWNER, deps: tokenDeps(tok) });
  assert.deepEqual(r, {
    subject_type: 'agent_api', subject_id: 'tok1', mode: 'writable', cwd: null,
    allowed_roots: [], visibility: 'token_owner_only', origin: 'agent_api',
  });
});

test('agent_api：非属主 / 已吊销 / 非 agent_api 令牌 → 拒（吊销=forbidden，kind 不符=不泄露存在性）', async () => {
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'agent_api', subjectId: 'tok1', actorId: STRANGER, deps: tokenDeps({ id: 'tok1', user_id: OWNER, kind: 'agent_api', revoked_at: null }) }),
    (e) => e.code === 'subject_forbidden' && e.httpStatus === 403,
  );
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'agent_api', subjectId: 'tok1', actorId: OWNER, deps: tokenDeps({ id: 'tok1', user_id: OWNER, kind: 'agent_api', revoked_at: '2026-01-01T00:00:00Z' }) }),
    (e) => e.code === 'subject_forbidden',
  );
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'agent_api', subjectId: 'tok1', actorId: OWNER, deps: tokenDeps({ id: 'tok1', user_id: OWNER, kind: 'container', revoked_at: null, container_id: 'c1' }) }),
    (e) => e.code === 'subject_not_found' && e.httpStatus === 404,
  );
});

test('agent_api：mode 只能是 writable（§2 绑定逐字）', async () => {
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'agent_api', subjectId: 'tok1', mode: 'readonly', actorId: OWNER, deps: tokenDeps({ id: 'tok1', user_id: OWNER, kind: 'agent_api', revoked_at: null }) }),
    (e) => e.code === 'mode_not_allowed',
  );
});

// ── legacy 只读 ─────────────────────────────────────────────────────────────────

function legacyDeps(row) {
  return { async getLegacySubject() { return row; } };
}

test('legacy：只读/审计面——不允许新建会话（409）；writable 一律拒（403）；陌生人先 403（§3.3/§5.3，#1379 评审）', async () => {
  const row = { id: 'old-1', user_id: OWNER };
  // §5.3：legacy 是旧会话的读侧投影——**新建一律拒**（newSessionAllowed 恒 false），既有行仍可起 run。
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'legacy', subjectId: '~/projects/old_dir', actorId: OWNER, deps: legacyDeps(row) }),
    (e) => e.code === 'subject_new_session_not_allowed' && e.httpStatus === 409 && e.details.status === null,
    'legacy 主体新建会话必须 409 拒',
  );
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'legacy', subjectId: 'old-1', mode: 'writable', actorId: OWNER, deps: legacyDeps(row) }),
    (e) => e.code === 'mode_not_allowed' && e.httpStatus === 403 && e.details.allowed.length === 1 && e.details.allowed[0] === 'readonly',
  );
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'legacy', subjectId: 'old-1', actorId: STRANGER, deps: legacyDeps(row) }),
    (e) => e.code === 'subject_forbidden' && e.httpStatus === 403,
  );
  // newRunAllowed 的口径是「既有会话」：有 legacy 主体行 ⇒ 允许新 run；无行 ⇒ fail-closed。
  assert.equal(subjectAllowsNewRun('legacy', row), true);
  assert.equal(subjectAllowsNewRun('legacy', null), false);
});

// ── evaluation / macro / system / documentation ────────────────────────────────

test('evaluation：评审任务属主（服务账号）→ writable，cwd=~/review/<id> + projects_ro 只读根；他人拒', async () => {
  const deps = { async getEvaluation() { return { id: 'evl_1', assigned_to: OWNER }; }, async isPlatformAdmin(id) { return id === 'admin-1'; } };
  const r = await resolveSessionSubject({ subjectType: 'evaluation', subjectId: 'evl_1', actorId: OWNER, deps });
  assert.equal(r.mode, 'writable');
  assert.equal(r.cwd, '~/review/evl_1');
  assert.deepEqual(r.allowed_roots, ['~/review/evl_1', `${PROJECTS_RO_ROOT}/evl_1`]);
  assert.equal(r.visibility, 'reviewer_and_admin');
  const admin = await resolveSessionSubject({ subjectType: 'evaluation', subjectId: 'evl_1', actorId: 'admin-1', deps });
  assert.equal(admin.mode, 'writable');
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'evaluation', subjectId: 'evl_1', actorId: STRANGER, deps }),
    (e) => e.code === 'subject_forbidden',
  );
});

test('macro：宏主体给既有 workspace（不新造路径）；可见性 owner_only；他人拒；mode=readonly → 403（无 ro 副本，§5.1）', async () => {
  const deps = { async getMacroRun() { return { id: 'mr1', user_id: OWNER, cwd: '~/projects/demo_app' }; } };
  const r = await resolveSessionSubject({ subjectType: 'macro', subjectId: 'mr1', actorId: OWNER, deps });
  assert.equal(r.mode, 'writable');
  assert.equal(r.cwd, '~/projects/demo_app');
  assert.deepEqual(r.allowed_roots, ['~/projects/demo_app']);
  assert.equal(r.visibility, 'owner_only');
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'macro', subjectId: 'mr1', actorId: STRANGER, deps }),
    (e) => e.code === 'subject_forbidden' && e.httpStatus === 403,
  );
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'macro', subjectId: 'mr1', mode: 'readonly', actorId: OWNER, deps }),
    (e) => e.code === 'mode_not_allowed' && e.httpStatus === 403 && e.details.allowed.length === 1 && e.details.allowed[0] === 'writable',
    'readonly = 挂载级只读副本（projects_ro）；macro 复用既有可写 workspace，没有 ro 副本 ⇒ 403',
  );
});

test('system：真实属主/服务账号可建（writable）；mode=readonly → 403（同 macro 口径）；陌生人拒；永不上 bookshelf（visibility=internal_only）', async () => {
  const deps = { async getSystemSubject() { return { id: 'sys1', owner_user_id: OWNER, cwd: null }; } };
  const r = await resolveSessionSubject({ subjectType: 'system', subjectId: 'sys1', actorId: OWNER, deps });
  assert.equal(r.visibility, 'internal_only');
  assert.equal(r.mode, 'writable');
  assert.equal(r.cwd, null);
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'system', subjectId: 'sys1', actorId: STRANGER, deps }),
    (e) => e.code === 'subject_forbidden' && e.httpStatus === 403,
  );
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'system', subjectId: 'sys1', mode: 'readonly', actorId: OWNER, deps }),
    (e) => e.code === 'mode_not_allowed' && e.httpStatus === 403,
  );
});

test('documentation：v1 不开（§5.3 future/optional）→ 501 subject_type_unavailable，授权前就拒', async () => {
  const deps = { async getApplication() { return { id: APP_ID, owner_user_id: OWNER, kind: 'project', status: 'active' }; }, async isPlatformAdmin() { return true; } };
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'documentation', subjectId: APP_ID, actorId: OWNER, deps }),
    (e) => e.code === 'subject_type_unavailable' && e.httpStatus === 501,
  );
});

// ── sessions.createSession 接线（最小面）────────────────────────────────────────

function insertPool() {
  const queries = [];
  return {
    queries,
    async query(sql, params = []) {
      queries.push({ sql, params });
      // 应用货架片 10（建会话点复验）：readonly 的 application 主体会话建前会复验只读票（授权仍在）。
      // 这条接线用例在 HEAD 就是红的（假池未建模该查询，空集 ⇒ subject_forbidden）：按 resolver 同侧
      // 真值建模——owner=OWNER、其直属主管=SUP、两侧都 active ⇒ 命中一行；requireCopy 降为 false（无 config）。
      if (/FROM applications a[\s\S]*JOIN users o/.test(sql)) {
        return { rows: [{ application_id: APP_ID, report_user_id: OWNER, owner_fde_name: 'alice' }] };
      }
      if (/SELECT fde_name FROM users WHERE id = \$1/.test(sql)) {
        return { rows: [{ fde_name: 'boss' }] };
      }
      if (sql.startsWith('INSERT INTO chat_sessions')) {
        return {
          rows: [{
            id: 's1', user_id: params[0], project_id: null, cwd: params[1],
            title: params[2], title_source: params[3], status: 'active', last_seq: 0,
            created_at: new Date('2026-12-31T00:00:00.000Z'), updated_at: new Date('2026-12-31T00:00:00.000Z'),
          }],
        };
      }
      return { rows: [] };
    },
  };
}

test('接线：createSession 带 subjectType → 走 resolver、INSERT 写主体三列 + 派生 cwd，且不查 fde_name/不 mkdir', async () => {
  const pool = insertPool();
  const created = await createSession(pool, {
    userId: OWNER, subjectType: 'application', subjectId: APP_ID, title: 't',
    subjectDeps: appDeps(),
  });
  assert.equal(created.cwd, '~/projects/app_23456789abcdefg');
  const insert = pool.queries.find((q) => q.sql.startsWith('INSERT INTO chat_sessions'));
  assert.ok(insert, '有 INSERT');
  assert.equal(insert.params[4], 'application');
  assert.equal(insert.params[5], APP_ID);
  assert.equal(insert.params[6], 'writable');
  assert.equal(insert.params[7], 'human', '人机主体 origin 与列 DEFAULT 同值');
  assert.equal(pool.queries.length, 1, '主体路径只发 INSERT（不查 fde_name）');
  assert.equal(pool.queries.some((q) => q.sql.includes('fde_name')), false);
});

test('接线：supervisor 建只读问题会话 → 落库 cwd 指向 projects_ro 副本、mode=readonly', async () => {
  const pool = insertPool();
  const created = await createSession(pool, {
    userId: SUP, subjectType: 'application', subjectId: APP_ID, mode: 'readonly',
    subjectDeps: appDeps(),
  });
  assert.equal(created.cwd, `/run/erix/projects_ro/${OWNER}/${APP_ID}`);
});

test('接线：未知主体 / 归档主体 / 未授权主体 → SessionError（既有错误形状），且零 INSERT', async () => {
  const pool = insertPool();
  await assert.rejects(
    () => createSession(pool, { userId: OWNER, subjectType: 'nope', subjectId: 'x', subjectDeps: appDeps() }),
    (e) => e instanceof SessionError && e.code === 'unknown_subject_type' && e.httpStatus === 400,
  );
  assert.equal(pool.queries.length, 0);
  await assert.rejects(
    () => createSession(pool, { userId: OWNER, subjectType: 'application', subjectId: APP_ID, subjectDeps: appDeps({ status: 'archived' }) }),
    (e) => e instanceof SessionError && e.code === 'subject_archived' && e.httpStatus === 409,
  );
  assert.equal(pool.queries.length, 0);
  await assert.rejects(
    () => createSession(pool, { userId: STRANGER, subjectType: 'application', subjectId: APP_ID, subjectDeps: appDeps() }),
    (e) => e instanceof SessionError && e.code === 'subject_forbidden' && e.httpStatus === 403,
  );
  assert.equal(pool.queries.length, 0);
});

// 旧 cwd 路径的 pool 桩：形状照 portal/test/sessions-cwd.test.js 的 poolWith（带 fde_name 查询）。
function cwdPool() {
  const queries = [];
  return {
    queries,
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes('SELECT fde_name FROM users')) return { rows: [{ fde_name: 'alice' }] };
      if (sql.startsWith('INSERT INTO chat_sessions')) {
        return {
          rows: [{
            id: 's1', user_id: params[0], project_id: null, cwd: params[1],
            title: params[2], title_source: params[3], status: 'active', last_seq: 0,
            origin: 'human', created_at: new Date('2026-12-31T00:00:00.000Z'), updated_at: new Date('2026-12-31T00:00:00.000Z'),
          }],
        };
      }
      return { rows: [] };
    },
  };
}

test('接线：不带 subjectType 的既有 cwd 路径不变（真旧路径：查 fde_name + INSERT 四列、参数逐字），且 title 规则同款', async () => {
  const userSpaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-subject-cwd-'));
  try {
    const pool = cwdPool();
    const created = await createSession(pool, {
      userId: OWNER, projectId: '~/projects/demo', title: '命名', config: { userSpaceRoot },
    });
    assert.equal(created.cwd, '~/projects/demo');
    const insert = pool.queries.find((q) => q.sql.startsWith('INSERT INTO chat_sessions'));
    assert.ok(insert, '旧路径必有 INSERT');
    assert.equal(insert.params.length, 4, '旧路径 INSERT 参数恰好四列（subject 三列不得混进旧路径）');
    assert.deepEqual(insert.params, [OWNER, '~/projects/demo', '命名', 'manual']);
    const cols = /INSERT INTO chat_sessions \(([^)]*)\)/.exec(insert.sql)[1];
    assert.equal(/subject_type|subject_id|\bmode\b/.test(cols), false, `旧路径列清单不得带主体三列：${cols}`);
    assert.ok(pool.queries.some((q) => q.sql.includes('SELECT fde_name FROM users')), '走的是旧路径（查 fde_name + mkdir）');

    // 判空统一口径（#1379 评审）：空串与纯空白串一律当「没带」⇒ 同样走旧 cwd 路径（不另开 400 那把尺）。
    for (const blank of ['', '   ', '\t']) {
      const p = cwdPool();
      await createSession(p, { userId: OWNER, projectId: '~/projects/demo', subjectType: blank, config: { userSpaceRoot } });
      const ins = p.queries.find((q) => q.sql.startsWith('INSERT INTO chat_sessions'));
      assert.equal(ins.params.length, 4, `subjectType=${JSON.stringify(blank)} 必须走旧路径（INSERT 四参数）`);
      assert.ok(p.queries.some((q) => q.sql.includes('SELECT fde_name FROM users')), `空白串 ${JSON.stringify(blank)} 必须走旧路径`);
    }

    // title 规则与旧路径同款：显式 title ⇒ manual；缺省 ⇒ auto；>200 ⇒ 400（旧路径）。
    const auto = cwdPool();
    await createSession(auto, { userId: OWNER, projectId: '~/projects/demo', config: { userSpaceRoot } });
    assert.equal(auto.queries.find((q) => q.sql.startsWith('INSERT INTO chat_sessions')).params[3], 'auto');
    await assert.rejects(
      () => createSession(cwdPool(), { userId: OWNER, projectId: '~/projects/demo', title: 'x'.repeat(201), config: { userSpaceRoot } }),
      (e) => e instanceof SessionError && e.code === 'validation_failed' && e.details.field === 'title',
    );
    // 主体路径的 title 规则也同款（原用例保留）。
    const subj = insertPool();
    await createSession(subj, { userId: OWNER, subjectType: 'application', subjectId: APP_ID, title: '命名', subjectDeps: appDeps() });
    assert.equal(subj.queries[0].params[3], 'manual');
    await assert.rejects(
      () => createSession(insertPool(), { userId: OWNER, subjectType: 'application', subjectId: APP_ID, title: 'x'.repeat(201), subjectDeps: appDeps() }),
      (e) => e instanceof SessionError && e.code === 'validation_failed' && e.details.field === 'title',
    );
  } finally {
    fs.rmSync(userSpaceRoot, { recursive: true, force: true });
  }
});

// ── HTTP 级冒烟：POST /api/sessions 透传三字段（#1379 评审：防 `body?.subjectType` 这类错字）────
// ESM 命名空间绑定只读（`sessions.createSession = stub` / mock.method 当场 TypeError），桩不了 createSession 入参；
// 等价且更强的铉法：走真链路到 INSERT 参数捕获——params[4..6] 即三字段原样落库值：
//   错字（如 subjectType: body?.subjectType）⇒ undefined ⇒ 回落旧 cwd 路径 ⇒ 列清单/参数当场红；
//   mode 错字 ⇒ 静默缺省 ⇒ 另用「owner 显式 readonly ⇒ 403」铉住（缺 mode 会 201，用例即红）。
const HTTP_TOKEN = 'tok-subject-http';
const HTTP_USER = {
  id: OWNER, login: 'alice', display_name: 'alice', role: 'fde', fde_name: 'alice',
  auth_source: 'local', status: 'active',
};

class SubjectHttpPool extends FakePool {
  constructor(app) {
    super({ users: [HTTP_USER] });
    this.app = app;
    this.inserts = [];
  }

  async query(sql, params = []) {
    if (/FROM applications WHERE id = \$1/.test(sql)) {
      return { rows: this.app && this.app.id === params[0] ? [{ ...this.app }] : [] };
    }
    if (/SELECT id, supervisor_id, status FROM users WHERE id = \$1/.test(sql)) {
      // PR #1396 B1：resolver 的 getUser 现在带 status（停用=撤销）；冒烟主体是 active。
      return { rows: [{ id: params[0], supervisor_id: null, status: 'active' }] };
    }
    if (/^\s*INSERT INTO chat_sessions/.test(sql)) {
      this.inserts.push({ sql, params });
      const cols = /INSERT INTO chat_sessions \(([^)]*)\)/.exec(sql)[1].split(',').map((c) => c.trim());
      const row = {
        id: 'subj-s1', status: 'active', last_seq: 0, project_id: null,
        created_at: new Date('2027-01-02T00:00:00.000Z'), updated_at: new Date('2027-01-02T00:00:00.000Z'),
      };
      cols.forEach((c, i) => { row[c] = params[i]; });
      return { rows: [row] };
    }
    return super.query(sql, params);
  }
}

test('HTTP 冒烟：POST /api/sessions 把 body.subject_type/subject_id/mode 原样透传到建会话链路（#1379 评审）', async () => {
  const pool = new SubjectHttpPool({ id: APP_ID, owner_user_id: OWNER, kind: 'playground', status: 'active' });
  pool.sessions.push({
    id: 'ls1', user_id: OWNER, token_hash: auth.hashToken(HTTP_TOKEN),
    created_at: new Date(), expires_at: new Date(Date.now() + 86_400_000),
    last_seen_at: new Date(), revoked_at: null,
  });
  const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-subject-http-'));
  fs.writeFileSync(path.join(staticDir, 'index.html'), 'INDEX');
  const userSpaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-subject-http-space-'));
  const config = {
    cookie: cookieSettings('dev-http', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    pendingTokenTtlSeconds: 120,
    totp: { issuer: 'FDE Station', digits: 6, period: 30, window: 1 },
    loginRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, maxEntries: 10000 },
    totpRateLimit: { maxFailures: 5, windowMs: 15 * 60 * 1000, blockMs: 60 * 1000, perTokenMaxFailures: 5, maxEntries: 10000 },
    kdfConcurrency: 2, kdfQueueLimit: 100, kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128, maxPasswordLength: 256,
    staticDir, userSpaceRoot,
  };
  const server = createServer({ pool, config });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { Cookie: `${config.cookie.name}=${HTTP_TOKEN}`, 'Content-Type': 'application/json' };
  try {
    // ① 三字段原样到 INSERT：params[4]=subject_type，params[5]=subject_id，params[6]=mode。
    const ok = await fetch(`${base}/api/sessions`, {
      method: 'POST', headers,
      body: JSON.stringify({ subject_type: 'application', subject_id: APP_ID, mode: 'writable' }),
    });
    const okBody = await ok.json();
    assert.equal(ok.status, 201, JSON.stringify(okBody));
    assert.equal(okBody.session.cwd, `~/projects/${APP_ID}`, 'cwd 由解析器派生（不接受任意 cwd）');
    assert.equal(pool.inserts.length, 1);
    const ins = pool.inserts[0];
    assert.equal(ins.params[4], 'application', 'body.subject_type 原样透传');
    assert.equal(ins.params[5], APP_ID, 'body.subject_id 原样透传');
    assert.equal(ins.params[6], 'writable', 'body.mode 原样透传');
    assert.equal(ins.params[7], 'human', '人机主体 origin 与列 DEFAULT 同值');

    // ② mode 确实被透传（不是静默缺省）：owner 显式 readonly ⇒ 解析器 403；若 mode 没透传会缺省 writable ⇒ 201。
    const ro = await fetch(`${base}/api/sessions`, {
      method: 'POST', headers,
      body: JSON.stringify({ subject_type: 'application', subject_id: APP_ID, mode: 'readonly' }),
    });
    const roBody = await ro.json();
    assert.equal(ro.status, 403, JSON.stringify(roBody));
    assert.equal(roBody.error.code, 'mode_not_allowed');
    assert.equal(pool.inserts.length, 1, '被拒请求零新 INSERT');

    // ③ 未接线类型从公开端点拿 501（不是 500）：evaluation 默认 deps 无 getEvaluation。
    const np = await fetch(`${base}/api/sessions`, {
      method: 'POST', headers,
      body: JSON.stringify({ subject_type: 'evaluation', subject_id: 'evl_1' }),
    });
    const npBody = await np.json();
    assert.equal(np.status, 501, JSON.stringify(npBody));
    assert.equal(npBody.error.code, 'subject_type_unavailable');
  } finally {
    await new Promise((res) => server.close(res));
    fs.rmSync(staticDir, { recursive: true, force: true });
    fs.rmSync(userSpaceRoot, { recursive: true, force: true });
  }
});
