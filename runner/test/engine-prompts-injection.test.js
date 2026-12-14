// issue #1177 片 B（判据 · worker 侧）：`startRun` 必须把 `engine_prompts` 注入两处引擎 config：
//   · `config.run.reflection.judgePrompt`        ← `engine_prompts.judge`（非空才写该键）
//   · `config.folding.context.summarizerPrompt`  ← `engine_prompts.summarizer`（非空才写该键）
// 手法照 `engine-locale-knobs.test.js` 的先例：对 worker.js 源码做锁（那两处 config 字面量在巨型函数内部，
// 端到端不便喂桩）。钉的是「三元展开形式 + 唯一来源 + 未配置键不出现 + 用解构不用点号直取」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const src = fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');

function reflectionLiteral() {
  const at = src.indexOf('reflection: {');
  assert.ok(at > 0, '前提：找得到 reflection 块');
  return src.slice(at, src.indexOf('},', at));
}
function contextBlock() {
  const m = src.match(/\/\* #392:context-strategy:start \*\/([\s\S]*?)\/\* #392:context-strategy:end \*\//);
  assert.ok(m, '前提：找得到 #392:context-strategy 标记区间');
  return m[1];
}

test('#1177B-worker-1 取值用解构，不用 msg.engine_prompts 点号直取（agents-md 点号源码锁）', () => {
  assert.match(src, /const \{ engine_prompts: enginePromptsIn \} = msg \?\? \{\};/,
    '必须解构取值（同 agents_md 那一处），点号直取会被 agents-md.test.js 的源码锁误判');
  assert.equal(/msg\.engine_prompts/.test(src), false, '不许出现 msg.engine_prompts 点号直取');
});

test('#1177B-worker-2 reflection 三元展开 judgePrompt，唯一来源是 engineJudgePrompt', () => {
  const refl = reflectionLiteral();
  assert.match(refl, /\.\.\.\(engineJudgePrompt \? \{ judgePrompt: engineJudgePrompt \} : \{\}\)/,
    'config.run.reflection 必须三元展开 judgePrompt —— 删掉这行判官提示词就永远是引擎内置');
  assert.equal(/judgePrompt: ['"]/.test(src), false, '不许手写字面 judgePrompt（唯一来源是 engine_prompts）');
  assert.equal(/judgePrompt:\s*undefined/.test(src), false, '不许写 judgePrompt: undefined');
});

test('#1177B-worker-3 context 三元展开 summarizerPrompt，且带 typeof 守卫（不破 K1/B1 三键 deepEqual）', () => {
  const blk = contextBlock();
  assert.match(blk, /typeof engineSummarizerPrompt !== 'undefined' && engineSummarizerPrompt/,
    'context 块被 new Function 求值 ⇒ engineSummarizerPrompt 必须 typeof 守卫（否则测试路径 ReferenceError）');
  assert.match(blk, /\{ summarizerPrompt: engineSummarizerPrompt \}/,
    'config.folding.context 必须三元展开 summarizerPrompt');
  assert.equal(/summarizerPrompt: ['"]/.test(src), false, '不许手写字面 summarizerPrompt');
  assert.equal(/summarizerPrompt:\s*undefined/.test(src), false, '不许写 summarizerPrompt: undefined');
});

test('#1177B-worker-4 派生量只在非空纯对象时非 undefined（未配置 ⇒ 两键都不出现）', () => {
  assert.match(src, /const engineJudgePrompt = enginePromptsIn && nonEmptyPlainObj\(enginePromptsIn\.judge\)/,
    'engineJudgePrompt 只在 judge 是非空纯对象时才非 undefined');
  assert.match(src, /const engineSummarizerPrompt = enginePromptsIn && nonEmptyPlainObj\(enginePromptsIn\.summarizer\)/,
    'engineSummarizerPrompt 只在 summarizer 是非空纯对象时才非 undefined');
  // 复刻 worker 里的判据，钉「空对象 / 数组 / 非对象 ⇒ undefined ⇒ 键不出现」。
  const nonEmptyPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
    && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
    && Object.keys(v).length > 0;
  assert.equal(nonEmptyPlainObj({ system: 'x' }), true);
  for (const bad of [{}, [], 'x', 0, null, undefined]) {
    assert.equal(nonEmptyPlainObj(bad), false, `${JSON.stringify(bad)} 不该被判为非空纯对象`);
  }
});
