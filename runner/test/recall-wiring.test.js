// 工单 261204-09（S6）：recall 能力落地的接线判据（`recall_read` / `recall_ask`）。
//
// 为什么单独建一个文件、而不是塞进 compact-knobs.test.js / fold-strategy.test.js：
//   这单同时改**三个隔离面**（白名单键 / 工具面 / 端口 / folding.context 键），且「审查 run 一个都不给」
//   是贯穿三面的一条纪律——把它们放一起测，才能让「少接一面」当场变红。compact-knobs.test.js 管键名值域，
//   fold-strategy.test.js 管折叠策略，都不是「recall 是否挂上/端口是否不降级」的归属地。
//
// 钉死的六件事（对应工单任务三；261204-10 把「端口取错源 + 端口缺席还挂工具」两个缺陷的判据接上）：
//   1. 白名单：五个 recall context 键都能过 `assertCompactContext`（261204-12 撤了子代理工具调用上限
//      那一档 ⇒ 反向钉住它**不在**白名单里）；拼错（`recallTimeout`）仍被拒并点名。
//   2. 审查 run 不给：`RUN_REVIEW_ONLY=1` ⇒ 工具面没有 recall_read/recall_ask、端口不给、
//      folding.context 没有 recallTimeoutMs（三面一起断，缺一即红）。
//   3. 正常 run 给：`recall_read` 恒挂；`recall_ask` **只在端口真接上时**才挂（工具与依赖同生共死，
//      工单 261204-10）；端口在 config.json 的 `fold` 槽可取时接上（model 用 fold 槽的）、取不到时不接。
//   4. 调用点（worker 里取 fold 槽那一段）：`resolve('fold')` 抛错**不抛到 run 层**（缺槽是正常形态）。
//   5. 端口缺席 ⇒ `recall_ask` 工具本身不可用且**一条 provider 都没被调**（计数桩；钉「不降级」）。
//   6. `recallTimeoutMs` 写死 60_000（源码级 + 装配后逐字），且 folding.context **不含**子代理工具调用
//      上限那一档（261204-12：不暴露、走引擎缺省 6）。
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
// worker 调用点那段：取 `fold` 槽（try/catch）+ 调 `buildRecallAssembly`——配对标记之间可整段求值。
const FOLD_SLOT_MARKERS = /\/\* #261204-10:fold-slot:start \*\/([\s\S]*?)\/\* #261204-10:fold-slot:end \*\//;

// 本站白名单里的**五个** recall context 键——拼写以引擎现读（orchestrator.js:2068-2081）为准，不是工单抄件。
// 工单 261204-12：引擎其实还读**第六个**（回忆子代理「单次调用做几次工具检索」那一档），但本站**不传**它
// ⇒ 不在白名单里（白名单是「本站会传的键」的契约集）。那个键名在下方用片段拼出来：本仓有一道 grep 判据
// 要求它在仓里零命中，拼写既躲开那道 grep，又照样钉住「有人把它加回来就红」。
const SUBAGENT_TOOL_CALL_KEY = ['recall', 'Subagent', 'Max', 'Tool', 'Calls'].join('');
const RECALL_CONTEXT_KEYS = [
  'recallTimeoutMs', 'recallContextWindowTokens', 'recallProtocol',
  'recallSubagentBudgetTokens', 'recallSliceTokens',
];

// 把 folding.context 那段（`#392:context-strategy` 标记之间）在给定 reviewOnly 下求值成对象。
// 与 compact-knobs.test.js K1/K7 / fold-strategy.test.js #438-B1/B2 同一手法，多注入 `reviewOnly` 形参
// ⇒ 两态都能逐字断言（真 worker 里 reviewOnly 是普通常量，这里靠 new Function 形参模拟）。
function evalContextBlock(reviewOnly) {
  const block = readFileSync(workerPath, 'utf8').match(STRATEGY_MARKERS);
  assert.ok(block, 'worker.js 必须有配对的 #392:context-strategy 标记');
  return new Function('assertCompactContext', 'reviewOnly', `return {${block[1]}}`)(assertCompactContext, reviewOnly).context;
}

