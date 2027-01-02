// issue #1244 切片 6：主管只读 `projects_ro` 稳定挂载 + 宿主侧拷贝/撤销 + 只读 run 边界。
// 判据面（对齐 §5.2/§8.6/§13.1）：
//   · 稳定 ro 挂载：jail-mounts 字面 bind、宿主目录（provisioner 0755 平台属主，见 provisioner.test）、
//     fde-proxy 白名单放行（ro 收、rw/错位拒）、portal/runner 两份容器根常量字面相等闸；
//   · validateRunCwd：只读两段路径原样放行，根/单段/更深/穿越/任意绝对路径照旧拒；
//   · projects-ro.js：拷贝路径正确、原子发布（tmp+rename、无残留）、符号链接/穿越拒、
//     非直属不拷贝（判据即查询：直属等值、不递归）、源变化刷新、撤销 fail-closed 顺序与审计、
//     run 生命周期复验各态；
//   · 只读挂载不可写判据：runner 文件工具 jail 对 readOnlyRoots 的写拒/读放行两向。
// 测试隔离（AGENTS §4）：fs 用 mkdtemp 临时树；pool 为注入假池；不碰真环境、不起容器。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildJailBinds, jailHostDir, jailMountByKey, PROJECTS_RO_DEST } from '../shared/jail-mounts.js';
import { validateBindAllowlist, PLATFORM_RO_MOUNTS } from '../../deploy/fde-proxy/server.js';
import { validateRunCwd } from '../src/sessions.js';
import {
  publishApplicationCopy, removeApplicationCopy, syncAuthorizedCopies, revokeReadonlyAccess,
  revalidateReadonlyRunTicket, projectsRoHostRoot, projectsRoCopyPath, PROJECTS_RO_MOUNT_KEY,
  listAuthorizedCopies, authorizedReadonlySubject, ProjectsRoError,
} from '../src/projects-ro.js';
import { PROJECTS_RO_ROOT, parseProjectsRoRunCwd, createJail, JailError } from '../../runner/lib/file-tools.js';
import { PROJECTS_RO_ROOT as SUBJECT_RESOLVER_RO_ROOT } from '../src/subject-resolver.js';

const SU = '3f2a71c0-0000-4000-8000-000000000001'; // supervisor user id
const RU = '9be4d220-0000-4000-8000-000000000002'; // report (direct report) user id
const APP = 'app_abcdefghijklmnpq';

// ---------------------------------------------------------------------------
// ① 稳定挂载：真值表 / 白名单 / 常量对拍
// ---------------------------------------------------------------------------

test('#1244 jail-mounts：projects_ro 是稳定 ro 挂载（字面 bind + 宿主后缀 + 不许当 run cwd）', () => {
  const m = jailMountByKey('projects_ro');
  assert.ok(m, 'jail-mounts 必须有 projects_ro 条目');
  assert.equal(m.hostSuffix, 'projects_ro');
  assert.equal(m.containerFixed, '/run/erix/projects_ro');
  assert.equal(m.readOnly, true);
  assert.equal(m.runCwdAllowed, false, '宿主侧 projects_ro 不许当 run cwd（run cwd 走容器内字面形态）');
  const binds = buildJailBinds({ hostRoot: '/srv/erix/users/alice', homeUser: 'erix' });
  assert.ok(binds.includes('/srv/erix/users/alice/projects_ro:/run/erix/projects_ro:ro'),
    `bind 字面必须逐字出现：${JSON.stringify(binds)}`);
  assert.equal(jailHostDir('/srv/erix/users', 'alice', PROJECTS_RO_MOUNT_KEY), '/srv/erix/users/alice/projects_ro');
});

test('#1244 fde-proxy 白名单：projects_ro 只收 ro + 固定 dest，跨 FDE/rw/错位一律拒', () => {
  const A = { fdeName: 'alice', userSpaceRootHost: '/srv/erix/users', userSpaceRoot: '/srv/erix/users' };
  assert.equal(validateBindAllowlist('/srv/erix/users/alice/projects_ro', '/run/erix/projects_ro', 'ro', A), null);
  assert.match(validateBindAllowlist('/srv/erix/users/alice/projects_ro', '/run/erix/projects_ro', 'rw', A) ?? '', /projects_ro bind must be .*:ro/);
  assert.match(validateBindAllowlist('/srv/erix/users/alice/projects_ro', '/run/erix/projects_ro', undefined, A) ?? '', /projects_ro bind must be .*:ro/);
  assert.match(validateBindAllowlist('/srv/erix/users/alice/projects_ro', '/home/erix/ro', 'ro', A) ?? '', /destination must be \/run\/erix\/projects_ro/);
  assert.match(validateBindAllowlist('/srv/erix/users/bob/projects_ro', '/run/erix/projects_ro', 'ro', A) ?? '', /not under this FDE|not in allowlist/);
  // 派生自单一真值：dest 必在 PLATFORM_RO_MOUNTS（#960 病根从结构上消除）
  assert.ok(PLATFORM_RO_MOUNTS['/run/erix/projects_ro']);
  assert.equal(PLATFORM_RO_MOUNTS['/run/erix/projects_ro'].hostSuffix, 'projects_ro');
});

