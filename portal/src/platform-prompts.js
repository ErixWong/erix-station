// 管理台「提示词」面板的**读侧 + 写侧**（issue #596 片 A）。
// 契约：`docs/api/portal.md` §4.19（-1 读侧 / -2 写侧 / -3 渲染 / API / 判据已落在 `portal/test/platform-prompts.test.js`）；
// API 文档：`docs/api/portal.md` §4.19。表：迁移 `0043-platform-prompts.sql`（单行表，`''` = 跟随内置）。
//
// 一句话：平台对 agent 说的三句话（`~/AGENTS.md` 的补充约定、`~/AGENTS.md` 的整段覆写、会话标题的
// system）从「改代码 + 重建镜像」变成「管理台改一行，下一次 run / 下一次改名生效」。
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
//   5. **产品上限不在 DB CHECK，在这里**（分层见 0040 头注释）。两条闸：字段自身上限 +
//      **渲染后**整份 `~/AGENTS.md` ≤ `AGENTS_MD_INJECT_MAX_BYTES`。第二条是必须的：注入侧
//      （`runner/lib/agents-md.js`）超过 16 KiB 会**静默截断**只留 marker —— 不拦就是「管理员写完
//      8 KiB 追加段什么也不会发生，直到某天发现约定被切了一半」。
//   6. **`AGENTS_MD_INJECT_MAX_BYTES` 不许手抄**：它必须与 `runner/lib/agents-md.js` 导出的
//      `AGENTS_MD_MAX_FILE_BYTES` 相等，由判据 `P9` 跨包 import 两个常量对账（跨包引用先例：
//      `runner/test/system-prompt.test.js` import `portal/src/previewpool.js`）。
//      ⚠ 这条对账**在测试里**，运行时**不 import** `runner/`：portal 镜像只 `COPY portal/ portal/`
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
  agentsMdRenderedBytes,
  agentsMdGateRenderBudget,
  AGENTS_MD_EXAMPLE_FDE_NAME,
  AGENTS_MD_TEMPLATE_BODY,
  AGENTS_MD_TEMPLATE_BODY_EN,
} from './materializer.js';
import { enqueueMaterializeChange } from './outbox.js';
import { TITLE_SYSTEM_PROMPT, titleSystemPromptFor } from './title-llm.js';
import { normalizeUserLocale } from './db.js';
import { FDE_NAME_RE } from './projects.js';

/**
 * 注入侧对**整份** `~/AGENTS.md` 的字节上限（`runner/lib/agents-md.js` 的 `AGENTS_MD_MAX_FILE_BYTES`）。
 * ⚠ 改这里必须同时改对面，且 `P9` 会红（它跨包比这两个常量，不靠注释声明）。
 */
export const AGENTS_MD_INJECT_MAX_BYTES = 16 * 1024;

/** 追加段（`agents_md_addendum`）的写侧上限：8 KiB。`''` = 清空 = 不追加那一节。 */
export const ADDENDUM_MAX_BYTES = 8192;

/** 整段覆写（`agents_md_override`）的写侧上限：16 KiB（与注入上限同数 ⇒ 覆写文自己先装得下）。 */
export const OVERRIDE_MAX_BYTES = 16 * 1024;

/** 标题提示词（`title_prompt`）的写侧上限：2000 字节（它是 system 提示，超这个数就该改代码不是改文案）。 */
export const TITLE_PROMPT_MAX_BYTES = 2000;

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
 * 三块的字段表（**唯一一处**登记「列名 ↔ 上限 ↔ 是否参与渲染/物化」）。
 * `key` 是 DTO / 路由用的 camelCase 名，`column` 是 DB 列名（也进审计的 `details.field`）。
 */
