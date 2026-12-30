// issue #392（E 片）→ issue #438 切片 B：**端到端**验「折叠 → 写注 → 注回到模型可见输入」这条链，
// 一环不许靠声称。
//
// 为什么单独立一片：A/B/C 三片各自的单测只证明自己那一段（选对策略 / 绑对作用域 / 投得出去）。
// 三片接起来有一个**任何一片都证不了**的命题：
//
//     引擎折掉 N 轮 → 宿主写下一条会话笔记 → 下一次喂给模型的请求里，这条笔记在不在？
//
// 本文件落地当天就抓到两件事，都是只有"跑一遍真引擎"才可能看见的：
//   ① **C 片原本是死光纤**：`onFoldSummary` 被塞进 `context`，而引擎从**顶层 options** 解构它
//      （`option-normalization.js` 的 `RUN_TOOL_LOOP_OPTION_NAMES`）。折叠照跑、`record.foldedFacts`
//      照落账、注**一条也不写**、且不报错。C 片自己的 13 条判据全绿——因为它们喂的是手工 payload。
//   ② 探针不能拿注的**正文第二句**去请求里找：引擎的 semantic 段渲染的是**小抄目录**
//      （`[notes 小抄目录]（note_read key=... 取全文）` + 每条一行 `key (@agent): 首行`），不是注全文
//      （全文塞回去等于把刚省下的预算再烧掉）。拿正文当探针会得出"注没回去"的**假红**。
//
// #438 切片 B 改了什么：生产策略从 `fold-statistical` 翻到 **`fold-llm`** ⇒ 本文件的现场也翻过来
// （**与生产同一个策略**，否则这一片证的是已经不存在的配置）。于是多了三条本片要证的「死代码变活」：
//   · 摘要由**真 provider 的摘要那一发**产出（桩 provider 按 system prompt 认出它，回一段可识别的
//     摘要正文）⇒ 注的正文/来源必须是 `llm` 形态，`foldedFacts.origin` 从 `mechanical` 变 `semantic`；
//   · `compaction` 事件里的 `strategyName` / `foldSummary.source` / `foldedRoundRange` 是**真折叠**的
//     形状（界面横幅与事件行读的就是这几个键）；
//   · 摘要器失败时引擎**不再降级**（0.30.0 / #661）：run 以 `failed` / `summarizer_failed` 收场，
//     宿主的 warn 出口（`summarizerFailureNotice`）被真终态驱动一次（E8）。
//
// 现场构成：真 `runToolLoop` + 桩 provider（录下每一份请求）+ 内存 store + **真** notes 工厂与
// **真**投递器（落真临时目录）+ 引擎元数据从 `worker.js` 的 `#309:engine-model-params` 标记里抠出来
// 求值（与生产同一条装配式，技法同 `model-metadata.test.js`）。
// ⚠ 预算下界不是自由参数：引擎算 `budget = cw - maxOutput - max(2000, ⌈cw×比例⌉)`
//   （`src/compact/budget.js:23-25`），预留硬底 2000 ⇒ `cw: 900` 直接 `Computed context budget must be
//   positive (got -1300)`，四格空转。`cw: 6000` 是"够小所以必然折叠、又不至于被硬底打死"的取值。
//
// ⚠ erix-agent 0.35（工单 261204-04 / S3b）重写了 E1 并新增 E1b，因为两个前提变了：
//   ① **摘要不在消息里**：`compact()` 交回的摘要住在 `foldSummary.text`，由引擎在请求组装时以
//      「历史块」插入（前缀 `HISTORY_BLOCK_PREFIX`）⇒ 旧 E1 在消息流里找摘要正文 = 结构性失配；
//   ② **历史块装不下就整块丢**：`orchestrator.js:4716-4745` 先退 `CANNOT_FIT_NOTE`，仍超预算 ⇒
//      `blockText = ""` 并发 `onObserverError(channel:"history_render", reason:"degrade_still_over_budget")`
//      ⇒ 极小窗口下「看不到摘要」是预算事实。于是 E1 用真预算（`cw: 200_000` + 400 轮长正文）证
//      「折叠对模型真的发生了」，E1b 用紧预算（`cw: 6000` + 每轮正文大到保留窗自身就超预算）证
//      「块被丢时必须响」——#392「不许静默硬删」在 0.35 只剩这一条防线。
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runToolLoop, createMemoryTranscriptStore } from 'erix-agent';

import { createNotesTools } from '../lib/notes-tools.js';
import { createFoldNoteSink } from '../lib/fold-notes.js';
import { assertCompactContext } from '../lib/compact-knobs.js';
import { foldDegradeNotice } from '../worker.js';
import { summarizerFailureNotice } from '../lib/engine-notices.js';

const RUNNER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(RUNNER_DIR, rel), 'utf8');

// ---- 夹具生命周期（#880）：谁建谁收尾，不靠进程退出 ----
// runFoldingScene 建的 notesDir（`fold-e2e-`）进 tmpDirs，afterEach 逐格 rm（**不带 force**：rm 失败当场红）。
const tmpDirs = [];
function trackTmp(dir) {
  tmpDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop(), { recursive: true, maxRetries: 3 });
  }
});
const PARAMS_MARKERS = /\/\* #309:engine-model-params:start \*\/([\s\S]*?)\/\* #309:engine-model-params:end \*\//;

/**
 * 生产同一条元数据装配式（与 model-metadata.test.js 同款技法，不另抄字面量）。
 * erix-agent 0.28.0 起这一段住在 `config` 里（`config.metadata.modelMetadata` /
 * `config.tuning.maxTokens`，`task` 与前者同组）⇒ 求值时把它放回 `config` 对象内再返回。
 */
