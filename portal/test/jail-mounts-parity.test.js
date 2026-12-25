// issue #960：**两份手抄的平台 ro 挂载白名单必须集合相等**。
//
// 病根：`#947` 给 jail 新增了 `skills` 这条只读挂载（`portal/shared/jail-mounts.js`），
// 但 proxy 侧的白名单是**另一份手抄常量**（`deploy/fde-proxy/server.js` 的
// `PLATFORM_RO_MOUNTS`）。代码里加了、proxy 里忘了加（或反过来）都不会有任何闸报错，
// 症状只在**真开户**时出现：
//
//   HTTP 403 create_policy_denied
//   reasons: ["bind destination not under container home: /run/erix/skills", ...]
//
// 更隐蔽的是「源码有、镜像没有」：钉住的 proxy 镜像早于那次改动 ⇒ 新栈/新 FDE 全建不出
// 容器（活栈实测）。镜像版本这件事闸管不了（CI 发布前现验），但**源码两份常量**必须相等
// ——这一格就是那道闸。
//
// issue #1253 扩展了表形状：新增第三条「平台固定 ro 挂载」= 宿主 CA 库（`/etc/ssl/certs`
// → `/run/station/ca`）。它的宿主源是**全局绝对路径**（`hostAbsolute`），不是相对 `<fde>/` 的
// `hostSuffix`。所以派生/比对从「只比 hostSuffix」升级成比 **`{hostSuffix, hostAbsolute}` 描述符**
// ——两类源形（相对后缀 / 绝对源）都要逐字对上，谁漏抄、谁改错源都不许悄悄放过。
import test from 'node:test';
import assert from 'node:assert/strict';

import { JAIL_MOUNTS, HOST_CA_SOURCE, HOST_CA_DEST } from '../shared/jail-mounts.js';
import { PLATFORM_RO_MOUNTS } from '../../deploy/fde-proxy/server.js';

/** 归一成 `{ hostSuffix, hostAbsolute }` 描述符（相对后缀与全局绝对源两类都覆盖，缺的记 null）。 */
function descriptor(hostSuffix, hostAbsolute) {
  return { hostSuffix: hostSuffix ?? null, hostAbsolute: hostAbsolute ?? null };
}

/** 从 portal 侧派生「期望的 proxy 白名单」：只读 + 固定容器目标那些。 */
function expectedPlatformRoMounts() {
  const out = {};
  for (const m of JAIL_MOUNTS) {
    if (m.readOnly !== true || typeof m.containerFixed !== 'string') continue;
    out[m.containerFixed] = descriptor(m.hostSuffix, m.hostAbsolute);
  }
  return out;
}

/** 把 proxy 侧的形状归一成 `{ dest: {hostSuffix, hostAbsolute} }`（它多带 `label`/`suffix`，这里不关心）。 */
function actualPlatformRoMounts() {
  const out = {};
  for (const [dest, spec] of Object.entries(PLATFORM_RO_MOUNTS)) {
    out[dest] = descriptor(spec.hostSuffix, spec.hostAbsolute);
  }
  return out;
}

const sortKeys = (o) => Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));

test('#960 proxy 的平台 ro 挂载白名单与 portal 的 jail-mounts 集合相等', () => {
  assert.deepEqual(
    sortKeys(actualPlatformRoMounts()),
    sortKeys(expectedPlatformRoMounts()),
    '两份手抄常量必须逐条相等（改一处不改另一处 ⇒ 真开户 403 create_policy_denied）',
  );
});

test('#960 反向格：`skills` 那条必须**两边都在**（防某一侧被整条删掉还"相等"）', () => {
  const expected = expectedPlatformRoMounts();
  const actual = actualPlatformRoMounts();
  assert.ok(Object.keys(expected).includes('/run/erix/skills'),
    `portal 侧应有 /run/erix/skills：${JSON.stringify(expected)}`);
  assert.ok(Object.keys(actual).includes('/run/erix/skills'),
    `proxy 侧应有 /run/erix/skills：${JSON.stringify(actual)}`);
  assert.deepEqual(actual['/run/erix/skills'], { hostSuffix: 'platform/skills', hostAbsolute: null });
});

test('#1253 反向格：宿主 CA 库那条必须**两边都在**，且两侧都是全局绝对源 /etc/ssl/certs', () => {
  const expected = expectedPlatformRoMounts();
  const actual = actualPlatformRoMounts();
  const want = { hostSuffix: null, hostAbsolute: HOST_CA_SOURCE };
  assert.ok(Object.keys(expected).includes(HOST_CA_DEST),
    `portal 侧应有 ${HOST_CA_DEST}：${JSON.stringify(expected)}`);
  assert.ok(Object.keys(actual).includes(HOST_CA_DEST),
    `proxy 侧应有 ${HOST_CA_DEST}（不列 ⇒ 真开户 create_policy_denied）：${JSON.stringify(actual)}`);
  assert.deepEqual(actual[HOST_CA_DEST], want,
    `proxy 侧 ${HOST_CA_DEST} 必须是全局源 ${HOST_CA_SOURCE}（不该走 <fde>/platform 拼接）`);
  assert.deepEqual(expected[HOST_CA_DEST], want);
  // proxy 侧这条必须打了 globalSource 标记，免得它被 platformMountBySrcSuffix 当成 <fde>/ 后缀拼接。
  assert.equal(PLATFORM_RO_MOUNTS[HOST_CA_DEST].globalSource, true,
    'CA 这条要带 globalSource 标记，否则会被 <fde>/platform 拼接分支误处理');
});

test('#960 分类约束：`readOnly` 的挂载**必须**都是固定容器目标（否则派生规则会静默漏掉它）', () => {
  // 评审 `cp-2611300446-wv3bej` 必修：上面那条 `deepEqual` 只比「派生出来的集合」，
  // 而派生规则是 `readOnly === true && containerFixed`。若将来有人加一条**只读但没有
  // 固定容器目标**的挂载（例如只读挂在 home 下的某个子目录），它会被这条规则**静默跳过**
  // ——两边都不出现 ⇒ 集合照样相等 ⇒ 闸看不见。所以这里把分类本身也钉住：
  //   · 只读 ⇒ 必须是固定容器目标（平台 ro 挂载只有这一种形态）；
  //   · 固定容器目标 ⇒ 必须只读（平台固定挂载都是只读的，不存在可写的固定目标）。
  const readOnlyWithoutFixed = JAIL_MOUNTS
    .filter((m) => m.readOnly === true && typeof m.containerFixed !== 'string')
    .map((m) => m.key);
  assert.deepEqual(readOnlyWithoutFixed, [],
    `只读挂载必须是固定容器目标，否则派生规则会漏掉它：${JSON.stringify(readOnlyWithoutFixed)}`);

  const fixedButWritable = JAIL_MOUNTS
    .filter((m) => typeof m.containerFixed === 'string' && m.readOnly !== true)
    .map((m) => m.key);
  assert.deepEqual(fixedButWritable, [],
    `固定容器目标的挂载必须只读：${JSON.stringify(fixedButWritable)}`);
});
