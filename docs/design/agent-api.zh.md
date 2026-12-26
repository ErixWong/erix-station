# Agent API：对外 agent 能力接口（设计草案）

> [English](agent-api.md) · 简体中文

> 状态：**设计草案，待评审**。关联：总设计 issue #1244（application 注册表 / 书架）、#1245（平台能力 MCP 范围）。
> 本文定义 `/api/agent/*` 接口面：让其他项目把本平台当作 agent 能力来用——建会话、续跑会话（不重传历史）、查会话、取回完整历史、用 SSE 收事件。这些会话**不依赖 FDE 容器**（portal 侧库执行器），历史全部落在现有 session 表里。

## 1. 范围与非目标

**范围内**

- `/api/agent/*` 下的对外 HTTP 接口面，Bearer 令牌鉴权，事件用 SSE。
- 会话操作：建会话、续跑（追加一条消息；调用方**永远不重传历史**）、查会话状态、取回完整历史、取消当前 run。
- **调用方自带工具**：随请求按 run 声明、**由调用方执行**；平台只中转工具调用与结果。
- **无容器执行**：run 循环以库的形式在 portal 进程里跑（`erix-agent` `runToolLoop`），没有 FDE 容器、没有 application 绑定、没有工作区。
- 会话历史落在本项目**现有**表（`chat_sessions` / `messages` / `run_events` / `runs`），另加一张 `agent_tool_calls` 存调用方工具调用。

**非目标（v1）**

- 平台能力 MCP 化；`/MCP` 仍是独立对外面（application-shelf §11）。agent API **不是** MCP。
- 给 agent 用的平台能力工具（端口 / 文档 / 评审 / 审批 / checklist 门禁）。
- 人工审批流程、多租户共享、跨用户访问会话。
- 这些会话的容器侧工具面：**没有**文件工具、**没有** shell、**没有**技能、**没有**笔记、**没有** delegate、**没有** MCP 网关。
- 第二套 session 存储或第二套事件流：历史与事件复用现有表和现有 SSE 契约形状。
- agent API 会话的容器化执行路径（见 §5.1 里锁死这条的硬约束）。

## 2. 核心决策

| 主题 | 决策 |
|---|---|
| 接口面 | `/api/agent/*`，Bearer 令牌，事件用 SSE |
| 凭证 | 复用 `api_tokens`（admin 代签、绑定一个用户）；打开路由开关（`TOKEN_ROUTES_ENABLED`）；该凭证只在 `/api/agent/*` 上被接受；沿用 `X-Auth-Method: api_token` |
| 会话身份 | `chat_sessions.subject_type = 'agent_api'`，`subject_id` = `api_tokens.id`（拥有该会话的凭证），`mode = 'writable'`，`cwd` NULL，`project_id` NULL，`origin = 'agent_api'` |
| 执行 | 无容器：portal 侧库执行器（`worker_threads` Worker 里跑 `erix-agent` `runToolLoop`）；不写 `run_queue`，没有容器 |
| 工具面 | 锁死白名单：**调用方工具**（调用方执行）+ 只有 `recall_read` |
| 历史 | 现有 `chat_sessions` / `messages` / `run_events` / `runs` + 新增 `agent_tool_calls` |
| 事件 | 复用 `run_events` + 现有 `Last-Event-ID` / `after_seq` 续读游标；`tool.call` 带 `call_id` 且可重放 |
| 对外会话状态 | `idle` \| `busy` \| `done` \| `error`（由 run 状态映射，不暴露内部状态机） |

## 3. 接口面

### 3.1 端点

| 方法 + 路径 | 用途 | 请求 | 响应 |
|---|---|---|---|
| `POST /api/agent/sessions` | 建会话（可选直接起第一个 run） | `{text?, model?, tools?}` | `202 {session_id, run_id?, state}` |
| `POST /api/agent/sessions/:id/messages` | **续跑**会话（只传新消息，不传历史） | `{text, tools?}` | `202 {run_id, state}` |
| `GET /api/agent/sessions/:id` | 查会话状态 | — | `200 {session_id, title, model, state, last_seq, current_run?, last_answer?}` |
| `GET /api/agent/sessions/:id/messages` | 取回**完整历史** | `?after_seq=&limit=` | `200 {messages[], tool_calls[], last_seq}` |
| `GET /api/agent/sessions/:id/events` | **SSE** 事件流（游标续读） | `Last-Event-ID` / `?after_seq=` | `text/event-stream` |
| `POST /api/agent/sessions/:id/cancel` | 取消当前 run | — | `202 {run_id, state}` |
| `POST /api/agent/sessions/:id/tool-calls/:call_id/result` | 回传调用方工具结果 | `{ok, content, error?}` | `200 {call_id, status}` |

