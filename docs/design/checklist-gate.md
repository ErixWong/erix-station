# Checklist Gates and Automated Review (Design Draft)

> English (authoritative) · [简体中文](checklist-gate.zh.md)

> Status: **separate design draft, deferred** — to be considered after the current application-shelf/lifecycle changes land. Related umbrella: #1244. No implementation commitment yet.
> This document captures the checklist-library / scenario-binding / agent-evaluation idea and the open question of where a checker agent runs.

## 1. Scope

- A reusable **checklist library**: scenarios / checklists / versioned items, like CI gates.
- **Scenario bindings**: attach checklists to state transitions (for example `playground_to_idea`, `idea_to_project`, `release_approval`).
- **Evaluation runs**: each submission creates an evaluation snapshot with per-item results and evidence.
- **Scoring and evidence (no auto-approval)**: a checker agent answers checklist questions and records verdicts/scores/evidence; every transition/release decision is made by a human approver (admin for releases, including test revisions).
- Explicitly out of scope for now: implementation details of the current application registry/shelf work.

## 2. Model

### 2.1 Library, bindings, and run-time tables

- Definition side (**master-detail**): `checklists` (header: `name`, `version`, `scope` = `transition` | `release`, `applies_to` = transition key or `release`, `status` = `draft` | `active` | `retired`) and `checklist_lines` (items: `line_key` stable key, `order_no`, `title`, `prompt`, `check_type` = `mechanical` | `agent` | `human`, `mechanical_check_key`, `blocking`, `route` = `return_to_user` | `to_approver`). Published versions are immutable — a new version is a new `checklists` row with its own lines; one scenario (`scope` + `applies_to`) may bind several checklists.
- Run-time side (**master-detail**): `checklist_evaluations` (header: `checklist_id` + `checklist_version` snapshot, `subject_type` = `transition` | `release`, `subject_id`, `application_id`, `commit_sha`, `run_id`, `session_id`, status, timestamps) and `checklist_results` (detail: one row per `line_key` with verdict/score/reason/evidence; append-only; `UNIQUE(evaluation_id, line_key)`). Submission snapshots the checklist version; later library edits never rewrite old evaluations.
- Transition keys live in code (the state machine owns them; admins cannot invent transition keys).

### 2.2 Check types

- **Mechanical**: platform-side deterministic functions registered in code (`check_key` → function), selected by checklist items; e.g. directory/git/repo verification, pending-transition check, commit-on-main check, Gitea reachability (fail-closed). **Semantic duplicate checking is not mechanical** — it is an agent item (application-shelf §8.3), never keyword/string matching.
- **Agent**: a question/prompt with an expected result schema (verdict + reason + evidence); executed by a platform-side checker agent, not by the applicant's own container agent. Includes the semantic duplicate check.
- **Human**: confirmation by an approver in the business-surface approval UI; approvers cannot approve their own submission.

### 2.3 Scoring and human decision (no auto-approval)

- Mechanical checks are hard gates where configured; agent items produce structured verdicts/scores with evidence; human items require explicit confirmation.
- **There is no auto-approval**: scores are evidence only; every transition and every release (including test revisions) is decided by a human approver — `playground → idea` by the direct supervisor, `idea → project` and releases by an admin.
- **Routing after an evaluation completes**: per-line `blocking` and `route` decide where the result goes — any `blocking` line that fails (with `route = return_to_user`) sets the evaluation to `blocked`, returns the subject to the owner (`precheck_failed` for a release; the transition is returned/rejected), and opens one `application_issues` row per failing line (reason + evidence + `evaluation_id` + `line_key`; owner or owner-agent fixes it and resubmits); when no `blocking` line fails the evaluation becomes `to_approval`, the subject moves to the approver queue, and `to_approver` results (including advisory failures) are presented on the approver's decision screen. `error`/`timeout`/`cancelled` fall back to human review. Scores are evidence only; the approver still decides and writes a reason.
- Uncertain/error/failed items fall back to human review, never auto-pass.
- Agent output is evidence/recommendation, not trusted code; guard against prompt injection from applicant-controlled files; overrides require reason + audit.
- Every evaluation, score, override, and binding/version change goes to `audit_log`.

