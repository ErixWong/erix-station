// issue #309 切片 2（runner 把模型元数据喂给 erix-agent，并**显式**发 max_tokens）的
// **行为级**回归锁 + worker 源码级防漂移锁。
//
// 为什么新开一个文件而不并进 runner/test/llm-models.test.js：本文件的判据要跑**真 runToolLoop
// + 真 createOpenAIProvider**（顶层 import erix-agent），而 llm-models.test.js 的定位是「纯函数
// 零依赖」——混进去会让那十几条纯函数用例白白背上引擎加载。纯函数判据（1/4 钳制本身）留在
// llm-models.test.js，这里只测「装配出去的值在真引擎里到底生效没有」。
//
// 技法来源：
//   - runner/test/replay-policy.test.js：真引擎 + 内存 store + 桩，**且判据用从 worker.js 源码里
//     抠出来的真值**（见下面 workerEngineModelParams）——测试里再抄一份字面量的话，「删掉 worker
//     那行」这条变异就永远测不出来。
//   - runner/test/llm-timeouts.test.js：真 provider + 假 fetchImpl ⇒ 能看见**真 HTTP 请求体**，
//     于是「显式传 max_tokens」有决策者要的那种可判证据（`payload.max_tokens`，
//     erix-agent src/providers/openai.js:56 `if (maxTokens !== undefined) payload.max_tokens = maxTokens`）。
//
// ⚠ 不要 import worker.js：它顶层有 fork / process.on 副作用（工单 §4-4 明令）。
import test from 'node:test';
// erix-agent 0.44 必需面：messages / events 两条通道的共用桩（与产品共用一把尺）。
import { createChannelStub } from '../../portal/test/fake-transcript-channels.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runToolLoop, createOpenAIProvider, computeBudget } from 'erix-agent';
import { parseHeartbeatModels, resolveRunModel, resolveModelMetadata } from '../lib/llm-models.js';

const RUNNER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(RUNNER_DIR, rel), 'utf8');
const TRANSCRIPT_KEY = 'sess-model-metadata-1';

// ---------------------------------------------------------------------------
// 1) 从 worker.js 源码抠出**真传给 runToolLoop 的**元数据入参（不是测试另抄一份字面量）
// ---------------------------------------------------------------------------

const PARAMS_MARKERS = /\/\* #309:engine-model-params:start \*\/([\s\S]*?)\/\* #309:engine-model-params:end \*\//;

/**
 * 求值 worker 的装配段：`engineModelMetadata`（resolveModelMetadata 的返回值，snake_case）
 * → 真传给引擎的 `config` 片段（erix-agent 0.28.0 起扁平写法启动期抛，数据只能住在
 * `config.<组>.<叶>`：这两个值现在的住址是 `config.metadata.modelMetadata` 与
 * `config.tuning.maxTokens`；`config.metadata.task` 与前者同组，所以求值时要喂 `task`）。
 * 元数据缺失时 worker 走 `: {}` ⇒ `metadata` 里没有 `modelMetadata` 键、`tuning` 里没有
 * `maxTokens` 键 = 「什么都不传」= 现状行为；若 worker 改成「硬塞 0」，这里就会带出 0
 * （正是变异 c 要红的地方）。
 * ⚠ 判据强度不变：本函数仍求值 worker.js 里的**真代码**（不另抄字面量），只是把它放回它
 *   真正的住址（`config` 对象内）再返回。
 */
const TASK_TEXT = 'go';
function workerEngineModelParams(engineModelMetadata) {
  const src = read('worker.js');
  const block = src.match(PARAMS_MARKERS);
  assert.ok(block,
    'worker.js 必须有一对配对的 `/* #309:engine-model-params:start|end */` 标记：'
    + '标记没了 = 装配点被搬走或删了，本文件的判据会静默失去对象（宁可先红在这里）');
  return new Function('engineModelMetadata', 'task', `return { config: {${block[1]}} };`)(
    engineModelMetadata, TASK_TEXT,
  );
}

/**
 * 从 worker 装配出来的 `config` 片段里取出**模型元数据面**（`metadata.modelMetadata` +
 * `tuning.maxTokens` 这两个叶子）——「什么都不传」= 两个键都不在。
 * 判据口径与 0.26.0 时代逐字等价（那时是 `assert.deepEqual(params, {})`：整个装配段为空），
 * 只是 0.28 之后 `task` 与 modelMetadata 同住 `metadata` 组，所以不能再拿「整个对象为空」当判据。
 */
