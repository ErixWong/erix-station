// 管理台「提示词」面板的**读侧 + 写侧**（issue #596 片 A）。
// 契约：`docs/api/portal.md` §4.19（-1 读侧 / -2 写侧 / -3 渲染 / API / 判据已落在 `portal/test/platform-prompts.test.js`）；
// API 文档：`docs/api/portal.md` §4.19。表：迁移 `0043-platform-prompts.sql`（单行表，`''` = 跟随内置）。
//
// 一句话：平台对 agent 说的两句话（`~/AGENTS.md` 的整段覆写、会话标题的 system）从「改代码 +
// 重建镜像」变成「管理台改一行，下一次 run / 下一次改名生效」。
//
// 形状照 `portal/src/upload-settings.js`（迁移 0036 那一套），不发明第二套：
//   1. **优先级 DB > 内置**，读侧**永不抛、永不 500**：表不存在 / 连接拒 / 到点不返回 ⇒ 回落内置 +
//      一个可区分的 `reason ∈ no_row | read_failed | read_timeout`。配置面坏了不能让物化与改名挂掉。
//   2. **那次读取带超时**（`PLATFORM_PROMPTS_READ_TIMEOUT_MS`，默认 1500ms ⇒ `docs/env.md` §10.1）。
//      只 `catch` 不覆盖「查询发出去而**不返回**」——不返回就永远进不了 catch，而这条读取在
//      **每次物化、每次改名**的路径上（0036 复 audit 活一同一条论证，那里是「每次上传」）。
//      超时按「读不到」处理：回落内置、照常物化/改名，只留 debug 不刷 warn。
//   3. **保存 = 一条 SQL 语句**（`SAVE_SQL`：prev `FOR UPDATE` → 渲染闸 → upsert → 写审计）。
//      审计与设置必须同生共死，旧值必须来自同一语句的快照 ⇒ 调用方（`http.js`）**不得**再补
//      `auth.audit`。判据 `P8` 钉的是「**写 `platform_prompts` 的语句恰好 1 条，且它与写
//      `audit_log` 那条是同一条**」（评审 F4 第 2 项的定稿口径，**不是**「整次保存只有一条
//      `pool.query`」）：涉物化那两格实测共 **7 条** query（JS 预闸预读 1 + 保存（设置与审计）1 +
//      列启用中的 FDE 1 + 每台 2 条入队），逐条点名见 `portal/test/platform-prompts.test.js` 的
//      `P8` 与设计稿 §8 第 11 条。
//      ⚠ 谁拿旧口径（「恰好一次 `pool.query`」）去「修回一次查询」，删的就是下面
//      `updatePlatformPrompts` 里那段 **JS 预闸**（那一段 `闸一（写之前）`）：预读多付的只是
//      1 条 SELECT，而删掉它就是拿「超限也先把正文写进库里」换的。
//   4. **响应一律来自 `RETURNING`**（不信输入）：「保存成功」说的是库里现在那份文本。
//   5. **产品上限不在 DB CHECK，在这里**（分层见 0040 头注释）。两条闸：字段自身上限（字节）+
//      **本次注入正文**（`override || 内置模板`）≤ `AGENTS_MD_INJECT_MAX_TOKENS`（**token**，261214-26）。
//      第二条是必须的：注入正文过长会把 system prompt 撑爆——不拦就是「管理员写了一大段，直到某天
//      发现它被切了一半」。token 闸按**最坏情况**（中 / 英模板取大）算，标识行不进闸。
//   6. **`AGENTS_MD_INJECT_MAX_TOKENS` 与 runner 的字节上限各自守各自的面**：本常量管注入正文的
//      **token** 上限（引擎 `estimateTokens`），`runner/lib/agents-md.js` 的 `AGENTS_MD_MAX_FILE_BYTES`
//      管盘上项目 `AGENTS.md` 的**字节**截断（261214-26 起两者不要求相等，判据 `P9` 从「跨包相等」
//      改为「各自守各自面」）。仍**不在运行期 import** `runner/`：portal 镜像只 `COPY portal/ portal/`
//      （`portal/Dockerfile`），运行期引一个镜像里不存在的文件 = portal 起不来。
//
// 不做（第一期，理由见 issue #596）：per-FDE 覆盖、镜像内那 4 条提示词的在线覆写、版本历史。
// ⚠ **本模块与 `materializer.js` 双向引用**（它要渲染器，我们要它的模板常量）。
//   ESM 循环引用下「对面模块的绑定」在**本模块求值期**可能还没初始化 ⇒ 跨模块的名字
//   **一律只在函数体里用**（顶层读一次就是 `ReferenceError: ... before initialization`，
//   且凡 import 这条链的文件全部连坐）。判据 `P11` 用两个子进程正反两序各加载一次钉住这件事。
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  renderHomeAgentsMd,
  renderAgentsMdBody,
  agentsMdGateRenderTokens,
  agentsMdGateWorstTokens,
  agentsMdTemplateWorstTokens,
  agentsMdBodyInjectTokens,
  AGENTS_MD_EXAMPLE_FDE_NAME,
  AGENTS_MD_TEMPLATE_BODY,
  AGENTS_MD_TEMPLATE_BODY_EN,
} from './materializer.js';
import { enqueueMaterializeChange } from './outbox.js';
import { TITLE_SYSTEM_PROMPT, titleSystemPromptFor } from './title-llm.js';
// 教练判官内置 system 提示词 = 管理台第四格的可覆写内置默认。coach-judge.js 只 import
// `./llm-chat.js` 与 `./coach.js`（两者都不 import 本模块）⇒ 无新循环；本模块**只在函数体里**
// 读 `JUDGE_SYSTEM_PROMPT`（不在顶层求值期读，照 EXAMPLE_FDE_NAME 那条 TDZ 纪律）。
import { JUDGE_SYSTEM_PROMPT } from './coach-judge.js';
import { normalizeUserLocale } from './db.js';
import { FDE_NAME_RE } from './projects.js';
// `{{language}}` 占位符渲染（issue #1177 片 A）：零依赖、不 import 本模块 ⇒ 无新循环；
// 在 `resolveEffectiveTitlePrompt` 的返回点上用它把覆写/内置文本里的占位符按属主语言替换。
import { renderLanguageToken, LANGUAGE_TOKEN } from './language-token.js';

/**
 * 注入侧对「本次会被注入的那段正文」的 **token** 上限（issue #1153，261214-26）。
 *
 * 闸算的是「本次保存后会被注入的那段正文」= `override || 内置模板` 的 token 数（**标识行不
 * 进 prompt ⇒ 不进这道闸**），用**引擎同一个**估算器 `estimateTokens`（见 `materializer.js`）。
 *
 * ⚠ 与 `runner/lib/agents-md.js` 的 `AGENTS_MD_MAX_FILE_BYTES`（= 16 KiB，**字节**）**已不是同一件事**：
 *   那个管的是盘上项目 `AGENTS.md` 文件的字节截断（本次不动），这个管的是注入正文的 token 上限
 *   ⇒ 两者「各自守各自的面」，`P9` 不再要求两者相等。两个 16384 只是数值巧合、单位不同（token ≠ 字节）。
 */
export const AGENTS_MD_INJECT_MAX_TOKENS = 16 * 1024;

/** 整段覆写（`agents_md_override`）的字节上限**已退役**（261214-30）：唯一上限是 token 闸
 *  `AGENTS_MD_INJECT_MAX_TOKENS`。常量保留只为老引用不炸（新代码别再读它）。 */
export const OVERRIDE_MAX_BYTES = 16 * 1024;

/** 标题提示词（`title_prompt`）的写侧上限：2000 字节（它是 system 提示，超这个数就该改代码不是改文案）。 */
export const TITLE_PROMPT_MAX_BYTES = 2000;

/**
 * 教练判官 system 提示词（`coach_judge_prompt`）的写侧上限：4000 字节。
 * 判官的语义判据 + 输出格式说明（不含被解析器固定的末行契约）实际用量约 1 KB，4000 字节留足余量；
 * 它是 system 提示而非文档，超这个数就该改 `coach-judge.js` 的代码而不是往一格文案里堆——与
 * `TITLE_PROMPT_MAX_BYTES` 同口径：上限只在写侧，DB 不写 CHECK（同迁移 0043 的分层）。
 */
export const COACH_JUDGE_PROMPT_MAX_BYTES = 4000;

/**
 * 引擎 judge 5 段与摘要器 2 段（`engine_judge_prompt_*` / `summarizer_prompt_*`，迁移 0061）每格的
 * 写侧上限：每格 2000 字节。它们都是 system 提示（与 `TITLE_PROMPT_MAX_BYTES` 同口径：上限只在
 * 写侧，DB 不写 CHECK，同迁移 0043/0059/0061 的分层）。七格共用这一个常量 ⇒ 改天花板只改一处。
 */
export const ENGINE_PROMPT_FIELD_MAX_BYTES = 2000;

