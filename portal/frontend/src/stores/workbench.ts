// 工作台 store（pinia，setup 写法）：portal/static/index.html 内联 JS 的
// initWorkspace/loadSessions/openSession/send/stop/refreshSession/resetSessionView/
// saveDraft/notifyRunEnd 逐行平移（issue #61 P2）。
// issue #84 P5（目录即项目，feat-260924-02）：项目注册实体退役——projects/projectId 改为
// applications/applicationCwd（GET /api/dirs 枚举 ~/projects/ 一级目录 + 运行态计数）；
// switchProject → selectApplication；createProject → createApplication（POST /api/sessions {cwd}，服务端 mkdir）；
// 会话列表按 cwd 过滤（?cwd= 参数 + 响应 cwd 防御性客户端过滤）。
//
// 路由不在本 store 内：深链/回退由 WorkbenchView 监听路由参数驱动（#/session/<id> 迁入
// vue-router，见 M3）；store 通过 onClearRoute 钩子请视图清路由（等价旧 clearRoute()）。
// SSE 协议状态在 useEventStream composable 内（M1）。
import { defineStore } from 'pinia';
import { computed, onScopeDispose, ref, watch } from 'vue';
import { api, ApiError, getSessionCoach, normalizeCoach, patchSessionTitle, postSessionAiTitle, toDisplayText, type CoachDTO } from '../api';
import { projectionRoundToken, runSegment, toolCardKey as buildToolCardKey } from '../lib/toolCardKey';
import { i18n } from '../i18n';
import { useEventStream, RUN_FAIL_REASONS, type CardAlias, type ReplayMode, type RunEndPayload, type RunHistoryEvent, type StreamStatus } from '../composables/useEventStream';
// issue #282：会话页动量状态条的状态机（SSE 逐帧喂；组件只读派生视图，见 components/RunStatusBar.vue）。
import { createRunMomentumFeed } from '../composables/useRunMomentum';
// issue #592：子 run 活动面板的数据层（名册端点轮询）。**宿主是 store 而不是组件**：徽标在
// `RunStatusBar` 尾部、面板在 `WorkbenchView` 的状态条下方——两边必须读同一份账（两份实例 = 两份轮询）。
import { useDelegateActivity, type DelegateActivityItem } from '../composables/useDelegateActivity';
import { renderMarkdown } from '../lib/markdown';
import { APP_NAME_RE, SESSION_TITLE_MAX_LEN } from '../lib/constants';
// issue #85：工具卡片折叠记忆的会话级复位（挂在各 resetStreamState 宿主调用点）。
import { clearExpandedToolCalls } from '../lib/toolCallExpansion';
// issue #1213 分页切片 3：目录下拉改页码式（`GET /api/dirs?page=&page_size=` → `{items, pagination}`）。
import { clampPageOf, legacySinglePageMeta, normalizePagination, type PaginatedResponse } from '../lib/pagination';
// issue #1244 §8.5：应用列表端点唯一拼法（`/api/dirs` 退役，书架注册表成为唯一数据源）。
import { APPLICATIONS_PATH } from '../api/applications';
// #449：换账号复位要把登录第二步的待决凭证（pending_token/factor）一起清掉——它住在 auth store。
// 方向只有这一个（workbench → auth）：反向 import 会把整个工作台面拖进登录页首屏 chunk，
// 理由与 lib/userScope.ts 头注同源。
import { useAuthStore } from './auth';
// #451：`compactionStats` 观测面（会话头部的压缩累计行）——DTO 归一化走纯函数，模板不碰脏值。
import { normalizeSessionCompaction, type SessionCompaction } from '../lib/compactionSummary';
// #816 第③步：`session.folds`（会话级折叠索引）的读侧收窄与派生（常驻条 / 面板 / 竖串都吃这一份）。
import { normalizeSessionFolds, type FoldEntry } from '../lib/foldIndex';
// issue #802：run 错误文案映射（与 `useEventStream` 的 `run_end` 红面同一份），桌面通知用它才能与界面对齐。
import { runErrorText } from '../lib/terminationReasons';

// 用户可见文案取词（issue #101 P2）：Pinia setup store 不是组件 setup 上下文（useI18n 会抛
// MUST_BE_CALL_SETUP_TOP，且组件作用域 composer 语义不符），故统一走 i18n.global.t。
// 响应式：t() 内部读取 locale 响应式 ref，故在 computed / 模板函数中取词会随切语言自动更新；
// 错误行/通知正文属「事件发生时快照」，不回溯翻译（可接受）。
const t = i18n.global.t;

/**
 * issue #592：**已打开的子 run 只读抽屉**（设计 §4.3 的实现约束）。
 *
 * 原来这份状态是 `StreamPanel.vue` 的组件内 `ref`，只有工具卡一个入口写得动。活动面板的「查看」
 * 是第二个入口 ⇒ **必须上提成共享状态**：否则要么复制第二个抽屉实例（得到两份轮询、两套 abort、
 * 两份 state ⇒ 设计 §8.3 点名的坑），要么第二个入口点了没反应。
 * 抽屉的**挂载点仍然只有一处**（`StreamPanel.vue` 模板底部），变的只是「谁能写它」。
 */
export interface DelegateViewerState {
  parentRunId: string;
  childRunId: string;
  label: string;
  termination?: string;
}

/**
 * issue #236：历史端点响应期合成的**终态状态项**类型（`GET /api/sessions/:id/events/history`）。
 * 名字**故意不叫 `run_end`**：`run_end` 是实时 SSE 的运行态语义事件，绝不进历史白名单（#217 / #236
 * 红线）；本项是后端从 `runs.status` + `runs.termination` **投影**出来的展示项，与 #300 的
 * `partial_output` 同一种存在方式（不落库、不进 SSE、不进 `EVENT_TYPES` / `HISTORY_REPLAY_TYPES`）。
 * ⇒ 宿主在归并循环里**于 `replayEvent` 之前**分流（见 `openSession`）。
 */
export const RUN_TERMINATION_TYPE = 'run_termination';

/** 目录项（GET /api/applications 的目录派生腿；issue #1244 §8.5：`/api/dirs` 已退役返 410）。 */
export interface ApplicationInfo {
  /** 注册表 ID（`app_…`）。合成行（深链兜底/新建目录）可能没有 ⇒ null；subject 绑定建会话需要它。 */
  id?: string | null;
  name: string;
  cwd: string; // 相对形式 ~/projects/<name>
  running_count: number;
  queued_count: number;
}

export interface Session {
  id: string;
  title?: string | null;
  title_source?: string | null; // issue #107：'manual'（手工改名）| 'auto'（自动标题）
  updated_at?: string;
  active_run_id?: string | null;
  cwd?: string; // issue #84 P5：会话绑定目录（响应带 cwd）
  /**
   * issue #528（`07` §21.4）：会话来源。`human`（默认）/ `macro:<宏名>`。
   * 以 `macro:` 开头的就是**宏自己起的会话** ⇒ 侧栏归入「自动化」分组（默认折叠），
   * 且**不允许用户发消息**（只读入口）。后端写入侧已给值（`sessions.js` 的 `origin: r.origin ?? 'human'`），
   * 旧后端缺键 ⇒ `undefined`，按普通会话处理（宁可归错到人这一边，也不把用户会话吞进折叠分组）。
   */
  origin?: string | null;
  /**
   * issue #1081：**派生值**——来自会话属主的 active FDE LLM 绑定（`fde_llm_bindings.main_model_name`，
   * 后端读时子查询，谓词与心跳同源），**不是** `chat_sessions.model` 列（那列已 legacy、不读不写）。
   * 语义口径：它回答「**下一个 run 会用哪个模型**」，**不是**「当前这个 run 正在用哪个」——后者
   * 前端拿不到（`runs` 表没有 model 列，`run_start` 不在 SSE 白名单，运行态语义事件一律不下发）。
   * 时间线：run 内部锁在 RUN_START 快照（`runner/worker.js` 的 `resolveRunModel` 只算一次）；
   * 改绑定后最多一个心跳（默认 15s）对**下一个** run 生效；界面只在 openSession / refreshSession
   * （run 终态补拉）时重取 ⇒ 长 run 进行中本值不自己变。无 active 绑定 ⇒ `null`；旧后端缺键 ⇒ `undefined`。
   */
  model?: string | null;
  /** issue #197：会话消息数（后端 listSessions COUNT 全量 messages 行、含 synthetic，
   * 与头部状态行 sessionStats 同源口径）；旧后端/其列表外来源（createSession 响应）可能缺失 → 不显示。 */
  message_count?: number;
  /** issue #370：未投递的输入队列 `{steering, follow_up}`（**仅会话详情**带；列表响应不带）。
   *  旧后端无此字段 ⇒ normalizeQueuedSnapshot 退化成空队列，additive 兼容。 */
  queued_messages?: unknown;
  /** #451：压缩层累计观测（**仅会话详情**带；一条 compactionStats 都没有 ⇒ 键整个缺席）。
   *  形状 `{rounds, layers:{<layer>:{triggered,tokensSaved}}, tokensSaved, lastRound}`；
   *  声明成 `unknown` 是故意的——网络来的 DTO 一律过 `normalizeSessionCompaction` 收窄，不信类型。 */
  compaction?: unknown;
  /** #816 第②步：会话级折叠索引（**仅会话详情**带，且**恒在**——无折叠为 `[]`，与 `compaction` 的
   *  「键缺席而非零」不同）。形状 `{round,from,to,rounds,title?,summary?,origin?,toolCalls?,truncated?}`，
   *  同样声明成 `unknown`：网络来的 DTO 一律过 `normalizeSessionFolds` 收窄，不信类型。 */
  folds?: unknown;
  /** coach（feat-261130-17，设计稿 §8）：进度教练态，与 `PUT /api/sessions/:id/coach` 的响应**同形**。
   *  **仅会话详情带；列表不带**（同 `compaction` 那一族的口径），旧后端缺这个键 ⇒ 当没有（chip 画「关」）。
   *  同样声明成 `unknown`：网络来的 DTO 一律过 `api.ts` 的 `normalizeCoach` 收窄，不信类型。 */
  coach?: unknown;
}

/**
 * issue #188：DTO 透传的上游投影工具调用（`DisplayTurn.toolCalls[]` 逐字）。`id` 可选（provider 决定，
 * 可缺失/可重复）；erix-agent 0.16.0 为每个 toolCall 提供稳定的视图键 `key`（单次投影内唯一、同输入
 * 确定性、由输入位置生成——**不是持久 ID、也不是 provider `tool_use.id`**），上游 #100 由此交付。
 * 预览长度上游已定（args 120 / result 400）。
 */
export interface ProjectedToolCall {
  key?: string;
  name: string;
  id?: string;
  argsSummary?: string;
  resultPreview?: string;
  isError?: boolean;
  /**
   * issue #299（erix-agent 0.20.0 / guide §7）：**只在两种特殊状态下存在**——`intercepted`（审计拦截）
   * 与 `interrupted`（续跑改写）；普通成功/失败的块上该键**缺席**（不是空串、不是 `ok`）。
   * ⚠ 不得把「字段在不在」当「这个块值得关注」的判据，要判就拿值比
   * （`lib/toolSummary.ts#isSpecialExecutionStatus`）。
   */
  executionStatus?: string;
  /**
   * erix-agent 0.20.0 起上游投影**自己就带** `toolCallKey`（一次被接受的调用的耐久身份键，
   * 跨 resume 稳定）。本单**不接进卡片身份**：我们的 §8.5 身份仍是投影自造的 `key` + provider
   * `tool_use.id`，接不接 `toolCallKey` 是单独的设计决定（见 `portal/src/session-view.js` 同注）。
   */
  toolCallKey?: string;
  /**
   * 耗时（毫秒）。**只有一个来源**（#283 → #299 → #303）：erix-agent 0.20.0 起**引擎投影自己带**的
   * `durationMs`（`erix.durationMs` 的投影）。#299 期间宿主曾在投影缺省时按 `(run_id, call_id)` 从自家
   * `tool_calls.duration_ms` 回落 join，**#303 起该回落已退役**（引擎 0.34.0 不再写旧键，宿主列不再
   * 是 DTO 的时长来源）。投影不带 ⇒ DTO **不出现该键**（0.20.0 明说「缺失=不知道」，**绝不写 0**）；
   * 前端只在卡片现有 `dur` 为空时用它。T1 之前的记录上引擎那一路是直接缺省的（不合成）。
   */
  durationMs?: number;
}

/**
 * issue #189：助手消息 DTO 的折叠段信息（后端契约：只在有折叠时出现，无则不写 `folded` 键）。
 * 字段名与上游一致（foldedRoundRange / navigationRecord / foldedPayloadMessages / round），原样透传；
 * `navigationRecord` 本单不渲染，原样存着即可。
 * `round`（#189 收尾）= 该折叠行**自己**的 round（「查看原文」端点的查询键）；
 * `foldedRoundRange` 是**被折叠的轮范围**，两者语义不同，不可拿 range 代替 round 去查端点。
 */
export interface FoldedInfo {
  text: string;
  foldedRoundRange?: { from?: number; to?: number };
  navigationRecord?: unknown;
  foldedPayloadMessages?: number;
  round?: number;
  /**
   * issue #390（#390-A，与后端并行）：上游是否真的给了 {action, note} 摘要。
   * `false` = 上游写的是字面量 "missing"，摘要区只是重复标题 ⇒ 前端不画 ▾/摘要区（「查看原文」照旧）。
   * **键缺失**（旧 DTO / 其他路径）≠「没有摘要」，前端按「有摘要」处理保持现状。
   */
  hasSummary?: boolean;
  /**
   * issue #440：账本 `record.foldedFacts.text` 逐字透传（`fold-llm` 下就是那份语义摘要正文）。
   * **键缺失** = 旧账本 / 这次折叠没产出替代物（不是空串）⇒ 横幅退回 #390-A 的两态。
   * ⚠ 它与 `hasSummary` 回答的是两个问题：`hasSummary` 读 `record.summary`（fold-llm 恒 `"missing"`
   * ⇒ false），本键读 `foldedFacts` ⇒ #440 的病症就是「`hasSummary:false` 而本键非空」。
   */
  summaryText?: string;
  /**
   * issue #440：`record.foldedFacts.source`（后端只放行 `'llm' | 'statistical'`；不认识的形态整个键
   * 缺席）。三态横幅的判据：`'llm'` = LLM 语义摘要，`'statistical'` = 只有机械替代物。
   */
  summarySource?: 'llm' | 'statistical';
  /**
   * issue #440：账本的 `foldedFacts.truncated === true`（语义摘要被 2048 B 上界削过尾）。
   * **只在真夹断时出现**（不写 `false`）⇒ 键缺席 = 没夹断或不知道。
   */
  truncated?: boolean;
}

/** #370：一条待发送输入（`queued_inputs` 的一行投影）。 */
export interface QueuedInputItem { id: string; content: string }
export interface QueuedSnapshot { steering: QueuedInputItem[]; follow_up: QueuedInputItem[] }

/**
 * 队列快照归一化（纯函数）：后端与 SSE 都给 `{steering, follow_up}`，元素可能是
 * `{id, content}`（详情快照 / 入队后）或裸字符串（`clear_queue` 的返回，pi 同形状）。
 * 旧后端没有这个字段 ⇒ 一律退化成空队列（additive 兼容，前端不得因此报错）。
 */
export function normalizeQueuedSnapshot(raw: unknown): QueuedSnapshot {
  const pick = (v: unknown): QueuedInputItem[] => Array.isArray(v)
    ? v.map((it, i) => typeof it === 'string'
      ? { id: `text-${i}`, content: it }
      : { id: String(it?.id ?? `text-${i}`), content: String(it?.content ?? '') })
      .filter((it) => it.content !== '')
    : [];
  const o = (raw ?? {}) as Record<string, unknown>;
  return { steering: pick(o.steering), follow_up: pick(o.follow_up) };
}

export interface ChatMessage {
  id: string;
  role: string;
  content: string;
  synthetic?: boolean;
  // issue #346：这句用户输入所属的 run 在起跑前就被停止（迁移 0050 `messages.cancelled_at`）。
  // 后端契约：**只有真被标记才写 `cancelled:true`**（未标记不写键，缺席 ≠ false，同 textualized 规矩）；
  // **界面侧不过滤**（引擎侧的不可见在 store 里）⇒ 这句照旧上屏，只加删除线 + 一行说明。
  cancelled?: boolean;
  run_id?: string | null;
  seq?: number; // issue #89：刷新后历史归并回放（与 run_events 共用分配器，按 seq 穿插）
  // issue #188：上游投影字段逐字透传（有则出现、无则不写键）。加载/刷新路径据此重建工具卡片与推理。
  toolCalls?: ProjectedToolCall[];
  reasoning?: string;
  blocks?: unknown[]; // 原始 content blocks（全文在此；卡片预览已由上游截断，本单不渲染）
  turnKeys?: string[]; // 0.16.0：聚合进本 run 的助手轮视图键（`turn.key`，逐字透传）
  // issue #189：折叠段（compaction）摘要（有折叠才出现）；渲染为独立横幅，绑定在该助手消息上。
  folded?: FoldedInfo;
  // issue #243：这条助手终稿的正文是**被文本化的工具调用**（模型把 tool call 吐进正文，run 仍正常结束）。
  // 后端契约：**有诊断才写 `textualized_tool_call:true`**（无则不写键，缺席 ≠ false）⇒ 前端画中性状态词。
  textualized_tool_call?: boolean;
  // issue #282：锚点行的创建时刻（对话流 DTO 原样透传，`portal/src/session-view.js:473`）。
  // 缺失/脏值一律不猜（`lib/messageTime.formatMessageTime` 只认非空字符串）。
  created_at?: string;
}

/**
 * issue #189：原文端点（GET /api/sessions/:id/folded/:round）返回的 DisplayTurn 形状。
 * 本单只渲染 `text`（纯文本），其余字段原样保留不解读。
 */
export interface FoldedOriginalTurn {
  text?: string;
  /** #384：渲染要用得上三类“不是正文”的内容（旧实现只看 `text`，把有工具调用的轮画成空行）。 */
  role?: string;
  reasoning?: string;
  toolCalls?: Array<{ name?: string; argsSummary?: string; isError?: boolean; resultPreview?: string }>;
  // ↑ issue #387：`resultPreview`（上游 400 字预览）以前只在注释里，现在重建路会把它填上——
  // **配不上结果时这个键缺席**（不是空串），所以渲染侧要按「缺键就不画」处理，不得拿它当「有结果」的判据。
  // 主消息流（`messages[].toolCalls`）早就在送这个键（#188），只是原文面从来没填过。
  [key: string]: unknown;
}

/**
 * 原文懒加载状态：missing=后端 404（#375 后语义收窄为「range 与归档两条路都没有正文」，
 * 友好提示不抛红）；error=其他错误（可重试）。
 * `source`/`truncated`/`droppedMessages` 是 #375 新增的**可选**键（旧后端不返 ⇒ undefined ⇒
 * 组件不渲染截断说明，向后兼容）。`source='rebuilt'` = 原文是按 `foldedRoundRange` 从账本重建的。
 */
export type FoldedOriginalState =
  | { status: 'loading' }
  | { status: 'loaded'; turns: FoldedOriginalTurn[]; source?: 'rebuilt' | 'archive'; truncated?: boolean; droppedMessages?: number }
  | { status: 'missing' }
  | { status: 'error'; message: string };

