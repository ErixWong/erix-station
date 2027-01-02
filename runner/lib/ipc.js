// IPC 协议常量与辅助（agentd ↔ worker 共享，零依赖）。
// 依据：docs/design/runner-integration.md §5（消息表）——传输用 Node child_process.fork 内建 IPC 通道（JSON 序列化）。
// 所有消息 {type, ...}；请求/响应式消息带 req_id（worker 侧单调递增）。

/** 消息类型（runner §5 消息表）。 */
export const MSG = {
  // worker → agentd
  WORKER_READY: 'worker_ready',
  EVENT: 'event',
  STORE_REQUEST: 'store_request',
  /**
   * issue #1301（M1，docs/design/runner-integration.md §18）：**子 run 改由 agentd 另起一个 worker 进程执行**。
   * worker（父）→ agentd：请求跑一个子 run。必须由 agentd 应答——容器 token 与父的 `X-Claim-Token` 都在
   * agentd 手里，且子的 spawn / 独立 ctx / 租约 / deadline 计时 / 心跳条目都在 agentd 侧（子就是普通 run，
   * 只是 `trigger_kind='subagent'`，不走 portal 队列认领）。
   * `{ child_run_id（引擎 sub-<uuid>，幂等键）, task, cwd?, deadlineMs }` ⇒ `SUBAGENT_RUN_RESPONSE`。
   * 这是**请求/响应式**：回包发生在**子终态时**（收到子的 `RUN_FINISHED` 就回，不等 portal 的 U2——
   * U2 无限重试，portal 故障会拖住父；兜底回包挂在 `cleanupRun`）。父侧的这条 IPC 请求可中止、有界超时
   * （item 4：停父不杀错）。
   */
  SUBAGENT_RUN_REQUEST: 'subagent_run_request',
  /**
   * issue #1303 T9（erix-agent 0.40.1 脱离式后台子）：worker → agentd，取消一个**本进程不持有**的子 run。
   * 前台子在父的 `owned` 表里、库直接 abort；脱离式后台子不在 owned（父可能已退出、子在 agentd 的独立
   * worker 里跑）⇒ `createDelegateTool` 的 `cancelChild` 口子转交这里。agentd 找 `state.runs` 里的子 ctx：
   * 在跑 ⇒ `abortRun` 后回 `{ok:true, aborted:true}`；不在（已终态/从没起）⇒ 回 `{ok:false, reason:"not_found"}`
   * ⇒ worker 侧 `cancelChild` 抛错 ⇒ 库归一成 `{ok:false, reason:"cancel_failed"}`（不许谎称取消成功）。
   * `{ child_run_id }` ⇒ `SUBAGENT_CANCEL_RESPONSE`（请求/响应式，走 `ipcRequest` 的 req_id 通道）。
   */
  SUBAGENT_CANCEL_REQUEST: 'subagent_cancel_request',
  /**
   * issue #1304 M3 T11a：worker → agentd，delegate **控制面**（list / status / result / tail / cancel）
   * 读侧改读 DB。上游 `createDelegateTool` 没有可注入的名册读口（`rosterDir` 读死在库里），故宿主在
   * `createStationDelegation.execute` 包装里拦截非 `run` 的 action，走这条 IPC → agentd → portal 新端点
   * `POST /api/internal/subagent-control`（答案来自 DB；删名册文件后仍正确）。`action==='run'` 不走这里。
   * 形状 `{ action, child_run_id?, limit? }` ⇒ `SUBAGENT_CONTROL_RESPONSE`（请求/响应式，走 `ipcRequest` 的 req_id 通道）。
   */
  SUBAGENT_CONTROL_REQUEST: 'subagent_control_request',
  APPROVAL_REQUEST: 'approval_request',
  RUN_FINISHED: 'run_finished',
  LOG: 'log',
  /**
   * issue #288（缺陷 A + D）：shell 子进程执行期信号。**宿主内部信号，不是 run_events/U3 事件**
   * （agentd 侧只刷 `lastIpcAt` + 记账 pgid，最多 `log('debug', …)`，绝不入事件队列）。
   * `{ run_id, phase: 'spawn'|'heartbeat'|'exit', pgid, command }`：
   *   - `spawn` / `exit`：子命令自成进程组（`detached:true` ⇒ pgid = child.pid），agentd 登记/销登记，
   *     在每一条 worker 终止路径上 SIGKILL worker 组**之后**再逐个 `-pgid` 补杀（缺陷 D）。
   *   - `heartbeat`：命令在跑但零 IPC 期间的保活心跳（缺陷 A），任意 IPC 天然刷 `lastIpcAt`。
   */
  SHELL_LIVENESS: 'shell_liveness',
  /**
   * 切片 3（MCP 平台）：worker → agentd，要本次 run 的 MCP 服务器目录（**不含 URL / 凭据**）。
   * 为什么绕这一道：worker 不持 per-container token——`buildWorkerEnv`（agentd.js）**删掉**
   * `ERIX_STATION_TOKEN`，per-container token 只属于 agentd。
   * `{ run_id }` ⇒ `MCP_CATALOG_RESPONSE`。**一次 run 只取一次**（与技能同口径）。
   */
  MCP_CATALOG_REQUEST: 'mcp_catalog_request',
  /**
   * 切片 3：worker → agentd，代跑一次平台 MCP 工具调用。
   * `{ run_id, mark, tool, args }` ⇒ agentd 代发 `POST /api/internal/mcp/call`
   * ⇒ `MCP_PLATFORM_CALL_RESPONSE`。worker 不持 token、也看不到平台凭据。
   */
  MCP_PLATFORM_CALL: 'mcp_platform_call',
  /**
   * application-shelf 切片 8（§10.1/§11）：worker → agentd，代跑一次**端口 claim runner 工具**调用
   * （`port.list` / `port.claim` / `port.revoke`，**不是 MCP**）。同 MCP 代发的理由：worker 不持
   * per-container token。`{ run_id, tool, args }` ⇒ agentd 代发 `GET/POST /api/internal/port-claims*`
   * ⇒ `PORT_TOOLS_CALL_RESPONSE`（`{req_id, ok, data}` 或 `{req_id, ok:false, error:{code,message}}`）。
   */
  PORT_TOOLS_CALL: 'port_tools_call',
  // agentd → worker
  RUN_START: 'run_start',
  STORE_RESPONSE: 'store_response',
  SUBAGENT_RUN_RESPONSE: 'subagent_run_response',
  /** issue #1303 T9：`SUBAGENT_CANCEL_REQUEST` 的回包（同 req_id）。`{ok:true, aborted:true}` 或 `{ok:false, reason}`。 */
  SUBAGENT_CANCEL_RESPONSE: 'subagent_cancel_response',
  /** issue #1304 M3 T11a：`SUBAGENT_CONTROL_REQUEST` 的回包（同 req_id）。成功 `{ok:true, result}`（result = 控制面结果对象），失败 `{ok:false, error:{code,message,retryable}}`。 */
  SUBAGENT_CONTROL_RESPONSE: 'subagent_control_response',
  /**
   * issue #1303（评审 #1322）：agentd → worker，通知某个 **detached 子已终态**（agentd 已写名册/还租约）。
   * worker 收到后从 `detachedLive` 存活集删除（isRunAlive 随之变 false），避免父进程还活着时陈旧项长期保活。
   * fire-and-forget（无 req_id、不需回包），形状 `{ child_run_id }`；父已退出/断连则收不到，best-effort。
   */
  SUBAGENT_CHILD_TERMINAL: 'subagent_child_terminal',
  /**
   * issue #1303（评审 #1322 P1-3）：agentd → worker，**启动父 worker 时**播种它名下仍在跑的 detached 子 runId 列表。
   * `detachedLive` 只在旧父 worker 内存里；父崩溃重排后新 worker 首次 reconcile 会把被保留、仍在跑的子误判
   * `interrupted` ⇒ agentd 在 RUN_START 前下发本列表，worker 收到即同步 `detachedLive.add`（确保首个 reconcile 前已在集）。
   * fire-and-forget（无 req_id），形状 `{ child_run_ids: string[] }`；旧 worker（未实现）收不到则按旧行为。
   */
  SUBAGENT_LIVE_CHILDREN: 'subagent_live_children',
  APPROVAL_DECISION: 'approval_decision',
  ABORT: 'abort',
  /**
   * #370：转向标记（agentd → worker）。**与 `ABORT` 的区别就是 issue #370 的全部要点**：
   * `ABORT` = 「现在就砍」——agentd 同时起 5s SIGKILL 宽限，正在跑的 shell 进进程组被杀；
   * `STEER_ARM` = 「**本轮跑完再停**」——只装一个标记，worker 在 erix-agent 的 `onRound`
   * （本轮已落库、下一次 provider 调用之前）里自己 abort。于是转向的投递点与 pi 的 steer 定义
   * 重合（*after the current assistant turn finishes executing its tool calls, before the next
   * LLM call*）。⇒ 收到它**不得**发 SIGKILL、不得起宽限、不得置 `ctx.dropped`。
   */
  STEER_ARM: 'steer_arm',
  /**
   * 切片 3：agentd → worker，代 portal 回本 run 的 MCP 服务器目录。
   * `{ ok, servers: [{id, mark, name, description, tools:[{name, description, inputSchema}]}], error? }`。
   * `ok:false` / 超时 ⇒ worker 降级为「本次 run 无 MCP」，**不打死 run**。
   */
  MCP_CATALOG_RESPONSE: 'mcp_catalog_response',
  /**
   * 切片 3：agentd → worker，代 portal 回一次平台调用的结果。
   * `{ ok, result }`（成功，`result` 即 MCP `tools/call` 结果）或 `{ ok:false, error:{ code, message } }`。
   * `error.message` 只含错误码/短描述，**不含 args、不含结果正文**。
   */
  MCP_PLATFORM_CALL_RESPONSE: 'mcp_platform_call_response',
  /**
   * application-shelf 切片 8：agentd → worker，代 portal 回一次端口 claim 工具调用的结果。
   * `{ ok, data }`（成功，`data` = portal internal 端点的响应体）或 `{ ok:false, error:{ code, message } }`。
   * `data`/`error.message` 不含容器 token、不含堆栈。
   */
  PORT_TOOLS_CALL_RESPONSE: 'port_tools_call_response',
};

