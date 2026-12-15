// 管理台「提示词」页（issue #596 片 B）的纯逻辑：DTO 归一化 + 请求体构造 + 400 字段映射
// + 「保存后物化到底通知了没有」的判据 + 只读清单。
//
// 契约：`docs/api/portal.md` §4.19（端点与 DTO）、§4.19-1（哪些可改 / DTO 字段）、
// §4.19-5（前端要求）。早期带日期设计稿已消化进那些节并删除。
// ⚠ **DTO 的真相在后端实现里**（`portal/src/platform-prompts.js` 的 `toPlatformPromptsDto`），
//   键集由后端判据 `portal/test/platform-prompts.test.js` 的 `P8c` 逐键钉住。本文照那份写，
//   **不照设计文档猜**（设计文档 §6 的例子少了 `reason` 这个 additive 键，且 `templateBytes`
//   的数值本来就不是契约值）。
//
// 为什么这些函数在 lib 里而不是组件里（ / `lib/uploadSettings.ts` 同族）：
//   「服务端多塞一个没点名的键怎么办」「`materializeEnqueued=0` 到底是『没工位』还是『没通知』」
//   「`readonly[]` 给了前端没说明文案的第 5 个 key 要不要显示」都是**纯计算**，
//   放在组件里只能断言恒真的废话。
//
// 三条硬口径：
//   1. **归一化是显式白名单且永不抛**：`GET` 在「表不存在 / 读失败 / 读超时」时也回 `200`
//      （§4.19-1），所以任何形状都不许让这一页白屏。逐键取值，漏一个键只会让那一格显示「未知」。
//   2. **服务端才是闸**（§4.19-2）：文本框里是什么就发什么，**越界照发**，由
//      `400 validation_failed` + `details` 回来标红；前端只在「连长度都算不出」
//      （进来的根本不是字符串）时不发请求 —— 发一个 `{text: null}` 只是把「用户还没填」
//      伪装成「用户填了个非法值」。
//   3. **「跟随内置」只有一条判据**：`text === ''`（§4.19 开头）。前端**从文本自己派生**，
//      不去读服务端的 `isDefault`：读侧的判据本来就是它，读两份真相迟早分叉。
import type { ApiError } from '../api';

/** `GET /api/admin/prompts`（也是四个 `PUT` 响应里 DTO 那一份的路径前缀）。 */
export const PLATFORM_PROMPTS_PATH = '/api/admin/prompts';

/** 老三块（#596 / #1162）的字段名（DTO 键名 = 写侧字段名，与后端 `PROMPT_FIELDS` 同名单）。 */
export const LEGACY_PROMPT_FIELD_KEYS = ['agentsMd', 'titlePrompt', 'coachJudgePrompt'] as const;

/**
 * issue #1177 片 D：引擎判官 5 格 + 摘要器 2 格。字段名 = 后端 `PROMPT_FIELDS` 的名单；
 * 但它们在 GET DTO 里**住在两个分组对象里**（`engineJudgePrompt` / `summarizerPrompt`，见
 * `ENGINE_PROMPT_DTO_SLOTS`），写侧却是 7 个各自独立的端点 —— 「读一张、写一格」是刻意的形状。
 */
export const ENGINE_PROMPT_FIELD_KEYS = [
  'engineJudgePromptSystem',
  'engineJudgePromptIntro',
  'engineJudgePromptInstruction',
  'engineJudgePromptDirection',
  'engineJudgePromptAppendix',
  'summarizerPromptSystem',
  'summarizerPromptGuide',
] as const;
export type EnginePromptFieldKey = (typeof ENGINE_PROMPT_FIELD_KEYS)[number];

/** 全部可编辑字段（10 格）：老三块 + 引擎七格。 */
export const PROMPT_FIELD_KEYS = [...LEGACY_PROMPT_FIELD_KEYS, ...ENGINE_PROMPT_FIELD_KEYS] as const;
export type PromptFieldKey = (typeof PROMPT_FIELD_KEYS)[number];