function modelParamsOf(params) {
  const config = params?.config ?? {};
  const metadata = config.metadata ?? {};
  const tuning = config.tuning ?? {};
  return {
    ...(Object.hasOwn(metadata, 'modelMetadata') ? { modelMetadata: metadata.modelMetadata } : {}),
    ...(Object.hasOwn(tuning, 'maxTokens') ? { maxTokens: tuning.maxTokens } : {}),
  };
}

// ---------------------------------------------------------------------------
// 现场装配：内存 store + 真 createOpenAIProvider + 假 fetchImpl（记录真 HTTP 请求体）
// ---------------------------------------------------------------------------

function makeStore() {
  const records = new Map();
  return {
    // erix-agent 0.44：messages / events 两条**必需**通道（缺一个引擎开场就拒）。
    ...createChannelStub(),
    async appendRound(key, record) {
      if (!records.has(key)) records.set(key, []);
      records.get(key).push(record);
    },
    async load(key) { return [...(records.get(key) ?? [])]; },
    // ⚠ 旧 `saveRunSnapshot` / `loadLatestRunSnapshot` 桩已随 issue #640 删（0.33.0 引擎不再调）。
    async saveRunState() {},
    async loadRunState() { return undefined; },
    async markRunState() {},
  };
}

const encoder = new TextEncoder();

/** 一次就收尾的 SSE 应答（内容 'done' + finish_reason stop ⇒ end_turn，一轮就完）。 */
function sseResponse() {
  const chunks = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: 'done' } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: [DONE]\n\n',
  ];
  let i = 0;
  return {
    status: 200,
    body: new ReadableStream({
      pull(controller) {
        if (i >= chunks.length) { controller.close(); return; }
        controller.enqueue(encoder.encode(chunks[i]));
        i += 1;
      },
    }),
  };
}

/**
 * 跑一次真 runToolLoop：入参 = worker 源码抠出来的装配段（`extra` 用于变异反证时覆盖）。
 * `withComputeBudget`（切片 2b）：复现 worker 现在那条真路径——把上游预算闸注入纯函数。
 * 默认关：既有行为用例的判据一字不动（它们全是正常大窗口，闸不会改变结论）。
 * 返回真 HTTP 请求体、事件流、终局与错误，让断言能指明「红在哪」。
 */
async function runOnce({ models, extraParams = {}, withComputeBudget = false }) {
  const snapshot = parseHeartbeatModels({ models });
  const engineModelMetadata = withComputeBudget
    ? resolveModelMetadata(snapshot, { computeBudget })
    : resolveModelMetadata(snapshot);
  const params = { ...workerEngineModelParams(engineModelMetadata), ...extraParams };
  const bodies = [];
  const events = [];
  const provider = createOpenAIProvider({
    endpoint: 'https://llm.invalid/v1',
    apiKey: 'placeholder',
    model: resolveRunModel('placeholder-model', snapshot),
    fetchImpl: async (url, options) => {
      bodies.push(JSON.parse(options.body));
      return sseResponse();
    },
  });
  let result;
  let error;
  try {
    result = await runToolLoop({
      provider,
      store: makeStore(),
      // 本桩一轮就 end_turn，不会真调工具；但 0.20.0 的装配口**强制要求** executeTool
      // （orchestrator.js:546 `assembly port is missing methods: executeTool`），缺了就测不到下游。
      executeTool: async () => { throw new Error('harness: no tool call expected'); },
      onEvent: (event) => events.push(event),
      // erix-agent 0.28.0：数据只能写进 `config.<组>.<叶>`（扁平 `runId` / `maxRounds` /
      // `stream` / `completion` / `initialUserMessage` 现在**启动期就抛**）。观察者/端口仍是顶层。
      config: {
        input: { initialUserMessage: 'go' },
        run: {
          runId: TRANSCRIPT_KEY, maxRounds: 4, stream: true, completion: false,
        },
        // worker 源码抠出来的那一段（`metadata` / `tuning`）；`extraParams` 覆盖它时同样按组覆盖。
        ...(params.config ?? {}),
      },
    });
  } catch (err) {
    error = err;
  }
  return { bodies, events, result, error, params, engineModelMetadata };
}

/** 请求体里 max_tokens 的**存在性**（不传时必须整键不在，而不是 null/0 —— 决策者的「显式传」判据）。 */
function maxTokensOf(body) {
  return { present: Object.prototype.hasOwnProperty.call(body, 'max_tokens'), value: body.max_tokens };
}

