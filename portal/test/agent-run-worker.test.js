// portal/test/agent-run-worker.test.js —— Worker 脚本侧单测（issue #1362 切片 3a 评审返修）。
//
// 覆盖评审 Coverage 点：真 worker_threads 之前没被测到。这里两部分：
//   ① Worker 侧纯函数（mapLoopEvent / toolCallDeltaPayload）——portal 不能 import runner，这是镜像实现，
//      必须钉住映射口径（缺值不伪装 0/''、tool_result 只读 erix.durationMs、tool_call_delta 契约三键）。
//   ② 真 worker_threads 冒烟：起真 Worker，provider 配置非法 ⇒ createAgentProvider/createOpenAIProvider
//      抛 ⇒ 脚本 main() 的 provider try/catch 报 {type:'terminal',status:'failed'} 并退出（不真调 LLM）。
//      这验证：worker 脚本可加载、workerData 解构、config.run 接线、异常→终态→退出这条路径都通。
import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

import { mapLoopEvent, toolCallDeltaPayload } from '../src/agent-run-worker.js';

// ── ① 纯函数映射口径 ────────────────────────────────────────────────────────────────
test('mapLoopEvent：round_start/round_end/usage 契约字段与缺值口径', () => {
  assert.deepEqual(mapLoopEvent({ type: 'round_start', round: 3 }), { round: 3 });
  // round_end：缺 finalText/stopReason/usage ⇒ ''/null/null（不伪装）。
  assert.deepEqual(mapLoopEvent({ type: 'round_end', round: 2 }), { round: 2, final_text: '', stop_reason: null, usage: null });
  // usage：默认不带 context_window；meta.contextWindow 是正安全整数才 additive 带上。
  assert.deepEqual(mapLoopEvent({ type: 'usage', round: 1, usage: { input_tokens: 5 } }), { round: 1, usage: { input_tokens: 5 } });
  assert.deepEqual(mapLoopEvent({ type: 'usage', round: 1, usage: null }, { contextWindow: 262144 }), { round: 1, usage: null, context_window: 262144 });
  // contextWindow 非整数/<=0 ⇒ 不补（不画 0 上限假进度条）。
  assert.equal(mapLoopEvent({ type: 'usage', round: 1, usage: null }, { contextWindow: 1.5 }).context_window, undefined);
});

test('mapLoopEvent：tool_use / tool_result（duration_ms 只读 erix.durationMs，缺⇒null）', () => {
  assert.deepEqual(mapLoopEvent({ type: 'tool_use', round: 1, toolUse: { id: 'tu1', name: 'shell', input: { cmd: 'ls' } } }),
    { tool_call_id: 'tu1', round: 1, name: 'shell', input: { cmd: 'ls' } });
  const tr = mapLoopEvent({ type: 'tool_result', round: 1, toolResult: { tool_use_id: 'tu1', content: 'out', is_error: false, erix: { durationMs: 42 } } });
  assert.equal(tr.tool_call_id, 'tu1');
  assert.equal(tr.duration_ms, 42);
  assert.equal(tr.ok, true);
  // 缺 erix.durationMs ⇒ null（0.20.0 起顶层 duration 已退役，不能读它、也不能补 0）。
  assert.equal(mapLoopEvent({ type: 'tool_result', round: 1, toolResult: { tool_use_id: 'tu1' } }).duration_ms, null);
  assert.equal(mapLoopEvent({ type: 'tool_result', round: 1, toolResult: { tool_use_id: 'tu1', erix: { durationMs: 7 } } }).duration_ms, 7);
});

test('mapLoopEvent：persistence_error（runId 落 engine_run_id、stack 不透、fatal 缺字段算致命）', () => {
  const p = mapLoopEvent({ type: 'persistence_error', port: 'transcript', phase: 'append', operation: 'insert', runId: 'sess-1', fatal: true, error: { name: 'E', message: 'm', stack: 'IGNORE' }, ts: '2020' });
  assert.equal(p.engine_run_id, 'sess-1');
  assert.equal(p.error.message, 'm');
  assert.equal(p.error.stack, undefined, 'stack 不透传');
  assert.equal(p.fatal, true);
  assert.equal(mapLoopEvent({ type: 'persistence_error' }).fatal, true, 'fatal 缺字段算致命');
  assert.equal(mapLoopEvent({ type: 'persistence_error', fatal: false }).fatal, false);
});

