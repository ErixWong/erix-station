// 单测：切片 1（迁移 0064）roles 表 CRUD——admin.listRoles / createRole / updateRole / deleteRole。
// 隔离约定（docs/testing.md §2.1）：内存 fake pool（FakePool 已建模 roles 表与三个聚合查询），不碰真实 DB。
import test from 'node:test';
import assert from 'node:assert/strict';
import { listRoles, createRole, updateRole, deleteRole, AdminError } from '../src/admin.js';
import { FakePool } from './fake-pool.js';

/** 种子用户：`role` 是旧枚举写法，FakePool 的 `roleFields` 按 name 解析成 roles 投影。 */
const user = (over) => ({
  id: 'u1', login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice',
  auth_source: 'local', status: 'active', ...over,
});

/** 断言一次调用抛的是某个 AdminError code / httpStatus。 */
async function rejectsWith(fn, { code, httpStatus }) {
  let err;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof AdminError, `应抛 AdminError，实际 ${err}`);
  assert.equal(err.code, code, `错误码应为 ${code}，实际 ${err?.code}（${err?.message}）`);
  if (httpStatus !== undefined) assert.equal(err.httpStatus, httpStatus, `HTTP 状态应为 ${httpStatus}`);
  return err;
}

const auditOf = (pool, action) => pool.audit.filter((row) => row.action === action);

test('listRoles：返回角色行 + user_count / mcp_grant_count（按 users.role_id 真算）', async () => {
  const pool = new FakePool({ users: [user({ id: 'u1', role: 'admin' }), user({ id: 'u2', role: 'fde' }), user({ id: 'u3', role: 'fde' })] });
  const { items } = await listRoles(pool);
  assert.equal(items.length, 2);
  const byName = Object.fromEntries(items.map((r) => [r.name, r]));
  assert.equal(byName.admin.name, 'admin');
  assert.equal(byName.admin.is_admin, true);
  assert.equal(byName.admin.user_count, 1);
  assert.equal(byName.fde.is_admin, false);
  assert.equal(byName.fde.user_count, 2);
  assert.equal(byName.fde.mcp_grant_count, 0, '切片 4 起按 mcp_role_grants 真算；FakePool 未造授权行 ⇒ 0');
  assert.ok(items.every((r) => typeof r.id === 'string' && typeof r.display_name === 'string'));
});

test('createRole：建成功 → 返回角色 + 落一条 admin.role_created 审计', async () => {
  const pool = new FakePool({ users: [] });
  const { role } = await createRole(pool, { name: 'ops', display_name: '运维', description: '值班', is_admin: false }, { actorId: 'actor-1' });
  assert.equal(role.name, 'ops');
  assert.equal(role.display_name, '运维');
  assert.equal(role.description, '值班');
  assert.equal(role.is_admin, false);
  assert.equal(role.user_count, 0);
  assert.equal(role.mcp_grant_count, 0);
  assert.ok(pool.roles.some((r) => r.name === 'ops'), '角色真的落到了 roles 表');

  const audits = auditOf(pool, 'admin.role_created');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actor_id, 'actor-1');
  assert.equal(audits[0].target, 'ops');
  const details = JSON.parse(audits[0].details);
  assert.deepEqual(details, { name: 'ops', display_name: '运维', description: '值班', is_admin: false });
});

test('createRole：撞名 ⇒ 409 role_name_conflict，且不写审计、不落行', async () => {
  const pool = new FakePool({ users: [] });
  const err = await rejectsWith(() => createRole(pool, { name: 'fde', display_name: '重名', is_admin: false }, { actorId: 'actor-1' }),
    { code: 'role_name_conflict', httpStatus: 409 });
  assert.equal(err.details.field, 'name');
  assert.equal(pool.roles.filter((r) => r.name === 'fde').length, 1, '不得插入第二行同名角色');
  assert.equal(auditOf(pool, 'admin.role_created').length, 0, '失败路径不许留审计');
});

