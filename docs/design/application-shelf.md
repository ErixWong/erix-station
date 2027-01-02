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
- A unified session model: every session lives in `chat_sessions` and is bound to `(user_id, subject_type, subject_id, mode)`; `subject_type`/`subject_id` identify an application or another subject object (see §5.3).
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
- Application IDs use the ordered-ID scheme ported from `fde-workshop` (`packages/database/src/ids.js`): prefix registry (`application: 'app'`), safe 31-character alphabet (`23456789abcdefghjkmnpqrstuvwxyz`), fixed body = 9-char timestamp + 1-char slot + 6-char same-millisecond counter, total **`app_` + 16 = 20 characters** (matches the global ~20-character convention). Same-process same-millisecond strict monotonicity, clock rollback never decreases, rejection sampling (no modulo bias), cross-process slot via `ERIX_ID_SLOT`, unregistered prefix throws, and an exported `ID_BODY_PATTERN_SOURCE` for DDL CHECK. Existing UUID-based tables are not rewritten; **all new registry/workflow/claim/evaluation tables use the same ordered-ID generator (`newId(prefix)`), not UUID**; register their prefixes (for example `app` applications, `atr` transitions, `rel` releases, `apc` port claims, `doc` application docs, `dcr` application doc revisions, `evl` checklist evaluations, `ais` application issues) and use the exported DDL pattern for every new ID column.
- A display name is stored separately and may contain arbitrary text (Chinese/English/mixed case/spaces). Each application may also have a **custom icon** (nullable `icon` field: preset key/emoji or platform-hosted uploaded image reference); the bookshelf renders the icon with the display name as a small caption below it.
- Legacy directories are renamed to new short IDs by the migration tool (§12).

### 2.3 Metadata storage recommendation

- Core/query/gate fields live in structured columns on `applications` (see §3).
- Long-form business documents (overview, requirements, design, operations, decisions, links) live in `application_docs` (v1 included; see §3.2).
- Transition/approval evidence lives in transition/approval tables; JSONB is used only for evidence snapshots, not for fields that are queried or gated.

## 3. Data model

### 3.1 `applications`

- `id` (20-character ordered ID `app_` + 16-char body; see §2.2)
- `display_name`
- `icon` (nullable text; preset key/emoji or platform-hosted uploaded image reference)
- `owner_user_id`
- `kind` (`playground` | `idea` | `project`)
- `status` (`initializing` | `active` | `archived`)
- `summary` (short description)
- Repository binding fields (for `project`): `repo_host`, `repo_org`, `repo_name`, `repo_branch`, `repo_verified_at`
- `created_at`, `updated_at`, `archived_at`, `archived_by`

Creation/archival/delete rules:

- **Creation**: an FDE user creates their own application from the bookshelf/API; there is no per-user quantity limit for now. The portal creates the registry row and directory; **the portal performs no git init/commit** (D9): an initialization run in the owner's runner performs `git init` + initial commit, and the application becomes `active` only after the runner confirms the local git repository; failures stay `initializing` with a retryable error/cleanup path. The initial record is `playground`.
- **Archival (soft hide)**: `archived` means retained but hidden from the owner's bookshelf, public dashboard, supervisor tabs, and application entry; rows, files, sessions, ports claims, transitions/releases, and audit records are retained. The UI's "delete" action is this soft archive (restorable via an archived filter); there is no separate user-facing hard-delete state. Archiving blocks new sessions/runs and cancels/stops active runs for the application; existing transcripts remain. Admin may permanently delete (hard delete) after audit/confirmation; hard delete removes the registry row and owned directory and must reconcile sessions/claims/pending records explicitly.
- **Owner offboarding**: account deactivation is enough; applications are not transferred or deleted automatically. **Offboarding/user-space cleanup must preserve registered application directories** (a cleanup retention period must not delete them); only explicit admin hard delete removes an application directory. Gitea remains the code source for pushed projects; local playground code also survives deactivation.
- **No root flag**: `users.supervisor_id NULL` means "no supervisor" (the built-in admin is top-level by convention); it is not a stored root flag or a special role. Users with `supervisor_id NULL` may own applications but cannot submit `playground → idea` (no approval route); admin permissions come only from `roles.is_admin`.

### 3.2 Supporting tables

- All new table IDs use the ordered-ID generator (`newId(prefix)`), not UUID; existing UUID tables (`users`, `chat_sessions`, `port_allocations`, etc.) keep their UUID keys.
- `application_docs` (**v1 included**; one current row per `(application_id, doc_type)`): `id` (`doc_` ordered ID), `application_id`, `doc_type` (`overview` | `requirements` | `design` | `operations` | `decisions` | `links`), `title`, `content_md`, `content_sha256`, `source_commit` (nullable; the repo commit the doc describes), `updated_by`, `updated_by_kind` (`user` | `agent`), `updated_at`, `created_at`; `UNIQUE(application_id, doc_type)`. Markdown content is length-limited/sanitized; no secrets/credentials; visibility follows the application; **only the owner (UI or owner runner tool) may write**; reviewer/checklist agents are read-only on docs and open an `application_issues` row instead.
- `application_doc_revisions` (append-only revision log for audit/revert/gate snapshots): `id` (`dcr_` ordered ID), `doc_id`, `content_md`, `content_sha256`, `source_commit`, `updated_by`, `updated_by_kind`, `created_at`. Agent updates must not silently overwrite a newer human revision: use optimistic `base_sha256`; on conflict store a proposal revision for owner review.
- `application_transitions` (application kind transitions): `id` (`atr_` ordered ID), `application_id`, `kind` (`playground_to_idea` | `idea_to_project`), `status` (`pending` | `approved` | `rejected`), `requested_by`, `decided_by`, `decided_at`, `decision_note`, `created_at`. No `from_kind`/`to_kind`; no checklist_version/evidence columns in v1 (checks are hardcoded in code; actions go to `audit_log`). Partial unique index: one pending transition per `(application_id, kind)`.
- `application_releases` (project releases + approval): `id` (`rel_` ordered ID), `application_id`, `release_no` (integer, assigned atomically on approval; nullable while pending; `UNIQUE(application_id, release_no)`), `source_branch` (default `main`; recorded for precheck; no tag/git_ref input), `commit_sha` (snapshot of `main` HEAD at request time), `notes`, `status` (`pending_precheck` | `precheck_failed` | `pending_approval` | `approved` | `rejected`), `precheck_run_id` (nullable UUID reference to the precheck run), `precheck_attempts`, `precheck_note` (precheck failure reason), `requested_by`, `decided_by`, `decided_at`, `decision_note`, `created_at`. No separate release-approval table. Partial unique index `UNIQUE(application_id) WHERE status IN ('pending_precheck','pending_approval')` — one in-flight release per application; `precheck_failed` / `approved` / `rejected` rows do not block a new request.
- `application_issues` (platform-side issues opened by reviewers/checklist agents and shown on the application page): `id` (`ais_` ordered ID), `application_id`, `source` (`evaluation` | `precheck` | `transition` | `user`), `title`, `body_md`, `status` (`open` | `closed`), `severity` (`blocking` | `advisory`), `evaluation_id` (nullable; links to `checklist_evaluations`), `line_key` (nullable; checklist line that failed), `created_by`, `created_by_kind` (`agent` | `user` | `system`), `created_at`, `closed_by`, `closed_at`, `closed_note`; partial `UNIQUE(evaluation_id, line_key)` for retry idempotency. The page shows open issues with a prefilled-session action (never auto-sent, D9); optional mirror to the Git-host issue tracker later.
- `users.supervisor_id`: nullable self-reference to `users(id)`, indexed, no self-reference and no cycles. **`NULL` = no supervisor** (the built-in admin is top-level by convention; this is not a stored root flag/role). Multiple users may have `supervisor_id NULL`. Every user with a supervisor must reference an existing user; admin console requires choosing a supervisor or explicitly leaving the user without one (audited). Users without a supervisor **cannot submit `playground → idea`** (no approval route); admin permissions come from `roles.is_admin`, not from supervisor status. Only **direct reports** count (`WHERE supervisor_id = me`); no recursion. Supervisor deletion/reassignment must be handled with `ON DELETE RESTRICT`/explicit reassignment. The platform does not manage a full org chart/departments; only this supervisor forest.

