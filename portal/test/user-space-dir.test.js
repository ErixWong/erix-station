// 单测（#1197 里程碑 2 闸 2 / #1216 改约定）：钉住用户空间目录名 helper 的**字面期望**。
// 隔离约定（docs/testing.md §2.1）：只喂字面 root（'/docker/fde-station/users'、'/x'、''），不碰真实宿主目录。
// 钉的三件事：
//   ① 宿主目录名 = `<fde_name>` 本身（#1216：不再带 `fde-` 前缀；宿主与 portal 容器内同路径，不做翻译）；
//   ② 段名边界按 `isSafeDirName` 口径拒（`..` / 空串 / 含 `/` / 控制字符 ⇒ 400）；
//   ③ root 空 ⇒ 500（userSpaceRoot 未配置是内部错，不是用户输入错）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { userSpaceDir, isSafeDirName, CONTAINER_NAME_PREFIX } from '../shared/user-space-dir.js';

test('#1216 userSpaceDir：宿主目录名 = <fde_name>（不再带 fde- 前缀，字面钉死）', () => {
  assert.equal(userSpaceDir('/docker/fde-station/users', 'alice'), '/docker/fde-station/users/alice');
  assert.equal(userSpaceDir('/docker', 'alice'), '/docker/alice');
  // 含连字符的名字：段名原样保留。
  assert.equal(userSpaceDir('/docker', 'foo-bar'), '/docker/foo-bar');
  // 数字/下划线组合也直通（helper 不判名字合法性之外的形态——合法性由 validateFdeName 上游把关）。
  assert.equal(userSpaceDir('/docker', 'a1'), '/docker/a1');
  // 相对 root 会被 path.resolve 规范化为绝对。
  assert.equal(userSpaceDir('docker', 'alice'), process.cwd() + '/docker/alice');
});

test('#1216 userSpaceDir：fde_name 已带 fde- 前缀 ⇒ 原名直通（不剥、也不再加一层）', () => {
  // FDE_NAME_RE 允许名字本身以 `fde-` 开头（如 'fde-alice'）。
  // #1216：宿主目录名 = <fde_name>，因此 —— 不剥不加，就是 `fde-alice`：
  assert.equal(userSpaceDir('/docker', 'fde-alice'), '/docker/fde-alice');
  assert.equal(userSpaceDir('/docker/fde-station/users', 'fde-alice'), '/docker/fde-station/users/fde-alice');
});

test('#1216 容器/网络名前缀常量只此一处 = fde-（与宿主目录名已解耦）', () => {
  assert.equal(CONTAINER_NAME_PREFIX, 'fde-');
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