会话列表端点（`GET /api/agent/sessions`）**不在** v1 范围（见 §10）。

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

续跑会话（不传历史；上下文由平台从自己的表里拼）：

```jsonc
POST /api/agent/sessions/:id/messages
{ "text": "再看一下按周分布", "tools": [ /* 每次 run 的工具声明，必传 */ ] }
→ 202 { "run_id": "…", "state": "busy" }
```

取回完整历史：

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

调用方看到的是由 run 状态派生的四态；内部状态机不对外暴露：

| 对外状态 | 含义 |
|---|---|
| `idle` | 会话已建，没有活跃 run，还没跑完过任何 run（带 `text` 的新会话不会停在这里） |
| `busy` | 有 run 在排队 / 运行 / 等调用方工具结果 |
| `done` | 没有活跃 run，且最后一个 run 正常结束 |
| `error` | 没有活跃 run，且最后一个 run 以 `failed` / `aborted` 结束（终止原因在 run 记录里） |

### 3.4 SSE 事件流

- 传输语义与现有会话事件流相同：**SSE 不是 WebSocket**；事件先落 `run_events`，portal 从库里读出来推；`seq` 由现有按 session 的分配器分配、严格单调（跳号合法，跳号不是丢事件）。
- 重连带 `Last-Event-ID`（或 `?after_seq=`）即从该游标之后重放。
- 事件类型沿用现有 `run_events` 类型（`run_start`、`assistant_delta`、`tool_call`、`round_end`、`run_end`…）——**additive**：调用方忽略不认识的类型即可。
- **`tool.call`**（新增，additive）带 `call_id`、`tool`、`args`；必须能在重连时重放，保证调用方不会漏掉待回传的工具调用。
- run 到终态时流关闭；同一会话起新 run 就是新流（调用方带游标重连）。

### 3.5 错误码

错误信封沿用 `docs/api/portal.md` §1.1（`{code, message, retryable, details}`）。本接口面的新错误码：

| HTTP | code | 含义 |
|---|---|---|
| 400 | `validation_failed` | 请求体 / 参数非法（现有码） |
| 401 | `unauthorized` | 缺 Bearer / 未知 / 已吊销（现有码） |
| 403 | `forbidden` | 令牌有效但目标会话属于别的凭证/用户 |
| 404 | `session_not_found` / `tool_call_not_found` | 未知 id |
| 409 | `run_in_progress` | 该会话已有活跃 run（现有码） |
| 409 | `no_active_run` | 没有活跃 run 时调用取消（现有码） |
| 409 | `llm_not_configured` | 令牌属主没有生效的 LLM 绑定（现有码） |
| 409 | `tool_call_already_resolved` | 该 `call_id` 的结果已记录过 |
| 409 | `tool_call_expired` | 该工具调用已超时 / 已取消 |
| 429 | `rate_limited` | 按令牌 / 按会话限流（现有码） |
| 502 | `llm_upstream_failed` | 模型调用失败（现有码） |

## 4. 会话与数据模型

### 4.1 `chat_sessions`

- `subject_type = 'agent_api'`，`subject_id = api_tokens.id`（凭证），`mode = 'writable'`。
- `cwd` NULL、`project_id` NULL —— agent API 会话**没有工作区、没有容器、没有 application**。
- `origin = 'agent_api'`（让现有视图把这类会话排除出人用的工作台列表）。
- `user_id` = 令牌属主（会话归属一个真实用户，用于归属、计费与审计）。

### 4.2 `runs`

- 加一列：`executor text NOT NULL DEFAULT 'container'`（现有 run 为 `'container'`，agent API run 为 `'portal'`）。
- agent API run **不写 `run_queue` 行**（没有谁去 claim：portal 执行器直接跑），也没有容器引用。
- 其余列（status、termination、rounds、usage、error、时间戳）复用现有列；`runs_one_active_per_session` 照旧生效。

### 4.3 `agent_tool_calls`

