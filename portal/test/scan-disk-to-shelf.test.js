// #270102-29：扫描建书架（M1 `scanApplicationsFromDisk`）+ 旧 cwd 驱动路径退役（M2）。
// 纪律（AGENTS §4）：假 pool + 真 tmp 盘（mkdtemp 同用例内闭环 rm，tmp-hygiene 口径），零真库零 PG。
// 期望全部钉字面量：SQL 形状、cwd 值形状（`~/projects/<D>` → `~/projects/<appId>`）、响应形状。
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../src/http.js';
import { cookieSettings } from '../src/config.js';
import * as auth from '../src/auth.js';
import { FakePool } from './fake-pool.js';
import { scanApplicationsFromDisk, APPLICATION_ID_RE, ApplicationError } from '../src/applications.js';
import { createSession, validateRunCwd, SessionError } from '../src/sessions.js';

const tmpDirs = [];
function mkTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true });
});

const ROOT = '/srv/erix/users';
const OWNER = '11111111-1111-1111-1111-111111111111';

/** 假 pool：按「SQL 片段 → 处理器」插入序首个命中派发（口径同 applications.test.js）；calls 记全量 SQL。 */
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
    return { rows: [], rowCount: 1 };
  };
  return {
    calls,
    query: async (sql, params) => run(sql, params),
    connect: async () => ({ query: async (sql, params) => run(sql, params), release() {} }),
  };
}

/** 造一个真 tmp 的 projects 根：dirs 建目录，files 建文件，symlinks 建指向别处的软链。 */
function makeProjectsRoot({ dirs = [], files = [], symlinks = [] } = {}) {
  const root = mkTmp('station-scan-userspace-');
  const projects = path.join(root, 'alice', 'projects');
  fs.mkdirSync(projects, { recursive: true });
  for (const d of dirs) fs.mkdirSync(path.join(projects, d), { recursive: true });
  for (const f of files) fs.writeFileSync(path.join(projects, f), 'x');
  for (const [name, target] of symlinks) fs.symlinkSync(target, path.join(projects, name));
  return { root, projects };
}

const factsWithRemote = JSON.stringify({
  partial: false, git_available: true, outer_repo_covered: true, truncated_repos: [],
  repos: [{ rel: '', branch: 'main', push_state: 'synced', check_state: 'ok', head_sha: 'a'.repeat(40) }],
});
const factsNoRemote = JSON.stringify({
  partial: false, git_available: true, outer_repo_covered: true, truncated_repos: [],
  // git-light 契约：detached/no_upstream/no_remote/never_fetched 全部折叠成 unknown（'no_remote' 从未是值）。
  repos: [{ rel: '', branch: null, push_state: 'unknown', check_state: 'ok', head_sha: null }],
});

/** 按 cwd 派发快照行的 pool 片段处理器。 */
function snapshotHandler(byCwd) {
  return (params) => {
    const row = byCwd[params[1]];
    return { rows: row === undefined ? [] : [{ facts: row }], rowCount: row === undefined ? 0 : 1 };
  };
}

