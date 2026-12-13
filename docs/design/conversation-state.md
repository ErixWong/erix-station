# Session state model: three-layer lifecycle and session-scoped transcript (issue #77)

> **Language:** English · [简体中文](conversation-state.zh.md)

> Status: **Implemented** (re-checked 2026-11-10: `chat_sessions` + `transcript_rounds` are in the production DB, `appendUserTurn` is on the write side, P1's `archiveRunData`/`sweepRunDataDir` are in `runner/lib/run-data.js`). **Per-phase status lives only in that §5 table** — that table is the single source of truth (P2 implemented, P3's PR①②a②b③ done, only ②c residual-data convergence remains).
> Basis: `design/principles.md` (invariant 3 "DB is the source of truth for state", D8 "the isolation unit = **the project directory (cwd)**"; the original worktree design was voided by the D8 revision ⇒ [`fde-platform.md`](fde-platform.md) appendix A.1),
> `design/runner-integration.md` (erix-agent `runToolLoop`/`TranscriptStore` anchors),
> issue #64 (artifact reclaim) / #69 (history injection, transitional plan) / #70 (the merged first-version injection).
> Reference frame: **pi coding agent** (`@earendil-works/pi-coding-agent` docs/sessions.md,
> session-format.md, compaction.md) — a production-grade implementation isomorphic to erix-agent's store mechanism.

## 1. The problem: three lifecycles welded onto the same runId

The collaboration scenario has only three kinds of state, but their lifecycles, consumers, and recovery semantics are entirely different:

| State | Content | Lifecycle | Consumer | Where the truth lives |
|---|---|---|---|---|
| **Execution (run)** | processes, leases, event stream, billing | minute-scale, disposable (cattle), can crash and be discarded | portal ops / UI live stream | DB (runs/run_events/run_queue) |
| **Conversation** | messages + tool calls + reasoning trace | as long as the collaboration with a human (days~weeks), monotonically growing, needs compaction | **the model** (needed every turn) | ⚠️ currently split (see below) |
| **Workspace** | code files, artifacts | longest, spans everything | human + model | the project directory (cwd; before the D8 revision it was a worktree) / git / artifacts (#64) |

The root cause of the current state: **runId is simultaneously the ops unit and the transcript key**, which splits the conversation truth into two halves —

- `messages` table: plain text (for UI rendering), drops the tool_use/tool_result blocks;
- the engine transcript (per-turn records `transcript_rounds`; the ~~snapshot table~~ was retired along with issue #640, recovery relies only on the ledger): byte-level but **sharded by run**, and purged during terminal-state cleanup.

What the model needs each turn is byte-level context (the fact "which file did I write last turn" is hidden inside the write tool call), and neither half is a complete answer. #70's text injection is a transitional plan: the direction is right (the host supplies it explicitly), the data source is wrong (plain text + manual truncation).

## 2. Reference frame: pi's two key decisions

pi's session model (local single-user, no remote host) is **isomorphic** to erix-agent's store mechanism, but more thorough:

1. **The truth is append-only, never deleted**: one session = one JSONL tree file, every entry (message / tool / compaction / branch summary) is appended and, physically, never deleted. compaction is a **view layer** — it appends a `CompactionEntry` (summary + `firstKeptEntryId`); the context sent to the LLM next time is rebuilt from "summary + kept segment"; the truth layer is kept in full.
2. **User messages land on the tree first, execution is only a consumer**: each user message appends a node to the tree, execution (the agent loop) has no identity and can be discarded at any time; crash recovery = reload the file.

Contrast conclusion: erix-agent's store (round 0 seed archived + each turn accumulated by appendRound) **is already an append-only accumulation model** (`resume-manager.js:245`); what's missing is not the mechanism but station's wiring — the transcript key uses runId, and terminal-state cleanup deletes the truth like trash.

## 3. Target state

```
用户视角：一个 session = 一段连续对话 + 一个工作区
              │
    ┌─────────┼──────────────┐
    ▼         ▼              ▼
 会话真相    执行单元       工作区
 session-scoped          项目目录/artifacts
 engine transcript
 （key=sessionId，跨执行累积，append-only + 归档 TTL）
    ▲
    └── 每轮执行 = 「在树上追加一轮」：
        worker 领任务时拿到「树 + 新叶子」，崩溃不影响树
```

- **run is demoted to a pure ops unit**: claiming tasks, leases, events, billing — it carries no conversation semantics
- **single source of conversation truth**: engine transcript, key = session, carried by the DB, append-only + archive TTL
- **messages table is demoted to a UI projection** (projected from the tree), no more double-write
- **a new user message lands on the tree first, then is dispatched**: portal receives the message → writes the session transcript → dispatches execution

### 3a What is said while running: enqueue first, land on the tree only at delivery (issue #370)

The target state previously only specified "how messages enter the tree", not "when **a message that arrives while the task is running** enters the tree". The clarified stance:

```
运行中进来的话 ──► queued_inputs（DB，模型看不见，UI 显示为「待发送」）
                        │  run 终态（五处产出点之一）
                        ▼
                  postMessage（唯一发送路）──► transcript + messages 锚点 + 新 run
```

Three non-negotiable points:

- **Enqueueing never writes `messages` / `transcript_rounds`**. §6 defines `messages` as pure anchor rows with the body truth living in the tree; and once a **not-yet-spoken message** enters the tree, it is at once seen by the model and rendered by the UI as "sent" — that implements "queued" as "interrupt-and-lie". Only at the moment of delivery does it go through the existing write path; **the enqueue surface writes zero to layer ①/②**.
- **The queue is state, not history**: the truth lives in `queued_inputs`, the snapshot is given in full by the session detail, and the SSE `queue_update` is only a notification (not written to `run_events`, not part of replay). This distinction is what lets it still be there after a refresh, a device switch, or a reconnect after a drop — and it is exactly why pi's in-memory queue (`Agent.steeringQueue`, whose own comment admits "dead wrapper (no state) means the queue is gone") cannot be copied verbatim under this architecture. **But "the moment of delivery" is a boundary**: from that moment that line is **no longer queue content**; it has already gone through the existing write path and become an ordinary user message (**history**), so its display lands in **the conversation stream** (the `queue_update` frame carrying `delivered` is it, and the front end emits a user bubble on the spot accordingly), **not in the queue bar** — the queue bar holds only those not yet spoken (issue #799).
- **`queue_update.blocked` is a reason code, not a failure; pushing it does not consume the queue row either** (#805): the row is still `pending`, the next terminal state will come to fetch it again, so the UI renders "this line wasn't sent this turn + why", not "send failed". **And not every reason goes to the UI**: only `not_deliverable_at_terminal` / `container_not_running` / `deliver_failed` emit a frame; a claim CAS preempted by a terminal state elsewhere (`claimed_by_other`) is a normal handshake — the winning side pushes a frame carrying `delivered` itself — and if the session is archived / gone there is no recipient (`drainAfterRunTerminal` returns `null` directly for a non-active session, no code at all) — both are **deliberately not sent**, not omissions. For the per-code stance and reasons see `docs/api/portal.md` §5.3 footnote.
- **Delivery is driven by the server at run terminal state, not by the browser**. pi/pi-web dequeues via an `agent_end` callback, which is a callback inside the browser process: closing the page = that line evaporates. This station is "containers are cattle, the DB is the truth", so the dequeue point must be at portal's **terminal-state production points** (five of them, see `docs/data/model.md` §1.29 and the wiring assertions in `portal/test/queued-inputs-wiring.test.js`) — close the page, the queue is still there and will still send.

Steering (steer) does **not change the tree's shape** under this model: it only makes the current run stop at a turn boundary (runner §6.3-8b); then that line is appended to the same session tree as an ordinary user message, and a new run is started to continue. The conversation truth is still single-sourced, and run is still just an ops unit.

## 4. Engine current-state check (source-code evidence, revised evening of 2026-09-24)

- transcript accumulation: when not resuming, initialMessages/initialUserMessage are archived as the round 0 seed (`resume-manager.js:245`), each turn appendRound appends to the same key — cross-call accumulation **is supported**
- byte-level recovery: with `resume: true`, `store.load(key)` restores in full (including tool_use/fold/semantic state, `resume-manager.js:68`)
- **Gap (initial judgment, later overturned by the CLI)**: the resume path `ctx.messages = restoredMessages` overwrites directly (`resume-manager.js:89`), initialMessages is silently dropped — erix-agent#135 was filed on this basis
- **The CLI's existing answer (bin/cli.js:566-614, bin/repl.js:602-656)**: transcript key = the `--session` session ID; each turn load queries history, if there is a record → the host calls `appendRound` itself to pre-write the new user message (round=latestRound, dedupKey unique) → `resume: true`; repl explicitly does not pass initialMessages when resuming (`...(resume ? {} : { initialMessages, initialUserMessage })`). **Multi-turn continuation needs zero engine changes**, #135 was revised into a request to document the contract
- Conclusion: P2's dependency is released, copy the CLI pattern verbatim; the discriminator between crash-retry and the next turn = the record's dedupKey (suggest `<key>:input:<messageId>`) being idempotent

## 4.1 Target-state wiring diagram (station side)

```
engine 视角：runToolLoop(key=sessionId, resume=有记录, store)
  ├─ 空本子（会话首条）→ 不 resume，initialUserMessage 全新路径
  ├─ 新消息未入档（正常下一轮）→ worker 预写入 appendRound（dedupKey 幂等）→ resume
  └─ 消息已入档（崩溃重跑 attempt>1）→ 直接 resume（不重复写入）
runId：退回纯运维身份（runs 表/事件流/租约/计费），不进 store key
```

## 5. Phased delivery

| Phase | Content | Depends on | Status |
|---|---|---|---|
| **P0** | this design finalized; upstream issues (resume + new user turn); tracked by #77 | — | this document |
| **P1** | #64 R1: artifact reclaim + **terminal-state cleanup semantics fix** (archive TTL on the truth layer replaces physical deletion, clearing only views/temporary artifacts; `ERIX_RUN_DATA_TTL_HOURS` semantics extended from deletion to archiving) | — | **Landed** (the status cell originally read "to be scheduled", inconsistent with the implementation, corrected along with #777 batch C): `runner/lib/run-data.js:246` `archiveRunData`, `:294` `sweepRunDataDir` (with an `archiveTtlHours` argument); artifact-side capture is in `runner/lib/artifacts.js`; cases see `runner/test/run-data.test.js` |
| **P2** | #81 P2: switch the store key to the session dimension (**copy the CLI pre-write + resume pattern verbatim, zero engine changes**): portal per-turn records indexed by session (table migration), worker becomes a tree consumer, new messages pre-written (dedupKey idempotence discriminator) | none (the CLI has validated the pattern) | **Implemented** (`feat-260924-06-session-transcript`: migration 0006 + portal S1–S6 endpoints + worker three-branch assembly; deployment order: portal first, FDE image after) |
| **P3** | messages table demoted to a UI projection; #70 text injection retired (**PR③ finalized as whole-chain deletion, no fallback kept**) | P2 stable (implemented) | **contract finalized (§6)**; PR①/②a/②b/③ done (read-path projection → POST transaction writes transcript → stop double-write/switch data source → retire injection), only **②c residual-data convergence** remains |

## 6. P3 implementation contract (finalized 2026-10-08)

> Decider's call (conversation record): ① "as soon as you speak, it should be written to the store"; ② "a projection is not context creation, it is the same data seen from another angle"; ③ "what is compacted is the context, what is displayed is the historical messages". ④ revised after PR① on-device inspection: historical sessions are not deleted, the projectable transcript input rows are backfilled incrementally.
> The upstream gap has been filed: intranet Gitea issue #95 (erix-llm-kit; the host-side display projection contract is missing, including an anti-pattern and a helper request. The host name is in the cold layer `~/projects/docs/station-dev-machine.md`)

### 契约四条（实现必须遵守）

| # | 定稿 | 理由/依据 |
|---|---|---|
| **①** | **portal 在 POST 消息的事务内直写 session transcript**（沿用既有幂等键 `dedupKey = <sessionId>:input:<messageId>`）；**删除 runner 的「预写入」分支** | 现在 portal 先写 `messages` + 入队、runner 领活后才补写 transcript → 中间有窗口（消息已可见、transcript 未落）→ 断层 → 只能靠文本注入兜底。写入时机提前到消息落库那一刻，写入方由 runner 改为 portal（portal 本就是 DB 权威，无需经 S2 writer 租约端点） |
| **②** | 消息列表**读时从 transcript 派生**（投影）：`id` 按确定性规则生成（刷新前后稳定）、`seq` 沿用现有 `chat_sessions.last_seq` 分配器（与 `run_events` 共用序列）、`attachments`/`run` 归属留在 `messages` **锚点行**；**内容不再双写**、**不引入物化表/缓存**（实测慢再议） | 重叠的只是「文本内容」；`messages` 独占的是 UI 元数据（seq/附件/run 归属），transcript 独占的是协议细节（工具调用、推理、结构化 parts、折叠状态）。让重叠部分单一来源、非重叠部分各留各的 → 结构上不可能再分叉 |
| **③** | **UI 一律显示 `record` 全量**；`folded`/`foldedPayload` **只作用于模型上下文**（上下文节流），不作为展示内容（PR②b 细化：「record 全量」= 官方投影给的展示字段，`foldedPayload` 按官方规则只展示「摘要 + 范围 + 导航指针」） | 决策者原话「折叠的是上下文，显示的是历史消息」 |
| **④** | **不保留读时老数据兼容分支**：一次性增量迁移为缺少 transcript 文本证据的历史 user message 补 `:input:<messageId>` 行；**不删除旧会话**，投影代码不读 `messages.content` 兜底 | 真机证据表明删除会丢失仍需展示的数据；迁移只增不改，既保留旧对话，又允许移除投影兜底 |

用户消息的投影归属也必须确定性：`<sessionId>:input:<messageId>` 按 message ID 精确映射（PR②b 后判据 = 官方投影带出的 `meta.dedupKey`，DB `dedup_key` 列与 record 内字段任一存在即生效），**一旦命中就不再参与文本匹配**；其它 transcript 行（无论是否带 `run_id`）按投影输出顺序遍历其 user 文本（`meta.synthetic` 的注入文本排除在外，引擎注入不得抢认真实用户锚点），与同 session 尚未认领的非合成 user 锚点按 `seq` 升序精确匹配，认领第一个相同文本。按文本分组的锚点队列使用单调游标，避免每条候选反复扫描全部锚点。没有精确匹配就留空；不得因行的 `run_id`、时间/位置顺序或 `messages` 锚点内容推测归属。助手文本仍按 run 归组：显式 `run_id` 行使用该 ID，session-scoped 行沿用 transcript 分段得到的 run（单 run 会话兜底，见 PR②a/#81）。

### 落点与可替换性

- **投影逻辑收敛到单一模块** `portal/src/session-view.js`，读路径只经它。**读侧已换本仓投影 `portal/src/display-projection.js`（来源见文件头）（#95 闭环）**：
  「文本 / blocks / reasoning / 折叠」的推导自 PR②b 起由本仓
  `projectTranscriptForDisplay(records)`（`portal/src/display-projection.js`，来源见文件头）提供，
  **自研部分只剩锚点元数据映射**。官方投影不承担、仍由 station 承担的三条规则：
  ① **锚点元数据**（`id`/`seq`/`run_id`/`attachments`/`synthetic`/`created_at` 取自 `messages` 锚点行——引擎没有「消息行」概念）；
  ② **助手文本的 run 归属**（投影输出不带 `run_id`，而 UI 的助手气泡必须落到某个 run：显式 `run_id` 列 → 该 run、
  session-scoped 行沿用 transcript 分段、单 run 会话兜底）；
  ③ **非 `:input:` 行的 user 锚点认领**（引擎轮记录带的是**轮级** dedupKey、没有 messageId，崩溃 run 的用户文本又只存在于
  后续 run 的历史快照里 → 这类行仍按「内容精确相等」认领；带 `<sessionId>:input:<messageId>` 的行一律用
  `meta.dedupKey` 精确映射，不再参与内容匹配）。
  按官方契约，**投影输出形状是稳定契约面**（`role`/`text`/`blocks`/`toolCalls`/`reasoning`/`folded`/`round`/`ts`/`meta`），
  `RoundRecord` 内部字段不是 → 本模块不再读 `messages`/`response`/`foldedPayload` 的结构；未知 `meta` 键忽略。
  展示口径的两点细化：`reasoning` 与正文分离（不进 DTO `content`）；折叠轮按官方规则展示
  「摘要 + 范围 + 导航指针」，`foldedPayload` 原文不进对话流（DTO 是锚点驱动的、没有可承载官方 system 折叠行的锚点，
  故折叠摘要只在该 run 无自身助手正文时顶上——与契约 ③「显示的是历史消息」一致）。折叠呈现的**结构化数据来源是 `folded.facts`（#816）**（title / 区间 / origin / 工具足迹等，逐子键缺席即不知道），但 `foldedPayload` 原文仍不进对话流。会话级折叠索引 `session.folds[]`（#816 第②步）是常驻条的数据源；它不受消息窗口限制。
- **对话流 DTO 透传投影展示字段（issue #188）**：`GET /api/sessions/:id` 的助手锚点 DTO 增带本仓投影的
  `toolCalls`/`reasoning`/`blocks`（**逐字、原名透传**，无则不写该键——不塞 `undefined`/`null` 占位）；
  宿主独有的 UI 元数据（`id`/`run_id`/`seq`/`attachments`/`synthetic`/`created_at`）语义与命名不变。
  前端**加载/刷新路径**据此重建工具卡片与推理展示（reasoning 与正文分离、默认收起可展开），与实时/历史事件流
  **共用同一 `toolCards` Map 按 callId 幂等归并** → 同一调用只渲染一张卡片；实时增量流（SSE）行为不变。
  erix-agent 0.16.0 起投影提供稳定的视图键 `turn.key` / `toolCalls[].key`（单次投影内唯一、同输入确定性、
  由输入位置生成；**不是持久 ID、也不是 provider `tool_use.id`**）——上游 #100（`toolCalls[].id` 可选/可重复）
  由此交付：DTO 逐字透传 `toolCalls[].key` 与 `turnKeys`（run 聚合各轮的 `turn.key`），前端在 provider `id`
  缺失时用上游 `key`，仅当两者都缺失才回退「锚点消息 id + 投影内块序号」兜底键（宿主不向上游形状注入字段，#95 红线）。
   **例外（issue #283）已于 #303 退役**：引擎 0.34.0 起 `toolCalls[].durationMs` 由投影自己给出，宿主**不再**
   在投影之后追加时长（那条按 `(run_id, call_id)` 读自家 `tool_calls` 的 join 已删，再读它会被守卫拦）。
   宿主只剩一件防御：上游偶发写出非有限数时**剥键**（不落 0），剥键才拷新对象。口径见 `docs/api/portal.md` §4.2
   与 `docs/data/model.md` §1.13（存量核对）。
- **写侧（契约①）实现分工已换到引擎 API**（erix-agent 0.15.0 `appendUserTurn`，上游 #97 闭环）：POST 事务内的预写由引擎承担 round 推导、dedupKey 生成、record 形态与幂等判据；station 只提供极小 store 适配器 `portal/src/transcript-store.js`（`load`/`appendRound` 复用调用方事务 client，落库列形态与原手搋时代逐列等价，「先写 transcript 再入队」顺序不变）。幂等主判据从 DB `ON CONFLICT` 换为引擎按 dedupKey 的 load 判据（顺序重放），`ON CONFLICT` 保留作并发最后防线（同 key 并发由 session `FOR UPDATE` 串行化，满足引擎「在接收事务内发起」的前提）。**0.17.0 起预写走点查快路径**（store 成对实现 `loadByDedupKey`/`loadMaxRound`，上游 #157 / station #193）：事务内不再全量 load——先按 dedupKey 点查，命中即返回既有 record；未命中才取 `MAX(round)` 派生 round 后 `appendRound`，成本不再随 session 行数增长。
- 与上游 ADR-018/0.12–0.14 契约的关系：本契约只涉及**读/展示侧**；写侧由 portal 先提交 session transcript、worker 再 resume 的多轮模式见上游 issue #135（本契约 ① 即其实现在 station 的收敛，0.15.0 后由 `appendUserTurn` 承接）。

### 逐行投影的载体口径与 #339 定性更正（issue #339，2026-10-22，零产品代码）

**为什么这里要写一节**：0.23 之后「一轮 = 多行」——载体行 `<key>:engine:round:<n>`（正文已搬进
`:msg:` 行、`messages` 为空）+ 正文行 `<key>:msg:<n>:<seq>`，崩溃恢复还会多写一行
`<key>:engine:round:<n>:resume`。而本站 `projectSessionMessages` 是**逐行**喂官方投影的
（`projectTranscriptForDisplay([record])` 一次一行，因为要把每个 turn 对应回它的 DB 行做 run 归属与键名分段）。
逐行投影必须先回答一个上游没回答的问题：**这一轮的正文挂在哪个候选行上？** 这就是「载体」口径。

**载体怎么取**（唯一落点 `portal/src/transcript-fold.js#isRoundCarrier` + `planFold`）：

- **候选** = key 以 `:round:<n>` 或 `:round:<n>:resume` 结尾的**非消息行**（`<key>:engine:round:<n>`、
  `<key>:round:<n>`、`<key>:engine:round:<n>:resume`；谓词与上游 `store/message-rows.js` 同构）。
- **每轮取行序第一个候选**（`group.carrier === -1` 守卫）；其余候选行**原样保留**（不被吞并、不改写）。
- **行序** = 生产 SELECT 的 `ORDER BY round ASC, append_seq ASC`（与 `docs/api/portal.md` §9.8b S1 同一口径）；
  `projectSessionMessages` 内部再用 `compareTranscriptRows`（`round` → `created_at`）**稳定**重排，两者一致时
  「第一个」就是 `append_seq` 序的第一个。⚠ **已知边界（实测）**：`created_at` 与 `append_seq` 相反（时钟回拨）时
  载体跟着 `created_at` 走——二级键是 `created_at`，`append_seq` **不参与**排序。两种序都已钉在
  `portal/test/session-view-resume-carrier.test.js`。⚠ 另：`foldTranscriptRows` / `foldLedgerRecords`
  **自己不排序**（排序是调用方的责任，与上游同形），所以「第一个载体」的口径只在**调用方排完序**之后成立。
- **这是本站为「逐行投影」引入的选择，不是上游口径**：上游 `foldLedgerMessages` / `foldMessageRows`
  **根本不认载体**——只按 `seq` 把消息拼回轮行，`round` 是分组键，没有「选哪个轮行」这一步。
  所以「取第一个载体」不能当引擎读路径的既有语义去引用。
- **下一片（引擎读路径折叠）会成为 `transcript-fold.js` 的第二个消费者** ⇒ 它必须复用同一份 `planFold`
  （`foldTranscriptRows` 把 `recordOf` 注入化就是为了这个），**不许各写一份载体规则**。

**#339 定性更正（原判断有误，保留痕迹）**：§8.38 记的待查事项是「同轮同时存在 `…:engine:round:<n>` 与
`…:engine:round:<n>:resume` 时，逐行投影可能给同一条 `tool_use` 出两张卡（一张有结果一张没有）」，并附了一句
「0.22 上同样存在，不是 0.23 引入的回归」。复核后的更正：

- **机制成立**：同轮两个候选行**都带同一条 `tool_use`** 时，投影确实出 **2 张卡**（`call_id` 相同、视图 key 也
  相同）；`:resume` 那条若不带 `tool_result`，就是「一张有结果一张没有」。已按实测钉成哨兵
  （`portal/test/session-view-resume-carrier.test.js` 第 3/4 条）。
- **可达性不成立 ⇒ 从「待修缺陷」改判为「已钉住的哨兵」**：① dev 真库对两种载体行做
  `GROUP BY transcript_key, round HAVING count(*) > 1` ⇒ **0 行**；② 62 个会话的生产投影按 `(round, call_id)`
  与 `(run_id, round, call_id)` 两种唯一性判据都是 **0 重复卡片**；③ 0.22 的 `src/loop/resume-manager.js`
  有同轮互斥守卫（同轮不会两种载体并存）；④ 0.23 的 `src/loop/orchestrator.js` 写 `:resume` 行时是
  `messages: cloneState(resumeEngineText)`，而 `resumeEngineText` 只收方向提示 / 达成 advisory 两种
  **引擎控制文本**、不含 `tool_use` ⇒ 结构上给不出第二张卡。
- **原句「0.22 上同样存在」是当时的误判**：0.22 的**读侧后果**（若真有双载体）与 0.23 同形，但**写侧产生不出**
  这个形状（互斥守卫）。准确说法：**这个形状在 0.22 与 0.23 的写侧都不可达；它在读侧是已知退化面，由夹具哨兵钉住**。
- **为什么不「顺手修掉」**：同轮多候选行时「只取一个」**已经就是**现有行为（取第一个）；剩下的差异全在
  「第二个候选行自带正文」这件事上，而那正是写侧不可达的形状。为零可达面加读侧丢弃逻辑，只会引入
  「静默丢内容」的风险（见下条底线）。
- **判据纪律**：所有「是否重复」的判据**不许按 `run_id` 分组**——session 作用域行的 `run_id` 恒 **NULL**
  （迁移 0015，`putSessionRound` 写 `VALUES (NULL, …)`），按它分组不增加任何信息、只可能把同轮的行判成不同组
  （实测：一个 `run_id` 有值 + 一个 NULL 的同轮双载体，按 `(run_id, round, call_id)` 判「无重复」而 DTO 里确有
  2 张卡 ⇒ 判据是死的）。硬判据用 `(round, call_id)`。

**底线：不许静默丢内容**（与上游 `foldMessageRows` 同一语义）：载体**不在场**（分页切在轮中间、崩溃早于轮行
落盘）时，可折叠的消息行**原样留在数组里**——各自一条记录、`key` 与 `round` 都是它自己的、`partOf` 不合并、
一个字节不改。**不是**丢掉，也**不是**拼成一条新记录。代价是这一页的投影出不了该轮的工具卡片（正文仍在库里，
翻到带载体的那一页就能折回来）；这是可接受的降级，「内容丢失」不是。

### 拆解（四个可独立验收的 PR）

| PR | 内容 | 验收 |
|---|---|---|
| **①读路径投影** | 定义投影 DTO 与派生规则（`id`/`seq`/`attachments`/`run` 归属/折叠呈现），`GET /api/sessions/:id` 改走投影；`messages` 仍双写（本 PR 不动写路径，保证可回退）；带**过渡兜底**：当前写路径尚未把用户输入落入 transcript 时，缺少可派生内容的锚点暂回退到自身内容 | 根 `npm test`、前端 `vue-tsc` + vitest、`wp3a`/`wp5` e2e；DTO 字段与语义不变 → **前端零改动** |
| **②a 先落树再入队（本 PR）** | portal POST 事务内写 session transcript；删 runner 预写入分支；新增 0015 一次性回填历史 user 输入；删除 PR① 投影内容兜底 | 根 `npm test`、前端 typecheck/vitest；真机由主 agent 验证同 session 多轮、崩溃 resume 与 transcript/投影等价性（所有非合成消息内容有 transcript 证据且非空） |
| **②b 停内容双写与切换数据源** | `messages` 降级为锚点行（停止写 `content`）；终态幂等比较从 `messages.final_text` 换到 transcript；AI 标题首条用户文本改从 transcript 取 | 根 `npm test`、前端两项、`wp3a`/`wp3b`/`wp5` e2e |
| **②b-读侧（已完成，`feat-261008-11-display-projection`）** | 读侧文本/blocks/reasoning/折叠推导改由本仓投影 `projectTranscriptForDisplay`（`portal/src/display-projection.js`，来源见文件头）提供（#95 闭环），自研只剩锚点元数据映射；删除 PR① 的内容匹配用于 `:input:` 行的分支（改 `meta.dedupKey` 精确映射） | 根 `npm test`（0 失败）、前端 `vue-tsc` + vitest（272 项）；真机全库等价性由主 agent 复验 |
| **②b-B1 文本读取点改源（已完成，`feat-261008-12b-reread-source`）** | `messages.content` 的 **6 个读取点已改源（B1）**：全部改从 transcript 投影取文本（共享模块 `portal/src/session-text.js`，内部复用 `session-view.js` 的 `projectSessionMessages`/`recordForProjection` 口径，不另写一份投影）——① AI 改名上下文、② 自动标题降级链首条、③ 话题漂移最新一条、④ claim ticket 的 `task`（按 `<sessionId>:input:<messageId>` 单行精确命中，`attachments` 仍取 `messages`）、⑤ issue #69 历史上行（锚点集合/排除/预算截断不变，只有正文改源）、⑥ 终态幂等比较的 `stored.final_text`。**本单不停写内容**（行为保持型）：`messages.content` 照旧写入，仅当投影对该锚点无证据时才 legacy 回退该列（迁移 0015 之前的行；legacy-only，不用于新会话） | 根 `npm test`（0 失败，基线 679 项全绿 + 新增 16 项）、前端 `vue-tsc` + vitest（272 项）；每个读取点至少 1 个「正文来自 transcript」断言，② 另含「输入行取不到时的回退顺序」用例 |
| **②b-B2 停写内容（已完成，`feat-261008-12d-stop-write`）** | **`messages` 降级为纯锚点行**：仅剩的两个 `messages.content` 写入点（POST 用户行 / 终态 assistant 行）改写空串——用户输入的文本真相已由契约① 的 `appendUserTurn` 落树，终态答复由引擎写 transcript。assistant 行的「有终态文本才建行」前置条件**不变**（它决定要不要产生一条锚点），只是不再携带正文；`content` 列仍是 `text NOT NULL`（**baseline `schema.sql` 冻结、不改 DDL**）。**legacy 兜底保留**（新行 content 为空串 → 投影恒有证据 → 不会触发；兜底只对迁移 0015 之前的老行有意义）。`POST .../messages` 的 202 响应体 `message.content` 改为**回显请求正文**（不再从 `messages` 读回），否则前端 `send()` 渲染的用户气泡会变空。前瞻约束：**`synthetic = true` 的宿主注入行（judge/wrapup）必须仍写正文**（它在 transcript 里没有对应轮次，读侧 `session-view.js` 的 `anchor.synthetic === true` 分支与 `session-text.js` 的 `CASE WHEN synthetic THEN content END` 取的就是锚点自身文本）；当前全库无此类写入点，已用构造用例钉住（`session-text.test.js` / `session-view.test.js`） | 根 `npm test`（0 失败，基线 695 项→698 项）、前端 `vue-tsc` + vitest（272 项）；两个写入点各有「落库 content = 空串」断言，读路径既有投影/DTO 用例全绿；真机 `wp3a`/`wp3b`/`wp5` 由主 agent 复验 |
| **②c 残留数据收敛（待做）** | 把 0015 之前的残留行补齐到 transcript 证据，再收敛/退役 `session-text.js` 的 legacy 兜底分支（B2 只停写、**不删兜底**：删了老会话就地丢正文） | 根 `npm test`、前端两项、e2e |
| **③退役文本注入（已完成，`feat-261008-13-retire-history-injection`）** | **整链删除，不是收窄兜底**：claim ticket 的 `run.history` 字段、`tryClaim` 的历史查询与 `HISTORY_DEFAULTS`/`normalizeHistoryBudget`/`truncateHistory`、`session-text.js` 的 `fetchConversationTurns`（原第 ⑤ 个文本读取点）、`portal/src/config.js` 的 `historyMaxMessages`/`historyMaxBytes`（env `STATION_HISTORY_MAX_MESSAGES`/`STATION_HISTORY_MAX_BYTES` 一并下线，见 `docs/env.md`）、`RUN_START.history` 与 `history_count` 日志、`runner/lib/history.js`（`mapHistoryToInitialMessages`）全部退役。**定稿口径：会话上下文唯一来源 = transcript resume；空本子靠 ticket 的 `task`（引擎 round 0 种子）——引擎两个分支都永不传 `initialMessages`**（对齐上游 CLI `repl.js` 的 `...(resume ? {} : { initialUserMessage })`）。保留 `run.task`：空本子路径仍需要它，且它是 notes/标题的输入（`resolveFirstUserContent` 随之只取 `task`）。理由：写侧输入已在 POST 事务内由 `appendUserTurn` 落树（PR②a）、读侧正文真相 = transcript（PR②b），注入已成死重；且它正是 thinking 模型被上游拒的肇因（`reasoning_content must be passed back`，`deploy/migrations/0007` 头部实证） | 根 `npm test`（0 失败，691 项：690 通过 1 跳过；注入用例删除、新增 resume/空本子种子回归）、前端 `vue-tsc` + vitest（272 项）；`wp3b`/`wp5`/`wp6` e2e 与 FDE 镜像重建由主 agent 真机复验 |

> **过渡兜底、回填决策与实测依据**：PR① 过渡兜底曾命中 30 次。真机全库检查发现 64 个会话中仅 2 个有 `:input:<messageId>` 行；抽查会话 `d86dda63-fc52-481c-9994-65ff29cb5eee` 的用户文本在整份 transcript 的 `record::text` 检索为 0 命中。原因是旧 POST 写路径只写 `messages`，未写 transcript。选择迁移 0015 回填而非删除旧会话，以保留历史数据并让旧会话继续渲染；回填只 INSERT、可幂等重放，随后删除投影兜底，缺证据内容留空。

### `messages` 列语义（P3 PR②b B2 定稿：`messages` = 纯锚点行）

| 列 | B2 后的语义 |
|---|---|
| `seq` / `attachments` / `run_id` / `synthetic` / `created_at` | **`messages` 独占的 UI 元数据**（引擎没有「消息行」概念：seq 由 `chat_sessions.last_seq` 分配、`run_id` 是本平台外键）——永远从这里取 |
| `content` | **只有两类行有意义**：① `synthetic = true` 的宿主注入行（judge/wrapup，transcript 里无对应轮次，正文只能落在本列）；② **legacy 数据**（迁移 0015 / B2 之前入档、正文仍留在本列的老行，仅由 `session-text.js` 的 legacy 兜底读）。**B2 之后的新行恒为空串**（列是 `text NOT NULL`，故写 `''` 而非 NULL，不改 DDL） |

两个写入点（`portal/src/sessions.js` 用户行、`portal/src/internal.js` 终态 assistant 行）均写 `''`；读侧（`session-view.js` 对话流 DTO + `session-text.js` 的 5 个文本读取点——原 6 个中的「claim 历史下行」已随 **PR③** 退役）一律从 transcript 官方投影取文。**读侧不得往 `content` 加新的兜底读**（除上表两类行）；新行的投影无证据时按契约④ 留空。

### 已裁决（UI 轮号口径，2026-10-08）

**默认不显示每轮轮号**（issue #190 裁决）。核实结论：对话流 DTO **从未带 `round` 字段**、前端也从未渲染轮号（用户看到的横条是 judge/停止提示）；行业（ChatGPT/Claude/Cursor/Cline/pi web）同样不标轮号。

口径澄清：**轮 ≠ 工具调用次数**——轮 = 模型被调用一次（think→act 往返），一轮内可调 0 个或多个工具（真机实测一轮最多 49 个工具调用）。轮是**诊断量**（真机 58 个 run 中 7 个以 `max_rounds_cap` 收尾），不是进度条。

轮号只保留在**有信息量的位置**：① 折叠横幅的**范围**（`已压缩第 r1–r2 轮`，DTO 的 `folded.foldedRoundRange`，#189）；② run 摘要（按需）；③ 调试开关（按需）。「该不该新开会话」的真实需求转 **#197**（消息数 + 已压缩次数 + 提示；已压缩 = 引擎在丢早期细节的真信号）。

### 已裁决（折叠呈现三件，#816 第③⑥步）

数据源是 `session.folds[]`（会话级、**恒在**、不受 `messages` 窗口限制；契约见 `docs/api/portal.md` 的 `session.folds[]` 一节）；
读侧收窄与派生全收在 `portal/frontend/src/lib/foldIndex.ts`（纯函数 + spec，模板只塞插值）。呈现三件各一句：

- **常驻条**：在消息流**上方、滚动容器之外**（所以不随滚动消失），一行 `已折叠 N 轮 · <最新一条的 headline>`，
  `N` = 最新折叠的 `to`；`folds === []` 时一个字节都不出，点击切换展开面板。
- **展开面板**：紧贴常驻条下方，逐条列**全部**折叠，一行 = `范围 · headline（与范围不同才给）· 工具足迹（· 摘要被夹断）`。
- **右侧竖串**：36px、与消息流同一行、**不参与滚动**（容器 `relative` + 节点绝对定位），一个折叠一个点、
  最新那条实心；hover 出卡（纯 CSS，不跟随鼠标），点节点 = 打开面板并滚到那一行；`<768px` 直接隐藏，不另做抽屉。

三条口径（实现不许简化）：

1. **竖串只画折叠，不画轮点**——轮是诊断量不是进度条（上一节已裁决），把轮点画上去就是把「跑了多少轮」重新当成进度条读。
2. 节点位置是 `topPct = to / max(lastRound, maxTo) × 100`（钳到 0–100、保留 1 位小数）的**纯数学**，
   **没有任何 DOM 测量**（不许 `ResizeObserver` / `getBoundingClientRect` / 滚动同步）：竖串与消息流的**高度**之间
   没有契约关系，量来的高度只会随字体与窗口抖，而 `to / 总轮数` 是后端给的事实。`lastRound` 前端目前只能取
   `session.compaction.lastRound`（对话流 DTO 从不带 `round`，`round_start` 只在实时与历史回放里可见），
   拿不到就退化成「最后一条折叠落在 100%」——**这是有意降级，不是 bug**。
3. **`origin=mechanical` 的折不显示 title**：实测它的 title 就是把范围又念一遍的模板句
   （`早期第 1–6 轮（共 6 轮）已折叠。工具足迹：…`），摆上常驻条只是把同一个范围念第三遍 ⇒ 一律退回范围。
   `semantic`（以及 `origin` 缺席的旧数据）用 title，但先剥前导 markdown 标题符号与首尾空白，剥完不足 6 字
   或只剩 `#`/空白也退回范围（实测样本 `## 阶段` 即属此类，**退回是预期行为**）。

第④步（点竖串节点跳到消息流里的对应位置）**本步不做**：现在只做到「打开面板并滚到那一行」。

**展开原文的正文 = 主对话同款气泡（#816 第④步b）**：`portal/frontend/src/components/MessageBubble.vue` 是消息气泡
**唯一**的渲染本体（类名 / 时刻 / markdown 路径都只有一份），**流**与**折叠「查看原文」**共用它 ⇒ 展开原文看到的
就是主对话那只 `.msg.<role>` 气泡，**不是**「角色标签 + 一段文本块」（旧的 `folded-original-role` 就此退役）。
理由回到契约 ③：**历史呈现的永远是未折叠原文**，折叠只作用于**模型上下文**，不改变历史呈现——同一份字节
在两个位置就该长同一张脸。`reasoning` 与工具行仍是纯文本（#389：命令行/独白里 `*` `_` 遍地，不格式化）。

---

## 7. 红线与验收口径

- 红线：会话内容只走 IPC 内存、不进日志（对齐 #38 models 纪律）；引擎包改动只经上游 issue，station 不 fork 引擎
- token 预算：交给引擎 compaction 语义，宿主不再手动截断字节（#70 的截断保留为兜底）
- 验收（P2 后）：同 session 第 N 轮，模型能引用第 N-1 轮的**工具调用级细节**（如「刚写的 server.js 用了 4008 端口」），而非文本复述；执行崩溃恢复不丢会话；UI 轮号口径**已裁决：默认不显示**（#190，详见 §6 末「已裁决」）