## 3. Where does the checker agent run? (decided: Option C, long-lived + strictly serial)

When a transition/release needs "answering the checklist", it needs an execution environment (tools, repo access, LLM, maybe running tests). Candidates considered:

### Option A — inside the target FDE container

- Pros: the exact project environment/dependencies are already there; no new container type.
- Cons: the applicant controls the container, repo, and environment; prompt injection/tampering risk; the checker would share the applicant's secrets/workspace; not an independent reviewer.

### Option B — ephemeral isolated checker container per evaluation (not chosen for v1)

- Fresh container per evaluation (or a small pool of reusable workers), separate from the applicant's FDE.
- Clone the exact commit/ref from the Git host (read-only) into a clean workdir; run mechanical checks and the checker agent there.
- Own LLM binding/token and runner-tool grants needed by the review; resource/time limits; no applicant secrets; logs/evidence/artifacts stored; container removed after evaluation.
- Cons: needs a generic checker image/toolchain or project-declared setup steps; startup/cost; dependency reproducibility; network path to Git host/LLM; `idea → project` repositories may not be pushed to a Git host yet so cloning is not always possible. Not chosen: the platform stages a read-only copy into `projects_ro` instead (§3.3).

### Option C — dedicated "digital employee" workstation (reviewer FDE)

- A persistent non-human account with its own FDE container/workspace, LLM binding, and runner-tool/MCP grants; runs evaluation jobs for a team/region.
- Pros: persistent toolchain/cache, stable identity, can be given a "workstation" like an FDE user; handles many evaluations.
- Cons: one more FDE/seat; isolation between evaluations must be enforced (per-evaluation workdir/container, cleanup); scaling/queueing; its credentials/privileges must be scoped.
- v1 decision (application-shelf §3.5): dedicated non-login reviewer service account + `reviewer` role + **one long-lived dedicated FDE container**, evaluations run **strictly serially**; the platform stages a per-evaluation read-only copy into that container's stable `projects_ro` mount (§3.3) — no container recreation and no per-evaluation mount changes. Future checklist-gate may add a pool/more roles; open: future scaling/pool shape and whether a full FDE workstation or lightweight checker worker is needed.

**Admin-container variant**: running the checker inside an admin's FDE container is technically possible only when that admin account has a workspace (`fde_name` + container). The built-in bootstrap admin has no `fde_name`/container, and an admin account may be a human's personal workspace. Recommendation: use a **dedicated reviewer account/container owned by admin** (digital-employee style) rather than a personal admin container; if an admin container is used, dedicate it to review jobs and do not mix human work/secrets.

### Option D — portal-side headless worker (no project container)

- Good for deterministic/mechanical checks only; cannot faithfully run project builds/tests or use project runtime; not sufficient for agent checklist evaluation alone.

### 3.1 Job intake hook (no inbound channel)

- FDE containers publish no ports and have no inbound control channel; all platform interaction is outbound. The existing hook is **the run queue + agentd long-poll claim**: `agentd` claims work via `/api/internal/claim` (long-poll hold + DB NOTIFY wake-up), and the portal writes `run_queue` rows in a transaction.
- **Reviewer identity**: v1 uses a non-login **service account** with a dedicated `reviewer` role + dedicated FDE container (application-shelf §3.5), not a human admin container. The platform itself is the caller: the portal dispatches durable jobs; the reviewer container's agentd claims them and runs the platform reviewer agent (system prompt + runner tools). There is no human chat UI; humans only see job/evaluation status/audit.
- Proposed flow: on transition/release submission, the portal pins the commit SHA (see §3.3) and creates a `checklist_evaluation` (`pending`) and enqueues a review run for the reviewer service account (extend the run ticket with `evaluation_id`, checklist version snapshot, application/commit context); reviewer `agentd` claims it through the existing claim loop, runs the worker, and submits results (`evaluation.submit`); the portal then computes the routing outcome (`blocked` + `application_issues` rows, or `to_approval` for the approver) — scoring is evidence only, approval stays a human decision.
- No new inbound webhook/hook is required. Reuse lease/attempts/retry/timeout semantics; if the reviewer container is stopped or busy, jobs stay queued; reconcile/provision the reviewer container like an FDE workstation.
- Alternative: a portal-side event/notification only wakes the reviewer; the actual task must still be a durable queued row (DB is the source of truth), not an in-memory push.