### 3.3 Session binding

- `chat_sessions` is generalized to **any subject object**, not only applications: add `subject_type`, `subject_id`, and `mode` (`readonly` | `writable`). For an application subject, `subject_id` is the application ID. `cwd` remains materialized for runner compatibility, derived by the subject resolver (see §5.3).
- Subject types are a code-side registry (`application`, `evaluation`, `macro`, `system`, `documentation`, `legacy`, future `transition`/`release`); each type has a resolver for authorization, derived workspace/cwd, read-only roots, visibility, and lifecycle. `coach` is **not** a subject: `session_coach` is state attached to an existing session (keyed by `session_id`). New session creation validates through the resolver; arbitrary `cwd` is not accepted. One subject per session in v1 (a multi-subject join table can be added later if needed).
- Existing UUID-based tables are not rewritten; `chat_sessions` itself keeps its UUID `id`. Existing sessions are backfilled during migration with an explicit priority (see §5.3/§12); unmappable sessions become `legacy` with a read-only/audit resolver and cannot start writable runs.

### 3.4 Port tables (summary; details in §10)

- `application_port_claims`: `id` (`apc_` ordered ID), `fde_id`, `application_id`, `port_allocation_id` (UUID reference to `port_allocations`), `port`, `launch_command`, `status` (`pending` | `active` | `rejected` | `revoked`), audit timestamps; active+pending reservation uniqueness is a **partial unique index** `UNIQUE(fde_id, port) WHERE status IN ('pending','active')` so revoked/rejected history does not block reuse; each FDE has its own independent port namespace (cross-FDE port numbers may repeat). **≤10 active ports per FDE auto-approve to `active`; over-quota requests enter `pending` for admin approval/rejection.**
- `port_observations`: existing observation fields plus a listener address (`listen_addr` / `is_loopback`) to distinguish loopback from externally reachable listeners; `observed_at` remains the last listener-observation time (heartbeat refresh).
- `port_allocations`: per-FDE port rows; keep `UNIQUE(fde_id, port) WHERE state <> 'released'`; the old global unique index is removed (see §10); add `last_accessed_at timestamptz` (last allowed preview HTTP access via forwardAuth, throttled; see §10.3). On migration, **all existing allocations are released**; agents re-claim ports and Traefik routes are regenerated from the current registry/claims (see §10/§12).

### 3.5 Service accounts and the platform reviewer agent

- **Account type**: `users.account_type` = `human` | `service`, set at creation and **immutable after creation** (no conversion path). **Ruling: two types only (option A)** — `account_type` carries only the principal class and its human/service semantics (login, supervisor/approver eligibility, org pickers, audit actor); **container presence is an orthogonal fact** expressed by the `containers` row / `fde_name`, fixed at creation by type/role and not changed afterwards. No third type is added for container-bearing service accounts. `human` accounts always have a container (`fde_name` + `containers` row); `service` accounts cannot log in (no password/TOTP/OIDC/login sessions), are not selectable as supervisors/approvers, do not appear in human org pickers, and may be assigned `fde_name` + container (the reviewer), LLM binding, and a dedicated role/permission set (the manager agent is `service` with no container). There is **no no-container human account** in v1 (no scenario).
- **Reviewer role**: add a non-admin `reviewer` role (or equivalent permission set) granting only platform review/precheck runner tools (`evaluation.submit`, `repo.verify`, `checklist.get`, `application.get`, `issue.create`) and job claiming; **docs are read-only for the reviewer** (no `docs.update`; docs are owner-owned — a doc gap becomes an `application_issues` row for the owner/owner-agent to fix); no admin-console APIs, no applicant filesystem, only the staged read-only copy under `projects_ro` and the review workspace. Role assignment is by admin, audited.
- **Platform agent**: the "platform reviewer agent" is this service account + a reviewer container + platform-provided system prompt/tools. It is not a human chat surface: the portal enqueues durable jobs in `run_queue` with release/evaluation context; the reviewer container's agentd long-polls `/api/internal/claim`, runs the worker with the service account's LLM binding, and submits results via runner tools. Sessions are stored with `user_id` = service account and subject `evaluation`; no login/chat UI for humans.
- **Provisioning**: admin creates/manages the service account and **one long-lived reviewer container** (its own FDE-like jail with the stable `projects_ro` read-only mount). Evaluations run **strictly serially** in that container: for each evaluation the platform copies the application directory into `<userSpaceRoot>/<reviewerFde>/projects_ro/<evaluationId>/` (one subdirectory at a time, removed after the terminal state; see checklist-gate §3.3) — no per-evaluation container creation and no mount changes. If the container is absent/stopped/busy, jobs stay queued and the platform reconciles/provisions it. v1 covers release precheck + checklist evaluation; no background documentation agent in v1 (docs are owner-owned; the reviewer opens an issue instead).
- **Human admin separation**: human admin accounts do not need containers for approval pages; reviewer service accounts are separate from human admins and do not get admin console access.
- **Platform manager agent ("chief steward")**: a platform-side service identity with no FDE container (`fde_name NULL`, `account_type=service`, platform LLM binding, dedicated `platform_manager` role/tools). It is not a human login/chat surface; the portal runs it as a platform worker. It consumes job/event state, reads run/session/transcript/events, nudges the agent in the relevant container by appending a **host-notice user turn** (`appendHostNoticeTurn` in `portal/src/transcript-store.js`: `dedupKey`, `source` tag, rendered as synthetic — never a human user bubble) or enqueueing a follow-up run (via portal internal APIs, rate-limited/audited), checks whether a deliverable/submission/doc revision exists and is complete, asks the container agent to fix it, and escalates unresolved/stalled/no-submission cases by creating/updating platform events. It cannot approve transitions/releases, bypass precheck/gates, modify repo files, or delete data; deterministic **watchdog** (a timer-driven checker in the portal, not an LLM) remains authoritative for timeout/cancel/retry state transitions. If the manager agent is unavailable or fails, the deterministic watchdog still emits events and escalates to admins.

### 3.6 Platform events and admin inbox

- High-level platform events are durable rows in `platform_events` (not chat messages/notifications): `id` (`evt_` ordered ID), `event_key` (dedupe key), `type` (for example `job_timeout`, `agent_dead`, `no_submission`, `gitea_unreachable`, `reviewer_queue_stalled`, `precheck_failed`, `checklist_failed`, `manager_escalation`, `sweep_warning`), `severity` (`critical` | `warning` | `info`), `status` (`open` | `acknowledged` | `resolved` | `dismissed`), `title`, `body`, `detail` JSONB, `source` (`watchdog` | `manager_agent` | `service`), `subject_type`, `subject_id`, `first_seen_at`, `last_seen_at`, `occurrence_count`, `acknowledged_by/at`, `resolved_by/at`, `resolution_note`, `created_at`, `updated_at`. Repeated occurrences of the same open event update `last_seen_at`/`occurrence_count` instead of duplicating rows (partial unique on open/acknowledged `event_key`).
- **Lifecycle**: high-level events remain open until an admin acknowledges/resolves/dismisses them with a note; they are not auto-deleted. Resolution/dismissal is audited. Events are separate from existing user `notifications`.
- **Sources**: deterministic watchdog (timeout, dead agent, missing submission, Gitea down, sweep warnings, failed/timed-out precheck/checklist), platform manager agent (after failed nudges/verification, escalation), and system health probes.
- **Admin surface**: the admin-only operations view (§4.4) has an event stack/list (open/acknowledged/resolved/dismissed, severity/source/subject links, first/last seen, occurrence count) with acknowledge/resolve/dismiss actions and a nav badge. Admin page reads DB rows on load/refresh; SSE is optional. Email delivery for `critical` events is an optional notification worker/channel, not the source of truth.

