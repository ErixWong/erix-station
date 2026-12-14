// issue #392（A 片）→ issue #438（切片 B）：本站**显式选折叠策略**的防漂移锁 + 行为实证。
//
// 为什么要有这个文件：本站此前连 `context` 都不传 ⇒ 超预算时引擎自己拿 `createSlidingWindowStrategy()`
// 兜底，而那条兜底**什么都不产出**（零摘要 / 零锚点 / 零占位 / 账本零事实）——真机（会话 `bdef6dd7`，
// erix-agent 0.25.0，195 轮 / 12 run）7 次整轮折叠全是 slidingWindow，`foldedSummary` 与
// `navigationRecord` 各 0 行、`summary` 恒 `"missing"`。A 片改成 `fold-statistical` 是**一行**改动，
// 而一行改动最容易被后来人以「反正折叠会自己跑」为由顺手删掉 ⇒ 判据必须能让「删掉那行」变红。
//
// #438 切片 B 把这一行从 `fold-statistical` 翻成 **`fold-llm`**，并**显式**加 `keepRounds: 6`。
// 判据方向跟着翻，**强度只增不减**：
//   · A1 `strategy` 键**必须缺席**（0.35.0 起只接受策略对象，本站不传 ⇒ 在场即红）；
//   · A2 **钉死策略名 = `fold-llm`**，且 `keepRounds` **必须显式在场且等于 6**（删掉这一行就红 ——
//     它测的是「显式写」，不是「引擎缺省也是 6」）；同格钉住「除这两项之外一个键都不许有」；
//   · A3 行为实证：这个策略真能在消息流里留下替代物（且是 LLM 那份，不是降级那份）；
//   · A4（对照组「不传 context 会落到 sliding-window 兜底」）已在 0.35.0 **整格退役**，理由写在那一格的原位；
//   · A5/A6 负例：本站**故意不传**的旋钮逐个钉「不在场」（四个上限 / `workingSetRecentRounds` /
//     `foldAtRatio` / `continuity.handoff`）。
//
// 技法照 runner/test/model-metadata.test.js：值从 **worker.js 源码里抠出来求值**，不在测试里另抄一份
// 字面量（否则「删掉 worker 那行」这条变异永远测不出来）；⚠ 不 import worker.js（顶层有 fork /
// process.on 副作用，工单明令）。
//
// 三条与本行绑定的口径（细节写在 worker.js 那段注释里，这里只钉成可执行的）：
//   ① 换策略**只**为了产出替代物，不改变折叠量（erix-agent#464 C 档未做）；
//   ② `keepRounds` 在 0.26.0 起**真被引擎读**；但 0.35/0.36 **已删掉** `?? 6` 缺省（上游 261201-06）⇒
//      「未配置」= 不注入这个键、策略走**比例路径**（`orchestrator.js:4232-4241`），既不是 0 也不是「配了 6」；
//      本站显式传 6 ⇒ 策略看到 explicit ⇒ 显式传才有意义（下面 A2 钉「键必须在场 + 值 = 6」）；
//   ③ （0.34.0 及以前）名字必须是引擎自己承认的内置名；0.35.0 起名字形态被删 ⇒ 这一③翻成「不许出现名字」。
//      等价性依据：0.34 的 `strategy: 'fold-llm'` 等价于 `factory({...options, ...foldLlmOptions})`，
//      而 0.35 的缺省路径 `resolveCompactionStrategy(undefined, …)` 是**同一条**
//      （装的 0.35.0：`src/compact/strategy-resolution.js:26-29`）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 0.35.0 起包根不再有 `BUILTIN_COMPACTION_STRATEGIES` / `BUILTIN_COMPACTION_STRATEGY_NAMES` /
// `createSlidingWindowStrategy`（策略名字形态与 sliding-window 的导出面一起退场）；仍在包根的是
// `resolveCompactionStrategy` —— 本站不传 `strategy` 时引擎走的正是它那条缺省分支。
import { resolveCompactionStrategy } from 'erix-agent';
import { assertCompactContext } from '../lib/compact-knobs.js';

const RUNNER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(RUNNER_DIR, rel), 'utf8');

