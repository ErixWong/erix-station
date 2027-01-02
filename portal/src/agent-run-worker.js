// portal/src/agent-run-worker.js —— portal 执行器的 **Worker 脚本**（issue #1362 切片 3a，§5.7）。
//
// 由 `agent-run.js` 用 `node:worker_threads` 起（每 run 一个），`workerData` 携带本 run 的 init：
//   { runId, sessionId, storeKey, provider:{baseUrl,apiKey,model}, toolDeclarations:[], timeouts }。
// 职责（只 report、不写库——单写者 = portal 主线程，§6.6）：
//   · 用 `createAgentProvider` 造 provider（api key 只在 Worker 内存，§5.7）；
//   · 用 **store 代理**（把每个 store 方法经 MessagePort 转发主线程、await 回包）跑 `runToolLoop`——
//     pg client 不能跨 Worker 共享，故 store 落主线程（取舍见 `agent-run.js` 头注，§5.7/§6.6）；
//   · 事件经 IPC 上报（碎片/事实由主线程按 `eventTierOf` 分流，Worker 不带 seq——seq 由 portal 分配）；
//   · 收到 `abort` 消息 ⇒ `signal.abort()`：`runToolLoop` 不抛，resolve `termination.reason='aborted'`；
//   · 终态经 `{type:'terminal', ...}` 上报；异常经 `{type:'terminal', status:'failed', ...}` 上报后退出。
//
// 3a 范围已补上 3b：`tools: toolDeclarations`（portal 把 `tool_snapshot` 裁剪后随 init 下发），
// `executeTool` 经 `tool_call`/`tool_result` 消息中继到主线程（§6.2），并行上限 4（§5.7）。
//
// 3c-1 补上工具面的**第二项与 system prompt**（§6.1/§6.5）：
//   · 工具面 = caller 声明 + 内置 `recall_read`，**白名单在代码里**（`createWorkerToolSurface`）：
//     没有 readFile/shell/tree/edit/writeFile、没有 note_*、没有 recall_ask、没有 MCP/场景工具/delegate，
//     容器能力一律不进（`recall_read` 的账本读取经 store 代理 IPC，主线程仍是唯一 DB 边，§6.6）；
//   · `config.input.system` = `buildAgentSystemPrompt(...)`（platform-fixed，caller 声明只作数据，§6.5）。

import { parentPort, workerData } from 'node:worker_threads';
import { runToolLoop, createBuiltinRecallTools } from 'erix-agent';
import { createAgentProvider } from './agent-provider.js';
import { buildAgentSystemPrompt, RECALL_TOOL_NAME } from './agent-prompt.js';
// §6.4（工单 270102-26）：工具结果进模型上下文前的 untrusted-data 包裹（零依赖纯函数模块）。
import { wrapUntrustedToolResult, unwrapUntrustedToolResult, newUntrustedToolResultNonce, wrapLegacyToolResultsInRecords } from './agent-untrusted.js';

const init = workerData ?? {};
const { runId, storeKey, provider: providerCfg, toolDeclarations = [] } = init;

// ── store 代理：每个方法 → MessagePort 一问一答（主线程是唯一 DB 边）──────────────────
// 做成可注入的工厂（评审 cp-2701020035-p4teys P2）：requestId 配对与回包错误→抛错这段 IPC 口径
// 以前只能被真 Worker 冒烟间接触碰（那边主线程统一回错误，所以下行只测了 reject 一半）。
// 抽开后：真 `buildStoreProxy` + 假 `callStore` 就能钉住「`recall_read` 真的经 IPC 读账本」这条腿，
// 而真 Worker 冒烟继续守「真 postMessage 下不挂死」。语义逐字不变。
export const STORE_METHODS = [
  'appendRound', 'load', 'loadRawRows', 'appendEvent', 'loadEvents',
  'appendMessage', 'loadMessages', 'appendFold', 'loadFolds',
  'loadByDedupKey', 'loadMaxRound',
  'appendRecoveryRow', 'listRecoveryRows', 'clearRecoveryRows', 'recall',
];

/**
 * store 代理的 IPC 通道本体：`callStore` 发 `{type:'store', requestId, method, args}` 并等配对回包，
 * `handleResult` 按 `requestId` 结帐（成功 resolve `result`；失败 reject 一个带 `code`/`name` 的 Error，
 * 口径§5.7：错误只过 `{name,message,code}`）。找不到等待者的回包 ⇒ `false`（不重复结、不抛）。
 * @param {{ post: (msg: object) => void }} opts
 */