test('#1244 常量对拍：portal / runner / subject-resolver 的只读根字面相等，runner cwd 解析器与 validateRunCwd 只读支同口径', () => {
  assert.equal(PROJECTS_RO_ROOT, PROJECTS_RO_DEST, '两份手抄常量必须逐字相等（改一边不改另一边 = runner 静默回退）');
  // PR #1244/#1387 评审 S5：第三份手抄（subject-resolver 的 PROJECTS_RO_ROOT，纯模块纪律不许 import
  // jail-mounts，只能手抄）也纳入同一道字面相等闸——三处同口径从此三处同钉。
  assert.equal(SUBJECT_RESOLVER_RO_ROOT, PROJECTS_RO_DEST, 'subject-resolver 的手抄常量必须与 jail-mounts 单一真值逐字相等');
  // 且 validateRunCwd 的只读支正则不再内嵌第二份字面（由 PROJECTS_RO_DEST 派生）。
  const sessionsSrc = fs.readFileSync(new URL('../src/sessions.js', import.meta.url), 'utf8');
  // 剥掉行注释后，代码面不许出现第二份字面（注释里讲事实允许，代码里再抄一份 = 第四本账）。
  const sessionsCode = sessionsSrc.split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  assert.ok(!sessionsCode.includes('/run/erix/projects_ro'), 'sessions.js 代码面不许再出现第二份只读根字面（正则须由 PROJECTS_RO_DEST 派生）');
  assert.equal(parseProjectsRoRunCwd(`/run/erix/projects_ro/${RU}/${APP}`), `/run/erix/projects_ro/${RU}/${APP}`);
  for (const bad of [
    '/run/erix/projects_ro',
    `/run/erix/projects_ro/${RU}`,
    `/run/erix/projects_ro/${RU}/${APP}/sub`,
    `/run/erix/projects_ro/../projects_ro/${RU}/${APP}`,
    `/run/erix/projects_ro/${RU}/..`,
    `/run/erix/projects_ro/${RU}/.hidden`, // 段名首字符非字母数字 ⇒ 拒
    '/tmp/x/y',
  ]) assert.equal(parseProjectsRoRunCwd(bad), null, `必须拒：${bad}`);
});

// ---------------------------------------------------------------------------
// ② validateRunCwd 只读支
// ---------------------------------------------------------------------------

test('#1244 validateRunCwd：只读两段路径原样返回（不折叠 ~/projects）', () => {
  const cwd = `/run/erix/projects_ro/${RU}/${APP}`;
  assert.equal(validateRunCwd(cwd, { userSpaceRoot: '/srv/erix/users', fdeName: 'boss' }), cwd);
  // 不需要 userSpaceRoot/fdeName 也能判（容器内固定根，与 jail 归属无关）
  assert.equal(validateRunCwd(cwd, {}), cwd);
});

test('#1244 validateRunCwd：只读支的负例族 + 既有绝对路径口径不回退', () => {
  const ctx = { userSpaceRoot: '/srv/erix/users', fdeName: 'alice' };
  const rejects = [
    '/run/erix/projects_ro', // 根本身
    `/run/erix/projects_ro/${RU}`, // 单段
    `/run/erix/projects_ro/${RU}/${APP}/deep`, // 更深子目录
    `/run/erix/projects_ro/${RU}/../${APP}`, // 穿越（原始段含 ..）
    `/run/erix/projects_ro/${RU}/${APP} `, // 尾随空白（绝对形态不得 trim）
    `/run/erix/projects_rox/${RU}/${APP}`, // 伪前缀（落回 jail 支 ⇒ 越界拒）
  ];
  for (const bad of rejects) {
    assert.throws(() => validateRunCwd(bad, ctx), (err) => err?.code === 'validation_failed' && err?.details?.field === 'cwd', `必须拒：${bad}`);
  }
  // 任意绝对路径照旧拒（§8.5：arbitrary absolute paths remain rejected）
  assert.throws(() => validateRunCwd('/etc/passwd', ctx), (err) => err?.code === 'validation_failed');
  // jail 内 projects/<name> 的**折叠口径**一字不动（折叠成 `~/projects/<name>`、不留宿主绝对形态）；
  // §8.5（#270102-29）之后 <name> 必须是合法应用短 ID——旧钉子用的 `x` 现在先撞目录名闸，
  // 于是把它换成 app_ 形态真 ID：折叠口径这条钉子继续成立，只是夹具跟着新契约走。
  // ⚠ 这里不能复用上面的 `APP`：它是给只读支段名用的（safeSegment 口径，含 `i`/`l`），
  // 而 jail 支的目录名闸是 `APPLICATION_ID_RE`（31 安全字符，不含 i/l/o/u）⇒ 夹具另取一个合法短 ID。
  const APP_JAIL = 'app_2abcdefg3hjkmnpq';
  assert.equal(validateRunCwd(`${ctx.userSpaceRoot}/alice/projects/${APP_JAIL}`, ctx), `~/projects/${APP_JAIL}`);
  assert.throws(() => validateRunCwd(`${ctx.userSpaceRoot}/alice/projects/x`, ctx),
    (e) => e?.code === 'validation_failed' && e?.details?.field === 'cwd', '§8.5：旧任意目录名必须仍被拒');
});

