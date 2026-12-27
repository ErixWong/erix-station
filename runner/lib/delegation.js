// issue delegation P1（2026-11-08）——`delegate` 工具的宿主装配。
//
// issue #1301（M1）：**子 run 不再是同进程嵌套的第二个 `runToolLoop`，而是由 agentd 另起一个 worker
// 进程执行的独立 run**（`trigger_kind='subagent'`，有自己的 ctx/pid/租约/心跳，不走 portal 队列认领）。
// 本文件因此退化成 `delegate` 工具的**远程薄壳**：
//   · 声明层（子 profile：只 file + shell、关 reflection/judge、子系统提示、折叠旋钮/模型元数据/maxTokens）
//     已迁到 **worker 侧**（按 `RUN_START.session_kind === 'subagent'` 装配）；
//   · deadline 计时迁到 **agentd 侧**（item 5）；
//   · `runChild` 只做一件事：把「跑一个子 run」转成一条**可中止、有界超时**的 IPC（`submitRunRequest`），
//     等 agentd 在**子终态时**回包，再把回包归一成 `createDelegateTool` 要的 `{ text, termination, usage, rounds }`。
// 名册/租约/账本路径（`rosterDir`/`leaseDir`/`transcriptPathFor`/`cwdFor`）**整条保留**——`delegate tail`
// 与读侧在 #1304/T11 改读 DB 之前仍靠这份账本镜像（由**子 worker** 写，见 worker.js 的 withLedgerMirror 接线）。
//
// 库侧边界（`erix-agent` 的 `src/tools/delegation/tool.js`）仍逐字成立：
//   · 库不 fork / 不 spawn / 不 import child_process —— 子 run 怎么跑起来归宿主（`runChild`）；
//   · 父身份 `parentRunId` 由库从执行上下文 `context.runId` 自取，模型不可填；
//   · `termination` 只认**字符串**，给对象一律落 `failed`；`TERMINATION_TO_STATE` 表外一律 `failed`
//     ⇒ 本站判「正常收尾」的 `no_tool` / `continuation_exhausted` 必须在交给库之前归一成 `end_turn`；
//   · `transcriptPathFor` 的返回值必须由宿主提供（库不猜路径），且必须与引擎文件 store 的命名口径一致
//     （`<dir>/<safeRunId(runId)>.jsonl`；`sub-<uuid>` 过 `safeRunId` 恒等）。
import path from 'node:path';

import { createDelegateTool } from 'erix-agent/tools';

/**
 * 子 run 的轮数上限哨兵（worker 子 profile 用；轮数不再设硬闸，唯一硬闸是 agentd 的 deadline）。
 * 引擎要求正的安全整数、没有「无限」语义 ⇒ 给一个足够大的哨兵值。
 */
export const CHILD_ROUNDS_UNBOUNDED = 100_000;
/** 缺省子 run 时间预算（env `ERIX_DELEGATE_CHILD_TIMEOUT_MS`；必须 < 300s 的 agentd watchdog）。 */
export const DEFAULT_CHILD_DEADLINE_MS = 240_000;
/** 缺省每 FDE 子 run 并发上限（env `ERIX_DELEGATE_MAX`；租约目录每 FDE 共享 ⇒ 跨进程生效）。 */
export const DEFAULT_MAX_CONCURRENT = 2;
/** 保活的最小间隔（保留导出：worker 侧的子保活节流仍引用这个口径）。 */
export const LIVENESS_MIN_INTERVAL_MS = 15_000;

/**
 * 模型面描述里「可选后台」那句的替换（issue #261227-08）：本站只有后台一种形态，
 * 描述必须与 `execute` 的强制行为同源（描述说「可以前台」而实现强制后台 = 教模型犯错）。
 * 导出是为了让单测能钉住「替换源串仍是引擎描述里的原句」（引擎改文案时测试先红，而不是默默失效）。
 */
export const BACKGROUND_DESCRIPTION_FROM = 'run (optionally in background)';
export const BACKGROUND_DESCRIPTION_TO = 'run (in background; returns a child runId immediately)';

/** usage 里会被累加的字段（引擎口径：`cacheRead`/`cacheWrite` 只在来源报过时才出现）。 */
const USAGE_FIELDS = Object.freeze(['input_tokens', 'output_tokens', 'cacheRead', 'cacheWrite']);

