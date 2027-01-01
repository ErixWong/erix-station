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
import fs from 'node:fs';
import path from 'node:path';

import { createDelegateTool, recordChildTerminal } from 'erix-agent/tools';

/**
 * 子 run 的轮数上限哨兵（worker 子 profile 用；轮数不再设硬闸，唯一硬闸是 agentd 的 deadline）。
 * 引擎要求正的安全整数、没有「无限」语义 ⇒ 给一个足够大的哨兵值。
 */
export const CHILD_ROUNDS_UNBOUNDED = 100_000;
/** 缺省子 run 时间预算（env `ERIX_DELEGATE_CHILD_TIMEOUT_MS`；必须 < 300s 的 agentd watchdog）。 */
export const DEFAULT_CHILD_DEADLINE_MS = 240_000;
/** 缺省每 FDE 子 run 并发上限（env `ERIX_DELEGATE_MAX`；租约目录每 FDE 共享 ⇒ 跨进程生效）。 */
export const DEFAULT_MAX_CONCURRENT = 2;
/**
 * issue #1369 M1：**后台派发的同步受理屏障**超时（ms）。`execute` 对 `action==='run'` 拿到上游
 * detached `ok:true` 后，**等该子首次派发 IPC 落定**最多这么久：
 *   · 落定是**精确 detached ack** ⇒ 原样回 `ok:true`（后台语义不变）；
 *   · 落定是**明确拒绝**（`SUBAGENT_RUN_RESPONSE ok:false`）⇒ 回模型可见 tool error（不再谎报已派发）；
 *   · **超时** ⇒ 结果不确定 ⇒ `dispatch_unconfirmed`（不判死、不重派）。
 * 导出供单测注入短值 / 钉值。
 */
export const DISPATCH_ACK_TIMEOUT_MS = 15_000;
/**
 * issue #1369 M2.1：**不确定**的派发 IPC 错误码——子**可能已经 spawn**，不能当确定失败：
 * `ipc_timeout`（agentd 没在期限内回包）/ `aborted`（父被中止 / IPC 断）/ `ipc_closed`（通道关闭）。
 * 其余 `ok:false` 的 code（`child_capacity_full` / `invalid_cwd` / `parent_gone` / `fork_failed` …）是
 * **明确拒绝**（子确定没起）。屏障与 `runChild` 的 catch 都按这张表分流。
 */
export const UNCERTAIN_DISPATCH_CODES = Object.freeze(['ipc_timeout', 'aborted', 'ipc_closed']);
/** 保活的最小间隔（保留导出：worker 侧的子保活节流仍引用这个口径）。 */
export const LIVENESS_MIN_INTERVAL_MS = 15_000;

/**
 * issue #1373：**未知租约**（本进程既不认识其活、也不认识其死）被判死的超龄阈值（ms）。
 * 取值依据：子 run 的最大 deadline 240s（`DEFAULT_CHILD_DEADLINE_MS`）+ 60s 余量 = 300_000。
 * 一个**真在干活**的子，其租约年龄不会超过「子最大寿命 + 调度余量」；而旧 worker 崩溃 / 权限 bug
 *（本单修的 0700 子目录使 agentd 写不进终态）留下的残留租约会一直变老。因此：
 *   · 未知租约年龄 **超过** 该阈值 ⇒ 判死（`isRunAlive` 答 `false`，可被本地容量 sweep 回收）；
 *   · **未超龄** ⇒ 继续保守保留（答 `undefined`，与 #1369 M2.4 的三态口径一致）。
 * 这解决真机现象：两个子结束后再派第三个子被本地容量闸拒 `capacity_full`，必须手工删 lease。
 * 导出供单测钉值 / 计算超龄时刻。
 */
