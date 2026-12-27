# Checklist Gates and Automated Review (Design Draft)

> English (authoritative) · [简体中文](checklist-gate.zh.md)

> Status: **separate design draft, deferred** — to be considered after the current application-shelf/lifecycle changes land. Related umbrella: #1244. No implementation commitment yet.
> This document captures the checklist-library / scenario-binding / agent-evaluation idea and the open question of where a checker agent runs.

## 1. Scope

- A reusable **checklist library**: scenarios / checklists / versioned items, like CI gates.
- **Scenario bindings**: attach checklists to state transitions (for example `playground_to_idea`, `idea_to_project`, `release_approval`, future `release_to_test`).
- **Evaluation runs**: each submission creates an evaluation snapshot with per-item results and evidence.
- **Scoring and auto-approval**: a checker agent can answer checklist questions, score the result, and (for configured transitions) auto-approve.
- Explicitly out of scope for now: implementation details of the current application registry/shelf work.

## 2. Model

### 2.1 Library and bindings

- Transition keys live in code (the state machine owns them; admins cannot invent transition keys).
- `checklists` / `checklist_versions` / `checklist_items`: reusable definitions; published versions are immutable; each item is `mechanical`, `agent`, or `human`.
- `checklist_bindings`: `transition_key` → checklist version, with `blocking` / `order` / `enabled`; one transition may bind multiple checklists (common + scenario-specific).
- Binding points to a **specific published version** (recommended for reproducible gates); publishing a new version does not silently change an existing binding.
- Submission snapshots the bound checklist versions into the evaluation; later library edits do not rewrite old evaluations.

### 2.2 Check types

- **Mechanical**: platform-side deterministic functions registered in code (`check_key` → function), selected by checklist items; e.g. directory/git/repo verification, pending-transition check, duplicate check, commit-on-main check, Gitea reachability (fail-closed).
- **Agent**: a question/prompt with an expected result schema (verdict + reason + evidence); executed by a platform-side checker agent, not by the applicant's own container agent.
- **Human**: confirmation by an approver in the business-surface approval UI; approvers cannot approve their own submission.

### 2.3 Scoring and auto-approval

- Mechanical checks are hard gates where configured; agent items produce structured verdicts/scores with evidence; human items require explicit confirmation.
- An aggregate score/threshold can drive **auto-approval** for configured transitions (for example `idea_to_project` or release to test); uncertain/error/failed items must fall back to human review, never auto-pass.
- Agent output is evidence/recommendation, not trusted code; guard against prompt injection from applicant-controlled files; overrides require reason + audit.
- Every evaluation, score, auto-approval, override, and binding/version change goes to `audit_log`.

## 3. Where does the checker agent run? (key open question)

When a transition/release needs "answering the checklist", it needs an execution environment (tools, repo access, LLM/MCP, maybe running tests). Candidates:

### Option A — inside the target FDE container

- Pros: the exact project environment/dependencies are already there; no new container type.
- Cons: the applicant controls the container, repo, and environment; prompt injection/tampering risk; the checker would share the applicant's secrets/workspace; not an independent reviewer; weak basis for auto-approval.

### Option B — ephemeral isolated checker container per evaluation (candidate for future checklist scaling)

- Fresh container per evaluation (or a small pool of reusable workers), separate from the applicant's FDE.
- Clone the exact commit/ref from the Git host (read-only) into a clean workdir; run mechanical checks and the checker agent there.
- Own LLM binding/token and runner-tool/MCP grants needed by the review; resource/time limits; no applicant secrets; logs/evidence/artifacts stored; container removed after evaluation.
- Cons: needs a generic checker image/toolchain or project-declared setup steps; startup/cost; dependency reproducibility; network path to Git host/LLM/MCP.

### Option C — dedicated "digital employee" workstation (reviewer FDE)

- A persistent non-human account with its own FDE container/workspace, LLM binding, and runner-tool/MCP grants; runs evaluation jobs for a team/region.
- Pros: persistent toolchain/cache, stable identity, can be given a "workstation" like an FDE user; handles many evaluations.
- Cons: one more FDE/seat; isolation between evaluations must be enforced (per-evaluation workdir/container, cleanup); scaling/queueing; its credentials/privileges must be scoped.
- v1 decision (application-shelf §3.5): dedicated non-login reviewer service account + `reviewer` role + dedicated FDE container; future checklist-gate may add a pool/more roles. Open: future scaling/pool shape and whether a full FDE workstation or lightweight checker worker is needed.

