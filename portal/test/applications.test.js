// 单测：应用注册表（#1244 切片 3，portal/src/applications.js）。
// 纪律（AGENTS §4）：注入假 pool / 假 fs / 固定时间源，**零真库零真盘**；期望全部钉字面量。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ApplicationError,
  APPLICATION_ID_RE,
  listApplicationsForActor,
  listApplicationsForFde,
  getApplication,
  createApplication,
  updateApplication,
  archiveApplication,
  restoreApplication,
  hardDeleteApplication,
  applicationCwd,
  applicationDir,
} from '../src/applications.js';
import { newId, ID_BODY_PATTERN_SOURCE } from '../src/id.js';

// ── 假件 ─────────────────────────────────────────────────────────────────────

/** 假 pool：按「SQL 片段 → 处理器」的**插入序**首个命中派发；未命中返回 `{rows:[], rowCount:1}`（写腿默认成功）。 */
function makePool(handlers = {}) {
  const calls = [];
  const run = (sql, params) => {
    calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
    for (const [key, fn] of Object.entries(handlers)) {
      if (sql.includes(key)) {
        if (typeof fn === 'function') return fn(params, calls);
        if (Array.isArray(fn)) return { rows: fn, rowCount: fn.length };
        return fn; // 已是 `{rows, rowCount}` 形状的原样返回
      }
    }
    return { rows: [], rowCount: 1 };
  };
  return {
    calls,
    query: async (sql, params) => run(sql, params),
    connect: async () => ({
      query: async (sql, params) => run(sql, params),
      release() {},
    }),
  };
}

/** 假 fs：只实现本模块用到的四个动作；`dirs` 是「存在的目录」集合。 */
function makeFs({ dirs = [] } = {}) {
  const present = new Set(dirs);
  const ops = [];
  return {
    ops,
    lstatSync(p) {
      ops.push(['lstat', p]);
      if (present.has(p)) return { isDirectory: () => true };
      const err = new Error(`ENOENT: no such file or directory, lstat '${p}'`);
      err.code = 'ENOENT';
      throw err;
    },
    mkdirSync(p, opts) { ops.push(['mkdir', p, opts]); present.add(p); },
    chmodSync(p, m) { ops.push(['chmod', p, m]); },
    chownSync(p, uid, gid) { ops.push(['chown', p, uid, gid]); },
    rmSync(p, opts) { ops.push(['rm', p, opts]); present.delete(p); },
  };
}

const T0 = new Date('2026-02-01T00:00:00.000Z');
const T1 = new Date('2026-02-02T00:00:00.000Z');
const NOW = new Date('2026-02-03T00:00:00.000Z');
const ROOT = '/users-root';

const OWNER = '11111111-1111-1111-1111-111111111111';
const SUP = '22222222-2222-2222-2222-222222222222';
const OTHER = '33333333-3333-3333-3333-333333333333';
const APP_ID = 'app_2abcdefg3hjkmnpq'; // `app_` + 定长 16（31 安全字符集，与 DDL CHECK 同集）
const APP_DIR = `${ROOT}/alice/projects/${APP_ID}`;

function appRow(over = {}) {
  return {
    id: APP_ID,
    display_name: '我的试验田',
    icon: '🧪',
    kind: 'playground',
    status: 'active',
    summary: '一句话简介',
    owner_user_id: OWNER,
    // owner 名两键（LEFT JOIN users owner 的两列；PR #1391 评审 S1：DTO 从此下发）。
    owner_login: 'alice',
    owner_display_name: '爱丽丝',
    repo_host: null, repo_org: null, repo_name: null, repo_branch: null, repo_verified_at: null,
    created_at: T0, updated_at: T1, archived_at: null, archived_by: null,
    owner_supervisor_id: SUP,
    owner_fde_name: 'alice',
    ...over,
  };
}

/** 详情腿的取行处理器（fetchApplicationRow 的字面片段）。 */
const fetchRowHandler = (row) => ({ 'AS owner_supervisor_id': () => ({ rows: row ? [row] : [], rowCount: row ? 1 : 0 }) });

async function rejectWith(promise, { code, httpStatus }) {
  let caught = null;
  await promise.then(() => {}, (err) => { caught = err; });
  assert.ok(caught instanceof ApplicationError, `期望 ApplicationError，实得 ${String(caught)}`);
  assert.equal(caught.code, code);
  assert.equal(caught.httpStatus, httpStatus);
  return caught;
}

const sqlCalls = (pool, fragment) => pool.calls.filter((c) => c.sql.includes(fragment));

// ── 有序 ID 形态 ─────────────────────────────────────────────────────────────

test('有序 ID 形态：newId(app) 逐字匹配 DDL CHECK 的形状，总长 20', () => {
  // 与生成器同一把尺：本模块的闸必须与 id.js 导出的 DDL 拼法逐字相等（口径同 application-schema.test.js）。
  assert.equal(APPLICATION_ID_RE.source, `^app_${ID_BODY_PATTERN_SOURCE}$`);
  for (let i = 0; i < 50; i += 1) {
    const id = newId('app');
    assert.match(id, APPLICATION_ID_RE);
    assert.equal(id.length, 20);
  }
  // 逐字回验字符集（31 安全字符集，剔除 0/o/1/i/l）。
  assert.doesNotMatch(newId('app'), /[01ilo]/);
});

// ── 列表（§4.1 可见性矩阵，SQL 谓词逐字钉）──────────────────────────────────

test('列表可见性矩阵（SQL 谓词字面）：本人 / 公开 idea|project / 直属主管；playground 永不公开', async () => {
  const pool = makePool({});
  await listApplicationsForActor(pool, { actorId: OWNER });
  assert.equal(pool.calls.length, 1);
  const { sql, params } = pool.calls[0];
  assert.deepEqual(params, [OWNER, false]);
  // 三档可见性各是一条 OR 支路（缺一即矩阵塌一格）。
  assert.ok(sql.includes('a.owner_user_id = $1'), 'owner 支路');
  assert.ok(sql.includes(`a.kind IN ('idea', 'project')`), '公开支路（playground 不在其中）');
  assert.ok(sql.includes('owner.supervisor_id = $1'), '直属主管支路（等值比较，不递归）');
  // archived 默认全局隐藏；公开支路**不**含 playground 的字面反向确认：
  assert.ok(!sql.includes(`a.kind IN ('idea', 'project', 'playground')`));
  // 排序稳定全序 + 归档开关。
  assert.ok(sql.includes('ORDER BY a.updated_at DESC, a.id'));
  assert.ok(sql.includes(`OR ($2::boolean AND a.owner_user_id = $1)`), 'archived 只对本人 + includeArchived 放行');
});