/**
 * 读超时默认值与旋钮名（`docs/env.md` §10.1 已登记）。
 *
 * ⚠ **只接受严格十进制正整数字面量**（`POSITIVE_INT_RE`），**不许** `Number(raw)` 了事：
 * `Number('1e3')` 是 1000、`Number(' 12 ')` 是 12、`Number('0x10')` 是 16 —— 那些写法在 YAML /
 * compose / shell 里都能混进门，于是「设了个东西，行为变了，但没人能说清它到底算出了多少」。
 *  那一族（env 解析把非严格写法静默半成功）在这里同样适用 ⇒ 不认的写法一律
 * **默认值 + 一条 warn**（不抛：配置面不许把服务弄挂），优先级 DB > 内置也不因此改变。
 */
export const DEFAULT_READ_TIMEOUT_MS = 1500;
export const READ_TIMEOUT_ENV_VAR = 'PLATFORM_PROMPTS_READ_TIMEOUT_MS';

/** env 里「正整数」的唯一可接受写法：十进制数字串（`''` 先前已当「没配」处理）。 */
const POSITIVE_INT_RE = /^[0-9]+$/;

/** 审计：`action` / `target` 与 `docs/api/portal.md` §4.19-4 登记的必须一致（改这里就要改文档）。 */
export const AUDIT_ACTION = 'admin.platform_prompts_updated';
export const AUDIT_TARGET = 'platform_prompts';

// 管理台展示与写侧渲染闸共用的固定示例工位名 **就是** `materializer.js` 的 `AGENTS_MD_EXAMPLE_FDE_NAME`。
// 本模块**不再建顶层别名**（旧写法 `export const EXAMPLE_FDE_NAME = AGENTS_MD_EXAMPLE_FDE_NAME` 在
// **本模块求值期**去读对面的绑定，而两边互相 import ⇒ TDZ，`ReferenceError: … before initialization`，
// 凡 import 这条链的测试文件全部连坐）。名字只有 materializer 一份 ⇒ 无第二份真相可漂；要用就在
// 函数体里直接引用 import 绑定（判据 `P11` 钉住「两种加载顺序都不许抛」）。

/**
 * 两块的字段表（**唯一一处**登记「列名 ↔ 上限 ↔ 是否参与渲染/物化」）。
 * `key` 是 DTO / 路由用的 camelCase 名，`column` 是 DB 列名（也进审计的 `details.field`）。
 */
export const PROMPT_FIELDS = {
  agentsMd: {
    // 261214-30（评审 MINOR③）：覆写那一格的**唯一**上限是 token 闸（16384 tokens）；字节上限退役
    // （页面上只显示 token，后端再藏一道 16 KiB 字节闸 = 「显示没超却保存 400」的坑）。
    key: 'agentsMd', column: 'agents_md_override', maxBytes: null,
    renders: true, materialize: true,
  },
  titlePrompt: {
    key: 'titlePrompt', column: 'title_prompt', maxBytes: TITLE_PROMPT_MAX_BYTES,
    renders: false, materialize: false,
  },
  coachJudgePrompt: {
    key: 'coachJudgePrompt', column: 'coach_judge_prompt', maxBytes: COACH_JUDGE_PROMPT_MAX_BYTES,
    renders: false, materialize: false,
  },
  // 工单 261215-01（issue #1177 片 A）：引擎 judge 5 段 + 摘要器 2 段（迁移 0061）。全是
  // `renders:false, materialize:false`（不进 `~/AGENTS.md` ⇒ 不预读、不入队、`materializeEnqueued` 恒 0），
  // 每格上限 `ENGINE_PROMPT_FIELD_MAX_BYTES`；`''` = 跟随 erix-agent 内置（内置文本 portal **不复制一份**）。
  engineJudgePromptSystem: {
    key: 'engineJudgePromptSystem', column: 'engine_judge_prompt_system', maxBytes: ENGINE_PROMPT_FIELD_MAX_BYTES,
    renders: false, materialize: false,
  },
  engineJudgePromptIntro: {
    key: 'engineJudgePromptIntro', column: 'engine_judge_prompt_intro', maxBytes: ENGINE_PROMPT_FIELD_MAX_BYTES,
    renders: false, materialize: false,
  },
  engineJudgePromptInstruction: {
    key: 'engineJudgePromptInstruction', column: 'engine_judge_prompt_instruction', maxBytes: ENGINE_PROMPT_FIELD_MAX_BYTES,
    renders: false, materialize: false,
  },
  engineJudgePromptDirection: {
    key: 'engineJudgePromptDirection', column: 'engine_judge_prompt_direction', maxBytes: ENGINE_PROMPT_FIELD_MAX_BYTES,
    renders: false, materialize: false,
  },
  engineJudgePromptAppendix: {
    key: 'engineJudgePromptAppendix', column: 'engine_judge_prompt_appendix', maxBytes: ENGINE_PROMPT_FIELD_MAX_BYTES,
    renders: false, materialize: false,
  },
  summarizerPromptSystem: {
    key: 'summarizerPromptSystem', column: 'summarizer_prompt_system', maxBytes: ENGINE_PROMPT_FIELD_MAX_BYTES,
    renders: false, materialize: false,
  },
  summarizerPromptGuide: {
    key: 'summarizerPromptGuide', column: 'summarizer_prompt_guide', maxBytes: ENGINE_PROMPT_FIELD_MAX_BYTES,
    renders: false, materialize: false,
  },
};

/** 只读清单（第一期不开放在线覆写的那 4 条，见契约 §1）。只给 `key`，中文说明在前端 i18n。 */
export const READONLY_PROMPT_KEYS = [
  'runnerSystemPrompt',
  'childSystemPrompt',
  'toolDescriptions',
  'engineNotices',
];

/** 校验/状态类错误：`httpStatus` + `details`（`http.js` 的映射按此透传；**不新增错误码**）。 */
export class PlatformPromptsError extends Error {
  constructor(code, message, { httpStatus = 400, details, en } = {}) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
    // issue #803 S2-D3：可选英文对（同 AdminError/HttpError/各类 *Error 口径）。`super(message)` 仍传中文原文，
    // http.js 的 pickMessage 按 locale 读 `err.en`，缺省照旧出中文——错误体形状与 message 一字不动。
    this.en = en;
  }
}

function fail(field, message, details, en) {
  // issue #803 S2-D3：本文件的 fail 第三形参已是 details，故英文对加为**第四个**可选形参；省略时行为逐字不变。
  throw new PlatformPromptsError('validation_failed', message, {
    httpStatus: 400,
    details: { field, ...details },
    en,
  });
}

function isoOrNull(value) {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function utf8Bytes(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8');
}

/**
 * 每次调用都现读 env（测试要能在运行中改；也让 `readTimeoutMs` 可单独单测）。
 * 非法形状（`1e3` / `+5` / `' 800 '` / `0` / `-5` / `1500.5` / `Infinity` / `NaN`）⇒ 默认 + warn（判据 `P2b`）。
 */
export function readTimeoutMs({ env = process.env, log = console } = {}) {
  const raw = env?.[READ_TIMEOUT_ENV_VAR];
  if (raw === undefined || raw === '') return DEFAULT_READ_TIMEOUT_MS;
  // 先查写法再取值：`Number.isSafeInteger(Number('1e3'))` 是 true，所以上面那条正则**不能省**。
  const parsed = POSITIVE_INT_RE.test(String(raw)) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    log?.warn?.(
      `[platform-prompts] ${READ_TIMEOUT_ENV_VAR}=${JSON.stringify(raw)}`
      + ` 不是严格十进制正整数 ⇒ 用默认 ${DEFAULT_READ_TIMEOUT_MS}ms`
      + '（只影响等多久算「读不到」，不改优先级 DB > 内置）',
    );
    return DEFAULT_READ_TIMEOUT_MS;
  }
  return parsed;
}

/**
 * 超时哨兵：与「驱动抛错」**分开**（`reason` 不同：`read_timeout` / `read_failed`；要不要 warn 也不同：
 * 抛错是运维故障值得 warn，超时是这条路径的常态兜底，只留 debug —— 一个慢 DB 不该把日志刷满）。
 */
const READ_TIMEOUT = Symbol('platform-prompts-read-timeout');

/**
 * 给一次查询套上截止时间。**只有 race，没有 cancel**（node-pg 没有「中断一条已发出的查询」的 API，
 * 口径同 `upload-settings.js`）。定时器**不 `unref()`**：它是「读不到也要按时给答案」的唯一保证。
 */
function withReadTimeout(queryPromise, timeoutMs) {
  let timer = null;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve(READ_TIMEOUT), timeoutMs);
  });
  return Promise.race([Promise.resolve(queryPromise), deadline])
    .finally(() => { if (timer) clearTimeout(timer); });
}