const TASK_TEXT = '继续收尾';
function workerEngineModelParams(engineModelMetadata) {
  const block = read('worker.js').match(PARAMS_MARKERS);
  assert.ok(block, 'worker.js 的 #309:engine-model-params 标记没了，本片失去被测对象');
  return new Function('engineModelMetadata', 'task', `return { config: {${block[1]}} };`)(
    engineModelMetadata, TASK_TEXT,
  );
}

/**
 * 折叠策略从 **worker.js 的真配置**里抠（与生产同一份，不另抄）：切片 B 翻成 `fold-llm` 之后，
 * 这里如果还写 `fold-statistical`，本文件证的就是一个已经不存在的配置。
 */
const CTX_MARKERS = /\/\* #392:context-strategy:start \*\/([\s\S]*?)\/\* #392:context-strategy:end \*\//;
function workerFoldingContext() {
  const block = read('worker.js').match(CTX_MARKERS);
  assert.ok(block, 'worker.js 的 #392:context-strategy 标记没了');
  // 求值 worker 那段真代码（注入真校验器；与 fold-strategy.test.js 同一手法）
  return new Function('assertCompactContext', `return {${block[1]}}`)(assertCompactContext).context;
}

/** 摘要那一发的可识别正文（用来在请求里认出「LLM 摘要真的进了上下文」）。 */
const SUMMARY_MARKER = '【LLM 摘要】已完成：把折叠策略切到 fold-llm；验证项 A/B/C 全过。';

// ── erix-agent 0.35：历史块（工单 261204-04 / S3b）─────────────────────────────────────
// 0.35 起「摘要进上下文」的唯一落点是**历史块**（`orchestrator.js:4703-4745` 在请求组装时插入，
// 前缀是引擎常量 `HISTORY_BLOCK_PREFIX`）。0.35 的块本体是**行表**（一折一行，只渲染「标题」列 +
// `## 遗留` 首行 + 白板层）；**erix-agent 0.39.0 起改成四层梯度**（`src/compact/history-render.js`，
// 上游 #1174）：越新的折越详细，最新几折渲染成一行 `第 a–b 轮 · <title>：<description>`
//（`detailedLine`，0.39.0 `history-render.js:134-137`），更老的折依次退成 title 行与分组行——
// **不再有白板层 / 行表**。⇒ 摘要桩仍必须按引擎要求的元信息格式（`src/compact/fold-llm.js` 的
//   `标题：` / `描述：` / 分节 / `白板：`）回，否则 `titleMissing` ⇒ 详细层退化成只有轮区间的行 ⇒
//   「请求里有摘要正文」这个探针永远捕不到东西（那是摘要格式，不是「折叠没发生」）。
//
// `HISTORY_BLOCK_PREFIX` **不是包根导出**（装的 0.35.0：包根 `src/index.js` 没有它，`package.json`
// 的 `exports` 只开 `.` / `./tools` / `./contract-tests` ⇒ 深路径 import 走不通），所以这里用它在
// 引擎里的**字面值**。出处：`node_modules/erix-agent/src/compact/history-block.js:7`
// → `export const HISTORY_BLOCK_PREFIX = "【历史层·v1】";`（工单写的 history-render.js 里只有
// `CANNOT_FIT_NOTE` 等同族常量，前缀住在 history-block.js；E9 那一格守的就是这类字面值不过期）。
const HISTORY_BLOCK_PREFIX = '【历史层·v1】';

// 预算装不下时顶替历史层的说明行（**同样不是包根导出**）。出处：
// `node_modules/erix-agent/src/compact/history-render.js:53`
// → `export const CANNOT_FIT_NOTE = "（历史层：预算装不下任何记录）";`。
const CANNOT_FIT_NOTE = '（历史层：预算装不下任何记录）';

// 0.39.0 的详细层渲染成 `第 a–b 轮 · <title>：<description>` ⇒ 桩摘要的探针是**同一行**里的
// title 与 description（白板层随四层梯度那一版退场，不再做探针）。
const SUMMARY_TITLE_MARKER = '【E1摘要】折叠已发生：策略 fold-llm，验证 A/B/C 全过';
const SUMMARY_LEGACY_MARKER = '【E1摘要】遗留：portal DTO 三份测试待去过期键';
/** 摘要桩「描述：」正文的开头（E1 用在详细层的 `<description>` 位上）。 */
const SUMMARY_DESCRIPTION_MARKER = 'runner 的折叠策略已从 fold-statistical 切到 fold-llm';

/** 摘要桩正文（E1 / E1b 用；其余格仍用 `SUMMARY_MARKER`）：按 **0.35 行表时代**的出厂格式写的
 * （`标题：` / `描述：` / `## 行动` / `## 遗留` / `## 关键词` / `白板：`）。⚠ 0.39.0 起摘要器提示词只要求
 * `标题：` / `描述：` / `白板：`（上游 #1198），旧分节不再产出；这里保留旧形态是有意的：它同时证明
 * 引擎解析器对旧格式的容忍，而 E1 只拿 `标题：` 与 `描述：` 两段做探针。 */
const SUMMARIZER_V1_TEXT = [
  `标题：${SUMMARY_TITLE_MARKER}`,
  '描述：runner 的折叠策略已从 fold-statistical 切到 fold-llm；本段由桩摘要器逐字返回，用作请求体探针。',
  '## 行动',
  '跑了 runner 全量测试；折叠与注投递都验过。',
  '## 遗留',
  SUMMARY_LEGACY_MARKER,
  '## 关键词',
  'fold-llm 折叠 摘要器 历史块',
  '白板：## 事实\n折叠已发生，桩摘要器工作正常。',
].join('\n');