test('列表：archived 隐藏规则（谓词字面）——非 archived 才进可见集，归档件只在 include_archived 时按 owner 放行', async () => {
  const pool = makePool({});
  await listApplicationsForActor(pool, { actorId: OWNER, includeArchived: true });
  assert.deepEqual(pool.calls[0].params, [OWNER, true]);
  const sql = pool.calls[0].sql;
  assert.ok(sql.includes(`WHERE (a.status <> 'archived'`), '非 archived 才可走可见支路');
  assert.ok(sql.includes('OR ($2::boolean AND a.owner_user_id = $1)'), '归档件唯一放行格：本人 + 开关');
});

test('列表 DTO：每格含契约键集 + repo 四键 + 派生 cwd（字面）', async () => {
  const pool = makePool({
    'FROM applications a': { rows: [appRow(), appRow({
      id: 'app_3bcdefgh4jkmnpqr', kind: 'project', display_name: '正式项目',
      repo_host: 'git.example.test', repo_org: 'acme', repo_name: 'widget', repo_branch: 'main',
      repo_verified_at: T1,
    })],
    },
  });
  const res = await listApplicationsForActor(pool, { actorId: OTHER });
  assert.deepEqual(res, {
    items: [
      {
        id: APP_ID, display_name: '我的试验田', icon: '🧪', kind: 'playground', status: 'active',
        summary: '一句话简介', owner_user_id: OWNER, owner_login: 'alice', owner_display_name: '爱丽丝',
        owner_supervisor_id: SUP,
        repo_host: null, repo_org: null, repo_name: null, repo_branch: null, repo_verified_at: null,
        created_at: T0, updated_at: T1, archived_at: null, archived_by: null,
        cwd: `~/projects/${APP_ID}`,
      },
      {
        id: 'app_3bcdefgh4jkmnpqr', display_name: '正式项目', icon: '🧪', kind: 'project', status: 'active',
        summary: '一句话简介', owner_user_id: OWNER, owner_login: 'alice', owner_display_name: '爱丽丝',
        owner_supervisor_id: SUP,
        repo_host: 'git.example.test', repo_org: 'acme', repo_name: 'widget', repo_branch: 'main', repo_verified_at: T1,
        created_at: T0, updated_at: T1, archived_at: null, archived_by: null,
        cwd: '~/projects/app_3bcdefgh4jkmnpqr',
      },
    ],
  });
});

// ── PR #1391 评审 S1：owner 名两键（审批队列「属主」列与详情面板的数据源）───────────

test('S1：三条读腿的 SELECT 都带 owner_login/owner_display_name 列（APP_COLUMNS 引用 owner.* ⇒ 每条腿都得有 join）', async () => {
  // 列表腿（listApplicationsForActor）：列缺 ⇒ DTO 恒 null ⇒ 审批队列「属主」列恒 `—`。
  // join 也逐腿钉死（PR #1392 评审 nit 4：只靠列名断言，join 被人从某条腿挪走同样能绿）：
  // APP_COLUMNS 引用 owner.* 别名，任何一条腿缺 join = 整条 SQL 引用不存在的别名。
  const listPool = makePool({});
  await listApplicationsForActor(listPool, { actorId: OWNER });
  assert.ok(listPool.calls[0].sql.includes('owner.login AS owner_login'), '列表 SELECT 必带 owner_login');
  assert.ok(listPool.calls[0].sql.includes('owner.display_name AS owner_display_name'), '列表 SELECT 必带 owner_display_name');
  assert.ok(listPool.calls[0].sql.includes('LEFT JOIN users owner ON owner.id = a.owner_user_id'), '列表腿必带 owner join');

  // 详情腿（fetchApplicationRow）。
  const detailPool = makePool(fetchRowHandler(appRow()));
  await GET(detailPool, makeFs({ dirs: [APP_DIR] }), OWNER);
  const detailSql = sqlCalls(detailPool, 'AS owner_supervisor_id').at(-1).sql;
  assert.ok(detailSql.includes('owner.login AS owner_login'), '详情 SELECT 必带 owner_login');
  assert.ok(detailSql.includes('owner.display_name AS owner_display_name'), '详情 SELECT 必带 owner_display_name');
  assert.ok(detailSql.includes('LEFT JOIN users owner ON owner.id = a.owner_user_id'), '详情腿必带 owner join');

  // FDE 列表腿：APP_COLUMNS 引用了 owner 别名，此腿必须同带 join（否则整条 SQL 引用不存在的别名）。
  const fdePool = makePool({
    'FROM users WHERE fde_name = $1': [{ id: OWNER, fde_name: 'alice', status: 'active' }],
  });
  await listApplicationsForFde({ pool: fdePool, fdeName: 'alice', actorId: OTHER });
  const fdeSql = fdePool.calls.find((c) => c.sql.includes('FROM applications a')).sql;
  assert.ok(fdeSql.includes('LEFT JOIN users owner ON owner.id = a.owner_user_id'),
    'FDE 列表腿必带 owner join（dashboard.js CARD_COLUMNS 同口径）');
});

test('S1：列表/详情行带 owner_login 与 owner_display_name；join 不到用户 ⇒ 键在且为 null（前端 `??` 退化依赖键存在）', async () => {
  const pool = makePool({ 'FROM applications a': [appRow()] });
  const [row] = (await listApplicationsForActor(pool, { actorId: OWNER })).items;
  assert.equal(row.owner_login, 'alice');
  assert.equal(row.owner_display_name, '爱丽丝');

  const dto = await GET(makePool(fetchRowHandler(appRow())), makeFs({ dirs: [APP_DIR] }), OWNER);
  assert.equal(dto.owner_login, 'alice');
  assert.equal(dto.owner_display_name, '爱丽丝');

  // LEFT JOIN 空腿（用户行不在 / 列 NULL）：两键必须在且为 null——照 dashboard cardDto 的 `?? null` 口径，
  // 不编值也不删键（前端 ownerName 读 `owner_display_name ?? owner_login`，键缺席同样退 null，但契约键集不能缩）。
  const bare = { ...appRow() };
  delete bare.owner_login;
  delete bare.owner_display_name;
  const [noUser] = (await listApplicationsForActor(makePool({ 'FROM applications a': [bare] }), { actorId: OWNER })).items;
  assert.ok('owner_login' in noUser && 'owner_display_name' in noUser, 'join 不到时两键仍在');
  assert.equal(noUser.owner_login, null);
  assert.equal(noUser.owner_display_name, null);
});