export function createStoreProxyChannel({ post }) {
  if (typeof post !== 'function') throw new TypeError('store proxy channel requires post to be a function');
  let seqCounter = 0;
  const pending = new Map();
  function callStore(method, args) {
    return new Promise((resolve, reject) => {
      const requestId = `s${++seqCounter}`;
      pending.set(requestId, { resolve, reject });
      post({ type: 'store', requestId, method, args });
    });
  }
  function handleResult(msg) {
    const p = pending.get(msg?.requestId);
    if (!p) return false;
    pending.delete(msg.requestId);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(Object.assign(new Error(msg.error?.message ?? 'store error'), { code: msg.error?.code, name: msg.error?.name }));
    return true;
  }
  return { callStore, handleResult, pendingSize: () => pending.size };
}

/** 引擎 store 接口形状的代理：每个方法 ⇒ 同名 `callStore(method, args)`。`callStoreFn` 可换（测试接假通道）。 */
export function buildStoreProxy(callStoreFn = callStore) {
  const store = { __requestIdFromParent: true };
  for (const method of STORE_METHODS) {
    // §6.4（270102-26 评审 High）：pre-v2 的旧账本里 `tool_result` 是裸文本，续跑重放会绕过包裹。
    // 引擎 resume 只经 `load` / `loadRawRows` 读账本 ⇒ 在这两个**读面**上把裸结果补包（确定性 nonce，
    // 所以 fold 的 `loadRawRows()` 与 `load()` 文本一致）。已包过的不动；无裸 tool_result 的账本
    // ⇒ 原引用原样返回（行为逐字不变）。这层只改递给引擎的那一份，**不写回存储**：主线程
    // `agent-store.js`、history DTO、SSE 与 `agent_tool_calls.result` 仍是原始裁剪值。
    store[method] = (method === 'load' || method === 'loadRawRows')
      ? async (...args) => wrapLegacyToolResultsInRecords(await callStoreFn(method, args))
      : (...args) => callStoreFn(method, args);
  }
  return store;
}

// 真 Worker 里的那一条通道（`post` 只在被调用时才碰 parentPort ⇒ 主线程 import 本模块不会错）。
const storeChannel = createStoreProxyChannel({ post: (msg) => parentPort.postMessage(msg) });
const callStore = storeChannel.callStore;

// ── abort：主线程发 `abort` ⇒ 断 controller（runToolLoop 走 aborted 终态，不抛）───────
const controller = new AbortController();

// ── 事件上报：不带 seq（主线程分配）；碎片/事实由主线程按 tier 分流──────────────────
function emit(event) {
  parentPort.postMessage({ type: 'event', runId, event });
}

// ── caller 工具中继的 Worker 侧（§5.7/§6.2，切片 3b）────────────────────────────────────
// 引擎调用形状 `{ id, name, input, context, signal }`，结果只认三种规范形：`string` /
// `{ content, metadata?, success? }` / 抛错。本通道只做三件事：把调用经 IPC 转给主线程（那边
// 落账 + 等 caller）、按 callId 等回包、把回包翻成引擎认识的形（失败用 `success:false` 而不是
// 抛错——工具错误不能弄死 run，§6.3）。
//
// 并行上限 4（§5.7）：闸门在 Worker 侧。主线程不为「等」占任何额度（中继不占 live/并发），
// 所以不限并发就是「多少个远端调用同时挂着」的真相——上限留在发起侧才限得住。
//
// 做成**可注入的工厂**（`post` / `timers` / `runId` / 超时都可换）而不是散在模块顶层的闭包：
// 这一段是「并行配对、abort 断等、回包丢了兜一条工具错误」的判据所在，之前只能靠 fake Worker
// 的执行器测试间接触碰，钉不住它自己的分支（评审 cp-2701011744-5p9h4c P2②）。
export const TOOL_PARALLEL_LIMIT = 4;
// 等主线程回包的兜底上限：portal 自己的工具超时（`init.toolTimeoutMs`）+ 一段宽限。
// 超过它就是「回包丢了 / 主线程忘了发」这种 bug 面：给模型一条工具错误比让 run 挂死好。
export const TOOL_REPLY_GRACE_MS = 15_000;