const missingEvents = (events) => events.filter((e) => e?.type === 'model_metadata_missing');

// ---------------------------------------------------------------------------
// 2) 行为级：桩收到的请求体 max_tokens === 生效值
// ---------------------------------------------------------------------------

test('#309 行为级：元数据齐 ⇒ 真请求体带 max_tokens=生效值，且**不再**发 model_metadata_missing', async () => {
  const { bodies, events, error, result } = await runOnce({
    models: { main: { model: 'glm-4.6', type: 'text', context_window: 262144, max_output_tokens: 32000 } },
  });
  assert.equal(error, undefined, `run 不该失败：${String(error?.code ?? error?.message ?? error)}`);
  assert.ok(bodies.length > 0, '桩必须收到请求（引擎真的发了）');
  const probe = maxTokensOf(bodies[0]);
  assert.equal(probe.present, true, '显式传 max_tokens 的**唯一可判证据** = 请求体里有这个键');
  assert.equal(probe.value, 32000, 'max_tokens 必须等于生效值（= 钳制后的 max_output_tokens）');
  assert.deepEqual(missingEvents(events), [],
    '喂了元数据后引擎不该再发 model_metadata_missing（发了 = 压缩总开关仍没进）');
  assert.equal(bodies[0].model, 'glm-4.6',
    '回归：接元数据不得改变 resolveRunModel 的模型名语义（下行真名进请求体 model 字段）');
  assert.equal(result?.finalText, 'done');
});

test('#309 行为级：maxOut 正好等于 floor(ctx/4) ⇒ max_tokens 就是那个边界值（不被二次改动）', async () => {
  const { bodies, error } = await runOnce({
    models: { main: { model: 'glm-4.6', type: 'text', context_window: 262144, max_output_tokens: 65536 } },
  });
  assert.equal(error, undefined);
  assert.equal(maxTokensOf(bodies[0]).value, 65536);
});

test('#1181 行为级：超 1/4 的组合（ctx=262144, maxOut=200000）⇒ run 不失败，但不传元数据（无 max_tokens 键 + model_metadata_missing）', async () => {
  const { bodies, events, error, result, params, engineModelMetadata } = await runOnce({
    models: { main: { model: 'glm-4.6', type: 'text', context_window: 262144, max_output_tokens: 200000 } },
  });
  assert.equal(error, undefined, `超 1/4 不发明值、整对不传 ⇒ run 必须照跑；实际 code=${String(error?.code)} message=${String(error?.message)}`);
  assert.equal(engineModelMetadata, null, '200000 > floor(262144/4)=65536 ⇒ 纯函数返回 null（#1181 不再钳成 65536）');
  assert.deepEqual(modelParamsOf(params), {}, '装配段必须什么都不传（钳后值 65536 也不发）');
  assert.equal(maxTokensOf(bodies[0]).present, false, '请求体里必须没有 max_tokens 键（不是 65536、也不是 200000）');
  assert.equal(missingEvents(events).length, 1, '不传 = 现状可观测：引擎发恰好一条 model_metadata_missing');
  assert.equal(result?.finalText, 'done');
});

test('#1181 行为级：超 1/4 的元数据（ctx=100000, maxOut=95000）⇒ 不传元数据 run 照跑；反证原样透传必死 invalid_budget', async () => {
  // 这一条同时是「不发明值才是对的」的证据：不传 ⇒ run 照活；原样透传 95000 ⇒ 引擎在第 1 轮之前就抛 invalid_budget。
  const models = { main: { model: 'glm-4.6', type: 'text', context_window: 100000, max_output_tokens: 95000 } };
  const guarded = await runOnce({ models });
  assert.equal(guarded.error, undefined, `95000 > floor(100000/4)=25000 ⇒ 不发明值、整对不传 ⇒ run 照跑；实际 code=${String(guarded.error?.code)}`);
  assert.equal(guarded.engineModelMetadata, null, '纯函数返回 null（#1181 不再钳成 25000）');
  assert.equal(maxTokensOf(guarded.bodies[0]).present, false, '请求体里必须没有 max_tokens 键（既不是钳后 25000、也不是原值 95000）');
  assert.equal(missingEvents(guarded.events).length, 1, '不传 = 现状可观测：引擎发恰好一条 model_metadata_missing');

  const raw = await runOnce({
    models,
    extraParams: {
      config: {
        metadata: { modelMetadata: { contextWindowTokens: 100000, maxOutputTokens: 95000 } },
        tuning: { maxTokens: 95000 },
      },
    },
  });
  assert.equal(raw.error?.code, 'invalid_budget',
    `原样透传必须是 invalid_budget（红得有内容）；实际 code=${String(raw.error?.code)} message=${String(raw.error?.message)}`);
  assert.equal(raw.bodies.length, 0, 'invalid_budget 在启动期抛出 ⇒ 一次请求都不会发出去（= 第 1 轮之前就死）');
});