test('createRole：字段校验（name 非法 / display_name 空 / is_admin 非布尔）', async () => {
  const pool = new FakePool({ users: [] });
  // name 非法：空 / 含空格 / 首字符是连字符 / 超长
  for (const bad of ['', '  ', 'has space', '-lead', 'a'.repeat(65)]) {
    const err = await rejectsWith(() => createRole(pool, { name: bad, display_name: 'X', is_admin: false }),
      { code: 'validation_failed' });
    assert.equal(err.details.field, 'name', `name=${JSON.stringify(bad)} 应报 field=name`);
  }
  const emptyDisplay = await rejectsWith(() => createRole(pool, { name: 'ops2', display_name: '   ', is_admin: false }),
    { code: 'validation_failed' });
  assert.equal(emptyDisplay.details.field, 'display_name');
  const badFlag = await rejectsWith(() => createRole(pool, { name: 'ops3', display_name: 'X', is_admin: 'true' }),
    { code: 'validation_failed' });
  assert.equal(badFlag.details.field, 'is_admin');
  assert.equal(auditOf(pool, 'admin.role_created').length, 0);
  assert.equal(pool.roles.length, 2, '校验失败一行都不该插');
});

test('updateRole：改名 / 改 description / 改 is_admin，并各落一条 admin.role_updated 审计', async () => {
  const pool = new FakePool({ users: [user({ id: 'u1', role: 'admin' })] });

  const renamed = await updateRole(pool, 'role-fde', { name: 'field', display_name: 'FDE', description: '一线', is_admin: false }, { actorId: 'actor-1' });
  assert.equal(renamed.role.name, 'field');
  assert.equal(renamed.role.description, '一线');

  const promoted = await updateRole(pool, 'role-fde', { is_admin: true }, { actorId: 'actor-1' });
  assert.equal(promoted.role.is_admin, true, '关/开 is_admin 都要能改');

  const audits = auditOf(pool, 'admin.role_updated');
  assert.equal(audits.length, 2);
  assert.equal(audits[0].actor_id, 'actor-1');
  assert.equal(audits[0].target, 'field', 'target 用改后的角色名');
  const changes = JSON.parse(audits[0].details).changes;
  assert.ok(Object.hasOwn(changes, 'description'), '审计要带 changes（改了哪些列）');
});

test('updateRole：改名撞上别的角色 ⇒ 409 role_name_conflict', async () => {
  const pool = new FakePool({ users: [] });
  await rejectsWith(() => updateRole(pool, 'role-fde', { name: 'admin' }, { actorId: 'actor-1' }),
    { code: 'role_name_conflict', httpStatus: 409 });
  assert.equal(pool.roles.find((r) => r.id === 'role-fde').name, 'fde', '撞名失败不得改行');
  assert.equal(auditOf(pool, 'admin.role_updated').length, 0);
});

test('updateRole：空更新体 / 未知角色', async () => {
  const pool = new FakePool({ users: [] });
  await rejectsWith(() => updateRole(pool, 'role-fde', {}), { code: 'validation_failed' });
  await rejectsWith(() => updateRole(pool, 'no-such-role', { display_name: 'X' }), { code: 'not_found', httpStatus: 404 });
});

test('updateRole：关掉 is_admin 会让活跃管理员归零 ⇒ 409 last_admin', async () => {
  const pool = new FakePool({ users: [user({ id: 'u1', role: 'admin', status: 'active' })] });
  const err = await rejectsWith(() => updateRole(pool, 'role-admin', { is_admin: false }, { actorId: 'actor-1' }),
    { code: 'last_admin', httpStatus: 409 });
  assert.equal(err.details.field, 'is_admin');
  assert.equal(pool.roles.find((r) => r.id === 'role-admin').is_admin, true, '管理员角色不得被关掉');
  assert.equal(auditOf(pool, 'admin.role_updated').length, 0, 'last_admin 拒绝时不许留审计');
});

test('updateRole：还有其他角色的活跃管理员时，关掉 is_admin 是允许的', async () => {
  const pool = new FakePool({ users: [user({ id: 'u1', role: 'admin', status: 'active' })] });
  // 造一个 is_admin 的 `ops` 角色，并给它一名活跃用户 ⇒ 关掉 admin 的 is_admin 不会再让管理员归零。
  await createRole(pool, { name: 'ops', display_name: '运维', is_admin: true }, { actorId: 'actor-1' });
  pool.users.push(user({ id: 'u2', login: 'bob', role: 'ops', fde_name: 'bob', status: 'active' }));
  const off = await updateRole(pool, 'role-admin', { is_admin: false }, { actorId: 'actor-1' });
  assert.equal(off.role.is_admin, false);
});