// ── PR #1407 评审 B1：主管页签成员判据改由服务端下发（不再由「非本人 playground」反推）──────

test('B1：列表 DTO 下发 owner_supervisor_id（主管页签成员判据的单一真源，与 resolver 同源）', async () => {
  // 列表 SQL 必带该列（前端 `subordinateOwnerIds` 的数据源；与 resolver 同源：users.supervisor_id 等值）。
  // 只加读侧字段，可见性 WHERE 不动（B1 修法的红线）。
  const listPool = makePool({});
  await listApplicationsForActor(listPool, { actorId: SUP });
  const sql = listPool.calls[0].sql;
  assert.ok(sql.includes('owner.supervisor_id AS owner_supervisor_id'), '列表 SELECT 必带 owner_supervisor_id');
  assert.ok(sql.includes('LEFT JOIN users owner ON owner.id = a.owner_user_id'), '列表腿必带 owner join');

  // 值透传（appRow 默认 owner_supervisor_id = SUP）。
  const [row] = (await listApplicationsForActor(makePool({ 'FROM applications a': [appRow()] }), { actorId: SUP })).items;
  assert.equal(row.owner_supervisor_id, SUP);

  // join 不到用户 ⇒ 键在且为 null（不删键：前端 `=== me` 判据与 `?? null` 口径都依赖键存在）。
  const bare = { ...appRow() };
  delete bare.owner_supervisor_id;
  const [noUser] = (await listApplicationsForActor(makePool({ 'FROM applications a': [bare] }), { actorId: SUP })).items;
  assert.ok('owner_supervisor_id' in noUser, 'join 不到时键仍在');
  assert.equal(noUser.owner_supervisor_id, null);
});

// ── admin 列表（§13 切片 3：按 FDE 看注册表，含 archived + 读反记账）─────────

test('admin 按 FDE 列表：解析工位、全量（含 archived）返回、读反记账 admin.fde_applications_listed', async () => {
  const pool = makePool({
    'FROM users WHERE fde_name = $1': [{ id: OWNER, fde_name: 'alice', status: 'disabled' }],
    'WHERE a.owner_user_id = $1': { rows: [appRow({ status: 'archived' }), appRow()], rowCount: 2 },
  });
  const res = await listApplicationsForFde({ pool, fdeName: 'alice', actorId: OTHER });
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].status, 'archived');
  assert.deepEqual(pool.calls[1].params, [OWNER]);
  const audit = sqlCalls(pool, 'INSERT INTO audit_log').at(-1);
  assert.ok(audit, '读反记账必须落');
  assert.deepEqual(audit.params.slice(0, 3), [OTHER, 'admin.fde_applications_listed', 'alice']);
  assert.deepEqual(JSON.parse(audit.params[3]), { fde_name: 'alice', item_count: 2 });
});

test('admin 按 FDE 列表：FDE 不存在 ⇒ 404 not_found；反记账失败只告警不阻断（吞错腿）', async () => {
  const missing = makePool({ 'FROM users WHERE fde_name = $1': [] });
  await rejectWith(listApplicationsForFde({ pool: missing, fdeName: 'ghost', actorId: OTHER }),
    { code: 'not_found', httpStatus: 404 });

  const warns = [];
  const pool = makePool({
    'FROM users WHERE fde_name = $1': [{ id: OWNER, fde_name: 'alice', status: 'active' }],
    'WHERE a.owner_user_id = $1': { rows: [appRow()], rowCount: 1 },
    'INSERT INTO audit_log': () => { throw new Error('audit down'); },
  });
  const res = await listApplicationsForFde({ pool, fdeName: 'alice', actorId: OTHER, log: { warn: (m) => warns.push(m) } });
  assert.equal(res.items.length, 1);
  assert.equal(warns.length, 1);
  assert.match(warns[0], /admin\.fde_applications_listed/);
});

// ── 详情（§4.1 入口矩阵 + 有行无目录）────────────────────────────────────────

const GET = (pool, fsImpl, actorId, applicationId = APP_ID) => (
  getApplication({ pool, fsImpl, userSpaceRoot: ROOT, actorId, applicationId })
);

test('详情：owner 可见自己的 playground（含 archived——恢复入口要先看得见）', async () => {
  for (const status of ['active', 'archived', 'initializing']) {
    const pool = makePool(fetchRowHandler(appRow({ status })));
    const dto = await GET(pool, makeFs({ dirs: [APP_DIR] }), OWNER);
    assert.equal(dto.id, APP_ID);
    assert.equal(dto.cwd, `~/projects/${APP_ID}`);
    assert.equal(dto.kind, 'playground');
  }
});

test('详情：直属主管可见下级的 playground；隔级/无上级/第三方 ⇒ 404（PR #1382 评审：与 archived 同口径，不用 403 泄露存在性）', async () => {
  const pool = makePool(fetchRowHandler(appRow()));
  const dto = await GET(pool, makeFs({ dirs: [APP_DIR] }), SUP);
  assert.equal(dto.id, APP_ID);

  const notSup = makePool(fetchRowHandler(appRow({ owner_supervisor_id: '99999999-9999-9999-9999-999999999999' })));
  await rejectWith(GET(notSup, makeFs({ dirs: [APP_DIR] }), SUP), { code: 'not_found', httpStatus: 404 });

  // 无上级（NULL）：主管支路关闭，非 owner 的第三方看不到 playground——按「查无此行」回 404。
  const noSup = makePool(fetchRowHandler(appRow({ owner_supervisor_id: null })));
  await rejectWith(GET(noSup, makeFs({ dirs: [APP_DIR] }), OTHER), { code: 'not_found', httpStatus: 404 });
});

