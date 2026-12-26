// issue #1306：**接线锁**——worker 真的把 `maxRoundsCap` 传进 `config.run.reflection`。
//
// 为什么必须单独钉这一条：`runner/test/config.test.js` 只钉了常量值（`MAIN_ROUNDS_CAP_UNBOUNDED = 100_000`），
// 把那行 `maxRoundsCap: MAIN_ROUNDS_CAP_UNBOUNDED,` 从 worker.js 删掉，常量测试照样绿，而引擎会回落
// 到缺省 `maxRoundsCap = max(maxRounds, 256)` ⇒ 256 轮硬顶静默回潮（erix-agent 0.40.0 的
// `orchestrator.js:2265-2279`：`maxExtensions = max(1, ceil((maxRoundsCap - maxRounds) / extensionStep))`）。
//
// 手法照抄 `runner/test/judge-done-advisory.test.js` 的 `workerAdvisoryFlag()`（读 worker.js 源码抠
// **真传给 runToolLoop 的** reflection 块，不在测试里另抄字面量）；差别只在于这里做花括号配对，
// 因为 reflection 块里有 `{...}` 展开，`[^}]*` 那种正则会提前截断。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MAIN_ROUNDS_CAP_UNBOUNDED } from '../lib/config.js';

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'worker.js');

/** 抠出 worker.js 里唯一那处 `reflection: { ... }` 的完整块（花括号配对，跳过注释里的成对括号也成立）。 */
function reflectionBlock() {
  const src = fs.readFileSync(WORKER, 'utf8');
  const sites = src.match(/\breflection\s*:\s*\{/g) ?? [];
  assert.equal(sites.length, 1, `worker.js 只应有一处 reflection 传参，实际 ${sites.length} 处`);
  const start = src.search(/\breflection\s*:\s*\{/);
  let depth = 0;
  let i = start;
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  assert.ok(i < src.length, 'worker.js 的 reflection 块花括号没闭合');
  return src.slice(start, i + 1);
}

test('#1306 worker 的 reflection 块真的传 maxRoundsCap: MAIN_ROUNDS_CAP_UNBOUNDED', () => {
  const block = reflectionBlock();
  assert.match(block, /\bmaxRoundsCap\s*:\s*MAIN_ROUNDS_CAP_UNBOUNDED\b/,
    'worker.js 的 reflection 块必须传 `maxRoundsCap: MAIN_ROUNDS_CAP_UNBOUNDED`'
    + ' —— 删了它引擎回落到缺省 cap `max(maxRounds, 256)`，256 轮硬顶静默回潮');
});

test('#1306 传的那个哨兵值与 runner/lib/config.js 的常量同源（100000，正安全整数）', () => {
  assert.equal(MAIN_ROUNDS_CAP_UNBOUNDED, 100_000);
  assert.ok(Number.isSafeInteger(MAIN_ROUNDS_CAP_UNBOUNDED) && MAIN_ROUNDS_CAP_UNBOUNDED > 0);
});