## 4. Visibility and surfaces

### 4.1 Visibility

- **Every application has an owner; only the owner can modify it.** `idea` and `project` are **publicly visible (read-only)** to all authenticated platform users; non-owners can view shelf/application details and repository metadata, but cannot edit files, open writable sessions, or change metadata. There is no shared-editing or co-owner model in v1.
- `playground`: **not public** (not on the platform-wide dashboard); visible to the owner and the owner's **direct supervisor** (read-only).
- A supervisor can view the shelf/application details of their **direct reports** (read-only), including their `playground`, `idea`, and `project` applications, and may open a readonly question session (the only non-owner session exception in v1; see §5).

### 4.2 Business surface vs admin console

- **Admin console is system configuration only**: users/departments/roles (including `supervisor_id` and service accounts/reviewer role), git hosts, LLM gateway, MCP server registration/grants, system settings/health/audit.
- **Business surface is the FDE user surface**: bookshelf, platform-wide dashboard, supervisor tabs, application details, release requests, and the **approval/overview workbench** for admins.
- Approval is business logic, not system configuration. It belongs in the business surface, not the admin console. The admin console may link to the business approval page but must not duplicate business views.
- **Approval page access does not depend on having a container**: admins can open the approval workbench with or without an FDE container. Container provisioning is an independent/asynchronous flow (create if needed) and must not block or fail the approval page; reviewer/checker containers are separate from human admin containers.
- **Approval authority (simplified v1)**: `playground → idea` is approved by the owner's direct supervisor (never self-approval; users with `supervisor_id NULL` have no route to submit). `idea → project` and release approvals are allowed for **any user whose role has `roles.is_admin = true`**; no separate permission bit is added in v1 (a `can_approve_projects` bit can be introduced later if system-admin vs business-approver separation is needed).

### 4.3 Platform-wide dashboard (business view)

- A business-surface dashboard shows all `idea` and `project` applications across FDE users so everyone can see what others are working on; it is **read-only** (no edit/approval/enter-session actions for non-owners).
- **v1 contents**:
  - top summary counts: total public applications, `idea` count, `project` count (optional: released project count);
  - application cards grouped by kind: icon, display_name, owner, summary, updated_at, repository link for `project`, latest approved `release_no` if any;
  - search/filter by kind/owner/keyword, sort by updated_at/name, pagination;
  - read-only application detail: public docs (`overview`, `requirements`, `design`, `operations`, `decisions`, `links`), repository link, latest approved release info; no sessions/transcripts/private files;
  - optional v1: recent approved releases list (application name, `release_no`, approved time, short commit SHA); no pending/rejected items.
- `playground` is excluded from the public dashboard.
- **No rankings in v1**: no access ranking, update-activity ranking, database-size ranking, or release-count ranking. These are either misleading with current data (`last_accessed_at` only covers Traefik preview HTTP traffic) or turn into KPI gaming; they are not part of this dashboard. A future analytics/daily-report feature is tracked separately.

### 4.4 Operations view (admin-only)

- The **operations view** is an admin-only system/health surface in the admin console (not the public business dashboard; not a ranking). It is read-only for v1; actions link to existing audited admin operations.
- **v1 contents**:
  - platform health: Gitea reachability/health status, portal DB status and platform DB size, container counts (running/unhealthy/stopped), agentd heartbeat freshness, reviewer/checker queue and pending precheck/checklist status, port sweep status/recent enforcement events;
  - per-FDE/owner resource view (admin only): user-space disk usage (projects/repos, `projects_ro` copies, caches/artifacts), repository sizes per application, active/pending port claims, container CPU/memory/status; platform-wide DB size is shown as a platform metric, not attributed as a per-application DB-size ranking;
  - operational warnings: stale `projects_ro` copies/orphaned review workspaces, offboarding cleanup exclusions, Gitea fail-closed banner, sweep warnings, failed/timed-out precheck jobs;
  - high-level platform events inbox (§3.6): open/acknowledged/resolved/dismissed list with severity/source/subject links and admin acknowledge/resolve/dismiss actions; no public rankings or access/activity leaderboards; raw resource usage is admin-only for capacity/cleanup decisions.

## 5. Session model

### 5.1 Unified sessions

- All sessions — including supervisor read-only questions, review/evaluation runs, and platform/macro/coach sessions — use the existing `chat_sessions` + messages/transcript/run framework.
- No separate `inquiry_turns` table and no separate session framework.
- A session is bound to `(user_id, subject_type, subject_id, mode)`; `subject_type`/`subject_id` identify the target object (application or another object; see §5.3), and `mode` is the hard boundary for the primary workspace:
  - `writable`: the user's own application (normal write-capable work) or another subject whose resolver grants a writable workspace (for example a review workspace);
  - `readonly`: a supervisor's question session against a direct report's application; the target application copy is read-only.
- The task prompt determines the purpose (audit/question vs development); `mode` + subject resolver determine write capability. Public `idea`/`project` viewers do not get a session in v1 (metadata/details only).

### 5.2 Supervisor read-only implementation

- `mode=readonly` means **the target application copy is read-only at the filesystem mount level**, not that the supervisor's whole container is read-only. The supervisor is still an FDE user and can write their own shelf/applications.
- **Stable `projects_ro` mount**: every FDE container gets one stable read-only bind mount, host `<userSpaceRoot>/<fdeName>/projects_ro` → container `/run/erix/projects_ro` (`:ro`), created at container creation like existing platform mounts. The host directory is platform-managed (root/platform-owned permissions, not writable by the container); the platform writes/copies authorized content as subdirectories; the container sees them read-only immediately. **No per-relationship container recreation is needed.**
- **Supervisor access**: for each direct report's authorized application, the platform copies the application directory into the supervisor's host-side `projects_ro/<reportUserId>/<applicationId>` (a copy, not a bind mount; reject symlink/path escapes via realpath checks; publish atomically by temp-dir + rename). The readonly session `cwd` points into `/run/erix/projects_ro/<reportUserId>/<applicationId>`. Unregistered/hidden directories and unauthorized reports are never copied; copies are refreshed/removed host-side when authorization or source content changes.
- The read-only mount prevents writes to the copied target; writes to the supervisor's own workspace and side effects through shell/network/MCP are not restricted (documented boundary). Files are visible without redaction; **transcripts are not provided**.
- **Revocation is fail-closed** in this order: (1) reject new readonly runs; (2) cancel/stop active readonly runs for the revoked report; (3) remove the host-side copy from `projects_ro`; (4) record audit. Stale copies are never trusted for further access. No container recreation is required for revocation or new authorization.
- Components to extend: provisioner/`shared/jail-mounts.js` and fde-proxy bind allowlist for the stable `projects_ro` mount; runner file-tool boundary read-only allowlist for `/run/erix/projects_ro`; `validateRunCwd` allowance for the read-only path; session/run ticket must carry and re-validate `subject_type`/`subject_id`, owner, `mode`, and supervisor authorization at create/enqueue/claim/execute.
- Existing containers need a **one-time** recreation/upgrade to add the stable `projects_ro` mount; after that, authorization/content changes are host-side file operations only.

### 5.3 Session subjects beyond applications

