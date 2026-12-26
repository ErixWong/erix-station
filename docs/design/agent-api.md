# Agent API: External Agent Capability Surface (Design Draft)

> English (authoritative) · [简体中文](agent-api.zh.md)

> Status: **design draft, open for review**. Related: umbrella #1244 (application registry / bookshelf), #1245 (platform-capability MCP scope).
> This document defines the `/api/agent/*` surface that lets other projects use this platform as an agent capability: create a session, continue it without resending history, query it, fetch the full history, and stream events over SSE. Sessions run **without an FDE container** (portal-side library executor) and their history lives in the existing session tables.

## 1. Scope and non-goals

**In scope**

- An external HTTP API surface under `/api/agent/*`, authenticated by Bearer token, with an SSE event stream.
- Session operations: create, continue (append a message; the caller never resends the history), query session state, fetch the full history, cancel the active run.
- **Caller-provided tools**: declared by the caller per run and executed **by the caller**; the platform only relays tool calls and results.
- **Container-less execution**: the run loop executes in the portal process as a library (`erix-agent` `runToolLoop`), with no FDE container, no application binding, and no workspace.
- Session history stored in this project's **existing** tables (`chat_sessions` / `messages` / `run_events` / `runs`), plus one new `agent_tool_calls` table for caller tool calls.

**Non-goals (v1)**

- MCP-ization of platform capabilities; `/MCP` stays a separate external surface (application-shelf §11). The agent API is **not** MCP.
- Platform capability tools for agents (ports / docs / evaluation / approvals / checklist gates).
- Human approval workflows, multi-tenant sharing, cross-user session access.
- Container-side tool surface for these sessions: **no** file tools, **no** shell, **no** skills, **no** notes, **no** delegation, **no** MCP gateway.
- A second session store or a second event stream: history and events reuse the existing tables and the existing SSE contract shape.
- Container-backed execution for agent API sessions (see §5.1 for the hard constraint that keeps this closed).

## 2. Core decisions

| Topic | Decision |
|---|---|
| Surface | `/api/agent/*`, Bearer token, SSE for events |
| Credential | Reuse `api_tokens` (admin-signed, bound to a user); enable the route flag (`TOKEN_ROUTES_ENABLED`); the credential is accepted only on `/api/agent/*`; `X-Auth-Method: api_token` |
| Session identity | `chat_sessions.subject_type = 'agent_api'`, `subject_id` = `api_tokens.id` (the credential that owns the session), `mode = 'writable'`, `cwd` NULL, `project_id` NULL, `origin = 'agent_api'` |
| Execution | Container-less: portal-side library executor (`erix-agent` `runToolLoop` inside a `worker_threads` Worker); no `run_queue` row, no container |
| Tool surface | Locked whitelist: **caller-provided tools** (executed by the caller) + `recall_read` only |
| History | Existing `chat_sessions` / `messages` / `run_events` / `runs` + new `agent_tool_calls` |
| Events | Reuse `run_events` + the existing `Last-Event-ID` / `after_seq` replay cursor; `tool.call` carries `call_id` and is replayable |
| Session state exposed | `idle` \| `busy` \| `done` \| `error` (mapped from the run status, never the raw internal state machine) |

## 3. API surface

### 3.1 Endpoints

| Method + path | Purpose | Request | Response |
|---|---|---|---|
| `POST /api/agent/sessions` | Create a session (optionally start the first run) | `{text?, model?, tools?}` | `202 {session_id, run_id?, state}` |
| `POST /api/agent/sessions/:id/messages` | **Continue** a session (new message only, no history) | `{text, tools?}` | `202 {run_id, state}` |
| `GET /api/agent/sessions/:id` | Query session state | — | `200 {session_id, title, model, state, last_seq, current_run?, last_answer?}` |
| `GET /api/agent/sessions/:id/messages` | Fetch the **full history** | `?after_seq=&limit=` | `200 {messages[], tool_calls[], last_seq}` |
| `GET /api/agent/sessions/:id/events` | **SSE** event stream (cursor replay) | `Last-Event-ID` / `?after_seq=` | `text/event-stream` |
| `POST /api/agent/sessions/:id/cancel` | Cancel the active run | — | `202 {run_id, state}` |
| `POST /api/agent/sessions/:id/tool-calls/:call_id/result` | Return a caller tool result | `{ok, content, error?}` | `200 {call_id, status}` |