/** 造 n 轮真形态历史（user → tool_use → tool_result），文本长度可调以便真折得动。 */
function historyRounds(n, padUser = 500, padResult = 700) {
  const messages = [];
  for (let i = 1; i <= n; i += 1) {
    messages.push({ role: 'user', content: [{ type: 'text', text: `第 ${i} 轮任务 ${'u'.repeat(padUser)}` }] });
    messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: `h-t${i}`, name: 'noop', input: { round: i } }] });
    messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `h-t${i}`, content: `第 ${i} 轮结果 ${'r'.repeat(padResult)}` }] });
  }
  return messages;
}

/**
 * 桩 provider：录下每一份真实发出去的请求。
 *
 * ⚠ `fold-llm` 的摘要那一发**走同一个 provider**（`createProviderSummarizer` 用本 run 的 `chat`），
 * 所以必须按 **system prompt** 把它认出来单独回（引擎的摘要 system 文案首句是「你是对话历史压缩器」，
 * 见 `src/compact/provider-summarizer.js`）——否则摘要器会收到一条 `tool_use` 回复，被当成"摘要正文"
 * 落进上下文，本文件的所有断言就都在证一个假现场。
 *
 * `summarizer: 'throw'` / `'empty'` 用来造**真降级形态**（`degradeKind: timeout` / `empty_summary`）。
 */
function recordingProvider({ toolCalls = 5, summarizer = 'ok', summarizerText = SUMMARY_MARKER } = {}) {
  const requests = [];
  const mainRequests = [];
  const summarizerRequests = [];
  return {
    requests,
    mainRequests,
    summarizerRequests,
    async chat(request) {
      requests.push(request);
      const isSummarizer = typeof request?.system === 'string' && request.system.includes('对话历史压缩器');
      if (isSummarizer) {
        summarizerRequests.push(request);
        if (summarizer === 'throw') {
          throw Object.assign(new Error('summarizer timed out'), { code: 'summarizer_timeout' });
        }
        if (summarizer === 'empty') {
          return { content: [{ type: 'text', text: '   ' }], stopReason: 'end_turn' };
        }
        return {
          content: [{ type: 'text', text: summarizerText }],
          stopReason: 'end_turn',
          usage: { input_tokens: 100, output_tokens: 20 },
        };
      }
      mainRequests.push(request);
      return mainRequests.length <= toolCalls
        ? { content: [{ type: 'tool_use', id: `c${mainRequests.length}`, name: 'noop', input: {} }], stopReason: 'tool_use' }
        : { content: [{ type: 'text', text: '收尾：无新工具调用' }], stopReason: 'end_turn' };
    },
  };
}

/**
 * 一次完整现场。`semanticEnabled: false` 用来做 E5 的对照组（不接 semanticStateProvider）。
 * 返回里带 `semantic`（provider 被调次数与返回值）——归因要靠它，不能只看「请求里有注」。
 * `events` 是**真 `onEvent`** 收到的事件流（M3.2/M3.3 要的是引擎真发的形状，不是手写的）。
 *
 * 工单 261204-04 新增旋钮（E1 / E1b 用）：`contextWindowTokens` / `rounds` / `padUser` / `padResult`
 * + `summarizerText`。**默认值逐字保持原现场**（cw 6000 / 14 轮 / 500·700 / 原文案）⇒ E2–E9 不受
 * 影响；新格自己选预算量级：真预算（E1）还是紧预算（E1b）。
 * `observerErrors` 是真 `onObserverError` 收到的 `(error, context)` 对（E1b 要的就是这个）。
 */
async function runFoldingScene({
  semanticEnabled = true,
  summarizer = 'ok',
  contextWindowTokens = 6000,
  rounds = 14,
  padUser = 500,
  padResult = 700,
  summarizerText = SUMMARY_MARKER,
} = {}) {
  const notesDir = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'fold-e2e-')));
  const sessionId = 'sess-e2e-1';
  const noteTools = await createNotesTools({ scopeRef: sessionId, notesDir });
  const deliveries = [];
  const foldPayloads = [];
  const sink = createFoldNoteSink({ noteTools, runId: 'run-e2e', onDeliveryError: (e) => deliveries.push(e) });
  const onFoldSummary = async (payload) => {
    foldPayloads.push(payload);
    return sink.onFoldSummary(payload);
  };
  const provider = recordingProvider({ summarizer, summarizerText });
  const store = createMemoryTranscriptStore();
  const semantic = { calls: 0, returns: [] };
  const events = [];
  /** 真 `onObserverError` 记账处（E1b：紧预算下历史块被丢「必须响」判的就是这里）。 */
  const observerErrors = [];
  const semanticStateProvider = async (arg) => {
    semantic.calls += 1;
    const r = await noteTools.semanticStateProvider(arg);
    semantic.returns.push(r);
    return r;
  };

  const result = await runToolLoop({
    provider,
    store,
    executeTool: async () => 'noop 结果',
    ...(semanticEnabled ? { semanticStateProvider } : {}),
    // ⚠ **顶层**选项：引擎从 options 解构 `onFoldSummary`，折叠壳（`config.folding.context`）
    // 里只认数据键。塞错一层就是本文件头注释里那条死光纤。
    onFoldSummary,
    // 真 `onEvent`（与 worker.js 同一条通道）：M3.2/M3.3 的判据吃的是引擎真发的形状。
    onEvent: (event) => { events.push(event); },
    // 引擎的错账户（与 worker.js:1371 同一条钩子）：历史装不下时「响不响」只看这里。
    onObserverError: (error, context) => { observerErrors.push({ error, context }); },
    // erix-agent 0.28.0：数据只能写进 `config.<组>.<叶>`（扁平 `runId` / `maxRounds` /
    // `completion` / `initialMessages` / `initialUserMessage` / `context` 现在启动期就抛；
    // `initialMessages` 的叶子名是 `config.input.messages`，唯一登记过的别名）。
    config: {
      input: {
        messages: historyRounds(rounds, padUser, padResult),
        initialUserMessage: '继续收尾',
      },
      run: { runId: sessionId, maxRounds: 8, completion: false },
      // **与生产同一份 context**（策略名与尾窗都从 worker.js 抠）
      folding: { context: workerFoldingContext() },
      // 生产同一条元数据装配式（metadata / tuning 两组）；窗口可调（E1 要真预算，E1b 要紧预算）
      ...workerEngineModelParams({ context_window: contextWindowTokens, max_output_tokens: 200 }).config,
    },
  });

  const requestsText = provider.requests.map((r) => JSON.stringify(r ?? {}));
  const notesFiles = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p); else if (e.name.endsWith('.json')) notesFiles.push(p);
    }
  };
  walk(notesDir);
  const records = await store.load(sessionId);
  const compactionEvents = events.filter((e) => e?.type === 'compaction');
  return {
    result, requestsText, notesFiles, deliveries, sink, notesDir, records, sessionId, semantic, foldPayloads,
    events, compactionEvents, provider, observerErrors,
  };
}

