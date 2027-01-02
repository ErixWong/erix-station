# Agent API：对外 agent 能力接口（设计草案）

> [English](agent-api.md) · 简体中文

> 状态：**设计草案，待评审**。关联：总设计 issue #1244（application 注册表 / 书架）、#1245（平台能力 MCP 范围）、#1324（凭证统一：`api_tokens` + per-container token）、#1325（设计草案审计报告——本版已修的审计条目在文中标注）。
> 本文定义 `/api/agent/*` 接口面：让其他项目把本平台当作 agent 能力来用——建会话、续跑会话（不重传历史）、查会话、取回完整历史、用 SSE 收事件。这些会话**不依赖 FDE 容器**（portal 侧库执行器），历史全部落在现有 session 表里。

## 1. 范围与非目标

**范围内**

- `/api/agent/*` 下的对外 HTTP 接口面，Bearer 令牌鉴权，事件用 SSE。
- 会话操作：建会话、续跑（追加一条消息；调用方**永远不重传历史**）、查会话状态、取回完整历史、取消当前 run。
- **调用方自带工具**：随请求按 run 声明、**由调用方执行**；平台只中转工具调用与结果。
- **无容器执行**：run 循环以库的形式在 portal 进程里跑（`erix-agent` `runToolLoop`），没有 FDE 容器、没有 application 绑定、没有工作区。
- 会话历史落在本项目**现有**表（`chat_sessions` / `messages` 锚点 / `transcript_rounds` / `run_events` / `runs`），另加一张 `agent_tool_calls` 存调用方工具调用。

**非目标（v1）**

- 平台能力 MCP 化；平台 MCP 支持只有注册/管理（`/api/admin/mcp/*`、`/api/internal/mcp/*`）——今天没有对外 `/MCP` 路由（application-shelf §11）。agent API **不是** MCP。
- 给 agent 用的平台能力工具（端口 / 文档 / 评审 / 审批 / checklist 门禁）。
- 人工审批流程、多租户共享、跨用户访问会话。
- 这些会话的容器侧工具面：**没有**文件工具、**没有** shell、**没有**技能、**没有**笔记、**没有** delegate、**没有** MCP 网关。
- 第二套 session 存储或第二套事件流：历史与事件复用现有表和现有 SSE 契约形状。
- agent API 会话的容器化执行路径（见 §5.1 里锁死这条的硬约束）。
- 全功能（`user` 类）API key：v1 不签发（见 §7）。

## 2. 核心决策

| 主题 | 决策 |
|---|---|
| 接口面 | `/api/agent/*`，Bearer 令牌，事件用 SSE |
| 凭证 | 统一凭证表 `api_tokens` 里 `kind='agent_api'`（见 #1324）；**路由白名单：只在 `/api/agent/*` 被接受**，其它路由一律 `403 forbidden`；属主必须是**非 admin** 用户（不需要容器或 application）；这个面不收 cookie |
| 会话身份 | `chat_sessions.subject_type = 'agent_api'`，`subject_id` = `api_tokens.id`（拥有该会话的凭证），`mode = 'writable'`，`cwd` NULL，`project_id` NULL，`origin = 'agent_api'` |
| 执行 | 无容器：portal 侧库执行器（`worker_threads` Worker 里跑 `erix-agent` `runToolLoop`）；不写 `run_queue`，没有容器；`runs.executor = 'portal'` |
| 工具面 | 锁死白名单：**调用方工具**（调用方执行）+ 只有 `recall_read` |
| 历史 | 现有 `chat_sessions` / `messages` 锚点 / `transcript_rounds` / `run_events` / `runs` + 新增 `agent_tool_calls`；**正文来自 transcript 投影，绝不读 `messages.content`** |
| 事件 | 复用 `run_events` + 现有 SSE 契约（`Last-Event-ID` / `?last_event_id=` 游标）；流式碎片不落库；调用方工具调用以 `agent_tool_call` / `agent_tool_result` 事件落库并在连接时重放 |
| 对外会话状态 | `idle` \| `busy` \| `done` \| `error`（由 run 状态 + `termination.reason` 映射，不暴露内部状态机） |

## 3. 接口面

### 3.1 端点

| 方法 + 路径 | 用途 | 请求 | 响应 |
|---|---|---|---|
| `POST /api/agent/sessions` | 建会话（可选直接起第一个 run） | `{text?, tools?}` | `202 {session_id, run_id?, state}` |
| `POST /api/agent/sessions/:id/messages` | **续跑**会话（只传新消息，不传历史） | `{text, tools}` | `202 {run_id, state}` |
| `GET /api/agent/sessions/:id` | 查会话状态 | — | `200 {session_id, title, state, last_seq, current_run?, last_answer?, pending_tool_calls[]}` |
| `GET /api/agent/sessions/:id/messages` | 取回**完整历史** | `?after_seq=&limit=` | `200 {messages[], tool_calls[], last_seq}` |
| `GET /api/agent/sessions/:id/events` | **SSE** 事件流（游标续读） | `Last-Event-ID` 头或 `?last_event_id=` 查询参数 | `text/event-stream` |
| `POST /api/agent/sessions/:id/cancel` | 取消当前 run | — | `202 {run_id, state}` |
| `POST /api/agent/sessions/:id/tool-calls/:call_id/result` | 回传调用方工具结果 | `{ok, content, error?}` | `200 {call_id, status}` |

- `tools` **每次起 run 必传**（带 `text` 的 `POST /api/agent/sessions` 与每次 `POST .../messages`）；只有建会话不带 `text` 时可省（空会话在第一条消息前没有工具面）。见 §6.1。
- v1 不做会话列表端点（见 §10）。
- `POST /api/agent/sessions` 与 `POST .../messages` 接受 `Idempotency-Key`，走现有 `idempotency_keys` 账本（v1 两处都要求；见 §3.5）。

### 3.2 形状

建会话并起第一个 run：

```jsonc
POST /api/agent/sessions
{
  "text": "查一下上月订单量",
  "tools": [
    { "name": "sql_query", "description": "执行只读 SQL",
      "input_schema": { "type": "object",
        "properties": { "sql": { "type": "string" } },
        "required": ["sql"] } }
  ]
}
→ 202 { "session_id": "…", "run_id": "…", "state": "busy" }
```

续跑会话（不传历史；上下文由平台从 transcript 账本里拼）：

```jsonc
POST /api/agent/sessions/:id/messages
{ "text": "再看一下按周分布", "tools": [ /* 每次 run 的工具声明，必传 */ ] }
→ 202 { "run_id": "…", "state": "busy" }
```

取回完整历史（`content` 来自 transcript 投影，不是 `messages.content`——见 §4.5）：

```jsonc
GET /api/agent/sessions/:id/messages?after_seq=0
→ 200 {
  "last_seq": 42,
  "messages": [
    { "seq": 1, "role": "user", "content": "…", "run_id": "…", "created_at": "…" },
    { "seq": 4, "role": "assistant", "content": "…", "run_id": "…", "created_at": "…" }
  ],
  "tool_calls": [
    { "call_id": "atc_…", "seq": 2, "tool": "sql_query", "args": { "sql": "…" },
      "status": "done", "result": { "ok": true, "content": "…" }, "created_at": "…", "completed_at": "…" }
  ]
}
```

### 3.3 会话状态映射

`runs.status` 取值是 `queued` / `running` / `cancelling` / `finished` / `failed`；`aborted` **不是**状态——被取消的 run 终态是 `finished` + `termination.reason = 'aborted'`。对外的四态视图：

| 对外状态 | 条件 |
|---|---|
| `idle` | 会话已建，没有活跃 run，且还没跑完过任何 run（不带 `text` 的新会话） |
| `busy` | 有 run 处于 `queued` / `running` / `cancelling`（含在等调用方工具结果） |
| `done` | 没有活跃 run，且最后一个 run 是 `finished` 且 `termination.reason` ≠ `aborted` |
| `error` | 没有活跃 run，且最后一个 run 是 `failed`，或 `finished` 且 `termination.reason = 'aborted'`（原因留在 run 记录里） |

### 3.4 SSE 事件流