const STRATEGY_MARKERS = /\/\* #392:context-strategy:start \*\/([\s\S]*?)\/\* #392:context-strategy:end \*\//;
// issue #440：`config.folding` **组层**的两个工具结果旋钮（不在 `context` 里 ⇒ 上面那对标记管不到它们）。
const TTL_MARKERS = /\/\* #440:ttl-knobs:start \*\/([\s\S]*?)\/\* #440:ttl-knobs:end \*\//;

/** 求值 worker 的 `context` 装配段（标记没了 = 装配点被搬走/删掉，判据先在这里红，不许静默失去对象）。 */
function workerContextOption() {
  const block = read('worker.js').match(STRATEGY_MARKERS);
  assert.ok(block,
    'worker.js 必须有一对配对的 `/* #392:context-strategy:start|end */` 标记：'
    + '没了就是本站又退回「不传 context ⇒ 引擎滑窗兜底 ⇒ 折叠是静默硬删」那条老路');
  // ⚠ #469 后续 A4 之后这一块包了一层 `assertCompactContext(…)`（本站走直连 `runToolLoop`，
  // 上游 #488/#493 的装配期校验一次也不会触发）。这里**注入真校验器**而不是桩 ⇒ 本用例顺带多钉
  // 一件事：worker 里那段真配置必须真能过本站自己的白名单（将来往里加个拼错的键，这里就红）。
  return new Function('assertCompactContext', `return {${block[1]}}`)(assertCompactContext).context;
}

/** 造 n 轮真形态消息（user → assistant tool_use → user tool_result），文本够长以便真的折得动。 */
function makeRounds(n) {
  const messages = [];
  for (let i = 1; i <= n; i += 1) {
    messages.push({ role: 'user', content: [{ type: 'text', text: `任务第 ${i} 轮 ${'u'.repeat(400)}` }] });
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool_use', id: `t${i}`, name: 'shell', input: { command: `cmd ${i}` } }],
    });
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: `r${i} ${'r'.repeat(600)}` }],
    });
  }
  return messages;
}

const textOf = (message) => {
  const content = message?.content;
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }]
    : (Array.isArray(content) ? content : []);
  return blocks.filter((b) => b?.type === 'text').map((b) => String(b.text ?? '')).join('\n');
};

test('#392-A1 worker 传出的 context 里 `strategy` 键必须**缺席**（0.35 起只接受策略对象）', () => {
  const context = workerContextOption();
  assert.ok(context && typeof context === 'object', 'worker 必须真的传 context（不是 undefined）');
  // 0.35.0 起 `context.strategy` 只接受**策略对象**或 `undefined`（名字形态已删）。本站不传 ⇒
  // 引擎缺省分支就是内置 fold-llm，且 `foldLlmOptions`（默认 summarizer + 三个策略层上限）由引擎注入。
  // ⇒ 判据从「是不是内置名字」翻成「这个键必须不在场」：在场即红（传字符串 = 起跑即抛）。
  assert.ok(!('strategy' in context),
    `worker 又把 strategy 传回 context 了（实得 ${JSON.stringify(context.strategy)}）⇒ 0.35 起字符串形态会抛 `
    + 'TypeError（引擎文案：the built-in strategy **name** form was removed）');
});

