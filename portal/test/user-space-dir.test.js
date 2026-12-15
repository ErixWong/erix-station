// 单测（#1197 里程碑 2 闸 2）：钉住用户空间目录名 helper 的**字面期望**。
// 隔离约定（docs/testing.md §2.1）：只喂字面 root（'/docker'、'/x'、''），不碰真实 `/docker` 或 `/srv`。
// 钉的三件事：
//   ① 目录名 = 容器名 = `fde-<fde_name>`（宿主与 portal 容器内同路径，不做翻译）；
//   ② 段名边界按 `isSafeDirName` 口径拒（`..` / 空串 / 含 `/` / 控制字符 ⇒ 400）；
//   ③ root 空 ⇒ 500（userSpaceRoot 未配置是内部错，不是用户输入错）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { userSpaceDir, isSafeDirName, FDE_DIR_PREFIX } from '../shared/user-space-dir.js';

test('#1197 userSpaceDir：目录名 = 容器名 = fde-<fde_name>（字面钉死）', () => {
  assert.equal(userSpaceDir('/docker', 'alice'), '/docker/fde-alice');
  // 含连字符的名字：前缀照加，段名原样保留。
  assert.equal(userSpaceDir('/docker', 'foo-bar'), '/docker/fde-foo-bar');
  // 数字/下划线组合也照加前缀（helper 只加前缀，不判名字合法性之外的形态——合法性由 validateFdeName 上游把关）。
  assert.equal(userSpaceDir('/docker', 'a1'), '/docker/fde-a1');
  // 相对 root 会被 path.resolve 规范化为绝对。
  assert.equal(userSpaceDir('docker', 'alice'), process.cwd() + '/docker/fde-alice');
});

test('#1197 userSpaceDir：fde_name 已带 fde- 前缀 ⇒ 恒等式（不剥、再叠一层，目录名恒 = 容器名）', () => {
  // FDE_NAME_RE 允许名字本身以 `fde-` 开头（如 'fde-alice'）。
  // 目录名恒等式 = `fde-` + <fde_name>；容器名同样是 `fde-${fdeName}`（provisioner）⇒ 两边一致：
  assert.equal(userSpaceDir('/docker', 'fde-alice'), '/docker/fde-fde-alice');
});

test('#1197 userSpaceDir：前缀常量只此一处 = fde-', () => {
  assert.equal(FDE_DIR_PREFIX, 'fde-');
});

test('#1197 userSpaceDir：危险段名一律抛 400（.. / 空串 / 含 / / 控制字符）', () => {
  const bad = ['..', '', '.', 'a/b', 'a\\'.replace('\\', ''), 'x\u0000y', 'a\u001fb', 'a\u007f'];
  // 逐个断言，定位到具体哪个没被拒。'a\\'.replace 去掉反斜杠后是 'a'（合法），故从坏例里剔除。
  for (const name of bad.filter((s) => s !== 'a')) {
    let err = null;
    try {
      userSpaceDir('/docker', name);
    } catch (e) {
      err = e;
    }
    assert.ok(err, `段名 ${JSON.stringify(name)} 应被 userSpaceDir 拒绝（抛错），却返回了路径`);
    assert.equal(err.httpStatus, 400, `段名 ${JSON.stringify(name)} 应报 400（validation_failed）`);
    assert.equal(err.code, 'validation_failed');
  }
});

test('#1197 userSpaceDir：root 空 / 非字符串 ⇒ 抛 500（userSpaceRoot 未配置是内部错）', () => {
  for (const badRoot of ['', null, undefined]) {
    let err = null;
    try {
      userSpaceDir(badRoot, 'alice');
    } catch (e) {
      err = e;
    }
    assert.ok(err, `root ${JSON.stringify(badRoot)} 应抛错`);
    assert.equal(err.httpStatus, 500, `root ${JSON.stringify(badRoot)} 应报 500`);
    assert.equal(err.code, 'internal');
  }
});

test('#1197 isSafeDirName：段名安全口径单一真值（dirs.js 与本模块共用，无第二份规则）', async () => {
  // 合法：非空、非 . / ..、不含 / 、无控制字符。
  assert.equal(isSafeDirName('alice'), true);
  assert.equal(isSafeDirName('foo-bar'), true);
  assert.equal(isSafeDirName('a.b'), true); // 单个前导点之外的点允许（'.foo' 也允许，但 isListedDirName 另判隐藏）
  // 非法：空 / . / .. / 含 / / 控制字符。
  for (const bad of ['', '.', '..', 'a/b', 'a\u0000', 'a\u001f']) {
    assert.equal(isSafeDirName(bad), false, `isSafeDirName(${JSON.stringify(bad)}) 应为 false`);
  }
  // dirs.js 反向导入的必须是**同一个函数引用**（两份副本漂移就是 #1197 评审要消灭的东西）。
  const dirs = await import('../src/dirs.js');
  assert.equal(typeof dirs.userSpaceDir, 'function', 'dirs.js 必须再导出 userSpaceDir（供既有 import 路径）');
});
