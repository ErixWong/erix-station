// runner/lib/artifacts.js 单测（issue #64 R1）：tar 结构可解出 diff 与新文件、20MB 上限截断、
// 非 git 全量清单、捕获+上传编排（失败不抛出 / 409 幂等）。
// D8 修订（2026-09-24）：捕获目标 = 项目目录（worker cwd），git 用例即真实项目目录场景。
// 隔离约定：tmp 目录作项目目录；git 用例为真实 `git init` 临时仓库（本机有 git，与 agentd 运行前提一致）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import zlib from 'node:zlib';
import {
  buildArtifactGitCommand,
  buildTar,
  parseUntrackedPaths,
  walkFiles,
  captureArtifact,
  captureAndUploadArtifact,
  ARTIFACT_MANIFEST_NAME,
  GIT_EXEC_FAILED,
} from '../lib/artifacts.js';

/** 极简 tar 解包（测试用，与 writer 同约定：短名常规文件条目）。 */
function untar(buf) {
  const out = new Map();
  let off = 0;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const sizeRaw = header.subarray(124, 136).toString('ascii').replace(/[\0 ]/g, '');
    const size = parseInt(sizeRaw, 8);
    const bodyOff = off + 512;
    out.set(name, Buffer.from(buf.subarray(bodyOff, bodyOff + size)));
    off = bodyOff + Math.ceil(size / 512) * 512;
  }
  return out;
}

/** 造一个带 run 产物（修改 + untracked）的真实 git 项目目录（D8 修订后捕获目标）。 */
function makeGitProject({ dirty = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-art-git-'));
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'config', 'user.email', 't@t']);
  execFileSync('git', ['-C', root, 'config', 'user.name', 't']);
  fs.writeFileSync(path.join(root, 'README.md'), '# base\n');
  execFileSync('git', ['-C', root, 'add', '.']);
  execFileSync('git', ['-C', root, 'commit', '-qm', 'base']);
  if (dirty) {
    // run 产物：修改已跟踪文件 + 两个 untracked 新文件（其一在子目录，验证 porcelain 折叠展开）
    fs.writeFileSync(path.join(root, 'README.md'), '# base\nmodified by agent\n');
    fs.writeFileSync(path.join(root, 'server.js'), 'console.log(1);\n');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'app.js'), 'export const x = 1;\n');
  }
  return { root };
}

/** 真实 git 执行器（测试注入用）。fail-closed 后 defaultGitExec 只走 setpriv 降权，
 *  本机非 root 无法降权 ⇒ 直跑 git 会返回 null。故给需要真 git 的用例显式注入直跑 git 的执行器，
 *  让「tar/快照」逻辑与「降权机制」解耦（降权由 buildArtifactGitCommand 单测单独覆盖）。 */
function realGitExec(args) {
  return new Promise((resolve) => {
    execFile('git', args, { timeout: 30000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      resolve(err ? null : stdout);
    });
  });
}

/** 「确认不是 git 仓库」的注入执行器（`rev-parse` 返 'false'，不是 null——null 是**执行失败**，fail-closed）。 */
const notGitExec = async () => 'false';

