// portal 侧 internal API：容器（agentd）→ portal 的全出站通道（runner-integration §4）。
// 依据：docs/design/runner-integration.md §4/§6/§7/§9、docs/api/portal.md §9、docs/data/schema.sql。
// 三条不变式落地：容器不直连 DB（本模块是唯一写方）、DB 是状态真相、ingress 是唯一入口
//   （internal 经 Traefik Host+PathPrefix+ipAllowList 回环到 portal，见 routes.js）。
//
// 本模块只含「纯逻辑 + DB 操作 + 进程内 SSE/长轮询 hub」，不直接读写 HTTP 响应头；
// http.js 负责路由/鉴权头解析/响应序列化（SSE 头与事件写入的薄封装由本模块导出）。

import crypto from 'node:crypto';
import { EVENT_TIER_STREAM, eventTierOf } from 'erix-agent'; // issue #502：碎片档的**唯一**判据来自引擎分级表
import { hashToken, audit } from './auth.js';
import { purgeExpired } from './idempotency.js';
import { ownValue } from './dict.js'; // 查表只认自有属性（见 `dict.js#ownValue`）
// issue #650：宿主指标保留期清理挂**本文件已有的小时级清理槽**（与幂等键 TTL 同一槽）。
// ⚠ 这行 import 新开了一条循环引用：`internal → system-metrics → provisioner → internal`。它是安全的：
//   两侧用到的都是**函数声明**（提升）且都只在运行期调用，模块初始化期不读对方导出的 `const`；
//   由 `portal/test/idle-backoff-520.test.js`（真进 internal.js）与 `system-metrics.test.js` 两侧单测兼面。
import { purgeSystemMetrics } from './system-metrics.js';
import { allocSeq } from './seq.js';
import { snapshotQueuedInputs, drainAfterRunTerminal, NORMAL_END_REASONS } from './queued-inputs.js'; // #370
import { getFdeLlmHeartbeatModels, sessionBoundModelSelectSql, fdeActiveBindingModelNameSql, SESSION_BOUND_MODEL_COLUMN } from './llm.js'; // #1081：会话 model 的派生片段与心跳同源（#1088：claim 写 runs.model 复用同一份谓词）
import { scheduleAutoTitle } from './session-title.js';
import { fetchInputTextByMessageId, fetchRunAssistantText } from './session-text.js';
// issue #1274：`PUT /api/internal/git-light` 的 `cwd` 与**会话面同一把尺**（`validateSessionCwd`）——
// 自己重写一份 `~/projects/<name>` 正则就会有两份漂移的尺，而 #890 的教训正是「三层各存一份 cwd 形态」。
// 不成环：`sessions.js` 不 import 本模块（本模块只被 `http.js`/`cli.js`/`provisioner.js`/`artifacts.js` 引入）。
import { validateSessionCwd, postMessage } from './sessions.js';
// issue #1303 T10：后台子 run 终态通知 outbox。写侧入口（终态同事务落一条）与投递器都在
// `subagent-notify.js`（那张表在 JS 侧的唯一出入口）；本文件是它的**调用方**与依赖提供方
// （`postMessage` / `fetchRunAssistantText` / `notifyQueueUpdateForSession` 全部经 `deps` 注入，
// 那个模块自己不 import `sessions.js`/`internal.js`，否则成环）。
import {
  recordSubagentTerminalNotification, deliverPendingNotifications, listPendingParentSessions,
} from './subagent-notify.js';
import { samePayload, dedupConflictDetails, DEDUP_CONFLICT_CODE } from './transcript-payload.js';
// 应用货架片 10（§8.6 生命周期点）：只读 run 在 claim / execute（markRunState('running')）两点的复验。
// 环说明：本模块 → projects-ro → 本模块是**既有**依赖（projects-ro 的撤销 ② 本来就从这里拿 run_end 合成件）
// 加上新边的直环；两边的导入引用都只在函数体内用（无顶层求值）⇒ ESM 活绑定安全（http.js 的 import 冒烟验证）。
import { revalidateReadonlyRunTicket, projectsRoRunCwdParts, cancelActiveReadonlyRun, auditRevalidateRejection } from './projects-ro.js';
// application-shelf 切片 7 后半 M2：评审 agent 的 run 排队（入队在 application-releases.js，本文件只做
// 领取门禁与终态回写）。admin.js 只取角色名常量（无循环依赖：admin.js 不 import internal.js）。
import { settlePrecheckRunOutcome, PRECHECK_REVIEW_RUN_KEY, PRECHECK_REVIEW_RUN_KIND } from './application-releases.js';
import { REVIEWER_ROLE_NAME } from './admin.js';
// issue #1347 切片 A：events / messages 两条必需通道的共用件（守卫 + 幂等 SQL + 读回形状）。
// 与进程内适配器 `transcript-store.js` 同一份 ⇒ 不会出现「store 幂等、端点不幂等」这种单侧可观测行为
//（先例：恢复行三个端点也是复用 store 层的 SQL）。
import {
  messageRowWriteProblem, eventRowWriteProblem,
  insertMessageRow, selectMessageRows, insertEventRow, selectEventRows,
  compareAppendSeq,
} from './transcript-channels.js';
// issue #1347 切片 C（erix-agent 0.44）：折叠通道写读件（与进程内 store 同一份）。
import {
  foldRowWriteProblem, insertFoldRow, selectFoldRows,
} from './transcript-folds.js';
import { MAX_ROUND_BYTES } from './transcript-limits.js'; // issue #261123-20 M1：常量下沉叶子模块（§9.7 算术契约注释就在那边）
// issue #346 / #1347：引擎侧隐藏「起跑前就被取消」的用户输入——谓词只存在一份（在
// `transcript-store.js#readRoundRows` 里）。本端点是第二个读面，现在直接走**同一条合并读面**
// `readLedgerRows`（轮腿 + messages 腿 + 插值合并，评审 #1350 finding 1）⇒ 这里既不会漏接过滤，
// 也不会漂出第二把尺。
import { readLedgerRows } from './transcript-store.js';
// issue #500：恢复行三个端点复用 store 层的同一套 SQL + 幂等判据（**不在这里重写一份**）：
// 写路径 / 读路径 / 清盘各只有一处实现，否则会出现「store 适配器幂等、端点不幂等」这种单侧可观测的行为。
import { createRecoveryRowStore, appendUserInputTurn } from './transcript-store.js';
import { maybeWriteSubagentSnapshot } from './subagent-snapshot.js'; // issue #1304 M3 / T12：认领时刻写运行中子 run 快照宿主行
import { partialOutputs } from './run-partial-buffer.js'; // issue #502 D-4：stream 档正文的进程内缓冲
import { listHeartbeatPortClaims, sanitizeSweepEvents } from './port-claims.js'; // application-shelf 切片 8：端口 claim 集合下行 + 清扫事件上行
import { ACTIONS } from '../shared/audit-actions.js'; // 清扫执法事件落 audit_log 的动作名单一真源
import { enqueueMaterializeChange } from './outbox.js';
import { attachLoopWatch, sleepCancellable } from './loop-timing.js'; // issue #520
// issue #646：终态宏意图产生端（M1 终态通知 / M9 完成审查）用宏平台的**唯一认领口**做幂等占位。
// ⚠ 只 import 产生端的 `claimMacroRun`（W2 边界内的唯一 ledger owner），**不** import dispatcher
//   （消费端在 cli.js 组装、经 `config.onMacroIntents` 注入回来），否则 internal 侧会绕过 cli 接线、
//   还可能重复起 sweep loop。
import { claimMacroRun } from './macros.js';
// issue #1031：账号语言设定（`users.locale`）⇒ 下行到 ticket 供 worker 强制回复语言。
// `locale.js` 零依赖（不 import 任何 portal/src 模块），不成环。
import { normalizeLocale } from './locale.js';
// issue #261214-21：平台提示词（`platform_prompts` 一行 → 渲染正文）随 claim ticket 下行。
// 必须复用 portal 那**一份**渲染入口（它内部才是 `materializer.js#renderHomeAgentsMd`），
// 在 runner 侧另抄一份模板就是长出第二个会过期的真相源。
import { resolveEffectiveAgentsMd, resolveEnginePrompts, loadResolved, readTimeoutMs } from './platform-prompts.js';
// `{{language}}` 占位符（issue #1177 片 A）：claim 时把平台约定正文里的占位符按容器属主语言替换。
import { renderLanguageToken } from './language-token.js';
// issue #1237 切片 2a-2：MCP 调用历史保留期清理挂同一个小时级槽（§8）。
// ⚠ 依赖方向：`mcp-platform.js` 只 import `admin.js` / `audit-actions.js` / `mcp-platform-client.js`，
//   **不** import `internal.js` ⇒ 这条不成环。
import { purgeOldLogs } from './mcp-platform.js';

const LEASE_SECONDS = 90; // ⚠️ runner §4.2（待决策者确认）
const REAPER_INTERVAL_MS = 15000; // run 租约 reaper 扫描间隔（lease 90s 的 1/6，schema.sql §8 注释）
const IDEMPOTENCY_PURGE_INTERVAL_MS = 60 * 60 * 1000; // 幂等键过期清理间隔（TTL 24h，1h 扫一次足够）
const HOLD_MS_MAX = 30000; // claim 长轮询 hold 上限

const MAX_EVENTS_PER_BATCH = 200; // runner §7.2
const MAX_EVENTS_BYTES = 256 * 1024; // runner §7.2
/**
 * issue #502 M-6③（审计第 3 条）：**portal 自造的事件类型**，容器经 U3 上报一律 400。
 * 名单与写它们的代码一一对得上：`run_end`（终态收敛事务，五处写入点）、`attempt_killed`
 *（#288/#292 的租约被抢行）、`partial_output`（旧形态遗留的正文行，形态 M 已不再写，
 * 但旧库里还有存量行 ⇒ 名字仍不得被第二把笔占用）、`textualized_tool_call`（issue #243：终局正文
 * 是一段被文本化的工具调用，由本事务按 worker additive 上报的 `textualized_tool_call` 字段合成）。
 * 四个名字都不在引擎的 `EVENT_TIERS` 里
 *（现查：`eventTierOf('run_end') === undefined`），所以本名单是**本站自造类型的清单**，
 * 不是引擎名单的副本（那会被误读成「引擎加了就要改这里」）。
 * @type {ReadonlySet<string>}
 */
/**
 * `textualized_tool_call_marker` 的长度上界（PR #555 复审 MED-2）。
 * ⚠ **三方同源**：`runner/lib/final-text-toolcall.js` 的同名常量（worker 侧生成）+ `runner/agentd.js`
 * （透传时同样丢弃）+ 这里（契约闸）。**不许两处各写一个裸数字**——那是下一次漂移的源头；
 * 对账判据：`portal/test/textualized-toolcall.test.js`（源码级读两侧常量数值相等 + 跨面行为格拿真
 * `textualizedToolCallField` 造的载荷过这道闸）。
 * 为什么 runner 侧必须先丢：本函数这道校验在**开事务之前**，400 会把整条终态打回
 * （终态不写、不重试 ⇒ run 等租约过期 / reaper），一个纯观测性的片段不该有那种权力。
 */
const TEXTUALIZED_MARKER_MAX_CHARS = 120;
const PORTAL_RESERVED_EVENT_TYPES = new Set(['run_end', 'partial_output', 'attempt_killed', 'textualized_tool_call']);
// portal.md §9.7：单轮 transcript 记录体积上限常量在叶子模块 `./transcript-limits.js`
//（issue #261123-20 M1：唯一写入口 `transcript-store.js#appendRound` 也要用它，放这里会成环
//  internal → transcript-store → internal；原先的 env 覆盖已随 #677 删除——假旋钮从未接进
//  compose，排障要调小就改 `transcript-limits.js` 那一行）。

/** internal 通道统一错误（http.js 映射为标准错误信封，portal.md §9.13）。 */export class InternalError extends Error {
  constructor(status, code, message, { retryable = false, details, en } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.details = details;
    // issue #803 E 片：可选英文对（同 AdminError/HttpError/各类 *Error 口径）。`super(message)` 仍传中文原文，
    // http.js 的 pickMessage 按请求 locale 读 `err.en`，缺省照旧出中文——错误体形状与 `message` 一字不动。
    this.en = en;
  }
}