test('详情：公开只读只给非 archived 的 idea|project；playground 不公开；archived 公开件按不存在', async () => {
  const idea = makePool(fetchRowHandler(appRow({ kind: 'idea' })));
  const dto = await GET(idea, makeFs({ dirs: [APP_DIR] }), OTHER);
  assert.equal(dto.kind, 'idea');

  const proj = makePool(fetchRowHandler(appRow({
    kind: 'project', repo_host: 'git.example.test', repo_org: 'acme', repo_name: 'widget', repo_branch: 'dev', repo_verified_at: T1,
  })));
  const pdto = await GET(proj, makeFs({ dirs: [APP_DIR] }), OTHER);
  assert.deepEqual(
    { repo_host: pdto.repo_host, repo_org: pdto.repo_org, repo_name: pdto.repo_name, repo_branch: pdto.repo_branch },
    { repo_host: 'git.example.test', repo_org: 'acme', repo_name: 'widget', repo_branch: 'dev' },
  );
  assert.equal(pdto.repo_verified_at, T1);

  // 他人的 playground：与 archived 同口径回 404（403 会把「这一行存在」泄露给本来看不见它的人）。
  const pg = makePool(fetchRowHandler(appRow({ kind: 'playground' })));
  await rejectWith(GET(pg, makeFs({ dirs: [APP_DIR] }), OTHER), { code: 'not_found', httpStatus: 404 });

  const archivedPublic = makePool(fetchRowHandler(appRow({ kind: 'idea', status: 'archived' })));
  await rejectWith(GET(archivedPublic, makeFs({ dirs: [APP_DIR] }), OTHER), { code: 'not_found', httpStatus: 404 });

  // 主管也看不见下级的 archived（§3.1：archived 从主管页签消失）。
  const archivedPg = makePool(fetchRowHandler(appRow({ status: 'archived' })));
  await rejectWith(GET(archivedPg, makeFs({ dirs: [APP_DIR] }), SUP), { code: 'not_found', httpStatus: 404 });
});

test('详情：查无此行 ⇒ 404 not_found（有目录无行不上货架的反向确认由注册表查询天然成立）', async () => {
  const pool = makePool(fetchRowHandler(null));
  await rejectWith(GET(pool, makeFs({ dirs: [APP_DIR] }), OWNER), { code: 'not_found', httpStatus: 404 });
});

test('详情：有行无目录 ⇒ 409 directory_missing（响亮报错，不可进入；symlink 同判）', async () => {
  const pool = makePool(fetchRowHandler(appRow()));
  const err = await rejectWith(GET(pool, makeFs({ dirs: [] }), OWNER), { code: 'directory_missing', httpStatus: 409 });
  assert.deepEqual(err.details, { application_id: APP_ID });
  // lstat 打的是派生目录（路径单一真值：userSpaceDir + projects + 短 ID）。
  const fsImpl = makeFs({ dirs: [] });
  await rejectWith(GET(makePool(fetchRowHandler(appRow())), fsImpl, OWNER), { code: 'directory_missing', httpStatus: 409 });
  assert.deepEqual(fsImpl.ops, [['lstat', APP_DIR]]);

  // symlink：lstat 命中但 isDirectory()=false ⇒ 同判不可进入。
  const symlinkFs = {
    lstatSync: () => ({ isDirectory: () => false }),
    ops: [],
  };
  await rejectWith(GET(makePool(fetchRowHandler(appRow())), symlinkFs, OWNER), { code: 'directory_missing', httpStatus: 409 });

  // 公开只读腿同闸（§2.1 不区分角色：不可进入就是不可进入）。
  await rejectWith(GET(makePool(fetchRowHandler(appRow({ kind: 'idea' }))), makeFs({ dirs: [] }), OTHER),
    { code: 'directory_missing', httpStatus: 409 });
});

test('路径派生（字面）：cwd=~/projects/<id>，目录=<root>/<fde>/projects/<id>', () => {
  assert.equal(applicationCwd(APP_ID), `~/projects/${APP_ID}`);
  assert.equal(applicationDir({ userSpaceRoot: ROOT, fdeName: 'alice', applicationId: APP_ID }), APP_DIR);
  // `..` 段名被单一真值闸拒（400），root 缺失响亮 500——都不静默拼出一个错路径。
  assert.throws(() => applicationDir({ userSpaceRoot: ROOT, fdeName: '..', applicationId: APP_ID }), (err) => (
    err.code === 'validation_failed' && err.httpStatus === 400
  ));
  assert.throws(() => applicationDir({ userSpaceRoot: '', fdeName: 'alice', applicationId: APP_ID }), (err) => (
    err.code === 'internal' && err.httpStatus === 500
  ));
});

// ── 创建 ─────────────────────────────────────────────────────────────────────

const okCreateHandlers = () => ({ 'INSERT INTO applications': { rows: [], rowCount: 1 } });

