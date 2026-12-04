// erix-agent 0.36.0（工单 261204-07 / S7，#1101）：摘要器**超时预算事实**真能到宿主。
//
// 0.36.0 是纯加法版：上游只动 `src/compact/fold-llm.js` 与 `src/compact/provider-summarizer.js`，
// 给终局 `summarizer_failed` 的 `error.details` 加了一组**可选**预算事实（没有那个事实就没那个键）：
//   budgetMs（整折死线）· spentMs（从死线建立算到失败，含超窗重试）· timeoutMs（这一发实际生效的超时）·
//   perCallTimeoutMs（调用方按剩余预算传下去的值）· instanceTimeoutMs（实例默认/宿主显式上限）。
// 判据（上游指南 §2.2 / §2.4）：
//   · `timeoutMs === perCallTimeoutMs` ⇒ 这一发拿到的是整折死线剩余量 ⇒ 该抬 `summarizerBudgetMs`；
//   · `timeoutMs <  perCallTimeoutMs` ⇒ 被实例上限夹住（只有显式给了 `summarizerTimeoutMs` 才可能）；
//   · 宿主注入自己的 summarizer 时 `timeoutMs` / `instanceTimeoutMs` 缺席，`perCallTimeoutMs` 仍在。
//
// 为什么另开这个文件（而不是塞进 fold-notes-e2e.test.js）：那格证的是「折叠对模型真的发生了 + 注投递」，
// 本格证的是「摘要器**超时**时预算事实的形状与关系式」——是另一个正交关注点；且工单把
// `fold-notes-e2e.test.js` 列为本单**只读**（要复用夹具只能新建文件）。本文件复用它的造法
// （从 worker.js 抠 #392/#309 两段、认「对话历史压缩器」那支 provider），但**独立成篇**，
// 不 import 那个测试文件（它没有导出夹具）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runToolLoop } from 'erix-agent';
import { assertCompactContext } from '../lib/compact-knobs.js';

// ---- 与 fold-notes-e2e.test.js 同一手法：配置从 worker.js 的真代码里抠，不另抄字面量 ----
const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (rel) => fs.readFileSync(path.join(HERE, '..', rel), 'utf8');
const PARAMS_MARKERS = /\/\* #309:engine-model-params:start \*\/([\s\S]*?)\/\* #309:engine-model-params:end \*\//;
const CTX_MARKERS = /\/\* #392:context-strategy:start \*\/([\s\S]*?)\/\* #392:context-strategy:end \*\//;

/** 生产同一条元数据装配式（`config.metadata.modelMetadata` / `config.tuning.maxTokens`）。 */
function workerEngineModelParams(engineModelMetadata) {
  const block = read('worker.js').match(PARAMS_MARKERS);
  assert.ok(block, 'worker.js 的 #309:engine-model-params 标记没了');
  return new Function('engineModelMetadata', 'task', `return { config: {${block[1]}} };`)(
    engineModelMetadata, '继续收尾',
  );
}

/** 生产同一条折叠策略（#392 段求值后拿 `.context`）——本单在它之上**只加** `summarizerBudgetMs` / `budgetTokens`。 */
function workerFoldingContext() {
  const block = read('worker.js').match(CTX_MARKERS);
  assert.ok(block, 'worker.js 的 #392:context-strategy 标记没了');
  return new Function('assertCompactContext', `return {${block[1]}}`)(assertCompactContext).context;
}

/** 造 n 轮真形态历史（user → tool_use → tool_result），文本够长以便真折得动。 */
function historyRounds(n) {
  const messages = [];
  for (let i = 1; i <= n; i += 1) {
    messages.push({ role: 'user', content: [{ type: 'text', text: `第 ${i} 轮任务 ${'u'.repeat(500)}` }] });
    messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: `h-t${i}`, name: 'noop', input: {} }] });
    messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `h-t${i}`, content: `第 ${i} 轮结果 ${'r'.repeat(700)}` }] });
  }
  return messages;
}

/**
 * 主路每轮都发 tool_use（让 run 跑满多轮，折叠才会被触发）；摘要器那一发认「对话历史压缩器」的
 * system 文案，回一条**不自发 resolve** 的 promise ⇒ 只能被整折死线（`summarizerBudgetMs`）掐死。
 * 记下 resolve 以便 run 结束后收尾：永不 resolve 的 promise 会让 node:test 在事件循环排空时把本测试
 * 误判为悬空（`cancelledByParent`）——收尾只是让它 settle，引擎侧的 race 早已定，事后 resolve 无害。
 */
function providerWithHangingSummarizer() {
  let summarizerCalls = 0;
  const pendingResolvers = [];
  return {
    get summarizerCalls() { return summarizerCalls; },
    settle() {
      while (pendingResolvers.length > 0) {
        pendingResolvers.pop()({ content: [{ type: 'text', text: '' }], stopReason: 'end_turn' });
      }
    },
    async chat(request) {
      const isSummarizer = typeof request?.system === 'string' && request.system.includes('对话历史压缩器');
      if (isSummarizer) {
        summarizerCalls += 1;
        return new Promise((resolve) => { pendingResolvers.push(resolve); });
      }
      return {
        content: [{ type: 'tool_use', id: `c${Math.random().toString(36).slice(2)}`, name: 'noop', input: {} }],
        stopReason: 'tool_use',
      };
    },
  };
}

