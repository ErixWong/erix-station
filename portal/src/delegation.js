// 子 run（delegation）读侧（契约 `docs/api/portal.md` §4.4c、设计 `docs/design/subagent-sessions.md` §16、工单 `P2-WORKORDER.md`）。
// **只读**：本模块一个写盘动作都没有。
//
// 数据源是 **DB**（issue #270101-01，本单）：与 delegate 工具控制面（`subagent-control.js`，#1304 T11a）对齐。
//   · 子身份与归属：`chat_sessions`（`kind='subagent'` 且 `parent_session_id = <本会话>`）× `runs`；
//     作用域按**父会话**而非父 run ⇒ 同会话的后续 run 能跨 run 看到本会话派出的全部子。
//   · 账本/正文：`transcript_rounds`（`transcript_key = 子会话 uuid`，`ORDER BY round, append_seq`）。
//   · 名册 state / resultTruncated / termination：走共享叶子模块 `subagent-roster.js` 的 `stateFromDb` /
//     `rosterRecordFromDb`（与工具控制面逐字同一映射）。
//
// ⚠ 引擎侧 `withLedgerMirror` 的**文件镜像写**暂留（runner 未改，另单再删）；本模块从此**不再读那些文件**。
// 旧的 `delegationRoot` / `rosterDir` / `transcriptPath` / `nodeFs` 等文件路径 helper 仍导出（供旧断言/其他面），
// 但两个 GET 端点已不碰盘。旧数据（本单之前出生、无 `chat_sessions` 子会话行的子）在 DB 版直接 `not_found`
// ——与 T11a 同口径的已知缺口（文档 §4.4c 已记）。
//
// 红线（`portal/test/delegation.test.js`）：
//   1. **归属不泄露存在性**：session 属主 / 父 run 属于该 session 的校验仍走 `resolveScope` 一族，
//      404 先于 400；子会话必须 `kind='subagent' AND parent_session_id = sessionId`，跨会话子不可见。
//   2. **成本**：`hasTranscript` 用一条 `= ANY(page 子会话)` 的存在性聚合（不读正文）；activity 只为本页
//      **活态**子读 `transcript_rounds`；终态子 activity 零账本读；账本 > 8 MiB ⇒ 抽屉 413 / 面板降级不 500；
//      切尾必须在**投影之后**（先折再切）。
//
// 红线补充（与上面两条同族）：
//   3. **形状闸仍在**：`parentRunId` 必为 uuid（`PARENT_RUN_ID_RE`）、`childRunId` 必为 `sub-<uuid>`
//      （`CHILD_RUN_ID_RE`）——即使不再拼路径，这两个闸仍是 400 口径与剥前缀取子会话 uuid 的依据。
//      旧的 `delegationRoot`/`rosterDir`/`transcriptPath` 路径 helper 保留导出（A1/A2/A3 钉它们），但端点已不用。
//
// 投影与主对话同形（§5.1）：`portal/src/transcript-fold.js#foldLedgerRecords`（0.23「一条消息一落盘」
// 的读侧折叠，`runner/lib/store.js#load` 用的同一份口径）→ 本仓 `portal/src/display-projection.js`（来源见文件头）的
// `projectTranscriptForDisplay`（`session-view.js` 同一个函数）→ 最后才 `slice(-tail)`。
// ⚠ `foldLedgerMessages` / `foldMessageRows` **不在 `erix-agent` 的导出面**（实测 `undefined`，
// 深引被 `exports` 挡）⇒ 只能用本站镜像；那正好也是  那份「两份 SHARED-FOLD-CORE 逐字节
// 对拍」的既有保证在本入口的复验。顺序反过来（先切原始行再折）会把一轮切成半轮：`:msg:` 分片行与
// 它的载体行分散在切界两侧，折叠拿到缺片的一轮。
import fsSync from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { projectTranscriptForDisplay } from './display-projection.js';
import { foldLedgerRecords } from './transcript-fold.js';
import { fetchSession } from './sessions.js';
import { validateFdeName } from './projects.js';
import { userSpaceDir } from '../shared/user-space-dir.js';
import { parsePageNumber, parsePageSize, paginationOf } from './pagination.js'; // #1213：页码式分页 helpers（§1.3）
import { DELEGATE_LIVE_STATES, DELEGATE_ROSTER_STATES } from '../shared/delegate-states.js';
// 子 run 的 DB 行→名册映射与查询常量：与 delegate 控制面 `subagent-control.js` 共用同一份（#270101-01），
// 不再各拄一份⇒ UI 与工具不会漂移。`subagent-roster.js` 不依赖本模块/internal，无环。
import {
  LIST_CHILDREN_SQL, SINGLE_CHILD_SQL, normalizeChildRow, rosterRecordFromDb, stateFromDb,
} from './subagent-roster.js';
import { fetchRunAssistantText } from './session-text.js';

/** 与 `SessionError` / `DirError` 同形的错误载体（`http.js` 顶层统一映射到标准错误信封）。 */
export class DelegationError extends Error {
  constructor(code, message, { httpStatus = 400, details, en } = {}) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    // issue #803 G 片：可选英文对（同 MacroError/InternalError 口径）。`super(message)` 仍传中文原文，
    // http.js 的 DelegationError 分支按请求 locale 经 pickMessage 读 `err.en`，缺省照旧出中文——错误体形状与 message 一字不动。
    this.en = en;
  }
}

/**
 * 父 run id：本站 `runs.id`（uuid）。**小写**——路径参数与 query 参数在 `http.js` 里一律经
 * `decodeUuid` 归一化（UUID 大小写等价，而名册目录名是引擎写的小写值，用大写串去拼目录会恒 miss）。
 */