test('创建：注册行 + 目录两步；playground/initializing/owner 三值写死；无 git 写（fs 只有 mkdir/chmod/chown）', async () => {
  const pool = makePool(okCreateHandlers());
  const fsImpl = makeFs();
  const res = await createApplication({
    pool, fsImpl, userSpaceRoot: ROOT, actorId: OWNER, fdeName: 'alice', uid: 1000, gid: 1000,
    body: { display_name: '  新应用  ', icon: '🚀', summary: '简介' },
    now: () => NOW,
  });
  assert.match(res.id, APPLICATION_ID_RE);
  assert.equal(res.kind, 'playground');
  assert.equal(res.status, 'initializing');
  assert.equal(res.owner_user_id, OWNER);
  assert.equal(res.display_name, '新应用');
  assert.equal(res.icon, '🚀');
  assert.equal(res.summary, '简介');
  assert.equal(res.cwd, `~/projects/${res.id}`);
  assert.deepEqual({ repo_host: res.repo_host, repo_org: res.repo_org, repo_name: res.repo_name, repo_branch: res.repo_branch },
    { repo_host: null, repo_org: null, repo_name: null, repo_branch: null });

  // 目录：先建目录后落行；mode 0750；属主 uid+gid 都给（`-1` 留 root 组的坑见 fsutil 长注）。
  assert.deepEqual(fsImpl.ops.map((o) => o[0]), ['mkdir', 'chmod', 'chown']);
  assert.equal(fsImpl.ops[0][1], `${ROOT}/alice/projects/${res.id}`);
  assert.deepEqual(fsImpl.ops[0][2], { recursive: true, mode: 0o750 });
  assert.deepEqual(fsImpl.ops[2], ['chown', fsImpl.ops[0][1], 1000, 1000]);

  // 事务顺序：BEGIN → 落行 → 记账 → COMMIT（审计失败即回滚的前提）。
  const order = pool.calls.map((c) => c.sql.split(' ').slice(0, 2).join(' '));
  assert.deepEqual(order, ['BEGIN', 'INSERT INTO', 'INSERT INTO', 'COMMIT']);
  const insert = sqlCalls(pool, 'INSERT INTO applications')[0];
  assert.deepEqual(insert.params, [res.id, '新应用', '🚀', OWNER, 'playground', 'initializing', '简介', NOW, NOW]);

  // 审计同事务：动作 + target + details 字面。
  const audit = sqlCalls(pool, 'INSERT INTO audit_log')[0];
  assert.deepEqual(audit.params.slice(0, 3), [OWNER, 'user.application_created', res.id]);
  assert.deepEqual(JSON.parse(audit.params[3]), { kind: 'playground', display_name: '新应用', status: 'initializing' });
});

test('创建：无数量上限（连开三个都成，无计数查询）', async () => {
  const pool = makePool(okCreateHandlers());
  const seen = new Set();
  for (let i = 0; i < 3; i += 1) {
    const res = await createApplication({
      pool, fsImpl: makeFs(), userSpaceRoot: ROOT, actorId: OWNER, fdeName: 'alice',
      body: { display_name: `应用 ${i}` }, now: () => NOW,
    });
    seen.add(res.id);
  }
  assert.equal(seen.size, 3);
  assert.equal(sqlCalls(pool, 'count(').length, 0);
});

test('创建：display_name 必填/超限 400；kind 传 playground 以外 400；icon/summary 形态闸；无工位 400', async () => {
  const mk = () => makePool(okCreateHandlers());
  const base = { fsImpl: makeFs(), userSpaceRoot: ROOT, actorId: OWNER, fdeName: 'alice' };
  await rejectWith(createApplication({ pool: mk(), ...base, body: {} }),
    { code: 'validation_failed', httpStatus: 400 });
  await rejectWith(createApplication({ pool: mk(), ...base, body: { display_name: '   ' } }),
    { code: 'validation_failed', httpStatus: 400 });
  await rejectWith(createApplication({ pool: mk(), ...base, body: { display_name: 'x'.repeat(201) } }),
    { code: 'validation_failed', httpStatus: 400 });
  const kindErr = await rejectWith(createApplication({ pool: mk(), ...base, body: { display_name: 'a', kind: 'project' } }),
    { code: 'validation_failed', httpStatus: 400 });
  assert.deepEqual(kindErr.details, { field: 'kind' });
  await rejectWith(createApplication({ pool: mk(), ...base, body: { display_name: 'a', icon: 42 } }),
    { code: 'validation_failed', httpStatus: 400 });
  await rejectWith(createApplication({ pool: mk(), ...base, body: { display_name: 'a', summary: 'x'.repeat(2001) } }),
    { code: 'validation_failed', httpStatus: 400 });
  const seat = await rejectWith(createApplication({ pool: mk(), ...base, fdeName: null, body: { display_name: 'a' } }),
    { code: 'fde_name_required', httpStatus: 400 });
  assert.deepEqual(seat.details, { field: 'fde_name' });
  // 校验失败必须先于建目录：一次 fs 动作都不许发生。
  const fsImpl = makeFs();
  await rejectWith(createApplication({ pool: mk(), ...base, fsImpl, body: {} }), { code: 'validation_failed', httpStatus: 400 });
  assert.deepEqual(fsImpl.ops, []);
});

test('创建：DB 失败 ⇒ 响亮上抛 + 回滚（不留半截账）+ 顺手清掉刚建目录（不留 §12 遗留目录）；rm 失败只告警不掩盖原错', async () => {
  const pool = makePool({
    'INSERT INTO applications': () => { throw new Error('db down'); },
  });
  const fsImpl = makeFs();
  const warns = [];
  let caught = null;
  await createApplication({
    pool, fsImpl, userSpaceRoot: ROOT, actorId: OWNER, fdeName: 'alice',
    body: { display_name: 'a' }, now: () => NOW, log: { warn: (m) => warns.push(m) },
  }).catch((err) => { caught = err; });
  assert.equal(caught?.message, 'db down', '内部错误原样上抛（不包成 ApplicationError，不静默）');
  const order = pool.calls.map((c) => c.sql);
  assert.equal(order[0], 'BEGIN');
  assert.ok(order.some((s) => s.includes('INSERT INTO applications')));
  assert.ok(order.some((s) => s.includes('ROLLBACK')));
  assert.ok(!order.some((s) => s.startsWith('COMMIT')));
  // 孤儿目录就地清掉：重试换新 ID、旧目录不会被复用，留着只会被 §12 迁移收编；rm 失败只告警。
  assert.deepEqual(fsImpl.ops.map((o) => o[0]), ['mkdir', 'chmod', 'rm']);
  assert.deepEqual(fsImpl.ops[2], ['rm', fsImpl.ops[0][1], { recursive: true, force: true }]);
  assert.deepEqual(warns, [], 'rm 成功时不告警');

  // rm 自己失败：只告警，原错（db down）仍原样上抛——残留即「有目录无行」，可事后清理。
  const leakyFs = makeFs();
  leakyFs.rmSync = () => { throw new Error('rm denied'); };
  const leakyWarns = [];
  let caught2 = null;
  await createApplication({
    pool: makePool({ 'INSERT INTO applications': () => { throw new Error('db down'); } }),
    fsImpl: leakyFs, userSpaceRoot: ROOT, actorId: OWNER, fdeName: 'alice',
    body: { display_name: 'a' }, now: () => NOW, log: { warn: (m) => leakyWarns.push(m) },
  }).catch((err) => { caught2 = err; });
  assert.equal(caught2?.message, 'db down', '清理失败不掩盖原错');
  assert.equal(leakyWarns.length, 1);
  assert.match(leakyWarns[0], /清理目录失败/);
});