- `id`（有序 ID，前缀 `atc`；前缀登记进 `docs/data/model.md`）、`call_id`（= `id`）、`session_id`、`run_id`、`tool_name`、`args` JSONB、`status`（`pending` | `done` | `error` | `timeout` | `cancelled`）、`result` JSONB、`error` JSONB、`created_at`、`completed_at`。
- 唯一性只在 `call_id` 上；**不**限制 `(run_id, tool_name)` 只有一个 pending（模型可能并行调同一工具两次）。
- 工具调用落库时从同一个按 session 的分配器拿 `seq`，从而参与历史游标。

### 4.4 每次 run 的工具快照

- 调用方的 `tools` 声明在 run 创建时存到 run 上（`runs.tool_snapshot jsonb`），是该 run 工具面的权威记录，也随历史返回，保证 transcript 可复现。
- 工具面里的内置部分是代码写死的（见 §6.1），不按 run 存。

### 4.5 历史投影

- `messages` = 用户 / 助手轮次（现有表）。
- `tool_calls` = `agent_tool_calls` 按 `seq` 排序。
- `GET /api/agent/sessions/:id/messages` 按 `seq` 游标把两者合并返回；`last_seq` 就是 `chat_sessions.last_seq`。

## 5. 执行：无容器 run

### 5.1 run 在哪里跑

run 循环以**库**的形式在 **portal 进程**里跑：

- `import { runToolLoop } from 'erix-agent'` —— 引擎已经是 portal 的运行时依赖（根 `package.json`）。
- 跑在 `node:worker_threads` 的 Worker 里：没有容器，但有崩溃边界（单个 run 抛异常 / OOM 不会拖垮 portal 的 HTTP 进程），事件循环也不会被占住。
- **没有 `run_queue`、没有 `agentd`、没有租约、没有心跳**：portal 既是入队方也是执行方。
- **单副本前提**（同 `coach-loop.js` 头部那条）：portal 多副本会把同一个 run 跑两遍；上多副本前必须先解决这条。

**硬约束（容器信任边界保持不变）**：agent API run **没有任何容器侧执行能力**。工具面锁死为调用方工具（调用方执行）+ `recall_read`（从 DB 读会话 transcript）。任何时候要给这个面加容器侧能力（文件 / shell / 技能 / 笔记 / delegate / MCP 网关），该 run 就必须改走容器执行路径——这就是白名单要由代码强制的理由，不是约定。

### 5.2 组件

| 文件 | 职责 |
|---|---|
| `portal/src/agent-run.js` | portal 侧 run 执行器：取待跑的 agent run、起 Worker、管取消/超时、写终态 |
| `portal/src/agent-provider.js` | 把 `llm-chat.js` 包成 `runToolLoop` 要的 provider 接口；模型从属主的 LLM 绑定解析 |
| `portal/src/agent-store.js` | 直连 DB 的 `TranscriptStore` 适配器（契约同 `runner/lib/store.js`，去掉 IPC）；用 `erix-agent` 的 transcript-store 契约测试验过 |
| `portal/src/agent-api.js` | `/api/agent/*` 路由、请求校验、授权、限流、审计 |
| `portal/src/agent-tools.js` | 调用方工具声明校验 + 中转（落 `agent_tool_calls`、发 `tool.call`、等结果） |

### 5.3 生命周期

1. 调用方建会话 / 发消息 → portal 在同一事务里写 `messages` 行 + `runs` 行（`executor='portal'`，状态 `queued`），与现有 `POST /api/sessions/:id/messages` 同套路。
2. 执行器取走该 run（并发上限；进程内简单队列即可，DB 是真相），置 `running`，起 Worker。
3. Worker 用 provider（§5.4）、transcript store（§5.5）、工具执行器（调用方工具 + `recall_read`）、事件写入口（§5.6）、中止信号（取消）跑 `runToolLoop`。
4. 终态收敛到 `runs.status`（`finished` / `failed`）+ `termination` + `usage`，与容器 run 一致；`run_end` 只写一次（沿用现有唯一性规则）。
5. 取消：portal 写 `cancel_requested_at`，向 Worker 发中止信号；该会话 pending 的工具调用置 `cancelled`。
6. 超时：按 run 的墙钟超时（可配；默认取运行时设置）中止 run 并记 `timeout`。
7. v1 不自动重试：失败/超时的 run 保持失败；调用方可以再发一条消息（在同一会话上起新 run）。
8. Worker 崩溃：run 记 `failed`（`worker_crashed` 类错误）并审计；会话仍可继续用。

### 5.4 LLM 绑定与记账

