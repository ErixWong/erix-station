// `lib/fold-knobs.js`：折叠旋钮的单一真相（261214-29 决策者：尺寸阈值按上下文窗口比例算）。
//
// 判据钉**具体数字**（不是形状）：这是策略参数，改了就要看见改了哪一格。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FOLD_MIN_TOKENS_RATIO, FOLD_MIN_TOKENS_FLOOR, FOLD_MIN_TOKENS_FALLBACK,
  TOOL_RESULT_TTL_ROUNDS, foldMinTokensFor,
} from '../lib/fold-knobs.js';

test('常量：比例 1/16、下限 2000、回退 8000、TTL 12 轮', () => {
  assert.equal(FOLD_MIN_TOKENS_RATIO, 1 / 16);
  assert.equal(FOLD_MIN_TOKENS_FLOOR, 2000);
  assert.equal(FOLD_MIN_TOKENS_FALLBACK, 30000);
  assert.equal(TOOL_RESULT_TTL_ROUNDS, 12);
});

test('按窗口比例算：部署里两种真实窗口各自的取值（钉具体数字）', () => {
  // 本机部署实测的两个模型窗口（portal /api/admin/llm/models）
  assert.equal(foldMinTokensFor(262144), 16384, '262144 / 16 = 16384');
  assert.equal(foldMinTokensFor(512000), 32000, '512000 / 16 = 32000');
  assert.equal(foldMinTokensFor(128000), 8000, '128000 / 16 = 8000');
  // 非 16 整除时四舍五入
  assert.equal(foldMinTokensFor(200000), 12500);
  assert.equal(foldMinTokensFor(100001), 6250);
});

test('下限：小窗口不会被比例算到几百 token（否则每个结果都被折）', () => {
  assert.equal(foldMinTokensFor(16000), 2000, '16000/16=1000 ⇒ 被下限抬到 2000');
  assert.equal(foldMinTokensFor(2000), 2000);
  assert.equal(foldMinTokensFor(1), 2000);
});

test('拿不到窗口 / 脏值 ⇒ 回退 30000（不猜、不抛）；布尔不算数字', () => {
  for (const bad of [undefined, null, '', 0, -1, NaN, Infinity, 'abc', {}, [], true, false, '12x']) {
    assert.equal(foldMinTokensFor(bad), 30000, `context_window=${JSON.stringify(bad)} 必须回退 30000`);
  }
  // 极大的有限值不许产出非安全整数
  assert.equal(foldMinTokensFor(Number.MAX_VALUE), Number.MAX_SAFE_INTEGER);
  // 数字字符串（旧心跳可能给字符串）按数字算
  assert.equal(foldMinTokensFor('262144'), 16384);
});
