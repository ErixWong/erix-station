// portal/src/coach-locale.js —— 进度教练**判官建议正文**的语言段（issue #1177 第二片，纯函数）。
//
// 现状与要补的那一格：判官的 system 提示词（`coach-judge.js:JUDGE_SYSTEM_PROMPT`，可由管理台覆写）
//   通篇中文、**没有语言概念**，于是给英文账号的用户也永远收到中文建议。这一片让「用户语言只有一份
//   真相（`users.locale`）」多一个消费点。
//
// 为什么单独一个模块（纪律同 `coach.js` S1）：**零 import**、纯函数，不碰 DB/网络/fs，
//   这样「值 → 要拼的那段文本」能在 `node --test` 下逐格钉死，而 `coach-loop.js` 一 import 就带出
//   sessions/notifications/gitlight 一整串依赖，测不动。
//
// 白名单**严格收**（只认字面 'zh-CN' / 'en'）：`null` / `undefined` / `''` / 脏值 'fr' 一律 ⇒ `''`
//   ⇒ 拼接结果与本次改动前**逐字节相同**（未设 locale 的账号行为不变，这是这片的地基）。
//   「怎么算合法值」由 `db.js:normalizeUserLocale` 定死，读侧归一在 `platform-prompts.js`，
//   这里只管最后一格：合法 ⇒ 文案，非法 ⇒ 空串。

/**
 * 由账号语言生成要**追加在判官 system 提示词之后**的语言指令段。
 *
 * ⚠ 返回值必须以 `\n\n` 起头，并且调用方必须拼在 `systemPrompt`（含管理台覆写正文）**之后**：
 *   它靠「排在所有既有段落之后」来语义覆盖覆写正文里的任何语言措辞，拼在前面会被覆写正文压掉。
 *
 * 文案三件事缺一不可（判据见 `portal/test/coach-locale.test.js`）：
 *   ① 只改**第一行建议正文**的语言，别的不碰；
 *   ② 判决行 / 空行 / 输出格式一字不变，`COACH_VERDICT: DONE|CONTINUE|BLOCKED` 逐字保留
 *      （`coach.js:21` 的 `COACH_VERDICT_RE` 是逐字精确匹配，翻译了就直接解析失败）；
 *   ③ 声明优先于上文任何语言措辞。
 *
 * @param {unknown} locale 已归一的账号语言（`platform-prompts.js` 的读侧口径：读不到/脏值 ⇒ null）
 * @returns {string} 命在白名单 ⇒ 以 `\n\n` 起头的一段；否则 ⇒ `''`（不追加）
 */
export function coachJudgeLocaleSection(locale) {
  if (locale === 'zh-CN') {
    return '\n\n## 建议正文语言（账号设定，优先于上文一切语言措辞）\n'
      + '本段**只**决定第一行建议正文用中文书写。'
      + '判决行、中间那个空行与整体输出格式一字不变：最后一行仍须逐字写作 `COACH_VERDICT: DONE|CONTINUE|BLOCKED` 之一（英文原样，不要翻译、不要改大小写、不要加标点或代码围栏——这一行被机械逐字解析，译了就判失败）。'
      + '本段优先于前面提示词里出现的任何语言措辞。';
  }
  if (locale === 'en') {
    return '\n\n## Advice language (account setting, overrides every earlier language wording)\n'
      + 'This section changes **only** the language of the first line (the advice body): write that line in English.'
      + ' The verdict line, the blank line above it and the overall output format stay byte-for-byte unchanged: the last line must still read exactly `COACH_VERDICT: DONE|CONTINUE|BLOCKED` (verbatim English — do not translate it, do not change its case, do not add punctuation or code fences; that line is parsed mechanically and a translated line counts as a failure).'
      + ' This section takes precedence over any language wording in the prompt above.';
  }
  return '';
}