**Admin-container variant**: running the checker inside an admin's FDE container is technically possible only when that admin account has a workspace (`fde_name` + container). The built-in bootstrap admin has no `fde_name`/container, and an admin account may be a human's personal workspace. Recommendation: use a **dedicated reviewer account/container owned by admin** (digital-employee style) rather than a personal admin container; if an admin container is used, dedicate it to review jobs and do not mix human work/secrets.

### Option D — portal-side headless worker (no project container)

- Good for deterministic/mechanical checks only; cannot faithfully run project builds/tests or use project runtime; not sufficient for agent checklist evaluation alone.

### 3.1 Job intake hook (no inbound channel)

- FDE containers publish no ports and have no inbound control channel; all platform interaction is outbound. The existing hook is **the run queue + agentd long-poll claim**: `agentd` claims work via `/api/internal/claim` (long-poll hold + DB NOTIFY wake-up), and the portal writes `run_queue` rows in a transaction.
- **Reviewer identity**: v1 uses a non-login **service account** with a dedicated `reviewer` role + dedicated FDE container (application-shelf §3.5), not a human admin container. The platform itself is the caller: the portal dispatches durable jobs; the reviewer container's agentd claims them and runs the platform reviewer agent (system prompt + runner tools). There is no human chat UI; humans only see job/evaluation status/audit.
- Proposed flow: on transition/release submission, portal creates a `checklist_evaluation` (`pending`) and enqueues a review run for the reviewer service account (extend the run ticket with `evaluation_id`, checklist version snapshot, application/commit context); reviewer `agentd` claims it through the existing claim loop, runs the worker, and submits results; portal updates the evaluation and performs scoring/auto-approval.
- No new inbound webhook/hook is required. Reuse lease/attempts/retry/timeout semantics; if the reviewer container is stopped or busy, jobs stay queued; reconcile/provision the reviewer container like an FDE workstation.
- Alternative: a portal-side event/notification only wakes the reviewer; the actual task must still be a durable queued row (DB is the source of truth), not an in-memory push.

### 3.2 Tool set for the reviewer

- Built-in runner tools: file read/write, shell, git (operate on the writable copy of the platform-staged snapshot; the snapshot is prepared by the portal per §3.3, not cloned from the Git host by the reviewer).
- Platform capabilities are **runner tools calling the portal internal API with the agentd per-container token**, not MCP:
  - `checklist.get` / evaluation context (questions, version, schema) — injected into the run ticket to avoid a round trip;
  - `application.get` (application metadata, repo binding, commit SHA) — injected into the run ticket;
  - `repo.verify` / Git-host read checks (repository/commit-on-main verification);
  - `evaluation.submit` (write item results/score/evidence) — the only write capability needed;
  - no admin-console APIs, no host secrets, no access to the applicant's FDE filesystem or injected secrets (snapshot only contains the pinned commit tree/filtered copy; committed repo secrets are untrusted evidence).
- No in-platform MCP server is used; `/MCP` remains for external clients only (see application-shelf §11).

### 3.3 Snapshot staging and the `projects_ro` read-only mount