/**
 * store_request 支持的 method（runner §9.1 映射表）。
 * 0.14.0 TranscriptStore 必需 appendRound/load。
 * ⚠ **`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 已随 issue #1347 切片 B
 * 整条删除**（erix-agent 0.42 起引擎不再调它们，上游 #1261 阶段 2-d 把它们从契约面移出）——不是「暂时
 * 摘申报」，是 IPC 白名单 / agentd 路由 / portal `/runstate*` 端点 / `chat_sessions` 两列（迁移 `0077`）
 * 一起退役。run 生命周期 U2 `setRunState`（`/state`）不是 store 快照，保留。
 * `recall` 为 **legacy 兼容项**（0.8.0 recall 退役：引擎不再调用、worker 不注册 recall 工具；
 * U7 端点保留只读兼容，见 issue #43 拍板）——不属于 TranscriptStore 契约。
 *
 * ⚠ **`saveRunSnapshot` / `loadLatestRunSnapshot` 已随 issue #640 整条删除**（erix-agent 0.33.0 起引擎
 * 不再调它们，上游 `OPTIONAL_CAPABILITIES` 也已删掉 `runSnapshot` 这个能力名）——不是「暂时摘申报」，
 * 是 IPC 白名单 / agentd 路由 / portal 端点 / 快照表一起退役。
 *
 * issue #500（erix-agent 0.32/0.33 的**账本恢复行**三件套）：`appendRecoveryRow` / `listRecoveryRows` /
 * `clearRecoveryRows` 都是引擎侧**可选**方法，本站全实现。**三个必须同进同出**：引擎按方法名单独探测，
 * 只做一半就是「写了但读不回」（引擎以为证据已落账 ⇒ 比证据缺席更容易把副作用重放一遍）或
 * 「读方法在但永远读不到」。**没有**旧 run 作用域兼容面：恢复行只有 session（transcript key）语义。
 */