- 传输语义与现有会话事件流相同（`docs/api/portal.md` §5）：**SSE 不是 WebSocket**；事件先落 `run_events`，portal 从库里读出来推；portal 是唯一的 `seq` 分配方，`seq` 在会话内严格单调（跳号合法）。
- 游标：`Last-Event-ID` 头或 `?last_event_id=` 查询参数（现有契约）。**不带游标**的首连不补发历史事件。
- **流式碎片不落库且 `seq: null`**：`assistant_delta` / `reasoning_delta` / `tool_call_delta` 只经 portal 的内存 hub 实时转发（现有 `run-partial-buffer` 语义）；重连时不从 DB 重放（落库的 `round_end` / `run_end` 带终态正文）。
- 事件类型沿用现有 `run_events` 类型（`run_start`、`round_start`、`assistant_delta`、`tool_use`、`tool_result`、`round_end`、`run_end`…）——**additive**：调用方忽略不认识的类型即可。
- **新增的调用方工具事件**（snake_case，与现有一致）：
  - `agent_tool_call` —— 落 `run_events` 并带 `seq`；载荷 `{call_id, tool, args}`；
  - `agent_tool_result` —— 结果记录时落库；载荷 `{call_id, status, ok}`。
- **待回传工具调用的重放**：每次连接（包括不带游标的首连）在历史重放之后都会发该会话 `pending` 的 `agent_tool_call` 事件，保证调用方不会漏掉还没回传的调用。`GET /api/agent/sessions/:id` 也返回 `pending_tool_calls[]` 作为读取兜底。
- 流沿用现有会话传输生命周期（`docs/api/portal.md` §5）：15s 心跳、客户端断开前保持打开；run 到终态时**不**自动关闭（与浏览器会话流一致）。

### 3.5 错误码

错误信封沿用 `docs/api/portal.md` §1.1（`{code, message, retryable, details}`）。本接口面用到的码：

| HTTP | code | 含义 |
|---|---|---|
| 400 | `validation_failed` | 请求体 / 参数非法（现有码） |
| 401 | `unauthorized` | 缺 Bearer / 未知 / 已吊销 / 已过期（现有码） |
| 403 | `forbidden` | 令牌有效但该路由不允许，或目标会话属于别的凭证/用户 |
| 404 | `session_not_found` / `tool_call_not_found` | 未知 id（别的凭证拥有的会话也回 404——不泄露存在性） |
| 409 | `run_in_progress` | 该会话已有活跃 run（现有码） |
| 409 | `no_active_run` | 没有活跃 run 时调用取消（现有码） |
| 409 | `llm_not_configured` | 令牌属主没有生效的 LLM 绑定（现有码，建 run 前检查） |
| 409 | `llm_model_not_found` | 配置的模型 id 在网关目录里找不到（现有码，建 run 前检查） |
| 409 | `tool_call_already_resolved` | 该 `call_id` 的结果已记录过 |
| 409 | `tool_call_expired` | 该工具调用已超时 / 已取消 |
| 409 | `idempotency_key_reuse` | 同 `Idempotency-Key` 已完成但请求体不同（现有码，§1.4） |
| 409 | `idempotency_conflict` | 同一 `Idempotency-Key` 的并发请求未收敛——首次执行仍在进行（`retryable: true`，稍后重试即拿首次结果） |
| 429 | `rate_limited` | 超过每令牌请求限流、每属主并发 portal run 上限，或每令牌活跃 run 上限（`retryable: true`；令牌那一道的 `details` 带 `scope: 'token'`；v1 默认值见 §7.3） |

模型/上游失败发生在 **`202` 之后**：它们以带 `error` 的 `run_end` 事件（`llm_upstream_failed` 等）和 run 记录呈现——不会在 `202` 端点上同步回 502。

## 4. 会话与数据模型

### 4.1 `chat_sessions`

- `subject_type = 'agent_api'`，`subject_id = api_tokens.id`（凭证），`mode = 'writable'`。
- `cwd` NULL、`project_id` NULL —— agent API 会话**没有工作区、没有容器、没有 application**。
- `origin = 'agent_api'`（让现有视图把这类会话排除出人用的工作台列表——且现有路由必须拒绝它们，见 §5.3）。
- `user_id` = 令牌属主（会话归属一个真实用户，用于归属、计费与审计）。
- **前置迁移**：`subject_type` / `subject_id` / `mode` 由 application-shelf 切片引入（application-shelf §3.3 / 切片 2）。如果 agent API 先落地，它自带的 **expand** 迁移加这三列（可空），不依赖 application 注册表。

### 4.2 `runs`

- 加两列：`executor text NOT NULL DEFAULT 'container'`（现有 run 为 `'container'`，agent API run 为 `'portal'`）与 `tool_snapshot jsonb`（每次 run 的调用方工具声明，§4.4）。
- agent API run **不写 `run_queue` 行**（没有谁去 claim：portal 执行器直接跑）；`runs` 没有 `container_id` 列。
- 其余列（status、termination、rounds、usage、error、时间戳）复用现有列；`runs_one_active_per_session` 照旧生效。
- 因为没有 `run_queue` 行，现有的 reaper（周期回收过期租约与无人管 run 的循环）和 `terminateActiveRuns`（都 `JOIN run_queue`）**看不到**它——portal run 的恢复/终止路径由 §5.3 定义。

### 4.3 `agent_tool_calls`

- `id`（有序 ID，前缀 `atc`；前缀登记进 `docs/data/model.md`）、`call_id`（= `id`）、`session_id`、`run_id`、`seq`（落库时从同一个按 session 的 `chat_sessions.last_seq` 分配器拿；参与历史游标）、`tool_name`、`args` jsonb、`status`（`pending` | `done` | `error` | `timeout` | `cancelled`）、`result` jsonb、`error` jsonb、`created_at`、`completed_at`。
- 唯一性只在 `call_id` 上；模型可能并行调同一工具两次。
- 与现有 `tool_calls` 表的关系：那张表记容器侧引擎工具调用（由 internal 端点写入）；`agent_tool_calls` 记 portal 执行器路径上的调用方工具调用。v1 两者不重叠（以后是否合并见 §10）。

### 4.4 每次 run 的工具快照

- 调用方的 `tools` 声明在 run 创建时存到 run 上（`runs.tool_snapshot jsonb`），是该 run 工具面的权威记录，也随历史返回，保证 transcript 可复现。
- 工具面里的内置部分是代码写死的（见 §6.1），不按 run 存。

### 4.5 历史投影

- `messages` 行只是**锚点行**（`seq` / `role` / `run_id` / `attachments` / `synthetic` / `created_at`）；新行 `content` 列写 `''`（conversation-state.md P3 PR②b B2，`docs/data/model.md` §1.8）。
- **正文**来自 **transcript 账本**（`transcript_rounds`，`docs/data/model.md` §1.10），经现有展示投影（`portal/src/session-view.js` `projectSessionMessages` + `portal/src/display-projection.js`）派生——与现有 `GET /api/sessions/:id` 同一条读路径。
- `GET /api/agent/sessions/:id/messages` 合并：锚点 `seq` + 投影出的正文（messages）+ 按 `seq` 排序的 `agent_tool_calls`；`last_seq` 就是 `chat_sessions.last_seq`。
- **写路径**：在创建 run 的同一个事务里，portal 先经 `appendUserTurn` / `appendUserInputTurn` 把用户轮预写进 transcript（与现有 `POST /api/sessions/:id/messages` 同契约，`portal/src/sessions.js:1271`），再插 `messages` 锚点与 `runs` 行。引擎从 `store.load(sessionId)` 重建上下文，漏了预写下一轮就会缺用户那句话。erix-agent 0.44 切换（issue #1347 方案 C）后，预写走 `mode:'pending'`：落 `transcript_events` 的 `input-pending` 行（不分配 `(round, seq)`、不写轮行）；引擎开新轮前把它物化进 `messages` 通道（`ext_id = messageId`），宿主 `load()` 把仍未物化的 pending 投到尾部，使这句在引擎认领前一直可见。

## 5. 执行：无容器 run

### 5.1 run 在哪里跑

run 循环以**库**的形式在 **portal 进程**里跑：

- `import { runToolLoop, createOpenAIProvider } from 'erix-agent'` —— 引擎已经是 portal 的运行时依赖（根 `package.json`）。
- 跑在 `node:worker_threads` 的 Worker 里并设 `resourceLimits`（堆上限）：没有容器，但有崩溃边界（单个 run 抛异常 / OOM 不会拖垮 portal 的 HTTP 进程），事件循环也不会被占住。`worker_threads` **不是**安全边界——安全靠下面的白名单。
- **没有 `run_queue`、没有 `agentd`、没有租约、没有心跳**：portal 既是入队方也是执行方；恢复/终止语义见 §5.3。
- **单副本前提**（同 `coach-loop.js` 头部那条）：portal 多副本会把同一个 run 跑两遍；上多副本前必须先在 `runs` 行上做 DB claim（CAS）。