test('#309 行为级：ctx 缺失支路 ⇒ 请求体里**没有** max_tokens 键，且引擎发 model_metadata_missing（= 现状）', async () => {
  const { bodies, events, error, params } = await runOnce({
    models: { main: { model: 'glm-4.6', type: 'text', max_output_tokens: 4096 } },
  });
  assert.equal(error, undefined);
  assert.deepEqual(modelParamsOf(params), {},
    'ctx 读不到时 worker 必须**什么都不传**（改成硬塞 0 就红在这里；见下一条为什么不能塞 0）');
  assert.equal(maxTokensOf(bodies[0]).present, false,
    '没钳到值时请求体里必须整键不在（保持现状：输出上限退回 provider 默认/引擎 4096 口径）');
  assert.equal(missingEvents(events).length, 1,
    '这条同时证明「不传 modelMetadata = 现状」：引擎自己发**恰好一条**一次性诊断事件');
  assert.equal(bodies[0].model, 'glm-4.6', '模型名语义仍然不变');
});

test('#309 行为级反证：ctx 缺失时若硬塞 0 ⇒ 引擎 invalid_budget、一个请求都不发（所以只能「不传」）', async () => {
  const forced = await runOnce({
    models: { main: { model: 'glm-4.6', type: 'text' } },
    extraParams: {
      config: {
        metadata: { modelMetadata: { contextWindowTokens: 0, maxOutputTokens: 0 } },
        tuning: { maxTokens: 0 },
      },
    },
  });
  assert.equal(forced.error?.code, 'invalid_budget',
    'context_window: 0 过不了 computeBudget 的 `<= 0` 判据 ⇒ 「不传」支路不许改成塞 0');
  assert.equal(forced.bodies.length, 0, 'run 第 1 轮之前就死：没有任何请求体可断言');

  const statusQuo = await runOnce({ models: { main: { model: 'glm-4.6', type: 'text' } } });
  assert.equal(statusQuo.error, undefined, '同一份下行，「不传」是能跑的（= 现状行为）');
  assert.equal(missingEvents(statusQuo.events).length, 1);
});

// ---------------------------------------------------------------------------
// 3) 防漂移：camelCase 三键只在 worker 构造引擎入参那**一处**（源码级，不 import worker）
// ---------------------------------------------------------------------------

