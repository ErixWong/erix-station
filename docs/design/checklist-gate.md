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

### Option B — ephemeral isolated checker container per evaluation (recommended direction)

- Fresh container per evaluation (or a small pool of reusable workers), separate from the applicant's FDE.
- Clone the exact commit/ref from the Git host (read-only) into a clean workdir; run mechanical checks and the checker agent there.
- Own LLM binding/token and MCP grants; resource/time limits; no applicant secrets; logs/evidence/artifacts stored; container removed after evaluation.
- Cons: needs a generic checker image/toolchain or project-declared setup steps; startup/cost; dependency reproducibility; network path to Git host/LLM/MCP.

### Option C — dedicated "digital employee" workstation (reviewer FDE)

- A persistent non-human account with its own FDE container/workspace, LLM binding, and MCP grants; runs evaluation jobs for a team/region.
- Pros: persistent toolchain/cache, stable identity, can be given a "workstation" like an FDE user; handles many evaluations.
- Cons: one more FDE/seat; isolation between evaluations must be enforced (per-evaluation workdir/container, cleanup); scaling/queueing; its credentials/privileges must be scoped.
- Open: whether a digital employee gets a full FDE workstation or only a lightweight checker worker; how it is represented in users/roles (non-login account?), and how it is audited.

### Option D — portal-side headless worker (no project container)

- Good for deterministic/mechanical checks only; cannot faithfully run project builds/tests or use project runtime; not sufficient for agent checklist evaluation alone.

### Environment requirements (any option)

- Exact commit SHA/ref snapshot; read-only source clone.
- Toolchain to run the project's checks/tests (generic image vs project-declared setup).
- Git-host access (fail-closed when unreachable), LLM binding, MCP grants needed by the checklist.
- No access to applicant FDE filesystem/secrets (unless explicitly intended); resource/time limits; timeout/retry; artifact/evidence retention; cleanup.
- Reproducible result per commit/checklist version; audit of environment id/container/run.

## 4. Data model sketch (future)

- `checklists` (`id`, `key`, `name`, `description`, timestamps)
- `checklist_versions` (`id`, `checklist_id`, `version`, `status`, `published_by/at`; `UNIQUE(checklist_id, version)`)
- `checklist_items` (`id`, `version_id`, `item_key`, `title`, `kind`, `check_key`, `prompt`, `blocking`, `params`, `order`)
- `checklist_bindings` (`id`, `transition_key`, `checklist_version_id`, `blocking`, `order`, `enabled`, timestamps)
- `checklist_evaluations` (`id`, `transition_key`, `transition_id` / `release_id` one-of, `application_id`, `checklist_version_id` snapshot, `status`, `score`, `environment`/`container` reference, `triggered_by/at`, `finished_at`, `evidence`)
- `checklist_item_results` (`id`, `evaluation_id`, `item_key`, `kind`, `result`, `score`, `source`, `evidence`, `actor_id`, `created_at`)

## 5. Open questions

- Environment choice: ephemeral checker container vs dedicated digital-employee FDE/workstation vs hybrid (mechanical platform-side + agent in ephemeral container).
- If a digital employee: is it a real FDE user/container with a workstation, a non-login service account, or a pool of workers? Who owns its LLM/MCP credentials and quota?
- Toolchain/dependency setup for arbitrary projects (generic image vs project-provided setup/check commands; build/test isolation).
- Auto-approval scope/thresholds: which transitions may auto-approve (`idea_to_project`? release to test? never prod?); how scoring works; how uncertainty/errors are handled.
- Agent prompt-injection/tampering defenses; how to separate trusted mechanical checks from untrusted repo content.
- Cost/queue/timeouts/retries; evidence retention; audit and UI for evaluation progress/results/overrides.
- Where checklist library/bindings are configured (business-surface admin view vs admin console) and who can edit them.
- How this interacts with the current `application_transitions` / `application_releases` tables (evaluation links; no checklist columns in v1 tables).

## 6. Deferred

- Implementation, DDL, UI, and execution environment are deferred until the current application-shelf/lifecycle work is complete.