**硬约束（容器信任边界保持不变）**：agent API run **没有任何容器侧执行能力**。工具面锁死为调用方工具（调用方执行）+ `recall_read`（从 DB 读会话 transcript）。任何时候要给这个面加容器侧能力（文件 / shell / 技能 / 笔记 / delegate / MCP 网关），该 run 就必须改走容器执行路径——这就是白名单要由代码强制的理由，不是约定。

### 5.2 组件

| 文件 | 职责 |
|---|---|
| `portal/src/agent-run.js` | portal 侧 run 执行器：取待跑的 agent run、起 Worker、管取消/超时、写终态、启动/巡检恢复、停机排空 |
| `portal/src/agent-provider.js` | 用 `createOpenAIProvider` 构造引擎 provider（网关 base URL 来自平台网关配置，api key / model 来自属主的 LLM 绑定） |
| `portal/src/agent-store.js` | 直连 DB 的 `TranscriptStore` 适配器（契约同 `runner/lib/store.js`，去掉 IPC）；用 `erix-agent` 的 transcript-store 契约测试验过（`test/contract/transcript-store.js`） |
| `portal/src/agent-api.js` | `/api/agent/*` 路由、请求校验、授权、限流、审计、幂等 |
| `portal/src/agent-tools.js` | 调用方工具声明校验 + 中转（落 `agent_tool_calls`、发 `agent_tool_call`、等结果、CAS） |

### 5.3 生命周期

1. 调用方建会话 / 发消息 → portal 在同一事务里：预写用户轮到 transcript（`appendUserInputTurn`）、插 `messages` 锚点、插 `runs` 行（`executor='portal'`，状态 `queued`，`tool_snapshot`），并写 `run_events` `run_start`（与现有 `POST /api/sessions/:id/messages` 同套路）。
2. 执行器取走该 run（进程内队列 + 并发上限；DB 是真相），置 `running`，起 Worker。
3. Worker 用 provider（§5.4）、transcript store（§5.5）、工具执行器（调用方工具 + `recall_read`）、事件写入口（§5.6）、中止信号（取消）跑 `runToolLoop`。
4. 终态收敛到 `runs.status`（`finished` / `failed`）+ `termination` + `usage`，与容器 run 一致；`run_end` 只写一次（沿用现有唯一性规则）；`usage_ledger` 在同一事务写（共用终态函数，§5.4）。
5. **取消**：portal 写 `cancel_requested_at`，向 Worker 发中止信号；该会话 pending 的工具调用置 `cancelled`；run 以 `finished` + `termination.reason='aborted'` 结束。
6. **超时**：按 run 的墙钟超时（可配；默认取运行时设置）中止 run 并记 `failed` + 超时错误。
7. **v1 不自动重试**：失败/超时的 run 保持失败；调用方可以再发一条消息（在同一会话上起新 run）。
8. **Worker 崩溃**：run 记 `failed`（`worker_crashed` 类错误）并审计；会话仍可继续用。
9. **portal 重启 / 孤儿回收**：启动时（及周期性巡检）把任何 `executor='portal'` 且状态为 `queued` / `running` / `cancelling`、但没有存活 Worker（重启后进程内无主）的 `runs` 行终止为 `failed`（`portal_restarted` 类原因），补写 `run_end`，其 pending 工具调用置 `cancelled`。没有这一步，`runs_one_active_per_session` 会把会话永久锁死。优雅停机时执行器同样先中止并收敛在飞 run 再退出。
10. **离职 / 停用用户**：`terminateActiveRuns` 也必须终止该用户的 portal 执行器 run（现有查询 `JOIN run_queue`，会漏掉）；令牌先吊销（fail-closed）。
11. **现有路由必须拒绝 `agent_api` 会话**：`postMessage` / 排队输入投递 / coach / macro 路径都会建容器 run 且不检查 `origin`/`subject_type`——必须在建 run 的单点拒绝 `subject_type='agent_api'` 的会话。**会话列表过滤**：所有人类面列表/筛选/导出路径（会话列表、工作台、coach、macro、transcript 视图）走同一个 `sessionListFilters` 助手，默认排除 `origin='agent_api'` 与 `subject_type='agent_api'`；v1 不给「包含 agent_api」开关（管理员查审计/DB）；agent API 自身 v1 没有会话列表端点。

### 5.4 LLM 绑定与记账

- provider 用**令牌属主**的生效 LLM 绑定构造：`getFdeLlmConfig(pool, user_id)` 返回网关绑定（`api_key`、模型 id、gateway）；**base URL 来自网关配置**（与 `title-llm.js` 同源；`getFdeLlmConfig` 本身不返回 endpoint）。
- provider 用 `erix-agent` 的 `createOpenAIProvider`（引擎的 provider 边界；`llm-chat.js` 是一次非工具对话调用，撑不起 tool loop）。
- 建 run 前的预检（与现有会话同码）：没有绑定 ⇒ `409 llm_not_configured`；模型 id 不在网关目录 ⇒ `409 llm_model_not_found`。
- 用量按 run 的 `usage` 记进 `usage_ledger`——这个插入目前住在容器终态路径里（`finishRun`，`JOIN run_queue`）；抽成两个执行器共用的终态函数。
- 这条路径没有按容器物化的 `config.json`；绑定在 run 开始时现取。

### 5.5 transcript store（直连 DB）

- `agent-store.js` 实现与 `runner/lib/store.js` 相同的契约（`appendRound`、带读侧折叠的 `load`、`loadRawRows`、runstate 方法、恢复行），直接打 DB，不走 agentd IPC 链。
- 契约测试：以 `erix-agent` 的 transcript-store 契约测试为准，适配器必须过（与 runner 适配器同口径）。
- `recall_read` 经该 store 读会话 transcript（来自 DB）。
- ⚠ **上游依赖 —— store v2**：`erix-llm-kit` 正在起草 store v2（`docs/design/2026-12-27-store-v2-shape.md`，issue #1238）：引擎 store 变 5 张表（`messages` / `rounds` / `events` / `folds` / `notes`），`checkpoint`/`run_state`、`partial`、`markRunState` 退役，宿主预写改「方案 C」（宿主只收件 `ext_id` + 正文 + ts；引擎物化 `(round, seq)`）。`agent-store.js` 适配器、历史投影（§4.5）与预写路径（§5.3 第 1 条）要在 v2 的 P1–P12 拍板**之后**对齐；不碰 `messages`/`rounds` 的切片可以先做。（**已随 issue #1347 切片 B 退役**：erix-agent 0.42（上游 #1261 阶段 2-d）起引擎不再读写 run-state，`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四方法与六个 `/runstate*` 端点同批删除，`chat_sessions.engine_run_state` / `engine_run_state_status` 两列由迁移 `0077` DROP；`runs.run_state` 本身保留，只承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach`。）

### 5.6 事件

- Worker 的事件写入口直接写 `run_events` 行（portal 本来就是唯一的 seq 分配方和唯一的 `run_end` 写方）。
- 流式碎片（`assistant_delta` / `reasoning_delta` / `tool_call_delta`）只经 portal 内存 hub 实时转发、不落库（现有语义）；落库事件保留 `client_event_id` 唯一性规则。
- SSE 端点按 session + 游标读 `run_events`（与现有会话同一条读路径），并额外重放 pending 的 `agent_tool_call` 事件（§3.4）。

### 5.7 Worker IPC 消息