- `chat_sessions` uses `subject_type` + `subject_id` rather than an application-only foreign key. A code-side **subject resolver** per type owns: authorization (who may create/read/write), derived `cwd` and allowed roots, visibility, and lifecycle hooks.
- Subject types in v1/planned:
  - `application`: `subject_id` = application ID. Owner gets `writable`; direct supervisor gets `readonly`; public viewers get no session. Derived cwd is the owner's `~/projects/<applicationId>` or the supervisor's `/run/erix/projects_ro/<report>/<applicationId>` copy.
  - `evaluation`: `subject_id` = evaluation ID (checklist/review jobs, including release precheck). Used by the reviewer/checker agent; resolver gives the review workspace (writable copy) and review context; visible to the reviewer/admin; no application-owner session semantics. See checklist-gate draft.
  - `macro`: platform macro sessions (`origin` like `macro:<template>` or macro run association); `subject_id` identifies the macro run/template. Macro review sessions (`origin` like `review:<macroRunId>`) are mapped here as macro-related sessions, not silently reclassified as owner application sessions; resolver gives the existing cwd/workspace and restricts visibility.
  - `system`: platform/system work sessions that are not macro/evaluation/application; `subject_id` identifies the internal system object. `chat_sessions.user_id` remains NOT NULL (use the real owner/service account id; there is no nullable system user); resolver restricts visibility and never exposes these on the bookshelf.
  - `documentation`: **future/optional** — platform-side documentation agent runs (not in v1: docs are fixed by the owner/owner-agent after an issue); `subject_id` = application ID; resolver gives the review snapshot workspace and documentation write capability (via runner tool), visible to reviewer/admin; not an owner application session.
  - `agent_api`: external agent capability sessions created through `/api/agent/*`; `subject_id` = the `api_tokens` credential that owns the session; resolver has no cwd/workspace, authorizes by token owner, and these sessions run container-less. See [agent-api.md](agent-api.md).
  - `legacy`: unmappable old sessions (hidden/unknown cwd, ambiguous origin). `subject_id` = old cwd or session id; resolver is read-only/audit-only, rejects new writable runs, and migration reports every legacy session. Do not leave unmappable rows without a resolver or writable capability.
  - Future `transition` / `release`: approval discussion sessions attached to a transition/release object; resolver points to the application snapshot/repo; not required for v1 but the generic binding leaves room.
- `session_coach` is **not** a subject; it is attached state on an existing chat session (keyed by `session_id`) and follows that session's subject/resolver.
- Why one subject per session: it keeps authorization and cwd derivation unambiguous; if multi-subject conversations are needed later, add a join table rather than overloading `subject_id`.
- `cwd` remains stored on `chat_sessions` as the materialized runner path for compatibility, but it is always derived/validated from the subject resolver; legacy/unknown cwds are not accepted for new sessions.
- Subject lifecycle: when a subject is archived/deleted, existing sessions remain for audit/transcript retention but new sessions are rejected; the resolver decides whether existing sessions are readable. Archived applications reject new runs and cancel/stop active runs.

## 6. Bookshelf UI

- The FDE user surface landing page becomes a **bookshelf overview** instead of directly entering the IDE workbench.
- Layout: left two-thirds shows application **icons grouped by kind** (`playground`, `idea`, `project`), each icon with a **small display-name caption below it**; right one-third shows a details panel for the selected application.
- Users can create their own applications (no quantity limit for now) and choose a custom icon.
- The details panel has an **Enter conversation** action for the owner (writable session bound to that application); public non-owners see read-only details without a writable entry action; supervisors get the readonly entry on direct-report applications.
- After this lands, the application dropdown in the top-left of the FDE user UI is removed; the bookshelf is the single entry point.
- Visibility on the bookshelf follows §4.1: own applications; public idea/project (read-only details); supervisor direct-report tabs. Archived applications are hidden and restorable; admin hard delete is separate.

## 7. Supervisor and tabs

- `users.supervisor_id` defines direct reports only; no root flag exists.
- The supervisor's business surface has **two kinds of tabs**:
  1. **Own tab**: the supervisor's own shelf/workbench, writable, like any FDE user.
  2. **One tab per direct report**: read-only view of that report's shelf/application details.
- There is no single aggregate "team tab".
- Every tab shows the full set of badges; tabs/icons with pending approvals carry a badge/count indicator. v1 badge counts are computed on page load/refresh (refresh is sufficient); SSE/event-driven updates are an optional nice-to-have, not a v1 requirement.
- A member's tab exposes shelf/application details only — not the member's workbench sessions or transcripts; the supervisor may open a readonly question session against a direct report's authorized application (unified session model in §5; files copied into `projects_ro`), and those readonly sessions are visible only to the supervisor.
- Supervisor access does not require container recreation when reports/applications change: host-side `projects_ro` copies are updated/removed; only the one-time initial mount needs provisioning.

## 8. Transitions, approvals, and verification

### 8.1 Kinds and transitions

- `playground → idea`: requires supervisor approval and duplicate checking. Approved by the owner's direct supervisor. Users with `supervisor_id NULL` (including admin by convention) have no approval route and cannot submit `playground → idea`; admin may still own applications, but cannot submit this transition.
- `idea → project`: requires IT approval (any user with `roles.is_admin = true`) and repository verification.
- Only `project` can enter the release lifecycle (§9).

### 8.2 Transition preconditions: checks hardcoded in code (v1)

- Workflow and deterministic checks are **hardcoded in code** for v1 (no admin-published checklist tables, no checklist_version/evidence columns on transitions).
- Deterministic checks (server-side): application exists and kind is valid, directory exists, local git repository/commit present, required columns present, repository binding/verification, no conflicting pending transition, permissions.
- **Agent checks in v1**: semantic duplicate checking (§8.3) and release precheck (§9.2) are performed by a platform-side agent, not by the applicant's own container agent; results/reasons are persisted and audited.
- Actions/decisions are recorded in `audit_log`; if configurable checklists or per-item evidence are needed later, add separate tables then (checklist-gate draft).
- Guard against self-attestation: the platform performs mechanical checks; approvers decide; approvers cannot approve their own request.

### 8.2.1 Documentation gate and doc issues

