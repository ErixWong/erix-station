// 单测：P5 createSession——#270102-29 M2（§8.5 一次性切换）起 cwd/project_id 入参**整体退役**
// （键在即 400 validation_failed、不再 mkdir，目录归应用注册表）；validateSessionCwd 纯函数仍在
// （仍被文件树面复用），其形态断言照钉。隔离约定：tmp userSpaceRoot 注入；内存 fake pool，不碰真实 DB / bind mount。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSession, validateSessionCwd, SessionError } from '../src/sessions.js';
import { createApplication } from '../src/applications.js';

// §8.5 后建会话唯一活腿 = subject 三键；本文件的主体形态夹具（假注入，同 subject-resolver.test.js 口径）。
const APP_ID = 'app_23456789abcdefg';
const subjectDeps = () => ({
  async getApplication(id) { return id === APP_ID ? { id: APP_ID, owner_user_id: 'u1', kind: 'playground', status: 'active' } : null; },
  async getUser(id) { return { id, supervisor_id: null, status: 'active' }; },
});

function tmpRoot() {
  const userSpaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-sessions-'));
  return { userSpaceRoot, projectsRoot: path.join(userSpaceRoot, 'alice', 'projects') };
}

function poolWith({ fdeName = 'alice' } = {}) {
  const queries = [];
  return {
    queries,
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes('SELECT fde_name FROM users')) {
        return { rows: fdeName ? [{ fde_name: fdeName }] : [] };
      }
      if (sql.startsWith('INSERT INTO chat_sessions')) {
        return {
          rows: [{
            id: 's1', user_id: params[0], project_id: null, cwd: params[1],
            title: params[2], model: params[3], status: 'active', last_seq: 0,
            created_at: new Date('2026-09-24T00:00:00.000Z'), updated_at: new Date('2026-09-24T00:00:00.000Z'),
          }],
        };
      }
      return { rows: [] };
    },
  };
}

test('validateSessionCwd：~/projects/<name> 合法（含下划线/点段/数字），其余一律拒绝', () => {
  assert.equal(validateSessionCwd('~/projects/demo_app'), '~/projects/demo_app');
  assert.equal(validateSessionCwd('~/projects/a'), '~/projects/a');
  assert.equal(validateSessionCwd('~/projects/my.app-2'), '~/projects/my.app-2');
  for (const bad of [
    undefined, null, 123, '', '~/projects', '~/projects/', '~/projects/../x',
    '~/projects/..', '~/projects/.', '~/projects/a/b', '/abs/path', 'projects/a',
    '~/projects/a\nb',
  ]) {
    assert.throws(() => validateSessionCwd(bad), SessionError, `应拒绝 ${JSON.stringify(bad)}`);
  }
});

// §8.5（M2）：旧「不存在则 mkdir」语义整体退役——判据挪位后的钉子：带退役键 ⇒ 400 且**任何落盘都不发生**
//（目录归注册表：POST /api/applications 建行建目录、/api/applications/scan 收编存量）。
test('createSession：带 cwd/project_id（目录不存在）⇒ 400 已退役 + 不 mkdir、不落库', async () => {
  const { userSpaceRoot, projectsRoot } = tmpRoot();
  try {
    const pool = poolWith();
    await assert.rejects(
      () => createSession(pool, {
        userId: 'u1', projectId: '~/projects/new-dir', title: 't', config: { userSpaceRoot },
      }),
      (e) => e instanceof SessionError && e.code === 'validation_failed' && e.httpStatus === 400
        && e.details.field === 'cwd'
        && e.details.retired.includes('cwd') && e.details.retired.includes('project_id'),
    );
    assert.equal(fs.existsSync(projectsRoot), false, '退役闸在任何落盘之前：projects 根都不建（旧「不存在则 mkdir」已死）');
    assert.equal(pool.queries.some((q) => q.sql.startsWith('INSERT INTO chat_sessions')), false);
  } finally {
    fs.rmSync(userSpaceRoot, { recursive: true, force: true });
  }
});

test('createSession：带 cwd/project_id（目录已存在）⇒ 仍 400——旧「幂等复用」随退役消失，盘上用户文件分毫不动', async () => {
  const { userSpaceRoot, projectsRoot } = tmpRoot();
  try {
    fs.mkdirSync(path.join(projectsRoot, 'existing'), { recursive: true });
    fs.writeFileSync(path.join(projectsRoot, 'existing', 'KEEP.md'), 'user file');
    const pool = poolWith();
    await assert.rejects(
      () => createSession(pool, { userId: 'u1', projectId: '~/projects/existing', config: { userSpaceRoot } }),
      (e) => e instanceof SessionError && e.code === 'validation_failed' && e.httpStatus === 400 && e.details.field === 'cwd',
    );
    assert.equal(fs.readFileSync(path.join(projectsRoot, 'existing', 'KEEP.md'), 'utf8'), 'user file');
    assert.equal(pool.queries.some((q) => q.sql.startsWith('INSERT INTO chat_sessions')), false);
  } finally {
    fs.rmSync(userSpaceRoot, { recursive: true, force: true });
  }
});

test('createSession：非法 project_id → 400 validation_failed（任何目录都不建）', async () => {
  const { userSpaceRoot, projectsRoot } = tmpRoot();
  try {
    const pool = poolWith();
    await assert.rejects(
      () => createSession(pool, { userId: 'u1', projectId: '~/projects/../escape', config: { userSpaceRoot } }),
      (e) => e instanceof SessionError && e.code === 'validation_failed' && e.httpStatus === 400,
    );
    assert.equal(fs.existsSync(path.join(userSpaceRoot, 'alice')), false, '非法请求不落盘');
    assert.equal(pool.queries.some((q) => q.sql.startsWith('INSERT INTO chat_sessions')), false);
  } finally {
    fs.rmSync(userSpaceRoot, { recursive: true, force: true });
  }
});

// 「用户无 fde_name ⇒ 400」的归属随 mkdir 一起搬家：createSession 主体形态**不查 fde_name**（无家目录可绑
// 也不是拒绝理由，§8.5「不查 fde_name/userSpaceRoot 预检」）；「无处安放目录」的 400 钉子现在钉在仍需要工位的
// 注册表腿 `createApplication`（fde_name_required）——断言没删，只是搬进仍成立的那条腿。
test('createSession：主体形态不查 fde_name（无工位也建会话）；「无工位 400」钉在注册表腿 fde_name_required', async () => {
  const { userSpaceRoot } = tmpRoot();
  try {
    const pool = poolWith({ fdeName: null }); // 用户无 fde_name
    const created = await createSession(pool, {
      userId: 'u1', subjectType: 'application', subjectId: APP_ID, subjectDeps: subjectDeps(), config: { userSpaceRoot },
    });
    assert.equal(created.cwd, `~/projects/${APP_ID}`, 'cwd 由主体解析器派生，与 fde_name 预检无关');
    assert.equal(pool.queries.some((q) => q.sql.includes('SELECT fde_name FROM users')), false, '主体路径不得再查 fde_name');
    // 搬家后的 400：注册表建行建目录需要工位。
    await assert.rejects(
      () => createApplication({ pool, actorId: 'u1', fdeName: null, userSpaceRoot, body: { display_name: 'x' } }),
      (e) => e.code === 'fde_name_required' && e.httpStatus === 400 && e.details.field === 'fde_name',
    );
  } finally {
    fs.rmSync(userSpaceRoot, { recursive: true, force: true });
  }
});