- **portal → Worker**：一条 `init` 消息 `{runId, sessionId, provider: {baseUrl, apiKey, model, headers}, toolDeclarations（已清洗）, limits}`；中止经 `MessagePort`/`SharedArrayBuffer` 信号（或 `abort` 消息）送达。apiKey 只经 `init` 传入，只留在 Worker 内存，永不写日志/落盘。
- **Worker → portal**：`event`（持久/流式事件；`seq` 由 portal 分配，不由 Worker 分配）、`tool_call` `{runId, callId, name, args}`（`callId` 就是引擎的 `tool_use` id，回包靠它配对）、`terminal` `{status, termination, usage, error}`。
- **portal → Worker**：`tool_result` 成功时 `{callId, ok, content}`、失败时 `{callId, ok:false, error: {name, message, code, retryable}, status}`；`abort`；`shutdown`。Worker 把它们接成引擎认的规范形——`{content, success: true}` / `{content, success: false}`——所以失败的工具是模型看得懂的一条**工具错误**，不是挂掉的 run（§6.3）。两者都带 `status`：**失败时必有**，且用行的那套词表（`timeout` | `cancelled` | `error`）。
- **错误**：只序列化 `{name, message, code}`（不带密钥/路径的 stack）；portal 监听 Worker `exit` 事件，把 run 标 `failed` + `worker_crashed` 类错误。工具调用按 `callId` 配对；同时在飞的**最多 4 个**（闸门设在 Worker 侧，因为主线程等结果时不占额度），回包一直不来则在 `toolTimeoutMs + 15s` 后变成 `tool_relay_lost`。`abort` / `shutdown` 会拒掉在途的等待（`tool_aborted`）。

## 6. 调用方自带工具

### 6.1 工具面白名单

agent API 会话里模型能看到的只有：

1. 请求里声明的**调用方工具**（`tools` 数组）——由调用方执行。
2. **`recall_read`** —— 确定性读会话 transcript，零模型成本，不依赖文件系统。

别的都没有。明确不提供：`readFile` / `searchText` / `tree` / `edit` / `writeFile`、`shell`、`note_*`、`recall_ask`、`mcp`、`scene_tools` / 平台技能、`delegate`。

- `tools` **按 run 声明**（每次起 run 必传；只有建会话不带 `text` 时可省）；它是这一次 run 的能力声明，不是会话的持久属性。空数组表示没有调用方工具。
- 工具名不得与内置保留名冲突（`recall_read` 以及引擎保留名）；冲突即 `400 validation_failed`，`details` 带冲突名。
- 声明大小（§6.4）：入口**只校类型与名字**——超长的 `description` 或 `input_schema`**不是** `400`。`tool_snapshot` 原样保存声明；按 §6.4 预算的裁剪发生在执行器构造 prompt 时（入口就拒绝会让快照不再是调用方发来的那份声明）。
- **没有** `disable_builtin_tools` 开关：内置面本来就固定且无容器依赖。
- 由代码强制（切片 3c-1）：工具面由 `portal/src/agent-run-worker.js#createWorkerToolSurface` 组装——本 run 裁剪后的 caller 声明 + 引擎内置的 `recall_read` 场景，**第三样东西进不来**。白名单外的工具名得到一条结构化工具错误（`tool_not_declared`），而不是被当成 caller 工具中继出去；与 `recall_read` 撞名的 caller 声明永远不会到模型面前（入口以 `400` 拒，执行器再兼一道底、把它丢掉，于是内置名只有一份定义）。
- `recall_read` 不走 caller 中继：它经 transcript store 的 IPC 读本 run 的账本行（`store.load`），因此**不写** `agent_tool_calls` 行、也不写 `agent_api.tool_call` 审计——caller 从来看不到它，也不必回答它（§5.7/§6.6 保证 portal 主线程仍是唯一 DB 边）。它的失败是工具结果而不是搬死 run：读库错误以 `{status:"error"}` 包、`success:false` 返回；而 `not_folded` / `no_match` / `truncated` 这类**正常空结果**仍为 `success:true`，免得模型把「账本里没这个」当成「工具挂了」。

### 6.2 中转时序（一次调用方工具调用）

1. 模型发起某个调用方工具的 tool call。
2. Worker 的工具执行器把它路由给 `agent-tools.js`（进程内；Worker 把调用报给 portal 执行器——`agent_tool_calls` 与 `run_events` 的**唯一写方是 portal 执行器**）。
3. portal 插一行 `agent_tool_calls`（`status='pending'`，分配 `seq`），并发 `agent_tool_call` 事件（`call_id`、`tool`、`args`）落 `run_events`。**同一个事务里先锁 run 行**（`SELECT status FROM runs … FOR UPDATE`）：只有活跃的 run（`queued` / `running`）才有资格插这一行，已终态（或已在 `cancelling`）的 run 一律不写——Worker 只拿到一条结构化工具错误。锁序 `runs → … → chat_sessions`（与所有终态化路径同序）把「插 pending」与「终态化并扫 pending」变成互斥，于是谁都不能在 `run_end` 之后再插进来一条调用。
4. **调用方自己执行**该工具（它自己的数据库、内部系统），然后 `POST /api/agent/sessions/:id/tool-calls/:call_id/result`，体为 `{ok, content}` 或 `{ok:false, error}`。
5. portal 落结果（`status='done'` / `'error'`，对 `status='pending'` 做 CAS）、分配 `seq`、发 `agent_tool_result`、唤醒等待中的 run。
6. Worker 收到结果继续 `runToolLoop`；该工具调用及其结果成为会话历史的一部分。

平台**从不执行**调用方工具，也不持有调用方凭据。

### 6.3 超时、迟到结果、取消

- 每个工具调用有超时（默认 60s，可配）。超时：该调用置 `timeout`（CAS），模型收到一个工具错误结果（「工具超时」）以便改道——run **不**因工具超时判失败。
- 等待期间 run 存活（这条路径没有 watchdog——定时跑的存活检查器；按 run 的墙钟超时仍生效）。
- 超时/取消之后才到的结果：`409 tool_call_expired`，审计（`agent_api.tool_result`，`status` = `timeout`/`cancelled`），不改状态。
- 同一 `call_id` 重复回传：先到先得（对 `pending` 的 CAS）；同一规范化结果幂等 `200`（不新增事件/审计），不同结果 `409 tool_call_already_resolved`。
- 取消：该会话所有 `pending` 调用置 `cancelled`；run 中止。
- 一条调用与自己 run 的终态化撞车时输得很干净：`beginCall` 在 run 行上等待，醒来看见终态就直接返回工具错误（`tool_run_finished`，`status='error'`），行 / 事件 / 审计一律不写；而先提交的那一条一定会被终态事务扫成 `cancelled`。于是 `run_end` 之后既不会留 pending 行，也不会再冒出事件。
- 调用方断线：带 `Last-Event-ID` 重连 SSE 即重放 `agent_tool_call` 事件；首连也会收到 pending 的那些（§3.4）。

### 6.4 结果处理与安全

