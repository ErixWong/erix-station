// issue #1034：自助重设口令的邮件文案。
//
// 本仓的邮件模板现在是**三套**，口径必须完全一致（都是 #1031 第 1 片「一次只发一种语言」的产物）：
//   ① `http.js` 的 `EMAIL_CODE_TEMPLATES`（登录第二因素验证码，portal.md §2.3a）；
//   ② `mail-settings.js` 的 `TEST_MAIL_TEMPLATES`（管理台测试发信）；
//   ③ 本文件的 `PASSWORD_RESET_TEMPLATES`（重设口令验证码，portal.md §2.3c）。
// 单独成文件（而不是塞进 7000 行的 `http.js`）只为可读性；**口径一条没变**：
//   * **单语**：取哪一种由调用方 `resolveMailLocale({ userLocale: 账号.locale, req })` 决定
//     （账号设过就以账号为准，NULL 才谈判本次请求）；模板自己不做任何谈判、不做双语拼接；
//   * `Object.hasOwn` 查表，**不用** `T[locale] ?? T[default]`：`{}` 字面量带着 `Object.prototype`，
//     `locale = 'constructor'` 会命中继承来的函数、`?? ` 判它「有值」，下一行取 `.subject` 直接 TypeError；
//   * 中文版零英文句子、英文版零汉字（判据同 `portal/test/mail-locale.test.js`）；
//   * 有效期从 `ttlSeconds` **现算**（不写死「10 分钟」：TTL 是可改的旋钮，写死就是说谎）；
//   * **明文码只出现在返回的串里**——审计与日志绝不取这个返回值（重设码的审计连哈希前缀都不记）。
//
// ⚠ 与登录验证码**必须说得清是两种码**：同一账号可以同时收到「登录验证码」和「口令重设验证码」
//   （两种码分表并存，见迁移 0054）。正文不点明用途，用户就会把登录码抄进重设框，
//   然后拿到一个他解释不了的 401。

import { DEFAULT_LOCALE } from './locale.js'; // 缺省语言的唯一权威（`zh-CN`，既有契约，不许在这里另写一份）

export const PASSWORD_RESET_TEMPLATES = {
  'zh-CN': {
    subject: '[FDE Station] 口令重设验证码',
    // 零英文句子；点明「这是重设口令用的，不是登录用的」。
    textTemplate: (code, minutes) => '您正在重设账号口令。本次重设的验证码是 '
      + code + '，' + minutes + ' 分钟内有效。请在「重设口令」页输入该验证码（它不是登录验证码）。'
      + '若不是您本人发起，请尽快联系管理员并修改口令。',
  },
  en: {
    subject: '[FDE Station] Password reset verification code',
    // 零汉字；同样点明用途（两种码会同时存在，见文件头）。
    textTemplate: (code, minutes) => 'Your password reset verification code is '
      + code + '. It is valid for ' + minutes + ' minute(s). Enter it on the password reset page '
      + '(this is not the sign-in code). If you did not request this, please change your password soon.',
  },
};

/**
 * 拼一封**单语**的重设口令验证码邮件：`{ subject, text }`（收件人与发信由调用方补）。
 * `ttlSeconds → 分钟` 取 `max(1, round(ttl/60))`：小于 60s 也说「1 分钟」，不写「0 分钟内有效」。
 * `locale` 缺省 = `DEFAULT_LOCALE`；表外的语言（脏值）落回缺省，与另两套模板同一兜底。
 */
export function passwordResetCodeMessage(code, ttlSeconds = 600, locale = DEFAULT_LOCALE) {
  // `Object.hasOwn` 而不是 `PASSWORD_RESET_TEMPLATES[locale] ?? …`：见文件头的 `constructor` 那条。
  const template = Object.hasOwn(PASSWORD_RESET_TEMPLATES, locale)
    ? PASSWORD_RESET_TEMPLATES[locale]
    : PASSWORD_RESET_TEMPLATES[DEFAULT_LOCALE];
  const minutes = Math.max(1, Math.round(Number(ttlSeconds) / 60 || 0));
  return {
    subject: template.subject,
    text: template.textTemplate(code, minutes),
  };
}