// ---------------------------------------------------------------------------
// ③ projects-ro.js：拷贝 / 原子发布 / 符号链接与穿越 / 同步 / 撤销 / 复验
// ---------------------------------------------------------------------------

function mkWorld() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'station-projects-ro-'));
  const sup = path.join(root, 'boss');
  const rep = path.join(root, 'alice');
  fs.mkdirSync(path.join(sup, 'projects_ro'), { recursive: true });
  fs.mkdirSync(path.join(rep, 'projects', APP, 'src'), { recursive: true });
  fs.writeFileSync(path.join(rep, 'projects', APP, 'README.md'), 'v1');
  fs.writeFileSync(path.join(rep, 'projects', APP, 'src', 'a.ts'), 'a');
  return { root, sup, rep };
}
const cleanup = (root) => fs.rmSync(root, { recursive: true, force: true });

function fakePool({ direct = true, activeRuns = [] } = {}) {
  const calls = [];
  const rows = direct
    ? [{ application_id: APP, report_user_id: RU, owner_fde_name: 'alice', supervisor_fde_name: 'boss', kind: 'playground', updated_at: 'x' }]
    : [];
  const client = {
    async query(sql, params) {
      calls.push({ where: 'client', sql: String(sql).replace(/\s+/g, ' ').trim(), params });
      if (/FROM runs r/.test(sql)) {
        return { rows: activeRuns.map((id) => ({ id, session_id: `sess-${id}`, run_status: 'running', queue_status: 'claimed', claimed_at: 'ts', attempts: 1 })) };
      }
      if (/UPDATE chat_sessions SET last_seq/.test(sql)) return { rows: [{ last_seq: 42 }] }; // allocSeq（§7.3 统一分配器）
      return { rows: [] };
    },
    release() { calls.push({ where: 'client', sql: 'RELEASE' }); },
  };
  return {
    calls,
    async query(sql, params) {
      calls.push({ where: 'pool', sql: String(sql).replace(/\s+/g, ' ').trim(), params });
      if (/FROM applications a/.test(sql)) return { rows };
      return { rows: [] };
    },
    async connect() { return client; },
  };
}

test('#1244 拷贝路径正确 + 原子发布（同目录 tmp + rename，无残留）+ 递归内容', () => {
  const w = mkWorld();
  try {
    const r = publishApplicationCopy({
      userSpaceRoot: w.root, supervisorFdeName: 'boss', ownerFdeName: 'alice',
      reportUserId: RU, applicationId: APP,
    });
    assert.equal(r.dest, projectsRoCopyPath(w.root, 'boss', RU, APP));
    assert.equal(r.dest, path.join(w.sup, 'projects_ro', RU, APP));
    assert.equal(fs.readFileSync(path.join(r.dest, 'README.md'), 'utf8'), 'v1');
    assert.equal(fs.readFileSync(path.join(r.dest, 'src', 'a.ts'), 'utf8'), 'a');
    const leftovers = fs.readdirSync(path.join(w.sup, 'projects_ro', RU)).filter((n) => n.startsWith('.tmp-'));
    assert.deepEqual(leftovers, [], '发布后不许留 .tmp-* 残留');
    // 源目录只读语义：拷贝不是移动，源还在
    assert.ok(fs.existsSync(path.join(w.rep, 'projects', APP, 'README.md')));
    // 重发布（replace）：新内容原子替换
    fs.writeFileSync(path.join(w.rep, 'projects', APP, 'README.md'), 'v2');
    publishApplicationCopy({ userSpaceRoot: w.root, supervisorFdeName: 'boss', ownerFdeName: 'alice', reportUserId: RU, applicationId: APP });
    assert.equal(fs.readFileSync(path.join(r.dest, 'README.md'), 'utf8'), 'v2');
    assert.deepEqual(fs.readdirSync(path.join(w.sup, 'projects_ro', RU)).filter((n) => n.includes('.old-')), []);
  } finally { cleanup(w.root); }
});