/**
 * run-start 的 `resume` 判定（对齐 `runner/lib/transcript-seed.js#planTranscriptSeed` 的口径）：
 * `store.load(key)` 投影出的 records 非空 ⇒ 走 resume。
 *
 * 为什么 portal 这边恒需要 true：每次起 run 前，主线程已在同一个事务里预写了
 * `input-pending` 用户轮，所以上行到 Worker 时账本**恒非空**（rounds 占用 = 1）。不传 resume
 * （引擎默认 false）时 run-start guard 以「已有轮次的旧本子不准 fresh start」直接拒起：
 * 实测报 `run_id_not_fresh`（rounds=1, events=0）⇒ run 立即 failed、工具调用永不出现。
 *
 * 为什么不能等 guard 自己排掉伪行：Worker 侧的 store 是 IPC 代理，投影伪行身上的
 * `PENDING_PROJECTION_MARKER` Symbol 经 structured clone 会丢 ⇒ Worker 眼里它就是一条真轮。
 * 上游 0.44 的 resume 路径自己剥 `pending: true` 并在开轮前物化 pending 输入，所以这里
 * 必须像 runner 一样把 resume 传进去。
 *
 * @param {unknown} records `store.load(storeKey)` 的返回（IPC 代理下应为数组）
 * @returns {boolean}
 */
export function transcriptResumeFlag(records) {
  return Array.isArray(records) && records.length > 0;
}

/**
 * Worker 递给引擎的 run 配置（抽成导出纯函数：接线形状可单测，不必起真 Worker 猜）。
 *
 * `run.completion = false` 是这里的第二个旋钮（与 `run.resume` 一样，都是“portal 这个
 * 宿主的形状”逼出来的）：
 *
 * · 引擎缺省 `completion = { signals: [], maxNoToolRounds: 3 }`。agent-api 的 run 一旦调过
 *   工具，`runLoopState.hadToolUse` 就为真 ⇒ 后续**纯自然语言**那一轮会被判
 *   `noToolRound`（orchestrator.js `noToolRound = !hasToolUse && completionEnabled &&
 *   !completionSignalDetected && hadToolUse`），governor 于是发 `noTool` nudge 让模型继续
 *   （governor.js：`noToolRound && noToolStreak > 0 ⇒ nudge`）。真机实测：模型已给出带工具
 *   结果的完整自然语言终稿（`end_turn`）却不被收尾，又被拉去调 `recall_read` /
 *   `lookup_weather`；caller 侧没听到第二个工具调用就 60s 超时，run 拖到 8 轮 / 150s+，
 *   而 history 的 assistant anchor 只在 run 终态才落 ⇒ 调用方永远读不到答案。
 * · §6.5 第四段的口径是：agent-api 的终稿就是给 caller 的简短自然语言摘要（JSON 信封已由
 *   `input.wrapup = false` 关掉）。自然语言 `end_turn` 就该收尾，不该被“还没调工具”拖着。
 * · 为什么选 `completion:false` 而不是 `maxNoToolRounds:0`：后者仍算 `completionEnabled`，
 *   `noToolRound && noToolStreak >= 0` 会立即命中 governor 的 `stop noTool` 分支 ⇒ 终态变
 *   `no_tool`（对 caller 来说是「没工具所以停了」，不是「答完了」）；`completion:false` 使
 *   `noToolRound` 恒为 false，治理层落到最后一支 `shouldContinue ? continue : stop complete`，
 *   而 `shouldContinue = response.stopReason === "tool_use"` ⇒ 自然语言 `end_turn` 轮直接
 *   `stop complete` → 终态 `end_turn`。对 caller 才是正确的「任务完成」。
 * · 落点必须是 `config.run.completion`：平铺的 `completion` 已被引擎选项名 gate 退役
 *   （option-names.js：“`completion` left this list; home `config.run.completion`”），写平铺会被拒。
 * · 只改 agent-api Worker：runner 是「对话 + 工具」型宿主，它的 reflection/completion 治理照旧。
 *
 * @param {{ storeKey: string, resume: boolean, systemPrompt: string }} input
 * @returns {{ run: { runId: string, resume: boolean, completion: false, stream: true }, input: { system: string, wrapup: false } }}
 */
export function buildWorkerRunConfig({ storeKey, resume, systemPrompt }) {
  return {
    // 引擎 store key = transcript key = sessionId（#81 P2）；`stream` 必须是布尔 true，否则
    // onDelta/onReasoningDelta 不出；`input.system` 是命名空间的合法叶子（平铺 `system` 已被拒）。
    run: { runId: storeKey, resume, completion: false, stream: true },
    // `wrapup:false`：引擎收尾段会追加「只输出 {"done":true,…} JSON」指令，与 §6.5 第四段相左；
    // 照 runner/worker.js:1627 的先例关掉。caller 原文一个字都不进系统段（§6.5）。
    input: { system: systemPrompt, wrapup: false },
  };
}

/** 结果正文（已被结果端点按 §6.4 裁到 20KiB）→ 引擎要的 `content`（字符串）。 */
export function toToolContent(value) {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  try { return JSON.stringify(value); } catch { return String(value); }
}

