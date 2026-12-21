// SSE 链路 composable：portal/static/index.html 内联 JS 的 connectEvents / handleEvent /
// resyncEvents **逐行平移**（issue #61 P2，协议语义不许变；§5.1 合法空洞 / §5.2 补发 / §5.3 向后兼容）。
//
// 平移要点（与旧版逐条对应）：
//   * 原生 EventSource + 具名事件分发（全集见 EVENT_TYPES，含 round_end/usage/reasoning_delta
//     等「接收但不展示」的类型——它们注册监听以推进水位线）；
//   * `?last_event_id=<seq>` 续传；lastSeq 只对合法数字推进（Math.max），不做跳号启发式——
//     messages 与 run_events 共用 chat_sessions.last_seq 分配器，事件流单独看存在合法空洞
//     （user 消息/assistant 回写各占一个 seq），跳号判定会无限重连（实测复现，§5.1）；
//   * resync 控制帧 → 主动断开 + 带 lastSeq 重连（服务端补发 seq > last_event_id 收敛，§5.2）；
//   * 陈旧连接事件忽略（es !== S.es 守卫）：重连后旧连接可能还有在途帧，防重复渲染/重复推进水位；
//   * 畸形 JSON 忽略（§5.3）；run_end 仅当 d.run_id === activeRunId 才参与运行态状态机
//     （历史重放的旧 run_end 不得误关当前 run 的停止按钮/误拉刷新）。
//
// 展示层的 sep/syserr/终稿回写通过 hooks 交给宿主（workbench store）：本 composable 只拥有
// 协议状态（es/lastSeq/esSessionId/activeRunId/deltaText/toolCards）与事件语义。
import { reactive, ref } from 'vue';
import { i18n } from '../i18n';
import { PERSISTENCE_TERMINATION_REASON, RUN_END_LABEL_REASONS, RUN_ERROR_CODE_LABELS, RUN_FAIL_REASONS, RUN_TERMINATION_SYSERR_REASONS, runErrorText } from '../lib/terminationReasons';
import { getToolResultSummary, formatDuration, isSpecialExecutionStatus } from '../lib/toolSummary';
import { eventRoundToken, runSegment, toolCardKey, UNKNOWN_ROUND_TOKEN } from '../lib/toolCardKey';
import { ownValue } from '../lib/ownValue';

// 用户可见状态行/错误行文案（issue #101 P2）：非组件上下文（composable 无 setup 实例）→ i18n.global.t。
// 取词即快照：状态行在事件到达时生成，切语言后旧行不回溯翻译（可接受）。
// 注：纯英文/emoji 片段（`round 3`、` · tokens 1+2`、'tool'、'resync' 标识符）不属中文文案，保持原样。
const t = i18n.global.t;

// 具名事件全集（旧 connectEvents 的数组原样，顺序不变）。
// ⚠ 本数组是 EventSource 逐类型 `addEventListener` 的**唯一来源**，三处集合（本数组 /
// HISTORY_REPLAY_TYPES / 后端 `http.js` 的 HISTORY_EVENT_TYPES）各自独立存亡（#288）。
// 引擎承诺面（`LoopEvent` 联合类型）与本数组的对账**不再靠手抄清单**：`portal/test/event-surface-contract.test.js`
// 从**已安装引擎源码**里解析那个联合类型（28 类，0.32.0），逐类要求「订得到」，并要求「进回放 / 显式豁免（写理由）」二选一。
export const EVENT_TYPES = [
  'round_start', 'round_end', 'attempt', 'attempt_killed', 'recovering', 'recovered', 'usage',
  'tool_use', 'tool_result', 'assistant_delta', 'reasoning_delta',
  // issue #288（缺陷 C）：崩溃恢复时挂起工具**没被重放**（引擎 additive LoopEvent，仅
  // `replayPolicy: 'per-tool-declaration'` 下会发）。**实时具名监听**这一半：本数组是
  // EventSource 逐类型 `addEventListener` 的唯一来源（见下方 for 循环），漏加就是**实时一条都收不到**
  // （不报错、不警告，只是界面上始织不会提“没重放”）；与下面的 HISTORY_REPLAY_TYPES 是**两个坑**。
  'tool_replay_decision_required',
  'tool_call_delta', 'judge', 'compaction', 'final_guard', 'forced_final',
  // issue #502 D-6：`partial_output` **必须进本数组**，否则 EventSource 根本不订它 ⇒ D-5 那条
  // 快照通路（断线重连补发的那段未完稿正文）实时永远收不到（本数组是 `addEventListener` 的唯一来源，
  // #288/#371-A/#421 同一颗坑，已经踩过四次）。
  // 它与 `run_end`/`session_updated` 不同类：它是**展示类**且**只覆盖正文气泡**，不驱动运行态状态机。
  // 它**不进** `HISTORY_REPLAY_TYPES`：那一行由 `GET /events/history` 走 `addPartialOutput` 出
  // 中性气泡（#300 既有通路），再进回放就是「刷新后两条正文」。
  'partial_output',
  'run_end', 'session_updated', 'ping', 'resync', // issue #88：session_updated = 自动标题刷新（live-only，不落 run_events）
  // issue #371-A：引擎落盘失败告警（erix-agent#461 起带 `fatal`）。本数组是 EventSource 逐类型
  // `addEventListener` 的唯一来源，漏加就是**实时一条都收不到**（不报错不警告）；与下面
  // HISTORY_REPLAY_TYPES 与 `http.js` 的 HISTORY_EVENT_TYPES 是三处独立存亡的集合（#288）。
  'persistence_error',
  // issue #421：引擎对宿主承诺的 16 类事件（`erix-agent` `src/loop/orchestrator.js:297` 的 `LoopEvent`
  // 结合类型）里，下面 5 类本站**以前一类都订不到**——写入侧不过白名单 ⇒ 它们每轮都在往
  // `run_events` 里写，而读侧三个集合里没它们 ⇒ 实时没有、刷新后也没有（#371-A 同形状）。
  // 本数组是 EventSource 逐类型 `addEventListener` 的唯一来源，漏加就是实时一条都收不到。
  // 哪一类进回放、哪一类显式豁免，判据在 `engineEventSurface.spec.ts`（它把 16 类清单钉在测里）。
  // ⚠ 工单 261204-05 / S5（erix-agent 0.35.0）：这一族原本的 `compaction_strategy_fallback` 已从本数组
  // **摘掉**：0.35 全 `src/` 扫描**零发射点**（`strategy` 名字形态整条退役），本站订阅它是永不触发的
  // 死支。注意它**仍在** `LoopEvent` 联合类型里在册 ⇒「在册」不等于「真发」，S5 已按这条事实改写。
  'model_metadata_missing', 'persistence_capability_degraded',
  'resume_journal_skipped', 'run_outcome',
  // issue #438 切片 B（erix-agent 0.29.0）：`LoopEvent` 联合类型从 16 类长到 **19 类**，多出来的
  // 三类在这里逐类决定（对账口径见 `portal/test/event-surface-contract.test.js`，那份清单是从
  // 已安装引擎源码解析出来的，不再手抄）：
  //   · `compaction_deferred` —— 进时间线（中性分隔行）：引擎因「请求尾部是没结清的 tool_use」
  //     推迟本轮折叠。这是**每轮可能发生一次**的展示类事实，且用户看得懂（「这轮没折」）；
  //   · `budget_below_working_set` —— 进时间线（中性分隔行）：连续几次折叠后工作集本身仍超预算
  //     ⇒ 引擎判定「预算装不下模型手上的东西」并**提前终局**。它是终局原因的解释，必须留痕；
  //   · `config_override_conflict` —— **豁免**（只订不刷行）：启动期一次性的配置冲突（`config.*`
  //     与同名扁平键同时给且值不同）。本站只写 `config.<组>.<叶>`，结构上不可能出现；真响了就是
  //     宿主代码 bug，账在 runner 的 warn LOG 里（`runner/lib/engine-notices.js`），时间线上没有
  //     任何用户可行动信息 ⇒ 不进回放、不刷行（理由同 `run_outcome` 的豁免表）。
  'compaction_deferred', 'budget_below_working_set', 'config_override_conflict',
  // ⚠ 工单 261204-05 / S6（erix-agent 0.35.0）：这里原本订着 `continuity_injection_skipped`
  //（0.29 时代它是「经 `onEvent` 真发但不在联合类型里」，0.30 被上游补进联合类型，当时本站裁定
  // 「订得到、不刷行、不回放」）。但 0.35.0 起引擎**三条 `continuity_*` 全不再发**：既不在 `LoopEvent`
  // 联合类型的 32 类里，全 `src/` 扫描也**零发射点** ⇒ 本站不再订阅（留着就是一条永不触发的死支，
  // S5/S6 正是为这个红的）。记账写在 `portal/test/event-surface-contract.test.js` 豁免表旁；
  // `ENGINE_UNPROMISED_EVENTS` 仍是**空集**（不需要逃生口）。
  // issue #442（erix-agent 0.29.0 → 0.30.0）：`LoopEvent` 联合类型从 **19 类涨到 27 类**（+8，无一移除）。
  // 下面 6 类本站以前一类都订不到（写入侧不过白名单 ⇒ `run_events` 里有行，读侧三个集合里没它）。
  // 逐类决定见 `portal/test/event-surface-contract.test.js` 的三张表（它从**已安装引擎源码**现算 27 类）：
  //   · `user_turn_guard_unrecoverable` —— **进时间线**（中性分隔行）：请求视图违反「必须有 user 轮」
  //     且所有回补都失败 ⇒ 请求**原样发出**，上游多半 400。它是那次 400 的唯一归因信号，必须留痕。
  //   · `tool_output_aggregate` / `final_guard_extend` / `context_unknown_option` —— **豁免**
  //     （订得到、不刷行、不回放），理由逐条写在豁免表里（stub 正文已在工具卡片可见 /
  //     本站不传 finalGuard / 本站从不走装配口）。账在 runner 的 LOG（`runner/lib/engine-notices.js`）。
  // ⚠ 工单 261204-05 / S6：上面那一条原本还列着 `continuity_written` / `continuity_write_failed`，
  // 0.35.0 起引擎不再发这三条 `continuity_*` ⇒ 已从本数组摘掉（记账在 `portal/test/event-surface-contract.test.js`）。
  'tool_output_aggregate',
  'final_guard_extend', 'context_unknown_option', 'user_turn_guard_unrecoverable',
  // issue #499（erix-agent 0.31.0 → 0.32.0）：`LoopEvent` 联合类型从 **27 类涨到 28 类**（+1，无一移除）。
  // `host_steer_injected`（载荷 `round` / `chars`，发射点 0.32.0 `orchestrator.js:3300`）是运行中「转向」
  // 注入了一条 user 轮的事实。**本站决定：订得到、不刷行、不回放**——引擎只在
  // `capabilities.hooks.nextUserTurn` 是个函数时才发它（`orchestrator.js:3253` 早退），而本站不传那个钩子
  // （`grep -rn "hooks\s*:" portal runner | grep -v node_modules` = 0 命中）⇒ 结构上不产生该事件。
  // 用户看得见的转向反馈已在 `queue_update`（§4.3a）与注入后的正文里 ⇒ 不进回放、不进历史下发，
  // 同 `run_outcome` / `continuity_injection_skipped` 先例（决定与理由钉在
  // `portal/test/event-surface-contract.test.js` 的豁免表；只加本数组不写决定会被 S2 判红）。
  'host_steer_injected',
  // issue #370：输入队列快照（steer / follow_up 待发送）。**live-only、不落 run_events**
  // ⇒ 只进本数组，**绝不进** HISTORY_REPLAY_TYPES（它没有 seq、也没有历史行可回放；刷新后由
  // `GET /api/sessions/:id` 的 `session.queued_messages` 快照补齐）。漏加本数组 = 实时永远收不到。
  'queue_update',
  // issue #243：`textualized_tool_call`（**本站自造**，portal 在终态事务里合成）——「终局正文是一段
  // 被文本化的工具调用，交付报告可能没生成」。本数组是 EventSource 逐类型 `addEventListener` 的
  // **唯一来源**，漏加就是实时一条都收不到（#288/#371-A/#421 同一颗坑，已经踩过四次）。
  // ⚠ 本次只加**订阅与回放两处集合**，渲染（中性分隔行 + 中英双语文案）在下一步落 —— 在那之前
  // 这一类是「订得到、暂时不刷行」，与 `run_outcome` 今天的形态同类。
  'textualized_tool_call',
  // issue #895（erix-agent 0.33.0 → 0.34.0，上游 #862 §2.1/§2.2）：`LoopEvent` 联合类型新增两类——
  // `final_text_textualized_tool_call`（发射点 0.34.0 `src/loop/termination.js`，引擎把终稿判成
  // 文本化工具调用时发，每 run 至多一条）与 `deliverable_blind`（§2.2：这种文本不再算交付物的判定信号）。
  // **本站决定：订得到、不刷行、不回放（豁免）**——前者与本站在同一终态事务里合成的 `textualized_tool_call`
  //（#243/#895）是同一事实的两种载体，时间线再加一行 = 同一件事说两遍；后者是引擎内部交付分类，无独立用户
  // 动作，用户面已由 `textualized_tool_call` 承担。⇒ 只进本数组（订得到），**绝不进** `HISTORY_REPLAY_TYPES`
  // / `http.js` 的 `HISTORY_EVENT_TYPES`；决定与理由钉在 `portal/test/event-surface-contract.test.js` 的豁免表。
  'final_text_textualized_tool_call',
  'deliverable_blind',
  // 工单 261204-05 / S1（erix-agent 0.35.0）：`LoopEvent` 联合类型今天解析到 **32 类**（本站从已安装
  // 引擎源码现算，不手抄）。与 0.34 相比**多这 5 类**（另有 3 条 `continuity_*` 已被上游整条删掉，
  // 处置见下面 S6 那段与 `portal/test/event-surface-contract.test.js` 里的记账注释）。
  // 这 5 类本站以前一类都订不到 ⇒ 写入侧照旧往 `run_events` 里写、读侧三个集合里没它们 = #421 那颗坑。
  // 逐类决定（理由同时钉在同一张测的豁免表里，S2 要求「写了才算决定」）：
  //   · `resume_input_dropped` —— **进时间线**（发射点 0.35.0 `orchestrator.js:2840`，载荷 `fields: string[]`）：
  //     续跑把调用方这次递进来的输入丢了。本站 `resume` 会传 task ⇒ 这是用户看得见的损失，刷新后也必须在
  //     ⇒ 同时进下面的 `HISTORY_REPLAY_TYPES` 与 `http.js` 的 `HISTORY_EVENT_TYPES`（三处只加一边就是
  //     「实时收不到」或「刷新后消失」，#288 老坑）。
  //   · 其余 4 类（`round_usage` / `board_rejected` / `store_folds_channel_absent` / `history_block_budget`）
  //     —— **豁免**（订得到、不刷行、不回放）：`round_usage` 是 `round_end` 已带的那本账的逐轮重复、
  //     `board_rejected` 是引擎内部白板闸（`detail` 只有两个枚举值、用户没有可操作对象）、
  //     `store_folds_channel_absent` 在本站**结构上每跑必发**（本站 store 不实现 `appendFold`）、
  //     `history_block_budget` 是四个数值组成的诊断账。逐条理由写在豁免表里（S3 还钉着「不许偷进回放」）。
  //     runner 侧也**不**为它们建 notice（`runner/lib/engine-notices.js` 保持 11 类）：前三类分别是每轮 /
  //     每跑事件，建成 notice 就是 LOG 刷屏 —— 这是一条**决定**，不是漏做。
  // 渲染已在工单 **261204-06** 落齐：双语文案 `stream.event.resumeInputDropped` + `dispatch` 里的中性分隔行。
  // 上一单交付时它只是「订得到 + 回放得到、暂时不刷行」（locale 文件不在当时那单的白名单里），形态与上面
  // #243 写的 `textualized_tool_call` 首次进集合那一次同类——现在不再是那个形态了。
  'round_usage', 'board_rejected', 'store_folds_channel_absent',
  'resume_input_dropped', 'history_block_budget',
  // 工单 261221-01 / issue #1202（erix-agent 0.39.0，上游 #1192）：`LoopEvent` 联合类型 32 → 33 类，
  // 新增的就是这一条事实档事件（发射点 0.39.0 `orchestrator.js:6113`，`src/loop/event-tiers.js:118`
  // 归 `EVENT_TIER_FACT` ⇒ 落 `run_events`）。本站 **订得到 + 豁免**（不刷行、不进回放、不下发）：
  // 一轮输出撞 `max_tokens` 且带 `tool_use` ⇒ 引擎整轮作废并 nudge 重发（run 继续，下一轮
  // `round_start` 清掉实时正文），连续 3 次才以既有 `continuation_exhausted` 终局；用户面没有独立动作。
  'max_tokens_tool_use_dropped',
] as const;