test('M1：有远端 git 快照的目录 ⇒ 建为 project、目录改名为新短 ID、四表 cwd 重指、审计同事务', async () => {
  const { root, projects } = makeProjectsRoot({ dirs: ['legacy-shop'] });
  const inserted = [];
  const repoint = [];
  const audits = [];
  const pool = makePool({
    'SELECT id FROM applications': { rows: [], rowCount: 0 },
    'SELECT facts FROM git_light_snapshots': snapshotHandler({ '~/projects/legacy-shop': factsWithRemote }),
    'INSERT INTO applications': (params) => { inserted.push(params); return { rows: [], rowCount: 1 }; },
    'UPDATE chat_sessions SET cwd': (params) => { repoint.push(['chat_sessions', params]); return { rows: [], rowCount: 2 }; },
    'UPDATE macro_assignments SET cwd': (params) => { repoint.push(['macro_assignments', params]); return { rows: [], rowCount: 0 }; },
    'UPDATE port_observations SET cwd': (params) => { repoint.push(['port_observations', params]); return { rows: [], rowCount: 1 }; },
    'UPDATE git_light_snapshots SET cwd': (params) => { repoint.push(['git_light_snapshots', params]); return { rows: [], rowCount: 1 }; },
    'INSERT INTO audit_log': (params) => { audits.push(params); return { rows: [], rowCount: 1 }; },
  });
  const out = await scanApplicationsFromDisk({ pool, userSpaceRoot: root, actorId: OWNER, fdeName: 'alice' });

  assert.equal(out.errors.length, 0, JSON.stringify(out.errors));
  assert.equal(out.created.length, 1);
  const [c] = out.created;
  assert.equal(c.display_name, 'legacy-shop');
  assert.equal(c.renamed_from, 'legacy-shop');
  assert.equal(c.kind, 'project');
  assert.equal(c.kind_reason, 'snapshot_remote_git');
  assert.ok(APPLICATION_ID_RE.test(c.id), `id 必须是应用短 ID：${c.id}`);
  assert.equal(c.cwd_implicit_dir_check ?? undefined, undefined); // 形状钉子：条目恰为声明的键
  assert.deepEqual(Object.keys(c).sort(), ['display_name', 'id', 'kind', 'kind_reason', 'renamed_from']);

  // 目录真的被改名：旧名消失、新名存在（真盘）。
  assert.ok(!fs.existsSync(path.join(projects, 'legacy-shop')));
  assert.ok(fs.statSync(path.join(projects, c.id)).isDirectory());

  // 注册行：status=active（理由长注释在函数头），display_name=原目录名。
  assert.equal(inserted.length, 1);
  const [id, displayName, icon, owner, kind, status, summary] = inserted[0];
  assert.equal(id, c.id);
  assert.equal(displayName, 'legacy-shop');
  assert.equal(icon, null);
  assert.equal(owner, OWNER);
  assert.equal(kind, 'project');
  assert.equal(status, 'active');
  assert.equal(summary, null);

  // 四表重指：值形状逐表钉 `~/projects/<D>` → `~/projects/<id>`（chat_sessions/macro_assignments 按 user_id，
  // port_observations/git_light_snapshots 按 fde_id）；git_light_snapshots 的 UPDATE 前必有同键 DELETE（防 PK 冲突）。
  const byTable = Object.fromEntries(repoint);
  assert.deepEqual(byTable.chat_sessions, [OWNER, `~/projects/${c.id}`, '~/projects/legacy-shop']);
  assert.deepEqual(byTable.macro_assignments, [OWNER, `~/projects/${c.id}`, '~/projects/legacy-shop']);
  assert.deepEqual(byTable.port_observations, [OWNER, `~/projects/${c.id}`, '~/projects/legacy-shop']);
  assert.deepEqual(byTable.git_light_snapshots, [OWNER, `~/projects/${c.id}`, '~/projects/legacy-shop']);
  const sqls = pool.calls.map((q) => q.sql);
  const delIdx = sqls.findIndex((s) => s.startsWith('DELETE FROM git_light_snapshots'));
  const updIdx = sqls.findIndex((s) => s.startsWith('UPDATE git_light_snapshots SET cwd'));
  assert.ok(delIdx >= 0 && updIdx > delIdx, 'git_light_snapshots 必须先删新 cwd 位陈行再 UPDATE');

  // 审计：复用既有动作，details 恰为 registry 白名单三键。
  assert.equal(audits.length, 1);
  assert.equal(audits[0][1], 'user.application_created');
  assert.equal(audits[0][2], c.id);
  assert.deepEqual(JSON.parse(audits[0][3]), { kind: 'project', display_name: 'legacy-shop', status: 'active' });
});

test('M1：无快照 ⇒ 保守 playground + kind_reason=no_snapshot；有快照无远端证据 ⇒ playground + snapshot_no_remote', async () => {
  const { root } = makeProjectsRoot({ dirs: ['no-snap', 'no-remote'] });
  const pool = makePool({
    'SELECT id FROM applications': { rows: [], rowCount: 0 },
    'SELECT facts FROM git_light_snapshots': snapshotHandler({ '~/projects/no-remote': factsNoRemote }),
  });
  const out = await scanApplicationsFromDisk({ pool, userSpaceRoot: root, actorId: OWNER, fdeName: 'alice' });
  assert.equal(out.errors.length, 0, JSON.stringify(out.errors));
  const byName = Object.fromEntries(out.created.map((c) => [c.display_name, c]));
  assert.equal(byName['no-snap'].kind, 'playground');
  assert.equal(byName['no-snap'].kind_reason, 'no_snapshot');
  assert.equal(byName['no-remote'].kind, 'playground');
  assert.equal(byName['no-remote'].kind_reason, 'snapshot_no_remote');
  // facts 以对象（pg jsonb 解析形状）下发时同判据（不能只吃字符串形状）。
  const { root: root2 } = makeProjectsRoot({ dirs: ['obj-shape'] });
  const pool2 = makePool({
    'SELECT id FROM applications': { rows: [], rowCount: 0 },
    'SELECT facts FROM git_light_snapshots': snapshotHandler({
      '~/projects/obj-shape': JSON.parse(factsWithRemote),
    }),
  });
  const out2 = await scanApplicationsFromDisk({ pool: pool2, userSpaceRoot: root2, actorId: OWNER, fdeName: 'alice' });
  assert.equal(out2.created[0].kind, 'project');
  assert.equal(out2.created[0].kind_reason, 'snapshot_remote_git');
});

test('M1：隐藏目录 / symlink / 非目录 / 已注册目录被跳过（reason 逐格钉）', async () => {
  const { root } = makeProjectsRoot({
    dirs: ['.hidden', 'registered', 'fresh'],
    files: ['loose-file'],
    symlinks: [['link-out', '/etc']],
  });
  const pool = makePool({
    'SELECT id FROM applications': [{ id: 'registered' }],
    'SELECT facts FROM git_light_snapshots': snapshotHandler({}),
  });
  const out = await scanApplicationsFromDisk({ pool, userSpaceRoot: root, actorId: OWNER, fdeName: 'alice' });
  const byDir = Object.fromEntries(out.skipped.map((s) => [s.dir, s.reason]));
  assert.equal(byDir['.hidden'], 'hidden');
  assert.equal(byDir['link-out'], 'symlink');
  assert.equal(byDir['loose-file'], 'not_a_directory');
  assert.equal(byDir.registered, 'already_registered');
  assert.equal(out.created.length, 1); // 只有 fresh 被收编
  assert.equal(out.created[0].display_name, 'fresh');
});