/**
 * 本站判「正常收尾」、但引擎映射表里落 `failed` 的 reason（表外一律 failed）。
 * 分级依据见 `portal/frontend/src/lib/terminationReasons.ts` 的 FAIL 集合（不含这两个 ⇒ 灰不是红），
 * 而名册 state 没有「灰」这一档 ⇒ 在交给库之前归一成 `end_turn`（不改库、不自造新词）。
 */
export const STATION_OK_BUT_ENGINE_FAILED = Object.freeze(['no_tool', 'continuation_exhausted']);

/**
 * issue #1304 M3 T11a：`execute` 包装要拦截、改走 DB 的控制面 action（`run` 不在内——仍走上游 executeTool）。
 * 与上游 `DELEGATE_ACTIONS` 里的非-`run` 子集逐字一致（portal `subagent-control.js` 的 `CONTROL_ACTIONS` 同源）。
 */
export const STATION_CONTROL_ACTIONS = new Set(['list', 'status', 'result', 'tail', 'cancel']);

/** 本站的归一表（从上面那张派生，不要手写两份）：原始 reason → 交给库的 reason。 */
export const DELEGATE_REASON_NORMALIZATIONS = Object.freeze(
  Object.fromEntries(STATION_OK_BUT_ENGINE_FAILED.map((reason) => [reason, 'end_turn'])),
);

/** 子 run 的 system prompt（子 profile）。刻意短，且明说「没有 delegate 工具」。 */
export const CHILD_SYSTEM_PROMPT = [
  '你是由父 run 派出的**子 run**：只做被交给你的这一件事，做完就汇报。',
  '可用工具只有文件工具（readFile / searchText / tree / edit / writeFile）与 shell。',
  '你**没有** delegate 工具，不要再派生子 run；也**没有**笔记工具（父子共用同一批笔记，并发写会互踩）。',
  '工作目录是父 run 交给你的目录；只在其中做读与写，不要试图越界。',
  '完成后用一段话给出结论与关键证据（文件路径、行号、命令输出摘要）——父 run 只看得到这段文本，看不到你的过程。',
].join('\n');

/** 取 termination 的 reason 字符串（引擎给的是对象 `{ reason, ... }`，库只认字符串）。 */
export function terminationReasonOf(termination) {
  if (typeof termination === 'string') return termination === '' ? undefined : termination;
  const reason = termination?.reason;
  return typeof reason === 'string' && reason !== '' ? reason : undefined;
}

/**
 * 引擎 reason → **交给库的** reason（本站的归一）。
 * · `no_tool` / `continuation_exhausted` → `end_turn`（本站当正常收尾，名册要落 `completed`）；
 * · 其余原样透传（`end_turn` / `judge_done` / `aborted` / `timeout` / `max_rounds_cap` / `stall` /
 *   `failed` / `persistence_failed` / `final_guard_unverified` …）；
 * · 拿不到 reason → `undefined`（让库按「没给 termination」处理，不自己发明词）。
 */
export function normalizeChildTermination(termination) {
  const reason = terminationReasonOf(termination);
  if (reason === undefined) return undefined;
  // 只认自有属性：`reason` 是运行时字符串，未知值要**原样透传**；直接 `??` 会在 `'constructor'`
  // 上取到继承函数并把它当 reason 返回。
  return Object.hasOwn(DELEGATE_REASON_NORMALIZATIONS, reason)
    ? DELEGATE_REASON_NORMALIZATIONS[reason]
    : reason;
}

/**
 * usage 逐字段相加，返回**新对象**（绝不原地改：引擎的 usage 对象身份是契约）。
 * 口径：`input_tokens` / `output_tokens` 恒在（缺字段按 0）；`cacheRead` / `cacheWrite`
 * **只在任一侧真的出现过时才出现**（两边都没报过就不要写出一个假的 0）。
 */
export function mergeUsage(base, extra) {
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const merged = {
    input_tokens: num(base?.input_tokens) + num(extra?.input_tokens),
    output_tokens: num(base?.output_tokens) + num(extra?.output_tokens),
  };
  for (const key of ['cacheRead', 'cacheWrite']) {
    if (Number.isFinite(Number(base?.[key])) || Number.isFinite(Number(extra?.[key]))) {
      merged[key] = num(base?.[key]) + num(extra?.[key]);
    }
  }
  return merged;
}

