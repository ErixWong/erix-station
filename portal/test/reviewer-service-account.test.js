// 单测：application-shelf.md §3.5（M1 后半）——service 账号不可登录、不可当主管；
// `reviewer` 专用角色（非 admin）与评审工具面判据。
// 钉子清单：
//   ① createUser 支持 account_type='service'（INSERT 写 'service'、三登录开关写死 false）；非法值 400；
//   ② updateUser 的 PATCH 白名单里**没有** account_type（改它 ⇒ 未知字段 400，建后不可变）；
//   ③ supervisor_id 指向 service 账号 ⇒ 400（SQL 以 `account_type = 'human'` 排除，fake 按 SQL 语义返 0 行）；
//   ④ ensureReviewerRole 建出 is_admin=false；reviewerToolAllowed 钉工具面（evaluation.submit 放行 / docs.update 拒绝）；
//   ⑤ auth.js 六条登录/会话读表 SQL 均含 `account_type = 'human'`（形状断言，照既有 auth 测试写法）。
// 隔离约定（docs/testing.md §2.1）：手写假池（按 SQL 说的做），零真 DB、零容器。
import test from 'node:test';
import assert from 'node:assert/strict';

import * as auth from '../src/auth.js';
import {
  ACCOUNT_TYPES,
  REVIEWER_ROLE_NAME,
  REVIEWER_TOOL_SURFACE,
  AdminError,
  createUser,
  ensureReviewerRole,
  isReviewerOnlyRole,
  reviewerToolAllowed,
  updateUser,
} from '../src/admin.js';

/** 最小记录型假池：SQL → 行由 handler 定；顺手把每条 SQL/params 记下来供形状断言。 */
function recordingPool(handler) {
  const calls = [];
  const run = async (sql, params = []) => {
    calls.push({ sql, params });
    return handler?.(sql, params) ?? { rows: [] };
  };
  return { calls, pool: { query: run, async connect() { return { query: run, release() {} }; } } };
}

const TARGET = 'd0000000-0000-4000-8000-0000000000d1';
const SUP = 'd0000000-0000-4000-8000-0000000000d2';

// ---------------------------------------------------------------------------
// ① createUser：service 主体建档
// ---------------------------------------------------------------------------
test('createUser: accountType=service ⇒ INSERT 写 account_type=service 且三登录开关 false；非法值 400；service+TOTP 400', async () => {
  assert.deepEqual([...ACCOUNT_TYPES], ['human', 'service']);
  const { calls, pool } = recordingPool((sql) => {
    if (/SELECT id, name, is_admin FROM roles WHERE name = \$1/.test(sql)) return { rows: [] };
    if (/INSERT INTO roles/.test(sql)) return { rows: [{ id: 'role-rev', name: REVIEWER_ROLE_NAME, is_admin: false }] };
    if (/INSERT INTO users/.test(sql)) {
      return { rows: [{
        id: 'svc-1', login: 'reviewer-bot', display_name: 'Reviewer Bot', email: 'svc@example.com',
        role_id: 'role-rev', fde_name: null, auth_source: 'local', status: 'active', account_type: 'service',
        created_at: new Date(), last_activity_at: null, mail_otp_enabled: false, file_upload_enabled: false,
        internet_access_enabled: false, totp_login_enabled: false, password_login_enabled: false, totp_enabled: false,
      }] };
    }
    if (/SELECT name, is_admin FROM roles WHERE id = \$1/.test(sql)) return { rows: [{ name: REVIEWER_ROLE_NAME, is_admin: false }] };
    return { rows: [] };
  });
  // 无口令、无工位（§3.5：manager 形态 fde_name NULL）；缺省角色走 reviewer。
  const out = await createUser(pool, { actorId: null, login: 'reviewer-bot', display_name: 'Reviewer Bot', email: 'svc@example.com', accountType: 'service' });
  assert.equal(out.user.login, 'reviewer-bot');
  assert.equal(out.reactivated, false);
  const insert = calls.find((c) => /INSERT INTO users/.test(c.sql));
  assert.ok(insert, '必须落一条 INSERT INTO users');
  assert.match(insert.sql, /account_type/);
  assert.match(insert.sql, /'service',\s*false,\s*false,\s*false\)/, 'VALUES 必须写死 account_type=service 且口令/TOTP/邮件码三开关 false');
  // 缺省角色 = reviewer（非 admin，服务账号不开管理台）。
  const rolesInsert = calls.find((c) => /INSERT INTO roles/.test(c.sql));
  assert.ok(rolesInsert && /VALUES \(\$1, \$2, \$3, false\)/.test(rolesInsert.sql), 'reviewer 角色缺省建档 is_admin=false');

  // 非法 account_type：入口即 400（DB 的 CHECK 是兵，这里给人话错误）。
  await assert.rejects(
    createUser(pool, { login: 'x1', email: 'x1@example.com', password: 'Passw0rd!x', accountType: 'machine' }),
    (e) => e instanceof AdminError && e.code === 'validation_failed' && e.httpStatus === 400 && e.details?.field === 'account_type',
  );
  // 服务账号不能绑 TOTP（否则留下「设了种子但永远登不进」的静默坑）。
  await assert.rejects(
    createUser(pool, { login: 'x2', email: 'x2@example.com', accountType: 'service', totp_enabled: true }),
    (e) => e instanceof AdminError && e.code === 'validation_failed' && e.httpStatus === 400 && e.details?.field === 'totp_enabled',
  );
});