/** 工具错误 → 模型看得懂的正文（保留 code，不拼 stack）。 */
export function toToolErrorText(err) {
  if (typeof err === 'string' && err !== '') return err;
  if (err && typeof err === 'object') {
    const message = typeof err.message === 'string' && err.message !== '' ? err.message : 'caller tool call failed';
    const code = typeof err.code === 'string' && err.code !== '' ? err.code : 'tool_error';
    return `${message} (code: ${code})`;
  }
  return err === null || err === undefined ? 'caller tool call failed' : String(err);
}

/**
 * 建一条 Worker→portal 的工具通道。
 * @param {object} opts
 * @param {(msg: object) => void} opts.post 往主线程发一条消息（真 Worker 里是 parentPort.postMessage）
 * @param {string|null} [opts.runId] 随消息带上，主线程按它找 run
 * @param {number} [opts.toolTimeoutMs] portal 侧工具超时；回包兜底上限 = 它 + `TOOL_REPLY_GRACE_MS`
 * @param {number} [opts.limit] 同时在飞的上限（§5.7 缺省 4）
 * @param {{setTimeout?:Function,clearTimeout?:Function}} [opts.timers] 可注入时钟（测试用）
 */
export function createToolChannel({ post, runId = null, toolTimeoutMs = 60_000, limit = TOOL_PARALLEL_LIMIT, timers = globalThis } = {}) {
  if (typeof post !== 'function') throw new TypeError('createToolChannel: post must be a function');
  const replyCeilingMs = Math.max(1, Number(toolTimeoutMs) || 60_000) + TOOL_REPLY_GRACE_MS;
  const maxInFlight = Math.max(1, Number(limit) || TOOL_PARALLEL_LIMIT);
  /** callId → { resolve, reject }（callId = 引擎的 tool_use id，缺省时用本地序号）。 */
  const waiting = new Map();
  let freeSlots = maxInFlight;
  const slotQueue = [];
  let localCallSeq = 0;

  function acquireSlot() {
    if (freeSlots > 0) { freeSlots -= 1; return Promise.resolve(); }
    return new Promise((resolve) => { slotQueue.push(resolve); });
  }
  function releaseSlot() {
    const next = slotQueue.shift();
    if (next) next(); else freeSlots += 1;
  }
  function settle(callId, msg) {
    const waiter = waiting.get(callId);
    if (!waiter) return false; // 找不到等待者 = 已被 abort/兜底结清 ⇒ 丢掉（账在主线程，不重复结）
    waiting.delete(callId);
    waiter.resolve(msg);
    return true;
  }
  function rejectOne(callId, message) {
    const waiter = waiting.get(callId);
    if (!waiter) return;
    waiting.delete(callId);
    waiter.reject(Object.assign(new Error(message), { code: 'tool_aborted' }));
  }

  async function executeTool(options = {}) {
    const { id, name, input, signal } = options ?? {};
    const callId = typeof id === 'string' && id !== '' ? id : `local-${++localCallSeq}`;
    await acquireSlot();
    try {
      if (signal?.aborted) throw Object.assign(new Error('tool call aborted'), { code: 'tool_aborted' });
      const reply = new Promise((resolve, reject) => { waiting.set(callId, { resolve, reject }); });
      const onAbort = () => rejectOne(callId, 'tool call aborted');
      let ceilingTimer = null;
      const ceiling = new Promise((resolve) => {
        ceilingTimer = timers.setTimeout(() => resolve({
          ok: false,
          error: { name: 'ToolRelayLost', message: 'portal relay did not answer in time', code: 'tool_relay_lost', retryable: false },
        }), replyCeilingMs);
        if (typeof ceilingTimer?.unref === 'function') ceilingTimer.unref();
      });
      if (signal) signal.addEventListener?.('abort', onAbort, { once: true });
      try {
        post({ type: 'tool_call', runId, callId, name, args: input ?? {} });
        const msg = await Promise.race([reply, ceiling]);
        if (msg?.ok) return { content: toToolContent(msg.content), success: true };
        return { content: toToolErrorText(msg?.error), success: false };
      } finally {
        if (ceilingTimer) timers.clearTimeout(ceilingTimer);
        if (signal) signal.removeEventListener?.('abort', onAbort);
        waiting.delete(callId);
      }
    } finally {
      releaseSlot();
    }
  }

  return {
    executeTool,
    /** 主线程的 `tool_result` 回包入口（按 callId 配对）。@returns {boolean} 有没有结掉一个等待 */
    handleResult: (msg) => settle(msg?.callId, msg),
    /** abort/shutdown：在途等待全拒（signal 已 abort 时引擎把它当 aborted 终态，不报工具错误）。 */
    rejectAll: (message = 'tool call aborted') => { for (const callId of [...waiting.keys()]) rejectOne(callId, message); },
    pendingSize: () => waiting.size,
    freeSlots: () => freeSlots,
    replyCeilingMs,
  };
}