- **Documentation is a v1 business record**: `overview`, `requirements`, `design`, `operations`, `decisions`, `links` live in `application_docs` (see §3.2); code README/AGENTS stay in the repository and are linked, not copied. Release notes stay in `application_releases.notes`.
- **Writers**: **only the owner** can edit docs — in the UI or via the owner-agent runner tool (`docs.get` / `docs.update`, optimistic `base_sha256`, audited). Every update appends an `application_doc_revisions` row with `source_commit` and `updated_by_kind`; agent writes never silently overwrite a newer human revision (conflict becomes a proposal revision for owner review). Reviewer/checklist agents are **read-only on docs**: their only writes are `evaluation.submit` and `issue.create`.
- **Doc issues**: when the docs gate fails (missing / empty / stale `source_commit` / completeness check failed), the reviewer opens an `application_issues` row (`source` = `precheck` | `transition` | `evaluation`) shown on the application page (and on the release request page). The page offers a **prefilled** session action for the owner's container agent to fix the docs (prefilled, never auto-sent, D9), or the owner edits in the UI; the issue closes when the gate passes (or manually with a note).
- **Triggers**: `idea → project` transition request, each release request, and an explicit owner/admin “refresh docs” action.
- **`idea → project` gate**: required docs (`overview`, `requirements`, `design`, `operations`) must exist, be non-empty, have `source_commit` matching the pinned commit, and pass a platform-side reviewer agent's completeness/consistency check against the staged read-only copy. For this scope the pinned commit is the **local HEAD captured at request time from a fresh container-side scan fact** (git-light `facts.repos[]` `head_sha`; `idea` repositories may not be pushed to a Git host yet — the portal runs no git command and reads no `.git` file); the working tree must be clean. Gate failure writes a reason, opens an issue, and blocks admin approval until fixed/resubmitted. Admin approval is still required after the gate.
- **Release integration**: each release request runs the docs check in precheck; the gate requires `docs.source_commit = release.commit_sha` and the reviewer check to pass. On failure the release is `precheck_failed` with a stored reason + an issue; the owner (or the owner's container agent in a new session) updates docs and resubmits. No automatic background documentation agent in v1; docs cannot silently describe an older commit.
- **Security**: docs are untrusted user/agent content for prompt-injection purposes; the reviewer only writes evaluation results and issues (never repo/code), has no applicant secrets, and every write is audited with revision/hash.

### 8.3 Duplicate-check policy

- **Platform-internal duplicate check is an agent semantic assessment**, not keyword/string matching: a platform-side agent compares the candidate application's module/scenario/problem solved against existing applications (metadata/docs/summary; optionally repository content via snapshot) and returns matched applications, reasons, and confidence. The assessment and any override are recorded/audited.
- **Platform-internal duplicate: hard block** when the agent concludes duplicate; with an IT override path (reason + audit). Uncertain results are surfaced to the approver rather than silently ignored.
- **Git-host/Azure repository matches: advisory only**, never a hard block.
- Any match must never prevent people from exercising imagination; hard blocks always leave an IT override channel.

### 8.4 Repository verification and Git-host failure behavior

- For `project`, the platform verifies the Git host repository binding: read `remote.origin.url` from the application's local repository (**plain-text read of `.git/config`; no git command is executed**), parse host/org/repo/branch, confirm the host is a configured git host, and verify via the Git-host API that the repository exists and is accessible; store the binding and `repo_verified_at` as approval evidence.
- Verification must cover both configured `git_hosts.mode` variants: `minted` (platform admin key) and `per_fde_pat` (per-FDE PAT); do not assume an admin key exists.
- **If the Git host is unreachable: platform-wide fail-closed and loud alert.** Gitea is a hard dependency of the whole project: the platform runs a health probe; when unreachable it raises a prominent administrator alert and refuses platform work (new application/session/run/release operations and Git-host-dependent operations) until health is restored; no silent degradation. Only health/status/alert and admin recovery endpoints are allowed while blocked.
- Open: exact Git-host API call details for the two modes and failure-alert UI details.

### 8.5 Migration from cwd-driven sessions (P5 API switch)

- The switch is **delivered as decided**: the bookshelf (`applications` registry) is the **only application entrance**. `GET /api/dirs` is retired (it answers `410`; the registry is read from `/api/applications`), `POST /api/sessions` accepts **only** `(subject_type, subject_id, mode)` and rejects unregistered/unauthorized subjects — it no longer takes an arbitrary `~/projects/<name>` cwd and no longer auto-creates directories, hand-creating a directory is not an option any more, the top-left directory selector is removed, and the default landing page is the bookshelf. Frontend workbench state is subject-bound, not cwd-driven. There is no multi-release compatibility window and no alias layer.
- **The bookshelf is built by scanning, not by hand**: retiring the cwd entrance means an existing host would otherwise land on an empty shelf, so the user surface carries a **"scan the disk and build the bookshelf"** action (`POST /api/applications/scan`) — the same one-shot scan as §12, reachable as a button instead of only as a maintenance-window script.
  - **Kind decision on scan**: the scan reads the container-side git-light snapshot facts for that directory (`git_light_snapshots.facts`; the portal runs no git command and reads no `.git` file). **Declared remote ⇒ `project` (a dirty working tree no longer downgrades)**: a repository whose facts report `has_remote: true` (git-light reads `.git/config` as plain text and states whether a `[remote]` section is declared — a fact deliberately independent of push judgement, so it survives a dirty tree and a never-fetched repository) is created as `project`; `has_remote: false` (the repository states it has no remote) ⇒ `playground`. Snapshots predating the `has_remote` fact (key absent) fall back to the conservative evidence — branch present **and** push state `synced`/`unpushed_or_diverged` ⇒ `project`, anything else (no snapshot, no branch, `unknown`) ⇒ `playground`. Misjudged `playground` rows are corrected through the §8.1 kind transition. `display_name` = old directory name.
  - **Directory shape follows §2.1**: the application path is `~/projects/<applicationId>`, so the scan **renames each legacy directory to its new short id** and re-points every stored cwd reference implied by that rename (`chat_sessions.cwd`, `macro_assignments.cwd`, `port_observations.cwd`, `git_light_snapshots.cwd` — full surface in §12). In the same per-directory transaction it also **backfills session subjects by the §12 priority** for the rows it just re-pointed (macro/review sessions by macro-run association → `macro` — origins `macro:%` **or** `review:<macroRunId>` (macro review sessions, §5), restricted to macro runs carrying a `child_session_id` (the macro resolver derives the workspace through the child session), and executed **after** the `macro_assignments.cwd` re-point so the user-scope subscription predicate `a.cwd = s2.cwd` holds at its join point; `kind='subagent'` children inherit their parent's mapped subject; the remainder → `application` + `mode='writable'`; without this the old subject-less sessions would keep enqueueing runs after their application is archived — the enqueue point re-validates the subject, §8.6; archived applications are additionally refused by the scheduler itself before reusing/creating the macro session, §8.5/§8.6).
- The runner's cwd whitelist extends only to derived subject paths (owner writable application path, supervisor `/run/erix/projects_ro/...` path, or review workspace); arbitrary absolute paths remain rejected.
- Existing sessions keep their IDs; migration maps old cwd values to application subjects where possible and reports unmappable/hidden-directory sessions as legacy (read-only/audit). Old cwd-based deep links are not preserved by an alias layer; the migration guide documents this.

### 8.6 Run ticket and revocation contract

- Session/run ticket carries `subject_type`, `subject_id`, owner user id, `mode`, supervisor authorization (for readonly), and the derived cwd/mount path; create, enqueue, claim, and execute each re-validate authorization and mode.
- Revoking `supervisor_id` or application visibility immediately blocks new runs, cancels/stops active readonly runs for revoked targets, removes the host-side `projects_ro` copy, and triggers reconciliation; stale copies are never trusted for further access.

## 9. Lifecycle and release (project only)

### 9.1 Scope boundary

- Only `project` applications enter lifecycle management.
- **Test and production environments are not managed by this solution for now**; environment deployment, Azure pipeline status, and rollback are out of scope.
- The lifecycle defined here ends at **release approval + manual handoff**.
- **"Update release" means releasing a new version**; it uses the same channel as a new release. Release records are not mutated in place.

### 9.2 Release concept and flow

- A release is a new version of a `project`. The **platform generates the version number automatically** (per-application monotonic `release_no`, displayed as `v1`, `v2`, ...; assigned atomically on approval; `UNIQUE(application_id, release_no)`); the owner does not enter a version or create tags.
- **Flow**: project owner submits a release request from the business surface (`status=pending_precheck`; `source_branch` defaults to `main`; release notes optional). **At the moment the request is received the platform pins `commit_sha`**: it reads the remote `source_branch` head through the Git host read-only API (fail-closed when unreachable) and writes that SHA into the release row; the SHA is never re-read from a moving branch afterwards. **Release preconditions** (checked at request time from a fresh container-side scan fact — the portal never runs git on the host and never reads `.git` files): current branch = `source_branch`; **working tree clean** (no uncommitted modifications and no untracked files); **pushed** (local `source_branch` == remote `source_branch`). If any precondition fails, the request is refused/precheck fails with a stored reason and an `application_issues` row is opened for the owner (commit/clean/push, then resubmit); there is no guessing and no owner-supplied SHA. → portal enqueues a **precheck run** (`precheck_run_id`, `precheck_attempts`) on the reviewer service account (long-lived reviewer container, §3.5; not the owner's container; if the reviewer container is absent/busy, the release stays `pending_precheck` and the platform provisions/reconciles it) → **platform-side precheck** verifies the pinned `commit_sha` exists on the Git host remote `source_branch` and equals the pinned SHA (Git host API, fail-closed when unreachable), repository accessible; the platform stages a **read-only copy** of the application directory into the reviewer's `projects_ro/<evaluationId>/` (excluding `node_modules`, `.git`, `dist`/`build`, `.venv`, caches; see checklist-gate §3.3) and the reviewer agent checks that copy's content (docs and semantics). Because the working tree must be clean and pushed, the copy content equals the pinned commit content → if failed (including docs gate failure → an `application_issues` row is opened for the owner), `status=precheck_failed` with `precheck_note` explaining the reason; the owner fixes and resubmits, and can paste the reason to their own agent → if precheck passes and `docs.source_commit = commit_sha`, `status=pending_approval` → admin approves/rejects in the business-surface approval workbench → on approval, allocate `release_no`, fill it (`status=approved`) → **manual handoff step**: push the approved commit/main to a branch of the corresponding Azure repository. This design stops at that handoff.
- **Precheck execution/state contract**: the precheck run ticket carries `release_id`, `commit_sha`, `source_branch`, application/repo context; it reuses existing run_queue lease/attempts/reaper (the periodic loop that expires overdue leases) and the review-workspace cwd whitelist (`~/review/<evaluationId>` plus the read-only `projects_ro` path). The pinned `commit_sha` is verified remotely through the Git host API (`ls-remote` / API: the commit exists on the remote `source_branch` and equals the pinned SHA), and the reviewer agent checks the staged read-only copy content. **The portal runs no git command and reads no `.git` file** (the clean/pushed facts come from the container-side scan report; the copy is a filtered directory copy with `.git` excluded); no init/commit/push/checkout/clone. `precheck_run_id` links the release to the run; terminal success moves to `pending_approval`, terminal failure/rejection or timeout/dead-agent after bounded retries moves to `precheck_failed` with a stored reason. Admin cannot approve a release until precheck and the docs gate have passed; an admin can requeue/re-trigger precheck (audited), and infrastructure failures do not bypass the gate.
- Rejected releases (precheck or admin) do not consume a release number; rejection reasons are stored (`precheck_note`/`decision_note`) and shown to the owner. No handoff/pushed status is tracked in v1.
- Admin console does not host approval UI; the release approval queue is in the business surface with other approvals. Approval pages are accessible to admins regardless of whether they have a container.
- The precheck agent runs platform-side in the reviewer service account/container (§3.5), not the owner's container; full configurable checklist gates remain deferred.

### 9.3 Keeping the core project clean (no deep Azure binding)

- The core portal/runner do **not** call Azure APIs and do not add Azure-specific fields or flows.
- **Special Gitea protected branch + external bridge service are deferred / outside the system for now**: v1 ends at release approval + manual handoff; no special branch convention, no bridge service, no handoff status in the core. Revisit as a separate issue/outside-system service if manual handoff becomes a bottleneck.
- The platform only records release registration and approval; the push itself is performed manually by an administrator.
- Note: D9 says the portal performs zero git writes. Users/agents create tags via CLI if needed; the platform records the release.

## 10. Ports: registration, reservation, and illegal-listener cleanup

### 10.1 Model

- **Ports are inside each FDE container's own network namespace and are not published to the host** (invariant 1 / D4). Traefik routes directly to the FDE container's `/29` IP + port; the same port number in two different FDE containers does not conflict on the host. Port uniqueness is therefore **per FDE**: `UNIQUE(fde_id, port) WHERE state <> 'released'`; the old global unique port index and global contiguous-block pool from #246 are **superseded and removed**.
- **Migration of old ports: close everything, let agents re-claim.** All existing `port_allocations` are marked `released`, old preview grants revoked, and old Traefik routes removed; no old allocation is mapped to an application and old ports do not count toward the ≤10 quota. Historical rows are retained for audit; agents (or owners via UI) re-apply for ports through the new claim model. After migration, Traefik definitions are regenerated from the current registry/claims state (active claims only), not from the old fixed per-FDE 10-port pool.
- Each FDE has its own independent port space (safe high range, for example `22000–29999`, no contiguous block requirement). Applications request **one or more ports** at the application level. **Total active ports per FDE ≤ 10 are auto-approved** (`status=active`); requests above the quota enter `status=pending` and require **admin approval or rejection** (approved claims become `active` even if this exceeds 10). Quota check and status transition run in a transaction with a per-FDE lock; active+pending claims reserve the port (partial unique index), rejected/revoked claims release it.
- `application_port_claims` registers ports per application with the expected launch command and a reference to the corresponding `port_allocations` row (`port_allocation_id`). **Registration means reservation**: even if the process is not running, another application/process in the same FDE must not occupy the port. Reservation uniqueness is partial on pending+active claims (`WHERE status IN ('pending','active')`); revoked/rejected history is retained and the port can be reclaimed transactionally.
- **Cross-table consistency**: `port_allocations` is authoritative for FDE/port/hostname/state; the claim's `(fde_id, port)` must match its referenced allocation (`port_allocation_id`) and its `fde_id` must match the application owner. Enforce with composite FK/unique constraints (for example unique `(id, fde_id, port)` on `port_allocations` and claim FK `(port_allocation_id, fde_id, port)`, plus `(application_id, fde_id)` ownership validation) and/or a single transaction that updates claim status, allocation state, and route outbox together; claim/route/allocation must never diverge.
- **Registration channels**: (1) explicit registration by the owner in the FDE application UI (port + `launch_command`); (2) an agent channel via **runner tools** (`port.list` / `port.claim` / `port.revoke`), which call the portal internal API with the per-container run/claim token — **not MCP** (see §11).
- `port_observations` is extended with the listener address to distinguish loopback (`127.0.0.1` / `::1`) from externally reachable listeners.
- `~/.erix/ports.json` and materializer prompts are derived from claims/allocations; the old wording that a whole 10-port block is the only truth is replaced by the per-application claim/port list.
- **Route/URL generation**: each active claim's allocation gets a unique hostname/URL and Traefik route from the platform's per-FDE preview domain scheme; route generation is derived from DB active claims and regenerated after migration/changes. The old fixed 10-preview-port block pool is retired.

### 10.2 Periodic sweep

- This policy **deliberately supersedes** the earlier #246/#361 invariant that the platform only observes ports and performs no container-side port control/reconcile; the supersession must be recorded in the implementation and docs.
- A periodic sweep (agentd-side, for example every 30–60 seconds) samples listeners and compares them against the claim registry. **agentd has no DB access and cannot read the claim table**: the portal delivers the container's active claim set (port + application dir + `launch_command`) in the heartbeat response (refreshed whenever claims change; a missing/stale claim set means warn-only, never kill).
  - **Loopback listeners are excluded**: `127.0.0.1` / `::1` listeners are ignored and never killed (the user may run local services for personal use).
  - Non-loopback listener on a claimed port: legitimate only if the process `cwd` is inside that application's directory and `cmdline` matches `launch_command`; otherwise illegal.
  - Non-loopback listener on an unclaimed port: illegal (wild listener). After migration all old ports are unclaimed/released, so old listeners become illegal until re-claimed (rollout may start warn-only, then enforce).
- **Kill safety gate**: kill is allowed only when the observation is complete and reliable (listener address, process identity including pid + start time, cwd, and cmdline all present and unambiguous). Missing/incomplete observations, sampling failures, or PID-reuse risk ⇒ warn only, never kill.
- Illegal listeners are killed periodically (SIGTERM, grace period, then SIGKILL), skipping PID 1/agentd/platform processes and only handling processes inside that FDE container.
- Enforcement events are audited (port, pid, cwd, cmd, reason, action, time) via `audit_log` or a dedicated event table (open).
- Open: sweep cadence, SIGTERM grace, warn-first vs immediate kill, `launch_command` matching rule, event table vs `audit_log`, exact observation column naming, and whether `port_observations` uniqueness `(container_id, port)` needs to include listener address/process identity.

### 10.3 Observation and access timestamps

- **Last listener observation**: `port_observations.observed_at` (already exists) is refreshed on every agentd heartbeat (default 15s; `/proc` sampling; per-container batch replace). It answers "when was this port last seen listening", not "was it accessed". Caveats: short-lived listeners between heartbeats may be missed; other-UID process details may be missing under Yama/ptrace; stale if heartbeat stops (read-side freshness window).
- **Last preview access**: `port_allocations.last_accessed_at` is updated when Traefik forwardAuth allows a preview HTTP request (the request has already resolved the allocation by hostname; `preview.js` already updates `preview_grants.last_seen_at` on allowed session requests). To avoid a DB write per request, update is **throttled/conditional** (for example only when `last_accessed_at IS NULL OR last_accessed_at < now() - interval '60 seconds'`, or an in-memory throttle flushed periodically). Ticket bootstrap redirects and allowed session requests count; deny and credential-less CORS preflight do not.
- **Coverage boundary**: `last_accessed_at` only captures preview HTTP traffic through Traefik (the platform ingress). Direct container-internal access (`127.0.0.1:<port>` or container IP inside the `/29`) and non-preview traffic are not captured; `preview_grants.last_seen_at` is per grant/session and cleaned by the reaper (the periodic expiry loop), so it is not a substitute for the port-level column.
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
- The **external agent capability API** (`/api/agent/*`: create/continue/query/fetch-history sessions, SSE, caller-provided tools, container-less runs) is a dedicated surface defined in [agent-api.md](agent-api.md); it is not MCP.
- Existing MCP permission model is kept unchanged.
- If external platform-capability calls ever go through `/MCP`, their logs merge into existing `mcp_call_logs`; no separate platform-capability log table.
- Azure repository listing via MCP is deferred and does not affect the overall architecture.

## 12. Legacy directory migration (one-shot guide)

- Provide a **migration guide/HOWTO + script** for the host-machine agent to execute in one maintenance window; **no multi-phase compatibility window, no alias table**.
- One-shot sequence (documented in the guide), with migrations split **expand → backfill → contract** so no constraint is added before its data is backfilled: stop/ensure zero active runs → backup DB + affected directories → **expand phase**: apply additive migrations only (new tables, nullable columns, indexes; no NOT NULL/CHECK/FK/unique on columns that do not have backfilled values yet) → scan `~/projects/` one-level directories and create `applications` rows (`display_name` = old directory name; `kind` = `project` when the scanned directory's repository declares a remote, otherwise `playground` — see §8.5) → **rename legacy directories to new short IDs** → update **all** stored cwd references: `chat_sessions.cwd`, `macro_assignments.cwd`, `port_observations.cwd`, `git_light_snapshots.cwd` (its PK is `(fde_id, cwd)`) and any other stored cwd → backfill session subjects in explicit priority order: (1) macro/review sessions by `origin`/macro-run association -> `macro` (association restricted to macro runs carrying a `child_session_id`, so the macro resolver can derive the workspace); (2) evaluation/review sessions by origin -> `evaluation`; (3) remaining sessions whose cwd maps to a registered application -> `application` + `mode='writable'`; (4) unmappable/hidden/unknown -> `legacy` (read-only/audit, no writable runs); `session_coach` remains attached state and is not a subject → **existing `kind='subagent'` child sessions inherit the mapped subject and `mode` of their `parent_session_id`** (same subject; orphans with no mapped parent → `legacy`) → **contract phase**: add NOT NULL/CHECK/FK/unique constraints (a separate migration, only after the backfill verifies) → **release all existing port allocations**, revoke old preview grants, remove old routes, regenerate Traefik definitions from the current registry/claims → one-time recreate/upgrade existing containers for the stable `projects_ro` mount → verify.
- The guide must include precheck/dry-run report, backup/rollback steps, crash-recovery notes, and verification; script supports idempotence/rollback where practical. Dry-run reports hidden/tool directories, sessions bound to them, non-git directories, ID/name collisions, references beyond `chat_sessions.cwd`, and unmappable sessions with a keep/rollback policy.
- The same scan is also a **user action**: the bookshelf offers "scan the disk and build the bookshelf" (`POST /api/applications/scan`), so a first empty shelf can be populated from the UI instead of waiting for a maintenance window; the script/guide path and the button are the same operation (§8.5).
- The old cwd-only session endpoint and old directory-name links are retired by this migration; existing session IDs remain valid; old cwd deep links are not supported (documented in the guide).
- **Offboarding cleanup**: user deactivation/user-space cleanup must preserve registered application directories; only explicit admin hard delete removes an application directory (see §3.1).

## 13. Delivery slices (proposed)

0. **Slice 0 — prerequisites**: credential unification (issue #1324: `api_tokens.kind` + `container_id` + route whitelist; `api_tokens` has 0 rows today so the semantic change is free) and migration safety (expand → backfill → contract; no constraint before its data). Must land before the slices below.
1. **Design decisions + schema design**: ordered-ID scheme and migration, metadata/icon fields, Git-host verification (both modes), `users.supervisor_id`, service accounts/reviewer role, `projects_ro` mount, port policy, session subject resolver.
2. **DB + migration script/HOWTO**: new ordered-ID tables (`applications`, `application_docs`, `application_doc_revisions`, `application_transitions`, `application_releases`, `application_issues`, `application_port_claims`), `users.supervisor_id`, service-account fields/role, `chat_sessions.subject_type + subject_id + mode`, port observations/access columns; **one-shot migration guide/script**; release all old port allocations and regenerate routes; criteria: clean replay, dry-run/verification/rollback, existing session alignment.
3. **Registry API + session creation**: application create (owner, custom icon, no quota), soft archive/restore, admin hard delete, missing-directory error; session creation by `(subject_type, subject_id, mode)` via resolver; `/api/dirs` is retired and replaced by the registry view `/api/applications` (admin list `/api/admin/fdes/:fdeName/applications`), and the old cwd-only session endpoint is retired in the same one-shot switch with no alias (§8.5); permissions (owner / supervisor via `supervisor_id`); audit.
4. **Bookshelf UI (own shelf)**: FDE user surface grouping by kind, icon with small title caption, detail panel, enter conversation (writable owner), top-left application dropdown removed (the shelf is the only entrance), "scan the disk and build the bookshelf" action for an empty shelf (§8.5); archived hidden.
5. **Transitions/approvals**: transition requests, hardcoded deterministic checks, agent semantic duplicate check hard block + admin override, documentation gate (`idea → project`) + doc issue flow (reviewer opens an issue; owner/owner-agent fixes docs), supervisor approval (`playground → idea`), admin approval (`idea → project`), Git-host binding verification, pending badges (refresh-based; SSE optional), business-surface approval workbench (accessible without container).
6. **Supervisor tabs + `projects_ro`**: `users.supervisor_id` maintenance, own tab + one tab per direct report with badges, stable per-FDE `projects_ro` read-only bind mount across provisioner/fde-proxy/runner boundaries, host-side copy/update/remove of authorized application copies, readonly sessions in supervisor container with supervisor's own LLM; revocation removes copy and cancels active readonly runs; no per-relationship container recreation; criteria: real-machine verification that target is unwritable, files readable, transcript inaccessible, cross-report isolation.
7. **Release flow**: release request + reviewer service account + long-lived reviewer container (§3.5) + commit pinning at request time (remote `source_branch` head via Git host API; branch/clean/pushed preconditions from a fresh container-side scan) + platform precheck (pinned commit exists on the remote branch, repository reachable) + read-only copy staged into `projects_ro` + reviewer content/docs check + doc issue flow + precheck rejection reason + admin approval + auto `release_no` assignment; manual handoff only; no environment management.
8. **Ports**: independent per-FDE port space (drop global unique index), release all old allocations, claim registry UI/API + agent runner tools, route regeneration from active claims, observation listener address, sweep/kill enforcement, audit.
9. **Business dashboard + operations view**: business dashboard (summary counts, grouped cards, search/filter/sort, read-only detail, optional recent approved releases; no rankings) and admin-only operations view (platform health, Gitea/DB/container/agentd/sweep status, per-FDE/owner disk/repo/port/container usage, operational warnings, platform events inbox).
10. **Platform manager agent + events**: platform-side manager service identity (no container) consuming job/event state, reading transcripts/events, nudging container agents, verifying submissions/deliverables, escalating to `platform_events`; admin event inbox with acknowledge/resolve/dismiss; optional email/SSE.
11. **Wrap-up**: `ports.json` / `config.json` / `AGENTS.md` decisions, docs updates (including revising P5 `directory-as-project`, and the doc terminology/filename cleanup of §13.2), e2e and regression.

### 13.1 Permission matrix and acceptance cases

- **Permission matrix**: owner — own applications read/write, create/archive, submit transitions/releases; supervisor — direct reports' authorized applications read-only, approve `playground → idea` for direct reports, open readonly question sessions; admin — platform-wide idea/project overview and approvals (`idea → project`, releases), hard delete, admin console system configuration, manage service accounts; reviewer service account — non-login, reviewer role, claim review/precheck jobs only; public authenticated users — read-only visibility of `idea`/`project`, no write/session; users with no supervisor (including admin by convention) may own applications but cannot submit `playground → idea`; there is no stored root role/flag.
- **Acceptance cases (minimum)**:
  - Owner creates an application with custom icon; icon with small display-name caption renders on the bookshelf; no quantity limit; archive hides it from shelf/public/supervisor/entry while retaining records; admin hard delete removes it with audit.
  - Public `idea`/`project`: non-owner can view details only, cannot modify files or open a writable session; supervisor readonly exception works only for direct reports.
  - `playground` and unregistered directories never appear on the public dashboard or in supervisor tabs; a supervisor can see direct reports' applications including `playground`; unregistered/hidden directories and other reports' applications are never exposed.
  - Cross-supervisor isolation; revoking `supervisor_id` immediately blocks new runs, cancels/stops active readonly runs, and removes the host-side `projects_ro` copy; no container recreation needed.
  - Readonly run: target copy unwritable, files readable, transcript inaccessible; shell/MCP/network side effects and writes to the supervisor's own workspace are not restricted (documented boundary).
  - Migration guide/script one-shot run reports hidden-directory sessions and non-git directories; unmappable items have an explicit policy; rollback/crash recovery verified; old sessions keep IDs and subject backfill is reported; old cwd-only API is retired without an alias/compatibility layer.
  - Old port allocations are all released, old preview grants revoked, old routes removed, Traefik regenerated from current claims; agents re-claim via runner tools; sweep ignores loopback; unknown/incomplete observations never kill; active+pending claim reservation uniqueness allows revoked-port reuse; ≤10 active ports auto-approve and over-quota claims require admin approval/rejection.
  - `observed_at` answers last listener observation; `last_accessed_at` updates only on allowed preview HTTP traffic through forwardAuth (throttled), not internal/direct container traffic.
  - Doc gate: missing/empty/stale-`source_commit` docs on `idea → project` or a release precheck fail with a stored reason and an `application_issues` row shown on the application page; the reviewer never edits docs; the owner (or owner's agent from the prefilled session) fixes docs and resubmits; docs are never silently refreshed in the background; admin approval is required after the gate passes.
  - Release precheck rejects a missing/unpushed pinned commit (or an unreachable repository) with a stored reason; an uncommitted/untracked working tree or an unpushed local `source_branch` fails precheck with a stored reason and an `application_issues` row (commit, clean, push, resubmit); `commit_sha` is the remote `source_branch` head captured at request time and never re-read; only after precheck passes can admin approve; release_no assigned on approval; rejected releases do not consume numbers.
  - After the P5 API switch, the old session endpoint cannot create/mkdir unregistered cwd and cannot bypass the application registry.
  - Gitea unreachable: platform-wide fail-closed, prominent administrator alert, platform work refused until healthy.
  - Business dashboard shows only public idea/project with summary counts, cards, search/filter/sort, read-only detail and optional recent approved releases; no rankings; ops view is admin-only and shows platform health plus per-FDE/owner disk/repo/port/container usage without public rankings; high-level events appear in the admin inbox and stay open until admin acknowledges/resolves/dismisses with audit.

### 13.2 Terminology: directory → application (#1146)

- The unit `~/projects/<name>` is named **application** (Chinese 应用), matching this draft's vocabulary. Literal filesystem "directory" wording stays as-is (tree nodes, path errors, empty directories).
- Landed: phase A (user-visible copy and platform prompt templates, PR #1147) and phase B1 (code identifiers naming the application entity, PR #1279).
- Remaining work lives inside the slices above, not as a separate track:
  - API routes: `/api/dirs` → `/api/applications` and `/api/admin/fdes/:fdeName/dirs` → `/api/admin/fdes/:fdeName/applications`, together with retiring the old cwd-only session endpoint — slice 3.
  - Docs: terminology and filenames (including the P5 `directory-as-project` wording) — slice 11.
- Legacy user-visible wording "project / 项目" (for example the preview ports panel) is an open question in §14.

## 14. Open questions

- Migration backfill for existing users' `supervisor_id`: built-in admin is top-level by convention; other existing users need an assigned supervisor or explicit no-supervisor designation.
- Metadata final field list; custom icon upload storage/validation details; doc issue UI / close policy details.
- Shape/contract of the agent-facing port runner tools (`port.list` / `port.claim` / `port.revoke`) and how they authenticate through the agentd per-container token; this is runner-tool scope, not MCP.
- Business dashboard and operations view layout/metrics details (contents fixed in §4.3/§4.4; no rankings).
- Repository verification API/token details and alert presentation.
- Port sweep cadence, SIGTERM grace, warn-first vs immediate kill, `launch_command` matching rule, event table vs `audit_log`, observation column naming, whether `port_observations` unique index includes listener address/process identity, whether to retire `ports.json`.
- `config.json` retention vs moving endpoint/model config to run-start ticket/env; `agents_md` = project-level `AGENTS.md` files remain (unrelated to platform prompts).
- Daily report / ranking feature: separate issues for data scope, privacy, metrics, UI.
- Migration guide execution timing.
- Visibility of supervisor read-only sessions: supervisor-only for v1; admin visibility of others' sessions requires further design and is not expanded in v1.
- Approval notifications: badges refresh on page load is sufficient for v1; SSE/event push and notification delivery are optional/later.
- Platform manager agent policy details (nudge rate limits, retry/verification thresholds, LLM binding/cost cap, exact tool surface) and admin event email/SSE delivery.
- Precheck/reviewer service account details (container provisioning/capacity) and full configurable checklist-gate integration (checklist-gate draft remains deferred).
- Whether legacy user-visible wording “project / 项目” (for example the preview ports panel's current/unknown project labels) is also renamed to “application” (#1146).

## 15. Explicitly rejected or deferred options

- Test/production environment management, Azure pipeline status, automatic rollback inside this platform (deferred).
- Deep Azure API integration in the core repository (rejected; external bridge/special branch).
- Gitea special protected branch + external bridge service (deferred/outside system; v1 manual handoff only).
- In-platform MCP server for platform capabilities (rejected; registration only).
- MCP tools for `prompt.*`, `preview.*`, `station.apps.*` (rejected).
- Separate `inquiry_sessions` / `inquiry_turns` framework (rejected; unified sessions).
- Separate aggregate "team tab" (rejected; own tab + one tab per direct report).
- Hard-blocking on Azure/external repository matches (rejected; advisory only).