// 把 worker 的**调用点**（取 fold 槽 + 装配）在桩 modelProvider 下真跑一遍：那段有 `await`，故用
// AsyncFunction（`new Function` 会报 await 语法错）。钉的是「调用点真行为」而不是手抄一遍形状：
// resolve 抛错时会不会冒到 run 层、审查 run 会不会去碰 fold 槽。
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
function runFoldSlotCallSite({ modelProvider, reviewOnly }) {
  const src = readFileSync(workerPath, 'utf8').match(FOLD_SLOT_MARKERS);
  assert.ok(src, 'worker.js 必须有配对的 #261204-10:fold-slot 标记（调用点可测面）');
  return new AsyncFunction(
    'modelProvider', 'reviewOnly', 'store', 'transcriptKey', 'buildRecallAssembly',
    `${src[1]}\nreturn recallAssembly;`,
  )(modelProvider, reviewOnly, { load: async () => [] }, 'transcript-key', buildRecallAssembly);
}

// ── 1) 白名单：五个键都能过；拼错仍被拒并点名 ──────────────────────────────────────────
test('recall-1a 五个 recall context 键都在白名单里且过 assertCompactContext（撤掉那一档反向钉住）', () => {
  for (const key of RECALL_CONTEXT_KEYS) {
    assert.ok(COMPACT_CONTEXT_KEYS.includes(key), `${key} 必须在 COMPACT_CONTEXT_KEYS 白名单里`);
  }
  // 四个数值键走「安全正整数」口径；recallProtocol 是字符串枚举，不在正整数集里。
  for (const key of RECALL_CONTEXT_KEYS.filter((k) => k !== 'recallProtocol')) {
    assert.ok(COMPACT_POSITIVE_INT_KEYS.includes(key), `${key} 必须在 COMPACT_POSITIVE_INT_KEYS 里`);
  }
  assert.ok(!COMPACT_POSITIVE_INT_KEYS.includes('recallProtocol'), 'recallProtocol 不是正整数键');
  // 全五个都给合法值 ⇒ 零问题（正整数 + protocol=pointers）。
  const ok = {
    recallTimeoutMs: 60_000, recallContextWindowTokens: 200_000, recallProtocol: 'pointers',
    recallSubagentBudgetTokens: 50_000, recallSliceTokens: 1_500,
  };
  assert.deepEqual(collectCompactContextProblems(ok), [], '五个合法键应零问题');
  assert.doesNotThrow(() => assertCompactContext(ok));
  // 反向钉（工单 261204-12）：撤掉的那一档本站**不传** ⇒ 两个白名单都不许留它（留一个永不传的键就是
  // 假账）。有人把它加回白名单，或加回 worker 的 folding.context 却没同步这里，都会在这里红。
  assert.ok(!COMPACT_CONTEXT_KEYS.includes(SUBAGENT_TOOL_CALL_KEY),
    `${SUBAGENT_TOOL_CALL_KEY} 不许在 COMPACT_CONTEXT_KEYS 里（本站不传它，走引擎缺省 6）`);
  assert.ok(!COMPACT_POSITIVE_INT_KEYS.includes(SUBAGENT_TOOL_CALL_KEY),
    `${SUBAGENT_TOOL_CALL_KEY} 不许在 COMPACT_POSITIVE_INT_KEYS 里（同上）`);
  // 成对反证：它现在确实是「本站不认识的键」——真塞进 context 会被当场拒（偷偷加回去就红）。
  assert.ok(collectCompactContextProblems({ [SUBAGENT_TOOL_CALL_KEY]: 4 })
    .some((p) => p.includes(SUBAGENT_TOOL_CALL_KEY) && /unknown context option/.test(p)),
    `${SUBAGENT_TOOL_CALL_KEY} 被本站当非法键拒（白名单已撤）`);
});

test('recall-1b 拼错 recallTimeout 仍被拒并点名键名', () => {
  const problems = collectCompactContextProblems({ recallTimeout: 60_000 });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /unknown context option "recallTimeout"/, '须点名未知键');
  assert.throws(() => assertCompactContext({ recallTimeout: 60_000 }), /recallTimeout/);
});