// issue #42：run_end 分级文案的异常终止集合（end_turn 之外的正常/未知原因保持灰色中性）。
// issue #212：集合本体（含补入的 persistence_failed / final_guard_unverified）收敛到
// `lib/terminationReasons.ts` 单一常量（文档防漂移测试的锚点）；此处 re-export 保留既有引用面
// —— stores/workbench.ts 的 notifyRunEnd 与本文件用的是**同一个 Set 实例**，不存在第二份枚举。
export { RUN_FAIL_REASONS };

// issue #89：历史回放（刷新后重建展示层，对齐 pi-web「转录即真相」）可回放的展示类事件白名单——
// 与后端 GET /api/sessions/:id/events/history 的下发白名单一致。运行态语义事件（run_end/usage/
// 增量流等）不在其列：历史回放绝不驱动运行态状态机（停止按钮/run 状态/终态刷新）。
const HISTORY_REPLAY_TYPES = new Set([
  // issue #502 D-6：`tool_call_delta` 从**回放集合**摘掉（三个碎片类型的处理逐个写在这里）：
  //   ① `tool_call_delta`：本来在册，现摘。后端 `http.js` 的 `HISTORY_EVENT_TYPES` 同步摘掉它
  //     （S4 要求两个集合逐项相等，只摘一边就红），而它也不再落库 ⇒ 留着是一个永不命中的分支。
  //     **不丢信息**：工具入参的成型副本在 `tool_use.input`，卡片入参本来就取自那里
  //     （#279：实时增量与后来的 `tool_use` 归并成同一张卡，摘掉回放不会少一张卡、也不会少入参）。
  //   ② `assistant_delta`：**本来就不在册**（#300 起就不下发，避免与正文锚点重复），本单无需改动；
  //     它的碎片现在也不落库了。
  //   ③ `reasoning_delta`：同样**本来就不在册**；推理正文的成型副本在 `messages` 的 `reasoning`
  //     投影字段（#188 的加载/刷新路径），不靠碎片回放。
  // 三条的共同点：碎片是「成型副本的逐字前缀」，成型副本各有 durable 落点（`tool_use` /
  // `round_end` / `messages` 锚点）⇒ 刷新后重建界面不欠它一条（这正是引擎把它判成 `stream` 档的意思）。
  'tool_use', 'tool_result', 'judge',
  'round', 'round_start', 'round_end', 'attempt', 'recovering', 'recovered',
  'compaction', 'final_guard', 'forced_final',
  // issue #288（缺陷 B）：宿主在 release-requeue 分支合成的「attempt 被杀并重排」事件；
  // 与后端 `http.js` 的 HISTORY_EVENT_TYPES 同步加，否则「实时有、刷新后没」。
  'attempt_killed',
  // issue #288（缺陷 C）：「挂起工具未重放」的**回放**这一半。与 `http.js` 的 HISTORY_EVENT_TYPES
  // 与上方 EVENT_TYPES 是**三处独立存亡的集合**（只加一边分别会「实时收不到」或「刷新后消失」，
  // 本分支已用变异逐条证明过），口径见 docs/api/portal.md §5.3 第 15 行与 。
  'tool_replay_decision_required',
  // issue #371-A：与上面 `EVENT_TYPES` 与 `http.js` 的 `HISTORY_EVENT_TYPES` **同步**加（三处只加
  // 一边就分别得到「实时收不到」或「刷新后消失」）。它是展示类、不驱动运行态状态机：
  // 致命失败的红面仍然只由 `run_end`（`persistence_failed`）负责。
  'persistence_error',
  // issue #421：与上面 `EVENT_TYPES` 与下面 `http.js` 的 `HISTORY_EVENT_TYPES` **同步**加（三处只加
  // 一边就分别得到「实时收不到」或「刷新后消失」）。四个都是**中性分隔行**（展示类），不驱动运行态
  // 状态机：红色的面仍只由 `run_end` 负责。
  // `run_outcome` **故意不在这里**：它与 `run_end` 语义重叠（rounds / 终局），今天没有读者，
  // 把它放进回放只会让刷新时多送一堆没人看的行（豁免理由在 `portal/test/event-surface-contract.test.js`）。
  // ⚠ 工单 261204-05 / S5（erix-agent 0.35.0）：`compaction_strategy_fallback` 已从本集合摘掉
  //（0.35 零发射点 ⇒ 回放侧也是一个永不命中的分支；`http.js` 的 `HISTORY_EVENT_TYPES` 同步摘，
  // S4 要求两个集合逐项相等）。
  'model_metadata_missing', 'persistence_capability_degraded',
  'resume_journal_skipped',
  // issue #438 切片 B（erix-agent 0.29.0）：这两类**进回放**（与 `http.js` 的 HISTORY_EVENT_TYPES 同步）。
  // 只加一边 = 「实时收不到」或「刷新后消失」（#288 的老坑）。两者都是展示类，不驱动运行态状态机。
  // `config_override_conflict` 与 `continuity_injection_skipped` **故意不在这里**：前者是启动期配置 bug
  // （账在 LOG），后者本站结构上不可能出现（不传 continuity）——两条豁免理由都写在上面 EVENT_TYPES 段。
  'compaction_deferred', 'budget_below_working_set',
  // issue #442（erix-agent 0.30.0）：27 类里本站裁定「进时间线」的那一类（其余 5 个新增全部豁免，
  // 理由在 `portal/test/event-surface-contract.test.js` 的豁免表）。与 `http.js` 的
  // HISTORY_EVENT_TYPES 同步加——只加一边就是「实时收不到」或「刷新后消失」（#288 老坑）。
  // 它是展示类、不驱动运行态状态机：红色面仍只由 `run_end` 负责（这条事件本身说的是「请求已原样发出」，
  // 不是「本轮失败」）。
  'user_turn_guard_unrecoverable',
  // 工单 261204-05 / S1（erix-agent 0.35.0）：续跑丢掉调用方这次递进来的输入（载荷 `fields`）——
  // 本站 `resume` 会传 task，所以这是用户看得见的事实，**刷新后也必须看得到**。
  // 与上面 `EVENT_TYPES`、下面 `http.js` 的 `HISTORY_EVENT_TYPES` **同步**加（三处只加一边就分别得到
  // 「实时收不到」或「刷新后消失」；S4 要求两个集合逐项相等）。它是展示类、不驱动运行态状态机：
  // 红色面仍只由 `run_end` 负责。渲染文案（双语）已落 `stream.event.resumeInputDropped`（工单 261204-06）。
  'resume_input_dropped',
  // issue #243：与 `http.js` 的 `HISTORY_EVENT_TYPES`、上面 `EVENT_TYPES` **同步**加（三处只加一边
  // 就分别得到「实时收不到」或「刷新后消失」；对账判据 `portal/test/event-surface-contract.test.js`
  // 的 S4 要求两个集合逐项相等）。上游 erix-agent #182 的教训正是「实时看得见、刷新后消失」。
  'textualized_tool_call',
]);

/** issue #89：run_events 历史端点的事件项（REST 形状，与 SSE data 展开后同构）。 */
export interface RunHistoryEvent {
  seq: number;
  run_id: string | null;
  type: string;
  payload: Record<string, unknown>;
}

/**
 * 审计第 4 条（261114-05）：**历史回放的两种口径必须显式区分**（`replayEvent` 的参数）。
 *
 * · `'initial'`（缺省）= `openSession` 的**首屏历史重建**：`entries` 刚从空里建起来，没有「实时
 *   气泡」要护 ⇒ 保持 #502 形态 M 的原口径（`round_start` 清气泡、轮水位照写）。
 * · `'older-page'` = 用户往上滚拉的**更早一页**（`loadOlderMessages`）：同一会话里可能有 run
 *   正在流 ⇒ 旧页**不得清实时气泡、不得回退轮水位**。
 *
 * 为什么是个显式模式而不是「自己猜」：两条路跑的是**同一条**回放链路（这是 #10 定的口径），
 * 而「能不能动当前轮」这件事只有调用方知道（它手里有游标）；靠 `seq` 大小猜就得拿
 * 「旧页的 seq 一定小于当前」这个未写的假设当判据。
 */
export type ReplayMode = 'initial' | 'older-page';

export interface ToolCardState {
  name: string;
  dig: string;
  args: string;
  ok: boolean | null; // null = 尚无结果；true/false = tool_result 回填
  out: string;
  // issue #85：tool_result 的 duration_ms 原值（可选，tool_result 回填），卡片头部耗时显示用；
  // out 文案的拼接语义不变。
  // issue #283：**undefined = 没有时长**（引擎没给 / 旧数据 NULL），卡片只出 ✓/✗——绝不拿 0 冒充。
  // 两个**路径**、一个**来源**：实时/历史 `tool_result` 事件，或投影路径 DTO 的 `durationMs`
  //（#303 起该字段就是引擎投影带的值，宿主 join 已退役）。`projectToolCard` 只在现有 `dur` 为空时
  // 填（实时值优先）。单位换算在 `lib/toolSummary.formatDurationMs`，这里不做格式化。
  dur?: number;
  // issue #188：DTO 投影来源的卡片字段（加载/刷新路径）——直接透传上游 `toolCalls[]` 同名键，
  // 事件流路径不填。argsSummary = 上游 120 字参数摘要；resultPreview = 上游 400 字结果预览；
  // executionStatus = 上游执行状态串。全文在 DTO `blocks` 里（不在卡片展开区重建）。
  // issue #299（guide-0.20.0 §7）：这个字段**只在两种特殊状态下存在**（`intercepted`/`interrupted`），
  // 普通成功/失败的块上是**缺席**（不是空串、不是 `ok`）⇒ 不得拿「字段在不在」当「这块值得关注」的
  // 判据；下面需要「值得关注」的地方一律走 `isSpecialExecutionStatus(值)`（lib/toolSummary.ts）。
  // issue #228：存进来的一律是 `getToolResultSummary` 归一后的**字符串**（上游三套返回形态在
  // 入口就收敛掉，number 0 也不会被 `!!part` 判空吞掉）。
  argsSummary?: string;
  resultPreview?: string;
  executionStatus?: string;
  // issue #delegate（工单 §2.0）：这张卡属于哪个 run —— delegate 抽屉的 `parentRunId`（端点必填）。
  // **两条建卡路径都填**（实时 `toolCard()` 与刷新/加载的 `projectToolCard()`）：只填实时那条，
  // 刷新后历史 delegate 卡片就全都点不开抽屉，而刷新是用户最常做的动作。
  // 缺失（脏值/旧数据）⇒ **不写这个键**（与 `dur`/`executionStatus` 的「不拿 undefined 占位」同口径）。
  runId?: string;
}

/**
 * issue #212：引擎 termination 形状。worker 现按原样透传引擎挂在错误上的对象，
 * 故除 `reason`/`detail` 外，`persistence_failed` 还会带 `operation`/`phase`/`sideEffect`
 * （erix-agent orchestrator.js:758-771）；未知/额外键按 §5.3 向后兼容原则忽略。
 */
export interface RunTermination {
  reason?: string;
  detail?: string;
  operation?: string;
  phase?: string;
  sideEffect?: string;
  // issue #261（erix-agent 0.18.0 additive 字段，上游 #176）：**仅** `reason === "failed"` 的终局
  // 额外带该键 —— 引擎把错误上已有的分类码（timeout / rate_limited / auth / server /
  // checkpoint_failed / …）原样透出，无分类码时引擎回落 `unknown`（docs/api/portal.md §4.1/§5.3、
  // docs/data/model.md §1.7）。**值域由引擎定义**：前端不解释语义、不维护第二份枚举、不参与
  // RUN_FAIL_REASONS 判定，只做失败横幅的原样透出（failReasonText）。
  errorCode?: string;
  // issue #442（erix-agent 0.30.0 / 上游 #476）：`true` ⇒ 终稿正文是**引擎兜底文案**（不是模型输出）。
  // 引擎在 `result` 上给这个键；宿主把它落进 `runs.termination`（`finalTextFallback: true`）后，
  // 实时 `run_end` 与历史 `run_termination` 两路都读得到。**缺席 = 不是兜底**（引擎从不写 false）。
  finalTextFallback?: boolean;
}

export interface RunEndPayload {
  run_id?: string;
  termination?: RunTermination | null;
  usage?: { input_tokens?: number; output_tokens?: number } | null;
  error?: { code?: string; message?: string; retryable?: boolean } | null;
}

/**
 * issue #212：失败原因的**用户可读补充**（拼进 `stream.event.runEnd` 的 `{reason}` 槽）。
 *   ① 标签来源：`RUN_END_LABEL_REASONS`（除 `end_turn` 外的每个引擎 reason 一个 i18n 键，双语成对）。
 *      **issue #236 推翻了 #212 的「既有 failed / aborted / max_rounds_cap 逐字保持原样」**：那条口径的
 *      理由只是「不改既有中文基线与既有断言面」，而 #236 的验收面明确要求「用户按停止后看到的是母语
 *      文案，不是裸 `aborted`」；且本单把终态分隔条投影进历史后，任何 reason 都会在重开会话时上屏。
 *      未知 / 引擎新增的 reason **不在表里** ⇒ 仍逐字打印原文（§5.3 向后兼容，不编造翻译）。
 *   ② `persistence_failed` 额外带引擎透传的落盘细节（operation/phase/sideEffect），
 *      让工作台能看见「哪一步没落盘、副作用是否可能已发生」——这是该 reason 语义最重的部分；
 *   ③ issue #261：`termination.errorCode`（0.18.0 additive，值域由引擎定义）以
 *      `（code=<errorCode>）` 追加在文案**末尾**，让 R-2 那类「provider 超时杀 run」在横幅上直接
 *      看见 `code=timeout` 而不用去翻日志/问后端。**仅当它是非空字符串时**才追加，无 errorCode 时
 *      文案与既有断言面逐字不变；该片段是技术细节，**不进 i18n**（中英界面同形）。
 */