A session list endpoint (`GET /api/agent/sessions`) is **not** part of v1 (see §10).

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

Continue a session (no history is sent; the platform builds the context from its own tables):

```jsonc
POST /api/agent/sessions/:id/messages
{ "text": "再看一下按周分布", "tools": [ /* per-run tool declaration, required */ ] }
→ 202 { "run_id": "…", "state": "busy" }
```

Fetch the full history:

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

The caller sees a 4-state view derived from the run status; the internal state machine is not exposed:

| Exposed state | Meaning |
|---|---|
| `idle` | Session exists, no active run, never finished a run yet (fresh session without `text`) |
| `busy` | A run is queued / running / waiting for a caller tool result |
| `done` | No active run and the last run finished normally |
| `error` | No active run and the last run ended in `failed` / `aborted` (termination reason is in the run record) |

### 3.4 SSE event stream

- Same transport semantics as the existing session stream: **SSE, not WebSocket**; events land in `run_events` first, the portal reads them from the DB and streams them out; `seq` is allocated by the existing per-session allocator and is strictly monotonic (skipped numbers are legal, they are not lost events).
- Reconnect with `Last-Event-ID` (or `?after_seq=`) replays everything after that cursor.
- Event types are the existing `run_events` types (`run_start`, `assistant_delta`, `tool_call`, `round_end`, `run_end`, …) — **additive**: a caller ignores types it does not know.
- **`tool.call`** (new, additive) carries `call_id`, `tool`, `args`; it must be replayable on reconnect so a caller never misses a pending tool call.
- A stream closes when the run reaches a terminal state; a new run on the same session is a new stream (the caller reconnects with the cursor).

### 3.5 Error codes

Envelope follows `docs/api/portal.md` §1.1 (`{code, message, retryable, details}`). New codes for this surface:

| HTTP | Code | Meaning |
|---|---|---|
| 400 | `validation_failed` | Body / params invalid (existing code) |
| 401 | `unauthorized` | Missing / unknown / revoked Bearer token (existing code) |
| 403 | `forbidden` | Token valid but the target session belongs to another credential/user |
| 404 | `session_not_found` / `tool_call_not_found` | Unknown id |
| 409 | `run_in_progress` | A run is already active on this session (existing code) |
| 409 | `no_active_run` | Cancel with no active run (existing code) |
| 409 | `llm_not_configured` | The token owner has no active LLM binding (existing code) |
| 409 | `tool_call_already_resolved` | A result for this `call_id` was already recorded |
| 409 | `tool_call_expired` | The tool call already timed out / was cancelled |
| 429 | `rate_limited` | Per-token / per-session rate limit (existing code) |
| 502 | `llm_upstream_failed` | Model call failed (existing code) |

## 4. Session and data model

### 4.1 `chat_sessions`

- `subject_type = 'agent_api'`, `subject_id = api_tokens.id` (the credential), `mode = 'writable'`.
- `cwd` NULL, `project_id` NULL — an agent API session has **no workspace, no container, no application**.
- `origin = 'agent_api'` (so existing views can exclude these sessions from the human workbench lists).
- `user_id` = the token's owner (the session belongs to a real user for ownership, billing and audit).

### 4.2 `runs`

- Add one column: `executor text NOT NULL DEFAULT 'container'` (`'container'` for existing runs, `'portal'` for agent API runs).
- An agent API run inserts **no `run_queue` row** (nothing claims it: the portal executor runs it directly) and has no container reference.
- Everything else (status, termination, rounds, usage, error, timestamps) reuses the existing columns; `runs_one_active_per_session` still applies.

### 4.3 `agent_tool_calls`