test('M1：幂等——再扫一次 created 为空（已收编目录全部 already_registered）', async () => {
  const { root } = makeProjectsRoot({ dirs: ['once'] });
  const registered = [];
  const pool = makePool({
    'SELECT id FROM applications': () => ({ rows: registered.map((id) => ({ id })), rowCount: registered.length }),
    'SELECT facts FROM git_light_snapshots': snapshotHandler({}),
    'INSERT INTO applications': (params) => { registered.push(params[0]); return { rows: [], rowCount: 1 }; },
  });
  const a = await scanApplicationsFromDisk({ pool, userSpaceRoot: root, actorId: OWNER, fdeName: 'alice' });
  assert.equal(a.created.length, 1);
  const b = await scanApplicationsFromDisk({ pool, userSpaceRoot: root, actorId: OWNER, fdeName: 'alice' });
  assert.deepEqual(b.created, []);
  assert.equal(b.skipped.length, 1);
  assert.equal(b.skipped[0].reason, 'already_registered');
  assert.equal(b.skipped[0].dir, a.created[0].id);
});

test('M1：失败隔离——改名失败不落行；单目录事务失败只毒掉自己，其它目录照常收编', async () => {
  const { root, projects } = makeProjectsRoot({ dirs: ['doomed', 'badaudit', 'good'] });
  const realRename = fs.renameSync.bind(fs);
  const fsImpl = {
    readdirSync: (p, o) => fs.readdirSync(p, o),
    lstatSync: (p) => fs.lstatSync(p),
    renameSync: (a, b) => {
      if (path.basename(a) === 'doomed') { const e = new Error(`EXDEV: cross-device link not permitted '${a}'`); e.code = 'EXDEV'; throw e; }
      return realRename(a, b);
    },
  };
  const pool = makePool({
    'SELECT id FROM applications': { rows: [], rowCount: 0 },
    'SELECT facts FROM git_light_snapshots': snapshotHandler({}),
    // badaudit 的事务在审计腿爆：行回滚（假 pool 无真事务，验的是「该目录进 errors、不进气 created」）。
    'INSERT INTO audit_log': (params) => {
      if (JSON.parse(params[3]).display_name === 'badaudit') throw new Error('audit boom');
      return { rows: [], rowCount: 1 };
    },
  });
  const out = await scanApplicationsFromDisk({ pool, fsImpl, userSpaceRoot: root, actorId: OWNER, fdeName: 'alice' });
  assert.equal(out.created.length, 1, JSON.stringify(out));
  assert.equal(out.created[0].display_name, 'good');
  const errByDir = Object.fromEntries(out.errors.map((e) => [e.dir, e]));
  assert.equal(errByDir.doomed.code, 'EXDEV', '改名失败：真实 errno 上招');
  // S1（fix-270102-32 验收）：响应 message 不再原样带底层异常原文（fs 错含宿主绝对路径，前端会原样显示）
  // ——只留 errno 码；「审计失败只毒掉自己这个目录」的隔离语义改由 code/dir 承载，细节留在服务端日志。
  assert.match(errByDir.doomed.message, /EXDEV/, 'errno 码仍在安全文案里');
  assert.ok(!errByDir.doomed.message.includes(root), '响应文案不含宿主绝对路径');
  assert.equal(errByDir.badaudit.code, 'scan_failed', '无机器码的错（audit boom）不泄露原文');
  assert.equal(errByDir.badaudit.message, '扫描目录失败', '审计失败只毒掉自己这个目录（响应只给安全文案）');
  assert.equal(out.errors.length, 2);
  // doomed 保持原名（rename 先败 ⇒ 什么都没发生，也没有 INSERT）。
  assert.ok(fs.existsSync(path.join(projects, 'doomed')));
  const insertForDoomed = pool.calls.filter((q) => q.sql.startsWith('INSERT INTO applications') && q.params[1] === 'doomed');
  assert.equal(insertForDoomed.length, 0, '改名失败 ⇒ 不落行');
  // badaudit：改名已成而落行失败 ⇒ 留下的是「有目录无行」（§2.1 正常态，可再扫收编），绝非「行在目录不在」。
  const badauditId = pool.calls.find((q) => q.sql.startsWith('INSERT INTO applications') && q.params[1] === 'badaudit').params[0];
  assert.ok(fs.statSync(path.join(projects, badauditId)).isDirectory());
});