// ── PATCH ────────────────────────────────────────────────────────────────────

test('PATCH：非 owner ⇒ 403（只有属主能改，§4.1）', async () => {
  const pool = makePool(fetchRowHandler(appRow()));
  await rejectWith(updateApplication({ pool, actorId: OTHER, applicationId: APP_ID, body: { display_name: '改名' } }),
    { code: 'forbidden', httpStatus: 403 });
  assert.equal(sqlCalls(pool, 'UPDATE applications').length, 0);
});

test('PATCH：archived 拒改（409 application_archived，先恢复再改）', async () => {
  const pool = makePool(fetchRowHandler(appRow({ status: 'archived' })));
  await rejectWith(updateApplication({ pool, actorId: OWNER, applicationId: APP_ID, body: { display_name: '改名' } }),
    { code: 'application_archived', httpStatus: 409 });
});

test('PATCH：白名单三字段；未知字段 400；空 body 400；差分入审计（changes 唯一口径）', async () => {
  const pool = makePool(fetchRowHandler(appRow()));
  const res = await updateApplication({
    pool, actorId: OWNER, applicationId: APP_ID,
    body: { display_name: '新名字', icon: null },
    now: () => NOW,
  });
  assert.equal(res.display_name, '新名字');
  assert.equal(res.icon, null);
  const update = sqlCalls(pool, 'UPDATE applications SET')[0];
  assert.deepEqual(update.params, ['新名字', null, NOW, APP_ID]);
  const audit = sqlCalls(pool, 'INSERT INTO audit_log')[0];
  assert.deepEqual(audit.params.slice(0, 3), [OWNER, 'user.application_updated', APP_ID]);
  assert.deepEqual(JSON.parse(audit.params[3]), {
    changes: { display_name: { from: '我的试验田', to: '新名字' }, icon: { from: '🧪', to: null } },
  });

  const bad = makePool(fetchRowHandler(appRow()));
  const err = await rejectWith(updateApplication({ pool: bad, actorId: OWNER, applicationId: APP_ID, body: { kind: 'idea' } }),
    { code: 'validation_failed', httpStatus: 400 });
  assert.deepEqual(err.details.field, 'kind');
  await rejectWith(updateApplication({ pool: makePool(fetchRowHandler(appRow())), actorId: OWNER, applicationId: APP_ID, body: {} }),
    { code: 'validation_failed', httpStatus: 400 });
});

test('PATCH：值没变就不写库不记账（假账红线）', async () => {
  const pool = makePool(fetchRowHandler(appRow()));
  const res = await updateApplication({ pool, actorId: OWNER, applicationId: APP_ID, body: { display_name: '我的试验田' } });
  assert.equal(res.display_name, '我的试验田');
  assert.equal(sqlCalls(pool, 'UPDATE applications').length, 0);
  assert.equal(sqlCalls(pool, 'INSERT INTO audit_log').length, 0);
});

// ── 归档 / 恢复 ──────────────────────────────────────────────────────────────

const ARCHIVE_HANDLERS = {
  ...fetchRowHandler(appRow({ status: 'active' })),
  'JOIN run_queue q ON q.run_id = r.id': {
    rows: [
      { id: 'r-queued', session_id: 's1', attempts: 1, run_status: 'queued', queue_status: 'pending', claimed_at: null },
      { id: 'r-running', session_id: 's1', attempts: 2, run_status: 'running', queue_status: 'claimed', claimed_at: T0 },
    ],
    rowCount: 2,
  },
  "r.executor = 'portal'": { rows: [{ id: 'r-portal' }], rowCount: 1 },
};

test('归档：置 archived + 同事务取消该应用活跃 run（reaper A2 形状）+ 审计 from_status/runs_cancelled', async () => {
  const pool = makePool(ARCHIVE_HANDLERS);
  const res = await archiveApplication({ pool, actorId: OWNER, applicationId: APP_ID, now: () => NOW, log: { info() {} } });
  assert.equal(res.status, 'archived');
  assert.equal(res.archived_at, NOW);
  assert.equal(res.archived_by, OWNER);
  assert.equal(res.runs_cancelled, 3);

  const upd = sqlCalls(pool, "UPDATE applications SET status = 'archived'")[0];
  assert.deepEqual(upd.params, [APP_ID, NOW, OWNER]);

  // 每条活跃 run：queue → cancelled（清 claim 字段）+ runs → finished + aborted。
  assert.equal(sqlCalls(pool, "UPDATE run_queue SET status='cancelled'").length, 2);
  assert.equal(sqlCalls(pool, `SET status='finished', termination='{"reason":"aborted"}'::jsonb`).length, 2);
  // 「从未被领走」的 queued 才打未执行标记（running 那条不许标——#346 口径）。
  const msgMarks = sqlCalls(pool, 'UPDATE messages SET cancelled_at');
  assert.equal(msgMarks.length, 1);
  assert.deepEqual(msgMarks[0].params, ['r-queued']);
  // portal 执行体的 run（无 queue 行）单独收敛。
  assert.equal(sqlCalls(pool, "SET status = 'finished'").length, 1);
  // BLOCKER-2 同族漏点（PR #1403）：**每条**被终态化的 run 都要试回写 release（自守卫 SQL 按
  // `precheck_run_id` 命中；假库里没那条 UPDATE 的处理器 ⇒ 0 行空操作，但**发没发**是可判的事实）。
  assert.equal(sqlCalls(pool, 'WHERE precheck_run_id = $1').length, 3,
    '归档/硬删腿必须对每条被终态化的 run 试回写 release（漏接 ⇒ release 永久停在 pending_precheck）');

  const audit = sqlCalls(pool, 'INSERT INTO audit_log')[0];
  assert.deepEqual(audit.params.slice(0, 3), [OWNER, 'user.application_archived', APP_ID]);
  assert.deepEqual(JSON.parse(audit.params[3]), { from_status: 'active', runs_cancelled: 3 });
});