- `id` (ordered ID, prefix `atc`; register the prefix in `docs/data/model.md`), `call_id` (= `id`), `session_id`, `run_id`, `tool_name`, `args` JSONB, `status` (`pending` | `done` | `error` | `timeout` | `cancelled`), `result` JSONB, `error` JSONB, `created_at`, `completed_at`.
- Partial unique index: at most one `pending` row per `(run_id, tool_name)` is **not** enforced (a model may call the same tool twice in parallel) — uniqueness is on `call_id` only.
- `seq` is assigned from the same per-session allocator when the tool call is persisted, so it participates in the history cursor.

### 4.4 Per-run tool snapshot

- The caller's `tools` declaration is stored on the run (`runs.tool_snapshot jsonb`) at run creation; it is the authority for that run's tool surface and is returned in the history so the transcript is reproducible.
- The built-in part of the surface is fixed by code (see §6.1) and is not stored per run.

### 4.5 History projection

- `messages` = user / assistant turns (existing table).
- `tool_calls` = `agent_tool_calls` rows ordered by `seq`.
- `GET /api/agent/sessions/:id/messages` merges both by `seq` cursor; `last_seq` is `chat_sessions.last_seq`.

## 5. Execution: container-less run

### 5.1 Where the run executes

The run loop executes **in the portal process** as a library:

- `import { runToolLoop } from 'erix-agent'` — the engine is already a portal runtime dependency (root `package.json`).
- Executed inside a `node:worker_threads` Worker: no container, but a crash boundary (an exception / OOM in one run does not take down the portal HTTP process) and the event loop stays free.
- **No `run_queue`, no `agentd`, no lease, no heartbeat**: the portal is both the enqueuer and the executor.
- **Single-replica assumption** (same caveat as `coach-loop.js`): more than one portal replica would run the same run twice; this must be enforced before multi-replica deployment.

**Hard constraint (the container trust boundary stays intact):** an agent API run has **no container-side execution capability**. The tool surface is locked to caller-provided tools (executed by the caller) + `recall_read` (reads the session transcript from the DB). If a container-side capability (file / shell / skills / notes / delegation / MCP gateway) is ever added to this surface, the run must move to the container execution path — that is the reason the whitelist is code-enforced, not a convention.

### 5.2 Components

| File | Responsibility |
|---|---|
| `portal/src/agent-run.js` | Portal-side run executor: picks a queued agent run, spawns the Worker, owns cancel/timeout, writes terminal state |
| `portal/src/agent-provider.js` | Wraps `llm-chat.js` into the provider interface `runToolLoop` expects; resolves the model from the owner's LLM binding |
| `portal/src/agent-store.js` | Direct-DB `TranscriptStore` adapter (same contract as `runner/lib/store.js`, minus IPC); validated against `erix-agent`'s transcript-store contract test |
| `portal/src/agent-api.js` | `/api/agent/*` routes, request validation, authorization, rate limits, audit |
| `portal/src/agent-tools.js` | Caller tool declaration validation + relay (persist `agent_tool_calls`, emit `tool.call`, wait for result) |

### 5.3 Lifecycle

1. Caller creates a session and/or posts a message → portal inserts `messages` row + `runs` row (`executor='portal'`, status `queued`) in one transaction (same pattern as existing `POST /api/sessions/:id/messages`).
2. The executor picks the run (concurrency cap; a simple in-process queue is enough — DB is the truth), marks it `running`, starts the Worker.
3. The Worker runs `runToolLoop` with: provider (§5.4), transcript store (§5.5), tool executor (caller tools + `recall_read`), event sink (§5.6), abort signal (cancel).
4. Terminal state converges to `runs.status` (`finished` / `failed`) + `termination` + `usage`, exactly like container runs; `run_end` is written once (existing uniqueness rule).
5. On cancel: portal sets `cancel_requested_at`, aborts the Worker signal; pending tool calls become `cancelled`.
6. On timeout: per-run wall timeout (configurable; default from runtime settings) aborts the run and records `timeout`.
7. No automatic retry in v1: a failed/timed-out run stays failed; the caller may send a new message (which starts a new run on the same session).
8. On Worker crash: the run is marked `failed` (`worker_crashed`-style error), audited; the session stays usable.

### 5.4 LLM binding and accounting

