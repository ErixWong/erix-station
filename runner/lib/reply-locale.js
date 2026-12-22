// issue #1031：账号语言偏好（`users.locale`）⇒ 强制 LLM 回复语言的**纯函数**。
//
// 为什么单独一个模块：这段「按 locale 生成一段覆盖性语言指令」的逻辑要能被单测直接测到，
//   而 `runner/worker.js` 一旦 import 就会真的起进程（fork/IPC/读 env 起跑），测不动。
//   于是把「值 → 要拼进 system 的那段文本」这段可判定逻辑抽到这里（**零依赖、纯函数**，
//   同 `runner/lib/review-tools.js` 的下沉手法：只 import node: 内建，两侧都能跨目录 import）。
//   `worker.js` 只 import 它、把 `process.env.RUN_LOCALE` 喂进来。
//
// 白名单**严格收**（只认字面 'zh-CN' / 'en'，大小写敏感、不做归一）：脏值 / 缺失 / 空串 /
//   'ZH-cn' / 'fr' 一律 ⇒ `''`（不注入任何语言指令，于是 `system` 与不拼这一段时**逐字节相同**；
//   既有 #451「逐字节等于原 SYSTEM_PROMPT」断言不破）。脏值口径由上游 `normalizeLocale`
//   已收过一次，这里是 worker 侧的第二道闸（宁可什么语言指令都不给，也不把脏值当合法语言）。

/**
 * 由账号语言偏好生成要追加到 `system` **末尾**的语言指令段。
 * ⚠ 返回值必须以 `\n\n` 起头：它靠「排在所有既有段落之后」来压过前文任何语言措辞，
 *   拼在中间会被当成与其它段落并列的又一条。
 * @param {unknown} locale 来自 `process.env.RUN_LOCALE`（agentd 从 ticket.run.locale 落下）
 * @returns {string} 命在白名单 ⇒ 一段以 `\n\n` 起头的指令；否则 ⇒ `''`（不注入）
 */
export function replyLocaleSection(locale) {
  if (locale === 'zh-CN') {
    return '\n\n## 回复语言（账号设定）\n本账号的语言设定是中文：回复与会话摘要一律用中文书写。如果用户消息的语言与这个设定不一致，以账号设定为准；只有当用户明确要求用某种语言回复时，才按用户要求的语言回复。引用代码、命令、日志时保留原文，不要翻译。';
  }
  if (locale === 'en') {
    return '\n\n## Reply language (account setting)\nThis account is set to English: write replies and conversation summaries in English. If the user\'s message uses a different language, the account setting wins; only when the user explicitly asks you to reply in a specific language do you follow that request. Keep code, commands and logs verbatim, do not translate them.';
  }
  return '';
}