/** 跑一次真折叠，用极小的 `summarizerBudgetMs` + 不自发 resolve 的摘要器逼出真超时。 */
async function runSummarizerTimeoutScene({ summarizerBudgetMs = 50, budgetTokens = 800 } = {}) {
  const provider = providerWithHangingSummarizer();
  // 与生产同一份 context（含 keepRounds），只加两个本单要的键：极小的整折死线 + 够小的工作集（逼折叠发生）。
  const context = { ...workerFoldingContext(), summarizerBudgetMs, budgetTokens };
  let err;
  // ⚠ 引擎的预算死线用的是 **unref** 计时器：若没有别的 ref 句柄挂住事件循环，循环会在
  // `runToolLoop` 的 reject 还没触发前就排空 ⇒ node:test 报 `cancelledByParent`。用一个 ref 的
  // keepalive 定时器撑到死线 fire（然后 finally 里清掉），run 才能干净地抛错被接住。
  const keepalive = setInterval(() => {}, 5);
  try {
    await runToolLoop({
      provider,
      executeTool: async () => 'noop 结果',
      onFoldSummary: () => {},
      config: {
        input: { messages: historyRounds(40), initialUserMessage: '继续收尾' },
        run: { runId: 'sess-budget-facts', maxRounds: 12, completion: false },
        folding: { context },
        ...workerEngineModelParams({ context_window: 200_000, max_output_tokens: 200 }).config,
      },
    });
    // 不该正常返回：摘要器超时应把 run 打成终局失败。
    assert.fail('期望 runToolLoop 因摘要器超时抛错（终局 summarizer_failed），却正常返回了');
  } catch (e) {
    err = e;
  } finally {
    provider.settle(); // 收尾挂起的摘要器 promise，避免 node:test 把本测试当悬空 promise 取消
    clearInterval(keepalive); // 撤掉 keepalive ⇒ 事件循环排空，测试干净结束
  }
  return { err, provider };
}

test('0.36 真引擎：摘要器超时 ⇒ 终局 summarizer_failed + error.details 带真预算事实', async () => {
  const { err, provider } = await runSummarizerTimeoutScene({ summarizerBudgetMs: 50 });

  // 前置：摘要器真的被调过（折叠确实发生了，不是「根本没折所以没超时」）。
  assert.ok(provider.summarizerCalls >= 1, '摘要器一次都没被调用 ⇒ 折叠没触发，本判据在证假现场');

  // 终局：包装码 + 根因码 + termination.errorCode 口径不变（工单 261204-04 已钉的两层码，0.36 仍成立）。
  assert.equal(err.code, 'summarizer_failed', '包装码仍是 summarizer_failed');
  assert.equal(err.errorCode, 'summarizer_timeout', '根因码是 summarizer_timeout');
  assert.equal(err.termination?.errorCode, 'summarizer_failed', '终局 termination.errorCode = summarizer_failed');
  assert.equal(err.termination?.reason, 'failed');

  const details = err.details;
  assert.equal(typeof details === 'object' && details !== null && !Array.isArray(details), true,
    'error.details 必须是对象（宿主信封原样透传的就是它）');
  assert.equal(details.kind, 'timeout', 'details.kind 口径不变');

  // 本单的核心事实：整折死线被如实回填。
  assert.equal(details.budgetMs, 50, 'budgetMs 必须等于我们给 summarizerBudgetMs 的值（整折死线）');
  assert.ok(Number.isFinite(details.spentMs), 'spentMs 必须是有限数（从死线建立算到失败，含超窗重试）');
  assert.ok(details.spentMs >= 0, `spentMs 不能是负数，实拿 ${details.spentMs}`);

  // 关系式（指南 §2.2）：这一格走的是**引擎自带的 provider-summarizer**（我们只给 provider，没注入自己的
  // summarizer）。按上游指南 §2.4，内置摘要器分支里 `timeoutMs` / `perCallTimeoutMs` **必定在场** ⇒ 两键在场是
  // **硬断言**（typeof number 且 > 0），不再「缺席就静默跳过」——那会假绿（工单 261204-08 R1-2）。
  // 记账（改口径留账）：将来若把本格改成**宿主注入 summarizer**，这两个键会按 §2.4 转为**缺席**，届时这一格
  // 要换成**缺席断言**（`assert.ok(!('timeoutMs' in details))` 一类），而不是把下面的关系式判据整段删掉。
  assert.equal(typeof details.timeoutMs, 'number',
    `timeoutMs 必须在场且为 number（内置摘要器路径 §2.4），实拿 ${typeof details.timeoutMs}`);
  assert.equal(typeof details.perCallTimeoutMs, 'number',
    `perCallTimeoutMs 必须在场且为 number（内置摘要器路径 §2.4），实拿 ${typeof details.perCallTimeoutMs}`);
  assert.ok(details.timeoutMs > 0, `timeoutMs 必须 > 0，实拿 ${details.timeoutMs}`);
  assert.ok(details.perCallTimeoutMs > 0, `perCallTimeoutMs 必须 > 0，实拿 ${details.perCallTimeoutMs}`);
  assert.ok(details.timeoutMs <= details.perCallTimeoutMs,
    `必须 timeoutMs <= perCallTimeoutMs（这一发实际生效超时不得大于调用方传下去的剩余预算），`
    + `实拿 timeoutMs=${details.timeoutMs} perCallTimeoutMs=${details.perCallTimeoutMs}`);
});
