// issue #1031：`replyLocaleSection` 纯函数单测——账号语言偏好 ⇒ 生成要拼进 system 末尾的语言指令段。
//
// 为什么单独立一个文件而不是在 system-prompt.test.js 里测：`runner/worker.js` 一旦被 import
//   就会真的起进程（fork/IPC/读 env 起跑），拿不到那一段 system 字符串；所以把生成逻辑抽成
//   `runner/lib/reply-locale.js` 的纯函数，这里直接测它（同 `review-tools.js` 的纯函数下沉手法）。
//   worker 侧「拼在最后、未设 locale 时不拼」的接线锁在 system-prompt.test.js 的 #451 接线锁② 里做。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replyLocaleSection } from '../lib/reply-locale.js';

test('RUN_LOCALE 未设 / 脏值 ⇒ localeSection 为空串（system 与不拼这一段时逐字节相同）', () => {
  // 未设（undefined）：`system = ... + ''`，与不拼 localeSection 时逐字节相同。
  assert.equal(replyLocaleSection(undefined), '');
  assert.equal(replyLocaleSection(null), '');
  assert.equal(replyLocaleSection(''), '');
  // 严格白名单、大小写敏感：这些脏值都不该注入。
  assert.equal(replyLocaleSection('fr'), '');
  assert.equal(replyLocaleSection('ZH-cn'), '');
  assert.equal(replyLocaleSection('zh'), '');
  assert.equal(replyLocaleSection('EN'), '');
  assert.equal(replyLocaleSection('  zh-CN  '), '');
  assert.equal(replyLocaleSection(123), '');
  // 空串里不该带任何语言指令痕迹。
  assert.ok(!replyLocaleSection(undefined).includes('## 回复语言'));
  assert.ok(!replyLocaleSection(undefined).includes('## Reply language'));
});

test('RUN_LOCALE=zh-CN ⇒ 注入中文指令段：回复语言以账号设定为准，除非用户明确要求语言', () => {
  const s = replyLocaleSection('zh-CN');
  assert.ok(s.startsWith('\n\n'), '必须以 \\n\\n 起头，才接得住「拼在最后」的语义');
  assert.ok(s.includes('## 回复语言'));
  assert.ok(s.includes('回复与会话摘要一律用中文书写'));
  assert.ok(s.includes('如果用户消息的语言与这个设定不一致，以账号设定为准'));
  assert.ok(s.includes('只有当用户明确要求用某种语言回复时，才按用户要求的语言回复'));
});

test('RUN_LOCALE=en ⇒ 注入英文指令段：回复语言以账号设定为准，除非用户明确要求语言', () => {
  const s = replyLocaleSection('en');
  assert.ok(s.startsWith('\n\n'), '必须以 \\n\\n 起头');
  assert.ok(s.includes('## Reply language'));
  assert.ok(s.includes('write replies and conversation summaries in English'));
  assert.ok(s.includes("If the user's message uses a different language, the account setting wins"));
  assert.ok(s.includes('only when the user explicitly asks you to reply in a specific language do you follow that request'));
});
