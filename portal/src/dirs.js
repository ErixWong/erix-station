// P5 目录视图（docs/design/directory-as-project.md §4）：目录下拉 + 目录树的数据源。
// 依据：设计定稿 §2「项目列表 = DISTINCT cwd ∪ ~/projects/ 一级目录枚举」、§4（目录下拉带运行态
//       徽标、目录树懒展开单层）、§7 非目标（只读、不递归、不做任意路径手输）。
// 通道：portal 直读宿主机 bind mount <userSpaceRoot>/<fde>/projects/（零容器改动）；
//       running/queued_count 从 runs 聚合（cwd 匹配）。只读——本模块无任何写路径。

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CWD_RE, validateSessionCwd } from './sessions.js';
import { commitTempFile, commitTempFileNoClobber, writeTempFileFromStream } from './fsutil.js';
import { ownValue } from './dict.js'; // 查表只认自有属性（见 `dict.js#ownValue`）
// issue #1197 里程碑 2：FDE 用户空间目录名（#1216 起 = `<fde_name>`，不带 `fde-` 前缀；`fde-<fde_name>` 只是容器/网络名）与段名安全口径的**单一真值**。
// 本模块把 `<userSpaceRoot>/<fde>` 的两段拼接全部交给 `userSpaceDir`，不再各处各写 `path.join(root, fdeName, …)`；
// 目录名防护 `isSafeDirName` 也从这里**反向导入**（以前本模块自写一份，#1197 评审要求只留一份字面规则）。
import { userSpaceDir, isSafeDirName } from '../shared/user-space-dir.js';
// issue #1213 分页切片 3：目录列表改页码式（§1.3「页码式」）——复用共享 helpers，口径不另写一份。
import { parsePageNumber, parsePageSize, paginationOf } from './pagination.js';
export { userSpaceDir } from '../shared/user-space-dir.js';

export class DirError extends Error {
  constructor(code, message, { httpStatus = 400, details, retryable = false, en } = {}) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    // issue #803 S2-C：可选英文对（同 AdminError/HttpError/SessionError 口径）。`super(message)` 仍传中文原文，
    // http.js 的 pickMessage 按 locale 读 `err.en`，缺省照旧出中文——错误体形状、message 与 retryable 语义一字不动。
    this.en = en;
    // issue #472：**默认 false ⇒ 既有全部 DirError 的响应逐字节不变**，而 `upload_interrupted` 需要
    // 「重发即可」的语义。http.js 的 DirError 映射分支从硬编码 `false` 改成读这个字段（与 #261014
    // 的 LlmError 同一先例）——**没加新映射分支**，只是让已有的分支能读错误自带的值。
    this.retryable = retryable;
  }
}

/**
 * #1031：`notFoundHint` 的中文侧映射。既有调用点传的仍是英文词（'path' / 'directory' / 'file'，
 * 默认值见 `resolveJailedRoot` / `resolveJailedFile` / `resolveJailedDir`），中文 message 需要同口径的
 * 中文词 + '不存在'；英文腿仍用原串 `${notFoundHint} not found`（与既有英文文案逐字一致）。
 * 未知 hint 回落原词（不静默丢文案）。
 */
const NOT_FOUND_HINT_ZH = { path: '路径', directory: '目录', file: '文件' };

/** 目录面 404 的单一出口（#1031：文案双语；两处 `${notFoundHint} not found` 收在一处）。 */
function notFoundDirError(notFoundHint, options = {}) {
  // 只认自有属性：`'constructor'` / `'toString'` 这类名不能把中文文案变成一坨函数源码
  // （同一条纪律只解释一次，见 `dict.js#ownValue`）。
  const zh = ownValue(NOT_FOUND_HINT_ZH, notFoundHint, notFoundHint);
  return new DirError('not_found', `${zh}不存在`, { ...options, en: `${notFoundHint} not found` });
}

/**
 * 目录下拉是否列出该目录名：安全名（isSafeDirName，从 `shared/user-space-dir.js` 反向导入，
 * #1197 评审：目录名防护不再在本模块自写一份）+ 非隐藏（`.` 开头一律不列）。
 * 理由（design/directory-as-project.md §2 列表口径）：下拉是「项目选择器」而非文件管理器，
 * `~/projects/` 一级常出现工具自建目录——最典型是 pnpm 在无可写 HOME 时把内容寻址缓存
 * `.pnpm-store` 建到挂载根（数百 MB，码点还排在所有真实项目之前，直接顶掉第一项）。
 * 这类目录不可能被选为 cwd，列出来只是噪音。只影响**列表可见性**：已存在的
 * `~/projects/.xxx` 会话 cwd 仍可正常读写（validateSessionCwd / fileTree 不筛点开头）。
 */
function isListedDirName(name) {
  return isSafeDirName(name) && !name.startsWith('.');
}

/**
 * GET /api/dirs → `{ items: [{ name, cwd, running_count, queued_count }], pagination }`。
 * 枚举 ~/projects/ 一级目录（不存在则空列表，不 500——目录还没建过是正常态；
 * 隐藏目录不列，见 isListedDirName）；
 * 运行态聚合：runs JOIN chat_sessions 按 cwd 分组（queued = status 'queued'；
 * running = 'running' + 'cancelling'，与 sessions ACTIVE_RUN_STATES 同口径）。
 *
 * issue #1213 分页切片 3：形状从 `{ dirs }` 改成**页码式** `{ items, pagination }`（§1.3）：
 * `page` 从 1 开始（非法 ⇒ 1）、`page_size` 默认 10 / 上限 100（非法 ⇒ 10）；排序 `name ASC`（
 * 目录名字典序 = 稳定全序）；`total` = 枚举到的目录总数（同范围计数）；越界页 ⇒ 空 `items` + 真实元数据
 *（并在跑聚合查询前短路）。运行态聚合仍按用户全量算、只给当前页取徽标（口径与「只算当前页」等价）。
 */
