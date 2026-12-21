// issue #1206：`tool_call_delta` 载荷字段名不匹配。
//
// 引擎 fragment 形状（erix-agent 0.39.0）：`{ index, id?, name?, argumentsDelta?, toolCallKey? }`，
// 本站契约（docs/api/portal.md §5.3 第 11 行 + 前端 `case 'tool_call_delta'`）读的是
// `tool_call_id` / `name?` / `arguments_delta`。`onToolCall` 原样转发 ⇒ 前端 `d.tool_call_id`
// 恒 undefined、流式工具卡参数从未渲染。这里钉死 `toolCallDeltaPayload` 的输出形状与
// 「onToolCall 必须走它」的源码锁。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toolCallDeltaPayload } from '../worker.js';

const RUNNER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKER_SRC = fs.readFileSync(path.join(RUNNER_DIR, 'worker.js'), 'utf8');

test('A: 完整 fragment ⇒ 契约三键，无 camelCase / index / toolCallKey', () => {
  const out = toolCallDeltaPayload({
    index: 0,
    id: 'c1',
    name: 'readFile',
    argumentsDelta: '{"pa',
    toolCallKey: 'k',
  });
  assert.deepEqual(out, { tool_call_id: 'c1', name: 'readFile', arguments_delta: '{"pa' });
  // 钉死：不得出现 camelCase 键与引擎内部键
  assert.deepEqual(Object.keys(out).sort(), ['arguments_delta', 'name', 'tool_call_id']);
});

test('B: 后续分片 name 缺席 ⇒ 不写 name 键', () => {
  const out = toolCallDeltaPayload({ index: 0, id: 'c1', argumentsDelta: 'th"}' });
  assert.deepEqual(out, { tool_call_id: 'c1', arguments_delta: 'th"}' });
  assert.equal('name' in out, false);
});

test('C: 空串/非字符串不写键；非普通对象 ⇒ null；只有 index ⇒ {}（空对象 ⇒ onToolCall 不发）', () => {
  assert.deepEqual(toolCallDeltaPayload({ id: '', name: '', argumentsDelta: '' }), {});
  assert.deepEqual(toolCallDeltaPayload({ id: 42, name: null, argumentsDelta: { a: 1 } }), {});
  assert.deepEqual(toolCallDeltaPayload({ index: 3 }), {});
  // 空对象约定：`onToolCall` 见 `Object.keys(payload).length === 0` ⇒ 不 emit（避免推空帧）
  assert.equal(toolCallDeltaPayload(null), null);
  assert.equal(toolCallDeltaPayload([{ id: 'c1' }]), null);
  assert.equal(toolCallDeltaPayload('c1'), null);
  assert.equal(toolCallDeltaPayload(undefined), null);
});

test('D: 源码锁——onToolCall 走 toolCallDeltaPayload，不再原样转发 fragment', () => {
  const at = WORKER_SRC.indexOf('onToolCall:');
  assert.notEqual(at, -1, 'worker.js 里找不到 onToolCall:');
  const end = WORKER_SRC.indexOf('onJudge:', at);
  assert.notEqual(end, -1, 'worker.js 里找不到 onToolCall 之后的 onJudge:');
  const block = WORKER_SRC.slice(at, end);
  assert.match(block, /toolCallDeltaPayload\s*\(\s*fragment\s*\)/);
  assert.match(block, /emitEvent\(\s*['"]tool_call_delta['"]\s*,\s*payload\s*\)/);
  assert.match(block, /Object\.keys\(\s*payload\s*\)\.length\s*>\s*0/);
  // 全文件不得再有原样转发形态
  assert.doesNotMatch(WORKER_SRC, /emitEvent\(\s*['"]tool_call_delta['"]\s*,\s*fragment\s*\)/);
});
