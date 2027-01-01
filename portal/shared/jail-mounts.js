/**
 * issue #676：FDE jail 挂载点的**单一真值表**。
 *
 * 真值来源 = provisioner 给容器下的 bind mount（`docker inspect fde-<user>` 实测）：
 *   <userSpaceRoot>/<fde>/home          -> /home/<homeUser>
 *   <userSpaceRoot>/<fde>/projects      -> /home/<homeUser>/projects
 *   <userSpaceRoot>/<fde>/cache         -> /home/<homeUser>/cache
 *   <userSpaceRoot>/<fde>/platform/git  -> /run/erix/git（平台托管凭据，ro）
 *   <userSpaceRoot>/<fde>/platform/skills -> /run/erix/skills（平台技能快照，ro，#946）
 *
 * ⚠ 这张表原先**散在两处**（`provisioner.js` 的 binds 字符串、`macro-dispatcher.js`
 * 的 `resolveOriginalRepoDir`），#676 的越界 cwd 校验是**第三个消费者**——收成一处，
 * 三处都从这里取，避免「第四处再抄一遍」的三本账。
 *
 * `runCwdAllowed`：只有 `home` / `projects` / `cache` 能当 run 的 cwd；
 * `platform/git` 是平台自己的挂载点，**不许**当 run 的 cwd（#676 ①）。
 */
import path from 'node:path';
import { userSpaceDir } from './user-space-dir.js';

/** 缺省家目录用户名（provisioner `homeUser` 的默认值，同一口径）。 */
export const DEFAULT_HOME_USER = 'erix';

/**
 * issue #1253：宿主 CA 库的全局只读挂载源/目标（**写死**、不设 env 旋钮）。
 * 宿主源 `/etc/ssl/certs` 不在用户空间下 ⇒ 它不是 `hostSuffix`（相对 `<fde>/`）而是 `hostAbsolute`；
 * 容器目标 `/run/station/ca`（挂**目录**，不覆盖镜像自带的 `/etc/ssl/certs`）。这是第三条平台固定 ro 挂载。
 */
export const HOST_CA_SOURCE = '/etc/ssl/certs';
export const HOST_CA_DEST = '/run/station/ca';

/**
 * issue #1244（application-shelf 切片 6）：主管只读副本的容器内固定挂载根 `/run/erix/projects_ro`。
 * 宿主源 = `<userSpaceRoot>/<fde>/projects_ro`（每 FDE 一条稳定 ro bind，像 git/skills 一样在容器
 * 创建时建好；内容全由平台在宿主侧拷贝/移除 ⇒ 授权变化**不再需要重建容器**）。
 *
 * ⚠ **既有容器需要一次性升级**（本单不做真机重建，记在这里当迁移指南注释）：`projects_ro` 这条
 * bind 只在新建/recreate 时下发（`ensureFdeContainer` 的复用分支不比较 mounts）。上线本条后，存量
 * FDE 容器要各做一次「销毁重建」（容器是 cattle，DB+卷可恢复，不变式 3），否则容器内看不到
 * `/run/erix/projects_ro`（表现：主管只读 run 的 cwd 不存在，runner 响亮失败，不是静默错跑）。
 */
export const PROJECTS_RO_DEST = '/run/erix/projects_ro';

/**
 * 挂载点清单。
 * - `hostSuffix`：相对 `<userSpaceRoot>/<fde>/` 的宿主子目录（jail 校验用它判「在不在 jail 内」）。
 * - `containerFromHome`：相对容器内家目录 `/home/<homeUser>` 的目标路径（`''` = 家目录本身）；
 *   `home` / `projects` / `cache` 三类从这里拼容器目标。
 * - `containerFixed`：与 homeUser 无关的固定容器目标（`platform/git` = `/run/erix/git`）。
 * - `runCwdAllowed`：能否作为 run 的 cwd。
 * - `readOnly`：bind 是否 `:ro`。
 */