const foldNoteFile = (files) => files.find((p) => /\/fold-[^/]+\.json$/.test(p));

/**
 * 从一份真请求里取出**引擎插入的历史块正文**（以 `HISTORY_BLOCK_PREFIX` 开头的那条 text 块）。
 * 必须从块本体里探，不能对整份请求 JSON 搜标记：桩摘要的正文也会被**注小抄**（E4 的对象）带进
 * 请求，在 JSON 里搜会拿到「注带回来的」当成「历史块带回来的」（假绿）。
 */
function historyBlockOf(request) {
  for (const message of request?.messages ?? []) {
    const content = message?.content;
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }]
      : (Array.isArray(content) ? content : []);
    for (const block of blocks) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.startsWith(HISTORY_BLOCK_PREFIX)) {
        return block.text;
      }
    }
  }
  return null;
}

// ── E1 前置：折叠在这个 run 里**真的发生了**，且喂给模型的是 **LLM 摘要**（不是降级/机械） ──
//
// erix-agent 0.35 重写（工单 261204-04）：旧格用 `cw: 6000` 逼折叠，并在**消息流**里找摘要正文。
// 两个前提在 0.35 都不成立了：
//   ① 摘要不再是一条消息：它住在 `foldSummary.text`，由引擎在请求组装时以**历史块**插入（
//      `orchestrator.js:4703-4745`）⇒ 旧探针「某份请求里出现摘要正文」结构性捕不到东西；
//   ② 历史块在**预算装不下**时会被**整块丢掉**（先退 `CANNOT_FIT_NOTE`，仍超 ⇒ `blockText = ""` +
//      `reportObserverError('history_render', { reason: 'degrade_still_over_budget' })`，
//      `orchestrator.js:4716-4745`）⇒ 极小窗口下「看不到摘要」是**装不下**，不是回归。
// ⇒ 本格改用最真实预算（200_000，与生产同量级）+ 「轮数够多、每轮正文够长」触发折叠，断言请求体
// 里出现 `HISTORY_BLOCK_PREFIX` 段**且含桩摘要正文**（折叠对模型真的发生了）。紧预算那一半见 E1b。
test('E1 真预算 + fold-llm：run 里真发生了折叠，摘要以历史块进了请求体（0.35 的落点是块不是消息）', async () => {
  const { requestsText, provider, result, observerErrors } = await runFoldingScene({
    contextWindowTokens: 200_000,
    rounds: 400,
    padUser: 900,
    padResult: 1300,
    summarizerText: SUMMARIZER_V1_TEXT,
  });
  assert.ok(provider.summarizerRequests.length >= 1,
    `摘要器一次都没被调用（实得 ${provider.summarizerRequests.length}）⇒ 折叠走的是机械路径或根本没折`);
  assert.ok(requestsText.length >= 2, `桩 run 至少要有两次请求（实得 ${requestsText.length}）`);
  assert.ok((result?.compactionStats ?? []).some((s) => s.foldedRounds > 0),
    '前置：引擎账上必须有折走的轮（否则下面的断言证的是「没折」而不是「折了并可见」）');

  // 真发生了折叠还不够：必须在**喂给模型的请求体**里认出引擎插的历史块，且块里带着桩摘要的正文。
  // 从块本体里探（见 `historyBlockOf` 的注释）：erix-agent 0.39.0 起历史块是**四层梯度**
  // （`src/compact/history-render.js`，上游 #1174 回正），最新几折走详细层、渲染成一行
  // `第 a–b 轮 · <title>：<description>`（详见 `detailedLine`）—— **不再有白板层 / 行表**。
  // ⇒ 探针钉新形态：`SUMMARY_TITLE_MARKER` 与 `SUMMARY_DESCRIPTION_MARKER` 必须在**同一条**
  // `第 … 轮 · <title>：<description>` 行里（title / description 分家或整行被丢都红）。
  const blocks = provider.mainRequests.map(historyBlockOf).filter((t) => t !== null);
  assert.ok(blocks.length >= 1,
    '没有任何一份请求带 `HISTORY_BLOCK_PREFIX` 段 ⇒ 摘要没进上下文（折叠对模型等于没发生，下游断言全失去对象）');
  const block = blocks[0];
  const detailLine = block.split('\n').find((line) => line.includes(SUMMARY_TITLE_MARKER));
  assert.ok(detailLine !== undefined,
    '历史块里没有桩摘要的 title ⇒ 详细层没渲染（替代物对模型不可见）');
  assert.match(detailLine, /^第 \d+–\d+ 轮 · /,
    `0.39.0 详细层应渲染成 \`第 a–b 轮 · <title>：<description>\`，实得：${detailLine}`);
  assert.ok(detailLine.includes(`：${SUMMARY_DESCRIPTION_MARKER}`),
    `详细层那一行里没带上桩摘要的描述正文（预期包含「：${SUMMARY_DESCRIPTION_MARKER}」），实得：${detailLine}`);
  assert.doesNotMatch(block, /摘要失败，已降级为统计摘要/,
    '摘要器明明回了正文，上下文里却是降级标记 ⇒ 这条路上 fold-llm 没真跑');
  // 装得下 ⇒ 不许响（与 E1b 构成一对：同一钩子，一个静默一个响）
  assert.equal(observerErrors.filter((o) => o.context?.reason === 'degrade_still_over_budget').length, 0,
    `真预算下历史块却被判「装不下」（实得 ${JSON.stringify(observerErrors.map((o) => o.context))}）`);
});