test('#1244 realpath 校验：符号链接源拒、被换根的 projects_ro 根拒、非法段名（穿越）拒', () => {
  const w = mkWorld();
  try {
    // 源应用目录整体是指向别处的符号链接 ⇒ 拒（不许把别人的树拷进主管空间）
    fs.renameSync(path.join(w.rep, 'projects', APP), path.join(w.rep, 'elsewhere'));
    fs.symlinkSync(path.join(w.rep, 'elsewhere'), path.join(w.rep, 'projects', APP));
    assert.throws(
      () => publishApplicationCopy({ userSpaceRoot: w.root, supervisorFdeName: 'boss', ownerFdeName: 'alice', reportUserId: RU, applicationId: APP }),
      (err) => err instanceof ProjectsRoError && err.code === 'projects_ro_source_invalid',
    );
    fs.unlinkSync(path.join(w.rep, 'projects', APP));
    fs.renameSync(path.join(w.rep, 'elsewhere'), path.join(w.rep, 'projects', APP));
    // 主管 projects_ro 根被换成符号链接 ⇒ 拒（落点归属判据）
    fs.renameSync(path.join(w.sup, 'projects_ro'), path.join(w.sup, 'ro-real'));
    fs.symlinkSync(path.join(w.sup, 'ro-real'), path.join(w.sup, 'projects_ro'));
    assert.throws(
      () => publishApplicationCopy({ userSpaceRoot: w.root, supervisorFdeName: 'boss', ownerFdeName: 'alice', reportUserId: RU, applicationId: APP }),
      (err) => err.code === 'projects_ro_root_invalid',
    );
    // 段名级穿越/非法段一律拒（不触 fs）
    for (const bad of ['../evil', 'a/b', '.', '..']) {
      assert.throws(() => projectsRoCopyPath(w.root, 'boss', bad, APP), (e) => e.code === 'validation_failed', `report=${bad}`);
      assert.throws(() => projectsRoCopyPath(w.root, 'boss', RU, bad), (e) => e.code === 'validation_failed', `app=${bad}`);
    }
  } finally { cleanup(w.root); }
});

test('#1244 同步：非直属不拷贝（判据即查询，只认直属等值）、未注册不进集合、盘上孤儿移除、源变化刷新', async () => {
  const w = mkWorld();
  try {
    const pool = fakePool({ direct: true });
    const state = {};
    const r1 = await syncAuthorizedCopies({ pool, userSpaceRoot: w.root, supervisorUserId: SU, state });
    assert.equal(r1.published, 1, JSON.stringify(r1));
    assert.ok(r1.failed.length === 0);
    assert.ok(fs.existsSync(path.join(w.sup, 'projects_ro', RU, APP, 'README.md')));
    const q = pool.calls.find((c) => /FROM applications a/.test(c.sql));
    assert.match(q.sql, /o\.supervisor_id = \$1/);
    assert.doesNotMatch(q.sql, /WITH RECURSIVE/i);
    assert.match(q.sql, /a\.status <> 'archived'/);
    // PR #1396 评审 B1 + 复审建议 2：授权集合判据必须含两侧 users.status——停用即撤销（报告人或
    // 主管任一进 disabled，拷贝面都不再授权）；「活状态」与全仓同口径 IN ('active','awaiting_credential')
    //（issue #183/#185：awaiting_credential 只待补 Git 凭据，不是撤销态）。删谓词/改回 = 'active' ⇒ 本钉死红。
    assert.match(q.sql, /o\.status IN \('active', 'awaiting_credential'\)/, 'B1/复审 2：授权集合必须筛报告人活状态口径');
    assert.match(q.sql, /v\.status IN \('active', 'awaiting_credential'\)/, 'B1/复审 2：授权集合必须筛主管活状态口径');

    // 源内容变化 ⇒ 再同步计 refreshed（签名变化，重发布）。计数收紧（PR #1387 N5）：
    // state 里已有该 key ⇒ 只能记 refreshed === 1，published 必须回零（幂等重拷不充数）。
    // 源内容变化 = 源目录条目变化（新增文件 ⇒ 目录 mtime/size 变 ⇒ 签名变）
    fs.writeFileSync(path.join(w.rep, 'projects', APP, 'NEW.md'), 'v2-more-bytes');
    const r2 = await syncAuthorizedCopies({ pool, userSpaceRoot: w.root, supervisorUserId: SU, state });
    assert.equal(r2.published, 0, JSON.stringify(r2));
    assert.equal(r2.refreshed, 1, JSON.stringify(r2));
    assert.equal(fs.readFileSync(path.join(w.sup, 'projects_ro', RU, APP, 'NEW.md'), 'utf8'), 'v2-more-bytes');

    // 授权撤了（fake pool 变非直属/归档后的空集）⇒ 再同步移除；盘上手工孤儿也移除
    const poolGone = fakePool({ direct: false });
    fs.mkdirSync(path.join(w.sup, 'projects_ro', '9be4d220-0000-4000-8000-000000000009', 'app_zzzzzzzzzzzzzzzzz'), { recursive: true });
    const r3 = await syncAuthorizedCopies({ pool: poolGone, userSpaceRoot: w.root, supervisorUserId: SU, supervisorFdeName: 'boss', state });
    assert.ok(!fs.existsSync(path.join(w.sup, 'projects_ro', RU, APP)), '撤销的拷贝必须移除');
    assert.ok(!fs.existsSync(path.join(w.sup, 'projects_ro', '9be4d220-0000-4000-8000-000000000009')), '孤儿必须移除');
    assert.ok(r3.removed >= 1, JSON.stringify(r3));
  } finally { cleanup(w.root); }
});