/** 规范化 JSON（键递归排序）——幂等 body hash 的稳定输入（portal.md §9.6/§9.7）。
 *  ⚠ 只适用于「整份载荷逐字比」的场景（终态载荷、请求体幂等位）；**transcript 轮记录的
 *  幂等/冲突判据不得用它**——它把顶层 `ts`/`round` 也算进哈希，引擎崩溃重跑必伪报冲突（#333 M2），
 *  那边用 `./transcript-payload.js` 的 payload 指纹。 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

/** 规范化 JSON 的 sha256 hex（幂等命中判定）。 */
export function canonicalHash(value) {
  return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/** 校验 client_event_id 格式：run_id:attempt:计数（attempt/计数为非负整数）。 */
export function isValidClientEventId(runId, clientEventId) {
  if (typeof clientEventId !== 'string') return false;
  const rest = clientEventId.slice(runId.length + 1);
  if (!clientEventId.startsWith(`${runId}:`)) return false;
  const [attempt, counter] = rest.split(':');
  return (
    /^\d+$/.test(attempt || '') &&
    /^\d+$/.test(counter || '') &&
    Number.isSafeInteger(Number(attempt)) &&
    Number.isSafeInteger(Number(counter))
  );
}

/** run 状态机合法转换表（portal.md §9.6）。终态不可回退；cancelling 不可回 running。
 *
 * `cancelling` 的口径（#277 收紧）：**已执行过（被 worker 领起过）、正在等 worker 报终态**。
 * 从未执行的 run（`queued`）被停止不进 `cancelling`——没有 worker 会去报它的终态，而认领 SQL
 * 排除 `cancelling`（A2）、终态又只能由 worker 经 U2 写 ⇒ 那样会永久卡死（#277 真机复现：
 * 20 分钟仍 `cancelling`，会话 `active_run_id` 恒非空、新消息恒 409）。
 *
 * `queued → finished | failed` 两条边的两类写入方：
 *  - **未开始就被取消**（`queued → finished`，`termination.reason='aborted'` +
 *    `detail='cancelled_before_start'`）：唯一写入方是 portal 的 `stopSession`（sessions.js，
 *    portal.md §4.5）——同事务再出队；不经 U2，因此不要求租约。
 *  - **worker 上报路径**（claim 后尚未写 `running` 就直接上报终态）：经 U2 `finishRun`，
 *    仍受**有效租约**门禁（lease 不匹配 → 409 `lease_lost`），旧 agentd 不能越权写终态。
 *    `failed` 边同理由（引擎在第一次 markRunState 之前就失败）。
 */
export function validateTransition(from, to) {
  return (
    (from === 'queued' && to === 'running') ||
    // 未开始就被取消（portal stopSession）/ claim 后未及写 running 就上报（U2，受租约门禁）
    (from === 'queued' && to === 'finished') ||
    (from === 'queued' && to === 'failed') ||
    (from === 'running' && to === 'running') ||
    (from === 'running' && to === 'finished') ||
    (from === 'running' && to === 'failed') ||
    (from === 'cancelling' && to === 'finished') ||
    (from === 'cancelling' && to === 'failed')
  );
}

/** claim ticket 组装（纯函数，供单测）。resume = attempt > 1（方案 B）。
 *  P3 PR③（issue #69 下行退役）：ticket **不再带 `history`**——会话上下文唯一来源 = transcript resume
 *  （写侧：用户输入已在 POST 事务内由引擎 `appendUserTurn` 落树；读侧：正文真相 = transcript）。
 *  `run.task` 保留：空本子（引擎 round 0 种子）路径与 notes/标题仍需要它。
 *  P5 去项目化：run.cwd = 会话绑定 cwd（~/projects/<name> 相对形式）为权威下行；run.project 保留
 *  项目名/根路径快照仅为**旧 agentd** 过渡兼容（部署序 portal 先上、FDE 镜像后上，新 agentd 优先读
 *  run.cwd）。 */
export function assembleTicket({
  queueId, claimToken, leaseUntil, run, project, message, attempts, gitIdentity, baseDomain,
  agentsMd, enginePrompts, roleName, roleDescription,
}) {
  const gitName = typeof gitIdentity?.display_name === 'string' && gitIdentity.display_name.length > 0
    ? gitIdentity.display_name
    : typeof gitIdentity?.login === 'string' && gitIdentity.login.length > 0
      ? gitIdentity.login
      : undefined;
  const gitEmail = typeof gitIdentity?.email === 'string' && gitIdentity.email.length > 0
    ? gitIdentity.email
    : typeof gitIdentity?.login === 'string' && gitIdentity.login.length > 0 &&
        typeof baseDomain === 'string' && baseDomain.length > 0
      ? `${gitIdentity.login}@${baseDomain}`
      : undefined;
  // issue #1031：账号语言设定。`normalizeLocale` 对非字符串/脏值返回 `null`（读侧防御：读不到/脏值按未设处理）。
  const locale = normalizeLocale(gitIdentity?.locale);
  // issue #1237 切片 2a-2（设计 §4）：**角色描述进 claim ticket**。与 `locale` / `git_identity` 同一手法：
  // 非空字符串才写键，空串 / 非字符串 ⇒ **整个键不出现**，既有 ticket 形状逐字节不变。
  const seatRoleName = typeof roleName === 'string' && roleName.trim() !== '' ? roleName : null;
  const seatRoleDescription = typeof roleDescription === 'string' && roleDescription.trim() !== ''
    ? roleDescription
    : null;
  return {
    queue_id: queueId,
    claim_token: claimToken,
    lease_expires_at: leaseUntil instanceof Date ? leaseUntil.toISOString() : leaseUntil,
    run: {
      id: run.id,
      session_id: run.session_id,
      attempt: attempts,
      cwd: run.cwd ?? null,
      project: { name: project?.name ?? '', root_path: project?.root_path ?? '' },
      task: message?.content ?? '',
      message_id: message?.id ?? null,
      // issue #1081：这里的值 = 会话属主 active FDE 绑定的 `main_model_name`（`claimRun` 的 SQL
      // 已改为读时派生），不再来自 `chat_sessions.model`（那列已退役）。null = 无 active 绑定。
      model: run.model ?? null,
      // issue #627 ③：本次 run 的轮数上限（宿主写在 `runs.run_state.host_max_rounds`）。
      // null = 没声明 ⇒ runner 继续用容器级 ERIX_MAX_ROUNDS 默认。agentd 拿到非空值时
      // 以 per-run 环境量覆盖（见 runner/agentd.js buildWorkerEnv）。
      max_rounds: run.max_rounds ?? null,
      // issue #662：本次 run 是否为只读审查 run（宿主写在 `runs.run_state.host_review_only`）。
      // 严格布尔：`true` ⇒ agentd 置 `RUN_REVIEW_ONLY='1'`；`false`/null（没声明）⇒ 不设（回落容器默认）。
      review_only: run.review_only === true ? true : null,
      // issue #1031：账号语言设定（`users.locale` 经 `normalizeLocale` 收成 'zh-CN'/'en'/null）。
      // 与 `git_identity` 同一手法：`null`（读不到/脏值）⇒ **整个键不出现**，既有 ticket 形状逐字节不变。
      ...(locale ? { locale } : {}),
      // issue #1237 切片 2a-2：容属主的角色名/描述（供 runner 做角色提示用）。
      // 空值 / 空串 ⇒ 键不出现（与 `locale` 同口径）。
      ...(seatRoleName ? { role_name: seatRoleName } : {}),
      ...(seatRoleDescription ? { role_description: seatRoleDescription } : {}),
      resume: attempts > 1,
      attachments: Array.isArray(message?.attachments) ? message.attachments : [],
      ...(gitName || gitEmail ? { git_identity: { name: gitName, email: gitEmail } } : {}),
      // issue #261214-21：**平台提示词正文**（DB 一份 → run 启动注入）。值是 portal 侧渲染好的整份正文，
      // worker 直接当系统提示词的「平台约定」段逐字用，不再去读 `~/AGENTS.md` 那份文件。
      // 与 `locale` / `git_identity` 同一手法：渲染不出来（读库失败 / 没有工位名）⇒ **整个键不出现**，
      // 既有 ticket 形状逐字节不变，旧 agentd 也照常工作。
      ...(typeof agentsMd === 'string' && agentsMd !== '' ? { agents_md: agentsMd } : {}),
      // issue #1177 片 B：**引擎提示词**（judge 5 段 + 摘要器 2 段）经 ticket 下行到 runner config。
      // 值是 portal 读侧渲染好的 `{judge?,summarizer?}`（只含非空键）。与 `agents_md` 同一手法：
      // 空对象 / 没有 ⇒ **整个键不出现**，既有 ticket 形状逐字节不变，旧 agentd 照常工作。
      ...(enginePrompts && typeof enginePrompts === 'object' && Object.keys(enginePrompts).length > 0
        ? { engine_prompts: enginePrompts }
        : {}),
    },
  };
}

/**
 * ticket 的「宿主级提示词」渲染（issue #1300 从 `tryClaim` 抽出，claim 与子 ticket **共用同一份**）。
 *
 * 为什么抽出来：M1 之后子 run 由 agentd 另起的普通 worker 执行，它吃的也是 ticket。缺 `agents_md`
 * 就没有平台约定段、缺 `engine_prompts` 就回落引擎内置（折叠摘要器/判官提示词与平台不一致）、
 * 缺 `role_name`/`role_description` 就没有角色提示——四样都在 `assembleTicket` 的形参里，
 * 只有渲染入口是共用的才谈得上「与 claim 同源」。`resolveEffectiveAgentsMd` / `resolveEnginePrompts` /
 * `loadResolved` 是 portal 唯一那份渲染入口（与盘上那份文件同一个函数、同一份 DB 输入）。
 *
 * 纪律（与抽出前逐字一致）：**绝不因为渲染不出来而阻断**——抛出去 ⇒ ticket 发不出去 ⇒
 * 主 run 卡在队列里 / 子会话白生一个 run。`loadResolved`→`readRow` 本不抛（读失败 / 超时 / 无行都
 * 折成 fallback resolved），两处 resolver 拿到 fallback 后天然回落内置 / `{}`；外层 try/catch 是纵深。
 * issue #1182 优化 5：`platform_prompts` 一行**只读一次**，agents_md 与 engine_prompts 共用 `sharedResolved`
 * ⇒ 读失败时全站只留一条可定位 warn（`claim-engine-prompts.test.js` 钉着这条判据）。
 *
 * @param {string} [what] 可观测性用词（默认 `claim` ⇒ warn 文案与抽出前逐字相同）
 * @returns {Promise<{agentsMd: string|null, enginePrompts: object|null}>}
 */
async function resolveTicketPromptOverrides({ pool, container, user, log, what = 'claim' }) {
  let sharedResolved = null;
  // 读超时旋钮每次只读**一次**：非法形状时 `readTimeoutMs` 要留一条 warn，而下面三处读取
  // （`loadResolved` / `resolveEffectiveAgentsMd` 里的语言与 git host）各自默认值都调它一次
  // ⇒ 不传就是一条非法 env 刷好几条一样的 warn（#1254 评审必修 2）。
  const promptsReadTimeoutMs = readTimeoutMs({ log });
  try {
    sharedResolved = (await loadResolved({ pool, log, timeoutMs: promptsReadTimeoutMs })).resolved;
  } catch (err) {
    // loadResolved 本不抛，这是纵深：真抛了也不能把 ticket 发不出去。
    log?.warn?.(`[internal] platform prompts read failed, ${what} ticket ships without overrides: ${String(err?.message ?? err)}`);
  }

  let agentsMd = null;
  try {
    // 注意：`container.fde_name` 在某些注入下是会抛的 getter ⇒ 访问必须留在 try 内（旧行为：抛了
    //   被下面 catch 接住、留一条可定位 warn，ticket 照发）。
    const seatName = typeof container?.fde_name === 'string' ? container.fde_name : '';
    if (seatName === '') {
      // 没有工位名就渲染不出标识行（会落示例名 `example`），宁可不注入也不给一份署名错的正文。
      log?.warn?.(`[internal] no fde_name on container, ${what} ticket ships without agents_md`);
    } else {
      // 语言取属主 `users.locale`（`authenticateContainer` 已顺带 JOIN 取出 ⇒ 零额外查询），
      // 归一后传进去；脏值 ⇒ `undefined` ⇒ 由 `resolveEffectiveAgentsMd` 自己按工位属主查。
      const eff = await resolveEffectiveAgentsMd({
        pool, fdeName: seatName, locale: normalizeLocale(user?.locale) ?? undefined, log, resolved: sharedResolved,
        timeoutMs: promptsReadTimeoutMs,
      });
      // 注入的是**正文**（`body`），不是整份「文件」（`text` 含标识行，那是文件时代的口径）。
      if (typeof eff?.body === 'string' && eff.body.trim() !== '') {
        // issue #1177 片 A：正文里的 `{{language}}` 占位符按属主语言替换（与上面同一个
        // `normalizeLocale` 口径；脏值/没设 ⇒ null ⇒ 占位符落「跟随用户消息的语言」）。
        // **不含占位符 ⇒ 逐字节不变** ⇒ 没写过这个占位符的现有正文零影响。
        agentsMd = renderLanguageToken(eff.body, normalizeLocale(user?.locale));
      }
    }
  } catch (err) {
    log?.warn?.(`[internal] platform prompt render failed, ${what} ticket ships without agents_md: ${String(err?.message ?? err)}`);
  }

  // issue #1177 片 B：引擎提示词（judge 5 段 + 摘要器 2 段）与 `agents_md` 同一个时点、同一个纪律。
  // `resolveEnginePrompts` 自己永不抛（读失败 ⇒ `{}`）；这层 try/catch 是纵深。
  // 空对象 ⇒ `assembleTicket` 不写 `engine_prompts` 键（形状逐字节不变）。
  let enginePrompts = null;
  try {
    const ep = await resolveEnginePrompts({ pool, locale: normalizeLocale(user?.locale), log, resolved: sharedResolved });
    if (ep && Object.keys(ep).length > 0) enginePrompts = ep;
  } catch (err) {
    log?.warn?.(`[internal] engine prompt render failed, ${what} ticket ships without engine_prompts: ${String(err?.message ?? err)}`);
  }

  return { agentsMd, enginePrompts };
}


/** 事件载荷合法性：payload 必须为 JSON 对象（portal.md §9.4）。 */
export function validateEventPayload(payload) {
  return payload !== null && typeof payload === 'object' && !Array.isArray(payload);
}

// ---------------------------------------------------------------------------
// 认证：per-container token（Authorization: Bearer <token>）
// ---------------------------------------------------------------------------

/**
 * 由 token 解出容器与属主。失配 → 401 token_invalid；吊销/已移除/用户禁用 → 401 token_revoked。
 * DB 只存 `api_tokens.token_hash`（kind='container'，D1'），不存原文。
 */
export async function authenticateContainer(pool, token, { now = new Date() } = {}) {
  if (typeof token !== 'string' || token.length === 0) {
    throw new InternalError(401, 'token_invalid', 'missing or invalid bearer token');
  }
  const tokenHash = hashToken(token);
  // #1339 切片 0a → #1345 切片 0c（contract）：容器令牌唯一真值是统一后的 `api_tokens`（kind='container'），
  // JOIN containers/users/roles，取与旧查询同形的列。WHERE 不筛 t.revoked_at（吊销行也返回，
  // 由下面统一的 `revoked_at != null` 转 token_revoked）；COALESCE(t.revoked_at, c.revoked_at) 把
  // 「令牌已吊销」与「容器已吊销」归一到同一列，保持既有校验顺序不变。#1345 起旧列
  // `containers.runner_token_hash` 已由迁移 0079 删除 ⇒ 不再回落双认，查不到行即无效。
  const unified = await pool.query(
    `SELECT c.id AS container_id, c.user_id, COALESCE(t.revoked_at, c.revoked_at) AS revoked_at,
            c.status AS container_status, c.fde_name, c.container_name,
            u.login, u.display_name, u.email, u.status AS user_status, u.locale,
            u.account_type,
            r.name AS role_name, r.description AS role_description
       FROM api_tokens t
       JOIN containers c ON c.id = t.container_id
       JOIN users u ON u.id = c.user_id
       LEFT JOIN roles r ON r.id = u.role_id
      WHERE t.token_hash = $1 AND t.kind = 'container'`,
    [tokenHash],
  );
  let row = unified.rows?.[0];
  if (!row) {
    // #1340：hash 命中 api_tokens 里的 kind='agent_api' 行 ⇒ 这是一枚 agent 令牌（属主是用户，
    // 归 resolveSession 的 kind 白名单管），不是容器令牌。容器通道按「有效令牌打错面」语义拒它 ⇒
    // 403 forbidden（与「agent_api 打非 /api/agent 路由 ⇒ 403」同口径），既不退化成 401「无效」、
    // 也不当容器认证。探测只在统一查询 miss 后跑，不影响既有 401 token_invalid/token_revoked 语义。
    // 已吊销/属主已停用的 agent_api 令牌不是「有效令牌打错面」⇒ 探测不命中，落到下面统一 401 token_invalid。
    const agentProbe = await pool.query(
      `SELECT 1 AS hit FROM api_tokens t
         JOIN users u ON u.id = t.user_id
        WHERE t.token_hash = $1 AND t.kind = 'agent_api'
          AND t.revoked_at IS NULL AND u.status = 'active'`,
      [tokenHash],
    );
    if (agentProbe.rows?.length) {
      throw new InternalError(403, 'forbidden', 'this token is not a container token', { en: 'this token is not a container token' });
    }
    // #1345 切片 0c（contract）：旧列 `containers.runner_token_hash` 已由迁移 0079 删除，
    // 回落双认结束 ⇒ 统一查询 miss 且非有效 agent_api 令牌即视为无效令牌。
    row = undefined;
  }
  if (!row) throw new InternalError(401, 'token_invalid', 'invalid token');
  if (row.revoked_at != null || row.container_status === 'removed' || row.user_status !== 'active') {
    throw new InternalError(401, 'token_revoked', 'token revoked');
  }
  return {
    container: {
      id: row.container_id,
      user_id: row.user_id,
      fde_name: row.fde_name,
      container_name: row.container_name,
    },
    // #845：内部通道（runner → /api/internal/*）没有浏览器、没有 cookie 罐子，两个语言头通常都不发；
    // `resolveRequestLocale` 只认 `Cookie: locale=` / `Accept-Language`，**单靠请求头会落回默认语言（zh-CN）**——
    // 那只说了「请求头这一路」的后果，不是恒中文。属主的真实语言由下面这条既有的 JOIN 顺带取出（**零额外查询**），
    // 供 `http.js#handleInternal` 挂成 `req.localeHint`（#853：内部通道的语言取自容器属主的 `users.locale`）。
    user: {
      id: row.user_id, login: row.login, display_name: row.display_name, email: row.email,
      locale: row.locale ?? null,
      // issue #1237 切片 2a-2（设计 §4）：角色名/描述顺带 JOIN 取出（零额外查询），供 claim ticket 下行。
      role_name: row.role_name ?? null,
      role_description: row.role_description ?? null,
      // M2（application-shelf §3.5）：claim 侧的**评审作业门禁**需要「service 账号 + reviewer 角色」两件事；
      // 旧行无此列（或旧调用方直接手拼 user）⇒ 当 `human` 处理（fail-closed：拿不到评审作业）。
      account_type: row.account_type ?? 'human',
    },
  };
}

// ---------------------------------------------------------------------------
// 归属 / 租约校验辅助
// ---------------------------------------------------------------------------

/** 读 run + 归属校验（403 run_ownership_mismatch / 404 run_not_found）。 */
async function fetchRun(pool, runId, userId, { forUpdate = false } = {}) {
  const lock = forUpdate ? ' FOR UPDATE' : '';
  const res = await pool.query(
    `SELECT r.id, r.session_id, r.status, r.cancel_requested_at, r.rounds, r.usage, r.error, r.termination,
            s.user_id, s.project_id, s.cwd, s.subject_type, s.subject_id, s.mode,
            -- BLOCKER-1 接线（PR #1403）：同行带出「是不是评审作业」（口径与 tryClaim 的 is_review_job
            -- 逐字一致），execute 点的只读复验要用它豁免——评审会话 mode='review'，不豁免就会在
            -- markRunning 处被 revalidateReadonlyRunTicket 判 mode_not_allowed 当场终态化。
            (COALESCE(r.run_state ->> '${PRECHECK_REVIEW_RUN_KEY}', '') = '${PRECHECK_REVIEW_RUN_KIND}') AS is_review_job
       FROM runs r
       JOIN chat_sessions s ON s.id = r.session_id
      WHERE r.id = $1${lock}`,
    [runId],
  );
  const row = res.rows?.[0];
  if (!row) throw new InternalError(404, 'run_not_found', 'run not found');
  if (row.user_id !== userId) {
    throw new InternalError(403, 'run_ownership_mismatch', 'run does not belong to this container');
  }
  return row;
}

/** 校验 X-Claim-Token 与当前有效租约一致（防 re-claim 后旧 agentd 双写，runner §6.4）。
 *  F1：同时要求 lease_until > now()（DB 时钟），过期租约一律 409 lease_lost，不得继续写。 */
async function assertClaimToken(pool, runId, claimToken) {
  const res = await pool.query(
    `SELECT claim_token, status FROM run_queue WHERE run_id = $1 AND lease_until > now()`,
    [runId],
  );
  const row = res.rows?.[0];
  if (!row || row.claim_token !== claimToken) {
    throw new InternalError(409, 'lease_lost', 'claim token mismatch or lease expired (run reclaimed)');
  }
  return row;
}

function isTerminal(status) {
  return status === 'finished' || status === 'failed';
}

// ---------------------------------------------------------------------------
// U1 claim（长轮询领任务）
// ---------------------------------------------------------------------------

/** 单次原子认领（FOR UPDATE SKIP LOCKED，schema.sql §8 认领 SQL）。返回 ticket 或 null。 */
/**
 * M2：本容器是不是**评审工位**（application-shelf §3.5）：`users.account_type='service'`
 * 且角色名 = `reviewer`。事实全部来自 `authenticateContainer` 那条既有 JOIN（零额外查询）；
 * 旧调用方手拼的 `user` 没有这两列 ⇒ 当普通人类容器处理（fail-closed：拿不到评审作业）。
 */
export function isReviewerWorkstation(user) {
  return user?.account_type === 'service' && user?.role_name === REVIEWER_ROLE_NAME;
}

async function tryClaim(pool, { container, user, capacity, now = new Date(), baseDomain, log, userSpaceRoot, reviewerCaller = false } = {}) {
  const claimToken = crypto.randomBytes(24).toString('base64url');
  // M2 领取门禁（**双向**）：评审作业（`runs.run_state.review_kind = 'release_precheck'`）只允许
  // reviewer 服务账号领，reviewer 也只准领评审作业。排序上「同类优先」⇒ 同类有货时永不让异类占位；
  // 只有「同类没货、只能领到异类」时才会真领到异类——下面随即把它**退回并拒答**（越权 ⇒ 拒，
  // 既有 InternalError 形状），而不是默默 204，也不会把同类队列卡死（head-of-line）。
  const claimed = await pool.query(
    `UPDATE run_queue q
        SET status = 'claimed',
            claimed_at = now(),
            lease_until = now() + interval '${LEASE_SECONDS} seconds',
            owner_container_id = $1,
            claim_token = $2,
            attempts = attempts + 1
      WHERE q.id = (
        SELECT q2.id
          FROM run_queue q2
          JOIN runs r          ON r.id = q2.run_id
          JOIN chat_sessions s ON s.id = r.session_id
         WHERE s.user_id = $3
           AND r.status IN ('queued', 'running')          -- A2：cancelling/终态不可领
           AND q2.attempts < q2.max_attempts              -- 未达崩溃循环上限
           AND (q2.status = 'pending'
                OR (q2.status = 'claimed' AND q2.lease_until < now()))  -- 租约过期可重领
         ORDER BY (COALESCE(r.run_state ->> '${PRECHECK_REVIEW_RUN_KEY}', '') = '${PRECHECK_REVIEW_RUN_KIND}') = $4::boolean DESC,
                  q2.created_at
         FOR UPDATE SKIP LOCKED
         LIMIT 1
      )
      RETURNING q.id AS queue_id, q.run_id, q.claim_token, q.lease_until, q.attempts`,
    [container.id, claimToken, user.id, reviewerCaller],
  );
  const row = claimed.rows?.[0];
  if (!row) return null;

  // issue #1088：claim 时刻把「当时的绑定主模型名」快照进 `runs.model`，并与 ticket 字段读取合并为
  //   **一条** `UPDATE runs … FROM chat_sessions … RETURNING`（原子：写快照 + 取 ticket 字段同一语句、同一行锁）。
  //   写入值与 ticket 的派生列都取自 #1081 那份同源片段（`fdeActiveBindingModelNameSql`，谓词逐字同
  //   `getFdeLlmHeartbeatModels`）⇒ 存进 runs.model 的 = ticket 回报给 runner 的 bound_model_name，二者不会漂。
  //   诚实度：这是 **claim 时刻的绑定名**，不是 runner 回报的真值（runner 不回报，见 llm.js 注释/迁移 0057 头），
  //   与真值的差异**不是硬上限**：连续成功心跳时约一个心跳周期（默认 15s），但心跳失败时 agentd 不会刷新
  //   `state.llmModels`（只记日志），差异会更久；启动阶段心跳超时还会 fail-open 用占位 config 的模型名。
  //   所以本列是「claim 时刻 portal 侧能拿到的绑定名」，不是「runner 那一刻确实用了什么」的保证。无绑定/脏绑定（副槽不成对）⇒ 派生落空写 NULL（不是空串）。
  //   attempt > 1 重新 claim ⇒ 覆盖为**最近一次执行**时的绑定名（本列语义 = 这次 run 最近一次 claim 用的模型）。
  //   只写 `model` 一列：runs 无 `updated_at` 列，本 UPDATE 不触碰 status/started_at/其他任何列。
  const run = await pool.query(
    `UPDATE runs r
        SET model = ${fdeActiveBindingModelNameSql('s.user_id')}
       FROM chat_sessions s
      WHERE r.id = $1 AND s.id = r.session_id
      RETURNING r.id, r.session_id, ${sessionBoundModelSelectSql('s.user_id')}, s.cwd,
                s.subject_type, s.subject_id, s.mode,
                r.trigger_kind,
                (COALESCE(r.run_state ->> '${PRECHECK_REVIEW_RUN_KEY}', '') = '${PRECHECK_REVIEW_RUN_KIND}') AS is_review_job,
                (r.run_state ->> 'host_max_rounds')::int AS max_rounds,
                (r.run_state ->> 'host_review_only')::boolean AS review_only`,
    [row.run_id],
  );
  const runRow = run.rows?.[0];
  if (!runRow) {
    // issue #1088 评审第 2 轮：只补可观测性，**不改控制流**（仍 return null）。上面那条 UPDATE 已经把
    //   queue 行 claim 了（attempts+1、租约已置），而 run 行取不到 ⇒ 本次 claim 白耗：ticket 没发出去、
    //   attempts 却涨了。最常见成因是本语句 `FROM chat_sessions s … WHERE s.id = r.session_id` 是内连接，
    //   而**会话已被删**（run 行成了孤儿）；不留痕就只能从「reaper 看到租约到期」反推。
    log?.warn?.(`[internal] claimed queue row but run row not found (session likely deleted, claim wasted): run_id=${row.run_id} queue_id=${row.queue_id} attempts=${row.attempts}`);
    return null;
  }

  // M2 越权拒答：同类队列已空 ⇒ 本程只能领到「异类」作业（人类容器撞上评审作业 / reviewer 撞上
  // 普通作业）。把认领**原样退回**（pending + `attempts-1`，不烧重试预算，口径同 #180 的「未送达」）
  // 再抛 403 —— 照 `run_ownership_mismatch` 那条既有拒答形状。
  if (Boolean(runRow.is_review_job) !== Boolean(reviewerCaller)) {
    await pool.query(
      `UPDATE run_queue
          SET status = 'pending', claimed_at = NULL, lease_until = NULL, owner_container_id = NULL,
              claim_token = NULL, attempts = GREATEST(attempts - 1, 0)
        WHERE run_id = $1 AND claim_token = $2 AND status = 'claimed'`,
      [row.run_id, claimToken],
    ).catch(() => {});
    const want = reviewerCaller ? 'non-review' : 'review';
    log?.warn?.(`[internal] claim refused by review gate: run_id=${row.run_id} container=${container.id} caller_reviewer=${reviewerCaller} job_is_review=${Boolean(runRow.is_review_job)}`);
    throw new InternalError(403, 'review_claim_forbidden',
      reviewerCaller ? 'reviewer 工位只能领评审作业，不能领普通作业' : '评审作业只允许 reviewer 服务账号（account_type=service）的容器领取',
      { en: `a ${reviewerCaller ? 'reviewer workstation' : 'human container'} may not claim the ${want} job`, details: { run_id: row.run_id, job_is_review: Boolean(runRow.is_review_job), caller_reviewer: Boolean(reviewerCaller) } });
  }

  // 应用货架片 10（§8.6 claim 点）：只读 run 在「入队之后、票送达之前」被撤销（换上级/停用/归档/删拷贝）
  // ⇒ 这张票不许送达 worker。判据复用 `revalidateReadonlyRunTicket`（与 create/enqueue/execute 同一套，
  // 不新造第二套）；被拒 ⇒ 就地终态化该 run（与撤销 ② 同一条终态 SQL；首次领取 ⇒ 票从未送达、输入打
  // 未执行标记；attempts≥2 不打，见 N3 注记）+ 记审计，本程领空而归（return null；长轮询下一程再捞）。
  // attempts 已 +1：撤销是低频管理动作，不值得为它回退租约账（max_attempts 默认远大于 1）。
  // BLOCKER-1 接线（PR #1403）：评审作业的 cwd 与主管只读 run **同形**（projects_ro 两段），而本段只读
  // 复验的整条判据链是「主管 ↔ 下级 ↔ 拷贝在盘」：`revalidateReadonlyRunTicket` 开头就卡在
  // `mode !== 'readonly'`（评审会话是 `mode='review'`）⇒ 不豁免就会把评审作业在领取点当场
  // 终态化掉（票从未送达 worker）。评审作业的信任不靠主管授权链，靠上面的 reviewer 双向门禁
  // （`is_review_job` ⇔ `reviewerCaller`）⇒ 本段对评审作业不适用，**不新造第二套判据**。
  const roParts = projectsRoRunCwdParts(runRow.cwd);
  if (roParts && !runRow.is_review_job) {
    try {
      await revalidateReadonlyRunTicket({
        pool,
        userSpaceRoot,
        requireCopy: Boolean(userSpaceRoot), // 拿不到宿主根（旧调用方/测试缝）时拷盘判降级，由 execute 点全量复验兜住
        supervisorUserId: user.id,
        supervisorFdeName: user.fde_name ?? container?.fde_name ?? null,
        subjectType: runRow.subject_type, subjectId: runRow.subject_id ?? roParts.applicationId,
        mode: runRow.mode ?? 'readonly', cwd: runRow.cwd,
      });
    } catch (err) {
      if (!err?.code || err.name !== 'ProjectsRoError') throw err;
      try {
        // N3（PR #1396 评审）：「从未被领走」的未执行标记只在首次领取（attempts=1，本次票是输入的
        // 首次送达）才打；attempt≥2 的输入在上一程已送达过 worker，再打 cancelled_at 是误标。
        await cancelActiveReadonlyRun({ pool, run: { id: runRow.id, session_id: runRow.session_id, attempts: row.attempts }, markInputCancelled: Number(row.attempts ?? 1) <= 1, log });
      } catch (cancelErr) {
        log?.warn?.(`[internal] readonly revoke cancel failed at claim (run ${runRow.id}): ${String(cancelErr?.message ?? cancelErr)}`);
      }
      await auditRevalidateRejection({ pool, actorId: user.id, point: 'claim', applicationId: roParts.applicationId, reportUserId: roParts.reportUserId, code: err.code, stoppedRuns: [runRow.id], log });
      return null;
    }
  }

  // P5：cwd 为权威绑定；run.project 快照（目录名/根路径）供旧 agentd 过渡兼容。
  const projectName = typeof runRow.cwd === 'string'
    ? runRow.cwd.replace(/^~\/projects\//, '')
    : '';
  const project = {
    name: projectName,
    root_path: typeof runRow.cwd === 'string' ? runRow.cwd : '',
  };
  // P3 PR②b B1 ④（**运行关键路径**）：ticket 的 task 文本改从 transcript 输入行取
  // （dedupKey = `<sessionId>:input:<messageId>` 单行精确命中）。回退顺序（写死在此）：
  //   ① 输入行存在且投影有 user 正文 → 用它（新会话恒命中）；
  //   ② 取不到 → legacy 回退 `messages.content`（仅迁移 0015 之前入档的行；legacy-only，不用于新会话）；
  //   ③ 两者都空 → 空串（`assembleTicket` 既有 `?? ''` 语义，不阻断 claim）。
  // `attachments` 仍从 `messages` 取（附件是本平台自有元数据，不在 transcript 里）。
  const message = await pool.query(
    `SELECT id, content, attachments FROM messages
      WHERE run_id = $1 AND role = 'user' ORDER BY seq DESC LIMIT 1`,
    [row.run_id],
  );
  const currentMessage = message.rows?.[0] ?? null;
  let taskText = null;
  try {
    taskText = await fetchInputTextByMessageId(pool, {
      sessionId: runRow.session_id, messageId: currentMessage?.id,
    });
  } catch (err) {
    // 输入行查询异常同样走 ② legacy 回退（关键路径不因投影读失败而中断 claim）。
    log?.warn?.(`[internal] task transcript projection read failed, claim falls back to message anchor: ${String(err?.message ?? err)}`);
  }
  if (typeof taskText !== 'string' || taskText === '') {
    taskText = typeof currentMessage?.content === 'string' ? currentMessage.content : ''; // ② legacy-only
  }

  // P3 PR③（issue #69 下行退役）：此处原本查「session 最近 user/assistant 文本」拼成 ticket.history。
  // 已删：resume 路径下引擎本来忽略 initialMessages，而正常新会话必然走 resume（输入行已在 POST
  // 事务内落树），注入成为死重；thinking 模型还会因 `reasoning_content must be passed back` 被上游拒
  // （deploy/migrations/0007 头部实证）。会话上下文唯一来源 = transcript resume。

  // 平台提示词正文 + 引擎提示词（issue #261214-21 · #1177 片 B · #1182 优化 5）与角色名/描述
  // （issue #1237 切片 2a-2）。issue #1300 起这段搬进 `resolveTicketPromptOverrides`：claim 与子 ticket
  // 共用**同一份**渲染入口与纪律（读/渲染失败只 warn、绝不阻断；键缺省），不再有两份会漂的调用序列。
  const { agentsMd, enginePrompts } = await resolveTicketPromptOverrides({ pool, container, user, log });

  // issue #1304 M3 / T12：在 run 启动（认领）时刻写一条「本会话在跑的子 run」快照宿主账本行。
  //   best-effort：整个写段在 `maybeWriteSubagentSnapshot` 内 try/catch，失败只 warn，**绝不阻断 claim**；
  //   ticket 形状不变（快照不进 ticket，只进账本，靠 resume 读回）。`now` 传进来做时长基准（测试确定性）。
  await maybeWriteSubagentSnapshot(pool, {
    sessionId: runRow.session_id,
    runId: row.run_id,
    attempts: Number(row.attempts),
    triggerKind: runRow.trigger_kind,
    now,
    log,
  });

  return assembleTicket({
    queueId: row.queue_id,
    claimToken: row.claim_token,
    leaseUntil: row.lease_until,
    agentsMd,
    enginePrompts,
    // issue #1237 切片 2a-2：角色名/描述来自 `authenticateContainer` 的 JOIN（`identity.user`）。
    roleName: user?.role_name ?? null,
    roleDescription: user?.role_description ?? null,
    run: { id: runRow.id, session_id: runRow.session_id, model: runRow[SESSION_BOUND_MODEL_COLUMN] ?? null, cwd: runRow.cwd ?? null,
      max_rounds: runRow.max_rounds ?? null, review_only: runRow.review_only === true ? true : null },
    project,
    message: { ...currentMessage, content: taskText },
    attempts: Number(row.attempts),
    gitIdentity: user,
    baseDomain,
  });
}

// ---- 进程内长轮询唤醒 + SSE 下行 hub（单节点，规格 §10.2 同构） ----

const claimWaiters = new Map(); // userId -> Set<wake fn>
const sseClients = new Map(); // containerId -> { userId, res }

// issue #180：`signal` 用于「客户端在响应写出前断开」时提前结束等待——否则旧 agentd 的悬挂请求会
// 在 reaper 重排队唤醒的瞬间为死连接领走 ticket（attempts+1、占租约），直到 90s 自然到期才恢复。
// signal 已在等待前 abort 也立即 resolve（不注册 waiter）。注册/清理语义不变，无泄漏。
function waitForWakeup(userId, deadlineMs, signal) {
  return new Promise((resolve) => {
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0 || signal?.aborted) return resolve();
    let settled = false;
    const timer = setTimeout(() => finish(), remaining);
    const wake = () => finish();
    const onAbort = () => finish();
    function finish() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      const set = claimWaiters.get(userId);
      if (set) {
        set.delete(wake);
        if (set.size === 0) claimWaiters.delete(userId);
      }
      resolve();
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    let set = claimWaiters.get(userId);
    if (!set) {
      set = new Set();
      claimWaiters.set(userId, set);
    }
    set.add(wake);
  });
}

/** 入队后唤醒该用户的挂起 claim + 广播 run_assigned hint（runner §4.2/§4.3）。 */
export function notifyRunEnqueued(userId, hint = {}) {
  const set = claimWaiters.get(userId);
  if (set) for (const wake of [...set]) wake();
  for (const client of sseClients.values()) {
    if (client.userId === userId) writeSseEvent(client.res, 'run_assigned', hint);
  }
}

export function broadcastStopRequest(userId, data) {
  for (const client of sseClients.values()) {
    if (client.userId === userId) writeSseEvent(client.res, 'stop_request', data);
  }
}

/**
 * #370：转向下行快通道 `steer_request`（portal.md §9.12）。
 * 与 `stop_request` 的**语义差别是本题的核心**：stop = 「现在就砍」（worker 走 abort 路径、
 * 正在跑的工具进进程组 SIGKILL）；steer = 「**本轮跑完再停**」——agentd 只给 worker 装一个标记，
 * worker 在 erix-agent 的 `onRound`（本轮已落库、下一次 provider 调用之前）里自己 abort。
 * 于是投递点与 pi 的 steer 定义重合（*after the current assistant turn finishes executing its
 * tool calls, before the next LLM call*）。⇒ agentd 收到它**绝不得**直接 abort。
 */
export function broadcastSteerRequest(userId, data) {
  for (const client of sseClients.values()) {
    if (client.userId === userId) writeSseEvent(client.res, 'steer_request', data);
  }
}

/** 队列快照 + 推送一步到位（终态出队与各终态产出点用；`blocked` 见 portal.md §5.3）。 */
export async function notifyQueueUpdateForSession(pool, sessionId, blocked = null, deliveredRunId = null, delivered = null) {
  const rows = await snapshotQueuedInputs(pool, sessionId);
  notifyQueueUpdate(sessionId, rows, blocked, deliveredRunId, delivered);
}

/**
 * #370：**终态出队的统一调用点**。run 进终态后试着投一条队列输入。
 * best-effort 是硬要求：投递失败（LLM 没绑、容器没了、会话被归档）绝不得把 U2/U12/reaper 的
 * 终态响应弄成 5xx —— 那会让 worker 以为「终态没记上」而重试上报，把一次投递失败放大成 run 卡死。
 */
export async function drainQueueAfterRun(pool, runId, log = console) {
  try {
    return await drainAfterRunTerminal(pool, {
      runId,
      log,
      deps: {
        notifyRunEnqueued: ({ runId: newRunId, userId }) => notifyRunEnqueued(userId, { run_id: newRunId }),
        notifyQueueUpdate: (sessionId, blocked = null, deliveredRunId = null, delivered = null) =>
          notifyQueueUpdateForSession(pool, sessionId, blocked, deliveredRunId, delivered),
      },
    });
  } catch (err) {
    log.warn?.(`queued_inputs: 终态出队失败 run=${runId}：${err?.message ?? err}`);
    return null;
  }
}

/**
 * #1303 T10：**某个会话刚空下来 ⇒ 把它的后台子通知投出去**（合成一个 synthetic run）。
 *
 * 为什么包一层而不直接调 `deliverPendingNotifications`：投递要三件本模块才有的能力
 * （`postMessage` 发消息、`fetchRunAssistantText` 读子的正文、`notifyQueueUpdateForSession` 推帧），
 * 全部在这里注入；且**非阻塞 best-effort** 与 `drainQueueAfterRun` 同口径——投递失败绝不能把
 * U2/reaper 的终态响应弄成 5xx（那会让 worker 以为终态没记上而重试上报，把一次投递失败放大成 run 卡死）。
 */
export async function deliverSubagentNotificationsForSession(pool, sessionId, log = console) {
  if (!sessionId) return null;
  try {
    return await deliverPendingNotifications(pool, {
      sessionId,
      log,
      deps: {
        postMessage,
        fetchRunAssistantText,
        notifyRunEnqueued: ({ runId: newRunId, userId }) => notifyRunEnqueued(userId, { run_id: newRunId }),
        notifyQueueUpdate: (sid, blocked = null, deliveredRunId = null, delivered = null) =>
          notifyQueueUpdateForSession(pool, sid, blocked, deliveredRunId, delivered),
      },
    });
  } catch (err) {
    log.warn?.(`subagent-notify: 投递失败 session=${sessionId}：${err?.message ?? err}`);
    return null;
  }
}

/**
 * #1303 T10：**run 终态后试投两侧**（紧接在 `drainQueueAfterRun` 之后调，顺序就是优先级）：
 *   ① 本会话：它的 run 刚走 ⇒ 会话可能因此空闲，库里积压的给它的通知现在能投了；
 *   ② 父会话：本 run 是后台子 ⇒ 它的终态要告诉派它的人（父此刻正空闲就立刻起 synthetic run）。
 *
 * ⚠ 为什么在 `drainQueueAfterRun` **之后**：用户的输入优先级高于通知（闸门里也会再兑现一次，
 * 但真正的优先级要靠调用顺序保证——先给用户让路，再让通知用那个窗口）。
 * 这里不报错：投递是尽力而为，错误已在 `deliverSubagentNotificationsForSession` 里降级成 `blocked`。
 */
export async function deliverSubagentNotificationsAfterRun(pool, runId, log = console) {
  try {
    const res = await pool.query(
      `SELECT r.session_id, r.trigger_kind, s.parent_session_id
         FROM runs r JOIN chat_sessions s ON s.id = r.session_id
        WHERE r.id = $1`,
      [runId],
    );
    const row = res.rows?.[0];
    if (!row) return null;
    const here = await deliverSubagentNotificationsForSession(pool, row.session_id, log);
    if (row.trigger_kind === 'subagent' && row.parent_session_id) {
      return await deliverSubagentNotificationsForSession(pool, row.parent_session_id, log) ?? here;
    }
    return here;
  } catch (err) {
    log.warn?.(`subagent-notify: 终态后投递扫描失败 run=${runId}：${err?.message ?? err}`);
    return null;
  }
}

/**
 * #1303 T10（评审收口第 8 条）：通知被用户输入挡住时，替那个用户输入**再去试一次**。
 *
 * 为什么拿「本会话最近一个终态 run」去跑 `drainQueueAfterRun`：用户输入的投递资格本来就是从
 * 那次 run 的 `termination` 算出来的（`drainAfterRunTerminal` 只吃 run id），自己重写一套资格判断
 * 就是第四把尺。而卡住的那条队列项，它「本该投出去的那一刻」正是那次没投成的终态 ⇒ 拿同一次
 * run 重入同一条路径是最接近「重试那一次」的做法。
 * `delivered_run_id` 的 NOT EXISTS 护栏会挡住重复投递（那次已经投过的那条不会再来一次）。
 * 尽力而为：失败不抛（下一拍还会再来试，频率受周期扫本身限速）。
 */
async function retryUserQueueForNoticeSession(pool, sessionId, log = console) {
  try {
    const res = await pool.query(
      `SELECT id FROM runs
        WHERE session_id = $1 AND status IN ('finished','failed')
        ORDER BY COALESCE(ended_at, started_at, queued_at) DESC   -- runs 只有 ended_at（无 finished_at）
        LIMIT 1`,
      [sessionId],
    );
    const runId = res.rows?.[0]?.id ?? null;
    if (!runId) return null;
    return await drainQueueAfterRun(pool, runId, log);
  } catch (err) {
    log.warn?.(`subagent-notify: 让路重投用户队列失败 session=${sessionId}：${err?.message ?? err}`);
    return null;
  }
}

/**
 * #370：队列快照推送（`queue_update`，portal.md §5.3 第 17 类）。
 * **不落 run_events**：入队时根本没有 run（信封 `run_id NOT NULL`），且队列是**状态**不是**历史**
 * ——真相在 `queued_inputs`，快照可由 `GET /api/sessions/:id` 全量重建（不变式 3）。⇒ 它不进
 * `HISTORY_EVENT_TYPES` / `HISTORY_REPLAY_TYPES`，**刷新后靠会话详情补齐，不靠 SSE 回放**。
 * 载荷两个数组恒为**全量**队列（pi `json.md` 的 `queue_update` 同口径，不是增量）。
 * #799：载荷另带 `delivered`——若这一帧存在的原因是「刚投出去一条」，前端要的是**那句话本身**
 * （投递那一刻它就是一条普通 user 消息、就该进对话流），而不是队列：队列是**状态**，投递后的那句话是**历史**。
 */
export function notifyQueueUpdate(sessionId, rows, blocked = null, deliveredRunId = null, delivered = null) {
  const steering = rows.steering ?? [];
  const followUp = rows.follow_up ?? [];
  notifySessionEvents(sessionId, [{
    seq: null, ts: new Date().toISOString(), run_id: null, type: 'queue_update',
    // `delivered_run_id`：这一帧存在的原因是「刚投出去一条 ⇒ 起了一个新 run」。前端只有经 POST
    // 响应或会话详情才知道活跃 run，队列投递两个都不经过 ⇒ 不带这个字段，界面就会在「旧 run
    // 已终态、新 run 在跑」时显示空闲（而新 run 那条 run_end 因 `isCurrent` 判假被整条丢掉）。
    payload: { steering, follow_up: followUp, blocked, delivered_run_id: deliveredRunId, delivered },
  }]);
}

export function broadcastApprovalDecision(userId, data) {
  for (const client of sseClients.values()) {
    if (client.userId === userId) writeSseEvent(client.res, 'approval_decision', data);
  }
}

export function broadcastRevoke(containerId, data) {
  const client = sseClients.get(containerId);
  if (!client) return;
  writeSseEvent(client.res, 'revoke', data);
  // F7：token 吊销后服务端主动关闭已建立的 SSE 连接（agentd 收到 revoke 即停领新任务并退出）。
  if (typeof client.res.end === 'function') client.res.end();
  sseClients.delete(containerId);
}

// ---- 浏览器侧 session SSE hub（portal.md §5；keyed by session，多客户端并存） ----
// 注册先于补发（防「补发查询→注册」窗口丢事件）：注册后先缓冲，补发完成后 flush（跳过已补发 seq）再转 live。
// 缓冲上限溢出不再静默丢弃（B 项，§5.1/§5.2）：写 `resync` 控制帧 + `res.end()` 让该客户端重连——
// 浏览器 EventSource 自动带 `Last-Event-ID`（或前端按 §5.2 用 `?last_event_id=` 重连），由 SSE handler 补发收敛。
const sessionClients = new Map(); // sessionId -> Set<clientRec>
export const SESSION_CLIENT_BUFFER_MAX = 1000;

export function registerSessionClient(sessionId, res) {
  let set = sessionClients.get(sessionId);
  if (!set) {
    set = new Set();
    sessionClients.set(sessionId, set);
  }
  const rec = { res, buffer: [], live: false, resync: false, lastSeq: null, emittedSeqs: new Set() };
  set.add(rec);
  return rec;
}

/**
 * 记下「本连接已经直接写过」的 seq（#1359 评审：pending 工具调用补发 + live hub 双写竞态）。
 * pending 回放绕过 hub 直接写 res；若同一事件在注册后的窗口里也进了 rec.buffer（或已转 live 后
 * 又被 notify），goLive / notify 会再写一次。调用方写完后调本函数登记，两条写路径都跳过已登记 seq。
 */
export function markSessionClientSeq(rec, seq) {
  if (rec && seq != null && rec.emittedSeqs) rec.emittedSeqs.add(Number(seq));
}

/**
 * issue #502 D-2：seq-less 帧（stream 档碎片、`partial_output` 快照）的水位线口径。
 *
 * 两条都不显然，所以各自钉了具名用例（`portal/test/internal-delta-not-persisted.test.js`）：
 *   ① **不得被 `ev.seq <= sinceSeq` 过滤掉**：碎片的 `seq` 是 `null`，而 JS 里 `null <= 7` 是 **true**
 *      （null 被强制成 0）⇒ 不加守卫就是「补发期间到的碎片整批丢」；
 *   ② **不得推进 `rec.lastSeq`**：把 `lastSeq` 写成 `null` 会让后面那些「只有碎片比得过来」的
 *      durable 事件从「已补发」变成「未补发」（或反过来说，拿一个不存在的 seq 当水位线就是拿脏值兼平）。
 */
function advanceLastSeq(rec, ev) {
  if (ev.seq != null) rec.lastSeq = ev.seq;
}

/** 补发完成后调用：把缓冲中的事件（seq > sinceSeq）写给该客户端，随后转 live。 */
export function sessionClientGoLive(sessionId, rec, sinceSeq = null) {
  if (rec.resync) return; // 已判定需重同步（缓冲溢出）：连接已 end，不再 flush
  const events = rec.buffer.splice(0, rec.buffer.length);
  for (const ev of events) {
    // `ev.seq != null` 是前提（#502 D-2 ①）：seq-less 碎片不参与「补发已含」判定，它必须发出去。
    if (sinceSeq != null && ev.seq != null && ev.seq <= sinceSeq) continue; // 补发已含
    if (ev.seq != null && rec.emittedSeqs?.has(Number(ev.seq))) continue; // pending 回放已直接发过
    writeSessionEvent(rec.res, ev, sessionId);
    advanceLastSeq(rec, ev); // #502 D-2 ②：碎片不动水位线
  }
  rec.live = true;
}

export function unregisterSessionClient(sessionId, recOrRes) {
  const set = sessionClients.get(sessionId);
  if (!set) return;
  for (const rec of set) {
    if (rec === recOrRes || rec.res === recOrRes) set.delete(rec);
  }
  if (set.size === 0) sessionClients.delete(sessionId);
}

function writeSessionEvent(res, ev, sessionId) {
  const data = JSON.stringify({
    seq: ev.seq, ts: ev.ts, session_id: sessionId, run_id: ev.run_id, type: ev.type, ...ev.payload,
  });
  writeSseEvent(res, ev.type, data, ev.seq);
}

/**
 * 缓冲溢出处理（B 项，§5.1/§5.2）：写 `resync` 控制帧（reason='buffer_overflow'）→ `res.end()` 关闭该连接
 * → 从 map 移除。
 * 客户端收到后立刻 close + 带 `last_event_id` 重连，由 SSE handler 补发漏掉的事件（seq > last_event_id）。
 * 帧内**不带** last_seq（F6 / reviewer M-3）：客户端本地水位线才是权威值（服务端 rec.lastSeq 在补发窗口
 * 内可能尚未包含已落库事件，用它当重连游标会丢事件）；重连游标由客户端自己维护。
 */
function resyncSessionClient(sessionId, rec) {
  rec.resync = true;
  try {
    writeSseEvent(rec.res, 'resync', { reason: 'buffer_overflow' });
    if (typeof rec.res.end === 'function') rec.res.end();
  } catch { /* 尽力：写失败也要把 rec 摘掉，避免脏状态常驻 */ }
  rec.buffer.length = 0;
  unregisterSessionClient(sessionId, rec);
}

/** 事件落库后推给该 session 的所有浏览器 SSE 客户端（portal.md §5.1 wire 格式）；未 live 的先缓冲。 */
export function notifySessionEvents(sessionId, events) {
  const set = sessionClients.get(sessionId);
  if (!set || set.size === 0) return;
  for (const ev of events) {
    for (const rec of [...set]) { // 复制：溢出路径会在迭代中从 set 移除 rec
      if (rec.resync) continue; // 已判定需重同步，等待连接关闭/清理
      if (!rec.live) {
        // 缓冲溢出按**条数**判（#502 D-2：碎片不落库但仍进缓冲，上限仍就是 SESSION_CLIENT_BUFFER_MAX 条；
        // 改成按字节或只数 durable 事件就是引入第二个阈值，本单不动它）。
        if (rec.buffer.length < SESSION_CLIENT_BUFFER_MAX) {
          rec.buffer.push(ev);
          advanceLastSeq(rec, ev);
          continue;
        }
        // 缓冲已满：不再静默丢事件，改判重同步（§5.1：seq 无空洞 → 丢一条即需补发收敛）
        resyncSessionClient(sessionId, rec);
        continue;
      }
      if (ev.seq != null && rec.emittedSeqs?.has(Number(ev.seq))) continue; // pending 回放已直接发过
      writeSessionEvent(rec.res, ev, sessionId);
      advanceLastSeq(rec, ev); // #502 D-2 ②：碎片不动水位线
    }
  }
}

// ---- SSE 写封装 ----

export function sseHeaders() {
  return {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  };
}

export function writeSseEvent(res, event, data, id = null) {
  if (res.writableEnded || res.destroyed) return;
  const idLine = id != null ? `id: ${id}\n` : '';
  res.write(`${idLine}event: ${event}\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
}

export function writeSseComment(res, text) {
  if (res.writableEnded || res.destroyed) return;
  res.write(`: ${text}\n\n`);
}

export function registerSseClient(containerId, userId, res) {
  sseClients.set(containerId, { userId, res });
}

export function unregisterSseClient(containerId, res) {
  const client = sseClients.get(containerId);
  if (client && client.res === res) sseClients.delete(containerId);
}

/** 供单测观察当前 SSE 客户端/等待者数量（不暴露内部结构）。 */
export function hubStats() {
  return {
    sseClients: sseClients.size,
    sessionClients: [...sessionClients.values()].reduce((n, set) => n + set.size, 0),
    claimWaiters: claimWaiters.size,
  };
}

// ---------------------------------------------------------------------------
// U1 claim（含 hold 长轮询）
// ---------------------------------------------------------------------------

export async function claimRun(pool, {
  container, user, capacity = 1, holdMs = HOLD_MS_MAX, now = new Date(), baseDomain, log = console, signal, userSpaceRoot,
} = {}) {
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 64) {
    throw new InternalError(400, 'validation_failed', 'capacity 越界（1..64）', { details: { field: 'capacity' }, en: 'capacity out of range (1..64)' });
  }
  if (!Number.isInteger(holdMs) || holdMs < 1 || holdMs > HOLD_MS_MAX) {
    throw new InternalError(400, 'validation_failed', `hold_ms 越界（1..${HOLD_MS_MAX}）`, { details: { field: 'hold_ms' }, en: `hold_ms out of range (1..${HOLD_MS_MAX})` });
  }

  const ticket = await tryClaim(pool, { container, user, capacity, now, baseDomain, log, userSpaceRoot, reviewerCaller: isReviewerWorkstation(user) });
  if (ticket) {
    await audit(pool, { actorId: user.id, action: 'run.claim', target: ticket.run.id, details: { attempt: ticket.run.attempt } }).catch(() => {});
    return ticket;
  }

  // issue #180：客户端（agentd）已断开时不再进入/继续长轮询——为死连接领 ticket 会白耗一次 attempt。
  if (signal?.aborted) return null;
  const deadline = Date.now() + holdMs;
  await waitForWakeup(user.id, deadline, signal);
  // 等待被 abort 中断（客户端断开）→ 不 tryClaim（否则 attempts+1、占租约，响应却写向死连接）。
  if (signal?.aborted) return null;
  const retry = await tryClaim(pool, { container, user, capacity, now, baseDomain, log, userSpaceRoot, reviewerCaller: isReviewerWorkstation(user) });
  if (retry) {
    await audit(pool, { actorId: user.id, action: 'run.claim', target: retry.run.id, details: { attempt: retry.run.attempt } }).catch(() => {});
    return retry;
  }
  return null;
}

/**
 * issue #180：claim 已提交但 ticket 未能送达 worker（客户端在响应写出前断开）→ 释放认领并把 attempt 还回去。
 *
 * 与 `releaseRun` 的区别（**不要复用**）：`releaseRun` 是 agentd 主动上报路径（claim 已送达、worker 失败），
 * 需要完整 body/reason 校验、且**不还 attempt**；本函数只处理「ticket 从未送达任何 worker」的孤儿认领。
 *
 * 语义：
 *  - 仅当 `claim_token` 匹配且 `status='claimed'` 才生效；否则静默 no-op（不踩已被别人重领/收敛的行）。
 *  - 回到 `pending`、清 `claimed_at`/`lease_until`/`owner_container_id`/`claim_token`；
 *    `attempts = GREATEST(attempts - 1, 0)`（未送达即不消耗重试预算；schema 的 `CHECK (attempts <= max_attempts)`
 *    只约束上界，递减方向不冲突）。
 *  - 记 warn 日志（run_id/attempts），便于运维观察孤儿认领频次。
 */
export async function releaseUndeliveredClaim(pool, { runId, claimToken, log = console } = {}) {
  const updated = await pool.query(
    `UPDATE run_queue
        SET status = 'pending',
            claimed_at = NULL,
            lease_until = NULL,
            owner_container_id = NULL,
            claim_token = NULL,
            attempts = GREATEST(attempts - 1, 0)
      WHERE run_id = $1 AND claim_token = $2 AND status = 'claimed'
      RETURNING attempts, max_attempts`,
    [runId, claimToken],
  );
  const row = updated.rows?.[0];
  if (!row) return { released: false };
  log?.warn?.(`[internal] released undelivered claim (client gone before response): run_id=${runId} attempts=${row.attempts}/${row.max_attempts}`);
  return { released: true, attempts: Number(row.attempts) };
}

// ---------------------------------------------------------------------------
// U2 run 状态收敛（markRunState + 终态）
// ---------------------------------------------------------------------------

export async function setRunState(pool, { container, user, runId, claimToken, body, config }) {
  const state = body?.state;
  if (state !== 'running' && state !== 'finished' && state !== 'failed') {
    throw new InternalError(400, 'validation_failed', 'state 必须为 running/finished/failed', { details: { field: 'state' }, en: 'state must be running/finished/failed' });
  }

  const run = await fetchRun(pool, runId, user.id);
  if (isTerminal(run.status)) {
    // F4：终态幂等重放——相同终态载荷返回 200（响应丢失后重试安全）；载荷不同才 409 run_terminal。
    if (state === run.status && (await terminalPayloadMatches(pool, run, body))) {
      return { state: run.status, idempotent: true };
    }
    throw new InternalError(409, 'run_terminal', 'run already terminal');
  }

  if (state === 'running') {
    // issue #220：用户 stop 已把 runs.status 置 `cancelling`，但停止信号到 worker 有延迟；
    // 引擎这次**正常**的 markRunState('running') 落盘若按转换表判 409 invalid_transition，
    // 会被引擎渲染成 reason=persistence_failed 的红色落盘失败（语义最重），掩盖真实意图。
    // 这里承认「这个 run 确实在跑」，但**不把 runs.status 改回 running**：
    //   §9.6 / A2 的「cancelling 不回 running」与取消意图必须保住（改回 running 会让
    //   reaper / claim / dirs 计数把它当未取消的活跃 run）。
    // ⚠️ 本分支**禁止 assertClaimToken**：这条 ack **不改任何仓库状态**（无 runs / run_queue /
    //   messages / events 写入），没有需要 fence 的写——旧 agentd 重放也只会拿到同一个 ack。
    //   反而若去断言租约，就把一个无副作用的 ack 绑到了与它无关的租约竞态上：停止/收敛路径会在
    //   **任意时刻**清空 `run_queue.claim_token`（#220 取证：停止后 0ms 时租约仍在，终态收敛之后
    //   才为 NULL），写入稍晚一步就只是把 409 `invalid_transition` 换成 409 `lease_lost`（agentd
    //   还会因此置 ctx.dropped 直接丢租约），等于白修。
    if (run.status === 'cancelling') {
      return { state: 'cancelling', idempotent: true };
    }
    // 应用货架片 10（§8.6 execute 点）：只读 run 正要开跑（worker 已持票）⇒ 最后一次全量复验（含拷盘在盘，
    // config.userSpaceRoot 在手）。被撤销 ⇒ 就地终态化（票已送达 ⇒ 输入已被处理，不打未执行标记）+ 审计。
    // ⚠ 回体 `{state:'finished', readonly_revoked:true}` 对**顶层 run 当下并不生效**（PR #1396 评审 S1）：
    //   顶层的 mark-running PUT 不消费回体（runner/agentd.js:2958 发完即丢；只有子 run 分支 #1369 M2.2
    //   会读 putRes.data.state 判不 spawn）——runner 侧「消费回体、见非 running 即收场」的契约待补单
    //  （红线：本单不改 runner）。真正的止血是另两条既有通道：撤销 ②/就地终态已清空 run_queue 的
    //   claim_token/lease_until ⇒ worker 下次心跳拿到逐条目 lease_lost → abortRun；迟到的终态 PUT 拿
    //   409 `run_terminal`（载荷与被合成终态不一致，**不是** F4 幂等命中，runner 对 4xx 不重试、只留痕）。
    // BLOCKER-1 接线（PR #1403）：与 claim 点同一处理——评审作业的 cwd 与只读工位同形，但只读授权链
    // （主管↔下级↔拷贝在盘）不描述 reviewer 服务账号 ⇒ 本闸对它不适用，评审作业的信任来自领取点的
    // reviewer 双向门禁；**不新造第二套判据**。
    const roParts = projectsRoRunCwdParts(run.cwd);
    if (roParts && !run.is_review_job) {
      try {
        await revalidateReadonlyRunTicket({
          pool,
          userSpaceRoot: config?.userSpaceRoot,
          requireCopy: Boolean(config?.userSpaceRoot),
          supervisorUserId: user.id,
          supervisorFdeName: user.fde_name ?? container?.fde_name ?? null,
          subjectType: run.subject_type, subjectId: run.subject_id ?? roParts.applicationId,
          mode: run.mode ?? 'readonly', cwd: run.cwd,
        });
      } catch (err) {
        if (!err?.code || err.name !== 'ProjectsRoError') throw err;
        try {
          // N2（PR #1396 评审）：合成 run_end 的 attempt 必须与撤销 ② 同源（Number(row.attempts ?? 1)）——
          // execute 点 worker 已持票，attempts 的真值在 run_queue；best-effort 读一次，读不到（无队列行
          // 的 portal run / 查询失败）才回退 1。
          let roAttempts = 1;
          try {
            const q = await pool.query(`SELECT attempts FROM run_queue WHERE run_id = $1`, [run.id]);
            roAttempts = Number(q.rows?.[0]?.attempts ?? 1);
          } catch { /* 队列事实读不到 ⇒ 同撤销 ② 的 ?? 1 口径 */ }
          await cancelActiveReadonlyRun({ pool, run: { id: run.id, session_id: run.session_id, attempts: roAttempts }, markInputCancelled: false, log: console });
        } catch (cancelErr) {
          console.warn?.(`[internal] readonly revoke cancel failed at execute (run ${run.id}): ${String(cancelErr?.message ?? cancelErr)}`);
        }
        await auditRevalidateRejection({ pool, actorId: user.id, point: 'execute', applicationId: roParts.applicationId, reportUserId: roParts.reportUserId, code: err.code, stoppedRuns: [run.id], log: console });
        return { state: 'finished', readonly_revoked: true };
      }
    }
    if (!validateTransition(run.status, 'running')) {
      throw new InternalError(409, 'invalid_transition', `invalid transition ${run.status} -> running`, {
        details: { from: run.status, to: 'running' },
      });
    }
    await assertClaimToken(pool, runId, claimToken);
    const upd = await pool.query(
      `UPDATE runs r
          SET status = 'running', started_at = COALESCE(r.started_at, now())
         FROM run_queue q
        WHERE r.id = $1 AND q.run_id = r.id AND q.claim_token = $2
          AND q.lease_until > now()
          AND r.status IN ('queued','running')`,
      [runId, claimToken],
    );
    // F6：CAS 查影响行数——伪造/过期 token 竞态下 0 行生效不得返回成功。
    if (upd.rowCount === 0) {
      throw new InternalError(409, 'lease_lost', 'claim token mismatch or lease expired (run reclaimed)');
    }
    return { state: 'running' };
  }

  return finishRun(pool, { user, run, runId, claimToken, state, body, config });
}

/** F4：终态载荷一致判定（同 termination/error/rounds/usage/final_text → 幂等成功）。 */
async function terminalPayloadMatches(pool, run, body) {
  const stored = {
    termination: run.termination ?? null,
    error: run.error ?? null,
    rounds: run.rounds ?? 0,
    usage: run.usage ?? { input_tokens: 0, output_tokens: 0 },
  };
  // issue #442：`final_text_fallback` 会以 `finalTextFallback: true` 的形式**落进** stored termination
  // ⇒ 比较时 incoming 必须做同一个变换，否则同一次终态的重放会被判成「载荷不同」（假 409）。
  const incomingTermination = body?.termination ?? null;
  const incoming = {
    termination: body?.final_text_fallback === true && incomingTermination && typeof incomingTermination === 'object'
      ? { ...incomingTermination, finalTextFallback: true }
      : incomingTermination,
    error: body?.error ?? null,
    rounds: body?.rounds ?? 0,
    usage: body?.usage ?? { input_tokens: 0, output_tokens: 0 },
  };
  // M4：final_text 落在 messages（assistant、synthetic=false）而非 runs 行——
  // 幂等重放需一并比对，否则不同 final_text 的重放会被误判为幂等成功。
  // P3 PR②b B1 ⑥：锚点定位不变（该 run 最新的非合成 assistant 行），**正文改从 transcript 投影取**；
  // 投影对该轮无证据时才 legacy 回退 `messages.content`（迁移 0015 之前的行）。
  const storedAssistant = await fetchRunAssistantText(pool, { sessionId: run.session_id, runId: run.id });
  stored.final_text = storedAssistant?.text ?? '';
  incoming.final_text = typeof body?.final_text === 'string' ? body.final_text : '';
  return canonicalHash(stored) === canonicalHash(incoming);
}

/**
 * issue #502 D-3（形态 M）：**终态那半截正文的落点 = 既有 `run_end` 行的 payload**（零新类型、零新索引）。
 *
 * 为什么需要它：#300 的「中止后还能看到那段正文」此前靠**聚合上千行 `assistant_delta`** 做到，
 * 而 issue #502 把碎片停在不落库之后，那个来源就没了 ⇒ 必须有一个 durable 落点，否则
 * §8.34 那条红线（中止态界面不许空白）会直接退回去。
 *
 * 形态 M 的落点选择（主 agent 定稿，对齐上游 #827「减少通道 / 槽化 / 缓存不当真值」）：
 *   * **已完成轮次**的正文**早就 durable** 了 —— `round_end` 行的 `payload.final_text`
 *     （dev 真库现查：`type='round_end'` 1,008 行里 437 行 final_text 非空，均值 467、最长 31,707 字符）
 *     ⇒ 读侧直接拼它，不需要任何新基础设施；
 *   * **停止时正在流的半轮**只有内存里有 ⇒ 写进**既有的** `run_end` 行（每 run 本来至多一行，
 *     本来就有 `run_events_run_end_key` 部分唯一索引）：`partial_text` + `partial_round` 两个 additive 键。
 *   * ⇒ **不新增 `type='partial_output'` 行**（上一版设计，已删）：那是一条新通道 + 一条新部分唯一索引
 *     + 一个新的 seq 消费者，而它能说的事 `run_end` 本来就能说。
 *
 * 硬口径（`portal/test/internal-delta-not-persisted.test.js` 逐条钉具名用例）：
 *   * **只在该 run 没有 assistant 锚点时写**：判据与 `finishRun` 建锚点用的是**同一条**
 *     （`typeof finalText === 'string' && finalText.length > 0`）。有锚点 ⇒ 正文的 durable 副本在
 *     `transcript_rounds`/投影里，再落一份就是「两份正文」（#300 头号坑：重复正文）。
 *   * 缓冲里没有正文（`text === ''`）⇒ **不加键** ⇒ `run_end` 的 payload 与今天**逐字相同**
 *     （被停在 `sleep` 上的 run 本来就无正文可给，也不许凭空多两个键）。
 *   * issue #545：**尾巴宁缺毋伪**——`snap.tailOnly === true`（该 run 曾被以活跃态逐出过，槽位已被
 *     后续碎片重建成 blank entry）⇒ **也返回空对象**。理由：那条尾巴是从中间起笔的半句，
 *     而**尾巴比缺字段更坑**：缺字段 ⇒ 历史投影走 §4.4a-1 判据 3 的中性占位（「那段没了」），
 *     而有 `partial_text` ⇒ 投影**不出**占位项 ⇒ 用户把半截当全文（且 `roundSeq: null` 会让补发
 *     判据整帧丢弃，重连也补不回来）。宁可少一段，不可假一段。
 *   * `reasoning` **不落库**：它没有「成型副本在别处」的那条对账（碎片档定义），且界面不展示它；
 *     落库只会让 `run_end` 变成一个没人读的胖子。
 *   * **同事务**（与 `run_end` 的 INSERT 同一份 payload、同一次 INSERT）：拆两个事务就出现
 *     「run 已终态但正文还没写」的窗口，而补发与 `GET /events/history` 都拿「终态」当取数前提
 *     （先例：#292「合成 run_end 不许挪到 COMMIT 之后」）。
 *   * **缓冲本身**的变更（`drop`/`markTerminal`）必须留在 **COMMIT 之后**（审计 B-4，见
 *     `run-partial-buffer.js` 口径④）：本函数**只读**缓冲，不改它。
 *
 * @returns {Record<string, string|number|boolean>} 要并进 `run_end` payload 的键（可能为空对象 = 逐字不变）
 */
export function runEndPartialKeys(runId, {
  hasAssistantAnchor = false, buffer = partialOutputs,
} = {}) {
  if (hasAssistantAnchor) return {}; // 有锚点 ⇒ 一份正文就够，绝不再落第二份
  const snap = buffer.snapshot(runId);
  if (!snap || snap.text === '') return {}; // 空正文没什么可说的（也不写空键）
  // issue #545（宁缺毋伪）：被逐出后重建的槽只有**半句尾巴** ⇒ 三个键一个都不写，
  // 让本行 payload 逐字回到「无正文」那条既有中性占位路径（删掉这一行 ⇒ 尾巴又开始冒充整段）。
  if (snap.tailOnly === true) return {};
  return {
    partial_text: snap.text,
    partial_round: Number.isFinite(Number(snap.round)) ? Number(snap.round) : 0,
    // 审计第 3 条（additive）：**正文自己被截了就要说实话**。此前缓冲在 `textCap` 截尾这个事实
    // 只活在内存里，终态之后没人知道 ⇒ 历史投影只能拿自己聚合超 65,536 当唯一截断信号，
    // 于是一段被夹到 16,384 的正文在界面上被说成「完整」（谎报，不是少报）。
    // ⚠ 取的是 `textTruncated` 而不是 `truncated`：后者是正文/推理**两路共用**的观测位，
    //   拿它写库就会把「推理截了但正文没截」谎报成正文被截。
    partial_truncated: snap.textTruncated === true,
  };
}

/**
 * run 进终态 ⇒ 缓冲里那段「已经不再会变了」。
 * 写侧在 **COMMIT 之后**调（审计 B-4）：
 *   * 已经写了 `run_end.partial_text`（或有锚点）⇒ durable 副本存在 ⇒ `drop`（内存立刻还给系统）；
 *   * 缓冲里没有这个 run ⇒ 两个调用都是 no-op。
 * `markTerminal` 不是装饰：LRU 满了要先逐已终态的 run（`run-partial-buffer.js#evictOne`），
 * 而「已终态但还没被 drop」的 entry 确实会存在（`sessions.js` 的排队即取消分支只标不丢）。
 */
export function retirePartialBuffer(runId, { buffer = partialOutputs } = {}) {
  buffer.markTerminal(runId);
  return buffer.drop(runId);
}

/** 合成 `run_end` 时的统一入口：算键 + 返回新 payload（不改调用方手里的原对象）。 */
function withPartialRunEnd(runId, payload, { hasAssistantAnchor = false } = {}) {
  const extra = runEndPartialKeys(runId, { hasAssistantAnchor });
  return Object.keys(extra).length === 0 ? payload : { ...payload, ...extra };
}

/** 终态收敛事务（runner §7.6 加锁顺序：锁 run → 校验租约 → 写终态 → queue 收敛 → messages/usage/run_end）。 */
// ---------------------------------------------------------------------------
// issue #646：终态宏意图产生端（M1 终态通知 / M9 完成审查）
// ---------------------------------------------------------------------------
//
// 背景：`run-notify`（M1）与 `run-review`（M9）是**终态触发**型——它们的意图**不由评估循环
// `tick()` 产出**（见 `macro-eval.js` 里那句「run-notify/run-review 由 W1 的终态触发驱动」），
// 而「W1 的终态触发」此前**根本不存在**：`finishRun`（终态收敛路径）一行都没碰宏平台。
// ⇒ M1/M9 零发生。本函数就是那个缺失的产生端：run 提交终态后，查该会话上启用的
// run-notify/run-review 订阅，命中后 `claimMacroRun` 占位（幂等），把意图交给注入的消费者。

/**
 * 引擎 `termination.reason` → 宏的封闭终态枚举（`run-notify.states`：
 * `completed / failed / capped / aborted / persistence_failed / guard_unverified`，
 * 权威定义在 `portal/shared/macro-kinds.js:56`、契约 `10` §1）。
 *
 * ⚠ 引擎 reason 全集的**权威来源**是 `portal/frontend/src/lib/terminationReasons.ts` 的
 *   `TERMINATION_REASONS`（`end_turn/no_tool/stall/max_rounds_cap/judge_done/continuation_exhausted/
 *   final_guard_unverified/aborted/failed/persistence_failed`）；runner 只透传、不枚举
 *   （`runner/lib/termination.js:31`），故映射在本处按「reason 语义 → 平台 state」定，不自造 reason：
 *     - 五个非 `completed` 状态与引擎 reason 一一对应：
 *         `failed`→failed、`max_rounds_cap`→capped（撞轮数上限）、`aborted`→aborted、
 *         `persistence_failed`→persistence_failed、`final_guard_unverified`→guard_unverified（终稿未核验）；
 *     - 其余收尾（`end_turn`/`judge_done`/`no_tool`/`stall`/`continuation_exhausted`）与未知 reason
 *       ⇒ `completed`：正常或「截断但非故障」的收尾，界面显示「已完成」（`07` §435 `judge_done → 已完成`）。
 */
export const TERMINATION_REASON_TO_MACRO_STATE = Object.freeze({
  failed: 'failed',
  max_rounds_cap: 'capped',
  aborted: 'aborted',
  persistence_failed: 'persistence_failed',
  final_guard_unverified: 'guard_unverified',
});

/** 把一个引擎 `termination.reason` 归到宏的封闭终态枚举之一（未列出的 ⇒ `completed`）。 */
export function macroStateOfTermination(reason) {
  // `reason` 来自引擎、可以是任意串：只认自有属性，不能让 `'constructor'` / `'toString'` 这类名
  // 把终态变成一个函数（见 `dict.js#ownValue`）；未列出的 reason 照旧 ⇒ `completed`。
  return ownValue(TERMINATION_REASON_TO_MACRO_STATE, reason, 'completed');
}

/**
 * M9「有改动可审」的保守触发集（`08` §0/§4：审查 = 会话停下后把工作树事实摆给审查 agent）。
 *
 * 只有以下两类**不审**（其余终态都审）：
 *   - `aborted`：用户主动停止、人就在现场（`08` §2「人在场」不回灌），审查是噪音；
 *   - `persistence_failed`：快照没落盘、状态不可靠、崩溃恢复可能重复副作用，「有改动可审」前提不成立。
 * 正常收尾（`completed`）与异常收尾（`failed`/`capped`/`guard_unverified`）都可能留下待审改动 ⇒ 审。
 */
export const REVIEWABLE_MACRO_STATES = Object.freeze(['completed', 'failed', 'capped', 'guard_unverified']);

/**
 * run 到终态后，为该会话上启用的 `run-notify` / `run-review` 订阅产生宏意图并交给注入的消费者。
 *
 * 幂等：认领走 `claimMacroRun`，唯一键 `(assignment_id, anchor='run:<runId>', criterion='terminal', bucket='b0')`
 *   ⇒ 同一条 run 的终态被重放收敛两次，第二次 `claimMacroRun` 返回 `null` ⇒ **只产一条账**。
 *
 * ⚠ 本函数是**尽力而为**：`onMacroIntents` 抛异常由调用方（`finishRun` 的 fire-and-forget）接住，
 *   绝不冒泡到 run 自己的收尾。`onMacroIntents` 非函数 / 无会话 / 无 reason ⇒ 直接静默跳过。
 *
 * @returns {Promise<{intents:number}>} 产生并交给消费者的意图条数
 */
export async function emitTerminalMacroIntents(pool, {
  runId, sessionId, termination, onMacroIntents, log = console, now = () => new Date(),
} = {}) {
  if (!sessionId || typeof onMacroIntents !== 'function') return { intents: 0 };
  const reason = termination && typeof termination === 'object' ? termination.reason : null;
  if (typeof reason !== 'string' || reason === '') return { intents: 0 };
  const macroState = macroStateOfTermination(reason);
  const at = typeof now === 'function' ? now() : now;

  // 取该会话上「启用 + 未过期 + 模板开着且未软删」的 run-notify/run-review 订阅。
  // 资格谓词与 `claimMacroRun` 内部的 `WHERE EXISTS` 同口径（双保险；即便这里查漏，claim 也会再挡）。
  let rows;
  try {
    ({ rows } = await pool.query(
      `SELECT a.id AS assignment_id, a.user_id, a.session_id, a.cwd,
              t.id AS template_id, t.kind, t.name AS template_name, t.params
         FROM macro_assignments a
         JOIN macro_templates t ON t.id = a.template_id
        WHERE a.session_id = $1
          AND a.enabled
          AND (a.until IS NULL OR a.until > $2)
          AND t.enabled AND t.deleted_at IS NULL
          AND t.kind IN ('run-notify', 'run-review')`,
      [sessionId, at],
    ));
  } catch (err) {
    log.warn?.(`[internal] 终态宏：取订阅失败（跳过本次，不影响 run 收尾）：${err?.message ?? err}`);
    return { intents: 0, queryError: true };
  }

  const anchor = `run:${runId}`;
  const intents = [];
  for (const a of rows) {
    const params = a.params ?? {};
    if (a.kind === 'run-notify') {
      // states 未给（老订阅）⇒ 回落 KIND_SCHEMA 默认（`shared/macro-kinds.js:57`，不含 completed）。
      const wanted = Array.isArray(params.states) && params.states.length > 0
        ? params.states
        : ['failed', 'capped', 'aborted', 'persistence_failed', 'guard_unverified'];
      if (!wanted.includes(macroState)) continue;
    } else if (a.kind === 'run-review') {
      if (!REVIEWABLE_MACRO_STATES.includes(macroState)) continue;
    } else {
      continue;
    }
    // ⚠ 幂等全压在这一行：重放收敛 ⇒ claimed=null ⇒ continue（不产第二条账、不重复通知）。
    let claimed;
    try {
      claimed = await claimMacroRun(pool, {
        assignmentId: a.assignment_id, anchor, criterion: 'terminal', bucket: 'b0', now: at,
      });
    } catch (err) {
      log.warn?.(`[internal] 终态宏：认领失败 assignment=${a.assignment_id}（跳过这条）：${err?.message ?? err}`);
      continue;
    }
    if (!claimed) continue;
    intents.push({
      assignmentId: a.assignment_id,
      templateId: a.template_id,
      templateKind: a.kind,
      templateName: a.template_name, // 快照：模板改名后历史仍显示当时名字
      params,                        // 快照：执行时不再回查模板
      userId: a.user_id,
      sessionId: a.session_id ?? null,
      cwd: a.cwd ?? null,
      anchor,
      criterion: 'terminal',
      bucket: 'b0',
      // evidence.runId 供 dispatcher 的 extractReviewRunId 优先取用（否则退回解析 anchor 'run:<id>'）；
      // run-review 靠它定位原 run（`08` §5）。
      evidence: { macro_state: macroState, termination_reason: reason, runId },
      macroRunId: claimed.id,
    });
  }

  if (intents.length === 0) return { intents: 0 };
  // 交给注入的消费者（dispatcher.dispatch）。抛异常由调用方接住，这里不吞、让它冒到 fire-and-forget 的 catch。
  await onMacroIntents(intents);
  return { intents: intents.length };
}

/**
 * M2：评审 run 终态 ⇒ 回写 release（只住一个入口，容器 / portal 执行器 / reaper / releaseRun 终态腿共用）。
 *
 * 裁决载体（M2 口径，结构化裁决通道属 M3）：`state === 'finished'` 且 `termination.reason` 是
 * 「正常收尾」那一档 ⇒ 通过；其余（`failed` / `aborted` / `stall` / `max_rounds_cap` / 租约过期被回收…）
 * ⇒ 不通过（fail-closed：说不清「过了」就是没过）。
 *
 * 建议 1（PR #1403）：「正常收尾」的尺**全站只一把**——直接用 `queued-inputs.js#NORMAL_END_REASONS`
 * （`end_turn` / `no_tool` / `judge_done`；旧写法只认 `end_turn`/缺省，会把 `no_tool`（agent 没再调
 * 工具而自然结束，站内同口径下是正常终态）误判成 `precheck_failed`）。**不加**
 * `subagent-roster.js#STATION_OK_REASONS` 多出的 `continuation_exhausted`：那一档的语义是「续跑额度
 * 用完了」——引擎被迫收手，而不是给出了终稿；把它当「评审通过」是 fail-open（一个还在干的 run 被
 * 当成已给出结论），而评审门禁宁可回到「owner 重跑预检」的可恢复态。
 *
 * 建议 3（PR #1403）：本函数**跑在终态事务内** ⇒ catch 里只 warn 会污染事务（PG 事务一旦 aborted，
 * 后面的 `COMMIT` 静默变 ROLLBACK，run 终态本体也连带丢了 yet 调用方以为成了）⇒ **显式重抛**：
 * 让容器 `finishRun` / reaper / releaseRun 的既有 catch 去回滚与重试，而不是静默丢数据。
 *
 * 导出给单测直接钉「通过判据」的字面期望（口径同 `application-releases.js` 的纯判据导出）。
 */
export async function settlePrecheckOutcome(client, { runId, state, storedTermination, error, reviewerUserId, log }) {
  try {
    const reason = storedTermination?.reason ?? null;
    const passed = state === 'finished' && (reason === null || NORMAL_END_REASONS.has(reason));
    const note = passed ? null : `评审 agent 未通过（state=${state}，termination.reason=${reason ?? 'null'}${error?.message ? `：${error.message}` : ''}）`;
    await settlePrecheckRunOutcome(client, { runId, passed, note, reviewerUserId, log });
  } catch (err) {
    (log ?? console).warn?.(`[internal] 评审终态回写失败（run ${runId}，事务整笔回滚后由调用方重试；release 停在 pending_precheck，重跑预检可重新入队）：${err?.message ?? err}`);
    throw err; // 事务已被 PG 判 aborted，静默吞下只会把 COMMIT 骗成 ROLLBACK（建议 3）
  }
}

/**
 * 终态收敛事务的**共享核心**（issue #1362 切片 3a 抽出：容器 `finishRun` 与 portal 执行器共用）。
 *
 * 只做与执行体无关的一组写：`runs` 终态 + `run_queue` 收敛（可选）+ 子 run 待投通知 + assistant 锚点 +
 * `usage_ledger` +（可选）`textualized_tool_call` + `run_end`。**容器专属的「claim 校验 / 租约」与
 * 「runs 状态合法性判定」由调用方（`finishRun`）负责**，portal 执行器没有 `run_queue` 行：
 *   · `runQueueStatus` 非 null ⇒ 同步收敛 `run_queue`（容器路径），portal 传 `null`（跳这一枪）；
 *   · `attempt` 由调用方给定（容器取 `run_queue.attempts`，portal 无队列恒 1）。
 * 锁序与容器逐字一致：`runs` →（`run_queue`）→ `chat_sessions`(`allocSeq`)。调用方须已 `BEGIN` 且持 `runs` 行锁。
 *
 * @returns {{runEndSeq:number, runEndPayload:object, textualizedEvent:object|null}} COMMIT 后 SSE 推送要用的三份。
 */
export async function convergeTerminalState(client, {
  runId, sessionId, userId, state,
  storedTermination, usage, rounds, error, attempt, runQueueStatus,
  finalText, textualizedToolCall, rawToolCallMarker,
  log,
}) {
  const payload = {
    termination: storedTermination,
    usage: usage ?? { input_tokens: 0, output_tokens: 0 },
    rounds: rounds ?? 0,
    attempt,
  };
  if (error) payload.error = error;
  if (state === 'failed') payload.error = error ?? { code: 'internal', message: 'run failed', retryable: false };

  await client.query(
    `UPDATE runs SET status = $2, termination = $3, usage = $4, rounds = $5, error = $6, ended_at = now()
      WHERE id = $1`,
    [runId, state, JSON.stringify(storedTermination), JSON.stringify(usage ?? { input_tokens: 0, output_tokens: 0 }), rounds ?? 0, error ? JSON.stringify(error) : null],
  );
  if (runQueueStatus) {
    await client.query(
      `UPDATE run_queue SET status = $2, claim_token = NULL, owner_container_id = NULL, lease_until = NULL, claimed_at = NULL
        WHERE run_id = $1`,
      [runId, runQueueStatus],
    );
  }
  // M2（application-shelf §9.2）：评审 agent 的 run 终态 ⇒ **同一事务**回写 release。
  // 自守卫（`WHERE precheck_run_id = $1 AND status='pending_precheck'`）⇒ 非评审 run 一律 0 行空操作，
  // 不依赖调用方告知「这是不是一个评审 run」（也不额外多一条探探查询）。
  await settlePrecheckOutcome(client, { runId, state, storedTermination, error, reviewerUserId: userId, log });
  // issue #1303 T10：**子 run 终态 ⇒ 同一事务**落一条待投通知（后台子的终态产出点之一）。
  // 幂等：主键就是 `child_run_id` ⇒ reaper 与迟到的终态撞车时第二条落不下去（正确答案）。
  await recordSubagentTerminalNotification(client, runId);

  // 回写 assistant 消息锚点（人看的对话层）：`content` 恒空串，正文真相在 transcript（P3 PR②b B2）。
  if (typeof finalText === 'string' && finalText.length > 0) {
    const seq = await allocSeq(client, sessionId);
    await client.query(
      `INSERT INTO messages (session_id, run_id, seq, role, content, synthetic)
       VALUES ($1, $2, $3, 'assistant', '', false)`,
      [sessionId, runId, seq],
    );
  }

  // 用量台账（source='erix'，一 run 一条，§9.9）。
  if (usage) {
    await client.query(
      `INSERT INTO usage_ledger (user_id, project_id, run_id, source, input_tokens, output_tokens, day)
       VALUES ($1, (SELECT project_id FROM chat_sessions WHERE id = $2), $3, 'erix', $4, $5, (now() AT TIME ZONE 'utc')::date)
       ON CONFLICT DO NOTHING`,
      [userId, sessionId, runId, Number(usage.input_tokens ?? 0) || 0, Number(usage.output_tokens ?? 0) || 0],
    );
  }

  // issue #243：命中的话，**同一个终态事务内**先合成一条 `textualized_tool_call` 诊断事件（幂等：client_event_id + DO NOTHING）。
  let textualizedEvent = null;
  if (textualizedToolCall) {
    const seq = await allocSeq(client, sessionId);
    const tPayload = { chars: typeof finalText === 'string' ? finalText.length : 0 };
    if (typeof rawToolCallMarker === 'string' && rawToolCallMarker !== '') tPayload.marker = rawToolCallMarker;
    await client.query(
      `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
       VALUES ($1, $2, $3, $4, 'textualized_tool_call', $5, now())
       ON CONFLICT (run_id, client_event_id) DO NOTHING`,
      [runId, sessionId, seq, `${runId}:final:textualized_tool_call`, JSON.stringify(tPayload)],
    );
    textualizedEvent = { seq, ts: new Date().toISOString(), run_id: runId, type: 'textualized_tool_call', payload: tPayload };
  }

  // 合成 run_end（run 内最后一条，§7.6）；锚点判据与建锚点用同一条表达式，抄两份会漂。
  const hasAssistantAnchor = typeof finalText === 'string' && finalText.length > 0;
  const runEndPayload = withPartialRunEnd(runId, payload, { hasAssistantAnchor });
  const runEndSeq = await allocSeq(client, sessionId);
  await client.query(
    `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
     VALUES ($1, $2, $3, $4, 'run_end', $5, now())
     ON CONFLICT (run_id, client_event_id) DO NOTHING`,
    [runId, sessionId, runEndSeq, `${runId}:final:run_end`, JSON.stringify(runEndPayload)],
  );

  return { runEndSeq, runEndPayload, textualizedEvent };
}

async function finishRun(pool, { user, runId, claimToken, state, body, config, log = console, onMacroIntents }) {
  const termination = body.termination;
  const usage = body.usage;
  const rounds = body.rounds;
  const finalText = body.final_text;
  const error = body.error ?? null;
  // issue #322：`title` 的**摄入已退役**——标题不再由容器生成，改由 portal 在 run 终态后自己生成
  //（`session-title.js` → `title-llm.js` → `llm-chat.js`）。**兼容面**：旧容器（v0.1.18 及以前）随
  // `run_finished` 仍会带一个真标题，U2 必须**照旧接受而不报错**：类型仍按 #88 以来的口径校验
  //（非字符串 ⇒ 400 `validation_failed`，那是既有契约，不是新增错误码），但**值不再进任何生成链**
  //（既不截断入库，也不再当降级链的第一级）。既不写 `runs` 行，也不参与终态幂等比对（它从来就不是引擎事务）。
  if (body.title !== undefined && body.title !== null && typeof body.title !== 'string') {
    throw new InternalError(400, 'validation_failed', 'title 必须为字符串', { details: { field: 'title' }, en: 'title must be a string' });
  }
  // issue #442（erix-agent 0.30.0 / 上游 #476）：`final_text_fallback` = 「这次终稿是**引擎兜底文案**，
  // 不是模型输出」。**只在 `true` 时合法**：runner 按契约只在真兜底时才给这个键，缺席 = 不是兜底
  // （`false` 与缺席在语义上重复，收到 `false` 就是有人把契约读成了三态）。
  if (body.final_text_fallback !== undefined && body.final_text_fallback !== true) {
    throw new InternalError(400, 'validation_failed', 'final_text_fallback 只能为 true（缺席 = 不是兜底）', {
      details: { field: 'final_text_fallback' },
      en: 'final_text_fallback can only be true (absent means not a fallback)',
    });
  }
  const finalTextFallback = body.final_text_fallback === true;
  // issue #243：`textualized_tool_call` = 「这次终局正文是一段**被文本化的工具调用**」（模型把
  // tool call 吐进 content，引擎当最终文本收下 ⇒ run 正常 `finished`，但交付报告没生成）。
  // 与 `final_text_fallback` 同口径：**只在 `=== true` 时合法**（缺席 = 没命中；写 `false` 就是有人
  // 把契约读成了三态）；`_marker` 是命中的那条特征（外来字符串，只用来出文案片段）——给了就必须是
  // 非空短字符串，脏值 400 而不是静默收下（静默收下 = 界面上出现一条没人能解释的提示）。
  if (body.textualized_tool_call !== undefined && body.textualized_tool_call !== true) {
    throw new InternalError(400, 'validation_failed', 'textualized_tool_call 只能为 true（缺席 = 没命中）', {
      details: { field: 'textualized_tool_call' },
      en: 'textualized_tool_call can only be true (absent means no match)',
    });
  }
  const textualizedToolCall = body.textualized_tool_call === true;
  const rawToolCallMarker = body.textualized_tool_call_marker;
  // 契约闸（**不是**主要防线）：新链路的 runner/agentd 已经把超长 marker 丢在源头，走到这里的
  // 只有旧容器或手写载荷。超长/脏值仍 400，但**别指望它**：400 会把整条终态打回（见上面常量注释）。
  if (rawToolCallMarker !== undefined && (typeof rawToolCallMarker !== 'string'
    || rawToolCallMarker === '' || rawToolCallMarker.length > TEXTUALIZED_MARKER_MAX_CHARS)) {
    throw new InternalError(400, 'validation_failed',
      `textualized_tool_call_marker 必须为非空字符串且 ≤${TEXTUALIZED_MARKER_MAX_CHARS} 字符`, {
      details: { field: 'textualized_tool_call_marker' },
      en: `textualized_tool_call_marker must be a non-empty string of ≤${TEXTUALIZED_MARKER_MAX_CHARS} characters`,
    });
  }

  if (!termination || typeof termination !== 'object' || !termination.reason) {
    throw new InternalError(400, 'validation_failed', '终态载荷缺 termination.reason', { en: 'the terminal payload is missing termination.reason' });
  }
  if (usage !== undefined && usage !== null && typeof usage !== 'object') {
    throw new InternalError(400, 'validation_failed', 'usage 必须为对象', { en: 'usage must be an object' });
  }
  if (rounds !== undefined && (!Number.isInteger(rounds) || rounds < 0)) {
    throw new InternalError(400, 'validation_failed', 'rounds 必须为非负整数', { en: 'rounds must be a non-negative integer' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const runRow = await client.query(`SELECT id, session_id, status FROM runs WHERE id = $1 FOR UPDATE`, [runId]);
    const r = runRow.rows?.[0];
    if (!r) throw new InternalError(404, 'run_not_found', 'run not found');
    if (isTerminal(r.status)) throw new InternalError(409, 'run_terminal', 'run already terminal');
    if (!validateTransition(r.status, state)) {
      throw new InternalError(409, 'invalid_transition', `invalid transition ${r.status} -> ${state}`, {
        details: { from: r.status, to: state },
      });
    }
    const q = await client.query(`SELECT claim_token, attempts FROM run_queue WHERE run_id = $1 AND lease_until > now() FOR UPDATE`, [runId]);
    if (!q.rows?.[0] || q.rows[0].claim_token !== claimToken) {
      throw new InternalError(409, 'lease_lost', 'claim token mismatch or lease expired (run reclaimed)');
    }

    // issue #442：兜底标记**挂在 `runs.termination` 上**（`finalTextFallback: true`），这是零 DDL 的落点：
    //   * `runs.termination` 是 run 级终态 JSONB，`GET /api/runs/:id` 与历史合成项 `run_termination`
    //     （`http.js#buildRunTerminationItems`）都**原样透传**它 ⇒ 刷新后界面仍看得见（不是只在实时帧里）；
    //   * 键名沿用引擎在 result 上的同名键（`finalTextFallback`），一眼能看出它就是
    //     `result.finalTextFallback` 的宿主落点（与 #370 往 `termination.detail` 补 `steered` 同一族做法：
    //     宿主 additive 键，**不改 reason、不改引擎语义**）；
    //   * **只在 true 时写**：不是兜底 ⇒ 落库的 termination 与引擎给的那份逐字相同（旧行为零变化）。
    const storedTermination = finalTextFallback ? { ...termination, finalTextFallback: true } : termination;
    const queueStatus = r.status === 'cancelling' ? 'cancelled' : 'done';
    // issue #1362 切片 3a：终态收敛的一组写（runs/run_queue/子通知/锚点/usage/textualized/run_end）
    // 已抽进 `convergeTerminalState`，与 portal 执行器共用同一份实现（行为逐字不变）。
    const { runEndSeq, runEndPayload, textualizedEvent } = await convergeTerminalState(client, {
      runId,
      sessionId: r.session_id,
      userId: user.id,
      state,
      storedTermination,
      usage,
      rounds,
      error,
      attempt: Number(q.rows[0].attempts),
      runQueueStatus: queueStatus,
      finalText,
      textualizedToolCall,
      rawToolCallMarker,
      log,
    });

    await client.query('COMMIT');
    // issue #502 D-4（审计 B-4）：缓冲的**收尾动作在 COMMIT 之后**（提交失败 ⇒ 一个字节都不改，
    // 不会留下「内存已收尾、库里没正文」的假象）。SSE 推的仍是**落库的那一份** payload。
    retirePartialBuffer(runId);
    // 浏览器侧 SSE 推送（终态 run_end 也必须实时可见）
    try {
      // issue #243：诊断事件与终态行**同一次**推送（顺序 = 落库顺序：先提示，再终态分隔条）。
      notifySessionEvents(r.session_id, [
        ...(textualizedEvent ? [textualizedEvent] : []),
        { seq: runEndSeq, ts: new Date().toISOString(), run_id: runId, type: 'run_end', payload: runEndPayload },
      ]);
    } catch { /* 尽力推送 */ }
    // issue #88/#322：run 终态后异步评估会话自动标题（fire-and-forget：不阻塞本响应，失败全降级，
    // 天然「每 run 至多评估一次」）。**生成者在 portal 自己**（输入 = 该 run 收尾的那段助手文本 +
    // 该会话属主 FDE 的活绑定）；经 session SSE hub 推 `session_updated` 让列表标题实时到达。
    // ⚠ **`config` 必须一路传下去（#322 真机取证）**：不传 ⇒ `title-llm.js` 退回默认网关地址
    // `http://127.0.0.1:4100`，而 **portal 容器里这个地址是 ECONNREFUSED**（数据面只能走
    // `LLM_GATEWAY_ADMIN_URL=http://station-litellm:4000`）⇒ 自动改名**永远静默降级到「首条消息截断」**，
    // 界面上看不出来（标题照样会变，只是从来不是模型起的）。与 §8.25「必须传 `ctx.llmGateway` 单例」同族。
    // 接线被判据钉住：`portal/test/session-auto-title-wiring.test.js`。
    try {
      scheduleAutoTitle(pool, { sessionId: r.session_id, runId, notify: notifySessionEvents, config });
    } catch { /* 评估调度失败不影响终态响应 */ }
    // #370：run 终态 ⇒ 试着投一条输入队列。放在 COMMIT 之后（`drainQueuedInputs` 会另开事务并
    // 锁 chat_sessions，同事务内调它就是自锁）；判定表在 queued-inputs.js 一处，五处终态共用。
    await drainQueueAfterRun(pool, runId, log);
    // issue #1303 T10：用户输入之后才轮到通知（顺序就是优先级）；本会话刚空、或本 run 是后台子
    // 而父会话正空闲 ⇒ 合一个 synthetic run 出去。失败不阻断终态响应（内部已降级）。
    await deliverSubagentNotificationsAfterRun(pool, runId, log);
    await audit(pool, { actorId: user.id, action: 'run.finish', target: runId, details: { state, queue_status: queueStatus } }).catch(() => {});
    // issue #646：M1 终态通知 / M9 完成审查——**提交终态之后**（不在事务里）尽力产生宏意图。
    // ⚠ **绝不阻塞终态收敛**：fire-and-forget（不 await）+ 全量 try/catch，通知/审查失败只 warn，
    //   绝不影响 run 自己的收尾（判据 4：派发抛异常 ⇒ 终态收敛照常完成）。未注入 hook ⇒ 静默跳过（判据 5）。
    // ⚠ hook 从**注入参数**优先、退回 `config.onMacroIntents`（同一 config 引用由 cli.js 经 setRunState 流到这里）。
    const macroHook = typeof onMacroIntents === 'function' ? onMacroIntents
      : (config && typeof config.onMacroIntents === 'function' ? config.onMacroIntents : null);
    let macroIntents = null;
    if (macroHook) {
      macroIntents = Promise.resolve()
        .then(() => emitTerminalMacroIntents(pool, {
          runId, sessionId: r.session_id, termination, onMacroIntents: macroHook, log,
        }))
        .catch((err) => log.warn?.(`[internal] 终态宏意图产生/派发异常（不影响 run 收尾）：${err?.message ?? err}`));
      // 不 await：U2 终态响应不等通知/审查（run-review 会起真 run，可能很慢）。
      // 内部已 catch ⇒ 绝不产生未处理拒绝；测试若需断言宏账/通知，await 这个返回的 promise 即可（确定性）。
    }
    return { state, queue_status: queueStatus, run_end_seq: runEndSeq, macroIntents };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// U3 事件批量上报
// ---------------------------------------------------------------------------

export async function postEvents(pool, { container, user, runId, claimToken, body }) {
  const events = body?.events;
  if (!Array.isArray(events) || events.length > MAX_EVENTS_PER_BATCH) {
    throw new InternalError(400, 'validation_failed', `events 必须为数组且 ≤ ${MAX_EVENTS_PER_BATCH}`, { details: { field: 'events' }, en: `events must be an array with at most ${MAX_EVENTS_PER_BATCH} items` });
  }
  if (body.batch_id !== undefined && (typeof body.batch_id !== 'string' || body.batch_id.length > 128)) {
    throw new InternalError(400, 'validation_failed', 'batch_id 非法', { details: { field: 'batch_id' }, en: 'invalid batch_id' });
  }
  const bytes = Buffer.byteLength(JSON.stringify(body.events ?? []), 'utf8');
  if (bytes > MAX_EVENTS_BYTES) {
    throw new InternalError(400, 'validation_failed', '事件批超过 256KB 上限', { en: 'the event batch exceeds the 256KB size limit' });
  }
  for (const ev of events) {
    if (!ev || typeof ev.type !== 'string' || !ev.type) {
      throw new InternalError(400, 'validation_failed', 'event.type 必填', { details: { field: 'events[].type' }, en: 'event.type is required' });
    }
    // issue #502 M-6③：**portal 自造的三类事件不许从 U3 上来**（审计第 3 条）。
    // 为什么这是 400 而不是「照单全收」：它们都是 portal 在终态/回收事务里**自己合成**的行
    //（`run_end` = 终态行本身，`attempt_killed` = 租约被抢，`partial_output` = 旧形态遗留的正文行），
    // 写它们的代码同时持有 `chat_sessions` 行锁与 `allocSeq`。容器再递一条同名事件进来就是
    // **第二把笔写同一个名字**：前端按 `type` 分派的分支（气泡/分隔线/历史合成项）会双份，
    // 而 `run_events_run_end_key`（部分唯一索引）会让第二行直接撞库——错误面从「界面双份」
    // 变成「整批 500」，后者更难查。闸在入口比事后兼容便宜（与 `sessions.js` 自造 seq 那一族教训同源）。
    if (PORTAL_RESERVED_EVENT_TYPES.has(ev.type)) {
      throw new InternalError(400, 'validation_failed', `${ev.type} 是 portal 自造的事件类型，容器不得上报`, {
        details: { field: 'events[].type', type: ev.type },
        en: `${ev.type} is a portal-generated event type and the container must not report it`,
      });
    }
    if (!validateEventPayload(ev.payload)) {
      throw new InternalError(400, 'validation_failed', 'event.payload 必须为对象', { details: { field: 'events[].payload' }, en: 'event.payload must be an object' });
    }
    if (!isValidClientEventId(runId, ev.client_event_id)) {
      throw new InternalError(400, 'validation_failed', 'client_event_id 格式非法（run_id:attempt:计数）', {
        details: { field: 'events[].client_event_id' },
        en: 'invalid client_event_id format (run_id:attempt:counter)',
      });
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const run = await client.query(
      `SELECT r.id, r.session_id, r.status, s.user_id
         FROM runs r JOIN chat_sessions s ON s.id = r.session_id
        WHERE r.id = $1 FOR UPDATE`,
      [runId],
    );
    const r = run.rows?.[0];
    if (!r) throw new InternalError(404, 'run_not_found', 'run not found');
    if (r.user_id !== user.id) throw new InternalError(403, 'run_ownership_mismatch', 'run does not belong to this container');
    if (isTerminal(r.status)) throw new InternalError(409, 'run_terminal', 'run already terminal');
    const q = await client.query(`SELECT claim_token FROM run_queue WHERE run_id = $1 AND lease_until > now()`, [runId]);
    if (!q.rows?.[0] || q.rows[0].claim_token !== claimToken) {
      throw new InternalError(409, 'lease_lost', 'claim token mismatch or lease expired (run reclaimed)');
    }

    let stored = 0;
    // issue #502 D-1（形态 M 不变）：stream 档（逐字碎片）**不入库、不 allocSeq**，但仍然转浏览器 SSE。
    // `stream_forwarded` 是 **additive** 计数（只数**真的被转发**的碎片），`stored` 的语义不变 = 真落库行数；
    // runner 侧只把它当 debug 日志读数（`runner/agentd.js:725`），协议形状零改动。
    let streamForwarded = 0;
    let seqFirst = null;
    let seqLast = null;
    // issue #502 M-6②（审计第 2 条）：**缓冲的变更必须排在 COMMIT 之后**。
    // 原来是在事务里直接 `partialOutputs.observe(...)`：一旦本事务后面「回滚」（租约没了 /
    // 写入报错 / COMMIT 失败），内存里已经累了一轮正文，而库里一行没有 ⇒ 补发侧会拿那段
    // 「内存有、库里无」的正文当真值发给浏览器，终态时还会把它写进 `run_end.partial_text`。
    // 做法：事务内只写**事务视图**（`stage()` 的副本），COMMIT 成功才并进真相；回滚 ⇒ 视图直接丢弃。
    const bufferTx = partialOutputs.stage();
    const committedEvents = []; // 提交后推浏览器侧 SSE（D7）
    for (const ev of events) {
      // issue #502 判据 2：**名单不在这张纸上**——哪些类型属于碎片档只问 `erix-agent` 的
      // `eventTierOf`/`EVENT_TIER_STREAM`（写入侧不得再手抄三个串）。命中的事件不 INSERT、不 allocSeq
      //（那 877,155 行就是这里没拦住），但**照旧转 SSE**：打字机是实时通路，
      // 不落库不等于不显示（`seq = null` ⇒ 帧不带 `id:`，不污染浏览器 Last-Event-ID，
      // 也不会把补发水位线推到一条不存在的行上）。
      if (eventTierOf(ev.type) === EVENT_TIER_STREAM) {
        // issue #502 M-6①（审计第 1 条）：**返回值要用起来**。
        // U3 是 at-least-once（`runner/agentd.js` 整批失败会 `unshift` 回去重发），而碎片不落库 ⇒
        // **库里没有判据可依**，唯一的判据就是缓冲里那份 `client_event_id` 计数。原来只调不用返回值
        // ⇒ 重投的碎片会被**再转一次 SSE**：打字机上看到的就是重复正文（#300 的头号坑），
        // 而它只出现在「提交失败但 portal 其实已收到」这类真实故障里，常规测试看不見。
        // 不转发 ≠ 不累加：`observe` 仍然记着它见过这个编号（否则去重本身会失效）。
        if (bufferTx.observe(runId, { ...ev, session_id: r.session_id })) {
          streamForwarded += 1;
          committedEvents.push({
            seq: null, ts: (ev.ts ?? new Date().toISOString()),
            run_id: runId, type: ev.type, payload: ev.payload ?? {},
          });
        }
        continue;
      }
      // issue #502 D-8（排在「delta 不落库」之后做，口径见 docs/api/portal.md §7.3）：
      // **只靠** `ON CONFLICT (run_id, client_event_id) DO NOTHING` 一条 SQL 幂等，不再先打一条
      // `SELECT 1` 预查。代价是**重投会白耗一个 seq**（跳号），而 §7.3 原来的「无空洞」口径
      // 本来就是「跳号合法、客户端不得拿它当重连判据」（#288/#292/#277 已三处先例），
      // `chat_sessions.last_seq` 仍单调。收益：每事件少一次 DB 往返（预查是真库上每条事件都要打的一枪）。
      const seq = await allocSeq(client, r.session_id);
      const ins = await client.query(
        `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
         VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now()))
         ON CONFLICT (run_id, client_event_id) DO NOTHING
         RETURNING id`,
        [runId, r.session_id, seq, ev.client_event_id, ev.type, JSON.stringify(ev.payload), ev.ts ?? null],
      );
      if (ins.rows.length > 0) {
        stored += 1;
        // issue #502 形态 M（口径②）：**`round_start` 是正文槽位的重置信号**，所以事实档里只有它
        // 需要嗂给缓冲（带它自己的 `seq` ⇒ 补发帧才能自证「我是哪一轮的」）。
        // 其余事实档与这个槽无关（碎片的累加不靠它们，旧 `uptoSeq` 语义已删）。
        if (ev.type === 'round_start') bufferTx.observe(runId, { ...ev, seq, session_id: r.session_id });
        // 审计第 2 条：**durable `round_end` 插入成功 ⇒ 关掉这一轮的正文槽**（与上面同一个「COMMIT
        // 才生效」通道，不在事务里直接改真相）。
        // 为什么承重：这一轮的正文从这一刻起 durable 在 `round_end.payload.final_text` 里，而历史投影
        // 读的是 **`round_end.final_text` 拼 `run_end.partial_text`**（`http.js#projectPartialOutputItems`）。
        // 槽不关，「`round_end` 之后、下一轮 `round_start` 之前」被 reaper / offboard / 取消终态化时，
        // `runEndPartialKeys` 会把**已完成那一轮**的正文再写一遍进 `partial_text` ⇒ 界面重复一轮。
        else if (ev.type === 'round_end') bufferTx.closeRound(runId);
        committedEvents.push({
          seq, ts: (ev.ts ?? new Date().toISOString()),
          run_id: runId, type: ev.type, payload: ev.payload ?? {},
        });
        if (seqFirst === null) seqFirst = seq;
        seqLast = seq;
      }
    }

    // tool_calls 行由 portal 在 U3 对 tool_use 事件幂等 upsert（portal.md §9.10）。
    // ⚠ **顺序是本处的硬前置**：`tool_use` 循环必须跑在下面的 `tool_result` 循环**之前**——
    // 同一批里两者常常共存（worker 的 tool_use 与 tool_result 可以同批上报，也可以 tool_result
    // 先到、tool_use 还在同一批里排在后面），而下面只 UPDATE 不 INSERT，行不存在就一枪打空。
    for (const ev of events) {
      if (ev.type !== 'tool_use') continue;
      await client.query(
        `INSERT INTO tool_calls (run_id, call_id, round, name, input)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (run_id, call_id) DO NOTHING`,
        [runId, ev.payload?.tool_call_id, Number(ev.payload?.round ?? 0) || 0, ev.payload?.name ?? '', JSON.stringify(ev.payload?.input ?? {})],
      );
    }

    // issue #283：把 tool_result 的耗时/结果摘要回填到 `tool_calls`（两列**早就在 baseline schema 里**，
    // `docs/api/portal.md` §9.4 与 schema 表注释都写着「后续 tool_result 按 (run_id, call_id) 更新
    // result_digest/duration_ms」，但代码里从来没有过这条 UPDATE ⇒ dev 真库 741 行两列全 NULL，
    // 而事件 payload 里 duration 是有值的。正是上游警告的「引擎发出 X ≠ 你的表里有 X」。
    //
    // 口径（为什么这么写）：
    //   * **UPDATE-only，不 INSERT**：行缺失（只有 tool_result、没见过对应 tool_use，或 call_id 对不上）
    //     ⇒ 更新 0 行、静默不补记，不为此引入 INSERT（tool_calls 行的身份由 tool_use 事件提供，
    //     round/name/input 这些必需列在 tool_result 里没有可靠来源）；
    //   * **幂等且不擦写**：`AND duration_ms IS NULL AND result_digest IS NULL` ⇒ 重复投递（U3 是
    //     at-least-once，整批重发是常态）与「后到的空值事件」都不会把已写的值改写成 NULL——
    //     语义是「首次观测即真相、先到先得」。选「两列同口径的单条 UPDATE」而不是逐列两个 UPDATE：
    //     一次工具调用只有一个 tool_result 事件（两列同源同时到），分列守卫换不来实际收益，却翻倍查询；
    //   * `duration_ms` 为 null 的事件照发不误（erix-agent 0.20.0 起真执行过的四种返回形态都会写
    //     `erix.durationMs`，仍无值的只剩「judge 拦截 / unsafe 重放被中止 / executor 未 settle 就被中止」
    //     三种状态，guide-0.20.0 §2）：「没有时长」在库里就是 NULL，**不写 0**。
    for (const ev of events) {
      if (ev.type !== 'tool_result') continue;
      const callId = ev.payload?.tool_call_id;
      if (typeof callId !== 'string' || callId === '') continue; // 无键可依：不猜、不报错
      await client.query(
        `UPDATE tool_calls
            SET duration_ms = $3, result_digest = $4
          WHERE run_id = $1 AND call_id = $2
            AND duration_ms IS NULL AND result_digest IS NULL`,
        [
          runId,
          callId,
          Number.isFinite(ev.payload?.duration_ms) ? ev.payload.duration_ms : null,
          typeof ev.payload?.result_digest === 'string' ? ev.payload.result_digest : null,
        ],
      );
    }

    await client.query('COMMIT');
    // issue #502 M-6②：缓冲的变更在 COMMIT **之后**才生效（见上面 `bufferTx` 的注）。
    // 它必须在推 SSE 之前：同一个事务的碎片帧发出去后，补发侧读到的必须就是那段正文。
    bufferTx.commit();
    // D7：事件先落 DB，再推浏览器侧 SSE（§5.1）。通知失败不影响 200（客户端靠 Last-Event-ID 补发）。
    try {
      if (committedEvents.length > 0) notifySessionEvents(r.session_id, committedEvents);
    } catch { /* 尽力推送 */ }
    return { stored, seq_first: seqFirst, seq_last: seqLast, stream_forwarded: streamForwarded };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// U4 heartbeat（租约续期 + stop 兜底 + 容器级 revoked）
// ---------------------------------------------------------------------------

export async function heartbeat(pool, { container, user, body, llmGateway = null, log = console }) {
  const runs = body?.runs ?? [];
  if (!Array.isArray(runs)) {
    throw new InternalError(400, 'validation_failed', 'runs 必须为数组', { details: { field: 'runs' }, en: 'runs must be an array' });
  }
  for (const r of runs) {
    if (!r || typeof r.run_id !== 'string' || !r.run_id) {
      throw new InternalError(400, 'validation_failed', 'runs[].run_id 必填', { en: 'runs[].run_id is required' });
    }
    if (typeof r.claim_token !== 'string' || !r.claim_token) {
      throw new InternalError(400, 'validation_failed', 'runs[].claim_token 必填', { en: 'runs[].claim_token is required' });
    }
  }

  await pool.query(
    `UPDATE containers
        SET last_heartbeat = now(),
            status = CASE WHEN status IN ('creating','stopped','exited') THEN 'running' ELSE status END,
            updated_at = now()
      WHERE id = $1`,
    [container.id],
  );

  // issue #404 结案：`agent_version` 从此是**构建产物**的落账点。body.agent_version 由 agentd 从
  // 镜像里烘的 build-info.json 读（runner/lib/build-info.js），不再是运维在 .env 里手写的静态值——
  // 那个值曾是 `0.1.32-088e41e`，而容器早就换过两版，且**重建也不会修正它**（重建路径写的还是同一个 env）。
  // 三条口径：
  //   - 空/缺/非字符串 ⇒ 不写（旧 agentd 或读不到版本时，保持上一次的真值，不拿 unknown 去覆盖）；
  //   - `IS DISTINCT FROM` ⇒ 同值不写，否则 15s 一次的心跳会把 `updated_at` 刷成噪音
  //     （"这行什么时候真变过"就是这个字段的全部价值）；
  //   - 截断到 64 ⇒ 与列宽一致，别让一个超长 tag 把心跳打成 500。
  const reported = typeof body?.agent_version === 'string' && body.agent_version.trim() !== ''
    ? body.agent_version.trim().slice(0, 64)
    : null;
  if (reported !== null) {
    await pool.query(
      `UPDATE containers
          SET agent_version = $2, updated_at = now()
        WHERE id = $1 AND agent_version IS DISTINCT FROM $2`,
      [container.id, reported],
    );
  }

  const now = new Date();
  const results = [];
  for (const r of runs) {
    const row = await pool.query(`SELECT claim_token, status, lease_until FROM run_queue WHERE run_id = $1`, [r.run_id]);
    const q = row.rows?.[0];
    if (!q) {
      results.push({ run_id: r.run_id, lease: 'lease_lost', reason: 'terminal' });
      continue;
    }
    if (q.claim_token !== r.claim_token) {
      const reason = q.status === 'claimed' ? 'reclaimed' : q.status === 'pending' ? 'released' : 'terminal';
      results.push({ run_id: r.run_id, lease: 'lease_lost', reason });
      continue;
    }
    // F1：token 匹配但租约已过期 → 不得续期，返回 lease_lost（agentd 应 re-claim）。
    if (!q.lease_until || new Date(q.lease_until).getTime() <= Date.now()) {
      results.push({ run_id: r.run_id, lease: 'lease_lost', reason: 'expired' });
      continue;
    }
    const renewed = await pool.query(
      `UPDATE run_queue SET lease_until = now() + interval '${LEASE_SECONDS} seconds'
        WHERE run_id = $1 AND claim_token = $2 AND lease_until > now() RETURNING lease_until`,
      [r.run_id, r.claim_token],
    );
    if (renewed.rows.length === 0) {
      results.push({ run_id: r.run_id, lease: 'lease_lost', reason: 'expired' });
      continue;
    }
    results.push({ run_id: r.run_id, lease: 'renewed', lease_until: renewed.rows?.[0]?.lease_until ?? null });
  }

  let stopRunIds = [];
  if (runs.length > 0) {
    const stop = await pool.query(
      `SELECT id FROM runs WHERE id = ANY($1::uuid[]) AND cancel_requested_at IS NOT NULL AND status = 'cancelling'`,
      [runs.map((r) => r.run_id)],
    );
    stopRunIds = stop.rows.map((r) => r.id);
  }

  // issue #117：心跳下行 LiteLLM model_name（数据面别名）；DB 槽位仍以 model_info.id 做绑定身份。
  // issue #289：投影含 api_key（对账要用它调 /key/update 扩白名单）；无 active binding → null（agentd 保持旧行为）。
  // llmGateway 为 null/缺省时完全跳过对账 ⇒ 调用方不接线时行为与 #289 之前逐字节相同（兼容面，勿删）。
  const models = await getFdeLlmHeartbeatModels(pool, user.id, { gateway: llmGateway });

  // 端口呈现优化·观测层 MVP（迁移 0022）：agentd /proc 采样的 `listeners` 落 port_observations。
  // 口径：缺字段（旧 agentd）⇒ 不碰观测；有字段 ⇒ 对该容器**整批替换**（未观测到的端口自然消失）。
  // **best-effort**：表缺失（新 agentd + 未跑 0022 的库）/权限问题一律吐警告，绝不影响心跳其余语义。
  await recordPortObservations(pool, { container, user, listeners: body?.listeners, log });

  // application-shelf 切片 8（§10.2）：清扫事件上行（agentd 无 DB，执法留痕经心跳转 audit_log）。
  // 选 audit_log 而非事件表：§3.6 的 platform_events 是后续切片、今日无表可落；执法事件本质是
  // 「平台在谁的容器里处置了谁的进程」的运维留痕，与 container.orphan_removed 同类，audit_log 已有
  // 覆盖闸与管理员读面（§10.2 未决项在此定标，将来事件表落地可归家）。best-effort：失败只警告。
  await recordSweepEvents(pool, { container, user, events: body?.sweep_events, log });

  // application-shelf 切片 8（§10.2）：claim 集合下行 —— agentd 无 DB 访问，claim 集只能经心跳载荷下发；
  // 每次心跳现查 = 「claims change 即刷新」的最简实现。**best-effort**：表缺失（0081 未合入）/读失败
  // ⇒ port_claims=null ⇒ agentd 按「claim 集合缺失」处理 ⇒ 只告警不杀（§10.2 红线，宁告不误杀）。
  let portClaims = null;
  try {
    portClaims = await listHeartbeatPortClaims(pool, { fdeId: user.id });
  } catch (err) {
    log.warn?.(`[internal] port_claims 下行失败（按缺失处理：清扫只告警不杀）：${err?.code || err?.message}`);
  }
  return { now: now.toISOString(), stop_run_ids: stopRunIds, revoked: false, runs: results, models, port_claims: portClaims };
}

/** 心跳 `listeners` 的消毒（容器上报 = 半可信输入）：非法条目丢弃、字符串截断、封顶；非数组 ⇒ null（=「未上报」，与「上报了但都非法」的空数组区分）。 */
export const PORT_OBSERVATION_MAX = 64;
export function sanitizeListeners(raw) {
  if (!Array.isArray(raw)) return null;
  const str = (v, max) => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, max) : null);
  const out = [];
  for (const item of raw.slice(0, PORT_OBSERVATION_MAX)) {
    if (!item || typeof item !== 'object') continue;
    const port = Number(item.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const pid = Number.isInteger(item.pid) && item.pid > 0 ? item.pid : null;
    let startedAt = null;
    if (typeof item.started_at === 'string' || typeof item.started_at === 'number') {
      const d = new Date(item.started_at);
      if (!Number.isNaN(d.getTime())) startedAt = d.toISOString();
    }
    out.push({
      port,
      pid,
      cwd: str(item.cwd, 512),
      cmd: str(item.cmd, 200),
      branch: str(item.branch, 128),
      startedAt,
    });
  }
  return out;
}

async function recordPortObservations(pool, { container, user, listeners, log = console }) {
  const rows = sanitizeListeners(listeners);
  if (rows === null) return;
  try {
    // #361：先拿旧板面，写完比集合——只在占用**翻转**时触发重刷 ports.json（in_use 咨询位），
    // 不跟 15s 心跳节拍全量物化。比较必须在 DELETE 前读，DELETE+INSERT 本身无条件幂等照写。
    let prevPorts = null;
    try {
      const prev = await pool.query(`SELECT port FROM port_observations WHERE container_id = $1`, [container.id]);
      prevPorts = new Set(prev.rows.map((r) => Number(r.port)));
    } catch {
      // 旧板面读不到 ⇒ 保守当作翻转，刷一次
    }
    await pool.query(`DELETE FROM port_observations WHERE container_id = $1`, [container.id]);
    for (const r of rows) {
      await pool.query(
        `INSERT INTO port_observations (fde_id, container_id, port, pid, cwd, cmd, branch, proc_started_at, observed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
         ON CONFLICT (container_id, port) DO UPDATE
           SET fde_id = EXCLUDED.fde_id, pid = EXCLUDED.pid, cwd = EXCLUDED.cwd,
               cmd = EXCLUDED.cmd, branch = EXCLUDED.branch,
               proc_started_at = EXCLUDED.proc_started_at, observed_at = now()`,
        [user.id, container.id, r.port, r.pid, r.cwd, r.cmd, r.branch, r.startedAt],
      );
    }
    const nowPorts = new Set(rows.map((r) => r.port));
    const flipped = prevPorts === null
      || prevPorts.size !== nowPorts.size
      || [...prevPorts].some((p) => !nowPorts.has(p));
    if (flipped) {
      // 单独兜底：刷文件是咨询位更新，失败不得把整块观测写入标成失败。
      try {
        await enqueueMaterializeChange(pool, { fdeId: user.id, op: 'upsert' });
      } catch (err) {
        log.warn?.(`[internal] in_use 翻转触发重刷入队失败（咨询位，忽略）：${err?.code || err?.message}`);
      }
    }
  } catch (err) {
    log.warn?.(`[internal] port_observations 写入失败（观测层，心跳继续）：${err?.code || err?.message}`);
  }
}

/**
 * 心跳上行 `sweep_events` 落 audit_log（application-shelf 切片 8，§10.2 未决项取 audit_log，理由见
 * heartbeat() 内注释）。actor=NULL（系统动作，照 container.orphan_removed 同族）；target 只记
 * `fde:<id>:<port>` 形状。消毒（sanitizeSweepEvents）在前、逐条 best-effort：审计写失败只警告，
 * 不阻断其余事件与心跳语义（观测/执法留痕层都不许把心跳打成 500）。
 * ⚠ `details.fde` 取 **container** 上的 `fde_name`（PR #1381 评审 S3：`user` 对象没有 fde_name，
 *   旧写法 `user?.fde_name` 恒 null）；`container.fde_name` 在某些注入下是会抛的 getter（同 ticket
 *   组装处的既有注释），访问留在 try 内。
 */
async function recordSweepEvents(pool, { container, user, events, log = console }) {
  const rows = sanitizeSweepEvents(events);
  if (rows.length === 0) return;
  const SWEEP_AUDIT_ACTION = {
    killed: ACTIONS.INTERNAL_PORT_SWEEP_KILLED,
    warn: ACTIONS.INTERNAL_PORT_SWEEP_WARNED,
  };
  for (const ev of rows) {
    try {
      // fde_name 只在 container 上（S3）；抛 getter ⇒ 进 catch 只警告，不致心跳 500。
      const fdeName = typeof container?.fde_name === 'string' ? container.fde_name : null;
      await audit(pool, {
        actorId: null,
        action: SWEEP_AUDIT_ACTION[ev.event],
        target: `fde:${user?.id ?? ''}:${ev.port}`,
        details: {
          fde: fdeName,
          port: ev.port,
          listen_addr: ev.listen_addr,
          pid: ev.pid,
          cwd: ev.cwd,
          cmd: ev.cmd,
          reason: ev.reason,
          signals: ev.signals,
          at: ev.at,
        },
      });
    } catch (err) {
      log.warn?.(`[internal] sweep 事件落审计失败（留痕层，心跳继续）：${err?.code || err?.message}`);
    }
  }
}

// ---------------------------------------------------------------------------
// U5/U6/U7 transcript rounds
// ---------------------------------------------------------------------------

export async function putRound(pool, { container, user, runId, round, claimToken, body }) {
  if (!Number.isInteger(round) || round < 0) {
    throw new InternalError(400, 'validation_failed', 'round 必须为非负整数', { en: 'round must be a non-negative integer' });
  }
  const dedupKey = body?.dedupKey;
  if (typeof dedupKey !== 'string' || dedupKey.length === 0 || dedupKey.length > 256) {
    throw new InternalError(400, 'validation_failed', 'dedupKey 必填且 ≤256 字符', { en: 'dedupKey is required and ≤256 characters' });
  }
  const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
  if (bytes > MAX_ROUND_BYTES) {
    throw new InternalError(400, 'validation_failed', `round 请求体超过 ${MAX_ROUND_BYTES} 字节上限`, { en: `the round request body exceeds the ${MAX_ROUND_BYTES}-byte limit` }); // #371-B/#677：文案报真值；原 env 覆盖已删（假旋钮从未接进 compose），排障改 `transcript-limits.js` 的常量（旧文案写死「1MB」）
  }

  const run = await fetchRun(pool, runId, user.id);
  if (isTerminal(run.status)) throw new InternalError(409, 'run_terminal', 'run already terminal');
  await assertClaimToken(pool, runId, claimToken);

  const record = body;
  const folded = body.folded === true;
  const messages = Array.isArray(body.messages) ? body.messages : [];
  // #195：runner 不发 body.foldedPayload（引擎把原文写在 record.foldedPayload）→ 回退提取，派生列才名副其实
  const foldedPayload = body.foldedPayload
    ?? (Array.isArray(record?.foldedPayload) ? record.foldedPayload : null);

  const inserted = await pool.query(
    `INSERT INTO transcript_rounds (run_id, round, record, folded, messages, folded_payload)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (run_id, round) DO NOTHING
     RETURNING id`,
    [runId, round, JSON.stringify(record), folded, JSON.stringify(messages), foldedPayload ? JSON.stringify(foldedPayload) : null],
  );
  if (inserted.rows.length > 0) return { inserted: true };

  const existing = await pool.query(`SELECT record, folded FROM transcript_rounds WHERE run_id = $1 AND round = $2`, [runId, round]);
  const ex = existing.rows?.[0];
  if (!ex) return { inserted: true }; // 理论上不可达（并发已由 ON CONFLICT 序列化）

  if (ex.record?.dedupKey !== dedupKey) {
    throw new InternalError(409, 'round_conflict', '同 round 已存在且 dedupKey 不同', { details: { round }, en: 'the same round already exists with a different dedupKey' });
  }
  // #333 M2：轮记录的幂等/冲突判据 = **payload 指纹**（共用件 `./transcript-payload.js`，口径与
  // 上游 `erix-agent/src/store/transcript-dedup.js` 逐字对齐）：只剔**顶层**
  // `dedupKey`/`roundKey`/`round`/`ts`（它们就是 key 本身 / 写盘派生 / 墙钟）；嵌套层的 `ts`、
  // 数组顺序、宿主自有字段照旧算内容。旧判据 `canonicalHash(整条 record)` 把顶层 ts/round 也算
  // 进哈希 ⇒ 引擎崩溃重跑形状必被伪报成冲突（长注释见 putSessionRound 处）。
  if (samePayload(ex.record, record)) {
    return { inserted: false }; // 幂等命中
  }
  // fold 更新：同 dedupKey、folded false→true 视为合法 UPDATE（runner §9.3）。
  if (folded && ex.folded === false) {
    await pool.query(
      `UPDATE transcript_rounds SET record = $3, folded = true, messages = $4, folded_payload = $5
        WHERE run_id = $1 AND round = $2`,
      [runId, round, JSON.stringify(record), JSON.stringify(messages), foldedPayload ? JSON.stringify(foldedPayload) : null],
    );
    return { inserted: true };
  }
  // 真冲突：零新错误码——依旧 409 `round_conflict`，只把两份指纹与差异顶层字段附进 details
  // （错误信封对未知键透传，旧容器不读也不挂）。
  throw new InternalError(409, 'round_conflict', '同 round 已存在且 body 不同', {
    details: { round, dedupKey, ...dedupConflictDetails(ex.record, record) },
    en: 'the same round already exists with a different body',
  });
}

// issue #337：**故意不折**——run 作用域 legacy 端点；0.23 起新数据只写 session 作用域行
// （`run_id` 恒 NULL）⇒ 消息行根本不在本端点的命中集里，折了也是空转。
// issue #338：**同样的「只带 round 的游标」缺陷故意不在这里改**。理由——本端点只有
// **版本错配**可达（0.23+ runner 走 session 端点；`agentd` 仅在 `ctx.sessionId == null`，即旧 portal
// 回退分支才打这里），且它的行空间是 `(run_id, round)`，`UNIQUE (run_id, round)` 从 0006 起就
// 保证同 round 一行 ⇒ 「页边界切在一轮肚子里」在结构上不存在。改它 = 改一个测不到的端点、
// 把游标契约分叉成两种，纯负收益。
export async function getTranscript(pool, { container, user, runId, claimToken, limit = 10000, cursor = null }) {
  const run = await fetchRun(pool, runId, user.id);
  if (!isTerminal(run.status)) await assertClaimToken(pool, runId, claimToken);

  const lim = Math.min(Math.max(1, Number(limit) || 10000), 10000);
  const cur = cursor == null ? -1 : Number(cursor);
  // 0.16.0 同 round 保序：按持久化追加序列（append_seq，迁移 0016）排序，不再依赖执行计划/扫描顺序。
  const res = await pool.query(
    `SELECT round, record FROM transcript_rounds
      WHERE run_id = $1 AND round > $2
      ORDER BY round ASC, append_seq ASC LIMIT $3`,
    [runId, cur, lim],
  );
  const records = res.rows.map((r) => ({ round: Number(r.round), ...r.record }));
  const nextCursor = records.length > 0 ? records[records.length - 1].round : null;
  return { records, next_cursor: nextCursor };
}

// issue #337：**故意不折**——同 `getTranscript`（run 作用域，session 行 `run_id` 为 NULL 不在命中集里）。
// `LIMIT 2000` 是**按行**截断，且截断口径另记 #338，本单不动。
export async function recallTranscript(pool, { container, user, runId, claimToken, fromRound = 0, toRound = null, pattern }) {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 256) {
    throw new InternalError(400, 'validation_failed', 'pattern 必填且 ≤256 字符', { en: 'pattern is required and ≤256 characters' });
  }
  if (!Number.isInteger(fromRound) || fromRound < 0) {
    throw new InternalError(400, 'validation_failed', 'from_round 必须为非负整数', { en: 'from_round must be a non-negative integer' });
  }
  if (toRound !== null && toRound !== undefined && (!Number.isInteger(toRound) || toRound < fromRound)) {
    throw new InternalError(400, 'validation_failed', 'to_round 必须 ≥ from_round', { en: 'to_round must be ≥ from_round' });
  }
  const run = await fetchRun(pool, runId, user.id);
  if (!isTerminal(run.status)) await assertClaimToken(pool, runId, claimToken);

  const to = toRound == null ? 2147483647 : toRound;
  const res = await pool.query(
    // 0.16.0 同 round 保序：命中集与 LIMIT 2000 截断必须可复现 → 按持久化追加序
    // （append_seq，迁移 0016，恒非空）补序，同 getTranscript / getSessionTranscript 口径。
    `SELECT round, record, folded_payload FROM transcript_rounds
      WHERE run_id = $1 AND round BETWEEN $2 AND $3
      ORDER BY round ASC, append_seq ASC LIMIT 2000`,
    [runId, fromRound, to],
  );
  const hits = [];
  let matchedRounds = 0;
  for (const row of res.rows) {
    const text = collectRoundText(row);
    if (text.includes(pattern)) {
      hits.push(text);
      matchedRounds += 1;
      if (hits.join('\n').length >= 1024 * 1024) break;
    }
  }
  const text = hits.join('\n');
  const truncated = hits.join('\n').length >= 1024 * 1024 || res.rows.length >= 2000;
  return { text, truncated, matched_rounds: matchedRounds };
}

// issue #337：**故意不折**——`record.messages` 分支自 block 化起就是死的（0.22 实测也是 `len=0`：
// `content` 是 block 数组，`typeof m.content === 'string'` 恒假）；0.23 只是把它彻底变空 ⇒ 无新增损失。
function collectRoundText(row) {
  const parts = [];
  const msgs = row.record?.messages;
  if (Array.isArray(msgs)) {
    for (const m of msgs) if (typeof m?.content === 'string') parts.push(m.content);
  }
  // #195：折叠原文挂在 record.foldedPayload（Message[]，content 可为 string）——一并纳入 recall 检索面。
  const foldedMsgs = row.record?.foldedPayload;
  if (Array.isArray(foldedMsgs)) {
    for (const m of foldedMsgs) if (typeof m?.content === 'string') parts.push(m.content);
  }
  if (row.folded_payload && typeof row.folded_payload === 'object') {
    parts.push(JSON.stringify(row.folded_payload));
  }
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// U8/U9 checkpoint（已退役，issue #640）
//
// erix-agent 0.33.0（上游 #838 S2，本站 #530）不再读写 run snapshot ⇒ `putCheckpoint` /
// `getLatestCheckpoint` / `putSessionCheckpoint` / `getSessionLatestCheckpoint` 四个函数、
// 四个 `/checkpoint*` 端点、agentd 的四条转发与那张快照表（迁移 `0041` DROP）同批删除。
// 旧 agentd 若还在打这些路径，拿到的是 **404 `not_found`**（见 http.js 的分支注释）。
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// session-scoped transcript（issue #81 P2，docs/design/conversation-state.md §4.1）
//
// transcript key = sessionId（引擎 runToolLoop 的 store key）；宿主（worker）以
// dedupKey=`<key>:input:<messageId>` 预写入用户消息后 resume=true，跨 run 在同一会话键上累积。
// 与 run 作用域端点（U5–U9）并存：旧 runner 继续走旧端点，互不干扰（迁移 0006）。
// （旧 run 作用域的 `/runs/:runId/runstate*` 与这里的 `/transcript/:key/runstate*` 已同批随
//   issue #1347 切片 B 退役，不再是并存面的一部分。）
// 鉴权三层：① per-container token（authenticateContainer，http.js 统一）；
// ② session 属主校验（fetchSession）；③ writer run  fencing——请求必带 `?run_id=<writer runId>`
// query 参数 + X-Claim-Token 头：writer run 必须属于该 session 且持有当前有效租约
// （assertClaimToken）。终态后 queue 行释放 claim_token → 一切写自动 409 lease_lost，
// 无需额外终态 barrier（与 run 作用域读端点「终态放宽」不同：session 读写都发生在
// 活跃租约窗口内，portal 侧不提供终态后 session 读）。
// ---------------------------------------------------------------------------

const MAX_TRANSCRIPT_KEY_LEN = 128;

async function fetchSession(pool, key, userId) {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_TRANSCRIPT_KEY_LEN) {
    throw new InternalError(400, 'validation_failed', 'transcript key 必填且 ≤128 字符', { details: { field: 'key' }, en: 'transcript key is required and ≤128 characters' });
  }
  const res = await pool.query(`SELECT id, user_id FROM chat_sessions WHERE id = $1`, [key]);
  const row = res.rows?.[0];
  if (!row) throw new InternalError(404, 'session_not_found', 'session not found');
  if (row.user_id !== userId) {
    throw new InternalError(403, 'session_ownership_mismatch', 'session does not belong to this container');
  }
  return row;
}

/** writer run 校验：真 runId 必带；必须存在、属主一致、且属于该 transcript 的 session。 */
async function fetchWriterRun(pool, runId, userId, key) {
  const run = await fetchRun(pool, runId, userId);
  if (run.session_id !== key) {
    throw new InternalError(400, 'transcript_key_mismatch', 'writer run does not belong to this transcript session', {
      details: { key, run_id: runId },
    });
  }
  return run;
}

/** session transcript 写入（宿主预写 + 引擎轮记录）。行唯一性 = (transcript_key, dedup_key)——
 *  CLI 模式下行号可复用（宿主预写行与上一轮引擎记录同行号），dedupKey 才是幂等判据（迁移 0006）。
 *
 *  0.16.0 同 round 共存：同一 round 下**不同 dedup_key** 的记录合法共存（不再 409）——CLI 行号复用
 *  + 引擎 `:resume` 补跑重落盘都会同轮多行；读侧按 append_seq 还原追加序（迁移 0016，
 *  getSessionTranscript 的 ORDER BY round, append_seq）。
 *  并发幂等方案：由部分唯一索引 `transcript_rounds_session_dedup_uidx`
 *  （(transcript_key, dedup_key) WHERE transcript_key IS NOT NULL，迁移 0006）+ 本语句的
 *  `ON CONFLICT (transcript_key, dedup_key) DO NOTHING` 保证——并发同 dedupKey 重放只会命中一条，
 *  不会因「先查后插」的检查-插入竞态产生重复 user 消息（崩溃重跑红线）；同 dedupKey 不同 body
 *  才 409 round_conflict（真冲突），folded false→true 仍走 UPDATE。 */
export async function putSessionRound(pool, { container, user, key, round, claimToken, writerRunId, body }) {
  if (!Number.isInteger(round) || round < 0) {
    throw new InternalError(400, 'validation_failed', 'round 必须为非负整数', { en: 'round must be a non-negative integer' });
  }
  const dedupKey = body?.dedupKey;
  if (typeof dedupKey !== 'string' || dedupKey.length === 0 || dedupKey.length > 256) {
    throw new InternalError(400, 'validation_failed', 'dedupKey 必填且 ≤256 字符', { en: 'dedupKey is required and ≤256 characters' });
  }
  const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
  if (bytes > MAX_ROUND_BYTES) {
    throw new InternalError(400, 'validation_failed', `round 请求体超过 ${MAX_ROUND_BYTES} 字节上限`, { en: `the round request body exceeds the ${MAX_ROUND_BYTES}-byte limit` }); // #371-B/#677：文案报真值；原 env 覆盖已删（假旋钮从未接进 compose），排障改 `transcript-limits.js` 的常量（旧文案写死「1MB」）
  }

  await fetchSession(pool, key, user.id);
  await fetchWriterRun(pool, writerRunId, user.id, key);
  await assertClaimToken(pool, writerRunId, claimToken);

  const record = body;
  const folded = body.folded === true;
  const messages = Array.isArray(body.messages) ? body.messages : [];
  // #195：runner 不发 body.foldedPayload（引擎把原文写在 record.foldedPayload）→ 回退提取，派生列才名副其实
  const foldedPayload = body.foldedPayload
    ?? (Array.isArray(record?.foldedPayload) ? record.foldedPayload : null);

  const inserted = await pool.query(
    `INSERT INTO transcript_rounds (run_id, transcript_key, dedup_key, round, record, folded, messages, folded_payload)
     VALUES (NULL, $1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (transcript_key, dedup_key) WHERE transcript_key IS NOT NULL DO NOTHING
     RETURNING id`,
    [key, dedupKey, round, JSON.stringify(record), folded, JSON.stringify(messages), foldedPayload ? JSON.stringify(foldedPayload) : null],
  );
  if (inserted.rows.length > 0) return { inserted: true };

  const existing = await pool.query(
    `SELECT record, folded FROM transcript_rounds WHERE transcript_key = $1 AND dedup_key = $2`,
    [key, dedupKey],
  );
  const ex = existing.rows?.[0];
  if (!ex) return { inserted: true }; // 理论上不可达（并发已由 ON CONFLICT 序列化）

  // #333 M2（本单最高危的一条）：**引擎轮记录走的就是本端点**（runner `makeStore().appendRound`
  // → agentd → `PUT /transcript/:key/rounds/:round`），幂等/冲突判据与 U5 putRound 共用同一个件
  // （`./transcript-payload.js`）：**只剔顶层** `dedupKey`/`roundKey`/`round`/`ts`。
  // 0.22 引擎新写的三类补充行（`…:control:<slot>` / `…:fold:<fp>` / `…:ttl:<fp>`，
  // `orchestrator.js:2123`/`:2145`）每次写都带 `ts: new Date()` ⇒ resume 重放同一个 dedupKey
  // 必然拿到新 ts（宿主预写行的 `round` 同理，它取 store 现有最大 round）；旧「整条 record 哈希」
  // 判据下本站回 `409 round_conflict`，而 `runner/lib/store.js` 对非 2xx **既不分流也不给可重试
  // 信号**（全文 grep 不到任何 409 / round_conflict 分支）⇒ 引擎按持久化失败处理，终局
  // `persistence_failed`。⇒ 同一把尺：**同 key + 同 payload（按上述排除口径）= 幂等 2xx ack**，
  // **真 payload 差异 = 仍 409 `round_conflict`（零新错误码）**。不发这一半可以，发一半不行。
  if (samePayload(ex.record, record)) {
    return { inserted: false }; // 幂等命中（崩溃重跑红线：绝不产生重复 user 消息）
  }
  // fold 更新：同 dedupKey、folded false→true 视为合法 UPDATE（同 run 作用域 U5 语义）。
  if (folded && ex.folded === false) {
    await pool.query(
      `UPDATE transcript_rounds SET record = $3, folded = true, messages = $4, folded_payload = $5
        WHERE transcript_key = $1 AND dedup_key = $2`,
      [key, dedupKey, JSON.stringify(record), JSON.stringify(messages), foldedPayload ? JSON.stringify(foldedPayload) : null],
    );
    return { inserted: true };
  }
  // 真冲突：同 U5——零新错误码（仍 409 `round_conflict`，details 多带两份指纹 + 差异顶层字段）。
  throw new InternalError(409, 'round_conflict', '同 dedupKey 已存在且 body 不同', {
    details: { dedupKey, ...dedupConflictDetails(ex.record, record) },
    en: 'the same dedupKey already exists with a different body',
  });
}

/**
 * 合并后账本行的**游标身份**：`"<round>:<append_seq>"`。那个二元组在合并结果里**唯一**
 * （两张表与轮通道共用同一条全局序列，迁移 0016/0076），但合并后的行序**不是**
 * `(round, append_seq)` 单调（插值口径会把崩溃轮的正文行插到低轮号的宿主边界行之前）
 * ⇒ 游标只作行身份，不再当全序断点（issue #1347 评审 #1350 finding 1）。行上没有 `append_seq` ⇒ `null`。
 */
function ledgerRowCursor(row) {
  const seq = row?.append_seq;
  if (seq === undefined || seq === null || seq === '') return null;
  const round = Number(row?.round);
  if (!Number.isSafeInteger(round)) return null;
  return `${round}:${String(seq)}`;
}

/**
 * 在**合并后的有序账本**上切一页（评审 #1350 finding 1：合并不在 SQL 里做，分页就在 JS 里做）。
 *
 * `cursor` 是上次返回的最后一行的行身份：命中 ⇒ 从它的下一行起切 `limit` 行；游标行已不在账本里
 * （被折叠收走 / 并发事务回滚）⇒ 按**合并后的顺序**找第一条 `append_seq` 严格大于游标 seq 的行
 * （BigInt 比较；不再退回 `(round, append_seq)` keyset —— 合并顺序不是该序单调），
 * 找不到就是空页 ⇒ `next_cursor: null` ⇒ 调用方（`runner/agentd.js` 的翻页循环）照旧终止。
 * 终止性与旧实现同构：只要本页取了行就给游标（允许一轮跨页），空页才 null。
 */
function paginateLedgerRows(rows, { limit, cursor }) {
  const lim = Math.max(1, Number(limit) || 1);
  let start = 0;
  if (cursor !== undefined && cursor !== null) {
    const needle = String(cursor);
    const found = rows.findIndex((row) => ledgerRowCursor(row) === needle);
    if (found >= 0) {
      start = found + 1;
    } else {
      // 游标行已不在账本里（折叠收走 / 并发回滚）：**按合并后的顺序**找第一条 append_seq 严格大于
      // 游标 seq 的行（append_seq 是全局写序，字符串/BigInt 比较，防 >2^53 精度折叠）。不再退回
      // `(round, seq)` 的 keyset 比较——合并后的顺序不是 `(round, append_seq)` 单调（复审 finding 1）。
      const [, curSeq] = needle.split(':');
      const after = rows.findIndex((row) => {
        const seq = row?.append_seq;
        if (seq === undefined || seq === null || seq === '') return false;
        const cmp = compareAppendSeq(seq, curSeq);
        return cmp !== null && cmp > 0;
      });
      start = after < 0 ? rows.length : after;
    }
  }
  const page = rows.slice(start, start + lim);
  const last = page[page.length - 1];
  return { page, nextCursor: page.length === 0 ? null : ledgerRowCursor(last) };
}

/** session transcript 全量读取（load 分页）。
 *
 *  **行序 = `readLedgerRows` 的合并口径**（评审 #1350 finding 1，BLOCKING 那条的修法）：轮通道 +
 *  messages 通道在 JS 侧走**同一份**合并（`transcript-channels.js#mergeChannelRows`，逐字照上游 0.44
 *  `mergeMessageChannelRows` 的**插值**口径）⇒ 崩溃轮的正文行落在宿主 `round:0` 的 `:input:` /
 *  `:settle:` / cancel 行**之前**，引擎不会把尾部悬空 `tool_use` 当成要重跑的调用。旧实现在这里用一条
 *  `UNION ALL … ORDER BY round, append_seq` 定序：那是「按号排序」，在崩溃窗口里与上游不一致（宿主
 *  随后补写的低轮号宿主行会排到崩溃轮正文之前）。现在引擎 `load()` / `loadRawRows()` 与本端点是
 *  **同一本账、同一个序**（#501 那条不变式的第三个消费者）。
 *
 *  同一份合并顺带修掉投影的两处偏差（评审 finding 3）：SQL 里的 `jsonb_strip_nulls` 会**递归**剥掉
 *  `message` 内嵌的 null（上游 `materializeMessageChannelRow` 只在**顶层**按有无可选键决定写不写键、
 *  正文逐字存），`ts` / `origin` 缺席不写键现在由 JS 物化件保证 ⇒ 与上游逐字同形。
 *
 *  **容量口径（#338 更正）**：`limit` 的量纲是**行**，不是轮——0.23 账本一轮是多行（1 条载体
 *  `:engine:round:<n>` + 1 条 assistant `:msg:<n>:0` + 每个工具调用 1 条 `:msg:`），实测约 2–3.3 行/轮
 *  ⇒ 一页 10000 行 ≈ 3000–5000 轮（旧注释写「10000 轮」高估了 2–3 倍）。
 *
 *  **游标（#338 → 评审 #1350 finding 1）**：仍是不透明串 `"<round>:<append_seq>"`（http.js 的
 *  `^[0-9]+:[0-9]+$` 校验与 `runner/agentd.js` 的翻页循环都不动），但语义从「全序断点」改成**行身份**
 *  ——合并后的顺序不是 `(round, append_seq)` 单调，而该二元组在合并结果里仍唯一 ⇒ 拿它定位上次返回的
 *  最后一行再往后切（`paginateLedgerRows`）。允许一轮跨页，绝不跳行、绝不重行。
 *
 *  issue #337：**故意不折**——这是引擎 resume 取上下文的面，引擎自己会 `foldLedgerMessages`
 *  （`resume-manager.js`），站内再折是多余一遍。 */
export async function getSessionTranscript(pool, { container, user, key, claimToken, writerRunId, limit = 10000, cursor = null }) {
  await fetchSession(pool, key, user.id);
  await fetchWriterRun(pool, writerRunId, user.id, key);
  await assertClaimToken(pool, writerRunId, claimToken);

  const lim = Math.min(Math.max(1, Number(limit) || 10000), 10000);
  // issue #346：引擎 resume 取上文的**真路径**就是本端点（runner 在 FDE 容器里经 `agentd` 打过来，
  // 不经过站内 store 适配器）⇒ 被取消的那句输入必须在这里就滤掉，否则下一个 run 会把它当待办重做。
  // 谓词、行→record 映射与跨通道合并**都不在这里重写**：整条读面就是 `transcript-store.js#readLedgerRows`
  // （含 #346 的取消谓词与迁移 0016 的 `append_seq` 定序）⇒ 两个读面从此同一本账。
  // events 通道**不进**这里：契约明写「event 行绝不污染其余通道」。
  // 评审 #1350 复审新增 should-fix：轮通道与 messages 通道是两条 SELECT；直接打 pool 是两次 autocommit
  // ⇒ 并发写会让这次读看到「混合快照」（轮行是旧的、消息行是新的）。拿一条连接、在同一个
  // REPEATABLE READ 只读事务里读两条腿 ⇒ 单一快照；无 `connect()` 的假库/事务内 client 退回直接读
  // （调用方本身已在事务里，或测试假库不需要快照语义）。
  let ledger;
  if (typeof pool?.connect === 'function') {
    const client = await pool.connect();
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      ledger = await readLedgerRows(client, key);
      await client.query('COMMIT');
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* best effort */ }
      throw err;
    } finally {
      client.release?.();
    }
  } else {
    ledger = await readLedgerRows(pool, key);
  }
  const { page, nextCursor } = paginateLedgerRows(ledger, { limit: lim, cursor });
  // `append_seq` 是分页内部列（以**非可枚举**属性挂在行上），绝不进返回集（0.23 契约：宿主/引擎可见的
  // record 形状不变）；游标在剥号之前算完（`paginateLedgerRows` 里）。
  return { records: page, next_cursor: nextCursor };
}

// ---------------------------------------------------------------------------
// events / messages 两条必需通道（issue #1347 切片 A，erix-agent 0.42–0.44）。
//
// fencing 三件套与轮通道逐字同款（`fetchSession` + `fetchWriterRun` + `assertClaimToken`）；
// 守卫/幂等/SQL 全在 `./transcript-channels.js`（与进程内适配器 `transcript-store.js` 同一把尺，
// 不在这里重写）。形状非法 ⇒ 400 `validation_failed`（引擎侧对应的是 `appendMessage`/`appendEvent`
// 抛 `TypeError`：同一道闸的两个面，判定内容同源）；同键异载荷 ⇒ 409，**零新错误码**：沿用载荷
// 冲突码 `dedup_payload_conflict` 本身（与恢复行那格的处置同口径——那格另起了
// `recovery_row_conflict`，本格不必再造一个只在本机存在的码）。
// ---------------------------------------------------------------------------

/** 通道写入的共同前置：fencing + 体积上限（与轮记录同一个 `MAX_ROUND_BYTES`）。 */
async function assertChannelWriteFencing(pool, { container, user, key, claimToken, writerRunId, body, field }) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new InternalError(400, 'validation_failed', `${field} 必须是对象`, { en: `${field} must be an object` });
  }
  const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
  if (bytes > MAX_ROUND_BYTES) {
    throw new InternalError(400, 'validation_failed', `${field} 请求体超过 ${MAX_ROUND_BYTES} 字节上限`, { en: `${field} request body exceeds the ${MAX_ROUND_BYTES}-byte limit` });
  }
  await fetchSession(pool, key, user.id);
  await fetchWriterRun(pool, writerRunId, user.id, key);
  await assertClaimToken(pool, writerRunId, claimToken);
}

/** 把通道件抛出的载荷冲突翻成 HTTP 面（details 带 key + 两份指纹 + 差异顶层字段）。 */
function channelConflictError(err) {
  if (err?.code !== DEDUP_CONFLICT_CODE) throw err;
  throw new InternalError(409, DEDUP_CONFLICT_CODE,
    `同幂等键已存在且载荷不同（${err.key ?? ''}）`, {
      details: {
        key: err.key ?? null,
        existingFingerprint: err.existingFingerprint ?? null,
        incomingFingerprint: err.incomingFingerprint ?? null,
        differingFields: err.differingFields ?? [],
      },
      en: 'the same idempotency key already exists with a different payload',
    });
}

/** `PUT /api/internal/transcript/:key/messages`：写一条 messages 通道行（幂等键 `(round, seq)`，
 *  `extId` 是第二唯一键）。同键同载荷 ⇒ `{inserted:false}`；同键异载荷 ⇒ 409。 */
export async function putSessionMessage(pool, { container, user, key, claimToken, writerRunId, body }) {
  await assertChannelWriteFencing(pool, { container, user, key, claimToken, writerRunId, body, field: 'message row' });
  const problem = messageRowWriteProblem(body);
  if (problem) {
    throw new InternalError(400, 'validation_failed', `appendMessage: ${problem}`, {
      details: { reason: problem },
      en: `appendMessage: ${problem}`,
    });
  }
  let result;
  try {
    result = await insertMessageRow(pool, { runId: writerRunId, key, row: body });
  } catch (err) {
    return channelConflictError(err);
  }
  if (result.conflict) return channelConflictError(result.conflict);
  return { inserted: result.inserted === true };
}

/** `GET /api/internal/transcript/:key/messages`：只回 messages 通道的行，按 `append_seq` 升序。 */
export async function getSessionMessages(pool, { container, user, key, claimToken, writerRunId }) {
  await fetchSession(pool, key, user.id);
  await fetchWriterRun(pool, writerRunId, user.id, key);
  await assertClaimToken(pool, writerRunId, claimToken);
  const rows = await selectMessageRows(pool, { key });
  return { rows };
}

/** `PUT /api/internal/transcript/:key/events`：写一条 events 通道行（幂等键 `eventKey`）。 */
export async function putSessionEvent(pool, { container, user, key, claimToken, writerRunId, body }) {
  await assertChannelWriteFencing(pool, { container, user, key, claimToken, writerRunId, body, field: 'event row' });
  const problem = eventRowWriteProblem(body);
  if (problem) {
    throw new InternalError(400, 'validation_failed', `appendEvent: ${problem}`, {
      details: { reason: problem },
      en: `appendEvent: ${problem}`,
    });
  }
  let result;
  try {
    result = await insertEventRow(pool, { runId: writerRunId, key, event: body });
  } catch (err) {
    return channelConflictError(err);
  }
  if (result.conflict) return channelConflictError(result.conflict);
  return { inserted: result.inserted === true };
}

/** `GET /api/internal/transcript/:key/events`：只回 events 通道的行，按 `append_seq` 升序。 */
export async function getSessionEvents(pool, { container, user, key, claimToken, writerRunId }) {
  await fetchSession(pool, key, user.id);
  await fetchWriterRun(pool, writerRunId, user.id, key);
  await assertClaimToken(pool, writerRunId, claimToken);
  const rows = await selectEventRows(pool, { key });
  return { rows };
}

/**
 * `PUT /api/internal/transcript/:key/folds`：写一条折叠行（erix-agent 0.44 折叠通道，可选能力）。
 * 与 messages/events 不同：`seq` 由 store 分配 ⇒ **返回落账整行**（含分配 `seq`），不是 `{inserted}`
 *（对齐上游 `appendFold`）。`seq` 分配是乐观重试（唯一键兜底 + 重读，无 advisory 锁）；本端点仍自管
 * 一条事务连接（BEGIN/COMMIT/ROLLBACK），让重试读到的通道状态与写入同一事务边界。
 * 非法形状 ⇒ 400 `validation_failed`；轮记录读不动 ⇒ fail-closed 5xx（上层可重试，不扮 409）。
 */
export async function putSessionFold(pool, { container, user, key, claimToken, writerRunId, body }) {
  await assertChannelWriteFencing(pool, { container, user, key, claimToken, writerRunId, body, field: 'fold row' });
  const problem = foldRowWriteProblem(body);
  if (problem) {
    throw new InternalError(400, 'validation_failed', `appendFold: ${problem}`, {
      details: { reason: problem },
      en: `appendFold: ${problem}`,
    });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = await insertFoldRow(client, { runId: writerRunId, key, fold: body });
    await client.query('COMMIT');
    return row; // 落账整行（12 列，含 store 分配的 seq）
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* 忽略回滚失败，原错上招 */ }
    throw err;
  } finally {
    client.release();
  }
}

/** `GET /api/internal/transcript/:key/folds`：只回 folds 通道的行，按 `seq` 升序；空 = `{rows:[]}`，不 204。 */
export async function getSessionFolds(pool, { container, user, key, claimToken, writerRunId }) {
  await fetchSession(pool, key, user.id);
  await fetchWriterRun(pool, writerRunId, user.id, key);
  await assertClaimToken(pool, writerRunId, claimToken);
  const rows = await selectFoldRows(pool, { key });
  return { rows };
}

// session 引擎 run-state（`/transcript/:key/runstate*`）——已退役，issue #1347 切片 B
//
// erix-agent 0.42（上游 #1261 阶段 2-d 把 run-state 四方法从契约面移出）起引擎不再读写 run-state
// 快照与状态通道 ⇒ `runStateStatusRecord` / `saveSessionRunState` / `loadSessionRunState` /
// `loadSessionRunStateStatus` 四个函数、三条 session 端点（PUT/GET `/transcript/:key/runstate`、
// GET `/transcript/:key/runstate/status`）、agentd 的四条 store case 与 `chat_sessions.engine_run_state`
// / `engine_run_state_status` 两列（迁移 `0077` DROP）同批删除。
// 旧 agentd 若还在打这些路径，拿到的是 **404 `not_found`**（见 http.js 的分支注释）。
// **保留**：run 生命周期 U2 `setRunState`（`PUT /runs/:id/state`，markRunning / 终态）——那是 runs.status
// 的唯一权威写入口，不是 store 快照。

// ---------------------------------------------------------------------------
// session 账本恢复行（issue #500，erix-agent 0.33.0 可选能力面；迁移 0036）
// ---------------------------------------------------------------------------
//
// 三个端点 = 引擎那三个可选方法的 portal 面（GET 列表 / PUT 追加 / DELETE 清空）。**鉴权三层与其余
// S 系列端点逐字一致**（`fetchSession` 属主 + `fetchWriterRun` 归属 + `assertClaimToken` 租约），
// 因为恢复行**只有 session 语义**：引擎的 `runId` 在本站就是 transcript key = sessionId，
// writer fencing 走 `?run_id=` + `X-Claim-Token`，终态后 queue 释放 claim_token ⇒ 写自动 409 `lease_lost`。
//
// 幂等/冲突判据**不另造一把尺**：SQL 与判据全部走 `./transcript-store.js` 的 `createRecoveryRowStore`
// （与轮记录同一个 `transcript-payload.js` 指纹）。这里只把它抛的 `dedup_payload_conflict` 翻成 HTTP 面。
//
// ⚠ 错误分类红线（本站与引擎之间最重要的一条）：**只有「同 dedupKey 异 payload」才是真冲突**（
// `409 recovery_row_conflict`，不可重试 ⇒ 引擎按持久化失败收场，语义正确）；**其他任何失败都不许
// 扮成 409**，必须让未捕获的 5xx 原样上招 ⇒ agentd 把 5xx 标可重试、**而读方法不进展无限重试**
// （见 `runner/agentd.js` 的 `RECOVERY_READ_MAX_RETRIES`），否则「读坏了」会被重试成永久卡死，
// 引擎那个 `recovery_rows_unreadable` 终局根本不会发生。

/**
 * 恢复行写入端点的体积闸。契约钉的是「恢复行**永不载正文**」（`messages: []` 恒空），但
 * `tool-result-unledgered` 带一份 `toolResult`、`partial-text` 带**整段己未收敛的正文**
（不截断、不封顶，契约会跟着文本长）⇒ 闸要给得下那两者，但**不许拿轮记录的 1 MiB 当默认值**：
 * 恢复行的正文上限与轮记录不同源。取 512 KiB（今天本站不开 `partialPersistence` ⇒ 实际只走
 * `tool-executed`，一两条百字节）：真撞上就是上游开了开关，比预期早一个量级报信，而不是静默丢证据。
 */
const MAX_RECOVERY_ROW_BYTES = 512 * 1024;

/**
 * 列宽与轮记录同口径：`dedup_key` 必填且 ≤255（迁移 0036 的 CHECK）。
 * 与 `putSessionRound` 那个「≤256」不同——那边列上没 CHECK，本站新表把上限写进了 DB，
 * 就得上这里当场 400（而不是让 PG 抛 23514 然被当成 5xx 无限重试）。
 */
const RECOVERY_DEDUP_KEY_MAX_LEN = 255;

/** 恢复行 record 的入参校验（只校「能不能进这张表」，形状守卫归引擎读侧）。 */
function assertRecoveryRowBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new InternalError(400, 'validation_failed', '恢复行 record 必须为对象', { details: { field: 'record' }, en: 'the recovery row record must be an object' });
  }
  if (body.kind !== 'recovery') {
    // `kind` 是唯一判别键（引擎 `isRecoveryRow`）；不认识的行本站**不收**，而不是收了污染这张表。
    throw new InternalError(400, 'validation_failed', 'record.kind 必须为 "recovery"', {
      details: { field: 'kind', received: typeof body.kind === 'string' ? body.kind : typeof body.kind },
      en: 'record.kind must be "recovery"',
    });
  }
  const dedupKey = body.dedupKey;
  if (typeof dedupKey !== 'string' || dedupKey.length === 0 || dedupKey.length > RECOVERY_DEDUP_KEY_MAX_LEN) {
    throw new InternalError(400, 'validation_failed',
      `record.dedupKey 必填且 ≤${RECOVERY_DEDUP_KEY_MAX_LEN} 字符（引擎算好，宿主不重算）`,
      { details: { field: 'dedupKey' }, en: `record.dedupKey is required and ≤${RECOVERY_DEDUP_KEY_MAX_LEN} characters (computed by the engine; the host does not recompute it)` });
  }
  if (!Number.isSafeInteger(body.round) || body.round < 0) {
    throw new InternalError(400, 'validation_failed', 'record.round 必须为非负安全整数', {
      details: { field: 'round', received: String(body.round) },
      en: 'record.round must be a non-negative safe integer',
    });
  }
  const bytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
  if (bytes > MAX_RECOVERY_ROW_BYTES) {
    throw new InternalError(400, 'validation_failed',
      `恢复行请求体超过 ${MAX_RECOVERY_ROW_BYTES} 字节上限`, { details: { bytes, limit: MAX_RECOVERY_ROW_BYTES }, en: `the recovery row request body exceeds the ${MAX_RECOVERY_ROW_BYTES}-byte limit` });
  }
}

/** `GET /transcript/:key/recovery-rows` = 引擎 `listRecoveryRows`。空 = `[]`（**不是** 204）。 */
export async function listSessionRecoveryRows(pool, { container, user, key, claimToken, writerRunId }) {
  await fetchSession(pool, key, user.id);
  await fetchWriterRun(pool, writerRunId, user.id, key);
  await assertClaimToken(pool, writerRunId, claimToken);

  const rows = await createRecoveryRowStore(pool).listRecoveryRows(key);
  return { rows };
}

/** `PUT /transcript/:key/recovery-rows` = 引擎 `appendRecoveryRow`。`{added:true}` 写入 / `{added:false}` 幂等跳过。 */
export async function appendSessionRecoveryRow(pool, { container, user, key, claimToken, writerRunId, body }) {
  assertRecoveryRowBody(body);

  await fetchSession(pool, key, user.id);
  await fetchWriterRun(pool, writerRunId, user.id, key);
  await assertClaimToken(pool, writerRunId, claimToken);

  try {
    const added = await createRecoveryRowStore(pool).appendRecoveryRow(key, body);
    return { added };
  } catch (err) {
    // 同 key 异 payload = 真冲突 ⇒ 409（agentd 一律不重试 409，引擎按持久化失败收场，**不覆盖**既有行）。
    // 其他错误（包括形状不合的 `transcript recovery row rejected`）**原样上招**：它们不是冲突，
    // 扮成 409 就是把「宿主 bug」伪装成「幂等竞争」，排障时会追错方向。
    if (err?.code === DEDUP_CONFLICT_CODE) {
      throw new InternalError(409, 'recovery_row_conflict',
        `同 dedupKey 已存在且 payload 不同（${err.key ?? ''}）`, {
          en: `the same dedupKey already exists with a different payload (${err.key ?? ''})`,
          details: {
            dedupKey: err.key ?? null,
            existingFingerprint: err.existingFingerprint ?? null,
            incomingFingerprint: err.incomingFingerprint ?? null,
            differingFields: err.differingFields ?? [],
          },
        });
    }
    throw err;
  }
}

/** `DELETE /transcript/:key/recovery-rows` = 引擎 `clearRecoveryRows`。`{cleared:true}` 删了至少一行 / `false` 本来就没有。 */
export async function clearSessionRecoveryRows(pool, { container, user, key, claimToken, writerRunId }) {
  await fetchSession(pool, key, user.id);
  await fetchWriterRun(pool, writerRunId, user.id, key);
  await assertClaimToken(pool, writerRunId, claimToken);

  const cleared = await createRecoveryRowStore(pool).clearRecoveryRows(key);
  return { cleared };
}

// ---------------------------------------------------------------------------
// runstate（run 作用域，`/runs/:runId/runstate*`）——已退役，issue #1347 切片 B
//
// 与 session 侧同一批：`saveRunState` / `loadRunState` / `loadRunStateStatus` 三个函数与三条端点
// （PUT/GET `/runs/:runId/runstate`、GET `/runs/:runId/runstate/status`）已删，旧 agentd 打过来拿
// **404 `not_found`**（见 http.js 的分支注释）。
// ⚠ **`runs.run_state` / `runs.run_state_status` 两列本身不删**：前者仍是宿主给 run 递旋钮的载体
//   （`host_max_rounds` / `host_review_only` / `host_coach`，见上方 claim ticket 的 `run_state ->>` 与
//   `coach-loop.js` 的合并写）；后者随引擎侧写入者消失而不再有人写，留待后续单（本单只 DROP
//   `chat_sessions.engine_run_state` / `engine_run_state_status`）。
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// U10/U11 approvals
// ---------------------------------------------------------------------------

export async function createApproval(pool, { container, user, runId, claimToken, body }) {
  const toolCallId = body?.tool_call_id;
  const name = body?.name;
  if (typeof toolCallId !== 'string' || !toolCallId || typeof name !== 'string' || !name) {
    throw new InternalError(400, 'validation_failed', 'tool_call_id 与 name 必填', { en: 'tool_call_id and name are required' });
  }
  const run = await fetchRun(pool, runId, user.id);
  if (isTerminal(run.status)) throw new InternalError(409, 'run_terminal', 'run already terminal');
  await assertClaimToken(pool, runId, claimToken);

  const tc = await pool.query(`SELECT 1 FROM tool_calls WHERE run_id = $1 AND call_id = $2`, [runId, toolCallId]);
  if (!tc.rows?.[0]) {
    throw new InternalError(400, 'validation_failed', 'tool_call_id 无对应 tool_calls 行', { en: 'there is no tool_calls row for the given tool_call_id' });
  }

  const ins = await pool.query(
    `INSERT INTO approvals (run_id, tool_call_id, status) VALUES ($1, $2, 'pending')
     ON CONFLICT (run_id, tool_call_id) DO NOTHING RETURNING id`,
    [runId, toolCallId],
  );
  if (ins.rows.length > 0) {
    await audit(pool, { actorId: user.id, action: 'approval.create', target: ins.rows[0].id, details: { run_id: runId, tool_call_id: toolCallId } }).catch(() => {});
    return { status: 201, approval_id: ins.rows[0].id };
  }
  const existing = await pool.query(`SELECT id FROM approvals WHERE run_id = $1 AND tool_call_id = $2`, [runId, toolCallId]);
  return { status: 200, approval_id: existing.rows[0].id };
}

export async function getApproval(pool, { container, user, approvalId, claimToken }) {
  const res = await pool.query(
    `SELECT a.id, a.status, a.decided_by, a.decided_at, a.expired_at, a.note, a.run_id, u.login AS decided_by_login
       FROM approvals a
       LEFT JOIN users u ON u.id = a.decided_by
      WHERE a.id = $1`,
    [approvalId],
  );
  const row = res.rows?.[0];
  if (!row) throw new InternalError(404, 'approval_not_found', 'approval not found');
  const run = await fetchRun(pool, row.run_id, user.id);
  if (!isTerminal(run.status)) await assertClaimToken(pool, row.run_id, claimToken);

  const out = { status: row.status };
  if (row.status === 'approved' || row.status === 'denied') {
    out.decided_by = row.decided_by_login;
    out.decided_at = row.decided_at;
    out.note = row.note ?? undefined;
  }
  if (row.status === 'expired') out.expired_at = row.expired_at;
  return out;
}

// ---------------------------------------------------------------------------
// U12 release（主动放弃已领任务）
// ---------------------------------------------------------------------------

/**
 * issue #288（缺陷 B）：release 现在可以附带「本次 attempt 是怎么死的」。
 *
 * 背景：requeue 分支此前**只改 `run_queue` + 写 `audit_log`**，不追任何 `run_events` ⇒
 * 用户侧只看到同一个工具卡片亮 3 次，最后拿到的是一句没有原因的 `attempts exhausted`。
 * 现在 agentd 上报 `killed_by` / `silent_ms`，portal 在 **requeue 分支同事务**追一条
 * `attempt_killed` 事件（幂等键见下）。
 *
 * 口径：
 * - `killed_by` 只认 `watchdog`（执行期静默被 F6 看门狗杀）与 `crash`（worker 非预期退出）；
 *   非法/缺省 ⇒ 视为「无 kill 报告」（**不报错、不写事件**）——旧 agentd 与「压根没起 worker」
 *   的 release（`fork_failed` / `prepare_cwd_failed` / `run_data_failed`）全部落在这里。
 * - `silent_ms` / `next_retry_in_ms`：**有则出现，没有就不写键**（绝不拿 0 冒充「有」）。
 */
const KILL_REPORT_VALUES = new Set(['watchdog', 'crash']);

function parseKillReport(body) {
  const killedBy = KILL_REPORT_VALUES.has(body?.killed_by) ? body.killed_by : null;
  const nonNeg = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
  return {
    killedBy,
    silentMs: nonNeg(body?.silent_ms),
    nextRetryInMs: nonNeg(body?.next_retry_in_ms),
  };
}

export async function releaseRun(pool, { container, user, runId, claimToken, body }) {
  const reason = body?.reason;
  if (typeof reason !== 'string' || reason.length === 0 || reason.length > 64) {
    throw new InternalError(400, 'validation_failed', 'reason 必填且 ≤64 字符', { en: 'reason is required and ≤64 characters' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const runRow = await client.query(
      `SELECT r.id, r.session_id, r.status, s.user_id
         FROM runs r JOIN chat_sessions s ON s.id = r.session_id
        WHERE r.id = $1 FOR UPDATE`,
      [runId],
    );
    const r = runRow.rows?.[0];
    if (!r) throw new InternalError(404, 'run_not_found', 'run not found');
    if (r.user_id !== user.id) throw new InternalError(403, 'run_ownership_mismatch', 'run does not belong to this container');

    const q = await client.query(
      `SELECT status, attempts, max_attempts, claim_token, lease_until FROM run_queue WHERE run_id = $1 FOR UPDATE`,
      [runId],
    );
    const qrow = q.rows?.[0];
    if (!qrow) throw new InternalError(404, 'run_not_found', 'run not found');
    if (qrow.claim_token !== claimToken) {
      throw new InternalError(409, 'lease_lost', 'claim token mismatch (run reclaimed)');
    }

    // F5：幂等重放——claim_token 匹配但已非 claimed（首次 release 已收敛）→ 返回首次结果。
    if (qrow.status !== 'claimed') {
      const replay = replayReleaseResult(qrow.status, r.status, qrow);
      await client.query('COMMIT');
      return { run_id: runId, ...replay };
    }

    // F1：租约 fencing——仍 claimed 但租约过期 → 409 lease_lost（不处理）。
    if (!qrow.lease_until || new Date(qrow.lease_until).getTime() <= Date.now()) {
      throw new InternalError(409, 'lease_lost', 'lease expired');
    }
    if (isTerminal(r.status)) throw new InternalError(409, 'run_terminal', 'run already terminal');

    let outcome;
    let runStatus;
    let queueStatus;
    let committedRunEnd = null; // 提交后推浏览器侧 SSE（aborted/max_attempts 的合成 run_end）
    // issue #288：requeue 分支的合成事件也要实时推 SSE（刷新后靠历史回放，两者可见性必须一致）。
    let committedAttemptKilled = null;
    // 注意：release 后保留 claim_token（供幂等重放识别），fencing 由 lease_until 清空保证（旧 token 无法续租/写）。
    if (qrow.status === 'cancelled' || r.status === 'cancelling') {
      await client.query(`UPDATE run_queue SET status='cancelled', owner_container_id=NULL, lease_until=NULL, claimed_at=NULL WHERE run_id=$1`, [runId]);
      await client.query(`UPDATE runs SET status='finished', termination='{"reason":"aborted"}'::jsonb, ended_at=now() WHERE id=$1`, [runId]);
      // BLOCKER-2（PR #1403）：本分支同样把 run 终态化（`finished` + `aborted`），不回写 release 就会把
      // release 永久留在 `pending_precheck`。`runner/agentd.js#releaseAndRequeue()` 在 worker 崩溃 /
      // `prepare_cwd_failed` / `run_data_failed` 时就走这条（与下面耗尽分支同一条死路：第 3 次 attempts
      // 耗尽 ⇒ 队列行已 `done` ⇒ reaper 也扫不到）。`aborted` 不在「正常收尾」集 ⇒ fail-closed 回写
      // `precheck_failed`（与 reaper 分支 ① 同一口径、同一入口，不抄第二份逻辑）。
      await settlePrecheckOutcome(client, { runId, state: 'finished', storedTermination: { reason: 'aborted' }, reviewerUserId: r.user_id ?? null });
      await recordSubagentTerminalNotification(client, runId); // #1303 T10：同一事务落通知（release 取消支）
      outcome = 'cancelled';
      runStatus = 'finished';
      queueStatus = 'cancelled';
      const runEndSeq = await allocSeq(client, r.session_id);
      let runEndPayload = { termination: { reason: 'aborted' }, usage: { input_tokens: 0, output_tokens: 0 }, rounds: 0, attempt: Number(qrow.attempts) };
      // issue #502 D-3（形态 M）：用户主动「停止」就是这条路径 ⇒ **半截正文全靠这里并进 `run_end`**。
      // 本分支从不写 assistant 锚点（worker 没报过终态 ⇒ `messages` 里零助手行），
      // 所 `hasAssistantAnchor` 取默认的 false；**缓冲本身到 COMMIT 之后才收尾**（审计 B-4）。
      runEndPayload = withPartialRunEnd(runId, runEndPayload);
      await client.query(
        `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
         VALUES ($1, $2, $3, $4, 'run_end', $5, now())
         ON CONFLICT (run_id, client_event_id) DO NOTHING`,
        [runId, r.session_id, runEndSeq, `${runId}:final:run_end`, JSON.stringify(runEndPayload)],
      );
      committedRunEnd = { session_id: r.session_id, seq: runEndSeq, payload: runEndPayload };
    } else if (Number(qrow.attempts) < Number(qrow.max_attempts)) {
      // A5（决策者 2026-10-08 选 B：实现随文档）：attempt 级失败**不回写 runs.status、不回跳**。
      // requeue 只回 `run_queue`（→ pending），`runs.status` 保持实际值（worker 崩溃时通常 running）；
      // §9.6 U2 转换表的 `running→queued` 仍为非法，release 不再绕过它。
      // 回写不承重：认领 SQL（tryClaim，见 :218）按 `r.status IN ('queued','running')` + queue `pending`/租约过期过滤，
      // 故崩溃后停在 running 照样能被重领（attempts < max_attempts + 租约过期即可），不漏消息；
      // 消息安全靠「同事务写 transcript + 插 run_queue」（P3 红线），与 run 状态无关。
      await client.query(`UPDATE run_queue SET status='pending', owner_container_id=NULL, lease_until=NULL, claimed_at=NULL WHERE run_id=$1`, [runId]);
      outcome = 'requeued';
      runStatus = r.status; // 反映真实 runs.status（不再回写）：requeue 后仍为 running/queued，不回跳
      queueStatus = 'pending';

      // issue #288（缺陷 B）：把「这一 attempt 是怎么死的」对用户说清楚——**同事务**追一条
      // `attempt_killed`（与下面的合成 `run_end` 同机制：`client_event_id` + `ON CONFLICT DO NOTHING`，
      // 先例 #277）。at-least-once：agentd 重试 release 同一条上报不会写两条。
      const kill = parseKillReport(body);
      if (kill.killedBy) {
        const killPayload = {
          attempt: Number(qrow.attempts),
          max_attempts: Number(qrow.max_attempts),
          reason,
          killed_by: kill.killedBy,
        };
        if (kill.silentMs !== null) killPayload.silent_ms = kill.silentMs;
        if (kill.nextRetryInMs !== null) killPayload.next_retry_in_ms = kill.nextRetryInMs;
        const killSeq = await allocSeq(client, r.session_id);
        const killIns = await client.query(
          `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
           VALUES ($1, $2, $3, $4, 'attempt_killed', $5, now())
           ON CONFLICT (run_id, client_event_id) DO NOTHING
           RETURNING id`,
          [runId, r.session_id, killSeq, `${runId}:attempt-killed:${Number(qrow.attempts)}`, JSON.stringify(killPayload)],
        );
        // 没真插入行（at-least-once 重放）就不推 SSE，否则同一个 attempt 在界面上出两条重试行。
        // 代价：重放的那一次白烧一个 seq——§5.1 的实现注记里事件流单独看本来就有合法空洞，
        // 前端也明确**不得**拿「seq 跳号」当重连判据（#277 的合成 run_end 同此形态）。
        if (killIns.rows.length > 0) {
          committedAttemptKilled = { session_id: r.session_id, seq: killSeq, payload: killPayload };
        }
      }
    } else {
      await client.query(`UPDATE run_queue SET status='done', owner_container_id=NULL, lease_until=NULL, claimed_at=NULL WHERE run_id=$1`, [runId]);
      await client.query(
        `UPDATE runs SET status='failed', error='{"code":"max_attempts_exceeded","message":"attempts exhausted","retryable":false}'::jsonb, ended_at=now() WHERE id=$1`,
        [runId],
      );
      // BLOCKER-2（PR #1403）：attempts 耗尽（`run_queue='done'` + `runs.status='failed'`）也是**终态腿**。
      // 不接回写 ⇒ 评审 run 耗完额度后 release 永追在 `pending_precheck`、`precheck_note` 空、无 issue，
      // 且队列行已 `done` ⇒ reaper 的租约过期扫描根本不命中它（#1403 评审点名的永久卡死）。
      await settlePrecheckOutcome(client, {
        runId, state: 'failed', storedTermination: null,
        error: { code: 'max_attempts_exceeded', message: 'attempts exhausted', retryable: false },
        reviewerUserId: r.user_id ?? null,
      });
      await recordSubagentTerminalNotification(client, runId); // #1303 T10：同一事务落通知（release 额度耗尽支）
      outcome = 'failed_max_attempts';
      runStatus = 'failed';
      queueStatus = 'done';
      const runEndSeq = await allocSeq(client, r.session_id);
      let runEndPayload = { termination: null, usage: { input_tokens: 0, output_tokens: 0 }, rounds: 0, attempt: Number(qrow.attempts),
        error: { code: 'max_attempts_exceeded', message: 'attempts exhausted', retryable: false } };
      // issue #288：**additive 增补**——`error.code` 永远是 `max_attempts_exceeded`（既有契约不得改），
      // 额外把最后一次 kill 的原因附在旁边，免用户去猜「为什么没理由就失败了」。有则出现，没有不写键。
      const lastKill = parseKillReport(body);
      if (lastKill.killedBy) {
        runEndPayload.last_reason = reason;
        if (lastKill.silentMs !== null) runEndPayload.last_silent_ms = lastKill.silentMs;
      }
      // issue #502 D-3（形态 M）：重试耗尽也是终态 ⇒ 同样并上那半截正文（本分支同样无锚点）。
      runEndPayload = withPartialRunEnd(runId, runEndPayload);
      await client.query(
        `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
         VALUES ($1, $2, $3, $4, 'run_end', $5, now())
         ON CONFLICT (run_id, client_event_id) DO NOTHING`,
        [runId, r.session_id, runEndSeq, `${runId}:final:run_end`, JSON.stringify(runEndPayload)],
      );
      committedRunEnd = { session_id: r.session_id, seq: runEndSeq, payload: runEndPayload };
    }

    await client.query('COMMIT');
    // issue #502 M-6②：只有真写了终态行的那两支才收尾缓冲（requeue 那一支 run 还活着，
    // 正文要留给下一个 attempt），且一律在 COMMIT **之后**。
    if (committedRunEnd) retirePartialBuffer(runId);
    try {
      if (committedRunEnd) notifySessionEvents(committedRunEnd.session_id, [{ seq: committedRunEnd.seq, ts: new Date().toISOString(), run_id: runId, type: 'run_end', payload: committedRunEnd.payload }]);
      // #370：这一支写了终态（cancelled / attempts 耗尽）⇒ 试着投一条输入队列。
      // 只在真的写了 run_end 时投：requeue 那一支 run 还活着，投了会撞「同会话同时两个活跃 run」。
      // ⚠ 不传 log：`releaseRun` / `reapExpiredRuns` 的作用域里没有 `log` 这个绑定
      // （只有 `finishRun` 新加了），传了就是 ReferenceError——而它被 best-effort 的 try 包着，
      // 表现会是「出队静默不发生」，比崩更难查。用默认 console。
      if (committedRunEnd) await drainQueueAfterRun(pool, runId);
      if (committedRunEnd) await deliverSubagentNotificationsAfterRun(pool, runId); // #1303 T10：用户输入之后才轮到通知
      // issue #288：`attempt_killed` 与合成 `run_end` 同级：落库后实时推一把，与刷新后的历史回放同形状。
      if (committedAttemptKilled) notifySessionEvents(committedAttemptKilled.session_id, [{ seq: committedAttemptKilled.seq, ts: new Date().toISOString(), run_id: runId, type: 'attempt_killed', payload: committedAttemptKilled.payload }]);
    } catch { /* 尽力推送 */ }
    await audit(pool, { actorId: user.id, action: 'run.release', target: runId, details: { reason, outcome } }).catch(() => {});
    return {
      run_id: runId,
      run_status: runStatus,
      queue_status: queueStatus,
      attempts: Number(qrow.attempts),
      max_attempts: Number(qrow.max_attempts),
      outcome,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** F5：由 queue 状态重建首次 release 的结果（幂等重放）。 */
function replayReleaseResult(queueStatus, runStatus, qrow) {
  const attempts = Number(qrow.attempts);
  const maxAttempts = Number(qrow.max_attempts);
  if (queueStatus === 'cancelled') {
    return { run_status: 'finished', queue_status: 'cancelled', attempts, max_attempts: maxAttempts, outcome: 'cancelled' };
  }
  if (queueStatus === 'done') {
    return { run_status: 'failed', queue_status: 'done', attempts, max_attempts: maxAttempts, outcome: 'failed_max_attempts' };
  }
  return { run_status: runStatus ?? 'queued', queue_status: 'pending', attempts, max_attempts: maxAttempts, outcome: 'requeued' };
}

// ---------------------------------------------------------------------------
// run 租约 reaper（runner §6.4/§12；schema.sql §8 注释）
// ---------------------------------------------------------------------------

// issue #520：reaper 的 sleep 从「模块内裸 `setTimeout`」改成了注入的 `sleepCancellable`
// （默认值来自 `loop-timing.js`）。旧的 `sleepReaper(ms)` 因此删掉了：留着它就是一个
// 「看代码就知道不可中断」的噪声，而不可中断正是 #506 评审③拦过的坑。
// 节拍（`REAPER_INTERVAL_MS`）本身没动，理由见 `startReaperLoop` 上面的注释。

// issue #292：reaper 形态的 `attempt_killed` 固定字段（口径 docs/api/portal.md §5.3 第 14 类）。
// - `killed_by: 'crash'`：reaper 只看得见「租约没人续」，**无从区分** F6 看门狗判死与真崩（上报者已死，
//   没有报告）⇒ 保守取 `crash`（「worker 非预期退出」是这里唯一诚实的说法），不冒认 `watchdog`。
// - `reason: 'lease_expired'`：`reason` 是开放值（§9.11 无枚举白名单，前端未知值退化到原文），不新造错误码。
// - **不写 `silent_ms`**：它的语义是「最后一次 IPC 上报后的静默时长」，只有活着的 agentd 报得出来；
//   reaper 拿不到这个数 ⇒ 整个键不出现（写 0 或自造「距上次心跳的估算」都是伪装，#288 已定口径）。
// - **不写 `next_retry_in_ms`**：reaper 之后靠 claim 的即时认领，没有自己定的退避时长。
const REAPER_KILL_REASON = 'lease_expired';
const REAPER_KILL_BY = 'crash';

/**
 * 单次 reaper 扫描：把 lease_until 过期的 claimed 行按矩阵收敛。
 *   ① cancelling（用户已 stop 但容器死）→ queue cancelled + runs finished（aborted，A2）；
 *   ② attempts >= max_attempts → queue done + runs failed(max_attempts_exceeded)（A1 耗尽）；
 *   ③ attempts < max_attempts → 回 pending（attempts 不变，claim 时已 +1）；**runs.status 不变**（#207 选 A，A5 口径，与 U12 release 对齐）。
 * 终态分支（①/②）同事务合成 run_end（F3 口径，runner §7.6）。
 *
 * issue #292（#288 缺陷 B 的缺口）：**租约过期**才是最常见的真崩溃形状（agentd 自己被杀 / 容器被
 * `docker kill` / OOM / 网络断 ⇒ 根本没有 U12 release 上报）。此前三条分支都不写 `attempt_killed`
 * ⇒ reaper 收敛出来的重排在界面上仍是「同一个工具卡片亮几次，没有原因」。现在：
 *   - 分支 ③ 在**同一事务内**合成一条 `attempt_killed`（§5.3 第 14 类，固定字段见 REAPER_KILL_* 注）；
 *   - 分支 ② 的合成 `run_end` additive 挂 `last_reason`（`error.code` 仍是 `max_attempts_exceeded`）。
 * @returns {Array<{run_id, outcome, run_status}>}
 */
export async function reapExpiredRuns(pool) {
  const candidates = await pool.query(
    `SELECT q.run_id, q.attempts, q.max_attempts, r.status, r.session_id
       FROM run_queue q JOIN runs r ON r.id = q.run_id
      WHERE q.status = 'claimed' AND q.lease_until < now()`,
  );
  const results = [];
  let committedRunEnd = null; // 提交后推浏览器侧 SSE（回收路径的合成 run_end）
  for (const c of candidates.rows ?? []) {
    const runId = c.run_id;
    // issue #292：分支 ③ 的合成事件同样**提交后**才推 SSE（与 committedRunEnd 同机制；逐 run 复位）。
    let committedAttemptKilled = null;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // issue #1302 T7：多取一个 `trigger_kind`（**同一行、同一锁、不 JOIN**）：子的终态要能说真话
      // （见下面分支 ② 的子口径）。不加 JOIN 是为了不动 reaper 的锁序（runs → run_queue → sessions）。
      const runRow = await client.query(`SELECT id, session_id, status, trigger_kind FROM runs WHERE id = $1 FOR UPDATE`, [runId]);
      const r = runRow.rows?.[0];
      if (!r) {
        await client.query('ROLLBACK');
        continue;
      }
      const q = await client.query(
        `SELECT status, attempts, max_attempts, lease_until FROM run_queue WHERE run_id = $1 FOR UPDATE`,
        [runId],
      );
      const qrow = q.rows?.[0];
      // 双检：仍在 claimed 且租约确实过期（防与心跳续租竞态）。
      if (!qrow || qrow.status !== 'claimed' || !qrow.lease_until || new Date(qrow.lease_until).getTime() >= Date.now()) {
        await client.query('ROLLBACK');
        continue;
      }

      if (r.status === 'cancelling') {
        await client.query(`UPDATE run_queue SET status='cancelled', claim_token=NULL, owner_container_id=NULL, lease_until=NULL, claimed_at=NULL WHERE run_id=$1`, [runId]);
        await client.query(`UPDATE runs SET status='finished', termination='{"reason":"aborted"}'::jsonb, ended_at=now() WHERE id=$1`, [runId]);
        // M2：被停掉的评审 run = 没给出通过结论 ⇒ fail-closed 回写 `precheck_failed`。
        // nit（PR #1403）：不传 `reviewerUserId`——reaper 锁后重读的 SELECT 没选 `user_id`（不动它的锁序），
        // 传 `r.user_id ?? null` 永远只是 `null`，不如不传，让 `settlePrecheckRunOutcome` 自己顺着
        // run→session→属主查真 reviewer。
        await settlePrecheckOutcome(client, { runId, state: 'finished', storedTermination: { reason: 'aborted' } });
        await recordSubagentTerminalNotification(client, runId); // #1303 T10：reaper 分支 ①（cancelling + 租约过期）同事务落通知
        const runEndSeq = await allocSeq(client, r.session_id);
        // issue #502 D-3（形态 M）：回收路径同样无锚点 ⇒ 半截正文并进既有的 `run_end` 行。
        const runEndPayload = withPartialRunEnd(runId, { termination: { reason: 'aborted' }, usage: { input_tokens: 0, output_tokens: 0 }, rounds: 0, attempt: Number(qrow.attempts) });
        await client.query(
          `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
           VALUES ($1, $2, $3, $4, 'run_end', $5, now())
           ON CONFLICT (run_id, client_event_id) DO NOTHING`,
          [runId, r.session_id, runEndSeq, `${runId}:final:run_end`, JSON.stringify(runEndPayload)],
        );
        committedRunEnd = { session_id: r.session_id, seq: runEndSeq, payload: runEndPayload };
        results.push({ run_id: runId, outcome: 'cancelled', run_status: 'finished' });
      } else if (Number(qrow.attempts) >= Number(qrow.max_attempts)) {
        // issue #1302 T7.1（子 run 可读性）：子的 `max_attempts` 恒为 1（`createSubagentSession`
        // 不领 `tryClaim` ⇒ 没有第二次 attempt），所以这里对子永远不是「重试耗尽」，而是
        // 「唯一那一次 attempt 死了」。两个口径分开：
        //   · `error.code` **仍是 `max_attempts_exceeded`**——它是对外契约（§6.4 / 前端
        //     `RUN_RETRYABLE_ERROR_CODES` / 历史数据都读它），不改；
        //   · `error.message` 对子**补上真实死因**（前缀 `attempts exhausted` 保留，旧子串断言不
        //     受影响），且 additive 挂 `error.last_reason`；`run_end.payload.last_reason` 自 #292
        //     起两支都有（父口径一字未动）。子额外有 `error.last_reason` 是因为：界面上的终态
        //     行读的是 `runs.error`（列表/重试图腾），不拉到 run_events 就能看到「为什么失败」。
        //   · 父（`trigger_kind <> 'subagent'`）两条 SQL 与载荷**逐字不变**（单测钉住）。
        const isChildRun = r.trigger_kind === 'subagent';
        const terminalError = isChildRun
          ? {
            code: 'max_attempts_exceeded',
            message: `attempts exhausted (subagent child run: max_attempts=1, the only attempt died; last_reason=${REAPER_KILL_REASON})`,
            retryable: false,
            last_reason: REAPER_KILL_REASON,
          }
          : { code: 'max_attempts_exceeded', message: 'attempts exhausted', retryable: false };
        await client.query(`UPDATE run_queue SET status='done', claim_token=NULL, owner_container_id=NULL, lease_until=NULL, claimed_at=NULL WHERE run_id=$1`, [runId]);
        await client.query(
          `UPDATE runs SET status='failed', error=$2::jsonb, ended_at=now() WHERE id=$1`,
          [runId, JSON.stringify(terminalError)],
        );
        // M2：崩溃循环耗尽/租约过期的评审 run ⇒ 「超时」⇒ 回写 `precheck_failed` + 开 issue。
        // nit（PR #1403）：同上，不传永远为 `null` 的 `r.user_id`（reaper 重读 SQL 不选该列）。
        await settlePrecheckOutcome(client, {
          runId, state: 'failed', storedTermination: { reason: 'lease_expired' }, error: terminalError,
        });
        await recordSubagentTerminalNotification(client, runId); // #1303 T10：reaper 分支 ②（lease_expired 子收敛）同事务落通知
        const runEndSeq = await allocSeq(client, r.session_id);
        let runEndPayload = { termination: null, usage: { input_tokens: 0, output_tokens: 0 }, rounds: 0, attempt: Number(qrow.attempts),
          error: terminalError };
        // issue #292：**additive**——`error.code` 仍是 `max_attempts_exceeded`（既有契约不得改，§6.4），
        // 旁边说明「最后这一次是怎么没的」。与 release 路径（§9.11）对齐，但 reaper **不带 `last_silent_ms`**：
        // 没有 IPC 上报就没有那个数（同 attempt_killed 的 `silent_ms` 口径，绝不拿估算冒充）。
        runEndPayload.last_reason = REAPER_KILL_REASON;
        // issue #502 D-3（形态 M）：同上，无锚点 ⇒ 并上半截正文。
        runEndPayload = withPartialRunEnd(runId, runEndPayload);
        await client.query(
          `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
           VALUES ($1, $2, $3, $4, 'run_end', $5, now())
           ON CONFLICT (run_id, client_event_id) DO NOTHING`,
          [runId, r.session_id, runEndSeq, `${runId}:final:run_end`, JSON.stringify(runEndPayload)],
        );
        committedRunEnd = { session_id: r.session_id, seq: runEndSeq, payload: runEndPayload };
        results.push({ run_id: runId, outcome: 'failed_max_attempts', run_status: 'failed' });
      } else {
        // #207 选 A：requeue 不回写 runs.status（A5：attempt 级失败不动状态）；认领 SQL 按 queued/running 一起筛，不依赖回写。
        await client.query(`UPDATE run_queue SET status='pending', claim_token=NULL, owner_container_id=NULL, lease_until=NULL, claimed_at=NULL WHERE run_id=$1`, [runId]);

        // issue #292：把「这一 attempt 因租约过期被回收重排」对用户说清楚——与队列改写**同一事务**追一条
        // `attempt_killed`（照 releaseRun requeue 分支的先例 #288：`allocSeq` + `client_event_id` 幂等键 +
        // `ON CONFLICT DO NOTHING RETURNING id`）。挪到 COMMIT 之后就是缺陷：提交成功但补写事件失败
        // ⇒ 用户永远看不到那次重排。
        // `attempt = qrow.attempts`：claim 时已 +1，所以这个数就是**死掉的那一次**（与 release 路径同口径）。
        // **不做「先查重再分配 seq」**：那会让 `ON CONFLICT` 变成装饰（#288 已定口径）；重复轮次白烧一个
        // seq 是 §5.1 已裁决的合法空洞（客户端不得拿跳号当重连判据）。
        const killPayload = {
          attempt: Number(qrow.attempts),
          max_attempts: Number(qrow.max_attempts),
          reason: REAPER_KILL_REASON,
          killed_by: REAPER_KILL_BY,
        };
        const killSeq = await allocSeq(client, r.session_id);
        const killIns = await client.query(
          `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
           VALUES ($1, $2, $3, $4, 'attempt_killed', $5, now())
           ON CONFLICT (run_id, client_event_id) DO NOTHING
           RETURNING id`,
          [runId, r.session_id, killSeq, `${runId}:attempt-killed:${Number(qrow.attempts)}`, JSON.stringify(killPayload)],
        );
        // 没真插入行（上一轮已写过同一 attempt，例如 reaper 与 release 竞态）就不推 SSE，
        // 否则同一个 attempt 在界面上出两条重试行。
        if (killIns.rows.length > 0) {
          committedAttemptKilled = { session_id: r.session_id, seq: killSeq, payload: killPayload };
        }
        results.push({ run_id: runId, outcome: 'requeued', run_status: r.status });
      }
      await client.query('COMMIT');
      // issue #502 M-6②：缓冲收尾排在 COMMIT 之后，且只给真写了终态行的两支（requeue 那一支
      // run 还活着，正文要留给下一个 attempt）。
      if (committedRunEnd) retirePartialBuffer(runId);
      try {
        if (committedRunEnd) notifySessionEvents(committedRunEnd.session_id, [{ seq: committedRunEnd.seq, ts: new Date().toISOString(), run_id: runId, type: 'run_end', payload: committedRunEnd.payload }]);
      // #370：这一支写了终态（cancelled / attempts 耗尽）⇒ 试着投一条输入队列。
      // 只在真的写了 run_end 时投：requeue 那一支 run 还活着，投了会撞「同会话同时两个活跃 run」。
      // ⚠ 不传 log：`releaseRun` / `reapExpiredRuns` 的作用域里没有 `log` 这个绑定
      // （只有 `finishRun` 新加了），传了就是 ReferenceError——而它被 best-effort 的 try 包着，
      // 表现会是「出队静默不发生」，比崩更难查。用默认 console。
      if (committedRunEnd) await drainQueueAfterRun(pool, runId);
      if (committedRunEnd) await deliverSubagentNotificationsAfterRun(pool, runId); // #1303 T10：reaper 收完一个 run 就试投一次（用户输入之后）
        // issue #292：`attempt_killed` 与合成 `run_end` 同级——落库后实时推一把，与刷新后的历史回放同形状
        // （该类型已在 §4.4a 回放白名单与前端 HISTORY_REPLAY_TYPES 里，两面可见性必须一致）。
        if (committedAttemptKilled) notifySessionEvents(committedAttemptKilled.session_id, [{ seq: committedAttemptKilled.seq, ts: new Date().toISOString(), run_id: runId, type: 'attempt_killed', payload: committedAttemptKilled.payload }]);
      } catch { /* 尽力推送 */ }
      committedRunEnd = null;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  return results;
}

/**
 * 启动 run 租约 reaper 常驻循环（由 cli serve 调用）。
 *
 * issue #520 判据 2：本循环选的是「**有明确定时语义**」那一支，**不是**空闲退避——
 * `REAPER_INTERVAL_MS = 15s` 不是随便选的：它是租约时长 `LEASE_SECONDS = 90` 的 1/6（schema.sql §8
 * 注释同口径）。一个崩溃的 worker 占着的 run，用户看到的「排队中」就靠这里推回队列；节拍一旦
 * 随空闲退避到 30s/60s，**崩溃后发现延迟就从≤15s 变成≤60s**，而 reaper 本身完全看不出「这个租约
 * 将到期」——它只能每隔固定时间看一眼。换句话说：本循环的「空闲」不是「无活可干」，而是
 * 「本拍没扫到到期租约」，后者与下一拍有没有活无关 ⇒ 退避只会偷走延迟承诺，拿不到正确的信号。
 * 空闲开销的真实代价因此是**每拍的语句数**而不是节拍：本循环改的是（a）sleep 可中断、
 * （b）句柄补成 #506 同形（`done`/`settled`，让 `stopLoopsAndWait` 能真的等到在途事务收尾），
 * （c）幂等键清理的闸门用注入的 `now`（与 #506 的孤儿回收同一口径）。
 * `reapExpiredRuns` 的 SQL（一次循环 44 次 `run_queue` idx 扫，确实是每拍最贵的那个）**没动**：
 * 改它就是改租约/出队语义，红线之外，已记台账遗留。
 */
export function startReaperLoop(pool, {
  intervalMs = REAPER_INTERVAL_MS,
  log = console,
  sleep = sleepCancellable,
  now = () => Date.now(),
  // issue #650：宿主指标保留期清理。两个旋钮由调用方（`cli.js serve`）从 `config.systemMetrics` 递过来；
  // **默认 `null` = 不挂这一支**，单测与旧调用点（`startReaperLoop(pool)`）一行不改也不会多一条 SQL。
  systemMetricsRetentionDays = null,
  // issue #1237 切片 2a-2（设计 §8）：`mcp_call_logs` 保留期清理（同一个小时级槽）。
  // 同样默认 `null` = 不挂；`0` 也是不删（由 `purgeOldLogs` 自己判）。
  mcpLogRetentionDays = null,
} = {}) {
  let lastPurgeAt = 0;
  const abort = new AbortController();
  const done = (async () => {
    while (!abort.signal.aborted) {
      try {
        await reapExpiredRuns(pool);
        // issue #1303 T10：**后台通知的周期扫**。即时触发点（子终态 / 父终态 drain 后）只能盖住
        // 「有人刚写终态」那一刻；两种形状它们盖不住：`compensateAbandonedChildRun` 收掉子时父的终态
        // 早已发生，以及上一轮因 `run_in_progress`/容器不在而退回 pending 的那批。挂在同一个 15s 循环里
        // （不是小时槽：这条链路是「用户等得到」的）。失败只 warn：reaper 的主职是租约回收，不得被它拖住。
        try {
          const due = await listPendingParentSessions(pool, 20);
          for (const sessionId of due) {
            const r = await deliverSubagentNotificationsForSession(pool, sessionId, log);
            // 评审收口第 8 条：通知被「当前可投的用户输入」挡住时，**先再去试一次那个用户输入**。
            // 不做的后果是一个死结：一次 drain 失败（容器当时不可用）后，那一行永远 pending 且永远
            // 「可投」⇒ 每一拍都是 `user_input_first`，而周期扫自己从不重投它 ⇒ 通知与用户输入互相等。
            if (r?.blocked === 'user_input_first') await retryUserQueueForNoticeSession(pool, sessionId, log);
          }
        } catch (err) {
          log.warn?.(`[reaper] subagent 通知扫失败：${err?.message ?? err}`);
        }
      } catch (err) {
        log.warn?.(`[reaper] loop error: ${err.message}`);
      }
      // 幂等键过期清理（portal.md §1.4，TTL 24h）：低频（默认 1h，与 15s 的 run 扫描解耦）跑一次。
      // 清理失败不影响 reaper 主循环——命中判定本身带 TTL 过滤，脏行只是占空间。
      const tickAt = now();
      if (tickAt - lastPurgeAt >= IDEMPOTENCY_PURGE_INTERVAL_MS) {
        lastPurgeAt = tickAt;
        try {
          const purged = await purgeExpired(pool);
          if (purged > 0) log.log?.(`[reaper] purged ${purged} expired idempotency_keys`);
        } catch (err) {
          log.warn?.(`[reaper] idempotency purge error: ${err.message}`);
        }
        // issue #650：宿主指标保留期清理挂**同一个槽**（一小时一个事务，而不是一拍一个）。
        // 磁盘行靠 `system_metrics_disks` 的 `ON DELETE CASCADE` 跟着走，所以只需一句 DELETE。
        // 失败只 warn：历史图少清一小时不会弄坑任何东西，而 reaper 的主职（租约回收）不许被它拖住。
        if (systemMetricsRetentionDays) {
          try {
            const purged = await purgeSystemMetrics(pool, {
              retentionDays: systemMetricsRetentionDays,
            });
            if (purged > 0) {
              const days = systemMetricsRetentionDays;
              log.log?.(`[reaper] purged ${purged} system_metrics rows older than ${days}d`);
            }
          } catch (err) {
            log.warn?.(`[reaper] system_metrics purge error: ${err?.message ?? err}`);
          }
        }
        // issue #1237 切片 2a-2：MCP 调用历史保留期（同一个小时级槽，一天一大事务而非一拍一个）。
        // 失败只 warn：少清一小时不弄地任何东西，reaper 的主职（租约回收）不得被它拖住。
        if (mcpLogRetentionDays !== null && mcpLogRetentionDays !== undefined) {
          try {
            const purged = await purgeOldLogs(pool, { retentionDays: mcpLogRetentionDays });
            if (purged > 0) {
              log.log?.(`[reaper] purged ${purged} mcp_call_logs rows older than ${mcpLogRetentionDays}d`);
            }
          } catch (err) {
            log.warn?.(`[reaper] mcp_call_logs purge error: ${err?.message ?? err}`);
          }
        }
      }
      // 节拍不变（15s），但**可中断**：`stop()` 不必再等完这一拍（#506 评审③同口径）。
      // 它返回 false 就立刻退出，不重跑一次 `reapExpiredRuns`。
      if (!(await sleep(intervalMs, abort.signal))) break;
    }
  })();
  const { settled, failure } = attachLoopWatch(done, (msg) => log.warn?.(`[reaper] ${msg}`));
  return {
    stop() {
      abort.abort();
    },
    done,
    settled,
    failure,
  };
}

// ---------------------------------------------------------------------------
// 子 agent 会话（issue #1288，docs/design/subagent-sessions.md §5）
//   `POST /api/internal/subagent-sessions`：把 `delegate` 的一个子 run 落成本站的真身份——
//   一行 `chat_sessions`（kind='subagent'）+ 一行 `runs`（trigger_kind='subagent', status='running'）
//   + 一行**已经 claimed** 的 `run_queue`（子自己的 claim_token / lease_until）。
//   三条 INSERT 必须同事务：中途失败留下「有会话没有 run」或「有 run 没有租约」，两者都不是
//   能被收敛的形状（前者子写不进 transcript，后者子过不了自己的 fencing）。
// ---------------------------------------------------------------------------

/** 子 run id 的形状（上游 `delegate` 库生成 `sub-<uuid>`）。正本是 `delegation.js` 的 `CHILD_RUN_ID_RE`（读侧），
 *  这里多一个**捕获组**是因为要把中间那段取出去当 `chat_sessions` 主键用（共享常量会要么多一个捕获组、
 *  要么少一个，两者都是一颗等待被踩的雷）。这条串要被剥掉前缀当作 `chat_sessions` **主键**用，
 *  所以形状必须在这里判死：形状错 ⇒ Postgres 报 22P02（`invalid_text_representation`）⇒ 症状是一条 500，
 *  而契约要的是 400 `validation_failed` + `details.field`。 */
const SUBAGENT_CHILD_RUN_ID_RE = /^sub-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const UUID_TEXT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * ticket 的 `run.project` 快照（与 claim 同源：cwd 是权威，`project` 只是旧 agentd 的过渡字段）。
 * 子会话的 cwd 逐字继承父，所以上面那套取法在这里直接复用（不另写一份，否则两边会漂）。
 */
function subagentProjectOf(cwd) {
  const text = typeof cwd === 'string' ? cwd : '';
  return { name: text !== '' ? text.replace(/^~\/projects\//, '') : '', root_path: text };
}

function requireUuid(value, field) {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!UUID_TEXT_RE.test(v)) {
    throw new InternalError(400, 'validation_failed', `${field} 必须是 uuid`, { details: { field }, en: `${field} must be a uuid` });
  }
  return v;
}

// issue #1300 曾在 261227-08 之前立一条「每父 run 累计子数 ≤ 32」的兜底闸
// （`SUBAGENT_MAX_CHILDREN_PER_PARENT_RUN`）。**#261227-08 用户拍板撤掉它**：
// 子只有后台一种形态（`delegate` 强制 `background:true`），父派完子就退，累计条数不再有
// 「一次 run 卡住几百个前台等待」那种形状；真正会痛的只有**并发**（同时活着的子），而并发闸在
// agentd（`ERIX_AGENTD_CHILD_CAPACITY`，M1 T5：只有它知道本机还剩几个 worker 槽位）。
// 遗留的 409 `child_capacity_full` 语义因此**只剩并发**：portal 不再因累计数发它。

const PARENT_SPAWNABLE_STATUSES = new Set(['queued', 'running']);

/**
 * 父 run 现在能不能派生子（取消 fence 的三道防线共用这一条读）。
 *
 * ⚠ 这条 SELECT 必须是**单语句**且不带 `FOR UPDATE`/`FOR SHARE`：#1291 定的结论是
 * reaper / `stopSession` / `finishRun` 三方的行锁序互相矛盾（`provisioner.js:1459`），任何显式行锁
 * 都会与其中一方成环。它能看到的是**语句自己的快照**：事务内调用看到的是事务快照，
 * 事务外（`pool`）调用看到的是最新已提交快照——这正是提交后复核能封住最后一刀的机制。
 */
async function readParentRunStatus(executor, parentRunId) {
  const res = await executor.query(`SELECT r.status FROM runs r WHERE r.id = $1`, [parentRunId]);
  return res.rows?.[0]?.status ?? null;
}

function isParentSpawnable(status) {
  return status != null && PARENT_SPAWNABLE_STATUSES.has(status);
}

/**
 * 提交后复核发现父已不在可派生态 ⇒ 把刚建出来的那一个子收掉（补偿，#1300 评审复审 cp-2612261713）。
 *
 * 口径照 `sessions.js#stopSession` 的「未开始就被取消」那一步：`runs` 直接终态（不经 `cancelling`，
 * 因为没有 worker 会跑它），`run_queue` 按既有出队写法收掉（清 `claim_token`/`owner_container_id`
 * /`lease_until`/`claimed_at`）。自己开一个小事务：本端点的上关事务已经 COMMIT 了。
 * 补偿失败只 warn——子行已提交，reaper 会按 `max_attempts=1` 把它收敛成 `failed`。
 *
 * ⚠ 安全依据不是「token 只存在于本响应里」（评审 cp-2612261730 P1 指出那句推不住）：
 *   并发重放完全可以在补偿之前拿到 200 + 同一个 token。依据是 **fencing**：`claim_token` 的有效性
 *   由 `run_queue` 行的 `claim_token` + 租约裁定，补偿把它清掉 ⇒ 之前任何响应里发出去的 token
 *   不再能通过后续任何一次 token 校验。
 *
 * ⚠ 但 fence 的保证只能给到**它真的能保证的那一步**（评审 cp-2612261741，别写宽）：
 *   - 只能保证「**之后还会做 token 校验的**操作」被拒：**到达 token 校验**的其它 internal 写端点
 *     是 `409 lease_lost`（`assertClaimToken`），而 **`heartbeat` 不是 409**——它回 HTTP 200，逐条目给
 *     `runs[].lease='lease_lost'`（`internal.js` 的心跳循环）。注意有些写端点**先**做 `runs.status`
 *     检查：例如 `putRound` 的 `fetchRun` 先判 `isTerminal` ⇒ 终态的子会先拿 `409 run_terminal`，
 *     根本走不到 token 校验（评审 cp-2612261749）。
 *   - **在飞的那一笔关不住**：`putRound` 这类写路径是**三条语句**（`fetchRun` → `assertClaimToken`
 *     → 单独的 `INSERT transcript_rounds`，见 `internal.js:1789-1805`）⇒ 「检查已过、补偿随后
 *     提交、INSERT 才执行」的那一笔**仍可能落库**。这是既有写路径「检查与写不在同一原子语句」的
 *     通性，不是本端点新引入的，本端点也不假装能修它。
 *   - **补偿事务已知未提交或已回滚时（取连接失败、语句报错并 ROLLBACK）什么都还没撤销**：`claim_token` 与租约**尚未撤销**
 *     （重放拿到的 token 甚至还能用），兜底只有 reaper（`max_attempts=1` + 90s 租约到期后收敛为
 *     `failed`）⇒ 别把「补偿失败」说成即时撤销。⚠ 但 `compensated:false` **不**等于没撤销：补偿里
 *     `UPDATE runs ... RETURNING` 0 行（子已被别人收掉）时函数仍会继续清 `run_queue` 并提交
 *     ⇒ token/租约照样被撤（评审 cp-2612261749）。
 *   所以结论是：「补偿 + 409」与「子已建好、随后父被取消」在**终态上**收敛（子终态 + 写被逐步 fence），
 *   而不是“补偿一提交世界就干净了”——无需阻止那个交错（它本来就不是错）。
 *
 * @returns {Promise<boolean>} 是否真的改到了行（`false` = 已被别人收掉、取连接失败或补偿本身报错）
 */
async function compensateAbandonedChildRun(pool, { runId, status, log }) {
  // ⚠ 取连接必须在 try 里（评审 cp-2612261730 P2）：池耗尽 / 连接报错都发生在 `connect()` 上，
  //   把它放在 try 外会让承诺的「补偿失败只 warn、409 照回」退化成 500。
  let client = null;
  // issue #1302 T7.1：提交后才推的 SSE（与 `reapExpiredRuns` 的 `committedRunEnd` 同一机制）。
  let committedRunEnd = null;
  try {
    client = await pool.connect();
    await client.query('BEGIN');
    // issue #1302 T7.1：补偿把子直接收进终态，但**不写终态事件** ⇒ 子会话的界面永远挂在
    // 「运行中」（读侧的 `active_run_id` 看 runs.status，历史回放看 run_events）：行已经死了，
    // 事件流里却从来没有它的死法。现在同事务合成一条 `run_end`（F3 口径：`allocSeq` +
    // `client_event_id` 幂等键 + `ON CONFLICT DO NOTHING`，照 reaper / stopSession 的先例），
    // 并 additive 挂 `last_reason`（开放值，§9.11 无枚举；`error.code='parent_run_not_active'`
    // 是既有契约，一字不改）。`RETURNING` 多取 session_id：子的 seq 轴在子会话上。
    const terminalError = {
      code: 'parent_run_not_active',
      message: `父 run 在子会话提交后转入 ${status}，子从未被跑起（已补偿为终态）`,
      retryable: false,
      last_reason: 'parent_run_not_active',
    };
    // D2（评审 cp-2612262214）：**补偿必须能收掉已被级联标成 `cancelling` 的子**。
    // 交错现场：`createSubagentSession` 建的队列行**生下来就是 `claimed` + 90s 租约**（下面 :3576 那段），
    // 所以级联停止会把它归到「有活租约」⇒ `cancelling`；随后创建流程的提交后复核才发现父不可派生。
    // 旧写法只捞 `status='running'` ⇒ 命中 0 行，但它**仍会把队列行改成 `cancelled`**，而：
    //   · 没有 worker 会启动它（队列行已 `cancelled`，永不再被领）；
    //   · reaper 的候选只扫 `q.status='claimed' AND q.lease_until < now()`（见 :2691）⇒ 也扫不到；
    //   · 于是子永远挂在 `cancelling`。这就是「行没人收、事件没人写」的真孤儿。
    // `cancelling → failed` 在本站状态机里是合法边（`validateTransition`：`internal.js:159-160`），
    // 而 `termination` 仍是 `aborted/parent_run_not_active_after_child_commit` ⇒ 写法不变，只放宽 WHERE。
    const run = await client.query(
      `UPDATE runs
          SET status = 'failed',
              error = $2::jsonb,
              termination = '{"reason":"aborted","detail":"parent_run_not_active_after_child_commit"}'::jsonb,
              ended_at = now()
        WHERE id = $1 AND status IN ('running', 'cancelling') /* #1302 compensation terminal */
        RETURNING id, session_id, status AS status_after /* #1302 compensation terminal */`,
      [runId, JSON.stringify(terminalError)],
    );
    // issue #1303 T10：**第六处子终态产出点**（internal.js 六处 + sessions.js 级联一处 = 全局七处；这里是把子直接收进终态）⇒ 同一事务落一条通知。
    // 不靠即时投递：这一刻父的终态早已发生（父会话不会再产生终态事件），所以这条靠 reaper 环的
    // 周期扫（`listPendingParentSessions`）把出去——那也是这个扫存在的理由。
    await recordSubagentTerminalNotification(client, runId);
    const q = await client.query(
      `UPDATE run_queue
          SET status = 'cancelled', claim_token = NULL, owner_container_id = NULL,
              lease_until = NULL, claimed_at = NULL
        WHERE run_id = $1 RETURNING attempts /* #1302 compensation dequeue */`,
      [runId],
    );
    const row = run.rows?.[0];
    if (row?.session_id) {
      // `attempt`：子从未被 worker 跑起，但 `createSubagentSession` 的队列行是**已认领**建的
      // （attempts=1）⇒ 取队列行的真值，不拿 0 冒充「一次都没尝试」。
      const payload = {
        termination: { reason: 'aborted', detail: 'parent_run_not_active_after_child_commit' },
        usage: { input_tokens: 0, output_tokens: 0 },
        rounds: 0,
        attempt: Number(q.rows?.[0]?.attempts ?? 1),
        error: terminalError,
        last_reason: 'parent_run_not_active',
      };
      const seq = await allocSeq(client, row.session_id);
      await client.query(
        `INSERT INTO run_events (run_id, session_id, seq, client_event_id, type, payload, ts)
         VALUES ($1, $2, $3, $4, 'run_end', $5, now())
         ON CONFLICT (run_id, client_event_id) DO NOTHING`,
        [runId, row.session_id, seq, `${runId}:final:run_end`, JSON.stringify(payload)],
      );
      committedRunEnd = { sessionId: row.session_id, seq, runId, payload };
    }
    await client.query('COMMIT');
    // SSE 在 COMMIT **之后**（同 reaper / stopSession）：先于落库到达会让客户端重取到旧状态。
    if (committedRunEnd) {
      try {
        notifySessionEvents(committedRunEnd.sessionId, [{
          seq: committedRunEnd.seq, ts: new Date().toISOString(), run_id: committedRunEnd.runId,
          type: 'run_end', payload: committedRunEnd.payload,
        }]);
      } catch { /* 推送失败不影响已落库的终态与事件 */ }
    }
    return run.rows?.length === 1;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch { /* 连接已断：回滚由 Postgres 兜，这里不得盖掉原始错误 */ }
    // 不抛：补偿失败的真实兜底是 reaper（子队列行 `max_attempts=1`，租约到期即判 failed），
    // 而调用方要的错误答案（409）不能因为补偿没成功（包括取连接失败）被换成 500。
    log?.warn?.(`[internal] subagent compensation failed: run=${runId} parent_status=${status}: ${err?.message ?? err}`);
    return false;
  } finally {
    client?.release();
  }
}

/**
 * 子 ticket 组装（issue #1300）：**复用** `assembleTicket`，只在它产物上补两个键。
 *
 * 为什么要 portal 现拼而不是让 agentd 复制父的 ticket：子的 `message_id`/`resume`/`attempt`/
 * `attachments`/`max_rounds`/`model`/`lease_until` 每一样都得是**子自己的**——复制父的那份会全错
 * （例如 `resume=true` 会让子的引擎去 resume 父的账本）。本函数不重新发明形状：
 * `attempts: 1` 让 `assembleTicket` 自己算出 `resume:false`；`message` 用子那一条 user 消息行
 * （`attachments: []` ⇒ ticket 的 `attachments` 恒 `[]`）；`run.max_rounds` 恒 `null`
 * （子的轮数上限走容器默认，`host_max_rounds` 是父那次发送的预算，不该传给子）；
 * `review_only` 继承父（子的读写边界必须和父一致，否则只读审查 run 的子会拿到写权限）。
 * 补的两个键：`session_kind:'subagent'`（agentd 由此知道这是子，别再走主 run 那套续租/收敛）
 * 与 `lease_until`（与响应顶层同值，方便 agentd 只看 ticket 一处）。
 */
function assembleSubagentTicket({
  queueId, claimToken, leaseUntil, run, project, message, reviewOnly, user, baseDomain,
  agentsMd = null, enginePrompts = null,
}) {
  const ticket = assembleTicket({
    queueId,
    claimToken,
    leaseUntil,
    // issue #1300 补口：子 ticket 也是**普通 worker 要吃的 ticket**，宿主级四样一样不能缺
    //   （缺 `agents_md` ⇒ 没有平台约定段；缺 `engine_prompts` ⇒ 回落引擎内置，折叠摘要器/判官
    //   提示词与平台不一致；缺角色名/描述 ⇒ 没有角色提示）。渲染走 claim 那份共用入口
    //   （`resolveTicketPromptOverrides`），角色名/描述与 `git_identity`/`locale` 同源同一个 `user` 对象。
    agentsMd,
    enginePrompts,
    roleName: user?.role_name ?? null,
    roleDescription: user?.role_description ?? null,
    run: { ...run, max_rounds: null, review_only: reviewOnly === true ? true : null },
    project,
    message,
    attempts: 1, // 子不经 `tryClaim` ⇒ 没有 re-claim：attempt 恒 1 ⇒ `resume` 恒 false
    gitIdentity: user,
    baseDomain,
  });
  return { ...ticket, session_kind: 'subagent', lease_until: ticket.lease_expires_at };
}

/**
 * 建子会话 + 子 run + 已认领的队列行，并回三元组（worker 拿它去 `makeStore(子会话 id, …)`）。
 *
 * issue #1300（M1 子 run 改由 agentd 另起 worker 执行）：带 `task` 的请求为「新模式」——
 * portal 额外做四件事（**不带 `task` 的旧 agentd 请求，响应形状逐字不变**）：
 *   ① 把 `task` 写成子会话的**首条用户消息 + transcript 输入行**（照 `sessions.js#postMessage` 那套：
 *      `messages` 行 `role='user'` 只当锚点、正文真相由 `appendUserInputTurn` 落在 `transcript_rounds`，
 *      dedupKey `<子会话 id>:input:<messageId>`）——否则 `GET /api/sessions/:id` 读出来是空的，
 *      而 claim 同源的那条取文路也永远命不中；
 *   ② 回**完整子 ticket**（`assembleSubagentTicket`，子自己的 message_id/attempt/租约/model）；
 *   ③ `runs.model` 在 INSERT 里写定（子不走 `tryClaim`，否则 model 永远是 NULL）；
 *   ④ 容量兜底（每父 run 累计子数 + 按父 run 的 advisory lock，防「先数再插」超发）。
 * 幂等补三条：同 `child_run_id` 异 `task` ⇒ 409 `idempotency_conflict`；重放不重写消息也不重算容量；
 * 子已终态的重放 ⇒ 409 `subagent_session_finished`（**不回空 `claim_token`**：runner 会因空 token 判
 * `subagent_session_malformed`，而它的真实语义是「这个子已经跑完了」）。
 *
 * 幂等判据是 `child_run_id`，而保证来自**身份模型**不是「先查再插」的竞态：子会话主键就是
 * `sub-<uuid>` 剥掉前缀的那个 uuid，所以重入必然撞主键 ⇒ `ON CONFLICT DO NOTHING` + 回读既有那一套。
 * ⚠ 重入**必须回同一个 `claim_token`**：另发一个会把还在跑的那个写者的租约从脚下抽掉
 * （它的下一次 `appendRound` 直接 409 `lease_lost`，而那个子 run 明明活着）。
 *
 * 父身份三道门：`fetchRun`（404 `run_not_found` / 403 `run_ownership_mismatch`）+ 父 run 必须属于
 * 那个父会话 + 父租约必须有效（`assertClaimToken`，409 `lease_lost`）。第三道就是 fence：
 * 终态的父会释放 claim_token（`claim_token` 被清 ⇒ 比对必失败），所以「已经跑完的父又生了个子」
 * 这一类不需要额外判据，父的租约本身就是资格凭证。⚠ 调用方是 agentd，容器 token 与父的
 * `X-Claim-Token` 都在它手里（worker 只有 run_id/session_id，见 runner-integration.md §9）。
 *
 * `max_attempts = 1`（设计 §5）：子的认领由本端点发出，本站没有任何路径会把这个子当普通 run 再跑一遍
 * （它的输入在引擎名册里，不是一条本站消息）。所以「回队列」等于把一个搁浅的子当成没有用户输入的
 * 普通 run 塞回容器；`attempts = 1 = max_attempts` 让租约过期走 reaper 的耗尽分支，收敛成
 * `failed` + `error.code='max_attempts_exceeded'`——一个说真话的终态，而不是僵尸 run。
 *
 * @returns {Promise<{session_id: string, run_id: string, claim_token: string, lease_until: any, replayed: boolean}>}
 */
export async function createSubagentSession(pool, {
  container, user, body = {}, claimToken, log = console, baseDomain,
} = {}) {
  // `body = {}` 只兜 `undefined`：客户端发 JSON 字面量 `null` 是合法体，`readJsonBody` 原样解析出
  // `null` ⇒ 直接取属性会 TypeError ⇒ 500。空体与「字段缺失」同义，一律走 400 `validation_failed`。
  const src = body ?? {};
  const parentSessionId = requireUuid(src.parent_session_id, 'parent_session_id');
  const parentRunId = requireUuid(src.parent_run_id, 'parent_run_id');
  const childRunId = typeof src.child_run_id === 'string' ? src.child_run_id.trim().toLowerCase() : '';
  const childMatch = SUBAGENT_CHILD_RUN_ID_RE.exec(childRunId);
  if (!childMatch) {
    throw new InternalError(400, 'validation_failed', 'child_run_id 必须是 `sub-<uuid>`（引擎生成的子 run 身份）', {
      details: { field: 'child_run_id' },
      en: 'child_run_id must be `sub-<uuid>` (the engine-generated child run identity)',
    });
  }
  const childSessionId = childMatch[1];

  // issue #1300：`task` 的**键在不在**就是新旧模式的开关——不是「缺失 ⇒ 400」，因为旧 agentd
  // （#1288 那版）只会发旧三件套，而它的响应形状必须逐字不变（部署序：portal 先上、FDE 镜像后上）。
  // 所以：**键缺失 ⇒ 旧模式**（不要求 task、不写消息、不回 ticket）；**键在 ⇒ 新模式**，
  // 此时 `task` 必得是一句非空话（空串/纯空白/非字符串 ⇒ 400 `validation_failed`，`details.field='task'`，
  // 与 `sessions.js#postMessage` 对 `content` 的口径一致：「一句都没说」不是「说了一句空话」）。
  // ⚠ 不取 `attachments` / `cwd`：附件是本平台给「人发的那句话」的元数据，子没有附件；
  //   子的 cwd 逐字继承父（见下面的继承源）。
  const ticketMode = Object.prototype.hasOwnProperty.call(src, 'task');
  // issue #1303 T10（评审 P1-1）：**这个子是后台还是前台**。跨 PR 契约（#1322 T9）：runner 把
  // `background` 透传在本体里；#261227-08 起 runner 对 `action=run` 恒发 `true`（所有子都是后台），
  // 但端点契约仍接受 false/缺省（旧 agentd 不传或传 false ⇒ 行为等于当时的前台子、不写通知）。portal 把它落到**子 run 行**。
  // 为什么只认布尔而不做 `Boolean(x)` 兼容：`"false"` / `0` 这类字符串/数字在本站一律是 400（与
  // #1300 对 `task` 的口径同），它们只会来自调用方写错，而错成一个能跑的值比错成 400 难查得多
  // （一个前台子被当成后台子 ⇒ 用户会看到同一件事被讲两遍）。
  // 缺省 `false`：旧 agentd 不发这个键 ⇒ 行为逐字等于今天（前台子不通知）。
  let isBackground = false;
  if (Object.prototype.hasOwnProperty.call(src, 'background')) {
    if (typeof src.background !== 'boolean') {
      throw new InternalError(400, 'validation_failed', 'background 必须是布尔（true = 后台子，缺省 false = 前台）', {
        details: { field: 'background' },
        en: 'background must be a boolean (true = detached/background child; defaults to false)',
      });
    }
    isBackground = src.background;
  }
  let taskText = null;
  if (ticketMode) {
    taskText = typeof src.task === 'string' ? src.task : '';
    if (taskText.trim() === '') {
      throw new InternalError(400, 'validation_failed', 'task 必填且不得为空白（子会话的首条用户消息就是它）', {
        details: { field: 'task' },
        en: 'task is required and must not be blank (it becomes the child session\'s first user message)',
      });
    }
  }

  const parentRun = await fetchRun(pool, parentRunId, user.id);
  if (parentRun.session_id !== parentSessionId) {
    throw new InternalError(400, 'validation_failed', 'parent_run_id 不属于 parent_session_id', {
      details: { field: 'parent_run_id', parent_run_id: parentRunId, parent_session_id: parentSessionId },
      en: 'parent_run_id does not belong to parent_session_id',
    });
  }
  const token = typeof claimToken === 'string' ? claimToken.trim() : '';
  if (token === '') {
    throw new InternalError(400, 'validation_failed', 'X-Claim-Token 必填（父 run 的租约凭证 = 派生子的资格）', {
      details: { field: 'claim_token' },
      en: 'X-Claim-Token is required (the parent run lease credential is what authorizes spawning)',
    });
  }
  // ⚠ 父租约的**判定**不是一条独立的「先查再插」，而是**子会话 INSERT 语句自己的谓词**
  // （下面 `INSERT ... SELECT ... WHERE EXISTS (SELECT 1 FROM run_queue ...)`）：判定与落库在
  // 同一条语句、同一个快照里。**它保证的是「这条语句的快照里父租约有效」**，不是「提交时仍
  // 有效」——reaper 仍可能在该快照之后、本事务提交之前提交撤销；那一路由既有收敛兜底（子 run 的
  // 90s 租约到期后由 reaper 按 `max_attempts=1` 判 failed）。
  // 这里**不取任何显式行锁**（不 `FOR SHARE`/`FOR UPDATE`）——不是省事，是必须：本事务会碰到
  // `chat_sessions`（`parent_session_id` 外键）、`runs`（`parent_run_id` 外键）、`run_queue`
  // （租约判定）三张表，而既有三条路径的锁序互相矛盾（`provisioner.js:1459` 那条结论：
  // 「任何单事务全序都会与某一方成环」）：
  //   * reaper：`runs FOR UPDATE` → `run_queue FOR UPDATE` → `chat_sessions`（allocSeq）
  //   * `stopSession`：`chat_sessions FOR UPDATE` → `runs`（UPDATE）
  //   * `finishRun` / `releaseRun`：`runs FOR UPDATE` → `run_queue FOR UPDATE`
  // 显式持锁就把自己塞进它们的环里（评审 261226-05/06/07 三轮各撞出一个环）。不取显式锁后，
  // 本事务仍会因两个外键而取父 `chat_sessions` / 父 `runs` 的 `FOR KEY SHARE`（**别人会等它**：
  // 父 `runs FOR UPDATE` 与父会话 `FOR UPDATE` 都与它冲突），但本事务不锁父 `run_queue`、也
  // 不反向等它们持有的锁 ⇒ 不构成闭环（`UPDATE runs` / `allocSeq` 取的是 `FOR NO KEY UPDATE`，
  // 与 `FOR KEY SHARE` 兼容）。

  // 继承源：子的 user_id / project_id / cwd 逐字取自父会话（子的文件、笔记作用域、工作目录本来就是父那套，
  // `cwdFor` 一直这么解析 ⇒ 继承 cwd 是对现实的描述，也让会话视图自己的 cwd 校验在子会话上仍有意义）。
  const parentSession = await pool.query(
    `SELECT id, user_id, project_id, cwd, kind FROM chat_sessions WHERE id = $1`,
    [parentSessionId],
  );
  const ps = parentSession.rows?.[0];
  if (!ps) throw new InternalError(404, 'session_not_found', 'session not found');
  // issue #1299：深度 1——子会话（kind≠'main'）不能再当父。子的工具越界之外的另一条入口是
  // 「拿一个子会话 id 当 parent_session_id」再派生：这里在继承源读到时一并判 kind，非 main 一律拒，
  // 避免造出「子的子」这条 P1 不支持的谱系（在开事务、写任何行之前拒绝）。
  if (ps.kind !== 'main') {
    throw new InternalError(409, 'subagent_session_conflict', '子会话不能再当父（深度 1）', {
      details: { parent_session_id: parentSessionId, kind: ps.kind ?? null },
      en: 'a subagent session cannot itself be a parent (depth is capped at 1)',
    });
  }

  // issue #1300 补口：子 ticket 与 claim ticket **同形** ⇒ 宿主级提示词也得渲染。两点口径：
  //   ① **只在 ticket 模式渲染**：旧模式（不带 `task`）不读库、不渲染 ⇒ 响应形状逐字不变；
  //   ② **开事务之前算**：`platform_prompts` 与子的建行无关，读慢/读失败都不该把子会话的建行
  //     卡在事务里，更不能让已建好的子因提示词渲染失败而回滚（纪律：只 warn、键缺省）。
  const promptOverrides = ticketMode
    // warn 文案里的 `what` 只影响可定位性（默认 `claim` 与抽出前逐字相同），这里报的是子派生。
    ? await resolveTicketPromptOverrides({ pool, container, user, log, what: 'subagent' })
    : { agentsMd: null, enginePrompts: null };

  const client = await pool.connect();
  // `committed` 不是装饰：已提交的连接上再 ROLLBACK，Postgres 会回一条「there is no transaction in
  // progress」的警告，而事务日志会被记成 BEGIN/COMMIT/ROLLBACK 的假乱序。有了它，
  // 「COMMIT 之后才判定失败」的那一支（重放但 run 行不在）可以就地抛错，不必把状态绕到函数末尾。
  let committed = false;
  try {
    await client.query('BEGIN');
    // issue #1300：**按父 run 的 advisory lock**。#261227-08 撤掉累计子数闸之后**仍保留**：它串行的是
    // 「同一个父 run 的并发派子」这一整段（父状态复核 + 子会话 INSERT），键取父 run id ⇒ 不同父的子互不阻塞。
    // 它不再是为某条上限守「先数再插」，而是让同一父的派子请求排队进入，别在同快照上互相看不见对方刚插的行。
    // 手法照仓里既有用法（`llm.js:1658` / `admin.js`：`pg_advisory_xact_lock(hashtext($1))`，
    // 事务级，COMMIT/ROLLBACK 自释）。它与上面那段「不取显式行锁」不矛盾：advisory lock
    // 不在 `runs`/`run_queue`/`chat_sessions` 的行锁偏序里，与 reaper/stopSession/finishRun 互不认识。
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`subagent-capacity:${parentRunId}`]);
    // issue #1300：事务内复核父 run——① 租约持有者必须是**本容器**（之前只按 user 查：
    // 同一 FDE 的旧容器实例重建后拿旧 token 来派子，会把子挂到一个已经不存在的 owner 上）；
    // ② 父 run 必须还在 `queued`/`running`（`cancelling` 意味着用户已按了停止，此时生的子没人收敛；
    // 终态则由下面的 INSERT 谓词与 `assertClaimToken` 挡，这里不靠它们、直接给一个说得出原因的 409）。
    // 只读、不加行锁（与上面同一口径）。
    const parentGate = await client.query(
      `SELECT r.status, r.trigger_kind, q.owner_container_id,
              (r.run_state->>'host_review_only')::boolean AS review_only
         FROM runs r JOIN run_queue q ON q.run_id = r.id
        WHERE r.id = $1`,
      [parentRunId],
    );
    const gate = parentGate.rows?.[0];
    if (!gate) {
      // 父 run 没有队列行（手工改过数据）：没有租约行就没有「本容器的租约」可验，拒。
      throw new InternalError(409, 'lease_lost', '父 run 没有队列行（无租约可验），不能派生子 run', {
        details: { parent_run_id: parentRunId },
        en: 'the parent run has no queue row to validate the lease against',
      });
    }
    if (gate.owner_container_id !== container?.id) {
      throw new InternalError(409, 'parent_container_mismatch', '父 run 的租约不在本容器上', {
        details: { parent_run_id: parentRunId, owner_container_id: gate.owner_container_id ?? null },
        en: 'the parent run lease is held by a different container',
      });
    }
    if (gate.status !== 'queued' && gate.status !== 'running') {
      throw new InternalError(409, 'parent_run_not_active', `父 run 已不在可派生态（${gate.status}）`, {
        details: { parent_run_id: parentRunId, status: gate.status },
        en: `the parent run is no longer spawnable (status=${gate.status})`,
      });
    }
    // issue #1303 T10：**通知 run（`trigger_kind='synthetic'`）不能再派子** ⇒ 后台链长天然为 1。
    // 为什么按 `trigger_kind` 而不是等 runner 传一个 background 标记：那一列已经在库里（0024 就允许
    // `synthetic`），而“这次 run 是被通知起来的”在 portal 侧可验；靠调用方自称就变成「客户端说不是
    // 通知 run 就放行」，链长上限又没人守。整条 synthetic 都拒（不只 background）：synthetic 作为父
    // 目前只有宏/审查/教练督促三类，它们都不该衍子，而子衍子会绕过 T7 的容量闸（它按父 run 数）。
    // 409 + `retryable:false`：agentd 不重试 4xx，而重试也不会变成可派生。
    if (gate.trigger_kind === 'synthetic') {
      throw new InternalError(409, 'subagent_notify_run_no_children', '通知 run（synthetic）不能再派生子 run', {
        details: { parent_run_id: parentRunId, trigger_kind: 'synthetic', retryable: false },
        en: 'a synthetic notification run cannot spawn a subagent session',
      });
    }
    // 子的 `review_only` 继承父（父 ticket 的同一语义：只读审查 run 的子也不得拿到写权限）。
    const parentReviewOnly = gate.review_only === true;
    // 父租约 + 父 run 状态 = 子会话 INSERT 的谓词（见上面那段注释）：一条语句、同一个快照，无锁。
    // ⚠ 状态必须与租约**同一条谓词**（评审 cp-2612261654 P1）：上面那道 `parentGate` 复核是独立
    //   查询，它与本语句之间 `stopSession` 可以把父 run 改成 `cancelling` 而**保留租约**（留给 worker
    //   上报终态，`sessions.js:1494-1511`）⇒ 「租约仍在」在谓词快照里为真，子照样会被建出来。
    //   取消中的父不该再生子（用户已按了停，新增的子没人收敛），所以状态进入谓词。
    const inserted = await client.query(
      `INSERT INTO chat_sessions (id, user_id, project_id, cwd, title, kind, parent_session_id, parent_run_id)
       SELECT $1, $2, $3, $4, '', 'subagent', $5, $6
        WHERE EXISTS (SELECT 1 FROM run_queue q JOIN runs r ON r.id = q.run_id
                       WHERE q.run_id = $7 AND q.claim_token = $8 AND q.lease_until > now()
                         AND r.status IN ('queued','running'))
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [childSessionId, ps.user_id, ps.project_id ?? null, ps.cwd ?? null, parentSessionId, parentRunId,
        parentRunId, token],
    );
    if (!inserted.rows?.[0]) {
      // 0 行有两个原因：① 父谓词不成立（租约过期**或父 run 已不在 queued/running**）② 撞主键（ON CONFLICT）。
      // 先判租约（只读、无锁）：不成立就 409 lease_lost；成立才走重放/冲突分支。
      // （极窄的并发情形：INSERT 的快照看到过期行 ⇒ 0 行，随后续租提交且 token 不变 ⇒ 这里却通过、
      //  而又读不到子会话行 ⇒ 落到 409 subagent_session_conflict。是可重试的误分类，不是越权。）
      await assertClaimToken(client, parentRunId, token);
      // P1（评审 cp-2612261654）：谓词为假但租约复核成立 ⇒ 剩下的可能就是**父 run 状态**：
      // `stopSession` 改 `cancelling` 时保留租约（`sessions.js:1494-1511`），所以租约还在不等于还能派生。
      // 不补这一刀，取消中的父会一路走进重放/冲突分支（对已存在的子回 200），而调用方拿到的答案
      // 与父的实际状态矛盾。只读、无锁（与上面 `parentGate` 同一口径），错误码与形状也与它一致。
      // 防线 2 在重放分支的同位版（评审 cp-2612261654）：谓词为假但租约复核成立 ⇒ 剩下的可能就是
      // **父 run 状态**（`stopSession` 改 `cancelling` 时保留租约，`sessions.js:1494-1511`）。
      // 不补这一刀，取消中的父会一路走进重放分支（对已存在的子回 200 + 活 token）。只读、无锁。
      const replayPreCommitStatus = await readParentRunStatus(client, parentRunId);
      if (!isParentSpawnable(replayPreCommitStatus)) {
        throw new InternalError(409, 'parent_run_not_active', `父 run 已不在可派生态（${replayPreCommitStatus}）`, {
          details: { parent_run_id: parentRunId, status: replayPreCommitStatus },
          en: `the parent run is no longer spawnable (status=${replayPreCommitStatus})`,
        });
      }
      // 重入（同一个 child_run_id 再要一次身份）：回读既有那一套，**含同一个 claim_token**。
      // ⚠ 撞的是**主键**，主键只证明「这个 uuid 已存在」，不证明它是**这个父**生的那个子。
      // 不核对就把既有 run 的 `claim_token` 回给调用方，等于把不相干 run 的写者凭证交出去——
      // 拿到它的人随后能对那条 run 做写者动作（fence 通过与否只看 token 对不对）。
      const owner = await client.query(
        `SELECT kind, user_id, parent_session_id, parent_run_id FROM chat_sessions WHERE id = $1`,
        [childSessionId],
      );
      const os = owner.rows?.[0];
      const mismatch = [];
      if (!os) mismatch.push('session_row_missing');
      else {
        if (os.kind !== 'subagent') mismatch.push(`kind=${os.kind}`);
        if (os.parent_session_id !== parentSessionId) mismatch.push(`parent_session_id=${os.parent_session_id}`);
        if (os.parent_run_id !== parentRunId) mismatch.push(`parent_run_id=${os.parent_run_id}`);
        if (os.user_id !== ps.user_id) mismatch.push(`user_id=${os.user_id}`);
      }
      if (mismatch.length > 0) {
        // 回滚而不是一起提交：这一发请求的语义是「我要我的子」，而 uuid 撞上了别人的行。
        throw new InternalError(409, 'subagent_session_conflict',
          'child_run_id 派生的子会话已存在，但不属于这个父（重放不能把别人 run 的 token 当结果返回）', {
          details: { session_id: childSessionId, mismatch, parent_run_id: parentRunId },
          en: 'the child session id already exists but was not spawned by this parent run',
        });
      }
      const existing = await client.query(
        `SELECT r.id AS run_id, r.status AS run_status, r.model, q.id AS queue_id,
                q.claim_token, q.lease_until,
                -- issue #261231-09（方案 C）：预写改 pending 后，子刚建、引擎尚未物化时没有 :input: 轮行；
                -- task 句的 messageId 此刻躺在 events 通道的 input-pending:<messageId> 行（取 event_key 后缀）。
                -- 已物化后 :input:/messages 通道在，COALESCE 优先取前者；两者都无 ⇒ NULL（task_anchor_missing）。
                COALESCE(
                  (SELECT split_part(t.dedup_key, ':input:', 2)
                     FROM transcript_rounds t
                    WHERE t.transcript_key = r.session_id::text AND t.dedup_key LIKE $2
                    ORDER BY t.round, t.append_seq LIMIT 1),
                  (SELECT split_part(e.event_key, 'input-pending:', 2)
                     FROM transcript_events e
                    WHERE e.transcript_key = r.session_id::text AND e.kind = 'input-pending'
                    -- #261231-09 评审 cp-2701011020：取最早 pending（= 首次 task），与上面 legacy
                    -- :input: 子查询的 ORDER BY t.round, t.append_seq LIMIT 1（最早）同口径；
                    -- 子会话被多次续发（多条 pending）时不能错取到最新那句。
                    ORDER BY e.append_seq ASC LIMIT 1)
                ) AS task_message_id
           FROM runs r JOIN run_queue q ON q.run_id = r.id
          WHERE r.session_id = $1
          ORDER BY q.created_at
          LIMIT 1`,
        [childSessionId, `${childSessionId}:input:%`],
      );
      // ⚠ `transcript_rounds.transcript_key` 是 **text**（它可以是 session id 也可以是 runId），
      //   而 `runs.session_id` 是 **uuid** ⇒ 子查询里的等值必须写 `r.session_id::text`（真 PG 直接
      //   报 42883 `operator does not exist: text = uuid`；假池不解析类型 ⇒ 只有真库能挡住）。
      const row = existing.rows?.[0];
      // 幂等判据①（**事务内**读，与上面同一个快照）：取子会话已存的那句 task，走的是 claim 取
      // ticket.task 的同一条取文路（`fetchInputTextByMessageId` ⇒ `<子会话>:input:<messageId>` 点查）。
      let storedTask = null;
      if (ticketMode && row?.task_message_id) {
        storedTask = await fetchInputTextByMessageId(client, {
          sessionId: childSessionId, messageId: row.task_message_id,
        });
      }
      await client.query('COMMIT');
      committed = true;
      // 防线 3（提交后复核，评审复审 cp-2612261713）：重放不建行，但也不能在父已不可派生时回
      // 「200 + 活的 claim_token」。这里不补偿：子的存在不是本次提交造成的，它的停止归 #1302
      // （T6 级联停止）；本端点只负责不再把它当成「可以接着用」的答案交出去。
      //
      // 与并发补偿的交错（评审 cp-2612261730 P1 + cp-2612261741，语义在此定死）：请求 A 刚 COMMIT
      // 还没做它的提交后复核时，本重放可能读到父仍 `running` ⇒ 这里放过、回 200 + **队列行上现存的
      // 那个 token**。⚠ 不说「当时有效」：重放的回读 SQL（上面的 `FROM runs r JOIN run_queue q …
      // WHERE r.session_id = $1`）**不筛 `q.lease_until > now()`** ⇒ 回来的 token 可能已过租约期，
      // 持有者一用就 `lease_lost`（其它端点 409，`heartbeat` 是 200 + `runs[].lease='lease_lost'`）。
      // 随后 A 的补偿会把这个子的 `claim_token` 清掉 ⇒ 那个 token 也不再能通过之后的任何校验；
      // 但「检查已过、INSERT 才执行」的在飞那一笔不在保证内（见 `compensateAbandonedChildRun` 注释）。
      // 看到 `cancelling` 则直接 409。两种答法都合法：它们与「子已建好、随后父被取消」语义等价
      // ——子本来就该停。
      const replayPostCommitStatus = await readParentRunStatus(pool, parentRunId);
      if (!isParentSpawnable(replayPostCommitStatus)) {
        throw new InternalError(409, 'parent_run_not_active', `父 run 已不在可派生态（${replayPostCommitStatus}）`, {
          details: { parent_run_id: parentRunId, status: replayPostCommitStatus },
          en: `the parent run is no longer spawnable (status=${replayPostCommitStatus})`,
        });
      }
      if (!row) {
        // 会话行在而 run/queue 不在：只有「有人手工删过 run 行」能走到这里。不猜、不补建
        // （补建会让两个 run 共用一个会话，而 `runs_one_active_per_session` 只允许一个活跃 run）。
        throw new InternalError(409, 'subagent_session_conflict',
          '子会话已存在但没有 run 行（历史数据被手工改动过），无法幂等重放', {
          details: { session_id: childSessionId },
          en: 'subagent session exists without a run row; cannot replay idempotently',
        });
      }
      if (ticketMode) {
        // 幂等判据①：同一个 `child_run_id` 换了句 `task` ⇒ 调用方记错了自己说过什么。
        // 不能默默返回旧的那句：引擎拿到的是旧 task，而调用方以为新 task 在跑。
        if (storedTask !== taskText) {
          throw new InternalError(409, 'idempotency_conflict',
            '同 child_run_id 的 task 与首次不一致（重放不改写已落的任务）', {
            details: {
              session_id: childSessionId,
              run_id: row.run_id,
              reason: row.task_message_id == null ? 'task_anchor_missing'
                : storedTask == null ? 'task_unreadable' : 'task_mismatch',
              stored_length: storedTask?.length ?? 0,
              requested_length: taskText.length,
            },
            en: 'the task sent for this child_run_id differs from the one already stored (a replay never rewrites the task)',
          });
        }
        // 幂等判据③：子已终态 ⇒ **不回空 `claim_token`**。终态会释放租约（`claim_token` 被清），
        // 而 `runner/agentd.js` 对 `claim_token` 不是非空字符串的响应直接判
        // `subagent_session_malformed`——拿一个错误码当答案。它的真实语义是「这个子已经跑完了」，
        // 所以这里给一条说得出原因的 409（`retryable:false`，4xx 在 agentd 那侧不重试），
        // 终态正文由 T5 的子终态上行路径带（本单不负责）。
        if (row.run_status === 'finished' || row.run_status === 'failed') {
          throw new InternalError(409, 'subagent_session_finished',
            `子 run 已终态（${row.run_status}），不能重发身份`, {
            retryable: false,
            details: { session_id: childSessionId, run_id: row.run_id, status: row.run_status },
            en: `the child run already reached a terminal state (${row.run_status})`,
          });
        }
      }
      log?.log?.(`[internal] subagent session replayed: session=${childSessionId} run=${row.run_id} parent_run=${parentRunId}`);
      // 幂等判据②：重放分支到此为止——**不重写消息、不重算容量**（上面已在撞主键后直接进本分支，
      // 不跑数子那一条 SQL），只把既有那一套原样回出去。
      const replayedResponse = {
        session_id: childSessionId,
        run_id: row.run_id,
        claim_token: row.claim_token,
        lease_until: row.lease_until,
        replayed: true,
      };
      if (!ticketMode) return replayedResponse;
      return {
        ...replayedResponse,
        ticket: assembleSubagentTicket({
          queueId: row.queue_id ?? null,
          claimToken: row.claim_token,
          agentsMd: promptOverrides.agentsMd,
          enginePrompts: promptOverrides.enginePrompts,
          leaseUntil: row.lease_until,
          run: {
            id: row.run_id, session_id: childSessionId,
            model: row.model ?? null, cwd: ps.cwd ?? null,
          },
          project: subagentProjectOf(ps.cwd),
          message: { id: row.task_message_id ?? null, content: taskText, attachments: [] },
          reviewOnly: parentReviewOnly,
          user,
          baseDomain,
        }),
      };
    }

    // issue #261227-08：**累计子数上限已撤**（原 `SUBAGENT_MAX_CHILDREN_PER_PARENT_RUN = 32` 那条
    // 「先数再插」的 COUNT + 409 `child_capacity_full` 一并删）。并发闸留在 agentd，portal 不再按
    // 「这个父 run 历史上生过多少子」拒人——一个跑了几十个后台子的父不该被平台判超限。

    const runId = crypto.randomUUID();
    const childClaimToken = crypto.randomBytes(24).toString('base64url');
    // 新模式：先把 task 落成子会话的首条用户消息（顺序照 `sessions.js#postMessage`：
    // seq 分配 → 锚点行 → transcript 输入行 → run → 把消息行挂到 run 上）。
    // seq 走 `allocSeq`（与 run_events 共用 `chat_sessions.last_seq` 分配器，不自己 +1）。
    // `content` 与 postMessage 同口径：`messages` 只是锚点，正文真相在 transcript
    // （`getSession` 的投影把 `<子会话>:input:<messageId>` 行精确映射到这个锚点）。
    let childMessageId = null;
    if (ticketMode) {
      const seq = await allocSeq(client, childSessionId);
      const messageRow = await client.query(
        `INSERT INTO messages (session_id, seq, role, content, attachments)
         VALUES ($1, $2, 'user', '', $3)
         RETURNING id, seq, role, content, attachments, created_at`,
        [childSessionId, seq, JSON.stringify([])],
      );
      childMessageId = messageRow.rows?.[0]?.id ?? null;
      // dedupKey 的生成（`<key>:input:<messageId>`）、round 推导与幂等判据全部交给引擎
      // （`appendUserInputTurn` 是全站唯一入口，与 postMessage 同一个）。
      // 错误口径与 postMessage 一致：**不得把 400 升格成 500**。
      try {
        await appendUserInputTurn(client, { key: childSessionId, text: taskText, messageId: childMessageId });
      } catch (err) {
        if (err instanceof TypeError || err?.code === 'transcript_record_too_large') {
          throw new InternalError(400, 'validation_failed', `task 无法写入子会话账本：${String(err?.message ?? err)}`, {
            details: { field: 'task' },
            en: `the task cannot be written into the child session ledger: ${String(err?.message ?? err)}`,
          });
        }
        throw err;
      }
    }
    // `runs.model` 在 INSERT 里写定：子**不走 `tryClaim`**（队列行生下来就是 claimed），
    // 而 claim 那条 `UPDATE runs SET model = …` 对子永远不会发生 ⇒ 不写就是永久 NULL。
    // 取法与 claim 同源（`fdeActiveBindingModelNameSql` = 会话属主 active FDE 绑定的主模型名）。
    const runRow = await client.query(
      `INSERT INTO runs (id, session_id, status, trigger_kind, background, started_at, model)
       SELECT $1, $2, 'running', 'subagent', $4, now(), ${fdeActiveBindingModelNameSql('$3')}
       RETURNING id, model`,
      [runId, childSessionId, ps.user_id, isBackground],
    );
    if (ticketMode && childMessageId !== null) {
      // 消息行挂到子 run 上（与 postMessage 同一手法）：读侧要拿它做助手气泡的 run 归属。
      await client.query(`UPDATE messages SET run_id = $2 WHERE id = $1`, [childMessageId, runId]);
    }
    const queued = await client.query(
      `INSERT INTO run_queue (run_id, container_id, owner_container_id, claim_token, status,
                              attempts, max_attempts, claimed_at, lease_until)
       VALUES ($1, $2, $2, $3, 'claimed', 1, 1, now(), now() + interval '${LEASE_SECONDS} seconds')
       RETURNING id, claim_token, lease_until`,
      [runId, container.id, childClaimToken],
    );
    // 防线 2（提交前复核，评审复审 cp-2612261713）：语句谓词只覆盖它自己那个快照；从谓词求值到
    // 本事务 COMMIT 之间 `stopSession` 仍可提交 `cancelling`（保留租约）。READ COMMITTED 下每条语句看
    // 最新已提交快照 ⇒ 在**同一个事务里**、所有写入做完之后、COMMIT 之前再读一次，就能看见之前
    // 任何一次取消提交。看到不可派生态则抛 409：下面 `catch` 见 `committed=false` 会 ROLLBACK，什么都不落。
    const preCommitStatus = await readParentRunStatus(client, parentRunId);
    if (!isParentSpawnable(preCommitStatus)) {
      throw new InternalError(409, 'parent_run_not_active', `父 run 已不在可派生态（${preCommitStatus}）`, {
        details: { parent_run_id: parentRunId, status: preCommitStatus },
        en: `the parent run is no longer spawnable (status=${preCommitStatus})`,
      });
    }
    await client.query('COMMIT');
    committed = true;
    const issued = queued.rows?.[0];
    // 防线 3（提交后复核 + 补偿）：上面那道复核到 COMMIT 之间还剩一刀（毫秒级，但非零）。
    // 事务外重读看到的是**最新已提交**快照；若父已不可派生，立即把这个刚建的子收掉再报 409（否则
    // 库里留着一个永远不会有人跑的 running 子）。「补偿之后提交的那一次取消」仍是残留，归 T6。
    const afterCommitStatus = await readParentRunStatus(pool, parentRunId);
    if (!isParentSpawnable(afterCommitStatus)) {
      const compensated = await compensateAbandonedChildRun(pool, {
        runId, status: afterCommitStatus, log,
      });
      log?.log?.(`[internal] subagent aborted with parent: session=${childSessionId} run=${runId}`
        + ` parent=${parentRunId} parent_status=${afterCommitStatus} compensated=${compensated}`);
      throw new InternalError(409, 'parent_run_not_active', `父 run 已不在可派生态（${afterCommitStatus}）`, {
        details: { parent_run_id: parentRunId, status: afterCommitStatus, child_run_id: runId, compensated },
        en: `the parent run is no longer spawnable (status=${afterCommitStatus})`,
      });
    }
    log?.log?.(`[internal] subagent session created: session=${childSessionId} run=${runId} parent_run=${parentRunId} container=${container.id}`);
    const issuedToken = issued?.claim_token ?? childClaimToken;
    const issuedLease = issued?.lease_until ?? null;
    const createdResponse = {
      session_id: childSessionId,
      run_id: runId,
      claim_token: issuedToken,
      lease_until: issuedLease,
      replayed: false,
    };
    if (!ticketMode) return createdResponse; // 旧 agentd：响应形状逐字不变
    return {
      ...createdResponse,
      ticket: assembleSubagentTicket({
        queueId: issued?.id ?? null,
        claimToken: issuedToken,
        agentsMd: promptOverrides.agentsMd,
        enginePrompts: promptOverrides.enginePrompts,
        leaseUntil: issuedLease,
        run: {
          id: runId,
          session_id: childSessionId,
          // 以库里的值为准（RETURNING 那列）：绑定在事务中途被人换了也不骗调用方。
          model: runRow.rows?.[0]?.model ?? null,
          cwd: ps.cwd ?? null,
        },
        project: subagentProjectOf(ps.cwd),
        message: { id: childMessageId, content: taskText, attachments: [] },
        reviewOnly: parentReviewOnly,
        user,
        baseDomain,
      }),
    };
  } catch (err) {
    if (!committed) {
      try {
        await client.query('ROLLBACK');
      } catch { /* 连接已断：回滚由 Postgres 兜，这里不得盖掉原始错误 */ }
    }
    throw err;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------
// issue #1274（方案 B 第 1 张）：`PUT /api/internal/git-light`——容器内低权限 git 扫描上报的
// 「收工灯」**事实**落库（存储 = 迁移 0071 的 `git_light_snapshots`；契约见 docs/api/portal.md §9）。
//
// 为什么长这样（决策 D9 → 方案 B）：旧实现在 portal **宿主**以 uid=0 spawn `git status`，而 git 会执行
// **用户仓库** `.git/config` 里的 `core.fsmonitor` ⇒ 用户可控代码在宿主以 root 执行（#1272 已把整条路径
// 摘掉，`GET /api/git-light` 现恒返 ⚪）。方案 B 把「量仓库」搬进容器：容器内低权限扫描 → agentd 经 L3
// 上报 → 本函数落库 → 读侧（#1276）从库里读事实再算颜色。**本模块只收事实**：
//   · 颜色不在这里算（颜色 = 事实 + 用户旋钮的推导，落在库里就有两份真相）；
//   · 身份不在这里问（`fde_id = user.id` 由容器 token 推导，body 自称的 `fde_id`/`user_id`/`container_id`
//     一律 400——一旦接受，A 就能把快照写进 B 的灯里，而这条通道根本没有「谁有权写谁的灯」那层授权）；
//   · 时间不在这里问（`received_at` 由服务端 `statement_timestamp()` 写：「这盏灯多久没更新了」必须可信，
//     而扫描端的时间可能整体偏掉——那会让「5 分钟没更新」永远不成立，读侧的过期判据静默失效）。
// ---------------------------------------------------------------------------

/** 单次上报最多多少个仓库——与旧 `getGitLight` 时代的 `GIT_LIGHT_MAX_REPOS` 同值（同一物理上限：
 *  扫描端自己截断并如实报 `truncated_repos`，服务端**不静默截断**：静默截断会把「有仓库没看」
 *  这件事从事实上抹掉，而它正是灯该黄的那个判据）。 */
export const GIT_LIGHT_MAX_REPOS = 20;

/** `repos[].check_state` 值域。**含 `unknown` 之外的每个旧档位**（旧映射里 `unreadable`（仓库读不动）、
 *  `unchecked_partial`（本轮没查完）、`git_unavailable`（容器内没有 git）三档是「没判」的不同成因，
 *  读侧要按成因区分「灰」和「黄」，合成一档就分不开了）。 */
export const GIT_LIGHT_CHECK_STATES = Object.freeze(['ok', 'busy', 'unreadable', 'unchecked_partial', 'git_unavailable']);
/** `repos[].push_state` 值域。**`unknown` 在枚举里**——旧映射有这一档（拿不到 upstream 时不能承诺
 *  「已同步」，也不能报「有未推送」；缺了它就只能二选一，两个都是说谎）。 */
export const GIT_LIGHT_PUSH_STATES = Object.freeze(['synced', 'unpushed_or_diverged', 'unknown']);

/** body 顶层白名单（`cwd` + `base_version` + `facts`）。 */
const GIT_LIGHT_BODY_FIELDS = Object.freeze(['cwd', 'base_version', 'facts']);
/** `facts` 白名单。 */
const GIT_LIGHT_FACT_FIELDS = Object.freeze(['partial', 'git_available', 'outer_repo_covered', 'truncated_repos', 'repos']);
/** `facts.repos[]` 白名单（逐字对齐工单契约；**没有**文件名列表/diff/remote URL/stderr 的位置）。
 *  `head_sha` 是 PR #1385 评审补进的格位（#1244 切片 5 的文档门禁要把「目标 commit」钉在扫描侧的
 *  本地 HEAD，缺格时门禁只能永远 fail-closed）：采集侧 `runner/lib/git-light.js` 同步补采（纯文本读
 *  HEAD/ref，不跑 git 命令）；旧版采集端报不了这格 ⇒ 按未知键/缺键 400，错位第一天暴露（拒绝策略的
 *  理由见 `gitLightRejectUnknown`），下一轮新鲜上报即自愈。 */
const GIT_LIGHT_REPO_FIELDS = Object.freeze([
  'rel', 'branch', 'no_commits', 'has_content', 'nested_count', 'tracked_count', 'untracked_count',
  'status_truncated', 'check_state', 'push_state', 'has_remote', 'head_sha',
]);
/**
 * 客户端**不许**自己报的字段（评审口径：出现即 400，且要在白名单之前点名——白名单只会说「未知键」，
 * 而这里的报错要点名「这一格由服务端决定」，因为采集侧（#1275）最容易犯的正是顺手把 id/时间塞进 body）。
 */
const GIT_LIGHT_SERVER_OWNED_FIELDS = Object.freeze(['fde_id', 'user_id', 'container_id', 'received_at', 'checked_at']);
/** `rel` 的长度上限：路径来自磁盘，`PATH_MAX` 量级；这里取 1024 只为兜住「异常长名」，不是产品规则。 */
const GIT_LIGHT_REL_MAX_LEN = 1024;
/** `repos[].head_sha` 的形状：git 对象名（40 位小写十六进制），与文档门禁钉 commit 同一把尺
 *  （`application-transitions.js#COMMIT_SHA_RE`）。`null` = 「没有 HEAD 可读」（0 提交仓库、HEAD 形态
 *  不认识）——缺是事实不是漏报；形状不对（大写/短串/数字）就是说谎，400。 */
const GIT_LIGHT_HEAD_SHA_RE = /^[0-9a-f]{40}$/;

/** 400 `validation_failed` 的统一出口（`details.field` 点名，口径同其它 internal 端点）。 */
function gitLightInvalid(field, message, en) {
  throw new InternalError(400, 'validation_failed', message, { details: { field }, en });
}

/**
 * 未知键 ⇒ **400 拒绝**（而不是「按白名单丢弃 + 记 warn」）。选这条的理由写在这里，因为两种做法都成立：
 *   ① 丢弃会造出「上报 200、库里少一格」的静默错位：采集侧（#1275）把 `tracked_count` 误写成
 *      `tracked` 时，丢弃路线上它永远拿 2xx，而读侧（#1276）拿到的永远是 undefined ⇒ 灯按「无变更」亮绿。
 *      症状是**颜色不对**，没人会去查上报体；warn 在 agentd 的日志里，不在任何人的通路上。
 *   ② 本表是易失状态，重报代价 = 下一轮（同一节拍），所以拒绝没有实际代价；
 *   ③ 契约是跨进程的（worker / agentd / portal 三方版本不保证同步发布），400 让错位**在第一天**暴露，
 *      而静默兼容会让三方各自「看起来都成功」地把错位带上生产。
 */
function gitLightRejectUnknown(obj, allowed, prefix) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      gitLightInvalid(`${prefix}${prefix.endsWith('.') ? '' : '.'}${key}`,
        `未知字段 ${prefix}${prefix.endsWith('.') ? '' : '.'}${key}（白名单：${allowed.join(', ')}）`,
        `unknown field ${prefix}${prefix.endsWith('.') ? '' : '.'}${key} (whitelist: ${allowed.join(', ')})`);
    }
  }
}

function gitLightBool(obj, key, field) {
  if (typeof obj[key] !== 'boolean') {
    gitLightInvalid(field, `${field} 必须为布尔值`, `${field} must be a boolean`);
  }
  return obj[key];
}

function gitLightCount(obj, key, field) {
  const v = obj[key];
  if (!Number.isInteger(v) || v < 0) {
    gitLightInvalid(field, `${field} 必须为非负整数`, `${field} must be a non-negative integer`);
  }
  return v;
}

function gitLightEnum(obj, key, field, allowed) {
  const v = obj[key];
  if (typeof v !== 'string' || !allowed.includes(v)) {
    gitLightInvalid(field, `${field} 必须为 ${allowed.join(' / ')} 之一`, `${field} must be one of ${allowed.join(' / ')}`);
  }
  return v;
}

/** `rel`：仓库相对被扫描目录的路径（`''` = 外层仓库本身）。不许绝对、不许 `..`——它将来会被读侧
 *  拼成展示路径，放一个绝对路径进来就是把「扫别人的目录」写进事实。 */
function gitLightRel(obj, field) {
  const v = obj.rel;
  if (typeof v !== 'string') gitLightInvalid(field, `${field} 必须为字符串`, `${field} must be a string`);
  if (v === '') return '';
  if (v.startsWith('/')) {
    gitLightInvalid(field, `${field} 不得为绝对路径`, `${field} must not be an absolute path`);
  }
  if (v.split('/').some((seg) => seg === '..')) {
    gitLightInvalid(field, `${field} 不得含 ..`, `${field} must not contain ..`);
  }
  if (/[\x00-\x1f\x7f]/.test(v)) {
    gitLightInvalid(field, `${field} 不得含控制字符`, `${field} must not contain control characters`);
  }
  if (v.length > GIT_LIGHT_REL_MAX_LEN) {
    gitLightInvalid(field, `${field} 过长（上限 ${GIT_LIGHT_REL_MAX_LEN}）`, `${field} is too long (max ${GIT_LIGHT_REL_MAX_LEN})`);
  }
  return v;
}

/** 单个仓库条目：全部键**必须出现**（缺键 = 400）。要求 presence 而不是「缺省即 null」的理由与
 *  未知键同源：这是一份跨进程契约，让缺省生效就等于允许采集侧漏发字段而永远不报错。 */
function gitLightRepo(item, prefix) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) {
    gitLightInvalid(prefix, `${prefix} 必须为对象`, `${prefix} must be an object`);
  }
  gitLightRejectUnknown(item, GIT_LIGHT_REPO_FIELDS, prefix);
  for (const key of GIT_LIGHT_REPO_FIELDS) {
    // `head_sha` / `has_remote` 例外（PR #1385 评审 / fix-270102-32 B3）：两者都是后补的格位，旧版
    // agentd/worker 报不了 ⇒ 缺键按未知收（`head_sha`→null、`has_remote`→null）；升级顺序上 portal
    // 先于存量 FDE 容器换像，缺键 400 会把旧容器的整份 git-light 上报拒掉）；
    // 其余格位继续要求「全部出现」。
    if (key === 'head_sha' || key === 'has_remote') continue;
    if (item[key] === undefined) gitLightInvalid(`${prefix}.${key}`, `缺少 ${prefix}.${key}`, `missing ${prefix}.${key}`);
  }
  return {
    rel: gitLightRel(item, `${prefix}.rel`),
    branch: item.branch === null ? null : (() => {
      if (typeof item.branch !== 'string') {
        gitLightInvalid(`${prefix}.branch`, `${prefix}.branch 必须为字符串或 null`, `${prefix}.branch must be a string or null`);
      }
      return item.branch;
    })(),
    no_commits: gitLightBool(item, 'no_commits', `${prefix}.no_commits`),
    has_content: gitLightBool(item, 'has_content', `${prefix}.has_content`),
    nested_count: gitLightCount(item, 'nested_count', `${prefix}.nested_count`),
    tracked_count: gitLightCount(item, 'tracked_count', `${prefix}.tracked_count`),
    untracked_count: gitLightCount(item, 'untracked_count', `${prefix}.untracked_count`),
    status_truncated: gitLightBool(item, 'status_truncated', `${prefix}.status_truncated`),
    check_state: gitLightEnum(item, 'check_state', `${prefix}.check_state`, GIT_LIGHT_CHECK_STATES),
    push_state: gitLightEnum(item, 'push_state', `${prefix}.push_state`, GIT_LIGHT_PUSH_STATES),
    // `has_remote`（fix-270102-32 B3，PR #1420 评审 N1）：**缺键或显式 null 按 null（未知）收**（与下面
    // `head_sha` 同形：采集端可显式报「不知道」，不是谎话），与 false（「报了没有远端」）严格分开——
    // 读侧 `applications.js#kindFromSnapshotRow` 只认 `=== true`，null/false 都走保守判据；键在场且非 null
    // 时必须是布尔（谎话 400，与白名单「拒绝而不是丢弃」同口径）。
    has_remote: item.has_remote === undefined || item.has_remote === null ? null : gitLightBool(item, 'has_remote', `${prefix}.has_remote`),
    // `head_sha`：**缺键（旧版 agentd/worker 还没采这一格）按 null 收** —— 升级顺序上 portal 会先于存量 FDE
    // 容器换像，若缺键 400 会让旧容器的整份 git-light 上报被拒（灯直接熄）。键**在场**时形状不对（大写/短串/
    // 非 hex/数字）就是说谎 ⇒ 400（与白名单「拒绝而不是丢弃」同口径）。
    head_sha: item.head_sha === undefined || item.head_sha === null ? null : (() => {
      if (typeof item.head_sha !== 'string' || !GIT_LIGHT_HEAD_SHA_RE.test(item.head_sha)) {
        gitLightInvalid(`${prefix}.head_sha`, `${prefix}.head_sha 必须为 40 位小写十六进制或 null`,
          `${prefix}.head_sha must be a 40-character lowercase hex string or null`);
      }
      return item.head_sha;
    })(),
  };
}

/** `facts` 严格校验 + 规范化（返回**只含白名单键**、键序固定的对象 ⇒ 入库的 jsonb 形状可预期）。 */
export function validateGitLightFacts(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    gitLightInvalid('facts', 'facts 必须为对象', 'facts must be an object');
  }
  gitLightRejectUnknown(raw, GIT_LIGHT_FACT_FIELDS, 'facts');
  for (const key of GIT_LIGHT_FACT_FIELDS) {
    if (raw[key] === undefined) gitLightInvalid(`facts.${key}`, `缺少 facts.${key}`, `missing facts.${key}`);
  }
  if (!Array.isArray(raw.repos)) gitLightInvalid('facts.repos', 'facts.repos 必须为数组', 'facts.repos must be an array');
  if (raw.repos.length > GIT_LIGHT_MAX_REPOS) {
    gitLightInvalid('facts.repos',
      `仓库条数超过上限 ${GIT_LIGHT_MAX_REPOS}（超出部分应由扫描端截断并计入 truncated_repos）`,
      `facts.repos exceeds the limit of ${GIT_LIGHT_MAX_REPOS} (the scanner must truncate and count them in truncated_repos)`);
  }
  return {
    partial: gitLightBool(raw, 'partial', 'facts.partial'),
    git_available: gitLightBool(raw, 'git_available', 'facts.git_available'),
    outer_repo_covered: gitLightBool(raw, 'outer_repo_covered', 'facts.outer_repo_covered'),
    truncated_repos: gitLightCount(raw, 'truncated_repos', 'facts.truncated_repos'),
    repos: raw.repos.map((item, i) => gitLightRepo(item, `facts.repos[${i}]`)),
  };
}

/** `base_version` 归一：`null`/缺省 ⇒ 0（「我以为还没有快照」）；否则必须是非负整数。 */
function gitLightBaseVersion(v) {
  if (v === undefined || v === null) return 0;
  if (!Number.isInteger(v) || v < 0) {
    gitLightInvalid('base_version', 'base_version 必须为 null 或非负整数', 'base_version must be null or a non-negative integer');
  }
  return v;
}

/**
 * 一次快照上报的全部校验（不含 SQL）；返回 `{ cwd, baseVersion, facts }`。
 * 导出是为了判据能直接打在这一层（不碰池子），也是「契约的形状」唯一权威处。
 */
export function parseGitLightSnapshotBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    gitLightInvalid('body', 'body 必须为 JSON 对象', 'the body must be a JSON object');
  }
  // 服务端自管的字段先点名（在白名单之前）：见 `GIT_LIGHT_SERVER_OWNED_FIELDS` 的注释。
  for (const field of GIT_LIGHT_SERVER_OWNED_FIELDS) {
    if (body[field] !== undefined) {
      gitLightInvalid(field,
        `${field} 由服务端决定（身份取自容器 token，时间取自服务端时钟），不得由客户端上报`,
        `${field} is server-owned (identity comes from the container token, time from the server clock) and must not be reported`);
    }
  }
  gitLightRejectUnknown(body, GIT_LIGHT_BODY_FIELDS, 'body');
  let cwd;
  try {
    // 与 `chat_sessions.cwd` 同一把尺（`~/projects/<name>` 一级目录，拒 `.`/`..`/控制字符）。
    // 错误文案改写成 `cwd`：`SessionError` 的 `details.field` 是 `project_id`，而这里的字段名就叫 cwd，
    // 让客户端拿着 `project_id` 去改 body 里的 `cwd` 是白跑一趟。
    cwd = validateSessionCwd(body.cwd);
  } catch (err) {
    throw new InternalError(400, 'validation_failed', 'cwd 必须是 ~/projects/<name> 一级目录形式', {
      details: { field: 'cwd' },
      en: 'cwd must be a single-level directory of the form ~/projects/<name>',
    });
  }
  return { cwd, baseVersion: gitLightBaseVersion(body.base_version), facts: validateGitLightFacts(body.facts) };
}

