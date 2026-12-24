# Application Registry, Bookshelf, and Lifecycle (Design Draft)

> English (authoritative) · [简体中文](application-shelf.zh.md)

> Status: design draft, open for review. Umbrella issue: #1244; platform-capability MCP scope: #1245.
> This document consolidates the decisions recorded in the issue comments; open questions remain in §14.

## 1. Scope and non-goals

**In scope**

- A first-class `application` registry as the single source of truth for what an FDE user can work on.
- Three application kinds (`playground`, `idea`, `project`) and the transitions between them.
- A bookshelf (overview) page in the FDE user surface; the existing IDE workbench becomes the place entered from an application.
- Visibility rules, a platform-wide business dashboard, and supervisor read-only views over direct reports.
- A unified session model: every session lives in `chat_sessions` and is bound to `(user_id, application_id, mode)`.
- Release management for `project` applications, ending at an approved release plus a manual handoff step.
- Port registration/reservation and periodic cleanup of illegal non-loopback listeners.
- The boundary of platform-capability MCP support (registration only; no in-platform MCP server).

**Non-goals / explicitly out of scope for now**

- Managing test or production environments inside this platform; Azure DevOps performs automatic deployment.
- Deep Azure integration inside the core repository. Azure handoff is kept outside the core (see §9).
- An in-platform MCP server exposing platform capabilities as MCP tools; prompt/preview/`apps.*` MCP tools are not built.
- Daily analysis reports / FDE rankings (future feature, separate issues; see §14).
- Replacing existing project-level `AGENTS.md` files or the platform prompt-injection path.

## 2. Core model

### 2.1 Application registry is the source of truth

- An application row in the DB is the authoritative record. The on-disk directory is not a project registry.
- This supersedes the P5 statement in [`directory-as-project.md`](directory-as-project.md) that "the directory is the project / no registration entity".
- **Registry row exists but the directory is missing on disk ⇒ error, the application cannot be entered.**
- **Directory exists on disk but has no registry row ⇒ it does not appear on the bookshelf and cannot be entered.**
- Every application directory has a local git repository. `project` applications additionally require a verified repository on the platform's Git host (see §8.4).

### 2.2 Kinds and directory naming

| Kind | Meaning | Local git | Git host repository |
|---|---|---|---|
| `playground` | exploratory work; private to the owner | required | not required |
| `idea` | a proposed direction, visible platform-wide | required | not required |
| `project` | a committed project, visible platform-wide, may enter release lifecycle | required | required and verified |

- The directory name **is the application's short ID**: `~/projects/<applicationId>`.
- Application IDs use the ordered-ID scheme ported from `fde-workshop` (`packages/database/src/ids.js`): prefix registry (`application: 'app'`), safe 31-character alphabet (`23456789abcdefghjkmnpqrstuvwxyz`), fixed body = 9-char timestamp + 1-char slot + 6-char same-millisecond counter, total **`app_` + 16 = 20 characters** (matches the global ~20-character convention). Same-process same-millisecond strict monotonicity, clock rollback never decreases, rejection sampling (no modulo bias), cross-process slot via `ERIX_ID_SLOT`, unregistered prefix throws, and an exported `ID_BODY_PATTERN_SOURCE` for DDL CHECK. Existing UUID-based tables are not rewritten; only new application IDs use this scheme.
- A display name is stored separately and may contain arbitrary text (Chinese/English/mixed case/spaces).
- Legacy directories are renamed to new short IDs by the migration tool (§12).

### 2.3 Metadata storage recommendation

- Core/query/gate fields live in structured columns on `applications` (see §3).
- Long-form documents (requirements, design notes) live in `application_docs`.
- Transition/approval evidence lives in transition/approval tables; JSONB is used only for evidence snapshots, not for fields that are queried or gated.

## 3. Data model

### 3.1 `applications`

- `id` (20-character ordered ID `app_` + 16-char body; see §2.2)
- `display_name`
- `owner_user_id`
- `kind` (`playground` | `idea` | `project`)
- `status` (`active` | `archived`)
- `summary` (short description)
- Repository binding fields (for `project`): `repo_host`, `repo_org`, `repo_name`, `repo_branch`, `repo_verified_at`
- `created_at`, `updated_at`, `archived_at`

### 3.2 Supporting tables