- **Platform prepares the snapshot, not the reviewer agent**, **without portal git operations** (D9: portal performs zero git writes, including clone/checkout-on-behalf): at evaluation submission the portal stages a **copy of the application directory** (the whole working tree) on the host under the reviewer account's `projects_ro`, for example `<userSpaceRoot>/<reviewerFde>/projects_ro/<evaluationId>/`, with an explicit exclusion policy (no git command; skip sensitive files such as `.env*`, `*.pem`, `*.key`, credential directories) under a no-active-run precondition. The release/evaluation pins an **exact commit SHA** separately (supplied by the requester, or read as a file from the snapshot's `.git` refs; never re-pulled from a moving branch); **working-tree cleanliness is not checked** — uncommitted files in the staged copy are not part of the release (annotated in the report, not blocking). For Git-host-backed applications the pinned commit is verified through the Git host's read-only API (`ls-remote` / API; fail-closed if unreachable), not `git clone/checkout` in the portal.
- **Stable `projects_ro` mount**: every FDE container (including reviewer/admin containers) has the same stable read-only bind mount: host `<userSpaceRoot>/<fdeName>/projects_ro` → container `/run/erix/projects_ro` (`:ro`), created at container creation like the existing `platform/git`/`platform/skills` mounts. The host directory is platform-managed (root/platform-owned permissions); the portal (host side) creates/removes per-evaluation subdirectories inside it without recreating the container; the container only sees them read-only. This replaces the earlier `other_projects` name and requires extending the JAIL_MOUNTS single source, provisioner, and fde-proxy allowlist; deploy the proxy image first. Existing containers need a one-time recreate to add the mount.
- **Writable workspace**: the container has its own writable `/tmp`; the reviewer copies the read-only snapshot into a per-evaluation writable directory (for example `/tmp/erix-review/<evaluationId>/`) before running scripts/tests/builds. Do not mount `projects_ro` writable. Evidence/results must be submitted to the platform (DB/artifacts), not left only in `/tmp`.
- **Run cwd**: the runner currently accepts only `~/projects/<name>` as run cwd; extend the session/run-ticket cwd whitelist for the review workspace root (for example `~/review/<evaluationId>` or a review-workspace mount) and the `projects_ro` read-only path so the reviewer does not need a fake application registration. The file jail root is that writable workspace; shell runs inside it.
- **Cleanup**: after the evaluation reaches a terminal state (submitted or failed), the platform removes the host staging directory `<projects_ro>/<evaluationId>` and the container workspace (or destroys the ephemeral container); a sweeper cleans orphaned directories after crashes. Keep the submitted results/evidence in the platform store according to retention policy.
- **Isolation and secrets boundary**: the reviewer container must not mount the applicant's FDE filesystem or platform/owner secrets; only the per-evaluation snapshot is exposed read-only. The snapshot directory must be created with safe ownership/permissions and reject symlink/path escapes. The snapshot contains the staged directory copy with the exclusion policy (sensitive files excluded); committed secrets in the repository are part of the review target and must be treated as untrusted evidence, not injected into the reviewer environment. No applicant `.env`/keys are injected; if the snapshot cannot be made secret-free, this boundary is explicit rather than silently assumed.

### 3.4 Timeout, liveness, and the platform manager agent

- **Authoritative watchdog is deterministic, not an LLM**: a portal sweeper loop (same pattern as existing reconcilers/reapers, e.g. every 15–30s) owns evaluation deadlines and liveness. It does not depend on a master agent being available.
- Evaluation state fields: `status` (`pending` | `queued` | `running` | `submitted` | `failed` | `timeout` | `cancelled`), `run_id`, `attempts`, `deadline_at`, `started_at`, `submitted_at`, `last_progress_at` (optional). Submission (`evaluation.submit`) and the sweeper race safely through row locks/CAS: a late submit after timeout is rejected and audited; a successful submit is idempotent.
- Sweeper checks:
  - no submit and `deadline_at` passed → cancel the active run if any, mark `timeout`; retry up to max attempts, otherwise fall back to human review;
  - run reached a terminal state without `evaluation.submit` → `failed`/`incomplete` (never auto-pass);
  - container/agent liveness: `containers.last_heartbeat` freshness (agentd heartbeat, default 15s; existing rule of missed heartbeats) and `run_queue.lease_until`/lease reaper (existing expired-lease handling) → agent dead ⇒ mark run failed, release/requeue, cleanup workspace;
  - review deadlines are separate from the existing agentd worker watchdog (default 300s without IPC) and run-queue lease; long review runs need periodic IPC/shell liveness and a configured review timeout.
- **Platform manager agent ("chief steward")**: a platform-side service identity with no FDE container (application-shelf §3.5/§3.6) consumes job/event state, reads the evaluation, run status, session transcript/events, container heartbeat, and partial artifacts, nudges the container agent (append user turn/follow-up run), verifies whether a submission/deliverable exists and is complete, asks for fixes, and escalates unresolved/stalled/no-submission cases by creating/updating high-level `platform_events` for the admin inbox. It does not replace the deterministic watchdog, cannot approve directly, cannot bypass gates, cannot modify repo files, and must be bounded (rate limits/timeout/cost). If the manager agent is unavailable, the deterministic watchdog still emits events and escalates to admins.
- **Reading agent sessions**: reviewer session/transcript/run events are persisted in the portal DB via the existing internal API (`chat_sessions` / `messages` / `run_events` / transcript store), not only inside the container. Reviewer runs use `chat_sessions.subject_type='evaluation'`, `subject_id=<evaluationId>` (see application-shelf §5.3). The platform/manager can read them through DB or read-only internal tools (`evaluation.get`, `run.get`, `session.transcript.read`, `run_events.list`); no exec into the container is required. If the container is dead, persisted partial transcript/events remain; unflushed in-flight output may be lost, and the host-side `projects_ro` snapshot remains available for inspection.