test('M1：目标目录位已被占 ⇒ 记 target_exists，不改名不落行（宁可漏收编不可覆盖）', async () => {
  const { root, projects } = makeProjectsRoot({ dirs: ['collide'] });
  // 让新 ID 的 lstat 命中：伪造 fsImpl 只对新路径撒谎。
  const fsImpl = {
    readdirSync: (p, o) => fs.readdirSync(p, o),
    lstatSync: (p) => (p.startsWith(path.join(projects, 'app_')) ? { isDirectory: () => true } : fs.lstatSync(p)),
    renameSync: () => { throw new Error('rename 不该被调到'); },
  };
  const pool = makePool({
    'SELECT id FROM applications': { rows: [], rowCount: 0 },
    'SELECT facts FROM git_light_snapshots': snapshotHandler({}),
  });
  const out = await scanApplicationsFromDisk({ pool, fsImpl, userSpaceRoot: root, actorId: OWNER, fdeName: 'alice' });
  assert.equal(out.created.length, 0);
  assert.equal(out.errors.length, 1);
  assert.equal(out.errors[0].code, 'target_exists');
  assert.ok(fs.existsSync(path.join(projects, 'collide')), '目录不许被动过');
});

test('M1：鉴权边界——无工位 400；只扫自己工位（路径由 fdeName 派生，projects 根不存在 ⇒ 空扫描）', async () => {
  const { root } = makeProjectsRoot({});
  const pool = makePool({});
  await assert.rejects(
    () => scanApplicationsFromDisk({ pool, userSpaceRoot: root, actorId: OWNER, fdeName: null }),
    (e) => e instanceof ApplicationError && e.code === 'fde_name_required' && e.httpStatus === 400,
  );
  // 别人的工位（本 tmp 里不存在该目录）⇒ 空扫描不炸。
  const out = await scanApplicationsFromDisk({ pool, userSpaceRoot: root, actorId: OWNER, fdeName: 'bob' });
  assert.deepEqual(out, { created: [], skipped: [], errors: [] });
});

// ── M2：旧 cwd 驱动路径退役 ─────────────────────────────────────────────────

test('M2 createSession：缺 subject_type ⇒ 400 validation_failed（details.field=subject_type）；空白串同拒', async () => {
  const pool = makePool({});
  for (const blank of [undefined, null, '', '   ']) {
    await assert.rejects(
      () => createSession(pool, { userId: OWNER, projectId: undefined, subjectType: blank }),
      (e) => e instanceof SessionError && e.code === 'validation_failed' && e.httpStatus === 400
        && e.details?.field === 'subject_type',
      `缺 subject_type 必须 400（got ${JSON.stringify(blank)}）`,
    );
  }
});

test('M2 createSession：带 cwd/project_id ⇒ 400（details.field=cwd + retired 键）；不再查工位、不再 mkdir', async () => {
  const pool = makePool({});
  await assert.rejects(
    () => createSession(pool, { userId: OWNER, projectId: '~/projects/foo', config: { userSpaceRoot: ROOT } }),
    (e) => e instanceof SessionError && e.code === 'validation_failed'
      && e.details?.field === 'cwd' && Array.isArray(e.details?.retired) && e.details.retired.join() === 'cwd,project_id',
  );
  // 旧 mkdir 腿的两条前置查询（active 用户 fde_name + userSpaceRoot 判缺）不许再出现——退役判据先于一切。
  assert.deepEqual(pool.calls, [], '带退役键时必须直接拒，不发出任何 SQL（旧实现会先查 fde_name 再 ensureDirSafe）');
});

test('M2 createSession：空串/纯空白串的 cwd 同样按退役键拒（S3：判据是「键在即拒」，不是「非空才拒」）', async () => {
  const pool = makePool({});
  for (const blank of ['', '   ', '\t\n']) {
    await assert.rejects(
      () => createSession(pool, {
        userId: OWNER, projectId: blank, subjectType: 'application', subjectId: 'app_2abcdefg3hjkmnpq',
      }),
      (e) => e instanceof SessionError && e.code === 'validation_failed' && e.httpStatus === 400
        && e.details?.field === 'cwd' && e.details?.retired?.join() === 'cwd,project_id',
      `空串形态的退役键必须 400（got ${JSON.stringify(blank)}）`,
    );
  }
  assert.deepEqual(pool.calls, [], '退役键判据仍先于一切 SQL');
  // 反向自证：`null`（= 没带这个键）不许撞退役闸——否则主体正例会被同一把尺误伤。
  await assert.rejects(
    () => createSession(pool, { userId: OWNER, projectId: null, subjectType: 'nosuch_kind', subjectId: 'app_2abcdefg3hjkmnpq' }),
    (e) => !(e?.details?.retired ?? []).includes('cwd'),
    '`null` 不等于「带了退役键」：必须走到主体解析器再报错',
  );
});