export async function listApplications(pool, { userId, userSpaceRoot, fdeName, page, page_size, log = console } = {}) {
  if (!userSpaceRoot || !fdeName) throw new DirError('internal', 'userSpaceRoot/fde_name 缺失', { httpStatus: 500, en: 'userSpaceRoot/fde_name is missing' });
  const projectsRoot = path.join(userSpaceDir(userSpaceRoot, fdeName), 'projects');
  const safePage = parsePageNumber(page);
  const safePageSize = parsePageSize(page_size);

  let names = [];
  try {
    names = fs.readdirSync(projectsRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && isListedDirName(d.name))
      .map((d) => d.name)
      .sort();
  } catch (err) {
    if (err?.code === 'ENOENT') {
      // 目录未创建 = 尚无项目，正常空态（分页元数据照出）。
      return { items: [], pagination: paginationOf({ page: safePage, pageSize: safePageSize, total: 0 }) };
    }
    throw err;
  }

  const total = names.length;
  const pagination = paginationOf({ page: safePage, pageSize: safePageSize, total });
  // 越界页（含 total === 0）：不跑聚合查询，直接给空 items + 真实元数据。
  if (pagination.total_pages === 0 || safePage > pagination.total_pages) {
    return { items: [], pagination };
  }
  const pageNames = names.slice((safePage - 1) * safePageSize, safePage * safePageSize);

  // 运行态徽标：该用户全部非终态 run 按会话 cwd 聚合（cwd 匹配的才是本目录的活跃）。
  const counts = new Map(); // cwd -> { running, queued }
  try {
    const res = await pool.query(
      `SELECT s.cwd,
              count(*) FILTER (WHERE r.status IN ('running', 'cancelling')) AS running,
              count(*) FILTER (WHERE r.status = 'queued') AS queued
         FROM runs r
         JOIN chat_sessions s ON s.id = r.session_id
        WHERE s.user_id = $1
          AND r.status IN ('queued', 'running', 'cancelling')
        GROUP BY s.cwd`,
      [userId],
    );
    for (const row of res.rows ?? []) {
      if (row.cwd) counts.set(row.cwd, { running: Number(row.running) || 0, queued: Number(row.queued) || 0 });
    }
  } catch (err) {
    // 徽标是增强物不是关键路径：聚合失败（如旧 DB 无 cwd 列的错位部署）退化为 0，不阻断目录列表。
    log.warn?.(`[dirs] run-state aggregation failed, badges default to 0: ${String(err?.message ?? err)}`);
  }

  return {
    items: pageNames.map((name) => {
      const cwd = `~/projects/${name}`;
      const c = counts.get(cwd) ?? { running: 0, queued: 0 };
      return { name, cwd, running_count: c.running, queued_count: c.queued };
    }),
    pagination,
  };
}

/**
 * 牢笼根解析（issue #472 片 B：从 `fileTree` / `resolveJailedFile` **纯搬迁**出来的共用三段）：
 *   ① cwd 形态（`validateSessionCwd`）→ `root = <userSpaceRoot>/<fde>/projects/<name>`；
 *   ② 根必须真实存在且**不是 symlink、必须是目录**（否则 404 `not_found`）；
 *   ③ `path.resolve(root, relPath)` 之后的 containment（拒 `..` / 绝对路径逃逸）+ 逐段 `lstat`
 *      拒 symlink（防 bind mount 内用户自建 symlink 把 jail 外的内容泄漏进来，或把写入送出 jail）。
 *
 * 返回 `{ root, target, rel, project }`。⚠ **不保证 target 存在、也不保证类型**——那两件事由调用方
 * 按自己的语义决定（`fileTree` / `resolveJailedDir` 要目录，`resolveJailedFile` 要普通文件）。
 *
 * ⚠ 本函数是**评审 major 14 裁定「抽，不复制」**的产物，等价性的唯一判据：`portal/test/dirs.test.js`
 *   既有用例**一条不改**且全绿。为此两条既有路径各自的特判留在参数上（`requireConcreteRelPath`），
 *   而它们原本**不同的错误文案**用参数逐字保留（`notFoundHint` / `symlinkHint`）：
 *   不为了统一而改变既有行为（决策者红线）。
 */
function resolveJailedRoot({
  userSpaceRoot, fdeName, cwd, relPath,
  notFoundHint = 'path', symlinkHint = '列出', requireConcreteRelPath = false,
} = {}) {
  if (!userSpaceRoot || !fdeName) throw new DirError('internal', 'userSpaceRoot/fde_name 缺失', { httpStatus: 500, en: 'userSpaceRoot/fde_name is missing' });
  let safeCwd;
  try {
    safeCwd = validateSessionCwd(cwd); // 400 validation_failed（形态不合法 / . / ..）
  } catch (err) {
    // 统一本模块错误类型（http.js 对两种类型同口径映射，此处为模块内契约一致性）。
    if (err instanceof DirError) throw err;
    throw new DirError(err.code ?? 'validation_failed', err.message, {
      httpStatus: err.httpStatus ?? 400,
      details: err.details,
      en: err.en,
    });
  }
  const name = CWD_RE.exec(safeCwd)[1];
  const root = path.join(userSpaceDir(userSpaceRoot, fdeName), 'projects', name);

  // 根必须真实存在且不是 symlink（目录树只浏览已存在的目录；不存在 = 404）。
  let rootSt;
  try {
    rootSt = fs.lstatSync(root);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new DirError('not_found', '目录不存在', { httpStatus: 404, en: 'directory not found' });
    }
    throw err;
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new DirError('not_found', '目录不存在', { httpStatus: 404, en: 'directory not found' });
  }

  // `resolveJailedFile` 的特判（必须指向具体文件，不接受 '.' / 空）：位置与原实现逐字对齐（根校验之后）。
  if (requireConcreteRelPath && (typeof relPath !== 'string' || relPath.length === 0 || relPath === '.')) {
    throw new DirError('validation_failed', 'path 必须指向具体文件', { en: 'path must point to a specific file', details: { field: 'path' } });
  }
  const target = path.resolve(root, String(relPath ?? '.'));
  if (target !== root) {
    const relToRoot = path.relative(root, target);
    if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
      throw new DirError('validation_failed', 'path 不得逃逸目录根', { en: 'path must not escape the directory root', details: { field: 'path' } });
    }
  }

  // 逐段 lstat（不跟随 symlink）：已存在段任何一个是 symlink → 拒绝（**含最后一段**，同两侧既有口径）。
  const rel = path.relative(root, target);
  let cur = root;
  if (rel) {
    for (const seg of rel.split(path.sep)) {
      cur = path.join(cur, seg);
      let st;
      try {
        st = fs.lstatSync(cur);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          throw notFoundDirError(notFoundHint, { httpStatus: 404 });
        }
        throw err;
      }
      if (st.isSymbolicLink()) {
        throw new DirError('validation_failed', `path 含符号链接，拒绝${symlinkHint}`, { en: `path contains a symlink; refusing to ${symlinkHint}`, details: { field: 'path' } });
      }
      // issue #726 附带：工作台侧同 `resolveJailedUnderProjects` 收紧——路径段是
      // `.git` 且该段是目录 ⇒ 拒绝（git 元数据不泄给预览/树）。
      // `.gitignore` 这类同名前缀文件不受影响。
      // 列表侧与这条守卫是一对：`fileTree` 与 `fileTreeUnderProjects` 都不把 `.git` 目录列出来，
      // 否则树里就是一个**必然 400 的死节点**。守卫本身不许撤——它防的是直接传 `path` 的请求。
      if (seg === '.git' && st.isDirectory()) {
        throw new DirError('validation_failed', 'path 不得进入 .git 目录', {
          en: 'path must not enter the .git directory',
          details: { field: 'path' },
        });
      }
    }
  }
  return { root, target, rel, project: name };
}