// ── E1b 紧预算：块被丢是预算事实，但**必须响**（#392「不许静默硬删」在 0.35 的另一半） ──────
// #392 那条「折叠必须留替代物、不许静默硬删」在 0.35 只在**预算装得下**时成立：装不下时引擎会把
// 整个历史块丢掉（`blockText = ""`），上下文里一个字的替代物也不剩。那时唯一的防线就是
// `onObserverError` 必须响 ⇒ 响不了就是真静默硬删。现跑现场：cw 6000 + 每轮正文够长 ⇒ 保留窗
// 自身就超预算（`compactionStats.tokensAfter` 10554 > 预算 3800）⇒ 连 `CANNOT_FIT_NOTE` 都装不下。
test('E1b 紧预算：历史块整块被丢 ⇒ 必须响（onObserverError history_render / degrade_still_over_budget）', async () => {
  const { requestsText, provider, observerErrors } = await runFoldingScene({
    contextWindowTokens: 6000,
    rounds: 8,
    padUser: 12_000,
    padResult: 20_000,
    summarizerText: SUMMARIZER_V1_TEXT,
  });
  assert.ok(provider.summarizerRequests.length >= 1,
    '前置：摘要器必须真被叫过（否则本格证的是「没折」，不是「折了但块装不下」）');
  assert.ok(requestsText.length >= 2, `桩 run 至少要有两次请求（实得 ${requestsText.length}）`);

  // ① 块被丢：每一份请求里都找不到以引擎前缀开头的历史块（连 `CANNOT_FIT_NOTE` 那一行也没留 ⇒
  //    `blockText === ""`，不是「插了一行说明」）。⚠ 不探「请求里完全没有摘要正文」：桩摘要正文还会
  //    经**注小抄**回来（E4 的对象），那不是历史块，拿它当探针会把两件事混成一件。
  const blocks = provider.mainRequests.map(historyBlockOf).filter((t) => t !== null);
  assert.equal(blocks.length, 0,
    `紧预算下仍有 ${blocks.length} 份请求带历史块（首块：${JSON.stringify(String(blocks[0] ?? '').slice(0, 120))}）`);
  assert.ok(!requestsText.some((t) => t.includes(CANNOT_FIT_NOTE)),
    '连 CANNOT_FIT_NOTE 都在请求里 ⇒ 引擎没走到「整块丢」那条分支（夹具或引擎行为变了）');

  // ② 必须响：错账户上拿到 `channel === "history_render"` + `reason === "degrade_still_over_budget"`
  //    （载荷见 `orchestrator.js:4726-4733`：`{ channel, reason, round, budgetTokens }`）
  const degraded = observerErrors.filter((o) => o.context?.channel === 'history_render'
    && o.context?.reason === 'degrade_still_over_budget');
  assert.ok(degraded.length >= 1,
    `块被丢了却没响（静默硬删，#392 的下界被破）。实得 observerErrors：`
    + JSON.stringify(observerErrors.map((o) => ({ channel: o.context?.channel, reason: o.context?.reason })))
    + `；请求数 ${requestsText.length}`);
  for (const o of degraded) {
    assert.equal(typeof o.context.round, 'number', '响的时候必须带上是哪一轮');
    assert.ok(typeof o.context.budgetTokens === 'number' && o.context.budgetTokens > 0,
      '响的时候必须带上当时的预算（运维据此判「是预算小了还是历史大了」）');
    assert.match(String(o.error?.message ?? ''), /history block degraded to CANNOT_FIT_NOTE/,
      '文案锚：退到 CANNOT_FIT_NOTE 仍超预算才会走到这一格');
  }
});

