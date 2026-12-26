// issue delegation P1（2026-11-08）——`delegate` 工具的宿主装配（子 run = **同进程嵌套的第二个
// `runToolLoop`**，不是本站 `runs` 表的一行）。
//
// 依据：`docs/design/runner-integration.md` §18.2（引擎事实清单，已逐条验证，本文件不重新推导）
// 与 `P1-WORKORDER.md` §2。库侧边界（`erix-agent` 0.32.0 `src/tools/delegation/tool.js`）：
//   ⚠ 版本号从 0.31.0 追到 0.32.0（#499 升级片）时**边界本身重跑过对账**：对两份 `npm pack` 解包
//   （`/tmp/ea31/package` / `/tmp/ea32/package`）跑 `diff -u …/src/tools/delegation/tool.js` **无任何输出**
//   （rc=0）⇒ 下面六条逐字仍成立，一个行号都没改。上游仓库侧同结论：
//   `git diff --stat v0.31.0..v0.32.0 -- src/tools/delegation/tool.js` 为空（#499 正文现查）。
//   · 库不 fork / 不 spawn / 不 import child_process —— **子 run 怎么跑起来归宿主**（`runChild`）；
//   · 父身份 `parentRunId` 由库从执行上下文 `context.runId` 自取，模型不可填（`tool.js:330`）；
//   · `termination` 只认**字符串**，给对象一律落 `failed`（`tool.js:94-98`）；
//   · `TERMINATION_TO_STATE` 表外一律 `failed`（`tool.js:67-79`）⇒ 本站判「正常收尾」的
//     `no_tool` / `continuation_exhausted` 必须**在交给库之前**归一成 `end_turn`（见下）；
//   · `deadlineMs` 给宿主的是**时长**，而引擎 `config.timing.deadlineMs` 要**绝对时刻**
//     （`tool.js:405` vs `orchestrator.js:2059-2062`）⇒ 换算只发生在 `runChild` 这一处；
//   · 前台子的 `cancel` 恒 `not_owned`（`owned` 只登记后台分支，`tool.js:455`/`:547`），库自己的
//     `AbortController` 不接外层 ⇒ **中止只能由宿主把父 signal 串到子的 signal 上**；
//   · `transcriptPathFor` 的返回值必须由宿主提供（库不猜路径），且必须与引擎文件 store 的
//     命名口径一致（`<dir>/<safeRunId(runId)>.jsonl`；`sub-<uuid>` 过 `safeRunId` 恒等）。
//
// 三条本站裁决（不是引擎要求，是决策者定的形状，改之前先读工单）：
//   ① **子的工具面 = 文件工具 + shell 两个实例的 schemas**，显式给出而不是从父数组里 filter：
//      不含 `delegate`（v1 不递归）、不含 `note_*`（父子共用 `scopeRef=sessionId` 的同一批笔记，
//      而引擎的 single-writer 约定靠 `runs_one_active_per_session` 唯一索引兜底——同进程嵌套的两个
//      loop 它管不到，见 `runner/worker.js` 的 notes 注释）、不含 skills 工具。
//      并且**复用父的 executor 实例**（`executeTool` 就是父那一个）⇒ 沙箱 jail 只有一个。
//   ② **子有自己那段短 system prompt**，不复用父的 `SYSTEM_PROMPT`（父那段写着 delegate 用法、
//      AGENTS.md 注入、预览端口规则，对子全是噪音，还会诱导它去调自己没有的工具）。
//   ③ **子的 usage 并进父的 `RUN_FINISHED.usage`**，不另发 ledger（`usage_ledger_run_source_key
//      UNIQUE (run_id, source)` + `ON CONFLICT DO NOTHING`，第二行会被静默吞掉）。
import path from 'node:path';

import { createFileTranscriptStore, runToolLoop } from 'erix-agent';
import { foldMinTokensFor, TOOL_RESULT_TTL_ROUNDS } from './fold-knobs.js';
import { createDelegateTool } from 'erix-agent/tools';

/**
 * 子 run 传给引擎的轮数上限（issue #1280：轮数限制退役，子 run 唯一硬闸是时间）。
 * 引擎要求**正的安全整数**、没有「无限」语义 ⇒ 给一个足够大的哨兵值。显式
 * `reflection: false` 会压住「`maxRounds >= 16` 自动开 judge」那条（已核
 * `orchestrator.js:2097-2109`），所以大轮数不会误开 judge。
 */