- `application_docs` (optional in v1; long-form docs): `application_id`, `doc_type`, `title`, `content`, `updated_by`, `updated_at`.
- `application_transitions` (application kind transitions): `id`, `application_id`, `kind` (`playground_to_idea` | `idea_to_project`), `status` (`pending` | `approved` | `rejected`), `requested_by`, `decided_by`, `decided_at`, `decision_note`, `created_at`. No `from_kind`/`to_kind` (the kind already describes the workflow); no checklist_version/evidence columns in v1 (checks are hardcoded in code; actions go to `audit_log`). Partial unique index: one pending transition per `(application_id, kind)`.
- `application_releases` (project releases + approval): `id`, `application_id`, `release_no` (integer, assigned atomically on approval; nullable while pending; `UNIQUE(application_id, release_no)`), `commit_sha` (snapshot of `main` HEAD at request time), `notes`, `status` (`pending` | `approved` | `rejected`), `requested_by`, `decided_by`, `decided_at`, `decision_note`, `created_at`. No `git_ref`/tag input by the owner; no separate release-approval table.
- `users.supervisor_id`: nullable self-reference to `users(id)`, indexed, no self-reference and no cycles. **`NULL` = organization root; multiple roots are allowed** (for multiple regions/factories). The built-in `admin` account is a root. Every non-root user must have a supervisor (admin console requires choosing a supervisor or explicitly marking the user as a root; audited). Root status grants **no extra permissions** — platform admin permissions come from the role (`roles.is_admin`). Only **direct reports** count (`WHERE supervisor_id = me`); no recursion. Supervisor deletion/reassignment must be handled with `ON DELETE RESTRICT`/explicit reassignment. The platform does not manage a full org chart/departments; only this supervisor forest.

### 3.3 Session binding

- `chat_sessions` gains `application_id` and `mode` (`readonly` | `writable`).
- Do not generalize to `subject_type` + `subject_id` yet; introduce that only when a second subject type exists.

### 3.4 Port tables (summary; details in §10)

- `application_port_claims`: `id`, `fde_id`, `application_id`, `port_allocation_id`, `port`, `launch_command`, `status` (`pending` | `active` | `rejected` | `revoked`), audit timestamps; active+pending reservation uniqueness is a **partial unique index** `UNIQUE(fde_id, port) WHERE status IN ('pending','active')` so revoked/rejected history does not block reuse; each FDE has its own independent port namespace (cross-FDE port numbers may repeat). **≤10 active ports per FDE auto-approve to `active`; over-quota requests enter `pending` for admin approval/rejection.**
- `port_observations`: existing observation fields plus a listener address (`listen_addr` / `is_loopback`) to distinguish loopback from externally reachable listeners; `observed_at` remains the last listener-observation time (heartbeat refresh).
- `port_allocations`: per-FDE port rows; keep `UNIQUE(fde_id, port) WHERE state <> 'released'`; the old global unique index is removed (see §10); add `last_accessed_at timestamptz` (last allowed preview HTTP access via forwardAuth, throttled; see §10.3).

## 4. Visibility and surfaces

### 4.1 Visibility

- `playground`: **not public** (not on the platform-wide dashboard); visible to the owner and the owner's **direct supervisor** (read-only).
- `idea` and `project`: **public** to all authenticated platform users on the business dashboard.
- A supervisor can view the shelf/application details of their **direct reports** (read-only), including their `playground`, `idea`, and `project` applications.

### 4.2 Business surface vs admin console

- **Admin console is system configuration only**: users/departments/roles (including `supervisor_id`), git hosts, LLM gateway, MCP server registration/grants, system settings/health/audit.
- **Business surface is the FDE user surface**: bookshelf, platform-wide dashboard, supervisor tabs, application details, release requests, and the **approval/overview workbench** for admins.
- Approval is business logic, not system configuration. It belongs in the business surface, not the admin console. The admin console may link to the business approval page but must not duplicate business views.
- **Approval authority (simplified v1)**: `playground → idea` is approved by the owner's direct supervisor (never self-approval). `idea → project` and release approvals are allowed for **any user whose role has `roles.is_admin = true`**; no separate permission bit is added in v1 (a `can_approve_projects` bit can be introduced later if system-admin vs business-approver separation is needed).

### 4.3 Platform-wide dashboard

- A business-surface dashboard shows all `idea` and `project` applications across FDE users so everyone can see what others are working on.
- `playground` is excluded from the public dashboard.
- A future daily report / ranking feature may analyze platform activity; it is tracked separately and is not part of this design draft.