// ── E2 折一次记一次：注由**真折叠**写出，落会话作用域，形态是 llm ────────────────────
test('E2 真折叠真的写出了注（不是手工喂 payload），llm 形态：来源/策略/字节都对', async () => {
  const { notesFiles, sessionId, sink } = await runFoldingScene();
  assert.ok(sink.seq() >= 1, `引擎必须真调用过 onFoldSummary（实得 seq=${sink.seq()}）——`
    + '这一格就是当初那条死光纤：折叠照跑、回调零次、不报错');
  assert.ok(notesFiles.length >= 1, `notes 目录里应至少有一条注（实得 0）`);
  const file = foldNoteFile(notesFiles);
  assert.ok(file && file.includes(sessionId),
    `注必须落在 <notesDir>/run/<sessionId>/fold-*.json：${notesFiles.join(', ')}`);
  assert.match(path.basename(file), /^fold-\d{8}T\d{6}Z-r[^-]+-s\d+\.json$/,
    'key 必须可读、可排序，且过 store 的 SAFE_KEY（不过就被哈希成 h<digest>，顺序读不出来）');

  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(rec.scopeRef, sessionId, '作用域是会话——run 作用域下下一个 run 一行也读不到（B 片病根）');
  // #438 切片 B：来源轴从 `statistical` 变 `llm`（deriveFoldNote 的 tags 由 payload.source 派生）
  assert.deepEqual(rec.tags, ['fold', 'src:llm'],
    `来源轴必须是 llm（实得 ${JSON.stringify(rec.tags)}）⇒ 说明注还是按 mechanical 形态写的`);
  assert.equal(rec.pinned, false);
  assert.match(rec.current.content, /折走存档/);
  assert.match(rec.current.content, /来源 llm/, '注正文的「来源」段必须写 llm（不是 statistical）');
  assert.match(rec.current.content, /策略 fold-llm/, '还要写引擎策略名（#392-D 同一个口径）');
  // C15/C18 的 bytes 主口径在 llm 形态下**仍然成立**（引擎给的是 bytes，不是 chars）
  assert.match(rec.current.content, /摘掉正文 \d+ B/,
    '规模段必须用引擎真给的 bytes：llm 形态下这条口径不许退化成「规模未知」');
  assert.doesNotMatch(rec.current.content, /规模未知|\? B/, 'llm 形态下不该丢规模');
});

// ── E3 投递失败不打死 run（真折叠路径下同样成立） ────────────────────────────────
test('E3 真折叠路径下不该有投递失败，且 run 正常跑完', async () => {
  const { result, deliveries, notesFiles } = await runFoldingScene();
  assert.equal(deliveries.length, 0, `不该有投递失败：${JSON.stringify(deliveries)}`);
  assert.ok(notesFiles.length >= 1);
  assert.ok(result, 'run 必须正常返回（注是台账，失败也不该把 run 打死——见 fold-notes.test.js C8）');
});

// ── E4 闭环：注回到模型可见输入 ─────────────────────────────────────────────────
test('E4 【闭环】折叠写出的注必须出现在喂给模型的请求里（以引擎的 notes 小抄形态）', async () => {
  const { requestsText, notesFiles, semantic } = await runFoldingScene();
  const note = JSON.parse(fs.readFileSync(foldNoteFile(notesFiles), 'utf8'));
  assert.match(note.current.content, /折走存档/);

  // 探针只取**小抄行里有的东西**（`折走存档` 是注的首行，会进小抄；正文第二句不会）。
  assert.ok(requestsText.some((t) => t.includes('折走存档')),
    '注写出来了，但没有任何一份喂给模型的请求里有它 ⇒ 折叠丢的东西只有人能捡回、模型捡不回，'
    + '那就只是台账，不是闭环');
  assert.ok(requestsText.some((t) => t.includes('note_read')),
    '请求里必须带 `note_read key=…` 的取全文指引，否则模型只知道有注、拿不到注内容');
  assert.ok(semantic.calls >= 1, 'semanticStateProvider 必须真被引擎调用过（没调用 = 闭环根本没启动）');
  assert.ok(semantic.returns.some((r) => typeof r?.text === 'string' && r.text.includes('折走存档')),
    '宿主侧 provider 必须把那条折叠注渲染进小抄');
});

// ── E5 对照组：证明 E4 不是白绿 ─────────────────────────────────────────────────
test('E5 不接 semanticStateProvider 时注仍在盘上、但进不了模型输入（E4 的归因靠本格兜住）', async () => {
  const { requestsText, notesFiles } = await runFoldingScene({ semanticEnabled: false });
  assert.ok(foldNoteFile(notesFiles), '关掉 semantic 不该影响写注：投递与注入是两件事');
  assert.ok(!requestsText.some((t) => t.includes('折走存档')),
    '不接 provider 却还能在请求里看到注 ⇒ 注是从别的渠道进来的（例如折叠消息本身），E4 的归因就错了');
});

// ── E6 折叠事实同时进轮记录（引擎 #470-B/#470-D 两路都得在），且 origin 是 semantic ──
test('E6 轮记录里的 foldedFacts：text 有料（LLM 摘要），且 onFoldSummary 载荷 origin=semantic / strategy=fold-llm', async () => {
  const { records, foldPayloads } = await runFoldingScene();
  const withFacts = records.filter((r) => r?.foldedFacts?.text);
  assert.ok(withFacts.length >= 1,
    '轮记录里没有任何 foldedFacts ⇒ 账本又变回"折了但说不出折了什么"（#470-B 的回退）');
  const facts = withFacts[0].foldedFacts;
  assert.match(facts.text, /【LLM 摘要】/,
    '事实正文必须来自 LLM 摘要（降级时才会变成机械替代物）');
  // erix-agent 0.44（#1284/#1289）：内置 memory store 接了 folds 通道 ⇒ 新账本不再把
  // origin/strategy 写到轮记录的 foldedFacts 上（`load()` 只重挂 {text,title?,from,to,rounds,bytes,foldId,seq}）；
  // origin/strategy 只在折叠定稿时的 `onFoldSummary` 载荷里。判据因此改钉载荷（语义不变：
  // LLM 摘要 ⇒ origin=semantic，策略=fold-llm，不再是 mechanical）。
  const payload = foldPayloads.find((p) => typeof p?.text === 'string' && p.text.includes('【LLM 摘要】'));
  assert.ok(payload, `onFoldSummary 没收到 LLM 摘要载荷（实得 ${JSON.stringify(foldPayloads.map((p) => p?.source))}）`);
  assert.equal(payload.origin, 'semantic',
    `onFoldSummary 载荷 origin 应为 semantic（实得 ${JSON.stringify(payload.origin)}）⇒ 说明折叠仍走 mechanical 那条路`);
  assert.equal(payload.strategy, 'fold-llm');
});

