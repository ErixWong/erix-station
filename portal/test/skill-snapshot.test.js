// issue #946 阶段1 单测：平台技能快照/指针模块 + jail 挂载 + runner 读侧。
// 隔离（docs/testing.md §2.1）：全在 mkdtemp 临时目录，不碰真实 userSpaceRoot、不建容器。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SKILL_SNAPSHOT_LAYOUT,
  computeBundleHash,
  snapshotsRoot,
  snapshotDirFor,
  activeFilePath,
  readActiveHash,
  activeSnapshotDir,
  writeSnapshotBundle,
  activateSnapshot,
} from '../shared/skill-snapshot.js';
import { JAIL_MOUNTS, JAIL_RUN_CWD_HOST_SUFFIXES, buildJailBinds, jailMountByKey } from '../shared/jail-mounts.js';
import { platformSkillsDir } from '../../runner/lib/skill-snapshot.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmpDirs = [];
function tmp(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `station-946-${label}-`));
  tmpDirs.push(dir);
  return dir;
}
test.afterEach(() => {
  while (tmpDirs.length) {
    const d = tmpDirs.pop();
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

// ---- 内容哈希：确定性 ----
const bundle = (extra = '') => ([
  { path: 'github/skill.mjs', content: `export const a=1;${extra}` },
  { path: 'github/SKILL.md', content: '# gh' },
]);

test('#946 哈希确定性与顺序无关；内容不同哈希不同', () => {
  const h1 = computeBundleHash(bundle());
  const h2 = computeBundleHash([...bundle()].reverse()); // 文件顺序打乱
  assert.equal(h1, h2, '文件顺序不影响哈希');
  assert.match(h1, /^[0-9a-f]{64}$/);
  const h3 = computeBundleHash(bundle(' // touched'));
  assert.notEqual(h1, h3, '内容变 ⇒ 哈希变');
});

test('#946 哈希无分隔符歧义：path/内容里塞 \\0 也不串味', () => {
  const a = computeBundleHash([{ path: 'x', content: 'ab\0c' }, { path: 'y', content: 'd' }]);
  const b = computeBundleHash([{ path: 'x', content: 'ab' }, { path: 'y', content: 'cd' }]);
  assert.notEqual(a, b);
});

// ---- 写快照：落盘形状 + 幂等 + 原子 ----
test('#946 writeSnapshotBundle 落 snapshots/<hash>/<slug>；重跑幂等；不留 tmp', () => {
  const root = tmp('write');
  const files = bundle();
  const hash = computeBundleHash(files);
  const r1 = writeSnapshotBundle({ root, files });
  assert.equal(r1.wrote, true);
  assert.equal(r1.hash, hash);
  assert.ok(fs.statSync(snapshotDirFor(root, hash)).isDirectory());
  assert.equal(fs.readFileSync(path.join(snapshotDirFor(root, hash), 'github', 'skill.mjs'), 'utf8'), 'export const a=1;');
  assert.ok(fs.existsSync(path.join(snapshotDirFor(root, hash), 'github', 'SKILL.md')));
  // 幂等：第二次同内容 ⇒ 不重写
  const r2 = writeSnapshotBundle({ root, files });
  assert.equal(r2.wrote, false);
  assert.equal(r2.dir, r1.dir);
  // 无残留 tmp（snapshots/ 下只有 <hash>）
  assert.deepEqual(fs.readdirSync(snapshotsRoot(root)), [hash]);
});

test('#946 快照内容不可变：同目录再写不同内容不覆盖旧 hash（新 hash 另立目录）', () => {
  const root = tmp('immut');
  writeSnapshotBundle({ root, files: bundle() });
  const hashA = computeBundleHash(bundle());
  writeSnapshotBundle({ root, files: bundle(' // v2') });
  const hashB = computeBundleHash(bundle(' // v2'));
  assert.notEqual(hashA, hashB);
  // A 的内容仍是原始的（没被 v2 覆盖）
  assert.equal(fs.readFileSync(path.join(snapshotDirFor(root, hashA), 'github', 'skill.mjs'), 'utf8'), 'export const a=1;');
});

// ---- active 指针：读 / 原子切 / 回滚（C3 语义的模块级证明） ----
test('#946 readActiveHash 缺失/坏形 ⇒ null；activeSnapshotDir 跟随指针', () => {
  const root = tmp('active');
  assert.equal(readActiveHash({ root }), null);
  assert.equal(activeSnapshotDir({ root }), null);
  fs.writeFileSync(activeFilePath(root), 'not json', { mode: 0o644 });
  assert.equal(readActiveHash({ root }), null, '坏 JSON ⇒ null');
  fs.writeFileSync(activeFilePath(root), JSON.stringify({ active: '' }), { mode: 0o644 });
  assert.equal(readActiveHash({ root }), null, '空 hash ⇒ null');
});

test('#946 activateSnapshot 只认已存在快照；切 active.json ⇒ activeSnapshotDir 跟着变（回滚）', () => {
  const root = tmp('switch');
  const filesA = bundle();
  const filesB = bundle(' // v2');
  const { hash: hA } = writeSnapshotBundle({ root, files: filesA });
  const { hash: hB } = writeSnapshotBundle({ root, files: filesB });
  // 未激活 ⇒ null
  assert.equal(activeSnapshotDir({ root }), null);
  // 切到不存在的 hash ⇒ 抛错（不切向空气）
  assert.throws(() => activateSnapshot({ root, hash: 'deadbeef' }), /快照不存在/);
  // 激活 A
  activateSnapshot({ root, hash: hA });
  assert.equal(readActiveHash({ root }), hA);
  assert.equal(activeSnapshotDir({ root }), snapshotDirFor(root, hA));
  // 回滚/切到 B ⇒ activeSnapshotDir 指向 B（下一次 run 生效，容器不用重建）
  activateSnapshot({ root, hash: hB });
  assert.equal(activeSnapshotDir({ root }), snapshotDirFor(root, hB));
  // active.json 形状钉死
  assert.deepEqual(JSON.parse(fs.readFileSync(activeFilePath(root), 'utf8')), { [SKILL_SNAPSHOT_LAYOUT.activeKey]: hB });
  // 无残留 tmp
  assert.deepEqual(fs.readdirSync(root).sort(), [SKILL_SNAPSHOT_LAYOUT.activeFile, SKILL_SNAPSHOT_LAYOUT.snapshotsDir].sort());
});

// ---- runner 读侧：永远关通道 ----
test('#946 platformSkillsDir：无 active ⇒ 返回不存在占位（关用户/项目通道）；有 active ⇒ 快照目录', () => {
  const root = tmp('workerside');
  const none = platformSkillsDir({ root });
  assert.ok(path.isAbsolute(none));
  assert.notEqual(none, root, '绝不能回退成挂载根（否则 loader 会把 snapshots/ 当技能）');
  assert.equal(fs.existsSync(none), false, '占位路径必须不存在（loader 会 isDirectory 过滤掉 ⇒ 零技能）');
  assert.notEqual(none, undefined, '绝不能是 undefined（undefined ⇒ loader 回默认三目录 ⇒ 通道又开）');
  // 灌一份并激活 ⇒ 返回真实快照目录
  const { hash } = writeSnapshotBundle({ root, files: bundle() });
  activateSnapshot({ root, hash });
  assert.equal(platformSkillsDir({ root }), snapshotDirFor(root, hash));
});

// ---- 跨镜像单源：SHARED-READ-REGION 逐字比对（#586/#946 跳包不 import，测试钉同步） ----
function extractSharedRegion(filePath) {
  const src = fs.readFileSync(filePath, 'utf8');
  const start = src.indexOf('// === SHARED-READ-REGION-START ===');
  const end = src.indexOf('// === SHARED-READ-REGION-END ===');
  assert.ok(start >= 0 && end > start, `${filePath} 缺少 SHARED-READ-REGION 标记`);
  return src.slice(start, end);
}

test('#946 runner/lib/skill-snapshot.js 的只读区与 canonical 逐字相等', () => {
  const canonical = extractSharedRegion(path.join(HERE, '..', 'shared', 'skill-snapshot.js'));
  const mirror = extractSharedRegion(path.join(HERE, '..', '..', 'runner', 'lib', 'skill-snapshot.js'));
  assert.equal(mirror, canonical, '只读共享区漂移：从 canonical 重新拷，不要在两份里各改一遍');
});

// ---- jail 挂载：platform/skills 单一真值 ----
test('#946 JAIL_MOUNTS 有 platform/skills（ro、非 cwd）；buildJailBinds 出第 5 条 bind', () => {
  const m = jailMountByKey('skills');
  assert.ok(m, '缺 skills 挂载条目');
  assert.equal(m.hostSuffix, 'platform/skills');
  assert.equal(m.containerFixed, '/run/erix/skills');
  assert.equal(m.readOnly, true, '必须 ro：用户不能往快照里写');
  assert.equal(m.runCwdAllowed, false, '平台挂载点不许当 run cwd');
  assert.ok(!JAIL_RUN_CWD_HOST_SUFFIXES.includes('platform/skills'), 'skills 不进 runCwd 白名单');
  const binds = buildJailBinds({ hostRoot: '/srv/erix/users/alice' });
  assert.deepEqual(binds, [
    '/srv/erix/users/alice/home:/home/erix',
    '/srv/erix/users/alice/projects:/home/erix/projects',
    '/srv/erix/users/alice/cache:/home/erix/cache',
    '/srv/erix/users/alice/platform/git:/run/erix/git:ro',
    '/srv/erix/users/alice/platform/skills:/run/erix/skills:ro',
  ]);
  assert.equal(JAIL_MOUNTS.length, 5);
});