/** 消息流渲染单元（旧版 DOM 追加序的数组等价）。 */
export type StreamEntry =
  // issue #282：`createdAt` = DTO `created_at` 原值（缺失就是 undefined ⇒ 消息行不出时刻）。
  | { kind: 'msg'; id: string; role: string; synthetic: boolean; text: string; html: string | null; sessionId: string | null; createdAt?: string; textualized?: boolean; cancelled?: boolean }
  // issue #189：折叠横幅独立 entry（**方案说明**：独立 kind 而非在 msg entry 加 folded 字段——
  // msg 分支渲染 .msg 气泡，加字段会诱导把横幅画进气泡内；独立 kind 天然渲染成独立分隔条
  // （非 .msg 类），并与该助手消息绑定（id=消息 id，排在正文气泡前）。renderedIds 去重、
  // 消息顺序、会话切换复位都自动沿用既有链路。）
  | { kind: 'folded'; id: string; sessionId: string | null; folded: FoldedInfo }
  | { kind: 'sep'; text: string; variant?: 'judge' }
  | { kind: 'syserr'; text: string }
  | { kind: 'tool'; callId: string }
  | { kind: 'reasoning'; id: string; text: string }
  // copilot 独立验收 #513 的 E 条：`runId` = **这段流式正文属于哪个 run**（`null` = 未知，旧后端
  // 帧不带 `run_id`）。撤掉这份气泡时它是必核对的第二把尺——只比文本会跨 run 误删（见 store 里
  // `deltaIdentity` 旁那段）。写成可选是为了不让一个新增字段去动既有 UI/测试的字面量形状。
  | { kind: 'delta'; text: string; runId?: string | null }
  // issue #300：被停止/失败的 run **零助手锚点**（runner 的 catch 固定 final_text:''），而正文区
  // 本来就只从 messages 锚点渲染 ⇒ 界面上这次 run 一片空白。历史端点把它的 assistant_delta 按 seq
  // 聚合成一条合成项 partial_output（**不落库、不进 SSE**），本 kind 就是它在展示层的落点：
  // **中性助手气泡**（不是红色 .syserr：「只剩半截正文」不是错误），id=partial:<run_id> 幂等去重。
  | { kind: 'partial'; id: string; text: string; truncated: boolean; placeholder?: boolean; sessionId: string | null };

interface SessionDetail {
  session: Session & { active_run_id?: string | null };
  messages: ChatMessage[];
  last_seq: number;
  /** 试用台账 #10：keyset 分页游标——后端还有更早消息时为「本批最老一条的 seq」，null/缺失 = 已到底。 */
  next_cursor?: number | null;
}

interface WorkbenchHooks {
  /** 等价旧 clearRoute()：请路由层清掉 #/session/<id>（视图注入 router.replace('/')）。 */
  onClearRoute?: () => void;
  /** 深链跨项目解析后写回 #/session/<id>（旧版 replaceState 恢复深链的等价）。 */
  onDeepLinkRestored?: (sid: string) => void;
}

// 模块级钩子（视图在挂载时注入 router 回调；单测可覆写）。store 保持 router 无关。
let workbenchHooks: WorkbenchHooks = {};
export function setWorkbenchHooks(h: WorkbenchHooks): void {
  workbenchHooks = h;
}

/**
 * issue #188 工具卡片身份（**投影路径**）。issue #279 后与实时路共用 `lib/toolCardKey.ts` 那一把尺：
 *   * `id` 在 ⇒ 身份 = `<run_id>:<轮号>:<id>`。轮号**不伪造**：取上游投影键 `call.key` 自带的轮号段
 *     （erix-agent `projection.js:449-455`：`"<round>#<recordIndex>:<entryIndex>:t<i>"`，轮号缺位时
 *     上游自己写 `?`）——它与实时路观测到的 `round_start.round` 是引擎同一个轮计数器，所以实时卡片
 *     与刷新后的投影卡片仍归并成一张（§8.5「与实时 `tool_call_id` 同源 ⇒ 天然归并」仍成立，只是
 *     现在多了一段轮号）。同时把 `id`/`run_id` 作为**关联别名**交给下游索引：两路轮号真对不上时
 *     （实时漏收 round_start）用索引归并，不得拿它造身份。
 *   * `id` 缺、`key` 在 ⇒ 直接用上游 `key`（§8.5，它本身就含轮号 ⇒ 跳轮不碰撞，无需再拼）。
 *   * 两者都缺 ⇒ `proj:<锚点 id>:<序号>` 兜底照旧。
 * ⚠ §8.5 那句「投影 `key` 不是持久 ID、也不是 provider `tool_use.id`」仍然成立：这里只**从它里
 * 面取轮号**，没有把它当跨投影耐久的身份。
 */
function toolCardIdentity(messageId: string, messageRunId: string | null | undefined, call: ProjectedToolCall, index: number): {
  key: string;
  alias?: CardAlias;
} {
  const id = typeof call.id === 'string' && call.id !== '' ? call.id : null;
  if (id !== null) {
    const roundToken = projectionRoundToken(call.key);
    return {
      key: buildToolCardKey(messageRunId, roundToken, id),
      alias: { key: buildToolCardKey(messageRunId, roundToken, id), runId: runSegment(messageRunId), roundToken, callId: id },
    };
  }
  if (typeof call.key === 'string' && call.key !== '') return { key: call.key };
  return { key: `proj:${messageId}:${index}` };
}

/**
 * issue #300：合成项 `partial_output` 的载荷取数（脏载荷一律退化）。
 * 与 lib/toolSummary.ts 同口径：**拿值比类型**，不 `String()` 兼平（对象 String() 出来就是
 * `[object Object]`，数字会变成「42」这种看起像正文的脏东西）。
 */
function partialText(payload: Record<string, unknown> | undefined): string {
  return typeof payload?.text === 'string' ? payload.text : '';
}

/** 同上：`truncated` 只认**真字面量 true**（缺键/脏值一律当「没截断」，不拿脏值冒充提示）。 */
function partialTruncated(payload: Record<string, unknown> | undefined): boolean {
  return payload?.truncated === true;
}

/**
 * copilot 最终验收 261115-01 第三轮的 **①**：**「这段正文的 run 身份未知」只有一个判据**。
 *
 * 这条链路上「不知道正文属于哪个 run」有**两种字面写法**，两者语义相同、值不同：
 *   · `null` —— 帧里根本没带 `run_id`（`useEventStream` 的归一化：`typeof d.run_id === 'string' && d.run_id !== '' ? … : null`）；
 *   · `'unknown'` —— `addPartialOutput` 的哨兵（`run_id` 缺失/脏值时条目 `id` 退化成 `partial:unknown`），
 *     它会经 `es.deltaRunId`／`es.activeRunId` 落到 `deltaEntry.runId` 上（服务端真发了一帧 `run_id:'unknown'` 就够）。
 *
 * 改前两处判据**各拿一把尺**：`claimedLater` 只认 `null`（`deltaEntry.runId == null`），`sameRun` 却把
 * `'unknown'` 当通配（`deltaOwner === 'unknown'`）⇒ 「出生身份 = `'unknown'`」这种**已知的未知**从
 * `claimedLater` 漏下去、又被 `sameRun` 的通配放行 ⇒ **可能撤掉别人的气泡**（#513 E 条要防的形状，
 * 换了个哨兵值回来）。现在两边共用这一个判据，**不再出现 `=== null` / `=== 'unknown'` 混用**。
 */
function isUnknownOwner(v: unknown): boolean {
  return v == null || v === 'unknown';
}

/**
 * 试用台账 #10：分页游标消毒——只认正安全整数，其余（缺失/null/脏值/非整数）一律 null
 * （= 按「没有更早」处理，宁可少一个入口按钮，不拿脏值去发必然 400 的 cursor 请求）。
 */
function positiveIntOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;
}