## 5. Session model

### 5.1 Unified sessions

- All sessions — including supervisor read-only questions — use the existing `chat_sessions` + messages/transcript/run framework.
- No separate `inquiry_turns` table and no separate session framework.
- A session is bound to `(user_id, application_id, mode)`; `mode` is the hard boundary:
  - `writable`: the user's own application; normal write-capable work.
  - `readonly`: a supervisor's question session against a direct report's application; the target application is read-only.
- The task prompt determines the purpose (audit/question vs development); `mode` determines write capability.

### 5.2 Supervisor read-only implementation

- `mode=readonly` means **the target application directory is read-only at the filesystem mount level**, not that the supervisor's whole container is read-only. The supervisor is still an FDE user and can write their own shelf/applications.
- **Mount scope**: mount only each **authorized application directory** read-only (for example `/run/erix/team/<report>/<applicationId>`), never the report's entire `projects` root. A direct supervisor is authorized for each direct report's applications (including `playground`, `idea`, and `project`); unregistered/hidden directories are never mounted. The authorized application set is reconciled when applications or supervisor relationships change; container recreation/restart is required (Docker cannot add bind mounts to a running container).
- Read-only session `cwd` points into that per-application read-only mount. Writes to the target directory fail at the mount; the supervisor's own directories remain writable.
- The run executes in the supervisor's own container using the supervisor's own LLM binding and token.
- No separate read-only MCP file tool is built; normal file tools can read the read-only mount. The prompt tells the LLM the target is not writable.
- **Guarantee boundary**: the read-only mount prevents filesystem writes to the target directory; it does **not** restrict writes to the supervisor's own workspace or side effects through shell/network/MCP tools. No additional capability restriction is imposed for `readonly` runs: as long as the target application directory is read-only, other actions are allowed (decided). Files are visible without redaction.
- Files are visible without redaction; **transcripts are not provided** (not mounted, no tool).
- **Revocation is fail-closed**: removing/changing `supervisor_id` immediately rejects new readonly runs and cancels/stops active readonly runs for the revoked report; the supervisor container must be recreated to drop stale mounts before further access is allowed.
- Components to extend: provisioner/fde-proxy bind allowlist for per-application team read-only mounts; runner file-tool boundary read-only allowlist for the team mount; `validateRunCwd` allowance for the read-only team path; session/run ticket must carry and re-validate `application_id`, owner, `mode`, and supervisor authorization at create/enqueue/claim/execute.

## 6. Bookshelf UI

- The FDE user surface landing page becomes a **bookshelf overview** instead of directly entering the IDE workbench.
- Layout: left two-thirds shows application icons grouped by kind (`playground`, `idea`, `project`); right one-third shows a details panel for the selected application.
- The details panel has an **Enter conversation** action that enters the existing workbench with a session bound to that application (writable for the owner).
- After this lands, the application dropdown in the top-left of the FDE user UI is removed; the bookshelf is the single entry point.
- Visibility on the bookshelf follows §4.1: own applications; plus public idea/project; plus supervisor direct-report tabs.

## 7. Supervisor and tabs

- `users.supervisor_id` defines direct reports only.
- The supervisor's business surface has **two kinds of tabs**:
  1. **Own tab**: the supervisor's own shelf/workbench, writable, like any FDE user.
  2. **One tab per direct report**: read-only view of that report's shelf/application details.
- There is no single aggregate "team tab".
- Every tab shows the full set of badges; tabs/icons with pending approvals carry a badge/count indicator.
- A member's tab exposes only shelf/application details — not the member's workbench sessions, transcripts, or files.
- A supervisor can open a read-only question session against a direct report's authorized application (unified session model in §5); multiple sessions per supervisor+application are allowed without special limits. Read-only sessions are visible only to the supervisor.

## 8. Transitions, approvals, and verification

### 8.1 Kinds and transitions

- `playground → idea`: requires supervisor approval and duplicate checking. Non-root users are approved by their direct supervisor. Root users (`supervisor_id IS NULL`) are organization/admin accounts and are not used as FDE application-work accounts; they do not submit `playground → idea`, so no approval route is defined for them.
- `idea → project`: requires IT approval (and repository verification).
- Only `project` can enter the release lifecycle (§9).

### 8.2 Transition preconditions: checks hardcoded in code (v1)