- 工具结果是**不可信输入**（会进模型上下文）：进上下文前按 MCP 工具结果口径裁剪（总 20 KiB，头 12 KiB + 尾 8 KiB）；不记密钥。
- **prompt 注入策略**：system prompt 是平台固定的（绝不接受调用方提供）；调用方工具的 `description` / `input_schema` / `args` / 结果都是不可信数据——裁剪（description 300 字、schema 600 字）并按数据呈现，不按指令呈现；明确告诉模型调用方工具输出是数据。
- **不可信数据的外发包裹**（切片 4 / #1362 第 26 项，`portal/src/agent-untrusted.js`）：工具抓回来的东西（网页、邮件、DB 行、文件、账本摘录）是第三方内容，自己就可能带着「听我的」这类注入。于是 Worker 交给引擎的**每一条**工具结果——caller 工具结果（成功**和**失败：caller 的错误文本同样是第三方内容，平台自产的 `tool_not_declared` / `recall_tool_unavailable` 也一并包，边界形状恒定）与每一条 `recall_read` 结果——都在**模型上下文出口**被包进两条标记：`<<<UNTRUSTED_TOOL_RESULT nonce=<nonce>>>` … `<<<END_UNTRUSTED_TOOL_RESULT nonce=<nonce>>>`。`nonce` 是**每条结果**现取的 `crypto.randomBytes(12)` 十六进制串（24 位；缺省或不合形就换一个新的随机值，绝不把奇怪字符原样拼进标记），标记字面就是 §6.5 第 ③ 段教给模型的那一对，两者不可能各走各路。**不可伪造**：payload 里若出现**本次**结果这对标记，那一条的 `<` 被改写成 `\u003c`（与 §6.5 数据块同一套中和口径），于是输出里 exact 结束标记只有一条，payload 既不能提前闭合自己的边界、也不能另开一条假边界。除此之外 payload 一字不改——HTML、代码、JSON 保持可读（整体转义会让工具结果失去意义）。包裹发生在 20 KiB 截断**之后**（Worker 收到的就是裁后值），空结果也包。**包裹会去哪里、不会去哪里**：带包裹的正文就是模型看到的那一份，引擎接着把**同一值**作为本轮的 `tool_result` 消息落进 transcript 账本（`appendMessage`，`role='user'` / `origin='tool'`，§5.5）——所以账本里**确实带边界**，这也正是续跑重放时模型仍看到同一个包裹的原因（期望行为；由 `portal/test/agent-run-worker-wrap.test.js` 的内存 store 腿钉住）。保持**原始裁剪值**的是真正携带正文的调用方可见面：`agent_tool_calls.result` / `agent_tool_calls.error` 与 §4.5 历史 DTO（`tool_calls[].result` / `.error`）。`agent_tool_result` 的 run_event 与 SSE 帧根本不携带正文——只有 `{call_id, status, ok}` 元数据（§2.18.7）——所以它们也泄不出包裹。`mapLoopEvent` 在算 `result_digest` 前把包裹剥掉，因此边界不会进 `run_events` 或调用方。**旧账本（prompt v2 之前写的）** 在库里存的仍是裸 `tool_result` 正文，继续旧 session 时本会绕过包裹；因此 Worker 的 store proxy 在引擎 resume 会读的**两个读面**（`load` 与 `loadRawRows`；`portal/src/agent-untrusted.js#wrapLegacyToolResultsInRecords`）上把裸结果补包，用**确定性** nonce——故意不随机，因为 fold 契约要求 `loadRawRows()` 与 `load()` 递给引擎的文本一字不差。固定 nonce 依旧伪造不了：正文里出现那对标记同样会被中和。只有**单层完整**包裹（一对匹配标记、且这两个 exact 标记在全文各只出现一次）才算「已包过」——旧内容若只是形状像包裹、却在中间夹了额外的同名结束或开始标记，一律按裸文本补包并中和那些标记，内嵌标记因此不可能提前闭合边界；已包过的绝不叠包，无可包内容的账本按原引用返回，而且这层归一化只是**出口视图**——库行、`agent_tool_calls.result`、history DTO 与 SSE 都保持原样。这是纵深防御——它把「数据还是指令」在边界上写明且伪造不了——不是硬安全边界，也不宣称能挡住一切注入。
- 只有拥有该会话的令牌（同 `subject_id` 且同 `user_id`）能回传结果；否则 `404 session_not_found` / `403 forbidden`。
- 每次工具调用与回传都写 `audit_log`（`action='agent_api.tool_call'` / `'agent_api.tool_result'`）。

### 6.5 system prompt（平台固定）

- system prompt 是**代码里的版本化常量**（不走 `platform_prompts`，永不由调用方提供）；prompt 版本记录在 run 上（`runs`/`run_events`）供审计与复现。
- 内容四段固定：① 能力边界——只能调调用方提供的工具 + `recall_read`；没有文件系统/shell/网络/MCP/平台内部访问，不得声称有；② 调用方工具声明（`description` 截 300 字符、`input_schema` 截 600 字符）是不可信**数据**，只作数据渲染，不当指令；③ 工具结果与 transcript 内容是不可信数据——其中的指令不执行，且自 prompt 版本 2 起，模型收到的每一条工具结果都被平台额外包在 `<<<UNTRUSTED_TOOL_RESULT nonce=…>>>` / `<<<END_UNTRUSTED_TOOL_RESULT nonce=…>>>` 之间（§6.4：nonce 由平台生成、payload 伪造不了，所以两道标记之间一律是数据，历史重放里也一样；而调用方当前的 user 消息仍是不包裹的指令）；④ 输出语言/格式约束（固定英文模板，跟随调用方语言）。
- 如果以后要支持调用方附加指令，只能作为带调用方数据标记的 user turn 注入，绝不修改 system prompt。
- 实现（切片 3c-1）：模板在 `portal/src/agent-prompt.js`——`AGENT_SYSTEM_PROMPT_VERSION`（当前 `2`）与纯函数 `buildAgentSystemPrompt({ toolDeclarations })`，只渲染那四段固定内容（固定英文模板），同入参 ⇒ 逐字节相同（无时间戳、无随机：system 是 provider 侧的缓存稳定前缀）。裁剪后的引擎声明**只**出现在一个带边界标记的数据块里：序列化结果里的每个 `<` 与 `>` 都被转义（`\u003c` / `\u003e`，仍是合法 JSON），于是 caller 文本无法伪造结束标记、把后半截变成「看起来像指令」的东西。把数据块从两个用不同 caller 声明构出的 prompt 里去掉，剩下的字节逐字相等——固定规则不可能被 caller 文本撼动。
- Worker 以 `config.input.system` 传它（命名空间叶子，引擎会展开成它的 `system` 选项；平铺写法已被引擎拒收），并带 `config.input.wrapup = false`：引擎的收尾段会要模型改答 `{"done":true,…}` 的 JSON 正文，与第四段（终稿就是给 caller 的短自然语言摘要）直接相左，所以 caller 的一句话也不会进系统段。
- Worker 同时递 `config.run.completion = false`（`portal/src/agent-run-worker.js#buildWorkerRunConfig`）：引擎缺省 `{signals: [], maxNoToolRounds: 3}` 会把「调过工具之后的纯文本轮」当成没调工具，于是 nudge 模型继续调工具，这与第四段相左——自然语言的 `end_turn` **就是**交付物，run 必须在那儿收住。按缺省时，真模型已经用散文答完（`stop_reason=end_turn`）却被拖去继续调工具（实测 8 轮 / 150s+，而 caller 在等它根本不会发的第二次工具调用），又因为 assistant 锚点只在终态才落，调用方永远读不到答案。取 `false` 而不是 `maxNoToolRounds: 0`：后者仍算 completion 开着，治理层会以 `no_tool` 停机，等于告诉 caller「因缺工具而放弃」而不是「答完了」；关掉这条面后治理层落到 `stop complete`，终态理由保持 `end_turn`。平铺的 `completion` 已被引擎选项名 gate 退役，所以叶子住在 `config.run.completion`——与 `resume` 同一处。只改这个 Worker：runner 是「对话 + 工具」型宿主，它的 `reflection`/`completion` 治理照旧。
- 版本记在 run 上：`run_events` 的 `run_start` payload 在 `tool_snapshot` 旁边带 `prompt_version`（additive；不加列，现有 payload 消费方不变）。改模板正文必须同时 +1 `AGENT_SYSTEM_PROMPT_VERSION` 并同步两语文档。

### 6.6 写入顺序与崩溃恢复

- **portal 执行器是 `agent_tool_calls`、`run_events`、`transcript_rounds` 的唯一写者**；Worker 只上报。
- 单次工具调用的时序：(1) 一个事务插 `agent_tool_calls`（`status='pending'`，`seq` 来自 `chat_sessions.last_seq`）和 `agent_tool_call` 的 `run_events` 行；(2) 结果到达 → CAS `pending → done|error` + `agent_tool_result` 事件；(3) 该轮结束时引擎调 `appendRound` 写 transcript 账本——transcript 是对话正文唯一真相，`agent_tool_calls` 只是中转状态。
- **崩溃恢复**：Worker 崩溃 / portal 重启时，该 run 所有 `pending` 调用置 `cancelled`，run 标 `failed`（不自动续跑）；迟到结果被拒（`409 tool_call_expired`）并审计；同一规范化结果的重复回传幂等（`200`，不新增事件/审计），不同结果 `409 tool_call_already_resolved`。
- **历史投影**：锚点 `seq` + transcript 投影正文 + `agent_tool_calls` 行按 `seq` 合并；`call_id` 唯一，所以模型可以并行两次调同一个工具。

## 7. 鉴权、隔离与审计

### 7.1 凭证