export const PARENT_RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** 子 run id：引擎 `createDelegateTool` 用 `randomUUID` 生成并加 `sub-` 前缀（`tool.js`），故形状封闭。
 *  这一条是**正本**；写侧 `internal.js` 的 `SUBAGENT_CHILD_RUN_ID_RE` 是它的副本加一个**捕获组**
 *  （要从中间取出去前缀的 uuid，而捕获组会改变 `exec` 的结果形状），两边形状漂移由
 *  `internal-subagent-sessions.test.js` T4/T5 与 `delegation.test.js` A2 一起钉住。 */
export const CHILD_RUN_ID_RE = /^sub-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** 账本大小上限（设计 §5.1「超过 8MB 直接 413 并提示」，与 `session-partial-output` 的成本口径同族）。 */
export const DELEGATE_TRANSCRIPT_MAX_BYTES = 8 * 1024 * 1024;
export const DELEGATE_TAIL_DEFAULT = 100;
export const DELEGATE_TAIL_MAX = 500;

/**
 * 名册 `state` 的封闭 7 值（引擎 `roster.js#ROSTER_STATES` 同值；文档 §4.4c 写的是同一份词汇）。
 *
 * **单一真源** = `portal/shared/delegate-states.js`（issue #1213 切片 4 独立评审 MAJOR ①）：
 * `live_count` 聚合与前端徽标必须逐值同尺，两边各抄一份字面量就是「徒标说 0、服务端说 1」。
 */
export const ROSTER_STATES = DELEGATE_ROSTER_STATES;

/**
 * `#593`：**活态**名册 state —— 只有这两个 state 的子才允许读它的账本（设计
 * `docs/api/portal.md` §4.4c（轮询口径））。与前端 `portal/frontend/src/lib/delegate.ts#DELEGATE_LIVE_STATES`
 * **同一份对象**（`portal/shared/delegate-states.js`），不再两边各存一份。
 * ⚠ **在 7 值之外的 state 一律按非活态**（不读盘）：词汇表封闭性是写侧（引擎）的不变量，读侧只拿它
 * 决定「要不要多花一次磁盘读」，不拿它过滤条目（`B11` 钉住「未知 state 照原样下发」）。代价：引擎
 * 哪天新增一个*活态*，这边会先给一版 `activity.kind:'none'`（不是错数据，只是没有摘要）。
 */
export const LIVE_ROSTER_STATES = DELEGATE_LIVE_STATES;

/**
 * `#593`：`runs.status` 的**终态**集（`docs/data/schema.sql:206` 的 CHECK 六值减去
 * `sessions.js#ACTIVE_RUN_STATES` 那三个活态值）。只用来算 `activity.stale`（§4.4 ③），
 * **不**用来判子 run 死活（门户在宿主、名册 `pid` 在容器，两个 PID namespace）。
 */
export const TERMINAL_RUN_STATUSES = Object.freeze(new Set(['finished', 'failed']));

/** `#593`：`activity.args` / `activity.text` 的**正文**上限（码点数；被截断时另加末位 `…` ⇒ 总长最多 121）。 */
export const ACTIVITY_SNIPPET_MAX_CHARS = 120;

/** 会话 id 的形状（与 `sessions.js#UUID_RE` 同一条尺，那边没导出 ⇒ 这里第二份，由 `J5` 钉行为）。 */
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── DB 读侧 SQL（#270101-01） ──────────────────────────────────────────
// 子身份与 `state` 用共享模块的 `LIST_CHILDREN_SQL` / `SINGLE_CHILD_SQL`（作用域 = parent_session_id）。
// 下面三条是 UI 读侧专用的 `transcript_rounds` 查询（与 `subagent-control.js` 的 tail 窗口 SQL 不同：
// UI 要全量（抽屉可翻到顶）与存在性/字节探针）。

// 存在性（`hasTranscript`）：一条 `= ANY(...)` 聚合回本页哪些子会话有账本行，**不读正文**。
const TRANSCRIPT_EXISTS_SQL = `
  SELECT DISTINCT transcript_key
    FROM transcript_rounds
   WHERE transcript_key = ANY($1::text[])`;

// 一个子会话账本的字节/行数/最近写入时间探针（不拉 record 本体）：`no_transcript` vs `payload_too_large`
// 的分流、以及 activity 的 `at` 都靠它（`MAX(created_at)` 忽略 NULL 行）。
const LEDGER_PROBE_SQL = `
  SELECT COUNT(*)::int AS rows,
         COALESCE(SUM(octet_length(record::text)), 0)::bigint AS bytes,
         MAX(created_at) AS max_at
    FROM transcript_rounds
   WHERE transcript_key = $1::text`;

// 一个子会话的全量账本行（正序），给折叠→投影→切尾。抽屉与 activity 摘要共用。
const LEDGER_FOR_CHILD_SQL = `
  SELECT round, record, append_seq
    FROM transcript_rounds
   WHERE transcript_key = $1::text
   ORDER BY round ASC, append_seq ASC`;

function assertShape(value, re, field, label) {
  if (typeof value !== 'string' || !re.test(value)) {
    throw new DelegationError('validation_failed', `${label} 形态非法`, { details: { field }, en: `invalid ${label}` });
  }
  return value;
}

/**
 * `#593`：`activity.args` / `activity.text` 的截断口径（**说清楚，别让人猜**）：
 *   · **正文**最多 `ACTIVITY_SNIPPET_MAX_CHARS` = **120 个码点**（与上游 `projection.js#MAX_ARGS_PREVIEW` 同值）；
 *   · 被截断时**末尾补一个 `…`** ⇒ 返回串的**总长最多 121 个码点**（120 正文 + 1 省略号），
 *     与上游 `truncated()` 完全同形；没超限 ⇒ 原样返回（不 trim 掉用户自己的空白之外的东西，只去首尾空白）。
 *   · 上游给的 `argsSummary` 本身已是「≤120 + `…`」的形状 ⇒ 这里再过一道是幂等的。
 * ⚠ 按**码点**数截（`Array.from`）而不是 `.length`：`.length` 数 UTF-16 单元，一个 emoji / 生僻字
 * 算两个 ⇒ 同样标称 120 的上游 `argsSummary` 会被我们再切短一截，还可能把代理对切成半个（乱码）。
 */