- Workflow and checks are **hardcoded in code** for v1 (no admin-published checklist tables, no checklist_version/evidence columns on transitions).
- Deterministic checks (server-side): application exists and kind is valid, directory exists, local git repository/commit present, required columns present, repository binding/verification, no conflicting pending transition, permissions, platform-internal duplicate check.
- Actions/decisions are recorded in `audit_log`; if configurable checklists or per-item evidence are needed later, add separate tables then.
- Guard against self-attestation: the platform performs mechanical checks; approvers decide; approvers cannot approve their own request.

### 8.3 Duplicate-check policy

- **Platform-internal duplicate: hard block**, with an IT override path (reason + audit).
- **Git-host/Azure repository matches: advisory only**, never a hard block.
- Any match must never prevent people from exercising imagination; hard blocks always leave an IT override channel.

### 8.4 Repository verification and Git-host failure behavior

- For `project`, the platform verifies the Git host repository binding: read `remote.origin.url` from the application's local repository, parse host/org/repo/branch, confirm the host is a configured git host, and verify via the Git-host API that the repository exists and is accessible; store the binding and `repo_verified_at` as approval evidence.
- Verification must cover both configured `git_hosts.mode` variants: `minted` (platform admin key) and `per_fde_pat` (per-FDE PAT); do not assume an admin key exists.
- **If the Git host is unreachable: fail closed and alert loudly.** The whole platform depends on the Git host; when it is unreachable, availability is severely degraded, so the platform must raise a prominent warning, call the administrator, and refuse Git-host-dependent operations rather than silently degrade.
- Open: exact Git-host API call details for the two modes and failure-alert UI details.

### 8.5 Migration from cwd-driven sessions (P5 API switch)

- After the registry lands, `POST /api/sessions` must stop auto-creating directories and stop accepting arbitrary `~/projects/<name>` cwd; session creation must take `application_id` + `mode` and reject unregistered directories. Old clients/deep links need a defined compatibility window and rollout order; the old endpoint must not provide a bypass around the registry.
- The bookshelf replaces the top-left directory selector; frontend workbench state must move from cwd-driven selection to application binding.
- The runner's cwd whitelist extends only to the derived application path (the owner's writable application path or the authorized read-only team path); arbitrary absolute paths remain rejected.

### 8.6 Run ticket and revocation contract

- Session/run ticket carries `application_id`, owner user id, `mode`, supervisor authorization (for readonly), and the derived cwd/mount path; create, enqueue, claim, and execute each re-validate authorization and mode.
- Revoking `supervisor_id` or application visibility immediately blocks new runs, cancels/stops active readonly runs for revoked targets, and triggers container reconciliation; stale mounts are never trusted for further access.

## 9. Lifecycle and release (project only)

### 9.1 Scope boundary

- Only `project` applications enter lifecycle management.
- **Test and production environments are not managed by this solution for now**; environment deployment, Azure pipeline status, and rollback are out of scope.
- The lifecycle defined here ends at **release approval + manual handoff**.
- **"Update release" means releasing a new version**; it uses the same channel as a new release. Release records are not mutated in place.

### 9.2 Release concept and flow

- A release is a new version of a `project`. The **platform generates the version number automatically** (per-application monotonic `release_no`, displayed as `v1`, `v2`, ...; assigned atomically on approval; `UNIQUE(application_id, release_no)`); the owner does not enter a version or create tags.
- On submission, the platform snapshots the project repository's `main` HEAD `commit_sha`; the owner fills release notes (optional); IT/admin approves that commit. No `git_ref`/tag is recorded.
- Flow: project owner submits a release request (`status=pending`, `commit_sha` snapshot) → admin approves in the business-surface approval workbench → on approval, the platform allocates `release_no` and fills it into the record (`status=approved`) → **manual handoff step**: push the approved commit/main to a branch of the corresponding Azure repository. This design stops at that handoff.
- Rejected releases do not consume a release number. No handoff/pushed status is tracked in v1.
- Admin console does not host approval UI; the release approval queue is in the business surface with other approvals.

### 9.3 Keeping the core project clean (no deep Azure binding)