// ---------------------------------------------------------------------------
// ② updateUser：account_type 不在 PATCH 白名单（建后不可变）
// ---------------------------------------------------------------------------
test('updateUser: PATCH 白名单没有 account_type ⇒ 改它 400（不触 SQL，未知字段护栏）', async () => {
  const { calls, pool } = recordingPool(() => { throw new Error('不该触 SQL：白名单校验必须在任何查询之前'); });
  await assert.rejects(
    updateUser(pool, TARGET, { account_type: 'service' }, { actorId: 'admin-1', config: {}, log: { warn() {} } }),
    (e) => e instanceof AdminError && e.code === 'validation_failed' && e.httpStatus === 400 && e.details?.field === 'account_type',
  );
  assert.equal(calls.length, 0, '未知字段必须在读库之前就被拒');
});

// ---------------------------------------------------------------------------
// ③ supervisor_id 不得指向 service 账号
// ---------------------------------------------------------------------------
test('updateUser: supervisor_id 指向 service 账号 ⇒ 400（SQL 以 account_type = human 把 service 挡在行外）', async () => {
  const CURRENT = {
    id: TARGET, login: 'alice', display_name: null, email: null, mail_otp_enabled: false,
    file_upload_enabled: false, totp_login_enabled: false, password_login_enabled: true,
    must_change_password: false, has_totp_enrollment: false, internet_access_enabled: false,
    role_id: 'role-fde', role_name: 'fde', is_admin: false, fde_name: 'alice', status: 'active',
    locale: 'zh-CN', supervisor_id: null,
  };
  const { calls, pool } = recordingPool((sql, params) => {
    if (/FOR UPDATE OF users/.test(sql)) return { rows: [{ ...CURRENT }] };
    if (/SELECT id, supervisor_id FROM users/.test(sql)) {
      // fake **按 SQL 说的做**：新上级行存在但 account_type='service' ⇒ 谓词 `account_type = 'human'`
      // 把它滤成 0 行（与真 PG 同义）⇒ 产品侧必须把「查无可行上级」报成 400。
      assert.match(sql, /account_type\s*=\s*'human'/, '上级查表必须带 account_type = human 谓词');
      return { rows: [] };
    }
    return { rows: [] };
  });
  await assert.rejects(
    updateUser(pool, TARGET, { supervisor_id: SUP }, { actorId: 'admin-1', config: {}, log: { warn() {} } }),
    (e) => e instanceof AdminError && e.code === 'validation_failed' && e.httpStatus === 400
      && e.details?.field === 'supervisor_id' && /不存在/.test(e.message),
  );
  assert.ok(calls.some((c) => /SELECT id, supervisor_id FROM users/.test(c.sql) && c.params?.[0] === SUP));
});

// ---------------------------------------------------------------------------
// ④ reviewer 角色：非 admin + 评审工具面
// ---------------------------------------------------------------------------
test('ensureReviewerRole: 建出 is_admin=false；reviewerToolAllowed 钉评审/预检工具面', async () => {
  const { calls, pool } = recordingPool((sql) => {
    if (/SELECT id, name, is_admin FROM roles WHERE name = \$1/.test(sql)) return { rows: [] };
    if (/INSERT INTO roles/.test(sql)) return { rows: [{ id: 'role-rev', name: REVIEWER_ROLE_NAME, is_admin: false }] };
    return { rows: [] };
  });
  const role = await ensureReviewerRole(pool);
  assert.equal(role.name, REVIEWER_ROLE_NAME);
  assert.equal(role.is_admin, false, '评审红线：reviewer 角色恒非管理员');
  assert.match(calls.find((c) => /INSERT INTO roles/.test(c.sql)).sql, /is_admin[\s\S]*VALUES \(\$1, \$2, \$3, false\)/);

  assert.equal(isReviewerOnlyRole('reviewer'), true);
  assert.equal(isReviewerOnlyRole('admin'), false);
  assert.equal(reviewerToolAllowed('reviewer', 'evaluation.submit'), true);
  assert.equal(reviewerToolAllowed('reviewer', 'docs.update'), false, 'docs 对 reviewer 只读：无 docs.update');
  assert.equal(reviewerToolAllowed('fde', 'docs.update'), true, '非 reviewer 不受本判据限制');
  assert.ok(REVIEWER_TOOL_SURFACE.includes('evaluation.submit') && !REVIEWER_TOOL_SURFACE.includes('docs.update'));
});

// ---------------------------------------------------------------------------
// ⑤ auth.js：登录/会话读表全部按 account_type 拦 service（形状断言）
// ---------------------------------------------------------------------------
test('auth.js 六条登录/会话读表 SQL 均含 account_type = human（0 行 ⇒ 各函数的既有拒绝形状不变）', async () => {
  const shapes = [];
  const pool = { query: async (sql) => { shapes.push(sql); return { rows: [] }; } };
  // 0 行 ⇒ 每条路径都必须走自己的「拒绝」返回（服务账号被谓词滤掉后正是这个形状）。
  assert.deepEqual(await auth.authenticate(pool, 'svc', 'Passw0rd!x'), { ok: false, reason: 'invalid_credentials' });
  assert.equal(await auth.loadLoginCandidate(pool, 'svc'), null);
  assert.equal(await auth.loadLoginPolicyState(pool, TARGET), null);
  assert.deepEqual(await auth.verifyTotpForUser(pool, TARGET, '123456'), { ok: false, reason: 'totp_invalid' });
  assert.equal(await auth.loadActiveUser(pool, TARGET), null);
  assert.equal(await auth.findSessionUser(pool, 'sess-token-x'), null);
  assert.equal(shapes.length, 6, '六条读表必须各查询一次（缺一条=形状断言漏钉）');
  for (const sql of shapes) {
    assert.match(sql, /account_type\s*=\s*'human'/, `登录/会话读表必须排除 service：${sql.slice(0, 80)}…`);
  }
});