// ── E7（M3.2 runner 半边）：真 compaction 事件里的策略名与摘要诊断面 ─────────────────
test('E7 真折叠发出的 compaction 事件：strategyName=fold-llm，且 foldSummary 只带诊断键', async () => {
  const { compactionEvents } = await runFoldingScene();
  assert.ok(compactionEvents.length >= 1, '这一跑里没有任何 compaction 事件 ⇒ 折叠没发生，界面横幅也没有数据源');
  const stat = compactionEvents[0].compaction;
  assert.equal(stat.strategyName, 'fold-llm',
    `事件里的实例策略名应为 fold-llm（实得 ${JSON.stringify(stat.strategyName)}）——`
    + '界面那一行「策略 fold-llm」读的就是这个键（`useEventStream.ts` 的 compaction 分支）');
  assert.ok(stat.foldedRounds >= 1);
  assert.ok(stat.tokensAfter < stat.tokensBefore, '折叠必须真的把 token 降下来（否则本条是空断言）');
  assert.equal(stat.layers?.foldLlm?.triggered, 1,
    'layers.foldLlm 必须被点亮（这是「跑的是 fold-llm 而不是统计折叠」的机读信号）');
  // ⚠ 引擎**故意**不把 `source` 放进事件里的 `foldSummary`（`compact/pipeline.js:228-232`：
  //   “只收诊断信号，`source` 不算——它已在轮记录 `foldedFacts.source` 上，再进一份只会把既有精确
  //   断言洗脏”）。所以这里钉的是**「不许在本站代码里读事件上的 foldSummary.source」**——
  //   读了就是第二个 `unshrinkable`（永不触发的推测键）。`source` 在 E6 的 foldedFacts 上验。
  assert.equal(Object.hasOwn(stat.foldSummary ?? {}, 'source'), false,
    '事件里的 foldSummary 出现了 source ⇒ 上游改了投影口径，本站读 source 的地方要重新核（包括本文件的 E6）');
  assert.equal(stat.foldSummary?.degradeKind, undefined, '摘要成功了却带着 degradeKind ⇒ 现场不干净');
  // A2 出口：摘要**成功**时绝不能报 `degraded=`（那会把每一条正常折叠都刷成降级）。
  // ⚠ 本现场（6k 窗口）里摘要输入会被 token 守卫裁（`droppedMessages: 21`）——那是**真事实**，
  //   出口报 `input clipped` 是对的；这里只钉「不许把成功说成降级」。
  const notice = foldDegradeNotice(stat);
  assert.doesNotMatch(notice ?? '', /degraded=/,
    `摘要成功却报了 degraded= ⇒ 界面上「有 LLM 摘要」与「降级」分不开：${notice}`);
  assert.equal(stat.foldSummary?.inputTruncated, true,
    '本现场（cw 6000 / keepRounds 6）摘要输入必被裁；若上游改成不裁，这里的口径要重核');
});

