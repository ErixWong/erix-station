// T12：宿主预写的子 run 快照行经 resume 进入模型上下文（不进系统提示、resume 内容一致）。
// 直接驱动真 `runToolLoop`（erix-agent），store 用最小内存实现（load 返回种子账本；折叠对
// 纯 user 文本行是恒等操作，与 runner/lib/store.js 的 `load()` 语义一致）。
import test from 'node:test';
// erix-agent 0.44 必需面：messages / events 两条通道的共用桩（与产品共用一把尺）。
import { createChannelStub } from '../../portal/test/fake-transcript-channels.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runToolLoop, validateMessages } from 'erix-agent';

const KEY = 'sess-t12-resume';
const SNAPSHOT_TEXT = '（运行中子 run 快照）本次运行启动时，本会话有 1 个在跑的子 run：\n- 子 run cr1：已运行 5m 0s\n实时状态请调用 `delegate list` 查询。';
const USER_TEXT = '原始用户输入';

function inputRecord() {
  const dedupKey = `${KEY}:input:m1`;
  return { round: 0, dedupKey, roundKey: dedupKey, ts: '2026-01-01T00:00:00.000Z', messages: [{ role: 'user', content: [{ type: 'text', text: USER_TEXT }] }] };
}
function snapshotRecord() {
  const dedupKey = `${KEY}:host:subagent-snapshot:run1`;
  return { round: 0, dedupKey, roundKey: dedupKey, ts: '2026-01-01T00:00:00.000Z', messages: [{ role: 'user', meta: { source: 'subagent-snapshot' }, content: [{ type: 'text', text: SNAPSHOT_TEXT }] }] };
}

/** 最小内存 store：`load` 直接返回种子账本（纯 user 文本行折叠是恒等操作）。 */
function makeLedgerStore(ledger) {
  const rows = structuredClone(ledger);
  return {
    rows,
    async load() { return structuredClone(rows); },
    async loadRawRows() { return structuredClone(rows); },
    async appendRound(r, record) { rows.push(record); return { inserted: true }; },
    // erix-agent 0.44：messages / events 两条**必需**通道（缺一个引擎开场就拒）。
    ...createChannelStub(),
    // run-state 三方法（loadRunState/saveRunState/markRunState）已随 #1347 切片 B 退役：引擎不再调，
    // 夹具也不实现（有人重新调它就当场 TypeError，而不是静默走旧快照通道）。
    async loadFolds() { return []; },
    async appendFold() { return {}; },
    async listRecoveryRows() { return []; },
  };
}

async function resumeOnce(ledger) {
  const providerReqs = [];
  const store = makeLedgerStore(ledger);
  await runToolLoop({
    provider: { async chat(req) { providerReqs.push(structuredClone(req)); return { content: [{ type: 'text', text: 'done' }], stopReason: 'end_turn' }; } },
    tools: [],
    store,
    config: { run: { runId: KEY, resume: true, maxRounds: 1, completion: false, replayPolicy: 'per-tool-declaration' } },
    executeTool: async () => 'x',
  });
  return { providerReqs, store };
}

const snapshotMsgs = (messages) => (messages ?? []).filter(
  (m) => m?.role === 'user' && m?.meta?.source === 'subagent-snapshot',
);
const flattenText = (msg) => (Array.isArray(msg?.content) ? msg.content : [])
  .filter((b) => b?.type === 'text').map((b) => b.text).join('\n');

test('resume：快照文本进模型上下文（user + meta.source），且不在系统提示里', async () => {
  const { providerReqs } = await resumeOnce([inputRecord(), snapshotRecord()]);
  assert.ok(providerReqs.length >= 1, 'provider 被调用');
  const req = providerReqs[0];
  const snaps = snapshotMsgs(req.messages);
  assert.equal(snaps.length, 1, '上下文里恰有 1 条快照消息');
  assert.equal(snaps[0].meta.source, 'subagent-snapshot');
  assert.match(flattenText(snaps[0]), /运行中子 run 快照/);
  assert.match(flattenText(snaps[0]), /delegate list/);
  // 系统提示里没有快照文本（宿主行不进 system）。system 可能是字符串或分片段。
  const sysText = typeof req.system === 'string' ? req.system : JSON.stringify(req.system ?? '');
  assert.ok(!/运行中子 run 快照/.test(sysText), '快照文本不在 system 里');
});

test('第二次 resume 同一账本：快照仍恰 1 条，文本逐字相同（幂等/内容一致）', async () => {
  const ledger = [inputRecord(), snapshotRecord()];
  const a = await resumeOnce(ledger);
  const b = await resumeOnce(ledger);
  const snapA = snapshotMsgs(a.providerReqs[0].messages);
  const snapB = snapshotMsgs(b.providerReqs[0].messages);
  assert.equal(snapA.length, 1);
  assert.equal(snapB.length, 1, '第二次 resume 快照没被复制成 2 条');
  assert.equal(flattenText(snapB[0]), flattenText(snapA[0]), '文本逐字相同');
});

test('validateMessages 接受连续 user：[user(text), user(snapshot), assistant]', () => {
  assert.doesNotThrow(() => validateMessages([
    { role: 'user', content: [{ type: 'text', text: USER_TEXT }] },
    { role: 'user', meta: { source: 'subagent-snapshot' }, content: [{ type: 'text', text: SNAPSHOT_TEXT }] },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
  ]));
});

test('悬空 tool_use 崩溃恢复：deriveLedgerCrashBoundary 把宿主快照行留在上下文（不裁掉）', async () => {
  // 账本尾：assistant 起了一个 tool_use 但没有对应 tool_result（崩溃现场）。
  const danglingAssistant = {
    round: 1,
    dedupKey: `${KEY}:engine:round:1`,
    roundKey: `${KEY}:round:1`,
    ts: '2026-01-01T00:00:01.000Z',
    messages: [{ role: 'assistant', content: [{ type: 'text', text: '我去跑个工具' }, { type: 'tool_use', id: 'call-crash', name: 'noop', input: {} }] }],
  };
  const { providerReqs } = await resumeOnce([inputRecord(), snapshotRecord(), danglingAssistant]);
  assert.ok(providerReqs.length >= 1);
  const snaps = snapshotMsgs(providerReqs[0].messages);
  assert.equal(snaps.length, 1, '恢复后快照仍在上下文（宿主行不被崩溃边界裁掉）');
});

test('源码锁：worker 的 system 拼装不引用快照（防将来把快照挪进系统提示）', () => {
  const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'worker.js'), 'utf8');
  // 快照只能靠账本行进上下文（resume 读回），不得出现在 worker 的 system 拼装里。
  assert.ok(!/subagent-snapshot|subagentSnapshot|SUBAGENT_SNAPSHOT/.test(src),
    'worker.js 不得引用子 run 快照（它属于宿主账本行，不是系统提示）');
  const sysLine = src.match(/system:\s*SYSTEM_PROMPT[^,\n]*/);
  assert.ok(sysLine, 'system 拼装行存在');
  assert.ok(!/snapshot|快照/i.test(sysLine[0]), 'system 拼装里不含快照');
});
