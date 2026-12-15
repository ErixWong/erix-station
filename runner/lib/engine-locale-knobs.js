// issue #1177 第二片：账号语言偏好（`users.locale`）⇒ **引擎自身的两个语言叶子**的纯函数。
//
// 与 `reply-locale.js`（#1031）的分工：那一个管「模型**回复用户**的语言」（拼进 `system` 的一段
//   指令），这两个叶子管「**引擎自己写出来的文字**」的语言：
//     * `controlTextLanguage` —— 引擎注入主模型上下文的控制文案（终止说明、预算提示、拦截正文…）
//     * `judgeOutputLanguage` —— 评审判官（round judge）书写建议正文时要求的语言
//   三者同源一份真相（`users.locale`），但落点不同，所以各自一个纯函数，不互相裹进来。
//
// 为什么单独一个模块（同 `reply-locale.js` 的理由）：`runner/worker.js` 一 import 就真起进程
//   （fork/IPC/读 env 起跑），值到叶子的映射必须能在 `node --test` 下直接测。
//   **零依赖、纯函数**，只导一个函数。
//
// 白名单**严格收**（只认字面 'zh-CN' / 'en'，大小写敏感、不做归一）：`undefined` / `null` / `''` /
//   'fr' / 'ZH-cn' 一律 ⇒ `{}`（两个键**都不出现**）。于是 `config.run` 与 `config.run.reflection`
//   的拼装结果与本次改动前**逐字节相同** —— 未设语言的账号行为不变，这一点是这片的地基。
//   （上游 `normalizeUserLocale` / agentd 的 `perRunKnobs` 已经各收过一次，这里是 worker 侧的第三道闸：
//    宁可回落引擎缺省 `auto`，也不把脏值当合法语言递进构造函数，因为非法值是**启动期 TypeError**。）

/**
 * 由账号语言偏好生成引擎的两个语言叶子。
 *
 * ⚠ 两个叶子的**值域不一样**，不是笔误：
 *   * `controlTextLanguage` 构造函数只认 `"auto" | "zh" | "en"`（`src/loop/orchestrator.js:2349-2350`
 *     写错就抛 `TypeError`）⇒ 必须给 `"zh"` / `"en"`。
 *   * `judgeOutputLanguage` 是被**逐字**写进判官提示词的语言要求（「必须使用 `<value>` 书写」）
 *     ⇒ 要给人类可读的语言名（上游 host-upgrade-guide-0.38.1 §2.2），所以是 `中文` / `English`。
 *
 * @param {unknown} runLocale 来自 `process.env.RUN_LOCALE`（agentd 从 `ticket.run.locale` 落下）
 * @returns {{controlTextLanguage?: string, judgeOutputLanguage?: string}}
 *   命在白名单 ⇒ 两个键都在；否则 ⇒ `{}`（键缺席，**不是** `undefined` 值 —— 调用方靠展开它来接线）
 */
export function engineLocaleKnobs(runLocale) {
  if (runLocale === 'en') {
    return { controlTextLanguage: 'en', judgeOutputLanguage: 'English' };
  }
  if (runLocale === 'zh-CN') {
    return { controlTextLanguage: 'zh', judgeOutputLanguage: '中文' };
  }
  return {};
}
