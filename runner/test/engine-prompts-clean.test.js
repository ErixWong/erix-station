// issue #1182 缺陷 1(c)：派生 engineJudgePrompt / engineSummarizerPrompt 时剔掉空白键。
// 判据：非字符串或 trim 后为空的键被剔；剔完为空 ⇒ undefined；非空纯对象逐字节保留。
import test from 'node:test';
import assert from 'node:assert/strict';

import { pruneBlankPromptKeys } from '../lib/engine-prompts-clean.js';

test('#1182-C1 剔掉 trim 后为空的键，保留真实值（逐字节照搬，不做 trim）', () => {
  assert.deepEqual(
    pruneBlankPromptKeys({ system: '   ', intro: '真实值', appendix: '\n\t ' }),
    { intro: '真实值' },
    '只留 trim 后非空的键',
  );
  assert.deepEqual(
    pruneBlankPromptKeys({ system: ' 带前后空白的值 ' }),
    { system: ' 带前后空白的值 ' },
    '保留下来的值不 trim（只决定进不进）',
  );
});

test('#1182-C2 剔完为空 ⇒ undefined（与「未配置 / 旧 portal」逐字节同形）', () => {
  assert.equal(pruneBlankPromptKeys({ system: '   ', intro: '\n' }), undefined);
  assert.equal(pruneBlankPromptKeys({}), undefined, '空对象 ⇒ undefined');
});

test('#1182-C3 非字符串值 / 非纯对象 ⇒ 不产出该键 / undefined', () => {
  assert.deepEqual(pruneBlankPromptKeys({ system: 'ok', n: 42, o: {}, arr: ['x'], nul: null }), { system: 'ok' });
  assert.equal(pruneBlankPromptKeys(undefined), undefined);
  assert.equal(pruneBlankPromptKeys(null), undefined);
  assert.equal(pruneBlankPromptKeys('a string'), undefined, '字符串不是纯对象 ⇒ undefined');
  assert.equal(pruneBlankPromptKeys(['x']), undefined, '数组不是纯对象 ⇒ undefined');
});