test('#1244 撤销：fail-closed 顺序 = 拒新 → 取消 run → 移拷贝 → 审计；授权未撤拒停在第 1 步', async () => {
  const w = mkWorld();
  try {
    // 先有拷贝
    publishApplicationCopy({ userSpaceRoot: w.root, supervisorFdeName: 'boss', ownerFdeName: 'alice', reportUserId: RU, applicationId: APP });
    const audits = [];
    const audit = async (row) => { audits.push(row); };
    const pool = fakePool({ direct: false, activeRuns: ['run-1', 'run-2'] });
    const r = await revokeReadonlyAccess({
      pool, userSpaceRoot: w.root, supervisorFdeName: 'boss', supervisorUserId: SU,
      reportUserId: RU, reason: 'supervisor_id_revoked', audit, log: { warn() {}, info() {} },
    });
    assert.deepEqual(r.steps, ['reject_new', 'cancel_runs', 'remove_copy', 'audit'], '§5.2 顺序被钉死');
    assert.deepEqual(r.stoppedRuns, ['run-1', 'run-2']);
    assert.ok(!fs.existsSync(path.join(w.sup, 'projects_ro', RU)), '宿主侧拷贝已移除');
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, 'projects_ro.revoke');
    assert.deepEqual(audits[0].details.stopped_runs, ['run-1', 'run-2']);
    // 取消 run 的 SQL 先于 fs 移除：调用序列里 runs 更新在 audit 之前、且在 listAuthorized 之后
    const idxCancel = pool.calls.findIndex((c) => /UPDATE runs SET status='finished'/.test(c.sql));
    const idxAuth = pool.calls.findIndex((c) => /FROM applications a/.test(c.sql));
    assert.ok(idxAuth >= 0 && idxCancel > idxAuth, '先复验授权、再取消 run');

    // PR #1387 S1/S3/S4 的 SQL 形状闸：不带 s.mode 谓词；LIKE 前缀带 ESCAPE 且 pattern 是绑定参数；
    // LEFT JOIN run_queue 拿队列事实；合成 run_end（allocSeq + `<runId>:final:run_end`）。
    const sel = pool.calls.find((c) => /FROM runs r/.test(c.sql));
    assert.ok(sel, '缺活跃 run 查询');
    assert.doesNotMatch(sel.sql, /s\.mode/, 'S1：判据不得再带 s.mode 谓词（mode 无写者，IS NULL 会 fail-open）');
    assert.match(sel.sql, /LIKE \$2 ESCAPE/, 'S3：LIKE 必须显式 ESCAPE');
    assert.match(sel.sql, /LEFT JOIN run_queue/, 'S4：口径对齐 terminateActiveRuns（portal run 同路终态化）');
    assert.deepEqual(sel.params[1], `/run/erix/projects_ro/${RU}/%`, '前缀判据逐字 = 派生挂载根 + 报告段');
    assert.ok(pool.calls.some((c) => /INSERT INTO run_events/.test(c.sql)
      && (c.params ?? []).some((v) => typeof v === 'string' && v.endsWith(':final:run_end'))),
      'S4：必须合成 run_end（§7.3 统一口径，client_event_id 是绑定参数不在 SQL 文本里）');
    assert.ok(pool.calls.some((c) => /UPDATE chat_sessions SET last_seq/.test(c.sql)), 'S4：run_end 的 seq 走 allocSeq');
    // 这些 run 都是 running（已被领走）⇒ 不该打 messages.cancelled_at
    assert.ok(!pool.calls.some((c) => /UPDATE messages SET cancelled_at/.test(c.sql)),
      'running run 的输入不许标未执行（#346 判据）');

    // fail-closed：授权还查得到（撤销没落账）⇒ 响亮拒绝，一步都不做
    const poolStill = fakePool({ direct: true });
    publishApplicationCopy({ userSpaceRoot: w.root, supervisorFdeName: 'boss', ownerFdeName: 'alice', reportUserId: RU, applicationId: APP });
    await assert.rejects(
      revokeReadonlyAccess({ pool: poolStill, userSpaceRoot: w.root, supervisorFdeName: 'boss', supervisorUserId: SU, reportUserId: RU, audit, log: { warn() {}, info() {} } }),
      (err) => err.code === 'revocation_not_persisted',
    );
    assert.equal(audits.length, 1, '拒绝分支不记审计');
    assert.ok(fs.existsSync(path.join(w.sup, 'projects_ro', RU, APP)), '拒绝分支不动拷贝');
    assert.ok(!poolStill.calls.some((c) => /UPDATE runs/.test(c.sql)), '拒绝分支不碰 run');
  } finally { cleanup(w.root); }
});

