// 会话与对话链路（portal.md §4/§5；P5 去项目化 docs/design/directory-as-project.md 定稿）。
// 端点：GET/POST /api/sessions、GET/PATCH/DELETE /api/sessions/:id、
//       POST /api/sessions/:id/messages（建 run 入队）、POST .../stop（写 cancel_requested_at）。
// SSE 流（GET /api/sessions/:id/events）在 http.js 组装：DB 补发（§5.2 Last-Event-ID）+ 实时注册（session hub）。
// 依据：规格 §10.2/§13.2-4（多轮显式传 task）、D7（事件先落 DB）、§9.3（seq 由宿主原子分配）。
//
// P5：会话 = cwd + transcript 的绑定体。#270102-29 M2（§8.5 一次性切换）起建会话**只认主体三键**
// （subject_type/subject_id/mode）：旧 cwd 驱动路径（project_id = 目录名 + 不存在则 mkdir）整体退役；
// 目录归应用注册表（POST /api/applications 建行建目录，POST /api/applications/scan 收编存量目录）。
// projects 表写入路径退役（留档只读）。
import crypto from 'node:crypto';
import path from 'node:path';
// #270102-29 M2：应用短 ID 形态的单一真值在 `applications.js`（`APPLICATION_ID_RE`，与 0081 DDL CHECK
// 同形）。两文件互 import 构成 ESM 环，但两侧都只在**函数调用时**读对方绑定（本文件在
// validateRunCwd 内、applications.js 在 SQL 模板里），顶层零求值 ⇒ 环安全；不为避环而复制第二把尺。
import { clipTitleFromMessage, sanitizeTitle, AUTO_TITLE_MAX_LEN } from './session-title.js';
import {
  buildAiTitlePrompt, generateTitle, resolveTitleLlmProvider,
  TITLE_CONTEXT_MESSAGES, TITLE_CONTEXT_MAX_LEN, TITLE_LLM_MAX_TOKENS, TITLE_LLM_TIMEOUT_MS, TITLE_SYSTEM_PROMPT,
} from './title-llm.js';
import { collectTranscriptFacts, projectSessionMessages } from './session-view.js';
import { collectPendingInputRows } from './pending-input-display.js';
import { projectTranscriptForDisplay } from './display-projection.js';
import { stampAppendSeqNonEnumerable } from './transcript-channels.js';
import { fetchUserTextTurns } from './session-text.js';
// issue #1303 T10：后台子 run 终态通知 outbox（迁移 0073）。`subagent-notify.js` 是**叶子**（不 import
// 本文件），所以本文件可以直接用它而不构成环；本文件只需用到**同事务写入**的两件（落通知 / 丢弃），
// **投递**（要 `postMessage`）由调用方（`internal.js` 的终态点）触发，不从这里发。
import { discardPendingNotifications, recordSubagentTerminalNotification, markParentNotifyBlocked, clearParentNotifyBlocked } from './subagent-notify.js';
// coach S3：会话 DTO 的 `coach` 键由 coach.js 的纯逻辑派生（deriveCoachState / effectiveIntervalMs）。
// ⚠ coach.js 是**零 import 叶子**，本文件引它不构成任何环（coach-routes.js 反过来引本文件，方向单向）。
import { deriveCoachState, effectiveIntervalMs, COACH_DEFAULT_INTERVAL_MS } from './coach.js';
// issue #596 片 A：手工改名的 system 从 `platform_prompts` 取（每次现读、无缓存 ⇒ 保存后下一次改名就生效）。
import { resolveEffectiveTitlePrompt } from './platform-prompts.js';
import { appendUserInputTurn } from './transcript-store.js';
// issue #1347 切片 C（erix-agent 0.44）：折叠事实停写轮记录后只在 `folds` 通道一份 ⇒ 展示面读回后
// 把折叠行投影回轮记录的 `foldedFacts`（否则新账本的折叠横幅 summary 消失）。读侧投影与 store 层同一份。
import { selectFoldRows, projectFoldFactsOntoRoundRecords } from './transcript-folds.js';
import { MAX_ROUND_BYTES } from './transcript-limits.js'; // issue #261123-20：保险丝拒绝文案要报真值（与写入口同一个常量）
import { allocSeq } from './seq.js';
import { parsePageNumber, parsePageSize, paginationOf } from './pagination.js'; // #1213：页码式分页 helpers（§1.3）
// #322：本文件**不再直接调** `chatCompletion`（手工改名走 `./title-llm.js` 的唯一生成入口）；
// 下面三个「一次对话请求」的通用件仍在此重新导出，只为既有调用方与文档口径不受影响。
import { chatCompletionsUrl, extractAssistantText, redactSecret } from './llm-chat.js';
// issue #905：「该 FDE 的 LLM 上游配好了吗」这条预检从 http 层收口到**本文件**（写 `runs` 的唯一出口）。
// ⚠ 只引 `./llm.js`（领域层）：**本文件不许 `import` `./http.js`** —— 错误载体 `FdeLlmPrecheckError`
// 自带 `{status, code, message, en}`，把 http 层的 `HttpError` 拽进领域层就把依赖方向弄反了。
import * as llm from './llm.js';
// issue #890：run cwd 在边界归一为 `~/projects/<name>`（validateRunCwd 只认 projects/<name> 一级，home/cache 改拒）。
// issue #919-C：#890 重写校验分支时把 issue #676 ① 那条「jail 子目录白名单」错误详情键 `details.allowed`
// 一并删了（API 契约回归：既有测试只钉了 code 与 details.field 所以没红）。故把 jail 子目录白名单
// `JAIL_RUN_CWD_HOST_SUFFIXES` 引回，供越狱检查之后「第一段子目录不可作 run 目录」（platform/git 等，
// home/cache 之外的 jail 子目录）这一支照旧带 `allowed` 报出。`provisioner.js` 也仍是它的消费者。
import { JAIL_RUN_CWD_HOST_SUFFIXES, PROJECTS_RO_DEST } from '../shared/jail-mounts.js';
import { userSpaceDir } from '../shared/user-space-dir.js';
// #1244 切片 3：会话主体解析器（application-shelf §5.3）。方向单向：sessions.js → subject-resolver.js
// （后者零 import，错误载体 SubjectError 在这里翻成 SessionError，HTTP 形状零新映射分支）。
import { resolveSessionSubject, defaultSubjectDeps, SubjectError } from './subject-resolver.js';
import { APPLICATION_ID_RE } from './applications.js';
// 应用货架片 10（§8.6 生命周期点）：只读 run 在 create session / enqueue（postMessage）两点的复验闸。
// 不成环：projects-ro 不 import sessions；本文件单向引入它（projects-ro → internal 的既有依赖与本文件无关）。
import { revalidateReadonlyRunTicket, projectsRoRunCwdParts, auditRevalidateRejection } from './projects-ro.js';

export class SessionError extends Error {
  constructor(code, message, { httpStatus = 400, details, en } = {}) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    // issue #803 S2-C：可选英文对（同 AdminError/HttpError 口径）。`super(message)` 仍传中文原文，
    // http.js 的 pickMessage 按 locale 读 `err.en`，缺省照旧出中文——错误体形状与 message 一字不动。
    this.en = en;
  }
}

/** 活跃 run 状态集合（#370 起被 `queued-inputs.js` 复用——入队判定与它必须同源）。 */
export const ACTIVE_RUN_STATES = `('queued', 'running', 'cancelling')`;
/**
 * issue #1302（T6 级联停止）：活跃集合里**已经在收敛**的那一半不要——`cancelling` 已经是
 * 「停止已落库」的中间态，再给它写一次终态/cancelling 会重写 `cancel_requested_at` 以外的字段，
 * 而 `cancelling → finished` 的终态只能由报终态的那一方（worker 的 U2、或 reaper 分支 ①）写。
 * 所以级联只碰 `('queued','running')`，`cancelling` 只**报**不**改**（幂等重放面）。
 */
const ACTIVE_RUN_STATES_UNFINISHED = `('queued', 'running')`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** 会话 cwd 形态：~/projects/<name>（name 为一级目录名，不得含 /，不得为 . / ..；P5 边界）。 */
export const CWD_RE = /^~\/projects\/([^/]+)$/;

/**
 * 校验并规范化会话 cwd（纯函数）：返回相对形式 `~/projects/<name>`。
 * 与项目注册时代的 PROJECT_NAME_RE 不同——目录名允许下划线等（用户在容器内自建目录的自由
 * 命名权），唯一硬边界是「一级目录、无路径穿越」（name 不得含 /，拒绝 . 与 ..）。
 */
export function validateSessionCwd(value) {
  const m = typeof value === 'string' && CWD_RE.exec(value);
  if (!m) {
    throw new SessionError('validation_failed', 'project_id（cwd）必须是 ~/projects/<name> 一级目录形式', {
      en: 'project_id (cwd) must be a single-level directory of the form ~/projects/<name>',
      details: { field: 'project_id' },
    });
  }
  const name = m[1];
  if (name === '.' || name === '..' || /[\x00-\x1f\x7f]/.test(name)) {
    throw new SessionError('validation_failed', '目录名非法（拒绝 . / .. / 控制字符）', {
      en: 'invalid directory name (must not be ".", "..", or contain control characters)',
      details: { field: 'project_id' },
    });
  }
  return `~/projects/${name}`;
}

/**
 * issue #676 ① / #890：把**一条 run 的 cwd 归一成 runner 能还原的形态**（纯函数，与
 * `validateSessionCwd` 并列；导出以便单测）。这是「响亮失败」的闸门——过去
 * `postMessage` / `createReviewSession` 任意字符串都收，错 cwd 会「账上 done、实际空转」。
 *
 * **唯一权威输出 = `~/projects/<name>`**：runner 的 `resolveRunCwd`（`runner/agentd.js`）只认这一
 * 形态，宿主绝对路径下发到 runner 后会被那条 warn 分支静默回退成 `run.project.name`——于是库里存
 * 宿主路径、界面显示宿主路径、runner 在另一目录空转（**三层不一致，#890 的根因**）。接受两类输入：
 *  1. `~/projects/<name>` 相对形式 —— 走既有 `validateSessionCwd`，原样返回（回归口径一字不动）。
 *  2. **绝对路径**且解析结果**正是** `<userSpaceRoot>/<fde>/projects/<name>`（一级、name 合法目录名）
 *     ⇒ 归一返回 `~/projects/<name>`（宿主绝对路径绝不进 DB、进界面、下发 runner）。
 *     判前一律 `path.resolve` 规范化，防 `..` 穿越。
 *
 * 其余（绝对 `home/`、`cache/`、`platform/git`、`projects/<a>/<b>` 更深子目录、越界绝对路径、
 * 相对但非 `~/projects/`、空）⇒ `SessionError('validation_failed', ...)`，`details.field='cwd'`。
 * ⚠ **home / cache 也在拒列**（#890 收紧、非放宽）：runner 表达不了这些形态，留着就是静默回退。
 *
 * @param {string} cwd
 * @param {{ userSpaceRoot?: string, fdeName?: string|null }} ctx 绝对路径判定需要两者；
 *        缺 userSpaceRoot/fdeName（如账户无 fde）时，绝对路径一律拒（无法证明在 jail 内）。
 * @returns {string} 规范后的 cwd（一律 `~/projects/<name>`；绝对形式被折叠成 tilde 形态）
 */
export function validateRunCwd(cwd, { userSpaceRoot, fdeName } = {}) {
  if (typeof cwd !== 'string' || cwd.trim() === '') {
    throw new SessionError('validation_failed', 'cwd 不能为空', { en: 'cwd cannot be empty', details: { field: 'cwd' } });
  }
  const value = cwd.trim();

  // 形态 1：`~/projects/<name>`——交给既有校验器（其内部已拒 . / .. / 穿越），再过应用短 ID 闸（§8.5）。
  if (value.startsWith('~/')) {
    const norm = validateSessionCwd(value);
    assertApplicationDirName(CWD_RE.exec(norm)[1], value);
    return norm;
  }

  // 非绝对路径（如 `projects/x`、相对 `foo`）既不是会话约定也不可信 ⇒ 拒。
  if (!path.isAbsolute(value)) {
    throw new SessionError('validation_failed', 'cwd 必须是 ~/projects/<name> 或 jail 内的绝对路径', {
      en: 'cwd must be of the form ~/projects/<name> or an absolute path inside the jail',
      details: { field: 'cwd' },
    });
  }

  // issue #919-A：**绝对形态不得整条 trim 后再折叠**。Linux 目录名可合法含首尾空格（本仓项目名规则只禁
  // `/`、精确 `.`/`..`、控制字符），若把 `<jail>/projects/x `（尾巴带空格）先 trim 成 `x` 会折叠出
  // `~/projects/x`——指向另一个目录、且校验器不报错。故：传入的绝对路径字符串与其 trim 结果不同 ⇒ 直接拒。
  // 只收紧绝对支；`~/projects/<name>` 那一支的既有 trim 行为一字不动（会话约定形态，不制造新行为）。
  if (cwd !== value) {
    throw new SessionError('validation_failed', `绝对 cwd 不得带首尾空白（目录名本身可以合法含空格，先去掉空白会折叠成另一个目录）：${cwd}`, {
      en: `an absolute cwd must not carry leading/trailing whitespace (a directory name may legitimately contain spaces; trimming first would fold it into a different directory): ${cwd}`,
      details: { field: 'cwd' },
    });
  }

  // 形态 2：绝对路径 ⇒ 归一为 `~/projects/<name>`。判前一律 `path.resolve` 吃掉 `..`。
  // issue #1244 切片 6（application-shelf.md §5.2/§8.5）：先走**只读挂载专支** —— 主管只读 run 的 cwd 是
  // 容器内固定根 `/run/erix/projects_ro` 下的**两段安全段** `<reportUserId>/<applicationId>`（= subject
  // resolver 对 mode=readonly 派生的拷贝路径，§8.5「runner cwd 白名单只扩到派生主体路径」的只读一支）：
  //   · 逐字命中字面根 + 恰好两段；段名与 subject-resolver `safeSegment` 同口径（首字符字母数字、
  //     只含 [A-Za-z0-9._-]，天然排掉 `.`/`..`/`/`/控制字符 ⇒ 无穿越）；
  //   · 命中原样返回（容器内路径不折叠成 `~/projects/`，runner `resolveRunCwd` 认这条字面形态）；
  //   · 根本身/单段/更深子目录/非法段名，和其它任意绝对路径，照旧落回下方 jail 支路（越界即拒）。
  if (value === PROJECTS_RO_DEST || value.startsWith(`${PROJECTS_RO_DEST}/`)) {
    // PR #1387 评审 S5：根不再手抄字面，由 `PROJECTS_RO_DEST`（shared/jail-mounts 单一真值）派生。
    const ro = new RegExp(`^${PROJECTS_RO_DEST.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/([^/]+)/([^/]+)$`).exec(value);
    const safeRoSegment = (seg) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(seg) && !/[\x00-\x1f\x7f]/.test(seg);
    if (!ro || !safeRoSegment(ro[1]) || !safeRoSegment(ro[2])) {
      throw new SessionError('validation_failed', `只读 run 的 cwd 必须是 ${PROJECTS_RO_DEST}/<report_user_id>/<application_id> 两段安全段（根本身、单段、更深子目录与其它绝对路径一律拒）：${value}`, {
        en: `a readonly run cwd must be exactly ${PROJECTS_RO_DEST}/<report_user_id>/<application_id> with two safe segments (the root itself, single segments, deeper subdirectories and other absolute paths stay rejected): ${value}`,
        details: { field: 'cwd', root: PROJECTS_RO_DEST },
      });
    }
    return `${PROJECTS_RO_DEST}/${ro[1]}/${ro[2]}`;
  }
  const root = typeof userSpaceRoot === 'string' && userSpaceRoot.trim() !== '' ? userSpaceRoot : null;
  const fde = typeof fdeName === 'string' && fdeName.trim() !== '' ? fdeName.trim() : null;
  if (!root || !fde) {
    throw new SessionError('validation_failed', '绝对 cwd 需要 userSpaceRoot 与 fde_name 才能判定 jail 归属', {
      en: 'an absolute cwd requires userSpaceRoot and fde_name to determine which jail it belongs to',
      details: { field: 'cwd' },
    });
  }
  const jailRoot = userSpaceDir(root, fde); // `<userSpaceRoot>/<fde_name>`（#1216：宿主目录名不带 `fde-` 前缀，容器/网络名才带；resolve 已吃掉 `..`）
  const target = path.resolve(value);
  const rel = path.relative(jailRoot, target);
  // 逃出 jail（rel 为空/`.`/`..`/`..` 前缀/绝对）⇒ 拒（先于「是否 projects」判定，越界最严重）。
  if (rel === '' || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new SessionError('validation_failed', `cwd 越出用户 jail（${jailRoot}）：${value}`, { en: `cwd is outside the user jail (${jailRoot}): ${value}`, details: { field: 'cwd' } });
  }
  // issue #919-C：恢复 #890 误删的「jail 子目录白名单」这一支（API 契约：`details.allowed`）。
  // 越狱之后、projects/<name> 折叠之前：第一段子目录必须是允许当 run cwd 的 jail 子目录
  // （home / projects / cache；platform/git 等被排除 ⇒ 带 `allowed` 报出）。文案与键集合照旧字面。
  const firstSeg = rel.split(path.sep)[0];
  if (!JAIL_RUN_CWD_HOST_SUFFIXES.includes(firstSeg)) {
    const allowed = JAIL_RUN_CWD_HOST_SUFFIXES.join(', ');
    throw new SessionError('validation_failed', `cwd 所在 jail 子目录不可作 run 目录（允许：${allowed}）：${value}`, {
      en: `the jail subdirectory of cwd cannot be used as a run directory (allowed: ${allowed}): ${value}`,
      details: { field: 'cwd', allowed: JAIL_RUN_CWD_HOST_SUFFIXES },
    });
  }
  // jail 内还必须**正好**是 `projects/<name>` 一级，才能折叠成 `~/projects/<name>`：
  // rel 从 `<jailRoot>/projects` 起须恰为单段、非 . / ..、无分隔符、无控制字符。
  const name = path.relative(path.join(jailRoot, 'projects'), target);
  const singleLevelProject = name !== '' && name !== '.' && name !== '..'
    && !name.startsWith(`..${path.sep}`) && !name.includes(path.sep) && !/[\x00-\x1f\x7f]/.test(name);
  if (!singleLevelProject) {
    // home/、cache/、platform/git、projects/<a>/<b> 更深子目录：runner 都还原不出等价目录，留着=静默回退。
    throw new SessionError('validation_failed', `绝对 cwd 必须是 jail 内的 <userSpaceRoot>/<fde>/projects/<name> 一级目录（home/、cache/ 及更深子目录 runner 还原不出等价目录，一律拒）：${value}`, {
      en: `an absolute cwd must be exactly <userSpaceRoot>/<fde>/projects/<name>; home/, cache/ and deeper subdirectories cannot be reconstructed by the runner and are rejected: ${value}`,
      details: { field: 'cwd' },
    });
  }
  // §8.5（M2）：折叠后的目录名同样必须是应用短 ID——绝对形态只是同一目录的另一副面孔，不在闸上放它=绕过。
  assertApplicationDirName(name, value);
  return `~/projects/${name}`;
}

/**
 * §8.5（M2，#270102-29）：`~/projects/` 一级目录名必须是合法应用短 ID（§2.1「目录名 = 应用短 ID」）。
 * 旧任意目录名退役：书架（applications 注册表）是唯一真值，run 只能进注册表派生的目录。
 * 只读支（`PROJECTS_RO_DEST` 派生的两段路径，真值在 `shared/jail-mounts.js`）不受本闸管辖：
 * 它的段名判据是 safeSegment（主管拷贝面，第二段本就是应用 id），既有口径照旧（projects-ro.test.js 钉）。
 * 这里**不许**再抄一份容器根字面：`test/projects-ro.test.js` 的守卫只剥 `//` 行注释，块注释算代码面。
 */
function assertApplicationDirName(name, shown) {
  if (!APPLICATION_ID_RE.test(name)) {
    throw new SessionError('validation_failed', `应用目录名必须是合法 app_ 短 ID（§8.5：书架是唯一真值，任意旧目录名已退役）：${shown}`, {
      en: `the application directory name must be a valid app_ short id (§8.5: the shelf is the single source of truth; arbitrary legacy directory names are retired): ${shown}`,
      details: { field: 'cwd' },
    });
  }
}
/** 单条 user 消息内容上限（portal.md §4.3）。 */
export const MAX_MESSAGE_CONTENT_LENGTH = 100_000;

