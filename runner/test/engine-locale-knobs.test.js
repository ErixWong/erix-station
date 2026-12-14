// issue #1177 第二片（runner 侧）：`users.locale` ⇒ **引擎两个语言叶子**的判据文件。
//
// 这片要钉的是两件事，缺一不可：
//   ① 纯函数 `engineLocaleKnobs` 的三档取值（`en` / `zh-CN` / 未设·脏值）；
//   ② `worker.js` 里**真的**把这两个键展开进了 `config.run` 与 `config.run.reflection`。
//
// 为什么 ② 必须有（前例：`agentd-perrun-knobs.test.js` 的 #693-5）：① 测的是被测函数本身，
//   而历史上的真机事故全部死在**组装点漏一行**上（`runStart` 白名单没带 `max_rounds`、
//   `perRunKnobs` 没带 `locale` ⇒ 整条链路静默无效，函数单测全绿）。删掉 worker.js 里那两行展开，
//   ① 照样全绿，只有 ② 会红。
//
// 跑法：`node --test runner/test/engine-locale-knobs.test.js`（零依赖，不 fork、不打 DB）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { engineLocaleKnobs } from '../lib/engine-locale-knobs.js';

// ────────────── ① 纯函数三档 ──────────────

test('#1177-1 en ⇒ controlTextLanguage="en" + judgeOutputLanguage="English"', () => {
  assert.deepEqual(engineLocaleKnobs('en'), { controlTextLanguage: 'en', judgeOutputLanguage: 'English' });
});

test('#1177-2 zh-CN ⇒ controlTextLanguage="zh" + judgeOutputLanguage="中文"', () => {
  assert.deepEqual(engineLocaleKnobs('zh-CN'), { controlTextLanguage: 'zh', judgeOutputLanguage: '中文' });
});

test('#1177-3 两个叶子的取值**不同**是刻意的（白名单 vs 逐字写进提示词的语言名）', () => {
  const zh = engineLocaleKnobs('zh-CN');
  const en = engineLocaleKnobs('en');
  // `controlTextLanguage` 只认 "auto"|"zh"|"en"（引擎 orchestrator 校，非法值 = 启动期 TypeError）；
  // `judgeOutputLanguage` 是「必须使用 <value> 书写」里的 <value> ⇒ 要可读语言名。
  assert.equal(new Set(['auto', 'zh', 'en']).has(zh.controlTextLanguage), true, '控制文案必须落在引擎白名单内');
  assert.equal(new Set(['auto', 'zh', 'en']).has(en.controlTextLanguage), true);
  assert.notEqual(zh.judgeOutputLanguage, zh.controlTextLanguage, '判官语言要的是语言名，不是语言码');
  assert.equal(zh.judgeOutputLanguage, '中文');
  assert.equal(en.judgeOutputLanguage, 'English');
});

test('#1177-4 未设 / 脏值 ⇒ {}：两个键**都不出现**（不是 `key: undefined`）', () => {
  for (const v of [undefined, null, '', 'fr', 'ZH-cn', 'cn', 'zh_CN', 0, 42, {}, [], ['en']]) {
    const knobs = engineLocaleKnobs(v);
    assert.deepEqual(knobs, {}, `locale=${JSON.stringify(v)} 必须原样返回 {}`);
    assert.equal('controlTextLanguage' in knobs, false,
      `locale=${JSON.stringify(v)}：键必须**不存在**，否则 config.run 会多出一个显式空值的键`);
    assert.equal('judgeOutputLanguage' in knobs, false, `locale=${JSON.stringify(v)}：reflection 同理`);
  }
});

test('#1177-5 白名单严格收：任何输入下，出现的 controlTextLanguage 只能是 zh/en', () => {
  // 脏值一旦被当成合法语言递进构造函数，run 会在**启动期**抛 TypeError（不是静默降级）。
  for (const v of ['en', 'zh-CN', 'fr', 'ZH-CN', 'en-GB', 'zh-TW', undefined, null, 42]) {
    const v2 = engineLocaleKnobs(v).controlTextLanguage;
    if (v2 !== undefined) assert.ok(v2 === 'zh' || v2 === 'en', `非法值进了引擎白名单：${v2}`);
  }
});

// ────────────── ② 源码级守卫：worker.js 的组装点 ──────────────

function workerSrc() {
  return fs.readFileSync(new URL('../worker.js', import.meta.url), 'utf8');
}

test('#1177-6 组装点守卫：config.run / config.run.reflection 里真的展开了这两个键', () => {
  const src = workerSrc();
  // 前提：env 被喂进了纯函数（否则下面的展开永远拿到 {}，等于整片静默无效）。
  assert.match(src, /const LOCALE_KNOBS = engineLocaleKnobs\(RUN_LOCALE\);/,
    '必须有「env RUN_LOCALE → engineLocaleKnobs」这一步；删掉它两个叶子永远缺席');

  const at = src.indexOf('\n        run: {');
  assert.ok(at > 0, '前提：找得到 config.run 字面量');
  const literal = src.slice(at, src.indexOf('\n        },', at));
  assert.ok(literal.includes('reflection: {'), '切片必须覆盖到 reflection（否则这条锁在量一个空段）');

  assert.match(literal, /\.\.\.\(LOCALE_KNOBS\.controlTextLanguage !== undefined \? \{ controlTextLanguage: LOCALE_KNOBS\.controlTextLanguage \} : \{\}\)/,
    'config.run 必须三元展开 controlTextLanguage —— 删掉这行就是「locale 设了但引擎仍按 auto 写控制文案」');
  assert.match(literal, /\.\.\.\(LOCALE_KNOBS\.judgeOutputLanguage !== undefined \? \{ judgeOutputLanguage: LOCALE_KNOBS\.judgeOutputLanguage \} : \{\}\)/,
    'config.run.reflection 必须三元展开 judgeOutputLanguage —— 删掉这行判官建议就永远是引擎缺省语言');

  // 不许「自己再抄一遍」字面值（那样 ① 的用例就白测了），也不许写 `key: undefined` 这种键。
  // ⚠ 只看**代码**：先把整行注释剔掉再查——上面的接线说明里就得提这两个名字，拿散文当判据会自己抓自己。
  const code = literal.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  for (const bad of [/controlTextLanguage: ['"]/, /judgeOutputLanguage: ['"]/,
    /controlTextLanguage: undefined/, /judgeOutputLanguage: undefined/]) {
    assert.equal(bad.test(code), false, `字面量里出现了 ${bad}：唯一来源必须是 LOCALE_KNOBS 的展开`);
  }
});

test('#1177-7 worker.js 里 LOCALE_KNOBS 的两个键各只出现一次展开（不许两处各写一份）', () => {
  const src = workerSrc();
  const count = (re) => (src.match(re) || []).length;
  assert.equal(count(/LOCALE_KNOBS\.controlTextLanguage/g), 2, '一处判断 + 一处取值，多出来就是又抄了一份');
  assert.equal(count(/LOCALE_KNOBS\.judgeOutputLanguage/g), 2);
});
