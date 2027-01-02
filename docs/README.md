# Document Map and Outstanding Gaps

> **Language:** English · [简体中文](README.zh.md)

> This file is **the entry point for implementers (people or agents)**: what documentation exists and
> where it lives, what is still missing, and what each missing document must contain.
>
> Filling-in principle: **the specification and the rationale are settled; what gets filled in is
> "contract detail" and "environment facts" — not a redesign.**
> For scenarios the spec does not cover, read [`design/principles.md`](design/principles.md); when it
> conflicts with the spec, the spec wins and you open an issue.

---

## 1. Existing documents

| Document | Contents | Status |
|---|---|---|
| [`../README.md`](../README.md) | Project positioning, the three invariants | ✅ |
| [`../AGENTS.md`](../AGENTS.md) | Project-specific rules (boundaries / structure / ports / process / settled decisions) | ✅ |
| [`../AGENTS.zh.md`](../AGENTS.zh.md) | **The Chinese mirror of the project-rules page**: changed together with the English version; the language switch line sits at the top of both files | ✅ mirror (follows the English version) |
| [`../CONTRIBUTING.md`](../CONTRIBUTING.md) | **How to contribute from outside this machine**: setup per worktree, which gate proves what, the branch/PR loop, the documentation rules (English authoritative + `X.zh.md` mirror, map registration, no machine coordinates), append-only migrations, release and license terms | ✅ |
| [`../SECURITY.md`](../SECURITY.md) | **Security policy for operators and reporters**: the four assumptions a report must be judged against, supported version lines, the private advisory channel, what counts as in scope (boundary escape, edge bypass, gateway bypass, secret leakage) and what is explicitly out | ✅ |
| [`design/fde-platform.zh.md`](design/fde-platform.zh.md) | **Chinese mirror of [`design/fde-platform.md`](design/fde-platform.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the English side is translated section by section, currently complete through §7 (the whole document) | ✅ |
| [`design/fde-platform.md`](design/fde-platform.md) | **The main specification**: topology, networking and isolation, access control, account lifecycle, port allocation, data model, event stream, LLM access, container template, deployment, phasing, decisions D1~D10 | ✅ |
| [`design/topology.md`](design/topology.md) | **The H-B network and access topology, final (single source of truth)**: topology, IPAM, links L1–L10, routing model, hardening checklist, connectivity matrix, reconciler duties, measured evidence (decision-maker 2026-09, issue #5) | ✅ |
| [`design/topology.zh.md`](design/topology.zh.md) | **Chinese mirror of [`design/topology.md`](design/topology.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the English side is translated section by section, currently complete through §2.2) | ✅ |
| [`design/principles.zh.md`](design/principles.zh.md) | **Chinese mirror of [`design/principles.md`](design/principles.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ |
| [`design/principles.md`](design/principles.md) | **Design rationale**: five core principles, rule comparison, rejected options, the decision framework for open questions, hard constraints for implementers | ✅ |
| [`design/runner-integration.zh.md`](design/runner-integration.zh.md) | **Chinese mirror of [`design/runner-integration.md`](design/runner-integration.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ |
| [`design/runner-integration.md`](design/runner-integration.md) | **The runner integration contract (WP3b)**: agentd/worker duties, the IPC envelope, lease / heartbeat / event batches, terminal-state convergence, anchors into erix-agent's `runToolLoop` / `TranscriptStore` (the anchor version **v0.9.0 is a historical anchor**, not today's version; **read the current pin live** from the `erix-agent` field of `package.json` and `runner/package.json`; read on 261128 = 0.34.0 (#895; the 261115 read = 0.33.0), §9.1's eight methods) | ✅ |
| [`design/conversation-state.md`](design/conversation-state.md) | **Session state model (issue #77)**: the three-layer lifecycle (execution / session / workspace), the target-state session-scoped transcript, a source-level check of the engine's current behaviour, the pi reference, phased delivery P0–P3, red lines and acceptance wording | ✅ (**landed**: the store key switched to session = `deploy/migrations/0006-session-transcript.sql` (#81 P2); pre-writing user input = `portal/src/transcript-store.js:425` (the real call line is `return appendUserTurn(…)`); terminal cleanup archives instead of physically deleting = `runner/lib/run-data.js:246` (`archiveRunData`) / `:294` (`sweepRunDataDir`, with an archive-TTL argument), archive cases in `runner/test/run-data.test.js`). **Per-phase status lives only in that document's §5 table** — that table is the single source of truth (live check: P3's **②c residual-data convergence** is still marked "to do"; the P1 cell used to read "to be scheduled", which contradicted the landed code above, so it was re-marked as landed with its landing point in the #777 batch C) |
| [`design/conversation-state.zh.md`](design/conversation-state.zh.md) | **Chinese mirror of [`design/conversation-state.md`](design/conversation-state.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ |
| [`design/subagent-sessions.md`](design/subagent-sessions.md) | **Subagent sessions (issue #1288)**: why the child run of `delegate` is promoted to its own `chat_sessions` row, which §18.1 arguments that overturns and why the two DDL clauses never bound "a run in its own session", the three identities (child session id = the child run id minus `sub-`, portal-generated `runs.id`), migration 0070 (`kind` / `parent_session_id` / `parent_run_id` + the widened `runs.trigger_kind`), the one-transaction idempotent `POST /api/internal/subagent-sessions`, `max_attempts=1` and why a stranded child must not be requeued, lease renewal through the existing heartbeat, the transcript landing decision (DB is truth, the FDE-home file is a host-maintained mirror kept alive for the engine's `tail`), terminal convergence and per-child `usage_ledger` accounting (the parent stops merging child usage), the read side (`kind` filter on `GET /api/sessions`, `session_id` on the delegate endpoints), and what is deliberately left to the next ticket (UI, resume/steer, background) | ✅ (design of issue #1288; the backend ships with the same ticket: migration `deploy/migrations/0070-subagent-sessions.sql`, the internal endpoint, the session-list `kind` filter, the runner wiring) |
| [`design/subagent-sessions.zh.md`](design/subagent-sessions.zh.md) | **Chinese mirror of [`design/subagent-sessions.md`](design/subagent-sessions.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ |
| [`design/coach.md`](design/coach.md) | **Progress coach (urging an idle session)**: why this is a **built-in feature** rather than a macro or an extension (the four-question test + three rejected shapes), the five-part mapping onto pi's `coach` extension (where timer / gate / nudge / judge / state each land), the `session_coach` state table and its eight gates, the one-shot evidence bundle and terminal-line protocol on the portal side (`COACH_VERDICT: DONE\|CONTINUE\|BLOCKED`), the three read-side side-effect fixes (`last_activity_at` / title material / synthetic anchor presentation), the single-flight lease (one lock shared by the automatic and the manual run), failure backoff and "switch off after 2 consecutive failures", the three endpoints and their DTOs, the session-header chip plus the four-cell panel, the six cost brakes, known gaps (verdict tokens do not enter `usage_ledger`; the engine lacks a "ask the host when the model wants to stop" hook) | design draft v2 (went through one independent review, 10 required fixes applied); **implementation landed**: `portal/src/coach.js` / `coach-routes.js` / `coach-loop.js` / `coach-judge.js` plus the migration `0051-session-coach.sql` (#974, including the `session_coach` table), cases in `portal/test/coach-side-effects.test.js`; the acceptance criteria are that document's §13 |
| [`design/coach.zh.md`](design/coach.zh.md) | **Chinese mirror of [`design/coach.md`](design/coach.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the English side is translated section by section, currently complete through §7 (the whole document) | ✅ |
| [`design/directory-as-project.md`](design/directory-as-project.md) | **De-projectization: the directory is the project (P5) + the file panel (P6)**: sessions bound to cwd, de-projectized ports (`<fde>-p-<port>`), parallel runs in the same project allowed (pi alignment, no lock), the final UI layout, **retirement of project-level materialization** (only that layer: `.gitignore` / `.erix/ports.json` / `.erix/AGENTS.md`; `materializer` itself remains **a live component** — `portal/src/cli.js` starts its reconciliation loop and `onboarding.js` / `platform-prompts.js` depend on it), migrations and deployment order | ✅ (**landed**: sessions bound to cwd `deploy/migrations/0008-deprojectize.sql:15`; de-projectized ports `:37` (drops `port_allocations.project_id`); the new preview-hostname syntax `portal/src/projects.js:96` (`buildHostname` = `<fde>-p-<portLabel>.<umbrella domain>`); parallel runs in the same project allowed `runner/agentd.js:60` (capacity defaults to 2, `deploy/docker-compose.yml:217` agrees); directory = derived view `/api/dirs` `portal/src/http.js:1501`; the worktree removal is simply the state of affairs after the D8 revision ⇒ see [`design/fde-platform.md`](design/fde-platform.md) appendix A.1). **⚠ superseded as the application-entity model by [`design/application-shelf.md`](design/application-shelf.md) (#1244)**: the registry owns `~/projects/<application short id>` from the §12 migration on; terminology per #1146 (the entity is the **application**); the P5 conclusions below stay as history and are not rewritten |
| [`design/directory-as-project.zh.md`](design/directory-as-project.zh.md) | **Chinese mirror of [`design/directory-as-project.md`](design/directory-as-project.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the English side is translated section by section, currently complete through §9 (the whole document)) | ✅ |
| [`design/application-shelf.md`](design/application-shelf.md) | **Application registry, bookshelf, and lifecycle (design draft)**: application registry as source of truth, three kinds (`playground`/`idea`/`project`), bookshelf UI, visibility and business/admin surface split, unified session model with `(application_id, mode)`, supervisor direct-report tabs and read-only mounts, transition checklists and duplicate policy, project-only release flow with manual handoff, port claim/sweep policy, MCP registration-only scope, migration and slices; open questions in §14 | 🚧 design draft (umbrella issue #1244; MCP scope #1245) |
| [`design/application-shelf.zh.md`](design/application-shelf.zh.md) | **Chinese mirror of [`design/application-shelf.md`](design/application-shelf.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ mirror |
| [`design/checklist-gate.md`](design/checklist-gate.md) | **Checklist gates and automated review (design draft, deferred)**: checklist library/versions/items, scenario bindings to transitions, evaluation snapshots, scoring and auto-approval, checker-agent execution environment options (target FDE vs ephemeral checker container vs digital-employee workstation), open questions; deferred until current application-shelf work lands | 🚧 separate design draft (deferred; related #1244) |
| [`design/checklist-gate.zh.md`](design/checklist-gate.zh.md) | **Chinese mirror of [`design/checklist-gate.md`](design/checklist-gate.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ mirror |
| [`design/agent-api.md`](design/agent-api.md) | **Agent API: external agent capability surface (design draft)**: `/api/agent/*` Bearer + SSE surface for other projects (create session / continue without resending history / query / fetch full history / cancel), caller-provided tools executed by the caller (`agent_tool_call` → result relay), container-less portal-side library run executor with recovery/termination, session history via the transcript projection plus `agent_tool_calls`, `api_tokens.kind='agent_api'` credential with route allowlist, permissions matrix / audit / limits, slices; open questions in §10 | 🚧 design draft (related #1244, #1245, #1324 credential unification; audit report #1325) |
| [`design/agent-api.zh.md`](design/agent-api.zh.md) | **Chinese mirror of [`design/agent-api.md`](design/agent-api.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ mirror |
| [`design/visual-standards.md`](design/visual-standards.md) | **Visual standards (DESIGN.md)**: the portal frontend's visual contract derived from `portal/frontend/src/` — Tailwind v4 light-only theme tokens, typography, shape/spacing, workbench/admin/login layout patterns, component conventions (buttons/inputs/icons/messages/markdown/shelf tiles), motion and accessibility rules | ✅ living document |
| [`design/visual-standards.zh.md`](design/visual-standards.zh.md) | **Chinese mirror of [`design/visual-standards.md`](design/visual-standards.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ mirror |
| [`design/capability-market.md`](design/capability-market.md) | **Capability market (skill market) P0 contract**: the three layers kept apart — L1 landing plane / L2 tool plane / L3 context plane; package specification and validation; the install / enable-disable ledger; acceptance criteria and the not-doing list | ✅ landed (data layer `deploy/migrations/0039-capability-market.sql`; host side `portal/src/market.js` + `market-write.js`; materializing `capabilities.json` see `portal/src/materializer.js:585`; runner read side `runner/lib/capability-index.js`) |
| [`design/capability-market.zh.md`](design/capability-market.zh.md) | **Chinese mirror of [`design/capability-market.md`](design/capability-market.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ |
| [`design/mcp-platform.md`](design/mcp-platform.md) | **MCP platform design contract (issue #1237)**: an independent remote-HTTP MCP registry + platform-side runtime + per-role authorization + admin-console management; `roles` table (`is_admin`, `description`, single role per user), `mcp_servers` / `mcp_server_headers` / `mcp_role_grants` / `mcp_call_logs` (server parameters are HTTP request headers — `key` / `value` / `sensitive`, issue #1250, migration `0068`), gateway tool mode, history storage + retention, legacy MCP channel retirement | ✅ slices 1–5 landed (migrations `0064` + `0065-retire-legacy-mcp.sql`; `portal/src/mcp-platform.js`; portal.md §4.26 + §4.18-3) |
| [`design/mcp-platform.zh.md`](design/mcp-platform.zh.md) | **Chinese mirror of [`design/mcp-platform.md`](design/mcp-platform.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ mirror |
| [`design/mcp-integration.md`](design/mcp-integration.md) | **Legacy MCP channel P1 contract (issue #608, v2 2026-11-17)**: only shape ① (stdio inside a run / remote HTTP), configuration-slot declarations with write-only secret values, the injection surface and the prompt budget | ⛔ **superseded by [`design/mcp-platform.md`](design/mcp-platform.md) (issue #1237)**: the legacy channel (market-coupled `kind='mcp'`, stdio, platform stdio hub) is retired and its code was removed in slice 5 (`0065-retire-legacy-mcp.sql`); kept as a historical record only |
| [`design/mcp-integration.zh.md`](design/mcp-integration.zh.md) | **Chinese mirror of [`design/mcp-integration.md`](design/mcp-integration.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the English side is translated section by section, currently complete through §7 (the whole document) | ⛔ superseded by [`design/mcp-platform.md`](design/mcp-platform.md) |
| [`design/skill-authoring.zh.md`](design/skill-authoring.zh.md) | **Chinese mirror of [`design/skill-authoring.md`](design/skill-authoring.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the English side is translated section by section, currently complete through §10 (the whole document)) | ✅ |
| [`design/skill-authoring.md`](design/skill-authoring.md) | **Skill-package authoring guide** (for publishers and whoever writes packages): first decide skill vs MCP, package layout, `tools[]` declarations, the reasons a package gets rejected by the market | ✅ living document (the write side that accepts/validates is `portal/src/market-write.js`; the contract comes from `capability-market.md` §3 + portal.md §4.18-2; the legacy `kind='mcp'` market entry is retired — MCP servers live in `mcp-platform.md`) |
| [`design/toolcall-args-truncation.md`](design/toolcall-args-truncation.md) | **Gateway-side observation item (2026-10-24)**: evidence and reproduction script for `qwen3.8-flash-next` truncating the streamed tool_calls arguments when `args > ~4KB` | 📌 open observation item (tracking ticket erix-station #426, upstream gateway side, not changeable from this site); reproduction command: `python3 docs/design/toolcall-args-truncation-repro.py --shape nested --bytes 6000 --reps 3` |
| [`design/toolcall-args-truncation.zh.md`](design/toolcall-args-truncation.zh.md) | **Chinese mirror of [`design/toolcall-args-truncation.md`](design/toolcall-args-truncation.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ |
| [`design/event-platform/`](design/event-platform/README.md) | **Event-driven platform (code name "pirarucu")**: **the number of documents is not hard-coded** — the child-document list is owned by that file's §3 file map (`.md` files in this directory = rows of that table + this README; the old wording "9 documents + README" was removed with #777, and **the actual count is deliberately not written into the map**, because it goes stale the moment a document is added). The entry point carries a **decision card (6 lines)**: what it does, what it does not, the key trade-offs, what it is, how it differs from n8n/Dify, how to verify it is useful. **The first version is approved for development (2026-11-15)**: M1 / M8 / M9 / M7 + observability; everything else stays at feasibility stage and is not scheduled. Conclusions are graded 【measured】/【inferred】/【unverified】 | 🚧 the four first-version items landed (the kind enumeration's single source `portal/shared/macro-kinds.js:17`; execution and review `portal/src/macro-eval.js` / `macro-review.js`; the panel `MacroBell.vue` + `AdminMacroRunsView.vue`); the rest is feasibility work |
| [`design/event-platform/01-decision-and-feasibility.md`](design/event-platform/01-decision-and-feasibility.md) | Positioning (vs n8n/Dify, the L0/L1/P1/P2 layering with station) + the simplified and the enhanced scope + **five falsifiable propositions and the three-tier standard for conclusions** | feasibility (2026-11-07); the list of unscheduled items is owned by the decision card's "what it does not do" line in the README |
| [`design/event-platform/01-decision-and-feasibility.zh.md`](design/event-platform/01-decision-and-feasibility.zh.md) | **Chinese mirror of [`design/event-platform/01-decision-and-feasibility.md`](design/event-platform/01-decision-and-feasibility.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the English side is fully translated) | ✅ |
| [`design/event-platform/02-event-model-and-verdict.md`](design/event-platform/02-event-model-and-verdict.md) | Event modelling (six fields, the closed `state`, shadow tables, edge vs state, idempotence) + the verdict model (four tiers, evidence, independence of the criteria) | the shape is in the implementation: the single source for the execution-ledger enumerations is `portal/shared/macro-kinds.js:90` (`STATUS`) / `:112` (`VERDICT`) |
| [`design/event-platform/02-event-model-and-verdict.zh.md`](design/event-platform/02-event-model-and-verdict.zh.md) | **Chinese mirror of [`design/event-platform/02-event-model-and-verdict.md`](design/event-platform/02-event-model-and-verdict.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the English side is fully translated) | ✅ |
| [`design/event-platform/03-macro-model-and-catalog.md`](design/event-platform/03-macro-model-and-catalog.md) | The macro's five cells, the three-plane separation, code vs DB, the **capability inventory** (5 events × 12 actions × 6 parameter types) | the shape is in the implementation: `KINDS` / `KIND_SCHEMA` / `KIND_SCOPE` at `portal/shared/macro-kinds.js:17` / `:28` / `:54`; the drift test is `portal/test/macro-kinds-single-source.test.js` |
| [`design/event-platform/03-macro-model-and-catalog.zh.md`](design/event-platform/03-macro-model-and-catalog.zh.md) | **Chinese mirror of [`design/event-platform/03-macro-model-and-catalog.md`](design/event-platform/03-macro-model-and-catalog.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ |
| [`design/event-platform/04-scenarios.md`](design/event-platform/04-scenarios.md) | Six typical scenarios, each built as macros + **one counter-example** (a bricked session is not a macro) + the six design gaps summarised in §8 | feasibility (2026-11-07); **this is not a to-do list** — a scenario is not a commitment, phasing is owned by `05` and the README decision card |
| [`design/event-platform/04-scenarios.zh.md`](design/event-platform/04-scenarios.zh.md) | **Chinese mirror of [`design/event-platform/04-scenarios.md`](design/event-platform/04-scenarios.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the English side is translated section by section, currently complete through §10) | ✅ |
| [`design/event-platform/05-first-macros.md`](design/event-platform/05-first-macros.md) | Which macros the first version ships, and what goes into each one (M1 / M8 / M9 / M7), and why E2 / E3 / E4 are parked | in the implementation: the four kinds each map one-to-one onto `portal/shared/macro-kinds.js:17`; parameter default rules see `KIND_SCHEMA` at `:54` (returned per issue #625) |
| [`design/event-platform/05-first-macros.zh.md`](design/event-platform/05-first-macros.zh.md) | **Chinese mirror of [`design/event-platform/05-first-macros.md`](design/event-platform/05-first-macros.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the English side is translated section by section, currently complete through §9) | ✅ |
| [`design/event-platform/06-execution-and-recovery.md`](design/event-platform/06-execution-and-recovery.md) | Why check-in style macros need no subagent, the three things needed to auto-start a session, **complete → review → feed back**, **fail → triage → recover** | the feed-back half landed: `portal/src/macro-review.js:29` (`REMEDIATION_PREFIX`) + `:46` (`MAX_REMEDIATION_DEPTH = 1`); **failure recovery (`run-recover`) not done**, criterion = `KINDS` (`portal/shared/macro-kinds.js:17`) has no `run-recover` |
| [`design/event-platform/06-execution-and-recovery.zh.md`](design/event-platform/06-execution-and-recovery.zh.md) | **Chinese mirror of [`design/event-platform/06-execution-and-recovery.md`](design/event-platform/06-execution-and-recovery.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the English side is translated section by section, currently complete through §15) | ✅ |
| [`design/event-platform/07-surfaces-and-panel.md`](design/event-platform/07-surfaces-and-panel.md) | Template definition in the admin console / the dropdown in the user's session / background execution — three planes + the user-facing trigger→action→result panel | all three planes landed: the admin console `AdminMacrosView.vue`, the user dropdown and panels `MacroMenu.vue` / `MacroDrawer.vue` / `MacroBell.vue` (all under `portal/frontend/src/`); the API plane `portal/src/macro-routes.js` |
| [`design/event-platform/07-surfaces-and-panel.zh.md`](design/event-platform/07-surfaces-and-panel.zh.md) | **Chinese mirror of [`design/event-platform/07-surfaces-and-panel.md`](design/event-platform/07-surfaces-and-panel.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the English side is translated section by section, currently complete through §9 — §10–§20 are still Chinese) | ✅ |
| [`design/event-platform/08-watch-and-review.md`](design/event-platform/08-watch-and-review.md) | Closing out watch and review: **one chain, one verdict-maker** (why the mechanical-criteria layer was dropped) + reading the live directory (#690) + the fixed format of the verdict's first line | in the implementation: the verdict-line regex `portal/src/macro-review.js:32` (`VERDICT_LINE_RE`), the mapping at `:35`; dispatch and the review run via `runMacroReview` imported at `:24` (`portal/src/macro-dispatcher.js`) |
| [`design/event-platform/08-watch-and-review.zh.md`](design/event-platform/08-watch-and-review.zh.md) | **Chinese mirror of [`design/event-platform/08-watch-and-review.md`](design/event-platform/08-watch-and-review.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ |
| [`design/event-platform/09-observability.md`](design/event-platform/09-observability.md) | The three observability questions (was it seen / did it match / did it succeed) + the four-state decision table + the user's watch panel + the admin console list and filters | landed: the execution-ledger table `deploy/migrations/0035-macro-platform.sql:87` (`macro_runs`), the eight skip reasons `portal/shared/macro-kinds.js:104` (a later addition: `0045-macro-skipped-reason-review-unavailable.sql`); the admin console list `AdminMacroRunsView.vue` |
| [`design/event-platform/09-observability.zh.md`](design/event-platform/09-observability.zh.md) | **Chinese mirror of [`design/event-platform/09-observability.md`](design/event-platform/09-observability.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ |
| [`design/event-platform/10-implementation-contract.md`](design/event-platform/10-implementation-contract.md) | **Implementation contract**: the single source of the enumerations / the W2→W3 intent object / five HTTP API groups / the ownership patch / the criterion commands / the M7 executor | living contract (the implementation references it, it does not absorb the implementation back): single source `portal/shared/macro-kinds.js` (its header says "issue #528 / contract `10` §1"), the parameter-default rework record is that file's `:39-47` (#625) |
| [`design/event-platform/10-implementation-contract.zh.md`](design/event-platform/10-implementation-contract.zh.md) | **Chinese mirror of [`design/event-platform/10-implementation-contract.md`](design/event-platform/10-implementation-contract.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the English side is translated section by section, currently complete through §7 (the whole document) | ✅ |
| [`design/user-space.md`](design/user-space.md) | **User-space materialization contract (blocked the start of P1, issue #7)**: the host↔portal↔FDE-container path mapping, the file inventory and JSON schema, atomic writes plus manifest consistency across files, UIDs and permissions, the failure-retry state machine, change detection, idempotence on rebuild, project-directory ownership | ✅ |
| [`design/user-space.zh.md`](design/user-space.zh.md) | **Chinese mirror of [`design/user-space.md`](design/user-space.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the English side is translated section by section, currently complete through §2.2) | ✅ |
| [`design/deploy-contract.md`](design/deploy-contract.md) | **P1 deployment contract**: the service inventory and image pins, compose fields (network / publish / volume / healthcheck / env_file), the DB migration mechanism, Traefik static/dynamic configuration, how the firewall is applied (iptables-nft, idempotent + fail-closed), the socket-proxy allowlist policy, FDE container creation parameters, the P1 scope statement, readiness semantics | ✅ |
| [`design/deploy-contract.zh.md`](design/deploy-contract.zh.md) | **Chinese mirror of [`design/deploy-contract.md`](design/deploy-contract.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ |
| [`design/llm-gateway/llm-gateway-selection.md`](design/llm-gateway/llm-gateway-selection.md) | **LLM gateway selection support (material for Q1 / Q7)**: the hard requirements for this scenario as the yardstick, an activity check of the candidates (one-api / one-hub eliminated because they are unmaintained), a source-level LiteLLM vs new-api comparison; **conclusion: LiteLLM is the default and the only recommendation (new-api eliminated at source level), Q1 (whether the company already has a gateway) is open**, only the P3 measurement items remain | ✅ (selection material final; Q1 awaits company confirmation) |
| [`design/llm-gateway/llm-gateway-selection.zh.md`](design/llm-gateway/llm-gateway-selection.zh.md) | **Chinese mirror of [`design/llm-gateway/llm-gateway-selection.md`](design/llm-gateway/llm-gateway-selection.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the English side is translated section by section, currently complete through the appendix (the whole document)) | ✅ |
| [`design/llm-gateway/new-api-api-analysis.md`](design/llm-gateway/new-api-api-analysis.md) | **new-api source analysis (selection evidence)**: new-api's routing / credentials / forwarding implementation and the comparison points against LiteLLM (evidence for why it was eliminated) | ✅ |
| [`design/llm-gateway/new-api-api-analysis.zh.md`](design/llm-gateway/new-api-api-analysis.zh.md) | **Chinese mirror of [`design/llm-gateway/new-api-api-analysis.md`](design/llm-gateway/new-api-api-analysis.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the English side is translated section by section, currently complete through the appendix (the whole document)) | ✅ |
| [`design/admin-audit.md`](design/admin-audit.md) | **Admin-console audit: coverage, queryability, atomicity**: the measured distribution of the 55 live actions and the **coverage matrix** (which 6 write-side families were missing, the before/after convention of `admin.user_updated` (`details.changes{from,to}`, landed in slice A3 of #986)), the three-part criterion for what should be audited and what deliberately is not, the single source of the action list `portal/shared/audit-actions.js`, the read-side additions (`target` filter / the `actions` endpoint / CSV export / the frontend switching to server-side filtering), the atomicity rules for three kinds of writes (local configuration in one transaction / local write plus change in one transaction / remote gateway best-effort plus an error log), the coverage gate `scripts/check-audit-coverage.mjs`, retention and indexes, the four slices and the not-doing list | design draft v1 (2026-12-01); **the implementation is fully landed** (the phasing in §9 is ticked off slice by slice): A (#989) + A2 (3 best-effort llm writes, `audit-llm-writes.test.js`) + A3 (`updateUser` in one transaction, `changes{from,to}`) + A4 (this PR #995: `updateUser` / `deleteUser` share the trailing-admin `pg_advisory_xact_lock` + the `last_admin` guard) + B (read side: `target` filter / the `actions` endpoint / CSV / server-side filtering in the frontend, feat-261201-06) + C (the coverage gate `scripts/check-audit-coverage.mjs` + `audit_log_target_ts_idx` in the migration `0052-audit-indexes.sql`) + D (login-failure audit, #992) — criteria in that document's §9 |
| [`design/admin-audit.zh.md`](design/admin-audit.zh.md) | **Chinese mirror of [`design/admin-audit.md`](design/admin-audit.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ |
| [`data/bootstrap.sql`](data/bootstrap.sql) | **Extra production initialization**: idempotent role declarations + database/schema-level grants + ownership correction (runs **after** schema.sql, repeatable; self-contained, creates no business tables, contains no admin/LLM seeds) | ✅ |
| [`charts.zh.md`](charts.zh.md) / [`charts.en.md`](charts.en.md) | **Architecture overview charts (Chinese / English, sendable to reviewers as-is)**: the topology diagram, the request chain, trust boundaries and credential red lines on one page; plus **host hardening rationale** (why a container cannot reach host services: two layers, INPUT + DOCKER-USER, fail-closed, the management channel stays unlocked) and **network and security review notes** (each likely question answered; including two open items submitted for a reviewer's decision). Both files are self-contained and contain no internal references | ✅ |
| [`env.zh.md`](env.zh.md) | **Chinese mirror of [`env.md`](env.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ |
| [`env.md`](env.md) | **Deployment parameter inventory**: parameter definitions + reference instance A + a checklist for probing the target environment (not one machine's environment facts) | ✅ |
| [`api/portal.md`](api/portal.md) | **portal API contract**: authentication, request/response schemas per endpoint, the SSE event-envelope type list, error semantics | ✅ |
| [`api/portal.zh.md`](api/portal.zh.md) | **Chinese mirror of [`api/portal.md`](api/portal.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the English side is translated section by section, currently complete through the §0 overview before §0.1) | ✅ |
| [`data/schema.sql`](data/schema.sql) | **Executable DDL**: constraints / indexes / foreign keys complete, measured executable with `psql -f` against an empty postgres:16 database | ✅ |
| [`data/model.md`](data/model.md) | **Data model notes**: what each table is for, field semantics, state machines, the boundaries between the three data stores, archiving and bookkeeping rules | ✅ |
| [`data/model.zh.md`](data/model.zh.md) | **Chinese mirror of [`data/model.md`](data/model.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ |
| [`guides/fde-user-environment.md`](guides/fde-user-environment.md) | **FDE user environment — a quick tour of the workbench**: the newcomer-facing walkthrough of the web workbench only (sign-in and second factor, the seven screen regions, the top bar, the sidebar, conversations and steering, the wrap-up light, usage, the progress coach, files, preview ports, language), with annotated screenshots in both languages | ✅ |
| [`guides/fde-user-environment.zh.md`](guides/fde-user-environment.zh.md) | **Chinese mirror of [`guides/fde-user-environment.md`](guides/fde-user-environment.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the Chinese mirror) | ✅ |
| [`guides/legacy-directory-migration.md`](guides/legacy-directory-migration.md) | **Legacy directory migration to the application registry (#1244)**: the one-shot expand → backfill → contract maintenance-window guide of application-shelf §12 (stop runs, backup, register + rename legacy dirs, re-point every stored cwd, subject backfill priority order incl. subagent inheritance, contract constraints only after backfill verifies, port release + route regeneration, `projects_ro` recreate), plus the read-only dry-run scanner (`scripts/legacy-dir-migration-dryrun.mjs`), rollback/crash-recovery notes and a verification checklist; all coordinates are placeholders | 🚧 (guide landed; the executing migration belongs to the §12 migration slice) |
| [`guides/legacy-directory-migration.zh.md`](guides/legacy-directory-migration.zh.md) | **Chinese mirror of [`guides/legacy-directory-migration.md`](guides/legacy-directory-migration.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the Chinese mirror) | 🚧 |
| [`testing.md`](testing.md) | **Testing and acceptance contract (D5)**: the test layering and command table, isolation rules (path injection / throwaway stacks / a faked FDE container), the mandatory test list (network isolation / authentication / file materialization / crash recovery / route publication / API contract / browser verification), acceptance verdicts and gates, known untestable items | ✅ |
| [`testing.zh.md`](testing.zh.md) | **Chinese mirror of [`testing.md`](testing.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ |
| [`deploy/edge-routing.zh.md`](deploy/edge-routing.zh.md) | **Chinese mirror of [`deploy/edge-routing.md`](deploy/edge-routing.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ |
| [`deploy/new-site-bringup.md`](deploy/new-site-bringup.md) | **Bring up a new site from a bare host**: what a site is and the resources to hold first; taking code + dependencies (each worktree has its own `node_modules`); the required `:?` image references and the must-replace `change-me` placeholders in `deploy/.env`; the stack bring-up order with a per-step "is it up" probe; running migrations **as the platform role** (how the runner resolves that identity, the measured-owner rescue for a superuser connection since #280, and the `0016` owner constraint it fails fast to avoid) and reading the `schema_migrations` ledger; `healthcheck`; the bootstrap admin and the `admin.<base>:9443` surface; the first user container (platform-allocated ports, per-FDE model key); a runnable go-live acceptance checklist that re-proves the three invariants; and rollback (app = digest pin, schema = restore backup) | ✅ |
| [`deploy/new-site-bringup.zh.md`](deploy/new-site-bringup.zh.md) | **Chinese mirror of [`deploy/new-site-bringup.md`](deploy/new-site-bringup.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one carries the same §0–§10 coverage: every fact, every `file:line`, every command and every checklist row) | ✅ |
| [`deploy/edge-routing.md`](deploy/edge-routing.md) | **Edge entry and routing (#450)**: the capability matrix of two hosts (the user surface `station.<umbrella domain>` / the admin console `admin.<umbrella domain>`) × two entry points (`web` / `adminsecure:9443`), the semantics and implementation of the bidirectional deny (`ipAllowList` always-reject + 404 + `noop@internal`), the source narrowing via `ADMIN_IP_ALLOWLIST`, the certificate loading surface of `dynamic/tls.yml` (generated only when both files exist, a fingerprint comment used as a reload handle) and the chicken-and-egg of "the first certificate lands by hand", and the measured fact that `${VAR}` is not interpolated inside the static configuration | ✅ |
| [`ops/ci-release.zh.md`](ops/ci-release.zh.md) | **Chinese mirror of [`ops/ci-release.md`](ops/ci-release.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ |
| [`ops/ci-release.md`](ops/ci-release.md) | **CI and GHCR release runbook (#235)**: the quality-gate rules, the semantics of the per-minute budget, the digest pin from release to deployment, the obligation to keep the test-baseline numbers in sync | ✅ |
| [`ops/db-idle-load.md`](ops/db-idle-load.md) | **Idle DB load: how it is measured and the current measured baseline (#506 / #520)**: the window / fields / preconditions for taking a difference of `pg_stat_database.xact_commit` and "why only the read-only psql inside the container works"; the measurement that **both** `pg_stat_activity` sampling approaches are **useless** (sub-millisecond statements are never caught) ⇒ attribution can only use "statements per tick (how many fake pools there are) × tick frequency", cross-validated by the per-table scan deltas; the current baseline (11.34 transactions/second over a 300s window, four windows in total) and the per-table attribution; the **statement-by-statement elimination** for `chat_sessions` at 0.86/s (conclusion: it is not those 7 loops); and the floor arithmetic for "criterion 1's <3/s is unreachable in this ticket" (#506's 2s ceiling = 4 statements/second) | ✅ |
| [`ops/db-idle-load.zh.md`](ops/db-idle-load.zh.md) | **Chinese mirror of [`ops/db-idle-load.md`](ops/db-idle-load.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the switch line at the top is guarded by `npm run check:doc-lang-pairs`) | ✅ |
| [`ops/system-metrics.md`](ops/system-metrics.md) | **The ops page for host resource monitoring (#650)**: retention and the cleanup cadence (30 days by default, hung on the reaper's hourly slot, cleanup runs even with `ENABLED=0`); how to turn it off (`SYSTEM_METRICS_ENABLED=0` plus rebuilding the portal container, only a strict 0/1 counts); how to read the numbers (that one `latest` memory tick vs the `series` DB buckets, why a card shows a value from N seconds ago); adding a disk (one ro bind-mount line in compose + one `SYSTEM_METRICS_DISK_PATHS` entry in the same change) and the two symptoms of missing a step; boundaries (a disk not mounted into the container never shows up by itself, the panel only declares "N file systems monitored"); why not Prometheus/Grafana and the three counter-review criteria | ✅ |
| [`ops/system-metrics.zh.md`](ops/system-metrics.zh.md) | **Chinese mirror of [`ops/system-metrics.md`](ops/system-metrics.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror; the switch line at the top is guarded by `npm run check:doc-lang-pairs`) | ✅ |
| [`ops/transcript-ledger-inspection.md`](ops/transcript-ledger-inspection.md) | **Session-ledger inspection and the data-repair rules (#341 / upstream #415)**: read-only inspection SQL for the chained `partOf` (expected 0) + locating sessions and turns, a recursive replayable idempotent UPDATE that unwinds a chain to its head, backup / drill / rollback and re-verification rules; it also notes "the in-site projection has been un-chained, the engine's resume still needs the data repair" | 📌 the method and the SQL still work, but the version it was anchored to is erix-agent 0.23.x (**not today's version**, read the current pin from `package.json`), and the "already un-chained" sentence was the conclusion at the time ⇒ for the current session/transcript state read [`design/conversation-state.md`](design/conversation-state.md) |
| [`ops/transcript-ledger-inspection.zh.md`](ops/transcript-ledger-inspection.zh.md) | **the Chinese mirror of the English file on the row above — same document, the language-switch pair (the English file is the authoritative version, this one is the verbatim Chinese mirror)** | ✅ |
| [`ops/ledger-brick-inspection.md`](ops/ledger-brick-inspection.md) | **Ledger brick-up — the living method page split out of [`ops/transcript-ledger-inspection.md`](ops/transcript-ledger-inspection.md) (#1029)**: the recognition criteria of the three shapes (chained `partOf`, the `:input:` ordering-key insertion, a write-side round record over `1 MiB` — measured in **bytes**), "the two read-side predicates are one set, always run both", the fixed pre-repair order (backup → rehearsal on a copy → read the diff) and the rehearse / repair / re-verify / rollback split with each one's job, the don'ts, the code-side responsibility boundary (write side vs upstream read side vs in-site projection vs the engine's resume path vs the rows themselves), and the reusable forensics technique of feeding real ledger rows into the engine's own fold + validation | ✅ |
| [`ops/ledger-brick-inspection.zh.md`](ops/ledger-brick-inspection.zh.md) | **the Chinese mirror of the English method page on the row above** (the language pair delivered by #1029: the two files name each other, and the switch line at the top is guarded by `npm run check:doc-lang-pairs`) | ✅ |
| [`design/skill-snapshot.md`](design/skill-snapshot.md) | **Platform skill snapshots and rollback** (#946 phases 1–3): skills move from "bundled inside the image + writable in user space" to **a read-only snapshot mount held by the platform** (host `platform/skills` → container `/run/erix/skills`, ro) plus a content-hash pointer, and only platform-reviewed published skills are allowed; this document covers the landing point and the versioning, the market contract lives in [`design/capability-market.md`](design/capability-market.md) | ✅ |
| [`design/skill-snapshot.zh.md`](design/skill-snapshot.zh.md) | **Chinese mirror of [`design/skill-snapshot.md`](design/skill-snapshot.md)** — the language-switch pair of the same document (the English file is the authoritative version, this one is the verbatim Chinese mirror) | ✅ |
| [`../deploy/litellm/README.md`](../deploy/litellm/README.md) | LiteLLM gateway deployment notes (#117): the single source of truth for the model catalogue and the upstream credentials (`store_model_in_db: true`), it only starts with `--profile litellm`, portal's LLM leg routes through it, the thin proxy over the admin API, the image pin (upstream release + digest), the database creation and initialization steps | ✅ |
| [`../deploy/firewall/README.md`](../deploy/firewall/README.md) | **Host-side firewall apply (issue #1163)**: the apply script `station-firewall-apply` (dry-run → flush only the two own chains → `iptables-restore --noflush` → delete-then-insert the `station-fw` jump into `INPUT` / `DOCKER-USER`), the systemd `station-firewall.service` / `station-firewall.path` and the `docker.service` drop-in, the `FIREWALL_ENABLED` switch, the fail-closed fallback DROP shape and exit codes, install steps and manual acceptance commands | ✅ |
| [`../portal/README.md`](../portal/README.md) | portal's own notes: the directory layout of the framework-less `node:http` service (`src/config.js` / `db.js` / `migrate.js` / `auth.js` / `http.js` / `cli.js`), the static mapping that serves the Vue SPA build from `static/app/`, the frontend build plus `typecheck` / unit-test commands | ✅ |
| [`../runner/README.md`](../runner/README.md) | runner's own notes: how `station-agentd` and the `station-runner` worker split duties inside the container (only agentd holds the token, everything outbound, batched event reporting), the process model and the UID drop chain (1000/1001/1002), the image build command, the in-container environment variables | ✅ |
| [`assets/admin-console/README.md`](assets/admin-console/README.md) | The asset rules for admin-console evidence screenshots: redacted images only, naming `<issue number>-<what it shows>.png`, references always use the address on `main`, e2e screenshots never enter the repo; includes the inventory table | ✅ |
| [`README.zh.md`](README.zh.md) | **The Chinese mirror of this document map**: changed line-for-line together with the English version (any new entry must appear on both sides); the language switch line sits at the top | ✅ mirror (follows the English version) |
| [`../README.zh.md`](../README.zh.md) | **The Chinese mirror** of the repo front page [`../README.md`](../README.md): the language switch line sits at the top, the English version owns the wording | ✅ mirror (follows the English version) |
| [`../deploy/README.zh.md`](../deploy/README.zh.md) | **The Chinese mirror** of the deployment notes [`../deploy/README.md`](../deploy/README.md): the language switch line sits at the top, the English version owns the wording | ✅ mirror (follows the English version) |
| [`../deploy/firewall/README.zh.md`](../deploy/firewall/README.zh.md) | **The Chinese mirror** of the host-side firewall apply notes [`../deploy/firewall/README.md`](../deploy/firewall/README.md): the language switch line sits at the top, the English version owns the wording | ✅ mirror (follows the English version) |
| [`../runner/README.zh.md`](../runner/README.zh.md) | **The Chinese mirror** of the runner notes [`../runner/README.md`](../runner/README.md): the language switch line sits at the top, the English version owns the wording | ✅ mirror (follows the English version) |
| [`../portal/README.zh.md`](../portal/README.zh.md) | **The Chinese mirror** of the portal notes [`../portal/README.md`](../portal/README.md): the language switch line sits at the top, the English version owns the wording | ✅ mirror (follows the English version) |
| [`assets/admin-console/README.zh.md`](assets/admin-console/README.zh.md) | **The Chinese mirror** of the admin-console screenshot asset rules [`assets/admin-console/README.md`](assets/admin-console/README.md): the language switch line sits at the top, the English version owns the wording | ✅ mirror (follows the English version) |
| [`design/event-platform/README.zh.md`](design/event-platform/README.zh.md) | **The Chinese mirror** of the event-driven platform notes [`design/event-platform/README.md`](design/event-platform/README.md): the language switch line sits at the top, the English version owns the wording | ✅ mirror (follows the English version) |
| [`../deploy/migrations/README.zh.md`](../deploy/migrations/README.zh.md) | **The Chinese mirror** of the incremental DB migration notes [`../deploy/migrations/README.md`](../deploy/migrations/README.md): the language switch line sits at the top, the English version owns the wording | ✅ mirror (follows the English version) |

---

## 2. Documents still outstanding

> Each item states "what it must contain" and its acceptance criteria. **While an open question is
> unsettled, write it up following the current leaning in `principles.md §4` and label it explicitly
> `⚠️ awaiting the decision-maker`** — do not leave holes, and do not change the design on your own.
>
> **This section is a ledger, not a to-do list** (live check under #777: D1 / D2 / D3 / D5 were
> delivered long ago, and D4 has been superseded by an existing source of truth).
> The "**Current state**" line under each entry is the only place a judgement can be made: delivered
> items name their deliverable, superseded or rejected items state **why** (citing
> `fde-platform.md` appendix A or `principles.md`), and genuinely outstanding items stay marked
> outstanding with their criterion.
> Do **not** memorise this whole section as a TODO, and do not chase the "must contain" lists into
> things that have since been retired.

### D1. `docs/env.md` — the deployment parameter inventory (originally "environment fact sheet") ✅ done

> **Status**: ✅ done, delivered as [`env.md`](env.md). Its actual role is "parameter inventory +
> reference instance A + a probing checklist for the target environment" — **not one machine's
> environment facts**. The "must contain / acceptance / dependency" text below is kept as acceptance evidence.
>
> **Current state**: ✅ a living document, still the authority for how domains and certificates are
> valued (`api/portal.md:14` states explicitly that "every domain/URL here follows the deployment
> variables in `env.md` §10"). The one item of "must contain" that asked for the host's
> CPU/memory/disk/port usage is a **machine fact** and was moved to the cold layer under the
> coordinate rule (it is deliberately not in the repo; see the cold layer
> `~/projects/docs/station-dev-machine.md`) ⇒ **do not treat it as a gap to fill back into the repo**.

**Why**: the specification uses placeholders such as `<base>` throughout; without environment facts
you cannot write a Traefik / compose configuration that actually runs.

**Must contain**:
- the base domain; the portal domain (`station.<base>`) and the preview domain (`*.fde.<base>`)
- wildcard DNS capability; the certificate approach (Let's Encrypt DNS-01 / internal CA / self-signed)
- network reachability: VPN-only? a corporate forward proxy on the egress (it changes how the security
  team's egress policy gets applied, issue #3)
- host: CPU / memory / disk; Docker version; whether Portainer already exists (it does)
- SSO: the OIDC provider's issuer and how clients get registered; or "local accounts first"
  (**no group claim needed**: `role` is assigned locally by the platform and is not synced from a
  claim — decision dated `2026-11-30`)
- current port occupancy (are 80/443/8080/5432 free)
- existing naming conventions (container prefixes, volume directories)

**Acceptance**: the configuration under `deploy/` needs only a handful of substitutions before
`up -d`; no `<TBD>`-style placeholder remains in the text.

**Depends on**: nothing (but users/ops must supply the facts)

---

### D2. `docs/api/portal.md` — the portal API contract ✅ done

> **Status**: ✅ done, delivered as [`api/portal.md`](api/portal.md). The text below is kept as
> acceptance evidence.
>
> **Current state**: ✅ a live contract. The item the "must contain" list named — **project CRUD —
> has been retired** (P5: the directory is the project) ⇒ that item is **struck**, do not implement
> to it: the write endpoints `POST/PATCH/DELETE /api/projects*` now return `410 project_api_retired`
> (`portal/src/http.js:1521-1534`), and `port_allocations.project_id` has been dropped
> (`deploy/migrations/0008-deprojectize.sql:37`). Today's shape: `api/portal.md` plus the directory
> surface endpoints (`/api/dirs`, `/api/files/tree`, `portal/src/http.js:1501-1504`).

**Why**: without a contract, frontend and backend working in parallel will fight.

**Must contain**:
- authentication (login, session cookie attributes, the forwardAuth endpoint)
- per endpoint: method, path, request schema, response schema, error codes
- at minimum: `/api/forward-auth`, login/logout, user info, project CRUD, session CRUD,
  `POST /api/sessions/:id/messages`, `GET /api/sessions/:id/events` (SSE, including `Last-Event-ID`
  semantics), `POST /api/sessions/:id/stop`, the port list, tool approval
- **the complete list of event envelope types** (spec §10.1), with the fields of every type
- error semantics: LLM quota exhausted (429 → `rate_limited`), `checkpoint_failed`, container unreachable

**Acceptance**: the frontend can be built from this document plus mock data alone; the SSE type list
matches the spec with nothing missing.

**Depends on**: Q7 (the stack — it affects implementation, not the shape of the contract)

---

### D3. `docs/data/schema.sql` + `docs/data/model.md` — the data model ✅ done

> **Status**: ✅ done, delivered as [`data/schema.sql`](data/schema.sql) plus
> [`data/model.md`](data/model.md); `psql -f` was measured executable against an empty postgres:16
> database. The text below is kept as acceptance evidence.
>
> **Current state**: ✅ the deliverables are valid, but **their role changed**: `schema.sql` is a
> **frozen baseline** (`version='0000_baseline'`; editing it makes the recorded `sha256` mismatch and
> the migration runner refuses to start ⇒ `deploy/migrations/README.md`). Schema evolution always
> goes through the incremental migration directory `deploy/migrations/` (the newest entry at the time
> of checking is `0049-notifications-title-key.sql`) ⇒ "acceptance: `psql -f schema.sql` runs against
> an empty database" only holds for the baseline and **does not describe the live schema**.

**Why**: spec §9.1 is a table-name and field sketch, not executable DDL.

**Must contain**:
- `schema.sql`: executable DDL including primary keys, unique constraints (especially port uniqueness
  on `port_allocations`), indexes and foreign keys
- `model.md`: the purpose of each table, the semantics of key fields, the state machines
  (`runs.status` / `port_allocations.state` / `approvals.status`)
- **the boundary between the three data stores** (messages / transcript_rounds / run_events) and how
  "never mix them" is enforced
- archiving and bloat strategy (transcript payloads are large)
- the bookkeeping rules of `usage_ledger`

**Acceptance**: `psql -f schema.sql` runs against an empty database; every state of every state
machine has both a producer and a consumer.

**Depends on**: Q1 / Q4 (they affect `usage_ledger` granularity)

---

### D4. `docs/decisions/00N-*.md` — the ADR split ❌ superseded by an existing source of truth (not doing it separately)

> **Status**: ❌ **not doing it** — not "not yet", but because doing it would **add a second source
> of truth**.
> **Current state**: the authoritative record of D1~D10 already lives in
> [`design/fde-platform.md`](design/fde-platform.md) **appendix A** (titled "Appendix A: decision record", at
> `:887` as of checking), and revisions go into **A.1** (`:902` as of checking; D8's change from
> worktree to project directory is recorded there). `docs/decisions/` still **does not exist**
> (checked: the directory is absent). Splitting into ten ADRs means "one decision written in two
> places", while this repo's standing red line is one fact, one source (the implementer constraints
> in `principles.md`) ⇒ the criterion: **if you really want the split, first answer "which one is the
> truth, and how does the other one stay from drifting"**; if you cannot answer, don't split. The
> "why / must contain / acceptance" text below stays as a historical ledger.

**Why**: `principles.md §3` already lists rejected options, but the decisions themselves lacked a
formal record; the erix repositories have a `docs/decisions/` convention.

**Must contain**: split appendix A's **D1~D10** into standalone ADRs, each with four sections:
**context / decision / rejected options / consequences**.

**Acceptance**: D1~D10 map one-to-one; the "rejected options" agree with `principles.md §3`.

**Depends on**: nothing

---

### D5. `docs/testing.md` — testing and acceptance ✅ done

> **Status**: ✅ done, delivered as [`testing.md`](testing.md). The text below is kept as acceptance evidence.
>
> **Current state**: ✅ a living document. **The command surface follows `package.json`'s
> `scripts`** (that document itself says "follow the repository as it is", `testing.md:37`); the
> gate-type scripts added later (`check:doc-portable` / `check:doc-impl` / `check:ci-legs` /
> `check:agents-hotlayer`) live in `package.json` and in CI, their comparison logic lives in
> `scripts/*.mjs`, and leg-name drift gets caught on the spot by `check:doc-impl` (once recorded at
> `docs/ops/ci-release.md:266`). ⇒ "every security regression case has a corresponding command" still
> holds, but **look the script names up live**; do not treat the command table in this document as the
> latest inventory.

**Why**: the global conventions require "syntax floor → all unit tests green → browser verification",
while the spec had a single acceptance line.

**Must contain**:
- an **executable acceptance command** for each phase (P1 / P2 / P3)
- unit-test scope and isolation conventions (anything touching user configuration or container
  networking must take injected path parameters and never touch the real environment)
- integration testing: how to bring up a stack locally, how to fake an FDE container
- the browser verification flow (playwright screenshot → vision reads the image), per global §3.2
- **security regression cases** (must be verified on a real machine, not only as unit tests):
  - FDE A cannot reach any port of FDE B (`curl` from inside the container)
  - an unauthenticated request to any `*.fde.<base>` → 403
  - an unallocated port → unreachable
  - an FDE container cannot reach the host's docker (no socket)
- how `erix-agent/contract-tests` gets wired in

**Acceptance**: every security regression case has a command and an expected output.

**Depends on**: D1 (environment facts)

---

### D6. `docs/ops/runbook.md` — operations handbook ⏳ still outstanding (part of its duties were taken over by other living documents)

> **Current state**: ⏳ **still outstanding** — checked live, `docs/ops/runbook.md` **does not
> exist**. Parts already taken over (**do not duplicate them**): the release→digest-pin deployment and
> rollback rules live in [`ops/ci-release.md`](ops/ci-release.md); monitoring switches, retention and
> the add-a-disk procedure live in [`ops/system-metrics.md`](ops/system-metrics.md); the reading rules
> for idle database load live in [`ops/db-idle-load.md`](ops/db-idle-load.md).
> **The remaining half that nothing took over, which is why this entry is not retired**: start/stop
> order plus common troubleshooting (502 / 401 / container won't start / task stuck) + orphan
> containers and port reclamation + where the logs live. The criterion stays the one below: "a newcomer
> can follow the handbook through one erix-agent upgrade and rollback".

**Must contain**: start/stop order, health checks, DB backup and restore (**references the
system-level backup solution, out of this project's scope** — the runbook only records where the
platform's data volumes live and where it connects, it does not deliver a backup mechanism itself;
decision-maker 2026-09, issue #3 comment), the container upgrade flow (including the erix-agent
version pin and canary), orphan container and port reclamation, log locations, common troubleshooting
(502 / 401 / container won't start / task stuck)

**Acceptance**: a newcomer can follow the handbook through one "upgrade the erix-agent version and roll back".

**Depends on**: D1

---

### D7. `docs/design/discussion-archive.md` — the discussion-process archive ⏳ still outstanding (low priority, optional; do not copy conclusions into it)

> **Current state**: ⏳ **still outstanding** — checked live, `docs/design/discussion-archive.md` does
> not exist. The low priority is **justified**: the conclusions and trade-offs are already in
> [`design/principles.md`](design/principles.md) (rejected options, the decision framework for open
> questions) and the decision records are in [`design/fde-platform.md`](design/fde-platform.md)
> appendix A/A.1 ⇒ this entry **only adds the process**; the criterion is that the deliverable **must
> not repeat** conclusions that already exist (repeating them creates a new source of truth, the same
> disease as D4). Its carrier (the internal Gitea issue #24) is process material, not citable current state.

**Why**: the full process of the six discussion rounds currently exists only in the internal Gitea
issue #24 (the hostname lives in the cold layer `~/projects/docs/station-dev-machine.md`).
`principles.md` already covers its **conclusions and trade-offs**; this document would only add the
**process**.

**Must contain**: how the discussion evolved (how each question was raised and converged) and the
intermediate options abandoned along the way.

**Acceptance**: the core conclusions and trade-offs are **not repeated** (they are in `principles.md`);
only the process is added.

---

## 3. Suggested order of completion

```
✅ D1 (env) ─┬─ ✅ D5 (testing)
             └─ ⏳ D6 (runbook): still outstanding, only half of it left (see D6's current state)
✅ D2 (API contract)   the project-CRUD item is retired ⇒ struck
✅ D3 (schema)         schema.sql is frozen as the baseline; evolution goes through deploy/migrations/
❌ D4 (ADR)            superseded by fde-platform.md appendix A/A.1 ⇒ not doing it (it would add a source of truth)
⏳ D7 (discussion archive) still outstanding, low priority; process only
```

**The minimum set needed to start** = **D1 + D2 + D3 + D5** — ready ✅ (P1 can start; the testing and
acceptance contracts are complete).
**This section is not a to-do list**: the only things still outstanding are **half of D6** and **D7**
(low priority); D4 was judged **not to be done**.
Each entry's "Current state" line is where a judgement can be made (including the landing point); the
✅/⏳/❌ in the headings are only an index.

---

## 4. Writing discipline (three rules for agents)

1. **Do not redesign**: the specification and the rationale are settled; derive uncovered scenarios
   from `principles.md`, and open an issue when the derivation conflicts with the specification.
2. **Do not leave holes**: for open questions, write the current leaning from `principles.md §4` and
   label it `⚠️ awaiting the decision-maker`.
3. **Do not smuggle in assumptions**: any environment-dependent fact (domains, paths, versions, ports)
   must come from `docs/env.md`; if `env.md` does not have it, extend `env.md` first.
