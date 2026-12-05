// 工单 261204-09（S6）：recall 能力落地的接线判据（`recall_read` / `recall_ask`）。
//
// 为什么单独建一个文件、而不是塞进 compact-knobs.test.js / fold-strategy.test.js：
//   这单同时改**三个隔离面**（白名单键 / 工具面 / 端口 / folding.context 键），且「审查 run 一个都不给」
//   是贯穿三面的一条纪律——把它们放一起测，才能让「少接一面」当场变红。compact-knobs.test.js 管键名值域，
//   fold-strategy.test.js 管折叠策略，都不是「recall 是否挂上/端口是否不降级」的归属地。
//
// 钉死的五件事（对应工单任务四）：
//   1. 白名单：六个 recall context 键都能过 `assertCompactContext`；拼错（`recallTimeout`）仍被拒并点名。
//   2. 审查 run 不给：`RUN_REVIEW_ONLY=1` ⇒ 工具面没有 recall_read/recall_ask、端口不给、
//      folding.context 没有 recallTimeoutMs（三面一起断，缺一即红）。
//   3. 正常 run 给：工具面有那两个工具（直接调 worker 的纯装配 helper，不起真容器）；
//      端口在 fold 槽可取时接上、取不到时不接。
//   4. 端口缺席 ⇒ `recall_ask` 不可用且**一条 provider 都没被调**（计数桩；钉「不降级」）。
//   5. `recallTimeoutMs` 写死 60_000（源码级 + 装配后逐字）。
//
// 不起真容器/真 provider：工具面/端口/端口缺席全部用纯函数与计数桩（`buildRecallAssembly` 是 worker
// 导出的纯装配 helper；`createRecallAskTool` 是引擎工厂）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import {
  assertCompactContext,
  collectCompactContextProblems,
  COMPACT_CONTEXT_KEYS,
  COMPACT_POSITIVE_INT_KEYS,
} from '../lib/compact-knobs.js';
import { buildRecallAssembly } from '../worker.js';
import { createRecallAskTool } from '../../node_modules/erix-agent/src/tools/recall-ask.js';

const workerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'worker.js');
const STRATEGY_MARKERS = /\/\* #392:context-strategy:start \*\/([\s\S]*?)\/\* #392:context-strategy:end \*\//;

// 引擎现读（orchestrator.js:2068-2081）的六个 recall context 键——拼写以引擎为准，不是工单抄件。
const RECALL_CONTEXT_KEYS = [
  'recallTimeoutMs', 'recallContextWindowTokens', 'recallProtocol',
  'recallSubagentMaxToolCalls', 'recallSubagentBudgetTokens', 'recallSliceTokens',
];

// 把 folding.context 那段（`#392:context-strategy` 标记之间）在给定 reviewOnly 下求值成对象。
// 与 compact-knobs.test.js K1/K7 / fold-strategy.test.js #438-B1/B2 同一手法，多注入 `reviewOnly` 形参
// ⇒ 两态都能逐字断言（真 worker 里 reviewOnly 是普通常量，这里靠 new Function 形参模拟）。
function evalContextBlock(reviewOnly) {
  const block = readFileSync(workerPath, 'utf8').match(STRATEGY_MARKERS);
  assert.ok(block, 'worker.js 必须有配对的 #392:context-strategy 标记');
  return new Function('assertCompactContext', 'reviewOnly', `return {${block[1]}}`)(assertCompactContext, reviewOnly).context;
}

// ── 1) 白名单：六个键都能过；拼错仍被拒并点名 ──────────────────────────────────────────
test('recall-1a 六个 recall context 键都在白名单里且过 assertCompactContext', () => {
  for (const key of RECALL_CONTEXT_KEYS) {
    assert.ok(COMPACT_CONTEXT_KEYS.includes(key), `${key} 必须在 COMPACT_CONTEXT_KEYS 白名单里`);
  }
  // 五个数值键走「安全正整数」口径；recallProtocol 是字符串枚举，不在正整数集里。
  for (const key of RECALL_CONTEXT_KEYS.filter((k) => k !== 'recallProtocol')) {
    assert.ok(COMPACT_POSITIVE_INT_KEYS.includes(key), `${key} 必须在 COMPACT_POSITIVE_INT_KEYS 里`);
  }
  assert.ok(!COMPACT_POSITIVE_INT_KEYS.includes('recallProtocol'), 'recallProtocol 不是正整数键');
  // 全六个都给合法值 ⇒ 零问题（正整数 + protocol=pointers）。
  const ok = {
    recallTimeoutMs: 60_000, recallContextWindowTokens: 200_000, recallProtocol: 'pointers',
    recallSubagentMaxToolCalls: 4, recallSubagentBudgetTokens: 50_000, recallSliceTokens: 1_500,
  };
  assert.deepEqual(collectCompactContextProblems(ok), [], '六个合法键应零问题');
  assert.doesNotThrow(() => assertCompactContext(ok));
});