test('S1 同座位并发扫描串行化 ⇒ B 不会把 A 刚改名的目录当孤儿收编（不留「行在目录不在」；键 = 座位不是 actor）', async () => {
  // 病根（PR #1416 评审 S1）：两条扫描各自先读「已注册 id 集 + 目录列表」，A 改名并落行提交后，
  // B 手里的列表还是改名前的 ⇒ B 把 A 的新目录当孤儿再改名一次 ⇒ A 那行从此「有行无目录」。
  const { root, projects } = makeProjectsRoot({ dirs: ['legacy-shop'] });
  const registered = []; // 真值书架：INSERT 之后才可见（模拟 A 的提交对 B 可见）
  const pool = makePool({
    'SELECT id FROM applications': () => ({ rows: registered.map((id) => ({ id })), rowCount: registered.length }),
    'SELECT facts FROM git_light_snapshots': () => ({ rows: [], rowCount: 0 }),
    'INSERT INTO applications': (params) => { registered.push(params[0]); return { rows: [], rowCount: 1 }; },
  });
  const args = { pool, fsImpl: fs, userSpaceRoot: root, actorId: OWNER, fdeName: 'alice' };
  const [a, b] = await Promise.all([scanApplicationsFromDisk(args), scanApplicationsFromDisk(args)]);

  assert.deepEqual(a.errors, [], `A 不得失败：${JSON.stringify(a.errors)}`);
  assert.equal(a.created.length, 1, 'A 建一条');
  // 没串行时 B 的 `renameSync` 会撞 ENOENT（源目录已被 A 改名）⇒ errors 非空，这条就是那把尺。
  assert.deepEqual(b.errors, [], `B 不得失败（改名撞 ENOENT = 没串行的证据）：${JSON.stringify(b.errors)}`);
  assert.equal(b.created.length, 0, 'B 一行都不该新建');
  assert.deepEqual(b.skipped, [{ dir: a.created[0].id, reason: 'already_registered' }],
    'B 必须看到 A 已注册的目录，而不是把它当孤儿再改一次名');
  assert.deepEqual(fs.readdirSync(projects), [a.created[0].id], '盘上只剩 A 的新 ID 目录：没有第二次改名');
  // 「行在目录不在」判据（S1 要钉的那件事本身）：A 的注册行对应的目录必须在盘上。
  assert.ok(fs.statSync(path.join(projects, a.created[0].id)).isDirectory());

  // 复审 S1：互斥键 = 座位（userSpaceRoot+fdeName）不是 actorId——**不同 actor 扫同一座位**也得同链串行。
  // 键若还是 actorId，这两条各排一条链 ⇒ 后手改名撞 ENOENT（errors 非空），就是这把新尺的量物。
  fs.mkdirSync(path.join(projects, 'second-shop'));
  const [c, d] = await Promise.all([
    scanApplicationsFromDisk({ ...args, actorId: OWNER }),
    scanApplicationsFromDisk({ ...args, actorId: '44444444-4444-4444-8444-444444444444' }),
  ]);
  assert.deepEqual(c.errors, [], `同座位不同 actor 必须同链（不同链 = 键没换成座位的证据）：${JSON.stringify(c.errors)}`);
  assert.deepEqual(d.errors, [], `同上：${JSON.stringify(d.errors)}`);
  assert.equal(c.created.length + d.created.length, 1, 'second-shop 恰好被收编一次');
  assert.equal(fs.readdirSync(projects).length, 2, '盘上两个目录：没有第二次改名');
});

test('S1 互斥按 actor 分链：不同用户的扫描不互相排队（不是一把全局锁）', async () => {
  const wA = makeProjectsRoot({ dirs: ['mine-app'] });
  const wB = makeProjectsRoot({ dirs: [] });
  fs.mkdirSync(path.join(wB.root, 'bob', 'projects', 'other-app'), { recursive: true });
  let release; const gate = new Promise((res) => { release = res; });
  const OTHER = '22222222-2222-4222-8222-222222222222';
  const pool = makePool({
    'SELECT id FROM applications': (params) => (params[0] === OWNER
      ? gate.then(() => ({ rows: [], rowCount: 0 }))
      : Promise.resolve({ rows: [], rowCount: 0 })),
    'SELECT facts FROM git_light_snapshots': () => ({ rows: [], rowCount: 0 }),
    'INSERT INTO applications': () => ({ rows: [], rowCount: 1 }),
  });
  const pMine = scanApplicationsFromDisk({ pool, fsImpl: fs, userSpaceRoot: wA.root, actorId: OWNER, fdeName: 'alice' });
  const pOther = scanApplicationsFromDisk({ pool, fsImpl: fs, userSpaceRoot: wB.root, actorId: OTHER, fdeName: 'bob' });
  // alice 还堵在 gate 上时 bob 必须已经跑完；若互斥是一把全局锁，这一句会直接挂到超时。
  const other = await pOther;
  assert.equal(other.created.length, 1);
  release();
  const mine = await pMine;
  assert.equal(mine.created.length, 1);
});