const toolChannel = createToolChannel({ post: (msg) => parentPort.postMessage(msg), runId, toolTimeoutMs: init.toolTimeoutMs });

// ── 内置 `recall_read`（§6.1 白名单第二项，切片 3c-1）────────────────────────────────
// 引擎工厂 `createBuiltinRecallTools({ readLedgerRows })` 只要一个「读本 run 账本行」的访问器；
// 我们给的是 `() => store.load(storeKey)`（store 代理 ⇒ 经 IPC 回主线程查库，Worker 不碰 pg）。
// **失败不许弄死 run**（§6.3 同一条纪律）：工厂构造抛（访问器不是函数等编程错）或 `store.load`
// 被主线程回成错误（DB 抖动、run 已终态后代理被拒）都折成一条**工具错误**给模型看，而不是抛出去
// 让 `runToolLoop` 崩成 failed。工厂构造失败时定义集为空 ⇒ 模型看不到这个工具，错误仍可从
// 其它内置路径（此处没有）传出，所以同时把原因留在 executeTool 的返回里，模型会照实上报。
function recallErrorContent(reason, message, code) {
  return JSON.stringify({ status: 'error', reason, message: String(message ?? ''), ...(code ? { code: String(code) } : {}) });
}

// recall 回包里的**失败态**：这些要让模型看到 is_error（`success:false`），因为它们意味着「这次没拿到
// 答案且不可归为正常空结果」。`found`/`no_match`/`empty`/`not_folded`/`truncated` 是**正常答案**，
// 不得误标成错误（否则模型会把「账本里没这个」当成工具挂了）。
const RECALL_FAILURE_STATUSES = new Set(['error', 'invalid', 'unrecoverable', 'stale', 'timeout', 'budget_exhausted']);

/** 把 recall 的 JSON 回包翻成引擎规范结果：失败态带 `success:false`，正常答案带 `success:true`。 */
function toRecallResult(out) {
  const content = typeof out === 'string' ? out : JSON.stringify(out ?? null);
  let success = true;
  try {
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed === 'object' && RECALL_FAILURE_STATUSES.has(parsed.status)) success = false;
  } catch { /* 不是 JSON ⇒ 当正文透，不改 success */ }
  return { content, success };
}

/**
 * 包一层引擎的 recall 场景：规范结果形（`{content, success}`）+ 结构化失败。
 * @param {{ readLedgerRows: () => Promise<any[]>|any[], factory?: Function }} opts
 */
export function createRecallBuiltin({ readLedgerRows, factory = createBuiltinRecallTools }) {
  let state;
  try {
    const scene = factory({ readLedgerRows });
    state = { ok: true, definitions: Array.isArray(scene?.definitions) ? scene.definitions : [], execute: scene?.executeTool };
  } catch (err) {
    state = { ok: false, definitions: [], message: String(err?.message ?? err), code: err?.code ?? 'recall_tool_unavailable' };
  }
  async function executeTool(req) {
    if (!state.ok) return { content: recallErrorContent('recall_tool_unavailable', state.message, state.code), success: false };
    // 已 abort ⇒ 不必再问主线程查库（caller 侧同一口径：abort 只断等待，不起新调用）。
    if (req?.signal?.aborted === true) return { content: recallErrorContent('tool_aborted', 'run aborted before recall_read'), success: false };
    try {
      return toRecallResult(await state.execute(req));
    } catch (err) {
      return { content: recallErrorContent('recall_read_failed', err?.message ?? err, err?.code), success: false };
    }
  }
  return { definitions: state.definitions, executeTool };
}

/**
 * 本 run 的工具面（§6.1 白名单的唯一实现处）：caller 声明 + `recall_read`，**没有第三样**。
 * 未声明的名字走不到这里（引擎按声明发调用），但仍兜一条工具错误：一旦有 replay/装配路径递来
 * 别的名字，也绝不会静默落到 caller 中继上「当作 caller 的工具跑」。
 * @param {{ toolDeclarations?: any[], recall: {definitions: any[], executeTool: Function}, toolChannel: {executeTool: Function}, newNonce?: () => string }} opts
 */