const SELECT_SQL = 'SELECT agents_md_override, title_prompt, coach_judge_prompt,'
  + ' engine_judge_prompt_system, engine_judge_prompt_intro, engine_judge_prompt_instruction,'
  + ' engine_judge_prompt_direction, engine_judge_prompt_appendix,'
  + ' summarizer_prompt_system, summarizer_prompt_guide, updated_at, updated_by'
  + ' FROM platform_prompts WHERE id = 1';

/**
 * 「启用中的 FDE」= 会被物化的那一集（与 `materializer.js#rebuildAllFdes` **同一条谓词**：
 * `active` + `awaiting_credential`，`disabled`/已销号跳过）。两处不同口径就会长出「全量重建会覆盖它、
 * 而保存提示词不会」这种要人记住的差别，而人不记。
 */
const ACTIVE_FDE_SQL = `SELECT id FROM users
   WHERE fde_name IS NOT NULL AND status IN ('active', 'awaiting_credential')
   ORDER BY id`;

/**
 * 保存 = **一条**语句做完四件事：锁旧行 → 算下一份 → 渲染闸 + upsert → 写审计。
 *
 * 为什么必须是一条（照 0036 的 `SAVE_SQL`）：`SELECT` → `UPSERT` → `auth.audit()` 三个 await 之间谁都可能
 * 插进来 —— 并发保存会把审计的 `previous_*` 记成「自己进来之前」的数；审计 `INSERT` 失败就是
 * 「设置已生效而审计一行没有」。一条语句 = 语句级原子 + 旧值是本语句快照（带 `FOR UPDATE` 行锁）。
 *
 * 渲染闸**也在这条语句里**（`gate` 那个 CTE）：token 数由 JS 算好当 `$4` 送进来，SQL 只拿它与
 * `$5`（token 上限）比较（#1153：SQL 不再做字节算术）。超限 ⇒ 喂给 `INSERT` 的 `SELECT` 出 0 行
 * ⇒ **一格没写、审计零行**（`aud` 从 `upd` 取行，`upd` 空就什么都不写），JS 侧据 `written = 0` 报 400。
 *
 * 参数：`$1` 列名 `$2` 新文本 `$3` actor `$4` 本次注入正文 token 数 `$5` token 上限
 * `$6` 审计 action `$7` 审计 target。导出来是给真库集成脚本直接跑一遍那条语句（`P6b` 的 SQL 那半边）。
 */
export const SAVE_SQL = `WITH snap AS (
   SELECT agents_md_override, title_prompt, coach_judge_prompt,
          engine_judge_prompt_system, engine_judge_prompt_intro, engine_judge_prompt_instruction,
          engine_judge_prompt_direction, engine_judge_prompt_appendix,
          summarizer_prompt_system, summarizer_prompt_guide
     FROM platform_prompts
    WHERE id = 1
      FOR UPDATE
 ), nxt AS (
   SELECT CASE WHEN $1 = 'agents_md_override' THEN $2::text
               ELSE COALESCE(s.agents_md_override, '') END AS override,
          CASE WHEN $1 = 'title_prompt' THEN $2::text
               ELSE COALESCE(s.title_prompt, '') END AS title_prompt,
          CASE WHEN $1 = 'coach_judge_prompt' THEN $2::text
               ELSE COALESCE(s.coach_judge_prompt, '') END AS coach_judge_prompt,
          CASE WHEN $1 = 'engine_judge_prompt_system' THEN $2::text
               ELSE COALESCE(s.engine_judge_prompt_system, '') END AS engine_judge_prompt_system,
          CASE WHEN $1 = 'engine_judge_prompt_intro' THEN $2::text
               ELSE COALESCE(s.engine_judge_prompt_intro, '') END AS engine_judge_prompt_intro,
          CASE WHEN $1 = 'engine_judge_prompt_instruction' THEN $2::text
               ELSE COALESCE(s.engine_judge_prompt_instruction, '') END AS engine_judge_prompt_instruction,
          CASE WHEN $1 = 'engine_judge_prompt_direction' THEN $2::text
               ELSE COALESCE(s.engine_judge_prompt_direction, '') END AS engine_judge_prompt_direction,
          CASE WHEN $1 = 'engine_judge_prompt_appendix' THEN $2::text
               ELSE COALESCE(s.engine_judge_prompt_appendix, '') END AS engine_judge_prompt_appendix,
          CASE WHEN $1 = 'summarizer_prompt_system' THEN $2::text
               ELSE COALESCE(s.summarizer_prompt_system, '') END AS summarizer_prompt_system,
          CASE WHEN $1 = 'summarizer_prompt_guide' THEN $2::text
               ELSE COALESCE(s.summarizer_prompt_guide, '') END AS summarizer_prompt_guide,
          CASE $1
               WHEN 'agents_md_override' THEN COALESCE(s.agents_md_override, '')
               WHEN 'title_prompt' THEN COALESCE(s.title_prompt, '')
               WHEN 'coach_judge_prompt' THEN COALESCE(s.coach_judge_prompt, '')
               WHEN 'engine_judge_prompt_system' THEN COALESCE(s.engine_judge_prompt_system, '')
               WHEN 'engine_judge_prompt_intro' THEN COALESCE(s.engine_judge_prompt_intro, '')
               WHEN 'engine_judge_prompt_instruction' THEN COALESCE(s.engine_judge_prompt_instruction, '')
               WHEN 'engine_judge_prompt_direction' THEN COALESCE(s.engine_judge_prompt_direction, '')
               WHEN 'engine_judge_prompt_appendix' THEN COALESCE(s.engine_judge_prompt_appendix, '')
               WHEN 'summarizer_prompt_system' THEN COALESCE(s.summarizer_prompt_system, '')
               WHEN 'summarizer_prompt_guide' THEN COALESCE(s.summarizer_prompt_guide, '')
               ELSE '' END AS prev_text
     FROM (SELECT 1 AS one) AS d LEFT JOIN snap AS s ON TRUE
   ), gate AS (
    SELECT nxt.*,
           $4::bigint AS rendered_tokens
      FROM nxt
  ), upd AS (
    INSERT INTO platform_prompts (id, agents_md_override, title_prompt, coach_judge_prompt,
          engine_judge_prompt_system, engine_judge_prompt_intro, engine_judge_prompt_instruction,
          engine_judge_prompt_direction, engine_judge_prompt_appendix,
          summarizer_prompt_system, summarizer_prompt_guide, updated_at, updated_by)
    SELECT 1, override, title_prompt, coach_judge_prompt,
          engine_judge_prompt_system, engine_judge_prompt_intro, engine_judge_prompt_instruction,
          engine_judge_prompt_direction, engine_judge_prompt_appendix,
          summarizer_prompt_system, summarizer_prompt_guide, now(), $3::uuid
      FROM gate
     WHERE gate.rendered_tokens <= $5::bigint
   ON CONFLICT (id) DO UPDATE
      SET agents_md_override = EXCLUDED.agents_md_override,
          title_prompt       = EXCLUDED.title_prompt,
          coach_judge_prompt = EXCLUDED.coach_judge_prompt,
          engine_judge_prompt_system      = EXCLUDED.engine_judge_prompt_system,
          engine_judge_prompt_intro       = EXCLUDED.engine_judge_prompt_intro,
          engine_judge_prompt_instruction = EXCLUDED.engine_judge_prompt_instruction,
          engine_judge_prompt_direction   = EXCLUDED.engine_judge_prompt_direction,
          engine_judge_prompt_appendix    = EXCLUDED.engine_judge_prompt_appendix,
          summarizer_prompt_system        = EXCLUDED.summarizer_prompt_system,
          summarizer_prompt_guide         = EXCLUDED.summarizer_prompt_guide,
          updated_at         = now(),
          updated_by         = EXCLUDED.updated_by
   RETURNING agents_md_override, title_prompt, coach_judge_prompt,
             engine_judge_prompt_system, engine_judge_prompt_intro, engine_judge_prompt_instruction,
             engine_judge_prompt_direction, engine_judge_prompt_appendix,
             summarizer_prompt_system, summarizer_prompt_guide, updated_at, updated_by
 ), aud AS (
   INSERT INTO audit_log (actor_id, action, target, details)
   SELECT $3::uuid, $6::text, $7::text, jsonb_build_object(
            'field', $1::text,
            'text_bytes', octet_length($2::text),
            'text_sha256', encode(sha256(convert_to($2::text, 'UTF8')), 'hex'),
            'previous_bytes', octet_length(gate.prev_text),
            'previous_sha256', encode(sha256(convert_to(gate.prev_text, 'UTF8')), 'hex'))
     FROM upd, gate
   RETURNING 1 AS audit_row
 )
SELECT (SELECT count(*) FROM upd)::int AS written,
       gate.rendered_tokens::int AS rendered_tokens,
       (SELECT count(*) FROM aud)::int AS audit_rows,
       gate.prev_text,
       upd.agents_md_override, upd.title_prompt, upd.coach_judge_prompt,
       upd.engine_judge_prompt_system, upd.engine_judge_prompt_intro, upd.engine_judge_prompt_instruction,
       upd.engine_judge_prompt_direction, upd.engine_judge_prompt_appendix,
       upd.summarizer_prompt_system, upd.summarizer_prompt_guide,
       upd.updated_at, upd.updated_by
  FROM gate LEFT JOIN upd ON TRUE`;