test('#1244 撤销 fail-closed：②DB 失败不碰拷贝不记审计；③删失败不记审计（PR #1387 N5）', async () => {
  const w = mkWorld();
  try {
    publishApplicationCopy({ userSpaceRoot: w.root, supervisorFdeName: 'boss', ownerFdeName: 'alice', reportUserId: RU, applicationId: APP });
    const audits = [];
    // ② UPDATE runs 抛 ⇒ 停在 cancel_runs 前：拷贝在盘、审计没记
    const poolBoom = fakePool({ direct: false, activeRuns: ['run-x'] });
    const baseArgs = { userSpaceRoot: w.root, supervisorFdeName: 'boss', supervisorUserId: SU, reportUserId: RU, audit: async (r) => { audits.push(r); }, log: { warn() {}, info() {} } };
    poolBoom.calls.length = 0;
    // 直接换掉 client 的 query：让 UPDATE runs 抛
    const boomClient = await poolBoom.connect();
    boomClient.__orig = boomClient.query;
    boomClient.query = async (sql, params) => {
      if (/UPDATE runs SET status='finished'/.test(sql)) throw new Error('db down');
      return boomClient.__orig(sql, params);
    };
    await assert.rejects(revokeReadonlyAccess({ ...baseArgs, pool: poolBoom }), /db down/);
    assert.ok(fs.existsSync(path.join(w.sup, 'projects_ro', RU, APP)), '②失败必须原样留着拷贝');
    assert.equal(audits.length, 0, '②失败不记审计');

    // ③ rmSync 抛 ⇒ 停在 remove_copy 前：不记「已完成」审计
    const fsBoom = {
      lstatSync: fs.lstatSync.bind(fs),
      rmSync() { throw new Error('rm EIO'); },
    };
    await assert.rejects(revokeReadonlyAccess({ ...baseArgs, pool: fakePool({ direct: false }), fs: fsBoom }), /rm EIO/);
    assert.equal(audits.length, 0, '③失败不记审计（不许「没删干净却记了完成」）');
  } finally { cleanup(w.root); }
});

test('#1244 撤销：reportUserId 含 _ 不做 LIKE 通配；「从未被领走」的 queued 输入打 cancelled_at（S3/S4）', async () => {
  const w = mkWorld();
  try {
    const RU2 = 'a_b-c'; // safeSegment 允许 _（LIKE 单字符通配）
    const pool = fakePool({ direct: false });
    // fakePool 的 client 固定回 running；这里手工改写为 queued+pending+未领取，验 cancelled_at 腿
    const client = await pool.connect();
    const orig = client.query;
    const seen = [];
    client.query = async (sql, params) => {
      seen.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
      if (/FROM runs r/.test(sql)) {
        return { rows: [{ id: 'run-q1', session_id: 'sess-q1', run_status: 'queued', queue_status: 'pending', claimed_at: null, attempts: 1 }] };
      }
      return orig(sql, params);
    };
    await revokeReadonlyAccess({
      pool, userSpaceRoot: w.root, supervisorFdeName: 'boss', supervisorUserId: SU,
      reportUserId: RU2, applicationId: APP, audit: async () => {}, log: { warn() {}, info() {} },
    });
    const sel = seen.find((c) => /FROM runs r/.test(c.sql));
    assert.ok(sel, '缺活跃 run 查询');
    assert.deepEqual(sel.params[1], '/run/erix/projects_ro/a\\_b-c/%', '可变段里的下划线必须被反斜线转义（ESCAPE 语义下不再是通配）');
    assert.ok(seen.some((c) => /UPDATE messages SET cancelled_at/.test(c.sql)), '从未被领走的 queued run 要打未执行标记');
  } finally { cleanup(w.root); }
});

test('#1244 run 生命周期复验：放行态 / 撤销 403 / 拷贝缺失 410 / cwd 不符 / mode 非 readonly', async () => {
  const w = mkWorld();
  try {
    publishApplicationCopy({ userSpaceRoot: w.root, supervisorFdeName: 'boss', ownerFdeName: 'alice', reportUserId: RU, applicationId: APP });
    const base = {
      userSpaceRoot: w.root, supervisorFdeName: 'boss', supervisorUserId: SU,
      subjectType: 'application', subjectId: APP, mode: 'readonly',
      cwd: `/run/erix/projects_ro/${RU}/${APP}`,
    };
    assert.deepEqual(await revalidateReadonlyRunTicket({ ...base, pool: fakePool({ direct: true }) }),
      { allowed: true, cwd: base.cwd, reportUserId: RU });
    // PR #1396 评审 B1 + 复审建议 1/2：单主体复验判据同源于授权集合（共用同一段 SQL）：两侧都按
    // 活状态口径筛，**主管停用同样不命中**（旧形只筛 o.status ⇒ 主管 disabled + 报告人 active 时
    // 单应用形撤销照撞 409、④ 也不拒停用主管）。假池不建模谓词 ⇒ 这里钉 SQL 形状；停用真相驱动的
    // 拒答在下方语义用例与 projects-ro-wiring.test.js ⑤ 按语义钉。
    const poolShape = fakePool({ direct: true });
    await revalidateReadonlyRunTicket({ ...base, pool: poolShape });
    const singleSql = poolShape.calls.find((c) => /FROM applications a/.test(c.sql)).sql;
    assert.match(singleSql, /o\.status IN \('active', 'awaiting_credential'\)/, 'B1/复审 2：复验判据必须筛报告人活状态口径');
    assert.match(singleSql, /JOIN users v ON v\.id = o\.supervisor_id/, '复审 1：单条形必须 JOIN 主管行（与集合形共用同一段判据 SQL）');
    assert.match(singleSql, /v\.status IN \('active', 'awaiting_credential'\)/, '复审 1/2：单条形必须筛主管活状态口径');
    await assert.rejects(revalidateReadonlyRunTicket({ ...base, pool: fakePool({ direct: false }) }), (e) => e.code === 'subject_forbidden');
    await assert.rejects(revalidateReadonlyRunTicket({ ...base, cwd: `/run/erix/projects_ro/${RU}/app_other`, pool: fakePool({ direct: true }) }), (e) => e.code === 'cwd_mismatch');
    await assert.rejects(revalidateReadonlyRunTicket({ ...base, mode: 'writable', pool: fakePool({ direct: true }) }), (e) => e.code === 'mode_not_allowed');
    fs.rmSync(path.join(w.sup, 'projects_ro', RU), { recursive: true });
    await assert.rejects(revalidateReadonlyRunTicket({ ...base, pool: fakePool({ direct: true }) }), (e) => e.code === 'copy_missing');
  } finally { cleanup(w.root); }
});