export const JAIL_MOUNTS = Object.freeze([
  { key: 'home', hostSuffix: 'home', containerFromHome: '', runCwdAllowed: true, readOnly: false },
  { key: 'projects', hostSuffix: 'projects', containerFromHome: 'projects', runCwdAllowed: true, readOnly: false },
  { key: 'cache', hostSuffix: 'cache', containerFromHome: 'cache', runCwdAllowed: true, readOnly: false },
  { key: 'git', hostSuffix: 'platform/git', containerFixed: '/run/erix/git', runCwdAllowed: false, readOnly: true },
  // #946：平台技能只读快照挂载（内容哈希切版本 + active.json 指针，见 `shared/skill-snapshot.js`）。
  // 语义与 git 一样独立于用户空间：portal 独占写、ro bind 进容器；worker 把 loader 的 skillsDir
  // 指到这里（关掉 ~/.erix/skills 与项目 .erix/skills 两条用户可写通道）。
  { key: 'skills', hostSuffix: 'platform/skills', containerFixed: '/run/erix/skills', runCwdAllowed: false, readOnly: true },
  // #1244 切片 6：主管只读副本的稳定挂载。宿主 `<fde>/projects_ro` **平台所有**（provisioner 建目录
  // 0755、不给 FDE uid），容器内 `:ro` 看得到写不进；内容由 portal 侧 `projects-ro.js` 原子发布。
  // runCwdAllowed=false：run 的 cwd 走**容器内**字面路径（`validateRunCwd` 另有专支），宿主侧这个
  // 目录不许当 run cwd（它不在 jail 可写面里）。
  { key: 'projects_ro', hostSuffix: 'projects_ro', containerFixed: PROJECTS_RO_DEST, runCwdAllowed: false, readOnly: true },
  // #1253：宿主证书库只读挂载进容器（容器内命令信任企业根 CA）。宿主源是**全局绝对路径**（不在用户空间下），
  // 故走 `hostAbsolute` 而非 `hostSuffix`；挂目录不挂文件，容器目标 `/run/station/ca`（不覆盖镜像自带 /etc/ssl/certs）。
  { key: 'ca', hostAbsolute: HOST_CA_SOURCE, containerFixed: HOST_CA_DEST, runCwdAllowed: false, readOnly: true },
]);

/** 允许当 run cwd 的 jail 子目录名（`home` / `projects` / `cache`）。 */
export const JAIL_RUN_CWD_HOST_SUFFIXES = Object.freeze(
  JAIL_MOUNTS.filter((m) => m.runCwdAllowed).map((m) => m.hostSuffix),
);

/** 按 key 取一条挂载描述。 */
export function jailMountByKey(key) {
  return JAIL_MOUNTS.find((m) => m.key === key) ?? null;
}

/**
 * 拼某个 jail 挂载点的**宿主绝对路径**（已 `path.resolve` 规范化）。
 * 段名走 `userSpaceDir`（#1216：宿主目录名 = `<fde_name>`，不再带 `fde-` 前缀）——与 `provisioner.buildJailBinds` 的
 * `hostRoot` 同源，两边拼出的宿主路径必须逐字相等（否则 skills 快照写到一个目录、bind 挂到另一个）。
 * @param {string} userSpaceRoot
 * @param {string} fdeName
 * @param {string} key 见 `JAIL_MOUNTS[].key`
 * @returns {string|null} 未知 key ⇒ null
 */
export function jailHostDir(userSpaceRoot, fdeName, key) {
  const mount = jailMountByKey(key);
  if (!mount) return null;
  // #1253：全局宿主源（如宿主 CA 库 `/etc/ssl/certs`）不在用户空间下，直接返回绝对源。
  if (typeof mount.hostAbsolute === 'string') return mount.hostAbsolute;
  return path.join(userSpaceDir(userSpaceRoot, fdeName), mount.hostSuffix);
}

/** 容器内目标路径（相对家目录的三类现拼；固定目标原样返回）。 */
function containerTarget(mount, home) {
  if (mount.containerFixed != null) return mount.containerFixed;
  return mount.containerFromHome ? `${home}/${mount.containerFromHome}` : home;
}

/**
 * 生成 provisioner 用的 `Binds` 字符串数组（单一真值：改这里 = 改挂载）。
 * @param {{ hostRoot: string, homeUser?: string }} opts hostRoot = `path.resolve(userSpaceRoot)/<fde>`
 * @returns {string[]} 形如 `<host>/home:/home/erix`
 */
export function buildJailBinds({ hostRoot, homeUser = DEFAULT_HOME_USER } = {}) {
  const home = `/home/${homeUser}`;
  return JAIL_MOUNTS.map((m) => {
    const ro = m.readOnly ? ':ro' : '';
    // #1253：全局宿主源用 `hostAbsolute` 原样（不拼 hostRoot）；其余仍相对 `<fde>/` 的 `hostSuffix`。
    const host = typeof m.hostAbsolute === 'string' ? m.hostAbsolute : `${hostRoot}/${m.hostSuffix}`;
    return `${host}:${containerTarget(m, home)}${ro}`;
  });
}
