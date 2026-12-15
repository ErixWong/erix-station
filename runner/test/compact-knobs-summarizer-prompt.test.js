// issue #1177 片 B（判据 · compact-knobs 侧）：`summarizerPrompt` 已进白名单，且形状校验与引擎
// `assembly-validators.js:212-231` 同口径——必须纯对象；键只许 `system`/`promptGuide`；值必须非空字符串；
// 合法缺省（两键都不给 / 空对象）不报错。直接调导出的 `collectCompactContextProblems` / `assertCompactContext`。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COMPACT_CONTEXT_KEYS,
  collectCompactContextProblems,
  assertCompactContext,
} from '../lib/compact-knobs.js';

test('#1177B-knobs-1 summarizerPrompt 已进 COMPACT_CONTEXT_KEYS 白名单（否则被当非法键抛）', () => {
  assert.ok(COMPACT_CONTEXT_KEYS.includes('summarizerPrompt'),
    '不补白名单 ⇒ assertCompactContext 抛 unknown context option ⇒ 整条下发通道哑');
});

test('#1177B-knobs-2 合法形状通过：两键 / 单键 / 空对象', () => {
  assert.deepEqual(collectCompactContextProblems({ summarizerPrompt: { system: 'S', promptGuide: 'G' } }), []);
  assert.deepEqual(collectCompactContextProblems({ summarizerPrompt: { system: 'S' } }), []);
  assert.deepEqual(collectCompactContextProblems({ summarizerPrompt: { promptGuide: 'G' } }), []);
  assert.deepEqual(collectCompactContextProblems({ summarizerPrompt: {} }), [],
    '空对象是合法缺省（两键都不给）');
  assert.doesNotThrow(() => assertCompactContext({ summarizerPrompt: { system: 'S', promptGuide: 'G' } }));
});

test('#1177B-knobs-3 未知键被拒（给出可读 problem）', () => {
  const problems = collectCompactContextProblems({ summarizerPrompt: { system: 'S', foo: 'F' } });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^summarizerPrompt\.foo is not accepted \(accepted: system, promptGuide\)/);
});

test('#1177B-knobs-4 值非字符串 / 空串 / 纯空白 ⇒ 非空字符串校验被拒', () => {
  for (const bad of ['', '   ', 42, null, {}, ['x']]) {
    const problems = collectCompactContextProblems({ summarizerPrompt: { system: bad } });
    assert.equal(problems.length, 1, `值 ${JSON.stringify(bad)} 应恰有一条 problem`);
    assert.match(problems[0], /^summarizerPrompt\.system must be a non-empty string/);
  }
});

test('#1177B-knobs-5 非纯对象 ⇒ plain object 校验被拒', () => {
  for (const bad of [null, 'x', 42, ['x'], []]) {
    const problems = collectCompactContextProblems({ summarizerPrompt: bad });
    assert.deepEqual(problems, ['summarizerPrompt must be a plain object'],
      `${JSON.stringify(bad)} 应判为非纯对象`);
  }
  // 自定义原型的对象也算非纯对象（同引擎口径：proto 必须是 Object.prototype 或 null）。
  assert.deepEqual(
    collectCompactContextProblems({ summarizerPrompt: Object.create({ system: 'x' }) }),
    ['summarizerPrompt must be a plain object']);
  // 原型为 null 的纯对象是允许的。
  const bare = Object.create(null);
  bare.system = 'S';
  assert.deepEqual(collectCompactContextProblems({ summarizerPrompt: bare }), []);
});

test('#1177B-knobs-6 assertCompactContext 抛错文案带上 problem（invalid compaction context: …）', () => {
  assert.throws(
    () => assertCompactContext({ summarizerPrompt: { system: '' } }),
    (err) => err instanceof TypeError && /invalid compaction context: .*summarizerPrompt\.system must be a non-empty string/.test(err.message),
  );
  assert.throws(
    () => assertCompactContext({ summarizerPrompt: 'nope' }),
    /invalid compaction context: summarizerPrompt must be a plain object/,
  );
});