const RUN_END_REASON_LABEL_KEYS: Record<string, string> = Object.fromEntries(
  RUN_END_LABEL_REASONS.map((reason) => [reason, `stream.event.runEndReason.${reason}`]),
);

function runEndReasonText(reason: string, termination?: RunTermination | null): string {
  // `end_turn` 走既有的「正常完成」文案（不在标签表里，避免两条文案漂移）；
  // 其余有标签用标签，形状与 #212 一致：`<reason> — <标签>`（reason 原文保留作技术前缀，
  // 与 `errorCode` 同一种「技术细节留在行上」的口径；未知 reason 就只有 reason 本身）。
  let text = reason === 'end_turn' ? t('stream.event.runEndNormal') : reason;
  // issue #1031：`reason` 是引擎透传的**外部字符串** ⇒ 查表只认自有属性（见 `lib/ownValue.ts#ownValue`）。
  // 旧写法 `RUN_END_REASON_LABEL_KEYS[reason]` 在 `reason === 'constructor'` 时命中 `Object.prototype`
  // 上继承来的**函数**（真值）⇒ 下面 `if (labelKey)` 永真，并把一个函数当 i18n 键塞给 `t()`。
  // 语义不变：未知名 ⇒ 空串 ⇒ 仍走「只有 reason 原文、不追加标签」这条既有兜底分支（§5.3 向后兼容）。
  const labelKey = ownValue(RUN_END_REASON_LABEL_KEYS, reason, '');
  if (labelKey) text += t('stream.event.dash', { value: t(labelKey) });
  if (reason === PERSISTENCE_TERMINATION_REASON && termination?.phase) {
    text += ` · ${t('stream.event.runEndPersistence', {
      operation: termination.operation ?? '?',
      phase: termination.phase,
      sideEffect: termination.sideEffect ?? '?',
    })}`;
  }
  // issue #261：typeof + 非空双重判定——后端 additive 字段，旧 run / 旧引擎 / 显式 null 都要
  // 落回「文案零变化」，不能让 `（code=undefined）` 这种字样渗进用户可见文案。
  // issue #451 真机演练补的缺口：人话表（`RUN_ERROR_CODE_LABELS`）原先**只在实时 `run_end` 的
  // `d.error` 信封**那一支被查（见本文件 `run_end` 分支），而**历史合成项 `run_termination` 只有
  // `termination`、没有 `error` 信封** ⇒ 同一个 `summarizer_failed`，实时有人话、**刷新后只剩
  // `code=summarizer_failed`**。这违反 §8.47 立的口径「实时 `run_end` 与历史合成项共用 `runEndLine`
  // （同文案同分级，否则刷新一次颜色就变）」。
  // ⇒ 查表挪到这一格（两条路的唯一汇合点）：命中的码带人话，未命中的码逐字保持 `（code=xxx）`。
  const code = termination?.errorCode;
  if (typeof code === 'string' && code !== '') {
    const labelSuffix = Object.hasOwn(RUN_ERROR_CODE_LABELS, code) ? RUN_ERROR_CODE_LABELS[code] : '';
    text += labelSuffix === ''
      ? `（code=${code}）`
      : `（${t(`stream.event.runErrorCode.${labelSuffix}`)} · code=${code}）`;
  }
  return text;
}

/**
 * issue #236：一条 run 终态 → 展示行文案 + 分级（实时 `run_end` 与历史合成项 `run_termination`
 * **共用**这一个函数：两路同文案、同分级，不然刷新一次颜色就变）。
 * `usage` 是实时帧才有的片段（历史投影不带用量：刷新后的运行态数字不重建，见 #282 的边界）。
 */
function runEndLine(reason: string, termination?: RunTermination | null, usage = ''): {
  text: string;
  sysErr: boolean;
} {
  return {
    text: t('stream.event.runEnd', { reason: runEndReasonText(reason, termination), usage }),
    sysErr: RUN_TERMINATION_SYSERR_REASONS.has(reason),
  };
}

/**
 * issue #442（erix-agent 0.30.0 / 上游 #476）：**引擎兜底文案**的中性标记。
 *
 * 什么时候有：`termination.finalTextFallback === true`（引擎 `makeResult` 在
 * `forcedFinal === true` **且**终稿正文为空时置的）。含义：这次 run 的终稿正文**不是模型写的**，
 * 是引擎落的那句固定文案（`FORCED_FINAL_FALLBACK_TEXT`）——它如实交代「本次收尾未产出正文」。
 *
 * 三条口径（工单 §M4.2）：
 *   ① **中性、不进 `.syserr`**：它不是故障，是引擎在如实交代。所以它是**独立一行** `sep`，
 *      而不是往终态行上贴后缀（终态行在 `reason=failed` 时是红的，混在一起就变成「兜底=报错」）。
 *   ② **只在 `=== true` 时出现**：缺席 = 不是兜底 ⇒ 一个字节都不多（判据钉了这条）。
 *   ③ 数据来源：`termination`（实时 `run_end` 载荷 / 历史 `run_termination` 合成项的
 *      `payload.termination`）——两条路同一个键，宿主不用分叉。
 */
function finalTextFallbackMarker(termination?: RunTermination | null): string {
  return termination?.finalTextFallback === true ? t('stream.event.finalTextFallback') : '';
}

/**
 * issue #236：历史合成项 `run_termination`（`GET /events/history` 的响应期投影，不落库、不进 SSE）
 * → 展示条目。取词/分级与实时 `run_end` **共用 `runEndLine`**（两路同文案同分级）。
 *
 * 红线：它**不是** `run_end` 事件——`run_end` 仍不进 `HISTORY_EVENT_TYPES` / `HISTORY_REPLAY_TYPES`
 * （#217 / #236 的红线），本函数只吃**响应期合成项**，宿主在调 `replayEvent` **之前**分流
 * （与 #300 的 `partial_output` 同一种接法）。
 * 脏载荷（`termination` 缺键 / `reason` 非字符串 / 空串）⇒ `null`：不渲染空行，也不拿 `status` 编一个。
 */
function historyRunEndEntry(ev: RunHistoryEvent):
  | { kind: 'sep'; text: string }
  | { kind: 'syserr'; text: string }
  | null {
  const payload = (ev.payload !== null && typeof ev.payload === 'object') ? ev.payload : {};
  const raw = payload.termination;
  const termination = (raw !== null && typeof raw === 'object') ? raw as RunTermination : null;
  const reason = typeof termination?.reason === 'string' ? termination.reason : '';
  if (reason === '') return null;
  const line = runEndLine(reason, termination);
  return line.sysErr ? { kind: 'syserr', text: line.text } : { kind: 'sep', text: line.text };
}

/**
 * issue #288（缺陷 B）：`attempt_killed` 的「原因」文本——payload 是**宿主自己合成的**（不是引擎透传），
 * 口径见 docs/api/portal.md §5.3 第 14 行：`killed_by` 只有 `watchdog` / `crash` 两个合法值，
 * 但它是 additive 字段 ⇒ 未知值/缺失/对象都得退化（照 #261 的 `errorCode` 口径：typeof 守卫，
 * 绝不 `String(对象)` 把 `[object Object]` 渗进用户可见文案）。未知时退到 release 的 `reason` 原文
 * （运维排查就靠它），两者都没 ⇒ 走「未知原因」文案。
 */
const ATTEMPT_KILLED_CAUSE_KEYS: Record<string, string> = {
  watchdog: 'stream.event.attemptKilledCause.watchdog',
  crash: 'stream.event.attemptKilledCause.crash',
};

function attemptKilledCauseText(killedBy: unknown, reason: unknown): string {
  // issue #1031：`killed_by` 是宿主合成但**仍会进网**的外部字符串 ⇒ 只认自有属性
  // （见 `lib/ownValue.ts#ownValue`）：旧写法在 `killedBy === 'constructor'` 时拿到继承来的函数（真值）
  // ⇒ `if (key) return t(key)` 把函数当键用。未知名 ⇒ 空串 ⇒ 仍走「退到 release `reason` 原文」这条兜底。
  const key = typeof killedBy === 'string' ? ownValue(ATTEMPT_KILLED_CAUSE_KEYS, killedBy, '') : '';
  if (key) return t(key);
  return typeof reason === 'string' && reason !== '' ? reason : t('stream.event.attemptKilledUnknown');
}

/** issue #421：诊断行的数字片段——没给就 `?`，绝不拿 0 冒充（#283 口径）。 */
function noticeNum(v: unknown): string {
  return typeof v === 'number' && Number.isFinite(v) ? String(v) : '?';
}

// issue #421：引擎侧标识符（`saveRunSnapshot` / `crash_round_assistant_not_in_ledger`）的形状闸。
// 外来字符串不合格就退 `?`，绝不 `String(对象)` 把 `[object Object]` 渗进用户可见文案（#261 口径）。
const NOTICE_TOKEN_RE = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/;
function noticeToken(v: unknown): string {
  return typeof v === 'string' && NOTICE_TOKEN_RE.test(v) ? v : '?';
}

// 工单 261204-06：`resume_input_dropped` 的 `fields: string[]`（0.35.0 `orchestrator.js:2840` 发的是
// 字段名数组）。数组面同样只有 `noticeToken` 这一条路：逐个过形状闸（#261），脏元素（对象 /
// 带空格的整句话 / 超长串）不渗进用户可见文案；**整份缺失**（不是数组 / 空数组 / 全是脏元素）退 `?`，
// 绝不写 `0` 冒充「一个字段都没丢」，也不拿空串冒充「没有字段」（#283 口径）。
// 分隔符用 ` / ` 而不是 `、`：本行在中英两种语言下都要刷，CJK 标点会把 en 文案染上中文（判据在
// `engineEventSurface.spec.ts` 的双语格）。
function noticeFieldList(v: unknown): string {
  const kept = Array.isArray(v) ? v.map(noticeToken).filter((token) => token !== '?') : [];
  return kept.length > 0 ? kept.join(' / ') : '?';
}

function judgeOptionalDash(value: unknown, max: number): string {
  return typeof value === 'string' && value !== ''
    ? t('stream.event.dash', { value: value.slice(0, max) })
    : '';
}

// erix-agent #469 宿主侧后续（A2）：折叠摘要「产出了但是次品」的界面出口。
//
// 为什么非宿主不可：上游裁定一是「降级**不新增事件类型**，只记进 `CompactionStat.foldSummary`」，
// 而且这些字段**只有 `fold-llm` 会写**（`fold-statistical` 下这些键全缺席，这是契约不是 bug）——
// 所以不拼这一段，「折了 46 轮」与「折了 46 轮、但摘要输入被裁过」在横幅上逐字一样。
//
// ⚠⚠ issue #442（erix-agent **0.30.0** / 上游 #661）：「降级为统计摘要」这条路径**已被删除**
// ⇒ `foldSummary.degradeKind` / `degradeReason` / `degraded` 再也不会出现，读它们的那一支是**死分支**，
// 已删。**已退役的键不许复活**（判据 `engineEventSurface.spec.ts` 的「degraded 后缀」一格与
// `runner/test/compact-knobs.test.js` 的 K9 各盯一半）。摘要器失败现在走**终态红面**
//（`run_end` 的 `reason=failed` + `errorCode=summarizer_failed`，人话在
// `RUN_ERROR_CODE_LABELS`），不再是横幅上的一句后缀。
// 仍然生产、必须留着的是下面这几个键（与 `runner/worker.js#foldDegradeNotice` 逐字同口径）。
export function compactionDegradeText(stat: unknown): string {
  if (!stat || typeof stat !== 'object') return '';
  const s = stat as Record<string, unknown>;
  const parts: string[] = [];
  // 下面两个键名同样必须在上游契约的 `foldSummary` 字段面里存在（`runner/test/compact-knobs.test.js`
  // 的 K12 对账）。这里不写引擎不发的键：前例是 `unshrinkable`，一个本站凭记忆造的字段。
  if (s.budgetExhausted === true) parts.push(t('stream.event.compactionBudgetExhausted'));
  const droppedRounds = typeof s.droppedRounds === 'number' && Number.isSafeInteger(s.droppedRounds) ? s.droppedRounds : 0;
  const droppedMessages = typeof s.droppedMessages === 'number' && Number.isSafeInteger(s.droppedMessages) ? s.droppedMessages : 0;
  if (s.inputTruncated === true || droppedRounds > 0 || droppedMessages > 0) {
    parts.push(t('stream.event.compactionInputClipped', { rounds: droppedRounds, messages: droppedMessages }));
  }
  if (s.finishReason === 'max_tokens') parts.push(t('stream.event.compactionTruncated'));
  return parts.length === 0 ? '' : t('stream.event.compactionDegradeNote', { body: parts.join('，') });
}

// 引擎已知 action 全集（orchestrator 轮末 judge + run-snapshot-executor 中途审计，已对 0.20.0 源码核实）；
// 集合外的新增值（引擎演进 additive）一律中性透传，不反推任何语义。
const JUDGE_KNOWN_ACTIONS = new Set([
  'executed', 'blocked', 'degraded', 'judge_done', 'nudge', 'continue',
  'extend', 'extend+redirect', 'decline_extend',
]);

/**
 * issue #321（erix-station）：judge 事件的展示文本——judge 永远只是**意见**，不是验收；
 * 「已完成」的唯一来源是 run 终态（run_end 分隔行），本函数绝不驱动运行态状态机。
 * 分轴拼装（四个维度非互斥，可同时非空）：
 *   ① 工具审计：只有 `executed`（放行，**非任务完成**）/ `blocked`（拦截）/ `passThrough`（放行+模式）
 *     是审计结论；`extend` / `extend+redirect` / `decline_extend` 是扩轮处置而非审计结论——实测存在
 *     kind=intercept 而 action=extend+redirect、真实审计为拦截的情形，从这类 action 反推「工具已执行」
 *     会被骗，故带工具对象的事件一律走中性「结果未知，执行与否以工具卡片为准」；
 *   ② 目标判断：done=true 固定文案「评审认为目标已达成（未独立核验；是否收尾由模型自行判定）」——
 *     本站 runner 不传 finalGuard ⇒ verification 恒 skipped，文案不得写成已完成/已核验；confidence
 *     仅有限数才原样透出（不虚构 tier、不做成本估算，那些属 #282）；
 *   ③ 方向：只展示 off_track / uncertain（on_track 是常态不刷屏）；
 *   ④ 扩轮：取自 decision.extend，与 ②③ 共存，不再提前 return 遮掉其它轴。
 * degraded（评审调用失败，decision=null）与引擎新增的未知 action 走中性降级：灰色 judge 面板行，
 * 不刷红、不解读、不承诺。实时流与历史回放（replayEvent→dispatch）共用本函数，红线：两路同文案。
 */