/**
 * 从「已读到的行」算生效值（纯函数，不含 IO ⇒ 单测直接钉优先级，判据 `P1`/`P2`）。
 *
 * 读侧**不做长度校验**（与 0036 的 `parseDbMaxFileBytes` 刻意不同）：三列是自由文本，
 * 「手工 `UPDATE` 进来的超长值」必须**照常工作**（契约 §2），超长那一档的后果（注入侧截断）由
 * 写侧闸与文档负责，不是读侧偷偷把值换成内置 —— 那会让管理台显示的和实际生效的对不上。
 *
 * @returns {{override:string, titlePrompt:string, source:'db'|'builtin', reason:string|null}}
 */
export function resolveFromRow(row, { readError = null, timedOut = false } = {}) {
  if (row && !readError && !timedOut) {
    // `NOT NULL DEFAULT ''` ⇒ NULL 只可能是 schema 漂了；当「跟随内置」处理，不猜也不抛。
    const text = (v) => (typeof v === 'string' ? v : '');
    return {
      override: text(row.agents_md_override),
      titlePrompt: text(row.title_prompt),
      coachJudgePrompt: text(row.coach_judge_prompt),
      engineJudgePromptSystem: text(row.engine_judge_prompt_system),
      engineJudgePromptIntro: text(row.engine_judge_prompt_intro),
      engineJudgePromptInstruction: text(row.engine_judge_prompt_instruction),
      engineJudgePromptDirection: text(row.engine_judge_prompt_direction),
      engineJudgePromptAppendix: text(row.engine_judge_prompt_appendix),
      summarizerPromptSystem: text(row.summarizer_prompt_system),
      summarizerPromptGuide: text(row.summarizer_prompt_guide),
      source: 'db',
      reason: null,
    };
  }
  // 超时排在 `no_row` 前面：到点没回时 `row` 也是 `null`，报 `no_row` 就是把「DB 卡住」说成
  // 「管理台还没配过」（运维会去配一个值，而真故障在连接上）。
  const reason = timedOut ? 'read_timeout' : readError ? 'read_failed' : 'no_row';
  return { override: '', titlePrompt: '', coachJudgePrompt: '',
    engineJudgePromptSystem: '', engineJudgePromptIntro: '', engineJudgePromptInstruction: '',
    engineJudgePromptDirection: '', engineJudgePromptAppendix: '',
    summarizerPromptSystem: '', summarizerPromptGuide: '', source: 'builtin', reason };
}

/**
 * 读 DB 一行；**永不抛、永不挂**（两层兜底缺一不可：`catch` 管抛错，超时管不返回）。
 * @returns {Promise<{row: object|null, error: string|null, timedOut: boolean}>}
 */
export async function readRow({ pool, log = console, timeoutMs = readTimeoutMs({ log }) } = {}) {
  let result;
  try {
    result = await withReadTimeout(pool.query(SELECT_SQL), timeoutMs);
  } catch (err) {
    log?.warn?.(
      '[platform-prompts] 读 platform_prompts 失败，回落内置提示词（物化与改名照常，不会 500）：'
      + `${err?.message ?? err}`,
    );
    return { row: null, error: err?.code ?? err?.message ?? 'read_failed' };
  }
  if (result === READ_TIMEOUT) {
    log?.debug?.(
      `[platform-prompts] 读 platform_prompts 超过 ${timeoutMs}ms 未返回，按读不到处理`
      + '（回落内置提示词；物化与改名照常）',
    );
    return { row: null, error: 'read_timeout', timedOut: true };
  }
  return { row: result?.rows?.[0] ?? null };
}

/** 读一次并解析（三个入口共用；每次现读、无缓存 ⇒ 管理台改完下一次就生效）。 */
export async function loadResolved({ pool, log, timeoutMs } = {}) {
  const { row, error, timedOut } = await readRow({ pool, log, timeoutMs });
  return { resolved: resolveFromRow(row, { readError: error, timedOut }), row };
}

// ---------------------------------------------------------------------------
// 属主语言（issue #1008 方案 A：只翻平台内置默认文本）
//
// 选语言的**唯一依据**是属主账号的 `users.locale`（迁移 0048；写侧归一见 `db.js#normalizeUserLocale`）。
// 两个入口分别服务两块内置文本：会话命名提示词按**会话属主 id** 取，`~/AGENTS.md` 按**工位属主**
// （按 `fde_name` 查）取。
//
// 为什么不自己再写一份归一：值域与「怎么折」已经由 `normalizeUserLocale` 定死（`en`/`en-US`/`en_GB` ⇒
// `en`；`zh*` ⇒ `zh-CN`；其余 ⇒ 非法），这里再手抄一份就是长出第二个会过期的真相源。
// 这里只补它没管的那两格：**无行**与**非法值**都归成 `null`，由调用方落回 `zh-CN`（= 今天的行为）。
//
// 超时/抛错一律 `null`（与 `resolveEffectiveTitlePrompt` 既有的「永不抛」契约一致）：语言只是文案开关，
// 它读不到时最坏的后果是「文案不是你要的那门语言」，不是「改名/物化挂了」。日志只留 debug：
// 这条读取在**每次改名、每次物化**的路径上，一个没设语言的库不该把日志刷满（口径同读超时）。
// 故这两个函数**永不抛**，也不区分「无行」与「查失败」——两者落到的都是中文，分开没有可动作的差别。
//
// 模块内部工具，**只有一个例外导出**：`ownerLocaleOfUser` 被 `coach-loop.js` 的默认 judge 直接 import
//   （issue #1177 ②：教练判官的**建议正文语言**也按会话属主的 `users.locale`）——那是「先查语言再渲染」
//   的另一个消费点，但 SQL 与归一只能有一份真相，所以导出读函数而**不是**复制一份 SQL。
//   `ownerLocaleOfFde` 仍不导出：它的调用方只有本文件的解析入口（`resolveEffectiveTitlePrompt` /
//   `resolveEffectiveAgentsMd`）与 `toPlatformPromptsDto` 的 locale 入参；
//   把“按 fde 名查”也导出去，会让 `http.js` 自己拼「先查语言再渲染」的两步，而这两步的顺序只该有一份。
// ---------------------------------------------------------------------------

const USER_LOCALE_BY_ID_SQL = 'SELECT locale FROM users WHERE id = $1';
const USER_LOCALE_BY_FDE_SQL = 'SELECT locale FROM users WHERE fde_name = $1 AND fde_name IS NOT NULL';

/** 一行查询结果 → 归一化语言；无行 / `NULL` / 脏值 ⇒ `null`（调用方落回 `zh-CN`）。 */
function localeOfRow(rows) {
  const raw = rows?.[0]?.locale;
  if (raw == null) return null;
  const normalized = normalizeUserLocale(raw);
  return normalized.ok ? normalized.value : null;
}

/** 两个入口共用的读取体：抛错与超时都折成 `null`，永不抛。 */
async function readOwnerLocale(pool, sql, arg, { log = console, timeoutMs = readTimeoutMs({ log }) } = {}) {
  let result;
  try {
    result = await withReadTimeout(pool.query(sql, [arg]), timeoutMs);
  } catch (err) {
    log?.debug?.(
      `[platform-prompts] 读属主语言（${sql === USER_LOCALE_BY_FDE_SQL ? 'fde_name' : 'user id'}=${arg}）失败`
      + ` ⇒ 内置文本落中文（${err?.code ?? err?.message ?? err}）`,
    );
    return null;
  }
  if (result === READ_TIMEOUT) {
    log?.debug?.(`[platform-prompts] 读属主语言超过 ${timeoutMs}ms 未返回 ⇒ 内置文本落中文`);
    return null;
  }
  return localeOfRow(result?.rows);
}

/**
 * 属主语言：读不到 / 无行 / 脏值 ⇒ null（调用方落回 zh-CN）。**永不抛**。
 *
 * 已导出（issue #1177 ②）：`coach-loop.js` 的默认 judge 用它拿会话属主语言 ⇒ 判官建议正文的语言。
 * “永不抛”是它被接进判定路径的前提：语言只是文案开关，读失败不该打死一次判定。
 */
export async function ownerLocaleOfUser(pool, userId, { log, timeoutMs } = {}) {
  if (userId == null || userId === '') return null;      // 没传属主 ⇒ 不查库（既有调用点零额外查询）
  return readOwnerLocale(pool, USER_LOCALE_BY_ID_SQL, userId, { log, timeoutMs });
}