/**
 * `PUT /api/internal/git-light` 的写入面。身份由 http.js 从容器 token 解出后传进来
 * （`user.id` 即 `fde_id`，本仓约定见 `port_allocations.fde_id`），**不要求** `X-Claim-Token`：
 * 快照不是 run 资源，它属于「这个 FDE 的这个目录」，任何一轮上报都有资格覆盖上一轮——
 * 拿租约当闸门反而会让大家都在跑的时候没人在报灯。
 *
 * **CAS 在一条语句里**（这是原子性的全部来源，拆成读-判-写就有竞态窗口）：
 *   `INSERT … ON CONFLICT (fde_id, cwd) DO UPDATE … WHERE git_light_snapshots.version = EXCLUDED.version - 1`
 * 其中 `EXCLUDED.version = base_version + 1`，于是：
 *   · **有行**：`WHERE` 要求「库里的 version 正好是客户端说的那一版」⇒ 对上了就 +1 写入，
 *     对不上（乱序/两个采集端）就 0 行 ⇒ 409；
 *   · **无行**：`ON CONFLICT` 的 `WHERE` 根本不参与，所以「还没有快照时 base_version 必须为 null/0」
 *     这一条改由 `INSERT … SELECT … WHERE $3 = 1 OR EXISTS (…)` 这个守卫承担（`$3 = base + 1`，
 *     故 `$3 = 1` ⇔ 客户端说「还没有」）。写成子查询守卫而不是先读一次，是为了**整条写入仍是一条语句**：
 *     先读后写的那条读语句看不见「读之后才提交的第一份快照」，会把那条合法上报错杀成 409。
 * `rowCount === 0` ⇒ 冲突：回读当前 version（无行报 0）后抛 409 `version_conflict` + `details.current_version`，
 * 让采集侧下一轮直接以真相为 base，不需要任何重试队列（快照是易失状态，「丢掉一份」的正确归宿就是被
 * 下一份覆盖——这正是评审 2026-12-25 说**不要** `report_id` 的原因）。
 */