/**
 * 保活节流：同一个 id 在 `intervalMs` 内只回调一次。
 * （#1301 后父等子时不再由父发子保活——agentd 对「有活着前台子的父」豁免 watchdog；本函数保留给
 * worker 侧的子保活节流与单测复用同一口径。）
 */
export function createLivenessThrottle({ onEvent, intervalMs = LIVENESS_MIN_INTERVAL_MS, clock = () => Date.now() } = {}) {
  const lastAt = new Map();
  return (childRunId) => {
    const now = clock();
    const prev = lastAt.get(childRunId);
    if (prev !== undefined && now - prev < intervalMs) return false;
    lastAt.set(childRunId, now);
    try {
      onEvent?.(childRunId);
    } catch {
      // 心跳是加分项：观察者抛错绝不打死调用方。
    }
    return true;
  };
}

/**
 * 存活谓词：`kill(pid,0)` 成功 ⇒ 活；`EPERM` ⇒ 活；`ESRCH` ⇒ 死；其它错误码 ⇒ 算活
 * （库拿这个谓词写 `interrupted`，只有「确知没这个进程」才允许说死）。
 */
export function isProcessAlive(pid) {
  if (typeof pid !== 'number' || !Number.isFinite(pid) || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err?.code === 'ESRCH') return false;
    return true;
  }
}

