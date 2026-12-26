// issue #1314 B1：worker 的 `ipcRequest` 与 `process.on('message')` 的**真实往返**。
// 旧 bug：三个 RESPONSE handler 先 `pendingStore.delete(req_id)` 再 `p.resolve/reject`；而 `ipcRequest`
// 的 settle 用 `if (!pendingStore.has(reqId)) return` 当守卫 ⇒ key 已被 handler 删 ⇒ 提前 return ⇒
// promise **永不 settle**（store 调用、子回包全挂）。修：settle 用一次性 `settled` 布尔。
// 本文件用 `process.emit('message', …)` 真驱动那个监听器，撤掉修复即红（promise 挂到超时）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { MSG } from '../lib/ipc.js';
import { ipcRequest, pendingStore, foldSemanticGating } from '../worker.js';

const WORKER_SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'worker.js');

// ipcRequest 通过 sendIpc(process,…) 发包；sendIpc 要 process.send 是函数且 process.connected 为真才返回 true。
function withSendChannel(run) {
  const prevSend = process.send;
  const prevConnected = process.connected;
  const sent = [];
  process.send = (m) => { sent.push(m); };
  process.connected = true;
  return { sent, async run() { try { return await run(sent); } finally { process.send = prevSend; process.connected = prevConnected; } } };
}
// 从 ipcRequest 发出的那条消息里取 req_id（sendIpc 的 payload = {type, req_id, ...payload}）。
const reqIdOf = (sent) => sent[sent.length - 1].req_id;

test('B1 STORE_RESPONSE ok=true ⇒ resolve(result)（撤掉修复：settle 提前 return ⇒ 挂到永不 resolve）', async () => {
  const ch = withSendChannel(async (sent) => {
    const p = ipcRequest(MSG.STORE_REQUEST, { method: 'm', args: [] });
    const rid = reqIdOf(sent);
    process.emit('message', { type: MSG.STORE_RESPONSE, req_id: rid, ok: true, result: { value: 42 } });
    const got = await p;
    assert.deepEqual(got, { value: 42 }, 'ok=true 要 resolve 出 result');
    assert.equal(pendingStore.has(rid), false, 'resolve 后不留 pendingStore 条目');
  });
  await ch.run();
});

test('B1 STORE_RESPONSE ok=false ⇒ reject 带 code（store_error 归类透传）', async () => {
  const ch = withSendChannel(async (sent) => {
    const p = ipcRequest(MSG.STORE_REQUEST, { method: 'm', args: [] });
    const rid = reqIdOf(sent);
    process.emit('message', { type: MSG.STORE_RESPONSE, req_id: rid, ok: false, error: { code: 'lease_lost', message: 'gone', retryable: false } });
    await assert.rejects(() => p, (e) => e.code === 'lease_lost' && e.retryable === false);
    assert.equal(pendingStore.has(rid), false);
  });
  await ch.run();
});

test('B1 MCP_CATALOG_RESPONSE ⇒ resolve 整条消息（ok/servers/error 都要留住）', async () => {
  const ch = withSendChannel(async (sent) => {
    const p = ipcRequest(MSG.MCP_CATALOG_REQUEST, { run_id: 'r' });
    const rid = reqIdOf(sent);
    const resp = { type: MSG.MCP_CATALOG_RESPONSE, req_id: rid, ok: false, servers: [{ id: 's1' }], error: { code: 'degraded' } };
    process.emit('message', resp);
    const got = await p;
    assert.equal(got.ok, false, 'MCP 回包 resolve 整条，ok/servers/error 一个都不能丢');
    assert.deepEqual(got.servers, [{ id: 's1' }]);
    assert.equal(pendingStore.has(rid), false);
  });
  await ch.run();
});

test('B1 SUBAGENT_RUN_RESPONSE ok=true ⇒ resolve(result)；ok=false ⇒ reject 带 code', async () => {
  const ch = withSendChannel(async (sent) => {
    const p1 = ipcRequest(MSG.SUBAGENT_RUN_REQUEST, { run_id: 'r', child_run_id: 'c', task: 't', cwd: '/x', deadlineMs: 1000 });
    const r1 = reqIdOf(sent);
    process.emit('message', { type: MSG.SUBAGENT_RUN_RESPONSE, req_id: r1, ok: true, result: { text: 'done', termination: 'end_turn', usage: { input_tokens: 1, output_tokens: 2 }, rounds: 1 } });
    const got = await p1;
    assert.equal(got.text, 'done');
    assert.equal(got.rounds, 1);

    const p2 = ipcRequest(MSG.SUBAGENT_RUN_REQUEST, { run_id: 'r', child_run_id: 'c2', task: 't' });
    const r2 = reqIdOf(sent);
    process.emit('message', { type: MSG.SUBAGENT_RUN_RESPONSE, req_id: r2, ok: false, error: { code: 'timeout', message: 'x', retryable: false } });
    await assert.rejects(() => p2, (e) => e.code === 'timeout');
    assert.equal(pendingStore.has(r1) || pendingStore.has(r2), false, '两条都清干净');
  });
  await ch.run();
});

test('B1 收尾：pendingStore 无残留', () => {
  assert.equal(pendingStore.size, 0, '每条 ipcRequest 结束后 pendingStore 必须清空（settle 里 delete 生效）');
});

// #1314 S4：worker 子 profile 残留 note 钩子门控（子虽无 note_* 工具，折叠/semanticState 也不能写父子共享笔记）。
// #1314 Y5：门控已抽成可测纯函数 `foldSemanticGating`——这里做**行为断言**（喂 isSubagent，非源码正则）。
test('S4/Y5 foldSemanticGating 行为：子 ⇒ 折叠 sink 关 + semanticStateProvider 关', () => {
  const noteTools = { executors: () => {}, semanticStateProvider: { tag: 'ssp' } };
  const sub = foldSemanticGating({ isSubagent: true, reviewOnly: false, noteTools });
  assert.equal(sub.foldNoteSinkEnabled, false, '子 ⇒ foldNoteSink 关（onFoldSummary 缺席）');
  assert.equal(sub.semanticStateProviderEnabled, false, '子 ⇒ semanticStateProvider 关（undefined）');
  // 主会话且非审查 ⇒ 两者都开。
  const main = foldSemanticGating({ isSubagent: false, reviewOnly: false, noteTools });
  assert.equal(main.foldNoteSinkEnabled, true);
  assert.equal(main.semanticStateProviderEnabled, true);
  // 审查 run ⇒ sink 关（与子同纪律），但 semanticStateProvider 仍开（审查有 note）。
  const review = foldSemanticGating({ isSubagent: false, reviewOnly: true, noteTools });
  assert.equal(review.foldNoteSinkEnabled, false);
  assert.equal(review.semanticStateProviderEnabled, true);
  // 无 executors ⇒ sink 关。
  assert.equal(foldSemanticGating({ isSubagent: false, reviewOnly: false, noteTools: {} }).foldNoteSinkEnabled, false);
  // 钉住两处调用点都经 seam（防旁路绕过门控）。
  const src = fs.readFileSync(WORKER_SRC, 'utf8');
  assert.match(src, /const foldNoteSink = foldSemanticGating\(\{ isSubagent, reviewOnly, noteTools \}\)\.foldNoteSinkEnabled/, 'foldNoteSink 调用点经 seam');
  assert.match(src, /semanticStateProvider: foldSemanticGating\(\{ isSubagent, reviewOnly, noteTools \}\)\.semanticStateProviderEnabled/, 'semanticStateProvider 调用点经 seam');
});