export const STORE_METHODS = new Set([
  'appendRound',
  'load',
  // issue #501：runner 侧的调用者 = 引擎 **resume** 的锚点探针（`resume-manager.js:889-892`，在落盘行上找 `partOf` 首片行）；与 `load` 同源、不折叠。
  'loadRawRows',
  // run-state 四方法（markRunState/saveRunState/loadRunState/loadRunStateStatus）已随 **#1347 切片 B** 删除。
  // issue #500：账本恢复行（引擎 0.32+/0.33.0 的可选能力，#530 之后没有快照兜底）。
  'appendRecoveryRow',
  'listRecoveryRows',
  'clearRecoveryRows',
  // issue #1347 切片 A（erix-agent 0.42/0.44）：messages / events 两条**必需**通道（上游
  // `REQUIRED_TRANSCRIPT_METHODS` 的四个方法）。**四个必须同进同出**：必需面缺一格，引擎装配期就
  // TypeError；只放行写不放行读 = 「写了读不回」。闸：`runner/test/agentd-store-route.test.js` 判据②
  //（白名单每一项都要有 agentd case）与判据③（申报面 = 实现面）。
  'appendMessage',
  'loadMessages',
  'appendEvent',
  'loadEvents',
  // issue #1347 切片 C（erix-agent 0.44）：折叠事实**独立通道**两法（上游 `appendFold`/`loadFolds`，
  // `OPTIONAL_CAPABILITIES.foldsChannel` 可选能力）。本仓无 file-store 那层 ⇒ 归此白名单；
  // 与 agentd 两个 case 同步加（判据②：白名单每一项都要有 agentd case；判据③：申报面 = 实现面）。
  'appendFold',
  'loadFolds',
  // legacy（0.8.0 recall 退役，非 0.9.0 契约方法）：
  'recall',
]);