test('#438-B1 策略仍是 fold-llm（经引擎缺省分支），且 `keepRounds` **必须显式在场并等于 6**', () => {
  const context = workerContextOption();
  // 策略方向：切片 B 的决策（2026-11-02 决策者拍）——三处为 fold-llm 建好的面（#392-C 折叠写注 /
  // #392-D 横幅两态 / A2 降级告警）在 fold-statistical 下**结构上不可达**。翻回去 = 那三处又变死代码。
  // 0.35.0 起这个决策不再靠**本站传名字**表达：缺省策略就是引擎内置 fold-llm（A3 用
  // `resolveCompactionStrategy(undefined, { foldLlmOptions: { summarizer } })` 实证同一条路），
  // 而传字符串反而起跑即抛 ⇒ 判据是「strategy 缺席」。
  assert.ok(!('strategy' in context),
    `context 里出现了 strategy（实得 ${JSON.stringify(context.strategy)}）：0.35 起它是非法值 ⇒ `
    + '要改策略只能传策略对象，而传对象就拿不到 foldLlmOptions（默认 summarizer 与三个策略层上限都在里面）');
  // keepRounds：**测的是「显式写」，不是「引擎缺省也是 6」**。
  // 0.35/0.36 已删 `?? 6` 缺省（上游 261201-06）⇒ 删掉 worker 里这行会**掉进比例路径**（策略不再看到
  // explicit），行为**确实会变**；「键必须在场 + 值必须等于 6」这条把「必须显式传」钉住（A2 存在的全部理由）。
  assert.ok(Object.hasOwn(context, 'keepRounds'),
    'worker 里 `keepRounds: 6` 这一行被删了：引擎缺省也是 6，但那是**引擎的**决定，不是本站的'
    + '（决策者要求显式传）。删掉这行就红是这条判据存在的全部理由');
  assert.equal(context.keepRounds, 6,
    `keepRounds 必须是 6（实得 ${JSON.stringify(context.keepRounds)}）。`
    + '⚠ 两个不许写错的事实：① 不传 ≠ 0（引擎 `?? 6`）；② `estimatedTokens / budgetTokens > 2` 时'
    + '引擎会收紧成 `Math.min(配置值, 2)` ⇒ 小窗口高负载下实际会掉到 2，**这是设计不是 bug**');
  // 除这一项之外一个键都不许有（#331 死光纤守卫 + 切片 B「仍然不传」的正面表述；
  // 0.35.0 起 `strategy` 已不是合法键 ⇒ 混进来同样在这格红）
  assert.deepEqual(Object.keys(context).sort(),
    ['keepRounds', 'summarizerBudgetMs', 'summarizerTimeoutMs'],
    'context 里出现了本片没有裁定的键：每加一个键都要先证明引擎真读它（#331 那根「没人读的光纤」），'
    + '并在本文件里补一条负例判据');
});