/** 工位属主语言（按 `fde_name` 查）：读不到 / 无行 / 脏值 ⇒ null。永不抛。 */
async function ownerLocaleOfFde(pool, fdeName, { log, timeoutMs } = {}) {
  if (typeof fdeName !== 'string' || fdeName === '') return null;
  return readOwnerLocale(pool, USER_LOCALE_BY_FDE_SQL, fdeName, { log, timeoutMs });
}

// ---------------------------------------------------------------------------
// 平台托管 git host 地址（issue #1254）：只给注入正文附一行「去哪拉 / 推代码」。
//
// 与上面两个「先查库再渲染」的入口同一口径：**永不抛**、只记 debug（这条在每次 claim 的路径上，
//   没绑定 git host 的库不该把日志刷满，更不该多出 warn——`P2` 钉的就是「只有真故障才一条 warn」）。
//   读不到 ⇒ `null` ⇒ 正文不出现动态行（逐字节等于今天）。
// 只取 `protocol + '//' + host`：`base_url` 可能带端口外的路径尾巴，进提示词的应当是主机地址本身。
// ---------------------------------------------------------------------------

const FDE_GIT_HOST_SQL = `SELECT h.base_url
    FROM users u
    JOIN fde_git_accounts a ON a.fde_id = u.id
    JOIN git_hosts h ON h.id = a.git_host_id
   WHERE u.fde_name = $1 AND h.enabled = true
   LIMIT 1`;

/** `base_url` → `https://<host>`；非 http/https 或解析失败 ⇒ null。 */
function originOfBaseUrl(raw) {
  if (typeof raw !== 'string' || raw === '') return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  return `${url.protocol}//${url.host}`;
}

/**
 * 该工位绑定的**启用中** git host 的地址（`https://<host>`）：没绑定 / host 停用 / 读失败 / 超时 ⇒ null。
 * **永不抛**：它只是提示词里的一行地址，读不到就不写那一行（同 `readOwnerLocale` 的降级口径）。
 */
async function resolveFdeGitHostUrl({ pool, fdeName, log = console, timeoutMs = readTimeoutMs({ log }) } = {}) {
  if (typeof fdeName !== 'string' || fdeName === '') return null;
  let result;
  try {
    result = await withReadTimeout(pool.query(FDE_GIT_HOST_SQL, [fdeName]), timeoutMs);
  } catch (err) {
    log?.debug?.(`[platform-prompts] 读工位 git host（fde_name=${fdeName}）失败 ⇒ 正文不写那一行（${err?.code ?? err?.message ?? err}）`);
    return null;
  }
  if (result === READ_TIMEOUT) {
    log?.debug?.(`[platform-prompts] 读工位 git host 超过 ${timeoutMs}ms 未返回 ⇒ 正文不写那一行`);
    return null;
  }
  return originOfBaseUrl(result?.rows?.[0]?.base_url);
}

/**
 * 教练 loop 用：读**生效的**判官 system 提示词。永不抛，优先级 DB > 内置。
 *
 * - DB 里是非空文本 ⇒ 用 DB 值（`source: 'db'`）。
 * - DB 里是 `''`（管理员选「跟随内置」）⇒ 回落 `JUDGE_SYSTEM_PROMPT`，`reason: null`（正常态，不是故障）。
 * - 读超时 / 抛错 / 无行 ⇒ 回落内置并分别标 `reason: 'read_timeout' | 'read_failed' | 'no_row'`，
 *   让调用方能区分「DB 卡住」与「没配过」（同 `resolveFromRow` 的 `reason` 口径）。
 *
 * ⚠ 只影响 system 提示词；末行输出契约由 `coach-judge.js` 固定，不从这里取（改这段不会改解析）。
 * 超时旋钮 / 回落策略与 `readTitlePrompt` 同一条（`readTimeoutMs` / `withReadTimeout`）。
 */
export async function readCoachJudgePrompt({ pool, log = console, timeoutMs = readTimeoutMs({ log }) } = {}) {
  if (!pool || typeof pool.query !== 'function') {
    return { text: JUDGE_SYSTEM_PROMPT, source: 'builtin', reason: 'read_failed' };
  }
  let result;
  try {
    result = await withReadTimeout(pool.query(SELECT_SQL), timeoutMs);
  } catch (err) {
    log?.debug?.(`[platform-prompts] 读教练判官提示词失败 ⇒ 回落内置（${err?.code ?? err?.message ?? err}）`);
    return { text: JUDGE_SYSTEM_PROMPT, source: 'builtin', reason: 'read_failed' };
  }
  if (result === READ_TIMEOUT) {
    log?.debug?.(`[platform-prompts] 读教练判官提示词超过 ${timeoutMs}ms 未返回 ⇒ 回落内置`);
    return { text: JUDGE_SYSTEM_PROMPT, source: 'builtin', reason: 'read_timeout' };
  }
  const row = result?.rows?.[0];
  if (!row) {
    return { text: JUDGE_SYSTEM_PROMPT, source: 'builtin', reason: 'no_row' };
  }
  // `NOT NULL DEFAULT ''` ⇒ NULL 只可能是 schema 漂了，当「跟随内置」处理，不猜也不抛。
  const raw = row.coach_judge_prompt;
  const text = typeof raw === 'string' ? raw : '';
  if (text === '') return { text: JUDGE_SYSTEM_PROMPT, source: 'builtin', reason: null };
  return { text, source: 'db', reason: null };
}

/**
 * materializer 用：该工位这一份 `~/AGENTS.md` 的**生效文本**与它的两个输入。
 * 返回 `override` 是给 `buildFilePlan()` 传的（渲染本身由 `materializer.js` 做，
 * 它才是模板的真相源；`text` 是同一份渲染的结果，给 DTO / 单测 / 排障看）。
 */
export async function resolveEffectiveAgentsMd({
  pool, fdeName = AGENTS_MD_EXAMPLE_FDE_NAME, locale, log, timeoutMs, resolved: preResolved = null,
} = {}) {
  // 旋钮只读**一次**：`timeoutMs` 没显式传时，下面每一处默认值都会各自调 `readTimeoutMs({ log })`，
  // 而它在 `PLATFORM_PROMPTS_READ_TIMEOUT_MS` 形状非法时是要 warn 的 ⇒ 各自调 = 每次物化刷好几条
  // 一模一样的 warn（#1254 评审必修 2：一次解析 = 至多一条 warn）。
  const effectiveTimeoutMs = timeoutMs ?? readTimeoutMs({ log });
  // issue #1182 优化 5：调用方（claim）已经读过一次 platform_prompts ⇒ 传 `resolved` 进来共用，不再发第二条
  //   `FROM platform_prompts`；没传才自己读（旧签名向后兼容）。
  const resolved = preResolved
    ?? (await loadResolved({ pool, log, timeoutMs: effectiveTimeoutMs })).resolved;
  // #1008：没显式传 locale ⇒ 按工位属主的 `users.locale` 选内置文本（读不到 / 脏值 ⇒ 中文 = 今天行为）。
  // 这个 locale 必须**随返回值一起出去**：`buildFilePlan` 才是真写盘那一层，它只能从 `platformPrompts`
  // 拿到语言（否则盘上那份永远是中文模板，而 `text` 只是预览/排障用的那一份）。
  // issue #1254：平台托管 git host 的地址——绑了启用中的 host 才多这一行，没绑定 ⇒ 正文逐字节等于今天。
  //
  // 这两条读取必须**并行**（`判据 #596 F5-G2b`）：两条都是「永不抛、到点自己给答案」的读，
  // 串行会把 DB 卡住时的等待叠成 3 × timeout（行 + 语言 + git host），把「旋钮已生效但等待超了缺省」
  // 误报成旋钮没接上。并行 ⇒ 挂死路径回到两段（行 + max(语言, git host)）。显式传了 locale
  // 则照旧一条语言查询都不发（口径同 #1182 优化 6）。
  const [localeFromDb, gitHostUrl] = await Promise.all([
    locale == null
      ? ownerLocaleOfFde(pool, fdeName, { log, timeoutMs: effectiveTimeoutMs })
      : Promise.resolve(locale),
    resolveFdeGitHostUrl({ pool, fdeName, log, timeoutMs: effectiveTimeoutMs }),
  ]);
  const effectiveLocale = localeFromDb ?? 'zh-CN';
  return {
    ...resolved,
    fdeName,
    locale: effectiveLocale,
    // issue #1254：命中的平台托管 git host 地址（`https://<host>`；没绑定 / 读不到 ⇒ null）。
    gitHostUrl,
    // 工单 261214-21（用户 2026-12-14 拍板）：**注入的就是正文本身**——不加标识行。
    // 理由：管理台那个框要「所见即所注入」（用户原话：把当前 system prompt 丢进 textarea 让人编辑），
    // 而标识行是「文件时代」的产物：它说「本文件由平台生成、改动会被对账覆盖」——
    // 平台已不再物化这个文件，这句话现在是假的（追加段在 261214-31 已退役）。
    // `text` 保留（老字段，若干单测/排障还在读），但它**不再进 prompt**。
    body: resolved.override !== ''
      ? String(resolved.override)
      : renderAgentsMdBody({ locale: effectiveLocale, gitHostUrl }),
    text: renderHomeAgentsMd({
      fdeName,
      override: resolved.override,
      locale: effectiveLocale,
      gitHostUrl,
    }),
  };
}