test('归档：作用域只到该应用绑定的会话（subject 绑定 + 迁移前 cwd 兜底，字面谓词）', async () => {
  const pool = makePool(ARCHIVE_HANDLERS);
  await archiveApplication({ pool, actorId: OWNER, applicationId: APP_ID, now: () => NOW, log: { info() {} } });
  const runSel = sqlCalls(pool, 'JOIN run_queue q ON q.run_id = r.id')[0].sql;
  assert.ok(runSel.includes(`(s.subject_type = 'application' AND s.subject_id = $1)`));
  assert.ok(runSel.includes('(s.subject_type IS NULL AND s.cwd = $2)'));
  assert.deepEqual(sqlCalls(pool, 'JOIN run_queue q ON q.run_id = r.id')[0].params, [APP_ID, `~/projects/${APP_ID}`]);
});

test('归档：行与文件保留（不碰 fs）；非 owner ⇒ 403；重复归档 ⇒ 409 already_archived', async () => {
  const pool = makePool(ARCHIVE_HANDLERS);
  await archiveApplication({ pool, actorId: OWNER, applicationId: APP_ID, now: () => NOW, log: { info() {} } });
  // 行保留：全程零 DELETE；文件保留：归档路径根本不接 fs（函数签名里没有 fsImpl，无从碰盘）。
  assert.equal(sqlCalls(pool, 'DELETE FROM').length, 0);

  await rejectWith(archiveApplication({ pool: makePool(ARCHIVE_HANDLERS), actorId: OTHER, applicationId: APP_ID, now: () => NOW }),
    { code: 'forbidden', httpStatus: 403 });

  const dup = makePool({ ...fetchRowHandler(appRow({ status: 'archived' })) });
  await rejectWith(archiveApplication({ pool: dup, actorId: OWNER, applicationId: APP_ID, now: () => NOW }),
    { code: 'already_archived', httpStatus: 409 });
  assert.equal(dup.calls.length, 1, '重复归档只读不写');
});

test('恢复：archived → initializing（PR #1382 评审：§3.1 的 active 只在 runner 确认 git 后成立，确认路径幂等推回）；archived_at/by 清空 + 审计 to_status；非 archived ⇒ 409 not_archived；非 owner ⇒ 403', async () => {
  const pool = makePool(fetchRowHandler(appRow({
    status: 'archived', archived_at: T1, archived_by: OWNER,
  })));
  const res = await restoreApplication({ pool, actorId: OWNER, applicationId: APP_ID, now: () => NOW });
  assert.equal(res.status, 'initializing');
  assert.equal(res.archived_at, null);
  assert.equal(res.archived_by, null);
  const upd = sqlCalls(pool, "UPDATE applications SET status = 'initializing'")[0];
  assert.deepEqual(upd.params, [APP_ID, NOW]);
  const audit = sqlCalls(pool, 'INSERT INTO audit_log')[0];
  assert.deepEqual(audit.params.slice(0, 3), [OWNER, 'user.application_restored', APP_ID]);
  assert.deepEqual(JSON.parse(audit.params[3]), { to_status: 'initializing' });

  await rejectWith(restoreApplication({ pool: makePool(fetchRowHandler(appRow({ status: 'active' }))), actorId: OWNER, applicationId: APP_ID, now: () => NOW }),
    { code: 'not_archived', httpStatus: 409 });
  await rejectWith(restoreApplication({ pool: makePool(fetchRowHandler(appRow({ status: 'archived' }))), actorId: OTHER, applicationId: APP_ID, now: () => NOW }),
    { code: 'forbidden', httpStatus: 403 });
});

// ── 硬删（admin）─────────────────────────────────────────────────────────────

test('硬删：非 admin ⇒ 403 insufficient_role（模块内闸，权限不只长在外层）', async () => {
  const pool = makePool(fetchRowHandler(appRow()));
  await rejectWith(hardDeleteApplication({ pool, fsImpl: makeFs({ dirs: [APP_DIR] }), userSpaceRoot: ROOT, actorId: OWNER, actorIsAdmin: false, applicationId: APP_ID }),
    { code: 'insufficient_role', httpStatus: 403 });
  assert.equal(pool.calls.length, 0);
});

test('硬删：先提交删行后删目录（rm 必须在 COMMIT 后）；子表按 FK 反向清干净；会话保留计数；审计记提交时点目录事实', async () => {
  const pool = makePool({
    ...fetchRowHandler(appRow({ kind: 'project' })),
    'FROM chat_sessions s WHERE': { rows: [{ n: 2 }], rowCount: 1 },
  });
  const fsImpl = makeFs({ dirs: [APP_DIR] });
  // 钉住新顺序：rm 发生时刻的 pool 调用历史必须已含 COMMIT（审计失败回滚不许碰目录）。
  let callsAtRm = -1;
  const origRm = fsImpl.rmSync;
  fsImpl.rmSync = (p, opts) => { callsAtRm = pool.calls.length; return origRm(p, opts); };
  const res = await hardDeleteApplication({
    pool, fsImpl, userSpaceRoot: ROOT, actorId: 'u-admin', actorIsAdmin: true, applicationId: APP_ID, log: { info() {} },
  });
  assert.deepEqual(res, {
    id: APP_ID, deleted: true, directory: 'removed', sessions_retained: 2,
    purged: { doc_revisions: 1, docs: 1, transitions: 1, releases: 1, issues: 1, port_claims: 1 },
  });
  // fs：lstat 判在否 →（提交后）rm（recursive+force）。
  assert.deepEqual(fsImpl.ops, [
    ['lstat', APP_DIR],
    ['rm', APP_DIR, { recursive: true, force: true }],
  ]);
  const commitIdx = pool.calls.findIndex((c) => c.sql === 'COMMIT');
  assert.ok(commitIdx >= 0 && callsAtRm > commitIdx, 'rm 必须发生在 COMMIT 之后（不可逆文件删除不得先于可回滚步骤）');
  // 删除顺序即 FK 约束的解：revisions（靶是 docs）→ docs → 其余子表 → 主行。
  const deletes = pool.calls.filter((c) => c.sql.startsWith('DELETE FROM')).map((c) => c.sql.split(' ')[2]);
  assert.deepEqual(deletes, [
    'application_doc_revisions', 'application_docs', 'application_transitions',
    'application_releases', 'application_issues', 'application_port_claims', 'applications',
  ]);
  const audit = sqlCalls(pool, 'INSERT INTO audit_log')[0];
  assert.deepEqual(audit.params.slice(0, 3), ['u-admin', 'admin.application_hard_deleted', APP_ID]);
  // 审计的 directory 记**提交时点**事实（rm 在提交后，事务内无法预知结果）：present = 待提交后清理。
  assert.deepEqual(JSON.parse(audit.params[3]), {
    kind: 'project', owner_user_id: OWNER, fde_name: 'alice', directory: 'present', sessions: 2,
    purged: { doc_revisions: 1, docs: 1, transitions: 1, releases: 1, issues: 1, port_claims: 1 },
  });
});