/** `fileTree` 的页长默认值与上限（issue #1213；目录树懒展开一屏通常几十项，默认值给宽一点）。 */
const FILE_TREE_DEFAULT_LIMIT = 500;
const FILE_TREE_MAX_LIMIT = 2000;

/**
 * GET /api/files/tree?cwd=<相对cwd>&path=<相对路径>[&after=&limit=] → 单层目录列表
 * `{ entries: [{ name, type }], truncated, next_after }`。
 * 根 = cwd（必须解析后落在 ~/projects/<name> 内）；path 默认 '.'，只向下展开一级（懒加载，P6 前
 * 点击不处理）。路径穿越 / symlink 红线见 `resolveJailedRoot`（与 resolveJailedFile 同一条）；
 * 本函数只保留自己的语义：目标必须是目录，否则 400（文件点击是 P6 预览，不在树里）。
 * issue #1213 第一片：加上 keyset 分页（与 `fileTreeUnderProjects` 同一复合游标口径
 * `<rank>:<name>`，`rank` ∈ `d`|`f`），`limit` 默认 500、上限 2000，非法 `after` ⇒ 400
 * `validation_failed` + `details.field='after'`。
 * 过滤口径（#726 配套）：`isSafeDirName` + **不列 `.git` 目录**——与 `fileTreeUnderProjects` 同一口径：
 * 守卫 `resolveJailedRoot` 拒绝进入它，列出来就是一个必然 400 的死节点。`.git` 作为**文件**
 * （worktree / submodule 的 gitfile）仍列出。keyset 分页跑在过滤**之后**，故游标比较的集合就是
 * 可见集合：不漏项也不重发（包括旧客户端拿着 `after=d:.git` 回来的情形）。
 */
export async function fileTree({
  userSpaceRoot, fdeName, cwd, relPath = '.', after = null, limit = FILE_TREE_DEFAULT_LIMIT,
} = {}) {
  const { target } = resolveJailedRoot({
    userSpaceRoot, fdeName, cwd, relPath: relPath ?? '.', notFoundHint: 'path', symlinkHint: '列出',
  });

  const st = fs.lstatSync(target);
  if (!st.isDirectory()) {
    // 文件节点：树面板懒展开只列目录；文件点击是 P6 预览（本端点只回目录）。
    throw new DirError('validation_failed', 'path 必须是目录', { en: 'path must be a directory', details: { field: 'path' } });
  }

  const entries = [];
  for (const d of fs.readdirSync(target, { withFileTypes: true })) {
    if (!isSafeDirName(d.name)) continue;
    if (d.isDirectory()) {
      // 只排除 `.git` 目录（#726 的守卫对它是「拒绝进入」，列出来等于给面板一个必然 400 的死节点）。
      // 口径与 `fileTreeUnderProjects` 一致：其余点开头目录（`.github` / `.erix` / `.vscode`）照列。
      // `.git` 作为**文件**（worktree / submodule 的 gitfile）不受影响：守卫只拦目录。
      if (d.name === '.git') continue;
      entries.push({ name: d.name, type: 'dir' });
    } else if (d.isFile()) entries.push({ name: d.name, type: 'file' });
    // 其余类型（symlink/socket 等）不列出：树面板只认 dir/file，symlink 既不显示也不跟随。
  }
  // 确定性输出：目录在前、各按名称码点字典序（与 locale 无关，同快照字节级相同）。
  sortTreeEntries(entries);
  return pageTreeEntries(entries, {
    after, limit, defaultLimit: FILE_TREE_DEFAULT_LIMIT, maxLimit: FILE_TREE_MAX_LIMIT,
  });
}

/**
 * 牢笼解析（JSON 预览与流式通道共用）：三段红线见 `resolveJailedRoot`，本函数只保留自己的语义——
 * **目标必须是非 symlink 的普通文件**。命中即抛 DirError，成功返回 { target, rel, st, project }。
 */
export function resolveJailedFile({ userSpaceRoot, fdeName, cwd, relPath, notFoundHint = 'file' } = {}) {
  const { target, rel, project, root } = resolveJailedRoot({
    userSpaceRoot, fdeName, cwd, relPath, notFoundHint, symlinkHint: '读取', requireConcreteRelPath: true,
  });
  const st = fs.lstatSync(target);
  if (!st.isFile()) {
    throw new DirError('validation_failed', 'path 必须是文件', { en: 'path must be a file', details: { field: 'path' } });
  }
  // issue #726：额外返回 root（只增字段，既有字段不变）：调用方 openVerifiedFd
  // 需要它做 fd 真实路径的 containment 校验。
  return { target, rel, st, project, root };
}

/**
 * issue #727（管理台按 FDE 只读浏览项目文件）：以
 * `<userSpaceRoot>/<fde>/projects` 为根的牢笼解析。
 *
 * 与 `resolveJailedRoot` 的关系：**同一三条红线**（根必须真实存在且非
 * symlink、
 * containment 拒 `..`、逐段 `lstat` 拒 symlink），但**根不同**——管理台没有
 * 「已绑定的 cwd」这个概念，一个 FDE 的整棵 `~/projects/` 都要能浏览。
 * 故**不改** `resolveJailedRoot`（它的根必须是 `~/projects/<name>`，而它的
 * 既有等价性由 `dirs.test.js` 既有例锁定，评审 major 14）
 * ——这里是独立入口。
 *
 * 额外一条：路径段命中 `.git` 且该段是目录 ⇒ 400（git
 * 元数据不泄给管理台）。
 * `.gitignore` 这类同名前缀**文件**不受影响；工作台侧的同样收紧归 issue
 * #726。
 *
 * @returns {{root:string,target:string,rel:string}}
 */