test('buildTar：ustar 结构可被系统 tar 解出（校验和/对齐正确）', () => {
  const tar = buildTar([
    { name: 'a.txt', data: 'hello' },
    { name: 'files/000001', data: Buffer.alloc(600, 7) }, // 跨 512 对齐
  ]);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-tar-check-'));
  try {
    fs.writeFileSync(path.join(dir, 'x.tar'), tar);
    const listing = execFileSync('tar', ['-tf', path.join(dir, 'x.tar')]).toString();
    assert.match(listing, /a\.txt/);
    assert.match(listing, /files\/000001/);
    execFileSync('tar', ['-xf', path.join(dir, 'x.tar'), '-C', dir]);
    assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'hello');
    assert.equal(fs.readFileSync(path.join(dir, 'files/000001')).length, 600);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('parseUntrackedPaths：只取 ?? 行，容忍引号转义', () => {
  const porcelain = [
    ' M tracked.js',
    '?? new file.js',
    '?? "dir/with space/a.js"',
    '!! ignored.log',
    '',
  ].join('\n');
  assert.deepEqual(parseUntrackedPaths(porcelain), ['new file.js', 'dir/with space/a.js']);
});

test('walkFiles：排除 .git/node_modules/.notes，符号链接跳过', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-walk-'));
  try {
    fs.mkdirSync(path.join(root, '.git')); fs.writeFileSync(path.join(root, '.git', 'x'), '1');
    fs.mkdirSync(path.join(root, 'node_modules')); fs.writeFileSync(path.join(root, 'node_modules', 'm.js'), '1');
    fs.mkdirSync(path.join(root, '.notes')); fs.writeFileSync(path.join(root, '.notes', 'n.md'), '1');
    fs.mkdirSync(path.join(root, 'src', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.js'), '1');
    fs.writeFileSync(path.join(root, 'src', 'deep', 'b.js'), '1');
    fs.symlinkSync(path.join(root, 'src', 'a.js'), path.join(root, 'link.js'));
    assert.deepEqual(walkFiles(root), ['src/a.js', 'src/deep/b.js']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('captureArtifact（git）：tar 含 diff.patch（修改）+ 新文件快照 + manifest', async () => {
  const { root } = makeGitProject();
  try {
    const res = await captureArtifact({ runId: 'run1', cwd: root, gitExec: realGitExec });
    assert.ok(res);
    const entries = untar(zlib.gunzipSync(res.buffer));
    // diff.patch 含已跟踪文件的修改
    const diff = entries.get('diff.patch')?.toString('utf8') ?? '';
    assert.match(diff, /modified by agent/);
    // 两个 untracked 新文件进快照，内容可解出
    const manifest = JSON.parse(entries.get(ARTIFACT_MANIFEST_NAME).toString('utf8'));
    assert.equal(manifest.git, true);
    assert.equal(manifest.truncated, false);
    assert.equal(manifest.files.length, 2);
    const byPath = Object.fromEntries(manifest.files.map((f) => [f.path, f]));
    assert.deepEqual(Object.keys(byPath).sort(), ['server.js', 'src/app.js']);
    for (const f of manifest.files) {
      assert.ok(entries.get(f.tar), `tar 条目存在: ${f.tar}`);
      assert.equal(entries.get(f.tar).length, f.size);
      assert.match(f.sha256, /^[0-9a-f]{64}$/);
    }
    assert.equal(entries.get(byPath['server.js'].tar).toString('utf8'), 'console.log(1);\n');
    // 已跟踪修改不重复进文件快照（diff 已覆盖）
    assert.equal(manifest.files.some((f) => f.path === 'README.md'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('captureArtifact（非 git）：全量文件清单进快照', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-art-plain-'));
  try {
    fs.writeFileSync(path.join(root, 'a.txt'), 'aaa');
    fs.mkdirSync(path.join(root, 'sub'));
    fs.writeFileSync(path.join(root, 'sub', 'b.txt'), 'bbbb');
    const res = await captureArtifact({ runId: 'run2', cwd: root, gitExec: notGitExec });
    assert.ok(res);
    const entries = untar(zlib.gunzipSync(res.buffer));
    const manifest = JSON.parse(entries.get(ARTIFACT_MANIFEST_NAME).toString('utf8'));
    assert.equal(manifest.git, false);
    assert.deepEqual(manifest.files.map((f) => f.path).sort(), ['a.txt', 'sub/b.txt']);
    assert.equal(entries.get(manifest.files.find((f) => f.path === 'sub/b.txt').tar).toString(), 'bbbb');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('captureArtifact：超过 maxBytes 截断并标记 truncated（不静默丢）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-art-trunc-'));
  try {
    fs.writeFileSync(path.join(root, 'big1.bin'), Buffer.alloc(600, 1));
    fs.writeFileSync(path.join(root, 'big2.bin'), Buffer.alloc(600, 2));
    fs.writeFileSync(path.join(root, 'big3.bin'), Buffer.alloc(600, 3));
    const res = await captureArtifact({ runId: 'run3', cwd: root, maxBytes: 1200, gitExec: notGitExec });
    assert.ok(res);
    const manifest = JSON.parse(untar(zlib.gunzipSync(res.buffer)).get(ARTIFACT_MANIFEST_NAME).toString('utf8'));
    assert.equal(manifest.truncated, true);
    assert.equal(manifest.files.length, 2); // 1200B 只装得下两个 600B 文件
    assert.equal(manifest.files.reduce((s, f) => s + f.size, 0), 1200);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('captureArtifact：空项目目录 / 无变更 → null（不上传，表无行兼容现状）', async () => {
  const { root } = makeGitProject({ dirty: false });
  try {
    // 无 diff、无 untracked（干净仓库）
    assert.equal(await captureArtifact({ runId: 'run4', cwd: root, gitExec: realGitExec }), null);
    assert.equal(await captureArtifact({ runId: 'run5', cwd: path.join(root, 'nope') }), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('captureAndUploadArtifact：上传失败不抛出（ok:false，清场不被阻塞）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-art-up-'));
  try {
    fs.writeFileSync(path.join(root, 'a.txt'), 'x');
    const logs = [];
    const res = await captureAndUploadArtifact({
      runId: 'run6', cwd: root, gitExec: notGitExec,
      upload: async () => { throw Object.assign(new Error('boom'), { code: 'network_error' }); },
      log: (level, msg, extra) => logs.push([level, msg, extra]),
    });
    assert.equal(res.ok, false);
    assert.match(res.error, /boom/);
    assert.ok(logs.some(([level, msg]) => level === 'warn' && msg.includes('failed')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('captureAndUploadArtifact：409 artifact_exists 视为幂等成功（不覆盖既有产物）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-art-dedup-'));
  try {
    fs.writeFileSync(path.join(root, 'a.txt'), 'x');
    let calls = 0;
    const res = await captureAndUploadArtifact({
      runId: 'run7', cwd: root, gitExec: notGitExec,
      upload: async () => { calls += 1; throw Object.assign(new Error('exists'), { code: 'artifact_exists' }); },
      log: () => {},
    });
    assert.equal(res.ok, true);
    assert.equal(res.deduped, true);
    assert.equal(calls, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('captureAndUploadArtifact：正常路径上传 bundle（sha/size/manifest 传递）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-art-ok-'));
  try {
    fs.writeFileSync(path.join(root, 'a.txt'), 'payload');
    let got = null;
    const res = await captureAndUploadArtifact({
      runId: 'run8', cwd: root, gitExec: notGitExec,
      upload: async (bundle) => { got = bundle; },
      log: () => {},
    });
    assert.equal(res.ok, true);
    assert.equal(res.captured, true);
    assert.match(res.sha256, /^[0-9a-f]{64}$/);
    assert.ok(got.buffer.length > 0);
    assert.equal(got.size, got.buffer.length);
    assert.equal(got.manifest.run_id, 'run8');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// issue #1273 B：git 经 setpriv 降权 + 四 -c + 最小 env（不泄漏 token）。命令拼装是纯函数，
// 与本机能否真降权无关，故单测直接验它返回的 {file, argv, env}。
// ---------------------------------------------------------------------------
test('buildArtifactGitCommand：file=setpriv，argv 含降权 flags 与 git 与四 -c，env 无 token（issue #1273 B）', () => {
  const savedToken = process.env.ERIX_STATION_TOKEN;
  process.env.ERIX_STATION_TOKEN = 'should-never-appear-in-git-env';
  try {
    const { file, argv, env } = buildArtifactGitCommand(
      ['-C', '/repo', 'status', '--porcelain'],
      { workerUid: 1002, workerGid: 1000, pathEnv: '/usr/bin:/bin' },
    );
    assert.equal(file, 'setpriv');
    assert.ok(argv.includes('--reuid=1002'), 'reuid=workerUid');
    assert.ok(argv.includes('--regid=1000'), 'regid=workerGid');
    assert.ok(argv.includes('--init-groups'));
    assert.ok(argv.includes('--bounding-set=-all'));
    assert.ok(argv.includes('--inh-caps=-all'));
    assert.ok(argv.includes('--ambient-caps=-all'));
    assert.ok(argv.includes('--no-new-privs'));
    assert.ok(argv.includes('git'), 'argv 含 git');
    assert.ok(argv.includes('core.fsmonitor=false'), '含 -c core.fsmonitor=false');
    assert.ok(argv.includes('core.hooksPath=/dev/null'));
    assert.ok(argv.includes('core.pager=cat'));
    assert.ok(argv.includes('credential.helper='));
    // 顺序：git 在降权 flags 之后；四个 -c 在 git 之后、用户 args 之前。
    const gi = argv.indexOf('git');
    assert.ok(gi >= 0 && argv.indexOf('--no-new-privs') < gi, 'setpriv flags 在 git 之前');
    assert.ok(argv.indexOf('core.fsmonitor=false') > gi, '-c 在 git 之后');
    assert.ok(argv.indexOf('-C') > argv.indexOf('credential.helper='), '用户 args 排在 -c 之后');
    // env：最小（仅 PATH + HOME），绝不带 token / NODE_OPTIONS。
    assert.equal(env.PATH, '/usr/bin:/bin');
    assert.equal(env.HOME, '/nonexistent');
    assert.ok(!('ERIX_STATION_TOKEN' in env), 'env 里没有 ERIX_STATION_TOKEN');
    assert.ok(!('NODE_OPTIONS' in env), 'env 里没有 NODE_OPTIONS');
    assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH'], 'env 只有 PATH + HOME');
  } finally {
    if (savedToken === undefined) delete process.env.ERIX_STATION_TOKEN; else process.env.ERIX_STATION_TOKEN = savedToken;
  }
});

// ---------------------------------------------------------------------------
// issue #1273 C：未跟踪 symlink 把仓库外内容（agentd 的 /proc/self/environ 同型）打进 artifact。
// 真仓库里放一个未跟踪 symlink 指向仓库外含秘密字符串的文件 ⇒ artifact 搜不到该字符串；
// 再放一个普通未跟踪文件 ⇒ 仍被快照进去（证明没把功能砍掉）。用真实 git 注入执行器枚举未跟踪。
// ---------------------------------------------------------------------------
test('captureArtifact（git）：未跟踪 symlink 指向仓库外秘密文件不被收，普通未跟踪文件仍快照（issue #1273 C）', async () => {
  const { root } = makeGitProject(); // 含 README 修改 + server.js/src/app.js 未跟踪
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-art-outside-'));
  try {
    const secretFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(secretFile, 'TOP-SECRET-SYMLINK');
    fs.symlinkSync(secretFile, path.join(root, 'leak-link')); // 未跟踪 symlink → 仓库外秘密
    fs.writeFileSync(path.join(root, 'normal-untracked.txt'), 'plain-content-ok'); // 普通未跟踪文件

    const res = await captureArtifact({ runId: 'sym', cwd: root, gitExec: realGitExec });
    assert.ok(res, '有产物');
    const entries = untar(zlib.gunzipSync(res.buffer));
    const manifest = JSON.parse(entries.get(ARTIFACT_MANIFEST_NAME).toString('utf8'));
    const paths = manifest.files.map((f) => f.path);

    assert.ok(!paths.includes('leak-link'), '未跟踪 symlink 不进快照');
    // 整包（diff.patch + 所有文件条目 + manifest）里都搜不到秘密字符串。
    const blob = Buffer.concat([...entries.values()]).toString('latin1');
    assert.ok(!blob.includes('TOP-SECRET-SYMLINK'), '秘密字符串没进 artifact');

    // 普通未跟踪文件仍被快照进去（功能没被砍）。
    assert.ok(paths.includes('normal-untracked.txt'), '普通未跟踪文件仍被快照');
    const normal = manifest.files.find((f) => f.path === 'normal-untracked.txt');
    assert.equal(entries.get(normal.tar).toString('utf8'), 'plain-content-ok');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// issue #1273 复 audit（独立评审 2026-12-26）：两条 HIGH 的判据。
//   ① git **执行失败**（返回 null）≠「确认不是 git 仓库」（返回 'false'）——失败必须 fail-closed 返回 null，
//      不得回退 walkFiles 全量清单（那会把 .gitignore 掉的文件一起上传 = 失败时反而放宽）；
//   ② 项目根**自身**是 symlink（例如指向 /proc/self）时不许采集——realpath 会把根规范化成可信，
//      walkFiles/snapshot 便会在 proc 里遍历到 agentd 的 environ（O_NOFOLLOW 只管文件末端）。
// ---------------------------------------------------------------------------
test('captureArtifact：git 执行失败（null）⇒ fail-closed 返回 null，不回退全量清单（#1273 复 audit ①）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-art-gitfail-'));
  try {
    fs.writeFileSync(path.join(root, 'secret.env'), 'IGNORED-BUT-SENSITIVE');
    // 模拟「降权命令起不来」：spawn 失败 ⇒ GIT_EXEC_FAILED（与「非 0 退出/不是仓库」的 null 区分）。
    const execFailed = async () => GIT_EXEC_FAILED;
    assert.equal(await captureArtifact({ runId: 'gitfail', cwd: root, gitExec: execFailed }), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('captureArtifact：项目根是 symlink ⇒ 不采（#1273 复 audit ②）', async () => {
  const real = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-art-realroot-'));
  const linkParent = fs.mkdtempSync(path.join(os.tmpdir(), 'erix-art-linkparent-'));
  try {
    fs.writeFileSync(path.join(real, 'a.txt'), 'content-in-real-root');
    const link = path.join(linkParent, 'root-link');
    fs.symlinkSync(real, link); // 根自身是 symlink（/proc/self 同型）
    // 即便 git 说「不是仓库」，也不许走 walkFiles 采集。
    assert.equal(await captureArtifact({ runId: 'rootlink', cwd: link, gitExec: notGitExec }), null);
    // 对照组：真目录（非 symlink）仍能采（功能没被砍）。
    const ok = await captureArtifact({ runId: 'realroot', cwd: real, gitExec: notGitExec });
    assert.ok(ok, '真目录仍可采集');
  } finally {
    fs.rmSync(real, { recursive: true, force: true });
    fs.rmSync(linkParent, { recursive: true, force: true });
  }
});