- The provider is built from the **token owner's** active LLM binding: `getFdeLlmConfig(pool, user_id)` → endpoint / apiKey / model; no binding ⇒ `409 llm_not_configured` at message time (before a run is created), same semantics as existing sessions.
- Model call goes through `portal/src/llm-chat.js` (the single portal-side chat-completions exit; it enforces `max_tokens`).
- Usage is recorded in `usage_ledger` with the run's `usage` (same accounting path as container runs).
- No per-container `config.json` materialization exists on this path; the binding is resolved at run start.

### 5.5 Transcript store (direct DB)

- `agent-store.js` implements the same contract as `runner/lib/store.js` (`appendRound`, `load`, `loadRawRows`, `runstate`, …) directly against the DB instead of the agentd IPC chain.
- Contract test: `erix-agent`'s transcript-store contract test is the judge; the adapter must pass it (same as the runner adapter).
- `recall_read` reads through this store (session transcript from the DB).

### 5.6 Events

- The Worker's event sink writes `run_events` rows directly (the portal is already the only seq allocator and the only `run_end` writer).
- The agentd batch-upload / at-least-once dedup layer does not exist on this path; the `client_event_id` uniqueness rule is kept so rows stay idempotent.
- The SSE endpoint reads `run_events` by session + cursor (same read path as existing sessions).

## 6. Caller-provided tools

### 6.1 Tool surface whitelist

For an agent API session the model sees:

1. **Caller tools** declared in the request (`tools` array) — executed by the caller.
2. **`recall_read`** — deterministic read of the session transcript, zero model cost, no filesystem dependency.

Nothing else. Explicitly absent: `readFile` / `searchText` / `tree` / `edit` / `writeFile`, `shell`, `note_*`, `recall_ask`, `mcp`, `scene_tools` / platform skills, `delegate`.