/**
 * 路由 slug（唯一一处字段名 → URL 的映射；后端 `http.js` 用的是同一组 slug）。
 * ⚠ slug **不是**字段名的机械 camel→kebab（`engineJudgePromptSystem` ⇒ `engine-judge-system`、
 * `summarizerPromptGuide` ⇒ `summarizer-prompt-guide`），所以逐条照抄后端，不做换算。
 */
const PROMPT_SLUGS: Record<PromptFieldKey, string> = {
  agentsMd: 'agents-md',
  titlePrompt: 'title-prompt',
  coachJudgePrompt: 'coach-judge-prompt',
  engineJudgePromptSystem: 'engine-judge-system',
  engineJudgePromptIntro: 'engine-judge-intro',
  engineJudgePromptInstruction: 'engine-judge-instruction',
  engineJudgePromptDirection: 'engine-judge-direction',
  engineJudgePromptAppendix: 'engine-judge-appendix',
  summarizerPromptSystem: 'summarizer-system',
  summarizerPromptGuide: 'summarizer-prompt-guide',
};

/** 只有这一处知道「引擎那 7 格在 GET DTO 里住在哪个分组的哪个槽」。 */
const ENGINE_PROMPT_DTO_SLOTS: Record<EnginePromptFieldKey, { group: 'engineJudgePrompt' | 'summarizerPrompt'; slot: 'system' | 'intro' | 'instruction' | 'direction' | 'appendix' | 'promptGuide' }> = {
  engineJudgePromptSystem: { group: 'engineJudgePrompt', slot: 'system' },
  engineJudgePromptIntro: { group: 'engineJudgePrompt', slot: 'intro' },
  engineJudgePromptInstruction: { group: 'engineJudgePrompt', slot: 'instruction' },
  engineJudgePromptDirection: { group: 'engineJudgePrompt', slot: 'direction' },
  engineJudgePromptAppendix: { group: 'engineJudgePrompt', slot: 'appendix' },
  summarizerPromptSystem: { group: 'summarizerPrompt', slot: 'system' },
  summarizerPromptGuide: { group: 'summarizerPrompt', slot: 'promptGuide' },
};

/**
 * `agentsMd` 参与物化，`titlePrompt` 不涉（§4.19-4）。
 * ⚠ #1177 那 7 格**不许**加进来：它们不写文件、不重物化，响应里那个 `materializeEnqueued` 恒 `0`，
 * 对它们说「物化未通知」就是撒谎（与 `titlePrompt` 同一个道理）。
 */
const MATERIALIZING_FIELDS: readonly PromptFieldKey[] = ['agentsMd'];

/** 只读清单（第一期不开放在线覆写的那 4 条，§1/§6）。后端只给 `key`，说明文案在前端 i18n。 */
export const READONLY_PROMPT_KEYS = [
  'runnerSystemPrompt',
  'childSystemPrompt',
  'toolDescriptions',
  'engineNotices',
] as const;
export type ReadonlyPromptKey = (typeof READONLY_PROMPT_KEYS)[number];

/**
 * `GET` DTO 的 `reason`：`null` = DB 生效；其余三种是「现在用的是内置提示词」的**可区分**原因。
 * `'unknown'` **不是后端发的值**：它出现在「服务端给了一个前端不认识的 reason」时 ——
 * 后端将来加第四种 reason 时，页面必须说「有个原因我不认识」，而不是整行不显示，
 * 也不许把它当成 `no_row`（那会说成「管理台还没配过」，而真故障可能在连接上）。
 */
export const PROMPT_FALLBACK_REASONS = ['no_row', 'read_failed', 'read_timeout'] as const;
export type PromptKnownReason = (typeof PROMPT_FALLBACK_REASONS)[number];
export type PromptFallbackReason = PromptKnownReason | 'unknown';