/**
 * 改名链路用：**下一次改名**就吃到新值（每次现读、无缓存）。
 * `''` = 用内置 `TITLE_SYSTEM_PROMPT` ⇒ `text` 直接给成内置值，调用方只管把它当 system 发出去
 * （提示词**不是守卫**：落库前仍然 `sanitizeTitle`，那条口径在本单零改动）。
 *
 * #1008：内置那份**按会话属主的 `users.locale` 选语言**（`userId` 入参）——`'en'` ⇒ 英文内置，
 * `null`/脏值/读不到/**不传 `userId`** ⇒ 中文内置（逐字节等于今天）。管理员覆写非空时
 * `text` 就是库里那份原文，**语言不参与**（逐字节照搬）。
 * 多付的代价是至多一条 `SELECT locale`；不传 `userId` 时一条都不付（既有调用点形状不变）。
 */
export async function resolveEffectiveTitlePrompt({ pool, userId, log, timeoutMs } = {}) {
  const { resolved } = await loadResolved({ pool, log, timeoutMs });
  const isDefault = resolved.titlePrompt === '';
  // issue #1182 优化 6：只有「内置默认」或「覆写正文里含 `{{language}}` 占位符」时才需要属主语言——
  //   默认分支按属主语言选中/英内置文本；覆写分支只有正文真写了占位符才需要 locale 去替换它。
  //   覆写且不含占位符 ⇒ 完全不必查语言 ⇒ 一条 `SELECT locale` 都不发（`renderLanguageToken` 对不含占位符
  //   的文本逐字节不变，locale 传 null 也不影响）。内置文本本身不含占位符 ⇒ 默认分支仍需 locale 选中/英。
  //   `ownerLocaleOfUser` 永不抛；不传 `userId` 时它短路返回 null、一条都不发（向后兼容零额外语句，判据 #1008P16d）。
  const needsLocale = isDefault || resolved.titlePrompt.includes(LANGUAGE_TOKEN);
  const locale = needsLocale ? await ownerLocaleOfUser(pool, userId, { log, timeoutMs }) : null;
  return {
    source: resolved.source,
    reason: resolved.reason,
    isDefault,
    // 返回的 text 一律经 `renderLanguageToken`：不含占位符 ⇒ 逐字节不变（既有覆写/内置零影响）；
    //   内置文本本身没有 `{{language}}` ⇒ 默认分支替换是 no-op，只覆写分支真正用到。
    text: renderLanguageToken(isDefault ? titleSystemPromptFor(locale) : resolved.titlePrompt, locale),
  };
}

/**
 * 引擎提示词读侧（工单 261215-01 / issue #1177 片 B）：读 `platform_prompts` 那 7 列，渲染 `{{language}}`，
 * 收成要下发给 runner 的形状。**复用** `readRow` + `resolveFromRow`（不复制 SQL，口径与三个既有入口同源）。
 *
 * 形状（**只含非空键**）：
 *   `{ judge?: {system?,intro?,instruction?,direction?,appendix?}, summarizer?: {system?,promptGuide?} }`
 * 两组都空 ⇒ `{}`；读失败 / 没有那一行 ⇒ `{}` 并 `log.warn`（**永不抛**——调用方是 claim，抛出去会把 claim 打死）。
 *
 * `{{language}}` 逐字节不变是安全前提（见 `language-token.js`）：没写过占位符的现有覆写经过这层与今天一模一样。
 *
 * @param {{pool:object, locale?:unknown, log?:object}} opts `locale` 交给 `renderLanguageToken` 三档处理
 * @returns {Promise<object>} 下发形状；空 ⇒ `{}`
 */
export async function resolveEnginePrompts({ pool, locale, log = console, resolved: preResolved = null } = {}) {
  try {
    // issue #1182 优化 5：claim 已读过一次 platform_prompts ⇒ 传 `resolved` 进来共用，不再发第二条
    //   `FROM platform_prompts`；没传才自己读（旧签名向后兼容）。读失败时 `preResolved` 各列已是空串 ⇒
    //   下面天然收成 `{}`，不必再走 `!row` 那一支。
    let resolved;
    if (preResolved) {
      resolved = preResolved;
    } else {
      const { row, error, timedOut } = await readRow({ pool, log });
      if (!row) {
        // issue #1182 优化 3：`readRow` 自己已按 reason 留痕（read_failed 已 warn、read_timeout 已 debug、
        //   no_row 静默）⇒ 本函数不再重复 warn，降 debug（与两个既有 resolver 对 no_row 静默一致）。
        log?.debug?.(
          '[platform-prompts] 引擎提示词读不到（表不存在 / 读失败 / 超时 / 无行）⇒ ticket 不带 engine_prompts：'
          + `${error ?? (timedOut ? 'read_timeout' : 'no_row')}`,
        );
        return {};
      }
      resolved = resolveFromRow(row, {});
    }
    const put = (target, key, value) => {
      // `NOT NULL DEFAULT ''` ⇒ 未配置是空串；只收「trim 后非空」的键（issue #1182 缺陷 1(b)：
      //   防手工 `UPDATE` 塞进来的空白串——写侧闸已拦，但读侧要自洽，否则空白串下发下去照样打死 run）。
      if (typeof value === 'string' && value.trim() !== '') target[key] = renderLanguageToken(value, locale);
    };
    const judge = {};
    put(judge, 'system', resolved.engineJudgePromptSystem);
    put(judge, 'intro', resolved.engineJudgePromptIntro);
    put(judge, 'instruction', resolved.engineJudgePromptInstruction);
    put(judge, 'direction', resolved.engineJudgePromptDirection);
    put(judge, 'appendix', resolved.engineJudgePromptAppendix);
    const summarizer = {};
    put(summarizer, 'system', resolved.summarizerPromptSystem);
    put(summarizer, 'promptGuide', resolved.summarizerPromptGuide);
    const out = {};
    if (Object.keys(judge).length > 0) out.judge = judge;
    if (Object.keys(summarizer).length > 0) out.summarizer = summarizer;
    return out;
  } catch (err) {
    log?.warn?.(
      `[platform-prompts] 引擎提示词读侧抛错 ⇒ ticket 不带 engine_prompts：${String(err?.message ?? err)}`,
    );
    return {};
  }
}

/**
 * 引擎 judge / 摘要器提示词每一格的 DTO 单元（工单 261215-01 / issue #1177 片 A）。
 * 形状与 `titlePrompt` 那格逐键一致（`{text,isDefault,defaultText,maxBytes,bytes}`），差别只在
 * `defaultText: null`：这 7 格的内置文本真身在 erix-agent 依赖里，portal 不复制一份进 DTO（否则依赖
 * 一升级就漂 ⇒ 第二份真相）。`isDefault` 与 `bytes` 的口径与 `titlePrompt` 完全相同（`''` ⇒ 跟随内置、
 * 字节数是**管理员写入**的字节数）。
 */
function enginePromptCell(text) {
  return {
    text,
    isDefault: text === '',
    defaultText: null,
    maxBytes: ENGINE_PROMPT_FIELD_MAX_BYTES,
    bytes: utf8Bytes(text),
  };
}