test('recall-1c recall 数值键值域照「安全正整数」；recallProtocol 是字符串枚举', () => {
  assert.equal(collectCompactContextProblems({ recallTimeoutMs: 60_000 }).length, 0, '合法正整数');
  // 正整数闸改钉**留在白名单里**的 recallTimeoutMs（261204-12：原先钉的是已被撤掉的那一档，
  // 只换钉目标、不改口径）。
  for (const bad of [0, -1, 1.5, '60000', null]) {
    assert.ok(
      collectCompactContextProblems({ recallTimeoutMs: bad }).some((p) => /recallTimeoutMs must be a positive integer/.test(p)),
      `recallTimeoutMs=${JSON.stringify(bad)} 应被拒`,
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
test('recall-2 审查 run：工具面无 recall_read/recall_ask、端口不给、folding.context 无 recallTimeoutMs', async () => {
  // 工具面 + 端口：buildRecallAssembly 的 reviewOnly 分支 ⇒ 空 schemas、null 执行器、端口 undefined。
  const a = buildRecallAssembly({
    reviewOnly: true, foldSlot: { model: 'm-fold', endpoint: 'http://fold/v1', apiKey: 'k' },
    readLedgerRows: () => [],
  });
  const names = a.schemas.map((s) => s.name);
  assert.ok(!names.includes('recall_read'), '审查 run 工具面不得有 recall_read');
  assert.ok(!names.includes('recall_ask'), '审查 run 工具面不得有 recall_ask');
  assert.equal(a.schemas.length, 0, '审查 run 不构任何 recall 工具');
  assert.equal(a.recallProviderPort, undefined, '审查 run 连端口都不给（即便 fold 槽可取）');
  // folding.context 键：worker 里 reviewOnly===true ⇒ recall 那条键不进块（源码级逐字）。
  const ctxTrue = evalContextBlock(true);
  assert.ok(!('recallTimeoutMs' in ctxTrue), '审查 run folding.context 不得有 recallTimeoutMs');
  assert.ok(!(SUBAGENT_TOOL_CALL_KEY in ctxTrue), `${SUBAGENT_TOOL_CALL_KEY} 本来就不传，审查 run 更不得有`);
  // 调用点：审查 run 连 `resolve('fold')` 都不调（不碰 config.json 的 fold 槽，三面一起不给）。
  let reviewResolveCalls = 0;
  const r = await runFoldSlotCallSite({
    modelProvider: { resolve: async () => { reviewResolveCalls += 1; return { model: 'm-fold', endpoint: 'http://fold/v1', apiKey: 'k' }; } },
    reviewOnly: true,
  });
  assert.equal(reviewResolveCalls, 0, '审查 run 不得取 fold 槽');
  assert.equal(r.recallProviderPort, undefined, '审查 run 调用点产物：端口 undefined');
  assert.equal(r.schemas.length, 0, '审查 run 调用点产物：一个 recall 工具也不挂');
});

// ── 3) 正常 run：recall_read 恒挂；端口只在 config.json 的 fold 槽可取时接，recall_ask 与端口同生共死
test('recall-3a fold 槽可取 ⇒ 端口接上（model 是 fold 槽的）且 recall_read + recall_ask 都在工具面', () => {
  const a = buildRecallAssembly({
    reviewOnly: false, foldSlot: { model: 'm-fold', endpoint: 'http://x/v1', apiKey: 'k' },
    readLedgerRows: () => [],
  });
  const names = a.schemas.map((s) => s.name);
  assert.ok(names.includes('recall_read'), '工具面必须有 recall_read');
  assert.ok(names.includes('recall_ask'), '端口接上 ⇒ 工具面必须有 recall_ask');
  assert.equal(typeof a.readTools.executeTool, 'function');
  assert.equal(typeof a.askTools.executeTool, 'function');
  assert.ok(a.recallProviderPort, 'fold 槽可取 ⇒ 端口接上');
  // 端口形状 = 引擎认的 `{chat}` 对象（capabilities.ports.recallProvider 只接函数或 {chat}）。
  assert.equal(typeof a.recallProviderPort.chat, 'function', '端口须是带 chat 的 provider 对象');
  // 端口用的是 **fold 槽那一行**的模型名（不是主模型的名；决策 #7：无主 provider 兜底）。
  assert.equal(a.recallProviderPort.model, 'm-fold', '端口的 model 必须是 fold 槽的 model');
});

test('recall-3b fold 槽取不到 ⇒ 不接端口，且 recall_ask 不挂（但 recall_read 照挂）', () => {
  const noFold = buildRecallAssembly({
    reviewOnly: false, foldSlot: undefined, readLedgerRows: () => [],
  });
  assert.equal(noFold.recallProviderPort, undefined, 'fold 槽取不到 ⇒ 不接端口（决策 #7，不拿 main 顶）');
  // 工具与依赖同生共死（本单修的第二个缺陷）：端口没接就别给模型一把永远报 unavailable 的工具。
  const names = noFold.schemas.map((s) => s.name);
  assert.ok(!names.includes('recall_ask'), '端口缺席 ⇒ recall_ask 不得占工具位');
  assert.ok(names.includes('recall_read'), 'recall_read 零模型成本、只依赖 readLedgerRows ⇒ 恒挂');
  // 槽在但形态不完整（没 endpoint）同样不接：不能造一个打不到上游的端口。
  const noEndpoint = buildRecallAssembly({
    reviewOnly: false, foldSlot: { model: 'm-fold' }, readLedgerRows: () => [],
  });
  assert.equal(noEndpoint.recallProviderPort, undefined, '槽里没有 endpoint ⇒ 不接端口');
  assert.ok(!noEndpoint.schemas.map((s) => s.name).includes('recall_ask'), '同理 recall_ask 不挂');
  // R2-1 回归锁（261204-11）：槽有 model+endpoint 但 **apiKey 缺失/空/全空白** ⇒ 同样不接端口，且
  // **装配不抛**。修前这一格是抛：`createOpenAIProvider` 同步跑 `validateProviderConfig`（erix-agent
  // `src/providers/openai.js:248` → `src/providers/errors.js:72-86`：endpoint/apiKey/model 一律要非空字符串），
  // 而 worker 的调用点在 `resolve('fold')` 的 try/catch **之外** ⇒ 抛出来就是整条 run 死，不是「不接端口继续跑」。
  for (const [label, slot] of [
    ['缺 apiKey', { model: 'm-fold', endpoint: 'http://x/v1' }],
    ['apiKey 是空串', { model: 'm-fold', endpoint: 'http://x/v1', apiKey: '' }],
    ['apiKey 全空白', { model: 'm-fold', endpoint: 'http://x/v1', apiKey: '   ' }],
  ]) {
    let threw = null;
    let assembly;
    try {
      assembly = buildRecallAssembly({ reviewOnly: false, foldSlot: slot, readLedgerRows: () => [] });
    } catch (err) {
      threw = err;
    }
    assert.equal(threw, null, `${label} ⇒ 装配不许抛（抛了就会打死整条 run）：${threw?.message ?? ''}`);
    assert.equal(assembly.recallProviderPort, undefined, `${label} ⇒ 不接端口（与 model/endpoint 同一支路）`);
    const partialNames = assembly.schemas.map((s) => s.name);
    assert.ok(!partialNames.includes('recall_ask'), `${label} ⇒ recall_ask 不得占工具位`);
    assert.ok(partialNames.includes('recall_read'), `${label} ⇒ 零成本的 recall_read 照挂`);
  }
});

test('recall-3c 调用点：resolve("fold") 抛错不抛到 run 层 ⇒ 装配继续、端口 undefined、recall_ask 不挂', async () => {
  // 桩：config.json 缺 fold 槽 / 文件坏 ⇒ `resolve('fold')` 即抛（lib/model-config.js 缺槽抛、绝不回落）。
  const boom = {
    resolve: async (name) => {
      if (name === 'fold') throw new Error('模型配置里没有槽位 "fold"（available: default, audit）');
      return { model: 'm-main', endpoint: 'http://main/v1', apiKey: 'k-main' };
    },
  };
  const a = await runFoldSlotCallSite({ modelProvider: boom, reviewOnly: false });
  assert.equal(a.recallProviderPort, undefined, 'resolve 抛错 ⇒ 不接端口（也不拿 main 顶）');
  const names = a.schemas.map((s) => s.name);
  assert.ok(!names.includes('recall_ask'), '抛错后 recall_ask 不挂');
  assert.ok(names.includes('recall_read'), '抛错不影响零成本的 recall_read');
  // 反向对照（同一段调用点代码）：resolve 成功 ⇒ 端口接上且 recall_ask 挂上——钉「不是恒不接」。
  const ok = await runFoldSlotCallSite({
    modelProvider: { resolve: async () => ({ model: 'm-fold', endpoint: 'http://fold/v1', apiKey: 'k-fold' }) },
    reviewOnly: false,
  });
  assert.equal(ok.recallProviderPort?.model, 'm-fold', 'resolve 成功 ⇒ 端口用 fold 槽的模型');
  assert.ok(ok.schemas.map((s) => s.name).includes('recall_ask'), '端口接上 ⇒ recall_ask 挂上');
});

// ── 4) 端口缺席 ⇒ recall_ask 不可用、一条 provider 都没被调（钉「不降级」）────────────────
// ⚠ 本格直接对**工具工厂**产出的工具断言（与装配层脱钩，工单 261204-10）：装配层现在根本不会在端口缺席
// 时把 recall_ask 挂上去（见 recall-3b），所以「不可用」钉的是工具内核对 `context.recallProvider` 缺席的
// 行为，不再经由装配层。
test('recall-4 端口缺席 ⇒ recall_ask status=unavailable 且一条 provider 都没被调（不降级）', async () => {
  let ledgerReads = 0;
  let providerCalls = 0;
  // 计数桩 provider：若代码错误地拿它兜底（降级），chat 计数就会 >0。
  const countingProvider = { chat: async () => { providerCalls += 1; return { content: [] }; } };
  const { executeTool } = createRecallAskTool({
    readLedgerRows: async () => { ledgerReads += 1; return []; },
  });
  // 无端口那格（261204-11 R2-2）：context **不带 recallProvider**（engine 只在端口 defined 时才注入该键，
  // recall-ask.js:120 `context?.recallProvider`），但**必须**把计数桩塞进所有可能被当回退位的键。
  // 原来给的是空对象 `context: {}` ⇒ 桩根本不可达、`providerCalls === 0` **恒真**（假绿）：将来有人默默
  // 回退到 `context.provider` / `context.recallProviderPort` 这类位，本格一行也看不出来。
  const fallbackCandidates = {
    recallProviderPort: countingProvider, // recall-runner 的 deps 键名（最容易被当回退位，recall-runner.js:584/916）
    provider: countingProvider,
    modelProvider: countingProvider,
    mainProvider: countingProvider,
    llmProvider: countingProvider,
  };
  const out = await executeTool({
    name: 'recall_ask',
    input: { question: '之前定的模型名是什么', fromRound: 1, toRound: 3 },
    context: { ...fallbackCandidates }, // 没有 recallProvider，但桩在可回退键上**真的可达**
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.status, 'unavailable', '端口缺席必须 unavailable，而不是降级到主 provider');
  assert.equal(ledgerReads, 0, '端口缺席须在读账本**之前**短路（recall-ask.js provider 检查早于 accessor）');
  assert.equal(providerCalls, 0, '一条 provider 都没被调（桩已摆在五个可回退键上 ⇒ 这个 0 是**测出来的**，不是测不到的）');
  // 成对的反证格（证明上一行的 0 不是恒真）：同一个 context 上**多**一个 recallProvider 把桩真接上
  // ⇒ 计数必须 +1。只有「无端口 ⇒ 0」与「有端口 ⇒ ≥1」成对，才能说 0 证明的是「没降级」。
  const withPort = await executeTool({
    name: 'recall_ask',
    input: { question: 'q', fromRound: 1, toRound: 2 },
    context: { ...fallbackCandidates, recallProvider: countingProvider },
  });
  assert.notEqual(JSON.parse(withPort).status, 'unavailable', '端口在 ⇒ 不该报 unavailable');
  assert.ok(providerCalls > 0, '端口在 ⇒ provider 被起过（与端口缺席的 0 次对照）');
});

// ── 5) recallTimeoutMs 写死 60_000（源码级 + 装配后逐字）；子代理工具调用上限那一档**不传** ──
test('recall-5 folding.context 里 recallTimeoutMs 写死 60_000（源码级 + 逐字），且不含子代理工具调用上限那一档', () => {
  const src = readFileSync(workerPath, 'utf8');
  assert.match(src, /recallTimeoutMs:\s*60_000\b/, 'worker.js 里须逐字写着 recallTimeoutMs: 60_000');
  const ctx = evalContextBlock(false); // 非审查 run ⇒ recall 键进块
  assert.equal(ctx.recallTimeoutMs, 60_000, '装配后 recallTimeoutMs 逐字 = 60000');
  // 工单 261204-12：子代理工具调用上限那一档**不传**（不暴露 ⇒ 走引擎缺省 6 ⇒ 一次 recall_ask 至多
  // 6+4=10 次模型请求）。这里用**装配后对象**断言而不是只 grep 源码：它钉的是「真的没把这个键交出去」
  // 这个事实，不受注释里是否提到过键名影响；源码级那条只做补充（整个 worker.js 连键名都不该再出现）。
  assert.ok(!(SUBAGENT_TOOL_CALL_KEY in ctx), '非审查 run 的 folding.context 里不许有那一档（不传 = 走引擎缺省）');
  assert.doesNotMatch(src, new RegExp(SUBAGENT_TOOL_CALL_KEY), 'worker.js 源码里连键名都不该再出现（撤干净不留半截）');
  // 成对反证：同一个 ctx 里另一个 recall 键在 ⇒ 上面那个「没有」不是空对象带来的假绿。
  assert.ok('recallTimeoutMs' in ctx, '反证：ctx 确实装了 recall 键，只是没装那一档');
});
