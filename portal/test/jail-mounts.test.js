// issue #1253：`buildJailBinds` 必须派生出第三条平台固定 ro 挂载——宿主 CA 库
// `/etc/ssl/certs:/run/station/ca:ro`（全局绝对源，不走 `<fde>/` 拼接）。
// 钉的是**字面量**：谁改了源/目标/模式，这里当场红，而不是等真开户 create_policy_denied。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildJailBinds,
  jailHostDir,
  jailMountByKey,
  HOST_CA_SOURCE,
  HOST_CA_DEST,
} from '../shared/jail-mounts.js';

test('#1253 buildJailBinds 含字面量 /etc/ssl/certs:/run/station/ca:ro', () => {
  const binds = buildJailBinds({ hostRoot: '/srv/erix/users/alice', homeUser: 'erix' });
  assert.ok(binds.includes('/etc/ssl/certs:/run/station/ca:ro'),
    `CA ro bind 字面量必须原样出现：${JSON.stringify(binds)}`);
});

test('#1253 CA 挂载是全局绝对源（jailHostDir 返回绝对路径，不拼 <fde>/）', () => {
  assert.equal(HOST_CA_SOURCE, '/etc/ssl/certs');
  assert.equal(HOST_CA_DEST, '/run/station/ca');
  // 全局源与 userSpaceRoot / fdeName 无关：任何入参都返回写死的绝对源。
  assert.equal(jailHostDir('/srv/erix/users', 'alice', 'ca'), '/etc/ssl/certs');
  const m = jailMountByKey('ca');
  assert.equal(m.hostAbsolute, '/etc/ssl/certs');
  assert.equal(m.containerFixed, '/run/station/ca');
  assert.equal(m.readOnly, true);
  assert.equal(m.runCwdAllowed, false, '宿主 CA 库不许当 run 的 cwd');
});

test('#1253 其余三类仍走 <fde>/ 拼接（CA 这条没把 buildJailBinds 的常规分支带偏）', () => {
  const binds = buildJailBinds({ hostRoot: '/srv/erix/users/alice', homeUser: 'erix' });
  assert.deepEqual(binds.slice(0, 5), [
    '/srv/erix/users/alice/home:/home/erix',
    '/srv/erix/users/alice/projects:/home/erix/projects',
    '/srv/erix/users/alice/cache:/home/erix/cache',
    '/srv/erix/users/alice/platform/git:/run/erix/git:ro',
    '/srv/erix/users/alice/platform/skills:/run/erix/skills:ro',
  ]);
  // CA 是最后一条（追加在末尾，不动既有顺序）
  assert.equal(binds.at(-1), '/etc/ssl/certs:/run/station/ca:ro');
});