function judgeAxesText(d: Record<string, any>): string {
  const dec = (d.decision !== null && typeof d.decision === 'object') ? d.decision : {};
  const action = typeof d.action === 'string' ? d.action : '';
  const passThrough = typeof d.passThrough === 'string' && d.passThrough !== '' ? d.passThrough : '';
  // 审计面的证据只有 kind=intercept 或 tool 对象：引擎的 extensionDecision 会把事件标成 kind=round
  // 但仍带 tool（run-snapshot-executor），所以两个判据都要看。
  const hasToolAudit = d.kind === 'intercept' || (d.tool !== null && typeof d.tool === 'object');

  // 中性降级：评审没给出意见（parse/timeout/error），也不代办工具是否执行了的结论。
  if (action === 'degraded') {
    const why = typeof d.error === 'string' && d.error !== '' ? d.error : 'unknown';
    return t('stream.event.judgeAxes', { axes: t('stream.event.judgeDegraded', { error: why }) });
  }

  const axes: string[] = [];
  // ① 工具审计轴（extend 族/轮次处置不落入本轴，带工具时走中性「以工具卡片为准」）。
  if (passThrough !== '') axes.push(t('stream.event.judgeAuditPassThrough', { mode: passThrough }));
  else if (action === 'executed') axes.push(t('stream.event.judgeAuditExecuted'));
  else if (action === 'blocked') axes.push(t('stream.event.judgeAuditBlocked'));
  else if (hasToolAudit && action !== '') axes.push(t('stream.event.judgeAuditUndecided', { action }));
  // ② 目标判断轴（纯意见；置信度是带括号的可选后缀片段，直接贴在目标轴尾，同 dash/paren 口径；
  // reason 作为独立片段，无 done 也不丢信息）。
  if (dec.done === true || dec.done === false) {
    let goal = dec.done
      ? t('stream.event.judgeGoalDoneTrue')
      : t('stream.event.judgeGoalDoneFalse');
    if (Number.isFinite(dec.confidence)) {
      goal += t('stream.event.judgeConfidence', { confidence: dec.confidence });
    }
    axes.push(goal);
  }
  if (typeof dec.reason === 'string' && dec.reason !== '') {
    axes.push(t('stream.event.judgeReason', { value: dec.reason.slice(0, 120) }));
  }
  // ③ 方向轴。
  if (dec.direction === 'off_track') {
    axes.push(t('stream.event.judgeDirectionOffTrack') + judgeOptionalDash(dec.directionReason, 60));
  } else if (dec.direction === 'uncertain') {
    axes.push(t('stream.event.judgeDirectionUncertain') + judgeOptionalDash(dec.directionReason, 60));
  }
  // ④ 扩轮轴（取自 decision.extend；不反推审计结论）。
  if (dec.extend === true) {
    const plan = typeof dec.plan === 'string' && dec.plan !== ''
      ? t('stream.event.dash', { value: String(dec.plan).slice(0, 80) }) : '';
    const why = typeof dec.extendReason === 'string' && dec.extendReason !== ''
      ? t('stream.event.paren', { value: String(dec.extendReason).slice(0, 60) }) : '';
    axes.push(t('stream.event.judgeExtendSuggest') + plan + why);
  } else if (dec.extend === false) {
    axes.push(t('stream.event.judgeExtendDecline') + judgeOptionalDash(dec.extendReason, 80));
  }
  // 未知 action（引擎 additive 新值）：中性原样透传，不解读（已有审计/处置轴能说明的不重复追加）。
  if (action !== '' && !JUDGE_KNOWN_ACTIONS.has(action)) {
    axes.push(t('stream.event.judgeUnknownAction', { action }));
  }
  return t('stream.event.judgeAxes', {
    axes: axes.length > 0 ? axes.join(' · ') : t('stream.event.judgeNoDetail'),
  });
}

/**
 * issue #279 关联索引的一条记录：provider `callId` 当前指向哪张卡、那张卡属于哪个 run、
 * 以及**已知的最细轮号**（`UNKNOWN_ROUND_TOKEN` = 这条路当时拿不到轮号）。
 * 它只服务两件事：迟到结果找到卡片、投影找不到精确键时归并回既有那张——**都不造身份**。
 */
export interface CardAlias {
  key: string;
  runId: string | null;
  roundToken: string;
  /** provider `tool_call_id`（投影路径把它当 `callId` 传进来）。 */
  callId?: string;
}

export interface EventStreamHooks {
  /** roundsep / 系统分隔行（judge/compaction/run_end 灰色文案等；judge 事件带 variant='judge'，由面板样式高亮）。 */
  onSep: (text: string, variant?: 'judge') => void;
  /** .syserr 红色错误行（RUN_FAIL_REASONS / run 失败信封）。 */
  onSysErr: (text: string) => void;
  /**
   * 工具卡片**首次创建**时通知宿主（宿主负责在消息流中占位，保持插入顺序）。
   * issue #279：入参从「裸 provider `tool_call_id`」改成**卡片身份键** `<run>:<轮号>:<callId>`
   * （见 `lib/toolCardKey.ts`）——宿主拿它当 `toolCards` 的查找键与展开记忆键，语义不变，只是键变了。
   */
  onToolCardCreated: (cardKey: string) => void;
  /** 当前 run 的 run_end（通知 + 终稿回写在宿主侧做：notifyRunEnd / refreshSession）。 */
  onCurrentRunEnd: (d: RunEndPayload & Record<string, unknown>) => void;
  /** EventSource 首次连通或自动重连恢复时，供宿主与服务端会话运行态对账。 */
  onConnected?: (sessionId: string) => void;
  /** issue #88：自动标题刷新（portal run 终态后异步评估、经 session SSE 推送）——宿主原地更新列表项。 */
  onSessionUpdated?: (d: { session_id?: string; title?: string } & Record<string, unknown>) => void;
  /**
   * issue #370：输入队列快照（`queue_update`，全量非增量）。宿主直接整体覆盖本地队列——
   * 服务端是唯一真相，前端只做乐观显示，所以「覆盖」而不是「合并」，天然消双发。
   */
  onQueueUpdate?: (d: {
    steering?: Array<{ id: string; content: string }> | string[];
    follow_up?: Array<{ id: string; content: string }> | string[];
    blocked?: string | null;
    /** 本帧存在的原因是一条队列输入被投出去了 ⇒ 这个 run 刚被建起来。 */
    delivered_run_id?: string | null;
    /** issue #799：本帧存在的原因是「一条队列输入刚被投出去」⇒ 这是它变成的那条 user 消息（非投递帧为 null）。 */
    delivered?: Record<string, unknown> | null;
  } & Record<string, unknown>) => void;
  /**
   * issue #282：**每一帧**事件的旁路通知（不改变任何既有分发语义，纯观察面）。
   * 用途单一：会话页动量状态条（`composables/useRunMomentum.ts`）需要 `round_start` / `round_end` /
   * `usage` / `tool_use` / `tool_result` / `assistant_delta` / `run_end` 这些**已经到达前端**的帧。
   * `history=true` 表示这是历史回放帧（`replayEvent`）：状态机自己短路（run_end/usage 不在历史
   * 白名单，刷新后运行态数字本就拿不回来，不许拿历史帧假装「现在在跑」）。
   */
  onEvent?: (type: string, payload: Record<string, any>, history: boolean) => void;
}

/**
 * 轮号段 → 可比较的数字（copilot 验收 #513 D 条：旧页「只进不退」要比大小，而水位存的是**串**）。
 * `UNKNOWN_ROUND_TOKEN`（`?`）与非数字串 ⇒ null（= 不可比较）。**0 是合法轮号**，所以用
 * `Number.isFinite` 分类而不是拿 truthy 当判据（与 `lib/toolCardKey.ts` 的 `roundNumberToken` 同口径）。
 */
function roundTokenNumber(token: string): number | null {
  if (token === UNKNOWN_ROUND_TOKEN || token === '') return null;
  return Number.isFinite(Number(token)) ? Number(token) : null;
}

// dig 摘要：对象 → JSON 截 120 字；其余 → String 截 120（旧 toolCard 原样）。
function digText(input: unknown): string {
  return (typeof input === 'object' ? JSON.stringify(input ?? {}) : String(input ?? '')).slice(0, 120);
}

/**
 * issue #867：实时流（SSE）连接态——**三态都是可判读的界面事实**，不是内部实现细节：
 *   · `connected`　　—— 这条连接正在送帧（收到过任何一帧即算）；
 *   · `reconnecting` —— 端点已拨出、还没送过帧，或浏览器正在自己重试（服务端 `retry:` 间隔）；
 *   · `disconnected` —— 没有活连接：开流被判定不再重试（端点回非 2xx）或已主动关掉。
 * 措辞约束（工单判据 4）：界面文案只用状态词，不许出现「错误 / 失败 / 崩溃」——
 * 历史正文仍在屏上，这里说的只是「实时更新断了」。
 */
export type StreamStatus = 'connected' | 'reconnecting' | 'disconnected';