test('M2 createSession：subject 形态照常走解析器（INSERT 带 subject 三键，零 mkdir 前置查询）', async () => {
  const APP = 'app_2abcdefg3hjkmnpq';
  const inserted = [];
  const pool = makePool({
    'INSERT INTO chat_sessions': (params) => {
      inserted.push(params);
      return { rows: [{ id: 's1', user_id: OWNER, project_id: null, cwd: `~/projects/${APP}`, title: '', title_source: 'auto', model: null, status: 'active', last_seq: 0, created_at: new Date(), updated_at: new Date() }], rowCount: 1 };
    },
  });
  const subjectDeps = {
    getApplication: async () => ({ id: APP, owner_user_id: OWNER, kind: 'playground', status: 'active' }),
    getUser: async () => ({ id: OWNER, supervisor_id: null, status: 'active' }),
  };
  const dto = await createSession(pool, {
    userId: OWNER, projectId: undefined, subjectType: 'application', subjectId: APP, mode: 'writable',
    title: 't', subjectDeps, config: { userSpaceRoot: ROOT },
  });
  assert.equal(dto.cwd, `~/projects/${APP}`);
  assert.equal(inserted.length, 1);
  const params = inserted[0];
  assert.equal(params[1], `~/projects/${APP}`); // cwd 由解析器派生
  assert.equal(params[4], 'application');
  assert.equal(params[5], APP);
  assert.equal(params[6], 'writable');
  // 旧「＋新建目录」腿的 fde_name 预检（writable 主体根本不需要工位）不得出现。
  assert.equal(pool.calls.filter((q) => /fde_name FROM users/.test(q.sql)).length, 0);
});

test('M2 validateRunCwd：~/projects/foo 拒；~/projects/<合法短 ID> 过（绝对折叠支同闸）', () => {
  const APP = 'app_2abcdefg3hjkmnpq';
  assert.equal(validateRunCwd(`~/projects/${APP}`, {}), `~/projects/${APP}`);
  assert.throws(() => validateRunCwd('~/projects/foo', {}),
    (e) => e instanceof SessionError && e.code === 'validation_failed' && e.details?.field === 'cwd');
  assert.throws(() => validateRunCwd(`${ROOT}/alice/projects/foo`, { userSpaceRoot: ROOT, fdeName: 'alice' }),
    (e) => e instanceof SessionError && e.code === 'validation_failed' && e.details?.field === 'cwd');
  assert.equal(validateRunCwd(`${ROOT}/alice/projects/${APP}`, { userSpaceRoot: ROOT, fdeName: 'alice' }), `~/projects/${APP}`);
});

// ── M2 HTTP 面：GET /api/dirs ⇒ 410 dirs_api_retired；POST /api/sessions 的退役入参在 HTTP 层同样 400 ──

const HTTP_FDE = {
  id: OWNER, login: 'alice', display_name: 'Alice', role: 'fde', fde_name: 'alice',
  auth_source: 'local', status: 'active',
};
const HTTP_TOKEN = 'tok-scan-shelf';

async function startServer() {
  const userspace = mkTmp('station-scan-http-');
  const staticDir = mkTmp('station-scan-static-');
  const pool = new FakePool({ users: [{ ...HTTP_FDE }] });
  pool.sessions.push({
    id: 'ls-scan', user_id: OWNER, token_hash: auth.hashToken(HTTP_TOKEN),
    created_at: new Date(), expires_at: new Date(Date.now() + 86_400_000), last_seen_at: new Date(), revoked_at: null,
  });
  const config = {
    cookie: cookieSettings('dev-scan', 604800),
    sessionTtlSeconds: 604800,
    sessionRenewIntervalSeconds: 3600,
    loginRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, maxEntries: 10000 },
    totpRateLimit: { maxFailures: 100, windowMs: 60_000, blockMs: 60_000, perTokenMaxFailures: 100, maxEntries: 10000 },
    kdfConcurrency: 2, kdfQueueLimit: 100, kdfQueueTimeoutMs: 30000,
    maxLoginLength: 128, maxPasswordLength: 256,
    totp: { issuer: 'erix-station-test', digits: 6, period: 30, window: 1 },
    dockerHost: 'tcp://127.0.0.1:1', staticDir,
    userSpaceRoot: userspace, fdeUid: process.getuid?.() ?? 1000, fdeGid: process.getgid?.() ?? 1000,
    fileUploadMaxBytes: 32 * 1024 * 1024,
  };
  const server = createServer({
    pool, config, docker: null,
    llmGateway: { async listCredentials() { return { credentials: [] }; }, async listModels() { return { data: [] }; } },
    log: { error: () => {}, warn: () => {}, log: () => {} },
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    cookie: `${config.cookie.name}=${HTTP_TOKEN}`,
    close: () => new Promise((res) => server.close(res)),
  };
}

test('M2 HTTP：GET /api/dirs ⇒ 410 dirs_api_retired（照 project_api_retired 先例，登录腿）', async () => {
  const s = await startServer();
  try {
    const res = await fetch(`${s.base}/api/dirs`, { headers: { cookie: s.cookie } });
    assert.equal(res.status, 410);
    const body = await res.json();
    assert.equal(body.error.code, 'dirs_api_retired');
    assert.match(body.error.message, /书架|\/api\/applications/);
  } finally { await s.close(); }
});