/** 管理台 DTO（契约 §6 那个形状；键名 camelCase）。`reason` 是 additive 的排障位。 */
export function toPlatformPromptsDto({ resolved, row = null, locale = 'zh-CN' }) {
  // 下面几份文本/字节是**给人看的预览** ⇒ 用示例名 `example`（契约 §6）；与写侧 token 闸是两件事。
  const effectiveText = renderHomeAgentsMd({
    fdeName: AGENTS_MD_EXAMPLE_FDE_NAME, override: resolved.override, locale,
  });
  const templateText = renderHomeAgentsMd({ fdeName: AGENTS_MD_EXAMPLE_FDE_NAME, locale });
  // 本次注入的那段正文（= 管理台框里的内容）：有覆写就是覆写，否则内置按语言选。token 展示用它。
  const agentsMdBody = resolved.override !== ''
    ? String(resolved.override)
    : (locale === 'en' ? AGENTS_MD_TEMPLATE_BODY_EN : AGENTS_MD_TEMPLATE_BODY);
  return {
    agentsMd: {
      override: resolved.override,
      // 工单 261214-21：管理台那个框要「所见即所注入」——
      //   `body` = 本次注入的正文（有覆写就是覆写，否则内置按语言选）；
      //   `defaultBody` = 内置默认正文（「填入默认值」按钮用；与 body 相同 ⇒ 当前就是默认）。
      body: agentsMdBody,
      defaultBody: locale === 'en' ? AGENTS_MD_TEMPLATE_BODY_EN : AGENTS_MD_TEMPLATE_BODY,
      isOverridden: resolved.override !== '',
      isDefault: resolved.override === '',
      // 两者都是「按固定示例名渲染的整份文件字节数」：默认态下逐数相同，覆写/追加后差值就是净变化。
      templateBytes: utf8Bytes(templateText),
      effectiveBytes: utf8Bytes(effectiveText),
      effectiveText,
      maxBytes: null, // 261214-30：上限走 token 闸（见 PROMPT_FIELDS 注）
      // token 口径（261214-26）：当前注入正文 tokens / 最坏情况内置模板 tokens / 上限 tokens。
      // 261214-30（评审 MINOR④）：覆写为空时**按中/英模板取大**（与写侧闸同口径）——不同工位的
      // 属主语言不同，只按管理台请求语言算的那个数不是「该工位实际注入的」。
      bodyTokens: agentsMdGateRenderTokens(resolved.override),
      templateTokens: agentsMdTemplateWorstTokens(),
      renderedLimitTokens: AGENTS_MD_INJECT_MAX_TOKENS,
    },
    titlePrompt: {
      text: resolved.titlePrompt,
      isDefault: resolved.titlePrompt === '',
      defaultText: titleSystemPromptFor(locale),
      maxBytes: TITLE_PROMPT_MAX_BYTES,
      bytes: utf8Bytes(resolved.titlePrompt),
    },
    // 教练判官：默认值是代码里的 `JUDGE_SYSTEM_PROMPT`（不随界面语言变，判官输出语言另说），
    // 不涉物化 ⇒ 没有 agentsMd 那样的 token 闸字段；`materializeEnqueued` 恒 0（见 writeUpdateResult）。
    coachJudgePrompt: {
      text: resolved.coachJudgePrompt,
      isDefault: resolved.coachJudgePrompt === '',
      defaultText: JUDGE_SYSTEM_PROMPT,
      maxBytes: COACH_JUDGE_PROMPT_MAX_BYTES,
      bytes: utf8Bytes(resolved.coachJudgePrompt),
    },
    // 工单 261215-01（issue #1177 片 A）：引擎 judge 5 段 + 摘要器 2 段（迁移 0061），**分组对象**。
    //   每格形状与 titlePrompt 同（{text,isDefault,defaultText,maxBytes,bytes}），但 `defaultText: null`——
    //   引擎内置文本的真身在 erix-agent，portal **不复制一份**（避免第二份真相，见迁移 0061 注释）。
    engineJudgePrompt: {
      system: enginePromptCell(resolved.engineJudgePromptSystem),
      intro: enginePromptCell(resolved.engineJudgePromptIntro),
      instruction: enginePromptCell(resolved.engineJudgePromptInstruction),
      direction: enginePromptCell(resolved.engineJudgePromptDirection),
      appendix: enginePromptCell(resolved.engineJudgePromptAppendix),
    },
    summarizerPrompt: {
      system: enginePromptCell(resolved.summarizerPromptSystem),
      promptGuide: enginePromptCell(resolved.summarizerPromptGuide),
    },
    readonly: READONLY_PROMPT_KEYS.map((key) => ({ key })),
    // ⚙ 「从未保存过」的定义是**没有写者**（`updated_by IS NULL`），不是「表里没有那一行」：
    //   0040 会 `INSERT … ON CONFLICT DO NOTHING` 种下 `id = 1`，而那一行的 `updated_at` 吃的是
    //   `timestamptz NOT NULL DEFAULT now()` ⇒ 全新库上它**永远非 null**（那个值是「迁移跑过的
    //   那一刻」）。只看 `updated_at` 就等于让界面宣称一个管理员从没做过的「最后保存」（评审 R3）。
    //   不在迁移里动 `updated_at`（那会牵动已部署库），只在 DTO 这一侧把两个字段归成同一个口径。
    //   判据 `P14`：有行但 `updated_by` 为 NULL ⇒ 两个字段都 `null`；`updated_by` 非空 ⇒ 都出真值。
    updatedAt: isoOrNull(row?.updated_by == null ? null : row.updated_at ?? null),
    updatedBy: row?.updated_by ?? null,
    reason: resolved.reason ?? null,
  };
}

/** 去掉内部键后的响应 DTO（`GET /api/admin/prompts` 的体；也是 `PUT` 响应里 `prompts` 那一份）。 */
export function toResponseDto(dto) {
  const { __budget, ...rest } = dto;
  return rest;
}

/** `GET /api/admin/prompts`。表不存在 / 读失败也回 200（配置面坏了不该让这一页白屏）。 */
export async function getPlatformPrompts({ pool, locale = 'zh-CN', log = console } = {}) {
  const { resolved, row } = await loadResolved({ pool, log });
  return toResponseDto(toPlatformPromptsDto({ resolved, row, locale }));
}

/**
 * 请求体必须是一个 JSON **对象**（`'"just a string"'` / `42` / `[]` / `null` 都不是一份配置）。
 * 导出来给 `http.js` 用：那里拿到的是解析后的原始 body，形状闸在这里才能只有一份
 * （判据 `P7b`：`details.field` 必须是 `body` 而不是 `text`——「你发的不是一份请求体」与
 * 「请求体里 `text` 那一格不对」是两件事，得在错误里分开）。
 */
export function assertJsonObjectBody(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    fail('body', '请求体必须是对象', undefined, 'the request body must be an object');
  }
  return body;
}

/** 校验：字段名 + `text` 必须是**字符串**（`''` 合法 = 清空 / 跟随内置）+ 自身字节上限。 */
function cleanTextField(fieldKey, body) {
  const spec = PROMPT_FIELDS[fieldKey];
  if (!spec) fail('field', `未知字段：${String(fieldKey)}（只支持 ${Object.keys(PROMPT_FIELDS).join(' / ')}）`, undefined, `unknown field: ${String(fieldKey)} (only ${Object.keys(PROMPT_FIELDS).join(' / ')} are supported)`);
  assertJsonObjectBody(body);
  const value = body.text;
  if (value === undefined || value === null) {
    fail('text', 'text 是必填字段（字符串，`""` = 跟随内置）', { max_bytes: spec.maxBytes }, 'text is required (a string; `""` = follow the built-in)');
  }
  if (typeof value !== 'string') {
    fail('text', 'text 必须是字符串（不接受数字 / 对象 / null）', { max_bytes: spec.maxBytes }, 'text must be a string (numbers / objects / null are not accepted)');
  }
  // issue #1182 缺陷 1：只含空白的文本（`"   "` / `"\n"`）能过「是字符串 + 不超字节」，但下游
  //   erix-agent（orchestrator / assembly-validators）与 `collectSummarizerPromptProblems` 都按
  //   `value.trim() === ''` 拒 ⇒ 保存它会让后续每个 run 在启动期抛错。写侧当场 400，`""` 仍合法（= 跟随内置）。
  if (value !== '' && value.trim() === '') {
    fail('text', 'text 不能是只含空白的文本（`""` = 跟随内置；要去掉空白请改传 `""`）', { max_bytes: spec.maxBytes }, 'text must not be whitespace-only (pass `""` to follow the built-in)');
  }
  const bytes = utf8Bytes(value);
  if (spec.maxBytes !== null && bytes > spec.maxBytes) {
    fail('text', `text 超过上限 ${spec.maxBytes} 字节（本次 ${bytes}）`, { max_bytes: spec.maxBytes }, `text exceeds the limit of ${spec.maxBytes} bytes (this attempt: ${bytes})`);
  }
  return value;
}

/**
 * 渲染超限那一档的 `details`（**只有一处**拼这个形状：JS 预闸与 SQL 闸共用 ⇒ 两条路报出的错逐字同形）。
 * 契约 §6：`details = {field, max_bytes}`，token 超限再带 `{rendered_tokens, render_limit_tokens}`。
 */
function renderLimitDetails(spec, renderedTokens) {
  return {
    max_bytes: spec.maxBytes,
    rendered_tokens: renderedTokens,
    render_limit_tokens: AGENTS_MD_INJECT_MAX_TOKENS,
  };
}