### Environment requirements (any option)

- Exact commit SHA/ref snapshot; read-only source snapshot (no portal git clone/checkout).
- Toolchain to run the project's checks/tests (generic image vs project-declared setup).
- Git-host access (fail-closed when unreachable), LLM binding, reviewer runner-tool permissions needed by the checklist (no MCP server).
- No applicant FDE filesystem/secrets injected (snapshot only contains pinned commit tree or filtered copy; committed repo secrets are untrusted review evidence); resource/time limits; timeout/retry; artifact/evidence retention; cleanup.
- Reproducible result per commit/checklist version; audit of environment id/container/run.

## 4. Data model sketch (future)

- All new tables use the ordered-ID generator `newId(prefix)` (not UUID; do not reuse the random-hex `notifications.newId()`); register prefixes: `chk` checklists, `ckv` checklist_versions, `cki` checklist_items, `ckb` checklist_bindings, `evl` checklist_evaluations, `evr` checklist_item_results; use the exported DDL pattern/CHECK on every new ID column and add numbered migrations (baseline `schema.sql` stays frozen).
- `checklists` (`id`, `key`, `name`, `description`, timestamps)
- `checklist_versions` (`id`, `checklist_id`, `version`, `status`, `published_by/at`; `UNIQUE(checklist_id, version)`)
- `checklist_items` (`id`, `version_id`, `item_key`, `title`, `kind`, `check_key`, `prompt`, `blocking`, `params`, `order`)
- `checklist_bindings` (`id`, `transition_key`, `checklist_version_id`, `blocking`, `order`, `enabled`, timestamps)
- `checklist_evaluations` (`id`, `transition_key`, `transition_id` / `release_id` one-of, `application_id`, `checklist_version_id` snapshot, `status`, `score`, `environment`/`container` reference, `triggered_by/at`, `finished_at`, `evidence`)
- `checklist_item_results` (`id`, `evaluation_id`, `item_key`, `kind`, `result`, `score`, `source`, `evidence`, `actor_id`, `created_at`)

## 5. Open questions

- Environment choice: v1 decided dedicated reviewer service account/container (application-shelf §3.5); future checklist-gate may consider an ephemeral checker container/pool for scaling.
- Review timeout values, retry count, liveness thresholds, and whether a review run needs a dedicated watchdog/timeout override; how late submits/retries interact with evaluation state.
- Platform manager agent policy details (nudge rate limits, retry/verification thresholds, LLM binding/cost cap, exact tool surface) and admin event email/SSE delivery.
- `projects_ro` read-only mount (application-shelf decision: yes, one stable mount per FDE) host-side copy refresh/cleanup schedule.
- Snapshot staging details: branch/tag → commit SHA pinning, local-only application copy exclusion policy, permissions/symlink checks, retention/cleanup.
- Reviewer workspace cwd path and runner/session whitelist extension (review workspace root, not a fake application).
- Reviewer service account details (container provisioning/capacity, LLM binding, runner-tool grants, workspace); admin manages it; no human login/chat.
- Contract/authentication of the reviewer runner tools (`evaluation.submit`, `repo.verify`, etc.) via the agentd per-container token; no MCP server.
- Review job schema: extend existing `run_queue`/run ticket vs a separate job table; how `evaluation_id`/checklist version/commit context flows and how retries/timeouts interact with evaluation state.
- If checklist-gate later scales to a pool: worker pool shape, credentials/quota ownership, and audit.
- Toolchain/dependency setup for arbitrary projects (generic image vs project-provided setup/check commands; build/test isolation).
- Auto-approval scope/thresholds: which transitions may auto-approve (`idea_to_project`? release to test? never prod?); how scoring works; how uncertainty/errors are handled.
- Agent prompt-injection/tampering defenses; how to separate trusted mechanical checks from untrusted repo content.
- Cost/queue/timeouts/retries; evidence retention; audit and UI for evaluation progress/results/overrides.
- Where checklist library/bindings are configured (business-surface admin view vs admin console) and who can edit them.
- How this interacts with the current `application_transitions` / `application_releases` tables (evaluation links; no checklist columns in v1 tables).

## 6. Deferred

- Implementation, DDL, UI, and execution environment are deferred until the current application-shelf/lifecycle work is complete.