export function resolveJailedUnderProjects({ userSpaceRoot, fdeName, relPath = '.' } = {}) {
  if (!userSpaceRoot || !fdeName) {
    throw new DirError('internal', 'userSpaceRoot/fde_name 缺失', { httpStatus: 500, en: 'userSpaceRoot/fde_name is missing' });
  }
  const root = path.join(userSpaceDir(userSpaceRoot, fdeName), 'projects');

  let rootSt;
  try {
    rootSt = fs.lstatSync(root);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new DirError('not_found', '目录不存在', { httpStatus: 404, en: 'directory not found' });
    }
    throw err;
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new DirError('not_found', '目录不存在', { httpStatus: 404, en: 'directory not found' });
  }

  // `..` 会被 `path.resolve` **词法消除**（`a/../b` → `b`），下面那次 containment
  // 单看「逃出根」拦不到它。这里逐段再查一遍：任何一段是 `..` 一律
  // 400。
  const raw = relPath == null || relPath === '' ? '.' : String(relPath);
  for (const seg of raw.split('/')) {
    if (seg === '..') {
      throw new DirError('validation_failed', 'path 不得逃逸目录根', {
        en: 'path must not escape the directory root',
        details: { field: 'path' },
      });
    }
  }

  const target = path.resolve(root, raw);
  if (target !== root) {
    const relToRoot = path.relative(root, target);
    if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
      throw new DirError('validation_failed', 'path 不得逃逸目录根', {
        en: 'path must not escape the directory root',
        details: { field: 'path' },
      });
    }
  }

  const rel = path.relative(root, target);
  let cur = root;
  if (rel) {
    for (const seg of rel.split(path.sep)) {
      cur = path.join(cur, seg);
      let st;
      try {
        st = fs.lstatSync(cur);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          // 与下面两条同形带 `details.field`：这是「路径」这一格的错，不是整页的错。
          throw new DirError('not_found', '路径不存在', {
            httpStatus: 404, details: { field: 'path' }, en: 'path not found',
          });
        }
        throw err;
      }
      if (st.isSymbolicLink()) {
        throw new DirError('validation_failed', 'path 含符号链接，拒绝读取', {
          en: 'path contains a symlink; refusing to read',
          details: { field: 'path' },
        });
      }
      // 只拦目录：`.gitignore` 这类同名前缀文件是可预览的正常项目文件。
      if (seg === '.git' && st.isDirectory()) {
        throw new DirError('validation_failed', 'path 不得进入 .git 目录', {
          en: 'path must not enter the .git directory',
          details: { field: 'path' },
        });
      }
    }
  }
  return { root, target, rel };
}

/**
 * 树条目排序（**单一真源**：`fileTree` 与 `fileTreeUnderProjects` 共用）：
 * 目录在前 + 各按名称码点字典序（与 locale 无关，同快照字节级相同）。
 * ⚠ 这个排序是 `pageTreeEntries` 的游标口径的前提（rank 主序 + name 次序）——两边不能分开写。
 */
function sortTreeEntries(entries) {
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  return entries;
}

/**
 * 已排序条目的 keyset 分页（issue #1213；`fileTree` 与 `fileTreeUnderProjects` 共用）。
 * `after` / `next_after` 都是复合游标 `<rank>:<name>`（见 `parseTreeCursor` / `treeRankOf`）。
 * 返回值形状：`{ entries, truncated, next_after }`，`truncated === false` 时 `next_after` 恒为 null。
 * ⚠ 调用方**必须**先把 entries 按 `sortTreeEntries` 排好（本函数不再排：顺序就是游标口径）。
 */
function pageTreeEntries(entries, { after, limit, defaultLimit, maxLimit }) {
  const n = Math.min(Math.max(Number(limit) || defaultLimit, 1), maxLimit);
  const cursor = after == null || after === '' ? null : parseTreeCursor(after);
  const candidates = cursor === null
    ? entries
    // (rank, name) 严格大于：与上面的排序同一个比较，翻页不漏整组文件也不重发。
    : entries.filter((e) => treeRankOf(e.type) > cursor.rank
      || (treeRankOf(e.type) === cursor.rank && e.name > cursor.name));
  const truncated = candidates.length > n;
  const page = candidates.slice(0, n);
  // 尾项游标与 `after` 同格式（带组序）：`truncated === false` 时仍给 null，客户端据此停翻页。
  const last = page.length > 0 ? page[page.length - 1] : null;
  return {
    entries: page,
    truncated,
    next_after: truncated && last ? `${treeRankOf(last.type)}:${last.name}` : null,
  };
}

/** 管理台项目文件树的 keyset 页大小上限（单层列得完为主，不是性能参数）。 */
const PROJECTS_TREE_MAX = 2000;

/**
 * 树游标的组序（`d` 目录 < `f` 文件）：**与下面的排序主键同一条**。
 * 游标必须携带它：排序是 dirs-first（type 主序），而只拿 name 比大小的游标会
 * 把「名字码点排在目录名之后」的那批文件整批跳过（复审 MAJOR 1）。UI 的「目录
 * 在前」语义要保留 ⇒ 游标改成复合键，而不是把排序降为纯 name。
 */
function treeRankOf(type) {
  return type === 'dir' ? 'd' : 'f';
}

/** 解 `after`（`<rank>:<name>`）；格式不对 ⇒ 400（不静默当首页：那会默默重复上一页）。 */
function parseTreeCursor(after) {
  const raw = String(after);
  const at = raw.indexOf(':');
  const rank = at > 0 ? raw.slice(0, at) : '';
  const name = raw.slice(at + 1); // name 里允许含 `:`（文件名合法），故只按首个冒号切
  if ((rank !== 'd' && rank !== 'f') || name === '') {
    throw new DirError('validation_failed', 'after 非法', { en: 'invalid after', details: { field: 'after' } });
  }
  return { rank, name };
}

/**
 * 管理台项目文件树（issue #727）：根 = `<userSpaceRoot>/<fde>/projects`，
 * 单层懒展开。
 * 排序与 `fileTree` 同一口径（目录在前 + 各按 name 码点字典序，与 locale
 * 无关）；
 * 额外跳过 `.git` 目录（与 `resolveJailedUnderProjects` 同一口径）。
 * keyset（**复合游标**）：`after` 与 `next_after` 都是 `<rank>:<name>`，`rank` ∈
 * `d`（目录）| `f`（文件）——与上面的排序主键同序，所以逐页翻到底的并集等于全量。
 * `truncated` = 过滤后候选仍多于 limit；`next_after` = 本页尾项的游标，
 * **`truncated === false` 时为 null**。
 */
export async function fileTreeUnderProjects(
  { userSpaceRoot, fdeName, relPath = '.', after = null, limit = 500 } = {},
) {
  const { target } = resolveJailedUnderProjects({
    userSpaceRoot, fdeName, relPath: relPath ?? '.',
  });
  const st = fs.lstatSync(target);
  if (!st.isDirectory()) {
    throw new DirError('validation_failed', 'path 必须是目录', { en: 'path must be a directory', details: { field: 'path' } });
  }

  const entries = [];
  for (const d of fs.readdirSync(target, { withFileTypes: true })) {
    if (!isSafeDirName(d.name)) continue;
    if (d.isDirectory()) {
      // 只排除 `.git`（元数据不泄给管理台，口径同 `resolveJailedUnderProjects` 与 #726）。
      // 其余点开头的目录**照常列出**：`.github/workflows`、`.erix`、`.vscode` 都是
      // 排查对象，藏起来只会让管理员看不到已经改了的工作流（复审 MINOR 3）。
      if (d.name === '.git') continue;
      entries.push({ name: d.name, type: 'dir' });
    } else if (d.isFile()) {
      entries.push({ name: d.name, type: 'file' });
    }
    // 其余类型（symlink/socket 等）不列：与 `fileTree` 一致，
    // 既不显示也不跟随。
  }
  sortTreeEntries(entries);

  return pageTreeEntries(entries, {
    after, limit, defaultLimit: 500, maxLimit: PROJECTS_TREE_MAX,
  });
}