/** 剥掉注释（只剥**整行**注释与块注释，避免误伤 URL 字符串）后剩下的代码文本。 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/^[ \t]*\/\/.*$/gm, ' ');
}

const countOccurrences = (text, needle) => (typeof needle === 'string'
  ? text.split(needle).length - 1
  : (text.match(new RegExp(needle.source, 'g')) ?? []).length);

// ---------------------------------------------------------------------------
// 2b) issue #316：形态归一（数字串/整值浮点）在真引擎里生效 —— 压缩不再静默关
// ---------------------------------------------------------------------------

test('#316 行为级【#316 判据本体】：context_window 存成数字串 ⇒ 归一后一路生效：请求体带 max_tokens、不发 model_metadata_missing', async () => {
  // 修复前（main 631bc46 上主 agent 的探针已复现）：`ctx:"262144"` 在解析层**整键丢掉** ⇒ resolved=null
  // ⇒ 装配段「什么都不传」⇒ 引擎压缩总开关不进入、输出上限退回 4096，而门户列表明明显示着 262144。
  // 今天：入口归一成正整数 ⇒ 真引擎收到这对值 ⇒ 压缩开关真的进了（本文件里「压缩开」的唯一可判证据）。
  const { bodies, events, error, params, engineModelMetadata, result } = await runOnce({
    models: { main: { model: 'glm-4.6', type: 'text', context_window: '262144', max_output_tokens: 32768 } },
    withComputeBudget: true,   // 复现 worker 的真路径：用**真** computeBudget 闸，不桩（不抛 = 引擎认这对值）
  });
  assert.equal(error, undefined, `run 不该失败：code=${String(error?.code)} message=${String(error?.message)}`);
  assert.deepEqual(engineModelMetadata,
    { context_window: 262144, max_output_tokens: 32768 },
    '前置诊断：数字串窗口经入口归一后必须过纯函数（这里拿到 null = #316 复发）');
  assert.equal(typeof engineModelMetadata.context_window, 'number', '递给引擎的必须是 number，不是原字符串');
  assert.deepEqual(modelParamsOf(params), {
    modelMetadata: { contextWindowTokens: 262144, maxOutputTokens: 32768 },
    maxTokens: 32768,
  }, 'worker 装配段必须传出这对值（空对象 = 压缩又静默关了）');
  assert.ok(bodies.length > 0, '桩必须收到请求');
  assert.equal(maxTokensOf(bodies[0]).present, true, '显式传 max_tokens 的唯一可判证据 = 请求体里有这个键');
  assert.equal(maxTokensOf(bodies[0]).value, 32768, 'max_tokens = 生效值');
  assert.deepEqual(missingEvents(events), [],
    '压缩开关进去了 ⇒ 引擎不再发 model_metadata_missing（发了 = #316 的病症没好）');
  assert.equal(bodies[0].model, 'glm-4.6', '模型名语义仍不变');
  assert.equal(result?.finalText, 'done');
});

test('#316 行为级：真小数窗口（配错）依旧走「什么都不传」= 现状，而不是 floor 一个管理员没填的数', async () => {
  const { bodies, events, error, params } = await runOnce({
    models: { main: { model: 'glm-4.6', type: 'text', context_window: 262144.5, max_output_tokens: 32768 } },
    withComputeBudget: true,
  });
  assert.equal(error, undefined, '配错元数据最多让压缩关掉，绝不能把 run 弄死');
  assert.deepEqual(modelParamsOf(params), {}, '真小数 ⇒ 入口就丢掉 context_window ⇒ 整对不传（不 floor、不兜 0）');
  assert.equal(maxTokensOf(bodies[0]).present, false, '请求体里整键不在（= 现状）');
  assert.equal(missingEvents(events).length, 1, '压缩关掉仍可观测：恰好一条一次性诊断事件');
});

test('#1181 告警文案：不可用支路 warn 点名「max_tokens 设置不合理」并列全四种成因', () => {
  // #1181 后不再有钳制，只有一条「不可用支路」warn。源码级钉它把四种成因都点名，且说清「run 照跑、压缩关」，
  // 而不是把运维引向「portal 根本没发」这条错路（#316 的告警面教训）。
  const body = stripComments(read('worker.js'));
  assert.match(body, /max_tokens 设置不合理/, '统一前缀必须点名「设置不合理」');
  assert.match(body, /context_window 缺失或形态非法/, '成因①：窗口缺失/形态非法（含入口丢键，两面都点）');
  assert.match(body, /parseHeartbeatModels/, '把运维指向形态归一/判据所在');
  assert.match(body, /max_tokens\(max_output_tokens\) 缺失或形态非法/, '成因②：max_tokens 缺失/形态非法（缺值不兜底）');
  assert.match(body, /超过 context_window 的 1\/4/, '成因③：超 1/4');
  assert.match(body, /预算非正/, '成因④：形态合法未超 1/4 但上游闸抛 ⇒ 预算非正');
  assert.match(body, /run 照跑，引擎压缩保持关闭/, '必须说清后果：run 照跑、压缩关（不 fail fast）');
});

test('#309 防漂移：camelCase 三键在 worker.js 里各只出现 1 次，且全在 #309 装配段内', () => {
  const src = read('worker.js');
  const block = src.match(PARAMS_MARKERS);
  assert.ok(block, 'worker.js 少了 #309 装配段的成对标记（映射点没了 = 命名纪律无从谈起）');
  const code = stripComments(src);
  const blockCode = stripComments(block[1]);
  for (const key of ['contextWindowTokens', 'maxOutputTokens', 'maxTokens']) {
    const total = countOccurrences(code, key);
    const inside = countOccurrences(blockCode, key);
    assert.equal(total, 1,
      `worker.js 里 \`${key}\` 必须**恰好 1 次**（映射点唯一），实际 ${total} 次 = 有人另起了一处改名`);
    assert.equal(inside, 1,
      `那唯一一次必须在 \`/* #309:engine-model-params */\` 段内（\`${key}\` 实际段内 ${inside} 次）`);
  }
  // 第四个名字：决策者点名禁止的拼写不得出现在装配段里（避免又造一套同义变量）。
  // ⚠ 必须用词边界：子串匹配会被引擎自己的 `maxOutputTokens` 误伤（它开头就是 maxOut）。
  for (const alias of ['outputBudget', 'maxOut', 'outLimit']) {
    assert.equal(countOccurrences(blockCode, new RegExp(`\\b${alias}\\b`)), 0,
      `装配段里不许出现第四个名字：${alias}`);
  }
});