/** 一块可编辑文本的当前状态（两格同形）。 */
export interface PromptBlock {
  /** DB 里的当前值（`''` = 跟随内置）。服务端没给这一格 ⇒ `''`（并显示成「跟随内置」）。 */
  text: string;
  /** `= (text === '')`，前端派生（口径见文件头第 3 条）。 */
  isDefault: boolean;
  /** 写侧上限（8192 / 2000）。`null` = 服务端没给 ⇒ 不许显示一个编出来的数。 */
  maxBytes: number | null;
  /** 当前值的 UTF-8 字节数（服务端给的数；`null` = 没给，此时前端自己按 UTF-8 算）。 */
  bytes: number | null;
}

/** 整段覆写那一块（`agentsMd`）：除文本外还要能显示「整份文件多大、上限多大、生效全文」。 */
export interface AgentsMdBlock {
  override: string;
  /** 工单 261214-21：**本次注入的那份正文**（有覆写就是覆写，否则内置按语言选）。
   *  管理台那个框显示/编辑的就是它——「所见即所注入」。 */
  body: string;
  /** 内置默认正文（「填入默认值」按钮用）。 */
  defaultBody: string;
  /** `= (override !== '')`，前端派生。页面据此显示「已偏离内置模板」。 */
  isOverridden: boolean;
  isDefault: boolean;
  templateBytes: number | null;
  effectiveBytes: number | null;
  /** 按固定示例工位名渲染的整份 `~/AGENTS.md`（零时间戳 ⇒ 可对比）。没给 ⇒ `''`。 */
  effectiveText: string;
  maxBytes: number | null;
  /** 当前注入正文（`override || 内置模板`）的 **token** 数（引擎同一个估算器算出，#1153）。 */
  bodyTokens: number | null;
  /** 内置模板的**最坏情况 token 数**（中 / 英取大）。 */
  templateTokens: number | null;
  /** 写侧对注入正文的 **token** 上限（= `AGENTS_MD_INJECT_MAX_TOKENS`，16384）。 */
  renderedLimitTokens: number | null;
}

/** 标题提示词那一块：多一个内置默认全文（它是 portal 侧的真相，可以显示）。 */
export interface TitlePromptBlock extends PromptBlock {
  defaultText: string;
}

/**
 * #1162：教练判官 system 提示词那一块——形状与 `titlePrompt` 逐字相同（text/isDefault/maxBytes/bytes/defaultText），
 * 所以直接复用 `TitlePromptBlock` 的形状（别名只为读代码时说清「这是判官那一格」）。同样不涉物化。
 */
export type CoachJudgePromptBlock = TitlePromptBlock;

/**
 * issue #1177 片 D：引擎那 7 格（判官 5 + 摘要器 2）。形状同上，但**内置全文住在 `erix-agent` 依赖里**，
 * portal 刻意不再复制一份（那会变成每次升级都会漂的第二真相）⇒ 契约的 `defaultText` **恒 `null`**。
 *
 * `null` 与 `''` 是两件事，界面必须分开：
 *   · `null` ⇒ 「这一格没有可显示的内置默认」⇒ 不给「填入默认值」按钮，只说「跟随引擎内置」；
 *   · `''`   ⇒ 「内置默认本身就是空文本」——那是另一句实话，portal 手里没资格这么说。
 * 所以类型是 `string | null`：现契约恒 `null`，将来后端若真给出全文会原样带出，不必改类型。
 */
export interface EnginePromptBlock extends PromptBlock {
  defaultText: string | null;
}

/** `engineJudgePrompt` 分组对象（五格）。 */
export interface EngineJudgePromptBlocks {
  system: EnginePromptBlock;
  intro: EnginePromptBlock;
  instruction: EnginePromptBlock;
  direction: EnginePromptBlock;
  appendix: EnginePromptBlock;
}

/** `summarizerPrompt` 分组对象（两格）。 */
export interface SummarizerPromptBlocks {
  system: EnginePromptBlock;
  promptGuide: EnginePromptBlock;
}