test('#392-A3 行为实证：本站不传 strategy 时引擎走的那条缺省路，折叠后**必须**产出替代物（0.35 的落点是 foldSummary，不是消息）', async () => {
  const context = workerContextOption();
  // `fold-llm` 的工厂**必须**拿到 summarizer（0.34 的名字形态由引擎自动注入本 run 的 provider 摘要器；
  // 0.35 起这条注入发生在 `resolveCompactionStrategy(undefined, { foldLlmOptions })` 的缺省分支里）。
  // 这里注入一个桩：本格证的是「本站这份 context（不传 strategy）真能产出替代物」，引擎侧的接线由
  // `runner/test/fold-notes-e2e.test.js`（真 runToolLoop）负责，两层各管各的。
  const SUMMARY_BODY = '已把 runner 的折叠策略切到 fold-llm 并跑过测试。';
  const strategy = resolveCompactionStrategy(undefined, {
    foldLlmOptions: {
      summarizer: async () => `## 阶段\n${SUMMARY_BODY}`,
    },
  });
  const messages = makeRounds(12);
  const inputSet = new Set(messages);
  const result = await strategy.compact(messages, { keepRounds: context.keepRounds });

  assert.ok(result.foldedRounds > 0, '前置：这一格必须真的折了（否则下面的断言是空断言）');
  assert.ok(Array.isArray(result.messages));

  // foldSummary 的形态：source 必须是 llm（= 账本里 foldedFacts.origin 会是 semantic，不是 mechanical）
  assert.equal(result.foldSummary?.source, 'llm',
    `foldSummary.source 应为 "llm"（实得 ${JSON.stringify(result.foldSummary?.source)}）⇒ `
    + '账本的 foldedFacts.origin 会跟着从 mechanical 变成 semantic');

  // ① 「替代物真的产出了」在 0.35 的**落点**：`foldSummary.text`。
  // erix-agent 0.35 起摘要**不再是一条消息**：`compact()` 返回的 `messages` 里没有摘要正文，摘要住在
  // `foldSummary.text`（+ 被折原文 `foldedPayload`，随账本走），由引擎在**请求组装时**以「历史块」
  // 插入（`src/loop/orchestrator.js:4703-4745`，块前缀 `HISTORY_BLOCK_PREFIX`）⇒ 请求层那一半由
  // `fold-notes-e2e.test.js` 的 E1/E1b 证，本格只管策略层这一半。
  assert.match(String(result.foldSummary?.text ?? ''), /已把 runner 的折叠策略切到 fold-llm/,
    '替代物缺席 ⇒ 又回到「模型不知道自己少了什么」（这是 A 片存在的理由）');

  // ② **反向判据（钉住 0.35 的新事实）**：`messages` 里**不含**摘要正文。
  // 理由：摘要在 0.35 只有一个落点（请求组装时的历史块）。如果有人把摘要又塞回 `messages`（0.34 及
  // 更早的形态），它会**渲染两次**（历史块一份 + 消息一份），既白烧预算又让「上下文里有多少历史」
  // 无法账目化。同时钉「没有任何新造消息对象」：orchestrator 用**对象身份**判「本次折叠造出来的
  // 摘要」，而 0.35 的策略不再靠新对象交摘要（现跑：新对象数 0）。
  const joined = result.messages.map(textOf).join('\n');
  assert.doesNotMatch(joined, /已把 runner 的折叠策略切到 fold-llm/,
    '摘要正文出现在 messages 里 ⇒ 有人把摘要又塞回消息流，会与引擎的历史块重复渲染（0.35 的落点是历史块，不是消息）');
  assert.equal(result.messages.filter((m) => !inputSet.has(m)).length, 0,
    '0.35 的 compact() 不往 messages 里新造携带摘要的消息对象（落点改了，不许退回旧形态）');

  // ③ 降级标记：桩没抛错 ⇒ 任何地方都不该出现降级文案（扫**整个 result**，因为 0.35 里摘要不在
  // messages，只扫 joined 会扫不到）。降级形态（真抛错）由 A2 的 e2e 与 E8 单独证。
  assert.doesNotMatch(JSON.stringify(result), /摘要失败，已降级为统计摘要/,
    '桩摘要器没抛错却出现降级标记 ⇒ 这条路上 fold-llm 没真跑');

  // **尾窗真的被读**（行为面，不靠字面量）：keepRounds=6 与 keepRounds=0（全折）两发用**同一个桩
  // 摘要器**，差异只能来自那个数字。
  // ⚠ 探针不能拿「最后那轮的正文字符串」去搜：折叠的保真层会**逐字引用**被折原文（锚点节）⇒ 字符串
  //   在折完之后仍可能命中，拿它当判据会得出假绿/假红（E 片 §8.67 同形教训）。用**条数与折走轮数**。
  const allFolded = await strategy.compact(makeRounds(12), { keepRounds: 0 });
  assert.ok(allFolded.foldedRounds > result.foldedRounds,
    `keepRounds=0（全折）应折得更多（实得 ${allFolded.foldedRounds} vs ${result.foldedRounds}）`
    + ' ⇒ 否则 keepRounds 根本没被策略读（本格就是 #331 形状：写了没人读）');
  assert.ok(allFolded.messages.length < result.messages.length,
    `keepRounds=0 的消息条数应更少（实得 ${allFolded.messages.length} vs ${result.messages.length}）`);
  assert.equal(allFolded.messages.length, 1,
    'keepRounds=0 = 尾窗清到底，只剩 1 条消息（那一条是留下的**原文**，不是摘要——摘要在 foldSummary.text）');
  assert.equal(allFolded.foldSummary?.source, 'llm',
    '全折那一发同样必须交 LLM 替代物（尾窗大小不得改变「有没有替代物」）');
  assert.doesNotMatch(allFolded.messages.map(textOf).join('\n'), /已把 runner 的折叠策略切到 fold-llm/,
    '全折时摘要同样不许出现在 messages 里（反向判据对两种尾窗都成立）');
});

// ── #392-A4（整格退役，erix-agent 0.35.0 / 工单 261204-01 S1）───────────────────
// 原格：`createSlidingWindowStrategy().compact(makeRounds(12), {})` 断言「引擎兜底那条路什么都不产」，
// 作为 A1/A2 存在理由的另一半。**这里是删格，不是放宽断言**，三条理由各自都让对照对象消失：
//   ① `context.strategy` 的**名字形态已删除**（`resolveCompactionStrategy` 只收对象或 undefined，
//      见装的 0.35.0 `src/compact/strategy-resolution.js:26-31`）⇒ 无法再把名字与兜底做对照；
//   ② `sliding-window` **不再从包根导出**（`createSlidingWindowStrategy` 不在 0.35 的导出面上；
//      模块仍在引擎内，只用于预算兜底那条路）⇒ 测试连对照对象也拿不到；
//   ③ 缺省策略恒为引擎内置 fold-llm ⇒「不传 context 就会落到机械兜底、什么都不产」这个**前提**
//      本身已不成立（装的 0.35.0 `src/loop/orchestrator.js:4186-4196` 写明机械兜底与安全层
//      截断已删除，`compaction_strategy_fallback` 诊断也随之消失）。
// ⇒ 曾经的判据（A1/A2 的理由另一半）由 A1/B1 的「strategy 键必须缺席」+ A2/A3 的替代物断言承担。