test('#309 防漂移：装配段确实在 runToolLoop 调用里，且 worker 走的是纯函数 + MSG.LOG（不新增事件类型）', () => {
  const src = read('worker.js');
  const callAt = src.indexOf('await runToolLoop({');
  const blockAt = src.search(PARAMS_MARKERS);
  assert.ok(callAt >= 0, 'worker.js 必须仍有一处 `await runToolLoop({`');
  assert.equal(src.indexOf('await runToolLoop({', callAt + 1), -1,
    'runToolLoop 只能有一处调用点（多一处 = 元数据入参得在两处同步，本单的锁只钉了一处）');
  assert.ok(blockAt > callAt, '#309 装配段必须在 runToolLoop 的实参对象里，不在别处');

  // 判据必须在纯函数里：worker 只 import + 调用，不许就地重算 1/4。
  assert.match(src, /import \{[^}]*\bresolveModelMetadata\b[^}]*\} from '\.\/lib\/llm-models\.js'/,
    'worker 必须从 lib/llm-models.js 引入 resolveModelMetadata（钳制住纯函数里，否则测不住）');
  // #1181：worker 不再钳制，floor(ctx/4) 只用于「告警文案」点名 1/4 上限——决策（返回 null）仍在纯函数
  // （行为级用例钉死）。故这里不再禁止 floor/4，只锁「决策不落在 worker 的告警支路」。
  // 告警走现成 IPC LOG，**不新增事件类型**。#1181 后只剩「不可用支路」一条 warn，取它再核内容。
  const warnBranch = src.match(/if \(!engineModelMetadata && msg\.models\?\.main\) \{([\s\S]*?)\n  \}/);
  assert.ok(warnBranch, 'worker 必须有「if (!engineModelMetadata && msg.models?.main) { … }」这条不可用支路');
  const warnBody = stripComments(warnBranch[1]);
  assert.match(warnBody, /type: MSG\.LOG/, '告警必须走现成 IPC MSG.LOG（本单不新增事件类型）');
  assert.match(warnBody, /level: 'warn'/, '级别必须是 warn（不升级成 error，run 照跑）');
  assert.match(warnBody, /max_tokens 设置不合理/, '告警文案必须点名「max_tokens 设置不合理」（#1181）');
  assert.doesNotMatch(warnBody, /resolveModelMetadata\s*\(/, '告警支路不得再调纯函数重算判据（决策只在装配处一次）');
  assert.doesNotMatch(src, /emitEvent\(\s*['"]model_metadata/,
    '元数据告警不得走 emitEvent（本单明令不新增事件类型）');
});

test('#309 上游前提：引擎仍然用 modelMetadata/maxTokens 这两个入参名（升级 erix-agent 时本文件要一起看）', () => {
  const require = createRequire(import.meta.url);
  const pkgRoot = path.dirname(path.dirname(require.resolve('erix-agent')));
  const readUpstream = (...segments) => fs.readFileSync(path.join(pkgRoot, ...segments), 'utf8');
  const upstream = readUpstream('src', 'loop', 'budget.js');
  assert.match(upstream, /candidate\.contextWindowTokens !== undefined/,
    'erix-agent modelMetadataFor 的读点变了 ⇒ worker 的入参名要跟着改，本单的断言同步更新');
  const orchestrator = readUpstream('src', 'loop', 'orchestrator.js');
  assert.match(orchestrator, /notifyModelMetadataMissing/,
    'model_metadata_missing 诊断事件仍在 ⇒ 「不传 = 可观测」这条判据仍然成立');
  // 0.23 这句写在 `orchestrator.js:3474`；**0.25.0 把 wrap-up 的 judge 请求搬进
  // `src/reflection/wrapup.js`**，改写成 spread（`...(maxTokens === undefined ? {} : { maxTokens })`）。
  // **副作用本身一个字没变**：宿主传的 maxTokens 仍继承给 wrap-up judge（工单 §3 明令「不要顺手修」）。
  // 本条钉的是「还在继承」而不是「写在哪个文件」⇒ 上游搬家时要跟着换锚点，**不许删断言**。
  const wrapup = readUpstream('src', 'reflection', 'wrapup.js');
  assert.match(wrapup, /maxTokens === undefined \? \{\} : \{ maxTokens \}/,
    '已知副作用仍在：wrap-up judge 继承宿主 maxTokens（工单 §3，不要顺手修）');
});

// ---------------------------------------------------------------------------
// 4) issue #309 切片 2b：小窗口时 1/4 钳完预算仍非正 —— 上游闸（包根 computeBudget）兜成「不传」
//    工单 §3.2（行为级 = 本单判据本体）与 §3.3（源码级：禁公式复制 + 注入必须真传）
// ---------------------------------------------------------------------------

test('#309-2b 行为级【判据本体】：ctx=1001/2000/2666 走真闸 ⇒ 不传元数据 ⇒ 请求体无 max_tokens 键 + 引擎发 model_metadata_missing + run 不失败', async () => {
  // 这三组**没有闸时**都会把值喂给引擎（钳后 250 / 原样 500 / 钳后 666），引擎的预算分别是
  // −1249 / −500 / 0 —— 全部非正 ⇒ 没有本守卫时该 FDE **每个 run 第 1 轮之前就抛 invalid_budget**。
  const smallWindows = [
    { context_window: 1001, max_output_tokens: 1000 },
    { context_window: 2000, max_output_tokens: 500 },
    { context_window: 2666, max_output_tokens: 667 },
  ];
  for (const meta of smallWindows) {
    const { bodies, events, error, result, params, engineModelMetadata } = await runOnce({
      models: { main: { model: 'glm-4.6', type: 'text', ...meta } },
      withComputeBudget: true,
    });
    assert.equal(error, undefined,
      `ctx=${meta.context_window}：兜成「不传」之后 run **必须不失败**（删掉闸/吞例外泄 ⇒ 就是这里红，`
      + `而引擎的答复是真实的 invalid_budget）；实际 code=${String(error?.code)} message=${String(error?.message)}`);
    assert.equal(engineModelMetadata, null,
      `前置诊断：ctx=${meta.context_window} 经真闸必须是 null（闸没接到 = 本单白做）`);
    assert.deepEqual(modelParamsOf(params), {}, 'worker 的装配段必须真的**什么都不传**（改成硬塞钳后值就红在这里）');
    assert.ok(bodies.length > 0, 'run 至少走了一轮（桩收到了请求）');
    assert.equal(maxTokensOf(bodies[0]).present, false,
      `ctx=${meta.context_window}：请求体里必须**没有** max_tokens 键（= 现状：输出上限退回 provider 默认）`);
    assert.equal(missingEvents(events).length, 1,
      '压缩关掉必须是**可观测**的：引擎自己发恰好一条一次性 model_metadata_missing');
    assert.equal(bodies[0].model, 'glm-4.6', '模型名语义仍不变');
    assert.equal(result?.finalText, 'done', 'run 正常收尾');
  }
});

test('#309-2b 行为级反证：同一组小窗口若硬把钳后值塞进 modelMetadata ⇒ run 死在 invalid_budget、一个请求都不发', async () => {
  // 本条是「这条守卫真的在承重」的证据：不兜 ⇒ 红得有内容（第 1 轮之前就死，且不可重试）。
  const forced = await runOnce({
    models: { main: { model: 'glm-4.6', type: 'text', context_window: 1001, max_output_tokens: 1000 } },
    withComputeBudget: false, // 纯函数仍会钳到 250（无闸），但这里直接覆盖装配段，模拟「把钳后值交出去」
    extraParams: {
      config: {
        metadata: { modelMetadata: { contextWindowTokens: 1001, maxOutputTokens: 250 } },
        tuning: { maxTokens: 250 },
      },
    },
  });
  assert.equal(forced.error?.code, 'invalid_budget',
    `硬塞 floor(1001/4)=250 时引擎预算是 −1249 ⇒ 必须抛；实际 code=${String(forced.error?.code)} message=${String(forced.error?.message)}`);
  assert.equal(forced.bodies.length, 0, '启动期就抛 ⇒ 一次请求都不会发出去（= 第 1 轮之前）');

  // 同一组合走真闸 ⇒ 能跑（对照，证明差异只在「传不传」）。
  const guarded = await runOnce({
    models: { main: { model: 'glm-4.6', type: 'text', context_window: 1001, max_output_tokens: 1000 } },
    withComputeBudget: true,
  });
  assert.equal(guarded.error, undefined);
  assert.equal(guarded.bodies.length > 0, true);

  // 反向边界：闸**不能**误伤正常窗口（否则本单会把切片 2 的成果关掉）。
  const normal = await runOnce({
    models: { main: { model: 'glm-4.6', type: 'text', context_window: 262144, max_output_tokens: 32000 } },
    withComputeBudget: true,
  });
  assert.equal(normal.error, undefined);
  assert.equal(maxTokensOf(normal.bodies[0]).value, 32000, '正常窗口照旧显式发 max_tokens=32000');
  assert.deepEqual(missingEvents(normal.events), [], '正常窗口照旧进了压缩开关（不发缺元数据事件）');
});

test('#309-2b 源码级：llm-models.js 里不许出现引擎公式常量（2000 / 0.1）——那道闸只能调上游，不能复制', () => {
  const code = stripComments(read('lib/llm-models.js')); // 注释里写公式给人看是允许的，**代码**里不许
  assert.doesNotMatch(code, /2000/, '引擎那个 2000 下限不许抄进本站（随上游版本漂）');
  assert.doesNotMatch(code, /0\.1/, '引擎那个 10% 比例不许抄进本站');
  assert.doesNotMatch(code, /Math\.ceil/, 'ceil(0.1*ctx) 这类推导属于上游，不属于本站');
  // 注入位与调用点都在：闸是**注进来**的，且拿到候选值后真的被调了（只看抛不抛）。
  assert.match(code, /function resolveModelMetadata\(\s*models,\s*\{\s*computeBudget\s*\}\s*=\s*\{\}\s*\)/,
    '第二入参必须是可选的依赖注入位（不传 ⇒ 跳过闸 = 兼容面）');
  assert.match(code, /computeBudget\(\s*\{\s*contextWindowTokens:\s*ctx,\s*maxOutputTokens:\s*candidate\.max_output_tokens\s*\}\s*\)/,
    '调用形状：**一个**对象、上游 camelCase 键、值是候选值（原样或钳后）');
  assert.match(code, /catch\s*\{[^}]*return null/, '闸抛 ⇒ 返回 null（= 什么都不传），不是返回候选值');
});

test('#309-2b 源码级：worker.js 必须从包根 import computeBudget 并作为第二入参传进 resolveModelMetadata', () => {
  const src = read('worker.js');
  const code = stripComments(src);
  assert.match(code, /import \{[^}]*\bcomputeBudget\b[^}]*\} from 'erix-agent'/,
    '闸必须与 runToolLoop 同源（包根 import），不要在本站另找实现');
  assert.match(code, /resolveModelMetadata\(\s*msg\.models,\s*\{\s*computeBudget\s*\}\s*\)/,
    '调用必须带 `{ computeBudget }` 第二入参——不传则守卫静默失效，小窗口元数据会把每个 run 炸死');
  assert.doesNotMatch(code, /computeBudget\(\s*\{\s*contextWindowTokens/,
    'worker 里不许出现 camelCase 字面量调用闸（会撞上一条防漂移用例，也是映射点唯一的要求）');

  // 不可用支路：#1181 统一为一条「max_tokens 设置不合理」warn（四种成因），MSG.LOG，不新增事件类型。
  const branch = src.match(/if \(!engineModelMetadata && msg\.models\?\.main\) \{([\s\S]*?)\n  \}/);
  assert.ok(branch, 'worker 必须有「if (!engineModelMetadata && msg.models?.main) { … }」这条不可用支路');
  const body = stripComments(branch[1]);
  assert.equal(countOccurrences(body, 'type: MSG.LOG'), 1, '所有成因共用一条 LOG（不新增事件类型）');
  assert.match(body, /level: .warn./);
  assert.match(body, /max_tokens 设置不合理/, '统一前缀点名 #1181');
  assert.match(body, /context_window 缺失或形态非法/, '成因①：窗口缺失/形态非法（#316 入口丢键，须两面都点）');
  assert.match(body, /parseHeartbeatModels/, '把运维指向形态归一/判据所在');
  assert.match(body, /max_tokens\(max_output_tokens\) 缺失或形态非法/, '成因②：max_tokens 缺失/形态非法（#1181 缺值不兜底）');
  assert.match(body, /超过 context_window 的 1\/4/, '成因③：超 1/4（点名两个数字与 context_window）');
  assert.match(body, /预算非正/, '成因④：形态合法且未超 1/4 但上游闸抛 ⇒ 预算非正');
  assert.match(body, /下行值=/, '各成因都带下行原值，运维才配得出来');
  assert.match(body, /run 照跑，引擎压缩保持关闭/, '说清后果：run 照跑、压缩关（不 fail fast）');
});
