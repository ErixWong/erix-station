# MCP channel P1 — the design contract (issue #608)

> **Language:** English · [简体中文](mcp-integration.zh.md)
>
> ⛔ **Superseded by [`mcp-platform.md`](mcp-platform.md) (issue #1237)**: the new MCP platform replaces this
> channel entirely (remote HTTP only, no capability market, per-role authorization). The code of this channel was
> **removed in issue #1237 slice 5** (migration `0065-retire-legacy-mcp.sql`); this page is kept as the historical
> contract only, and nothing described below exists in the code today (see portal.md §4.18 for what the API does now).

> Positioning: **MCP is the carrier of "stateful capabilities", a skill is the carrier of "a one-shot function call"**. This document covers only the MCP channel itself;
> The general market contract is in [`capability-market.md`](capability-market.md), the skill-package spec is in
> [`skill-authoring.md`](skill-authoring.md).
>
> Scope: **P1 implements only form factor ① (stdio inside a run / remote HTTP)**. Form factor ② (resident inside an FDE container) and form factor ③ (a platform-side shared hub)
> are explicitly not done in §12, which keeps only the fields and the trigger conditions.
>
> ⚠ **Form factor ③ (the platform-side shared hub) has already landed** (#946 stages 2a–3d, `2026-11-30`). The "P1 accepts only
> `resident=false`" in §2 below and the "not done" in §12 are **scope declarations as of that time**; the current state is governed by this section:
> - with `resident='platform'` ⇒ in the manifest `transport:'hub'`, `command/args/url` are all null, and **`values` is always `{}`**
>   (platform credentials are not delivered to the FDE); the tool list comes from a real platform-side `tools/list` plus background backfill (never waited on in the call path);
> - platform credentials are stored **only in the platform-side credentials file** (600, not in the DB, not in the image, not in the FDE container env); writes / rotation / revocation go through
>   `GET/PUT/DELETE /api/admin/mcp/credentials[/:slug/:slot]` (the audit records only `{slot,set}`, never reads a value back);
> - a platform-resident entry **may declare slots, but must have no value** (a value appearing in `capability_param_values` ⇒ 409);
> - the call goes through `POST /api/internal/mcp/hub/call` (three authorization criteria: the install row enabled + the entry published +
>   `kind='mcp'`; denied ⇒ 403 `capability_policy_denied` + audit + **zero upstream**);
> - the counts are in the `capabilities` section of `GET /api/admin/system/metrics` (**in-process**: no aggregation across replicas, resets to zero on restart),
>   the admin console's "System Metrics" page has a read-only card.

**Version**: v2 (2026-11-17). v1 went through a copilot read-only audit that produced 10 must-fix items, all absorbed;
The audit conclusions and the per-item disposition are in the comments of issue #608 (the v2 change table).

---

## 0. Conclusions first (8 items)

1. **Zero upstream changes**. MCP goes through the very same host seam already used by notes / shell / skills:
   `createXxxTools()` → `{schemas, executeTool}` → `worker.js`'s `baseToolSchemas` + one execution route.
   `erix-llm-kit/docs/requirements.md:45` lists MCP as a permanent non-goal ⇒ the client is written by the host itself.
2. **Credentials are injected by the platform, always** (a user decision): **no value ever appears in the platform-managed file**, and inside a run it lives once only in worker memory.
   Two storage forms, do not conflate them: the slot values of form factor ①/② live in the DB (`capability_param_values.value_plain`, **plaintext**,
   the encryption scheme was revoked in v2, the reason is in §3.1); **the value of a form factor ③ platform-resident entry lives only in the platform-side credentials file**; the DB should not even have a
   row at all (a value there ⇒ 409).
   (the worker holds no per-container token, see §6.1), and lives once only in worker memory per run.
3. **By default the tool surface adds a single `mcp` tool** (list/search/call/status); tools with `exposure='direct'` are **additionally expanded into standalone tools**
   (§4.3 gives the **observable difference** between the two values, otherwise this knob is dead configuration).
4. **`exposure='hidden'` in P1 = installed but inert** (not materialized, not cached, not in the index section, not callable).
   the reason is **the approval channel has not been delivered yet** (`agentd.js:1157-1160` now returns denied for every `APPROVAL_REQUEST`;
   the approval API/UI is explicitly not delivered) ⇒ P1 takes a **fail-closed** stance: a dangerous tool may only be marked hidden, there is no "popup approval".
5. **The process group must be reclaimed by agentd**: the MCP child process runs with `detached:true` and forms its own process group, **it does not exit with the worker's group**;
   reuse the "child-process-group registration + kill on every termination path" mechanism already built in #288 (`runner/agentd.js:931-938,1027-1030`).
6. **`tool call` is never retried** (it may already have executed); only `initialize` / `tools/list` allow a single retry.
7. **The metadata cache is materialized with `mcp.json`** (direct carries `inputSchema`, deferred carries only name/description),
   so `search` works right at cold start; the first discovery is triggered by `list` firing one `tools/list` for an empty-cache server and backfilling the DB.
8. **The migration is a new file `0040-mcp-channel.sql`**; `0039` is unchanged and the baseline of `docs/data/schema.sql` is unchanged.

---

## 1. Protocol facts (the client minimum set + transport details)

| Transport | Frame | Lifecycle |
|---|---|---|
| **stdio** | newline-delimited JSON-RPC 2.0; stderr is collected separately (the last 4 KiB is kept for error reporting) | child process, `detached:true` (forms its own process group) |
| **streamable HTTP** | `POST`, request headers `content-type: application/json`, `accept: application/json, text/event-stream`; the response may be JSON or SSE | remote service |

Handshake and calls (**implement only these**):

```
initialize                {protocolVersion:"2025-06-18", capabilities:{}, clientInfo:{name:"station-runner",version}}
notifications/initialized
tools/list                → {tools:[{name, description, inputSchema}]}
tools/call                {name, arguments} → {content:[{type:"text",text}...], isError?}
notifications/cancelled   {requestId, reason}     ← sent when the user hits stop
```

**HTTP details (must be implemented, do not leave it to the implementer to guess)**

- Protocol version negotiation: the client sends `2025-06-18`; when the server replies with a different version, **accept the server's** (log it), no retry.
- Response `Mcp-Session-Id` ⇒ cache it and send the `mcp-session-id` header on subsequent requests; `404/410` ⇒ clear the cache and **re-handshake once**
  (this is the only retry anywhere).
- SSE parsing: read the `data:` lines frame by frame, and stop as soon as a JSON-RPC response matching the request `id` arrives; ignore `event:` lines (we do not use stream events).
- Timeout: per-request `timeout_ms` (default 60 s, 1..300000); **after a timeout, abort the connection, no retry**.
- Redirects: `fetch` follows by default (≤3 hops); across origins, **discard the injected headers such as `Authorization`** (so credentials are not carried off by a redirect).
- **URL policy**: only `http` / `https` are allowed (`file:`/`gopher:`/`data:` are all 400). Private / loopback addresses are **allowed**
  (the internal hub is on a private network), but the admin console shows one hint line on save "inside a container `127.0.0.1` means the container itself".
  The URL can only be configured by an administrator, and cannot be passed from the user side.

**Not implementing**: resources / prompts / sampling / elicitation / tasks / MCP Apps / OAuth (§12).

---

## 2. The three form factors (this table decides everything)

| Form factor | Who holds the process | Lifecycle | What survives | P1 |
|---|---|---|---|---|
| **① inside a run** | worker (one fork per run, `agentd.js:1106`) | kills the process group when the run ends | the connections/sessions inside this run | ✅ |
| **② resident inside the FDE container** | agentd (across runs) | idle reclamation / restart on crash | cross-run connections, sessions, PTYs, background tasks | ❌ P2 |
| **③ platform-side shared hub** | the platform (across FDEs) | platform operations | cross-run + cross-FDE, credentials and audit centralized (**no quota commitment**) | ✅ delivered (see the "current state" note at the top of this doc; form factor ② is still not delivered) |

**A counter-example is on file**: `touwaka/data/skills/erix-ssh` (frozen draft, `is_resident: 1`) self-describes four things
(the resident-process contract / permission boundary / credential handling / user-visible audit) — **no single one of them belongs to the "package"**.
⇒ skill packages forbid the resident/session/persistence shape (`skill-authoring.md` §5, hard-rejected by publish validation).

The **current** accepted values of `resident` (one line, do not go back to the old "P1 only accepts `false`"):

| Value | Current state | Notes |
|---|---|---|
| `false` | ✅ accepted | form factor ① (inside a run), the default |
| `platform` | ✅ accepted | form factor ③ delivered (see the "current state" note at the top of this doc) |
| `container` | ❌ `409 capability_kind_unsupported` | form factor ② not delivered |

> The "§2 says P1 only accepts `false`" in the "current state" note at the top of this doc refers to **a scope declaration as of that time**; this table governs.

---

## 3. The data model (`deploy/migrations/0040-mcp-channel.sql`)

Reuses `capability_items` (`kind='mcp'`) + `fde_capability_installs`. Adds two new tables.

```sql
-- manifest shape of an MCP entry (jsonb, no new columns):
-- {
--   "transport": "stdio" | "http",
--   "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"],   // required for stdio
--   "url": "https://srch.erix.vip/mcp",                                        // required for http
--   "exposure": "direct" | "deferred" | "hidden",
--   "lifecycle": "run" | "run-keep-alive",
--   "resident": false,
--   "reason": "tool_surface_gt_12",
--   "timeout_ms": 60000,
--   "tools_cache": [{"name":"…","description":"…","inputSchema":{…}?}],   -- backfilled by the runner (§6.6)
--   "tools_cache_at": "2026-11-17T00:00:00Z"
-- }

CREATE TABLE IF NOT EXISTS capability_params (
  item_id     uuid NOT NULL REFERENCES capability_items (id) ON DELETE CASCADE,
  name        text NOT NULL,                    -- injection name: ^[A-Z][A-Z0-9_]{0,63}$
  kind        text NOT NULL CHECK (kind IN ('config','secret')),
  inject      text NOT NULL CHECK (inject IN ('context','env','header')),
  required    boolean NOT NULL DEFAULT true,
  description text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id, name),
  -- a secret must not enter context (that is the skill's in-process surface, which is tantamount to handing the key to the skill's code)
  CHECK (kind <> 'secret' OR inject IN ('env','header'))
);

CREATE TABLE IF NOT EXISTS capability_param_values (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id         uuid NOT NULL REFERENCES capability_items (id) ON DELETE CASCADE,
  name            text NOT NULL,
  scope           text NOT NULL CHECK (scope IN ('global','fde')),
  fde_id          uuid REFERENCES users (id) ON DELETE CASCADE,
  value_plain     text NOT NULL,                -- plaintext (0042: the encryption scheme is withdrawn, the reason is in §3.1)
  updated_by      uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (item_id, name) REFERENCES capability_params (item_id, name) ON DELETE CASCADE,
  CHECK ((scope = 'fde') = (fde_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS capability_param_values_global_uq
  ON capability_param_values (item_id, name) WHERE scope = 'global';
CREATE UNIQUE INDEX IF NOT EXISTS capability_param_values_fde_uq
  ON capability_param_values (item_id, name, fde_id) WHERE scope = 'fde';
```

**There is no `default_value` column** (a v1 design flaw: declared but with nowhere to land). The values of `config` slots are likewise filled in by the administrator,
the "local fallback" is written in the skill/client code (`context?.secrets?.X ?? 'http://localhost:8080'`).

### 3.1 Storage terms: **plaintext** (`portal/src/secrets.js`)

> **The v2 encryption scheme is withdrawn** (decision of 2026-11-17, migration `0042-mcp-plaintext-values.sql`).
> The original design was AES-256-GCM + `MCP_SECRET_KEY` (`deploy/.env`); after evaluation the verdict was: portal and the DB are on the same machine,
> `.env` and the DB are on the same disk ⇒ when the host is compromised both are lost together, and encryption only holds off "single-point DB leaks" (dump / backup / read-only account)
> those three cases, while the cost is "one more deployment variable that must be safeguarded + everyone must refill when the key rotates". An internal platform, a single IT role,
> tokens number in the single digits ⇒ **plaintext for now, and add it back once "the DB must be given to a third party read-only" or "backups must leave the intranet" really appears**
> (that would be adding one column + lazy migration, **without touching the outward interface**). The criteria and the full reasoning are written in the header comment of that migration file.

- Storage: `capability_param_values.value_plain text NOT NULL`. An empty string is **not allowed** (its semantics cannot be separated from "unset",
  the code rejects it before writing; deletion uses `null`).
- **write-only, never read back** (this is the gate that actually blocks "values leaking into the UI", independent of whether anything is encrypted): the API returns only
  `{name, kind, inject, required, has_value, updated_at, updated_by}`; in no response/DOM/log/audit does the value appear,
  not even its length is recorded.
- **Values never enter files**: `~/.erix/mcp.json` carries only the slot declaration (name/inject/required).
- **plaintext lives in run memory only once**: agentd fetches it on behalf → injected into the child process env (stdio) or the request headers (http), and disappears with the process when the run ends.
- a missing required slot ⇒ that server is treated as `missing slots` (not registered, cannot be enabled, fail-closed).
- the injection surface **only honours declared slots**: rogue rows stuffed into the table by hand do not enter the child process environment (criterion `secrets.test.js` S-4).

---

## 4. The configuration slot, the combination matrix and admission

### 4.1 Declaration validation (portal side, `validateMcpFields`)

| Field | Rule | Reject code |
|---|---|---|
| `name` | `^[A-Z][A-Z0-9_]{0,63}$`, unique within an item, must not hit a reserved name | `capability_slot_invalid` |
| `kind` | `config` \| `secret` | Same as above |
| `inject` | See the §4.2 matrix | Same as above |
| `required` | Boolean | Same as above |
| `description` | Non-empty | Same as above |

**Reserved names** (checked on both sides: portal validation + re-checked before runner injection): `PATH` `HOME` `NODE_OPTIONS` `LD_PRELOAD`
`LD_LIBRARY_PATH` `PYTHONPATH` `PYTHONSTARTUP` `HTTP_PROXY` `HTTPS_PROXY` `NO_PROXY` `ALL_PROXY`
`NODE_EXTRA_CA_CERTS` `SSL_CERT_FILE`, and `ERIX_*` / `STATION_*` / `SKILL_*` / `MCP_*`.

### 4.2 The combination matrix (v1 only constrained `secret+context`, which is not enough)

| Entry kind | transport | Allowed inject |
|---|---|---|
| skill | — | `context` (**only**) |
| mcp | `stdio` | `env` (**only**) |
| mcp | `http` | `header` (**only**) |

`secret` extra rule: must not be `context`. Any combination not in the table ⇒ `400 capability_slot_invalid` (`details` carries
``{transport, inject}`). This way a configuration like "stdio yet header" is rejected at publish time, not dragged to runtime to be discovered.

### 4.3 The observable difference of the two knobs (v1's dead configuration problem)

| exposure | Materialization (`mcp.json`) | Tool surface | Context cost |
|---|---|---|---|
| **`direct`** | Every tool of the server **carries the full `inputSchema`** (total schema size of a single server ≤ 64 KiB, exceeding it downgrades to deferred + warn) | **expanded into standalone tools** `mcp__<server>__<tool>`, the model can call directly (saves one search round-trip) | Each tool ≈200 tokens/turn, **counted toward the direct budget ≤8** |
| **`deferred`** (default) | carries only `{name, description}` (**no inputSchema**) | only the gateway tool; must first `search` to get the schema then `call` | 0 (only the gateway tool's fixed cost) |
| **`hidden`** | **not materialized** (neither the server nor the tools appear) | unreachable (`mcp_tool_hidden`) | 0 |

`direct` tool-name mapping: `mcp__<server>__<tool>` (isomorphic to pi's built-in MCP, to ease later migration); in the server name and tool name
characters other than `[a-zA-Z0-9_]` are replaced with `_`; on conflict the tool is downgraded to deferred (warn).

### 4.4 Admission rationale (required for MCP)

`reason ∈ {stateful, tool_surface_gt_12, shared_quota, credential_boundary}`; missing ⇒
`400 capability_reason_required`. The rationale goes into the DTO and the UI. A `skill` carrying a reason ⇒ ignored.

### 4.5 skill package red-shape (also covered by this ticket, `validateBundle` hard reject)

`detached: true` · module-level `setInterval(`/`setTimeout(` · `listen(`/`createServer(` · `node-pty`/`pty.spawn` ·
writing to a persistent directory outside the package (`~/.erix/`, `/var/`, `/docker/` appear in write-call arguments) · declaring residency (`is_resident` / `resident: true`)
⇒ `400 capability_package_shape`.

---

## 5. Materialization (two places, both generated by the materializer)

### 5.1 `~/.erix/mcp.json` (**no value appears in the platform-managed file**)

```json
{
  "version": 1,
  "servers": [
    {
      "name": "github",
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "exposure": "deferred",
      "lifecycle": "run",
      "timeout_ms": 60000,
      "slots": [{ "name": "GITHUB_TOKEN", "inject": "env", "required": true }],
      "tools": [{ "name": "create_issue", "description": "create an issue" }]
    },
    {
      "name": "searxng-hub",
      "transport": "http",
      "url": "https://srch.erix.vip/mcp",
      "exposure": "direct",
      "lifecycle": "run-keep-alive",
      "timeout_ms": 60000,
      "slots": [{ "name": "AUTHORIZATION", "inject": "header", "required": true }],
      "tools": [{ "name": "search", "description": "search", "inputSchema": { "type": "object" } }]
    }
  ]
}
```

- **take only the entries with `state='published'` and this FDE's `install.enabled=true`** (checked in three places: materialization, internal channel, execution entry).
- `exposure='hidden'` **the whole entry does not appear**.
- ascending by `name`, byte-deterministic; no install ⇒ `{"version":1,"servers":[]}`; root:root 0644.
- **secret-scan use case** (`user-space.md` §4.1.2): `materializer.test.js` asserts that no value shape appears in the file.

### 5.2 `~/.erix/capabilities.json` add an `mcp` section

```json
{ "version": 1,
  "skills": [ ... unchanged ... ],
  "mcp": [ { "name": "github", "description": "GitHub repository and PR operations", "exposure": "deferred", "tool_count": 2 } ] }
```

- **only put name / description / exposure / tool_count**, **do not put tool names** (tool names in the context would be hundreds of tokens;
  the tool list is in `mcp.json`, which the runner can read).
- shares the **4 KiB cap** with the skills section: render skills first (original behavior unchanged), give the remaining budget to the mcp section; if the mcp section exceeds the budget, by name
  truncate the tail and write "(N more servers not listed)". **the skills section is never squeezed out by mcp** (P0 behavior does not regress).

---

## 6. runner-side implementation

### 6.1 The value-fetch channel: **the worker holds no token; agentd fetches on its behalf**

Fact (audit-verified): `buildWorkerEnv` in `runner/agentd.js:1089-1102` **removes** `ERIX_STATION_TOKEN`;
the per-container token belongs to agentd alone. ⇒ v1's "worker calls `/api/internal/*` directly" is **not implementable**.

v2 plan (new IPC, two messages):

```js
// worker → agentd
MSG.MCP_CONFIG_REQUEST  { req_id, run_id }
// agentd → worker (agentd calls GET /api/internal/mcp/servers with its own token, returning only the data this run needs)
MSG.MCP_CONFIG_RESPONSE { req_id, ok, servers:[…plaintext slot values…], missing:[{name,slots}] }

// worker → agentd (metadata backfill; agentd sends POST /api/internal/mcp/tools-cache on its behalf)
MSG.MCP_TOOLS_CACHE     { req_id, slug, tools:[{name,description,inputSchema?}] }
```

- plaintext values travel **through IPC memory only**; agentd does not hit disk and does not write logs (redaction rules: see §10.3).
- key points of the agentd-side implementation of `MCP_CONFIG_REQUEST`: send HTTP using the token in `ctx.config`; on failure ⇒
  `{ok:false, error}`; the worker side degrades to "no MCP for this run" (`MSG.LOG warn`), **does not kill the run**.
- fetched **only once per run** (at run start), no hot reload (changing the marketplace config ⇒ it takes effect on the next run, the same rule as skills).

### 6.2 Module layout and signatures

```
runner/lib/mcp-client.js   transport layer: stdio / http (handshake, timeout, session, cancel, close)
runner/lib/mcp-tool.js     tool surface: the gateway tool + direct tool expansion + metadata index + hidden rejection
runner/lib/mcp-servers.js  assembly: read ~/.erix/mcp.json + fetch values via IPC → hand to pool
runner/agentd.js           proxy: MCP_CONFIG_REQUEST / MCP_TOOLS_CACHE + process-group registration and reclamation
runner/worker.js           wiring: assembly, execution routing, run-end closeAll, reviewOnly exclusion
```

```js
// mcp-client.js
export function createMcpClient({ server, resolved, log, spawnImpl, fetchImpl })
// → { name, exposure, lifecycle, tools,                       // tools come from the mcp.json cache
//     listTools({signal}) → [{name,description,inputSchema}],
//     callTool(tool, args, {signal}) → { text, isError, truncated, fullPath },
//     status() → {state, error?}, close() → Promise<void> }   // idempotent

export function createMcpPool({ servers, missing, log, spawnImpl, fetchImpl })
// → { get(name), list(), directTools(), closeAll() }

// mcp-tool.js
export function createMcpTool({ pool, log })
// → { schemas: [MCP_GATEWAY_SCHEMA, ...directSchemas], executeTool(name, input, ctx) }
//   ctx: { signal, runId }; direct tool names look like mcp__<server>__<tool>
```

### 6.3 The gateway tool schema (fixed, does not vary with the number of servers)

```jsonc
{ "name": "mcp",
  "description": "调用平台配置的 MCP 服务器。list 看有哪些 server；search 找工具（用本地元数据缓存，server 没连也能搜）；call 调工具；status 看连接态。", // English gloss: list = which servers exist; search = find tools via the local metadata cache, works even when a server is not connected; call = invoke a tool; status = the connection state
  "inputSchema": { "type": "object",
    "properties": {
      "action": { "type": "string", "enum": ["list","search","call","status"] },
      "server": { "type": "string", "description": "server 名（call 时必填）" }, // gloss: server name, required for call
      "tool":   { "type": "string", "description": "工具名（call 时必填）" }, // gloss: tool name, required for call
      "args":   { "type": "object", "description": "工具参数，原样透传" }, // gloss: tool arguments, passed through verbatim
      "query":  { "type": "string", "description": "search 关键词" } }, // gloss: search keywords
    "required": ["action"] } }
```

| action | behavior | failure semantics |
|---|---|---|
| `list` | list servers: `name / exposure / status / tool count`; for a server whose `tools` is empty, **trigger one `tools/list`** (lazy start) and backfill the DB (§6.6) | a single server's failure affects only that entry |
| `search` | do a case-insensitive substring match over the **local cache** (`mcp.json`'s `tools`) (server name + tool name + description); return `server + tool + a short description`; `hidden` never appears | no hit ⇒ state plainly 「无命中；若该 server 从未连过，先 `list` 触发发现」 — the emitted text, meaning: no hit; if this server has never connected, run `list` first to trigger discovery |
| `call` | **must** give `server` + `tool`; allowed only if the cache has this tool for this server (prevents ambiguity and over-reach); lazy start then `tools/call` | `mcp_tool_unknown` / `mcp_tool_hidden` / `mcp_call_timeout` / `mcp_unreachable` / `mcp_frame_too_large` |
| `status` | per server `{state, lastError, toolsCached}`, does not trigger a connection | — |

**Same-name tool ambiguity**: when different servers have tools with the same name, `call` must carry `server`; giving only `tool` ⇒
`mcp_tool_ambiguous` (`details.candidates`).

### 6.4 The lifecycle state machine (per server)

```
idle ──list/call needs metadata or a call──▶ starting ──handshake succeeded──▶ ready
  ▲                                      │failure (1 retry)      │
  └──── idle (reused within the run; close is done uniformly at run teardown) ◀── error ──┘
```

- `lifecycle='run'` and `'run-keep-alive'` behave the **same** in P1 (both stay alive within the run, both close when the run ends);
  the field exists so P2 form ② needs no rework — **the comment must state this explicitly**, don't let the next person think it's dead config
  (unlike `exposure`: `exposure` has a real difference in P1, see §4.3).
- `error`: the next time it is needed, **retry the connection once**; ≥3 consecutive failures within the same run ⇒ fuse to the end of the run
  (subsequent calls return `mcp_unreachable` directly, no more burning 30 s timeouts).

### 6.5 Context injection (L3 extension)

`runner/lib/capability-index.js` adds a section alongside "platform skills":

```
## 平台 MCP 服务（能力市场） // gloss: Platform MCP services, the capability marketplace
- github — GitHub 仓库与 PR 操作；工具 2 个；用法：mcp({action:"search"}) 找工具后 call // gloss: GitHub repo and PR operations; 2 tools; usage: find tools via the search action, then call
```

- tools of `direct` **do not enter this section** (they are already standalone tools the model sees directly); `hidden` never appears.
- the four rules carry over: only from source text / byte-deterministic / degrade on failure / **shares 4 KiB with skills** (§5.2).

### 6.6 Metadata backfill (keeping `search` usable when a server is down)

- `mcp.json`'s `tools` is the cache (from the DB `manifest.tools_cache`).
- for a server whose `tools` is empty, `list` triggers one `tools/list`; on success and differing from the cache ⇒
  `MSG.MCP_TOOLS_CACHE` → agentd → `POST /api/internal/mcp/tools-cache` → portal writes
  `manifest.tools_cache` + `tools_cache_at` → takes effect at the next materialization.
- the cache **never contains `hidden` tools** (filtered at materialization, the DB keeps the raw cache).
- why not by the admin console's "test connection": **portal never executes/connects third-party code** (§10.1).

### 6.7 Result handling

- concatenate `content[].type==='text'`; `image`/`resource` ⇒ `[image omitted]`.
- **>20 KiB: cut the middle** (head 12 KiB + tail 8 KiB + `…N chars truncated…`), the full text is written to
  `/tmp/erix-mcp/<runId>-<rand>.txt` (inside the container, not into the user project), the path is given in the result.
- `tool_result` additionally carries `server` / `tool` fields (so the UI can show the source).

### 6.8 Teardown and the process group (audit must-fix 7)

> ⚠ **this section applies only to form ① (within a run)**: the process group is spawned by the worker and reaped by agentd. Form ③'s hub process is **owned by portal itself, which is responsible for reaping it** (`killChild`/`process.on('exit')` in `mcp-hub.js`); do **not** read `reap(key)` as a shared ownership mechanism between the two.

- worker teardown `finally`: `pool.closeAll()` — `stdin.end()` → `SIGTERM` (group) → 200 ms → `SIGKILL` (group).
- **but `finally` cannot cover the watchdog's SIGKILL** (`agentd.js:1027-1030` already holds the same lesson) ⇒ must reuse
  the #288 mechanism: the worker sends `MSG.MCP_PROCESS {phase:'spawn', pgid, name}` at spawn and sends
  `{phase:'exit', pgid}`; agentd maintains `ctx.childPgids` (alongside the shell's `shellPgids`, or merged into
  `childPgids`), and kill on **every** worker termination path (normal exit / abort / watchdog / lease_lost).
- the criterion (on real hardware): `pgrep -f <mock-mcp>` = 0 (both paths, normal teardown and killed by the watchdog, must be verified).

---

## 6.9 The runtime contract (MCP runtime, thin)

> this section is a **ruling**, not a suggestion: the runtime's responsibility boundary ends here, it **does not do** scheduling/quota/multi-tenancy policy.
> the user's stance: "the MCP runtime doesn't actually need to manage that much, **just inject what can be injected**" + "the MCP process should run independently, there should be an MCP module".
> current implementation: `portal/src/mcp-hub.js` (form ③), `runner/lib/mcp-client.js` (forms ①②).

### 6.9.1 The five verbs (these five are the only ones exposed)

| verb | semantics | input | output |
|---|---|---|---|
| `ensure(key, spec)` | lazy start; if already `ready`, reuse directly (**the `initialize` handshake completes inside it**) | `key` + `spec` (§6.9.2) | `ready` or throws a structured error |
| `callTool(key, tool, args)` | forward `tools/call`, **never retries** (may have already executed) | key + tool name + args | upstream `result` verbatim |
| `listTools(key)` | forward `tools/list` | key | `[{name, description, inputSchema?}]` |
| `reap(key)` | reap the whole group (`detached:true` ⇒ kills **the process group**, not the pid) | key | — |
| `status()` | the state and the most recent error code, **a read does not trigger startup** | — | `{key, state, lastErrorCode, lastSeenAt}` |

- **the retry rule (as-is, don't write it as a promise)**: `tools/call` never retries; `initialize`/`tools/list` **the current implementation does not retry them either** (`mcp-hub.js`). The contract permits limited retries, but **whether to change that is another matter**, don't assume in the doc that it already does.
- **state words (mapping to §6.4)**: hub uses `idle | starting | ready | failed | closed`; §6.4's `error` / fuse (`fused`) are **form ① within a run** words. They are not the same set: form ① fuses until the run ends, form ③ reaps the whole group on failure and restarts on the next call. Don't mix them in the doc.
- the five verbs are **the runtime's internal semantic boundary, not newly added HTTP/IPC endpoints**.

### 6.9.2 spec: split by form factor, do not mix them into one table

| Form factor | spec fields | Who assembles them |
|---|---|---|
| ① runner stdio | `command / args / cwd / env / timeoutMs` | agentd (credentials are fetched on its behalf by agentd and then injected into env) |
| ① runner HTTP | `url / headers / timeoutMs` | agentd (**credentials go through the header, not env**) |
| ③ platform hub | `slug / timeoutMs` (the platform side then reads `command/args/env` from the manifest) | portal |
| ② FDE resident (not yet delivered) | the same stdio shape as ①, the process is held by agentd | agentd |

- **`transport:'hub'` is runner-side call routing, not the protocol of the platform subprocess**: the materializer does not carry `command/args/url` to the FDE, the FDE only sends `tools/call`;
- **`cwd` is currently an inherited value**: the `spawn` in `mcp-hub.js` does not pass `cwd` explicitly (it inherits the cwd of the portal process). To write `cwd` in the spec, portal must first be made to pass it explicitly;
- **form ③ currently supports stdio only**: the hub recognises stdio only, and `resident='platform'` + `transport='http'` is already **rejected on the spot by the validation layer** (`409 capability_kind_unsupported`,
  partial updates are judged against the merged manifest; issue #981 ① / §6.9.5 gap 4); this is design intent, not a gap;
- credentials enter only through **the matching injection surface** (stdio ⇒ env; HTTP ⇒ header), and are **never persisted, never logged, never echoed back**.

### 6.9.3 key rules (this is **injection correctness**, not policy)

**Current state (form ③)**: the process pool of `mcp-hub.js` is keyed by **`slug`**, which under a single platform credential is equivalent to "one server, one process".

**Why no generalised hash for now**: the generalised `hash(slug, cwd, env fingerprint, credential fingerprint)` has two traps — ① folding environment values such as `PATH`/`HOME` into the fingerprint on every call means **a new process is started on every call** (it never hits); ② credential rotation changes the key, but **the old process is still running** (see the next item), so a changed key does not help.

**Commitments and boundaries**:

- before the same pool has to carry **multiple execution identities** (each FDE injecting its own credentials), session/request-level keys, leases and reference counting are **not introduced**;
- only then is a fingerprint taken, and a stable fingerprint is taken **only of the explicitly injected values and the configuration that affects startup** (`command/args/cwd/transport`); the **whole ambient env is not hashed**;
- **the moment at which credential rotation/revocation takes effect must be stated plainly**: **it has landed as "update invalidates"** (issue #981 ②⑦) — after a credential is rotated/revoked or an entry's manifest is updated,
  the platform hub reaps the whole group of resident processes for that slug **immediately**, and the next call starts a new process with the new credentials/new spec; the run already in flight fails with `mcp_unreachable`.
  not taking the mutex is deliberate: revocation cannot wait for an in-flight call that may be hung to finish (single-request cap 300 s).

### 6.9.4 Explicitly **not done** (written down here so that nobody adds it back later)

| Not done | Why |
|---|---|
| lease / reference counting | one person on one stack has no multiple holders; introducing it adds one more set of state |
| the concrete value of the idle TTL / **instance lifetime** hard cap | the "hard cap" here means **how long one resident process may live**, **not** the timeout of a single call (the latter is item 3 of this section). The value can only be set by real load; not done for now |
| one instance per session / per request | isolation is decided by "how many processes to start" (§6.9.3); no runtime scheduling is needed |
| quotas, rate limiting, multi-tenant fairness | belongs to the platform policy layer, not to the MCP runtime |
| a server's internal semantics (how many browser contexts it opens, and the like) | belongs to that server's own implementation |

**But "not done" must not cut away correctness**, the following three items belong to correctness and must be guaranteed inside the runtime:

1. **queueing time counts against the same call deadline** (landed, issue #981 ③): the hub's `withLock` queues serially per key,
   `callTool` / `listTools` compute the deadline **before taking the lock**; if it has already expired when the lock is taken ⇒ straight `mcp_call_timeout`, **not a single frame is sent**.
   the **cold start** inside the lock (spawn + initialize) likewise eats into the caller's time: it is recomputed once startup finishes, and if it has expired **no frame is sent either**
   (the process is kept for the next call, and is not reaped just because one deadline expired).
   The criteria: the two queue-expiry cases in `portal/test/mcp-hub.test.js` (one each for `callTool` / `listTools`),
   the fake server receives only 1 `tools/call`.
2. **cancellation semantics = stop waiting locally**: the worker's abort only stops waiting locally, it **does not undo hub side effects that were already committed**, and it **does not** pull already-queued calls out of the queue — this must be spelled out in the UI/docs, so that nobody assumes "I pressed stop, so nothing happened".
3. **the effective cap on timeouts** (landed, issue #981 ④): the effective value = `clampTimeout(timeout_ms ?? callTimeoutMs)` — 
   if `timeout_ms` **is configured** it wins (clamped to 300 s, `MAX_CALL_TIMEOUT_MS`); only when it is **not configured** is the constructor argument `callTimeoutMs`
   used (the default 60 s). `loadServerSpec` therefore **must not** pre-bake "not configured" into 60 s (otherwise `?? callTimeoutMs` would be dead code,
   the custom default would not take effect, and HA-7 in `portal/test/mcp-hub.test.js` would degrade into really waiting 60 s). The old form
   `min(spec.timeoutMs, callTimeoutMs)` truncated every manifest `timeout_ms` in the 60–300 s range straight back to 60 s.
4. **protocol-level cancellation and a local stop are not the same thing**: `notifications/cancelled` in §1 is a cancellation request **sent to the upstream server** (it may comply, or it may already have finished executing); worker abort / hub queue expiry is only **stopping to wait locally**. Neither **guarantees** undoing upstream side effects — do not write them as "cancel = rollback".

### 6.9.5 Known gaps (registered, not fixed in this contract)

| # | Gap | Current implementation | Fix direction |
|---|---|---|---|
| 1 | ~~backfill of `tools/list` could be overwritten by a stale result~~ **landed (issue #981 ⑤, DB-level CAS)** | a monotonic `tools_cache_gen` counter in the manifest; the backfiller reads the generation **before** `listTools`, and on write uses `WHERE COALESCE(manifest->>'tools_cache_gen','0') = $expected` with +1 in the SET; no row hit ⇒ the write is dropped (whoever commits first wins). The runner's own report (`POST /api/internal/mcp/tools-cache`) carries no generation ⇒ unconditional write but still +1 | The criteria: the four CAS cases in `market-mcp.test.js` (hit / miss / no generation / out of order) |
| 2 | ~~stdio / SSE had no **per-frame byte cap**~~ **landed (issue #981 ⑥)** | the same-named constant `MCP_MAX_FRAME_BYTES = 32 MiB` on both sides (`portal/src/mcp-hub.js` / `runner/lib/mcp-client.js`; not 8 MiB, because the runner's `clipLargeResult` spills to disk from 20 KiB on ⇒ large tool results are legitimate, **the cost**: a legitimate single-frame result >32 MiB is rejected, and at that scale it should go through artifacts / chunking); an over-limit frame-assembly buffer ⇒ `mcp_frame_too_large` + **whole-group reap**, and no recovery from a partial frame; reaping **blocks reuse synchronously** (the hub goes through the same gate as `invalidate()`: generation +1 plus `invalidating`; the runner synchronously runs `onExited`, pulling the state from `ready` to `error`), otherwise the next call inside the grace window would reuse the process being killed; the criteria: the `#981⑥` cases on both sides (inject an over-limit byte with no newline ⇒ that error code + the process is reaped + the next call can start again) |
| 3 | ~~credential/config updates did not invalidate the old processes~~ **landed (issue #981 ②⑦, PR: see that issue)** | after a credential is rotated/revoked or an entry's manifest is updated, the whole group of resident processes for that slug is reaped **immediately** (`invalidate(slug)` in `mcp-hub.js`, no mutex taken: revocation cannot wait for a hung in-flight call); the in-flight one fails with `mcp_unreachable`, and the next call starts a new process with the new credentials/new spec | The criteria: the three `#981②` cases in `mcp-hub.test.js` + the PUT-credential-swaps-process case in `mcp-hub-endpoint.test.js` (the fake server's `--outbox` changes from the old value to the new one) |
| 4 | ~~`resident='platform'` + `transport='http'` passed validation but the hub only supports stdio~~ **landed (issue #981 ①, rejected by the validation layer)** | `validateMcpFields` rejects on the spot with `409 capability_kind_unsupported` (`details.field='transport'`); a **partial update** is judged once more by `updateItem` against the **merged** manifest (changing only transport or only resident does not escape it) | The criteria: the three `#981①` cases in `market-mcp.test.js` + the publish-side case with zero materialized rows |

### 6.9.6 Three sentences of "anti-scope-creep"

1. **the five verbs are the runtime's internal semantic boundary, not newly added HTTP/IPC endpoints**; the handshake is still completed inside `ensure`.
2. **form ③ currently reuses processes by `slug`**; until there is a real need for a shared pool with multiple identities, session/request-level keys, leases and reference counting are **not introduced**.
3. **cancellation and reaping follow process ownership**: a worker abort is not the same as undoing an already-committed hub side effect; do not expand from this into a general scheduling, health-probing or idle-reaping framework.

---

## 7. the portal-side implementation

### 7.1 modules

- `portal/src/secrets.js` (new): `encryptValue({itemId,name,scope,fdeId,plaintext,key})` /
  `decryptValue(...)` / `resolveSlots({pool, config, item, fdeId})`.
- `portal/src/market.js` (extended):
  - `validateMcpFields(fields)` (§4.1/§4.2/§4.4)
  - `validateBundle` adds the §4.5 red-shape scan
  - `installCapability`: `kind='mcp'` ⇒ **not written to disk**, it only writes installs + queues materialization
  - `setCapabilityEnabled`: `kind='mcp'` and `enabled=true` ⇒ first `resolveSlots`, a missing required slot ⇒ 409
  - `resolveMcpServersForFde({pool, config, fde})`: only takes `published && enabled`, skips `hidden`
- `portal/src/materializer.js`: `renderMcpJson(servers)` (§5.1) + `renderCapabilitiesJson` adds the `mcp` section (§5.2).

### 7.2 API (adds the new §4.18 in `docs/api/portal.md`; the error envelope carries over `{error:{code,message,retryable,details}}`)

**Admin-facing side** (`/api/admin/market/*`, admin-console entry only):

| Method | Path | Description |
|---|---|---|
| POST | `/api/admin/market/items` | `kind='mcp'` needs no bundle; field surface §4 |
| PUT | `/api/admin/market/items/:id` | changing transport/args/slots ⇒ must bump `version` |
| GET | `/api/admin/market/items/:id/secrets` | `{item:{slots:[{name,kind,inject,required,has_value,updated_at,updated_by}]}}` (**never includes the value**) |
| PUT | `/api/admin/market/items/:id/secrets` | `{scope:'global'|'fde', fde_id?, values:{NAME:"…"|null}}`; `null` = delete the value |

**User-facing side** (`/api/market/*`):

| Method | Path | Description |
|---|---|---|
| GET | `/api/market/items` | each item carries `kind / reason / exposure / secrets_ready` |
| POST | `/api/market/items/:slug/install` | `kind='mcp'` ⇒ only writes the binding (installing is allowed without credentials, but it cannot be enabled) |
| POST | `/api/market/items/:slug/enabled` | missing a required slot ⇒ `409 capability_secret_missing` (`details.missing`) |

**Internal channel** (`/api/internal/*`, **called by agentd only**, per-container token):

| Method | Path | Description |
|---|---|---|
| GET | `/api/internal/mcp/servers` | `{servers:[…resolved…], missing:[{name,slots}]}`; includes the plaintext values; the audit records only the server/slot names |
| POST | `/api/internal/mcp/tools-cache` | `{slug, tools:[…]}` ⇒ writes `manifest.tools_cache` |

### 7.3 the error codes (new)

| Code | HTTP | Scenario |
|---|---|---|
| `capability_reason_required` | 400 | MCP missing the admission reason |
| `capability_slot_invalid` | 400 | slot name/kind/inject/combination matrix invalid |
| `capability_secret_missing` | 409 | missing a required slot when enabling (`details.missing`) |
| `capability_package_shape` | 400 | the skill package matches §4.5 |
| `capability_slot_invalid` | 400 | empty slot value / over 1024 characters / slot not declared |
| `mcp_unreachable` / `mcp_call_timeout` | 502 / 504 | runtime (does not enter the market API) |
| `mcp_frame_too_large` | 502 | at runtime a single frame exceeds 32 MiB (the server emits no newline) ⇒ the process is reclaimed (does not enter the market API) |
| `mcp_tool_unknown` / `mcp_tool_ambiguous` / `mcp_tool_hidden` | runtime tool errors | see §6.3 |

---

## 8. the frontend

### 8.1 the admin console (extending `AdminMarketView.vue`)

- publish/edit: switch `kind`. When `kind='mcp'` the field group =
  `transport` · `command`+`args` (stdio) / `url` (http) · `exposure` (three tiers, with a one-line explanation) ·
  `lifecycle` · `timeout_ms` · **`reason` (required dropdown)** · `slots` rows can be added/removed (name/kind/inject/required/description,
  `inject` is auto-locked by `transport` and shown with a read-only note).
- the detail view adds a `凭据` panel — the credentials panel, key admin.market.secrets.title, portal/frontend/src/i18n/locales/zh-CN.ts:1174 / en.ts:1176 — for each slot it shows `name / kind / has_value / updated_at` + a `设置` button — Set, zh-CN.ts:1178 / en.ts:1180, a write-only modal; after writing it only shows `已设置` — Set, zh-CN.ts:1188 / en.ts:1190;
  **there is no read entry point** (a source-level assertion: no consumer of a `GET` value field exists).
- tool list area: `manifest.tools_cache` + `tools_cache_at`; when empty it writes `还没有` FDE `连过这个 server` — i18n key market.mcp.toolsUnknown, zh-CN.ts:913 / en.ts:910, the English reads "tool count unknown, no FDE has reached this server yet".

### 8.2 the user-facing side (extending `MarketView.vue`)

- cards add a `kind` badge + the i18n copy for `reason` (the raw English enum is not shown).
- MCP cards: `exposure` + the tool count; `secrets_ready=false` ⇒ the enable button is disabled + `等待管理员配置凭据` — Waiting for an admin to set the credentials, i18n key market.mcp.secretsPending at portal/frontend/src/i18n/locales/zh-CN.ts:905, en.ts:902.
- **there is no value-entry input box**.

### 8.3 i18n

`market.kind.{skill,mcp}` · `market.reason.{stateful,tool_surface_gt_12,shared_quota,credential_boundary}` ·
`market.mcp.{secretsPending,exposure:{direct,deferred,hidden},toolsUnknown}` ·
`admin.market.secrets.{title,set,hasValue,missing,keyMissing}` · `admin.market.form.mcp.*`.

---

## 9. approval: P1 not done, changed to fail-closed (audit must-fix 6)

- fact: `agentd.js:1157-1160` **always replies denied** to `APPROVAL_REQUEST`; the approval API/UI is not delivered;
  the `approvals` table requires `tool_call_id` to reference an **already existing** `tool_calls` row.
- ⇒ **P1 does not implement runtime approval**. A dangerous tool may only be marked `exposure='hidden'` (not materialized, unreachable).
- explicitly written down: **the approval channel (API + UI + IPC order of landing in the DB) is a prerequisite of P2**, and it is listed among the start prerequisites of `#609`.
- it is never allowed to "execute automatically first because approval is not wired up" — this is fail-open, a red-line.

---

## 10. the security red-lines (the implementation checks item by item)

1. **portal never executes/connects third-party code**: does not `import()` a skill package, does not spawn an MCP server, does not "test the connection".
2. **platform-managed files do not persist values**: `mcp.json` / `capabilities.json` / `manifest` / logs contain only slot declarations.
   (honest wording: a stdio server and HTTP requests **must** get the plaintext in order to work ⇒ it is a trusted recipient of the credential;
   "no values appear on the FDE disk" refers to the platform-managed files, it does not cover the server's own behavior.)
3. **do not log values**: logs / events / audit / error details must not contain values; `redact()` substitutes `***` per slot name before the log is written;
   **canary test**: set a `CANARY_<rand>` value, run one list/call, then grep all logs and run_events; a hit means failure.
4. **`tool call` is never retried**; only `initialize` / `tools/list` are allowed once.
5. **process-group reaping**: `detached:true` + `MSG.MCP_PROCESS` registration; agentd kills the pgid again on every termination path.
6. **reserved names are checked on both sides** (portal validation + before runner injection).
7. **`hidden` is blocked in all three places**: it does not appear in materialization, `search` does not return it, `call` returns `mcp_tool_hidden` directly.
8. **timeout ceiling**: `timeout_ms` ≤ 300 s; the stdio first-frame timeout uses the same value.
9. **the stdio child environment is narrowed**: it does not inherit the worker's full env, it only gets a whitelist
   (`PATH` `HOME` `LANG` `TZ` `TMPDIR`) + slot values; `ERIX_*`/`STATION_*` are never passed.

---

## 11. the test matrix (missing one means not done; the ones marked "reverse" must go red when the implementation regresses)

**portal**
- `market-mcp.test.js`: 12 negative cases for transport/slots/reason (reserved names, `secret+context`, `stdio+header`,
  `http+env`, illegal exposure/lifecycle, `resident≠false`, a url that is not http(s), a command containing a space, duplicate slot names…);
  installing `kind='mcp'` **does not touch the disk** (asserts the `skills/` directory is unchanged); enabling with a missing slot 409 + `details.missing` (**reverse**: once filled in it can be enabled);
  `GET secrets` contains no values (**reverse**: grepping the plaintext in the response JSON = 0); after `PUT secrets`, `has_value=true`;
  writing a value with no key 503 and **the decryption path is unavailable** (the server moves into missing).
- `secrets.test.js`: the encrypt/decrypt round trip; **AAD moved across FDEs cannot be decrypted (reverse)**; switching the item cannot be decrypted; key length validation.
- `materializer-mcp.test.js`: the shape of `mcp.json` + names in ascending order + two renders byte-identical + **a secret scan (the canary does not appear)**;
  `hidden` does not appear at all (**reverse**); an empty installation `{"version":1,"servers":[]}`; the `mcp` section of `capabilities.json`
  contains only name/description/exposure/tool_count (**asserts that no tool names are present**) + the skills section is not squeezed out when the budget is tight (**reverse**).

**runner**
- `mcp-client.test.js`: the handshake order; `tools/list` caching; `call` success / `isError`; the per-request timeout;
  `initialize` retries once on failure while `call` **is not retried (reverse)**; `close()` is idempotent and the signal sequence
  `stdin.end → SIGTERM → SIGKILL`; HTTP `Mcp-Session-Id` caching and a re-handshake on 404;
  **a redirect crossing an origin drops the injected headers (reverse)**.
- `mcp-tool.test.js`: the four actions; **when every server is down `search` still hits from the cache (reverse: delete the cache and there is no hit)**;
  `call` missing `server` / an unknown tool / same-name ambiguity are the three refusals; a `hidden` tool gives `mcp_tool_hidden` (**reverse**);
  `direct` tools expand into independent schemas and `executeTool` can route them (**reverse**: switching back to deferred does not expand them);
  `signal` cancellation (asserts that `notifications/cancelled` is emitted).
- `mcp-servers.test.js`: reading `mcp.json` + fetching values over IPC, both the success and the failure state; a missing slot ⇒ not registered + `missing`;
  **reserved names are rejected a second time on the runner side (reverse)**.
- `capability-index.test.js` extension: rendering the `mcp` section; **when sharing 4 KiB with skills, skills are not truncated (reverse)**;
  an empty `mcp` section ⇒ the output is byte-for-byte equal to v1 (**reverse**, anti-regression).
- `agentd-mcp.test.js`: `MCP_CONFIG_REQUEST` goes through the token proxy (a fake fetch); on failure ⇒ degrade without killing the run;
  once `MCP_PROCESS` is registered, a watchdog kill also kills that pgid (**reverse**: without registration it is not killed).

**frontend**
- `AdminMarketView.spec.ts`: the kind=mcp field group; no request is sent when `reason` is missing; adding and removing slots; `inject` is locked to the transport;
  the credential panel shows only "set/not set" + **a source-level assertion that no value-reading request exists**.
- `MarketView.spec.ts`: the kind badge; `secrets_ready=false` ⇒ the enable button is disabled + the copy; **no value-input box (a DOM assertion)**.
- `localeParity.spec.ts`: new keys come in pairs across the two languages.

**e2e on a real deployment (the main agent does it personally)**
1. start a **mock MCP server** (a stdio node script exposing the two tools `echo` + `delete_all`, `ECHO_PREFIX` is read from env);
2. admin publishes `kind='mcp'` (stdio + the slot `ECHO_PREFIX`, `exposure=deferred`, reason=stateful) → set the value → publish;
3. `alice` installs + enables → the server appears in `~/.erix/mcp.json` and **the slot value cannot be grepped**;
4. in a session `mcp list` → `search` → `call echo` ⇒ returns `PREFIX:hello` (proving the injection works);
5. `list` triggers the metadata backfill ⇒ the DB `manifest.tools_cache` has a value ⇒ the next materialized `mcp.json` carries tools;
6. delete the slot value and enable again ⇒ 409; it recovers once filled in;
7. change that entry to `hidden` and republish ⇒ the server does not appear in a new run and `call` reports `mcp_tool_hidden`;
8. the three paths: normal end + clicking "stop" + engineering one watchdog kill ⇒ `pgrep -f mock-mcp` is 0 in all of them;
9. create another entry in the `direct` tier ⇒ the tool surface shows the independent tool `mcp__<server>__echo` and it can be called directly.

---

## 12. not done (P2 / P3, with the trigger condition)

| item | the trigger condition |
|---|---|
| **form factor ②**: a resident MCP service inside the FDE container | the appearance of "the connection must be kept across runs" (each-run reconnect >5 s, or a PTY/background task is needed) |
| **form factor ③**: a platform-side shared hub (#609) | multi-FDE shared services/credentials; ssh-type entries are offered. **phase 2a has started** (#946): the call surface / the authorization criteria / the credential carrier / the audit events, see §14; **the runner-side integration is 2b**, and the management plane (upstream of `health()`) is phase 3 |
| **runtime approval** (API + UI + IPC persisted to the DB) | a prerequisite of P2; P1 uses hidden fail-closed |
| resources / prompts / sampling / elicitation / tasks / MCP Apps | there is a concrete business scenario |
| a codemode-style script executor | the "script tool" capability exists first |
| OAuth | the upstream only supports OAuth and the business must use it |
| skill-subprocess isolation | the appearance of a real-machine incident where "a skill hangs the run" (ADR-008 unchanged) |

---

## 12.1 known boundary: the orphaned descendants after the group leader exits (2026-11-17 the audit adjudication)

**phenomenon**: the stdio MCP server forks out descendants and then the group leader exits, while the descendants inside the group are still there; now the worker-side
`notifyProcess('exit')` has already removed the pgid from the host ledger, and at cleanup `killChildGroups` has no entry for it
⇒ the descendants survive until the end of the container lifecycle.

**the adjudication: do not fix, register it as a boundary.** the reason: after the group leader exits, finishing off by pgid carries a **PID reuse** risk (it may kill an unrelated process group),
and the repository has long been in these very terms for shell child process groups (the `agentd.js` `shellPgids`) — "natural exit, no finish-off,
the whole group is finished off only on the worker's termination path". the two channels must use consistent terms, otherwise a "shell groups conservative, MCP groups aggressive"
hidden asymmetry would appear; changing this is a security-policy change, it should go through a design review rather than changing code along with one audit.

**a runnable criterion (when changing it, make it red first)**: MC-6 in `runner/test/mcp-client.test.js`, "when the child process has already exited naturally
`close()` no longer does a finish-off" — to really make the MCP side more aggressive than the shell side, this test goes red, and whoever changes it must explain in the PR
"why the MCP PID reuse risk is acceptable".

**the real upper bound of the risk**: a server that would leave descendants behind after the group leader exits is itself "a resident process with no lifecycle management",
by the admission rationale of §4 it should go through form factor ②/③ (P2/P3), rather than the stdio subprocess of form factor ①.

## 13. the design basis: the comparison of pi's two implementations

| decision point | pi built-in MCP | pi-mcp-adapter v7 | our choice |
|---|---|---|---|
| tool surface | `exposure ∈ {codemode, deferred, direct, hidden}` (codemode is the default) + `toolExposure` wildcard | a single `mcp` proxy tool + `scriptTools` | **a single `mcp` gateway** + `direct` expands into standalone tools (`mcp__s__t`) + `hidden` not materialized |
| process | on session start, launch all enabled | starts only on the first call, stops after 10 min idle | form factor ①: lazily started within a run, all stopped at run end; `lifecycle` is reserved for P2 (in P1 the two behave the same) |
| context notification | the `mcp_servers` section (one line per server) | same | the `mcp` section of `capabilities.json` (name/desc/exposure/tool_count) |
| metadata | `tools/list` after connecting | metadata cache (search still works when stopped) | cache materialized into `mcp.json` (direct carries the schema), runner backfills the DB |
| credential | `mcp.json` env / `!command`; OAuth lands in a file | OAuth goes into the keychain | **platform injection**: encrypted into the DB, agentd fetches on behalf and hands it to the worker via IPC, values never appear in platform files |
| retry | resources retried once; **tool call is not retried** | same + backoff | same (circuit-breaks after 3 consecutive failures) |
| long results | >20 KB cuts out the middle + the full text lands in a temp file | same | same (`/tmp/erix-mcp/`) |
| dangerous tools | permission extension | built-in `approveTools` | P1: `hidden` fail-closed; the approval channel is P2 |
| installing servers | `pi mcp add` + `/reload` | install by URL in conversation | only for admins (the release process); users can only install already-published entries |

**not copied over**: install by URL (= gives the user arbitrary code execution + arbitrary egress), OAuth/keychain (there is none in the container, and it conflicts with "credentials only on the platform"),
launching all of them at session start (a per-run worker + pi measured 100 servers = 7 GB in practice).

## 14. form factor ③ hub: the call surface / the authorization criteria / the credential carrier / the audit events (issue #946 phase 2a, portal side)

**in one sentence**: the credentials of private-network MCP servers **live only on the platform**; the FDE container **holds neither the credentials nor a direct connection to the private network**,
it can only hand "which tool of which server to call, and what the arguments are" to the platform, and the platform makes the call once on its behalf and returns the result.

why not let the container connect itself: **getting the credential equals getting the ability to "connect directly to that whole intranet"**. form factor ② (injecting values into the container env)
gives both of these to the FDE together — what runs inside the container is user-controllable code, so the boundary "the private network is reachable only by the platform" is in fact
distributed together with the credential. form factor ③ cuts the two apart: **capability is distributed (which tool can be called), the credential is not distributed (cannot reach anything else)**.
the cost is one extra hop (container → platform → private network), and what is gained is: changing the credential does not touch the FDE, private-network addresses do not leave the platform,
a single call has a platform-side record.

### 14.1 the call surface

- endpoint: `POST /api/internal/mcp/hub/call` (mounted in the existing `/api/internal/*` section, authentication reuses
  **per-container Bearer token**, no second scheme is built; the contract is in `docs/api/portal.md` §4.18-3).
- the input has only three fields: `{ slug, tool, args }`; the output is `{ ok: true, result }` (`result` is the verbatim return of MCP
  `tools/call`) or `{ ok: false, error: { code } }`.
- **the FDE identity is derived only from the container token** (`fde_name` is on `identity.container`, not on `user` — 
  this is the same pitfall and the same handling as `/api/internal/mcp/servers`), and the body/query may not specify the FDE.
- the process pool (`portal/src/mcp-hub.js`): by `slug` **lazy start + resident reuse**; a process dying or timing out ⇒
  **this call is not retried** (`tools/call` may already have run its side effects, in the same terms as conclusion 6 of §0), and it is launched again on the next call.
- restart uses **exponential backoff with a ceiling**: only "start / handshake failure" counts as a failure (dying after it is up is not counted, otherwise one crash
  would hold back the next call), the backoff starts at `250 ms`, `×2`, capped at `30 s`; a new call within the window gets `429 mcp_backoff` straight away
 — **the gate blocks before spawn**, so "do not hammer the private network with infinite retries" is delivered by not spawning, not by sleeping.
- process discipline **copies §6.8 / §12.1 verbatim** (`detached:true` forms its own process group ⇒ kill hits `-pgid`;
  `stdin.end()` → `SIGTERM` → grace → `SIGKILL`; the group leader exiting naturally **no finish-off**; env **whitelist** + slot values).
  **does not import `runner/lib/mcp-client.js`**: the build context of the portal image is isolated from `runner/`
  (in the same terms as `portal/src/build-info.js`'s "cross-package, do not import; tests pin the sync"), and the two lifecycles are different to begin with
  (the runner one is **once per run** and fully stopped at run end; the hub must **stay resident across runs**).
- **the fallback hard floor**: the hub `SIGKILL`s the whole group of registered child processes inside `process.on('exit')`, and destroys the three pipes during reaping.
  the reason is not tidiness but **hanging**: with the group leader `detached:true` ⇒ the child does not exit with the host, and an orphan holds **the inherited stdout
  write end**, and any process holding the same write end can make "the read end never reaches EOF" (measured: because of one orphan fake server, `node --test`
  hung as a whole). on the platform side there is no agentd that can finish off for us, so this must be done inside the process itself (criterion HA-10).

### 14.2 the authorization criteria (only allowed when **all** three criteria hold)

| # | criterion | table / column | deny reason |
| --- | --- | --- | --- |
| 1 | the FDE has an install row for this entry and it is **enabled** | `fde_capability_installs.enabled = true` (by `fde_id` + `item_id`) | `not_installed` / `install_disabled` |
| 2 | the entry is published | `capability_items.state = 'published'` | `item_not_published` |
| 3 | the entry is MCP | `capability_items.kind = 'mcp'` | `item_not_mcp` |

There is one more precondition: **the container identity must carry `fde_name`** (if it cannot be obtained ⇒ we cannot answer "which FDE this container belongs to" ⇒
we can only deny, `container_identity_missing`).

- **deny ⇒ zero upstream requests** (not "denied but first ask upstream"): if a criterion fails we return, neither spawning nor sending a frame.
  This is pinned by two lines of evidence: the fake server's own call-count file reads 0, and the hub's `callTool` spy count reads 0.
- relation to §5.1: §5.1's materialized read face (`listMcpServersForFde`) additionally filters `exposure === 'hidden'`,
  that is the terms of the **shipped list**; the criteria in this section do **not include** exposure — whether a call is allowed looks only at the three criteria above,
  do not tie the two together (tying them would produce "visible in the admin console but the call does not go through" or the reverse).
- this slice does **not read** the values of `capability_param_values` (see §14.3); nor does it do the approval channel of §9 (approval of `hidden` tools
  in the hub is still P2).

### 14.3 the credential carrier: platform credential files (**never enters the database, never enters the image, never shipped down to the FDE**)

| dimension | the terms |
| --- | --- |
| location | `<credsDir>/<slug>.<slot>`, one file per slot |
| directory source | env `MCP_CREDS_DIR`, default `<user home>/.config/mcp/creds` (tests inject a temporary directory) |
| permissions | `600`; placed by the ops/release side, **the platform does not write it** |
| read approach | reads only the slots the manifest **declared** (reads the "declaration" of `capability_params`, not the values) |
| where it goes | only into the **child-process env** (whitelist + slot values, same terms as §10.9) |
| where it must not go | logs, auditing, any HTTP response, `health()` output params |
| missing | a required slot missing ⇒ `mcp_credential_missing` and **does not spawn** (zero upstream requests); only the **slot name** appears in the error |

Relation to §3.1 / §7.2 (why one thing has two carriers, not a duplicated implementation):

- §3.1's `capability_param_values` is **in-database plaintext filled by the admin plane**, serving form ①/② — those two forms
  are in the terms of "the value must be shipped down to the container", so `GET /api/internal/mcp/servers` must hand out the plaintext value.
- form ③'s terms are exactly the opposite: **the value must not leave the platform**. So its carrier is **a file on the platform disk**,
  not that column in the database. This slice reads only the "slot declarations" (to know which files to read), and does **not read** the values in the database.
- the masking fallback follows §10.3: if the value has passed through the stderr tail it is replaced with `***<slot-name>` (criteria HA-4/EP-5 use a sentinel value to assert
  "response body / error body / auditing", all three places exclude it).

### 14.4 the audit events (two, both do not carry args)

| event | trigger | `details` (**the full set**, not "at least these") |
| --- | --- | --- |
| `capability_policy_denied` | the authorization criteria fail (`403`) | `{ fde, slug, tool, reason }` |
| `internal.mcp_hub_call` | reaches upstream (success `outcome:'ok'` / failure `outcome:'error'` + `code`) | `{ fde, slug, tool, outcome, durationMs }` (failure adds one `code`) |

- `target` is always `fde:<fde_name>`, `actor_id` is always `null` (the internal channel has no "person" actor).
- **why it does not carry `args`**: auditing is a long-term retention surface, and what the tool parameters carry is user data (possibly query strings, file paths,
  whole blocks of text). Carrying `args` would turn the ops log "who called which tool at what time" into a second copy of business data,
  and it is not consumed by any UI. Likewise `internal.mcp_hub_call` **does not carry the result body**.
- the credential value likewise cannot be read out from auditing (the value exists only in memory and the child-process env).