// PR #1396 复审建议 1/2（判据语义面）：两条授权查询共用同一段 SQL 后，假池按 users.status 语义建模
// （同 projects-ro-wiring.test.js ⑤ 的手法）：SQL 带活状态谓词 ⇒ 按 truth 过滤；不带（或漂回只认
// active 的旧口径）⇒ 行恒命中 ⇒ 下面「停用 ⇒ null / 撤销走通 / 拷贝移除」的断言必红，过滤不掩盖回归。
test('PR #1396 复审建议 1/2（语义）：主管停用 ⇒ 单条形 null（复验 403、单应用形撤销走通）；awaiting_credential ⇒ 两侧仍授权', async () => {
  const w = mkWorld();
  try {
    const LIVE = ['active', 'awaiting_credential'];
    const truth = { ownerStatus: 'active', supStatus: 'active' };
    const q = async (sql) => {
      const text = String(sql).replace(/\s+/g, ' ');
      if (/FROM applications a/.test(text)) {
        const keepOwner = !/o\.status IN \('active', 'awaiting_credential'\)/.test(text) || LIVE.includes(truth.ownerStatus);
        const keepSup = !/v\.status IN \('active', 'awaiting_credential'\)/.test(text) || LIVE.includes(truth.supStatus);
        return { rows: keepOwner && keepSup
          ? [{ application_id: APP, report_user_id: RU, owner_fde_name: 'alice', supervisor_fde_name: 'boss', kind: 'playground', updated_at: 'x' }]
          : [] };
      }
      return { rows: [] };
    };
    const mk = () => ({ query: q, async connect() { return { query: q, release() {} }; } });
    const base = {
      userSpaceRoot: w.root, supervisorFdeName: 'boss', supervisorUserId: SU,
      subjectType: 'application', subjectId: APP, mode: 'readonly',
      cwd: `/run/erix/projects_ro/${RU}/${APP}`,
    };
    publishApplicationCopy({ userSpaceRoot: w.root, supervisorFdeName: 'boss', ownerFdeName: 'alice', reportUserId: RU, applicationId: APP });

    // 两侧 active ⇒ 命中（现状不回退）。
    assert.ok(await authorizedReadonlySubject({ pool: mk(), supervisorUserId: SU, applicationId: APP }));
    // 两侧 awaiting_credential（活状态）⇒ 单条形仍命中、复验 ④ 过、同步不把拷贝当孤儿删（复审建议 2：
    // 旧口径下 provisioner 删/换凭据会误删拷贝，翻回 active 又无人补）。
    truth.ownerStatus = 'awaiting_credential'; truth.supStatus = 'awaiting_credential';
    assert.ok(await authorizedReadonlySubject({ pool: mk(), supervisorUserId: SU, applicationId: APP }), '复审 2：报告人 awaiting_credential ⇒ 仍授权');
    assert.deepEqual(await revalidateReadonlyRunTicket({ ...base, pool: mk() }), { allowed: true, cwd: base.cwd, reportUserId: RU },
      '复审 2：复验 ④ 对活状态口径放行');
    const state = {};
    const rKeep = await syncAuthorizedCopies({ pool: mk(), userSpaceRoot: w.root, supervisorUserId: SU, supervisorFdeName: 'boss', state, log: { warn() {} } });
    assert.equal(rKeep.removed, 0, `复审 2：awaiting_credential 不是孤儿（removed=${JSON.stringify(rKeep)}）`);
    assert.ok(fs.existsSync(path.join(w.sup, 'projects_ro', RU, APP)), '复审 2：主管 awaiting_credential ⇒ 拷贝仍在盘');

    // 主管 disabled（报告人活）⇒ 单条形必须 null（旧形缺 v 谓词 ⇒ 这里曾 HIT）。
    truth.ownerStatus = 'active'; truth.supStatus = 'disabled';
    assert.equal(await authorizedReadonlySubject({ pool: mk(), supervisorUserId: SU, applicationId: APP }), null,
      '复审 1：主管停用 ⇒ 单条形判据 null');
    assert.equal(await listAuthorizedCopies({ pool: mk(), supervisorUserId: SU }).then((r) => r.length), 0);
    // 复验 ④ 拒停用主管；单应用形撤销不再撞 409 revocation_not_persisted，四步序走通到审计。
    await assert.rejects(revalidateReadonlyRunTicket({ ...base, pool: mk() }), (e) => e.code === 'subject_forbidden', '复审 1：④ 必须按 status 拒停用主管');
    publishApplicationCopy({ userSpaceRoot: w.root, supervisorFdeName: 'boss', ownerFdeName: 'alice', reportUserId: RU, applicationId: APP });
    const audits = [];
    const r = await revokeReadonlyAccess({
      pool: mk(), userSpaceRoot: w.root, supervisorFdeName: 'boss', supervisorUserId: SU,
      reportUserId: RU, applicationId: APP, reason: 'supervisor_disabled', actorId: 'admin-1',
      audit: async (row) => { audits.push(row); }, log: { warn() {}, info() {} },
    });
    assert.deepEqual(r.steps, ['reject_new', 'cancel_runs', 'remove_copy', 'audit'], '复审 1：单应用形撤销 ① 现查主管 status，不再死在第一步');
    assert.equal(audits[0].actorId, 'admin-1', 'S2：撤销审计 actor = 操作管理员（注入 audit 收到的是 actorId 形状）');
    assert.ok(!fs.existsSync(path.join(w.sup, 'projects_ro', RU, APP)), '③ 拷贝已移除');
    // 仅 disabled 才撤销：主管恢复活状态 ⇒ 同步重新发布（与上方「awaiting 不删」同一条收口的两面）。
    truth.supStatus = 'awaiting_credential';
    const rBack = await syncAuthorizedCopies({ pool: mk(), userSpaceRoot: w.root, supervisorUserId: SU, supervisorFdeName: 'boss', state: {}, log: { warn() {} } });
    assert.equal(rBack.published, 1, `恢复活状态 ⇒ 重新发布：${JSON.stringify(rBack)}`);
    assert.ok(fs.existsSync(path.join(w.sup, 'projects_ro', RU, APP)));
  } finally { cleanup(w.root); }
});