export const CHILD_ROUNDS_UNBOUNDED = 100_000;
/** 缺省子 run 时间预算（env `ERIX_DELEGATE_CHILD_TIMEOUT_MS`；必须 < 300s 的 agentd watchdog）。 */
export const DEFAULT_CHILD_DEADLINE_MS = 240_000;
/** 缺省每 FDE 子 run 并发上限（env `ERIX_DELEGATE_MAX`；租约目录每 FDE 共享 ⇒ 跨进程生效）。 */
export const DEFAULT_MAX_CONCURRENT = 2;
/** 子 run 保活的最小间隔（同一子 15s 内只上一次心跳）。 */
export const LIVENESS_MIN_INTERVAL_MS = 15_000;

/** usage 里会被累加的字段（引擎口径：`cacheRead`/`cacheWrite` 只在来源报过时才出现）。 */
const USAGE_FIELDS = Object.freeze(['input_tokens', 'output_tokens', 'cacheRead', 'cacheWrite']);

/**
 * 本站判「正常收尾」、但引擎映射表里落 `failed` 的 reason（`tool.js:67-79` 表外一律 failed）。
 * 分级依据：`portal/frontend/src/lib/terminationReasons.ts` 的 FAIL 集合**不含**这两个（灰不是红），
 * 而名册 state 只有 7 个取值、没有「灰」这一档 ⇒ 在交给库之前归一成 `end_turn`（**不改库、不自造新词**）。
 * 原始 reason 只进日志，不进名册（库的 `finishRun` 只搬白名单键，多余的键根本落不了盘）。
 */
export const STATION_OK_BUT_ENGINE_FAILED = Object.freeze(['no_tool', 'continuation_exhausted']);

/** 本站的归一表（从上面那张派生，不要手写两份）：原始 reason → 交给库的 reason。 */
export const DELEGATE_REASON_NORMALIZATIONS = Object.freeze(
  Object.fromEntries(STATION_OK_BUT_ENGINE_FAILED.map((reason) => [reason, 'end_turn'])),
);

/** 子 run 的 system prompt（裁决 ②）。刻意短，且明说「没有 delegate 工具」。 */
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
 * 引擎 reason → **交给库的** reason（本站的归一，工单 §2.3）。
 * · `no_tool` / `continuation_exhausted` → `end_turn`（本站当正常收尾，名册要落 `completed`）；
 * · 其余原样透传（`end_turn` / `judge_done` / `aborted` / `max_rounds_cap` / `stall` / `failed` /
 *   `persistence_failed` / `final_guard_unverified` …）；
 * · 拿不到 reason → `undefined`（让库按「没给 termination」处理，不自己发明词）。
 */
export function normalizeChildTermination(termination) {
  const reason = terminationReasonOf(termination);
  if (reason === undefined) return undefined;
  // 只认自有属性：`reason` 是运行时字符串，未知值要**原样透传**；直接 `??` 会在 `'constructor'`
  // 上取到继承函数并把它当 reason 返回。
  // ⚠ 这里**不** import `portal/src/dict.js#ownValue`：`runner/` 是独立包、单独进容器镜像，
  //   生产代码从不跨包 import portal（只有测试会）。纪律同源，实现各留一份。
  return Object.hasOwn(DELEGATE_REASON_NORMALIZATIONS, reason)
    ? DELEGATE_REASON_NORMALIZATIONS[reason]
    : reason;
}