export const PROMPT_FIELDS = {
  addendum: {
    key: 'addendum', column: 'agents_md_addendum', maxBytes: ADDENDUM_MAX_BYTES,
    renders: true, materialize: true,
  },
  agentsMd: {
    key: 'agentsMd', column: 'agents_md_override', maxBytes: OVERRIDE_MAX_BYTES,
    renders: true, materialize: true,
  },
  titlePrompt: {
    key: 'titlePrompt', column: 'title_prompt', maxBytes: TITLE_PROMPT_MAX_BYTES,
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

const SELECT_SQL = 'SELECT agents_md_addendum, agents_md_override, title_prompt, updated_at, updated_by'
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
 * 渲染闸**也在这条语句里**（`gate` 那个 CTE）：闸要看的「另一列的当前值」（存追加段时看覆写列，
 * 存覆写时看追加列）只有本语句的快照能给；先在 JS 里 `SELECT` 一次再写就变成两条语句，
 * 既退回并发窗口，也让 `P8`（恰好一次 `pool.query`）不成立。超限 ⇒ 喂给 `INSERT` 的 `SELECT` 出 0 行
 * ⇒ **一格没写、审计零行**（`aud` 从 `upd` 取行，`upd` 空就什么都不写），JS 侧据 `written = 0` 报 400。
 *
 * 算术与 `materializer.js` 的真渲染等价（判据 `P6b` 逐组钉住）：常量由 JS 当**参数**送进来
 * （`$4/$5/$6` ⇒ 上限常量仍然只有 JS 一处，SQL 里不抄数字，口径同 0036 的 `$5/$6`）。
 *
 * 参数：`$1` 列名 `$2` 新文本 `$3` actor `$4` 模板字节 `$5` 追加段开销 `$6` 标识行尾部
 * `$7` 渲染上限 `$8` 审计 action `$9` 审计 target。
 *
 * ⚠ `$4/$5/$6` 送的是**最坏情况预算**（`agentsMdGateRenderBudget()`，评审 F2）：标识行按最长合法
 *   工位名算，不是按示例名。导出来是给真库集成脚本直接跑一遍那段算术（`P6b` 的 SQL 那半边）。
 */
export const SAVE_SQL = `WITH snap AS (
   SELECT agents_md_addendum, agents_md_override, title_prompt
     FROM platform_prompts
    WHERE id = 1
      FOR UPDATE
 ), nxt AS (
   SELECT CASE WHEN $1 = 'agents_md_addendum' THEN $2::text
               ELSE COALESCE(s.agents_md_addendum, '') END AS addendum,
          CASE WHEN $1 = 'agents_md_override' THEN $2::text
               ELSE COALESCE(s.agents_md_override, '') END AS override,
          CASE WHEN $1 = 'title_prompt' THEN $2::text
               ELSE COALESCE(s.title_prompt, '') END AS title_prompt,
          CASE WHEN $1 = 'agents_md_addendum' THEN COALESCE(s.agents_md_addendum, '')
               WHEN $1 = 'agents_md_override' THEN COALESCE(s.agents_md_override, '')
               ELSE COALESCE(s.title_prompt, '') END AS prev_text
     FROM (SELECT 1 AS one) AS d LEFT JOIN snap AS s ON TRUE
 ), gate AS (
   SELECT nxt.*,
          CASE WHEN $1 = 'title_prompt' THEN 0::bigint
               ELSE (CASE WHEN nxt.override <> '' THEN octet_length(nxt.override) ELSE $4::bigint END)
                    + (CASE WHEN nxt.addendum <> '' THEN $5::bigint + octet_length(nxt.addendum) ELSE 0::bigint END)
                    + $6::bigint
          END AS rendered_bytes
     FROM nxt
 ), upd AS (
   INSERT INTO platform_prompts (id, agents_md_addendum, agents_md_override, title_prompt, updated_at, updated_by)
   SELECT 1, addendum, override, title_prompt, now(), $3::uuid
     FROM gate
    WHERE rendered_bytes <= $7::bigint
   ON CONFLICT (id) DO UPDATE
      SET agents_md_addendum = EXCLUDED.agents_md_addendum,
          agents_md_override = EXCLUDED.agents_md_override,
          title_prompt       = EXCLUDED.title_prompt,
          updated_at         = now(),
          updated_by         = EXCLUDED.updated_by
   RETURNING agents_md_addendum, agents_md_override, title_prompt, updated_at, updated_by
 ), aud AS (
   INSERT INTO audit_log (actor_id, action, target, details)
   SELECT $3::uuid, $8::text, $9::text, jsonb_build_object(
            'field', $1::text,
            'text_bytes', octet_length($2::text),
            'text_sha256', encode(sha256(convert_to($2::text, 'UTF8')), 'hex'),
            'previous_bytes', octet_length(gate.prev_text),
            'previous_sha256', encode(sha256(convert_to(gate.prev_text, 'UTF8')), 'hex'))
     FROM upd, gate
   RETURNING 1 AS audit_row
 )
SELECT (SELECT count(*) FROM upd)::int AS written,
       gate.rendered_bytes::int AS rendered_bytes,
       (SELECT count(*) FROM aud)::int AS audit_rows,
       gate.prev_text,
       upd.agents_md_addendum, upd.agents_md_override, upd.title_prompt,
       upd.updated_at, upd.updated_by
  FROM gate LEFT JOIN upd ON TRUE`;

/**
 * 从「已读到的行」算生效值（纯函数，不含 IO ⇒ 单测直接钉优先级，判据 `P1`/`P2`）。
 *
 * 读侧**不做长度校验**（与 0036 的 `parseDbMaxFileBytes` 刻意不同）：三列是自由文本，
 * 「手工 `UPDATE` 进来的超长值」必须**照常工作**（契约 §2），超长那一档的后果（注入侧截断）由
 * 写侧闸与文档负责，不是读侧偷偷把值换成内置 —— 那会让管理台显示的和实际生效的对不上。
 *
 * @returns {{addendum:string, override:string, titlePrompt:string, source:'db'|'builtin', reason:string|null}}
 */
export function resolveFromRow(row, { readError = null, timedOut = false } = {}) {
  if (row && !readError && !timedOut) {
    // `NOT NULL DEFAULT ''` ⇒ NULL 只可能是 schema 漂了；当「跟随内置」处理，不猜也不抛。
    const text = (v) => (typeof v === 'string' ? v : '');
    return {
      addendum: text(row.agents_md_addendum),
      override: text(row.agents_md_override),
      titlePrompt: text(row.title_prompt),
      source: 'db',
      reason: null,
    };
  }
  // 超时排在 `no_row` 前面：到点没回时 `row` 也是 `null`，报 `no_row` 就是把「DB 卡住」说成
  // 「管理台还没配过」（运维会去配一个值，而真故障在连接上）。
  const reason = timedOut ? 'read_timeout' : readError ? 'read_failed' : 'no_row';
  return { addendum: '', override: '', titlePrompt: '', source: 'builtin', reason };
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
async function loadResolved({ pool, log, timeoutMs } = {}) {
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
// 模块内部工具，**不导出**：调用方只有本文件的三个解析入口（`resolveEffectiveTitlePrompt` /
// `resolveEffectiveAgentsMd` / `getEffectiveAgentsMd`）与 `toPlatformPromptsDto` 的 locale 入参；
// 导出去会让 `http.js` 自己拼「先查语言再渲染」的两步，而这两步的顺序只该有一份。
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

/** 属主语言：读不到 / 无行 / 脏值 ⇒ null（调用方落回 zh-CN）。永不抛。 */
async function ownerLocaleOfUser(pool, userId, { log, timeoutMs } = {}) {
  if (userId == null || userId === '') return null;      // 没传属主 ⇒ 不查库（既有调用点零额外查询）
  return readOwnerLocale(pool, USER_LOCALE_BY_ID_SQL, userId, { log, timeoutMs });
}

/** 工位属主语言（按 `fde_name` 查）：读不到 / 无行 / 脏值 ⇒ null。永不抛。 */
async function ownerLocaleOfFde(pool, fdeName, { log, timeoutMs } = {}) {
  if (typeof fdeName !== 'string' || fdeName === '') return null;
  return readOwnerLocale(pool, USER_LOCALE_BY_FDE_SQL, fdeName, { log, timeoutMs });
}

/**
 * materializer 用：该工位这一份 `~/AGENTS.md` 的**生效文本**与它的两个输入。
 * 返回 `addendum` / `override` 是给 `buildFilePlan()` 传的（渲染本身由 `materializer.js` 做，
 * 它才是模板的真相源；`text` 是同一份渲染的结果，给 DTO / 单测 / 排障看）。
 */
export async function resolveEffectiveAgentsMd({
  pool, fdeName = AGENTS_MD_EXAMPLE_FDE_NAME, locale, log, timeoutMs,
} = {}) {
  const { resolved } = await loadResolved({ pool, log, timeoutMs });
  // #1008：没显式传 locale ⇒ 按工位属主的 `users.locale` 选内置文本（读不到 / 脏值 ⇒ 中文 = 今天行为）。
  // 这个 locale 必须**随返回值一起出去**：`buildFilePlan` 才是真写盘那一层，它只能从 `platformPrompts`
  // 拿到语言（否则盘上那份永远是中文模板，而 `text` 只是预览/排障用的那一份）。
  const effectiveLocale = locale ?? (await ownerLocaleOfFde(pool, fdeName, { log, timeoutMs })) ?? 'zh-CN';
  return {
    ...resolved,
    fdeName,
    locale: effectiveLocale,
    // 工单 261214-21（用户 2026-12-14 拍板）：**注入的就是正文本身**——不加追加段、不加标识行。
    // 理由：管理台那个框要「所见即所注入」（用户原话：把当前 system prompt 丢进 textarea 让人编辑），
    // 而追加段 / 标识行都是「文件时代」的产物：标识行说「本文件由平台生成、改动会被对账覆盖」——
    // 平台已不再物化这个文件，这句话现在是假的；追加段则被 `users.locale` 必选后的
    // `replyLocaleSection()` 取代（它才是回复语言的唯一开关）。
    // `text` 保留（老字段，若干单测/排障还在读），但它**不再进 prompt**。
    body: resolved.override !== ''
      ? String(resolved.override)
      : (effectiveLocale === 'en' ? AGENTS_MD_TEMPLATE_BODY_EN : AGENTS_MD_TEMPLATE_BODY),
    text: renderHomeAgentsMd({
      fdeName,
      addendum: resolved.addendum,
      override: resolved.override,
      locale: effectiveLocale,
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
  // 只在要用内置时才去读语言：管理员覆写了就不看语言，那条 SELECT 也不发。
  const locale = isDefault ? await ownerLocaleOfUser(pool, userId, { log, timeoutMs }) : null;
  return {
    source: resolved.source,
    reason: resolved.reason,
    isDefault,
    text: isDefault ? titleSystemPromptFor(locale) : resolved.titlePrompt,
  };
}

/** 管理台 DTO（契约 §6 那个形状；键名 camelCase）。`reason` 是 additive 的排障位。 */
export function toPlatformPromptsDto({ resolved, row = null, locale = 'zh-CN' }) {
  // ★ `__budget` 是**写侧闸要用那份**（标识行按最长合法工位名），不是下面预览那一份：
  //   单测要钉的是「送进 SQL 的常量是哪一份」，拿预览那份当 `__budget` 就把这件事自证了。
  const budget = agentsMdGateRenderBudget();
  // 下面三份文本/字节是**给人看的预览** ⇒ 用示例名 `example`（契约 §6）；与写侧闸用哪份预算是两件事。
  const effectiveText = renderHomeAgentsMd({
    fdeName: AGENTS_MD_EXAMPLE_FDE_NAME, addendum: resolved.addendum, override: resolved.override, locale,
  });
  const templateText = renderHomeAgentsMd({ fdeName: AGENTS_MD_EXAMPLE_FDE_NAME, locale });
  return {
    addendum: {
      text: resolved.addendum,
      isDefault: resolved.addendum === '',
      maxBytes: ADDENDUM_MAX_BYTES,
      bytes: utf8Bytes(resolved.addendum),
    },
    agentsMd: {
      override: resolved.override,
      // 工单 261214-21：管理台那个框要「所见即所注入」——
      //   `body` = 本次注入的正文（有覆写就是覆写，否则内置按语言选）；
      //   `defaultBody` = 内置默认正文（「填入默认值」按钮用；与 body 相同 ⇒ 当前就是默认）。
      // 追加段 `addendum` 仍在 DTO 里（老调用点/单测还在读），但它**不再进 prompt**，管理台也不再给框。
      body: resolved.override !== ''
        ? String(resolved.override)
        : (locale === 'en' ? AGENTS_MD_TEMPLATE_BODY_EN : AGENTS_MD_TEMPLATE_BODY),
      defaultBody: locale === 'en' ? AGENTS_MD_TEMPLATE_BODY_EN : AGENTS_MD_TEMPLATE_BODY,
      isOverridden: resolved.override !== '',
      isDefault: resolved.override === '',
      // 两者都是「按固定示例名渲染的整份文件字节数」：默认态下逐数相同，覆写/追加后差值就是净变化。
      templateBytes: utf8Bytes(templateText),
      effectiveBytes: utf8Bytes(effectiveText),
      effectiveText,
      maxBytes: OVERRIDE_MAX_BYTES,
      renderedLimitBytes: AGENTS_MD_INJECT_MAX_BYTES,
    },
    titlePrompt: {
      text: resolved.titlePrompt,
      isDefault: resolved.titlePrompt === '',
      defaultText: titleSystemPromptFor(locale),
      maxBytes: TITLE_PROMPT_MAX_BYTES,
      bytes: utf8Bytes(resolved.titlePrompt),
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
    __budget: budget, // 不参与响应（`buildDtoForResponse` 会剔掉）；就是写侧闸要送进 SQL 的那份算术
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
  if (!spec) fail('field', `未知字段：${String(fieldKey)}（只支持 addendum / agentsMd / titlePrompt）`, undefined, `unknown field: ${String(fieldKey)} (only addendum / agentsMd / titlePrompt are supported)`);
  assertJsonObjectBody(body);
  const value = body.text;
  if (value === undefined || value === null) {
    fail('text', 'text 是必填字段（字符串，`""` = 跟随内置）', { max_bytes: spec.maxBytes }, 'text is required (a string; `""` = follow the built-in)');
  }
  if (typeof value !== 'string') {
    fail('text', 'text 必须是字符串（不接受数字 / 对象 / null）', { max_bytes: spec.maxBytes }, 'text must be a string (numbers / objects / null are not accepted)');
  }
  const bytes = utf8Bytes(value);
  if (bytes > spec.maxBytes) {
    fail('text', `text 超过上限 ${spec.maxBytes} 字节（本次 ${bytes}）`, { max_bytes: spec.maxBytes }, `text exceeds the limit of ${spec.maxBytes} bytes (this attempt: ${bytes})`);
  }
  return value;
}

/**
 * 渲染超限那一档的 `details`（**只有一处**拼这个形状：JS 预闸与 SQL 闸共用 ⇒ 两条路报出的错逐字同形）。
 * 契约 §6：`details = {field, max_bytes}`，渲染超限再带 `{rendered_bytes, render_limit_bytes}`。
 */
function renderLimitDetails(spec, renderedBytes) {
  return {
    max_bytes: spec.maxBytes,
    rendered_bytes: renderedBytes,
    render_limit_bytes: AGENTS_MD_INJECT_MAX_BYTES,
  };
}

/**
 * 落库**之前**的渲染硬闸（判据 `P6`）：先算「这一笔写下去之后整份 `~/AGENTS.md` 到底多大」，
 * 超限就当场 400，**一条写语句都不发**（fake pool 里 `INSERT INTO platform_prompts` 计数为 0）。
 *
 * 为什么 JS 里再来一次（SQL 里那道 `WHERE rendered_bytes <= $7` 已经拦得住）：
 *   * 语义上「拒了就是没写」——只靠 SQL 闸时客户端已经发了一条写语句（虽然 0 行），
 *     「超限不落库」这件事就变成要看事务脸色；JS 预闸把它变成**根本没动过库**。
 *   * 报错要能给出 `rendered_bytes` 这个**确定值**：预闸拿的是「本次新值 + 对面那一列的当前值」，
 *     与 `materializer` 真渲染逐字节同口径（判据 `P6b`）。
 *   * SQL 那道**仍然是真相**：预闸的读与写是两条语句，中间别人可以改对面那一列（TOCTOU），
 *     那时仍是 SQL 闸把住（返回 `written = 0` ⇒ 同一个 400）。⇒ 两道闸不是冗余，一道图「没动过库」，
 *     一道图「并发下也不越线」。
 * 读不到（表不存在 / 无行 / 超时）⇒ 两列都当 `''`，不拦也不抛 ⇒ 交给 SQL 闸与后面的保存流程。
 */
async function renderedBytesIfSaved({ pool, spec, value, budget, log }) {
  const { row } = await readRow({ pool, log });
  const text = (v) => (typeof v === 'string' ? v : '');
  const addendum = spec.column === 'agents_md_addendum' ? value : text(row?.agents_md_addendum);
  const override = spec.column === 'agents_md_override' ? value : text(row?.agents_md_override);
  return agentsMdRenderedBytes(budget, { addendum, override });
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
 * `PUT /api/admin/prompts/{addendum,agents-md,title-prompt}` 的写侧。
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
  if (!spec) fail('field', `未知字段：${String(field)}（只支持 addendum / agentsMd / titlePrompt）`, undefined, `unknown field: ${String(field)} (only addendum / agentsMd / titlePrompt are supported)`);
  const value = cleanTextField(field, { text });
  // ★ 写侧闸按**最坏情况**算（评审 F2）：标识行取最长合法工位名（长度从 `FDE_NAME_RE` 导出），
  //   不是 DTO 预览那个 `example`——否则 8192 这个字段上限会放过「示例名装得下、真工位名装不下」
  //   那一档输入，而超那一档的后果是注入侧静默截断（写侧闸存在的全部理由）。
  //   DTO 的 `effectiveText`/`templateBytes` 仍然按 `example` 渲染（那是预览，契约 §6）。
  const budget = agentsMdGateRenderBudget();
  // 闸一（JS 预闸，**写之前**）：只有参与渲染的两格需要（`title_prompt` 不进 `AGENTS.md` ⇒ 不多一次读）。
  if (spec.renders) {
    const preRendered = await renderedBytesIfSaved({ pool, spec, value, budget, log });
    if (preRendered > AGENTS_MD_INJECT_MAX_BYTES) {
      fail('text',
        `渲染后的整份 ~/AGENTS.md 超过注入上限 ${AGENTS_MD_INJECT_MAX_BYTES} 字节`
        + `（本次 ${preRendered}）`
        + '——追加段/覆写文会与内置模板争这 16 KiB，超限会被注入侧静默截断'
        + '（已拒，**未写库**）',
        renderLimitDetails(spec, preRendered),
        `the rendered ~/AGENTS.md exceeds the injection limit of ${AGENTS_MD_INJECT_MAX_BYTES} bytes (this attempt: ${preRendered})`
        + ' — the addendum/override text competes with the built-in template for this 16 KiB;'
        + ' over the limit it would be silently truncated by the injector (rejected, **not written to the DB**)');
    }
  }
  let row;
  try {
    const written = await pool.query(SAVE_SQL, [
      spec.column, value, actorId,
      budget.templateBytes, budget.addendumOverheadBytes, budget.identityTailBytes,
      AGENTS_MD_INJECT_MAX_BYTES,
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
  const renderedBytes = Number(row?.rendered_bytes ?? 0);
  if (Number(row?.written) !== 1) {
    // 闸二（SQL 闸）：预闸之后、写入之前对面那一列被人改了（TOCTOU）⇒ 那条语句**一格没写**
    // （喂给 INSERT 的 SELECT 出 0 行），审计也是 0 行。报的错误与预闸逐字同形。
    fail('text',
      `渲染后的整份 ~/AGENTS.md 超过注入上限 ${AGENTS_MD_INJECT_MAX_BYTES} 字节（本次 ${renderedBytes}）`
      + '——追加段/覆写文会与内置模板争这 16 KiB，超限会被注入侧静默截断',
      renderLimitDetails(spec, renderedBytes),
      `the rendered ~/AGENTS.md exceeds the injection limit of ${AGENTS_MD_INJECT_MAX_BYTES} bytes (this attempt: ${renderedBytes})`
      + ' — the addendum/override text competes with the built-in template for this 16 KiB;'
      + ' over the limit it would be silently truncated by the injector');
  }
  if (Number(row?.audit_rows) !== 1) {
    // 理论上到不了：`aud` 与 `upd` 在同一条语句里同生共死。留着是因为它正是这条语句存在的理由。
    throw new PlatformPromptsError('internal', `保存成功但审计写了 ${row?.audit_rows ?? 0} 行`, { httpStatus: 500, en: `the save succeeded but the audit wrote ${row?.audit_rows ?? 0} rows` });
  }
  const resolved = resolveFromRow({
    agents_md_addendum: row.agents_md_addendum,
    agents_md_override: row.agents_md_override,
    title_prompt: row.title_prompt,
  }, {});
  const dto = toResponseDto(toPlatformPromptsDto({  resolved, row, locale }));
  // `title-prompt` 不涉物化 ⇒ 不入队（`materializeEnqueued` 恒 0，键仍在：前端只有一套形状）。
  const materializeEnqueued = spec.materialize
    ? await enqueueMaterializeForAllFdes({ pool, log })
    : 0;
  return { prompts: dto, materializeEnqueued, renderedBytes };
}

// ── 按工位取「实际生效的那一份」（issue #801，契约 portal.md §4.19-5）──────────────────
//
// 上面那套 DTO 回答的是「库里存着什么」；本节回答「**模型现在被说了什么**」。两条不同的账：
//   · `disk`   = 盘上那份 `<用户空间根>/<fde_name>/home/AGENTS.md` —— **实际被注入进 run 的就是它**
//     （`runner/lib/agents-md.js` 在 run 启动时直读该文件）。这份文件由本服务（materializer）自己
//     写到用户空间，portal 已只读挂载整棵用户空间根（compose 的 `:ro` bind mount）⇒ 不需要
//     `docker exec`、不需要容器配合。
//   · `expected` = 按 DB 那两个输入 + 内置模板，**用真工位名**渲染出来该有那份（`resolveEffectiveAgentsMd`
//     现成的，不是 `example` 那份预览）。
//
// **两份都必须给**，只给一份就换个方向撒谎：
//   只给 `disk` ⇒ 保存了但物化通知没成功时（要等 portal 重启的全量重建才收敛，见 §4.19-4），
//                用户以为改动没生效；
//   只给 `expected` ⇒ 用户以为已经生效了，而下一次 run 吃的还是旧那份。
//
// `matches` 三态不许塌成两态：比不了（盘上没有 / 不是普通文件 / 读失败 / 被截断）⇒ **null**，
// 拿 `false` 冒充「不一致」会把「新工位还没物化」说成「物化坏了」，拿 `true` 冒充「一致」更糟。
//
// 零写、零审计：整条路径只有两条 SELECT（取用户 + 取 `platform_prompts`）。页每次挂载都发这一条，
// 审计不承重（`GET /api/admin/prompts` 本来也不审计）。

/** 读盘上那份的上限（字节）。超过只给前这么多字节，并且**不再承诺** `sha256`/`matches`。 */
export const EFFECTIVE_DISK_READ_MAX_BYTES = 64 * 1024;

/** `disk.state` 的取值集（白名单，四值封闭；页面按值出文案，不猜）。 */
export const EFFECTIVE_DISK_STATES = Object.freeze(['ok', 'missing', 'not_a_file', 'read_failed']);

/** 取用户（**不限 status**：停用/保留期工位的盘上那份仍是可读对象，口径同 #727 的 `resolveTargetFde`）。 */
const EFFECTIVE_FDE_SQL = 'SELECT id, fde_name, status FROM users WHERE fde_name = $1';

/** 盘上那份的路径（唯一一处拼法）。`fde_name` 必须过 `FDE_NAME_RE` ⇒ 天然是单段，`..` 进不来。 */
export function homeAgentsMdPathOf({ userSpaceRoot, fdeName } = {}) {
  if (!userSpaceRoot) {
    throw new PlatformPromptsError('internal', '未配置用户空间根（ERIX_USERSPACE_ROOT）', { httpStatus: 500, en: 'the userspace root is not configured (ERIX_USERSPACE_ROOT)' });
  }
  if (typeof fdeName !== 'string' || !FDE_NAME_RE.test(fdeName)) {
    fail('fde', `工位标识非法：${String(fdeName)}`, undefined, `invalid fde identifier: ${String(fdeName)}`);
  }
  const root = path.resolve(userSpaceRoot, fdeName, 'home');
  const target = path.join(root, 'AGENTS.md');
  // 双保险：`FDE_NAME_RE` 已保证单段，这里再钉一次 containment（口径同 `dirs.js#resolveJailedUnderProjects`）。
  const rel = path.relative(path.resolve(userSpaceRoot), root);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    fail('fde', '工位标识指向了用户空间之外', undefined, 'the fde identifier points outside the user space');
  }
  return { root, target };
}

/**
 * 读盘上那份。**永不抛**（读不到是 `state`，不是异常）：这一条路径的用途是「给管理员看真相」，
 * 而真相包括「这份文件今天读不到」。
 * @returns {Promise<{state:string,bytes:number|null,mtime:string|null,text:string|null,sha256:string|null,truncated:boolean}>}
 */
export async function readDiskHomeAgentsMd({ userSpaceRoot, fdeName, log = console } = {}) {
  const none = { state: 'missing', bytes: null, mtime: null, text: null, sha256: null, truncated: false };
  let root; let target;
  try {
    ({ root, target } = homeAgentsMdPathOf({ userSpaceRoot, fdeName }));
  } catch (err) {
    if (err instanceof PlatformPromptsError) throw err; // 形状/配置问题照旧上报（400/500），不当「盘上没有」
    throw err;
  }
  const stamp = (st) => (st?.mtime instanceof Date ? st.mtime.toISOString() : null);
  // 父目录 realpath containment（#801 返修 H1）：`home` 这一跳**本身**可以是 symlink——宿主机上
  // `<userSpaceRoot>/<fde>` 与 `<userSpaceRoot>/<fde>/home` 这两级归工位用户可写（容器内才是 `:ro`），
  // 工位把 `home` 换成指向别处的 symlink 时，上面那道**词法** containment（`homeAgentsMdPathOf`）
  // 照样放行，而 `lstat` 只看末端、`open` 会跟随中间的 `home` ⇒ portal 会把用户空间之外的文件
  // 当成「盘上真那份」。所以这里对根与 root 各取 realpath，再按**同一套三条**判越界。
  // **为什么只对最深一跳判**：逐级 dirfd（`openat` 一路开到底）要重做整条读路径的打开方式，
  // 代价是给一个 64 KiB 只读展示文件上整套目录遍历；末端那一跳已由 `lstat` + `O_NOFOLLOW` 钉死，
  // 剩下的只是「父目录这一跳在 realpath 与 open 之间被换掉」的 check-then-open 竞态——已知残余，
  // 理由与代价见 docs/api/portal.md §4.19-5。
  try {
    const realBase = await fs.promises.realpath(path.resolve(userSpaceRoot));
    const realRoot = await fs.promises.realpath(root);
    const relReal = path.relative(realBase, realRoot);
    // 越界判据照 `homeAgentsMdPathOf` 那三条：`''` / `..` 开头 / 绝对路径。
    if (relReal === '' || relReal.startsWith('..') || path.isAbsolute(relReal)) {
      return { ...none, state: 'not_a_file', bytes: null, mtime: null };
    }
  } catch (err) {
    // ENOENT 是**放过**而不是失败：某一跳目录还没物化（新工位还没写过 AGENTS.md、或用户空间被
    // 手工清过）是正常态，交给下面 `lstat` 的 ENOENT 走 `missing`；在这里判 `read_failed` 会把
    // 「还没物化」说成「读坏了」。也不许顺手建目录（整条路径零副作用）。其余错误照 `lstat` 的口径。
    if (err?.code !== 'ENOENT') {
      log?.warn?.(`[platform-prompts] 读 ~/AGENTS.md 父目录失败 fde=${fdeName}：${err?.code ?? err?.message ?? err}`);
      return { ...none, state: 'read_failed', bytes: null, mtime: null };
    }
  }
  let st;
  try {
    st = await fs.promises.lstat(target);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      // 文件或某一跳目录不存在 ⇒ 「还没物化」那一档（新工位、或用户空间被手工清过）。
      return none;
    }
    log?.warn?.(`[platform-prompts] 读 ~/AGENTS.md 元数据失败 fde=${fdeName}：${err?.code ?? err?.message ?? err}`);
    return { ...none, state: 'read_failed' };
  }
  // symlink 与目录一律 `not_a_file`：materializer 写的是普通文件，别的形状都不该被当成「生效全文」。
  if (st.isSymbolicLink() || !st.isFile()) {
    return { ...none, state: 'not_a_file', bytes: st.size ?? null, mtime: stamp(st) };
  }
  let handle;
  try {
    // `O_NOFOLLOW`：关掉**末端** AGENTS.md 的 check-then-open 竞态——`lstat` 说它是普通文件与
    // `open` 之间被换成 symlink 时，这里报 `ELOOP` 而不是跟随出去（父目录那一跳的同类竞态是
    // 已知残余，见上面 realpath 那段与 docs/api/portal.md §4.19-5）。
    handle = await fs.promises.open(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    // 多读 1 字节当「是否超限」的判据（不靠 `size` 猜：读到的才是事实）。
    const cap = EFFECTIVE_DISK_READ_MAX_BYTES;
    const buf = Buffer.alloc(Math.min(st.size, cap) + 1);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    const read = buf.subarray(0, bytesRead);
    const truncated = bytesRead > cap;
    const body = truncated ? read.subarray(0, cap) : read;
    return {
      state: 'ok',
      bytes: st.size ?? bytesRead,
      mtime: stamp(st),
      text: body.toString('utf8'),
      sha256: truncated ? null : createHash('sha256').update(body).digest('hex'),
      truncated,
    };
  } catch (err) {
    if (err?.code === 'ELOOP') {
      // 末端在 `lstat` 与 `open` 之间被换成 symlink ⇒ `O_NOFOLLOW` 报 `ELOOP`：形状问题，与 `lstat`
      // 那一档同口径记 `not_a_file`。今天走不到（`lstat` 已挡），写成**代码事实**而不是「大概不会发生」。
      return { ...none, state: 'not_a_file', bytes: st.size ?? null, mtime: stamp(st) };
    }
    log?.warn?.(`[platform-prompts] 读 ~/AGENTS.md 正文失败 fde=${fdeName}：${err?.code ?? err?.message ?? err}`);
    return { ...none, state: 'read_failed', bytes: st.size ?? null, mtime: stamp(st) };
  } finally {
    await handle?.close?.().catch(() => {});
  }
}

/** `GET /api/admin/prompts/effective-agents-md?fde=<fde_name>` 的 DTO（键集合由单测逐键钉住）。 */
export function toEffectiveAgentsMdDto({ fdeName, disk, expected, renderLimitBytes = AGENTS_MD_INJECT_MAX_BYTES } = {}) {
  const text = typeof expected?.text === 'string' ? expected.text : '';
  const expectedSha = createHash('sha256').update(text).digest('hex');
  const comparable = disk?.state === 'ok' && disk?.truncated === false && typeof disk?.sha256 === 'string';
  return {
    fdeName,
    disk: {
      state: EFFECTIVE_DISK_STATES.includes(disk?.state) ? disk.state : 'read_failed',
      bytes: Number.isSafeInteger(disk?.bytes) ? disk.bytes : null,
      mtime: typeof disk?.mtime === 'string' ? disk.mtime : null,
      text: typeof disk?.text === 'string' ? disk.text : null,
      sha256: typeof disk?.sha256 === 'string' ? disk.sha256 : null,
      truncated: disk?.truncated === true,
    },
    expected: {
      bytes: utf8Bytes(text),
      sha256: expectedSha,
      text,
    },
    // `null` = 比对不了（原因在 `disk.state`/`disk.truncated` 里，页面自己出那句话）。
    matches: comparable ? disk.sha256 === expectedSha : null,
    source: expected?.source === 'db' ? 'db' : 'builtin',
    reason: expected?.reason ?? null,
    db: {
      addendumBytes: utf8Bytes(expected?.addendum ?? ''),
      overrideBytes: utf8Bytes(expected?.override ?? ''),
    },
    renderLimitBytes,
  };
}

/**
 * 入口：`GET /api/admin/prompts/effective-agents-md?fde=<fde_name>`。
 * @throws {PlatformPromptsError} `400 validation_failed`（`fde` 缺失/非法，`details.field='fde'`）
 *   / `404 not_found`（工位不存在，`details.field='fde_name'`）/ `500 internal`（没配用户空间根）
 */
export async function getEffectiveAgentsMd({ pool, userSpaceRoot, fdeName, log = console } = {}) {
  if (typeof fdeName !== 'string' || fdeName === '') {
    fail('fde', 'fde 是必填查询参数（工位标识）', undefined, 'fde is a required query parameter (the fde identifier)');
  }
  if (!FDE_NAME_RE.test(fdeName)) {
    fail('fde', `工位标识非法：${fdeName}`, undefined, `invalid fde identifier: ${fdeName}`);
  }
  let row;
  try {
    const r = await pool.query(EFFECTIVE_FDE_SQL, [fdeName]);
    row = r?.rows?.[0] ?? null;
  } catch (err) {
    log?.warn?.(`[platform-prompts] 查工位失败 fde=${fdeName}：${err?.message ?? err}`);
    throw new PlatformPromptsError('internal', '读取工位失败（原因见 portal 日志）', { httpStatus: 500, en: 'failed to read the fde (see the portal log for the reason)' });
  }
  if (!row || !row.fde_name) {
    throw new PlatformPromptsError('not_found', `工位「${fdeName}」不存在`, {
      httpStatus: 404, details: { field: 'fde_name' },
      en: `the fde "${fdeName}" does not exist`,
    });
  }
  const name = String(row.fde_name);
  // DB 读失败/超时 ⇒ `source='builtin'` + `reason`，**不 500**（口径同 §4.19-1）。
  const expected = await resolveEffectiveAgentsMd({ pool, fdeName: name, log });
  const disk = await readDiskHomeAgentsMd({ userSpaceRoot, fdeName: name, log });
  return toEffectiveAgentsMdDto({ fdeName: name, disk, expected });
}