export function createWorkerToolSurface({ toolDeclarations, recall, toolChannel, newNonce = newUntrustedToolResultNonce }) {
  const seen = new Set();
  const callerTools = [];
  for (const decl of Array.isArray(toolDeclarations) ? toolDeclarations : []) {
    const name = decl?.name;
    // 名字非法或与内置撞名 ⇒ 丢条目（入口本会 400；这里是执行侧的兜底，保证内置名只有一份定义）。
    if (typeof name !== 'string' || name === '' || seen.has(name) || name === RECALL_TOOL_NAME) continue;
    seen.add(name);
    callerTools.push(decl);
  }
  const tools = [...callerTools, ...((recall && recall.definitions) || [])];
  // §6.4（工单 270102-26）：本函数是工具结果进**模型上下文**的唯一出口 ⇒ untrusted-data 包裹只加在这层。
  // 每次调用一个独立 nonce（`newNonce` 可注入，测试用固定值，别依赖随机字面）。
  // **成功与失败都包**：caller 的错误文本同样是第三方内容；平台自产的 `tool_not_declared` /
  // `recall_tool_unavailable` 也一并包——最小惊讶：模型看到的边界形状恒定，不必再猜「这次为何没边界」。
  // 包裹会随引擎落进 transcript 账本（引擎把这份 tool_result 写进 `appendMessage` 的消息行）⇒ 续跑重放时
  // 模型看到的仍是同一个包裹；不落包裹的是 caller 可见面：`agent_tool_calls.result`、`agent_tool_result`
  // 事件、history DTO 与 SSE 帧仍是原始裁剪结果（`mapLoopEvent` 在算 `result_digest` 前剥回原样）。
  async function wrapped(run) {
    const out = await run();
    const base = out && typeof out === 'object' && !Array.isArray(out) ? out : { content: out };
    return { ...base, content: wrapUntrustedToolResult(base.content, { nonce: newNonce() }) };
  }
  async function executeTool(req) {
    const name = req?.name;
    if (name === RECALL_TOOL_NAME) {
      if (!recall || typeof recall.executeTool !== 'function') {
        return wrapped(async () => ({ content: recallErrorContent('recall_tool_unavailable', 'recall_read is not wired'), success: false }));
      }
      return wrapped(() => recall.executeTool(req));
    }
    if (!seen.has(name)) {
      return wrapped(async () => ({ content: recallErrorContent('tool_not_declared', `tool ${String(name)} is not on this run's tool surface`), success: false }));
    }
    return wrapped(() => toolChannel.executeTool(req));
  }
  return { tools, executeTool, callerTools };
}

function postTerminal(msg) {
  parentPort.postMessage({ type: 'terminal', runId, ...msg });
}