/**
 * 上传目标目录（issue #472 片 B）：与 `resolveJailedFile` **同一条红线**（同一份 `resolveJailedRoot`），
 * 差别只有两点——目标**必须是目录**，且 `path` 允许 `'.'`（上传到项目根）。
 *
 * ⚠ 下面那次**最终 `lstatSync` 不是竞态防线**（复审 F2 改正原注释的说法）：
 *   - `resolveJailedRoot` 的逐段 `lstat` 循环**已经覆盖最后一段**，最终 symlink 在那一步就被拒；
 *   - 而且这两次检查之间**没有 `await`** ⇒ 原注释讲的「校验之后、打开 temp 之前的窗口」在这里
 *     **根本不存在**。实测：删掉 symlink 那三行，`file-upload` + `http-upload` 38 条全绿（B-7② 不红）。
 * 保留它的理由是**纵深防御 + 便宜**（写入方向的红线比读取更硬，同一份字节自己再看一眼不亏），
 * **不是**「它在挡一个窗口」。真正的竞态窗口在 `receiveUpload` 里 `await writeTempFileFromStream(...)`
 * 那一段（时间尺度 = 整条 body 的传输时长），由**提交点**兜住：不覆盖走 `commitTempFileNoClobber`
 * 的 `EEXIST` ⇒ 409；覆盖走 `rename`（只替换链接本身，不会顺链接写到 jail 外；目标在那段窗口里
 * 变成目录的情形见下面的 `EISDIR`/`ENOTEMPTY` 映射）。
 * 本函数实际承担的就两条语义：不存在 ⇒ 404、不是目录 ⇒ 400。
 *
 * 返回 `{ dir, rel, root, project }`：`dir` 是可直接 `path.join(dir, name)` 的绝对目录。
 */
export function resolveJailedDir({ userSpaceRoot, fdeName, cwd, relPath = '.', notFoundHint = 'directory' } = {}) {
  const { root, target, rel, project } = resolveJailedRoot({
    userSpaceRoot, fdeName, cwd, relPath, notFoundHint, symlinkHint: '写入',
  });
  let st;
  try {
    st = fs.lstatSync(target);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw notFoundDirError(notFoundHint, { httpStatus: 404 });
    }
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new DirError('validation_failed', 'path 含符号链接，拒绝写入', { en: 'path contains a symlink; refusing to write', details: { field: 'path' } });
  }
  if (!st.isDirectory()) {
    throw new DirError('validation_failed', 'path 必须是目录', { en: 'path must be a directory', details: { field: 'path' } });
  }
  return { dir: target, rel, root, project };
}

/**
 * 上传名形态（issue #472 片 B）：复用 `isSafeDirName` 的口径（拒空 / . / .. / `/` / 控制符含 NUL），
 * 再加一条 **UTF-8 字节数 ≤ 255**（不是字符数）：ext4 的单段上限是 255 **字节**，按字符数算会让
 * 中文名（3 字节/字）在 86 字就撞 ENAMETOOLONG，而 300 个 ASCII 字符本应合法。超限 / 形态非法
 * 一律 400 `validation_failed` + `details.field='name'`。
 */
function assertSafeUploadName(name) {
  if (!isSafeDirName(name)) {
    throw new DirError('validation_failed', 'name 不是合法文件名', { en: 'name is not a valid file name', details: { field: 'name' } });
  }
  if (Buffer.byteLength(name, 'utf8') > UPLOAD_NAME_MAX_BYTES) {
    throw new DirError('validation_failed', `name 超过 ${UPLOAD_NAME_MAX_BYTES} 字节`, {
      en: `name exceeds ${UPLOAD_NAME_MAX_BYTES} bytes`,
      details: { field: 'name', max_bytes: UPLOAD_NAME_MAX_BYTES },
    });
  }
}

/** 文件名单段字节上限（= ext4 的 NAME_MAX）。 */
export const UPLOAD_NAME_MAX_BYTES = 255;

/**
 * 上传落盘的文件 mode（issue #472）：0660 = 属主可写 + **同组可写**。
 * 口径来源：docs/design/user-space.md §6.2（组写位由属组 fdeGid + umask 达成，不靠 setgid）——
 * 上传的文件必须能被容器内的 agent（uid=fdeUid，主组=fdeGid）继续改，所以**组写位不能缺**。
 */
export const UPLOAD_FILE_MODE = 0o660;

/**
 * 把请求流写成 jail 内的一个文件（issue #472 片 B 的入向通道）。**不把 body 读进内存**
 * （评审 blocker 5：32MiB × 并发 = portal OOM = 全平台挂），也**不靠「先 lstat 再 rename」**
 * （评审 blocker 4：两步之间目标可被 agent 创建 ⇒ 静默覆盖）。
 *
 * 顺序即判据（a→f，a–c 全在打开 temp 之前 ⇒ 无效请求不必先把 body 收完）：
 *   a. `resolveJailedDir` → `dir`（目录不存在 404 / 越界 400 / symlink 段 400）
 *   b. `name` 形态（见 `assertSafeUploadName`）
 *   c. `target = dir/name` 的 `lstat`：symlink ⇒ 400（**无论 overwrite**，否则拿覆盖当借口改写
 *      jail 外的文件）；目录 ⇒ 400；存在且 `!overwrite` ⇒ 409 `file_exists`（**快速路径**，
 *      不是安全依据：真正的判据在 e）
 *   d. `writeTempFileFromStream`（逐 chunk 落 temp + 属主 + 0660 + fsync；超限/断流自己清 temp）
 *   e. 提交：`overwrite` ⇒ `commitTempFile`（rename，原子替换；目标在 d 期间变成目录时
 *      `rename` 抛 `EISDIR`/`ENOTEMPTY` ⇒ 一并映射成 409 `file_exists`，不是 500，复审 F3）；
 *      否则 `commitTempFileNoClobber`，返回 `false` ⇒ 409 `file_exists`（**这一条才是 no-clobber 的保证**）
 *   f. 返回 `{ path, bytes, overwritten }`（`path` 是相对 jail 根的路径，与 fileTree/预览同口径）
 *
 * 抛 `DirError`：`file_exists` 409 / `validation_failed` 400 / `not_found` 404 /
 * `file_too_large` 413 / `upload_interrupted` 400（retryable）。任何失败路径都不留 `.tmp` 残骸。
 * ⚠ `upload_disabled`（403）不在这里——那是能力位判定，属 handler（http.js）。
 *
 * @param uid/gid 落盘属主（portal 以 root 写，必须 chown 给 fdeUid/fdeGid，否则 agent 改不动）。
 *        **两者都要传**：`fchown(fd, uid, -1)` 会留下 gid=0（root 组），见 fsutil.ensureDirSafe 的长注。
 */
