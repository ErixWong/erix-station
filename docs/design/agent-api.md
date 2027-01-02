# Agent API: External Agent Capability Surface (Design Draft)

> English (authoritative) · [简体中文](agent-api.zh.md)

> Status: **design draft, open for review**. Related: umbrella #1244 (application registry / bookshelf), #1245 (platform-capability MCP scope), #1324 (credential unification: `api_tokens` + per-container token), #1325 (design-draft audit report — findings fixed in this revision are marked below).
> This document defines the `/api/agent/*` surface that lets other projects use this platform as an agent capability: create a session, continue it without resending history, query it, fetch the full history, and stream events over SSE. Sessions run **without an FDE container** (portal-side library executor) and their history lives in the existing session tables.

## 1. Scope and non-goals

**In scope**

- An external HTTP API surface under `/api/agent/*`, authenticated by Bearer token, with an SSE event stream.
- Session operations: create, continue (append a message; the caller never resends the history), query session state, fetch the full history, cancel the active run.
- **Caller-provided tools**: declared by the caller per run and executed **by the caller**; the platform only relays tool calls and results.
- **Container-less execution**: the run loop executes in the portal process as a library (`erix-agent` `runToolLoop`), with no FDE container, no application binding, and no workspace.
- Session history stored in this project's **existing** tables (`chat_sessions` / `messages` anchors / `transcript_rounds` / `run_events` / `runs`), plus one new `agent_tool_calls` table for caller tool calls.

**Non-goals (v1)**

- MCP-ization of platform capabilities; platform MCP support is registration/administration only (`/api/admin/mcp/*`, `/api/internal/mcp/*`) — no external `/MCP` route exists today (application-shelf §11). The agent API is **not** MCP.
- Platform capability tools for agents (ports / docs / evaluation / approvals / checklist gates).
- Human approval workflows, multi-tenant sharing, cross-user session access.
- Container-side tool surface for these sessions: **no** file tools, **no** shell, **no** skills, **no** notes, **no** delegation, **no** MCP gateway.
- A second session store or a second event stream: history and events reuse the existing tables and the existing SSE contract shape.
- Container-backed execution for agent API sessions (see §5.1 for the hard constraint that keeps this closed).
- Full-power (`user`-kind) API keys: not issued in v1 (see §7).

## 2. Core decisions