test('硬删：审计失败 ⇒ 整体回滚且目录未动（新顺序的立足点：完全可重试，不会留下不可逆的文件删除）', async () => {
  const pool = makePool({
    ...fetchRowHandler(appRow()),
    'INSERT INTO audit_log': () => { throw new Error('audit down'); },
  });
  const fsImpl = makeFs({ dirs: [APP_DIR] });
  let caught = null;
  await hardDeleteApplication({
    pool, fsImpl, userSpaceRoot: ROOT, actorId: 'u-admin', actorIsAdmin: true, applicationId: APP_ID, log: { info() {} },
  }).catch((err) => { caught = err; });
  assert.equal(caught?.message, 'audit down', '审计失败原样上抛');
  assert.ok(pool.calls.some((c) => c.sql === 'ROLLBACK'));
  assert.ok(!pool.calls.some((c) => c.sql === 'COMMIT'), '未提交');
  // 关键差异（旧顺序的反例）：目录一次 rm 都不许发生——只有 lstat 判在。
  assert.deepEqual(fsImpl.ops, [['lstat', APP_DIR]]);
});

test('硬删：提交后 rm 失败 ⇒ directory=orphaned + 告警，行已删仍算成功（残留 = §2.1「有目录无行」正常态）', async () => {
  const pool = makePool(fetchRowHandler(appRow()));
  const fsImpl = makeFs({ dirs: [APP_DIR] });
  fsImpl.rmSync = () => { throw new Error('rm denied'); };
  const warns = [];
  const res = await hardDeleteApplication({
    pool, fsImpl, userSpaceRoot: ROOT, actorId: 'u-admin', actorIsAdmin: true, applicationId: APP_ID,
    log: { info() {}, warn: (m) => warns.push(m) },
  });
  assert.equal(res.deleted, true);
  assert.equal(res.directory, 'orphaned');
  assert.equal(warns.length, 1);
  assert.match(warns[0], /目录清理失败/);
});

test('硬删：目录已不在 ⇒ directory=absent（不算失败）；属主无工位 ⇒ no_seat 且不碰 fs；查无 ⇒ 404', async () => {
  const absentFs = makeFs({ dirs: [] });
  const r1 = await hardDeleteApplication({
    pool: makePool(fetchRowHandler(appRow())), fsImpl: absentFs, userSpaceRoot: ROOT,
    actorId: 'u-admin', actorIsAdmin: true, applicationId: APP_ID, log: { info() {} },
  });
  assert.equal(r1.directory, 'absent');

  const seatlessFs = makeFs({ dirs: [APP_DIR] });
  const r2 = await hardDeleteApplication({
    pool: makePool(fetchRowHandler(appRow({ owner_fde_name: null }))), fsImpl: seatlessFs, userSpaceRoot: ROOT,
    actorId: 'u-admin', actorIsAdmin: true, applicationId: APP_ID, log: { info() {} },
  });
  assert.equal(r2.directory, 'no_seat');
  assert.deepEqual(seatlessFs.ops, []);

  await rejectWith(hardDeleteApplication({
    pool: makePool(fetchRowHandler(null)), fsImpl: makeFs(), userSpaceRoot: ROOT,
    actorId: 'u-admin', actorIsAdmin: true, applicationId: APP_ID,
  }), { code: 'not_found', httpStatus: 404 });
});

// ── HTTP 腿冒烟（真起 server，无 cookie）──────────────────────────────────────
// 判据不是业务（业务在上面的模块层钉），而是**路由确实接上了**：
// 本族全部入口（含 PATCH）未认证 ⇒ 401 `unauthorized`（requireSession 先于任何 pool 查询），
// 而不是落进末尾的 404 not_found 兜底（那才是「路由没接」的形状）。

test('HTTP 腿冒烟：/api/applications 族与 admin 列表路由已接线（未认证 ⇒ 401，不落 404 兜底；零 pool 查询）', async () => {
  const { createServer } = await import('../src/http.js');
  const { cookieSettings } = await import('../src/config.js');
  const os = await import('node:os');
  const fsp = await import('node:fs/promises');
  const staticDir = await fsp.mkdtemp(`${os.tmpdir()}/station-applications-smoke-`);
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
    userSpaceRoot: ROOT,
    staticDir,
  };
  const pool = makePool({});
  const server = createServer({ pool, config });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const probes = [
      ['GET', '/api/applications'],
      ['POST', '/api/applications'],
      ['GET', `/api/applications/${APP_ID}`],
      ['PATCH', `/api/applications/${APP_ID}`],
      ['POST', `/api/applications/${APP_ID}/archive`],
      ['POST', `/api/applications/${APP_ID}/restore`],
      ['DELETE', `/api/applications/${APP_ID}`],
      ['GET', '/api/admin/fdes/alice/applications'],
    ];
    for (const [method, path] of probes) {
      const res = await fetch(base + path, { method, headers: method === 'POST' || method === 'PATCH' ? { 'content-type': 'application/json' } : {} });
      assert.equal(res.status, 401, `${method} ${path} 应 401（路由已接），实得 ${res.status}`);
      const body = await res.json();
      assert.equal(body.error.code, 'unauthorized', `${method} ${path} 错误码应为 unauthorized，实得 ${body.error?.code}`);
    }
    // 未认证路径一次 DB 查询都不该发生（requireSession 先于 handler）。
    assert.equal(pool.calls.length, 0);
  } finally {
    await new Promise((res) => server.close(res));
    await fsp.rm(staticDir, { recursive: true, force: true });
  }
});