// ── A5/A6：本站**故意不传**的旋钮逐个钉「不在场」 ─────────────────────────────
// 为什么不传：这些键的引擎缺省**就是**本站的裁定值（§8.73 口径：省略 = 用上游默认，写死 = 多一份
// 会漂移的副本）；`workingSetRecentRounds` 上游默认关且 #612 实测打开更贵；`foldAtRatio` 默认 1.0
// 与今天逐字等价；`continuity.handoff` 默认 off。传了就是引入未量的行为变化。
// ⚠ 判据方向是**负例**：它们一旦出现在 `context` 里就红（哪怕值恰好等于缺省），
// 因为「写死」与「省略」在漂移时是两件事。
const NOT_PASSED = [
  // 其余上限（erix-agent #488/#493）：上游缺省即本站裁定值。
  // ⚠ `summarizerTimeoutMs` 与 `summarizerBudgetMs` 已从本清单**移出**：工单 261204-03 / S3c 起它们
  //   必须显式在场（默认 30s/30s 会把整条 run 打死，实测见下面 B2b）。
  'firstByteTimeoutMs', 'maxSummaryBytes', 'maxSummaryTokens',
  // 工作集地板（#612 默认关）/ 折叠触发比例（默认 1.0）
  'workingSetRecentRounds', 'foldAtRatio',
];

test('#438-B2 四个上限 / workingSetRecentRounds / foldAtRatio 仍然**不在场**（省略 = 用上游默认）', () => {
  const context = workerContextOption();
  const present = NOT_PASSED.filter((key) => Object.hasOwn(context, key));
  assert.deepEqual(present, [],
    `这些键被写进 context 了：${present.join(', ')}。它们的引擎缺省就是本站裁定值（§8.73），`
    + '写死 = 多一份会漂移的副本；真要改得先量（②③ 闸门）并同批改本文件');
  // 反向：白名单**必须**认得它们（将来主 agent 量完要写死时，不能被本站自己的校验器拦下）
  const block = read('worker.js').match(STRATEGY_MARKERS);
  const context2 = new Function('assertCompactContext', `return {${block[1]}}`)(assertCompactContext).context;
  assert.deepEqual(Object.keys(context2).sort(),
    ['keepRounds', 'summarizerBudgetMs', 'summarizerTimeoutMs']);
});

// ── B2b（工单 261204-03 / S3c）：摘要器的两条死线必须显式抬到 60s / 300s ──────────────────
// 为什么破例写死（§8.73 本来是「省略 = 用上游默认」）：**默认值会整条 run 打死**。
// 上游缺省 = 单发 30s（`provider-summarizer.js:170`）+ 整步 30s（`fold-llm.js:618`），而这两条是
// **首发与超窗重试共享**的一条死线 ⇒ 大折叠（实测账本 ~13.6 万 token 上下文）重试那一发只剩 7.5–9.1s。
// 实测两次同一 runId：`fold summarizer timed out after 7569ms` / `9081ms`；0.35 把摘要器失败定成
// **终态错误**（不是降级）⇒ 整条 run 死。上游 `scripts/fold-e2e.mjs` 同样显式写 60s / 300s。
// 代价（写清，别当没发生）：单次折叠最坏从 30s 变 300s（只在真折叠时发生）。
test('#261204-03 摘要器两条死线显式在场且逐字等于 60s / 300s（默认 30s/30s 会整条 run 打死）', () => {
  const context = workerContextOption();
  assert.equal(context.summarizerTimeoutMs, 60_000,
    'summarizerTimeoutMs 必须是 60000（单发上限）；删掉这一行 ⇒ 退回引擎缺省 30s');
  assert.equal(context.summarizerBudgetMs, 300_000,
    'summarizerBudgetMs 必须是 300000（整条摘要步骤死线，首发与超窗重试共享）；删掉 ⇒ 退回 30s');
});