function clipSnippet(value, max = ACTIVITY_SNIPPET_MAX_CHARS) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  const chars = Array.from(text.trim());
  if (chars.length <= max) return chars.join('');
  return `${chars.slice(0, max).join('')}…`;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** 一个投影 turn 上「能定性为动作」的东西（上游 `projectTranscriptForDisplay` 的输出面）。 */
function hasToolResult(turn) {
  const blocks = Array.isArray(turn?.blocks) ? turn.blocks : [];
  if (blocks.some((b) => b?.type === 'tool_result')) return true;
  return (Array.isArray(turn?.toolCalls) ? turn.toolCalls : [])
    .some((c) => nonEmptyString(c?.resultPreview));
}

/**
 * `#593`（设计 §4.1「最近一个动作」）：**纯函数**，输入 = `foldLedgerRecords` → `projectTranscriptForDisplay`
 * 之后的展示消息（与抽屉同源），输出 = `activity` 里除 `at` / `stale` 以外的部分。
 *
 * 从后往前扫，**第一条**能定性为动作的消息就是结果（顺序即优先级，不许重排）：
 *   1. 有带 `argsSummary` 的 `toolCalls` ⇒ `kind:'tool'`（`tool` = 该 call 的 `name`，`args` = `argsSummary`）；
 *   2. `role === 'assistant'` 且有正文 ⇒ `kind:'text'`；
 *   3. 只有工具结果 ⇒ `kind:'tool_result'`（`text` = 结果预览）；
 *   4. 一条都没有 ⇒ `kind:'none'`（只回 `{turns, kind}`，**拿不到的键不写**）。
 *
 * ⚠ **不许**从原始 JSONL 行里自己拼（判据 8：用带 `partOf` 分片行的夹具钉住）——折叠口径的唯一来源
 * 是 `foldLedgerRecords` → `projectTranscriptForDisplay`，与 `getDelegateTranscript` 同一条链。
 * ⚠ 一个都没定性成功 ⇒ `kind:'none'` 而不是猜一个（「不给的字段不写」是本站既有纪律）。
 */
