// portal/test/language-token.test.js —— `{{language}}` 占位符纯函数的三档替换 + 逐字节不变 + 非字符串入参。
// 工单 261215-01（issue #1177 片 A）。零依赖 ⇒ `node --test` 直接跑，不碰 DB/网络。
import test from 'node:test';
import assert from 'node:assert/strict';

import { LANGUAGE_TOKEN, languageDisplayName, renderLanguageToken, languageTokenWorstCase } from '../src/language-token.js';

test('LANGUAGE_TOKEN 的字面就是 `{{language}}`', () => {
  assert.equal(LANGUAGE_TOKEN, '{{language}}');
});

test('languageDisplayName 三档：zh-CN ⇒ 中文，en ⇒ English，其余（含 null/脏值/非串）⇒ 跟随用户消息的语言', () => {
  assert.equal(languageDisplayName('zh-CN'), '中文');
  assert.equal(languageDisplayName('en'), 'English');
  // 第三档是兜底：白名单之外的任何值（含未归一的脏值 / 非字符串）都落同一句，绝不瞎猜语言。
  for (const v of [null, undefined, '', '   ', 'fr', 'fr-FR', 'ja-JP', 'cn', 'zh', 'ZH-CN', 'en-GB', 'en-XA', 42, {}, [], true]) {
    assert.equal(languageDisplayName(v), '跟随用户消息的语言', `locale=${JSON.stringify(v)} 必须落第三档`);
  }
});

test('renderLanguageToken：字符串含占位符 ⇒ 按 locale 三档替换（多处出现一起换）', () => {
  assert.equal(renderLanguageToken('请用 {{language}} 回答', 'zh-CN'), '请用 中文 回答');
  assert.equal(renderLanguageToken('Answer in {{language}}.', 'en'), 'Answer in English.');
  assert.equal(renderLanguageToken('请用 {{language}} 回答', 'fr'), '请用 跟随用户消息的语言 回答');
  assert.equal(renderLanguageToken('请用 {{language}} 回答', null), '请用 跟随用户消息的语言 回答');
  // 多处出现 ⇒ replaceAll，不是只换第一个。
  assert.equal(
    renderLanguageToken('{{language}} / {{language}} / {{language}}', 'en'),
    'English / English / English',
  );
});

test('renderLanguageToken：不含占位符 ⇒ 逐字节不变（既有提示词零影响的实现保证）', () => {
  const texts = [
    '',
    '没有任何占位符的一句普通提示词。',
    'A plain prompt that mentions {{ language }} with spaces (不是那个精确字面).',
    '半闭合 {language} 与 全闭合 {{lang}} 都不该被动',
  ];
  for (const t of texts) {
    for (const locale of ['zh-CN', 'en', null, 'fr']) {
      const out = renderLanguageToken(t, locale);
      assert.equal(out, t, `不含精确占位符时逐字节不变：${JSON.stringify(t)}`);
      assert.ok(Object.is(out, t), '快路径直接返回同一引用（连拷贝都没有）');
    }
  }
});

test('renderLanguageToken：非字符串入参原样透传（渲染点不许因非文本值而炸）', () => {
  for (const v of [null, undefined, 0, 42, NaN, true, false, {}, [], Symbol('x')]) {
    // 原样返回同一值（引用/原语都一致）；连含占位符的可能都没有，更不该抛。
    assert.ok(Object.is(renderLanguageToken(v, 'en'), v), `非字符串原样返回：${String(v)}`);
  }
});

// ==== issue #1182 缺陷 2：languageTokenWorstCase —— 每处占位符都换成最长兜底值 ====
test('languageTokenWorstCase：每处 {{language}} 都换成最长替换值（与兜底值同源，不看传入 locale）', () => {
  const worst = languageDisplayName(null); // '跟随用户消息的语言'，三档中最长的一份
  assert.ok(Buffer.byteLength(worst, 'utf8') > Buffer.byteLength('English', 'utf8'), '兜底值确实是最长替换值');
  assert.ok(Buffer.byteLength(worst, 'utf8') > Buffer.byteLength('中文', 'utf8'), '兜底值比中文长');
  // 多处一起换，且用的永远是兜底值（与 locale 无关——worst case 不关心具体语言）。
  assert.equal(languageTokenWorstCase('请用 {{language}} 回答'), `请用 ${worst} 回答`);
  assert.equal(
    languageTokenWorstCase('{{language}} / {{language}}'),
    `${worst} / ${worst}`,
  );
  // 最坏展开后字节严格变长（每处 12 字节 ⇒ 27 字节）：这就是只看原文会低估的根源。
  assert.ok(
    Buffer.byteLength(languageTokenWorstCase(LANGUAGE_TOKEN), 'utf8') > Buffer.byteLength(LANGUAGE_TOKEN, 'utf8'),
    '展开后变长',
  );
});

test('languageTokenWorstCase：不含占位符逐字节不变 / 非字符串原样透传', () => {
  for (const t of ['', '无占位符的一句提示词。', '{{ language }} 带空格的不是精确字面']) {
    const out = languageTokenWorstCase(t);
    assert.equal(out, t);
    assert.ok(Object.is(out, t), '不含精确占位符 ⇒ 同一引用返回');
  }
  for (const v of [null, undefined, 0, 42, true, {}, [], Symbol('x')]) {
    assert.ok(Object.is(languageTokenWorstCase(v), v), `非字符串原样返回：${String(v)}`);
  }
});