- provider 用**令牌属主**的生效 LLM 绑定构造：`getFdeLlmConfig(pool, user_id)` → endpoint / apiKey / model；没有绑定 ⇒ 发消息时 `409 llm_not_configured`（在创建 run 之前），语义与现有会话一致。
- 模型调用走 `portal/src/llm-chat.js`（portal 侧唯一的 chat-completions 出口；`max_tokens` 必发由它保证）。
- 用量按 run 的 `usage` 记进 `usage_ledger`（与容器 run 同一条记账路径）。
- 这条路径没有按容器物化的 `config.json`；绑定在 run 开始时现取。

### 5.5 transcript store（直连 DB）

- `agent-store.js` 实现与 `runner/lib/store.js` 相同的契约（`appendRound`、`load`、`loadRawRows`、`runstate`…），直接打 DB，不走 agentd IPC 链。
- 契约测试：以 `erix-agent` 的 transcript-store 契约测试为准，适配器必须过（与 runner 适配器同口径）。
- `recall_read` 经该 store 读会话 transcript（来自 DB）。

### 5.6 事件

- Worker 的事件写入口直接写 `run_events` 行（portal 本来就是唯一的 seq 分配方和唯一的 `run_end` 写方）。
- 这条路径没有 agentd 的批量上报 / at-least-once 去重层；保留 `client_event_id` 唯一性规则，行级幂等不变。
- SSE 端点按 session + 游标读 `run_events`（与现有会话同一条读路径）。

## 6. 调用方自带工具

### 6.1 工具面白名单

agent API 会话里模型能看到的只有：

1. 请求里声明的**调用方工具**（`tools` 数组）——由调用方执行。
2. **`recall_read`** —— 确定性读会话 transcript，零模型成本，不依赖文件系统。

别的都没有。明确不提供：`readFile` / `searchText` / `tree` / `edit` / `writeFile`、`shell`、`note_*`、`recall_ask`、`mcp`、`scene_tools` / 平台技能、`delegate`。

- `tools` **按 run 声明**（带 `text` 的 `POST /api/agent/sessions` 必传；每次 `POST .../messages` 必传）；它是这一次 run 的能力声明，不是会话的持久属性。空数组（或建会话不带 `text` 时省略）表示没有调用方工具。
- 工具名不得与内置保留名冲突（`recall_read` 以及引擎保留名）；冲突即 `400 validation_failed`，`details` 带冲突名。
- **没有** `disable_builtin_tools` 开关：内置面本来就固定且无容器依赖。

### 6.2 中转时序（一次调用方工具调用）

1. 模型发起某个调用方工具的 tool call。
2. Worker 的工具执行器把它路由给 `agent-tools.js`（进程内；Worker 把调用报给 portal 执行器）。
3. portal 插一行 `agent_tool_calls`（`status='pending'`），并在该会话的 SSE 流上发 `tool.call` 事件（`call_id`、`tool`、`args`）——事件落 `run_events`，所以可重放。
4. **调用方自己执行**该工具（它自己的数据库、内部系统），然后 `POST /api/agent/sessions/:id/tool-calls/:call_id/result`，体为 `{ok, content}` 或 `{ok:false, error}`。
5. portal 落结果（`status='done'` / `'error'`）、分配 `seq`、唤醒等待中的 run。
6. Worker 收到结果继续 `runToolLoop`；该工具调用及其结果成为会话历史的一部分。

平台**从不执行**调用方工具，也不持有调用方凭据。

### 6.3 超时、迟到结果、取消

- 每个工具调用有超时（默认 60s，可配）。超时：该调用置 `timeout`，模型收到一个工具错误结果（「工具超时」）以便改道——run **不**因工具超时判失败。
- 等待期间 run 存活（这条路径没有存活看门狗；按 run 的墙钟超时仍生效）。
- 超时/取消之后才到的结果：`409 tool_call_expired`，审计，不改状态。
- 同一 `call_id` 重复回传：先到先得，后来的 `409 tool_call_already_resolved`。
- 取消：该会话所有 `pending` 调用置 `cancelled`；run 中止。
- 调用方断线：带 `Last-Event-ID` 重连 SSE 即重放 `tool.call`，调用方仍能回传。

### 6.4 结果处理与安全

