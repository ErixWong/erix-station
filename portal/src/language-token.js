// portal/src/language-token.js —— `{{language}}` 占位符的渲染（issue #1177 片 A，纯函数、零依赖）。
//
// 这是什么：管理台里任何一段可配提示词（平台约定正文 / 会话标题 system / 教练判官 system，以及第三片 B
//   会接的引擎 judge 5 段与摘要器 2 段）都可以写一个 `{{language}}` 字面占位符，运行时按**当前用户/属主
//   的账号语言**把它替换成一句「用哪种语言书写」的自然语言。管理员不必为每种语言各存一份覆写——写一句
//   `请用 {{language}} 回答` 就跟随每个用户自己的语言。
//
// 为什么单独一个模块（纪律同 `coach-locale.js` / `coach.js`）：**零 import**、纯函数，不碰 DB/网络/fs，
//   这样「locale → 替换成哪句话」能在 `node --test` 下逐格钉死，而 `platform-prompts.js` / `internal.js`
//   一 import 就带出一整串依赖，测不动。
//
// 三档口径（`languageDisplayName`，判据见 `portal/test/language-token.test.js`）：
//   · `'zh-CN'` ⇒ `'中文'`
//   · `'en'`    ⇒ `'English'`
//   · 其他（含 `null` / `undefined` / `''` / 脏值 / 非字符串）⇒ `'跟随用户消息的语言'`
//   白名单**严格收**：第三档是兜底，绝不对未登记的 locale 瞎猜语言。它假设传入的 locale 已由读侧归一
//   （`platform-prompts.js` / `db.js` 的 `normalizeLocale` 口径：读不到 / 脏值 ⇒ `null`）；这里对脏值再
//   兜一层，保证「传进来什么都不会炸」。
//
// 逐字节不变是安全前提：`renderLanguageToken` 对**不含占位符**的文本返回**逐字节相同**的字符串。于是所有
//   既有提示词（都没写过 `{{language}}`）经过这一层后与今天**一模一样**——接进渲染点不会动到任何现存文本。

/** 占位符字面：管理台提示词里写它，运行时按账号语言替换。 */
export const LANGUAGE_TOKEN = '{{language}}';

/**
 * 账号语言 → 要替换进 `{{language}}` 的那句话。
 *
 * @param {unknown} locale 已归一的账号语言（白名单只认字面 `'zh-CN'` / `'en'`）
 * @returns {string} 命中白名单 ⇒ 对应语言名；否则（含 `null`/脏值/非字符串）⇒ `'跟随用户消息的语言'`
 */
export function languageDisplayName(locale) {
  if (locale === 'zh-CN') return '中文';
  if (locale === 'en') return 'English';
  return '跟随用户消息的语言';
}

/**
 * 把文本里的 `{{language}}` 占位符替换成 `languageDisplayName(locale)`。
 *
 * - 入参**不是字符串**（`null` / 对象 / 数字 …）⇒ **原样返回**（调用方的渲染点不该因为一个非文本值而炸；
 *   与 `readCoachJudgePrompt` 那套「文案开关永不抛」口径一致）。
 * - 字符串但**不含占位符** ⇒ **逐字节不变**返回同一份内容（既有提示词零影响）。
 * - 字符串且含占位符 ⇒ 全部出现处一起替换（`replaceAll`，不是只换第一个）。
 *
 * @param {unknown} text 待渲染文本
 * @param {unknown} locale 账号语言（交给 `languageDisplayName` 三档处理）
 * @returns {unknown} 替换后的文本；非字符串入参原样透传
 */
export function renderLanguageToken(text, locale) {
  if (typeof text !== 'string') return text;
  if (!text.includes(LANGUAGE_TOKEN)) return text;   // 快路径：不含占位符 ⇒ 逐字节不变（也是「既有文本零影响」的实现保证）
  return text.replaceAll(LANGUAGE_TOKEN, languageDisplayName(locale));
}

/**
 * 把文本里的 `{{language}}` 按**最坏情况**展开（用于写侧 token 闸，issue #1182 缺陷 2）。
 *
 * 为什么要它：写侧 token 闸量的是**未渲染原文**，而 `{{language}}` 的替换发生在 claim 时
 * （`internal.js`）。缺省 / 非法 locale 时每处 `{{language}}`（12 字节）会替换为兜底值
 * `跟随用户消息的语言`（27 字节）⇒ 只看原文会低估，含若干占位符的覆写可以绕过 `AGENTS_MD_INJECT_MAX_TOKENS`。
 * 闸因此按「每处占位符都换成最长那份」渲染后再估 token。
 *
 * 最长替换值与 `languageDisplayName` 的兜底值同源（`languageDisplayName(null)`），不另抄一份字面量；
 * 非字符串入参原样返回（与 `renderLanguageToken` 一致）；不含占位符 ⇒ 逐字节不变。
 *
 * @param {unknown} text 待估文本
 * @returns {unknown} 每处 `{{language}}` 都换成最长替换值后的文本；非字符串原样透传
 */
export function languageTokenWorstCase(text) {
  if (typeof text !== 'string') return text;
  if (!text.includes(LANGUAGE_TOKEN)) return text;
  // 兜底值（`languageDisplayName(null)`）是三档中最长的一份 ⇒ 拿它展开就是 token 最坏情况。
  return text.replaceAll(LANGUAGE_TOKEN, languageDisplayName(null));
}