export async function receiveUpload({
  userSpaceRoot, fdeName, cwd, relPath = '.', name, stream, maxBytes, overwrite = false, uid = null, gid = null,
} = {}) {
  // a. 目录牢笼（先于一切：越界/不存在的目录不值得为此收 body）。
  const { dir, rel } = resolveJailedDir({ userSpaceRoot, fdeName, cwd, relPath });
  // b. 名字形态。
  assertSafeUploadName(name);
  const target = path.join(dir, name);
  const relPathOut = rel ? path.join(rel, name) : name;

  // c. 快速路径（**不是** no-clobber 的依据，见 e）。
  let existing = null;
  try {
    existing = fs.lstatSync(target);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (existing) {
    // 最终 symlink 一律拒，**与 overwrite 无关**：目标是 symlink 时 rename 换的是链接本身，
    // 而 lstat 之后到写入之前它还可能被换成指向 jail 外的东西 ⇒ 覆盖语义保不住 jail。
    if (existing.isSymbolicLink()) {
      throw new DirError('validation_failed', '目标是符号链接，拒绝写入', { en: 'the target is a symlink; refusing to write', details: { field: 'name' } });
    }
    if (existing.isDirectory()) {
      throw new DirError('validation_failed', '目标是一个目录，不能当文件写', { en: 'the target is a directory and cannot be written as a file', details: { field: 'name' } });
    }
    if (!overwrite) {
      throw new DirError('file_exists', '目标文件已存在', { httpStatus: 409, details: { path: relPathOut }, en: 'the target file already exists' });
    }
  }

  // d. 流式落 temp（属主/0660/fsync 全在 fsutil 里，与平台其余原子写同一口径）。
  let tmp;
  let bytes;
  try {
    ({ tmp, bytes } = await writeTempFileFromStream(target, stream, { maxBytes, mode: UPLOAD_FILE_MODE, uid, gid, root: dir }));
  } catch (err) {
    if (err?.code === 'upload_too_large') {
      throw new DirError('file_too_large', `上传超过上限（${err.maxBytes} 字节）`, {
        en: `the upload exceeds the limit (${err.maxBytes} bytes)`,
        httpStatus: 413,
        details: { max_bytes: err.maxBytes, bytes: err.bytes },
      });
    }
    if (err?.code === 'upload_interrupted') {
      throw new DirError('upload_interrupted', '上传在传输完成前中断', {
        en: 'the upload was interrupted before the transfer completed',
        httpStatus: 400,
        retryable: true,
        details: { bytes: err.bytes },
      });
    }
    throw err;
  }

  // e. 提交点。
  let overwritten = false;
  if (overwrite) {
    // rename 原子替换（目标是 symlink 已在 c 拒掉，不会替换成链接本身而逃逸）。
    // fsyncDir 失败（返回 false）不改响应：内容已提交，报失败会让用户重传覆盖掉自己的新内容。
    // ⚠ 复审 F3：目标可能在 d 的 `await`（整条 body 的传输时长）里被**换成目录** ——
    // 用户传 X 的同时 agent 建了目录 X，这是用户可触发的形状。`rename` 把普通文件换到目录上抛
    // `EISDIR`（空目录另有 `ENOTEMPTY`），不接住就落到通用分支 ⇒ **500**，把「目标被占了」报成
    // 服务端故障。这里映射成与 c 同一个语义 **409 `file_exists`**（前端的处理本来就是「问用户要不要
    // 覆盖」，这里的答案是「覆盖不了，那是个目录」⇒ 换名）。temp 必须清掉：全函数不变量是
    // 「任何失败路径不留 `.tmp`」。
    try {
      commitTempFile(tmp, target, { root: dir });
    } catch (err) {
      if (err?.code === 'EISDIR' || err?.code === 'ENOTEMPTY') {
        try { fs.unlinkSync(tmp); } catch {}
        throw new DirError('file_exists', '目标在传输期间变成了目录，无法覆盖', {
          en: 'the target became a directory during the transfer and cannot be overwritten',
          httpStatus: 409, details: { path: relPathOut, reason: 'target_is_dir' },
        });
      }
      throw err;
    }
    overwritten = true;
  } else if (!commitTempFileNoClobber(tmp, target, { root: dir })) {
    // d 与 e 之间目标被别人（agent / 另一个上传）创建了 ⇒ 与 c 同一个码，调用方不必区分。
    throw new DirError('file_exists', '目标文件已存在（提交点竞态）', { httpStatus: 409, details: { path: relPathOut }, en: 'the target file already exists (commit-point race)' });
  }

  // f. DTO（docs/api/portal.md §4.14）。
  return { path: relPathOut, bytes, overwritten };
}

/**
 * GET /api/file?cwd=<相对cwd>&path=<相对路径> → 单文件只读预览 { name, path, kind, data }。
 * P6（issue #84）文件面板点击预览第一版：文本/Markdown/图片；git 变更标记与 run 终态
 * 刷新不在本版范围。
 * 牢笼校验见 resolveJailedFile（与 fileTree 同口径，安全红线）。
 * 大小上限 FILE_PREVIEW_MAX_BYTES（超限 413 报错不截断）；非图片按「前 8KB 嗅探 NUL 字节」
 * 判二进制，二进制明确拒绝（不猜测解码乱码）——415/413 同时被 #366 P0 埋点计数（http.js 接线）。
 */
export async function readFilePreview(
  { userSpaceRoot, fdeName, cwd, relPath, rootKind = 'project' } = {},
) {
  // rootKind（issue #727）：'project' 缺省 = 工作台旧行为；'projects' =
  // 管理台的根。
  const { target, rel, root } = resolvePreviewFile({
    userSpaceRoot, fdeName, cwd, relPath, rootKind,
  });
  // issue #726 TOCTOU：校验对象与打开对象必须是同一个 fd。顺序：
  // 开 fd → 校验 realpath → stat → 大小闸 → 读。不再对字符串路径重开。
  const { fh } = await openVerifiedFd({ target, root });
  try {
    const st = await fh.stat();
    if (st.size > FILE_PREVIEW_MAX_BYTES) {
      throw new DirError('file_too_large', `文件超过预览上限（${Math.floor(FILE_PREVIEW_MAX_BYTES / 1024 / 1024)}MB）`, {
        en: `the file exceeds the preview limit (${Math.floor(FILE_PREVIEW_MAX_BYTES / 1024 / 1024)}MB)`,
        httpStatus: 413,
      });
    }

    const ext = path.extname(target).toLowerCase();
    const buf = await fh.readFile();
    const mime = IMAGE_MIME[ext];
    if (mime) {
      // 图片：base64 data URL（SVG 经 <img> 加载不执行脚本，安全口径与浏览器一致）。
      return { name: path.basename(target), path: rel, kind: 'image', data: `data:${mime};base64,${buf.toString('base64')}` };
    }
    // 非图片：前 8KB NUL 嗅探判二进制（UTF-8 文本不可能含 NUL；二进制不猜测解码）。
    const head = buf.subarray(0, 8192);
    if (head.includes(0)) {
      throw new DirError('unsupported_file_type', '二进制文件不支持预览', { httpStatus: 415, en: 'binary file preview is not supported' });
    }
    return { name: path.basename(target), path: rel, kind: 'text', data: buf.toString('utf8') };
  } finally {
    // #726：预览读的就是那个已校验的 fd；关闭幂等——已关再关（EBADF）是
    // 合法竞态，吞掉。
    try { await fh.close(); } catch { /* 已关（EBADF）：幂等语义 */ }
  }
}

/**
 * 单文件预览 / 流式两条通道的牢笼入口（issue #727）：按 `rootKind` 选根，
 * **文件类型红线相同**（必须是非 symlink 普通文件）。缺省 `'project'`
 * 走原来的
 * `resolveJailedFile`（调用与参数逐字不变 ⇒ 工作台侧行为逐字节不变）；
 * `'projects'` 走 `resolveJailedUnderProjects`（根 = `~/projects`，管理台没有
 * 已绑定的 cwd）。**不复制**预览/流式实现：两条通道共用上面那一份。
 */
function resolvePreviewFile({ userSpaceRoot, fdeName, cwd, relPath, rootKind = 'project' } = {}) {
  if (rootKind === 'projects') {
    const { target, rel, root } = resolveJailedUnderProjects({ userSpaceRoot, fdeName, relPath });
    const st = fs.lstatSync(target);
    if (!st.isFile()) {
      throw new DirError('validation_failed', 'path 必须是文件', {
        en: 'path must be a file',
        details: { field: 'path' },
      });
    }
    // issue #726：额外返回 root（管理台那条根），供 openVerifiedFd 做 fd containment。
    return { target, rel, st, root };
  }
  return resolveJailedFile({ userSpaceRoot, fdeName, cwd, relPath });
}

/**
 * issue #726 TOCTOU 修复的核心助手：**校验对象与打开对象必须是同一个 fd**。
 * 按路径 open 之后，用 /proc/self/fd/<n> 反查该 fd 真实指向的路径
 * （readlink 会解析掉 symlink），再对它做 containment。这样即使攻击者在
 * 字符串校验之后用 rename(2) 把 target 换成指向 jail 外的 symlink，open
 * 跟随到的也是那个外部文件，readlink 会暴露它 ⇒ 拒绝。
 * ENOENT（竞态：字符串校验后文件被删）映射成既有 404 `not_found`，不新造错误码。
 * @returns {Promise<{fh:object, real:string}>} 调用方负责用完后关闭 fh。
 */
async function openVerifiedFd({ target, root } = {}) {
  let fh;
  try {
    fh = await fsp.open(target, 'r');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new DirError('not_found', '路径不存在', {
        httpStatus: 404, details: { field: 'path' }, en: 'path not found',
      });
    }
    throw err;
  }
  let real;
  try {
    // Linux：/proc/self/fd/<n> 是指向 fd 真实 inode 的符号链接。
    real = await fsp.readlink(`/proc/self/fd/${fh.fd}`);
  } catch (err) {
    await fh.close();
    if (err?.code === 'ENOENT') {
      throw new DirError('not_found', '路径不存在', {
        httpStatus: 404, details: { field: 'path' }, en: 'path not found',
      });
    }
    throw err;
  }
  const relToReal = path.relative(path.resolve(root), real);
  if (relToReal.startsWith('..') || path.isAbsolute(relToReal)) {
    await fh.close();
    throw new DirError('validation_failed', 'path 越出目录根，拒绝读取', {
      en: 'path is outside the directory root; refusing to read',
      details: { field: 'path' },
    });
  }
  return { fh, real };
}

