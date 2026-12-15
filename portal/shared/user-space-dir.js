/**
 * issue #1197 里程碑 2：**用户空间 FDE 目录名单一真值**（宿主侧与 portal 容器内路径同路径）。
 *
 * 裁决（用户拍板，勿重开辩论）：
 *   1. 每个容器在宿主 `/docker/` 下有自己的目录；用户空间根 = `/docker`（不再是自造的 `/srv/erix/users`）。
 *   2. `/srv` 顶层命名空间整体废除（宿主侧与容器侧都不再用）。
 *   3. **每个 FDE 的目录名 = 容器名 = `fde-<fde_name>`**（例：宿主 `/docker/fde-alice/{home,projects,cache,platform}`）。
 *      容器内该工位的 HOME 仍是 `/home/<user>`（这条不变，本模块只管宿主/根侧的段名）。
 *
 * 为什么收成这一个 helper：历史上「`<userSpaceRoot>/<fde>/...`」的拼接**散在五处**
 * （`dirs.js` / `provisioner.js` / `market.js` / `sessions.js` / `macro-scheduled.js`，另加
 * `materializer.js` 的 hostPath/stale、`delegation.js`、`git-credential.js`、`gitlight.js`、
 * `shared/jail-mounts.js` 的 `jailHostDir`）。任何一处漏加 `fde-` 前缀 = 该处指向另一个目录，
 * 症状要等到真开户 / 真物化才现（挂载建在 `fde-alice`、materializer 却往 `alice` 写）。
 * 所以前缀**只在这里出现一次**，其余一律 `userSpaceDir(root, fde) + 子路径`。
 *
 * ⚠ 段名安全口径以本模块的 `isSafeDirName` 为**单一真值**（空串 / `.` / `..` / 含 `/` / 控制字符 → 拒）。
 *   过去这个判断在 `dirs.js` 里有一份副本；现已移到此处并由 `dirs.js` **反向导入**，只留一份字面规则。
 *   `..` 被拒（不再退化成 `<root>` 的父目录），空串被拒——与 `validateFdeName` 同源收紧。
 */
import path from 'node:path';

/** FDE 目录名前缀 = 容器名前缀（`provisioner.js` 的容器名 `fde-<fde_name>` 同一口径）。 */
export const FDE_DIR_PREFIX = 'fde-';

/**
 * 段名安全口径的**单一真值**（issue #1197 评审：原为 `dirs.js#isSafeDirName` 的副本，现移到此处）。
 * 空串 / `.` / `..` / 含 `/` / 控制字符（含 NUL）→ 拒。`dirs.js`（目录名防护）与 `userSpaceDir`（FDE 段名）
 * 共用此一份实现，不再有两份字面规则漂移的风险。
 */
export function isSafeDirName(name) {
  return typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..'
    && !name.includes('/') && !/[\x00-\x1f\x7f]/.test(name);
}

/**
 * 拼某个 FDE 用户空间的**目录绝对路径**（宿主侧与 portal 容器内路径同路径，materializer 不做路径翻译）。
 *
 *   `userSpaceDir('/docker', 'alice')` → `/docker/fde-alice`
 *   `userSpaceDir('/docker', 'fde-alice')` → `/docker/fde-fde-alice`（目录名 = 容器名，恒等式）
 *
 * @param {string} root 用户空间根（缺省部署 = `/docker`）
 * @param {string} fdeName FDE 名（`fde_name`，未加前缀）
 * @returns {string} `path.resolve(root)/<fde-前缀><fdeName>`
 * @throws 名为 `validation_failed`/400 的错误：root 空 / 段名不合法（`..`、空串、含 `/`、控制字符）
 */
export function userSpaceDir(root, fdeName) {
  if (typeof root !== 'string' || root.length === 0) {
    const err = new Error('userSpaceRoot 未配置');
    err.code = 'internal';
    err.httpStatus = 500;
    throw err;
  }
  if (!isSafeDirName(fdeName)) {
    const err = new Error(`fde_name 不合法，无法确定用户空间目录：${JSON.stringify(fdeName)}`);
    err.code = 'validation_failed';
    err.httpStatus = 400;
    err.details = { field: 'fde_name', fde_name: fdeName };
    throw err;
  }
  return path.resolve(root, FDE_DIR_PREFIX + fdeName);
}