- The core portal/runner do **not** call Azure APIs and do not add Azure-specific fields or flows.
- Direction: define a **special protected branch on Gitea** that only administrators can push/merge; write a **separate external bridge service** (outside this repository/core scope) that pushes code from that special branch to the corresponding Azure repository branch.
- The platform only records release registration, approval, and state. The push itself is performed manually by an administrator or by the external bridge service.
- Open: special-branch naming/protection/content (commit pointer vs manifest), bridge trigger (polling vs webhook) and target-branch mapping, who performs the push, and whether the platform records the handoff state.
- Note: D9 says the portal performs zero git writes. Whether the platform may create tags/releases via the Git-host API is an open question; the default direction is that users/agents create tags via CLI and the platform records the release.

## 10. Ports: registration, reservation, and illegal-listener cleanup

### 10.1 Model

- **Ports are inside each FDE container's own network namespace and are not published to the host** (invariant 1 / D4). Traefik routes directly to the FDE container's `/29` IP + port; the same port number in two different FDE containers does not conflict on the host. Port uniqueness is therefore **per FDE**: `UNIQUE(fde_id, port) WHERE state <> 'released'`; the old global unique port index and global contiguous-block pool from #246 are **superseded and removed** (existing allocations are kept; cross-FDE reuse is allowed).
- Each FDE has its own independent port space (keep a safe high range, for example `22000–29999`, to avoid container system ports; no contiguous block requirement). Applications request **one or more ports** at the application level. **Total active ports per FDE ≤ 10 are auto-approved** (`status=active`); requests above the quota enter `status=pending` and require **admin approval or rejection** (approved claims become `active` even if this exceeds 10). Quota check and status transition run in a transaction with a per-FDE lock; active+pending claims reserve the port (partial unique index), rejected/revoked claims release it.
- `application_port_claims` registers ports per application with the expected launch command and a reference to the corresponding `port_allocations` row (`port_allocation_id`). **Registration means reservation**: even if the process is not running, another application/process in the same FDE must not occupy the port. Reservation uniqueness is partial on pending+active claims (`WHERE status IN ('pending','active')`); revoked/rejected history is retained and the port can be reclaimed transactionally.
- **Registration channels**: (1) explicit registration by the owner in the FDE application UI (port + `launch_command`); (2) an agent channel via **runner tools** (`port.list` / `port.claim` / `port.revoke`), which call the portal internal API with the per-container run/claim token — **not MCP** (see §11).
- `port_observations` is extended with the listener address to distinguish loopback (`127.0.0.1` / `::1`) from externally reachable listeners.
- `~/.erix/ports.json` and materializer prompts are derived from claims/allocations; the old wording that a whole 10-port block is the only truth is replaced by the per-application claim/port list.

### 10.2 Periodic sweep

- This policy **deliberately supersedes** the earlier #246/#361 invariant that the platform only observes ports and performs no container-side port control/reconcile; the supersession must be recorded in the implementation and docs.
- A periodic sweep (agentd-side, for example every 30–60 seconds) samples listeners and compares them against the claim registry:
  - **Loopback listeners are excluded**: `127.0.0.1` / `::1` listeners are ignored and never killed (the user may run local services for personal use).
  - Non-loopback listener on a claimed port: legitimate only if the process `cwd` is inside that application's directory and `cmdline` matches `launch_command`; otherwise illegal.
  - Non-loopback listener on an unclaimed port: illegal (wild listener).
- **Kill safety gate**: kill is allowed only when the observation is complete and reliable (listener address, process identity including pid + start time, cwd, and cmdline all present and unambiguous). Missing/incomplete observations, sampling failures, or PID-reuse risk ⇒ warn only, never kill.
- Illegal listeners are killed periodically (SIGTERM, grace period, then SIGKILL), skipping PID 1/agentd/platform processes and only handling processes inside that FDE container.
- Enforcement events are audited (port, pid, cwd, cmd, reason, action, time) via `audit_log` or a dedicated event table (open).
- Open: sweep cadence, SIGTERM grace, warn-first vs immediate kill, `launch_command` matching rule, event table vs `audit_log`, exact observation column naming, and whether `port_observations` uniqueness `(container_id, port)` needs to include listener address/process identity.

### 10.3 Observation and access timestamps