/** 预览单文件大小上限（P6 issue #84）：超限报错而非截断，防误点大文件把 portal 内存打爆。 */
export const FILE_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

/**
 * 流式通道单文件上限（#366 P0）：不读进内存（createReadStream），上限只是护栏
 * （防百 GB 级误点堵带宽）；比 JSON 预览的 2MB 宽两个量级——大 PDF/视频的合法体积。
 */
export const FILE_STREAM_MAX_BYTES = 512 * 1024 * 1024;

/** 图片扩展名 → data URL MIME（图片走 base64 data URL，前端 <img> 直接渲染，零新端点）。 */
const IMAGE_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
};

/**
 * 可内联的位图 MIME（#771）：STREAM_MIME 只显式继承这一份，
 * **不**整体继承 IMAGE_MIME。为什么 SVG 不在这里：SVG 是**活动内容**
 * （内嵌 <script> / onload / foreignObject），和下面红线里的 .html
 * 是同一条——以 image/svg+xml 作顶层文档同源直出时，脚本就在 portal
 * 源里执行（预览即 XSS，issue #771）。SVG 仍留在 IMAGE_MIME：JSON 通道
 * 回 data URL，前端塞进 <img src> 渲染，<img> 里的 SVG 不执行脚本，安全。
 * 为什么用显式清单而不是 `{ ...IMAGE_MIME }` 之后再
 * `delete STREAM_MIME['.svg']`：显式清单让「能内联的格式」在定义处一眼
 * 看全，且漂移方向安全——以后往 IMAGE_MIME 加新格式，默认落
 * octet-stream + attachment（要内联必须在这里显式加一行）；delete 写法
 * 会反过来默认放行。
 */
const STREAM_INLINE_IMAGE_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
};

/**
 * 流式通道响应 MIME（#366 P0，浏览器原生可渲集）。红线：没有活动内容
 * ——工作区里的 .html 若以 text/html 同源直出、.svg 若以 image/svg+xml
 * 内联直出，脚本都在 portal 源里执行（预览即 XSS，#771 补的正是 SVG
 * 这一半）；一律降级为下载。
 * 未知扩展名 → application/octet-stream（浏览器存盘，不猜）。
 */
const STREAM_MIME = {
  ...STREAM_INLINE_IMAGE_MIME,
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.m4v': 'video/x-m4v', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
};