export function summarizeActivity(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const out = { turns: list.length, kind: 'none' };
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const turn = list[i];
    if (turn === null || typeof turn !== 'object') continue;
    const calls = (Array.isArray(turn.toolCalls) ? turn.toolCalls : [])
      .filter((c) => c !== null && typeof c === 'object' && nonEmptyString(c.argsSummary));
    if (calls.length > 0) {
      const last = calls[calls.length - 1];
      out.kind = 'tool';
      out.tool = clipSnippet(last.name ?? '', 60);
      out.args = clipSnippet(last.argsSummary);
      return out;
    }
    if (turn.role === 'assistant' && nonEmptyString(turn.text)) {
      out.kind = 'text';
      out.text = clipSnippet(turn.text);
      return out;
    }
    if (hasToolResult(turn)) {
      const preview = (Array.isArray(turn.toolCalls) ? turn.toolCalls : [])
        .filter((c) => c !== null && typeof c === 'object' && nonEmptyString(c.resultPreview))
        .map((c) => c.resultPreview);
      out.kind = 'tool_result';
      out.text = clipSnippet(preview.length > 0 ? preview[preview.length - 1] : '');
      if (out.text === '') delete out.text; // 拿不到就不写，不给空串当摘要
      return out;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// `#593` 进程级 activity 缓存（设计 §4.1 纪律 2：子 run 逐消息追加 ⇒ 2s 一轮里绝大多数轮次没变）
// ---------------------------------------------------------------------------

/**
 * 键 = `childRunId|size|mtimeMs`（设计口径），值 = **不含 `at` / `stale`** 的摘要核心：
 * `at` 每次现取（它就是这条键的一部分，重取零成本），`stale` 来自 DB 的父 run 状态，
 * **不能**进缓存（父终态那一瞬间要立刻反映，缓存里没有）。
 *
 * 为什么必须有上限（不写成永不清的 Map）：键里带 `(size,mtime)` ⇒ 子每写一行就多一个新键，
 * 一个长 run 能造出上百条，而**旧键永远不会再命中**（mtime 只往前走）。两道闸：
 *   · LRU 上限 `ACTIVITY_CACHE_MAX_ENTRIES`（Map 保留插入序 ⇒ 淘汰第一个就是最久未用）；
 *   · TTL `ACTIVITY_CACHE_TTL_MS`：子 run 终态后再没人轮它，靠 TTL 把那些死键收掉。
 * 缓存丢失只意味着「多读一次盘」，不改变任何返回值 ⇒ 测试用 `clearActivityCache()` 保证隔离。
 */
export const ACTIVITY_CACHE_MAX_ENTRIES = 256;
export const ACTIVITY_CACHE_TTL_MS = 5 * 60 * 1000;
const activityCache = new Map(); // key -> { expiresAt, core }

/** 测试缝（也是将来接指标的口）：清空进程级 activity 缓存。 */
export function clearActivityCache() {
  activityCache.clear();
}

/** 测试缝：当前缓存条数（用来钉「不会无限涨」）。 */
export function activityCacheSize() {
  return activityCache.size;
}

function activityCacheGet(key) {
  const hit = activityCache.get(key);
  if (hit === undefined) return undefined;
  if (hit.expiresAt <= Date.now()) {
    activityCache.delete(key);
    return undefined;
  }
  // 命中就重新插入 ⇒ Map 的插入序退化成「最近使用序」，淘汰头部即 LRU。
  activityCache.delete(key);
  activityCache.set(key, hit);
  return hit.core;
}

function activityCacheSet(key, core) {
  activityCache.set(key, { expiresAt: Date.now() + ACTIVITY_CACHE_TTL_MS, core });
  while (activityCache.size > ACTIVITY_CACHE_MAX_ENTRIES) {
    activityCache.delete(activityCache.keys().next().value);
  }
}

/** 第二道防线：两个 id 已被正则锁死，`..` 进不来；仍断言拼出来的路径没跑出 `delegation/` 之外。 */
function assertUnderRoot(root, target, field) {
  const rel = path.relative(root, target);
  if (rel === '' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new DelegationError('validation_failed', '路径逃逸 delegation 根', { details: { field }, en: 'path escapes the delegation root' });
  }
  return target;
}

/**
 * `<userSpaceRoot>/<fde>/home/delegation`（设计 §3「门户侧对应宿主路径」）。
 * `fdeName` 取会话属主的 `users.fde_name`（`sessions.js#createSession` 的既有取法与既有错误口径）。
 */
export function delegationRoot({ userSpaceRoot, fdeName } = {}) {
  if (typeof userSpaceRoot !== 'string' || userSpaceRoot === '') {
    throw new DelegationError('internal', 'userSpaceRoot 未配置', { httpStatus: 500, en: 'userSpaceRoot is not configured' });
  }
  if (typeof fdeName !== 'string' || fdeName === '' || !validateFdeName(fdeName).ok) {
    // 与 sessions.js:217-224 逐字同口径（同一个 field、同一句话），不另造词汇。
    throw new DelegationError('validation_failed', '当前用户未配置 fde_name，无法确定家目录', {
      details: { field: 'fde_name' },
      en: 'the current user has no fde_name configured, cannot determine the home directory',
    });
  }
  return path.join(userSpaceDir(userSpaceRoot, fdeName), 'home', 'delegation');
}

/** `<delegation>/roster/<parentRunId>`（名册按**父 run** 分片 ⇒ 一个 run 看不见别的 run 的子）。 */
export function rosterDir({ parentRunId, ...root } = {}) {
  const base = delegationRoot(root);
  assertShape(parentRunId, PARENT_RUN_ID_RE, 'runId', 'runId');
  return assertUnderRoot(base, path.resolve(base, 'roster', parentRunId), 'runId');
}

/**
 * `<delegation>/transcripts/<childRunId>.jsonl`。
 * 自己拼而不引引擎的 `transcriptPath`：那个 helper 在 `erix-agent` 的 `./src/store/file.js` 里，
 * 深引被包 `exports` 挡（设计 §2 已实测 `ERR_PACKAGE_PATH_NOT_EXPORTED`），而 `sub-<uuid>` 过
 * `safeRunId` 恒等 ⇒ 手拼在这里是**与引擎同形**的，不是近似。
 */
export function transcriptPath({ childRunId, ...root } = {}) {
  const base = delegationRoot(root);
  assertShape(childRunId, CHILD_RUN_ID_RE, 'childRunId', 'childRunId');
  return assertUnderRoot(base, path.resolve(base, 'transcripts', `${childRunId}.jsonl`), 'childRunId');
}

// ---------------------------------------------------------------------------
// 依赖注入缝：判据要数「有没有读盘」，所以 fs 必须可换（默认 = node:fs）。
// 只暴露本模块真正用到的四个动作，测试里的 spy 因此能穷举读面。
// ---------------------------------------------------------------------------
export const nodeFs = {
  readdir: (dir) => fsp.readdir(dir),
  readFile: (file) => fsp.readFile(file, 'utf8'),
  stat: (file) => fsp.stat(file),
  existsSync: (file) => fsSync.existsSync(file),
  /**
   * `#593`：**有界读** —— 至多取 `maxBytes + 1` 个字节，读满了就不继续。
   * 返回 `{ text, tooLarge }`：`tooLarge === true` ⇒ 文件比 `maxBytes` 大（此时 `text` 无意义，丢弃）。
   *
   * 为什么不是 `stat` 判完再 `readFile`：子 run 的账本是**正在被引擎追加写**的文件，`stat` 与
   * `readFile` 之间它可以涨过上限，而无上限 `readFile` 会把**实际字节数**全部拉进内存
   * ⇒ 那个 8 MiB 闸在并发追加下只是建议（#593 独立验收 BLOCK 里那条竞态）。本方法把上限从
   * 「事后断言语」变成「读取本身的约束」：无论文件多大，进内存的不超过 `maxBytes + 1`。
   * ⚠ 有意的口径差异：`getDelegateTranscript`（抽屉）**不用**它 —— 那边契约是 413 带 `details.size`，
   *   尺寸语义要给用户看，不属本单范围（一字未动）。
   */
  readBounded: async (file, maxBytes) => {
    const handle = await fsp.open(file, 'r');
    try {
      const buf = Buffer.alloc(maxBytes + 1);
      const { bytesRead } = await handle.read(buf, 0, maxBytes + 1, 0);
      if (bytesRead > maxBytes) return { text: '', tooLarge: true };
      return { text: buf.toString('utf8', 0, bytesRead), tooLarge: false };
    } finally {
      await handle.close();
    }
  },
};

/** 名册目录里一个候选文件（其它名字一律不算候选：引擎原子写的临时件叫 `<id>.json.tmp-<pid>-<n>`）。 */
const ROSTER_FILE_RE = /^(.+)\.json$/;

function toMs(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * 名册记录 → 下发 DTO（**逐字段白名单**，不许把整条 record 原样下发：里面还有 `resultText`
 * 一整段子 run 终稿、`pid`、`statusPath`、`verification`、`taskDigest` 这些内部字段，
 * 下发它们等于把 UI 没要的东西变成契约）。
 * `childRunId` 取**文件名**而不是 `record.runId`（引擎自己的 `parseRosterFile` 也这么裁定：
 * 记录里的 runId 与文件名不符 = 损坏件），调用方已校验过文件名形状。
 */
function rosterItem(record, childRunId, hasTranscript) {
  return {
    childRunId,
    state: record.state,
    cwd: typeof record.cwd === 'string' ? record.cwd : null,
    model: typeof record.model === 'string' ? record.model : null,
    createdAt: toMs(record.createdAt),
    endedAt: toMs(record.endedAt),
    updatedAt: toMs(record.updatedAt),
    // 引擎 reason 的**字符串**（P1 已把 `no_tool` / `continuation_exhausted` 归一成 `end_turn`
    // ⇒ 名册 `completed`）。对象形态的 termination 一律 null：那是 P1 判据 2 要挡的缺陷形状。
    termination: typeof record.termination === 'string' ? record.termination : null,
    errorMessage: typeof record.errorMessage === 'string' ? record.errorMessage : null,
    resultTruncated: record.resultTruncated === true,
    hasTranscript,
  };
}

/** 账本 JSONL → 能解析的记录数组（坏行/空行跳过）。两个入口共用（`#593` 抽出的共享段）。 */
function parseLedgerRecords(raw) {
  const records = [];
  for (const line of String(raw).split('\n')) {
    const text = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (text.trim() === '') continue; // 空行/末行残缺：跳过，不 500（与引擎 file store 的尾碎片口径一致）
    try {
      const record = JSON.parse(text);
      if (record !== null && typeof record === 'object') records.push(record);
    } catch {
      // 坏行跳过：账本是**追加写**的文件，崩溃留下的最后一行残缺是常态而不是异常。
    }
  }
  return records;
}

/**
 * 账本记录 → 展示消息（**唯一**一条链：`foldLedgerRecords` → `projectTranscriptForDisplay`）。
 * 名册列表的 `activity` 与账本抽屉都走它 ⇒ 「最近一个动作」与抽屉看到的不会漂移。
 */
function projectLedgerRecords(records) {
  return projectTranscriptForDisplay(foldLedgerRecords(records));
}

/**
 * 会话属主 + `fde_name` + 父 run 归属（三个入口共用的一条前置）。
 * 属主校验直接复用 `sessions.js#fetchSession`：非属主与不存在**抛的就是同一个 404**，
 * 响应体因此与 `GET /api/sessions/:id` 的「session 不存在」逐字相同（判据 1）。
 */
async function resolveScope({ pool, sessionId, userId, parentRunId, userSpaceRoot }) {
  assertShape(parentRunId, PARENT_RUN_ID_RE, 'runId', 'runId');
  await fetchSession(pool, sessionId, userId);
  const fde = await pool.query(
    `SELECT fde_name FROM users WHERE id = $1 AND status = 'active'`,
    [userId],
  );
  const fdeName = fde.rows?.[0]?.fde_name;
  const root = { userSpaceRoot, fdeName };
  // 先 validate 过 fdeName 再拼路径（delegationRoot 会拒非法形状），但**归属查询必须先跑完**：
  // 越权的人不该从错误码里读出「这个 session 存在」——所以 404 永远先于 400 抛出。
  delegationRoot(root);
  const owned = await pool.query(
    // 取 `status`（而非旧日的 `SELECT 1`）：同一个查询、同一个行数，只是多一列。它是
    // 响应里 `live_count` 聚合的 `stale` 判据（父 run 终态 ⇒ 名册里写着活态的子全是 stale ⇒ 不算活）。
    `SELECT status FROM runs WHERE id = $1 AND session_id = $2`,
    [parentRunId, sessionId],
  );
  if (!owned.rows?.length) {
    throw new DelegationError('not_found', '子 run 不存在', { httpStatus: 404, en: 'delegate not found' });
  }
  // 与 `resolveScopeWithRunStatus` 逐字段同形：两个入口的 scope 必须能互换（`listDelegates` 两种
  // `activity` 取值共用一条 `live_count` 计算，不许因为走了哪条前置而口径不一）。
  const rawStatus = owned.rows[0].status;
  return { fdeName, parentRunId, userSpaceRoot, parentRunStatus: typeof rawStatus === 'string' ? rawStatus : null };
}

/**
 * `#593`：`activity=1` 专属的前置——与 `resolveScope` **同语义**但**只一条 SQL**（设计 §4.1 纪律 4）。
 *
 * 为什么不是「复用 `resolveScope` 再加一条查父状态」：那是 4 条 SQL，而抽屉 2s 一轮。
 * `chat_sessions` × `users` × `runs` 一条 join，顺带取回父 run 的 `status`（算 `stale`）。
 *
 * 两个 LEFT JOIN 而不是 INNER：`users` 行缺失/非 active 要退到与今天同一句 400 `fde_name`
 * （不是被 join 兼平成 404）；`runs` 行缺失要退到 `delegate not found` 404。
 * 顺序（判据 5）：会话 404 → `runId` 形状 400 → `fde_name` 400 → 父 run 404。
 * ⚠ `parentRunId` 形状**先判再送进 SQL**：uuid 列与一个非 uuid 串比较会让 PG 直接 22P02（= 500），
 *   而那是客户端输入；形状合法才作为参数传，否则送 `null`（join 不命中，下一步立刻 400）。
 */
async function resolveScopeWithRunStatus({ pool, sessionId, userId, parentRunId, userSpaceRoot }) {
  // sessionId 的形状只能 404（与 `fetchSession` 逐字同口径）：形状不对也**不能**泄存在性。
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
    throw new DelegationError('not_found', '会话不存在', { httpStatus: 404, en: 'session not found' });
  }
  const shapeOk = typeof parentRunId === 'string' && PARENT_RUN_ID_RE.test(parentRunId);
  const res = await pool.query(
    `SELECT s.id, s.user_id, s.status, u.fde_name, r.id AS run_id, r.status AS run_status
       FROM chat_sessions s
       LEFT JOIN users u ON u.id = s.user_id AND u.status = 'active'
       LEFT JOIN runs r ON r.session_id = s.id AND r.id = $2
      WHERE s.id = $1`,
    [sessionId, shapeOk ? parentRunId : null],
  );
  const row = res.rows?.[0];
  if (!row || row.user_id !== userId || row.status !== 'active') {
    throw new DelegationError('not_found', '会话不存在', { httpStatus: 404, en: 'session not found' });
  }
  assertShape(parentRunId, PARENT_RUN_ID_RE, 'runId', 'runId');
  const fdeName = row.fde_name;
  const scope = { fdeName, parentRunId, userSpaceRoot };
  delegationRoot(scope); // 同上：fde_name 非法 ⇒ 与 sessions.js 同一句 400（在会话 404 之后）
  if (row.run_id == null) {
    throw new DelegationError('not_found', '子 run 不存在', { httpStatus: 404, en: 'delegate not found' });
  }
  return { ...scope, parentRunStatus: typeof row.run_status === 'string' ? row.run_status : null };
}

/**
 * `#270101-01`：一个子的 `activity` 对象（DB 读侧）。**本函数与抽屉是本模块仅有的账本内容读点**。
 *
 * 成本闸（全部有判据）：
 *   1. **非活态 ⇒ 零账本查询**（连探针都不发）：终子的终稿走抽屉，面板摘要不需要。
 *      所以它的 `activity` 只有 `{ kind:'none', turns:null, stale:false }`（**不写 `at`**：没读账本就没写入证据）。
 *   2. 活态子先跑一条**探针**（COUNT + octet_length + MAX(created_at)，不拉 record 本体）：
 *      · 无行 ⇒ `{kind:'none', turns:null, stale:false}`（镜像旧版文件 ENOENT，不写 `at`）；
 *      · 字节 > 8 MiB ⇒ 不读正文，`{ at, kind:'none', turns:null, stale:false }`（**降级不 413/500**）。
 *   3. 否则读全量账本行 → `foldLedgerRecords` → `projectTranscriptForDisplay` → `summarizeActivity`；
 *      缓存按 `childSessionId|行数`（行数不变 ⇒ 摘要不变），命中 ⇒ 零全量读（只有探针）。
 *
 * `at` = 该子最近一条账本行的 `created_at`（ms）；拿不到（旧数据无时间戳）⇒ `at:null`。
 * **`stale` 恒 false**：#1327 全后台 + #1304 T11a 后，父 run 终态是常态，不再是 stale 判据；
 * 子终态由 portal reaper/agentd 收敛，DB 里没有「名册文件永久停在 running」那种孤儿 ⇒ `stale_count` 也恒 0。
 */
async function buildActivity({ pool, childSessionId, state }) {
  const live = LIVE_ROSTER_STATES.has(state);
  const stale = false;
  if (!live) return { kind: 'none', turns: null, stale };

  const probe = await pool.query(LEDGER_PROBE_SQL, [childSessionId]);
  const prow = probe.rows?.[0] ?? {};
  const rowCount = Number(prow.rows ?? 0);
  const bytes = Number(prow.bytes ?? 0);
  if (!(rowCount > 0)) return { kind: 'none', turns: null, stale }; // 无账本行：没得读，不写 at
  const at = prow.max_at instanceof Date ? prow.max_at.getTime() : (prow.max_at == null ? null : Number(prow.max_at));
  if (!(bytes <= DELEGATE_TRANSCRIPT_MAX_BYTES)) return { at, kind: 'none', turns: null, stale }; // 8 MiB 降级

  const key = `${childSessionId}|${rowCount}`;
  let core = activityCacheGet(key);
  if (core === undefined) {
    const res = await pool.query(LEDGER_FOR_CHILD_SQL, [childSessionId]);
    const records = (res.rows ?? []).map((r) => r.record);
    core = summarizeActivity(projectLedgerRecords(records));
    activityCacheSet(key, core);
  }
  // 键序 = 契约序。
  return {
    at,
    turns: core.turns,
    kind: core.kind,
    ...(core.tool === undefined ? {} : { tool: core.tool }),
    ...(core.args === undefined ? {} : { args: core.args }),
    ...(core.text === undefined ? {} : { text: core.text }),
    stale,
  };
}

/**
 * 本会话全部 subagent 子的**活态数**（`live_count`，服务端聚合）。
 *
 * #270101-01（DB 读侧）口径变化：所有子都是后台子（#1327），父 run 终态是常态，**不能**再用
 * 「父 run 终态 ⇒ 子 stale ⇒ 归零」。DB 版：`live_count` = 本会话里 state 属于活态
 * （`DELEGATE_LIVE_STATES`，即 queued/running）的子数，**不再按父 run status 归零**。
 * 活态集合取共享的 `portal/shared/delegate-states.js`，与前端徒标同尺。为什么服务端算：前端只有本页，活子可能在别的页。
 */
function countLiveChildren(entries) {
  let n = 0;
  for (const entry of entries) {
    if (LIVE_ROSTER_STATES.has(entry.state)) n += 1;
  }
  return n;
}

/**
 * `stale_count`（DB 版恒 0，键保留兼容前端）。
 *
 * #270101-01：文件读侧时代父终态 + 名册仍写 running = 永不收敛的孤儿，需要 stale_count 让入口可见。
 * DB 读侧没有那种孤儿——子终态由 portal reaper / agentd 心跳收敛（#1304 T11a、#1327），DB 里活态子就是真活。
 * 保留键只为兼容既有前端（它读 `stale_count` 决定是否显示「停止」），恒 0。
 */
function countStaleChildren() {
  return 0;
}

/**
 * `GET /api/sessions/:id/delegates?runId=<parentRunId>[&activity=1]` —— 本**会话**全部 subagent 子的名册（DB 读侧）。
 *
 * 作用域 = 父会话（`chat_sessions.parent_session_id = sessionId`），跨 run（#1304 T11a 同口径）：仍接 `parentRunId`
 * 做原有形状/归属校验（`PARENT_RUN_ID_RE` + 该 run 属于本 session + session 属主，404 口径不变），但返回的 children
 * 是本会话全部子。子会话必须 `kind='subagent'`。
 *
 * 无子 ⇒ `{ items: [], skipped: 0 }`（200 语义，不是 404）。`skipped` 恒 0（DB 无坏文件）。
 * DTO 白名单不变（`transcriptPath`/`pid`/`statusPath`/`verification`/`taskDigest`/`resultText` 不下发）；
 * `activity` 是 `activity=1` 时新加的一个键。`resultTruncated` 由子终稿原文长度算（只对**本页终态子**取文，成本有界）。
 *
 * 分页：createdAt 升序、同 createdAt 用 childRunId 字符串全序；越界页回 `items:[]` + 真实元数据 + `live_count`。
 * `live_count` = 本会话活态子数（不按父归零）；`stale_count` = 0。见上面两个函数注释。
 */
export async function listDelegates({
  pool, sessionId, userId, parentRunId, userSpaceRoot, fsImpl = nodeFs, activity = false,
  fetchResultText = fetchRunAssistantText,
  page = 1, pageSize = 10,
} = {}) {
  const wantActivity = activity === true;
  const safePage = parsePageNumber(page);
  const safePageSize = parsePageSize(pageSize);
  // 归属/形状校验不变：activity 走单条 join 版前置，否则两条查询版；两条都取回父 run status（现仅用于校存在）。
  const scope = wantActivity
    ? await resolveScopeWithRunStatus({ pool, sessionId, userId, parentRunId, userSpaceRoot })
    : await resolveScope({ pool, sessionId, userId, parentRunId, userSpaceRoot });

  // 本会话全部 subagent 子（跨 run）。去重按 child_session_id 保后到（max_attempts=1 理论只一行）。
  const res = await pool.query(LIST_CHILDREN_SQL, [sessionId]);
  const byChild = new Map();
  for (const raw of res.rows ?? []) {
    const child = normalizeChildRow(raw);
    byChild.set(child.childSessionId, child);
  }
  // 每个子先算 state + createdAt（不碰账本）；DTO 稍后按页构建。
  const entries = [];
  for (const child of byChild.values()) {
    const record = rosterRecordFromDb(child);   // 不喂 resultText ⇒ 暂无 resultTruncated（下面按页补）
    entries.push({
      child,
      childSessionId: child.childSessionId,
      childRunId: record.runId,          // = sub-<childSessionId>
      state: record.state,
      createdAt: record.createdAt,
      record,
    });
  }

  // 稳定全序：createdAt 升序（缺失落 +∞），同值用 childRunId 字符串（互异 ⇒ 全序）。不用减法（Infinity-Infinity=NaN）。
  entries.sort((a, b) => {
    const ta = a.createdAt ?? Number.POSITIVE_INFINITY;
    const tb = b.createdAt ?? Number.POSITIVE_INFINITY;
    if (ta !== tb) return ta < tb ? -1 : 1;
    if (a.childRunId === b.childRunId) return 0;
    return a.childRunId < b.childRunId ? -1 : 1;
  });

  const liveCount = countLiveChildren(entries);
  const staleCount = countStaleChildren();
  const total = entries.length;
  const pagination = paginationOf({ page: safePage, pageSize: safePageSize, total });
  // 越界页（含 total===0）：不读任何账本、不调 activity / hasTranscript，直接空 items + 真实元数据（live_count 照回）。
  if (pagination.total_pages === 0 || safePage > pagination.total_pages) {
    return { items: [], skipped: 0, pagination, live_count: liveCount, stale_count: staleCount };
  }

  const pageEntries = entries.slice((safePage - 1) * safePageSize, safePage * safePageSize);
  // hasTranscript：一条 = ANY(本页子会话) 存在性聚合，不读正文。
  const transcriptSet = await queryTranscriptExists(pool, pageEntries.map((e) => e.childSessionId));
  // resultTruncated：只对本页**终态**子取终稿原文算长度（活态子无终稿；成本 ≤ 本页）。取文失败吞成 null。
  const built = [];
  for (const entry of pageEntries) {
    const hasTranscript = transcriptSet.has(entry.childSessionId);
    let record = entry.record;
    if (!LIVE_ROSTER_STATES.has(entry.state)) {
      // eslint-disable-next-line no-await-in-loop
      record = await decorateResultTruncated(pool, entry.child, fetchResultText);
    }
    const item = rosterItem(record, entry.childRunId, hasTranscript);
    item.sessionId = entry.childSessionId;   // DB 坐实的子会话 uuid（不再有 null）
    built.push({ item, state: entry.state, childSessionId: entry.childSessionId });
  }
  const items = built.map((x) => x.item);
  if (wantActivity) {
    for (const [i, e] of built.entries()) {
      // eslint-disable-next-line no-await-in-loop
      items[i].activity = await buildActivity({ pool, childSessionId: e.childSessionId, state: e.state });
    }
  }
  return { items, skipped: 0, pagination, live_count: liveCount, stale_count: staleCount };
}

/** `hasTranscript` 聚合：回本页哪些子会话有账本行（一条 SQL，空页不查）。 */
async function queryTranscriptExists(pool, sessionIds) {
  const set = new Set();
  if (!pool || sessionIds.length === 0) return set;
  const res = await pool.query(TRANSCRIPT_EXISTS_SQL, [sessionIds]);
  for (const row of res.rows ?? []) {
    const key = typeof row.transcript_key === 'string' ? row.transcript_key.toLowerCase() : row.transcript_key;
    if (key != null) set.add(String(key));
  }
  return set;
}

/** 对本页一个终态子取终稿原文（可注入 `fetchResultText`），交给共享 `rosterRecordFromDb` 算 resultTruncated/errorMessage。 */
async function decorateResultTruncated(pool, child, fetchResultText) {
  let resultText = null;
  try {
    const got = await fetchResultText(pool, { runId: child.runId, sessionId: child.childSessionId });
    resultText = typeof got?.text === 'string' ? got.text : null;
  } catch {
    resultText = null;   // 取文失败 ⇒ 降级为缺 resultTruncated，不让整个列表挂掉（与 list/status 同口径）
  }
  return rosterRecordFromDb(child, { resultText });
}

/**
 * `GET /api/sessions/:id/delegates/:childRunId?runId=<parentRunId>&tail=N` —— 子 run 账本的只读投影。
 *
 * 顺序（判据 5/6 的红线，写死在这里）：读全量行 → `foldLedgerRecords` → `projectTranscriptForDisplay`
 * → **才** `slice(-tail)`。切尾在投影前 ⇒ 半条逻辑消息 + 缺片的一轮。
 * `totalTurns` 是**投影后全量**的逻辑消息数（切尾前），`truncated = totalTurns > tail`；
 * 消息的 `seq`/`id` 用全量下标 ⇒ 向前翻页时同一条消息的 id 不漂移。
 */
export async function getDelegateTranscript({
  pool, sessionId, userId, parentRunId, childRunId, tail = DELEGATE_TAIL_DEFAULT,
  userSpaceRoot, fsImpl = nodeFs,
} = {}) {
  const scope = await resolveScope({ pool, sessionId, userId, parentRunId, userSpaceRoot });
  assertShape(childRunId, CHILD_RUN_ID_RE, 'childRunId', 'childRunId');
  if (!Number.isInteger(tail) || tail < 1 || tail > DELEGATE_TAIL_MAX) {
    throw new DelegationError('validation_failed', `tail 必须是 1..${DELEGATE_TAIL_MAX} 的整数`, {
      details: { field: 'tail' },
      en: `tail must be an integer between 1 and ${DELEGATE_TAIL_MAX}`,
    });
  }

  // 子会话身份（DB 坐实，#270101-01）：`sub-` 剥前缀得候选 uuid（CHILD_RUN_ID_RE 只收小写 ⇒ 已是小写），
  // 必须 `kind='subagent' AND parent_session_id = sessionId` 才算本会话的子。不存在/跨会话 ⇒ 404 not_in_roster
  //（旧数据无子会话行也走这条，见文档 §4.4c）。同时用共享 `stateFromDb` 出 state（不再是文件里的脏值）。
  const childSessionId = childRunId.slice('sub-'.length);
  const childRes = await pool.query(SINGLE_CHILD_SQL, [childSessionId, sessionId]);
  const childRaw = childRes.rows?.[0];
  if (!childRaw) {
    throw new DelegationError('not_found', '子 run 不存在', { en: 'delegate not found',
      httpStatus: 404, details: { reason: 'not_in_roster' },
    });
  }
  const state = stateFromDb(normalizeChildRow(childRaw));

  // 探针分流 `no_transcript` vs `payload_too_large`（不拉 record 本体）。
  const probe = await pool.query(LEDGER_PROBE_SQL, [childSessionId]);
  const prow = probe.rows?.[0] ?? {};
  const rowCount = Number(prow.rows ?? 0);
  const bytes = Number(prow.bytes ?? 0);
  if (!(rowCount > 0)) {
    // 账本还没落盘（子刚起、或 TTL 清过）。与「没有这个子」区分开，前端空态文案靠它（§6.2）。
    throw new DelegationError('not_found', '子 run 账本不存在', { en: 'delegate transcript not found',
      httpStatus: 404, details: { reason: 'no_transcript' },
    });
  }
  if (bytes > DELEGATE_TRANSCRIPT_MAX_BYTES) {
    throw new DelegationError('payload_too_large', '子 run 账本超过读取上限', {
      httpStatus: 413, details: { size: bytes, max_bytes: DELEGATE_TRANSCRIPT_MAX_BYTES },
      en: 'child run ledger exceeds the read limit',
    });
  }

  // 顺序红线：读全量行 → foldLedgerRecords → projectTranscriptForDisplay → **才** slice(-tail)。
  const ledgerRes = await pool.query(LEDGER_FOR_CHILD_SQL, [childSessionId]);
  const projected = projectLedgerRecords((ledgerRes.rows ?? []).map((r) => r.record));
  const totalTurns = projected.length;
  const start = Math.max(0, totalTurns - tail);
  const messages = projected.slice(start).map((turn, offset) => {
    const index = start + offset;
    const ts = typeof turn?.ts === 'string' ? Date.parse(turn.ts) : Number.NaN;
    // 宿主字段在前、上游字段在后 ⇒ 上游同名字段赢（#95 红线：宿主不往投影里塞东西）。
    return {
      id: `${childRunId}:${index}`,
      seq: index,
      run_id: childRunId,
      created_at: Number.isFinite(ts) ? new Date(ts).toISOString() : null,
      ...turn,
    };
  });

  // sessionId = DB 坐实的子会话 uuid（不再有 null：没有子会话行的旧数据已在上面 not_found）。
  return {
    childRunId,
    sessionId: childSessionId,
    state,
    messages,
    truncated: totalTurns > tail,
    totalTurns,
  };
}