export function useEventStream(hooks: EventStreamHooks) {
  // ---- 协议状态（旧 S 的 SSE 相关字段；es 非响应式，等价旧 S.es 引用比较）----
  const lastSeq = ref(0);
  const esSessionId = ref<string | null>(null);
  // issue #867：实时流连接态。历史正文已经渲染在屏上，开流失败时**界面看着一切正常**却再也收不到
  // 新消息 ⇒ 必须有一个可判读的态给界面（`components/StreamStatusBanner.vue`）。
  const streamStatus = ref<StreamStatus>('disconnected');
  const activeRunId = ref<string | null>(null);
  // 流式增量气泡文本（旧 S.deltaBuf 指向的 DOM 的 textContent；null = 无活动气泡）。
  // round_start 只置 null（旧版不 remove 元素——半截增量留在流里）；当前 run_end 才移除。
  const deltaText = ref<string | null>(null);
  /**
   * **这一段流式正文属于哪个 run**（copilot 独立验收 #513 的 E 条，261115-01）。
   *
   * 存在的理由：`workbench#addPartialOutput` 原来在「中性气泡的文本 == 流式气泡的文本」时**只比文本
   * 不比 run** 就撤掉那份实时气泡 ⇒ 旧 run 的历史 partial 与当前活跃 run 正在流的正文**恰好同文本**
   * 时，当前 run 的气泡被删（同一段话由两个 run 各说一遍是常态：重试、或两句短答复撞车）。
   * 文本不足以当身份 ⇒ 需要一个与 `deltaText` 同生共死的 run 身份。口径：
   *   · 值 = **这段气泡起点那一帧**的 `run_id`（`assistant_delta` / `partial_output` 两个真实写点）；
   *     脏值/缺位 ⇒ `null` = 身份未知（旧后端帧不带 `run_id`）——宿主侧对「未知」按旧口径处理，
   *     不拿未知去否定已知（否则旧后端就再也撤不掉重复气泡，同一段正文在界面上两遍）；
   *   · 气泡已存在时**不改写**它：这段正文的归属由「谁起这段」决定，中途换 run 的帧不偷身份；
   *   · `deltaText` 被置 null 的每一处（`round_start` 非旧页 / 空快照 / 当前 run 的 `run_end` /
   *     `resetStreamState`）**同步**置 null —— 留着旧值就是给下一段气泡挂上上一段的主。
   */
  const deltaRunId = ref<string | null>(null);
  // 工具卡片状态（旧 S.toolCards）。issue #279：**键不再是裸 provider `tool_call_id`**，而是含轮号的
  // 组合键（`<run>:<轮号>:<callId>`，缺位的段不拼；尺规在 `lib/toolCardKey.ts`，三条路径共用）。
  // 会话级 Map、只在 resetStreamState 清空 ⇒ 把 run 写进键顺带修掉「同会话两个 run 共用 `c1` 串台」。
  const toolCards = reactive(new Map<string, ToolCardState>());
  // issue #279 轮号观测面（**实时与历史回放共用**：两条路都走 dispatch，而 round_start 既在
  // EVENT_TYPES 也在历史下发白名单）。写点只有 round_start/attempt/recovering/recovered
  // （载荷带轮号且发生在轮内；round_end/usage 不记，因为工具调用总在它们之前）。
  const roundTokenByRun = new Map<string, string>();
  /**
   * issue #502 形态 M：**本连接观测到的「该 run 当前轮的 `round_start` 自己的 seq」**（实时与历史回放都走这里）。
   *
   * 为什么需要第二份轮面信息（`roundTokenByRun` 存的是轮号，不是 seq）：补发的快照帧**不落库 ⇒
   * 它自己没有 seq**，而 #502 之前用来判「客户端是不是已经看过这段」的 `uptoSeq` 已整条删除
   * （碎片不落库就没有 seq 坐标系，拿「已落库事件的最大 seq」与 `Last-Event-ID` 比 = 两套坐标硬比，
   * 比赢漏发、比输重发）。现在服务端只带 `roundSeq`（= 它那一轮 `round_start` 的 seq），
   * 能不能覆盖本地气泡由**两端对同一个事实**决定：`round_start` 是事实档、自带 seq，两边看到的是同一个数。
   * 值只可能是有限整数或 `null`（事件没带可用 seq ⇒ 记 null，后续帧一律不覆盖，宁少盖不错盖）。
   */
  const roundSeqByRun = new Map<string, number | null>();
  /**
   * copilot 复审 261115-01 的 **②**：本连接**已接受的**「该 run 的正文段代际号」（= 服务端
   * `run-partial-buffer.js` 的 `textSegment`，只在 `round_start` / `closeRound` 两处 +1）。
   *
   * 为什么需要它（旧的 E2 前缀守卫缺的就是这个信号）：同轮内正文**合法地**重新变短是可能的
   *（`round_end` 之后下一段开写，而 `round_start` 木有到 / 新段恰好是旧段的前缀），前缀规则
   * 分不出「同一段被 textCap 截过的那一份」（该忽略）与「新一段恰好更短」（该接受），
   * 于是过期正文被**永久**保留（不是刷新即回那种）。
   * 为什么不能拿 `chunks` 当代际信号：它在 `round_start` 与 `closeRound` 都会**归零**，新段也从 0 起。
   * 生命周期：与 `roundSeqByRun` 同（只在 `resetStreamState` 清）；条目数 = 本会话观测到的 run 数。
   * 读法三档与 `observeRoundSeq` 同一口径：`undefined` = 从未观测，有限数 = 已知水位。
   */
  const deltaSegmentByRun = new Map<string, number>();
  // issue #279 关联索引：provider `callId` → **最新一张**卡片的身份键 + 它的 run + 它已知的最细轮号。
  // 只用于「结果/投影找到已有那张卡」，**不得当身份**（同一个 id 跨轮时身份是两张卡、索引只指向
  // 最新那张——具名用例钉住）。存结构体而不是只存 key：归并时要能判「跨 run 不许归并」「两侧轮号都
  // 已知且不同 ⇒ 那是两次调用，也不许归并」，而不靠拆字符串。
  const cardByCallId = new Map<string, CardAlias>();
  let es: EventSource | null = null;

  function closeEs() {
    if (es) { es.close(); es = null; }
    // 手里没有活连接 ⇒ 「没有实时流」是唯一诚实的态（换会话/登出/重连前的空档都落在这里）。
    streamStatus.value = 'disconnected';
  }

  // §5.2：带 ?last_event_id=<seq> 重连 → 服务端补发 seq > last_event_id 的事件；
  // 无参 = 首连不补发历史。
  function connect(id: string, lastEventId: number | null = null) {
    const q = lastEventId != null ? `?last_event_id=${encodeURIComponent(lastEventId)}` : '';
    const conn = new EventSource(`/api/sessions/${encodeURIComponent(id)}/events${q}`);
    es = conn;
    esSessionId.value = id;
    conn.onmessage = () => {}; // 具名事件分发
    for (const type of EVENT_TYPES) {
      // 陈旧连接的事件一律忽略（重连后旧连接可能还有在途帧，防重复渲染/重复推进水位线）。
      // 收到任何一帧 = 这条连接确实在送数据（比 `onopen` 更强的证据）⇒ 三态里的 `connected`。
      conn.addEventListener(type, (e) => {
        if (es !== conn) return;
        streamStatus.value = 'connected';
        handleEvent(type, e);
      });
    }
    // 开流即「重连中」：这条连接还没证明自己能送帧（`onopen` 只证明响应头到了）。
    streamStatus.value = 'reconnecting';
    conn.onopen = () => {
      if (es !== conn) return;
      streamStatus.value = 'connected';
      hooks.onConnected?.(id);
    };
    // issue #867：这里原来是一句空注释（「EventSource 自动重连」）——浏览器的自动重连**只覆盖**
    // 「临时网络故障」那一类；端点回了非 2xx（portal 重启、代理拦截、`last_event_id` 越界 404）
    // 时它按规范**判死不再重试**（`readyState` 变 `CLOSED`），而界面一句话都不说。
    // 现在两个分支都有态：还活着在试 ⇒ `reconnecting`；被判定不再重试 ⇒ `disconnected`（手动重连的入口）。
    conn.onerror = () => {
      if (es !== conn) return; // 陈旧连接的错误不改当前态
      // `2` = `EventSource.CLOSED`。写数字而不写 `EventSource.CLOSED`：单测里的 EventSource 桩没有那个
      // 静态常量，拿它比会退化成 `undefined === undefined` ⇒ 任何 error 都被判成「已判死」，用例假绿。
      streamStatus.value = conn.readyState === 2 ? 'disconnected' : 'reconnecting';
    };
  }

  /**
   * issue #867：手动重连（界面上「点此重连」那一颗）。带着本地水位重开一条连接，
   * 由服务端补发 `seq > lastSeq` 的事件（§5.2）——**不碰已渲染的正文**，缺的那段由补发接上。
   */
  function reconnectStream() {
    const id = esSessionId.value;
    if (!id) return;
    closeEs();
    connect(id, lastSeq.value > 0 ? lastSeq.value : null);
  }

  // 需重同步（仅由服务端 `resync` 控制帧触发，如补发前缓冲溢出）：主动断开 +
  // 带 ?last_event_id=<本地已知最大 seq> 重连，由服务端补发收敛（§5.2）。
  // 注：**不**做客户端「seq 跳号 → 重连」启发式（§5.1 合法空洞，见文件头注记）。
  function resyncEvents(why: string) {
    const id = esSessionId.value ?? undefined;
    if (!id) return;
    hooks.onSep(t('stream.event.resync', { why }));
    closeEs();
    connect(id, lastSeq.value);
  }

  /**
   * 轮号观测（仅由带轮号的事件写入；载荷脏 ⇒ 记为未知，不拿旧轮号冒充）。
   *
   * copilot 独立验收 #513 的 **D 条**（261115-01）：`observeRoundSeq` 有 `olderPage` 保护而它没有
   * ⇒ `case 'round_start'` 先调这个、再调那个，用户往上滚加载更早一页时，旧页那轮的 `round_start`
   * 会把 `roundTokenByRun` **改回旧轮** ⇒ 后续工具卡片身份（`cardIdentity` → `roundTokenFor`）用错
   * token（新调用被归到旧轮那张卡上，#279 那套身份尺就白做了）。现在两个观测面同一个口径，
   * `roundTokenByRun` 里三档读法逐字分开：
   *   · `undefined`（Map 里根本没这个 run）= **从未观测** ⇒ 旧页可以写（那时它就是初始重建面）；
   *   · `UNKNOWN_ROUND_TOKEN`（`?`）= **已观测但轮号未知** ⇒ 旧页**不得写**（与 `roundSeqByRun` 的
   *     `null` 同一口径：这个 run 我们已经见过了，只是拿不到轮号；旧页那个号多半比当前轮更旧，
   *     写进去就是把卡片身份错挂到旧轮上，宁缺不错）；
   *   · 有限轮号 = **可比较的水位** ⇒ 旧页只进不退（`<=` 一律不写；旧页拿来的是脏值也不许盖掉好值）。
   * 首轮号从 0 起是合法值（与 `lib/toolCardKey.ts` 的 `roundNumberToken` 同一口径），所以下面用
   * `Number.isFinite` 而不是「truthy」分类。
   */
  function observeRound(runId: unknown, round: unknown, olderPage = false): void {
    if (typeof runId !== 'string' || runId === '') return;
    const incoming = eventRoundToken(round);
    if (olderPage) {
      const cur = roundTokenByRun.get(runId);
      if (cur !== undefined) {
        const curNum = roundTokenNumber(cur);
        const incomingNum = roundTokenNumber(incoming);
        // 已观测但轮号未知（`?`）⇒ 谁都不许盖；已知有限轮号 ⇒ 只进不退（脏值也挡掉）。
        if (curNum === null || incomingNum === null || incomingNum <= curNum) return;
      }
    }
    roundTokenByRun.set(runId, incoming);
  }


  /**
   * issue #502 形态 M：记「这个 run 当前轮的轮起点 seq」（只从 `case 'round_start'` 来）。
   * `seq` 不是有限数字 ⇒ 记 `null` 而不是删掉：删了会让下一条快照帧拿去比**上一轮**那个号
   *（旧轮号还挂在 Map 里 ⇒ 盖错轮）；记 null ⇒ 「这一段轮起点未知 ⇒ 谁都不许盖」，宁缺不错。
   *
   * 审计第 4 条（261114-05）加了 `olderPage`：**旧页回放与首屏历史重建分两种口径**。
   * 真缺陷的形状：会话里有个 run 正在流（`deltaText` 非空、本轮 `roundSeq` 已定），用户往上滚
   * 翻更早的一页 ⇒ 旧事件走同一条回放链路 ⇒ `round_start` 原来无条件清气泡 + 把轮水位写成旧页
   * 那轮的更早 seq ⇒ 实时气泡被清、**当前轮**的快照帧因 `roundSeq` 对不上被双闸整帧丢弃
   * ⇒ 正在流的正文「打死」（既不显示也补不回来）。口径（三条都是定下来的，不靠猜）：
   *   · **旧页不得清实时气泡**（旧页那轮早说完了，与当前这一段无关）；
   *   · **旧页不得回退轮水位**：seq 会话内单调 ⇒ **同一个 run 上**「更大的 seq」就是「更新的
   *     `round_start`」（跨 run 比 seq 没意义，所以只在同 run 内部比）——已知水位是有限数而
   *     旧页拿来的不大于它 ⇒ 那是更旧（或脏）的一轮，不写；
   *   · **没观测过就照旧写**（含写 null）：那时它就是首屏历史重建面，轮水位只能靠它，
   *     #502 形态 M 的原口径一个字没变。
   *
   * copilot 独立验收 #513 的 **D 条**补上原来糊在一起的那两档：`Map.get()` 返回
   *   · `undefined` = **该 run 从未观测** ⇒ 旧页的有限 seq **可以写**；
   *   · `null` = **已观测但轮起点未知** ⇒ 旧页的有限 seq **不得写**（保持 #502 自己定的「谁都不许
   *     盖」：写进去就是把一个更旧轮的起点号当成当前轮，而下一帧快照会拿着它错盖正文）。
   * 旧写法 `cur !== null && cur !== undefined && …` 把两档归成「都可以写」，与它自己注释里的
   * 「宁缺不错」直接矛盾 ⇒ 现在逐档分开。
   */
  function observeRoundSeq(runId: unknown, seq: unknown, olderPage = false): void {
    if (typeof runId !== 'string' || runId === '') return;
    const finite = typeof seq === 'number' && Number.isFinite(seq) ? seq : null;
    if (olderPage) {
      const cur = roundSeqByRun.get(runId);
      if (cur !== undefined) {
        // 已观测过这个 run：`null` ⇒ 谁都不许盖；有限数 ⇒ 只进不退（旧页的脏值也不许盖好值）。
        if (cur === null || finite === null || finite <= cur) return;
      }
    }
    // 只认**数字**（不用 `Number(seq)` 把 null/'' 镀成 0：那会把「未知」当成「第 0 轮」，
    // 而 seq 从 1 起 ⇒ 看起来永远对不上，但下面的帧侧一旦碰上 seq=0 的脏值就会错盖）。
    roundSeqByRun.set(runId, finite);
  }

  function roundTokenFor(runId: unknown): string {
    if (typeof runId !== 'string' || runId === '') return UNKNOWN_ROUND_TOKEN;
    return roundTokenByRun.get(runId) ?? UNKNOWN_ROUND_TOKEN;
  }

  /** 事件侧（实时 + 历史回放）的卡片身份键：轮号取本连接观测到的那一个，没观测到就是未知段。 */
  function cardIdentity(runId: unknown, callId: string): string {
    return toolCardKey(runId, roundTokenFor(runId), callId);
  }

  /**
   * `tool_result` 找卡片（issue #279）：载荷里没有轮号，所以**结果关联不拿轮号当尺**。
   * 顺序：先试本 run 当前轮的精确身份键（正常形状：结果与调用同轮，两者必得同一张），未命中再退回
   * callId 索引（它指向「最新那张」= 正在等结果的那次调用；跨 resume 把结果补到下一轮、或实时漏收
   * round_start 时靠它）。两条都不中 ⇒ 无卡（与旧版「孤儿 tool_result 静默丢弃」同口径）。
   */
  function cardForCorrelation(runId: unknown, callId: unknown): ToolCardState | undefined {
    if (typeof callId !== 'string' || callId === '') return undefined;
    const exact = toolCards.get(cardIdentity(runId, callId));
    if (exact) return exact;
    const indexed = cardByCallId.get(callId);
    return indexed === undefined ? undefined : toolCards.get(indexed.key);
  }

  /** 关联索引写入（卡片**新建**时把该 callId 推进到最新那张）。 */
  function rememberCallAlias(callId: unknown, alias: CardAlias): void {
    if (typeof callId !== 'string' || callId === '') return;
    cardByCallId.set(callId, alias);
  }

  /**
   * issue #279：投影路径的**归并兜底**——精确身份键没命中时，用 provider `id` 的关联索引去找已经
   * 存在的那张实时卡（只有两路轮号对不上时才会走到这里：实时靠观测 `round_start`，投影靠上游投影键
   * 里的轮号段）。**索引在这里只用来「找到已有那张」，从不参与身份生成**。
   * 两边 `run_id` 都已知且不同 ⇒ **不归并**（那是两个 run 的两张卡）；任一侧 run 未知（旧帧不带
   * run_id）⇒ 宽松放行，宁可归并也不要拿同一个调用演两张卡。
   */
  function mergeTargetByAlias(key: string, alias?: CardAlias): ToolCardState | undefined {
    if (!alias || typeof alias.callId !== 'string' || alias.callId === '') return undefined;
    const target = cardByCallId.get(alias.callId);
    if (target === undefined || target.key === key) return undefined;
    const want = runSegment(alias.runId);
    if (want !== null && target.runId !== null && target.runId !== want) return undefined;
    // 两侧轮号**都**已知且不同 ⇒ 这是同一个 id 的**两次不同调用**（正是 #279 要分开的两张卡），
    // 不许归并；只有一侧真的拿不到轮号时才兜底归并（那条卡找不到的路，见函数注释）。
    if (alias.roundToken !== UNKNOWN_ROUND_TOKEN && target.roundToken !== UNKNOWN_ROUND_TOKEN) return undefined;
    return toolCards.get(target.key);
  }

  /** 归并成功后把索引里那条的轮号**收紧**到已知的那个（键不变，只是让下一次不同轮的投影不再误归并）。 */
  function tightenCallAlias(callId: string, target: CardAlias, alias: CardAlias): void {
    if (alias.roundToken === UNKNOWN_ROUND_TOKEN) return;
    cardByCallId.set(callId, { ...target, roundToken: alias.roundToken });
  }

  /** 关联索引的只读探针（单测用）：这个 provider `callId` 当前**关联**到哪个身份键。 */
  function cardIdentityOfCall(callId: string): string | undefined {
    return cardByCallId.get(callId)?.key;
  }

  // toolCard 语义：按**身份键**去重；首次创建时占渲染位并返回状态（旧版返回 DOM，这里返回状态对象）。
  // issue #279：去重从「裸 callId」换成组合身份键 ⇒ 跳轮复用 id 不再并进第一轮那张卡；`name`
  // **仍是首写冻结**（命中即返回、不覆盖）——保留它的理由是：身份键已含轮号，同一张卡就是一个真实
  // 调用，首写的名字就是它的名字。**不**改成「后到覆盖」（那会把真实的同名工具抖动带进来）。
  function toolCard(key: string, callId: unknown, name: string | null | undefined, input: unknown, runId?: unknown): ToolCardState {
    const existing = toolCards.get(key);
    if (existing) return existing;
    const card: ToolCardState = { name: name ?? 'tool', dig: digText(input), args: '', ok: null, out: '' };
    // issue #delegate（工单 §2.0）：实时路把 runId 归一后存进卡片（`runSegment` 脏值 ⇒ null ⇒ 不写键）。
    const runSeg = runSegment(runId);
    if (runSeg !== null) card.runId = runSeg;
    toolCards.set(key, card);
    // 索引只记录「这个 provider id 最新对应哪张卡」，供结果/投影关联用；它不参与身份计算。
    rememberCallAlias(callId, { key, runId: runSegment(runId), roundToken: roundTokenFor(runId) });
    hooks.onToolCardCreated(key);
    // 返回 reactive Map 读回的 proxy 而非 raw card：raw 存进响应式 Map 后，直接 mutate raw
    // 不触发渲染（与 workbench deltaEntry 同源同因）；后续既有卡片走 get（已是 proxy）本无此问题。
    return toolCards.get(key)!;
  }

  /**
   * issue #188：DTO 投影工具卡片登记（加载/刷新路径）。与实时/历史事件路径**共用同一** `toolCards`
   * Map 与 `onToolCardCreated` 占位 → 两条路收敛到 StreamPanel 同一渲染；同一**身份键**幂等
   * （事件流先建时只补全投影才有的字段，不重复占位）。
   *
   * issue #279：`key` 不再是裸 provider `id`，而是宿主用同一把尺（`lib/toolCardKey.ts`）拼出的
   * `<run>:<轮号>:<id>`——轮号来自上游投影键自带的轮号段（`toolCalls[].key` 的 `#` 前段），与事件侧
   * 观测到的 `round_start.round` 是同一个计数器 ⇒ 实时卡片与刷新后的投影卡片仍归并成一张。
   * 第三参 `alias`（provider `id` + `run_id`）只在「精确身份键没命中」时用来**找到已有那张卡**
   * （实时漏收 round_start ⇒ 它那张的轮号段是未知段）：归并而不新建，避免「刷新后卡片翻倍」。
   * 索引不得自己造身份 ⇒ 不传 alias 时行为与旧版一致（按键直接存取）。
   */
  function projectToolCard(key: string, fields: {
    name: string;
    argsSummary?: string;
    // issue #228：上游 DTO 理论上给 string，但工具结果本体有三套形态（string / {content, metadata} /
    // number），这里按 `unknown` 收并在入口归一，不把「上游保证给字符串」当成依赖。
    resultPreview?: unknown;
    isError?: boolean;
    executionStatus?: string;
    // issue #283 / #303：DTO 上的工具耗时 = **引擎投影带的** `durationMs`（宿主 `tool_calls` join 已于
    // #303 退役；宿主侧只做「非有限脏值剥键」，见 `portal/src/session-view.js#attachToolCallDurations`）。
    // 只在卡片现有 `dur` 为空时填——实时路已拿到的值不许被投影覆盖（两路同 callId 归并时以实时为准）。
    durationMs?: number;
  }, alias?: CardAlias) {
    // 有预览字段 = 归一后仍不为 undefined；归一后的文本另存（number/null 到卡片里就是合法展示串）。
    const hasPreview = fields.resultPreview !== undefined;
    const resultPreview = hasPreview ? getToolResultSummary(fields.resultPreview) : undefined;
    // issue #283：库里可能是 NULL（旧数据引擎当年就没发时长）⇒ 不收，也不拿 0 冒充有时长。
    const projectedDur = Number.isFinite(fields.durationMs) ? (fields.durationMs as number) : undefined;
    const mergeKey = alias && typeof alias.callId === 'string' ? cardByCallId.get(alias.callId) : undefined;
    // issue #delegate：alias 里带的 run_id 归一（脏值 ⇒ null ⇒ 不写键），两条分支共用同一个归一值。
    const aliasRun = runSegment(alias?.runId);
    const existing = toolCards.get(key) ?? mergeTargetByAlias(key, alias);
    if (existing) {
      // 归并到索引里那张时顺手收紧它的轮号（键不变）：否则同一 id 的下一次不同轮投影会继续误归并。
      if (alias && mergeKey && mergeKey.key !== key && alias.callId) tightenCallAlias(alias.callId, mergeKey, alias);
      // 事件流先建：只补投影才有的摘要/预览/状态，不覆盖实时路径已有的完整数据。
      if (fields.argsSummary !== undefined && existing.argsSummary === undefined) existing.argsSummary = fields.argsSummary;
      if (resultPreview !== undefined && existing.resultPreview === undefined) existing.resultPreview = resultPreview;
      if (fields.executionStatus !== undefined && existing.executionStatus === undefined) existing.executionStatus = fields.executionStatus;
      // issue #283：刷新后不丢时长——但**只在实时路没给过的时候**用投影值（已有值优先）。
      // issue #299 → #303：投影值只可能来自**引擎自己**（0.20.0 起投影 `toolCalls[].durationMs`，宿主
      // join 的回落已退役）；这一侧不分辨来源，只看「有值才用」。
      if (projectedDur !== undefined && existing.dur == null) existing.dur = projectedDur;
      // issue #delegate：同样「实时优先」——已有 runId 的卡**不被投影覆盖**，只给缺位的补上
      //（实时路漏收 run_id 时，刷新后仍能把抽屉打开）。
      if (existing.runId === undefined && aliasRun !== null) existing.runId = aliasRun;
      if (existing.ok === null && (fields.isError !== undefined || hasPreview || isSpecialExecutionStatus(fields.executionStatus))) {
        existing.ok = fields.isError !== true;
      }
      return;
    }
    // 「值得关注」（= 已经有结果）的判据：**值比对**，不是存在性比对（#299 / guide §7：
    // 普通块上 executionStatus 缺席 ⇒ 拿存在性当判据会把普通块误判成「没结果」（ok=null 的…态）。
    const hasResult = fields.isError !== undefined || hasPreview || isSpecialExecutionStatus(fields.executionStatus);
    const card: ToolCardState = {
      name: fields.name,
      dig: fields.argsSummary ?? '',
      args: '',
      ok: hasResult ? fields.isError !== true : null,
      out: '',
      argsSummary: fields.argsSummary,
      resultPreview,
    };
    // issue #delegate（工单 §2.0 补条）：**刷新/加载路径新建的卡也要带 runId**，否则刷新后
    // 所有历史 delegate 卡片都打不开抽屉。值来自 alias（宿主在 `workbench.ts` 传进来的 `ident.alias`）。
    if (aliasRun !== null) card.runId = aliasRun;
    // 没有时长就**不写这个键**（不塞 `dur: undefined` 占位），与 M1 的「缺失保持 undefined」同口径。
    if (projectedDur !== undefined) card.dur = projectedDur;
    // #299 (c) 同口径：`executionStatus` 在 0.20.0 起**只在特殊状态下存在**，普通块上必须**也不写键**
    // （否则 DTO 的「缺席」到前端就变成了「有键但值是 undefined」，`in` / `Object.hasOwn` 一类判据会被骗）。
    if (fields.executionStatus !== undefined) card.executionStatus = fields.executionStatus;
    toolCards.set(key, card);
    // 投影路径也要推进关联索引（否则刷新后的卡片在后续 tool_result 面前「隐身」）。
    if (alias) rememberCallAlias(alias.callId, { ...alias, runId: runSegment(alias.runId) });
    hooks.onToolCardCreated(key);
  }

  function handleEvent(type: string, e: MessageEvent) {
    let d: Record<string, any>;
    try { d = e.data ? JSON.parse(e.data) : {}; } catch { return; } // 畸形事件忽略（§5.3）
    if (type === 'resync') {
      resyncEvents(d.reason === 'buffer_overflow' ? t('stream.event.resyncBufferOverflow') : (d.reason ?? 'resync'));
      return;
    }
    dispatch(type, d);
  }

  /**
   * issue #89：历史 run_events 回放（GET /api/sessions/:id/events/history 的响应项，
   * 与 SSE data 展开后同构）。history 模式红线：
   *   * 只走展示分支（tool 卡片 / sep / syserr），产出与实时**同一渲染路径**（toolCards Map +
   *     onToolCardCreated 占位 + StreamPanel）；
   *   * 不推进水位线（openSession 已按 detail.last_seq 初始化；回放事件 seq ≤ 该值）；
   *   * run_end 强制短路——绝不触发 onCurrentRunEnd / refreshSession / 停止按钮状态机。
   *
   * 审计第 4 条：**两种历史回放必须分口径**（`mode` 是**显式参数**，不靠猜）：
   *   * `'initial'`（缺省）= openSession 的**首屏历史重建**：`entries` 刚从空里建起来，没有
   *     「实时气泡」可护 ⇒ `round_start` 照旧清气泡、轮水位照旧写；
   *   * `'older-page'` = 用户往上滚拉的**更早一页**（`loadOlderMessages`）：同一个会话里可能有
   *     run 正在流 ⇒ 旧页**不得清实时气泡、不得回退轮水位**（否则正在流的正文被旧页打死，
   *     且后续当前轮快照因 `roundSeq` 对不上被双闸误杀）。口径全文在 `observeRoundSeq` 旁。
   */
  function replayEvent(raw: RunHistoryEvent, mode: ReplayMode = 'initial') {
    if (!HISTORY_REPLAY_TYPES.has(raw.type)) return;
    dispatch(raw.type, { seq: raw.seq, run_id: raw.run_id, ...(raw.payload ?? {}) }, true, mode === 'older-page');
  }

  function dispatch(type: string, d: Record<string, any>, history = false, olderPage = false) {
    // 实现注记（§5.1）：事件流 seq 有合法空洞（messages 占号），故**不做**跳号重连判定；
    // 这里只推进本地水位线（resync 重连时作为 ?last_event_id 回放游标）；历史回放不推进。
    if (typeof d.seq === 'number' && !history) lastSeq.value = Math.max(lastSeq.value, d.seq);
    // issue #282：动量观察面（在 switch 之前通知 ⇒ usage/round_end 这些「接收但不展示」的类型也能被看到）。
    // 红线：它只观察、不驱动——不 return、不改 d、不参与任何既有分支判定。
    hooks.onEvent?.(type, d, history);
    switch (type) {
      case 'ping': return;
      case 'session_updated':
        // issue #88：标题是会话元数据而非时间线事件（live-only 帧，无 seq）；只更新列表项，不进消息流。
        hooks.onSessionUpdated?.(d);
        return;
      case 'queue_update':
        // issue #370：同样是一帧无 seq 的 live-only 状态帧；**队列本身不进消息流**（它是 composer 上方的条）。
        // 但 issue #799 起「投递成功」这一帧带 `delivered`（那句刚被投出去的话）——它已不是队列内容而是
        // 一条普通 user 消息，由宿主侧的 adoptDeliveredMessage 落进对话流；本帧其余字段仍是队列快照，照旧只喂队列条。
        hooks.onQueueUpdate?.(d);
        return;
      case 'round_start':
        // 审计第 4 条：**旧页回放不得清实时气泡**（旧页那一轮早就说完了，与「当前正在流的这一
        // 段」无关；清了就是用户滚一下滚动条把正在打字的气泡弄没了）。首屏历史重建照旧清。
        if (!olderPage && deltaText.value) { deltaText.value = null; deltaRunId.value = null; }
        // issue #279：本 run 的轮号水位线（卡片身份的唯一轮号来源；实时与历史回放都走这里）。
        // copilot 验收 #513 D 条：`olderPage` 一并转下去 ⇒ 旧页**也不得回退轮号**（原来只有下面
        // 那个 seq 观测面有保护，于是旧页会把卡片身份的轮号改回旧轮）。
        observeRound(d.run_id, d.round, olderPage);
        // issue #502 形态 M：同一处顺手记「本轮的轮起点 seq」⇒ `partial_output` 快照帧拿它对账
        //（实时帧与历史回放行都带 `seq`，`replayEvent` 把 `raw.seq` 放进 `d` ⇒ 两路同一个号）。
        // `olderPage` 转下去 ⇒ 旧页只进不退（审计第 4 条）。
        observeRoundSeq(d.run_id, d.seq, olderPage);
        hooks.onSep(`round ${d.round}`); return;
      case 'attempt':
        // 重试仍在同一轮内（#279：round_start 漏收时的补点）。copilot 验收 #513 D 条：`attempt` 也在
        // 历史回放白名单里 ⇒ 旧页那一页的 attempt 同样是「更旧的一轮」，口径与 round_start 一致。
        observeRound(d.run_id, d.round, olderPage);
        hooks.onSep(t('stream.event.attempt', { round: d.round, attempt: d.attempt, max: d.maxAttempts }));
        return;
      case 'attempt_killed': {
        // issue #288（缺陷 B）：worker 被宿主杀掉并重排（F6 执行期静默 watchdog / 非预期退出）。
        // payload 由 portal 在 release-requeue 分支合成（portal.md §5.3）：{attempt, max_attempts,
        // reason, killed_by, silent_ms?}。不新增任何 UI 结构：与 attempt/recovering 同一个 onSep 分隔行。
        const attempt = Number.isFinite(d.attempt) ? d.attempt : '?';
        const max = Number.isFinite(d.max_attempts) ? d.max_attempts : '?';
        // silent_ms：**没给就不写这一段**（不拿 0 冒充「静默了 0ms」，也不留空括号，与 #283 同口径）。
        const silentOk = Number.isFinite(d.silent_ms) && (d.silent_ms as number) >= 0;
        hooks.onSep(t('stream.event.attemptKilled', {
          attempt,
          max,
          cause: attemptKilledCauseText(d.killed_by, d.reason),
          silent: silentOk
            ? t('stream.event.attemptKilledSilent', { dur: formatDuration(d.silent_ms as number) })
            : '',
        }));
        return;
      }
      case 'tool_replay_decision_required': {
        // issue #288（缺陷 C）：崩溃恢复时引擎把一个挂起工具**没重放**（payload 口径见
        // docs/api/portal.md §5.3 第 15 行：`{tool_call_id, round, name, replay,
        // requires_host_decision, partial_output_available, engine_run_id}`，由 runner 映射）。
        // **不新增任何 UI 结构**：与 attempt/recovering 同一个 onSep 分隔行；也不用 onSysErr——
        // 「没重放」不等于失败（引擎把选择权交回模型，模型自己会重跑），刷成红色会谎报严重程度。
        // `name` 是引擎透传的外来数据（additive）：非字符串/空串一律不带后缀片段，
        // 绝不 `String(对象)` 把 `[object Object]` 渗进用户可见文案（同 #261/#288B 口径）。
        const toolName = typeof d.name === 'string' && d.name !== '' ? d.name : null;
        hooks.onSep(t('stream.event.toolReplaySkipped', {
          tool: toolName ? t('stream.event.toolReplayTool', { name: toolName }) : '',
        }));
        return;
      }
      case 'persistence_error': {
        // issue #371-A：落盘失败告警（引擎 `orchestrator.js` 的 `persistenceErrorEvent`，
        // erix-agent#461 起附 `fatal`）。**只有 `fatal === false` 在这里刷中性分隔行**：
        //   · `fatal === true` / 字段缺失（= erix-agent 0.23.0 及以前的旧事件）⇒ 本次 run 正在或
        //     已经终止，红色面归 `run_end` 的 `persistence_failed` 管；这里再刷一条就是把一件事
        //     报两遍，也不能刷成中性——那会把真失败降成灰（谎报严重程度，同 #212 口径）。
        //   · 非致命这条**不影响本次任务**（剥掉的是折叠归档，原文仍在各轮记录里，#375 负责取回），
        //     所以走 hooks.onSep 的中性分隔行，不走红色错误行那一支。
        // `operation` 是引擎透传的外来数据：非字符串/空串一律退到 `round`（不 `String(对象)`
        // 把 `[object Object]` 渗进用户可见文案，同 #261/#288C 口径）。
        if (d.fatal !== false) return;
        hooks.onSep(t('stream.event.persistenceDegraded', {
          operation: typeof d.operation === 'string' && d.operation !== '' ? d.operation : 'round',
        }));
        return;
      }
      // ---- issue #421：引擎承诺、本站以前订不到的 4 类诊断事件（均为中性分隔行）----
      // 载荷形状逐条对着引擎发射点写的（不凭记忆造键——本站在 `payload.chars` 与
      // `foldSummary.unshrinkable` 上各栽过一次，推测键的后果是**永不触发**，不是报错）：
      //   model_metadata_missing         {runId, detail}（**无 round**）orchestrator.js:1040
      //   persistence_capability_degraded {runId, method, detail}      orchestrator.js:1011
      //   resume_journal_skipped         {runId, round, reason, count} orchestrator.js:2525
      // 都不刷红：它们说的事实是“配置没生效 / 能力缺失 / 这批没入账”，不是“本轮失败”。
      // ⚠ 工单 261204-05 / S5（erix-agent 0.35.0）：本族原本的 `compaction_strategy_fallback`
      //（旧注释记的发射点是 0.34 的 orchestrator.js:3193）已连同分支一起摘掉：0.35 全 `src/` 扫描
      // **零发射点**（`strategy` 名字形态整条退役），分支永不触发 ⇒ 是推测键，不是「还没接」。
      // 双语文案 `stream.event.strategyFallback` 暂留在 locale 文件里（不在本单白名单），文案本体清理归下一单。
      case 'model_metadata_missing':
        hooks.onSep(t('stream.event.metadataMissing'));
        return;
      case 'persistence_capability_degraded':
        hooks.onSep(t('stream.event.capabilityDegraded', { method: noticeToken(d.method) }));
        return;
      case 'resume_journal_skipped':
        hooks.onSep(t('stream.event.resumeJournalSkipped', {
          count: typeof d.count === 'number' && Number.isFinite(d.count) ? String(d.count) : t('stream.event.resumeJournalSome'),
          round: noticeNum(d.round),
        }));
        return;
      case 'run_outcome':
        // 订得到（推水位线 + `hooks.onEvent` 观察面拿得到），但**不刷时间线**：它与 `run_end` 重叠
        // （rounds / 终局），多一行只会把同一件事说两遍（谎报严重度之外的“谎报信息量”，同 #371-A
        // 不刷 fatal 红行的理由）。等多一个真读者（§12 台账 / 结算面板）再一次性接。
        return;
      // ---- issue #438 切片 B（erix-agent 0.29.0）：`LoopEvent` 联合类型新增的三类 + 联合外的一类 ----
      // 载荷形状逐条对着引擎发射点写（不凭记忆造键；推测键的后果是**永不触发**，不是报错）：
      //   compaction_deferred        {runId?, round, reason, detail}                 orchestrator.js:4884
      //   budget_below_working_set   {runId?, round, budgetTokens, workingSetTokens,
      //                               suggestedBudgetTokens, repeatStreak,
      //                               foldLayersOverBudget, attempts, detail}        orchestrator.js:4056
      //   config_override_conflict   {runId?, conflicts:[{path,key}], detail}        orchestrator.js:1271
      // 前两类刷中性行（它们说的是“这轮没折 / 预算装不下工作集”，不是“本轮失败”）；第三类不刷行（豁免）。
      case 'compaction_deferred':
        hooks.onSep(t('stream.event.compactionDeferred', {
          round: noticeNum(d.round),
          reason: noticeToken(d.reason),
        }));
        return;
      case 'budget_below_working_set':
        // 数字全走 `noticeNum`：引擎没给就 `?`，绝不拿 0 冒充（#283）。`suggestedBudgetTokens`
        // 是引擎给的「该配多少」，缺了就只报事实、不给建议（不自己算一个数出来）。
        hooks.onSep(t('stream.event.budgetBelowWorkingSet', {
          workingSet: noticeNum(d.workingSetTokens),
          budget: noticeNum(d.budgetTokens),
          attempts: noticeNum(d.attempts),
          suggested: noticeNum(d.suggestedBudgetTokens),
        }));
        return;
      case 'config_override_conflict':
        // **豁免**（理由在 `EVENT_TYPES` 那段与 `portal/test/event-surface-contract.test.js` 的豁免表）：
        // 启动期一次性的配置冲突，本站只写 `config.<组>.<叶>` ⇒ 结构上不可能出现；真响了就是宿主
        // 代码 bug，账在 runner 的 warn LOG 里，时间线上没有用户可行动的信息。
        return;
      // ⚠ 工单 261204-05 / S6（erix-agent 0.35.0）：这里原本挂着 `continuity_injection_skipped` 的豁免
      // 分支（理由曾靠两半：本站不传 continuity 结构上不产生 + 它当时已在联合类型里）。
      // 0.35.0 起引擎**三条 `continuity_*` 全不再发**（联合类型 32 类里没有它们，全 `src/` 零发射点）
      // ⇒ 分支连同 `EVENT_TYPES` 里的订阅一起摘；记账在 `portal/test/event-surface-contract.test.js`。
      // ---- issue #442（erix-agent 0.30.0）：`LoopEvent` 27 类里的 6 个新类型 ----
      // 载荷形状逐条对着引擎发射点写（不凭记忆造键；推测键的后果是**永不触发**，不是报错）：
      //   user_turn_guard_unrecoverable {runId?, parentRunId?, round, channel, reason, detail}  orchestrator.js:2716
      //   tool_output_aggregate        {round, toolUseId, name, action, reason, budgetTokens, …}  run-snapshot-executor.js:218
      //   final_guard_extend           {round, from_max_rounds, to_max_rounds, guard_extension, …} orchestrator.js:4744 / :4849
      //   context_unknown_option       {keys:[…], note}                                  assembly.js:999
      case 'user_turn_guard_unrecoverable':
        // **进时间线**（中性分隔行，不是红面）：它是随后那次上游 400 的**唯一归因信号**——
        // 引擎在请求发出**之前**就发它，说明「请求视图违反 user 轮不变式、所有回补都失败、请求照原样发出」。
        hooks.onSep(t('stream.event.userTurnGuardUnrecoverable', {
          round: noticeNum(d.round),
          channel: noticeToken(d.channel),
          reason: noticeToken(d.reason),
        }));
        return;
      // ---- 工单 261204-05 / S1（erix-agent 0.35.0）：联合类型新增的 5 类 ----
      // 载荷形状逐条对着 0.35.0 的发射点写（不凭记忆造键；推测键的后果是**永不触发**，不是报错）：
      //   round_usage                 {round, outputTokens, inputTokens?}       orchestrator.js:6385
      //   board_rejected              {round, detail}（detail 只有 over-limit /
      //                               empty-over-nonempty 两值）                orchestrator.js:4443（闸在 run-state.js:708-725）
      //   store_folds_channel_absent  专用 folds 通道被跳过                      orchestrator.js:1499 / :1509 / :1527
      //   resume_input_dropped        {fields: string[], …}                     orchestrator.js:2840
      //   history_block_budget        {apiInputBefore, apiEstimateBefore,
      //                               apiInputAfter, tokensAfter}               orchestrator.js:4762
      case 'resume_input_dropped':
        // **进时间线**（中性分隔行，与 `user_turn_guard_unrecoverable` 同一手法；决定在 `EVENT_TYPES` 与
        // `HISTORY_REPLAY_TYPES` 两段里，它**不在**豁免表，S2 钉的正是「进时间线的不能同时在豁免表里」）：
        // 续跑丢了调用方这次递进来的输入——本站 `resume` 会传 task ⇒ 不是「结构上不产生」那一类，而是
        // **用户看得见的损失**：不刷行，用户就以为刚才补的那句已经生效了（这正是刷行的理由）。
        // 载荷 0.35.0 `orchestrator.js:2840`：`{ type, runId, round: 0, fields: string[] }`。**不渲染 `round`**：
        // 引擎在那里写的是常量 0（占位），把它当轮号上屏就是拿一个假数冒充事实（#283 的反面）。
        hooks.onSep(t('stream.event.resumeInputDropped', { fields: noticeFieldList(d.fields) }));
        return;
      case 'round_usage':
        // **豁免**：`round_end` 已经带同一轮的 usage（载荷里就有），逐轮再来一行是把同一本账说两遍；
        // 本站的水位线 / 动量观察面在 `dispatch` 顶部的 `hooks.onEvent` 上 ⇒ 订得到就够（真要看逐轮
        // 用量，去 `run_events` 里查这一类，不必在时间线里排一行）。
        return;
      case 'board_rejected':
        // **豁免**：引擎内部「白板」（board）更新被闸挡下，`detail` 只有 `over-limit` /
        // `empty-over-nonempty` 两个值 ⇒ 用户没有任何可操作对象；事实本身在 `run_events` 与引擎
        // run state 两处都留了账（要看去那两处）。
        return;
      case 'store_folds_channel_absent':
        // **豁免**：本站 store **结构上**不实现 `appendFold` / `loadFolds` ⇒ 专用 folds 通道被跳过，
        // 这条**每跑必发**（三个发射点都在通道探测上），进时间线就是每跑一行固定噪声；
        // 折叠本身仍落轮记录，用户看到的折叠可见性由历史块负责。
        return;
      case 'history_block_budget':
        // **豁免**：四个数（`apiInputBefore` / `apiEstimateBefore` / `apiInputAfter` / `tokensAfter`）
        // 是「历史块装进请求后的 token 账」= 诊断量，不是用户可行动的事实；时间线里 `compaction` 行
        // 已经把「折了 / 没折」说给用户在案，runner 侧 E1b 也钉了「块被丢要响」。
        return;
      case 'max_tokens_tool_use_dropped':
        // **豁免**（erix-agent 0.39.0 新增的事实档事件，工单 261221-01 / issue #1202）：一轮输出撞
        // `max_tokens` 且带 `tool_use` ⇒ 引擎整轮作废并 nudge 重发（run 继续，下一轮 `round_start`
        // 就把实时正文清掉了）；连续 3 次才以既有 `continuation_exhausted` 终局。事实档落 `run_events`，
        // 用户面没有独立动作 ⇒ 订得到、不进回放、不下发（理由同时钉在豁免表里）。
        return;
      case 'tool_output_aggregate':
      case 'final_guard_extend':
      case 'context_unknown_option':
        // **豁免**（理由逐条在 `portal/test/event-surface-contract.test.js` 的豁免表里）：
        // 这三条在本站结构上不产生（聚合层的 stub 正文本身就在工具卡片里可见 / 本站不传 finalGuard /
        // 本站从不走 `createAssemblyPort`）。账在 runner 的 LOG（`runner/lib/engine-notices.js`）——
        // 只读日志的人也看得见。
        // ⚠ 工单 261204-05 / S6：这里原本还挂着 `continuity_written` / `continuity_write_failed` 两条
        //（旧注释记的发射点是 orchestrator.js:3390 与 :3277/:3355/:3401，要 handoff 打开才会走到）——
        // 0.35.0 起引擎**三条 `continuity_*` 全不再发**（联合类型 32 类里也没有它们）⇒ 已摘，
        // 记账在 `portal/test/event-surface-contract.test.js` 的豁免表旁。
        return;
      case 'recovering':
        observeRound(d.run_id, d.round, olderPage); // 同 attempt：轮内重试，轮号仍是当前轮（#279）
        hooks.onSep(t('stream.event.recovering', { attempt: d.attempt, max: d.maxAttempts }));
        return;
      case 'recovered': hooks.onSep(t('stream.event.recovered')); return;
      case 'partial_output': {
        // issue #502 D-6（**形态 M 加了双闸**）：**覆盖式**赋值（不是 `+=`）。这一帧的语义是
        // 「当前这段未完稿正文的全量」，而碎片 `assistant_delta` 的语义是「一片」。两个方向都得成立（判据 4）：
        //   · 重连后客户端已有半截 + 服务端快照更全 ⇒ 覆盖 ⇒ **不重复**；
        //   · 断线期间流式过、客户端气泡已被 round_start/run_end 清空 ⇒ 覆盖 ⇒ **不空洞**。
        // 但「覆盖」只在**确实是同一段**时才对 ⇒ 形态 M 把旧版靠 `uptoSeq` 猜水位线换成两条硬守卫，
        // **两条都中才赋值，任一不中就整帧丢弃**（丢弃的代价 = 界面上少一段还没写完的正文，
        // 刷新即回；错盖的代价 = 把别的轮/别的 run 的正文扣到当前气泡上，那才是看得见的错）。
        //   闸①（run）：只认当前活跃 run 的帧；`activeRunId` 还没定（首连/刚清）⇒ 接受，
        //        否则补发帧会在「会话已打开、run 身份尚未观测到」这个正常窗口里全量丢光。
        //   闸②（轮）：帧自带的 `roundSeq` 必须等于本连接观测到的该 run 当前轮起点 seq。
        //        帧的 `roundSeq` 为 null（服务端那一轮没观测到 `round_start` 的 seq）⇒ **按不中处理**：
        //        拿 null 去盖等于承认「我确定它是当前轮」，而服务端并不确定。
        const text = typeof d.text === 'string' ? d.text : null;
        // 审计第 6 条：脏文本（不是字符串）**只忽略、不动任何状态**。
        // 原来这里是 `deltaText.value = null; return;` 且它在 run/round **双闸之前** ⇒ 一帧坏数据
        //（或别的 run 的帧、或根本不该动的帧）就能清掉当前那段合法正文——「脏输入宁可不理」
        // 是本仓惯例，而这里它不仅不理还替用户做了决定。
        if (text === null) return; // 不当正文，也不撑成空格/`[object Object]`，更不清气泡
        const runKnown = activeRunId.value == null || activeRunId.value === '' || d.run_id === activeRunId.value;
        const frameRoundSeq = typeof d.roundSeq === 'number' && Number.isFinite(d.roundSeq) ? d.roundSeq : null;
        const runOk = typeof d.run_id === 'string' && d.run_id !== '';
        const roundOk = frameRoundSeq !== null && roundSeqByRun.get(d.run_id) === frameRoundSeq;
        if (!runOk || !runKnown || !roundOk) return; // 整帧丢弃（不清气泡：那可能是别人的那段）
        // 空正文 ⇒ 清气泡但**不拆占位行**：占位的家已搬进历史投影（`workbench#addPartialOutput`）。
        // 旧分支在这里发 `stream.event.partialOutputLost` 分隔行，但后端形态 M 的快照帧**根本不发空帧**
        //（`http.js` `buildPartialSnapshotFrames` 对空缓冲直接 `return`），那条行在这里再也响不响。
        //
        // ⚠ **顺序承重（copilot 独立验收 #513 的 E2 条）**：这条空串分支必须在下面那条「只增不减」
        // **之前**。`'abc'.startsWith('')` 是 **true**，而 `0 < 3` 也成立 ⇒ 空串**落不进**「天然不成立」
        // 那一类（工单里写的那句判断在 JS 里不成立，实测）：把它放到空串分支前面，`text:''` 就从
        // 「清空气泡」退化成「整帧忽略」，下面那条既有的「真·空串仍然清空」用例立刻红。
        if (text === '') { deltaText.value = null; deltaRunId.value = null; return; }
        // copilot 独立验收 #513 的 **E2**：同轮内正文**只增不减**——快照是被 `textCap` 夹过的那一份，
        // 不得把已经送达的后缀抹掉。为什么「覆盖式」还需要这条单调规则：
        //   · 快照帧的 `text` 来自进程内正文缓冲，那里被 `PARTIAL_TEXT_CAP_DEFAULT = 16384`
        //     夹过（`run-partial-buffer.js#append`，越界只置 `truncated` 不追长尾）；
        //   · 而 #513 把顺序改成「先 flush hub 缓冲、后发快照」，flush 出去的是**原始未截断**的碎片帧
        //     （`internal.js` 的 `rec.buffer` 按**条数**限，不按字节）；
        //   ⇒ 正文超过 16,384 时，flush 刚把**完整**正文送到客户端，紧随其后的快照只有**前 16,384 个
        //     字符**，覆盖式赋值就把刚送达的后缀**永久吃掉**（直到 round_end/历史刷新才补得回来）。
        // 判据用「快照是当前正文的**严格前缀**」而不是「`truncated:true`」：截断位是两路共用的观测位
        //（`run-partial-buffer.js` 的 `truncatedByCap`，reasoning 截尾也置它），而前缀关系本身就是
        // 「它是同一段的较短那份」的直接证据。不是前缀 ⇒ 快照仍然权威覆盖（判据 4 两个方向不许改坏）。
        //
        // ⚠ **copilot 复审 261115-01 的 ②：光有前缀规则不够 —— 它缺一个「代际」信号**。
        // 「较短且是前缀」有两种读数，前端拿文本形状分不出：
        //   · (a) 同一段被 `textCap` 截过的那一份 ⇒ **该忽略**（否则刚送达的后缀被永久吃掉）；
        //   · (b) 同轮内正文**合法地**重新变短（新一段的内容恰是旧一段的前缀）⇒ **该接受**，
        //     旧规则把它当 (a) ⇒ 过期正文被**永久**保留（刷新前再也不会被任何后续快照修正，
        //     因为新快照只会更长、而它已经等于当前值）。
        // 服务端因此额外带一个**单调不减**的代际号 `textSegment`（只在正文段边界 +1），规则**三条**：
        //   1. `textSegment > 本连接已记录的` ⇒ **接受**（新的一段，哪怕更短、哪怕恰是前缀）并更新记录；
        //   2. `textSegment === 已记录的` 且快照是当前正文的**严格前缀** ⇒ **忽略**（就是上面那条 E2
        //      截断保护，仍然必要，本单一字不改它的行为）；
        //   3. `textSegment < 已记录的` ⇒ **忽略**（过期快照；不更新记录，否则水位线会倒退）。
        // 两个兜底档（都不是新规则，是把「不知道」归到保守那一侧）：
        //   · 帧里**没有** `textSegment`（旧后端）⇒ 退回上面那条前缀规则，不报错（additive 键的兼容口径）；
        //   · 本连接**从未**见过该 run 的代际号（刚重连）⇒ 也走前缀规则（拿不到代际就不知道它是
        //     (a) 还是 (b)，按「宁可少盖一次，刷新即回」取舍；同时把代际记下来，之后的 +1 就能接上）。
        // 记录只在帧过了上面 run/轮双闸**之后**才写（整帧丢弃的帧不配推水位线），且只进不退。
        const frameSegment = typeof d.textSegment === 'number' && Number.isFinite(d.textSegment)
          ? d.textSegment : null; // 缺键/脏值 ⇒ null = 旧后端（或脏帧），走前缀规则
        const seenSegment = deltaSegmentByRun.get(d.run_id as string); // undefined = 本连接从未观测
        const hasSegment = frameSegment !== null && seenSegment !== undefined;
        const strictPrefix = !!deltaText.value && text.length < deltaText.value.length
          && deltaText.value.startsWith(text);
        // 水位线**先推再判**（推的是代际，不是正文）：「从未观测 + 恰是前缀」那一档也会 return，
        // 不先推就把基线永遥建不起来，下一次 +1 的帧照样被当前缀规则吞掉。
        // 只进不退：比基线旧的帧（规则 3）不得把水位拉回去；代际是**事实**，与本帧正文盖不盖无关。
        if (frameSegment !== null && (seenSegment === undefined || frameSegment > seenSegment)) {
          deltaSegmentByRun.set(d.run_id as string, frameSegment);
        }
        if (hasSegment && frameSegment < seenSegment) return;                 // 规则 3：过期一代
        if (!(hasSegment && frameSegment > seenSegment) && strictPrefix) return; // 规则 2 / 两个兜底档
        deltaText.value = text;
        // E 条：这段快照正文的归属（上面 `runOk` 已保证 `d.run_id` 是非空字符串，不重复守卫）。
        deltaRunId.value = d.run_id as string;
        return;
      }
      case 'assistant_delta':
        if (deltaText.value === null) {
          deltaText.value = '';
          // E 条：气泡**起点**那一帧的 run 就是这段正文的身份（后续帧不改写它）。
          deltaRunId.value = typeof d.run_id === 'string' && d.run_id !== '' ? d.run_id : null;
        }
        deltaText.value += d.text ?? '';
        return;
      case 'reasoning_delta': return; // 推理增量 P1 不展示
      case 'tool_call_delta': {
        if (d.tool_call_id) {
          // issue #279：增量参数与后来的 tool_use 必须是**同一张**卡 ⇒ 两边用同一个身份键算法。
          const card = toolCard(cardIdentity(d.run_id, d.tool_call_id), d.tool_call_id, d.name ?? '', t('stream.argsStreaming'), d.run_id);
          card.args = card.args + (d.arguments_delta ?? '');
        }
        return;
      }
      case 'tool_use': {
        const card = toolCard(cardIdentity(d.run_id, d.tool_call_id), d.tool_call_id, d.name, d.input, d.run_id);
        card.args = typeof d.input === 'object' ? JSON.stringify(d.input ?? {}) : String(d.input ?? '');
        return;
      }
      case 'tool_result': {
        // issue #279：结果关联不再拿裸 id 当身份（`tool_result` 载荷**没有轮号**，契约 §5.3 第 7 类）：
        // 先试本 run 当前轮的精确身份键，未命中才回落到 callId 索引（它指向最新那张卡 = 正在等结果的
        // 那次调用）。**关联错了轮 = 把结果写进别人的卡片**，由 `结果不串轮` 具名用例钉住。
        const card = cardForCorrelation(d.run_id, d.tool_call_id);
        if (card) {
          card.ok = !!d.ok;
          // issue #283：只有事件**真带了**有限时长才写 `card.dur`，缺失就保持 `undefined`（卡片据此
          // 不渲染时长）。旧写法 `d.duration_ms ?? 0` 把「引擎没给」伪装成 0，就是「恒显 0s」的
          // 前端共犯；同时也不拿 null/字符串冒充时长。已有值不被「无时长事件」覆写（实时与历史
          // 重放、投影回填同一路径上都成立，与 M3 的「实时优先」同一口径）。
          const durMs = Number.isFinite(d.duration_ms) ? (d.duration_ms as number) : undefined;
          if (durMs !== undefined) card.dur = durMs;
          const mark = d.ok ? '✓' : '✗';
          // issue #228：result_digest 的理论形状是字符串，但工具结果有三套形态（string /
          // {content, metadata} / number）——入口归一后「writeFile 写了 0 字节」也能正常展示，
          // `{content, metadata}` 则只展示 content（截断/跳过信息就在 content 的 marker 文本里）。
          const digest = getToolResultSummary(d.result_digest);
          // issue #283：没时长走「无时长」文案——不得出现 `0ms` / `undefined` / 空括号。
          card.out = durMs === undefined
            ? t('stream.event.toolResultNoDur', { mark, digest })
            : t('stream.event.toolResult', { mark, digest, dur: formatDuration(durMs) });
        }
        return;
      }
      case 'judge': {
        // issue #321：唯一生成点（实时帧与历史回放 dispatch 共用），分轴拼装；只出灰色 judge 面板行，
        // 绝不驱动运行态状态机（意见≠终态，终态只来自 run_end）；旧版 passThrough/extend 提前 return
        // 会遮掉 done/uncertain，现按轴独立拼装不再互遮蔽。
        hooks.onSep(judgeAxesText(d), 'judge');
        return;
      }
      // 0.9.0 新事件类型（issue #43）：compaction = 上下文折叠（详情在 d.compaction，
      // orchestrator recordCompactionStat）；final_guard = 终稿核验（action ∈ accept/skip/
      // revise/degraded/error）；forced_final = 最后一轮强制无 tools 文本终稿（termination.js）。
      // 仅状态行展示，不参与运行态状态机。
      case 'compaction': {
        const c = d.compaction ?? {};
        hooks.onSep(t('stream.event.compaction', {
          round: d.round,
          folded: c.foldedRounds ?? 0,
          before: c.tokensBefore ?? '?',
          after: c.tokensAfter ?? '?',
          // #464 A：引擎在事件里带的是**实例上的策略名**（含库层兜底 "sliding-window"），不是配置项原文。
          // 旧事件没这个字段 ⇒ 显式填「未知」，别留空让人以为策略名字就叫空串。
          strategy: typeof c.strategyName === 'string' && c.strategyName !== ''
            ? c.strategyName
            : t('stream.event.compactionStrategyUnknown'),
          // erix-agent #469 裁定一：摘要降级**不新增事件类型**，只进 `CompactionStat.foldSummary`
          // ⇒ 界面上「折了 46 轮」与「折了 46 轮但摘要其实是次品」长得一模一样。本行是把那个
          // 差别拼回来；无降级时 `degrade` 是空串，旧文案逐字不变（历史回放里的旧事件也不得多出一段）。
          degrade: compactionDegradeText(c.foldSummary),
        }));
        return;
      }
      case 'final_guard':
        hooks.onSep(t('stream.event.finalGuard', {
          action: d.action ?? 'unknown',
          dash: d.reason ? t('stream.event.dash', { value: d.reason }) : '',
        }));
        return;
      case 'forced_final':
        hooks.onSep(t('stream.event.forcedFinal', { round: d.round, reason: d.reason ?? '' }));
        return;
      // issue #243（第 3 步）：终局正文是一段**被文本化的工具调用** ⇒ 一条**中性**分隔行。
      // 语义是「模型把工具调用写进了正文，这次调用没有真的执行」——**不是故障**：正文里那段文字
      // 就是模型给的答案的一部分，只是没被执行。所以走 `onSep`（`.roundsep` 中性灰），**不走 `onSysErr`**
      // （`.syserr` 是 #dc3545 那个「错误」色，借它就是谎报严重程度；同 #300 给半截正文挑中性色、
      // 同 D9「状态词、不是警报」那条口径）。
      // payload 由 portal 在终态事务里合成（portal.md §5.3 第 29 项）：`{chars, marker?}`。
      // `marker` 是**外来字符串**（现查真样本：`<｜｜DSML｜｜`、`<｜FunctionCallML｜｜ invoke`，
      // 含全角竖线与 XML 尖括号）：
      //   * **没给就没有那段片段**——第 2 步特意留了「缺 marker 也照发」，渲染不许依赖它；
      //   * 非字符串 / 空串一律不带片段，绝不 `String(对象)` 把 `[object Object]` 渗进用户可见文案
      //     （#261 / #288B 同口径）；
      //   * 它最终落在 StreamPanel 的 `{{ en.text }}` **文本节点**上 ⇒ 尖括号原样可见。
      //     ⚠ **不许**把那一处插值改成 `v-html`：`<invoke name="exec">` 会被当标签吃掉，
      //     还可能连后半句一起吞掉（判据里有一格专门钉这件事）。
      // 位置：portal 已把这条事件的 `seq` 排在 `run_end` **之前** ⇒ 前端**不重排**，到达顺序就是
      // 「正文 → 这条提示 → 终态分隔条」；实时与刷新后回放走的是**同一条** `dispatch`（#89 口径）。
      case 'textualized_tool_call': {
        // 上界与 portal 的载荷校验同源（`internal.js`：marker 必须 ≤120 字符）；旧行/别的写者
        // 给了更长的串也不该把一行提示撑成一段代码。
        const marker = typeof d.marker === 'string' && d.marker !== '' ? d.marker.slice(0, 120) : '';
        hooks.onSep(t('stream.event.toolCallTextualized', {
          dash: marker === '' ? '' : t('stream.event.dash', { value: marker }),
        }));
        return;
      }
      case 'usage': return;
      case 'run_end': {
        // issue #89 红线：历史回放的 run_end 一律短路——绝不驱动运行态状态机
        // （防误关当前 run 的停止按钮/误拉刷新）。实时路径保留「仅当前 run」守卫。
        if (history) return;
        const isCurrent = d.run_id === activeRunId.value;
        if (isCurrent) {
          // 移除流式增量气泡（终稿由 refreshSession 回写，防双份）。
          if (deltaText.value !== null) { deltaText.value = null; deltaRunId.value = null; }
          const reason = d.termination?.reason ?? '';
          const usage = d.usage ? ` · tokens ${d.usage.input_tokens ?? 0}+${d.usage.output_tokens ?? 0}` : '';
          // issue #42 / #212 / #236：终止原因分级——异常集合红色告警，正常收尾灰色中性。
          // issue #236：分级与取词收敛到 `runEndLine`（与历史合成项 `run_termination` 共用），红色集合
          // 从 `RUN_FAIL_REASONS` 改为 `RUN_TERMINATION_SYSERR_REASONS`（= 它减掉 `aborted`）：
          // 用户按停止不是故障 ⇒ 中性分隔条；`failed` / `max_rounds_cap` / `persistence_failed` /
          // `final_guard_unverified` 仍然红。
          const line = runEndLine(reason, d.termination, usage);
          if (line.sysErr) hooks.onSysErr(line.text);
          else hooks.onSep(line.text);
          // issue #442：兜底文案标记**单独一行、中性**（不进 `.syserr`：它不是故障）。
          const fallbackNote = finalTextFallbackMarker(d.termination);
          if (fallbackNote !== '') hooks.onSep(fallbackNote);
          if (d.error) {
            // issue #442（erix-agent 0.30.0）：错误码命中人话表就用它，否则照旧透传引擎原话。
            // issue #802：查表收敛到 `runErrorText`（与桌面通知 `notifyFailed` 共用一份），它额外认得
            //   上游 Go 默认 404（`not_found` + `404 page not found` ⇒ 路径打错，不是模型不存在）。
            // ⚠ **不新增 UI 结构**：仍然是既有的红色 `.syserr` 面 + `code=` 后缀（工单 §M3.3），
            // 只是把 `{message}` 那一格从引擎英文技术句换成用户读得懂的一句（`summarizer_failed` / 路径错）。
            const errText = runErrorText(d.error);
            const codeText = errText.labelKey !== null ? t(errText.labelKey) : errText.raw;
            hooks.onSysErr(t('stream.event.runFailed', { code: d.error.code, message: codeText }));
          }
          activeRunId.value = null;
          hooks.onCurrentRunEnd(d);
        }
        return;
      }
      default: return; // 未知类型忽略（§5.3 向后兼容）
    }
  }

  // 离开会话/项目时的协议状态复位（旧 switchProject / openSession / resetSessionView 内联段）。
  function resetStreamState() {
    closeEs();
    lastSeq.value = 0;
    activeRunId.value = null;
    deltaText.value = null;
    deltaRunId.value = null; // E 条：身份与正文同生命周期
    toolCards.clear();
    // issue #279：轮号观测面与关联索引同生命周期（都得跟着卡片清，不然跨会话串轮号/串卡）。
    roundTokenByRun.clear();
    // issue #502 形态 M：轮起点 seq 同生命周期 —— 不清会让下一个会话的第一条快照帧拿去比
    // **上一个会话某个 run** 的号（run_id 不同 ⇒ 实际是 miss，但语义上这里必须是空的）。
    roundSeqByRun.clear();
    // copilot 复审 ②：代际号同生命周期（不清就会拿**上一个会话**某个 run 的代际去比新会话的 run，
    // 尺对不上 ⇒ 新段被当旧帧丢掉）。
    deltaSegmentByRun.clear();
    cardByCallId.clear();
    esSessionId.value = null;
  }

  return {
    lastSeq, esSessionId, activeRunId, deltaText, deltaRunId, toolCards,
    streamStatus, // issue #867：连接态（`connected` / `reconnecting` / `disconnected`）
    connect, closeEs, resetStreamState, reconnectStream,
    // handleEvent/toolCard 导出仅为单测驱动（旧版 static-client.test.js 的 vm 直驱等价）；
    // replayEvent 供 openSession 历史归并回放驱动（issue #89）；projectToolCard 供 DTO 投影路径（#188）。
    // cardIdentityOfCall（issue #279）：关联索引的只读探针——存的是「这个 provider id 最新对应哪张卡」，
    // 存它的唯一目的是**证明索引不是身份**（身份看 toolCards 的键数）。
    // historyRunEndEntry（issue #236）：历史合成项 `run_termination` 的取词/分级入口（宿主在
    // **调 replayEvent 之前**分流，与 #300 的 `partial_output` 同一种接法）。
    handleEvent, toolCard, replayEvent, projectToolCard, cardIdentityOfCall, historyRunEndEntry,
    // issue #442：兜底标记的**唯一取词口**（历史 `run_termination` 合成项那条路由宿主在 workbench 里
    // 推一条中性 sep；与实时那条共用同一句文案，不许抄第二份）。
    finalTextFallbackMarker,
  };
}