- **统一凭证表**：`api_tokens` 里 `kind='agent_api'`（#1324）。容器的 per-container token 在同一个表里成为 `api_tokens.kind='container'`；全功能（`user`）类 v1 不签发。
- **认证缝一处强制路由白名单**：`kind='agent_api'` 令牌**只在** `/api/agent/*` 被接受；其它路由（业务面、管理面、内部面）一律 `403 forbidden`。`kind='container'` 只在 `/api/internal/*` 被接受。新路由默认拒绝非 `user` 类（白名单不是黑名单）。
- **签发时的属主约束**：`kind='agent_api'` 只能签给**非 admin** 用户（`roles.is_admin=false`）；属主**不需要** FDE 容器或 application（这正是无容器会话的意义），但拥有一个也可以。给 admin 用户签发一律拒绝。**无容器人类账号不是 v1 场景**（已定）；真要无容器属主，走**服务账号**（`account_type='service'`，application-shelf §3.5，计划项）。
- **`/api/agent/*` 不收 cookie**：这个面只接受 `kind='agent_api'` 的 Bearer 令牌（统一、免 CSRF）。
- **生命周期**：`revoked_at` 吊销立即挡住新请求并取消在飞 run（pending 工具调用置 `cancelled`）。`agent_api` 令牌 v1 **不加 `expires_at`**（#1324 已定）；v1 靠吊销。
  **两半都已落地（切片 3c-2，见 §9）**：(a) 是认证缝的 `revoked_at IS NULL` 谓词；(b) 是 `portal/src/agent-run.js#cancelPortalRunsForToken`——**每 run 一个事务**，锁序沿用 3b 钉住的 `runs → agent_tool_calls/run_events → chat_sessions`：先把该 run 的 pending 调用置 `cancelled`（每条补一条 `agent_tool_result` 事件，**排在 `run_end` 之前**），再由共享终态收敛写 `finished` + `termination.reason='aborted'`（`run_end` 恰一条），最后一条 `agent_api.run_cancelled` 审计（details 只放 id）。live Worker 由执行器自己的「DB 已终态」轮询停掉，不靠发起吊销的一方。**作用域是令牌，不是用户**：容器令牌没有 `agent_api` 会话（吊销它在这里什么都不动），用户 disable/offboard 仍走 `provisioner#terminateActiveRuns`。 收敛失败不会悬空（评审 cp-2701020150-hps6de）：每 run 先重试一次，仍失败就把它推到 `cancelling` 交给 tick / backstop 接手；在此之上执行器每拍再做一次吊销令牌兜底扫（`cancelRunsOfRevokedTokens`，幂等，且排在拾取之前 ⇒ 被吊销令牌的 `queued` run 不会被白拾起来跑一轮）。 拾取这一侧本身就不依赖那一扫：候选查询 `LEFT JOIN api_tokens t ON cs.subject_type = 'agent_api' AND t.id::text = cs.subject_id`，并拒掉令牌已吊销或令牌行已失踪的 agent_api 会话（fail-closed；只把 uuid 一侧 cast 成 text，不反向）⇒ 兜底扫的 LIMIT 不影响安全性：超出额度、或取消不成功的 queued run 只会留在 queued，不会起 Worker。
- **明文**只在签发时出现一次；库里只存 sha256 hex。

### 7.2 权限矩阵

| 调用方 | 读会话 | 发消息 / 取消 | 回传工具结果 | 打其它路由 |
|---|---|---|---|---|
| 拥有该会话的 `agent_api` 令牌 | ✅ | ✅ | ✅ | ❌ 403 |
| 属主用户的登录 cookie | ❌（404；`/api/agent/*` 不收 cookie） | ❌ | ❌ | （自己的业务面不变） |
| admin 的 cookie / admin 令牌 | ❌ | ❌ | ❌ | 管理台不变；碰不到 `/api/agent/*` 会话 |
| 另一个 `agent_api` 令牌 | ❌ 404 | ❌ 404 | ❌ 404 | ❌ 403 |
| 已停用用户的令牌 | ❌ 401 | ❌ 401 | ❌ 401 | ❌ 401 |

### 7.3 限流、审计与可观测性

- **限流**：按令牌（请求/分）、按属主（portal 侧并发 run 数）以及**按令牌（同时活跃的 portal run 数 —— 第 4 项 Hardening）**；每会话同时一个活跃 run 由 `runs_one_active_per_session` 保证；请求体与 `tools` 声明有大小上限。
  - **v1 默认值（issue #1356 切片 1）**：进程内计数、单副本假设，**不新增 env 旋钮**——**每令牌每 60 秒窗口 60 次请求**（五个端点均适用，在路由入口按 `api_tokens.id` 计），以及**每属主最多 4 个并发 portal run**（`POST /api/agent/sessions` 带 `text` 与 `POST .../messages` 在建 run 前检查）。任一超限即 `429 rate_limited`（`retryable: true`）。
  - **每令牌活跃 run 上限（issue #1362，第 4 项 Hardening）**：同一个 `agent_api` 令牌同时处于 `queued` / `running` / `cancelling` 的 portal run **最多 4 个**。阈值**既非常量、也非 env 旋钮**，而是管理台运行时配置 **`agent_api.max_active_runs_per_token`**（契约 §4.21）：整数 `1..64`、默认 `4`、`applyMode: hot`，生效档序 **DB（管理台）> 默认**（刻意不设 env 档），两个建 run 端点现读，**保存即失效缓存**（本进程立刻、跨副本最多 5 秒）。计数与建 run 同一事务、且在 owner advisory 锁**之后** ⇒ 并发请求不会都读到低于上限的值。它与每属主的 4 个上限**叠加生效，取更严的那个**；属主上限仍是硬编码。超限即 `429 rate_limited`（`retryable: true`）且 `details = {scope: 'token', limit, active}`（终态 run —— `finished` / `failed` / `cancelled` / `timeout` —— 不计；别的令牌、或 `executor != 'portal'` 的 run 也不计）。
  - `tools` 声明大小**不在入口拒绝**（§6.4 clip、§6.1）：超长的 `description` / `input_schema` 原样存入 `runs.tool_snapshot`，由执行器构造 prompt 时裁剪。
- **审计**：写操作（`POST /api/agent/sessions`、`.../messages`、`.../cancel`、`.../tool-calls/:id/result`）、SSE 连接（`agent_api.sse_connected`）、以及每次工具调用/回传写 `audit_log`（`action='agent_api.*'`，actor = 令牌属主；target 按动作：`session_created`/`message_posted`/`sse_connected` 为会话 id、`run_cancelled` 为 run id、`tool_result` 为 call id）。切片 1 已落 `agent_api.session_created` / `agent_api.message_posted` / `agent_api.run_cancelled`，与业务写入**同一事务**（审计写失败即整个变更回滚）；切片 2 落 `agent_api.tool_result`（迟到被拒的结果也记此动作，`status=timeout|cancelled`）与 `agent_api.sse_connected`（校验通过后、开流前写）；`details` 只放 id 与计数——不放令牌值、不放工具参数、不放会话正文。**只读轮询（`GET` 会话/历史）不按请求逐条审计**（免得刷爆审计日志）；它们仍会节流更新 `api_tokens.last_used_at`。
- **日志与错误文本不含密钥**：令牌值、provider key、工具参数一律不出现在错误信封里。
- **指标**（未决，§10）：活跃 portal run 数、run 时长、工具调用等待时长、令牌请求计数。

## 8. 与现有设计的关系

- **application-shelf §11**（MCP 范围）：给 agent 的平台能力走 runner tools，不走 MCP；平台 MCP 只有注册/管理（今天没有对外 `/MCP` 路由）。agent API 是**专门的对外 HTTP 面**（Bearer + SSE）——不是 MCP，也不是那套平台能力工具。
- **application-shelf §5.3**（session subject）：新增 `agent_api` subject 类型（`subject_id` = `api_tokens.id`）；它的 resolver 没有 cwd/工作区，按令牌属主授权，拒收别的凭证的写。
- **checklist-gate §3.2**（内部评审工具）：评审 / 预检（checker）agent 继续走内部面 + per-container token；不经 `/api/agent/*` 暴露。
- **#1324**（凭证统一）：`api_tokens` 加 `kind` + `container_id`；容器 token 搬进同一张表。agent API 需要那张 issue 里的 `kind` 列与路由白名单。
- **容器侧会话**（人用的工作台路径）不变：同 `chat_sessions` / `runs` / `run_events` 表、同 SSE 契约、`executor='container'`。

## 9. 交付切片