export async function putGitLightSnapshot(pool, { user, body = {} } = {}) {
  const { cwd, baseVersion, facts } = parseGitLightSnapshotBody(body);
  const fdeId = user?.id ?? null;
  const nextVersion = baseVersion + 1;
  const res = await pool.query(
    `INSERT INTO git_light_snapshots (fde_id, cwd, version, facts, received_at)
          SELECT $1::uuid, $2, $3::bigint, $4::jsonb, statement_timestamp()
            WHERE $3::bigint = 1
               OR EXISTS (SELECT 1 FROM git_light_snapshots g
                           WHERE g.fde_id = $1::uuid AND g.cwd = $2)
     ON CONFLICT (fde_id, cwd) DO UPDATE
            SET version = git_light_snapshots.version + 1,
                facts = EXCLUDED.facts,
                received_at = EXCLUDED.received_at
          WHERE git_light_snapshots.version = EXCLUDED.version - 1
     RETURNING version, received_at`,
    [fdeId, cwd, nextVersion, JSON.stringify(facts)],
  );
  const row = res.rows?.[0];
  if (!row) {
    const cur = await pool.query(
      `SELECT version FROM git_light_snapshots WHERE fde_id = $1 AND cwd = $2`,
      [fdeId, cwd],
    );
    const currentVersion = cur.rows?.[0] ? Number(cur.rows[0].version) : 0;
    throw new InternalError(409, 'version_conflict',
      `base_version=${baseVersion} 与当前快照版本不符（当前 ${currentVersion}）`,
      {
        details: { current_version: currentVersion, base_version: baseVersion },
        en: `base_version=${baseVersion} does not match the current snapshot version (${currentVersion})`,
      });
  }
  // ⚠ 这里**不**用 `container.id`：快照属于「FDE + 目录」而不是「容器 + 目录」（表里没有 container_id 列）。
  // 容器只是它的搬运工——把容器 id 写进表会让「换容器后灯灭」被误读成数据丢失，而它其实只是 base_version
  // 在新容器里从 0 重新开始（⇒ 第一次上报走 409，采集侧拿 `current_version` 重试一次就好）。
  return {
    version: Number(row.version),
    received_at: row.received_at instanceof Date ? row.received_at.toISOString() : String(row.received_at),
  };
}