// ── E8（M3.2）：真摘要器失败 ⇒ **run 失败**（0.30.0 / 上游 #661 的终局口径） ────────────────
//
// 0.29 时代这一格钉的是「引擎发出 degradeKind 形态、A2 出口被真事件驱动」。**0.30.0 起那条路径没了**：
// 摘要器失败 ⇒ 引擎抛 `KitError("summarizer_failed")` ⇒ `termination.reason === 'failed'` /
// `termination.errorCode === 'summarizer_failed'`，**一个 compaction 事件都不发**，那一折一个键都不留。
// 于是本格改成钉新口径，且仍然**跑真引擎**（不是喂字面量）：
//   ① 抛错形状：`code === 'summarizer_failed'`、`termination.reason === 'failed'`、
//      `termination.errorCode === 'summarizer_failed'`、`retryable === false`；
//   ② 什么都没留下：没有 compaction 事件、轮记录里没有这一折的 `foldedFacts`（不是「降级成机械摘要」）；
//   ③ 宿主出口：`summarizerFailureNotice` 对这个终态出声（warn），且**别类失败不出声**。
test('E8 摘要器真失败 ⇒ run 以 failed / summarizer_failed 收场（不再降级），宿主 warn 出口被真终态驱动', async () => {
  // 两形态各跑一次，都是**真 provider 行为**逼出来的（0.30.0 实测的分类值）：
  //   · `throw`：摘要那一发抛 `summarizer_timeout` ⇒ `details.kind === 'timeout'`；
  //   · `empty`：摘要器回空白文本 ⇒ `details.kind === 'empty_summary'`。
  //     ⚠ 0.29 时代这一格是 `error`（引擎默认摘要器抛自己的 "returned no text"，不带
  //     `summarizer_empty_summary` 码）；0.30.0 起空摘要**单独归类**成 `empty_summary`
  //     （`classifyFoldDegradeKind` 的封闭枚举之一）⇒ 本格跟着改，不是放宽。
  for (const [summarizer, expectedKind] of [['throw', 'timeout'], ['empty', 'empty_summary']]) {
    let err = null;
    let scene = null;
    try {
      scene = await runFoldingScene({ summarizer });
    } catch (e) {
      err = e;
    }
    assert.ok(err, `${expectedKind}: 摘要器失败必须让 run 抛错（0.30 起这是终局错误，不再静默降级）`);
    // ① 抛错形状（码与终态都由引擎定义，本站只透传）
    assert.equal(err.code, 'summarizer_failed',
      `${expectedKind}: 抛错码应为 summarizer_failed（实得 ${JSON.stringify(err.code)}）`);
    assert.equal(err.retryable, false, `${expectedKind}: 摘要器失败不可重试（引擎给的 retryable: false）`);
    assert.equal(err.termination?.reason, 'failed',
      `${expectedKind}: 终态 reason 应为 failed（实得 ${JSON.stringify(err.termination?.reason)}）`);
    assert.equal(err.termination?.errorCode, 'summarizer_failed',
      `${expectedKind}: termination.errorCode 应为 summarizer_failed`);
    // 归因分类住在异常的 details 上（CHANGELOG：degradeKind 那套键搬到 details）
    assert.equal(err.details?.kind, expectedKind,
      `${expectedKind}: details.kind 应与桩 provider 造的一致（实得 ${JSON.stringify(err.details?.kind)}）`);
    // ② 什么都没留下：没有 compaction 事件（失败那一折一个键都不留 ⇒ 界面横幅没有数据源）
    const scene2 = scene;
    if (scene2) {
      assert.equal(scene2.compactionEvents.length, 0,
        `${expectedKind}: 失败的那一折不许留下 compaction 事件（留下就是把没发生的事报了）`);
    }
    // ③ 宿主出口：真终态 ⇒ 一条 warn，且文案说清「这是失败、不是降级」
    const notice = summarizerFailureNotice({
      termination: err.termination, error: { code: err.code, details: err.details },
    });
    assert.ok(notice, `${expectedKind}: 真终态必须让 summarizerFailureNotice 出声（否则运维只看到裸 failed）`);
    assert.equal(notice.level, 'warn');
    assert.match(notice.msg, /THIS RUN FAILED/);
    assert.match(notice.msg, /not a degraded statistical summary/);
    assert.match(notice.msg, new RegExp(`kind=${expectedKind}`));
  }
  // 反向：别的失败（普通 provider 错、用户停止）不许被这条嘴吞成「摘要器失败」
  assert.equal(summarizerFailureNotice({ termination: { reason: 'failed' }, error: { code: 'llm_error' } }), null);
  assert.equal(summarizerFailureNotice({ termination: { reason: 'aborted' }, error: { code: 'aborted' } }), null);
  assert.equal(summarizerFailureNotice({}), null);
});

// ── E9：本文件的桩 provider 靠**引擎摘要 system 文案**认出「摘要那一发」 ─────────────
// 为什么需要这一格：`isSummarizer` 是本片 M3 全部判据的地基（认错了就会把 `tool_use` 回复当成摘要
// 正文落进上下文，于是 E1/E2/E6/E7 全部在证一个假现场，而且是**静默**的——它们都会绿）。
// 桩里只能硬编码那句文案，所以必须有一条判据钉住「引擎源码里确实还是这句」：上游改文案 ⇒ 本格红，
// 提示同时重核本文件与 `portal/test/session-view-fold.test.js` 两处 `isSummarizer`。
// 这条与 E8 同族（§8.73 的 A2 出口也是「真事件驱动」而不是喂字面量），区别是它钉的是**夹具保真**。
test('E9 夹具保真：桩 provider 的摘要识别文案必须仍与已安装引擎一致（引擎改文案 ⇒ 本格红）', () => {
  const entry = fileURLToPath(import.meta.resolve('erix-agent'));
  let root = path.dirname(entry);
  while (root !== path.dirname(root)) {
    const pj = path.join(root, 'package.json');
    if (fs.existsSync(pj) && JSON.parse(fs.readFileSync(pj, 'utf8')).name === 'erix-agent') break;
    root = path.dirname(root);
  }
  const summarizerSrc = path.join(root, 'src', 'compact', 'provider-summarizer.js');
  assert.ok(fs.existsSync(summarizerSrc), `引擎里没有 ${summarizerSrc}（摘要器搬家了 ⇒ 本文件与 session-view-fold 的桩都要重写）`);
  const src = fs.readFileSync(summarizerSrc, 'utf8');
  // 判据不是「抄一份文案」，而是「桩用的那段子串必须仍在引擎的 DEFAULT_SUMMARY_SYSTEM 里」
  const probe = '对话历史压缩器';
  assert.match(src, /DEFAULT_SUMMARY_SYSTEM\s*=/,
    '引擎不再用 DEFAULT_SUMMARY_SYSTEM 这个常量命名摘要 system ⇒ 请重核本文件的识别姿势');
  assert.ok(src.includes(probe),
    `引擎的摘要 system 文案里已经没有「${probe}」⇒ 本文件的 isSummarizer 会认不出摘要那一发，`
    + 'E1/E2/E6/E7 会静默变成假绿。修法：改本文件与 portal/test/session-view-fold.test.js 两处识别串');
  // 反向：本文件的桩**确实**用了这段子串（防止有人改了桩却留下这条判据自证）
  const self = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8');
  assert.ok(self.includes(`includes('${probe}')`),
    `本文件的 isSummarizer 不再用「${probe}」识别摘要那一发 ⇒ 这条判据已失去对象，请重写`);
});