test('recall-1b 拼错 recallTimeout 仍被拒并点名键名', () => {
  const problems = collectCompactContextProblems({ recallTimeout: 60_000 });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /unknown context option "recallTimeout"/, '须点名未知键');
  assert.throws(() => assertCompactContext({ recallTimeout: 60_000 }), /recallTimeout/);
});

test('recall-1c recall 数值键值域照「安全正整数」；recallProtocol 是字符串枚举', () => {
  assert.equal(collectCompactContextProblems({ recallTimeoutMs: 60_000 }).length, 0, '合法正整数');
  for (const bad of [0, -1, 1.5, '60000', null]) {
    assert.ok(
      collectCompactContextProblems({ recallSubagentMaxToolCalls: bad }).some((p) => /recallSubagentMaxToolCalls must be a positive integer/.test(p)),
      `recallSubagentMaxToolCalls=${JSON.stringify(bad)} 应被拒`,
    );
  }
  // recallProtocol：只认 "pointers"，写错值点名（引擎读侧 !== "pointers" 会静默当缺省，故本站 fail-fast）。
  assert.equal(collectCompactContextProblems({ recallProtocol: 'pointers' }).length, 0);
  assert.ok(
    collectCompactContextProblems({ recallProtocol: 'pointer' }).some((p) => /recallProtocol must be one of/.test(p)),
    'recallProtocol 写错值须点名并给出合法枚举',
  );
});

// ── 2) 审查 run 一个都不给（工具面 + 端口 + folding.context 键，三面一起断）──────────────
test('recall-2 审查 run：工具面无 recall_read/recall_ask、端口不给、folding.context 无 recallTimeoutMs', () => {
  // 工具面 + 端口：buildRecallAssembly 的 reviewOnly 分支 ⇒ 空 schemas、null 执行器、端口 undefined。
  const a = buildRecallAssembly({
    reviewOnly: true, foldSlot: { model: 'fold-x' },
    modelCfg: { endpoint: 'http://x', apiKey: 'k' }, readLedgerRows: () => [],
  });
  const names = a.schemas.map((s) => s.name);
  assert.ok(!names.includes('recall_read'), '审查 run 工具面不得有 recall_read');
  assert.ok(!names.includes('recall_ask'), '审查 run 工具面不得有 recall_ask');
  assert.equal(a.schemas.length, 0, '审查 run 不构任何 recall 工具');
  assert.equal(a.recallProviderPort, undefined, '审查 run 连端口都不给（即便 fold 槽可取）');
  // folding.context 键：worker 里 reviewOnly===true ⇒ recall 两条键不进块（源码级逐字）。
  const ctxTrue = evalContextBlock(true);
  assert.ok(!('recallTimeoutMs' in ctxTrue), '审查 run folding.context 不得有 recallTimeoutMs');
  assert.ok(!('recallSubagentMaxToolCalls' in ctxTrue), '审查 run folding.context 不得有 recallSubagentMaxToolCalls');
});

// ── 3) 正常 run 给：两个工具挂上；端口 fold 槽可取才接、取不到不接 ──────────────────────
test('recall-3a 正常 run 挂上 recall_read + recall_ask（纯装配 helper，不起真容器）', () => {
  const a = buildRecallAssembly({
    reviewOnly: false, foldSlot: { model: 'fold-x' },
    modelCfg: { endpoint: 'http://x', apiKey: 'k' }, readLedgerRows: () => [],
  });
  const names = a.schemas.map((s) => s.name);
  assert.ok(names.includes('recall_read'), '工具面必须有 recall_read');
  assert.ok(names.includes('recall_ask'), '工具面必须有 recall_ask');
  assert.equal(typeof a.readTools.executeTool, 'function');
  assert.equal(typeof a.askTools.executeTool, 'function');
});