/**
 * 提示词里可用的语言占位符字面（后端 `portal/src/language-token.js` 认的就是这个）。
 * 界面只负责提醒「这个记号可用」，**不替引擎展开它**。
 */
export const LANGUAGE_PLACEHOLDER_TOKEN = '{{language}}';

/** 归一化后的整页状态（GET DTO + PUT 响应多出来的 `materializeEnqueued`）。 */
export interface PlatformPrompts {
  agentsMd: AgentsMdBlock;
  titlePrompt: TitlePromptBlock;
  /** #1162：教练判官的 system 提示词（`''` = 跟随内置；输出契约不在这一格）。 */
  coachJudgePrompt: CoachJudgePromptBlock;
  /** #1177 片 D：引擎判官 5 格（分组对象；`defaultText` 恒 `null`，因为内置全文在引擎里）。 */
  engineJudgePrompt: EngineJudgePromptBlocks;
  /** #1177 片 D：摘要器 2 格（分组对象；同上）。 */
  summarizerPrompt: SummarizerPromptBlocks;
  /** 后端给的只读 key，**按后端顺序**、只留认识的（未登记的进 `unknownReadonly`）。 */
  readonly: ReadonlyPromptKey[];
  /** `readonly[]` 里前端没有说明文案的 key（不猜它是什么，只按原文列出来）。 */
  unknownReadonly: string[];
  updatedAt: string | null;
  /** 操作人 uuid（**没有显示名**，页面显示成短 uuid 或「—」，见 `shortUuid`）。 */
  updatedBy: string | null;
  reason: PromptFallbackReason | null;
  /** 最近一次 `PUT` 响应的入队条数；`GET` 不带这个键 ⇒ `null` = 未知。 */
  materializeEnqueued: number | null;
}

