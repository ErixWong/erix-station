// issue #1031：账号语言偏好（`users.locale`）⇒ 强制 LLM 回复语言的**纯函数**。
//
// 为什么单独一个模块：这段「按 locale 生成一段覆盖性语言指令」的逻辑要能被单测直接测到，
//   而 `runner/worker.js` 一旦 import 就会真的起进程（fork/IPC/读 env 起跑），测不动。
//   于是把「值 → 要拼进 system 的那段文本」这段可判定逻辑抽到这里（**零依赖、纯函数**，
//   同 `runner/lib/review-tools.js` 的下沉手法：只 import node: 内建，两侧都能跨目录 import）。
//   `worker.js` 只 import 它、把 `process.env.RUN_LOCALE` 喂进来。
//
// 白名单**严格收**（只认字面 'zh-CN' / 'en'，大小写敏感、不做归一）：脏值 / 缺失 / 空串 /
//   'ZH-cn' / 'fr' 一律 ⇒ `''`，于是 `system` 的拼接结果与本次改动前**逐字节相同**
//   （既有 #451「逐字节等于原 SYSTEM_PROMPT」断言不破）。脏值口径由上游 `normalizeLocale`
//   已收过一次，这里是 worker 侧的第二道闸（宁可回落「跟用户消息语言」，也不把脏值当合法语言）。

/**
 * 由账号语言偏好生成要追加到 `system` **末尾**的语言指令段。
 * ⚠ 返回值必须以 `\n\n` 起头：它靠「排在所有既有段落之后」来**语义覆盖**「交付规则」第 6 条，
 *   拼在中间会被当成与第 6 条并列的又一条。
 * @param {unknown} locale 来自 `process.env.RUN_LOCALE`（agentd 从 ticket.run.locale 落下）
 * @returns {string} 命在白名单 ⇒ 一段以 `\n\n` 起头的指令；否则 ⇒ `''`（不注入）
 */
export function replyLocaleSection(locale) {
  if (locale === 'zh-CN') {
    return '\n\n## 回复语言（账号设定，优先于上文「交付规则」第 6 条）\n本账号的语言设定是中文。无论用户消息使用哪种语言，一律用中文回复与会话摘要；引用代码、命令、日志时保留原文，不要翻译。';
  }
  if (locale === 'en') {
    return '\n\n## Reply language (account setting, overrides rule 6 of the delivery rules above)\nThis account is set to English. Reply and summarise in English regardless of the language of the user\'s message; keep code, commands and logs verbatim, do not translate them.';
  }
  return '';
}
