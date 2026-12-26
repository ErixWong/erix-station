// runner/lib/config.js 纯函数单测（issue #84 P5 后续：maxRounds env 化）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMaxRounds, MAIN_ROUNDS_CAP_UNBOUNDED } from '../lib/config.js';

test('parseMaxRounds：合法值透传', () => {
  assert.equal(parseMaxRounds('16'), 16);
  assert.equal(parseMaxRounds('8'), 8);
  assert.equal(parseMaxRounds('1'), 1);
  assert.equal(parseMaxRounds('200'), 200);
});

test('parseMaxRounds：非法/越界/缺省 → 默认 16', () => {
  for (const bad of [undefined, null, '', 'abc', '16.5', '0', '-3', '201', '1e3', ' 16 ']) {
    assert.equal(parseMaxRounds(bad), 16, `应回退默认：${JSON.stringify(bad)}`);
  }
});

test('parseMaxRounds：边界可注入', () => {
  assert.equal(parseMaxRounds(undefined, { defaultValue: 8 }), 8);
  assert.equal(parseMaxRounds('999', { max: 100 }), 16);
  assert.equal(parseMaxRounds('64', { max: 100 }), 64);
});

// issue #1306：对话型主 run 不设轮数硬顶。erix-agent 0.40.0 起 `maxExtensions` 是**派生值**
// `max(1, ceil((maxRoundsCap - maxRounds) / extensionStep))`，而 `reflection.maxRoundsCap` 不传时
// 引擎缺省 `max(maxRounds, 256)` ⇒ 这个哨兵值是「256 轮硬顶」消失的唯一理由，钉住具体数值：
// 改小它就是把硬顶换回来（与 `runner/lib/delegation.js:44` 的 `CHILD_ROUNDS_UNBOUNDED` 同口径）。
test('#1306 MAIN_ROUNDS_CAP_UNBOUNDED 是 100000（主 run 轮数硬顶的哨兵值）', () => {
  assert.equal(MAIN_ROUNDS_CAP_UNBOUNDED, 100_000);
  // 引擎只收正安全整数（`orchestrator.js:2265-2267`），非安全整数会静默回落缺省 256。
  assert.ok(Number.isSafeInteger(MAIN_ROUNDS_CAP_UNBOUNDED) && MAIN_ROUNDS_CAP_UNBOUNDED > 0,
    '必须是正安全整数，否则引擎当它没给，256 轮硬顶静默回潮');
});