/** 流式通道取 MIME：图片/PDF/音视频命中白名单，其余 octet-stream（存盘不执行）。 */
export function streamMimeFor(target) {
  return STREAM_MIME[path.extname(String(target)).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * 单 Range 解析（#366 P0，视频 seek / pdf.js 分段加载的硬前置）。
 * 支持 `bytes=a-b` / `bytes=a-` / `bytes=-N`（后缀长）；多 Range、非法格式一律当无 Range
 * （整身 200，宽容降级）。不可满足（起点 ≥ 大小）是 Range 语义错误 → 416，与「没发 Range」
 * 不同类，不可降级。
 * @returns {{status:'ok',start:number,end:number}|{status:'unsatisfiable'}|{status:'none'}|null}
 */
export function parseSingleRange(header, size) {
  if (typeof header !== 'string' || !header) return { status: 'none' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return { status: 'none' };
  if (size === 0) return { status: 'unsatisfiable' };
  if (m[1] === '') {
    const n = Number(m[2]);
    if (!Number.isSafeInteger(n) || n <= 0) return { status: 'none' };
    return { status: 'ok', start: Math.max(size - n, 0), end: size - 1 };
  }
  const start = Number(m[1]);
  if (!Number.isSafeInteger(start) || start >= size) return { status: 'unsatisfiable' };
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  return { status: 'ok', start, end };
}

/**
 * 流式打开通道（#366 P0）：牢笼同 JSON 预览，但不嗅探类型、不读进内存，返回
 * { name, path, rel, size, mime, status(200|206), headers, stream }（headers 给 http 层原样
 * writeHead；stream 为 null 时是 416，headers 带 Content-Range）。download=true →
 * attachment（「下载」按钮的出口）；否则媒体白名单内 inline、其余（octet-stream）强制
 * attachment（红线：同源未知字节流不给 inline）。无 Range ⇒ 整身 200。
 */
export async function openFileStream({
  userSpaceRoot, fdeName, cwd, relPath, range = null, disposition = 'inline', rootKind = 'project',
} = {}) {
  // rootKind 同 readFilePreview（#727）：缺省 'project' ⇒
  // 下方逻辑与旧版逐字节等价。
  const { target, rel, st, root } = resolvePreviewFile({
    userSpaceRoot, fdeName, cwd, relPath, rootKind,
  });
  if (st.size > FILE_STREAM_MAX_BYTES) {
    throw new DirError('file_too_large', `文件超过流式上限（${Math.floor(FILE_STREAM_MAX_BYTES / 1024 / 1024)}MB）`, {
      en: `the file exceeds the stream limit (${Math.floor(FILE_STREAM_MAX_BYTES / 1024 / 1024)}MB)`,
      httpStatus: 413,
    });
  }
  const name = path.basename(target);
  const mime = streamMimeFor(target);
  // inline 资格：媒体白名单命中才 inline；octet-stream 未知型强制 attachment，
  // 除非调用方明确要求 attachment（disposition='attachment'）。
  const effective = disposition === 'download' || mime === 'application/octet-stream' ? 'attachment' : 'inline';
  const headers = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    // 纵深防御（#771）：白名单外是 application/octet-stream，nosniff 挡住
    // 浏览器把它嗅探成可执行文档（老浏览器会按内容猜类型，
    // 然后当作同源文档跑）。
    'X-Content-Type-Options': 'nosniff',
    'Content-Disposition': `${effective}; filename="${sanitizeFilename(name)}"`,
  };
  const parsed = parseSingleRange(range, st.size);
  if (parsed?.status === 'unsatisfiable') {
    return {
      name, path: rel, rel, size: st.size, mime, status: 416, stream: null,
      headers: { ...headers, 'Content-Range': `bytes */${st.size}` },
    };
  }
  const { start, end } = parsed?.status === 'ok' ? parsed : { start: 0, end: st.size - 1 };
  const length = st.size === 0 ? 0 : end - start + 1;
  if (parsed?.status === 'ok') {
    headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`;
  }
  headers['Content-Length'] = String(length);
  // issue #726 TOCTOU：校验对象与打开对象必须是同一个 fd（不是字符串路径）。
  // 416 分支已在上方提前 return（不开 fd）；这里只为真要开流的请求开 fd。
  const { fh } = await openVerifiedFd({ target, root });
  const status = parsed?.status === 'ok' ? 206 : 200;
  // 所有权标记：true ⇒ fd 仍由 FileHandle（本函数）负责；移交后置 false，
  // 此后唯一关闭者是流：只有一个主体，不再有手工 close/error/end 出口。
  let ownsFd = true;
  try {
    if (length === 0) {
      // 空文件/退化 Range：不开流，由 finally 立即关 fd（200/416 不变）。
      return { name, path: rel, rel, size: st.size, mime, status, headers, stream: null };
    }
    // fd 交给 **FileHandle 自己的**流工厂，不再交裸 fd 号：谁开谁关。
    // Node 22 内部语义（node --expose-internals 实测 internal/fs 源码）：
    //   FileHandle.prototype.createReadStream(o) ===
    //     new ReadStream(undefined, { ...o, fd: this })   // fd 传的是 handle 本体
    //   importFd() 的 FileHandle 分支：stream[kFs] = FileHandleOperations(handle);
    //     handle[kRef](); handle.on('close', stream.close)
    //   FileHandleOperations.close = (fd, cb) => { handle[kUnref]();
    //     handle.close().then(() => cb(), cb) }
    // ⇒ end / error / 提前 destroy 三条路都走 **FileHandle.close()**（Node 缓存
    // kClosePromise ⇒ 幂等），并 kUnref 解除 GC finalizer：关闭恰好发生一次，
    // 且 handle 内部状态同步，不会再拿旧 fd 号去关第二下。
    // 裸 fd 号的反证是 Node 自己的注释（同文件 importFd 的 number 分支）：
    //   "we must keep our fingers crossed that the descriptor won't get closed,
    //    or worse, replaced with another one"（nodejs/node#35862）
    // ⇒ 两个对象各自拥有同一号时，流 destroy 关一次 + finalizer 再关一次，
    // 可能踩到已被别的 open 复用的号：这就是 #727-5b 只在 CI 现形的
    // unhandled EBADF。实测证据见 test/preview-jail-toctou.test.js：读完 /
    // 未读完就 destroy / 连续 200 次开+destroy 三种形态下 /proc/self/fd 计数
    // 均回到基线且无 unhandled ⇒ autoClose:true 已足够，无需手工兜底。
    const stream = fh.createReadStream({ start, end, autoClose: true });
    ownsFd = false;
    return { name, path: rel, rel, size: st.size, mime, status, headers, stream };
  } finally {
    if (ownsFd) {
      // 未把 fd 移交给流（空文件/退化 Range/开流前抛错）：本函数立即关；
      // 已关再关是合法竞态，EBADF 吞掉。
      try { await fh.close(); } catch { /* 已关（EBADF）：幂等语义 */ }
    }
  }
}

/** Content-Disposition filename 净化：去引号/反斜杠/控制符/分号，防头注入与断句。 */
function sanitizeFilename(name) {
  return String(name).replace(/["\\;\x00-\x1f\x7f]/g, '_').slice(0, 200);
}