/**
 * 请求体校验（**纯函数，无 IO**）：返回裁剪后的 `{content, attachments}`；不合法一律 `SessionError`(400 validation_failed)。
 *
 * 为什么单独导出（F3 裁决 / reviewer M-7）：`handlePostMessage` 必须在**幂等包装之前**调用它——
 * 非法请求体要 400 且**不占用** Idempotency-Key 占位行；否则首次非法体先占位，同 key 的合法重试
 * 会因 request_hash 不同撞 409 idempotency_key_reuse（等于把一次笔误钉成永久 409）。
 * 同时它把 attachments 元素裁剪为实际消费的 `{kind, path, name?}` 子集，供请求 hash 复用。
 */
export function validateMessageBody(body) {
  const content = body?.content;
  if (typeof content !== 'string' || content.trim().length === 0) {
    throw new SessionError('validation_failed', 'content 必填且非空', { en: 'content is required and must not be empty', details: { field: 'content' } });
  }
  if (content.length > MAX_MESSAGE_CONTENT_LENGTH) {
    throw new SessionError('validation_failed', `content 过长（≤${MAX_MESSAGE_CONTENT_LENGTH} 字符）`, { en: `content is too long (≤${MAX_MESSAGE_CONTENT_LENGTH} characters)`, details: { field: 'content' } });
  }
  const raw = body?.attachments;
  if (raw !== undefined && !Array.isArray(raw)) {
    throw new SessionError('validation_failed', 'attachments 必须为数组', { en: 'attachments must be an array', details: { field: 'attachments' } });
  }
  const attachments = (raw ?? []).map((a) => {
    if (!a || typeof a !== 'object' || !['file', 'image'].includes(a.kind) || typeof a.path !== 'string' || !a.path) {
      throw new SessionError('validation_failed', 'attachments 元素须为 {kind: file|image, path, name?}', { en: 'each attachments element must be {kind: file|image, path, name?}', details: { field: 'attachments' } });
    }
    // 只保留实际消费的字段（多送的 UI 字段既不落库也不参与幂等 hash）
    return a.name === undefined ? { kind: a.kind, path: a.path } : { kind: a.kind, path: a.path, name: a.name };
  });
  return { content, attachments };
}

/** session 属主校验 + 取行；不存在/不属本人/已归档/非法 UUID 一律 404（不泄露存在性，portal.md §1.2 惯例）。
 *  P5：projects 表退役留档——不再 JOIN projects（project_id 可空，cwd 为权威绑定）。
 *  withMessageCount（issue #197）：仅 getSession 置 true——同一条 SQL 内嵌 messages 相关子查询带出
 *  会话消息总数（口径与 listSessions 的 message_count 同源：该会话 messages 表全量行数、含 synthetic、
 *  不按 role/synthetic/分页过滤）。写在这里而非另发 COUNT：零额外往返；其余调用方（postMessage/
 *  stop/archive/SSE 校验等）不带该列，热路径 SQL 逐字不变。
 *  includeArchived（issue #727，只有管理台只读浏览置 true）：默认 false 时
 *  「非 active ⇒ 404」那条分支逐字不变；true 才跳过它。属主校验照旧。 */
export async function fetchSession(
  pool, sessionId, userId,
  { forUpdate = false, withMessageCount = false, includeArchived = false } = {},
) {
  if (typeof sessionId !== 'string' || !UUID_RE.test(sessionId)) {
    throw new SessionError('not_found', '会话不存在', { httpStatus: 404, en: 'session not found' });
  }
  const lock = forUpdate ? ' FOR UPDATE' : '';
  // 与 listSessions 那条内嵌子查询逐字同款（索引同理：UNIQUE (session_id, seq) 首列等值 COUNT）。
  const countCol = withMessageCount
    ? `,\n            (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count`
    : '';
  const res = await pool.query(
    `SELECT s.id, s.user_id, s.project_id, s.cwd, s.title, s.title_source, ${llm.sessionBoundModelSelectSql('s.user_id')}, s.status, s.last_seq, s.origin, s.subject_type, s.kind, s.parent_session_id, s.parent_run_id${countCol}
       FROM chat_sessions s
      WHERE s.id = $1${lock}`,
    [sessionId],
  );
  const row = res.rows?.[0];
  if (!row || row.user_id !== userId) {
    throw new SessionError('not_found', '会话不存在', { httpStatus: 404, en: 'session not found' });
  }
  // issue #1356 评审 cp-2612310958-m6d9g5（BLOCKING）：agent-api 会话（`origin='agent_api'` 或
  // `subject_type='agent_api'`）不属于既有人机面。人机侧所有走本函数的路径（GET /api/sessions/:id、
  // stop、archive、coach、macro、queued-inputs、delegation、折叠原文……）一律 404，
  // 错误形状与「会话不存在」逐字相同（不泄露存在性）。agent-api 自己的读侧在 `agent-api.js`
  // 的 `assertAgentSession`（按 token 归属），不经这里；`internal.js#fetchSession` 是另一份，不动。
  if (row.origin === 'agent_api' || row.subject_type === 'agent_api') {
    throw new SessionError('not_found', '会话不存在', { httpStatus: 404, en: 'session not found' });
  }
  if (includeArchived !== true && row.status !== 'active') {
    throw new SessionError('not_found', '会话不存在', { httpStatus: 404, en: 'session not found' });
  }
  return row;
}

export async function assertSessionOwner(pool, { userId, sessionId }) {
  await fetchSession(pool, sessionId, userId);
}

/**
 * issue #94：keyset 游标编解码（不透明串）——base64url(JSON {u: updated_at ISO, i: id})。
 * 旧格式（纯 UUID）与任何非法值一律 validation_failed（游标与查询条件绑定，跨条件复用本就失效，
 * 严格拒绝比静默跳过安全）。
 */
export function encodeSessionCursor(row) {
  return Buffer.from(JSON.stringify({ u: rowToSession(row).updated_at, i: row.id }), 'utf8').toString('base64url');
}

export function decodeSessionCursor(cursor) {
  try {
    const obj = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    if (obj && typeof obj.u === 'string' && obj.u && typeof obj.i === 'string' && UUID_RE.test(obj.i)) {
      return { updatedAt: obj.u, id: obj.i };
    }
  } catch { /* 非法编码落入统一报错 */ }
  throw new SessionError('validation_failed', 'cursor 非法', { en: 'invalid cursor', details: { field: 'cursor' } });
}

/**
 * LIKE/ILIKE 通配符转义（issue #727 管理台搜索）：`\` 必须第一个转，
 * 否则会把后两条的转义符再转一次。
 */