export const UNKNOWN_LEASE_MAX_AGE_MS = 300_000;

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
    // issue #1369 M1：受理屏障超时，缺省用导出的常量；单测可注入短值验证超时/晚到 ack。
    dispatchAckTimeoutMs = DISPATCH_ACK_TIMEOUT_MS,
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

  /**
   * issue #1369 M2.4：本进程**已确知死**的后台子 runId（明确拒绝清理后 / 收到终态通知后）。
   * 与 `detachedLive` 互斥：集内的 id `isRunAlive` 答 `false`（可回收）。
   */
  const detachedKnownDead = new Set();

  // 评审 nit 8：已知死集上限（FIFO 淘汰）——worker 是短命兵，但防长命 worker 无限增长；
  //   Set 保持插入序 ⇒ 满时删最旧。上限远大于单 run 生命期的派发数，正常量不影响行为。
  const KNOWN_DEAD_CAP = 4096;
  const addKnownDead = (id) => {
    if (typeof id !== 'string' || id === '') return;
    if (!detachedKnownDead.has(id)) {
      while (detachedKnownDead.size >= KNOWN_DEAD_CAP) {
        const oldest = detachedKnownDead.values().next().value;
        if (oldest === undefined) break;
        detachedKnownDead.delete(oldest);
      }
    }
    detachedKnownDead.add(id);
  };

  /**
   * issue #1373：在共享 `leaseDir` 里找 `runId` 的租约获取时刻（`acquiredAt`）。
   * 只认合法槽位文件（`/^slot-(0|[1-9][0-9]*)\.lock$/`，与 capacity.js 的 `SLOT_FILE_PATTERN` 同形状；
   * `.tmp-*` 与其他文件一律忽略），解析 JSON，取 `holder.runId === runId` 且 `acquiredAt` 为**有限**数字的那份。
   * 目录不存在 / 读取失败 / JSON 解析失败 / 无匹配 ⇒ 一律 `undefined`（保守，不抛）。
   *
   * issue #1375（PR #1374 复评 P3）：`acquiredAt` 必须再过 `Number.isFinite`——槽位文件是盘上 JSON，
   * `JSON.parse('-1e400')` 会得到 `-Infinity`（`1e400` ⇒ `+Infinity`，同理 NaN），它们 typeof 仍是
   * `number`。这类**非有限时间戳**与「读不懂」同类：上游 capacity 谓词对非有限 `now`/时间戳一律拒绝
   * （roster `parseRosterFile` 对 `updatedAt` 同样要求有限），这里若放行，`-Infinity` 会被算成
   * `clock() - (-Infinity) = +Infinity > 阈值` ⇒ 一个时间戳不可信的租约被**误判超龄判死**并回收。
   * 保守忽略（答 `undefined` ⇒ fail-safe 保留）与「半写/损坏跳过」口径一致：不可信 ≠ 超龄。
   */
  const SLOT_LEASE_FILE_PATTERN = /^slot-(0|[1-9][0-9]*)\.lock$/u;
  const findLeaseAcquiredAt = (runId) => {
    let names;
    try {
      names = fs.readdirSync(leaseDir);
    } catch {
      return undefined; // 目录不存在 / 读不了 ⇒ 未知（保守）
    }
    for (const name of names) {
      if (!SLOT_LEASE_FILE_PATTERN.test(name)) continue;
      let holder;
      try {
        holder = JSON.parse(fs.readFileSync(path.join(leaseDir, name), 'utf8'));
      } catch {
        continue; // 半写 / 损坏 / 读不了：跳过（保守），不影响继续找其他槽
      }
      if (holder && typeof holder === 'object' && holder.runId === runId
        && typeof holder.acquiredAt === 'number' && Number.isFinite(holder.acquiredAt)) {
        // issue #1375：非有限（-Infinity/+Infinity/NaN，JSON 字面量 `-1e400`/`1e400` 可产出）一律保守忽略。
        return holder.acquiredAt;
      }
    }
    return undefined;
  };

  /**
   * issue #1369 M2.4 + #1373：**三态**同步存活谓词（0.40.1 `capacity.js` 的 `reclaimReason`）：
   *   1. 本进程刚派发且未终态（`detachedLive`）⇒ `true`（保留；**即使租约超龄也不得回收，活就是活**）；
   *   2. 本进程已确知死（`detachedKnownDead`：明确拒绝已清理 / 已报终态）⇒ `false`（可回收）；
   *   3. 其余（本进程从未派过 ⇒ 多半是**别的父 run 的子**或旧残留）：查盘上租约的 `acquiredAt`（#1373 兜底）：
   *      · 找到且 `clock() - acquiredAt > UNKNOWN_LEASE_MAX_AGE_MS`（300s）⇒ `false`（可回收）；
   *      · 否则 `undefined`（未知且未超龄 ⇒ fail-safe 保留）。
   *   上游 `reclaimReason` 把 `isRunAlive` 的返回值 `=== false` 当 `run-dead`（优先于 pid），
   *   **非 false（含 `undefined` / 抛错）一律保留**（fail-safe）。
   * 旧实现（#1369 M2.4）对一切未知一律 `undefined` ⇒ 旧残留 / 崩溃 / 权限 bug（#1373 的 0700 子目录
   *   使 agentd 写不进终态）留下的租约**永久**占满 `delegate` 配额（真机：必须手工删 lease）。
   * 为何不会误收别的父 run 的正常活子：子 run 的唯一硬闸是 agentd deadline（现配 ≤ 240s，
   *   `DEFAULT_CHILD_DEADLINE_MS`），**子最大寿命 240s < 300s 阈值** ⇒ 活子的租约年龄在阈值内，
   *   答 `undefined` 保留；本进程自己派过的活子走分支 1（`detachedLive` 优先，超龄也不收）。
   * 仍不用布尔：对「未知但未超龄」答 `undefined`，别的父的活租约照常不被误判死（M2.4 核心修复保留）。
   * 同一谓词也被上游 `roster.reconcile` 使用：超龄未知的 running 记录会被判 `interrupted`（自愈方向；
   *   读侧已走 DB，见 #1304/T11a）。
   */
  const isRunAlive = ({ runId }) => {
    if (detachedLive.has(runId)) return true;
    if (detachedKnownDead.has(runId)) return false;
    const acquiredAt = findLeaseAcquiredAt(runId);
    if (acquiredAt !== undefined && clock() - acquiredAt > UNKNOWN_LEASE_MAX_AGE_MS) return false; // 未知且超龄 ⇒ 判死可回收
    return undefined; // 未知且未超龄（或盘上根本没有）⇒ fail-safe 保留
  };

  /**
   * issue #1303（评审 #1322）：收到 agentd 的 detached 子终态通知时，把该 runId 从存活集删。
   * worker 顶层 IPC 处理器收到 `SUBAGENT_CHILD_TERMINAL` 后调（经 worker.js 的 `detachedTerminalSink` 桥接）。
   * best-effort：删不删都不得影响终态（roster/租约已由 agentd 落盘）；只为了让 `isRunAlive` 不长期谎报“活”。
   */
  const markChildTerminal = (runId) => {
    detachedLive.delete(runId);
    addKnownDead(runId);
  };

  /**
   * issue #1303（评审 #1322 P1-3）：启动时播种一个仍在跑的 detached 子到存活集（父崩溃重排后新 worker 的
   * `detachedLive` 为空 ⇒ 首个 reconcile 会误判子 `interrupted`）。worker 顶层 IPC 处理器收到
   * `SUBAGENT_LIVE_CHILDREN`（经 `detachedSeedSink` 桥接）后逐个调。同步入集，确保首个 reconcile 前已在集。
   */
  const markChildLive = (runId) => {
    if (typeof runId === 'string' && runId !== '') {
      detachedLive.add(runId);
      detachedKnownDead.delete(runId); // 重播种：从已知死集拉回（否则 crash-resume 后仍答 false）
    }
  };

  // -------------------------------------------------------------------------
  // issue #1369 M1/M2：后台派发的**同步受理屏障**。
  //   · `runChild` 把原始派发 IPC 的**落定**按 childRunId 留存（不一 settle 就删），
  //   · `execute` 拿到上游 detached `ok:true` 后 await 该落定，把明确拒绝 / 不确定转成模型可见结果。
  // -------------------------------------------------------------------------
  /** childRunId → { settled: Promise<{kind:'ok'|'err', value?, error?}>, createdAt }。 */
  const dispatchOutcomes = new Map();

  /**
   * 留存一次原始派发 IPC 的落定。用一个**与 `runChild` 自己 `await` 不同的观察者**（
   * `Promise.resolve(ipcPromise).then(ok, err)`）把结果归一成永不 reject 的 `{kind,value|error}`，
   * 这样屏障拿到的是一个只会兑现的 promise（不会因无人 catch 而 unhandled）。要覆盖「IPC 先于
   * `execute` 取值就已 settle」：无论 settle 早晚，观察者都是同步挂上、结果存进 `settled`。
   */
  function recordDispatchOutcome(childRunId, ipcPromise) {
    if (typeof childRunId !== 'string' || childRunId === '') return;
    // 防泄漏：录入前顺手掉掉超过 2×超时仍未被消费的陈旧项（正常路径屏障会立即消费）。
    const now = clock();
    for (const [id, ent] of dispatchOutcomes) {
      if (now - ent.createdAt > dispatchAckTimeoutMs * 2) dispatchOutcomes.delete(id);
    }
    dispatchOutcomes.set(childRunId, {
      createdAt: now,
      settled: Promise.resolve(ipcPromise).then(
        (value) => ({ kind: 'ok', value }),
        (error) => ({ kind: 'err', error }),
      ),
    });
  }

  /** 限时等一个**永不 reject** 的 promise；超时 ⇒ resolve `{kind:'timeout'}`（不抛）。 */
  function withAckTimeout(settledPromise, ms) {
    return new Promise((resolve) => {
      // 不 `unref`：屏障期间父 run 本就阻塞在本次工具调用上，定时器必须能到点触发把屏障推开；
      // 落定一到就 `clearTimeout`，不泄漏。
      const timer = setTimeout(() => resolve({ kind: 'timeout' }), ms);
      settledPromise.then((v) => { clearTimeout(timer); resolve(v); }, () => { clearTimeout(timer); resolve({ kind: 'err', error: new Error('dispatch outcome observer rejected') }); });
    });
  }

  /** 不确定结果的统一出口文案（对齐双语工具错误口径；不判死、不重派）。 */
  const dispatchUnconfirmed = (runId) => ({
    ok: false,
    runId,
    reason: 'dispatch_unconfirmed',
    error: `派发结果未确认，请用 delegate status ${runId} 确认，不要直接重派同任务`,
  });

  /**
   * 明确拒绝时的本地清理：用上游 `recordChildTerminal`（与 agentd 同口径）把本地名册标终态
   * （`ok:false` ⇒ state `failed`）+ 释放租约；**best-effort**，失败只 warn、不掩盖 tool error。
   * 不写 portal（ticket 之后失败 agentd 已有 `failChildRowBestEffort` 兜底）。
   */
  function cleanupRejectedDispatch(childRunId, message) {
    try {
      const res = recordChildTerminal({
        rosterDir, leaseDir, maxConcurrent, clock,
        runId: childRunId,
        outcome: { ok: false, error: message },
      });
      // 评审 nit 3：`recordChildTerminal` 未接受（如 `not_found`——名册无此记录）不静默，warn 出来便于定位。
      if (!res || res.ok !== true) {
        logger('warn', 'delegate reject roster cleanup not accepted (best-effort)', { childRunId, reason: res?.reason ?? 'unknown' });
      }
    } catch (err) {
      logger('warn', 'delegate reject roster cleanup failed (best-effort)', { childRunId, err: String(err?.message ?? err) });
    } finally {
      detachedLive.delete(childRunId);
      addKnownDead(childRunId);
    }
  }

  /**
   * 屏障主体：`execute` 拿到上游 detached `ok:true` 后调。只接受**精确 detached ack**；
   * 明确拒绝⇒`{ok:false,runId,reason:<code>,error,retryable}`+清理；超时/不确定⇒`dispatch_unconfirmed`。
   * 返回的 `runId` 保留，便于模型/日志定位。
   */
  async function awaitDispatchAck(runId, upstreamResult) {
    const entry = dispatchOutcomes.get(runId);
    // 没留存到落定（不应发生：任何 detached 派发都在 runChild 里录了）⇒ 当作不确定，不判死。
    const settled = entry
      ? await withAckTimeout(entry.settled, dispatchAckTimeoutMs)
      : { kind: 'timeout' };
    // 消费后删除（不泄露）；detachedLive / knownDead 按下面分支分别处置。
    dispatchOutcomes.delete(runId);
    if (settled.kind === 'timeout') return dispatchUnconfirmed(runId); // 超时：保留 detachedLive、不判死、不重派
    if (settled.kind === 'ok') {
      const v = settled.value;
      const isDetachedAck = !!v && v.state === 'running' && v.background === true && v.detached === true && v.childRunId === runId;
      // 精确 ack ⇒ 原样返回上游结果（后台语义不变）；非 ack 的兑现（不应发生在真 detached 链路）⇒ 保守当不确定。
      return isDetachedAck ? upstreamResult : dispatchUnconfirmed(runId);
    }
    // kind === 'err'：agentd 明确回了 `SUBAGENT_RUN_RESPONSE ok:false`（或 IPC 错）。
    const err = settled.error;
    const code = err?.code ?? 'dispatch_failed';
    if (UNCERTAIN_DISPATCH_CODES.includes(code)) {
      // 不确定（ipc_timeout / aborted / ipc_closed）：保留 detachedLive（避免 isRunAlive 误判死），不写 portal。
      return dispatchUnconfirmed(runId);
    }
    // 明确拒绝：模型可见 tool error。清理本地名册/租约（best-effort）——但 `child_already_running`
    //   跳过：那是另一次派发留下的同名（同 childKey）活子，不能把它标 failed / 还它的租约（评审 nit 7）。
    const message = String(err?.message ?? code);
    if (code !== 'child_already_running') cleanupRejectedDispatch(runId, message);
    return { ok: false, runId, reason: code, error: message, retryable: err?.retryable === true };
  }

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
      // issue #1369 M1：先拿住**原始派发 IPC 的 promise**并按 childRunId 留存它的落定（不一 settle
      // 就删），再自己 `await`。这个 promise 与屏障用的是同一个 IPC；两边各自有 catch/观察者，
      // 不会 unhandled。要在 `await` **之前**录入，才能覆盖「IPC 先于 execute 取值就已 settle」。
      // 评审 nit 2：`submitRunRequest` 若**同步抛**，旧代码发生在录入之前 ⇒ 屏障无条目当 timeout（unconfirmed）、
      //   而 catch 已标 knownDead（明确拒绝）⇒ 口径打架。用 try/catch 把同步抛转成 rejected promise 再录入，
      //   让两边看到同一个**明确拒绝**（IPC 仍同步发出，只是把同步抛纳入 promise 链）。
      // 评审 nit 1：只有 **后台** 派发需要留存（前台不走屏障、永不消费，录了只能靠淘汰）。
      let ipcPromise;
      try {
        ipcPromise = submitRunRequest({
          childRunId,
          task: typeof request.task === 'string' ? request.task : String(request.task ?? ''),
          cwd: childCwd,
          deadlineMs: budgetMs,
          signal,
          // issue #1303 T9：后台 ⇒ worker 侧把 `background:true` 带上，agentd 会**立即**回 detached ack（不等终态）。
          ...(isBackground ? { background: true } : {}),
        });
      } catch (syncErr) {
        ipcPromise = Promise.reject(syncErr);
      }
      if (isBackground) recordDispatchOutcome(childRunId, ipcPromise);
      const res = await ipcPromise;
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
      // issue #1303 T9：后台子派发就报错 ⇒ 从存活集出集（isRunAlive 不再谎报「活」）。
      // issue #1369 M2.1：但**不确定**类错误（ipc_timeout / aborted / ipc_closed）子**可能已 spawn** ⇒
      //   **保留** detachedLive（不标死，三态下也只会答 true，避免本地容量 sweep 误回收）；
      //   只有**明确拒绝**（其余 code）才出集并标已知死。前台子不碰这个集。
      // 注：父自己 aborted 时父 worker 即将退出，存活集意义不大；为保守仍按不确定处理（不标死）。
      if (isBackground) {
        if (UNCERTAIN_DISPATCH_CODES.includes(err?.code)) {
          // 不确定：保留在 detachedLive（子可能已起），不标死。
        } else if (err?.code === 'child_already_running') {
          // 评审 nit 7：同名（同 childKey）另一次派发的子还在跑 ⇒ 不标 failed、不还它租约、不标 knownDead、
          //   保留 detachedLive（isRunAlive 答 true 是对的）。
        } else {
          // 评审 nit 4：明确拒绝（含屏障已超时后**晚到**的拒绝）也走 cleanupRejectedDispatch：标名册 failed
          //   + 还租约 + 出 detachedLive + 标 knownDead（recordChildTerminal 幂等，与屏障那次清理不冲突）。
          cleanupRejectedDispatch(childRunId, String(err?.message ?? err?.code ?? 'dispatch_failed'));
        }
      }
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
      const result = await tool.executeTool('delegate', effective, context ?? {});
      // issue #1369 M1：**同步受理屏障**。上游 detached 分支不 await `runChild`，无论 agentd 最终接受还是
      // 拒绝都会先回一个 `ok:true,detached:true` ⇒ 旧行为下所有派发期拒绝都被隐藏（模型收到假 ok）。
      // 只对**成功形态**（`ok:true` 且带 `runId` 的 detached）上屏障；上游自己给的本地拒绝
      // （capacity_full / invalid_input 等 `ok:false`）无 runId/detached ⇒ 原样透出，不进屏障。
      if (input?.action === 'run' && result && result.ok === true && result.detached === true && typeof result.runId === 'string') {
        return await awaitDispatchAck(result.runId, result);
      }
      return result;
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