// ── LoopEvent → 事件 payload 的映射（portal 镜像，口径照 `runner/worker.js#loopEventPayload`）───
// portal 部署镜像不含 `runner/`，不能跨目 import，故在 portal 内实现**同口径最小等价映射**：
// 只取契约字段、缺值不伪装成 0/''（`null` = “不知道”）。主线程按 `eventTierOf` 分流：stream 只推 SSE、
// 其余落 `run_events`（portal 是唯一 seq 分配者）。引擎给的事件名与本站事件名一致（round_start/round_end/
// usage/tool_use/tool_result/judge/compaction/run_outcome/...），只是 payload 需从引擎事件对象洗成契约形。
function str(v) { return typeof v === 'string' && v !== '' ? v : null; }
export function mapLoopEvent(event, meta = {}) {
  switch (event?.type) {
    case 'round_start':
      return { round: event.round };
    case 'attempt':
    case 'recovering':
      return { round: event.round, attempt: event.attempt, maxAttempts: event.maxAttempts };
    case 'recovered':
      return { round: event.round, attempt: event.attempt };
    case 'usage': {
      const payload = { round: event.round, usage: event.usage };
      if (Number.isSafeInteger(meta.contextWindow) && meta.contextWindow > 0) payload.context_window = meta.contextWindow;
      return payload;
    }
    case 'tool_use':
      return {
        tool_call_id: event.toolUse?.id ?? null,
        round: event.round,
        name: event.toolUse?.name ?? null,
        input: event.toolUse?.input ?? {},
      };
    case 'tool_result': {
      const tr = event.toolResult ?? {};
      return {
        tool_call_id: tr.tool_use_id ?? null,
        round: event.round,
        name: null,
        // 模型出口带 untrusted-data 包裹（§6.4，270102-26）；本行只保证两件事：`result_digest` 已剥包，
        // 以及 caller 可见面（`agent_tool_calls.result`/`error`、history DTO、`agent_tool_result` 事件）保持原值。
        // digest 是**结果事实**的摘要，不是「模型看到的那串字符」的摘要；但包裹本身会随引擎落进
        // transcript 账本的 tool_result 消息行（那边确实带边界，§6.4）。
        result_digest: unwrapUntrustedToolResult(String(tr.content ?? '')).slice(0, 500),
        // 引擎 0.20.0+：耗时事实从块顶层搬进 `erix.durationMs`（顶层 `duration` 已退役）；缺 ⇒ null（不是 0）。
        duration_ms: Number.isFinite(tr.erix?.durationMs) ? tr.erix.durationMs : null,
        ok: tr.is_error !== true,
      };
    }
    case 'round_end':
      return {
        round: event.round,
        final_text: event.finalText ?? '',
        stop_reason: event.stopReason ?? null,
        usage: event.usage ?? null,
      };
    case 'tool_replay_decision_required':
      return {
        tool_call_id: event.toolUseId ?? null,
        engine_run_id: event.runId ?? null,
        round: event.round,
        name: event.toolName ?? null,
        replay: typeof event.replay === 'string' ? event.replay : null,
        requires_host_decision: event.requiresHostDecision === true,
        partial_output_available: event.partialOutputAvailable === true,
      };
    case 'persistence_error': {
      // ❗ 不走 onEvent、走 `diagnostics.error`（runner #371-A 先例）。`runId` 是引擎 store key（=sessionId），
      // 落名 `engine_run_id`；`stack` 不透（宿主日志的东西）；`fatal` 归一为布尔且缺字段算致命。
      const err = event.error && typeof event.error === 'object' ? event.error : {};
      return {
        port: str(event.port) ?? 'transcript',
        phase: str(event.phase),
        operation: str(event.operation) ?? 'unknown',
        engine_run_id: str(event.runId),
        fatal: event.fatal !== false,
        sideEffect: event.sideEffect ?? null,
        error: { name: str(err.name) ?? 'Error', message: str(err.message) ?? '' },
        ts: str(event.ts),
      };
    }
    default:
      // judge / compaction / run_outcome / 其余：原样透传事件对象（除 type 外）。
      return event ?? {};
  }
}

// tool_call_delta 规范化（镜像 runner `toolCallDeltaPayload`，#1206）：引擎 fragment 是 camelCase，
// 必须洗成契约三键再发（原样转发 ⇒ 前端 `d.tool_call_id` 恒 undefined）。无 id 的片 ⇒ null（不发）。
export function toolCallDeltaPayload(fragment) {
  if (typeof fragment !== 'object' || fragment === null || Array.isArray(fragment)) return null;
  if (typeof fragment.id !== 'string' || fragment.id === '') return null;
  const payload = {
    tool_call_id: fragment.id,
    arguments_delta: typeof fragment.argumentsDelta === 'string' ? fragment.argumentsDelta : '',
  };
  if (typeof fragment.name === 'string' && fragment.name !== '') payload.name = fragment.name;
  return payload;
}