- 工具结果是**不可信输入**（会进模型上下文）：进上下文前按 MCP 工具结果口径裁剪（总 20 KiB，头 12 KiB + 尾 8 KiB）；不记密钥。
- 只有拥有该会话的令牌（同 `subject_id` / 同用户）能回传结果；否则 `403 forbidden`。
- 每次工具调用与回传都写 `audit_log`（`action='agent_api.tool_call'` / `'agent_api.tool_result'`）。

## 7. 鉴权、隔离与审计

- **凭证**：`Authorization: Bearer st_…`——现有 `api_tokens`（只存哈希；明文只在签发时展示一次；吊销写 `revoked_at`）。本接口面要求打开路由开关 `TOKEN_ROUTES_ENABLED`；该令牌**只在** `/api/agent/*` 上被接受（现有业务面 / 管理面 / 内部面路由一律拒收）。
- **归属**：会话只对创建它的那个令牌可见可用（同 `user_id` 且同 `api_tokens.id`）；别的令牌拿到 `403 forbidden` / `404 session_not_found`。
- **吊销**：吊销令牌立即挡住新请求；在飞的 run 被取消，其 pending 工具调用置 `cancelled`。
- **属主要求**：令牌属主**不需要**有 FDE 容器或 application（这正是无容器会话的意义）；但需要有生效的 LLM 绑定（否则 `409 llm_not_configured`）。
- **限流**：按令牌（请求数）与按会话（并发 run 由 `runs_one_active_per_session` 限定为 1）；portal 侧 run 有按属主的并发上限。
- **审计**：每个请求写 `audit_log`（`action='agent_api.*'`，actor = 令牌属主，target = 会话 id；不写明文令牌，也不重复写消息内容——消息内容留在 `messages`）。
- **日志与错误文本不含密钥**：令牌值、provider key、工具参数一律不出现在错误信封里。

## 8. 与现有设计的关系

- **application-shelf §11**（MCP 范围）：给 agent 的平台能力走 runner tools，不走 MCP；`/MCP` 是另一个对外面。agent API 是**专门的对外 HTTP 面**（Bearer + SSE）——不是 MCP，也不是那套平台能力工具。
- **application-shelf §5.3**（session subject）：新增 `agent_api` subject 类型（`subject_id` = `api_tokens.id`）；它的 resolver 没有 cwd/工作区，按令牌属主授权，拒收别的凭证的写。
- **checklist-gate §3.2**（内部评审工具）：评审 / 文档 / 预检 agent 继续走内部面 + per-container token；不经 `/api/agent/*` 暴露。
- **容器侧会话**（人用的工作台路径）不变：同 `chat_sessions` / `runs` / `run_events` 表、同 SSE 契约、`executor='container'`。

## 9. 交付切片

1. **portal 侧 run 执行器**：`agent-run.js` + Worker + `runToolLoop` + `agent-provider.js` + `agent-store.js`（过 `erix-agent` 的 transcript-store 契约测试）+ 直写 `run_events` + 取消/超时 + `runs.executor` 列。
2. **agent API 端点 + SSE + 鉴权**：在 `/api/agent/*` 上打开 `api_tokens`；§3.1 的七个端点；历史投影（§4.5）；审计；限流。
3. **调用方工具中转**：`agent_tool_calls` 表 + `tool.call` SSE 事件 + 结果端点 + 超时 / 取消 / 重复结果语义。
4. **硬化**：按属主并发上限、按令牌限流、吊销语义、真机 e2e（建会话 → 续跑 → 取历史 → SSE → 工具调用 → 取消）。

## 10. 未决问题

- 会话归属粒度：绑令牌（`subject_id = api_tokens.id`，吊销令牌即冻结其会话）还是绑用户（会话在换令牌后仍可用）？当前草案：绑令牌。
- `api_tokens.scopes` 是否加一个 `agent_api` 作用域，还是只靠路由把凭证限定在 `/api/agent/*`（`scopes` 列目前恒为空，签发时拒收非空）。
- v1 是否需要会话列表端点（`GET /api/agent/sessions`）。
- 调用方能否自选模型（默认：属主 LLM 绑定里的主模型）。
- 以后是否开放 `recall_ask`（需要 fold 槽 provider）。
- 建会话 / 发消息是否接入幂等键（复用 `idempotency_keys` 账本？）。
- `agent_tool_calls` 行的保留期与结果大小上限的确切数值（提议：同 MCP 工具结果的 20 KiB 裁剪）。
- `audit_log` 里的消息内容口径（内容只留在 `messages`；审计只记 id 与长度）。