### 3.2 Tool set for the reviewer

- Built-in runner tools: file read/write and shell — **the staged copy is read-only**; writes and shell run only inside the reviewer's writable workspace `~/review/<evaluationId>`. The copy is prepared by the portal per §3.3, not cloned from the Git host by the reviewer. **The reviewer does not run `git` commands against the copy** (the applicant's `.git/config` can carry `core.fsmonitor` — user-controlled code; the copy excludes `.git` anyway; git facts come from the platform side: git-light snapshot + Git host API).
- Platform capabilities are **runner tools calling the portal internal API with the agentd per-container token**, not MCP:
  - `checklist.get` / evaluation context (questions, version, schema) — injected into the run ticket to avoid a round trip;
  - `application.get` (application metadata, repo binding, commit SHA) — injected into the run ticket;
  - `repo.verify` / Git-host read checks (repository/commit-on-main verification);
  - `evaluation.submit` (write item results/score/evidence) — the only write capability on the evaluation;
  - `issue.create` — open an `application_issues` row for the owner (displayed on the application page; the owner or the owner's container agent fixes it in a new session); server derives `application_id` from the evaluation context; idempotent per `(evaluation_id, line_key)`. The reviewer **does not write docs**; docs stay owner-owned (`docs.get/docs.update` belongs to the owner/owner-agent);
  - no admin-console APIs, no host secrets, no access to the applicant's FDE filesystem or injected secrets (snapshot only contains the staged directory copy; committed repo secrets are untrusted evidence).
- No in-platform MCP server is used; `/MCP` remains for external clients only (see application-shelf §11).

### 3.3 Snapshot staging and the `projects_ro` read-only mount

- **Pin the commit at request time**: when a transition/release request is received the platform pins an **exact commit SHA** and never re-reads it afterwards. For `release` / `project` scope the SHA is the **remote `source_branch` (default `main`) head** read through the Git host read-only API (fail-closed when unreachable); for `idea → project` it is the **local HEAD** reported by a fresh container-side scan fact (git-light `facts.repos[]` `head_sha`) — `idea` repositories may not be pushed to a Git host yet. The portal runs **no git command on the host** (D9: portal zero git operations); the only `.git` file read anywhere is `.git/config` as plain text for the Git-host binding check (application-shelf §8.4) — it is never executed.
- **Preconditions** (checked at request time from the fresh container-side scan fact, not from a host git probe): current branch = `source_branch`; **working tree clean** (no uncommitted modifications and no untracked files); for `release` / `project` scope also **pushed** (local `source_branch` == remote `source_branch`). Any precondition failing ⇒ the request is refused / precheck fails with a stored reason and an `application_issues` row is opened for the owner (commit / clean / push, then resubmit); no guessing. If a directory has no `.git` (legacy/broken), the evaluation fails with a stored reason and the reviewer opens an `application_issues` row.
- **Platform stages a read-only copy, not the reviewer agent**: the portal copies the application directory on the host to `<userSpaceRoot>/<reviewerFde>/projects_ro/<evaluationId>/` (temp-dir + rename; reject symlink/path escapes via realpath checks) with an explicit exclusion list: `node_modules`, `.git`, `dist`/`build`, `.venv`, cache directories (use `cp --reflink=auto` where the filesystem supports it). Because the working tree must be clean and (for release/project) pushed, the copy content equals the pinned commit content — there is no uncommitted-file annotation. Committed secrets in the repository are part of the review target (untrusted evidence, never injected into the reviewer environment).
- **Long-lived reviewer container, strictly serial**: one dedicated reviewer container carries the stable `projects_ro` read-only bind mount (host `<userSpaceRoot>/<reviewerFde>/projects_ro` → container `/run/erix/projects_ro` `:ro`; application-shelf §5.2). Because the whole `projects_ro` tree is visible inside the container, evaluations run **strictly serially** in that container: only one `<evaluationId>` subdirectory exists at a time, it is removed when the evaluation reaches a terminal state, and a **sweeper** (a portal-side periodic cleanup loop: a timer-driven, idempotent scan of DB/disk that removes orphaned leftovers and expired state) removes orphaned directories after crashes. A per-evaluation ephemeral container is **not** used; concurrent evaluations on the same container are rejected (they would expose each other's subdirectories).
- **Writable workspace and run cwd**: the reviewer has a writable workspace `~/review/<evaluationId>` (single review-workspace root; extend the session/run-ticket cwd whitelist for it and the `projects_ro` read-only path so the reviewer does not need a fake application registration). The file jail root is that workspace; shell runs inside it; the staged copy is never writable. Evidence/results must be submitted to the platform (DB/artifacts), not left only in the workspace. Because the container is long-lived, per-evaluation state is cleaned after each evaluation: the staged copy, `~/review/<evaluationId>`, and any per-evaluation temp/home scratch; each evaluation gets a new session (no cross-evaluation session reuse).
- **Cleanup**: after the evaluation reaches a terminal state (submitted or failed), the platform removes `<projects_ro>/<evaluationId>` and the review workspace; a sweeper (same periodic cleanup loop) cleans orphaned directories after crashes. Keep the submitted results/evidence in the platform store according to retention policy.
- **Isolation and secrets boundary**: the reviewer container must not mount the applicant's FDE filesystem or platform/owner secrets; only the per-evaluation staged copy is exposed read-only. The copy directory must be created with safe ownership/permissions and reject symlink/path escapes. No applicant `.env`/keys are injected; committed secrets in the repository are part of the review target and must be treated as untrusted evidence, not injected into the reviewer environment.

### 3.4 Timeout, liveness, and the platform manager agent

- **Authoritative watchdog (a deterministic timer-driven checker, not an LLM)**: a portal sweeper loop (a timer-driven periodic scan, same pattern as the existing reconcilers/reapers; e.g. every 15–30s) owns evaluation deadlines and liveness. It does not depend on a master agent being available.
- Evaluation state fields: `status` (`pending` | `queued` | `running` | `blocked` | `to_approval` | `error` | `timeout` | `cancelled`), `run_id`, `attempts`, `deadline_at`, `started_at`, `submitted_at`, `last_progress_at` (optional). Submission (`evaluation.submit`) and the sweeper race safely through row locks/CAS: a late submit after timeout is rejected and audited; a successful submit is idempotent.
- Sweeper checks:
  - no submit and `deadline_at` passed → cancel the active run if any, mark `timeout`; retry up to max attempts, otherwise fall back to human review;
  - run reached a terminal state without `evaluation.submit` → `error` with reason `no_submission` (never auto-pass);
  - container/agent liveness: `containers.last_heartbeat` freshness (agentd heartbeat, default 15s; existing rule of missed heartbeats) and `run_queue.lease_until`/lease reaper (the periodic loop that releases overdue run_queue leases; existing expired-lease handling) → agent dead ⇒ mark run failed, release/requeue, cleanup workspace;
  - review deadlines are separate from the existing agentd worker watchdog (a timer-driven liveness check that fails a worker with no IPC for 300s) and run-queue lease; long review runs need periodic IPC/shell liveness and a configured review timeout.
- **Platform manager agent ("chief steward")**: a platform-side service identity with no FDE container (application-shelf §3.5/§3.6) consumes job/event state, reads the evaluation, run status, session transcript/events, container heartbeat, and partial artifacts, nudges the container agent (append user turn/follow-up run), verifies whether a submission/deliverable exists and is complete, asks for fixes, and escalates unresolved/stalled/no-submission cases by creating/updating high-level `platform_events` for the admin inbox. It does not replace the deterministic watchdog, cannot approve directly, cannot bypass gates, cannot modify repo files, and must be bounded (rate limits/timeout/cost). If the manager agent is unavailable, the deterministic watchdog still emits events and escalates to admins.
- **Reading agent sessions**: reviewer session/transcript/run events are persisted in the portal DB via the existing internal API (`chat_sessions` / `messages` / `run_events` / transcript store), not only inside the container. Reviewer runs use `chat_sessions.subject_type='evaluation'`, `subject_id=<evaluationId>` (see application-shelf §5.3). The platform/manager can read them through DB or read-only internal tools (`evaluation.get`, `run.get`, `session.transcript.read`, `run_events.list`); no exec into the container is required. If the container is dead, persisted partial transcript/events remain; unflushed in-flight output may be lost, and the host-side `projects_ro` snapshot remains available for inspection.

### Environment requirements (any option)

- Exact commit SHA/ref snapshot; read-only source snapshot (no portal git clone/checkout).
- Toolchain to run the project's checks/tests (generic image vs project-declared setup).
- Git-host access (fail-closed when unreachable), LLM binding, reviewer runner-tool permissions needed by the checklist (no MCP server).
- No applicant FDE filesystem/secrets injected (snapshot only contains pinned commit tree or filtered copy; committed repo secrets are untrusted review evidence); resource/time limits; timeout/retry; artifact/evidence retention; cleanup.
- Reproducible result per commit/checklist version; audit of environment id/container/run.

## 4. Data model sketch (future)

- All new tables use the ordered-ID generator `newId(prefix)` (not UUID; do not reuse the random-hex `notifications.newId()`); register prefixes: `ckl` checklists, `cln` checklist_lines, `evl` checklist_evaluations, `clr` checklist_results (plus `ais` application_issues, registered in application-shelf §3.2); use the exported DDL pattern/CHECK on every new ID column and add numbered migrations (baseline `schema.sql` stays frozen).
- `checklists` (`id`, `name`, `version`, `scope`, `applies_to`, `status`, `created_by/at`, `updated_by/at`; `UNIQUE(scope, applies_to, version)`)
- `checklist_lines` (`id`, `checklist_id`, `line_key`, `order_no`, `title`, `prompt`, `check_type`, `mechanical_check_key`, `blocking`, `route`, `created_at`, `updated_at`; `UNIQUE(checklist_id, line_key)`)
- `checklist_evaluations` (`id`, `checklist_id`, `checklist_version`, `subject_type`, `subject_id`, `application_id`, `commit_sha`, `run_id`, `session_id`, `status`, `started_at`, `finished_at`, `created_at`; one current evaluation per subject; approval workbench queries the latest evaluation by `(subject_type, subject_id)` — no checklist columns are added to `application_transitions` / `application_releases`)
- `checklist_results` (`id`, `evaluation_id`, `line_id`, `line_key`, `verdict`, `score`, `reason`, `evidence` jsonb, `created_at`; append-only; `UNIQUE(evaluation_id, line_key)`)
- Reviewer-created issues are rows in `application_issues` (application-shelf §3.2; ordered-ID prefix `ais`), displayed on the application page; fields include `evaluation_id`, `line_key`, `severity` (`blocking` | `advisory`) and partial `UNIQUE(evaluation_id, line_key)` for retry idempotency. Issue close policy: auto-close when a newer evaluation passes the same `line_key`, or manual close with a note by owner/admin.

## 5. Defaults and open questions

**Defaults for v1** (values live in `runtime_settings` where applicable; changeable without redesign):

- **Timeouts / retries / liveness**: reuse the existing `run_queue` lease/attempts/reaper; review runs use `max_attempts = 2`; per-evaluation deadline default 15 minutes; portal sweeper cadence 30 s; no separate liveness watchdog — rely on the existing agentd heartbeat and lease expiry; a late `evaluation.submit` after timeout is rejected and audited; retries only for infrastructure failures (dead agent / lease expiry / timeout), never for an already-submitted result; attempts exhausted ⇒ `error` (reason `no_submission` / `timeout`) and fall back to human review, never auto-pass.
- **Manager agent policy**: read-only tools plus a `nudge` capability (`appendHostNoticeTurn` with `dedupKey`); max 2 nudges per evaluation/run with ≥10 minutes between them; beyond that or 2× deadline ⇒ escalate to `platform_events` for admins; cannot approve or modify repo files.
- **Copy cleanup / retention**: remove `<projects_ro>/<evaluationId>` and `~/review/<evaluationId>` immediately at terminal state; a sweeper (the portal-side periodic cleanup loop) runs every 5 minutes and removes orphaned directories older than 1 hour; the exclusion list is a code constant (`node_modules`, `.git`, `dist`/`build`, `.venv`, caches); submitted evidence lives in `checklist_results.evidence`; review sessions/transcripts follow the existing session retention.
- **Reviewer service account**: one `reviewer` service account (`account_type='service'`) + one container + platform-paid LLM binding + `reviewer` role; not login-capable, not selectable as supervisor/approver.
- **Runner-tool contract / auth**: all through the existing internal API + agentd per-container token; `evaluation.submit` is the only result-write capability; `issue.create` derives `application_id` server-side and is idempotent per `(evaluation_id, line_key)`; `checklist.get` / `application.get` context is injected into the run ticket (no round trip); `repo.verify` is a read-only Git-host check; no MCP.
- **Review job schema**: extend the existing `run_queue` ticket (no separate job table) — the ticket carries `evaluation_id`, `checklist_id/version`, `application_id`, `commit_sha`, `subject_type/subject_id`; evaluation state lives in `checklist_evaluations`; lease/attempts/reaper are reused.
- **Toolchain / dependencies**: v1 uses the standard FDE image; the reviewer reads code/docs and runs platform mechanical checks; it does not run project builds/tests (project-declared setup/check commands are a later addition).
- **Issue creation policy**: a failing `blocking` / `return_to_user` line opens one `application_issues` row per line; `to_approver` failures are reported in `checklist_results` only (the approver sees them; no issue); environment problems (missing `.git`, missing docs) also open an issue. Results always go to `checklist_results`; issues are the owner-facing follow-up surface.
- **Checklist authoring**: v1 in the admin console (admin-only page/API); transition keys remain code-owned; no business-surface authoring.
- **`idea → project` local-HEAD pin vs Git-host binding**: the pinned commit is the local HEAD from the fresh container-side scan; the binding check (application-shelf §8.4) still reads `remote.origin.url` from `.git/config` as **plain text** (no git command is executed); branch-pushed is required only for release/project scope, not for the `idea → project` gate.

**Still open**:

- If checklist-gate later scales to a pool: worker pool shape, credentials/quota ownership, and audit.
- Agent prompt-injection/tampering defenses; how to separate trusted mechanical checks from untrusted repo content.
- Cost/queue/timeouts/retries; evidence retention duration; audit and UI for evaluation progress/results/overrides.
- How this interacts with the current `application_transitions` / `application_releases` tables (evaluation links; no checklist columns in v1 tables).
- Admin event email/SSE delivery.

## 6. Deferred

- Implementation, DDL, UI, and execution environment are deferred until the current application-shelf/lifecycle work is complete.