test('#438-B3 `config.continuity` / `capabilities.hooks.continuityProvider` 一个都不传（handoff 默认 off）', () => {
  const src = read('worker.js');
  // 本站在 `runToolLoop` 的 `config` 树里**没有** `continuity` 组；观察者/端口层也没有
  // `continuityProvider`。开了就由引擎当默认写者（请求里多一条 ~80 token 指令、落
  // `~/.erix/continuity/`）⇒ 属未量行为变化，本片不接（`continuity_injection_skipped` 的豁免理由也建在这条上）。
  assert.doesNotMatch(src, /^\s*continuity:\s*\{/m, 'worker 开始传 `config.continuity` 了 ⇒ continuity 那族事件的豁免理由失效，需重看');
  assert.doesNotMatch(src, /\bcontinuityProvider\b/, 'worker 开始传 `continuityProvider` 了 ⇒ 同上');
});

// ── issue #440（M2）：`folding.toolResultTtl` / `toolResultFoldMinTokens` 显式传 ──────────────────
//
// 为什么钉死这两个值：「谁在折」此前**完全**由引擎默认值（2 / 4000）决定，本站从没碰过。
// ⚠ 调大的理由是**机制**、不是实测结论：多轮任务里 `ttl = 2` ⇒ 工具结果两轮后变占位符 ⇒ 模型回头
//   引用同一份内容时**可能重读**（重复 token）；`minTokens = 4000` ⇒ 大结果先被 TTL 层折掉 ⇒ 策略层
//   （fold-llm）可能从不触发。
// ⚠ 本片**无法**用 A/B 证明收益（v0.1.46 真机基线，主 agent 量）：12 文件 × 15 128 B = 4971 token
//   （已过 minTokens=4000）、8 轮、budget ≈ 460K ⇒ **0 条 `compaction` 事件**，且
//   `round_end.usage.input_tokens` 单调递增 4891 → 10639 → 18403 → 26962 → 43266 → 55463 → 68010 → 90263
//   （TTL 若折过，input 必然回落）。引擎侧条件是叠加的（`src/compact/pipeline.js:21-26`：
//   `effectiveMaxRounds - budgetRounds > 2` 且 `lowBudgetPrompted !== true`；再加
//   `tool-result-ttl.js` 的 `age >= ttl` / `estimateTokens >= minTokens`）⇒ 当前预算下 TTL 层一次都没
//   触发。**所以「调大更省」没有被验证**，也不许拿任何一次测量声称它被验证了。
// 这两个值是**待 A/B 验证的裁定**（不是定论）：量出来更贵就删掉 `#440:ttl-knobs` 区间里那两行。

/**
 * 求值 worker 的 `#440:ttl-knobs` 段。
 * ⚠ erix-agent 0.33.0（#530 / D3）起这一段是**裸字面量**了：以前它套着一层
 * `...assertFoldingToolResultKnobs({...})`，求值时需注入那个校验器；现在本站那道重复校验已退役
 * （引擎 0.33.0 起自己校 `folding.*`），区间里只剩两行赋值 ⇒ 直接求值即可。
 * **判据强度未变**：下面 B4/B5 钉的仍是「两个键必须在场 + 值来自 lib/fold-knobs.js（TTL 12 / 按窗口比例） + 只允许这两个键」，
 * 不依赖本站的校验器（删任一行依旧当场红：键不在场 ⇒ B4 红；挪出区间 ⇒ B5 红）。
 */
function workerTtlKnobs() {
  const block = read('worker.js').match(TTL_MARKERS);
  assert.ok(block,
    'worker.js 必须有一对配对的 `/* #440:ttl-knobs:start|end */` 标记：'
    + '没了就是 A/B 回退点丢了（工单要求这两个值集中在一处、一行可删）');
  // 区间内不许再出现函数调用包装：出现就说明有人把本站校验器又塞回来了（引擎已经校了）。
  assert.doesNotMatch(block[1], /assertFoldingToolResultKnobs/,
    '0.33.0 起引擎自己校 `folding.*`，本站那道重复校验已退役（见 lib/compact-knobs.js 同段）：'
    + '把包装塞回来 = 两套校验重叠，会错的是不生效的那一半');
  return new Function(`return {${block[1]}}`)();
}

test('#440-B4 worker 显式传两个折叠旋钮，且值与 lib/fold-knobs.js 同源（删掉任一就红）', async () => {
  const { TOOL_RESULT_TTL_ROUNDS, foldMinTokensFor } = await import('../lib/fold-knobs.js');
  // 261214-29：尺寸阈值不再是写死的 30000，改成**按上下文窗口比例**算（决策者：写死一个数对
  // 262k / 512k 两种模型不是同一件事）⇒ 判据钉的是「值来自 foldMinTokensFor + 传的是本 run 的窗口」。
  assert.equal(TOOL_RESULT_TTL_ROUNDS, 12, 'TTL 轮数常数被改了（12 轮 = 子 run 8 轮预算内不折）');
  assert.equal(foldMinTokensFor(262144), 16384, '262144 窗口 ⇒ 16384（1/16）');
  assert.equal(foldMinTokensFor(512000), 32000, '512000 窗口 ⇒ 32000（1/16）');
  assert.equal(foldMinTokensFor(undefined), 30000, '拿不到窗口 ⇒ 回退 30000');
  const src = read('worker.js');
  assert.match(src, /import \{ foldMinTokensFor, TOOL_RESULT_TTL_ROUNDS \} from '\.\/lib\/fold-knobs\.js'/,
    'worker 必须从 lib/fold-knobs.js 取这两个旋钮（第二份常量 = 会漂的第二本账）');
  assert.match(src, /const foldMinTokens = foldMinTokensFor\(engineModelMetadata\?\.context_window\);/,
    '尺寸阈值必须按**本 run 的模型上下文窗口**现算（写死一个数 = 回到 261214-27 之前那个毛病）');
  const block = src.match(TTL_MARKERS);
  assert.ok(block, 'worker.js 的 `#440:ttl-knobs` 标记没了');
  assert.match(block[1], /toolResultTtl:\s*TOOL_RESULT_TTL_ROUNDS\b/, '标记区间里必须写着 toolResultTtl: TOOL_RESULT_TTL_ROUNDS');
  assert.match(block[1], /toolResultFoldMinTokens:\s*foldMinTokens\b/, '标记区间里必须写着 toolResultFoldMinTokens: foldMinTokens');
  // 区间里只许有这两个键（多一个就要先证明引擎真读它）
  const keys = [...block[1].matchAll(/([A-Za-z][A-Za-z0-9_]*)\s*:/g)].map((m) => m[1]).sort();
  assert.deepEqual(keys, ['toolResultFoldMinTokens', 'toolResultTtl'],
    `folding 层出现了本片没有裁定的旋钮：${JSON.stringify(keys)}`);
  // 反向：它们**不在** `context` 里（那是另一层）
  const context = workerContextOption();
  for (const key of ['toolResultTtl', 'toolResultFoldMinTokens']) {
    assert.ok(!Object.hasOwn(context, key),
      `${key} 跑到 context 里了：它是 \`config.folding\` 的叶子，不是 \`folding.context\` 的子键`);
  }
});

test('#440-B5 源码级：这两个键只出现在 `#440:ttl-knobs` 标记区间内（A/B 回退 = 删一处）', () => {
  const src = read('worker.js');
  const block = src.match(TTL_MARKERS);
  assert.ok(block, 'worker.js 的 `#440:ttl-knobs` 标记没了');
  const regionStart = src.indexOf('/* #440:ttl-knobs:start */');
  const regionEnd = src.indexOf('/* #440:ttl-knobs:end */');
  assert.ok(regionStart > 0 && regionEnd > regionStart, '标记必须成对且顺序正确');
  for (const key of ['toolResultTtl', 'toolResultFoldMinTokens']) {
    // 只数**赋值形态**（`key:`），不数注释里的散文提及。
    const hits = [...src.matchAll(new RegExp(`\\b${key}\\s*:`, 'g'))].map((m) => m.index);
    assert.equal(hits.length, 1,
      `\`${key}:\` 在 worker.js 里出现 ${hits.length} 次（应恰好 1 次）：重复出现 = A/B 回退点不止一处`);
    assert.ok(hits[0] > regionStart && hits[0] < regionEnd,
      `\`${key}\` 出现在 #440 标记区间之外（index ${hits[0]}）⇒ A/B 回退点被搬走了`);
  }
  assert.doesNotMatch(block[1], /context\s*:/, '`folding.context` 不许搬进这个区间（两套标记各管各的）');
});