/** 写侧请求体（§4.19-2）：只有一个 `text`，且必须是 JSON 字符串（`''` 合法）。 */
export interface PromptPayload {
  text: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** 字节数一类的非负安全整数才收；其它形状 ⇒ `null` = 未知（不许拿 0 冒充，#283 同口径）。 */
function safeIntOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** 文本位：只收真字符串（`null`/缺键/数字 ⇒ `''`，即「跟随内置」）。 */
function textOf(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/**
 * UTF-8 字节数（与后端 `Buffer.byteLength(text, 'utf8')` 同口径）。
 * 手写而不用 `TextEncoder`：jsdom / 构建产物里那个全局不保证存在，而这里只需要长度不需要编码。
 * `for...of` 按**码点**迭代 ⇒ 代理对（emoji）算一个 4 字节字符，不会双计。
 */
export function utf8ByteLength(text: string): number {
  let total = 0;
  for (const char of typeof text === 'string' ? text : '') {
    const cp = char.codePointAt(0) ?? 0;
    total += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return total;
}

function reasonOrNull(value: unknown): PromptFallbackReason | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return 'unknown';
  return (PROMPT_FALLBACK_REASONS as readonly string[]).includes(value)
    ? value as PromptKnownReason
    : 'unknown';
}

/**
 * `readonly[]` 的形状是**对象数组** `[{ key: 'runnerSystemPrompt' }, …]`（§4.19-1，
 * 后端 `P8c` 逐字钉住），**不是**字符串数组。只取 `key` 且只认字符串：
 * `text` / `where` 这类多余键一律丢掉 —— portal 镜像不含 `runner/`，后端自己就读不到全文，
 * 它哪天误发一份文本进来也不许被当成真相渲染（那才是撑不起的承诺）。
 * 裸字符串也收（旧形状 / 手写例子），`{key: 42}` / `{}` / `null` 丢掉，不 `String()` 强转。
 */
function readonlyKeysOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const keys: string[] = [];
  for (const item of value) {
    const raw = asRecord(item);
    const key = raw === null ? item : raw.key;
    if (typeof key === 'string' && key !== '' && !keys.includes(key)) keys.push(key);
  }
  return keys;
}

function normalizePromptBlock(raw: unknown): PromptBlock {
  const src = asRecord(raw) ?? {};
  const text = textOf(src.text);
  return {
    text,
    isDefault: text === '',
    maxBytes: safeIntOrNull(src.maxBytes),
    // 服务端给了就用它（真相），没给才自己算（同一个 UTF-8 口径，不是猜）。
    bytes: safeIntOrNull(src.bytes) ?? utf8ByteLength(text),
  };
}

function normalizeAgentsMd(raw: unknown): AgentsMdBlock {
  const src = asRecord(raw) ?? {};
  const override = textOf(src.override);
  return {
    override,
    body: textOf(src.body) !== '' ? textOf(src.body) : override,
    defaultBody: textOf(src.defaultBody),
    isOverridden: override !== '',
    isDefault: override === '',
    templateBytes: safeIntOrNull(src.templateBytes),
    effectiveBytes: safeIntOrNull(src.effectiveBytes),
    effectiveText: textOf(src.effectiveText),
    maxBytes: safeIntOrNull(src.maxBytes),
    bodyTokens: safeIntOrNull(src.bodyTokens),
    templateTokens: safeIntOrNull(src.templateTokens),
    renderedLimitTokens: safeIntOrNull(src.renderedLimitTokens),
  };
}

function normalizeTitlePrompt(raw: unknown): TitlePromptBlock {
  const base = normalizePromptBlock(raw);
  return { ...base, defaultText: textOf(asRecord(raw)?.defaultText) };
}

/**
 * 引擎那一格：`defaultText` **只认真字符串**。契约现值恒 `null` ⇒ 保持 `null`，
 * 不硬塞成 `''`（那会让界面谎称「引擎内置是空的」，而真相是「portal 手里没有这一格的内置全文」）。
 * 脏形状（数字 / 数组 / 对象）与缺键同样归 `null`，永不抛。
 */
function normalizeEnginePrompt(raw: unknown): EnginePromptBlock {
  const base = normalizePromptBlock(raw);
  const rawDefault = asRecord(raw)?.defaultText;
  return { ...base, defaultText: typeof rawDefault === 'string' ? rawDefault : null };
}

/** 整个分组缺失（旧后端没这两块）⇒ 每格各自回落成「跟随内置」，整页不崩（逐键取值的老口径）。 */
function normalizeEngineJudgePrompt(raw: unknown): EngineJudgePromptBlocks {
  const src = asRecord(raw) ?? {};
  return {
    system: normalizeEnginePrompt(src.system),
    intro: normalizeEnginePrompt(src.intro),
    instruction: normalizeEnginePrompt(src.instruction),
    direction: normalizeEnginePrompt(src.direction),
    appendix: normalizeEnginePrompt(src.appendix),
  };
}

function normalizeSummarizerPrompt(raw: unknown): SummarizerPromptBlocks {
  const src = asRecord(raw) ?? {};
  return {
    system: normalizeEnginePrompt(src.system),
    promptGuide: normalizeEnginePrompt(src.promptGuide),
  };
}

/**
 * 归一化 DTO（`GET` 与 `PUT` 响应同一个形状 + `materializeEnqueued`）。**永不抛**。
 * 逐键取值 ⇒ 服务端漏一个键只会让那一格显示「未知」/「跟随内置」，不会连带整页崩。
 */
export function normalizePlatformPrompts(raw: unknown): PlatformPrompts {
  const src = asRecord(raw) ?? {};
  const readonlyAll = readonlyKeysOf(src.readonly);
  const known = readonlyAll.filter(
    (key): key is ReadonlyPromptKey => (READONLY_PROMPT_KEYS as readonly string[]).includes(key),
  );
  return {
    agentsMd: normalizeAgentsMd(src.agentsMd),
    titlePrompt: normalizeTitlePrompt(src.titlePrompt),
    coachJudgePrompt: normalizeTitlePrompt(src.coachJudgePrompt),
    engineJudgePrompt: normalizeEngineJudgePrompt(src.engineJudgePrompt),
    summarizerPrompt: normalizeSummarizerPrompt(src.summarizerPrompt),
    readonly: known,
    unknownReadonly: readonlyAll.filter((key) => !known.includes(key as ReadonlyPromptKey)),
    updatedAt: typeof src.updatedAt === 'string' && src.updatedAt !== '' ? src.updatedAt : null,
    updatedBy: typeof src.updatedBy === 'string' && src.updatedBy !== '' ? src.updatedBy : null,
    reason: reasonOrNull(src.reason),
    // 只有 `PUT` 响应带这个键；`0` 是真值「一台都没入队」，缺键是「不知道」—— 两者不能合并。
    materializeEnqueued: safeIntOrNull(src.materializeEnqueued),
  };
}

/**
 * 文本框的一手值 → 请求体（§4.19-2 只有 `text` 一个字段）。
 *
 * **只有「进来的不是字符串」才返回 `null`（= 不发请求）**：文本框没有「解析不出数值」那种形态，
 * 越界是服务端的判断（它会回 `400` + `details`，页面据此标红），前端不许抢这道闸。
 * `''` 是**合法值**（= 清空 / 跟随内置），不许在这里当「没填」丢掉。
 */
export function buildPromptPayload(input: unknown): PromptPayload | null {
  return typeof input === 'string' ? { text: input } : null;
}

/** 单个字段的 `PUT` 路径（唯一拼法；slug 与后端 `http.js` 的路由一致）。 */
export function platformPromptPath(field: PromptFieldKey): string {
  return `/api/admin/prompts/${PROMPT_SLUGS[field]}`;
}

/**
 * 按字段键取回引擎那 7 格里的那一格（视图据此渲染，分组结构只在这里解一次）。
 * 老三块（非引擎键）⇒ `null`；归一化保证 7 格恒存在，所以拿不到只会是「键不是引擎键」。
 */
export function enginePromptBlockOf(
  prompts: PlatformPrompts,
  field: PromptFieldKey,
): EnginePromptBlock | null {
  if (!(ENGINE_PROMPT_FIELD_KEYS as readonly string[]).includes(field)) return null;
  const { group, slot } = ENGINE_PROMPT_DTO_SLOTS[field as EnginePromptFieldKey];
  const cells = prompts[group] as unknown as Record<string, EnginePromptBlock | undefined>;
  return cells[slot] ?? null;
}

/**
 * 400 时决定「标红哪张卡」。
 *
 * ⚠ 服务端的 `details.field` 是 **`'text'` / `'body'` / `'field'`**，**不是** DTO 的键名
 * （`platform-prompts.js` 的 `fail()` 只说「这一格里哪个位置错了」）。所以「是哪张卡」这件事
 * 只能由「刚才那张卡发了请求」来定 —— 这比从错误文本里猜可靠。
 * 非 400 / 没有 `details.field` ⇒ `null`（退化成整页一条错误，不猜是哪个框）。
 */
export function promptValidationFieldOf(
  error: unknown,
  savedField: PromptFieldKey,
): PromptFieldKey | null {
  if (error === null || typeof error !== 'object') return null;
  const { status, details } = error as Partial<ApiError>;
  if (status !== 400) return null;
  const field = (details as Record<string, unknown> | undefined)?.field;
  if (field === 'text' || field === 'body' || field === 'field') return savedField;
  return null;
}

/**
 * `materializeEnqueued` 的语义（§4.19-4）—— 页面在 `0` 时**必须**说「已保存，但物化未通知」。
 *
 * | 值 | 含义 | 页面 |
 * |---|---|---|
 * | `> 0` | 已通知 N 台启用中的工位重物化 | 「已通知 {count} 台 ⇒ 各自下一次 run 生效」 |
 * | `0`（整段覆写 / 教练判官） | 一台启用中的工位都没有，**或通知没发出去** | 「已保存，但物化未通知（portal 重启后全量重建收敛）」 |
 * | `0`（标题提示词） | **本来就不涉物化**（恒 0） | 「已保存 ⇒ 下一次改名生效」——说「物化未通知」是撒谎 |
 * | `null` | 服务端没给这个键（旧后端 / 形状漂了） | 「已保存，但物化通知条数未给出」——不许当「已通知」 |
 */
export type MaterializeNotice = 'enqueued' | 'not_enqueued' | 'enqueued_unknown' | 'no_materialize';

export function materializeNoticeOf(
  field: PromptFieldKey,
  enqueued: number | null,
): MaterializeNotice {
  if (!MATERIALIZING_FIELDS.includes(field)) return 'no_materialize';
  if (enqueued === null) return 'enqueued_unknown';
  return enqueued > 0 ? 'enqueued' : 'not_enqueued';
}

/**
 * `updatedBy` 只有 uuid、**没有显示名**（§4.19-1）。页面必须显示成「短 uuid」或「—」：
 * 留空会让人以为「没人改过」，而那恰恰是没改过的样子。取前 8 位当短形式（认不出的形状原样给）。
 */
export function shortUuid(value: string | null): string | null {
  if (value === null) return null;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(value);
  return uuid === null ? value : `${value.slice(0, 8)}…`;
}

/** 字节显示：单一真相在 `lib/uploadSettings.formatBytes`（不许抄第二份换算）。 */
export { formatBytes } from './uploadSettings';

/**
 * Token 显示（#1153）：直接 `N tokens`，**不加千分位分隔符**（与字节的 `formatBytes` 不同口径）。
 * `null` ⇒ `null`（让页面回落到 i18n 的「未知」文案）。
 */
export function formatTokens(n: number | null | undefined): string | null {
  return typeof n === 'number' && Number.isFinite(n) ? `${Math.trunc(n)} tokens` : null;
}

// 页面上的**草稿 token 预览**用这个估算器（#1153）：与引擎 `erix-agent` 的 `estimateTokens`
// 同一算法（CJK 1.5 tok/char、非 CJK 3.5 char/tok、×1.15、向上取整），但前端不引后端依赖。
// 这只是「提前提示」（不是闸），真正的闸在后端用引擎那一份；两者算法一致⇒页面提示不会谎报。
const CJK_RANGES: Array<[number, number]> = [
  [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0x20000, 0x2a6df], [0x2a700, 0x2b73f],
  [0x2b740, 0x2b81f], [0x2b820, 0x2ceaf], [0x2ceb0, 0x2ebef], [0x30000, 0x3134f],
];
const CJK_FLOOR = Math.min(...CJK_RANGES.map((r) => r[0]));

function isCjkCodePoint(cp: number): boolean {
  for (const [start, end] of CJK_RANGES) {
    if (cp >= start && cp <= end) return true;
  }
  return false;
}

/** 与引擎同口径的 token 估算（页面草稿预览专用；非权威，后端才是闸）。 */
export function estimateTokens(text: string | null | undefined): number {
  const value = typeof text === 'string' ? text : String(text ?? '');
  let cjk = 0;
  let other = 0;
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit < CJK_FLOOR) { other += 1; continue; }
    let codePoint = codeUnit;
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff && index + 1 < value.length) {
      const trail = value.charCodeAt(index + 1);
      if (trail >= 0xdc00 && trail <= 0xdfff) {
        codePoint = 0x10000 + ((codeUnit - 0xd800) * 0x400) + (trail - 0xdc00);
        index += 1;
      }
    }
    if (isCjkCodePoint(codePoint)) cjk += 1;
    else other += 1;
  }
  return Math.ceil((cjk * 1.5 + other / 3.5) * 1.15);
}

/** 草稿是否偏离落库那份（「重新读取」要不要说「会丢弃未保存的草稿」）。 */
export function draftDirtyOf(draft: string, stored: string): boolean {
  return (draft ?? '') !== (stored ?? '');
}