/**
 * 规范化 RoundRecord 为 portal U5 请求体。
 * erix-agent v0.3.5 的 appendRound record 使用 roundKey（round 0 种子）或 roundKey+dedupKey（常规轮），
 * portal U5 要求必填 dedupKey（≤256 字符）；这里兜底注入 dedupKey，并对齐 folded/messages/foldedPayload 字段。
 */
export function normalizeRoundRecord(runId, record) {
  const round = Number.isInteger(record?.round) ? record.round : 0;
  const dedupKey = typeof record?.dedupKey === 'string' && record.dedupKey.length > 0
    ? record.dedupKey
    : (typeof record?.roundKey === 'string' && record.roundKey.length > 0
      ? record.roundKey
      : `${String(runId)}:round:${String(round)}`);
  return {
    ...(record ?? {}),
    dedupKey,
    round,
    folded: record?.folded === true,
    messages: Array.isArray(record?.messages) ? record.messages : [],
    foldedPayload: record?.foldedPayload ?? null,
  };
}

/** 生成单调递增的 req_id（worker 侧）。 */
export function createReqIdGenerator() {
  let n = 0;
  return () => ++n;
}

/** 发送 IPC 消息（忽略通道关闭的写失败，避免 shutdown 竞态抛错）。 */
export function sendIpc(proc, msg) {
  // ⚠️ Node IPC 背压语义（真机 bug 实证）：proc.send() 返回 false 有两种含义——
  //   ① channel 已关闭（真失败）；② 消息超过内部缓冲阈值，**已入队**待 'drain'（背压，非失败！）。
  // 原实现把 false 一律当失败 → 大 checkpoint（transcript 增长跨过阈值）被误判
  // 'ipc channel closed' → 引擎 fail-closed → run 在固定 round 确定性失败。
  // 修法：connected 为真时 send 只可能「成功/入队」或「抛错」，false 一律视为已入队成功。
  if (proc && typeof proc.send === 'function' && proc.connected) {
    try {
      proc.send(msg);
      return true;
    } catch (err) {
      // 序列化失败（BigInt/循环引用）或 send 时 channel 恰好关闭——真失败，留痕。
      lastSendError = err?.message ?? String(err);
      return false;
    }
  }
  lastSendError = 'channel closed';
  return false;
}

/** 最近一次 sendIpc 失败的真实原因（ipcRequest reject 时透传，避免误诊）。 */
export let lastSendError = null;