test('updateRole：别的角色提了 is_admin 但没有活跃用户 ⇒ 仍不得关掉 admin 的 is_admin', async () => {
  const pool = new FakePool({ users: [user({ id: 'u1', role: 'admin', status: 'active' })] });
  await createRole(pool, { name: 'ops', display_name: '运维', is_admin: true }, { actorId: 'actor-1' });
  // `ops` 没人 ⇒ 活跃管理员仍只有 u1 一名 ⇒ last_admin。
  await rejectsWith(() => updateRole(pool, 'role-admin', { is_admin: false }, { actorId: 'actor-1' }),
    { code: 'last_admin', httpStatus: 409 });
});

test('updateRole：角色没有活跃用户时，关掉 is_admin 不触发 last_admin', async () => {
  const pool = new FakePool({ users: [user({ id: 'u1', role: 'fde', status: 'disabled' })] });
  // role-admin 当前没有活跃用户 ⇒ 关掉它不会「把活跃管理员清零」（它本来就贡献 0）。
  const off = await updateRole(pool, 'role-admin', { is_admin: false }, { actorId: 'actor-1' });
  assert.equal(off.role.is_admin, false);
});

test('deleteRole：仍被 users 引用 ⇒ 409 role_in_use（details 带 user_count）', async () => {
  const pool = new FakePool({ users: [user({ id: 'u1', role: 'fde' }), user({ id: 'u2', role: 'fde' })] });
  const err = await rejectsWith(() => deleteRole(pool, 'role-fde', { actorId: 'actor-1' }),
    { code: 'role_in_use', httpStatus: 409 });
  assert.equal(err.details.user_count, 2);
  assert.ok(pool.roles.some((r) => r.id === 'role-fde'), '引用中不得删行');
  assert.equal(auditOf(pool, 'admin.role_deleted').length, 0);
});

test('deleteRole：删掉唯一的管理员角色 ⇒ 409 last_admin', async () => {
  // role-admin 下没有活跃用户（否则先撞 role_in_use），但它是唯一的 is_admin 角色 ⇒ 删不得。
  const pool = new FakePool({ users: [] });
  await rejectsWith(() => deleteRole(pool, 'role-admin', { actorId: 'actor-1' }),
    { code: 'last_admin', httpStatus: 409 });
  assert.ok(pool.roles.some((r) => r.id === 'role-admin'), '管理员角色不得被删');
  assert.equal(auditOf(pool, 'admin.role_deleted').length, 0);
});

test('deleteRole：无引用且不是最后管理员角色 ⇒ 删除成功 + admin.role_deleted 审计', async () => {
  const pool = new FakePool({ users: [user({ id: 'u1', role: 'admin', status: 'active' })] });
  const { role } = await createRole(pool, { name: 'temp', display_name: '临时', is_admin: false }, { actorId: 'actor-1' });
  const out = await deleteRole(pool, role.id, { actorId: 'actor-1' });
  assert.deepEqual(out, { deleted: true });
  assert.ok(!pool.roles.some((r) => r.id === role.id), '角色行真的被删掉');

  const audits = auditOf(pool, 'admin.role_deleted');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].actor_id, 'actor-1');
  assert.equal(audits[0].target, 'temp');
  assert.deepEqual(JSON.parse(audits[0].details), { name: 'temp', display_name: '临时', is_admin: false });
});

test('deleteRole：删除一个「有其他活跃管理员兜底」的 is_admin 角色是允许的', async () => {
  // 不变量是「至少一名活跃管理员（is_admin 角色 × active 用户）」，不是「至少一个 is_admin 角色」。
  // 先造第二个管理员角色（无人引用）；它被删后 admin 角色下还有活跃管理员 ⇒ 允许。
  const pool = new FakePool({ users: [user({ id: 'u1', role: 'admin', status: 'active' })] });
  const { role } = await createRole(pool, { name: 'second-admin', display_name: '副管理员', is_admin: true }, { actorId: 'actor-1' });
  const out = await deleteRole(pool, role.id, { actorId: 'actor-1' });
  assert.deepEqual(out, { deleted: true });
});

test('deleteRole：角色不存在 ⇒ 404 not_found', async () => {
  const pool = new FakePool({ users: [] });
  await rejectsWith(() => deleteRole(pool, 'nope', { actorId: 'actor-1' }), { code: 'not_found', httpStatus: 404 });
});
