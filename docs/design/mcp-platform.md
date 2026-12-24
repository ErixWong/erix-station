# MCP platform — design contract (issue #1237; server parameters are HTTP request header key/value pairs with a sensitive flag — issue #1250)

> **Language:** English · [简体中文](mcp-platform.zh.md)

> Positioning: an **independent MCP platform** inside erix-station: a registry of remote MCP servers,
> a platform-side runtime that calls them, per-role authorization, and an admin-console management
> surface. It can later be extracted into a standalone service shared with other agent platforms.
>
> This document **supersedes** the legacy MCP channel contract in
> [`mcp-integration.md`](mcp-integration.md) (issues #608 / #946). The legacy channel — capability-market
> `kind='mcp'` entries, stdio transports, the platform-side stdio process pool, the old runner MCP
> client and materialization — is retired; the new platform reuses the `mcp` gateway tool name and the
> "container → agentd → portal internal API" call path.
>
> Decisions were reviewed by an independent read-only design review (copilot) and recorded in issue
> #1237's comments. Implementation status lives in that issue; this page is the contract.

---

## 0. Boundaries and scope

1. **This project only defines and calls MCP.** It does not implement MCP servers and does not run
   MCP servers inside the platform (no child processes, no stdio).
2. **No capability market.** The MCP platform does not read or write `capability_items`,
   `fde_capability_installs`, `capability_params` or `capability_param_values`. The capability market
   is a separate future build; the skill market code paths remain untouched.
3. **Remote HTTP only.** Upstream must speak the MCP Streamable HTTP transport. Ordinary HTTP APIs
   (e.g. a REST developer platform) are not wrapped here — converting a plain HTTP API into MCP is the
   MCP server/platform's job, not this project's.
4. **Management UI lives entirely in the admin console.** There is no user-facing market or install
   page; users only see assigned servers through the LLM gateway tool.
5. **Everything is authorized by role.** MCP exposure is assigned per role (roles × servers matrix);
   nobody — including an `is_admin` role — automatically consumes every server.

---

## 1. Settled decisions

| # | Decision |
|---|---|
| 1 | Protocol client: official `@modelcontextprotocol/client` v2 (v2.6.0 or newer), protocol negotiation `auto` (supports both 2025-11-25 handshake/session and 2026-07-28 stateless) |
| 2 | Server parameters are **HTTP request headers**: rows of `key` (header name) / `value` / `sensitive`, stored **in the database, plaintext** (`value_plain`). A `sensitive` row is **write-only through the API** (`value` comes back as `null`, only `has_value` is echoed) and its value never appears in logs, audit, errors or responses; a non-sensitive row is **not a secret** — its value is returned in plaintext and is not redacted |
| 3 | Call history stores **full original request/response text**, plus a precomputed byte size; admin UI shows per-server history size and offers a cleanup button |
| 4 | Connectivity test and tool refresh are **two separate buttons**: test performs handshake + `tools/list` and reports connectivity/latency/tool count without writing `tools_cache`; refresh writes the cache |
| 5 | Enable gate: **both** a successful connectivity test **and** a successful tool refresh on the current configuration are required; changing URL, protocol, timeout or **any** request header (key, value or sensitive flag) resets both states |
| 6 | `is_admin` only grants admin-console access; it does **not** grant MCP consumption. The grants matrix defaults to off for every role, including `admin` |
| 7 | LLM tool surface is **gateway mode only**: the `tools` array carries a single fixed `mcp` tool (`list` / `tools` / `search` / `call`). Scene-based loading / direct expansion is deferred |
| 8 | Roles: a new `roles` table with `is_admin` and `description`; **one user has one role** (`users.role_id`), the old `users.role` column is dropped in the same migration; code never matches role names — only `is_admin` and stable ids |
| 9 | MCP ownership is defined **by role** (`mcp_role_grants`), not directly by user |
| 10 | `roles.description` is injected into the system prompt (so the model understands the current user) |
| 11 | Audit and call history are separate concerns: `audit_log` records configuration changes and policy denials (metadata only); `mcp_call_logs` stores full call messages (admin-only) |
| 12 | The legacy MCP channel is fully retired; the new platform reuses the `mcp` tool name and the hub IPC path with new internal endpoints |
| 13 | **There is no credential-slot concept** (issue #1250, migration `0068`): no slot name, no opaque id, no `required`, no per-slot description, no separate "set value" dialog and no standalone credential endpoints. A parameter is either a request-header row edited together with the server (`headers: [{key, value, sensitive}]`) or part of the URL — query-string parameters are written straight into the URL |

---

## 2. Protocol and client

- **Library**: `@modelcontextprotocol/client` v2 (official TypeScript SDK). Do not hand-write the
  protocol client.
- **Negotiation**: `versionNegotiation.mode = 'auto'`. The SDK probes the server (`server/discover`)
  before falling back to the 2025-11-25 handshake; the probe request must carry the injected
  request headers, and the probe counts against the call deadline.
- **Transports**: Streamable HTTP `POST` only. Responses may be a JSON object or an SSE stream scoped
  to the request. Session headers (`Mcp-Session-Id`) are managed by the SDK; a 404/410 on a session
  causes one fresh negotiation, never a retry of `tools/call`.
- **Retry rule**: `tools/call` is **never retried** (side effects may already have happened).
  Discovery (`tools/list`) and connectivity tests may retry once at most.
- **Deadline**: each operation has a total deadline (default `timeout_ms = 60 000`, ceiling
  300 000 ms) covering negotiation, handshake and the call. Timeout aborts the connection.
- **Result shape**: normalize upstream content into `content:[{type:'text',text}]`; preserve
  `isError` and `structuredContent` when present; non-text blocks are summarized (e.g. `[image omitted]`).
  Results larger than 20 KiB returned to the model are clipped to head 12 KiB + tail 8 KiB plus an
  explicit truncation marker naming the omitted byte count and pointing at the call history; a
  `structuredContent` whose serialized form exceeds 8 KiB is omitted and replaced by a one-line
  omission note. `mcp_call_logs` keeps the **full original** request/response text (never silently
  truncated), and `bytes` is the UTF-8 byte length of request + response.
- **Sensitive-header redaction**: the value of a header flagged `sensitive` that the upstream echoes
  back is replaced with `***` before it leaves the platform runtime — in the normalized result
  (`content[].text` and `structuredContent`), in mapped error messages, and in the `request` /
  `response` text written to `mcp_call_logs`. Values of **non-sensitive** headers are **not** redacted
  (redacting them would corrupt ordinary echoed text). Redaction happens platform-side (longest value
  first) and covers both the literal
  value and its JSON-escaped form (a value holding `"` / `\` / newline shows up escaped in the upstream
  JSON body); the structured deep-redaction also rewrites object **keys** and has no depth cut-off
  (cycles are guarded by a `WeakSet`), so the value reaches neither the model nor the admin UI nor
  the history row.
- **URL policy**: only `http` / `https`; URLs with `userinfo` are rejected. No host allowlist: the URL
  is configured by an administrator and trusted as configured. Redirects are re-validated per hop and
  injected request headers, `authorization` / `proxy-authorization` and the session header
  `mcp-session-id` are dropped when the origin changes. (Implementation: the client fetches
  with `redirect: 'manual'` and follows hops itself — checking the target URL on every hop, refusing
  past the hop limit, and stripping the injected header names from the next request when
  the origin changes.)
- **Header policy**: header keys must be valid HTTP tokens and must not collide
  (case-insensitively) with transport-managed headers (`Host`, `Content-Length`, `Content-Type`,
  `Accept`, `Transfer-Encoding`, `Connection`, `Mcp-Session-Id`, `Mcp-Protocol-Version`, `Mcp-Method`,
  `Mcp-Name`). Keys are unique per server **case-insensitively** (the primary key is `(server_id, key)`
  and migration `0068` adds a unique index on `(server_id, lower(key))`, so `Authorization` and
  `authorization` can never both be stored and one header is never injected twice). CR/LF and control
  characters are rejected in names and values.

---

## 3. Data model

Migrations are append-only (`deploy/migrations/`); `docs/data/schema.sql` stays a frozen baseline.

```sql
-- Roles
CREATE TABLE roles (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL UNIQUE,
  display_name text NOT NULL,
  description  text NOT NULL DEFAULT '',       -- injected into the system prompt
  is_admin     boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
-- Seed two ordinary rows (not "built-in" in code): admin (is_admin=true), fde (is_admin=false).

ALTER TABLE users ADD COLUMN role_id uuid REFERENCES roles (id);
-- Backfill from users.role ('admin' → admin role, 'fde' → fde role), then:
ALTER TABLE users ALTER COLUMN role_id SET NOT NULL;
ALTER TABLE users DROP COLUMN role;
```

```sql
-- MCP server definition
CREATE TABLE mcp_servers (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mark            text NOT NULL UNIQUE,        -- editable, unique, LLM-facing name
  name            text NOT NULL,
  description     text NOT NULL,               -- scenario description / when to use (prompt catalog)
  url             text NOT NULL,               -- remote Streamable HTTP MCP endpoint
  protocol        text NOT NULL DEFAULT 'auto',
  timeout_ms      int  NOT NULL DEFAULT 60000,
  enabled         boolean NOT NULL DEFAULT false,
  last_check_at   timestamptz,
  last_check_ok   boolean NOT NULL DEFAULT false,
  last_error_code text,
  tools_cache     jsonb NOT NULL DEFAULT '[]',
  tools_cache_at  timestamptz,
  created_by      uuid REFERENCES users (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Request headers injected on every upstream interaction (issue #1250, migration `0068`): the
-- credential-slot model (slot name / opaque id / required / description / standalone value dialog) is
-- gone, a parameter is simply a header row — name + value + sensitive flag.
CREATE TABLE mcp_server_headers (
  server_id   uuid NOT NULL REFERENCES mcp_servers (id) ON DELETE CASCADE,
  key         text NOT NULL,                    -- HTTP header name (human-readable, editable)
  value_plain text NOT NULL,                    -- a header always carries a value: no "unset" state
  sensitive   boolean NOT NULL DEFAULT false,   -- true = secret: write-only API, value redacted
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid REFERENCES users (id),
  PRIMARY KEY (server_id, key)
);
CREATE UNIQUE INDEX mcp_server_headers_server_lower_key
  ON mcp_server_headers (server_id, lower(key));  -- case-insensitive uniqueness within one server
-- History: migration `0067` (issue #1248) had renamed the old `mcp_server_credentials.name` slot name
-- to a generated opaque id `mcpc_<16 hex>`; `0068` drops that table for good (irreversible), carrying
-- `target` over as `key`, keeping the plaintext value and marking every migrated value `sensitive = true`
-- (only rows that actually had a value are carried over — an unset declaration has no header to inject).

-- Role ↔ server grants
CREATE TABLE mcp_role_grants (
  server_id  uuid NOT NULL REFERENCES mcp_servers (id) ON DELETE CASCADE,
  role_id    uuid NOT NULL REFERENCES roles (id) ON DELETE CASCADE,
  tools      text[],                           -- reserved; simple version leaves NULL = all tools
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (server_id, role_id)
);

-- Call history (full original payloads)
CREATE TABLE mcp_call_logs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  server_id   uuid NOT NULL,                   -- immutable snapshot id (no FK cascade)
  server_mark text NOT NULL,                   -- snapshot of mark at call time
  role_id     uuid,
  role_name   text,
  user_id     uuid,
  user_login  text,
  kind        text NOT NULL CHECK (kind IN ('call','tools_list','test')),
  tool        text,
  outcome     text NOT NULL CHECK (outcome IN ('ok','error')),
  error_code  text,
  duration_ms int,
  request     text,                            -- full original request text
  response    text,                            -- full original response text
  bytes       int  NOT NULL DEFAULT 0,         -- UTF-8 byte length of request + response
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mcp_call_logs_server_ts_idx ON mcp_call_logs (server_id, created_at DESC);
CREATE INDEX mcp_call_logs_created_idx   ON mcp_call_logs (created_at);
```

**Header storage boundary (explicit).** The DB is the single store for MCP server request headers. The
database, its backups and restore access are the trust boundary. A row flagged `sensitive` is
**write-only through the API** (`value` is returned as `null`, only `has_value` is echoed): UI/API
surfaces never see it, which protects the surfaces but not a database dump, and its value is never
logged, audited, echoed in errors, or materialized into an FDE container. A **non-sensitive** row is
not a secret: `GET /servers/:id` returns its value in plaintext so an administrator can read and
correct it.

**Config invalidation.** Changing `url`, `protocol`, `timeout_ms`, or **any** request header — added,
deleted, key renamed (even a case-only change), value rewritten, or the `sensitive` flag toggled —
resets `last_check_ok = false`, `tools_cache = '[]'`, `tools_cache_at = NULL`; the server must be
tested and refreshed again before it can be enabled. Those same writes also bump
`mcp_servers.config_version` (migration `0066`). `testServer` / `refreshTools` read it before the
network call and check it with an **atomic** CAS on **both** the success and the failure branch (the
check, the `mcp_call_logs` write and the audit row all share one transaction): writes use a row-locking
`UPDATE ... WHERE id = $1 AND config_version = $n`, while the failed-refresh branch locks the row
with `SELECT config_version ... FOR UPDATE` inside the transaction and compares under that lock (it
writes no cache and no gate). The row lock serialises "compare → write log → commit" against config
updates (`updateServer`, the sole writer of the base config **and** of the request headers), so no config change can slip
in between the comparison and the log write. A mismatch means the config changed while the operation
was running, so the stale result (old `last_check_ok` / `last_error_code` / `tools_cache`, or a stale
error) is discarded — only an `mcp_config_changed` log row is recorded — and the call answers
`mcp_config_changed`.

---

## 4. Roles and authorization

- A user is an administrator iff their role has `is_admin = true`. Code checks `is_admin`; role
  names are data and may be renamed. Roles are deletable when no user references them, subject to
  the last-admin invariant.
- **Last-admin invariant**: at least one user with `status = 'active'` whose role has
  `is_admin = true`. Every write path that can shrink that set — role `is_admin` update/delete, user
  role/status update, offboarding, automatic credential disable, provisioning, bootstrap — takes the
  same transaction-level advisory lock (`LAST_ADMIN_LOCK_KEY`).
- `bootstrap-admin` creates a default `admin` role (`is_admin = true`) only when no `is_admin` role
  exists; CLI user creation accepts a role name/id and defaults to a non-admin role.
- **Consumption authorization** (per call, fail-closed): server `enabled = true`, role has a row in
  `mcp_role_grants`, and the server passes the enable gate (`last_check_ok = true` and non-empty
  `tools_cache`). Denied ⇒ 403 + audit + **zero upstream requests**.
- `tools = NULL` in a grant means **all current and future tools** of that server. The matrix UI states
  this explicitly; per-tool subset UI is not delivered in the simple version.
- The system-prompt catalog lists only servers granted to the current user's role; descriptions are
  flattened and clipped (300 chars).
- **Role description injection**: the claim ticket carries `role_name` / `role_description`; agentd
  forwards them in `RUN_START`; the worker appends a deterministic section:

```
## Current user role
- <role name>: <description>
```

  Control characters are stripped, description is clipped to 300 chars, and the section is omitted
  entirely when absent/empty (the system prompt stays byte-identical).

---

## 5. Runtime and call chain

```
LLM (runner inside the FDE container)
   │  single gateway tool: mcp({ action, scenario, tool, args, query })
   ▼
agentd (per-container token, IPC proxy)
   ▼
portal internal API
   ├─ GET  /api/internal/mcp/servers   → assigned servers (no URL, no request headers)
   └─ POST /api/internal/mcp/call      → { mark, tool, args } → platform calls upstream
   ▼
MCP platform runtime (portal)
   ├─ identity: container token → FDE → user → role
   ├─ authorize: enabled + grant (+ enable gate)
   ├─ headers: read from mcp_server_headers, inject as HTTP headers
   └─ client: @modelcontextprotocol/client v2 over Streamable HTTP
   ▼
remote MCP server (anywhere)
```

- The worker receives the assigned server catalog at run start through agentd (same IPC pattern the
  old MCP config fetch used); it never receives URLs or header values.
- The gateway tool is the only MCP entry in the `tools` array; it is fixed-size and does not grow
  with the number of servers.
- `list` returns assigned servers (mark, name, description, tool count). `tools` returns the cached
  tool list + `inputSchema` for one server. `search` does a local substring match over cached tools.
  `call` requires `scenario` (= `mark`) and `tool` (upstream name), and passes `args` verbatim.
- Every call re-checks authorization in the platform; disabling a server or revoking a grant takes
  effect on the next call (an already-running run may still show the old catalog).
- Errors: `mcp_unreachable`, `mcp_call_timeout`, `mcp_bad_response`, `mcp_credential_missing`,
  `mcp_policy_denied`, `mcp_disabled`, `mcp_not_ready`, `mcp_tool_unknown`; `test` / `refresh-tools`
  additionally answer `mcp_config_changed` when the config was edited mid-flight (§3).
- A policy denial stays fail-closed even when the audit write itself fails: the call is still denied
  with zero upstream requests and the same response shape, but the body carries `auditFailed: true`
  and a `warn` line (no args, no header values) is logged. Nothing turns a 403 into a 500.

---

## 6. Admin console

All pages require `is_admin`; every write is audited.

### 6.1 MCP → Servers

- **List**: mark, name, description, URL, enabled, tool count, granted role count, last connectivity
  state, last call time, history size (`SUM(bytes)`).
- **Detail**:
  - Base config: mark (editable, unique), name, description, URL, protocol, timeout, enabled.
  - **Request headers** (`headers`): a list of rows, each `key` (the HTTP header name) + `value` + a
    `sensitive` checkbox. There is **no slot name, no opaque id, no `required`, no per-slot description
    and no separate set-value dialog** — headers are added, edited and removed inline in the create/edit
    form together with the base config (issue #1250). A **sensitive** row is write-only: the form shows a
    placeholder instead of the value and an empty submission keeps the stored value (changing or clearing
    it means sending a new non-empty value; deleting the row deletes the value). A **non-sensitive** row
    echoes its value in plaintext and is edited like any other text field. Key collisions
    (case-insensitive), reserved headers and CRLF are rejected.
  - **URL parameters are not a separate concept**: anything that belongs in the query string is written
    directly into the URL field (the URL is edited as one field, and its validity is checked by
    `validateUrl`: `http`/`https` only, no `userinfo`).
  - Tools: cached list (name, description, schema size, cached time) + **Refresh tools** button.
  - Connectivity: last result + **Test connectivity** button.
  - History: per-server call history + **Clean history** button.
- **Enable gate**: enabled only when `last_check_ok = true` **and** `tools_cache` is non-empty (a header
  always carries a value, so there is no "missing credential" reason left). Changing
  URL/protocol/timeout or any request header (add / delete / rename / value / sensitive flag) resets the
  gate.
- **Delete**: cascades request headers and grants; history rows remain readable through their snapshots.

### 6.2 MCP → Grants matrix

- A 2D table: rows = roles, columns = servers. Each cell toggles on/off with immediate save and
  audit (`admin.mcp_grant_updated`).
- Single editing entry for grants; server detail shows authorized roles read-only.
- Disabled servers can still be granted but remain uncallable until enabled.
- New roles and new servers default to off; `admin` is no exception.

### 6.3 MCP → Call history

- Cross-server list with filters (server, role, user, kind, outcome, time); click a row to inspect
  the full request/response text.
- Shows per-server storage size and a cleanup button (per server, plus global clear).
- Pagination; large payloads collapsed by default.

### 6.4 Roles

- Role list: name, display name, `is_admin`, description, user count, granted MCP count.
- Create/edit: name, display_name, description, `is_admin` toggle.
- Delete: blocked while users reference the role; blocked if it would break the last-admin invariant.
- Users are assigned one role from the user edit page.

### 6.5 Connectivity test vs refresh tools

- **Test connectivity**: platform connects with the stored request headers, runs handshake + `tools/list`,
  measures latency, records `last_check_at` / `last_check_ok` / `last_error_code`, and writes a
  `kind='test'` history row. It does **not** write `tools_cache`.
- **Refresh tools**: calls `tools/list`, saves `tools_cache` + `tools_cache_at`, writes a
  `kind='tools_list'` history row.
- Both run server-side with a 10-second timeout; failures surface the error code and do not disable
  the server automatically.

---

## 7. Audit and call history

| | `audit_log` | `mcp_call_logs` |
|---|---|---|
| Records | admin config changes (server create/update/delete, request-header writes; a sensitive write/delete audits `{key,set}`, a non-sensitive one is covered by the server row's `{changed, header_keys, sensitive_keys}` — grant toggles, history cleanup counts) + policy denials | every upstream interaction: `call`, `tools_list`, `test` |
| Content | metadata only; **no args, no results, no sensitive header values** | full original request/response text (admin-only), values of sensitive headers echoed by the upstream replaced with `***` |
| Lifecycle | long-lived | manual cleanup + automatic retention |

Notes: the history text is stored as-is — no silent truncation; `bytes` is the UTF-8 byte length of
`request` + `response`. Model-facing clipping (§2) applies only to what the model sees. A policy-denial
audit write that fails still leaves the call denied, flagged with `auditFailed: true` plus a `warn` log.

---

## 8. Automatic retention

- No new loop: hang on the existing hourly cleanup slot inside `startReaperLoop`
  (`portal/src/internal.js`), already used for expired idempotency keys and system metrics retention.
- New option `mcpLogRetentionDays`, configured by env `MCP_LOG_RETENTION_DAYS` (default 30, `0` =
  keep forever), passed from `cli.js serve`.
- Hourly: delete `mcp_call_logs` older than N days in batches using the `created_at` index; log the
  deleted count; failures only `warn` (never block the reaper's main duty).
- Note: `DELETE` frees logical rows, not necessarily on-disk file size; the UI labels the number as
  logical data size.

---

## 9. API surface

Admin (all require `is_admin`):

```
GET    /api/admin/mcp/servers
POST   /api/admin/mcp/servers
GET    /api/admin/mcp/servers/:id
PUT    /api/admin/mcp/servers/:id                      # + headers: [{key, value?, sensitive?}]
DELETE /api/admin/mcp/servers/:id
POST   /api/admin/mcp/servers/:id/enabled
POST   /api/admin/mcp/servers/:id/test
POST   /api/admin/mcp/servers/:id/refresh-tools
# No credential endpoints: request headers are read and written with the server itself
# (`GET` returns `headers[]`, sensitive values as `null`) — issue #1250 retired
# `GET/PUT/DELETE /api/admin/mcp/servers/:id/credentials(/:slot)` and `mcp_server_credentials`.
GET    /api/admin/mcp/grants                         # matrix data
PUT    /api/admin/mcp/grants                         # { role_id, server_id, allowed }
GET    /api/admin/mcp/logs?server=&role=&user=&kind=&outcome=&before=
POST   /api/admin/mcp/servers/:id/logs/clear
POST   /api/admin/mcp/logs/clear
GET/POST/PUT/DELETE /api/admin/roles
```

Internal (per-container token only):

```
GET  /api/internal/mcp/servers   # assigned servers, no URL/credentials
POST /api/internal/mcp/call      # { mark, tool, args }
```

---

## 10. Legacy channel retirement

Retired together with this design:

- `portal/src/mcp-hub.js` (stdio process pool), `portal/src/mcp-credentials.js` (platform credential
  files), MCP parts of `portal/src/market.js`, `renderMcpJson` / `mcp.json` materialization in
  `portal/src/materializer.js`, old internal/admin MCP endpoints in `portal/src/http.js`;
- runner `runner/lib/mcp-client.js`, `mcp-tool.js`, `mcp-servers.js`, MCP assembly and scene wiring
  in `worker.js`, MCP IPC proxies/process-group ledger in `agentd.js`, MCP section in
  `capability-index.js`;
- admin-market and user-market MCP UI, old MCP tests, and legacy contract sections in
  `docs/api/portal.md` / `docs/data/model.md`.

`capability_*` tables stay for the skill market; legacy `kind='mcp'` rows are retired/inert.

**Implementation note (issue #1237 slice 5, landed)**:

- the retirement itself is the data-only migration `deploy/migrations/0065-retire-legacy-mcp.sql`
  (`DELETE FROM capability_items WHERE kind = 'mcp'`, irreversible; it cascades to `capability_params` /
  `capability_param_values` / `capability_files` / `fde_capability_installs`). The frozen `schema.sql` baseline is untouched;
- `portal/src/mcp-hub.js`, `portal/src/mcp-credentials.js`, `portal/src/capability-metrics.js` and their tests are deleted;
  `kind:'mcp'` is `409 capability_kind_unsupported` again (portal.md §4.18), and so are the audit actions
  `admin.mcp_credential_rotated` / `admin.mcp_credential_revoked` / `internal.mcp_servers_resolved` /
  `internal.mcp_hub_call` / `capability_policy_denied`;
- the admin surface also carries `GET /api/admin/mcp/logs/:id` (full request/response text of one row) and
  `GET /api/admin/mcp/servers/:id` returns the cached `tools` list (portal.md §4.26);
- retention of `mcp_call_logs` is the background duty `purgeOldLogs` (batched, driven by the hourly reaper slot), not an endpoint.
- **issue #1250 (headers key-value)**: the credential-slot model is retired — the
  `GET/PUT/DELETE …/servers/:id/credentials(/:slot)` endpoints and the `mcp_server_credentials` table are
  gone (migration `0068` replaced it with `mcp_server_headers`); request headers are edited together with
  the server as `headers: [{key, value, sensitive}]`, sensitive values are write-only while non-sensitive
  ones echo in plaintext, and the enable gate keeps only `not_tested` / `tools_not_refreshed`.

---

## 11. Security red lines

1. Container token → FDE → user → role; the body never supplies identity.
2. Deny ⇒ 403 + audit + zero upstream requests.
3. Values of **sensitive** headers never leave the platform DB/runtime: no values in materialized
   files, logs, audit, error messages or responses; the read API returns `value: null` and only
   `has_value`; a sensitive value echoed back by the upstream is redacted to `***` in results, errors
   and call-history text. A **non-sensitive** header value is ordinary configuration text: the admin
   detail returns it in plaintext and it is not redacted.
4. Only `http`/`https` URLs; no userinfo; redirects re-validated per hop with injected headers and
   `mcp-session-id` dropped across origins (`redirect: 'manual'`, hops followed by the client);
   reserved headers and CRLF rejected.
5. Admin UI and APIs require `is_admin`; `is_admin` alone grants no MCP consumption.
6. No runtime approval flow; fail-closed via grants, enable gate and server disable.

---

## 12. Tests and acceptance

Unit tests (all must be green):

- Migration and auth: `users.role` → `role_id` backfill; last-admin invariant under concurrent role
  `is_admin`/user role/status changes; bootstrap role fallback; role CRUD guards.
- MCP platform: server CRUD + mark uniqueness; request headers — sensitive values never appear in
  responses or audit while non-sensitive ones echo in plaintext, keys unique case-insensitively,
  reserved/CRLF keys rejected, every header change resets the gate and bumps `config_version`;
  URL/header validation; config invalidation resets test/refresh state; enable gate requires both;
  grants matrix; authorization denies with zero upstream; history full text + `bytes`; cleanup and
  retention; `roles.description` prompt injection.
- Runner: gateway tool actions; internal call path; deny handling; catalog filtered by grant.

Real-machine e2e (main agent runs it personally):

1. Admin configures the local searxng remote MCP server (URL + request headers, the secret one marked
   `sensitive`) in the admin console.
2. Test connectivity passes; refresh tools saves and displays the tool list; enable succeeds.
3. Role matrix grants the server to a role; a user with that role runs a session and calls
   `mcp list/tools/call` successfully; an ungranted role is denied with zero upstream calls.
4. Call history shows the full request/response and storage size; cleanup clears it.
5. Old MCP channel surfaces are gone from the UI and runner tool surface.

---

## 13. Not doing (simple version)

- Capability market integration; stdio; plain HTTP API wrapping; in-platform MCP servers.
- Per-role tool-subset UI (the `tools` column is reserved; grants cover all tools).
- Direct tool expansion / scene loading (`scene_tools`); gateway mode only.
- Runtime approval flow.
- Host allowlist for outbound URLs (admin-configured URL is trusted as-is).
- Exposing the platform itself as an MCP server to external agents (future standalone-platform option).
