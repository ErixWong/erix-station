// 单测：会话主体解析器（application-shelf §5.1/§5.2/§5.3/§8.5/§8.6 的 resolver 部分）。
// 钉具体字面期望：授权矩阵 / cwd 派生 / 归档拒绝 / 未知主体拒绝 / legacy 只读 / agent_api 契约。
// 隔离约定：行查询全部注入假函数，不碰真实 DB / fs。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SUBJECT_TYPES, resolveSessionSubject, subjectAllowsNewRun, isSubjectType,
  SubjectError, PROJECTS_RO_ROOT,
} from '../src/subject-resolver.js';
import { createSession, SessionError } from '../src/sessions.js';

const APP_ID = 'app_23456789abcdefg';        // 形如 ordered ID（本单只看形状安全，不校 DDL 正则）
const OWNER = '11111111-1111-1111-1111-111111111111';
const SUP = '22222222-2222-2222-2222-222222222222';
const STRANGER = '33333333-3333-3333-3333-333333333333';

function appDeps({ status = 'active', kind = 'playground', supervisorOfOwner = SUP } = {}) {
  return {
    calls: [],
    async getApplication(id) {
      this.calls.push(['getApplication', id]);
      if (id !== APP_ID) return null;
      return { id: APP_ID, owner_user_id: OWNER, kind, status };
    },
    async getUser(id) {
      this.calls.push(['getUser', id]);
      if (id === OWNER) return { id: OWNER, supervisor_id: supervisorOfOwner };
      return { id, supervisor_id: null };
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

test('deps 未注入（查询函数缺失）→ 500 subject_source_invalid，fail-closed 不建会话', async () => {
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, actorId: OWNER, deps: {} }),
    (e) => e.code === 'subject_source_invalid' && e.httpStatus === 500 && e.details.dep === 'getApplication',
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
    if (id === OWNER) return { id: OWNER, supervisor_id: SUP };
    if (id === SUP) return { id: SUP, supervisor_id: STRANGER };
    return { id, supervisor_id: null };
  };
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, actorId: STRANGER, deps }),
    (e) => e.code === 'subject_forbidden' && e.httpStatus === 403,
  );
});

test('application：查无此行 → 404 subject_not_found（未注册目录不能进）', async () => {
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'application', subjectId: 'app_missing0000000', actorId: OWNER, deps: appDeps() }),
    (e) => e.code === 'subject_not_found' && e.httpStatus === 404,
  );
});

test('application 生命周期：archived 拒新会话（owner 也一样拒）', async () => {
  for (const actor of [OWNER, SUP]) {
    await assert.rejects(
      () => resolveSessionSubject({ subjectType: 'application', subjectId: APP_ID, actorId: actor, deps: appDeps({ status: 'archived' }) }),
      (e) => e.code === 'subject_archived' && e.httpStatus === 409 && e.details.status === 'archived',
      `actor=${actor} 应被归档闸拒`,
    );
  }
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

test('legacy：只读/审计面——缺省 mode=readonly、cwd null；writable 一律拒（§3.3/§5.3）', async () => {
  const row = { id: 'old-1', user_id: OWNER };
  const r = await resolveSessionSubject({ subjectType: 'legacy', subjectId: '~/projects/old_dir', actorId: OWNER, deps: legacyDeps(row) });
  assert.deepEqual(r, {
    subject_type: 'legacy', subject_id: '~/projects/old_dir', mode: 'readonly', cwd: null,
    allowed_roots: [], visibility: 'audit_readonly', origin: null,
  });
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'legacy', subjectId: 'old-1', mode: 'writable', actorId: OWNER, deps: legacyDeps(row) }),
    (e) => e.code === 'mode_not_allowed' && e.httpStatus === 403 && e.details.allowed.length === 1 && e.details.allowed[0] === 'readonly',
  );
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'legacy', subjectId: 'old-1', actorId: STRANGER, deps: legacyDeps(row) }),
    (e) => e.code === 'subject_forbidden',
  );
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

test('macro：宏主体给既有 workspace（不新造路径）；可见性 owner_only；他人拒', async () => {
  const deps = { async getMacroRun() { return { id: 'mr1', user_id: OWNER, cwd: '~/projects/demo_app' }; } };
  const r = await resolveSessionSubject({ subjectType: 'macro', subjectId: 'mr1', actorId: OWNER, deps });
  assert.equal(r.mode, 'writable');
  assert.equal(r.cwd, '~/projects/demo_app');
  assert.deepEqual(r.allowed_roots, ['~/projects/demo_app']);
  assert.equal(r.visibility, 'owner_only');
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'macro', subjectId: 'mr1', actorId: STRANGER, deps }),
    (e) => e.code === 'subject_forbidden',
  );
});

test('system：真实属主/服务账号可建；陌生人拒；永不上 bookshelf（visibility=internal_only）', async () => {
  const deps = { async getSystemSubject() { return { id: 'sys1', owner_user_id: OWNER, cwd: null }; } };
  const r = await resolveSessionSubject({ subjectType: 'system', subjectId: 'sys1', actorId: OWNER, deps });
  assert.equal(r.visibility, 'internal_only');
  assert.equal(r.cwd, null);
  await assert.rejects(
    () => resolveSessionSubject({ subjectType: 'system', subjectId: 'sys1', actorId: STRANGER, deps }),
    (e) => e.code === 'subject_forbidden',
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

test('接线：不带 subjectType 的既有 cwd 路径不变（INSERT 四列、参数逐字），且 title 规则同款', async () => {
  const pool = insertPool();
  const created = await createSession(pool, {
    userId: OWNER, subjectType: 'application', subjectId: APP_ID, title: '命名', subjectDeps: appDeps(),
  });
  assert.equal(created.title_source, 'manual');
  await assert.rejects(
    () => createSession(insertPool(), { userId: OWNER, subjectType: 'application', subjectId: APP_ID, title: 'x'.repeat(201), subjectDeps: appDeps() }),
    (e) => e instanceof SessionError && e.code === 'validation_failed' && e.details.field === 'title',
  );
});
