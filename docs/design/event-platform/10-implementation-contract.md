# 10 · Implementation contract (what must be nailed down before dispatch)

> **Language:** English · [简体中文](10-implementation-contract.zh.md)

> Status: **implementation contract, 2026-11-16**. Source: the ticket audit (copilot, read-only) found that the six implementation tickets
> are "each self-consistent, but fighting once combined" — what is missing is, in every case, a **cross-ticket interface**.
> This document nails those interfaces down; tickets cite this document instead of each improvising its own.

---

## 0. Why a separate document

All six tickets (#524–#529) are each writable on their own, but put together they leave three kinds of gap:

| Gap | Consequence |
|---|---|
| **W2 says it "only produces intents" and W3 says it "consumes intents", yet neither defines what an intent looks like** | each ticket writes its own |
| **The five HTTP API groups have only paths, no request/response/error/cursor contract** | W5/W6's store has no backend to rely on |
| **The enumeration constants have no single source of truth** | W1 builds the CHECK, W2/W3/W4 each copy a subset, W5/W6 copy yet another display mapping |

⇒ This document gives one contract per kind. **Anything in a ticket that touches these three kinds follows this document.**

---

## 1. Single source of truth for the enumerations

**Location**: `portal/shared/macro-kinds.js` (shared by the backend and the frontend; both `portal/src/` and
`portal/frontend/src/` import from it).

⚠ It goes in `portal/shared/`, not in `portal/frontend/src/lib/`: the backend cannot import the frontend.
⚠ If the build chain cannot share it conveniently, the fallback is `portal/src/macro-kinds.js` + the frontend generating from it at build time
—— **but there is exactly one source of truth; the two sides may not each maintain a copy**.

```js
export const KINDS = ['run-notify', 'run-silence-alert', 'run-review', 'scheduled-task'];

export const STATUS = ['pending', 'running', 'done', 'skipped', 'failed', 'superseded'];

export const CRITERION = ['terminal', 'silent', 'tick', 'mechanical', 'semantic'];

export const SKIPPED_REASON = [
  'budget_exhausted', 'quiet_hours', 'human_present', 'run_in_progress',
  'deferred', 'deferred_timeout', 'active_run_in_cwd', 'cancelled_by_user',
];

export const VERDICT = ['pass', 'red', 'no-op-claim', 'needs-human', 'unclassified'];

/** The parameter schema of each kind (the only place parameters are defined; the UI and the executors both read it) */
export const KIND_SCHEMA = {
  'run-notify': {
    scope: 'session',
    fields: {
      states:  { type: 'enum[]', values: [...], default: ['failed','capped','aborted',
                 'persistence_failed','guard_unverified'] },
      channel: { type: 'enum', values: ['site'], default: 'site' },  // the first version ships only the in-site channel
    },
  },
  'run-silence-alert': {
    scope: 'session',
    fields: {
      threshold: { type: 'duration', default: '15m', min: '1m', max: '2h' },
      phases:    { type: 'enum[]', values: ['tool_running','awaiting_llm'],
                   default: ['tool_running'] },
    },
  },
  'run-review': {
    scope: 'session',
    fields: {
      review_depth: { type: 'int', values: [0, 1], default: 1 },
      on_fail:      { type: 'enum', values: ['reflow', 'notify_only'], default: 'reflow' },
      max_rounds:   { type: 'int', default: 24, min: 1, max: 100 },
    },
  },
  'scheduled-task': {
    scope: 'user',
    fields: {
      at:        { type: 'time', required: true },          // HH:MM UTC+8
      cwd:       { type: 'path', required: true },          // chosen by the user when subscribing, not in the template
      task:      { type: 'text', required: true, max: 8000 },
      maxRounds: { type: 'int', default: 16, min: 1, max: 100 },
      jitter:    { type: 'duration', default: '10m', min: '0m', max: '30m' },
    },
  },
};
```

⚠ **`maxRounds` vs `max_rounds` must not be mixed**: `scheduled-task` uses `maxRounds` (it starts an ordinary run),
`run-review` uses `max_rounds` (the review run). The two not sharing a name is **deliberate**, because the semantics differ (see `05` §4.2/§4.3).

**Validation must run in both places**: at write time (the API) + at execution time (the evaluator/executor). The UI only consumes the same schema to generate its forms.

---

## 2. The W2 → W3 trigger-intent contract

The evaluator (W2) **does not perform actions**, it only produces intents. The executor (W3/W4) consumes it.

```js
/** The intent the evaluator produces each round (an in-memory structure, not written to the store) */
Intent = {
  assignmentId: string,
  templateId:   string,
  templateKind: string,        // one of KINDS
  templateName: string,        // snapshot: after a template is renamed, history still shows the name it had at the time
  params:       object,        // snapshot of the template parameters (no lookup back to the template at execution time)
  userId:       string,
  sessionId:    string | null, // only present for session scope
  cwd:          string | null, // only present for user scope (scheduled tasks)
  anchor:       string,        // the fact object: run:<id> / dir:<path> / clock:<date>
  criterion:    string,        // one of CRITERION
  bucket:       string,        // the bucket/date of a state-type trigger; on M9 it is the triggering run id
  evidence:     object,        // the evidence at the moment the criterion hits (e.g. silent_ms, termination.reason)
}
```

### 2.1 Who writes the ledger (the single ledger owner)

| Stage | Who | What it does |
|---|---|---|
| evaluation hits | **W2** | calls `claimMacroRun(intent)` to claim the slot; returning `null` ⇒ already handled, skip |
| claimed but decided to skip | **W2** | `finishMacroRun({status:'skipped', skipped_reason})` |
| claimed, then executed | **W3/W4** | performs the action → `finishMacroRun({status:'done'|'failed', verdict, …})` |

⚠ **`claimMacroRun` is called only in W2**. What W3/W4 receive is an "already claimed `macroRunId`";
they only `finish`, **never claim again** —— otherwise both places claiming would each write a row.

⚠ **A skip must also write a row** (`status=skipped`), otherwise the UI looks like "the switch is on but nothing happens".

### 2.2 The final ruling on `active_run_in_cwd`

W2's pre-check for "is there an active run in the same cwd" is only an **intent-layer judgement** and can be stale.
**The final ruling must happen inside the transaction where W3/W4 actually create the run** (conditional insert / row lock, see `08` §11.1).
W2's pre-check only avoids obviously wasted executions; it is not a correctness guarantee.

---

## 3. HTTP API 契约

五组。**全部在 W3 之前补完 server 路由**（W5/W6 的 store 依赖它们）。
⚠ 用户面端点**不能**放 `/api/admin/*`（#450 白名单）。

### 3.1 通用约定

- 错误信封：沿用站内既有形状（`{ error: { code, message, details? } }`），HTTP 状态码语义照 `SessionError`
- 分页：keyset，`?cursor=<opaque>&limit=<1..100>`，响应 `{ items: [...], nextCursor: string|null }`
- 属主校验：用户面一律走 `fetchSession(client, sessionId, userId)`，**非属主与不存在都返回 404**
- 时间：一律 ISO 8601 UTC（`2026-11-16T02:30:00.000Z`），前端负责转本地

### 3.2 用户面

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/macro-templates` | 列出 `audience='all'` 且 `enabled=true` 且 `deleted_at IS NULL` 的模板 |
| `GET` | `/api/sessions/:id/macro-assignments` | 该会话已挂的订阅 |
| `PUT` | `/api/sessions/:id/macro-assignments` | body `{ templateId, until }` ⇒ 幂等 upsert |
| `DELETE` | `/api/sessions/:id/macro-assignments/:assignmentId` | 取消 |
| `GET` | `/api/sessions/:id/macro-runs` | 流水，筛选 `?criterion=&verdict=&limit=&cursor=` |
| `GET` | `/api/notifications` | 通知列表 `?unreadOnly=true&limit=&cursor=` |
| `POST` | `/api/notifications/:id/read` | 标记已读 |
| `GET` | `/api/notifications/unread-count` | 铃铛角标 |

`GET /api/macro-templates` 响应项：
```json
{ "id": "...", "kind": "run-review", "name": "完成审查 · 默认",
  "params": { "review_depth": 1, "on_fail": "reflow", "max_rounds": 8 },
  "scope": "session", "audience": "all" }
```
⚠ **不下发 `created_by` / `enabled` / `deleted_at`** —— 用户不需要，也不该看到运维字段。

### 3.3 管理台

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/admin/macro-templates` | 含停用/软删的，`?includeDeleted=true` |
| `POST` | `/api/admin/macro-templates` | body `{ kind, name, params, audience, scope }` |
| `PATCH` | `/api/admin/macro-templates/:id` | body 只允许 `{ name?, params?, audience?, enabled? }`，**`kind`/`scope` 不可改** |
| `DELETE` | `/api/admin/macro-templates/:id` | 按 `07` §2.3 的引用判定自动选硬删/软删 |
| `GET` | `/api/admin/macro-runs` | 全局流水，筛选 `?templateId=&status=&verdict=&userId=&from=&to=&limit=&cursor=` |
| `GET` | `/api/admin/macro-runs/summary` | 汇总（跟着筛选变） |

`GET /api/admin/macro-runs` 响应项：
```json
{ "id": "...", "startedAt": "...", "templateId": "...", "templateName": "完成审查 · 默认",
  "userId": "...", "userName": "alice", "anchor": "run:9f3a...", "criterion": "semantic",
  "status": "done", "verdict": "red", "durationMs": 252000,
  "usage": { "input": 82000, "output": 3100 } }
```
⚠ **不含 `sessionId`、不含 `childSessionId`** —— 决策者 2026-11-15：管理后台不跟踪特定会话。
点行展开的详情走 `GET /api/admin/macro-runs/:id`（同样不含 session）。

`summary` 响应：
```json
{ "triggered": 412, "done": 361, "skipped": 42, "failed": 9,
  "byVerdict": { "pass": 320, "red": 33, "no-op-claim": 4, "needs-human": 4, "unclassified": 8 },
  "usage": { "input": 48200000, "output": 1100000 } }
```
⚠ **分母是 `done`（有判决的）不是 `triggered`**；`skipped` 单列不并入 `done`。

### 3.4 通知的 `severity`

`notifications` 表加 `severity text NOT NULL DEFAULT 'info' CHECK (severity IN ('info','error'))`。

推导规则（**不由动作类型推导，由收件人 + 结果推导**）：

| 条件 | severity |
|---|---|
| 投递成功且收件人含当前用户 | `info` |
| 投递失败且收件人含当前用户 | `error` |
| 收件人只有管理员 | **不写 `notifications`**（只进执行历史） |

---

## 4. 归属补丁（审计指出的三处无人认领）

| # | 缺什么 | 归给谁 |
|---|---|---|
| 1 | `notifications` 表建好后回补 W1 的软删判定 | **W3**（它建表，它负责接上那支 TODO + 补测试） |
| 2 | `until` 到期的周期扫描 | **W2**（评估循环每轮扫 `until <= now()` ⇒ 停用 + 产一条意图） |
| 3 | `until` 到期的通知投递 | **W3**（消费 W2 的到期意图） |
| 4 | `chat_sessions.origin` 迁移 + 写入 | **W1 补迁移**（列）+ **W3 补写入**（建宏会话时写 `origin='macro:<name>'`） |

⚠ `origin` 的取值：`human`（默认）/ `macro:<template-name>`。
侧栏「自动化」分组按 `origin LIKE 'macro:%'` 过滤（`07` §21.4）。

---

## 5. 判据命令（统一写法）

⚠ 站内 `npm test` 是 `node --test`（根目录），前端测试在 `portal/frontend`。
**写错工作目录会测错或找不到脚本。**

| 单 | 命令 |
|---|---|
| W1 | `node --test portal/test/migrations.test.js portal/test/macros.test.js; echo rc=$?` |
| W2 | `node --test portal/test/macro-eval.test.js; echo rc=$?` |
| W3 | `node --test portal/test/macro-run.test.js portal/test/notifications.test.js; echo rc=$?` |
| W4 | `node --test portal/test/macro-review.test.js; echo rc=$?` |
| W5 | `cd portal/frontend && timeout 240 npm test -- src/components/MacroMenu.spec.ts; echo rc=$?` |
| W6 | `cd portal/frontend && timeout 240 npm run typecheck; echo rc=$?` 然后 `timeout 240 npm test -- src/views/AdminMacrosView.spec.ts; echo rc=$?` |

⚠ `echo rc=$?` 打印的是**前一条命令**的退出码，但整个 shell 最终返回 `echo` 的 0。
判绿时**读打印出来的 `rc=` 值**，不要只看外层退出码。

### W4 的 e2e 怎么自动化

用 `portal/test/pg-fixture.js` 起隔离库 + **注入桩审查 runner**（不真的调模型）：

1. 造一条 `macro_runs`（`criterion='semantic'`, `status='running'`）
2. 桩返回 `结论：整改\n有 3 个未跟踪文件`
3. 断言：原会话的**投影正文**（`session-view.js` 的输出）里含 `[系统]`
   ⚠ **不要只查 `messages.content`** —— 普通用户消息写空串、正文在 `transcript_rounds`
4. 桩返回 `随便一段没有首行的话` ⇒ 断言 `verdict='unclassified'` 且**没有**回灌
5. 让原会话有活跃 run ⇒ 断言 `status='skipped'`、`skipped_reason='deferred'`、**`verdict` 保留原值**

---

## 6. W4 拆分（工作量重估）

审计判定 W4 超出一次派单的安全范围（文件系统快照 + 执行器隔离 + 异步生命周期三块高风险）。
拆成两张：

| 新单 | 内容 | 判据 |
|---|---|---|
| **W4a 只读隔离** | 只读工具装配（不给 `shell` / 不给 `note`，两处装配点同口径） | 单测：给回 `shell` 时只读用例必须红 |
| **W4b 判决与生命周期** | 事实采集、工作包打包、首行解析、fail closed、回灌、`until` 竞争 | e2e：§5 的五条断言 |

⚠ **#690（不做快照）**：原 W4a 的「worktree 建/清 + 脏文件搬运 + 内容级一致性校验 + 预算 + 孤儿清扫」已整体砍掉——审查 run 直接读原会话的**活目录**（`~/projects/<项目名>`，理由见 `08` §5.1），W4b 不再依赖快照产物（`snapshot_id` / worktree 路径）。`macro_runs.worktree_path` / `snapshot_id` 两列保留为历史遗留、不再写入；只读面（`RUN_REVIEW_ONLY` 链路）与快照无关，继续保留。

---

## 7. M7 执行器（审计指出的整块遗漏）

⚠ **六张单没有任何一张负责「真正起一个 run」**。W2 只产 `tick` 意图，W4 只管审查。
新增 **W7**：

| 项 | 内容 |
|---|---|
| 宏会话 | 每个 `(user, template)` **一条长期会话**（`origin='macro:<name>'`，标题平台写死 `<宏名> · 长期`） |
| 复用 | 已有就复用（**这正是 notes 跨 tick 累积的来源**，见 `06` §7 末） |
| 起 run | `postMessage` 进该会话，`trigger_kind='synthetic'` |
| 参数 | `cwd` / `task` / `maxRounds` 来自意图快照 |
| 失败 | 不补跑（`06` §8 待拍项 4：**不补**）；失败通知用户 |
| 结果 | `finishMacroRun({status:'done', verdict})`，产物由平台落盘（`~/reports/…`） |

判据：e2e 两次 tick ⇒ **同一条会话**、两条 run；notes 跨 tick 可见。