async function main() {
  let provider;
  try {
    provider = createAgentProvider(providerCfg, { timeouts: init.timeouts });
  } catch (err) {
    // provider 配置非法（缺 key/模型）：等价于 run 起不来 ⇒ 结构化 failed，不带 stack。
    postTerminal({
      status: 'failed',
      termination: { reason: 'failed' },
      error: { name: err?.name ?? 'Error', message: String(err?.message ?? err), code: 'provider_config', retryable: false },
    });
    return;
  }

  const store = buildStoreProxy();
  // §6.1：工具面 = caller 声明 + 内置 `recall_read`（账本经 store 代理 IPC 读，Worker 侧无库边）。
  const recallBuiltin = createRecallBuiltin({ readLedgerRows: () => store.load(storeKey) });
  const toolSurface = createWorkerToolSurface({ toolDeclarations, recall: recallBuiltin, toolChannel });
  // §6.5：system prompt 由平台固定，caller 只以数据身份出现在里面（裁剪后的引擎声明）。
  const systemPrompt = buildAgentSystemPrompt({ toolDeclarations: toolSurface.callerTools });
  try {
    // resume 判定（对齐 runner 的 planTranscriptSeed）：账本非空 ⇒ resume。
    // portal 预写的 `input-pending` 轮使账本恒非空 ⇒ 恒走 resume；load 抛错不在这里掉：
    // 它落下面的 catch，走既有「崩溃 ⇒ failed 终态」路径，绝不静默当空账本去 fresh start。
    const ledgerRecords = await store.load(storeKey);
    const resume = transcriptResumeFlag(ledgerRecords);
    const result = await runToolLoop({
      provider,
      store,
      // 引擎 store key = transcript key = sessionId（#81 P2，口径照 runner/worker.js 的 config.run）；
      // stream 必须为布尔 true，否则 onDelta/onReasoningDelta 不出。runId 用 storeKey（已解构）。
      // `input.system` 是命名空间的合法叶子（`config-namespace.js` 的 `input.system` → `options.system`，
      // 平铺的 `system` 已被引擎拒收），这是 system 的正解落点：caller 的原文一句话都不进系统段（§6.5）。
      // `wrapup: false`：引擎的收尾段会追加「只输出 {"done":true,"summary":..,"output":..} JSON」的指令，
      // 与 §6.5 第四段（终稿是给 caller 的简短自然语言摘要）直接相左；照 runner/worker.js:1627 的先例关掉。
      config: buildWorkerRunConfig({ storeKey, resume, systemPrompt }),
      tools: toolSurface.tools,
      executeTool: toolSurface.executeTool,
      signal: controller.signal,
      // 所有引擎事实都经 emit 上报（不带 seq）；主线程按 tier 分流。照 runner/worker.js 接线。
      // onEvent：round_start/round_end/usage/tool_use/tool_result/judge/compaction/run_outcome/... 全量转发。
      onEvent: (event) => { if (event && typeof event.type === 'string') emit({ type: event.type, payload: mapLoopEvent(event, { contextWindow: init.contextWindow }) }); },
      onDelta: (chunk) => { if (typeof chunk === 'string' && chunk.length > 0) emit({ type: 'assistant_delta', payload: { text: chunk } }); },
      onReasoningDelta: (chunk) => { if (typeof chunk === 'string' && chunk.length > 0) emit({ type: 'reasoning_delta', payload: { text: chunk } }); },
      onToolCall: (fragment) => { const p = toolCallDeltaPayload(fragment); if (p !== null) emit({ type: 'tool_call_delta', payload: p }); },
      onJudge: (info) => { if (info && typeof info === 'object') emit({ type: 'judge', payload: info }); },
      onUsage: () => {}, // 记账以 runToolLoop 返回值的 usage 为准（§7.3）。
      // 引擎落盘失败事件走 diagnostics.error（不走 onEvent）：runner #371-A 先例，不传则整条隐形。
      diagnostics: {
        error: (event) => { const type = typeof event?.type === 'string' && event.type !== '' ? event.type : 'persistence_error'; emit({ type, payload: mapLoopEvent(event) }); },
      },
      // 终态字段透传（status/error 由主线程裁决，Worker 只报引擎返回值）。
    });
    postTerminal({
      status: 'terminal',
      termination: result.termination ?? { reason: 'end_turn' },
      usage: result.usage ?? { input_tokens: 0, output_tokens: 0 },
      rounds: result.rounds ?? 0,
      finalText: result.finalText ?? '',
      finalTextFallback: result.finalTextFallback === true,
      textualizedToolCall: result.finalTextShape?.textualizedToolCall === true,
    });
  } catch (err) {
    // load 失败 / 引擎抛 ⇒ 崩溃语义（§5.7：错误序列化 {name,message,code}，无 stack）。
    postTerminal({
      status: 'failed',
      termination: { reason: 'failed' },
      error: {
        name: err?.name ?? 'Error',
        message: String(err?.message ?? err),
        code: err?.code ?? 'worker_error',
        retryable: Boolean(err?.retryable),
      },
    });
  }
}

// bootstrap 只在真 Worker 里跑（主线程 import 只为取导出的纯函数 mapLoopEvent/toolCallDeltaPayload）。
if (parentPort) parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'store_result') {
    storeChannel.handleResult(msg);
    return;
  }
  if (msg.type === 'abort' || msg.type === 'shutdown') {
    controller.abort();
    // 在途的工具调用也要断掉：否则 Worker 会停在 `executeTool` 里等一个永远不会来的回包。
    toolChannel.rejectAll();
    return;
  }
  if (msg.type === 'tool_result') {
    // 按 callId 配对（§5.7：并行调用也靠它）。回包找不到等待者 = 那次调用已被 abort/兜底超时
    // 结清 ⇒ 丢掉即可（账已在主线程落好，不重复结）。
    toolChannel.handleResult(msg);
  }
});

if (parentPort) main().catch((err) => {
  postTerminal({
    status: 'failed',
    termination: { reason: 'failed' },
    error: { name: err?.name ?? 'Error', message: String(err?.message ?? err), code: 'worker_fatal', retryable: false },
  });
});