/**
 * usage 逐字段相加，返回**新对象**（绝不原地改：引擎的 usage 对象身份是契约，见
 * `orchestrator.js:1247` 的注释）。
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
 * 保活节流（工单 §5 判据 10）：同一个子 run 在 `intervalMs` 内只回调一次。
 * 去掉节流 ⇒ 每个引擎事件上一次心跳（一轮几十个事件 ⇒ IPC 洪水）；去掉保活 ⇒ 子 run 执行期
 * 父 worker 零 IPC ⇒ agentd 的 F6 watchdog（默认 300s）会把真在跑的子当死循环误杀。两个方向各红一次。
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
      // 心跳是加分项：观察者抛错绝不打死子 run（引擎观察者的通用口径）。
    }
    return true;
  };
}

/**
 * 存活谓词（照 `bin/delegation.js:83-101` 的语义，逐条不许改）：
 * `kill(pid,0)` 成功 ⇒ 活；`EPERM` ⇒ 活（存在但没权限发信号）；`ESRCH` ⇒ 死；
 * **其它错误码 ⇒ 算活**（库拿这个谓词写 `interrupted`，只有「确知没这个进程」才允许说死）。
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

/** 串中止：父 signal 或库给的 signal 任一 aborted ⇒ 子的 signal aborted。 */
function combineSignals(signals) {
  const list = signals.filter((s) => s !== undefined && s !== null);
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  // Node < 22 兜底（本站 engines >= 22，正常走不到）：手工桥接。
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
 * 装配本站的 `delegate` 工具。
 *
 * @param {Object} o
 * @param {string} o.parentRunId        **本站真 runId**（不是 transcriptKey/sessionId，工单 §5-1）
 * @param {string} o.parentCwd          子 run 的缺省工作目录（= 父的 cwd）
 * @param {string} o.delegationDir      `<home>/delegation`（由 agentd 下行 `delegation_dir`，
 *                                      **不要**在这里从 `process.env.HOME` 自己拼 ⇒ 路径只有一个真相源）
 * @param {Object} o.provider           父的 provider 实例（同一凭据 / 超时口径）
 * @param {Array} o.childTools          子的工具面（裁决 ①：文件工具 + shell 的 schemas，显式给出）
 * @param {Function} o.executeTool      父的 executeTool（子的 file/shell 执行走**同一个**实例 ⇒ 同一个 jail）
 * @param {string} [o.childSystemPrompt] 子的 system prompt（缺省 `CHILD_SYSTEM_PROMPT`）
 * @param {Object} [o.engineModelMetadata] 本站的模型快照（snake_case：`context_window` / `max_output_tokens`），
 *                                      与父同源；camelCase 映射在本文件（worker.js 的 #309 锁只允许一处）
 * @param {Object} [o.modelMetadata]      直接覆盖 camelCase 元数据（测试/其它调用方）
 * @param {number} [o.maxTokens]        与父同源（`config.tuning.maxTokens`）
 * @param {number} [o.childDeadlineMs]  子时间预算（**时长**）；issue #1280 后是子 run 唯一硬闸（轮数不再设限）
 * @param {number} [o.maxConcurrent]    并发上限（跨进程共享 `leaseDir`）
 * @param {AbortSignal} [o.parentSignal] 父 run 的 abort signal（中止级联的唯一通路）
 * @param {(childRunId: string) => void} [o.onChildLiveness] 保活出口（内部节流 ≥ `livenessIntervalMs`）
 * @param {(level: string, msg: string, fields?: Object) => void} [o.logger]
 * @param {Function} [o.runToolLoopImpl] 引擎入口（缺省 `erix-agent` 的 `runToolLoop`；只为判据可观察）
 * @param {() => number} [o.clock]      可注入时钟（判据 9 要注入定值）
 * @param {number} [o.livenessIntervalMs]
 */
/**
 * issue #1288（设计 §7）：给子的 session store 包一层**文件镜像**。
 *
 * 口径只有一条：**DB 先、文件后，文件失败只能降为 warn**。账本已在 DB 里 durable，
 * 镜像写坏不应该把一个子 run 说成失败（那会让「磁盘满」变成「子的结局」）。
 * 镜像的键是 `childRunId`（引擎调进来的是 `childSessionId`），因为名册里的 `transcriptPath`
 * 指的就是 `<childRunId>.jsonl`——键对不上就是一份永远不被读的字节。
 * 除 `appendRound` 外其余方法**不**镜像：镜像只是 `tail` 的读物，不是恢复数据源。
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

export function createStationDelegation(o = {}) {
  const {
    parentRunId, parentCwd, delegationDir,
    provider, childTools, executeTool, childSystemPrompt = CHILD_SYSTEM_PROMPT,
    modelMetadata, maxTokens, engineModelMetadata,
    childDeadlineMs = DEFAULT_CHILD_DEADLINE_MS,
    maxConcurrent = DEFAULT_MAX_CONCURRENT,
    parentSignal, onChildLiveness, logger = () => {},
    // issue #1288（设计 §6）：子的**独立会话身份**由宿主注入（worker 经 agentd 要三元组）。
    // 三者缺一（单测 / 未接线的装配）⇒ 子沿 P1 原路（纯文件账本 + 引擎 runId 当 store key）。
    spawnSession = null, finishSession = null, makeChildStore = null,
    clock = () => Date.now(),
    livenessIntervalMs = LIVENESS_MIN_INTERVAL_MS,
  } = o;

  if (typeof parentRunId !== 'string' || parentRunId === '') {
    throw new TypeError('delegation: parentRunId 必须是本站真 runId（非空字符串）');
  }
  if (typeof delegationDir !== 'string' || delegationDir === '') {
    throw new TypeError('delegation: delegationDir 必须是 agentd 下行的 delegation_dir（非空字符串）');
  }
  if (!Array.isArray(childTools)) {
    throw new TypeError('delegation: childTools 必须由调用方显式给出（文件工具 + shell 的 schemas 数组）');
  }

  /**
   * 子的模型元数据与 `maxTokens`：与父**同源**（本站只有 `engineModelMetadata` 这一份快照，
   * camelCase 的映射点以 `#309` 的防漂移锁钉在 worker.js 的**一处**，所以本文件接 snake_case 快照
   * 自己映射；`modelMetadata` / `maxTokens` 两个入参是测试与将来其它调用方的覆盖口）。
   */
  const childModelMetadata = modelMetadata ?? (engineModelMetadata
    ? {
      contextWindowTokens: engineModelMetadata.context_window,
      maxOutputTokens: engineModelMetadata.max_output_tokens,
    }
    : undefined);
  const childMaxTokens = maxTokens ?? engineModelMetadata?.max_output_tokens;

  // §3 落盘布局（唯一真相，门户 P2 按同一布局读）：roster 按父 run 分片、leases 每 FDE 共享、
  // transcripts 扁平按子 runId。
  const rosterDir = path.join(delegationDir, 'roster', parentRunId);
  const leaseDir = path.join(delegationDir, 'leases');
  const transcriptsDir = path.join(delegationDir, 'transcripts');
  const childStore = createFileTranscriptStore({ dir: transcriptsDir });
  /**
   * issue #1288（评审 #4）：**每个子自己的** AbortController（childRunId → controller）。
   * 为什么要有这张表：中止面原本只有两条——`request.signal`（库给的前台取消）与 `parentSignal`（父 run
   * 停止），两条都会「连坐」。而「子的租约被 portal 裁决没了」只该死这一个子 ⇒ 需要第三个入口。
   */
  const childAborts = new Map();
  /**
   * issue #1288：DB 是子的**唯一真相**，家目录那份文件降级成宿主维护的镜像（设计 §7）——
   * 它只为引擎的 `delegate tail` 与 #1128 读侧的旧形状存在，可以随时删（丢了只少一个 `tail` 视图）。
   * 与 `childStore` 同一目录 ⇒ 旧子（文件即账本）与新子（镜像）在同一个路径命名空间里。
   */
  const ledgerMirror = createFileTranscriptStore({ dir: transcriptsDir });
  /** 引擎入口可注入（判据 8/9/10 要看子 run 真正拿到什么入参）；缺省就是引擎本体。 */
  const runLoop = typeof o.runToolLoopImpl === 'function' ? o.runToolLoopImpl : runToolLoop;

  /** 子的 usage 累加器（`takeChildUsage()` 取走并清零；worker 把它并进 `RUN_FINISHED.usage`）。 */
  let childUsage = { input_tokens: 0, output_tokens: 0 };
  const childToolNames = new Set(childTools.map((t) => t?.name).filter((n) => typeof n === 'string'));
  /**
   * issue #1299：子的执行口包一层名字闸门。引擎的 `executeTool` 按名字路由、**不校验声明集**
   * （`runner/worker.js` 的 delegate/notes/skills 分支都按 `options.name` 分流）⇒ 子模型若吐
   * `delegate` 会递归派生子、吐 `note_*` 会写父子共用的那批笔记。这里只放行 `childToolNames`
   * （文件工具 + shell），其余抛错（引擎把抛错 catch 成工具错误）。**父自己的 `executeTool` 不动**。
   */
  const childExecuteTool = async (options) => {
    const name = options?.name;
    if (!childToolNames.has(name)) {
      throw new Error(`子 run 越界工具：${String(name)}（子的工具面只有文件工具与 shell）`);
    }
    return executeTool(options);
  };

  const notifyLiveness = createLivenessThrottle({
    intervalMs: livenessIntervalMs,
    clock,
    onEvent: (childRunId) => {
      try {
        onChildLiveness?.(childRunId);
      } catch (err) {
        logger('warn', 'delegate liveness send failed', { childRunId, err: String(err?.message ?? err) });
      }
    },
  });

  /** 宿主登记的子账本位置（引擎文件 store 的命名口径；`sub-<uuid>` 过 `safeRunId` 恒等）。 */
  const transcriptPathFor = (runId) => path.join(transcriptsDir, `${runId}.jsonl`);

  /** 子的实际工作目录：没给就用父的（P1 不做子独立 cwd 校验，越界由 jail 在工具层拒）。 */
  const cwdFor = (requested) => path.resolve(requested ?? parentCwd ?? process.cwd());

  /**
   * issue #1288：子 run 的**身份从哪来**（设计 §5）。
   *   · `spawnSession`/`makeChildStore` 缺席 ⇒ `null`：沿 P1 原路（单测与未接线的装配走这里）。
   *   · 旧 portal 没这个端点（404 `not_found`）⇒ 也返 `null` 并 warn：那是**部署序**问题（旧 agentd/旧 portal），
   *     不是子的失败——把子打死等于把「两边没同步升级」说成「这个子的任务做错了」。
   *   · 其余错误（典型是 409 `lease_lost`）原样上抛，由 `runChild` 归一成子的结局。
   */
  async function resolveChildIdentity(childRunId) {
    if (typeof spawnSession !== 'function' || typeof makeChildStore !== 'function') return null;
    let r;
    try {
      r = await spawnSession({ childRunId });
    } catch (err) {
      if (err?.code === 'not_found') {
        logger('warn', 'delegate subagent session endpoint missing, child falls back to file ledger', {
          childRunId, err: String(err?.message ?? err),
        });
        return null;
      }
      throw err;
    }
    const sessionId = typeof r?.session_id === 'string' ? r.session_id : null;
    const runId = typeof r?.run_id === 'string' ? r.run_id : null;
    const claimToken = typeof r?.claim_token === 'string' ? r.claim_token : null;
    if (!sessionId || !runId || !claimToken) {
      // 缺任何一格都写不了 DB：没 key 写不进账本，没 token 过不了 fencing。这里故意不许「部分可用」。
      throw Object.assign(new Error(`subagent session response incomplete: keys=${JSON.stringify(Object.keys(r ?? {}))}`),
        { code: 'subagent_session_malformed' });
    }
    return { sessionId, runId, claimToken, leaseUntil: r?.lease_until ?? null, replayed: r?.replayed === true };
  }

  function accumulateUsage(usage) {
    for (const key of USAGE_FIELDS) {
      const value = Number(usage?.[key]);
      if (Number.isFinite(value) && value !== 0) {
        childUsage[key] = (Number(childUsage[key]) || 0) + value;
      }
    }
  }

  /**
   * 子 run 怎么跑（库的唯一注入点）。**必须把抛错归一成正常返回**：abort / 轮数耗尽 / 超时是
   * 「子 run 的结局」，不是宿主的异常——上抛会让库写 `state=failed` + `errorMessage`，而父 run
   * 不该因为子怎么结束而失败。
   */
  async function runChild(request) {
    const childRunId = request.runId;
    const childCwd = cwdFor(request.cwd);
    // issue #1280：预算**只能缩短、不能延长**配置上限，且取整。正数（包括 <1ms 的小数）下取整后
    // **至少夹到 1ms**（不回退到完整配置预算——那会让 0.5ms 的请求反而拿到 240000ms）；
    // 0 / 负数 / NaN / 非有限 ⇒ 走配置值。
    const requestedBudget = Number.isFinite(request.deadlineMs) && request.deadlineMs > 0
      ? Math.max(1, Math.floor(request.deadlineMs))
      : null;
    const budgetMs = requestedBudget === null
      ? childDeadlineMs
      : Math.min(requestedBudget, childDeadlineMs);
    // issue #1280：引擎侧 `config.timing.deadlineMs` 是已退役的 run 死线（唯一读点是 judge 的
    // `roundFacts.remainingMs`，子 run 不跑 judge ⇒ 恒不被读）⇒ 硬停机只能由宿主自己用 AbortSignal 做。
    // `AbortSignal.timeout` 在 Node ≥22 可用、定时器 unref、delay 须为 uint32（budgetMs 已钳到
    // ≤ childDeadlineMs ≤ 240000）。超时会以 `TimeoutError` 作为 abort reason 传下去；引擎 abort 是
    // **抛错**（`fail()` → `termination.reason = 'aborted'`），由本函数 catch 归一。
    const timeoutSignal = AbortSignal.timeout(budgetMs);
    // 子级 abort 也串进来：`abortChild(childRunId)` 只让**这一个**子进入 aborted（评审 #4）。
    const childAbort = new AbortController();
    childAborts.set(childRunId, childAbort);
    const signal = combineSignals([request.signal, parentSignal, timeoutSignal, childAbort.signal]);
    const parentAborted = () => request.signal?.aborted === true || parentSignal?.aborted === true;
    const startedAt = clock();

    // issue #1288（设计 §5/§6）：先给子拿身份，再决定它往哪儿写账本。顺序是硬的：
    // **先写文件再建身份**会留下一份「有账本没有 run」的镜像，而它在读侧的形状与
    // 「这个子什么都没干」逐字相同。身份拿不到则本子归一成失败，**绝不上抛**（上抛会把父 run 拖下水）。
    let ident = null;
    try {
      ident = await resolveChildIdentity(childRunId);
    } catch (err) {
      // 身份拿不到就提前返回 —— 这里也要销账：否则 `childAborts` 留一条 stale controller，
      // 而那个 `finally`（它在下面的 try/finally 里）根本没进过（评审 261226-05）。
      childAborts.delete(childRunId);
      if (parentAborted()) {
        return { text: '', termination: 'aborted', error: String(err?.message ?? err) };
      }
      logger('warn', 'delegate child session unavailable', { childRunId, err: String(err?.message ?? err) });
      return { text: '', termination: 'failed', error: `subagent session unavailable: ${String(err?.message ?? err)}` };
    }
    /**
     * 子的 store key：有身份 ⇒ 子会话 id（与主 run 同一条规则：store key = sessionId）；
     * 无身份（旧 portal / 未接线）⇒ 引擎给的 `childRunId`（P1 原路，文件账本）。
     */
    const childStoreKey = ident === null ? childRunId : ident.sessionId;
    const store = ident === null
      ? childStore
      : withLedgerMirror(
        makeChildStore(ident.sessionId, { runId: ident.runId, claimToken: ident.claimToken }),
        ledgerMirror,
        childRunId,
        (err) => logger('warn', 'delegate ledger mirror failed', { childRunId, err: String(err?.message ?? err) }),
      );

    /**
     * 子的终态收敛（设计 §8）：`PUT /runs/<childRunId>/state` 走**子自己的**租约，best-effort——
     * portal 不可达时子 run 行留在 `running`，租约过期由 reaper 收敛成 failed（§5）。
     * 父不能因为子的记账写不下去而失败：父手里已经有子的答案。
     */
    async function notifyFinish(payload) {
      if (ident === null || typeof finishSession !== 'function') return;
      try {
        await finishSession({ childRunId, sessionId: ident.sessionId, runId: ident.runId, ...payload });
      } catch (err) {
        logger('warn', 'delegate child finish failed', { childRunId, err: String(err?.message ?? err) });
      }
    }

    try {
      const result = await runLoop({
        provider,
        tools: childTools,
        executeTool: childExecuteTool,
        store,
        ...(signal ? { signal } : {}),
        config: {
          input: {
            system: childSystemPrompt,
            initialUserMessage: typeof request.task === 'string' ? request.task : String(request.task ?? ''),
            wrapup: false,
          },
          run: {
            // issue #1288：有身份 ⇒ store key 是**子会话 id**（与主 run 同规则）；没身份 ⇒ 仍是 `sub-…`。
            // `parentRunId` **不变**：它仍是名册里的父身份（判据 D1 钉这点）。
            runId: childStoreKey,
            parentRunId,
            cwd: childCwd,
            maxRounds: CHILD_ROUNDS_UNBOUNDED,
            stream: true,
            // 与父同口径（issue #288 缺陷 C）：崩溃恢复时不盲目重放挂起工具。
            replayPolicy: 'per-tool-declaration',
            // 子 run 不跑反思/judge（省一次主力模型调用，也让终局词汇收敛）。
            reflection: false,
            completion: false,
          },
          ...(childModelMetadata || childMaxTokens
            ? {
              metadata: {
                task: request.task,
                ...(childModelMetadata ? { modelMetadata: childModelMetadata } : {}),
              },
              tuning: { ...(childMaxTokens ? { maxTokens: childMaxTokens } : {}) },
            }
            : {}),
          folding: {
            context: { keepRounds: 6 },
            // 261214-28/29：子 run 以前**没传**这两个旋钮 ⇒ 落到引擎默认（ttl=2 / minTokens=4000，
            // cacheCapable=false 那支）⇒ 子 run 早期轮读的文件很快就只剩占位符。
            // 与主 run 同源（lib/fold-knobs.js）：ttl 12、尺寸阈值按本模型的上下文窗口比例算。
            // issue #1280 解耦：轮数限制退役后子 run 不再有轮数预算，**绝不能**把轮数常数混进
            // TTL（否则 CHILD_ROUNDS_UNBOUNDED=100000 会把 ttl 拉到 100000 ⇒ 子 run 生命周期内
            // 工具结果几乎不折叠 ⇒ 上下文/token 暴涨）。故固定与主 run 同源的 TOOL_RESULT_TTL_ROUNDS。
            toolResultTtl: TOOL_RESULT_TTL_ROUNDS,
            toolResultFoldMinTokens: foldMinTokensFor(childModelMetadata?.contextWindowTokens),
          },
          // ⚠ **绝对时刻**：库里那个 `deadlineMs` 是时长（名册的 `deadlineAt = now + deadlineMs`），
          // 引擎读的是 epoch 毫秒 ⇒ 换算只在这一处（工单 §5 判据 9）。
          timing: { deadlineMs: clock() + budgetMs },
        },
        // 只保活，**不转发事件**（子的对话不进父的事件流；P2 从子的账本文件读）。
        onEvent: () => notifyLiveness(childRunId),
      });

      const rawReason = terminationReasonOf(result?.termination);
      let reason = normalizeChildTermination(result?.termination);
      // issue #1280 归因（父取消优先）：正常返回里若带 abort 类终态而父没取消、timeoutSignal 已
      // abort ⇒ 是宿主超时，归 'timeout'（不会误改 completed / max_rounds_cap）。
      if (reason === 'aborted' && !parentAborted() && timeoutSignal.aborted === true) {
        reason = 'timeout';
      }
      // issue #1128：子 run **不进 `runs` 表、不产生 `tool_calls`** ⇒ 它撞轮数上限在数据面上完全
      // 不可见；而旧写法只在「原始 reason ≠ 归一 reason」时才记一行，`max_rounds_cap` 原样透传
      // ⇒ 连那一行都没有。所以这里**每次收尾都记**，并带上「撞在第几轮 / 预算多少 / 花了多久」：
      // 这是回答「子 run 是不是撞墙 / 撞时闸」的唯一证据来源。撞墙或宿主超时升 warn（运维面要一眼看见）。
      const noisy = reason === 'max_rounds_cap' || reason === 'timeout';
      logger(noisy ? 'warn' : 'info', 'delegate child finished', {
        childRunId,
        reason: rawReason ?? reason,
        normalized: reason,
        rounds: Number.isSafeInteger(result?.rounds) ? result.rounds : null,
        elapsedMs: clock() - startedAt,
        budgetMs,
      });
      accumulateUsage(result?.usage);
      // ⚠ `termination` 必须是**对象** `{ reason }`：U2 的 `finishRun` 按 `termination.reason` 读，
      // 给字符串会被 400 拒（而这里的失败只落一行 warn ⇒ 子 run 停在 running、usage 不入 ledger）。
      await notifyFinish({ ok: true, termination: { reason }, usage: result?.usage, rounds: result?.rounds });
      return {
        text: typeof result?.finalText === 'string' ? result.finalText : '',
        termination: reason,
        verification: result?.verification,
        usage: result?.usage,
        rounds: result?.rounds,
      };
    } catch (err) {
      // issue #1280 归因（父取消优先）：引擎对 abort 一律抛错且 `termination.reason='aborted'`，
      // 光看错分不清「父取消」还是「宿主超时闸到点」。父 signal 优先 ⇒ 归 'aborted'（delegation.test.js
      // 的父取消判据钉死这点）；父没取消而 timeoutSignal 已 abort ⇒ 这是宿主超时，在归一**之前**把
      // err.termination.reason 改写成 'timeout'（库的 TERMINATION_TO_STATE 把 timeout 映射到名册
      // state='timeout'，前端渲染为失败态；不改 normalizeChildTermination 本身）。
      const abortedByParent = parentAborted();
      if (!abortedByParent && timeoutSignal.aborted === true
        && terminationReasonOf(err?.termination) === 'aborted') {
        try {
          if (err && typeof err === 'object') {
            (err.termination ??= {}).reason = 'timeout';
          }
        } catch { /* err 不可写时忽略，退回默认归一 */ }
      }
      const rawReason = terminationReasonOf(err?.termination);
      const reason = normalizeChildTermination(err?.termination) ?? 'failed';
      accumulateUsage(err?.usage);
      // 同上：`termination` 是对象；`error` 也是对象（`runs.error` 的口径是 `{code,message,retryable}`，
      // 传字符串会被 portal 拒掉，子的终态就永远收不进去）。原始文本留在 `message` 里，不丢信息。
      await notifyFinish({
        ok: false,
        termination: { reason },
        usage: err?.usage,
        error: { code: 'failed', message: String(err?.message ?? err), retryable: false },
      });
      logger('warn', 'delegate child finished', {
        childRunId,
        reason: rawReason ?? 'threw',
        normalized: reason,
        rounds: Number.isSafeInteger(err?.rounds) ? err.rounds : null,
        elapsedMs: clock() - startedAt,
        budgetMs,
        err: String(err?.message ?? err),
      });
      return {
        text: typeof err?.finalText === 'string' ? err.finalText : '',
        termination: reason,
        error: String(err?.message ?? err),
      };
    } finally {
      // 收尾必销账：留在表里的条目会让 `abortChild` 对一个已经结束的子谎称「已中止」。
      childAborts.delete(childRunId);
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
    // P1 不投递（§4.4）：后台子 run 完成只记一行日志，父 run 自己 `action=result` 去取。
    notifyParent: (text) => logger('warn', 'delegate child finished', { parentRunId, notification: text }),
  });

  // issue #1299：给模型的工具定义去掉 `background`（前台是站内唯一路径，后台投递链路未接）；
  // 克隆后删属性，绝不改引擎对象。评审 261226-02：描述里的 "run (optionally in background)" 也要去掉
  // ——否则模型仍会被诱导去试一个已被拒的参数（每次试都白烧一轮工具调用）。
  const modelFacingDefinition = {
    ...tool.definitions[0],
    description: String(tool.definitions[0].description ?? '')
      .replace('run (optionally in background)', 'run'),
    inputSchema: {
      ...tool.definitions[0].inputSchema,
      properties: (() => {
        const props = { ...tool.definitions[0].inputSchema.properties };
        delete props.background;
        return props;
      })(),
    },
  };
  /** #1299 站内 `delegate` 收口的工具错误返回（形状与引擎自己的 capacity_full/invalid_input 同族：`{ok:false,reason,error}`）。 */
  const childOptionRejected = (reason, error) => ({ ok: false, reason, error });

  return {
    definition: modelFacingDefinition,
    /** 名字集合（判据 8 用；子的工具面里不该有 delegate / note_* / skills）。 */
    childToolNames,
    rosterDir,
    leaseDir,
    transcriptsDir,
    transcriptPathFor,
    /**
     * 站内 `delegate` 的收口包装（#1299）。两种入参在**调 executeTool 之前**直接拒，不产生子 run 行：
     * · `background===true`：后台子 run 的投递/唤醒链路在站内还没接通（父靠 action=result 自取）
     *   ⇒ 上游 erix-agent#1221 修好前一律拒。
     * · `model` 非空：0.39.2 的 `runChild` 请求里没有 model 字段，传了会被静默忽略 ⇒ 响亮拒绝
     *   （schema 里的 model 参数待上游去掉）。
     */
    execute: (input, context) => {
      if (input?.background === true) {
        return childOptionRejected('background_not_supported', 'delegate background=true 当前不支持：后台子 run 的投递链路尚未接通');
      }
      if (typeof input?.model === 'string' && input.model !== '') {
        return childOptionRejected('child_model_not_supported', `delegate 暂不支持指定子模型（收到 model=${JSON.stringify(input.model)}）`);
      }
      return tool.executeTool('delegate', input, context ?? {});
    },
    /** 取走并清零子的 usage（worker 在 `RUN_FINISHED` 之前调一次）。 */
    takeChildUsage() {
      const taken = childUsage;
      childUsage = { input_tokens: 0, output_tokens: 0 };
      return taken;
    },
    /**
     * 中止**某一个**子 run（issue #1288 评审 #4）。`true` = 确实有个在跑的子被中止了。
     * 触发方是 agentd（它才知道 portal 把谁的租约判没了）：worker 收到 `subagent_abort` 后调这里。
     * 与 `parentSignal` 的分工：那条是「父 run 停了 ⇒ 全部子停」，这条是「只有这个子的租约没了」。
     */
    abortChild(childRunId, reason = 'lease_lost') {
      const controller = childAborts.get(childRunId);
      if (!controller) return false;
      controller.abort(new Error(`subagent aborted: ${reason}`));
      logger('warn', 'delegate child aborted by host', { childRunId, reason });
      return true;
    },
    /**
     * 库没有 `release`/`dispose` 口（`capacity.release` 在每次终态写里自己还槽，工具实例本身
     * 只有 `definition` / `execute`）⇒ 本方法是空实现，只清保活水位，给将来留一个接点。
     */
    dispose() {
      childUsage = { input_tokens: 0, output_tokens: 0 };
      childAborts.clear();
    },
  };
}