test('M2 HTTP：POST /api/sessions 缺 subject ⇒ 400 subject_type；带 cwd ⇒ 400 retired；都不落 SQL 之外的 mkdir', async () => {
  const s = await startServer();
  try {
    const hit = async (body) => {
      const res = await fetch(`${s.base}/api/sessions`, {
        method: 'POST',
        headers: { cookie: s.cookie, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, error: (await res.json())?.error };
    };
    const noSubject = await hit({ title: 'x' });
    assert.equal(noSubject.status, 400);
    assert.equal(noSubject.error.details?.field, 'subject_type');
    const withCwd = await hit({ cwd: '~/projects/foo' });
    assert.equal(withCwd.status, 400);
    assert.equal(withCwd.error.details?.field, 'cwd');
    assert.deepEqual(withCwd.error.details?.retired, ['cwd', 'project_id']);
    const withProjectId = await hit({ project_id: '~/projects/foo' });
    assert.equal(withProjectId.status, 400);
    assert.equal(withProjectId.error.details?.field, 'cwd');
  } finally { await s.close(); }
});

// ── fix-270102-32 B1：扫描同事务按 §12 优先级回填会话主体（假 pool 钉 SQL 形状与顺序）──
test('B1：重指 chat_sessions 后同事务发三支主体回填 UPDATE（macro 关联→subagent 继承→application 兜底），参数钉新 cwd', async () => {
  const { root } = makeProjectsRoot({ dirs: ['legacy-shop'] });
  const pool = makePool({
    'SELECT id FROM applications': { rows: [], rowCount: 0 },
    'SELECT facts FROM git_light_snapshots': snapshotHandler({}),
  });
  const out = await scanApplicationsFromDisk({ pool, userSpaceRoot: root, actorId: OWNER, fdeName: 'alice' });
  assert.equal(out.errors.length, 0, JSON.stringify(out.errors));
  const newCwd = `~/projects/${out.created[0].id}`;
  const sqls = pool.calls.map((q) => q.sql);
  const idxRepoint = sqls.findIndex((x) => x.startsWith('UPDATE chat_sessions SET cwd'));
  const idxMacro = sqls.findIndex((x) => /SET subject_type = 'macro'/.test(x));
  const idxInherit = sqls.findIndex((x) => /SET subject_type = p\.subject_type/.test(x));
  const idxApp = sqls.findIndex((x) => /SET subject_type = 'application'/.test(x));
  assert.ok(idxRepoint >= 0, 'cwd 重指必须在');
  // PR #1420 评审 B2：macro 回填必须落在 `macro_assignments` 重指**之后**——用户级订阅 join 支
  // `a.cwd = s2.cwd` 里 s2.cwd 已是新值，a.cwd 晚重指则谓词永假 ⇒ 旧宏会话掉进 (3) 兜底。
  // 假 pool 按真实顺序收语句 ⇒ 索引顺序即语句下发顺序；再钉两处回填占位值同源（正确时点谓词成立）。
  const idxAssign = sqls.findIndex((x) => x.startsWith('UPDATE macro_assignments SET cwd'));
  assert.ok(idxAssign >= 0, 'macro_assignments 重指必须在');
  assert.ok(idxRepoint < idxMacro && idxMacro < idxInherit && idxInherit < idxApp && idxAssign < idxMacro,
    `顺序必须 重指(sessions)→重指(assigns)→macro→subagent继承→application兜底：${idxRepoint}/${idxAssign}/${idxMacro}/${idxInherit}/${idxApp}`);
  assert.equal(pool.calls[idxAssign].params[1], pool.calls[idxMacro].params[1],
    'join 谓词 a.cwd = s2.cwd 在回填时点碰到的值 = macro_assignments 重指目标值（newCwd）');
  for (const i of [idxMacro, idxInherit, idxApp]) {
    assert.deepEqual(pool.calls[i].params, [OWNER, newCwd], '回填只圈本人 + 新 cwd');
    assert.match(pool.calls[i].sql, /subject_type IS NULL/, '只回填无主体的旧行（幂等，不动已绑会话）');
  }
  // §12 (1) macro：origin 前缀 + macro_run 关联（订阅账 join），subject_id 取最近一条。
  assert.match(pool.calls[idxMacro].sql, /origin LIKE 'macro:%'/);
  // PR #1420 评审 S1：§12「macro/review sessions」的字面覆盖——审查会话 origin=`review:<macroRunId>`。
  assert.match(pool.calls[idxMacro].sql, /\(s2\.origin LIKE 'macro:%' OR s2\.origin LIKE 'review:%'\)/,
    "origin 判据必须同时覆盖 macro:% 与 review:%（§12 字面，评审 S1）");
  // PR #1420 评审 B2 守卫：无子会话的 run 会给 resolver 空 cwd ⇒ subject_source_invalid 500。
  assert.match(pool.calls[idxMacro].sql, /r\.child_session_id IS NOT NULL/,
    'macro 回填只允许可解析出 cwd 的 run（带 child_session_id）');
  assert.match(pool.calls[idxMacro].sql, /JOIN macro_runs r ON r\.assignment_id = a\.id/);
  assert.match(pool.calls[idxMacro].sql, /ORDER BY s2\.id, r\.started_at DESC/);
  // §12 subagent 继承：只碰 kind='subagent' 且有父且父已绑。
  assert.match(pool.calls[idxInherit].sql, /kind = 'subagent'/);
  assert.match(pool.calls[idxInherit].sql, /p\.subject_type IS NOT NULL/);
  // §12 (3) 兜底：application + 本次新 appId + writable（合法值域照 subject-resolver）。
  assert.match(pool.calls[idxApp].sql, /SET subject_type = 'application', subject_id = \$2, mode = 'writable'/);
});

// ── fix-270102-32 B3：kind 主判据 = git-light `has_remote`（脏工作区不再降级）──
const factsDirtyWithRemote = JSON.stringify({
  partial: false, git_available: true, outer_repo_covered: true, truncated_repos: [],
  // 脏工作区：push_state 折叠 unknown，但 has_remote 是独立事实（git-light B3 补格）。
  repos: [{ rel: '', branch: 'main', no_commits: false, has_content: true, nested_count: 0, tracked_count: 2,
    untracked_count: 1, status_truncated: false, check_state: 'ok', push_state: 'unknown', has_remote: true, head_sha: 'b'.repeat(40) }],
});
const factsHasRemoteFalseSynced = JSON.stringify({
  partial: false, git_available: true, outer_repo_covered: true, truncated_repos: [],
  repos: [{ rel: '', branch: 'main', push_state: 'synced', has_remote: false, head_sha: 'c'.repeat(40) }],
});
const factsNoHasRemoteKey = (pushState) => JSON.stringify({
  partial: false, git_available: true, outer_repo_covered: true, truncated_repos: [],
  repos: [{ rel: '', branch: 'main', push_state: pushState, head_sha: 'd'.repeat(40) }], // 旧快照：没有 has_remote 键
});

async function scanOneSnapshot(factsJson) {
  const { root } = makeProjectsRoot({ dirs: ['legacy-shop'] });
  const pool = makePool({
    'SELECT id FROM applications': { rows: [], rowCount: 0 },
    'SELECT facts FROM git_light_snapshots': snapshotHandler({ '~/projects/legacy-shop': factsJson }),
  });
  const out = await scanApplicationsFromDisk({ pool, userSpaceRoot: root, actorId: OWNER, fdeName: 'alice' });
  assert.equal(out.errors.length, 0, JSON.stringify(out.errors));
  assert.equal(out.created.length, 1);
  return out.created[0];
}

test('B3：has_remote:true + 脏工作区（push_state unknown）⇒ project（有远端 ⇒ project，脏树不再降级）', async () => {
  const c = await scanOneSnapshot(factsDirtyWithRemote);
  assert.equal(c.kind, 'project');
  assert.equal(c.kind_reason, 'snapshot_remote_git');
});

test('B3：has_remote:false ⇒ playground（即便 push_state=synced 的矛盾组合也不升级）', async () => {
  const c = await scanOneSnapshot(factsHasRemoteFalseSynced);
  assert.equal(c.kind, 'playground');
  assert.equal(c.kind_reason, 'snapshot_no_remote');
});

test('B3：has_remote 缺键（旧快照）⇒ 退回保守判据（synced⇒project，unknown⇒playground）', async () => {
  const synced = await scanOneSnapshot(factsNoHasRemoteKey('synced'));
  assert.equal(synced.kind, 'project', '缺键 + synced ⇒ 旧保守判据仍承诺 project');
  const unknown = await scanOneSnapshot(factsNoHasRemoteKey('unknown'));
  assert.equal(unknown.kind, 'playground', '缺键 + unknown ⇒ 保守 playground（旧行为逐字不变）');
});

// ── PR #1420 评审 N2：pg SQLSTATE（5 位大写 alnum）进安全文案，不再落通用句 ──
test('N2：pg SQLSTATE（23505 这类 5 位数字码）作为短机器码进 errors[].message（不含路径），通用句只留给无码错', async () => {
  const { root } = makeProjectsRoot({ dirs: ['pgboom'] });
  const pool = makePool({
    'SELECT id FROM applications': { rows: [], rowCount: 0 },
    'SELECT facts FROM git_light_snapshots': snapshotHandler({}),
    'UPDATE git_light_snapshots SET cwd': () => {
      const e = new Error('duplicate key value violates unique constraint "git_light_snapshots_pkey"');
      e.code = '23505'; // pg SQLSTATE：旧正则只收 ^[A-Z] 开头 ⇒ 这类码被抹成通用句（评审 N2）
      throw e;
    },
  });
  const out = await scanApplicationsFromDisk({ pool, userSpaceRoot: root, actorId: OWNER, fdeName: 'alice' });
  assert.equal(out.created.length, 0);
  assert.equal(out.errors.length, 1, JSON.stringify(out.errors));
  assert.equal(out.errors[0].code, '23505', 'code 字段照旧原样下发');
  assert.equal(out.errors[0].message, '扫描目录失败（23505）', 'SQLSTATE 进短码文案');
  assert.ok(!out.errors[0].message.includes(root), '响应文案仍不含宿主绝对路径');
});