function escapeLikePattern(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/**
 * 会话列表的筛选谓词（`listSessions` 游标式 / `listSessionsPaged` 页码式 **共用**）。
 * 返回 `{ where, params }`：`userId` 先占 `$1`，其余条件按序往后接。
 */
function sessionListFilters({ userId, projectId, cwd, includeArchived = false, q = null, excludeMacro = false, kind = null }) {
  const params = [userId];
  let where = includeArchived === true ? `user_id = $1` : `user_id = $1 AND status = 'active'`;
  if (excludeMacro === true) {
    // issue #1240：用户面撤掉「自动化」分组（#1043）后宏会话在前端滤会让页码式每页不足 10、total 偏大
    // ⇒ 过滤与 COUNT 同口径下沉到 SQL。NULL origin（旧行）视同非宏（`COALESCE` 缺失时 NOT LIKE 得 NULL 会误排）。
    where += ` AND (s.origin IS NULL OR s.origin NOT LIKE 'macro:%')`;
  }
  // issue #1288：会话判别式。默认（未传）**不列子 agent 会话**——侧栏列的是人机对话，而子会话是
  // 一次工具调用的产物（默认列出来会把侧栏变成子 run 列表）。**等值 `kind = 'main'`** 而不是
  // `kind <> 'subagent'`：值域封闭在迁移 0070 的 CHECK 里，将来再加第三种 kind 时，默认面
  // 不会静默把它放进来（那种漂移在列表上看不见）。
  // ⚠ NULL 不会漏：`kind` 是 `NOT NULL DEFAULT 'main'`（迁移 0070）⇒ 存量行已被 DEFAULT 覆盖，无 NULL 形态。
  if (kind === null || kind === undefined || kind === '') {
    where += ` AND s.kind = 'main'`;
  } else if (kind === 'main' || kind === 'subagent') {
    params.push(kind);
    where += ` AND s.kind = $${params.length}`;
  } else {
    // 非法值是「拼错了」而不是「不加过滤」：静默丢掉会让调用方以为自己要到了那一类。
    throw new SessionError('validation_failed', `kind 必须是 'main' 或 'subagent'`, {
      en: 'kind must be `main` or `subagent`',
      details: { field: 'kind' },
    });
  }
  // issue #1356（agent-api §5.3 item 11）：agent-api 会话（`origin='agent_api'` / `subject_type='agent_api'`）
  // 只属于 `/api/agent/*` 面，v1 不给人机面列表/导出可见（且 agent-api 自身无会话列表端点）。
  // ⚠ NULL 不误排：`origin` 有 `NOT NULL DEFAULT 'human'`，`subject_type` 可空（迁移 0075）⇒ 存量人机行
  // 两列都不是 'agent_api'，用 `IS NULL OR <> 'agent_api'` 精确只排 agent_api 行。
  where += ` AND (s.origin IS NULL OR s.origin <> 'agent_api')`;
  where += ` AND (s.subject_type IS NULL OR s.subject_type <> 'agent_api')`;
  if (projectId) {
    params.push(projectId);
    where += ` AND project_id = $${params.length}`;
  }
  if (cwd) {
    params.push(validateSessionCwd(cwd));
    where += ` AND cwd = $${params.length}`;
  }
  if (typeof q === 'string' && q.trim() !== '') {
    // 超长是「拼错了」而不是「不搜」：静默丢掉过滤会让管理员以为搜过了
    //（复审 MINOR 4）。全空白仍等于未传（地址栏里留个空格不该报错）。
    if (q.length > 100) {
      throw new SessionError('validation_failed', 'q 过长（≤100 字符）', {
        en: 'q is too long (≤100 characters)',
        details: { field: 'q' },
      });
    }
    params.push(`%${escapeLikePattern(q)}%`);
    const p = params.length;
    where += ` AND (title ILIKE $${p} ESCAPE '\\' OR cwd ILIKE $${p} ESCAPE '\\')`;
  }
  return { where, params };
}

/** 会话列表 SELECT 的列与 FROM（游标式与页码式共用一份，避免两处列清单漂）。 */
const SESSION_LIST_SELECT = `SELECT s.id, s.project_id, s.cwd, s.title, s.title_source, ${llm.sessionBoundModelSelectSql('s.user_id')}, s.last_seq, s.origin, s.kind, s.parent_session_id, s.parent_run_id, s.created_at, s.updated_at,
            (SELECT r.id FROM runs r WHERE r.session_id = s.id AND r.status IN ${ACTIVE_RUN_STATES} ORDER BY r.queued_at DESC LIMIT 1) AS active_run_id,
            -- issue #197：每会话消息数（侧栏列表展示）。口径与头部状态行同源（StreamPanel sessionStats ←
            -- getSession DTO 的 messages 长度）：= 该会话在 messages 表的全部行数，含 synthetic、
            -- 不按 role/synthetic/分页过滤，故 COUNT(*) 全量计数。
            -- 索引：messages 无 session_id 专列索引，但 UNIQUE (session_id, seq) 隐式唯一索引首列即
            -- session_id，等值 COUNT 可走该索引（schema baseline 冻结，不新增迁移）。
            (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count
       FROM chat_sessions s`;

/** 会话列表行 → DTO（游标式与页码式共用）。 */
function mapSessionListRow(r) {
  return {
    ...rowToSession(r),
    // issue #1288：判别式与父指针。列表默认只出 `main`（过滤在 `sessionListFilters`），所以
    // `kind='subagent'` 只会在调用方显式 `?kind=subagent` 时出现。
    // fake pool / 旧查询缺列 ⇒ `null`（不是 'main'：把「没查到」坐实成「主会话」就是谎）。
    kind: r.kind ?? null,
    parent_session_id: r.parent_session_id ?? null,
    parent_run_id: r.parent_run_id ?? null,
    active_run_id: r.active_run_id ?? null,
    message_count: Number(r.message_count), // 与头部状态行同源口径（见上方 SQL 注释）
  };
}

/** GET /api/sessions?project_id=&cwd=&cursor=&limit=（可选过滤，updated_at DESC, id DESC
 *  复合 keyset 分页 §1.3：默认 20、上限 100；issue #94）。
 *  P5：cwd 过滤为「该目录的会话列表」（directory-as-project §4 左栏；精确匹配会话绑定 cwd）。
 *  排序键为 (updated_at, id) 复合——仅按 updated_at 会在同时间戳记录间跳页（旧游标缺陷修复）。
 *  评审裁决（issue #94 瘦身）：q 搜索/total 计数已拆除（前端选择器降级为单次全量浏览），
 *  待 #88 标题自动生成后再评估是否加回。
 *  issue #727（管理台只读浏览，默认行为逐字节不变）：
 *    · includeArchived=true ⇒ where 去掉 status 条件（默认仍过滤 active）；
 *    · q 是**新增的可选参数**（不是恢复 #94 拆掉的搜索框）：非空白时按
 *      title/cwd 做 ILIKE 子串匹配（转义 \ % _ 并 ESCAPE 反斜杠）；
 *      **超长（>100 字符）⇒ 400 `validation_failed`（`details.field='q'`）**；
 *      未传 / 全空白 ⇒ 不加条件。
 * ⚠ 本函数只出**游标式** `{ items, next_cursor }`。用户面 `GET /api/sessions` 是**双形态**：
 *   `http.js` 的列表处理器按 `page` 是否存在切换——不带 `page` 走本函数，带 `page` 走同文件下方的页码式
 *   `listSessionsPaged`；管理台 `GET /api/admin/fdes/:fdeName/sessions` 恒页码式（走 `listSessionsPaged`）。
 */
export async function listSessions(
  pool, { userId, projectId, cwd, cursor, limit = 20, includeArchived = false, q = null, excludeMacro = false, kind = null },
) {
  const n = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const { where: baseWhere, params } = sessionListFilters({ userId, projectId, cwd, includeArchived, q, excludeMacro, kind });
  let where = baseWhere;
  if (cursor) {
    const boundary = decodeSessionCursor(cursor);
    params.push(boundary.updatedAt, boundary.id);
    where += ` AND (s.updated_at, s.id) < ($${params.length - 1}, $${params.length})`;
  }
  params.push(n + 1);
  const res = await pool.query(
    `${SESSION_LIST_SELECT}
      WHERE ${where}
      ORDER BY s.updated_at DESC, s.id DESC
      LIMIT $${params.length}`,
    params,
  );
  const items = res.rows.slice(0, n).map(mapSessionListRow);
  const nextCursor = res.rows.length > n ? encodeSessionCursor(res.rows[n - 1]) : null;
  return { items, next_cursor: nextCursor };
}

/**
 * 管理台会话列表的**页码式**分页（issue #1213 / §1.3 页码式；`GET /api/admin/fdes/:fdeName/sessions`）。
 *
 * 为什么另开一个函数而不是把 `listSessions` 改成页码式：两种形状各有调用方——管理台
 * `GET /api/admin/fdes/:fdeName/sessions` 恒页码式；用户面 `GET /api/sessions` 双形态（`http.js` 列表处理器按
 * `page` 是否存在切换：不带 `page` 走游标式 `listSessions`、带 `page` 走本函数）。保持两函数各自单一形状，
 * 两边共用 `sessionListFilters` 与列清单，口径不漂。
 *
 * `page` 从 1 开始（非法 ⇒ 1）、`page_size` 默认 10 / 上限 100（非法 ⇒ 10）；`total` 是与主查询
 * **同 WHERE** 的 `COUNT(*)`；稳定全序 `ORDER BY s.updated_at DESC, s.id DESC`；越界页 ⇒ 空
 * `items` + 真实元数据。筛选 `cwd` / `q` / `include_archived` 全部保留。
 */
export async function listSessionsPaged(
  pool, { userId, projectId, cwd, includeArchived = false, q = null, excludeMacro = false, kind = null, page, page_size },
) {
  const safePage = parsePageNumber(page);
  const safePageSize = parsePageSize(page_size);
  const { where, params } = sessionListFilters({ userId, projectId, cwd, includeArchived, q, excludeMacro, kind });
  const countRes = await pool.query(
    `SELECT COUNT(*)::int AS total\n       FROM chat_sessions s\n      WHERE ${where}`,
    [...params],
  );
  const total = Number(countRes.rows?.[0]?.total ?? 0);
  const pagination = paginationOf({ page: safePage, pageSize: safePageSize, total });
  // 越界页（含 total === 0）不跑主查询：极大 `page` 的 OFFSET 会超出 PostgreSQL 可表示范围报 DB 错。
  if (pagination.total_pages === 0 || safePage > pagination.total_pages) {
    return { items: [], pagination };
  }
  const listParams = [...params, safePageSize, (safePage - 1) * safePageSize];
  const res = await pool.query(
    `${SESSION_LIST_SELECT}
      WHERE ${where}
      ORDER BY s.updated_at DESC, s.id DESC
      LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
    listParams,
  );
  return {
    items: res.rows.map(mapSessionListRow),
    pagination,
  };
}

/**
 * POST /api/sessions —— 建会话（**只认主体三键**，§8.5 一次性切换，#270102-29 M2）。
 *   · 带 `cwd`/`project_id`（http.js 把两键归一进 `projectId` 形参）⇒ `400 validation_failed`，
 *     `details.field='cwd'` + `details.retired=['cwd','project_id']`。选 **400 而非 410**并写进 docs
 *     （裁决记录，口径同§8.5「无兼容窗口」）：端点本身仍在服务，退役的是两个入参键——参数校验
 *     失败用 validation_failed，不新开错误码、http 边界零新映射；资源级退役另有先例（项目写面/目录视图 410）。
 *     键在即拒（含空串/空白串）：不给旧客户端留「传了被默默忽略」的第二档。
 *   · 缺 `subject_type`（含空串/空白串）⇒ `400 validation_failed`，`details.field='subject_type'`。
 *   · **不再 mkdir**：「＋新建目录」语义随旧路径退役，目录归注册表（POST /api/applications 建行建目录，
 *     POST /api/applications/scan 收编存量）；fde_name/userSpaceRoot 预检也随 mkdir 一并移除。
 *   · agent_api 的创建路径（agent-api.js 自带 INSERT）不经这里，行为逐字不变。
 */
export async function createSession(pool, { userId, projectId, title, config, subjectType, subjectId, mode, subjectDeps, log = console }) {
  // 退役键判据（S3 / PR #1416 评审）：**键在即拒**——值只要不是 undefined/null 就算带了，
  // 空串与纯空白串同样拒。早先多了一道 `String(projectId).trim() !== ''`，让 `cwd:''` 漏了过去，
  // 与本函数头及 docs/api/portal*.md 写的「键在即拒（含空串/空白串）」对不上（docs 是真值，判据跟它）。
  if (projectId !== undefined && projectId !== null) {
    throw new SessionError('validation_failed', '建会话入参 cwd/project_id 已退役（§8.5）：只认 subject_type/subject_id/mode，目录归应用注册表（POST /api/applications 建行建目录、/api/applications/scan 收编存量）', {
      details: { field: 'cwd', retired: ['cwd', 'project_id'] },
      en: 'the cwd/project_id session-creation fields are retired (§8.5): only subject_type/subject_id/mode are accepted; directories come from the application registry (POST /api/applications creates, /api/applications/scan adopts)',
    });
  }
  // 判空口径沿用 #1379：`String(...).trim()`——空串/纯空白串 = 没带 ⇒ 当场拒（旧口径里「没带⇒走 cwd 路径」，
  // 而 cwd 路径已退役，两把尺合成一把：没带就是缺必填）。非空但类型不对原样交给解析器 fail-loud。
  if (subjectType == null || String(subjectType).trim() === '') {
    throw new SessionError('validation_failed', 'subject_type 为必填（§8.5）：建会话只认 subject_type/subject_id/mode', {
      details: { field: 'subject_type' }, en: 'subject_type is required (§8.5): session creation only accepts subject_type/subject_id/mode',
    });
  }
  // PR #1396 复审 nit 2：`log` 入参必须透传给 createSubjectSession（只读票复验拒答审计的告警面）。
  return createSubjectSession(pool, { userId, subjectType, subjectId, mode, title, subjectDeps, config, log });
}

/**
 * #1244 切片 3：主体驱动建会话（application-shelf §5.1/§5.3）。
 * 与旧 cwd 路径的差异都是设计而非疏漏：
 *   ① cwd 由解析器派生（§5.3「arbitrary cwd is not accepted」），**不再 mkdir**——「＋新建目录」语义随旧端点退役
 *      （§8.5 一次性切换；应用目录的创建归注册表 API 切片）。
 *   ② agent_api/legacy 等主体 cwd 合法地为 NULL（无 workspace），所以不查 fde_name、不需要 userSpaceRoot。
 *   ③ title 规则与旧路径逐字同款（显式传 = 'manual'，缺省 'auto'，≤200 字符）。
 * SubjectError → SessionError：同 code/httpStatus/details/en，http.js 既有 SessionError 映射零改动。
 */
async function createSubjectSession(pool, { userId, subjectType, subjectId, mode, title, subjectDeps, config, log = console }) {
  if (title !== undefined && (typeof title !== 'string' || title.length > 200)) {
    throw new SessionError('validation_failed', 'title 必须为 ≤200 字符的字符串', { en: 'title must be a string of at most 200 characters', details: { field: 'title' } });
  }
  let resolved;
  try {
    resolved = await resolveSessionSubject({
      subjectType, subjectId, mode, actorId: userId, deps: subjectDeps ?? defaultSubjectDeps(pool),
    });
  } catch (err) {
    if (err instanceof SubjectError) {
      throw new SessionError(err.code, err.message, { httpStatus: err.httpStatus, details: err.details, en: err.en });
    }
    throw err;
  }
  const titleSource = title === undefined ? 'auto' : 'manual';
  // 应用货架片 10（§8.6 建会话点）：mode=readonly 的 application 主体会话——建之前先复验一次只读票
  // （授权仍在 + 宿主侧拷贝仍在盘）。resolver 已校过「此刻授权」，这里多钉的是「拷贝真在盘」（拷未发
  // /已被撤 ⇒ 不能建一个进去发现空目录的会话）。复验不过 ⇒ 翻成 SessionError（与 SubjectError 同形状，
  // http 映射零新增）；config.userSpaceRoot 拿不到 ⇒ requireCopy=false（降级只查授权，不阻断建会话）。
  if (resolved.mode === 'readonly' && resolved.subject_type === 'application') {
    const sup = await pool.query(`SELECT fde_name FROM users WHERE id = $1`, [userId]);
    try {
      await revalidateReadonlyRunTicket({
        pool, userSpaceRoot: config?.userSpaceRoot,
        requireCopy: Boolean(config?.userSpaceRoot),
        supervisorUserId: userId, supervisorFdeName: sup.rows?.[0]?.fde_name ?? null,
        subjectType: resolved.subject_type, subjectId: resolved.subject_id,
        mode: resolved.mode, cwd: resolved.cwd,
      });
    } catch (err) {
      if (err?.name === 'ProjectsRoError') {
        await auditRevalidateRejection({ pool, actorId: userId, point: 'create_session', applicationId: resolved.subject_id, code: err.code, log });
        throw new SessionError(err.code, err.message, { httpStatus: err.httpStatus, details: err.details, en: err.en });
      }
      throw err;
    }
  }
  // issue #1081 口径同上：不写 `model` 列，DTO 由派生子查询给；origin 按解析器声明（agent_api 主体 =
  // 'agent_api'，其余 = 缺省 'human'，与列 DEFAULT 同值 ⇒ 人机主体行为与列默认逐字一致）。
  const res = await pool.query(
    `INSERT INTO chat_sessions (user_id, cwd, title, title_source, subject_type, subject_id, mode, origin)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, user_id, project_id, cwd, title, title_source, ${llm.sessionBoundModelSelectSql('chat_sessions.user_id')}, status, last_seq, created_at, updated_at`,
    [userId, resolved.cwd, title ?? '', titleSource, resolved.subject_type, resolved.subject_id, resolved.mode, resolved.origin ?? 'human'],
  );
  return rowToSession(res.rows[0]);
}

/** coach DTO 里的时间戳一律出 ISO 字符串（无 ⇒ null）；Date / ISO 串 / epoch ms 都能吃。 */
function coachIso(v) {
  if (v == null) return null;
  const n = v instanceof Date ? v.getTime() : (typeof v === 'number' ? v : Date.parse(String(v)));
  return Number.isFinite(n) ? new Date(n).toISOString() : null;
}
/** coach DTO 派生要毫秒数喂 deriveCoachState（Number(ISO 串)=NaN 会把闸算错，故先归一）。 */
function coachMs(v) {
  if (v == null) return null;
  const n = v instanceof Date ? v.getTime() : (typeof v === 'number' ? v : Date.parse(String(v)));
  return Number.isFinite(n) ? n : null;
}

/**
 * 进度教练 DTO（工单 §3，逐键；三处读侧——GET /coach、PUT /coach、GET /sessions/:id 的 `session.coach`——**共用这一份形状**）。
 *
 * - `coach` 缺省（无 `session_coach` 行）⇒ 全默认「关」形状，**不建行**：
 *   `{enabled:false, interval_ms:1200000, state:'off', nudge_count:0, 其余 null}`。
 * - `state` 是**派生值**（`deriveCoachState`，设计稿 §11），不是列。
 * - `next_check_at` = 最后终态 run 的 `ended_at` + `effectiveIntervalMs(coach)`；无 run ⇒ null。
 *   （传入的 `lastRunEndedAt` 来自读侧那条 LEFT JOIN LATERAL 的 `last_run_ended_at`。）
 */
export function buildCoachDto({ coach, lastRunEndedAt, now } = {}) {
  const nowMs = coachMs(now) ?? Date.now();
  if (!coach) {
    return {
      enabled: false, interval_ms: COACH_DEFAULT_INTERVAL_MS, state: 'off', nudge_count: 0,
      checked_at: null, ticked_at: null, nudged_at: null, next_check_at: null,
      last_verdict: null, last_advice: null, last_error: null, disabled_reason: null,
    };
  }
  const endedAt = coachMs(lastRunEndedAt);
  const nextMs = endedAt == null ? null : endedAt + effectiveIntervalMs(coach);
  return {
    enabled: coach.enabled === true,
    interval_ms: coach.interval_ms ?? COACH_DEFAULT_INTERVAL_MS,
    state: deriveCoachState({
      coach: {
        ...coach,
        judging_at: coachMs(coach.judging_at),
        ticked_at: coachMs(coach.ticked_at),
        created_at: coachMs(coach.created_at),
      },
      now: nowMs,
      nextCheckAt: nextMs,
    }),
    nudge_count: Number(coach.nudge_count) || 0,
    checked_at: coachIso(coach.checked_at),
    ticked_at: coachIso(coach.ticked_at),
    nudged_at: coachIso(coach.nudged_at),
    next_check_at: nextMs == null ? null : new Date(nextMs).toISOString(),
    last_verdict: coach.last_verdict ?? null,
    last_advice: coach.last_advice ?? null,
    last_error: coach.last_error ?? null,
    disabled_reason: coach.disabled_reason ?? null,
  };
}

/**
 * 读一个会话的教练 DTO（**单条查询**：coach 行 LEFT JOIN LATERAL 最后终态 run 的 `ended_at`）。
 * 无 `session_coach` 行 ⇒ 0 行 ⇒ 默认「关」DTO，**不建行**（设计稿 §3 / 工单 §3）。
 * 不做属主校验（getSession 已先 `fetchSession` 挡过）；coach-routes 的 GET 侧同用本函数。
 */
export async function fetchCoachDto(pool, sessionId, { now } = {}) {
  const res = await pool.query(
    `SELECT c.enabled, c.interval_ms, c.nudge_count, c.fail_count,
            c.checked_at, c.ticked_at, c.nudged_at, c.judging_at,
            c.last_verdict, c.last_advice, c.last_error, c.disabled_reason,
            c.created_at,
            r.ended_at AS last_run_ended_at
       FROM session_coach c
       LEFT JOIN LATERAL (
         SELECT ended_at FROM runs
          WHERE session_id = c.session_id AND status IN ('finished','failed')
          ORDER BY queued_at DESC LIMIT 1
       ) r ON true
      WHERE c.session_id = $1`,
    [sessionId],
  );
  const coach = res?.rows?.[0] ?? null;
  return buildCoachDto({ coach, lastRunEndedAt: coach?.last_run_ended_at ?? null, now });
}

/**
 * GET /api/sessions/:id —— 会话详情 + 消息列表 + last_seq + active_run_id（§4.1 ChatSession 契约）。
 * 消息 keyset 分页（§1.3）：默认/无 cursor 取**最新** limit 条（升序返回）；cursor=更早一批的最小 seq，取 seq < cursor 的最新一批。
 * includeMessages=false 供 SSE 仅校验 session/last_seq 时使用，避免无用 transcript 读取。
 */
export async function getSession(
  pool, {
    userId, sessionId, limit = 20, messagesCursor,
    includeMessages = true, includeArchived = false,
  },
) {
  // issue #197：withMessageCount → 会话总数与属主校验同一条 SQL 取回（见 fetchSession）。
  // issue #727：includeArchived 默认 false ⇒ fetchSession 的 404 分支逐字不变。
  const s = await fetchSession(
    pool, sessionId, userId, { withMessageCount: true, includeArchived },
  );
  const n = Math.min(Math.max(Number(limit) || 20, 1), 100);
  // 多取 1 条（n + 1）用于判断「还有更早消息」——与 listSessions 同一手法；
  // 旧写法 LIMIT 恰好 n ⇒ rows.length > n 恒假 ⇒ next_cursor 恒 null（游标翻不到更早）。
  const params = [sessionId, n + 1];
  let where = `session_id = $1`;
  if (messagesCursor != null) {
    if (!Number.isInteger(Number(messagesCursor)) || Number(messagesCursor) < 1) {
      throw new SessionError('validation_failed', 'cursor 必须为正整数', { en: 'cursor must be a positive integer', details: { field: 'cursor' } });
    }
    params.push(Number(messagesCursor));
    where += ` AND seq < $3`;
  }
  const msgs = includeMessages
    ? await pool.query(
      // 内容双写尚未停（下一单），但锚点侧只还需要合成行的内容：
      // 用户/助手正文一律由官方投影提供（契约 ④：无证据留空，不读 messages.content 兜底）。
      // issue #346：额外取 `cancelled_at` 带给投影（起跑前被取消的那句输入的「删除标记」）。
      // ⚠ 只加在这一条锚点查询上；下面 :445 那条 `transcript_rounds` 查询**一字不动**（引擎侧过滤
      // 在 `transcript-store.js` 里做，界面侧必须照旧看得见这一句）。
      `SELECT id, run_id, seq, role,
              CASE WHEN synthetic THEN content END AS content,
              synthetic, attachments, cancelled_at, created_at
         FROM messages WHERE ${where} ORDER BY seq DESC LIMIT $2`,
      params,
    )
    : { rows: [] };
  const hasOlder = msgs.rows.length > n; // 多取的 1 条存在 ⇒ 还有更早消息
  if (hasOlder) msgs.rows.pop();
  msgs.rows.reverse(); // 升序返回
  const userAnchors = msgs.rows.length > 0
    ? await pool.query(
      // Seed / 引擎轮 / 历史快照行没有 message ID（投影的 meta.dedupKey 是轮级键），
      // 故仅这类行仍保留锚点文本做精确内容匹配；`:input:<messageId>` 行走 meta.dedupKey 映射，不读此列。
      `SELECT id, run_id, seq, synthetic, content AS anchor_text, created_at
         FROM messages WHERE session_id = $1 AND role = 'user' ORDER BY seq ASC`,
      [sessionId],
    )
    : { rows: [] };
  const transcript = msgs.rows.length > 0
    ? await pool.query(
      // 0.16.0 同 round 保序：同 (transcript_key, round) 多行按持久化追加序（append_seq，迁移 0016）
      // 排列，created_at 存在完全相同的行、无法确定性还原 → 对话流 DTO 行序才可复现。
      `SELECT run_id, round, dedup_key, record, created_at, append_seq
         FROM transcript_rounds WHERE transcript_key = $1
         ORDER BY round ASC, append_seq ASC`,
      [sessionId],
    )
    : { rows: [] };
  // 把 append_seq 降级为非可枚举（同轮展示排序读得到、DTO/deepEqual 看不见）；cp-2701011054 P2。
  stampAppendSeqNonEnumerable(transcript.rows);
  const active = await pool.query(
    `SELECT id, status FROM runs WHERE session_id = $1 AND status IN ${ACTIVE_RUN_STATES} ORDER BY queued_at DESC LIMIT 1`,
    [sessionId],
  );
  // issue #283/#303：旧的「宿主 `tool_calls.duration_ms` 回落」查询已随 #303 退役（时长只来自引擎
  // 投影的 toolCalls[].durationMs），故这里不再取 `tool_calls`。下面 `anchorRunIds` 是本批锚点
  // 涉及的 run 集（锚点分页窗口已是 run 的超集），现在的**唯一**消费者是下面的 textualized 诊断查询。
  const anchorRunIds = [...new Set(msgs.rows
    .map((row) => row.run_id)
    .filter((runId) => typeof runId === 'string' && runId !== ''))];
  // issue #243：这一批锚点涉及的 run 里，哪些终态合成了 `textualized_tool_call` 诊断事件（终局正文是被
  // 文本化的工具调用）。只取本批 run；命中与否只看有无这一行（不取 payload）。
  // 诊断事件由 portal 在终态事务内合成（`internal.js#finishRun`）⇒ 刷新后仍在（已进 `HISTORY_EVENT_TYPES`）。
  const textualizedEventRows = anchorRunIds.length > 0
    ? await pool.query(
      `SELECT DISTINCT run_id FROM run_events
         WHERE run_id = ANY($1::uuid[]) AND type = 'textualized_tool_call'`,
      [anchorRunIds],
    )
    : { rows: [] };
  const textualizedRunIds = new Set(
    (Array.isArray(textualizedEventRows?.rows) ? textualizedEventRows.rows : [])
      .map((row) => row?.run_id)
      .filter((runId) => typeof runId === 'string' && runId !== ''),
  );
  // issue #1347 切片 C（erix-agent 0.44）：轮记录那份 `foldedFacts` 已停写 ⇒ 新账本的折叠事实只在 `folds`
  // 通道一份。展示横幅（`collectTranscriptFacts` 读 `record.foldedFacts`）要先把它投影回切点那一轮，
  // 否则新会话的折叠横幅 summary 消失。读不动通道 ⇒ 退回未投影（旧账本逐字不变，不因投影而报错）。
  if (transcript.rows.length > 0) {
    const foldRows = await selectFoldRows(pool, { key: sessionId }).catch(() => []);
    if (foldRows.length > 0) {
      const projected = projectFoldFactsOntoRoundRecords(transcript.rows.map((row) => row.record ?? {}), foldRows);
      transcript.rows.forEach((row, i) => { row.record = projected[i]; });
    }
  }
  // #451：`transcript.rows` 只扫这一次——折叠事实与压缩层聚合同源（不另发 SQL）。
  const facts = collectTranscriptFacts(transcript.rows);
  // issue #261231-09（方案 C）：未物化的 pending 输入造伪行，**只喂展示投影**（`facts` 已用原始行算好，
  // 伪行不污染折叠/压缩事实）。零待办/读不动 ⇒ 空 ⇒ 逐字不变。引擎刚物化后真行已在 messages/轮行 ⇒ 不重复。
  const pendingRows = msgs.rows.length > 0
    ? await collectPendingInputRows(pool, { sessionId, transcriptRows: transcript.rows }).catch(() => [])
    : [];
  const projection = projectSessionMessages({
    sessionId,
    anchors: msgs.rows,
    userAnchors: userAnchors.rows,
    transcriptRows: pendingRows.length > 0 ? [...transcript.rows, ...pendingRows] : transcript.rows,
    // issue #243：带 `textualized_tool_call` 诊断的 run 集合 ⇒ 投影给对应助手气泡挂中性状态标记。
    textualizedRunIds,
    // #451：**同一趟扫描**的产物既喂投影（折叠摘要/折叠替代物），又喂下面的
    // `session.compaction` 聚合——成本红线：对 `transcript_rounds` 的查询次数不变。
    facts,
  });
  // #370：未投递的输入队列快照（`queued_messages`）**不在这里取**，由 `http.js handleGetSession`
  // 在 DTO 出口挂上。两个理由，都不是洁癖：
  //   ① 依赖方向——`queued-inputs.js` 必须能 import 本文件（它要复用 `postMessage` 这条唯一发送路），
  //      本文件再 import 它就是循环；ESM 靠函数声明提升能跑，但那是**运气不是设计**，
  //      将来谁把某个依赖改成模块级常量求值就会炸成 undefined。
  //   ② 只有 `GET /api/sessions/:id` 这一个入口需要它（SSE 首连那条 `includeMessages:false` 不需要），
  //      放在 DTO 出口比在数据层无条件多打一条查询更诚实。
  return {
    session: {
      ...rowToSession(s),
      // issue #1288：子 agent 会话走同一个视图，零特判——但读侧要能看出它是子（UI 下一单要用）。
      // 列由 `fetchSession` 的 SELECT 带出；缺列 ⇒ null（不是 'main'）。
      kind: s.kind ?? null,
      parent_session_id: s.parent_session_id ?? null,
      parent_run_id: s.parent_run_id ?? null,
      active_run_id: active.rows[0]?.id ?? null,
      // issue #197：会话消息总数（前端头部状态行的权威源）。口径与列表 API 的 message_count 同源
      // （fetchSession 内嵌相关子查询：messages 全量行数、含 synthetic、不受下方 limit 分页窗口影响）。
      // fake pool 缺列时置 null（前端按「缺失」回退已加载条数），真库恒为数字。
      message_count: s.message_count == null ? null : Number(s.message_count),
      // #451：压缩层累计观测（**键缺席而非零**）——一条 `compactionStats` 都没有（或全部层
      // `triggered === 0`）⇒ 整个键不给：前端据此一个字节都不渲染（不是「0 次压缩」）。
      // 零 DDL：数据源是引擎已经写进轮记录的 `record.compactionStats`，读侧聚合，存量与新 run 同时覆盖。
      ...(facts.compaction === null ? {} : { compaction: facts.compaction }),
      // #816 第②步：会话级折叠索引（**恒在**，无折叠为 `[]`）——与上面 `compaction` 的「键缺席而非零」**不同**：
      // `folds` 是**列表**，空列表本身就是完整答案；`compaction` 是**聚合对象**，缺席才表示「一条统计都没有」。
      // 别把两者「统一」成同一种缺席语义。数据源是同一趟 `transcript_rounds` 扫描（`collectTranscriptFacts`
      // 派生），**不受 `messages` 的 LIMIT 窗口限制** ⇒ 折叠落在窗口之外前端也收得到。每项口径复用 `folded.facts`。
      folds: facts.folds,
      // coach S3（工单 §3）：教练状态 DTO。派生值 + 无行=关不建行，见 buildCoachDto / docs/api/portal.md §4。
      // 属主/存在性/归档已由上面的 fetchSession 挡过（404 不泄露存在性）；无 coach 行 ⇒ 默认「关」DTO，绝不因此报错。
      coach: await fetchCoachDto(pool, sessionId, { now: Date.now() }),
    },
    messages: projection,
    last_seq: Number(s.last_seq),
    // 还有更早的消息时给出 cursor（客户端用它取历史；对齐 §1.3 响应形状）
    next_cursor: hasOlder ? Number(msgs.rows[0].seq) : null,
  };
}

/**
 * issue #189：折叠原文只读端点（GET /api/sessions/:id/folded/:round）。
 * 属主/存在性/active 校验同 fetchSession 口径（非属主/不存在一律 404，不泄露存在性）。
 *
 * ⚠ **口径已由 #375 改了一遗**：旧行为是“取该 round 那一行的归档”（`folded_payload` 列优先、
 * 存量行回退 `record.foldedPayload`，为空一律 404）。那在 erix-agent 0.25.0 之前“意外成立”——
 * 当时每次折叠都把 `from:1` 的全量写进归档，所最新那一行就是全部原文。0.25.0（erix-agent#461）
 * 把归档改成**本轮新增的有界差分**（会话级内容去重 + 默认 256 KiB 夹断，超限保尾丢头，丢弃量记在
 * `record.foldedPayloadMeta`）⇒ 只读归档现在只能给出**残缺**，去重全吸收时甚至是**空**，而旧口径会回
 * `404 folded_payload_not_found`、前端渲染成「原文已不可用（上游未保留折叠前载荷）」——假话。
 *
 * 新口径（契约 host-consumer-contract：原文在各自的轮行里，`foldedRoundRange`/`navigationRecord` 才是
 * 有界指针，宿主不得把截断/缺失读成丢数据）：
 *   ① 有 `foldedRoundRange` ⇒ **从同会话已有轮行重建**（`source:'rebuilt'`，可证无损：账本 append-only
 *     且全站 `DELETE FROM transcript_rounds` 零命中）；行数超 `FOLDED_REBUILD_MAX_ROWS` 只置 `truncated`。
 *   ② 无 range（或 range 内一行正文都没有）⇒ 退回归档（`source:'archive'`，#195 列优先/record 回退不变）。
 *   ③ 两条都拿不出正文 ⇒ `404 folded_payload_not_found`（语义收窄为“这个范围真的一行都没有”）。
 * 返回形状**向后兼容**：`{ round, turns }` 一字未动，新增 `source`/`truncated`/`dropped_messages` 三个可选键。
 */
const FOLDED_REBUILD_MAX_ROWS = 2000; // 扫描上限与 U7 recall 同尺（internal.js `recallTranscript` 先例）
// 一个 round 的行数极小（引擎轮行 + 若干消息行 + **折叠那一行**），取全再挑一次的代价就是一次索引扫。
const FOLD_ROW_SCAN_LIMIT = 64;

/**
 * **同一个 round 有多行，折叠指针只长在折叠那一行上**（真机 `9e0c8a17` round 100 实测 4 行：
 * `append_seq` 1818/1819/1820 是轮行与消息行、`folded_payload` 为 JSON `null`，折叠行是**最后**那条
 * 1821：`folded = true`、带 `foldedRoundRange`、归档 550 KB）。
 * ⇒ 旧口径 `ORDER BY append_seq ASC LIMIT 1` 挑中的是**没有归档的那一行**，于是「账本里明明有原文」
 * 被读成 `404 folded_payload_not_found`，前端渲染成「原文已不可用（上游未保留折叠前载荷）」——
 * 这就是 #375 那声「假 404」的真病根（跟 erix-agent 0.25.0 的差分归档**无关**，两个病叠在一起）。
 * 挑选次序：① `folded === true` 且带 range 或正文 ② 任意带 range 的行 ③ 任意带正文的行 ④ 交回 null
 * （调用方退到「第一行」，保持旧行为：一条归档都没有时仍然 404，不误判成有）。
 */
function pickFoldCarrierRow(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const hasRange = (row) => normalizeFoldedRoundRange(row?.record?.foldedRoundRange) !== null;
  const hasPayload = (row) => (Array.isArray(row?.folded_payload) && row.folded_payload.length > 0)
    || (Array.isArray(row?.record?.foldedPayload) && row.record.foldedPayload.length > 0);
  return list.find((row) => row?.folded === true && (hasRange(row) || hasPayload(row)))
    ?? list.find(hasRange)
    ?? list.find(hasPayload)
    ?? null;
}

export async function getFoldedPayload(
  pool, { userId, sessionId, round, log, includeArchived = false },
) {
  await fetchSession(pool, sessionId, userId, { includeArchived });
  const n = Number(round);
  if (!Number.isInteger(n) || n < 0) {
    throw new SessionError('validation_failed', 'round 必须为非负整数', { en: 'round must be a non-negative integer', details: { field: 'round' } });
  }
  const res = await pool.query(
    `SELECT round, folded, folded_payload, record FROM transcript_rounds
      WHERE transcript_key = $1 AND round = $2
      ORDER BY append_seq ASC LIMIT $3`,
    [sessionId, n, FOLD_ROW_SCAN_LIMIT],
  );
  // #195 一致性：列优先、record.foldedPayload 回退（存量行列值为 NULL、原文只在 record 里，不得误 404）。
  // ⚠ 必须**挑折叠那一行**而不是取该轮第一行，理由见 `pickFoldCarrierRow`（#375 真病根）。
  const row = pickFoldCarrierRow(res.rows) ?? res.rows?.[0] ?? null;
  const payload = Array.isArray(row?.folded_payload)
    ? row.folded_payload
    : (Array.isArray(row?.record?.foldedPayload) ? row.record.foldedPayload : null);
  const range = normalizeFoldedRoundRange(row?.record?.foldedRoundRange);
  const meta = row?.record?.foldedPayloadMeta;
  const droppedMessages = Number.isSafeInteger(meta?.droppedMessages) && meta.droppedMessages > 0 ? meta.droppedMessages : 0;

  // ① 有范围 ⇒ 以账本为准重建（#375 主路）。归档只能给差分，而横幅说的是整个范围。
  if (range) {
    const rebuilt = await rebuildFoldedRange(pool, { key: sessionId, range, log });
    if (rebuilt.turns.length > 0) {
      return {
        round: n, turns: rebuilt.turns, source: 'rebuilt',
        truncated: rebuilt.truncated || droppedMessages > 0, dropped_messages: droppedMessages,
      };
    }
    // 重建空（range 内一行正文都没有：极端旧账本 / range 越界）→ 落回 ②，不误 404。
  }
  // ② 无 range（或重建为空）：归档本身就是全部可用原文，它非空即完整（不存在“只给一段”的歧义）。
  if (Array.isArray(payload) && payload.length > 0) {
    return {
      round: n, turns: projectTranscriptForDisplay([{ round: n, messages: payload }]), source: 'archive',
      truncated: droppedMessages > 0, dropped_messages: droppedMessages,
    };
  }
  // ③ 两条路都拿不出正文 ⇒ 这时候才真的叫“没有原文”。
  throw new SessionError('folded_payload_not_found', '折叠内容不存在', { httpStatus: 404, en: 'folded payload not found' });
}

/** `foldedRoundRange` 形态校验：两个非负整数且 from ≤ to；其余-shape 一律当“无范围”。 */
function normalizeFoldedRoundRange(raw) {
  const from = raw?.from;
  const to = raw?.to;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return null;
  if (from < 0 || to < from) return null;
  return { from, to };
}

/** 消息的 content block 数组（字符串 content 与上游一样当「没有 block」；非对象块丢掉）。 */
function contentBlocks(content) {
  return Array.isArray(content) ? content.filter((block) => block !== null && typeof block === 'object') : [];
}

/**
 * issue #387：**纯读侧**把 `tool_result` 挂回带它那次 `tool_use` 的那条记录，再喂上游投影。
 *
 * 病根（实测 `resultPreview` **0/98**）：erix-agent 0.23+ 一轮是**多行**落盘的
 * （`:msg:<n>:0` = assistant 的 `tool_use`，`:msg:<n>:1..k` = 每个 `tool_result` 各一行，
 * `:engine:round:<n>` 载体的 `messages` 是空数组），而 `rebuildFoldedRange` 把**每行各自一条记录**
 * 喂给 `projectTranscriptForDisplay`。上游的配对函数 `toolResultsOf`（`src/display/projection.js`）
 * **只扫本条记录的 `messages`** ⇒ 结果块与调用块分家 ⇒ 每个 `toolCalls[]` 项只有 `name`/`argsSummary`，
 * 「调了什么」看得见、「返回了什么」全丢（#384 之后渲染器已经会画工具行，缺的就是这一件）。
 * 主消息流没这个病，是因为 `session-view.js` 在喂投影前先过了一遍读侧折叠
 * （`transcript-fold.js`，把消息行折回轮行）——**同一条「先配对再投影」的口径**。
 *
 * 为什么是「挂记录」而不是「折行」：本端点的 SQL 只取 `round, messages`（不取 `record`/`dedup_key`），
 * 折叠闸要的是 record 级形状；而重建面要的只有「让上游能配上对」这一件事。于是这里做**最小动作**：
 * 按 `tool_use_id` 在本 range 内建结果索引，把**缺结果的那些块原样**（同一个块对象引用，不改写任何字段）
 * 追加成一条 `{role:'user', content:[…tool_result 块…]}` 挂到带 `tool_use` 的那条记录末尾，
 * **配对仍由上游做** ⇒ `resultPreview`/`isError`/`executionStatus`/`durationMs` 与主消息流**同一把尺**，
 * 本站不复制第二套预览/截断规则（#95 红线：不向上游形状注入字段）。
 *
 * 三条不伪造的边界（判据 ②）：
 *   · 本 range 内**查不到** `tool_use_id` ⇒ 不追加任何东西 ⇒ 上游连 `resultPreview` 这个**键都不写**
 *     （上游对配不上的调用就是缺键，不是空串）；
 *   · 结果**本来就在同一条记录里**（0.22 老账本、或同轮单行）⇒ 不重复追加（幂等，输出逐字节不变）；
 *   · 只有 `tool_use` 没有 `id`（旧记录形状）⇒ 跳过，不猜。
 * 追加的那条消息**只有 tool_result 块**，上游 `textOf()` 对它是空串 ⇒ 走的是「model plumbing」那条
 * `continue`（`projection.js` 原注释）⇒ **不会多冒一个 user turn**（判据里用 turn 计数钉住）。
 *
 * ⚠ **配对先看「调用身份」，身份缺席才退回看「位置」**（issue #562）。
 * 为什么「只比 `tool_use_id` + 位置」不够：上游明写 provider `id` **不能当跨轮调用身份**
 * （`erix-agent/src/tool-fact.js:150` 附近「provider id 不保证 run 内唯一（issue #284）」），
 * 于是「同一个 `id` 两条调用」是**合法形状**；位置序 `call(OLD) < call(NEW) < res(NEW) < res(OLD)`
 * 时旧调用会拿到**新调用**那份结果当预览 —— 界面显示一条看着合理但**错**的结果（错内容比缺内容更难发现）。
 * 块上本来就带着可用的身份键：调用侧 `tool_use.erix.toolCallKey`（`tool-fact.js:269` `ensureToolCallKeyOnBlock`），
 * 结果侧**只有「中断重放」那条路**才写（`erix-llm-kit/src/loop/orchestrator.js:5511`、`:5539`，
 * 普通执行路径的 `executeToolBlock` 不写）⇒ 只能「键在就按键精确配，键缺席才退回就近」；
 * **不许把「按 id 扫历史」当身份**（上游明令禁止，等于把串号从 `id` 搬进 key）。
 *
 * 配对优先级（`seq` 是全局单调计数，按「记录顺序 → 消息顺序 → 块顺序」发放，记录顺序就是 SQL 的
 * `ORDER BY round ASC, append_seq ASC` ⇒ `seq` 就是账本里的真实先后）：
 *   ⓪ **键精确配**：调用块带非空 `erix.toolCallKey` ⇒ 在桶里找 `key === call.key` **且尚未被别的调用
 *      消费**的那条（两侧都带键才配得上；只有一侧有键 ⇒ 配不上，退到 ①）；
 *   ① 键缺席 / 键没配上 ⇒ 取该 `tool_use` **之后**最近的**未被消费**的同 id 结果（正常形状：结果行紧跟在调用行后面）；
 *   ② 之后一条都没有 ⇒ 回退取**之前**最近的一条未被消费的（resume 复放：`:round:<n>:resume` 行重发旧调用，
 *      它的结果落在前面；真库实测 6 个跨轮复用的 id 全是这一类 的取证读数）；
 *   ③ 同 id 的结果**全部已被别的调用消费** ⇒ 仍按就近复用一条，**不宁可不挂**（#541 判据② 的 resume
 *      复放形状就是「两条调用共用前面那一份结果」，那里全 range 只有那一份结果，不挂就退化成缺键）；
 *   ④ 一条都没有 ⇒ 不追加（回到判据 ② 的「缺键不伪造」）。
 * ①② 与 ③ 都只看**位置**、不看插入顺序 ⇒ first-wins 与 last-write-wins 一样错。
 *
 * ⚠ **每个结果块最多被一个调用消费**（`consumed` 按**块引用**记）：旧版本只有「同一条记录内去重」，
 * 于是两条调用会共用同一条结果 —— 这是同一个病的另一半（各自该有各自的「返回了什么」）。
 * 同 id 出现多份时**必须可观测**：`duplicateIds` 口径**不变**（同 id 多份结果照旧交回调用方，由
 * `rebuildFoldedRange` 走现成的 `log.warn` 通道打一条，零新事件类型、零 DDL、零响应字段）。
 *
 * 只读：不改 `rows`、不改 `record.messages`（新建数组/新对象），账本一字节不动。
 * @returns {{ records: object[], duplicateIds: string[] }}
 */
function attachToolResultsToRecords(records) {
  const list = Array.isArray(records) ? records : [];
  /** 调用身份键（`erix.toolCallKey`）：只认非空字符串；没带就是 `undefined` ⇒ 配对退回「就近」 */
  const keyOf = (block) => (typeof block?.erix?.toolCallKey === 'string' && block.erix.toolCallKey !== ''
    ? block.erix.toolCallKey
    : undefined);
  /** @type {Map<string, { seq: number, block: object, key: string | undefined }[]>} range 内的 tool_use_id → 该 id 的全部结果块（带位置与身份键） */
  const results = new Map();
  /** @type {{ seq: number, id: string, key: string | undefined, recordIndex: number }[]} 按位置排的调用块 */
  const calls = [];
  /** @type {Set<string>[]} 每条记录里**已经**自己结清的 id（`own`，不重复挂） */
  const ownIds = [];
  let seq = 0; // 全局位置：只在 pass 1 里单调发号，pass 2 只读比较
  list.forEach((record, recordIndex) => {
    const own = new Set();
    ownIds[recordIndex] = own;
    for (const message of Array.isArray(record?.messages) ? record.messages : []) {
      for (const block of contentBlocks(message?.content)) {
        const at = seq++;
        if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
          const bucket = results.get(block.tool_use_id);
          const entry = { seq: at, block, key: keyOf(block) };
          if (bucket) bucket.push(entry);
          else results.set(block.tool_use_id, [entry]);
          own.add(block.tool_use_id);
        } else if (block.type === 'tool_use' && typeof block.id === 'string') {
          calls.push({ seq: at, id: block.id, key: keyOf(block), recordIndex });
        }
      }
    }
  });
  if (results.size === 0) return { records: list, duplicateIds: [] }; // 一条结果都没有 ⇒ 原样交回（老账本零改写）

  /** @type {Set<object>} 已被某个调用配走的结果块（按块引用记 ⇒ 一条结果最多被一个调用消费） */
  const consumed = new Set();
  /** 就近：「之后最近」优先，一条都没有才退「之前最近」；`onlyFree` 为真时只在**未被消费**的结果里挑。 */
  const nearest = (candidates, call, onlyFree) => {
    let after;
    let before;
    for (const c of candidates) {
      if (onlyFree && consumed.has(c.block)) continue;
      if (c.seq > call.seq && (after === undefined || c.seq < after.seq)) after = c;
      if (c.seq < call.seq && (before === undefined || c.seq > before.seq)) before = c;
    }
    return after ?? before;
  };
  /** @type {Map<number, object[]>} recordIndex → 要追加的结果块（同一条记录内按调用顺序，去重同一块引用） */
  const picks = new Map();
  for (const call of calls) {
    if (ownIds[call.recordIndex]?.has(call.id)) continue; // 本记录已结清 ⇒ 用本记录那一份
    const candidates = results.get(call.id);
    if (candidates === undefined) continue; // range 内查不到 ⇒ 缺键，不伪造
    let chosen;
    if (call.key !== undefined) {
      // ⓪ 键精确配：两侧身份键相等，且那条结果还没被别的调用消费。
      chosen = candidates.find((c) => c.key !== undefined && c.key === call.key && !consumed.has(c.block));
    }
    // ⚠ **带了键却没配上 ≠ 可以退回就近**（#854 评审 MED）：同 id 两条调用各带不同键、
    // range 里只有其中一条的结果时，退回就近就是把**别人的**结果挂到这条调用上 —— 那正是 #562 修的病。
    // 判据：键不匹配，且桶里**有**带键的结果 ⇒ 身份已经否定了「这是我的」，宁可不挂（缺键不伪造）。
    // 桶里一条带键的都没有（老账本 / 普通执行路径的结果不带键）⇒ 只能退回位置。
    const identityRulesOut = call.key !== undefined && candidates.some((c) => c.key !== undefined);
    if (chosen === undefined && !identityRulesOut) chosen = nearest(candidates, call, true);
    // ③ 同 id 的结果全被占了 ⇒ 宁可就近复用也不退化成缺键（#541 判据② 的 resume 复放形状）。
    if (chosen === undefined && !identityRulesOut) chosen = nearest(candidates, call, false);
    if (chosen === undefined) continue; // 位置相同（不可能：seq 唯一）⇒ 宁可不挂
    consumed.add(chosen.block);
    const bucket = picks.get(call.recordIndex) ?? [];
    if (!bucket.includes(chosen.block)) bucket.push(chosen.block); // 同一条记录里同 id 复用两次 ⇒ 只挂一份
    picks.set(call.recordIndex, bucket);
  }

  const duplicateIds = [...results.entries()]
    .filter(([, bucket]) => bucket.length > 1)
    .map(([id]) => id);
  const out = list.map((record, recordIndex) => {
    const missing = picks.get(recordIndex);
    if (missing === undefined || missing.length === 0) return record;
    const messages = Array.isArray(record?.messages) ? record.messages : [];
    return { ...record, messages: [...messages, { role: 'user', content: missing }] };
  });
  return { records: out, duplicateIds };
}

/**
 * 按 `foldedRoundRange` 从同会话已有轮行重建原文（#375）。
 * 账本 append-only、全站 `DELETE FROM transcript_rounds` 零命中 ⇒ 可证无损；上限与截断口径同 U7 recall。
 * 取行不取折叠行本身（它的 `messages` 是空数组）；`messages <> '[]'::jsonb` 把无正文的事实行筛掉。
 */
async function rebuildFoldedRange(pool, { key, range, log }) {
  const res = await pool.query(
    `SELECT round, messages FROM transcript_rounds
      WHERE transcript_key = $1 AND round BETWEEN $2 AND $3 AND messages <> '[]'::jsonb
      ORDER BY round ASC, append_seq ASC LIMIT $4`,
    [key, range.from, range.to, FOLDED_REBUILD_MAX_ROWS + 1],
  );
  const rows = res.rows ?? [];
  const truncated = rows.length > FOLDED_REBUILD_MAX_ROWS;
  const kept = truncated ? rows.slice(0, FOLDED_REBUILD_MAX_ROWS) : rows;
  const records = kept.map((r) => ({ round: Number(r.round), messages: r.messages }));
  // issue #387：先把 `tool_result` 挂回带 `tool_use` 的记录（纯读侧，见 `attachToolResultsToRecords`），
  // 再喂上游投影：配对与预览截断的尺全部留在上游。
  const { records: paired, duplicateIds } = attachToolResultsToRecords(records);
  // PR #541 MED：同一个 `tool_use_id` 在 range 内有多份结果 ⇒ 取「就近」必须**可观测**（否则挂错了
  // 没人看得见）。走现成的 warn 日志通道：零新事件类型、零 DDL、零响应字段（响应形状是契约，
  // 而「运维要看」不需要前端画它）。只报条数 + 一个示例 id，不拼完整 id 列表（日志不许刷屏）。
  if (duplicateIds.length > 0) {
    log?.warn?.(`[sessions] folded 重建：${duplicateIds.length} 个 tool_use_id 在 range ${range.from}-${range.to} 内`
      + `有多份结果，已按「就近优先」取一条（session=${key}，例：${duplicateIds[0]}）`);
  }
  return { turns: projectTranscriptForDisplay(paired), truncated };
}

/** PATCH /api/sessions/:id —— 改标题（CAS 限定 active，防归档后仍改成功）。 */
export async function updateSession(pool, { userId, sessionId, title }) {
  await fetchSession(pool, sessionId, userId);
  if (typeof title !== 'string' || title.length > 200) {
    throw new SessionError('validation_failed', 'title 必须为 ≤200 字符的字符串', { en: 'title must be a string of at most 200 characters', details: { field: 'title' } });
  }
  // issue #88：手工 PATCH 标题 → title_source='manual'（手工优先：自动更新只写 'auto' 行）。
  const res = await pool.query(
    `UPDATE chat_sessions SET title = $2, title_source = 'manual', updated_at = now()
      WHERE id = $1 AND status = 'active'
      RETURNING id, user_id, project_id, cwd, title, title_source, ${llm.sessionBoundModelSelectSql('chat_sessions.user_id')}, status, last_seq, created_at, updated_at`,
    [sessionId, title],
  );
  if (res.rows.length === 0) {
    throw new SessionError('not_found', '会话不存在', { httpStatus: 404, en: 'session not found' });
  }
  return rowToSession(res.rows[0]);
}

/**
 * DELETE /api/sessions/:id —— 归档（有进行中 run → 409 run_in_progress，portal.md §4.2）。
 *
 * issue #1302 T6.4：**有活跃子会话 run ⇒ 409 `child_run_in_progress`（不是级联归档）**。理由：
 *   ① 归档不abort：`archiveSession` 只改 `chat_sessions.status`，子的 worker 仍在另一个进程里跑。
 *      级联归档会把一个**还在执行**的执行体藏进已归档会话：token 照烧、终态照写进一个界面上
 *      已经看不见的会话（比卡住更难查）。
 *   ② 「停」是控制面、「归档」是所有权动作：捆一次会让 DELETE 变成隐式停止，而用户刚刚按的
 *      是删除（不是「顺便中断那个子」）；#1299 已定的「子会话可读不可写、但 stop 可用」也是同一
 *      方向：控制面与写面分开。
 *   ③ 可动作且不拖：`retryable:false`（`http.js` 对 SessionError 默认就是 false）——不是「稍后
 *      再试」，是「先去停」。错误体与 `run_in_progress` 同族（同 409、同 `{code,message,retryable}`
 *      形状），前端的 409 处理路径直接可用，details 里报子会话数量供文案。
 * 级联那一半由停止负责（本文件 `stopSession`）：先 stop 后 archive 就能归档。
 */
export async function archiveSession(pool, { userId, sessionId }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const s = await fetchSession(client, sessionId, userId, { forUpdate: true });
    const active = await client.query(
      `SELECT 1 FROM runs WHERE session_id = $1 AND status IN ${ACTIVE_RUN_STATES} LIMIT 1`,
      [s.id],
    );
    if (active.rows.length > 0) {
      throw new SessionError('run_in_progress', '会话正在运行，无法执行该操作', { httpStatus: 409, en: 'session has an active run' });
    }
    // issue #1302 T6.4：本会话已空闲，但**子会话**可能还有活跃 run（父 worker 死了、子还被
    // 丢在 `running`）。谓词与上面同源（`ACTIVE_RUN_STATES`，含 `cancelling`——它仍在收敛，
    // 不能归档），沿 `parent_session_id` 递归（与 `stopSession` 的级联同一拓扑）。
    const activeChildren = await client.query(
      `WITH RECURSIVE kids AS (
         SELECT id FROM chat_sessions
          WHERE parent_session_id = $1 AND status = 'active'
         UNION ALL
         SELECT c.id FROM chat_sessions c JOIN kids k ON c.parent_session_id = k.id
          WHERE c.status = 'active'
       )
       SELECT count(*)::int AS active_children /* #1302 archive child guard */
         FROM runs r JOIN kids k ON k.id = r.session_id
        WHERE r.status IN ${ACTIVE_RUN_STATES}`,
      [s.id],
    );
    const childCount = Number(activeChildren.rows?.[0]?.active_children ?? 0);
    if (childCount > 0) {
      throw new SessionError('child_run_in_progress', '子会话仍有进行中的 run，请先停止会话再归档', {
        httpStatus: 409,
        en: 'a subagent child session still has an active run; stop the session before archiving',
        details: { active_children: childCount, retryable: false },
      });
    }
    await client.query(`UPDATE chat_sessions SET status = 'archived', updated_at = now() WHERE id = $1`, [s.id]);
    // coach S2b ⑤（§6.1/§7.5）：会话归档 ⇒ 关教练（同 ④ 的理由：run 终态反推不出用户意图）。
    // 同一事务、COMMIT 之前；会话没有 coach 行 ⇒ 零行更新（合法）。
    await client.query(
      `UPDATE session_coach
          SET enabled = false, disabled_reason = 'archived', nudge_count = 0, updated_at = now()
        WHERE session_id = $1 AND enabled`,
      [s.id],
    );
    // issue #1303 T10：归档 ⇒ 这个会话作为父的待投通知全部作废（**同一事务**，COMMIT 前）。
    // 为什么不能“留着等下次”：归档后 `postMessage` 会 404，那一行会每终态撞一次 404 而永久脏在库里；
    // 而用户的动作已经是「这个会话不再往下走」，再给它起一个 synthetic run 是违反用户意图。
    await discardPendingNotifications(client, [s.id]);
    // 评审 P1-3：同时落下「这个会话不再听通知」的**持久事实**（`notify_blocked_at`）。
    // 丢弃只能清掉已有的行，挡不住归档后才发生的子终态（级联/补偿/reaper 都可能在那时插新行）。
    await markParentNotifyBlocked(client, [s.id]);
    await client.query('COMMIT');
    return { archived: true };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * POST /api/sessions/:id/messages —— 发用户消息 + 建 run 入队（portal.md §4.3）。
 * 事务内：锁 session（串行化并发发送）→ 活跃 run 检查（409 run_in_progress）→
 * seq 原子分配写 user 消息 + session transcript → 建 run + run_queue →
 * **幂等台账转 done（record，同事务）** → COMMIT
 * → 唤醒 claim（runner §4.2）。
 * 拉模型（终态）语义：落库即 202，FDE 不在线时 run 在队列等待（§6.3）。
 *
 * `record`（可选）由幂等层注入（idempotency.js `executeWithIdempotency` 传给 fn 的回调，G2）：
 * 在 COMMIT 前以**同一个 client** 调 `record(client, 202, payload)`，使「消息/run 写入」与「幂等台账
 * 转 done」落在同一事务提交——否则「业务已提交、记账未提交」的崩溃窗口会让客户端重发时再执行一次。
 * record 命中 0 行（占位已被其它 owner 接管）会抛 409 → 本事务 ROLLBACK，不产生第二次副作用。
 *
 * `onSessionTitle`（可选，issue #114）：本次若用首条用户消息截断出了默认标题，在 **COMMIT 之后**
 * 回调一次（入参为新标题），由调用方推 SSE session_updated——让侧栏标题立即到位；不入事务，
 * 失败不影响 202。
 */
/**
 * 「这条消息是**用户自己发起**的」的判据（评审二轮 HIGH-4）：只有这个集合解除 `notify_blocked_at`。
 *
 * 为什么不能只认 `user_send`：用户按下停止后、父 run 还 `cancelling` 时说的话走的是**队列**
 * （`queued_inputs`），它后来由 `queued-inputs.js#drainQueuedInputs` 以 `queued_steer` /
 * `queued_follow_up` 投出来——那一投同样是用户说的话，却会因为 trigger_kind 不在 `user_send` 上
 * 而**永不解挡**，于是这位用户之后所有的后台子通知都被几周前的一次「停止」永久挡住。
 * `synthetic`（通知自己起的 run）与教练催办**不在**集合里：否则平台自己起个 run 就把用户的
 * 「我按了停止」抹掉了，停父后又会冒出第二个新 run。
 */
export const USER_INITIATED_TRIGGER_KINDS = new Set(['user_send', 'queued_steer', 'queued_follow_up']);

/** 这条 trigger_kind 是不是用户发起的输入（决定要不要解 `notify_blocked_at`）。 */
export function unblocksNotifications(triggerKind) {
  return USER_INITIATED_TRIGGER_KINDS.has(triggerKind);
}

export async function postMessage(pool, {
  userId, sessionId, content, attachments, notify, record, onSessionTitle,
  triggerKind = 'user_send',
  // issue #627 ②③：两个只给「平台自己起的 run」（宏 / 自动化）用的参数。
  //  ② `cwd`：非空串且与会话当前 cwd 不同 ⇒ 事务内刷 `chat_sessions.cwd`（run 的 cwd 是 claim
  //     时从会话行读的，不刷 = 继续在旧目录跑）。会话行本事务已 FOR UPDATE，与并发发送串行。
  //  ③ `maxRounds`：本次 run 的轮数上限。**选定的路线 = 写进 run 行**，理由写在下面写入处。
  // 两者对用户面发消息（routes 层）都不传 ⇒ 行为逐字不变。
  cwd = null, maxRounds = null,
  //  issue #676 ①：`config` 只为绝对路径 cwd 的 jail 校验提供 `userSpaceRoot`（相对形式无需）。
  //    缺省 ⇒ `{}`：相对 `~/projects/<name>` 照旧通过；绝对路径会因缺 userSpaceRoot 而被拒（响亮失败）。
  config = {},
  //  ④ issue #662：`reviewOnly` = 本次 run 是「只读审查 run」的宿主声明（专为宏审查 run 用）。
  //    与 `maxRounds` 同路（写进 `runs.run_state` 的 **`host_review_only`** jsonb 键，**不加列**、
  //    不动迁移），下行经 `internal.assembleTicket` 的 `review_only` → `runner/agentd.js` 的
  //    `childEnv.RUN_REVIEW_ONLY`。⚠ 严格布尔：只有 `=== true` 才落键；`false`/缺省**不写**
  //    （区分「没声明」与「声明关」，回落到容器默认；worker 的 `isReviewOnly()` 判 `=== '1'`）。
  reviewOnly = false,
  //  ⑤ issue #905：`llmGateway` = 调用方手里的 LLM 网关 client **本体**（http 侧传 `ctx.llmGateway`）。
  //    只服务下面那道 LLM 上游预检的第二道（模型 id 可解析性）：它的 TTL 缓存按 client 对象身份
  //    分槽 ⇒ 必须原样透传、不许包一层。缺省 `null` ⇒ 只过第一道（绑定存在性，三处调用方都硬拦），
  //    与「网关不可达一律放行」同一取向；既有调用方与测试的调用形式一字不改（新增量有默认值）。
  llmGateway = null,
  // coach S2b ①（docs/design/coach.md §7.1）：`synthetic` = 本次是「平台替用户说的话」（合成锚点行，
  // 如教练督促），默认 false ⇒ 既有调用方（http 人发消息）行为逐字不变。true 时：messages 写正文
  // （合成行在 transcript 无对应轮次，读侧取锚点自身）、不回写 users.last_activity_at（见下方守卫）、
  // 响应体回显 synthetic: true。
  synthetic = false,
  //  issue #1303 T10 评审二轮 HIGH-3：只有**平台自己投通知**这一条路会传 true —— 要求「会话 active、
  //  没被 notify_blocked_at 挡住、属主用户 active」在**本事务**里复核（会话行已 FOR UPDATE）。
  //  默认 false ⇒ 用户面发消息与教练/宏的既有行为逐字不变（不多问一句、不多一条 409）。
  requireAcceptingNotifications = false,
  //  PR #1396 复审 nit 2：`log` = 调用方的结构化日志（http 侧 ctx.log 形状）。只服务入队点只读票
  //  复验拒答的 best-effort 审计告警（auditRevalidateRejection）：不透传则失败告警绕过 ctx.log
  //  默默走 console，生产上「拒了什么」无声无息。缺省 console ⇒ 既有调用方行为逐字不变。
  log = console,
}) {
  // 体校验（与 handlePostMessage 的前置校验同一函数；此处兜底，保证直接调用者也拿不到非法数据）
  const valid = validateMessageBody({ content, attachments });
  const safeContent = valid.content;
  const safeAttachments = valid.attachments;

  // issue #905：LLM 上游预检收口到「写 runs 的唯一出口」——三条调用路（http 人发消息 /
  // macro-scheduled 宏任务 run / macro-dispatcher 只读审查 run）一次覆盖，不再靠调用方自觉。
  // 位置红线（评审 MEDIUM-1 原口径）：http 腿仍在幂等 `fn` 之内（`executeWithIdempotency` 之后、
  // `findDone` 回放之后），且**在开业务事务（connect/BEGIN）与写 transcript 之前** ⇒ 失败不留
  // 用户消息、不入队 run，幂等层走 `release` 不把失败钉进台账（同 key、修好绑定后原样重试能成）。
  // 顺序：必须在 `validateMessageBody` 之后（#41 原口径：体校验 400 优先于 LLM 预检）。
  await llm.assertFdeLlmReady(pool, userId, { gateway: llmGateway });

  const client = await pool.connect();
  let committed = null;
  let clippedTitle = null; // issue #114：首条消息截断出的默认标题（COMMIT 后回调用）
  try {
    await client.query('BEGIN');
    const s = await fetchSession(client, sessionId, userId, { forUpdate: true });

    // issue #1299（子会话只读）：`kind='subagent'` 的会话是父 run 派生的执行体，没有「用户」这个
    // 角色，不接受任何用户输入。**必须在任何写入之前拒绝**（此处只握着会话行锁，一条业务写都没发）：
    // 教练 / 宏 等走 postMessage 的路径一并被挡。409 + SessionError 信封，形状照同文件 run_in_progress。
    if (s.kind === 'subagent') {
      throw new SessionError('session_read_only', '子会话为只读，不接受用户输入', { httpStatus: 409, en: 'subagent sessions are read-only and do not accept user input' });
    }

    // issue #1356（agent-api §5.3 item 11）：`subject_type='agent_api'`（或 `origin='agent_api'`）的会话是
    // 容器无关的 agent-api 会话，只能走 `/api/agent/*`；既有人机发消息 / 队列投递 / 教练 / 宏 等经
    // postMessage 建**容器 run** 的路径一律拒绝（否则会给无容器的 agent 会话排一个永远无人领的容器 run）。
    // 409 + `session_read_only` 信封，口径照上面子会话只读（同一“不接受这类输入”语义）。
    if (s.subject_type === 'agent_api' || s.origin === 'agent_api') {
      throw new SessionError('session_read_only', 'agent-api 会话不接受人机面发消息', { httpStatus: 409, en: 'agent-api sessions do not accept human-surface messages' });
    }

    const active = await client.query(
      `SELECT id FROM runs WHERE session_id = $1 AND status IN ${ACTIVE_RUN_STATES} LIMIT 1`,
      [s.id],
    );
    if (active.rows.length > 0) {
      throw new SessionError('run_in_progress', '会话正在运行，无法执行该操作', { httpStatus: 409, en: 'session has an active run' });
    }

    // issue #1303 T10（评审 P1-3 的反方向 + 二轮 HIGH-4）：用户**又说话了** ⇒ 这个会话重新活着，
    // 之后的后台子终态又该通知它。判据是 `unblocksNotifications`（user_send + 队列投出来的
    // queued_steer/queued_follow_up）：停后说的那句话常常只能进队列，等父空了才投出来，如果只认
    // `user_send`，那次「停止」就会永久挡住之后的通知。synthetic 与教练催办仍不解挡。
    // 位置：会话行已 FOR UPDATE、业务事务内 ⇒ 与并发停父串行（不会与 stopSession 互相踩）。本会话行
    // 本来就要写 `last_activity_at`，不新增锁面。列缺失/未设时 UPDATE 命中 0 行（additive 列默认 NULL）。
    if (unblocksNotifications(triggerKind)) await clearParentNotifyBlocked(client, sessionId);

    // issue #1303 T10 评审二轮 HIGH-3：**通知投递的建 run 必须与「这个会话还肯收吗」同一个事务**。
    // 为什么不能只靠投递器预先查一遍：那是两次 pool.query 之外的检查——检查通过后，用户可以在这条
    // 缝里停掉会话（stopSessionOnce 置 notify_blocked_at 并丢弃 pending），紧接着我们的 postMessage
    // 照样把 synthetic run 建了出来（它原本只看 status/kind，不看 notify_blocked_at）。
    // 现在这一眼落在 postMessage 已经 FOR UPDATE 锁住的那一行 chat_sessions 上，与 stopSessionOnce
    // 抢同一把行锁 ⇒ 谁先提交谁说话：stop 先到 ⇒ 这里 409、通知被投递器钉成 discarded、零新 run；
    // 投递先到 ⇒ run 已存在，stop 停的就是它（这也是「停父后零新 run」能成立的形式）。
    if (requireAcceptingNotifications) {
      const gate = await client.query(
        `SELECT (s.status = 'active' AND s.notify_blocked_at IS NULL AND u.status = 'active') AS accepting
           FROM chat_sessions s LEFT JOIN users u ON u.id = s.user_id
          WHERE s.id = $1`,
        [s.id],
      );
      if (gate.rows?.[0]?.accepting !== true) {
        throw new SessionError('session_notify_blocked', '会话已被用户停止或归档，通知不再投递',
          { httpStatus: 409, en: 'session stopped/archived: background-child notifications are no longer delivered' });
      }
    }

    // 同 setFdeLlmConfig 使用 per-FDE advisory lock，使新 run 与 key/model binding 变更全序。
    // 锁序：chat_sessions（上，FOR UPDATE）→ llm-binding → containers（下，FOR UPDATE）。
    // fde_name 为 null 的账户不可能有 fde_llm_bindings 行（配置按 fde_name 寻址），跳过不取锁。
    const fde = await client.query(`SELECT fde_name FROM users WHERE id = $1`, [userId]);
    if (fde.rows[0]?.fde_name) {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`llm-binding:${fde.rows[0].fde_name}`]);
    }

    // issue #676 ①：越界 cwd **响亮失败**——在写任何行（消息 / run / run_queue）之前先验。
    // 过去 `postMessage` 任意字符串都收 → 错 cwd（如快照建在 portal 本地盘 `/root/.erix/...`）
    // 会「账上 done、实际空转」。校验器（`validateRunCwd`）拒绝 ⇒ SessionError → 本事务 ROLLBACK，
    // 会话 cwd 不刷、run 不入队（调用方看到 validation_failed，而不是假绿）。
    // issue #919②：空白判定用 `cwd.trim() !== ''`，但**交给校验器的是原始字符串 `cwd`**（不 trim）。
    // 否则绝对形态带首尾空白会被提前 trim 掉、绕过 `validateRunCwd` 的「绝对 cwd 不得带首尾空白」拒
    // （`<jail>/projects/x␣` 照样被折成 `~/projects/x`、指向另一个目录）。`~/` 形态由校验器自己 trim
    // 后接受（那一支行为不动）。`:934` 的 `nextCwdRaw !== s.cwd` 比较语义不变：库里存的是已规范值，
    // 原始值（哪怕带空白）与之不同即触发校验，这是对的。
    const nextCwdRaw = typeof cwd === 'string' && cwd.trim() !== '' ? cwd : null;
    let nextCwd = nextCwdRaw;
    if (nextCwdRaw !== null && nextCwdRaw !== s.cwd) {
      // #890：**接住并使用校验器返回的规范值**——绝对 `<userSpaceRoot>/<fde>/projects/<name>` 会被
      // 折叠成 `~/projects/<name>`；下方落库（UPDATE chat_sessions）与下发 runner 一律用它，
      // 绝不回落原始绝对形态（那正是「库里/界面存宿主路径、runner 静默回退」三层不一致的根因）。
      nextCwd = validateRunCwd(nextCwdRaw, { userSpaceRoot: config?.userSpaceRoot, fdeName: fde.rows[0]?.fde_name ?? null });
    }

    // issue #37 评审（major）：必须同时排除 revoked_at 非空的容器——deprovision 前置事务先吊销 token
    // 并释放网段（此时 status 可能还是 running），若只按 status 过滤，吊销后仍能建新 run，
    // 而该 run 不在 offboard 的收敛快照里、容器随后被删 → 永久排队无人 claim。
    // FOR UPDATE（评审 #37 二轮 major）：对 containers 行加锁与 offboard 的吊销 UPDATE 串行化——
    // 本事务若先拿锁，则吊销必然等本事务提交（terminateActiveRuns 在吊销后执行，快照必含本 run）；
    // 吊销先提交，则本 SELECT 读到 revoked_at 非空 → 拒绝。两侧任一顺序都不会产生收敛遗漏。
    const container = await client.query(
      `SELECT id FROM containers
        WHERE user_id = $1 AND status <> 'removed' AND revoked_at IS NULL
        ORDER BY created_at DESC LIMIT 1
        FOR UPDATE`,
      [userId],
    );
    if (!container.rows?.[0]) {
      throw new SessionError('no_active_container', '当前用户没有运行中的 FDE 容器', { httpStatus: 409, en: 'no active FDE container for user' });
    }

    // 应用货架片 10（§8.6 入队点）：只读 run 的复验闸——授权真值/主体/mode/cwd 在**本事务内**现查
    // （与稍后才跑的 claim 点同一套判据），撤销已生效 ⇒ 拒（SessionError ⇒ 本事务 ROLLBACK，不留消息/run/
    // 队列行的半截账），审计在**另外的连接**上写（audit_log 不碰本事务锁着的行；失败 best-effort）。
    // 拷盘在盘判：config.userSpaceRoot 在手就查；拿不到（队列投递腿不传 config）⇒ 降级由 claim 点兜住。
    const roCwd = nextCwd ?? s.cwd;
    const roParts = projectsRoRunCwdParts(roCwd);
    if (roParts) {
      const subj = await client.query(`SELECT subject_type, subject_id, mode FROM chat_sessions WHERE id = $1`, [s.id]);
      try {
        await revalidateReadonlyRunTicket({
          pool: client,
          userSpaceRoot: config?.userSpaceRoot,
          requireCopy: Boolean(config?.userSpaceRoot),
          supervisorUserId: userId,
          supervisorFdeName: fde.rows?.[0]?.fde_name ?? null,
          subjectType: subj.rows?.[0]?.subject_type ?? 'application',
          subjectId: subj.rows?.[0]?.subject_id ?? roParts.applicationId,
          mode: subj.rows?.[0]?.mode ?? 'readonly', cwd: roCwd,
        });
      } catch (err) {
        if (err?.name !== 'ProjectsRoError') throw err;
        await auditRevalidateRejection({ pool, actorId: userId, point: 'enqueue', applicationId: roParts.applicationId, reportUserId: roParts.reportUserId, code: err.code, log });
        throw new SessionError(err.code, err.message, { httpStatus: err.httpStatus, details: err.details, en: err.en });
      }
    }

    // fix-270102-32 B1（§8.6 入队点复验，照上面只读 projects_ro 复验闸同族口径）：绑定了应用主体的
    // **可写**会话必须在本事务内现查应用现状——扫描回填（或 createSession）后的旧账同样受归档/吊销
    // 约束（copilot 验收复现：扫描前建的会话在归档对应应用后仍能入队新 run）。判据照 subject-resolver
    // 的 application 同族：行不存在 ⇒ 404 `subject_not_found`，归档 ⇒ 409 `subject_archived`，
    // 会话人不拥有该应用 ⇒ 403 `subject_forbidden`（fail-closed，SessionError ⇒ 本事务 ROLLBACK，
    // 不留消息/run/队列行的半截账）。主管只读会话（cwd 在 projects_ro）由上面的 ro 闸整段负责，
    // 不在此重复（roParts 命中即跳过）。审计同 ro 闸的 `auditRevalidateRejection`（best-effort）。
    // PR #1420 评审 B1（死代码修复）：旧写法判 `s.subject_id`，但 `fetchSession` 的 SELECT 投影里
    // **没有** `subject_id`/`mode`（热路径 SQL 逐字不变，见 `sessions.js#fetchSession`）——`s.subject_id`
    // 恒 undefined ⇒ 整段闸（含审计与 404/409/403 三分支）永不执行，「归档后旧会话仍能入队」原缺陷依旧。
    // 修法照上面 ro 闸的做法：外层仍用**在投影里**的 `subject_type` 圈定，`subject_id` 在本事务内现查。
    if (s.subject_type === 'application' && !roParts) {
      const subj = await client.query(`SELECT subject_type, subject_id, mode FROM chat_sessions WHERE id = $1`, [s.id]);
      const subjectId = subj.rows?.[0]?.subject_id;
      // 无主体的旧会话（现查 subject_id 为 NULL：迁移前态/宏 null-cwd 态）维持现状不触发（与修前语义一致）。
      if (subjectId) {
        const appRes = await client.query(
          `SELECT owner_user_id, status FROM applications WHERE id = $1`, [subjectId],
        );
        const app = appRes.rows?.[0];
        let appGate = null;
        if (!app) appGate = { code: 'subject_not_found', httpStatus: 404, message: `会话主体的应用不存在，拒绝新 run：${subjectId}`, en: 'the application subject of this session no longer exists: new runs are rejected' };
        else if (app.status === 'archived') appGate = { code: 'subject_archived', httpStatus: 409, message: `会话主体的应用已归档，拒绝新 run：${subjectId}`, en: 'the application subject is archived: new runs are rejected' };
        else if (app.owner_user_id !== userId) appGate = { code: 'subject_forbidden', httpStatus: 403, message: '无权对该主体起 run', en: 'no run access for this subject' };
        if (appGate) {
          await auditRevalidateRejection({ pool, actorId: userId, point: 'enqueue', applicationId: subjectId, reportUserId: app?.owner_user_id ?? null, code: appGate.code, log });
          throw new SessionError(appGate.code, appGate.message, { httpStatus: appGate.httpStatus, details: { subject_type: 'application', subject_id: subjectId, status: app?.status ?? null }, en: appGate.en });
        }
      }
    }

    // seq 原子分配（§9.3）+ user 消息
    const seqRes = await client.query(
      `UPDATE chat_sessions SET last_seq = last_seq + 1, updated_at = now() WHERE id = $1 RETURNING last_seq`,
      [s.id],
    );
    const seq = Number(seqRes.rows[0].last_seq);
    // issue #497（工单 feat-261112-01，方案 A3）：`users.last_activity_at` = 该用户**按下发送那一刻**。
    // 本处与 `queued-inputs.js#enqueueQueuedInput` 是全仓**唯二**的两个写入点（口径见 `docs/data/model.md` §1.1）。
    // 三条红线：
    //  ① **同一个 `client`、同一事务**（就贴在上面那条 seq 分配旁边）——本列的语义是「这句话真的说出去了」。
    //    把它挪到 COMMIT 之后、或另开一次 `pool.query`（= 自开连接、自带事务），就会出现
    //    「消息因 409 / 幂等冲突 / ROLLBACK 没落库，但活动位已经前进」——那是说谎的时间戳。
    //  ② **不节流**（人已拍板）：每发一条写一次，不时间窗、不「比当前值新才写」。
    //    节流会把「12:00:03 他说过一句」抹成「12:00:00 他说过话」，而这一列存在的唯一理由就是「他什么时候说的这句话」。
    //  ③ **登录 / run 生命周期 / 改名 / 归档都不写它** ⇒ 它**允许比 `last_login_at` 旧**
    //    （登录了但一句话没说）。那是设计意图，别「顺手」在别处补写。
    // coach S2b ①：本列语义是「用户按下发送那一刻」（见上方三条红线 ①②③）——合成行是**平台替用户
    // 说的话**，不是人真的拍了发送，故加守卫：只有 `synthetic !== true` 才写。位置**不挪**：仍在同一
    // client、同一事务、紧贴上面 seq 分配旁（红线 ①），只是从无条件改为条件，绝不挪到别处或另开连接。
    // ⚠ 判据是**两个字段的并集**（评审 #6）：`synthetic: true` 是本次新加的显式标记，但宏任务
    // （`macro-scheduled.js:201`）/ 只读审查（`macro-dispatcher.js:288`）/ 宏回灌（`macro-review.js:451`）
    // 这些**既有**平台调用只传 `triggerKind: 'synthetic'`、不传 `synthetic` ⇒ 只看 `synthetic` 会把它们
    // 漏掉，它们今天仍在把「平台起的任务」记成「用户活跃」。两个都看，才覆盖全部平台调用方。
    if (synthetic !== true && triggerKind !== 'synthetic') {
      await client.query(`UPDATE users SET last_activity_at = now() WHERE id = $1`, [userId]);
    }
    // P3 PR②b B2（docs/design/conversation-state.md §6）：**停止正文双写**——`messages` 降级为纯锚点行。
    // `content` 恒写空串：用户输入的文本真相已由下方 `appendUserInputTurn` 落在 `transcript_rounds`，
    // 读侧（`session-view.js` / `session-text.js`）一律从官方投影取文，本列对**新行**不再有语义。
    // 列本身仍是 `text NOT NULL`（不改 DDL），故写 `''`。
    // 前瞻性例外（coach S2b ① 已实现）：**合成行（`synthetic = true`，平台替用户说的话，如教练督促）
    // 必须写正文**——它在 transcript 里没有对应轮次，读侧取的就是锚点自身文本
    // （`session-view.js` 的 `anchor.synthetic === true` 分支 + `session-text.js` 的 `CASE WHEN synthetic`）。
    // 本路径：非合成 ⇒ **逐字沿用现状 SQL**（`content` 恒写空串字面量、入参只有锚点元数据），
    // 既有判据（session-title.test.js:417 「VALUES ($1,$2,'user','',$3)」 + 参数不含正文）才不被惊动；
    // 合成 ⇒ 另走一条带 `synthetic` 列、`content` 取锚点自身 `safeContent` 的 INSERT。
    const syntheticRow = synthetic === true;
    const msg = syntheticRow
      ? await client.query(
          `INSERT INTO messages (session_id, seq, role, content, synthetic, attachments)
           VALUES ($1, $2, 'user', $4, true, $3)
           RETURNING id, seq, role, content, synthetic, attachments, created_at`,
          [s.id, seq, JSON.stringify(safeAttachments), safeContent],
        )
      : await client.query(
          `INSERT INTO messages (session_id, seq, role, content, attachments)
           VALUES ($1, $2, 'user', '', $3)
           RETURNING id, seq, role, content, attachments, created_at`,
          [s.id, seq, JSON.stringify(safeAttachments)],
        );

    // P3 契约①（erix-agent 0.15.0 起，写侧由引擎 appendUserTurn 承担）：同事务先将用户输入
    // 落入 session transcript，再创建/入队 run。round 推导（复用现有最大 round，空=0）、
    // dedupKey 生成（`<sessionId>:input:<messageId>`）、record 形态与幂等判据均在引擎内；
    // store 适配器复用本事务 client（portal/src/transcript-store.js），落库列形态与原手搓一致。
    // 顺序红线：必须发生在 run 入队之前（session FOR UPDATE 串行化同 key 并发追加，满足引擎
    // 「在接收事务内发起」的并发前提）。
    // 错误语义：appendUserTurn 对纯空白 text 抛 TypeError——本路径不可达（validateMessageBody
    // 已在幂等与事务之前以 400 validation_failed 拒绝空白 content）；兜底捕获转同一错误码，
    // 保证任何回归都不把 400 语义升格成 500。
    try {
      await appendUserInputTurn(client, { key: s.id, text: safeContent, messageId: msg.rows[0].id });
    } catch (err) {
      if (err instanceof TypeError) {
        throw new SessionError('validation_failed', err.message, { details: { field: 'content' }, en: err.message });
      }
      // issue #261123-20：唯一写入口的体积保险丝（transcript-store.js#appendRound）拒了预写
      // ⇒ 维持 400 语义，**不许升格成 500**：业务闸 MAX_MESSAGE_CONTENT_LENGTH 正常时压得住，
      // 本分支接的是闸被放宽/其它字段撑爆记录这类回归。
      if (err?.code === 'transcript_record_too_large') {
        throw new SessionError('validation_failed', `消息过长，存不下这一轮记录（上限 ${MAX_ROUND_BYTES} 字节）`, {
          en: `the message is too long to store this round's record (limit ${MAX_ROUND_BYTES} bytes)`,
          details: { field: 'content', max_bytes: MAX_ROUND_BYTES },
        });
      }
      throw err;
    }

    // issue #114：默认标题 = 首条用户消息截断（零 LLM）。
    // 幂等：仅当标题为空（NULL/空串/纯空白）且 title_source='auto' 时写；已有标题（手工/AI 改名）不动。
    // 与 ERIX_SESSION_AUTO_TITLE 开关**解耦**：这是默认命名（不是 #88 的「自动标题刷新」），
    // 开关关闭时照样生效——故此处不读 config.sessionAutoTitle。
    // 超长尾加 `…`（ellipsis: true）；截断本身仍在 AUTO_TITLE_MAX_LEN=30 字。
    if (String(s.title ?? '').trim() === '' && (s.title_source ?? 'auto') === 'auto') {
      const clip = clipTitleFromMessage(safeContent, { ellipsis: true });
      if (clip != null) {
        // WHERE 再带一次守卫：并发 PATCH/AI 改名已置 manual/标题非空 → 0 行，安静放弃（幂等）。
        const titleUpd = await client.query(
          `UPDATE chat_sessions SET title = $2, updated_at = now()
            WHERE id = $1 AND status = 'active' AND title_source = 'auto'
              AND (title IS NULL OR btrim(title) = '')
            RETURNING title`,
          [s.id, clip],
        );
        clippedTitle = titleUpd.rows?.[0]?.title ?? null;
      }
    }

    // run + 入队（§4.3：显式把用户输入作为 task 传引擎；id 由 portal 生成，禁止 cwd 派生 §9.3-3）
    const runId = crypto.randomUUID();
    // #370：lineage。`queued_steer` / `queued_follow_up` 的 run 各带一份 maxRounds 预算，
    // 没有这个字段就没法把「队列投递产生的成本」从普通发送里分出来（拍板点 ①：先测量再调参）。
    const run = await client.query(
      `INSERT INTO runs (id, session_id, status, trigger_kind)
       VALUES ($1, $2, 'queued', $3) RETURNING id, status, trigger_kind`,
      [runId, s.id, triggerKind],
    );
    await client.query(
      `INSERT INTO run_queue (run_id, container_id, status) VALUES ($1, $2, 'pending')`,
      [runId, container.rows[0].id],
    );
    // issue #627 ②：会话级 cwd 刷新（只对传了 cwd 的调用方生效）。放在同事务 ⇒ 与
    // 「本 run 入队」原子：不会出现「run 已排但 cwd 仍旧」的一半状态。
    // #676 ①：`nextCwd` 已在事务开头经 `validateRunCwd` 校验（越界早在入队前就抛），此处只做刷新。
    if (nextCwd !== null && nextCwd !== s.cwd) {
      await client.query(
        `UPDATE chat_sessions SET cwd = $2, updated_at = now() WHERE id = $1`,
        [s.id, nextCwd],
      );
    }
    // issue #627 ③：`maxRounds` 真的进 run。**路线选择与理由**（issue 里给了两条）：
    //   查清：run 的 maxRounds 过去**只来自容器级 env** `ERIX_MAX_ROUNDS`（provisioner.js:231 注入、
    //   worker.js:1105 parseMaxRounds，默认 16）——runs 表无 `max_rounds` 列、run_queue 无 payload 列、
    //   claim ticket 也不带 ⇒ 根本不存在 per-run 通道，「只加 postMessage 参数」落不了地。
    //   拍板：**写进 run 行**（本行），再让 claim 把它随 ticket 下行，agentd 以 per-run
    //   `ERIX_MAX_ROUNDS` 起 worker——worker 已经读这个 env，一行不用改，语义与容器默认同一口径。
    //   存在 `runs.run_state` 的 **`host_max_rounds`** 键上而不是新增列：加列要动迁移（#626/#627
    //   硬要求：不动迁移，代价是 19 处 head 断言）。引擎的 run-state 快照通道已于 0.42 退役
    //   （本站 #1347 切片 B 删 `saveRunState`/`loadRunState`/`markRunState`/`loadRunStateStatus`）
    //   ⇒ `runs.run_state` 现只承载宿主旋钮（`host_max_rounds` / `host_review_only` / `host_coach`），
    //   没有引擎写者会覆盖宿主的键。
    const mr = Number(maxRounds);
    const safeMaxRounds = Number.isInteger(mr) && mr >= 1 && mr <= 100 ? mr : null;
    // 区间与 `shared/macro-kinds.js` KIND_SCHEMA['scheduled-task'].maxRounds（min 1 / max 100）同口径；
    // 非法值不写键（而不是写个 0）：没声明 = 用容器默认，不能把非法输入翻译成一个更小的小轮数。
    if (safeMaxRounds !== null) {
      await client.query(
        `UPDATE runs SET run_state = COALESCE(run_state, '{}'::jsonb)
                              || jsonb_build_object('host_max_rounds', $2::int)
          WHERE id = $1`,
        [runId, safeMaxRounds],
      );
    }
    // issue #662：`reviewOnly` 进 run（per-run，容器多 run 共用 ⇒ 进程级 env 不够）。
    // 与 `host_max_rounds` 完全同路：同一张 `run_state` 的 `||` 合并写；**只有 true 才落键**
    // （`false`/缺省不写，区分「没声明」与「声明关」；agentd 只对 true 置 RUN_REVIEW_ONLY='1'）。
    if (reviewOnly === true) {
      await client.query(
        `UPDATE runs SET run_state = COALESCE(run_state, '{}'::jsonb)
                              || jsonb_build_object('host_review_only', true)
          WHERE id = $1`,
        [runId],
      );
    }
    // 消息关联 run（user 消息 = 它触发的 run）
    await client.query(`UPDATE messages SET run_id = $2 WHERE id = $1`, [msg.rows[0].id, runId]);

    const payload = {
      message: {
        id: msg.rows[0].id,
        run_id: runId,
        seq: Number(msg.rows[0].seq),
        role: 'user',
        // P3 PR②b B2：`messages.content` 已降级为锚点元数据（新行恒为空串），故 202 响应体的 `content`
        // **回显请求正文** `safeContent`（不是从 messages 读回来）：前端 `send()` 直接拿本响应渲染用户
        // 气泡（portal.md §4.3），写空串会让刚发出的消息渲染成空气泡。此处不违反「不读 messages.content」：
        // 它是调用方刚提交的入参，且下一句 `appendUserInputTurn` 已把它写入 transcript（文本真相）。
        content: safeContent,
        synthetic: syntheticRow,
        attachments: safeAttachments,
        created_at: msg.rows[0].created_at?.toISOString?.() ?? msg.rows[0].created_at,
      },
      run: {
        id: run.rows[0].id, status: run.rows[0].status, trigger_kind: run.rows[0].trigger_kind,
        // #627 ③：回显本次 run 真的带上了轮数上限（没带 = null，调用方可判）。
        max_rounds: safeMaxRounds,
      },
    };

    // G2：幂等记账并入业务事务（同 client 同事务）——状态码取本端点的契约值 202（portal.md §4.3）。
    if (record) await record(client, 202, payload);

    await client.query('COMMIT');
    committed = payload;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  // COMMIT 后唤醒 agentd claim（notify 不入事务：失败不影响 202）
  try {
    notify?.({ runId: committed.run.id, userId, sessionId });
  } catch { /* 通知失败不影响主流程 */ }
  // issue #114：首条截断标题的 SSE 推送（同样在 COMMIT 之后——绝不先于落库到达客户端）。
  if (clippedTitle != null) {
    try {
      onSessionTitle?.(clippedTitle);
    } catch { /* 推送失败不影响已落库的标题 */ }
  }
  return committed;
}

/**
 * POST /api/sessions/:id/stop —— 停止会话上进行中的 run（portal.md §4.5）。
 * 事务内锁 session 行（与发消息串行化，防「检查无活跃 run → 新 run 提交 → 误停新 run」竞态）；
 * 状态变更一律**条件更新（CAS）**，禁止先查后改；重复停止幂等返回 200。
 *
 * **两条路径（issue #277 第一片；#277-A2 补「已领走」守卫）**：
 *  1. `queued` 且**未被领走**（没有任何执行体会去报它的终态）：**直接进终态** `finished`
 *     + `termination={"reason":"aborted","detail":"cancelled_before_start"}`，并在同事务把它从
 *     `run_queue` 摘掉（口径同 release/reaper 的 cancelled 分支：queue → `cancelled` + 清租约字段），
 *     并**同事务合成一条 `run_end` 事件**（#277-A2：不合成则活页面的输入框要等刷新才摘「运行中」）。
 *     旧实现在这里也写 `cancelling`，而 `cancelling` ①被认领 SQL 排除（internal.js tryClaim 的
 *     `r.status IN ('queued','running')`，A2）、②终态只能由 worker 经 U2 写、③不在 reaper 的收敛集合里
 *     ⇒ 一个从未执行的 run 被停止后**永远没人收敛**，`active_run_id` 恒非空（ACTIVE_RUN_STATES 含
 *     `cancelling`）⇒ 会话锁死：UI 恒「运行中」+ 发新消息恒 409 `run_in_progress`。
 *  2. `running`，以及**已被 agentd 领走但尚未写 `running`** 的 `queued`（#277-A2，见下方守卫注释）：
 *     → `cancelling`（等 worker abort 后经 U2 报终态；**不回退**，A2 语义不变）。
 *  3. 两步都 0 行 ⇒ 幂等重放：`cancelling` 中的 run、或本端点已直接终态化的 run（按
 *     `termination.detail='cancelled_before_start'` 识别）→ 仍 `200` 且零写入；否则 409 `no_active_run`。
 *
 * **issue #1302 T6：级联停子（同一事务）**——上面两步只看「本会话的活跃 run」，而子 run 长在
 *  **子会话**上（M1：`chat_sessions.kind='subagent'` + `parent_session_id`），所以「父 run 早已结束、
 *  子还在跑」时上面两步都 0 行——旧实现在那里会 409 `no_active_run`，界面上却仍挂着一个永远
 *  不会停的子 run。现在多一段子会话的处置（见下面 `#1302 cascade` 那段注释）：
 *   · 无活租约（agentd 离线）⇒ **直接终态** `finished/aborted`，detail 按先态分
 *     `cancelled_before_start`（从未开始）/ `cancelled_no_live_worker`（已开始、执行体已死）；
 *   · 有活租约 ⇒ `cancelling`（活 worker 经 U2 报终态；随后容器死 ⇒ reaper 分支 ① 收）；
 *   · 子已在 `cancelling` ⇒ 不写，但**计进响应**（幂等重放）。
 *  响应 additive 新增 `cascaded: [{id, session_id, status}]`；`run` 仍是本会话那一条（父空闲且
 *  无可重放 run 时为 `null`）。SSE 按会话分组推（每个被子终态化的会话都推自己那条）。
 *
 * ⚠ 竞态（不得吞）：run 在第 1 步之前刚被领走并写了 `running` ⇒ queued 分支 0 行，第 2 步接住它。
 *
 * ⚠ 已领走但尚未写 `running`（#277-A2 的守卫，见第 1 步 SQL）：**不能**直接终态，理由三条——
 *   ① 落到 `cancelling` 后，worker 那次**正常**的 `running` 信号（U2 `/state`，不是已退役的引擎
 *      store 方法 `markRunState`）由 internal.js setRunState 的 issue #220 ack 分支接住（无副作用
 *      2xx，不会炸成 `persistence_failed`，也**不会**把状态改回 `running`）；
 *   ② 心跳 `stop_run_ids` 的谓词要求 `status='cancelling'` 且 run 在 worker 上报列表里
 *      （internal.js heartbeat）⇒ 中止信号能送到**活着的** worker；
 *   ③ worker abort 后经 U2 报终态（`cancelling → finished|failed` 合法，且我们**没清**租约 ⇒
 *      finishRun 的租约门禁过得去）⇒ 能收敛，且带**真实 usage 与真实 termination**。
 *   反过来，若把它直接终态化：worker 后续写终态被 fencing（lease_lost）拒 ⇒ **那一次 attempt 的
 *   usage 直接丢掉**，并且 `termination.detail='cancelled_before_start'` 是在**说谎**（它已开始执行）。
 *
 * ⚠ 未覆盖（下一片）：`running` 的 run 被停止后若容器死掉 / worker 再不报终态，`cancelling` 无人收敛；
 *   本端点不解决这个问题（心跳 `stop_run_ids` 只把停止信号送给**还活着的** worker）。
 *
 * `notify`（#277-A2，可选）：形状即 `internal.js notifySessionEvents(sessionId, events)`，由 http.js 注入；
 * 只在「直接终态」那一步真的写了 `run_end` 后、在 **COMMIT 之后**调一次（失败不影响 200，同 postMessage
 * 的 `onSessionTitle` 口径）。`running → cancelling` 分支**不**推：它的 `run_end` 由 worker 的 U2 终态事务产出。
 */
/**
 * E3（评审 cp-2612262243）：`stopSessionOnce` 的外层死锁重试。
 *
 * 为什么要重试而不只靠预锁：本文件级联段与 **finishRun（`internal.js:1246→1345`）/ reaper
 * （`:2706→:2726`）/ 创建补偿（`:3068→:3091`）** 那三条既有的 `runs → sessions` 反向序仍可成环
 *（那三条的锁序本单不改，取舍与收敛策略写在 `sessions.js` 级联段的 D3/E3 注释里）。
 * Postgres 断一方时报 SQLSTATE `40P01`，而停止是**用户手按的控制面动作** ⇒ 静默重试一轮比弹
 * 「操作失败」好；退避 50/100/200ms 与仓内其它重试同量级，**最多重试 3 次**。
 *
 * 三条边界：
 *   · **COMMIT 后不重试**天然成立：`40P01` 只可能由事务内语句抛出，COMMIT 之后的 SSE 推送/`notify`
 *     抛的不是这个码 ⇒ 不会把已生效的停止重跑一遍，也不会双推。
 *   · 重试是**整段事务重来**（`stopSessionOnce` 里那些局部量：`runEnds`/`cascaded`/`runEndsBySession`
 *     等全部随重新调用重新分配），不拿上一轮的部分结果；本轮未提交就全回滚，所以不会丢写也不会重写。
 *   · 其它错误（包括 `no_active_run` 这类业务 409）照旧直接抛出，**不**被重试掩盖。
 */
const STOP_DEADLOCK_RETRY_LIMIT = 3;
const STOP_DEADLOCK_BACKOFF_MS = [50, 100, 200];

export async function stopSession(pool, opts) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await stopSessionOnce(pool, opts);
    } catch (err) {
      if (err?.code !== '40P01' || attempt >= STOP_DEADLOCK_RETRY_LIMIT) throw err;
      const backoff = STOP_DEADLOCK_BACKOFF_MS[Math.min(attempt, STOP_DEADLOCK_BACKOFF_MS.length - 1)];
      await new Promise((resolve) => { setTimeout(resolve, backoff); });
    }
  }
}