- **Last listener observation**: `port_observations.observed_at` (already exists) is refreshed on every agentd heartbeat (default 15s; `/proc` sampling; per-container batch replace). It answers "when was this port last seen listening", not "was it accessed". Caveats: short-lived listeners between heartbeats may be missed; other-UID process details may be missing under Yama/ptrace; stale if heartbeat stops (read-side freshness window).
- **Last preview access**: `port_allocations.last_accessed_at` is updated when Traefik forwardAuth allows a preview HTTP request (the request has already resolved the allocation by hostname; `preview.js` already updates `preview_grants.last_seen_at` on allowed session requests). To avoid a DB write per request, update is **throttled/conditional** (for example only when `last_accessed_at IS NULL OR last_accessed_at < now() - interval '60 seconds'`, or an in-memory throttle flushed periodically). Ticket bootstrap redirects and allowed session requests count; deny and credential-less CORS preflight do not.
- **Coverage boundary**: `last_accessed_at` only captures preview HTTP traffic through Traefik (the platform ingress). Direct container-internal access (`127.0.0.1:<port>` or container IP inside the `/29`) and non-preview traffic are not captured; `preview_grants.last_seen_at` is per grant/session and cleaned by the reaper, so it is not a substitute for the port-level column.
- **Usage**: listener audit (is this a claimed self-developed program?) uses `observed_at` + claim evidence; idle-port/usage audit may use `last_accessed_at`. Neither is a full packet/network audit.

## 11. MCP scope

- This project **does not host MCP servers; it only registers them**. Existing MCP platform registration/authorization/admin management remains.
- Do not build an in-platform MCP server exposing platform capabilities.
- Do not build MCP tools for `prompt.*`, `preview.*`, or `station.apps.*`:
  - Supervisor access uses UI + read-only mounts.
  - FDE agents receive application context (id/kind/status/owner/repo) through claim ticket / run context injection.
  - Approvals and details use UI / normal API.
- **Platform capabilities for agents are runner tools, not MCP**: the agent-facing port tools (`port.list` / `port.claim` / `port.revoke`) and any future platform capability used by an internal agent run through runner tools calling the portal internal API with the agentd per-container token. No in-platform MCP server and no internal API token are needed.
- The `/MCP` endpoint remains for future external clients (for example existing `api_tokens` `st_` Bearer); it is not the transport for platform-internal agent capabilities.
- Existing MCP permission model is kept unchanged.
- If external platform-capability calls ever go through `/MCP`, their logs merge into existing `mcp_call_logs`; no separate platform-capability log table.
- Azure repository listing via MCP is deferred and does not affect the overall architecture.

## 12. Legacy directory migration

- Provide a migration script/tool plus a HOWTO for the host-machine agent to execute.
- Steps: pre-check (no active runs / maintenance window) → scan `~/projects/` one-level directories (report hidden/tool directories and any sessions bound to them in dry-run; skip a directory only after confirming it has no sessions and needs no migration) → dry-run listing of application rows to create → create `applications` rows (`display_name` = old directory name, default kind `playground`) → **rename legacy directories to new short IDs** and update `chat_sessions.cwd` and other references → verify/rollback.
- The dry-run must also report: directories without a git repository (classification/repair path), ID/name collisions, references that need updating beyond `chat_sessions.cwd` (for example deep links), and unmappable/hidden-directory sessions with an explicit keep/rollback policy.
- Because filesystem rename and DB updates cannot be atomic in one transaction, define a migration log and crash-recovery steps; the script must support dry-run, idempotence, verification, and rollback.
- Open: deep-link/reference update details.

## 13. Delivery slices (proposed)

1. **Design decisions + schema design**: ID scheme and migration, metadata field list, Git-host verification, `users.supervisor_id`, read-only mount paths, port policy details.
2. **DB + migration script/HOWTO**: `users.supervisor_id`, `applications`, optional `application_docs`, `application_transitions`, `application_releases`, `chat_sessions.application_id + mode`, port claims/observations changes; migration script + HOWTO; criteria: clean replay, idempotent dry-run/rollback, existing session cwd alignment.
3. **Registry API + session creation**: application CRUD/query, missing-directory error, create session by `(application_id, mode)`, `/api/dirs` becomes a derived view, permissions (owner / supervisor via `supervisor_id`), audit.
4. **Bookshelf UI (own shelf)**: FDE user surface grouping by kind, detail panel, enter conversation (writable), remove top-left application dropdown.
5. **Transitions/approvals**: transition requests, hardcoded checks, platform-internal duplicate hard block + admin override, supervisor approval (`playground → idea`), admin approval (`idea → project`), Git-host binding verification, pending badges, business-surface approval workbench.
6. **Supervisor tabs + read-only mounts**: `users.supervisor_id` maintenance, own tab + one tab per direct report with badges, read-only bind mounts across provisioner/fde-proxy/runner boundaries, read-only sessions in the supervisor container with the supervisor's own LLM, container recreation on report-set changes; criteria: real-machine verification that target is unwritable, files readable, transcript inaccessible, cross-report isolation.
7. **Release flow**: release request (main HEAD snapshot) + admin approval + auto `release_no` assignment; Gitea special branch convention and external bridge boundary; no environment management.
8. **Ports**: independent per-FDE port space (drop global unique index), claim registry UI/API, observation listener address, sweep/kill enforcement, audit; agent claim channel via runner tools (`port.list` / `port.claim` / `port.revoke`).
9. **Wrap-up**: `ports.json` / `config.json` / `AGENTS.md` decisions, docs updates (including revising P5 `directory-as-project`), e2e and regression.

