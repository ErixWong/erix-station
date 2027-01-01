# Portal API contract

> **Language:** English · [简体中文](portal.zh.md)

> Status: **contract baseline (for parallel frontend / backend / mock development)**
> Based on: [`../design/fde-platform.md`](../design/fde-platform.md) (the spec, referred to below as "spec §x"), [`../design/principles.md`](../design/principles.md) (the rationale), [`../env.md`](../env.md) (environment facts, referred to below as "env §x").
>
> **This document only defines "the contract shape"** (endpoints, schemas, error semantics, the event envelope); it does not define the implementation. The frontend can develop from this document + mock data alone; when a backend implementation conflicts with this document, the spec prevails and an issue is filed.
>
✅ **Q7 is settled** (native `node:http` + a native frontend, zero web frameworks, runtime dependencies `pg` and a YAML config parser, principles §4; fde-platform appendix A): it does not affect any contract shape in this document; the implementation notes in the text are given in the terms of the settled decision.

---

## 0. Overview

> **Environment-value discipline**: the contract shape is decided only by the spec + principles and is **unrelated to the environment**. Every domain/URL in the text follows the deployment variables in env.md §10 (`BASE_DOMAIN` / `PORTAL_HOST` / `FDE_WILDCARD_HOST`); the concrete domains that appear in JSON examples (`station.fde.erix.vip`, `alice-p-8001.fde.erix.vip`, etc.) all assume **`BASE_DOMAIN=fde.erix.vip` (#57 settled: `BASE_DOMAIN` = **the umbrella domain** = `fde.<registrable domain>`, no longer the registrable domain)**, and are mock examples only — they do not constitute a design constraint. **`*.localhost` is not "a development-period workaround"**: it is the **code default fallback of `BASE_DOMAIN` (local startup, env §0/§1)**, with the code default being `localhost` (that is, local startup `http://station.localhost:8090`, no umbrella-domain prefix), and the code path is identical to production (dev `http://station.<BASE_DOMAIN>:8090`, production `https://station.<BASE_DOMAIN>`, scheme/port derived from the public entry configuration). The deployment target environment is not necessarily any machine that has been [measured].

| Item | Value | Source |
|---|---|---|
| Base URL | `https://<PORTAL_HOST>` (`PORTAL_HOST = station.<BASE_DOMAIN>`, BASE_DOMAIN is the umbrella domain ⇒ e.g. `https://station.fde.erix.vip`); local startup default fallback `http://station.localhost:8090` (`BASE_DOMAIN` code default = `localhost`) | env §1/§10 (#57 settled: umbrella-domain terms) |
| Service listening | inside the portal container `:8080`, publish **only `127.0.0.1:8080` (host loopback)**, reverse-proxied and forwardAuth'd by Traefik (host network); not exposed to the LAN | spec §5.3 / §6.4 / topology.md §2.2 |
| Charset / format | all `application/json; charset=utf-8` (SSE endpoints excluded) | — |
| Time format | ISO 8601 UTC (e.g. `2026-09-12T08:30:00.000Z`) | — |
| ID conventions | `run_id` uses **UUID** (spec §9.3: not derived from cwd); the remaining IDs are opaque strings and the frontend must not parse their structure | spec §9.3 |
| Authentication | session cookie (see §2); `/api/forward-auth` is called internally by Traefik and exposes no semantics to the browser | spec §6 |

### 0.1 The endpoint inventory

| Category | Method + path | Description |
|---|---|---|
| Site | `GET /api/site` | **Public, zero secrets**: the outward-facing URL of the two entrypoints (`userBaseUrl` / `adminBaseUrl`, §2.12; #450 A2). `200` even with no session |
| Site | `GET /api/health` | **Readiness probe** (the same handler as `/healthz`, `http.js:1218-1237`): ready `200 {status:"ok", version:{station,revision,builtAt}}` (`partialBuffer` only when buffered instances exist); not ready `503 migration_failed`; **no authentication required**, non-`GET` ⇒ `405` |
| Authentication | `POST /api/auth/login` | Step one: password check |
| Authentication | `POST /api/auth/login/preflight` | identifier-first preflight (#1220): `{login}` ⇒ `{required, email_code_ttl_seconds?}` —— creates no pending, sends no mail, needs no session (§2.2) |
| Authentication | `POST /api/auth/login/totp` | Step two: TOTP check, issues a cookie |
| Authentication | `POST /api/auth/login/email-code` | Step two: **email verification code** check, issues a cookie (#449, §2.3a)|
| Authentication | `POST /api/auth/login/email-code/resend` | Resends the email verification code (#449, §2.3b)|
| Authentication | `POST /api/auth/password-reset/request` | **Forgot password**: requests a reset code (#1034, §2.3c)|
| Authentication | `POST /api/auth/password-reset/verify` | Verification code + new password ⇒ changes the password directly and revokes all sessions (#1034, §2.3c)|
| Authentication | `POST /api/auth/logout` | Log out |
| Authentication | `GET /api/me` | Current user info (includes `must_change_password` and `file_upload_enabled`, §2.6)|
| Authentication | `POST /api/me/password` | **Self-service password change** (the only exit for the forced first-login password change in #255, §2.6a)|
| Authentication | `PATCH /api/me/locale` | **The user changes their account-level language preference** (#828 P1, writes `users.locale`, §2.6b)|
| Git credentials (own) | `GET /api/me/git-credential` | **Self-service surface**: lists the credentials of the user's own `fde_name` ⇒ `{items:[{host,protocol,username,token}]}`, `token` **is masked** (§2.16)|
| Git credentials (own) | `PUT /api/me/git-credential` | Configure one host ⇒ `{host,username,configured:true}` (**does not echo the token**, §2.16)|
| Git credentials (own) | `DELETE /api/me/git-credential` | Delete one host ⇒ `{host,deleted}`; ⚠ `host` goes through the **JSON body**, not `?host=` (§2.16)|
| Edge authorization | `GET /api/forward-auth` | Traefik forwardAuth callback (not a browser API) |
| Project | `GET /api/projects` | Project list (**archive read-only**, after P5 no new rows enter the table ⇒ normally returns empty `items`, §3.2/§3.3) |
| Project | `POST /api/projects` | **retired `410 project_api_retired`** (directories are projects, §3.3) |
| Project | `GET /api/projects/:id` | Project details (archive read-only; `ports` is always empty, §3.4) |
| Project | `PATCH /api/projects/:id` | **retired `410 project_api_retired`** (§3.5) |
| Project | `DELETE /api/projects/:id` | **retired `410 project_api_retired`** (§3.6) |
| Directory | `GET /api/dirs` | Directory dropdown: the first-level directories of `~/projects/` + a badge for non-terminal runs (P5 "directories are projects"; **this table had missed it before, now added**). **Page-number pagination (#1213, §1.3)**: `?page=&page_size=` ⇒ `{ items: [{name, cwd, running_count, queued_count}], pagination: {page, page_size, total, total_pages} }` (ordering `name ASC`) |
| Directory | `GET /api/files/tree?cwd=&path=&after=&limit=` | One-level lazy expansion of the directory tree (read-only, rejects symlinks segment by segment; missed before, now added). **keyset pagination (#1213)**: `limit` defaults to 500, capped at 2000; `after` is an opaque composite cursor `<rank>:<name>` (`rank` in `d`\|`f`, directories first + code-point order on the name; an invalid `after` gives 400 `validation_failed` with `details.field='after'`); the response is `{entries, truncated, next_after}` (`next_after` is `null` when `truncated === false`). **A `.git` directory is not listed** (the jail refuses to enter it, #726 —— a listed node that cannot be opened is a guaranteed 400) |
| Directory | `GET /api/file?cwd=&path=` | Read-only preview of a single file (≤ 2MB, over the limit errors out rather than truncating; missed before, now added) |
| Directory | `GET /api/git-light?cwd=` | **the wrap-up light** (issue #359, decision D9): `{light: red\|yellow\|green\|grey, reason, repos[], partial, …}`; read-only, zero writes; the colour is a **pure projection of a snapshot** stored in `git_light_snapshots` (`portal/src/gitlight.js#projectGitLightFacts`) — **zero subprocess and no `.git` access on the portal host** (collection runs inside the FDE container, `runner/lib/git-light.js`). The DTO also carries `snapshot_available` (bool). **discovery is limited to within 2 levels of the project directory** (root = depth 0, `root/x` = 1, `root/x/y` = 2; repos at depth 3 and below do not participate, and `partial` is not recorded, #494). **if the scan did not finish (budget exhausted by directory count or repo count capped), only the green/yellow promise is voided, not the red already seen** (`partial:true` but `light:red` is kept, #494). **the read side answers grey when the snapshot cannot be trusted**: `container_unavailable` (the container is gone) → `no_snapshot` (no row) → `stale` (missing / older than 60s / a future timestamp), each with `partial:true` and `snapshot_available:false`. Per-repo grey reasons keep their own name (`unchecked_partial` / `git_unavailable` / `busy` / `unreadable`; any other `check_state` normalizes to `unchecked_partial`); repo judgements are `uncommitted`/`untracked`/`no_commits` (red), `shell`/`empty`/`no_repo`/`covered_by_outer_repo` (grey), `synced` (green), `unpushed_or_diverged`/`unknown` (yellow — `unknown` absorbs the old `no_remote`/`no_upstream`/`never_fetched`/`detached`). ⚪ is never shown as green. |
| Admin | `GET /api/admin/fdes/:fdeName/git-credential` | Queries a Git credential's host, username and mask |
| Admin | `PUT /api/admin/fdes/:fdeName/git-credential` | Configures a Git host credential |
| Admin | `DELETE /api/admin/fdes/:fdeName/git-credential?host=<host>` | Deletes a Git host credential |
| Admin | `GET /api/admin/fdes` | Minimal read surface for the FDE dropdown (always complete, unaffected by user-list pagination; #1213): `{items: [{fde_name, login}]}`, only users with a non-empty `fde_name`, ascending by `fde_name`; admin-only |
| Admin | `GET /api/admin/roles` | Role list (issue #1237 slice 1, migration 0064): `{items: [{id, name, display_name, description, is_admin, user_count, mcp_grant_count, created_at, updated_at}]}`, ordered by `created_at ASC, name ASC`; admin-only |
| Admin | `POST /api/admin/roles` | Creates a role: `{name, display_name, description?, is_admin?}` ⇒ `201 {role}`; name already taken ⇒ `409 role_name_conflict` (`details.field='name'`); audit `admin.role_created` written in the same transaction |
| Admin | `PUT /api/admin/roles/:id` | Updates a role (partial, at least one field): `name` / `display_name` / `description` / `is_admin` ⇒ `200 {role}`; name taken ⇒ `409 role_name_conflict`; turning `is_admin` off when no other admin role has an active user ⇒ `409 last_admin`; unknown id ⇒ `404 not_found`; audit `admin.role_updated` |
| Admin | `DELETE /api/admin/roles/:id` | Deletes a role ⇒ `200 {deleted:true}`; still referenced by users ⇒ `409 role_in_use` (`details.user_count`); deleting the only remaining admin role ⇒ `409 last_admin`; unknown id ⇒ `404 not_found`; audit `admin.role_deleted` |
| Admin | `GET /api/admin/users?q=&page=&page_size=` | User list (excludes password hash/TOTP seed). **Page-number pagination (#1213, §1.3)**: `q` is a case-insensitive substring match over `login`/`display_name`/`fde_name` (empty/whitespace means absent; longer than 100 characters gives 400 `validation_failed` with `details.field='q'`); `page` starts at 1 (illegal ⇒ 1), `page_size` defaults to 10 and is capped at 100 (illegal ⇒ 10, above the cap ⇒ 100); the response is `{items, pagination: {page, page_size, total, total_pages}}` with `total_pages = ceil(total / page_size)` (0 when `total = 0`) and an out-of-range page returning empty `items` plus the real metadata; ordering is the stable total order `created_at ASC, login ASC, id ASC` |
| Admin | `POST /api/admin/users` | Creates a local FDE user |
| Admin | `PATCH /api/admin/users/:id` | Updates a user's profile, role, FDE name, or status |
| Admin | `DELETE /api/admin/users/:id` | Deactivates a user; when it has FDE resources, offboards asynchronously (the user row is kept permanently) |
| Admin | `POST /api/admin/users/:id/offboarding/retry` | Retries a failed FDE offboarding task |
| Admin | `POST /api/admin/users/:id/onboard/retry` | Retries a failed FDE **onboarding** task: `{onboarding:{state,step,error,errorEn?,llm_binding?}}`. **only when it "neither failed, nor has any rerunnable failed step" is `200` returned as-is**: `state=running` ⇒ **`409 onboarding_running`** (`http.js:2195-2197`); `state ∈ {done, awaiting_credential}` but the `llm-binding` step `failed` ⇒ **it is still re-queued** (the `hasFailedLlmBinding` branch of `onboarding.js:317-320`). The decision source: `if (row.state !== 'failed' && !(hasFailedLlmBinding && ['done', 'awaiting_credential'].includes(row.state))) return onboardingStatus(row);` |
| Admin | `POST /api/admin/users/:id/reset-password` | Resets the password and forces re-login |
| Admin | `POST /api/admin/users/:id/totp-reset` | Clears the TOTP binding and forces re-login |
| Admin | `POST /api/admin/users/:id/totp-enroll` | Binds/re-binds TOTP; the new seed is delivered only in this response and forces re-login |
| Admin | `POST /api/admin/users/:login/tokens` | **Issue an API token** (#736 + #1324/#1340, §2.13): signs on behalf of an FDE, `{name, scopes?, kind?}`⇒`201` (`kind` defaults to `agent_api`; any other value ⇒ `400 validation_failed`; admin owner ⇒ `403 forbidden`), the plaintext is shown **only this once**; non-admin⇒`403 insufficient_role`, duplicate name⇒`409 token_name_taken`, non-empty scopes⇒`400 scopes_unsupported` |
| Admin | `GET /api/admin/users/:login/tokens` | **List tokens** (#736 + #1324/#1340, §2.13): `?kind=container|agent_api` optional filter (invalid ⇒ `400 validation_failed`); `{tokens:[{id,kind,container_id,container,name,scopes,created_at,last_used_at,revoked_at}]}`, **does not return the hash**, includes revoked ones, sorted by creation time ascending; no `kind` ⇒ all kinds (container tokens included) |
| Admin | `DELETE /api/admin/users/:login/tokens/:id` | **Revoke a token** (#736, §2.13): idempotent `{status:"revoked", already_revoked}`; cross-account/not found⇒`404` |
| Admin | `GET /api/admin/mail/settings` | **Mail channel configuration: read** (#449, §4.12). **never returns the password**: only gives a `hasPassword` boolean; with no row (not configured) it still returns `200` + the default DTO |
| Admin | `PUT /api/admin/mail/settings` | **Mail channel configuration: write** (#449, §4.12). The password is **write-only**: a missing key = no change, `null`/`""` = clear; after persisting, the cache is invalidated **immediately** (does not wait for the 60s TTL) |
| Admin | `POST /api/admin/mail/test` | **Sends one test email using the saved configuration** (#449, §4.12). When not enabled ⇒ `409 mail_not_configured`; 5 times per hour per admin |
| Admin | `GET /api/admin/upload/settings` | **Single-file upload limit: read** (#485 slice A, §4.15). It returns the **currently effective value** + the **source** (`db`/`env`/`default`) + the allowed range; when the table does not exist / the read fails it still returns `200` (not 500)|
| Admin | `GET /api/admin/version` | **the three version fields (the "About" panel)** (#586, §4.16; #1213 page-numbered FDE list). read-only: server side / platform-side engine / each FDE (`items` + `pagination`), the three sections each mark their source; no new error codes |
| Admin | `PUT /api/admin/upload/settings` | **Single-file upload limit: write** (#485 slice A, §4.15). `{maxFileBytes}` must be a JSON integer between `1 MiB` and `1 GiB`, otherwise `400 validation_failed` and **nothing is persisted**; **the next upload takes effect** (no cache ⇒ no restart needed, and nothing needs to be invalidated)|
| Admin | `GET /api/admin/prompts` | **Platform prompts: read** (#596 slice A, §4.19). The current value of the three blocks (the `~/AGENTS.md` full-section override / conversation-title system / coach-judge system) + the effective full text + the byte budget + the read-only manifest; **when the table does not exist / the read fails it still returns `200`** (falls back to the built-in prompt, not 500)|
| Admin | `PUT /api/admin/prompts/agents-md` | **Platform convention full-section override: write** (#596 slice A, §4.19). `{text}` (`""` = restore the built-in template) gate: injected body ≤ 16384 **tokens** + the same rendering gate; effective timing same as above |
| Admin | `PUT /api/admin/prompts/title-prompt` | **Conversation title prompt: write** (#596 slice A, §4.19). `{text}` (`""` = use the built-in default) ≤ 2000 bytes; **no materialization involved** (`materializeEnqueued` is always `0`) ⇒ **takes effect on the next rename** |
| Admin | `PUT /api/admin/prompts/coach-judge-prompt` | **Coach judge prompt: write** (#1162, §4.19). `{text}` (`""` = use the built-in `JUDGE_SYSTEM_PROMPT`) ≤ 4000 bytes; **no materialization involved** (`materializeEnqueued` is always `0`) ⇒ **takes effect on the next judgement**; only the judge's system text is opened, the trailing output contract (`COACH_VERDICT`) is not |
| Admin | `PUT /api/admin/prompts/engine-judge-system` | **Engine judge `system`: write** (#1177 slice A, §4.19). `{text}` (`""` = follow the built-in `engine_judge_prompt_system` in erix-agent) ≤ 2000 bytes; **no materialization** (`materializeEnqueued` always `0`) ⇒ delivered into the engine as `engine_prompts` in the claim ticket (§4.19) |
| Admin | `PUT /api/admin/prompts/engine-judge-intro` | **Engine judge `intro`: write** (#1177 slice A, §4.19). `{text}` (`""` = follow built-in `engine_judge_prompt_intro`) ≤ 2000 bytes; no materialization ⇒ `materializeEnqueued` `0` |
| Admin | `PUT /api/admin/prompts/engine-judge-instruction` | **Engine judge `instruction`: write** (#1177 slice A, §4.19). `{text}` (`""` = follow built-in `engine_judge_prompt_instruction`) ≤ 2000 bytes; no materialization ⇒ `materializeEnqueued` `0` |
| Admin | `PUT /api/admin/prompts/engine-judge-direction` | **Engine judge `direction`: write** (#1177 slice A, §4.19). `{text}` (`""` = follow built-in `engine_judge_prompt_direction`) ≤ 2000 bytes; no materialization ⇒ `materializeEnqueued` `0` |
| Admin | `PUT /api/admin/prompts/engine-judge-appendix` | **Engine judge `appendix`: write** (#1177 slice A, §4.19). `{text}` (`""` = follow built-in `engine_judge_prompt_appendix`) ≤ 2000 bytes; no materialization ⇒ `materializeEnqueued` `0` |
| Admin | `PUT /api/admin/prompts/summarizer-system` | **Summarizer `system`: write** (#1177 slice A, §4.19). `{text}` (`""` = follow built-in `summarizer_prompt_system`) ≤ 2000 bytes; no materialization ⇒ `materializeEnqueued` `0` |
| Admin | `PUT /api/admin/prompts/summarizer-prompt-guide` | **Summarizer `promptGuide`: write** (#1177 slice A, §4.19). `{text}` (`""` = follow built-in `summarizer_prompt_guide`) ≤ 2000 bytes; no materialization ⇒ `materializeEnqueued` `0` |
| Admin | `GET /api/admin/tls` | **Certificate current state: read** (#456, §4.13). The on-disk certificate metadata + the coverage determination + the most recent verified-against-a-real-deployment result (**read-only cache, does not connect actively**) + whether a rollback backup exists. No certificate ⇒ `200` + `configured:false` |
| Admin | `PUT /api/admin/tls` | **Certificate upload/update** (#456, §4.13). Validation (PEM/key-pairing/not-expired/covers adminHost/confirmDomains) → back up the previous generation → write to disk (key 0600) → rewrite `tls.yml` (triggers reload) → the ledger → the audit log. 10 times per hour per admin |
| Admin | `POST /api/admin/tls/inspect` | **Parse but do not persist** (#456 M2, §4.13-3a): `{certPem,keyPem?}` → certificate metadata + a `keyMatches` tri-state + the coverage determination + `warnings`. **zero side effects** (no disk/DB/audit writes, does not touch `tlsLive`, does not burn the upload quota); 120 times per hour per admin |
| Admin | `POST /api/admin/tls/verify` | **verified against a real deployment** (#456, §4.13): connects to the default gateway's `TRAEFIK_ADMIN_PORT` + `servername=adminHost`, compares `fingerprint256` ⇒ `live`/`mismatch`/`unreachable`. 30 times per hour per admin |
| Admin | `POST /api/admin/tls/rollback` | **roll back to the previous generation** (#456, §4.13). Restore from `certs/prev/` + rewrite `tls.yml` + the ledger (`kind='rollback'`) + the audit log; no prev ⇒ `404 tls_no_previous` |
| Session | `GET /api/sessions` | the session list (dual pagination, §1.3: with `page` → `{items, pagination}`, else cursor `next_cursor`; `exclude_macro=1` filters macro sessions server-side; `kind=main|subagent` picks the session kind — **subagent sessions are hidden by default**) |
| Session | `POST /api/sessions` | create a session |
| Session | `GET /api/sessions/:id` | session detail (includes the message history + `last_seq`) |
| Session | `PATCH /api/sessions/:id` | rename the title |
| Session | `POST /api/sessions/:id/ai-title` | AI-generated rename (calls an LLM once on demand to generate the title, §4.5a) |
| Session | `GET /api/sessions/:id/coach` | read the progress-coach state CoachDTO (§4.5b) |
| Session | `PUT /api/sessions/:id/coach` | enable/disable the coach, change the interval (§4.5c) |
| Session | `POST /api/sessions/:id/coach/check` | check now (the time gate is ignored; all other gates stay in force; §4.5d) |
| Session | `DELETE /api/sessions/:id` | archive the session |
| Conversation | `POST /api/sessions/:id/messages` | send a message (creates a run) |
| Conversation | `GET /api/sessions/:id/events` | **the SSE event stream** (§5) |
| Conversation | `GET /api/sessions/:id/folded/:round` | the folded segment's "view original" (§4.4b, #189; **#375 changes the rule**: when `foldedRoundRange` exists it is rebuilt from the ledger) |
| Sub-run | `GET /api/sessions/:id/delegates?runId=` | **the sub-run roster** (§4.4c, delegation P2: reads the roster file in the FDE's home directory, zero DDL) |
| Sub-run | `GET /api/sessions/:id/delegates/:childRunId?runId=&tail=` | **the sub-run ledger projection** (§4.4c, a read-only message stream shaped like the main conversation) |
| Conversation | `GET /api/sessions/:id/events/history` | the history of the display-class run_events events (§4.4a, rebuilds the cards/panels after a refresh; also includes two kinds of **response-time synthesized items**: `partial_output` §4.4a-1 / `run_termination` §4.4a-2) |
| Conversation | `POST /api/sessions/:id/stop` | stop the current run |
| Conversation | `GET /api/runs/:id` | run detail (status / termination / usage / error) |
| Port | `GET /api/projects/:id/ports` | **retired `410`**: the read surface for port facts is the FDE-level `~/.erix/ports.json` (§4.7 / spec §8.2) |
| Port | `GET /api/me/ports` | **the own preview-port list** (#246 deliverable ②, §4.7a: lists only live rows, includes the `id` a ticket signing needs) |
| Port | `GET /api/admin/fdes/:fdeName/ports` | **admin lists other people's preview ports** (#246 deliverable ②, §4.7a; reading someone else's resource **always writes the audit log**) |
| Port | `POST /api/admin/fdes/:fdeName/ports/block` | **an admin changing a block = a relocation transaction** (#246 deliverable ②, §4.7a: in the same transaction release the old block + revoke the grant + insert the new block + enqueue the two derivation chains) |
| Port | `GET /api/admin/preview-ports/usage` | **pool occupancy overview (read-only)** (#256 deliverable ①, §4.7a: which segments are occupied / which segments are free end to end + `fde_names`, so that changing a block picks a free segment first; reading someone else's resource must write the audit log) |
| Port | `PATCH /api/ports/:id` | change the visibility level (exposure)——⚠ **not delivered** (no route, [measured] `404`; the ruling is settled: previews are not shared externally, see principles §3 / #250) |
| Port | `POST /api/ports/:id/preview-ticket` | issue a one-time preview ticket (§2.8) |
| Port | `POST /api/me/ports/batch-tickets` | **release a whole group in one click: N preview tickets signed by a single request** (#247, §4.7a: the cap = the pool block size, out of range `404`, the audit log is written per ticket, zero new error codes) |
| File | `POST /api/files/upload?cwd=&path=&name=[&overwrite=1]` | **the inbound channel: upload a file** (#472 slice B, §4.14: **the request body is raw bytes, not multipart**; the per-user capability bit `file_upload_enabled` is checked **before the body is received** ⇒ unauthorized `403 upload_disabled`; streamed to disk without being read into memory; same name `409 file_exists`, replaced only with `overwrite=1`) |
| File | `GET /api/file?mode=json\|stream\|download` | single-file preview (the default `json` behaviour is unchanged); `stream` carries Range/MIME/Disposition, `download` is an attachment (#366 P0, §4.11) |
| File | `GET /api/admin/preview-misses` | daily aggregation of 415/413 preview misses (#366 P1, §4.11; admin) |
| Approval | `GET /api/approvals` | the list of tool calls awaiting approval——⚠ **not delivered** (no route, [measured] `404`; the capability is ruled not to ship, see principles §3 / #249) |
| Approval | `POST /api/approvals/:id` | the approval decision——⚠ **not delivered** (same as above; the internal surface U10/U11 is kept as an archived protocol) |
| LLM admin | `GET /api/admin/llm/providers` | providers + model list (the two names of the model object are covered in §4.9) |
| LLM admin | `POST /api/admin/llm/providers` | **create a credential** (one provider = one LiteLLM credential): `{(credential_name\|name), base_url?, api_key?, description?, credential_info?, credential_values?}` ⇒ **`201`** `{provider}`, `models` in the response is **always `[]`** (§4.9-1) |
| LLM admin | `PATCH /api/admin/llm/providers/:id` | **change a credential**: `{base_url?, api_key?, credential_info?, credential_values?}`; ⚠ **any `enabled` yields `400`**——credentials have **no enable/disable** semantics (§4.9-1) |
| LLM admin | `DELETE /api/admin/llm/providers/:id` | delete a credential ⇒ **`204` with no body**; the models under it disappear with it (§4.9-1) |
| LLM admin | `GET /api/admin/llm/models` | **the full model catalogue** (the single source of truth = LiteLLM's DB, this site only forwards + projects) ⇒ `{items:[…]}`, **no server-side pagination, no filter parameters** (§4.9-1); the admin console paginates the catalogue **client side** (per provider, default 10 rows, plus a local search box) |
| LLM admin | `POST /api/admin/llm/models/:id/block` | **disable a model** (this site's only enable/disable entry point): no body ⇒ `{model_id, enabled:false}`, forwards to the upstream `POST /model/block` (§4.9-1) |
| LLM admin | `POST /api/admin/llm/models/:id/unblock` | **enable a model**: no body ⇒ `{model_id, enabled:true}`, forwards to the upstream `POST /model/unblock` (§4.9-1) |
| LLM admin | `POST /api/admin/llm/providers/:id/models` | add a model |
| LLM admin | `GET /api/admin/llm/providers/:id/upstream-models` | **read-only**: ask that provider's own upstream (OpenAI-compatible `GET {api_base}/models`, called by the server with the credential's raw base_url + api_key) for all its available models ⇒ `{items:[{id, owned_by}]}` (de-duplicated + ascending); only OpenAI-compatible upstreams are supported, fixed bilingual error copy + redaction, **api_key never leaves the backend** (§4.9-1) |
| LLM admin | `PATCH /api/admin/llm/models/:id` | **change a model: the call name `call_name` (the data plane) and the display name `name` are two fields** (#296, §4.9) |
| LLM admin | `GET /api/admin/llm/models/:id/delete-impact` | computes "the runs that would be interrupted" before deleting——**currently no implementation ⇒ 404** (#777 A1) |
| LLM admin | `DELETE /api/admin/llm/models/:id` | delete a model (with virtual-key cleanup) |
| LLM admin | `GET/PUT /api/admin/fdes/:fde/llm/budget` | read/set the **FDE periodic quota (USD / period, `budget_period` ∈ {`1d`,`1mo`})** (#719, §4.10) |
| LLM admin | `GET /api/admin/fdes/:fde/llm` | **read an FDE's LLM binding** ⇒ `{config, active_run}`; no binding still gives `200` with `config:null`; `api_key` is masked only (§4.10-1) |
| LLM admin | `PUT /api/admin/fdes/:fde/llm` | **write the binding** ⇒ `{config}`; ⚠ `api_key` **must not be submitted per FDE** (giving it yields `400`); with an active run `force=true` is required (§4.10-1) |
| LLM admin | `GET /api/admin/fdes/:fde/llm/usage?days=30` | usage over the last N days (reads the LiteLLM aggregation endpoint directly, #719, §4.10) |
| LLM user-facing | `GET /api/me/llm-quota` | **an ordinary FDE reads its own periodic quota** (the user is taken from `session.user.fde_name`, no parameter surface; a projection from the same source as §4.10; 30s cache, #808, §2.14) |
| LLM user-facing | `GET /api/me/llm-usage?days=30` | **an ordinary FDE reads its own usage over the last N days** (the user is as above; `days` defaults to 30 and must be an integer in 1–90; #808, §2.15) |
| Macro (user-facing) | `GET /api/macro-templates` | subscribable macro templates: only those with `audience='all'` and `enabled`, **no pagination** (§4.24.1, #526) |
| Macro (user-facing) | `GET /api/macro-assignments` | my **user-level** subscriptions (only those with `scope='user'`; §4.24.2, #623) |
| Macro (user-facing) | `PUT /api/macro-assignments` | subscribe / change the expiry: `{templateId, cwd, until?}` ⇒ an idempotent upsert, `cwd` is required (§4.24.3, #623) |
| Macro (user-facing) | `DELETE /api/macro-assignments/:id` | unsubscribe: with an execution ledger ⇒ only disabled, with no execution ledger ⇒ physically deleted (§4.24.4, #623) |
| Notification (user-facing) | `GET /api/notifications` | the notification list: `?unreadOnly=&limit=&cursor=` ⇒ `{items, nextCursor}` (§4.24.5, #526) |
| Notification (user-facing) | `GET /api/notifications/unread-count` | the unread count for the top-bar bell: `{count}`, the predicate is `read_at IS NULL` (§4.24.6, #526) |
| Notification (user-facing) | `POST /api/notifications/:id/read` | mark as read: **inherently idempotent** (the body is not read, no idempotency ledger; §4.24.7, #526) |
| Macro (session-scoped) | `GET /api/sessions/:id/macro-assignments` | the **session-level** subscription list (the owner = the session's owner, a non-owner and a missing session are both `404`; §4.24.9, #526) |
| Macro (session-scoped) | `PUT /api/sessions/:id/macro-assignments` | subscribe / change the expiry within a session: `{templateId, until?}` ⇒ an idempotent upsert, `cwd` is **always `null`** (§4.24.9, #526) |
| Macro (session-scoped) | `DELETE /api/sessions/:id/macro-assignments/:assignmentId` | unsubscribe the session: with an execution ledger ⇒ only disabled, with no ledger ⇒ physically deleted (§4.24.9, #526) |
| Macro (execution ledger) | `GET /api/sessions/:id/macro-runs` | the macro execution ledger from the session's perspective: `?criterion=&verdict=&limit=&cursor=` ⇒ `{items, nextCursor}` (§4.24.10, #526) |
| Macro (execution ledger) | `GET /api/macro-runs` | the **user-level cross-session** execution ledger (the top-bar chip, #614): the same shape and the same parameters, but the egress additionally strips `snapshot_id`/`worktree_path`/`verdict_raw` (§4.24.10) |
| Macro (admin console) | `GET /api/admin/macro-templates` | the template list (including `audience='admin'`, including `enabled`) + a per-row `subscriberCount` (counts only **enabled** subscriptions); soft-deleted rows come only with `?includeDeleted=true`; **page-number pagination (#1213, §1.3)**: `?includeDeleted=&page=&page_size=` ⇒ `{items, pagination: {page, page_size, total, total_pages}}` (§4.24.11, #613) |
| Macro (admin console) | `POST /api/admin/macro-templates` | create a template: `{kind, name≤40, params, audience?, scope, enabled?}`; `kind`↔`scope` must be paired, otherwise `400` (§4.24.11) |
| Macro (admin console) | `PATCH /api/admin/macro-templates/:id` | change a template: the whitelist is `{name,params,audience,enabled}`; `kind`/`scope` appearing in the body yields **`400` on the spot** (not silently dropped, §4.24.11) |
| Macro (admin console) | `DELETE /api/admin/macro-templates/:id` | deleting a template has **three branches**: zero references physically deleted / only subscriptions, so the subscriptions are deleted along with it / an execution ledger or a notification ⇒ soft delete only (§4.24.11) |
| Macro (admin console) | `GET /api/admin/macro-runs` | the global execution ledger (**page-number pagination, #1213 §1.3**): `?templateId=&status=&verdict=&userId=&from=&to=&page=&page_size=` ⇒ `{items, pagination: {page, page_size, total, total_pages}}`; rows **do not contain** `sessionId`/`childSessionId` (§4.24.12) |
| Macro (admin console) | `GET /api/admin/macro-runs/:id` | a single execution ledger's detail (the same shape as the list rows, the same whitelist; not found ⇒ `404`, §4.24.12) |
| Macro (admin console) | `GET /api/admin/macro-runs/summary` | the verdict summary (**moves with the same set of filters**): `{triggered, done, skipped, failed, byVerdict, usage}`; `byVerdict`'s denominator is `done`, not `triggered` (§4.24.12) |
| Audit | `GET /api/admin/audit` | **read-only pagination of the audit log** (#964 + #986 slice B + #1213, §4.25/§4.25a: **page-number pagination** `?page=&page_size=&action=&actor=&target=&from=&to=&format=csv`; `action`/`target` are prefix matches, `page` starts at 1 (illegal ⇒ 1), `page_size` defaults to 10 with a cap of 100, invalid values fall back to the default; the response is `{items, pagination: {page, page_size, total, total_pages}}`; `format=csv` ignores the page parameters and exports the current filter (cap 10000, over the cap carries `X-Audit-Truncated: 1`, formula injection guarded, the export records `admin.audit_exported`); admin) |
| Audit | `GET /api/admin/audit/actions` | **read-only projection of the audit-action registry** (#986 slice B, §4.25a: returns the full `AUDIT_ACTIONS` as `[{action,labelKey,severity,fields}]`; read-only, **zero audit**; admin) |

> The **remaining** endpoints on the LLM administration line (`GET/PUT /api/admin/fdes/:name/llm`,
> `POST /api/admin/fdes/:name/llm/heartbeat`, `GET /api/admin/llm/model-catalog`,
> `GET /api/admin/llm/usage`) were likewise absent from the index before.
> ⚠ **#777 [measured]**: the last three get **0 hits** each in `portal/src/` and `portal/frontend/src`
> (`route()` has no matching branch ⇒ they land on **404**).
> That statement "the behaviour follows `portal/src/llm.js`" is **not true** for these three (`llm.js` holds no route of theirs either).
> What **actually exists** is `GET/PUT /api/admin/fdes/:fde/llm` and
> `GET /api/admin/fdes/:fde/llm/usage` (for the latter, see the branch in `route()` whose regex matches
> `/api/admin/fdes/<id>/llm/usage`) —— **these two are not 404 and must not be marked disabled along with them**.
> The contract of the rename line is still §4.9; these rows are registered so that "the endpoint index agrees with the document" (§7.13).
> Also: `POST /api/admin/llm/providers`, `PATCH|DELETE /api/admin/llm/providers/:id`,
> `GET /api/admin/llm/models` and `POST /api/admin/llm/models/:id/block|unblock`
> (`http.js:2014-2023`, `:2025-2040`, `:2052`, `:2082-2088`) **are implemented and are now on the register**: the contract is §4.9-1 (#777 A2 added the registration).
> The terms of heartbeat reconciliation are still to be seen there; these rows are registered so that "the endpoint index agrees with the document" (§7.13).

> Every endpoint (except `/api/forward-auth` and the two login endpoints) requires a valid session cookie, otherwise `401 unauthorized`.
>
> ⚠ **Restricted session (#255, ticket `feat-261013-03`)**: a session with `users.must_change_password = true` (the passphrase was set/reset by an admin on someone's behalf and has never passed through the person's own hands) may **only** touch the allow list of §2.11a before changing the password; every other endpoint of this table yields `403 password_change_required` (§1.2). The table above is not changed by this: being restricted is "a state of the session", not a new property of the endpoint.
>
> The container → portal internal endpoints (`/api/internal/*`) are in §9 (via Traefik: `https://station.<base>/api/internal/*` + source ipAllowList, H-B final D-5); they are not part of the table above.

> ⚠ **`/api/admin/*` is already unreachable at the edge (#450, ticket `feat-261105-01`)**: every endpoint of the table above whose category is Admin is reachable **only from the admin console entry**
> (`https://admin.<umbrella domain>:9443`, `ADMIN_PUBLIC_HOST` / `TRAEFIK_ADMIN_PORT`). From the user entry
> (`station.<umbrella domain>`, 80/8090), hitting `/api/admin/*` gets an **`404` returned by the edge** (Traefik's isolation deny route,
> its priority being above the portal routes) —— **not portal's `403 forbidden` / `404 not_found`**, and no request to portal is produced at all.
> Therefore: ① seeing `403 forbidden` means the request did reach portal (i.e. it came in through the admin console entry); ② seeing `404` whose response body is
> `Not Found` (no JSON error envelope) means the edge blocked it. On the admin console host, apart from `/api/admin/*`, `/api/auth/*`, `/api/me`,
> `/api/site` (§2.12), other `/api/*` (such as `/api/sessions`) likewise get `404` back from the edge. The matrix and the implementation are in
> [`../deploy/edge-routing.md`](../deploy/edge-routing.md) §2/§3.

---

## 1. General conventions

### 1.1 The error envelope

All non-2xx responses use a single shared envelope:

```json
{
  "error": {
    "code": "validation_failed",
    "message": "name is a required field",
    "retryable": false,
    "details": { "field": "name" }
  }
}
```

| Field | Type | Description |
|---|---|---|
| `code` | string | machine-readable error code (see §1.2 and §6); the frontend branches only on `code`, never matches `message` |
| `message` | string | human-readable description (Chinese); can be shown directly |
| `retryable` | boolean | whether it can be safely retried (semantics in §6) |
| `details` | object? | extra structure (field names, run_id, etc.) |

### 1.2 The general error codes

| HTTP | code | Meaning | retryable |
|---|---|---|---|
| 400 | `validation_failed` | request body / parameters invalid | no |
| 401 | `unauthorized` | no cookie / session expired / wrong login credentials | no |
| 401 | `email_code_invalid`(#449)| **the second login step (email verification code) fails validation**: wrong code, code not found, code expired, attempts used up——all four use **one and the same code** (no distinction, to prevent probing "how far this pending has gotten"). `retryable` is no: the fix is to resend (§2.3b) or redo the first step (§2.2). The `message` for `too_many_attempts` additionally states "please log in again to get a new code". See §2.3a | no |
| 403 | `forbidden` | authenticated but not allowed to access this resource (includes others' resources, cross-level operations) | no |
| 403 | `cross_origin_forbidden`(#234, ticket `feat-261013-01`)| **cross-site write requests are rejected by the same-origin defense line** (`Sec-Fetch-Site: cross-site` / the `Origin`'s authority differs from the request's own, **including `same-site` within the same registered domain**). **Key difference from `forbidden`: this is "not qualified to send this request", not "no permission to do this thing"**, and **it can be returned even when unauthenticated** (the defense line runs before the cookie check). `details` = `{origin, sec_fetch_site, method}` (**does not include the cookie**); the response carries the #241 CORS deny headers (ACAO/ACAC/Vary). See §2.11 for the criteria, exempted endpoints, and semantics changes | no |
| 403 | `password_change_required`(#255, ticket `feat-261013-03`)| **the restricted session is blocked**: authenticated, but `users.must_change_password=true` and the password has not been changed ⇒ every `/api/*` outside the §2.11a allow-list is rejected. **Key difference from `forbidden`: it is not "you have no permission for this thing" but "this password has not yet passed through your hands"**; there is exactly one fix (`POST /api/me/password`), so `details` directly gives `{action, endpoint}`. Login (both old and new), logout (both old and new), `GET /api/me`, `/api/me/password`, `/api/forward-auth`, `/api/internal/*` are not restricted (per-item reasons in §2.11a); **the semantics of an unauthenticated 401 are unchanged** (the gate only governs authenticated users). **No audit is written** (SPA polling would turn it into noise; reason in §2.11a)| no |
| 404 | `not_found` | resource does not exist (**others' resources also return 404**, does not leak existence) | no |
| 409 | `name_conflict` / `run_in_progress` / `queue_full`(#370, §4.3a pending-send queue full) / `no_active_run` / `active_runs` / `already_decided` / `approval_expired` / `idempotency_key_reuse` | state conflict, listed per endpoint. **`port_quota_exceeded` has been removed** (#240: preview domains are pre-allocated all at once ⇒ there is no "quota exceeded" in the terms of spec §8.2; no replacement code was invented). **#246 adds `preview_port_block_taken`** (when opening an account / back-filling a preview block the global unique index `port_allocations_live_global_port_key` returns `23505` ⇒ the candidate block was taken by a concurrent writer, **retryable**, different from the "state conflicts are not retried" stance above, in the terms of spec §8.2. **#246 delivery ② uses the same code on the new endpoint `POST /api/admin/fdes/:fdeName/ports/block`**: a block explicitly named by the admin is held by a foreign live row, or the number inserted mid-migration ≠ 10 (concurrent number-grabbing ⇒ the whole transaction rolls back)——**there `retryable` is `false`** (blindly retrying the same segment always fails; you must pick a different starting point first), in the terms of §4.7a) | yes (only this code; **exception**: the block-change 409 in §4.7a is `false`) |
| 409 | `model_name_conflict`(#296, ticket `feat-261015-03`)| **when an admin changes the "call name", it collides with a data-plane name another model is already using**: `PATCH /api/admin/llm/models/:id` carries `call_name`, and in the gateway catalog **another** deployment's top-level `model_name` is already it. `details` = `{field: 'call_name', call_name, conflicting_model_id}`. **Why the portal must block it**: **[measured] on real hardware** LiteLLM **does not block duplicates** (both deployments get created with 200), while `GET /v1/models` lists only one and, when routing by name, requests **round-robin** between the two deployments ⇒ same name = a silent ambiguity, harder to debug than an error (§4.9). The same code is also used when **the call name is unchanged but the upstream model `litellm_params.model` is, in passing, changed to a call name another model is using** (the gateway routing table selects a deployment by top-level name, so that new value landing there is the same thing). Difference from `name_conflict`: that is a session/repo title conflict; this code is a **data-plane routing name** conflict | no (must change the name)|
| 400 | `preview_hostname_invalid`(#246 delivery ① introduced it, delivery ② keeps it): the FDE name cannot form a legal preview domain (the first label exceeds the DNS limit 63 ⇒ **budget 55**, `details.field='fde_name'`). Landpoints: opening an account (`admin.js createUser`) and the pre-check before pre-allocation (`portalloc.js`), and **delivery ②'s admin block change** (§4.7a)——**not downgraded to warn**, otherwise it only blows up at INSERT, when migration 0017's CHECK rejects it with a bare 23514 (the root of #202) | no |
| 400 | besides `validation_failed`, the account-opening path may also return `preview_port_block_invalid` (the block start explicitly specified by the admin is misaligned/out of range/cannot fit N ports, `field='preview_block_start'`). When the number pool is exhausted it returns `preview_port_pool_exhausted` (a 500-class, with `used`/`total` counts)——an 800-segment pool, extremely hard to trigger [measured]. **delivery ②'s block-change endpoint does not surface `preview_port_block_invalid`**: the same invalidity on the browser side is always `validation_failed` (`details.field='block_start'`, §4.7a) | no |
| 409 | `idempotency_conflict` | concurrent requests with the same `Idempotency-Key` did not converge (first-come, first-served)——the key's first execution is still in progress (the `in_progress` placeholder is < 5 minutes old), or this request's placeholder has been taken over by another owner (`claim_token` fencing mismatch, §1.4); retrying shortly gets the first execution's result | yes |
| 409 | `mail_not_configured`(#449, admin-console slice)| **the mail channel is not enabled when testing sending** (no row in `mail_settings` / `transport='disabled'` / `MAIL_TRANSPORT=disabled` kill switch / the config is only half set ⇒ the read side is always `enabled:false`). `retryable: false`: retrying ten thousand times still cannot send, and `message` states the way out directly: "first configure SMTP in the admin console". The only landpoint is `POST /api/admin/mail/test` (§4.12)——the same state on the login path is **not an error** (it falls back to password-only normally as "no second factor", §2.2 branch ③)| no |
| 409 | `llm_model_not_found`(#261014 slice B2, ticket `fix-261014-05b2`)| **send-message pre-check fail-fast**: `POST /api/sessions/:id/messages` finds, before creating a run, that "the `model_info.id` of some **configured slot** in the session owner's active LiteLLM binding cannot be found in the gateway's `/model/info`" (the model was deleted/rebuilt ⇒ **the id changed**). **Key difference from `llm_not_configured`: that one means "never configured at all"; this code means "it was configured, but that model no longer exists"**. `details` = `{slot, model_id}` (`slot` takes `main` / `embedding` / `vision`). **Chose 409 rather than 424**: the request itself is legal and authenticated; the failure cause is "the binding configuration and the gateway catalog's state contradict each other", in the same family as this endpoint's existing `409 llm_not_configured` / `409 run_in_progress` (424 Failed Dependency means "a prerequisite request the dependency relies on failed", but here there is no prerequisite request at all, and the whole §4.3 table has no 424 precedent). **It blocks only on the single exit that creates a run** (issue #905: both pre-checks were funneled from the http layer into `sessions.postMessage` ⇒ a person sending a message / a macro-task run / a read-only review run are all covered at once; the macro side cannot get the gateway singleton ⇒ it only passes the first hard block, and the second leans the same way as fail-open): on the heartbeat path the same criterion still only `warn`s (§9.5, `reason: 'unknown_model_id'`); **an unreachable gateway is always let through** (fail-open, so gateway jitter does not escalate into users being unable to send messages)| yes (after the admin fixes the config, an as-is retry can succeed; this pre-check has zero side effects and writes no idempotency ledger, so an `Idempotency-Key` retry re-claims, §1.4.**a blind immediate retry is still the same code**——there is only one fix: change the config) |
| 400 | `tls_cert_invalid`(#456, §4.13)| **the uploaded certificate PEM cannot be parsed** (`new X509Certificate()` throws; empty string / non-PEM / truncated all count). `retryable:false`: retrying the same bytes ten thousand times is the same. `details` carries no PEM fragment | no |
| 400 | `tls_key_invalid`(#456, §4.13)| **the uploaded private key PEM cannot be parsed** (`createPrivateKey()` throws). Difference from `tls_key_mismatch`: this is "this is not a key at all", that one is "it is a key but not the one for this certificate"| no |
| 400 | `tls_key_mismatch`(#456, §4.13)| **the private key and certificate do not pair** (the SPKI DER exported from each side differs). The consequence of a wrong private key is that the admin-console entry handshake fails outright (Traefik `Error while creating certificate store`), so it must be rejected before writing to disk | no |
| 400 | `tls_cert_order_invalid`(#462, §4.13)| **the certificate order is reversed**: after giving the private key and a successful pairing, that certificate (the leaf) **is not the first `BEGIN CERTIFICATE` block**. `details = {firstSubjectCN, leafSubjectCN}`. Why 400 rather than a warning: in this shape Traefik **outright refuses to load the certificate** (`Unable to parse certificate … tls: private key does not match public key`), the whole `tls.certificates` entry is voided and it falls back to the built-in self-signed cert ⇒ the admin console turns into a hard browser warning ([measured] on real hardware 2026-11-05). **Note**: this code must be reported **before** `tls_key_mismatch`, otherwise the user's correct private key gets reported as "mismatched" | no |
| 400 | `tls_cert_chain_broken`(#462, §4.13)| **the chain does not connect between blocks**: `checkIssued` is false on some pair (typically: the intermediate certificate spliced in is not the one that issued this leaf). `details = {index, subjectCN, issuerCN, nextSubjectCN}`, where `index` is the **block number (1-based, same counting as the wording)**. The boundary with "leaf only": the latter is "I know I only have the leaf" (an acceptable self-assumed risk, `200` + `chain_looks_leaf_only`), the former is "I thought I gave a chain, but it does not connect"——once sent, the client will always fail chain validation, and the user has no other signal at all | no |
| 400 | `tls_cert_expired`(#456, §4.13)| **the certificate has expired** (`notAfter <= now`). `retryable` is also `false`: retrying gives the same expired certificate, the only way out is to replace it | no |
| 400 | `tls_cert_domain_mismatch`(#456, §4.13)| **the certificate does not cover the admin-console domain** (`details = {adminHost, missing:[…], certDomains:[…]}`), or `confirmDomains` contains a name the certificate does not cover (then `details.field='confirmDomains'`, and `missing` lists only the excess ones). **No override**: installing a certificate that does not cover `admin.<umbrella-domain>` = after refresh you cannot get into the admin console, and you can only log into the server to rescue it | no |
| 404 | `tls_no_previous`(#456, §4.13)| **there is no previous-generation certificate to roll back to** (`<dynamic>/certs/prev/` does not exist or is incomplete——clicking rollback right after the first upload is exactly this cell). `retryable:false` | no |
| 413 | `payload_too_large` | request body exceeds the size limit (`Content-Length` or the actual streamed bytes exceed it) | no |
| 403 | `upload_disabled`(#472 slice B, §4.14)| **this account lacks the ability to "upload files to its own disk"**: `users.file_upload_enabled` is not `true` (slice A's per-user switch, toggled in the admin console under Edit → Security). **Key difference from `forbidden`: the decision happens before the request body is read**——the upload endpoint's body is a byte stream of tens of MiB; receiving the whole body before rejecting ⇒ an unauthorized person could use portal's memory and bandwidth as a stress-test tool, so here "no permission" also means "need not hear the rest of what you say". `details = {action: 'enable_in_admin_console'}` (there is exactly one fix: have an admin enable it; retrying this request changes nothing). **The criterion is `=== true`**: a missing key = unknown = not authorized (the frontend `v-if` uses the same terms, see §4.14)| no |
| 409 | `file_exists`(#472 slice B, §4.14)| **the uploaded target file already exists** and this request did not carry `overwrite=1`. `details = {path}` (a path relative to the jail root, in the same terms as `GET /api/files/tree`). **Three landpoints share one code**: the quick check before entering the body (`lstat`), the race criterion for a failed `link` at the commit point, and, when `overwrite=1`, the target **turning into a directory during the transfer** (`rename` throws `EISDIR`/`ENOTEMPTY`, `details.reason='target_is_dir'`——without mapping this becomes a 500, reporting "target occupied" as a server fault)——the caller need not distinguish them, and the frontend getting it is the moment to "ask the user whether to overwrite" (the answer for the third case is "rename"). ⚠ the quick check is **not** the basis for no-clobber (between the two steps another party may create the target); the real basis is the commit point, see the `link` note in §4.14 | no (overwrite it or rename it)|
| 400 | `upload_interrupted`(#472 slice B, §4.14)| **the upload was interrupted before the transfer completed** (client `destroy()`, network drop, page switched away ⇒ the request stream `aborted`/`error`/early `close`). `retryable: **yes**` (one of the few 400s in this table where "just retry" works: re-send the content from the start, and the server has already deleted the half-written temp, leaving no half file). `details = {bytes}` (the number of bytes already on disk, for troubleshooting only, does not represent any committed content)| yes |
| 429 | `rate_limited` | rate limited (login brute-force, LLM quota, see §6.1) | yes (honors `Retry-After`) |
| 503 | `container_unreachable` | ⚠️ only in push-down mode (awaiting the decision-maker's confirmation) the FDE container is unreachable (see §6.3); the pull model (final state) does not return this code | yes |
| 503 | `email_send_failed`(#449)| **the verification-code email was not sent out** (SMTP timeout / rejection / not configured / password cannot be decrypted, etc.; `details` carries no body). `retryable: true`: **`pending_token` is not invalidated**, the user just clicks "resend" (§2.3b) and need not re-enter the password. **The admin-console test send (§4.12) uses the same code but returns `502`**: that is a one-off probe request the admin clicks by hand, with no "pending login" to keep, so `details` has only a `{reason}` summary | yes |
| 400 | `ambiguous_credential`(#736, §2.13)| in the same request **the cookie and `Authorization: Bearer` appear together** (do not guess which one the client wants to use). `retryable: false`: remove one of them and resend | no |
| 400 | `scopes_unsupported`(#736, §2.13)| **non-empty `scopes`** was given at signing (this iteration's scopes only supports the empty array; no dead column is kept); passing `[]` or omitting it are both legal | no |
| 400 | `logout_not_applicable_for_tokens`(#736, §2.13)| `POST /api/auth/logout` carried a Bearer: tokens **can only be revoked, not logged out**; `message` points to the revoke endpoint | no |
| 401 | `unsupported_scheme`(#736, §2.13)| the `Authorization` header's scheme is **not `Bearer`** (only one scheme, Bearer, is accepted). Distinguished from `unauthorized` (no credential / token unknown) | no |
| 403 | `insufficient_role`(#736, §2.13)| **authenticated but the role is insufficient** (API tokens can only be signed by admin, on behalf of an FDE). Distinguished from `forbidden`: this code specifically means the role level is insufficient | no |
| 409 | `token_name_taken`(#736, §2.13)| a token's name **duplicates** within the same account (`UNIQUE (user_id, name)`); **revoking does not delete the row**, so the name is not freed either. `details` contains no hash/plaintext | no |
| 500 | `internal` | unclassified server-side error | no |

> Resource ownership is always filtered by "the currently logged-in user": **out-of-scope access and others' resources always appear as 404** (`not_found`), and only "cross-level operations on one's own resource" (e.g. an ordinary FDE opening a `public` port) return 403.

### 1.3 Pagination

There are **two** pagination conventions — pick by scenario: **admin table-like lists use page numbers** (below),
while **unbounded streams / file trees / event history keep cursor pagination**.

#### Cursor pagination (streams, file trees, event history)

Unbounded list endpoints use uniform cursor pagination:

- Request: `?cursor=<opaque>&limit=<1..100, default 20>`
- Response: `{ "items": [...], "next_cursor": "<opaque|null>" }` (`next_cursor` being `null` means there is nothing further)

This is the right shape when the collection has no fixed bound and the client consumes it as a stream: `GET /api/files/tree`
(`after/limit`), the admin seat file tree, event history (`before/limit`), and the user-facing macro lists
(`GET /api/macro-templates`, the session-level and user-level macro runs, notifications). **`GET /api/sessions` is dual**:
without `page` it returns exactly this cursor shape `{ "items": [...], "next_cursor": ... }`, and with `page` it serves the
page-number shape described in the next subsection.

#### Page-number pagination (admin table lists)

Request (GET query parameters, alongside the filter parameters):

```
?page=1&page_size=10&q=ali
```

- `page`: starts at **1**; absent ⇒ 1; illegal (non-numeric / < 1) ⇒ falls back to 1.
- `page_size`: default **10**, capped at **100**; illegal (non-numeric / < 1) ⇒ falls back to 10; above the cap ⇒ clamped to 100.
- The response echoes the `page` / `page_size` the server **actually used** (so a clamped value is visible).

Response (one shared pagination DTO; the `items` shape is unchanged, the metadata hangs off `pagination`):

```json
{
  "items": [ ... ],
  "pagination": { "page": 1, "page_size": 10, "total": 137, "total_pages": 14 }
}
```

- `total`: the `COUNT(*)` taken with the **same WHERE** as the query.
- `total_pages = ceil(total / page_size)` (`total = 0` ⇒ 0).
- An out-of-range `page` (> `total_pages`) ⇒ empty `items` + the real `pagination` metadata (no 404, no error).
- Ordering must be a **stable total order** (users: `created_at ASC, login ASC, id ASC`), `OFFSET = (page - 1) * page_size`.
- The backend reuses one helper (`paginationOf({ page, pageSize, total })`); the frontend reuses one `PaginationMeta` type
  and the shared `Pagination.vue` component.

**`GET /api/sessions` serves both shapes and switches on whether `page` is present** (issue #1240):

- **with `page`** → page-number pagination, response `{ "items": [...], "pagination": { page, page_size, total, total_pages } }`;
  the rules above apply verbatim (`page` starts at 1 with illegal ⇒ 1; `page_size` default 10 / cap 100; an out-of-range page ⇒
  empty `items` + real metadata; `total` is a `COUNT(*)` under the **same WHERE** as the query; ordering is the server's
  existing stable total order `updated_at DESC, id DESC`).
- **without `page`** → the cursor shape `{ "items": [...], "next_cursor": ... }`, byte-for-byte unchanged.
- **mixed parameters**: when `page` is present it wins — `cursor` and `limit` are ignored (the request is served as page-number pagination; the two shapes are never combined in one response).
- `exclude_macro=1` drops macro sessions (`origin LIKE 'macro:%'`) **server-side**; the `COUNT(*)` behind `total` applies the
  same filter, so `total` matches the page. The parameter is absent by default ⇒ nothing is filtered — which is how the
  admin console keeps seeing macro sessions while the user-facing list hides them.
- `kind=main|subagent` (§4.1/§4.4c, issue #1288) picks which **kind** of session the list returns. **Absent ⇒ `kind = 'main'`**: the
  subagent sessions a `delegate` call spawns stay out of the sidebar, because the list is the index of human conversations
  while a subagent session is the product of one tool call. An invalid value is `400 validation_failed`
  (`details.field='kind'`), **not** a silently dropped filter — a typo that quietly returns the unfiltered list makes the caller
  believe they asked for something. The equality (`kind = 'main'`, not `kind <> 'subagent'`) is deliberate: when a third kind is
  added later, the default surface must not absorb it silently. Applies identically to both pagination shapes, and the `COUNT(*)`
  behind `total` uses the same predicate.
- Session objects in the list and in `GET /api/sessions/:id` carry `kind`, `parent_session_id`, `parent_run_id` (`null` when the
  column is absent — the DTO never invents a value).

Which endpoints use which: `GET /api/admin/users`, `GET /api/admin/audit`, `GET /api/admin/macro-runs`,
`GET /api/admin/macro-templates`, `GET /api/admin/fdes/:fdeName/sessions`, `GET /api/admin/market/items`,
`GET /api/market/items`, the FDE list of `GET /api/admin/version`, `GET /api/admin/git-hosts`,
`GET /api/dirs` and `GET /api/admin/fdes/:fdeName/dirs` and `GET /api/sessions/:id/delegates` (the sub-run roster, §4.4c) are page-numbered
today; **`GET /api/sessions` is dual** — page-numbered (with `pagination`) when `page` is present, cursor (`next_cursor`) when it is
absent (see above); every other list (the user-facing `/api/macro-templates`, file trees, event history, and
`GET /api/admin/fdes` / `GET /api/admin/git-hosts/options` full-list drop-down reads) keeps cursor pagination or stays full-list.
The `free_blocks` idle-segment stream of `GET /api/admin/preview-ports/usage` is a bounded-but-long stream: it keeps `?limit=`
and continues with an `after` / `next_after` cursor (the same shape as `GET /api/files/tree`), see §4.7a.

### 1.4 Idempotency of write operations

`POST` endpoints accept an optional `Idempotency-Key` header; a resubmission with the same key returns the first result (especially `POST .../messages`, to keep a resend after a dropped connection from producing two user messages).

**Currently in force**: `POST /api/sessions/:id/messages` and the agent API's `POST /api/agent/sessions` and `POST /api/agent/sessions/:id/messages` implement idempotency (they are the writers of the `idempotency_keys` ledger; the agent API requires the header on those two endpoints — §2.18); the other `POST` endpoints **ignore** the header when they receive `Idempotency-Key` (no idempotency semantics, nothing written to the ledger) — later endpoints reusing it follow the semantics of this section (in particular "claim the placeholder first, then execute" and the 409 codes).

**Implementation terms** (implemented this round, P1):

- **Ledger persistence**: `idempotency_keys` (`PRIMARY KEY (user_id, endpoint, key)`; provided by the incremental migration `deploy/migrations/0001-idempotency-keys.sql`, the baseline `schema.sql` has been frozen since P1 and does not contain this table). `endpoint` is the **concrete endpoint including its path parameters** (e.g. `POST /api/sessions/<id>/messages`) — the same key does not cross between sessions; `request_hash` = the `sha256` of the canonicalized request body (the `{kind,path,name}` subset of `content` + `attachments`); `claim_token` = the placeholder holder's identifier (`crypto.randomUUID()`, written when claiming / reclaiming, `done` rows keep the last value).
- **Claim the placeholder first, then execute + bookkeeping folded into the business transaction** (`state` column): ① `state='done'` and not expired (TTL 24h) → replay directly; ② otherwise first `INSERT ... state='in_progress'` to **claim the placeholder** (under concurrency only one request per key can claim it, so the side effect runs **at most once**); ③ having claimed the placeholder → run `fn(record)`: fn calls `record(client, statusCode, response)` **inside its own business transaction** to turn the ledger row into `done` (**same client, same transaction**) — the business writes (user message + run + queue) and the bookkeeping share **the same COMMIT**, hence **at most one side effect per key (bookkeeping and business writes in the same transaction)**; if execution throws → **delete the placeholder row** then report the error as is (releases the key, the client may retry verbatim, so a transient error is not pinned into a permanent result).
- **owner fencing (`claim_token`)**: `record` / backfilling / releasing the placeholder always carry the `AND claim_token = $` condition. When the placeholder holder has crashed for over 5 minutes and a later request reclaims it, the token is **rewritten**, so a late old holder's bookkeeping / release all hit 0 rows — an old holder's `record` hitting 0 rows throws `409 idempotency_conflict` (`retryable: true`), its business transaction rolls back accordingly, and **no second side effect is committed**.
- **The residual window that is not made absolute**: if `fn` does **not** call `record` (a caller not wired into same-transaction bookkeeping), it falls back to the old path of "the idempotency layer backfills the record after the business commit", and that path still has a very narrow crash window of "business committed, bookkeeping not committed" (when the backfill hits 0 rows it warns but does not throw). **Current callers wired into `record`: `POST /api/sessions/<id>/messages` plus the agent API `POST /api/agent/sessions` and `POST /api/agent/sessions/:id/messages`** (all three commit the ledger row in the same business transaction) — later endpoints adopting idempotency must wire into `record` as well, otherwise they fall back onto the path that has the window.
- **TTL 24h**: only completed rows with `created_at > now() - interval '24 hours'` take part in a hit; expired rows are semantically equivalent to not existing (on resend they are atomically overwritten by the conditional upsert of the claim statement), and physical cleanup is done by the portal reaper at low frequency (≈1h) with `DELETE` (`idempotency.js` `purgeExpired`).
- **Replay on a hit**: `request_hash` matches → the first `status_code` (`POST .../messages` = `202`) and the first response body are **returned as is**, and **the side effect is not repeated** (the runner is not woken twice, no second user message / second run is produced).
- **Same key, different payload**: `request_hash` does not match → `409 idempotency_key_reuse` (the second pass of the first side effect is not executed).
- **Concurrent requests on the same key**: first come first served — a later request during the placeholder window → `409 idempotency_conflict` (`retryable: true`, fn is **not executed**); a resend after the first execution has completed → normal replay. If the placeholder holder crashes (`in_progress` ≥ 5 minutes) → treated as overwritable: a later request reclaims it and executes (otherwise a single crash would pin the key dead forever).
- **Request body validation comes first**: an invalid request body returns `400 validation_failed` first and does **not occupy** the placeholder row (otherwise one typo would make a legitimate retry on the same key hit 409 reuse).
- **Invalid key**: not a string / length > 128 / contains control characters (**including CR/LF etc. that appear only on the two ends**, judged before trim) → `400 validation_failed`; no such header, or only whitespace = no idempotency semantics (pass straight through).

### 1.5 The request body and `Content-Type` (issue #236 item 2)

All write-method endpoints that **read a JSON body** (`POST` / `PUT` / `DELETE`, which all go through `requireJson` + `readJsonBody` in the implementation) obey the same table:

| Request | `Content-Type` | Result |
|---|---|---|
| no body (`Content-Length: 0`, or neither CL nor `Transfer-Encoding`) | **not sent** | **allowed** (the body is treated as `{}`) |
| no body | `application/json` (may carry `; charset=…`) | allowed |
| no body | other types (`text/plain` etc., including an explicit empty string) | `400 validation_failed` ("`Content-Type` must be `application/json`") |
| body **present** | `application/json` (may carry parameters) | allowed |
| body **present** | not sent / other types | `400 validation_failed` (same as above) |
| body present (`Transfer-Encoding: chunked`) | not sent | `400 validation_failed` (the body is unknowable until it has been fully read ⇒ fail-closed) |

- **Why the first row was relaxed**: a **POST with an empty body** such as `curl -X POST .../stop` carries no `Content-Type`, and previously it always got `400` (the frontend always sends `body:'{}'`, so the UI never noticed; hand-made clients / scripts that send an empty body by REST common sense stepped on it). The terms agree with intuition: **only validate "when there is a body it must be json"** (item ①, the one the issue #236 decision-maker leaned toward).
- **The two cells that are not relaxed**: "explicitly declared a non-json type" and "has a body but declared none" still get `400` — the former is a type the caller declared deliberately, the latter may be a form submission, and neither is a shape this change means to allow.
- **`GET` / `HEAD` and SSE do not pass through this gate**; `/api/internal/*` (container → portal) and `/api/forward-auth` use the same set of criteria as well (they **always** carry a json body, behavior unchanged).
- ⚠ This gate validates **the shape of the request body alone**, and it and the cross-site write defense of §2.11 (`cross_origin_forbidden`) are **two independent things**; the latter runs before authentication and the handler, and is not affected by this section.

---

## 2. Authentication

### 2.1 Login methods (P1)

**P1 uses local accounts**: passphrase hashing + the TOTP second factor (the same mechanism as the local channel of spec §7.1; the P1 skeleton provisionally uses Node's built-in `crypto.scrypt`, with the goal of argon2id and to migrate smoothly per §2.9.4; env §4 ⚠️ awaiting the decision-maker's confirmation: the OIDC provider facts are missing, OIDC integration is deferred to P2, at which point it follows spec §7.1 with JIT provisioning; **roles are still assigned locally by the platform**, not synced from claims (ruling `2026-11-30`)).

- **How the login authentication methods are chosen (issue #1214)**: each local account has **three independently tickable** methods —— passphrase (`users.password_login_enabled`, migration `0063`, default `true`), email verification code (`users.mail_otp_enabled`, migration `0028`, default `false`, needs an email on record), and TOTP (`users.totp_login_enabled`, migration `0030`, default `true`, needs a bound key). **Conjunctive**: every ticked item must pass (§2.2). Turning the passphrase off (`password_login_enabled=false`) means **passwordless login** —— user face only, and only while at least one of the other two is ticked and workable right now. #449's "TOTP **or** the email code, pick one" (`status='second_factor_choice'`) is gone. **TOTP is still opt-in**: an account that has never bound a key has `totp_login_enabled` on but not workable, so it is not counted. Spec §7.1 "force TOTP" remains a **design goal**; account creation via the CLI (§2.9.1/§2.9.2) and `reset-totp` still issue a seed, so CLI-created accounts keep two steps.
- The first admin is created locally by the deployment bootstrap (spec §7.1); **the TOTP seed is generated and issued by the bootstrap flow, not through the public API** (the P1 contract contains no registration endpoint; self-service reset of a forgotten passphrase has §2.3c since #1034, but **registration is still not open**).
- After OIDC integration the login entry changes (redirect to SSO), but **the cookie, session semantics, and all the other endpoints in this document remain unchanged**——the frontend need not be aware.

### 2.2 `POST /api/auth/login`

Step one (issue #1214): it verifies whatever can be verified right here (the passphrase, when the account asks for it) and decides **which login authentication methods this account must pass**. There are two kinds of success response: `authenticated` (every required factor is already satisfied ⇒ a session is created and a cookie issued straight away) or `pending` (some factors are still outstanding ⇒ proceed to §2.3 / §2.3a).

#### The login authentication methods (issue #1214: three independent switches, conjunctive)

Three **independently tickable** login authentication methods, one boolean column each on `users`:

| Method (`factors` value) | Column | Migration | Default | "workable" = counted this time |
|---|---|---|---|---|
| passphrase | `users.password_login_enabled` | `0063` | `true` | the switch is on |
| email verification code | `users.mail_otp_enabled` | `0028` | `false` | the switch is on **and** `users.email` is non-empty |
| TOTP | `users.totp_login_enabled` | `0030` | `true` | a key is bound (`users.totp_secret IS NOT NULL`, the DTO's `totp_enabled`) **and** the switch is on |

**Conjunction**: every ticked item must pass. There is no "TOTP **or** the email code, pick one" any more —— #449's `status='second_factor_choice'`, its `methods` / `email_sent` / `email_unavailable` fields, and the audit value `email_code_alt` are **all gone**.

The required set comes from a pure function `login-email-code.js#requiredFactors` ⇒ `{factors, passwordless}`; `factors` is in the **fixed order** `['password', 'email_code', 'totp']` (fixed so that the same account always gets the same JSON, in unit tests and audits alike).

- `password_login_enabled = false` ⇒ **passwordless login**: the passphrase is not asked for at all. Precondition: at least one of the other two is ticked **and** workable right now (TOTP bound, or an email on record); otherwise the effective factor set is empty (see the errors below).

| ticked (and workable) | `required` | step one | step two |
|---|---|---|---|
| passphrase only | `["password"]` | `200 status='authenticated'` (pass-through, **already logged in**) | — |
| passphrase + TOTP | `["password","totp"]` | `200 status='pending'`, `verified:["password"]` | §2.3 |
| passphrase + email code | `["password","email_code"]` | `200 status='pending'`, `verified:["password"]` | §2.3a |
| all three | `["password","email_code","totp"]` | `200 status='pending'`, `verified:["password"]` | both, in any order |
| passwordless + TOTP | `["totp"]` | `200 status='pending'`, `verified:[]` | §2.3 |
| passwordless + email code | `["email_code"]` | `200 status='pending'`, `verified:[]` | §2.3a |
| passwordless + both | `["email_code","totp"]` | `200 status='pending'`, `verified:[]` | both, in any order |

- Both "allowed" flags are **per-user**; the global `mail_settings.transport` is only the SMTP connection configuration, **not a feature gate**——it decides only **whether mail can go out at all**: when `required` contains `email_code` and the channel is unavailable right now, step one answers `503 email_channel_unavailable` and **never degrades** (dropping a required factor silently would let the user believe the second factor had passed).
- **Existing accounts are not migrated**: `password_login_enabled` defaults to `true`, so "passphrase only" accounts behave exactly as before. ⚠ An existing account that has **both** `totp_login_enabled` and `mail_otp_enabled` ticked with an email on record changes from "pick one" to "**both** must pass" —— the admin console now says so on the tab.
- **Lazy send**: step one sends **not a single mail** (the first code is sent by §2.3b when the client asks for it); the pending response carries `email_deferred: true` to say "the email path is available, the code has not been sent yet".

Request:

```json
{ "login": "alice", "password": "••••••••" }
```

`password` **may be omitted or be the empty string** = the passwordless path (`password_login_enabled=false`); the two are the same thing, there is no third form.

#### The passwordless path (issue #1214)

When `password` is absent / empty, step one takes the passwordless path. It is allowed only when **all** of these hold; every single one of them failing answers the **same** `401 invalid_credentials` (as does a wrong passphrase) —— no reason is distinguished, no account can be enumerated:

| Condition | Detail |
|---|---|
| the request is on the **user face host** | `requestHostname(req) === baseUrlHostname(config.portalPublicBaseUrl)`. No `portalPublicBaseUrl` configured / the admin console host / any other unknown host ⇒ `401 invalid_credentials`. **The admin console never offers the passwordless path** |
| the account exists and is active | — |
| `password_login_enabled = false` | the switch really is off |
| `must_change_password ≠ true` | an account that owes a password change is **not** allowed through passwordlessly (403 is reachable only by a session; an account that has never had a passphrase must not get one here) |
| the effective factor set is non-empty | at least one of TOTP / email code is ticked **and** workable right now |

Also: the failure is **shape-identical** to the passphrase path and performs a **dummy KDF** so the timing cannot be told apart; it shares the very same rate-limit key `login:${ip}:${login.toLowerCase()}` of `loginLimiter`.

Response `200` (**some factors still outstanding**: not logged in yet, **no cookie issued**):

```json
{
  "status": "pending",
  "pending_token": "pt_9f2c...",
  "expires_in": 600,
  "required": ["password", "email_code"],
  "verified": ["password"],
  "email_hint": "a***@e***.com",
  "email_code_ttl_seconds": 600,
  "email_deferred": true
}
```

| Field | Description |
|---|---|
| `pending_token` | a one-time, short-lived pending token, usable only for §2.3 / §2.3a / §2.3b; the server stores only its `sha256` (`login_pending.token_hash`) |
| `expires_in` | the actual validity of the token (seconds) = `max(PENDING_TOKEN_TTL_SECONDS, EMAIL_CODE_TTL_SECONDS)` when `required` contains `email_code` (default `600`), otherwise `PENDING_TOKEN_TTL_SECONDS` (default `120`). **Why not always 120**: the code is valid for 600s, a 120s token would make "the code has not expired yet but the token dies first" the norm |
| `required` | **the factors that must all be passed for this login** (fixed order, see the table above). **The client must always take this array as the authority**; do not decide "which inputs to show" from the account's switches on its own |
| `verified` | **the factors already passed under this pending token** (fixed order as well). Step one puts `["password"]` here when the passphrase was required, and `[]` on the passwordless path. §2.3 / §2.3a answer the merged result after each step |
| `email_hint` | the masked recipient: the local part keeps its first character + `***`; the first domain label keeps its first character + `***`, the TLD and later labels stay as-is ⇒ `alice@example.com` → `a***@e***.com`. **Used only to confirm "which mailbox it was sent to"**, never the full address |
| `email_code_ttl_seconds` | the validity of **the code** (seconds) = `EMAIL_CODE_TTL_SECONDS` (default `600`). **The client must not hardcode 10 minutes**; it is not the same number as `expires_in` (the validity of **the token**), do not substitute one for the other |
| `email_deferred` | `true` = the email path is **available, but the code has not been sent yet** (the explicit signal of lazy send). The first mail is sent when the client calls §2.3b |

> **`email_hint` / `email_code_ttl_seconds` / `email_deferred` appear only when `required` contains `email_code`.** On a pending that does not ask for the email code the three keys are **absent** (absence is the shape of "no email step"), so a client cannot render a verification-code box for an account that will never send a code.

> This response does **not carry** `password_change_required` (#255): at `pending` the user is not logged in yet and no cookie has been issued, so there is no such thing as "the restricted session"; this bit is given in the success response of §2.3 / §2.3a.

Response `200` (**every required factor is already satisfied**: pass-through, **logged in at this point**):

```json
{
  "status": "authenticated",
  "password_change_required": true,
  "user": { "id": "u_alice", "login": "alice", "display_name": "Alice", "role": "fde", "fde_name": "alice" }
}
```

It also issues the session cookie (attributes in §2.5); **no `pending_token`** —— there is nothing (nor any way) to call §2.3 / §2.3a for.

| Field | Description |
|---|---|
| `password_change_required` (#255, ticket `feat-261013-03`, purely additive) | `true` ⇒ the session issued this time is a **restricted session** (`users.must_change_password=true`: the passphrase was set on the user's behalf when the admin opened or reset the account, and has never passed through the person's own hands), and every `/api/*` outside the §2.11a allow-list gets `403 password_change_required` (§1.2). **The frontend should bounce the user to the change-password screen the moment it gets the cookie**, rather than hitting a 403 first and then guessing. `false` must also **appear** (always a boolean, do not skip it by relying on a default). Every branch that **issues a session** carries it (this pass-through and the step two of §2.3 / §2.3a); the `pending` intermediate response and all failure responses (401) **do not carry it at all** —— a person who has no session yet cannot be called restricted, and sending it would instead leak "this account owes one password change" |

Request constraints (S3): `Content-Type` must be `application/json` (otherwise `400 validation_failed`); `login` ≤ 128 and `password` ≤ 256 characters (otherwise `400 validation_failed`); a request body over the cap (default 64KiB, `Content-Length` or streamed bytes) → `413 payload_too_large` (the standard error envelope). `login` matching is **case-insensitive** (`ERIC` / `Eric` both hit `eric`, #1011): the normalization is done on the SQL side by `lower(login) = lower($1)`, and the database **keeps the original case of the input** (display fidelity; do not lowercase on the write side when storing).

Errors:

| HTTP | code | Scenario |
|---|---|---|
| 401 | `invalid_credentials` | wrong login name or passphrase (**no distinction between the two**, prevents user enumeration). **On the passwordless path this is also the answer to** "not the user-face host", "`password_login_enabled` is still `true`", "`must_change_password=true`", "no workable factor at all" —— the same code, the same shape, the same rate-limit key, plus a dummy KDF to level the timing |
| 429 | `rate_limited` | consecutive failures for the same login / IP trigger the limit; the response carries the `Retry-After` header (seconds). The password and the passwordless path share the key `login:${ip}:${login.toLowerCase()}` |
| 503 | `email_channel_unavailable` | `required` contains `email_code` but the email channel as a whole is unavailable right now (not configured / kill switch / cannot be read). **No degradation** (it does not quietly drop the email factor, nor answer `200` with a shorter `required`) |

**Audit**: a successful login writes `auth.login_success` with `details = {login, factors, passwordless, at}` (the `fields` declared in `portal/shared/audit-actions.js`) —— `factors` is the set this login **required and passed** (`["password","totp"]` …), and `passwordless` is `true` when the passphrase was not among them. The old four-value `method` enum (`password_direct_no_second_factor` / `totp` / `email_code` / `email_code_alt`) is retired with the conjunctive model: "which way did this login go through" is now read off `factors`. A failed login still writes `auth.login_failed` without any `method`.

#### identifier-first preflight (issue #1220)

`POST /api/auth/login/preflight` answers **"which factors does this login name require"**, so the sign-in page can be an **identifier-first** two-step form (identify → render only what this account actually requires) instead of letting the user guess which boxes to tick. It **creates no pending, sends no mail and requires no session** —— §2.11a lists it in the allow-through list for exactly that reason.

Request (`Content-Type` must be `application/json`, otherwise `400 validation_failed`; `login` is **required** and is `trim`med, and a `login` over the runtime's maximum login length ⇒ `400 validation_failed`):

```json
{ "login": "alice" }
```

Response `200`:

```json
{ "required": ["password", "email_code"], "email_code_ttl_seconds": 600 }
```

| field | description |
|---|---|
| `required` | the factors this login must all pass, in the **fixed order `['password','email_code','totp']`**. The identifier-first form renders its mandatory inputs off this array |
| `email_code_ttl_seconds` | the validity of the code (seconds, `EMAIL_CODE_TTL_SECONDS`); **present only when `required` contains `email_code`** (an absent key means "no email step"). It is the same field name as in §2.3b |

**`email_hint` is not returned** —— nor any other account detail: at preflight nothing has been sent yet, and the endpoint answers without a session, so the masked recipient belongs to the §2.2 pending response / §2.3a only.

**Fallback**: an unknown login name, a disabled account, or an **empty effective factor set** (a dead configuration) all answer `200 { "required": ["password"] }` —— **the same response body as an account that really is passphrase-only**. What is promised is **body-identical**; the lookup path / the timing is **not** promised to be indistinguishable.

**Host rule**: on the **user face host** (`requestHostname(req) === baseUrlHostname(config.portalPublicBaseUrl)`) the answer is taken as-is. On **any non-user-face host** —— the admin console host, an unknown host, or a deployment that has not configured `portalPublicBaseUrl` at all —— `password` is **prepended whenever it is not already there** ⇒ **the admin console entry never accepts a passwordless login**.

**One and the same rule runs through the whole chain**: `requiredForRequest(state, { onUserFace })` (fixed order `['password','email_code','totp']`, prepending `password` off the user face) is what yields `required` in `handleLoginStep1` **and** what `finalizeSecondFactor` recomputes at the closing step. Consequences: a **pending created on the user face without a password cannot be finished on the admin console host** —— at the second step (`/login/totp`、`/login/email-code`) the pending's `verified_factors` does not contain `password` while the request is off the user face ⇒ `401 pending_expired`; and an `auth.login_success` written on the admin console host always carries `passwordless: false`.

**Rate limiting —— two gates sharing `preflightLimiter` (thresholds identical to `loginRateLimit`)**:

| key | when it counts |
|---|---|
| `preflight:${ip}` | **every** request that passes validation counts (a successful one counts too) —— this is the wall against batch probing |
| `preflight:${ip}:${login}` | counts **only** when the account is unknown / disabled / a dead configuration (i.e. only on the fallback path), so probing one known account cannot exhaust another person's per-login budget |

Over the limit ⇒ `429 rate_limited` with `Retry-After` (seconds); both keys are checked **before** the lookup, so an exhausted bucket answers 429 even for a known account. The `login` inside the key is normalized with `trim` + lowercase —— the same terms as step one's `login:${ip}:${login.toLowerCase()}`.

**On enumeration**: identifier-first inherently discloses "this login name exists **and** has a non-fallback method configured" —— that is the very premise of asking before logging in. Unknown / disabled / dead-configuration accounts answer **shape-identically to a password-only account**, and **rate limiting is what carries the weight against batch probing**; the product decision **accepts** this trade-off (rationale: issue #1220) —— the alternative (one form offering checkboxes) disclosed its own bit ("which methods does the page offer at all").

**The sign-in page shape**: identify (login name + "Next") → render the mandatory inputs from `required`, **with no checkboxes** —— which factor is needed is decided by the server, and the `pending` responses of §2.2 / §2.3 / §2.3a overwrite `required` again. The admin console entry has **the same shape**, but the server forces `password` into `required` there. `isAdminEntry` (derived from `GET /api/site`, §2.12) serves **only the entry notice and the `guardEntryRole` guard** —— it is **not** a security criterion.

### 2.3 `POST /api/auth/login/totp`

Step two: verify the TOTP; once it passes, issue the session.


> **Conjunctive steps (issue #1214)**: this endpoint takes any `pending_token` whose `required` contains `totp` —— including the passwordless path's `required:["totp"]` (no passphrase ever asked) and mixed sets such as `["password","email_code","totp"]`. The other endpoints of the same token are §2.3a / §2.3b; the token is consumed exactly once, and only when **every** required factor has passed. Each step runs in **one transaction**: verify → `recordVerifiedFactor` (atomically merge into `login_pending.verified_factors`, comma-separated, deduplicated inside the SQL) → recompute `required` from the current facts → call `consumePendingToken` only once everything has passed.

Request:

```json
{ "pending_token": "pt_9f2c...", "code": "123456" }
```

Response `200`:

```json
{
  "password_change_required": true,
  "user": {
    "id": "u_alice",
    "login": "alice",
    "display_name": "Alice",
    "role": "fde",
    "fde_name": "alice"
  }
}
```

At the same time the session cookie is issued (attributes in §2.5). `password_change_required` (#255) is in the terms of the §2.2 pass-through branch——**step two is where this branch really issues the session**, so the restricted flag must be carried out here (otherwise a restricted account that has enrolled TOTP could only find out that it owes a password change by "the first request returning 403"); the key set of `user` is word-for-word the same as in §2.2, and **does not change because this field was added**.

**When the required factors are not all passed yet** the answer is not an error but one more `200` of the `pending` shape of §2.2 —— the same `pending_token` comes back (no `expires_in`: nothing was re-issued), with the merged `verified` and the freshly recomputed `required`:

```json
{ "status": "pending", "pending_token": "pt_9f2c...", "required": ["password", "email_code", "totp"], "verified": ["password", "totp"] }
```

This partial `200` likewise does **not carry** `password_change_required` (#255): it is still an intermediate response, no session has been issued. So a client never has to track "which step am I on" by itself: it reads `required` / `verified` off the response and renders the inputs for `required \ verified` (the `email_*` keys follow the §2.2 rule: present only when `required` contains `email_code`).

Errors:

| HTTP | code | Scenario |
|---|---|---|
| 401 | `totp_invalid` | the TOTP code is wrong |
| 401 | `pending_expired` | `pending_token` expired / does not exist / already used → go through step one again. **Also covers "the policy version does not match"** (`login_pending.auth_policy_epoch ≠ users.auth_policy_epoch`, #1214): the admin changed the account's login authentication switches while this login was halfway through, so the `required` set this token was minted for is no longer today's truth ⇒ the token is refused and the person goes through step one again |
| 429 | `rate_limited` | the rate limit for consecutive TOTP failures (carries `Retry-After`) |

### 2.3a `POST /api/auth/login/email-code` (issue #449: the email verification code as step two)

The other step two, for the **email verification code**: any pending whose `required` contains `email_code` hands the code over here —— whether or not the passphrase was required as well, and whether or not TOTP is still outstanding. The session is issued once **every** factor has passed; if something is still outstanding the answer is the `200 pending` shape of §2.3 (same `pending_token`, merged `verified`, recomputed `required`). Each step runs in one transaction (verify → `recordVerifiedFactor` → recompute `required` → `consumePendingToken` only when everything has passed). The `method` of the `auth.email_code_verified` audit is **always `email_code`** —— `email_code_alt` is gone with #449's pick-one-of-two.

Request:

```json
{ "pending_token": "pt_9f2c...", "code": "123456" }
```

Response `200` (**word-for-word in the terms of §2.3**):

```json
{
  "password_change_required": true,
  "user": { "id": "u_alice", "login": "alice", "display_name": "Alice", "role": "fde", "fde_name": "alice" }
}
```

At the same time the session cookie is issued (attributes in §2.5). `password_change_required` (#255) **must appear and is always a boolean**——for the same reason as in §2.3 (step two is where the session is actually issued); the key set of `user` is exactly the same as in §2.3.

The verification code and the attempt limits (decision 6, all configurable):

| Item | Default | env |
|---|---|---|
| code shape | 6 digits (`crypto.randomInt(0, 1_000_000)`, zero-padded on the left) | — |
| code validity period | 600s | `EMAIL_CODE_TTL_SECONDS` |
| maximum verification attempts per `pending_token` | 5 times | `EMAIL_CODE_MAX_ATTEMPTS` |
| resend cooldown | 60s | `EMAIL_CODE_RESEND_COOLDOWN_SECONDS` |
| maximum resends per `pending_token` | 3 times | `EMAIL_CODE_MAX_RESENDS` |

- **the mail itself is single-language** (issue #1031 part 1 **overturns** the 2026-11-10 「验证码邮件请使用双语」 request): one mail carries **one** language only——`emailCodeMessage(code, ttlSeconds, locale)` (`portal/src/http.js`) picks one complete template out of `EMAIL_CODE_TEMPLATES` (`zh-CN` / `en`); no Chinese+English mix-up (`zh-CN` has not a single English sentence, `en` not a single Han character).
  Which language: **the account `locale` wins** (`resolveMailLocale({ userLocale, req })`, `portal/src/locale.js`)——once set it is authoritative (consistent across devices); only when the read side cannot read it or reads an empty value (a defensive fallback: since `0058` the column is `NOT NULL DEFAULT 'zh-CN'`, so `NULL` no longer exists in the DB) is the request negotiated (`Accept-Language` / `locale` cookie), finally falling back to `DEFAULT_LOCALE`. A non-empty but unsupported account `locale` (e.g. `fr`) counts as **set wrong**, not as unset ⇒ it falls back to the default instead of letting the request header stand in for it.
  The number of minutes of validity is computed on the spot from `EMAIL_CODE_TTL_SECONDS` (default 600s ⇒ 10 minutes); the body and the response field `email_code_ttl_seconds` share the same source.
- **only `sha256(code)` is stored** (`login_email_codes.code_hash`), never the plaintext; a successful verification is one atomic `UPDATE … WHERE consumed_at IS NULL AND expires_at > now AND code_hash = $h AND attempts < max_attempts … RETURNING id` ⇒ at most one success under concurrency / replay.
- **a wrong code does not burn the `pending_token`**: it only does `attempts + 1` on that code (when the limit is reached the code is invalidated at the same time), the user can keep trying / resending; the `pending_token` itself is consumed only on success.
- **the code row is written to the database only "after the send succeeds"** (review rework ①): first `send()`, and only on `ok` the `INSERT login_email_codes`. When the send fails the database holds **not one code row**, so the start of the cooldown for a failed retry is never produced by "a mail the user never received" (otherwise resending right after a 503 would always hit the 60s cooldown ⇒ 429).
- **rate limiting (two gates, each independent)**:
  * **failed verification** counts per "account + IP" (`emailcode:<userId>:<ip>`, default 10 times / 15 minute window, over the limit `429 rate_limited` + `Retry-After`). Swapping in a new `pending_token` does not reset the counter, which keeps a 6-digit code from being brute-forced;
  * **the sending rate** counts per IP (`email:<ip>`, default **20 times / 15 minutes** window; the `<ip>` in the terms of the next item)——**the first send of the ④ branch at step one in §2.2 and the resends of §2.3b (including the first mail of the ① lazy send) share the same gate** (each successful send is recorded once), otherwise a person holding a valid passphrase could call step one over and over and flood the mailbox. ⚠ step one of the ① branch **no longer counts against this gate** (feat-261110-01: it no longer sends mail), it only does one **non-consuming** `check()` pre-check to decide whether to offer the email option ⇒ an ① account that keeps going through step one can neither flood the mailbox nor burn the quota.
- **the `<ip>` in the site-wide rate-limit keys (#740)**: every `<ip>` above and in §2.2/§2.3/§2.6 (login `login:<ip>:<login>`, `emailcode:<userId>:<ip>`, sending `email:<ip>`, preview ticket `ticket:<userId>:<ip>`, password change `password:<userId>:<ip>`) is always the **real client IP**, computed by `clientIp(req)` in `portal/src/http.js`, and **no longer reads the socket peer directly**:
  * **`X-Forwarded-For` is trusted only when the socket peer itself is a trusted proxy address**: trusted = loopback (`127/8`, `::1`) / RFC1918 (`10/8`, `172.16/12`, `192.168/16`) / ULA (`fc00::/7`) **or the nexthop of this machine's default route**. The latter half is the #740 topology correction: `defaultGatewayAddrs()` in `portal/src/http.js` parses the Gateway of the row in `/proc/net/route` whose destination is `00000000` (i.e. `0.0.0.0/0`) (**hex little-endian ⇒ restore it by reversing the byte order**), and the result is **computed lazily once and cached**; **the file cannot be read / there is no default route / the Gateway is `00000000` ⇒ fall back to the first three classes** (fail closed). Why it is needed: portal only publishes `127.0.0.1`, and the edge DNATs in through a published port ⇒ the peer the container sees is the docker bridge gateway ([measured] on the dev stack as `172.32.0.1`, which belongs to the compose `172.32.0.0/24` and is **not** inside RFC1918's `172.16/12`) ⇒ trusting only the first three classes would reject the header of the real topology wholesale. Security (#740 review F3 tightened this: the original wording "attackers **cannot forge** the nexthop" overstated it): no field in the request can spell out "the nexthop of this container's default route", but **to stand in that position you have to be able to occupy the next hop of that link** (grabbing that address on the same L2: `CAP_NET_RAW` / ARP spoofing can still fake it)——what the criterion trusts is "the peer lands in a private network / at the nexthop **position**", not "the peer's **identity** is ingress". Why the exposure surface is small today (verified on 261125): only the platform's own containers sit on `station_backend` (`station-db` `172.32.0.2`, `station-litellm` `172.32.0.3`, `station-docker-proxy` `172.32.0.4`, `station-portal` `172.32.0.5`), FDE workstation containers only attach their own `/29` (`fde-alice` = `10.200.0.2/29`), and connecting from inside `fde-alice` straight to the portal backend address `172.32.0.5:8080` = **NOT-REACHABLE** ⇒ today the exposure surface of "a private-network peer is trusted" is **the platform containers and host processes, not FDE code**; **changing the network topology (the FDE side can reach the portal directly, or the ingress is not in the same L2) requires a re-assessment**. If someone bypasses the edge and connects directly (the peer is a public address and is not this machine's nexthop) ⇒ the header can be forged at will ⇒ **the header is not trusted**, the socket peer is used directly. **The v6 default route is not covered** (`/proc/net/ipv6_route`), to be added when it comes up; there is also **no** env allow-list knob that changes this set.
  * when the header is trusted, take its **right-most entry** (the entry the edge appended = the real client); **the left-most entry is self-reported by the client and can be forged, so it is not taken**. The header is missing / entirely empty / the right-most entry does not parse as a legal IP ⇒ fall back to the socket address (do not keep looking to the left). An IPv6 address with a zone (`%eth0`) has the zone stripped first, and a `::ffff:a.b.c.d` mapped address is restored to v4 before it is recorded.
  * Basis: deployment invariant 2 "the ingress is the only path" + portal only publishes `127.0.0.1` ⇒ in production the socket peer **by the shape of the deployment** should be the edge side (but what the criterion trusts is the "private address / nexthop" position, not the identity "it is the edge"——see the previous item for the exposure surface). But after DNAT that peer **does not necessarily** land inside loopback/RFC1918/ULA ([measured] on dev it is the bridge gateway `172.32.0.1`; in the database all 110 rows of `login_pending.created_ip` equal it), so the trusted set must also union in "the nexthop of this machine's default route", otherwise "always trust the right-most entry the edge appended" does not hold on a real machine. What these terms fix is precisely the old wording "`ip` is always equal to the Traefik container gateway, and everyone on the platform squeezes into one rate-limit bucket".
  * **with several proxy layers, take by the number of layers**: the above strips only **one** edge layer (the current deployment = a single edge ⇒ taking the right-most entry is correct). If another trusted proxy layer is added in front of the edge later, `clientIp` must change to take the N-th entry counting from the right, otherwise the intermediate proxy gets recorded as the client.
  * deliberately **no new env allow-list knob** (#677 is consolidating env): the trusted set is derived directly from the deployment invariant (including the default-route nexthop above——it too is computed from the shape of the deployment, not a configurable list), and there is no real configuration surface of "operators need to add an allow-list".

Errors:

| HTTP | code | Scenario |
|---|---|---|
| 400 | `validation_failed` | `pending_token` / `code` missing |
| 401 | `email_code_invalid` | wrong code / the code does not exist / the code has expired / the attempts are used up——**the same code** (no distinction, prevents probing). The `message` of `too_many_attempts` spells out `请重新登录获取新验证码`, in English: log in again to get a new verification code |
| 401 | `pending_expired` | `pending_token` expired / does not exist / **already consumed** (including "a replay of the same code": the successful attempt has already consumed the pending) / **the policy version does not match** (`login_pending.auth_policy_epoch ≠ users.auth_policy_epoch`, #1214) → go through step one again |
| 429 | `rate_limited` | the account-level failure rate limit above (carries `Retry-After`) |

**Where the SMTP configuration comes from (finalized by the decision-maker on 2026-11-04/05)**: the `mail_settings` single-row table (maintained by the admin console, with `GET/PUT` left to the next slice), read at runtime by `portal/src/mail-provider.js` and held in the cache for 60s. The passphrase is a **plaintext column** `smtp_password`——the target is an internal email relay and the passphrase is not high-value, in the same terms as the existing `git_hosts.admin_key` (migration 0011); if it is later switched to a public SMTP, an encrypted column is added then. **The API / audit / logs never return the passphrase in plaintext** (the admin console only exposes a `hasPassword` boolean, next slice).

**fail-open, in the terms of (D3b)**: when `mail_settings` cannot be read (the migration was not run / DB flapping) or the configuration is incomplete (only half configured) ⇒ the email channel is treated as **not enabled** (one `level:'warn'` line), then a login whose `required` contains `email_code` answers `503 email_channel_unavailable` (§2.2) —— the email factor is **not** quietly dropped and it does **not** fall back to passphrase-only. **"Not configured", "`transport='disabled'`", and "the ops emergency stop" are normal states and raise no alarm** (review rework ④: otherwise the 60s cache emits one line of noise every time it expires). **Never fail-closed to "nobody can log in"**: only the logins that actually require the email code get the 503, every other login is unaffected. The ops emergency stop uses `MAIL_TRANSPORT=disabled`: when it is true, no mail is sent no matter how the DB is configured (the database is not read, and the cache is not consulted).

Audit (`audit_log`):

| action | when | `details` |
|---|---|---|
| `auth.email_code_sent` | the code was sent | `{login, email_hint, code_hash_prefix, expires_at, resend_count?, at}`——`code_hash_prefix` is the **first 12 characters** of `sha256(code)`; **never the plaintext code** |
| `auth.email_code_failed` | the send failed (the first send / a resend of §2.3b). **Step one of §2.2 sends no mail and writes no send audit at all** (it has tried nothing, so writing a failure audit would be a false entry); the `503 email_channel_unavailable` of §2.2 is a channel fact and likewise writes no send audit | `{login, reason, at}`——`reason` is a summary of the SMTP error (without the body/passphrase) |
| `auth.email_code_verified` | the verification code passed | `{login, method, at}`, and `method` is **always `email_code`** —— #449's `email_code_alt` ("the account also has TOTP and took the weaker of the two") is retired with the pick-one-of-two model, issue #1214. A session-creating login additionally writes `auth.login_success` (the two audit entries are paired) |
| `auth.email_code_invalid` | ——**not written** | a wrong code is not recorded in the audit: this is an everyday retryable action, and writing it would only be flooded into noise by brute-force attempts; the failure count is held by the rate limiter |

**The authentication epoch (`users.auth_epoch`, #1082 → #1087 review rework)**: the password reset and the three login steps (verify credentials / consume the pending / create the session) are **not in the same transaction**, so merely "revoking the existing sessions at reset time" cannot block the login that **has already passed credential verification but has not yet created a session**. The four points, in the terms of:

| step | the terms |
|---|---|
| when the value is taken | the epoch is taken **at the moment of credential verification**: the password step reads it back off the same `authenticate` row; the second-factor step carries it into `login_pending.auth_epoch`, and step two brings it back verbatim via `consumePendingToken`. It is **not allowed** to re-read `users.auth_epoch` fresh before creating the session——re-reading would treat "a reset persisted only after the password was verified" as a new version ⇒ the conditional insert passes anyway ⇒ a session is signed out on the strength of an old password proof (#1087 blocker #1) |
| create the session (**the first gate**) | `createSession` is one `INSERT … SELECT … WHERE u.id = $1 AND u.auth_epoch = $n` (the same statement **also writes that epoch into the session row**): if the version has changed ⇒ 0 rows are hit ⇒ returns `null` ⇒ §2.2 / §2.3 / §2.3a each answer with **the equivalent 401 already present in this step** (passphrase pass-through `unauthorized`, two-factor `pending_expired`) and **do not write the session cookie** (no new error code is added, the response shape is unchanged) |
| read the session (**the second gate**) | the session row records the version it was signed out at (`login_sessions.auth_epoch`, migration `0056`), and `findSessionUser` on each request compares `s.auth_epoch = u.auth_epoch`. What it blocks is **write skew**: when the insert statement's snapshot is older than the reset commit it sees the old version ⇒ the insert goes through, while the reset's `UPDATE login_sessions … WHERE revoked_at IS NULL` cannot see this uncommitted inserted row. ⚠ It **does not replace** the first gate (an ordinary race hits without any skew; the two gates each block half) |
| who bumps | **every** password-change path bumps **and invalidates the unconsumed pending at the same time** (migration 0056 adds this column to `login_pending`, precisely so that "invalidation" has a landing point in the same transaction as the bump): self-service reset (§2.3c), admin reset (§12), the user's own self-service password change (§2.6a). Before this only the first path bumped ⇒ after an admin resets a stolen account, the unfinished pending in the attacker's hand can still exchange for a session (#1087 blocker #2) |

### 2.3b `POST /api/auth/login/email-code/resend` (issue #449: resend the verification code)

**This endpoint is the one and only send path for the login verification code (issue #1214)**: step one of §2.2 sends no mail at all (the pending response carries `email_deferred: true`), so the client calls this endpoint to send the **first** mail the moment the user asks for the code —— zero code rows under that `pending_token` ⇒ `recordResend`'s "zero rows = first send" semantics, **the 60s cooldown does not apply** (lazy sending needs no extra endpoint). Once a mail has gone out, switching boxes back and forth does not send again; only the user actively clicking "resend" is a resend in the semantic sense (retire the old code + issue a new code + start the 60s cooldown).

Request:

```json
{ "pending_token": "pt_9f2c..." }
```

Response `200`:

```json
{ "expires_in": 600, "resend_after": 60, "email_code_ttl_seconds": 600 }
```

| field | description |
|---|---|
| `expires_in` | the validity period of the new code (seconds, `EMAIL_CODE_TTL_SECONDS`) |
| `resend_after` | the cooldown seconds until the next resend is allowed (`EMAIL_CODE_RESEND_COOLDOWN_SECONDS`) |
| `email_code_ttl_seconds` | **the same value** as `expires_in`, only its name is unified with the two §2.2 login responses: the sign-in page's "verification code valid for N minutes" recognizes only this one field name, so there is no need to read two different names per endpoint |

- **the precondition gate before any mail goes out (#1219 part 3a)**: three checks run before the cooldown is even looked at, and **all three** must hold —— ① the `pending_token` is valid **and** the account is still there and active (otherwise `401 pending_expired`); ② **the policy versions agree**, i.e. `login_pending.auth_policy_epoch = users.auth_policy_epoch` (the admin changed this account's effective factor set while this login was halfway through ⇒ that half-finished login was judged on old policy and must not be kept alive by a resend ⇒ `401 pending_expired`); ③ **the current effective factor set contains `email_code`** (`requiredFactors(...)`, the very same pure function as the login side: `mailOtpEnabled && has a mailbox`). This endpoint **never returns `409 email_not_registered`** any more (the code was removed with #1219 part 3a): "the account has no mailbox" is not a state a resend can be in —— an account without an email never has `email_code` in its required set, so it lands on ③ as `400 validation_failed`.
- **a resend must issue a new code and retire the old one**: send the mail first, and only after it succeeds insert a new row (`resend_count = previous + 1`), then set `consumed_at = now` for the other unconsumed rows under the same `pending_token`. Verification only accepts "the latest unconsumed one", so the old code is necessarily rejected from this moment on. **When the send fails, neither a new code is inserted nor the old code retired** (the old code in the user's hand is still valid and can be retried immediately).
- **the sending rate is counted per IP** (`email:<ip>`, default a 20-times / 15-minutes window, **sharing the same gate** as the first send of §2.3a): when it is treated as a mail amplifier, this is the first thing it hits.
- **if there is not a single code row under this `pending_token` ⇒ treat it as "a retry of the first send"**: the cooldown is not checked, `resend_count` starts from 0, and a new code is sent directly (this is the mechanism by which "click retry" can succeed immediately after the `503 email_send_failed` of §2.2). The validity of `pending_token` is still judged by `findPendingUser` (invalid ⇒ `401 pending_expired`).
- a failed send is in the same terms as §2.3a: `503 email_send_failed` (`retryable: true`), and `pending_token` is not invalidated.
- **under identifier-first (#1220)**: when the user clicks "send the code" on the factors step while there is **no pending yet**, the frontend first calls `POST /api/auth/login` (§2.2) to obtain one and only then calls this endpoint. The preconditions here (**a valid pending + matching policy version + the current effective factor set contains `email_code`**) are **unchanged**.

Errors:

| HTTP | code | scenario |
|---|---|---|
| 400 | `validation_failed` | ① `pending_token` missing; ② **the current effective factor set does not contain `email_code`** (this login needs no email verification code —— e.g. the admin turned mail OTP off, cleared the account's mailbox, or turned the conjunction down to "passphrase only" while this login was halfway through). **No new error code**: the fix is to go through step one again, not to send another mail |
| 401 | `pending_expired` | `pending_token` expired / does not exist / already consumed; **also: the account is gone or disabled, or the policy version does not match** (`login_pending.auth_policy_epoch ≠ users.auth_policy_epoch`, #1219 part 3a) —— what this pending was judged on is old policy ⇒ no resend can extend its life, go through step one again |
| 429 | `rate_limited` | ① in the cooldown (`Retry-After` = the remaining cooldown seconds); ② the resend count is used up (`Retry-After` is still given, but the fix is to go through step one again); ③ the per-IP send-rate limit exceeded (20 times / 15 minutes, shared with the first send) |
| 503 | `email_send_failed` | SMTP cannot send it out (`retryable: true`, can be retried as-is) |

> The `503 email_send_failed` of §2.2 fails at the **very first send** (at that point the client has never been given a `pending_token`), so its
> `error.details` carries `{pending_token, expires_in, email_hint, email_code_ttl_seconds}`——otherwise "the pending is not invalidated,
> just click retry" does not hold at the protocol level (the user could only go back and re-enter the passphrase). The 503 of §2.3b does not carry it (the client already has the token).

### 2.3c Self-service password reset (forgot passphrase) — `POST /api/auth/password-reset/{request,verify}`

**issue #1034**. Its shape follows the 6-digit email verification code of §2.3a, but it differs on two points: it **needs neither the old passphrase nor a session**
(the caller is precisely the person locked outside), and the code lands in **another table** `password_reset_codes` (migration 0054).
Why not reuse `login_email_codes`: one and the same account can hold **at the same time** a login code and a reset code, and cramming them into one table would mean adding a column
"which kind this is", and then every existing SQL would have to carry an extra predicate —— miss one place and it becomes "changed the passphrase using a login code". Splitting the tables ⇒ the two flows never touch each other's rows.

#### `POST /api/auth/password-reset/request` · body `{login}`

| Case | Response |
|---|---|
| **Any case** (account does not exist / disabled / no email bound / send failed) | `200 {"status": "code_sent"}` —— **always this shape, always this status code** |
| Not `POST` | `405 method_not_allowed` |
| `login` missing / all whitespace | `400 validation_failed` |

Internal action: account `status='active'` **and** `email` non-empty ⇒ generate a 6-digit code → store into `password_reset_codes`
(**only `sha256(code)` is stored**) → send a **single-language** email (the language takes the account's `users.locale` as authoritative; since `0058` the column is `NOT NULL DEFAULT 'zh-CN'`, and only when the value cannot be read / is empty does it negotiate this request, same as §2.3a).
A send failure is **not reported as an error to the caller** (still `200`), but it records `log.warn` + audit.
The audit `auth.password_reset_requested` `details` has **only** `{login, sent, reason}` (**never records the code**, not even the hash prefix:
unlike the login code, this code can change the passphrase directly). `reason` takes values: `account_not_found` / `account_disabled` /
`email_not_registered` / `email_channel_disabled` / the SMTP-side reason (e.g. `smtp_unreachable`) —— **distinguishable only within the audit**.

**What about accounts with no email (user decision 2026-12-12, accepted)**: accounts whose `users.email` is empty **cannot self-reset**,
they can only go through the admin surface `POST /api/admin/users/:id/reset-password` (§12). This is an **intentionally accepted** status quo, not a gap ——
The alternative (letting no-email accounts use some other recovery channel) would turn "password reset" into a second authentication path, and the benefit does not outweigh the surface.
It is **invisible to the caller**: for such accounts `request` still always returns `200 code_sent` (otherwise the response itself would be a probe of
whether this account has an email bound, see the anti-enumeration entry below), the only difference being the audit's `reason = email_not_registered` and "the user never receives that letter".
⚠ Therefore the login page's "forgot passphrase" must not promise "you will definitely receive an email", only "if this account can be reset, you will receive an email".

**What makes it against account enumeration** (all three must hold at the same time, missing any one still leaves it probeable):
① the status code is always `200`; ② the response body is always `{"status": "code_sent"}` (**no** `sent`, no `email_hint`, and no field like "sent" that varies by account);
③ **rate-limit counting is recorded unconditionally as well** (a fake login still burns quota) —— otherwise "same response, but only real accounts get rate-limited" is itself a new signal.

#### `POST /api/auth/password-reset/verify` · body `{login, code, new_password}`

| Case | Response |
|---|---|
| Success | `200 {"status": "ok"}`; within the **same transaction**: ① `UPDATE users SET password_hash=…, must_change_password=false` (**a passphrase set by the person themselves, no forced password change anymore**, opposite to the admin reset in §8.14) ② **revoke** the user's sessions in full (copies of the old passphrase must go invalid on the spot, same policy as §8.14) ③ consume the code (`consumed_at`) ④ audit `auth.password_reset_completed` (does not record the passphrase) |
| wrong code / expired / attempts exhausted / login does not exist | `401 password_reset_code_invalid` (its en variant is `en: 'The verification code is invalid or has expired'`), program-sent copy `验证码无效或已过期` at portal/src/http.js:6003 —— **all four share the same shape and code**, otherwise this endpoint is an account-existence probe |
| new passphrase non-compliant (empty / exceeds `MAX_PASSWORD_LENGTH`) | `400 validation_failed` + `details.field="new_password"` (same ruler as §2.6a: `validatePassword` + hot-read upper limit) |
| `login` or `code` missing | `400 validation_failed` |

When the new passphrase's shape breaks the rules, the code is **left untouched** (neither consumed nor does `attempts` increase): one slip of the hand should not waste the code.
A replay (the same code used twice) ⇒ the second time it is that same `401` above, same shape as "wrong code" (single-use consumption).

**Rate limiting (three gates, all of them are new gates)** —— it does not reuse the login's `emailSendLimiter`: reusing would weld the quotas of two features together,
hammering the reset page would eat up the same IP's **login** sending quota (the symptom shows up on another feature). The default values share the same source as `emailCodePolicy`:

| Gate | Scope | Default threshold |
|---|---|---|
| code-send cooldown | by IP, by login (counted separately) | 60s (= `EMAIL_CODE_RESEND_COOLDOWN_SECONDS` policy) |
| code-send daily cap | by IP, by login | 3 times/day (= `EMAIL_CODE_MAX_RESENDS` policy) |
| verification | by IP | 10 times / 15 minutes (same order of magnitude as `emailCodeRateLimit`) |
| the code itself | single code | `attempts` / `max_attempts` = 5 (following `login_email_codes`) |

Over the limit ⇒ `429 rate_limited` + `Retry-After`. The two verification gates each guard one end: the IP gate stops "one source hammering away", `attempts` stops "switching IPs to take turns trying the same code".

**Mail copy** (`portal/src/mail-templates.js`, the third single-language template): the body must plainly carry the program's literals `这是重设口令的验证码`, `不是登录验证码`, sent literally at portal/src/mail-templates.js:28
—— an English gloss for the above reads "this is the password-reset code, not the login code"; both kinds of code coexist at the same time, and if this is not stated plainly the user will paste the login code into the reset box and get a 401 they cannot explain.

### 2.4 `POST /api/auth/logout`

- Responds with `204`, **revokes** the server-side `login_sessions` row (`auth.revokeSession()` is `UPDATE … revoked_at = now()`, **the row is not deleted**), and issues an expired cookie to clear the client-side copy.
- A call made without a session returns `401 unauthorized`.
- **#429 (plan B "credential lineage"): logging out also reclaims the preview credentials issued by this login session.** A single-statement CTE of the
  same transaction shape: revoke the `login_sessions` row + follow the `preview_grants.login_session_id` lineage to also set the tickets and
  derived sessions that are **still `state='active'`** to `revoked` (only `active` is revoked, `revoked_at` uses
  `COALESCE` —— the same shape as #252's grant revocation in the terms of; `used` is a historical fact and is left untouched). After logging out, an old preview cookie hitting
  forwardAuth gets `401 preview_session_invalid`; issuing a fresh ticket from the portal restores it.
  - **Why the reclamation lands at logout time rather than at forwardAuth**: the login cookie is host-only on `station.<base>`,
    (§2.5 / issue #6), so physically it cannot reach the preview host, and a forwardAuth request carries no identifiable login subject
    (§2.11a's words: "the gate has no identifiable subject on it"); reclamation can only happen at the entrance where the portal holds both credential contexts at once.
    forwardAuth keeps zero new table lookups per request.
  - **Multi-device semantics**: the lineage matches by `login_session_id`, it does not implicate by `user_id` —— when A logs out on device 1,
    the preview ticket signed by device 2's login session is unaffected.
  - **Release window**: `login_session_id` is nullable (migration `0025`, no backfill). Existing active credentials whose lineage is missing cannot be rescued by logging out,
    at the latest `expires_at` expires them once the full idle TTL is reached (session default 15min **idle** in the terms of, since #997 the cookie carries no `Max-Age`; ⚠️ this is an idle ceiling, **not** an absolute lifetime, see the "absolute ceiling" row of §2.8), a one-off window, no data repair.
  - The other reclamation paths are unchanged: a user being `disabled` revokes **all** of that user's active grants (§2.9.3, including proxy-signed ones),
    an allocation being `released` revokes every active on that allocation (§2.8); this logout path is a narrow one **by lineage**.

### 2.5 Session cookie attributes

**What P1 local login issues is a host-only session cookie** —— it is sent only to `station.<BASE_DOMAIN>` and **never covers the preview wildcard domain** (issue #6: the old design used the parent domain `Domain=.erix.vip`, which let the preview domains receive the portal session cookie too; that was a security defect and has been retired).

| Attribute | Value (production / HTTPS) | Rationale / source |
|---|---|---|
| Name | `__Host-fde_session` | the `__Host-` prefix forces the browser to require `Secure` + `Path=/` + no `Domain` (host-only), preventing subdomain inheritance and overriding |
| `Domain` | **not set** (host-only) | sent only to `station.<BASE_DOMAIN>`; neither the preview host nor any subdomain receives it (issue #6) |
| `Path` | `/` | required by the `__Host-` prefix |
| `HttpOnly` | yes | prevents theft by XSS |
| `Secure` | yes | required by the `__Host-` prefix; production / self-signed HTTPS is always `Secure` |
| `SameSite` | `Lax` | the portal is a top-level site, and `Lax` covers top-level navigation and same-site subresources; **preview access no longer depends on this cookie** (see §2.8: the preview path uses a one-off ticket + a host-only preview cookie), so it is no longer constrained by iframes, and the cookie must not be relaxed into a parent-domain cookie on the grounds that "the preview needs it" either. **Note (#234): `Lax` is not this site's only cross-site defense line**, the server side has one further same-origin check on Origin / `Sec-Fetch-Site` (§2.11), and only the two stacked together make up the complete defense line; the cookie attributes themselves are not changed by this ticket. **Note 2 (#234 rework): both `SameSite` and `Sec-Fetch-Site` judge by the registrable domain**, and the portal and the preview host both sit on `erix.vip` ⇒ a write request from the preview host **does carry this cookie** (Lax does not block same-site) and SFS only reports `same-site`, so criterion b of §2.11 **must not let it through directly because of `same-site`** (otherwise the most realistic CSRF shape on this site would bypass the defense line)|
| `Max-Age` | 7 days, rolling refresh (every active request refreshes the server-side `expires_at` and re-sends the cookie) | corresponds to `login_sessions.expires_at` |

The cookie value is an **opaque session token** (no `sub`, no structure): the server side stores only `login_sessions.token_hash` (e.g. `sha256(token)`), so a single row can be revoked —— offboarding's "invalidate login sessions" depends on this property (spec §7.3). **No code may parse the cookie value as an object with fields** (the old `cookie.sub` in the terms of is retired, see §2.7).

**Dev-time `Secure` handling** (corresponding to item 9 of the audit contradiction list: env.md §0 allows direct HTTP / self-signed HTTPS access, while the cookie is fixed at `Secure=true`):

| Dev shape | cookie name | `Secure` | Notes |
|---|---|---|---|
| Self-signed HTTPS (`https://station.localhost:…` or a self-signed root) | `__Host-fde_session` (unchanged) | yes | over HTTPS `Secure` takes effect as usual, the browser only needs to trust the self-signed / internal CA (env §2); **no cookie change needed** |
| Plain HTTP (`http://station.localhost:8090`) | `fde_session_dev` (drops the `__Host-` prefix) | **no** | the `__Host-` prefix is **rejected** by the browser when `Secure` is absent, so HTTP joint debugging must switch to the unprefixed name and turn `Secure` off; it is switched by the portal config item `COOKIE_PROFILE` (`prod` \| `dev-http`), and `dev-http` is **for local joint debugging only, forbidden from entering deployment configuration** (otherwise it breaks the host-only/secure invariant) |

> env.md has landed (env §10 deploy variables): a single `COOKIE_PROFILE=prod|dev-http` (`prod` → `__Host-fde_session` + `Secure=true`; `dev-http` → `fde_session_dev` + `Secure=false`, **local HTTP joint debugging only, forbidden from entering deployment configuration**). Production must always be `__Host-fde_session` + `Secure=true`.

### 2.6 `GET /api/me`

Response `200`:

```json
{
  "user": {
    "id": "u_alice",
    "login": "alice",
    "display_name": "Alice",
    "role": "fde",
    "fde_name": "alice",
    "auth_source": "local",
    "must_change_password": true,
    "file_upload_enabled": false,
    "locale": "zh-CN"
  }
}
```

| Field | Description |
|---|---|
| `role` | `fde` \| `admin`. **Assigned locally by the platform** (admin console / `bootstrap-admin`); OIDC only authenticates and does not sync it from claims (ruling 2026-11-30, spec §7.1, ⚠️ awaiting the decision-maker's confirmation) |
| `fde_name` | that user's FDE identifier (= the `<name>` of the container name `fde-<name>`, the first label of the preview domain); `null` when there is no container |
| `auth_source` | `local` \| `oidc` (P1 is always `local`) |
| `must_change_password` (#255, purely additive) | Whether the current session is **restricted** (same source and same value as `password_change_required` in the §2.2 login response, only the carrier differs). This endpoint is in §2.11a's allowlist, so it is **the single data source for rebuilding the change-passphrase screen after an SPA refresh** —— block it, and the frontend sees nothing but a wall of 403s without knowing where to send the user |
| `file_upload_enabled` (#472 slice A, purely additive) | Whether this user may use the upload endpoints (`users.file_upload_enabled`, migration `0029`, `NOT NULL DEFAULT false`; **the upload endpoints themselves are slice B**, which lands in §4.14 then). The server side always hands out a **boolean** (shapes such as `'f'` / `NULL` in the database collapse to `false` too), and the frontend criterion is uniformly `=== true`. **It lives only inside this user DTO**, not at the top level of the login response (that top-level slot is `mail_otp_enabled`, an input to the host decision)|
| `internet_access_enabled` (#1163 Milestone A, purely additive) | Whether this user may reach the external network (`users.internet_access_enabled`, migration `0060`, `NOT NULL DEFAULT true`; **enforcement is implemented**: the portal reconciler renders `rules.v4` and the host `deploy/firewall/` systemd unit applies it on this user's FDE subnet, provided the host has installed that unit (see `deploy/firewall/README.md`)). `true` = internet allowed (= **today's behaviour**), `false` = intranet only. The server side always hands out a **boolean** (`'f'` / `NULL` / a missing column all collapse to `false`) and consumers judge with `=== true`. **Only `PATCH /api/admin/users/:id` can change it** (non-boolean ⇒ `400 validation_failed` + `details.field='internet_access_enabled'`); `POST /api/admin/users` does not accept it, and re-opening a disabled account sets it back to `true`|
| `locale` (#828 P1, purely additive) | that user's **account-level language preference** (`users.locale`, migration `0048` adds the `VARCHAR(8)` column; **since migration `0058` it is `NOT NULL DEFAULT 'zh-CN'`**). Required, and only `'zh-CN'` \| `'en'` are accepted (`0058` dropped the "never set = follow the browser" rung: existing `NULL` rows are backfilled to `'zh-CN'`; the DTO passes the raw column value through without normalizing — the column has no DB CHECK, so a hand-written dirty value shows up verbatim). **Both the login response and `GET /api/me` carry this bit** (the four user DTO paths share `toSessionUser`, see the paragraph below); after login the frontend writes cookie + `localStorage` as soon as it gets that value (no re-selection needed at the next login). On the **browser path** the server side does not use it to decide the language (still cookie → `Accept-Language` → `zh-CN`); the **exception** is the internal channel (`/api/internal/*`, #853): there is no cookie jar there and the runner sends no language header either, so the language is taken from the container owner's `users.locale`|

**The four user DTO paths have identical key sets (#472 slice A, not a coincidence but a convention)**: `POST /api/auth/login` (passphrase pass-through), `POST /api/auth/login/totp`, the second step of the email code, and this endpoint; the `user` objects handed out by the four places are produced by **one and the same constructor** (`toSessionUser` in `portal/src/auth.js`). Reason: the SPA's `login()` / `submitEmailCode()` store **the `user` from the login response** straight into the store and **do not re-fetch `/api/me`** ⇒ adding fields only to this endpoint would leave the new key absent during "that whole just-logged-in session" (the button does not appear until a full page reload). The only extra key that is allowed is this endpoint's `must_change_password` (**session state**, not user state), consumed by §2.11a's restricted-session gate.

### 2.6b `PATCH /api/me/locale` (#828 P1: the user changes their own account-level language preference)

Session authentication. Writes `users.locale` (migration `0048` adds the `VARCHAR(8)` column; since migration `0058` it is `NOT NULL DEFAULT 'zh-CN'`, so `null` / empty string is rejected and can no longer "clear" it); **the server side does not query the database to decide the language**, this only lands the cross-device truth in the database, and after the frontend gets the response it writes cookie + `localStorage` **at the same time** (a failed call **does not interrupt** the UI switch).

Request:

```json
{ "locale": "zh-CN" }
```

| Request field | Required | Description |
|---|---|---|
| `locale` | yes (required) | only `'zh-CN'` / `'en'` are accepted. **Write-side allowlist normalization** (`db.js#normalizeUserLocale`): `en-US`/`en-GB`→`en`, `zh`/`zh-Hans`/`zh_CN`→`zh-CN`; `null` / empty string / anything else (`fr`, a number, an object) ⇒ `400 validation_failed` + `details.field='locale'` (since `0058` dropped "follow the browser", `null` is rejected and cannot clear the account-level memory). **No third "auto" sentinel is introduced**. A missing `locale` key ⇒ the same `400` (`details.field='locale'`). The error text follows the #803 bilingual rule (English is emitted when cookie / `Accept-Language` judge it as `en`) |

Response `200` (returns the **normalized** value that was persisted, i.e. `'zh-CN'` / `'en'`):

```json
{ "locale": "zh-CN" }
```

> **Why the language is not decided by querying the database**: the database is "the cross-device truth" and the cookie is "the carrier of each request". After login the frontend pours the value stored in the database into the cookie, and from then on the server side still negotiates **every browser** request by cookie → `Accept-Language` → `zh-CN` (§0.1, the read side is unchanged), with no need to query `users` on every request. **This convention governs only the browser path**: the internal channel (`/api/internal/*`, #853) is the exception —— there is no cookie there and the runner sends no `Accept-Language` either, so the language is taken from the container owner's `users.locale`. This endpoint is **not** in §2.11a's restricted-session allowlist (a session that still owes a passphrase change does not change the language for now).

### 2.6a `POST /api/me/password` (#255: self-service passphrase change, the way out of the restricted session)

The only way out of the restricted session (§2.11a); but it does **not require** being in the restricted state first —— any authenticated user can use it to change their passphrase.

Request:

```json
{ "current_password": "the one the admin set on your behalf", "new_password": "the one you pick yourself", "confirm_password": "the one you pick yourself (optional)" }
```

| Request field | Required | Description |
|---|---|---|
| `current_password` | yes | the one currently in effect; wrong ⇒ `401 invalid_credentials` (no new code is invented, see "Errors" below)|
| `new_password` | yes | the new passphrase the user picks; non-compliant or identical to the current one ⇒ `400 validation_failed` + `details.field='new_password'` |
| `confirm_password` (#255 wrap-up, purely additive) | **no** | **Client-side consistency check**: the server side does not let it take part in the credential judgment and does exactly one thing —— **if it is sent it must equal `new_password`**, otherwise `400 validation_failed` + `details.field='confirm_password'`. **Why it is kept**: having one extra "confirm new passphrase" box in the change-passphrase form is the usual experience that keeps a spelling mistake from locking a person out (they finish setting it and cannot log in themselves); the server side has to be able to receive it instead of going on ignoring it as an unknown key —— the consequence of ignoring it is that "whether the two match" is judged only in the frontend, and a caller that bypasses the frontend can send two different new passphrases and still succeed. **Why it is not made required**: this section previously defined only two fields, and callers that bypass the frontend (scripts / integration tests) are already sending two keys, so turning it into a required one would break them on the spot; ⇒ **not sent ⇒ the behavior is identical to before, word for word** (nor is a default value demanded once it becomes required) |
> **The coordination with frontend ①/② in the terms of that form**: the frontend form blocks "the two boxes disagree" locally before submitting (`onSubmit()` sends no request), so **the normal path never sees this 400**; when it really is received, the frontend follows `details.field='confirm_password'` and drops the red marker on the "confirm new passphrase" box (mapping table `portal/frontend/src/lib/forcePasswordErrors.ts`, cases `forcePasswordErrors.spec.ts`).

Response `200`:

```json
{ "ok": true, "password_change_required": false, "sessions_revoked": 1 }
```

| Field | Description |
|---|---|
| `password_change_required` | hard-coded `false`: finishing the change clears `users.must_change_password` ⇒ the restricted gate is **lifted on the spot** (no re-login needed) |
| `sessions_revoked` | how many **other** sessions were revoked by this call (in the terms of "Session semantics" below)|

**Session semantics (the key difference from an admin reset, and the easiest thing to get wrong in this ticket)**:

| Action | `users.must_change_password` | `login_sessions` |
|---|---|---|
| `POST /api/me/password` (the user themself, this section)| → `false` | **keeps the current session** (`id <> the current session` is hard-coded in the SQL), and revokes only the user's **other** active sessions |
| `POST /api/admin/users/:id/reset-password` (admin, §12)| → `true` | **revokes everything** —— the admin knows the old passphrase ⇒ no old session is left behind |

Copying the admin row's revoke-everything would kick the person offline on the spot: the flag has just been cleared yet they have to log in again, and at that point the gate already allows ⇒ all the user sees is "the login expired again", and the experience reads as "the passphrase change failed". Copying in the reverse direction (an admin reset also keeping the current session) would leave the admin's own "session holding the old passphrase" in play, which is the worse direction.

**In the terms of the implementation**: verifying the current passphrase reuses `auth.verifyPassword` (the yardstick that checks the self-describing scrypt hash, no second criterion is written); "swap the hash + clear the flag + **bump `auth_epoch` (which also invalidates the unconsumed `login_pending`)** + revoke the other sessions + **refresh the current session row's `auth_epoch` to the new value**" completes atomically **in one transaction** (since #1087 the bump needs a statement of its own, the previous single CTE could not hold it, so the transaction is what guarantees atomicity); there is no intermediate state of "the hash has been swapped but the sessions have not been revoked".

> **Implementation-wise it relies on the `auth_epoch` version number (#1087)**: the self-service change and the admin reset bump in the same terms, and a bump judges **all** of that user's old sessions (this one included) as invalid; therefore in the same transaction the **current session row's** `auth_epoch` is updated to the new value as well —— i.e. "**the current session is re-signed under the new epoch**" (the token does not change, the version number catches up), and only then does the table above's "keep the current session, revoke only the others" still hold under the read-side version check (the second gate, "the authentication version number" at the end of §2.3a). Without this single write, the user gets a 401 on the spot right after changing their own passphrase (`sessions_revoked` is still 1, but the person sees "the login expired again").

Errors (**no new code is invented**):

| HTTP | code | Scenario |
|---|---|---|
| 401 | `unauthorized` | not logged in / the session is invalid |
| 401 | `invalid_credentials` | `current_password` is wrong (the same code as a login failure: same subject, same credential, same reason for failing; inventing a new code would only add one more frontend branch and additionally leak the previously non-existent fact that "the session is valid but the passphrase is wrong")|
| 400 | `validation_failed` | the new passphrase is missing / empty / over the upper limit, or **identical to the current passphrase**; or **`confirm_password` was sent and it does not equal `new_password`** (if it was not sent it does not take part in this row); always carries `details.field` (`new_password`, `current_password` or `confirm_password`). **Order**: when the old-passphrase check **fails it is always `401`**, unchanged by whether `confirm_password` is sent or whether it is right (otherwise a person who has not even passed the old-passphrase check could use this new rule to probe out passphrase information), and the consistency check is reported only **after** the old-passphrase check has passed |
| 405 | `method_not_allowed` | not `POST`. This endpoint is in §2.11a's allowlist **without a method restriction**, precisely so that this 405 is not rewritten into a 403 by the gate |
| 429 | `rate_limited` | the current passphrase is guessed wrong repeatedly (reuses the login rate limiter, key prefix `password:`, the `login:` namespace stays unpolluted by it; defends against "brute-forcing the current passphrase after the session cookie is stolen"), carries `Retry-After` |
| 503 | `kdf_busy` | the scrypt concurrency gate is full (one request runs scrypt twice: verify the old one + mint the new one), carries `Retry-After` |

In other terms: `Content-Type` must be `application/json` (otherwise `400 validation_failed`); shape validation runs **before** the rate limiter and scrypt (a malformed request does not consume KDF quota); the passphrase policy follows §2.9.4 as it stands (**no minimum length**, this ticket does not introduce one). `confirm_password` is the exception: what it compares are two self-reported values, so **it does not run shape validation on its own** (if it equals `new_password` it is necessarily valid), and it lands after the old-passphrase check. Exactly one audit row, `audit_log.action='user.password_changed'` (`actor_id` = the user themself, `target` = login, `details` = `{login, self_service: true, sessions_revoked}`): **the plaintext passphrase and the hash never enter the database** (`confirm_password` does not enter it either, and `details` gains no field because of it); the failure path does not write this row (otherwise brute-forcing would turn the audit log into noise).

### 2.7 `GET /api/forward-auth` (the Traefik callback, not a browser API)

For every request to `<FDE_WILDCARD_HOST>` (`*.fde.<BASE_DOMAIN>`), Traefik calls this endpoint first (spec §6.4). **This is stateful authorization: it looks up the `preview_grants` table by "the hash of the preview token", resolves the identity, and then makes the exposure decision——it must not parse the cookie's `sub`** (the old `cookie.sub` approach is retired; the session token is an opaque token, see §2.5). Note: **this endpoint does not query `login_sessions`**——only the hash check for portal's own session (the logged-in state) queries `login_sessions`, and the portal session cookie is host-only and never reaches the preview domain (see below).

> **Not governed by the #255 restricted-session gate (must be allowed through, or the whole preview area goes down)**: this endpoint is in the allow-through list of §2.11a. Two independent reasons: ① the `authRequestHeaders` allowlist in `routes.js` carries `Cookie`, so the browser-side cookie enters this callback verbatim——in production what comes in is the host-only **preview** cookie, but once portal and the preview share a cookie scope (the same-host deployment shape, and all integration tests), what comes in is that **login** cookie, and the gate sees a request that looks "authenticated"; ② its meaning is "should this preview be allowed through", which has nothing to do with "whether the user is owed a password change"; when the gate blocks it into `403 password_change_required`, **Traefik treats it only as an authentication failure** ⇒ every preview port under `*.fde.<base>` for that user goes down together. Also, this endpoint does not query `login_sessions` at all, so the gate has no resolvable subject to act on here.

**Preview access uses two kinds of credentials (mutually exclusive, pick one by priority)**:

1. **One-time ticket** (bootstrap): issued via §2.8 when portal opens the preview, passed in on the preview URL as `?preview_ticket=<t>`, **single-use valid**, used to exchange for a host-only preview cookie.
2. **host-only preview cookie** (steady-state): `__Host-fde_preview`, sent only to the current preview host, reused by subresources inside the iframe.

**The portal session cookie (`__Host-fde_session`) is irrelevant to this endpoint**: it is host-only, the browser will **not** send it to `*.fde.<BASE_DOMAIN>`; forwardAuth **always ignores** any portal session cookie that happens to appear, and **does not pass any cookie through to the preview upstream** (the upstream dev server never receives the portal session cookie).

Request headers (**overridden/generated by Traefik; client self-reported values must not be trusted**, see topology.md §5.2 / the `X-Forwarded-*` trust boundary):

| Header | Purpose |
|---|---|
| `X-Forwarded-Host` | of the form `<fde>-p-<portLabel>.<BASE_DOMAIN>` (umbrella-domain terms, #57; #246 pool ports are 5 digits ⇒ example `alice-p-22000.fde.erix.vip`, dev carries a port suffix `:8090`); Traefik overrides it with the real `Host`. Before looking up, portal **strips the port + lowercases** (single implementation `preview.normalizeHostHeader`), while the 302 `Location` still keeps the original Host (with the port) |
| `X-Forwarded-Uri` / `X-Forwarded-Method` | parse the `preview_ticket` query parameter from `X-Forwarded-Uri`; the method is used for the audit |
| `Cookie` | only looks at `__Host-fde_preview` (the preview cookie of this host) |
| `Origin` / `Access-Control-Request-Method` | for CORS (#241): the former is the only source the deny response echoes into `Access-Control-Allow-Origin`, the latter is the only basis for recognizing a preflight. ⚠ Both must be inside the Traefik `forwardAuth.authRequestHeaders` **allowlist** (headers outside that allowlist never enter the auth subrequest); the allowlist is produced by the route generator `portal/src/routes.js`, and the generated artifact `deploy/traefik/dynamic/routes.yml` must not be hand-edited |

Authorization logic (in order, any failure short-circuits):

1. **Take `X-Forwarded-Host` → look up `port_allocations.hostname` exactly** (the active-unique index). Not found → `404 not_found` ("not in the routing table = unreachable", principle two; it should not happen normally, and if it does it means routing and DB are out of sync). ⚠ **When multiple rows share a name, the live row wins (#275)**: `port_allocations_live_hostname_key` is a **partial** unique index (predicate `state <> 'released'`, same source as 0019's `port_allocations_live_global_port_key`) ⇒ a `released` row **does not hold a slot**; after an admin moves a preview block back to a **previously used range** (the move transaction of §4.7a, #246), the same hostname coexists as "1 live row + N released history rows", and there is no whole-table index on hostname ⇒ the read side **must carry its own priority and total order**: `ORDER BY (state <> 'released') DESC, released_at DESC NULLS LAST, id` (must not rely on the incidental row order).
2. The allocation `state` must be ∈ {`allocated`,`active`}; `released` → `403 forbidden` (`allocation_released`). ⚠ This code **appears only when "this hostname has nothing left but released history rows"**; when step 1 already got a live row it must not be judged as released (the wrong shape of #275 is exactly a released history row shadowing the live row ⇒ the preview is permanently 403, while the panel shows Allocated and signing a ticket returns 201). Therefore **step 1 must not be rewritten as a `WHERE … AND state <> 'released'` filter**——that would rewrite a "only-released-left" host from 403 into 404 and turn this code into dead code.
3. **Get the credential**: first look at the `preview_ticket` parameter of `X-Forwarded-Uri`; with no ticket, look at the `__Host-fde_preview` cookie; with neither → `403 forbidden` (`preview_ticket_required`). Ticket issuance / preview cookie validation / the `allocated→active` upgrade are already implemented by WP2b.
4. **Validate the credential (look up the database by hash, do not parse `sub`; every credential query explicitly carries `state='active'`)**:
   - ticket (bootstrap): `h = sha256(ticket)` → query `preview_grants` (`kind='ticket'`). All must hold: it exists, `state='active'`, not `revoked_at`, not expired (`expires_at > now()`), `allocation_id` == the step-1 allocation. Any one fails → the failure branch (see below).
   - preview cookie (steady-state): `h = sha256(cookie)` → query `preview_grants` (`kind='session'`). All must hold: it exists, `state='active'`, not `revoked_at`, not expired, `allocation_id` matches; otherwise `401 unauthorized` (`preview_session_invalid` / `preview_session_expired`). If validation passes, roll the renewal (refresh the server-side `expires_at`/`last_seen_at`). ⚠️ **#997**: allowing through is 2xx, and Traefik does not pass the auth response's `Set-Cookie` through to the browser, so "re-issuing the cookie" is booked on the server side and does not take effect in the browser——all of the renewal's effect lands on `expires_at`, and the cookie itself carries no `Max-Age` (see §2.8 "preview cookie semantics" TTL row).
   - ticket failure branch:
     - not found / expired / malformed format → `401 unauthorized` (`preview_ticket_invalid` / `preview_ticket_expired`)
     - revoked (`state='revoked'`) → `403 forbidden` (`preview_ticket_revoked`)
     - `allocation_id` mismatch → `403 forbidden` (`preview_ticket_mismatch`)
     - already consumed (`state='used'`) → take the **safe replay** branch of step 6 (not necessarily 403, see below)
5. **Decide by `exposure`** (using the **subject identity `user_id`** resolved from the credential, spec §6.5):
   - `private`: `user_id == allocation.fde_id` **or** `users(user_id).role == 'admin'` (**explicit admin exception, writes audit + raises an alert**); otherwise `403 forbidden`
   - `org-visible`: any authenticated user who is **valid and has `users.status='active'`** → pass
   - `public`: no credential required (skips the credential checks of steps 3/4, but must still pass the allocation checks of steps 1/2); **not granted by default** (spec §6.5, only admin can enable it)
   - Additional: a user with `users.status='disabled'` is always rejected (`403 forbidden`). ⚠️ This rule judges **the subject that has a credential**; `public` requires no credential and has no subject to judge ⇒ the `public` preview page of a disabled user is still reachable (existing semantics, not introduced by #998; the with-credential case is covered by `disabled` revoking all of that user's active grants, §2.9.3)
6. **ticket passes (bootstrap) → exchange for a preview cookie (crash-safe, single transaction)**:
   - Completed within **the same DB transaction**: ① atomically consume the ticket (`UPDATE preview_grants SET state='used', used_at=now() WHERE id=$id AND state='active' AND used_at IS NULL`, 0 rows affected = already consumed, take the replay branch); ② derive the session token (**deterministic**: `session_token = "s_" + base64url(HMAC-SHA256(session_signing_key, "preview-session:" + ticket))`, **plaintext not stored**; `session_signing_key` is a portal server-side secret, never sent down); ③ idempotently create the session grant (`INSERT ... (token_hash=sha256(session_token), kind='session', user_id, allocation_id, issuer_id, parent_ticket_id, expires_at=now()+15min) ON CONFLICT (token_hash) DO NOTHING`) and record the **ticket→session link** (`parent_ticket_id`).
   - **Safe replay after a lost response**: when the ticket is already consumed (0 rows in step ①) but the browser did not receive the cookie, the same ticket arrives again → query the session row with `parent_ticket_id=$id`: if it exists and `state='active'` and not expired → **return the same bootstrap result** (the same `Set-Cookie` + `Location`, because the token is derived deterministically)——**no second session token is produced, no state change, no 403**; if that session is already `revoked`/`expired` (a true replay) → `403 preview_ticket_used`.
   - Return `302 Found` + `Set-Cookie: __Host-fde_preview=<session_token>; Secure; HttpOnly; SameSite=Lax; Path=/` (**no `Domain` set**, host-only on the current preview host; **no `Max-Age`/`Expires`**——the preview cookie is a **session cookie**, for the reason see the TTL row of §2.8 preview cookie semantics and issue #997) + `Location: <the absolute form of the original URL, with the preview_ticket parameter and fragment removed>`. The browser follows the redirect, then requests again carrying the preview cookie, hitting the second kind of credential.
7. **preview cookie passes (steady-state) → allow through**: `200` + the response header `X-Auth-User: <fde_name>` (passed through to the upstream by Traefik `authResponseHeaders`; a `public` allow-through also carries `X-Auth-User: <fde_name>`, taken from the allocation).

| Response | Meaning |
|---|---|
| `200` + `X-Auth-User` | the preview cookie is valid (or `public`), allow through to the upstream |
| `302` + `Set-Cookie` + `Location` | the ticket is valid, exchange for a preview cookie and jump back to a clean URL (the ticket disappears from the address bar) |
| `401` | ticket invalid / expired / malformed (`preview_ticket_invalid`/`preview_ticket_expired`) · the preview cookie invalid / expired (`preview_session_invalid`/`preview_session_expired`)——triggers the login redirect |
| `403` | no credential (`preview_ticket_required`) · authenticated but not authorized (exposure over-privilege, `forbidden`) / the port is released (`allocation_released`) / ticket true replay (already consumed and no active derived session, `preview_ticket_used`) · revoked (`preview_ticket_revoked`) · mismatch (`preview_ticket_mismatch`) / user disabled |
| `404` | no allocation corresponds to the hostname |

> ⚠ **Delivery scope (adjudicated in #250, 2026-10-11)**: of the three tiers in step 5 above, **only `private` is delivered**, and **there is simply no entry point that can change an allocation to any other tier**
> (the only write point in the whole repo = writes `private` hard-coded at account creation, `portalloc.js:101`; on the real machine all 20 live allocations are `private`).
> The decision logic of `org-visible` / `public` (including the `public` ticket-free short-circuit) **is kept but dormant**——the decision policy: **the preview is not shared externally**,
> the test environment should not become a long-term-accessible "quasi-production" entry point (it would be taken as production); person-to-person temporary sharing always goes through a §2.8 one-time ticket.
> To enable long-term openness, the one line of veto reason in `principles.md` §3 must first be overturned.

**CORS preflight is credential-free (#241)**: `OPTIONS` **and** carrying a non-empty `Access-Control-Request-Method` (a preflight as defined by the Fetch spec, which per the spec **carries no credentials**) → skip the credential and exposure decisions of steps 3/4/5 and treat it directly as allow-through (`200` + `X-Auth-User`, audit `details.grant_kind='preflight'`); Traefik then forwards the preflight to the upstream dev server, and the application replies with its own `Access-Control-Allow-*` (the platform does not answer on its behalf, nor does it stack a CORS middleware at the edge——the upstream already carries `Access-Control-Allow-Origin`, and stacking another layer would become the "multiple values" the browser rejects). Boundary (fail-closed does not widen): steps 1/2 stay as before (an unknown host is still `404`, released is still `403 allocation_released`); a bare `OPTIONS` without `Access-Control-Request-Method` is still `403 preview_ticket_required`; a preflight has no subject, so it does **not** trigger the `allocated→active` upgrade (the upgrade semantics remain "first credential allow-through"; the real request right after still triggers it).

**The deny response must carry CORS headers (#241)**: the deny branch (401/403/404 in the table above), **while keeping the original status code and the §1.1 error envelope**, additionally carries `Access-Control-Allow-Origin: <echo of the request Origin>` + `Access-Control-Allow-Credentials: true` + `Vary: Origin`. When absent, the browser only reports `No 'Access-Control-Allow-Origin' header is present`, disguising "a preview ticket is required" as "the application's CORS is misconfigured". In the terms of: credentials are carried, so **echo rather than `*`**; only `scheme://host[:port]` (including IPv6 literals) or the literal `null` is accepted; an `Origin` that is invalid / multi-valued / contains CR-LF is never echoed (to prevent response-header injection); with no `Origin` no CORS header is manufactured (the response body bytes of non-browser calls such as curl stay unchanged). This echo happens in portal ([measured]: Traefik v3.7.13 passes the auth subresponse's status code / response body / response headers through to the client).

The failure response body uniformly uses the §1.1 error envelope (`code` per each branch above; Traefik triggers the login redirect on 401 and returns 4xx/5xx verbatim; a missing `X-Auth-User` means no allow-through).

Every decision (whether it passes or not, whether ticket/session/public/preflight) writes `audit_log` (`action='auth.forward_auth'`, `actor_id` = the credential's **subject** `user_id` (`NULL` for `public`/no-credential/preflight), `target` = hostname, `details` = {uri, method, exposure, result, grant_kind, subject_id, issuer_id}; `grant_kind` ∈ `ticket`/`session`/`public`/`preflight` (#241))——"who looked at which port, when" (principle two). **`details` must not record the ticket / cookie plaintext** (only `grant_id` and the first 8 characters of the token hash). **A forwardAuth failure (portal 5xx / connection failure / timeout) → deny-all on the Traefik side** (reject by default, never allow through; a basic-auth fallback may be layered on, spec §6.2 / topology.md §5.2).

### 2.8 `POST /api/ports/:id/preview-ticket` + preview ticket / preview cookie semantics

#### Issuance (`POST /api/ports/:id/preview-ticket`)

Browser API, requires a valid session cookie (§2.5). Used by "open the preview from the portal": after the portal verifies the current user's visibility of that allocation, it issues a one-time ticket and returns the preview URL carrying the ticket.

> Path parameter `:id` = `port_allocations.id` (UUID). Its **read side** is `GET /api/me/ports` in §4.7a and
> `GET /api/admin/fdes/:fdeName/ports` (the missing route added back by #246 delivery ②; before that there was no API listing ports at all,
> issuing tickets could only be done by a human querying the database).

Request: no body (empty JSON `{}`).

Response `201`:

```json
{
  "ticket": "pt_<random 256-bit base64url>",
  "url": "https://alice-p-8001.fde.erix.vip?preview_ticket=pt_…",
  "expires_in": 60
}
```

| Field | Description |
|---|---|
| `ticket` | a one-time, short-TTL opaque token; usable exactly once, and only via `?preview_ticket=` |
| `url` | **the preview's fully-qualified domain** (`<fde>-p-<portLabel>.<BASE_DOMAIN>`, fde-platform §8.5; after #246 the port segment is a 5-digit number from the number pool, **not** a fixed `40XX`) + `?preview_ticket=`, the front end **navigates to it directly / uses it as the iframe src** and must not assemble it itself (spec §8-4). scheme/port are derived from the **public entrypoint** (#57: dev `http://…:8090`, production https with the default port not put in the URL; implementation `projects.previewUrl(hostname, { publicBaseUrl: portalPublicBaseUrl })`) |
| `expires_in` | TTL in seconds (**60s ⚠️ awaiting the decision-maker's confirmation**) |

Issuance rules:
- The current user's visibility of that allocation must hold: `private` → owner **or admin** only (admin is an exception, writes an audit entry + an alert); `org-visible` → any authenticated user; `public` → truly public and credential-free (**not granted by default, only admin may enable it**)——on the issuance side too, only admin may issue a bootstrap ticket for a `public` allocation. If it does not hold → `404 not_found` (another's resource does not leak its existence, §1.2).
- the allocation must have `state ∈ {allocated,active}`; an already `released` one is treated as nonexistent → `404`.
- **Each preview host issues its own ticket** (#240: opening one FDE account yields a whole block of allocations; #246 delivery ① replaced the port source with
  **the smallest unoccupied aligned block in the global number pool `22000–29999`** (10 per segment by default, the admin may change it), so **which exact numbers
  are involved is only decided at runtime**, and this document does not hard-code a port range——the only source of truth is `~/.erix/ports.json` and that FDE's allocation rows):
  the ticket and the derived preview cookie are both **bound to one allocation / one host**——`preview_grants.allocation_id` points only to
  the row that existed when the ticket was issued, and `__Host-fde_preview` is a host-only cookie (end of this section), so a credential obtained on `…-p-22000.…`
  **will not** let `…-p-22001.…` pass credential-free: every domain in a block must be ticketed one by one and seeded with a cookie one by one——**the batch endpoint delivered by #247**
  (§4.7a `POST /api/me/ports/batch-tickets`) folds "ticket them one by one" into **N tickets issued in one request**, and each ticket is still per-host;
  `forwardAuth` step 1 looks up `port_allocations` exactly by the request's hostname (§2.7); change the host and that ticket is not found.
  The reverse also holds: **a ticket issued for one allocation will not point it at another host** (`url` is generated from that allocation's own
  `hostname`, spec §8-4: the front end must not assemble it itself).
- the portal generates a random token and stores it only in `preview_grants` (`kind='ticket'`, `token_hash=sha256(ticket)`, **`issuer_id` = the currently logged-in user (the issuer)**, `user_id` = **the subject (the identity granted access: an ordinary FDE signing for itself = issuer = subject; an admin signing for someone else's `private` allocation = subject is the admin)**, `allocation_id`, `expires_at=now+60s`, `created_ip/created_ua`). **The ticket plaintext is not stored** (in the same terms as `login_sessions.token_hash`).

#### Ticket semantics (`preview_grants.kind='ticket'`)

| Item | Value / semantics |
|---|---|
| Signing / storage | **an opaque random token + a server-side hash lookup** (`sha256`); **stateful** was chosen over "stateless HMAC signing"——one-time (single-use) and revocation must be backed by server-side state, a purely signed ticket cannot reliably "expire after one use" or "be explicitly revoked" |
| TTL | **60s ⚠️ awaiting the decision-maker's confirmation** (covers the gap of a human click / the iframe's first frame, without being long enough to allow long-term replay) |
| One-time (crash-safe) | the first validation consumes the ticket + derives the session + records the `ticket→session` association **in the same DB transaction** (§2.7 step 6); after a lost response **the same ticket replays safely** (returns the same bootstrap result, produces no second session token); only when it is already consumed and the derived session is already `revoked`/`expired` does it return `403 preview_ticket_used` |
| Revocation | `state='active' → 'revoked'` (setting `revoked_at` in the same transaction) takes effect immediately; **when the user logs out, the unused tickets issued by this session are revoked along the `login_session_id` lineage (#429, mandatory not optional, see §2.4)**; admin revocation / allocation release take their own paths (the table below and §2.9.3) |
| Coupling with allocation release | when an allocation goes `state → released` (project deletion / run end / reaper / offboarding / the admin moves the block), **in the same transaction** every credential on that allocation that is **still `state='active'`** is set to `state='revoked'` (writing `revoked_at` in the same transaction); `used`/`expired`/`revoked` are **never touched** (in the terms of "the revoke-grant terms" below); and forwardAuth step 2 always re-checks the allocation `state`, double insurance |
| Lineage column `login_session_id` (#429, migration `0025`) | the **login session** that issued the credential (`→ login_sessions.id`, `ON DELETE SET NULL`, **nullable, never backfilled**): the ticket row writes it at issuance, the session row **inherits** the ticket's value when forwardAuth exchanges it. Logout revocation matches on this column (§2.4); missing lineage (pre-existing rows / issuance without session context) = logout cannot rescue it, it relies on its own TTL expiring |

#### Preview cookie semantics (`preview_grants.kind='session'`)

| Item | Value / semantics |
|---|---|
| Generation | after the ticket passes its first validation, forwardAuth consumes the ticket **in the same transaction** and **deterministically derives** the session token (`HMAC-SHA256(session_signing_key, "preview-session:" + ticket)`, the plaintext is not stored), stores it in `preview_grants` (`kind='session'`, recording `parent_ticket_id`), and delivers `Set-Cookie` with `302` (§2.7 step 6) |
| Name / attributes | `__Host-fde_preview`; `Secure`/`HttpOnly`/`SameSite=Lax`/`Path=/`, **no `Domain` set (host-only on the current preview host)**; during development over plain HTTP, drop the `__Host-` prefix and turn off `Secure` in the same way as §2.5; **no `Max-Age`/`Expires`** (a session cookie, #997——`Max-Age` only lands on the bootstrap hop, and once it lands it becomes an absolute clock) |
| TTL | when it stops working is **decided only by the server-side `preview_grants.expires_at`**: by default it **expires after 15 minutes with no request** (`preview.session_ttl_seconds`, hot-reloadable), and every forwardAuth allow-through refreshes `expires_at`/`last_seen_at` ⇒ the semantics are **idle**: it only expires once the TTL is fully elapsed. ⚠️ **#997**: the cookie itself **carries no `Max-Age`**——a Traefik allow-through (2xx) does not pass through the `Set-Cookie` of the authentication response ([measured] on the dev stack: only 3xx/4xx are passed through verbatim), so a `Max-Age` that lands becomes "an absolute clock counting from the moment of the click", the opposite of the "rolling" promise. **The 15-minute number is unchanged and still marked ⚠️ awaiting the decision-maker's confirmation** |
| Absolute ceiling | **none**. `preview_grants` only has `expires_at` (`docs/data/schema.sql`), and every forwardAuth allow-through refreshes it to `now()+TTL` ⇒ as long as the gap between two requests is shorter than TTL, one credential can keep being renewed until an explicit logout (lineage), `disabled` / allocation `released` reclaims it. ⚠️ **The #998 trade-off**: before the change the cookie carried `Max-Age`, so the browser side accidentally had an upper bound of "an absolute TTL counting from the click" (but it never renewed anyway, and it could not govern the grants inside the database either); making it a session cookie removed that accidental upper bound. **This is deliberate product semantics, not a to-do**: the criterion for a preview session is "is someone using it", and while someone is using it it keeps being renewed. Reclamation relies on **logout lineage** (`login_session_id`, the half #429 already delivered), `users.status='disabled'`, allocation `released`, the three revocation paths, and **not on an absolute ceiling**; the `Max-Age` that `#998` removed was never a reliable absolute ceiling either (it only lands on the bootstrap hop, is never refreshed afterwards, and does not govern the grants inside the database). Adding an absolute ceiling would need a new column + a migration, and currently there is no party asking for it |
| Revocation | `revoked_at` set / TTL expired / allocation `released` / user `disabled` / **logout of the issuing session (#429, along the `login_session_id` lineage, see §2.4)** all invalidate it (the first three are re-checked by forwardAuth on every request; logout revocation is a write-side reclaim, forwardAuth only sees `state='revoked'`) |
| Upstream visibility | **neither the preview cookie nor the portal session cookie ever reaches the preview upstream**: both are host-only and are only sent on their own host; the Traefik `strip-cookie` middleware deletes `Cookie` after the allow-through (fde-platform §6.4)——the request headers the upstream dev server receives contain **no `Cookie`** |

#### Revoke-grant terms (`state → revoked`, issue #252)

Three write entrypoints share one and the same UPDATE shape (the `release-network-routes` of
`portal/src/offboarding.js`, the `moveFdePreviewBlock` of `portal/src/portalloc.js`, the user-disabling path of
`portal/src/admin.js`); logout revocation (#429, the CTE of `auth.js revokeSession`) is the fourth write entrypoint——
**the matched column becomes the `login_session_id` lineage**, but the SET shape and the predicate terms (only revoke `active`, write `revoked_at` via `COALESCE`) are verbatim the same as below:

```sql
UPDATE preview_grants SET state = 'revoked', revoked_at = COALESCE(revoked_at, now())
 WHERE allocation_id = ANY($1::uuid[]) AND state = 'active'      -- only revoke active
```

| Point | Terms | Why |
|---|---|---|
| Which states get revoked | **only `state='active'`** | forwardAuth only accepts `state='active'` (§2.7 step 2) ⇒ only that one is still granting access |
| Why `used` is not revoked | kept as is, `used_at` is not even touched | a consumed ticket is **a historical fact** and by itself no longer grants access; what is still alive is the `session` it derived (`parent_ticket_id` points to it), and that session is active and is revoked separately in the same batch. Forcing `used` into `revoked` hits the baseline's bidirectional CHECK `(state = 'used') = (used_at IS NOT NULL)` (= `preview_grants_check3`, on a real machine that is a 500); "setting `used_at = NULL` in passing" does pass the CHECK, yet it erases the audit fact of "when and by whom this ticket was consumed" (**tampering with history**, forbidden) |
| `expired` / `revoked` | untouched | they no longer grant access and are cleaned up by the reaper (this section's reaper semantics) |
| Idempotency | revoking **0 rows also counts as success**, and the statement is **sent unconditionally** | offboarding's revocation **must not** hang on "this run really released rows": on a retry path this FDE's allocations were long ago `released` ⇒ the guard is false ⇒ the whole revocation is **silently skipped** (a real machine was left with 21 residue rows while the step was recorded as `done` with an empty `last_error`). Therefore the id set takes **all** of this FDE's allocations (including ones already `released` in the past), and the two counts are written to the log separately |
| Pre-existing residue | one-off, by the migration `deploy/migrations/0020-preview-grant-revoke-repair.sql`, revoking the credentials still `active` on already released allocations; `used` rows are kept under the same terms | the baseline is frozen (sha256) ⇒ data repair only goes through incremental migrations; the migration is replayable (the second run changes zero rows), and **touches no constraint** |
| Regression protection | the fakes of `portal/test/preview-ports.test.js` and `portal/test/offboarding.test.js` simulate the baseline CHECK of `preview_grants` **one by one under the same names** (including the bidirectional `used ⇔ used_at`), a violation ⇒ a **statement-level** throw of `23514` (the rules live in `portal/test/preview-grant-checks.js`) | the old fake only simulated `revoked ⇔ revoked_at` ⇒ this class of bug was **structurally impossible** to catch in unit tests (the root cause of #252 surviving to a real machine) |

> The DDL has landed (schema.sql §4 / model.md §1.21): the `preview_grants` table (`token_hash UNIQUE`, `kind ∈ {ticket,session}`, `state ∈ {active,used,revoked,expired}`, `user_id`→`users` (the subject), `issuer_id`→`users` (the ticket's issuer; for a session it is system-derived and nullable), `allocation_id`→`port_allocations`, `parent_ticket_id`→`preview_grants.id` (the ticket→session association, nullable), `expires_at`, `used_at`, `revoked_at`, `last_seen_at`, `created_at`, `created_ip`, `created_ua`), plus a reaper that periodically cleans up expired rows.
>
> **DDL/contract (B3/B4/B11)**: `issuer_id` (the ticket's issuer; for a session it is system-derived and nullable) and `parent_ticket_id` (the ticket→session association, nullable) have landed in `preview_grants`; `user_id` semantics = **the subject (the identity granted access)**. reaper semantics: `active` and `expires_at <= now()` → `state='expired'` (lazy marking); allocation release / explicit revocation → `state='revoked'` (writing `revoked_at` in the same transaction); ticket consumption → `state='used'` (writing `used_at` in the same transaction). **Every credential query explicitly carries `state='active'`** (B11).
>
> **URL ticket redaction (B3)**: `preview_ticket` is a credential in the URL and must be redacted——① **audit**: `audit_log.details` records only `grant_kind='ticket'` + `grant_id` + the token hash prefix, **not the ticket plaintext**; ② **access log**: Traefik's raw access log **redacts / does not record** the `preview_ticket` query parameter of `*.fde.<base>` (accessLog fields excludes the query, or the reconciler does not record the query string for `*.fde.<base>`); ③ **browser history / the address bar**: step 6's `302 Location` strips `preview_ticket`, so the address bar / history keep no ticket; ④ **Referer**: preview responses uniformly send **`Referrer-Policy: no-referrer`** (fde-platform §6.3), so the ticket URL never leaks to subresources / external links via Referer.

### 2.9 P1 local account lifecycle (bootstrap / creating the 2nd FDE / disable & restore / password and TOTP)

> Principle alignment (principles §4 Q3 leans (a)): P1 local accounts are **only break-glass + bootstrap**, and few in number (1~2 admins, FDEs as onboarding requires), so **no public user-management API is opened**; it goes through a **portal-side CLI** instead (running inside the portal container, going through portal as the sole DB writer + audit), so that P1 does not expose the account-management surface to the browser attack surface. After OIDC is integrated (P2), day-to-day accounts use JIT provisioning; the CLI in this section is still kept as the break-glass channel.

#### 2.9.1 The first admin (bootstrap)

```
docker compose exec portal station-portal bootstrap-admin \
  --login <login> --display-name <name> [--email <email>] [--fde-name <name>]
```

- Migrates the DB first, then runs; the command is idempotent: when `users` already has an active admin it refuses by default and says so, and only `--allow-extra` may add a 2nd one (spec §7.1: 1~2 local admins).
- Creates the `users` row (`role='admin'`, `auth_source='local'`, `status='active'`, `fde_name` defaults to NULL), generates a random initial passphrase → hashed with argon2id into `password_hash`, generates a TOTP seed → into `totp_secret`.
- **Output**: a one-time `otpauth://totp/…` URI + a QR code (terminal) + the initial passphrase; changing the passphrase immediately after the first login is **mandatory** (portal marks `password_hash` with `must_change` or the equivalent, see §2.9.4). The TOTP seed is handed out only once, here, and is never shown again.
- Writes `audit_log` at every step (`auth.bootstrap_admin`).

**SQL fallback** (a recovery path only when portal cannot start, ⚠️ dangerous): `INSERT` a `users` row directly — you must generate `password_hash` with the same argon2id parameters as portal and encode `totp_secret` correctly in base32; this path bypasses audit and the hash-consistency check, **so it is discard-after-use and the audit must be filled in afterwards**.

#### 2.9.2 The second and subsequent FDE users (P1 uses the CLI)

```
docker compose exec portal station-portal user create \
  --login <login> --role fde --fde-name <name> [--display-name ...] [--email ...]
```

- Creates the `users` row (`role='fde'`, `auth_source='local'`, `status='active'`, `fde_name=<name>`, `fde_name` is globally unique); generates the initial passphrase + a TOTP seed, output as above.
- **Creates only the account, not the container**: the container's subnet/network/port/template is triggered by the onboarding workflow (spec §7.2) as **a separate admin action** (H-B D-1/D-6/D-10). Needing a second FDE user in P1 = create the account with this command first, then run onboarding.
- Writes `audit_log` at every step (`user.create`).

> Choice note (⚠️ already written as fixed per the principles §4 lean, for the decision-maker's confirmation): P1 **adds no public user-management endpoint** (`POST /api/users` etc.), to keep high-sensitivity operations such as "create an account + hand out the TOTP seed" out of the browser attack surface; once P2 integrates OIDC the IdP takes on provisioning, and the local CLI is only break-glass. If the decision-maker requires "the admin creates the second FDE in the UI", add `POST /api/users` (admin-only) + review the TOTP hand-out channel — not done in this iteration.

#### 2.9.3 Disable / restore

```
station-portal user disable --login <login> [--reason "..."]
station-portal user enable  --login <login>
```

- `disable`: `users.status → disabled` + `disabled_at=now()`; **in the same transaction** revoke all of that user's `login_sessions` (`revoked_at`), `preview_grants` (**only revoke the credentials with `state='active'`** — `used` is a historical fact and is left as it is, see §2.8's revoke-grant terms / #252) and `api_tokens`. After this, login (§2.2), forwardAuth (§2.7 step 5 `users.status='disabled'`) and internal attribution are all refused. **Container stop / runner token / LLM virtual key revocation belong to offboarding (spec §7.3) and are a separate command**, not part of this one.
- `enable`: `status → active`, clear `disabled_at`; **there is no automatic restore path** (model.md §1.1 state machine). After restoring, the user must log in again and re-issue preview tickets.
- Audit: `user.disable` / `user.enable` (actor = the admin who ran it).

#### 2.9.4 Password / TOTP policy

| Item | Policy |
|---|---|
| Passphrase hash | **argon2id**; parameters (⚠️ awaiting the decision-maker's confirmation, leaning OWASP 2026): `m=19 MiB, t=2, p=1`; local accounts and OIDC accounts are separate (OIDC has no `password_hash`) |
| Passphrase strength | minimum length **12** (⚠️ awaiting the decision-maker's confirmation; **not implemented today**, `validatePassword` only checks "non-empty + ≤ upper limit", this ticket does not introduce a minimum length — see §2.6a); no complex composition rules; self-service password change requires **the new passphrase must not equal the current one** (§2.6a) |
| Forced password change on first login (#255, ticket `feat-261013-03`) | **implemented**: `users.must_change_password` (migration `0021`, `NOT NULL DEFAULT false`) + the restricted-session gate (§2.11a) + the exit `POST /api/me/password` (§2.6a). Only two **set-on-behalf** paths set it to `true`: `admin.createUser` (**both branches set it**: creating new and reactivating a disabled row of the same login) and `admin.resetUserPassword`; **`cli.js bootstrap-admin` deliberately does not set it** (the passphrase it prints is the very one the person sees for the first time, so demanding a change on top of it is spinning in place, and it would lock dev/CI bootstrap accounts into the change-password screen — the reason for the asymmetry is written in the code comments and pinned by tests). Existing rows are not backfilled (they take `DEFAULT false`) ⇒ upgrading does not lock everyone in a deployed environment out |
| Passphrase reset | Admin side `POST /api/admin/users/:id/reset-password` (§12): sets `must_change_password=true` and **revokes all of that user's sessions** (to keep old sessions from being reused); the CLI `station-portal user set-password --login <login>` (run locally by an admin) is under the same terms. **Self-service** password change goes through §2.6a (keeps the current session, revokes only the other sessions). **A forgotten passphrase** has, since issue #1034, **also gone through public-API self-service** (§2.3c email code, callable with zero sessions): the difference from §12 lies in the flag and the caller — **an admin setting it on someone's behalf ⇒ `must_change_password=true`** (forces the user to change it once more), **the person setting it themselves with the code ⇒ `false`** (forcing another change right after a reset would be hassle); sessions are **revoked in full** on both sides. **Since issue #1087 all three passphrase-change paths are under the same terms**: admin reset and the person's own change also bump `users.auth_epoch` and invalidate the unconsumed `login_pending` (previously only self-service reset bumped ⇒ after an admin reset a stolen account, that unfinished pending in the attacker's hands could still be exchanged for a session); the person's own change additionally re-signs **the current session** under the new epoch (§2.6a). `actor_id` differs naturally (admin vs the person), so the two paths are distinguishable in the audit |
| TOTP | **mandatory** (spec §7.1; not true today for accounts with no TOTP enrolled, see the note below): RFC 6238 `SHA-1 / 6 digits / 30s`, verification window ±1 step + single-code anti-replay (the same code is accepted only once within the same 30s window); the seed is base32, handed out only at bootstrap/`user create` |
| TOTP reset | `station-portal user reset-totp --login <login>`: regenerates the seed and prints the otpauth URI/QR code; **forces that user through two-factor login again** |
| Rate limiting | Login brute force and consecutive TOTP failures go through §2.2/§2.3's `429 rate_limited` (`Retry-After`) |

> **Passphrase-hash implementation note (P1 skeleton)**: ⚠️ the P1 skeleton implementation temporarily uses Node's built-in `crypto.scrypt` (no new dependency); argon2id's parameters themselves still await the decision-maker's confirmation, and the switch migrates smoothly via self-describing hashes (`algo$…$salt$hash`), rehashing the old format automatically on successful login.
>
> **TOTP enforcement scope (current state, issue #50)**: a local account with no TOTP enrolled (`totp_secret` is NULL or an empty string) **goes passphrase-straight-to-session on login**, with no mandatory second factor (user decision 2026-09-22, implementation d605015); accounts created through the CLI (§2.9.1/§2.9.2) and through `reset-totp` (above) always get a seed, so those accounts are still mandatory two-step. The "**mandatory**" in the table is the design goal of spec §7.1; the current state follows this note (see §2.1 for details).
>
> ⚠️ awaiting the decision-maker's confirmation: whether TOTP itself is kept **mandatory** (spec §7.1 already writes "mandatory TOTP"; treated as decided here, only the algorithm parameters stay to be confirmed; **current state**: accounts with no TOTP enrolled already go passphrase-straight, so "mandatory" holds only for accounts that have TOTP enrolled, see the note above); whether the admin count ceiling is tightened to 1.

### 2.10 The authorization matrix (P1)

Four kinds of subjects: `admin` (the local break-glass admin), `ordinary FDE` (their own resources), `same-tenant authenticated` (a viewer of `org-visible`), `public` (unauthenticated / a `public` viewer). Resource ownership is filtered by "the currently logged-in user" by default; someone else's resources are uniformly `404` (§1.2).

| Subject | Their own projects | Their own sessions/runs | Their own approvals (**not delivered**, §4.8) | Preview access (exposure) | User management / global |
|---|---|---|---|---|---|
| `admin` | read/write/delete; from the ops view may **read all FDE projects** (every read of someone else's resource writes audit + an alert) | read/write/stop; from the ops view may read all sessions/runs | decides their own approval requests; from the ops view may read all approval requests | may issue a ticket for any allocation (including someone else's `private`; `issuer_id`=admin, subject `user_id`=admin, forwardAuth passes it by subject + **the admin exception** and writes audit) and may turn on `public` | create/disable/restore users, reset passphrase/TOTP, revoke sessions/tickets, offboarding (§2.9) |
| `ordinary FDE` | only their own projects (others → `404`) | only their own session/run | only their own approval requests (others → `404`) | their own `private` + any `org-visible` + `public`; **may not turn on `public`** (`403 forbidden`, §4.7) | none |
| `same-tenant authenticated` | ✗ (`404`) | ✗ (`404`) | ✗ (`404`) | preview of `org-visible` allocations only (the ticket is bound to their `user_id`) | none |
| `public` (unauthenticated) | ✗ (`401`/`404`) | ✗ | ✗ | preview of `public` allocations only (no credential, audit `actor_id=NULL`) | none |

> Terms supplement: previewing `org-visible`/`public` still goes through portal (§2.8 issues the ticket / direct redirect), and forwardAuth re-queries `users.status` and the allocation `state` on every request (§2.7); "same-tenant visible" is only a loosening of exposure, it does not mean someone else's project/session/run data may be read.
>
> **LLM quota/usage (#808)**: an ordinary FDE may read **their own** quota/usage via `/api/me/llm-quota`, `/api/me/llm-usage` (§2.14 / §2.15); **not anyone else's** — these two endpoints **always** take `session.user.fde_name` and have **no `fde_name` parameter surface**, so structurally you cannot look at someone else's bill. Reading **someone else's** quota/usage still goes through admin-only §4.10.
>
> **The ticket's `issuer_id` and the subject `user_id` (B4, consistent across the three places)**: issuance (§2.8) records both — `issuer_id` = who signed it (the logged-in user), `user_id` = the subject (the identity granted access); forwardAuth's `private` check (§2.7 step 5) uses **the subject** + **the admin exception**; the audit (§2.7) records `subject_id`/`issuer_id` together. An ordinary FDE self-signing = issuer = subject = owner; an admin signing someone else's private on their behalf = issuer = subject = admin.

### 2.11 Cross-site request protection (#234, ticket `feat-261013-01`)

**Threat model**: the session cookie is a host-only session cookie + `SameSite=Lax` (§2.5). Lax only blocks the half about "cross-site subresources/XHR carrying the cookie"; the login endpoint needs no cookie at all before it hands one out, so a single `POST /api/auth/login` can seed the user into the attacker's session (login CSRF). This deployment also sits behind Traefik with several entries (the umbrella-domain entry and the host tailnet IP entry, values in the cold layer), and the cookie itself does not distinguish the initiator. Hence one further server-side defense line that **does not read the cookie and does not rely on any configuration item**, and every rejection is written to the audit log (observability).

**Where it lands**: `portal/src/http.js` has the pure function `checkSameOrigin({method, originHeader, secFetchSiteHeader, hostHeader, forwardedHostHeader})` + the exemption wrapper `csrfGateFor(req, pathname)`, executed inside `routeApi` in one place, **before dispatching to any handler** (so a rejection always happens before any side effect; the 307 compatibility redirect of `POST /api/login` also sits after this defense line). Test: `portal/test/csrf-origin.test.js`.

**Scope of action**: only the write methods `POST / PUT / PATCH / DELETE` take part in the check (the method name is case-insensitive); `GET / HEAD / OPTIONS` are always let through —— the SSE `GET /api/sessions/:id/events` (§5) and the 302 exchange of a preview ticket (§2.7/§2.8) are both GET and must not be interrupted.

**Exempt endpoints** (no CSRF meaning, they do not enter the defense line):

| Endpoint | Why it is exempt |
|---|---|
| `/api/internal/*` | container → portal (§9), authenticated by a per-container token, **carries no cookie**, and an attacker's page cannot forge the Bearer token |
| `/api/forward-auth` | the Traefik callback (§2.7), whose `Origin` is the origin of **the proxied preview page** and is naturally not equal to the portal host; without the exemption every credentialed preview request would be killed by mistake |

**The criteria** (in order, whichever hits first settles it):

| # | Condition | Result |
|---|---|---|
| a | `Sec-Fetch-Site` is `cross-site` or `cross-origin` | **reject** (fail-closed takes priority: even if `Origin` is missing, even if the user looks same-origin). Look at SFS first, then at Origin: it comes from the browser and the page cannot forge it, while Origin can be rewritten by an intervening proxy. `cross-origin` **is not a normative value of SFS** (the only legal ones are the four: `same-origin` / `same-site` / `cross-site` / `none`), so here we **defensively accept one more**: accepting one value that does not exist leaks nothing, the direction stays fail-closed |
| b | `Sec-Fetch-Site` is `same-origin` | **let through** (truly same-origin, even if Origin is missing or malformed —— some browsers / privacy modes do not send Origin on same-origin XHR). **`same-site` is not in this criterion** (review rework, the reason is below) |
| c | otherwise, if there is an `Origin` | parse out the **authority (`host[:port]`)** and compare it with "the authority of the request itself": **`X-Forwarded-Host` takes priority** (this deployment runs Traefik with `trustForwardHeader: false`, which overwrites it with the real connection), and `Host` if there is none. equal ⇒ let through, not equal ⇒ reject. **`same-site` lands exactly in this criterion** |
| d | neither is present | **let through** (curl / CLI / scripts inside containers; otherwise every existing e2e run and ops script would break). An unknown value of `Sec-Fetch-Site` (such as `none`) is not a conclusion and processing continues into c/d; `same-site` with `Origin` missing also gets here ⇒ let through |

**Why `same-site` cannot be let through directly (review rework, 2026-10-13)**: the normative meaning of `same-site` is "**same registrable domain, different origin**", and this site **as a whole sits under one and the same registrable domain `erix.vip`**: portal is at `station.fde.erix.vip`, the FDE preview at `alice-p-22000.fde.erix.vip`. So for an XHR sent from a preview host the browser's `Sec-Fetch-Site` is exactly `same-site`; and the session cookie is **host-only + `SameSite=Lax`** (§2.5), and `SameSite` also judges by the registrable domain ⇒ **the cookie is carried along all the same** (Lax does not block same-site), CORS only stops it from reading the response, **the write side effect has already happened** = CSRF in the textbook sense. With the old criterion (`same-site` let through directly) this defense line would fail outright in **the most realistic scenario on this site** (an app written by an agent and running on any FDE preview host, POSTing to the portal API), never even reaching the Origin comparison. The current terms: `same-site` always falls to criterion c (same registrable domain but different origin ⇒ not equal ⇒ reject `origin_mismatch`); `same-site` with Origin missing ⇒ falls to d and is let through (the same as the old terms, **no new strictness is invented**). Regression gate: `portal/test/csrf-origin.test.js`.

**Normalization**: lowercase, strip surrounding whitespace, strip the default port **when it equals that scheme** (`http:80` / `https:443`); **non-default ports must be kept** (the live dev stack is exactly two entries that carry ports (the umbrella-domain entry and the host tailnet IP entry, values in the cold layer), and dropping the port would mean treating 8090 and 80 as the same origin). The same-origin baseline is derived from the request's own Host ⇒ **zero new configuration items**, and the two entries each stand on their own naturally (neither one acts as the other's baseline).

**Compare only the authority, not the scheme (a contract point, the reason is written into the code comments)**: this deployment is in a transition period where http (the dev entry, values in the cold layer) and https coexist, and TLS is often terminated at the edge in front of portal, so the scheme of `X-Forwarded-Proto` and the scheme of Origin are not always shaped the same; letting the scheme take part in the decision would kill "the http and https faces of one and the same site" as cross-site. What CSRF has to defend against is **another site** sending write requests with this site's cookie, and same-site-different-scheme does not constitute that threat, so the scheme is only used in the default-port normalization of the table above.

**Malformed is always rejected (never "treat a parse failure as same-origin")**: an `Origin` that cannot be parsed / carries multiple values (a repeated header joined by Node into `a, b`) / contains whitespace or tabs or CR-LF / carries a path (in the terms of the CORS shape of #241) / the opaque `null` ⇒ reject; there is an `Origin` but the request's own authority is missing or invalid (no Host, multiple XFH values, carries a scheme) ⇒ also reject. Multiple values of `Sec-Fetch-Site` are likewise expanded by token: **if a cross-site token ever appears, it counts as cross-site** (a same-site token cannot wash it white, fail-closed).

**The deny response**: `403` + the new error code `cross_origin_forbidden` (`retryable=false`, `details={origin, sec_fetch_site, method}`, **the cookie is not included**), and the response carries that set of CORS deny headers of #241 (`corsDenyHeaders(origin)`, §1.2) —— otherwise the browser only reports `No 'Access-Control-Allow-Origin'` and never sees the real reason; with no Origin / a malformed Origin nothing is echoed back (to keep response-header injection out), and the status code does not change.

**Audit**: every rejection writes one `auth.csrf_denied` row, `actor_id=NULL`, `target=` is only the path (F2: every query is stripped, in the terms of §2.7), and `details` is the same `details` as the one in the error envelope. `.catch(()=>{})`: a failed audit write must not affect the response.

> ⚠ **A semantics change (callers need to know; this ticket only goes as far as a source-level determination, and real-browser acceptance runs separately)**: a caller that used `fetch(portal API, {credentials:'include'})` **from inside a page on a preview host** is rejected by this defense line. The full chain (the terms after the review rework): the preview host and portal are **on the same registrable domain but on a different origin** ⇒ the browser gives `Sec-Fetch-Site: same-site`, and the host-only + `SameSite=Lax` cookie **is still sent along with the request** (Lax judges by the registrable domain and does not block same-site), so this is real CSRF rather than "CORS simply cannot read it back" ⇒ the defense line rejects it at criterion **c** (the Origin authority comparison) (rejecting only after the write side effect has already happened = without this layer nothing would stop it). Only when **the registrable domain really differs** (such as `https://evil.example`) does criterion a get hit. The terms: a preview app **should never have called the portal API in the first place** (#212/#263: on a preview host the portal cookie is stripped by the edge, **the read path has long been broken**), so this is not a regression. To read platform data, go through portal's own pages/routes, or have the platform side hand it down.
>
> Residual risks (not part of this ticket): ① the priority given to `X-Forwarded-Host` means a client that **bypasses Traefik and connects straight to the portal port** can pick its own XFH to make up same-origin (a direct connection is only possible from inside the docker network, which does not stack with the CSRF premise that "the attacker must be able to induce the user's browser to send the request"); ② the defense line only guards cross-site write requests and **does not replace** SameSite and the login rate limit; ③ CSRF on an http entry is still bound by "a cleartext channel can be MITM'd directly", and letting the scheme take no part in the decision neither weakens nor strengthens that (§2.5).


### 2.11a The restricted-session gate (#255, ticket `feat-261013-03`: forced password change on first login)

**What it is meant to fix**: an account opened by the administrator and a reset passphrase are both **set on someone's behalf** —— that passphrase is generated by an admin and handed over by an admin, and anyone in between (the handover channel, the chat log, the ticket) may have seen it. Before this, typing it into the login box was enough to use **all of** the platform with it, and "please change the passphrase after your first login" was only a wish in the contract (the old row of §2.9.4). This gate turns it into a mechanism: **this passphrase has not been through the person's own hands yet ⇒ apart from changing it, there is nowhere to go**.

**The criterion**: the session is valid (`login_sessions` neither revoked nor expired, `users.status='active'`) and `users.must_change_password = true` ⇒ that session is **restricted**. Being restricted only changes "which `/api/*` it may touch"; it does not change the identity, does not revoke the session and does not affect the preview (see the last entry of the allow-through list).

**Where it lands**: `portal/src/http.js` has the constant `RESTRICTED_SESSION_ALLOWLIST` + the pure criterion `restrictedSessionAllows(method, pathname)`, executed inside `routeApi` **right after the #234 CSRF gate and before dispatching to any handler** (the same layer as #234 ⇒ a rejection always happens before any side effect). **The two gates do not share an exemption table**: #234 looks at "does this request have any CSRF meaning", this list looks at "is it needed before the password change", it just happens that a few entries overlap. Test: stage ③ of `portal/test/must-change-password.test.js`.

**The allow-through list** (one-to-one with the code constant, every entry carries a `reason` in the code; the test cases pin it entry by entry: "not one required item may be missing"):

| Method + path | Why it must be let through |
|---|---|
| `GET /api/me` | the only data source of a restricted session: the front end relies on it to get "who am I + why I was bounced to change the password" (`must_change_password` of §2.6). Blocking it = the SPA sees nothing but a field of 403 and does not know where to send the user |
| `POST /api/me/password` (**not restricted to one method**)| the **only way out** of the restricted state (§2.6a), and blocking it is a deadlock. The whole path is let through without picking a method: a non-`POST` should be answered `405` by the route itself and must not be rewritten by the gate into 403 —— 403 would make the front end think that "even the way out of changing the password is locked" |
| `POST /api/auth/logout` | logging out is always reachable: someone who does not want to change the password can at least switch accounts or leave; blocking it would pin a person into a session they cannot get out of |
| `POST /api/auth/login`, `POST /api/auth/login/totp`, `POST /api/auth/login/email-code`, `POST /api/auth/login/email-code/resend` | the three second steps of logging in and the resend must not be blocked (§2.2/§2.3/§2.3a/§2.3b): at the first step there is no session yet, so this gate is inert for session-less requests anyway; they are listed to keep "a restricted user logging in again" from being hurt by its own old session shape (the old cookie of a restricted account goes out together with the new login request), and to keep the list aligned with the endpoint table of §0.1 |
| `POST /api/auth/login/preflight` | the same family as the first step of logging in (#1220 identifier-first): preflight only asks "which factors does this login name require", there is **no session yet**, and it **produces none** —— so this gate is inert for it anyway; it is listed so that a restricted user's old session cookie cannot have it turned into a 403 |
| `POST /api/login`, `POST /api/logout` (**the old paths**)| ⚠ **both the old entry and the new one are covered**: the rewrite pair `POST /api/login → 307 → /api/auth/login` (§0.1) runs **after** this gate, so the old paths **do reach this gate** (it is not "unreachable, so there is no need to list them"). Without them, a restricted user still carrying an old session cookie is locked out by 403 of the two actions themselves, "log in again" and "log out" |
| `GET /api/site` | the host-information endpoint of #450 A2 (§2.12) **is itself a public endpoint** (200 even with no session, and it only returns **the one** outward base URL of this face); using "whether a password change is owed" to block it is incoherent, and the consequence of blocking it is not 403 but **silent degradation** —— the front-end route guard treats "site unavailable" as fail-open (no reroute, no redirect), so a restricted session on the wrong host still renders a field of 404 pages |
| `* /api/forward-auth` | ⚠ **the biggest landmine of this ticket**: the Traefik forwardAuth callback (§2.7). The `authRequestHeaders` allowlist in `routes.js` carries `Cookie` ⇒ the browser cookie goes into this callback verbatim; yet its meaning is "should this preview be let through", and when the gate blocks it into 403 `password_change_required`, **Traefik treats it only as an authentication failure** ⇒ **every** preview port under that user's `*.fde.<base>` goes down together, when all they owe is a passphrase change |
| `* /api/internal/*` (prefix)| container → portal (§9): authenticated by a per-container Bearer token, **carries no login cookie**, and the password-change state has nothing to do with it (the same batch of reasons as the exemptions of #234)|

Anything outside the list ⇒ `403` + `password_change_required` of §1.2 (`details = {action:"change_password", endpoint:"POST /api/me/password"}`).

**The four boundaries (hard-coded into the implementation and the tests)**:

1. **It only covers `/api/*`**: static assets and the SPA shell are not under this gate (`serveStatic` has another path inside `route()`), and `/api/health` and `/healthz` are picked up by `route()` **before** `routeApi`. The change-password screen is itself an SPA page, so blocking JS/CSS or blocking the probes would leave a person unable to even open the "go change the password" screen / would misread "everyone owes a password change" as a site outage —— that is locking oneself in, not a defense line.
2. **No session / an invalid session ⇒ not blocked**: the meaning of 401 belongs entirely to the handlers (§1.2 `unauthorized`). This gate only handles "already authenticated but owing one password change", so it **does not** turn any existing 401 into a 403.
3. **`HEAD` is judged as `GET`** (HEAD is a subset of GET, and the same reason for letting it through holds just as well); in the list `/api/me` is an **exact match** rather than a prefix, otherwise `/api/me/ports` would be let through by mistake.
4. **`admin` is blocked too**: the criterion looks only at that one column and has nothing to do with `role` —— the set-on-behalf passphrase scenario holds for an admin just the same.

**The cost**: the gate resolves the session only **outside the list** and shares the **in-request cache** with `requireSession` (`resolveSession`, a `Symbol` key hung on `req`) ⇒ the whole chain still does **one** `login_sessions` lookup per request, not two (the test case `每请求恰查一次 login_sessions`, in English "exactly one login_sessions lookup per request", written at portal/test/must-change-password.test.js:894, nails both shapes, letting through and blocking). The hand-written lookup that `GET /api/me` used to do has also been folded into that same path (the two 401s are word-for-word synonymous with the old writing and the response body is unchanged).

**No audit row is written** (deliberately different from `auth.csrf_denied` of #234): under a restricted session every poll of the SPA hits the gate, and the audit would be washed into noise by client retries; and the state of "owing a password change" is itself already pinned by `user.password_changed` (§2.6a) together with the two audit rows for an administrator setting or resetting a passphrase on someone's behalf, so observability does not lose anything.

**How the front end finds out (two entries, one and the same fact)**: the top-level `password_change_required` of the login response (§2.2/§2.3, known the moment the cookie is obtained) and `user.must_change_password` from `GET /api/me` (§2.6, still obtainable after a refresh). Both share one source with the gate's decision (the same `users.must_change_password`), and neither side is allowed to maintain its own copy. After the password is changed (§2.6a) it **unlocks on the spot**: the current session is kept, the flag is cleared to false, and the next request carrying the same cookie is back to 2xx.

**⚠ The front end is not part of this ticket**: the migration default is not backfilled + `bootstrap-admin` does not set the flag + only `createUser`/`resetUserPassword` set it to `true`, and the three together guarantee that "after an upgrade nobody in a deployed environment gets locked out"; but **once someone whose passphrase was set on their behalf is blocked by the gate, the only way out inside this ticket is a `curl`/API call** (the change-password screen is a later front-end ticket). For residual risks, see this entry.

**Residual risks**: ① the front end has not been delivered ⇒ a user whose passphrase was set on their behalf can currently only change it themselves through the API (§2.6a), and if they forget this step they will think they are locked out; ② the gate covers only `/api/*` and **does not cover** the preview tickets / preview cookies that have already been issued (§2.8) —— a preview cookie that a restricted user already holds keeps working within its TTL, which is consistent with the existing terms "preview is preview, portal is portal", and this ticket does not tighten it.

### 2.12 `GET /api/site` (#450 A2 / feat-261202-01: the outward-facing URL, **delivered per face**: **public, zero secrets, the two faces never expose each other**)

**What this is meant to fix**: A1 of #450 made the **edge** isolation real (user entry `/api/admin/*` ⇒ 404, admin entry `/api/*` outside the allowlist ⇒ 404, see [`../deploy/edge-routing.md`](../deploy/edge-routing.md) §2), but **the front end still did not know which host it was on**: the SPA is one and the same build, hash routing stays unchanged, and both hosts hand it out. So "opening `#/admin/users` on the user host" feels like "the page is here, every API is 404". A2 does exactly one thing: **each host serves one application only, and the two are strictly isolated from each other** —— the endpoint hands out, by **request host**, only the outward-facing URL "of this face" (user face `userBaseUrl`, admin face `adminBaseUrl`), and the front end judges from it "am I on the admin host": if not ⇒ the user face sends `#/admin*` straight back to `/`; if yes ⇒ on the admin host non-admin paths are **rerouted on the same host** to `/admin/users`. **There are no cross-host jumps any more**, and **the two faces never expose each other's address** (the user face not getting the admin URL is **by design**, not degradation).

**Request**: `GET /api/site` (no parameters, no body).

**Response** `200 application/json` —— **delivered per face, contains exactly one key** (the two faces are strictly isolated and never expose each other's address):

- User face (request host ≠ the host of `config.adminPublicBaseUrl`):

```json
{ "userBaseUrl": "http://station.fde.erix.vip:8090" }
```

- Admin face (request host = the host of `config.adminPublicBaseUrl`):

```json
{ "adminBaseUrl": "https://admin.fde.erix.vip:9443" }
```

The face is judged by the request host alone (`X-Forwarded-Host` first, then `Host`, take the first value, strip the port, lowercase); a direct connection or a test stub whose host cannot be judged is handled as the **user face**.

| Field | Semantics | Source (**no new configuration key**) |
|---|---|---|
| `userBaseUrl` | the outward-facing base URL of the user face (`station.<umbrella domain>`), `scheme://host[:port]` | `config.portalPublicBaseUrl`, i.e. what `resolvePublicBaseUrl()` produces —— **the very same value handed to agentd today as `ERIX_STATION_BASE_URL`** (§9); the front end / container / preview URLs share this single source; **only delivered on the user face**, this key never appears on the admin face; the example value above is handed out literally at portal/src/http.js:1459 |
| `adminBaseUrl` | the outward-facing base URL of the admin console (`admin.<umbrella domain>:9443`) | `config.adminPublicBaseUrl` (A1's `resolveAdminPublicBaseUrl`: `https://<adminHost>[:<adminPort>]`, **no port at 443**, in the same terms as the websecure branch); **only delivered on the admin face**, this key never appears on the user face; the example value above is handed out literally at portal/src/http.js:1453 |

**The three rules (all three are pinned in the unit tests)**:

1. **public**: it answers `200` even with no session cookie. The login page needs it **before the redirect** (otherwise "not knowing it is the admin host while sitting on the admin host" = deadlock), so it cannot require a session. For the same reason it is also in the #255 restricted-session gate's allow-through list (§2.11a): blocking a public endpoint on "does this account owe a password change" is not self-consistent, and its only consequence would be **silent degradation** (the front-end host gate is fail-open).
2. **zero secrets + strict isolation**: the response is **delivered per face and contains exactly one key** —— the user face's key set is exactly `['userBaseUrl']` and the admin face's is exactly `['adminBaseUrl']` (`portal/test/http.test.js` pins this word for word). **The two faces never expose each other's address**: the user face not getting `adminBaseUrl` is **by design**, not degradation. It does not hand back version numbers, images, a host list, `ADMIN_IP_ALLOWLIST` or any operations-plane information —— this endpoint is visible to anonymous visitors, and every extra field is one more information-leak surface.
3. **reachable on both entries**: the user entry is hit directly by portal's catch-all; the admin entry is hit by the `admin-auth` allow-side of `routes.js` (`/api/auth`, `/api/me`, `/api/site`), and the exclusion list of `admin-deny-api` **complements it item by item** (deny priority 300 > allow 200; missing one entry means "deny swallows the allowed one"). `portal/test/routes.test.js` uses a **rule evaluator** (not string matching) to assert that "on the admin entry the winner for `/api/site` is `admin-auth`, not `admin-deny-api`".

**Errors**: non-`GET` ⇒ `405 method_not_allowed` (in the same terms as `/healthz`, **no new error code**); in every other case this endpoint produces no business error. The program-sent copy is `请求方法不被允许` at portal/src/http.js:135.

**Client-side terms (front-end `stores/site.ts` + `lib/hostGate.ts`)**: when it cannot be obtained (network / 5xx / timeout / wrong shape) ⇒ **fail-open, no reroute, no redirect** (if it cannot tell which face it is on, it does not change the address on the user's behalf); after a failure it caches for 30s before retrying, and concurrent navigations send exactly one request (single-flight). The decision and the landing spot are in `portal/frontend/src/lib/hostGate.ts` (a pure function, its four-row matrix is unit-tested row by row: not on the admin host ⇒ `allow`, `/login` / `/change-password` ⇒ `allow`, `/admin*` ⇒ `allow`, everything else ⇒ rerouted **on the same host** to `/admin/users`). The user-face half is in `router.ts`: `#/admin*` ⇒ back to `/`, and it **accepts only positive evidence** (the hostname of `userBaseUrl` matches the current host); an unjudgeable host always fails open (otherwise, when the admin face cannot get `adminBaseUrl`, every `/admin*` would be bounced and the admin console would not open at all).

**Appendix: the request language (locale) —— the copy the server hands out is rendered in it (#803 S1)**. This one is a whole-request-level general behaviour (it does not affect only this endpoint); it is registered here because it is the only entry-level subsection aimed at anonymous clients that says "how a client tells the server what it wants". Negotiation order: `Cookie: locale=` (allowlist `zh-CN` | `en`, dirty values ignored) → `Accept-Language` (by q value, `zh*` ⇒ `zh-CN`, `en*` ⇒ `en`, `*` and other languages fall through) → default `zh-CN` (**the default must still be `zh-CN`**, an existing contract). This negotiation only applies to the browser face, where request headers do come along; the internal channel `/api/internal/*` has another source for its language (the `users.locale` of the user the request belongs to, #845, see the end of this subsection). It decides the language of two kinds of copy that are **assembled by the server and handed out with the response**:

1. **the `message` of error responses**: the body is still `{ error: { code, message, retryable, details } }` (the shape unchanged); English comes out only when the throw site explicitly gave English (`HttpError`'s `en`) —— under `en` English appears, and **where nothing was given, Chinese still comes out as before** (progressive coverage, not a bug). To state the terms precisely (#803 rework m7; what was originally written, that `Error.message` is always Chinese, was too absolute): **throw sites that carry a Chinese original keep emitting Chinese until an `en` pair is added**, and those Chinese originals at the throw sites are a dependency of log and audit searching, so **they must not be touched**; but **messages from upstream exceptions do not go through the negotiation** (e.g. `LlmGatewayError` is thrown by `portal/src/llm-gateway.js` and is English to begin with; the request catch in `portal/src/http.js` also has exits that send `err.message` straight out, which do not go through copy selection), so **do not write "the `message` in the response is always Chinese" into the client as a contract**.
2. the `label` / `hint` of runtime settings (see §4.21): they are picked by locale as `labelEn` / `hintEn`; **give only Chinese and Chinese comes out**.

Both kinds **keep the output field names unchanged** (zero front-end changes). The negotiation lives in `portal/src/locale.js` (a zero-dependency pure function); the error exit is hooked into the request catch of `portal/src/http.js` (negotiated at most once per request), the admin read side is hooked into the GET of §4.21 (passing the request locale), and **the PUT write-side response uses the very same negotiation as the GET** (#803 rework M1): the `item` returned on a successful save is what the front end uses to **replace that row in the table**, so an always-Chinese reply means "save once on an English page and that row turns back to Chinese on the spot". The always-Chinese side stays unchanged: **the audit ledger and the `validate()` / validation error messages** (logs and audit need a stable, searchable language). On the admin plane (`/api/admin/*`) the **validation and operation errors thrown by `portal/src/admin.js` already come out in the request language** (the English pair is written at the throw site, `Error.message` stays the Chinese original); the Chinese errors that `portal/src/http.js` itself throws at the client through `throw new HttpError` (Content-Type checks, retired endpoints, token / passphrase / e-mail code, idempotency and request-shape validation, etc.) have also been given an English pair in the same style (`en` written at the throw site, `Error.message` stays the Chinese original, the error-body shape unchanged, `en` never leaks); the Chinese errors on the session plane (`/api/sessions/*`, `portal/src/sessions.js`'s `SessionError`) and on the catalogue plane (`/api/dirs`, `/api/files/*`, `/api/file`, `portal/src/dirs.js`'s `DirError`) that reach the client through `throw` have also been given an English pair in the same style (`en` at the throw site, `Error.message` stays the Chinese original, the error-body shape unchanged, `en` never leaks, and `DirError`'s `retryable` semantics are untouched word for word); this batch (#803 S2-D) also gave the client-facing Chinese errors of a batch of small and mid-sized modules, thrown through `throw` / `return`, an English pair in the same style (`portal/src/llm.js`'s `LlmError`, `git-hosts.js`'s `GitHostError`, `runtime-settings.js`'s `RuntimeSettingsError`, `idempotency.js`'s `IdempotencyError`, `upload-settings.js`'s `UploadSettingsError`, `tls-cert.js`'s `TlsCertError`, `secrets.js`'s `SecretError`, the `SessionError` thrown by `queued-inputs.js`, the `DirError` thrown by `gitlight.js`, plus one `HttpError` for a `days` check inside `portal/src/http.js`; the English pair sits at the throw site, `Error.message` stays the Chinese original, the error-body shape unchanged, `en` never leaks, and the semantics of built-in fields such as `LlmError.retryable` / `IdempotencyError.retryable` / `TlsCertError.step` are untouched word for word); Chinese forwarded through variable-message helpers such as `fail(field, message)` (the helpers inside `git-hosts.js` / `runtime-settings.js` / `upload-settings.js`, and `llm.js`'s `validateSlotModel` forwarding through `fail(message)`) is not hooked up in this batch and still comes out Chinese; the Chinese errors thrown at the runner through `throw` on the internal channel (`/api/internal/*`, i.e. runner ↔ portal) have also been given an English pair in the same style (`portal/src/internal.js`'s `InternalError`, plus the Chinese errors thrown in `portal/src/artifacts.js` by the very same `InternalError` class imported from that module; the English pair sits at the throw site as `en`, `Error.message` stays the Chinese original, the error-body shape unchanged, `en` never leaks). **But having an English pair ≠ the internal channel automatically emitting English**: this channel's language **does not look at request headers** (the runner sends neither), it takes **the `users.locale` of the user that request belongs to** (#845, details in the next paragraph). The remaining files (`macros*.js` / `market.js` / `delegation.js` / `platform-prompts.js` / `notifications.js` / `macro-*.js` etc.) are patched piece by piece, and **what has not been patched still comes out Chinese, which is not a fault**; the direct send points that do not go through `throw` and the pass-through upstream messages are also being advanced piece by piece.

**The internal channel's language comes from "who this request belongs to" (#845)**: the language negotiation only looks at the `Cookie: locale=` and `Accept-Language` the request itself carries, and this channel **has no browser and no cookie jar at all** —— the runner's outbound requests **send neither** ⇒ waiting for a cookie here will never find one (so the English pairs added in #803 E never got to show their face on this channel). The fix is on the platform side: **the platform recognises the initiator of every internal request, and the query it already runs for that JOINs the users table** —— `portal/src/internal.js`'s `authenticateContainer()` **selects one extra column `u.locale`** inside the existing `JOIN users u` (zero extra queries, zero new SQL round trips), `http.js`'s `handleInternal` hangs it on `req.localeHint`, and the language selection in the fallback catch **normalises at read time before falling back**: `normalizeUserLocale(req.localeHint)` collapses legal values to `'zh-CN'`/`'en'` and illegal or empty ones to `null`, and only `null` passes through `?? resolveRequestLocale(req)` ⇒ **the internal channel's error language = the `users.locale` of the user that request belongs to** (after whitelist normalisation); since migration `0058` that column is `NOT NULL DEFAULT 'zh-CN'` (so `NULL` no longer exists in the DB), but read-time normalisation stays: **unreadable / dirty ⇒ the hint normalises to `null`** ⇒ it still falls back level by level to the request headers and then to the default `zh-CN` (word for word the same as before for legal values). **Why the normalisation happens at read time rather than trusting the table to be clean**: migration 0048 deliberately gives `users.locale` no DB CHECK (see the comments in `deploy/migrations/0048-users-locale.sql`), so hand-written values still read back out ⇒ without normalisation `''` would be taken by `??` as "already set" and swallow the whole header fallback, `'zh'`/`'fr'` are not on the whitelist yet would also count as "set" and block the fallback, and `'EN'` would even come out Chinese because `pickMessage` only accepts exactly `'en'`; after normalisation all of these are treated as "unset". The runner's **code does not change by a single line**, no image rebuild, no container restart.

**The browser path is unaffected (the half that must be spelled out)**: `req.localeHint` is **only ever set after `/api/internal/*` authentication**, and `portal/src/locale.js`'s `resolveRequestLocale` itself is **unchanged by a single word** and goes on **negotiating only by the `Cookie: locale=` / `Accept-Language` the request itself carries** (the cookie allowlist first, then `Accept-Language` scored by q value, and finally the default `zh-CN`) ⇒ the account's `users.locale` (that is, `req.localeHint`) **never cuts in on the browser path** (the semantics to pin are "the account value must not cut in", not "only the cookie speaks"; #828 P2b just fixed "a stale account value overriding the language the user picked on the spot", and that fix must not be reverted by #845; this property is pinned by the regression case in `portal/test/internal-locale.test.js`: a browser request whose owner has `locale='en'` and `Cookie: locale=zh-CN` must still come out Chinese word for word). **Why not a solution other than "hang a hint"**: making the runner send `Accept-Language` / `Cookie` means building a cookie jar for a channel that has no browser, and it also means rebuilding the image and restarting everyone's container; handing it down through container env ⇒ changing the language means rebuilding the container; adding a column to the task record ⇒ one more migration, a pure detour (the platform can look it up on the spot anyway). Before this, "this message got an English pair" did not mean "the UI will show English" on the internal channel; that statement now holds (the English pair sits at the throw site, the language sits on the owner's profile).

**Two more kinds of text are outside this contract's range, and must not be counted as "not translated"**: ① **error text written into records** —— it is **written once and read many times**, and at the moment the server writes it it does not know which language the future reader uses. The macro run's **dispatch-failure `reason`** has been changed under #850 to **store a stable machine code and let the UI render it in the reader's language**: an unknown templateKind lands as `dispatch_failed:unknown_template_kind` at portal/src/macro-dispatcher.js:446, and the front end, under `zh-CN`, prints `分派失败：未知的模板类型` —— the literal is stored at portal/frontend/src/i18n/locales/zh-CN.ts:2401 with a full-width colon, and only that colon is written as ASCII here —— and under `en` prints `Dispatch failed: unknown template kind.`, with **unknown values shown as they are** (not swallowed, not emptied); this one no longer counts as "not translated". The rest of what the executor writes into `reason` is an operations debugging string (`dispatch_failed: <原 message>`, portal/src/macro-dispatcher.js:446), stored as-is and returned as-is, as before. Localising the review-remediation body (`remediation_text`) and other finished strings still needs **storing a code plus parameters and rendering them in the UI** —— that is a data-structure change, not something adding an `en` pair can solve. ② **uncaught programming assertions** (plain `Error` / `TypeError` / `RangeError`) —— the fallback catch in `http.js` sends **fixed copy chosen by the request language** (#843: `en` → `internal error`, everything else → `服务器内部错误`, the literal at portal/src/http.js:1258), and it **still does not read `err.message`**; that Chinese only goes into the log, so adding an `en` pair would be wasted work. **The test**: is the type at the throw site one of the business `*Error` classes in `http.js`'s mapping chain; if not, do not add one.

---

---

### 2.13 API tokens (#736: scripts / agents no more logging in, no more emailed codes)

> **Current state (after #1324 slices 0a #1339 + 0b #1340)**: the three admin console endpoints (mint / list / revoke) are **enabled** (`TOKEN_ROUTES_ENABLED=true`, `portal/src/http.js`), the `api_tokens` table is unified with the container per-container tokens (`kind` = `container` | `agent_api`, `container_id`, `name` nullable), and the Bearer authentication seam routes by `kind` with a route allowlist (see "Credential unification" below). The container path (`/api/internal/*`) authenticates via `authenticateContainer`, which reads **only** `api_tokens` (kind=`container`); the legacy `containers.runner_token_hash` fallback was removed by the contract migration (0079).

Long-lived runners, scripts and agents that need to call the portal API could previously only "log in to trade for a session cookie"; an account
with the email verification code turned on sends a real email at every password step and never gets a session. The `api_tokens` table has long existed (the DDL
`docs/data/schema.sql:128`) and for a long time the code contained zero INSERT; `mintToken` (with the live mint / list / revoke endpoints) has since landed in slices 0a/0b, so this section now documents shipped behavior rather than a gap it fills.

**The design terms (already decided)**:
- **Minting right**: only admin can mint (on behalf of an FDE); this iteration does **not** do self-service minting.
- **No expiry**: the table has no `expires_at` (no new column this iteration); it relies on revocation.
- **`scopes` only supports the empty array this iteration**: a request body that gives a non-empty `scopes` ⇒ `400 scopes_unsupported` (no dead column left behind). The program-sent copy is `本期 scopes 只支持空数组` at portal/src/http.js:2045.
- **Plaintext** = `st_` + base64url(32 random bytes) (about 45 characters; the prefix literal `st_` is at portal/src/api-tokens.js:12); the database stores only the hex of `sha256(plaintext)`
  (in the same terms as the session's `token_hash`, `portal/src/auth.js`); the plaintext **appears only once, in the mint response**.
- **The token id is a uuid** (already set by the baseline, inconsistent with the global §3.4 "string-prefixed primary key" terms, because that table predates that convention);
  **no `created_by` column** ("who minted it" is recorded only in the audit).

**The authentication seam** (`Authorization: Bearer <plaintext>`):
- Only the `Bearer` scheme is accepted, anything else ⇒ `401 unsupported_scheme`. The program-sent copy is `Authorization 只支持 Bearer scheme` at portal/src/http.js:6385.
- **cookie and Bearer appearing at the same time ⇒ `400 ambiguous_credential`** (it does not guess which one the client wants); the program-sent copy is at portal/src/http.js:6375.
- **There is exactly one priority rule**: cookie and Bearer **are refused as soon as they co-occur** (the `ambiguous_credential` above). Therefore only two shapes exist:
  cookie only ⇒ take the existing session path, **no** `X-Auth-Method` is sent; `Authorization: Bearer` only ⇒ look the token up,
  a hit answers `X-Auth-Method: api_token` (a cookie hit does not send that header). **Do not read "cookie wins" as "send both and get the cookie"** ——
  that is a 400, not a priority.
- The session object produced by token authentication has **the same shape** as a cookie session (downstream handlers are not changed by a single line); it only hangs on
  `viaToken: true` so the audit / logs can tell them apart; `session.id` is `null` (there is no `login_sessions` row).
- **The restricted-session gate keeps its meaning**: an account with `must_change_password=true` that uses a token likewise opens only the restricted set.
- **`last_used_at` throttling**: only when `last_used_at IS NULL OR last_used_at < now() - interval '5 minutes'`
  it is written with **one conditional UPDATE** (no read-then-write).
- **token requests never send `Set-Cookie`** (including the places that renew a session).
- `POST /api/auth/logout` with a Bearer ⇒ `400 logout_not_applicable_for_tokens` (a token can only be revoked); the program-sent copy is at portal/src/http.js:1486. **A cookie and a Bearer on the same logout request ⇒ `400 ambiguous_credential` first** (the same credential-ambiguity refusal as the seam above); only Bearer alone ⇒ `logout_not_applicable_for_tokens`.
- The CSRF/Origin gate does not change its logic: a Bearer request carries no cookie ⇒ it does not form a CSRF surface (a curl without an Origin is let through as before).

**Credential unification (issue #1324; slices 0a #1339 + 0b #1340 — implemented)** — decisions recorded on #1324:
- `api_tokens` has **`kind`** with CHECK `('container', 'agent_api')` (fixed now; a future `user` kind is a later additive CHECK migration) and **`container_id`** (`kind='container'` ⇒ NOT NULL, `REFERENCES containers(id)` with the default `NO ACTION`; `agent_api` ⇒ NULL). Migration `0074-api-tokens-kind.sql`; the contract migration `0079` has since **dropped** the legacy `containers.runner_token_hash` / `token_generation` / `rotated_at` columns — `api_tokens` is the single source of truth for container credentials (no dual-write/dual-auth fallback remains).
- **`name`**: `api_tokens.name` is **nullable**; container tokens have **no name** (`NULL`) — the admin list identifies them by container + `created_at`/`last_used_at`/`revoked_at`. `UNIQUE(user_id, name)` is replaced by a **partial unique index for `kind='agent_api'`** (only issued tokens carry a human-readable label; duplicate label ⇒ `409 token_name_taken`, revoking does not release the label).
- **`scopes`** is kept as-is and stays unused in v1 (not dropped; the route allowlist below is the scope mechanism).
- **No expiry**: container tokens rely on container lifecycle/rotation/revocation; `agent_api` tokens have no `expires_at` in v1.
- The Bearer authentication seam routes by `kind` with a **route whitelist**: `container` tokens are accepted only on `/api/internal/*`; `agent_api` tokens are accepted only on `/api/agent/*` (and their owner must be a non-admin account). A token of the wrong kind on a route ⇒ `403 forbidden`; unknown/revoked/expired tokens ⇒ `401 unauthorized` (the container path keeps `401 token_revoked` for a revoked row; a live `agent_api` token presented to the internal seam ⇒ `403 forbidden`, while a revoked one or one whose owner is disabled ⇒ `401`); a live `agent_api` token whose owner **is or has been promoted to** an admin is likewise refused at authentication time ⇒ `403 forbidden` (the mint-time admin-owner rejection is not the only gate; the owner is read via `r.is_admin` on the auth lookup, and the refusal happens before `last_used_at` is touched). `X-Claim-Token` stays a lease fencing token, not an identity.
- `/api/agent/*` never accepts a session cookie (`400 ambiguous_credential` as in the seam above; a cookie-only request ⇒ `401 unauthorized`) — **and the cookie credential-type check runs before the restricted-session gate**, so a cookie-only request from a session that still owes a password change is `401 unauthorized`, never `403 password_change_required` (a Bearer-only `agent_api` token whose owner owes a password change still hits that gate ⇒ `403`, that meaning is unchanged). A valid `agent_api` Bearer passes the auth guard and is dispatched to the `agent_api` router (§2.18); a path it does not recognize (e.g. an unknown sub-path) still gets `404`.
- Rotation = revoke the old row and insert a new row (replaces the `token_generation`-style increment); revoking never deletes the row. `api_tokens.id` keeps the baseline `uuid` PK.
- The admin list (§2.13.2) gains a `kind` filter and shows container tokens too (fields: `kind`, `container_id`, `container`, `name`, `created_at`, `last_used_at`, `revoked_at`; no hash/plaintext).

**Endpoints** (all go through `requireSession`, the target user is resolved by `login`):

#### 2.13.1 `POST /api/admin/users/:login/tokens` (mint)
- Body `{name, scopes?, kind?}`: `kind` defaults to `agent_api` (any other value ⇒ `400 validation_failed`, `details.field='kind'`); `name` is required, 1..40 characters after trimming (otherwise `400 validation_failed`);
  `scopes` absent or `[]` is legal, non-empty ⇒ `400 scopes_unsupported`.
- Not admin ⇒ `403 insufficient_role`; the target user does not exist ⇒ `404`; **the target user is an admin** ⇒ `403 forbidden` (an `agent_api` token owner must be a non-admin).
- **The name is unique within one account among `kind='agent_api'` tokens** (partial unique index `WHERE kind='agent_api'`; revoking **does not delete the row**, so a duplicated name is never released)
  ⇒ a name clash ⇒ `409 token_name_taken` (it does not bubble up as a 500).
- Rate limiting: its own counter (key `auth-token-mint:user:<id>`, 10/hour by default, counted only when the mint **really succeeds**,
  a 409 name clash / a validation failure does not burn quota); over the limit ⇒ `429 rate_limited` + `Retry-After`.
  the knob is in `config.authTokenMintRateLimit` (env `AUTH_TOKEN_MINT_RATE_LIMIT_MAX` /
  `_WINDOW_MS` / `_BLOCK_MS`, the entry cap reuses the shared `RATE_LIMIT_MAX_ENTRIES`).
- Success ⇒ `201 {id, name, scopes: [], created_at, token: "<plaintext, shown once>"}`.
- Audit `auth.token_created`, `details` is only `{token_id, name, user}` (**no hash / no plaintext**); the action name is emitted at portal/src/http.js:2067.

#### 2.13.2 `GET /api/admin/users/:login/tokens` (list)
- Optional `?kind=container|agent_api` filter; any other value — **including an empty `?kind=`** — ⇒ `400 validation_failed` (`details.field='kind'`); `kind` omitted (not the empty string) ⇒ all kinds (container tokens included).
- ⇒ `200 {tokens:[{id, kind, container_id, container, name, scopes, created_at, last_used_at, revoked_at}]}` (**no hash is returned**;
  revoked ones are included, ascending by creation time; `container` = `{id, fde_name, container_name}` for container tokens, `null` otherwise; `name` is `null` for container tokens). **No audit**.

#### 2.13.3 `DELETE /api/admin/users/:login/tokens/:id` (revoke)
- Idempotent: a repeated revoke returns `200 {status: "revoked", already_revoked: <bool>}` (the second time `true`).
- Filtered by user: across accounts / no such token found under that account ⇒ `404` (guards against lateral revoking).
- On a real revoke it audits `auth.token_revoked`, `details` is the same as in 2.13.1; the action name is emitted at portal/src/http.js:2094.

**Implementation**: the business logic is in `portal/src/api-tokens.js` (`mintToken` / `findActiveByToken` /
`findActiveTokenForRouting` / `findApiTokenUser` / `touchToken` / `listTokens` / `revokeToken` / `revokeContainerTokens` / `ensureContainerToken`); the authentication seam is in `http.js`'s
`resolveSession` / `requireSession` (kind route allowlist) and `internal.js`'s `authenticateContainer` (container tokens, dual-auth with the legacy column); the endpoints are in `http.js`'s `handleUserApiTokens`.
**Migrations**: `0074-api-tokens-kind.sql` (expand: kind/container_id/name nullable/partial unique index/backfill) and `0075-chat-sessions-subject.sql` (chat_sessions subject columns, expand). Tests: `portal/test/api-tokens.test.js`
(fake pool, incl. kind allowlist / admin-owner rejection / list kind filter) + `portal/test/api-tokens-container-auth.test.js` (dual-auth) + `portal/test/api-tokens-db.test.js` (**real-database legs** — need `TEST_DATABASE_URL`).

**Minimal usage (scripts / agents)**:

```sh
PW=$(cat "$STATION_DEV_PASSWORD_FILE")  # where the variable comes from: cold layer `~/projects/docs/station-dev-machine.md`
# 1) the admin logs in once to get a session (the admin password goes straight through, no email sent)
curl -sk --resolve admin.fde.erix.vip:9443:127.0.0.1 -c /tmp/adm.jar -X POST \
  https://admin.fde.erix.vip:9443/api/auth/login -H 'Content-Type: application/json' \
  -H "Origin: https://admin.fde.erix.vip:9443" -d "{\"login\":\"admin\",\"password\":\"$PW\"}"
# 2) mint one token on behalf of the target FDE (the plaintext is answered only once, store it yourself)
curl -sk --resolve admin.fde.erix.vip:9443:127.0.0.1 -b /tmp/adm.jar -X POST \
  https://admin.fde.erix.vip:9443/api/admin/users/alice/tokens \
  -H 'Content-Type: application/json' -H "Origin: https://admin.fde.erix.vip:9443" \
  -d '{"name":"ci-probe"}'      # ⇒ {id, name, scopes:[], created_at, token:"st_…"}
# 3) call the API with the token (no login, no cookie, no email sent) — an agent_api token is accepted only on `/api/agent/*`
#    (slice 1: an agent_api Bearer is dispatched to the agent router; an unknown sub-path ⇒ 404); presenting it on `/api/me` or any other route ⇒ 403 forbidden
curl -sk --resolve admin.fde.erix.vip:9443:127.0.0.1 -H 'Authorization: Bearer st_…' \
  https://admin.fde.erix.vip:9443/api/agent/sessions   # auth passes (slice 1: dispatches to the agent router)
```

> Where to keep the token: the local convention puts it in the credentials directory (600, never in the database, never committed; the path is in the cold layer `~/projects/docs/station-dev-machine.md`). If it is lost, re-minting is the only way ——
> the database stores only sha256, **nobody can ever see it again** (the list does not return a hash either).

### 2.14 `GET /api/me/llm-quota` (#808: ordinary FDE reads their own period quota)

User-facing "my own quota". **Same-source projection as the admin side §4.10**: field semantics, the `spend_scope` criterion, and "not found / no reading ⇒ always `null`, never guess 0" all go through the same `projectQuota`; this endpoint **only adds a layer of identity semantics**: the person is **always** taken from `session.user.fde_name`, and `fde_name` query/path parameters are **not accepted** (structurally you cannot see someone else's bill). No `fde_name` ⇒ `400 fde_name_required` (same convention as `POST /api/me/password` and `/api/me/git-credential`).

| Item | Convention |
|---|---|
| Method + path | `GET /api/me/llm-quota` (no parameters; non-GET ⇒ `405 method_not_allowed`) |
| Auth | `requireSession` (unauthenticated ⇒ `401`); ordinary FDE and admin can both only read **themselves** (no parameter surface) |
| Success `200` | `{ quota, reason }`: with an active litellm binding ⇒ `{ quota: { budget_usd, budget_period, max_budget, budget_duration, budget_reset_at, spend, remaining, spend_scope, model }, reason: null }` (fields are **the same shape** as §4.10 GET budget; both sides include `model`; the `model` of `/api/me/llm-quota` is exactly the main-model name used by the top-bar badge); with no active binding ⇒ `{ quota: null, reason: "no_binding" }` |
| Errors | `401` (unauthenticated); `400 fde_name_required` (no `fde_name`); `405 method_not_allowed`; `5xx` `LlmGatewayError` (if the gateway is down it is **thrown as-is**, **never** swallowed into a `no_binding` empty state——swallowing would display "gateway unreachable" as "you haven't bound yet") |
| Cache | In-process 30s (bucketed by `fde_name`). Why 30s: the gateway writes key spend back to its aggregate state by default once per 60s, so caching/polling faster than that only **amplifies gateway pressure without adding information**. **Only successful values are cached**; errors are not written to the cache (otherwise one gateway blip would be sticky as a 30s empty state) |

> **Why not compute token / period yourself**: same as §4.10——`spend` is a running counter, zeroed by period only when `budget_duration` is non-empty (⇒ `spend_scope='period'`); with no quota it is a lifetime total (⇒ `'lifetime'`); `spend_scope` is the **sole basis** for the frontend's used label.
> **Why gateway errors are not swallowed**: `getSelfQuota` only converts the `LlmError(code='not_found')` thrown by the underlying `getFdeBudget` into `no_binding`; `LlmGatewayError` / other exceptions are **thrown up as-is**. Implementation: `getSelfQuota` / `createQuotaCache` in `portal/src/llm.js`; behavior is authoritative in `portal/test/llm-quota-self.test.js`.
> **The `model` field (#1092: show the current main model even with no session)**: `quota.model` = the currently configured main-model name, **the same source of truth** as the `model` in the session-detail DTO —— `fde_llm_bindings.main_model_name` (`config.main.name` from `getFdeLlmConfig`), merely **riding along on quota** (zero new requests) so the top-bar "current model" badge can render even with **no session at all** (the top bar is a global location; "current model" is FDE-level info, independent of any session). **But the refresh timing differs from the session DTO**: this field goes through the **30s in-process cache** of `ctx.selfQuotaCache` (the "Cache" row in the table above), whereas the session DTO refreshes immediately with `openSession` / `refreshSession` (run terminal state)——so the frontend badge prefers the **session value** (`store.sessionModel || quota.model`) and only falls back to this field when there is no session. **(The staleness window introduced by session-value preference: if the binding is changed while a session is idle, the session value may keep showing the old name until the next session-detail refresh (`openSession` / run-terminal `refreshSession`); at that point quota's polling updates do not override the session value——this is deliberate (within a session the display follows the value that session read), not a defect.** With `reason: "no_binding"` (no active binding) `quota` as a whole is `null`, so **naturally there is no `model`** (`getFdeBudget` throws `not_found` before hitting the gateway keyInfo, so it cannot be obtained at all); when an old backend does not carry the key the frontend treats it as `undefined` ⇒ **do not display, do not fill in with an empty string / placeholder**.

### 2.15 `GET /api/me/llm-usage?days=30` (#808: ordinary FDE reads their own usage over the last N days)

User-facing "my own usage". **Directly delegates** to `getFdeBudgetUsage` (no logic duplication); the projection and caps are verbatim-identical to the admin side §4.10 usage. The person is likewise taken **only from `session.user.fde_name`**, no parameter surface.

| Item | Convention |
|---|---|
| Method + path | `GET /api/me/llm-usage?days=30` (non-GET ⇒ `405 method_not_allowed`) |
| Parameter `days` | default 30; **whenever `days` appears (including the empty `?days=`) it must be an integer 1–90**, otherwise `400 validation_failed` + `details.field='days'` (verbatim-aligned with the admin side `/api/admin/fdes/:fde/llm/usage`) |
| Auth | `requireSession` (unauthenticated ⇒ `401`); ordinary FDE and admin can both only read **themselves** |
| Success `200` | `{ days: [{ date, spend, prompt_tokens, completion_tokens, total_tokens, api_requests }], totals: { spend, total_tokens } }` (the date range is computed in local UTC+8, passing `timezone=480` to LiteLLM; shape verbatim-identical to §4.10 usage) |
| Errors | `401`; `400 validation_failed` (`details.field='days'`: non-integer / <1 / >90); `400 fde_name_required`; `405`; `404 not_found` (no active binding); `5xx` `LlmGatewayError` |

> This endpoint **does not use the 30s cache** (only `llm-quota` caches): the daily aggregation is heavier than the quota read, but usage changes are not sensitive to 30s, and by default only a fixed window (30 days) is given, so no extra cache layer is needed. Implementation: `getSelfUsage` in `portal/src/llm.js`.

---

### 2.16 The self Git-credential trio: `/api/me/git-credential` (#777 A4 retroactive registration)

This is the **self-service counterpart** of §10 (the **admin** side `PUT|GET|DELETE /api/admin/fdes/:fdeName/git-credential`):
There are only two differences —— **the person is taken from the session** and **the method set differs**. Implementation: `http.js:1415-1453` + `portal/src/git-credential.js`.

- **Who can call**: `requireSession` (any logged-in user, **no role gate** —— admin goes through the same code path). `fde_name` is **always taken from
  `session.user.fde_name`**, and no name in any path/query/body is accepted ⇒ **structurally you cannot see someone else's credential** (same convention as §2.14/§2.15).
  If the account has no `fde_name` assigned ⇒ `400 fde_name_required` (`http.js:1417-1420`, not 403: "it is not a lack of permission, it is that this account has nowhere writable").
  Other methods ⇒ `405 method_not_allowed` (`http.js:1452`).
- **`GET` response (verbatim)**: `{ "items": [ { host, protocol, username, token } ] }` —— `token` is **always masked**,
  the form is `****` + the last 4 characters (fewer than 4 chars ⇒ the whole `****`, `git-credential.js:263-265`); **there is no such thing as a plaintext secret in the response**.
  the source is **two files** (the platform one takes priority, the legacy home one is shown read-only; when the same host exists in both, the platform one is used because it is the one actually in effect);
  **if either `username` or `token` is missing, the row is not listed** (`git-credential.js:512-539`).
- **`PUT` request**: goes through the §1.5 `Content-Type` gate (this one **has** `requireJson`) + body `{ host, username, token, protocol? }`.
  all validation is `400 validation_failed`, and `details.field` is verbatim `host` / `username` / `token` / `protocol`
  (`git-credential.js:35-58`, `:338-353`): `host` must be a valid DNS hostname and ≤253 (anything with `://`, a path, or a port is rejected),
  `username` is non-empty and ≤255 with no control characters, `token` is non-empty and ≤**4096**, `protocol` is only `http`/`https` (optional).
  ⚠ **`host` need not be pre-registered in `git_hosts`**: if not found, use `https` (`git-credential.js:355-370`); this site **does not block it**.
  success `200 {host, username, configured: true}` —— **none of the three fields contains `token`** (no echo, not even masked).
- **The key difference between the `DELETE` request and the admin side**: this side uses a **JSON body `{host}`** (`requireJson` + `readJsonBody`,
  `http.js:1442-1450`), whereas the admin side of §10 uses the **`?host=<host>` query parameter**. The two sides have different shapes; copying the wrong one yields `400`.
  success `200 {host, deleted: true|false}` —— if the platform file never had this host ⇒ `deleted:false` and **still `200`**
  (naturally idempotent, not 404). Side effects: rewrite the platform file + clear the same-host lines from the legacy home file + wipe the corresponding `git-cli` config.
- **Side effects and audit**: the write target = the platform-exclusive `platform/git/credentials` (mode `0644`, mounted ro inside the container,
  `git-credential.js:18-19`); `PUT` additionally writes `audit_log` (`admin.git_credential_set`), and `DELETE` writes
  `admin.git_credential_deleted` —— **details contains only `fde_name` / `host` / `deleted`, so leaking the token is structurally impossible**.
  `PUT` **does not touch** the legacy home file (old-generation containers only recognize it; clearing it would break authentication on the spot).

### 2.17 `GET /api/health` (readiness probe, #777 A4 retroactive registration)

The same handler as `/healthz` (`http.js:1218-1237`): non-`GET` ⇒ `405 method_not_allowed`; when the DB is ready
⇒ `200 {status:"ok", version:{station,revision,builtAt}}` (`partialBuffer` appears **only when there is a buffered instance**, additive);
not ready ⇒ `503` + the standard error envelope `migration_failed`. **No authentication needed** (it sits before route dispatch), and the health check only looks at `res.ok`,
and does not parse the body. When none of the three `version` fields can be read they are all `unknown` (#586); this endpoint does **not** report the engine version (that is in §4.16).

### 2.18 Agent API surface: `/api/agent/*` (implemented — slices 1 + 2 + 3a + 3b: 5 endpoints + SSE §2.18.5 + tool-result §2.18.7 + the portal run executor/Worker with the cancel abort + the caller-tool relay; contract in `docs/design/agent-api.md`)

> A dedicated external HTTP surface for callers (Bearer `api_tokens` with `kind='agent_api'` + SSE; **no cookie auth**; **no container execution** — the run executes in the portal process via the engine library). **Slice 1 (`portal/src/agent-api.js`) implements §2.18.1–§2.18.4 and §2.18.6 (create / continue / state / history / cancel): a run is created with `executor='portal'`, `status='queued'` and a `tool_snapshot`, and is **not** enqueued to `run_queue` (no executor yet). Slice 2 (#1359) adds §2.18.5 (SSE event stream — reuses the §5 session SSE transport, owner-token scoped, plus pending `agent_tool_call` replay) and §2.18.7 (tool-result endpoint — CAS `pending → done|error` + `agent_tool_result` event + audit, in the same transaction). Slice 3a landed the portal run executor / Worker / `runToolLoop` and the cancel abort (`portal/src/agent-run.js` + `portal/src/agent-run-worker.js`; see `docs/design/agent-api.md` §9). Slice 3b landed the caller-tool relay (`portal/src/agent-tools.js`): a tool the model calls is written as a pending `agent_tool_calls` row plus the `agent_tool_call` event with the **same seq** plus the `agent_api.tool_call` audit — all in one transaction — and the run then waits for §2.18.7 below.** The existing session routes reject `agent_api` sessions (`origin='agent_api'`, `subject_type='agent_api'`) and session lists exclude them by default.

#### 2.18.1 `POST /api/agent/sessions` — create a session (optionally start the first run)

- Body `{text?, tools?}`; `tools` is **required whenever `text` is given** (per-run caller tool declaration, §6.1 of the design draft). `Idempotency-Key` header required (existing `idempotency_keys` ledger).
- ⇒ `202 {session_id, run_id?, state}`.
- Errors: `400 validation_failed`, `401 unauthorized`, `403 forbidden`, `409 llm_not_configured`, `409 llm_model_not_found`, `409 idempotency_key_reuse` (same key already completed with a different body, §1.4), `409 idempotency_conflict` (concurrent same key not yet converged, `retryable: true`), `429 rate_limited`.

#### 2.18.2 `POST /api/agent/sessions/:id/messages` — continue a session

- Body `{text, tools}` (`tools` **required** on every request that starts a run; no history is sent — the platform builds context from the transcript ledger). `Idempotency-Key` required.
- ⇒ `202 {run_id, state}`.
- Errors: as above plus `404 session_not_found`, `409 run_in_progress`.

#### 2.18.3 `GET /api/agent/sessions/:id` — session state

- ⇒ `200 {session_id, title, state, last_seq, current_run?, last_answer?, pending_tool_calls[]}`.
- Exposed `state`: `idle` | `busy` | `done` | `error` (`aborted` is not a status; a cancelled run is `finished` with `termination.reason='aborted'`).

#### 2.18.4 `GET /api/agent/sessions/:id/messages` — full history

- Query `?after_seq=&limit=`. `content` is derived from the transcript projection (`transcript_rounds`), not from `messages.content`.
- ⇒ `200 {messages[], tool_calls[], last_seq}`; `tool_calls[]` merges `agent_tool_calls` rows by `seq`.

#### 2.18.5 `GET /api/agent/sessions/:id/events` — SSE event stream *(implemented — slice 2)*

- Owner token only (`user_id` + `subject_type='agent_api'` + `subject_id=token.id`); a foreign token ⇒ `404 session_not_found` (no existence leak).
- Cursor: `Last-Event-ID` header or `?last_event_id=` query (same transport semantics as §5 — a shared transport, not a second implementation). No cursor ⇒ no durable history replay; a cursor beyond the session's `last_seq` ⇒ `404 not_found`. A successful connection writes `agent_api.sse_connected` audit (failed connections do not).
- Event types are the existing `run_events` types plus `agent_tool_call` (`{call_id, tool, args}`) and `agent_tool_result` (`{call_id, status, ok}`). Pending `agent_tool_calls` rows are replayed as `agent_tool_call` events on every connection (including a cursor-less first connection) so a caller never misses a call it still has to answer; a pending event already covered by this connection's durable replay (`seq > last_event_id`) is not sent twice. Stream-tier fragments carry `seq: null` and are not persisted. The stream follows the §5 session-transport lifecycle (15s heartbeats; kept open until the client disconnects — same as the browser session stream).

#### 2.18.6 `POST /api/agent/sessions/:id/cancel` — cancel the active run

- ⇒ `202 {run_id, state}`; no active run ⇒ `409 no_active_run`.

#### 2.18.7 `POST /api/agent/sessions/:id/tool-calls/:call_id/result` — return a caller tool result *(implemented — slice 2)*

- Body `{ok, content, error?}` (`ok` is a required boolean; `error` required when `ok:false`) ⇒ `200 {call_id, status}`. Owner token only; a foreign token ⇒ `404 session_not_found`; a `call_id` that does not belong to the session ⇒ `404 tool_call_not_found`.
- CAS `pending → done|error` (the concurrent loser re-reads and follows the same rules). On the winning write, the `agent_tool_result` `run_events` row (`seq` from the shared allocator, stable `client_event_id`) and the `agent_api.tool_result` audit are written **in the same transaction** (audit `details` carry only ids/status/ok, never the result body).
- The winning write pushes the `agent_tool_result` event to connected SSE clients (best-effort after commit; reconnect replay covers missed pushes). It also wakes the in-process relay waiting on this call (`portal/src/agent-tools.js`), so the model receives the result immediately instead of waiting for the poll backstop (slice 3b).
- Idempotent on the same normalized result ⇒ `200` (no new event/audit); a different result for an already-resolved call ⇒ `409 tool_call_already_resolved`; an expired/cancelled call ⇒ `409 tool_call_expired` (row unchanged, late result audited as `agent_api.tool_result` with `status=timeout|cancelled`).
- Result body is clipped to 20 KiB (head 12 KiB + tail 8 KiB, UTF-8 byte-safe) before it enters the model context (§6.4).
- Who waits here (slice 3b): the portal executor relays every caller tool call the model makes — it writes the pending row (§2.18.5's `agent_tool_call` event is produced by that same transaction), waits up to 60 s by default, and turns a missing answer into a **tool error** for the model (the run keeps going). When the run ends for any reason (cancel, timeout, crash, shutdown, offboarding) its still-pending calls become `cancelled` and later results to this endpoint are rejected with `409 tool_call_expired`.

> Error envelope and common codes follow §1.1/§1.2; the surface-specific codes (`session_not_found`, `tool_call_not_found`, `run_in_progress`, `no_active_run`, `tool_call_already_resolved`, `tool_call_expired`) and the full shapes are in `docs/design/agent-api.md` §3. No session list endpoint in v1.

## 3. Projects

A project = a working directory inside the FDE container, `~/projects/<project>` (if a repo is associated it can serve as the repo directory; spec §2 terminology). All project endpoints only return / operate on the **currently logged-in user's** projects.

### 3.1 The Project object

```json
{
  "id": "p_8h2k",
  "name": "proj1",
  "repo_url": "https://git.<BASE_DOMAIN>/client-x/proj1.git",
  "root_path": "~/projects/proj1",
  "slot": 2,
  "template": "node",
  "created_at": "2026-09-12T08:30:00.000Z"
}
```

| Field | Description |
|---|---|
| `name` | unique within a user; `PROJECT_NAME_RE` restricts to `[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?` (same as the schema.sql CHECK, no trailing `-` allowed). **This rule only serves this retired, read-only `projects` table**: since P5 the hostname does not contain the project name (migration `0008-deprojectize.sql`), and the directory name is no longer constrained by it either —— the sole hard boundary on the directory name on the server side is "`~/projects/` first-level directory + no path traversal" (see the cwd-validation ground truth of `POST /api/sessions` in §4.2) |
| `repo_url` | optional repository address, **only as record / display metadata**; `null` when unset. The platform does not clone it and does not materialize the directory; Git credentials may be configured by the FDE themselves or delivered by an admin via the credential endpoint (spec §7.2/§12.2, user-space.md §4.1.1) |
| `slot` | project port-block index (the **old mechanism before P5**, which once determined the starting port of `4000 + slot*8`; port allocation is now unrelated to it, see spec §8.2) |
| `template` | project template (onboarding step 5 generates AGENTS.md etc., spec §7.2) |

> The project directory = `/home/<FDE_CONTAINER_USER>/projects/<name>` inside the container; the current container user is `erix`.

### 3.2 `GET /api/projects`

Paginated list (§1.3). Response `200`: `{ "items": [Project...], "next_cursor": null }`.

### 3.3 `POST /api/projects` —— retired (issue #242)

> **Status: `410 Gone`, `code='project_api_retired'`** (implementation: `routeApi` in `portal/src/http.js`,
> P5 "de-projectization" executed per the finalized [`directory-as-project.md`](../design/directory-as-project.md).
> The body kept in this section serves only as **a retirement note and migration guide**, not a callable contract.

**Why retired**: all three things the project-registration system was meant to solve (session ownership, run cwd, scaffolding) are now carried by **the directory itself**——
the `projects` table has **no write entry point at the application layer** (`createProject/renameProject/deleteProject` in `projects.js`
were deleted wholesale), and `port_allocations.project_id` has also been DROPped by migration `0008-deprojectize.sql`,
the "project → port" anchor layer disappeared with it.

**The replacement (directory-as-project)**:

| Retired endpoint | The current approach |
|---|---|
| `POST /api/projects` (create a project + allocate a project-level port in the same transaction) | **no project is created**: pass `project_id` to `POST /api/sessions` (= the directory name, semantically the cwd); the server resolves it as `~/projects/<name>` and `mkdir`s the directory; the session and run work directly in that directory (D8 revision: isolation unit = the project directory). **Ports are not allocated here either** —— the preview domains are pre-created by the platform at account opening as **a whole segment** (`scope='fde'`; since #246 ports are taken from the smallest unoccupied aligned block in the global pool `22000–29999`, default 10 per segment, spec §7.2 step 3 / §8.2), and inside the container are read from `~/.erix/ports.json` (the manifest is the single source of truth) |
| `GET /api/projects` | still callable, but is **archive read-only**: reads only the historical rows of the `projects` table and, after the `deleted_at IS NULL` filter, **returns an empty `items` normally** (a new DB / new user has no rows to begin with) —— this is expected behavior, not a fault |
| `PATCH` / `DELETE /api/projects/:id` | also `410`: renaming / deleting a project is handled by the FDE on the directory themselves inside the container (`git`/`mv`/`rm`); the platform no longer intervenes |
| `GET /api/projects/:id/ports` | `410` (§4.7): the FDE-level `~/.erix/ports.json` is the only port view |

Error responses:

| HTTP | code | Scenario |
|---|---|---|
| 410 | `project_api_retired` | calling any project **write** endpoint (`POST` / `PATCH` / `DELETE`), or the project-dimension port-list endpoint |

> Original (before P5): request `{name, repo_url?, template?}` → `201` returns Project + the `ports[]` allocated this time,
> errors included `400 validation_failed` / `409 name_conflict` / `409 port_quota_exceeded`.
> of which `port_quota_exceeded` was removed along with the "pre-allocate a whole segment at once" decision (§1.2 / spec §8.2),
> `name_conflict` and `validation_failed` retired together with the whole write endpoint.

### 3.4 `GET /api/projects/:id`

Response `200`: `{ "project": {...}, "ports": [] }`. **Archive read-only**: `port_allocations.project_id` was DROPped by migration 0008, project-dimension ports cannot be derived ⇒ `ports` is always an empty array (the F10 convention in `http.js`); for live allocation see the FDE-level `~/.erix/ports.json` (spec §8.2, retirement note in §3.3).

### 3.5 `PATCH /api/projects/:id`

> ⚠ **retired (P5 de-projectization)**: the implementation returns `410 project_api_retired` for this method (`portal/src/http.js`); the body below is the pre-P5 historical contract, for historical reference only, not to be treated as the current contract

Request (all optional): `{ "name": "proj2" }`.
Response **`410`** (current, `project_api_retired`); ~~`200`~~: the updated Project (pre-P5 history).
Errors: `409 name_conflict`; **renaming does not regenerate** the `hostname`/`url` of existing allocations —— the `<project-name>` in the hostname is **a snapshot of the project name at allocation time**; renaming only updates `projects.name` (the directory name in the container) and the hostname of run/endpoint **created afterwards**, while old hostnames stay reachable (bookmarks do not break, spec §8.5 immutability). Renaming does not write the route outbox (no hostname/url change); the update timing of `ports.json` and Traefik routes = **only creating/releasing an allocation** triggers it (spec §8.1, DB is the source of truth).

### 3.6 `DELETE /api/projects/:id`

> ⚠ **retired (P5 de-projectization)**: the implementation returns `410 project_api_retired` for this method (`portal/src/http.js`); the body below is the pre-P5 historical contract, for historical reference only, not to be treated as the current contract

Response **`410`** (current, `project_api_retired`); ~~`204`~~ (pre-P5 history). Deletion = reclaim all ports of the project (`state → released`) + write a route-outbox tombstone (same DB transaction, spec §8.2) + archive the project; Traefik routes are deleted by the file provider **asynchronously, idempotently** ("absent from the route table = unreachable").
Errors: `409 active_runs` —— there is a run in progress under the project, which must be stopped first.

---

## 4. Sessions and conversations (Sessions / Messages / Runs)

- `session` = a dialogue session (a UI concept); one session chains multiple `run`s (spec §2).
- a session has **at most one run in progress at a time** (derived from the serial semantics of "one session chains multiple runs").

### 4.1 The ChatSession / Message / Run objects

```json
// ChatSession
{
  "id": "s_3kd9",
  "project_id": "p_8h2k",
  "title": "fix the login page styling",
  "model": "deepseek-flash",
  "status": "active",
  "last_seq": 128,
  "active_run_id": "9d3b2f1e-....",
  "created_at": "2026-09-12T08:30:00.000Z",
  "updated_at": "2026-09-12T09:10:00.000Z"
}
```

| Field | Description |
|---|---|
| `status` | `active` \| `archived` |
| `last_seq` | the maximum `seq` already allocated for this session (messages and run_events **share one allocator**, schema.sql §3; the baseline for SSE reconnect replay, spec §10.2) |
| `active_run_id` | the id of the run in progress, `null` if none |
| `model` | **read-only, derived on read** (issue #1081): the `main_model_name` of the session owner's active FDE LLM binding (`fde_llm_bindings`, same predicate as the heartbeat); with no active binding ⇒ `null`. It answers "**which model the next run will use**", not "which one the current run is using" (`runs.model` is **a snapshot at claim time**, not the live truth reported by the runner; `run_start` is also not on the SSE whitelist ⇒ the running model never reaches the frontend as a live event). The `chat_sessions.model` column was **dropped** by incremental migration `0057-runs-model.sql` (#1088; before the drop the column was already legacy, neither read nor written; **the column drop carries a non-NULL pre-check guardrail**: in an old instance / another deployment, if the column still has historical values ⇒ the migration aborts outright instead of silently dropping the column, requiring manual export confirmation → clear → rerun, see that migration's header comment; the frozen baseline `schema.sql` still lists it, **the migration is authoritative**, see model.md §1.6) |

```json
// Message (§9.2 layer ①: the dialogue humans read)
{
  "id": "m_552",
  "session_id": "s_3kd9",
  "seq": 41,
  "role": "user",
  "content": "change the login button to the brand color",
  "synthetic": false,
  "attachments": [],
  "created_at": "2026-09-12T09:00:00.000Z"
}
```

> **`cancelled` appears only when it was "cancelled before start"** (issue #346): the user clicks stop **before the run starts** ⇒ that input has already landed in
> `messages` + the ledger, but the run never started (`termination.detail = cancelled_before_start`). The cancel path stamps that run's
> user row with `messages.cancelled_at` (non-empty = deletion marker), so the dialogue-stream DTO carries `"cancelled": true`.
> **the two sides deliberately differ**: on the engine side it is filtered out (`transcript-store.js#CANCELLED_INPUT_ENGINE_EXCLUSION`, acting on both
> the in-site `load()`/`loadRawRows()` and the internal endpoint `getSessionTranscript`) ⇒ the next run will not redo it as a pending todo;
> **the UI side does not filter**, the body stays visible and the frontend draws a strikethrough + "cancelled (not executed)" (`stream.cancelled.label`).
> unmarked messages **do not write this key** (absent ≠ `false`, same rule as `textualized_tool_call`), and it can only appear
> on rows with `role = "user"`.

> **`synthetic` must participate in rendering** (spec §9.2): a message with `role` `user` but `synthetic: true` is a synthetic message injected by judge/wrapup; the UI must mark it prominently (e.g. a "system-injected" badge) and must not render it as something the user said themselves.

```json
// Run
{
  "id": "9d3b2f1e-7c4a-4e2b-9f0a-1c2d3e4f5a6b",
  "session_id": "s_3kd9",
  "status": "running",
  "termination": null,
  "rounds": 3,
  "usage": { "input_tokens": 15230, "output_tokens": 2104 },
  "cost": null,
  "error": null,
  "model": "deepseek-v3",
  "started_at": "2026-09-12T09:00:01.000Z",
  "ended_at": null
}
```

| Field | Description |
|---|---|
| `status` | `queued` \| `running` \| `cancelling` \| `finished` \| `failed` |
| `termination` | passed through from the return value of `runToolLoop` when the run ends (see `run_end` in §5.3); `null` while running. The type is **an object** `{ "reason": string, "detail"?: string }`, and `persistence_failed` additionally carries `{ "operation": string, "phase": string, "sideEffect": string }` (erix-agent `src/loop/orchestrator.js:973-990`); **since 0.18.0** a terminal `reason === "failed"` may additionally carry `{ "errorCode": string }` (an engine additive field, upstream #176: the value is a classification code already on the error, or `unknown` when there is none; the value domain is defined by the engine, the host passes it through as-is and does not interpret its meaning). <!-- DRIFT:termination-reason:begin -->the set of `reason` values (erix-agent 0.18.0): `reason ∈ {end_turn, no_tool, stall, max_rounds_cap, judge_done, continuation_exhausted, final_guard_unverified, aborted, failed, persistence_failed}`<!-- DRIFT:termination-reason:end --> (basis: the 9 values of the typedef at `src/loop/orchestrator.js:511` + `persistence_failed` at `:973-977`; the single-source-of-truth constant `portal/frontend/src/lib/terminationReasons.ts`, aligned item by item with §5.3 and `docs/data/model.md` §1.7 by `portal/test/termination-contract.test.js`. `reflection_stop` in old docs is no longer an engine value and can only appear in historical rows.) |
| `error` | on failure it is `{ "code": "rate_limited", "message": "...", "retryable": true }`, structured like the inner layer of the §1.1 error envelope; `null` on success. For run-level error codes see §6 (⚠ this example was changed from `checkpoint_failed` to `rate_limited`: the former has been **no longer produced** since erix-agent 0.33.0 (#838 run snapshot retired), see §6.2; it is still a valid code in **old archives**, so that entry in the retryable-code set is kept) |
| `cost` | the accounting convention depends on Q1/Q4 ⚠️ awaiting the decision-maker's confirmation; P1 may be `null` |
| `model` | **issue #1088**: `runs.model` = a snapshot of the main-model name of the owner's active FDE binding **at claim time** (for the write see `model.md` §1.7) —— answers "which model **this** run used (at claim time)", and is **not** the truth reported by the runner (the runner does not report back; the difference **is not a hard cap** —— roughly one heartbeat period when heartbeats succeed consecutively, longer when a heartbeat fails and agentd does not refresh the cache ⇒ longer, and a startup timeout additionally fails open with a placeholder model name). No binding / dirty binding / historical rows before migration 0057 ⇒ `null` (not an empty string). ⚠ distinguish from the **session** DTO's `model`: that one is **#1081's derived-on-read value** (answering "which model the next run will use"), and **does not disappear when the `chat_sessions.model` column is dropped by 0057** —— dropping the column does not mean the DTO's model is gone |

> ⚠ **`rounds` appears in the JSON example above but is not returned today** [measured]: `handleGetRun` (`portal/src/http.js:5207`) selects `id / session_id / status / termination / usage / error / cancel_requested_at / queued_at / started_at / ended_at / model` (`:5213-5214`) and builds exactly those keys (`:5222-5231`) — no `rounds`, even though the column exists (`docs/data/schema.sql:204` `CREATE TABLE runs`, `:213 rounds`) and another read path does select it (`portal/src/internal.js:260`, the claim payload). So this is a **read-side contract gap**, not a migration need. This note is kept from the 2026-10-20 independent re-review of the judge analysis (a dated note, since deleted), which also corrected why it had been filed: the token display never depended on `rounds` — `usage` is already on this payload (`:5224`) [measured].

### 4.2 Session CRUD

| Endpoint | Request | Response |
|---|---|---|
| `GET /api/sessions?project_id=<id> [&page=&page_size=&exclude_macro=1&kind=main|subagent]` | optional filter by project, paginated (dual: **with `page`** → page-number pagination, `page_size` default 10 / cap 100; `exclude_macro=1` drops macro sessions server-side; **without `page`** → cursor) | `200 {items, pagination}` when `page` is present, else `200 {items, next_cursor}` |
| `POST /api/sessions` | `{ "cwd": "~/projects/<dir-name>", "title": "optional" }` (`project_id` is a P5 transitional alias, semantically just the cwd; **the `model` parameter is removed** (issue #1081) —— the session model is now derived on read from the FDE binding, so writing it would be read by nobody) | `201 { "session": ChatSession }` |
| `GET /api/sessions/:id` | — | `200 { "session": ChatSession, "messages": [Message...] (ascending by seq, pagination params same as §1.3), "last_seq": 128 }` |
| `PATCH /api/sessions/:id` | `{ "title": "new title" }` | `200 ChatSession` |
| `DELETE /api/sessions/:id` | — | `204` (archived, `status → archived`; `409 run_in_progress` when a run is in progress) |

**the `cwd` validation ground truth (P5, corrected by issue #284; implementation: `CWD_RE` + `validateSessionCwd` in `portal/src/sessions.js`)**:

- the form must be `~/projects/<name>`, with `<name>` being **a first-level directory** (must not contain `/`) —— path traversal is blocked by exactly this rule;
- `<name>` being `.` / `..` / containing control characters (`\x00-\x1f`, `\x7f`) ⇒ `400 validation_failed` (`details.field='project_id'`);
- **no restriction on character set or length**: underscores, dots, Chinese, spaces, over 63 characters are all accepted (the free naming right for user-created directories inside the container;
  real-DB existing names like `~/projects/demo_app`). The `chat_sessions.cwd` column has **no CHECK at all**, and the server does not tighten it by
  "DNS label" —— since P5 the directory name does not enter the hostname (migration `0008`), so there is no such constraint source;
- when the directory does not exist the server `mkdir`s it (permission convention same as the workspace directory; if it already exists it is reused idempotently, not recreated).
- **the frontend "+ new directory" form has another stricter layer of rules**: `DIR_NAME_RE` (`portal/frontend/src/lib/constants.ts`,
  `^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$` = lowercase letters/digits/underscores/hyphens, must start and end with an alphanumeric, ≤63).
  it **only constrains new creations**, and does not affect selecting an existing directory inside the container from the directory dropdown (even if the directory name contains other characters).

**`session.compaction` (#451: the read-side observation surface of the engine's `compactionStats`, **the key is absent rather than zero**)**

the return value of the engine's `runToolLoop` carries `compactionStats` (the typedef is in erix-agent `src/loop/orchestrator.js`),
**one per round**, written as-is into `transcript_rounds.record.compactionStats`; this site had never consumed it before (`runner/worker.js`
only passes through `termination`/`usage`/`rounds`/`finalText`), so "is compaction actually working" could only be guessed by SQL —— a real-DB
2026-11 **[measured]** among 82 round records carrying stats the TTL layer had `triggered=75` / `tokensSaved=314518`, while both ledgers wrote
"TTL not triggered" (the criterion was wrong: the TTL layer **does not emit** `compaction` events, it only writes `compactionStats`).

the `session.compaction` of `GET /api/sessions/:id` (**zero DDL, read-side aggregation**, sharing
**that one** `transcript_rounds` scan with the folded facts of `projectSessionMessages` ⇒ the number of queries stays unchanged):

```json
{ "rounds": 82, "layers": { "ttl": { "triggered": 75, "tokensSaved": 314518 } },
  "tokensSaved": 326863, "lastRound": 57 }
```

| Key | Convention |
|---|---|
| `compaction` (the whole key) | **absent = this session had not a single fold** (not 0 times): there is no valid `compactionStats` at all, or every layer has `triggered === 0` ⇒ the key is not given |
| `rounds` | the number of rounds with at least one layer `triggered > 0` (deduplicated by round number) |
| `layers.<id>` | **only lists layers with `triggered > 0`** (`foldLlm.triggered === 0` ⇒ no `foldLlm` key); `id ∈ {ttl, slidingWindow, foldStatistical, foldLlm, anchors, enforceSize}` (= the engine's `COMPACTION_PIPELINE` order, whitelist: a new layer appears only after the host adds its id + wording) |
| `tokensSaved` | the sum of `tokensSaved` over the layers **that are listed** |
| `lastRound` | the round number of the last fold (key absent if none) |

dirty-data handling (**never let one bad round record turn the whole session DTO into a 500**): `compactionStats` is not an array / `layers`
is not an object / `triggered` is not a "non-negative safe integer" / `tokensSaved` is not a finite non-negative number ⇒ **skip that entry and count it** (the skip count
is given to the caller only in the return value, **not in the DTO**), and the other rounds are aggregated as usual. Iterate as an **array** (do not assume the length is always 1; today it is 1 entry per round,
that is a **[measured]** fact, not a contract).

frontend placement: append a line under the existing status line in the session header (`.session-stats` in `StreamPanel.vue`)
`this session compaction — TTL folded 75 times (saved 314.5k tokens) · …` —— **do not create a new panel**, do not enter `.syserr` (compaction is normal work,
not a fault), and token counts go through the existing `formatTokenCount` (`lib/compactionSummary.ts` narrows the DTO, the template never touches dirty values).

**`session.folds[]` (#816 step ②: session-level fold index, **always present (`[]` when there are no folds)**)**

the fold facts previously **only went out via `messages[].folded.facts`**, and `messages` is a **window** of `ORDER BY seq DESC LIMIT n`
(`MESSAGES_PAGE_LIMIT = 100` on the frontend, lazy-loaded upward via `next_cursor`) ⇒ when a fold happens outside the window, the frontend receives not a single byte.
whereas `transcript_rounds` is scanned **whole-session** (`getSession`'s `SELECT … ORDER BY round ASC, append_seq ASC`, no window),
and `session.compaction` (#451) is already session-level —— so the fold index can be **derived from the same scan, with zero new SQL** (the fourth product of `collectTranscriptFacts`
the fold facts / compaction aggregation, using the same `recordForProjection`).

```json
"folds": [
  { "round": 12, "from": 1, "to": 5, "rounds": 4, "title": "survey the store layer", "origin": "semantic", "truncated": true },
  { "round": 30, "from": 6, "to": 9, "rounds": 3, "title": "wire in authentication", "origin": "semantic" }
]
```

| Key | Convention |
|---|---|
| `folds` (the whole key) | **always present**: `[]` when there are no folds. ⚠ **different** from `session.compaction`'s "the key is absent rather than zero" —— `folds` is a **list**, an empty list is itself the complete answer; `compaction` is an **aggregate object**, and being absent is what means "not a single stat". **Do not "unify" the two into the same absence semantics** |
| each entry's field convention | **reuses the same yard as `messages[].folded.facts`** (`foldedFactsFields`, no second copy written): `title` (trim) / `summary` / `origin` (whitelist) / `toolCalls` (cleaned item by item) / `summaryDropped` / `titleFallback` / `truncated` (= `foldedFacts.truncated === true`), **each subkey is not written when it cannot be obtained** (no `null`/`false`/`0`/empty string) |
| `round` | the **record round number** of this fold (`transcript_rounds.round`), distinct from the `from`/`to` below (the folded-away interval) |
| `from` / `to` / `rounds` | the **round interval** the fold covers (taken from `foldedFacts`, through the safe-integer convention) |
| sort order | **`from` ascending** (oldest first), same `from` sorts by `round` ascending (those whose `from` cannot be obtained sort last, in practice already removed by the removal rule below) |
| dedup | multiple entries for the same `(from, to)` (the engine may record twice) ⇒ **keep only the one with the largest `round`** (latest record = the accumulated truth) |
| removal | if either the `from` / `to` head cannot be obtained (not a safe integer) ⇒ **that entry does not enter the array** (without boundaries it cannot be drawn, no half-segment given) |

data source and presentation: it is the data source for the **resident fold bar** in the session header (not limited by the message window), and each manages its own thing alongside the inline-expanded `messages[].folded.facts` (this ticket does **not touch** `folded.facts`).

**the `messages[]` display fields of the dialogue-stream DTO (`GET /api/sessions/:id`)**

on the assistant anchor, besides the host metadata (`id`/`run_id`/`seq`/`role`/`content`/`synthetic`/`attachments`/`created_at`),
it also carries the display fields of this repo's projection `projectTranscriptForDisplay` (`portal/src/display-projection.js`, see the file header for its source) (issue #188/#189: **verbatim, passed through under the original names, present when there is a value,
the key is not written when there is none**): `toolCalls[]`, `reasoning`, `blocks`, `turnKeys`, `folded`.

| Field | Source | Convention |
|---|---|---|
| `messages[].toolCalls[]` | engine projection | `{key, name, id?, argsSummary?, resultPreview?, isError?, executionStatus?}` (the preview length is set upstream) |
| `messages[].toolCalls[].durationMs` | **carried by the engine projection** (issue #283 / #303) | milliseconds. erix-agent's official projection brings it out when the result block's `erix.durationMs` is a finite number (`DisplayTurn.toolCalls[]` carries it); **the projection not carrying it = unknown ⇒ the key does not appear in the DTO** (no `0`, no `null`, and no faking a duration from a time difference). #303 (after erix-agent 0.34.0 retired the old key `duration`) removed the branch "projection default ⇒ fall back to the host's `tool_calls.duration_ms`" —— the duration has only this one source, the host no longer backfills values for old records. |
| `messages[].folded.hasSummary` | **host-determined** (issue #390-A) | boolean. **this key is not an upstream field**, it is computed by `portal/src/session-view.js` from the fold row's own `record.summary` shape: the upstream contract (erix-agent `src/store/file.js:25`) is `summary?:{action:string,note:string}|"missing"` ⇒ only `{action,note}` with at least one field non-empty counts as "having a real summary"; the literal `"missing"` (all 17/17 fold rows in production have this value), a missing key, and an empty shell all count as "none". Its presence convention is bound to `round`: **if the round number cannot be obtained, the whole key is not carried** (absent = the frontend "does not know"; it must not be treated as `false` and wipe out the old data's expand control). Its role when present is: when there is no real summary, the summary area merely restates the banner title in different words ("compacted rounds 1–94" vs "early rounds 1–94 folded."), and the frontend accordingly does not draw the expand control. |
| `messages[].folded.facts` | engine `record.foldedFacts` (issue #565 / #897, the host only cleans item by item, does not re-derive) | **a nested key** (not 8 flat keys): passes the structured facts already in the ledger through into the DTO, for the fold-presentation redesign (one line "range · title · tool footprint") to consume directly. Every subkey **all absent = does not know**: `title?string` (the engine already stripped the marker and clipped to 60 chars, as-is) /`summary?string` (the description the model gave) /`origin?` ∈ whitelist `['mechanical','semantic','host']` (anything outside the whitelist gives no key) /`from?number`·`to?number` (given only when a safe integer) /`rounds?number` (given only when a safe positive integer) /`toolCalls?:{name:string,argsSummary?:string}[]` (cleaned item by item: `name` is accepted only after a non-empty trim, an empty `argsSummary` does not carry that subkey; after cleaning, empty ⇒ no `toolCalls` key rather than `[]`; no truncation, no rewriting of content) /`summaryDropped?:true`·`titleFallback?:true` (given only when `=== true`). Each subkey when it cannot be obtained is **not written**, never written as `null`/`false`/`0`/empty string; `foldedFacts` is not an object or is an array ⇒ **the whole `facts` key does not appear**. `summary`/`summaryDropped`/`titleFallback` are read points reserved for #897 that the engine is about to land (naturally absent on 0.33.0, and once the engine adds them this site needs zero change to use them). ⚠ `facts.summary` (the description the model gave) and `summaryText` (= `foldedFacts.text`, the replacement body) are **two different things** and must not be merged into one key. |

- **old-data convention**: the engine projection gives a duration only when the result block carries `erix.durationMs`; **old records (the batch the engine never wrote `erix.*` for at the time) simply omit the key** (no synthesis, no 0, see the 7th line of §5.3 and erix-agent #285) ⇒ **the `durationMs` key does not appear in the DTO**,
  no `0` written, no `null` stuffed in; the frontend accordingly does not render a duration (rather than showing `0ms`). Old data **cannot be backfilled**.
- **data-fetching surface**: since #303 `durationMs` comes only from the official projection; `getSession` **no longer** goes to `SELECT ... FROM tool_calls` for the duration (the old host fallback fetch was deleted).
- **frontend merge rule**: a duration already obtained via the realtime path (the `tool_result` event) takes priority, and the projection value fills in only when the card's existing `dur` is empty ——
  the same call will not change its display because of a refresh.

**The title model (issue #114 revision)**:

- **the default title = the first user message truncated** (zero LLM): when `POST /api/sessions/:id/messages` creates the first `user` message, if the session `title` is empty and `title_source='auto'`, take the first 30 chars of that message (append `…` when truncated) into the DB, and push a `session_updated` (the list title is in place immediately). A non-empty title is left untouched idempotently; **decoupled** from the `ERIX_SESSION_AUTO_TITLE` switch (still takes effect when the switch is off).
- **manual rename** (§4.2 `PATCH`) and **AI rename** (§4.5a) set `title_source='manual'`: no automated flow may overwrite it.
- **#88 auto-naming is off by default**: `ERIX_SESSION_AUTO_TITLE` is not in effect by default (a run no longer auto-names at its terminal state), set env `1` explicitly to turn it back on; the switch being off does not affect the default title truncation.

### 4.3 `POST /api/sessions/:id/messages`

Send a user message and start a run. **For multi-turn dialogue the host side must explicitly pass this turn's user input to the engine as `task`** (spec §13.2-4); the frontend need not care.

Request:

```json
{
  "content": "change the login button to the brand color",
  "attachments": []
}
```

| Field | Description |
|---|---|
| `content` | required, a non-empty string, **≤ 100,000 characters** (the business cap; over the limit `400 validation_failed` + `details.field='content'`) |
| `attachments` | optional, an array, elements `{ "kind": "file\|image", "path": "<in-container path>", "name": "..." }`; P1 only supports referencing paths already existing inside the container |

> **Two-layer caps (issue #677)**: the **business cap** `content` ≤ 100,000 characters (`MAX_MESSAGE_CONTENT_LENGTH` in `sessions.js`), over the limit ⇒ `400 validation_failed` and `details.field='content'`; the **transport cap** the whole request body ≤ **1 MiB** (`MESSAGE_BODY_LIMIT` in `http.js`), over the limit ⇒ `413 payload_too_large` and `details.max_bytes` = this endpoint's cap. The two layers are tiered and do not false-trigger each other: a Chinese `content` filling the business cap is about **300 KB** (UTF-8, 3 bytes per character), far above the site-wide default **64 KiB** transport gate, so this endpoint and §4.3a are separately relaxed to 1 MiB (constraint: > business cap × 3 and ≤ `MAX_ROUND_BYTES`), so that the "content too long" business error is actually reachable (rather than being hit by the transport layer's 413 first).

Response `202` (accepted; the run executes asynchronously, progress goes over SSE):

```json
{
  "message": { "id": "m_552", "seq": 41, "role": "user", "...": "..." },
  "run": { "id": "9d3b2f1e-...", "status": "queued", "...": "..." }
}
```

Errors:

| HTTP | code | Scenario |
|---|---|---|
| 400 | `validation_failed` | content is empty / exceeds 100,000 characters (`details.field='content'`) |
| 413 | `payload_too_large` | the whole request body exceeds **1 MiB** (`MESSAGE_BODY_LIMIT`); `details.max_bytes` = this endpoint's cap (distinct from the site-wide default 64 KiB) |
| 404 | `not_found` | session does not exist / does not belong to the user themselves |
| 409 | `run_in_progress` | the session already has a run in progress |
| 409 | `llm_model_not_found` | **the bound model no longer exists in the gateway** (#261014 slice B2): a configured slot's `model_info.id` in the owner's active binding is not in the gateway's `/model/info`. `details` = `{slot, model_id}`; for the criterion / selection rationale see §1.2. Pre-check location: after body validation and the idempotency placeholder, and **before opening the business transaction and writing the transcript** (issue #905: since #905 these two criteria live inside `sessions.postMessage`, the single exit that writes `runs`; the positional semantics were not changed by a word) ⇒ on failure it **leaves no user message, does not enqueue the run, and does not pin the failure into the idempotency ledger** (takes the `release` path, the same key may be retried as-is). When the gateway is unreachable it lets through (the message is sent as usual); with no active binding the next `llm_not_configured` is responsible. **But #802 [measured]**: the criterion of `llm_not_configured` is "no FDE binding **and** no enabled text provider+model" ⇒ **when the catalog has an enabled text model this 409 does not fire**, so an account with no binding still creates a run and only explodes at the execution layer into a raw upstream `404 page not found` (`error.code='not_found'`, `retryable:false`); the diagnostic anchor = the run's terminal `termination.detail === 'no_llm_binding'` and that `no_llm_binding:` warn at the execution layer (probing and dev fixing techniques ⇒ `docs/testing.md` §1.3 items 8/9; not promoted to a hard 409 at run creation = a product criterion, unchanged) |
| 409 | `no_active_container` | pull-model supplementary branch: this user **has never had any container record** (no non-removed rows in containers, cannot determine run ownership and enqueue target) —— the precondition for persisting-and-202 is that a container row exists (runs.container_id non-empty); an existing but offline container is not affected by this code (§6.3) |
| 429 | `rate_limited` | this user's LLM quota is known exhausted (confirmed by the last run), rejected directly to avoid burning more quota (§6.1) |
| 503 | `container_unreachable` | ⚠️ push-delivery mode only (awaiting the decision-maker's confirmation): the FDE container is offline/unreachable and **produces no** message/run record; the pull model (terminal state) persists-and-202 and does not return this code (§6.3) |

> Supports `Idempotency-Key` (§1.4): resending the same key after a network drop returns the first `message`/`run`, producing no duplicate message. Implementation convention: TTL 24h; **claim first then execute + merge the accounting into the business transaction** (an `in_progress` claim → inside the business transaction `record()` turns it to `done`, in the same COMMIT, hence "at most one side effect per key (accounting and business writes in the same transaction)"); `claim_token` owner fencing invalidates the late accounting/release of an old holder that has been reclaimed (§1.4); same key with a different payload → `409 idempotency_key_reuse`; concurrent same key not yet converged (claim < 5 minutes) → `409 idempotency_conflict` (`retryable: true`, retry later to get the first result); the replay path does not repeat side effects (does not wake the runner again).

### 4.3a `POST /api/sessions/:id/queued-inputs` (issue #370: speaking while running)

Hand in a message while a task is running. **One endpoint, decided by the server**: within the same transaction it reads "does this session have an active run"; if yes ⇒ enqueue, if no ⇒ send directly (reusing all of §4.3's semantics). The frontend is **not allowed** to first look at `running` itself and then decide which endpoint to call —— that would degrade to a 409 in the case "the run happens to end at the moment of clicking send", dropping the message on the floor (pi's source comment calls this *strand a message in an idle queue*; this endpoint's atomic fork exists precisely to plug it).

Request:

```json
{ "content": "go slower, describe the plan before acting", "attachments": [], "kind": "steer" }
```

| Field | Description |
|---|---|
| `content` / `attachments` | **the exact same rules as §4.3** (the same `validateMessageBody`), the two-layer caps also same as §4.3: `content` ≤ 100,000 characters (the business gate, over the limit `400 validation_failed` + `details.field='content'`), the whole request body ≤ **1 MiB** (the transport gate `MESSAGE_BODY_LIMIT`, over the limit `413 payload_too_large` + `details.max_bytes`) —— this endpoint and §4.3 share the same `readJsonBody(req, MESSAGE_BODY_LIMIT)`, the two layers are exactly consistent |
| `kind` | `"steer"` (**turn**: stop after the current round finishes, continue with this message) \| `"follow_up"` (**queue**: after the current task ends normally, send in order). Default `steer`. Other values → 400 |

Response `202` (the same code as §4.3: both paths are "accepted, the rest happens asynchronously" —— the direct-send path waits for the runner to claim it, the enqueue path waits for the terminal-state delivery), two shapes (**the frontend must recognize both**):

```json
{ "posted": { "message": { "…": "…" }, "run": { "id": "…", "status": "queued" } }, "queued": null }
{ "posted": null, "queued": { "id": "…", "kind": "steer", "content": "…", "position": 7 } }
```

Errors:

| HTTP | code | Scenario |
|---|---|---|
| 400 | `validation_failed` | content empty / `kind` not in the whitelist |
| 404 | `not_found` | session does not exist, does not belong to the user, or is archived |
| 409 | `queue_full` | the number of undelivered items has reached the cap (`MAX_QUEUED_INPUTS_PER_SESSION` = 20). `details.limit` gives the concrete number |
| 409/429/… | same as §4.3 | the **direct-send branch** passes through §4.3's error surface as-is (LLM unbound, model drift, quota…), not re-wrapped |

Behavior convention (must-read before changing the implementation):

- **enqueueing only writes `queued_inputs`**, never writes the `messages` anchor row, never calls `appendUserInputTurn` early. The body's truth is in `transcript_rounds` (§4.7 / #77 P3 PR②b B2); landing the transcript early means letting **words not yet spoken** enter the model context and be rendered as sent. Only at delivery does it go through §4.3's single send path.
- `kind='steer'` does two extra things: records `interrupted_run_id` = the active run at that moment, and stamps that run with `cancel_requested_at`, **but `runs.status` stays `running` (does not enter `cancelling`)**. Reason: `cancelling` is the switch for "the worker immediately SIGKILLs the running tool" (process-group kill, §4.5), whereas a steer wants "finish this round then stop". Who stops and when, see `steer_request` in §9.12 and the runner's §"round boundary".
- The cap is only counted on the path that really enqueues; the direct-send branch does not consume this number.
- Supports `Idempotency-Key` (§1.4, same ledger as §4.3), and the accounting is merged into the enqueue transaction.

### 4.3b `DELETE /api/sessions/:id/queued-inputs` (recall the whole queue)

Hand back to the user all of this session's **undelivered** messages (= pi's `clear_queue`). Returns `200`:

```json
{ "recalled": { "steering": ["go slower"], "follow_up": ["rename the title after finishing"] } }
```

- **only the whole queue, no single-item deletion**: single-item deletion would race with the delivery side's claim (pi likewise offers only the `clear_queue` action).
- The state transition is `pending → recalled`, **no hard delete** (keep a row for a person to check "what he said that never went out").
- Leave those already in `delivering` **untouched** —— it has already become a run being created, and clearing it now would spit already-spoken words back into the input box.
  **Exception: a stale claim** (a row in `delivering` but whose `claimed_at` is earlier than `CLAIM_STALE_MS`) **is recalled**:
  claiming and creating the run span two commits, and one crash in between leaves it stuck in `delivering` (neither delivered, nor recallable, yet still counted in the cap),
  and with no subsequent run what the user sees is "1 item still in the queue" with no reason at all —— that is exactly "message evaporation".
  Recall and dequeue use **the same** staleness yard, no new constant.
- The frontend refill convention follows pi: the recalled text first, the user's already-typed draft after, with a blank line between.

> The `session.queued_messages` of the session detail `GET /api/sessions/:id` = `{steering:[{id,content}], follow_up:[{id,content}]}`, the **single refill source** for the queue after a refresh / across clients / after a reconnect (mounted at the DTO exit, not fetched inside `sessions.getSession` —— see that comment for the two reasons: the dependency direction and "only the detail needs it"; a failed snapshot fetch degrades to an empty queue rather than dragging the detail into a 5xx) (§5.3 type 17 `queue_update` is live-only and not persisted). additive: an old client simply does not read it, an old backend not carrying it ⇒ the frontend degrades to an empty queue.

### 4.4 `GET /api/sessions/:id/events` (SSE)

The realtime event stream, see §5 for details.

### 4.4a `GET /api/sessions/:id/events/history` (issue #89: run_events display-class event history)

The **read-only history path** for the frontend to rebuild tool cards / judge panels after a refresh (aligned with pi-web's "transcript is the truth": history and realtime go through the same rendering entry).

- **Relationship to SSE**: an independent REST path, does not affect the §5.2.3 first-connection-no-resend / reconnect-resend semantics.
- **Whitelist**: only returns display-class events (`tool_use` / `tool_result` / `judge` / `round*` (round_start/round_end/attempt/recovering/recovered) / `compaction` / `final_guard` / `forced_final` / `model_metadata_missing` (the diagnostic event added in erix-agent 0.18.0, upstream #182; the frontend `useEventStream.ts` routes unknown/diagnostic types through `default` and ignores them neutrally, never rendering them as an error) / **`attempt_killed`** (#288: a host event portal synthesizes itself —— pushed in realtime via the session SSE, if it were not in the whitelist you would get "present in realtime, gone after a refresh", exactly one of the two visibility inconsistencies this whitelist is meant to eliminate) / **`tool_replay_decision_required`** (#288 defect C: on crash recovery a suspended tool **was not replayed**, an additive engine LoopEvent reported via runner U3 —— the moment it appears is exactly when the user refreshes the page to see "what happened to my run", and non-replayable is nastier than not pushing it) / **`persistence_error`** (#371-A: a warning of engine persistence failure, going through `diagnostics.error` and **not** `onEvent` —— this site previously did not pass `diagnostics`, on real machines the whole DB has **0 rows** of this type, so non-fatal degradation was completely invisible; the frontend only renders `fatal === false` as a neutral separator row, the fatal one is still handled by `run_end`'s `persistence_failed`); **types 18~21 (issue #421)** `compaction_strategy_fallback` / `persistence_capability_degraded` / `resume_journal_skipped` (`model_metadata_missing` had already been listed back at #182) —— the family the engine promised but this site previously could not subscribe to, and if not included you again get "absent in realtime, absent after a refresh too"; whereas **`run_outcome` (type 22) is an explicitly-not-included one with its reason written down** (overlaps with `run_end` and has no reader, reconciliation test: `portal/test/event-surface-contract.test.js`); **type 28 `host_steer_injected` (the only LoopEvent added by erix-agent 0.32.0, #499) is likewise explicitly not included** —— this site does not pass `capabilities.hooks.nextUserTurn` ⇒ structurally the event is not produced, subscribable (the watermark advances) but does not paint a row, is not replayed, and is not delivered (same reason as `run_outcome`, pinned in the same reconciliation test's exemption table; only adding the frontend `EVENT_TYPES` without writing the decision would be judged red by its S2); runtime-semantics events (`run_end` / `usage` / `checkpoint` / `assistant_delta` / `reasoning_delta` / `tool_call_delta` / `heartbeat` etc.) are never delivered —— history replay must not drive the frontend's runtime state machine. **The #502 supplement**: three fragment-type events are **not persisted at all** since this ticket, so "not delivered" doubly holds for them (not in the table + not listed in the whitelist); `tool_call_delta` is the only type **removed from the whitelist** by this ticket (it used to be in, and the reason for removing it is "the row is gone", the shaped arguments are in `tool_use.input`), the removal reason must be written —— the frontend `HISTORY_REPLAY_TYPES` aligns with it item by item, reconciled by `portal/test/event-surface-contract.test.js`. **The #425 consumer-side supplement (zero backend change)**: the `round_end` payload in the whitelist carries `usage` (this run's cumulative truth), and the frontend's momentum state machine consumes **only** its two display quantities `usage` and `context_window` (and marks the registered run directly as ended); all other fields and all other history frames still never drive runtime state ⇒ after a hard refresh "how many tokens the last run used / how big the window is" is still there, while the round number, duration, rate, and phase are still not rebuilt. **The #243 supplement**: **type 29 `textualized_tool_call` is added to the whitelist** (this site's own, synthesized within the terminal-state transaction) —— what it says is exactly "come back after a refresh to see what this delivery produced", and not including it would be "present in realtime, gone after a refresh", exactly the visibility inconsistency this whitelist is meant to eliminate.
- **Pagination** (§1.3 keyset): by default takes the latest `limit` items (returned ascending, `limit` defaults to 500, capped at 2000); `before=<seq>` takes an earlier batch; a non-null `next_cursor` means there are earlier batches.
  - **There is only one cursor field on the wire**: `next_cursor`. That internal `hasOlder` in the backend (computed by fetching one extra row in the main window) **is not put on the wire**;
    the names `has_old_events` / `hasOldEvents` appear **nowhere in the code** (checked live 2026-11-16:
    `grep -rn "has_old_events\|hasOldEvents" portal/src portal/frontend/src runner` ⇒ **0 hits**; whenever this word appears in this section or the ledger it
    is only **saying that it does not exist**) ⇒ a client may only continue paging via `next_cursor`, with no third field to guess
    (verified during the issue #514 rework; do not change the client based on the memory that "there is probably a has_old_events").
  - **The three sources of `next_cursor`** (issue #514 rework, 1st item of the second audit; implemented in `http.js#handleSessionEventsHistory`):

    | This page's state | Cursor taken from | Why |
    |---|---|---|
    | has real whitelist rows (a normal page) | the `seq` of this page's **oldest real event** (and `hasOlder` is true) | a page belongs to its real events: pushing the cursor outside the page boundary would **skip real events**, nastier than dropping a separator bar |
    | **zero whitelist rows** and candidate discovery was truncated by `LIMIT` (a tail page of the session) | the **smallest `seq`** among the discovered `run_end` rows | an "empty page" is not the bottom, it means "there is still content below the cursor, it just happens to be all non-whitelist events"; not giving a cursor ⇒ that truncated batch **never has a reachable page**. The window of such a page is **`[0, before)`**, and two requests with different `before` **overlapping on the same tail segment is the nature of cursor paging**, not eliminated —— no-duplication-no-omission is guaranteed by **strictly decreasing cursor + a frontend idempotency key** (the live-read coordinates and reasons, see §4.4a-2) |
    | zero whitelist rows and discovery was **not** truncated | `null` (truly the bottom) | the discovery query takes one extra **probe** row under the same convention as the main window (`LIMIT limit + 1`) ⇒ "is there anything older" is a fact rather than a guess of "it happened to return `limit` rows", and you may not run one extra empty page |
    | **a non-empty page with no older whitelist row** (the oldest page) and **there is still a `run_end` below the page boundary** | the `seq` of this page's oldest real event (= `pageLow`, **not** `pageLow - 1`) | issue #561: on such a page `whitelistCursor` is always null (no older whitelist row), and `tailCursor` is also always null (the page is non-empty) ⇒ the cursor goes null on the spot, and the `run_end` **older** than `pageLow` never has a reachable page. The current convention = first fire an **existence probe below the page boundary** (`SELECT 1 … seq < pageLow … LIMIT 1`, `http.js#hasTerminalRunBelow`): present ⇒ hand over `pageLow` (the next page's window `[0, pageLow)` and this page's `[pageLow, before)` **strictly do not overlap** ⇒ no real event is skipped, and that page must be empty ⇒ going through the existing empty-page discovery path); absent ⇒ `null` as before, without sending one extra request |

  - **What the client actually pages on (read live 2026-11-16, do not write from memory)**:
    | Field | Where it lands | Semantics |
    |---|---|---|
    | the `next_cursor` of `GET /api/sessions/:id` | `workbench.ts:1106` → `olderMessagesCursor` (declared at `343`) | decides "**whether to keep paging**": the entry gate of `loadOlderMessages()` is it (`if (!sid \|\| cursor == null \|\| olderLoading) return false` at `1129-1130`), and the `v-if` of the "load older messages" button is also it (`StreamPanel.vue:441`) |
    | this endpoint's `next_cursor` | `workbench.ts:1107` → `olderEventsCursor` (declared at `344`) | decides "**where the earlier event pages start**": `1137-1140` uses it to build `?before=`, and `1145` is then overwritten by this response |

    ⇒ if **either of the two cursors is null the event paging stops**, and what this ticket changed is **the latter** (the server gives a continuable `next_cursor` on a tail page).
    The former is not decided by this endpoint, so the audit red line "only changing the cursor while letting the paging condition fall through = not fixed" must hold on its own: checked live `sessions.js:607-612`
    —— `POST /api/sessions/:id/messages` writes a `messages` row (`role='user'` anchor row) before enqueuing the run on every input ⇒
    on the "rapidly clicking cancel / batch-clearing the queue" tail segment **every run is paired with a user message row**, the message cursor is still non-null on that segment ⇒
    the client keeps paging ⇒ the event cursor this ticket adds really gets consumed. **The registered boundary**: if a tail segment has not even a user anchor
    (pure host injection and the like, a path this site currently does not have), the message cursor goes null first, and no matter how good the event-side cursor is it will not be consumed —— that is the frontend's
    paging gate's surface (to change it you would have to let `loadOlderMessages` continue on "only the event cursor" as well); this ticket does not touch it, written down here.
- **Size guard**: string leaf values in the payload are uniformly truncated to 2000 characters (`tool_use.input` / `tool_call_delta.arguments_delta` can be very large), the JSON shape stays legal.
- **Auth**: same as `GET /api/sessions/:id` (session cookie; non-owner / does not exist → `404 not_found`, does not leak existence).

#### 4.4a-1 the synthesized item `partial_output` (issue #300 / form M #502: the partial body of an aborted / failed run)

defect: the catch at `runner/worker.js:1182` fixes `final_text: ''` ⇒ a stopped / failed run has **zero assistant
anchors** in `messages`, and the dialogue body is by nature rendered from anchors ⇒ on the interface this run's **body area is a blank** (the tool cards are there, the body is not).
Its **already-spoken words** must be recovered from elsewhere, and you **may not** mint a new kind of persisted row for it —— that one sentence is exactly form M's conclusion.
A pure host-side read-only rebuild: does not touch `runner/`, does not consume `err.finalText`, does not write `messages`.

**There are only two sources of body text (both are already-existing durable facts, the core of form M)**:

| # | Source | Which segment it covers | Who writes it |
|---|---|---|---|
| 1 | the `payload.final_text` of `type='round_end'` in `run_events` | the final draft of **each round that already ran to completion**, concatenated in `seq` **ascending** order | the engine's fact ledger, the write side has always been writing (the U3 persistence path in `internal.js`) |
| 2 | the `payload.partial_text` of `type='run_end'` in `run_events` | **the half-round that was stopped** (the segment that had not yet produced a `round_end`) | portal writes it in **the same INSERT that synthesizes `run_end`** as extra keys (`internal.js#runEndPartialKeys`, shared by the six terminal-state points; the criterion, see §5.4) |

if both places have nothing ⇒ **no longer fall back** to "go fish the fragment rows back and aggregate" (fragments are no longer persisted, see the #502 subsection in `docs/data/model.md`),
instead give one **placeholder synthesized item** (item 3 of the "existence criterion" below).

**Existence criterion (at most one synthesized item per run)**:

| # | Condition | Why |
|---|---|---|
| 1 | the run is **a candidate of this page**: its `run_id` appeared among the window's whitelist rows, **or** there is its `run_end` row within this page's seq window (issue #514: a run that was "cancelled from `queued` before ever starting" writes only one `run_end` row, casting zero shadow among whitelist rows ⇒ under the old criterion it gets neither a body item nor a placeholder item) | if neither path hits ⇒ not even the candidate-determination query is sent (zero candidates zero extra queries, the cost red line unchanged) |
| 2 | `runs.status IN ('finished','failed')` **and** the run has **zero assistant anchors** (any row with `role='assistant'` in `messages`, **including `synthetic = true`**) | `queued`/`running`/`cancelling` are not terminal states —— "mark it aborted while it's still running" is a newly-invented misleading; **a run that has anchors must never be rendered again** (a duplicated body is exactly this pit, and also why `partial_text` is written only when there are **no anchors**; the two criteria are structurally identical word for word) |
| 3 | the two sources concatenate to **non-empty** text ⇒ a body item; **both empty** ⇒ a **placeholder item** (`text: ''` + `placeholder: true`) | the placeholder is the landing point of #278 "must not leave a blank": when this run kept not a single character, the interface still needs a neutral hint line rather than an empty bubble. **Note the placeholder is emitted only here**; the SSE resend path does **not** emit placeholder frames |

Fields (**the same shape as existing event items**, the frontend needs no branch to recognize a "new shape"):

| Field | Type | Convention |
|---|---|---|
| `seq` | number | the run's **global** `MAX(e.seq)` (`SELECT MAX(e.seq) FROM run_events e WHERE e.run_id = r.id`, **not constrained by the `before` pagination window**; **not newly allocated**, does not occupy `chat_sessions.last_seq`) ⇒ its position lands at the **end** of that run's content, and rows outside the pagination window are counted too. ⚠ side effect: a run spanning several pages has a global max seq larger than any earlier page's `before` ⇒ **the synthesized item would replay on every page**, so the entry keeps only the one that `seq < before` puts in "this page" (`http.js#buildHistorySynthItems`, #502 audit M-6④; only the upper bound is clipped, not the lower bound) |
| `run_id` | string | the run it belongs to |
| `type` | string | fixed `partial_output` (**a synthesized type, this row cannot be found in the `run_events` table** —— the table only has the real rows like `round_end` / `run_end`) |
| `payload.text` | string | source 1 concatenated in `seq` ascending order + source 2 appended; dirty values (`final_text` / `partial_text` not a string) are skipped whole, not concatenated into `[object Object]` |
| `payload.chunks` | number | **the number of completed rounds concatenated into the body** (= the number of `round_end` rows in source 1, **not** counting that half-round). ⚠ the convention changed in form M: before #502 it was "the number of fragment rows concatenated in", and once fragments are no longer persisted that number has no source |
| `payload.truncated` | boolean | **the two sources OR'd together, true if either side is true** (#513 item 3 changed it from "only the projection itself clamps length" to both paths): ① this endpoint after aggregation exceeds `PARTIAL_PROJECTION_TEXT_CAP = 65,536` (has always existed); ② the `run_end.partial_text` in the DB **itself is already clamped** (`run_end.payload.partial_truncated`, see that additive-keys table below). Not taking ② is calling a body that the buffer clamped to 16,384 "complete" (**a false report**, not an under-report). **the `…(truncated)` text is NOT stuffed into the payload**, the truncation mark is emitted by the frontend —— deliberately different from §4.4's "size guard": the synthesized item must give the frontend a decidable boolean |
| `payload.placeholder` | boolean | only present on a placeholder item (recognizes only the literal `true`); **this is the single landing point of the #278 no-blank red line after form M** |
| `payload.source` | string | for manual troubleshooting: `round_end` / `run_end` / `round_end+run_end` / `none` (placeholder). The frontend does not read it |

**the three additive keys on the write side (the `payload` of `type='run_end'` in `run_events`, `internal.js#runEndPartialKeys`)**
—— persisted in **the same INSERT** as the synthesized `run_end` (one helper shared by the six terminal-state points), **no new event row, no new DDL**:

| Key | Type | Convention |
|---|---|---|
| `partial_text` | string | the body of that stopped half-round, taken from the **current round's** body slot of the in-process buffer (once a `round_end` persists successfully that round's slot has been closed by `closeRound` ⇒ this **does not** duplicate completed rounds, #502 audit item 2). **written only when there are zero assistant anchors**; if the buffer has no such run, or the body is empty ⇒ **not one of the three keys is written** (nor an empty key). A third "do not write" case (#545): that slot is **the tail rebuilt after eviction** (snapshot `tailOnly === true`, starting mid-way, the head permanently lost) ⇒ **also not one of the three keys is written**, preferring omission to falsity (the convention, see that "already-accepted loss" line in §5.1) |
| `partial_round` | number | the round number that body belongs to (the `round` in the buffer slot; `0` if the number cannot be obtained) |
| `partial_truncated` | boolean | **a key added in #513**: `true` if the body slot **itself** had its tail clamped by the buffer cap `textCap = 16,384`. It takes the snapshot's `textTruncated` (see the implementation note below). The read side **recognizes only the literal `true`**: a missing key (the `run_end` rows persisted before #513 could not have had this key) and a dirty value are both treated as "not truncated", not falsely reported with a dirty value |

> **Implementation note (#513 audit item 3: why not `snap.truncated`)**: that `truncated` in the buffer snapshot
> (`truncatedByCap` in `run-partial-buffer.js`) is an observation bit **shared by the body and the reasoning paths** —— `reasoning` accumulating past the cap
> sets it just the same, and `reasoning` is neither persisted nor enters this section's projection ⇒ writing it into the terminal state would falsely report "**reasoning** truncated" as "**body** truncated".
> So the buffer opened a separate `textTruncated` **that only the body path sets** (two `field === 'text'` branches inside `append()`),
> and what `partial_truncated` writes is it. ⚠ **the two `truncated`s are not the same yard**: that `truncated` in §5.1's SSE resend snapshot frame
> is still the observation bit shared by the two paths (it is only for a person to see "this round was clamped", it is neither persisted nor enters the projection), **do not use it to back-infer**
> `partial_truncated`, and do not merge the two into one field.

- **Cap**: `PARTIAL_PROJECTION_TEXT_CAP = 65536`. Before #502 it was 2000, **and it bit criterion 3**: a live query of the real DB found the longest single-round
  `round_end.final_text` is **31,707** characters ⇒ an aborted run that normally outputs a long text would be truncated by most of it, and
  "the body after a refresh is verbatim complete" would not hold on the spot. 65536 is "about twice the live max" rounded up to a power of 2.
- **One query**: once the candidate runs are determined, **a single** bounded query `run_id = ANY($1) AND type IN ('round_end','run_end')`
  (using the existing `run_events_run_idx (run_id, seq)`) fetches both sources. **Zero DDL, zero new index** (form M explicitly adds
  and also deletes no index).
- **Pagination (the fourth audit form M fixed)**: the synthesized item **appears only on the page its `seq` belongs to** —— if `before` has already cut past its
  `seq` it is not given (`buildHistorySynthItems(pool, rows, { before, sessionId, pageLow, limit })`). Its `seq = MAX(seq)` is not bound by the window;
  without this gate it would be "scroll up one page, the same body replays again". The same gate also governs `run_termination` (§4.4a-2),
  shared by the two kinds of synthesized items.
- **Sorting / limit**: synthesized items take part in the ascending sort (by `seq`), but **do not occupy `limit`, and do not participate in the `next_cursor` / `hasOlder` determination**
  (those two are still decided only by the whitelist's real events).
- **`reasoning_delta` does not participate** (the thinking text is not on this ticket's surface; the `reasoning` in the memory snapshot is also only for SSE frames, not persisted).
- **Frontend landing point**: `StreamEntry`'s `kind: 'partial'` (a neutral assistant bubble + an "aborted · partial output" label, **not** a red
  error row); a `placeholder` entry renders as one neutral hint line (`stream.partialOutput.placeholder`, zh/en paired).
  `assistant_delta` still **must not** enter the delivery whitelist.
- **Accepted boundary: it does not appear at the very moment of stopping**. The synthesized item exists only in the `GET /events/history` response, and that response is only
  fetched at `openSession` (opening a session / refresh / re-entering a session); after a run reaches a terminal state `refreshSession` only re-fetches `/api/sessions/:id`
  ⇒ at the moment of clicking "stop" the interface only has the `run_end` separator row, **the partial body appears only after one refresh**. Not a bug, a landing-point choice.
- **Accepted boundary: single replica**. `partial_text` is computed by the **write-side in-process** accumulator (§5.1), while `round_end.final_text`
  is durable ⇒ in a multi-replica deployment "that half-round" is lost (what the loss looks like: the body keeps only the completed rounds, **not** dirty data).

The extra item in the response (mixed into the same `events` array as the real events):

```jsonc
{
  "seq": 168,               // = the run's MAX(seq) among the window rows, not newly allocated
  "run_id": "9d3b2f1e-...",
  "type": "partial_output", // synthesized item: not persisted, not into SSE
  "payload": {
    "text": "已经生成出来的正文",       // the completed rounds' round_end.final_text + run_end.partial_text
    "chunks": 3,                       // the **number of completed rounds** concatenated in (form-M convention)
    "truncated": false,
    "source": "round_end+run_end"
  }
}
```

When not a single character is kept (a placeholder item, the `#278` bottom line):

```jsonc
{ "seq": 168, "run_id": "9d3b2f1e-...", "type": "partial_output",
  "payload": { "text": "", "chunks": 0, "truncated": false, "placeholder": true, "source": "none" } }
```

Response `200`:

```json
{
  "events": [
    { "seq": 12, "run_id": "9d3b2f1e-...", "type": "tool_use", "payload": { "tool_call_id": "c1", "name": "bash", "input": { "cmd": "ls" } } }
  ],
  "next_cursor": null
}
```

> `events` may additionally contain two kinds of **response-time synthesized items**: `partial_output` (the partial body of an aborted / failed run, §4.4a-1) and
> `run_termination` (the run's **terminal-state separator bar**, §4.4a-2). Neither is a row in `run_events`, neither occupies `limit`,
> and **both appear only on the page their `seq` belongs to**.

#### 4.4a-2 the synthesized item `run_termination` (issue #236: the terminal-state separator bar still there after a refresh)

defect: `run_end` is **not** in the delivery whitelist (§4.4a's first paragraph, red line: history replay must not drive the frontend runtime state machine) ⇒ the terminating
separator bar appeared only once in the **realtime SSE**, and after a refresh / reopening a session it **vanishes completely**; what #217 added is "reconcile **active**
runs when a session is opened", which does not cover the historical replay of terminal states. The fix **does not touch the whitelist**: in this **read-only** endpoint,
**project** a display item from the terminal-state fields of `runs` (`status` + `termination`).

**Existence criterion (three conditions hold together, at most one per run)**: ① the run is **a candidate of this page** —— it appears in this response window's
**whitelist rows**, **or** there is its `run_end` row within this page's seq window `[smallest seq on this page, before)` (added by issue #514:
a run "cancelled from `queued` before ever starting" writes only one `run_end` row, casting **zero shadow** among the whitelist rows);
② `runs.status IN ('finished','failed')` (`queued`/`running`/`cancelling` are never synthesized —— "mark it aborted while it is still running"
is a newly invented misleading); ③ `termination.reason` is a **non-empty string** (missing `termination` / dirty payload ⇒ not synthesized: **never take
`status` to make up a reason**).

⚠ The two paths in ① are **both used only to discover the run id**: the whitelist rows are still delivered as usual, and the `run_end` row is still **never delivered** (red line) ——
putting `run_end` into `HISTORY_EVENT_TYPES` / the frontend `HISTORY_REPLAY_TYPES` is feeding a runtime-semantics event to
replay (it would close the stop button / drive the terminal-state state machine, the red line set by #217 / #236).

| Field | Type | Convention |
|---|---|---|
| `seq` | number | = the **largest `seq`** of that run in `run_events` (`run_end` rows are already in the table ⇒ the separator bar naturally sorts after this run's content; `MAX(seq)` is an **entire-run** convention, not limited by the `before` window; **never newly allocated**, does not advance `chat_sessions.last_seq`) |
| `run_id` | string | the run it belongs to (frontend idempotency key = `termination:<run_id>`) |
| `type` | string | fixed `run_termination` (**synthesized type, deliberately not named `run_end`**: `run_end` never enters the whitelist) |
| `payload.status` | string | `runs.status` (`finished` / `failed`) |
| `payload.termination` | object | `runs.termination` **passed through verbatim** (`reason` / `detail` / `operation` / `phase` / `sideEffect` / `errorCode`, string leaf values truncated to 2000). Grading and labels are all taken from it by the frontend |

- **not persisted / not in SSE / not in the whitelist**: `run_termination` does **not enter** `HISTORY_EVENT_TYPES` (the whitelist the backend delivers),
  it also does **not enter** the frontend `EVENT_TYPES` / `HISTORY_REPLAY_TYPES` —— it exists only in **this endpoint's response** (the same kind of
  existence as §4.4a-1. The reverse direction is pinned too: even if a row `type='run_termination'` really exists in the database it **will not** be delivered.
- **display grading (frontend)**: `aborted` (the user stopped it on purpose) ⇒ a **neutral separator bar** + a native-language label; `failed` /
  `max_rounds_cap` / `persistence_failed` / `final_guard_unverified` ⇒ **red `.syserr`** (the same convention table in §5.3).
  the realtime `run_end` and the synthesized history item **share one wording/grading function** (`useEventStream#runEndLine`) —— otherwise one refresh would change the color.
- **idempotency**: the frontend deduplicates with `termination:<run_id>` in `renderedIds`; a realtime `run_end` registers the same id immediately after rendering
  id ⇒ "one realtime item + one history item" cannot happen in the same view; after a hard refresh `renderedIds` is rebuilt ⇒ the history item renders normally.
- **cost**: **shares the very same** `runs` query with §4.4a-1 (`r.id = ANY(...)` + terminal-state filter + a `MAX(seq)` correlated subquery,
  going through the existing `run_events_run_idx`) ⇒ when this window has no run **and the page has no `run_end` row**, not a single `runs` query is sent;
  when there are candidates **that one query is still the only one** (no re-query). issue #514 added a **candidate discovery** query (after the rework it selects two columns, and following the main window's
  same convention, selects one extra probe row):

  ```sql
  SELECT run_id, seq FROM run_events
   WHERE session_id = $1 AND type = 'run_end' AND seq >= $2   -- the smallest whitelist seq on this page (an empty page ⇒ 0)
     [AND seq < $3]                                           -- before (only what lies below the cursor belongs to this page)
   ORDER BY seq DESC LIMIT $4                                 -- $4 = limit + 1 (one extra probe row)
  ```

  **at most one** per response; the window of a non-empty page is clamped by `[pageLow, before)`, an empty page is the segment `[0, before)`.
  **the exact arithmetic (second audit LOW-1 + a one-off run against a real database as self-evidence, so it is not misread as "rows scanned = 1")**:
  - without caching, one history response costs at worst **6 queries** = 5 from the handler (① session ownership `chat_sessions`, ② the main window
    `run_events`, ③ this candidate-discovery query, ④ the batched `runs` projection, ⑤ the body projection of `partial_output`) + 1 for session authentication.
    before #514 it was 5 queries, and **the extra one this ticket adds is exactly ③**; ③'s candidate ids are folded into ④ (no separate `runs` query for them).
  - what `LIMIT` caps is the **number of rows returned**, not the **rows before sorting / filtering**. In the plan, ③ has **two access paths**,
    the planner chooses by statistics (the measured readings are below); both carry the residual filter `type = 'run_end'`:
    | Path | When it gets picked | What it scans |
    |---|---|---|
    | `run_events_session_id_seq_key` (`UNIQUE (session_id, seq)`) **scanned backwards** | `run_end` is fairly dense relative to `limit`, or the page window is very narrow | the **event-row count inside this page's window** (it stops once `LIMIT` is filled ⇒ scan volume ≥ rows returned) |
    | `run_events_run_end_key` (partial unique `WHERE type='run_end'`) + **Top-N sort** | `run_end` is sparse (the partial index covers far fewer rows than the session's total row count) | the **`run_end` row count** of the whole database / of that session (**unrelated** to the main window's seq window), then `Sort Method: top-N heapsort` takes the first `limit + 1` |
  - ⇒ each side is half right: the **existing doc** sentence "scans backwards over `UNIQUE (session_id, seq)`" is only one of the paths; the audit's
    LOW-1 sentence "`run_events_run_end_key` on `run_id` cannot help this query" is only the other one —— **when `run_end` is sparse it is
    exactly the path the planner picks** (it simultaneously guarantees "at most one row per run ⇒ the candidate count is bounded"). Treat neither sentence as a promise.
  - **real-database readings** (2026-11-16, a one-off container `postgres:16` / 16.15, built from the shape at `docs/data/schema.sql:355-372`
    **not** the dev database and **not** the full set of migrations ⇒ what it proves is "the plan looks like this and both paths really occur",
    not "the dev database takes this path right now"): 255,005 rows in the whole database, 55,005 rows in the target session, 4 `run_end` rows in that session,
    `… AND seq >= 0 ORDER BY seq DESC LIMIT 3` ⇒ `Bitmap Index Scan on run_events_run_end_key`
    + `top-N` (`Execution Time: 0.03 ms`); after filling that session with 5,004 `run_end` rows and using `LIMIT 501` ⇒
    `Sort Method: top-N heapsort Memory: 95kB`, `rows=5004 → 501`, `Execution Time: 2.6 ms`;
    running `LIMIT 3` at the same moment ⇒ the plan **switches to** `Index Scan Backward using run_events_session_id_seq_key`
    + `Filter: (type = 'run_end')`. **The conclusion is about the doc, not about the code**: the cost upper bound of this query is
    the smaller of "the `run_end` row count of that session" and "the event-row count inside the page window", and neither is bounded by `LIMIT`.
  - folding ③ into ② as a single `UNION ALL` path (dropping this query and, in passing, eliminating residual ② below) needs a fake that can parse UNION;
    this ticket does not do it, and it is registered as a follow-up ticket.
- **window and overlap on a tail page (zero whitelist rows below the cursor)** (#514 rework, second audit item 3): that kind of page uses the candidate-discovery window
  **`[0, before)`** —— not some "bounded tail". So two independent requests (taking two different `before` values) overlapping on the same tail segment:
  **overlap is the nature of cursor pagination**; this ticket does not eliminate it; what eliminates the duplicate rendering is **the cursor + the frontend idempotency key**:
  - the cursor takes the **smallest `seq` among the discovered rows**, so the next page's window is `[0, that seq)` ⇒ it **never overlaps** this page's window,
    and it strictly decreases page by page ⇒ the whole paging chain is **free of duplicates and of gaps** (test case: paging through 3 pages turns up all 6 `run_end` rows, together neither more nor fewer nor duplicated).
  - even when the overlap does happen (a client retry / a replay of the same `before`), the frontend still draws a single bar: `addRunTermination`'s
    **idempotency key = `termination:<run_id>`** (coordinates read today at `portal/frontend/src/stores/workbench.ts:574-598`,
    `id` at `579`, the dedup at `581-583`; the same key is also registered after a realtime `run_end` renders, via `markRunTerminationRendered`
    registration, see `#600`) ⇒ a duplicate arrival of the same run's separator bar in the same view **is dropped on the spot**, so no second bar is drawn.
    `partial_output` works the same way, its key is `partial:<run_id>` (`#addPartialOutput` in the same file).
- **accepted boundaries**: ① it covers only the page on which that run really falls inside this response's window (same window convention as §4.4a-1);
  the candidate count of candidate discovery is bounded by `limit` (for an extreme session where "a whole page is cancelled runs", one page carries at most `limit` separator bars);
  ② the truncation residual of a **non-empty page** (this ticket **owns it and leaves it alone**): when a page holds both whitelist rows and more than `limit` `run_end` rows,
  the discovery query truncates at `limit`, and those older than it land in `[pageLow, minDiscoveredSeq)` —— the next page's window is
  `[0, pageLow)`, which **cannot catch** them ⇒ those few separator bars never surface in this run of pages. The cursor is not moved for that: a non-empty page's cursor belongs
  whitelist rows, pushing it below `pageLow` would **skip real events** (pinned by the test case `#514 返修：非空页的游标所有权…` — gloss: "rework #514: on a non-empty page the cursor still belongs to the whitelist rows", portal/test/session-events-history.test.js:876).
  a real fix would fold discovery into the main-window query (a `UNION ALL` branch carrying only `run_id`), the same follow-up ticket as the one in the cost paragraph above;
  ③ the synthesized item **carries no `usage`** (the `· tokens a+b` suffix of the realtime `run_end` is not rebuilt in history —— same convention as #282 "the runtime numbers
  cannot be recovered after a refresh"; do not fake realtime with historical values).
- **fixed ④ (issue #561): a third shape —— a non-empty page with "no older whitelist row" ⇒ the paging chain converges early** (**② does not cover it**).
  mechanism (coordinates read today, each line matches): `http.js:4150` takes `pageLow` = the smallest whitelist seq on this page;
  `http.js:4289` the discovery query carries `AND seq >= $2` (`$2 = pageLow`) ⇒ `run_end` rows **older** than `pageLow` take no part in discovery;
  `http.js:4158` `whitelistCursor` is emitted only when `hasOlder`, and below this page there are **no older whitelist rows** ⇒ null;
  `http.js:4171` `tailCursor` is emitted only when `rows.length === 0 && truncated` ⇒ on a non-empty page it is always null;
  ⇒ the old convention `next_cursor: whitelistCursor ?? tailCursor` (formerly `http.js:2933`) made **the cursor turn null right there, and the tail page was never reached at all**.
  the difference from ② (this is what decides whether it counts as a known item): here the discovered rows are **far fewer than `limit`** (the reproduction had only 1 row, `limit=1`,
  **no truncation happened**), the break is caused purely by the cursor going null early.
  **current convention (fixed by this ticket)**: that kind of page first fires one **existence probe below the page boundary** (`http.js#hasTerminalRunBelow`,
  `SELECT 1 FROM run_events WHERE … type = 'run_end' AND seq < pageLow AND run_id IS NOT NULL LIMIT 1`):
  there **is** a terminal row below the page boundary ⇒ `next_cursor = pageLow` (the `belowCursor` at `http.js:4181`, merged at `4187` into
  `whitelistCursor ?? tailCursor ?? belowCursor`); **there is none** ⇒ `null` as before, without spending one extra empty-page request.
  all three entry conditions are indispensable: the page is non-empty (an empty page goes through its own `tailCursor`), `hasOlder === false` (while there are older
  whitelist rows the cursor still belongs to the whitelist rows = ①'s ownership is unchanged), and `sessionId != null`.
  ⚠ **the cursor must equal `pageLow` exactly, never smaller**: `pageLow - 1` would **skip** the row hugging the boundary just below the page (a real event or
  an older terminal row) —— that is exactly the red line pinned by the test case `#514 返修：非空页的游标所有权…` — gloss: "rework #514: on a non-empty page the cursor still belongs to the whitelist rows", portal/test/session-events-history.test.js:876; in the new case
  "that `run_end` right below the page boundary" (seq = `pageLow - 1`) is the load-bearing spot of this red line (the "cursor minus one" mutation turns red on the spot).
  cost: that kind of page fires **one extra `LIMIT 1` probe** per response (selects no columns, does not enter the candidates, does not hit `runs`); the ceiling stays
  "candidate discovery 1 + probe 1 + `runs` 1", already accounted separately by the cost test case `#514 成本…` — gloss: "#514 cost: the discovery query fires at most one per response, clamped by the page boundary and LIMIT", portal/test/session-events-history.test.js:721.
  **both existing registrations still stand, this ticket does not touch them**: ② **the truncation residual of a non-empty page** (when a page holds both whitelist rows and more than `limit`
  `run_end` rows, those older than `limit` still land in `[pageLow, minDiscoveredSeq)` uncatchable; this ticket only opened
  the "below the page boundary" side and did not touch the "in-page truncation" side; ③ the synthesized item carries no `usage`; ① it covers only the page where the run really falls
  inside this response's window (including the window convention of the **session tail pages** chain, covered by the §4.4a-2 cost paragraph).

```jsonc
{
  "seq": 168,                 // = the largest run_events.seq of that run
  "run_id": "9d3b2f1e-...",
  "type": "run_termination", // synthesized item: not persisted, not in SSE
  "payload": { "status": "finished", "termination": { "reason": "aborted", "detail": "stopped by user" } }
}
```

Errors: `401 unauthorized`; `404 not_found`; `400 validation_failed` (`limit` / `before` are not positive integers).

### 4.4b `GET /api/sessions/:id/folded/:round` (issue #189; contract revised in #375)

The read-only lazy-load endpoint behind the folded banner's `查看原文` — gloss: "view original", the UI string lives in portal/frontend/src/i18n/locales/zh-CN.ts:203. Auth is the same as `GET /api/sessions/:id` (non-owner / non-existent both answer `404 not_found`, existence is not leaked); `:round` is **the folded row's own round** (not `foldedRoundRange.to`).

**200 response** (`turns` always goes through the same in-repo projection `projectTranscriptForDisplay` (`portal/src/display-projection.js`, provenance in its file header), no second folded renderer is built, #95 red line):

```json
{ "round": 137, "turns": [ … ], "source": "rebuilt", "truncated": true, "dropped_messages": 317 }
```

| Field | Contract |
|---|---|
| `round` | the folded-row round from the request, echoed back as-is |
| `turns` | the projection of the original text, **shape exactly as the #189 first version** (new fields are only added, never changed; the old frontend needs no change) |
| `source` | `rebuilt` = rebuilt from the same session's existing round rows per `foldedRoundRange`; `archive` = only that row's archive is reachable (legacy rows without a range / no body inside the range) |
| `truncated` | boolean bit (**no ellipsis text stuffed in**, the frontend renders the truncation marker, same precedent as §4.4a-1). Rebuilt row count exceeds `FOLDED_REBUILD_MAX_ROWS = 2000` (same measure as U7 recall) **or** the archive was clamped upstream ⇒ `true` |
| `dropped_messages` | how many entries the upstream clamp dropped (read from `record.foldedPayloadMeta.droppedMessages`); `0` when absent |

**The pairing contract for `turns[].toolCalls[].resultPreview` (#387)**: the rebuild path (`source:'rebuilt'`), **before** feeding the in-repo projection,
first hangs each row's `tool_result` inside this range back onto the record that carries the `tool_use`, keyed by `tool_use_id` (`portal/src/sessions.js#attachToolResultsToRecords`,
**Read side only**: does not modify `rows`, does not touch the ledger, does not change the in-repo projection `projectTranscriptForDisplay` (`portal/src/display-projection.js`, provenance in its file header). Hence on `toolCalls[]`
`resultPreview` / `isError` / `executionStatus` / `durationMs` **come from the same source as the main message stream** (preview length and truncation rules all live upstream,
the host does not copy a second measuring stick, #95 red line). Why the hang-back is required: on 0.23+ one ledger round spans multiple rows (`:msg:<n>:0` = the assistant's `tool_use`,
`:msg:<n>:1..k` = one row per `tool_result`, and the carrier row's `messages` is empty), while the upstream pairing **only scans this record's own `messages`**
⇒ not hanging them back is exactly the `resultPreview` **0/98** observed on a real deployment (§8.62).

**No pairing, no fabrication**: when `tool_use_id` finds no result inside this range (the result row sits outside the folded range / there is a `tool_use` but no `id`)
⇒ upstream **does not even write the `resultPreview` key** (not an empty string, not `null`); the frontend relies on that and "draws not a single line once normalization yields empty".
A call already settled inside the same record **takes this record's own copy** of the result, and is not rewritten by some other same `tool_use_id` (after crash recovery
`:round:<n>` and `:round:<n>:resume` dual carriers are a real shape, end of §8.38). **The row-fetch range is not widened because of pairing**:
the WHERE is still `round BETWEEN from AND to`; result rows outside the range are never moved into the original text.

**One `tool_use_id` having multiple results inside the range ⇒ pair first by the call identity key (`erix.toolCallKey`) exactly, and only fall back to "nearest" when that key is absent**;
neither the last one nor the first one (PR #541 third-party audit MED + issue #562, §8.132). `tool_use_id` is **an id handed out by the provider**, and upstream states plainly that it **is not guaranteed to be unique within one run**
(`erix-agent/src/tool-fact.js:209-210`: "**cross-round inheritance is not picked up here**: a provider id is not guaranteed to be unique within a run (issue #284)"),
so "round A uses `x` and gets A, round B uses `x` and gets B" is a legal shape. The pairing rule (**call identity first, position only when the identity is absent**, #562):

1. **Exact key pairing**: the call block carries a non-empty `erix.toolCallKey` (the engine's durable identity key, `tool-fact.js:269` `ensureToolCallKeyOnBlock`)
   ⇒ it accepts only the result under that same `tool_use_id` whose **key is equal** and that is **not yet consumed by another call** (a result block carries this key only on the interrupted-replay
   path: `erix-llm-kit/src/loop/orchestrator.js:5511`, `:5539`; on the ordinary execution path the result block has **none**);
2. key absent / the key paired with nothing ⇒ take the **nearest** **unconsumed** same-id result **after** that `tool_use` (normal shape: the result row sits right behind its own call row);
3. not a single one after it ⇒ fall back to the **nearest unconsumed one before** it (resume replay: the `:round:<n>:resume` row re-sends the old calls, so the results land earlier);
4. every same-id result has already been consumed by other calls ⇒ still reuse that one nearest row (a replay row has only that single result to hang; not hanging it degrades into a missing key);
5. not one at all ⇒ back to the "no pairing, no fabrication" rule above.

**Each result block is consumed by at most one call** (tracked by block reference): two calls sharing an id each take their own "what was returned", they never share one result.

Position is the ledger's real order (`seq` is issued monotonically over "record → message → block", and record order is exactly the SQL's `ORDER BY round ASC, append_seq ASC`).
⚠ **not "take the first one"**: that only reverses the wrong direction (round B would display A) —— correctness comes from **position**, not from insertion order.
When the same id appears in several copies it stays **observable**: `rebuildFoldedRange` emits one `log.warn` line (the count + one example id),
**zero new event types, zero DDL, zero response fields** (the response shape is a contract; this endpoint adds no key for this).

**The ceiling on response size is "per preview", not "per response"** (PR #541 LOW #2, only the arithmetic is registered; this ticket adds no response-level cap):
upstream `truncated()`'s preview ceiling is `MAX_RESULT_PREVIEW = 400` **UTF-16 code units** + one ellipsis = 401
(**correction**: this paragraph earlier said "code points", which was wrong —— `truncated()` measures length with `text.length` and cuts with `text.slice(0, maxChars)`,
the unit is **code units**; `projection.js:31` defines the three ceilings 120 / 400 / 1200 and all of them go through the same `truncated()`), and that is the ruler for a **single**
`resultPreview`. This endpoint caps only the **row count** (`FOLDED_REBUILD_MAX_ROWS = 2000`) and **does not cap the number of blocks per row**,
so the worst-case arithmetic is: `2000 rows × 1 result block per row × 401 code units ≈ 802,000 UTF-16 code units ≈ 0.8 MB` of plain text
(**before JSON escaping**; when one result's `content` is an array, every sub-block carrying a `text` is concatenated into that one preview sentence, so "blocks per row"
really is the only item left uncapped). When the frontend draws a loading state / a ceiling hint, compute with this line of arithmetic; do not treat 400 as the ceiling of the whole response.

**Accepted boundaries (two residuals + one contract correction after the PR #541 third-party re-review; that PR fixed neither and changed zero lines of code)**

- **The cut may split a surrogate pair** (upstream, **erix-agent#854**). Because the unit is code units rather than code points,
  a cut landing on an emoji leaves an **orphan high/low surrogate**. **[measured]** on an equivalent local setup, the snippets run verbatim:
  `'a'.repeat(399) + '💥tail'` ⇒ `length=405` units / `404` code points, and after `slice(0, 400)` the tail is
  `"a\ud83d"`, and `/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/` matches ⇒ **the mojibake risk is real**.
  the host **does not repair it a second time on the portal side** (that would copy the engine's contract once more and is bound to drift); the **order-of-magnitude conclusion is unchanged**, only the shape of the boundary changed.
- **When a `provider id` is reused the previews get mislabelled** (this repo, **issue #562**): pairing that looks only at `tool_use_id` + position
  under the position order `call(OLD) < call(NEW) < res(NEW) < res(OLD)` makes **both** calls' `resultPreview` **be the new call's copy**,
  and the old call's real result shows up nowhere in the UI. The current contract is the pairing rule above: **pair exactly by `erix.toolCallKey` first,
  fall back to nearest only when that key is absent, and one result is consumed by at most one call**.
  **The residual remains**: result blocks on the ordinary execution path carry no identity key ⇒ when the two sides' keys are not both present only the nearest fallback is possible, and a scrambled position still grabs the wrong copy.
  The observability item is unchanged: several results under one id still emit a `log.warn`, whose text reads today as `N 个 tool_use_id 在 range … 内有多份结果，已按「就近优先」取一条` — gloss: "N tool_use_ids have several results inside range ..., nearest-priority picked one" (portal/src/sessions.js:883-884),
  **zero new event types, zero response fields**. Upstream `tool-fact.js` states plainly that a provider id must not be used as a cross-round call identity
  ⇒ "two calls under one id" is **permitted semantics**, not dirty data.
- **The two paths were never on the same contract** (contract correction): the live card uses `tool_result.result_digest` (clamped to 500 code units on the worker side,
  **no ellipsis**), while the folded original rows after a refresh use `resultPreview` (the engine clamps to 400 **plus** an ellipsis = 401). The dispatch brief the main agent handed out
  said "the two paths' texts match verbatim" —— that sentence **was wrong** (the third-party audit corrected the brief, not the product); the product behaves as above and needs no change.

**Known shape risk (no producer has been built for it, PR #541 LOW #3, registered only, no code change)**: upstream `textOf()`
(`display/projection.js:84-89`, consumed at `:365-368`) picks a block on the condition "`type === 'text'` **or** the block carries a string
`.text` / `.thinking`" —— it **does not consult any `type` whitelist**, and a block's `type` is extensible. So a single block carrying both `type:'tool_result'`
and a top-level `.text` would **emit both a preview and a visible user turn** (and the rebuild path would additionally keep it in both its own row and the synthetic row hung on
that call ⇒ the same sentence shows up in two bubbles). Current survey conclusion: **there is no real producer** —— upstream's only construction entry point
`buildToolResultFact` (`src/tool-fact.js:292-312`) writes only `type`/`tool_use_id`/`content`/`is_error`/`erix`/`metadata`,
and in the real database `transcript_rounds` **not one of the 1423 `tool_result` blocks carries a top-level `text`/`thinking`** (reading from §8.132).
⇒ no code change and no test-case pin (pinning a hypothetical shape amounts to writing it into the contract); **the moment upstream starts writing `text` onto result blocks, come back and pin the shape constraint**.

**Response size and refresh frequency** (an operations reading, not a new contract): this endpoint is a "fetch only when you click" lazy load, and the per-call cost ceiling =
the 2000-row selection ceiling × several result blocks per row × a preview of ≤ 401 code points per block ⇒ **worst case ≈ 0.8 MB of plain text (before JSON escaping)**;
A typical folded segment (a few dozen rounds, 1–3 calls per round) is in the tens of KB. Re-expanding the same folded segment re-runs row fetching + pairing + projection every time
(the frontend caches nothing), so it only suits "fetch once on expand"; do not turn it into a polling source.

**Why the contract had to change** (#375, with upstream erix-agent#461 visible behind it): before erix-agent 0.25.0 `record.foldedPayload` was a **full copy** re-sent from `from:1` on every fold, so "read only that row's archive" accidentally amounted to "the whole original text"; 0.25.0 changed it into **a bounded delta of what this round adds** (session-level content de-duplication + a 256 KiB clamp by default) ⇒ reading only the archive yields only fragments, and even nothing at all when de-duplication absorbs everything, while the old contract answered `404 folded_payload_not_found` and the frontend rendered `原文已不可用（上游未保留折叠前载荷）` — gloss: "the original text is no longer available, upstream kept no pre-fold payload", portal/src/sessions.js:624 —— that was a lie, the original text has been sitting in each of its own round rows all along. The upstream contract now also states it plainly: the host must not read truncation / absence as data loss, and `foldedRoundRange` + `navigationRecord` are the bounded pointers.

**`404` semantics narrowed**: `folded_payload_not_found` is now emitted only when neither the range nor the archive — **both paths** — yields any body (old contract: emitted as soon as that row's archive was empty). Row order follows `round ASC, append_seq ASC` (consistent with the ledger's order-preservation contract, the #338 lesson: never fetch rows only inside one page).

### 4.4c `GET /api/sessions/:id/delegates[/:childRunId]` (delegation P2: child-run roster and ledger)

A child run **is not a session in the `runs` table** in the UI (`docs/design/runner-integration.md` §18.1: the two DDL clauses `runs.session_id NOT NULL` + `runs_one_active_per_session` rule out "child = real run"), so the context is read from the **database** through these two read-only endpoints (issue #270101-01 — the `delegate` tool's control plane already read the DB in #1304 T11a, and these two GETs now match it). Zero new event types, zero new error codes, zero audit (same contract as `GET /api/sessions/:id`). ⚠ The engine's `withLedgerMirror` **file mirror write** stays for now (runner unchanged; a follow-up ticket may drop it), but **these endpoints no longer read those files**.

The data source is the **DB**: child identity + `state` come from `chat_sessions` (`kind = 'subagent'` **and** `parent_session_id = <this session>`) joined with `runs` (a child run is one `runs` row; `max_attempts` is a `run_queue` column, not a `runs` column), and the ledger / result text come from `transcript_rounds` (`transcript_key = <child session uuid>`, ordered by `round, append_seq`). Scoping by the **parent session** (not the parent run) means a later run in the same session sees every child that session dispatched, across runs — the same rule as #1304 T11a. The `state` / `termination` mapping is the shared leaf module `portal/src/subagent-roster.js` (`stateFromDb` / `rosterRecordFromDb`), byte-for-byte the same one the `delegate` control plane uses, so UI and tool cannot drift. **`resultTruncated` is no longer emitted by the list DTO (#270101-01 review)**: computing it would fetch each child's full final draft (`fetchRunAssistantText`), breaking the 8 MiB cost red line, and it has zero front-end consumers — the drawer shows a child's result in full from `transcript_rounds` instead. The old `delegationRoot` / `rosterDir` / `transcriptPath` file-path helpers are still exported (the id shape checks they use — `runId` a uuid, `childRunId` a `sub-<uuid>` — are still how 400s are framed and how the child-session uuid is derived by stripping `sub-`), but the endpoints assemble **no path and touch no disk**. Legacy children (born before this ticket, with no `chat_sessions` child row) now simply `not_found` — the same known gap as T11a.

Auth is the same as `GET /api/sessions/:id` (the very same 404 from `fetchSession`, no existence leak), with two more layers stacked on top: **`runId` must belong to that session** (a lookup in the `runs` table) and the child must resolve to a `chat_sessions` row with `kind = 'subagent'` and `parent_session_id = this session` — a legal shape is not the same as existing. `runId` is a **required** query parameter. The ledger endpoint distinguishes the two 404 reasons the UI's empty state depends on: a child that is not this session's (or has no child-session row) ⇒ `details.reason = 'not_in_roster'`; a child that exists but has no `transcript_rounds` rows ⇒ `details.reason = 'no_transcript'`. A ledger over the 8 MiB ceiling ⇒ 413 `payload_too_large` with `details.{size,max_bytes}` (`size` is the DB-side `SUM(octet_length(record::text))`, probed before the rows are fetched).

```
GET /api/sessions/:id/delegates?runId=<parentRunId>[&activity=1][&page=1&page_size=10]
  → { "items": [ <DelegateItem> … ], "skipped": 0, "live_count": 1,   // each item carries "sessionId": <child session uuid> (#270101-01: always a uuid — legacy children no longer surface)
      "pagination": { "page": 1, "page_size": 10, "total": 3, "total_pages": 1 } }   // ascending by createdAt, page-numbered (§1.3)
GET /api/sessions/:id/delegates/:childRunId?runId=<parentRunId>&tail=100
  → { "childRunId": "sub-…", "sessionId": "<uuid>", "state": "completed", "messages": [ … ], "truncated": false, "totalTurns": 3 }
```

**`sessionId` (DB, issue #270101-01)**: every child surfaced here has a `chat_sessions` row (children are keyed by it), so both responses name the child session uuid — never `null` (legacy children without a child-session row now `not_found`, the same gap as #1304 T11a). The transcript endpoint derives the candidate uuid by stripping `sub-` and **re-checks `parent_session_id`**, so another session's child is never reported as this one's. (`page` starts at 1, `page_size` defaults to 10 and is capped at 100, illegal values fall back); `total` is the number of children of this session, `total_pages = ceil(total / page_size)` (0 when `total = 0`), and an out-of-range `page` returns empty `items` plus the real `pagination` metadata (never a ledger read). `skipped` is always `0` (a DB row is never a corrupt file). **`live_count` changed with the all-background-child reality (#1327) and the DB switch**: it is the number of children whose `state` is live (`queued` / `running`), **no longer gated on the parent run's status** — a background child outlives its parent run, so a terminal parent is the normal case and cannot zero this out (the badge / polling-stop stay correct only if the server aggregates the whole session, not just the page). `stale_count` is now always `0` (kept as a key for old front-ends): in the DB a child's terminal state is converged by the portal reaper / agentd heartbeat (#1304 T11a, #1327), so there is no more "roster file stuck at `running` forever" orphan to count.

**`items[]` (`DelegateItem`) is a field-by-field whitelist**, not the roster record shipped verbatim (it also carries `resultText`, the child run's whole final draft, plus `pid`, `statusPath`, `verification`, `taskDigest`, `budgetSource`; shipping those would turn what the UI never asked for into a contract):

| Field | Type | Contract |
|---|---|---|
| `childRunId` | string | derived as `sub-<child session uuid>` — the model-facing id, the same literal `delegate` accepts (#270101-01, aligned with the T12 snapshot; a bare `runs.id` never appears here) |
| `state` | string | the seven-value enum produced by `stateFromDb` over the child's `runs` row (see below); not a raw file field |
| `cwd` / `model` | string \| null | the child's cwd (P1 reuses the parent's) and its model; `null` when absent |
| `createdAt` / `endedAt` / `updatedAt` | number \| null | millisecond epoch (the engine's `updatedAt` is a monotonic watermark) |
| `termination` | string \| null | **the engine's reason string** (see the red line below); an object shape always yields `null` |
| `errorMessage` | string \| null | the error text when the child run throws (clamped to 1000 characters on the engine side) |
| ~~`resultTruncated`~~ | — | **removed from the DTO (#270101-01 review)**: no longer a key on `DelegateItem` — see the note above (computing it would fetch each child's full final draft; zero front-end consumers) |
| `hasTranscript` | boolean | whether the child has `transcript_rounds` rows —— **filled by one `= ANY(…)` existence aggregate over the page**, no ledger body is read for it |

`skipped` is always `0` (#270101-01): a DB row is never a corrupt artefact, so there is nothing to skip. **Nothing here becomes a 500 on a bad file any more** (there are no files). A session with no child ⇒ `{ "items": [], "skipped": 0, "live_count": 0, "stale_count": 0, "pagination": { "page": 1, "page_size": 10, "total": 0, "total_pages": 0 } }` (**not 404**: "no child run dispatched yet" is a normal state; the drawer polls every 2s).

**`activity=1` (#593, optional)**: appends an `activity` object to every item, answering "what is this child run doing **right now**". **When it is absent (or sent as `0` / `true` / any other value) the response is field-for-field identical to the table above** —— the `activity` key does not appear at all, and no ledger is read (the criterion: the shape stays unchanged).

| Field | Type | Contract |
|---|---|---|
| `at` | number \| null | the child's latest `transcript_rounds` row `created_at` (ms, **evidence of the last write**, not the message's own `ts`). A non-live child / a child with no ledger rows ⇒ **this key is not written** |
| `turns` | number \| null | the number of logical messages after projection; a ledger over the ceiling or a child with no ledger rows ⇒ `null` |
| `kind` | `'tool' \| 'text' \| 'tool_result' \| 'none'` | the most recent qualifiable action: after projection, scan **back to front** for the first message that can be qualified as an action |
| `tool` / `args` | string | only when `kind='tool'`: tool name / argument digest (each ≤120 **code points**, with a trailing `…` when longer) |
| `text` | string | only when `kind ∈ {'text','tool_result'}`: a body fragment (≤120 code points) |
| `stale` | boolean | **always `false` (#270101-01)** — under DB read a child's terminal state is converged by the portal reaper / agentd heartbeat, so there is no "stuck at `running`" orphan; the key is kept so old front-ends still parse it (mirrors `stale_count = 0`; semantics below) |

Cost and degradation (every item below has a criterion):

- **The ledger is read only for live children** (`queued` / `running`): a terminal child's activity is a zero-ledger read (no probe, no full-rows fetch); its result text is only read by the drawer (`getDelegateTranscript`), never by the list — the list stopped fetching final drafts entirely when `resultTruncated` was dropped (#270101-01 review).
- **Cache key = `(child session uuid, ledger row count, ledger byte length)`** (#270101-01 review: the byte length is included so an in-place `UPDATE` that keeps the row count but grows the content still invalidates the cache)**:** a live child first runs one `COUNT + octet_length + MAX(created_at)` probe; if **both** the row count **and** the byte length are unchanged, the previous digest is reused, **zero full-rows fetch**. A child run appends message by message ⇒ within a 2s round the overwhelming majority hit the cache, and steady-state cost ≈ one cheap probe per live child. An in-process LRU (256 entries / TTL 5 min); losing it only means fetching the rows one more time. (This replaces the old `(absolute path, size, mtimeMs)` `stat` cache.)
- ledger **> 8 MiB ⇒ not read, not a 413**: `{kind:'none', turns:null}` (a deliberate divergence from the ledger endpoint: the panel is not a body-reading surface, degrading beats erroring).
- **One SQL + a per-live-child probe**: `activity=1` reads the roster through one join over `chat_sessions` × `runs` (scoped by `parent_session_id`) plus one existence aggregate, then a cheap probe per live child on the page. The parent run's status is no longer used to compute `stale` (#270101-01). The error order is now **session 404 → `runId` shape 400 → parent run 404** (#270101-01 review: the `fde_name` 400 gate is gone — the DB read side needs no home directory, so a user with a session but no `fde_name` simply gets their roster). Ownership is checked first, so someone without rights must not read "this session exists" out of the status code.

**Why `stale` is now always `false` (#270101-01)**: the pre-#1304 file design expected a background child to outlive its parent worker (the worker called `process.exit(0)` within 200 ms, the nested `runLoop` vanished, `finishRun` never ran, so the roster file stayed `running` forever), and the portal — living on the host while the roster's `pid` lived in the container — could only flag "parent terminal ⇒ stale" without rewriting the engine's file. Once #1304 moved children to **background runs tracked in `chat_sessions`** and this ticket moved the UI to the DB, a child's terminal state is converged by the portal reaper / agentd heartbeat (#1304 T11a, #1327) — the "file stuck at `running`" orphan no longer exists. So `stale` is `false` and `stale_count` is `0` for every child (both keys kept for old front-ends); the frontend still must not render a genuinely-live child (`state` = `queued` / `running`) as green (D9).

> Why this parameter exists instead of letting the frontend read the ledgers itself: the panel runs a round every 2 s, so the frontend pulling ledger endpoints one by one = N requests × a full fold projection each time (`foldLedgerRecords` → `projectTranscriptForDisplay`); one server-side roster query plus the per-child probe cache squeezes the steady-state cost down to "a cheap probe per live child + one roster SQL every 2 s".

`messages[]` are turns **shaped the same as the main conversation**: on top of the output of the in-repo projection `projectTranscriptForDisplay` (`portal/src/display-projection.js`, provenance in its file header) —— with `role`/`text`/`blocks`/`toolCalls`/`reasoning`/`round`/`ts`/`key`/`meta` passed through verbatim (the #95 red line) —— four host fields are stacked: `id` (`<childRunId>:<full-list index>`) / `seq` (the full-list index, so one message's id does not drift when paging backwards) / `run_id` (= `childRunId`) / `created_at`. ⚠ `created_at` is **the moment the round row landed on disk** (the projection's `ts` reads the carrier row), not the moment the message took shape; use it only as a round-level timestamp.

**The order of folding and tail-cutting (must not change)**: read the full rows (`transcript_rounds`, ordered `round, append_seq`) → `portal/src/transcript-fold.js#foldLedgerRecords` → `projectTranscriptForDisplay` → **only then** `slice(-tail)`. Cutting on the raw rows would chop one round into half a round (the `:msg:<round>:<seq>` fragment rows and their carrier row sit on opposite sides of the cut), folding then receives a round with missing pieces ⇒ tool results cannot be paired (the old root cause behind #337). ⚠ `foldLedgerMessages` / `foldMessageRows` **are not on `erix-agent`'s export surface** ([measured] `undefined`, deep imports are blocked by the package `exports`), so what is used is this site's mirror —— which is exactly the same contract `runner/lib/store.js#load` uses (the two `SHARED-FOLD-CORE` copies cross-checked byte for byte), and a **superset** of the upstream read side (one extra `partOf` chain-resolution gate). This site's two entry points share one `planFold`: `session-view.js` goes through `foldTranscriptRows` (DB rows), here it goes through `foldLedgerRecords` (ledger records read out of the DB rows' `record` column) —— not two rule sets.

**Parameters and errors**

| Situation | Result |
|---|---|
| `runId` absent / empty string | `400 validation_failed`, `details.field='runId'` |
| `runId` is not a uuid (including `runId=../../etc`) | `400 validation_failed`, `details.field='runId'`, no child/ledger queries (the session ownership lookup runs first; the id shape is checked before any roster or ledger query) |
| `childRunId` is not `sub-<uuid>` | `400 validation_failed`, `details.field='childRunId'`, no child/ledger queries |
| `tail` is not an integer in 1..500 (default 100) | `400 validation_failed`, `details.field='tail'` |
| session missing / not owned by the caller / archived | `404 not_found` (`session not found`, verbatim identical to §4.2) |
| `runId` does not belong to that session | `404 not_found` (`delegate not found`, does not leak the run's existence) |
| `childRunId` does not resolve to this session's child (`chat_sessions` row with `kind='subagent'` and `parent_session_id=this session`) | `404 not_found`, `details.reason='not_in_roster'` (**does not touch `transcript_rounds`**) |
| the child exists but has no `transcript_rounds` rows | `404 not_found`, `details.reason='no_transcript'` (the child is there, the ledger has not landed ⇒ the frontend shows a `starting` / `no_transcript` empty state) |
| ledger > 8 MiB | `413 payload_too_large`, `details={size,max_bytes}` (**probe `SUM(octet_length(record::text))` first, then read**; past the ceiling not one row enters memory) |

Cost red line: `hasTranscript` reads no ledger body (one `= ANY(…)` existence aggregate); a session with no child ⇒ zero ledger reads; the extra cost and degradation of `activity=1` are above (only live children are read, the `(child session, row count, byte length)` probe cache, the 8 MiB degradation, one roster SQL); a drawer ledger read probes `SUM(octet_length)` first against the 8 MiB ceiling (same cost family as `session-partial-output`: one ledger has a ceiling, past it answer 413 with a hint); the fold tolerates a truncated / partial last round (a last row written mid-crash is the norm) rather than turning it into a 500.

> **Red line: `state` is roster vocabulary (7 values: `queued` / `running` / `completed` / `failed` / `aborted` / `timeout` / `interrupted`), and only `termination` is an engine reason.**
> The engine's `TERMINATION_TO_STATE` rules everything it does not list as `failed`, and P1 has already normalised `no_tool` / `continuation_exhausted` —— which this site treats as a normal wrap-up —— into `end_turn` ⇒ such children read as `completed` in the roster. So **the UI's severity grading takes `termination` as the authority and goes through `portal/frontend/src/lib/terminationReasons.ts` (`RUN_TERMINATION_SYSERR_REASONS`); do not look only at `state`** —— looking only at `state` would tint as green the terminal states that should be red, such as `persistence_failed` / `final_guard_unverified`. This module only passes through and never normalises (closedness of the write-side vocabulary is an engine invariant; using it as a filter on the read side would only hide real child runs).

Two further known boundaries (not bugs, boundary list: `docs/design/runner-integration.md` §18.5): `transcript_rounds` rows have no TTL and accumulate (cleanup belongs to a later phase — the engine's `withLedgerMirror` file mirror also still writes, pending its own follow-up ticket); children share the parent's cwd ⇒ parallel writes trample each other, so externally say only "context isolation + read-heavy parallelism". One more consequence of the all-background + DB semantics: if a child somehow stays `running` forever (reaper / agentd heartbeat fails to converge it), `live_count` stays > 0 and `stale_count` is `0`, so the front end keeps polling every 2 s with no ⚪ fallback — the necessary price of dropping the old "parent terminal ⇒ stale" guard (the cache's `bytes` component is a length, not a hash, so an in-place UPDATE that keeps the exact same byte length would still hit the old digest; fold rewrites change length in practice).

**Front-end consumption of `activity=1` (issue #593, implemented)** — the disciplines that decide its cost; every row below was read out of the file it names [measured]:

| Discipline | Shape | Why this shape |
|---|---|---|
| what wakes the polling | the current round containing a `delegate` tool card — **not** "the current round contains a tool call" (`portal/frontend/src/composables/useDelegateActivity.ts`) | one roster request per round suffices; a background child must not make the main line pay for it |
| when the polling **stops** | `shouldPoll` requires **(`activeRunKey !== ''` OR `hasLive`)** **and** `parentRunId !== ''` **and** a `delegate` trigger card **and** `!(allChildrenTerminal && !hasPendingCard)` (`useDelegateActivity.ts` `shouldPoll`): the parent run being live is **no longer the sole gate** — with every child backgrounded (#1327) the parent reaching a terminal state is the norm, so a background child keeps polling alive via `hasLive` (`live_count > 0`) even after `run_end` (#270101-01). Polling stops only when the parent is idle **and** no child is live, **or** every child is terminal **and** no `delegate` card is still without a result (`card.ok === null`); an empty roster never counts as "all terminal" — a run that never dispatched a child returns an empty roster and that is a normal empty state (`portal/src/delegation.js`) | with all children backgrounded a parent-only stop would freeze the panel the moment the parent exits while the child is still running; stopping on an empty roster would turn "not written yet" into "nothing to show" |
| the interval | a fixed `setInterval` at `DELEGATE_POLL_MS` = 2000 ms (`portal/frontend/src/lib/delegate.ts:55`, **reusing** the drawer's constant instead of opening a second number) plus an `inFlight` single-flight guard (`useDelegateActivity.ts:328`, `:365`) | deliberately **not** the drawer's chained `setTimeout`: under chaining "single-flight" is unfalsifiable (one can always claim the next shot simply has not been issued yet) |
| a hidden tab | `document.visibilityState !== 'visible'` ⇒ no request is sent while the interval keeps running (`useDelegateActivity.ts:332`) | a background tab must not hold sockets open |
| failures | silent until `failThreshold` consecutive failures, then the bar degrades into a quiet state (`useDelegateActivity.ts:349`) — the badge is a status surface, never a countdown and never an alarm | a status surface that shouts is worse than one that stays quiet |
| the live count | prefer the server-side session-wide aggregate `live_count` (#270101-01: no longer zeroed by the parent run being terminal); fall back to counting the current page only when the field is absent (live set = `lib/delegate.ts#DELEGATE_LIVE_STATES`; `stale` is always `false` now) | D9's "⚪ must not be rendered as green": only a genuinely live child (`state` = `queued` / `running`) counts as "running"; the DB read side no longer has "parent terminal but roster still running" stale rows |
| the badge and the panel | the badge mounts inside the run-status bar (`RunStatusBar.vue:218`) and renders nothing while N = 0 — an empty badge must not take a row; the panel has exactly one mount point (`WorkbenchView.vue:669`) and its open state lives in the store (`stores/workbench.ts:651`, `delegatePanelOpen`), which is what keeps badge and panel to one mount point each | two mount points double every request |
| the entry point | a panel row opens the **existing** read-only drawer (`DelegateChildDrawer.vue`): `activity` is the summary layer and the drawer is the detail layer, they do not replace each other | the drawer answers "what did it say", the badge answers "is it still running" |
| colours | badge and row colours come from the station grading ruler (`lib/delegate.ts` riding on `lib/terminationReasons.ts`; the sole source of the red set is `RUN_TERMINATION_SYSERR_REASONS`, `lib/delegate.ts:13`) | the roster's `state` is engine vocabulary — colouring by it paints `persistence_failed` green |

**Why polling and not a second SSE surface** [inference]: a child run owns no event stream (see item 1 above), so SSE would need one subscription per child and would still miss the very shape this polling exists for — a background child whose parent has already ended, where no live socket is left to subscribe to.

**One boundary that stays** [measured]: the `delegate` tool card's preview slot still shows no task text — `getToolPreview`'s `PREVIEW_KEYS` are `command` / `path` / `file_path` / `pattern` / `query` (`portal/frontend/src/lib/toolSummary.ts:5`) and a `delegate` argument carries none of them. The live text lives in the badge, the panel and the drawer, not on the card.

**Explicitly not done (stage 2 of #593)**: slot counts `N/M` [measured: `DelegateActivityBar.vue` carries no capacity field], roster TTL archiving [measured: `portal/src/delegation.js` cleans no roster — only the `activity` cache has a TTL], and a real-time channel (websocket / a second SSE surface / polling the database).

### 4.5 `POST /api/sessions/:id/stop`

Stop the current run. `AbortController` cannot cross processes (spec §10.3) —— portal writes the DB `cancel_requested_at` flag plus a state advance, and takes **two paths** depending on the current `runs.status` (finalised in **#277**; implementation: `sessions.js stopSession`, two **conditional updates (CAS)** inside one transaction, read-then-write is forbidden):

| Current state | Result | Why |
|---|---|---|
| `queued` (never picked up by a worker) | **goes straight to a terminal state** `finished`, `termination = {"reason":"aborted","detail":"cancelled_before_start"}`, writes `ended_at`, and is **detached from `run_queue` in the same transaction** (queue → `cancelled` + clears `claim_token/owner_container_id/lease_until/claimed_at`, same rules as §9.11 release / reaper A2) | no executor is going to report this run's terminal state: `cancelling` is excluded by the claim SQL (§9.3/A2), terminal states can only be written by a worker via U2, and the row is not in the reaper candidate set either (`q.status='claimed'` and the lease expired) —— the old implementation also wrote `cancelling` here, which left that run stuck forever with the session's `active_run_id` always non-empty ⇒ the UI stayed `运行中` forever + new messages always 409 `run_in_progress`. The string `运行中` is a program-emitted UI label — gloss: "running" — portal/frontend/src/i18n/locales/zh-CN.ts:596, session-list variant portal/frontend/src/i18n/locales/zh-CN.ts:1089 |
| `running` | → `cancelling` (**does not wait for the terminal state**) | already executed, waiting for the worker to report the terminal state: after the worker aborts it converges via U2 to `finished` (`termination.reason='aborted'`) or `failed` |

Request body: none. **`Content-Type` is no longer enforced either** (issue #236 item 2): no body and the header absent ⇒ treated as an empty body;
with a body it must still be `application/json` (per-cell rules in §1.5). ⚠ The frontend still sends `body:'{}'` (with a json header),
what is relaxed here is the **manual client** side: `curl -X POST .../stop` no longer returns 400.

Response `200` (`run.status` = the real state written by this call, no longer a hardcoded `cancelling`):

```json
{ "run": { "id": "9d3b2f1e-...", "status": "finished" } }   // queued branch
{ "run": { "id": "9d3b2f1e-...", "status": "cancelling" } } // running branch
```

The final termination result surfaces through the SSE `run_end` event (`termination: { "reason": "aborted" }`, basis: erix-agent v0.3.5 `src/loop.js:712`) and through the run state converging; after calling this endpoint the frontend should keep listening to SSE, not poll. **The SSE difference between the two paths**: on the `running` branch the `run_end` is synthesised by the worker's U2 terminal write; on the `queued` branch no worker takes part and portal has already written the row's terminal state (this endpoint does not synthesise a `run_end` event row) —— the frontend's `运行中` indicator is lifted by re-fetching the session detail, which drops `active_run_id`; gloss: "running", program-emitted UI labels portal/frontend/src/i18n/locales/zh-CN.ts:1089 and portal/frontend/src/i18n/locales/zh-CN.ts:596.

Idempotent: a repeated stop still returns `200` (it hits a row already in `cancelling`, or the terminal row this endpoint already wrote with `termination.detail='cancelled_before_start'`), with **zero new side effects**.

Errors: `404 not_found`; `409 no_active_run` (no run in progress).

> ⚠ **Not covered (next slice of #277)**: after `running → cancelling`, if the container dies / the worker never reports a terminal state again, nothing converges `cancelling` (the reaper only looks at rows already claimed whose lease has expired, and the claim SQL again excludes `cancelling`). The heartbeat `stop_run_ids` only delivers the stop signal to workers that are **still alive**; it is not a general fallback.

### 4.5a `POST /api/sessions/:id/ai-title` (issue #114: AI-powered rename)

Called on demand (when the user presses the button) **once** against an OpenAI-compatible `chat/completions`, to generate a title of ≤30 characters for the session. Owner authorization is the same as §4.2 `PATCH` (not the owner / does not exist / already archived → `404 not_found`).

- **Context**: the session's earliest 3 `user` messages, each with whitespace collapsed and truncated to 200 characters; the model is required to output the title itself only.
- **Provider resolution**: uses only the session owner FDE's active LiteLLM binding; Station stores the slot `model_info.id`, while the request body uses the matching LiteLLM `model_name`. There is no fallback to the retired Station provider/model catalogue; no valid binding → `409 llm_not_configured`.
- **Invocation**: `POST <llmGatewayUrl>[/v1]/chat/completions` (if `llmGatewayUrl` already contains `/v1` it is not appended again), using a per-FDE virtual key, timeout 15s.
  Since ticket 261020-04 (#315 addition), this request is sent on its behalf by **`portal/src/llm-chat.js`** (the sole exit for the **chat-call surface** on the portal side:
  URL assembly / `max_tokens` always sent / timeout / error mapping / key only into the `Authorization` header all live there); `sessions.js` only does session business.
  `llm.js` remains the **gateway management surface** and sends no chat requests. ⇒ The HTTP surface of this endpoint (status codes / `error.code` / wording) is the same as before the consolidation.
- **The request body always carries `max_tokens: 512` (#315)**: when it is not sent, LiteLLM injects that deployment's `litellm_params.max_tokens`
  (#309 slice 1 onward = a model-level "single-output budget ceiling", currently 32768 in production), which is a budget set for the whole model, not for one line of title;
  when `context_window` is configured very small (an administrator typo) the upstream judges the limit as exceeded by "prompt + 32768 reserved" ⇒ **this request is rejected**, and the symptom is
  "pressed AI rename and nothing happened" (not a run failure). **Since #322 this number has exactly one home**: `portal/src/title-llm.js`'s
  `TITLE_LLM_MAX_TOKENS`, which equals the default of `llm-chat.js`, `LLM_CHAT_DEFAULT_MAX_TOKENS` (512) ——
  no longer "two paths each writing it once, with a lock that reads the other file's source to warn the counterpart". `portal/test/session-ai-title.test.js` was therefore re-pinned
  in two directions: the value is still 512 (#315's conclusion unchanged) + **`runner/lib/session-title.js` must not exist** (existing = the duplication revived).
- **Persistence**: the response is sanitised through `sanitizeTitle` (strip quotes / take the first line / truncate to 30 characters), then `title` + `title_source='manual'` + `updated_at` are written; one `session_updated` is pushed (same as #88/#107, not stored in `run_events`).
- **The "exception" has disappeared (#322, 2026-10-20)**: this endpoint used to be recorded as an **exception** to the principle "portal holds no LLM client" (decided by the user on
  2026-10-01, #114, this endpoint only). Two things made it stop being an exception: ① **the origin of that principle was something I had misremembered** (#88's original wording was
  "only change portal + the frontend display; runner/agentd zero changes (the title is portal session metadata, not an engine transaction)", the opposite direction); ② **#322 unified titles onto the portal side**
  ⇒ portal is the **only implementation point** for titles, so there is no "breaking the rule". The layering now: `sessions.js` / `session-title.js` = session business,
  **`title-llm.js` = title business** (prompt / input truncation / provider resolution / degradation), **`llm-chat.js` = the sole exit of the chat-call surface**,
  `llm.js` = the gateway management surface (sends no chat). **"Auto rename" lives here too**: after a run reaches a terminal state, portal generates the title from the session's last stretch of assistant text,
  not through the container (§9.6 `title` field).
- ⚠ **A hard requirement of the wiring (#322 real-machine forensics; v0.1.20 silently degraded for a whole release because of this)**: auto rename runs inside `internal.js`'s terminal-state chain,
  where there is no ready-made config ⇒ **`http.js` must hand `ctx.config` to `setRunState`, and `finishRun` must pass it on to `scheduleAutoTitle`**.
  Missing any hop ⇒ `title-llm.js` falls back to the default gateway `http://127.0.0.1:4100`, and **that address is ECONNREFUSED inside the portal container**
  (inside the container the data plane can only go through `LLM_GATEWAY_ADMIN_URL=http://station-litellm:4000`) ⇒ **every generation after the threshold is hit fails silently**, falling back to "truncate the first user message",
  while the UI **shows nothing abnormal** (the title still changes, it just was not named by the model). ⚠ **Do not confuse this with another independent silent path**: when the debounce threshold is not hit
  (a title already exists and `auto_title_seq IS NULL` ⇒ ≥3 new user turns are needed) the whole block returns directly, **it does not even emit a warn** ——
  "the title is the first message" does not mean the wiring is broken; the two are told apart by the logs (a warn = wiring/gateway, no log = the threshold was not hit).
- **Key discipline**: the LiteLLM virtual key goes only into the `Authorization` header, and **never into logs / error messages / responses** (a key echoed back by the upstream is redacted as well).

Request body: none (empty JSON `{}`).

Response `200`:

```json
{ "session": { "id": "s_1", "title": "Login-page blank-screen fix", "title_source": "manual", "...": "..." } }
```

Errors:

| HTTP | code | scenario |
|---|---|---|
| 404 | `not_found` | session does not exist / is not owned by the caller / already archived (same as §4.2 PATCH) |
| 409 | `llm_not_configured` | **looks only at the session owner FDE's active binding** (#802 live-verification correction): no row satisfying `state='active' AND gateway='litellm' AND api_key is non-empty AND main_model_id IS NOT NULL` exists —— so it is rejected **before the run is created** (since issue #905 the criterion lives in `assertFdeLlmReady` of `llm.js`, called by `postMessage` of `sessions.js` —— **the sole exit that writes `runs`** —— before the business transaction opens ⇒ a human message / a macro-task run / a read-only review run, **all three paths are blocked together**; unit tests `portal/test/message-precheck.test.js` and `portal/test/llm-precheck-chokepoint.test.js`). ⚠ The old wording "**and no enabled text provider+model**" is a leftover of the retired Station provider catalogue (the current source has **no** catalogue fallback; the body of this section at `:2112` has long been binding-only), so do not read it the old way again |
| 409 | `no_user_messages` | the session has no user message yet (no usable context) |
| 502 | `llm_upstream_failed` | upstream timeout / non-2xx / the response carries no usable title. `details` gives a structured reason (`{reason: 'timeout', timeoutMs}` / `{reason: 'network'}` / `{reason: 'upstream_status', status}`), and **carries only the status code and the time limit, never the key** (the `details` add-on structure in use since #255, see the error body in §2) |

### 4.5b `GET /api/sessions/:id/coach` (coach S3, ticket `feat-261130-17`: read the progress-coach state)

Reads the coach state of the session, wrapped as `{ "coach": <CoachDTO> }`. Owner authorization is the same as §4.2 `PATCH` / §4.5a (not the owner / does not exist / already archived → `404 not_found`, existence is not leaked).

**CoachDTO** (one and the same shape in all three places: `GET` / `PUT` / `POST /check`):

| Key | Type | Meaning |
|---|---|---|
| `enabled` | boolean | whether it is armed (a row exists and `enabled` is truthy) |
| `interval_ms` | number | check interval (milliseconds) |
| `state` | string | one of `off`/`done`/`blocked`/`escalated`/`user_stop`/`archived`/`degraded`/`checking`/`waiting`/`due`. **It is a derived value**: computed on the spot by `deriveCoachState`, not a stored column |
| `nudge_count` | number | how many reminders this round has already sent |
| `checked_at` | string\|null | time the last verdict finished (ISO) |
| `ticked_at` | string\|null | time of the most recent tick |
| `nudged_at` | string\|null | time the most recent nudge was delivered |
| `next_check_at` | string\|null | next due time = the `ended_at` of the latest terminal run + `effectiveIntervalMs` (no terminal run ⇒ `null`) |
| `last_verdict` | string\|null | `done`/`continue`/`blocked`/`unclassified` or `null` |
| `last_advice` | string\|null | the text of the last piece of advice |
| `last_error` | string\|null | the last verdict/delivery error |
| `disabled_reason` | string\|null | `user_off`/`done`/`blocked`/`escalated`/`user_stop`/`degraded`/`archived` or `null` |

> **No coach row = off**: returns `{ enabled:false, interval_ms:1200000, state:'off', nudge_count:0, rest null }`; **no row is created** (a read produces no side effect).

Request: none.

Response `200`:

```json
{ "coach": { "enabled": false, "interval_ms": 1200000, "state": "off", "nudge_count": 0, "checked_at": null, "ticked_at": null, "nudged_at": null, "next_check_at": null, "last_verdict": null, "last_advice": null, "last_error": null, "disabled_reason": null } }
```

Errors:

| HTTP | code | scenario |
|---|---|---|
| 404 | `not_found` | session does not exist / is not owned by the caller / already archived |

### 4.5c `PUT /api/sessions/:id/coach` (coach S3: the switch and the interval)

Writes the coach configuration; the response is `{ "coach": <CoachDTO> }` (from `RETURNING`). Owner authorization is the same as §4.5b (`404 not_found`).

Request body (`enabled` / `interval_ms` are both optional, but **both must not be absent**):

- `enabled`: if present it must be a boolean.
- `interval_ms`: if present it must be an integer and `300000 ≤ x ≤ 14400000`.
- both absent ⇒ `400 validation_failed`.

Semantics:

- `enabled:true` for the first time ⇒ the row is created and armed (`disabled_reason=NULL`); if it had been turned off before ⇒ `enabled=true, disabled_reason=NULL, nudge_count=0` (**`nudged_day_count` is NOT cleared**, otherwise switching off and on again would bypass the daily ceiling).
- `enabled:false` ⇒ `enabled=false, disabled_reason='user_off', nudge_count=0`.
- Writing `interval_ms` alone changes only that column.

Response `200`: `{ "coach": <CoachDTO> }`.

Errors:

| HTTP | code | scenario |
|---|---|---|
| 400 | `validation_failed` | `enabled` is not a boolean / `interval_ms` is not an integer or out of bounds / both fields absent (`details.field` points at the field) |
| 404 | `not_found` | session does not exist / is not owned by the caller / already archived |

### 4.5d `POST /api/sessions/:id/coach/check` (coach S3: check immediately)

Runs one coach verdict for the session **immediately** (executed synchronously, server-side ceiling 30s, the internal verdict call 20s); the response is `{ "coach": <CoachDTO> }`. Owner authorization is the same as §4.5b (`404 not_found`).

- It ignores the **time gate and the backoff** (the clause `now - ended_at >= effectiveIntervalMs`); all the other gates (user/session/container/no active run/no queued run/a terminal run exists/single-flight lease/daily ceiling) are **kept in full**; this delivery **counts as well**. It shares the same verdict/action code with the automatic tick.

Request body: none (empty JSON `{}`).

Response `200`: `{ "coach": <CoachDTO> }`.

Errors:

| HTTP | code | scenario |
|---|---|---|
| 404 | `not_found` | session does not exist / is not owned by the caller / already archived |
| 409 | `coach_disabled` | no coach row or `enabled=false` (not armed) |
| 409 | `coach_no_evidence` | the session has no terminal run at all (no basis for a verdict) |
| 409 | `coach_busy` | the single-flight lease is in flight (`judging_at` falls inside the 5-minute lease window) |

### 4.6 `GET /api/runs/:id`

Run detail (the Run object, §4.1). Used to inspect the `termination` / `usage` / `error` of a finished run (e.g. `rate_limited`), and for approval-card redirects. `model` is **a snapshot of the binding name taken at claim time** (#1088, not the true value reported back by the runner; a difference is not a hard ceiling, see the §4.1 Run table and `model.md` §1.7). (The example was switched away from `checkpoint_failed` since erix-agent 0.33.0——that code is no longer produced, but it still appears in old archives; see §6.2.)

### 4.6a `GET /api/runs/:id/artifact` (issue #64 R1)

Retrieval of the terminal-state artifact bundle of a run (runner §6.6). Auth: **admin or the run's owner** (session cookie; a non-owner gets 404, existence is not leaked——same rule as §4.6).

- The run has artifacts (uploaded by agentd via U13 before the terminal-state cleanup) → `200`, a tar.gz streamed back with `Content-Type: application/gzip` (`Content-Disposition: attachment; filename="<runId>.tar.gz"`; `X-Artifact-Truncated` marks whether it was truncated by the 20MB ceiling). Layout inside the bundle: `diff.patch` (git diff HEAD, includes staged) + `files/NNNNNN` (snapshots of new files, the real paths are in the manifest) + `manifest.json`.
- No artifact (empty change not uploaded / run does not exist / not the owner) → `404 not_found`.

### 4.7 Port list

> ⚠ **Retired (P5 de-projectization)**: the implementation returns `410 project_api_retired` for this method (`portal/src/http.js`); the body below is the pre-P5 historical contract, kept for historical reference only, and must not be treated as the current contract

> This section covers only the **retired project dimension** list and the undelivered `PATCH /api/ports/:id`. **The current port-listing endpoints (self / admin)
> and the admin block change (= relocation) are in §4.7a** (issue #246 delivery ②).

> ⚠ **Implementation status (#242 full endpoint self-check, [measured] 2026-10-11)**: this section describes only `GET /api/projects/:id/ports` (retired `410`, kept read-only for the record) and `POST /api/ports/:id/preview-ticket` (a live endpoint).
> whereas **`PATCH /api/ports/:id` is not implemented**: the user-facing dispatch in `http.js` (401–583) has no such branch, and there is only one sub-path regex, the one for `preview-ticket`; on a real machine `PATCH /api/ports/<real id>` → `404 not_found`.
> The `200 / 403 / 400 / 404` contract below belongs to an **undelivered write entry point** (the read-side `exposure` no-ticket decision is already implemented in `preview.js`)——**ruled not to be delivered** (#250).
> Rationale: previews are not shared outside (the test environment would be taken for production), and the meaning of `public` is exactly "anyone with the link can open it"——adding this write entry point would be opening the door deliberately.
> If the contract is to be completed after all, the rule is: **UPDATE + one audit line + materialize revision, in the same transaction, without touching the route outbox**
> ([measured]: `routes.js` has zero `exposure` branches, every router unconditionally mounts forwardAuth, and portal decides visibility dynamically per request——**no route rebuild is needed**;
> materialize is needed only because `materializer.js:109` carries `exposure` into the in-container `ports.json`, otherwise the visibility level the FDE sees for themselves would be stale).

#### `GET /api/projects/:id/ports`

Response **`410`** (current, `project_api_retired`); ~~`200`~~ (pre-P5 history):

```json
{
  "items": [
    {
      "id": "pa_1",
      "scope": "project",
      "port": 4016,
      "role": "frontend",
      "run_id": null,
      "hostname": "alice-p-proj1-4016.fde.erix.vip",
      "url": "https://alice-p-proj1-4016.fde.erix.vip",
      "exposure": "private",
      "state": "active",
      "released_at": null
    }
  ]
}
```

| Field | Description |
|---|---|
| `scope` | `project` \| `run`. **Q5 settled** (migration `0018` opens the third value `fde`: a host-level number pool for the FDE, `run_id` is always NULL; project level only for legacy stock). This section is the pre-P5 historical contract; for the **current** port listing see §4.7a (`scope` is always `fde`) |
| `role` | `frontend` \| `backend` \| `debug` \| `spare` (spec §8.2 port-block purposes) |
| `url` | generated from the same source by portal and the Traefik route (spec §8.1); the frontend **only displays / jumps to this url, never concatenates it on its own** |
| `exposure` | `private` (default) \| `org-visible` \| `public` (spec §6.5) |
| `state` | `allocated` \| `active` \| `released` |

#### `PATCH /api/ports/:id`

Request: `{ "exposure": "org-visible" }`.
Response `200`: the updated PortAllocation.
Errors:

| HTTP | code | scenario |
|---|---|---|
| 403 | `forbidden` | a non-admin requesting `public` (spec §6.5: public is not granted by default) |
| 400 | `validation_failed` | invalid request body (e.g. `exposure` not in the enum) |
| 404 | `not_found` | the allocation does not exist; an already `released` allocation is treated as non-existent |

### 4.7a Preview port listing and the admin block change (issue #246 delivery ②)

> **Why these three endpoints**: after `GET /api/projects/:id/ports` was retired with P5, **there is no API that lists ports at all**,
> while the ticket-issuing endpoint `POST /api/ports/:id/preview-ticket` (§2.8) takes an allocation **UUID** ⇒ an ordinary FDE can only rely on a person
> querying the database. The browser acceptance of #240/#241 was therefore all hand-curled ticket issuing by the main agent. The read endpoints of this section are that missing path (the panel of ticket B uses it to get the `id`).
> **Implementation**: `portal/src/http.js` (dispatch / validation / error mapping / audit) + `portal/src/portalloc.js` (fetching and the relocation transaction);
> the constants still come only from `portal/src/previewpool.js` (pool `22000–29999`, 10 per segment, budget 55).

#### Shared DTO (both listing endpoints have the same shape and the same order)

Response `200` (the envelope follows the existing list endpoints, `{ "items": [...] }`, §1.3):

```json
{
  "items": [
    {
      "id": "7b0a1f2e-9c3d-4e5f-8a6b-1c2d3e4f5a6b",
      "port": 22000,
      "hostname": "alice-p-22000.fde.erix.vip",
      "url": "http://alice-p-22000.fde.erix.vip:8090",
      "state": "allocated",
      "scope": "fde",
      "role": "spare",
      "exposure": "private",
      "observed": {
        "pid": 412,
        "cwd": "~/projects/shop",
        "cmd": "node vite.js",
        "branch": "feat-x",
        "started_at": "2026-10-24T09:00:00.000Z",
        "observed_at": "2026-10-24T12:00:15.000Z"
      }
    }
  ]
}
```

| Field | Description |
|---|---|
| `id` | `port_allocations.id` (UUID)——**the path parameter of the ticket-issuing endpoint**; without it this endpoint would make no sense |
| `port` / `hostname` / `url` | members of this FDE's aligned block inside the number pool; `url` is generated from the same source as the route (spec §8.1/§8.5), the frontend only displays / jumps to it |
| `state` | `allocated` \| `active` (only the first forward-auth release promotes it to `active`, spec §8.6); **rows already `released` are not listed** |
| `scope` / `role` / `exposure` | always `fde` / `spare` / `private` (#250 ruling: `private` is the only delivered tier) |
| `observed` | The observation-layer MVP, migration `0022 port_observations`: side evidence that **a process really is listening on that port right now** inside the container——agentd samples `/proc` (LISTEN ports + pid + cwd + cmdline + git branch + start time) and piggybacks it on the U4 heartbeat, and portal attaches it into the DTO according to a freshness window (45s = heartbeat 15s ⚠ × 3, the same rule as "dead after consecutive missed heartbeats"). **Read-only observation is for display, not for control** (the #246 invariant "no checking, no limiting, no reconcile" stays untouched). ⚠ **`null` ≠ idle**: an old agentd that does not report / a deployment that has not run 0022 is also `null`; the frontend must not render `null` as "there is no application". ≥2 listeners in the same directory (two branches each holding one port) is the basis for the frontend's conflict warning. On sampling failure the whole block degrades (all `null`), and the list goes on as usual. **#468 adds two rules**: ① observations whose project cannot be back-inferred (`cwd` is a non-project directory such as `~`/`/tmp`, or it cannot be read across uid ⇒ `null`) are **still delivered as usual**, the server does not prune them; ② the grouping under the frontend's own label `未知项目`, program-sent copy at portal/frontend/src/i18n/locales/zh-CN.ts:788, is a ruling of the **frontend presentation layer** (`lib/previewPorts.unknownProjectItems`), **no new field is added to the DTO**, and no new row type |
| Synthesized out-of-pool row | When an observed listener is **not in the number pool** (e.g. the vite default 5173), the list synthesizes one extra **read-only row**: `id="observed:<port>"`, `hostname`/`url` = `null`, `state="observed"`, `role="unrouted"`. There is no address to open and no ticket to sign (batch ticket issuing skips it), but "this directory has brought up a service" stays visible to people——otherwise the panel would falsely report "there is nothing in the current directory". ⚠ **#468 D4 loosening**: only **the platform's own code directories** are excluded (`/opt/erix` and its subdirectories = the agentd/worker runtime, not any user's project), everything else is synthesized——**including cross-uid observations with `cwd = null` and observations such as `~`/`/tmp` whose project cannot be back-inferred** (the old rule "synthesize only what is under `~/projects/` and discard the whole rest" would wipe out services the user really runs). The Docker embedded DNS `127.0.0.11` is not blocked here, it is picked off on the sampling side (#468 D5, `runner/lib/listeners.js` excludes it by the `/proc/net/tcp` address segment `0B00007F`) |

**Only live rows are listed** (`state <> 'released'`), **ordered by `port ASC`**; no cursor pagination (one block = 10 rows, the ceiling is predictable).

#### `GET /api/me/ports`

Any logged-in user may call it, and it returns **their own** live rows. Not logged in → `401 unauthorized` (the existing rule, this endpoint does not invent its own).
**An admin usually has no FDE of their own** (`users.fde_name IS NULL`) ⇒ `200 {"items": []}`, **not 404**.
A person reading their own resources **writes no audit record** (forward-auth already leaves a trace per request, §2.7).

#### `GET /api/admin/fdes/:fdeName/ports`

`requireAdmin` (same as the other `/api/admin/*` endpoints, a non-admin → `403 forbidden`). Error codes:

| HTTP | code | Scenario |
|---|---|---|
| 400 | `validation_failed` | `:fdeName` does not match `FDE_NAME_RE` (`details.field='fde_name'`, same as the `git-credential`/`provision` endpoints) |
| 404 | `not_found` | **unknown `fdeName`** (reuses the code the admin side already has, nothing new is invented). A deactivated FDE still counts as "known" ⇒ it returns `200 {"items": []}` (offboarding only deactivates and never deletes the account, so all of its rows are already `released`) |

**Audit rule**: reading someone else's resources **must explicitly write one row** into `audit_log` (do not assume the framework already wrote one — the review checked, and the existing admin GET endpoints do not apply auditing consistently):
`action='admin.fde_ports_listed'`, `actor_id=` the admin's own user id, `target=` the FDE name that was read,
`details={fde_name, item_count}`. **Exactly one row** (writing more also counts as noise); `400/403/404` **write no** audit record.

#### `GET /api/admin/preview-ports/usage` —— number-pool occupancy overview (issue #256 delivery ①)

`requireAdmin` (same as the other `/api/admin/*` endpoints, a non-admin → `403 forbidden`, **zero new error codes**). **Read-only**:
One `SELECT` fetches the ports of the global live rows plus their owning `fde_name` (`LEFT JOIN users`); no DB write, nothing enqueued into outbox/revision, no transaction opened.

Why it exists: changing the block (the endpoint just above) could originally only guess by typing one number and retrying, and you only learned that segment was taken after hitting `409 preview_port_block_taken`.
This endpoint works out in one pass which segments are taken and which are free end to end ⇒ the admin **picks a free segment first** and only then changes the block.

Below is the response of `GET /api/admin/preview-ports/usage?limit=3` (every number in the example can be derived from the others, see the arithmetic right after it):

```json
{
  "pool": { "start": 22000, "end": 29999, "block_size": 10, "total_blocks": 800 },
  "occupied_blocks": [
    { "start": 22000, "end": 22009, "occupied_count": 10, "fde_names": ["alice"] },
    { "start": 22010, "end": 22019, "occupied_count": 3, "fde_names": ["bob", "alice"] },
    { "start": 22050, "end": 22059, "occupied_count": 1, "fde_names": ["dana"] }
  ],
  "free_blocks": { "items": [22020, 22030, 22040], "has_more": true, "limit": 3, "next_after": 22040 },
  "summary": { "total_blocks": 800, "free": 797, "partial": 2, "occupied": 1 }
}
```

The example is self-consistent (derivable field by field): `occupied_blocks.length` = 3 = `partial` 2 (22010 has 3 taken, 22050 has 1) + `occupied` 1 (22000 has all 10 taken);
`free` = `total_blocks` 800 − 3 = 797; the three categories sum to 797 + 2 + 1 = 800 = `total_blocks`;
`limit=3` ⇒ `items.length` = 3 and they are the **first 3 free segments in ascending order** (22000/22010 are taken ⇒ start at 22020; 22050 is taken ⇒ skip it),
`has_more=true` because 797 − 3 = 794 segments are still not listed.

| Field | Rule |
|---|---|
| `pool` | number-pool bounds / block size / total segment count, **all derived from `previewpool.js`** (zero port literals in the endpoint implementation, and the unit test carries source-level assertions) |
| `occupied_blocks` | **only segments that have live rows are listed**, ordered by `start` ascending. The occupancy criterion = **global live rows** (`state <> 'released'`, regardless of FDE / scope / role), the **same rule** as migration 0019's `port_allocations_live_global_port_key`; `released` rows **take no space** (a reclaimable number is a hard criterion of #246) |
| `occupied_count` | the live-row count inside that segment (`released` not counted) |
| `fde_names` | **an array** (ascending by name, deduplicated). A single-port override can produce a mixed shape with several FDEs in one segment ⇒ showing only the first one would lie |
| `free_blocks.items` | aligned block starts of segments **that nobody occupies**, ascending, by default the first `50` segments (changeable via `?limit=`). One live row inside a segment keeps the whole segment out of here (consistent with `firstFreePreviewBlockStart`'s whole-block skipping, so foreign rows are not swallowed into someone else's segment) |
| `free_blocks.has_more` / `limit` / `next_after` | `has_more=true` ⇒ free segments remain unlisted **after the current `after` cursor** (with no `after` given, that means from the very start); `summary.free` is the free-segment total of the **whole pool** and does not change with `after`; `limit` = the row cap for this `items` response; `next_after` = the continuation cursor (the start of this page's last free segment, `null` when `has_more=false`) —— pass it back as `?after=<next_after>` to fetch the next batch |
| `summary` | `partial` = 1–9 ports taken in that segment; `occupied` = the whole block is filled. `free + partial + occupied == total_blocks`, and `partial + occupied == occupied_blocks.length` (counting **all** segments, not only the listed few) |

`?limit=` rule: **omitted / empty string (`?limit=`) = do not modify ⇒ use the default 50** (consistent with the portal's existing "blank = do not modify" semantics);
If a value is given it must be an integer in `1–800`, otherwise `400 validation_failed` + `details.field='limit'` (reuses existing codes, **zero new error codes**).
A whitespace string (`?limit=%20`) is **not** an empty string ⇒ it counts as an illegal value, 400 (the rule boundary is not left vague).

`?after=` continuation rule (issue #1213) — the way to ask for the **next batch** of `free_blocks` (the `occupied_blocks` are always listed in full, they are small):
`after` is the start port of the previous page's last free segment; only free segments with `start > after` are returned (ascending, still capped by `limit`).
Omitted / empty string (`?after=`) = do not modify ⇒ start from the beginning (same as not passing it);
if a value is given it must be a **non-negative integer**, otherwise `400 validation_failed` + `details.field='after'`.
`summary` is always counted over the **whole** number pool and does not change when paging (`free` is the total number of free segments, not how many were returned this time).

**Audit rule**: reading someone else's resources **must explicitly write one row** (following the `admin.fde_ports_listed` precedent) ——
`action='admin.preview_ports_usage_listed'`, `target='preview_port_pool'`,
`details={total_blocks, free_count, occupied_block_count, limit}`. **Exactly one row**, and `details` **does not carry the whole response body**
 (it is a snapshot of the number pool; copying it into the audit table means one more copy that can drift); `400/403/405` **write no** audit record.

#### `POST /api/admin/fdes/:fdeName/ports/block` —— changing the block = **relocation**

Request: `{ "block_start": 22010 }`. The semantics are **move the whole segment to a new block**, not "issue one more block":
`ensureFdePreviewPorts` is insert-only (zero `UPDATE port_allocations` in the entire `portalloc.js` file),
**reusing only it to top up one segment would leave 20 live rows** (the old 10 keep occupying the numbers, the old hostnames stay reachable) —— so the old rows must be released inside this transaction.

The validation order is the criterion (①② before any SQL, ③ zero writes, ④ zero residue):

| # | Condition | HTTP / code |
|---|---|---|
| ① | `block_start` is not an integer / not inside the pool `22000–29999` / not aligned to 10 | `400 validation_failed` (`details.field='block_start'`, the message gives the legal starting points) |
| ② | the FDE name exceeds the preview-domain budget (`preview_hostname_invalid` of §1.2, budget 55) | `400 preview_hostname_invalid` (**not downgraded to a warn**) |
| ③ | the target block already holds **a whole block** of this FDE's live rows | `200 {"changed": false, …}`, **zero SQL writes, zero enqueues, zero audit** (idempotent) |
| ④ | the target block contains **foreign** live rows (occupancy criterion = global live rows `state <> 'released'`; this FDE's own live rows are not a conflict) | `409 preview_port_block_taken` (**silently switching to the first free block is forbidden**; the message must name the taken numbers and the next action) |
| ⑤ | the number of rows inserted inside the transaction ≠ 10 (concurrent number grabs eaten by `ON CONFLICT … DO NOTHING`) | `409 preview_port_block_taken` + the whole transaction rolls back (**no partial commit allowed**) |

On success `200`:

```json
{
  "changed": true,
  "fde_name": "alice",
  "block_start": 22010,
  "block_end": 22019,
  "ports": [22010, 22011, 22012, 22013, 22014, 22015, 22016, 22017, 22018, 22019],
  "released_allocations": 10,
  "revoked_grants": 0,
  "inserted_allocations": 10
}
```

**Atomicity (an implementation contract, pinned step by step by the tests in `portal/test/preview-ports.test.js`)**: one transaction, a fixed order

```
BEGIN
 → SELECT this FDE's live-row ports → SELECT the global live-row ports        ← ③④ are decided here, neither of them writes to the DB
 → UPDATE port_allocations SET state='released', released_at=COALESCE(released_at, now())
 → UPDATE preview_grants SET state='revoked', revoked_at=COALESCE(revoked_at, now())
                                       WHERE allocation_id = ANY(...) AND state='active'
                                                     ← these two statements follow the offboarding precedent, **touching only state='active'**
                                                       (`used` stays as it is and the revocation is **emitted unconditionally**, #252; see the rule for revoking a grant in §2.8)
 → 10× INSERT … ON CONFLICT (fde_id, port) WHERE state <> 'released' DO NOTHING RETURNING id
 → route_revisions → route_outbox (one row per new allocation)
 → materialize_revisions → materialize_outbox (one row per FDE)
COMMIT
```

- Any step failing ⇒ the whole thing `ROLLBACK`s, **zero residue** (the old rows are still live, there are no new rows, and neither outbox got one).
- The derivation chain is enqueued in the same transaction as before ⇒ the Traefik routes and `~/.erix/ports.json` follow automatically (the route of the old host disappears, the new host shows up),
  no manual `enqueueFullRebuild` / `runMaterializerOnce` is needed (spec §8.2 "derivations must be automatic").
- `released` rows **take no space** ⇒ numbers are reclaimable: moving out and then back into **the same block** must succeed (pinned by a test).
- `released ⇔ released_at` / `revoked ⇔ revoked_at` are DB CHECKs, and both UPDATE statements write the timestamp without overwriting an existing value (`COALESCE`).

**Audit rule**: a row is written only when something really moved: `action='admin.fde_ports_block_moved'`, `target=` that FDE's name,
`details={fde_name, from_block_start, to_block_start, released_allocations, inserted_allocations, revoked_grants}`;
`changed:false` (an idempotent no-op) writes **no audit** per row ③ of the table above; `400/409` write none.

#### `POST /api/me/ports/batch-tickets` —— release a whole group in one click (issue #247)

> **Why it exists**: preview tickets are **host-scoped** (one ticket binds exactly one allocation / one host, §2.8), and what an FDE gets is
> **a whole segment** of `PREVIEW_PORT_COUNT` (default 10) hosts ⇒ for a front-end/back-end separated application (frontend 22000 + backend 22001)
> you had to press "open preview" one by one, and real-machine testing [measured] "jumping hosts takes 2 clicks". This endpoint turns "one click = sign N tickets" into **a single request**,
> the frontend opens N tabs with one click. **The ticket semantics did not change by one word** (still one-time, host-scoped, each ticket lands in `preview_grants` row by row;
> the validity is **60 seconds by default** and **changeable in the admin console** (`preview.ticket_ttl_seconds`, range `1..3600`, §4.21),
> and only **the next ticket issued** uses the new value —— tickets already issued keep their lifetime).

Request body (optional fields):

```json
{ "allocation_ids": ["7b0a1f2e-…", "8c1b2a3f-…"] }
```

- Not passing `allocation_ids` (or passing `null`) ⇒ **all live rows of this FDE** (`state <> 'released'`, including the pre-P5
  `scope='project'` legacy rows), ordered by `port ASC` —— that is exactly "release a whole group in one click".
- Given ⇒ only those rows get tickets, **response order = request order** (the frontend opens the tabs in that order); a duplicated id is `400` (signing two tickets for the same row only wastes one).
- The cap = **`PREVIEW_PORT_COUNT`** (`portal/src/previewpool.js`, the same source as the number-pool block size = 10, **no hardcoded number**).
  The implicit set (no `allocation_ids` given) is bound by that same cap: live rows above the cap (a historical leftover shape) ⇒ `400`, please pass the ids explicitly in batches.

Response `201` (the envelope follows the existing list endpoints, `{items:[...]}`, §1.3):

```json
{
  "items": [
    {
      "id": "7b0a1f2e-9c3d-4e5f-8a6b-1c2d3e4f5a6b",
      "port": 22000,
      "url": "http://alice-p-22000.fde.erix.vip:8090/?preview_ticket=pt_…",
      "ticket": "pt_…",
      "expires_at": "2026-10-23T12:01:00.000Z"
    }
  ]
}
```

| Field | Description |
|---|---|
| `id` / `port` | the allocation and the port this ticket belongs to (the frontend maps the ticket back to its list row by `id`; the order already matches the request) |
| `url` | **the full address already carrying `?preview_ticket=`** (same shape and same rule as the single-ticket endpoint §2.8: scheme/port are derived from the public entry point, the frontend must not stitch it together itself) |
| `ticket` | a one-time short-lived token (only its `sha256` is stored, §2.8) |
| `expires_at` | an ISO timestamp; **the whole batch shares one** (one issuing instant + a freshly read `preview.ticket_ttl_seconds`, **DB > env > default**, contract in §4.21) ⇒ the frontend does not have to compute a TTL per ticket. The single-ticket endpoint returns `expires_in` (seconds), this one returns an absolute moment, because when N tabs open at once "how many seconds each has left" is meaningless, and **they must be opened immediately** is the criterion |

The validation order is the criterion (①② before any SQL):

| # | Condition | HTTP / code |
|---|---|---|
| ① | `allocation_ids` is not an array / an empty array / contains a non-UUID string / contains duplicates / more than `PREVIEW_PORT_COUNT` entries | `400 validation_failed`, `details.field='allocation_ids'` (**zero SQL**, nothing issued) |
| ② | any id **does not belong to the caller's own FDE** / does not exist / its row is already `released` | `404 not_found` (all three cases return **one and the same sentence**: otherwise it becomes an existence probe; the same code as the single-ticket endpoint §2.8) |
| ③ | the implicit set has more live rows than `PREVIEW_PORT_COUNT` | `400 validation_failed`, `details.field='allocation_ids'` |
| ④ | the rate limit (per "user + IP", `PREVIEW_TICKET_RATE_LIMIT_*`) is exhausted | `429 rate_limited` (`retryable=true` + `Retry-After`, the same code as the single-ticket endpoint) |

- **Zero new error codes**: all four codes in the table above are existing codes (`validation_failed` / `not_found` / `rate_limited`), and this endpoint introduces no new `error.code`.
- **The meaning of `retryable`**: only `429 rate_limited` has `retryable=true` (retrying the same request after `Retry-After` is safe —— this endpoint
  persists no business state whatsoever). `400` (shape/cap) and `404` (ownership) must fail when the same request is retried, `retryable=false`, the request itself has to change first.
- **The rate limit counts per ticket**: one request that signs N tickets burns N units of quota (one `check` plus a `recordFailure` per ticket) ⇒ batching does **not**
  `20/60s` by 10; the throttled attempt **signs not a single ticket**.
- **Atomicity (externally "either all succeed or an error is reported")**: no big transaction is opened (each ticket is an independent INSERT, consumers take them one by one independently,
  wrapping them in a transaction would not be more atomic, it would only hold a connection for nothing). The implementation is "**pre-check everything → then issue one by one → compensate on failure**":
  the pre-check (①②③) completes before any issuing ⇒ predictable failures such as out-of-range/over-cap mean **zero writes**; an accident during issuing (under concurrency the allocation gets released,
  a flaky DB) is answered with a single `UPDATE preview_grants SET state='revoked', revoked_at=COALESCE(revoked_at, now())` that takes back **every ticket of this batch
  already issued** and then rethrows (the existing `500` rule) ⇒ it **never returns a half-length `items`**, and the database keeps no leftover ticket that could still be exchanged for a preview cookie within its TTL.
- **Audit: one row per ticket** (`action='auth.preview_ticket_issued'`, `actor_id=` the issuer, `target=` the preview host of that row,
  `details={grant_kind:'ticket', allocation_id, port, token_hash_prefix, expires_at}`). The rule follows §2.8 B3:
  **never the ticket plaintext, and never the ticket-carrying `url`** (the same discipline as `pathOnly` in the forward-auth audit);
  `400/404/429` **write no** audit record.
  ⚠ the single-ticket endpoint `POST /api/ports/:id/preview-ticket` currently **writes zero audit rows** (the implementation as it stands, see §2.8); this endpoint **adds** this audit record
  and does not change the single-ticket endpoint (`issuePreviewTicket` in `preview.js` is untouched by one word, so there is still exactly one issuing rule).
- **Implementation**: `portal/src/http.js#handleBatchPreviewTickets` (dispatch / validation / rate limit / audit) + reuse of
  `portal/src/preview.js#issuePreviewTicket` (**the issuing logic is not copied**: idempotence / hashing / expiry / TTL exist only once);
  the tests `#247①~⑧` in `portal/test/preview-ports.test.js`.

#### Conflict recomputation on an automatically chosen block (closes a known edge of delivery ①, no new contract but it changes how this endpoint is used)

`provisionFdePreviewPorts`: when `blockStart` is **not** given explicitly and `preview_port_block_taken` is hit ⇒ a **new transaction** recomputes
(re-reads the global occupancy → takes the next entirely free aligned block), with **a total attempt cap of 3** (first try + 2 recomputations, `PREVIEW_BLOCK_MAX_ATTEMPTS`);
Once they are exhausted the same code is thrown, and the message points the fallback action at this section's block-change endpoint. **An explicitly given `blockStart` ⇒ no recomputation** (a segment the admin named being taken is exactly the case that should get a human to look).

> ⚠ **the retry covers only the small "port allocation" stretch** (not the whole account opening rolling back and starting over): the provisioning order calls port allocation
>   after the network and the containers have landed and before the LLM linkage (`provisioner.js` verified) ⇒ on conflict **the network/containers already built are not rolled back**, the LLM binding has not run yet.
> the existing `withFdeLock` lock key is `fde:${fdeName}`, which **cannot serialize different FDEs grabbing the same free block**,
> so "the global partial unique index of migration 0019 + recomputation in a new transaction" is the right answer; do not count on adding a lock (spec §8.2).

> **the frontend is already wired up —— #246 delivery ② ticket B**; the #247 batch endpoint is wired up too: the preview-port panel in the workbench's left sidebar has an "Open all previews" entry, one click = sign + open N tabs (**no second confirmation** —— tickets expire after 60 seconds by default, the validity can be changed in the admin console to `1..3600` and takes effect on the next ticket issued); when the popup gets blocked the panel falls back to a list of clickable links that carry the ticket. Batch ticket issuing **likewise happens only on click**: mounting / collapsing / refreshing sign nothing.

### 4.8 Tool Approvals

> ⚠ **Implementation status (#242 full-endpoint self-check, [measured] 2026-10-11): the user-facing approval API is not implemented.**
> What exists is the **internal surface** (`POST /api/internal/runs/:id/approvals` to create, `GET /api/internal/approvals/:id` to poll; see §9);
> `GET /api/approvals` and `POST /api/approvals/:id` have **no branch** in `http.js`'s user-facing dispatch; on real machines both return `404 not_found`,
> and the workbench SPA (`portal/frontend/src`) has zero `approv` references ⇒ **no "pending approval" item is ever produced today**: the engine `erix-agent 0.18.0`
> has no approval hook anywhere (`grep -rni approval src/` → 0 hits); the tool loop never asks the host; on the runner side there is only the **receiving side** (`pendingApproval` + `APPROVAL_DECISION`),
> **there is no sender**; the `APPROVAL_REQUEST` branch at `agentd.js:871` replies `denied` outright and is annotated "left empty for P1" (`agentd.js:14`).
> Tool approvals were once listed as P2 in the `docs/design/fde-platform.md` roadmap; **they are now ruled out of delivery** (#249 closed; the rationale and "under what conditions to reconsider" are in `docs/design/principles.md` §3).
> This section's Approval object and the "late decision `409 approval_expired`" are **no longer a live contract promised externally**, and serve only two purposes:
> ① the **internal surface (§9 U10/U11) and the `approvals` table are kept** as protocol documentation, so a future rebuild need not redesign from scratch; ② to explain why the two user-facing rows return `404`.
> If it is ever reopened: the first missing piece is still the **upstream engine's "pause and await the host's ruling" hook**, not a page button; the tool-risk surface is in `runner-integration.md` §17.

Pending approval items produced by the judge / tool interception (spec §9.1 `approvals` / `tool_calls`).

#### The Approval object

```json
{
  "id": "ap_77",
  "run_id": "9d3b2f1e-...",
  "session_id": "s_3kd9",
  "tool_call": {
    "id": "tc_301",
    "round": 4,
    "name": "bash",
    "input_digest": "rm -rf node_modules && pnpm install",
    "judged": true
  },
  "status": "pending",
  "decided_by": null,
  "decided_at": null,
  "created_at": "2026-09-12T09:05:00.000Z"
}
```

| Field | Description |
|---|---|
| `tool_call.input_digest` | Display summary of the tool's input arguments (full arguments can be large; details via `GET /api/runs/:id`) |
| `status` | `pending` \| `approved` \| `denied` |

> `tool_call.id` / the `tool_call_id` in an approval request is the **external `call_id`** (the event stream's `tool_use`/`tool_result` `tool_call_id`, a string), **not** the `tool_calls.id` internal primary key (the latter is a uuid and is not exposed). The canonical rule is in model.md §1.19. ⚠️ The approval contract was finalized by issue #10; if it is later re-ruled as UUID, #10 governs.

#### `GET /api/approvals?status=pending`

Paginated list, returning only the approval items of the caller's own runs. Response `200 {items, next_cursor}`.

#### `POST /api/approvals/:id`

Request: `{ "decision": "approve", "note": "optional note" }` (`decision`: `approve` \| `deny`).
Response `200`: the updated Approval; once the runner polls the decision it continues/terminates that tool call.
Errors: `404 not_found`; `409 already_decided` (already `approved`/`denied`); `409 approval_expired` (the approval has timed out to `expired`, a late decision is rejected, §9.10).

### 4.9 Admin console LLM model management (`/api/admin/llm/*`, #296)
> ⚠️ **#1181 supersedes the `max_output_tokens` material in this section (2026-12-15).** The console now has a **single `max_tokens` field**; `max_output_tokens` is retired as a separate admin field and the "reset to 1/4" button is gone. Write side writes only `litellm_params.max_tokens` (no longer `model_info.max_output_tokens`), the `≤ floor(context_window/4)` write check still applies to `max_tokens`, and the read side no longer derives a `floor(context_window/4)` "effective value" fallback (no explicit `max_tokens` ⇒ `null`). The runner also no longer clamps to 1/4 (§9.5 / `runner-integration.md`). The `#309`/`#314`/`#316` text below is historical rationale; #1181 wins on any conflict.


The whole line is **admin-only** (non-admin ⇒ `403 forbidden`; error body in §1.1). This section covers only the **model** line,
the focus being to split "rename" into two fields —— for the rest (provider add/delete, user LLM config, heartbeat, price list) the code and the tests are the source of truth.

**One model has two names, and they are not the same thing** (the whole of #296 came from treating them as one):

| Model object field | Where it lands in the gateway | Semantics |
|---|---|---|
| `model_name` (**call name**) | deployment **top level** `model_name` | **Operation plane**: the name an FDE request actually sends. What `fde_llm_bindings.main_model_id` / `main_model_name` (and the embedding/vision columns of the same names) store, and what the per-FDE virtual key allowlist stores, **is always this one** |
| `name` (**display name**) | `model_info.display_name` | Affects only the admin console list and selector display; **defaults to the call name** (LiteLLM's default behaviour, `toModel` reads it back verbatim), changing it does not affect what an FDE sends |

`PATCH /api/admin/llm/models/:id` request-body fields (all optional, but give at least one; `model_info.id` is filled in by the server from the
path parameter, so whatever the client puts there does not count):

| Field | Type | Landing point / validation |
|---|---|---|
| `call_name` | string | **call name** → top-level `model_name` (new in #296). Must be a non-empty string; the server writes it after `trim`; empty after trim ⇒ `400 validation_failed` + `details.field='call_name'`; a name collision with **another** model's call name ⇒ `409 model_name_conflict` (see §1.2). Changing it = changing the name an FDE is currently using ⇒ the admin console **must click through a confirmation first** (zero PATCH before confirming, §2 closing principle: a confirmation box may only hang on a button); on success the portal reconciles at once (next paragraph) |
| `name` | string | display name → `model_info.display_name` (**existing semantics, not one word changed**). Changing it triggers no data-plane action |
| `model` | string | upstream model id → `litellm_params.model` (must not collide with another call name, see above) |
| `type` | `'text'\|'embedding'\|'rerank'\|'vision'` | illegal value ⇒ `400 validation_failed` (`details.field='type'`) |
| `tool_calling` | boolean | supports function calling |
| `context_window` | number \| null | **two write-side checks** (#318 lower bound + #325 shape normalisation, next paragraph): key absent = no change, `null` = no window configured, any other value must **be a positive integer and ≥ 65536**. The landing point is `model_info.context_window`, mirrored in sync into `model_info.metadata.context_window` (the portal read side reads both places, they must stay same-source) |
| `max_tokens` | number \| null | **the only output-cap field (#1181)** → `litellm_params.max_tokens`; accepts a positive integer or `null` (`null` = omit the key in the request shape; on a real gateway LiteLLM v1.103.2 does not actually clear it, #314). Hard ceiling `≤ floor(context_window/4)` ⇒ over the ceiling `400 validation_failed` (`details.field='max_tokens'`); no hard lower bound; when `context_window` is unavailable the 1/4 check is skipped (the admin console warns). A nested `litellm_params.max_tokens` in a create body is validated against the same rules. |
| ~~`max_output_tokens`~~ | — | **retired as an admin field by #1181**: no longer read or written by the portal; the heartbeat downlink key `max_output_tokens` is fed from `litellm_params.max_tokens`. Historical rationale below. |
| `input_cost_per_token` / `output_cost_per_token` | number \| null | explicit pricing ([`../design/fde-platform.md`](../design/fde-platform.md) §11.5); the admin console takes input/output in **USD/1M** and reads the raw value back |
| `cache_read_input_token_cost` / `cache_creation_input_token_cost` | number \| null | **explicit cache rates (#1174)**, same three-state rule as the row above: key absent = unchanged, explicit `null` = cleared, a finite non-negative number = written into **`litellm_params` only** (never `model_info`). The console takes them in **USD/1M** too and `0` is a valid rate (models without a cache-write surcharge). A missing cache rate is **not neutral**: with custom pricing in effect LiteLLM v1.103.2 bills cache read/creation tokens at the **full input rate**, so a model without all four rates reads back `available=false` and cannot be bound ([`../design/fde-platform.md`](../design/fde-platform.md) §11.5)

**`context_window` write-side validation: hard lower bound 65536 (#318) + shape normalisation (#325)**

Both are done in one place, `validateContextWindow()` in `portal/src/llm.js`, with **zero new error codes** (§8.20: always `validation_failed`, the subdivision rides on `details.reason`):

| Check | Rejection | `details` |
|---|---|---|
| **shape**: must be a positive integer (the sole judge is `positiveIntOrNull()`, #316) | `400 validation_failed` | `{field:'context_window', reason:'not_positive_integer', min:65536, value:<actual value>}` |
| **lower bound**: `CONTEXT_WINDOW_MIN = 65_536` | `400 validation_failed` | `{field:'context_window', reason:'too_small', min:65536, value:<actual value>}` |

- **Validation order (hard-wired, the two must not be swapped)**: the **shape** of `context_window` → the **lower bound** of `context_window` → "`max_tokens ≤ floor(window / 4)`".
  Why: otherwise "window 1000 + ceiling 500" would first report "ceiling 250, given 500", the admin would go change the budget, and the real cause (a misconfigured window) would stay hidden.
  In PATCH these two also run **before any gateway request** (not even the one catalog read is sent) ⇒ when the window is misconfigured there are **zero gateway requests and zero partial writes** (the same shape as `model_name_conflict`).
- **Both `reason` wordings are written for admins to read** (they carry the arithmetic and the way out): `too_small` → "the context window may not be below 65536 (given …). Below this value the platform cannot compute a positive compression budget (`window − output ceiling − max(2000, 10%×window)`), compression would silently switch itself off";
  `not_positive_integer` → "the context window must be a positive integer (given …)". The front end **neither translates it nor judges it itself**, `error.message` is surfaced verbatim ([`../design/fde-platform.md`](../design/fde-platform.md) §11.5).
- **No key / `null` sets no lower bound** (#318 body item 3): "no window configured" is a separate pre-existing rule (when setting a budget it reports `max_output_tokens / context_window_missing`);
  and **a left-empty create form sends an explicit `null`** (the "create and edit are asymmetric" bullet below) ⇒ rejecting `null` would block "creating a model with no window configured" (typically: the embedding slot) dead inside the portal.
- **The lower bound governs only the value submitted this time**: small windows that already exist or were configured out-of-band (example: `context_window: 8000`) can still have just their budget changed or just their name changed, and the portal will not reject them because of the new lower bound.
- ⚠ **what is stored is the normalised `number`, not the caller's original string** (#325): the gateway's `model_info.context_window`, the mirrored `metadata.context_window`, and `litellm_params.max_tokens` all receive the result of `positiveIntOrNull()`. Previously the write side **passed values through verbatim**
  (out-of-band, `PATCH {"model_info":{"context_window":"262144"}}` against a real gateway stored it as the string `'262144'`, [measured] on dev 2026-10-20)
  ⇒ a numeric string would stay in the catalog permanently. ⚠ **the read side (list DTO / heartbeat downstream) still reads stored values back verbatim**: write-side normalisation only guarantees that **what the portal writes from now on** is always clean,
  old shapes written in out-of-band are backstopped by #316's read-side normalisation (the runner is unaffected), not by this.
- **Classification: a product constraint, not an engine-safety necessity** (the same classification as the 1/4 ceiling); the [measured] basis and "why 64k rather than 32k" are in
  [`../design/fde-platform.md`](../design/fde-platform.md) §11.5. The runner's upstream gate (#309 slice 2b) **stays untouched**: it backstops out-of-band configuration.

**`max_output_tokens`: the output budget ceiling of a single response (#309 slice 1 + slice 1.5)**

Background (**the main agent reproduced it by running it** on the pinned erix-agent 0.20.0, this is not an inference): the engine-side budget formula is
`budgetTokens = contextWindow − maxOutputTokens − max(2000, ⌈10%·contextWindow⌉)`
(`src/compact/budget.js:23-25`, call site `src/loop/orchestrator.js:1141-1148`, **that block has no try/catch**).
So this number is not a knob where "whatever you fill in is what you get": **as soon as `budgetTokens ≤ 0` comes out, `runToolLoop` throws, before the first round, a
`KitError code=invalid_budget` (`retryable=false`, [measured] message `Computed context budget must be positive
(got -71)`) ⇒ every run dies at startup**, and the error site points only at the engine, never at that input box in the portal
⇒ **the portal must intercept before writing**. (Another easy mistake: filling in an "entirely legal but absurd" absolute value (example: with `ctx=262144` filling
`200000`) raises no error, but only 35929 of budget is left ⇒ almost every round compacts —— the 1/4 ceiling is exactly what blocks this class.)

- **The write side hard-wires a double write**: `model_info.max_output_tokens` (the authoritative slot, read by the portal list and the heartbeat downstream) and
  `litellm_params.max_tokens` (**the value LiteLLM injects upstream when the caller did not send `max_tokens`** ——
  that is exactly where the 131072 in the #309 incident came from) **the same value in both**; when `null` is passed the portal **sends the request in the "clear both places" shape**.
  ⚠ **but on a real gateway it cannot currently be cleared** (the wording #317 fixed reads "passing `null` clears both places"): real LiteLLM v1.103.2 treats
  JSON `null` with **ignore** semantics ([measured] once on the manual path and once on the portal path: HTTP 200 returned while the value did not move by one character, issue **#314**).
  The unit test (`portal/test/llm.test.js`) pins **the request shape sent to the gateway** (the fake does clear it), not the gateway's behaviour.
  ⇒ in the admin console this is a "can set a value, cannot clear" field; and because the edit form treats **left empty = the field is omitted** (next bullet, #314),
  the admin never sees a "clear failed" error, only "that number will not go away".
  Why the double write is mandatory —— the **opposite conclusion** from `call_name`/`name` "each writes its own" above: this field is a **data-plane parameter**
  rather than display metadata; writing only `model_info` yields a second source of truth shaped as "the portal shows 2000, the data plane is still the default"
  (exactly the kind of trap #296 took apart); writing only `litellm_params` leaves the portal and the heartbeat with no authority to read.
- **Read side = a four-level fallback chain for the effective value** (`toModel`, `GET /api/admin/llm/models` and the models embedded in providers,
  plus the heartbeat downstream `models.main` —— **the same `toModel()` product, there is no second implementation**):

  ```
  effective value = model_info.max_output_tokens  -- whatever upstream LiteLLM was configured with (authoritative slot)
         ?? litellm_params.max_tokens             -- same as above (the one the gateway really injects into the request body today)
         ?? floor(positive integer context_window / 4) -- none is configured ⇒ assume 1/4 of the window (new in slice 1.5; #316 tightened
         ?? null                                  --   "positive" into "positive integer": a genuinely fractional window cannot be computed either)
  ```

  - The level-2 fallback is **deliberate**: existing models only have the latter, and without a fallback something already configured would be shown as "not configured".
  - Level 3 (**the fallback value of slice 1.5**): the way `context_window` is taken is **completely same-source** with the portal-display line
    (`model_info.context_window ?? metadata.context_window`), and only a **positive integer** counts (#316):
    - **numeric strings** (`"128000"`) and **integral floats** (`262144.0` / `"262144.0"` / `"1e3"`) ⇒ **normalised to a positive integer** before they take part in the arithmetic;
    - **genuine fractions** (`262144.5`) / `0` / negatives / non-numeric strings / `NaN` / `Infinity` ⇒ always "window unavailable" ⇒ straight to
      level 4's `null`, **never floor (that would invent, on the admin's behalf, a number he never filled in), never send down 0 or NaN**.
    This judge is **the very same one** as the runner's (`positiveIntOrNull()` in `runner/lib/llm-models.js`, the mirror test lives on the other side):
    the old rule only required "positive", so `262144.5` could produce a fallback value in the portal while the runner refused it ⇒
    **the portal displays a window while compaction stays silently off** (the symptom of #316). Today "the window is available" and "the runner can compute a budget" are the same fact.
  - **Missing metadata no longer means compaction off** (the property this slice is really buying): the engine needs `contextWindowTokens` **and**
    `maxOutputTokens` present together before it can derive `budgetTokens` (the master switch of compaction), and "never hand-filled in the portal"
    is the normal state of existing models ⇒ the portal always computes an effective value and sends it down, **so the engine's compaction switch is on by default**.
    ⚠ **there are three cases where compaction stays off** (#317: the original wording "the only case still off is not having `context_window` configured at all" is wrong):
    ① `context_window` is not configured at all; ② the runner does not accept the window shape (a genuine fraction / `≤0` / non-numeric ⇒ the one
    `positiveIntOrNull()` rule shared by portal and runner says unavailable ⇒ the fallback cannot be computed either and the heartbeat carries neither key, see level 3 above and
    `runner/lib/llm-models.js`); ③ the window is **so small** that even the 1/4 backstop yields no positive budget —— with `ctx ≤ 2666`, after clamping it is still non-positive ⇒
    the upstream gate the runner injects, `computeBudget`, throws ⇒ the whole pair is not sent).
    ① and ② are alerted by the upstream one-shot `model_metadata_missing` diagnostic event; ③ by the runner's `model metadata unusable`
    warn, which names them (the wording states both causes, "not carried downstream" and "illegal shape", #316).
  - **Only one number column**: the decision-maker explicitly vetoed the field split "configured value vs assumed value" (his words: what difference does it make,
    however it came about, having a number is enough) ⇒ there are **no** fields such as `effective_max_output_tokens` / `max_output_tokens_source`;
    the DTO carries exactly one key, `max_output_tokens`.
  - the legacy `max_tokens` field and its semantics are **unchanged to the letter** (compatibility surface: it is only read, never written by the fallback);
    when one request sends both, the bound field takes precedence.
- **Hard ceiling (settled by the decision-maker; the server is the sole judge)**: `max_output_tokens ≤ floor(context_window / 4)`.
  Effective window: the new value submitted this time wins (when one PATCH changes both, the old window must not judge the new budget), otherwise it falls back to
  the model's existing `model_info.context_window`. Both rejections are `400 validation_failed` (**zero new error codes**, §8.20):
  - no window ⇒ `details = {field: 'max_output_tokens', reason: 'context_window_missing'}` (no pass for "change only half");
  - over the ceiling ⇒ `details = {field: 'max_output_tokens', max_allowed, context_window}`, and `message` names "the ceiling = 1/4 of context_window" and both numbers.
  The 1/4 is **stricter than the engine's breaking point** (reason: 1/4 is a number an admin can compute in their head, they are not asked to look up the budget formula first); the engine-side one
  stays as the absolute backstop ⇒ **belt and braces, nobody may take either apart**. When the field is not sent, the behaviour is byte-identical to before the change (neither key appears).
  ⚠ **the 1/4 is both the manual-fill ceiling and the fallback value** (slice 1.5): the two numbers are the same `floor(context_window / 4)`
  ⇒ the platform can never produce a value that its own validation would reject (a fallback-computed number stays legal when submitted back).
  if the number is to change anywhere, **both places must change together** (the same `Math.floor`, the same window rule).
- **POST create** (`POST /api/admin/llm/providers/:id/models`) accepts the same fields, and the 1/4 is judged with the **submitted** `context_window`;
  when the field is not sent or sent as `null`, neither key is written into the gateway body.
- **The front end does no local numeric validation** (otherwise it would be a second rule set that goes stale): the form only adds the hint "ceiling = 1/4 of the context window",
  over-ceiling values are always rejected by the server and `error.message` is passed through verbatim (the `errText` convention in `stores/admin.ts`).
  the "reset to 1/4 of the current window" button added by #314 does not break this rule either: it only applies `floor(window / 4)` to **fill the value into the input box**
  (pressing the calculator on someone's behalf), it does not intercept, does not submit, does not judge any ceiling, and the filled-in number still goes through the server.
- ⚠ **"left empty" does not mean the same thing in the create and the edit form** (added by #317; this is the precondition for understanding the "cannot be cleared" above):
  in **create**, leaving it empty sends an **explicit `null`** (the `portal/frontend/src/views/AdminView.vue` line
  `max_output_tokens: modelForm.max_output_tokens ? Number(...) : null`), while in **edit** (PATCH) leaving it empty sends
  **that field omitted** (`...(modelEditForm.max_output_tokens ? { max_output_tokens: ... } : {})`,
  i.e. PATCH's "leave untouched" semantics; the form offers no "clear" button at all). Consequence: on a real gateway `null` has ignore semantics (#314)
  ⇒ **the admin never sees a "clear failed" error** (the edit form never sends `null`), he only sees "that number will not clear";
  and in create, leaving it empty indeed does not write the key, so "creating a model with no budget configured" holds (the read side falls back to `floor(ctx/4)`).
  **#314's resolution** (already done in this version): the gateway is untouched, upstream is not asked to add `max_tokens` to `CLEARABLE_LITELLM_PARAMS`; instead
  ① the edit dialog gets a **"reset to 1/4 of the current window"** (fills the value as `floor(window / 4)`, the same algorithm as the portal read-side fallback;
  **fill only, never auto-submit**, the user may keep editing and click save themselves); ② "**left empty = do not modify**" is written into that field's help text (the two forms'
  asymmetry spelled out on one screen: create = the field is not written, edit = the field is omitted); ③ the word "clear" no longer appears in the forms (no illusion about what cannot be done).
  zero server-side change (the reset is only a front-end filling action).

**Alias cross-reference table: one thing with six names across six layers (#309 slice 1.5; the runner row was added by #317)**

This concept crosses three namespaces, LiteLLM, the portal and erix-agent, **the names disagree but they denote the same thing** —— historically
#296 (two names) and #309 (one number taken as two) are both traps of this kind. The table follows; **this project's own side (portal DTO /
form / heartbeat downstream) is always called `max_output_tokens`**, and no second spelling may appear (`maxOut`, `outputLimit`,
`outputBudget` all count as divergence):

| Layer | Name | Who defines it |
|---|---|---|
| LiteLLM authoritative slot | `model_info.max_output_tokens` | LiteLLM |
| LiteLLM request parameter | `litellm_params.max_tokens` | LiteLLM |
| portal DTO / form / heartbeat downstream | `max_output_tokens` | this project |
| **runner heartbeat parsing and clamping (the row added by #317)** | the two heartbeat snake_case keys `context_window` / `max_output_tokens` → **positive-integer normalisation** (`positiveIntOrNull`, #316) → `floor(ctx/4)` clamping (`resolveModelMetadata`) → if the upstream gate throws, **the whole pair is not sent** | this project |
| what erix-agent uses to compute the compaction budget | `runToolLoop({modelMetadata:{contextWindowTokens, maxOutputTokens}})` | upstream |
| what erix-agent sends to the model | `runToolLoop({maxTokens})` → request body `max_tokens` | upstream |

**`modelMetadata.maxOutputTokens` (budget arithmetic) and `maxTokens` (what really goes to the model) are two distinct upstream parameters,
do not treat them as one**: the former only participates in the `budgetTokens` computation (missing it equals compaction being off), the latter really enters the request body.
This project's **#309 slice 2** will feed **the same number** computed by the portal into both places at once (the heartbeat carries a single copy, split in two when the runner is wired
up) —— what this section writes down is "the portal side has only one number column", not "upstream has only one parameter".

Two points beyond the names that are easy to miss: ① the portal's **heartbeat downstream** uses `max_output_tokens` (same name and same value as the DTO,
§9.5); ② since slice 2 the write-side `litellm_params.max_tokens` has degraded into a backstop for "callers outside the platform (an FDE curling it itself,
a trial run in the gateway UI)" —— **that is the reason it is kept, not "the engine reads it"**.

**With `call_name` present and the call name genuinely changed ⇒ the portal runs one reconciliation immediately after the gateway rename succeeds** (#296, the judge is exactly the same one as the §8.25 heartbeat):


```
SELECT fde_id FROM fde_llm_bindings
 WHERE main_model_id = $1 OR embedding_model_id = $1 OR vision_model_id = $1   -- $1 = model_info.id
   → for each binding run getFdeLlmHeartbeatModels (**reuse** that heartbeat path, do not write a second copy of the union logic)
     → the per-FDE virtual key allowlist is written as the **union of the old and new names** (widen the name space first)
     → then write back *_model_name = the new call name (*_model_id stays unchanged ⇒ LiteLLM does not rebuild, in-flight traffic is not cut)
```

- The N affected FDEs together issue **exactly one** `GET /model/info`: the 60s TTL mapping taken before the rename must be bypassed (with the stale mapping it would conclude
  "no drift" ⇒ an empty reconciliation, and after the admin renamed, the FDE still gets 403).
- **Only the `ctx.llmGateway` singleton is passed down**: that TTL cache hangs off the LlmClient instance and is slotted by client identity,
  so doing another `new LlmClient(...)` inside a route amounts to swapping in a different cache (the §8.25 cache-identity trap, a unit test that injects a gateway cannot see it).
- **[measured]** on a real instance (dev gateway v1.103.2): during a rename LiteLLM itself rewrites the key's `models` to "only the new name"
  ⇒ **this union is the mandatory move**, not an optional optimisation.
- Reconciliation failure / gateway unreachable ⇒ only a `warn` (`[llm] model rename reconcile ...`): **`model_name` is not reverted**.
  the rename has already landed in the gateway, and dragging the PATCH into a 500 would only tempt the admin to retry a second rename; the reason for no automatic rollback is the same as §8.25.
- The sentence "renaming inside the portal is not a drift source" needs a patch from here on: **a rename turns the FDEs that reference it into drift** (`*_model_name`
  temporarily pointing at the old name), and reconciling immediately is exactly what keeps that window as short as possible —— the in-place comment is in the code.

#### 4.9-1 Provider write surface, the model catalog, and block/unblock (`/api/admin/llm/providers*`, `/api/admin/llm/models*)`

> **Numbering note** (so nobody reads it as "there should be a 4.9-2…4.9-5 above"): `§4.9` previously had **no `4.9-N` sub-numbers at all** (verified now: `git show origin/main:docs/api/portal.md | grep -c '4\.9-[0-9]'` ⇒ **0**), and this is the **first** sub-number registered by this batch, starting at 1. (retro-registered by #777 A2)

This section **documents only this site's own contract + which upstream action it forwards**. The three rulings are settled up front (otherwise this section gets read as "LiteLLM's fields are this site's contract"):

- **The single source of truth for the model catalog is LiteLLM's database**, and this site **persists nothing**: `GET /api/admin/llm/models` is simply the
  projection of upstream `GET /model/info` (`llm-gateway.js:155` → `llm.listModels` `llm.js:391-394`). Providers (credentials) are the same, upstream is `GET/POST /credentials`
  and `PATCH|DELETE /credentials/{name}` (`llm-gateway.js:141`, `:161-164`) —— **one provider = one credential** (1:1).
- **There is exactly one enable/disable semantic: the model's `block` / `unblock`**. A credential has **no** enable/disable: an `enabled` in the `PATCH` body is **rejected on the spot**
  (`llm.js:515-520`, message "LiteLLM credential does not support enable/disable; delete the credential or manage its models", `details.field='enabled'`).
  The read-side `enabled` is not our column either, it is **derived** from the upstream block flag: `enabled = !(model_info.blocked === true)` (`llm.js:167-169`, `:356`).
- **Changing which models an FDE may use (the allowlist) does not go through this section**: that is the per-FDE virtual key's allowlist, whose rule is "extend the allowlist via `/key/update`,
  **no key re-minting** (the #289/#296 reconciliation chain at the end of §4.9). This section's write surface touches only credential / deployment, **never a key**.

| Method + path | This site's request | This site's success response | The upstream action forwarded |
|---|---|---|---|
| `POST /api/admin/llm/providers` | `{ credential_name \| name (required), base_url?, api_key?, credential_info?, credential_values? }` (via `requireJson` in §1.5)| **`201`** `{ provider }` | `POST /credentials` (body: `credential_name` / `credential_info` / `credential_values`)|
| `PATCH /api/admin/llm/providers/:id` | `{ base_url?, api_key?, credential_info?, credential_values? }` (the top-level `base_url` / `api_key` are this site's **shorthands** for `credential_values.api_base` / `credential_values.api_key`, #1179; ⚠ a given `credential_values` **must be an object** —— `null`/array/scalar ⇒ `400 validation_failed` with `details.field='credential_values'`); ⚠ **any value of `enabled` ⇒ `400`**; the remaining keys are ignored | `200` `{ provider }` | `GET /credentials` (fetches the current state first only when a shorthand `base_url`/`api_key` was given **without** `credential_values`) + `PATCH /credentials/{name}` (the body always carries `credential_name`) |
| `DELETE /api/admin/llm/providers/:id` | no body | **`204` no response body** | `DELETE /credentials/{name}` |
| `GET /api/admin/llm/models` | **no parameters** (not read even if given), **no pagination** | `200 { items: [model object] }` | `GET /model/info` |
| `POST /api/admin/llm/models/:id/block` | **body not read** | `200 { model_id, enabled: false }` | `POST /model/block` (body `{model_id}`)|
| `POST /api/admin/llm/models/:id/unblock` | **body not read** | `200 { model_id, enabled: true }` | `POST /model/unblock` (body `{model_id}`)|
| `GET /api/admin/llm/providers/:id/upstream-models` | **no parameters** (not read even if given) | `200 { items: [{ id, owned_by }] }` (ids de-duplicated + ascending; `owned_by` is `null` when upstream gives a non-string) | this site's own `GET {api_base}/models` (OpenAI-compatible), called **directly** with that credential's raw `api_base` + `api_key` — **not** the LiteLLM admin API |

**`GET /api/admin/llm/providers/:id/upstream-models` — read-only listing of the provider's own upstream (`llm.js#listUpstreamModels`)**: this is **not** a LiteLLM admin call. The server reads that credential's **raw** `api_base` / `api_key` (from `credential_values`, before masking), strips trailing slashes off `api_base`, and issues `GET {api_base}/models` (`Authorization: Bearer <api_key>` + `Accept: application/json`, with an `AbortController` timeout). Only the **OpenAI-compatible** `/models` shape is supported: a `2xx` body whose `data` is an array is projected to `{items:[{id, owned_by}]}` (an id is kept only when it is a non-empty string; de-duplicated, sorted ascending; `owned_by` becomes `null` for a non-string). **A non-OpenAI-compatible upstream (a `2xx` body with no `data` array, a non-JSON body, or a non-empty `data` array that yields zero usable ids) is reported as `502`** — there is no per-vendor adapter (a non-empty `data` with no usable id is an incompatible shape, **not** an empty catalog; a genuinely empty `data: []` is still `200 {items:[]}`). The failure copy is **fixed bilingual** (whatever language the upstream replies in never decides what the admin reads); the sanitized upstream detail goes only into `details.upstream`. **The `api_key` never appears in any message / `details` / log** — `safeMessage` is fed the `api_key` among its secrets. Missing credential ⇒ `404 not_found`; a credential with no `base_url` / no `api_key` ⇒ `400 validation_failed` (`details.field` is `base_url` or `api_key`); a timeout ⇒ `504`. **Read-only: no audit row is written.**

**The identity of the path parameters (easy to misread)**: on the two provider routes `:id` is the **credential name** (not a UUID), on the three model routes it is upstream's
`model_info.id` (`llm.js:171-173`). Both only pass through `decodeURIComponent` (`http.js:2027`, `:2059`, `:2084`),
**no shape validation**; when nothing is found this site **does not backstop** (only the branch that gives a shorthand `base_url` / `api_key` without `credential_values` queries the current state first and yields `404`, `llm.js:545-554`),
everything else is handed to upstream verbatim, and upstream's error is mapped by `LlmGatewayError` into `llm_gateway_error` with **the status code passed through unchanged**
(`http.js:1092-1094`, so when upstream replies 401/403/404/5xx you get that very number, not always 5xx).

**The keys of the `provider` object (verbatim, `toProvider`, `llm.js:366-379`), seven of them**: `id` (= the credential name), `name`
(`credential_info.display_name ?? credential_info.name ?? the name`), `base_url` (`credential_values.api_base ??
.base_url ?? ''`), `api_format`, `credential_info`, `credential_values`, `models`. ⚠ three things:

1. **`api_format` is a literal `'openai'` hard-coded by this site** (`llm.js:374`), **it is not read from upstream** —— it is merely part of the DTO shape,
   it must not be taken as a contract that "this site supports several API formats" (historically it was the leftover shape of the local table `llm_providers.api_format`, that table is retired, see
   the retirement note in [`../data/model.md`](../data/model.md)).
2. **on the write surface `models` is always `[]`** (`toProviderMutationResult` passes exactly an empty array, `llm.js:381-389`): the POST/PATCH responses do **not**
   return the model list on the side, so after a change the front end must re-pull a GET. Only `GET /api/admin/llm/providers` yields a real list (the entry already registered in §0.1).
3. **`credential_info` / `credential_values` are masked pass-throughs of the upstream objects**: only strings whose key name looks like `api_key`/`master_key` go through
   `maskKey` (`sk-...<last 4>`, shorter than 8 characters ⇒ `***`; `llm.js:75-78`, `:127-134`), **the remaining keys are echoed verbatim**. ⇒ if upstream renames the keys in those two
   dicts, the response changes along with them; the front end **must not depend on their internal key set** (except `api_base` / `api_key`, which this site explicitly reads).
   The response **never echoes the plaintext secret**.

**Field normalisation on `POST` (`createProvider`, `llm.js:490-511`)**: the name is taken as `credential_name ?? name`, and empty after trim ⇒
`400 validation_failed` + `details.field='name'` (**`details.field` is `name`, not `credential_name`**). When `credential_info` is not given, this site **fills it in for you**
`{ credential_name: <the trimmed name>, description: <input.description ?? the name> }`; `base_url` / `api_key` **are not separate columns**, they are written respectively into
`credential_values.api_base` / `credential_values.api_key` (written only when those two keys are `!== undefined`, so passing `null` really does send `null` upstream).

**The two-step semantics of `PATCH` and three traps (`updateProvider`, `llm.js:513-565`)**: the body sent upstream **must carry `credential_name`** (the value of the path parameter,
`llm.js:556`) —— it is a **required** field of LiteLLM v1.103.2's `UpdateCredentialItem` (`litellm/models/credentials.py:34-38`), and omitting it is a hard `422`
(`{"type":"missing","loc":["body","credential_name"],"msg":"Field required"}`, measured against the dev gateway); only once it is present does a nonexistent credential go
back to answering `404`. The top-level `base_url` / `api_key` are **this site's shorthands** and land in `credential_values.api_base` / `credential_values.api_key` (the same
rule as `createProvider`); when `credential_values` is given as well, the fields merge key by key and the **shorthand wins** on a shared key (`api_key` overrides
`credential_values.api_key`). The pre-query semantics are unchanged: when only shorthands are given (`credential_values` absent), this site first `GET /credentials` to find
the credential of that name (**not found ⇒ `404 not_found`**, `llm.js:549`) and then sends only the keys actually given (`llm.js:545-554`); when `credential_values` is given
it **does not pre-query** (a credential that does not exist gets upstream's error, not our 404, `llm.js:539-544`). ⚠ Trap two: in the body sent to upstream `credential_info`
is **always present** (when not given it is `{}`, `llm.js:555-559`) —— that is **this site's shape**, not a LiteLLM requirement for an empty dictionary. ⚠ Trap three:
`credential_values` **when present must be an object** —— `null`, an array or a scalar is rejected on the spot with `400 validation_failed` +
`details.field='credential_values'`, **before any gateway request** (including that pre-query, `llm.js:525-531`); it is **never silently dropped** (the old shape check treated
`credential_values: null` as "not given", so the caller got a `200` while the upstream credentials stayed untouched).

**The collateral surface and idempotence of `DELETE`**: this site **does not pre-check** "are there still models hanging under it", and does not check `fde_llm_bindings` references either; upstream deleting a credential
changes the model catalog along with it (the comment and the cache invalidation at `llm.js:569-570` exist for exactly that reason). A repeated second delete **is not idempotent on our side**: we do not backstop "already deleted",
the N-th attempt simply waits for upstream's answer (therefore the claim "deleting something nonexistent ⇒ `204`" **does not hold on our side** and must not be written into the front end).

**The keys of the model object (verbatim, `toModel`, `llm.js:330-364`), twenty-two of them**: `id`, `provider_id`, `model_id`, `model_name`, `name`, `type`,
`tool_calling`, `context_window`, `max_tokens`, `max_output_tokens`, `enabled`, `available`, `input_cost_per_token`, `output_cost_per_token`,
`cache_read_input_token_cost`, `cache_creation_input_token_cost`, `pricing_configured`, `cache_pricing_configured`, `pricing_source`, `pricing_sources`,
`litellm_params`, `model_info`. This section **only fixes where the shape comes from**, it does not rewrite semantics: the two names (the `model_name` call name
vs the `name` display name) are in the #296 passage above, the write-side checks of `context_window` / `max_output_tokens` in the two sections above, and the pricing rules
(including the cache rates and the availability gate) in [`../design/fde-platform.md`](../design/fde-platform.md) §11.5.

**The pricing fields and the availability gate (#1174)**. The four rates are **effective values** per token (`null` when nothing resolves); a `0` is a real configured value.
`pricing_sources` is a four-key object (`input_cost_per_token` / `output_cost_per_token` / `cache_read_input_token_cost` / `cache_creation_input_token_cost`) naming where each
effective value actually comes from:

| Value | Meaning |
|---|---|
| `override` | written explicitly into `litellm_params` (or listed by the server in `model_info.pricing_overrides`) |
| `cost_map` | no custom pricing in effect, and the built-in LiteLLM cost map holds that field (the `model_info` value) |
| `fallback_input` | **LiteLLM actually bills this at the effective input rate**: custom pricing is in effect (any explicit rate) while that cache field was never set, or the cost-map row has no cache row. The number displayed is what gets charged, but nobody configured it |
| `none` | not even the input rate is available |

- `pricing_configured` keeps its #164 meaning (input **and** output both available); `pricing_source` keeps the coarse three-state (`override` / `cost_map` / `none`).
- `cache_pricing_configured` is `true` only when **both** cache rates are `override` or `cost_map` — `fallback_input` does **not** count, because "billed at the input rate" is silently wrong money, not configured money.
- ⚠ **Custom pricing suppresses the cost map for every field of that deployment** (measured on the gateway: a deployment that only sets `litellm_params.input_cost_per_token` still shows the cost-map `output_cost_per_token` in `model_info`, while the real request's `cost_breakdown` bills output as `0`). An input/output field that was not explicitly set is therefore reported as `source='none'` with value `null` — **not** as a `cost_map` hit — and the number still visible in `model_info` is a display leftover, not what gets billed.
- ⚠ **What switches custom pricing on is not the four rates the portal manages.** LiteLLM's `use_custom_pricing_for_model` looks at the whole `CustomPricingLiteLLMParams` set (`input_cost_per_second`, `output_cost_per_second`, `input_cost_per_audio_token`, `tiered_pricing`, …), so a model priced per second or per audio token is in custom pricing too and its cost-map rates stop applying. The gateway summarises the explicitly overridden fields in `model_info.pricing_overrides` (measured: an input-only probe reports `['input_cost_per_token']`, a pure cost-map model reports `[]`) ⇒ the portal treats a **non-empty** `pricing_overrides` as custom pricing, and `pricing_source` then reads `override`.
- `available = !model_info.blocked && pricing_configured && cache_pricing_configured` — **all four rates or the model is unusable**. A model with incomplete pricing can still be created and saved (a draft; cache-only counts as one too), but `validateSlotModel()` rejects it for every slot with `400 validation_failed` + `details.field=<slot>` (`llm.js:1959-1962`, reached by both the admin onboarding path and the FDE self-service change), the admin console drops it from the slot dropdowns and badges it, while **existing** bindings keep running and only warn (the next save / re-bind is what gets rejected).
- ⚠ **The prefill rule the front end depends on**: a field is prefilled in the edit dialog **only when its own `pricing_sources[field]` is `override`** — prefilling a `cost_map` or `fallback_input` value would freeze today's cost map into an explicit override.
⚠ **`model_id` is a duplicate alias of `id`** (the very same `modelId(model)` product), not another field; `litellm_params` / `model_info` are likewise
**masked pass-throughs of the upstream dictionaries** (the front end must not read them as our contract, apart from what this site explicitly uses such as `model_info.blocked` / `context_window` / `max_output_tokens`).
⚠ **`type` is a derived value** (`modelType`, `llm.js:148-158`): first look at whether upstream's `model_info.type` / `model_type` / `metadata.type` / `metadata.model_type`
are in the **seven-value list** `text` / `embedding` / `vision` / `rerank` / `audio-tts` / `audio-stt` / `image-gen` (`llm.js:11`), otherwise infer from
`mode` (`embedding` / `image_generation` / `rerank`), **none match ⇒ `text`**. ⚠ **the read side's seven values ≠ the write side's four**: above in this section, the
`PATCH` table accepts only `text` / `embedding` / `rerank` / `vision`; `audio-tts` / `audio-stt` / `image-gen` **cannot be written** (they can only be read out of upstream).

**The responses of the two block routes are not facts, they are derived**: in `{ model_id, enabled }` the `model_id` is **the path parameter echoed verbatim**, and `enabled` is a constant computed from the action
(`block` ⇒ `false`, `unblock` ⇒ `true`, `http.js:2087`) —— **this site does not read the catalog back, writes nothing to the database and writes no audit row**. To confirm the block really took effect,
you can only pull `GET /api/admin/llm/models` once more and look at `enabled` (or `model_info.blocked`).

### 4.10 Admin console FDE period quota and usage (`/api/admin/fdes/:fde/llm/budget` · `/usage`, #719)

Quota terms: **the unit is USD / period**, and the period is decided by the LiteLLM virtual key's `budget_duration`. The whitelist
**allows only** `'1d'` and `'1mo'` (default `'1mo'`). `budget_usd` lands in `max_budget` and `budget_period` is passed
through verbatim as `budget_duration`; **portal never derives or converts the period itself**. The DB source of truth is
`fde_llm_bindings.budget_usd` + `budget_period` — migration 0047, the two columns are NULL together / non-NULL together,
and `NULL` = no limit. portal **never computes tokens itself**: this period's usage and the historical usage are both read from LiteLLM's own endpoints. All three endpoints **require admin** (`requireAdmin`, non-admin ⇒ 403 `forbidden`);
the `:fde` path parameter goes through the same `validateFdeName` as the other admin endpoints (illegal syntax ⇒ 400 `validation_failed`, `details.field='fde_name'`).

| Method + path | Request | Success response | Errors |
| --- | --- | --- | --- |
| `PUT /api/admin/fdes/:fde/llm/budget` | body `{ budget_usd: number \| null, budget_period?: '1d' \| '1mo' }` — `budget_usd=null` = unlimited, and `budget_period` is ignored and cleared along with it; otherwise it must be a finite positive number ≤ 100000, and `budget_period` defaults to `'1mo'` | `200 { quota }`, same shape as GET and **includes `model`**; ⚠ the branch where the gateway read-back fails after commit **still returns DB-side values and still carries `model`** — `spend`/`remaining` set to `null`, `model` taken from the DB's `main_model_name` — which keeps PUT and GET same-shaped | `400 validation_failed` — `details.field='budget_usd'` for 0 / negative / NaN / over the cap, `details.field='budget_period'` for anything outside the `{1d,1mo}` whitelist such as `30d`/`7d`/`1m`/`monthly`/empty string; **any illegal value means the gateway is not called and the DB is not written**; `404 not_found` when there is no active litellm binding; `502`/`503`/`504` `LlmGatewayError` — a gateway failure ⇒ **no DB write**, an old value is kept rather than forking the DB and the key |
| `GET /api/admin/fdes/:fde/llm/budget` | — | `200 { quota }`: `{ budget_usd, budget_period, max_budget, budget_duration, budget_reset_at, spend, remaining, spend_scope, model }` — `budget_usd`/`budget_period` come from the DB, the rest from `keyInfo`; `model` is the **main model name** (`fde_llm_bindings.main_model_name`, the same source as the `model` in the session-detail DTO): it is the true value whenever an active binding exists, otherwise `null`; `remaining = max_budget - spend`, `null` when there is no quota; **`spend_scope` is the sole basis for the front end's used-amount label**: non-empty `budget_duration` ⇒ `'period'`, i.e. `spend` is what this period used; no quota ⇒ `'lifetime'`, i.e. `spend` is the lifetime total | `404 not_found` (no active binding); `5xx` as above. **A full `api_key` never appears in a response** |
 | `GET /api/admin/llm/key-usage` | — (no parameters) | `200 { truncated: boolean, rows: [{ fde_name, budget_usd, budget_period, max_budget, budget_duration, budget_reset_at, spend, remaining, spend_scope, model }] }`: lists the quota state of **every** active litellm binding across the whole table in **one** call; this endpoint **does not fetch the main model name explicitly** ⇒ each row's `model` is **always `null`** (same shape as GET budget but left unfilled); `budget_usd`/`budget_period` come from the DB while the rest are matched by **`key_id == gateway token`** against the key objects of `/key/list` to read gateway numbers; **`spend_scope` stays the sole criterion for the used label**, and `null` = no reading at all (no active key / that token not found in the gateway) ⇒ the front end renders `—`, **never treated as 0**; `truncated=true` = **a partial result only** (the gateway's key count blew the paging fuse, or it never reported `total_pages` yet handed back a full page), and bindings left uncovered likewise go `spend=null` ⇒ `—`, so nothing claims "not a cent spent" | gateway failure ⇒ `llm_gateway_error` and **the status code is the upstream one** — `LlmGatewayError.status` is passed through as-is, so an upstream 401/403/5xx comes back as itself rather than always 5xx. **The outward text is a fixed bilingual pair**: `LiteLLM 上游请求失败` / `LiteLLM upstream request failed` are emitted verbatim from portal/src/llm-gateway.js:31 and llm-gateway.js:32 (issue #1086 must-fix ③: whatever the upstream answers no longer decides which language the admin sees), and the `safeMessage`-sanitized upstream detail travels in the error body's `details.upstream` without any secret ⇒ the whole column degrades to `—` while the user list itself is unaffected; `403 forbidden` (non-admin) |
| `GET /api/admin/fdes/:fde/llm/usage?days=30` | `days` defaults to 30; must be an integer in 1–90 | `200 { days: [{ date, spend, prompt_tokens, completion_tokens, total_tokens, api_requests }], totals: { spend, total_tokens } }` (the date range is computed in local UTC+8 and `timezone=480` is sent to LiteLLM) | `400 validation_failed` (`details.field='days'`: non-integer / <1 / >90); `404 not_found` (no binding or no `gateway_user_id`); `5xx` as above |

> `spend` is a **running counter**: it resets per period only when a `budget_duration` exists; with no quota it is a **lifetime total**.
> So for an FDE without a quota, `spend` must not be labelled "used this period" — that is exactly why `spend_scope` exists (the front end must not derive it itself).
>
> Why the admin console's user list reads `/key/list` **for the whole table** for its "period / usage" columns instead of the daily aggregate (issue #800): the daily aggregate endpoint `/user/daily/activity/aggregated` **does not group by user** (the source deliberately drops the entity column from GROUP BY), so summing per person would take N calls (one per person); `/key/list` covers `spend`/`max_budget`/`budget_duration`/`budget_reset_at` for every key in a single call ([measured] on v1.103.2, `size` cap 100). **The match key is `fde_llm_bindings.key_id == the gateway token` (the sha256 hex of the virtual key plaintext), not `key_alias`** — reissuing/revoking leaves old rows under the same alias, and matching by alias would cross into someone else's money.

Why PUT goes **gateway first, DB second**: the quota lives on the key. If the gateway write fails while the DB has already changed ⇒ the next reissued key pushes the new value, yet the current key keeps the old quota (a fork); and if the DB were written first and the gateway then failed, the DB would carry a quota that the key lacks. The chosen trade-off is "rather keep the old value", so **the DB is written only once the gateway succeeded**. When an existing key is re-saved, `updateKey` ships the quota together with it (with a quota ⇒ both fields; without one ⇒ an explicit `max_budget:null, budget_duration:null`).

Period semantics ([measured] on LiteLLM v1.103.2, see design doc §11.5): `1d` = every day at `reset_time_of_day` (this environment's `Asia/Shanghai` local midnight); `1mo` = **the 1st of each month** at `reset_time_of_day`, and `value != 1` throws outright; `30d`/`7d`/`1m` are not "some days/months later" but are special-cased into week/month/minute — so anything outside the whitelist is never accepted.

Zero new codes in the error mapping (§8.20): quota validation reuses `LlmError('validation_failed')` and `not_found`; an unreachable gateway keeps riding `LlmGatewayError`→`httpStatus`. The implementation is `setFdeBudget` / `getFdeBudget` / `getFdeBudgetUsage` in `portal/src/llm.js`; the behaviour is pinned by `portal/test/llm.test.js`.

> **User-side projection from the same source (#808)**: an ordinary FDE reads **their own** quota/usage through `GET /api/me/llm-quota` (§2.14) and `GET /api/me/llm-usage?days=30` (§2.15) — **the very same `projectQuota` projection and the very same `getFdeBudgetUsage` daily aggregate**, except that the person is taken from `session.user.fde_name` and there is no parameter surface. The admin side of this section can read **any** `:fde` (admin-only), while the user side can only read itself; the two agree verbatim on field shapes and on the `spend_scope`/`null` terms.

#### 4.10-1 Reading and writing an FDE's LLM binding: `GET|PUT /api/admin/fdes/:fde/llm` (#777 A4 back-registration)

The two endpoints of this subsection are **a different thing** from §4.10's `budget` / `usage`: those two read "how much money was spent", while these two read and write
"which provider this FDE uses and which three model slots". The entry is the same as §4.10: `requireAdmin` + `validateFdeName` (illegal syntax ⇒ `400`
`validation_failed`, `details.field='fde_name'`); the implementation is `http.js:2647-2680` + `llm.js:901-926`, `:1323-1329`, `:1734-1953`.

| Method + path | Request | Success response | Errors |
|---|---|---|---|
| `GET /api/admin/fdes/:fde/llm` | — (no parameters) | `200 { config, active_run }`. **A missing binding still returns `200`** with `config:null`. `config` has twelve keys: `provider_id`, `provider_name` (an **alias** of `provider_id`, the same value), `gateway`, `gateway_user_id`, `key_id`, `key_alias`, `api_key` (**masked**: `sk-...` + the last 4 characters, `maskKey`), `budget_usd`, `budget_period`, `main`/`embedding`/`vision` (model slots: `{model_id, name, type}` or `null`). `active_run` = a run of that FDE that is `queued`/`running`/`cancelling` | `404 not_found` (**the table has no active user with that `fde_name`**, `llm.js:1325`; note this is **not** "there is no binding" — no binding is a `200`); `502 llm_gateway_error` (the binding row exists but the data-plane model name is lost ⇒ `slot()` throws on the spot, `llm.js:892-897`) |
| `PUT /api/admin/fdes/:fde/llm` | goes through §1.5's `Content-Type` gate; body `{ provider_id, main_model_id, embedding_model_id?, vision_model_id?, api_key?, force? }` | `200 { config }` — ⚠ the `config` here has **only nine keys** (`provider_id`, `provider_name`, `gateway`, `key_id`, `key_alias`, `api_key` masked, `main`, `embedding`, `vision`) and carries **no** `gateway_user_id` / `budget_usd` / `budget_period` ⇒ **the `config` of GET and of PUT are not same-shaped**, so after a change the front end must re-fetch GET and must not overwrite the list row with PUT's response | `400 validation_failed` (`details.field='provider_id'` / `'main_model_id'` missing; **`details.field='api_key'`**: `api_key` is rejected whenever it is not `undefined`/`null`/`""` — the upstream key has to live in the LiteLLM credential and **must not be submitted per FDE**); `404 not_found` (the user does not exist or is not active); `409 active_run_conflict` (the current binding is active, this is not the same binding, `force=true` was not sent, and the FDE has an active run); `llm_gateway_error` (**the status code is passed through as-is**, model selection reads the gateway's catalog) |

- **Idempotency and "changing the allowlist does not reissue the key"**: PUT first compares "same binding" (`provider_id` + the ids of the three model slots **and** the data-plane names all equal, and the current
  binding is active) — same binding ⇒ **short-circuit**: zero gateway writes, zero audit, zero reissue, and it returns the masked config directly (clicking save twice does not swap the key out).
  A different binding but the existing key still usable ⇒ it takes **`/key/update`, which changes only the allowlist** (`generation` is not bumped, `rotated_at` stays put,
  `llm.js:1826-1848`); only "no usable key / the key is already gone from the gateway" causes a **reissue** (`generation + 1` + `rotated_at`).
  On a reissue the old key is `deleteKey`'d after the commit. **The quota is never converted by itself**: re-saving an existing key ships the quota stored in the DB along with it
  (no quota ⇒ an explicit `max_budget:null, budget_duration:null`) — that is the other half of §4.10's no-recompute rule.
- **Side effects**: inside the transaction, `pg_advisory_xact_lock('llm-binding:<fde_name>')` + a `fde_llm_bindings` upsert +
  `audit_log` (`llm.config_updated`, whose details carry `virtual_key_action ∈ allowlist_updated|rotated|created`) +
  an `llm_binding` change item in the outbox (route delivery depends on it). **If the transaction fails and a key was already freshly minted ⇒ the new key is deleted first, then the error is rethrown** (no orphan left behind).
- **A full `api_key` never appears in a response** (the virtual key plaintext exists only during the one step that mints it; once it leaves the interface it has gone through `maskKey`).

### 4.11 The five file-preview channels (issue #366 / #795)

> Spec: issue #366 (the channel skeleton) + #795 (Office / archives moved to front-end rendering); implementation: `portal/src/dirs.js`
> (`resolveJailedFile`/`openFileStream`), `portal/src/previewmiss.js`,
> `portal/frontend/src/lib/previewRoute.ts` and `portal/frontend/src/components/` (Office*/ZipListing).

The front end routes every file to one of five channels by extension (`previewChannel()`; the front-end and back-end extension lists are pinned against each other):

| Channel | Formats | Link |
|---|---|---|
| `native-json` | text / md / small images | `GET /api/file` (defaults to json; §P6's old behaviour, word for word unchanged) |
| `native-stream` | pdf / audio-video / large images | `GET /api/file?mode=stream` (Range/206, `<object>`/`<video>`/`<audio>`) |
| `native-office` | docx/xlsx/xls/pptx | a front-end rendering library draws it directly (docx-preview / SheetJS / pptx-preview), and **the bytes go through `GET /api/file?mode=stream`**; >20MB or a failed render ⇒ degrade to download |
| `native-zip` | zip | the front-end jszip only lists the directory (no extraction, no per-entry download), bytes as above |
| `other` | unknown | download only (`?mode=download`) |

**The `mode` parameter of `GET /api/file`**: `json` (the default, the old behaviour) / `stream` / `download`. On the stream channel
a single Range → `206` (`Accept-Ranges: bytes`; unsatisfiable → `416`; multiple Ranges or a malformed header count as no Range and degrade to a whole-body `200`);
a MIME whitelist (bitmaps / pdf / mp4 / webm / mov / mp3 / wav / ogg / m4a), and **anything outside the whitelist is `application/octet-stream`
with `attachment` forced**, `text/html` is never served inline (the same-origin XSS red line); the cap is 512MB (`413`), and nothing is read into memory.
Every streaming response carries `X-Content-Type-Options: nosniff` (so a browser cannot sniff octet-stream into an executable document).
**Active content such as `.svg` is always downgraded to `application/octet-stream` + `attachment` (never inline, issue #771)**:
SVG embeds `<script>`/`onload`, and when it is served inline as `image/svg+xml` those scripts execute inside the portal's own origin, which is
the very same red line as `text/html`. The `.svg` behaviour of the JSON channel is unchanged (a data URL of `kind: 'image'`; an SVG inside the front end's `<img>` does not run scripts).
The JSON channel's 415/413 also write a `preview_miss_stats` telemetry row (see below).

**`GET /api/admin/preview-misses?days=14`** (admin) → `{ days, items: [{day, kind, ext, hits, last_seen_at}] }`.
The telemetry table `preview_miss_stats` (migration 0023) UPSERT-aggregates by day × `kind|ext`, with kind ∈ `unsupported`/`too_large`,
and ext taken from the last segment of `path` (no extension is recorded as `(none)`, and the path itself is never stored); a failed write only `warn`s and never drags the preview down.
Purpose: look at the real demand surface before deciding whether some format deserves promotion into the native whitelist.

### 4.12 Admin console mail-channel configuration (`/api/admin/mail/*`, #449)

> Spec: issue #449 (the admin-console slice; decision-maker 2026-11-04/05: **SMTP parameters are stored in the DB**, not in env).
> Implementation: `portal/src/mail-settings.js` (validation + a single-row upsert), `portal/src/mail-provider.js` (read side: a 60s cache + an emergency-stop hard gate),
> `portal/src/http.js` (dispatch / cache invalidation / audit). The table layout is in `docs/data/model.md` \xc2\xa71.31 (migration 0026).
> All three endpoints go through `requireAdmin`: non-admin ⇒ `403 forbidden`, not logged in ⇒ `401 unauthorized`.
> **This table is the single source of truth for the login second factor "email verification code" (§2.3a/§2.3b)**: the mail channel only takes effect once the admin console has `transport='smtp'` and `MAIL_TRANSPORT` is not set to `disabled`.

#### 4.12-1 The configuration DTO (GET and PUT share one shape)

```json
{
  "transport": "smtp",
  "smtp": {
    "host": "relay.internal",
    "port": 25,
    "secure": false,
    "user": "svc",
    "from": "noreply@example.com",
    "timeouts": { "connectionMs": 10000, "greetingMs": 10000, "socketMs": 20000 }
  },
  "hasPassword": true,
  "updatedAt": "2026-11-05T08:12:31.004Z",
  "updatedBy": "3f2c… (the users.id of the admin, uuid)"
}
```

| Field | Type | Notes |
|---|---|---|
| `transport` | `'disabled'` \| `'smtp'` | the application-layer switch that alone decides whether mail goes out (`disabled` = do not send) |
| `smtp.host` / `smtp.from` | string | the relay address and the sender; both are required when `transport='smtp'` |
| `smtp.port` | int 1–65535 | defaults to `587` |
| `smtp.secure` | boolean | `true` = implicit TLS (the 465 shape), `false` = STARTTLS; defaults to `true` |
| `smtp.user` | string | **may be empty** (an intranet relay commonly admits traffic by source IP and needs no authentication) |
| `smtp.timeouts.*` | positive integer (ms, ≤ 600000) | defaults to `10000 / 10000 / 20000`, mapped straight onto nodemailer's three timeout tiers |
| `hasPassword` | boolean | **only a boolean**: `true` when `smtp_password` is a non-empty string. **No response ever returns the password in plaintext** |
| `updatedAt` | string\|null | the moment it last changed (`null` when there is no row) |
| `updatedBy` | string\|null | the `users.id` of the admin who last changed it (`null` when there is no row; no FK is created, so deleting a user does not block the config row) |

#### 4.12-2 `GET /api/admin/mail/settings`

No request parameters. **When there is no `mail_settings` row it answers `200` + the default DTO, not 404** — "not configured" is a normal state (the default shape at the release of this issue):

```json
{
  "transport": "disabled",
  "smtp": { "host": "", "port": 587, "secure": true, "user": "", "from": "",
            "timeouts": { "connectionMs": 10000, "greetingMs": 10000, "socketMs": 20000 } },
  "hasPassword": false,
  "updatedAt": null,
  "updatedBy": null
}
```

This endpoint **writes no audit record** (a pure read, called on every entry to the admin page).

#### 4.12-3 `PUT /api/admin/mail/settings`

The request body = the DTO's `transport` + `smtp` (`hasPassword`/`updatedAt`/`updatedBy` are **read-only on the response side**, passing them is ignored),
plus the **write-only** field `password`:

```json
{ "transport": "smtp",
  "smtp": { "host": "relay.internal", "port": 25, "secure": false, "user": "svc",
            "from": "noreply@example.com",
            "timeouts": { "connectionMs": 10000, "greetingMs": 10000, "socketMs": 20000 } },
  "password": "<plaintext password, appears only in the request>" }
```

**The three states of the password (`password` is write-only, never read back)**:

| The `password` in the request | Meaning |
|---|---|
| **the key is absent** | **keep the current value** (a blank field in the edit form = do not modify, the project's existing rule, the same family as #314) |
| `null` or `""` | **clear it** (`smtp_password → NULL`, `hasPassword` flips to `false`) |
| a non-empty string | **overwrite** (stored as-is, not trimmed: spaces inside a password are content; cap 8192 characters) |

**The validation matrix** (a failure is always `400 validation_failed` + `details.field`, with `retryable:false`):

| `details.field` | When |
|---|---|
| `body` | the request body is not a JSON object |
| `transport` | not `'disabled'` / `'smtp'` (absence included) |
| `smtp` | not an object |
| `smtp.host` | empty / all whitespace when `transport='smtp'`; or a non-string was given (**type errors are always rejected**: otherwise it turns into a 500 at the DB layer) |
| `smtp.from` | empty when `transport='smtp'`; or it does not match the email regex `^[^\s@]+@[^\s@]+\.[^\s@]+$` — **the same regex rule as account creation in `admin.js`**, and a unit test pins the two together with a source-level criterion |
| `smtp.port` | not an integer in `1–65535` (the string `"25"` is rejected too: in JSON it belongs as a number) |
| `smtp.secure` | not a boolean |
| `smtp.timeouts.connectionMs` / `greetingMs` / `socketMs` | not a positive integer in `1–600000` |
| `password` | neither a string nor `null`/`""`; or longer than 8192 characters |

**When `transport='disabled'`, `host`/`from` are never validated** (this allows "turn it off first and configure it slowly", and also allows keeping a half-set configuration while it is off) —
**this looseness is deliberate**: only when mail really has to go out (`smtp`) is a complete setup required. Migration 0026's
`CHECK (transport <> 'smtp' OR (smtp_host IS NOT NULL AND smtp_from IS NOT NULL))` constraint is the last backstop.

**Persistence**: a single `INSERT … ON CONFLICT (id) DO UPDATE` (`id=1`, `updated_at=now()`, `updated_by=the current admin`).
No "query first, then decide INSERT/UPDATE": two admins saving at the same moment do not collide on the primary key.

**The three steps after success (fixed order)**:

1. `ctx.mailerProvider.invalidate()` — a configuration change takes effect **immediately**, without waiting out the 60s TTL (otherwise "configured yet must wait a minute" would be taken as the configuration not having taken effect);
2. audit `admin.mail_settings_updated`, with `details` = `{ changed: [key names…], password_changed: bool, transport }`;
3. answer `200` + the same DTO as GET.

The key names `changed` can take: `transport`, `smtp.host`, `smtp.port`, `smtp.secure`, `smtp.user`, `smtp.from`,
`smtp.timeouts.connectionMs`, `smtp.timeouts.greetingMs`, `smtp.timeouts.socketMs`, `password` (it appears only once the password really changed).
It is "the change that **really landed in the DB relative to the previous state**" (judged by what `RETURNING` reads back, not by trusting the input; with no row the baseline = the default DTO of GET).
Nothing changed ⇒ `changed: []` (still `200` + one audit record: an idempotent save is not an error).

#### 4.12-4 `POST /api/admin/mail/test`

Sends a real test mail using the **saved configuration** (not the configuration in the request body).

```json
{ "to": "ops@example.com" }
```

Success: `200 { "ok": true, "to": "ops@example.com", "at": "2026-11-05T08:20:11.220Z" }`.

The body is "this is a test mail + the send timestamp + no action needed" and it **contains no verification code** (a probe mail an operator clicks by hand should not carry any credential).

| Case | Response |
|---|---|
| `to` absent / empty / not an email address (the same regex) | `400 validation_failed`, `details.field='to'` (**no mail is sent and no quota is burned**) |
| the rate limit is exceeded (per admin **5 attempts/hour**, key `mailtest:<adminId>`) | `429 rate_limited` + `Retry-After` (seconds) |
| the channel is not enabled (no row / `transport='disabled'` / the `MAIL_TRANSPORT=disabled` emergency stop / the configuration is only half filled in) | **`409 mail_not_configured`** (`retryable:false`, the message tells the admin to configure SMTP in the console first — that wording is a fixed bilingual pair emitted at portal/src/http.js:3717 for zh and :3718 for en; **no quota is burned here** — spending the allowance before anything is configured would be unreasonable) |
| sending failed (timeout / rejected / authentication failure) | `502 email_send_failed` (`retryable:true`, `details` holds **only** a `{reason}` summary, **no password and no message body**) |

The rate limiter is in-memory state (single instance, cleared on restart): the very same `createRateLimiter` as the login rate limiter, and **every attempt that really goes on to send mail counts once**
(including the failed one — a failed probe still hit the relay once); `config.mailTestRateLimit` can override the default of 5 attempts per hour with a 1-hour block.

#### 4.12-5 The audit rule

| action | Trigger | `details` |
|---|---|---|
| `admin.mail_settings_updated` | PUT succeeded | `{ changed: [key names…], password_changed: bool, transport }` |
| `admin.mail_test_sent` | the test send succeeded | `{ to, at }` |
| `admin.mail_test_failed` | the test send failed (502) | `{ to, at, reason }` — `reason` is a one-line summary of the underlying error, truncated at 120 characters |

All three carry `actor_id = the current admin` and `target = 'mail_settings'`.

#### 4.12-6 Red line: the password is write-only, never read back

- **Responses**: only the `hasPassword` boolean. The DTO has no `password` / `smtp_password` key.
- **Audit**: only the `password_changed` boolean and the key name `'password'`, **never the password value**.
- **Logging**: this slice writes no log (a send failure is logged by `mailer.js` with a redacted recipient plus the reason, on the same terms as the login path).
- The unit test `portal/test/admin-mail-settings.test.js` has two criteria that specifically search for the password in plaintext (the response body + the whole audit `details` serialized).

---

### 4.13 Admin console certificate lifecycle (`/api/admin/tls*`, #456 M1)

> Spec: issue #456 (decision-maker 2026-11-05: **move certificate upload / renewal / domain-coverage checks into the admin console**, instead of logging into the server by hand to drop files).
> Implementation: `portal/src/tls-cert.js` (parse / validate / write to disk / back up / roll back / real-machine handshake comparison),
> `portal/src/http.js` (dispatch / rate-limit / audit), `portal/src/tlsassets.js` (the loading surface, **the only thing that materializes `tls.yml`**).
> Table schema: see `docs/data/model.md` §1.32 (migration `0027`). Deployment surface: see `docs/deploy/edge-routing.md` §5.
> All four endpoints go through `requireAdmin`: non-admin ⇒ `403 forbidden`, not logged in ⇒ `401 unauthorized`.
> **#462 (2026-11-05)**: the judgement is upgraded from "look at only the first certificate block" to "judge by the **whole chain**" (leaf selection / order / chain integrity),
> adds the two 400 codes `tls_cert_order_invalid` / `tls_cert_chain_broken` and three `warnings` machine codes;
> `verify` gains the optional `reason` / `chainDepth`.
> **#456 M2 adds a fifth one: `POST /api/admin/tls/inspect`** (parse but do not persist, see 4.13-2a)——it also goes through `requireAdmin`,
> but it **does not participate** in the 4.13-1 response DTO (it answers "what is in this PEM", not "what is on disk right now").

#### 4.13-0 Division of labour: disk is the truth, the DB is only a ledger

| Surface | Who is the truth | Notes |
|---|---|---|
| The currently effective certificate | **`<dynamic>/certs/tls.crt` + `tls.key`** | GET always **reads from disk** (does not trust the DB): the criterion for `configured` is "both files are present and the certificate parses" |
| Which certificate Traefik uses | **`<dynamic>/tls.yml`** | materialized by `materializeTlsAssets()`; **it must be rewritten after upload/rollback** to trigger a reload (swapping only `certs/*` will not) |
| "who installed what and when" | `tls_certificates` (the DB) | audit/history, **not** the source of truth; when it disagrees with disk, disk wins |

#### 4.13-1 Response DTO (GET / PUT / verify / rollback **all share one shape**)

```json
{
  "configured": true,
  "active": {
    "subjectCN": "*.fde.erix.vip",
    "sans": ["*.fde.erix.vip", "fde.erix.vip"],
    "issuerCN": "*.fde.erix.vip",
    "notBefore": "2026-11-05T00:00:00.000Z",
    "notAfter": "2027-02-03T00:00:00.000Z",
    "fingerprintSha256": "AB:CD:…:EF"
  },
  "coverage": { "adminHost": "admin.fde.erix.vip", "covered": true },
  "live": { "status": "live", "checkedAt": "2026-11-05T09:12:31.004Z", "fingerprintSha256": "AB:CD:…:EF", "subjectCN": "*.fde.erix.vip" },
  "previous": { "fingerprintSha256": "12:34:…:99", "subjectCN": "*.fde.erix.vip", "notAfter": "2027-02-03T00:00:00.000Z", "savedAt": "2026-11-05T09:00:00.000Z" }
}
```

**The key set is a whitelist, `portal/test/tls-api.test.js` ⑨ nails it key by key** (top level exactly five keys, `active` exactly six, `coverage` two,
`previous` four). With no certificate, `active` / `previous` are `null` and `coverage.covered` is `false`.

| Field | Notes |
|---|---|
| `configured` | **both files present** on disk and the certificate parses. When `false`, the admin console entry falls back to Traefik's built-in self-signed certificate |
| `active.*` | Metadata of the leaf certificate. `fingerprintSha256` = `X509Certificate.fingerprint256` (**uppercase, colon-separated**, character-for-character comparable with `getPeerCertificate().fingerprint256`) |
| `coverage.covered` | Whether the certificate covers `adminHost` (`ADMIN_PUBLIC_HOST`, default `admin.<umbrella-domain>`). Criterion see 4.13-3 |
| `live.status` | `unknown` (not verified yet / invalidated after upload) / `live` / `mismatch` / `unreachable`. **GET only returns the cache, never connects on its own** |
| `live.error` | Appears only on `unreachable`: `timeout` / `no_default_gateway` / `no_certificate` / socket error codes (`ECONNREFUSED` etc.) |
| `live.reason` | Appears only on `mismatch` (#462): `fingerprint_mismatch` (what was served is **a different** certificate) / `chain_incomplete` (fingerprint matches but the server **only sent 1** and it is not self-signed ⇒ the client may fail chain validation). **Absence = an old server**, phrase it as a fingerprint mismatch |
| `live.chainDepth` | Optional (#462): the number of chain layers the server actually sent (`getPeerCertificate(true)` counts `issuerCertificate`, at most 6 layers to prevent loops; self-signed counts as 1). **Absence = unknown, do not write 0** |
| `previous` | The previous generation available for rollback (`certs/prev/`). `null` = there is no backup |

**Never present in the response**: the private-key body, the `certPem`/`keyPem` raw text, any key-derived value (even `publicKeyPem` is not in the whitelist).

#### 4.13-2 `GET /api/admin/tls`

No request parameters. Pure read, **writes no audit** (called every time the admin page is entered). No certificate ⇒ `200` + `configured:false` (**not 404**).

#### 4.13-2a `POST /api/admin/tls/inspect` (#456 M2: parse but do not persist)

> It exists for the two-step interaction "paste → automatically extract the domains from the certificate → install only after the user confirms": `PUT` writes to disk directly,
> `GET` only reads the one on disk, and neither answers "what is in this PEM". This is the only backend addition M2 allows.

```json
{ "certPem": "-----BEGIN CERTIFICATE-----\n…", "keyPem": "-----BEGIN PRIVATE KEY-----\n…" }
```

`keyPem` **may be omitted** (the three spellings `undefined` / `null` / a blank string are equivalent) ⇒ `keyMatches: null`.

**`200` response**:

```json
{
  "cert": {"subjectCN": "*.fde.erix.vip", "sans": ["*.fde.erix.vip"], "issuerCN": "*.fde.erix.vip",
           "notBefore": "…", "notAfter": "…", "fingerprintSha256": "AB:…"},
  "keyMatches": true,
  "coverage": {"adminHost": "admin.fde.erix.vip", "covered": true},
  "warnings": []
}
```

| Field | Notes |
|---|---|
| `cert` | **exactly six keys** (the same field set as `active` in §4.13-1, `portal/test/tls-api.test.js` ⑪ nails it key by key). `publicKeyPem` is not in it |
| `keyMatches` | `true` / `false` / `null` (no `keyPem` given). **A mismatch is not an error**: only the fact is returned, and the UI disables "confirm install" accordingly |
| `coverage` | Same criterion as §4.13-1. `covered:false` **is not an error** (the user may well be uploading a certificate that is not yet in effect) |
| `warnings` | an array of machine codes (the server only emits codes, not prose): `cert_expired` (`notAfter <= now`) / `not_yet_valid` (`notBefore > now`) / `no_sans` (no DNS SAN at all, the coverage judgement falls back to CN) / `admin_host_not_covered` (synonymous with `coverage.covered:false`) / **#462 three chain shapes**: `chain_looks_leaf_only` (only one block and not self-signed) / `chain_order_suspect` (the order may be reversed, **appears only when no private key is given**) / `chain_broken` (the segments do not link up). **These are not error codes**, they are not registered in §1.2 and change no HTTP status |

**`cert` is always the "leaf"** (#462): when `keyPem` is given it is the segment that **pairs with the private key**; when not given, it takes the first segment by convention.
(the old implementation took `blocks[0]`, which on an "intermediate-first" bundle would treat the intermediate certificate as the leaf ⇒ both the object reported in the error and the object displayed would be wrong.)

**Chain-shape decision table (#462, `inspect` and `PUT` share the same criteria, `portal/test/tls-cert.test.js` C1–C7 nails them one by one)**:

| # | Input | `inspect` (read-only) | `PUT` (install) |
|---|---|---|---|
| C1 | leaf + intermediate (bundle, correct order) | 200, **no warning**, `cert` = leaf | 200 written to disk (**verbatim bytes**, no reordering, no trimming) |
| C2 | leaf + intermediate + root | 200, **no warning** ([measured] sending one extra root is harmless) | 200 |
| C3 | leaf only and **not self-signed** | 200 + `chain_looks_leaf_only` | **200** (a warning does not reject) + audit `details.chainWarnings` |
| C4 | leaf only and **self-signed** | 200, no warning (a self-signed chain is exactly 1 layer) | 200 |
| C5 | **order reversed** (the paired segment is not the first) | **400 `tls_cert_order_invalid`** | **400 same code** |
| C6 | order reversed but **no private key given** (no pairing evidence available) | 200 + `chain_order_suspect` | 400 `tls_cert_order_invalid` (`PUT` always carries a private key ⇒ takes C5) |
| C7 | the segments do not link up (`checkIssued` false) | 200 + `chain_broken` | **400 `tls_cert_chain_broken`** |

> The C6 criterion (`inspect` only): `blocks[0].subjectCN === blocks[1].issuerCN` **and** `blocks[0].issuerCN !== blocks[1].subjectCN`.
> When the order is suspect, **do not also stack** a `chain_broken`: emitting both at once only makes people guess (the fixes are completely different——pick the leaf to the front vs swap in the correct intermediate certificate).

**Error shapes** (reusing M1's codes + the two new #462 codes):

| Criterion | Code |
|---|---|
| `certPem`/`keyPem` not a string, or a single one > 64 KiB (body-level gate same as `PUT`: 256 KiB) | `400 validation_failed` + `details.field` |
| the certificate PEM cannot be parsed (including "not a single block") | `400 tls_cert_invalid` |
| the private-key PEM cannot be parsed (**only when a non-empty `keyPem` is given**) | `400 tls_key_invalid` |
| order reversed (private key given and the paired segment is not the first, C5) | `400 tls_cert_order_invalid` + `details={firstSubjectCN, leafSubjectCN}` |

**Zero side effects (the criteria can turn red)**: does not write to disk, does not write `tls_certificates`, does not write audit, does not touch the `tlsLive` cache, **does not burn upload quota**.
Rate limiting is its own tier, **120 times/hour** (key `tlsinspect:<adminId>`, counted once per request; the 10 times/hour for `PUT`/`rollback` is unaffected).
> Why its own tier: the upload quota is reserved for operations that **really change the live handshake**; parsing is only CPU. 120 times/hour is enough for a person to click dozens of times by hand,
> and also blocks scripted hammering. Over the limit ⇒ `429 rate_limited` + `Retry-After`.

**Audit**: not written (a probe-style read, same criterion as verify).

#### 4.13-3 `PUT /api/admin/tls`

```json
{ "certPem": "-----BEGIN CERTIFICATE-----\n…", "keyPem": "-----BEGIN PRIVATE KEY-----\n…",
  "confirmDomains": ["admin.fde.erix.vip", "fde.erix.vip"] }
```

`certPem` = **the whole fullchain** (**the leaf must be first**; a reversed order is rejected with 400, see rows 4a/4b in the table below),
`keyPem` = the corresponding private key. Each of the two is **≤ 64 KiB** (over ⇒ `400 validation_failed` + `details.field`).
**Bytes on disk = the verbatim bytes you submitted** (no reordering, no trimming, no re-serialization; `certs/tls.crt` is byte-for-byte equal to the `certPem` in the request).
> Body-level gate: this endpoint's request body overall cap is **256 KiB** (not the default JSON request-body cap of 64 KiB (`http.js`'s `DEFAULT_JSON_BODY_LIMIT`)——two 64 KiB PEMs
> plus JSON escaping do not fit in 64 KiB; that way you would hit `413 payload_too_large` first and never get a field-level error). Over 256 KiB is still
> `413 payload_too_large` (§1.2, global semantics unchanged).
`confirmDomains` is optional: the front end prefills the names extracted from the certificate into an editable input, and the user sends it back after adding/removing; **it cannot exceed what the certificate covers**.

**Validation order (each one can be turned red by a unit test; all of them are before writing to disk ⇒ a failure has zero side effects)**:

| # | Criterion | Failure code |
|---|---|---|
| 1 | `certPem`/`keyPem` is a string and ≤ 64 KiB | `400 validation_failed` (`details.field`) |
| 2 | the certificate PEM parses (**block by block**; not a single block also counts as failure) | `400 tls_cert_invalid` |
| 3 | the private-key PEM parses (`createPrivateKey()`) | `400 tls_key_invalid` |
| 4 | public-key pairing (compare both sides' SPKI **DER** byte for byte; **block by block** find the pairing one = select the leaf) | `400 tls_key_mismatch` (not a single block matches) |
| 4a | **order**: the paired segment must be **the first** (#462 C5) | `400 tls_cert_order_invalid` (`details={firstSubjectCN, leafSubjectCN}`) |
| 4b | **chain integrity**: `blocks[i].checkIssued(blocks[i+1])` holds pair by pair (#462 C7) | `400 tls_cert_chain_broken` (`details={index, subjectCN, issuerCN, nextSubjectCN}`) |
| 5 | not expired (`notAfter > now`) | `400 tls_cert_expired` |
| 6 | **covers `adminHost`** | `400 tls_cert_domain_mismatch` (`details={adminHost, missing:[adminHost], certDomains}`) |
| 7 | every item of `confirmDomains` is covered (optional) | `400 tls_cert_domain_mismatch` (`details.missing` lists only the excess, `details.field='confirmDomains'`) |

> ⚠ **4a must be reported before 4** (implementation order: parse → select leaf → **order** → pairing failure / chain integrity → …). The old implementation reported
> "order reversed" as `tls_key_mismatch`——the user's private key is correct, so that hint is misleading (the root cause of #462).
> Leaf only (C3) is **not** an error: `200` + audit `details.chainWarnings: ['chain_looks_leaf_only']` (an acceptable self-borne risk).

**Domain-coverage criterion (consistent with the browser, all three are criteria)**:

- **a wildcard matches only one layer**: `*.fde.erix.vip` covers `admin.fde.erix.vip`, and **does not** cover `a.b.fde.erix.vip`;
- **case-insensitive**, trailing dot normalized;
- **when there is a SAN, ignore CN** (the SAN is the only authority); **when there is no SAN**, CN serves as fallback. Only `DNS:` entries are honored (IP/email SANs are unrelated to "which host is covered").

**The order after success (fixed)**:

1. **rate limit** (per admin **10 times/hour**, key `tlsupload:<adminId>`; **counted only when it will really write to disk**——a validation failure does not burn quota);
2. **back up the previous generation** to `certs/prev/` (`tls.crt` 0644 / `tls.key` 0600 / `meta.json` = `{fingerprintSha256, subjectCN, notAfter, savedAt}`, **no PEM**; only one generation kept, overwrite-style);
3. write `certs/tls.crt` (0644);
4. write `certs/tls.key` (**0600**, owner = process uid = root ⇒ satisfies Traefik's read precondition);
5. `materializeTlsAssets()` rewrites `tls.yml` (the **only reload handle**; the `fingerprint` line contains `keymtime`, so swapping only the key also changes it);
6. write a row into `tls_certificates` (`kind='upload'`);
7. audit `admin.tls_updated`;
8. return `200` + the 4.13-1 DTO (`live` resets to `unknown`——the previous certificate's verification result does not hold for this one).

Any step failing ⇒ `500 internal` + `details.step` (`mkdir`/`backup`/`cert`/`key`/`materialize`), **making clear which step**;
When writing `key` fails, it best-effort restores `crt` to the backup version (avoiding leaving a mismatched "new crt + old key" combination on disk).
A DB write failure **does not roll back the already-effective certificate** (disk is the truth; rolling back would be the worse outcome); it only logs one `error` line.

#### 4.13-4 `POST /api/admin/tls/verify`

No request body (`{}` is fine). Does **one real TLS handshake** against the admin entry and compares `fingerprint256`:

- Connects to the **default gateway** (reads the `Destination=00000000` line from `/proc/net/route`; `Gateway` is a little-endian hex,
  the live network `010020AC` ⇒ `172.32.0.1`) + **`port = config.adminPort`** (`TRAEFIK_ADMIN_PORT`, default 9443)
  + **`servername = adminHost`** (SNI, so Traefik picks the correct certificate);
- `rejectUnauthorized: false`, **the criterion looks only at the fingerprint**. ⚠ Do **not** casually add a hostname check: the certificate's SAN only covers
  `*.fde.erix.vip`, so connecting to `127.0.0.1` necessarily gets `subjectAltName does not match`——that is not a configuration problem;
- timeout **5s**; three outcomes `live` / `mismatch` / `unreachable` (`error` gives the reason);
- **#462: look at the chain, not just compare the fingerprint**. Use `getPeerCertificate(true)` to count the chain depth (`issuerCertificate` present, non-empty,
  fingerprints not repeating to continue, at most 6 layers to prevent loops):
  | Case | Result |
  |---|---|
  | fingerprint mismatch | `mismatch` + `reason:'fingerprint_mismatch'` (**current semantics unchanged**, only one extra reason field) |
  | fingerprint matches, chain depth ≥ 2 | `live` |
  | fingerprint matches, chain depth < 2, **self-signed** (`subjectCN === issuerCN`) | `live` (a self-signed chain is exactly 1 layer) |
  | fingerprint matches, chain depth < 2, **not self-signed** | `mismatch` + `reason:'chain_incomplete'` + `chainDepth` (the server only sent 1 ⇒ the client may get `unable to verify the first certificate`  , [measured]) |
  The two optional keys **absent = unknown** (do not write 0, do not write an empty string). **Never throws**: a probe failure is always `unreachable`;
- No certificate on disk ⇒ `live.status='unreachable'` + `error='no_certificate'` (there is no baseline to compare against);
- per admin **30 times/hour** (key `tlsverify:<adminId>`); **writes no audit** (a probe is not a change);
- The result is cached in process memory (single instance), and the subsequent `GET` replays it directly; **a successful upload/rollback resets it to `unknown`**.

#### 4.13-5 `POST /api/admin/tls/rollback`

**Copies the two files back to their original place** from `certs/prev/` (`fs.copyFile`, 0644 / **0600**) + `materializeTlsAssets()` + the ledger (`kind='rollback'`) + audit.
> **#462 / security doc S4**: rollback goes through `copyFile` rather than `readFile` + `write` —— the private key does not need to enter process memory;
> after copying it explicitly `chmod`s to fix 644/600 (`copyFile` does not inherit the source mode for an **already existing** target).
If `certs/prev/` does not exist or is incomplete ⇒ **`404 tls_no_previous`**. Rollback **does not rewrite `prev` itself** (repeated rollbacks are idempotent).
Rate limiting shares the same counter as upload (10 times/hour).

#### 4.13-6 Audit wording

| action | Trigger | `details` |
|---|---|---|
| `admin.tls_updated` | PUT succeeds | `{subjectCN, sans, fingerprintSha256, notAfter, backupCreated}` + optional `chainWarnings` (#462, **written only when non-empty**, e.g. `['chain_looks_leaf_only']` when there is only a leaf) |
| `admin.tls_rolled_back` | rollback succeeds | same as above (`backupCreated` is always `false`——rollback produces no new backup) |

Both carry `actor_id = the current admin` and `target = 'tls_certificate'`. **There is no PEM, no private key, and no key-derived value in `details`**.

#### 4.13-7 Red line: the private key only lands on disk

- **Response**: the whitelisted key set (4.13-1); even `publicKeyPem` is not in it.
- **Audit**: only metadata (4.13-6).
- **Logging**: records only "which step failed" (the error code + the step name), never the PEM body.
- **DB**: `tls_certificates` has no PEM column at all (the column list of migration 0027 is nailed by a unit test).
- **Read path** (#462 / security doc S4): `readTlsAssets` **only `stat`s** `certs/tls.key` (`size > 0` + `mtimeMs`),
  **does not `readFile`**; rollback uses `copyFile`. ⇒ portal's read path **never touches the private-key bytes**, only the moment of upload must receive what the admin hands over.
- **On disk**: `certs/tls.key` is **0600 and the owner must be the Traefik process's uid** (in `station-edge` root has no
  `CAP_DAC_OVERRIDE`, so a wrong owner/mode ⇒ the 9443 handshake fails outright). Inside the portal container it is also root ⇒
  `atomicWriteFile(path, pem, {mode: 0o600, root: dynamicDir})` satisfies this naturally. **Never** use `chmod 644` to work around it.
- **`tls.yml`**: the private key appears only as a **path**.
- The unit test `portal/test/tls-api.test.js`'s ②⑧ search the response body and the audit `details` for PEM/private-key fragments; ⑨ nails the key-set whitelist.

---

### 4.14 File upload (`POST /api/files/upload`, issue #472 slice B)

The user drops a local file into their own jail directory (the **inbound dual** of `GET /api/files/tree` / `GET /api/file`).
The capability bit itself (who may upload) is slice A's `users.file_upload_enabled`, switched on under Edit → Security in the admin console; this section only covers the endpoint.

#### 4.14-1 Request

```
POST /api/files/upload?cwd=<project cwd or %7E>&path=<relative directory, default .>&name=<file name>[&overwrite=1]
Content-Type: application/octet-stream
Cookie: <session cookie>

<raw file bytes>
```

| Position | Parameter | Semantics |
|---|---|---|
| query | `cwd` | **the very same value** as `GET /api/files/tree` (`~`, `~/projects/x`…). Default = the jail root |
| query | `path` | a directory relative to `cwd`, default `.`. Symlinks are rejected segment by segment (the same jail semantics as §4.11) |
| query | `name` | a **single-segment** file name (anything containing `.`, `..`, `/` or control characters is `400 validation_failed` + `details.field='name'`); the cap is **255 bytes** (a UTF-8 byte count, not a character count —— ext4's `NAME_MAX` is in bytes, and counting characters would have a Chinese name hit `ENAMETOOLONG` at 86 characters) |
| query | `overwrite` | **only the literal `1`** counts as overwriting; default/`0`/`true`/anything else is "do not overwrite" |
| body | raw bytes | ⚠ **not multipart**, and not JSON/base64 either: what the portal has to carry is exactly the bytes that sit on disk, so multipart's boundary parsing, memory buffering and file-name encoding problems are all unwanted |

#### 4.14-2 Gate order (the order itself is the criterion)

```
① requireSession                    → 401 unauthorized
② session.user.fde_name empty       → 400 fde_name_required (no workstation ⇒ no landing spot)
③ file_upload_enabled !== true      → 403 upload_disabled      ← must happen before the body is read
③b read the effective cap per request (`upload_settings` → env → default, §4.15)      ← **after** ③ (an unauthorized account does not pay for this query)
④ receiveUpload(...)                → jail/name/target checks → stream into temp → commit
```

Why each of the three holds on its own:

1. **The capability bit comes before reading the body (③)**. ② and ③ both throw **before** temp is opened and the request stream is consumed. An upload's body is tens of MiB,
   accepting it all and only then rejecting ⇒ an account without the capability bit can take portal's disk and bandwidth through with one request, and portal is the whole platform's single point.
   The unit test does not pin "the response code is right" but **"at the moment the reply is sent, `req` has seen 0 `data` events"**
   (`portal/test/http-upload.test.js`; ⚠ **after** the reply Node drains the unattended body with `_dump`,
   so the cumulative count is necessarily >0 —— the criterion has to take the snapshot before the reply, otherwise this mutation never dies).
2. **Stream to disk, do not read the body into memory**. Write chunk by chunk into temp (`fsutil.writeTempFileFromStream`) + `fsync` +
   on overshoot **deliberately destroy the stream** and delete temp. The cap is **read fresh on every request**, precedence `upload_settings.max_file_bytes` (DB, admin console)
   `>` FILE_UPLOAD_MAX_BYTES `>` default 33554432 (32 MiB) —— the fetch and fallback semantics are in §4.15, the env knob in `docs/env.md` §10.1.
   Conversely: the portal's shared JSON request-body cap (default 64 KiB, `DEFAULT_JSON_BODY_LIMIT` in `http.js`) does **not** apply here —— that is the JSON request-body semantics,
   using it to gate uploads would sentence every real file to 413.
3. **no-clobber uses `link`, not `rename`**. `rename(2)` **always replaces** the target, so between "first `lstat` to see whether it exists,
   then rename" —— if an agent (or another upload) creates a file of the same name in between, it gets **silently overwritten**. The commit point uses
   `linkSync(temp, target)`: `EEXIST` ⇒ clean up temp + `409 file_exists`, and that is the only hard criterion;
   the `lstat` check is only the early-exit fast path (it saves a tens-of-MiB transfer), it is **not** the safety basis.
   Only `overwrite=1` takes the atomic `rename` replacement. When the target is a symlink it is **400 regardless of overwrite**
   (`rename` replaces the link itself ⇒ the overwrite semantics cannot hold the jail). The overwrite branch has one more user-triggerable boundary: if the target
   is **swapped for a directory** during the transfer ⇒ `rename` throws `EISDIR`/`ENOTEMPTY`, and the server maps that into `409 file_exists`
   (`details.reason='target_is_dir'`) instead of letting it turn into a 500.

#### 4.14-3 On-disk owner and mode (not optional)

The portal container writes the user space as **root** (`docs/design/user-space.md` §6.1), so it **must** chown to both
`ctx.config.fdeUid` **and** `fdeGid` (`0660`): chowning only the uid leaves `gid=0` (the root group),
and the agent inside the container (uid=1000, primary group=1000) then **cannot modify the file it just uploaded into its own workstation** ——
an upload that succeeds but that the user/agent cannot write to afterwards is a harder-to-debug kind of breakage than an error. The semantics match §6.2 (the group write bit comes from the owning group + umask, not from setgid).

#### 4.14-4 Responses

| HTTP | Body | When |
|---|---|---|
| `201` | `{path, bytes, overwritten: false}` | created successfully |
| `200` | `{path, bytes, overwritten: true}` | `overwrite=1` and the commit replaced the old content |
| `400` | `validation_failed` / `upload_interrupted` | the name or path shape is invalid / the target is a directory or a symlink (at the moment **before the body is entered**) / the transfer was interrupted (retryable). ⚠ the directory cell carries the **fast path** semantics: if it turned into a directory only during the transfer, that is the 409 row above |
| `403` | `upload_disabled` | the capability bit is not `true` (**body not received**) |
| `404` | `not_found` | the directory `cwd`/`path` points at does not exist |
| `409` | `file_exists` | the target already exists and the request carried no `overwrite=1` (fast path or commit-point race, the same code); **or** `overwrite=1` and the target turned into a directory during the transfer (`details.reason='target_is_dir'`) |
| `413` | `file_too_large` | above the **currently effective cap**, `details = {max_bytes, bytes, limit_source}`. ⚠ `max_bytes` is the **effective value** (once the admin console has changed it, it is the DB value, not the env value); `limit_source` ∈ `db`/`env`/`default`, so whoever is on call knows straight away which side to change (#485 slice A, §4.15) |

`path` is a path **relative to the jail root** (the same semantics as `GET /api/files/tree` and the preview endpoints), not an absolute path.
**No failure path leaves `.tmp` leftovers behind** (overshoot, broken stream and failed commit all unlink temp first).

#### 4.14-5 Frontend contract (three states + 409)

- Button rendering condition: `auth.user?.file_upload_enabled === true`. **Not `!== false`**: a missing key means
  "this DTO did not tell me" (an older server / older session shape), and in that case handing out a button that must 403 when clicked is worse than handing out none.
- 409 ⇒ `window.confirm` asks "overwrite?", with **zero requests before the confirmation**; only once it is confirmed does it resend
  `overwrite=1` **for this one file only** (the other files in a batch each judge their own 409). Choosing "do not overwrite" = silently skip, it does not count as a failure.
- Uploads must go through `api()` (`portal/frontend/src/api.ts`), not a bare `fetch`: a bare fetch drops `ApiError.code`,
  the #255 restricted-session redirect and `details`, and the frontend would smear 403/413/409 all into "request failed".
- After success `emit('files-changed')` ⇒ `WorkbenchView` re-judges the wrap-up light (a new untracked file ⇒ the light should turn red, D9
  "red is progress, not an alarm"). Not re-judging = the light is lying.

> Implementation: `portal/src/http.js` (the handler and the gates), `portal/src/dirs.js` (`receiveUpload`),
> `portal/src/fsutil.js` (`writeTempFileFromStream` / `commitTempFileNoClobber`),
> `portal/src/upload-settings.js` (the precedence for fetching the cap, #485 slice A).
> Unit tests: `portal/test/file-upload.test.js` (unit: jail/name/owner/no-clobber/leftovers),
> `portal/test/http-upload.test.js` (HTTP level: the zero-read criterion, the wire DTO, the cap, broken streams, the restricted-session gate),
> `portal/test/upload-settings.test.js` (#485 slice A: source precedence and "takes effect immediately after saving").

---

### 4.15 Admin console upload cap (`/api/admin/upload/settings`, issue #485 slice A)

**In one sentence**: the single-file cap went from "an env var at startup + rebuild the container" to "one number in the admin console, **effective on the next upload**".
The truth lives in `upload_settings` (migration `0036`, a single-row table); `FILE_UPLOAD_MAX_BYTES` has been demoted to a fallback value (`docs/env.md` §10.1).

**Why no cache** (deliberately different from §4.12's `mail_settings`): login is a hot path, so `mail-provider` carries a 60s TTL;
an upload is not. One extra single-row primary-key `SELECT` per upload (fetching the one row with `id = 1`) in exchange for getting rid of "wait a minute after saving" —— adding a cache would merely
swap "must restart" for "must wait 60s", and the criterion still would not be met (which is also why the write side needs no `invalidate()`: there is nothing to invalidate).
⚠ this argument **carries no millisecond figure**: this repository has never measured that query's duration, and a hard-coded number would be a claim the code cannot prove. The trade-off does not depend on it either —— what has to be judged is whether "one extra single-row query" in exchange for "effective on the next
upload" is worth it, not whether "a few milliseconds are fast enough". If anyone ever really does capacity planning for it, measure first (the same upload path, real PG, report the on-site conditions) before talking about a cache.

#### 4.15-1 `GET /api/admin/upload/settings`

`200` (**a missing table / a failed DB read is also a 200** —— a broken configuration side must not leave this admin page blank):

```json
{
  "maxFileBytes": 33554432,
  "source": "db",
  "reason": null,
  "dbMaxFileBytes": 33554432,
  "envMaxFileBytes": 33554432,
  "envIsExplicit": true,
  "defaultMaxFileBytes": 33554432,
  "limits": { "minBytes": 1048576, "maxBytes": 1073741824 },
  "updatedAt": "2026-11-16T02:00:00.000Z",
  "updatedBy": "<uuid or null>"
}
```

| Field | Semantics |
|---|---|
| `maxFileBytes` | the **currently effective value** (= the number the next upload will use), not "the number the last save echoed back" |
| `source` | where it comes from: `db` / `env` / `default` —— "whose call wins right now" must not be left to guessing, the UI has to display it |
| `reason` | why `source ≠ db`: `null` (DB in effect) / `no_row` (nothing configured) / `invalid_db_value` (a row exists but its value is unusable) / `read_failed` (table missing or the DB threw) / `read_timeout` (the query went out but nothing came back within `UPLOAD_SETTINGS_READ_TIMEOUT_MS`; the behaviour is the same as `read_failed`: fall back, no 500, do not block the upload) |
| `dbMaxFileBytes` | the **usable** value sitting in the DB (unusable / no row ⇒ `null`) |
| `envMaxFileBytes` / `envIsExplicit` | the value of the env tier, and whether `FILE_UPLOAD_MAX_BYTES` was really written explicitly in env (given but invalid ⇒ `false`) |
| `limits` | the range the write side accepts (the UI may use it for an up-front hint, but **the server is the gate**) |

#### 4.15-2 `PUT /api/admin/upload/settings`

```
PUT /api/admin/upload/settings
Content-Type: application/json

{"maxFileBytes": 1048576}
```

| HTTP | Body | When |
|---|---|---|
| `200` | the same DTO as above (it comes from `RETURNING` ⇒ `maxFileBytes` is exactly the effective value once the row has landed) | saved successfully |
| `400` | `validation_failed` + `details={field:'maxFileBytes', min_bytes, max_bytes}` | not a JSON number (`'1048576'`, `''`, `'1e7'` all count), not an integer, out of range, the key absent; `details.field='body'` = the body is not an object. **Not persisted** |
| `403` | `forbidden` | not an administrator |
| `405` | `method_not_allowed` | anything other than `GET`/`PUT` |

**Only a JSON number is accepted**: clearing an HTML `number` input yields `''`, and `Number('') === 0` —— not blocking that would take "nothing was
filled in" and store a cap of 0 bytes. Only values inside the range reach the table, so "setting the cap to a number that can never be used" goes red on the spot instead of landing silently.

#### 4.15-3 Precedence and fallback (deliberate layering, not "a missing CHECK")

| Layer | What it governs | Shape |
|---|---|---|
| DB (migration `0036`) | physical absurdities | `CHECK (max_file_bytes > 0)` + `CHECK (id = 1)` (the single row is a DB fact) + `bigint` (`int` only reaches 2 GiB) |
| the JS write side (§4.15-2) | the product range 1 MiB–1 GiB | 400 `validation_failed`, **red on the spot** |
| the JS read side (§4.14's `POST /api/files/upload`) | any row that is unusable | **fall back to env → default** + one warn naming `upload_settings.max_file_bytes` and `FILE_UPLOAD_MAX_BYTES`; **never a 500** |
| the JS read side's **timeout** (re-audit item 1) | "the query goes out and **never returns**" | `catch` cannot catch this case (if nothing throws, you never enter catch), so the read is wrapped in `UPLOAD_SETTINGS_READ_TIMEOUT_MS` (default 1500ms): deadline hit = could not read ⇒ the same fallback as above, `reason=read_timeout`, **debug only, no warn spam**, **uploads carry on**. Without this layer, "the read side never throws" is a lie —— one stuck DB would hang every upload |

Two details are worth recording on their own:
- **The product range was deliberately left out of the DB CHECK**. Otherwise "manually set `max_file_bytes` to an invalid value ⇒ uploads fall back rather than 500"
  cannot be entered on real hardware at all (the `UPDATE` would be refused by the CHECK), and only unit tests could test it; moreover changing the ceiling later would go from
  "edit one constant" to "append one more DDL". The static anchor of the gate is the 0035 block in `portal/test/migrations.test.js`.
- **`bigint` comes back as a string in node-pg** (int8 is not converted to number automatically), so the read side uniformly goes `::text` + only accepts `/^[0-9]+$/`
  and the value must land inside the range. `Number()` / `parseInt()` are **not allowed** to swallow it here: `parseInt('1e4') === 1`.
  so `'1e7'` / `' 100 '` / `'0'` / beyond the safe integer range / outside the range ⇒ all fall back (with a warn); whereas the JSON number `1e7` (= 10000000)
  is legal on the write side (it is exactly representable). This is deliberate: **strict on the write side, lenient on the read side, but never guessing**.

#### 4.15-4 Operations semantics

- After changing it you do **not** need to restart portal, rebuild the image, or touch `runner/` and the FDE containers. The criterion is "within the same process,
  the next upload after saving already follows the new value" (`portal/test/upload-settings.test.js` US-8), not "correct after a restart".
- the line `FILE_UPLOAD_MAX_BYTES: ${FILE_UPLOAD_MAX_BYTES:-33554432}` in `deploy/docker-compose.yml` **still has to stay**
  (the portal service has no `env_file`). But its role has changed: what it sets is the **fallback value**, no longer the knob where "change it and it takes effect".
- Audit: every save writes one `admin.upload_settings_updated` (`target='upload_settings'`,
  `details={max_file_bytes, previous_max_bytes, previous_source}`) —— recording only the new value cannot show "who changed what down from what".
- ⚠ **the save runs inside an explicit transaction** (the semantics after the #698 rework, superseding the earlier "in the same SQL statement as the save"):
  `BEGIN` → `SELECT … FOR UPDATE` (a statement of its own) → upsert → audit → `COMMIT` in `upload-settings.js`,
  and `ROLLBACK` on error. The two windows to be closed are unchanged (re-audit item 2): a concurrent save recording `previous_*` as the number **from before it came in**,
  and a failed audit `INSERT` ⇒ the setting has taken effect while the audit has not a single row.
  **Why it is no longer a single statement**: inside a statement that contains a data-modifying CTE, `FOR UPDATE` **cannot see the very row the statement is about to change**
  ([measured] on postgres:16 ⇒ the old value is always empty ⇒ the save always answers 500 while the value has already landed); dropping it means no row lock ⇒ both concurrent saves'
  `previous_*` point at the pre-concurrency value (the audit chain breaks). **Atomicity is guaranteed by the transaction**, no longer by "one statement".
  Callers **must not** add their own `auth.audit` afterwards (that would restore both windows and write one row too many). The criterion: `upload-settings.test.js`
  US-18/19/20/21 (shape and atomicity) + the concurrency-chain cell of `upload-settings-real-db.test.js` (row locking and visibility
  can only be judged by a real database; the fake rules on SQL text, and testing concurrency on it yields a false green).
- The old-value derivation exists in **exactly one place, JS** (`parseDbMaxFileBytes`): SQL no longer carries its own range CASE, so the `previous_*` written into the audit
  and the `previous` the endpoint returns are the result of one and the same computation ⇒ the two sides cannot drift (US-20 holds by construction).
  Side effect: on the first write (no previous row) the audit records the **fallback value actually in use at that moment** (`previous_source=env|default`) rather than
  `null` —— "what was the effective cap before the change" is the question the audit has to answer; an old value outside the range gets the same treatment (record the fallback value, not the one in the table).
- The cap is still **per single file**, not a total. **Slice B (the per-FDE directory total quota) is not in this section**: that is ext4 project quota,
  and its criterion is "`dd` inside the container has to fail too". Running `du` over the directory before an upload as the gate is a **fake gate** (it stops people and lets agents through), and this ticket explicitly did not do it.

> Implementation: `portal/src/upload-settings.js` (the read side + the write side + precedence + the read timeout + the save transaction and the audit), `portal/src/http.js` (the two endpoints,
> and the read-on-arrival hookup in the upload endpoint), `portal/src/config.js` (`fileUploadMaxBytesSource`),
> `deploy/migrations/0036-upload-settings.sql`.
> Unit tests: `portal/test/upload-settings.test.js`, `portal/test/migrations.test.js` (the 0036 block).

---

### 4.16 Admin console "About": the three version cells (`GET /api/admin/version`, issue #586)

**What this cures**: the version number lives in five places in this repo (`package.json` / `build-info.json` inside the image /
the runtime read / `containers.agent_version` / tag+digest), while **the UI had not a single read surface**. The price was paid once already on 2026-11-16:
v0.1.69 was shipped while the host working tree sat at 0.1.68, so `docker compose build station-portal` baked exactly that tree ⇒ on the real machine
**the FDE said 0.1.69 and portal said 0.1.68, split for an hour, and no machine judgement noticed it** (the portal image then had no
`build-info.json`, and the ⑤′ tripwire in `ci.yml` only checked the FDE image).

**The rule (not "pick one to trust" — there is exactly one way to read them)**:

| Cell | Sole source | When it cannot be read |
|---|---|---|
| Server side (portal image) | `station_version` inside `/app/build-info.json` in the portal image (baked at the end of `portal/Dockerfile`) | `unknown` |
| Platform-side engine | `engine_version` from that same `build-info.json` | `unknown` |
| Per-FDE engine | `containers.agent_version` (a **derived copy**: written by provision plus reported by heartbeat, **not** what this image runs right now) | `unknown` |

The three cells **must never be copied from one another**; `package.json` is **build input** (the fallback for the dev source-tree state, and `server.source` says out loud that it is `package`),
while a git tag / image tag / digest says "which build I wanted", not "what is running". The portal tripwire in `ci.yml` and
`release.yml` ④ guarantee that those four cells really were baked into the image (the full rule text is in `docs/ops/ci-release.md` and `runner/Dockerfile:155`).

**Request**: `GET /api/admin/version` (optional page-numbered parameters `?page=&page_size=`, §1.3; default `page=1`, `page_size=10`, max `100`, illegal values fall back; out-of-range `page` ⇒ empty `items` + real `pagination`). Authentication is the same as for the rest of `/api/admin/*` (`requireAdmin`: no session ⇒ `401 unauthorized`,
non-admin ⇒ `403 forbidden`); read-only ⇒ a non-GET never lands on this endpoint (`404 not_found`, **no new error code**).

**Response** `200 application/json`:

```json
{
  "server": { "station": "0.1.69", "revision": "02fd33ec…", "builtAt": "2026-11-16T03:45:00Z", "source": "build-info" },
  "platformEngine": { "version": "0.33.0" },
  "buildInfoPath": "/app/build-info.json",
  "items": [
    { "name": "alice", "agentVersion": "0.33.0", "image": "ghcr.io/…@sha256:…",
      "provisionedAt": "2026-11-16T02:00:00.000Z", "lastHeartbeatAt": "2026-11-16T04:00:00.000Z",
      "revoked": false, "versionSource": "containers.agent_version", "snapshot": "provision" }
  ],
  "pagination": { "page": 1, "page_size": 10, "total": 1, "total_pages": 1 },
  "fdesPresent": true,
  "localBuild": false,
  "provenance": { "server": "build-info.json", "platformEngine": "build-info.json",
                  "fdes": "containers.agent_version", "fdesSnapshot": "provision" }
}
```

- The per-FDE list is page-numbered (§1.3, issue #1213): it is returned as `items` + `pagination` (`page` / `page_size` / `total` / `total_pages`),
  ordered by `fde_name ASC, id ASC`; `total` is the `COUNT(*) FROM containers` taken before the page query, and an out-of-range `page`
  short-circuits to empty `items` with the real `pagination` metadata without running the list query. All other sections (`server`,
  `platformEngine`, `buildInfoPath`, `localBuild`, `fdesPresent`, `provenance`) keep their shape unchanged.
- **Every version cell is a string, and missing means the literal `unknown`** (never `undefined` / an empty string / `0`): a plausible-looking
  fake value is more poisonous than an empty one (the `0.1.0` incident recorded at the top of `runner/lib/build-info.js`).
- `server.source` ∈ `build-info` | `env` | `package` | `unknown`: where this cell was actually read from. Inside an image it should be
  `build-info`; a local source tree is `package` (then `revision`/`builtAt` are necessarily `unknown` — **that is the truth**).
  portal **blanks out** `ERIX_AGENT_VERSION` at the entry point (that is the knob the provisioner injects into FDE containers,
  `portal/src/provisioner.js:281`), so the engine version here can never be an environment-variable impostor (review blocker one).
- **`provenance.server` / `provenance.platformEngine` are derived from `source`, they are not constants** (re-verification blocker):
  `build-info → "build-info.json"`, `package → "package.json"`, `env → "env"`, unrecognised → `"unknown"`.
  Hard-coding `'build-info.json'` would be a lie on **old portal images built before this PR** — that image has no
  `build-info.json` at all, the read falls back to `node_modules/erix-agent/package.json`, and the engine version on the panel really is it.
  ⚠ `source` is **shared by the whole read** (`readBuildInfo()` yields exactly one), so these two cells **necessarily share one source** (the same file);
  the `package.json` branch inside `provenance` is the explicit way of saying "this is the source-tree fallback / an old image, not an image build product".
  **Only talk about a source once there is a value** (third-round review nit): when `platformEngine.version` is `unknown`, `provenance.platformEngine`
  also drops to `"unknown"` — `source` would be set to `package` because the root `package.json` is readable, yet that
  `node_modules/erix-agent/package.json` may not exist at all, and stamping a source on a cell that has no value is an impostor.
  The `server` cell does not need this gate (its value comes out of the root `package.json`, so when `source` is `package` it was necessarily read).
- `buildInfoPath` = **the path actually read** (all three knobs can change it: `STATION_BUILD_INFO_PATH` / `ERIX_BUILD_INFO_PATH` /
  the code argument; the first two are the contract tests' injection points ⇒ "the path was changed" must stay visible in the UI).
  It only proves "this path was read", it **cannot prove "something was read"** — for that look at `provenance`. `/api/health` **does not carry** this cell
  (a public endpoint must not leak deployment paths; the §5.1 shape is still the three cells `station`/`revision`/`builtAt`).
- `localBuild` is a **top-level real boolean** (issue #643 B): `true` = this portal build **has no identity** (`revision`
  is `unknown` ⇒ `build-info.json` in the image never baked that cell, typically a local `docker compose build` that never passed
  `STATION_REVISION`), so it **must not be reconciled as a release build** (matching by image tag / digest fails too).
  The algorithm lives **on the server only** (`portal/src/version-info.js#isLocalBuild`), and the judgement is `revision`, **not** `builtAt`
  (the latter is a separate ARG, and its absence alone does not make the build identity-less — judging by it would report real release builds as local builds).
  Why the top level instead of stuffed into `server`: the `server` invariant "every cell is a string, missing is `unknown`"
  stops at the version cells, and a boolean flag is not part of it (the flag precedent at the same level is `fdesPresent`). The same sentence also went into the start-up log
  (one line inside `serve()`, after `loadConfig()` and before `migrate()`): `docker logs station-portal
  | grep local-build`. **A release build is silent on both** — an alarm that shouts every day is the same as no alarm.
  `/api/health` **does not carry** this cell (the three-cell shape of §5.1 is the final draft of #586).
- `fdesPresent:false` ⇒ this block **could not be read** (the `containers` query threw), which is a different thing from "the server says there is no FDE" (`fdesPresent:true`
  + an empty array) (#350 uses the same rule); this endpoint therefore **always returns 200** and never turns the panel into a 500.
- `snapshot:"provision"` is a **machine-readable rule annotation**, and on it the frontend must render the wording `provision 时快照` — literally "snapshot taken at provision",
  the string emitted at portal/frontend/src/i18n/locales/zh-CN.ts:1788; when the annotation is missing the page says `口径未给出` — "no rule given", and it **must not treat it as a snapshot by default**.

**Not done**: no user-side (workbench) version display — putting two engine numbers side by side for an FDE would need explanatory copy, and that would become a second ledger that can drift;
the write chain of `containers.agent_version` is not touched (only a read surface was added), and there is no "expected version vs actual version" canary reconciliation (that needs its own column).

> Implementation: `portal/src/version-info.js` (the single read path for the three cells plus the panel aggregation), `portal/src/build-info.js`
> (the image-side copy of `runner/lib/build-info.js#readBuildInfo()`, pinned in sync by a test), `portal/src/http.js` (endpoint forwarding),
> frontend `portal/frontend/src/lib/versionSurface.ts` + `views/AdminAboutView.vue` (`#/admin/about`).
> Unit tests: `portal/test/admin-version-panel.test.js` (the three backend segments / authentication / degradation),
> `portal/test/version-surface.test.js` (**the three sources locked** plus provenance derivation / path visibility plus the self-proof of the image and workflow judgement),
> `portal/test/local-build-surface.test.js` (#643 B: **local builds self-expose** — the discriminator bit looks only at revision, the log leg,
> the top-level `localBuild` on the panel/endpoint, and the wiring lock in `cli.js`),
> `portal/test/health-version.test.js` (the `version` block of §5.1),
> `portal/frontend/src/views/AdminAboutView.spec.ts` (the rendering surface and no guessing numbers; includes the three-state rendering of #643B and
> the reverse red line "the frontend must not derive it from revision itself").

**Real-machine e2e (issue #603) — run once after a release deployment; it is the machine judgement for "which build is baked into the image"**:
The unit tests pin "there is exactly one read path"; they cannot prove **what that image on the real machine actually baked**. The v0.1.69 incident (portal baked
the old working tree parked at 0.1.68, split for an hour with nobody noticing) can only be stopped by reconciling, cell by cell, the four places
`/app/build-info.json` inside the container ⇄ `/api/health` ⇄ `/api/admin/version` ⇄ the "About" panel — that is exactly what this script does.

```bash
npm run test:integration:version          # API legs (A1/A2/A3) plus the container leg (C1 cell-by-cell reconciliation)
E2E_UI=1 npm run test:integration:version # adds the UI leg: a real playwright browser into #/admin/about plus a screenshot
```

Script: `portal/integration/version-surface-e2e.mjs`. **What it verifies is the very stack alive on this machine** (the opposite of the "bring up an isolated stack"
of wp2a/wp3b/wp5/wp6: a fresh stack is necessarily self-consistent, so verifying versions with it proves nothing), so it does **not** touch compose,
does **not** go into CI (same reason, see `docs/ops/ci-release.md` §6), and is **not** collected by the root `npm test` either.
In three situations the **whole leg skips and prints the reason** (`rc` is still 0 — neither a silent pass, nor reporting "no environment" as a broken product):

| Leg | What it needs | Situations that skip when something is missing |
|---|---|---|
| API (runs by default) | `PORTAL_URL` (default `http://127.0.0.1:${PORTAL_HOST_PORT:-18080}`) reachable; the `ADMIN_LOGIN` inside `ADMIN_PASSWORD_FILE` (default points at the password file recorded in cold storage, see `~/projects/docs/station-dev-machine.md`, AGENTS.md §4.1) (default `admin`) must **log straight in with the password** | stack not up / password rotated / this account has TOTP or an email code (this script only does the first step) |
| Container | `docker` usable (directly, or through the local docker-group wrapper recorded in cold storage), `PORTAL_CONTAINER` (default `station-portal`) running, and `/app/build-info.json` present in the image | no docker; or the image was baked **before** #586 (it simply has no such file — which is exactly the `source=package` case this section describes) |
| UI (only when named) | `E2E_UI=1` plus `PLAYWRIGHT_CONTAINER` (default `erix_station_playwright`) running with `/app/node_modules/playwright` inside it | not named (a real browser takes tens of seconds), or that container is not running / playwright is not installed. The UI leg uses the playwright **inside the container**; the repo does **not** add this dependency |

Coordinates you may change (to verify a different stack on the same machine): `PORTAL_URL` / `PORTAL_HOST_PORT` / `PORTAL_CONTAINER` /
`ADMIN_LOGIN` / `ADMIN_PASSWORD_FILE` / `E2E_UI` / `E2E_UI_BASE` (default `https://admin.fde.erix.vip:9443`) /
`PLAYWRIGHT_CONTAINER` / `E2E_SHOT_HOST` (where the screenshot lands, default `/tmp/version-surface-e2e.png`).
⚠ When a local `docker compose build station-portal` omits `STATION_REVISION`/`STATION_BUILD_DATE`, then
`revision`/`built_at` are `unknown` (that compose comment above) — for this the script **only notes, it does not flag red** (red is
the `station` cell, plus the four places **not equal cell by cell**); unknowns on the release path are blocked by the portal tripwire in `ci.yml`.

### 4.17 Capability market (`/api/market/*` and `/api/admin/market/*`, issue #595)

**In one line**: the platform publishes skill bundles into a catalogue, users install / uninstall / enable / disable them on the page, and the runner, at the start of every run,
injects "which skills exist" into the prompt and takes the disabled skills off the tool surface. The full contract lives in
`docs/design/capability-market.md` (§3 validation, §4 the install surface, §5 materialisation, §6 runner, §7 the endpoint list of this section).

The truth is spread over three places, each with one sole duty: bundle content and metadata in `capability_items` / `capability_files`
(migration `0039`), installed / enabled state in `fde_capability_installs`, and "it is on disk" is only a **projection** of those two tables
— the platform does no disk reconciliation: if a user deletes files by hand the page still shows it installed, and the way out is a "reinstall" (`force`, see 4.17-5).

**Two global shapes** (same shape as §4.2 `/api/admin/users`; the frontend accepts both, but this one is authoritative):
list = `{"items":[...]}`, detail = `{"item":{...}}`; field names are always `snake_case`.
`installed` / `enabled` are **real booleans** (not `'t'/'f'`, not 0/1).

**Authentication**: `/api/admin/market/*` goes through `requireAdmin` (non-admin ⇒ 403); `/api/market/*` goes through `requireSession`,
and it only ever acts on **the currently logged-in user's own** FDEs — `fde_id` and `fde_name` come from the session, and **a `fde` in the request body is never trusted**
(accepting it would let anyone write files into somebody else's directory). An account with no `fde_name` ⇒ `400 fde_name_required`.
The user-facing surface only sees entries whose `state='published'`.

**Error codes** (mapped in one place, `MarketError`; `details` holds only field names / numbers / paths, **never bundle content**):

| code | HTTP | Trigger |
| --- | --- | --- |
| `validation_failed` | 400 | any §3 check fails (`details.field` / `details.reason` name which one) |
| `capability_not_found` | 404 | the slug/id does not exist; or enabling/disabling while **not installed yet** (`details.reason="not_installed"`) |
| `capability_not_published` | 409 | installing an entry that is not `published`; or publishing while the current version has no bundle |
| `capability_budget_exceeded` | 409 | the number of enabled skills has already reached 12 (`details.max_enabled` / `details.enabled_now`) |
| `capability_kind_unsupported` | 409 | publishing / installing a `kind='mcp'` entry (there is no consumer this iteration, §9) |
| `capability_install_failed` | 500 | writing to disk / removing the directory failed (`details.reason` is `E*` or `invalid_fde_name`) |

#### 4.17-1 `GET /api/market/items`

`200`: `{"items":[<user-facing list item>], "pagination":{"page":1,"page_size":10,"total":<int>,"total_pages":<int>}, "budget":{"max_enabled":12,"enabled_now":<int>}}`.
Page-numbered (§1.3, issue #1213): `?page=&page_size=` (`page_size` default 10, max 100, illegal values fall back; `total` = `COUNT(*)` of
`state='published'`; ordered by `slug ASC, id ASC`; out-of-range `page` returns empty `items` with the real `pagination` after the `COUNT(*)`).
List item: `slug, kind, name, summary, version, tags[], tool_count, security_score,
installed, installed_version(null|string), enabled, when_to_use, author, license, updated_at`.
`version` is the **published version**, while `installed_version` is the version actually installed on this FDE (unequal = the page should offer "upgrade").
The list **does not fetch bundle bytes** (`capability_files.content`): 50 entries × 2 MiB would eat the process first.

#### 4.17-2 `GET /api/market/items/:slug`

`200`: `{"item":{...list item..., "description_md":"", "readme_md":"", "tools":[{"name","description"}],
"manifest":{...}, "security_warnings":[{"code","path","line","note"}], "files":[{"path","bytes"}]}}`.
`readme_md` is the **body** of `SKILL.md`; when the bundle has no such file it is `""` (**not `null`** — the frontend feeds it straight to
the markdown renderer, and `null` would render as the literal "null"). An illegal `slug` shape (it does not match `^[a-z0-9][a-z0-9-]{0,63}$`)
fails with `400` at the path layer, instead of querying the database for a round and then reporting 404.

#### 4.17-3 `POST /api/market/items/:slug/install`

Body (may be omitted): `{"enabled":true,"force":false}`. The default of `enabled` = keep the current value if it was installed before, otherwise `true`.
`200`: `{"result":{"changed":bool,"slug","version","enabled","dir","files"|...,"idempotent":true?},
"item":<shape of 4.17-2>}`; the reply carries `item` so the frontend can flip the card to "installed" right after installing, without stitching three fields together itself.

Order of the judgements (the order itself is the contract, not an implementation detail): ① the entry exists / `kind` is consumable / `state='published'`;
② **idempotence**: same version and not `force` ⇒ `changed:false`, **not one byte is written to disk** (otherwise "the user edited the files by hand" and
"the page clicked install once more" would fight each other); ③ the budget gate: judged only when this really makes the enabled count +1, so repeated enable/disable is unaffected by the budget;
④ write to disk (first `<slug>.tmp-*`, then an atomic replace); ⑤ book the row inside a transaction plus queue one materialisation (`capabilities.json` has to change along with it).

Audit: `user.capability_installed` / `user.capability_uninstalled` / `user.capability_enabled`,
`target=capability:<slug>`, and `details` holds only `{changed, version, enabled}`.

#### 4.17-4 `POST /api/market/items/:slug/uninstall`

No body (accepted even without `Content-Type`: `requireJson` only gates the two actions that carry a body). `200 {"result":{"changed","slug",
"dir_removed"},"item":{...}}`. Delete the slug directory plus the one install row; **the directory not existing in the first place is also a 200**
(idempotence is defined as the resulting state being identical, not as "an action was definitely taken"). Only the `<slug>/` layer is deleted; sibling skills and everything else in `~/.erix`
are left untouched, not one byte.

#### 4.17-5 `POST /api/market/items/:slug/enabled`

Body: `{"enabled":<bool>}` (it must be a boolean, otherwise 400). **Only one DB row changes, the disk is never touched** — after disabling, the directory is still there,
so re-enabling needs no re-download; going from disabled back to enabled must pass the budget gate. Not installed ⇒ `404 capability_not_found`
(`details.reason="not_installed"`).

#### 4.17-6 Admin surface `/api/admin/market/*`

| Endpoint | Method | Notes |
| --- | --- | --- |
| `/api/admin/market/items` | `GET` | `?state=draft\|published\|retired` (default all; an illegal value is 400, never silently treated as "no filter") plus page-numbered `?page=&page_size=` (§1.3; default 10 / max 100; same-WHERE `COUNT(*)`; ordered by `slug ASC, id ASC`; out-of-range page short-circuits to empty `items`). Response is `{"items":[...], "pagination":{...}}`; each item additionally carries `id, state, installs` (the install count). **Does not return content** |
| `/api/admin/market/items` | `POST` | publish a new entry (metadata + `bundle`) ⇒ `201 {"item":{...}}`. Lands in `draft` by default; with an explicit `state:"published"` it also writes `published_at` |
| `/api/admin/market/items/:id` | `GET` | detail: `{"item":{...,"tools":[...],"manifest":{...},"security_warnings":[...],"files":[{"path","bytes"}]}}` |
| `/api/admin/market/items/:id` | `PUT` | change metadata, or **ship a new version carrying a `bundle`** (with a bundle, `version` is required and must differ from the current one, otherwise 400) |
| `/api/admin/market/items/:id/publish` | `POST` | → `published`; the current version has no bundle ⇒ `409 capability_not_published` |
| `/api/admin/market/items/:id/retire` | `POST` | → `retired` (once retired it disappears from the user surface immediately; directories that are already installed are left alone) |

Audit: `admin.capability_created` / `_updated` / `_published` / `_retired`, `target=capability:<slug>`;
`_updated` uses `details.has_bundle` to tell "only the copy was edited" apart from "a new version really shipped".

**The bundle shape and its ceilings** (§3, the judgement is implemented in exactly one place, `portal/src/market.js`):
`{"files":[{"path":"skill.mjs","content_base64":"..."}]}`; the root must contain `skill.mjs`, the root only allows
`skill.mjs` / `SKILL.md`, and sub-directories only allow `scripts/` `references/` `assets/`; paths are relative, contain no `\`,
contain **no** `..` segment (judged per segment, not as a substring), length ≤ 200; at most 50 files, at most 512 KiB per file, at most 2 MiB in total;
content must be canonical base64 and decode to valid UTF-8; the `id` literal statically taken out of `skill.mjs` must equal `slug`;
`tools[]` 1..12, names unique and matching `^[a-z][a-z0-9_]{1,63}$`, and `description` ≥ 20 characters.
`security_score` = `max(0, 100 - 10 × hits)` (8 patterns), and it **is only a hint and a sort key, never an install gate**.

⚠ **The request-body ceiling on the publish route is `4 MiB`, not `config.maxBodyBytes`**: the bundle travels as JSON + base64,
2 MiB of raw text encodes to roughly 2.75 MiB, while the default `maxBodyBytes` is only 64 KiB — keeping the default would make 413 fire before any validation,
and the caller would get "body too large" instead of "what is wrong with your bundle" (§4.15 records the other half of this same trap).

### 4.18 The legacy MCP channel — **retired (issue #1237 slice 5)**

> **Status: retired.** The whole legacy MCP channel (`kind='mcp'` capability entries, their stdio/HTTP config, the
> platform-resident credential surface and the plaintext internal delivery) was removed in issue #1237 slice 5, together with
> migration `0065-retire-legacy-mcp.sql` (`DELETE FROM capability_items WHERE kind='mcp'`, cascading to `capability_params`,
> `capability_param_values`, `capability_files` and `fde_capability_installs`; irreversible — roll back from backup only).
> MCP now lives in the platform: admin surface **§4.26** (`/api/admin/mcp/*`), internal endpoints
> `GET /api/internal/mcp/servers` + `POST /api/internal/mcp/call` (§4.18-3), design contract `docs/design/mcp-platform.md`.
> The old contract `docs/design/mcp-integration.md` is kept as a **superseded historical record** — it does **not** describe the current code.
>
> What the code does today:
> - `POST /api/admin/market/items` with `kind:'mcp'` ⇒ `409 capability_kind_unsupported`; `PUT /api/admin/market/items/:id`
>   with `kind:'mcp'` ⇒ `400 validation_failed` (`details.field='kind'`; `kind` only accepts `skill`); publishing a legacy
>   `kind='mcp'` row (§4.17-6) ⇒ `409 capability_kind_unsupported` as well.
> - Deleted with the channel: `GET/PUT/DELETE /api/admin/mcp/credentials*` (the old form ③ credential files),
>   `POST /api/internal/mcp/hub/call`, `POST /api/internal/mcp/tools-cache`, the plaintext `GET /api/internal/mcp/servers`
>   shape, the `capabilities` block of the system-metrics payload, and the audit actions
>   `admin.mcp_credential_rotated` / `admin.mcp_credential_revoked` / `internal.mcp_servers_resolved` /
>   `internal.mcp_hub_call` / `capability_policy_denied`.
> - Error codes gone with it: `capability_secret_missing` (the enable gate no longer resolves slots), `capability_reason_required`,
>   `mcp_config_incomplete`, `mcp_frame_too_large`, `mcp_backoff`, `mcp_hub_closed`.
> - What survives for the skill market: the config-slot declaration + value surface (§4.18-2) and the `capability_*` tables.

#### 4.18-1 Publishing / editing a `kind='mcp'` entry — **no longer possible**

There is no `kind='mcp'` publish path any more: `kind` only accepts `skill`, and an explicit `kind:'mcp'` on create is
`409 capability_kind_unsupported` (on update it is `400 validation_failed`, `details.field='kind'`). A new MCP server is
configured through §4.26 `POST /api/admin/mcp/servers` (remote Streamable HTTP), not through the capability market.
The historical field set (`transport`/`command`/`args`/`url`/`reason`/`exposure`/`lifecycle`/`timeout_ms`, `validateMcpFields`,
`capability_reason_required`, `mcp_config_incomplete`) is recorded only in the superseded `docs/design/mcp-integration.md`.

#### 4.18-2 Config slots — **write-only** (survives, skill entries only)

| Endpoint | Method | Notes |
| --- | --- | --- |
| `/api/admin/market/items/:id/secrets` | `GET` | slot metadata (**no field in the response carries a value**, not even a length) |
| `/api/admin/market/items/:id/secrets` | `PUT` | write / delete values (`null` = delete) ⇒ 200 returning the new slot metadata |

```jsonc
// the GET response
{ "item": { "id": "…", "slug": "my-skill", "slots": [
  { "name": "API_BASE", "kind": "config", "inject": "context", "required": true,
    "description": "…", "has_value": true, "updated_at": "…", "updated_by": "…",
    "fde_overrides": [ { "fde_id": "<uuid>", "updated_at": "…" } ] } ] } }
// the PUT request body
{ "scope": "global" | "fde", "fde_id": "<uuid, required when scope=fde>",
  "values": { "API_BASE": "a plaintext value", "OTHER": null } }
```

- A skill slot may only `inject:'context'` (`validateSlots` in `portal/src/market.js`), so the `env` / `header` targets and the
  `secret`-slot combinations existed only for the legacy `kind='mcp'` entries and are unreachable through the API today; the
  DB-level `CHECK`s on `capability_params` / `capability_param_values` are unchanged (history).
- **Storage is plaintext** (`capability_param_values.value_plain`, migration `0042`): the v2 AES-256-GCM scheme was withdrawn,
  the reasons are in §3.1 of `docs/design/mcp-integration.md`——in short "portal and the DB share one machine ⇒ encryption only blocks a single-point DB leak,
  it does not block a compromised host, and the price is one more variable to guard + refilling everything after a key change".
- The empty string is **not allowed** (its meaning cannot be split from "not set") ⇒ `400 capability_slot_invalid`; to delete, pass `null`.
  A single value is capped at 1024 characters (a credential should not be longer, and past that it is almost certainly the wrong thing pasted in).
- Resolution precedence: **fde overrides global**; a value that cannot be resolved counts as "not set".
- An unknown `scope` is a flat `400 validation_failed` (`details.field='scope'`) — never silently treated as `global`.
- Audit: `admin.capability_secrets_updated`, `details` holds only `{scope, fde_id, names[], changed}`, **no value**.

#### 4.18-2b The platform-resident credential surface — **retired (issue #1237 slice 5)**

The old `/api/admin/mcp/credentials` and `/api/admin/mcp/credentials/:slug/:slot` endpoints (the platform credential files
`<credsDir>/<slug>.<slot>`, `MCP_CREDS_DIR`, audits `admin.mcp_credential_rotated` / `admin.mcp_credential_revoked`) are gone
with the legacy channel. A platform MCP server's parameters are now **request headers** managed through §4.26
`POST` / `PUT /api/admin/mcp/servers/:id` (issue #1250: there is no per-credential endpoint any more; a row marked
`sensitive` keeps the write-only red line — its value is never returned).

#### 4.18-3 The internal channel (agentd only, the worker cannot reach it)

| Endpoint | Method | Notes |
| --- | --- | --- |
| `/api/internal/mcp/servers` | `GET` | issue #1237 slice 2a-2: the MCP platform's **authorized list** for the container owner. Returns only the servers the owner's role is **granted** and that pass the enable gate (`enabled` + `last_check_ok` + non-empty `tools_cache`; issue #1250 removed the "every required credential has a value" condition — a request header always has a value), shaped `{"servers":[{id,mark,name,description,tools:[{name,description,inputSchema}]}]}` sorted by `mark`; `tools` is filtered down to the grant's `tools` (`null` = every tool). **No `url`, no request headers, no `missing` list** (`no-store`). A user with no `role_id` gets `{"servers":[]}` |
| `/api/internal/mcp/call` | `POST` | issue #1237 slice 2a-2: the MCP platform makes one remote Streamable HTTP `tools/call` on the container's behalf. Body `{"mark","tool","args"}`; authorization is **fail-closed** (`not_found` / `disabled` / `not_ready` / `not_granted`) ⇒ `403 {"ok":false,"error":{"code":"mcp_policy_denied","reason":"…"}}` with **zero upstream requests** and audit `mcp_policy_denied` `{fde, mark, tool, reason}` (**never `args`**); success ⇒ `200 {"ok":true,"result":{content,isError?,structuredContent?}}`; upstream failure ⇒ `502` (or `504` when `error.code` is `mcp_call_timeout`) `{"ok":false,"error":{"code","message"}}`. Every allowed call or failed upstream call writes one `mcp_call_logs` row (`kind='call'`, snapshot of user/role, full request/response text, `no-store`) |

```jsonc
// GET /api/internal/mcp/servers
{ "servers": [ { "id": "<uuid>", "mark": "erix-search", "name": "Erix Search",
                 "description": "…",
                 "tools": [ { "name": "search", "description": "…", "inputSchema": { … } } ] } ] }
```

- **The plaintext delivery is gone**: no endpoint hands slot values or `~/.erix/mcp.json` to the container any more — the
  platform holds the credentials and calls upstream itself (`POST /api/internal/mcp/call`).
- `POST /api/internal/mcp/tools-cache` and `POST /api/internal/mcp/hub/call` are deleted; the tool catalogue now lives in
  `mcp_servers.tools_cache`, written by `POST /api/admin/mcp/servers/:id/refresh-tools` (or by `POST …/test`).
- Authentication: the per-container token (`X-Station-Token`, the same middleware as the other `/api/internal/*` endpoints);
  **the identity is derived only from the token**, a query/body never specifies it.
- Audit: only `mcp_policy_denied` (`details` `{fde, mark, tool, reason}`) — the old `internal.mcp_servers_resolved` /
  `internal.mcp_hub_call` / `capability_policy_denied` actions were retired with the channel. Calls and their outcomes go to
  `mcp_call_logs`, not to the audit log.

#### 4.18-4 What the user-facing surface carries today

- `GET /api/market/items` / `GET /api/market/items/:slug` items still carry the `exposure`, `reason`, `transport` and
  `secrets_ready` keys for compatibility, but they are **historical shapes**: a skill manifest has none of them, so those keys
  are `null` and `secrets_ready` is no longer computed. The list `budget` block carries only `{max_enabled, enabled_now}` —
  the MCP line of the budget was removed with the channel.
- **The enable gate no longer resolves slots**: `POST /api/market/items/:slug/enabled` only checks the install row and the
  budget (`capability_budget_exceeded`, `capability_not_found` with `reason:"not_installed"`); `409 capability_secret_missing` is gone.
- `install` writes `fde_capability_installs` and returns `{changed, slug, version, enabled, files, snapshot}` (an idempotent
  hit answers `idempotent:true`, and `disk:"untouched"` when only the `enabled` flag changed). Materialization produces a single
  artefact: `~/.erix/capabilities.json` (`{version:1, skills:[…]}`); **`~/.erix/mcp.json` is no longer written**.

### 4.19 The admin console's prompts panel (`/api/admin/prompts`, issue #596 slice A)

**In one line**: the three pieces of text the platform hands to a model (the **full-section override** of `~/AGENTS.md`,
**the system prompt of the conversation title**, and **the progress-coach judge's system prompt**) change from "edit `portal/src/materializer.js` and rebuild the station-portal image" into
"an administrator edits one line in the console ⇒ it takes effect on the next run / the next rename / the next judgement". The truth lives in `platform_prompts` (migrations `0043` + `0059`, a single-row table).
The contract — including why it is designed this way — is this section: §4.19-1 (read side), §4.19-2 (write side), §4.19-3 (rendering and the byte gate), §4.19-4 (effective timing), §4.19-5 ("the copy actually in effect"). The dated design note this block came out of (issue #596 slice A, 2026-11-16) has been digested into those sections and deleted.

**`""` means "follow the built-in"** (the same semantics in all three columns, no `NULL` ever appears in the DB): the read side therefore does **not need** to tell "not configured" from
`"configured as empty", `isDefault` has exactly one criterion (`text === ''`). An empty full-section override = **do not override** —— there is no
configuration called "override with an empty document" (the identity line is appended by code, so the file is never empty). **The database carries no length CHECK on purpose** — the layering is the one migration 0036 established: physical absurdity is the DB's job to stop, while the product's acceptable range is policy that the **write side** enforces (§4.19-2). `updated_by` is a uuid **with no foreign key**, deliberately (migration `0043`: an administrator's row being deactivated or deleted must not take the configuration with it).


| Block | DB column | Where it lands | Effective when |
|---|---|---|---|
| Full-section override of the platform convention | `agents_md_override` | replaces the body of `renderHomeAgentsMd()` (the identity line is still appended by code)| same as above |
| Conversation-title prompt | `title_prompt` | the system used when `title-llm.js` sends the request | save ⇒ **the next rename** (manual "AI rename" and automatic rename share one parsing path)|
| Coach judge prompt | `coach_judge_prompt` | the `system` message `coach-judge.js#judgeOnce` sends to the judge | save ⇒ **the next judgement** (read fresh every tick, falls back to the built-in when unreadable) |

Same wording as §4.15: **no cache** —— claim-time injection (the platform conventions) and renaming read that row fresh every time ⇒ saving takes effect at once, and the write side needs no `invalidate()` either
(there is nothing to invalidate). A missing table / a failed read / a read timeout ⇒ **fall back to the built-in** (`reason` below), **never a 500**:
a broken configuration surface must not take claim-time injection and renaming down with it.

#### 4.19-1 `GET /api/admin/prompts`

`200` (**the table is missing / the DB read fails / the read times out —— still 200**):

```jsonc
{
  "agentsMd":    { "override": "", "isOverridden": false, "isDefault": true,
                   // body = what actually gets injected into the system prompt at run start (the admin console
                   // shows and edits exactly this); defaultBody = the built-in body in code (the "fill default"
                   // button). #261214-21: the platform no longer materializes ~/AGENTS.md, so the injected text is
                   // the body alone — no identity line.
                   "body": "# FDE 工位约定\n…", "defaultBody": "# FDE 工位约定\n…",
                   "templateBytes": 9021, "effectiveBytes": 9021, "effectiveText": "# FDE 工位约定\n…",   // the built-in template's first line, program-sent at portal/src/materializer.js:256; the en variant "# FDE Seat Conventions" is at :367
                   "maxBytes": null, "bodyTokens": 4180, "templateTokens": 4180, "renderedLimitTokens": 16384 },
  "titlePrompt": { "text": "", "isDefault": true, "defaultText": "<the built-in TITLE_SYSTEM_PROMPT>",
                   "maxBytes": 2000, "bytes": 0 },
  "coachJudgePrompt": { "text": "", "isDefault": true, "defaultText": "<the built-in JUDGE_SYSTEM_PROMPT>",
                        "maxBytes": 4000, "bytes": 0 },
  "readonly":    [ { "key": "runnerSystemPrompt" }, { "key": "childSystemPrompt" },
                   { "key": "toolDescriptions" }, { "key": "engineNotices" } ],
  "updatedAt": null, "updatedBy": null, "reason": "no_row"
}
```

⚠ The `no_row` in the example is the "table missing / not a single row" tier. On a deployed database the commoner shape is "the row is there, but nobody
has saved it" (the row seeded by migration 0043): in that tier `reason` is `null`, while `updatedAt` / `updatedBy` **still report
the "never saved" reading of `null`/`null`**. The reason: seeding goes through `INSERT … ON CONFLICT DO NOTHING`, and
`updated_at` is `timestamptz NOT NULL DEFAULT now()` ⇒ on a brand-new database that column **has a value** (the moment the migration ran),
`updated_by` is the NULL. Looking only at `updated_at` would let the interface claim a "last save" that no administrator ever did,
so the definition of "never saved" hangs on **there being no writer** (criterion `P14`; the migration does not touch `updated_at`, that would disturb deployed databases).

**Why that row is seeded** [measured: `deploy/migrations/0043-platform-prompts.sql`]: `SAVE_SQL` takes the single row with `FOR UPDATE` (`portal/src/platform-prompts.js:229`), and **a table with no row offers it nothing to lock**. Without the seed row, the first two concurrent saves both derive "the other columns" from an empty snapshot and each writes the other's fresh value straight back to `''` (a lost update), and the audit's `previous_*` then records an empty string instead of the value that immediately preceded it. Seeding the row means `FOR UPDATE` always has a lock to take. ⚠ The read side must still cope with "no row at all" (a hand-run `TRUNCATE`, a database carried in from somewhere else) ⇒ the fall-back-to-the-built-in path must never be removed.

⚠ The `9021` in the example is only "the byte size of today's built-in template rendered as `example`", **not a contract value** ——
one template edit changes it (the built-in template's truth lives in `materializer.js`, whose red line is zero port numbers and zero umbrella-domain literals in the whole file).


| Key | Semantics |
|---|---|
| `agentsMd.override` / `titlePrompt.text` | the current value in the DB (`""` = follow the built-in). The read side **does no length check**: an over-long value brought in by a hand-written `UPDATE` **is used as is** (swapping it for the built-in would make the console show something different from what actually takes effect)|
| `*.isDefault` | whether that cell is following the built-in (`= (text === '')`) —— the "source" must not be guessed by the UI |
| `agentsMd.isOverridden` | `override !== ''`. The page must mark "deviates from the built-in template" explicitly and offer a "restore the built-in" button |
| `agentsMd.templateBytes` / `effectiveBytes` | both are **the byte size of the whole file rendered with the fixed example workstation name `example`**: in the default state the two numbers are identical, after an override the difference is the net change. ⚠ This is the **preview** wording; **the write-side gate does not use that name**, see §4.19-3 |
| `agentsMd.effectiveText` | that same "full text in effect now", rendered with the fixed example name `example` ⇒ **zero timestamps, zero run ids** (the page must be able to diff the text and tests must be able to assert it; this text goes into the system slot of the model request, and dynamic values would invalidate the whole prompt cache)|
| `*.maxBytes` | that cell's **write-side** byte ceiling (`null` for the override: the only limit is the token gate; 2000 for the title prompt; 4000 for the coach-judge prompt). There is no CHECK in the DB, this is the gate |
| `agentsMd.bodyTokens` | **the token count of the body actually injected right now** (`override || built-in template`), estimated with the **engine's own** `estimateTokens` from `erix-agent` (CJK 1.5 tok/char, non-CJK 3.5 char/tok, ×1.15, ceil). The console shows this number against `renderedLimitTokens` (#1153) |
| `agentsMd.templateTokens` | the **worst-case** token count of the built-in template (the larger of the zh / en bodies, zh ≈ 4180 > en ≈ 3019) — what the write-side gate charges when `override` is empty (single source of truth: `agentsMdTemplateWorstTokens()` in `portal/src/materializer.js`) |
| `agentsMd.renderedLimitTokens` | the write-side ceiling on the **injected body** in **tokens** = `16384`. ⚠ **No longer equal** to `AGENTS_MD_MAX_FILE_BYTES` in `runner/lib/agents-md.js` (that one is the **byte** ceiling on the on-disk project `AGENTS.md`, unchanged here) — the two 16384 are a numeric coincidence with different units; criterion `P9` now checks they guard **separate planes**, no cross-package equality |
| `titlePrompt.defaultText` | the full built-in `TITLE_SYSTEM_PROMPT` (when `""`, this is what is actually sent out)|
| `coachJudgePrompt.text` / `isDefault` / `defaultText` | the judge system's DB value (`""` = follow the built-in `JUDGE_SYSTEM_PROMPT`) / whether that cell follows the built-in / the full built-in `JUDGE_SYSTEM_PROMPT` (**only the system is opened, NOT the trailing `COACH_VERDICT` output contract**, #1162)|
| `readonly[]` | those 4 entries whose **online override is not opened in the first phase**, **only `key` is given**: the portal image does not contain `runner/` (`portal/Dockerfile` only does `COPY portal/ portal/`), so they are unreadable at runtime ⇒ showing the full text would be a lie. The human-facing wording lives in the frontend i18n (zh + en)|
| `updatedAt` / `updatedBy` | the time and the operator of the last save; "never saved" (= `updated_by IS NULL`, i.e. **there is no writer**, not "there is no such row") ⇒ both fields are `null` together; see the note above and criterion `P14` |

⚠ **The write-side limit is counted in TOKENS, not bytes** (261214-26 / #1153): `renderedLimitTokens = 16384`,
counted with the engine's own estimator (`estimateTokens` from `erix-agent`) on the **injected body** =
`override || built-in template` (the built-in template is taken as the **larger** of the zh / en copies — the
worst case, since each seat's template language follows its owner). The identity line does **not**
enter the injected prompt and are **not** counted by this gate.
`templateBytes` / `effectiveBytes` / `effectiveText` remain a byte preview rendered with the fixed example
workstation name `example` — they are for display only and are **not** the gate. Take the `details` returned by
`PUT` (`rendered_tokens` / `render_limit_tokens`) as the authority.
| `reason` | `null` (the DB is in effect) / `no_row` (not configured) / `read_failed` (the table is missing or the DB threw) / `read_timeout` (the query went out but nothing came back within `PLATFORM_PROMPTS_READ_TIMEOUT_MS`). The three fallbacks are **pairwise distinguishable**: calling "the DB is stuck" "the console has not been configured yet" sends the on-call person off to configure a value while the real fault is in the connection |

#### 4.19-2 `PUT /api/admin/prompts/{agents-md,title-prompt,coach-judge-prompt,engine-judge-system,engine-judge-intro,engine-judge-instruction,engine-judge-direction,engine-judge-appendix,summarizer-system,summarizer-prompt-guide}`

##### Engine judge (5 fields) and summarizer (2 fields) — the grouped DTO (#1177 slice A, migration `0061-engine-prompts.sql`)

The GET DTO carries two **grouped** objects next to `titlePrompt` / `coachJudgePrompt`. Each cell has the same shape as `titlePrompt` (`text` / `isDefault` / `defaultText` / `maxBytes` / `bytes`), but **`defaultText` is always `null`**: the built-in text for these seven cells lives inside the `erix-agent` dependency, and portal deliberately does **not** copy a second copy into the DTO (that would be a second source of truth that drifts on every dependency bump). `""` therefore means "follow the built-in", and `isDefault` is the only way to tell.

- `engineJudgePrompt` — an object with five cells: `system`, `intro`, `instruction`, `direction`, `appendix` (columns `engine_judge_prompt_system` / `_intro` / `_instruction` / `_direction` / `_appendix`).
- `summarizerPrompt` — an object with two cells: `system`, `promptGuide` (columns `summarizer_prompt_system` / `summarizer_prompt_guide`).

Each cell is written by its own `PUT` endpoint (the seven slugs in the heading above), request body `{text}` exactly like `title-prompt`; `""` = follow the built-in, over `ENGINE_PROMPT_FIELD_MAX_BYTES` (2000) bytes ⇒ `400 validation_failed` with `details={field:'text', max_bytes:2000}` and **nothing persisted** — the same shape as `title` / `coach-judge` over-limit. All seven share **one** write path (the single `FOR UPDATE → write → audit` statement, see §4.19-2/P8); none is materialized, so `materializeEnqueued` is always `0`. Delivery is done on the read side: `resolveEnginePrompts` renders each non-empty value (applying the `{{language}}` substitution below) and `assembleTicket` (`internal.js`) puts them into the claim ticket as `engine_prompts`, which the runner worker consumes.

**The console itself (#1177 slice D, the panel)**: the panel renders **ten** editable cells — the three portal-owned blocks above plus these seven — grouped under their own headings (engine judge 5 / summarizer 2). Because `defaultText` is `null`, those seven cells offer **no "fill in the default" button** (that button would claim portal knows what the engine's built-in looks like); in its place the cell states that it follows the engine built-in, and an empty string stays the one unambiguous follow signal — a `null` and a `""` are two different facts and the console keeps them apart. Every cell keeps the live byte counter and the over-limit hint, and the server stays the gate: a `400` marks that one textarea red and leaves the draft editable. Saving sends `{"text": …}` to that cell's own slug and refills the drafts from the response DTO; since none of the seven is materialized, the panel shows **no** `materializeEnqueued` line for them (saying "saved but not notified" there would be a lie). The panel only mentions `{{language}}` as a token the text may contain and never expands it — the replacement happens at claim time (see the `{{language}}` subsection below: `zh-CN` ⇒ 中文, `en` ⇒ English, no language set ⇒ follow the language of the user message).

##### The `{{language}}` placeholder (#1177 slice A, `portal/src/language-token.js`)

Any configurable prompt body may contain the literal token `{{language}}`; at render time it is replaced by one sentence naming **the current user's / owner's account language**. Three replacement values (`languageDisplayName`, strict whitelist, dirty/`null` never guessed):

- `zh-CN` ⇒ `中文`
- `en` ⇒ `English`
- anything else (including `null` / `undefined` / dirty / non-string) ⇒ `跟随用户消息的语言`

`renderLanguageToken` returns a **byte-identical** string when the text has no token, so existing prompts are untouched. The replacement happens at **three** render points:

1. **Platform convention body** — `internal.js` at claim time, `eff.body` before it goes into the ticket (replaced by the **container owner's** locale).
2. **Session title prompt** — `resolveEffectiveTitlePrompt` in `platform-prompts.js`; the override branch now reads locale too (so the admin's own override can contain `{{language}`).
3. **Coach judge** — `coach-loop.js` default judge: `systemPrompt` is rendered first, then `coachJudgeLocaleSection` is appended (the order is load-bearing).

The engine judge's 5 cells and the summarizer's 2 cells are rendered by portal on the read side (a fourth render point): `resolveEnginePrompts` runs `renderLanguageToken` over each non-empty value before `engine_prompts` goes into the claim ticket.

```
PUT /api/admin/prompts/agents-md
Content-Type: application/json

{"text": "- Always run npm run smoke before wrapping up."}
```

| HTTP | Body | When |
|---|---|---|
| `200` | **the full GET DTO** (from `RETURNING` ⇒ what comes back is the stored copy, the input is not echoed) + `materializeEnqueued: <count>` | the save succeeded |
| `400` | `validation_failed` + `details={field:'text', max_bytes}` | `text` is not a string / the key is absent / `null` / **whitespace-only** (trims to empty but is not `""`) / out of bounds ⇒ **nothing is persisted** (#1182: a whitespace-only value would otherwise save and make every later run fail at start-up, because the engine and the summarizer-knob validators reject `value.trim() === ''`) |
| `400` | `validation_failed` + `details={field:'body'}` | the request body is not a JSON object (`"just a string"`, `42`, `[]`)|
| `400` | `validation_failed` + `details={field:'text', max_bytes, rendered_tokens, render_limit_tokens}` | **injected body over the token limit**: `override || template` > `render_limit_tokens` (16384 tokens), counted **after** the `{{language}}` worst-case expansion (see §4.19-3) ⇒ **not one write statement is issued** |
| `403` | `forbidden` | not an administrator |
| `405` | `method_not_allowed` | any method other than `PUT` |
| `429` | `rate_limited` + a `Retry-After` header (`retryable:true`) | **saving too often** (#664): rate limited per "operator + endpoint", past the threshold ⇒ **not one write statement is issued** |
| `500` | `internal` | it wrote but there is no audit row (someone split the audit out of that statement) / the database refused the statement (a constraint, a missing table, a broken connection)—— the latter's message is a **static string**, the reason only goes into the portal log (no SQL and no parameter values are printed) ⇒ no table name / column name / constraint name appears in the response (criterion `P15`)|

⚠ **No new error code**: every failure in this section is one of the existing `validation_failed` / `forbidden` /
`method_not_allowed` / `internal` / `rate_limited` (`details.field` is what says which cell).

**Whitespace-only text is rejected (#1182)**: a `text` whose `trim()` is empty but that is not `""` (e.g. `"   "`, `"\n"`)
returns `400 validation_failed` with `details={field:'text', max_bytes}` and **not one write statement is issued** — such a
value passes "is a string + within the byte cap" but every downstream validator (`erix-agent` orchestrator / assembly-validators,
and `runner/lib/compact-knobs.js` `collectSummarizerPromptProblems`) rejects `value.trim() === ''`, so persisting it would make
every later run throw at start-up. `""` stays legal (it means "follow the built-in").

**Rate limiting (#664)**: each of the three `PUT` routes carries its own `createRateLimiter` (the wording follows login / `mailtest` / `tls*`);
the read-only `GET /api/admin/prompts` **is not rate limited**. What is limited is **successful saves** (`createRateLimiter` has only
`recordFailure` as its counting entry) —— an out-of-bounds or wrongly shaped `400` has no fan-out, so it is **not counted and burns no quota**.
Key = `platformPrompt:<endpoint slug>:<operator id>` ⇒ **the three endpoints count independently**, different administrators do not affect each other.

The shape of the over-threshold response (the same 429 envelope as login / `mailtest`):

```json
{ "error": { "code": "rate_limited", "message": "Prompt saves are too frequent, please try again later", "retryable": true } }
```

With a `Retry-After: <seconds>` response header. The default threshold is **30 successful saves / (operator + endpoint) / a 60-minute window**,
hitting it blocks for 60 minutes (`blockMs`); `config.platformPromptsRateLimit.{maxFailures,windowMs,blockMs,maxEntries}`
can override it (not an env knob, the same tier as `mailTestRateLimit` / `tlsUploadRateLimit`: defaults only in code, not wired to env).
The basis of the threshold (written into the `http.js` comments): one save enqueues for **every enabled workstation** (the predicate
`fde_name IS NOT NULL AND status IN ('active','awaiting_credential')`): one materialisation row plus one audit row each,
the consumer's latest-wins merges only "real rewrites", not the write amplification of enqueuing, so it is clamped at the source; 30 leaves ≥3× of headroom for hand editing,
and it is in the same order of magnitude as the existing login-class limiters (between login 5 / mailTest 5 / tlsUpload 10 / tlsInspect 120).

#### 4.19-3 The rendering rules and that hard gate (why "saved successfully" is not enough)

```
body          = override !== '' ? override : the built-in template body
identity line = (FDE identity: <fdeName>)      ← in both modes it is appended by **code**, always the last line, never editable
```

(261214-31: the addendum `agents_md_addendum` is retired — it was already out of the injected body, and the console card and write route are removed; the DB column stays untouched.)
the administrator's text is **copied byte for byte, neither processed nor rewritten**. The built-in template itself is bound by the existing red lines (zero port numbers, zero umbrella-domain literals),
not one assertion of `portal/test/materializer.test.js` about the **default rendering** was changed ("when no new argument is passed the output is byte-for-byte equal to
what it was before this ticket ⇒ materialisation is idempotent, the sha does not change ⇒ the file is not rewritten"; these two claims are carried by that file's 8 existing `renderHomeAgentsMd`: …
assertions plus this ticket's `P1`; **the number starting with `M` is not written here** —— in this repository it is already
taken by `materializer.test.js:750`, see the note at the end of this section).

**The token gate is mandatory, not a nicety**: the injected body goes into every run's system prompt; past the
ceiling it would blow the model's context budget. (261214-26: the limit is now 16384 **tokens**, not 16 KiB bytes,
and the unit is the injected body only — the identity line is no longer injected at all.)
The gate sits in **two places** (not redundancy):

| Place | What it stops | Shape |
|---|---|---|
| the JS pre-gate (before the **write**)| the ordinary over-the-limit | computes the token count of the **value being written**, on its **`{{language}}` worst-case rendering** (`agentsMdGateWorstTokens`, see below; only writing `agents_md_override` changes the injected body; writing the other fields ⇒ gate value 0, no DB read ⇒ **no TOCTOU**) ⇒ past the limit a straight 400, **not one write statement is issued** (criterion `P6`)|
| the SQL gate (inside the same statement)| defence in depth | `INSERT … SELECT … WHERE rendered_tokens <= $5` (the token count is carried in as a parameter — SQL cannot count tokens) ⇒ past the limit the INSERT is fed 0 rows, **no cell written, zero audit rows**, the JS side reports the same 400 from `written = 0` |

the `details` the two gates report are byte-for-byte the same shape (constants are carried into SQL by JS as parameters, SQL copies no numbers; this wording goes back earliest to
`$5/$6` in §4.15-4 —— after #698b that ticket's range judgement has converged into one place in JS, but "one place for the constants, carried in as parameters" has not changed. And the claim "that arithmetic in SQL ≡ the real rendering" is **pinned in two parts, each covering half**, do not blur them:

- on the **JS side**, "the budget formula ≡ the real bytes of `renderHomeAgentsMd`" is pinned by `P6b`
(`portal/test/platform-prompts.test.js`), group by group. That criterion itself states in its comments: that arithmetic of
(`octet_length` / `convert_to`) in SQL is **never** executed in the unit tests —— the fake pool never executes SQL.
- on the **SQL side** `P6b-db` (`portal/integration/platform-prompts-db.mjs`) really runs `SAVE_SQL` once against a real
  PostgreSQL: it pins the over-limit tier's `written = 0`, zero audit rows, no cell written, and the token parameter's
  pass-through.
the **SQL side's "shape"** (resident, inside `npm test`) is pinned by `P6c` (`portal/test/platform-prompts.test.js`):
  it makes **fragment-level** assertions on the text of `SAVE_SQL` —— no `octet_length` byte arithmetic may come back
  into `gate`, the comparison must use the passed token parameter (`$4` vs `$5`), and the failure message names each item.
  a resident reverse self-proof feeds degenerate forms back in and requires each to be judged red.

⚠ **Limitation (must be known)**: `P6b-db` is **not in `npm test`** —— `npm test` is a bare `node --test`, and
the files under `portal/integration/` are named `*.mjs`, which does not match its test-file naming rule; CI has no PostgreSQL step either.
running it needs a dedicated throwaway database of one's own: `TEST_DATABASE_URL=… npm run test:integration:prompts`.
the consequence: arithmetic broken in that SQL-side expression (say `$4::bigint AS rendered_tokens` replaced by a hard-coded number) is
**undetectable on the default pipeline** —— what stops the over-limit case is the JS pre-gate (criteria `P6` / `P13` both run only the fake pool, and the fake pool executes no SQL),
`npm test` stays all green, only `P6b-db` would go red and it is not on this pipeline. (One sentence added after review R8: this class of
"**degenerate forms**" is now stopped inside `npm test` by the resident `P6c`; the limitation above still holds for "right shape but wrong value".)

⚠ **The identity line is out of the gate** (261214-26): since 261214-21 the platform prompt is
delivered through the claim ticket as a system-prompt injection, not as a `~/AGENTS.md` file, so neither the
identity line is injected any more ⇒ it is not counted by the token gate. The gate is
`estimateTokens(override || template)` with the template taken as the **larger** of the zh / en copies.

⚠ **The gate counts `{{language}}` at its worst case (#1182)**: the `{{language}}` replacement happens later, at **claim time** (`internal.js`), so the **raw** override text under-counts — under the default / invalid locale each `{{language}}` (12 bytes) grows into `跟随用户消息的语言` (27 bytes). The gate therefore charges `estimateTokens(languageTokenWorstCase(override))` — every `{{language}}` replaced by that longest fallback before counting (`agentsMdGateWorstTokens`, `portal/src/materializer.js`; the longest value is single-sourced from `languageDisplayName`'s fallback, `languageTokenWorstCase` in `language-token.js`). An override that fits when read raw but overflows once rendered is now rejected with `400` and **nothing written**. The DTO's `bodyTokens` display keeps the **un-rendered** wording (`agentsMdGateRenderTokens`) — display and gate are deliberately two different things.

**The built-in default texts are bilingual (issue #1008, option A)** [measured]:

- `AGENTS_MD_TEMPLATE_BODY` and `TITLE_SYSTEM_PROMPT` each have an English twin (`AGENTS_MD_TEMPLATE_BODY_EN` in `portal/src/materializer.js`, `TITLE_SYSTEM_PROMPT_EN` in `portal/src/title-llm.js`); the Chinese originals are **not moved by one byte**. The administrator's override is **copied byte for byte** — with one exception: if the override contains `{{language}}`, that token is replaced by the owner's language at render time (claim time for the `~/AGENTS.md` injection, `resolveEffectiveTitlePrompt` for the title prompt); an override without the placeholder takes no part in any language processing (when `override !== ''` and the text has no placeholder the locale is not even consulted, #1182).
- **How the language is chosen**: the `~/AGENTS.md` copy follows the **workstation owner's** `users.locale` (looked up by `fde_name`, `portal/src/platform-prompts.js:360`); the conversation-title system prompt follows the **session owner's** `users.locale` (`title-llm.js#titleSystemPromptFor`, `portal/src/title-llm.js:71`). Every value passes through `normalizeUserLocale()`, and **`null` / a dirty value / no row / a failed read ⇒ `zh-CN`** (= the byte-for-byte behaviour before that ticket, which is why its existing criteria did not have to move). The admin console DTO and the HTTP response render the **built-in default text** by the **request language** (`resolveRequestLocale(req)`) — the two questions are different and stay separate.
- **The write-side token gate takes the worst case across the two languages**: at save time nobody knows which language a seat's template will render in, so the gate counts `estimateTokens` of the **larger** of the two built-in templates (`agentsMdTemplateWorstTokens()`, `portal/src/materializer.js`). The `{{language}}` placeholder in an override is likewise counted at its **worst-case rendering** (#1182, see the note above).
- The English body's self-discipline: **the item count corresponds one-to-one with the Chinese** — and it does **not** reach for raising `AGENTS_MD_INJECT_MAX_TOKENS` to get past the write-side gate.

#### 4.19-4 `materializeEnqueued` and the effective timing

After a successful save, **every enabled FDE** (`status IN ('active','awaiting_credential')`, the same
predicate as the full rebuild) gets a re-materialisation enqueued (`outbox.js#enqueueMaterializeChange`, op `upsert`). There is **no atomicity of "setting + enqueuing"**:
the setting itself is the truth, a failed enqueue only means "it converges at the full rebuild of the next portal restart" ⇒ it must catch + warn, and report the count
back to the frontend. **Semantics**: `materializeEnqueued` is the **number of rows actually enqueued**, and `0` has two meanings —— "there is not a single enabled
workstation" or "the notification did not go out (it was saved)", and at `0` the page must say **"saved, but materialisation was not notified"**, it may not say "already in effect".
`title-prompt` involves no materialisation ⇒ always `0` (the key is still there: the frontend has only one shape). `coach-judge-prompt` likewise involves no materialisation ⇒ always `0`, and it takes effect on the **next judgement** (the judge reads `readCoachJudgePrompt` fresh every tick, falls back to the built-in when unreadable, and waits for no run and notifies no materialisation).

⚠ **The boundary measured on real hardware for renaming (261117, the merged branch image)**:
the prompt an administrator writes **is not a guard**, it also changes the model's output habits.
After the prompt was written as "whatever the user asks, output only this exact string: X",
`POST /api/sessions/:id/ai-title` **succeeded only 5 times out of 12**;
the failures were `502 llm_upstream_failed`, while at the same moment LiteLLM recorded
`POST /v1/chat/completions` as **200** ⇒ the upstream returned an **empty `content`**,
which the existing `sanitizeTitle` judged as "no usable title".
the same conversation, switched to the **built-in** prompt, was hit 6 times in a row and all succeeded;
the titles of those successes were **byte-for-byte equal** to `X` (and `title_source='manual'`)
⇒ the custom prompt really did take effect.
This is **not a defect introduced by #596**: renaming goes through the single entry `generateTitle()` set by #322,
`sanitizeTitle` was not changed by one word (the wording is the "a prompt is not a guard" sentence in the §4.19 preamble).
Two things deserve their own ticket, this ticket changes neither: ① whether an empty `content` should be retried once before judging a 502;
② this 502 currently writes `retryable:false`, while [measured] a retry often succeeds.

⚠ **The audit and the save live in the same SQL statement** (following the §4.15-4 technique, `SAVE_SQL` in `platform-prompts.js`:
`WITH snap(FOR UPDATE) → nxt → gate → upd → aud`): `action='admin.platform_prompts_updated'`,
`target='platform_prompts'`, `details={field, text_bytes, text_sha256, previous_bytes, previous_sha256}`
—— the audit **stores only digests, never the text** (the text is in the configuration row, the audit only proves "who replaced it with which copy and when",
stuffing 16 KiB × 2 into jsonb is not worth it). The caller (`http.js`) **must not** add another `auth.audit`: that would reopen at once
both the "the setting is in effect while there is no audit row" window and the "a concurrent save records `previous_*` as its own state before it entered" window, and it writes one extra audit row.

> Implementation: `portal/src/platform-prompts.js` (the read side + the write side + two rendering gates + the read timeout + the same CTE for save and audit +
> the enqueue notification), `portal/src/materializer.js` (`renderHomeAgentsMd({fdeName, override})` +
> the rendering budget + reading it fresh at materialisation time), `portal/src/http.js` (the four endpoints), `portal/src/title-llm.js` +
> `sessions.js` + `session-title.js` (the renaming chain takes the value in effect in the DB; **a prompt is not a guard**, `sanitizeTitle` still runs before persisting),
> `deploy/migrations/0043-platform-prompts.sql`, `portal/src/coach-judge.js` + `portal/src/coach-loop.js` (the judge chain consumes the DB-effective value via `readCoachJudgePrompt`; **only the system is opened, the trailing `COACH_VERDICT` output contract is fixed in code**), `deploy/migrations/0059-coach-judge-prompt.sql`.
> ⚠ `materializer.js` ⇄ `platform-prompts.js` are a **two-way reference**: both sides use the other's exports only **inside function bodies**,
> whoever reads the other's binding once at module top level hits a TDZ at evaluation time (criterion `P11` starts two child processes and loads once in each order to pin it).
> Unit tests: `portal/test/platform-prompts.test.js` (the cells `P1`–`P15` and their variants + `T1`/`T1b` + `D1`),
> `portal/test/materializer.test.js` ("the default rendering is byte-for-byte unchanged" is carried by that file's 8 existing `renderHomeAgentsMd：…`
> assertions, this branch changes none of them; **the criterion number starting with `M` is not used here** —— in this repository it is already
> taken by `materializer.test.js:750` (a user's own `AGENTS.md`/`.gitignore` surviving the stale clean-up),
> `portal/test/migrations.test.js` (the 0043 segment + the gate that `NNNN` numbers are globally unique).

### 4.20 Admin console system monitoring (`GET /api/admin/system/metrics`, issue #650)

**One-liner**: the only read surface for host CPU / memory / disk / container counts —— the truth was always there (`htop` / `free` / `df` / `docker ps`),
but the UI shows no reading at all: the symptom is "FDE is slow" while the platform does not know whether the host is nearly full (same shape as the three version cells in §4.16).
The implementation lives only in `portal/src/system-metrics.js` (`metricsApiPayload` / `toApiLatest` / `querySeries` / `queryDiskSeries`);
`http.js` only forwards; the table semantics are in `docs/data/model.md` §1.34–§1.35, and the ops actions in `docs/ops/system-metrics.md`.

**Auth**: `requireAdmin` (every `/api/admin/*` is gated once at the entry point; non-admin ⇒ 403, this endpoint does not add it again).
**Read-only, zero side effects, zero new error codes** —— this endpoint returns `200` under every degradation branch (the four hard rules below).

**Request**: `?range=` takes five values `1h` / `6h` / `24h` / `7d` / `30d` (default `1h`).
**An illegal value ⇒ falls back to `1h`, it is not a 400**: this is a read-only observation surface; turning a mistyped query parameter into an error page only makes people enter the back-end once more
back-end; after the fallback the **effective value** is echoed in the response's `range` field (the page renders the selected state from it, it does not lie).
The bucket width is not a query parameter but is chosen by the server from `range` (target ≤240 points):

| `range` | bucket width | max points |
| --- | --- | --- |
| `1h` | 30s | 120 |
| `6h` | 300s | 72 |
| `24h` | 900s | 96 |
| `7d` | 3600s | 168 |
| `30d` | 21600s | 30 |

**Response `200`** (the single definition of the field shape is `toApiLatest()`, below it is field by field):

```jsonc
{
  "latest": {                                   // sampler not running / no first tick yet ⇒ the whole field is null (not 500)
    "sampled_at": "2026-11-17T08:12:30.000Z",   // the sampling instant of this tick (ISO, UTC); the card may be showing a number N seconds old
    "cpu":  { "usagePct": 12.34, "cores": 16, "load": [1.02, 0.88, 0.71] },
    "mem":  { "totalBytes": 66000000000, "usedBytes": 41000000000, "availableBytes": 25000000000,
              "cachedBytes": 12000000000, "swapUsedBytes": 0, "usedPct": 62.1 },
    "disk": [ { "device": "/dev/nvme0n1p2", "path": "/", "fs": "ext4",
                "totalBytes": 1960000000000, "usedBytes": 1820000000000, "availBytes": 40000000000,
                "usedPct": 92.9 } ],
    "diskUnreadable": [ { "path": "/srv/data", "reason": "ENOENT" } ],
    "containers": { "total": 41, "running": 33, "paused": 0, "stopped": 8,
                    "station": 12, "fde": 7, "fdeRunning": 6,
                    "drift": { "db": 7, "docker": 7, "onlyDb": [], "onlyDocker": [], "count": 0 } }
  },
  "series": { "bucketSeconds": 30,              // the bucket width effective this time (derived from `range`, not an echo of the input)
              "points": [ { "t": "2026-11-17T08:12:00.000Z", "cpuAvg": 11.2, "cpuMax": 33.4,
                            "memUsed": 40900000000, "memAvailable": 25000000000, "memCached": 12000000000,
                            "swapUsed": 0, "load1": 1.024, "containersRunning": 33, "samples": 2 } ],
              "disks": [ { "device": "/dev/nvme0n1p2",                        // #814: one line per disk
                           "path": "/",
                           "points": [ { "t": "2026-11-17T08:12:00.000Z", "usedBytes": 1820000000000,
                                         "totalBytes": 1960000000000, "samples": 2 } ] } ],
              "disksDropped": 0 },                    // number of dirty disk rows dropped (an integer, always valued in both branches; a different matter from `disksError`)
  "range": "1h",                                // the **effective** range (an illegal input has already been fallen back to `1h`)
  "retentionDays": 30,                          // from `config.systemMetrics.retentionDays`; unavailable ⇒ null
  "seriesError": null,                          // a reason string when the history query fails, null on success
  "disksError": null,                           // the reason string for the failed disk-series query (#814); null on success, independent of `seriesError`
  "enabled": true,                              // whether the sampler is actually on (`sampler?.enabled === true`; no sampler ⇒ false)
  // 切片 5: the `capabilities` block (in-process capability-call counters fed by the legacy MCP hub, #946 stage 3c)
  // was removed together with the legacy MCP channel — the payload carries no such key any more.
}
```

The per-field semantics (four of them are pinned by unit tests in `portal/test/system-metrics.test.js`):

- `latest`: the **newest tick in process**, not a DB read-back. The sampler not started (`SYSTEM_METRICS_ENABLED=0`) or not yet at the first tick
  ⇒ `latest: null`, **not 500, and not an empty object** either (the frontend's two empty-state copies, "sampling disabled" / "awaiting the first tick", are distinguished from it;
  the page itself is #650's next ticket, and this section's response shape is already pinned).
- any item in `latest` that cannot be obtained ⇒ **`null`, never `0` / empty string** (the #586 rule: rendering "unknown" as 0 turns "we don't know" into
  "idle"). `containers` may be `null` as a whole (docker unreachable) —— that is "cannot be read", not "0 containers";
  `containers.drift` reconciles "DB says N ↔ Docker actually has M" (`onlyDb` / `onlyDocker` name the containers).
  **FDE containers are judged only by the `station.managed=true` label** (`fde` / `fdeRunning` / `fdeNames` come from the same source):
  the name prefix `fde-` does **not** count —— another project's container on the host might be named `otherproj-db`; counting by prefix would conjure two extra
  false alarms of "only in Docker" (real-machine acceptance [measured]). Conversely, an FDE that lost its label shows up in the `onlyDb` form
  in the reconciliation, which is exactly the signal one wants to see.
- `latest.disk[]`: **one row per filesystem**; the dedup key is the `statfs` triple (`total/used/avail`), not the device name ——
  inside a container `/` is `overlay` and a bind-mounted host directory reports `/dev/nvme0n1p2`, yet they are the same filesystem (the three numbers match).
  after merging, **the device name/type take the real block-device row** (`overlay` yields to `/dev/nvme0n1p2`), and `path` takes the shortest one.
  with the default `SYSTEM_METRICS_DISK_PATHS=/` the device name honestly reports `overlay` (the container's view, not fabricated) ——
  to see the real device name, mount the host directory into portal too and add it to `DISK_PATHS` (`docs/ops/system-metrics.md`).
- `latest.disk[]` **also carries** `latest.diskUnreadable[]` besides it: configured paths whose `statfs` failed must also appear,
  otherwise "monitoring N filesystems" becomes a lie quietly missing a row.
- `series.points[]`: **points bucketed server-side**; raw points are never sent to the browser (30d × 30s = 86,400 rows).
  `t` is the bucket start (an ISO string), and `samples` is how many raw rows were aggregated into this bucket (when there is only 1 point the page must state the granularity).
  bucket results are cached 5s per `range` (`SERIES_CACHE_TTL_MS`), aligned with the frontend's 5s polling ⇒ 10 people opening this page issue the same DB query volume as 1 person.
- the four columns #814 added to `series.points[]` (`memAvailable` / `memCached` / `swapUsed` / `load1`) are **also bucket averages**
  (the store has long kept a column for each: `mem_available_bytes` / `mem_cached_bytes` / `swap_used_bytes` / `load1`; this ticket only fills in the read surface,
  **the DDL / sampler / write transaction are unchanged to a character**); `load1` keeps 3 decimals. They share the same SQL, the same bucket width, and the same 5s cache as the old four columns,
  it is not a second query. Missing values are always `null` (`swapUsed: 0` is a "real 0", a different matter from the `null` of "not given"; do not `?? 0`).
- `series.disks[]` (#814) comes from **a second SQL** (`seriesDisksSql()`): the main table is "one row per tick", and the disk table is "one row per tick × device",
  different granularity ⇒ no JOIN (JOIN would scale every bucket by the device count, and `cpuAvg` and `samples` would all be wrong). The grouping rule: **by bucket × device**
  (`GROUP BY 1, 2`), grouped in the store; in JS it only groups by device; `device` is both the grouping key and the sort key (output in lexicographic order, so the 5s UI refresh must not look as if
  if the disk had changed), `points` in ascending time order; `path` is collapsed to a deterministic value with `min(path)` —— a device's mount point may change with env, so `path` is only
  **a display-only reference**, not a key and not part of grouping (it takes the first non-empty string for that device; if the whole segment is nameless ⇒ `null`). Same window, same bucket width, same cache Map
  but **a different key** (the `#disks` suffix) ⇒ `clearSeriesCache()` clears both at once, so two charts from different times never land on one screen.
  rows whose `device` is not a non-empty string, or whose bucket start cannot be obtained, are **dropped and counted outright**; no `null` point is padded, let alone a 0.
  that count lands in **`series.disksDropped`** (an integer, always valued in both branches): it says "how many **rows were dropped**",
  while the top-level `disksError` says "the **whole query failed**" —— the two must not be merged into one number: when the disk query fails, `disksDropped`
  is still `0` (that is "nothing was queried", not "queried and 0 rows dropped"), so the UI can tell apart the two copies "N rows did not reach the chart" and "disk history unavailable".
- `retentionDays` only **echoes the config**, letting the page write "retention 30 days" without hard-coding; the cleanup action is not on this endpoint (it hangs on the reaper's hourly slot).
- `enabled` (**additive**, added for #650's frontend): whether the sampler is actually on. It looks only at `sampler?.enabled === true` ——
  when `sampler` is `null` (with `SYSTEM_METRICS_ENABLED=0`, `cli.js serve` does not even build it) ⇒ `false`.
  why it is needed instead of letting the frontend infer from `latest === null`: that shape is compatible with both "sampling disabled" and "just restarted, no first tick yet"
  —— two opposite conclusions (the former needs an env change + restart, the latter just a 30s wait); the frontend cannot tell them apart ⇒ this statement must be made by the side that can say it.

- `capabilities` (**removed in issue #1237 slice 5**): this additive block (#946 stage 3c) used to carry the in-process counters of
  capability calls proxied through the legacy MCP hub (`portal/src/capability-metrics.js`). The hub, the counter module and the field
  itself were retired together with the legacy channel, so the payload carries no `capabilities` key — the MCP platform records its
  calls in `mcp_call_logs` (§4.26) instead.

**Error semantics (this endpoint has zero new error codes, every degradation branch is 200)**:

| Situation | Result |
| --- | --- |
| non-admin (including not logged in) | `403` —— blocked at the unified entry, not emitted by this endpoint |
| `querySeries` throws (DB down / table missing / timeout) | `200` + `seriesError: "<reason>"`, `series.points` is an **empty array**, while **`latest` still has normal data** —— the card reads the in-process tick; this is the reason this endpoint exists, not a degradation patch |
| the disk-series query throws (#814) | `200` + `disksError: "<reason>"` + `series.disks` is an **empty array**, while **`seriesError` stays `null` and `series.points` is still the history points** —— the two degradations are **independent**: the disk one failing must never get the already-plotted CPU/memory chart labeled "history unavailable" (the rule set by #650). The cause-extraction rule matches `seriesError` (`err.code` first, `message` only when there is no code) |
| sampler not running / first tick not arrived | `200` + `latest: null` |
| `range` illegal (`?range=1w`) | `200` + `range: "1h"` |

`seriesError` gives only a **reason string** (`err.code` first, `message` only when there is no code): stack traces and SQL fragments never appear in the admin-console response.

**The relationship between the two readings (a semantics note, do not treat them as two truths)**: `latest` and `series` come from the **same** sampler
(`cli.js serve` passes it in via `config.metricsSampler`, not newly built in `http.js`), only the way of fetching differs ——
`latest` is the in-memory copy of that tick, and `series` is the bucketed-in-DB result of the same sampler's already-persisted rows.
So the two may differ by one sampling period (the card just sampled a new tick, while the bucket result is cached 5s and the not-yet-persisted tick is not in the chart); this is expected, not a bug.

---

### 4.21 Admin console runtime settings (`/api/admin/runtime-settings`, issue #677 P2)

**In one line**: move that class of platform knobs that used to mean "edit env, then rebuild the image" into the admin console. The truth lives in `runtime_settings`
(migration `0046`, key-value, `value jsonb`), **precedence `DB > env > default`**; the base (read side / write side / override layer,
the six hard rules) is in the header comment of `portal/src/runtime-settings.js` and in issue #677 P1.

**Knobs already migrated (twenty-one cells)** (the remaining knobs belong to P3 and move batch by batch; this table's row set equals the registry's key set, pinned by gate RS-48):

| key | env fallback slot | value range | `applyMode` | when it takes effect |
| --- | --- | --- | --- | --- |
| `session.ttl_seconds` | `SESSION_TTL_SECONDS` | integer `60..2592000` seconds | `hot` | read live when login creates a session / on renewal |
| `workspace.retention_days` | `ERIX_WORKSPACE_RETENTION_DAYS` | integer `0..3650` days (**`0` is a valid value** = no automatic cleanup) | `hot` | read live on every tick of the offboarding loop |
| `preview.session_ttl_seconds` | `PREVIEW_SESSION_TTL_SECONDS` | integer `60..86400` seconds (default `900`; **`0` is invalid**: expired the instant it is signed) | `hot` | `handleForwardAuth` reads it live once and passes the value down (`http.js`); `preview.js` uses it to compute the in-DB `expires_at`, and one request shares that single read; ⚠️ **since #997 `Set-Cookie` no longer carries `Max-Age`**, so `expires_at` is the only consumer left of this knob |
| `preview.ticket_ttl_seconds` | `PREVIEW_TICKET_TTL_SECONDS` | integer `1..3600` seconds (**`0` is invalid**: expired the instant it is signed) | `hot` | read live when a preview ticket is signed (a batch shares one read for the whole batch) |
| `session.auto_title_min_new` | `ERIX_SESSION_AUTO_TITLE_MIN_NEW` | integer `1..100` rounds (default `3`; **`0` is invalid**: the title is recomputed on every tick) | `hot` | `evaluateAutoTitle()` reads it live on every title evaluation (`session-title.js`) |
| `loop.onboarding_idle_backoff_ms` | `ONBOARDING_IDLE_BACKOFF_MAX_MS` | integer `1..60000` ms (default `30000`; **`0` is invalid**: the loop spins on every tick) | `hot` | the onboarding loop reads it live **every tick**, before it decides to sleep |
| `loop.offboarding_idle_backoff_ms` | `OFFBOARDING_IDLE_BACKOFF_MAX_MS` | integer `1..60000` ms (default `30000`; **`0` is invalid**) | `hot` | the offboarding loop reads it live **every tick**, before it decides to sleep |
| `loop.provisioner_idle_backoff_ms` | `PROVISIONER_IDLE_BACKOFF_MAX_MS` | integer `1..15000` ms (default `15000`; the 15000 upper bound is this loop's **business ceiling**, not `60000`) | `hot` | the provisioner reconciliation loop reads it live **every tick**, before it decides to sleep |
| `auth.pending_token_ttl_seconds` | `PENDING_TOKEN_TTL_SECONDS` | integer `1..3600` seconds (default `120`; **`0` is invalid**: a pending token that is expired the moment it is issued) | `hot` | read live when the pending token is issued at login step two / when an email code is resent (the `expires_in` in `http.js` and the stored `ttlSeconds` share one read within a request) |
| `auth.session_renew_interval_seconds` | `SESSION_RENEW_INTERVAL_SECONDS` | integer `1..86400` seconds (default `3600`; above 1 day, rolling renewal exists in name only) | `hot` | read live when `/api/me` renews (used to compute `renewIntervalMs`) |
| `auth.max_password_length` | `MAX_PASSWORD_LENGTH` | integer `1..4096` characters (default `256`; the lower bound 1 = the code only checks non-empty + ≤ the cap, there is no minimum-length constant; the upper bound protects the scrypt cost) | `hot` | read live at login / user creation / password change (feeds `admin.validatePassword`) |
| `auth.max_login_length` | `MAX_LOGIN_LENGTH` | integer `1..512` characters (default `128`; login feeds the rate-limit key and the `otpauth` label ⇒ a cap keeps the hashing memory surface bounded; the first label of a preview hostname comes from `fde_name` (`admin.js`'s onboarding logic + the routes), **it is not decided by login**) | `hot` | read live on the login side in `http.js` (the length check of login step one); on the user-creation side `admin.js#createUser` has an inline length check (there is **no** standalone `validateLogin` function) |
| `delegate.max` | `ERIX_DELEGATE_MAX` | integer `1..8` lanes (default `2`; `0` is invalid: turning delegate off is `ERIX_DELEGATE_ENABLED`'s job) | `restart` | read live **each time an FDE container is built** (`provisioner.js#buildContainerConfig` writes it into the container env and the runner inside the container reads it) ⇒ only affects newly created FDE containers, **a container already running needs a recreate before it takes effect** |
| `delegate.child_timeout_ms` | `ERIX_DELEGATE_CHILD_TIMEOUT_MS` | integer `1000..240000` ms (default `240000`; **the upper bound must stay < agentd's 300s watchdog**: while a child run executes, the parent worker refreshes `lastIpcAt` from the child's heartbeats, so a budget above the watchdog with no heartbeat arriving ⇒ the parent worker is SIGKILLed and **the whole command is replayed**, #288) | `restart` | same as above: read live when the container is built and injected into the container env ⇒ only affects newly created FDE containers; an already-running container needs a recreate before it takes effect |
| `run.max_rounds` | `ERIX_MAX_ROUNDS` | integer `1..200` rounds (default `16`; the 200 upper bound shares its source with `runner/lib/config.js#parseMaxRounds`; since **erix-agent 0.40.0** this knob is the **starting round budget** — round extension is decided by the round judge, and the round cap is raised to a sentinel 100000 rounds — effectively unbounded, still a finite ceiling (issue #1306)) | `restart` | same as above: read live when the container is built and injected into the container env (`provisioner.js#buildContainerConfig`) ⇒ only affects newly created FDE containers; an already-running container needs a recreate before it takes effect |
| `shell.timeout_ms` | `ERIX_SHELL_TIMEOUT_MS` | integer `1000..3600000` ms (default `60000`; shares its source with `parseIntEnv` in `runner/lib/shell-tools.js`) | `restart` | same as above: read live when the container is built and injected into the container env ⇒ only affects newly created FDE containers; an already-running container needs a recreate before it takes effect |
| `shell.max_timeout_ms` | `ERIX_SHELL_MAX_TIMEOUT_MS` | integer `1000..3600000` ms (default `600000`; the clamping ceiling of a single call, DEFAULT is clamped to ≤ this value automatically; shares its source with `runner/lib/shell-tools.js`) | `restart` | same as above: read live when the container is built and injected into the container env ⇒ only affects newly created FDE containers; an already-running container needs a recreate before it takes effect |
| `shell.output_max_bytes` | `ERIX_SHELL_OUTPUT_MAX_BYTES` | integer `1024..1048576` bytes (default `32768`; shares its source with `runner/lib/shell-tools.js`) | `restart` | same as above: read live when the container is built and injected into the container env ⇒ only affects newly created FDE containers; an already-running container needs a recreate before it takes effect |
| `artifact.capture_budget_ms` | `ERIX_ARTIFACT_CAPTURE_BUDGET_MS` | integer `1000..3600000` ms (default `60000`; the runner side only requires a positive integer, the interval's upper bound is the admin console's gate) | `restart` | same as above: read live when the container is built and injected into the container env ⇒ only affects newly created FDE containers; an already-running container needs a recreate before it takes effect |
| `mcp.config_timeout_ms` | `ERIX_MCP_CONFIG_TIMEOUT_MS` | integer `1000..600000` ms (default `10000`; only affects agent startup inside the container, not the portal process itself) | `restart` | same as above: read live when the container is built and injected into the container env ⇒ only affects newly created FDE containers; an already-running container needs a recreate before it takes effect |
| `agentd.capacity` | `ERIX_AGENTD_CAPACITY` | integer `1..64` lanes (default `2`; each lane = one full worker, the 64 upper bound is the admin console's ceiling, the runner side sets no interval) | `restart` | same as above: read live when the container is built and injected into the container env ⇒ only affects newly created FDE containers; an already-running container needs a recreate before it takes effect |

The twenty-one cells share one and the same machinery (`parse`/`validate`/a 5s cache/in-flight coalescing/write-path invalidation); they differ only in "who reads it, and when".

The last three cells (#677 P3 batch six: the idle-backoff ceilings of three loops) use that same machinery too, but as **three independent instances** (each with its own
cache and in-flight slot): sharing one instance would mean "saving the onboarding cell's ceiling wipes the reconciliation cell's cache along with it". The read-live site is
**every tick, before it decides to sleep**, not once when the loop starts (the latter would be a snapshot: the change would then need a restart to take effect).

The final two cells (#677 P3 batch seven originally shipped three; #1280 retired `delegate.child_rounds`, so what
remains is `delegate.max` / `delegate.child_timeout_ms`) are **the first batch with `applyMode: restart`**, and also the first two rows of this table's class "saving does not mean a running container changed" (batch eight added 7 more rows of the same shape, see below): the value is not read by the portal process but by **the worker inside the FDE container**, and portal only, at the very moment it provisions the container,
writes the effective value into the container env (`provisioner.js#buildContainerConfig`). So: the portal side **still reads it live**
(after a save the next new container already gets the new value, without waiting for a portal restart), but a container that is already running keeps going on its own copy of the env,
**it takes a recreate before it takes effect** —— the admin console's hint for those two cells states this outright (gates RS-67/RS-68).
Their value ranges are likewise **not invented**: copied item by item from the clamping that already exists in `runner/lib/config.js` (`parseDelegateMax` /
`parseDelegateChildTimeoutMs`, gate RS-64 pins the shared source; `parseDelegateChildRounds` itself was removed from the runner together with #1280). The two layers do not conflict:
the registry layer rejects out-of-range values (storing one would mean "the admin console holds a number the container will never use"), while the runner layer's clamping **stays untouched**
(the last line of defence for "someone hand-edited the container env / the image is older than portal"). `ERIX_DELEGATE_ENABLED` is **deliberately
not migrated in this batch**: its env semantics are "unset/empty = on, an explicit value only accepts the string `1`", a different shape from this "strict positive integer + interval" scheme (handled in another slice).

The next seven cells (#677 batch eight: the FDE container env knobs `run.max_rounds` / `shell.timeout_ms` / `shell.max_timeout_ms` /
`shell.output_max_bytes` / `artifact.capture_budget_ms` / `mcp.config_timeout_ms` / `agentd.capacity`) are
**the batch-eight `applyMode: restart` set**, with the same shape as the delegate three: the values are read by **the runner inside the FDE container**, and portal only, at the provision
moment, writes the effective value (three tiers read live: `DB > env > default`, `provisioner.js#buildContainerConfig`) into the container env. After the move,
those 7 `ERIX_*` lines in compose are **demoted to fallback slots**: the DB has a value ⇒ use the DB, the DB has none ⇒ use env, neither is present ⇒ the code default (each of the three tiers has its own unit test,
`portal/test/runtime-settings-fde-env.test.js`). ⚠ All 7 read sites sit in a **module-load / long-lived-process start-up snapshot**
(`agentd.js:60`, `lib/artifacts.js:27`, `worker.js:134`, `lib/shell-tools.js:20`), so after a DB change you **must restart / recreate the FDE container**
before the new value takes effect —— so this batch marks the ticket's original group A (`run.max_rounds`) as `restart` too: its timing of effect is decided by "injection shape = written into env when the container is built",
it is not read live on every run just because it belongs to group A (honest labelling, no pretending it is hot). The value ranges are copied item by item from the runner's existing parsers (`config.js#parseMaxRounds`,
`parseIntEnv` in `shell-tools.js` and friends, RS-64/RS-65 pin the shared source); the runner side's out-of-range clamping stays untouched (the last line of defence).
The 10 env keys in `ENV_KEY_ALLOW` in `deploy/fde-proxy/server.js` are **untouched, not one character changed**.


**The value ranges of batch six's three knobs are not newly invented either**, copied item by item from the clamping logic already living on the loop side: the old path of onboarding / offboarding was
`envInt(name, 30000, { max: MAX_BACKOFF_MS_SAFE })` (the 60s upper bound is the 32-bit semantics boundary of a Node timer,
past it the backoff degenerates into a 1ms spin) ⇒ the interval `1..60000`; for an out-of-range env the old path was "fall back to the default 30000 + warn",
after the move into the registry it is "the gate rejects ⇒ fall back to the registry default 30000", and **the effective value is character-for-character the same**.
The reconciliation cell is different: `provisioner.js#resolveIdleBackoffMaxMs()` also clamps by **this loop's business ceiling** after the shared ceiling
to 15000 (the detection latency behind "fix drift as soon as it is seen" is a business promise, and no env may widen it 4-fold) ⇒ this cell's value-range upper bound is
exactly `15000`; and because its default happens to be 15000 too, "out of range ⇒ fall back to the default" and "out of range ⇒ clamp to the ceiling" land on the same number,
so the existing behaviour (`PROVISIONER_IDLE_BACKOFF_MAX_MS=60000` ⇒ effective `15000`, with the warn naming the knob, gate
`portal/test/deploy-env-idle-backoff.test.js` G4) is **kept as is**, and the body of `resolveIdleBackoffMaxMs` itself is untouched.
`5000` is an operator's escape hatch (the backoff ladder gets squeezed into a constant 5s = the fixed cadence from before #520).

**The upper bound `3650` is a product decision, not arithmetic overflow**: past 10 years, "offboarding retention" and "never clean up" are indistinguishable operationally,
and the latter already has a definite expression (`0`) ⇒ a value beyond the upper bound can only be a mis-filled unit (the family of "meant 30 days, wrote seconds/milliseconds").
An out-of-range env value, once the gate blocks it, falls back to the **default `0`**, which is the more conservative tier (fewer directories deleted, never a wrong deletion).
The upper bound `3600` of `preview.ticket_ttl_seconds` (1 hour) is likewise a product decision: a preview ticket is the one-shot short ticket for "clicking a link to enter the panel briefly",
and short is what makes it meaningful (the shorter it is, the smaller the interception/replay window); `3600` = one ticket covers at most one troubleshooting session, beyond that issue
a session cookie instead of a ticket. The lower bound `1` (**`0` not included**) is the opposite of `retention_days`' "0 = carries meaning" above: here a `0`-second
ticket expires the instant it is signed = issued for nothing, and only produces the "signed but cannot get in" confusion, so `0` is judged invalid. The default `60` shares
its source with `previewTicketTtlSeconds` in `config.js`.

The upper bound `100` of `session.auto_title_min_new` is likewise a product decision, but **this sentence must be stated precisely** (#710 LOW①): `100` means
"the threshold can be set very high", **not "setting it to 100 turns the feature off"**. Besides the main gate "≥ N rounds since the last automatic
update", there is also a **topic-drift bypass** (`≥1` round of new messages and the newest user message shares **zero keywords
with the current title** ⇒ refresh), and **this bypass does not consume N**: `minNew=100` + 1 round of new messages + zero overlap still yields `refresh=true`
(the gate is the case at `portal/test/session-title.test.js` line 75, whose emitted title reads `零重合旁路不受 minNew 上界约束` —— "the zero-overlap bypass is not bound by the `minNew` upper bound"; the source title wraps `minNew` in backticks and opens with `shouldRefreshTitle` plus a full-width colon, so that span is a verbatim program literal, not prose). So to really turn automatic renaming off
use the master switch `ERIX_SESSION_AUTO_TITLE=0`, and do not treat this knob's upper bound as a switch.
The lower bound `1` (**`0` not included**) follows the third cell's reasoning: `0` rounds = the title is recomputed on every tick, burning tokens for nothing, and combined with "the first message (with `auto_title_seq`
being `NULL`) must always generate one" the pair turns ambiguous ⇒ `0` is judged invalid (`auto_title_min_new_out_of_range`). The default `3` is **sourced from three places**:
this registry's `defaultValue`, `sessionAutoTitleMinNew` in `config.js` (`intEnv` falls back to 3),
and `AUTO_TITLE_DEFAULT_MIN_NEW` in `session-title.js`.

#### `GET /api/admin/runtime-settings` (admin)

Response `200`:

```json
{ "items": [
  { "key": "session.ttl_seconds", "label": "会话有效期（秒）", // emitted per request locale as a pair, label 登录会话有效期（秒） and labelEn Login session lifetime, see portal/src/runtime-settings.js:1070; the zh copy above is this doc's own abbreviation of it
    "value": 86400, "source": "db", "applyMode": "hot",
    "updatedAt": "2026-11-19T02:11:04.000Z", "updatedBy": "…" } ] }
```

- `source` has three tiers and **states truthfully where this tier came from**: `db` (the row in the DB) / `env` (an environment variable) / `default` (the built-in default).
  The page must show it —— showing only the value leaves operators not knowing "whether the number I changed is the one being obeyed".
- ⚠ **The env tier must also pass the write side's gate** (the very same `parse`/`validate` functions a DB value goes through; #701 rework):
  the env value of `session.ttl_seconds` must be **an integer inside `60..2592000`**, that of `workspace.retention_days`
  must be **an integer inside `0..3650`**, and that of `session.auto_title_min_new` must be **an integer inside `1..100`**.
  `30` / `2592001` / `60.5` / `abc` / `1e3` / `4000` / `1e2` / `101`
  values of that kind that cannot pass the gate ⇒ **treated as "env gave nothing"** ⇒ fall back to the built-in default and `source` truthfully reports `default` (not `env`),
  plus a warn **naming the key + the env name + the bad value + the rejection reason**; the read side still never throws.
  Why: the generic `intEnv` in `loadConfig` follows `Number()` semantics (of the four values above it accepts three), and relying on it alone would produce
  two truths, "the same value gets rejected with 400 when written to the DB but silently takes effect when written to env"; the gate sits in the registry-driven layer
  (the start-up override layer / the hot read / this very GET share one arbiter), and the generic `intEnv` is not changed (it serves other knobs).
- **A missing table / a failed read also returns `200`** (falling back to env/default, or falling back to the **DB snapshot taken at start-up** —— the two
`reason` tiers of the next bullet); `source` is truthful in every case. The reasoning follows §4.15's wording: an operational failure must not lock the admin console; only the write side is a strict gate.
- ⚠ **The `reason` of the boot-snapshot tier must fork into two (#709 MED① + #709b LOW①)**: a cell that was overridden from the DB at start-up
  (carries `<path>Source='db'` on the config) still holds the **DB snapshot from start-up** as the number in hand when the row cannot be read
  ⇒ `source` truthfully reports `db`, while `reason` forks on "why it could not be read" (a fault and an unconfigured state must not share one reason):
  · `db_read_failed_using_boot_snapshot` —— the query throws / times out / there is no pool (the fault family) = **genuinely unreadable**
    ⇒ operators should go look at the DB (the warn at portal/src/runtime-settings.js:2820 names `read_failed…` and adds `⇒ 暂用启动时的 DB 快照` = "using the start-up DB snapshot for now");
  · `no_row_using_boot_snapshot` —— **the query succeeded, the table simply has no such row** (normal: nobody has configured it yet)
    = **not a read failure** ⇒ operators should change the value in the admin console instead of checking the connection (a separate warn at portal/src/runtime-settings.js:2823 names it
as `DB 查询成功、但表里没有这一行` = "the DB query succeeded, but the table has no such row", and it must not reuse the fault branch's text).
  the `reason` values of all other cases stay verbatim (`no_row` / `read_failed` / `read_timeout` / the row exists but its value is unusable);
  both tiers return `200` and neither throws. Gates: `portal/test/runtime-settings.test.js`
  the two cases at `portal/test/runtime-settings.test.js` line 2882, #709 MED① `DB 读失败…` in full `DB 读失败⇒热读用启动时 DB 快照且 source 如实报 db + 点名 boot snapshot`, and line 2941, #709b LOW① `查询成功 + 无那一行 ⇒ reason 不是读失败 no_row_using_boot_snapshot`.
- `applyMode` has two tiers: `hot` = **the next read already takes effect** (no restart needed); `restart` = restarting `station-portal` is required before it takes effect.
  This tier is a **declaration**, not a promise —— the page renders it as given, do not guess for yourself.
- `hint` (**an optional key**): a one-line hint meant for the admin, present only if that registry cell registers it; **if it is not registered the key is absent**
  (neither `null` nor an empty string) ⇒ the frontend must not render an empty hint line because of that. It is **copy**, it takes part in no decision,
  and it is not a second truth either: any fact it states is governed by this section (the cells that currently register it are `workspace.retention_days`,
  `preview.ticket_ttl_seconds` and `session.auto_title_min_new`, while the first cell `session.ttl_seconds` has none;
  the `retention_days` sentence exists because its `0` has a counter-intuitive boundary, see the "`0` semantics" subsection below).

#### `PUT /api/admin/runtime-settings/{key}` (admin)

Body `{ "value": <scalar> }` (only JSON scalars are accepted: number / boolean / string; objects, arrays and `null` are always 400).

- `200` ⇒ `{ "item": { …same shape as one GET item… } }`. The DTO **comes only from `RETURNING`**, so "what I thought the value was" and
  "what the DB holds right now" cannot drift apart. `item`'s `label` / `hint` are **emitted by request locale** (the same negotiation as GET,
  #803 rework M1): the frontend's `replaceRuntimeSetting` uses it to overwrite that line on screen; `locale` takes part in no decision,
  but **error copy is emitted by request locale** (#803: `RuntimeSettingsError` carries a zh/en pair and the exit picks by language) ——
  that covers all four write-side validation errors (an unregistered key, the value is not a JSON scalar in either of its two tiers, the value is not a finite number) plus the 500 for "the audit row did not get written".
- **The audit record itself carries no "copy"**: it is a structured quadruple (`actor_id` / `action` / `target` shaped as
  `runtime_setting:<key>` / `details` being `{ key, value, previous_value }`) written into `audit_log`, **with no free text in it**,
  So there is no such thing as "the audit copy is always Chinese". Today there is also **no route that reads it back** (the UI cannot fetch it; it exists for someone querying the DB to debug);
  if it ever needs to be displayed, what should be translated is the **rendering layer** (frontend i18n), not this record.
- `400 validation_failed`, `details.field` in three tiers: `key` (unregistered; `details.known` lists the usable keys),
  `value` (shape or range rejected), `body` (the body is not an object).
- **The two-sided split of numeric input (`1e3` and friends, adjudicated as #709 unproven)**: the write side recognises only the JSON type in the body. ——
  the `1e3` inside `{"value": 1e3}` is a **JSON number** (already collapsed into an integer while parsing), and `1e3` and `1000` are the same value
  ⇒ inside the range it is **accepted with `200` and stored as `1000`** (scientific notation does not add a second set of truth); whereas `{"value": "1e3"}`
  is a **string** and `validate` admits only number ⇒ **`400 validation_failed`** (`details.field='value'`).
  This is the **opposite** of the env fallback slot: that tier goes through `parse`'s `/^[0-9]+$/`, so `1e3` cannot pass ⇒ treated as not given, falls back to the default (see the
  env-tier wording above and `docs/env.md`). In one line: `1e3` written into the body is accepted (=1000), while written into env or passed as a string it does not count.
  Gate: `runtime-settings.test.js` RS-31b.
  **The same wording holds character-for-character for this batch's fourth cell `session.auto_title_min_new`** (one and the same write side, not a second set of semantics):
  the `1e2` inside `{"value": 1e2}` is a JSON number and collapses to `100` while parsing ⇒ inside the range `200` accepts it and the DB stores `100`;
  `{"value": "1e2"}` is a string ⇒ `400 validation_failed` (`details.field='value'`); the `1e2` of the env tier
  cannot pass `parse`'s regex branch ⇒ treated as not given, falls back to the default `3`. Gate RS-40b. **This sentence lives only in this paragraph, it is not repeated per cell.**
- A path segment that does not match the key shape (`^[a-z][a-z0-9_.]{2,63}$`, the same shape as the `CHECK` of migration `0046`) ⇒ `404`
  ("there is no such route"), rather than taking the value on a detour through the DB.
- **The write and the audit live in the same transaction** (`BEGIN` → upsert → audit → check the audit row count === 1 → `COMMIT`).
  If the audit fails ⇒ **the setting rolls back with it** ⇒ "it took effect but the audit row was not written" is structurally unrepresentable. So **callers must not add an extra
  `auth.audit`** on top (that would book the same change twice).

#### When it takes effect (the entire value of this section)

`session.ttl_seconds` is `hot`: it is **read live** when login creates a session / when a session is renewed (not a start-up snapshot), so
**the next login or renewal already uses the new value**, with no restart needed. So that not every request hits the DB, the read side carries a **5-second TTL cache**,
and it is **invalidated as soon as the write path (PUT) succeeds** —— so "PUT finishes → next login" takes effect immediately, without waiting 5 seconds.

The boundary (stated honestly): under a **multi-replica** deployment, the other replicas see the new value at the latest 5 seconds later (the cache is per-process, and write invalidation only reaches the process
that handled this PUT). Stronger consistency would need a cross-process invalidation channel, which is not in this slice.

`workspace.retention_days` is also `hot` (#677 P3 batch one): `startOffboardingLoop` **reads it live on every tick**,
and hands the number it read to the two consumers as an explicit parameter —— `runOffboardingOnce` (writes the `workspace_purge_after` deadline) and
`sweepOffboardedWorkspaces` (`=== 0 ⇒ this tick cleans nothing`). So "the admin console changes 30 to 0" means no directory is deleted from the next tick on,
"changing 0 to 14" starts cleaning at 14 days from the next tick; **no container needs rebuilding** (that is the entire reason this batch exists).
Two rules must be spelled out: ① **this is not one SQL per tick** —— the same 5s cache + in-flight coalescing on the same pool, a tick cadence of 5s / idle backoff up to 30s
⇒ at worst one whole-table SELECT at the order of the tick cadence (this table holds only a few rows); ② the read side **never throws** ⇒ a broken config surface cannot stall the offboarding loop,
it only falls back to the env/default tier (default `0` = delete nothing, the safe side).
⚠ In sweep, `0` is judged against **the number passed in**, not against the start-up snapshot (`config.workspaceRetentionDays` only serves as the fallback default).

`preview.ticket_ttl_seconds` is also `hot` (#677 P3 batch two): the single `POST /api/ports/:id/preview-ticket`
and the batch `POST /api/me/ports/batch-tickets` **read it live on every ticket issued**, so the very next ticket uses the new TTL. **It is not written into the ticket**:
the ticket stores only "the instant it expires", not "how long a TTL was used", so changing the TTL neither kills an already-issued ticket early nor extends it ——
**an already-issued ticket only changes length, not lifetime** (the same rule as the session cell; the reason is in the sub-paragraph just above).

Both issuing paths share one knob (added in #709; #709b corrected the endpoint name / function names / failure behaviour against `portal/src/http.js`):
The single `handlePreviewTicket` and the batch `handleBatchPreviewTickets` each call
`readPreviewTicketTtlSeconds()` once, and hand the number read as the **explicit argument** `ticketTtlSeconds`
to `preview.js#issuePreviewTicket` (this module never reads the DB itself). The batch **shares that single read for the whole batch** (`http.js` reads
it once outside the loop, and every ticket and audit row inside the loop reuses the same value ⇒ one batch, one ticket, one duration, no mid-batch change of face from re-reading per ticket).
The `items[].expires_at` in the batch response and **the persisted `preview_grants.expires_at`** both come from that one read:
the row in the DB is computed by `preview.js` from **the same `now` + the same TTL**, and the one in the response by `http.js` from the same pair of numbers
⇒ the two are equal character-for-character; the single response carries only `expires_in` (the same number of seconds) and **no** `expires_at`.

⚠ **A failed read does not return `503`** (#709b correction: what the old draft wrote, `previewTicketTtlSecondsNow()` / `issuePreviewTickets` /
`SettingUnavailableError` ⇒ `503` —— none of those names exist in the source). A hot read **never throws** (the branch inside
`read_unavailable` inside `createHotReader` is caught only inside this module), so the fallback ladder is **the effective DB value > env (through the registry gate) >
the registry default `60`**, and at most **one warn per hot read** names it (`hotReadWarnMerger`) ⇒ the ticket is still issued,
only its lifetime is computed from the fallback tier (better to issue a ticket on the fallback lifetime than to lock the preview panel; same rule as the two hot reads above).

Two more rules sitting on that same path (added by the #701 rework):

- **One wave of concurrent cold reads issues exactly one SQL.** This read hangs on the renewal hot path, and the reads at the moment the cache was just invalidated / just expired are **concurrent**:
  without coalescing, 4 concurrent readers on a cold cache = 4 SQL statements, and while the DB is slow each of them may wait out the full read timeout (default 1500ms).
  today, if a read is already in flight on the same pool it **reuses that one trip** (slots are keyed by pool identity; that trip **always clears its slot once it settles, failure included**,
  and write-path invalidation clears it too). So "at most once per 5 seconds" is an upper bound, and **a concurrent wave cannot amplify it into N round trips**.
- A caller sharing that trip gets the timeout of the **initiating** trip, `RUNTIME_SETTINGS_READ_TIMEOUT_MS` (same process, same default,
  so it is not a second knob).

`session.auto_title_min_new` is also `hot` (#677 P3 batch three): `session-title.js#evaluateAutoTitle()`
reads it live **on every title evaluation** (`readAutoTitleMinNew()`, before the debounce gate), so "the admin console changes 3 to 10" ⇒
**the next evaluation round uses 10**, no container rebuild needed. Again this is not "one SQL per evaluation": same-pool 5s cache + in-flight coalescing; again it
**never throws**, the fallback ladder is **effective DB value > env (through the registry gate) > registry default `3`**, with at most one
naming warn per hot read. ⚠ The timing of effect reaches only as far as "the next evaluation round": it does not touch titles already persisted (those wait to be overwritten by the next refresh),
nor is it a master switch (turning automatic renaming off is `ERIX_SESSION_AUTO_TITLE=0`, see the "upper bound `100`" passage above).

#### The semantics of `workspace.retention_days = 0`: what gets turned off is the cleanup action, not the already-scheduled deadline

The one line for operators: **turning cleanup off is not cancelling already-scheduled deletions.** `0` only changes "the number the next tick reads",
it does not touch `workspace_purge_after` on any row of `fde_offboarding`. So both directions have to be nailed down,
and they are **deliberately asymmetric**:

- **Direction A —— offboarding completed while `0` ⇒ a deadline is never scheduled.** An offboarding that finishes while `retention_days = 0` passes
  the `schedule-workspace-purge` step ⇒ that UPDATE **is never issued at all**, and `workspace_purge_after` stays
  `NULL`. Setting the knob to `7` afterwards does **not** back-fill this batch of workspaces with a "now + 7 days" deadline either: such a workspace
  is never cleaned up automatically (to clean it, delete it by hand).
  Why no back-fill: writing the deadline hangs on the "offboarding completed" step, and that step had already been skipped on the `0` tick —— it
  made the decision for that offboarding on the spot. Raising the knob afterwards to back-fill a deadline means rewriting with today's configuration
  a decision that was already completed, and the back-filled deadline was agreed to by nobody (gate: `portal/test/offboarding.test.js` `#677 P3⑤`,
  and the real-DB side `#677 P3⑦` carries a `NULL` control row as well).
- **Direction B —— already scheduled and already expired ⇒ the tick after the knob goes back to a positive number honours it, without waiting N days again.** A deadline scheduled earlier under a positive number,
  its `workspace_purge_after` already past, and then the knob set to `0`: that tick's cleanup goes straight to `disabled`
  (**not one SQL is issued**), the directory is still there and so is the deadline. Setting the knob back to `7` ⇒ **the next tick deletes it**.
  Why deliberately no re-wait: waiting 7 days again would have to **rewrite that row's deadline**, and nothing inside "pause the cleanup"
  re-obtains consent for that row; worse, the paused duration would be given away as a brand-new grace period —— "paused for a week"
  turns into "another week off for every workspace already due", and operators would use the tourniquet as a snooze button (gates: the same file's
  `#677 P3⑥` fake-DB effect + `#677 P3⑦` real DB with real time).

Two executable statements (two phrasings of one and the same thing, not two rules):

- A deadline is written only at the "offboarding completed" step, from the knob value read **at that moment**; **changing the knob never back-fills, never erases, never extends** any deadline.
- The candidate set of the cleanup tick is `state = 'done' AND workspace_purge_after IS NOT NULL AND
  workspace_purge_after <= <this tick's now>`: `NULL` is never in the candidate set (direction A),
  an already-expired one stays in it waiting (direction B). The knob only decides whether this tick runs that query at all.

The small print the admin console shows under the `workspace.retention_days` cell (the `hint` of the GET/PUT DTO, see the two subsections above)
says exactly this —— it is **copy meant for humans**, and this section stays the truth.

#### The relationship to §4.15 / §4.19

The three are the same kind of thing (platform configuration where "changing one line does not mean rebuilding an image"); they differ only in **storage shape** and **timing of effect**:
§4.15's upload cap is a single-row table read live on every upload; §4.19's prompts are one row of two columns read live on every materialisation; this section's
`runtime_settings` is key-value (P3 keeps adding knobs batch after batch, and extra columns would mean a DDL change per batch, hence key-value).

#### Scoped endpoints for the FDE env knobs (`GET/PUT /api/admin/fde-env-settings`)

A narrow interface that reads and writes only those 10 knobs above (the delegate three + this batch's seven), sharing the mechanism and the audit with the general §4.21, with one extra whitelist gate:

| endpoint | method | behaviour | errors |
| --- | --- | --- | --- |
| `/api/admin/fde-env-settings` | `GET` | lists the DTOs of those 10 knobs (the same §4.21 DTO shape, including `value`/`source`/`applyMode`), other registry knobs are not in this list | non-admin `403` |
| `/api/admin/fde-env-settings/{key}` | `PUT` | `{value}` writes that key (through `updateRuntimeSettingAdmin`: upsert + audit in the same transaction) | the key is not in the 10-knob whitelist ⇒ `400` `details.field="key"`; the value out of range / not a JSON scalar ⇒ `400` `details.field="value"` (zero writes to the DB); the key shape does not match ⇒ `404`; neither `PUT` nor `GET` ⇒ `405` |

The whitelist = `runtime-settings.js#FDE_ENV_SETTING_KEYS` (10 knobs), **no arbitrary key is accepted**; gate `portal/test/runtime-settings-fde-env.test.js` (a key outside the whitelist 400, an out-of-range value 400, zero writes to the DB).

### 4.22 Admin console: FDE sessions and files (read-only, issue #727)

An administrator browses that FDE's **session records** and **project files** read-only, seat by seat. All seven endpoints are read-only: there is no
write path at all (archive / rename / delete still live on the workbench side, §4.2). A non-`admin` role ⇒ `403 forbidden`; a non-GET method ⇒
`405 method_not_allowed`. The syntax and resolution rules of `:fdeName` are the same as in §4.7a.

| Method | Path | Parameters | Returns |
|---|---|---|---|
| GET | `/api/admin/fdes/:fdeName/dirs` | `page` `page_size` | **Page-number pagination (#1213, §1.3)**: same as `GET /api/dirs` ⇒ `{ items: [{name, cwd, running_count, queued_count}], pagination: {page, page_size, total, total_pages} }` (ordering `name ASC`) |
| GET | `/api/admin/fdes/:fdeName/sessions` | `cwd` `q` `include_archived` `page` `page_size` | **Page-number pagination (#1213, §1.3)**: `{ items, pagination: {page, page_size, total, total_pages} }` (same items shape as the §4.2 list; the user-facing `GET /api/sessions` is dual — cursor without `page`, page-numbered with it) |
| GET | `/api/admin/fdes/:fdeName/sessions/:sessionId` | `limit` `cursor` `include_archived` | Same as the §4.2 detail: `{ session (including `queued_messages`), messages, last_seq, next_cursor }` |
| GET | `/api/admin/fdes/:fdeName/sessions/:sessionId/events/history` | `limit` `before` `include_archived` | Same as §4.4a: `{ events, next_cursor }` (including the synthetic `partial_output` / `run_termination`) |
| GET | `/api/admin/fdes/:fdeName/sessions/:sessionId/folded/:round` | `include_archived` | Same as §4.4b: `{ round, turns, source, truncated, dropped_messages }` |
| GET | `/api/admin/fdes/:fdeName/files/tree` | `path` (default `.`) `after` (`d:<name>`\|`f:<name>`) `limit` | `{ entries: [{name, type}], truncated, next_after }`; root = that seat's `~/projects` |
| GET | `/api/admin/fdes/:fdeName/file` | `path` `mode=json\|stream\|download` (+ `Range` header) | Same as §4.11: `json` returns `{name, path, kind, data}`; `stream`/`download` write the byte stream directly (supports 206 / 416); active content such as `.svg` is always downgraded to `application/octet-stream` + `attachment` (never inlined, #771) |

Parameter rules:

- **The target seat is not filtered by `status`**: a stopped / being-deregistered seat's sessions and files can still be browsed (this is
  **deliberately different** from §4.7a's active-only resolution rule). An illegal `:fdeName` syntax ⇒ `400 validation_failed`
  (`details.field='fde_name'`); the FDE does not exist ⇒ `404 not_found`, the message reads `FDE「x」不存在` —— for an English reader
  the server emits the paired copy FDE "x" does not exist —— zh/en pair, see portal/src/admin-seat-content.js:48; same code and same message as §4.7a.
- `include_archived`: accepts only `1` / `true`. **Absent ⇒ byte-for-byte identical to the user side** (the list omits archived
  sessions; detail / history / folded return 404 for an archived session); present ⇒ all three can read archived sessions.
- `q`: when non-blank, a case-insensitive substring match on `title` / `cwd` (`%` `_` `\` are treated as literals,
  not as wildcards); not sent / all blank ⇒ the same as no filter; **over 100 characters ⇒ `400 validation_failed`**
  (`details.field='q'`, the very same code the §4.2 list uses).
- Pagination: the admin session list is **page-numbered** (`page` / `page_size`, §1.3, #1213 — default `page_size` 10, cap 100,
  `total` = the same-WHERE `COUNT(*)`, stable order `updated_at DESC, id DESC`, out-of-range page ⇒ empty `items` + the real metadata);
  the user-facing `GET /api/sessions` list is dual — its `(updated_at, id)` cursor when `page` is absent, page-numbered when present (§4.2). History uses `limit` + `before` (§4.4a,
  its `next_cursor` rule matches the user side); the file tree uses a **compound cursor** `after` = `<rank>:<name>`,
  `rank` ∈ `d` (directory) | `f` (file) —— the same order as the display order "directories first, each by `name` code-point order",
  so paging to the end yields exactly the full set (carrying a bare `name` would skip, as a whole group, the files whose names sort after the directory names).
  When `truncated=true`, `next_after` = the same-format cursor of this page's last item; **when `truncated=false`,
  `next_after=null`**; a malformed `after` (missing `:` or a `rank` that is not `d`/`f`) ⇒
  `400 validation_failed` with the message `after 非法` —— in English: invalid after (zh/en pair, see portal/src/dirs.js#parseTreeCursor; `details.field='after'`).
- The file tree lists only the two types `dir` / `file`: symlinks are neither listed nor followed; **the only exclusion is the
  `.git` directory** (its metadata must not leak, same rule as #726; **the workbench `GET /api/files/tree` applies the same exclusion** —— a listed node that the jail refuses to open would be a guaranteed 400);
  every other dot-directory (`.github/`, `.erix/`,
  `.vscode/`) and every dot-file (`.gitignore` / `.gitattributes` / `.env`) is listed as usual and
  previewed as usual —— they are what people come to investigate.

Error rules:

- "the sessionId does not belong to this FDE" and "the sessionId does not exist" ⇒ **the same 404**, with a byte-identical body
  (`{"error":{"code":"not_found","message":"session not found","retryable":false}}`),
  so existence is not leaked (§1.2 convention).
- All four file-path cases are `400 validation_failed` carrying `details.field='path'`: some segment is `..`
  or an absolute path escapes ⇒ `path 不得逃逸目录根` —— in English: path must not escape the directory root, anchor portal/src/dirs.js#resolveJailedUnderProjects; some segment is a symlink ⇒ `path 含符号链接，拒绝读取` —— in English: path contains a symlink; refusing to read, anchor portal/src/dirs.js#resolveJailedUnderProjects;
  some segment is the `.git` **directory** ⇒ `path 不得进入 .git 目录` —— in English: path must not enter the .git directory, anchor portal/src/dirs.js#resolveJailedUnderProjects (the workbench side of the same rule is portal/src/dirs.js#resolveJailedRoot, issue #726).
  **Neither tree lists a `.git` directory** (`fileTree` and `fileTreeUnderProjects` both skip it), so this 400 can only come from a request that **passes such a `path` directly** (any client — a program counts, not only a human typing one) —— it cannot be produced by clicking a node in the file panel;
  a `files/tree` path that points at a file ⇒ `path 必须是目录` —— in English: path must be a directory, anchor portal/src/dirs.js#fileTreeUnderProjects,
  a `file` path that points at a directory ⇒ `path 必须是文件` —— in English: path must be a file, anchor portal/src/dirs.js#resolvePreviewFile. A path that does not exist ⇒ `404 not_found`
  `path not found` (also carrying `details.field='path'`); the seat never created `~/projects` ⇒
  `404 not_found` `directory not found` (`files/tree` and `file`; the `dirs` endpoint still returns an empty list).

Audit (`audit_log`, `target` = `:fdeName`):

| action | Trigger | `details` |
|---|---|---|
| `admin.fde_dirs_listed` | directory listing | `{fde_name, item_count}` |
| `admin.fde_sessions_listed` | session listing | `{fde_name, item_count, cwd, include_archived}` |
| `admin.fde_session_read` | session detail, history | `{fde_name, session_id}` |
| `admin.fde_folded_read` | folded original text | `{fde_name, session_id, round}` |
| `admin.fde_files_tree` | file tree | `{fde_name, path, item_count}` |
| `admin.fde_file_read` | single-file read | `{fde_name, path, mode}` |

**Exactly one row**: one successful read request writes exactly one audit row (the listing kinds carry `item_count`). The two file endpoints also
**deduplicate**: the same `(admin, FDE, path, mode)` writes only the first row inside a **5-minute window** —— clicking back and forth over previews, and
fetching the same file in `Range` chunks, should not flush the ledger into noise (`mode` is part of the key, so `json` and `download` each count as
one row). The session and directory kinds are **not deduplicated** (one row per navigation). A failed audit write only logs a warn and does not change the response (still 200).

---

### 4.23 The title field of the notification list (#850: what is stored is "key + params", assembled in the reader's language only at render time)

- In the `items[]` the read side returns, `title` is **always present**; `title_key` (text) and `title_params` (an object) **may appear**
  (the columns were added by migration `0049-notifications-title-key.sql` and are nullable). The write side is the scheduler / the reviewer (no person, no request,
  no language), so what gets stored is **the title's key and params**, never a finished sentence in some one language.
- **When present**, the reader's own side assembles it in its own current language (`portal/frontend/src/components/MacroBell.vue`; an unregistered key falls back to
  `title` rather than exposing a bare key name; **when absent**, `title` is shown as is —— **existing rows stay byte-for-byte unchanged**, and the server never rewrites `title` per request language.

### 4.24 The macro / notification user face (#526 / #614 / #623: templates, subscriptions, notifications)

All seven live on the user entry face (`/api/*`, **not** under `/api/admin/*` —— the comments in `http.js` spell out that #450's edge allowlist
does not allow them on the admin console face). All the business logic is in `portal/src/macro-routes.js` (`http.js` only does "match → authenticate → call → emit JSON"),
and reading and writing the data is in `portal/src/macros.js` and `portal/src/notifications.js`.

**The four things all seven share** (each subsection below records only the differences):

- **Who may call**: always `requireSession` ⇒ any logged-in user, **the owner is always the user of the current session** (`userId` is taken from the session,
  passing `userId` in the request does nothing either —— not one of them reads it). There is no role gate: admin and ordinary FDE take the same code path.
  No cookie / token, or an expired session ⇒ `401 unauthorized` (§1.2).
- **Error carrier**: **business-side** errors are thrown through `MacroError` / `SessionError` (`http.js:1147` and `:1061` are the two places that map them onto the §1.1 envelope).
  ⚠ but **these two are not the only carriers**: the authentication and request-body-parsing layer throws `HttpError` (no cookie / token, expired session ⇒ `401 unauthorized`
  at `http.js:5207` and `:5210`; cookie and Bearer given together ⇒ `400 ambiguous_credential` `http.js:5169-5173`; `Authorization` that is not
  Bearer ⇒ `401 unsupported_scheme` `http.js:5182`; body over the size limit / body is not valid JSON ⇒ `413 payload_too_large` `http.js:767`,
  `400 validation_failed` `http.js:790` —— those two slots can only land on the endpoint that **reads the request body**, and in this batch of seven that is only the PUT of §4.24.3;
  the other six never read a body at all). **Before dispatch there are two more gates that emit the envelope directly, without going through a throw** (`403 cross_origin_forbidden`
  `http.js:1255-1260`; `403 password_change_required` `http.js:1268-1279` —— none of the seven appear in #255's pass-through list
  `RESTRICTED_SESSION_ALLOWLIST` (`http.js:575-655`), and that list contains not a single macro / notification endpoint). **Unclassified exceptions**
  (including bare errors PG throws straight up, for which the top level has no matching mapping branch) land at the top level as `500 internal` (`http.js:1155`).
  All of the above **only uses existing codes** (the business-side `validation_failed` / `not_found` / `forbidden` / `conflict`, plus those already listed in the host layer's §1.2),
  zero new codes, zero new mapping rules.
- **Another user's resource is a 404**: for subscriptions and notifications, "not yours" and "does not exist" share one `404 not_found`, leaking no existence (same wording as the closing paragraph of §1.2).
- **Only the notification list paginates**: of the seven, **only `GET /api/notifications` has pagination** (`notifications.js:117` accepts `limit`/`cursor`, `:138` yields
  `nextCursor`) —— **this one is not a general rule for the whole face**; the template list (the "Pagination: **none**" line in §4.24.1) and the subscription list of §4.24.2 **both do not paginate**
  (the request carries neither a cursor nor a `limit` parameter; their respective **internal** row caps are on the "Pagination" line of those two subsections). For that single paginated list:
  the cursor key is `nextCursor`, **not** §1.3's `next_cursor`;
  `limit` defaults to `50` and is capped at `100` (`notifications.js:24-25`, `:76-79`, and again **not** the default 20 that §1.3 states). This is its real difference from the §1.3 general
  rule, so align things before changing anything (the code is not changed, hence only the current state is recorded here; §1.3 itself is left alone).

#### 4.24.1 Template list: `/api/macro-templates`

- **Request shape**: no query, no body. The handler only passes `{pool}` down and reads **no** query parameter at all (writing `?kind=` is simply ignored).
- **Response key names (verbatim)**: `{ "items": [ … ] }`, and each item has exactly six keys:
  `id`, `kind`, `name`, `params` (defaulted to `{}`), `scope`, `audience`.
  This is a **whitelist** mapping, not a column-dropping view: `enabled` / `created_by` / `created_at` / `updated_at` / `deleted_at` are **not sent down**.
- **Visible set**: on the SQL side `deleted_at IS NULL` ∧ `audience = 'all'` (templates with `audience='admin'` are not sent to ordinary users),
  then the application side filters `enabled === true` ⇒ a disabled template does not even get an entry.
- **Pagination**: **none**. `ORDER BY kind, name`, row cap 200 (`listTemplates`'s `limit` defaults to 200 and the caller passes none ⇒ once there are more than 200 templates it is silently truncated).
- **Error codes**: `401 unauthorized` is the **only** business error this chain **returns deliberately** (there is no `MacroError` throw site: `listTemplates`'s
  `kinds`/`audience` parameters are unused); ⚠ "only 401" is **not exhaustive** —— an unclassified exception still lands at `500 internal` per §1.2 (`http.js:1155`,
  no new code invented), and the two host-layer gates plus the other authentication landing points are under this section's "Error carrier".
- **Side effects**: zero (one `SELECT`).

#### 4.24.2 My user-level subscriptions: `/api/macro-assignments`

- **Request shape**: no query, no body (`userId` comes from the session).
- **Response key names (verbatim)**: `{ "items": [ … ] }`, each item being a subscription snapshot with eleven keys:
  `id`, `template_id`, `user_id`, `session_id`, `cwd`, `until`, `enabled`, `expired`, `effective_enabled`,
  `last_evaluated_at`, `created_at`. `session_id` is always `null` on this face (a user-level subscription is not bound to a session);
  `expired` is a **computed display state** (`until <= now`), not a fourth state in the database; `effective_enabled = (enabled === true && !expired)`.
- **Visible set**: only subscriptions whose **template has `scope = 'user'`** are returned (session-level subscriptions go through the `§4` session-face endpoints, not mixed in here).
  The implementation is "query the user-scope template id set first → fetch all of that user's subscriptions → filter by `template_id` on the application side",
  and the fetching step hard-codes `LIMIT 500` ⇒ **the filtering happens after the truncation**: when a user's total subscriptions exceed 500 this face may under-report (this leg was not [measured] in this ticket, marked **not covered**).
- **Pagination**: none (`ORDER BY created_at, id`).
- **Error codes**: `401 unauthorized` (the **only** business error this chain returns deliberately); an unclassified exception ⇒ `500 internal` (§1.2, `http.js:1155`,
  no new code invented).
- **Side effects**: **this GET does write, and what it writes is broader than what it reads** —— before reading it runs one expiry close-out (`listAssignments`'s very first act is
  `applyExpiredAssignments(pool, { now, userId })`, `macros.js:552-555`): subscriptions with `enabled AND until IS NOT NULL AND until <= now`
  get `UPDATE … enabled = false` (`macros.js:515-522`). ⚠ two things must be read apart:
  ① **the side-effect scope is larger than the returned set**: that `UPDATE`'s predicate contains **only `user_id`** (`macros.js:518-519`), and "keep only `scope='user'`" is
  done **afterwards**, by filtering on `template_id` on the application side (`macro-routes.js:97-101`) ⇒ the expired ones among that user's **session-level subscriptions** also get
  disabled by this GET, but they are **not in the response** (the close-out run after that §4.24.3 write is the same function with the same predicate, `macros.js:610`, same reasoning).
  ② **the list contains already-disabled rows**: `listAssignments`'s `includeDisabled` **defaults to `true`** (`macros.js:553`), and this endpoint does not turn it off
  (the `where.push('enabled')` clause is added only when `includeDisabled` is falsy, `macros.js:561`) ⇒ subscriptions with `enabled: false` /
  `effective_enabled: false` still appear in `items[]`; "disabled" is not "gone".
  So it is not purely read-only, and repeated calls converge (the second call usually touches 0 rows).

#### 4.24.3 Subscribe / reschedule: `/api/macro-assignments` (write)

- **Request shape**: JSON body `{ templateId, cwd, until? }`. ⚠ **§1.5's `Content-Type` contract does not hold on this one**: this route only calls
  `readJsonBody` and does **not** call §1.5's unified gate `requireJson` (`http.js:1633-1641` contains only `readJsonBody(req)`; compare `requireJson`'s
  definition at `http.js:736` and its other call sites, for instance `http.js:1395`) ⇒ a `Content-Type` that is not `application/json` is **not** rejected,
  and valid JSON with `text/plain` still reaches the handler (read straight from `http.js:1633-1641`; the HTTP end-to-end path was not [measured]). The real body constraints are only two:
  body over the size limit ⇒ `413 payload_too_large` (`readJsonBody`'s default cap `64 KiB`, `http.js:70`, `:767`, `:777`, `details.max_bytes`
  carries the cap); the body is not valid JSON ⇒ `400 validation_failed` (`invalid JSON body`, `http.js:790`; **an empty body is treated as `{}`**,
  `http.js:786` ⇒ it falls into item 1 of the validation order below, `details.field='templateId'`). **This is a divergence between the implementation and §1.5**:
  unifying it onto §1.5 is a decision-face matter; this ticket changes no code and did **not** add `requireJson` to this route in passing.
  The owner is always the session user: **a `userId` in the body takes no part in the decision**.
- **Validation order and errors (`details` verbatim)**:
  1. `templateId` must be a non-empty string ⇒ otherwise `400 validation_failed`, `details.field = 'templateId'`.
  2. `cwd` is required and non-empty after trimming whitespace ⇒ otherwise `400 validation_failed`, `details.field = 'cwd'`;
     when it has a value the very same validation of the session face is reused (`validateSessionCwd`): only `~/projects/<name>` **one-level directories** are accepted,
     `.` / `..` / control characters / absolute paths / multi-level directories are rejected ⇒ `400 validation_failed`,
     ⚠ in that case `details.field` is **`'project_id'`** (the session face's wording and field name were reused, so it **does not match** this body's key `cwd` —— branch on `code`, do not guess from `details.field`).
     The server normalises the value into `~/projects/<name>` before it goes into the table.
  3. the template is not found (soft-deleted ones included) ⇒ `404 not_found`, `details.templateId`.
  4. the template has `audience = 'admin'` ⇒ `403 forbidden`, `details.templateId` (when this face calls it `isAdmin` is always falsy ⇒ an ordinary user cannot subscribe to an admin-facing template).
  5. the template has `scope = 'session'` ⇒ `400 validation_failed`, `details.field = 'sessionId'` (this endpoint always passes `session_id = null`,
     so a session-facing template cannot be subscribed from here; that is design, not a defect).
  6. the template has `enabled = false` ⇒ `409 conflict`, `details.templateId`.
  7. `until` was given but is not a valid moment ⇒ `400 validation_failed`, `details.field = 'until'` (`details.received` carries the raw value).
- **Response key names (verbatim)**: `{ "assignment": { …those eleven keys above…, "reused": true|false } }`.
  `reused` **is not a fact the database hands over, it is an inferred display value**: `reused = res.rowCount === 1 && row.created_at < at` (`macros.js:612`).
  the first half is **always true and carries no information** —— `rowCount` for a fresh insert and for `ON CONFLICT (template_id, user_id, session_id, cwd) DO UPDATE SET enabled, until, cwd`
  **both branches return 1** (PG's `INSERT … ON CONFLICT DO UPDATE … RETURNING` command tag is `INSERT 0 1` on both branches; this ticket [measured] it with a direct query on PG 16).
  The criterion therefore reduces in practice to "the row's `created_at` is **earlier than** the `at` of this request", and those two moments come from **two clocks**: `created_at` is the DB-side
  `DEFAULT now()` (`deploy/migrations/0035-macro-platform.sql:72`) and `at` is the application-side `toInstant('now', new Date())` (`macros.js:601`)
  ⇒ **clock skew can mislabel in either direction**: the DB slower than the application ⇒ a freshly inserted new row is labelled `reused: true`; the DB faster than the application and two requests close enough ⇒
  a genuine reuse is labelled `false`. Do not treat it as a reliable signal of "whether this call actually created a new row".
- **Idempotent**: **yes** (by way of the unique subscription key `UNIQUE NULLS NOT DISTINCT (template_id, user_id, session_id, cwd)`). ⚠ the semantics are "overwrite", not "stay unchanged":
  if this request gives no `until` it is written as `null`; if it gives one, the deadline moves.
- **Side effects**: one INSERT or UPDATE row on `macro_assignments`; after writing, one more own-scope expiry close-out runs.
- **Not covered**: `templateId` is only checked as "non-empty string"; there is **no UUID shape validation** and the string goes straight into the uuid column. Whether a non-UUID string actually lands at `500 internal`
  or at `404 not_found` was **not [measured]** in this ticket, so nothing is hard-coded.

#### 4.24.4 Unsubscribe: `/api/macro-assignments/:id`

- **Who may call**: the owner (a `userId` that does not match the subscription row is treated as nonexistent). `:id` is the subscription row's id; the path parameter only goes through `decodeUuid`
  = `decodeURIComponent` + lowercasing (a UUID is case-equivalent, so uppercase is accepted too).
- **Request shape**: no body, **and the JSON body is not read** (this one does not pass through §1.5's `Content-Type` gate).
- **Response key names (verbatim, the two branches have different shapes)**:
  - the subscription **has** an execution ledger (there are entries in `macro_runs`) ⇒ `{ "mode": "disabled", "macroRuns": <count>, "assignment": { …eleven keys… } }`;
  - the subscription has **no** execution ledger ⇒ `{ "mode": "deleted", "macroRuns": 0 }` —— **there is no `assignment` key**.
  History is not wiped as a side effect of "I do not want it to run any more", so when there is a ledger the row is only disabled, never deleted.
- **Error codes**: `404 not_found` (`details.assignmentId`; a non-owner and a nonexistent row get the same code); `401 unauthorized`.
  ⚠ but "any old string ends up at 404" **does not hold**: `:id` only goes through `decodeUuid` = `decodeURIComponent` + lowercasing, its **shape is not validated**
  (`http.js:1169-1171`), with three different landing points:
  ① the **shape is a valid UUID** but the row does not exist or is not yours ⇒ the same `404 not_found`;
  ② a string whose shape is **not** a valid UUID (e.g. `not-a-uuid`) goes into SQL unchanged and is compared against the `uuid` column (`macros.js:625`) ⇒ PG reports
  `22P02 invalid_text_representation` (`invalid input syntax for type uuid`; this ticket [measured] it with a direct query on PG 16 against `macro_assignments.id`
  direct query) ⇒ it is not any mapped error class ⇒ the top level lands at **`500 internal`** (`http.js:1155`), **not 404**
  (the PG-side `22P02` is [measured]; "lands at HTTP 500" is inferred from reading `http.js:1155`, the end-to-end path is not [measured]);
  ③ the path contains an **invalid percent escape** (e.g. `%zz`) ⇒ `decodeURIComponent` itself throws a `URIError` (this ticket [measured] it with node), and `URIError`
  is in none of the top-level mapping branches ⇒ it likewise lands at **`500 internal`** (the HTTP end-to-end path is not [measured]).
- **Idempotent**: branch by branch —— on the disable branch a repeated call still returns `200` with `mode: "disabled"`; on the physical-delete branch the second call gets a `404` (the row is already gone).
- **Side effects**: `SELECT … FOR UPDATE` inside a transaction, then `UPDATE … enabled = false` **or** `DELETE`. The whole thing sits in one transaction (rolled back on failure).

#### 4.24.5 Notification list: `/api/notifications`

- **Request shape (query, all three optional)**:
  - `unreadOnly` —— only the strings `true` or `1` count as true, **everything else is false** (`TRUE` / `yes` included); when true, only unread rows are scanned.
  - `limit` —— not a finite number or `< 1` ⇒ default `50`; `> 100` is floored and then clamped to `100`.
  - `cursor` —— the `nextCursor` of the previous response, passed back verbatim.
- **Response key names (verbatim)**: `{ "items": [ … ], "nextCursor": "<opaque>" | null }`. Each item:
  `id`, `severity`, `title`, `body`, `read_at` (`null` while unread), `created_at`;
  `title_key` / `title_params`, which **may appear** (§4.23: **with no value the key itself does not appear**, no `null` shell is handed out).
  `severity` takes the values `info` / `error` (the write side derives it from "recipient × success-or-failure", not from the action type).
- **Sorting / pagination**: a keyset over `ORDER BY created_at DESC, id DESC` (row-value comparison `(created_at, id) < (…)`),
  the cursor is `base64url(JSON({t, i}))`; at the end ⇒ `nextCursor` is `null`. The implementation internally fetches one extra row to decide "is there any more", and that row is not leaked.
- **Error codes**: `401 unauthorized`; an invalid cursor ⇒ `400 validation_failed`, but **`details.field` has two values** (this ticket called
  `decodeNotificationCursor` directly with seven kinds of input, each one [measured]):
  - `details.field = 'cursor'` —— the `cursor` yields no JSON (`notifications.js:65-68`), or `i` is absent / not a string, or `t` is **absent / is `null`**
    (`toInstant` returns `null` for `null`/`undefined` instead of throwing, `macros.js:193` ⇒ it falls back to `notifications.js:70-72`);
  - `details.field = 'cursor.t'` —— `t` **was given but is not a valid moment** (e.g. `"nonsense"`) ⇒ `toInstant('cursor.t', …)` throws on the spot
    (`macros.js:192-197`), and it additionally carries `details.received` (the raw value).
  A caller that branches on `details.field` has to be prepared for both values; an unclassified exception ⇒ `500 internal` (§1.2, `http.js:1155`).
- **Side effects**: zero (one `SELECT`).
- **Registration order (affects availability, is not a contract)**: `/api/notifications/unread-count` is registered before `…/:id/read`
  (the comment in `http.js` spells out that the static segment of the same namespace has to be registered first).

#### 4.24.6 Unread count: `/api/notifications/unread-count`

- **Request shape**: **no parameters** (whatever query is given is not read).
- **Response key names (verbatim)**: `{ "count": <integer> }` —— there is only this one key. The predicate is `read_at IS NULL`,
  and it is **the very same predicate** that "mark as read" uses (consistency rests on the shared source, nothing is recomputed separately).
- **Error codes**: `401 unauthorized` (the **only** business error this chain returns deliberately); an unclassified exception ⇒ `500 internal` (§1.2, `http.js:1155`,
  no new code invented).
- **Side effects**: zero (`COUNT(*)`).
- **Front-end fact**: when the read does not come off, the front-end **keeps the previous number** (stale rather than wrong), so a lagging badge does not mean the backend has no count.

#### 4.24.7 Mark as read: `/api/notifications/:id/read`

- **Who may call**: the owner. `:id` is the notification id —— **a 32-character hex short string, not a UUID**; the path parameter only gets `decodeURIComponent` + lowercasing,
  **no shape validation** (`http.js:1653`). ⇒ "any string gets no 400, only a 404" **holds only for strings that can be decoded**: the `id` column is
  `VARCHAR(32)` (`deploy/migrations/0037-notifications-and-origin.sql:26`) and not `uuid`, so any decodable string (an over-long string,
  a non-hex string included) merely fails to match in SQL ⇒ it reaches the "no such row" `404` (this ticket confirmed by a direct query on PG 16 that this kind of comparison **does not raise**);
  but an **invalid percent escape** (e.g. `%zz`) makes `decodeURIComponent` throw a `URIError` (this ticket [measured] it with node) ⇒ the top level gives **`500 internal`**
  (`http.js:1155`; the throwing half is [measured], the HTTP end-to-end path is not [measured]) —— such a request **gets neither 404 nor 400**.
  The two faces with a uuid column (§4.24.4's `:id`, the `templateId` in §4.24.3's body) have one more landing point: an ill-shaped UUID string entering a `uuid` column
  comparison ⇒ PG `22P02` ⇒ inferred as `500` via `http.js:1155` (end-to-end not [measured]); item by item in §4.24.4.
- **Request shape**: **the request body is not read** (this one does not pass through §1.5's `Content-Type` gate, and whatever body is sent changes no result;
  the front-end sends `body: '{}'`). There is also **no** `Idempotency-Key` ledger here (see §1.4 for the ledger's writers: the sessions messages endpoint plus the agent API create/messages endpoints; this notification-read endpoint does not use the ledger).
- **Response key names (verbatim)**: `{ "notification": { …same shape as an item of §4.24.5… } }`.
- **Idempotent**: **yes, and idempotent by nature** (no ledger involved) —— clicking one that is already read returns the **existing** `read_at`,
  the moment is not refreshed and nothing is raised ("read" is an event, not a duration).
- **Error codes**: `404 not_found` (`details.notificationId`; a nonexistent row and a non-owner get the same code); `401 unauthorized`.
- **Side effects**: first time ⇒ `UPDATE notifications SET read_at = <the moment written by the application side>` (there is no `DEFAULT CURRENT_TIMESTAMP` on the DDL side, the moment is carried by the application);
  second time ⇒ that `UPDATE` matches 0 rows and a single `SELECT` read-back is done instead, **no further write**.
- **Front-end fact**: the badge number is decremented locally by the front-end (the response carries no count), so a read happening concurrently elsewhere is not reflected in the badge at once; it converges on the next `unread-count` pull.

#### 4.24.8 The exhaustive account of the endpoints registered on this face (an honest boundary)

The macro / notification endpoints are **all on the register now**: the seven of the user face (§4.24.1–§4.24.7), the three session-level subscription reads/writes and the two execution-ledger ones
(§4.24.9–§4.24.10, #526 / #614), the four admin-console template ones and the three ledger-flow ones (§4.24.11–§4.24.12, #613). This ticket (#777 A1)
completed those last twelve and deleted the twelve matching rows from the exemption table.
One boundary still has to be said out loud: the registration goes only as far as **the endpoint contract shape** (method / authentication / parameters / response keys / error codes / side effects);
the **semantics** of each macro (when it triggers, how the gates are ordered, how the verdicts are normalised) live in the macro-platform design chapter under `docs/design/` and in
`portal/shared/macro-kinds.js`; this document does not keep a copy of them (a copy would drift).

#### 4.24.9 Session-level subscription read/write: `/api/sessions/:id/macro-assignments[/:assignmentId]`

The three (`GET` / `PUT` / `DELETE .../:assignmentId`) are matched at `http.js:1668-1689`, **all of them run `requireSession` first**,
then enter `macro-routes.js`; the ownership gate is `fetchSession(pool, sessionId, userId)` (`macro-routes.js:126`, `:133`, `:146`).

- **The real wording of the ownership gate** (`sessions.js:179-204`, shared by four endpoints, do not read it as merely "a non-owner gets 404"): the `:id` in the path first passes
  `decodeUuid` (`decodeURIComponent` + lowercasing, `http.js:1177`), **no shape validation**; a shape that is not a UUID ⇒ `404 not_found` (`sessions.js:183-185`);
  the row does not exist, `user_id` does not match the caller, or the session has `status !== 'active'` (**an archived one counts as nonexistent too**) ⇒ the same `404 not_found`.
  There is **no `403`** on this chain, and no existence is leaked.
- **`GET` response key names (verbatim)**: `{ "items": [ …subscription snapshots… ] }`, each entry being byte-for-byte the **eleven keys** of §4.24.2
  (`toAssignmentSnapshot`, `macros.js:233-250`). There are only two differences from the session face: ① **no filtering by template `scope`**
  (§4.24.2 keeps only `scope='user'`, here every subscription of that session is returned); ② `session_id` carries a value (exactly the session from the path).
  `ORDER BY created_at, id LIMIT 500` (`macros.js:563-566`) ⇒ **no cursor and no `limit` parameter**, beyond 500 rows it truncates silently.
- **The `GET` side effect** is the same function as §4.24.2's, with the same predicate that **carries only `user_id`** (`applyExpiredAssignments`,
  `macros.js:515-522`, call site `macros.js:554`) ⇒ this read closes out **all of the caller's** expired subscriptions (those of other sessions included),
  not just this session's. It is not purely read-only.
- **`PUT` request shape**: JSON body `{ templateId, until? }`. ⚠ the two differences from §4.24.3: **there is no `cwd`**
  (this endpoint never reads `body.cwd` at all, the stored value is always `NULL`, `macro-routes.js:141`), and there is also **no** §1.5 `Content-Type` gate
  (only `readJsonBody` is called, `http.js:1676`) ⇒ over the size limit `413 payload_too_large`, invalid JSON `400 validation_failed`,
  an empty body treated as `{}` (⇒ `details.field='templateId'`).
- **`PUT` validation order**: `templateId` is a non-empty string (otherwise `400`, `details.field='templateId'`, `macro-routes.js:135-137`)
  → the template exists and is not soft-deleted (`404`, `details.templateId`) → the template has `audience='admin'` ⇒ `403 forbidden` (`isAdmin` is always falsy, `macros.js:584-586`)
  → a template with `scope='user'` cannot be subscribed from the session entry ⇒ `400`, `details.field='sessionId'` (`macros.js:592-595`)
  → the template has `enabled=false` ⇒ `409 conflict` (`details.templateId`, `macros.js:596-598`) → `until` is not a valid moment ⇒ `400`, `details.field='until'` + `details.received`.
- **`PUT` response / idempotency**: `{ "assignment": { …eleven keys…, "reused": true|false } }`, and the inference wording behind `reused` is the very one of §4.24.3
  (`macros.js:612`, two clocks, do not treat it as a reliable signal of "was a new row created"). Idempotency rests on the unique subscription key
  `UNIQUE NULLS NOT DISTINCT (template_id, user_id, session_id, cwd)`; the semantics are **overwrite** (no `until` given writes it as `null`).
- **`DELETE .../:assignmentId`**: it first passes the **session** ownership gate, but the cancellation itself is decided only by `assignmentId` + the **caller's own** `user_id`
  (`unassignTemplate` does not compare `session_id`, `macros.js:621-650`) ⇒ taking session A's path to cancel one's own subscription on session B
  **is not refused** (the session in the path is just a preliminary "is this session yours" gate). The two response branches are byte-for-byte those of §4.24.4
  (ledger present `{mode:"disabled", macroRuns, assignment}` / no ledger `{mode:"deleted", macroRuns:0}`, no `assignment` key).
- **Error-code summary**: `401` / `404` / `400 validation_failed` / `403 forbidden` / `409 conflict`, zero new codes;
  an unclassified exception at the top level ⇒ `500 internal` (§1.2, `http.js:1155`). `details.assignmentId` is carried out by `unassignTemplate`'s 404.

#### 4.24.10 The macro execution ledger (read-only): `/api/sessions/:id/macro-runs` and `/api/macro-runs`

The two share one shape (`http.js:1690-1698` session-level, `http.js:1700-1705` user-level, #614). **`GET` only** (other methods fall through
to the later branches ⇒ end up at `404 not_found`). Authentication: `requireSession`, and the session-level one additionally passes the `fetchSession` ownership gate
(`macro-routes.js:156`); the user-level one **binds no session**, ownership = `macro_assignments.user_id = current user`.

- **query (all four optional, the two shapes take exactly the same formal parameters)**: `criterion` (an enum, invalid ⇒ `400 validation_failed`,
  `details.field='criterion'` + `details.allowed`/`received`), `verdict` (an enum, same as above with `details.field='verdict'`),
  `cursor` (the previous `nextCursor` passed back verbatim; unparseable or an ill-fitting shape ⇒ `400`, `details.field='cursor'`, `macros.js:806-819`),
  `limit` (not a finite number or `<1` ⇒ `50`; `>100` clamped to `100`; `macro-routes.js:32-40` runs one more pass of the same-wording `normalizeNotificationsLimit`).
  The **single source of truth** of the enums is `portal/shared/macro-kinds.js`: `criterion` has the five values `terminal` / `silent` / `tick` / `mechanical` / `semantic`
  (`:102`), `verdict` the five values `pass` / `red` / `no-op-claim` / `needs-human` / `unclassified` (`:112`) ——
  this document lists no second enum table; a change edits only that file.
- **Response key names (verbatim)**: `{ "items": [ … ], "nextCursor": "<opaque>" | null }`. Each item is what `toMacroRunSnapshot`
  (`macros.js:252-275`) returns, with **column name = key name**, nineteen keys: `id`, `assignment_id`, `anchor`, `bucket`, `status`, `criterion`,
  `verdict`, `verdict_raw`, `reason`, `remediation_text`, `skipped_reason`, `started_at`, `finished_at`,
  `child_session_id`, `child_run_id`, `depth`, `parent_macro_run_id`, `snapshot_id`, `worktree_path` (a missing value yields `null`, it is not a missing key).
- **Same parameters, different response surface (the only difference)**: `GET /api/macro-runs` **strips three more keys** on the way out,
  `snapshot_id` / `worktree_path` / `verdict_raw` (`macro-routes.js:236-240`) ⇒ the user-level one is **sixteen keys**;
  the session level **strips nothing** (those three keys are handed to the front-end's normalisation layer to drop). So "the session level has three keys fewer" is wrong —— it is the other way round.
- **Sorting / pagination**: a keyset over `ORDER BY r.started_at DESC, r.id DESC` (row-value comparison `(started_at, id) < (…)`),
  the cursor is `base64url(JSON({t, i}))` (`macros.js:800-804`); at the end ⇒ `nextCursor: null`. The implementation internally fetches one extra row to decide "is there any more", and that row is not leaked.
  ⚠ the cursor key name is `nextCursor`, **not** the `next_cursor` of §1.3's general rule (the same divergence as §4.24.5, this ticket changes no code).
- **Side effects**: zero (one `SELECT … JOIN macro_assignments`). **Idempotency** holds by nature (read-only).
- **Error codes**: `401` / `404` (on the session level, a non-owner, a nonexistent session and an archived one share one code) / `400 validation_failed`; unclassified ⇒ `500 internal`.

#### 4.24.11 The admin console's template face: `/api/admin/macro-templates[/:id]`

The four are matched at `http.js:1939-1957`; **authentication is the one uniform `requireAdmin` at the `handleAdminApi` entry** (`http.js:1913`):
anyone who is not `role='admin'` ⇒ **`403 forbidden`** (`http.js:1807-1810`, ⚠ not #736's `insufficient_role`, which covers only
`/api/admin/users/:login/tokens`); not logged in ⇒ `401`. The edge face adds one more layer: `/api/admin/*` can only be hit from the **admin console entry**,
and from the user entry what you get is Traefik's `404` (the #450 wording at the end of §0.1). `created_by` is taken from the administrator id in the session (`http.js:1945`).

- **`GET`**: the query reads `includeDeleted` (only the strings `true`/`1` count as true, `macro-routes.js:43-45`) ⇒ by default soft-deleted rows are **excluded**,
  plus the shared page-number parameters `page` / `page_size` (§1.3, #1213): `page` starts at 1 (illegal ⇒ 1), `page_size` defaults to 10 and is capped at 100.
  The response is `{ "items": [ … ], "pagination": { "page": n, "page_size": n, "total": n, "total_pages": n } }`, each item being the template snapshot's **eleven keys** (`id`, `kind`, `name`, `params`, `audience`, `scope`,
  `enabled`, `created_by`, `created_at`, `updated_at`, `deleted_at`, `macros.js:215-230`) **plus one more field, `subscriberCount`**
  (`macro-routes.js:271-274`). ⚠ the wording of `subscriberCount` is **it counts only subscriptions with `enabled = true`** (`macros.js:540-548`):
  "people who already unsubscribed" are not counted —— disabling does not affect them. The count lands on `0`, never `undefined` (that distinguishes "nobody subscribed" from "the backend sent nothing").
  `total` is the `COUNT(*)` with the **same WHERE** as the list query; the stable total order is `ORDER BY kind, name, id`; an out-of-range page ⇒ empty `items` + the real metadata.
  (The old internal `LIMIT 200` cap with no cursor is retired; the user-facing `GET /api/macro-templates`, §4.24.1, is unchanged.)
- **`POST`** creates a template: body `{ kind, name, params?, audience?, scope, enabled? }`.
  It **returns `200`** (`http.js:1945`, **not `201`**), shape `{ "template": { …eleven keys… } }`. Validation order (`macros.js:323-347`):
  ① `kind` ∈ {`run-notify`,`run-silence-alert`,`run-review`,`scheduled-task`} (`macro-kinds.js:17`), otherwise `400`, `details.field='kind'`;
  ② `name` is non-empty and **≤ 40 characters** (chapter `07`: the text that has to stay visible in the dropdown), otherwise `400`, `details.field='name'`;
  ③ `audience` ∈ {`all`,`admin`}, **default `all`** (an invalid value given ⇒ `400`, `details.field='audience'`);
  ④ `scope` ∈ {`session`,`user`} **required**, and it must equal that `kind`'s fixed pairing (`macro-kinds.js:28-33`) ——
  a free combination ⇒ `400`, `details.field='scope'`; ⑤ `params` goes through that `kind`'s schema **shape** validation, and the server fills in `default`
  (#625: the value returned after the fill-in is what gets stored, the function is not merely called once), invalid ⇒ `400`, `details` carries the field name; ⑥ `enabled` is normalised by `=== true` (default true).
  Unique constraint: none (two templates may share a name).
- **`PATCH /:id`** edits a template: whitelist `{name, params, audience, enabled}`. ⚠ **a `kind` / `scope` appearing in the body is a `400`**
  (`macro-routes.js:291-295`, `details.field='kind'|'scope'`) —— silently dropping it would make the front-end believe the value was changed when it was not.
  Not one whitelist key present ⇒ `400 validation_failed`, `details.patch` (`macros.js:380`).
  `params` is revalidated against the **existing `kind`** (`macros.js:369`). The template does not exist or is already soft-deleted ⇒ `404`, `details.templateId`.
  The response is `{ "template": { …eleven keys… } }`, and `updated_at` is written as an application-side moment (`macros.js:381-386`).
- **`DELETE /:id`** deletes a template (**three branches**, the decision and the deletion share one transaction plus the row lock `FOR UPDATE`, `macros.js:448-504`):
  the response shape varies by branch —— ① zero references ⇒ `{"mode":"deleted","assignmentsRemoved":0,"notifications":0,"macroRuns":0}`;
  ② only subscriptions, no execution ledger and no notifications ⇒ physical delete plus cascaded deletion of the subscriptions ⇒ `{"mode":"deleted_with_assignments","assignmentsRemoved":<n>,"notifications":0,"macroRuns":0}`;
  ③ there are `macro_runs` **or** `notifications` ⇒ **only a soft delete is allowed** ⇒ `{"mode":"soft","assignmentsRemoved":0,"notifications":<n>,"macroRuns":<n>,"template":{…}}`.
  Deleting one that is already soft-deleted ⇒ still `200` with `{"mode":"soft","alreadyDeleted":true,…}` (idempotent by nature). The template does not exist ⇒ `404`, `details.templateId`.
  Why the presence of a ledger forbids a physical delete: the execution ledger and the notifications already emitted are **accomplished facts**, and once the definition is erased nobody can explain them.
  ⚠ notification references are counted **indirectly** (`notifications.macro_run_id → macro_runs.assignment_id → macro_assignments.template_id`,
  `macros.js:414-425`): the table having no direct template column is still not the same as "zero references".

#### 4.24.12 The admin console's execution ledger: `/api/admin/macro-runs`, `/summary`, `/:id`

All three are `GET` and all pass the entry's `requireAdmin` (same as §4.24.11). The matching order is part of the contract:
`/macro-runs/summary` has to be registered **before** `/macro-runs/:id` (`http.js:1960` vs `:1963`), otherwise the literal `summary`
is swallowed as a run id ⇒ it turns into a `404`.

- **Shared filters** (the list and the summary use **one and the same** WHERE, `macro-routes.js:308-325` —— that is exactly what makes the summary "follow the filters",
  and two separately written copies will drift sooner or later): `templateId`, `status` (the enum `pending`/`running`/`done`/`skipped`/`failed`/`superseded`,
  `macro-kinds.js:90`), `verdict` (five values, as above), `userId`, `from` / `to` (ISO moments, invalid ⇒ `400`,
  `details.field='from'|'to'`, `macro-routes.js:48-55`). An invalid enum always yields `400 validation_failed` +
  `details.field` / `details.allowed` / `details.received`.
- **`GET /api/admin/macro-runs`**: additionally reads `page` / `page_size` (**page-number pagination, #1213 §1.3**: `page` starts at 1, illegal ⇒ 1;
  `page_size` defaults to 10, capped at 100, illegal ⇒ 10).
  The response is `{ "items": [ … ], "pagination": { "page": n, "page_size": n, "total": n, "total_pages": n } }`
  (`total` = the `COUNT(*)` with the same WHERE; an out-of-range page ⇒ empty `items` + the real metadata), over the stable total order
  `ORDER BY r.started_at DESC, r.id DESC`, `OFFSET = (page - 1) * page_size`.
  Each item is the **twelve-key whitelist** (`toAdminRunItem`, `macro-routes.js:339-356`): `id`, `startedAt`, `templateId`,
  `templateName`, `userId`, `userName`, `anchor`, `criterion`, `status`, `verdict`, `durationMs`, `usage`.
  ⚠ three hard wordings: ① **no `sessionId` / `childSessionId`** (whitelist mapping, the decision-maker 2026-11-15);
  ② `durationMs` is a **derived value** (`finished_at - started_at`, the ledger has no such column, unfinished ⇒ `null`, a negative is clamped to `0`);
  ③ `usage` is **always `null`** —— `macro_runs` has no token-accounting column yet, and letting `0` stand in for "cost nothing" is a bookkeeping lie.
  The key names are **camelCase** (**not the same shape** as §4.24.10's column-name shape; do not mix the two DTOs).
- **`GET /api/admin/macro-runs/:id`**: the response is `{ "run": { …the same twelve keys… } }`, nothing found ⇒ `404 not_found`,
  `details.runId` (`macro-routes.js:383-393`). No parameter surface (`cursor`/`limit` are not read even when written).
- **`GET /api/admin/macro-runs/summary`**: the response key by key `{ "triggered": n, "done": n, "skipped": n, "failed": n,
  "byVerdict": { "pass": n, "red": n, "no-op-claim": n, "needs-human": n, "unclassified": n }, "usage": null }`.
  ⚠ **the denominator of `byVerdict` is `done` (those that carry a verdict), not `triggered`**: every bucket is a `COUNT(*) FILTER (WHERE verdict = '…')`,
  the `verdict` of `skipped` / `failed` is `NULL` ⇒ it matches into no bucket ⇒ "the sum of the buckets == `done`" holds on its own
  (`macro-routes.js:403-433`). Writing the `unclassified` bucket as `verdict IS NULL` would pull skipped/failed into the denominator ——
  this is the semantics on this face most easily "optimised away" as a side improvement. **No pagination, no `limit`** (a single aggregation), and `usage` is likewise always `null`.
- **Side effects**: zero for all three (a `SELECT` / one aggregation).

### 4.25 Admin console audit-log reads (`GET /api/admin/audit`, issue #964)

`audit_log` has always been written to (admin / git-credential / the MCP platform); this surface is its **read-only read surface**:
one `SELECT`, zero writes, zero audit; authorization is the same as the rest of `/api/admin/*` (non-admin `403`, no session `401`).

- **Page-number pagination (#1213 §1.3)**: `page` starts at 1 (illegal ⇒ 1) and `page_size` defaults to 10 with a cap of 100 (illegal ⇒ 10);
  the stable total order is `ORDER BY a.id DESC`, `OFFSET = (page - 1) * page_size`. `total` is the `COUNT(*)` with **the same WHERE** as the list query
  (the same filters: `action`/`actor`/`target`/`from`/`to`). The old keyset `before` cursor is retired.
- **`action`**: **prefix** matching; the wildcard `%` is passed only as a **parameter value** (`LIKE $n`) and is never concatenated into the SQL text (injection prevention).
- **`actor`**: the table stores `actor_id` (uuid) —— pass a uuid ⇒ compared against `actor_id` directly; otherwise resolved via `users.login` (`LEFT JOIN users`).
- **`from` / `to`** (issue #946 ④): filtered over a **closed interval** on `ts` (`ts >= from` ∧ `ts <= to`). A value may be ISO 8601
  or any instant `new Date()` can parse; **an invalid value ⇒ silently ignored** (same as the other parameters on this surface, no 400); `from > to` ⇒ empty result, no error.
  `audit_log.ts` has `audit_log_ts_idx`. ⚠ The boundaries are **exact instants**: the frontend selects at minute granularity ⇒ to include the whole minute of `12:00`, `to` must be set to `12:01`.
- **`format=csv`** (§4.25a) ignores the page parameters and keeps exporting the whole current filter (cap `AUDIT_EXPORT_MAX`, over the cap carries `X-Audit-Truncated: 1`).
- **Response**: `{ items: [{ id, at, actor, action, target, details }], pagination: { page, page_size, total, total_pages } }`.
  `at` is `ts` formatted as ISO; `actor` prefers a resolvable `login`, otherwise falls back to `actor_id`, otherwise `null`;
  `details` is **passed through as-is** (the shape is not changed). An out-of-range page ⇒ empty `items` + the real metadata (no 404, no error).

**Write-side conventions (the frontend must not add values back into `details` when displaying)**: the hub-call entry records only shape (`fde`/`slug`/`tool`/`outcome`/`durationMs`,
**not** `args` or the result body); the MCP-credential entry has only `{ slot, set }` (**never** a plaintext value). This constraint is
pinned by source-level assertions in `portal/test/audit-view-964.test.js`.

#### 4.25a Slice B increment (#986: `target` filter + `format=csv` export + `actions` projection)

On §4.25's read surface this is **additions only, no changes** (existing parameter semantics are untouched, word for word):

- **`target`** (new): **prefix** matching, under **the same escaping rule** as `action` —— `
  %` and `_` are escaped first and then `%` is appended; in SQL only `a.target LIKE $n ESCAPE '\\'` is written (`%`/`_` are only parameter values,
  never concatenated into the SQL text). Read surface: **empty values are ignored** (no 400); **any non-empty value is taken as a prefix, with no format validation** (there is no
  concept of an "invalid `target`": any non-empty string is a valid prefix, and if nothing matches an empty set is returned).
  **Indexes**: the live deployment only has `audit_log_ts_idx` and `audit_log_actor_idx` (`docs/data/schema.sql:481-482`);
  `audit_log_target_ts_idx` is a migration added only in **Slice C** (plan: `docs/design/admin-audit.md` §7) —— until then
  `target LIKE` does a **full table scan**, acceptable at the current scale of ~4 thousand rows (this is not an optimisation that has landed; do not promise the index as if it existed).
- **`format=csv`** (new): exports the results of the **current filter** (no pagination: `page` / `page_size` are not read on the CSV path, cap `AUDIT_EXPORT_MAX` as before).
  - Cap constant `AUDIT_EXPORT_MAX = 10000` rows; **truncated when over the cap**, announced by the response header **`X-Audit-Truncated: 1`** (not silent);
    when the cap is not exceeded the header is absent.
  - `Content-Type: text/csv; charset=utf-8`; `Content-Disposition: attachment; filename="audit-<YYYYMMDD-HHmmss>.csv"`
    (the time is taken in **UTC+8**).
  - **Columns fixed**: `id,ts,actor,action,target,details` (row separator CRLF); `details` is `JSON.stringify`-ed first and then escaped per **RFC4180**
    escaping (containing `,` `"` CR LF ⇒ wrapped in double quotes, inner `"` doubled).
  - **CSV formula-injection prevention**: after a cell **skips leading whitespace / control characters**, if its first non-whitespace character ∈ `=` `+` `-` `@` ⇒ a leading `'` is prepended to suppress it
    (everything exported is **other people's** rows; you cannot bet that none of their target/actor starts with one of these characters). Why leading whitespace must be skipped:
    the first character of `" =1+1"` is a space, so looking only at the first character would not add `'`, yet Excel / Google Sheets / LibreOffice
    **ignore leading whitespace** on import before judging whether it is a formula ⇒ it gets executed anyway. A cell of pure whitespace / pure control characters does not count as a formula (it is not falsely hit); `" -2"` is
    **deliberately over-cautious** —— better one extra quote than one missed formula.
  - **The export itself writes one audit entry** `admin.audit_exported` (`actor_id` = the exporter, `details = { rows, truncated, filter:
    { action, actor, target, from, to } }`) —— exporting means "carrying away other people's private-domain operation records", so it must be booked; best-effort,
    a failed audit write **does not** turn an already-generated download into a 500. `filter` records the filters that **actually took effect** (one-to-one with the SQL `WHERE`):
    empty values and invalid `from`/`to` are always `null` (if they did not take part in filtering they are not recorded; invalid input must not be booked as "having filtered"), and the end that did take effect
    is recorded as normalised ISO; `actor`/`target` have the control characters `[\u0000-\u001f\u007f]` stripped and are truncated to 256 before booking (same rule as
    `auditLogin` in `portal/src/login-audit.js`; **this only affects the booked text**, the values that go into SQL are still the originals).
- **`GET /api/admin/audit/actions`** (new): returns the read-only projection of every action in the registry (`AUDIT_ACTIONS` in
  `portal/shared/audit-actions.js`) as `[{ action, labelKey, severity, fields }]` (the response root is the array itself), for the frontend's action dropdown and
  the `fields` rendering of the `details` column. **Read-only, zero audit** (fired on every mount, same rule as `GET /api/admin/prompts`);
  authorization is the same as the rest of `/api/admin/*` (non-admin `403`, no session `401`). The frontend uses `labelKey` to translate action names,
  and actions missing from the map (historical rows / new actions) fall back to showing the original action name; no error, no row swallowed.

Rules and tests: `portal/test/audit-view-964.test.js` (group ⑧: target prefix / escaping, CSV response headers / columns / formula-injection prevention (incl. the **leading-whitespace**
bypass and pure-whitespace non-false-positives) / RFC4180 (round-trip verified with a **quote-aware** parser, not split on CRLF) / truncation (10001 rows truncated + the boundary of **exactly 10000 rows**
not being truncated) / export booking (`filter` records only effective values, invalid `from` ⇒ `null`, actor/target control characters stripped and truncated to 256),
and the full `/actions` projection with zero audit); the two interleaving cases that discard stale requests / stale cursors inside the frontend's debounce window are in
`portal/frontend/src/views/AdminAuditView.spec.ts`.

## 5. SSE event stream (`GET /api/sessions/:id/events`)

### 5.1 Transport semantics

- **SSE rather than WebSocket** (spec §10.2): events are one-way, input goes through `POST .../messages`.
- **Events land in the DB first; portal reads them from the DB and streams them out** (spec §10.2 / D7): a portal restart does not kill a running run; `seq` is allocated by the host inside the persisting transaction, **atomically +1 per event** (`UPDATE chat_sessions SET last_seq = last_seq + 1 ... RETURNING`, with `UNIQUE(session_id, seq)` as backstop), **strictly monotonically increasing within each session, no gaps** —— there is no case of "concurrent persistence producing legitimate gaps" (runner §7.3).
  (⚠ This sentence was written before #502: the "**no gaps**" half is voided, skipped numbers are legal from #502 on, the rule is in the implementation note immediately below and
  `docs/data/model.md` §1.12; the two halves "strictly monotonically increasing" and "not gaps caused by concurrency" still hold.)
  > **Implementation note (issue #502, the sequel to the #25 ruling)**: **"no gaps" stops holding entirely from this ticket on** —— ① the stream-tier fragments
  > (`assistant_delta` / `reasoning_delta` / `tool_call_delta`) **are not allocated a `seq`** (forwarded only, see those three rows in the §5.3 table),
  > ② the U3 write loop dropped the "`SELECT` first to look for duplicates" pre-check, so a duplicate delivery burns a `seq` first and is then dropped by `ON CONFLICT DO NOTHING`.
  > The conclusion for clients is unchanged but stronger: **a skipped number is not a lost event**, `chat_sessions.last_seq` is still monotonic and `UNIQUE(session_id, seq)` still backstops it.
  > The wording of the #25 passage about "gaps" is kept in the original text, but **its sentence "no gaps holds only for the `messages ∪ run_events`
  > combined sequence" is also voided from this ticket on**: after D-8 dropped the per-event `SELECT 1` pre-query, a duplicate delivery **burns a `seq` first**
  > and is then dropped by `ON CONFLICT DO NOTHING`, and that number **lands no row in either `messages` or `run_events`**
  > ⇒ **the combined sequence has gaps too** (basis: the U3 write loop in `portal/src/internal.js` and
  > the "seq is allowed to skip numbers" case in `portal/test/internal-delta-not-persisted.test.js`).
  > The rule converges to one sentence: **`seq` only guarantees monotonicity** (it is a replay cursor, not a gap-free sequence number), `UNIQUE(session_id, seq)` still backstops it.
  > **Resend no longer depends on the DB alone, but still looks only at memory (form M)**: on reconnect after a disconnect, the part of the
  > **current round** text that "has already been streamed out but by definition is never persisted" is filled in by portal's **in-process accumulator** (`portal/src/run-partial-buffer.js`).
  > **There is no DB fallback** (the pre-#502 layer that "fell back to the `partial_output` row in the database" was deleted together with that kind of row):
  > the text of a completed round is `round_end.final_text`, and that half-round's is `run_end.payload.partial_text`, both of which are in
  > the **historical projection** of §4.4a-1; the resend path is responsible only for **the round that is still streaming**, and reaching into the database to assemble a "looks like streaming" text
  > would be passing off a completed round's final draft as an unfinalised one. **Not in memory ⇒ not a single frame is sent** (no empty frame is sent to clear the bubble either).
  > **There are also no placeholder frames**: placeholders of the `source:'none'` kind now appear only in the historical projection (§4.4a-1 criterion 3).
  > The resend order is still **"finalised events from the database → unfinalised snapshot"**, and snapshot frames **carry no `id:`** (fragments have no seq coordinate system,
  > putting it into `Last-Event-ID` would mean the next reconnect uses a seq that does not exist as its cursor).
  > **Form M removed the `uptoSeq` gate**: fragments are not persisted ⇒ they have no seq, while `Last-Event-ID` is a seq ⇒ comparing two coordinate systems head-on,
  > winning the comparison means a missed send (a stretch of text not yet finished is missing, a refresh brings it back), losing it means a re-send (overwriting the existing text a second time). The replacement criterion is
  > **both ends facing the same fact**: a snapshot frame carries `roundSeq` = the seq of the server's `round_start` for that round (the fact row, which has a seq anyway),
  > the frontend records the seq of the current round of that run **as observed by itself**, and **only when both match (run + roundSeq) does it overwrite the bubble, otherwise the whole frame is discarded**.
  > The server therefore **no longer guesses the watermark** (it sends anyway however large `lastEventId` is, duplicates are caught by the frontend discarding them).
  > A first connection (no `Last-Event-ID`) still resends nothing from history (item 3 below is unchanged); a run already marked terminal no longer emits a snapshot either
  > (its content is already in the DB and goes through the historical projection).
  > The fields of a snapshot frame (`event: partial_output`, **no `id:` line**):
  >
  > ```jsonc
  > { "session_id": "s_3kd9", "run_id": "9d3b2f1e-...",
  >   "roundSeq": 143,          // the seq of that round's round_start on the server side; null if never observed (the frontend discards the whole frame on that basis)
  >   "round": 2,               // round number (for display; reconciliation uses only roundSeq)
  >   "text": "the text still streaming", // contains **only the current round**; reset when the round changes (never stitched across rounds into a sentence the UI never showed)
  >   "reasoning": "…",         // accumulated independently, not reset per round; the UI does not display it today, used for manual troubleshooting
  >   "chunks": 42,             // number of text chunks in this round (not the number of reasoning chunks)
  >   "truncated": false,        // true only when this round's text exceeds the buffer cap 16384
  >   "textSegment": 3,         // **text-segment generation number** (an additive key from 261115-01 review ②; semantics in the note below)
  >   "source": "memory",        // always memory after form M: there is no 'db' fallback and no 'none' placeholder
  >   "ts": "2026-11-13T09:00:02.130Z", "type": "partial_output" }
  > ```
  > **`textSegment` = the text segment's generation number (261115-01 review ②, an additive key)**: the semantics of the three keys `chunks` / `roundSeq` /
  > `truncated` above are **untouched, word for word**; this key is only **one more** monotonically non-decreasing counter.
  > · **Semantics** (server side, `portal/src/run-partial-buffer.js`): it increments by 1 only at **text-segment boundaries**, in two places ——
  >   ① `round_start` (this round's text slot is reset, the same place `chunks` is zeroed); ② the `closeRound` after commit
  >   following a successful insert of a durable `round_end` (the post-COMMIT channel in `internal.js` ⇒ `closeRoundText`).
  >   **No other path increments, zeroes or rewinds it** (including fragment accumulation, truncation, and re-delivery deduplication).
  >   Why `chunks` cannot serve as the generation signal: it is likewise **zeroed** at those same two places, and a new segment also starts at 0 ⇒ an old segment of 5 chunks and a new one of 2
  >   would be discarded as an "older snapshot".
  > · **Frontend use** (`case 'partial_output'` in `portal/frontend/src/composables/useEventStream.ts`):
  >   it tells apart two kinds of "the snapshot is shorter than the current text", which **the text shape cannot distinguish** ——
  >   ① "a new segment" (even if shorter, even if it happens to be a prefix of the old segment) ⇒ **accept**;
  >   ② "the same segment, the part squeezed by `textCap` (16384)" ⇒ **ignore** (the truncation protection of #513 E2, not allowed to be altered by this key).
  >   Three rules: a generation **greater** than the one already recorded on this connection ⇒ accept and advance the record; **equal** and the snapshot is a strict prefix of the current text ⇒ ignore;
  >   **less** than the recorded one ⇒ ignore (a generation too old; the record is not advanced, otherwise the watermark would go backwards).
  > · **Compatibility**: purely additive ⇒ **old clients do not read it** (as before they only follow the prefix rule above); sending one extra key breaks no existing rule.
  >   The frame **lacks** `textSegment` (old backend) or this connection has **never** observed that run's generation number (just reconnected) ⇒ the frontend **falls back to the prefix rule**
  >   (**no error, no crash**). ⚠ But this compatibility rule is still **conservative**, and "no error, no lost frame" overstated it: under an old backend, if within the same round
  >   the text legitimately becomes **shorter** and happens to be a **strict prefix** of the current text, that frame is **ignored** (rather than overwrite, it will not erase the
  >   suffix the user has already seen; the implementation is "rule 2 / the two fallback tiers" in `useEventStream.ts`, pinned by tests). A refresh or the next longer frame
  >   fills it back in ⇒ the cost is "one segment missing for a moment", not "a lost frame".
  > · This key does **not** enter the `Last-Event-ID` coordinate, is **not persisted** (it shares the snapshot frame's own lifecycle), and is **not** the round number (the round number is `round`).
  >
  > **Single-replica premise (a limitation form M explicitly accepts)**: both the accumulator and the SSE hub are **per-process** ⇒ the resend capability described in this section
  > assumes portal is deployed as a single replica. With multiple replicas, "disconnected on another replica" necessarily cannot see that stretch of text (the symptom = one unfinalised segment missing,
  > not dirty data); cross-replica resend would first require swapping the accumulator for shared storage (registered in the follow-ups of §8.125).
  > **Accepted loss (buffer LRU evicts an active run, issue #515; ruling = ② lightweight version + ③ done together, 261115-11 / ticket fix-261115-11, original forensics §8.126.4) —— a latent item, now explicitly accepted**:
  > The buffer's entry cap `maxEntries = 32` (`PARTIAL_MAX_ENTRIES_DEFAULT` in `run-partial-buffer.js`).
  > ⚠ **Where N=32 comes from must be stated precisely: it is a memory-slot cap, not a concurrency cap, and not a claim of any "number of runs the platform allows to run at once" ——**
  > a single entry's two lanes (`text` / `reasoning`) are each **separately** clamped to `textCap` 16,384 characters ≈ 64 KB ⇒ for the whole table 32 × 64 KB ≈ 2 MB;
  > the reason for 32 rather than 256 is that "**under the current deployment** the number of runs a single portal process runs at once is a single digit ⇒ tenfold headroom, anything more is resident waste" (**not** a code cap, see the next item) (the arithmetic is in
  > the `run-partial-buffer.js` file header). It is **not bound to any portal-level active-run cap** —— such a cap does not exist today (see ruling ① below).
  > `evictOne()` **evicts already-terminal entries first** (the ones flagged by `markTerminal`); only when there are **more than 32 active runs at once and not a single terminal**
  > entry left to evict **does it have to evict a run that is still streaming**.
  > **The consequence has two forms (the original ticket #515 wrote only the first; the second was added from [measured] during the 261115-11 reproduction, and it has since been fixed by #545)**:
  >   · **Form ①: after eviction the run stops emitting text** ⇒ the slot is not rebuilt ⇒ `runEndPartialKeys` reads an empty snapshot ⇒ `run_end`
  >     **carries no `partial_text` key** ⇒ that half-round's text is lost permanently. Already completed rounds are still there (`round_end.final_text`); if both are empty
  >     then history is left with only the **placeholder item** of §4.4a-1 criterion 3 (the symptom = "that stretch is gone" plus one neutral notice line, not dirty data).
  >   · **Form ② (the behaviour back at #515, now fixed): after eviction the run keeps emitting text** ⇒ later fragments **rebuild it as a blank entry**.
  >     At the time the terminal state wrote out **a tail that starts mid-stream** (the stretch before the eviction was lost permanently, present neither in memory nor in the database, and there was no DB fallback),
  >     and **nothing marked it as a tail**: `partial_round` fell to `0` (the round number vanished together with the blank), `chunks` restarted
  >     from 0, `textSegment` fell back to 0, `roundSeq` fell to `null`. ⚠ **A tail is worse than a missing field: a missing field is a neutral placeholder,
  >     a tail impersonates the whole segment** —— with `partial_text` the historical projection **does not** emit a placeholder item ⇒ the user takes a stretch that "looks complete but actually starts mid-sentence"
  >     as the full text; and `roundSeq: null` makes this section's resend criterion ("overwrite the bubble only when both sides, run + `roundSeq`, match")
  >     **discard the whole frame** ⇒ even a reconnect cannot fill it back in.
  >   · **Current rule (fixed by #545, ticket fix-261127-18, ruling = "rather omit than falsify": do not write a tail, rather than mark a tail)**:
  >     the buffer itself **remembers "which runs were evicted while active"** (the bounded `tailOnlyRuns` set in `run-partial-buffer.js`,
  >     capped at `maxEntries`, overflow drops the oldest by insertion order; `drop()` / `markTerminal()` / `clear()` remove that runId ——
  >     a run that has already terminated should not keep holding the accounting), and when a new slot is created (the entry point shared by `observe()` **and** `stage().observe()`,
  >     the real write path goes through `stage()`) it is flagged with **`tailOnly: true`**; the snapshot `view()` exposes it additively
  >     (a slot that was never evicted still yields `false` as before, no second semantics of the "key absent" kind is added), and
  >     **`runEndPartialKeys()` returns an empty object as soon as it sees `snap.tailOnly === true`** ⇒ `partial_text` /
  >     `partial_round` / `partial_truncated` **none of them is written** ⇒ the payload of the terminal `run_end` goes back verbatim to
  >     the existing "no text" path ⇒ the UI uses the **neutral placeholder** of §4.4a-1 criterion 3 ("that stretch is gone").
  >     Why this was chosen over "write a `partial_incomplete: true`": the latter would require changing the frontend (and first handling "the whole frame is discarded
  >     when `roundSeq` is `null`"), whereas **a missing segment is "not visible for a moment" while a false one is "seeing something wrong"**.
  >     Both channels now refuse to treat a fragment as the full text: the terminal state writes no text, and the resend frame's `roundSeq` is still `null` (dropped by frontend gate ②).
  >     ⚠ **A tail is not a life sentence**: if the evicted run later reaches **the next round** (a new `round_start` is observed) ⇒ the beginning of that round
  >     really was captured ⇒ `tailOnly` is lifted and the terminal state writes the keys as before (over-tightening = a segment lost for nothing).
  >     ⚠ This ticket **does not change the eviction policy** (the `while (entries.size >= maxEntries) evictOne();` in `observe()` / `stage().commit()`
  >     spins forever when "not a single entry can be evicted", [measured] `rc=124`) ⇒ eviction still happens and `evictedActive` still jumps, only the evicted stretch
  >     of text **no longer impersonates the whole segment**. Criteria: the three `#545 …` cases in `portal/test/healthz-partial-buffer.test.js`
  >     (the tail is not persisted / an unevicted run still writes all three keys / a tail with `roundSeq === null` must not be treated as a resendable whole segment).
  > **Not hit today**, but it must be stated precisely: **this is the current deployment state, not a code guarantee**. Evicting an active run requires **more than 32 active runs at once**, and active concurrency = Σ(the capacity of each agentd) —— default **2/agentd** (`runner/agentd.js:15-17`, adjustable via `ERIX_AGENTD_CAPACITY`); on the portal side there is **no** global cap, and claiming is `FOR UPDATE SKIP LOCKED` **releasing row by row** (`portal/src/internal.js:257-280`, **not global serialisation**). Live reading on 261116: 6 `fde-*` containers ⇒ concurrency ceiling about 12; at that moment runs with `status in ('running','queued')` in the database = **0** (plus 1 row in `cancelling`) —— **this is a snapshot of one moment and it changes with load**, do not cite it as a constant. **Once FDE count × 2 crosses 32 (about 17 machines) active runs start getting evicted**, and then `evictedActive` will jump (see the observability surface below).
  > **Observability surface (the ② lightweight version of the ruling)**: evicting an active run increments `stats().evictedActive` and logs one `log.warn` (these two halves
  > existed before this ticket); what this ticket adds is the third half: **the 200 response of `GET /healthz` / `/api/health` carries one extra block
  > `partialBuffer: { entries, maxEntries, evictedActive }`** (`partialBufferHealth` in `portal/src/http.js`) ——
  > three integers, **no run id, no sessionId, no text fragment** (the health endpoint's response gets pasted whole into tickets and logs).
  > The `status` semantics are untouched and **the 503 branch keeps its shape**, no new endpoint or auth surface; the container health check judges the **process exit code**
  >  (`cli.js#healthcheck` only looks at `res.ok`; [measured] the container health log's Output is a single line `ok`, the body never enters the criterion at all)
  > ⇒ adding fields to the 200 is structurally safe for it. portal still has **no** `/metrics` (checked live: `grep -rn metrics portal/src` = 0 hits)
  > ⇒ this block is its only outward-facing number; **not making it an event** is also part of the ruling: no new host diagnostic event (that would touch the SSE whitelist +
  > the frontend + `event-surface-contract.test.js`), and **no** borrowing of `persistence_capability_degraded` either —— that type is
  > **emitted by the engine** (the 20th type in §5.3, `orchestrator.js`); portal using it to talk about itself = **falsely reporting the emitter**.
  > **The boundary with #502's "explicitly accepted loss" (the two must not exempt each other)**: the #502 item covers "**portal restarts ∧ no terminal-state text**"
  >  (the process is gone ⇒ memory is fully cleared); this item is "**within the same replica, evicted by its own cap**". Likewise, the **"single-replica premise" above does not double as
  > an exemption for this item either**: that one says "invisible across replicas", this one says "evicted within the same replica", and the two causes differ.
  > **Ruling ① (bind the buffer capacity to a portal-level hard active-run cap ⇒ structurally exclude eviction) is not done in this ticket**: portal today has no
  > hard active-run cap (claiming is `FOR UPDATE SKIP LOCKED` one row at a time, concurrency is bounded only by the number of runners and the session lease),
  > Inventing one now has a blast radius larger than one buffer fix ⇒ leave it to a follow-up ticket, do not pre-spend it here. ⚠ When later fixing it, note two [measured] findings: (a) `observe()`
  > and the `while (entries.size >= maxEntries) evictOne()` in `stage().commit()` are an **infinite loop** when "not a single entry can be evicted"
  >  (the mutation that changed `evictOne` to "if all are active, just return" [measured] `rc=124`, hanging, not turning green) ⇒ you cannot merely `return` there;
  > (b) `maxEntries` is currently **not wired to config / env**, it only lives in the constructor parameter's default value.
  > **Implementation note (the issue #25 ruling)**: "no gaps" holds only for the **`messages ∪ run_events` combined sequence** (the two tables share the `chat_sessions.last_seq` allocator, schema.sql §3); SSE only pushes `run_events`, so **the event stream viewed on its own has legitimate gaps** (user messages and assistant write-backs each take one seq). Therefore clients **must not** use "a skipped seq" as the reconnect trigger (it would misjudge a legitimate gap as a lost event, and after replay the numbers still skip → an infinite reconnect storm, [measured] reproduced). Loss-recovery paths: ① the server's `resync` control frame (buffer overflow, see below); ② the browser's `EventSource` automatic reconnect natively carries `Last-Event-ID` (resend of `seq > lastEventId`, §5.2). The frontend only actively `close()`s and reconnects with `?last_event_id=<locally known highest seq>` upon receiving `resync`.
  > ⚠ **Time boundary (added by the 261114-04 audit)**: the sentence above "no gaps holds only for the combined sequence" **was written at #25 and has since been overturned by #502** ——
  > a duplicate delivery burns a `seq` first and is then dropped by `ON CONFLICT DO NOTHING` ⇒ neither table lands a row for that number, so **even the combined sequence does not guarantee gap-freeness**
  >  (see the #502 note above and `docs/data/model.md` §1.12). The original is kept as evidence of what the rule was at the time; the part of this note **that still holds**
  > is the second half: clients must not treat skipped numbers as the reconnect criterion, and loss recovery goes only through the two paths `resync` and `Last-Event-ID`.
- Response headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no`.
- On first connect and once every 15s a comment line `: ping` is sent, **together with the named event `event: ping` (data `{ts}`)**; `ping` does not occupy a `seq`, and the emission point is `writeSseEvent(res, 'ping', {ts})` in `portal/src/http.js`.
- The response is advised to carry `retry: 3000`, guiding the browser's disconnect-reconnect interval.
- **The `resync` control frame** (a host-side frame, **not part of** the §5.3 event-type list, carries no `seq`/`id`): when the server-side buffer before resending overflows (cap 1000 entries), portal no longer silently drops events —— it writes `event: resync` + `data: {"reason":"buffer_overflow"}` to that connection and then `res.end()`s. This frame carries **no** `last_seq`: the reconnect cursor is maintained by the client with its own local watermark (the largest `seq` it has received, including the skips caused by the allocator shared by `messages` and `run_events`), and the largest seq inside the server's buffer does not make a reliable cursor (things can be missed within the resend/write-back window). The client should immediately `close()` and reconnect with `?last_event_id=<locally known highest seq>`, letting the resend path converge (§5.2). This is the client's only active reconnect trigger (the ignore-unknown-types principle still applies to other extension types outside §5.3).

The wire format of every event (**two tiers, two shapes**, #502):

**durable tier (persisted, occupies a `seq`)** —— carries `id:`, and `id` always equals the envelope's `seq`; this is what `Last-Event-ID` is based on:

```
id: 129
event: round_end
data: {"seq":129,"ts":"2026-09-12T09:00:02.130Z","session_id":"s_3kd9","run_id":"9d3b2f1e-...","type":"round_end","round":2}

```

**stream tier (not persisted, does not occupy a `seq`)** —— **carries no `id:` line**, and the `seq` in the envelope is **`null`** (the key is present, the value is null,
not 0, and not "there is no such key" —— checked live: `internal.js#writeSessionEvent` serializes `ev.seq` directly):

```
event: assistant_delta
data: {"seq":null,"ts":"2026-09-12T09:00:02.130Z","session_id":"s_3kd9","run_id":"9d3b2f1e-...","type":"assistant_delta","text":"好的"}

```

Why no `id:` is written (#502): the three fragment kinds `assistant_delta` / `reasoning_delta` / `tool_call_delta` are only forwarded, never persisted
⇒ they have no `seq` coordinate system at all; giving them an `id:` would push the browser's `Last-Event-ID` onto a seq that does not exist,
and the next reconnect would resend from a wrong cursor (pinned by criterion ④ in `portal/test/internal-delta-not-persisted.test.js`).
Also carrying no `id:` are the resend snapshot frame `partial_output` (the §5.1 note) and the host control frame `resync` (see below).
**Frontend criterion**: it must not assume "every frame has a usable `seq`" (`null` is not 0), and must not treat "whether there is an `id:`" as an error signal;
only frames carrying `id:` take part in the `Last-Event-ID` cursor (§5.2).

### 5.2 `Last-Event-ID` disconnect-resume semantics

1. When the client (the browser's `EventSource` automatically) reconnects it carries a `Last-Event-ID: <seq>` header.
2. portal resends from the DB every historical event of that session whose **`seq` is greater than that value** (the replay SQL carries
   `type <> 'partial_output'` —— after form M new code no longer produces such rows, this clause is a **defensive retention**,
   guarding against the window where the migration has not run yet and old rows linger in the database), **then** appends per-run unfinalised snapshot frames (`event: partial_output`,
   see that note in §5.1: **reads only the in-process accumulator**, one frame per run that "has text and is not terminal", `source:'memory'` +
   `roundSeq`, **carries no `id:`**, **is not compared against `Last-Event-ID`**), and then switches to the live stream.
3. No `Last-Event-ID` (first connection): **no history is resent**, only events after the connection is established —— historical messages/state come from `GET /api/sessions/:id` (which includes `last_seq` and the message list); if the frontend needs to replay from some point it may explicitly carry `Last-Event-ID` or the query parameter `?last_event_id=<seq>` (the two are equivalent; the query parameter exists for non-`EventSource` clients).
4. `Last-Event-ID` greater than the current `last_seq` (e.g. the session was deleted) → `404 not_found`; smaller than the minimum retained seq (after event archival) → `410 Gone` + `{"error":{"code":"replay_unavailable", ...}}`, and the frontend should fall back to a full fetch of `GET /api/sessions/:id`.

> ⚠️ Correspondence with the archival policy (model.md §4, decision-maker 2026-09, issue #3 comment): **cold export of events is not implemented for now (P1/P2 do not delete events)**, so `410 replay_unavailable` **keeps its definition but currently cannot fire**; the frontend should still implement that fallback branch to stay compatible with archival being enabled later.

> The same endpoint can also be used for **event replay** (the P2 acceptance "reconnect after a disconnect loses no events" depends on the semantics of this section).

**Connection state is an interface fact, not merely a transport detail (issue #867)**: this endpoint can fail **before the response headers**
(auth failure, session does not exist, `Last-Event-ID` invalid 400 / out of range 404), and such replies are **non-2xx JSON errors**.
Per the SSE specification the browser treats a non-2xx answer as **killing this stream for good and retrying never** (`EventSource.readyState` → `CLOSED`),
and by that moment the historical text has already been rendered ⇒ the UI looks perfectly normal yet never receives a new message again.
So the frontend renders the connection state as part of the **outward contract** (`connected` / `reconnecting` / `disconnected`, single source
`portal/frontend/src/composables/useEventStream.ts`): an error other than `readyState === CLOSED` counts as "still retrying"
(reusing the `retry:` interval this endpoint sends down, no self-built backoff), while `CLOSED` counts as "disconnected" and offers a manual reconnect entry ——
reconnecting is one new connection with `?last_event_id=<local watermark>`, returning to items 1 and 2 above.
**This ticket changes no live shape** (no new field, no new event): `readyState` already supplies everything needed to discriminate.

### 5.3 Complete event-envelope type list (corresponds to spec §10.1; the LoopEvent part maps one-to-one onto the LoopEvent union at erix-agent v0.3.5 `src/loop.js:533`, 8 kinds in total)

All events share this envelope:

| Field | Type | Description |
|---|---|---|
| `seq` | number \| null | Assigned by the host at persistence time, **monotonically increasing** within a session (skipped numbers are allowed, see the §5.1 note). **Only the durable tier has a value**: stream-tier fragments are not persisted ⇒ `seq` is **`null`** (the frame also carries no `id:`); portal-synthesised state-class events (such as the 17th kind `queue_update`) are likewise `null`. **The frontend must not treat `null` as 0**; self-invented session-level events carry no `seq` |
| `ts` | string | ISO 8601 UTC, the host's persistence time |
| `session_id` | string | — |
| `run_id` | string? | The run that produced this event; session-level events portal invents itself (`session_updated`, `ping`) **carry no** `run_id` |
| `type` | string | See the table below |

**Type list** (the frontend `switch` must cover every one of them; unknown types are always ignored and logged, which keeps upstream additive extensions backward compatible):

| # | `type` | source callback | type-specific fields |
|---|---|---|---|
| 1 | `round_start` | `onEvent` (LoopEvent passed through) | `round: number` (basis: `src/loop.js:1916`) |
| 2 | `attempt` | same as above | `round: number`, `attempt: number` (1-based), `maxAttempts: number` (basis: `src/loop.js:1346-1351`) |
| 3 | `recovering` | same as above | `round: number`, `attempt: number`, `maxAttempts: number` (emitted before a provider retry, basis: `src/loop.js:1447-1452`) |
| 4 | `recovered` | same as above | `round: number`, `attempt: number` (retry succeeded, basis: `src/loop.js:1413`/`1424`) |
| 5 | `usage` | same as above | `round: number`, `usage: object` (a nested usage object, shaped like `{input_tokens, output_tokens}`; basis: `src/loop.js:1355`/`1928`/`1960`. If the host flattens it into the top-level `input_tokens`/`output_tokens`, that is a host-side rewrite and must be stated explicitly). **From #425 on, an additive host-side field `context_window: number`**: value = the context window of the model used downstream in this run (the very same number fed to the engine as `modelMetadata.contextWindowTokens`, #309), **the key is written only when it is a positive integer**, unconfigured / dirty value ⇒ **the whole key is absent** (0 is not written); the frontend renders "context usage %" from it, and when it is missing the whole block does not appear. The engine event itself does not carry this field ⇒ not recorded as an upstream contract change |
| 6 | `tool_use` | same as above | `tool_call_id: string`, `name: string`, `input: object` |
| 7 | `tool_result` | same as above | `tool_call_id: string`, `name: string`, `result_digest: string`, `duration_ms: number \| null`, `ok: boolean` (**issue #283 → #299**: `duration_ms` may be `null`. From erix-agent **0.20.0** the engine writes the duration into `tool_result.erix.durationMs`, and **all four shapes that were genuinely executed (string / number / `{content,metadata}` / thrown exception) do supply a value** ⇒ portal's #283 assembly-time temporary timing gate (`runner/lib/tool-duration.js`) has been withdrawn. Only three states still have no value: intercepted by the judge, unsafe replay aborted, executor aborted before settling (upstream `TOOL_RESULT_CONTRACT.engine.fields.durationMs`). The runner mapping reads **only** `erix.durationMs` (#303: after erix-agent 0.34.0 the old key `duration` was retired; the former layer "old records (one generation back) fall back to the top-level `duration`" was deleted in #303); a missing value is always `null`, **never disguised as 0**, and the frontend does not render a duration on that basis) |
| 8 | `round_end` | same as above | `round: number` |
| 9 | `assistant_delta` | `onDelta` | `text: string` (an incremental text fragment). **#502: not persisted, does not occupy a `seq`** (the SSE frame carries no `id:`); dev [measured] average 2.09 characters per chunk |
| 10 | `reasoning_delta` | `onReasoningDelta` | `text: string` (a reasoning increment fragment). **#502: not persisted, does not occupy a `seq`** (the frontend P1 never displayed reasoning increments anyway) |
| 11 | `tool_call_delta` | `onToolCall` (argument increments). **#502: not persisted, does not occupy a `seq`**, and it has been removed from the §4.4a delivery whitelist (the formed arguments live in `tool_use.input`, which is what the history side should read anyway) | `tool_call_id: string`, `name?: string` (first frame only), `arguments_delta: string` (a JSON text fragment; the frontend concatenates them in order to obtain the complete input) |
| 12 | `judge` | `onJudge` | `kind: "round"\|"intercept"`, `action: "judge_done"\|"nudge"\|"continue"\|"executed"\|"blocked"\|"degraded"`, `decision: {done, confidence, reason, evidence} \| null`, optional `error: "timeout"\|"error"\|"parse"`, optional `tool: {id?, name?, input?}` (basis: erix-agent v0.3.5 `src/loop.js:545-552` JudgeEvent typedef; corresponds to the `judge_decisions` table) |
| 13 | `run_end` | **synthesised by portal** from the U2 terminal state (data source = the `runToolLoop` return value reported through the U2 terminal-state payload; the worker no longer sends `run_end` via U3, runner §7.6) | `termination: { reason, detail? }` (an **object**; the `reason` value set is in §4.1; `persistence_failed` additionally carries `operation`/`phase`/`sideEffect` —— runner passes through verbatim, since 0.17.0, the termination the engine hangs on the error; see the §5.3 note and issue #212; **from 0.18.0** a final state with `reason === "failed"` additionally carries the engine's additive field `errorCode` (upstream #176, its value domain is defined by the engine, the host does not interpret it)), `usage: { input_tokens, output_tokens }` (whole-run totals), `attempt` (which attempt this was, runner §7.6); on failure `error: { code, message, retryable }` is appended (see §6); on the **attempts-exhausted** row (`error.code = max_attempts_exceeded`, §9.11) **from issue #288, additively also** `last_reason: string` / `last_silent_ms: number` (present when release reported kill information; if it was not reported, **these two keys are absent**) |
| 14 | `attempt_killed` | **synthesised by portal, two production paths** (not an engine event, does not go through U3, does not enter `run_queue`): ① **the requeue branch of U12 release** (`releaseRun`, issue #288 defect B: agentd is still alive and additively reports `killed_by`, §9.11) ② **the requeue branch of the run-lease reaper** (`reapExpiredRuns`, issue #292: the reporter itself is already dead and there is no release at all, so portal synthesises it, §9.11 note) | `attempt: number` (the attempt that died, 1-based = `run_queue.attempts`), `max_attempts: number`, `reason: string` (**open value, no enumeration whitelist**: the release path = the reason agentd reported, verbatim, e.g. `watchdog_silent` / `worker_crashed`; **the reaper path is fixed to `lease_expired`**), `killed_by: "watchdog" | "crash"` (`watchdog` = judged dead from silence during F6 execution; `crash` = unexpected worker exit; **the reaper path is fixed to `crash`** —— it has no way to tell a watchdog kill from a genuine crash, so it takes the conservative value), optional `silent_ms: number` (the silent duration before the death judgement = how long it has been counted **after the last IPC report**; only a living agentd can report it; **appears only when trustworthy, never writes 0/null to pretend "there is a value" ⇒ the reaper form never carries it), optional `next_retry_in_ms: number` (reserved: supported on the portal side, current agentd does not send it; the reaper does not send it either) |
| 15 | `tool_replay_decision_required` | `onEvent` (LoopEvent passed through, an additive type in erix-agent 0.18.0; **only ever sent under `replayPolicy: "per-tool-declaration"`**, which this site has passed since issue #288 defect C) | `tool_call_id: string \| null`, `round: number`, `name: string \| null` (the interrupted tool), `replay: string \| null` (the declaration the engine resolved, currently it can only be `"unsafe"`), `requires_host_decision: boolean` (the engine always gives `true`), `partial_output_available: boolean` (whether the snapshot holds archived partial output). Semantics: **this tool's previous execution was interrupted by a crash and the engine did not replay it**, and the model simultaneously receives a `tool_result` (kind 7) with `is_error: true` + `executionStatus: "interrupted"`; **whether to retry is decided by the model, the engine does not retry on its own**. ⚠ The `run_id` in the envelope is the station run id, while the `runId` the engine event carries itself is the store key = `transcriptKey` = `session_id` (issue #81 P2) —— the runner names it `engine_run_id` when mapping, so the same thing is not named differently (`runner/worker.js loopEventPayload`) |
| 16 | `persistence_error` | **the engine's `diagnostics.error` channel** (**not `onEvent`**; the wiring at this site is the `diagnostics: { error: … }` in `runner/worker.js`, the mapping is the `persistence_error` branch of `loopEventPayload`). The channel has existed since erix-agent 0.23.0 (`orchestrator.js:873`), and the `fatal: false` kind already existed too (the `:895` host-port bridge); erix-agent#461 / 0.25.0 added one more kind, "retry once after stripping the fold archive" | `port: string` (default `"transcript"`), `phase: string \| null`, `operation: string` (default `"unknown"`; [measured] the fatal one = the failing store method name, e.g. `appendRound`), `engine_run_id: string \| null` (**engine store key = transcriptKey = sessionId**, not the station run id, the old #81 P2 pit), `fatal: boolean` (**runner normalises: a missing field / dirty value counts as `true`** —— rather report too heavily than brush a real failure into grey), `sideEffect` (passed through verbatim by the engine), `error: {name, message}` (**`stack` is deliberately not passed through**: that belongs to host logs; stuffing it into the UI payload only drowns the frontend), `ts: string \| null`. **Visibility rule**: `fatal === false` → a neutral separator row (does not affect this task); `fatal === true` → the UI leaves it to `run_end`'s `persistence_failed` red surface, and this event only serves as auditable detail, not painted a second time |
| 17 | `queue_update` | **synthesised by portal (issue #370)**: pushed at four places —— enqueue / whole-queue retrieval / dequeue at terminal state (including one held back by the gate) / **a background-subagent notification batch was delivered** (#1303 T10: the frame is identical in shape —— `delivered_run_id` is the synthetic run just created and `delivered` is the notification message itself, so the conversation flow shows it like any other delivered input; the queue arrays are still a full snapshot of `queued_inputs`, which the notification run is **not** part of) |`steering: [{id, content}]`, `follow_up: [{id, content}]` (**always a full snapshot, never an increment**), `blocked: string \| null` (the reason delivery is paused. **The value domain that can appear on a frame is exactly three**: `not_deliverable_at_terminal` (also sent from #805 on: the user must be able to see "why this message was not sent") / `container_not_running` / `deliver_failed`; the UI renders localized copy from it, **the server sends a code, never a sentence**, #294. **The other two paths that do not reach the screen deliberately send nothing** (see the end-of-section note: the claiming CAS was beaten to a terminal state elsewhere ⇒ it internally returns `claimed_by_other` but pushes no frame; the session is archived or gone ⇒ `drainAfterRunTerminal` simply does `return null`, not even a code, so codes that appear on screen such as `session_gone` / `session_archived` **do not exist**), `delivered_run_id: string \| null` (**this frame exists because one queued input was delivered** ⇒ this run was just created; the frontend only takes it over when "there is no active run locally", see below), `delivered: object \| null` (**always present**: if this frame exists because "one was just delivered" ⇒ it is the ordinary user message that sentence turned into on the spot (the user-message echo body of `postMessage`, containing `id` / `role:'user'` / `content` / `seq` / `run_id` etc.); on non-delivery frames (enqueue / retrieval / failure) it is `null`. The frontend therefore draws it on the spot as a live user bubble —— the queue is **state**, while the sentence after delivery is **history**, so the place it is shown is the **conversation flow**, not the queue bar (issue #799)). **Both the envelope's `seq` and `run_id` are `null`**: this is not a historical event but **state**; the truth lives in `queued_inputs` and can be fully rebuilt from the session detail ⇒ **not written to `run_events`, not in the history whitelist, does not take part in replay** (like the `session_updated` branch, apart from kind 16). |
| 18 | `compaction_strategy_fallback` | **the engine's `onEvent`** (an additive `LoopEvent`, erix-agent 0.25.0 upstream #464-A; emission point `orchestrator.js:3193`) | `round: number`, `detail: string` (the first sentence is **fixed verbatim text**, the host may assert on it directly), `runId` (= engine store key = transcriptKey = sessionId, **not** the station run id, the old #81 pit). Semantics: **the fold strategy you configured under `context.strategy` did not take effect; what actually ran is the engine library-layer default `sliding-window`** (whole rounds dropped from the head, no summarisation). Condition: sent only when `context.strategy` is **unconfigured**, exactly one per run ⇒ this site always configures `fold-llm` (since the #438 slice B), so **this firing at all means this site's configuration never reached the engine** (the machine-readable signal of that #392 regression). UI: a neutral separator row (`stream.event.strategyFallback`); the runner additionally writes one `warn` LOG (`runner/lib/engine-notices.js`). |
| 19 | `model_metadata_missing` | **the engine's `onEvent`** (erix-agent 0.18.0 upstream #182; emission point `orchestrator.js:1040`) | `runId` (same convention as above), `detail: string`. **Note: this event has no `round`** (the engine does not supply one, and the copy must not invent one either). Semantics: the model's context metadata could not be fetched ⇒ **this run's compaction gate and its aggregate output budget are switched off wholesale**. This site's #309/#316 behaviour-level tests early on used it as the criterion ("compaction being off must be observable"), but today only tests can see it —— after #421 all three paths, live / refresh / LOG, can see it. UI: a neutral separator row (`stream.event.metadataMissing`). |
| 20 | `persistence_capability_degraded` | **the engine's `onEvent`** (erix-agent 0.20.0 upstream #173 PR-B; emission point `orchestrator.js:1011`) | `runId`, `method: string` (the name of the missing store capability), `detail: string`. Semantics: the host store did not implement some persistence capability ⇒ **that step is skipped for the whole run (a crash mid-way cannot recover it)**, at most one per run per method. This site **once** implemented `saveRunSnapshot` (the old names `saveCheckpoint`/`appendCheckpoint` were only engine compatibility aliases), **removed on 2026-11-17 together with the retirement of run snapshot (issue #640)**: erix-agent 0.33.0 no longer calls it (upstream `host-upgrade-guide-0.33.0.md` §2.2 has struck it from the capability surface) ⇒ in this repository it **can no longer fire because of it**; if it does fire it means some other store capability is missing (e.g. `appendRound` / `appendMessage` / `appendEvent`). UI: a neutral separator row (`stream.event.capabilityDegraded`). |
| 21 | `resume_journal_skipped` | **the engine's `onEvent`** (erix-agent 0.24.0 upstream #420/#421; emission point `orchestrator.js:2525`) | `runId`, `round: number`, `reason: string` (current [measured] value `crash_round_assistant_not_in_ledger`), `count: number`. Semantics: **the crashed round's assistant message is not on the ledger ⇒ that batch of tool results was not booked this time**, and the next recovery is still caught by the snapshot. This site resumes sessions daily ⇒ reachable. UI: a neutral separator row (`stream.event.resumeJournalSkipped`, `count` missing ⇒ "several", `round` missing ⇒ `?`, never impersonate with 0, #283). |
| 22 | `run_outcome` | **the engine's `onEvent`** (erix-agent 0.21.0 upstream #165; record body `judge-record.js:105`, a normal ending goes through `termination.js:700`, a throwing ending through `orchestrator.js:1197`) | `runId?`, `model?`, `judgeModel?`, `rounds?`, `judgeRecordCount?`, `termination?`, `verification?` (all conditionally written; if not given **the key is absent**). Semantics: a run-level terminal summary of **exactly one per run** (deduplicated by `runOutcomeEmitted`). **This site does not display it today**: it overlaps semantically with kind 10 `run_end` (rounds / ending) and has no reader, so **it enters neither the §4.4a history whitelist nor `HISTORY_REPLAY_TYPES`** (reachable: the watermark and the `hooks.onEvent` observation surface do get it; the runner drops one `info` LOG). The exemption reason is pinned in `portal/test/event-surface-contract.test.js` —— it gets wired up when the §12 ledger / settlement panel really uses it. |
| 23 | `compaction_deferred` | **the engine's `onEvent`** (a new addition to the erix-agent 0.29.0 `LoopEvent` union type; emission point `orchestrator.js:4884`) | `round: number`, `reason: string` (current [measured] value `pending_tool_use`), `detail: string`. Semantics: **this round was not folded** —— the request's tail is an unsettled turn with `tool_use` and no `tool_result` (the `max_tokens` continuation is still in flight), and folding now would write a half-finished tool call into the summary or break the `tool_use`/`tool_result` pairing; the complete turn gets folded next round. UI: a neutral separator row (`stream.event.compactionDeferred`, `round`/`reason` missing ⇒ `?`, never impersonate with 0); the runner additionally drops one **`info`** LOG (a normal deferral of at most one per round; it does not occupy the warn surface). |
| 24 | `budget_below_working_set` | **the engine's `onEvent`** (new in erix-agent 0.29.0; emission point `orchestrator.js:4056`) | `round: number`, `budgetTokens: number`, `workingSetTokens: number`, `suggestedBudgetTokens: number`, `repeatStreak: number`, `foldLayersOverBudget: number`, `attempts: number`, `detail: string`. Semantics: after several consecutive folds **the working set itself** still exceeds the budget and the model keeps re-reading the same input ⇒ the engine concludes "the budget cannot hold what the model has in hand" and **ends the run early** (no more spinning up to `max_rounds_cap`). This is the machine-readable signal of "the budget was configured too small", and it differs from the `stall` of kind 1 in §5.3: it carries a suggested value of **what to configure**. UI: a neutral separator row (`stream.event.budgetBelowWorkingSet`); the runner additionally writes one **`warn`** LOG. |
| 25 | `config_override_conflict` | **the engine's `onEvent`** (new in erix-agent 0.29.0; emission point `orchestrator.js:1271`) | `conflicts: [{path: string, key: string}]` (the schema path of the conflicting leaf and the top-level key name, **paths and key names only**, the values do not enter the event), `detail: string`. Semantics: `config.*` and the same-named flat key (or the call-level `config` and the assembly entry's `policy.config`) were supplied **with different values** at the same time. **This site explicitly exempts it, no timeline row and no replay**: this site writes only `config.<group>.<leaf>` (the only spelling after the slice-A migration) ⇒ it is structurally impossible; if it really fires, that is a host-code bug and the record is in the runner's **`warn`** LOG (`runner/lib/engine-notices.js`); the timeline has no user-actionable information. The exemption reason is pinned in `portal/test/event-surface-contract.test.js`. |
| 26 | `continuity_injection_skipped` | **the engine's `onEvent`** (introduced in erix-agent 0.29.0; emission point `orchestrator.js:3419`). ⚠ Back in 0.29.0 it was "really sent through `onEvent` but not in the `LoopEvent` union type" (upstream failed to register it); **from 0.30.0 upstream added all three of `continuity_injection_skipped` / `continuity_written` / `continuity_write_failed` to the union type**, so that "really sent outside the union" exemption reason **has expired** | `round: number`, `reason: string` (e.g. `pending_tool_use`), `detail: string`. Semantics: this round **had no** continuation block injected. **This site explicitly exempts it, no row and no replay**: this site passes **neither** `config.continuity` nor `capabilities.hooks.continuityProvider` (`handoff` defaults to `off`) ⇒ the engine cannot even enter the injection branch, so this event is structurally impossible at this site. Within the same family, `continuity_written` / `continuity_write_failed` (the writer half) are **reachable** from 0.30.0 (the union type demands it), but are likewise **exempted** (handoff=off ⇒ the engine neither writes nor sends; `write_failed` separately has one runner `warn` LOG). |
| 27 | `user_turn_guard_unrecoverable` | **the engine's `onEvent`** (one of the 8 new kinds added to the erix-agent 0.30.0 `LoopEvent` union type; emission point `orchestrator.js:2716`) | `round: number`, `channel: string`, `reason: string`, `detail: string` (the first sentence is fixed verbatim text), `runId?`, `parentRunId?`. Semantics: the request view violates the invariant "a user turn must be present", and **every backfill failed** ⇒ the request is **sent out as-is**, and upstream most likely rejects it with 400. It is emitted **before** that 400, so it is the only attribution signal. UI: a neutral separator row (`stream.event.userTurnGuardUnrecoverable`, `round`/`channel`/`reason` missing ⇒ `?`); the runner additionally drops one **`warn`** LOG. **Among the 8 new kinds of 0.30.0 this site puts only this one on the timeline**: the other 5 (`tool_output_aggregate` / `continuity_written` / `continuity_write_failed` / `final_guard_extend` / `context_unknown_option`) are **exemptions with written reasons** (see the exemption table in `portal/test/event-surface-contract.test.js`), while `forced_final` and `continuity_injection_skipped` were already on the register. |
| 28 | `host_steer_injected` | **the engine's `onEvent`** (added to the erix-agent 0.32.0 `LoopEvent` union type —— 0.32.0 goes **27 kinds → 28 kinds, adding only this one and deleting 0**; emission point `orchestrator.js:3300`, level `fact`) | `round: number`, `chars: number` (the character count of the body of that user turn injected; pinned by upstream #753 C1). Semantics: the sentence the host handed in via `capabilities.hooks.nextUserTurn` **really was injected as this user turn**. **This site explicitly exempts it, no row and no replay**: the engine only reaches the emission point when the hook is a function (`orchestrator.js:3253` returns early), and this site **does not pass that hook** (checked live: `grep -rn "hooks\s*:" portal runner | grep -v node_modules` = 0 hits) ⇒ structurally this event is not produced; even if it were switched on, the user-visible feedback already lives in `queue_update` (§4.3a) and in the injected text, so adding a row would say the same thing twice. Reachable (the watermark advances and the `hooks.onEvent` observation surface sees it), but **it enters neither the §4.4a history whitelist nor `HISTORY_REPLAY_TYPES`**, following the `run_outcome` / `continuity_injection_skipped` precedent; the decision and its reason are pinned in the exemption table of `portal/test/event-surface-contract.test.js` (adding only the frontend `EVENT_TYPES` without writing a decision is judged red by S2). |
| 29 | `textualized_tool_call` | **invented by this site** (issue #243: the terminal body is a **textualised tool call** —— the model spat a tool call into content and the engine accepted it as final text ⇒ the run finishes normally as `finished`, but the delivery report may not have been generated). The source is not the container: the worker only additively carries `textualized_tool_call: true` (plus the name of the feature that matched) in the U2 payload on a hit, and `finishRun` in `internal.js` synthesises the event row **inside the same terminal-state transaction** (the U3 path does not work: its write gate is "lease valid", while at wrap-up the lease is cleared at any moment —— evidence collected live at #220; same as the reaper branch of `attempt_killed`) | `chars: number` (**computed by this site itself from the `final_text` it received**, not taken from a number the container reports), `marker?: string` (the feature that matched, a foreign string of ≤120 characters, used only to render a copy fragment; if it is not given there is no such key. **The upper bound is the same named constant as on the runner side** (`TEXTUALIZED_MARKER_MAX_CHARS`; the two sides must not each write a bare number): an over-long fragment is **dropped at the source by runner/agentd** (the boolean is still passed through), and this side's 400 is only a contract gate —— it sits **before the transaction**, so a real 400 would bounce the entire terminal state (the terminal state is not written and not retried); a purely observational fragment should not have that power) | **enters `HISTORY_EVENT_TYPES` (kind 29)**: what this event tells is exactly the moment of "the user refreshes to see what this delivery produced"; being visible live but gone after a refresh would be its own defect (the lesson of upstream erix-agent #182, brought over verbatim). The UI shows a **neutral notice**, not a failure surface —— the red surface is still owned only by `run_end` (§2.5.1 item 3); **`termination.reason` is unchanged and no existing field of the terminal-state payload is changed**. Criteria: `runner/test/final-text-toolcall.test.js` (recognition + configurable feature set + real samples), `portal/test/textualized-toolcall.test.js` (event persistence / ordering / idempotency / validation / reconciliation of the three sets), `portal/test/session-events-history.test.js` (**after a refresh the history endpoint still returns it**), and E3 of `portal/test/textualized-toolcall.test.js` (**cross-surface behaviour**: an over-long marker payload built with the real runner function passes this gate ⇒ the terminal state is still written). **Known residue**: the feature criterion is a verbatim substring, so a normal delivery that writes a marker such as `｜｜DSML｜｜` bare **outside** a code block will falsely raise one neutral notice (the cost is a notice, not the run being judged failed; written inside inline code / a fence it does not false-positive) |
| 30 | `session_updated` | **invented by this site**: session title update (`portal/src/session-title.js` pushes `type: 'session_updated'`, consumed by the frontend `composables/useEventStream.ts`) | `title: string`; ⚠ **carries no `seq` / `run_id`** (#777 A3) |
| 31 | `ping` | **invented by this site**: the public SSE keepalive frame (see §5.1 and the item-D correction) | `ts: string`; **carries no `seq` / `run_id`** |

> Notes and boundaries:
> - **Kinds 18~27 are the "the engine promises it, the host cannot subscribe" family reconnected by issue #421 / #438 / #442** (#421 = 2026-10-27, the #438 slice B = 2026-11-02, #442 = the erix-agent 0.30.0 upgrade slice): erix-agent promises the host **28 event kinds** (the `@property` union type of `LoopEvent` in `src/loop/orchestrator.js`; 0.29.0 has 19 kinds, 0.30.0 grows to 27, **0.32.0 (#499) grows to 28 kinds —— adding only kind 28 `host_steer_injected` and deleting 0**; **0.33.0 / #530 is still 28 kinds, 0 added / 0 removed** (on 261115 the `LoopEvent` union type was taken once from each of the two unpacked `npm pack` bundles of 0.32 and 0.33 and reconciled name by name: 28 on each side, `added: []` / `removed: []` ⇒ this version **adds no event kind**, this site's three whitelists and the exemption table change zero, and the reconciliation test goes green on the spot); **this list is parsed from the installed engine source by `portal/test/event-surface-contract.test.js`, no longer hand-copied**), whereas this site's three whitelists (the frontend `EVENT_TYPES` / the frontend `HISTORY_REPLAY_TYPES` / §4.4a of this file together with `HISTORY_EVENT_TYPES` in `http.js`) previously recognised only 11 kinds. The write side does not pass through the whitelist (`internal.js` does a direct `INSERT`) ⇒ these 5 kinds **are written into `run_events` every round while the browser receives not a single one of them** (same shape as #371-A: stored in the database, unreadable). Reconciliation tests: `portal/test/event-surface-contract.test.js` (parses the union type from the **installed engine source**; upstream changing the union, this site deleting a listener, an exemption without a written reason, or a decision missing for an event really sent outside the union all turn it red) + `portal/frontend/src/composables/engineEventSurface.spec.ts` (behaviour surface: reachable / replayable / copy does not invent data) + `runner/test/engine-notices.test.js` (the LOG half). **When a kind is added, the three places must be synchronised, and a decision of the `run_outcome` kind ("reachable but not displayed") must be written into the exemption table.**
> - Kinds 1~8 are a **verbatim pass-through of erix `LoopEvent`** (spec §10.1: "`type: same as LoopEvent`"), mapping one-to-one onto the LoopEvent union at erix-agent v0.3.5 `src/loop.js:533` (8 kinds, contract anchor in principles §6). **When upstream additively adds a LoopEvent subtype the host passes it through verbatim**, and the frontend stays compatible by applying the "ignore unknown types" rule (spec §13.2-3 additive principle).
> - The field shapes of kinds 9/10/11/13 are already anchored in spec §10.1 (**kind 14 `attempt_killed` is a host-added event outside the spec, spec §10.1 does not have it, and the fields are as per this table** —— an additive new type does not break the upstream contract, §13.2-3) (`{text}` / `{termination, usage, compaction_stats}`; for kind 11 the spec writes `{type:"tool_call_delta", ...}`, the fields above are completed on the host side). **Note (the #21 audit decision ②)**: spec §10.1 once wrote `compaction_stats` (this decision deletes it along the way); the field has no pass-through implementation anywhere in the host chain (`runner/`, `portal/src/`) and the U2 terminal-state payload does not carry it —— this table and §9.6 both describe the **actual field set** `termination` / `usage` / `rounds` / `final_text` (+ `attempt`, and `error` on failure), and no longer reference `compaction_stats`.
> - `termination` is an **object** `{reason, detail?}` (`persistence_failed` additionally carries `operation`/`phase`/`sideEffect`), and the `reason` value set follows the `runToolLoop` return-value contract of erix-agent 0.18.0: <!-- DRIFT:termination-reason:begin -->`reason ∈ {end_turn, no_tool, stall, max_rounds_cap, judge_done, continuation_exhausted, final_guard_unverified, aborted, failed, persistence_failed}`<!-- DRIFT:termination-reason:end --> (basis: the 9 values of the typedef at `src/loop/orchestrator.js:511` + the `persistence_failed` at `:973-990`; the single-source-of-truth constant lives in the frontend `lib/terminationReasons.ts`, aligned item by item with §4.1 and `docs/data/model.md` §1.7). Host mapping (**issue #212 correction**: in 0.18.0 failure/abort go through `fail()` which **throws an exception**, and the full termination hangs on the error): runner **passes `err.termination` through verbatim** without exception, and only falls back to `aborted`/`failed` when the engine supplied nothing (`runner/worker.js` catch + `runner/lib/termination.js`) —— so an engine failure can be `failed` **or** `persistence_failed` (the snapshot did not reach disk, crash recovery may repeat side effects, semantically the heaviest), a user-initiated stop → `aborted`; a normal end → `end_turn` (or `no_tool` / `judge_done` etc.). The frontend has **two** sets, do not mix them up again (issue #236): ① the **functional** `RUN_FAIL_REASONS` contains `failed` / `max_rounds_cap` / `aborted` / `persistence_failed` / `final_guard_unverified` —— it decides "retry the previous message" (#261B) and "fetch history again after the terminal state" (#306), and **`aborted` is still inside it**; ② the **UI grading** `RUN_TERMINATION_SYSERR_REASONS` = ① minus `aborted` (**derived** from ①, not hand-copied) —— only it decides whether the terminal row is painted red: `failed` / `max_rounds_cap` / `persistence_failed` / `final_guard_unverified` are red, the rest (including `aborted`) are neutral. Reason: the user pressing "stop" is not a fault (#236 §1). **The live `run_end` and the synthesised history item `run_termination` (§4.4a-2) share this one grading rule and the same native-language label table** (`RUN_END_LABEL_REASONS`; every reason except `end_turn` has a zh-CN/en label; an unknown reason falls back to the raw text). **From erix-agent 0.18.0 on (upstream #176)**, a terminal state with `reason === "failed"` additionally carries the additive field `errorCode`: the engine exposes the classification code already present on the error verbatim (`timeout` / `rate_limited` / `auth` / `server` / `checkpoint_failed` / …), or `unknown` when there is no classification code, and **the value domain is defined by the engine**; station passes the engine termination through verbatim, so it is already delivered with zero runtime change (basis: `src/loop/termination.js:43-57`, called at `orchestrator.js:981-984`), and the frontend neither interprets its semantics nor adds a new enum. **If the host needs to distinguish extra UI semantics such as "cancelled", that is a display state the host derives from `cancel_requested_at` + `termination.reason`, and it must not impersonate an engine value.** **From erix-agent 0.30.0 on (upstream #661) one new error code `summarizer_failed`**: when `fold-llm`'s LLM summariser fails (rejects / throws / times out / returns empty text) it is **no longer silently degraded into a statistical summary**; instead `KitError("summarizer_failed")` is thrown ⇒ the run ends with `termination.reason === "failed"` / `termination.errorCode === "summarizer_failed"` / `error.code === "summarizer_failed"` / `retryable: false` (the attribution class sits on the **exception**'s `details.kind`: `timeout` / `context_window_exceeded` / `empty_summary` / `error`). The failed fold **leaves not a single key behind**: no `compaction` event, the round record carries no `foldedFacts` for that fold, and the fold watermark does not advance. Three host-side rules: ① the frontend turns it into human language (`RUN_ERROR_CODE_LABELS` in `lib/terminationReasons.ts` → `stream.event.runErrorCode.summarizerFailed`, **no new UI structure**: still the existing red `.syserr` + the `code=summarizer_failed` suffix); ② runner logs one warn (`lib/engine-notices.js#summarizerFailureNotice`, the copy states plainly "this is a failure, not a degradation"); ③ the fold banner **no longer carries** a "summary degraded" suffix —— `foldSummary.degradeKind` / `degradeReason` / `degraded` have no production path left in 0.30.0, and this site's branches that read them have been deleted (criteria: K9 of `runner/test/compact-knobs.test.js` + the reverse assertion in the frontend `useEventStream.spec.ts`).
**issue #370 adds one host-side additive field**: `detail === 'steered'` (an abort caused by steering at a round boundary; `reason` stays `aborted` and the value set changes by zero; runner only fills in detail, and **does not overwrite a detail the engine already gave**). Its sole use is on the **functional** side: an abort caused by steering does not light up "retry the previous message" (the user just said "continue with this sentence", so offering "resend the previous message verbatim" is a regression, and it would also push out the steering they just queued). ⚠ **It does not enter the red set and does not change `RUN_FAIL_REASONS`** (that set also governs "fetch history again after the terminal state", #306).
> - **The complete assistant message is not emitted as its own event**: the frontend concatenates the `assistant_delta` stream to render the bubble; the persistent conversation content after the run ends is authoritative in the `messages` of `GET /api/sessions/:id` (`run_events` is a streaming log, `messages` is the conversation humans read, the two layers are not mixed, spec §9.2).
> - The appearance of an approval request is expressed through the `judge` event (`action` indicates approval is required) + the `GET /api/approvals` list; no separate event type is set up.
> - **Kind 14 `attempt_killed` is a host-synthesised event** (issue #288 defect B + #292, implemented in `releaseRun` and `reapExpiredRuns` in `portal/src/internal.js`): the fact "the worker was killed → requeued" was previously **completely invisible** to the user (the requeue branch only modified `run_queue` + `audit_log`); the user only saw the same tool card light up 3 times and in the end got one cause-less `attempts exhausted`. The rules:
>   - **Two production paths, one payload shape** (the frontend does not need to know a "source" field): **① release reporting** —— agentd is still alive and additively carries `killed_by` / `silent_ms` on the U12 release, and portal synthesises it in the same transaction in the requeue branch (may carry `silent_ms`); **② reaper synthesis** —— **the reporter itself is dead too** (agentd killed / container `docker kill` / OOM / network cut ⇒ not one release will happen), and only the reaper, running one round every 15s after the lease (90s) expires, moves the `claimed` rows back to `pending`. **Path ② is the most common shape of a real crash**, and #288 built only ① ⇒ such requeues stay invisible to the user (= the defect body of issue #292). **Fixed fields of the reaper form**: `killed_by:'crash'` (no way to tell a watchdog kill from a genuine crash, so the conservative crash), `reason:'lease_expired'` (an open value, **no new error code invented**), **no `silent_ms`** (no report means there is no such number; writing 0 or inventing "an estimate since the last heartbeat" are both disguise), **no `next_retry_in_ms`** (after the reaper it relies on immediate re-claiming, there is no self-set backoff duration). The two paths share the same idempotency key ⇒ even if "the reaper writes first and a late release reports afterwards", only one row lands for the same attempt.
>   - **Only the `requeued` branch writes it**; neither `cancelled` (a user-initiated stop) nor `failed_max_attempts` (exhausted) writes it —— the former is not a kill, and the latter's terminal state is carried by `run_end` (avoiding two displays of the same fact). Both paths follow this rule (the reaper's cancelling / exhausted branches also do not write it).
>   - **Idempotency key** `client_event_id = <run_id>:attempt-killed:<attempt>` + `ON CONFLICT (run_id, client_event_id) DO NOTHING` (following the precedent of the synthesised `run_end` in §9.6/#277, `<run_id>:final:run_end`; U12 release is at-least-once, and a retry must not write a second row). The second segment uses `attempt-killed` rather than a number, so it naturally never collides with the `<run_id>:<attempt>:<count>` namespace the worker reports (§9.4). When no row is actually inserted (a replay) **nothing is pushed over SSE either** —— the UI will not show two retry rows; the cost is that the replay burns one seq for nothing, which is a legitimate gap already ruled on in the §5.1 implementation note (clients must not treat skipped numbers as the reconnect criterion).
>   - **Zero event surface**: when `killed_by` is absent or is not one of `{watchdog, crash}` (an old agentd, and releases of the kind `fork_failed` / `prepare_cwd_failed` / `run_data_failed` where "a worker never even started") ⇒ **not a single `attempt_killed` is written**, and **no 400** (an additive field must not break an old agentd). `reason` is a free string (§9.11, no enumeration whitelist), so the new value `watchdog_silent` is usable out of the box.
>   - **Replayable**: it has entered the §4.4a history-replay whitelist and the frontend `HISTORY_REPLAY_TYPES` (pushed over live SSE, and it must still be there after a refresh).
> - **Kind 15 `tool_replay_decision_required` is an engine additive event; this site merely wires it up** (issue #288 defect C, implemented by `runner/worker.js` passing `replayPolicy: 'per-tool-declaration'`):
>   - **Why it is needed**: previously a resume would **re-execute from scratch the pending tools with "`tool_use` present, `tool_result` missing"** (on real hardware: the same `call_id` appeared 3 times as `tool_use` in `run_events`). `shell` runs **non-idempotent** commands such as `kill`ing old processes / restarting the backend / re-running tests, and every round really flipped the table once more. Now pending tools are not replayed, and this event is the only explanation to the user of the fact "it was not replayed".
>   - **It always appears paired with one `tool_result`** (same `tool_call_id`, `ok: false`): the tool card lights up as failed + one extra neutral separator row. **No new UI structure at all** (the frontend goes through the existing `onSep` separator row), and **no new runtime semantics**: it changes no run state and does not enter `RUN_FAIL_REASONS`.
>   - **Neutral copy** (not an error row): the engine not replaying does not equal failure —— once the model gets the explanation "it was not replayed" it may decide to re-run on its own. So the frontend does not write `.syserr`.
>   - **Replayable**: it has entered the §4.4a history-replay whitelist and the frontend `HISTORY_REPLAY_TYPES`; together with the frontend's live named listener `EVENT_TYPES` the three places must exist at once (**adding only one side gives either "not received live" or "gone after a refresh"**; this branch has already proven it with a mutation).

> - **Kind 16 `persistence_error` is a "host not wired up" type of defect** (issue #371-A, 2026-10-24): the engine has always been reporting persistence failures from
>   `diagnostics.error`, while this site's `runToolLoop` arguments **never once contained `diagnostics`**, only
>   `onPersistenceError` (which only gets hold of an `Error` object, and only drops one IPC warn log) ⇒ in the real system `run_events` had
>   **0 rows** of that type (2026-10-24 `SELECT count(*) … WHERE type='persistence_error'` [measured]); non-fatal degradations were all invisible:
>   the run is green, there is text, and the UI shows no hint at all. **Do not read this as "the engine only has it from 0.25.0"** —— the channel and `fatal:false`
>   already existed in the pinned 0.23.0 (`orchestrator.js:873` / `:895`); this site simply had not connected it.
>   The regression lock is split across two files: `runner/test/persistence-error-channel.test.js` (① run a real engine once to pin "the channel and the field names
>   are real" ② the `loopEventPayload` mapping ③ a source-level "the wiring is still there" sentinel —— **① passes diagnostics itself, so removing this site's
>   wiring turns only ③ red**) and `portal/test/persistence-error-visibility.test.js` (synchronisation of the three sets + this document from the same source).
---
> - **Kind 17 `queue_update` is a state frame, not a history event** (issue #370, implemented by `notifyQueueUpdate` / `notifyQueueUpdateForSession` in `portal/src/internal.js`):
>   - **Why it is not persisted into `run_events`**: the envelope requires `run_id NOT NULL`, and **at the moment of enqueueing there is no run at all** (the run the steering interrupts is a different one). Forcing it in means inventing a fake run id; putting "the queue" into "history" also misjudges the nature —— the queue is **state** (what has not been sent out right now) while history is **what happened**. State must be reconstructable, so the truth is placed in the `queued_inputs` table, and the snapshot is supplied in full by `session.queued_messages` in the end note of §4.3a.
>   - **Therefore it enters neither the §4.4a history whitelist nor the frontend `HISTORY_REPLAY_TYPES`**, only `EVENT_TYPES` (live named listening). After a refresh the queue bar does not disappear because the detail snapshot fills it in, not because of SSE replay. The symptoms of missing one of the three sets differ (already proven in #288): missing `EVENT_TYPES` = not one frame received live; wrongly entering replay = a seq-less frame pollutes the watermark.
>   - **The payload is always a full snapshot** (not an increment) ⇒ the frontend **overwrites** its local queue wholesale, which naturally removes double sends and naturally keeps multiple tabs consistent. Optimistic enqueueing only removes the window of "clicked and nothing happened", and is superseded as soon as the authoritative value arrives.
>   - **Why `delivered_run_id` is required** (a defect caught in review): this site's frontend has only two ways of learning "this session has an active run" —— the response of its own POST, and `active_run_id` in the session detail. **Queue delivery uses neither** (portal calls `postMessage` itself). Without this field you get: the old run's `run_end` arrives ⇒ runtime state is cleared ⇒ the new run is running but the status bar shows idle; worse, the new run's own `run_end` is judged "not the current run" because `d.run_id !== activeRunId` and **the whole row is dropped** (the final text never refreshes, history is never re-fetched). The frontend's criterion for taking over is `activeRunId == null` —— **do not snatch away another run the user is already watching** (the start moment is unknown ⇒ momentum `startedAt=null`, the rule matches "opening a session mid-way" word for word, so no fake duration "counting from when I saw it").
>   - `blocked` is a **machine code**; the frontend speaks it via `queued.blocked.<code>` (#294: the server sends only codes, never sentences). It is the reason code for "this run ended and this sentence **was not delivered this time**", **not an interface failure**: the queue row is not consumed (still `pending`) and the next terminal state will try again. **The frame-emitting surface is pinned code by code (#805, criteria in `portal/test/queued-inputs.test.js`) —— it is not "every reason reaches the UI"**:
>     - `not_deliverable_at_terminal` ⇒ **sent**. The user said something and the system decided on the spot not to deliver it this round (the user pressed stop / the run is failed / rounds exceeded …), and **it will not automatically retry until they can see it**; without the frame all they see is "there is still 1 item in the queue" with nobody explaining it.
>     - `container_not_running` ⇒ **sent**. The container did not come up, agentd is absent, nobody claims ⇒ it stays in the queue and the reason is stated (a queue entered on Friday is only delivered on Monday; without saying so it is "the message got lost").
>     - `deliver_failed` ⇒ **sent**. After claiming, `postMessage` failed; it has been returned to `pending`, and the user can retrieve it and resend.
>     - `claimed_by_other` ⇒ **not sent** (a decision, not an omission). The claiming CAS being beaten by another terminal state elsewhere is a **normal handshake**; the winning side itself pushes a frame carrying `delivered`; pushing one more here would only make the reason flash on the UI and vanish again.
>     - The session is archived / deleted ⇒ **not sent and there is no code** (there is no recipient). `drainAfterRunTerminal` does `return null` directly for `session_status <> 'active'` and never reaches the decision point ⇒ on the UI the queue for this session simply does not exist.
>   - The frontend `QueuedInputsBar` validates the key with `te()` before assembling it (#805): when vue-i18n lacks a key it falls back to the **key name**, and handing a bare key such as `queued.blocked.xxx` to the user as copy is worse than one missing translation; for an unknown code the whole row is not rendered.
>   - **The queue bar is expanded by default (#816)**: the collapsed state leaves only a count, and users who cannot see what they queued will think their words were lost (the theme of this section). So the initial value of `expanded` is true; collapsing manually is valid only within the current session, and **switching sessions resets it to expanded** (the same rule as `foldPanelOpen` in `WorkbenchView` —— the view does not follow the session).
>   - **At most 2 lines of body per item (`line-clamp-2`), and only the first 2 items are shown**; the row from the 3rd item on is entirely **numbered buttons** `3 4 5 6 …` (1-based, **one numbering shared across steering / follow-up**, the order is `[...steering, ...follow_up]` = the snapshot order, the frontend does not re-sort; if the width is insufficient it wraps, **it does not shrink into "+N"** —— "+N" squeezes a clickable entry into a single number). Clicking a number = **expand that one item only** (click again to collapse, click another to switch to it); hovering a number = a **floating layer** showing that item's full text (absolutely positioned, changes no layout and shoves nothing below it).
>   - **The body is the original text verbatim; no summary is generated at all**: the row, the expanded row and the hover floating layer all render `queued_inputs.content` directly; truncation is CSS only (`line-clamp-2`), and what the floating layer gets back is still that same original text.
>   - **Not one of them is discarded**.


## 6. Error semantics in depth

### 6.1 LLM quota exhausted → `rate_limited` (429)

Path (spec §11.4): the LLM gateway returns 429 → erix classifies it as `KitError(rate_limited, retryable)` → the host side shows **a friendly notice, and no automatic retry that would keep burning quota**.

The contract surface shows up in two places:

| Scenario | Behaviour |
|---|---|
| Quota exhausted **while a run is executing** | the run fails: the `run_end` event carries `error: { "code": "rate_limited", "retryable": true }`, the run `status → failed`, and the `error` of `GET /api/runs/:id` is queryable at the same time. The frontend shows "the LLM quota is used up, please ask the administrator to top it up or try again tomorrow", **no automatic retry** |
| Calling `POST .../messages` **when the quota is already known to be exhausted** | portal rejects it straight away with `429` `rate_limited` (no run is created); the response carries `Retry-After` (if the gateway supplied a reset time) |

portal's own rate limiting (login brute-forcing and the like, §2) also uses `429` `rate_limited`, with one unified `Retry-After` semantics.

### 6.2 `checkpoint_failed`

> ⚠ **Status (erix-agent 0.33.0, issue #530 / upstream #838): this code is retired and is no longer produced.**
> the run snapshot is retired wholesale (the engine no longer reads or writes `<runId>.snapshot.json` and no longer calls `saveRunSnapshot` /
> `loadLatestRunSnapshot`); the two `persistence_error.phase` values that used to throw this code,
> `checkpoint_before_tool` / `checkpoint_after_tool`, are retired with it (the comment in 0.33.0 `src/loop/termination.js`
> itself already spells this out); the `errors.checkpoint` counter is kept but is permanently `0`. This subsection and that row in the §6 table below are
> **not deleted**, for two reasons: ① `runs.error_code` rows written before 0.33 already carry it, and the retry verdict is
> **made while reading the old ledger** ⇒ the entry in the retryable-code set (`RUN_RETRYABLE_ERROR_CODES` / `runner/lib/termination.js`)
> is **kept**: removing it would re-judge historical runs that should have been retried as non-retryable; ② until the old transcript rows are archived,
> this subsection is still the explanatory document for reading old runs. ⇒ new runs never see it again; in old runs it still counts as retryable.

Spec §9.3 fail-closed semantics: checkpoints must come in pairs (save + load); writing a checkpoint before the tool executes fails → the engine throws `checkpoint_failed` and **the task fails outright** (not an HTTP error). (From 0.33.0 on this is **historical behaviour**.)

The contract surface:

- the run `status → failed`, `run.error = { "code": "checkpoint_failed", "retryable": true, ... }`; the `run_end` event carries the same `error`.
- **the host store adapter must recognise `checkpoint_failed` as retryable and wrap it in a retry** (spec §9.3-2, erix ≤0.3.5 has no built-in retry, the 3 backoff attempts are in runner-integration §9.2); once the retries are exhausted it passes through → the run's terminal state is `failed`.
- **`checkpoint_failed` is terminal and does not auto re-claim** (A3 finalised, model.md §2.9 / runner-integration R20): it is the engine's fail-closed verdict when the checkpoint write before/after tool execution fails (**not** a process crash); while the storage fault persists a re-claim only replays in place, so it goes straight to the terminal state `failed`; after the terminal state it cannot be resumed.
- **Recovery wording (frontend hint)**: "the task was aborted by a platform storage fault; the progress already persisted (the **ledger** transcript/rounds) was not lost, please resend shortly"——**resending the message = a new run** (`POST /messages` produces a new run, there is no cross-run resume in this phase); **recovery of the same run = re-claim** (only the process-crash case: after the lease expires a re-claim picks up the same run, `resume:true`, `attempt > 1`, continuing from the newest checkpoint, runner-integration §6.4).
- ~~⚠️ awaiting the decision-maker's confirmation~~ **finalised (D2')**: storage is plain DB (Postgres); the "local file first + asynchronous DB replication" decorator is not adopted; the central-DB jitter risk is compensated by the retry wrapper of the adapter (runner-integration §9.2), and jitter beyond the retry window makes a running task fail with `checkpoint_failed` (§6.2 recovery wording).

### 6.3 Container unreachable → `container_unreachable` (503)

The platform channel is **entirely outbound** (H-B D-5, issue #5): portal **does not connect to containers on its own initiative**; a container being "online" is evidenced by the agentd heartbeat (15s heartbeat, 3 consecutive losses ≈45s judges it `exited`, runner §4.2). When the container is offline / crashed / network-unreachable:

| Endpoint | Behaviour |
|---|---|
| `POST /api/sessions/:id/messages` | the pull model is the final state (runner §4): the message is `202` as soon as it is persisted, not depending on the container being online (it claims by itself once the container recovers); only the push-down path (⚠️ awaiting the decision-maker's confirmation) depends on reachability synchronously, and on failure returns `503` `container_unreachable` (`retryable: true`) and **does not produce** any message/run record |
| `POST /api/sessions/:id/stop` | still returns `200`: `cancel_requested_at` is a DB marker (spec §10.3), and once the container recovers the runner polls it up and terminates; nothing errors because of this. **#277 addition**: stopping a `queued` run (never claimed) does not wait for the container——portal converges it directly to `finished` in the same transaction (`aborted` / `cancelled_before_start`) and dequeues it; the reconciliation fallback for a dead container on the `running` branch is still uncovered (next slice) |
| `POST /api/projects` (writes `ports.json`) | **does not depend on the container network**: portal writes the host bind mount directly (H-B D-6, issue #7), unaffected by whether the container is online |
| SSE / GET class | unaffected——the events and the state both live in the DB (principle three); with the container dead the history is still viewable |

⚠️ awaiting the decision-maker's confirmation: for task dispatch a single machine may use push first, and the pull model (long-polling to claim `run_queue`) is the final state (spec §10.3). The first row of this table is described per the **pull model (final state)**——the message is `202` as soon as it is persisted, not depending on the container being online; only when implemented as push dispatch does `POST .../messages` depend synchronously on container reachability (the "only push dispatch" branch of the table above). The contract's response schema is unchanged; only the conditions under which the error appears change.

### 6.4 run-level error code summary (`run.error.code` / `run_end.error.code`)

| code | retryable | Meaning | User-facing prompt wording |
|---|---|---|---|
| `rate_limited` | yes (after manual intervention / delay) | LLM quota exhausted (§6.1) | quota used up, do not auto-retry |
| `checkpoint_failed` | yes | checkpoint write failed, fail-closed abort, terminal state (§6.2) | storage fault, resending produces a new run |
| `container_exited` | yes | the container exited while the run was in progress, and portal sets the terminal state once `attempts >= max_attempts` (used up) (otherwise the lease-expiry re-claim path applies, which does not go straight to a terminal state, runner §6.4) | container abnormal, the platform is recovering |
| `max_attempts_exceeded` | no | attempts used up (default 3, schema.sql `run_queue.max_attempts`), U12 release / the reaper set the terminal state (§9.11). **#288 onwards**: when synthesised by release, `run_end` may additively carry `last_reason` / `last_silent_ms` (the reason of the last kill); **#292 onwards**: when synthesised by the reaper it likewise additively carries `last_reason` (fixed `lease_expired`), but there is **no `last_silent_ms`** (the reporter is already dead, that number does not exist). This code is **unchanged verbatim**; the frontend still renders by this code and need not know these new keys | several attempts failed, please resubmit manually |
| `spool_full` | yes | the event spool is full and the in-memory queue is full too, so the worker fails deliberately (runner §7.5) | event channel congested, resending may continue |
| `cancelled` | no | the user stopped it deliberately (here `termination.reason` is `"aborted"`, `error` is usually `null`; this code is only a fallback) | — |
| `internal` | no | unclassified engine/host error | contact the administrator, include the run_id |
| `timeout` | yes | upstream LLM request timeout (erix-agent `KitError`, `src/providers/errors.js:1`) | upstream jitter, resending is fine |
| `server` | yes | upstream LLM 5xx / invalid response body (same as above) | upstream failure, resending is fine |
| `disconnect` | yes | the upstream streaming connection was interrupted (same as above) | network interruption, resending is fine |
| `aborted` | no | the user stopped it deliberately (`termination.reason='aborted'`; when the signal is already aborted the worker always reports with this code) | — |

> **The `retryable` criterion (issue #212, aligned with upstream)**: the worker's criterion = the upstream error object explicitly has `retryable === true` **or** the error code belongs to the upstream retryable-code set <!-- DRIFT:run-retryable-error-code:begin -->`retryable ∈ {timeout, rate_limited, server, disconnect, checkpoint_failed}`<!-- DRIFT:run-retryable-error-code:end --> (= upstream `erix-agent/src/providers/errors.js:1` `RETRYABLE_CODES` + `checkpoint_failed`, which is documented as retryable). Previously the worker had a hand-written half list (recognising only `checkpoint_failed` / `rate_limited`), `timeout` / `server` / `disconnect` were misjudged as non-retryable. The single source of truth for the code set is the constant in `portal/frontend/src/lib/terminationReasons.ts` (`RUN_RETRYABLE_ERROR_CODES`); the runner-side runtime mirror is in `runner/lib/termination.js` (`RETRYABLE_ERROR_CODES`, the FDE image only COPYs `runner/*`), and both are aligned item by item with the table above by `portal/test/termination-contract.test.js`.

> **A bare upstream 404 = a wrong path, not a wrong model (issue #802, read-side copy)**: when `error.code === 'not_found'` and `error.message` (whitespace stripped) matches `^404\s+page\s+not\s+found\b` (case-insensitive), that sentence is **the default body of Go `http.NotFound`**——it proves the request hit a **path the gateway does not serve at all** (typical cause: the bound `base_url` lacks the `/v1` prefix), and **has nothing to do with "the model does not exist"**; the UI renders it as `stream.event.runErrorCode.llmEndpointNotFound` (one actionable plain sentence pointing at `base_url`).
>
> - **Why two conditions on `code` + `message` instead of looking only at `code`**: the engine's `src/providers/errors.js` crushes **all** 404s into `not_found` (the upstream body is placed verbatim in `message`), so the meaning lives entirely in the body. Judging by `code` alone would also mislabel "the model/resource really does not exist" (`model xyz not found`) as "the path was typed wrong", pointing the user at the wrong troubleshooting direction——that is worse than a bare 404. Neither condition may be missing. The criterion: `isGatewayMuxNotFound` in `portal/frontend/src/lib/terminationReasons.ts` (test cases: `terminationReasons.spec.ts` in the same file, two cases each pinning one direction).
> - **This is read-side copy: it changes neither the contract nor the engine**: the value range of `error.code` is still defined by the engine (the wording of the table above and of the §5.3 note is untouched by a single character), and station adds no code value and rewrites none; the backend and the runner have zero changes. The mapping lives in `runErrorText` (it returns `{labelKey, raw}`; `labelKey === null` ⇒ the original words are passed through as before, no invented translation, no swallowed information), and **no `t()` is called inside the lib** (this file is read directly with node by `portal/test/termination-contract.test.js`, so vue-i18n cannot be dragged into it).
> - **Both consumer surfaces share one copy**: the red `.syserr` line in the stream (the `run_end` branch of `composables/useEventStream.ts`) and the **desktop notification** (`notifyRunEnd` → `workbench.notifyFailed` in `stores/workbench.ts`) both go through `runErrorText`——changing only one surface gives you "two surfaces talking past each other" (the interface speaks human words, the notification says `404 page not found`). The historical synthesised item `run_termination` has only `termination.errorCode` and **no** `error` envelope (the message is unavailable), so it can only look up `RUN_ERROR_CODE_LABELS` by code, and this 404 mapping does not apply on that path (it still shows `code=not_found` there).

---

## 7. ⚠️ Awaiting the decision-maker's confirmation, aggregated (every annotation appearing in this document)

| # | Item | Current lean (principles §4) | Impact |
|---|---|---|---|
| 1 | ~~Q7 portal tech stack~~ ✅ settled: (a) zero-dependency `node:http` + a native frontend (principles §4; landed in WP1) | — | implementation notes only, **irrelevant to any contract shape** |
| 2 | `BASE_DOMAIN` (affects the example URLs and the host the cookie is valid on; **#57 settled: the semantics are the umbrella domain `fde.<registerable domain>`, currently taken as `fde.erix.vip`; the code's default fallback is `localhost` (starting the server locally, no umbrella-domain prefix)**) | env §1 | §0 / §2.5 / fde-platform §8.5 |
| 3 | P1 authentication = local accounts + mandatory TOTP (OIDC deferred to P2; **current state**: accounts with no registered TOTP pass straight through on the passphrase, see §2.1) | env §4 / Q3 lean (a) | §2.1 |
| 4 | Q5 port tiering | **decided** (migration `0018` adds a third value `fde`, the FDE host-level number pool is live; `project` only for existing stock) | §4.7 (historical), §4.7a (in service, always `fde`) |
| 5 | task dispatch push→pull evolution | **the pull model is the final state**; push is only deferred as a P2 optimisation (⚠️ awaiting the decision-maker's confirmation, not made the default contract) | §6.3 (the conditions under which `container_unreachable` appears) |
| 6 | the accounting basis of `run.cost` | depends on Q1/Q4 | §4.1 (P1 may be `null`) |
| 7 | the TTL in seconds of the preview ticket | **60s** | §2.8 |
| 8 | the TTL of the preview session (server-side grant) (does it renew while rolling) | **15min, rolling** (#997: the rolling happens only on the server-side `expires_at`, the cookie carries no `Max-Age`) | §2.7 / §2.8 |
| 9 | how the cookie is switched during development | `COOKIE_PROFILE=prod\|dev-http` | §2.5 (already landed in env §10) |
| 10 | argon2id parameters / passphrase length floor | `m=19MiB,t=2,p=1` / length ≥ 12 | §2.9.4 |
| 11 | upper bound on the number of local admins | 1~2 (or tightened to 1) | §2.9.1 |
| 12 | the two criteria of the #234 cross-site write-request defence line (**settled**, work order `feat-261013-01`, the criterion correction is in the rework on that same branch): ① **compare only the authority, not the scheme** (during a mixed http/https deployment nothing may be killed by mistake, the scheme is only used for default-port normalisation); ② **calling the portal API from a page on the preview host is rejected** (only after the rework does this item really hold: the preview host and the portal share one registration domain ⇒ SFS is `same-site`, and `same-site` is **not passed straight through**, it falls to the Origin comparison and is rejected; under the old implementation it would have been passed by criterion b, so item ② existed in name only. The criterion: the preview application should never have called the portal API, and under #212/#263 the read path was already cut, so this is not a regression)——item ② is **a change visible from the outside**, so deployed preview applications that still make the old calls must be told | §1.2 / §2.5 / §2.11 |

---

## 8. Frontend mock guidance (acceptance anchors)

When the frontend develops on this document alone:

1. generate mocks for all responses per the schema of this document; the error branches are covered one by one per the `code` tables of §1.2 / §6 (at least: `unauthorized` / `not_found` / `run_in_progress` / `rate_limited` / `container_unreachable` / `checkpoint_failed` via the run details).
2. SSE mock: send events type by type per the §5.3 list, with `id` increasing; after a simulated drop, reconnect carrying `Last-Event-ID` and verify that no catch-up emission is missed (the frontend half of the P2 acceptance).
3. a message with `messages.synthetic: true` must have its own visual marker (spec §9.2 red line).
4. a preview URL is always taken from the `PortAllocation.url` field; stitching the domain together is forbidden (spec §8.1 same-origin principle).
5. **The mock baseline of the capability-bit fields (#472 slice A)**: when mocking the `user` of `GET /api/me` and of the two login endpoints, **the four shapes must be identical** (one single construction point, see "The four user DTO paths have identical key sets" in §2.6); `file_upload_enabled` must be able to produce **three** responses: `true` / `false` / **the key absent** (both the three-state UI and the button show/hide criterion of slice B lean on these three cells; mocking only two states never exercises the "unknown" cell).

---

## 9. Internal endpoints (internal): container → portal

> **Implementation status (WP3a, 2026-09)**: the U1–U12 of this section + `GET /stream` are implemented by `portal/src/internal.js` (pure DB logic) + the `portal/src/http.js` routes (Bearer token authentication + `X-Claim-Token` lease validation), and are [measured] on a real machine by `portal/integration/wp3a-e2e.mjs` (claim/state machine/event seq/re-claim/concurrent claim/SSE downstream/mock gateway injection chain). **U13 (run terminal-state artifact upload, issue #64 R1) is implemented alongside `portal/src/artifacts.js`**: body = the tar.gz byte stream + `X-Sha-256`, and because the lease is already released after the terminal state **X-Claim-Token is not validated** (authentication = per-container token + ownership check of the run), the size cap is `ERIX_ARTIFACT_MAX_BYTES` (default 20MB), it lands as `ERIX_ARTIFACTS_ROOT/<runId>.tar.gz` + writes the `artifacts` table (`manifest` jsonb, migration 0005). Two implementation rulings against the contract: ① U7 recall is implemented as a minimal substring scan (it does not return 501); ② the read endpoints (U6/U7/U11; ~~U9~~ retired with #640) **relax the lease validation after the run reaches its terminal state** (the terminal state stays readable, consistent with §9.7/§9.8 "a terminal run is still readable")——a non-terminal run still validates `X-Claim-Token` strictly. The fold update of U5 (same dedupKey, `folded` false→true) counts as a legitimate UPDATE (runner §9.3).

> The single source of truth of this section is [`../design/runner-integration.md`](../design/runner-integration.md) (below: "runner §x") §4 (the portal ↔ agentd protocol), §7 (event batching and seq), §9 (the store adapter contract), §11 (the credential model); the companion data tables are in [`../data/schema.sql`](../data/schema.sql) (`run_events.client_event_id`, the `run_queue` lease fields, `transcript_rounds.record`) and the [spec](../design/fde-platform.md) §10.3. The endpoint numbers U1–U12 map one-to-one onto runner §4.2.
>
> ⚠ **The numbering hole has a reason (issue #640)**: the run snapshot family (U8/U9 and the matching session-side endpoints) is
> no longer called by the engine since erix-agent 0.33.0 ⇒ the four endpoints were deleted and the tables were dropped by migration `0041`, **the numbers are not recycled** (U8/U9/S3/S4
> these numbers are still cited in historical PRs and old runner logs). An old agentd that still hits those paths gets `404 not_found`.

Three key points:

- **Exposed to the container through Traefik (H-B D-5, issue #5)**: the endpoints of this section are reachable at `https://station.<base>/api/internal/*`——inside the container `station.<base>` resolves to the bridge gateway IP of this FDE (`--add-host`), and Traefik (host:443), after restricting the source by `ipAllowList` (derived exactly from `fde_networks`, one `/29` or `/28` per `subnet`, topology.md §5.1), loops back to portal `127.0.0.1:8080` (topology.md §4-L3/§5). portal does no forwardAuth for the `/api/internal` prefix (authentication relies on the per-container token, and the audit is written by the endpoints themselves into `audit_log` for the key actions). The only caller is `station-agentd` inside the FDE container (runner §4.1).
- **Authentication**: every request carries `Authorization: Bearer <per-container token>`. The full lifecycle (model.md §1.4 / `api_tokens`): portal **generates the plaintext** when it creates a container or rotates it, the plaintext is **used only to inject the container env `ERIX_STATION_TOKEN`** and **is held only by agentd** (removed from the env when forking the worker, runner §3); the DB **stores only the hash** in `api_tokens` (`kind='container'`, `container_id`, `token_hash`), and records revocation via `api_tokens.revoked_at` / `containers.revoked_at`——portal **never fetches the plaintext back from the DB**. The legacy `containers.runner_token_hash` / `token_generation` / `rotated_at` columns were dropped by migration `0079` (issue #1345). After a rotation (revoke the old `api_tokens` row + insert a new one) or a revocation (`revoked_at` set / container removed / user disabled), the old token is invalid immediately (→ `401 token_revoked`). portal derives `container_id` / `user_id` from the token, and every later `:id` resource is checked as belonging to that container——**a token can only operate the resources of its own FDE, and any overreach is uniformly 404/403** (the same wording as §1.2: no leakage of existence).
- **Background**: the container **does not connect to the DB directly**——every platform-state write (events / transcript / checkpoint / usage / approval / state convergence) goes through the endpoints of this section and is persisted by portal, and the only business writer to Postgres is portal (the decision-maker 2026-09, the issue #3 comment, D1'/D2'). This design replaces the original "the container writes the DB + portal pushes to the container's :3000" scheme (runner §11.2: the container has zero listeners and zero inbound).

**Relationship to the public-endpoint chapters**: the public endpoints of the §0.1 list face **the browser + the session cookie** (§2.5); the internal endpoints of this section face **the container + the per-container token**——the two authentication schemes do not interoperate, a session cookie cannot call an internal endpoint, and a per-container token cannot call a public endpoint either.

### 9.1 Overview

| Item | Value |
|---|---|
| Base URL | `https://station.<base>/api/internal` (inside the container `--add-host station.<base>:<this FDE gateway IP>`, through Traefik host:443, H-B D-5) |
| Authentication header | `Authorization: Bearer <per-container token>` (every request) |
| Lease credential header | `X-Claim-Token: <claim_token>`——carried by the run-level endpoints after claim (U2/U3/U5–U12, including the read endpoints U6/U7; **U9 is retired, #640**); portal validates that "the current valid lease of that run = this token", and a mismatch → `409 lease_lost` (prevents an old agentd from double-writing after a re-claim, runner §4.2/§6.4) |
| Long-lived connections | `GET .../stream` (SSE downstream, §9.12) + a looping `POST .../claim` (long polling, §9.3); the rest are short requests |
| Semantic keynote | **at-least-once + idempotent**: every write endpoint carries a client idempotency key, with a DB unique constraint on the portal side as the backstop; agentd retries every 5xx/network error with unbounded exponential backoff (§9.13) |

### 9.2 Endpoint list

| # | Method + path | Purpose | Idempotency |
|---|---|---|---|
| U1 | `POST /api/internal/claim` | claim a task (long polling, §9.3) | lease + `claim_token` |
| U2 | `PUT /api/internal/runs/:id/state` | run lifecycle signal from the worker (`running`) + host-side terminal-state convergence (§9.6); **not** the retired store snapshot methods (those were deleted in #1347 slice B) | the terminal state is immutable, a repeated submission returns the first result |
| U3 | `POST /api/internal/runs/:id/events` | event batch upload (§9.4) | `client_event_id` unique |
| U4 | `POST /api/internal/heartbeat` | heartbeat + lease renewal + the stop fallback poll (§9.5) | naturally idempotent (overwrite write) |
| U5 | `PUT /api/internal/runs/:id/transcript/rounds/:round` | store: `appendRound` (§9.7) | `UNIQUE(run_id, round)` + `dedupKey` |
| U6 | `GET /api/internal/runs/:id/transcript` | store: `load` (§9.7) | read-only |
| U7 | `GET /api/internal/runs/:id/transcript/recall` | store: `recall` (§9.7; P1 may return 501) | read-only |
| ~~U8~~ | ~~`PUT /api/internal/runs/:id/checkpoint`~~ | **retired (#640)** | any method gets `404 not_found` (see §9.8) |
| ~~U9~~ | ~~`GET /api/internal/runs/:id/checkpoint/latest`~~ | **retired (#640)** | same as above |
| — | `PUT /api/internal/runs/:id/runstate` | store: `saveRunState` / markRunState terminal marker (§9.8a, the 0.9.0 eight-method contract, issue #43) | `runs.run_state` jsonb merge write **retired (issue #1347 slice B)**: endpoint/method deleted ⇒ valid internal auth gets 404 `not_found` (not 405/500); the `runs.run_state` column remains (host knob carrier) |
| — | `GET /api/internal/runs/:id/runstate` | store: `loadRunState` (§9.8a) | read-only; nothing → 204 **retired (issue #1347 slice B)**: endpoint/method deleted ⇒ valid internal auth gets 404 `not_found` (not 405/500); the `runs.run_state` column remains (host knob carrier) |
| U10 | `POST /api/internal/runs/:id/approvals` | create the approval ticket (§9.10) | at most one ticket per tool call |
| U11 | `GET /api/internal/approvals/:id` | the fallback poll of the approval decision (§9.10) | read-only |
| U12 | `POST /api/internal/runs/:id/release` | give up a claimed task deliberately (§9.11) | a repeated release returns the first result |
| U13 | `POST /api/internal/subagent-sessions` | give a `delegate` child run its own session (§9.12a; issue #1288) | idempotent by `child_run_id` — a replay returns the **same** `run_id` and `claim_token` |
| U15 | `POST /api/internal/subagent-control` | delegate **control plane** (list / status / result / tail / cancel) reading the **DB** (§9.12c; issue #1304 M3 T11a) | **read-only**: the only write is `cancel` (sets `cancelling`); the other four don't touch the DB ⇒ naturally idempotent; `cancel` is idempotent per child run id |
| U14 | `PUT /api/internal/git-light` | store the git "end-of-day light" **facts** a low-privilege in-container scanner measured (§9.12b; issue #1274; table = migration `0071`) | **not idempotent by design** (volatile state): CAS on `base_version` — a stale report gets `409 version_conflict` + `details.current_version` and is simply overwritten next round; no `report_id`, no retry queue |
| U13 | `PUT /api/internal/runs/:id/artifact` | **run terminal-state artifact bundle upload** (issue #64 R1, runner §6.6) | `UNIQUE(run_id, kind)`; a repeated upload gets 409 `artifact_exists` (no overwrite) |
| S1 | `GET /api/internal/transcript/:key` | store: `load` (session scope, §9.8b, issue #81 P2) | read-only |
| S2 | `PUT /api/internal/transcript/:key/rounds/:round` | store: `appendRound` (§9.8b) | the `(transcript_key, dedup_key)` partial unique index |
| ~~S3~~ | ~~`PUT /api/internal/transcript/:key/checkpoint`~~ | **retired (#640)** | any method gets `404 not_found` (see §9.8b) |
| ~~S4~~ | ~~`GET /api/internal/transcript/:key/checkpoint/latest`~~ | **retired (#640)** | same as above |
| S5 | `PUT /api/internal/transcript/:key/runstate` | store: `saveRunState` / markRunState terminal marker (§9.8b) | `chat_sessions.engine_run_state` jsonb merge write **retired (issue #1347 slice B)**: endpoint/method deleted ⇒ valid internal auth gets 404 `not_found` (not 405/500); the `runs.run_state` column remains (host knob carrier) |
| S6 | `GET /api/internal/transcript/:key/runstate` | store: `loadRunState` (§9.8b) | read-only; nothing → 204 **retired (issue #1347 slice B)**: endpoint/method deleted ⇒ valid internal auth gets 404 `not_found` (not 405/500); the `runs.run_state` column remains (host knob carrier) |
| — | `GET /api/internal/runs/:id/runstate/status` | store: `loadRunStateStatus`——the read-only channel of the engine run-state **terminal marker** (§9.8c)| read-only; nothing → 204 **retired (issue #1347 slice B)**: endpoint/method deleted ⇒ valid internal auth gets 404 `not_found` (not 405/500); the `runs.run_state` column remains (host knob carrier) |
| — | `GET /api/internal/transcript/:key/runstate/status` | the same, session scope (§9.8c)| read-only; nothing → 204 **retired (issue #1347 slice B)**: endpoint/method deleted ⇒ valid internal auth gets 404 `not_found` (not 405/500); the `runs.run_state` column remains (host knob carrier) |
| R1 | `GET /api/internal/transcript/:key/recovery-rows` | store: `listRecoveryRows` (ledger recovery rows, #500, §9.8c)| read-only; **empty = `{rows:[]}`, never 204** |
| R2 | `PUT /api/internal/transcript/:key/recovery-rows` | store: `appendRecoveryRow` (§9.8c)| `PRIMARY KEY (transcript_key, dedup_key)` + the payload fingerprint |
| R3 | `DELETE /api/internal/transcript/:key/recovery-rows` | store: `clearRecoveryRows` (clearing the stage before a fresh start, §9.8c)| naturally idempotent (`{cleared:false}` = there was nothing) |
| S7 | `GET /api/internal/transcript/:key/messages` | store: `loadMessages` (messages channel, #1347 slice A) | read-only; empty = `{rows:[]}`, never 204 |
| S8 | `PUT /api/internal/transcript/:key/messages` | store: `appendMessage` (#1347 slice A) | `UNIQUE (transcript_key, round, seq)` + partial unique `(transcript_key, ext_id)` + payload fingerprint |
| S9 | `GET /api/internal/transcript/:key/events` | store: `loadEvents` (events channel, #1347 slice A) | read-only; empty = `{rows:[]}`, never 204 |
| S10 | `PUT /api/internal/transcript/:key/events` | store: `appendEvent` (#1347 slice A) | `UNIQUE (transcript_key, event_key)` + payload fingerprint |
| S11 | `GET /api/internal/transcript/:key/folds` | store: `loadFolds` (fold-facts channel, #1347 slice C, optional) | read-only; empty = `{rows:[]}`, never 204 |
| S12 | `PUT /api/internal/transcript/:key/folds` | store: `appendFold` (#1347 slice C, optional) | returns the booked row incl. store-assigned `seq`; `seq` allocated from "channel ∪ round foldedFacts"; `UNIQUE (transcript_key, seq)` + partial unique `(transcript_key, fold_id)` |
| — | `GET /api/internal/stream` | the SSE downstream channel (§9.12) | — |

> usage **gets no endpoint of its own**: it is reported with the U2 terminal payload (§9.9).

### 9.3 `POST /api/internal/claim` (U1: claim a task, long polling)

Request:

```json
{ "capacity": 2, "hold_ms": 30000 }
```

| Field | Type / bound | Description |
|---|---|---|
| `capacity` | integer, `1 ≤ capacity ≤ 64`, optional (default 1) | the number of runs agentd can currently accept again (single-container concurrency cap defaults to 4 ⚠️, runner §13). **Advisory**: portal uses it only for over-issuance bookkeeping, and **does not change the number of responses because of `capacity`**; out of range → `400 validation_failed` |
| `hold_ms` | integer, `1 ≤ hold_ms ≤ 30000`, required | long-poll hold duration (**cap 30s ⚠️**, runner §4.2); out of range / non-integer → `400 validation_failed` |

**Response shape (union, hard-coded)**: this endpoint yields only two outcomes; `capacity` does not change the shape——

- `200`: claimed **one** task (a single ticket object, flat structure below). **At most 1 dispatched per call**; the array form for "dispatching several at once" (`{ "tickets": [...] }`) is a P2 compatibility extension, not enabled this phase.
- `204`: the hold timed out with no task (no response body); agentd immediately starts the next claim.

Response `200` (a task claimed, returns a ticket):

```json
{
  "queue_id": "q_91",
  "claim_token": "ct_3f8a...",
  "lease_expires_at": "2026-09-12T09:01:31.000Z",
  "run": {
    "id": "9d3b2f1e-7c4a-4e2b-9f0a-1c2d3e4f5a6b",
    "session_id": "s_3kd9",
    "attempt": 1,
    "project": { "name": "proj1", "root_path": "~/projects/proj1" },
    "task": "Change the login button to the brand color",
    "message_id": "m_552",
    "model": "claude-sonnet",
    "resume": false,
    "attachments": []
  }
}
```

| Field | Description |
|---|---|
| `claim_token` | the credential for this claim; later write/read endpoints for this run carry it via the `X-Claim-Token` header (§9.1). After a re-claim the old token becomes invalid |
| `lease_expires_at` | the lease expiry moment (lease 90s ⚠️); corresponds to the `run_queue.lease_until` column (schema.sql) |
| `run.attempt` | **`run_queue.attempts` after this claim** (1-based). The worker uses it to generate the `client_event_id` attempt prefix (§9.4) and for auditing; `resume = attempt > 1` (runner §4.2/§16.2-R16) |
| `run.task` | this round's user input; the worker must pass it explicitly to the engine (runner §6.3) |
| `run.model` | the data-plane model name for this run = the `main_model_name` of the claiming user's active FDE binding (issue #1081: **the same read-time derivation as** the session DTO `model`, no longer reads `chat_sessions.model`); no active binding ⇒ `null` |
| `run.resume` | `true` = re-claim scenario (`attempt > 1`), the engine resumes from the checkpoint (runner §6.3-5) |
| `run.history` | **removed (P3 PR③, issue #69: downstream retired)**: the claim ticket no longer delivers history text, and the worker never passes the engine `initialMessages`——the sole source of session context = transcript (§9.8); `run.task` is kept (an empty sub-session is seeded into the archive by the engine's round 0, and is also the input for notes/title) |

Dispatch and suspension semantics (runner §4.2):

- There is a claimable row: `SELECT ... FOR UPDATE SKIP LOCKED` → `status='claimed'`, `claimed_at=now`, `lease_until=now+90s`, `attempts++`, write `owner_container_id`/`claim_token`, emit a ticket.
- No claimable row: hold the connection (**no transaction/lock held**); after `POST /messages` enqueues, portal `NOTIFY run_queue` (or an in-process event on a single node) to wake the suspended claim and re-check once; still none at `hold_ms` → `204`.
- SSE `run_assigned` is only a **wake-up hint**, carrying no authoritative payload——when the hint arrives the task may already have been claimed by another capacity; the payload is authoritative from the claim response (§9.12).

**Claim eligibility (ownership filter, user_id routing, issue #8)**: portal judges claim eligibility by "the claiming container's `user_id` (decoded from the token) == the run's owning `user_id` (derived via run → session → user)", and **does not filter by `run_queue.container_id` (the container instance)**——after a container is rebuilt, the new container (same user) can naturally claim the queue rows that were dispatched to the old container at enqueue time; `container_id` is only an enqueue-target snapshot, `owner_container_id` records the current holder (schema.sql §8 / model.md §1.16). **A terminal-state run (`finished`/`failed`; the `cancelling` intermediate state is also unclaimable, schema.sql §4) never enters the claim result**.

**Re-claim conditions (re-claim)**: a queue row can be claimed (including the first time) only if it satisfies **all** of the following: ① `status='pending'`, or `status='claimed' AND lease_until < now()` (lease expired); ② `attempts < max_attempts` (crash-loop cap not reached); ③ `run → session → user == the claiming user_id`. Expired claimed rows with `attempts >= max_attempts` are taken directly to terminal by the reaper (§9.11/§6.4) and no longer enter claim.

> ⚠️ Naming alignment: the API payload field name `lease_expires_at` and the schema column `run_queue.lease_until` **correspond one-to-one** (the same moment); runner §4.2 has unified describing DB writes with the schema column name `lease_until`, and only the API payload keeps `lease_expires_at` (see runner §16.2-R5 for the column-name difference, ✅ landed).

Errors: `400 validation_failed` (`capacity`/`hold_ms` out of range); `401 token_invalid / token_revoked`; `429 rate_limited`; 5xx unbounded backoff retry (§9.13).

### 9.4 `POST /api/internal/runs/:id/events` (U3: batch event reporting)

Request:

```json
{
  "batch_id": "b_20260912-0007",
  "events": [
    {
      "client_event_id": "9d3b2f1e-...:1:42",
      "type": "assistant_delta",
      "ts": "2026-09-12T09:00:02.130Z",
      "payload": { "text": "OK" }
    },
    {
      "client_event_id": "9d3b2f1e-...:1:43",
      "type": "tool_use",
      "ts": "2026-09-12T09:00:02.410Z",
      "payload": { "tool_call_id": "tc_301", "name": "bash", "input": { "command": "pnpm test" } }
    }
  ]
}
```

| Field | Type / bound | Description |
|---|---|---|
| `batch_id` | string, ≤ 128 chars, optional | batch identifier (generated by agentd, for log/troubleshooting correlation); **the idempotency key is the per-event `client_event_id`, not `batch_id`** |
| `events` | array, `0 ≤ length ≤ 200` | the events array; **an empty array is legal** (portal treats it as a no-op, see below). Per-batch total byte cap **256KB** ⚠️ (runner §7.2); count or byte overflow → `400 validation_failed`, agentd splits into multiple batches and resends in order |
| `events[].client_event_id` | string, format `run_id + ":" + attempt + ":" + counter` | client idempotency key (generated by the worker, **with an attempt prefix**, runner §7.3); `attempt` = the claim ticket's `run.attempt` (§9.3), `counter` = monotonically increasing from 0 within that attempt. On the portal side `INSERT ... ON CONFLICT (run_id, client_event_id) DO NOTHING` |
| `events[].type` | string | event type, the list is the same as §5.3 (portal passes it through verbatim into `run_events`); unknown types (upstream additive) are passed through verbatim without error. **Two exceptions**: ① **stream-tier fragments are not persisted** (`assistant_delta` / `reasoning_delta` / `tool_call_delta`, judged by the engine-exported `EVENT_TIERS` / `eventTierOf` rather than copying the list, see §9.4a); ② **portal-invented container-only types must not be reported**: `run_end` / `partial_output` / `attempt_killed` are names portal synthesizes itself inside the terminal transaction; a container sending them is "the host wrote out a fact and the container just impersonated it" ⇒ `400 validation_failed` (`details.field='events[i].type'`, `PORTAL_RESERVED_EVENT_TYPES`). Additive types the engine adds in the **future** are not in this small set and are still passed through |
| `events[].ts` | string (ISO 8601 UTC) | **host persistence time** (same convention as the §5.3 envelope and the schema `DEFAULT now()`; the production moment reported by the worker is only for display reference, it does not participate in seq ordering/reconciliation, env §11.3) |
| `events[].payload` | **object (must be a JSON object)** | type-specific fields (corresponding to the §5.3 envelope inner layer). portal does not validate the semantics of internal fields, but requires `payload` to be an object——non-object → `400 validation_failed`. **payload union**: known types are filled per the §5.3 field shape, unknown types are passed through verbatim |

**`client_event_id` no collision on restart/re-claim (attempt prefix)**: the `attempt` in `client_event_id` comes from the claim ticket (`run_queue.attempts`); after a re-claim `attempt++`, and even if the new worker's `counter` resets to zero it won't collide with the old attempt's `run_id:attempt:计数`——otherwise the old attempt's `:0`/`:1` would be discarded by the new attempt as duplicates (runner §7.3). **When the worker restarts within the same attempt without a re-claim** (e.g. the process is re-launched by agentd but the claim is unchanged), it must reuse the original `attempt` and keep counting, otherwise key collisions will occur.

Batch parameters (runner §7.2): **whichever comes first, 250ms or 2KB, triggers it** ⚠️; per-batch cap 200 events / 256KB, overflow splits into multiple batches sent in order; within a single run strictly increasing by `client_event_id`, batching does not reorder.

Response `200`:

```json
{ "stored": 98, "seq_first": 1001, "seq_last": 1098, "stream_forwarded": 41 }
```

| Field | Description |
|---|---|
| `stored` | **actually inserted** count (= the number of rows really persisted). Existing (duplicate) `client_event_id`s in the batch are skipped and not counted——**with partial duplicates the response is still `200`, and `stored` being less than the request count is normal, not an error**; once agentd receives `200` it acknowledges the whole batch and removes it from the buffer. ⚠ **from #502 `stored < count` has two causes and must not be read only as an idempotency hit**: ① a genuine duplicate delivery (durable tier skipped by `ON CONFLICT DO NOTHING`); ② **this batch contains stream-tier fragments**——they **are forwarded successfully yet not counted into `stored`** (they don't INSERT at all), a batch that is all fragments can have `stored: 0` and be entirely normal. ⇒ looking at `stored` alone can't distinguish the two, **to tell them apart read the additive counter below** |
| `seq_first` / `seq_last` | the seq range assigned to the events **newly inserted** in this batch (`seq_first ≤ seq_last`). **When `stored == 0` (empty batch / all-duplicate batch / the whole batch is stream tier) both are `null`**——this is an explicit signal that "no new event was persisted", and agentd should not advance any cursor based on it (there are no new seq to begin with). seq is allocated by portal within **the same transaction** by incrementing `chat_sessions.last_seq` one by one (`UNIQUE(session_id, seq)` as backstop); **seq is only produced by portal, worker/agentd never self-generates it**; **number gaps are legal** (§5.1 note) |
| `stream_forwarded` | **#502-onward additive**: the number of stream-tier events in this batch that were **actually forwarded to the browser** (not forwarded = not counted: duplicate-delivered fragments are blocked by the accumulator's "forward only on first observation" ⇒ on the whole re-delivered batch it is `0`). It is the **only** fragment-level dedup signal left after fragments stopped being persisted (§9.4a). **runner does not read it today** (the debug log at `runner/agentd.js:725` only reports `stored` and `count`), and old agentd keeps working without reading it ⇒ **zero change to the protocol shape**; writing it only lets troubleshooting directly see why `stored` is smaller than the count |

Idempotency and retry (runner §7.3): **at-least-once**——agentd acknowledges deletion only after receiving `200`; any failure retries the **whole batch**, duplicate batches are safe.

#### 9.4a write-side tiering and transaction boundaries (issue #502 form M)

**Judge by the engine-exported tiers, do not copy the list at this site**: `erix-agent` exports `EVENT_TIERS` / `eventTierOf`,
portal only asks "is this event stream tier". Verified just now (engine installed on this machine): stream tier includes `assistant_delta`,
`reasoning_delta`, `tool_call_delta`, `delta`, `tool_call`; the fact tier includes `round_start`, `round_end`,
`tool_use`, `tool_result`. The trap of copying the list is that when the engine additively adds a fragment class, this site **silently lets it slip through** (it starts being persisted again).

- **stream tier**: **no INSERT, no `allocSeq`** (burns not a single seq), it only ① feeds the in-process accumulator ② forwards to the browser SSE
  (the frame **carries no `id:`**). ⇒ the source of the "size drops" criterion is right here, not on any index.
- **forward dedup for duplicate delivery (audit M-6①)**: fragments aren't persisted ⇒ the `ON CONFLICT` durable idempotency gate doesn't exist for them,
  and U3 is at-least-once ⇒ when a whole batch is re-delivered, if it still "pushes each event to SSE once", the UI would **add the same body text twice**.
  now the accumulator **forwards only on first observation**: only when `bufferTx.observe(...)` returns `true` is it counted into `stored`/pushed to SSE,
  returning `false` (duplicate) skips the whole event, so `stream_forwarded` is 0. This is the **only** fragment-level dedup signal left
  (the `client_event_id` counter), so the accumulator's `counters` must be bounded (`PARTIAL_MAX_COUNTERS_DEFAULT = 8`,
  retained per attempt, oldest dropped).
- **buffer changes take effect only after COMMIT (audit M-6②)**: all changes to the accumulator in the write loop go through the transaction view staged out by `stage()`,
  and `commit()` is called only after `COMMIT` succeeds; a rollback ⇒ discards directly. Otherwise the kind of "there is body text in memory but that round never landed in the DB"
  **only-the-memory-knows** false fact appears (it will be rendered out via a replay frame as if it were finalized body text). The terminal side is the same:
  `retirePartialBuffer` is called only after `run_end` is really written and COMMIT happens (if it didn't write, collect nothing; the retry leg runs again).
- **`round_start` is the accumulator's round boundary**: it belongs to the fact tier, is persisted as usual and occupies a `seq`; portal also records its `seq`
  into the accumulator as **this round's identity** (`roundSeq`). **This is the other half of that §5.1 line about "both ends holding the same fact"**——
  the frontend records the same number in `case 'round_start'`, the snapshot frame carries the same number, and only by comparing the two do you know whether to overwrite the bubble.

**Derived write: `tool_calls` within the same transaction (issue #283)**

| Event | Write | Convention |
|---|---|---|
| `tool_use` | `INSERT INTO tool_calls (run_id, call_id, round, name, input) … ON CONFLICT (run_id, call_id) DO NOTHING` | the sole source of the row (round/name/input can only be taken from tool_use) |
| `tool_result` | `UPDATE tool_calls SET duration_ms = $3, result_digest = $4 WHERE run_id = $1 AND call_id = $2 AND duration_ms IS NULL AND result_digest IS NULL` | backfills the duration and result digest (both columns already existed in the baseline schema ⇒ **zero DDL**; before this portal never had this UPDATE, so the event payload had values but all 741 rows in the table were NULL) |

- **Order is a hard prerequisite**: the `tool_use` loop must run **before** the `tool_result` loop——the two may be in the same batch (and within a batch `tool_result` may be ordered before `tool_use`) or across batches, and `tool_result` only UPDATEs without INSERT, so if the row doesn't exist it fires into a void (anti-drift case: putting `tool_result` first within the same batch must still write).
- **UPDATE-only, no INSERT**: when a `tool_calls` row is missing (only `tool_result` is seen, no corresponding `tool_use`) ⇒ **0 rows updated, silently not backfilled**, and no INSERT is introduced for this (`round`/`name`/`input` have no reliable source in `tool_result`). Likewise a `tool_result` missing `payload.tool_call_id` is skipped directly (no guessing the key).
- **Idempotent and non-overwriting**: the guard `AND duration_ms IS NULL AND result_digest IS NULL` ⇒ neither a whole-batch resend (at-least-once) nor a "later-arriving empty-value event with the same `call_id`" will change an already-written value back to NULL (semantics = first observation is the truth, first-come-first-served). The two columns use the same UPDATE with the same convention, not split into two per-column guards: one tool call has only one `tool_result` event (both columns come from the same source and arrive together), splitting columns only doubles the queries.
- **Value convention**: a non-finite `duration_ms` (including `null`) ⇒ writes `NULL`, **does not write 0** (the engine not giving a duration and the engine measuring 0ms are two different things; the latter still writes `0`); `result_digest` is **verbatim-identical** to the event payload (portal does not truncate, cut, or reflow; the worker side already truncates at 500 chars, see §5.3 line 7).
- **Old data cannot be backfilled**: historical `run_events` never carried duration in the first place (a gap in erix-agent 0.18.0, fixed upstream in erix-agent #285), so existing rows remain NULL, and **no data patch is run, nor is a fake duration fabricated from `created_at` or the like**.
- Anti-drift: the `issue #283 U3：*` case set in `portal/test/internal.test.js` (same-batch write / order trap / cross-batch / duplicate delivery / empty-value no-overwrite / missing row 0 rows / verbatim-identical / NULL and no-key skip). The `tool_calls` branch of `portal/test/fake-internal-pool.js` **parses the `IS NULL` predicate out of the SQL text** and simulates `UNIQUE(run_id, call_id)` (the fake must simulate the real DB constraints); mutation forensics: delete the guard ⇒ the case "a later-arriving empty-value event with the same call_id must not wipe an existing value to NULL" must go red.

Errors: `400 validation_failed` (count/byte overflow, `payload` not an object, `client_event_id` malformed); `401 token_invalid / token_revoked`; `403 run_ownership_mismatch`; `404 run_not_found`; `409 lease_lost`; `409 run_terminal` (a terminal run no longer accepts events——terminal barrier, runner §7.6); `429 rate_limited`; 5xx unbounded backoff retry (§9.13).

### 9.5 `POST /api/internal/heartbeat` (U4: heartbeat + lease renewal)
> ⚠️ **#1181 note.** The heartbeat downlink still carries `max_output_tokens` (backend unchanged), now fed from `litellm_params.max_tokens`, but the runner no longer clamps it: it forwards `{context_window, max_output_tokens}` only when both are valid positive integers and `max_output_tokens ≤ floor(context_window/4)`; otherwise it omits model metadata entirely (no invented value). The console has no separate `max_output_tokens` field (§4.9).


Request (interval **15s** ⚠️):

```json
{
  "agent_version": "0.26.0",
  "runner_version": "0.1.41",
  "build_revision": "8e28cc1c2b0e4b0e1a2f3c4d5e6f7a8b9c0d1e2f",
  "runs": [
    { "run_id": "9d3b2f1e-...", "status": "running", "worker_pid": 1234, "claim_token": "ct_3f8a..." }
  ]
}
```

> **Versions are build artifacts, not ops knobs** (issue #404 closed). The three version fields uniformly come from the file baked into the FDE image at build time:
> `/opt/erix/build-info.json` (written by `runner/Dockerfile`, read by `runner/lib/build-info.js`); if it cannot be read it reports
> `unknown`, **there is no longer any fallback constant like `'0.1.0'`**——a plausible-looking fake value is harder to spot than an empty one.
> `ERIX_AGENT_VERSION` only retains override status (unset by default; portal injects it only when a value is explicitly pinned).

| Field | Description |
|---|---|
| `agent_version` | the **erix-agent (engine) version**, a build artifact; portal books it into `containers.agent_version` (only when different from the current value, see below). Empty/missing ⇒ do not write, **it will not use `unknown` to overwrite the previous true value** (compatible with old agentd) |
| `runner_version` | the station runner's own version (`additive`, ignored by old portal) |
| `build_revision` | the git commit used for the build (`additive`; local/dev builds are `unknown`) |
| `runs[].run_id` | the id of the currently active run |
| `runs[].status` | `running` (agentd only reports runs that are running; a terminal run is removed from the list right after U2). Other values are reserved, portal ignores them |
| `runs[].worker_pid` | the worker process pid for this run (for observation) |
| `runs[].claim_token` | **carried per run**: the `claim_token` of this claim (§9.3). portal decides whether to renew by checking, for each run, that "the claim_token of the currently valid lease == the value carried in the request" (runner §4.2) |

Response `200` (**partial failure**: losing one run's lease does not fail the whole heartbeat):

```json
{
  "now": "2026-09-12T09:00:15.000Z",
  "stop_run_ids": ["9d3b2f1e-..."],
  "revoked": false,
  "runs": [
    { "run_id": "9d3b2f1e-...", "lease": "renewed", "lease_until": "2026-09-12T09:01:45.000Z" },
    { "run_id": "a1b2c3d4-...", "lease": "lease_lost", "reason": "reclaimed" }
  ]
}
```

| Field | Description |
|---|---|
| `now` | server time (for agentd clock sync) |
| `stop_run_ids` | runs whose portal-side `cancel_requested_at` is set but whose SSE `stop_request` may not have arrived——**the fallback channel for the stop command** (SSE primary, heartbeat backup); agentd executes abort for the listed runs |
| `revoked` | reserved field, **currently always `false`**: revocation does not go through 200——`authenticateContainer` gives `401 token_revoked` directly at the auth stage for rows with a non-null `revoked_at` (audit #34 F-C; agentd's 200 branch is only a same-path fallback) |
| `runs[]` | **per-run renewal results**. A run not present in the request `runs[]` produces no result row |
| `runs[].lease` | `renewed` (claim_token matched, lease renewed to `lease_until = now + 90s` ⚠️) or `lease_lost` (claim_token mismatch——this run has been re-claimed / the lease changed hands) |
| `runs[].lease_until` | returned only when `lease: renewed` (the expiry moment after renewal) |
| `runs[].reason` | returned only when `lease: lease_lost`: `reclaimed` (already re-claimed) / `released` (already released by U12) / `terminal` (already terminal) |
| `models` | downstream LLM data-plane config (#117): `{ main: {model, type}, embedding?, vision? }`, the value is a LiteLLM `model_name` (**not** the `model_info.id` in the DB slot); no active LiteLLM binding → `null`. For model-name drift reconciliation see "Model-name reconciliation (#289)" below. The #309 downstream shape: `{ main: { model, type, context_window?, max_output_tokens? }, embedding?, vision? }` —— `main` may additionally carry `context_window` and `max_output_tokens` (the **same `toModel()` effective value as the portal model list**, and it fetches the same deployment **by the reconciled new name**; for the fallback convention and the alias mapping table see §4.9), **carrying the key only when non-null** (if there is no value the whole key is absent, not `key: null`). ⚠ **#316: the values of the two keys are** normalized positive integers **(the same `positiveIntOrNull()` criterion on both the portal side and runner): a window stored as a numeric string (`"262144"`) goes downstream **as a number**; a real decimal (`262144.5`) / `≤0` / non-number counts as "unavailable" ⇒ that key **is absent** (rather than sending down a value the runner will surely drop). ⚠ **Slice 1.5's behavior change (intentional)**: ~~`max_output_tokens` is now the **effective value** (if never hand-filled it is `floor(context_window/4)`, the four-level fallback chain of §4.9, the same algorithm)~~ —— **superseded by #1181**: the downlink value now comes from `litellm_params.max_tokens` only (no `floor(context_window/4)` fallback: missing ⇒ key absent; the runner then omits model metadata and warns). "Both keys absent" now only remains in the cases where **even `context_window` is unset** (and the catalog cannot be fetched); and **the old call shape without an injected gateway stays byte-identical** (compatibility surface, pinned by tests). There is only one spelling of the name, `max_output_tokens` (same name and value as the portal DTO, alias mapping table in §4.9). embedding/vision carry no metadata. The metadata **reuses that one `GET /model/info` from the reconciliation** (no new gateway call); on gateway flakiness / an un-injected client it falls back to no metadata and does not throw; the runner wiring is #309 slice 2 |

Semantics (consistent with runner §4.2 U4):

- **Renewal**: portal checks, for each run, that `claim_token` matches the currently valid lease → renews (`lease_until = now + 90s` ⚠️); mismatch → `lease: lease_lost`.
- **`lease_lost` vs `revoked`**: `lease_lost` is **run-level** (a single run's lease was superseded) → agentd **aborts that run's worker locally, discards its buffer and spool**, and stops re-sending any write for that run; `revoked` is **container-level** (token revoked / offboard) → agentd stops claiming new tasks and drains (aborts all running runs → waits for workers to exit; in v0.1.x this step also included "cleaning up the worktree", and after the D8 revision agentd no longer creates a worktree ⇒ there is no such cleanup action) then exits. `revoked` is **not expressed inside `200`**: revocation is given by the auth stage's `401 token_revoked` (SSE revoke / claim 401 / heartbeat 401, three paths share one source, issue #22); `401/5xx` is a whole-heartbeat failure only for non-revocation reasons (exponential backoff retry).
- **Stop fallback**: `stop_run_ids` is the fallback channel for runs whose portal-side `cancel_requested_at` is set but whose SSE `stop_request` may not have arrived (SSE primary, heartbeat backup).

Idempotency: naturally idempotent (overwrite-write `last_heartbeat`, renew lease). portal-side determination: **3 consecutive missed heartbeats (45s ⚠️) marks the container dead**; run-level handling goes through lease-expiry re-claim (runner §6.4).

Errors: `400 validation_failed` (`runs[].claim_token` missing/malformed); `401 token_invalid / token_revoked`; `429 rate_limited`; 5xx unbounded backoff retry (§9.13).

#### Model-name reconciliation (#289)

After an out-of-band rename on the LiteLLM side (an admin changes `model_name` in the gateway UI), the `fde_llm_bindings.*_model_name` and the per-FDE virtual key's `models` allowlist **expire as two snapshots at the same time** ⇒ the data plane rejects requests by name, but the user sees an auth-type 403. On the heartbeat path portal self-heals this drift.

- **Trigger point**: **only the U4 heartbeat** (`internal.heartbeat` → `getFdeLlmHeartbeatModels(pool, user.id, { gateway: ctx.llmGateway })`). **Not a scheduled task**——there is no separate loop, no portal startup scan; if the FDE is not running (no heartbeat) it produces no writes at all.
- **Criterion**: `model_info.id → model_name`. The id is the stable identity (that is exactly what the Station slot stores), the name is a mutable alias ⇒ the name reverse-looked-up from the id differs from the one in the DB, that is drift.
- **Action order (fixed; reversing it produces a persistent 403)**:
  1. first `POST /key/update` to widen that FDE virtual key's `models` allowlist to **both the old and new names coexisting** (the old name is not removed: removing it is unnecessary for fixing 403 and would interrupt traffic still in flight under the old name);
  2. then `UPDATE fde_llm_bindings SET <hit column>, updated_at = now() WHERE fde_id=$1 AND state='active'` (only SET the drifted columns; multi-slot drift is merged into one UPDATE).

  Reversing (write back to DB first, widen the allowlist after) leaves a window of "the DB already has the new name / the key still accepts only the old name"——the downstream new name is immediately rejected by the key allowlist, and this fork **will not be self-healed by the next heartbeat** (by the next heartbeat's comparison the two sides already agree).
- **Three conservative pass-throughs (all only `console.warn`, no throw, the heartbeat still returns `200`, downstream keeps using the old name)**. Ops grep by the `reason` literal (prefix `[llm] binding model name reconcile`):

  | Case | Log line | `reason` literal |
  |---|---|---|
  | gateway unreachable / `GET /model/info` flaky | `... reconcile skipped` | `model_list_unavailable` |
  | `model_info.id` not in the mapping returned by the gateway (model deleted / id changed) | `... reconcile skipped` | `unknown_model_id` |
  | `/key/update` failed | `... reconcile failed` | **no `reason` field** (only `slots` / `error_status`) |
  | allowlist widened but writing back `fde_llm_bindings` threw | `... reconcile failed` | `binding_update_failed` |

  The fourth row is a safe state, not a half-broken one: the key already accepts both the old and new names ⇒ serving the downstream old name still works, and the downstream new name is never used (otherwise a "DB old name / downstream new name" fork appears).
- **Accepted cost**:
  - between an out-of-band rename and "the next heartbeat + the mapping TTL" the old name is still sent, worst case ≈ heartbeat interval 15s + `model_list` cache 60s ⇒ the 403 during that window is not eliminated, it just **no longer persists indefinitely**;
  - `unknown_model_id` on the heartbeat path **only warns, does not fail**——throwing on this path would only hit agentd, not the user; the user-visible fail-fast is in slice B2 (pre-check before sending a message).
- **The TTL cache slots by client-object identity** (a single-slot cache inside the `llm.js` module, `ttlMs` defaults to 60s) ⇒ the wiring **must** pass the `ctx.llmGateway` singleton from serve startup; constructing a client on the spot with `createLlmGatewayClient(...)` on the heartbeat path makes the identity comparison always unequal ⇒ **each heartbeat fires one extra `GET /model/info`**. This constraint is pinned by the end-to-end case in `portal/test/llm-reconcile.test.js` (a two-hop heartbeat asserts `listModels` is called only once).
- **This slice adds no new error code**: `llm_model_not_found` belongs to slice B2, not yet registered in the § error-code table, do not grep by it.

### 9.6 `PUT /api/internal/runs/:id/state` (U2: run state convergence)

The same endpoint covers the store `markRunState` (non-terminal) and run terminal convergence (runner §4.2 / §9.1). **All transitions require `X-Claim-Token` to match the currently valid lease** (mismatch → `409 lease_lost`; **the only exception**: the idempotent ack of `{state:"running"}` during `cancelling` does not check the lease, see "running writes during stopping" below); transitions are implemented via **conditional update (CAS)**——`UPDATE runs SET ... WHERE id=$1 AND status = <expected current status>`, 0 rows affected is treated as an illegal transition. (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)

**Legal state transition table (transitions U2 can perform)**:

| Current `runs.status` | Target state | Payload requirement | Result |
|---|---|---|---|
| `queued` | `running` | `{state: "running"}` | `200` (writes `started_at`, if not yet written) |
| `queued` | `finished` / `failed` | terminal payload (see below) | `200` (terminal transaction)——**edge added by #277**: the worker path that finishes before it can write `running` after claiming; the same edge is also portal `stopSession`'s "cancelled before it started" transition (that one **does not go through U2** and does not require a lease, see §4.5) |
| `running` | `running` | `{state: "running"}` | `200` (idempotent replay, no change) |
| `running` | `finished` | terminal payload (see below) | `200` (terminal transaction) |
| `running` | `failed` | terminal payload (see below) | `200` (terminal transaction) |
| `cancelling` | `running` | `{state: "running"}` | `200` **idempotent ack** (**does not change `runs.status`**, no lease check, see below) |
| `cancelling` | `finished` | terminal payload (`termination.reason` is usually `aborted`) | `200` (terminal transaction) |
| `cancelling` | `failed` | terminal payload | `200` (terminal transaction) |

**The `cancelling` convention (tightened by #277)**: "**has been executed (picked up by a worker), now waiting for the worker to report a terminal state**". A never-executed run (`queued`) that is stopped **does not enter `cancelling`**; instead portal converges it to terminal directly (§4.5)——because `cancelling`'s three properties (cannot be claimed, terminal can only be written by a worker, not in the reaper candidate set) are all dead ends for a run with no worker.

**Illegal transition → `409 invalid_transition`** (details carries `{from, to}`): `running/queued → queued` (regression); `queued → cancelling` (not-started must not enter the "waiting for worker to report terminal" state, #277); `cancelling → running` (must not return to running after stopping; **exception: this case returns an idempotent ack and is not classified as `invalid_transition`, see below**). **Any write to a terminal run (non-terminal/terminal) uniformly goes to `409 run_terminal`, not `invalid_transition`** (see "duplicate terminal" below).

**`running` writes during stopping (issue #220)**: a user's `POST /sessions/:id/stop` first sets `runs.status` to `cancelling`, and there is a delay before the stop signal reaches the worker; that **normal** `markRunState('running')` persistence from the engine must not be rejected (otherwise it would be rendered by the engine as a persistence failure with `reason=persistence_failed`, masking the real cancellation). The convention: (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)

- `cancelling` + `{state:"running"}` → `200 {"state": "cancelling", "idempotent": true}` (**does not fake it into `running`**);
- **`runs.status` stays `cancelling`** (§9.6/A2: no return to running after stopping; `started_at` does not advance further), the `run_queue` row is unchanged and no `run_events` are synthesized——this branch **changes no repository state**;
- **does not check `X-Claim-Token`**: this branch has **zero writes**, there is no write that needs fencing (an old agentd replay only gets the same ack); on the contrary, if the lease were asserted, it would bind a side-effect-free ack to a lease race unrelated to it——the stop/convergence path clears `run_queue.claim_token` at **any moment** (#220 forensics: 0ms after stopping the lease is still there, only after terminal convergence does it become NULL), a write one step later would merely turn `409 invalid_transition` into `409 lease_lost`;
- the `{state:"running"}` write semantics after terminal are **unchanged** (still `409 run_terminal`); `queued` + `{state:"running"}` still goes through CAS (lease invalid → `409 lease_lost`).

**Non-terminal (markRunState)**——request: (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)

```json
{ "state": "running" }
```

Response `200`. Idempotent: a repeated `{state:"running"}` under `queued`/`running` is `200` in both cases (overwrite-write/no change); the `{state:"running"}` under `cancelling` is described by "running writes during stopping" above (`200` ack, state does not regress).

**Terminal convergence**——request:

```json
{
  "state": "finished",
  "termination": { "reason": "end_turn" },
  "usage": { "input_tokens": 15230, "output_tokens": 2104 },
  "rounds": 3,
  "final_text": "Done: the login button was changed to the brand color……",
  "error": null
}
```

| Field | Description |
|---|---|
| `state` | `finished` \| `failed` (terminal values) |
| `termination` | pass-through of the engine `runToolLoop` return value, an object `{reason, detail?}`; the `reason` value set is in §4.1 |
| `usage` | the whole-run usage summary; portal writes `runs.usage` + `usage_ledger` in the same transaction (`source='erix'`, one row per run, `UNIQUE(run_id, source)`)——see §9.9 |
| `rounds` / `final_text` | the round count and the assistant's final text; portal writes back the `messages` assistant row in the same transaction |
| `error` | on failure `{code, message, retryable}` (run-level error codes in §6.4); on success `null` |
| `title` (**ingestion retired since #322**) | an old container (v0.1.18 and earlier) still sends a real title with the terminal state ⇒ U2 **still accepts it without error** (a non-string is still 400 `validation_failed`, that is the existing contract since #88, not a new code), but **the value no longer enters any generation chain**: not truncated into storage, not the first level of the fallback chain, not part of the terminal idempotency comparison. Workers from v0.1.19 onward **always send an empty string**. The title is now generated by portal itself after the run reaches terminal (§4.5a). |

Response `200` (portal terminal transaction: runs set to terminal + `run_queue → done/cancelled` + messages write-back + usage_ledger, runner §6.1).

**Duplicate terminal semantics (same payload vs different payload)**: portal decides whether the payload is the same by the **canonicalized JSON hash** of `(termination, usage, rounds, final_text, error)`.

| Case | Response | Semantics |
|---|---|---|
| first terminal (`running`/`cancelling` → terminal) | `200` | persisted, cannot change again |
| resubmit, **same payload** | `200` (returns the first stored result, may carry `"idempotent": true`) | idempotency hit, no change |
| resubmit, **different payload** | `409 run_terminal` (details carries the first stored result) | terminal is immutable, the new payload is **rejected, not persisted** |
| a non-terminal write (`{state:"running"}`) landing on a terminal run | `409 run_terminal` | terminal cannot regress |

> **Ordering constraint (runner §7.4/§7.6)**: terminal convergence **must be sent only after all event batches for that run have been acknowledged with `200`**; portal **synthesizes** the `run_end` event inside the terminal transaction (the worker no longer sends `run_end` via U3, runner §7.6), the payload carries `attempt`. Terminal barrier: afterward U3/U5/U8/U10 and state writes are all `409 run_terminal` (read endpoints U6/U7/U9/U11 are unrestricted; runner-integration §7.6 uses the same convention).

Errors: `400 validation_failed` (the terminal payload is missing `termination`/`usage`/`rounds` etc.); `401 token_invalid / token_revoked`; `403 run_ownership_mismatch`; `404 run_not_found`; `409 lease_lost`; `409 invalid_transition` (illegal state transition; `cancelling → running` excepted, see above); `409 run_terminal` (a write to a terminal run / a different-payload duplicate terminal); `429 rate_limited`; 5xx unbounded backoff retry (§9.13).

### 9.7 transcript rounds (U5/U6/U7)

The persistence endpoints of the store adapter contract (runner §9.1); `transcript_rounds.record` stores the full upstream RoundRecord verbatim, and `messages` / `folded` / `folded_payload` are derived/acceleration columns (schema.sql). U5 writes require a valid `X-Claim-Token` + a non-terminal run; U6/U7 reads require a valid `X-Claim-Token` (a terminal run is still readable, see below).

#### `PUT /api/internal/runs/:id/transcript/rounds/:round` (U5: appendRound)

The request body is a RoundRecord (full JSON schema; the `record` column is stored in full verbatim, upstream additive new fields are passed through without loss):

```json
{
  "dedupKey": "9d3b2f1e-...:r3",
  "folded": false,
  "messages": [
    { "role": "user", "content": "Change the login button to the brand color" },
    { "role": "assistant", "content": "OK……" }
  ],
  "foldedPayload": null
}
```

| Field | Type / bound | Description |
|---|---|---|
| `dedupKey` | string, required, non-empty, ≤ 256 chars | this round's unique key (upstream recordKey); the idempotency key double-insured with `(run_id, round)` |
| `folded` | boolean, defaults to `false` | fold only affects the view, the archive stays complete (runner §9.3) |
| `messages` | array (nullable), elements `{role, content, ...}` | this round's canonical messages array; `role` ∈ `user`/`assistant` (judge injection is a synthetic message with user role) |
| `foldedPayload` | object \| `null` | required when `folded: true`; the display payload after fold |

**Size limit**: a single-round request body ≤ **1MB** ⚠️, out of range → `400 validation_failed`. This cap is enforced at the store adapter's `appendRound` (`transcript-store.js`, the constant comes from the leaf module `transcript-limits.js`), **both write paths (host pre-write and agent callback) go through it**; the 400 in `internal.js` is an earlier interception at the transport layer (an over-limit record is separately turned into `400 validation_failed` by `sessions.js` on the host pre-write side, `details={field:'content', max_bytes}`, and is not escalated to 500).

Response `200`:

```json
{ "inserted": true }
```

**Idempotency and conflict (payload fingerprint)**: portal's persistence uses the `UNIQUE` constraint + `dedupKey` double insurance; on a key collision portal compares **a stable fingerprint of the incoming input and the stored `record`** (`sha256:<24 hex>`):

The fingerprint convention (#333, byte-aligned with erix-agent `src/store/transcript-dedup.js`): **strip only the top level**'s four volatile/identity keys
`dedupKey` / `roundKey` / `round` / `ts`, all other fields (**including the nested-layer `ts`** and the host's own unknown fields) count as payload;
top-level key order does not affect the fingerprint, array order does. This site's implementation `portal/src/transcript-payload.js` and the upstream real thing, by file path,
**byte-for-byte compared** (`portal/test/transcript-payload.test.js`)——upstream changing the algorithm goes red, not a verbal promise.

| Case | Response |
|---|---|
| new round (no conflict) | `200 {inserted: true}` |
| same key + **same payload** (only the top-level `ts`/`round` drift) | `200 {inserted: false}` (idempotency hit; the existing row is **not overwritten by a single character**) |
| same key + **different payload** | `409 round_conflict` (`details` = `existingFingerprint` / `incomingFingerprint` / `differingFields`, at most 8 items; the new body is rejected, the existing row unchanged) |
| same round + **different `dedupKey`** (U5 run scope only) | `409 round_conflict` (that round already exists, regardless of whether the body is the same) |

⚠ **stripping the top-level `ts`/`round` is a hard requirement of 0.22** (#333): the control rows / fact rows newly added by the engine carry `ts: new Date()`
(`…:engine:round:<n>:control:<slot>` / `:fold:<fp>` / `:ttl:<fp>`), and under session scope `round` also drifts (the host takes
`MAX(round)+1`) ⇒ the old criterion also folded the top-level wall clock into the hash ⇒ resume replay **falsely reports 409** ⇒ the engine treats it as a persistence failure (terminal
`persistence_failed`). A real conflict (changed body text / reordered array) is still `409 round_conflict`, **zero new error code**.

Engine supplementary rows (added in 0.22, the same pair of write endpoints): `…:control:judge-nudge` / `:extend` / `:guard-revise` /
`:forced-final` (governance injection) and `:fold:<fp>` / `:ttl:<fp>` (fact rows, `messages` empty). They share the same table and rules as round records;
**the conversation body text does not display control text** (`meta.source === 'judge-control'`, see the §4.4a note).

fold semantics (runner §9.3): a `folded` row shares the same key space as the original row——after fold the original round goes through `UPDATE` (`folded=true` + `folded_payload`), **inserting no new row**, the archive stays complete and is not deleted. A fold update follows the same conflict rules above (same payload → idempotent, different payload → `409 round_conflict`).

#### `GET /api/internal/runs/:id/transcript` (U6: load)

query (all optional): `?limit=<1..10000, default 10000 ⚠️>`, `?cursor=<round>` (returns records with `round > cursor`).

> **Cursor convention (#338)**: this endpoint's (run-scope legacy) cursor is still a **single round number**, **deliberately unchanged**——its row space is
> constrained by `UNIQUE (run_id, round)` (migration 0006 kept to this day) ⇒ a round is always one row ⇒ "the page boundary cutting inside a round's belly" does not exist structurally;
> and the 0.23+ engine only goes through the session endpoint (§9.8b), so this endpoint is reachable only on a **version mismatch**. The session endpoint's cursor has been switched to
> a real `(round, append_seq)` keyset (see §9.8b S1).

Response `200`:

```json
{ "records": [ { "round": 0, "dedupKey": "...", "folded": false, "messages": [ ... ], "foldedPayload": null, "...": "record column stored verbatim in full" } ], "next_cursor": 99 }
```

| Field | Description |
|---|---|
| `records` | ascending by `round`, the `record` column returned verbatim (each item contains `round`) |
| `next_cursor` | the `round` of the last row on this page; `null` when there are no more records |

**Pagination/size constraint**: `limit` bounds the **row count** of a single response (default 10000 ⚠️); the upstream `load(runId)` semantics = pull the full set without a query (when the row count exceeds `limit`, the adapter loops with `cursor`, and `next_cursor` = `null` means the end).

> ⚠ **there is no size gate on the read side (corrected 2026-10-22)**: this section's old text said "portal caps a single response's serialized body at 8MB, one record over the limit → `400 response_too_large`"——
> `grep -rn response_too_large portal/src` **zero hits**, that error code and that gate **do not exist** (the size gate is only on the **write** side:
> `INTERNAL_ROUND_LIMIT = 1.5MB`, on `portal/src/http.js`'s `PUT …/rounds/:round`; over the limit is `413 payload_too_large`).
> the read side's real limit is the **row count** `limit` (≤10000), a single record is sent however large (`record` column is already capped at 1.5MB on write).

**404/terminal/lease semantics**: run does not exist → `404 run_not_found`; not owned by this container → `403 run_ownership_mismatch`; `X-Claim-Token` mismatch → `409 lease_lost`; **a terminal run is still readable** (transcript is the resume/audit source, immutable but reads are not refused) → `200`.

#### `GET /api/internal/runs/:id/transcript/recall` (U7: recall)

query: `from_round` (inclusive, default 0) / `to_round` (inclusive, default max) / `pattern` (required).

| Field | Semantics |
|---|---|
| `pattern` | string, required, non-empty, ≤ 256 chars. **Substring match** (case-sensitive), scope = each round's `messages[*].content` and `folded_payload` text within the search range (the folded original also belongs to the archive, runner §9.1) |
| `from_round` / `to_round` | search range `[from_round, to_round]` (both ends inclusive), default the full range; `from_round > to_round` → `400 validation_failed` |

Response `200`:

```json
{ "text": "……the matched archive original text (includes folded_payload, the folded original also belongs to the archive)……", "truncated": false, "matched_rounds": 3 }
```

| Field | Description |
|---|---|
| `text` | the matched rounds' original text concatenated (ascending by round) |
| `truncated` | `true` = truncated due to limit/timeout (matching not exhausted) |
| `matched_rounds` | the number of matched rounds |

**Limits and timeout**: scan limit **2000 rounds** / result text limit **1MB** / scan timeout **200ms** ⚠️ (whichever comes first triggers) → returns the already-matched part and sets `truncated: true`. Read-only; lease/404/terminal semantics same as U6.

> ⚠️ **in P1 this endpoint may be temporarily unimplemented**: then it returns `501`, error code `not_implemented` (`retryable: false`). **worker degradation behavior**: the adapter maps `501 not_implemented` to the recall tool being "unavailable", and the engine continues this round **without recall capability** (judge may record `degraded`, §5.3 type 12)——**a run is not interrupted because recall is missing**; the contract shape is retained and filled in later in phases.

### 9.8 checkpoint (U8/U9)——**retired** (issue #640)

> **These four endpoints no longer exist**: `PUT/GET /api/internal/runs/:id/checkpoint{,/latest}` (U8/U9) and
> `PUT/GET /api/internal/transcript/:key/checkpoint{,/latest}` (S3/S5; their numbering is in the §9.8b table).
> Hitting them with **valid** internal auth yields `404 not_found` (not 405, not 500)——the evidence is
> the case in `portal/test/http-runstate.test.js` whose title begins with `#640 退役回归`——retirement regression, at line 226.

**Why they were removed**: erix-agent 0.33.0 (upstream #838 S2, this site #530) retired the run snapshot entirely, so the engine no longer calls
`saveRunSnapshot` / `loadLatestRunSnapshot` (zero hits when grepping the 0.33.0 source); recovery relies only on the ledger
(`transcript_rounds` + `transcript_recovery_rows`). This site then tore out the whole vertical slice: the two runner-side store methods and
the four agentd forwards, the four portal-side routes and four storage functions, plus the snapshot table backing it (migration
`0041-retire-run-checkpoints.sql` `DROP TABLE`). Live-DB check: 17 rows / 565,248 B,
`max(updated_at)` = 2026-11-11 (zero writes since 0.33 went live), the FK is on the child side with zero view/trigger dependencies.

**Numbering and historical wording**: the U8/U9/S3/S4 numbers are **not reused**; the older content below this section (revision CAS, `checkpoint_stale`,
`204` semantics, the 0034 note about terminal runs reading empty) is kept in git history as history and **is no longer a live contract**.

**Same-named things that still stand** (do not delete them along with the endpoints): the error code `checkpoint_failed` is still a historical value
inside the **retryable code domain** (retry decisions for old archives must read it; `runner/lib/termination.js` states the reason); the `persistence_error.phase`
`checkpoint_before_tool` / `checkpoint_after_tool` phases must still be displayable in old events and old terminal states;
the `checkpoint` event type in the event stream, and the always-0 `deterministic.errors.checkpoint` in run state, are unrelated to this table.

### 9.8a runstate (saveRunState / loadRunState, the 0.9.0 eight-method contract, issue #43) (retired: issue #1347 slice B ⇒ endpoints deleted, requests get 404 `not_found`)

Since 0.6.0 the engine `TranscriptStore` contract requires 8 methods (fail-closed validation before the run starts; a missing one raises TypeError, host-upgrade-guide §2); `saveRunState`/`loadRunState` persist/restore the engine's deterministic run state (resume depends on it) into `runs.run_state jsonb` (schema.sql; invariant 3 "the DB is the source of truth for state"). (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)

#### `PUT /api/internal/runs/:id/runstate` (saveRunState / markRunState terminal marker) (retired: issue #1347 slice B ⇒ endpoints deleted, requests get 404 `not_found`)

The request has two shapes (merge-write semantics, `run_state = COALESCE(run_state,'{}') || patch`, with `runId` folded in):

```json
{ "run_state": { "stateVersion": 3, "deterministic": { "rounds": 2 }, "semantic": { "text": "…", "version": 1 } } }
{ "state": "succeeded" }
```

- `{run_state}`: the engine's saveRunState full merge (deterministic + semantic). (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)
- `{state}`: **the engine's terminal marker** (succeeded / unverified_error / guard_error / failed / aborted, 0.9.0 `termination.js finish()`)——merges the `state` field only and **does not touch `runs.status`** (the sole authority over the host-side terminal state remains §9.6 U2, runner §6.3-9).

Response `200 {ok:true}`. Errors: `400 validation_failed` (run_state is not an object / both shapes missing); `401/403/404` same as the other run-scoped write endpoints; `409 lease_lost`; `409 run_terminal` (terminal barrier, writes are no longer accepted); `429`; 5xx with backoff retry (§9.13).

#### `GET /api/internal/runs/:id/runstate` (loadRunState) (retired: issue #1347 slice B ⇒ endpoints deleted, requests get 404 `not_found`)

Response `200 { "run_state": { ... } }`; never written → `204` (the adapter returns `undefined`, and resume continues normally as "no state"). **A terminal run is still readable** (~~read semantics same as U9~~; U9 was retired along with #640). Errors: `401/403/404`; `409 lease_lost` while non-terminal; `429`; 5xx with backoff retry (§9.13).

### 9.8b session transcript (S1–S6, issue #81 P2)

> **Implementation status (2026-09)**: implemented along with `portal/src/internal.js` + `portal/src/http.js`, migration `0006-session-transcript.sql`.
> Per `docs/design/conversation-state.md` §4.1: the transcript key switches from runId to **sessionId** (= `:key`),
> copying the erix-agent CLI "pre-write + resume" pattern verbatim (zero engine changes). `runId` reverts to a purely operational identity.

**Coexists with the run-scoped endpoints (U5–U7/runstate)**: those endpoints are untouched and old runners keep working (backward compatible); **U8/U9 (run snapshot) were retired on 2026-11-17 (#640)** and are not among these endpoints; (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)
the S-series endpoints are the runner's default path from P2 on. Storage = existing tables plus columns + partial unique indexes (the assessment record is in the migration file's header comment):
(`transcript_rounds.transcript_key/dedup_key` generated columns, `record->>'dedupKey'`),
`chat_sessions.engine_run_state`. (0006 also added `transcript_key` + a partial unique index to the snapshot table —— that table was later dropped by (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)
#640's `0041`, but **the bytes of 0006 are frozen**; history is not rewritten.)

**Three auth layers** (aligned with the §9.1 per-container token): ① `Authorization: Bearer`; ② session ownership check
(`:key` = `chat_sessions.id`, it must belong to that container's user, otherwise 404 `session_not_found` / 403
`session_ownership_mismatch`); ③ **writer run fencing**: every S endpoint must carry the `?run_id=<writer runId>`
query parameter plus the `X-Claim-Token` header——the writer run must belong to that session (otherwise 400 `transcript_key_mismatch`)
and hold the currently valid lease (otherwise 409 `lease_lost`). After the terminal state the queue releases the claim_token → every write automatically
returns 409 `lease_lost` (the S endpoints offer no post-terminal reads; both reads and writes happen inside the active lease window).

**Row semantics (the key difference from U5)**: in CLI mode the host's pre-written row shares the **same round number** as the previous round's engine record (round = latestRound),
so S2's row-uniqueness criterion is `(transcript_key, dedup_key)` rather than `(key, round)`; `dedup_key` is idempotent——
on a crash re-run, replaying the same dedupKey returns `{inserted:false}` (**never produces a duplicate user message**); the same dedupKey with a different body
409 `round_conflict` (the fold update false→true counts as a legitimate UPDATE, same wording as U5). S1 row order is
`round ASC, append_seq ASC` (the persisted append order of migration 0016: several rows in the same round follow the archival **append** order; `created_at` can have
exactly identical rows and cannot be reconstructed deterministically——the same wording as the "S1 pagination" section below).

| Endpoint | Semantics |
|---|---|
| `GET /api/internal/transcript/:key` | load everything (`limit`/`cursor` pagination; **cursor is an opaque string** `<round>:<append_seq>`, see "S1 pagination" below) |
| `PUT /api/internal/transcript/:key/rounds/:round` | appendRound (body = the full RoundRecord, dedupKey required ≤256 characters, body ≤1MB) |
| ~~`PUT /api/internal/transcript/:key/checkpoint`~~ | **retired (#640)**: ⇒ `404 not_found`, see §9.8 |
| ~~`GET /api/internal/transcript/:key/checkpoint/latest`~~ | **retired (#640)**: same as above |
| `PUT /api/internal/transcript/:key/runstate` | saveRunState `{run_state}` / markRunState terminal marker `{state}` (merge write, the blob folds in `runId = :key`, engine contract `loadRunState(key).runId === key`); does not touch `runs.status` **retired (issue #1347 slice B)**: endpoint/method deleted ⇒ valid internal auth gets 404 `not_found` (not 405/500); the `runs.run_state` column remains (host knob carrier) |
| `GET /api/internal/transcript/:key/runstate` | loadRunState; none → 204 **retired (issue #1347 slice B)**: endpoint/method deleted ⇒ valid internal auth gets 404 `not_found` (not 405/500); the `runs.run_state` column remains (host knob carrier) |

**S1 pagination (`GET /api/internal/transcript/:key`, issue #338)**:

- `?limit=<1..10000>`: default 10000; truncates **by row** (the unit is **rows**, not rounds——one round of a 0.23 ledger spans several rows:
  1 carrier `:engine:round:<n>` + 1 assistant `:msg:<n>:0` + 1 `:msg:` per tool call, [measured] about
  2–3.3 rows/round ⇒ one page of 10000 rows ≈ 3000–5000 rounds).
- `?cursor=<round>:<append_seq>`: an **opaque string**, i.e. the **total-order cut point** of `(round, append_seq)` (do not assemble cursor values yourself,
  only pass the previous page's `next_cursor` back verbatim). The server selects rows with `(round, append_seq) > (cursor_round, cursor_seq)`,
  backed directly by the index `transcript_rounds_session_append_idx (transcript_key, round, append_seq)` (zero DDL).
- Response: `{ "records": [...], "next_cursor": "<round>:<append_seq>" | null }`. The field set of `records` is
  **verbatim identical to the record at the write entry point** (`append_seq` is an internal pagination column and does **not enter** the returned set); `next_cursor` = this page's **last row**
  cut point, and **is `null` only when this page has 0 rows** (once rows are fetched a cursor must be given, even if the cut lands in the middle of a round).
- **a round may span pages, but rows are never skipped**: the old implementation carried only round and filtered with `round > cursor` (strictly greater) ⇒ when a page boundary cut inside a round,
  the remaining rows of that round were **permanently skipped** ⇒ in the sequence built by the engine's `foldLedgerMessages` a `tool_use` was left unresolved ⇒ `validateMessages`
  threw `invalid_messages` (the cut point is stable, retrying does not help). So **the same round may be spread over two adjacent pages** in `records`, and callers must
  page through to the end via `next_cursor` and only then concatenate; "the round changed" must not be used as a page boundary.
- an illegal cursor shape (does not match `^[0-9]+:[0-9]+$`, including legacy numeric-only cursors) ⇒ `400 validation_failed` (`details.field = 'cursor'`,
  **zero new error codes**). **Deliberately no** compatibility with legacy numeric-only cursors: the only consumer is agentd, and it only passes back strings that portal gave it.
- **several rows in one round and the "carrier"**: the same `round` in `records` may have several **carrier candidate rows** (`…:engine:round:<n>`,
  `…:engine:round:<n>:resume`)——this is the normal shape of crash recovery (0.23's `:resume` rows carry only engine control text, see
  `messages: cloneState(resumeEngineText)` in `orchestrator.js`). The host-side line-by-line projection **takes the first carrier in row order for each round**,
  the wording and the #339 classification (reclassified from "defect to be fixed" to "pinned sentinel") are in
  `docs/design/conversation-state.md` §6 `逐行投影的载体口径与 #339 定性更正`——cross-document heading kept verbatim, that file's line 153; gloss: the carrier wording of line-by-line projection and the #339 reclassification correction.
  **this endpoint only hands out rows verbatim in `(round, append_seq)` order**; it performs no folding, merging, or deduplication.

**Runner-side wiring**: `markRunState('running')` still goes through U2 with the real runId (the runs table lifecycle; sessionId never enters U2); (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)
the host pre-writes dedupKey = `<key>:input:<messageId>` (`messageId` comes down via the U1 ticket `run.message_id`);
when resume=true it does not pass initialMessages/initialUserMessage (the engine's recovered records are the full context); **from P3 PR③ on, neither side ever passes `initialMessages`**
(the "text injection" chain of issue #69 was retired wholesale: the ticket `run.history`, `RUN_START.history`, `runner/lib/history.js`
and the `STATION_HISTORY_MAX_*` env are all deleted; non-resume passes only `initialUserMessage = run.task`, matching the upstream CLI's
`...(resume ? {} : { initialUserMessage })`). Deployment order:
**portal deploys first (the S endpoints are purely additive and old runners notice nothing), the FDE image (runner/agentd/worker) deploys afterwards**.

### 9.8c terminal-marker channel and ledger recovery rows (#500 / #43; #777 A3 supplementary registration)

The five endpoints of this section (table below) **exist only on the internal face, in the session and run scopes**; auth is isomorphic to the other U/S endpoints: every request
`Authorization: Bearer <per-container token>` (§9.1) + the session ownership gate (`fetchSession`) + writer run fencing
(the `?run_id=` is required, the writer run must belong to that session, and `X-Claim-Token` must equal the current live lease).
**They are not same-origin interfaces**: the container↔portal internal channel goes through Traefik's `ipAllowList` (the §9.1 row), and the browser cannot get that token.

| Endpoint | Response | Idempotent / read-only |
|---|---|---|
| `GET /api/internal/runs/:id/runstate/status` | `200 {status:{…}}` or `204` (no body)| read-only **retired (issue #1347 slice B)**: endpoint/method deleted ⇒ valid internal auth gets 404 `not_found` (not 405/500); the `runs.run_state` column remains (host knob carrier) |
| `GET /api/internal/transcript/:key/runstate/status` | same as above | read-only **retired (issue #1347 slice B)**: endpoint/method deleted ⇒ valid internal auth gets 404 `not_found` (not 405/500); the `runs.run_state` column remains (host knob carrier) |
| `GET /api/internal/transcript/:key/recovery-rows` | `200 {rows:[…]}`; **empty = `{rows:[]}`, never `204`** | read-only |
| `PUT /api/internal/transcript/:key/recovery-rows` | `200 {added:true\|false}` | idempotent (same `dedupKey` + same payload ⇒ `false`)|
| `DELETE /api/internal/transcript/:key/recovery-rows` | `200 {cleared:true\|false}` | naturally idempotent |

#### The terminal-marker channel: `/api/internal/runs/:id/runstate/status` and `/api/internal/transcript/:key/runstate/status` (retired: issue #1347 slice B ⇒ endpoints deleted, requests get 404 `not_found`)

This is the **read-only counterpart** of the two `…/runstate` write endpoints in §9.8a / §9.8b (engine `loadRunStateStatus`). (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)

- **What it reads is a standalone column, not the blob**: the run scope reads `runs.run_state_status`, the session scope reads
  `chat_sessions.engine_run_state_status` (column = migration `0014-run-state-status.sql`). When the column has a value it **is the response**, (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)
  this site neither rewrites nor supplements it: `200 { "status": <the column's raw text> }`——so what `status` contains is decided by the write side
  (what §9.8a writes is `{status, runId, ts}`; `http.js` does not process it).
- **Legacy-shape fallback (a compatibility surface, not a second source of truth)**: only when the status column is `NULL`
  does it look at the `state` strings inside the old `run_state` / `engine_run_state`, and returns `200 {status:{status:"<that string>"}}`; if neither has one ⇒ **`204` with no body** (not `200 null`). (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)
  Implementation: `internal.js:1933-1951` (both the fallback and the throw live here, shared by the two endpoints).
- **A malformed shape is `500`, not `204`**: there is a status column but it is not an object carrying a non-empty `status` string, or the legacy blob is invalid ⇒
  `500 run_state_status_corrupt` (`internal.js:1933-1951`). The distinction is deliberate: "no terminal state" and "the ledger is corrupt" must stay separate.
- **`X-Claim-Token` is only checked while non-terminal** (same wording as §9.8a's `GET …/runstate`): `loadRunStateStatus` first evaluates (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)
  `isTerminal` and only calls `assertClaimToken` when non-terminal (the session one: `internal.js:2009-2010`; the run one: `internal.js:2206-2207`)
  ⇒ **still readable after the terminal state** (this is its **key difference** from the three recovery-row endpoints below).
- **the session one additionally requires `?run_id=<writer runId>`**: it shares one gate with the whole §9.8b branch (missing ⇒ `400 validation_failed`,
  `details.field='run_id'`, `http.js:6040-6044`); a writer run that does not belong to that session ⇒ `400 transcript_key_mismatch`.

#### The ledger recovery-row trio: `/api/internal/transcript/:key/recovery-rows` (issue #500)

the portal face of engine 0.33.0's three optional methods (`listRecoveryRows` / `appendRecoveryRow` / `clearRecoveryRows`);
table = `transcript_recovery_rows` (migration `0038-transcript-recovery-rows.sql`, **a new table rather than new columns on `transcript_rounds`**,
the reason is written in that migration's file header: recovery rows do **not enter** `load()` / `loadRawRows()`. ⚠ **session scope only**:
this site has **no** run-scoped `/runs/:id/recovery-rows` (the engine's `runId` here is the transcript key = sessionId).

- **The three auth layers match the other S endpoints verbatim, but there is **no** terminal-state exemption**: all three methods call `assertClaimToken` unconditionally
   (`internal.js:2094`, `:2106`, `:2135`, contrasted with the conditional form at `:2010` / `:2207`) ⇒ **after the run reaches its terminal state, any of the three that reaches the lease check returns `409 lease_lost`**, `GET` included.
   ⚠ **do not read it as "always 409 after the terminal state"**: the lease check is **not the first statement of the function**——`PUT` first runs `assertRecoveryRowBody(body)` at `:2101`, and **only then** `assertClaimToken` at `:2106`, so an **invalid body reaches `400` first**; the HTTP layer's JSON parsing and size gate come even earlier. A terminal state does invalidate the lease——the normal terminal transaction updates `runs` and clears the queue's `claim_token` / `lease_until` at the same time, see `internal.js:1116-1123`. This differs from the
  `runstate/status` (readable after the terminal state), and it is a difference this site keeps on purpose: recovery rows only matter while something is "running / about to resume".
- **`GET` never returns `204`**: the empty set is `200 {"rows":[]}`. Row order is **`append_seq` ascending** (the persisted append order, **not time**;
  `transcript-store.js:386-395`), and what comes back is the `record` **itself** (the table's `round` column is **not merged into it**).
  why not return `204`: in the contract, "empty" (a legitimate degradation) and "the read is broken" (not an array ⇒ `recovery_rows_unreadable` is terminal) are two different outcomes,
  `204` would be parsed into `null` and flatten the two together.
- **`PUT` idempotency and conflicts**: the idempotency key is `PRIMARY KEY (transcript_key, dedup_key)` (migration 0038:63); the payload fingerprint and the round record use
  **the same ruler** (the top level drops `dedupKey`/`roundKey`/`round`/`ts`) ⇒ same key + same payload ⇒ `{"added":false}` (no new row, no overwrite),
  the same key with a **different** payload ⇒ `409 recovery_row_conflict` + `details {dedupKey, existingFingerprint, incomingFingerprint, differingFields}`,
  **neither overwrites nor silently drops** (`internal.js:2101-2129`). This site **dresses up only this one** failure kind as 409: every other failure is rethrown as-is into 5xx
  (agentd does only bounded retries for the read methods, `RECOVERY_ROWS_MAX_RETRIES`).
- **`PUT` request-body constraints (two gates, and the order has a trap)**: first the §1.5 `Content-Type` gate (this route **does** have `requireJson`),
  then the HTTP-layer size gate of **640 KiB** (`http.js:5893`, over the limit ⇒ `413 payload_too_large` (`readJsonBody`)); then the endpoint's own record gate
  (`assertRecoveryRowBody` at `internal.js:2060-2090`): `kind` must be `"recovery"` / `dedupKey` non-empty and ≤**255** characters
  (the same number as `CHECK (length(dedup_key) <= 255)` in migration 0038:53) / `round` a non-negative safe integer / the record itself ≤**512 KiB**
  (`internal.js:2050`)——**the two numbers coming from different sources is not a typo**: 512 KiB is the business ceiling for "carrying one `partial-text`", 640 KiB is the envelope ceiling.
  ⚠ **one unpinned landing point**: the shape guard for `recoveryEvent = "tool-executed"` sits in the **storage layer** (`recoveryRowWriteProblem` at `transcript-store.js:296-302`),
  it throws a **plain `Error`**, not an `InternalError` ⇒ per the top-level mapping at `http.js:1155` it lands on **`500 internal`**, not `400`
  (this section only reads the source live and runs no end-to-end test, so it is marked **[unverified]**; making it reliably return 400 means changing the implementation, not the document).
- **`DELETE`**: `{"cleared":true}` = at least one row was deleted, `false` = there was nothing there (**both are success**); the engine calls it **on a fresh start,
  before the first round is written**. It **only hits the recovery-row table** and never touches `transcript_rounds` (`transcript-store.js:400-402` treats "zero hits for `DELETE FROM transcript_rounds` site-wide" as the premise that a fold rebuild is provably lossless; this DELETE does not touch a single byte of that table).
- **Unrelated to the `partOf` chained rows of #341 / #367** (the item the ticket names explicitly): recovery rows **never carry body text** (`messages` is always empty,
  the file header of migration 0038), so structurally they cannot carry shard rows; and unlinking a `partOf` **chain** (not "one hop") exists only on the **ledger read side**
  `portal/src/transcript-fold.js:36-45` (upstream erix-agent #415 is unfixed, this site unlinks first). ⇒ **neither the read nor the write side of these five endpoints needs unlinking**,
  do not bolt fold wording onto recovery rows just to "stay aligned with #341".
- **Error codes (apart from `recovery_row_conflict`, a new code #500 brings itself, every other one is an existing §9.13 code)**: `401 token_invalid` /
  `401 token_revoked` (`authenticateContainer`, `internal.js:206`, `:219-221`) / `400 validation_failed` (including
  a missing `?run_id=` and a transcript key that is empty or >128 characters, `details.field='key'`, `internal.js:1786-1788`) /
  `404 session_not_found` / `403 session_ownership_mismatch` (`internal.js:1792-1795`) / `404 run_not_found` /
  `403 run_ownership_mismatch` (`internal.js:254-257`) / `400 transcript_key_mismatch` (the writer run does not belong to that session,
  `internal.js:1802-1806`) / `409 lease_lost` / `413 payload_too_large` (`PUT` only).
  ⚠ the ownership gate on the internal face is `internal.js`'s **own** copy of `fetchSession` / `fetchRun`, **not** the user-facing
  `sessions.js#fetchSession`: the two sets land differently, do not carry §4.24.9's wording of "an illegal shape also returns 404" over here.
  this face **does no UUID shape pre-check** (`decodeUuid` only decodes + lowercases), so an **id string with an illegal shape** goes straight into the `uuid` column comparison
  ⇒ PG `22P02` ⇒ per `http.js:1155` it lands on **`500 internal`**, **not 404** (the PG-side `22P02` is an existing [measured] conclusion,
  see §4.24.4; the end-to-end half is **[unverified]** in this ticket).

### 9.9 usage reporting

**No dedicated endpoint** (runner §4.2): run usage is reported along with the §9.6 terminal payload (`usage`), and portal writes `runs.usage` + `usage_ledger` in the same transaction (`source='erix'`, one row per run, `UNIQUE(run_id, source)`, model.md §1.14). Gateway-side usage is pulled periodically by portal from the LLM gateway into `usage_ledger` (`source='gateway'`, spec §11.4), never passing through the container.

### 9.10 approval (U10/U11)

#### `POST /api/internal/runs/:id/approvals` (U10: create an approval ticket)

Request:

```json
{
  "tool_call_id": "tc_301",
  "round": 4,
  "name": "bash",
  "input_digest": "rm -rf node_modules && pnpm install"
}
```

Response `201`:

```json
{ "approval_id": "ap_77" }
```

**Who creates the `tool_calls` rows and when——issue #10**: the `tool_calls` rows are **not created by U10**; portal creates them with an **idempotent upsert** during **U3 event reporting** for `type:"tool_use"` events——`INSERT ... ON CONFLICT (run_id, call_id) DO NOTHING`. Later `tool_result`/`tool_call_delta` update the derived fields `result_digest`/`duration_ms`/`judged` etc. by `call_id`. Therefore, when U10 creates an approval ticket the `tool_calls` row necessarily already exists, which satisfies the composite foreign key of `approvals`, `(run_id, tool_call_id) REFERENCES tool_calls (run_id, call_id)`.

Idempotency: **at most one ticket per tool call** (`approvals` `UNIQUE(run_id, tool_call_id)`, schema.sql); creating again with the same `tool_call_id` → portal returns the original ticket `200 { "approval_id": "ap_77" }` (the scenario where agentd re-claims after a restart + resume and reaches the same tool again, runner §10.2).

`tool_call_id` is the **external `call_id`** (the `tool_call_id` of the `tool_use`/`tool_result` events in the event stream, a string such as `tc_301`), **not** the internal primary key `tool_calls.id` (uuid, never exposed); the canonical rule is in model.md §1.19. ⚠️ If #10 reclassifies `tool_call_id` as a UUID, then #10 prevails and `approvals` / `tool_outputs` / `tool_calls` are updated in step (schema.sql / model.md §1.19).

Errors: `400 validation_failed` (missing `tool_call_id`/`name`, or no `tool_calls` row corresponding to that `tool_call_id`); `401 token_invalid / token_revoked`; `403 run_ownership_mismatch`; `404 run_not_found`; `409 lease_lost`; `409 run_terminal` (a terminal run no longer accepts approval tickets); `429 rate_limited`; 5xx with unlimited backoff retry (§9.13).

#### `GET /api/internal/approvals/:id` (U11: result polling fallback)

Response `200`:

```json
{
  "status": "approved",
  "decided_by": "u_alice",
  "decided_at": "2026-09-12T09:06:00.000Z",
  "note": "optional remark"
}
```

```json
{
  "status": "expired",
  "expired_at": "2026-09-12T09:15:00.000Z"
}
```

| Field | Description |
|---|---|
| `status` | `pending` \| `approved` \| `denied` \| `expired`. When `pending`/`expired`, `decided_by`/`decided_at`/`note` are omitted; when `expired`, `expired_at` is attached |
| `decided_by` / `decided_at` / `note` | returned only for `approved`/`denied` |
| `expired_at` | returned only for `expired` (the moment portal stamps `expired`) |

Getting the decision and the suspension semantics (runner §10.1/§10.2):

- **Dual channels**: SSE `approval_decision` is the primary one (real-time, §9.12); while the worker is suspended, agentd polls this endpoint every **5s** ⚠️ as a fallback (so an approval does not deadlock when the SSE link drops). Whichever arrives first takes effect.
- **Timeout semantics (issue #10, written down as settled per the topology.md §4-L6 conclusion)**: **10 minutes** ⚠️ suspended with no decision → **portal's approval reaper moves `pending → expired`** (writes `expired_at`, fixing #10's "the ticket sits in pending so the audit record is distorted"); the worker side applies a matching local timeout and continues as **denied**. Both ends converge: the worker does not wait for portal to stamp it (locally, whichever comes first within 10min is handled as denied), and portal's `expired` is the **authoritative audit state** ("timed out undecided").
- **Late-decision handling (a decision made after `expired`)**: the FDE clicks a decision after the approval ticket has already `expired` (public `POST /api/approvals/:id`, §4.8) → **`409 approval_expired`** (the decision is **not accepted and does not change the state**), and portal writes the audit record (`approval.decision_late`); when U11 polls and sees `expired`, agentd converges as denied (the run has long since continued, isomorphic to §10.2's "the FDE clicks approval only after the run is terminal").
- **Denial semantics**: on denied the worker **does not throw**——it returns "this tool call was denied by the FDE" to the engine as tool_result text, and the model decides whether to change course or wrap up, so that one denial does not blow up the whole run.
- during suspension the heartbeat keeps renewing the lease as usual, and the run is not re-claimed.

### 9.11 `POST /api/internal/runs/:id/release` (U12: actively abandon a claimed task)

Used when the post-claim preparation work (v0.1.x: worktree creation / worker fork; after the D8 revision agentd only guarantees that `~/projects/<name>` exists and no longer creates a worktree ⇒ [`../design/fde-platform.md`](../design/fde-platform.md) appendix A.1) fails, or when the worker crashes (runner §6.2/§6.4).

Request:

```json
{ "reason": "worktree_failed" }
```

The reporting shape for a re-queue after the worker was killed (**issue #288 additive**; with no kill, not a single extra field is sent):

```json
{ "reason": "watchdog_silent", "killed_by": "watchdog", "silent_ms": 301584 }
```

| Field | Description |
|---|---|
| `reason` | string, required, non-empty, ≤ 64 characters. An open value set (easy to extend to new scenarios, **no enumeration whitelist** ⇒ new values need no coordinated release), common ones: `worktree_failed` (worktree creation failed; **a legacy value**——after the D8 revision the runner no longer builds worktrees and new code no longer produces it, but it is an open value and still exists in old agentd and in historical events; the value itself is not changed) / `worker_crashed` (the worker exited unexpectedly) / `fork_failed` / `prep_failed` / `agent_shutdown`; **new since #288: `watchdog_silent`** (the F6 in-execution silence watchdog declared it dead; previously misreported as `worker_crashed`) |
| `killed_by` | **issue #288 additive**, optional: `watchdog` (declared dead by the F6 in-execution silence watchdog, the watchdog of defect A) \| `crash` (the worker exited unexpectedly). **Only these two values are accepted**; a missing or illegal value ⇒ treated as "no kill report", **no 400 and no event written** (old agentd, and releases where "the worker never started at all", all take this road). It decides whether portal synthesizes `attempt_killed` (§5.3 type 14) |
| `silent_ms` | **issue #288 additive**, optional number: the silent duration before death was declared. portal writes it into the event payload only when `Number.isFinite(v) && v >= 0` (rounded to an integer), otherwise **the entire key is absent**——`0` is never used to fake "there is a silent duration" (same wording as `duration_ms` in #283) |
| `next_retry_in_ms` | **issue #288 additive**, optional number: reserved for "host-side backoff"; portal writes it into the event payload verbatim; **the current agentd does not send this field** (not sent means the key is absent) |

**The "no kill ⇒ zero fields" wording (#288, implemented on the agentd side)**: agentd carries `killed_by`/`silent_ms` only when it **really** killed the worker; releases of the `fork_failed` / `prepare_cwd_failed` / `run_data_failed` / `agent_shutdown` kind send not a single extra field, so portal writes not one `attempt_killed` (a zero event surface), and the same holds when old agentd runs mixed with a new portal.

Response `200` (returns an object):

```json
{
  "run_id": "9d3b2f1e-...",
  "run_status": "running",
  "queue_status": "pending",
  "attempts": 1,
  "max_attempts": 3,
  "outcome": "requeued"
}
```

| Field | Description |
|---|---|
| `outcome` | `requeued` (back to `pending` awaiting a re-claim) \| `failed_max_attempts` (exhausted, the run's terminal state is `failed`) \| `cancelled` (the run has stopped) |

**State transitions (aligned with `max_attempts`, default 3, schema.sql `run_queue.max_attempts`)**:

| Precondition | portal action | `outcome` |
|---|---|---|
| `X-Claim-Token` mismatch (the run has already been re-claimed) | refused, produces no state change at all | —(`409 lease_lost`) |
| `run_queue.status = 'cancelled'` or `runs.status = 'cancelling'` (the user already stopped) | queue → `cancelled`; runs → `finished` (`termination.reason='aborted'`) | `cancelled` |
| `attempts < max_attempts` | `run_queue` → `pending` (clears `owner_container_id`/`lease_until`/`claimed_at`, **keeps `claim_token`** so that a repeated release can replay idempotently, with fencing guaranteed by clearing lease_until); **`runs.status` is unchanged** (an attempt-level failure does not jump back, A5 finalized; if the crash scene was `running`, it is still `running` after the re-queue and is not written back to `queued`). **When `killed_by` is present, the same transaction appends one `attempt_killed` (§5.3 type 14, idempotency key `<run_id>:attempt-killed:<attempt>` + `ON CONFLICT DO NOTHING`, seq via `allocSeq`, pushed to the session SSE after commit)**; the `running→queued` row of the §9.6 U2 transition table stays **illegal**, release no longer bypasses it; re-claiming relies on `tryClaim`'s `runs.status IN ('queued','running')` plus lease expiry/`pending` (message safety is independent of the run state; message safety rests on "writing the transcript and inserting `run_queue` in the same transaction"). After a re-claim on the same run, `attempt > 1` continues (model.md §2.8 A1/A5) | `requeued` |
| `attempts >= max_attempts` | queue → `done`; runs → `failed` (`max_attempts_exceeded`) | `failed_max_attempts` |

**Combined semantics**:

- **`attempts < 3` and cancelled**: the cancelled branch takes priority (a user stop outranks re-queue)——stop semantics cannot be reversed by release.
- **lease_lost**: the precondition of release is that "agentd still holds a valid lease"; if the run has already been re-claimed (the old `claim_token` is invalid), release always returns `409 lease_lost` (so an old agentd cannot release a run someone else has claimed).
- **Repeated release**: under the same `claim_token`, while the run has not yet been re-claimed, the second release returns the first result (idempotent, no second state transition); if after the first release the run has been re-claimed, the old `claim_token` → `409 lease_lost`.
- **Kill reports and events (#288)**: `attempt_killed` and the queue rewrite share **one transaction** (moving it after `COMMIT` is a defect: the commit succeeds but the follow-up event write fails ⇒ the user never sees that re-queue); a failed `COMMIT` ⇒ the event and its seq roll back together, leaving no orphan event that "says killed but never re-queued". At-least-once duplicate reporting of the same attempt ⇒ still exactly one row, and the second time does not push SSE.
- **Terminal-state additive (#288)**: the `attempts >= max_attempts` branch synthesizes `run_end` whose `error.code` **is still `max_attempts_exceeded`** (an existing contract must not be changed, §6.4); when kill information is present it adds `last_reason` / `last_silent_ms` additively (no kill ⇒ neither key appears).
- **The reaper's symmetric path——issue #292**: this endpoint presupposes that "agentd is still alive and reports actively". When **the reporter itself dies**——agentd killed / container `docker kill` / OOM / network cut——⇒ there is no U12 call at all, and convergence is instead done by the run-lease reaper, `reapExpiredRuns`, which every 15s scans `status='claimed' AND lease_until < now()`, with a matrix identical to the table above. It likewise synthesizes one `attempt_killed` **inside the same transaction of the `attempts < max_attempts` back-to-pending branch**, per §5.3 type 14: the same idempotency key `<run_id>:attempt-killed:<attempt>`, `seq` via `allocSeq`, `ON CONFLICT (run_id, client_event_id) DO NOTHING RETURNING id`, **no SSE push when no row was really inserted**, and the push happens only after `COMMIT`; fixed `killed_by:'crash'` / `reason:'lease_expired'`, **no `silent_ms`**. The `attempts >= max_attempts` branch likewise adds `last_reason:'lease_expired'` additively, `error.code` is still `max_attempts_exceeded`, **no `last_silent_ms`**; the `cancelling` branch still only synthesizes `run_end(aborted)` and does not write `attempt_killed`. **No new error code, and the `outcome` values do not change**——the reaper is not an HTTP endpoint, its result stays inside the internal loop; known boundary: inside the window where the lease has not expired but the worker is dead, ≤ 90s, there are still zero events——the reaper can only observe the fact that "nobody renewed the lease".
- **New `reason` value `watchdog_silent`——#288**: when the F6 in-execution silence watchdog declares death, it uses this value to report `reason` inside `onWorkerExit` of `reapWorker`; before defect A it was misreported as `worker_crashed`. `reason` is a free string with no enumeration whitelist, and an old portal that meets an unknown value still requeues as usual——**no coordinated release needed**.

Errors: `400 validation_failed` (`reason` missing / too long); `401 token_invalid / token_revoked`; `403 run_ownership_mismatch`; `404 run_not_found`; `409 lease_lost`; `409 run_terminal` (the run is already terminal, release is meaningless); `429 rate_limited`; 5xx with unlimited backoff retry (§9.13).

### 9.12 `GET /api/internal/stream` (the SSE downlink channel)

Kept connected permanently; on a drop it reconnects with exponential backoff (1s→2s→5s→10s→30s capped). Event type table (runner §4.3):

| `event:` | Fields | Semantics | agentd action |
|---|---|---|---|
| `run_assigned` | `{run_id, queue_id}` | **a wake-up hint**: there is a new task available to claim; **carries no authoritative payload** (the claim response is the authoritative payload) | if the current claim sits in a hold gap, issue a claim immediately |
| `approval_decision` | `{approval_id, run_id, decision, note, decided_at}` | the approval result's **fast lane** | resolve the await of the corresponding worker (§9.10) |
| `stop_request` | `{run_id, reason}` | portal has already written `cancel_requested_at` (§4.5), termination is required | IPC `abort` → worker; if this run is absent (already ended), ignore |
| `steer_request` | `{run_id}` | **the user asks to steer** (issue #370, §4.3a): portal has already written that utterance into `queued_inputs` and stamped this run with `cancel_requested_at` (**`status` is still `running`**) | IPC `steer_arm` → the worker **installs the marker** (**not abort!**). Inside erix-agent's `onRound` (this round's transcript already persisted, before the next provider call), the worker calls `abort()` itself ⇒ the tool call in flight **runs to completion**. If the run is not found (already ended / not in this container), ignore it: the queue is not lost because of this, and terminal-state dequeue will deliver it as a new run |
| `revoke` | `{reason}` | token revoked / container decommissioned | stop claiming new tasks; runs in flight continue to their terminal state, then exit |
| `ping` | `{ts}` | 15s keep-alive | update the "downlink health" marker; consecutive misses trigger a reconnect |

### 9.12a `POST /api/internal/subagent-sessions` (U13: give a `delegate` child run its own session)

Issue #1288, design `docs/design/subagent-sessions.md`. Called by the **worker through agentd**: the worker holds only `run_id`/`session_id`, while both the container token and the parent's `X-Claim-Token` live in agentd (runner-integration.md §9).

```
POST /api/internal/subagent-sessions
X-Claim-Token: <parent run claim_token>
{ "parent_session_id": "<uuid>", "parent_run_id": "<uuid>", "child_run_id": "sub-<uuid>", "task": "<non-empty string>" }
```

**Optional field `background` (boolean, default `false`; issue #1303 T10, cross-PR contract with #1322)**:
since #261227-08 **every** child is a detached background child (`docs/design/subagent-sessions.md` §15), so the runner
sends `true` on every request. Portal writes it onto the **child run
row** (`runs.background`) and that column — not `trigger_kind`, which is `subagent` for both shapes — is what the
notification outbox keys on: a foreground child's result already arrives as the parent's `delegate` tool result, so
notifying it again would have the model say the same thing twice. A non-boolean value is `400 validation_failed
details.field=background` (never coerced: `"false"` would silently become "foreground" or "background" depending on
who wrote `Boolean()`), and a missing key means `false` — old agentd versions keep today's behaviour verbatim. A
`background` of `false` on this endpoint is therefore now reachable only from a hand-made request or an old agentd.
  → 200 { "session_id": "<uuid>", "run_id": "<uuid>", "claim_token": "<the child's>", "lease_until": "<iso>", "replayed": false,
          "ticket": { …the same shape claim hands a main run…, "session_kind": "subagent", "lease_until": "<iso>" } }
```

**`task` 的 Presence 就是模式开关（issue #1300）** — 不是「缺了就 400」。The old agentd (#1288) sends only the three identity fields, and deployment order is portal-first: the FDE image rolls later. So a body **without** the `task` key keeps the pre-#1300 **response shape** byte for byte — exactly five keys (`session_id, run_id, claim_token, lease_until, replayed`), no `ticket`, no task validation, no message written, and no `platform_prompts` read. **The SQL path is not what “逐字不变” refers to**: the in-transaction parent re-check, the per-parent-run capacity advisory lock, and the `runs.model` write run in **both** modes — they close holes that exist whoever is asking, so a legacy request can also be refused with `409 parent_container_mismatch` / `parent_run_not_active`. A body **carrying** the key is ticket mode: `task` must be a non-blank string or it is `400 validation_failed` with `details.field='task'` (checked before `BEGIN`, so a rejected request never leaves a child session without an input). `attachments` and `cwd` are **not** accepted: attachments are metadata of a message a human sent, and the child's cwd is inherited from the parent session verbatim.

**Why portal assembles the ticket instead of agentd copying the parent's (M1: the child run now executes in its own worker).** Every field the child worker needs must be the **child's own**: `message_id`, `attempt`, `resume`, `attachments`, `max_rounds`, `model`, `lease_until`. Copying the parent's ticket gets all seven wrong — `resume: true` alone would make the child's engine resume the **parent's** ledger. So the response is additive (`ticket` appears next to the existing five keys) and the ticket itself is produced by the **same** `assembleTicket` that serves `POST /api/internal/claim`, with `attempts: 1` (a child is never re-claimed ⇒ `resume` is always `false`), `attachments: []`, `max_rounds: null` (`host_max_rounds` is the budget of the parent's send, not the child's), `model` = the parent owner's active binding (same fragment claim writes `runs.model` from), `review_only` inherited from the parent (`run_state->>'host_review_only'` — a read-only review run's child must not get write access), plus two added keys: `session_kind: "subagent"` and `lease_until` (same value as the top level, so agentd reads one place). `agents_md` / `engine_prompts` / `role_name` / `role_description` are **also present**, rendered through the **same** entry point `claim` uses (`resolveTicketPromptOverrides` in `internal.js` — one shared function since #1300, so there is no second copy to drift): the platform convention body (with `{{language}}` replaced by the owner's locale), the engine prompt groups (`judge` 5 keys + `summarizer` two — without them the child's engine silently falls back to its built-ins and the fold-summarizer / judge wording stops matching the platform), and the owner's role name/description (from the same `user` object that feeds `git_identity` / `locale`). The discipline is claim's, unchanged: a failed read or render logs **one** locatable warning and simply **omits the key** (never an empty string, never a blocked spawn), the row is read **once** per spawn (`agents_md` and `engine_prompts` share one `resolved`), and none of it happens in legacy mode — a request without `task` performs no `platform_prompts` read at all, because the old agentd never eats a ticket.

**What it writes, in one transaction**: one `chat_sessions` row (`kind='subagent'`; `user_id`/`project_id`/`cwd` inherited from the parent session; `parent_session_id`, `parent_run_id`), one `runs` row (`status='running'`, `trigger_kind='subagent'`), and one `run_queue` row that is already `claimed` (`attempts=1, max_attempts=1`). Three separate writes would leave shapes nothing can converge: a session without a run cannot be written to, a run without a lease cannot pass its own fencing.

Ticket mode (#1300) writes **two more rows and two more columns**, still in that one transaction, in the order `postMessage` uses: `allocSeq` → a `messages` row (`role='user'`, `content=''` — the anchor, since the projection maps the input row onto it exactly) → `appendUserInputTurn` (engine-side dedupKey `<child session id>:input:<messageId>`, round derivation, idempotency) → the `runs` row → `UPDATE messages SET run_id`. Without them the child session reads back **empty** through `GET /api/sessions/:id`, and the same read path `claim` uses to build `ticket.task` can never hit. `runs.model` is set **in the INSERT**: a child never goes through `tryClaim`, so the `UPDATE runs SET model = …` that serves main runs never fires for it and the column would stay NULL forever.

**Capacity (concurrency is admitted in agentd, not here).** Admission lives in agentd (M1 T5 — only it knows how many worker slots the host has left) and is what `409 child_capacity_full` used to mean when it came from **this** endpoint: **#261227-08 removed portal's cumulative per-parent-run cap** (it was `SUBAGENT_MAX_CHILDREN_PER_PARENT_RUN = 32`, enforced by a count-then-insert `SELECT COUNT(*)`; both are gone, so this endpoint never refuses on "how many children this parent has produced in total" — see `docs/design/subagent-sessions.md` §15). Portal still refuses the shapes that mean something is wrong: depth 1 (a `kind≠'main'` session cannot be a parent). The `pg_advisory_xact_lock(hashtext('subagent-capacity:' || parent_run_id))` **stays**: it serialises child creation for one parent run (the parent re-check plus the child `INSERT`), keyed per parent run so children of different parents never contend. Advisory locks are **not** part of the row-lock order discussed below, so this does not re-open the deadlock cycle that forbids explicit row locks here. agentd's own concurrency verdict is still delivered to the parent as a `child_capacity_full` **tool error** (`subagent_run_response`), never as a portal 4xx, so the `retryable:false`-versus-429 argument above stays historical rather than load-bearing. **issue #1369:** because the runner's host `execute` now runs a **synchronous admission barrier** on the dispatch IPC (see `docs/design/subagent-sessions.md` §13.1 / `runner-integration` §18.9), such a `child_capacity_full` tool error reaches the model as a real `{ok:false, reason:'child_capacity_full', …}` instead of being masked behind a fake `ok:true`; the barrier also introduces the **host-side** reason `dispatch_unconfirmed` (dispatch outcome uncertain — barrier timeout / `ipc_timeout` / `aborted` / `ipc_closed`), which likewise never becomes a portal HTTP status.

**In-transaction parent re-check (#1300)**, after `BEGIN` and before any child row: the parent's queue row must name **this container** as `owner_container_id` (before #1300 ownership was checked only by user, so a rebuilt container could spawn with a stale lease), and `runs.status` must still be `queued`/`running`. Violations are `409 parent_container_mismatch` (`details.owner_container_id`) and `409 parent_run_not_active` (`details.status`) — a `cancelling` parent has a user waiting for it to stop, and a child spawned then has nobody to converge it. Both checks are plain reads: **still no row lock** (the reasoning above is unchanged; FK `FOR KEY SHARE` is all this transaction takes).

**…and one check is never a fence: the cancel race is closed by three of them (reviews P1 cp-2612261654 + re-review cp-2612261713).** The difficulty is that `stopSession` moves the parent to `cancelling` **while keeping its lease** (the worker still needs it to report the terminal state), so 「the lease is still valid」 is not 「the parent is still spawnable」 — and no single read can prove the latter, because under MVCC every statement sees only its own snapshot. **Row locks are not an option here** (see the lock-order ruling above, `provisioner.js:1459`), so the fence is layered instead:

1. **Statement predicate** — the status rides inside the child session INSERT itself:
   `WHERE EXISTS (SELECT 1 FROM run_queue q JOIN runs r ON r.id = q.run_id WHERE … AND r.status IN ('queued','running'))`. Atomic within that statement's snapshot; covers every cancel committed **before** it.
2. **Pre-commit re-check** — after all writes and **before `COMMIT`, in the same transaction**, `SELECT r.status FROM runs r WHERE r.id = $1` runs again. Under READ COMMITTED each statement sees the newest committed snapshot, so this sees any `stopSession` that committed since the predicate was evaluated. Not spawnable → `409 parent_run_not_active` → `ROLLBACK`: nothing is written. The replay branch (0 rows) carries the same check.
3. **Post-commit re-check + compensation** — the gap between check 2 and `COMMIT` is milliseconds but not zero, and by then the child **is committed**, so it cannot be rolled back: the endpoint re-reads the status outside the transaction (newest committed snapshot again) and, if the parent is no longer spawnable, compensates that one child — `runs.status='failed'` with `error={code:'parent_run_not_active',message,retryable:false}`, `termination={reason:'aborted',detail:'parent_run_not_active_after_child_commit'}`, `ended_at=now()`, and its `run_queue` row dequeued exactly the way `sessions.js#stopSession` does (`status='cancelled'`, `claim_token`/`owner_container_id`/`lease_until`/`claimed_at` cleared) — then throws the same `409` (`details.compensated` says whether the compensation actually touched the row). Compensation runs in its own small transaction; if it fails it logs **one** warning and still returns the 409, because the real backstop is the reaper (`max_attempts=1` converges the child to `failed`) and the caller's answer must not become a 500. **Revocation — not 「the token only ever existed in this response」 — is what makes the 409 safe** (review cp-2612261730: that argument does not hold, because a concurrent replay can answer `200` with that same token *before* the compensation runs). A `claim_token` is authoritative only while the `run_queue` row still carries it together with a live lease, so clearing it stops every token ever handed out for that child from passing any **later** token check. **Stated exactly — and no wider (review cp-2612261741):** what gets rejected is an operation that still performs a token check afterwards. Other internal write endpoints **that reach the token check** answer `409 lease_lost` (`assertClaimToken`); **`heartbeat` is not one of them** — it answers HTTP `200` and marks the entry `runs[].lease='lease_lost'`. Some write endpoints check `runs.status` *first*: `putRound`'s `fetchRun` tests `isTerminal`, so a terminal child gets `409 run_terminal` and never reaches the token check (review cp-2612261749). **An in-flight write is not caught**: paths like `putRound` are three separate statements (`fetchRun` → `assertClaimToken` → a bare `INSERT INTO transcript_rounds`, `internal.js:1789-1805`), so a write whose check already passed before the compensation committed may still land. That is the general property of an existing write path where check and write are not one atomic statement — not something this endpoint introduced, and not something it pretends to fix. And **when the compensation transaction is known not to have committed or is known to have rolled back (connection acquisition failed, a statement errored and was rolled back), nothing has been revoked at all** (⚠ when the commit outcome is unknown — `COMMIT` was sent but the connection/response then failed, which also reports `compensated:false` — **nothing can be asserted**: the revocation may have committed; only a later read / the reaper can tell, review cp-2612261753): `claim_token` and the lease stay in place (a token handed to a replay may keep working), and the only backstop is the reaper (`max_attempts=1`, the 90s lease expiring, then `failed`) — so 「compensation failed」 must not be described as an immediate revoke. Note that `compensated:false` does **not** by itself mean nothing was revoked: when `UPDATE runs … RETURNING` touches 0 rows (the child was already reaped by someone else) the function still clears `run_queue` and commits, so the token/lease are revoked all the same (review cp-2612261749). The honest claim is therefore: 「compensate + 409」 and 「child created, parent cancelled right afterwards」 converge **on the end state** (child terminal, writes fenced step by step), not on the instant the compensation commits. The compensation counts as failed when anything in it fails, **including acquiring the connection** (`pool.connect()` is inside the `try`, review P2): one `subagent compensation failed` warning, `compensated:false`, and the 409 still stands.

**Stated residue:** a `stopSession` that commits **after** check 3 lands on a child that was genuinely created before the cancel — that child is stopped by #1302 (T6, cascading stop), not by this endpoint. On the replay path check 3 refuses to answer `200 + live claim_token` once the parent reads as not spawnable, but does **not** compensate: the child's existence is not this request's doing. And if the replay reads the parent as **still spawnable** (A has committed but has not compensated yet), `200 + token` is a legitimate answer — where 「token」 means **whatever the `run_queue` row currently holds**, not 「a valid token」: the replay's read-back (`FROM runs r JOIN run_queue q … WHERE r.session_id = $1`) does **not** filter `q.lease_until > now()`, so the value returned may already be past its lease and dies on first use. A's compensation then clears `claim_token`, so it also stops passing later checks (previous paragraph, including what that does *not* cover); the end state is the same as 「the child was created and the parent was cancelled right after」.

`max_attempts=1` is not a typo. The child is claimed **by this endpoint**, and no path in the station will ever run it as an ordinary run — its input lives in the engine's roster, not in this station's messages. Re-queueing it would hand a container a run with no user input. With `attempts = max_attempts`, an expired lease goes through the reaper's exhausted branch and converges to `failed` + `error.code='max_attempts_exceeded'`: an honest terminal state rather than a zombie run.

**Idempotency key = `child_run_id`**, and the guarantee comes from the identity model rather than from a check-then-insert race: the child session's primary key **is** the uuid with `sub-` stripped, so a replay necessarily collides with the primary key (`ON CONFLICT (id) DO NOTHING`) and the endpoint reads the existing set back — including, critically, **the same `claim_token`**. Handing out a fresh token on replay would pull the lease out from under the writer that is still running: its next `PUT /api/internal/transcript/rounds/:round` would answer `409 lease_lost` while that child run is alive. `replayed: true` distinguishes the second and later calls.

Three more idempotency rules, added with ticket mode (#1300), all keyed on what is already in the database:

1. **Same `child_run_id`, different `task` → `409 idempotency_conflict`** (`details.reason ∈ task_mismatch | task_unreadable | task_anchor_missing`). Silently returning the first task would leave the engine running a task the caller no longer believes it sent. The stored text is read through the **same** path `claim` uses for `ticket.task` (`fetchInputTextByMessageId` → the `<child>:input:<messageId>` point read), not from a second copy.
2. **A replay writes nothing and re-counts nothing**: the replay branch returns before the capacity count, and never touches `messages` / `transcript_rounds`.
3. **A replay of an already terminal child → `409 subagent_session_finished`** (`retryable:false`, `details.status`). Finishing a run releases its claim token, and the pre-#1300 replay path then answered **200 with an empty `claim_token`** — which `runner/agentd.js` rejects as `subagent_session_malformed`, i.e. an error code in place of an answer. The honest verdict is 「that child is done」; the child's final text arrives via the T5 terminal path, not through this endpoint.

**Auth is three doors, all reused from the existing internal surface**: the container token (§9.1), `fetchRun` ownership (`404 run_not_found` / `403 run_ownership_mismatch`), and **the parent's lease as the credential to spawn** — a missing `X-Claim-Token` is `400 validation_failed` (`details.field='claim_token'`), a mismatched or expired one is `409 lease_lost`. That third door is the fence, and it needs no extra predicate for the terminal case: finishing a run releases its claim token, so a finished parent automatically fails the door.

**Other errors**: `400 validation_failed` on malformed input (`child_run_id` must be `sub-<uuid>`, `task` must be a non-blank string in ticket mode; a bad uuid shape would otherwise reach Postgres as `22P02` and show up as a 500), `409 lease_lost` when the parent lease is gone or the parent run has no queue row, and `409 subagent_session_conflict` for the shapes only manual data surgery produces — session row present, run row gone; or the parent session is not `kind='main'` (depth 1, #1299). #1300 adds `409 parent_container_mismatch`, `409 parent_run_not_active`, `409 idempotency_conflict` and `409 subagent_session_finished` (all `retryable:false`, since 4xx is not retried by agentd anyway); `409 child_capacity_full` is **no longer produced by this endpoint** (#261227-08 dropped the cumulative child cap — agentd's concurrency gate still answers a full host with a `child_capacity_full` tool error on the IPC reply). #1303 T10 adds `409 subagent_notify_run_no_children` (`details.retryable:false`) when the **parent** run has `trigger_kind='synthetic'`: a run created to deliver a background-child notification may not delegate, which is what keeps the background chain one hop long by construction.

**After this call the child is an ordinary session** for every read path: `GET /api/sessions/:id` (messages + events — in ticket mode it answers the task as the child's first user message, which is exactly what makes the child readable while it runs), the session transcript endpoints (the worker writes with `makeStore(session_id, { runId, claim_token })`), and `GET /api/sessions/:id/delegates[/:childRunId]` keeps working for legacy children (its `sessionId` field is `null` for them). Session **lists** still default to `kind='main'`, so children appear only where they are asked for. `final_text` for a child arrives with the child's terminal state (M1 T5) — this endpoint does not carry it.

### 9.12b `PUT /api/internal/git-light` (U14: store an end-of-day-light **facts** snapshot)

Issue #1274 — **storage and entry point only** (the read side is #1276, the collector #1275, the UI #1277). Background (decision D9 → plan B): the old implementation spawned `git status` **on the portal host as uid 0**, and git executes `core.fsmonitor` from the **user's own repository** `.git/config`, so user-controlled code ran as root. #1272 removed that path (leaving a temporary ⚪ `snapshot_unavailable` placeholder); the read side is now wired to this table (#1276), so `GET /api/git-light` no longer answers `snapshot_unavailable` — it projects the stored facts (grey `no_snapshot` when the row is absent, `stale` when it is too old or its timestamp is invalid, `container_unavailable` when the container is gone). Plan B moves the measurement into the container: a low-privilege scanner inside the FDE container → agentd reports over L3 → this endpoint stores the facts in `git_light_snapshots` (migration `0071`) → the read side derives the colour from what is stored. **This endpoint never spawns a process and never touches the file system.**

```
PUT /api/internal/git-light
Authorization: Bearer <container token>          # NO X-Claim-Token: a snapshot is not a run resource
{
  "cwd": "~/projects/demo",
  "base_version": 0,
  "facts": {
    "partial": false, "git_available": true, "outer_repo_covered": false, "truncated_repos": 0,
    "repos": [{ "rel": "", "branch": "main", "no_commits": false, "has_content": true,
                "nested_count": 0, "tracked_count": 0, "untracked_count": 0,
                "status_truncated": false, "check_state": "ok", "push_state": "synced" }]
  }
}
  → 200 { "version": 1, "received_at": "<iso, server clock>" }
```

**Identity comes from the token, never from the body.** `fde_id` is the container owner's `users.id` (§9.1 — the same convention as `port_allocations.fde_id`), and a body carrying `fde_id`, `user_id`, `container_id`, `received_at` or `checked_at` is `400 validation_failed` with `details.field` naming the offender (an explicit `null` counts as "the client tried to say it"). Why both halves are refused rather than ignored: letting the client name the owner lets one container write its snapshot into another FDE's light, and letting it report the time makes the reader's "how long since this light was refreshed" predicate permanently satisfiable — a scanner whose clock is off by a day never looks stale. `received_at` is written by `statement_timestamp()`; there is no fifth parameter slot for a client value.

**`cwd`** must be `~/projects/<name>` — the same validator as `chat_sessions.cwd` (`portal/src/sessions.js#validateSessionCwd`), and the error names `details.field='cwd'` (not `project_id`: making the caller fix `cwd` after being told about `project_id` is a wasted round trip). A host absolute path is rejected on purpose — that is the shape that produced #890's three-way disagreement (database, UI and runner each holding a different cwd).

**`facts` is validated against a closed whitelist** on all three levels (body / `facts` / each `repos[]` entry), and unknown keys are **rejected, not dropped**: on the drop-and-warn route a `tracked_count` misspelled as `tracked` answers `200` forever while the reader keeps seeing `undefined`, so the only symptom in the world is "the colour is wrong" and the warning sits in a log nobody reads; a rejection costs one report (the next round is one beat away and the row is volatile state). The whitelist: `partial` / `git_available` / `outer_repo_covered` booleans, `truncated_repos` a non-negative integer, `repos` an array of at most **20** entries — the old `GIT_LIGHT_MAX_REPOS`; more than that must be truncated **by the scanner** and counted in `truncated_repos`, because truncating silently here would erase exactly the fact that makes the light yellow. Each entry requires every one of: `rel` (relative to `cwd`; `""` = the outer repository itself; no leading `/`, no `..` segment, no control characters), `branch` string or `null`, `no_commits` / `has_content` / `status_truncated` booleans, `nested_count` / `tracked_count` / `untracked_count` non-negative integers, `check_state ∈ ok|busy|unreadable|unchecked_partial|git_unavailable`, `push_state ∈ synced|unpushed_or_diverged|unknown` — **`unknown` is in the enum**, because when upstream cannot be read the light may neither promise "synced" nor accuse "unpushed". There is **no colour** in the payload (colour = facts + the user's knob, and a stored colour would be a second source of truth) and no room for file lists, diffs, remote URLs or stderr. The body limit is the standard 64 KiB (§1.1), which fits 20 entries with room to spare; above it → `413 payload_too_large`.

**The CAS is one statement**, and that is where the atomicity comes from (read-check-write would open exactly the window this channel needs: two scanners, or a retry that arrives out of order):

```sql
INSERT INTO git_light_snapshots (fde_id, cwd, version, facts, received_at)
     SELECT $1::uuid, $2, $3::bigint, $4::jsonb, statement_timestamp()
       WHERE $3::bigint = 1 OR EXISTS (SELECT 1 FROM git_light_snapshots g WHERE g.fde_id = $1::uuid AND g.cwd = $2)
ON CONFLICT (fde_id, cwd) DO UPDATE
       SET version = git_light_snapshots.version + 1, facts = EXCLUDED.facts, received_at = EXCLUDED.received_at
     WHERE git_light_snapshots.version = EXCLUDED.version - 1
RETURNING version, received_at
```

`$3 = base_version + 1`, so with a row present the `WHERE` **is** the CAS. With no row the `DO UPDATE` clause never runs, so the rule "when there is no row, `base_version` must be `null`/`0`" is carried by the `WHERE $3 = 1 OR EXISTS (…)` guard instead — deliberately a subquery guard rather than a pre-read, because a pre-read cannot see a first row that commits after it and would turn a legitimate first report into a `409`. `base_version` may be omitted or `null` (= `0`, "I believe there is no snapshot yet"); any other value must be a non-negative integer.

**Responses**: `200 {version, received_at}` (the new `version`, the server-side receive time). A CAS miss answers `409 version_conflict` with `details.current_version` (plus `details.base_version`) so the reporter's next round uses the truth as its base — including the "no row exists but `base_version` was not 0" case, which reports `current_version: 0`. There is **no `report_id` and no retry queue** by review decision: the counter exists for **ordering**, not for idempotency, and the correct disposition of a dropped snapshot is to be replaced by the next one.

**Other errors**: `405` for any method other than PUT; `401 token_invalid` / `401 token_revoked` from the shared container-token door (§9.1) — this endpoint adds no door of its own and does not require `X-Claim-Token` (a snapshot belongs to "this FDE and this directory", not to a run; gating it on a lease would mean nobody reports the light while everyone is busy running).

### 9.12c `POST /api/internal/subagent-control` (U15: delegate control plane reads the DB, issue #1304 M3 T11a)

Upstream `erix-agent@0.40.1`'s `createDelegateTool` has **no injectable roster read** (`rosterDir` file read is hard-coded in the library).
The station's ruling: the **engine keeps writing** roster / lease files for its own bookkeeping, but the **read side's single source of truth becomes the DB** — the host intercepts non-`run` actions in the `execute` wrapper of `runner/lib/delegation.js` and routes them via the `subagent_control_request` IPC → agentd → this endpoint (full chain in `docs/design/subagent-sessions.md` §16 / `.zh.md` §16). After deleting the roster files, all five actions still answer correctly.

- **Auth**: the container token is already verified at the internal-channel entry; `X-Claim-Token` is the **parent run's derivation right** (same as U13: mismatch or expired lease ⇒ `409 lease_lost`; parent not owned by this container ⇒ `403`; claimed by another container ⇒ `409 parent_container_mismatch`).
- **Request body** (whitelist only; extra fields ignored):

  ```json
  { "parent_run_id": "<uuid>", "action": "list | status | result | tail | cancel",
    "child_run_id": "sub-<uuid>", "limit": 8 }
  ```

  A non-uuid `parent_run_id` ⇒ `400 validation_failed`. Children are scoped by the **parent session** (`chat_sessions.parent_session_id`), not by parent run — so across runs (the parent dispatches then exits, results fetched by a later run in the same session) all children of this session stay visible. A `child_run_id` outside this session ⇒ `{ok:false,reason:'not_found'}` (does not leak existence).
- **Response body** matches the upstream delegate tool's per-action shapes verbatim (`sendJson(res, 200, result)`):
  - `list`: `{ok:true, records:[RosterRecord…], corrupt:[], interrupted:[], foreignOwned:[], unverified:[]}` (ascending by createdAt; empty = `[]`; the DB version has no file-read-only buckets ⇒ always empty). `RosterRecord.state` is a closed 5-value set: `queued/running/completed/aborted/failed` (no invented states).
  - `status`: `{ok:true, record}` or `{ok:false, reason:'not_found', runId}`.
  - `result`: active ⇒ `{ok:false, reason:'still_running', runId, state}`; terminal ⇒ `{ok:true, runId, state, endedAt, termination}` (`termination` is the reason string, matching the upstream roster; omitted when absent) plus `text`/`truncated`/`error` only when present (no key if absent; `text` clipped to 4000, `error` to 1000; a DB failure reading `text` surfaces as `control_failed`, never as an empty success); missing ⇒ `{ok:false, reason:'not_found', runId}`.
  - `tail`: `{ok:true, runId, state, updatedAt, rows:[{seq, round?, kind, role?, tool?, argsDigest?, text}], truncated, readAt}` — the row shape matches upstream `tail.js` verbatim (`kind` = block type `text`/`tool_use`/`tool_result`/…, one row per block; `tool_use` rows carry `tool` + `argsDigest` from `block.input` + `text = argsDigest`; `tool_result` rows carry the flattened `content` text; limit default 8 / max 20, non-numeric or `< 1` falls back to 8; each row's text is `bound` to 300 with a trailing `…`; the child ledger is folded with the engine's same fold before slicing; the ledger read is bounded to the newest 2000 rows — hitting that window also sets `truncated`; no ledger ⇒ `{ok:false, reason:'no_transcript', runId, state, updatedAt}`).
  - `cancel`: only when the child belongs to this parent session and `runs.status IN (queued, running, cancelling)` ⇒ `{ok:true, runId, aborted:true}`; already terminal / missing ⇒ `{ok:false, reason:'not_running'|'not_found', runId}`. **Never writes `finished` directly**: sets `cancelling` + `cancel_requested_at`; the stop converges via agentd heartbeat.
- **cancel latency / old path**: `cancel` only sets `cancelling` + `cancel_requested_at`; the stop converges on the next agentd heartbeat (default ~15s), so an immediate `result` still says `still_running`. The T9 `submitCancelRequest` / `subagentCancelRequest` IPC path is no longer reached from the delegate tool.
- **pre-#1288 children**: children born before #1288 have no `chat_sessions` row (`kind='subagent'`) ⇒ the DB control plane answers `not_found`/empty for them (known mixed-version gap).
- Business-level `not_found`/`not_running`/`still_running`/`invalid_input`/`unknown_action` are answers, not errors ⇒ **200** + `{ok:false, …}` (the tool never throws).

### 9.13 Error codes and retry policy (the internal channel)

The error envelope follows §1.1; the table below lists the codes specific to this channel (runner §4.5):

| HTTP | code | Meaning | agentd handling |
|---|---|---|---|
| 400 | `validation_failed` | the payload is invalid (**unified to 400** with the §1.2 public endpoints, not 422) | **never retry**, log an error (treated as a bug) |
| 401 | `token_invalid` / `token_revoked` | token wrong / revoked | stop claiming new tasks; on `token_revoked`, exit via the `revoke` flow |
| 403 | `run_ownership_mismatch` | the run does not belong to this container | log an alert (treated as bug/attack), **never retry** |
| 404 | `run_not_found` | the run does not exist (already cleaned up) | stop the related reporting and converge the local state |
| 409 | `run_terminal` | writing events / state / approvals to a terminal run (**checkpoint retired, #640**); or a repeated terminal state with a different payload | idempotent hit: **treated as success** (the `stored` semantics), no further retry; a repeated terminal state with a different payload **never retries** (the first result stands) |
| 409 | `lease_lost` | `X-Claim-Token` invalid (the run has already been re-claimed); heartbeat U4 instead expresses it at run level as `lease: lease_lost` (not an HTTP error, §9.5) | abort that run's worker locally (if still running) and drop the buffer and the spool |
| ~~409~~ | ~~`checkpoint_stale`~~ | **retired (#640)**: checkpoint's `revision` CAS was deleted together with the run snapshot, current code no longer returns it | only historical clients may still see it, treated as "this snapshot has expired", **never retry** (the newest prevails) |
| 409 | `invalid_transition` | an illegal state transition (outside the §9.6 transition table) | treated as a bug, **never retry** |
| 409 | `round_conflict` | transcript: same round with a different body / a different dedupKey (§9.7 U5) | treated as a bug, **never retry** |
| 429 | `rate_limited` | portal self-protection | follow the `Retry-After` backoff |
| 5xx (including 503) / network errors | — | portal/DB flakiness | **unlimited exponential backoff retry** (1s→2s→5s→10s→30s capped, jitter ±20%); the event buffer goes through backpressure and the spool (runner §7.4) |

> ✅ Unified: on the internal channel, `validation_failed` **is `400`, consistent with the public endpoints** (the former 422 is void); runner §4.5 has also been synced to 400.

## 10. Admin Git credential endpoints

All three routes require the existing `requireAdmin` authorization (`401` without a session, `403` for a non-admin). `fdeName` uses the project FDE-name grammar; `host` must be a DNS hostname with an optional port. Invalid fields return `400 validation_failed`.

### `PUT /api/admin/fdes/:fdeName/git-credential`

Request:

```json
{ "host": "github.com", "username": "x-access-token", "token": "<secret>" }
```

`host`, `username`, and non-empty `token` are required. The token is URL-encoded and written through to the **platform-owned** credential file `<userSpaceRoot>/<fdeName>/platform/git/credentials` (bind-mounted read-only into the container at `/run/erix/git/credentials`, issue #399); it is not stored in the database or passed in container environment variables. The file is atomically replaced with mode `0644` owned by the portal process (the read-only bind, not the mode, is what prevents container-side writes; the image's `/etc/gitconfig` lists a fill-only helper for this file before the FDE's own `store`). The legacy `<fdeName>/home/.git-credentials` is left untouched for FDE-managed hosts (e.g. self-configured `github.com`). The audit entry records the FDE and host only.

Response `200` (the token is never returned):

```json
{ "host": "github.com", "username": "x-access-token", "configured": true }
```

If this host is the FDE's assigned `per_fde_pat` Git host, a successful write records the remote login and changes `users.status` from `awaiting_credential` to `active`. Deleting that credential moves the account back to `awaiting_credential`.

### `GET /api/admin/fdes/:fdeName/git-credential`

Response `200`:

```json
{ "hosts": [{ "host": "github.com", "username": "x-access-token", "token": "****last4" }] }
```

### `DELETE /api/admin/fdes/:fdeName/git-credential?host=<host>`

Removes all stored credential lines for the exact host from the platform credential file (and the legacy home file if the host still has a line there), leaving other hosts intact; the platform file remains present even when empty. Response `200` is `{ "host": "github.com", "deleted": true }`. Audit details contain the host and deletion result, never token text.

When the deletion would take the **last active administrator** out of the active-admin set (a credential line is actually removed and the account behind it is `role='admin' AND status='active'` with no other active admin), the endpoint returns `409 last_admin` with `details={userId, host}` (`code='last_admin'`, issue #1001). The rejection is decided **before** the file write and the audit insert, so a rejected request leaves the credential file **and** the audit log untouched (`users.status` is unchanged either way — the authoritative check runs inside the same transaction as the guarded `UPDATE`).

## 11. Admin Git host registry (issue #118)

All routes require the existing `requireAdmin` authorization. `git_hosts.mode` is derived by the server; clients must not set it. `admin_key` is accepted only on create or when replacing the key, and responses contain only a masked value plus `admin_key_configured`. The key is never included in audit details. `provider='azure'` remains reserved in the database constraint but is rejected when creating a host. GitHub is supported in `per_fde_pat` mode: the platform cannot mint credentials for it, so each FDE supplies its own PAT, and configuring an `admin_key` on a GitHub host returns `400 admin_key_unsupported`. Enterprise-internal deployments can still use Gitea or GitLab with platform-minted credentials.

### `GET /api/admin/git-hosts`

Page-numbered (§1.3, issue #1213): accepts `?page=&page_size=` (default 10, max 100, illegal values fall back) and returns
`{ "items": [host, ...], "pagination": { "page", "page_size", "total", "total_pages" } }`, where each host contains `id`, `name`,
`provider`, `base_url`, masked `admin_key`, `admin_key_configured`, derived `mode` (`minted` or `per_fde_pat`), and `enabled`.
Ordered by `name ASC, id ASC`; `total` is `COUNT(*) FROM git_hosts`; an out-of-range `page` short-circuits to empty `items` with the real `pagination`.

### `GET /api/admin/git-hosts/options`

The **full, minimal-field** read for select drop-downs (issue #1213, same shape as `GET /api/admin/fdes`): always returns every host
(never shrinks with list pagination) as `{ "items": [{ "id", "name", "provider", "base_url", "mode", "enabled" }, ...] }`; no `admin_key`.

### `POST /api/admin/git-hosts`

Request fields: `name`, `provider` (`gitea` / `github` / `gitlab`), `base_url`, optional `admin_key`, and optional `enabled`. A GitHub host always uses `per_fde_pat`; supplying `admin_key` for it returns `400 admin_key_unsupported` with `details.field='admin_key'`. `provider='azure'` returns `400 provider_unsupported` with `details.field='provider'`. A Gitea/GitLab admin key selects `minted`; no key selects `per_fde_pat`. Returns `201 { "host": ... }`.

### `PATCH /api/admin/git-hosts/:id`

Updates supplied host fields and returns `{ "host": ... }`. Omitting `admin_key` preserves it; `clear_admin_key: true` removes it and recomputes `mode`. `mode` is read-only. Switching a host to GitHub is allowed and forces `per_fde_pat`; supplying `admin_key` on a GitHub host (including switching a host that still carries one) returns `400 admin_key_unsupported`, so clear the key first. Changing provider or base URL is rejected with `409 host_in_use` while an FDE is bound.

### `DELETE /api/admin/git-hosts/:id`

Returns `204` when deleted; returns `409 host_in_use` while `fde_git_accounts` references the host.

### `POST /api/admin/fdes/:fdeName/provision`

The JSON body may contain `git_host_id`. The selected provider is recorded in `containers.git_provider`. `minted` hosts provision an account and scoped token; token plaintext is written to the FDE `.git-credentials` file and never stored in the database. `per_fde_pat` hosts finish with `users.status='awaiting_credential'` until the administrator writes the FDE's PAT through the Git credential endpoint. The response includes `status` and `git_provider`.

When the status alignment would take the **last active administrator** out of the active-admin set, the endpoint returns `409 last_admin` (`details.userId`, issue #1001) — the provision catch maps that code explicitly, so it is **not** swept into `500 provision_failed`. Side-effect state after such a rejection: `users.status` is unchanged (the guarded `UPDATE` is rolled back), while earlier steps of `onboardFde` (the IPAM network row, allocated in its own transaction, and the `containers` row) may already be committed — that shape is shared by **any** `onboardFde` failure and is not specific to `last_admin`; the reconcile loop converges on retry. Every other `onboardFde` failure is swept into `500 provision_failed`, and since issue #1086 that fallback **passes the error's `en` leg through** (same shape as the `last_admin` branch): errors that already carry an English counterpart — `GitMintError`, ipam / portalloc / provisioner errors — now reach an `locale=en` administrator in English instead of Chinese, while errors without `en` behave exactly as before.

## 12. Admin user management (issues #128, #139)

All user-management routes require `requireAdmin`: no session returns `401 unauthorized`; a non-admin session returns `403 forbidden`. User IDs are UUIDs. User objects never contain `password_hash` or `totp_secret`.

### `GET /api/admin/fdes`

The **minimal read surface** behind the FDE dropdown (issue #1213 slice 1). `GET /api/admin/users` is paginated
(10 per page by default), so a dropdown reading it would silently lose FDE seats past the 10th — hence a separate, **always
complete** endpoint:

```json
{ "items": [ { "fde_name": "alpha", "login": "alice" } ] }
```

Only users with a non-empty `fde_name` are returned, the fields are just `fde_name` / `login`, ordered ascending by `fde_name`;
admin-only (same guard as the neighbouring admin endpoints).

### `GET /api/admin/users`

Returns `{ "items": [...], "pagination": { "page", "page_size", "total", "total_pages" } }` (#1213: page-number pagination, see §1.3). Each item contains `id`, `login`, `display_name`, `role`, `fde_name`, `git_host_id`, `auth_source`, `status`, `created_at`, `totp_enabled` (boolean), `last_login_at` (the newest `login_sessions.created_at`, or `null`), `last_activity_at` (the newest real user input, or `null`; see the note below), `locale` (#828 P1: per-account language preference, `'zh-CN'` | `'en'`), and `offboarding` (`null` or `{ "state", "step", "error", "errorEn", "workspace_purge_after" }`; `errorEn` is an **additive optional** English leg — see the note below the onboarding retry endpoint). Offboarding `state` is `pending`, `running`, `done`, or `failed`; `step` identifies the current/failed workflow step and is `null` when complete. Revoked sessions remain part of login history.

Pagination parameters (#1213, §1.3 page-number convention): `q` is a case-insensitive substring match over `login`/`display_name`/`fde_name` (empty/whitespace = absent); **`q` longer than 100 characters gives 400 `validation_failed` with `details.field='q'`**. `page` starts at 1 and an illegal value (non-numeric or < 1) falls back to 1; `page_size` defaults to 10 and is capped at 100 (non-numeric or < 1 falls back to 10, above the cap is clamped to 100). `total` is the `COUNT(*)` taken with the same WHERE; `total_pages = ceil(total / page_size)` (0 when `total = 0`); a page past `total_pages` returns empty `items` plus the real pagination metadata rather than an error. Ordering is the stable total order `created_at ASC, login ASC, id ASC` with `OFFSET = (page - 1) * page_size`.


**Rendering of the admin user table (issue #817, pure frontend, this contract is untouched)**: these fields occupy **one column** in the table, headed `工位` in the zh locale and Seat in the en locale; the header strings live in portal/frontend/src/i18n/locales/zh-CN.ts:2030 and en.ts:2049,
and **one row per state**: `—` (no `onboarding` and no `offboarding`; the dash itself is emitted at portal/frontend/src/views/AdminUsersView.vue:819) / `就绪` — gloss "ready" (zh-CN.ts:2034), `onboarding.state=done` and not retired, faint text——the default state must not grab attention) /
`已下线` — gloss "retired" (zh-CN.ts:2035), `offboarding.state=done`, black text——an abnormal state is the only one worth reading) / the other states keep the status words as they are (`pending`/`running`/`failed`/`awaiting_credential`, a failure is painted red and carries the failed step).
**`workspace 保留中` — gloss "workspace retained" (zh-CN.ts:2036) — and `workspace_purge_after` are not in the visible text at all, they only go into the hover `:title`**: they are purge-schedule details, not "what state this seat is in right now";
when `failed`, the raw `error` takes the `:title` over. The same-row shape distinction is written into the code too: **the status column uses shapes, not shades of color** —— the shape rides in front of the status label, `✓` `活跃` active / `◌` `停用` disabled / `⊘` `等待凭据` awaiting credential, the labels emitted at portal/frontend/src/i18n/locales/zh-CN.ts:2060-2062 ——
green is itself a legitimate value here, so darkening it further cannot carry extra meaning, while a shape stays distinguishable under colour-vision deficiency and in grayscale. Layout: the table is wrapped in an `overflow-x-auto` container and the `table` carries `min-width: 1150px`,
**the whole table stays single-line per row and `overflow-wrap: break-word` is not used** (that property means "words may be cut apart", which is exactly the mechanism of the incident where a narrow column broke Chinese words apart), so a narrow screen scrolls the table sideways while the page itself never overflows.
**`last_activity_at` (issue #497, ticket `feat-261112-01`, migration `0031`)**: when this user **last spoke in their own words** = **the instant they pressed send** (`timestamptz`, an ISO string in the DTO). It fills a dimension that was **missing until now**: `last_login_at` only answers "when did they last push the door open"——page refreshes, automatic renewals, and day-after-day logins that never say a word all write it, so it cannot answer what the admin actually wants to know: **is this person still using it?**

- **There are exactly two write points** (a third is deliberately not added): `portal/src/sessions.js#postMessage` (the site's only send path; direct sends and queued delivery both go through it) and `portal/src/queued-inputs.js#enqueueQueuedInput` (while a run is in flight, the instant Enter is pressed is the activity——that utterance has by then landed in `queued_inputs`, independent of "it gets delivered later"; a failed delivery bouncing back to pending does not take it back either). Both write **inside the existing transaction with the same `client`** ⇒ you never get "the message rolled back but the activity stamp moved ahead". **No throttling**: one input writes once.
- **Not activity**: an agent finishing a run (run lifecycle and terminal states), page refresh/reopen, session rename and archive, preview visits, programmatic `api_tokens` calls, and **login itself**. ⇒ It and `last_login_at` are **two independent timelines**, and it is **allowed to be older than `last_login_at`** (they logged in but never said a word; a live check of the dev database found 2 of 9 users already in this shape). Neither the read side nor the UI may treat this "inversion" as dirty data to correct, and the login path must not "helpfully" write it——that would push it back into being a second `last_login_at`.
- **Nullable is the contract**: `null` = never active——a freshly opened account, or someone who never spoke. The column has **no default value** (`DEFAULT now()` would hand every new account an activity out of thin air, at a moment when it has said nothing yet) and **no index** (it is only a returned column, never filtered or sorted on, same stance as `last_login_at`). The DTO **always carries the key**: `null` means "never active", not a missing key.
- ⚠ **Re-opening the account does not clear it**: when a `disabled` row with the same name is reactivated, this column **keeps its original value**, which is **the opposite of the explicit zeroing** `file_upload_enabled` gets in this section——permissions are zeroed because permissions do not inherit across terms, whereas this column is **a fact**, and a fact does not need to be erased.
- Historical data is backfilled exactly once by migration `0031`: it only touches rows where `last_activity_at IS NULL`, taking `MAX(created_at)` from `messages` rows with `role='user' AND synthetic=false` (`synthetic=false` is part of the stance——host-injected synthetic rows are not words a person spoke), joining `chat_sessions` to get `user_id`. Accounts still without any user message after the backfill **keep `NULL`**; `last_login_at` / `created_at` are not used as stand-ins. A second replay must be 0 rows (a live check of the dev database showed `UPDATE 0`).
- **Only on the admin side**: the items of `GET /api/admin/users` in this section, and the `<safe user>` returned by `POST /api/admin/users`, by `PATCH`, and by the TOTP rebind——all three responses carry the key. `GET /api/me` and the user DTOs of the two login endpoints (§2.6) **do not carry it**——do not expect "the four user DTO paths share one key set" (that discipline governs those four in §2.6).
- Where it is consumed: the **8th cell** of the admin user list (`AdminUsersView.vue`)——the main line is the last activity, the small sub-line is `登录于 …`, the string being `登录于 {time}` at portal/frontend/src/i18n/locales/zh-CN.ts:2123; when the user never logged in, the whole sub-line is not rendered and is never stitched into `登录于 从未登录` (`从未登录` is zh-CN.ts:2118); the header changed `最近登录` → `最后活动` ("last login" → "last activity", the label emitted at zh-CN.ts:2121), and **the column count is unchanged**. An empty value renders as `从未活动`——"never active", emitted at zh-CN.ts:2122——and **never** as "today" or an empty string: without data there is no standing to make a promise.

### `POST /api/admin/users`

⚠ **#255 (ticket `feat-261013-03`)**: creating a user (and "reactivating a `disabled` row with the same name") **sets `users.must_change_password = true` on both branches**——both branches put a password **someone else knows** into `password_hash`. `cli.js bootstrap-admin` **deliberately does not set it** (the password it prints is the very one the person sees for the first time); stance and reasoning in §2.9.4.

Creates a local FDE user. Request fields: `login`, `password`, `email`, `fde_name`, and `git_host_id` are required; `display_name` is optional.

**`login` charset (issue #1295, migration `0072`)**: `login` may only contain **ASCII letters/digits plus `.` `_` `-` `@` `+`**, and must start with a letter or digit (a `login` may be an email address). Violations ⇒ `400 validation_failed` with `details.field='login'` (same rule as `admin.LOGIN_CHARSET_RE`; the CLI `bootstrap-admin` / `create-user` reject with `login_invalid` / exit 2). The DB CHECK `users_login_charset_ck` is the backstop, compared with `COLLATE "C"` so the range is locale-independent. The login request endpoints (§2.2 / §2.2a) do **not** re-check the charset — they only require a non-empty `login` within the length cap (so an account created before 0072 with an unusual name can still sign in).

**The `email` requirement applies only to new rows; existing rows are not chased (user decision 2026-12-12)**: creating an account (including reactivating a `disabled` row with the same name) **must** carry a well-formed `email`
(`admin.createUser` rejects the empty string and rejects malformed values, `400 validation_failed` + `details.field = "email"`, same stance as the required-field list of §`POST /api/admin/users`).
**Accounts that already have `email IS NULL` are neither backfilled nor forced**——a backfill needs a value the admin may not have on hand, and forcing it would tie "can they still log in after the upgrade" to one data-cleanup pass.
The price is that such accounts cannot use self-service reset (accepted in §2.3c). ⚠ Conversely: `PATCH /api/admin/users/:id` **does allow clearing `email`**
(existing semantics, `null` / empty string ⇒ clears it), and once cleared the account loses self-service reset——this is an explicit admin action, not a hole this decision meant to plug. `llm` is required and has the same model-slot shape as the per-FDE LLM endpoint:

```json
{
  "login": "alice",
  "password": "...",
  "email": "alice@example.test",
  "fde_name": "alice",
  "git_host_id": "...",
  "llm": {
    "provider_id": "mock-provider",
    "main_model_id": "model-info-id",
    "embedding_model_id": null,
    "vision_model_id": null
  }
}
```

`llm.provider_id` and `llm.main_model_id` must be non-empty. The selected provider and models must exist in the LiteLLM catalog; the main model must be an enabled chat-capable model (type `text` or `vision`) and support tool calling. Embedding and vision slots are optional and, when selected, must be enabled models of the matching type under that provider. Missing or invalid selections return `400 validation_failed` with `details.field`. If the optional LiteLLM profile's catalog cannot be read, creation fails closed with `503 llm_catalog_unavailable`; enable or repair LiteLLM before retrying.

The selected model configuration is persisted with the onboarding workflow. After provisioning and user-space materialization, Station creates a per-FDE virtual key restricted to those models. This LLM binding step is independent: key creation failures are recorded in `onboarding.llm_binding` and do not fail the user account or change its `done` / `awaiting_credential` onboarding state. An administrator can retry it with `POST /api/admin/users/:id/onboard/retry`; an existing binding is left untouched. The LLM tab can later change the model allowlist through its normal save path without rotating the key.

`totp_enabled` is an optional boolean defaulting to `false`. Only the boolean value `true` enables TOTP; other values are treated as `false`. ⚠ **`locale` is not on the creation surface** (same stance as `file_upload_enabled`, #828 P1): the create payload **does not accept** `locale`, and passing it is ignored ⇒ a new user takes the column DEFAULT `'zh-CN'` (since migration `0058` the column is `NOT NULL DEFAULT 'zh-CN'`); to pre-set a language, go through `PATCH /api/admin/users/:id` after creation.

With the default `false`, `totp_secret` is stored as `NULL`, the response contains `{ "user": <safe user>, "onboarding": ... }`, and the user signs in with password only (the existing behavior for accounts without TOTP enrollment). This is the intentional deviation from the force-TOTP design target recorded in issue #139. With `totp_enabled: true`, the response also includes `totp_secret` and `totp_uri`; the seed is shown only in this creation response and must be saved and bound with an authenticator app.

If the requested `fde_name` belongs to a disabled user, this route reactivates that same `users` row instead of inserting another one and returns `"reactivated": true`; a normal insert returns `"reactivated": false`. Login, email, display name, password hash, and TOTP are updated from the request, `disabled_at` is cleared, and a login already owned by another row returns `409 login_conflict` with `details.field = "login"`. Old `login_sessions`, `login_pending`, and `api_tokens` are removed transactionally. The existing `fde_onboarding` workflow is reset to pending with all steps queued again, and `fde_git_accounts.remote_login` / `token_ref` are cleared so provisioning can reissue Git credentials. The historical `fde_offboarding` row remains. Reactivation is rejected with `409 user_offboarding` while an offboarding task is pending or running.

**Login / email occupancy is unique (issue #1011, migration 0053): case-insensitive.** The occupancy check that `POST` create and `PATCH` rename run against `login` / `email` goes through SQL-side `lower(col) = lower($1)`, so `login_conflict` / `email_conflict` are both **case-insensitive**——with `eric` already in the database, creating `Eric` / `ERIC` hits the same row and returns `409 login_conflict` (`details.field = "login"`); `email` likewise returns `409 email_conflict`. The database **keeps the original case as typed** (display fidelity), and normalization exists only as the SQL-side copy (the write side does not pre-lower, because disagreeing with PG's `lower()` would create accounts that "cannot log in"). "Different people sharing one email" is still not allowed (uniqueness is kept, it merely becomes case-insensitive). Accounts whose `email` is `NULL` **may have many rows** (neither a Postgres unique constraint nor a unique index cares about `NULL`, so several mailbox-less accounts do not exclude each other). The carrier of uniqueness is documented in `docs/data/model.md` §1.1 (expression unique indexes `users_login_lower_ux` / `users_email_lower_ux`).

Reactivation starts a new provisioning pass for the retained identity, including container recreation, LLM binding/key restoration, and Git credential delivery. For a reused Gitea account, the platform first proves ownership: a name collision only shows the login is taken, so the account is touched only when it is platform-owned — that is, either the local `fde_git_accounts.remote_login` ledger owns the login **or** provisioning carries a prior `token_ref` from the platform's own ledger (a reactivation clears `remote_login`/`token_ref` but hands the old `token_ref` back as `previousTokenRef`, and a re-mint after a lost credential line carries `lostTokenRef`) — and the account's `email` matches the platform mint marker `station-<hex>@users.invalid` and `is_admin` is not true. Any failing check raises `git_login_not_platform_owned` **with no write requests issued** and tells the operator to supply a PAT through `per_fde_pat` instead. This code is not itself an HTTP response code: the create route has already returned `201` plus the onboarding status, so the failure surfaces as a failed onboarding step rather than a synchronous `409`; when the same provisioning path is driven synchronously through `POST /api/admin/fdes/:name/provision`, `http.js` maps the error to `500 provision_failed`. When ownership holds, Station resets the password, sets `prohibit_login=false`, lists tokens with the new password, then deletes the token whose id matches the prior `token_ref` **and** sweeps any remaining `erix-station-*` token before minting a replacement (Gitea's delete endpoint addresses tokens by name, so each id is resolved through that listing). The prefix sweep runs **only after** the ownership gate has passed — it is required because Gitea 1.27.2 reactivates old tokens once login is unprohibited, and is safe because the gate just proved every `erix-station-*` token on the account is platform-minted. Tokens that are neither the `token_ref` nor `erix-station-*` (e.g. a human's own token) are retained.

### `PATCH /api/admin/users/:id`

Accepts one or more of `display_name` (trimmed; blank falls back to `login`), `email` (may be changed and may be cleared; `null` / empty string = clear it), `mail_otp_enabled` (boolean; before it is turned on the account must already have an email address and the mail channel must be usable), `password_login_enabled` (boolean, #1214: `users.password_login_enabled`, migration `0063`, default `true`; `false` = this account logs in **without a passphrase** on the user face, §2.2), `file_upload_enabled` (boolean, #472 slice A), `internet_access_enabled` (boolean, #1163 Milestone A: `users.internet_access_enabled`, migration `0060`, default `true` — a non-boolean ⇒ `400 validation_failed` + `details.field='internet_access_enabled'`, and it is **only** changeable here, see the paragraph below), `locale` (#828 P1: only `'zh-CN'` / `'en'`; normalized through the same write-side allowlist, `db.js#normalizeUserLocale`, and `null` / empty string / any other invalid value ⇒ `400 validation_failed` + `details.field='locale'` (since `0058` dropped "follow the browser", `null` already answers 400, so the `null` branch of the audit record is unreachable). When `locale` actually changed, the audit writes one extra row `admin.user_locale_updated` whose value is the human-readable name), `role` (`fde` or `admin`), `fde_name` (valid FDE DNS label or `null`), and `status` (`active` or `disabled`). `login` is immutable. Empty updates, unknown fields, invalid values, or an invalid UUID return `400 validation_failed`; duplicate `fde_name` returns `409 fde_name_conflict`; a missing user returns `404 not_found`. Disabling sets `disabled_at` and atomically revokes every unrevoked login session; re-enabling clears `disabled_at`. One more **control bit** was added (it is not an updatable column): `confirm_last_admin` (#648, see the paragraph below).

**The seat name cannot be changed (#648 A)**: if this PATCH really means to change `fde_name` (`updates.fde_name` differs from the current value) and that user's seat is already **materialized** (a `containers` row or an `fde_networks` row exists) ⇒ `409 fde_name_immutable` + `details.field='fde_name'`, and **not a single cell is persisted**. Reason: `fde_name` is the identity of a physical seat——the redundant `containers.fde_name` column, `containers.container_name = fde-<name>`, `fde_networks.network_name = fde-<name>`, the home directory `userSpaceRoot/<fde_name>` and the docker container / network themselves are all pinned to the old name; an honest cascade would have to change docker plus the filesystem (runner/deploy territory), which this endpoint does not cross ⇒ **the rename is refused (a new seat must be created)**. The predicate shares the same SQL statement as the UPDATE (`UPDATE ... WHERE ... NOT EXISTS containers / fde_networks`), so concurrent requests cannot both get a rename through. When the seat is **not materialized** (no container and no network, e.g. not yet provisioned) the name is not bound to any physical resource yet ⇒ the change is allowed and the `fde_name_conflict` duplicate-check path is unchanged (the duplicate check runs ahead of this guardrail, so renaming onto someone else's name still reports `fde_name_conflict` first).

**The last active admin (#648, issue #648)**: when this PATCH would move the target account **out of** the set "`role='admin'` and `status='active'`" (changing `role` to something other than `admin`, **or** changing `status` to something other than `active`——one and the same predicate, independent of whether it is a demotion or a disable), and after the change no active admin exists in the database ⇒ `409 last_admin` + `details.field` (pointing at the cell this request is really changing: `role` or `status`), and **not a single cell is persisted**. Why the predicate exists: only admins can enter the admin console, so the moment the last one disappears nobody can fix the situation. Three details:
- **Judged on the target account, not on the actor**: whether the actor is an admin is irrelevant to this predicate (the pre-existing `409 self_delete` on the `DELETE` surface only governs "you cannot disable yourself", the two do not interfere).
- **Same SQL statement as the UPDATE**: "is there anyone else left" is a predicate written inside `UPDATE ... WHERE` (counting `role='admin' AND status='active'` rows while excluding the target row itself), not "SELECT and count first, then UPDATE"——read-then-write would let two concurrent requests, each demoting one admin, both pass.
- **Explicit confirmation bit `confirm_last_admin`** (purely additive: an old client sends nothing ⇒ behaviour unchanged to the letter): `true` lets the request through and, after success, writes one extra audit row `admin.user_last_admin_confirmed` (`details` = `{confirm_last_admin: true, remaining_active_admins: 0, role, status}`, with the remaining count taken from the facts **after** the update, so "the confirmation bit was sent but nothing was ever going to block" does not write a false ledger entry). Only a real boolean counts: `false` means not confirmed (what must be blocked is still blocked), `'true'` / `1` / `null` ⇒ `400 validation_failed` + `details.field="confirm_last_admin"`. When a second active admin is still in the database the confirmation bit is **not demanded**, and that audit row is not written either. Validation of `role` behaves as before (`role: "root"` is still `400 validation_failed` + `details.field="role"`).
- **Self-demote / self-disable cannot be exempted with the confirmation bit (#648 D)**: when the `actor` is the target itself, turning the last active admin into a non-admin or a non-active account ⇒ `409 last_admin` even with `confirm_last_admin: true` (`details.field` on the same stance), with the wording switched to "you cannot demote yourself". Reason: after demoting there is nobody left who can promote that account back into the admin console, and a confirmation bit cannot rescue that. The error code still **reuses `last_admin`** (the "another admin disposes of the last one" case shares the same predicate and the same code; no new code is invented for D), only the message branches on self / non-self; the `confirm_last_admin: true` pass-through plus the `admin.user_last_admin_confirmed` audit apply only to **non-self** (a different actor, e.g. a DBA changing `status` directly).
- **Also covers the three automatic write paths git-credential / provisioner / offboarding (issue #1001)**: besides the two admin-console entries above, three automatic write paths also move a user out of the active admin set (the git-credential one **is simultaneously the backend of an admin endpoint**, the other two are background flows); they are now wired to the **same** transaction-level advisory lock as above plus the same `UPDATE ... WHERE` guardrail (never starting a second lock key), **and the lock acquisition order matches the admin console's** (first the target row `... FOR UPDATE`, then `pg_advisory_xact_lock`——reversing that would ring up a deadlock with `updateUser`/`deleteUser`), and when triggered they throw with `code='last_admin'` / `httpStatus=409` as well (`details.userId`), with the target row **not persisting a single cell** (status stays `active`): `updateAssignedAccount` in `git-credential.js` (revoked/unconfigured credential active→awaiting_credential), `onboardFde` in `provisioner.js` (aligning the git state active→awaiting_credential), `disableUser` in `offboarding.js` (the offboarding flow sets disabled). The HTTP side differs: **the git-credential one is the backend of the admin endpoint `DELETE /api/admin/fdes/:name/git-credential?host=…`** (`http.js:2086-2129`, `GitCredentialError.httpStatus` passes straight through ⇒ it is exactly `409 last_admin`); the provisioner one is **mapped on its own branch to `409 last_admin`** by the catch of `POST /api/admin/fdes/:name/provision` (it will not be swept into `500 provision_failed`); the offboarding one is a background step machine with no HTTP response, it only sets that step to `failed` + `last_error`.
  Look at the side-effect states after a rejection separately, do not lump them into "nothing changed": the `users.status` cell **never changes** (the guardrail UPDATE rolls back inside the same transaction); `DELETE …/git-credential` hoists the last-admin pre-check **ahead of** the file deletion and the audit, so on rejection neither the credential file nor the audit log moves; and when `POST …/provision` is rejected, the earlier steps of `onboardFde` (the IPAM network allocation, the `containers` row) **may already have committed**——that is the pre-existing shape of **any** `onboardFde` failure (not something specific to `last_admin`), and the residue is converged by the reconciliation loop.

**`file_upload_enabled` (#472 slice A, issue #472)**: a non-boolean (`'true'` / `1` / `null`) ⇒ `400 validation_failed` + `details.field: "file_upload_enabled"`. It **can only be turned on here**: `POST /api/admin/users` (account creation) **does not accept** this input and always creates `false` (creation is the batch/scripted path, and every optional parameter added is one more path for "a script typos and opens uploads to everyone"). ⚠ **Re-opening the account = re-granting authorization**: when a disabled row with the same name is re-opened (the UPDATE branch of §12 `POST /api/admin/users`), this column is **explicitly zeroed** and does not inherit the previous term's permission (otherwise "uploads were once on → disabled → re-opened" would silently keep write-to-disk ability). In the server-issued user DTO this key is always a boolean; for a **missing key** (older backend / unreadable) the admin console shows `未知` "unknown" and disables saving, rather than collapsing it into `已关闭` "closed"; the tri-state wording is emitted at portal/frontend/src/i18n/locales/zh-CN.ts:2006.

**`internet_access_enabled` (#1163 Milestone A, issue #1163)**: a per-user "internet access" switch = `users.internet_access_enabled` (migration `0060`, `boolean NOT NULL DEFAULT true`). `true` = this user may reach the external network (= **today's behaviour**); `false` = intranet only, **enforced on that user's FDE subnet by the platform host firewall**: the portal reconciler renders `rules.v4` and the host `deploy/firewall/` systemd unit applies it (provided the host has installed that unit; see `deploy/firewall/README.md`); flipping a user to restricted drops their existing outbound connections immediately. A non-boolean (`'true'` / `1` / `null`) ⇒ `400 validation_failed` + `details.field: "internet_access_enabled"`. It **can only be changed here**: `POST /api/admin/users` (account creation) **does not accept** this input and new accounts take the DEFAULT `true` (same stance as `file_upload_enabled` — creation is the batch/scripted path). ⚠ **Re-opening the account = back to the default**: when a `disabled` row with the same name is re-opened (the UPDATE branch of §12 `POST /api/admin/users`), this column is **explicitly set back to `true`** — permissions do not carry over across terms (same reasoning as the explicit zeroing of `file_upload_enabled`; only the direction differs, because this default is `true`). In the server-issued user DTO the key is always a boolean; the admin console renders it with `=== true` (two-state: a missing key reads as "unchecked" = intranet only, the conservative safe-on-error reading; unlike `file_upload_enabled`, whose missing key has to stay visibly "unknown" because its live 403 gate distinguishes "unknown" from "closed").

**The three login authentication switches and `auth_policy_epoch` (#1214)**: `password_login_enabled` / `mail_otp_enabled` / `totp_login_enabled` are the three conjunctive login authentication methods of §2.2. Write-side validation: a non-boolean ⇒ `400 validation_failed` + `details.field`; an **empty effective factor set** (all three off, or the remaining ones not workable) ⇒ `400 validation_failed`; `mail_otp_enabled=true` with no email on record ⇒ `400 validation_failed`; switching `password_login_enabled` off while `must_change_password=true` ⇒ `400 validation_failed` (that account has no passphrase of its own, it could not log in at all). When the **effective factor set** changes (the member set differs, or the mailbox identity changes while `email_code` is effective on **either** side) `users.auth_policy_epoch` is bumped by 1 in the same transaction (#1219 part 3a-2: before/after are each computed with the very same pure function `requiredFactors(...)` as the login side and compared by content; writing the same value back or touching only unrelated fields such as `display_name` leaves the set unchanged ⇒ no bump) —— it does **not** bump `auth_epoch` and does **not** revoke already-issued sessions (people who are already logged in are unaffected); what it does is refuse in-flight pending logins at their next step with `401 pending_expired` (§2.3 / §2.3a). The user DTO carries `password_login_enabled`. `POST /api/admin/users/:id/reset-password` sets `password_login_enabled = true` and bumps `auth_policy_epoch` in the same transaction. **TOTP enrollment / reset (`totp-enroll` / `totp-reset`, i.e. anything that changes `totp_secret`) bumps `auth_policy_epoch` in the same statement too** —— an **unconditional conservative bump** (it may change the effective factor set; that single SQL does not look at this row's `totp_login_enabled`, it just pushes the version); without the bump a race is left open: a password-only account that already computed `required = ['password']` and entered the pass-through path has its session revoked by the enrollment (but the policy version does not move) ⇒ the conditional `createSession` insert still matches ⇒ a session is minted that bypasses the freshly effective TOTP requirement. The admin console's user-edit tab is named **"login authentication methods"** (it was "two-factor"), holds the three checkboxes, and says "every ticked item must pass".

### `DELETE /api/admin/users/:id`

This endpoint requests **disable/offboarding; it never deletes the platform account**. The `users` row is retained permanently with `status='disabled'`. For a user with FDE resources (including a workspace), the portal persists an offboarding task, immediately sets `users.status='disabled'`, revokes login sessions and pending login tokens, and returns `202`:

```json
{
  "offboarding": {
    "state": "pending",
    "step": "disable-user",
    "error": null,
    "workspace_purge_after": null
  }
}
```

The portal worker then stops active runs and the FDE container, revokes the runner token and LLM virtual key, removes local Git credentials, revokes access to a platform-minted Gitea account by setting `prohibit_login=true` (without deleting the upstream user or token), releases routes/network allocations, and records a workspace purge deadline only when retention is explicitly enabled. User-managed Git credentials are not used to disable the employee's upstream account; GitLab upstream revocation is deferred. The disable transaction also removes login sessions, pending login tokens, and API tokens. Failed steps are durable and can be retried; the account stays disabled. `ERIX_WORKSPACE_RETENTION_DAYS` defaults to `0`, which leaves `workspace_purge_after` NULL and disables sweeping. An explicit positive value enables a sweep that deletes only the workspace directory after its deadline; **all database rows remain**. A user without FDE resources or a workspace is disabled synchronously and returns `204`; the user row remains.

Deleting the current administrator returns `409 self_delete`. Resources with an invalid/missing `fde_name` return `409 user_fde_name_missing` rather than attempting unsafe cleanup.

### `POST /api/admin/users/:id/onboard/retry` — late registration of #777 A4

`http.js:2180-2198` + `portal/src/onboarding.js:275-303`. `requireAdmin`. **Does not read the body** (a body sent along is not even looked at).

- `:id` **must be a UUID** (`decodeAdminUserUuid`, `http.js:1187-1197`)——wrong shape ⇒ `400 validation_failed`
  + `details.field='id'` (in this family **only `:id` is an id**; other admin surfaces mostly use `fde_name`, so do not copy the wrong one).
- **Pre-gate (mutually exclusive with offboarding)**: the user has an `fde_offboarding` row with `state IN ('pending','running')`
  ⇒ `409 user_offboarding` (the person is offboarding or inside the retention window; an onboarding retry is not allowed).
- When `retryOnboarding` returns `null` (no onboarding task row) the `users` table is queried once more: no row ⇒ `404 not_found`;
  the person exists but has no onboarding task ⇒ `409 onboarding_not_found`. The assertions differ and so do the codes; the frontend must handle them separately.
- Task currently `state='running'` ⇒ `409 onboarding_running` (**not queued**; retries do not stack up).
- Success `200 { "onboarding": { state, step, error, errorEn?, llm_binding? } }` (shape in `onboarding.js:39-59`):
  the new `state` value is `pending` (this only **re-queues** it; the one that really executes is still the background worker); `step` is `null`
  when the state is `done` / `awaiting_credential`; the `llm_binding` sub-object appears **only when the steps contain an `llm-binding` step** (additive).
- **The two legs of a failure reason (issue #1086 must-fix ②)**: `error` remains the
  **original Chinese text** of `fde_onboarding.last_error` / `fde_offboarding.last_error` (the column semantics and values are untouched to the letter); `errorEn` is an **optional** English leg that appears only when "the failing step really carried an `en`",
  stored as `steps[<step>].errorEn` (**no** new `last_error_en` column: no migration is touched, Chinese and English are written as a pair in the same UPDATE,
  and the admin list `SELECT` needs zero changes). The consumer side (the admin console's `AdminUsersView`) decides on "**pick by locale only when both fields are present**",
  it does not replace `error` with `errorEn`; both a re-queue (retry) and a successful step rerun clear both legs.
- **Idempotence stance (important)**: only `state='failed'` (or `done` / `awaiting_credential` while the `llm-binding` step is `failed`)
  actually resets the **first failed step** to `pending` and clears `last_error`; **every other state is returned as is, without touching the database**
  (`onboarding.js:318-320`)——so pressing "retry" again is a `200` no-op and will not rerun a finished onboarding.
- This endpoint does **not** create a new user and does **not** create an `fde_onboarding` row (that is the job of the creation path in §2.9).

### `POST /api/admin/users/:id/offboarding/retry`

Requeues a failed offboarding task and resets only its failed step to `pending`; completed steps are preserved. Returns `200 { "offboarding": ... }`. A missing user returns `404 not_found`; a user without an offboarding task or an already-running task returns `409`.

### `POST /api/admin/users/:id/reset-password`

Request: `{ "password": "..." }`; password length must be 1–256 characters (the configured portal limit applies). The password is stored as the existing self-describing scrypt hash. Returns `{ "ok": true }` and revokes every unrevoked login session; the plaintext and hash are never returned.

⚠ **#255 (ticket `feat-261013-03`)**: this endpoint also sets `users.must_change_password = true` (a password chosen by someone else never passed through the person's own hands), so the session that user **next receives is restricted** until they call `POST /api/me/password` (§2.6a)——everything under `/api/*` outside the allow-list returns `403 password_change_required` (§2.11a). The reason this endpoint's **full revocation** of sessions (the opposite of the self-service endpoint's "keep the current session") makes the restriction bite immediately: sessions still holding a copy of the old password must expire together.

### `POST /api/admin/users/:id/totp-reset`

Clears `totp_secret` and `last_totp_step`, then revokes every unrevoked login session. Returns `{ "ok": true }`; the previous TOTP seed is never returned.

### `POST /api/admin/users/:id/totp-enroll`

Creates a new 20-byte TOTP seed for an existing user (replacing any previous binding), clears `last_totp_step`, and atomically revokes every unrevoked login session. Returns `{ "user": <safe user>, "totp_secret": "...", "totp_uri": "otpauth://..." }`; the seed is shown only in this response and never appears in user listings or later endpoints. A missing user returns `404 not_found`; a non-admin session returns `403 forbidden`.

### 4.26 MCP platform admin API (`/api/admin/mcp/*`, issue #1237 slice 2a-1)

The management face of the MCP platform (`docs/design/mcp-platform.md` §6 / §9). Every endpoint below sits inside
`handleAdminApi` and therefore passes the entry `requireAdmin` gate: a non-admin session gets `403 forbidden` before
any handler runs. Errors use the usual envelope, carried by `McpPlatformError` (`httpStatus` / `code` / `details`):

- `400 validation_failed` + `details.field` for bad input (mark/url/timeout/protocol/header key/value, malformed `:id`);
- `404 not_found` when the server / call-log row does not exist (`role_not_found` /
  `server_not_found` on the grants matrix);
- `409 mark_taken` when the `mark` is already used; `409 mcp_not_ready` from the enable gate (see below).

`:id` path parameters must be UUIDs (`decodeMcpPlatformId`): a wrong shape is `400 validation_failed` with
`details.field='id'` — it never reaches the database (no `22P02`).

**Validation rules (pure functions in `portal/src/mcp-platform.js`, unit-testable on their own)**:
`mark` matches `^[a-z0-9][a-z0-9_-]{0,31}$`; `url` must be `http`/`https` and must not carry userinfo
(`user:pass@host`); `timeout_ms` is an integer in `1000..300000`; `protocol` is one of `auto` / `2025-11-25` /
`2026-07-28`; a header `key` must be a valid HTTP token (no CR/LF, no control characters) and must not
collide case-insensitively with the transport-managed headers (`Host`, `Content-Length`, `Content-Type`, `Accept`,
`Transfer-Encoding`, `Connection`, `Mcp-Session-Id`, `Mcp-Protocol-Version`, `Mcp-Method`, `Mcp-Name`); one key may
not appear twice on one server (case-insensitive) — neither inside a request list nor in the stored set (primary key
`(server_id, key)` plus a unique index on `(server_id, lower(key))`, migration `0068`). There is **no credential id
and no slot any more** (issue #1250): the header name *is* the identity, nothing is generated, nothing opaque is
handed to the console. A header `value` is a non-empty string of at most 4096 characters and must not contain CR/LF
(an empty string is rejected — dropping a header means dropping its row). `sensitive` must be a boolean when present.
The server `name` is non-empty (≤200), `description` is
non-empty (≤500).

**Sensitive write-only red line (design §11.3)**: a header row flagged `sensitive` never has its value returned by
any response on this surface — the detail answers `value: null` with `has_value: true`, and the value never reaches
the audit either. Audit details for sensitive writes/deletes are exactly `{key, set}` (`key` = the header name) — no
value, no length, no hash. A **non-sensitive** row is ordinary configuration text: the detail returns its value in
plaintext and the runtime does not redact it.

| Method + path | Request | Response |
|---|---|---|
| `GET /api/admin/mcp/servers` | — | `200 {"items":[...]}`; each row carries `id/mark/name/description/url/protocol/timeout_ms/enabled/last_check_at/last_check_ok/last_error_code/tools_cache_at/updated_at/created_at` plus `tool_count` (length of `tools_cache`), `granted_role_count` and `history_bytes` (`COALESCE(SUM(mcp_call_logs.bytes),0)` grouped by `server_id`). No header rows here — they are read on the detail |
| `POST /api/admin/mcp/servers` | `{"mark","name","description","url","protocol?","timeout_ms?","headers?":[{"key","value","sensitive?"}]}` | `201` with the created server detail. `enabled` is always `false`. Every header row needs a valid `key` (see the validation rules) and a **non-empty** `value` — a new header cannot be created without one (omitted or `null` ⇒ `400 validation_failed`, `details.field='headers.value'`); `sensitive` is an optional boolean and defaults to `false`; keys are unique case-insensitively inside the list (a clash ⇒ `400 validation_failed`, `details.field='headers'`). `mark` clash ⇒ `409 mark_taken`. Audit `admin.mcp_server_created` (details: `mark`, `name`, `url_host` only — never the URL's userinfo/query — plus `header_keys` and `sensitive_keys`, header **names** only), plus one `admin.mcp_credential_set` `{key, set:true}` per row written with `sensitive: true` |
| `GET /api/admin/mcp/servers/:id` | — | `200` server detail: the list fields plus `headers:[{key,value,sensitive,has_value}]` (ordered by `lower(key)`; `key` = the HTTP header name, `sensitive` = the flag, `has_value` is always `true` because the value column is `NOT NULL` — **a sensitive row returns `value: null`, a non-sensitive row returns the plaintext value**, design §3) and `tools` (the cached `tools_cache` list: `name`/`description`/`inputSchema`, added in issue #1237 slice 4 so the console can show the catalogue; `[]` when nothing is cached). Missing ⇒ `404 not_found` |
| `PUT /api/admin/mcp/servers/:id` | any subset of `{"mark","name","description","url","protocol","timeout_ms","headers"}`; each `headers` item is `{"key","value?","sensitive?"}` | `200` updated server detail. Headers are aligned by `key` (case-insensitively) and the list is the **complete desired state**: an item whose key matches an existing header updates it (`value` **omitted** keeps the stored value, a **non-empty string** overwrites it, `null` or an empty string ⇒ `400 validation_failed` with `details.field='headers.value'`; `sensitive` omitted keeps the stored flag), an item with a new key inserts a header and therefore **must** carry a non-empty `value`, and an existing header missing from the list is deleted together with its value. A key rename — even a case-only one — counts as a change. Sending the retired `credentials` field ⇒ `400 validation_failed` (`details.field='credentials'`). **Config invalidation**: when `url`/`protocol`/`timeout_ms` or any header changes — add, delete, key rename, value write, or `sensitive` toggle — `last_check_ok` resets to `false`, `tools_cache` to `[]`, `tools_cache_at` to `NULL` and `config_version` increments by 1 (a `name`/`description`/`mark`-only edit does **not** reset the gate). Every sensitive value written audits `admin.mcp_credential_set` `{key, set:true}`; every sensitive header deleted audits `admin.mcp_credential_cleared` `{key, set:false}`. `mark` clash ⇒ `409 mark_taken`. Audit `admin.mcp_server_updated` with `changed` (field names, `headers` as one entry) plus the resulting `header_keys` / `sensitive_keys` |
| `DELETE /api/admin/mcp/servers/:id` | — | `200 {"id","mark","deleted":true}`. Request headers and grants cascade; `mcp_call_logs` rows are kept (no foreign key — history stays readable through its snapshots). Audit `admin.mcp_server_deleted` |
| `POST /api/admin/mcp/servers/:id/enabled` | `{"enabled": true|false}` | `200` server detail. **Enable gate**: enabling requires `last_check_ok === true` **and** a non-empty `tools_cache`; otherwise `409 mcp_not_ready` with `details.reasons` a subset of `["not_tested","tools_not_refreshed"]` (that fixed order; a header always carries a value, so `missing_credentials` no longer exists). Disabling is always allowed. Audit `admin.mcp_server_enabled` / `admin.mcp_server_disabled` |
| `POST /api/admin/mcp/servers/:id/test` | — | `200 {"ok":true,"latencyMs":N,"toolCount":N}` or `200 {"ok":false,"latencyMs":N,"toolCount":0,"errorCode":"…"}`. Connects with a **10 s deadline** (`CHECK_TIMEOUT_MS`) and runs `tools/list`; writes `last_check_at`/`last_check_ok`/`last_error_code`, one `mcp_call_logs` row (`kind='test'`, full request/response text, `bytes` = both texts' UTF-8 sum) and audit `admin.mcp_server_tested` `{server_id, mark, ok, error_code?}`. The upstream failing is **not** a 500 — only a missing server is `404 not_found` |
| `POST /api/admin/mcp/servers/:id/refresh-tools` | — | `200 {"ok":true,"tools":[…],"count":N}` or `200 {"ok":false,"tools":[],"count":0,"errorCode":"…"}`. Runs `tools/list` with the same 10 s deadline and normalizes the list (non-empty `name`, `description` ≤1000 chars, `inputSchema` object fallback, at most 500 entries); on success writes `tools_cache` + `tools_cache_at` (it does **not** touch `last_check_ok`), always writes one `mcp_call_logs` row (`kind='tools_list'`) and audit `admin.mcp_tools_refreshed` `{server_id, mark, tool_count}` |
| `GET /api/admin/mcp/grants` | — | `200 {"roles":[{id,name,display_name,is_admin}],"servers":[{id,mark,name,enabled}],"grants":[{role_id,server_id,tools}]}` — the matrix data. `tools: null` means "all current and future tools of that server" (design §4) |
| `PUT /api/admin/mcp/grants` | `{"role_id","server_id","allowed"}` | `200 {"role_id","server_id","allowed"}`. `allowed: true` inserts with `tools = NULL` (`ON CONFLICT DO NOTHING`); `false` deletes the row. Non-boolean `allowed` ⇒ `400 validation_failed`; unknown role ⇒ `404 role_not_found`; unknown server ⇒ `404 server_not_found`. Audit `admin.mcp_grant_updated` with `{role_id, server_id, allowed}` |
| `GET /api/admin/mcp/logs` | query `server`, `role`, `user`, `kind`, `outcome`, `before`, `limit` | `200 {"items":[...],"limit":N}`. Default `limit` 50, capped at 200. Rows carry `id/server_id/server_mark/role_id/role_name/user_id/user_login/kind/tool/outcome/error_code/duration_ms/bytes/created_at` — **no `request`/`response` text**. Ordered `created_at DESC, id DESC`; `before` is a `created_at` cursor (ISO or any parseable date-time). Unknown `kind`/`outcome` or an unparseable `before` ⇒ `400 validation_failed` |
| `GET /api/admin/mcp/logs/:id` | — | `200` the full row, including the original `request` and `response` text. Missing ⇒ `404 not_found` |
| `POST /api/admin/mcp/servers/:id/logs/clear` | — | `200 {"deleted":N}` — deletes the call history of that server only. Audit `admin.mcp_logs_cleared` with `{server_id, deleted}` |
| `POST /api/admin/mcp/logs/clear` | — | `200 {"deleted":N}` — clears the whole call history. Audit `admin.mcp_logs_cleared` with `{server_id: null, deleted}` |

Notes:
- `POST …/test` / `POST …/refresh-tools` (slice 2a-2): an upstream failure is **not** a 500 — it returns
  `200 {"ok":false,…,"errorCode":"mcp_unreachable|mcp_call_timeout|mcp_bad_response"}`;
  only an unknown server is `404 not_found`. `tools/call` and the check requests are **never retried**.
- The slice 2a-2 internal endpoints are `GET /api/internal/mcp/servers` (now the platform's authorized list — see
  §4.18-3) and `POST /api/internal/mcp/call` (authorization-gated upstream tool call, §4.18-3).
- **Request headers have no endpoints of their own** (issue #1250): they are read on `GET …/servers/:id` and written
  by `POST` / `PUT …/servers/:id`. `GET/PUT/DELETE /api/admin/mcp/servers/:id/credentials(/:slot)` are **gone** —
  the console no longer patches one credential at a time, it saves the whole `headers` list with the server.
- The legacy `/api/admin/mcp/credentials` surface (§4.18-2b, platform-resident capability credentials) was **retired in
  slice 5** and is no longer live — the parameters of a platform MCP server are request headers carried by
  `POST` / `PUT …/servers/:id` above, a different path and a different model.
- Retention (design §8) is a background duty, not an endpoint: `purgeOldLogs` deletes `created_at` older than the
  configured retention window in batches (`batchSize`, default 1000) and is driven by the hourly reaper slot.
