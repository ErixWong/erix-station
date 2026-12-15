// issue #1177 片 B（判据 · agentd 侧）：`runStart` 字面量白名单必须把 `run.engine_prompts` **透传**下去。
//
// 手法照 `agentd-perrun-knobs.test.js#693-5`：`runStart` 是巨型函数内部的**字面量白名单**，
// 漏一个字段整条链路就在最后一米静默断开。engine_prompts 是内联展开（不像 perRunKnobs 抽成了函数），
// 所以「删这行必红」的唯一防线是**源码锁**：断言字面量里真的写了带非空对象守卫的 engine_prompts 展开。
// 行为镜像部分（复刻同一判据）只为说明意图：非空对象才带，空对象/数组/非对象/缺失一律不带。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

function runStartLiteral() {
  const src = fs.readFileSync(new URL('../agentd.js', import.meta.url), 'utf8');
  const at = src.indexOf('const runStart = {');
  assert.ok(at > 0, '前提：找得到 runStart 字面量');
  return src.slice(at, src.indexOf('\n  };', at));
}

// agentd 里那条守卫（逐字复刻，改逻辑就改这里 + agentd.js，两处一起红/绿）。
function enginePromptsFrom(run) {
  return run.engine_prompts && typeof run.engine_prompts === 'object' && !Array.isArray(run.engine_prompts)
    && Object.keys(run.engine_prompts).length > 0
    ? { engine_prompts: run.engine_prompts }
    : {};
}

test('#1177B-agentd-1 组装点守卫：runStart 字面量里必须内联展开 engine_prompts（删这行必红）', () => {
  const literal = runStartLiteral();
  assert.match(literal, /engine_prompts:\s*run\.engine_prompts/,
    'engine_prompts 必须在 runStart 白名单里透传，否则 ticket 的引擎提示词永远进不了 worker');
  // 必须带「是非空对象才带」的守卫（与 agents_md 那一条同纪律：空 ⇒ 整个键不出现）。
  assert.match(literal, /Object\.keys\(run\.engine_prompts\)\.length\s*>\s*0/,
    '空对象必须被剔掉 ⇒ 不能无条件透传');
  assert.match(literal, /!Array\.isArray\(run\.engine_prompts\)/,
    '数组形态的脏值不能当对象透传');
});

test('#1177B-agentd-2 行为镜像：非空对象才带，空对象/数组/非对象/缺失一律不带', () => {
  const judge = { judge: { system: 'S' } };
  assert.deepEqual(enginePromptsFrom({ engine_prompts: judge }), { engine_prompts: judge }, '非空对象带下去');
  for (const bad of [{}, [], 'x', 42, null, undefined]) {
    assert.deepEqual(enginePromptsFrom({ engine_prompts: bad }), {},
      `${JSON.stringify(bad)} ⇒ 不带（整个键不出现）`);
  }
  assert.deepEqual(enginePromptsFrom({}), {}, '缺失 ⇒ 不带（旧 portal）');
});