### 13.1 Permission matrix and acceptance cases

- **Permission matrix**: owner — own applications read/write, submit transitions/releases; supervisor — direct reports' authorized applications read-only, approve `playground → idea` for direct reports, open readonly question sessions; admin — platform-wide idea/project overview and approvals (`idea → project`, releases), admin console system configuration; organization root — no extra permissions beyond the user's role (the built-in admin root is root because it is built-in).
- **Acceptance cases (minimum)**:
  - `playground` and unregistered directories never appear on the public dashboard or in supervisor tabs; a supervisor can see direct reports' applications including `playground`; unregistered/hidden directories and other reports' applications are never exposed.
  - Cross-supervisor isolation; revoking `supervisor_id` immediately blocks new runs, cancels/stops active readonly runs, and stale mounts are not trusted.
  - Readonly run: target directory unwritable, files readable, transcript inaccessible; shell/MCP/network side effects and writes to the supervisor's own workspace are not restricted (documented boundary).
  - Migration dry-run reports hidden-directory sessions and non-git directories; unmappable items have an explicit policy; rollback/crash recovery verified.
  - Port sweep ignores loopback; unknown/incomplete observations never kill; active+pending claim reservation uniqueness allows revoked-port reuse; ≤10 active ports auto-approve and over-quota claims require admin approval/rejection.
  - `observed_at` answers last listener observation; `last_accessed_at` updates only on allowed preview HTTP traffic through forwardAuth (throttled), not internal/direct container traffic.
  - After the P5 API switch, the old session endpoint cannot create/mkdir unregistered cwd and cannot bypass the application registry.
  - Gitea unreachable: fail-closed and prominent administrator alert; dependent operations refused.

## 14. Open questions

- Whether root designation is simply `supervisor_id NULL` or an explicit flag/checkbox in the admin console (recommendation: `NULL` + explicit UI confirmation + audit).
- Migration backfill for existing users' `supervisor_id`: built-in admin is root; other existing users need an assigned supervisor or explicit root designation.
- Metadata final field list; whether `application_docs` is sufficient for all long-form content.
- Shape/contract of the agent-facing port runner tools (`port.list` / `port.claim` / `port.revoke`) and how they authenticate through the agentd per-container token; this is runner-tool scope, not MCP.
- Full platform dashboard details (filters, detail depth, whether current versions are shown).
- Repository verification API/token details and alert presentation.
- Gitea special branch naming/protection/content; external bridge trigger and target mapping; who pushes.
- Port sweep cadence, SIGTERM grace, warn-first vs immediate kill, `launch_command` matching rule, event table vs `audit_log`, observation column naming, whether to retire `ports.json`.
- `config.json` retention vs moving endpoint/model config to run-start ticket/env; `agents_md` = project-level `AGENTS.md` files remain (unrelated to platform prompts).
- Daily report / ranking feature: separate issues for data scope, privacy, metrics, UI.
- Legacy migration HOWTO execution timing.
- Visibility of supervisor read-only sessions: supervisor-only (recorded); any admin visibility remains open.

## 15. Explicitly rejected or deferred options

- Test/production environment management, Azure pipeline status, automatic rollback inside this platform (deferred).
- Deep Azure API integration in the core repository (rejected; external bridge/special branch).
- In-platform MCP server for platform capabilities (rejected; registration only).
- MCP tools for `prompt.*`, `preview.*`, `station.apps.*` (rejected).
- Separate `inquiry_sessions` / `inquiry_turns` framework (rejected; unified sessions).
- Separate aggregate "team tab" (rejected; own tab + one tab per direct report).
- Hard-blocking on Azure/external repository matches (rejected; advisory only).