/**
 * 落库**之前**的 token 闸（判据 `P6`）：算「这一笔写下去之后**注入正文**有多大」，超限当场 400，
 * **一条写语句都不发**（fake pool 里 `INSERT INTO platform_prompts` 计数为 0）。
 *
 * 口径（261214-26 token 化 + 261214-30 评审返修）：
 *   * 注入正文 = `override || 内置模板`（标识行不进 prompt）⇒ **只有写 `agents_md_override`
 *     这一格会改变注入正文**。写别的字段闸值恒 0（正文不变；那一格的旧值早在它自己被写时过了闸）。
 *   * 闸值是**本次要写进去的那个值本身**算出来的（`agentsMdGateWorstTokens(value)`，纯函数、不读库）
 *     ⇒ **没有 TOCTOU**：值就是要落库的值，不存在「预读的旧值 ≠ 锁行时的值」那一档
 *     （评审 MAJOR①：上一版先 `SELECT` 读对面那一列再算，而 SQL 只比较传进去的数 ⇒ 锁行前被别人改
 *     那一列时 SQL 闸形同虚设；改成只算本次写入值之后，这条缝不存在了）。
 *   * 闸值按 `{{language}}` **渲染后的最坏情况**算（issue #1182 缺陷 2：占位符替换发生在 claim 时，
 *     只看未渲染原文会低估 ⇒ 含占位符的覆写能绕过闸）；展示口径 `bodyTokens` 仍用未渲染原文的
 *     `agentsMdGateRenderTokens`，与这道闸是两件事。
 *   * SQL 里那道 `WHERE rendered_tokens <= $5` 仍在（同一条语句里写设置 + 审计 + 闸，P8 的形状不变）：
 *     它拦的是「JS 预闸之后传参被改」这种不可能的形状，留着是纵深。
 */
function gateTokensForWrite({ spec, value }) {
  if (spec.column !== 'agents_md_override') return 0;
  // issue #1182 缺陷 2：按 `{{language}}` 渲染后的最坏情况算（空 override ⇒ 模板最坏情况）。
  return agentsMdGateWorstTokens(typeof value === 'string' ? value : '');
}

/**
 * 保存之后给**全部启用中的 FDE** 入队重物化（op `upsert`）。
 * 不做「设置 + 入队」的原子性：设置本身就是真相，入队失败只是「下一次 portal 重启的全量重建才收敛」
 * ⇒ 必须 catch + warn，把条数回给前端（`materializeEnqueued = 0` 时页面要说「已保存，但物化未通知」）。
 * @returns {Promise<number>} 实际入队条数（抛错的那条不计入，不向上抛）
 */
export async function enqueueMaterializeForAllFdes({ pool, log = console } = {}) {
  let ids = [];
  try {
    const r = await pool.query(ACTIVE_FDE_SQL);
    ids = (r?.rows ?? []).map((row) => row.id).filter((id) => id != null);
  } catch (err) {
    log?.warn?.(
      `[platform-prompts] 列出启用中的 FDE 失败 ⇒ 本次不通知物化（已保存，下一次 portal 重启的全量重建才收敛）：`
      + `${err?.message ?? err}`,
    );
    return 0;
  }
  let enqueued = 0;
  for (const id of ids) {
    try {
      await enqueueMaterializeChange(pool, { fdeId: id, op: 'upsert' });
      enqueued += 1;
    } catch (err) {
      log?.warn?.(
        `[platform-prompts] 入队重物化失败 fde=${id}（已保存，该工位要等全量重建才收敛）：${err?.message ?? err}`,
      );
    }
  }
  return enqueued;
}

/**
 * `PUT /api/admin/prompts/{agents-md,title-prompt,coach-judge-prompt}` 的写侧。
 *
 * @param {object} opts `{ pool, field, text, actorId, log }`（`field` = DTO 键名）
 * @returns {Promise<{prompts:object, materializeEnqueued:number, renderedBytes:number}>}
 * @throws {PlatformPromptsError} `400 validation_failed`（形状/越界/渲染超限，**都不落库**）
 *   / `500 internal`（写了却没审计 = 有人把 `aud` 改成可跳过的形状）。
 */
export async function updatePlatformPrompts({ pool, field, text, actorId = null, log = console,
  // 响应 DTO 里「内置默认文本」按请求语言渲染（issue #1008）；默认中文 = 今天行为。
  locale = 'zh-CN',
} = {}) {
  const spec = PROMPT_FIELDS[field];
  if (!spec) fail('field', `未知字段：${String(field)}（只支持 agentsMd / titlePrompt / coachJudgePrompt）`, undefined, `unknown field: ${String(field)} (only agentsMd / titlePrompt / coachJudgePrompt are supported)`);
  const value = cleanTextField(field, { text });
  // ★ 写侧 token 闸按**最坏情况**算：注入正文 = `override || 内置模板`，模板取中 / 英 token 更大的一份
  //   （见 `agentsMdGateWorstTokens`：按 `{{language}}` 渲染后最坏情况，#1182）；标识行不进 prompt ⇒ 不进这道闸（261214-26）。
  //   DTO 的 `effectiveText`/`templateBytes` 仍是字节预览（契约 §6），与这道 token 闸是两件事。
  // 闸一（JS 预闸，**写之前**）：只有写覆写那一格会改变注入正文（纯函数、不读库 ⇒ 无 TOCTOU）。
  let gateTokens = 0;
  if (spec.column === 'agents_md_override') {
    gateTokens = gateTokensForWrite({ spec, value });
    if (gateTokens > AGENTS_MD_INJECT_MAX_TOKENS) {
      fail('text',
        `注入正文超过 token 上限 ${AGENTS_MD_INJECT_MAX_TOKENS} tokens（本次 ${gateTokens} tokens）`
        + '——注入正文 = 覆写文或内置模板（按最坏情况中 / 英取大），标识行不进 prompt、不进这道闸'
        + '（已拒，**未写库**）',
        renderLimitDetails(spec, gateTokens),
        `the injected prompt body exceeds the ${AGENTS_MD_INJECT_MAX_TOKENS} token limit (this attempt: ${gateTokens} tokens)`
        + ' — the injected body is the override or the built-in template (worst case across zh / en);'
        + ' the identity line is not injected and not counted here (rejected, **not written to the DB**)');
    }
  }
  let row;
  try {
    const written = await pool.query(SAVE_SQL, [
      spec.column, value, actorId,
      gateTokens, AGENTS_MD_INJECT_MAX_TOKENS,
      AUDIT_ACTION, AUDIT_TARGET,
    ]);
    row = written?.rows?.[0] ?? null;
  } catch (err) {
    // 假 pool 的形状闸 / 真库的约束冲突都从这里出去：不静默当「保存成功」。
    // ⚠ 发给客户端的 message 一律是**静态串**（先例：`upload-settings.js` 那两条 `internal`）。
    //   `http.js` 把 `err.message` 原样 `sendJson` 出去，而驱动原文长这样：
    //   `insert or update on table "platform_prompts" violates check constraint "…"` ⇒ 拼进去
    //   就是把表名 / 列名 / 约束名直接送到浏览器（评审 R6）。细节只进服务端日志，且日志也
    //   **不打整条 SQL 与参数值** —— 参数里就是管理员写的正文，可能含用户内容。
    log?.warn?.('platform_prompts 保存失败（响应体是静态文案，原因只在日志）：%s',
      String(err?.message ?? err).slice(0, 300));
    throw new PlatformPromptsError('internal', '保存提示词失败（数据库拒了这条语句，原因见 portal 日志）', {
      httpStatus: 500,
      en: 'failed to save the prompt (the database rejected this statement; see the portal log for the reason)',
    });
  }
  const renderedTokens = Number(row?.rendered_tokens ?? 0);
  if (Number(row?.written) !== 1) {
    // 闸二（SQL 闸）：`WHERE rendered_tokens <= $5` 没过 ⇒ 那条语句**一格没写**
    // （喂给 INSERT 的 SELECT 出 0 行），审计也是 0 行。报的错误与预闸逐字同形。
    fail('text',
      `注入正文超过 token 上限 ${AGENTS_MD_INJECT_MAX_TOKENS} tokens（本次 ${renderedTokens} tokens）`
      + '——注入正文 = 覆写文或内置模板（按最坏情况中 / 英取大），标识行不进 prompt、不进这道闸',
      renderLimitDetails(spec, renderedTokens),
      `the injected prompt body exceeds the ${AGENTS_MD_INJECT_MAX_TOKENS} token limit (this attempt: ${renderedTokens} tokens)`
      + ' — the injected body is the override or the built-in template (worst case across zh / en);'
      + ' the identity line is not injected and not counted here');
  }
  if (Number(row?.audit_rows) !== 1) {
    // 理论上到不了：`aud` 与 `upd` 在同一条语句里同生共死。留着是因为它正是这条语句存在的理由。
    throw new PlatformPromptsError('internal', `保存成功但审计写了 ${row?.audit_rows ?? 0} 行`, { httpStatus: 500, en: `the save succeeded but the audit wrote ${row?.audit_rows ?? 0} rows` });
  }
  const resolved = resolveFromRow(row, {});
  const dto = toResponseDto(toPlatformPromptsDto({  resolved, row, locale }));
  // `title-prompt` 不涉物化 ⇒ 不入队（`materializeEnqueued` 恒 0，键仍在：前端只有一套形状）。
  const materializeEnqueued = spec.materialize
    ? await enqueueMaterializeForAllFdes({ pool, log })
    : 0;
  return { prompts: dto, materializeEnqueued, renderedTokens };
}