export const useWorkbenchStore = defineStore('workbench', () => {
  // ---- S 状态平移 ----
  const applications = ref<ApplicationInfo[]>([]);
  // issue #1213 分页切片 3：目录下拉的页码式分页状态。
  // issue #1240：目录下拉改为**一次取全**（页长 100 = 后端单页上限，靠原生 select 滚动），不再做目录翻页。
  const APPLICATIONS_PAGE_SIZE_DEFAULT = 100;
  const applicationsPage = ref(1);
  const applicationsPageSize = ref(APPLICATIONS_PAGE_SIZE_DEFAULT);
  const applicationsTotal = ref(0);
  const applicationsTotalPages = ref(0);
  const applicationsLoading = ref(false);
  const applicationCwd = ref<string | null>(null); // 选中目录（页面级状态；列表过滤/树/展示仍用）
  // issue #1244 §8.5：**当前应用 = 注册表身份**。`POST /api/sessions` 的 cwd 腿退役后，建会话只认
  // subject 三键；cwd 只是展示/列表过滤维度。派生自 `applications`（按 cwd 反查 id ⇒ 选中/深链/
  // 复位全部自动同步，不新增一处需要人工对齐的可变状态）。合成行（id=null）⇒ null ⇒ 不建会话。
  const applicationId = computed<string | null>(
    () => applications.value.find((d) => d.cwd === applicationCwd.value)?.id ?? null,
  );
  const sessions = ref<Session[]>([]);
  // issue #1240：侧栏会话列表改页码式（固定每页 10 条、无页长下拉、服务端 exclude_macro=1）。
  const SESSIONS_PAGE_SIZE = 10;
  const sessionsPage = ref(1);
  const sessionsTotal = ref(0);
  const sessionsTotalPages = ref(0);
  const sessionId = ref<string | null>(null);
  // issue #197：当前会话的消息总数（getSession DTO 的 session.message_count，后端全量口径）。
  // null=旧后端/非详情入口无此字段 → sessionStats 回退已加载条数（messages 是分页窗口，长会话会少报）。
  const sessionMessageCount = ref<number | null>(null);
  // issue #1081：当前会话的模型名（= 属主 active FDE 绑定的 main_model_name，**后端派生**，
  // 不是 chat_sessions.model 列）。语义是「下一个 run 会用哪个模型」（见 `Session.model` 的口径）。
  // 只有**会话详情**带 ⇒ 只在 openSession / refreshSession 两处写；切会话/换账号先清，不得串会话残留。
  // null ⇒ 顶标整段不渲染（不画 `-` / `null` / `undefined`）。
  const sessionModel = ref<string | null>(null);
  // #451：本会话的压缩累计（`GET /api/sessions/:id` 的 `session.compaction`，后端读侧聚合）。
  // null = 一条 compactionStats 都没有（**键缺席**，不是 0 次）⇒ 头部那一行一个字节都不渲染。
  const sessionCompaction = ref<SessionCompaction | null>(null);
  // #816 第③步：本会话的折叠索引（`session.folds`，后端**恒在**、无折叠为 `[]`）。
  // ⚠ 空态与 `sessionCompaction` 不同：列表的空态就是 `[]`（空列表本身就是完整答案），
  // 所以这里没有「不知道」这一态；渲染侧按 `length > 0` 决定常驻条画不画。
  const sessionFolds = ref<FoldEntry[]>([]);
  /** **覆盖最远**的那条折叠（`to` 最大；并列取 `round` 更大者）——**不是**「按 `from` 升序的末项」：
   *  后端契约只保证按 `from` 升序，没保证区间不重叠、`to` 单调（`[{from:1,to:20},{from:10,to:15}]`
   *  是合法输入，末项 to=15 并不覆盖到最远 —— 见 #816 评审）。无折叠 ⇒ null。 */
  const latestFold = computed<FoldEntry | null>(() => {
    let best: FoldEntry | null = null;
    for (const fold of sessionFolds.value) {
      if (!Number.isSafeInteger(fold.to)) continue;
      if (best === null || fold.to > best.to || (fold.to === best.to && (fold.round ?? -1) > (best.round ?? -1))) best = fold;
    }
    return best;
  });
  /** 常驻条那个数：「已折叠到第几轮」= **所有折叠里最大的 `to`**（不是末项的 `to`：
   *  后端契约只保证按 `from` 升序，没保证区间不重叠、`to` 单调 —— 见 #816 评审）。无折叠 ⇒ null（不补 0）。 */
  const foldedThroughRound = computed<number | null>(() => {
    let max: number | null = null;
    for (const fold of sessionFolds.value) {
      if (!Number.isSafeInteger(fold.to)) continue;
      if (max === null || fold.to > max) max = fold.to;
    }
    return max;
  });
  // ---- coach（进度教练，feat-261130-17）：会话级教练态 + 设计稿 §8「两档轮询」的第一档 ----
  /**
   * 本会话的教练态。来源只有两个：会话详情的 `session.coach`（openSession / refreshSession）与
   * `CoachSwitch` 面板拿到的 GET/PUT 响应（经 `setSessionCoach` 回写）。
   *
   * `null` = 还没取到（未打开会话 / 旧后端无 `coach` 键）——**不是**「关」也不是「不知道」：
   * 渲染侧（`CoachSwitch`）把 `null` 经 `normalizeCoach` 退化成「关着、从没判过」，chip 因此画 `教练 关`。
   *
   * ⚠ 会话级状态：复位点与 `sessionCompaction` / `sessionFolds` **逐处对齐**（不得串会话/串账号残留）。
   */
  const sessionCoach = ref<CoachDTO | null>(null);
  /** armed（武装）态的轮询周期（§8：与后端循环同一个 60s 节奏）。 */
  const COACH_POLL_INTERVAL_MS = 60_000;
  let coachPollTimer: ReturnType<typeof setInterval> | null = null;

  function stopCoachPoll(): void {
    if (coachPollTimer === null) return;
    clearInterval(coachPollTimer);
    coachPollTimer = null;
  }

  /**
   * 一拍轮询：只认「还是不是那个会话」（口径同 `openSession` 的代次守卫，这里只有会话 id 这一维）。
   * 拉失败**不报界面**：轮询是后台对账，一次网络抖动不该在消息流里插一条红行；下一拍再试。
   * 拉到 `enabled:false`（自动关 / 在别处关了）就当场停轮询——那一档的使命已经完成（§8）。
   */
  async function coachTick(): Promise<void> {
    const sid = sessionId.value;
    if (!sid) return stopCoachPoll();
    try {
      const { coach } = await getSessionCoach(sid);
      if (sessionId.value !== sid) return; // 迟到的响应不得写进下一个会话
      sessionCoach.value = coach;
    } catch { /* 下一拍再试 */ }
    if (sessionCoach.value?.enabled !== true) stopCoachPoll();
  }

  /** 轮询的唯一收口：armed 且有会话 ⇒ 上定时器（幂等）；其余一律拆掉。 */
  function syncCoachPoll(): void {
    if (!(sessionCoach.value?.enabled === true && sessionId.value !== null)) return stopCoachPoll();
    if (coachPollTimer !== null) return;
    coachPollTimer = setInterval(() => { void coachTick(); }, COACH_POLL_INTERVAL_MS);
    // Node（预渲染/测试环境）下定时器会把进程吊住 ⇒ 能 unref 就 unref；浏览器里 `.unref` 不存在，?.() 自然 no-op。
    (coachPollTimer as unknown as { unref?: () => void }).unref?.();
  }

  /** 面板写回（`CoachSwitch` 的 PUT/GET 响应是库里的现值，§10.2「不做乐观更新」⇒ 写它就是写界面）。 */
  function setSessionCoach(coach: CoachDTO | null): void {
    sessionCoach.value = coach;
    syncCoachPoll();
  }

  // 上面那个表达式同时看着 `sessionId` 与 `enabled`，所以“切走/关会话/自动关”三种脱离 armed 的路径
  // 都经这里收口；复位点另外显式调 `stopCoachPoll()`，不赌 watch 的微任务时序（定时器不能靠 watch 拆）。
  watch(
    () => (sessionCoach.value?.enabled === true && sessionId.value !== null ? 'armed' : 'idle'),
    () => syncCoachPoll(),
  );
  // 卸载（路由离开工作台且 pinia 作用域销毁）即停：`onScopeDispose` 挂在 pinia 的作用域上，
  // 与 `useDelegateActivity` 同一个口径（见下方 §592 那段注释）——两份轮询都不许泄漏。
  onScopeDispose(stopCoachPoll);

  // 试用台账 #10：更早消息历史分页。消息**从未丢**——后端 getSession 早就是 keyset 分页
  // （默认只给最新 20 条），病根是前端从不消费 next_cursor ⇒ 长会话开头永远看不见，
  // 用户误读成「压缩把消息吃了」。olderMessagesCursor = 后端 next_cursor（已加载窗口最老
  // 一条的 seq），null = 已到底/未加载；olderEventsCursor = events/history 的 next_cursor
  // （更早展示类事件的 before 游标），null = 到底或首拉失败（首拉失败则更早批次只回放消息，
  // 工具卡片由 DTO 投影兜底）；olderPrependSeq = prepend 完成后自增，视图 watch 它锚定
  // 滚动位置防跳动（batch 整段前插会把原内容往下顶）。
  const olderMessagesCursor = ref<number | null>(null);
  const olderEventsCursor = ref<number | null>(null);
  const olderLoading = ref(false);
  const olderPrependSeq = ref(0);
  // 窗口尺寸取后端各端点上限（getSession ≤100、events/history ≤2000），减少翻页往返。
  const MESSAGES_PAGE_LIMIT = 100;
  const OLD_EVENTS_PAGE_LIMIT = 2000;
  const noApplication = ref(false);
  const projectReqSeq = ref(0); // 迟到响应丢弃（快速 A→B 切换）
  const sessionReqSeq = ref(0);
  // issue #428：/api/dirs 同族序号——复位之后上一账号那次在途 loadApplications 的迟到响应必须被丢弃，
  // 否则它会在 B 已经把目录拉回来之后覆盖界面（网络完成顺序不保证）。
  const applicationsReqSeq = ref(0);
  const ctxSeq = ref(0); // 项目上下文代次
  /**
   * issue #431：**用户代次**——只在 `resetForUserSwitch()` 里撞开（不同于 `ctxSeq`：后者同一个人
   * 切目录 / ↻ 回退也会撞）。`createApplication` 这类「服务端已经干了活」的写只该在**换人**时作废，
   * 不该被同一个人的并发操作误判（误判的代价是「目录建成功了却静无声息」）。
   */
  const scopeSeq = ref(0);
  /**
   * issue #428：这份 store 当前归谁（`auth.user.id`，登出置 null）。
   * 存在的唯一理由：给 `resetForUserSwitch()` 找一个**不依赖组件时序**的触发点。
   */
  const ownedBy = ref<string | null>(null);
  const entries = ref<StreamEntry[]>([]); // 消息流（含分隔行/工具卡片占位）
  const renderedIds = ref<Set<string> | null>(null); // 去重（refresh 与流式缓冲竞态）
  // issue #799：`refreshSession` 是异步的。run_end 之后那次「终态补拉」还在飞时，紧随其后的队列投递帧
  // 若立刻把那句话画成 user 气泡，会排在旧 run 终稿**上面**（倒序）。这个在飞句柄让 adoptDeliveredMessage
  // 先等它落地再落气泡。会话级状态，不进 store 公开面（与 renderedIds / olderMessagesCursor 同族）。
  let refreshInFlight: Promise<void> | null = null;
  // issue #799（评审 R3）：最近一次**权威快照**（refreshSession / openSession 首屏）里出现过的消息 id 集。
  // sessionMessageCount 是后端权威值（#197）：投递那条若已在那次响应里被算过，就不得再手工 +1（否则头部计数多一条）。
  // 会话级状态，不进 store 公开面（与 refreshInFlight / olderMessagesCursor 同族）。
  let lastRefreshedIds: Set<string> | null = null;
  const inputValue = ref(''); // composer 输入（旧 $('input').value）
  // issue #370：输入队列（运行中说话）。**服务端是唯一真相**（`queued_inputs` 表），本 ref 只是投影：
  //   * 入队成功 → 本地先乐观插一条（消除「点了没反应」的空窗）；
  //   * 任意一帧 `queue_update`（全量快照）到达 → **整体覆盖**，乐观条目自然被权威值取代；
  //   * 刷新/切会话 → 由 `GET /api/sessions/:id` 的 `session.queued_messages` 补齐。
  // `queueBlocked`：暂停投递的原因（当前只有 `container_not_running` / `deliver_failed`），
  // 界面必须说出来——「周五排的队周一才发」这种事不写清楚就是「消息丢了」。
  const queuedInputs = ref<QueuedSnapshot>({ steering: [], follow_up: [] });
  const queueBlocked = ref<string | null>(null);
  const queueSubmitting = ref(false); // 入队 POST 在途（防双击双发，同 retryInFlight 的口径）
  const creatingSession = ref(false); // 旧 newSess 按钮禁用语义
  // issue #332：这里原有 `isPlatformAdmin = user.role === 'admin' && !user.fde_name`（+ 派生的
  // `newDirDisabled`、「＋新建目录」的 disabled、「进管理台」引导文案与占位符）——入口拦截落地后
  // 这类人**根本进不到工作台**（router 守卫里的 workbenchGateDecision，判据 lib/workbenchGate.ts；
  // #648 起判据只看「有没有工位」，第 ③④ 两类都被挡），
  // 本 store 的 isPlatformAdmin 永远为 false ⇒ 按仓内纪律（不留不可达分支当「以防万一」）整块拆除。
  // 服务端另有同名写闸（**2026-10-21 更正**：这里原先写的是「403 forbidden」，与代码不符）：
  // POST /api/sessions 对无 fde_name 的账号返 **400 `validation_failed` + `details.field='fde_name'`**
  // （portal/src/sessions.js:214-222 的 `if (!fdeName)`；判据由 portal/test/sessions-cwd.test.js:99
  // 「createSession：用户无 fde_name → 400」钉着）。

  // issue #55 A1：per-session 输入草稿（内存 Map，key=sessionId）；切换会话/项目时保存与恢复。
  const drafts = new Map<string, string>();

  // ---- issue #261B：一键「重试上一条」（provider 超时杀 run 后不必手打重发长消息）----
  // **仅内存、不持久化**（无 localStorage / 无后端回写）：刷新页面 = 重建 store ⇒ lastSend 与
  // retryAvailable 双双归零，按钮不再出现。这是 MVP 边界（工单明确不做「刷新后恢复重试面」）。
  // 刷新后要恢复，得把「最后一条 user 消息 + 该 run 终态」从服务端转录重建，不属本单范围。
  const lastSend = ref<{ sessionId: string; content: string } | null>(null);
  const retryAvailable = ref(false);
  // in-flight 禁用闸（防双击双发）：重试 POST 往返窗口里 activeRunId 尚未置位（send 在 POST
  // 回来后才置），running 仍为 false —— 只靠 running 拦不住第二次点击。
  const retryInFlight = ref(false);

  // SSE 协议状态 + 事件语义（hooks 接回展示层）。
  let runStateCheckSeq = 0;
  // issue #282：动量观测面（run 级量化信号）。**只由 SSE 事件与宿主登记驱动**，不含任何假数据；
  // 硬刷新后 run_end/usage 不在历史回放白名单 ⇒ 这些数字拿不回来（见 composable 头注与
  // RunStatusBar 的 refreshBoundary tooltip）。
  const momentum = createRunMomentumFeed();
  const es = useEventStream({
    onSep: (text, variant) => entries.value.push({ kind: 'sep', text, variant }),
    onSysErr: (text) => entries.value.push({ kind: 'syserr', text }),
    onToolCardCreated: (callId) => entries.value.push({ kind: 'tool', callId }),
    // issue #282：唯一的事件入口——动量状态机在 dispatch 的**每一帧**都被喂（含 usage/round_end 这些
    // 「接收但不展示」的类型）；history=true 的帧由状态机自己短路（历史回放不驱动运行态）。
    onEvent: (type, d, history) => momentum.ingest(type, d, history),
    onConnected: (id) => { void reconcileActiveRun(id); },
    onCurrentRunEnd: (d) => {
      removeDeltaEntry(); // 旧版 run_end 移除流式增量 DOM（终稿由 refreshSession 回写，防双份）
      notifyRunEnd(d);
      applyRetryFaceOnRunEnd(d); // issue #261B：失败终局 → 点亮「重试上一条」
      // issue #236：登记「这条 run 的终态行已渲染」幂等键——同一个 id（`termination:<run_id>`）
      // 被下面的历史补拉/重开会话复用，否则一次停止会得到两张分隔条（实时一张 + 历史一张）。
      markRunTerminationRendered(d.run_id);
      // issue #799：记下这次终态补拉的在飞句柄，让紧随其后的队列投递帧先等它落地再落气泡（防倒序）。
      // `.finally` 必须清，否则一次失败就永久「等在飞」。
      // 自比式清理：只清自己那一笔（口径同 #800 的归属校验——迟到那笔的 finally 不许清掉
      // 新会话/新一轮刚登记的句柄，否则随后的投递帧不再等终稿 ⇒ 倒序回来）。
      const inflight = refreshSession(d.run_id).finally(() => { if (refreshInFlight === inflight) refreshInFlight = null; });
      refreshInFlight = inflight;
      repullHistorySynthItems(d); // issue #306（#236 起同时喂终态分隔条）：补一次 history
    },
    // issue #88：自动标题刷新 → 原地更新会话列表项（比整表 loadSessions 轻；后续列表刷新仍是兜底）。
    // issue #370：队列快照帧 ⇒ 整体覆盖本地队列（服务端是唯一真相）。
    onQueueUpdate: (d) => {
      applyQueueSnapshot(
        { steering: d?.steering, follow_up: d?.follow_up },
        typeof d?.blocked === 'string' ? d.blocked : null,
      );
      adoptDeliveredRun(d?.delivered_run_id);
      // issue #799：投递帧带 `delivered` ⇒ 那句话当场落进对话流（队列是状态，投递后那句话是历史）。
      void adoptDeliveredMessage(d?.delivered);
    },
    onSessionUpdated: (d) => {
      const sid = d.session_id != null ? String(d.session_id) : sessionId.value;
      if (typeof d.title !== 'string' || sid == null) return;
      const item = sessions.value.find((s) => String(s.id) === sid);
      if (item) item.title = d.title;
    },
  });

  // ---------------------------------------------------------------------------
  // issue #592：子 run（delegation）活动面（设计 §4.1 阶段 0 + §4.3）。
  //
  // **为什么实例在 store 而不是组件里**：徽标挂在 `RunStatusBar`（设计 §4.3：状态条是唯一落点），
  // 面板挂在 `WorkbenchView` 的状态条下方——两个宿主。composable 自己 new 一份就是**两份轮询、
  // 两个 interval、两套 abort**（正是设计 §8.3 点名的坑，与「抽屉只能有一个实例」同源）。挂在
  // store 上则天然全应用一份，且它的 `onScopeDispose` 会挂在 pinia 的作用域上（组件卸载与 store
  // 复位两种收摊路径都盖到），不需要引入模块级可变单例。
  // ---------------------------------------------------------------------------

  /**
   * 子 run 活动面板（徽标数字 + 面板行）的唯一数据源。入参全部是 getter ⇒ 与 SSE 状态保持响应式：
   * `activeRunId` 变 null（run 结束）当场停轮询，工具卡被历史回放重建后又能自己恢复（§4.4 ①）。
   */
  const delegateActivity = useDelegateActivity({
    sessionId: () => sessionId.value,
    activeRunId: () => es.activeRunId.value,
    cards: () => es.toolCards.values(),
  });

  /** 当前打开的子 run 抽屉（null = 没开）。**全应用只有一份**，挂载点也只有 `StreamPanel` 一处。 */
  const delegateViewer = ref<DelegateViewerState | null>(null);

  // 面板的对外面：**逐顶导出 computed/函数，不把 composable 那个对象整个交给 pinia**。原因很实际：
  // pinia 的 setup store 会把返回体包成 reactive，**嵌套对象里的 ref 会被 unwrap** ⇒ 运行时
  // `store.delegateActivity.liveCount` 是个 number，而 TS 仍按 `Ref<number>` 提示 ⇒「不写 `.value`
  // 才能跑、写了才不报错」这种反向形状就是下一个假红的伏子。顶层 computed 没有这道缝。
  const delegateRows = computed(() => delegateActivity.items.value);
  const delegateLiveCount = computed(() => delegateActivity.liveCount.value);
  /** issue #1302 F1：「父已结束但名册还写着活态」的条数（徒标/面板靠它在 `live_count=0` 时仍可见）。 */
  const delegateStaleCount = computed(() => delegateActivity.staleCount.value);
  /** F3：名册当前用的父 run id（父空闲时 = 保留的那个），「查看」拼抽屉 transcript URL 要用。 */
  const delegateRosterParentRunId = computed(() => delegateActivity.rosterParentRunId.value);
  const delegateHasLive = computed(() => delegateActivity.hasLive.value);
  /** 连续失败到阈值 ⇒ 面板出**一行灰字**（中性，不是红条）。 */
  const delegateRowsUnavailable = computed(() => delegateActivity.error.value);
  /**
   * 「读不到」而不是「没有」（连续失败且一次都没拉到）。徒标靠它决定**可见性**：
   * 没有这个量时首次请求就失败 ⇒ `liveCount` 恒 0 ⇒ 徒标不出 ⇒ 那句「暂不可读」永远不可达。
   */
  const delegateDegraded = computed(() => delegateActivity.degraded.value);
  /** 这一行的「已跑多久」毫秒数（内部读 composable 的 1s 时钟 ref ⇒ 在渲染效应里自然响应式）。 */
  function delegateElapsedMs(item: DelegateActivityItem): number | null {
    return delegateActivity.elapsedMs(item);
  }
  /** 名册分页（issue #1213 切片 4）：元数据只读，翻页 / 切条数走下面两个函数。 */
  const delegatePagination = computed(() => delegateActivity.pagination.value);
  /** 一发名册请求在途（独立评审 MINOR③：页码条的 `loading`，避免连点 + 给翻页一个反馈）。 */
  const delegateLoading = computed(() => delegateActivity.loading.value);
  function delegateSetPage(page: number): void {
    delegateActivity.setPage(page);
  }
  function delegateSetPageSize(size: number): void {
    delegateActivity.setPageSize(size);
  }

  /** 展开态（徽标点开的面板）。与抽屉同理：徽标在状态条、面板在它下方，两个组件读写同一份。 */
  const delegatePanelOpen = ref(false);

  /** 打开子 run 抽屉（工具卡的按钮与面板行的「查看」都写这里）。 */
  function openDelegateViewer(view: DelegateViewerState): void {
    delegateViewer.value = { ...view };
  }

  function closeDelegateViewer(): void {
    delegateViewer.value = null;
  }

  /** 收起面板（徽标再点一次 / Esc / 换 run 都会走到这里；换 run 必须收，否则会把上个 run 的面板顶给新 run）。 */
  function collapseDelegatePanel(): void {
    delegatePanelOpen.value = false;
  }

  function toggleDelegatePanel(): void {
    delegatePanelOpen.value = !delegatePanelOpen.value;
  }

  /**
   * 离开会话 / 换账号时的子 run 视图面复位（与 `clearExpandedToolCalls()` 同一批调用点）。
   * 轮询本身不需要这里停：`delegateActivity` 监听 `parentRunId`（会话或活跃 run 一变就清账并拆 timer），
   * 但抽屉与展开态是**视图态**，不跟那个信号，必须显式收。
   */
  function resetDelegateSurface(): void {
    delegateViewer.value = null;
    delegatePanelOpen.value = false;
  }

  // ---- 计算属性（旧 updateProjectMeta / updateWorkspaceAvailability / setRunning 的响应式等价）----
  /** 当前选中目录（顶栏 cwd 徽标 / 下拉高亮用）。 */
  const currentApplication = computed(() => applications.value.find((d) => d.cwd === applicationCwd.value) ?? null);
  const running = computed(() => es.activeRunId.value != null);
  // issue #370：**运行中不再禁用发送**——那句话改走队列，而不是「等一等再说」。
  // 唯一保留的禁用条件是「没有目录」（无从建会话）与「会话/入队 POST 在途」（防双击双发）。
  const sendDisabled = computed(() => noApplication.value || queueSubmitting.value);
  const inputPlaceholder = computed(() =>
    // #332：原先第三态「平台管理员：请到管理台…」已随入口拦截拆掉（不可达）。
    // #370 加运行中一态：文案直接告诉用户 Enter 是转向、Alt+Enter 是排队（agegr/pi-web 的
    // `chat.steerPlaceholder` 同思路：把行为写进 placeholder，而不是让人猜按钮）。
    noApplication.value ? t('common.createFirstDir')
      : running.value ? t('composer.placeholderRunning')
        : t('workbench.inputPlaceholder'),
  );
  /** 队列总条数（队列条的「N 条待发送」与徽标用）。 */
  const queuedCount = computed(() => queuedInputs.value.steering.length + queuedInputs.value.follow_up.length);
  const newSessDisabled = computed(() => noApplication.value || creatingSession.value);
  // 会话列表项 meta 行（● 运行中 / 本地化时间）
  // issue #105 ③：时间戳按当前 locale 格式化（原硬编码 'zh-CN'，英文界面下仍是中文格式）。
  // 'zh-CN' / 'en' 均为合法 BCP-47；locale 是响应式 ref，模板函数读取它 → 切语言即时重渲染。
  function sessMeta(s: Session): string {
    return s.active_run_id
      ? t('common.runningBadge')
      : new Date(s.updated_at ?? 0).toLocaleString(i18n.global.locale.value);
  }

  // ---- 草稿（saveDraft 三路径共用：openSession / selectApplication / resetSessionView）----
  // 评审修复：统一的草稿暂存——有值 set、空值 delete（恢复后手动清空须能真正清掉）；无选中会话不动。
  function saveDraft() {
    if (!sessionId.value) return;
    const v = inputValue.value;
    if (v) drafts.set(sessionId.value, v);
    else drafts.delete(sessionId.value);
  }

  // ---- issue #261B：「重试上一条」面的两个写入点（run 终局 / 离开会话）----
  /**
   * run 终局决定重试面（与 useEventStream 推红色 syserr 分隔条走**同一个** RUN_FAIL_REASONS Set
   * 实例，不存在第二份枚举）：失败集合内 ⇒ 可用；end_turn / no_tool / judge_done 等正常终局 ⇒ 置 false。
   * 会话归属核对：onCurrentRunEnd 已被 useEventStream 的「仅当前 run」守卫过滤，但 lastSend 仍可能
   * 属于上一个会话（在 A 发送后切走、当前会话的某个 run 恰此时终局），不得把别人的失败标成可重试。
   */
  function applyRetryFaceOnRunEnd(d: RunEndPayload) {
    const last = lastSend.value;
    // issue #370：转向导致的 abort 也落在 `RUN_FAIL_REASONS`（reason=aborted）里，但**不该**点亮
    // 「重试上一条」——用户刚刚亲手说了「用这句话继续」，再给一个「把上一条原话再发一遍」的按钮
    // 是倒退，而且会烧掉他刚排的那条转向。判据只用 `detail === 'steered'`（runner 补的那个字段），
    // **不改 reason 集合本体**（它还要管「终态后补拉 history」，#306）。
    if (d.termination?.detail === 'steered') {
      retryAvailable.value = false;
      return;
    }
    retryAvailable.value = RUN_FAIL_REASONS.has(d.termination?.reason ?? '')
      && last != null && last.sessionId === sessionId.value;
  }

  /** 切会话 / 切目录 / 关会话 ⇒ 重试面重置（工单 #261B：不留到另一个会话的输入框上）。 */
  function clearRetryFace() {
    retryAvailable.value = false;
  }

  // ---- issue #306：终态后补一次 history，让 `partial_output` 当场出现（不必刷新）----
  /**
   * 要不要重拉。**条件故意窄**：只有 `termination.reason ∈ RUN_FAIL_REASONS` 才拉。
   * `aborted` 本身就在那一个集合里（`lib/terminationReasons.ts` 的 RUN_FAIL_REASON_LIST），所以
   * 不另开一份枚举；`end_turn` / `no_tool` / `judge_done` / `stall` 等**零重拉**——那类 run 本来就有
   * 助手锚点（判据②不成立，后端也不会合成），白打一次 history 是纯成本（dev 一个会话 14.4 万条事件）。
   *
   * issue #236：这个集合（**不是**界面分级集合 `RUN_TERMINATION_SYSERR_REASONS`）**未动**——
   * `aborted` 仍在这里 ⇒ 停止后仍然补拉一次（#306 的行为逐字不变）。
   */
  function shouldRepullHistorySynth(d: RunEndPayload): boolean {
    return RUN_FAIL_REASONS.has(d.termination?.reason ?? '');
  }

  /**
   * issue #306（#236 起扩展）：**补拉一次 history**，喂本次响应里的响应期合成项。
   *
   * `partial_output`（#300）与 `run_termination`（#236）都**只在 `GET /events/history` 的响应期
   * 合成**（docs/api/portal.md §4.4a-1 / §4.4a-2：不落库、不进 SSE），而此前只有 `openSession` 拉过
   * history ⇒ 用户点「停止」的那一刻只能看到实时 `run_end` 分隔行，部分正文要刷新一次才出现（#306）；
   * 历史终态分隔条则**本来就不存在**（#236 §1 第 2 条）。
   *
   * - **一条请求同时服务两件事**：#236 **没有新增任何请求**，就在 #306 这条补拉里把 `run_termination`
   *   也交给 `addRunTermination`（同一个 `renderedIds` 幂等集，id = `termination:<run_id>`）。
   *   本次终态的 run 已经在实时 `run_end` 里渲染过分隔行 ⇒ 它的 id 已被登记（见 `onCurrentRunEnd`）
   *   ⇒ 这条历史项**当场被去重**，不会出现「实时一条 + 历史一条」。
   * - **复用既有归并路径**：与 openSession 同一个函数、同一份幂等集 ⇒ 已渲染过就不会出第二条。
   * - **其余事件故意不重放**：工具卡片幂等，但 `judge`/`round_start`/`attempt` 这些分隔行**不幂等**
   *   （重放一遍就是刷屏），而它们本次也不是来取的东西。
   * - **窗口参数不变**：openSession 拉 history 不传 `limit`/`before`（后端默认窗口），这里用**同一个
   *   URL** ⇒ 不为了拿合成项把 limit 拉大到一个新数量级。合成项只出现在「该 run 真落在本次窗口里」
   *   的那一页，拿不到就维持现状（后端契约的已知边界，不在本单）。
   * - **失败静默**：不能把终态处理弄失败（§8.33 「自动改名降级是硬的」同口径）；内部全包在 try 里、
   *   调用处 `void`，**不得漏出未捕获拒绝**。
   */
  function repullHistorySynthItems(d: RunEndPayload): void {
    const sid = sessionId.value;
    // renderedIds 为 null = 不在会话详情视图里（切目录/重置）⇒ 没有幂等集，宁可不补也不能重复渲染。
    if (sid == null || renderedIds.value === null || !shouldRepullHistorySynth(d)) return;
    const reqSeq = sessionReqSeq.value;
    const ctx = ctxSeq.value;
    void (async () => {
      try {
        const data = await api<{ events?: RunHistoryEvent[] }>(`/api/sessions/${encodeURIComponent(sid)}/events/history`);
        if (reqSeq !== sessionReqSeq.value || ctx !== ctxSeq.value || sessionId.value !== sid) return; // 迟到的响应：已换会话
        for (const ev of data?.events ?? []) {
          if (!ev) continue;
          if (ev.type === 'partial_output') addPartialOutput(ev);
          else if (ev.type === RUN_TERMINATION_TYPE) addRunTermination(ev);
        }
      } catch {
        /* 静默降级：界面维持现状（只多一个没成功的请求），终态 UI 与停止按钮不受影响 */
      }
    })();
  }

  // ---- issue #236：终态分隔条从 run 终态字段投影（刷新 / 重开会话后仍在）----
  /**
   * 历史合成项 `run_termination` → 一条终态分隔行（中性 `.sep` 或红色 `.syserr`：分级与取词全在
   * `useEventStream#historyRunEndEntry`，与实时 `run_end` 共用同一个函数）。
   *
   * **幂等键 = `termination:<run_id>`**（与 #300 的 `partial:<run_id>` 同一个 `renderedIds` 去重集）：
   *   * 一条 run **至多一条**：同一响应里重复出现 / 再次归并 / #306 补拉再拿到同一项，都被去重；
   *   * **实时与历史不会给两张**：实时 `run_end` 渲染完后 `onCurrentRunEnd` 把同一个 id 登记进
   *     `renderedIds`（见那里）⇒ 同一次视图里历史项当场被跳过；
   *   * 硬刷新后 `renderedIds` 重建 ⇒ 历史项正常渲染（这正是本单要的那条）。
   * 脏载荷（无 `run_id` / 无 `termination.reason`）⇒ 不渲染、不占 id。
   */
  function addRunTermination(ev: RunHistoryEvent) {
    const runId = typeof ev.run_id === 'string' && ev.run_id !== '' ? ev.run_id : null;
    if (runId === null) return;
    const entry = es.historyRunEndEntry(ev);
    if (entry === null) return;
    const id = `termination:${runId}`;
    if (renderedIds.value) {
      if (renderedIds.value.has(id)) return;
      renderedIds.value.add(id);
    }
    entries.value.push(entry.kind === 'syserr' ? { kind: 'syserr', text: entry.text } : { kind: 'sep', text: entry.text });
    // issue #442（erix-agent 0.30.0 / 上游 #476）：这次 run 的终稿是**引擎兜底文案** ⇒ 再推一条**中性**
    // 分隔行（不进 `.syserr`：兜底不是故障，是引擎在如实交代「本次收尾未产出正文」）。
    // 取词与实时 `run_end` 共用 `useEventStream#finalTextFallbackMarker`（同一句，不抄第二份）；
    // 幂等跟着上面那条 `termination:<run_id>` 走（同一条 run 只会到这里一次）。
    const payload = (ev.payload !== null && typeof ev.payload === 'object') ? ev.payload as Record<string, unknown> : {};
    const termination = payload.termination;
    const fallbackNote = es.finalTextFallbackMarker(
      termination !== null && typeof termination === 'object' ? termination as { finalTextFallback?: boolean } : null,
    );
    if (fallbackNote !== '') entries.value.push({ kind: 'sep', text: fallbackNote });
  }

  /** 实时 `run_end` 已渲染过这条 run 的终态行 ⇒ 登记幂等键（防 #306 补拉 / 重开会话的历史项再出一条）。 */
  function markRunTerminationRendered(runId: unknown): void {
    if (typeof runId !== 'string' || runId === '') return;
    renderedIds.value?.add(`termination:${runId}`);
  }

  /** 该 run 的终态分隔行是否已在本次视图里渲染过（幂等集存在时才算）。 */
  function hasRunTerminationRendered(runId: unknown): boolean {
    return typeof runId === 'string' && runId !== '' && renderedIds.value?.has(`termination:${runId}`) === true;
  }

  // ---- addMessage（issue #40 渲染规则逐行平移）----
  /**
   * issue #300：历史合成项 `partial_output` → 中性 partial entry。
   * 幂等靠 id=`partial:<run_id>` 走 renderedIds（与 addMessage 同一去重集）：同一条在多次归并/
   * 重进会话时只渲染一次。**两种空文本不是一回事**（issue #502 形态 M 的关键区分，别再合回一条）：
   *   · `payload.placeholder === true` ⇒ 服务端**真的拿不到正文**（无锦点 + `round_end.final_text` 与
   *     `run_end.partial_text` 两处都空）⇒ 条目**必须建**（空文本 + 占位标记），由 StreamPanel 渲染
   *     一行中性提示——#278 「不许留空白」现在**全部担在这条入口上**（旧版还有一条 SSE 占位帧兑底，
   *     形态 M 已把占位收进历史投影；前端上一句 `if (text === '') return;` 就是「停止时一个字都没输出
   *     的 run 界面上仍旧空白」那个真洞）。
   *   · 文本空且**没有**占位标记 ⇒ 脏载荷（只有脏片段）⇒ 不推 entry，界面不出现空气泡（既有口径）。
   */
  function addPartialOutput(ev: RunHistoryEvent) {
    const runId = typeof ev.run_id === 'string' && ev.run_id !== '' ? ev.run_id : 'unknown';
    const id = `partial:${runId}`;
    const text = partialText(ev.payload);
    // 只认真字面量 `true`（与 `partialTruncated` 同一口径）：缺键/脏值一律不当占位。
    //
    // 审计第 7 条：**占位只在「真的没正文」时才成立** —— `text === ''` 且服务端确实说了「拿不到」。
    // 原来这里只拿 `placeholder === true` 就直接带下去，而 `StreamPanel.vue` 是
    // `v-if="en.placeholder"` 渲染占位文案（`v-else` 才渲染正文）⇒ 一项「有正文 + placeholder:true」
    // 的载荷会把正文遮蔽掉（界面只剩一句「内容没留住」，而它就在下面）。**非空正文优先**。
    const placeholder
      = text === ''
      && (ev.payload as Record<string, unknown> | undefined)?.placeholder === true;
    if (text === '' && !placeholder) return; // 脏载荷只有脏片段 ⇒ 界面不出现空气泡（既有口径）
    const truncated = partialTruncated(ev.payload);
    const at = entries.value.findIndex((e) => e.kind === 'partial' && e.id === id);
    if (at >= 0) {
      // **覆盖而非跳过**（#502 D-6）：同一 run 的 partial 现在可能先从 SSE 快照帧来（只有**当前这一轮**
      // 那段未完稿正文），再从 `GET /events/history` 的合成项来（已完成轮次终稿 + 停止时那半轮）⇒
      // 后者是更完整的那一份，必须盖掉它。（旧注释里的「截到 `uptoSeq` 为止」已随该键整条删除。）
      entries.value[at] = { kind: 'partial', id, text, truncated, placeholder, sessionId: sessionId.value };
    } else {
      if (renderedIds.value) renderedIds.value.add(id);
      entries.value.push({ kind: 'partial', id, text, truncated, placeholder, sessionId: sessionId.value });
    }
    // 实时流式气泡与这条中性气泡是**同一份文本的两种存在方式**：中性气泡已就位 ⇒ 撤掉那份，
    // 否则界面上同一段正文出现两遍（实时气泡 + 中性气泡）。只在**文本相同**时撤，
    // 不跨 run 误伤（别的 run 正在流式时 `deltaText` 是它自己的那段，文本不会等）。
    //
    // ⚠ 审计第 5 条：**顺序承重 —— 先 `removeDeltaEntry()` 再清 `deltaText`**。
    // `watch(es.deltaText)` 在 `v === null` 时只把模块变量 `deltaEntry = null` 就 return，
    // **不会从 `entries` 里摘掉那条已渲染的 `kind:'delta'`** ⇒ 原来只写
    // `es.deltaText.value = null` 的话：界面上旧的 delta 气泡还在，旁边又多一条 `kind:'partial'`
    // ⇒ 同一段正文两遍。`removeDeltaEntry()` 是靠 `deltaEntry` 找下标的，所以必须在它被 watcher
    // 清空**之前**调（反了就找不到 entry， splice 不进去）。
    // copilot 独立验收 #513 的 **E 条**（真缺陷）：原来这一条**只比文本、不比 run** ⇒ 会话里
    // run A 正在流「同样的话」，而 history 归并来一条 run B 的 partial 且文本恰好一字不差
    //（重试后重跑同一句、两句短答复撞车、旧 run 的半截正文与当前这段同文）⇒ A 的实时气泡被删，
    // 用户正在打的那段字凭空消失，界面上换成 B 那份终稿。文本相同**不是**「同一段正文」的充分条件。
    //
    // 身份口径（两把尺：文本 + run）：
    //   · `deltaEntry.runId` 是这段气泡出生时那一帧的 `run_id`（watcher 里钉的，见 `deltaEntry` 旁）；
    //   · **未知**（`null` 或 `'unknown'` 哨兵 ⇒ 见 `isUnknownOwner`）⇒ 退回旧口径「只比文本」，不拿未知去否定已知——
    //     否则旧后端下重复气泡再也撤不掉（同一段正文两遍，那是 #502 判据 4 的红线）。
    //     **例外**：`claimedLater` 成立时**不撤**（未知身份 + 链路上后来出现过**别的**具体 run ⇒ 宁可不撤，见下面那两条判据）；
    //   · 已知且**不等于**这条 partial 的 run ⇒ 那是别人的气泡，一个字都不许动。
    // `removeDeltaEntry()` 的幂等性不变（它仍只靠 `deltaEntry` 单指针找下标，这里只是在**调它之前**
    // 多问一句身份；不该调的时候一次都不调）。
    //
    // copilot 复审 261115-01 的 **①**（中）：`deltaEntry?.runId ?? es.deltaRunId.value` 那句把
    // 「**没有 delta 条目**」与「**有条目但出生时身份未知（`runId === null`**）」混成了同一种 ——
    // `??` 见 `null` 就当「没有」，于是**已钉成未知**的出生身份会被**后来**的 `es.deltaRunId` 补认领成
    // 另一个 run（`partial_output` 帧每收一帧都无条件写 `deltaRunId`，见 `useEventStream.ts`）。
    // 补认领之后 `sameRun` 就拿「后来的 run == 这条 partial 的 run」当「同 run」的证据 ⇒ E 条要修的
    // **跨 run 误删**换了个触发路径回来（气泡其实属于那个「身份未知」的旧段）。
    // 现在两档分开：条目在 ⇒ 身份**只认它出生那一刻钉的值**（未知就是未知，永不覆盖）；条目不在 ⇒
    // 才退回读 `es.deltaRunId`（今天行为）。
    const deltaOwner = deltaEntry ? (deltaEntry.runId ?? null) : (es.deltaRunId.value ?? null);
    // 「未知身份」的兼容口径（只比文本）也有一条**下界**：链路上后来**出现过** run 身份时，
    // 那个身份在**出生时**并不属于这个气泡（身份在出生那一刻就定了，见 `useEventStream` 的
    // `deltaRunId` 口径），拿它去坐实「同 run」就是循环论证 ⇒ 宁可不撤，也不能撤错
    //（撤错的代价 = 用户正在看的那段字凭空消失）。
    //
    // copilot 复审 261115-01 第三轮的 **①**（中·真实回归）：这条下界原来写的是「后来出现过**任何**
    // run 身份 ⇒ 不撤」，**它没有比对「后来那个身份」与「这条 partial 自己的 `runId`」**。
    // 于是这条本来**就属于 run-B** 的 delta 气泡 —— 它那几帧 `assistant_delta` 因竞态没带 `run_id`
    // ⇒ 出生身份钉成 `null` —— 后来被 `partial_output` 帧把 `es.deltaRunId` 补成 `'run-B'` 之后，
    // 来一条 `run_id='run-B'` 的同文本 partial 也照样**不撤** ⇒ **界面上同一段正文出现两遍**
    //（#502 判据 4 的红线），而上面注释里「代价 = 可能两遍，刷新即回」这个代价**本来就消得掉**。
    // 精确口径（只多加一个条件）：
    //   · 后来出现的是**别的** run（`laterOwner !== runId`）⇒ **不撤**（未知不能当已知用，E 条）；
    //   · 后来出现的**正是**这条 partial 的那个 run ⇒ 允许撤 —— 「补认领」与这条 partial 的归属
    //     一致，撤掉的就是它自己那一份，不存在把别人的气泡抹掉的风险；
    //   · 当时**没有**任何 run 身份可比（`laterOwner` 当前是未知 ⇒ 真·旧后端那一档，既有那条「身份未知 ⇒ 照旧撤」
    //     用例钉的就是这一档）⇒ 退回只比文本。
    //
    // copilot 第三轮**最终验收**的 **①**（小·语义定死，紧接上面那条之后）：上面这三档原来**只认 `null`**，
    // 而 `sameRun` 认的是 `null` **和** `'unknown'` ⇒ `'unknown'` 这个哨兵一身二职、两条判据读成两样：
    //   · A 档（`deltaEntry.runId === null` + 具体 `laterOwner`）⇒ `claimedLater` 真 ⇒ 不撤（保守，可能两遍）；
    //   · B 档（`deltaEntry.runId === 'unknown'` + 具体 `laterOwner`）⇒ `deltaEntry.runId == null` **假**
    //     ⇒ `claimedLater` 假，而 `sameRun` 因 `'unknown'` 通配为真 ⇒ **撤掉别人的气泡**（这条是真风险）。
    // 现在两边同一个 `isUnknownOwner`，B 档落进 A 档那一侧。**策略（定死，别再改回去）—— 精确版，
    // 别写成「未知就一律不撤」（那是错的，见下面第三档）**：
    //   ① 气泡出生身份**未知** + 链路上出现过**具体**身份 + 那个具体身份**不是**这条 partial 的 run
    //      ⇒ **不撤**（身份矛盾已知，撤错代价 > 多一行）；
    //   ② 气泡出生身份**未知** + 出现过的具体身份**正是**这条 partial 的 run ⇒ **撤**
    //      （补认领与归属一致，撤掉的就是它自己那一份）；
    //   ③ `laterOwner` **当前**未知（`null` 或 `'unknown'` ⇒ 见 `isUnknownOwner`）⇒ 退回**只比文本**的旧兼容
    //      口径，**照旧撤**。这一档**必须**保留：否则真·旧后端（帧里从不带 `run_id`）下同文两遍会全回来，
    //      那是 #502 判据 4 的红线。
    //      ⚠ 口径只到「当前值」：这一档读的是**此刻**的 `es.deltaRunId`，它证明不了这条链路**历史上**
    //      一个具体身份都没出现过（后续被接受的快照帧会再次赋值它，见 `useEventStream.ts:1169-1171`）
    //      ⇒ 这里**不许**写成「整条链路/历史上一律」那类强断言。
    //      ⚠ **别把「压根没有 delta 条目」并进这一档**（copilot 第四轮 ①，纯注释精确化，行为一字未动）：
    //      `deltaEntry === null` 时 `deltaOwner` 取的是 `es.deltaRunId`（见上面那行），它若是个**具体** run
    //      ⇒ `sameRun` 仍按 run 身份比较，**不是**无条件只比文本；只是此时 `removeDeltaEntry()` 本来也无
    //      条目可撤（它只认 `deltaEntry` 那根单指针），撤与不撤在界面上等价。
    // **①档的代价**：同一段正文可能在界面上出现两遍（delta 气泡 + 中性气泡）——多一行刷新即回，
    // 撤错的那段字看不见，所以这一档宁可多一行。
    const laterOwner = es.deltaRunId.value ?? null;
    // 三个条件缺一就退化成撤错：气泡身份**未知** + 后来出现了**具体**身份 + 那个具体身份**不是**这条 partial 的 run。
    const claimedLater = deltaEntry !== null && isUnknownOwner(deltaEntry.runId)
      && laterOwner !== null && !isUnknownOwner(laterOwner) && laterOwner !== runId;
    const sameRun = !claimedLater
      && (isUnknownOwner(deltaOwner) || isUnknownOwner(runId) || deltaOwner === runId);
    if (sameRun && es.deltaText.value === text) {
      removeDeltaEntry();
      es.deltaText.value = null;
    }
  }

  function addMessage(m: ChatMessage) {
    if (renderedIds.value) {
      if (renderedIds.value.has(m.id)) return; // 去重（refresh 与流式缓冲竞态）
      renderedIds.value.add(m.id);
    }
    // issue #188：加载/刷新路径由 DTO 的投影字段重建工具卡片与推理展示（实时/历史事件路径不变）。
    // reasoning 与正文分离、默认收起（StreamPanel 可展开）；仅加载/刷新路径产出（实时推理增量不展示）。
    if (typeof m.reasoning === 'string' && m.reasoning !== '') {
      entries.value.push({ kind: 'reasoning', id: m.id, text: m.reasoning });
    }
    // 工具卡片与实时路径**共用同一** es.toolCards Map（按 callId 幂等）→ 历史事件已建卡片时不再占位，
    // 同一调用不会渲染两张卡片；仅凭 DTO（无事件）也能渲染卡片。卡片排在正文气泡前（先工具后答复）。
    if (Array.isArray(m.toolCalls)) {
      m.toolCalls.forEach((call, index) => {
        // issue #283：整个 call（含引擎投影带的 `durationMs`）一并交给 projectToolCard——
        // 刷新后卡片仍能显示耗时，但实时路已拿到的值不会被它覆盖（覆盖规则在 composable 里）。
        // issue #279：身份键与实时路同一把尺（含轮号），另把 provider `id`/`run_id` 作为关联别名传过去。
        const ident = toolCardIdentity(m.id, m.run_id, call, index);
        es.projectToolCard(ident.key, call, ident.alias);
      });
    }
    // 仅助手终稿渲染 Markdown 子集（先转义后格式化，XSS 安全）；用户消息与系统注入
    // （synthetic）保持纯文本。流式增量（delta）全程文本追加，run_end 终稿经
    // refreshSession → addMessage 整体渲染（半截 ``` 不炸布局）。
    // issue #189：有折叠时在正文气泡前推一条独立折叠横幅 entry（绑定消息 id，非 .msg 气泡视觉）。
    if (m.folded && typeof m.folded === 'object' && typeof m.folded.text === 'string') {
      entries.value.push({ kind: 'folded', id: m.id, sessionId: sessionId.value, folded: m.folded });
    }
    const isMd = m.role === 'assistant' && !m.synthetic;
    entries.value.push({
      kind: 'msg',
      id: m.id,
      role: m.role,
      synthetic: !!m.synthetic,
      text: (m.synthetic ? t('workbench.systemInjection', { content: m.content }) : m.content),
      html: isMd ? renderMarkdown(m.content) : null,
      sessionId: sessionId.value, // issue #189：横幅「查看原文」按 (会话, 轮) 调端点，绑定所属会话
      // issue #282：消息时刻原样透传（字符串才收；缺失/脏值不写键 ⇒ StreamPanel 不出 `<time>`）。
      ...(typeof m.created_at === 'string' && m.created_at !== '' ? { createdAt: m.created_at } : {}),
      // issue #243：终局正文是被文本化的工具调用 ⇒ 该气泡带中性状态标记（只在后端写了 true 时；否则不写键）。
      ...(m.textualized_tool_call === true ? { textualized: true } : {}),
      // issue #346：这句输入在起跑前就被取消 ⇒ 气泡给正文删除线 + 一行说明（同样只在后端写了 true 时）。
      // 名字用 DTO 原词 `cancelled`（不在宿主侧改名，免得两边口径漂移）。
      ...(m.cancelled === true ? { cancelled: true } : {}),
    });
  }

  /**
   * 试用台账 #10：把一批「消息 + 展示类事件」按 seq 归并后逐项回放——openSession 首屏与
   * loadOlderMessages 更早批次**共用同一条回放链路**（不另写第二份，语义逐字一致）。
   * issue #300：**在调 replayEvent 之前**分流。partial_output 只存在于历史响应里（不落库、
   * 不进 SSE），既不进 EVENT_TYPES 也不进 HISTORY_REPLAY_TYPES ⇒ 自己推 entry；
   * **不喂 replayEvent**（它拿不到这个 type，自然不产工具卡片/分隔行，也不会「实时一条 + 历史一条」）。
   */
  function replayMergedBatch(
    merged: Array<{ seq: number; msg?: ChatMessage; ev?: RunHistoryEvent }>,
    mode: ReplayMode = 'initial',
  ) {
    for (const item of merged) {
      if (item.msg) addMessage(item.msg);
      else if (item.ev && item.ev.type === 'partial_output') addPartialOutput(item.ev);
      // issue #236：终态分隔条的响应期合成项（同一种存在方式：不落库、不进 SSE、不进两个集合）。
      else if (item.ev && item.ev.type === RUN_TERMINATION_TYPE) addRunTermination(item.ev);
      // 审计第 4 条：`mode` 一路透传下去（旧页回放不得清实时气泡 / 不得回退轮水位）。
      else if (item.ev) es.replayEvent(item.ev, mode);
    }
  }

  // ---- issue #189：折叠段原文懒加载（GET /api/sessions/:id/folded/:round，只读）----
  // 按 (sessionId, round) 缓存；404（folded_payload_not_found）视为「无原文」（missing 态，友好提示不抛红）；
  // 其他错误可重试。loading/loaded/missing/error 四态暴露给 StreamPanel。
  const foldedOriginals = ref<Record<string, FoldedOriginalState>>({});

  function foldedOriginalKey(sid: string, round: number): string {
    return `${sid}:${round}`;
  }

  /** 取当前折叠原文状态（无记录 = 尚未加载，组件按 idle 处理）。 */
  function getFoldedOriginal(sid: string, round: number): FoldedOriginalState | undefined {
    return foldedOriginals.value[foldedOriginalKey(sid, round)];
  }

  /**
   * 懒加载某轮折叠前原文。已加载/加载中直接返回（缓存命中不重发）；error 态由组件传
   * force=true 重试。返回加载后的状态，便于调用方/测试断言。
   *
   * issue #431：**故意不加迟到/换账号守卫**。缓存键 = `sid:round` ⇒ 复位后迟到的响应只会把
   * 上一账号的原文放回一个已清空的 `Record`（内存残留，不串界面：新账号的键不可能相同），
   * 而**同一账号**回头再开那个会话时这条缓存本来就该命中。加守卫反而会把「已拿到的原文」丢掉。
   */
  async function loadFoldedOriginal(
    sid: string,
    round: number,
    opts: { force?: boolean } = {},
  ): Promise<FoldedOriginalState> {
    const key = foldedOriginalKey(sid, round);
    const cur = foldedOriginals.value[key];
    if (cur && !(opts.force && cur.status === 'error')) return cur;
    foldedOriginals.value[key] = { status: 'loading' };
    try {
      const data = await api<{
        round: number; turns: FoldedOriginalTurn[];
        source?: 'rebuilt' | 'archive'; truncated?: boolean; dropped_messages?: number;
      }>(
        `/api/sessions/${encodeURIComponent(sid)}/folded/${encodeURIComponent(String(round))}`,
      );
      // #375：三个可选键只在后端给了时写（旧后端无此键 ⇒ 不渲染截断说明）。
      const next: FoldedOriginalState = {
        status: 'loaded',
        turns: Array.isArray(data.turns) ? data.turns : [],
        ...(data.source === 'rebuilt' || data.source === 'archive' ? { source: data.source } : {}),
        ...(data.truncated === true ? { truncated: true } : {}),
        ...(Number.isSafeInteger(data.dropped_messages) ? { droppedMessages: data.dropped_messages as number } : {}),
      };
      foldedOriginals.value[key] = next;
      return next;
    } catch (e) {
      const next: FoldedOriginalState =
        e instanceof ApiError && (e.status === 404 || e.code === 'folded_payload_not_found')
          ? { status: 'missing' }
          : { status: 'error', message: e instanceof Error ? e.message : String(e) };
      foldedOriginals.value[key] = next;
      return next;
    }
  }

  /**
   * issue #189（追加）：当前会话头部状态行数据：
   * messages = 消息数：#197 口径修正——优先用后端 DTO 的会话总数 message_count（全量 messages 行、
   * 含 synthetic，与侧栏列表 message_count 同源）；DTO 的 messages 只是分页窗口（limit 默认 20），
   * 长会话只按已加载条数会少报。缺失（旧后端/其他入口）回退已加载 msg entry 数；两数取大——
   * DTO 快照后实时新增的消息（send/SSE）不得被旧快照吃掉回退。folded = DTO 带 folded 字段的消息数。
   * 无选中会话 → null（不渲染）。
   */
  const sessionStats = computed(() => {
    if (!sessionId.value) return null;
    let messages = 0;
    let folded = 0;
    for (const en of entries.value) {
      if (en.kind === 'msg') messages++;
      else if (en.kind === 'folded') folded++;
    }
    const total = sessionMessageCount.value;
    // #451：压缩累计**不进**这个对象——它是独立的一行（口径不同，见 StreamPanel 的注释），
    // 由 store 自己的 `sessionCompaction` ref 承载，免得给既有形状加键。
    return { messages: total != null ? Math.max(total, messages) : messages, folded };
  });

  // ---- 流式增量气泡（旧 S.deltaBuf DOM 的数组等价：round_start 后半截增量留在流里）----
  let deltaEntry: Extract<StreamEntry, { kind: 'delta' }> | null = null;
  watch(es.deltaText, (v, old) => {
    if (v === null) { deltaEntry = null; return; }
    if (old === null) {
      // E 条：这段气泡的身份在**它诞生那一刻**就定下来（composable 那边 `deltaRunId` 与 `deltaText`
      // 同生共死）；这里兜一层 `activeRunId` 是给「不经过事件面直接写 deltaText」的调用方
      // （既有单测/旧后端）留的旧口径，不至于因为身份未知就永远撤不掉重复气泡。
      deltaEntry = { kind: 'delta', text: '', runId: es.deltaRunId.value ?? es.activeRunId.value ?? null };
      entries.value.push(deltaEntry);
      // ⚠️ 必须改回读数组里的 reactive proxy：数组内部存的是 raw 对象，直接 mutate push 前的
      // raw 引用不经过 proxy set 陷阱 → 不触发渲染（打字机效果丢失，文字要等下一次
      // entries 结构变更才"顺带"出现）。indexOf 对 raw/proxy 双向解引用（Vue 数组
      // instrumentation），removeDeltaEntry 持 proxy 照常命中。
      const stored = entries.value[entries.value.length - 1];
      if (stored?.kind === 'delta') deltaEntry = stored;
    }
    if (deltaEntry) deltaEntry.text = v;
  });
  // 当前 run_end 移除活动增量占位（旧 S.deltaBuf.remove()）。
  // ⚠ `if (!deltaEntry) return;` 是**不可达但承重**的早退（copilot 第五轮 ②）：`deltaText` 非空时 watcher 必已
  // 建好/留住那条条目，而清空这根指针的三处调用点**都同时**把 `deltaText` 置 `null`（`onCurrentRunEnd`、
  // `applyServerRunState`、本函数末尾那一步）⇒ 「无条目但 `deltaText` 与这条 partial 同文」在真实路径上凑不出来。
  // **不许在这里做任何「顺手清理」**（尤其不许在这里删 `kind:'partial'`：partial 的归属与撤不撤 delta 气泡无关，
  // 删错了就是用户正看的正文凭空消失）。防这个变异的用例是源码钉（`workbench.spec.ts` 里名字带「源码钉」那条），
  // 理由同上：运行时走不到这个分支，运行时用例钉不住它。
  function removeDeltaEntry() {
    if (!deltaEntry) return;
    const i = entries.value.indexOf(deltaEntry);
    if (i !== -1) entries.value.splice(i, 1);
    deltaEntry = null;
  }

  function applyServerRunState(serverRunId: string | null, previousRunId: string | null): string | null {
    es.activeRunId.value = serverRunId;
    // issue #282：服务端说「这个会话有活跃 run」时登记动量，但**起跑时刻未知**（页面是中途打开的，
    // 我们没看见它的开始）⇒ startedAt=null ⇒ 状态条不出「本 run 0:05」这种从我看到它才起算的假时长。
    // 服务端说没有活跃 run ⇒ 复位（拿不到它的终态数字就不显示，不猜）。
    if (typeof serverRunId === 'string' && serverRunId !== '') momentum.beginRun(serverRunId, null);
    else momentum.reset();
    if (previousRunId === null || serverRunId !== null) return null;
    es.deltaText.value = null;
    removeDeltaEntry();
    // issue #236：重开会话时 history 已经先归并过（合成项可能已经给出**带具体 reason** 的终态分隔行）
    // ⇒ 不再叠一条通用「连接中断期间该 run 已结束」。没有那条时（窗口没盖到 / 旧后端）才退到通用提示。
    if (!hasRunTerminationRendered(previousRunId)) {
      entries.value.push({ kind: 'sep', text: t('stream.event.missedRunEnd') });
      markRunTerminationRendered(previousRunId);
    }
    return previousRunId;
  }

  async function reconcileActiveRun(id: string): Promise<void> {
    const reqSeq = ++runStateCheckSeq;
    const ctx = ctxSeq.value;
    const sessionReq = sessionReqSeq.value;
    const previousRunId = es.activeRunId.value;
    try {
      const data = await api<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}`);
      if (
        reqSeq !== runStateCheckSeq
        || ctx !== ctxSeq.value
        || sessionReq !== sessionReqSeq.value
        || sessionId.value !== id
        || es.esSessionId.value !== id
        || es.activeRunId.value !== previousRunId
      ) return;
      const serverRunId = data.session?.active_run_id;
      if (serverRunId === undefined || serverRunId === '') return;
      const endedRunId = applyServerRunState(serverRunId, previousRunId);
      if (endedRunId) refreshSession(endedRunId);
    } catch (e) {
      console.error('Failed to reconcile workbench run state after SSE connection', e);
    }
  }

  // ---- initWorkspace ----
  // issue #332：不再接 `user` 参数（原参数只为算 isPlatformAdmin，而它已不可达）——
  // 「谁能走到这里」归路由守卫管，不再归 store 管。
  // issue #1244 §8.5：`preferredApplicationId` = 书架「进入对话」带进来的 `?app=<id>`——命中优先选中。
  async function initWorkspace(preferredApplicationId?: string | null) {
    await loadApplications();
    const preferred = preferredApplicationId != null && preferredApplicationId !== ''
      ? applications.value.find((a) => a.id === preferredApplicationId) ?? null
      : null;
    applicationCwd.value = (preferred ?? applications.value[0] ?? null)?.cwd ?? null;
    updateAvailability();
    if (applications.value.length === 0) {
      // issue #42 语义平移：无目录空态（「先创建目录」）
      return;
    }
    await loadSessions();
  }

  /**
   * issue #1244 §8.5：应用列表数据源改 `GET /api/applications`（`/api/dirs` 退役返 410）。
   * 信封宽容（`api/applications.ts` 同口径）：`items` / `applications` / `dirs` 三种回法都收；
   * 行认 `id`（注册表 ID，subject 绑定用）/ `display_name|name` / `cwd` / 运行态计数。
   * **`cwd` 缺失的行不进**：工作台没有 cwd 就无法过滤会话列表（不猜目录）。
   */
  async function loadApplications(opts: { page?: number; pageSize?: number } = {}) {
    // issue #428：与 loadSessions 同口径的迟到响应守卫（复位会撞这个序号）。
    const reqSeq = ++applicationsReqSeq.value;
    const wantPage = opts.page ?? applicationsPage.value;
    const wantSize = opts.pageSize ?? applicationsPageSize.value;
    applicationsLoading.value = true;
    try {
      const qs = new URLSearchParams({ page: String(wantPage), page_size: String(wantSize) });
      const data = await api<
        PaginatedResponse<Record<string, unknown>> & { applications?: unknown[]; dirs?: unknown[] }
      >(`${APPLICATIONS_PATH}?${qs.toString()}`);
      if (reqSeq !== applicationsReqSeq.value) return; // 过期响应：这轮应用列表已被更新的请求（或换账号复位）接管
      const rawItems = Array.isArray(data.items)
        ? data.items
        : Array.isArray(data.applications)
          ? data.applications
          : (Array.isArray(data.dirs) ? data.dirs : []);
      const items: ApplicationInfo[] = [];
      for (const raw of rawItems) {
        const row = (raw ?? {}) as Record<string, unknown>;
        if (typeof row.cwd !== 'string' || row.cwd === '') continue; // 不猜目录（见头注）
        const name = (typeof row.display_name === 'string' && row.display_name !== '' ? row.display_name
          : typeof row.name === 'string' && row.name !== '' ? row.name : null)
          ?? row.cwd.split('/').pop() ?? row.cwd;
        items.push({
          id: typeof row.id === 'string' && row.id !== '' ? row.id : null,
          name,
          cwd: row.cwd,
          running_count: Number.isFinite(Number(row.running_count)) ? Number(row.running_count) : 0,
          queued_count: Number.isFinite(Number(row.queued_count)) ? Number(row.queued_count) : 0,
        });
      }
      // issue #1213 评审返修：宽容信封没有 `items` 键 ⇒ 那一份就是**全量**，固定成单页；
      // 再按请求的 page_size 推 total_pages 会凭空生成多页页码条。
      const meta = Array.isArray(data.items)
        ? normalizePagination(data.pagination, {
          page: wantPage, pageSize: wantSize, itemCount: items.length,
        })
        : legacySinglePageMeta(items.length);
      applications.value = items;
      applicationsPage.value = meta.page;
      applicationsPageSize.value = meta.page_size;
      applicationsTotal.value = meta.total;
      applicationsTotalPages.value = meta.total_pages;
    } finally {
      if (reqSeq === applicationsReqSeq.value) applicationsLoading.value = false;
    }
  }

  /**
   * ↻ 语义：重拉应用列表；选中目录已不在列表里时回退到第一个应用并重载会话。
   * 目录树刷新由 SidebarPanel 调 DirectoryTree.reload()（组件持有树状态）。
   *
   * 注意（#1213）：分页后「不在当前页」≠「已不存在」——多页时（total_pages > 1）只当选中目录确实
   * 不在已加载的那一页时**不回退选中**（否则翻到第 2 页按 ↻ 就把用户选中的目录换掉了）；
   * 单页（全部目录都在这一页）时保留原来的「已删就去第一个」语义。
   */
  async function refreshApplications() {
    await loadApplications();
    if (applications.value.length === 0 && applicationsTotal.value === 0) {
      applicationCwd.value = null;
      updateAvailability();
      sessions.value = [];
      return;
    }
    const visibleAll = applicationsTotalPages.value <= 1;
    if (visibleAll && applications.value.length > 0 && !applications.value.some((d) => d.cwd === applicationCwd.value)) {
      await selectApplication(applications.value[0].cwd);
    }
  }

  // issue #42 语义平移：无目录 → 禁用输入框/发送/「＋新会话」，placeholder 引导建目录或进入管理台。
  function updateAvailability() {
    noApplication.value = applications.value.length === 0;
  }

  // 侧栏列表（issue #1240）：页码式（固定 page_size=10 + exclude_macro=1）。
  // 切目录 / 新建会话 / 手动刷新 ⇒ 页码归 1 再取（loadSessions 默认 page=1）；翻页走 setSessionsPage(page)。
  async function loadSessions(page = 1): Promise<void> {
    // 评审 LOW-3：请求序号守卫——快速 A→B 切换时，A 的迟到响应不得覆盖 B 的会话列表。
    const reqSeq = ++projectReqSeq.value;
    const prevPage = sessionsPage.value;
    sessionsPage.value = page; // 乐观更新：点页码立刻有反馈；失败在 catch 里回滚
    const qs = new URLSearchParams({
      cwd: applicationCwd.value!,
      page: String(page),
      page_size: String(SESSIONS_PAGE_SIZE),
      exclude_macro: '1',
    });
    let data: PaginatedResponse<Session> & { items?: Session[] };
    try {
      data = await api<PaginatedResponse<Session> & { items?: Session[] }>(`/api/sessions?${qs.toString()}`);
    } catch (e) {
      // 翻页失败：页码回滚到请求前的值（列表与 total/total_pages 本就没动，仍是旧页内容）；错误照旧上抛。
      if (reqSeq === projectReqSeq.value) sessionsPage.value = prevPage;
      throw e;
    }
    if (reqSeq !== projectReqSeq.value) return; // 过期响应：applicationCwd 已变，丢弃
    // 防御性客户端过滤：后端按 cwd 过滤为准；响应带 cwd 时二次对齐（契约差异期双保险）。
    const items = (data.items ?? []).filter((s) => !s.cwd || s.cwd === applicationCwd.value);
    const meta = normalizePagination(data.pagination, { page, pageSize: SESSIONS_PAGE_SIZE, itemCount: items.length });
    // 越界页夹回（口径同四视图 clampPageOf）：数据缩水后服务端回空 items + 更小 total_pages 但原样回显请求页。
    const clampTarget = clampPageOf(meta);
    if (clampTarget !== null && clampTarget !== page) {
      await loadSessions(clampTarget); // 重取夹回后的那一页一次；守卫 target!==本次请求页 ⇒ 不递归翻页
      return;
    }
    sessions.value = items;
    sessionsTotal.value = meta.total;
    sessionsTotalPages.value = meta.total_pages;
    // total_pages=0（空列表）⇒ 页码归 1（此时列表本就是空）；否则用服务端实际生效的页码。
    sessionsPage.value = meta.total_pages === 0 ? 1 : meta.page;
  }

  /** issue #1240：翻页（同页不重发；非法页码空操作）。 */
  async function setSessionsPage(page: number): Promise<void> {
    if (!Number.isFinite(page) || page < 1) return;
    if (page === sessionsPage.value) return;
    await loadSessions(page);
  }

  async function selectApplication(cwd: string, opts: { loadSessions?: boolean } = {}) {
    const shouldLoadSessions = opts.loadSessions ?? true;
    es.closeEs();
    // issue #55 A1：离开旧会话前保存输入草稿（空值则清除）；B1：切目录即无选中会话，清深链。
    saveDraft();
    inputValue.value = '';
    workbenchHooks.onClearRoute?.();
    ctxSeq.value++;
    projectReqSeq.value++;
    applicationCwd.value = cwd;
    sessionId.value = null;
    sessionMessageCount.value = null; // #197：同 resetSessionView——离开会话不得残留旧计数
    sessionModel.value = null; // #1081：模型名同属会话级状态——复位位置与 sessionCompaction 逐处对齐（不得串会话/串账号残留）
    sessionCompaction.value = null; // #451：压缩累计同属会话级状态
    sessionFolds.value = []; // #816：折叠索引同属会话级状态——复位位置与 sessionCompaction 逐处对齐（不得串会话/串账号残留）
    sessionCoach.value = null; // coach：教练态同属会话级状态——复位位置与 sessionCompaction 逐处对齐（不得串会话/串账号残留）
    stopCoachPoll(); // coach：关会话 / 切走 / 换账号 ⇒ 60s 轮询当场停（§8「关掉会话即停」，不许泄漏）
    es.resetStreamState();
    momentum.reset(); // issue #282：离开/切换会话不复用上一个会话的动量数字
    clearRetryFace(); // issue #261B：离开/换开会话（selectApplication / openSession / createApplication / resetSessionView）⇒ 重试面重置
    // issue #85：离开会话/目录切换时清空工具卡片展开记忆（toolCallExpansion）。
    clearExpandedToolCalls();
    resetDelegateSurface(); // issue #592：离开会话/换账号同样不得把上一个 run 的子 run 抽屉与面板留给下一个（会话级视图态）
    renderedIds.value = null;
    sessions.value = [];
    // 评审修复：与 resetSessionView 对齐的状态复位（旧版同时复位自动跟随/「↓ 最新」/抽屉——
    // 这三项属视图层，由 WorkbenchView 监听 applicationCwd/sessionId 变化处理）。
    streamDefaultText();
    updateAvailability();
    if (shouldLoadSessions && applicationCwd.value) await loadSessions();
  }

  // 旧 $('stream').innerHTML = '<p class="muted">选择或新建会话</p>' 的等价：
  // 空 entries + 视图据空态渲染默认文案。
  function streamDefaultText() {
    entries.value = [];
  }

  async function openSession(id: string) {
    const previouslyActiveRunId = sessionId.value === id ? es.activeRunId.value : null;
    const reqSeq = ++sessionReqSeq.value;
    const ctx = ctxSeq.value;
    es.closeEs();
    // issue #55 A1：离开旧会话前保存草稿（空值则清除），切回时恢复。
    saveDraft();
    inputValue.value = drafts.get(id) ?? '';
    sessionId.value = id;
    es.resetStreamState();
    momentum.reset(); // issue #282：离开/切换会话不复用上一个会话的动量数字
    clearRetryFace(); // issue #261B：离开/换开会话（selectApplication / openSession / createApplication / resetSessionView）⇒ 重试面重置
    // issue #85：离开会话/目录切换时清空工具卡片展开记忆（toolCallExpansion）。
    clearExpandedToolCalls();
    resetDelegateSurface(); // issue #592：离开会话/换账号同样不得把上一个 run 的子 run 抽屉与面板留给下一个（会话级视图态）
    renderedIds.value = new Set();
    refreshInFlight = null; // issue #799：旧会话没落完的终态补拉不得泄漏到新会话（口径同 olderMessagesCursor）
    lastRefreshedIds = null; // R3：旧会话的权威快照 id 集不得泄漏到新会话（口径同 olderMessagesCursor）
    entries.value = [];
    sessionMessageCount.value = null; // #197：先清旧会话的计数，加载失败/竞态丢弃时不得串会话残留
    sessionModel.value = null; // #1081：模型名同属会话级状态（不得把上一个会话的绑定名留给下一个）
    sessionCompaction.value = null; // #451：压缩累计同属会话级状态，不得串会话残留
    sessionFolds.value = []; // #816：折叠索引同属会话级状态——复位位置与 sessionCompaction 逐处对齐（不得串会话/串账号残留）
    sessionCoach.value = null; // coach：教练态同属会话级状态——复位位置与 sessionCompaction 逐处对齐（不得串会话/串账号残留）
    stopCoachPoll(); // coach：关会话 / 切走 / 换账号 ⇒ 60s 轮询当场停（§8「关掉会话即停」，不许泄漏）
    olderMessagesCursor.value = null; // 试用台账 #10：旧会话的游标不得泄漏到新会话（加载成功后重赋）
    olderEventsCursor.value = null;
    let data: SessionDetail;
    let history: { events: RunHistoryEvent[]; next_cursor?: number | null } | null = null;
    try {
      // issue #89：详情与展示类事件历史**并行**拉取（转录即真相对齐）；历史端点失败降级为
      // 纯文本视图（旧行为），不影响详情加载。
      const [d, h] = await Promise.all([
        // 试用台账 #10：首屏显式取满后端窗口上限（默认只给 20 条，长会话开头「看起来消失」）。
        api<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}?limit=${MESSAGES_PAGE_LIMIT}`),
        api<{ events: RunHistoryEvent[]; next_cursor?: number | null }>(`/api/sessions/${encodeURIComponent(id)}/events/history`).catch(() => null),
      ]);
      data = d;
      history = h;
    } catch (e) {
      if (reqSeq !== sessionReqSeq.value || ctx !== ctxSeq.value) return;
      if (e instanceof ApiError && (e.code === 'not_found' || e.status === 404)) {
        resetSessionView(); // issue #55 B1：会话不存在（已删除/深链失效）：静默回退默认视图（清 hash）
        return;
      }
      // 评审修复：其他错误（网络/5xx）区分处理——保留 hash（可刷新重试）+ stream 区 syserr。
      entries.value.push({ kind: 'syserr', text: t('errors.sessionLoadFailed') });
      return;
    }
    if (reqSeq !== sessionReqSeq.value || ctx !== ctxSeq.value) return;
    // #197：头部消息数的权威源——后端全量计数（非分页窗口的 messages 长度）；非法/缺失 → null 回退。
    sessionMessageCount.value = typeof data.session?.message_count === 'number'
      && Number.isFinite(data.session.message_count)
      ? data.session.message_count
      : null;
    // #1081：顶标模型号——只信字符串（无绑定后端给 null，旧后端缺键 ⇒ undefined ⇒ 同样不渲染）。
    sessionModel.value = typeof data.session?.model === 'string' && data.session.model !== ''
      ? data.session.model
      : null;
    // R3（评审第 3 条）：首屏同源——记下首屏权威快照的消息 id 集（与 refreshSession 同口径）。
    lastRefreshedIds = new Set((data.messages ?? []).map((m) => String(m.id)));
    // #451：压缩累计（键缺席 ⇒ null ⇒ 不渲染；脏值 ⇒ 归一化成 null，绝不渲染半截汇总）。
    sessionCompaction.value = normalizeSessionCompaction(data.session?.compaction);
    // #816：折叠索引与压缩累计**同处**取（首屏与 run 终态补拉都是这两个端点字段；旧后端无 folds 键 ⇒ normalize 退化成 [] ⇒ 常驻条一个字节都不出）。
    sessionFolds.value = normalizeSessionFolds(data.session?.folds);
    // coach（§8）：详情带 `coach` 键就取（旧后端缺键 ⇒ null ⇒ pill 画「关」，不猜）；armed 则顺手挂上 60s 轮询。
    sessionCoach.value = data.session?.coach === undefined ? null : normalizeCoach(data.session.coach);
    syncCoachPoll();
    // issue #370：刷新 / 切会话 / 断线重连后的队列补齐（`queue_update` 是 live-only、不落库，
    // 没有这一行，刷新后队列条就会凭空消失）。blocked 不在详情里——它只在有队列时才有意义，
    // 由下一帧 queue_update 带上；这里先清，免得留着上个会话的原因。
    applyQueueSnapshot(data.session?.queued_messages);
    es.lastSeq.value = data.last_seq;
    renderedIds.value = new Set();
    // issue #89：messages（addMessage）与历史 run_events（es.replayEvent）按 seq 归并回放——
    // 历史工具卡片走 toolCards/StreamPanel 同一渲染路径（callId 去重），judge → variant='judge'
    // 的 sep，消息与卡片按 seq 正确穿插。replayEvent 为 history 模式：不推进水位线、不驱动
    // 运行态状态机（run_end 已被后端白名单与前端双层短路）。
    const merged: Array<{ seq: number; msg?: ChatMessage; ev?: RunHistoryEvent }> = [
      ...data.messages.map((m) => ({ seq: m.seq ?? 0, msg: m })),
      ...(history?.events ?? []).map((ev) => ({ seq: ev.seq, ev })),
    ];
    merged.sort((a, b) => a.seq - b.seq);
    replayMergedBatch(merged);
    // 试用台账 #10：记住更早批次的游标（后端 next_cursor；null = 已翻到第一条消息）。
    olderMessagesCursor.value = positiveIntOrNull(data.next_cursor);
    olderEventsCursor.value = positiveIntOrNull(history?.next_cursor);
    const serverRunId = data.session.active_run_id;
    if (serverRunId === null || (typeof serverRunId === 'string' && serverRunId !== '')) {
      applyServerRunState(serverRunId, previouslyActiveRunId);
    } else if (previouslyActiveRunId !== null) {
      es.activeRunId.value = previouslyActiveRunId;
    }
    es.connect(id);
  }

  /**
   * 试用反馈 #10：加载更早一批消息。
   * 后端 keyset 分页早已完备（getSession `?cursor&limit`、events/history `?before&limit`，
   * 都返 next_cursor），但此前前端只取最新一窗且从不消费 next_cursor ⇒ 长会话「开头从
   * 压缩横幅开始」，最早的对话永远看不见（DB 里都在，不是压缩删的，纯读面缺陷）。
   * 更早批次走与 openSession **同一条回放链路**（按 seq 归并；renderedIds/callId/卡片键
   * 幂等），再把本批新产出的连续 entry 块**整段移到 entries 头部**：整批都比已加载的旧、
   * 批内顺序已按 seq 排好，整块搬移安全；await 期间实时路推入的 entry 留在原位（它们本来
   * 就更新，相对序不变）。滚动锚定归视图（WorkbenchView watch olderPrependSeq 补 scrollTop）。
   */
  async function loadOlderMessages(): Promise<boolean> {
    const sid = sessionId.value;
    const cursor = olderMessagesCursor.value;
    if (!sid || cursor == null || olderLoading.value) return false;
    olderLoading.value = true;
    try {
      const eventsBefore = olderEventsCursor.value;
      const [data, olderEvents] = await Promise.all([
        api<SessionDetail>(`/api/sessions/${encodeURIComponent(sid)}?limit=${MESSAGES_PAGE_LIMIT}&cursor=${cursor}`),
        // eventsBefore=null：首拉失败或事件已到底 ⇒ 更早批次只回放消息（工具卡片由 DTO 投影兜底）。
        eventsBefore == null
          ? Promise.resolve(null)
          : api<{ events: RunHistoryEvent[]; next_cursor?: number | null }>(
            `/api/sessions/${encodeURIComponent(sid)}/events/history?limit=${OLD_EVENTS_PAGE_LIMIT}&before=${eventsBefore}`,
          ).catch(() => null),
      ]);
      if (sessionId.value !== sid) return false; // 往返期间已切会话：entries 已由 openSession 重建，本批丢弃
      olderMessagesCursor.value = positiveIntOrNull(data.next_cursor);
      if (olderEvents !== null) olderEventsCursor.value = positiveIntOrNull(olderEvents.next_cursor);
      const merged: Array<{ seq: number; msg?: ChatMessage; ev?: RunHistoryEvent }> = [
        ...data.messages.map((m) => ({ seq: m.seq ?? 0, msg: m })),
        ...(olderEvents?.events ?? []).map((ev) => ({ seq: ev.seq, ev })),
      ];
      merged.sort((a, b) => a.seq - b.seq);
      const anchor = entries.value.length;
      // 审计第 4 条：**旧页回放口径**（与 openSession 的首屏历史重建区分开）——旧页不得清正在
      // 流的实时气泡、不得把本轮的轮水位回退到旧页那一轮（否则当前轮快照被双闸误杀，正文打死）。
      replayMergedBatch(merged, 'older-page');
      if (entries.value.length > anchor) {
        // 只搬「本批回放新产出」的那一段（anchor→尾）到头部；实时路/旧批次位置相对不动。
        entries.value.unshift(...entries.value.splice(anchor));
        olderPrependSeq.value += 1; // 通知视图锚定滚动位置
      }
      return true;
    } catch {
      return false; // 加载失败：游标原地不动，入口按钮保留可重试
    } finally {
      olderLoading.value = false;
    }
  }

  /** 旧 newSess.onclick：建会话 → 重取第 1 页 → 打开（路由 push 由视图做）。 */
  async function createSession(): Promise<Session | null> {
    const ctx = ctxSeq.value;
    creatingSession.value = true;
    try {
      // issue #1244 §8.5：cwd 腿退役（带 `cwd`/`project_id` 会被 400 拒）——subject 三键，应用来自书架注册表。
      const subjectId = applicationId.value;
      if (subjectId === null) {
        // 当前目录不是注册表应用（合成行/旧数据）：宁可不发这发请求，也不拿脏 subject 去烧服务端校验。
        alert(t('errors.noApplicationSelected'));
        return null;
      }
      const { session } = await api<{ session: Session }>('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({ subject_type: 'application', subject_id: subjectId, mode: 'writable' }),
      });
      if (ctx !== ctxSeq.value) return null;
      // issue #1240：新建会话 ⇒ 一律重取第 1 页（取消 unshift 这个「第二份真相」）：
      // 列表 / sessionsPage / sessionsTotal / sessionsTotalPages 全走 loadSessions 同一个来源。
      await loadSessions(1);
      if (ctx !== ctxSeq.value) return null; // loadSessions 在途期间可能换人/换目录 ⇒ 作废
      return session;
    } catch (e) {
      if (ctx !== ctxSeq.value) return null;
      alert(t('errors.createSessionFailed', { message: e instanceof Error ? e.message : String(e) }));
      return null;
    } finally {
      creatingSession.value = false;
    }
  }

  /**
   * issue #84 P5「＋ 新建目录」：取简实现——直接以该 cwd 建会话，服务端校验 + mkdir 顺带确保目录；
   * 成功后切到该目录上下文并把新会话置顶（视图 emit select-session 打开）。返回错误文案；error=null 成功。
   */
  async function createApplication(name: string): Promise<{ error: string | null; session?: Session }> {
    if (!APP_NAME_RE.test(name)) {
      return { error: t('errors.dirNameInvalid') };
    }
    const cwd = `~/projects/${name}`;
    // issue #431：与 createSession 同族的守卫，但**比的是用户代次而不是 `ctxSeq`**：
    // 本函数是当时唯一一处在 `await` 之后直接整块写目录上下文而无守卫的（`applicationCwd` / `sessions` /
    // `applications.push` / `updateAvailability`），「A 建目录在途 → 登出 → B 秒登录 → A 的回包最后落地」
    // 会把 B 刚加载好的上下文整块盖掉。⚠ **不能用 `ctxSeq` 做判据**：`selectApplication` 与 `refreshApplications`
    // 的回退在**同一个人**身上也撞它，那样会把「新建成功」误判成作废 ⇒ 目录建了、modal 既不报错
    // 也不跳转、界面无声消失（评审实测指出）。
    const scope = scopeSeq.value;
    let session: Session;
    try {
      ({ session } = await api<{ session: Session }>('/api/sessions', {
        method: 'POST',
        body: JSON.stringify({ cwd }),
      }));
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
    if (scope !== scopeSeq.value) {
      // 在途期间**换了人**（`resetForUserSwitch` 撞 scopeSeq）⇒ **不把上下文抢回来**。
      // 目录与服务端会话确实建出来了（不撤），也不报错（不是失败）；且不把 session 递回调用方
      // ⇒ NewDirectoryModal 不会 `emit('created')` ⇒ 视图不会跳到一个已经不属于当前登录者的会话。
      return { error: null };
    }
    // 目录上下文切换（等价 selectApplication 的复位语义）：关流/存草稿/清深链/复位协议状态。
    es.closeEs();
    saveDraft();
    inputValue.value = '';
    workbenchHooks.onClearRoute?.();
    ctxSeq.value++;
    projectReqSeq.value++;
    applicationCwd.value = cwd;
    sessionId.value = null;
    sessionMessageCount.value = null; // #197：同 resetSessionView——离开会话不得残留旧计数
    sessionModel.value = null; // #1081：模型名同属会话级状态——createApplication 的目录切换复位块同口径（不得串会话残留）
    sessionCompaction.value = null; // #451：压缩累计同属会话级状态
    sessionFolds.value = []; // #816：折叠索引同属会话级状态——复位位置与 sessionCompaction 逐处对齐（不得串会话/串账号残留）
    sessionCoach.value = null; // coach：教练态同属会话级状态——复位位置与 sessionCompaction 逐处对齐（不得串会话/串账号残留）
    stopCoachPoll(); // coach：关会话 / 切走 / 换账号 ⇒ 60s 轮询当场停（§8「关掉会话即停」，不许泄漏）
    es.resetStreamState();
    momentum.reset(); // issue #282：离开/切换会话不复用上一个会话的动量数字
    clearRetryFace(); // issue #261B：离开/换开会话（selectApplication / openSession / createApplication / resetSessionView）⇒ 重试面重置
    // issue #85：离开会话/目录切换时清空工具卡片展开记忆（toolCallExpansion）。
    clearExpandedToolCalls();
    resetDelegateSurface(); // issue #592：离开会话/换账号同样不得把上一个 run 的子 run 抽屉与面板留给下一个（会话级视图态）
    renderedIds.value = null;
    sessions.value = [];
    streamDefaultText();
    // 目录列表兜底补齐（服务端 mkdir 后该目录必然存在于磁盘，正常路径 loadApplications 也能看到）。
    if (!applications.value.some((d) => d.cwd === cwd)) {
      applications.value.push({ name, cwd, running_count: 0, queued_count: 0 });
      applicationsTotal.value += 1; // #1213 分页：新建的目录也计入目录总数
    }
    updateAvailability();
    // issue #1240：取消 unshift（第二份真相）——新目录的会话列表/页码/分页元数据一律重取第 1 页，
    // 不残留上一个目录的 sessionsTotal/sessionsTotalPages。
    await loadSessions(1);
    if (scope !== scopeSeq.value) return { error: null }; // loadSessions 在途期间换人 ⇒ 不把新会话递回调用方
    return { error: null, session };
  }

  /**
   * issue #107：侧栏内联重命名——PATCH /api/sessions/:id {title}，成功后**原地**更新列表项
   * `title`/`title_source`（不整表 loadSessions：重命名不影响排序语义之外的任何字段）。
   * 空串/纯空白本地拦截（不发请求）：空串落库会置 title_source='manual'，**永久关掉**后续自动命名
   * （issue #88 守卫）——宁可无操作。超长按 SESSION_TITLE_MAX_LEN 截断（与后端 ≤200 口径一致）。
   * @returns error=null 成功；否则为错误文案（失败**不动** store，调用方回退展示旧标题）。
   */
  async function renameSession(id: string, title: string): Promise<{ error: string | null }> {
    const clean = title.trim().slice(0, SESSION_TITLE_MAX_LEN);
    if (!clean) return { error: t('errors.renameEmpty') };
    try {
      const { session } = await patchSessionTitle(id, clean);
      const item = sessions.value.find((s) => String(s.id) === String(id));
      if (item) {
        item.title = session.title;
        item.title_source = session.title_source ?? 'manual';
      }
      return { error: null };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * issue #114：「AI 改名」——POST /api/sessions/:id/ai-title，成功后**原地**更新列表项
   * `title`/`title_source`（同 renameSession 的原地更新模式，不整表 loadSessions）。
   * 失败**不动** store（旧标题保留），返回错误文案供调用方做行内提示。
   * @returns error=null 成功；否则为服务端 error.message（409 无 provider / 502 上游失败）
   */
  async function aiRenameSession(id: string): Promise<{ error: string | null }> {
    try {
      const { session } = await postSessionAiTitle(id);
      const item = sessions.value.find((s) => String(s.id) === String(id));
      if (item) {
        item.title = session.title;
        item.title_source = session.title_source ?? 'manual';
      }
      return { error: null };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * issue #488：「隐藏」会话——DELETE /api/sessions/:id（后端把 status 置 `archived`，**不删任何数据**），
   * 成功后**原地**把那一项从 `sessions` 里摘掉（同 renameSession 的「原地更新、不整表刷新」先例：
   * `listSessions` 的 where 里硬过滤 `status='active'` ⇒ 服务端下一轮也只会少这一条，整表重拉是白花一次请求）。
   *
   * - **界面词只有「隐藏」**（决策 D1）：后端语义是归档，账本一个字节不动，且本片不做找回（D2），
   *   所以这里不出现 delete/删除字样，函数名也照界面词走 `hideSession`。
   * - 摘掉的正是当前 `sessionId` ⇒ 调 `resetSessionView()`（决策 D4：回工作台首页 + 清空对话窗口）。
   * - 有活跃 run 沿用后端既有 **409 `run_in_progress`**（决策 D5）：不改契约、不加错误码，
   *   把 `code` 一起交回调用方，由侧栏出母语提示；失败**不动** store（行必须还在，可原地重试）。
   * @returns `error=null` 成功；否则 `error` 为展示文案、`code` 为服务端错误码（调用方按 `run_in_progress` 分岔）。
   */
  async function hideSession(id: string): Promise<{ error: string | null; code: string | null }> {
    try {
      await api(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
    } catch (e) {
      // 失败绝不静默、也绝不动列表：文案与错误码一并交回（409 run_in_progress 要靠 code 认出来）。
      return {
        error: toDisplayText(e instanceof Error ? e.message : e),
        code: e instanceof ApiError ? e.code ?? null : null,
      };
    }
    const at = sessions.value.findIndex((s) => String(s.id) === String(id));
    if (at >= 0) sessions.value.splice(at, 1);
    // D4：隐藏的是眼前正看着的会话 ⇒ 详情区必须整体复位（sessionId 归空 + entries 清空 + 清深链）。
    // 判空必须留：`sessionId` 为 null 时 String(null)==='null'，可能撞上字面量 id。
    if (sessionId.value != null && String(sessionId.value) === String(id)) resetSessionView();
    return { error: null, code: null };
  }

  /** 深链解析（旧 resolveHashSession；跨项目切项目由调用方决定路由写回）。 */
  async function resolveRouteSession(sid: string): Promise<void> {
    if (sessions.value.some((s) => String(s.id) === String(sid))) {
      await openSession(sid);
      return;
    }
    let session: Session;
    try {
      ({ session } = await api<{ session: Session }>(`/api/sessions/${encodeURIComponent(sid)}`));
    } catch (e) {
      if (e instanceof ApiError && (e.code === 'not_found' || e.status === 404)) {
        resetSessionView(); // 深链失效：静默回退默认视图（含清 hash）
        return;
      }
      entries.value.push({ kind: 'syserr', text: t('errors.sessionLoadFailed') });
      return;
    }
    // issue #281：`session` 本身可能就是**缺的**（旧后端/网关改写回包、200 但没 `session` 键）。
    // 旧代码在这里直接读 `session.cwd` ⇒ `TypeError: Cannot read properties of undefined (reading
    // 'cwd')`，而它在 onMounted 的 await 链上 ⇒ 变成 Unhandled Rejection（ 记的那处，
    // 行号已漂到这一行）。判空后**照样报可见错误**——判空不是吞掉真实错误，只是不再拿 TypeError 代替它。
    if (session == null || typeof session !== 'object') {
      entries.value.push({ kind: 'syserr', text: t('errors.sessionLoadFailed') });
      return;
    }
    // issue #84 P5：跨目录深链——会话详情带 cwd，切到其目录（磁盘推导视图必有该目录；
    // 防御性兜底：列表缺项时合成一个，避免下拉空白）。
    const cwd = session.cwd;
    if (cwd && cwd !== applicationCwd.value) {
      if (!applications.value.some((d) => d.cwd === cwd)) {
        applications.value.push({ name: cwd.split('/').pop() ?? cwd, cwd, running_count: 0, queued_count: 0 });
        applicationsTotal.value += 1; // #1213 分页：目录总数同步 +1
      }
      await selectApplication(cwd);
    }
    await openSession(sid);
    // 评审修复：selectApplication 会清路由（旧版抹 hash），这里把深链写回（replace 无害 no-op）。
    workbenchHooks.onDeepLinkRestored?.(sid);
  }

  /**
   * issue #281：把一条**人看得见**的错误推进消息流（复用既有 `.syserr` 红色错误行，**不新增 UI
   * 结构**）。给 `onMounted` 这类「Vue 不等的异步钩子」用：失败必须落到界面上，而不是只活在控制台。
   * 文案由调用方过 `toDisplayText` 收口（不许渗 `[object Object]` / `undefined`）。
   */
  function pushStreamError(text: string): void {
    entries.value.push({ kind: 'syserr', text });
  }

  /** issue #55 B1：会话不存在/popstate 回退 → 静默回默认视图（不动项目/会话列表，只清详情区）。 */
  function resetSessionView() {
    es.closeEs();
    // issue #55 A1：popstate 回退也属「离开会话」，先存草稿（空值则清除）。
    saveDraft();
    sessionId.value = null;
    sessionMessageCount.value = null; // #197：无选中会话 → 不得复用旧会话的计数
    sessionModel.value = null; // #1081：模型名同属会话级状态——复位位置与 sessionCompaction 逐处对齐（不得串会话/串账号残留）
    sessionCompaction.value = null; // #451：无选中会话 → 压缩累计一并清（否则切走再切回会看到上一个会话的数）
    sessionFolds.value = []; // #816：折叠索引同属会话级状态——复位位置与 sessionCompaction 逐处对齐（不得串会话/串账号残留）
    sessionCoach.value = null; // coach：教练态同属会话级状态——复位位置与 sessionCompaction 逐处对齐（不得串会话/串账号残留）
    stopCoachPoll(); // coach：关会话 / 切走 / 换账号 ⇒ 60s 轮询当场停（§8「关掉会话即停」，不许泄漏）
    applyQueueSnapshot({ steering: [], follow_up: [] }); // #370：队列同样是会话级状态
    olderMessagesCursor.value = null; // 试用台账 #10：分页游标同属会话级状态，一并清
    olderEventsCursor.value = null;
    es.resetStreamState();
    momentum.reset(); // issue #282：离开/切换会话不复用上一个会话的动量数字
    clearRetryFace(); // issue #261B：离开/换开会话（selectApplication / openSession / createApplication / resetSessionView）⇒ 重试面重置
    // issue #85：离开会话/目录切换时清空工具卡片展开记忆（toolCallExpansion）。
    clearExpandedToolCalls();
    resetDelegateSurface(); // issue #592：离开会话/换账号同样不得把上一个 run 的子 run 抽屉与面板留给下一个（会话级视图态）
    renderedIds.value = null;
    refreshInFlight = null; // issue #799：会话级在飞句柄同属复位面（口径同 olderMessagesCursor）
    lastRefreshedIds = null; // R3：权威快照 id 集同属复位面（口径同 olderMessagesCursor）
    inputValue.value = '';
    streamDefaultText();
    workbenchHooks.onClearRoute?.();
  }

  /**
   * issue #428：**换账号**时的全量复位。登出只清 `auth` store + `router.replace('/login')`（SPA
   * 不重载页面），而本 store 是 pinia 全局单例 ⇒ 上一个账号的消息流、会话/目录列表、输入草稿、
   * 队列、折叠原文缓存、乃至**那条 SSE 连接**原样活到下一个账号，于是「切了账号，首页对话窗口里
   * 还是别人的对话」。
   *
   * ⚠ 为什么不是 `resetSessionView()`：那条只清「一个会话的详情区」，目录 / 会话列表 / 草稿 / SSE
   * 都留着；而它唯一的自动触发点（WorkbenchView 的 `watch(() => route.params.id)`）**没有
   * `immediate`**——重新登录挂载时 `params.id` 恒为 `undefined` 且未发生变化 ⇒ 回调根本不跑。
   *
   * 清的是**整个用户的可见面**，一项不留：目录的 cwd 是上一个账号家目录下的路径，本身就是跨账号信息。
   */
  function resetForUserSwitch(): void {
    // ① 在途响应全部作废：撞开全部代次/序号，让迟到的 /api/dirs、/api/sessions、getSession、
    //    reconcile 响应被各自既有的守卫丢弃（不撞就会出现「B 的界面被 A 的迟到响应覆盖」）。
    ctxSeq.value++;
    projectReqSeq.value++;
    sessionReqSeq.value++;
    applicationsReqSeq.value++;
    scopeSeq.value++; // issue #431：换人的信号（createApplication 的迟到守卫只认这一个）
    runStateCheckSeq++;
    // ② SSE 与协议态（`resetStreamState` 内含 `closeEs()`：连接本身必须断，否则带着上一账号的
    //    会话继续收帧、继续往已清空的消息流里推条目）。
    es.resetStreamState();
    // ③ 消息流与详情区（含分页游标、#189 折叠原文缓存、#236/#306 幂等集）
    entries.value = [];
    renderedIds.value = null;
    olderMessagesCursor.value = null;
    olderEventsCursor.value = null;
    olderLoading.value = false;
    foldedOriginals.value = {};
    // ④ 目录与会话列表
    applications.value = [];
    // issue #1213 分页切片 3：分页/游标状态一并复位（不得把上一账号的页码与游标带给新账号）
    applicationsPage.value = 1;
    applicationsPageSize.value = APPLICATIONS_PAGE_SIZE_DEFAULT;
    applicationsTotal.value = 0;
    applicationsTotalPages.value = 0;
    applicationsLoading.value = false;
    applicationCwd.value = null;
    sessions.value = [];
    sessionsPage.value = 1;
    sessionsTotal.value = 0;
    sessionsTotalPages.value = 0;
    sessionId.value = null;
    sessionMessageCount.value = null;
    sessionModel.value = null; // #1081：换账号复位——模型名同属会话级状态，不得把上一个账号的绑定名留给新账号（复位位置与 sessionCompaction 逐处对齐）
    sessionCompaction.value = null; // #451：换账号复位——上一个账号的压缩累计不得留到新账号
    sessionFolds.value = []; // #816：折叠索引同属会话级状态——复位位置与 sessionCompaction 逐处对齐（不得串会话/串账号残留）
    sessionCoach.value = null; // coach：教练态同属会话级状态——复位位置与 sessionCompaction 逐处对齐（不得串会话/串账号残留）
    stopCoachPoll(); // coach：关会话 / 切走 / 换账号 ⇒ 60s 轮询当场停（§8「关掉会话即停」，不许泄漏）
    updateAvailability(); // 目录已清 ⇒ noApplication=true；新账号挂载后由 initWorkspace 重算
    // ⑤ 输入面：草稿是「上一个账号打了一半的话」，绝不能出现在新账号的输入框里
    //    （`drafts` 按 sessionId 键，同 id 理论上不会撞，但整个 Map 必须跟着人走）。
    drafts.clear();
    inputValue.value = '';
    // ⑥ 队列（#370）与一键重试（#261B）以及各种在途闸门
    applyQueueSnapshot({ steering: [], follow_up: [] });
    queueSubmitting.value = false;
    creatingSession.value = false;
    retryInFlight.value = false;
    lastSend.value = null;
    clearRetryFace();
    // ⑦ 旁路观测面：动量数字（#282）与工具卡片展开记忆（#85，模块级 Set，跨 store 实例都共享）
    momentum.reset();
    clearExpandedToolCalls();
    resetDelegateSurface(); // issue #592：离开会话/换账号同样不得把上一个 run 的子 run 抽屉与面板留给下一个（会话级视图态）
    // ⑧ #449：登录**第二步的待决凭证**（`pending_token` / `factor` / `sendFailed` / 冷却）属于「上一个人」。
    //    它是签发时那台服务端认可的待决令牌：留着就会被下一个人拿去撞 `/api/auth/login/email-code`
    //    （与 #428/#431 同一纪律：跨账号可见面一项不留）。唯一的持有者是 auth store ⇒ 由它自己清。
    //    这里用 `useAuthStore()`（action 内部：pinia 已在 action 入口设好 active pinia），
    //    而不是在 setup 阶段就建 auth store —— 避免本 store 一创建就把 auth 拽进来。
    useAuthStore().resetPendingLogin();
  }

  /**
   * issue #428：把工作台**认领**给当前登录者；身份与上一次不同 ⇒ 先 `resetForUserSwitch()`。
   *
   * 调用点只有 WorkbenchView：挂载时 `claimOwnership(auth.user.id)`（覆盖「会话过期后重登」「直接
   * 粘 /login 重登」这些**不经过 `logout()`** 的换账号路径），登出时 `claimOwnership(null)`
   * （当场关 SSE 并清空，不给登录页留旧内容）。
   *
   * ⚠ 复位必须在 `initWorkspace()` **之前同步执行**：放在 `watch(auth.user)` 里就要赌「回调先于
   * 子组件 onMounted」这个时序，赌输了一次 `initWorkspace` 的成果会被洗成空目录。
   *
   * @returns 本次是否发生了复位（供调用方与单测断言）
   */
  function claimOwnership(userId: string | null): boolean {
    if (ownedBy.value === userId) return false;
    ownedBy.value = userId;
    resetForUserSwitch();
    return true;
  }

  /**
   * 发送链路（唯一一条）：自动建会话、草稿守卫、ctx/session 代次守卫、失败回填都在此。
   *
   * issue #261B：`contentOverride` = 重试链路传入的「上一条内容」。传了就用它作为发送体，
   * 且**不碰输入框**（不吞用户可能存在的草稿）；缺省（undefined）仍取 inputValue，既有行为逐字不变。
   * 重试绝不另起一次 api() 调用——绕过这里就等于绕过建会话/草稿/代次守卫（工单硬要求）。
   */
  async function send(contentOverride?: string) {
    const override = typeof contentOverride === 'string';
    const content = (override ? contentOverride! : inputValue.value).trim();
    if (!content) return;
    // issue #370：运行中的 Enter 不再是 no-op（旧行为：`es.activeRunId` 非空直接 return，用户以为
    // 发出去了、其实什么都没发生），而是**转向**。守卫顺序也因此变成「先判有没有内容，再判在不在跑」。
    // `retryLast()` 走的是 override 分支且只在无活跃 run 时可见，不会被这条改到行为。
    // 带 override 的调用（唯一调用方是 retryLast）**不进队列**：那条语义是「把这句原话重发一次」，
    // 而队列的语义是「把输入框里刚打的话排起来」。让 override 落进队列会静默丢掉要重发的那句、
    // 反而把输入框里的草稿排队——两件事都不是用户点的。retryLast 本来就守 `!activeRunId`，这里是
    // 把「不许串味」写死在结构里，而不是依赖调用方永远记得守。
    if (es.activeRunId.value && !override) return sendQueued('steer');
    // issue #84 P5 真机验收修正：选了目录但未打开会话时，首条发送自动建会话（原实现 !sid 静默返回，
    // 用户「选目录→打字→发送」没有任何反馈）。目录未选中（空 projects）才保持 no-op。
    if (!sessionId.value) {
      if (!applicationCwd.value) return;
      const created = await createSession();
      if (!created) return; // 建会话失败已 alert，输入内容保留
      // createSession 只建不开（开=视图层路由职责）；发送链路里必须显式打开，
      // 否则 sid 仍为空、消息发不出（18:32 真机实证：会话建了、输入还在）。
      await openSession(created.id);
    }
    const ctx = ctxSeq.value;
    const sid = sessionId.value;
    if (!sid) return;
    // issue #55 A7：首次发送属用户手势，此时申请桌面通知权限（浏览器要求 gesture 触发）；不支持/被拒静默降级。
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
      try { Notification.requestPermission().catch(() => {}); } catch { /* 忽略 */ }
    }
    if (!override) inputValue.value = ''; // 重试（override）不碰输入框：不吞与重试无关的草稿
    try {
      const { message, run } = await api<{ message: ChatMessage; run: { id: string } }>(
        `/api/sessions/${encodeURIComponent(sid)}/messages`,
        { method: 'POST', body: JSON.stringify({ content, attachments: [] }) },
      );
      // 评审修复：API 成功返回后才删草稿，且在守卫判定之前无条件执行（原先 await 前删，失败即丢草稿）。
      drafts.delete(sid);
      // issue #261B：POST 成功即记「上一条」（失败路径不记，否则会把没发出去的内容当成可重试面）。
      // 同时作废旧的失败重试面：用户已主动发新东西，不必再保留上一条的入口。
      lastSend.value = { sessionId: sid, content };
      retryAvailable.value = false;
      if (ctx !== ctxSeq.value || sessionId.value !== sid) return;
      addMessage({ ...message, role: 'user' });
      es.activeRunId.value = run.id;
      // issue #282：POST 返回 run id = 我们知道的最早起跑时刻（用户刚发出），登记给动量状态条。
      momentum.beginRun(run.id);
      loadSessions();
    } catch (e) {
      // 评审修复：草稿按 sid 键，守卫之前写回——发送失败后即使期间切走会话，切回仍可恢复。
      drafts.set(sid, content);
      if (ctx !== ctxSeq.value || sessionId.value !== sid) return;
      if (!override) inputValue.value = content; // issue #42：发送失败回填输入，已输入内容不丢
      const err = e instanceof ApiError ? e : null;
      // coach §10.3（feat-261130-17，**通用改进不是教练专属**）：撞上「已有 run 在飞」（多半是教练
      // 刚抢了一拍建了 run）不再是「报错了事」——降级走既有的队列通路 `sendQueued('follow_up')`
      //（后端在同一事务里原子分岔，见 #370），用户的话不丢也不 dup。
      // 只认 `run_in_progress` 且**非 override**：override 是 retryLast 的「把那句原话重发一次」，
      // 把它塞进队列会静默丢掉要重发的那句（与上面「override 不进队列」同一条理由）。
      // 其余错误码的行为逐字不变（下面那个三元一个字都没动）。
      if (err?.code === 'run_in_progress' && !override) {
        await sendQueued('follow_up');
        // 只有真交出去了才说「已排进队列」：sendQueued 成交会清空输入框，失败则自己推一条
        // `errors.sendFailed` 并把话放回去 ⇒ 拿输入框判成交，不拿「没报错」判成交。
        if (inputValue.value.trim() === '') {
          entries.value.push({ kind: 'syserr', text: t('coach.queuedInstead') });
        }
        return;
      }
      entries.value.push({
        kind: 'syserr',
        // issue #41：LLM 未绑定预检 409 → 友好指引（fde 角色可能无 /admin 权限 → 措辞兜底「联系管理员」）。
        text: err?.code === 'llm_not_configured'
          ? t('errors.sendFailedLlmNotConfigured')
          // issue #261014 切片 B2：`llm_model_not_found`（绑定的模型 id 在网关里已不存在）给专用指引；
          // 槽位与模型名取自服务端 `error.details`，一律经 `toDisplayText` 收口
          // ⇒ 脏值（嵌套对象 / 非字符串）退化成 JSON 文本，绝不演成 `[object Object]`。
          // 模型名优先取调用名（`model_name`，用户认得的那个），旧服务端没带才退到 `model_id`（UUID，
          // 没得选）。
          : err?.code === 'llm_model_not_found'
            ? t('errors.sendFailedLlmModelNotFound', {
              slot: toDisplayText(err.details?.slot).trim() || '-',
              model: toDisplayText(err.details?.model_name).trim()
                || toDisplayText(err.details?.model_id).trim() || '-',
            })
            : t('errors.sendFailed', { message: err?.message ?? e })
              + (err?.code === 'run_in_progress' ? t('errors.runInProgress') : ''),
      });
    }
  }

  /**
   * issue #261B：一键重试上一条——同 content、新一次 POST，**复用同一条 send() 链路**。
   * 前置守卫（任一条不满 ⇒ no-op）：retryAvailable、不在 in-flight、有会话、无活跃 run、
   * 内容非空且归属于当前会话、输入框无草稿（与 ComposerBar 按钮的显隐条件同源，
   * 免得把用户刚打的草稿吞掉）。重试 POST 失败 ⇒ retryAvailable 保留（按钮可再点）。
   */
  async function retryLast() {
    const last = lastSend.value;
    if (!retryAvailable.value || retryInFlight.value) return;
    if (!sessionId.value || es.activeRunId.value) return;
    if (!last || last.sessionId !== sessionId.value || !last.content.trim()) return;
    if (inputValue.value.trim()) return;
    retryInFlight.value = true; // 按钮禁用（防双击双发）
    try {
      await send(last.content);
    } finally {
      retryInFlight.value = false;
    }
  }

  /**
   * #370：覆盖本地队列（唯一写 `queuedInputs` 的入口，SSE 快照 / 详情快照 / 乐观入队都走它）。
   * `blocked=null` 时也清空上一帧的暂停原因——快照是全量语义，「不再有原因」同样是变化。
   */
  function applyQueueSnapshot(snapshot: unknown, blocked: string | null = null) {
    queuedInputs.value = normalizeQueuedSnapshot(snapshot);
    queueBlocked.value = blocked;
  }

  /**
   * #370 评审修的那个 bug：队列投出去的那句话起了一个**前端从没亲手发出去**的新 run，而本站
   * 只有两条路知道活跃 run（POST 响应、会话详情）——队列投递两条都不走。不接管就会出现：
   * 旧 run 的 run_end 到了（运行态清空）⇒ 新 run 在跑但状态条显示空闲；更糟的是新 run 自己那条
   * `run_end` 因 `d.run_id !== activeRunId` 被判「不是当前 run」整条丢弃 ⇒ **终稿永不刷新**。
   * 只在本机没有活跃 run 时接管：别把用户正在看的另一个 run 抢掉（同页会话切换/竞态）。
   */
  function adoptDeliveredRun(runId: unknown) {
    if (typeof runId !== 'string' || runId === '') return;
    if (es.activeRunId.value != null) return;
    es.activeRunId.value = runId;
    // 起跑时刻未知（是服务端起的）⇒ startedAt=null，动量状态条不出「从我看到它才起算」的假时长
    // （口径与 applyServerRunState 的中途打开分支逐字一致）。
    momentum.beginRun(runId, null);
  }

  /**
   * issue #799：把队列投递帧带来的那条 user 消息当场画进气泡。帧里的 `delivered` 就是
   * `postMessage` 的 user 消息回显体（`{ id, run_id, seq, role:'user', content, ... }`）。
   * 幂等靠 `renderedIds`（与 addMessage / 历史补拉同一去重集）：先等的终态补拉若已渲染过它 ⇒ 跳过。
   */
  async function adoptDeliveredMessage(maybe: unknown) {
    // R1（评审第 1 条）：进入时先捕获会话代次——`refreshInFlight` 被置空**不会**取消已经在等它的回调，
    // 所以 await 期间用户若切了会话，只能在 await 之后靠代次比对丢弃（口径同 refreshSession 的三重守卫）。
    const sid = sessionId.value;
    const reqSeq = sessionReqSeq.value;
    const ctx = ctxSeq.value;
    // R5（评审第 5 条）形状收紧：帧是外部输入，空气泡与错误角色都不该进对话流 ⇒ 必须 role==='user' 且 content 为非空白字符串。
    if (!maybe || typeof maybe !== 'object') return;
    const m = maybe as Record<string, unknown>;
    if (typeof m.id !== 'string' || m.id === '') return;
    if (m.role !== 'user' || typeof m.content !== 'string' || m.content.trim() === '') return;
    // 帧序实测：`run_end` 先到、终态补拉异步落 ⇒ 不 await 就会把气泡排在旧 run 终稿上面（倒序）。
    if (refreshInFlight) {
      try { await refreshInFlight; } catch { /* 补拉失败不该吃掉那句话 */ }
    }
    // R1（评审第 1 条）：await 期间可能已换会话 ⇒ 代次不符就整段丢弃（气泡与计数都不动）。
    if (sessionId.value !== sid || sessionReqSeq.value !== reqSeq || ctxSeq.value !== ctx) return;
    if (renderedIds.value?.has(m.id)) return; // 已被刷新/历史回放渲染过 ⇒ 不重复、也不重复计数
    addMessage(m as unknown as ChatMessage);
    // #197 头部计数是后端权威值，手工 +1 只在「那次权威值里还没有它」时才是对的：若最近一次权威快照
    // （lastRefreshedIds）已含这条 ⇒ 计数已含它，再 +1 就多一条；null（不可得）保持 null，别把「不可得」编成 1。
    if (typeof sessionMessageCount.value === 'number' && Number.isFinite(sessionMessageCount.value)
      && !lastRefreshedIds?.has(String(m.id))) {
      sessionMessageCount.value += 1;
    }
  }

  /**
   * #370：**运行中说话**。`kind='steer'`（转向，默认，`Enter`）= 当前轮跑完就停下用这句继续；
   * `kind='follow_up'`（排队，`Alt+Enter`）= 当前任务正常结束后依次发。
   *
   * 为什么前端可以直接选 kind：**「入队还是直接发」不靠前端判**——后端在同一事务里读活跃 run
   * 原子分岔（`queued-inputs.js enqueueQueuedInput`，照 pi `agent-session.js` 的 isStreaming 分岔）。
   * 所以本函数在 run 刚好结束的那一刻按下去也安全：响应体是 `{posted}` 还是 `{queued}` 由服务端定，
   * 前端两种形状都认。⚠ 不得改成「先 `if (running)` 再决定调 `/messages` 还是本端点」——
   * 那等于把同一个竞态重新请回来（pi 源码注释称之为 *strand a message in an idle queue*）。
   */
  async function sendQueued(kind: 'steer' | 'follow_up' = 'steer') {
    const content = inputValue.value.trim();
    if (!content) return;
    // 目录守卫与 send() 逐字同口径：**只有「还没有会话」时才要求先选目录**（已有会话就带着它发）。
    // 写成 `!applicationCwd` 一律拦，会让「刷新后 applicationCwd 还没恢复但会话已知」这种正常状态下的队列按键变哑。
    if (!sessionId.value && (!applicationCwd.value || noApplication.value)) return;
    const ctx = ctxSeq.value;
    // 没有会话时先建再发（与 send() 同一条前置语义，不能只在新会话首条上支持队列）
    let targetSid = sessionId.value;
    if (!targetSid) {
      const created = await createSession();
      if (!created) return;
      await openSession(created.id);
      targetSid = sessionId.value;
      if (!targetSid) return;
    }
    queueSubmitting.value = true;
    inputValue.value = ''; // 先清输入框：入队是「已交接」，不是「待发送的草稿」
    const optimistic: QueuedInputItem = { id: `local-${Date.now()}`, content };
    const before = queuedInputs.value;
    const bucket = kind === 'steer' ? 'steering' : 'follow_up';
    queuedInputs.value = { ...before, [bucket]: [...before[bucket], optimistic] };
    try {
      const res = await api<{ posted: unknown; queued: { id: string; content: string } | null }>(
        `/api/sessions/${encodeURIComponent(targetSid)}/queued-inputs`,
        { method: 'POST', body: JSON.stringify({ content, attachments: [], kind }) },
      );
      if (ctx !== ctxSeq.value || sessionId.value !== targetSid) return; // 切走了：草稿与队列都不再是它的
      drafts.delete(targetSid);
      if (res.posted) {
        // 服务端裁决成「直接发」（点下去的那一刻没有活跃 run）：走与 send() 相同的渲染面。
        const posted = res.posted as { message?: ChatMessage; run?: { id: string } };
        if (posted.message) addMessage({ ...posted.message, role: posted.message.role ?? 'user' });
        if (posted.run?.id) { es.activeRunId.value = posted.run.id; momentum.beginRun(posted.run.id); }
        // ⚠ 必须**手动**摘掉乐观条目：这条路服务端**没有入队**，因此永远不会来一帧 `queue_update`
        // 覆盖它。漏这一行 = 消息已经变成正常 user 气泡了，队列条上还挂着同一条「待发送」。
        queuedInputs.value = {
          ...queuedInputs.value,
          [bucket]: queuedInputs.value[bucket].filter((it) => it.id !== optimistic.id),
        };
        loadSessions();
      }
      // 真入队那一路不用做任何渲染：`queue_update` 全量快照马上会覆盖本地乐观值。
    } catch (e) {
      drafts.set(targetSid, content); // 失败回填草稿（口径同 send()）
      if (ctx !== ctxSeq.value || sessionId.value !== targetSid) return;
      inputValue.value = content;     // 话没交出去 ⇒ 回到输入框
      queuedInputs.value = before;    // 撤销乐观条目
      // 错误面复用 `errors.sendFailed`（#294 设计：入队失败 = 发送失败，一个出口一种说法）。
      // `queue_full` 不另开文案：它是 4xx、服务端消息本身已说明「同时最多 5 条」，而
      // ApiError.message 是服务端 message 的**唯一出口**——另开文案只会让同一件事有两种说法
      //（#276 拆 errorMap 时立的规矩）。
      entries.value.push({ kind: 'syserr', text: t('errors.sendFailed', { message: e instanceof Error ? e.message : String(e) }) });
    } finally {
      queueSubmitting.value = false;
    }
  }

  /**
   * #370：**整队取回**（= pi `clear_queue` + agegr/pi-web 的「取回」）。只有整队，没有单条删除
   * （pi 的 `clear_queue` 注释：单条删要和引擎的 pull 竞态）。回填口径照 pi `prependText`：
   * **取回的文本在前、用户已打的草稿在后，中间空一行**。
   */
  async function recallQueue() {
    const sid = sessionId.value;
    if (!sid) return;
    // issue #431：取回是 DELETE，服务端**已经**把整队掏走了 ⇒ 迟到时不能简单丢弃（丢 = 文本两头没），
    // 也不能直接写输入框（那是下一个账号/会话的输入框）。口径照 `sendQueued` 失败分支的先例：
    // **守卫之前先按原会话存回 `drafts`**（切回那个会话还在），守卫之后才跳过界面写入。
    const ctx = ctxSeq.value;
    try {
      const res = await api<{ recalled: { steering: string[]; follow_up: string[] } }>(
        `/api/sessions/${encodeURIComponent(sid)}/queued-inputs`, { method: 'DELETE' },
      );
      const texts = [...(res.recalled?.steering ?? []), ...(res.recalled?.follow_up ?? [])]
        .filter((x) => x && x.trim());
      if (ctx !== ctxSeq.value || sessionId.value !== sid) {
        if (texts.length > 0) {
          const kept = [...texts, drafts.get(sid) ?? ''].filter((x) => x).join('\n\n');
          drafts.set(sid, kept);
        }
        return;
      }
      const current = inputValue.value.trim();
      inputValue.value = [...texts, current].filter((x) => x).join('\n\n');
      applyQueueSnapshot({ steering: [], follow_up: [] }); // 服务端已清空，本地立刻跟上（SSE 也会再来一帧）
    } catch (e) {
      alert(t('errors.sendFailed', { message: e instanceof Error ? e.message : String(e) }));
    }
  }

  /**
   * 停止。**issue #1302 D1**：加了可选的「目标会话 id」。
   *   · 不传 = 既有语义（停当前会话的活跃 run，`activeRunId` 为空直接 return）；
   *   · 传了（典型：父会话已空闲、要停还在跑的**子会话**）⇒ **不得**要求当前会话有 `activeRunId`
   *     ——那正是「父空闲」的定义；也不得往父的流水里插「已请求停止」（那条事件属于子会话的流）。
   * ⚠ 模板里 `@click="stop"` 会把 `MouseEvent` 当首参递进来 ⇒ 非字符串一律退回「当前会话」。
   * @returns 是否真的发了出去（没会话 id / 没活跃 run / 报错 ⇒ false；失败仍弹 toast，既有行为不变）
   */
  async function stop(targetSessionId?: string): Promise<boolean> {
    const target = typeof targetSessionId === 'string' && targetSessionId !== '' ? targetSessionId : sessionId.value;
    if (!target) return false;
    const isCurrent = target === sessionId.value;
    if (isCurrent && !es.activeRunId.value) return false;
    // issue #431：stop 在服务端是一定会生效的，但提示行属于**当时那条流**——在途期间换账号/换会话
    // （`resetSessionView` 与 `resetForUserSwitch` 都会把 `entries` 清空）⇒ 追不回来，也不能往新账号
    // 的消息流末尾插一条「已请求停止」（那件事与新账号无关）。
    const sid = sessionId.value;
    const ctx = ctxSeq.value;
    try {
      await api(`/api/sessions/${encodeURIComponent(target)}/stop`, { method: 'POST', body: '{}' });
      if (!isCurrent) return true; // 停的是另一个会话（子）：不动本会话的流
      if (ctx !== ctxSeq.value || sessionId.value !== sid) return true;
      entries.value.push({ kind: 'sep', text: t('workbench.stopRequested') });
      return true;
    } catch (e) {
      alert(t('errors.stopFailed', { message: e instanceof Error ? e.message : String(e) }));
      return false;
    }
  }

  /**
   * issue #1302 D1：**父会话空闲时停掉某一个子**。入口在 `DelegateActivityBar` 的每一行上。
   * 为什么不能走「停父」：`stop()` 旧语义先要求 `activeRunId`，而「父空闲、子还在跑」这个恰好要停的
   * 场景里父早已终态 ⇒ 直接 return，界面上根本没有任何一条路能停子（issue 验收的那一条）。
   * 后端已支持对子会话 id 调 `POST /api/sessions/:id/stop`（#1302 T6.3：写闸不挡控制面）。
   */
  const stoppingDelegateChild = ref<string[]>([]);
  /** 任意一发停子在途（E4：全局在途时**其它行也禁用**，不让它们静默返 false）。 */
  const delegateStopInFlight = computed(() => stoppingDelegateChild.value.length > 0);
  async function stopDelegateChild(item: DelegateActivityItem): Promise<boolean> {
    if (item.childSessionId === '') {
      // 旧子（名册里没有 `chat_sessions` 行）：没有可停的会话。按钮已经把这句话说在面上
      // （`stopUnavailable`），这里的 toast 只是旁路调用（测试/其它入口）的兵底。
      alert(t('delegate.activity.stopNoSession'));
      return false;
    }
    if (stoppingDelegateChild.value.includes(item.childRunId)) return false; // 同一个子不重发
    stoppingDelegateChild.value = [...stoppingDelegateChild.value, item.childRunId];
    try {
      const ok = await stop(item.childSessionId);
      // 名册本来就在轮询，但用户刚按了按钮 ⇒ 立刻补一发，别等下一个 2s 周期才看到变化。
      // （父空闲时这一发用 `retainedRunId` 拉，E1 之后依旧可用。）
      if (ok) delegateActivity.refresh();
      return ok;
    } finally {
      stoppingDelegateChild.value = stoppingDelegateChild.value.filter((id) => id !== item.childRunId);
    }
  }

  async function refreshSession(runId?: string) {
    const reqSeq = sessionReqSeq.value;
    const ctx = ctxSeq.value;
    const sid = sessionId.value;
    try {
      const data = await api<SessionDetail>(`/api/sessions/${encodeURIComponent(sid!)}`);
      if (reqSeq !== sessionReqSeq.value || ctx !== ctxSeq.value || sessionId.value !== sid) return;
      // #197：刷新是重取详情——同步刷新头部消息数的权威源（run 终态后总数会变）。
      sessionMessageCount.value = typeof data.session?.message_count === 'number'
        && Number.isFinite(data.session.message_count)
        ? data.session.message_count
        : null;
      // #1081：run 终态补拉顺带重取模型名——这也是界面刷新本值的唯一时机（改绑定后最多
      // 一个心跳（默认 15s）+ 下一次详情拉取才会变，长 run 进行中不会自己变）。
      sessionModel.value = typeof data.session?.model === 'string' && data.session.model !== ''
        ? data.session.model
        : null;
      // R3（评审第 3 条）：记下这次权威快照含哪些消息 id，供 adoptDeliveredMessage 判断那条是否已被算过。
      lastRefreshedIds = new Set((data.messages ?? []).map((m) => String(m.id)));
      // #451：run 终态后重取详情——压缩累计同样刷新（本 run 新折的轮数要立刻可见）。
      sessionCompaction.value = normalizeSessionCompaction(data.session?.compaction);
      // #816：折叠索引与压缩累计**同处**取（首屏与 run 终态补拉都是这两个端点字段；旧后端无 folds 键 ⇒ normalize 退化成 [] ⇒ 常驻条一个字节都不出）。
      sessionFolds.value = normalizeSessionFolds(data.session?.folds);
      // coach（§8/§9）：`run_end` 之后的这次补拉「顺路」拿到 coach——这正是不加 SSE 事件类型的依据。
      // 自动关那一族（done/blocked/escalated/user_stop/degraded）不产生新 run ⇒ 不会走到这里，
      // 由 pill 的 60s 轮询兜住（§8 两档轮询，缺一 chip 就会说谎）。
      sessionCoach.value = data.session?.coach === undefined ? null : normalizeCoach(data.session.coach);
      syncCoachPoll();
      const msgs = data.messages.filter((m) => m.run_id === runId && m.role === 'assistant' && !m.synthetic);
      for (const m of msgs) addMessage(m);
      await loadSessions();
    } catch { /* 尽力 */ }
  }

  // issue #55 A7：run_end 且页面在后台且已授权 → 桌面通知（标题含会话标题，点击聚焦标签页）；不支持的浏览器静默降级。
  function notifyRunEnd(d: RunEndPayload) {
    try {
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
      if (!document.hidden) return;
      const sess = sessions.value.find((s) => String(s.id) === String(sessionId.value));
      const title = sess?.title || t('common.unnamedSession');
      const reason = d.termination?.reason ?? '';
      const failed = RUN_FAIL_REASONS.has(reason) || !!d.error;
      // issue #802：与流里的红面共用 `runErrorText`——两条面必须说同一句话（此前通知只透传引擎
      // 原话，于是界面是人话、桌面通知是 `404 page not found`，两条面各说各话）。
      const errText = d.error ? runErrorText(d.error) : null;
      const body = d.error
        ? t('workbench.notifyFailed', { code: d.error.code, message: errText!.labelKey === null ? errText!.raw : t(errText!.labelKey) })
        : failed ? t('workbench.notifyEnded', { reason }) : t('workbench.notifyDone');
      const n = new Notification(`FDE Station · ${title}`, { body });
      n.onclick = () => { window.focus(); n.close(); };
    } catch { /* 构造通知可能抛错（非安全上下文等）：静默忽略 */ }
  }

  // issue #867：实时流断线面（`StreamStatusBanner` 的唯一读口）。组件不直接摸 `es`：
  // 它需要的是「界面该不该说话」，不是「那条 EventSource 在哪」。
  const streamStatus = computed<StreamStatus>(() => es.streamStatus.value);

  /** 手动重连（界面上那颗「重连」）：重开一条 SSE，带本地水位让服务端补发；正文不动。 */
  function reconnectStream() {
    es.reconnectStream();
  }

  return {
    // state
    applications, applicationCwd, applicationId, sessions, sessionId, noApplication,
    // issue #1213 分页切片 3：目录分页 + 事件 #1240：侧栏会话页码式分页状态
    applicationsPage, applicationsPageSize, applicationsTotal, applicationsTotalPages, applicationsLoading,
    sessionsPage, sessionsTotal, sessionsTotalPages, SESSIONS_PAGE_SIZE,
    setSessionsPage,
    // issue #428：`sessionMessageCount` 原本只内部用（#197 消息数口径），导出只为给换账号复位钉用例
    sessionMessageCount,
    entries, renderedIds, inputValue, creatingSession,
    olderMessagesCursor, olderEventsCursor, olderLoading, olderPrependSeq,
    drafts, es,
    // issue #428：换账号复位的两个入口（`ownedBy` 不外露：它是实现细节，不是界面状态）
    claimOwnership, resetForUserSwitch,
    // computed
    currentApplication, running, sendDisabled, inputPlaceholder, newSessDisabled,
    // issue #370：输入队列（状态 + 计数 + 暂停原因）
    queuedInputs, queuedCount, queueBlocked, queueSubmitting,
    // helpers
    sessMeta,
    // actions
    initWorkspace, updateAvailability, loadApplications, refreshApplications, loadSessions, selectApplication, openSession,
    createSession, createApplication, resolveRouteSession, resetSessionView, renameSession, aiRenameSession,
    // issue #488：隐藏会话（DELETE /api/sessions/:id ⇒ 归档；成功原地摘项，当前会话则复位详情区）
    hideSession,
    saveDraft, addMessage, addPartialOutput, addRunTermination, send, stop, stopDelegateChild, stoppingDelegateChild, delegateStopInFlight, refreshSession,
    // issue #370：运行中说话（steer / follow_up 入队）与整队取回
    sendQueued, recallQueue, applyQueueSnapshot, adoptDeliveredRun, adoptDeliveredMessage,
    loadOlderMessages,
    pushStreamError,
    // issue #306：导出让单测能直接驱动「终态后补拉 history」的窄条件（不靠拼 SSE 帧也能钉零重拉）。
    // issue #236：同一个入口现在也喂终态分隔条（`run_termination`），故改名 `repullHistorySynthItems`。
    repullHistorySynthItems,
    // issue #261B：一键「重试上一条」（lastSend/retryAvailable 仅内存；retryInFlight 驱动按钮禁用）
    lastSend, retryAvailable, retryInFlight, retryLast,
    // issue #189：折叠段原文懒加载 + 会话头部状态行计数
    foldedOriginals, getFoldedOriginal, loadFoldedOriginal, sessionStats,
    // #451：压缩累计（sessionStats.compaction 是渲染入口；这个 ref 导出只为给换会话/换账号复位钉用例）
    sessionCompaction,
    // #1081：会话模型名（顶标唯一读口；派生自 FDE 绑定，语义 = 下一个 run 用的模型）
    sessionModel,
    // #816：折叠索引（常驻条 / 展开面板 / 竖串三件都读这一份）+ 两个派生量（WorkbenchView 不自己 .at(-1)）
    sessionFolds, latestFold, foldedThroughRound,
    // coach（feat-261130-17）：本会话的教练态（pill / 面板的唯一读口）+ 面板写回入口。
    // 轮询不导出：它是实现细节，导出只会诱使组件再开一份（两份实例 = 两份轮询）。
    sessionCoach, setSessionCoach,
    // issue #282：动量状态机（RunStatusBar / StreamPanel 的 1s 时钟各自 useRunMomentum 读它）
    momentum,
    // issue #592：子 run 活动面（徽标 + 面板）与**共享的**子 run 抽屉状态。
    // 数据只有一份（两份实例 = 两份轮询）；抽屉的挂载点仍在 StreamPanel，这里导出的是「谁能写它」：
    // 工具卡的按钮 + 面板行的「查看」。
    delegateRows, delegateLiveCount, delegateStaleCount, delegateRosterParentRunId, delegateHasLive, delegateRowsUnavailable, delegateDegraded, delegateElapsedMs,
    delegatePagination, delegateSetPage, delegateSetPageSize, delegateLoading,
    delegateViewer, delegatePanelOpen,
    openDelegateViewer, closeDelegateViewer, toggleDelegatePanel, collapseDelegatePanel, resetDelegateSurface,
    // issue #867：SSE 连接态与手动重连（中性状态条的读/写入口）
    streamStatus, reconnectStream,
  };
});