// ---------------------------------------------------------------------------
// ④ 只读挂载不可写判据（runner 文件工具 jail 边界）
// ---------------------------------------------------------------------------

test('#1244 jail：readOnlyRoots 内写一律 path_read_only（即使 cwd 就在根下），读放行；根外不受影响', () => {
  const w = mkWorld();
  try {
    publishApplicationCopy({ userSpaceRoot: w.root, supervisorFdeName: 'boss', ownerFdeName: 'alice', reportUserId: RU, applicationId: APP });
    const copyDir = path.join(w.sup, 'projects_ro', RU, APP);
    // 只读 run：jail root 就在拷贝里（writable:[cwd] 也写不进）
    const jailRo = createJail({ root: copyDir, writable: [copyDir], readOnlyRoots: [path.join(w.sup, 'projects_ro')] });
    assert.throws(() => jailRo.resolveForWrite(path.join(copyDir, 'README.md')),
      (e) => e instanceof JailError && e.code === 'path_read_only');
    assert.throws(() => jailRo.resolveForWrite(path.join(copyDir, 'new.txt')),
      (e) => e.code === 'path_read_only', '新建文件也算写 ⇒ 拒');
    assert.ok(jailRo.assertReadable(path.join(copyDir, 'README.md')), '读必须放行');
    // 普通可写 run：自己的项目目录可写，projects_ro 可读不可写
    const own = path.join(w.rep, 'projects', APP);
    const jailW = createJail({ root: own, writable: [own], readOnlyRoots: [path.join(w.sup, 'projects_ro')] });
    assert.ok(jailW.resolveForWrite(path.join(own, 'x.ts')));
    assert.throws(() => jailW.resolveForWrite(path.join(copyDir, 'README.md')),
      (e) => e.code === 'path_read_only');
    assert.ok(jailW.assertReadable(path.join(copyDir, 'src', 'a.ts')), '跨根读拷贝 = 放行（只读允许根）');
  } finally { cleanup(w.root); }
});

test('#1244 removeApplicationCopy：只删自己的拷贝，符号链接化的拷贝不顺着 rm', () => {
  const w = mkWorld();
  try {
    const r0 = publishApplicationCopy({ userSpaceRoot: w.root, supervisorFdeName: 'boss', ownerFdeName: 'alice', reportUserId: RU, applicationId: APP });
    assert.equal(removeApplicationCopy({ userSpaceRoot: w.root, supervisorFdeName: 'boss', reportUserId: RU, applicationId: APP }).removed, true);
    assert.ok(!fs.existsSync(r0.dest));
    // 拷贝目录被换成指向源目录的符号链接 ⇒ rm 只摘链，目标（源）不能死
    fs.mkdirSync(path.dirname(r0.dest), { recursive: true }); // 上一步删空后父目录已收，重建再挂链
    fs.symlinkSync(path.join(w.rep, 'projects', APP), r0.dest);
    const r1 = removeApplicationCopy({ userSpaceRoot: w.root, supervisorFdeName: 'boss', reportUserId: RU, applicationId: APP });
    assert.equal(r1.linkOnly, true);
    assert.ok(fs.existsSync(path.join(w.rep, 'projects', APP, 'README.md')), 'rm 不许顺着链接吃掉源树');
  } finally { cleanup(w.root); }
});