| Topic | Decision |
|---|---|
| Surface | `/api/agent/*`, Bearer token, SSE for events |
| Credential | One unified credential table `api_tokens` with `kind='agent_api'` (see #1324); **route allowlist: accepted only on `/api/agent/*`**, every other route ⇒ `403 forbidden`; the owner must be a **non-admin** user (no container or application is required); no cookie accepted on this surface |
| Session identity | `chat_sessions.subject_type = 'agent_api'`, `subject_id` = `api_tokens.id` (the credential that owns the session), `mode = 'writable'`, `cwd` NULL, `project_id` NULL, `origin = 'agent_api'` |
| Execution | Container-less: portal-side library executor (`erix-agent` `runToolLoop` inside a `worker_threads` Worker); no `run_queue` row, no container; `runs.executor = 'portal'` |
| Tool surface | Locked whitelist: **caller-provided tools** (executed by the caller) + `recall_read` only |
| History | Existing `chat_sessions` / `messages` anchors / `transcript_rounds` / `run_events` / `runs` + new `agent_tool_calls`; **body text comes from the transcript projection, never from `messages.content`** |
| Events | Reuse `run_events` + the existing SSE contract (`Last-Event-ID` / `?last_event_id=` cursor); stream-tier deltas are not persisted; caller tool calls are persisted as `agent_tool_call` / `agent_tool_result` events and replayed on connect |
| Session state exposed | `idle` \| `busy` \| `done` \| `error` (mapped from the run status + `termination.reason`, never the raw internal state machine) |

## 3. API surface

### 3.1 Endpoints

| Method + path | Purpose | Request | Response |
|---|---|---|---|
| `POST /api/agent/sessions` | Create a session (optionally start the first run) | `{text?, tools?}` | `202 {session_id, run_id?, state}` |
| `POST /api/agent/sessions/:id/messages` | **Continue** a session (new message only, no history) | `{text, tools}` | `202 {run_id, state}` |
| `GET /api/agent/sessions/:id` | Query session state | — | `200 {session_id, title, state, last_seq, current_run?, last_answer?, pending_tool_calls[]}` |
| `GET /api/agent/sessions/:id/messages` | Fetch the **full history** | `?after_seq=&limit=` | `200 {messages[], tool_calls[], last_seq}` |
| `GET /api/agent/sessions/:id/events` | **SSE** event stream (cursor replay) | `Last-Event-ID` header or `?last_event_id=` query | `text/event-stream` |
| `POST /api/agent/sessions/:id/cancel` | Cancel the active run | — | `202 {run_id, state}` |
| `POST /api/agent/sessions/:id/tool-calls/:call_id/result` | Return a caller tool result | `{ok, content, error?}` | `200 {call_id, status}` |

- `tools` is **required on every request that starts a run** (a `POST /api/agent/sessions` carrying `text`, and every `POST .../messages`); it is optional only when creating a session without `text` (an empty session has no tool surface until the first message). See §6.1.
- No session list endpoint in v1 (see §10).
- `Idempotency-Key` on `POST /api/agent/sessions` and `POST .../messages`: accepted via the existing `idempotency_keys` ledger (v1 requires it for both; see §3.5).

### 3.2 Shapes

Create a session and start the first run:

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

Continue a session (no history is sent; the platform builds the context from the transcript ledger):

```jsonc
POST /api/agent/sessions/:id/messages
{ "text": "再看一下按周分布", "tools": [ /* per-run tool declaration, required */ ] }
→ 202 { "run_id": "…", "state": "busy" }
```

Fetch the full history (`content` is derived from the transcript projection, not from `messages.content` — see §4.5):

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

### 3.3 Session state mapping

`runs.status` values are `queued` / `running` / `cancelling` / `finished` / `failed`; `aborted` is **not** a status — a cancelled run ends as `finished` with `termination.reason = 'aborted'`. The exposed 4-state view:

| Exposed state | Condition |
|---|---|
| `idle` | Session exists, no active run, and it has never finished a run (fresh session without `text`) |
| `busy` | There is a run in `queued` / `running` / `cancelling` (including waiting for a caller tool result) |
| `done` | No active run and the last run is `finished` with `termination.reason` ≠ `aborted` |
| `error` | No active run and the last run is `failed`, or `finished` with `termination.reason = 'aborted'` (the reason stays in the run record) |

### 3.4 SSE event stream

- Same transport semantics as the existing session stream (`docs/api/portal.md` §5): **SSE, not WebSocket**; events are written to `run_events` first, the portal reads them from the DB and streams them out; the portal is the only `seq` allocator, `seq` is strictly monotonic within a session (skipped numbers are legal).
- Cursor: `Last-Event-ID` header or `?last_event_id=` query (the existing contract). A first connection **without** a cursor does not replay the durable history.
- **Stream-tier fragments are not persisted and carry `seq: null`**: `assistant_delta` / `reasoning_delta` / `tool_call_delta` are forwarded live through the portal's in-memory hub only (existing `run-partial-buffer` semantics); on reconnect they are not replayed from the DB (the durable `round_end` / `run_end` carries the final text).
- Event types are the existing `run_events` types (`run_start`, `round_start`, `assistant_delta`, `tool_use`, `tool_result`, `round_end`, `run_end`, …) — **additive**: a caller ignores types it does not know.
- **New caller-tool events** (snake_case, matching the existing naming):
  - `agent_tool_call` — persisted in `run_events` with a `seq`; payload `{call_id, tool, args}`;
  - `agent_tool_result` — persisted when the result is recorded; payload `{call_id, status, ok}`.
- **Replay of pending tool calls**: on every connection (including a first connection without a cursor) the server emits the session's `pending` `agent_tool_call` events after history replay, so a caller can never miss a tool call it still has to answer. `GET /api/agent/sessions/:id` also returns `pending_tool_calls[]` as a read fallback.
- The stream follows the existing session-transport lifecycle (`docs/api/portal.md` §5): 15s heartbeats, kept open until the client disconnects; it is **not** closed automatically when a run reaches a terminal state (same as the browser session stream).

### 3.5 Error codes

Envelope follows `docs/api/portal.md` §1.1 (`{code, message, retryable, details}`). Codes used by this surface:

| HTTP | Code | Meaning |
|---|---|---|
| 400 | `validation_failed` | Body / params invalid (existing code) |
| 401 | `unauthorized` | Missing / unknown / revoked / expired Bearer token (existing code) |
| 403 | `forbidden` | Token valid but not allowed on this route, or the target session belongs to another credential/user |
| 404 | `session_not_found` / `tool_call_not_found` | Unknown id (also used for a session owned by another credential — do not reveal existence) |
| 409 | `run_in_progress` | A run is already active on this session (existing code) |
| 409 | `no_active_run` | Cancel with no active run (existing code) |
| 409 | `llm_not_configured` | The token owner has no active LLM binding (existing code, checked before creating the run) |
| 409 | `llm_model_not_found` | The configured model id is missing from the gateway catalog (existing code, checked before creating the run) |
| 409 | `tool_call_already_resolved` | A result for this `call_id` was already recorded |
| 409 | `tool_call_expired` | The tool call already timed out / was cancelled |
| 409 | `idempotency_key_reuse` | Same `Idempotency-Key` already **completed** with a different body (existing code, §1.4) |
| 409 | `idempotency_conflict` | Concurrent requests with the same `Idempotency-Key` did not converge — the first execution is still in progress (`retryable: true`; retrying shortly returns its result) |
| 429 | `rate_limited` | Per-token request limit, per-owner concurrent portal-run cap, or per-token active-run cap exceeded (`retryable: true`; the token cap's `details` carry `scope: 'token'`; v1 defaults in §7.3) |

Model/upstream failures happen **after** the `202` response: they surface as a `run_end` event with `error` (`llm_upstream_failed` etc.) and in the run record — never as a synchronous 502 on the `202` endpoint.

## 4. Session and data model

### 4.1 `chat_sessions`

- `subject_type = 'agent_api'`, `subject_id = api_tokens.id` (the credential), `mode = 'writable'`.
- `cwd` NULL, `project_id` NULL — an agent API session has **no workspace, no container, no application**.
- `origin = 'agent_api'` (so existing views can exclude these sessions from the human workbench lists — and existing routes must reject them, see §5.3).
- `user_id` = the token's owner (the session belongs to a real user for ownership, billing and audit).
- **Prerequisite migration**: `subject_type` / `subject_id` / `mode` are introduced by the application-shelf slice (application-shelf §3.3 / slice 2). If agent API lands first, its own **expand** migration adds these nullable columns; it does not depend on the application registry.

### 4.2 `runs`

- Add two columns: `executor text NOT NULL DEFAULT 'container'` (`'container'` for existing runs, `'portal'` for agent API runs) and `tool_snapshot jsonb` (the per-run caller tool declaration, §4.4).
- An agent API run inserts **no `run_queue` row** (nothing claims it: the portal executor runs it directly); `runs` has no `container_id` column.
- Everything else (status, termination, rounds, usage, error, timestamps) reuses the existing columns; `runs_one_active_per_session` still applies.
- Because the run has no `run_queue` row, the existing reapers (the periodic loops that expire overdue leases and abandoned runs) and `terminateActiveRuns` (which `JOIN run_queue`) do **not** see it — §5.3 defines the portal-run recovery/termination path.

### 4.3 `agent_tool_calls`

- `id` (ordered ID, prefix `atc`; register the prefix in `docs/data/model.md`), `call_id` (= `id`), `session_id`, `run_id`, `seq` (allocated from the same per-session `chat_sessions.last_seq` allocator when the tool call is persisted; participates in the history cursor), `tool_name`, `args` jsonb, `status` (`pending` | `done` | `error` | `timeout` | `cancelled`), `result` jsonb, `error` jsonb, `created_at`, `completed_at`.
- Uniqueness is on `call_id` only; a model may call the same tool twice in parallel.
- Relation to the existing `tool_calls` table: that table records container-side engine tool calls (written by the internal endpoints); `agent_tool_calls` records caller-side tool calls on the portal executor path. They do not overlap in v1 (consolidation is an open question, §10).

### 4.4 Per-run tool snapshot

- The caller's `tools` declaration is stored on the run (`runs.tool_snapshot jsonb`) at run creation; it is the authority for that run's tool surface and is returned in the history so the transcript is reproducible.
- The built-in part of the surface is fixed by code (§6.1) and is not stored per run.

### 4.5 History projection

- `messages` rows are **anchor rows only** (`seq` / `role` / `run_id` / `attachments` / `synthetic` / `created_at`); their `content` column is written as `''` for new rows (conversation-state.md P3 PR②b B2, `docs/data/model.md` §1.8).
- The **body text** comes from the **transcript ledger** (`transcript_rounds`, `docs/data/model.md` §1.10) through the existing display projection (`portal/src/session-view.js` `projectSessionMessages` + `portal/src/display-projection.js`), the same read path `GET /api/sessions/:id` uses.
- `GET /api/agent/sessions/:id/messages` merges: anchor `seq` + projected text (messages) + `agent_tool_calls` rows ordered by `seq`; `last_seq` is `chat_sessions.last_seq`.
- **Write path**: in the same transaction that creates the run, the portal pre-writes the user turn into the transcript via `appendUserTurn` / `appendUserInputTurn` (same contract as the existing `POST /api/sessions/:id/messages`, `portal/src/sessions.js:1271`), then inserts the `messages` anchor and the `runs` row. The engine rebuilds context from `store.load(sessionId)`, so a missing pre-write would drop the user's sentence from the next run. Since the erix-agent 0.44 switch (issue #1347, method C) the pre-write runs with `mode:'pending'`: it lands as a `transcript_events` `input-pending` row (no `(round, seq)` allocation, no round row); the engine materializes it into the `messages` channel (`ext_id = messageId`) before opening the round, and the host `load()` projects the still-un-materialized pending onto the tail so the sentence stays visible until the engine claims it.

## 5. Execution: container-less run

### 5.1 Where the run executes

The run loop executes **in the portal process** as a library:

- `import { runToolLoop, createOpenAIProvider } from 'erix-agent'` — the engine is already a portal runtime dependency (root `package.json`).
- Executed inside a `node:worker_threads` Worker with `resourceLimits` (heap cap): no container, but a crash boundary (an exception / OOM in one run does not take down the portal HTTP process) and the event loop stays free. `worker_threads` is **not** a security boundary — the whitelist below is.
- **No `run_queue`, no `agentd`, no lease, no heartbeat**: the portal is both the enqueuer and the executor; recovery/termination semantics are defined in §5.3.
- **Single-replica assumption** (same caveat as `coach-loop.js`): more than one portal replica would run the same run twice; multi-replica deployment requires a DB claim (CAS on the `runs` row) first.

**Hard constraint (the container trust boundary stays intact):** an agent API run has **no container-side execution capability**. The tool surface is locked to caller-provided tools (executed by the caller) + `recall_read` (reads the session transcript from the DB). If a container-side capability (file / shell / skills / notes / delegation / MCP gateway) is ever added to this surface, the run must move to the container execution path — that is the reason the whitelist is code-enforced, not a convention.

### 5.2 Components

| File | Responsibility |
|---|---|
| `portal/src/agent-run.js` | Portal-side run executor: picks a queued agent run, spawns the Worker, owns cancel/timeout, writes terminal state, startup/sweep recovery, shutdown drain |
| `portal/src/agent-provider.js` | Builds the engine provider with `createOpenAIProvider` (gateway base URL from the platform gateway config, api key/model from the owner's LLM binding) |
| `portal/src/agent-store.js` | Direct-DB `TranscriptStore` adapter (same contract as `runner/lib/store.js`, minus IPC); validated against `erix-agent`'s transcript-store contract test (`test/contract/transcript-store.js`) |
| `portal/src/agent-api.js` | `/api/agent/*` routes, request validation, authorization, rate limits, audit, idempotency |
| `portal/src/agent-tools.js` | Caller tool declaration validation + relay (persist `agent_tool_calls`, emit `agent_tool_call`, wait for result, CAS) |

### 5.3 Lifecycle

1. Caller creates a session and/or posts a message → in one transaction the portal: pre-writes the user turn into the transcript (`appendUserInputTurn`), inserts the `messages` anchor, inserts the `runs` row (`executor='portal'`, status `queued`, `tool_snapshot`), and writes `run_events` `run_start` (same pattern as existing `POST /api/sessions/:id/messages`).
2. The executor picks the run (in-process queue + concurrency cap; DB is the truth), marks it `running`, starts the Worker.
3. The Worker runs `runToolLoop` with: provider (§5.4), transcript store (§5.5), tool executor (caller tools + `recall_read`), event sink (§5.6), abort signal (cancel).
4. Terminal state converges to `runs.status` (`finished` / `failed`) + `termination` + `usage`, exactly like container runs; `run_end` is written once (existing uniqueness rule); `usage_ledger` is written in the same transaction (shared terminal function, §5.4).
5. **Cancel**: portal sets `cancel_requested_at`, aborts the Worker signal; pending tool calls on the session become `cancelled`; the run ends `finished` + `termination.reason='aborted'`.
6. **Timeout**: per-run wall timeout (configurable; default from runtime settings) aborts the run and records `failed` with a timeout error.
7. **No automatic retry in v1**: a failed/timed-out run stays failed; the caller may send a new message (which starts a new run on the same session).
8. **Worker crash**: the run is marked `failed` (`worker_crashed`-style error), audited; the session stays usable.
9. **Portal restart / orphan recovery**: on startup (and on a periodic sweep), any `runs` row with `executor='portal'` in `queued` / `running` / `cancelling` that has no live Worker (no in-process owner after a restart) is terminated as `failed` with a `portal_restarted`-style reason, its `run_end` written, its pending tool calls `cancelled`. Without this, `runs_one_active_per_session` would lock the session forever. On graceful shutdown, the executor aborts and settles in-flight runs the same way before exiting.
10. **Offboarding / user disable**: `terminateActiveRuns` must also terminate portal-executor runs of that user (the existing query joins `run_queue` and would miss them); the token is revoked first (fail-closed).
11. **Existing routes must reject `agent_api` sessions**: `postMessage` / queued-input delivery / coach / macro paths create container runs and do not check `origin`/`subject_type` today — a single guard must reject any run creation on a session whose `subject_type='agent_api'`. **Session list filters**: every human-facing list/filter/export path (session list, workbench, coach, macro, transcript views) goes through one shared `sessionListFilters` helper that excludes `origin='agent_api'` and `subject_type='agent_api'` by default; v1 adds no "include agent_api" switch (admins use the audit log / DB); the agent API itself has no session list endpoint in v1.

### 5.4 LLM binding and accounting

- The provider is built from the **token owner's** active LLM binding: `getFdeLlmConfig(pool, user_id)` returns the gateway binding (`api_key`, model ids, gateway); the **base URL comes from the gateway config** (the same source `title-llm.js` resolves, `getFdeLlmConfig` itself returns no endpoint).
- The provider is `createOpenAIProvider` from `erix-agent` (the engine's provider boundary; `llm-chat.js` is a single non-tool chat call and cannot serve a tool loop).
- Pre-checks before creating a run (same codes as existing sessions): no binding ⇒ `409 llm_not_configured`; the model id missing from the gateway catalog ⇒ `409 llm_model_not_found`.
- Usage is recorded in `usage_ledger` with the run's `usage` — the insert currently lives in the container terminal path (`finishRun`, which joins `run_queue`); extract it into a shared terminal function used by both executors.
- No per-container `config.json` materialization exists on this path; the binding is resolved at run start.

### 5.5 Transcript store (direct DB)

- `agent-store.js` implements the same contract as `runner/lib/store.js` (`appendRound`, `load` with read-side folding, `loadRawRows`, `runstate` methods, recovery rows) directly against the DB instead of the agentd IPC chain.
- Contract test: `erix-agent`'s transcript-store contract test is the judge; the adapter must pass it (same as the runner adapter).
- `recall_read` reads through this store (session transcript from the DB).
- ⚠ **Upstream dependency — store v2**: `erix-llm-kit` is drafting store v2 (`docs/design/2026-12-27-store-v2-shape.md`, issue #1238): the engine store becomes five tables (`messages` / `rounds` / `events` / `folds` / `notes`), `checkpoint`/`run_state`, `partial` and `markRunState` retire, and host pre-write moves to "scheme C" (host only receives `ext_id` + text + ts; the engine materializes `(round, seq)`). The `agent-store.js` adapter, the history projection (§4.5) and the pre-write path (§5.3 item 1) must be aligned **after** v2's P1–P12 decisions; slices that do not touch `messages`/`rounds` can start earlier. (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)

### 5.6 Events

- The Worker's event sink writes `run_events` rows directly (the portal is already the only seq allocator and the only `run_end` writer).
- Stream-tier fragments (`assistant_delta` / `reasoning_delta` / `tool_call_delta`) are forwarded live through the portal's in-memory hub and are not persisted (existing semantics); durable events keep the `client_event_id` uniqueness rule.
- The SSE endpoint reads `run_events` by session + cursor (same read path as existing sessions) and additionally replays pending `agent_tool_call` events (§3.4).

### 5.7 Worker IPC messages

- **Portal → Worker**: one `init` message `{runId, sessionId, provider: {baseUrl, apiKey, model, headers}, toolDeclarations (sanitized), limits}`; abort is delivered through a `MessagePort`/`SharedArrayBuffer` signal (or an `abort` message). The API key travels only in the `init` message, stays in Worker memory, and is never logged or written to disk.
- **Worker → portal**: `event` (durable/stream events; `seq` is allocated by the portal, never by the Worker), `tool_call` `{runId, callId, name, args}` (`callId` is the engine's `tool_use` id, so the reply pairs by it), `terminal` `{status, termination, usage, error}`.
- **Portal → Worker**: `tool_result` `{callId, ok, content}` on success, `{callId, ok:false, error: {name, message, code, retryable}, status}` on failure; `abort`; `shutdown`. `status` is **always present on failures** and uses the row's word list (`timeout` | `cancelled` | `error`). The Worker maps these onto the engine's canonical shapes — `{content, success: true}` / `{content, success: false}` — so a failed tool is a **tool error the model sees**, never a crashed run (§6.3).
- **Errors**: serialized as `{name, message, code}` only (no stack with secrets/paths); the portal watches the Worker `exit` event and marks the run `failed` with a `worker_crashed`-style error. Tool calls pair by `callId`; at most **4** are in flight at once (the gate sits on the Worker, because the main thread holds no slot while it waits), and a reply that never arrives becomes `tool_relay_lost` after `toolTimeoutMs + 15 s`. `abort` / `shutdown` reject the in-flight waits (`tool_aborted`).

## 6. Caller-provided tools

### 6.1 Tool surface whitelist

For an agent API session the model sees:

1. **Caller tools** declared in the request (`tools` array) — executed by the caller.
2. **`recall_read`** — deterministic read of the session transcript, zero model cost, no filesystem dependency.

Nothing else. Explicitly absent: `readFile` / `searchText` / `tree` / `edit` / `writeFile`, `shell`, `note_*`, `recall_ask`, `mcp`, `scene_tools` / platform skills, `delegate`.

- `tools` is declared **per run** (required on every request that starts a run; optional only when creating a session without `text`); it is the capability declaration for that run, not a persistent session attribute. An empty array means no caller tools.
- Tool names must not collide with the built-in reserved names (`recall_read` and the engine's reserved names); a collision is `400 validation_failed` with the conflicting name in `details`.
- Declaration size (§6.4): the entry validates **types and names only** — an oversized `description` or `input_schema` is **not** a `400`. `tool_snapshot` stores the declaration verbatim; clipping to the §6.4 budgets happens when the executor builds the prompt (rejecting at the entry would make the snapshot a different declaration than the caller sent).
- There is **no** `disable_builtin_tools` switch: the built-in surface is already fixed and container-free.
- Enforced in code (slice 3c-1): the surface is assembled by `portal/src/agent-run-worker.js#createWorkerToolSurface` from this run's clipped caller declarations plus the engine's built-in `recall_read` scene — and nothing else can enter it. A tool name outside that set is answered with a structured tool error (`tool_not_declared`) instead of being relayed to the caller, and a caller declaration that collides with `recall_read` never reaches the model (the entry rejects it with `400`, and the executor drops it as a backstop so the built-in name has exactly one definition).
- `recall_read` does not travel the caller relay: it reads this run's ledger rows through the transcript store over the Worker IPC (`store.load`), so it writes no `agent_tool_calls` row and no `agent_api.tool_call` audit — the caller never sees it and never has to answer it (§5.7/§6.6 keep the portal main thread as the only DB edge). Its failures are tool results, never a crashed run: a ledger read error comes back as a `{status:"error"}` envelope with `success:false`, and normal empty answers (`not_folded` / `no_match` / `truncated`) stay `success:true` so the model does not mistake "nothing there" for "tool broken".

### 6.2 Relay sequence (one caller tool call)

1. The model emits a tool call for a caller tool.
2. The Worker's tool executor routes it to `agent-tools.js` (in-process; the Worker reports the call to the portal executor — the **portal executor is the single writer** of `agent_tool_calls` and `run_events`).
3. The portal inserts an `agent_tool_calls` row (`status='pending'`, `seq` allocated) and emits an `agent_tool_call` event (`call_id`, `tool`, `args`) persisted in `run_events`. **Same transaction, run row locked first** (`SELECT status FROM runs … FOR UPDATE`): only an active run (`queued` / `running`) gets a row, and a run that is already terminal (or `cancelling`) makes this step write nothing at all — the Worker just gets a structured tool error. With the lock order `runs → … → chat_sessions` (the one every terminal-convergence path uses), “insert a pending call” and “terminate the run and sweep its pending calls” are mutually exclusive, so a call can never slip in after `run_end`.
4. The **caller executes** the tool in its own environment (its database, its internal system) and calls `POST /api/agent/sessions/:id/tool-calls/:call_id/result` with `{ok, content}` or `{ok:false, error}`.
5. The portal records the result (`status='done'` / `'error'`, CAS on `status='pending'`), assigns a `seq`, emits `agent_tool_result`, and wakes the waiting run.
6. The Worker receives the result and continues `runToolLoop`; the tool call and its result are part of the session history.

The platform never executes caller tools and never holds caller credentials.

### 6.3 Timeouts, late results, cancellation

- Per tool call timeout (default 60s, configurable). On timeout: the call becomes `timeout` (CAS), and the model receives a tool-error result ("tool timed out") so it can reroute — the run is **not** failed by a tool timeout.
- While waiting, the run is alive (no liveness watchdog — no timer-driven liveness check — on this path; the per-run wall timeout still applies).
- A result arriving after timeout/cancel: `409 tool_call_expired`, audited (`agent_api.tool_result`, `status` = `timeout`/`cancelled`), no state change.
- Duplicate results for the same `call_id`: first write wins (CAS on `pending`); a later identical normalized result is idempotent `200` (no new event/audit), a different result gets `409 tool_call_already_resolved`.
- Cancel: all `pending` calls on the session become `cancelled`; the run aborts.
- A call that races its own run's termination loses cleanly: `beginCall` waits on the run row, sees the terminal status, and returns a tool error (`tool_run_finished`, `status='error'`) without writing a row, an event or an audit — while a call that committed first is always swept to `cancelled` by the terminating transaction. No `pending` row and no event can outlive `run_end`.
- Caller disconnect: reconnecting the SSE stream with `Last-Event-ID` replays the `agent_tool_call` events; a first connection also receives the pending ones (§3.4).

### 6.4 Result handling and safety

- Tool results are **untrusted input** (they enter the model context): clipped like the MCP tool results (20 KiB total, head 12 KiB + tail 8 KiB) before entering the context; no secrets are logged.
- **Prompt-injection policy**: the system prompt is platform-fixed (never caller-supplied); caller tool `description` / `input_schema` / `args` / results are untrusted data — clipped (description 300 chars, schema 600 chars) and rendered as data, never as instructions; the model is told caller-tool output is data.
- **Untrusted-data egress wrapping** (slice 4 / #1362 item 26, `portal/src/agent-untrusted.js`): what a tool fetched (a web page, an e-mail, a DB row, a file, a ledger excerpt) is third-party content and may itself carry an injected "obey me". So every tool result the Worker hands to the engine — caller tool results (success **and** failure: the caller's error text is third-party content too, and the platform's own `tool_not_declared` / `recall_tool_unavailable` answers are wrapped alike so the boundary shape never varies) and every `recall_read` result — is wrapped at the model-context exit between two markers:
  `<<<UNTRUSTED_TOOL_RESULT nonce=<nonce>>>` … `<<<END_UNTRUSTED_TOOL_RESULT nonce=<nonce>>>`.
  The `nonce` is one fresh `crypto.randomBytes(12)` hex string **per result** (24 hex chars; a nonce that is missing or malformed is replaced by a fresh random one, never spliced into a marker as-is), and the marker literals are the ones §6.5 part 3 teaches the model, so the two can never drift apart.
  **Unforgeable**: if the payload contains an occurrence of *this* result's begin/end marker, that occurrence has its `<` rewritten to `\u003c` (the same defanging convention as the §6.5 data block), so the exact end marker appears exactly once in the output and the payload cannot close its own boundary or open a fake one. Nothing else in the payload is touched — HTML, code and JSON stay readable (escaping the whole result would defeat the point of a tool result). Wrapping happens **after** the 20 KiB clip (the Worker receives the already-clipped value) and empty results are wrapped too.
  **Where the wrapper goes and where it does not**: the wrapped text is what the model sees, and the engine then books *that same value* into the transcript ledger as the round's `tool_result` message (`appendMessage`, `role='user'` / `origin='tool'`, §5.5) — so the ledger **does** carry the boundary, which is exactly why a resumed run replays the identical wrapper to the model (intended behavior; pinned by the in-memory-store leg of `portal/test/agent-run-worker-wrap.test.js`). What keeps the **original clipped value** is the caller-facing side that actually carries a body: `agent_tool_calls.result` / `agent_tool_calls.error` and the §4.5 history DTO (`tool_calls[].result` / `.error`). The `agent_tool_result` run_event and the SSE frame do **not** carry a body at all — only `{call_id, status, ok}` metadata (§2.18.7) — so they cannot leak the wrapper either. `mapLoopEvent` unwraps before computing `result_digest`, so no boundary reaches `run_events` or the caller. **Legacy ledgers (written before prompt v2)** keep bare `tool_result` content in the store, which would bypass the wrapper when a session is continued; the Worker's store proxy therefore re-wraps bare results on the two **read faces the engine resumes through** (`load` and `loadRawRows`; `portal/src/agent-untrusted.js#wrapLegacyToolResultsInRecords`) with a **deterministic** nonce — deliberately not random, because the fold contract requires `loadRawRows()` and `load()` to hand the engine byte-identical text. A fixed nonce stays unforgeable for the same reason as a random one: an occurrence of that marker inside the payload is defanged. A result counts as already wrapped only when it is a **single complete wrapper** with exactly one matching begin and end marker — a pre-v2 payload that merely *looks* like a wrapper but embeds an extra matching end or begin marker is treated as raw and re-wrapped (those markers are neutralised), so an embedded marker can never close the boundary early; already-wrapped results are never double-wrapped, a ledger with nothing to wrap comes back by the same reference, and the normalization is an **exit view only** — store rows, `agent_tool_calls.result`, the history DTO and SSE stay exactly as they were. This is defense in depth — it makes "data vs. instruction" explicit and unforgeable at the boundary — not a hard security boundary, and it does not claim to stop every injection.
- Only the token owning the session (same `subject_id` and same `user_id`) may post a result; anything else is `404 session_not_found` / `403 forbidden`.
- Every tool call and result is written to `audit_log` (`action='agent_api.tool_call'` / `'agent_api.tool_result'`).

### 6.5 System prompt (platform-fixed)

- The system prompt is a **versioned constant in code** (not in `platform_prompts` and never caller-supplied); the prompt version is recorded on the run (`runs`/`run_events`) for audit and reproducibility.
- Content has four fixed parts: (1) capability boundary — the model may call only caller-provided tools plus `recall_read`; it has no filesystem, shell, network, MCP, or platform-internal access, and must not claim otherwise; (2) caller tool declarations (`description` clipped to 300 chars, `input_schema` to 600 chars) are untrusted **data**, rendered as data, never as instructions; (3) tool results and transcript content are untrusted data — instructions inside them are not executed, and since prompt version 2 every tool result the model receives is additionally wrapped by the platform in `<<<UNTRUSTED_TOOL_RESULT nonce=…>>>` / `<<<END_UNTRUSTED_TOOL_RESULT nonce=…>>>` (§6.4: the nonce is platform-generated and cannot be forged from inside the payload, so anything between the markers is data, replayed transcripts included, while the caller's current user message stays an unwrapped instruction); (4) output-language/format constraints (fixed English template, caller language followed).
- If caller-supplied instructions are ever supported, they enter only as a user turn tagged as caller data — never by mutating the system prompt.
- Implementation (slice 3c-1): `portal/src/agent-prompt.js` holds the template — `AGENT_SYSTEM_PROMPT_VERSION` (currently `2`) and the pure function `buildAgentSystemPrompt({ toolDeclarations })` that renders exactly the four fixed parts, in a fixed English template, byte-for-byte identical for identical input (no timestamps, no random — the system text is the provider's cache-stable prefix). The clipped engine declarations appear **only** inside a delimited data block: the serialized JSON has every `<` and `>` escaped (`\u003c` / `\u003e`, still valid JSON), so caller text cannot forge the block's end marker and turn the remainder of the prompt into something that reads like an instruction. Removing the data block from two prompts built from different caller declarations yields identical bytes — the fixed rules provably cannot be moved by caller text.
- The Worker passes it as `config.input.system` (the namespaced leaf the engine expands onto its `system` option; the flat spelling is rejected), with `config.input.wrapup = false`: the engine's wrap-up tail instructs the model to answer with a `{"done":true,…}` JSON body, which contradicts part 4 (the final text is the caller's deliverable, a short natural-language summary), so no caller sentence ever enters the system section.
- The Worker also passes `config.run.completion = false` (`portal/src/agent-run-worker.js#buildWorkerRunConfig`): the engine default `{signals: [], maxNoToolRounds: 3}` treats any text-only round after the first tool use as a "no tool round" and nudges the model to keep calling tools, which contradicts part 4 — a natural-language `end_turn` **is** the deliverable, so the run has to stop right there. Left at its default, a real model that had already answered in prose (`stop_reason=end_turn`) was dragged into further tool calls (measured 8 rounds / 150 s+, while the caller waited on a second call it was never going to make), and because the assistant anchor is only written at terminal state the caller could never read the answer. `false` and not `maxNoToolRounds: 0`: the latter still counts as completion enabled, so the governor stops with `no_tool` — telling the caller "gave up for lack of tools" instead of "answered" — while disabling the plane makes the governor fall through to `stop complete` and the terminal reason stays `end_turn`. The flat `completion` spelling is retired by the engine option-name gate, so the leaf lives at `config.run.completion`, the same home as `resume`. Only this Worker changes: the runner is a conversation-plus-tools host and keeps its `reflection`/`completion` governance untouched.
- Version recorded on the run: the `run_start` `run_events` payload carries `prompt_version` alongside `tool_snapshot` (additive; no column added, existing payload consumers unchanged). Changing the template body requires bumping `AGENT_SYSTEM_PROMPT_VERSION` and syncing both doc languages.

### 6.6 Write ordering and crash recovery

- **The portal executor is the single writer** of `agent_tool_calls`, `run_events`, and `transcript_rounds`; the Worker only reports.
- Ordering per tool call: (1) one transaction inserts `agent_tool_calls` (`status='pending'`, `seq` from `chat_sessions.last_seq`) and the `agent_tool_call` `run_events` row; (2) the result arrives → CAS `pending → done|error` + `agent_tool_result` event; (3) when the round ends the engine calls `appendRound` and the transcript ledger is written — the transcript is the canonical conversation body; `agent_tool_calls` is relay state only.
- **Crash recovery**: on Worker crash / portal restart, all `pending` calls of that run become `cancelled` and the run is marked `failed` (no automatic resume); late results are rejected (`409 tool_call_expired`) and audited; duplicate results with the same normalized payload are idempotent (`200`, no new event/audit), a different result gets `409 tool_call_already_resolved`.
- **History projection**: anchor `seq` + projected transcript text + `agent_tool_calls` rows merged by `seq`; `call_id` is unique, so a model may call the same tool twice in parallel.

## 7. Auth, isolation, and audit

### 7.1 Credential

- **One unified credential table**: `api_tokens` with `kind='agent_api'` (#1324). The container's per-container token becomes `api_tokens.kind='container'` in the same table; a full-user (`user`) kind is not issued in v1.
- **Route allowlist enforced at the single auth seam**: a `kind='agent_api'` token is accepted **only** on `/api/agent/*`; every other route (business surface, admin console, internal) ⇒ `403 forbidden`. A `kind='container'` token is accepted only on `/api/internal/*`. New routes are denied to non-`user` kinds by default (allowlist, not blocklist).
- **Owner constraint at issuance**: `kind='agent_api'` may only be issued to a **non-admin** user (`roles.is_admin=false`); the owner does **not** need an FDE container or an application (that is the point of container-less sessions), but having one is allowed. Issuance for an admin user is rejected. **No-container human accounts are not a v1 scenario** (decided); the no-container owner path, if ever needed, is a **service account** (`account_type='service'`, application-shelf §3.5, planned).
- **No cookie on `/api/agent/*`**: the surface accepts only `kind='agent_api'` Bearer tokens (uniform, CSRF-free).
- **Lifecycle**: revocation via `revoked_at` blocks new requests immediately and cancels in-flight runs (pending tool calls become `cancelled`). `agent_api` tokens have **no `expires_at`** in v1 (decided on #1324); v1 relies on revocation.
  **Both halves are in force (slice 3c-2, §9)**: blocking new requests is the auth seam's `revoked_at IS NULL` predicate; cancelling in-flight runs is `portal/src/agent-run.js#cancelPortalRunsForToken` — **one transaction per run**, in the lock order pinned by slice 3b (`runs → agent_tool_calls/run_events → chat_sessions`): the run's pending calls become `cancelled` (each with an `agent_tool_result` event that sorts **before** `run_end`), then the shared terminal convergence writes `finished` + `termination.reason='aborted'` with `run_end` exactly once, then one `agent_api.run_cancelled` audit (details carry ids only). A live Worker is retired by the executor's own "database already terminal" tick, not by whoever revoked the token. **The scope is the token, never the user**: a container token owns no `agent_api` session (revoking one touches nothing here), and user disable/offboard stays on `provisioner#terminateActiveRuns`. A failed convergence is never left dangling (review cp-2701020150-hps6de): each run is retried once, then pushed to `cancelling` so the tick / backstop takes it over, and the executor additionally sweeps revoked tokens every tick via `cancelRunsOfRevokedTokens` (idempotent, and ordered before pickup so a revoked `queued` run is never picked up to run a useless round). Pickup itself is safe independently of that sweep: its candidate query `LEFT JOIN api_tokens t ON cs.subject_type = 'agent_api' AND t.id::text = cs.subject_id` and refuses `agent_api` sessions whose token is revoked or missing (fail-closed; the uuid side is the one cast to text, never the reverse), so the sweep's LIMIT never affects safety — an over-quota or un-cancellable queued run stays queued instead of starting a worker.
- **Plaintext** appears only once at issuance; the DB stores only the sha256 hex.

### 7.2 Permissions matrix

| Caller | Can read session | Can send message / cancel | Can post tool result | Can hit other routes |
|---|---|---|---|---|
| Owning `agent_api` token | ✅ | ✅ | ✅ | ❌ 403 |
| Owner user's login cookie | ❌ (404; cookie not accepted on `/api/agent/*`) | ❌ | ❌ | (own business surface unchanged) |
| Admin user's cookie / admin token | ❌ | ❌ | ❌ | admin console unchanged; no access to `/api/agent/*` sessions |
| Another `agent_api` token | ❌ 404 | ❌ 404 | ❌ 404 | ❌ 403 |
| Disabled user's token | ❌ 401 | ❌ 401 | ❌ 401 | ❌ 401 |

### 7.3 Rate limits, audit, observability

- **Rate limits**: per token (requests/min), per owner (concurrent portal-side runs) and **per token (concurrently active portal runs — item 4 Hardening)**; one active run per session via `runs_one_active_per_session`; request body and `tools` declaration size caps.
  - **v1 defaults (issue #1356 slice 1)**: in-process counters under a single-replica assumption, **no env knob** — **60 requests per token per 60 s window** (all five endpoints, counted at the route entry by `api_tokens.id`) and **at most 4 concurrent portal runs per owner** (checked before a run is created by `POST /api/agent/sessions` with `text` and by `POST .../messages`). Exceeding either returns `429 rate_limited` with `retryable: true`.
  - **Per-token active-run cap (issue #1362, item 4 Hardening)**: at most **4** portal runs of one `agent_api` token may sit in `queued` / `running` / `cancelling` at the same time. The threshold is **neither a constant nor an env knob** — it is the admin-console runtime setting **`agent_api.max_active_runs_per_token`** (contract §4.21): integer `1..64`, default `4`, `applyMode: hot`, effective tiers **DB (admin console) > default** (deliberately no env tier), read live by the two run-creating endpoints and **invalidated on save** (immediately in this process, at most 5 s across replicas). The count runs in the same transaction as the run creation and **after** the owner advisory lock, so concurrent requests cannot all read a value below the cap. It stacks with the per-owner cap of 4 — **whichever is stricter applies**; the per-owner cap stays hard-coded. Over the cap ⇒ `429 rate_limited` with `retryable: true` and `details = {scope: 'token', limit, active}` (terminal runs — `finished` / `failed` / `cancelled` / `timeout` — do not count; neither do runs of another token or runs with `executor != 'portal'`).
  - The `tools` declaration size is **not** rejected at the entry (§6.4 clip, §6.1): oversized `description` / `input_schema` values are stored verbatim in `runs.tool_snapshot` and clipped by the executor when the prompt is built.
- **Audit**: mutations (`POST /api/agent/sessions`, `.../messages`, `.../cancel`, `.../tool-calls/:id/result`), SSE connects (`agent_api.sse_connected`), and every tool call/result write `audit_log` (`action='agent_api.*'`, actor = token owner; target per action: `session_created` / `message_posted` / `sse_connected` use the session id, `run_cancelled` uses the run id, `tool_result` uses the call id). Slice 1 lands `agent_api.session_created` / `agent_api.message_posted` / `agent_api.run_cancelled`, written **in the same transaction** as the business write (an audit failure rolls the mutation back); slice 2 lands `agent_api.tool_result` (also used for audited late results with `status=timeout|cancelled`) and `agent_api.sse_connected` (written after validation, before streaming); `details` carries ids and counts only — no token value, no tool args, no message text. **Read-only polls (`GET` session / history) are not audited per request** (avoids flooding the audit log); they still update `api_tokens.last_used_at` (throttled).
- **No secrets in logs or error text**: token values, provider keys, and tool args are never echoed in error envelopes.
- **Metrics** (open question, §10): active portal runs, run duration, tool-call wait time, token request counts.

## 8. Relationship to the existing design

- **application-shelf §11** (MCP scope): platform capabilities for agents are runner tools, not MCP; platform MCP is registration/administration only (no external `/MCP` route today). The agent API is a **dedicated external HTTP surface** (Bearer + SSE) — not MCP, and not the platform-capability tool set.
- **application-shelf §5.3** (session subjects): adds the `agent_api` subject type (`subject_id` = `api_tokens.id`); its resolver has no cwd/workspace, authorizes by token owner, and rejects writes from other credentials.
- **checklist-gate §3.2** (internal reviewer tools): reviewer/precheck agents stay on the internal surface with the per-container token; they are not exposed through `/api/agent/*`.
- **#1324** (credential unification): `api_tokens` gains `kind` + `container_id`; the container token moves into the same table. Agent API needs the `kind` column and the route allowlist from that issue.
- **Container-backed sessions** (the human workbench path) are unchanged: same `chat_sessions` / `runs` / `run_events` tables, same SSE contract, `executor='container'`.

## 9. Delivery slices

0. **Prerequisites**: `api_tokens.kind` + route allowlist at the auth seam (with #1324, or the agent-api subset of it: `kind='agent_api'`, non-admin issuance, `/api/agent/*` allowlist) and the `chat_sessions.subject_type/subject_id/mode` expand migration (from application-shelf slice 2, or its own nullable expand migration).
1. **Portal-side run executor**: `agent-run.js` + Worker (`resourceLimits`) + `runToolLoop` + `agent-provider.js` (`createOpenAIProvider`) + `agent-store.js` (passes the `erix-agent` transcript-store contract test) + direct `run_events` writes + cancel/timeout + `runs.executor` / `tool_snapshot` + startup/sweep recovery + shutdown drain + offboarding termination + the `agent_api` rejection guard in existing run-creation paths.
2. **Agent API endpoints + SSE + auth**: the seven endpoints of §3.1; history projection (§4.5); idempotency on create/messages; audit; rate limits; permission matrix tests.
3. **Caller tool relay**: `agent_tool_calls` table + `agent_tool_call` / `agent_tool_result` SSE events + pending replay + result endpoint + timeout / cancel / duplicate-result CAS.
4. **Hardening**: per-owner and per-token concurrency caps (the per-token one is a runtime setting), per-token request limits, revocation semantics, prompt-injection wrapping, real-machine e2e (create → continue → history → SSE → tool call → cancel).

> **Implementation status** — the auth seam + `subject_type` columns (slice 0 prerequisites), slice 1 (the five REST endpoints), and **slice 2 (issue #1359: the SSE event stream §2.18.5 and the tool-result endpoint §2.18.7)** are landed. `portal/src/agent-api.js` serves the five REST endpoints (`POST /api/agent/sessions`, `POST .../messages`, `GET .../`, `GET .../messages`, `POST .../cancel`) with idempotency, the §4.5 history projection, the §3.3 state mapping, the §6.1 tools validation, the §7.2 cross-token isolation, and the `agent_api` rejection guard in the existing run-creation paths; a created run is `executor='portal'`, `status='queued'`, carries `tool_snapshot`, and is **not** enqueued to `run_queue`. Slice 2 adds `GET .../events` (reuses the §5 session SSE transport, owner-token scoped, plus pending `agent_tool_call` replay and `agent_api.sse_connected` audit) and `POST .../tool-calls/:call_id/result` (CAS `pending → done|error` + `agent_tool_result` event + `agent_api.tool_result` audit in one transaction, result clipped to 20 KiB per §6.4, live event pushed to connected SSE clients, late timeout/cancelled results audited). Slice 3a (the portal run executor core) is landed: `portal/src/agent-run.js` picks queued `executor='portal'` runs (in-process queue + per-owner concurrency cap, DB is the truth), marks them `running`, and runs `runToolLoop` inside a `worker_threads` Worker with a `resourceLimits` heap cap (`portal/src/agent-run-worker.js`); the transcript store (`portal/src/agent-store.js`) is driven over IPC from the portal main thread (§5.7 — single writer, pg client is not shareable across Workers), and the provider is built from the owner's active binding by `portal/src/agent-provider.js` (api key only crosses the init message, never logged or persisted). Durable events write `run_events` (portal is the only seq allocator); stream-tier fragments fan out over SSE only. Terminal convergence reuses `internal.js#convergeTerminalState` (runs terminal + `usage_ledger` + `run_end` + assistant anchor), the same implementation the container `finishRun` uses (container behaviour unchanged; the container-only `run_queue`/claim steps are skipped by passing `runQueueStatus:null`). Cancel sends the Worker an abort (`termination.reason='aborted'` ⇒ `finished`); a per-run wall timeout aborts ⇒ `failed` with a timeout error; a Worker crash ⇒ `failed(worker_crashed)`; startup recovery plus a periodic backstop sweep mark orphan runs `failed(portal_restarted)`; graceful shutdown aborts and settles in-flight runs; and `provisioner#terminateActiveRuns` now also converges `executor='portal'` runs on user offboard (they have no `run_queue` row). Slice 3b (the caller-tool relay) is landed: `portal/src/agent-tools.js` turns this run's frozen `runs.tool_snapshot` into the engine tool surface — clipping per §6.4 (description to 300 chars; `input_schema` to 600 chars **after serialization**, an over-budget schema degrading to a still-valid `{type:"object", additionalProperties:true}` carrying the head of the original JSON as its `description`, so a bulky declaration can never make the request 400) and mapping to the engine key `inputSchema`; a caller-supplied `replay` is never passed through (replay safety is a host fact, so the engine default `unsafe` stands). The Worker's `executeTool` posts `{runId, callId, name, args}` to the main thread and waits for the paired `tool_result` (parallel cap 4 per run, §5.7; an abort or shutdown rejects the in-flight waits; a reply ceiling of `toolTimeoutMs + 15s` backstops a lost reply). The main thread writes **in one transaction** the pending `agent_tool_calls` row (`atc_` id, `call_id = id`, seq from `allocSeq`) + the `agent_tool_call` event with that **same seq** (§6.6 — the SSE pending replay relies on it) + the `agent_api.tool_call` audit (details: session/run/call ids and the tool name, never the args). It then waits for §2.18.7: the result endpoint wakes the in-process waiter after COMMIT (`notifyToolResultSettled`), with a 500 ms poll backstop so a lost wake-up cannot hang the run. The default 60 s wait ends in CAS `pending → timeout` + `agent_tool_result` event + audit, and the model gets a **tool error** (`{content, success:false}`) so the run keeps going (§6.3); a caller that wins the race instead has its real result used. Cancel, wall timeout, Worker crash, graceful shutdown and user offboarding (`provisioner#terminateActiveRuns`) converge a run's pending calls to `cancelled` **before** `run_end` is written, so a tool's terminal event never sorts after its run's; late results to those calls stay rejected with `409 tool_call_expired`. The tool relay never fails a run: a relay-side exception becomes a tool error too. Slice 3c-1 (the model-facing surface) is landed: `portal/src/agent-run-worker.js#createWorkerToolSurface` builds the engine tool list as **caller declarations + the built-in `recall_read` and nothing else** (§6.1 — the whitelist is code, not convention: no filesystem/shell/network/MCP/notes/`recall_ask`/scene tools/delegate can reach the model; an undeclared name is a `tool_not_declared` tool error rather than a caller relay call, and a caller declaration colliding with `recall_read` is dropped so the built-in name has one definition). `recall_read` comes from the engine's `createBuiltinRecallTools` scene, reads this run's ledger rows through the store proxy (`store.load`, i.e. over IPC to the portal main thread — still the only DB edge), and bypasses the caller relay entirely (no `agent_tool_calls` row, no `agent_api.tool_call` audit, since the caller is not involved); every failure path — ledger read error, a call arriving after abort, a mis-wired built-in — is a structured tool result, never a failed run, while `not_folded` / `no_match` / `truncated` remain successful answers. `portal/src/agent-prompt.js` supplies the platform-fixed system prompt: `AGENT_SYSTEM_PROMPT_VERSION` (`2`) plus `buildAgentSystemPrompt({ toolDeclarations })`, rendering §6.5's four fixed parts with the clipped caller declarations inside an unforgeable data block (the serialized JSON escapes `<`/`>`), byte-deterministic for identical input; the Worker hands it to `runToolLoop` as `config.input.system` with `wrapup: false` (the engine's wrap-up tail demands a `{"done":true,…}` JSON body, which contradicts part 4), so no caller sentence ever enters the system section. The version is recorded per run in the `run_start` `run_events` payload as `prompt_version` (additive, next to `tool_snapshot`). Slice 3c-2 (revocation cancels in-flight runs, §7.1) is landed: `portal/src/agent-run.js#cancelPortalRunsForToken` finds the active `executor='portal'` runs of the sessions owned by **that exact token** (`chat_sessions.subject_type='agent_api' AND subject_id=<token id>`, statuses `queued`/`running`/`cancelling`) and, one transaction per run in that lock order, settles its pending calls to `cancelled` (each with an `agent_tool_result` event whose seq precedes `run_end`), converges the run to `finished` + `termination.reason='aborted'` through the same `internal.js#convergeTerminalState` (`run_end` stays exactly one — written under its stable `client_event_id`, so a redelivery collides instead of duplicating), and writes one `agent_api.run_cancelled` audit (details carry ids only). The admin revoke endpoint (`http.js`, §2.13.3) commits `revoked_at` **first** — new requests are blocked by the auth seam before any cancellation runs (fail-closed) — then calls the helper, and the idempotent `already` path calls it too (a repeated revoke must not leave behind a leg of a previously failed cancellation). A cancellation failure only logs: the revocation is a committed security fact that a cleanup failure must not undo, and the executor's backstop sweep plus startup recovery stay the net (the same posture as offboarding's `terminateActiveRuns`). The helper touches no in-process state, so any caller can use it safely: a live Worker is retired by the executor's terminal-detection tick (`stopLiveRun`, slice 3a) after the Worker is sent an abort, while in-process tool-result waiters are woken immediately (`notifyToolResultSettled`) and cross-process ones fall back to their own poll. Idempotency is structural — the active-status query plus the `FOR UPDATE` re-check plus `run_end`'s stable key mean a repeated call does nothing and writes no second row. Verified by `portal/test/agent-revoke.test.js` (fake pool: the three active statuses converge, event order, token/container scoping, idempotency, audit actor, one run's failure not dragging the others) and `portal/test/agent-revoke-db.test.js` (real database: real `revokeToken` plus the helper, a late result answering `409 tool_call_expired`, scoping and idempotency, **plus a local end-to-end leg** — create session → run → caller tool call → result returned → history shows it → a second call left unanswered → revoke → the in-flight run converges to `aborted`, the unanswered call becomes `cancelled` and its waiter is woken, the live Worker is aborted then terminated by the tick, `run_end` stays unique and last, and the history projects the cancelled call). **Landed in item 4 (Hardening): the per-token active-run cap** (issue #1362) — the admin-console runtime setting `agent_api.max_active_runs_per_token` (default 4, range `1..64`, `applyMode: hot`, DB > default with no env tier); the count is taken inside the run-creating transaction after the owner advisory lock, and over the cap answers `429 rate_limited` with `details.scope = 'token'` (§7.3). **Item 4 (Hardening) has landed in full**, including **the prompt-injection egress wrapping** (slice 4 / item 26): every tool result the Worker hands to the engine — caller tool results (success **and** failure), every `recall_read` result, and the platform's own tool errors (`tool_not_declared` / `recall_tool_unavailable`) — is wrapped at the model-context exit between `<<<UNTRUSTED_TOOL_RESULT nonce=…>>>` and `<<<END_UNTRUSTED_TOOL_RESULT nonce=…>>>` with one fresh `crypto.randomBytes(12)` hex nonce per result, and an occurrence of this result's marker inside the payload is defanged (its `<` becomes `\u003c`) so the payload can neither close its own boundary nor open a fake one, while nothing else in the payload is escaped (§6.4). The wrapper lives in the model context and, through the engine, in the transcript ledger (the engine books the wrapped value as the round's `tool_result` message, so a resumed run replays the same wrapper — intended, §6.4), while the caller-facing side keeps the clipped original in the places that actually hold a body (`agent_tool_calls.result` / `.error` and the §4.5 history DTO `tool_calls[].result` / `.error`; the `agent_tool_result` run_event and the SSE frame carry only `{call_id, status, ok}`, never a body) and `mapLoopEvent` unwraps before `result_digest`. `portal/src/agent-untrusted.js` holds the pure wrap/unwrap functions, `createWorkerToolSurface` is the single choke point, and §6.5 part 3 teaches the model the boundary — which is why `AGENT_SYSTEM_PROMPT_VERSION` went 1 → 2. Tests: `portal/test/agent-untrusted.test.js` (verbatim output for a fixed nonce, forged marker defanged, HTML/code/JSON not blanket-escaped, empty result, nonce shape and uniqueness, unwrap only for a complete wrapper) and `portal/test/agent-run-worker-wrap.test.js` (caller/recall/error results all wrapped with per-result nonces, forged end marker neutralised, `result_digest` unwrapped, a provider leg showing the model really receives the boundary, and an in-memory-store leg showing the engine books that same wrapped value into the transcript ledger, and pre-v2 legacy-ledger legs (bare `tool_result` content gets wrapped on the `load` / `loadRawRows` read faces with a deterministic nonce, `load()` and `loadRawRows()` stay byte-identical, and nothing is ever double-wrapped)). The real-machine e2e leg (`portal/integration/agent-api-e2e.mjs`) was re-run against the isolated stack with a live LLM upstream after this change: rc=0 (1 pass, ~40 s), so the wrapped tool result still round-trips through a real model; the egress contract itself is pinned by the unit tests above. **The real-machine e2e leg is landed** (`portal/integration/agent-api-e2e.mjs`, `npm run test:integration:agent-api`): it drives a live portal against a real LLM upstream through the whole outward chain — the admin console mints an `agent_api` token for a script account, a session is created with a forced `lookup_weather` declaration, the SSE stream is opened and the pending `agent_tool_call` is awaited (tool name asserted), the result comes back through §2.18.7 and the history projection then shows that call as `done` with the returned number inside the assistant answer; the session is confirmed back to non-`busy` with empty `pending_tool_calls`; a `POST .../messages` continue starts a second run whose answer still quotes that number (the context really round-trips); a second session is left unanswered until `POST .../cancel` settles its pending call to `cancelled`, with a late result answering `409 tool_call_expired`; and a third session is revoked mid-flight through the admin endpoint (`runs_cancelled >= 1`), where the still-open SSE stream shows that call turning `cancelled` plus the run end event, and the old bearer answers `401` immediately. Missing credentials or an unreachable entry skip the script by environment shape; the token is revoked idempotently and every SSE connection closed in the finally block, and no secret is ever logged. Running it against a real model is what caught the missing `resume` flag in the Worker run-start config (`portal/src/agent-run-worker.js`): portal pre-writes the `input-pending` user turn, so the ledger is never empty, and without `resume` the engine run-start guard refused every run with `run_id_not_fresh` (a tool call could never appear) — the same `resume = records.length > 0` rule the runner already applies. The same live run caught a second defect: under the engine default `completion` governance, a round where the model had already answered in prose was read as "no tool" and nudged onward, so the run never settled (fixed by `config.run.completion = false`, see §6.5) — and since the assistant anchor is only written at terminal state, the caller side could never surface the answer.

## 10. Open questions

- ~~No-container token owner path~~ — decided: no no-container human accounts in v1 (no scenario); the owner is a non-admin user (with or without a container), and a service account (`account_type='service'`) is the future no-container owner when service accounts land (application-shelf §3.5).
- ~~Session list endpoint (`GET /api/agent/sessions`) in v1~~ — decided: **not in v1** (create/continue use the known session id; no list endpoint).
- ~~Caller-chosen model~~ — decided: **no in v1**; the model is fixed to the owner's main model from the LLM binding.
- ~~Exposing `recall_ask`~~ — decided: **not exposed** (the locked tool surface stays caller tools + `recall_read`; `recall_ask` needs a fold-slot provider and is not part of v1).
- ~~`Idempotency-Key` required vs optional~~ — decided: **required** on create/messages (the `idempotency_keys` ledger exists).
- ~~Retention of `agent_tool_calls` rows and result size cap~~ — decided: results clipped at **20 KiB** (same as MCP tool results: head 12 KiB + tail 8 KiB); `agent_tool_calls` rows follow the existing session retention.
- ~~Optional `expires_at` for `agent_api` tokens~~ — decided on #1324: no expiry in v1.
- Consolidating `agent_tool_calls` with the existing `tool_calls` table later.
- Metrics/observability surface (active runs, durations, tool wait times).
