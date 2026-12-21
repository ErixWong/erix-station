// issue #1206：`tool_call_delta` 载荷字段名不匹配。
//
// 引擎 fragment 形状（erix-agent 0.39.0）：`{ index, id?, name?, argumentsDelta?, toolCallKey? }`，
// 本站契约（docs/api/portal.md §5.3 第 11 行 + 前端 `case 'tool_call_delta'`）读的是
// `tool_call_id` / `name?` / `arguments_delta`。`onToolCall` 原样转发 ⇒ 前端 `d.tool_call_id`
// 恒 undefined、流式工具卡参数从未渲染。这里钉死 `toolCallDeltaPayload` 的输出形状、
// `createToolCallDeltaNormalizer` 的首帧规则，以及「onToolCall 必须走它」的源码锁。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toolCallDeltaPayload, createToolCallDeltaNormalizer } from '../worker.js';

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

test('B: 后续分片 name 缺席 ⇒ 不写 name 键，arguments_delta 照旧', () => {
  const out = toolCallDeltaPayload({ index: 0, id: 'c1', argumentsDelta: 'th"}' });
  assert.deepEqual(out, { tool_call_id: 'c1', arguments_delta: 'th"}' });
  assert.equal('name' in out, false);
});

test('C: 契约必需键与空值口径——无 id ⇒ null；缺参数给空串；非字符串/空名不写键', () => {
  // 契约把 arguments_delta 列为必需字符串 ⇒ 首帧只有 id+name 时给空串（合法载荷，名字能落进卡片）
  assert.deepEqual(toolCallDeltaPayload({ index: 0, id: 'c1', name: 'readFile' }),
    { tool_call_id: 'c1', name: 'readFile', arguments_delta: '' });
  // 非字符串参数 ⇒ 空串，不把对象/数字带进载荷
  assert.deepEqual(toolCallDeltaPayload({ id: 'c1', argumentsDelta: { a: 1 } }),
    { tool_call_id: 'c1', arguments_delta: '' });
  // 空名 / 非字符串名 ⇒ 不写 name 键
  assert.deepEqual(toolCallDeltaPayload({ id: 'c1', name: '', argumentsDelta: 'x' }),
    { tool_call_id: 'c1', arguments_delta: 'x' });
  assert.deepEqual(toolCallDeltaPayload({ id: 'c1', name: 42, argumentsDelta: 'x' }),
    { tool_call_id: 'c1', arguments_delta: 'x' });
  // 契约把 tool_call_id 列为必需字符串 ⇒ 没 id / 空 id / 非字符串 id 一律 null（前端本来也忽略无 id 帧）
  assert.equal(toolCallDeltaPayload({ index: 0, argumentsDelta: '{"x' }), null);
  assert.equal(toolCallDeltaPayload({ index: 0, name: 'edit' }), null);
  assert.equal(toolCallDeltaPayload({ id: '', argumentsDelta: 'x' }), null);
  assert.equal(toolCallDeltaPayload({ id: 42, argumentsDelta: 'x' }), null);
  assert.equal(toolCallDeltaPayload({ index: 3 }), null);
  // 非普通对象 ⇒ null
  assert.equal(toolCallDeltaPayload(null), null);
  assert.equal(toolCallDeltaPayload([{ id: 'c1' }]), null);
  assert.equal(toolCallDeltaPayload('c1'), null);
  assert.equal(toolCallDeltaPayload(undefined), null);
});

test('D: 规范化器的首帧规则——标准流照发；name 迟到先不发（防空名字首写冻结）；无 name 永不开卡', () => {
  // 标准 OpenAI 兼容流：首帧 id+name+空参数 ⇒ 照发；后续片（无 name）照发；无 id 片不发
  const norm = createToolCallDeltaNormalizer();
  assert.deepEqual(norm({ index: 0, id: 'c1', name: 'readFile', argumentsDelta: '' }),
    { tool_call_id: 'c1', name: 'readFile', arguments_delta: '' });
  assert.deepEqual(norm({ index: 0, id: 'c1', argumentsDelta: '{"pa' }),
    { tool_call_id: 'c1', arguments_delta: '{"pa' });
  assert.equal(norm({ index: 0, argumentsDelta: 'x' }), null);

  // name 迟到：先到的无 name 片不发（没有卡可落），带 name 的那片开卡，之后照发
  const late = createToolCallDeltaNormalizer();
  assert.equal(late({ index: 0, id: 'c2', argumentsDelta: '{"x' }), null);
  assert.deepEqual(late({ index: 0, id: 'c2', name: 'edit', argumentsDelta: ':1' }),
    { tool_call_id: 'c2', name: 'edit', arguments_delta: ':1' });
  assert.deepEqual(late({ index: 0, id: 'c2', argumentsDelta: '}' }),
    { tool_call_id: 'c2', arguments_delta: '}' });

  // name 永不出现：整条流一帧都不发（卡片由 tool_use 建成）
  const nameless = createToolCallDeltaNormalizer();
  assert.equal(nameless({ index: 0, id: 'c3', argumentsDelta: '{"a"' }), null);
  assert.equal(nameless({ index: 0, id: 'c3', argumentsDelta: ':1}' }), null);

  // 每个规范化器实例状态独立（不能把上一个 run 的 opened 带进来）
  const fresh = createToolCallDeltaNormalizer();
  assert.equal(fresh({ index: 0, id: 'c1', argumentsDelta: '{"y' }), null);
});

test('E: 源码锁——onToolCall 走 normalizeToolCallDelta，不再原样转发 fragment', () => {
  const at = WORKER_SRC.indexOf('onToolCall:');
  assert.notEqual(at, -1, 'worker.js 里找不到 onToolCall:');
  const end = WORKER_SRC.indexOf('onJudge:', at);
  assert.notEqual(end, -1, 'worker.js 里找不到 onToolCall 之后的 onJudge:');
  const block = WORKER_SRC.slice(at, end);
  assert.match(block, /normalizeToolCallDelta\s*\(\s*fragment\s*\)/);
  assert.match(block, /emitEvent\(\s*['"]tool_call_delta['"]\s*,\s*payload\s*\)/);
  // 全文件不得再有原样转发形态
  assert.doesNotMatch(WORKER_SRC, /emitEvent\(\s*['"]tool_call_delta['"]\s*,\s*fragment\s*\)/);
  // 规范化器每 run 建一次，且建在 runToolLoop 之前（函数声明提升 ⇒ 声明位置在文件末尾也安全）
  const make = WORKER_SRC.indexOf('const normalizeToolCallDelta = createToolCallDeltaNormalizer();');
  const loop = WORKER_SRC.indexOf('await runToolLoop({');
  assert.notEqual(make, -1, 'worker.js 里找不到 createToolCallDeltaNormalizer() 的调用');
  assert.notEqual(loop, -1, 'worker.js 里找不到 await runToolLoop({');
  assert.ok(make < loop, '规范化器必须在 runToolLoop 之前建好（onToolCall 回调要用它）');
});