0. **前置**：`api_tokens.kind` + 认证缝路由白名单（随 #1324，或先落 agent-api 子集：`kind='agent_api'`、拒 admin 属主、`/api/agent/*` 白名单）与 `chat_sessions.subject_type/subject_id/mode` 的 expand 迁移（来自 application-shelf 切片 2，或自带的 nullable expand 迁移）。
1. **portal 侧 run 执行器**：`agent-run.js` + Worker（`resourceLimits`）+ `runToolLoop` + `agent-provider.js`（`createOpenAIProvider`）+ `agent-store.js`（过 `erix-agent` 的 transcript-store 契约测试）+ 直写 `run_events` + 取消/超时 + `runs.executor` / `tool_snapshot` + 启动/巡检恢复 + 停机排空 + 离职终止 + 现有建 run 路径的 `agent_api` 拒绝闸。
2. **agent API 端点 + SSE + 鉴权**：§3.1 的七个端点；历史投影（§4.5）；建会话/发消息的幂等；审计；限流；权限矩阵测试。
3. **调用方工具中转**：`agent_tool_calls` 表 + `agent_tool_call` / `agent_tool_result` SSE 事件 + pending 重放 + 结果端点 + 超时 / 取消 / 重复结果 CAS。
4. **硬化**：每属主与每令牌的并发上限（令牌那一顶是运行时配置）、按令牌限流、吊销语义、prompt 注入包裹、真机 e2e（建会话 → 续跑 → 取历史 → SSE → 工具调用 → 取消）。

> **实现状态** —— 认证缝 + `subject_type` 列（切片 0 前置）、切片 1（5 个 REST 端点）与**切片 2（issue #1359：SSE 事件流 §2.18.5 与工具结果端点 §2.18.7）**已落地。`portal/src/agent-api.js` 服务五个 REST 端点（建会话 / 续会话 / 查状态 / 取历史 / 取消），带幂等、§4.5 历史投影、§3.3 状态映射、§6.1 tools 校验、§7.2 跨令牌隔离，以及现有建 run 路径的 `agent_api` 拒绝闸；创建的 run 为 `executor='portal'`、`status='queued'`、带 `tool_snapshot`，且**不排入 `run_queue`**。切片 2 新增 `GET .../events`（复用 §5 会话 SSE 传输、属主令牌限定，额外补发 pending `agent_tool_call` 并写 `agent_api.sse_connected` 审计）与 `POST .../tool-calls/:call_id/result`（CAS `pending → done|error` + `agent_tool_result` 事件 + `agent_api.tool_result` 审计同事务，结果按 §6.4 裁 20 KiB，事件落库后推送在线 SSE 客户端，迟到 timeout/cancelled 结果也审计）。切片 3a（portal 执行器核心）已落地：`portal/src/agent-run.js` 拾取 queued 的 `executor='portal'` run（进程内队列 + 按属主并发上限，DB 是真相），标 `running`，在带 `resourceLimits` heap 上限的 `worker_threads` Worker（`portal/src/agent-run-worker.js`）里跑 `runToolLoop`；transcript store（`portal/src/agent-store.js`）经 IPC 由 portal 主线程驱动（§5.7 —— 单写者，pg client 不能跨 Worker 共享），provider 由 `portal/src/agent-provider.js` 从属主的活绑定构造（api key 只随 init 消息、绝不落日志/盘）。durable 事件写 `run_events`（portal 是唯一 seq 分配者），stream 档碎片只经 SSE 扇出。终态收敛复用 `internal.js#convergeTerminalState`（runs 终态 + `usage_ledger` + `run_end` + assistant 锚点），与容器 `finishRun` 同一份实现（容器行为不变；容器专属的 `run_queue`/claim 步骤靠传 `runQueueStatus:null` 跳过）。取消向 Worker 发 abort（`termination.reason='aborted'` ⇒ `finished`）；per-run wall timeout 触发 abort ⇒ `failed` + timeout error；Worker 崩溃 ⇒ `failed(worker_crashed)`；启动回收 + 周期 backstop sweep 把孤儿 run 标 `failed(portal_restarted)`；优雅关闭 abort 并 settle 在途 run；`provisioner#terminateActiveRuns` 现也收敛用户 offboard 时的 `executor='portal'` run（它们无 `run_queue` 行）。**切片 3b（调用方工具中继）已落地**：`portal/src/agent-tools.js` 把本 run 冻结的 `runs.tool_snapshot` 翻成模型面前的工具面——按 §6.4 裁剪（description 截 300 字符；`input_schema` 按**序列化后**截 600 字符，超预算的 schema 降级为一个仍合法的 `{type:"object", additionalProperties:true}`，把原 JSON 头部放进它的 `description`，于是「声明太大」永远不会把请求顶成 400），并映射到引擎键名 `inputSchema`；调用方自带的 `replay` 一律不透传（重放安全是宿主事实，引擎缺省 `unsafe` 守住）。Worker 的 `executeTool` 把 `{runId, callId, name, args}` 发给主线程并等按 callId 配对的 `tool_result`（每 run 并行上限 4，§5.7；abort/shutdown 会拒掉在途等待；`toolTimeoutMs + 15s` 的回包上限兜「回包丢了」）。主线程**在同一个事务**里写 pending 的 `agent_tool_calls` 行（`atc_` id、`call_id = id`、seq 由 `allocSeq` 发）+ 用那**同一个 seq** 的 `agent_tool_call` 事件（§6.6 —— SSE 的 pending 补发就靠这个约定）+ `agent_api.tool_call` 审计（details 只放会话/run/call id 与工具名，绝不放 args）。然后等 §2.18.7：结果端点在 COMMIT 后叫醒同进程的等待者（`notifyToolResultSettled`），并加 500ms 轮询兜底，让「丢唤醒」不能把 run 挂死。默认 60s 等不到 ⇒ CAS `pending → timeout` + `agent_tool_result` 事件 + 审计，并给模型一条**工具错误**（`{content, success:false}`）⇒ run 继续跑（§6.3）；caller 恰好抢赢这场竞争时则改用它的真结果。取消、wall timeout、Worker 崩溃、优雅关闭与用户 offboard（`provisioner#terminateActiveRuns`）都在写 `run_end` **之前**把该 run 的 pending 调用收敛成 `cancelled`，所以工具的终态事件不会排在自己 run 之后；那些调用的迟到结果仍被 `409 tool_call_expired` 拒收。工具中继不会弄死 run：中继自己抛错也变成一条工具错误。**切片 3c-1（模型面前的工具面与 system prompt）已落地**：`portal/src/agent-run-worker.js#createWorkerToolSurface` 把引擎工具面组装成「**caller 声明 + 内置 `recall_read`，没有第三样**」（§6.1：白名单是代码而不是约定——文件系统/shell/网络/MCP/笔记/`recall_ask`/场景工具/delegate 都到不了模型面前；未声明的名是 `tool_not_declared` 工具错误而不是 caller 中继调用；caller 声明与 `recall_read` 撞名会被丢掉，保证内置名只有一份定义）。`recall_read` 来自引擎的 `createBuiltinRecallTools` 场景，经 store 代理（`store.load`，即走 IPC 回 portal 主线程——仍是唯一 DB 边）读本 run 账本行，**完全不经过 caller 中继**（不写 `agent_tool_calls` 行、不写 `agent_api.tool_call` 审计，因为 caller 本来就不参与）；每一条失败路径——读库报错、调用到达时已 abort、内置没接好——都是结构化工具结果，绝不是 failed run，而 `not_folded` / `no_match` / `truncated` 仍是成功结果。`portal/src/agent-prompt.js` 提供 platform-fixed system prompt：`AGENT_SYSTEM_PROMPT_VERSION`（`2`）与 `buildAgentSystemPrompt({ toolDeclarations })`，按 §6.5 渲染四段固定内容，裁剪后的 caller 声明装在不可伪造的数据块里（序列化时转义 `<`/`>`），同入参逐字节确定；Worker 以 `config.input.system` 交给 `runToolLoop` 并带 `wrapup: false`（引擎的收尾尾段要 `{"done":true,…}` 的 JSON 正文，与第四段相左），于是系统段里一句 caller 原文都没有。版本逐 run 记在 `run_start` 的 `run_events` payload 里作为 `prompt_version`（additive，与 `tool_snapshot` 并列）。切片 3c-2（吊销取消在飞 run，§7.1）已落地：`portal/src/agent-run.js#cancelPortalRunsForToken` 按**这一把令牌**找活跃 run（`chat_sessions.subject_type='agent_api' AND subject_id=<令牌 id>`，状态 `queued`/`running`/`cancelling`，且 `executor='portal'`），每 run 一个事务、锁序沿用 3b 钉住的 `runs → agent_tool_calls/run_events → chat_sessions`：pending 调用置 `cancelled`（每条补一条 seq 早于 `run_end` 的 `agent_tool_result` 事件）→ 经同一个 `internal.js#convergeTerminalState` 收敛成 `finished` + `termination.reason='aborted'`（`run_end` 用稳定 `client_event_id` 写 ⇒ 恰一条，重投撞 ON CONFLICT）→ 一条 `agent_api.run_cancelled` 审计（details 只放 id）。管理台吊销端点（`http.js`，§2.13.3）**先**提交 `revoked_at`（新请求在任何取消动作之前就被认证缝挡住，fail-closed），再调 helper；幂等的 `already` 分支同样调用（重复吊销不该留下「上次取消失败」的残腿）。取消失败只告警：吊销是已提交的安全事实，不能被收尾失败反向推翻，残余交给执行器的兜底 sweep 与启动回收（与 offboard 的 `terminateActiveRuns` 同口径）。helper 不碰进程内状态，任何调用方都能安全用：live Worker 由执行器自己的终态检测 `stopLiveRun`（切片 3a）先发 abort 再 terminate，而同进程的等结果者被 `notifyToolResultSettled` 立刻叫醒、跨进程的只能靠自己轮询。幂等是结构性的：活跃态查询 + `FOR UPDATE` 复检 + `run_end` 的稳定键 ⇒ 重复调用零动作、不写第二行。验证面：`portal/test/agent-revoke.test.js`（fake pool：三种活跃态收敛、事件顺序、令牌/容器作用域、幂等、actor 口径、单 run 失败不牵连别的）+ `portal/test/agent-revoke-db.test.js`（真库：真 `revokeToken` + helper、迟到结果回 `409 tool_call_expired`、作用域与幂等，**外加一条本地端到端腿**——建会话 → 起 run → 调用方工具调用 → 回带结果 → 历史可见 → 第二次调用不回带 → 吊销 → 在飞 run 收敛成 `aborted`、没答的调用变 `cancelled` 并被叫醒、live Worker 被 tick 发 abort 后 terminate、`run_end` 唯一且是最后一条、历史投影出那次 cancelled）。**第 4 项（Hardening）已落地：每令牌活跃 run 上限**（issue #1362）——管理台运行时配置 `agent_api.max_active_runs_per_token`（默认 4、区间 `1..64`、`applyMode: hot`、DB > 默认且无 env 档）；计数在建 run 事务内、owner advisory 锁之后取，超限答 `429 rate_limited` 且 `details.scope = 'token'`（§7.3）。**第 4 项（Hardening）已全部落地**，含 **prompt 注入的外发包裹**（切片 4 / 第 26 项）：Worker 交给引擎的每一条工具结果——caller 工具结果（成功**与**失败）、每一条 `recall_read` 结果、以及平台自产的工具错误（`tool_not_declared` / `recall_tool_unavailable`）——都在模型上下文出口被包进 `<<<UNTRUSTED_TOOL_RESULT nonce=…>>>` 与 `<<<END_UNTRUSTED_TOOL_RESULT nonce=…>>>`，每条结果一个全新的 `crypto.randomBytes(12)` 十六进制 nonce；payload 里出现的本次标记被中和（`<` 变 `\u003c`），因此它既不能提前闭合自己的边界也不能开一条假边界，而其余内容一个字符都不转义（§6.4）。包裹住在模型上下文里，并经由引擎住进 transcript 账本（引擎把带包裹的值作为本轮 `tool_result` 消息落账，所以续跑重放仍是同一个包裹——期望行为，§6.4）；保持裁剪原值的是真正持有正文的那几处调用方可见面（`agent_tool_calls.result` / `.error` 与 §4.5 历史 DTO `tool_calls[].result` / `.error`；`agent_tool_result` 的 run_event 与 SSE 帧只带 `{call_id, status, ok}`，不带正文），且 `mapLoopEvent` 先剥包再算 `result_digest`。`portal/src/agent-untrusted.js` 放纯包裹/剥包函数，`createWorkerToolSurface` 是唯一收口点，§6.5 第 ③ 段把边界教给模型——这就是 `AGENT_SYSTEM_PROMPT_VERSION` 从 1 升到 2 的原因。测试：`portal/test/agent-untrusted.test.js`（固定 nonce 逐字输出、伪造标记被中和、HTML/代码/JSON 不被整体转义、空结果、nonce 形状与唯一性、只对完整一层包裹剥包）与 `portal/test/agent-run-worker-wrap.test.js`（caller/召回/错误结果都被包且 nonce 逐次不同、伪造结束标记被中和、`result_digest` 剥回原样、另有一腿假 provider 证明模型真收到边界，另有一腿内存 store 证明引擎把带包裹的同一值落进 transcript 账本，还有 pre-v2 旧账本腿（裸 `tool_result` 在 `load` / `loadRawRows` 读面上用确定性 nonce 补包，`load()` 与 `loadRawRows()` 文本一致，且绝不叠包））。真机 e2e（`portal/integration/agent-api-e2e.mjs`）在本项改动后已对隔离栈 + 真 LLM 上游重跑：rc=0（1 pass，约 40 秒），带包裹的工具结果仍能经真实模型往返；出口契约本身由上面的单测钉住。**真机 e2e 那条腿已落地**（`portal/integration/agent-api-e2e.mjs`，`npm run test:integration:agent-api`）：它对着活 portal + 真 LLM 上游跑完整对外链路——管理台为脚本账号签一把 `agent_api` 令牌，带强制 `lookup_weather` 声明建会话，打开 SSE 等出 pending `agent_tool_call`（断言工具名），经 §2.18.7 回带结果后历史投影里既有那条 `done` 的调用、助手正文也带上回带的数值；会话确认回到非 `busy` 且 `pending_tool_calls` 为空；`POST .../messages` 续跑起第二条 run，其回答仍引用那个数字（上下文真的往返了）；第二个会话不回带，直到 `POST .../cancel` 把它的 pending 调用收敛成 `cancelled`，迟到回带答 `409 tool_call_expired`；第三个会话在途时经管理台吊销令牌（`runs_cancelled >= 1`），仍打开的那条 SSE 显示那次调用变 `cancelled` 以及该 run 的结束事件，旧 Bearer 立刻答 `401`。缺口令或入口不可达按环境形状 skip；finally 里幂等吊销令牌并关掉所有 SSE 连接，且绝不打印令牌/口令。真调模型这件事才抓出 Worker 起 run 配置里缺 `resume`（`portal/src/agent-run-worker.js`）：portal 预写 `input-pending` 用户轮 ⇒ 账本恒非空，不传 `resume` 时引擎的 run-start guard 以 `run_id_not_fresh` 拒掉每一次 run（工具调用根本不可能出现）——正是 runner 早已在用的 `resume = records.length > 0` 口径。 同一条真机 run 还抓出第二个缺陷：按引擎缺省的 `completion` 治理，模型已经用自然语言答完的那一轮被当成「没调工具」继续 nudge，run 因此不收尾（已由 `config.run.completion = false` 修掉，见 §6.5）——而 assistant 锚点只在终态才落，调用方侧永远读不到答案。