async function stopSessionOnce(pool, { userId, sessionId, notify }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const s = await fetchSession(client, sessionId, userId, { forUpdate: true });

    // 第 1 步 CAS：queued → 终态（未开始就被取消）。转换合法性见 internal.js validateTransition
    // 的 `queued → finished|failed` 边（portal.md §9.6）。
    // #277-A2 守卫：`status='queued'` **不足以**判定「从未开始」——认领只写 `run_queue`
    // （`status='claimed'` + `claim_token` + `owner_container_id` + `lease_until`，见 schema.sql §8），
    // `runs.status` 要等 worker 上报 U2 `/state`（`running`）才变 `running`，所以「已领走、还没来得及写 running」的
    // run 这里仍是 `queued`。把它直接终态会 ①写下说谎的 detail='cancelled_before_start'（它其实已开始）、
    // ②清掉租约 ⇒ worker 随后写终态被 fencing 拒（lease_lost）⇒ **那一次 attempt 的 usage 丢掉**。
    // 故用租约事实（已领走 = `q.status='claimed'` 且 `lease_until > now()`）把它排除，让它落到第 2 步
    // → `cancelling`（为什么 cancelling 才是能收敛的那条路：见本函数 docstring 的三条理由）。
    // ⚠ 守卫必须带 `lease_until > now()`：租约**已过期**的 claimed 行按 reaper 口径属于「worker 已死」
    //   （reaper 分支2/3 会把它回 pending 或判 failed），此时没有任何活着的执行体会再来报终态
    //   ⇒ 仍该直接终态，否则就退回 #277 的卡死态。
    const killedQueued = await client.query(
      `UPDATE runs
          SET status = 'finished',
              termination = '{"reason":"aborted","detail":"cancelled_before_start"}'::jsonb,
              cancel_requested_at = COALESCE(cancel_requested_at, now()),
              ended_at = now()
        WHERE session_id = $1 AND status = 'queued'
          AND NOT EXISTS (SELECT 1 FROM run_queue q
                           WHERE q.run_id = runs.id AND q.status = 'claimed' AND q.lease_until > now())
        RETURNING id`,
      [s.id],
    );
    // 出队：终态 run 绝不能留在 `run_queue`（照 finishRun / releaseRun / reaper 的 cancelled 写法：
    // queue → 'cancelled' + 清 claim_token/owner_container_id/lease_until/claimed_at，不发明第三种）。
    // 同时**同事务合成 `run_end`**（#277-A2 返修 2）：不合成则活页面的输入框要等刷新才能摘「运行中」
    // ——写法照 `internal.js finishRun` / `provisioner.js terminateActiveRuns` 的先例（client_event_id
    // = `<runId>:final:run_end`、seq 走 §7.3 统一分配器 `allocSeq`、`ON CONFLICT DO NOTHING`），不自创第三种。
    // 锁序（为何此处**不需要** provisioner 那个独立小事务 B）：本事务已在开头 `fetchSession(..., FOR UPDATE)`
    // **持住 chat_sessions 单行**，同事务内 `allocSeq`（再改同一行）不引入新锁序也不会自锁；provisioner
    // 那段注释里「runs → sessions 与 stopSession 反序」的问题在这里根本不存在（它就是 stopSession，
    // 本来就是 sessions → runs）。后人照抄小事务 B 反而绕远，且会把「终态 + run_end」拆成两次提交。
    const runEnds = [];
    for (const row of killedQueued.rows) {
      // issue #346：**同一事务**给这条 run 的用户消息打「删除标记」（迁移 0050）。
      // 为什么打在这里而不是别处：
      //   ① 只有这一条路径该打——本分支的 run 从未开始（`status='queued'` 且租约未被人领走），
      //      那句输入确实「一个字都没被执行」；`running → cancelling` 那条（第 2 步）属 #278，
      //      它已经执行到一半，把它的输入判成「未执行」是撒谎，故**不在这里**。
      //   ② 必须与本 CAS 同事务：终态落库而标记没落 ⇒ 下次 run 仍把这句话当待办重做（本单的病）；
      //      标记落库而终态没落 ⇒ 一句正常话被藏进引擎上文之外。两者只能一起成功或一起回滚。
      //   ③ 只打标记、**不删行**：`messages` 行是对话流 DTO 的锚点（#502 之后 `content` 多是空锚点行，
      //      正文只在账本里），删行 = UI 空白 = 吃掉用户资产。引擎侧的不可见由
      //      `transcript-store.js#readRoundRows` 的过滤负责，界面侧继续看得见（带 `cancelled: true`）。
      // `cancelled_at IS NULL` ⇒ 幂等：重复点停止（重放走到这里时）不会把时间戳刷成新值。
      await client.query(
        `UPDATE messages SET cancelled_at = now()
          WHERE run_id = $1 AND role = 'user' AND cancelled_at IS NULL`,
        [row.id],
      );
      const q = await client.query(
        `UPDATE run_queue
            SET status = 'cancelled', claim_token = NULL, owner_container_id = NULL,
                lease_until = NULL, claimed_at = NULL
          WHERE run_id = $1 RETURNING attempts`,
        [row.id],
      );
      // run_end 载荷形状与 finishRun 合成的那条同构（termination/usage/rounds/attempt）：
      // 未开始就被取消 ⇒ 零用量、零轮次（与 provisioner offboard 合成那条同口径）。
      const payload = {
        termination: { reason: 'aborted', detail: 'cancelled_before_start' },
        usage: { input_tokens: 0, output_tokens: 0 },
        rounds: 0,
        attempt: Number(q.rows?.[0]?.attempts ?? 1),
      };
      const seq = await allocSeq(client, s.id);
      await client.query(
        `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
         VALUES ($1, $2, $3, $4, 'run_end', $5, now())
         ON CONFLICT (run_id, client_event_id) DO NOTHING`,
        [row.id, s.id, seq, `${row.id}:final:run_end`, JSON.stringify(payload)],
      );
      // issue #502 形态 M 在这里**故意不写** `run_end.payload.partial_text`，不是漏接：
      // 本分支的 run 从未开始（`runs.status` 仍是 `queued`，worker 先报 U1 `running` 才会开跑），
      // 而碎片只可能从 U3 上来 ⇒ 此时进程内缓冲必然是空的，`internal.js#runEndPartialKeys` 会直接
      // 返回空对象（= 载荷逐字不变）。所以这里**不调它也没有任何缺口**，而留着这段理由是必要的：
      // 将来若有「queued 但已流式过」的终态点，接 `runEndPartialKeys(runId)` 并开载荷即可
      //（别又开一条事件行 —— 形态 M 的落点是既有的 `run_end`，理由见那处注释）。
      runEnds.push({ run_id: row.id, seq, payload });
    }

    // 第 2 步 CAS：剩下的 running → cancelling（等 worker 报终态，见上方 ⚠）。
    // #277-A2：与第 1 步的守卫**互为补集**——「已领走、还没写 running」的 run（runs.status 仍是 `queued`
    // 且租约有效）在第 1 步被排除，必须由这一步接住，否则两步都 0 行会掉进 409 `no_active_run`。
    let res;
    if (killedQueued.rows.length > 0) {
      res = killedQueued.rows.map((r) => ({ id: r.id, status: 'finished' }));
    } else {
      const cancelling = await client.query(
        `UPDATE runs
            SET status = 'cancelling', cancel_requested_at = COALESCE(cancel_requested_at, now())
          WHERE session_id = $1
            AND (status = 'running'
                 OR (status = 'queued' AND EXISTS (SELECT 1 FROM run_queue q
                        WHERE q.run_id = runs.id AND q.status = 'claimed' AND q.lease_until > now())))
          RETURNING id`,
        [s.id],
      );
      res = cancelling.rows.map((r) => ({ id: r.id, status: 'cancelling' }));
    }

    // ---------------------------------------------------------------------------
    // issue #1302 T6.1/T6.2：沿 `chat_sessions.parent_session_id` 级联停子（同一事务）
    //
    // 为什么不把上面两条 SQL 改成 `session_id = ANY(...)`（看着更省）：
    //   ① 父 run 常常**早已结束**（父会话空闲、子还在跑：父 worker 被 stop 时如果 agentd 离线，
    //      没人通知子的 worker ⇒ 子行留在 `running`）。此时「本会话的活跃 run」这条谓词根本
    //      捞不到子，必须**按子会话**查——这是本单的主缺陷，不是优化。
    //   ② 子的终态要落进**子会话**的事件流：`seq` 按会话分配（`allocSeq(client, 子会话 id)`）、
    //      SSE 按会话推（`notify(子会话 id, …)`）。拿父会话 id 去分配 seq 会把事件写进错的流。
    //   ③ 响应契约里的 `run` 仍是**本会话**那一条（`portal/test/session-stop-queued.test.js` 与
    //      前端 `stores/workbench.ts` 都读它），子的处置放在 **additive** 的 `cascaded` 里：
    //      一条都没停到 ⇒ `[]`（不是 `null`，前端不必分形状）。
    //
    // 递归 CTE：M1 的深度恒为 1（子会话不能再派生子会话，`internal.js` 的 `ps.kind !== 'main'`
    // 已拦死），写成递归是给「将来放开嵌套」留路，不是给 M1 兜底。只收 `status='active'` 的
    // 子会话：已归档的子会话不在这次停止的处置范围内（它的活跃 run 归 reaper 管）。
    //
    // 锁序（本段是新锁面，逐条核过）：本事务已持 `chat_sessions(父)` 的 FOR UPDATE；本段只读
    // 子会话 id、再 UPDATE **已提交**的子 run 行（READ COMMITTED 看不见并发事务刚 INSERT 的子
    // run ⇒ 不会等它的锁）。`createSubagentSession` 的方向是 `runs(父) FOR UPDATE → INSERT
    // chat_sessions(子) → INSERT run_queue`，与本段没有共同的行 ⇒ 不构成环。父 run 那一侧的
    // 既有锁序（sessions → runs）一字未动。
    const childSessions = await client.query(
      `WITH RECURSIVE kids AS (
         SELECT id FROM chat_sessions
          WHERE parent_session_id = $1 AND status = 'active'
         UNION ALL
         SELECT c.id FROM chat_sessions c JOIN kids k ON c.parent_session_id = k.id
          WHERE c.status = 'active'
       )
       SELECT id FROM kids /* #1302 cascade children */`,
      [s.id],
    );
    const childIds = childSessions.rows.map((r) => r.id);
    /** 级联处置结果：`[{id, session_id, status}]`，`status` 是本段写完后的状态。 */
    const cascaded = [];
    // COMMIT 后按**会话**分组推 run_end（子的终态属于子的事件流）。
    const runEndsBySession = new Map();
    if (runEnds.length > 0) runEndsBySession.set(s.id, runEnds);

    if (childIds.length > 0) {
      // D3 + E3（评审 cp-2612262243）：本段的锁序是 **父 chat_sessions → 子 chat_sessions（按 id）→ runs → run_queue**。
      // 为什么要预锁子会话：级联段下面会先 UPDATE 子 `runs`、再 `allocSeq` 去 UPDATE 子 `chat_sessions`，
      // 而下面四个对手里至少一个拿的是**反向序**，不预锁就与它们各自成环：
      //   1. **直接停那个子会话**（`stopSession(子会话)`）：`fetchSession(… FOR UPDATE)` → UPDATE 同一条 `runs`（正向）；
      //   2. **`finishRun`**（worker 报终态）：`internal.js:1246` 锁 `runs` → `:1345` `allocSeq` 锁 `chat_sessions`（**反向**）；
      //   3. **reaper**：`internal.js:2706` 锁 `runs`/`run_queue` → `:2726` `allocSeq` 锁 `chat_sessions`（**反向**）；
      //   4. **创建补偿** `compensateAbandonedChildRun`：`:3068` 锁 `runs` → `:3091` `allocSeq` 锁 `chat_sessions`（**反向**）。
      // ⚠ 不拿 `createSubagentSession` 当对手：它**不取任何显式行锁**（`internal.js:3253-3264` 写明了
      // 这一点，#1291 复审的结论就是「不加行锁」；上一版注释说它 `FOR UPDATE` 锁父 run 是错的），
      // 它只会因两个外键拿父 `chat_sessions`/父 `runs` 的 `FOR KEY SHARE`，与上面的序不闭环。
      // **取舍（已定口径，不再假装无环）**：2/3/4 那三条反向序是既有形状，本单不改它们的锁序
      // （改了会同时动 finishRun/reaper/补偿三条收敛路径，风险大于收益）。收敛策略是：
      //   · 事务短（本段一共五条写语句，没有外部 IO）；
      //   · 真撞上由 Postgres 断一方（40P01 deadlock_detected）；
      //   · `stopSession` 外层带 **40P01 重试**（见本文件 `stopSession` 的 wrapper）⇒ 用户那一按多半自愎；
      //   · reaper / worker 重报下一轮会重入，补偿只在创建那一次跑（失败已有 `compensated:false` 口径）。
      await client.query(
        `SELECT id FROM chat_sessions WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE /* #1302 cascade lock children */`,
        [childIds],
      );
      // 幂等重放（重复点停止）：子**在本次调用之前**就已经在 `cancelling` ⇒ 不写任何东西，但必须
      // **报出来**——否则第二次停止会因为「父已终态 + 子无可写」掉进 409 `no_active_run`，而界面上
      // 那次停止明明还没收敛完。
      // ⚠ 这条读必须排在下面两步写**之前**：Postgres 在同事务里能看见自己刚写的行，写完再读会把
      // 「本次刚标成 cancelling 的」再当一次重放 ⇒ `cascaded` 里同一 run 出两条（前端会重复渲染）。
      const childReplay = await client.query(
        `SELECT id, session_id FROM runs
          WHERE session_id = ANY($1::uuid[]) AND status = 'cancelling'
          ORDER BY queued_at DESC /* #1302 cascade replay */`,
        [childIds],
      );
      for (const row of childReplay.rows) {
        cascaded.push({ id: row.id, session_id: row.session_id, status: 'cancelling' });
      }

      // 子·第 1 步：没有活租约 ⇒ **直接终态**。依据（issue #1302 T6.2 选的那一种）：
      //   ① 判定用的租约事实与上面父的 #277-A2 守卫**同一句话**（`q.status='claimed'` 且
      //      `lease_until > now()`）——「有活着的执行体会来报终态」这件事只有一种写法；
      //   ② 没有活租约时确实没人来报：agentd 离线 ⇒ 既没有心跳 `stop_run_ids`（谓词要求 run 在
      //      worker 上报的 runs 列表里）也没有 U2；
      //   ③ 留在 `cancelling` 不是死路（reaper 分支 ① 专收「已 stop 但容器死」⇒ finished），但
      //      那要等一个租约周期，而用户刚刚按了停止；portal 手里就有判据，就地收敛，UI 不必空等。
      //   ⇒ 结论：**有活租约 → `cancelling`（活 worker 报终态），无活租约 → 直接终态**。
      // `detail` 按先态分两种真话：`queued`（从未开始）⇒ `cancelled_before_start`，与父那条同值
      // （也让下面的幂等重放读认得它）；`running`（已开始、执行体已死）⇒ `cancelled_no_live_worker`，
      // 不说谎成「没开始」。
      // S1（评审 cp-2612262214）：旧写法 `UPDATE runs … RETURNING status AS previous_status` 在真 PG 里
      // 拿到的是**更新后**的值（恒 `finished`）⇒ `queued` 子永远不会被写 `messages.cancelled_at`，
      // 合成事件的 detail 也恒是 `cancelled_no_live_worker`（说「执行体已死」而它从未开始）。
      // 假池当时自己存了旧值 ⇒ 两边都不红。现在先 CTE 取出（并锁定）目标行与**先态**，再 UPDATE，
      // `previous_status` 取自 CTE 投影——真库上这个值就是先态，与 `SET` 里那个 `CASE` 同源。
      // E2（评审 cp-2612262243）：**`target` 必须锁行**。旧写法它只是个普通 SELECT：并发事务（worker
      // 刚把这条子 run 收敛成终态）提交后，外层 `UPDATE … FROM target` 等锁重评时只重判它自己的
      // `runs.id = target.id`，**不**重判 target 里的 `status IN (…)` ⇒ 可能把已 `finished` 的行覆盖成
      // 取消终态，或把「已开始」错判成 `cancelled_before_start`。现在 target 里 `FOR UPDATE`：
      // READ COMMITTED 下锁读遇到被并发改过的行会**等锁 → 取最新版本 → 重评它自己的 WHERE**
      //（PG 文档：SELECT FOR UPDATE 等锁后用新数据重评条件，不再满足就不返回该行）⇒ 外层 UPDATE
      // 拿不到它：既不覆盖已跑完的子，也不会给它写一句「被取消」。（注释写在 SQL 外：这条 SQL 会被
      // 测试假池把空白归一成一行的日志，SQL 内的 `--` 注释在那种形态下会吞掉后半句。）
      const childTerminal = await client.query(
        `WITH target AS (
            SELECT id, session_id, status
              FROM (SELECT r.id, r.session_id, r.status
                      FROM runs r
                     WHERE r.session_id = ANY($1::uuid[]) AND r.status IN ${ACTIVE_RUN_STATES_UNFINISHED}
                       AND NOT EXISTS (SELECT 1 FROM run_queue q
                                        WHERE q.run_id = r.id AND q.status = 'claimed' AND q.lease_until > now())
                     FOR UPDATE) AS locked_targets
           ),
           locked AS (
             UPDATE runs
                SET status = 'finished',
                    termination = CASE WHEN target.status = 'queued'
                          THEN '{"reason":"aborted","detail":"cancelled_before_start"}'::jsonb
                          ELSE '{"reason":"aborted","detail":"cancelled_no_live_worker"}'::jsonb END,
                    cancel_requested_at = COALESCE(runs.cancel_requested_at, now()),
                    ended_at = now()
               FROM target
              WHERE runs.id = target.id
              RETURNING runs.id AS run_id, target.session_id AS session_id,
                        target.status AS previous_status
           )
         SELECT run_id, session_id, previous_status FROM locked /* #1302 cascade terminal */`,
        [childIds],
      );
      for (const row of childTerminal.rows) {
        const runId = row.run_id ?? row.id; // CTE 投影叫 `run_id`；假库可能按旧名回 ⇒ 两个名字都接
        // 出队 + 消息标记 + 合成 run_end：三条都与父的两条路径同口径（#277-A2 / #346 / F3）。
        // 与父的唯一差别：`cancelled_at` 只给**从未开始**（`queued`）的那批——`running` 过的子
        // 已经执行到一半，把它的输入判成「未执行」是撒谎（#346 的原口径）。
        if (row.previous_status === 'queued') {
          await client.query(
            `UPDATE messages SET cancelled_at = now()
              WHERE run_id = $1 AND role = 'user' AND cancelled_at IS NULL`,
            [runId],
          );
        }
        const q = await client.query(
          `UPDATE run_queue
              SET status = 'cancelled', claim_token = NULL, owner_container_id = NULL,
                  lease_until = NULL, claimed_at = NULL
            WHERE run_id = $1 RETURNING attempts`,
          [runId],
        );
        const payload = {
          termination: { reason: 'aborted', detail: row.previous_status === 'queued' ? 'cancelled_before_start' : 'cancelled_no_live_worker' },
          usage: { input_tokens: 0, output_tokens: 0 },
          rounds: 0,
          attempt: Number(q.rows?.[0]?.attempts ?? 1),
        };
        const seq = await allocSeq(client, row.session_id);
        await client.query(
          `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
           VALUES ($1, $2, $3, $4, 'run_end', $5, now())
           ON CONFLICT (run_id, client_event_id) DO NOTHING`,
          [runId, row.session_id, seq, `${runId}:final:run_end`, JSON.stringify(payload)],
        );
        if (!runEndsBySession.has(row.session_id)) runEndsBySession.set(row.session_id, []);
        runEndsBySession.get(row.session_id).push({ run_id: runId, seq, payload });
        // issue #1303 T10：级联也是一处**子 run 终态产出点** ⇒ 同一事务落一条通知（口径与其他六处一致，
        // 由 `recordSubagentTerminalNotification` 自己判「是不是子、有没有父、是不是终态」）。
        // 下面收口处会把这些通知连同父的一起置 `discarded`（用户叫停了）⇒ 净效果是零新 run，
        // 但「子进终态就写一行」这条不变式在七处都是真的（不靠「这一处忘了写」维持）。
        await recordSubagentTerminalNotification(client, runId);
        cascaded.push({ id: runId, session_id: row.session_id, status: 'finished' });
      }

      // 子·第 2 步：有活租约（含「已领走但还 queued」）⇒ `cancelling`，等 worker 经 U2 报终态；
      // 容器在这一步之后死掉 ⇒ reaper 分支 ①（`cancelling` + 租约过期）收，不是孤儿。
      const childCancelling = await client.query(
        `UPDATE runs
            SET status = 'cancelling', cancel_requested_at = COALESCE(cancel_requested_at, now())
          WHERE session_id = ANY($1::uuid[])
            AND (status = 'running'
                 OR (status = 'queued' AND EXISTS (SELECT 1 FROM run_queue q
                        WHERE q.run_id = runs.id AND q.status = 'claimed' AND q.lease_until > now())))
          RETURNING id, session_id /* #1302 cascade cancelling */`,
        [childIds],
      );
      for (const row of childCancelling.rows) {
        cascaded.push({ id: row.id, session_id: row.session_id, status: 'cancelling' });
      }
    }

    if (res.length === 0) {
      // 幂等重放：已在 cancelling（重复点击），或本端点已把未开始的 run 直接终态（同因重放）。
      // issue #1302：这条读**照旧无条件跑**（不得因为「级联停到了子」就跳过）——否则父自己那一条
      // 仍在 `cancelling` 的 run 会从响应里消失（`run` 变成 `null`），而旧客户端只读 `run`。
      const replay = await client.query(
        `SELECT id, status FROM runs
          WHERE session_id = $1
            AND (status = 'cancelling'
                 OR (status = 'finished' AND termination ->> 'detail' = 'cancelled_before_start'))
          ORDER BY queued_at DESC LIMIT 1`,
        [s.id],
      );
      // issue #1302：父会话自己没有任何可停/可重放的 run，但**级联停到了子**（父 run 早已结束、
      // 子还在跑的形状）⇒ 这不是「没东西可停」，必须 200，不能 409（此时 `run` 为 `null`）。
      if (replay.rows.length === 0 && cascaded.length === 0) {
        throw new SessionError('no_active_run', '会话没有正在运行的 run', { httpStatus: 409, en: 'no active run on session' });
      }
      res = replay.rows;
    }

    // coach S2b ④（docs/design/coach.md §6.1/§7.5）：用户按停止 ⇒ 关教练，落在**同一个收口事务内**
    // （COMMIT 之前，紧贴上面 runs 的收口）。为什么不能从 run 终态反推：`termination.reason='aborted'`
    // 不唯一指向用户意图——offboarding（offboarding.js:177-185）、重建、lease 丢失都会写 aborted；
    // 只有这个**用户面动作**才算「你按了停止」。会话没有 coach 行 ⇒ 零行更新（合法，不是错误）。
    await client.query(
      `UPDATE session_coach
          SET enabled = false, disabled_reason = 'user_stop', nudge_count = 0, updated_at = now()
        WHERE session_id = $1 AND enabled`,
      [s.id],
    );

    // issue #1303 T10：停父 ⇒ 待投的后台子通知全部作废（**同一事务**，COMMIT 前）。
    // 口径与 coach ④ 同一句话：只有这个**用户面动作**算「你按了停止」——子终态自己写的 aborted
    // 不指向用户意图。范围是**父 + 被级联的子**：子的通知也是递给这个被停住的会话的。
    // 验收判据「停父后零新 run」就钉在这一行：没有它，reaper 下一拍会把停掉的子收敛成终态，
    // 然后给一个用户刚刚停住的会话起一个 synthetic run。
    await discardPendingNotifications(client, [s.id, ...childIds]);
    // 评审 P1-3：上面那句只作废**已存在**的行；真正挡住「子后被收敛成终态又插一条 pending」的是
    // 这一句：父会话上落下持久的 `notify_blocked_at`，`recordSubagentTerminalNotification` 的谓词会
    // 看它——没有这一列，停父与子的终态之间无论谁先谁后，总有一个窗口会再起一个 run。
    // 子会话一并挡上：级联中的子自己的通知本来也是递给这个被停住的会话的。
    await markParentNotifyBlocked(client, [s.id, ...childIds]);

    await client.query('COMMIT');
    // SSE 推送必须在 COMMIT **之后**（同 finishRun / postMessage 的 `onSessionTitle`）：
    // 先于落库到达客户端会让前端重取到未提交的旧状态。事件不推也不影响已落库的终态（尽力而为）。
    // 形状与 finishRun 合成的那条一致（{ seq, ts, run_id, type, payload }），前端无需分路径处理。
    // issue #1302 T6.5：**按会话分组逐个推**——`notify(sessionId, events)` 的第一个参数是会话 id
    // （`http.js` 注入的是 `internal.notifySessionEvents`，它按会话查 hub）。级联停到 N 个子会话
    // 时只推父会话那一个，子会话的活页面就永远摘不掉「运行中」。
    for (const [sid, events] of runEndsBySession) {
      if (events.length === 0) continue;
      try {
        notify?.(sid, events.map((e) => ({
          seq: e.seq, ts: new Date().toISOString(), run_id: e.run_id, type: 'run_end', payload: e.payload,
        })));
      } catch { /* 推送失败不影响已落库的终态与事件 */ }
    }
    // `run` 保持既有契约（本会话那一条）；父会话自己无可停的 run 时为 `null`（新增形状，
    // 只出现在「父空闲、只有子在跑」这一种以前会 409 的形状上）。
    return {
      run: res.length > 0 ? { id: res[0].id, status: res[0].status } : null,
      cascaded,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// issue #114：「AI 改名」——按需的一次 LLM 调用（用户点按钮才花钱，不做任何自动刷新）
//
// **issue #322 起：标题只有一条生成路径。**手工改名（本文件的 `generateAiTitle`）与自动改名
// （`session-title.js` 的 `evaluateAutoTitle`）**都**调 `portal/src/title-llm.js` 的 `generateTitle()`，
// 那个文件再调 `portal/src/llm-chat.js`（portal 侧**对话调用面**的唯一出口：URL 拼接 / `max_tokens` 必发 /
// 超时到点必报错 / 错误映射 / key 只进 `Authorization` 头都在那里）。系统提示、上下文形状、输出预算、
// provider 形态⇒ **只有一份**，在 `title-llm.js`；本文件只留会话业务：取上下文 → 调生成 → 清洗 → 落库 → 推送。
//
// 「例外」这个词从本单起消失：过去本端点被写成「决策者批准的例外（portal 允许直连一次对话）」，
// 而 #322 把生成统一回 portal 后，portal 就是标题的**唯一实现点**，它不再是例外，只是一条正常实现。
// （另：此处与 `portal.md` §4.5a 过去写「原则出自 #88『portal 不持 LLM 客户端』」是**记错了**——#88 原文是
// 「只动 portal + 前端展示；runner/agentd 零改动」，方向相反；真实成因是实现把自动标题放到了 runner。）
//
// 新加的 portal 直连对话**不许**自己拼 `fetch`，一律走 `llm-chat.js`（`llm.js` 是网关**管理面**，不发对话）。
//
// key 纪律（llm.js 三条存储纪律 ③）：api_key 只进 Authorization 请求头，
// 绝不进日志/错误信息/HTTP 响应（`llm-chat.js` 里的 redactSecret 做最后一道兜底）。
// ---------------------------------------------------------------------------

/**
 * 以下五个名字是 `title-llm.js` 里那份的**别名**（#322 前这些值由本文件定；现在生成只有一条路径，
 * 值也只有一个定义点）。保留名字是为了：既有调用方 / 文档 / 测试口径一字不动
 * （`portal/test/llm-chat.test.js` 钉的就是「与 `sessions.js` 同一个数」）。
 *
 * `AI_TITLE_MAX_TOKENS` 就是 #315 里那个「必发的 512」——它等于 `llm-chat.js` 的显式默认
 * `LLM_CHAT_DEFAULT_MAX_TOKENS`，不再是本文件自己写的字面量（两条路径共用一个数 = #315 的病因消失）。
 * 不发会怎样的完整因果链留在 `title-llm.js` 与 `docs/api/portal.md` §4.5a。
 */
export const AI_TITLE_CONTEXT_MESSAGES = TITLE_CONTEXT_MESSAGES;
export const AI_TITLE_CONTEXT_MAX_LEN = TITLE_CONTEXT_MAX_LEN;
export const AI_TITLE_TIMEOUT_MS = TITLE_LLM_TIMEOUT_MS;
export const AI_TITLE_MAX_TOKENS = TITLE_LLM_MAX_TOKENS;
/** 系统提示：与 `AUTO_TITLE_MAX_LEN`（30）同口径（落库前仍过一遍 `sanitizeTitle`）；两条路径共用。 */
export const AI_TITLE_SYSTEM_PROMPT = TITLE_SYSTEM_PROMPT;

// 拼接改名上下文的纯函数已抽到 `title-llm.js`（两条路径共用），此处重新导出，名字与行为一字未改。
export { buildAiTitlePrompt };

// 以下三个「一次对话请求」的通用件（URL 拼接 / 取助手文本 / 脱敏）**已搬到 `llm-chat.js`**——那是
// portal 侧对话调用面的唯一定义点（工单 261020-04，#315 追加）。此处**重新导出**只为让既有调用方
// 与文档口径不受影响（名字与行为一字未改）；**新代码请直接从 `./llm-chat.js` 引**。
export { chatCompletionsUrl, extractAssistantText, redactSecret };

/**
 * AI 改名必须使用该 FDE 的 **活绑定**（LiteLLM 虚拟 key）；不再回退到 Station 本地 provider 目录。
 *
 * 取数与 provider 形态住在 `title-llm.js` 的 `resolveTitleLlmProvider`（手工与自动**共用那一份**，
 * 它拿不到绑定时返回 `null` 而不抛错）。**是否报错是会话业务的判断**：手工改名是用户主动点的，
 * 没绑定就 `409 llm_not_configured`（文案与收口前逐字一致）；自动改名则静默退到降级链。
 */
export async function resolveAiTitleProvider(pool, userId, { gatewayUrl = 'http://127.0.0.1:4100' } = {}) {
  const provider = await resolveTitleLlmProvider(pool, userId, { gatewayUrl });
  if (provider) return provider;
  throw new SessionError(
    'llm_not_configured',
    '该 FDE 未配置 LiteLLM 虚拟 key（AI 改名需要一次 LLM 调用）：请在管理台配置 LiteLLM 模型',
    { httpStatus: 409, en: 'this FDE has no LiteLLM virtual key configured (renaming with AI needs one LLM call); configure a LiteLLM model in the admin console' },
  );
}

/**
 * POST /api/sessions/:id/ai-title —— 「AI 改名」（issue #114）。
 * 属主鉴权同 PATCH（fetchSession：非属主/不存在/已归档一律 404）。
 * 流程：取上下文 → 解析 provider（无 → 409）→ 一次 chat/completions（15s 超时，失败 → 502）
 *       → sanitizeTitle 清洗（≤30 字）→ 落库 title_source='manual'（用户主动触发，自动流程不得覆盖）。
 * 工单 261020-04（#315 追加）：那条手搓 `fetch`（自拼 URL / 自写超时 / 自填 max_tokens）**已退役**；
 * 工单 #322：生成那一层（系统提示 / 上下文形状 / 预算 / provider 形态）**再往上收一层**到
 * `title-llm.js`，与自动改名共用同一个出口 ⇒ 手工与自动不再可能是两套语义。
 * 本函数只负责会话业务（取上下文、清洗、落库、推送）；「发一次对话」的口径在 `llm-chat.js`。
 * 错误类型仍用 `SessionError`（作为 `ErrorCtor` 递给 client）⇒ `http.js` 的映射不用改，状态码 /
 * `error.code` / 文案与收口前一致（`error.details` 是错误体里本就可选的附加结构，只放原因与状态码，
 * 见 `docs/api/portal.md` §4.5a）。
 * @returns 更新后的会话行（rowToSession 形状）
 */
export async function generateAiTitle(pool, {
  userId, sessionId, gatewayUrl, fetchImpl = fetch, timeoutMs = AI_TITLE_TIMEOUT_MS, notify, log = console,
} = {}) {
  await fetchSession(pool, sessionId, userId);

  // P3 PR②b B1 ①（issue #114）：AI 改名上下文的前 N 条 user 文本**改从 transcript 投影取**
  // （`fetchUserTextTurns` → `projectSessionMessages` 同一口径）。投影对该轮无证据时才 legacy
  // 回退 `messages.content`（迁移 0015 之前的行；legacy-only，不用于新会话）。
  const turns = await fetchUserTextTurns(pool, { sessionId, limit: AI_TITLE_CONTEXT_MESSAGES });
  const contexts = turns.map((turn) => turn.text);
  if (contexts.length === 0) {
    throw new SessionError('no_user_messages', '会话还没有用户消息，无法生成标题', { httpStatus: 409, en: 'the session has no user messages yet, so a title cannot be generated' });
  }

  const provider = await resolveAiTitleProvider(pool, userId, { gatewayUrl });

  // #322：生成走**唯一入口** `title-llm.js` 的 `generateTitle()`（它再走 `llm-chat.js`：URL 拼接 /
  // `max_tokens` 必发 / 超时 / 错误映射 / key 只进 Authorization 头都在那里定死）。本处只传会话业务
  // 需要的东西：上下文拼成的 user 提示、超时、`ErrorCtor`（递 SessionError ⇒ `http.js` 的映射零改动）、
  // 以及日志用的 tag/session（日志文本与收口前一致）。预算/温度/系统提示不再在本文件出现——它们只
  // 在 `title-llm.js` 有一份，自动改名吃的是完全同一份。
  // #596：`systemPrompt` = DB 生效值（读不到 ⇒ 内置 `TITLE_SYSTEM_PROMPT`，`resolveEffectiveTitlePrompt`
  // 永不抛）。提示词**不是守卫**：下面照旧 `sanitizeTitle` 后才落库。
  // #1008：内置那份按**会话属主**（`userId`，本作用域已有）的 `users.locale` 选语言；管理员覆写不看语言。
  const titlePrompt = await resolveEffectiveTitlePrompt({ pool, userId, log });
  const text = await generateTitle({
    provider,
    systemPrompt: titlePrompt.text,
    userPrompt: buildAiTitlePrompt(contexts),
    timeoutMs,
    fetchImpl,
    ErrorCtor: SessionError,
    log,
    logTag: 'ai-title',
    logContext: `session=${sessionId}`,
  });

  const title = sanitizeTitle(text);
  if (title == null) {
    log?.warn?.(`[ai-title] 上游未返回可用标题（session=${sessionId}）`);
    throw new SessionError('llm_upstream_failed', 'LLM 未返回可用的标题', { httpStatus: 502, en: 'the LLM returned no usable title' });
  }

  // title_source='manual'：用户主动触发 → 任何自动流程（evaluateAutoTitle 只写 'auto' 行）不得覆盖。
  const upd = await pool.query(
    `UPDATE chat_sessions SET title = $2, title_source = 'manual', updated_at = now()
      WHERE id = $1 AND status = 'active'
      RETURNING id, user_id, project_id, cwd, title, title_source, ${llm.sessionBoundModelSelectSql('chat_sessions.user_id')}, status, last_seq, created_at, updated_at`,
    [sessionId, title],
  );
  if (upd.rows.length === 0) {
    throw new SessionError('not_found', '会话不存在', { httpStatus: 404, en: 'session not found' });
  }
  const session = rowToSession(upd.rows[0]);
  log?.info?.(`[ai-title] 会话标题已更新（session=${sessionId}，source=${provider.source}）：${title}`);
  // 多标签页 / SessionPicker 的列表标题实时同步（形状同 #88/#107：{ ts, type, payload:{ title } }）。
  try {
    notify?.(sessionId, [{ ts: new Date().toISOString(), type: 'session_updated', payload: { title } }]);
  } catch { /* 推送失败不影响已落库的标题 */ }
  return session;
}

function rowToSession(r) {
  return {
    id: r.id,
    project_id: r.project_id ?? null,
    cwd: r.cwd ?? null,
    title: r.title,
    title_source: r.title_source ?? 'auto', // issue #88：旧部署行由迁移 0009 回填；缺省兜底 'auto'
    // #526（10 篇 §4 第 4 条）：会话来源。`human`（默认）/ `macro:<宏名>`；侧栏「自动化」分组按
    // `origin LIKE 'macro:%'` 过滤（写入侧归 W7）。旧行/未带列的查询兔底 'human'。
    origin: r.origin ?? 'human',
    // issue #1081：会话 `model` 是**派生值**（读时子查询自 `fde_llm_bindings.main_model_name`，
    // 谓词逐字同心跳），不是 `chat_sessions.model` 列。列名五处读侧同源（llm.js 片段常量）。
    // 无 active 绑定 ⇒ 子查询无行 ⇒ `undefined` ⇒ 这里兼平成 `null`（DTO 契约：无值 = null）。
    model: r[llm.SESSION_BOUND_MODEL_COLUMN] ?? null,
    status: r.status,
    last_seq: Number(r.last_seq),
    created_at: r.created_at?.toISOString?.() ?? r.created_at,
    updated_at: r.updated_at?.toISOString?.() ?? r.updated_at,
  };
}