- `tools` is declared **per run** (required on `POST /api/agent/sessions` when `text` is present, and on every `POST .../messages`); it is the capability declaration for that run, not a persistent session attribute. An empty array (or omitted on a session without `text`) means no caller tools.
- Tool names must not collide with the built-in reserved names (`recall_read`, and the engine's reserved names); a collision is `400 validation_failed` with the conflicting name in `details`.
- There is **no** `disable_builtin_tools` switch: the built-in surface is already fixed and container-free.

### 6.2 Relay sequence (one caller tool call)

1. The model emits a tool call for a caller tool.
2. The Worker's tool executor routes it to `agent-tools.js` (in-process; the Worker reports the call to the portal executor).
3. The portal inserts an `agent_tool_calls` row (`status='pending'`) and emits a `tool.call` event (`call_id`, `tool`, `args`) on the session's SSE stream (persisted in `run_events` so it is replayable).
4. The **caller executes** the tool in its own environment (its database, its internal system) and calls `POST /api/agent/sessions/:id/tool-calls/:call_id/result` with `{ok, content}` or `{ok:false, error}`.
5. The portal records the result (`status='done'` / `'error'`), assigns a `seq`, and wakes the waiting run.
6. The Worker receives the result and continues `runToolLoop`; the tool call and its result are part of the session history.

The platform never executes caller tools and never holds caller credentials.

### 6.3 Timeouts, late results, cancellation

- Per tool call timeout (default 60s, configurable). On timeout: the call becomes `timeout`, and the model receives a tool-error result ("tool timed out") so it can reroute — the run is **not** failed by a tool timeout.
- While waiting, the run is alive (no liveness watchdog on this path; the per-run wall timeout still applies).
- A result arriving after timeout/cancel: `409 tool_call_expired`, audited, no state change.
- Duplicate results for the same `call_id`: first write wins; later ones get `409 tool_call_already_resolved`.
- Cancel: all `pending` calls on the session become `cancelled`; the run aborts.
- Caller disconnect: reconnecting the SSE stream with `Last-Event-ID` replays the `tool.call` event, so the caller can still answer it.

### 6.4 Result handling and safety

- Tool results are **untrusted input** (they enter the model context): clipped like the MCP tool results (20 KiB total, head 12 KiB + tail 8 KiB) before entering the context; no secrets are logged.
- Only the token owning the session (same `subject_id` / same user) may post a result; anything else is `403 forbidden`.
- Every tool call and result is written to `audit_log` (`action='agent_api.tool_call'` / `'agent_api.tool_result'`).

## 7. Auth, isolation, and audit

- **Credential**: `Authorization: Bearer st_…` — the existing `api_tokens` (hash stored; plaintext shown once at issuance; revocation via `revoked_at`). The route flag `TOKEN_ROUTES_ENABLED` must be enabled for this surface; the token is accepted **only** on `/api/agent/*` (existing business / admin / internal routes reject it).
- **Ownership**: a session is visible and usable only by the token that created it (same `user_id` and same `api_tokens.id`); any other token gets `403 forbidden` / `404 session_not_found`.
- **Revocation**: revoking the token blocks new requests immediately; an in-flight run is cancelled and its pending tool calls become `cancelled`.
- **Owner requirements**: the token owner does **not** need an FDE container or an application (that is the point of container-less sessions); the owner's LLM binding is required (`409 llm_not_configured` otherwise).
- **Rate limits**: per token (requests) and per session (concurrent runs = 1 via `runs_one_active_per_session`); a per-owner concurrency cap on portal-side runs.
- **Audit**: every request writes `audit_log` (`action='agent_api.*'`, actor = token owner, target = session id; no plaintext token, no message content unless needed — message content stays in `messages`).
- **No secrets in logs or error text**: token values, provider keys, and tool args are never echoed in error envelopes.

## 8. Relationship to the existing design

- **application-shelf §11** (MCP scope): platform capabilities for agents are runner tools, not MCP; `/MCP` remains a separate external surface. The agent API is a **dedicated external HTTP surface** (Bearer + SSE) — not MCP, and not the platform-capability tool set.
- **application-shelf §5.3** (session subjects): adds the `agent_api` subject type (`subject_id` = `api_tokens.id`); its resolver has no cwd/workspace, authorizes by token owner, and rejects writes from other credentials.
- **checklist-gate §3.2** (internal reviewer tools): reviewer/documentation/precheck agents stay on the internal surface with the per-container token; they are not exposed through `/api/agent/*`.
- **Container-backed sessions** (the human workbench path) are unchanged: same `chat_sessions` / `runs` / `run_events` tables, same SSE contract, `executor='container'`.

## 9. Delivery slices

1. **Portal-side run executor**: `agent-run.js` + Worker + `runToolLoop` + `agent-provider.js` + `agent-store.js` (passes the `erix-agent` transcript-store contract test) + direct `run_events` writes + cancel/timeout + `runs.executor` column.
2. **Agent API endpoints + SSE + auth**: enable `api_tokens` on `/api/agent/*`; the seven endpoints of §3.1; history projection (§4.5); audit; rate limits.
3. **Caller tool relay**: `agent_tool_calls` table + `tool.call` SSE event + result endpoint + timeout / cancel / duplicate-result semantics.
4. **Hardening**: per-owner concurrency cap, per-token limits, revocation semantics, real-machine e2e (create → continue → history → SSE → tool call → cancel).

## 10. Open questions

- Session ownership granularity: bound to the token (`subject_id = api_tokens.id`, revoking the token freezes its sessions) or to the user (sessions survive token rotation)? Current draft: token-bound.
- Whether to extend `api_tokens.scopes` with an `agent_api` scope, or keep the credential scoped to `/api/agent/*` by route only (the `scopes` column is currently always empty and issuance rejects non-empty scopes).
- Whether a session list endpoint (`GET /api/agent/sessions`) is needed in v1.
- Whether the caller may choose the model (default: the owner's main model from the LLM binding).
- Whether to expose `recall_ask` later (needs a fold-slot provider).
- Idempotency keys for session creation / message posting (reuse the `idempotency_keys` ledger?).
- Retention of `agent_tool_calls` rows and the exact result size cap (proposed: same 20 KiB clipping as MCP tool results).
- Message content policy in `audit_log` (keep content in `messages` only; audit records ids and lengths).