/** 串中止：任一 signal aborted ⇒ 合并后的 signal aborted。 */
function combineSignals(signals) {
  const list = signals.filter((s) => s !== undefined && s !== null);
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  const controller = new AbortController();
  for (const signal of list) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

/**
 * issue #1288（设计 §7）：给子的 session store 包一层**文件镜像**。
 *
 * 口径只有一条：**DB 先、文件后，文件失败只能降为 warn**。账本已在 DB 里 durable，
 * 镜像写坏不应该把一个子 run 说成失败。镜像的键是 `childRunId`（引擎调进来的是 `childSessionId`），
 * 因为名册里的 `transcriptPath` 指的就是 `<childRunId>.jsonl`。除 `appendRound` 外其余方法**不**镜像。
 *
 * issue #1301：镜像由**子 worker** 用它自己的 ctx 签名调用（见 worker.js）；本函数原样保留供其 import。
 */
export function withLedgerMirror(store, mirror, mirrorKey, onMirrorError = () => {}) {
  const out = {};
  for (const [name, value] of Object.entries(store)) {
    if (typeof value !== 'function') { out[name] = value; continue; }
    out[name] = async (...args) => {
      const r = await value.apply(store, args);
      if (name === 'appendRound') {
        try {
          await mirror.appendRound(mirrorKey, args[1]);
        } catch (err) {
          onMirrorError(err);
        }
      }
      return r;
    };
  }
  return out;
}

/**
 * 装配本站的 `delegate` 工具（issue #1301 后是**远程薄壳**）。
 *
 * @param {Object} o
 * @param {string} o.parentRunId        **本站真 runId**（不是 transcriptKey/sessionId）
 * @param {string} [o.parentCwd]        子 run 的缺省工作目录（= 父的 cwd）
 * @param {string} o.delegationDir      `<home>/delegation`（agentd 下行 `delegation_dir`）
 * @param {number} [o.childDeadlineMs]  子时间预算（**时长**）；唯一硬闸（轮数不再设限）
 * @param {number} [o.maxConcurrent]    并发上限（跨进程共享 `leaseDir`）
 * @param {AbortSignal} [o.parentSignal] 父 run 的 abort signal（中止级联的唯一通路）
 * @param {(req:{childRunId:string,task:string,cwd:string,deadlineMs:number,signal?:AbortSignal})=>Promise<{text?:string,termination?:string|object,usage?:object,rounds?:number}>} o.submitRunRequest
 *                                      **远程出口**：worker 注入的「向 agentd 起一个子 worker 并等其终态」；
 *                                      resolve ⇒ 子的最终结果，reject ⇒ 子的失败（本函数归一，绝不上抛）
 * @param {(level:string,msg:string,fields?:Object)=>void} [o.logger]
 * @param {() => number} [o.clock]      可注入时钟
 */
/**
 * issue #1302 T7.2：**中断后唯一一份核对提示**（工具描述与子结局文本共用，不得两处各写一套）。
 *
 * 现场（M1 后）：父被 stop/崩溃后 resume，引擎按 `replayPolicy: 'per-tool-declaration'` **不重放**
 * 挂起的 `delegate`，自己合成一条 `is_error:true` + `executionStatus:"interrupted"` 的结果
 *（`erix-agent` `src/loop/orchestrator.js:5707-5745`，正文是上游硬编码的「It was not replayed;
 * re-issue it yourself」）。但子 run 是在**另一个 worker 进程**里跑的：父被 stop 时若 agentd 离线，
 * 子根本没人 abort，它可能已经改了半个仓库。上游那句只说「没重放」，不说「现场可能脏了」
 * ⇒ 模型直接重发 delegate，在脏工作上再跑一轮。
 *
 * 宿主能动的两个模面（都在本站，**不改 node_modules/erix-agent**）：
 *   ① `modelFacingDefinition.description`：resume 时工具定义仍会下发，「要不要重发」这个决定就
 *      发生在模型读到它的那一刻；
 *   ② `runChild` 把 abort/timeout 归一成子结局时的 `text`（父被停时真会读到）。
 * 两处注入同一个常量 ⇒ 口径只有一份（上游文案改了也不会漂）。worker.js 的 `replayPolicy` 注释段
 *（`runner/worker.js` 「per-tool-declaration」那一大块）指名仍在本仓的一侧。
 */
export const INTERRUPTED_CHILD_HINT = '⚠ 上一次子任务可能已经改了工作区的一半（未提交）：先跑 `git status`（必要时 `git diff`）核对现场，再决定是否重发 delegate。';

/**
 * 把核对提示追加到工具描述末尾（已有描述则空行分隔）。**幂等**：重复调用不会贴两遍——
 * resume 可能重建定义，不幂等就会每轮在模型上下文里累一行噪声。
 */
export function withInterruptedChildHint(description) {
  const base = typeof description === 'string' ? description : '';
  if (base.includes(INTERRUPTED_CHILD_HINT)) return base;
  return base ? `${base}\n\n${INTERRUPTED_CHILD_HINT}` : INTERRUPTED_CHILD_HINT;
}

export function createStationDelegation(o = {}) {
  const {
    parentRunId, parentCwd = process.cwd(), delegationDir,
    childDeadlineMs = DEFAULT_CHILD_DEADLINE_MS,
    maxConcurrent = DEFAULT_MAX_CONCURRENT,
    parentSignal, logger = () => {},
    submitRunRequest,
    // issue #1303 T9：取消一个不在本进程 owned 的（脱离式）后台子的宿主口子（worker 侧接 IPC）。
    // 不传 ⇒ `cancelChild` 不接线 ⇒ 库对外来 runId 仍答 `not_owned`（与旧行为逐字一致）。
    submitCancelRequest,
    // issue #1304 M3 T11a：delegate **控制面**（list/status/result/tail/cancel）读 DB 的宿主口子（worker 侧接 IPC）。
    // 传了函数 ⇒ `execute` 包装拦截这五个 action、直接返回它的结果（不再进上游名册读）；
    // 不传 ⇒ 回落上游 `tool.executeTool`（现有单测行为不变，向后兼容）。
    submitControlRequest,
    clock = () => Date.now(),
  } = o;

  if (typeof parentRunId !== 'string' || parentRunId === '') {
    throw new TypeError('delegation: parentRunId 必须是本站真 runId（非空字符串）');
  }
  if (typeof delegationDir !== 'string' || delegationDir === '') {
    throw new TypeError('delegation: delegationDir 必须是 agentd 下行的 delegation_dir（非空字符串）');
  }
  if (typeof submitRunRequest !== 'function') {
    throw new TypeError('delegation: submitRunRequest 必须是函数（issue #1301：子 run 经 agentd 起独立 worker）');
  }

  // §3 落盘布局（唯一真相，门户 P2 按同一布局读）：roster 按父 run 分片、leases 每 FDE 共享、
  // transcripts 扁平按子 runId。名册/租约/账本路径逻辑保留——但自 **#1304/T11a** 起它们**降为引擎的
  // 写侧簿记**：`delegate` 的读侧（`list/status/result/tail/cancel`）已由 `execute` 包装改走 DB（`submitControlRequest`），
  // 不再依赖这份镜像；引擎写 roster/lease 只为它自己的 reconcile/capacity。`transcriptsDir` 仍是子 worker 的引擎文件 store 落点。
  const rosterDir = path.join(delegationDir, 'roster', parentRunId);
  const leaseDir = path.join(delegationDir, 'leases');
  const transcriptsDir = path.join(delegationDir, 'transcripts');

  /** 宿主登记的子账本位置（引擎文件 store 的命名口径；`sub-<uuid>` 过 `safeRunId` 恒等）。 */
  const transcriptPathFor = (runId) => path.join(transcriptsDir, `${runId}.jsonl`);

  /** 子的实际工作目录：没给就用父的（真实越界校验在 agentd 侧 realpath 包含，item 6）。 */
  const cwdFor = (requested) => path.resolve(requested ?? parentCwd ?? process.cwd());

  /**
   * issue #1303 T9：本进程已派发且未见到终态的**脱离式后台子** runId 集合。
   * 为什么要自己记：erix-agent 0.40.1 的 `isRunAlive` 是**同步**谓词（roster.reconcile / capacity
   * 里 `answer = isRunAlive(...)`，不 await），而 worker↔agentd 只有异步 IPC——同步 IPC 会阻塞整个
   * 事件循环，不可取。本进程派发过的后台子就是它的可达面：`runChild` 派发时同步入集（agentd 已
   * 起子并在跑），派发报错时出集。不探任何 pid（尤其不探已退出的父进程 pid）。
   * 前台子在库的 `owned` 表里（reconcile 先排 owned），不进这个集。
   */
  const detachedLive = new Set();

  /** 透传给 `createDelegateTool` 的同步存活谓词（0.40.1）：后台子在本进程派发生过 ⇒ 活着。 */
  const isRunAlive = ({ runId }) => detachedLive.has(runId);

  /**
   * issue #1303（评审 #1322）：收到 agentd 的 detached 子终态通知时，把该 runId 从存活集删。
   * worker 顶层 IPC 处理器收到 `SUBAGENT_CHILD_TERMINAL` 后调（经 worker.js 的 `detachedTerminalSink` 桥接）。
   * best-effort：删不删都不得影响终态（roster/租约已由 agentd 落盘）；只为了让 `isRunAlive` 不长期谎报“活”。
   */
  const markChildTerminal = (runId) => { detachedLive.delete(runId); };

  /**
   * issue #1303（评审 #1322 P1-3）：启动时播种一个仍在跑的 detached 子到存活集（父崩溃重排后新 worker 的
   * `detachedLive` 为空 ⇒ 首个 reconcile 会误判子 `interrupted`）。worker 顶层 IPC 处理器收到
   * `SUBAGENT_LIVE_CHILDREN`（经 `detachedSeedSink` 桥接）后逐个调。同步入集，确保首个 reconcile 前已在集。
   */
  const markChildLive = (runId) => { if (typeof runId === 'string' && runId !== '') detachedLive.add(runId); };

  /**
   * 透传给 `createDelegateTool` 的取消口子（0.40.1）：不在本进程 owned 的 runId 的 cancel 转交这里。
   * 没接 `submitCancelRequest` ⇒ 不接线（保持旧的 `not_owned`）。抛错 ⇒ 库归一成 `cancel_failed`。
   */
  const cancelChild = typeof submitCancelRequest === 'function'
    ? async ({ runId }) => submitCancelRequest({ childRunId: runId })
    : undefined;

  /**
   * issue #1301：子的 token **不再并进父**（子在 portal 有自己的 runs 行，自己的 U2 记账）。
   * 累加器保留只是给 worker 的 `takeChildUsage()` 一个可清零的桶（远程子恒零，纯运维日志）。
   */
  let childUsage = { input_tokens: 0, output_tokens: 0 };

  /**
   * 子 run 怎么跑（库的唯一注入点）。**必须把抛错归一成正常返回**：abort / 超时 / 失败是
   * 「子 run 的结局」，不是宿主的异常——上抛会让库写 `state=failed` + `errorMessage`，而父 run
   * 不该因为子怎么结束而失败。
   */
  async function runChild(request = {}) {
    const childRunId = request.runId;
    const childCwd = cwdFor(request.cwd);
    // issue #1280：预算**只能缩短、不能延长**配置上限，且取整。正数（包括 <1ms 的小数）下取整后
    // **至少夹到 1ms**；0 / 负数 / NaN / 非有限 ⇒ 走配置值。
    const requestedBudget = Number.isFinite(request.deadlineMs) && request.deadlineMs > 0
      ? Math.max(1, Math.floor(request.deadlineMs))
      : null;
    const budgetMs = requestedBudget === null ? childDeadlineMs : Math.min(requestedBudget, childDeadlineMs);
    // issue #1301 item 4/5/8：signal 串父 abort + 库给的 signal + 宿主超时（worker 侧的兜底超时；
    // 权威 deadline 在 agentd 侧计时，这里的 timeout 只是 agentd 本身卡死时的兵）。可中止 ⇒ 停父不杀错。
    // #1314 B3：本地兵超时取 budget + 30s（与 worker submitRunRequest 的 timeoutMs 同口径），
    // 让 **agentd 侧权威 deadline**（从 spawn 后起算，更晚）的回包先到；本信号只是 agentd 卡死时的兵。
    // 父取消（request.signal / parentSignal）仍立即 abort，不受这 30s 影响。
    const timeoutSignal = AbortSignal.timeout(budgetMs + 30_000);
    const signal = combineSignals([request.signal, parentSignal, timeoutSignal]);
    const parentAborted = () => request.signal?.aborted === true || parentSignal?.aborted === true;
    const startedAt = clock();
    // issue #1303 T9：脱离式后台子——**同步**入集（在 await 之前），让 `isRunAlive` 在派发瞬间就答「活」
    // （reconcile/acquire 可能在这条 await 期间被新的 delegate 触发）。派发报错则在 catch 里出集。
    const isBackground = request.background === true;
    if (isBackground) detachedLive.add(childRunId);

    logger('info', 'delegate child dispatched (remote worker)', { childRunId, budgetMs });
    try {
      const res = await submitRunRequest({
        childRunId,
        task: typeof request.task === 'string' ? request.task : String(request.task ?? ''),
        cwd: childCwd,
        deadlineMs: budgetMs,
        signal,
        // issue #1303 T9：后台 ⇒ worker 侧把 `background:true` 带上，agentd 会**立即**回 detached ack（不等终态）。
        ...(isBackground ? { background: true } : {}),
      });
      // res = 子 worker 的终态结果（agentd 在收到子 `RUN_FINISHED` 时回包）：{ text, termination, usage, rounds }。
      const rawReason = terminationReasonOf(res?.termination);
      const reason = normalizeChildTermination(res?.termination) ?? 'end_turn';
      logger('info', 'delegate child finished', {
        childRunId,
        reason: rawReason ?? reason,
        normalized: reason,
        rounds: Number.isSafeInteger(res?.rounds) ? res.rounds : null,
        elapsedMs: clock() - startedAt,
        budgetMs,
      });
      // S2（评审 cp-2612262214）：子**自己报回来的** `aborted` / `timeout`（agentd 把中止当 `ok:true`
      // 回包，`runner/agentd.js:2087-2092`）以前什么提醒都不带——它只走了成功分支。这类子同样
      // 「不知道被停在哪一步」⇒ 与 reject 分支共用同一份常量，用 `withInterruptedChildHint` **追加**
      // （不覆盖子自己的正文，也不重复贴）。`end_turn` / `failed` 等不追加。
      const baseText = typeof res?.text === 'string' ? res.text : '';
      return {
        text: reason === 'aborted' || reason === 'timeout' ? withInterruptedChildHint(baseText) : baseText,
        termination: reason,
        verification: res?.verification,
        usage: res?.usage,
        rounds: res?.rounds,
      };
    } catch (err) {
      // issue #1303 T9：后台子派发就报错 ⇒ 它根本没在 agentd 跑起来 ⇒ 从存活集出集（isRunAlive 不再谎报「活」）。
      // 前台路径不碰这个集，逐字不变。
      if (isBackground) detachedLive.delete(childRunId);
      // item 4/8：IPC 请求被中止 / 有界超时 ⇒ 归一成子的结局（aborted / timeout / failed），绝不上抛。
      // 父取消优先：父 signal aborted ⇒ 'aborted'；否则 abort 类（aborted/ipc_timeout）⇒ 'timeout'。
      const abortedByParent = parentAborted();
      const reason = abortedByParent
        ? 'aborted'
        : (err?.code === 'aborted' || err?.code === 'ipc_timeout' || timeoutSignal.aborted === true
          ? 'timeout'
          : (normalizeChildTermination(err?.termination) ?? 'failed'));
      logger('warn', 'delegate child finished', {
        childRunId,
        reason: terminationReasonOf(err?.termination) ?? reason,
        normalized: reason,
        elapsedMs: clock() - startedAt,
        budgetMs,
        err: String(err?.message ?? err),
      });
      // issue #1302 T7.2：`aborted` / `timeout` 这两支子**可能已经动过工作区**（被停在哪一步只有
      // 子自己知道，而它已经没了）⇒ 给模型的 `text` 不再是空串，而是与工具描述**同一份**核对提示；
      // `failed`（子自己报错）不追加——它不是「现场不明」那种形状，拿错误信息就能判。
      const hintText = (reason === 'aborted' || reason === 'timeout') ? INTERRUPTED_CHILD_HINT : '';
      return { text: hintText, termination: reason, error: String(err?.message ?? err) };
    }
  }
  const tool = createDelegateTool({
    runChild,
    rosterDir,
    leaseDir,
    maxConcurrent,
    transcriptPathFor,
    cwdFor,
    isProcessAlive,
    clock,
    // P1 不投递：后台子 run 完成只记一行日志，父 run 自己 `action=result` 去取。
    // （真正的后台唤醒由 portal outbox 负责，见 issue #1303 T10；本站不靠这个口子。）
    notifyParent: (text) => logger('warn', 'delegate child finished', { parentRunId, notification: text }),
    // issue #1303 T9（erix-agent 0.40.1 脱离式后台子四端口）：
    // · `detachedBackground`：`background:true` 时库**不挂终态、不进 owned**，立刻返回
    //   `{ok:true,runId,state:"running",background:true,detached:true}`，租约留盘等 agentd 报终态时还；
    // · `isRunAlive`：本进程同步自答后台子是否还活（不探已退出的父 pid）；
    // · `cancelChild`：不在本进程 owned 的后台子 cancel 转交 worker 侧 IPC → agentd abort。
    detachedBackground: true,
    isRunAlive,
    ...(cancelChild === undefined ? {} : { cancelChild }),
  });

  // issue #1299 曾把模型定义里的 `background` 删掉（当时后台链路未接）；T9（#1303）把脱离式后台接通了，
  // 而 **#261227-08（用户拍板：子 agent 必须是后台的）把它推成唯一形态** ⇒ 模型面**不再有 `background`
  // 参数**：前台子意味着父 worker 要守着子终态、自己不能退（占着 worker 槽位），没有意义。
  // 描述里引擎那句 `run (optionally in background)` 同步改成只讲后台，否则模型会以为自己还能选前台。
  // ⚠ 一律**克隆后改**、绝不改引擎对象（`DELEGATE_DEFINITION` 是模块级共享常量，改它会污染其他使用者）。
  // `withInterruptedChildHint` 仍追加被停子的核对提示（被停子这个形状与前后台无关）。
  const engineDefinition = tool.definitions[0];
  const engineInputSchema = engineDefinition.inputSchema ?? {};
  const modelFacingDefinition = {
    ...engineDefinition,
    description: withInterruptedChildHint(
      String(engineDefinition.description ?? '')
        .replace(BACKGROUND_DESCRIPTION_FROM, BACKGROUND_DESCRIPTION_TO),
    ),
    inputSchema: {
      ...engineInputSchema,
      // 先克隆 properties 再筛键：直接 `delete` 会改到引擎那份 schema 上。
      properties: Object.fromEntries(
        Object.entries(engineInputSchema.properties ?? {}).filter(([key]) => key !== 'background'),
      ),
    },
  };
  /** #1299 站内 `delegate` 收口的工具错误返回（形状与引擎自己的 capacity_full/invalid_input 同族）。 */
  const childOptionRejected = (reason, error) => ({ ok: false, reason, error });

  return {
    definition: modelFacingDefinition,
    // issue #1301：暴露 runChild 供单测直接驱动「请求形状 + 归一」（非对外契约，与 testMakeRunCtx 同例）。
    runChild,
    rosterDir,
    leaseDir,
    transcriptsDir,
    transcriptPathFor,
    // issue #1303 T9：暴露内部谓词供单测直接驱动（非对外契约）：后台子派发后 isRunAlive 应为 true。
    isRunAlive,
    // issue #1303（评审 #1322）：worker 收到 detached 终态通知后调，从存活集删除（isRunAlive 随之变 false）。
    markChildTerminal,
    // issue #1303（评审 #1322 P1-3）：启动播种仍在跑的 detached 子（isRunAlive 随之变 true）。
    markChildLive,
    /**
     * 站内 `delegate` 的收口包装（#1299 + #261227-08）。
     * · `model` 非空：`runChild` 请求里没有 model 字段，传了会被静默忽略 ⇒ 响亮拒绝（这条保留）。
     * · `action==='run'` ⇒ **强制 `background:true`**（#261227-08：子只有后台一种形态）。模型即使显式
     *   传 `background:false` 或漏传也走脱离式后台：`detachedBackground:true` 让库立刻返回
     *   `{ok:true,runId,state:"running",background:true,detached:true}`，终态由 agentd `recordChildTerminal`
     *   收尾（名册/租约），父随后靠 `delegate result/status/tail` 或 M2 通知取结果。
     * ⚠ **克隆后再改**：`input` 是调用方（引擎桥接层 / 单测）递进来的对象，直接 `input.background = true`
     *   是原地改别人的东西（引擎可能在重试时重用同一个 input， mutation 会让「模型说了什么」失真）。
     */
    execute: async (input, context) => {
      if (typeof input?.model === 'string' && input.model !== '') {
        return childOptionRejected('child_model_not_supported', `delegate 暂不支持指定子模型（收到 model=${JSON.stringify(input.model)}）`);
      }
      // issue #1304 M3 T11a：非 `run` 的五个控制面 action，接了 `submitControlRequest` ⇒ **走 DB**（拦截，不进上游名册读）。
      // 引擎照旧写 roster/租约文件做自身簿记，但读侧真相 = DB。没接线（旧调用/单测）⇒ 回落上游 executeTool（行为不变）。
      const action = input?.action;
      if (action !== 'run' && STATION_CONTROL_ACTIONS.has(action) && typeof submitControlRequest === 'function') {
        try {
          const result = await submitControlRequest({
            action,
            childRunId: typeof input.runId === 'string' ? input.runId : undefined,
            ...(Number.isFinite(input.limit) ? { limit: input.limit } : {}),
          });
          // 透传控制面结果（含 `{ok:false,reason:'not_found'/'still_running'/...}` 这种「正常答案」）。
          // 只把“错误形态”（`{ok:false,error}` 且无 `reason`，即 IPC/portal 请求失败）归一成 `control_failed`，不谎报成功。
          if (result && result.ok === false && result.error !== undefined && result.reason === undefined) {
            return childOptionRejected('control_failed', result.error?.message ?? String(result.error));
          }
          return result ?? childOptionRejected('control_failed', 'control request returned no result');
        } catch (err) {
          return childOptionRejected('control_failed', String(err?.message ?? err));
        }
      }
      // 只给 `run` 补 background：其余 action（status/result/list/cancel/tail）没有这个字段，不该被添脏。
      const effective = input?.action === 'run' ? { ...input, background: true } : input;
      return tool.executeTool('delegate', effective, context ?? {});
    },
    /** 取走并清零子的 usage（worker 在 `RUN_FINISHED` 之前调一次；远程子恒零，纯运维日志）。 */
    takeChildUsage() {
      const taken = childUsage;
      childUsage = { input_tokens: 0, output_tokens: 0 };
      return taken;
    },
    /** 空实现（#1301：子在独立 worker 进程里，父进程侧没有可中止的子控制器；级联停由 agentd 负责）。 */
    dispose() {
      childUsage = { input_tokens: 0, output_tokens: 0 };
    },
  };
}