test('mapLoopEvent：default 原样透传（judge/compaction/run_outcome 等）', () => {
  const j = { type: 'judge', round: 1, verdict: 'ok', foo: 1 };
  assert.deepEqual(mapLoopEvent(j), j);
});

test('toolCallDeltaPayload：camelCase fragment → 契约三键；无 id ⇒ null', () => {
  assert.deepEqual(toolCallDeltaPayload({ id: 'c1', name: 'shell', argumentsDelta: '{"a":' }), { tool_call_id: 'c1', arguments_delta: '{"a":', name: 'shell' });
  // 无 name 时不写 name 键；argumentsDelta 缺 ⇒ 空串（首帧只有 id+name 也合法）。
  assert.deepEqual(toolCallDeltaPayload({ id: 'c1', name: 'shell' }), { tool_call_id: 'c1', arguments_delta: '', name: 'shell' });
  // 无 id（或空串）⇒ null（不能构成契约合法载荷）。
  assert.equal(toolCallDeltaPayload({ name: 'shell', argumentsDelta: 'x' }), null);
  assert.equal(toolCallDeltaPayload({ id: '' }), null);
  assert.equal(toolCallDeltaPayload(null), null);
  assert.equal(toolCallDeltaPayload([1, 2]), null);
});

// ── ② 真 worker_threads 冒烟 ─────────────────────────────────────────────────────────
test('真 worker_threads 冒烟：provider 非法 ⇒ 脚本报 failed terminal 并退出（不真调 LLM）', async () => {
  const workerPath = fileURLToPath(new URL('../src/agent-run-worker.js', import.meta.url));
  const worker = new Worker(workerPath, {
    // provider 全空 ⇒ createAgentProvider→createOpenAIProvider 校验抛 ⇒ main() 报 failed terminal。
    workerData: { runId: 'smoke-run', sessionId: 'smoke-sess', storeKey: 'smoke-sess', provider: { baseUrl: '', apiKey: '', model: '' }, toolDeclarations: [], timeouts: {} },
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  const messages = [];
  worker.on('message', (m) => {
    messages.push(m);
    // store 代理是一问一答：主线程必须回包，否则 runToolLoop 卡在第一个 store 调用上永不退出。
    // 统一回错误：若 provider 构造未抦（走到 runToolLoop）则它因 store 报错而抛 ⇒ 同样进 failed 终态。
    if (m && m.type === 'store') worker.postMessage({ type: 'store_result', requestId: m.requestId, ok: false, error: { name: 'SmokeStop', message: 'smoke', code: 'smoke' } });
  });
  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { worker.terminate().then(() => reject(new Error('worker 未在 8s 内退出（可能卡在真 LLM 调用）'))); }, 8000);
    worker.on('exit', (code) => { clearTimeout(timer); resolve(code); });
    worker.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
  const terminal = messages.find((m) => m && m.type === 'terminal');
  assert.ok(terminal, `应收到 terminal 上报，实收：${JSON.stringify(messages)}`);
  assert.equal(terminal.runId, 'smoke-run');
  assert.equal(terminal.status, 'failed', 'provider 配置非法 / runToolLoop 无可用依赖 ⇒ failed');
  // 退出码：报完终态后退出即为成功（真实 agent-run 的 onWorkerExit 对「已 finalize 后 exit≠0」按已终态
  // 处理，不误判 worker_crashed）；此处只验「不挂死、报出终态」。0=正常退出，1=并发 store 拒绝。
  assert.ok(exitCode === 0 || exitCode === 1, `worker 应报完终态后退出（实得 exitCode=${exitCode}）`);
});