test('recall-3b 端口：fold 槽可取时接上、取不到时不接（不拿主模型顶）', () => {
  const withFold = buildRecallAssembly({
    reviewOnly: false, foldSlot: { model: 'fold-x' },
    modelCfg: { endpoint: 'http://x', apiKey: 'k' }, readLedgerRows: () => [],
  });
  assert.ok(withFold.recallProviderPort, 'fold 槽可取 ⇒ 端口接上');
  // 端口形状 = 引擎认的 `{chat}` 对象（capabilities.ports.recallProvider 只接函数或 {chat}）。
  assert.equal(typeof withFold.recallProviderPort.chat, 'function', '端口须是带 chat 的 provider 对象');

  // 今天的槽位表（parseHeartbeatModels 只认 main/embedding/vision）没有 fold ⇒ foldSlot undefined ⇒ 不接。
  const noFold = buildRecallAssembly({
    reviewOnly: false, foldSlot: undefined,
    modelCfg: { endpoint: 'http://x', apiKey: 'k' }, readLedgerRows: () => [],
  });
  assert.equal(noFold.recallProviderPort, undefined, 'fold 槽取不到 ⇒ 不接端口（决策 #7）');
  // 但工具仍挂（工具与端口是两件事：工具挂上、端口缺席 ⇒ recall_ask 会报 unavailable）。
  assert.ok(noFold.schemas.map((s) => s.name).includes('recall_ask'), '端口不接不影响 recall_ask 挂上');
});

// ── 4) 端口缺席 ⇒ recall_ask 不可用、一条 provider 都没被调（钉「不降级」）────────────────
test('recall-4 端口缺席 ⇒ recall_ask status=unavailable 且一条 provider 都没被调（不降级）', async () => {
  let ledgerReads = 0;
  let providerCalls = 0;
  // 计数桩 provider：若代码错误地拿它兜底（降级），chat 计数就会 >0。
  const countingProvider = { chat: async () => { providerCalls += 1; return { content: [] }; } };
  const { executeTool } = createRecallAskTool({
    readLedgerRows: async () => { ledgerReads += 1; return []; },
  });
  // context **不带 recallProvider**（端口没接）——engine 只在端口 defined 时才注入该键。
  const out = await executeTool({
    name: 'recall_ask',
    input: { question: '之前定的模型名是什么', fromRound: 1, toRound: 3 },
    context: {}, // 没有 recallProvider
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.status, 'unavailable', '端口缺席必须 unavailable，而不是降级到主 provider');
  assert.equal(ledgerReads, 0, '端口缺席须在读账本**之前**短路（recall-ask.js provider 检查早于 accessor）');
  assert.equal(providerCalls, 0, '一条 provider 都没被调（计数桩）');
  // 反向自证：把 countingProvider 放进 context ⇒ 端口在、才可能调它（这里账本空 ⇒ 子代理 found/insufficient，
  // 但 provider 至少被起过一次，证明「端口在 ≠ unavailable」这条对照成立）。
  const withPort = await executeTool({
    name: 'recall_ask',
    input: { question: 'q', fromRound: 1, toRound: 2 },
    context: { recallProvider: countingProvider },
  });
  assert.notEqual(JSON.parse(withPort).status, 'unavailable', '端口在 ⇒ 不该报 unavailable');
  assert.ok(providerCalls > 0, '端口在 ⇒ provider 被起过（与端口缺席的 0 次对照）');
});

// ── 5) recallTimeoutMs 写死 60_000（源码级 + 装配后逐字）────────────────────────────────
test('recall-5 folding.context 里 recallTimeoutMs 写死 60_000（源码级 + 逐字）', () => {
  const src = readFileSync(workerPath, 'utf8');
  assert.match(src, /recallTimeoutMs:\s*60_000\b/, 'worker.js 里须逐字写着 recallTimeoutMs: 60_000');
  const ctx = evalContextBlock(false); // 非审查 run ⇒ recall 键进块
  assert.equal(ctx.recallTimeoutMs, 60_000, '装配后 recallTimeoutMs 逐字 = 60000');
  // recallSubagentMaxToolCalls 写死 4（引擎缺省 6，本站按成本收到 4；registry 通道未接，见交付报告）。
  assert.equal(ctx.recallSubagentMaxToolCalls, 4, 'recallSubagentMaxToolCalls 逐字 = 4');
});