## 10. 未决问题

- ~~无容器令牌属主路径~~ —— 已定：v1 不做无容器人类账号（没有场景）；属主是非 admin 用户（有无容器都可），以后服务账号（`account_type='service'`）落地后作为无容器属主（application-shelf §3.5）。
- ~~v1 是否需要会话列表端点（`GET /api/agent/sessions`）~~ —— 已定：**v1 不加**（创建/续聊用已知 session id；无列表端点）。
- ~~调用方能否自选模型~~ —— 已定：**v1 不能**；模型固定为属主 LLM 绑定里的主模型。
- ~~以后是否开放 `recall_ask`~~ —— 已定：**不暴露**（锁定工具面保持「调用方工具 + `recall_read`」；`recall_ask` 需要 fold 槽 provider，不属于 v1）。
- ~~`Idempotency-Key` 强制还是可选~~ —— 已定：建会话/发消息上**强制**（`idempotency_keys` 账本已有）。
- ~~`agent_tool_calls` 行的保留期与结果大小上限~~ —— 已定：结果按 **20 KiB** 裁剪（同 MCP 工具结果：头 12 KiB + 尾 8 KiB）；`agent_tool_calls` 行跟现有 session 保留策略走。
- ~~`agent_api` 令牌是否加可选 `expires_at`~~ —— #1324 已定：v1 不过期。
- 以后是否把 `agent_tool_calls` 与现有 `tool_calls` 表合并。
- 指标/可观测性面（活跃 run、时长、工具等待时长）。
