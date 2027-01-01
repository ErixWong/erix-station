# FDE in-container runner integration design

> **Language:** English · [简体中文](runner-integration.zh.md)

> Status: **design baseline; runner implemented** (for the deployment / implementation boundary see `runner/README.md`).
> Basis: [`fde-platform.md`](fde-platform.md) (the main spec, referred to below as "Spec §x"), [`principles.md`](principles.md) (principles and hard constraints), [`../api/portal.md`](../api/portal.md) (API contract, referred to below as "portal.md §x"), [`../data/model.md`](../data/model.md) + [`../data/schema.sql`](../data/schema.sql) (data model, referred to below as "model.md §x"), and the upstream engine source [erix-agent](https://github.com/ErixWong/erix-agent) (runner's pin is **read live from the `erix-agent` field of `runner/package.json`**, read on 261227 = **0.40.1** (ticket 261204-01 raised the pin to 0.35, 261204-07 to 0.36, feat-261214-16 to 0.38, chore-261214-34 to 0.38.1, 261215-01 to 0.38.2, chore-261215-06 to 0.38.3, chore-261218-01 to 0.38.4, chore-261221-01 to 0.39.0, chore-261225-03 to 0.39.1, chore-261225-04 to 0.39.2, feat-261226-10 to 0.40.0, chore-261227-02 to 0.40.1 (**additive, with no migration surface for this host** — the `./tools` entry gains one export `recordChildTerminal` (60 → 61), the `.` entry `src/index.js` is byte-identical (97 → 97), `src/loop/termination.js` and `src/loop/orchestrator.js` are byte-identical to 0.40.0 (reason enum and retryable codes unchanged), and the whole `src/` diff is 8 files differ + 0 added + 0 removed (`tools/delegation/{capacity,roster,tool}.{js,d.ts}`, `tools/index.{js,d.ts}`); upstream #1227 / PR #1228 provides the **detached background child** ports: the `recordChildTerminal` export plus three optional knobs `detachedBackground` / `isRunAlive` / `cancelChild`, none of which this host passes in this release (they get wired in M2); 0.40.0 is **the derived-round-extension release** (upstream #1219: the default `maxExtensions = max(1, ceil((maxRoundsCap - maxRounds) / extensionStep))`, default cap `max(maxRounds, 256)`) and it **ends a round early at `nearLimit` no more** — this host therefore now passes `reflection.maxRoundsCap = 100000`, so the conversational main run's round cap is raised to a sentinel 100000 rounds — effectively unbounded, still a finite ceiling (issue #1306; see `runner/lib/config.js#MAIN_ROUNDS_CAP_UNBOUNDED`); same source as the root `package.json`; 0.37/0.38 are additive **for the surfaces this host consumes** — a failed terminal now also carries `errorCode`/`rootErrorCode`/`details` on disk, and 0.38 adds the scene surface, while the reason enum, the retryable codes and the event surface stay untouched; 0.38 does carry three breaking changes for hosts that mount deferred tools (`tool_search`→`scene_tools`, the `exposure:"auto"` threshold, a hard error on a skill scene id colliding with a builtin), none of which this host exercises; 0.38.1 is likewise **additive, with no migration surface for this host** — its only behavioural change is that the judge's free-text fields (`reason` / `evidence` / `directionReason` / `extendReason` / `plan`) are now written in the **task's own language** instead of always Chinese, and the one new knob is the optional leaf `config.run.reflection.judgeOutputLanguage` (default / `"task"` = follow the task language; any other non-empty string is taken literally as the language requirement; a non-string or empty string throws `TypeError: reflection.judgeOutputLanguage must be a non-empty string` at run start) — **this host does not pass it**, so the default `"task"` applies and no code or knob is added here; and 0.38.2 is likewise **additive, with no migration surface for this host** — it adds three knobs (`config.run.reflection.judgePrompt`: a 5-key object `system`/`intro`/`instruction`/`direction`/`appendix`; `config.folding.context.summarizerPrompt`: a 2-key object `system`/`promptGuide`; `config.run.controlTextLanguage`: `"auto"|"zh"|"en"`, default `auto`), changes one behaviour (the control text the engine injects into the main model's context now follows the **task brief's language**: Latin-letter count > CJK-character count ⇒ `en`, otherwise `zh`; an empty brief ⇒ `zh`), and ships a fix in `src/reflection/l0.js` that strips both the Chinese and the English budget-hint suffix — **this host wires none of the three knobs in this slice** (the wiring is the follow-up slice of issue #1177), so the defaults apply); 0.38.3 is likewise **a patch on the fold-summarizer side, with no migration surface for this host** — the omitted `maxSummarizerInputBytes` default is no longer a flat 48 KiB but `max(49152, floor(tokenBound / 8) * 4)` (window-derived; this host never passes that cap, so it now gets the derived one), an omitted `summarizerBudgetMs` on the chunked path becomes `max(30000, chunkCount × 15000)` (this host passes `300_000` explicitly, so the explicit value stays authoritative), and a doomed fold fails fast (`summarizer_failed.details.failFast: true`); 0.38.4 is likewise **a patch on the rolling-fold and the recall side, with no migration surface for this host** — a `tool_result` message over the chunk bound is now split **per block** into pieces that only feed the summarizer (every piece stays a legal `tool_result` keeping `tool_use_id` / `is_error`, plus a `partRange` saying which slice of that body it is, and the canonical ledger is untouched), so this host's runs no longer die with `fold_chunk_oversized` when one round issues several large concurrent tool results, while an item that still cannot be cut now reports `error.details.reason` and `error.details.items[]` (this host forwards the engine `details` verbatim by the same reference, so both keys reach the persisted `run.error.details` with zero code change — rendering them in the UI is a separate slice, not this one); `recall_read` / `recall_ask` can now search folded `tool_result` bodies and `tool_use` **inputs**, and `collectRoundMessagesInRange` rows carry an additive `unitRanges` that the engine computes from the message blocks — ⚠ **additive describes the field, not the row's content**: a row carrying `tool_result` / `tool_use` blocks now has that body text inside its joined `text`, so offsets of later content **in that same row** move (measured here: `alpha` + `tool_result(secret)` + `omega` goes from `"alphaomega"` to `"alphasecretomega"` with `unitRanges [[0,5],[5,11],[11,16]]`), which costs this host nothing because it never persists recall coordinates (`record.recallEvidence` is deliberately not wired, see `runner/worker.js`); so this host's store adapter (`runner/lib/store.js`, fed to the recall tools as `readLedgerRows`) produces nothing new and its `assembleLogicalMessages` mirror keeps its chained-`partOf` unwrap (upstream erix-agent #415 is **still unfixed**, so the #341 gate stays); the one default change in 0.38.4 lives in the **pi extension** (`erix_run`'s `async` now defaults to `true`, under `examples/pi-extension/`) and is **not** a library API — `runToolLoop` / `runErixRun` are unchanged, and this host calls the library directly; in both 0.38.3 and 0.38.4 the reason enum, the retryable codes, the export surface (`.` 97 / `./tools` 60, zero delta) and `src/providers` are untouched (the 0.38.4 `src/` diff is 9 files differ + 0 added, all under `compact/`, the `loop/orchestrator.js` file-header comments and `tools/recall*` / `loop/recall-runner.js`); 0.39.0 is **a release on the fold / summary / history-block rendering and event-surface side, with no migration surface for this host** — the export surface stays `.` 97 / `./tools` 60 (zero delta; both entry files `diff -q` rc=0 against the 0.38.4 package and the `exports` field is byte-identical), `src/loop/termination.js` and `src/providers`' `errors.js` / `payload.js` / `timeout.js` are **byte-identical** to 0.38.4 (reason enum and retryable codes unchanged, `RETRYABLE_CODES` still four codes), and the whole `src/` diff is **49 files differ + 6 added + 3 removed** (added `board-budget.{js,d.ts}`, `loop/option-names.{js,d.ts}`, `loop/tool-surface.{js,d.ts}`; removed `compact/fold-fidelity.{js,d.ts}`, `tools/providers.js`); five things the host follows: ① `LoopEvent` goes from 32 to 33 classes — the new fact-tier event `max_tokens_tool_use_dropped` (a round whose output hits `max_tokens` while carrying `tool_use` ⇒ the engine discards the whole round and nudges a resend, and the run continues; only 3 consecutive occurrences terminate as the existing `continuation_exhausted`), which this host **subscribes to and exempts** (persisted to `run_events`, no standalone timeline action, not replayed, not pushed down); ② upstream #1169 (the provider-retry face) **does not apply** since this host configures no retry; ③ upstream #1174 restores history-block rendering to the **four-tier gradient** (`src/compact/history-render.js`: the newest folds render as `第 a–b 轮 · <title>：<description>`, with no whiteboard layer or row table any more); ④ the fold budget is re-derived from the window (`src/board-budget.js`: this host passes no `maxSummaryTokens`, so it takes the new default `max(1400, whiteboard budget + 700)`, i.e. `max(1400, clamp(floor(window × 0.5%), 300, 4000) + 700)` — 256k ⇒ 2010, 128k ⇒ 1400); ⑤ the option allowlist `RUN_TOOL_LOOP_OPTION_NAMES` moved down from `loop/option-normalization.js` to `src/loop/option-names.js` (a pure move, names and order unchanged); 0.39.1 is **a patch on the recall-tool prompt text and tool-surface evidence side, with no migration surface for this host** — the export surface stays `.` 97 / `./tools` 60 (zero delta; both entry files `diff -q` rc=0 against the 0.39.0 package and the `exports` field is byte-identical), `src/loop/termination.js` and `src/providers`' `errors.js` / `payload.js` / `timeout.js` are **byte-identical** to 0.39.0 (reason enum and retryable codes unchanged, `RETRYABLE_CODES` still four codes), and the whole `src/` diff is **9 files differ + 0 added + 0 removed** (`loop/orchestrator.js`, `loop/provider-runner.js`, `loop/recall-runner.{js,d.ts}`, `loop/tool-result-ttl.{js,d.ts}`, `loop/tool-surface.{js,d.ts}`, `tools/recall-ask.js`); upstream #1205 does three things: ① the TTL fold placeholder appends `账本仍有全文：recall_read({pattern, fromRound, toRound}) 检索` only when `recall_read` is on this round's tool surface (absent / unknown ⇒ byte-for-byte the old text); ② `recall_ask`'s `nextStep` selects its variant by the tool surface (without `recall_read` on the surface it uses the variant without the `recall_read` clauses while keeping the executable guidance; with it, `budget_exhausted` ends with `，或用 recall_read({pattern}) 自行检索`); ③ the tool context gains one additive key `context.recallTools` (a getter recomputed from the declared set every round); **this host does mount recall tools** (`buildRecallAssembly` in `runner/worker.js`, tickets 261204-09/10: `recall_read` is always mounted and `recall_ask` whenever the fold slot has a port; issue #943 is still open but the tools are mounted) ⇒ 0.39.1 is model-visible here (the TTL fold placeholder gains the `recall_read` retrieval line and `recall_ask`'s `budget_exhausted` gains its closing clause), zero code change; 0.39.2 is **the tool-prompt review and MCP-as-host-tool-source release, with no migration surface for this host** — the export surface stays `.` 97 / `./tools` 60 (zero delta; both entry files `diff -q` rc=0 against the 0.39.1 package and the `exports` field is byte-identical), `src/loop/termination.js` and `src/providers`' `errors.js` / `payload.js` / `timeout.js` are **byte-identical** to 0.39.1 (reason enum and retryable codes unchanged, `RETRYABLE_CODES` still four codes), and the whole `src/` diff is **6 files differ + 0 added + 0 removed** (`loop/recall-runner.js`, `tools/file-tools.{js,d.ts}`, `tools/notes.js`, `tools/recall-ask.js`, `tools/recall.js`); upstream #1210 reviews the tool prompts across the board (`readFile` description 2188 → 760 chars, `edit` wording aligned with the implementation, notes/recall descriptions rewritten per tool surface, `recall_read`'s `evidenceRef` schema gains `required` — this host vendors v0.34.0 file tools rather than installing upstream's, so the file-tool text does not reach it; notes / `recall_read` / `recall_ask` use upstream definitions, so their model-visible text changes with this release, zero code change); upstream #1211 makes MCP a host-side tool source only (the `mcp` proxy tool and its prompt notice are removed, one scene per server), all under `bin/` (CLI/REPL host layer), which this host does not use since it calls the `runToolLoop` library directly; ⚠ **0.35.0 removed `createFileTools`'s `allowRead`/`allowWrite` (upstream #1051) and retired `searchText`** ⇒ this site's file tools from 0.35 onward **no longer install the upstream package directly**, but vendored the v0.34.0 implementation (**§1.4**); the v0.3.5 / v0.9.0 / v0.14.0 line numbers and design decisions retained in this document are all **historical anchors**, and store's current state is governed by §9 and `runner/lib/store.js`.
>
> **This document is the platform's most core implementation-layer design**: the process model of the two executables `station-agentd` / `station-runner` inside the FDE container, the outbound protocol with portal, IPC, the run lifecycle, the event path, the store adapter, approval relaying, failure recovery. The goal is that "an implementer can follow it directly".
>
> **Settled decisions (not changeable)**:
> - **D1' the container holds no DB credentials**: all DB writes go through portal's internal HTTP API; the container's only platform credential is a **per-container token** (generated when the container is created, stored in DB, injected into the container). The only business writer to Postgres is portal. (the decision-maker ruled for plan B; overrides the old description in Spec §10.3 "container → portal writes DB")
> - **D2' storage is pure DB (Postgres), no file replica**: runner's TranscriptStore implementation = an HTTP adapter calling portal's internal endpoints, not a direct connection to PG, and it does not drop a local JSONL replica. (the decision-maker ruled; **explicitly does not adopt** the strong recommendation in Spec §9.3 "local file first + async DB replication", whose DB-flakiness risk is instead compensated by the retry wrapper in §9.2, cost see §9.4)
> - **D3' the session layer (createSession/submit/stop/history) is implemented by this platform**: upstream erix-agent lists "session management / skills / MCP" as a **permanent non-goal** (erix-agent `docs/requirements.md` §2 "non-goals (never done)"), so the P0 in Spec §13.1 "wait for upstream to extract `src/session` and release 0.4.0" is **voided**.
> - **D4' the engine interface surface**: only use upstream's run-level capabilities —— `runToolLoop` + the `TranscriptStore` interface + `erix-agent/tools` (jail / file-tools / registry / recall) + `erix-agent/contract-tests` + `config/*`.

---

## 1. Goals, non-goals and the upstream boundary

### 1.1 Goals

1. Provide a **resident bridge process (station-agentd)** and a **per-run execution process (station-runner worker)** inside the FDE container, hooking portal's session/task model into erix-agent's `runToolLoop`.
2. All platform communication is **outbound** (the container listens on no outward port), satisfying the three invariants (repo README) and principles one / three / four.
3. A run's events, transcript, checkpoint, usage, and approvals all land in the central DB via the portal internal API (D1'/D2'), so the container can be rebuilt at any time (principle three).
4. Support the event stream of Spec §10 and the SSE semantics of portal.md §5 (disconnect replay, monotonic seq).

### 1.2 Non-goals

| Non-goal | Owner |
|---|---|
| agent logic (the tool loop, compaction, judge, checkpoint-recovery semantics) | erix-agent (principle five) |
| session management / skills / MCP | upstream **permanent non-goal** (`docs/requirements.md` §2); this platform **implements the session layer itself** (D3'), skills/MCP not done this iteration |
| container create/destroy/image/resource limits | portal (Docker API, Spec §4/§14) |
| port allocation and routing | portal (Spec §8) |
| git clone / git credentials / the project directory **content** | the FDE handles it itself inside the container (Spec §7.2/§12.2, decision-maker ruled); **preparing (ensuring existence of) the project directory belongs to agentd** (§6.2; since the D8 revision on 2026-09-24 worktree is no longer used) |
| LLM egress control | the security team's network layer (Spec §11.2, issue #3) |

### 1.3 Why the session layer is implemented by us (D3'/D4')

Upstream `docs/requirements.md` §2 states explicitly: "❌ agent persona/skills/session management/TUI/MCP" are non-goals that will **never be done**. Therefore the prerequisite refactor envisioned in Spec §13.1 (upstream extracting `src/session` and releasing 0.4.0, P0) **will not happen; that P0 is voided and deleted**. Where the four verbs of the session layer land on this platform:

| Session verb | Landing on this platform |
|---|---|
| `createSession` | portal `POST /api/sessions` (portal.md §4.2), a pure DB operation |
| `submit` | portal `POST /api/sessions/:id/messages` (create a run + enqueue) → agentd claims → the worker assembles the `runToolLoop` arguments (§6) |
| `stop` | portal `POST /api/sessions/:id/stop` (writes `cancel_requested_at`) → SSE `stop_request` → agentd aborts the worker (§4.3/§10) |
| `history` | portal `GET /api/sessions/:id` (the `messages` layer); the resume source = the `transcript_rounds` ledger (**`checkpoint` was retired at #640 and is no longer the resume source**) |

The worker side's **entire** dependency surface on upstream (D4', nothing else):

| Upstream capability | Import path | Fact anchor (erix-agent v0.3.5 source) |
|---|---|---|
| `runToolLoop` | `erix-agent` | parameter/return-value typedef: `src/loop.js:562-626`; the `termination` value set: `src/loop.js:622` |
| the `TranscriptStore` interface | interface convention | erix-agent 0.44: **required** `appendRound` / `load` / `appendEvent` / `loadEvents` / `appendMessage` / `loadMessages` (events/messages channels since #1347 slice A); optional tiered capabilities: `loadRawRows` + fast-path probes (`loadByDedupKey` / `loadMaxRound`); recovery-row trio + folds channel are engine-local/optional (`appendFold`/`loadFolds` pending #1347 slice C); the run-state snapshot methods were removed in 0.42 (#1347 slice B). Station verifies with `transcriptStoreContract` |
| tool assembly | `erix-agent/tools` + package root | `createToolRegistry` / providers imported from the tools subpath; the worker imports provider / loop from the package root; notes are assembled by the package-root `createBuiltinNotesTools` factory; **file tools (issue #228) = `createFileTools` via a thin station-side `createStationFileTools` wrapper** (the jail predicate ANDed with the caller predicate; the registration surface is 5 tools), the jail is still provided by the station. ⚠ from 0.35.0 onward that factory's source is **the station's vendored copy `runner/lib/vendor/erix-file-tools-0.34.0.js`** (v0.34.0 verbatim + 2 lines of import adaptation; for the reason and discipline see **§1.4**); `classifyFileToolResult` **is still taken from upstream `erix-agent/tools`** (unchanged) |
| contract tests | `erix-agent/contract-tests` | **integrated**: `transcriptStoreContract` (`runner/test/store-contract.test.js`, `portal/test/transcript-store.test.js`), `toolResultEnvelopeContract` (`runner/test/tool-result-envelope-contract.test.js`). **retired (ticket 261204-02 / S2)**: `fileToolsContract` —— the 0.35 set pins a factory with "**no predicate, the core set includes `glob`**" (passing `allowRead` must throw `TypeError`), the opposite of the semantics the station deliberately kept after vendoring v0.34.0 ⇒ removed from `runner/test/file-tools-contract.test.js`; the contract surface is instead borne by the station's own grid (`file-tools.test.js` / `file-tools-contract.test.js` / `masked-paths.test.js` / `vendor-provenance.test.js`), details in **§1.4**. ⚠ the tripwire on the bundled suite's integration surface (`portal/test/engine-upgrade-299.test.js` criterion ③) must flip in sync, see the end of **§1.4**. **not integrated (expected, not current state)**: `modelConfigProviderContract` —— the engine side at 0.33.0 does export it (read live from `erix-agent/contract-tests`'s export surface), but the station has zero users (`grep -rnw modelConfigProviderContract portal runner test` yields 0 hits on the code surface) ⇒ the content and criteria to fill in ⇒ [`../testing.md`](../testing.md) §3.6.3 |
| config/credential resolution | `erix-agent` (`config/*`) | `createJsonFileModelConfigProvider` (`~/.erix/config.json`, with a placeholder key + `endpoint=https://llm.<base>/v1`) is primary; `createStaticModelConfigProvider` / `createEnvModelConfigProvider` / `resolveApiKey` / `apiKeyFile` (`src/config/api-key.js:9-30`) are upstream capabilities, **under H-B `apiKeyFile`/`resolveApiKey` are not used** (zero LLM credentials inside the container, §11) |
| host-behavior notes | docs | `docs/host-upgrade-guide-v030.md`: checkpoint fail-closed (§0-4), multi-turn must explicitly pass `task` (§1 response checklist-2), `checkpoint_failed` requires the host adapter to wrap a retry (§1 response checklist-4) |

> **Three hard notes for host assembly** (from upstream facts, the worker implementation must obey):
> 1. **Explicitly pass `task` for multi-turn**: this turn's user input is passed as the `task` string, otherwise the judge takes the old seed as the baseline (`docs/host-upgrade-guide-v030.md` §1-2; `task > context.task > transcript last user text`, `src/loop.js:597` typedef comment).
> 2. **0.14.0 requires only two store methods**: `appendRound` + `load`. Station **once** exposed the pair `saveRunSnapshot` + `loadLatestRunSnapshot` (**deleted 2026-11-17, #640**) to enable the crash-resume snapshot; a write failure is retried by the adapter, and once the retries are exhausted it throws `checkpoint_failed`. `saveRunState` is kept separate from the state channel: the snapshot does not include the top-level `state`, `markRunState` writes status. (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)
> 3. **judge default behavior**: when `maxRounds >= 16` and `reflection` is not explicitly passed, the judge turns on automatically (`src/loop.js:562` comment). The worker must **explicitly pass** the `reflection` config (on/off/params) and not rely on the default (host-upgrade-guide §0-1) —— the concrete strategy ⚠️ see §15.

### 1.4 Vendoring the file tools (vendored `erix-agent` **v0.34.0**, ticket 261204-02 / S2)

**Fact (what it is now): two vendored files**

| File | Source | Adaptation |
|---|---|---|
| `runner/lib/vendor/erix-file-tools-0.34.0.js` | `src/tools/file-tools.js` of `erix-agent` **v0.34.0** (2524 lines copied verbatim + a provenance header on top) | **only 2 lines of import**: `../loop/abort.js` → `../abort.js` (this station's `runner/lib/abort.js` exports `throwIfAborted` under the same name), `../tokens.js` → `./erix-tokens-0.34.0.js`. Everything else verbatim unchanged |
| `runner/lib/vendor/erix-tokens-0.34.0.js` | `src/tokens.js` of the same version (243 lines) | zero (it itself has zero imports) |

**Why vendor 0.34 rather than follow to 0.35**: erix-agent 0.35.0 (upstream **#1051**) removed `createFileTools`'s
`allowRead`/`allowWrite` (**passing them throws `TypeError`**) and retired `searchText`. Yet this station's four boundaries all parasitize
on these two predicates: the jail read boundary, the **read-only exceptions** (#259 `readExceptions`), the **`maskedPaths` masking** (#231),
the **write boundary + write-refusal-cause triage** (`canRead`/`canWrite` in `runner/lib/file-tools.js`). What ADR-009 settled is
"the library provides no sandbox, **the cage is provided by the host**" —— the predicate is the host's sole entry point to feed the boundary, and with the entry point deleted only two paths remain: either remove the boundary
from the library (a major change to the model's semantics, and `searchText` vanishing from the registration surface), or bring the implementation in and keep feeding the predicates. The ruling is the latter
= **zero behavior change**; precedent: vendoring the display projection (#812).

**Locks (`runner/test/vendor-provenance.test.js`, all four are hard-coded literals)**: ① the sha256 constant; ② the header contains
`v0.34.0` and `src/tools/file-tools.js`; ③ the **behavior lock**: `createFileTools({ cwd, allowRead: () => false })`
does **not throw** and `readFile` returns "rejected by the host boundary" (`allowRead: () => true` reads content); ④ `definitions` **has**
`searchText` (the second reason for vendoring; the 0.35 one does not have it).

**Discipline**: changing this vendored file must, in the **same batch**, also change the sha256 constant in `vendor-provenance.test.js` and, in the commit, write the
reason; **do not** overwrite it with the 0.35 file of the same name (that one has no predicates; overwriting = `TypeError` + the jail fails across the board).

**Cost (actively accepted, not a temporary pass)**
1. The upstream `fileToolsContract` no longer runs against this station's factory (its 0.35 version pins "passing `allowRead` must throw" and its core set includes `glob`);
   the contract surface is borne by the station's own grid: `file-tools.test.js` / `file-tools-contract.test.js` / `masked-paths.test.js`
   / `vendor-provenance.test.js` (+ the tool-surface description in `system-prompt.test.js`). **Upstream upgrades no longer automatically accept this station's
   file-tools surface**; when upgrading the engine, run these five grids manually.
2. `runner/test/abort-signal.test.js` (the #211 grid) originally pinned the **literal source** of the factory import,
   `'erix-agent/tools'`; after the source was switched to the vendored copy, that grid must, in the same batch, flip to "source = `./vendor/erix-file-tools-0.34.0.js`"
   (and separately pin that `classifyFileToolResult` is still taken from upstream). You **must not** leave the old literal in an assembly-layer comment to fool the regex —— that is "comment-green",
   already fixed during this ticket's review and written into that grid's note.
3. Two bundled-surface spots flip in the same batch as the vendoring (landed during review, not leftovers): the registry of criterion ③ in `portal/test/engine-upgrade-299.test.js`
   removes `fileToolsContract` (a deliberate replacement, the contract surface handed over to the station's own grids);
   `deploy/env-legs-exceptions.json` registers the `ERIX_FILE_READ_MAX_BYTES` that the vendored file carries (this station **never injects it,
   the §5 policy is unchanged ⇒ none of the three legs is supplemented), and syncs the exception-table list of the `#579` full gate (16→17).

---

## 2. Process Model

### 2.1 The Process Tree Inside the Container

```
FDE container (publishes no port at all; attaches only to its own `fde-<name>` `/29` network, H-B D-1)
│
├─ PID 1: tini (docker run --init)            ← solely responsible for reaping orphans + forwarding signals
│   │
│   └─ station-agentd (main process, resident daemon/bridge)     ← sole holder of the per-container token
│       │     sole outbound: SSE downstream + POST upstream → portal (via Traefik, https://station.<base>/api/internal/*)
│       │     duties: heartbeat / task pickup / batched event reporting / approval relay / stop relay / worker pool / orphan cleanup
│       │
│       ├─ station-runner (worker, run A)       ← forked child process, one per run
│       │     cwd = ~/projects/<project> (D8 revision, since 2026-09-24; no longer uses worktree)
│       │     runs runToolLoop; holds no credentials; hands events to agentd via IPC
│       │     └─ (tool side effects: dev servers started by bash etc., adopted by PID 1 once detached)
│       │
│       └─ station-runner (worker, run B)       ← one per concurrent run (see §13 for the cap)
│
└─ dev servers (:4000+, brought up by FDE /agent via the bash tool using setsid/detached)
    adopted by PID 1 (tini) after its parent exits, **deliberately kept alive** (preview semantics, spec §8/§12.3)
```

### 2.2 Who Is Whose Parent Process

| Process | Parent process | Started when | Exit semantics |
|---|---|---|---|
| tini (PID 1) | docker (`--init`) | container startup | container lifecycle |
| `station-agentd` | tini | container entrypoint | agentd exiting = the container's main process exiting = the container exits (`restart: unless-stopped` has Docker bring it up, spec §14) |
| `station-runner` (worker) | agentd (`child_process.fork`, separate process group) | after a run is claimed and the project directory is ready | exits as soon as the run reaches a terminal state; a crash is caught by agentd (§6.4/§12) |
| dev servers | at first child processes of the worker's bash tool; after `setsid`/nohup they leave the process group | while a run is in progress (agent behavior) | **not killed when the run ends**; reaped by tini once they actually exit |

### 2.3 PID 1 and process orchestration: options and trade-offs ⚠️

| Option | Shape | Pros | Cons | Verdict |
|---|---|---|---|---|
| **(a) tini + agentd (leaning)** | `docker run --init`, entrypoint directly execs agentd | zero extra components; reap and signal forwarding are backstopped by tini; agentd manages the worker pool itself (it needs fork semantics and an IPC channel, which supervisord cannot give) | agentd crashes → container restarts (Docker `unless-stopped` backstops it, consistent with "containers are cattle") | **leaning toward adopting** ⚠️ awaiting the decision-maker's confirmation |
| (b) supervisord as PID 1 | supervisord supervises agentd | mature daemon; relaunching agentd after a crash comes for free | one extra layer of configuration and processes; the container does not exit when agentd crashes (workers may all have slipped out of control, and state has to converge via portal leases -- which is in fact less clean than simply restarting the container) | alternative |
| (c) agentd itself as PID 1 | entrypoint = agentd | simplest | by default Node does not reap orphaned processes → a dev server exit leaves a zombie; you have to get the signal semantics right yourself | rejected (zombies are a chronic ailment of long-running containers) |

> **Decision point**: the real difference between (a) and (b) is only "whether the container restarts as a whole when agentd crashes". Under principle three (containers are cattle, state lives in the center), **restarting as a whole is cleaner**: agentd crashes → the container exits → Docker brings it up → the new agentd redoes SSE + claim, and the run is re-claimed through portal's lease mechanism (§6.4).

### 2.4 Orphan cleanup strategy

- the worker is forked with its **own process group** (`setsid`); after the run converges, agentd sends `SIGTERM` to the worker's process group (5s grace) → `SIGKILL`.
- a dev server started inside the bash tool with `setsid` / `nohup ... &` **has left the worker's process group** and is not covered by the rule above (this is the mechanism by which dev servers survive across runs, not a leak).
- exits of detached processes are reaped by tini; agentd periodically (60s) scans its own child table, reclaiming handles of workers that have exited but were never waited on, and cross-checks run state (guarding against hangs caused by lost IPC messages).

---

## 3. Responsibility table: agentd vs worker vs portal

| Dimension | station-agentd | station-runner (worker) | station-portal |
|---|---|---|---|
| **Credentials** | sole holder of the per-container token (env `ERIX_STATION_TOKEN`) | **no platform credentials at all** (the token is stripped from env at fork time) | holds DB credentials; validates the token |
| **UID / privileges** | its own UID (the only process that holds the token); least capability, `CAP_SYS_PTRACE` is not granted | **a different UID** (UID switch at fork time + token stripped); no privileged capabilities | a host-side process that never enters the container (no container UID semantics) |
| **Network** | sole outbound: → portal (SSE + POST, via Traefik host:443); does not listen on any outward-facing port | **no platform network IO whatsoever**; communicates with agentd only over IPC; LLM requests are sent by the provider inside the worker to `llm.<base>` (placeholder key, the real key is injected by Traefik, spec §11) | listens on `:8080` (host loopback only, `127.0.0.1:8080`); internal endpoints loop back to portal via Traefik |
| **DB** | no direct connection (no credentials) | no direct connection | **the only business writer** (D1') |
| **Tasks** | long-poll claim to pick up tasks; lease renewal (rides the heartbeat); preparation work (project directory); release on claim failure; **captures and uploads artifacts at run terminal state (U13, issue #64, §6.6)** | runs `runToolLoop`; assembles engine parameters (provider/tools/store/task) | enqueues (`run_queue`); lease adjudication and re-claim; state convergence |
| **Events** | batching (250ms/2KB), retries, ordering guarantees, spool backstop | engine callback → sent immediately over IPC (no batching) | assigns seq, writes `run_events`, broadcasts over SSE |
| **transcript** (~~/checkpoint~~ retired, #640) | stateless forwarding of store_request (adds Authorization) | the caller of the `TranscriptStore` HTTP adapter (the IPC variant) | the endpoint persists into `transcript_rounds` (the snapshot table was withdrawn along with #640, see the note in §9.1 and §9.2) |
| **Approvals** | relay: worker await ↔ portal approval ticket; SSE fast lane + polling backstop; rejected after a 10min timeout | initiates and awaits inside the `executeTool` wrapper; on a rejection it returns a tool_result saying "rejected" | approval-ticket CRUD, writes the decision to the DB, delivers over SSE |
| **Stop** | SSE `stop_request` / heartbeat backstop → IPC `abort` | `AbortController.abort()` → the engine converges to `aborted` (`src/loop.js:712-717`) | writes `cancel_requested_at`; emits SSE; the heartbeat response is the backstop |
| **Processes** | forks/kills workers; orphan cleanup | a single run's lifecycle | manages containers via the Docker API |
| **Explicitly does not** | does not execute tools, does not touch the LLM, does not parse transcript content | holds no credentials, no direct connection to portal/DB, does not manage ports | does not run agents, does not execute tools, does not write its own LLM proxy (spec §4) |

---

## 4. portal ↔ agentd protocol (all-outbound)

### 4.1 Overview

| Item | Value |
|---|---|
| Base URL | `https://station.<base>/api/internal` (inside the container: `--add-host station.<base>:<this FDE's gateway IP>`, H-B D-5; `station.<base>` is determined by the env §10 deployment variable `PORTAL_HOST`) |
| Network path | **via Traefik**: `Host(station.<base>) && PathPrefix(/api/internal)` + `ipAllowList` (derived exactly from `fde_networks`, one entry per `subnet`, topology.md §5.1); after source restriction it loops back to portal `127.0.0.1:8080`; portal does not run forwardAuth on the internal prefix (authentication relies on the per-container token, and auditing is done by the endpoint itself writing key actions to `audit_log`) |
| Authentication | every request carries `Authorization: Bearer <per-container token>`; portal derives `container_id` / `user_id` from the token, and every later `:run_id` resource is verified as belonging to that container (guards against forged run_ids across containers) |
| Connections | two long-lived outbound connections: `GET .../stream` (SSE downstream) + a looping `POST .../claim` (long poll); everything else is short requests |
| Semantic baseline | **at-least-once + idempotent**: every write endpoint carries a client-side idempotency key, backstopped by a DB unique constraint on the portal side; agentd retries every 5xx/network error with unbounded exponential backoff (see §4.5) |

### 4.2 Upstream endpoints (POST/PUT/GET, Bearer)

| # | Endpoint | Purpose | Request-body highlights | Response highlights | Idempotency |
|---|---|---|---|---|---|
| U1 | `POST /api/internal/claim` | **Claim a task (long polling)** | `{capacity, hold_ms}` (hold cap 30s ⚠️) | `200 {ticket}` or `204` (hold expired with no task) | lease + `claim_token` (see below) |
| U2 | `PUT /api/internal/runs/:id/state` | run lifecycle signal from the worker (`running`) + host-side terminal-state convergence after the worker ends; **not** the retired store snapshot methods (#1347 slice B) | `{state: "running"}` or host terminal state `{state: "finished"\|"failed", termination, usage, rounds, final_text, error?}` | `200` | terminal-state writes are idempotent (terminal states are immutable; duplicate submissions return the first result) |
| U3 | `POST /api/internal/runs/:id/events` | **Batch event reporting** | `{batch_id, events: [{client_event_id, type, ts, payload}]}` | `200 {stored, seq_first, seq_last}` | `client_event_id` unique (§7.3). **#502: `stored` only counts the durable tier** (fragments are not persisted ⇒ `stored` is often less than the number submitted; for all-fragment batches `seq_first/seq_last` are `null`) — **the protocol shape is unchanged**; the only reader on the runner side is agentd's debug log, and nobody rules on `stored == events.length` |
| U4 | `POST /api/internal/heartbeat` | heartbeat + lease renewal + stop fallback polling | `{agent_version, runner_version?, build_revision?, runs: [{run_id, status, worker_pid, claim_token}], listeners?: [{port, pid, cwd, cmd, branch, started_at}]}`(`listeners` = additive fields of the observation-layer MVP; omitted = old agentd, `port_observations` untouched; semantics in §4.2) | `200 {now, stop_run_ids: [], revoked: false, runs: [{run_id, lease}]}` (partial failure; the `revoked` field is kept but always false — revocation is handled at the auth phase with `401 token_revoked`, see §4.2) | naturally idempotent (overwrite `last_heartbeat`, renew lease; per-run fencing by claim_token; listeners replaced wholesale) |
| U5 | `PUT /api/internal/runs/:id/transcript/rounds/:round` | store: `appendRound` | RoundRecord (includes `dedupKey`, `folded`, `messages`, `foldedPayload`) | `200 {inserted: bool}` | `UNIQUE(run_id, round)` + dedupKey (§9.3) |
| U6 | `GET /api/internal/runs/:id/transcript` | store: `load` | — | `200 {records: [...]}` | read-only |
| U7 | `GET /api/internal/runs/:id/transcript/recall` | store: `recall` | query: `from_round` / `to_round` / `pattern` | `200 {text}` | read-only |
| ~~U8~~ | ~~`PUT /api/internal/runs/:id/checkpoint`~~ | ~~store: `saveRunSnapshot`~~ | **retired (2026-11-17, #640)**: since erix-agent 0.33.0 the engine no longer calls it; the endpoint and its table were dropped together; calls get `404 not_found` | — | recovery relies on the ledger alone |
| ~~U9~~ | ~~`GET /api/internal/runs/:id/checkpoint/latest`~~ | ~~store: `loadLatestRunSnapshot`~~ | **retired (2026-11-17, #640)**, same as above ⇒ `404 not_found` | — | — |
| U10 | `POST /api/internal/runs/:id/approvals` | create an approval request | `{tool_call_id, round, name, input_digest}` | `201 {approval_id}` | at most one request per tool call (`approvals` `UNIQUE(run_id, tool_call_id)`, schema.sql) |
| U11 | `GET /api/internal/approvals/:id` | **polling fallback** for approval decisions | — | `200 {status, decided_by?, decided_at?, note?}` | read-only |
| U12 | `POST /api/internal/runs/:id/release` | deliberately abandon a claimed task (prep failure / worker crash) | `{reason}` | `200`; portal convergence: `runs.status='cancelling'` → queue `cancelled` + runs `finished` (aborted, A2); otherwise `attempts < max_attempts` → back to `pending` (**attempts unchanged**, A1); `attempts >= max_attempts` → `done` + runs `failed(max_attempts_exceeded)` (exhausted) | duplicate release returns the first result |
| U13 | `PUT /api/internal/runs/:id/artifact` | **run terminal-state artifact bundle upload** (issue #64 R1, §6.6) | body = tar.gz byte stream (`diff.patch` + `files/NNNNNN` snapshots + `manifest.json`); header `X-Sha-256` | `200 {artifact_id, size, sha256, truncated}`; duplicate upload `409 artifact_exists` (no overwrite) | `UNIQUE(run_id, kind)` (kind=`worktree_bundle`, migration 0005); **after the terminal state the lease is already released → X-Claim-Token is not checked**; auth = per-container token + run ownership check (same rule as the read-endpoint family's "lease relaxed after terminal state") |
| U14 | `PUT /api/internal/git-light` | store the git "end-of-day light" **facts** that a low-privilege scanner **inside the container** measured (issue #1274, plan B; portal.md §9.12b). agentd relays it; nothing here spawns `git` on the host anymore | `{cwd: "~/projects/<name>", base_version: <n|null>, facts: {partial, git_available, outer_repo_covered, truncated_repos, repos: [≤ 20 entries]}}` — **facts only, never a colour** (the reader derives it), and identity/time are server-owned: a body carrying `fde_id` / `user_id` / `container_id` / `received_at` / `checked_at` is `400 validation_failed` with `details.field` naming it | `200 {version, received_at}` (server clock); a stale `base_version` → `409 version_conflict` + `details.current_version`, which the reporter uses as its next base | CAS on `base_version` inside **one** statement (`… ON CONFLICT (fde_id, cwd) DO UPDATE … WHERE git_light_snapshots.version = EXCLUDED.version - 1`); **not idempotent by design** — no `report_id`, no retry queue (volatile state: a dropped report is simply replaced next round). **No `X-Claim-Token`**: a snapshot belongs to this FDE + directory, not to a run |

**claim (U1) long-polling hold semantics and timeouts**:

```
agentd                          portal
  │── POST /claim {hold_ms:30000} ─▶│
  │                                 │ pending rows exist:
  │                                 │   SELECT ... FOR UPDATE SKIP LOCKED
  │                                 │   → status='claimed', claimed_at=now,
  │                                 │     lease_until=now+90s, attempts++
  │◀────────── 200 {ticket} ────────│
  │                                 │ no pending rows: park the connection (holds no transaction/lock)
  │                                 │   · DB LISTEN/NOTIFY or an in-process event wakes it → query once more
  │                                 │   · still none at hold_ms → 204
  │◀────────── 204 ─────────────────│(agentd immediately issues the next claim)
```

- ticket payload: `{queue_id, claim_token, lease_expires_at, run: {id, session_id, attempt, project: {name, root_path}, task, message_id, model, resume, attachments}}`(`lease_expires_at` is the API payload field name, mapping to the schema column `run_queue.lease_until`, see portal.md §9.3; `attempt` = `run_queue.attempts` after this claim, used by the worker to generate `client_event_id` and for auditing; `resume = attempt > 1`).
- `claim_token`: the credential for this claim; carried by U2/U3/U5-U12 (header `X-Claim-Token`) and **carried per run by heartbeat U4** (`runs[].claim_token`); portal validates that the run's current valid lease is exactly this token — **preventing an old agentd (after crash recovery) and a new agentd from double-writing the same run** (after re-claim the old token is invalid, `409 lease_lost` / heartbeat `lease_lost`).
- **Claim eligibility (user_id routing, issue #8; tightened by A2)**: portal decides eligibility by "the claiming container's user_id == the run's owning user_id" (run → session → user, derived from the token), and **never filters by `run_queue.container_id` (the container instance)** — after a container rebuild the new container (same user) can naturally claim the old queue rows; `container_id` is only a target snapshot taken at enqueue time, while `owner_container_id` records the current holder (schema.sql §8 / model.md §1.16). **At the same time only runs with `runs.status IN ('queued','running')` are claimed**: `cancelling` (user already stopped it) / terminal states (`finished`/`failed`) never enter the claim result (A2).
- **Wake-up mechanism**: after enqueuing on `POST /messages`, portal runs `NOTIFY run_queue` (or, on a single node, an in-process EventEmitter; spec §10.2 isomorphic) to wake the parked claim; this is "pull + portal-side event wake-up"; the push optimization (P2) is deferred ⚠️.
- Concurrency capacity: `capacity` = the number of runs agentd can still accept right now (§13); portal dispatches at most `capacity` items at a time (a response array vs. item-by-item is an implementation detail; the contract is designed per item, with the array as a compatibility extension).

**heartbeat (U4) semantics**:

- Interval **15s** (⚠️); each beat carries the current active run list and **carries `claim_token` per run** → portal decides whether to renew the lease only after validating, for every run, that "the `claim_token` of the current valid lease == the value carried in the request" (`lease_until = now + 90s` ⚠️).
- Request body (U4):

  ```json
  {
    "agent_version": "0.26.0",
    "runner_version": "0.1.41",
    "build_revision": "<git sha | unknown>",
    "runs": [
      { "run_id": "9d3b2f1e-...", "status": "running", "worker_pid": 1234, "claim_token": "ct_3f8a..." }
    ],
    "listeners": [
      { "port": 22000, "pid": 412, "cwd": "~/projects/shop", "cmd": "node vite.js", "branch": "feat-x", "started_at": "2026-10-24T09:00:00.000Z" }
    ]
  }
  ```

  `listeners` (port-surfacing optimization MVP, migration `0022 port_observations`, additive): sampled by agentd from `/proc`, a
  **snapshot of real listeners** (at most 64 entries; a sampling failure reports an empty array only and never dooms the heartbeat). Portal **replaces wholesale**
  `port_observations` for that container (unobserved ports disappear naturally; stale annotations need no explicit release), so `GET /api/me/ports` can attach
  `observed` annotations (portal.md §4.7a). **A missing field = an old agentd that never reported ⇒ observability is untouched** (different from "an empty array was reported =
  nothing is listening right now"); a DB write failure only warns and does not affect the rest of the heartbeat semantics (a new agentd plus an old DB without 0022 must still work).
  Its role is **read-only observability display**, not port governance (the #246 invariant: no checking, no restricting, no reconcile).

- Response (**partial failure**: losing a single run's lease does not fail the whole heartbeat):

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

- Per-run result semantics: `lease: renewed` = claim_token matched, lease renewed; `lease: lease_lost` = claim_token mismatched (that run has been re-claimed / its lease changed hands) → agentd **aborts that run's worker locally and discards its buffer and spool**, never resuming any write for that run.
- `lease_lost` vs `revoked`: `lease_lost` is **run-level** (a single run's lease was superseded), expressed inside `200`; `revoked` (token revocation / offboard) is **container-level** and **is not expressed inside `200`** — revocation is returned directly by `authenticateContainer` at the auth phase as `401 token_revoked` (three signal sources take one path: SSE revoke / claim 401 / heartbeat 401 → `beginRevoke`, issue #22 option ②). On receiving it agentd drains (aborts every running run → waits for the worker to really exit → clears the field) and then exits (audit #34 F-A/F-C). Only `401/5xx` for non-revocation reasons fails the whole heartbeat (exponential-backoff retries).
- Response `stop_run_ids`: runs whose `cancel_requested_at` has already been set on the portal side but whose SSE `stop_request` may not have arrived — **the fallback channel for stop commands** (SSE primary, heartbeat as backup).
- Portal-side determination: **3 consecutive missed heartbeats (45s ⚠️) declare the container dead** (`containers.status → exited` semantics, model.md §2.4); run-level handling goes through lease-expiry re-claim (§6.4/§6.5).

**usage reporting**: no dedicated endpoint — run usage is reported with the U2 terminal payload (`usage`), and portal writes `runs.usage` + `usage_ledger` in the same transaction (`source='erix'`, one row per run, `UNIQUE(run_id, source)`, model.md §1.14).

### 4.3 Downstream channel: `GET /api/internal/stream` (SSE)

Kept open continuously; on disconnect, reconnect with exponential backoff (1s→2s→5s→10s→30s capped). Event type table:

| `event:` | Fields | Semantics | agentd action |
|---|---|---|---|
| `run_assigned` | `{run_id, queue_id}` | **wake-up hint**: a new task can be claimed. **Carries no authoritative payload** (the claim response is authoritative) — by the time the hint arrives the task may already have been taken by other capacity, and agentd must tolerate that | if the current claim is inside a hold gap, issue a claim immediately |
| `approval_decision` | `{approval_id, run_id, decision, note, decided_at}` | **fast channel** for approval results | resolve the await of the corresponding worker (§10) |
| `stop_request` | `{run_id, reason}` | portal has already written `cancel_requested_at` (portal.md §4.5) and demands termination | IPC `abort` → worker; if there is no such run (already finished), ignore it |
| `steer_request` | `{run_id}` | **steer request** (issue #370, portal.md §4.3a): that sentence is already in `queued_inputs`, and portal has stamped `cancel_requested_at` on the run but **`runs.status` is still `running`** | IPC `steer_arm` → the worker **arms the flag** (**no `abort` is sent and no SIGKILL grace period starts**; see §5 and §6.3-9); if there is no such run or the worker already exited ⇒ ignore (the queue row stays in the DB; dequeue at the terminal state will project it as a new run) |
| `revoke` | `{reason}` | token revocation / container decommission | stop claiming new tasks; **abort every running run** (workers converge) and then exit — the three signal sources (SSE revoke / claim 401 / heartbeat 401 token_revoked) take one path (issue #22 beginRevoke) |
| `ping` | `{ts}` | 15s keep-alive (may also be sent as an SSE comment line) | update the "downstream health" flag; consecutive losses trigger a reconnect |

> **Why SSE downstream instead of the portal pushing to the container's :3000**: the original design (spec §10.3 "portal → container HTTP") required the container to listen on a port and the portal to hold a token and present it to the container on its own initiative. Under the outbound model the container has **zero listeners and zero inbound connections**; see §11.2 for the security gains. Downstream real-time needs are of only three kinds (dispatch wake-up / approval decision / stop), and SSE covers all of them; dispatch itself is already pull semantics (claim), so `run_assigned` is merely a hint that reduces idle latency.

### 4.4 Authentication, authorization, and audit

- token generation: when the container is created, portal generates the plaintext (`crypto.randomBytes(32)` base64url), **stores only the hash** in `api_tokens` (`kind='container'`, `container_id`, `token_hash`) and **injects it into the container env `ERIX_STATION_TOKEN`** (D1'); rotation revokes the old `api_tokens` row and inserts a new one, and a revoked/mismatched token → `401 token_revoked` (issue #12). The legacy `containers.runner_token_hash` / `token_generation` / `rotated_at` columns were dropped by migration `0079` (issue #1345).
- portal only **verifies** the hash and never again presents the plaintext to the container (direction reversed, outbound model); revocation is recorded by `api_tokens.revoked_at` / `containers.revoked_at`, and rotation is expressed by revoking the old `api_tokens` row and inserting a new one (model.md §1.4).
- every internal request: portal validates the token → resolves the container → validates that the `:id` (run/approval) belongs to that container's user → the action is written to `audit_log` (`actor_id` is the container's owner; the key actions are approval creation / state convergence / heartbeat revocation responses and the like).
- token leak handling: offboarding/revocation invalidates it at once (`401 token_revoked`); a rebuilt container gets a new token (§12).

### 4.5 Error codes and retry policy

The internal endpoints reuse the error envelope of portal.md §1.1; the table below lists the codes specific to this channel:

| HTTP | code | Meaning | agentd handling |
|---|---|---|---|
| 401 | `token_invalid` / `token_revoked` | wrong token / revoked | stop claiming new tasks; on `token_revoked` exit via the `revoke` flow |
| 403 | `run_ownership_mismatch` | the run does not belong to this container | log an alert (treated as a bug/attack); do not retry |
| 404 | `run_not_found` | the run does not exist (already cleaned up) | stop the related reporting and converge the local state |
| 409 | `run_terminal` | writing events/state to a terminal run (checkpoint retired, #640) | idempotent hit: treated as success (`stored` semantics); no further retry |
| 409 | `lease_lost` | `X-Claim-Token` invalid (the run has been re-claimed); heartbeat U4 instead expresses it at run level as `lease: lease_lost` (not an HTTP error, §4.2) | abort that run's worker locally (if it is still running) and discard its buffer and spool |
| ~~409~~ | ~~`checkpoint_stale`~~ | **retired (#640)**: no longer produced after run snapshots were deleted | treat it as "this snapshot is stale"; **do not retry** (the newest version wins, §9.5) |
| 400 | `validation_failed` | payload invalid (unified with the public endpoints' 400, portal.md §9.13) | do not retry; log the error (treated as a bug) |
| 429 | `rate_limited` | portal self-protection | honour the `Retry-After` backoff |
| 5xx / network error | — | portal/DB jitter | **unbounded exponential-backoff retries** (1s→2s→5s→10s→30s capped, jitter ±20%); event buffering follows the backpressure and spool rules of §7.4 |

> Additional run-level error codes (values of `runs.error.code`, reported via the U2 terminal payload, **not HTTP codes**): `max_attempts_exceeded` (attempts exhausted, portal sets the terminal state, §6.4/§6.5), `spool_full` (the spool is full and the in-memory queue is full too, so the worker fails itself, §7.5), `container_exited` (the terminal annotation applied after the container died with attempts exhausted). The display rules for these codes are in portal.md §6.4.

---

## 5. agentd ↔ worker IPC message table

Transport: the IPC channel built into Node `child_process.fork` (JSON serialization, ordered, reliable, with backpressure signals). All messages are `{type, ...}`; request/response-style messages carry a `req_id` (monotonically increasing on the worker side).

| `type` | Direction | Fields | Semantics |
|---|---|---|---|
| `worker_ready` | worker→agentd | `{pid}` | Handshake after fork; agentd sends `run_start` only after receiving it |
| `run_start` | agentd→worker | `{run_id, session_id, attempt, task, cwd, project, model, resume, attachments, config: {model_config_path, reflection, wrapup}}` | the worker uses this to assemble the `runToolLoop` arguments (§6.3; `config.json` holds a placeholder key + `endpoint=https://llm.<base>/v1`, with no separate key file); `cwd` = the project directory `~/projects/<project>` (since the D8 revision 2026-09-24, worktree is no longer used); `attempt` = the count of this start (generates `client_event_id`, §7.3); the `reflection`/`wrapup` engine policies are sent down by portal together with run_start (the carrier of §6.3-8) |
| `event` | worker→agentd | `{run_id, client_event_id, type, ts, payload}` | engine callbacks passed through (`onEvent` 8 kinds / `onDelta` / `onReasoningDelta` / `onToolCall` / `onJudge`), **sent immediately one by one**, batching happens in agentd (§7.2); `onUsage` **does not emit an IPC `event`** (it only feeds the U2 terminal payload, §6.3-6); `client_event_id` = `run_id:attempt:counter` (§7.3, no collision across restart / re-claim) |
| `store_request` | worker→agentd | `{req_id, method, args}` | `method ∈ appendRound / load / loadRawRows / appendMessage / loadMessages / appendEvent / loadEvents / recall` plus the engine-local recovery-row trio `appendRecoveryRow` / `listRecoveryRows` / `clearRecoveryRows` (names looked up live in `runner/lib/ipc.js`; pinned by `runner/test/agentd-store-route.test.js` #501 criterion ② "every whitelist entry must have an agentd case"); agentd maps them to U5–U7 / session transcript endpoints (§9.1) and adds token forwarding; `recall` is for legacy compatibility. The run-state snapshot methods (`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus`) and their six `/runstate*` endpoints were deleted in #1347 slice B |
| `store_response` | agentd→worker | `{req_id, ok, result?, error?: {code, message, retryable}}` | the counterpart of `store_request`; when `ok:false` the worker-side adapter handles it per the §9.2 retry policy |
| `subagent_run_request` | worker→agentd | `{req_id, child_run_id, task, deadlineMs, cwd?}` | issue #1301 (M1): start one `delegate` child run as an **independent worker process** (the remote `runChild` sends it). agentd calls `POST /api/internal/subagent-sessions` with the container token + the parent's `X-Claim-Token` + `task`, gets a **full child ticket**, makes a child ctx and `spawnWorker`s it — its own pid / claim token / heartbeat entry / `session_kind='subagent'`, cwd inherited from the parent (realpath-containment checked). Child capacity is admitted in agentd (`ERIX_AGENTD_CHILD_CAPACITY`; full ⇒ immediate tool error `child_capacity_full`, no queue, no retry). Since #261227-08 the portal no longer enforces a cumulative per-parent-run child cap, so the portal's 409 `child_capacity_full` is no longer produced by this endpoint — concurrency is bounded only in agentd. Depth gate: a child ctx's own request is rejected `subagent_depth_exceeded` (children cannot delegate) |
| `subagent_run_response` | agentd→worker | `{req_id, ok, result: {text, termination, usage, rounds}}` on ok, else `{req_id, ok: false, error: {code, message, retryable}}` | issue #1301 (M1): agentd replies the moment it sees the child's terminal `RUN_FINISHED` — **immediately, not waiting for the child's U2 bookkeeping** (child U2 is bounded-retried, but a portal outage must still not stall the parent, so the reply is decoupled from it). The reply carries the child's final `text` so `runChild` can hand the answer back to the model. A fallback reply hangs off `cleanupRun` (the child ctx's single exit: no result ⇒ `failed`); the deadline is timed **in agentd** (ABORT then SIGKILL after grace) and replies `timeout`. **Retired**: `subagent_session_request`/`subagent_session_response`, `subagent_run_finish`, and `subagent_abort` (agentd now cascades to the foreground child itself on parent stop / lease loss) |
| `subagent_control_request` | worker→agentd | `{req_id, action: "list"\|"status"\|"result"\|"tail"\|"cancel", child_run_id?, limit?}` | issue #1304 (M3 T11a): the delegate tool's **non-run read side** reads the DB. The host intercepts these five actions in the `execute` wrapper of `runner/lib/delegation.js` (`run` still goes through the upstream `executeTool` + forced background) and forwards this IPC. agentd posts `POST /api/internal/subagent-control` on the parent's behalf (container token + parent `X-Claim-Token` + `parent_run_id`=parent runId) and returns the result unchanged. Never touches the roster file (§18.8) |
| `subagent_control_response` | agentd→worker | `{req_id, ok, result}` on ok (`result` = the portal control-plane reply, matching each upstream action shape), else `{req_id, ok: false, error: {code, message, retryable}}` | issue #1304 (M3 T11a): the reply to `control_request`. agentd replies exactly once per req (success or failure); business-level `{ok:false,reason}` travels in `result` (it is an answer), only transport/auth errors travel in `error` |
| `approval_request` | worker→agentd | `{req_id, run_id, tool_call_id, round, name, input_digest}` | initiated by the `executeTool` wrapper layer; the worker suspends and waits |
| `approval_decision` | agentd→worker | `{req_id, approval_id, decision: "approved"\|"denied", note?}` | resolves the worker's await; for timeout / denial semantics see §10 |
| `abort` | agentd→worker | `{run_id, reason}` | stop command (triggered by SSE `stop_request` or the heartbeat fallback); the worker calls `AbortController.abort()` |
| `steer_arm` | agentd→worker | `{run_id}` | **(issue #370) the "finish this round, then stop" marker, not a stop command**. the worker only sets a boolean; where the real `abort()` happens is the engine's `onRound` (§6.3-9). **The difference from `abort` is the entire reason this entry exists**: on the `abort` path agentd simultaneously starts a 5s SIGKILL grace period and kills by process group (§2.4), which cuts an in-flight tool call into a truncated state; `steer_arm` does not touch `ctx.dropped`, does not start the grace period, does not kill the process group, so this round's rounds and usage stay complete. The terminal envelope's `termination.detail` gains `'steered'` (**`reason` is not changed**, still `aborted`) so the front end can distinguish them in display |
| `run_finished` | worker→agentd | `{run_id, ok, termination?, usage?, rounds?, final_text?, error?: {code, message, retryable}}` | sent after `runToolLoop` resolves/rejects; the worker then `process.exit` on its own |
| `log` | worker→agentd | `{run_id, level, msg}` | stdout/stderr forwarding (agentd adds a run prefix and emits uniformly, §14) |
| `shell_liveness` | worker→agentd | `{run_id, phase: "spawn"\|"heartbeat"\|"exit", pgid, command?, elapsed_ms?}` | **(issue #288) a host-internal signal, not an event**: `spawn`/`exit` report the child command's process-group id (the shell tool's `spawn(..., {detached:true})` ⇒ the child command forms its own group, **not inside the worker group**), which agentd records into the registration set of the current attempt and then, on every worker termination path (watchdog kill / abort / exit cleanup), re-kills one by one as `-pgid` **after** SIGKILLing the worker group (otherwise resident commands would accumulate across attempts without bound); `heartbeat` (default 30s, `ERIX_SHELL_LIVENESS_MS`) is the keep-alive bubbling during shell execution, when there is zero engine IPC, and it relies on the existing rule "any IPC refreshes `lastIpcAt`" to keep the F6 watchdog from mistakenly killing a long command that really is running. **Neither may enter the event channel** (not written to `run_events`, not pushed over SSE); the agentd side only books it with `log('debug', …)` |

> **Backpressure**: `process.send()` returning `false` means the channel buffer is full → the worker pauses sending and waits for `drain`; but the engine callbacks (`onEvent` etc.) are synchronous void (`emitEvent` at `src/loop.js:1124-1126` does not wait), so the engine cannot be back-pressured. Therefore the worker side maintains an **in-memory event queue** (for the limit see §7.4); `event` messages are always enqueued first and then drained by the send loop.

> **Why not worker-local HTTP (127.0.0.1)**: fork IPC ships with ordered/robust/backpressured delivery, zero ports and zero configuration; loopback HTTP would be "a second path" with no benefit.

---

## 6. run lifecycle state machine

### 6.1 Combined state (runs.status × run_queue.status × container-side process state)

```
 portal: POST /messages
   │  same transaction: runs(queued) + run_queue(pending) + messages(user row)   [portal responsible]
   ▼
 ┌─────────────┐ run_queue: pending ──(NOTIFY / event wake-up)──┐
 │ runs: queued│                                            ▼
 └─────────────┘                              agentd: POST /claim (hold ≤30s)
        │                                      │ 200 ticket: run_queue → claimed
        │                                      │   lease_until = now+90s
        │                                      │   attempts++, send claim_token     [portal responsible]
        │                                      ▼
        │                            [claimed (lease state)] runs still queued
        │                                      │ agentd preparation:
        │                                      │   ensure the project dir ~/projects/<project> exists (mkdir -p)
        │                                      │   (since the D8 revision 2026-09-24, no more git worktree add)
        │                                      │   fork worker → run_start        [agentd responsible]
        │                            prep failed → POST /release → queue back to pending / cancelled
        │                                      ▼
        │                            PUT state running ──▶ ┌──────────────┐
        │                                                  │ runs: running│  [agentd reports, portal persists to DB]
        │                                                  └──────┬───────┘
        │            heartbeat 15s renews the lease (lease back to now+90s)   │  runToolLoop executes
        │            batched event reporting (seq alloc / DB / SSE)                │
        │                                                          ▼
        │            POST /stop (user) ──▶ cancel_requested_at ──▶ SSE stop_request / heartbeat stop_run_ids
        │                                  (runs → cancelling)     │  [portal marks the flag; agentd is responsible for abort]
        │                                                          ▼
        │                            worker run_finished ──▶ PUT state (terminal payload)
        │                                                          ▼
        │                    ┌──────────────────────────────────────────────────────────┐
        └───────────────────▶│ runs: finished / failed (terminal, cannot change again)  │  [portal converges, same transaction]
                             │  + run_queue → done/cancelled                            │
                             │  + messages: write back the assistant row (final_text)   │
                             │  + usage_ledger (source='erix')                          │
                             │  + run-level port release (P2, model.md §2.2)            │
                             └──────────────────────────────────────────────────────────┘
```

> Relationship to model.md §2.1: this document adds the **lease state (claimed)**, a queue-layer sub-state (`runs.status` unchanged, still `queued`); "the converger of cancelling is always the runner" (model.md §2.1) stays unchanged — when the container dies, portal's death-judgement path sets `failed` directly (`container_exited`).

### 6.2 Who is responsible for each step

| Step | Responsible party | Failure manifestation and handling |
|---|---|---|
| Enqueue (runs queued + queue pending + user message) | portal | Transaction fails → `POST /messages` 5xx, no side effects |
| Project directory preparation (ensure `~/projects/<name>` exists) | **agentd** (must exist before the run starts, so it cannot be left to the agent; D8 revision 2026-09-24, AGENTS.md §7: the agent works directly in the project directory, no more `git worktree add`) | fails → `POST /release`; `attempts >= max_attempts` → runs `failed` (`max_attempts_exceeded`) |
| Project directory "cleanup" | **none** — the project directory is a user asset, **never deleted** after the run ends (D8 revision, the original worktree remove/prune has been dismantled). Before clearing the scene, the terminal artifacts are captured first as usual (U13, issue #64, §6.6) | — |
| worker fork + argument assembly | agentd / worker | fork fails → same release path |
| State convergence (terminal transaction) | portal | see §6.4 agentd crash path |
| Lease renewal | agentd (rides the heartbeat) → portal persists to DB | renewal fails and retries; 90s without renewal → the re-claim window opens |

### 6.3 worker assembles the `runToolLoop` parameters (do-as-specified checklist)

After a `run_start` arrives:

1. **provider**: validate through `manifest.json` before reading `config.json` (user-space §5.4 hard rule: read only when generation/sha256 match, to prevent mixed versions across files) → `createJsonFileModelConfigProvider` (`~/.erix/config.json`) resolves the `default` slot; judge/fold use the `audit` / `fold` slots (spec §11.4); the API key uses a **placeholder key** (`endpoint=https://llm.<base>/v1`) — **the worker needs no real secret to assemble the provider**; the real virtual key is injected by Traefik based on the source subnet (H-B D-4, §11/§16.2).
1b. **Model metadata and an explicit output cap** (issue #309 slice 2). The portal heartbeat's downlink `models.main` carries `context_window` / `max_output_tokens` in addition to `{model,type}` (#1181: the values come from `litellm_params.max_tokens` and `model_info.context_window`; `model_info.*` is historical for the output cap; slice 1 already landed the data plane on the portal side and added a "must not exceed 1/4" write-time check). The chain and its constraints:
   - **Chain**: `parseHeartbeatModels` (**accepts only positive integers**; other shapes drop that key but `main.model` still parses; still IPC memory only, never landing in any file/log) → `RUN_START.models` (the snapshot locked at the instant the run starts) → the worker calls `resolveModelMetadata(msg.models, { computeBudget })` (a pure function in `runner/lib/llm-models.js`; the second argument is a **dependency-injection slot**, the worker passes the `computeBudget` exported from the `erix-agent` package root, see the next bullet) → `runToolLoop({ modelMetadata: {contextWindowTokens, maxOutputTokens}, maxTokens })`. **Do not pass `context` itself** (on this site the compaction parameters have only these two sources: the window and the output cap).
   - **Why it must be wired up**: without these two numbers the engine's compaction master switch never engages (`budgetTokens` undefined ⇒ `overBudget` is permanently false), the per-round aggregate output budget is entirely off, and the output truncation cap falls back to 4096 — and until now there were **zero warnings anywhere in the chain** (a real-machine 92-round run had `compaction=0`). `maxTokens` must be **sent explicitly**: when it is not passed, `max_tokens` is decided by the provider's default, and a relay-side default change would silently change this site's behavior.
   - ⚠️ **#1181 supersedes the three bullets below (Must clamp / Tiny windows / Warning wording).** The clamp is retired: `resolveModelMetadata` returns `{context_window, max_output_tokens}` only when both are valid positive integers and `max_output_tokens ≤ floor(context_window/4)`; **any other case returns `null` — the pair is omitted entirely (no invented `floor(ctx/4)` value, no `clamped` field)**. The unavailable-branch `MSG.LOG` warn now names "max_tokens 设置不合理" and lists four causes. The `#309`/`#314`/`#316` text below is historical rationale.

   - **Must clamp (hard red line)**: `computeBudget()` / `validateBudget()` in erix-agent 0.20.0 `src/loop/orchestrator.js:1141-1148` have **no try/catch**, and `ctx − maxOut − max(2000,⌈10%·ctx⌉) ≤ 0` throws `KitError invalid_budget` (`retryable:false`) outright ⇒ **every run fails before round 1**, which is worse than "no compaction". The decision logic lives in the pure function (the worker only assembles + warns): legal and `≤ floor(ctx/4)` ⇒ pass it through as-is; `max_output_tokens` illegal or above 1/4 ⇒ **clamp it to `floor(ctx/4)`** and emit an IPC `MSG.LOG` warn (carrying the original and the clamped value), the run goes on; `context_window` illegal/missing ⇒ **pass neither `modelMetadata` nor `maxTokens`** (= the status quo, the engine itself emits a one-time `model_metadata_missing`) + warn, **never force a 0 in** (`context_window: 0` cannot pass `computeBudget` on its own).
   - **Tiny windows must also be caught (the last death mode, added by slice 2b; previously listed as "known boundary: not in this ticket", now done)**: when `context_window` is **legal but very small**, the `≤ floor(ctx/4)` rule **does not save the run** — the engine's real gate is `ctx − maxOut − max(2000,⌈10%·ctx⌉) > 0`, and the budget can still be non-positive after the 1/4 clamp (measured: `ctx=1001`→clamped 250→budget **−1249**, `ctx=2000`→500→**−500**, `ctx=2666`→666→**0**, all throw; `ctx=2667`→666→1 is the first one that survives). The real-world trigger = an admin mis-typing `context_window` as 2048 and similar typos ⇒ that FDE **dies at every run start, non-retryable**. The catch: **do not copy the formula**; delegate to upstream's own gate — `computeBudget({contextWindowTokens, maxOutputTokens})` **exported from the `erix-agent` package root** (measured `262144/65536 → 170393`), handed to the pure function via the **second-argument dependency injection**; once you have the candidate value (as-is **or** clamped), call it, **throws ⇒ neither half of the pair is passed** (= the previous branch: compaction off, the run stays alive, the engine emits a one-time `model_metadata_missing`), and this **takes precedence over the "we clamped it" conclusion**. If no probe is passed the check is skipped (preserving `llm-models.js`'s zero-dependency property and the compatibility surface of the existing pure-function tests), so the **worker must pass it** (source-level lock). Seeing `2000` / `0.1` anywhere in this site's code counts as formula duplication, and a test pins this.
   - **Warning wording**: the two causes of the unavailable branch (a. `context_window` is not a positive integer; b. the window is legal but the budget is still non-positive after clamping = the gate throws) **share one** IPC `MSG.LOG` (warn, still no new event type), each wording naming its cause, b additionally carrying the raw values from the uplink.
   - **Naming discipline**: the whole chain has exactly two spellings — the heartbeat's verbatim `context_window`/`max_output_tokens`, and the engine-input `contextWindowTokens`/`maxOutputTokens`/`maxTokens`; those three camelCase names **may only appear at the one place where the worker builds the engine inputs** (the single mapping point, pinned in the source by a pair of `#309:engine-model-params:start|end` comment markers). **The one exception** (slice 2b): when `llm-models.js` calls upstream's gate it **must** write `computeBudget({ contextWindowTokens, maxOutputTokens })` — those are upstream's parameter names, not a third spelling of ours; the anti-drift test only scans the construction site in `worker.js`, so **these camelCase literals must not appear in worker.js**. The anti-drift lock and the behavioral criterion (in the **real HTTP request body the stub receives, `max_tokens` === the effective value**) live in `runner/test/model-metadata.test.js`; the pure-function criteria live in `runner/test/llm-models.test.js`. Warnings ride the existing IPC `MSG.LOG` (warn) and **add no new event type** (otherwise one more user-visible run_events/U3 event would appear).
   - **Known side effects (line numbers all verified, deliberately not fixed in passing)**: the wrap-up normalization judge request **inherits** the host's `maxTokens` (`orchestrator.js:3115`) ⇒ its output cap changes from "the provider default" to this site's number (**stricter**); round judge / extra-round judge are **unaffected** (`:2319` fixed at 1024); the `fold-llm` compaction summarizer also inherits (`:1175`) — this site still does **not** pick `context.strategy` explicitly, and when over budget the engine falls back to `createSlidingWindowStrategy()` (`:2503`).
   - **⚠ Operational pitfall**: same shape as 5b — the changes all live in the **worker process** ⇒ you **must rebuild the FDE image and `docker rm -f` every `fde-*` container** for them to take effect (`ensureFdeContainer` does not check for image drift).
2. **task**: pass `run_start.task` (this round's user input) in explicitly (§1.3 hard note-1).
2b. **System prompt and the AGENTS.md chain injection** (issue #451; the dated design note of 2026-11-05 was digested into this item and deleted): `config.input.system = SYSTEM_PROMPT + agentsMdSection`. `agentsMdSection` is collected once by `runner/lib/agents-md.js` **inside `startRun`** (after the cwd is known): the `AGENTS.md` files along the ancestor chain `$HOME` → `$HOME/projects` → `cwd` (outermost first; the platform section `scope=platform` cannot be overridden by lower layers) plus an **index** of the one-level subdirectories under `cwd` (paths only, ≤5 entries). Boundaries: read only `$HOME` and its descendants (`realpath` leaving the root = symlink escape ⇒ skip) — **one exception**: if `cwd` does not lie under `home` (which should not happen in theory) the chain is only `cwd/AGENTS.md` with `scope=project`, one note is recorded, and that note surfaces through the accounting subsection of the injected section instead of an extra log line; the escape check then takes that directory as its boundary (`chain[0].dir`, which falls back to `cwd`) — otherwise that project file would be outside the boundary by definition and could never be read (`runner/lib/agents-md.js:225-226, 286, 289-291`; the containment test itself is `runner/lib/agents-md.js:317`, while `runner/test/agents-md.test.js:384-395` pins the resulting chain and the note); inject only the **verbatim file text** (no parsing / no rewriting); the two caps are **two different mechanisms**: 16 KiB per file ⇒ that one file is truncated and a marker is appended, emitted verbatim as `[已截断：原 N 字节，仅注入前 M 字节；看全文：cat <path>]` where N is the file's real size and M the bytes actually injected, and the command is copy-pasteable so the model fetches the rest instead of guessing a `head -N`; the cut lands on a UTF-8 character boundary, never half a character (`runner/lib/agents-md.js:96-100, 371-380`; `runner/test/agents-md.test.js:148-162`, `:246`). 48 KiB for the whole chain ⇒ the **inner** entries are dropped **whole, file by file** (`blocks.pop()`, one note per evicted file naming it) — **not** truncated in half — and the platform section stays complete (`runner/lib/agents-md.js:392-398`; `runner/test/agents-md.test.js:259-274`). Only when a single file on its own exceeds the whole-chain cap is that file itself truncated with its own marker; that case is unreachable under the default constants (16 KiB < 48 KiB) and is reachable only through the unit-test `limits` (`runner/lib/agents-md.js:399-408`); any read failure degrades to skip + note and **never fails the run**; a malformed argument degrades the same way instead of throwing — an unusable `cwd` (not a string / empty string) ⇒ the chain is empty and nothing is injected at all (`blocks: []`, `totalBytes: 0`, `subdirHints: []`) plus one note (`runner/lib/agents-md.js:224, 275-282`; `runner/test/agents-md.test.js:448-468`), and an unusable `home` ⇒ only `cwd` is collected, so that section is `scope=project` with no platform and no cross-project section, also with one note (`runner/lib/agents-md.js:225-226, 287-288`; `runner/test/agents-md.test.js:470-481` pins the degrade and `runner/test/agents-md.test.js:490-493` pins the resulting `scope = project`); [measured] before this degradation existed, `collectAgentsMd({})` / `{cwd}` / `{home}` all threw `The "paths[0]" argument must be of type string` (`runner/test/agents-md.test.js:431-432`), and because the collection runs inside `startRun` **before** `runToolLoop` that throw would have meant worker process death → requeue → attempts exhausted over nothing but a wrong argument shape; rendering forbids timestamps/run id/generation (system is a stable prefix for prompt caching), and with no convention files the injected section is the empty string (`system` is byte-for-byte equal to the original value). Accounting rides the existing IPC `MSG.LOG` (info: file count/bytes/truncation), **no new event type**; this ticket does **not change the jail read/write boundaries** (#259 was still independent back then — it landed on 261116, touching only the read side; see item 3 below). De-duplication is by **content hash, not by path**: the key is sha256 over the text after exactly three normalisations (a leading BOM stripped, `\r\n` → `\n`, edges trimmed), while the stored `blocks[].text` stays the file's verbatim bytes (`runner/lib/agents-md.js:192`). Skip that normalisation and two files differing only in a BOM or a line-ending style inject the same rules twice **with an empty `notes`** — the waste then shows up as tokens, never as a warning. Criteria: the two wiring locks in `runner/test/agents-md.test.js` + `runner/test/system-prompt.test.js`. ⚠ Operational pitfall, same shape as 5b: the logic is all in the worker process ⇒ the change requires rebuilding the FDE image and `docker rm -f` so reconcile recreates the containers.
   - **Why the host injects it (the option comparison)**: "put a line in the system prompt and let the model read the files itself" was rejected on measurement, not on taste — 86% of runs never read them, and of the few that did, most read with a `head -N` truncation (the evidence lives in `docs/design/user-space.md` §AGENTS.md 读取成本实测; the rule that actually mattered, 「收工即提交」, sat on lines 53-54 and was cut by `head -50`). "Inject only an index" keeps exactly that failure mode, so it survives only as a **part** of the chosen shape (the subdirectory index plus the hint sentence). What was chosen is: read the chain at run start and put the text into `system` — deterministic, zero extra rounds, **not foldable away**, no jail change. What this flipped is the judgement 「delivered ⇒ read」: it is now 「injected ⇒ read」.
   - **What it costs (honest accounting)**: the platform section ≈ 9 018 B = **4 081 tokens** and the single project section present on the fleet ≈ 911 B = **423 tokens** (the engine's own estimator) ⇒ ≈ **+4.5 k tokens per round**, which lifts `system` from 2 938 tokens to ≈ 7.4 k (≈ 2.5×). Against the portal's smallest legal context window (65 536 ⇒ a budget of ≈ 42.6 k) that is roughly **10% of the budget**; at a production 512 k window it is negligible. What a provider actually bills is normally lower than the nominal estimate [unverified], and **how `cacheRead` moves after injection was not measured** [unverified] — `system` stays a cache-stable prefix (`markStablePrefix`), identical byte for byte within a run and stable across runs while the files do not change, which is exactly why timestamps are forbidden. The real net increase falls only on the runs that today read nothing at all.
   - **What the security stance actually is**: injection adds **no** readable surface — those files were always inside the user's own container and the agent could always `cat` them (shell is not jailed, see the header note of `runner/lib/shell-tools.js`); injection turns "can read" into "certainly read". What **is** escalated is the authority level: text inside `system` outweighs a tool result, and a cloned repository's own `AGENTS.md` is third-party content, i.e. a prompt-injection carrier. The mitigations are the ones already in this item: the platform section cannot be overridden and wins on conflict, and every block is labelled with its path so the model can tell who is speaking. Only the basename `AGENTS.md` is collected (no content scan, no recursive hunt), and `maskedPaths` has nothing to do with injection (it does not pass through the file tools).
   - **Explicitly not done**: no `~/.erix/ports.json` injection (a dynamic list, small, read on demand — a separate ticket: same source, different risk); no `CLAUDE.md` / `.cursorrules` / `README` aliases (each alias is another entry point for the truth with unclear payoff); no recursive scan of the whole project (unbounded cost — the ancestor chain plus a one-level index only); no change to the jail read/write boundary; no new event type, no new error code, zero DDL (`docs/data/schema.sql` and `deploy/migrations/` did not move). **And no env knob** — this is policy, not an operations parameter (the same stance as the runner system prompt): to switch it off, revert this one wiring point (`runner/worker.js:547-561`).
3. **tools / executeTool**: `createJail` (jail root = `run_start.cwd`, i.e. the project directory; this site's own host boundary, ADR-009. **Since issue #259 the read boundary = the project root ∪ the read-only exceptions** `platformReadExceptions()` = `$HOME/AGENTS.md` and `$HOME/.erix`, **the writable boundary is unchanged** (`writable: [cwd]`) — the exceptions feed only `assertReadable`, and the strict semantics of `resolve` / `resolveForWrite` are kept verbatim; `..` / symlink prefixes are judged only after realpath, so an exception cannot use it to walk outside the list; **the exception roots themselves go through the same containment test** (261116 rework, audit LOW-1: after realpath an entry must still be inside the directory that declares it, otherwise it is dropped as if it never existed + `warn` naming both paths, **but jail construction must never fail because of it**; legitimate relocations inside the home directory stay readable); `maskedPaths` keeps taking effect inside the exceptions) + `createStationFileTools` (**since issue #228**: a thin assembly around `createFileTools`; ⚠ **since erix-agent 0.35.0 that factory comes from this site's vendored copy `runner/lib/vendor/erix-file-tools-0.34.0.js`** (v0.34.0 verbatim), the predicate inputs are unchanged ⇒ the wording of this paragraph is unchanged verbatim, reasons and cost in **§1.4**; tool surface = **the five `readFile` / `searchText` / `tree` / `edit` / `writeFile`**, the deprecated aliases `rg` / `grep` are not exposed; boundary predicate = caller predicate ∧ ¬masking (`maskedPaths`, blocks reads only) ∧ jail predicate, **an AND, not a replacement** — #259's exceptions only relax the jail term; they can neither flip the caller predicate nor defeat masking) + `createShellTools` + `createNotesTools` + `createToolRegistry` (the file + shell + note tool groups, PR #74 / issue #72); `executeTool` is wrapped with an approval hook (§10) and tool-event reporting. After code-server was retired (issue #71), running commands inside the container is carried by the **shell tools** (issue #72, PR #74).
   - **The boundary wording in tool text = the project directory (`run_start.cwd`), never say worktree** (issue #887): the `shell` tool's `description`, the `cwd` parameter documentation, and the three validation errors are all **model-visible behavioral boundary instructions**; after the D8 revision (appendix A.1) the isolation unit is the project directory, and text that still says worktree makes the model guard a path that does not exist. **The parameter name of `createShellTools({ worktreeRoot })` stays untouched** (its value has always been the project directory; renaming would touch callers, i.e. the contract surface). The literal expectations are pinned in `runner/test/shell-tools.test.js` (the `#887` cell).
   - **File-tool semantics**: `readFile` does **bounded reads** (default ≤ 262144 bytes per call, streaming over a line window; `ERIX_FILE_READ_MAX_BYTES` can override it, and this site **does not inject** it); `searchText`'s `mode` is **required** (`literal` / `regex`, no default, no guessing) and by default skips `node_modules` / `dist` / `build` / `target` / `vendor` and dot-directories (the exclusion accounting sits in the trailing result marker + `metadata.searchSkipped`); `edit` does byte-exact matching only (the second write tool, with the same jail `allowWrite` write boundary as `writeFile`); **the root label of `tree` is normalized to `./` by this site at the assembly layer** (`''` / `'.'` / `'./'` including trailing-slash variants / omitted / `null`, plus any spelling that resolves to the root; upstream only emits `./` for `path === "."` and gives the working directory's basename for everything else, while on real machines the model copies that label back as the next `path` and gets ENOENT — hit during #228's real-machine acceptance; the #64 semantics survive only because of this normalization; only the root label is changed, entries and the marker are untouched; **an issue was filed upstream (erix-agent #215), and once it is fixed this normalization can be removed**); out-of-bounds / non-writable / masked paths return a **text result** `错误：…被宿主边界拒绝：…` (verbatim program output, “Error: … rejected by the host boundary: …”) instead of throwing. `judge.writeToolNames` is **not passed explicitly** (the 0.18.0 default `["writeFile","edit"]` already matches this site's tool surface).
   - **What `maskedPaths` actually masks, and what it does not** (issue #231, ticket fix-261115-02; the full policy and its reasons are in **§17.1**, only the wiring facts live here): the **single source of truth** for the list = `STATION_MASKED_PATHS` exported by `runner/lib/file-tools.js` (`.env*` / `.git/config` / `.npmrc` / `*.pem` / `id_*`), and `worker.js` passes it to **both** `createJail({…, maskedPaths})` and `createStationFileTools({…, maskedPaths})` — **both sites must be passed**: the jail is the host boundary (its root is realpath'd), and the assembly-layer copy is its input predicate (the contract test `file-tools-contract.test.js` pins exactly the assembly-layer one); passing only one = the other's unit tests stay green while that gate in the production path is dead (#231's root cause was precisely "the capability and its unit tests both existed, with 0 references at the assembly point"). Entries come in two kinds with **different depth semantics**: **name patterns** containing `*` / `?` match per path segment ⇒ they hit at any depth; **prefix entries** block exactly that one path (`sub/.npmrc` is not blocked). Masking **applies to read predicates only** (`writeFile` / `edit` can still write as before), and it does not block `shell`. Criteria: `runner/test/masked-paths.test.js`.
4. **store**: the IPC-based HTTP adapter (§9), `runId` = `run_start.run_id` (a UUID generated by the portal, spec §9.3-3).
5. **resume**: when `run_start.resume === true` (i.e. a re-claim with `attempt > 1`), pass `resume: true` (the engine restores from the checkpoint and skips already-executed tools — deduplicated via `executedToolIds`, erix-agent 0.18.0 `loop/orchestrator.js:1770-1782` / `resume-manager.js:260-264`). On resume the adapter first reads back the current checkpoint's `revision` via U9 and continues the local counter from `revision+1` (§9.5), so a new worker counting from 0 is not wrongly rejected by CAS.
5b. **Resume semantics: suspended tools are no longer auto-replayed**. Before this, this site never passed `replayPolicy` ⇒ it took the engine default `"always-replay"` (`orchestrator.js:558`): **a suspended tool with "a `tool_use` but no `tool_result`" gets executed again from scratch on resume**. Real machine: after a `sleep 360` shell was killed, the same `call_id` appeared as 3 `tool_use` rows in `run_events`. ⚠ The old doc's line that "side-effect tools are idempotent by tool id" **only solved duplicate accounting, not external side effects** — non-idempotent commands like `kill`ing the old process / restarting the backend / re-running tests really did rake the table again every round. This now passes `replayPolicy: 'per-tool-declaration'` (value validation at `:634-635`; a wrong literal throws TypeError outright, no silent degradation):
    - **Engine behavior** (`orchestrator.js:2565-2620`): if the suspended entry's `replay` is not `"safe"` ⇒ **the executor is not called**; instead a synthesized `tool_result` with `is_error: true` + `executionStatus: "interrupted"` is produced (its body carries the already-archived partial output) **and a `tool_replay_decision_required` is emitted** (`requiresHostDecision: true`). **The engine itself does not retry** — whether to re-run is handed back to the model (having seen that explanation it may call the tool once more itself, which is a **new** `tool_use`, not a replay).
    - **This site's tool surface**: `shell` explicitly declares a top-level `replay: 'unsafe'` (the engine reads the **top level** of the tool object, not `inputSchema`; `:707-715` strips it from the definition sent to the model ⇒ zero prompt drift). Not **one** of upstream 0.18.0's 5 file tools labels `replay`, and the test is `definition?.replay === "safe"` (`:1781`) ⇒ **unlabeled counts as non-safe too ⇒ file tools are not replayed when suspended either**; this site does not co-sign "replay-safe" on upstream's behalf (writing files is idempotent, running once less is safer than once more). This repo **does not upgrade the engine** (still 0.18.0).
    - **The user-visible presentation**: one **neutral** separator line "tool execution was interrupted, not replayed, the model decides whether to retry (shell)" + the paired tool card lit up as `✗`. It rides the `onSep` separator line and **does not go through `.syserr`** ("not replayed" is not a failure: the engine merely hands the choice back to the model), and no new UI structure is added. The event is already on the history-replay whitelist, so **visibility is identical live and after a refresh** (portal.md §5.3 row 15 + §4.4a).
    - **⚠ Operational pitfall**: this option lives **inside the worker process**, and an old FDE container that is not rebuilt still carries the old default `always-replay` (`ensureFdeContainer` does not check for image drift, the §8.17 precedent) ⇒ **you must rebuild the FDE image and `docker rm -f` so reconcile recreates the containers**. Also: **a `replay` value already recorded in the engine's snapshot takes precedence over the current tool definition** (`:1775-1777`) ⇒ in the future, changing some tool to `replay: "safe"` is **ineffective for existing suspended snapshots**; overturning that requires touching this option at the same time.
6. **Callbacks**: `onEvent / onDelta / onReasoningDelta / onToolCall / onJudge` are all bridged to the IPC `event`; **`onUsage` produces no IPC `event`** — its value is reported with the U2 terminal payload (which includes usage, §7.6); `onPersistenceError` is logged (the store already retries internally, and the final failure throws as `checkpoint_failed`). **usage dual-source dedup**: usage may appear both in `usage`-type events inside `onEvent` and in `onUsage` — **accounting uses `onUsage` as the source of truth** (reported via the U2 terminal payload's `usage` → `usage_ledger`, §4.2); the `usage`-type events in `onEvent` are for live display only and produce no second accounting entry.
7. **signal**: the worker holds an `AbortController`, triggered on IPC `abort`.
8. **reflection**: pass it explicitly (do not rely on the default enablement at `maxRounds>=16`, §1.3 hard note-3); `wrapup` is passed explicitly (a conversational host should evaluate `wrapup: false` against the touwaka precedent in host-upgrade-guide §1 ⚠️).
8e. **Engine prompt downlink = ticket `run.engine_prompts` → `RUN_START.engine_prompts` → engine `config` (ticket 261215-01 / issue #1177 片 B)**: the 7 admin-console engine prompts (judge 5 segments + summarizer 2 segments) travel from the DB to the engine through the **claim ticket**, exactly like `agents_md`. Channel in one line: ticket `run.engine_prompts` → `RUN_START.engine_prompts` → `config.run.reflection.judgePrompt` (5 keys `system`/`intro`/`instruction`/`direction`/`appendix`) / `config.folding.context.summarizerPrompt` (2 keys `system`/`promptGuide`); **empty ⇒ the key is absent** ⇒ the engine keeps its built-in prompts byte-for-byte. Portal side `resolveEnginePrompts` (`portal/src/platform-prompts.js`) reuses `readRow`/`resolveFromRow` (no duplicated SQL), renders `{{language}}` per the seat owner's `users.locale`, and returns `{judge?, summarizer?}` with **only non-empty keys**; both groups empty ⇒ `{}`, and a read failure / missing row ⇒ `{}` with a `log.warn` — **it never throws and never blocks a claim** (a throw would strand the run in the queue). `assembleTicket` writes `run.engine_prompts` only when the object is non-empty (same discipline as `agents_md`/`locale`: empty ⇒ **the whole key is absent**, the ticket shape is byte-identical to before). agentd's `runStart` whitelist passes it through **only when it is a non-empty object**. worker destructures `engine_prompts` from the `RUN_START` msg (**destructure, not dot access** — `runner/test/agents-md.test.js` pins a dot-form source-lock), derives each group through a non-empty-plain-object guard, and spreads each into config **only when non-empty** (`reflection.judgePrompt` is bare-referenced because the reflection block is never `new Function`-evaluated; `context.summarizerPrompt` is `typeof`-guarded because the `#392:context-strategy` block **is** evaluated by `compact-knobs.test.js`/`fold-strategy.test.js`, so a bare reference would `ReferenceError` there and would break their three-key `deepEqual`). `summarizerPrompt` is added to `runner/lib/compact-knobs.js`'s `COMPACT_CONTEXT_KEYS` whitelist (otherwise `assertCompactContext` rejects it as `unknown context option`) with a shape check matching the engine's `assembly-validators.js:212-231` (must be a plain object; keys only `system`/`promptGuide`; values non-empty strings). Criteria: `portal/test/claim-engine-prompts.test.js`, `runner/test/agentd-engine-prompts.test.js`, `runner/test/engine-prompts-injection.test.js`, `runner/test/compact-knobs-summarizer-prompt.test.js`.
8f. **What a judge `done` means to the host — an opinion, never a terminal fact** (digested from the 2026-10-20 independent re-review of the judge analysis — a dated note, since deleted from this repo; every engine line number in it was pinned to erix-agent 0.21.0 / station 0.1.17 and is stale — this site now pins **0.40.1** (`package.json:49`, `runner/package.json:11`) [measured], and what is kept below was re-read against the code in today's tree):
    - **A mid-run `done = true` stops nothing.** The engine releases the audited tool call and the loop keeps going; `judge_done` is gated on a tool-free `end_turn`, so "goal reached" while tools are still firing is, by design, advice rather than a stop. The code states it in one line (`runner/worker.js:1430`: a soft hint that neither cuts the run nor changes `termination`), the switch is `runner/worker.js:1436` `judgeDoneAdvisory: true` (upstream default is off, `runner/worker.js:1428`; the decision to enable it here, with deliberately no env knob, is recorded at `runner/worker.js:1431`), and the pin is `runner/test/judge-done-advisory.test.js` (4 tests, a real `runToolLoop`).
    - **Keep the vocabulary apart on every surface**: `executed` means *this tool call was released*, not "the task is finished"; `done = true` means "the judge believes the goal is met, **not independently verified**, and the run is still executing"; tool-audit action / goal verdict / direction are three axes, **not** three mutually exclusive states, and `extensionAction` winning display priority must never be read as "the tool ran" — the `tool_result` card is the execution fact. Only `run_end` drives the terminal state (§7.6; portal.md §5.3 row 13).
    - **Nothing on this site is independently verified**: this host never passes `finalGuard` (`runner/lib/engine-notices.js:144-145`, and the notice text repeats it at `:159`, pinned by `runner/test/engine-notices.test.js:101-102`), so the mere existence of the `verification.status` / `final_guard.action` fields is not evidence that a guard ran — surface a verdict as "not independently verified" instead of implying a check happened.
    - **The injected control line carries `meta.source === 'judge-control'`**, and the portal drops it from the conversation body (`portal/src/session-view.js:105-121`, pinned by `portal/test/session-view-judge-control.test.js`, 6 tests) **per message, never per line** (a `…:control:forced-final` line carries the injected instruction *and* the real final answer). Consequence for anyone adding a delivery quota: **do not count that shared marker** — the id the engine sees is the store key = `transcriptKey` = `session_id` (§6.3-4, portal.md §5.3 row 15), so a marker-counted "twice per run" allowance is really once per session for life [inference], while a closure counter resets silently on every worker resume [inference].
    - **Explicitly not done**: no hard budget on the rounds a run may still spend after a `done` verdict; no claim that one advisory line deterministically removes the extra rounds; the behavioural gain (rounds and tokens saved) has never been measured on a real machine — the 2026-10-20 evidence was source re-verification plus offline fake-provider probes only [unverified].
8c. **The two fold-summarizer deadlines are passed explicitly as 60s / 300s** (ticket 261204-03 / S3c): in `config.folding.context`, `summarizerTimeoutMs: 60000` + `summarizerBudgetMs: 300000`. Why this breaks the rule (this site's stance is normally "omitted = use the upstream default"): the upstream defaults are 30s per attempt (`provider-summarizer.js:170`) + 30s for the whole step (`fold-llm.js:618`), and these two are **one deadline shared by the first attempt and the over-window retry** ⇒ on a large fold the retry attempt has only 7–9s left and the summarizer cannot finish; since 0.35 a summarizer failure is a **terminal error** (not a degradation) ⇒ the whole run dies. Measured twice on the same runId: `fold summarizer timed out after 7569ms` / `9081ms`. Upstream's `scripts/fold-e2e.mjs` also writes these two values explicitly for the same reason. Cost: worst case for a single fold goes 30s → 300s (only happens when a fold actually occurs). Criteria: the `#261204-03` cell in `runner/test/fold-strategy.test.js`.
 8d. **recall capability: `recall_read` is always mounted, and `recall_ask` lives and dies with its port; the port comes from the `fold` slot of the container's `config.json` (tickets 261204-09 / S6 + 261204-10 / S6b)**: erix-agent 0.35+ splits the recall capability into two tools that **the host must mount explicitly** (neither is on the default tool surface) — `recall_read` (`createBuiltinRecallTools({ readLedgerRows })`, a **zero-model-cost** deterministic read-back into the ledger) + `recall_ask` (`createRecallAskTool({ readLedgerRows })`, the recall sub-agent, **at most `maxToolCalls + 4` model requests per call**). Mount surface (changed by 261204-10): `recall_read` is **always mounted** (zero model cost, depends only on `readLedgerRows`); `recall_ask` **enters the tool surface only when the port is actually wired up** — the engine's rule is "no port ⇒ `recall_ask` returns `status:"unavailable"`", and mounting the tool while the port is absent hands the model a tool that **always fails**: it burns a tool slot and even lures the model into calling it ⇒ **the tool lives and dies with its dependency**. The execution-side routing set is also derived from `schemas` (a name not on the mounted surface does not take the recall branch), so there is no third state of "not mounted but still executable". `readLedgerRows = () => store.load(transcriptKey)` (what the store returns is exactly the array of folded ledger rows). Assembly goes through the pure function `buildRecallAssembly` exported by `runner/worker.js` (unit-testable without starting a real container; criteria in `runner/test/recall-wiring.test.js`). Four disciplines: ① **the port `capabilities.ports.recallProvider` uses the `fold` slot, and the port is taken from the `fold` slot of the container's `config.json`** (source changed by 261204-10): the `fold` slot is **not in the heartbeat downlink** (`parseHeartbeatModels` in `runner/lib/llm-models.js` only iterates `main`/`embedding`/`vision` ⇒ `msg.models?.fold` is always undefined), but it **is in `config.json`** (portal's `src/materializer.js` `renderConfigJson` materializes `slots: { default, audit, fold }` into `<home>/.erix/config.json`, and this file is exactly what the worker reads) ⇒ the correct way to get it is `await modelProvider.resolve('fold')` at the call site (**the same provider instance and the same file as the main provider**, not `msg.models.fold`), and the port is then built with `createOpenAIProvider({ endpoint, apiKey, model, timeouts })` — **the same construction path as the main provider**, with all three inputs taken from the fold slot's own row (never borrowing endpoint/apiKey from the main provider). `resolve('fold')` throwing (missing slot / file does not exist / invalid JSON; `runner/lib/model-config.js` throws on a missing slot and **never falls back to default**) is a **normal shape** (an old container or a hand-edited file may both lack this cell) ⇒ the call site wraps it in `try/catch` and only sets `undefined`: **do not throw to the run layer, do not add an event type, do not spam LOG** (an optional capability; missing it is not an error), and **never substitute main** (decision: `recallProvider` has no main-provider fallback). The port writes `capabilities.ports.recallProvider` only when it was actually obtained; not obtained ⇒ the key is not written and `recall_ask` is not mounted either. ② **`recallTimeoutMs` is hard-coded to `60_000`** (same family as `summarizerTimeoutMs`: if it is not given the engine injects nothing ⇒ "no timeout carried on each sub-call"); the context key for the recall sub-agent's "how many tool searches per call" (ticket 261204-12) is **not exposed and takes the engine default 6** ⇒ this site does not pass that key, and the conversion is `maxTurns = maxToolCalls + 4` ⇒ one `recall_ask` costs at most 6 + 4 = **10 model requests**. Four reasons: ① it is a **policy parameter** (the sub-agent's search depth), not an operations parameter — same family as the existing discipline "policy and folding parameters are not operations parameters, no env knobs", and an FDE admin has no information with which to judge "how many grep rounds my workstation should get"; ② it once was a runtime setting cell, but portal runtime settings have **no downlink line to the runner** (all five existing cells are portal's own knobs; the only pre-existing channel for a runner-side knob is the provisioner injecting env when it creates the container) ⇒ in the admin console it is "visible but unchangeable", and its own hint says "changing it produces no real effect" — **a fake input box is worse than not exposing it at all**, and that cell has been deleted (portal.md §4.21 is now **twenty-two cells**); ③ it is not a good cost lever: 6→4 saves only 20% of requests at the price of lower recall quality, and to really cut cost one should change the fold model slot or simply not mount `recall_ask`; ④ the old default of 4 was a made-up cost cap with **no measurement behind it**, and since it is not exposed there is no reason to deviate from the upstream default. (The deleted cell's constants/parse/validate/registry entries on the portal side and its description earlier in this document were withdrawn together with it; neither the `#392:context-strategy` section nor the whitelist in `runner/lib/compact-knobs.js` keeps this key.) ③ **a review run (`RUN_REVIEW_ONLY=1`) gets neither the tool, nor the port, nor the context key** (the same isolation discipline as the read-only trio), and it **does not even call `resolve('fold')`** (never touching config.json's fold slot) — the call site really running is already covered by a stub-modelProvider criterion (`runFoldSlotCallSite`, `recall-2`/`recall-3c`). **`record.recallEvidence` is not wired**: it is a field inside the round record (not the store layer), the engine has zero readers for it, and the host has no injection point, so writing it down would have to merge the record ⇒ violating the "`transcript_rounds.record` stored in full, verbatim" red line; cost: `recall_read`'s `evidenceRef` re-verification is available only in the round that received the ref.
8b. **Steering (steer): abort inside `onRound`, nowhere else** (issue #370). IPC `steer_arm` only sets `steerArmed = true`; `runToolLoop` gets one extra `onRound: () => { if (steerArmed && !signal.aborted) abortController.abort(); }`.
    - **Why precisely `onRound`** (source-verified against erix-agent 0.25.0; re-verify the line numbers against the version actually installed that day): `onRound` is **called with `await`**, and it fires **after this round's transcript has been persisted, before `round_end`** (`src/loop/orchestrator.js:4342`); while the round loop **checks for abort once at the top of each iteration** (`:3722`, the original wording of PR #291 must-fix 1: "records already completed for this round still get persisted, we simply no longer issue the next round's request for it"). One "round" in this engine = one provider call + its tool-call executions ⇒ aborting here yields exactly "all tool calls of the current assistant round have finished, before the next LLM call", **coinciding verbatim with pi's definition of the steer delivery point** (`pi-agent-core`'s `agent-loop.js` polls `steeringQueue` after each round's tool execution completes). **Zero upstream changes**: erix-agent does not need an added input port.
    - **Two engine red lines** (both pits were already stepped in, step in no more): ① **throwing is not control flow** — since #173 a throwing observer callback only records one diagnostic and the run continues (`onRound` especially so); the only accepted way to stop is `signal.abort()`; ② **you must not park inside `onRound` waiting for the next input** to impersonate an input port — `onRound` is awaited, so parking silently wedges the run, gambling the 90s lease (§6.1) and the F6 silent watchdog (#288 `watchdog_silent`). Therefore this callback **returns synchronously, zero await** (pinned by a source-level test, `portal/test/queued-inputs-wiring.test.js`).
    - **Every run must reset the flags**: the worker process is reused by agentd for the next run (another `run_start`), and a missed reset of `steerArmed` / `steeredThisRun` = the previous run's steer also stops the next run.
    - **Terminal presentation**: after the abort the engine throws upward → §6.3-9's `buildFailureEnvelope({err, aborted, steered})` adds `detail: 'steered'` to `termination` (**`reason` stays `aborted`, and never introduce a new reason** — the value domain is defined by the engine, the portal.md §5.3 backward-compatibility red line). The front end keeps the terminal row neutral and suppresses "retry the previous one" accordingly (the user has already steered; retrying is a step backwards).
    - **⚠ Operational pitfall** (same shape as 5b / 1b): this logic is entirely in the **worker process** ⇒ you **must rebuild the FDE image and `docker rm -f` every `fde-*` container** for it to take effect; an old container that receives `steer_arm` treats it as an unknown IPC type and ignores it ⇒ the symptom is "steer was pressed, the run still ran to natural end, and the steering message came out only after the terminal state" (functional degradation, no error).
9. **End**: resolve → `run_finished {ok:true, termination, usage, rounds, final_text}`; reject → `run_finished {ok:false, termination, error, usage, rounds}`, with **`termination` passed through verbatim as the object the engine hung on the error** (issue #212: the engine's failure/abort paths go through `fail()` which throws, and `annotateTermination` stuffs the complete termination into `error.termination` — `erix-agent/src/loop/termination.js:74-91`); only when the engine gave nothing do we fall back to `{reason: aborted ? "aborted" : "failed"}`. **Since erix-agent 0.18.0 (upstream #180)**: the same error object also carries `usage`/`rounds` shaped like the normal return value, so the failure/abort branches no longer hard-code zero values either — `buildFailureEnvelope` passes through `err.usage ?? {input_tokens:0, output_tokens:0}` / `err.rounds ?? 0` verbatim (falling back when the engine attached nothing, without throwing); a terminal outcome with `reason === "failed"` additionally carries the additive field `errorCode` (upstream #176, value domain defined by the engine). Hence `reason` can be `failed` **or** `persistence_failed` (the latter additionally carries `operation`/`phase`/`sideEffect`: the run snapshot / `markRunState` never reached disk, so crash recovery may repeat side effects). `error.code` = signal already aborted → `aborted`, otherwise `err.code ?? "failed"`; `error.retryable` = `err.retryable === true` or the code belongs to upstream's retryable code set (`timeout` / `rate_limited` / `server` / `disconnect` / `checkpoint_failed`, see portal.md §6.4; the old code was a half-length list that recognized only two values). Implementation and unit tests: `runner/lib/termination.js` + `runner/test/termination.test.js`; the race fallback (signal already aborted but the engine supplied the default value `failed` → still presented as `aborted`, preserving the existing stance that "stop" = finished) is described in §5's terminal state and in the `state` decision of `runner/agentd.js`. (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)

### 6.4 Exception paths (who owns each step)

> Under plan B (re-claim with the same run_id), a crash (worker/agentd/container/network partition) uniformly goes through "release/reaper → re-claim → resume" and **does not go straight to a terminal state**; a real terminal state is triggered by `attempts >= max_attempts` or by a non-retryable error (§6.5).

| Scenario | Detected by | Convergence path | Owner |
|---|---|---|---|
| Preparation after a successful claim fails (project directory/fork) | agentd | `POST /release` → if `attempts < max_attempts` back to `pending` to be claimed again (**attempts unchanged**); `attempts >= max_attempts` → `done` + runs `failed(max_attempts_exceeded)` | agentd reports, portal re-queues |
| worker crash (run in progress) | agentd (unexpected code on the `exit` event) | agentd `POST /release` (reason=worker_crashed) → immediately re-claim the same run (`attempts++` at claim time, `resume:true`) → the new worker continues from the checkpoint (§6.5) | agentd (release + re-claim) |
| agentd / container crash | portal (3 missed heartbeats = 45s ⚠️) | `containers` treated as `exited`; after the 90s lease expires the reaper (A1/A2): `runs.status='cancelling'` → queue `cancelled` + runs `finished` (aborted); otherwise `attempts < max_attempts` → the claimed row goes back to `pending` (**attempts unchanged**); `attempts >= max_attempts` → `done` + runs `failed`. After the container restarts (Docker `unless-stopped`) a new agentd re-claims and continues with `resume:true` | portal (reaper) + Docker (restart) + agentd (re-claim) |
| **stop arrives while running + container dies (cancelling)** | portal (lost heartbeat) + reaper | the user already stopped (`runs.status='cancelling'`) but the container died before the worker aborted: after the lease expires the reaper **never sends it back to pending to continue running**, it goes straight to queue `cancelled` + runs `finished` (`termination.reason='aborted'`, A2). This is the only exception to "the converger of cancelling is always the runner" — the runner is dead, and portal is the sole converger | portal (reaper) |
| re-claim double-write protection | portal | the old `claim_token` is invalidated → any write request from the old agentd (if it revives) gets `409 lease_lost` / its heartbeat gets `lease_lost` → it aborts locally and drops its buffer and spool | portal enforces |
| Container rebuild | portal (offboarding/rebuild workflow) | the old token is revoked and a new token is injected into the new container; a run in progress goes through lease-expiry re-claim (same as above); **claiming is routed by user_id** (the new container of the same user can claim, §4.2) | portal |
| Old worker's side effects after losing the lease | — (see §6.5 "side-effect policy") | DB state writes are rejected by fencing; external side effects (shell/network/LLM) cannot be physically terminated by the platform (principle four), and are isolated by attempt boundaries + audit markers | portal marks + agentd best-effort abort |
| stop arrives before claim | portal | **one step to the end state (#277)**: within the same transaction `runs → finished` (`termination.reason="aborted"` + `detail="cancelled_before_start"`) and the queue row → `cancelled` (lease fields cleared); **it does not pass through `cancelling`** — the semantics of `cancelling` are "already executed, waiting for the worker to report a terminal state", and an unclaimed run has no worker that will report (the claim SQL excludes `cancelling`, terminal states can only be written via U2, and the reaper candidate set does not include it either; writing it in means a permanent wedge). The old stance "runs → `cancelling`, then portal converges it directly" is retired (its real-machine consequence: still `cancelling` after 20 minutes, session locked), model.md §2.1 | portal |

### 6.5 Choosing the crash-recovery approach (issue #8) ⚠️ pending decision-maker confirmation

> **A deliberate choice must be made first**: what happens to the old run after its lease expires. Following principles §3 (containers are cattle, state lives in the centre) and the existing claim/lease/resume mechanism, this document leans **Option B (re-claim the same run_id)**; Option A is recorded on file as the fallback.

| | Option A: no automatic resume (new run + `resume_from_run_id`) | Option B: re-claim the same run_id (**leaning**) |
|---|---|---|
| After a crash | the old run goes straight to `failed/container_exited`; the user creates a new run and explicitly passes `resume_from_run_id` | a new agentd (or the local agentd) re-claims **the same run** and continues running with `resume:true` |
| checkpoint query | must read the source run's checkpoint across runs (`WHERE run_id = resume_from_run_id`) | `WHERE run_id = $1` (the same run), no cross-run semantics |
| transcript resume source | the new run must load the source run's `transcript_rounds` as its own input → the adapter remaps across runs | `load(run_id)` = rounds of the same run, no remapping |
| event/attempt boundaries | a new run means a new event space, attempt semantics weaken | events, attempts and side effects all stay bound to the original run |
| Audit | one crash = two runs (failed + new), needing explicit linking | one crash = one run with multiple attempts, recorded per attempt |
| UI | the session shows two entries, "failed run + new run" | the session shows one run with an attempt counter ("attempt N") |
| User action | must resend manually (one extra step, error-prone) | the message is already queued, recovery is automatic and unnoticed by the user |

**Reasons for choosing Option B**:

1. **principles §3**: a run is the logical unit of "one user submission"; containers are cattle. A crash must not change the run_id, only "who is running it".
2. **Mechanism reuse**: the existing claim/lease/`claim_token`/`resume` were designed for re-claim in the first place (§4.2 ticket already carries `resume`); the checkpoint is one-row-per-run and `transcript_rounds` has `UNIQUE(run_id, round)`, both keyed by run_id, so Option B needs no cross-run remapping.
3. **The container-crash scenario is naturally B**: when the container dies the user message is already queued and there is no window of opportunity for "the user creates a new run" — re-claiming the same run is inevitable. Option A only holds in the worker-crash scenario (agentd alive); having both would split recovery into two paths.

**Impact on the run snapshot query contract (Option B)**: ~~`loadLatestRunSnapshot(run_id)` always reads a single row by this run_id~~ ——
**That method and U9 were retired on 2026-11-17 along with #640**; this paragraph only archives the reasoning behind Option B at the time; U9 returns `revision`, and on resume the worker continues counting from `revision+1` (§9.5). If the decision-maker switches to A, `runs.resume_from_run_id` (the source run) must be introduced, U8/U9 read and write the snapshot by the source run, and `load/recall` read the transcript by the source run — the column reserved for A **gets no DDL this iteration**; only the migration path for switching to A is recorded.

**Impact on audit and UI (Option B)**: `run_queue.attempts` increments on every claim; `audit_log` records `run.claim` / `run.lease_superseded` / `run.attempt_exhausted`; the run detail view in the UI shows "attempt N"; the `run_end` event payload carries `attempt`. **The price of Option B (A5 final)**: during crash recovery `runs.status` **stays `queued`/`running`**, and `running ↔ failed(attempt)` **never** appears — attempt-level failures are recorded only in `run_queue.attempts` + `audit_log` and **do not write `runs.status='failed'`**; a real run-level terminal `failed` is triggered only by exhausting `max_attempts` (`max_attempts_exceeded`) or by a non-retryable error (`checkpoint_failed` retries exhausted / `rate_limited`, §9.2 / model.md §2.9).

**Side-effect policy after losing the lease (gap #8)**:

- **Platform fencing can only block "state writes", not "external side effects"** — this is a direct corollary of principle four: shell/network/LLM calls happen inside the container, the platform has no network- or process-level means of enforcement, and an old worker may keep producing external side effects while partitioned.
- Isolation measures (best effort, not a physical guarantee): ① double-write protection (`lease_lost`) ensures every event/checkpoint/terminal-state write from the old worker is rejected, **so the truth is never polluted** (the transcript/event stream reflects only the attempt of the current lease holder); ② event `client_event_id` carries an attempt prefix, strictly dividing the new attempt's events from the old attempt's; ③ the portal writes `audit_log` (`run.lease_superseded`) on re-claim and the UI annotates "this run has had its lease change hands"; ④ after receiving `lease_lost`, agentd best-effort `SIGTERM/SIGKILL`s the local worker.
- **No promise to physically terminate the old worker** (impossible while the container is partitioned); if the container itself is already dead (rebuild scenario), side effects stop naturally. For contrast, what "no automatic resume" means under Option A: the old run goes straight to a terminal state, so there is no "old worker of the same run vs. fencing" problem, but the price is manual user intervention on every crash + cross-run checkpoint remapping.

### 6.6 Reclaiming run terminal-state artifacts (issue #64 R1, v1)

**Problem**: the worktree is burned after use (`cleanupWorktree`) and the run data directory is purged at the terminal state, so file artifacts delivered by the agent used to survive only in the chat history (issue #64 root cause R1).

**Capture timing and executor**: agentd captures **after the run's terminal state is confirmed and before the cleanup (`cleanupRun`, which includes archiving the run data directory)**:

| Path | Captured? | Notes |
|---|---|---|
| `onWorkerFinished` and U2 terminal convergence succeeds | ✅ | finished / failed / aborted (worker converges naturally) |
| `onWorkerFinished` and U2 returns `409 run_terminal` (idempotent hit) | ✅ | treated as terminal confirmation (repeat convergence of the same run) |
| stop path `onWorkerExit` (dropReason=`stop_request`/`stop_heartbeat`) | ✅ | the branch that reports aborted afterwards is terminal; cleanup proceeds as usual once capture completes |
| `lease_lost` / `revoked` / agentd shutdown | ❌ | not converged on this side; the run may continue under a new lease |
| worker crash → `releaseAndRequeue` (resume) | ❌ | the run is not terminal; the project directory is kept between attempts anyway |

**What is captured** (`runner/lib/artifacts.js`): a git repository (project directory) → `git diff HEAD` (including staged) → `diff.patch` plus snapshots of the new untracked files from `git status --porcelain` (`??`, collapsed directory entries expanded recursively); a non-git directory → a full file listing (excluding `.git`/`node_modules`/`.notes`). Packaged as a single tar.gz: `diff.patch` + `files/NNNNNN` (tar entry names are always short names, the real paths live only inside the manifest — both the read and the write side are spared longname/pax encoding) + `manifest.json` (`run_id / git / truncated / diff_bytes / files[{path,size,sha256,tar}]`). Cumulative cap on file snapshots **20MB** (adjustable via `ERIX_ARTIFACT_MAX_BYTES`); beyond the cap it truncates and marks it in `manifest.truncated` (never dropped silently). Empty change (no diff and no new files) → nothing is uploaded, matching the status quo (no row in the `artifacts` table = no artifact).

**Storage and reporting**: agentd uploads to the portal via U13 (`PUT /api/internal/runs/:id/artifact`, body = the tar.gz byte stream + `X-Sha-256`); the portal validates the size cap + sha + ownership (after the terminal state the lease has already been released → X-Claim-Token is **not** validated), writes to the persistent volume `ERIX_ARTIFACTS_ROOT/<runId>.tar.gz` (default `/docker/fde-station/portal/artifacts` — the **same path on the host and inside the portal container** (bind-mounted), deploy-contract §2.2 ④; tmp + rename for an atomic replace), and writes one row into the `artifacts` table (`kind='worktree_bundle'`, `manifest` jsonb — migration 0005; `UNIQUE(run_id, kind)` backstops idempotency, a duplicate upload gets 409 `artifact_exists` and **does not overwrite**).

**Retrieval**: `GET /api/runs/:id/artifact` (user-facing, admin or the run's owner; a non-owner gets 404 so existence is not leaked) streams the tar.gz back. **The front-end artifact view (R3) is not done this iteration**, it is a follow-up item.

**Failure semantics**: a capture/upload failure **must not block the cleanup** — a warn log plus the result `{ok:false}`, and the cleanup proceeds as usual; an upload returning 409 `artifact_exists` counts as an idempotent success (no overwrite).

---

## 7. Event paths and seq

### 7.1 End-to-end path

```
Engine callbacks (onEvent/onDelta/onReasoningDelta/onToolCall/onJudge; synchronous void, src/loop.js:1124-1126)
  │  <1ms
  ▼
worker in-memory queue (client_event_id = run_id:attempt:counter; overflow goes to the spool, §7.5)
  │  IPC event (drain loop)
  ▼
agentd batch buffer (triggered by whichever comes first: 250ms or 2KB ⚠️)
  │  POST /api/internal/runs/:id/events (at-least-once, unlimited retries)
  ▼
portal: assigns seq inside the transaction by incrementing chat_sessions.last_seq by 1, one row at a time
       → INSERT run_events (deduplicated by client_event_id)
       → after commit, in-process EventEmitter broadcast
  │  SSE (id: <seq>; portal.md §5)
  ▼
Browser EventSource (after a disconnect, replays using Last-Event-ID, portal.md §5.2)
```

### 7.2 Batch parameters

| Parameter | Value | Description |
|---|---|---|
| Time window | **250ms** (⚠️ pending confirmation by the decision-maker) | Flush when the window elapses, regardless of event count |
| Size window | **2KB** (⚠️) | Flush immediately once accumulated payload bytes reach the threshold (during a delta flood the actual batch interval is far below 250ms) |
| Per-batch cap | 200 events / 256KB | Keeps a single request from growing too large; the excess is split into multiple batches sent in order |
| Order | Within one run the worker increments strictly per `client_event_id` (`run_id:attempt:counter`) | The engine callbacks are themselves ordered; batching never reorders them; across attempts the attempt prefix is the boundary (§7.3) |

### 7.3 Idempotency and seq

- **at-least-once**: agentd acknowledges and deletes from its buffer only after receiving `200`; on any failure the whole batch is retried.
- **Idempotency key**: `client_event_id` (`run_id + ":" + attempt + ":" + monotonic counter`, generated by the worker). On the portal side, `INSERT ... ON CONFLICT (run_id, client_event_id) DO NOTHING`, and `stored` in the response is the number of rows actually inserted; duplicate batches are safe.
  - ✅ **Landed**: `run_events.client_event_id text` + `UNIQUE(run_id, client_event_id)` are already in schema.sql (§3 run_events / model.md §1.12); the earlier "column still to be added" TODO is deleted.
  - **attempt prefix (issue #8, no collision across restarts)**: `attempt` = which start this is (after claim, `run_queue.attempts`, delivered via ticket `run.attempt` / IPC `run_start.attempt`); `counter` increments from 0 within that attempt. After a re-claim, a new worker resetting the counter to zero still cannot collide with the old attempt — otherwise the old attempt's `run_id:0`, `run_id:1` would be discarded by the new attempt as duplicates.
- **Only the durable tier is persisted (issue #502)**: U3's delivery semantics (at-least-once, `client_event_id` idempotency, batches of 200 events, 202/207 responses) are **unchanged for all tiers**; what changes is the portal side's persistence surface — events with `eventTierOf(type) === EVENT_TIER_STREAM` are **not INSERTed and are not assigned a `seq`**, and go straight to SSE (the frame carries **no `id:`**, so the browser does not record fragments into `Last-Event-ID`). Zero change in protocol shape: the runner still sends as before, the `client_event_id` counter in `worker.js` still increments per event, and agentd still reads `data.stored`.
- **seq allocation**: the portal, inside **the same transaction**, runs `UPDATE chat_sessions SET last_seq = last_seq + 1 ... RETURNING` (model.md §1.6), allocating one per event only for the durable tier; `seq` therefore **is allowed to skip numbers** (fragments take no number + duplicate delivery burns numbers), and clients must not treat a skipped number as a lost event; `UNIQUE(session_id, seq)` backs this up (schema.sql §5 run_events). seq is produced only by the portal — worker/agentd never mint a seq themselves.
- **Gap detection (the criterion changed after #502: a skipped number is not a gap)**: the front end **must not** treat "`id` skipped a number" as a lost event or as a trigger to reconnect —
  `seq` is now allocated per event only for the **durable tier**; fragments take no number and redelivered batches burn numbers ⇒ skipping is **the norm** (see the item above in §7.3).
  There are only two real loss signals: ① a `event: resync` control frame that the portal sends on its own initiative (the pre-replay buffer overflowed, portal.md §5.1);
  ② the browser's own `EventSource` disconnecting and reconnecting (which naturally carries `Last-Event-ID`, replaying all events with `seq > lastEventId`).
  The reconnect cursor uses **the largest `seq` already received locally** (portal.md §5.1/#25 ruling). The portal's broadcast layer still pushes in seq order (when transactions commit out of order, events are reordered by seq before sending).
- **Reconnect replay**: the portal-side semantics are already defined in portal.md §5.2 (replay all events greater than `Last-Event-ID`); the container-side portal↔agentd channel has **no concept of replay** — events not yet acknowledged by agentd are held locally and continue being sent after reconnection.
- **Ordering semantics clarified (issue #8, resolving the contradiction between "out-of-order does not affect correctness" and "strictly increasing")**: the two refer to different things —
  - `seq` is the **session-global replay cursor**: allocated in **arrival order**, **monotonically increasing** (the basis for SSE `Last-Event-ID`),
    **skipping numbers is allowed since #502** (the stream tier gets no allocation + redelivery burns numbers, §7.3) — **"no holes" is no longer an acceptance criterion**;
    it is not the logical order within a run.
  - The **logical order** within a run is encoded by `client_event_id`'s `(attempt, counter)`.
  - "Out-of-order does not affect correctness" holds because: ① per-event `client_event_id` idempotent deduplication means duplicate or out-of-order arrivals produce no side effects; ② events are self-contained (no positional dependencies); ③ delivery discipline guarantees that all of attempt N's events are either acknowledged with 200 or discarded before attempt N+1 (§7.5/§7.6), so no cross-attempt out-of-order mixing exists in the DB. "Strictly increasing" holds only for the `seq` cursor; the two do not conflict.

### 7.4 Backpressure limits and emergency persistence

| Stage | Limit (⚠️ pending confirmation by the decision-maker) | Behaviour when exceeded |
|---|---|---|
| worker in-memory queue | 10000 events or 4MB | Overflow is written to the **spool file** (§7.5); after draining, spool is replayed first. **Note: this is only the event channel's emergency buffer, not a copy of the transcript** (D2' pure DB is unaffected) |
| agentd per-run buffer | 20000 events or 8MB | Exceeding the limit likewise lands in spool; the file is deleted only after spool retransmission finishes once the run has ended |
| agentd → portal POST | unlimited retries (§4.5) | the point that guarantees events are not lost; the terminal-state barrier is in §7.6 |

### 7.5 spool contract (event-channel emergency buffer, issue #8)

> **P1 implementation status**: P1 is an **in-memory buffer** (fixed window + backoff retry, `runner/agentd.js`); **spool persistence to disk is not implemented** — this section's disk persistence/fsync/`.ack` cursor/quota (`spool_full`)/startup-scan retransmission are the P2 contract; the directory permissions in `runner/README.md` and `user-space.md` are reserved ahead of time per the contract.
>
> spool is the **container-local delivery buffer**, not the truth (the truth is in `run_events`, tier ③); it is not a copy of the transcript (D2'). The in-container path aligns with the user-space materialization contract — **see `docs/design/user-space.md`**; this document pins it as `~/.cache/station/spool/<run_id>.jsonl` (= `/home/<user>/.cache/station/spool/`, mapping to the host `/docker/fde-station/users/<fde>/home/.cache/station/spool/<run_id>.jsonl`, a HOME bind-mount persistent volume), with user-space.md as the final authority.

| Item | Contract |
|---|---|
| Location and persistent volume | `~/.cache/station/spool/<run_id>.jsonl` (one file per run; inside the HOME bind mount, see user-space.md §2.4), **must land on a persistent volume** — after the container is rebuilt the spool is not lost, so a new agentd can scan and retransmit it |
| Format and append+fsync | append-only JSONL (one event per line, `{client_event_id, type, ts, payload}`); written with `O_APPEND`, and **each batch counts as persisted only after `fsync` (fdatasync)**, so a container/process crash does not lose the tail |
| ack cursor | each spool has a sibling `.ack` file recording the byte offset/line number of what has been acknowledged with 200, and it is fsynced after acking; on restart, retransmission resumes from the ack cursor. **Correctness does not depend on the ack cursor** — `client_event_id` idempotent deduplication makes retransmitting from 0 safe as well; the ack cursor is only an optimization to avoid duplicate sends |
| Corruption detection and repair | while scanning, parse each line as JSON; if the last line is incomplete (torn write), **truncate to the last complete newline** and discard the partial tail line (that tail line was never acked; run resume continues from the checkpoint, and the loss is limited to the crashed attempt's streaming events, not the truth); log a warning |
| Quota and filling up | per-run cap (e.g. 256MB) + per-container total cap (e.g. 1GB, ⚠️). When full: agentd stops accepting new events (the worker's in-memory queue keeps absorbing); if the in-memory queue is also full → the worker raises the `spool_full` error → the run fails (`spool_full`, retryable) — **events are never dropped silently; the failure is explicit** |
| Restart scan | when agentd starts it scans the `spool/` directory: corruption repair (truncation) → retransmit un-acked lines in order, file by file → **completed before claiming/starting any new run** (guaranteeing the old attempt's events enter the DB before the new attempt's) |
| Deletion timing | deleted only when both conditions hold: ① the run is terminal (finished/failed/cancelled) ② the ack cursor has reached EOF (everything acknowledged with 200). Spools of terminal runs are cleaned periodically by a background sweep; orphan spools (run_id does not exist / terminal for a long time) are swept the same way |

> The boundary with §7.4: spool buffers only the **event batches** not yet acknowledged with 200 by the portal (tier ③); the transcript (tier ②) and the checkpoint have no local copy (D2'). spool is not persisted to the DB (schema.sql §5 already notes "spool is not a DB table").

### 7.6 Sole producer of `run_end`, event batch ack, and the U2 terminal-state barrier (issue #8)

**Sole producer of `run_end` (decided, A4): portal synthesizes it from the U2 terminal state.**

| Option | Description | Trade-off |
|---|---|---|
| (a) worker emits the `run_end` event via U3 | worker reports the `runToolLoop` return value as a `type:"run_end"` event through the batched event upload | there is an ordering gap where "the `run_end` event arrives first, later events arrive after"; a worker crash "after sending run_end, before U2" leaves events without a terminal state |
| (b) portal synthesizes it from U2 (**decided**) | worker does not emit `run_end` events; portal **synthesizes** one `run_end` event inside the U2 terminal-state transaction (new seq, payload taken from U2's termination/usage/rounds/final_text) | terminal state + the `run_end` event **commit atomically in the same transaction**, no ordering gap; `run_end` is always the last event within a run |

Reason for choosing (b): the U2 terminal-state payload already carries `termination/usage/rounds/final_text` (§4.2 U2), so portal synthesizing it only means writing it as one seq-bearing event; a single writer and a single transaction eliminate the entire class of "events arrive after the terminal state" bugs. The worker side no longer produces `run_end` events (the engine's return value only feeds U2).

**Deterministic `client_event_id` and DB uniqueness (A4)**: the synthesized event's `client_event_id` is pinned to `run_id:final:run_end` (a namespace that does not collide with worker events' `run_id:attempt:counter`). schema.sql already has two backstops: ① `UNIQUE(run_id, client_event_id)` (replays with the same id are deduplicated with `ON CONFLICT DO NOTHING`); ② a partial unique index `UNIQUE(run_id) WHERE type='run_end'` (`run_events_run_end_key`) — **even if the client_event_id differs, each run has at most one `run_end`**.

**U2 terminal-state lock ordering (A4)**: portal executes the following in order inside the U2 terminal-state transaction — ① `SELECT ... FROM runs WHERE id=$1 FOR UPDATE` (locks the run row, serializing concurrent U2 / reaper / release); ② verify `X-Claim-Token` matches the current `run_queue.claim_token` (or take the reaper's portal convergence path, see the §6.4 cancelling exception); ③ write the `runs` terminal state (status/termination/usage/error/ended_at); ④ `run_queue → done` (or `cancelled`); ⑤ write back `messages` + `usage_ledger`; ⑥ allocate seq from `chat_sessions.last_seq` and `INSERT run_events` (`type='run_end'`, `client_event_id='run_id:final:run_end'`, `ON CONFLICT (run_id, client_event_id) DO NOTHING`). Step ⑥ has the largest seq, which makes `run_end` always the last event within a run.

**Event batch ack (U3)**: the U3 response `200 {stored, seq_first, seq_last, stream_forwarded}` is the "batch ack" = the batch of events has been accepted by portal (the last key is a count that is **additive since #502**). **Since #502 "accepted" no longer means "persisted row by row"**: the durable tier = already INSERTed and assigned a seq; the stream tier = already forwarded to the browser and put into the in-process accumulator (not persisted, consumes no seq, so it gains no durability guarantee here — its durability is cashed out by **`partial_text` in the terminal `run_end` payload** (shape M: merged into that existing row, no new event row) or by a `messages` anchor). The ack semantics (advance the spool cursor only on `200`) are unchanged. agentd advances the spool ack cursor and deletes from the buffer only after receiving `200`.

> **There are two causes for `stored` being smaller than the requested count; do not explain it only as an idempotent hit (#502)**:
> ① **Idempotent hit** (the traditional meaning): some `client_event_id` values in the batch already exist, `ON CONFLICT DO NOTHING` skips them ⇒ still `200`, not an error;
> ② **the stream tier is not counted into `stored` even when forwarding succeeds**: `stored` means **rows actually persisted**, and fragments are never INSERTed at all ⇒
>   a batch made up entirely of fragments can report `stored: 0` and be perfectly normal. Seeing it "smaller than the requested count" on its own supports no conclusion,
>   **to tell the two causes apart, read the additive `stream_forwarded`** (it counts only fragments that were **actually forwarded**; the fragments of a duplicate delivery are
>   blocked by the accumulator's first-observation deduplication ⇒ it is 0, and this is the **only** fragment-level dedup signal left after #502, portal.md §9.4a).
>   **the runner does not read it today** (the debug log line at `runner/agentd.js:725` reports only `stored` and `count`), and old agentd does not read it either
>   it keeps working as before ⇒ **zero change to the protocol shape**; it is written only so that "why is `stored` smaller than the count" is directly visible when troubleshooting.
>
> batch ack is an "accepted" confirmation (for the durable tier = already persisted), **not a "pushed to the browser" confirmation** — the SSE push is a derived action portal takes after persisting (portal.md §5).

**U2 terminal-state commit barrier**: before sending the U2 terminal state, agentd must satisfy: ① every event batch of that run has received `200` (batch ack complete, including spool retransmission); ② all store calls (U5–U7 + run-state; **U8/U9 are retired, #640**) have completed. On the portal side, inside the U2 terminal-state transaction: set the runs terminal state + `run_queue → done` + synthesize the `run_end` event (largest seq) + write back messages + usage_ledger. The terminal state is immutable; any later U3/U5/U10/state write → `409 run_terminal` (§4.5; U8 is retired, #640) — that is, the terminal state is the hard barrier past which events/checkpoints are no longer accepted. The `run_end` event payload carries `attempt` (so the UI can label which attempt it was).

---

## 8. Typewriter effect

### 8.1 Division of labour

| Side | Responsibility |
|---|---|
| server | **does not stream character by character**: delta events go through the §7.2 batching (250ms/2KB); SSE passes the events inside a batch through unchanged |
| frontend | after receiving a batch of `assistant_delta` it runs a **local character-by-character animation** (20–30ms/char ⚠️); once the animation queue backlog exceeds a threshold (e.g. 200 chars) it automatically speeds up / skips ahead to catch up, avoiding "the model has finished speaking but the screen is still typing" |

> Rationale: the human eye already perceives smooth output at 3–5 chars/100ms as "real-time typing"; the extra latency introduced by the server-side 250ms batching is absorbed by the frontend animation queue, and total traffic drops by an order of magnitude (deltas merged into batches).

### 8.2 End-to-end latency budget table (first character reaching the eye)

| Segment | Budget | Basis |
|---|---|---|
| engine `onDelta` → worker queue | <1ms | in-process function call (the `src/loop.js:610` callback) |
| worker → agentd (IPC) | 1–2ms | fork channel, same host |
| agentd batching window | 0–250ms | §7.2 (average ~125ms) |
| agentd → portal POST | 2–10ms | same host (loops back via Traefik host:443 to the portal loopback `127.0.0.1:8080`) |
| portal persist + broadcast | 2–10ms | single transaction + EventEmitter |
| SSE → browser | 5–50ms | intranet / VPN |
| **server subtotal** | **≈140–320ms (p50 ≈ 150ms)** | — |
| frontend animation | 20–30ms/char, queue-adaptive speed-up | visual layer, does not block rendering of later batches |

> Compared with the "push every character directly" option: the first character is ~120ms faster, but SSE message volume is ×50 (one message per character), and DB write amplification scales by the same factor. **Batching + local animation trades ~120ms of imperceptible latency for an order of magnitude of load**; the trade-off holds ⚠️.

---

## 9. store adapter contract (HTTP variant, D2')

### 9.1 TranscriptStore methods → internal endpoint mapping (0.14.0)

The worker-side `TranscriptStore` implementation = **IPC client** (`store_request` → agentd → internal endpoints); agentd is a stateless forwarder (it adds `Authorization` + `X-Claim-Token`). As of 0.14.0 only `appendRound` and `load` are required; every other method below is an optional capability a Station may implement, and `loadRunStateStatus` is a host extension rather than an engine contract. (**retired in issue #1347 slice B**: since erix-agent 0.42 (upstream #1261 stage 2-d) the engine no longer reads/writes run-state — `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and all six `/runstate*` endpoints were deleted together, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`; `runs.run_state` itself stays and now only carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`.)

> ⚠ **erix-agent 0.33.0 (issue #530 / upstream #838) makes two factual changes to this table (the table body is left untouched for now; see the rationale below)**:
> ① **The `saveRunSnapshot` / `loadLatestRunSnapshot` rows are no longer called by the engine as of 0.33.0** (run snapshot retired,
>    recovery relies on the ledger alone) ⇒ those two rows, the `ipc.js` allowlist, the agentd routes, the two portal internal endpoints and
>    the snapshot table were **dead code** at that point (no error is raised, but nobody calls them). What #530 settled on is **D1: touch nothing** (strip the declaration first,
>    retire the implementation itself in a separate ticket) ⇒ **that "separate ticket" has landed: issue #640 deleted the two rows, the `ipc.js` allowlist, the agentd routes,
>    the four portal internal endpoints and that table (migration `0041` DROP), the whole way**. The two snapshot-method rows in the table body below
>    therefore **survive only as history** (they are kept so names in old logs / old archives still line up) and are no longer part of the method surface.
> ② **The capability name `runSnapshot` has been deleted from the upstream contract suite** (checked now against 0.33.0 `test/contract/transcript-store.js`:
>    `OPTIONAL_CAPABILITIES` now holds only `runState` / `runStateStatus` / `rawRows` / `fastPathProbes`)
>    ⇒ the `optionalCapabilities` list in `runner/test/store-contract.test.js` has dropped `runSnapshot`
>    (declaring it again would trip 'not in the OPTIONAL_CAPABILITIES list'); `runState` / `runStateStatus` keep being declared.
>    ⚠ Only the **declaration** was stripped, not the capability itself (see ①: the method body is still there, D1).

| store method | IPC `method` | internal endpoint | persistence | idempotency semantics |
|---|---|---|---|---|
| `appendRound(runId, record)` | `appendRound` | U5 `PUT .../transcript/rounds/:round` | `transcript_rounds` | `UNIQUE(run_id, round)`; the body carries `dedupKey`, and on a portal-side conflict → `200 {inserted:false}` (aligns with upstream dedupKey semantics: `src/store/file.js:51-56`/`167`) |
| `load(runId)` | `load` | U6 `GET .../transcript` | reads `transcript_rounds` ascending by `(round, append_seq)` (#338's real keyset cursor + agentd paging to pull the full set) | read-only; **read-side folding must run before returning** (`runner/lib/transcript-fold.js`, #351: upstream 0.23 folding message rows back into round rows is **the store's `load()` responsibility**, the engine only calls `foldLedgerMessages` and does no carrier folding) |
| `loadRawRows(runId)` (**#501**) | `loadRawRows` | **same U6** (shares agentd's `fetchAllTranscriptRecords` with `load`, no new endpoint) | same as above, but **no read-side folding** | read-only; **runner-side caller = resume's anchor probe** (`resume-manager.js:889-892`, looking for the first shard row of `partOf` among the persisted rows) — the pre-written half-row (the MISS branch of `append-user-turn.js:310-313`, #714/#765 settling dangling `tool_use`) runs inside the portal process and does not go through this file ⇒ a missing case falls through to the `default` at the end of the switch and throws `unknown store method` (the whole resume dies, worse than an absent probe)|
| `recall(runId, from?, to?, pattern?)` | `recall` | U7 `GET .../transcript/recall` | reads `transcript_rounds` (including `folded_payload`, aligning with upstream's 'folded originals belong to the archive too' `src/store/file.js:252-261`) | read-only |
| ~~`markRunState(runId, state)`~~ | ~~`markRunState`~~ | ~~`PUT .../runstate`~~ | **retired (issue #1347 slice B)**: deleted together with the run-state snapshot channel (erix-agent 0.42 #1261); valid internal auth on the old `/runstate*` paths gets `404 not_found`. The worker's `running` signal still travels over U2 `PUT .../state` (host lifecycle, not a store method) | — |
| ~~`saveRunSnapshot(runId, snapshot)`~~ | ~~`saveRunSnapshot`~~ | ~~U8 `PUT .../checkpoint`~~ | ~~snapshot table~~ | **deleted in full along with #640** (the 0.33.0 engine no longer calls it). Historical semantics for reference: single-row latest-only overwrite write + revision CAS, `seq` is local metadata only |
| ~~`loadLatestRunSnapshot(runId)`~~ | ~~`loadLatestRunSnapshot`~~ | ~~U9 `GET .../checkpoint/latest`~~ | same as above | **deleted along with #640**; recovery relies on the ledger alone (`transcript_rounds` + `transcript_recovery_rows`) |
| ~~`saveRunState(runId, runState)`~~ | ~~`saveRunState`~~ | ~~`PUT .../runstate`~~ | **retired (issue #1347 slice B)**: deleted with the snapshot channel; old `/runstate*` paths get `404 not_found`; `runs.run_state` stays as the host-knob carrier | — |
| ~~`loadRunState(runId)`~~ | ~~`loadRunState`~~ | ~~`GET .../runstate`~~ | **retired (issue #1347 slice B)**: deleted with the snapshot channel; old `/runstate*` paths get `404 not_found` | — |
| ~~`loadRunStateStatus(runId)`~~ | ~~`loadRunStateStatus`~~ | ~~`GET .../runstate/status`~~ | **retired (issue #1347 slice B)**: deleted with the snapshot channel; old `/runstate*` paths get `404 not_found` | — |

> **`load()` folding semantics (issue #351)**: since upstream 0.23.0's 'one message per persisted row', **read-side folding belongs to the store** (`host-consumer-contract.md:2405-2409`: `foldMessageRows` is called by the `load()` of both built-in stores, file and memory; :2442: a host reading the ledger must go through `load()`). The engine's `resume-manager` only calls `foldLedgerMessages` (welding `partOf` shards back into the original message) and **does no carrier folding**, and its `seq` seeding (`resume-manager.js:239-241`) targets precisely 'folded output'. This site's adapter used to pass the raw rows straight through ⇒ an `:input:` row could land between a `tool_use` and its late-arriving `tool_result` (real specimen `index 56`), and a chained `partOf` split an aggregated result into two (`index 81`) ⇒ the session is **permanently** `invalid_messages`. ⇒ folding hooks in at `runner/lib/store.js#load`, **and must hook in after the full set has been pulled** (agentd already aggregates the cursor pages): hooking it inside a single page of the portal's paginated endpoint would miss folds whenever 'one round spans two pages' (same root as #338). The rules share one source with the display-side copy, and the `SHARED-FOLD-CORE` regions on both sides are pinned byte-for-byte by `runner/test/store-load-fold.test.js`.
> **run-state snapshot channel retired (issue #1347 slice B)**: erix-agent 0.42 (upstream #1261) stopped reading/writing run-state; `markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` and the six `/runstate*` endpoints were deleted, and `chat_sessions.engine_run_state` / `engine_run_state_status` were dropped by migration `0077`. `runs.run_state` stays and carries the host knobs `host_max_rounds` / `host_review_only` / `host_coach`; the U2 `/state` lifecycle/terminal route is live.
> **recall (retired in 0.8.0)**: the engine no longer calls `store.recall`, and the worker no longer registers the recall tool either (archive retrieval went back to the note workflow: note_list → note_read); the U7 endpoint and the adapter method are kept (the existing assertion surface and read-only compatibility, not orphans).
> **where notes are persisted (issue #46 → **#392 part B**)**: NotesStore no longer lands in the run workspace (the run worktree, before the D8 revision).
> **as of 0.10.0** it moved to the run data directory `<home>/runs/<runId>/notes/` (logical-run scope, kept across attempts);
> **with #392 part B the scope is lifted one more level, to the session**: `<home>/sessions/<safeSessionScope(sessionId)>/notes`
> (`runner/lib/run-data.js:75`), so **every** run of the same session sees the same notes directory and the same `scopeRef`
> ⇒ visible across runs (under the old semantics 'one user message is one run' ⇒ notes were naturally inert).
> the directory is pre-created by agentd before RUN_START using `prepareSessionNotesDir` (agentd runs as 1001 / the worker as 1002,
> a 755 directory created by 1001 is not writable by the worker), and it is passed downstream through `notes_dir`; **it is not cleaned up at the terminal state** (cleaning it up would kill the cross-run semantics),
> it is also **not covered** by either of the two sweeps, `runs/` 24h and `runs-archive/` 168h — reclamation belongs to the **session lifecycle**
> (portal deletes the directory along with the session); do not hook it onto the run sweep.
> `sessionId` passes a whitelist before being persisted (`[A-Za-z0-9._-]{1,128}` and no `..`), otherwise it degrades to `sess-h-<sha256 first-24-hex>`.
> Degradation: no `session_id`, or pre-creation fails ⇒ fall back to `<home>/runs/<runId>/notes` (run scope, the old semantics) + warn.
> See the 0.10.0 migration and #392 part B for details.

> `saveCheckpoint` / `loadLatestCheckpoint` are the pre-0.13.0 names; the Station adapter exposes only `saveRunSnapshot` / `loadLatestRunSnapshot` to the 0.14.0 engine, while the internal `/checkpoint` HTTP path stays in use as a protocol detail.

### 9.2 checkpoint retry wrapper: compensation under fail-closed semantics

D2' pure DB means portal/DB instability propagates straight into the engine's fail-closed (a failed write before/after tool execution → throws `checkpoint_failed` and the task fails outright: `src/loop.js:1249-1255`, `:1317-1322`). Per spec §9.3-2 and host-upgrade-guide §1-4, **the adapter must wrap retry**:

| Item | Strategy (⚠️ parameters to be confirmed) |
|---|---|
| retry count | 3 times (not counting the first attempt) |
| backoff | 1s → 2s → 5s (exponential, ±20% jitter) |
| retryable errors | network errors, 5xx, 429; `checkpoint_failed` is semantically retryable (spec §9.3-2) |
| non-retryable | 4xx (other than `validation_failed` / `lease_lost` / `run_terminal`) → throw straight through |
| exhausted | the error passes through to the engine → ~~`checkpoint_failed`~~ → run fails; for the user-facing wording see portal.md §6.2 ("progress was not lost, you can resend to continue"). ⚠ **Time boundary (erix-agent 0.33.0 + this site's #640)**: what this retry now serves is **ledger writes** (`appendRound` / `saveRunState` / recovery rows); `checkpoint_failed` remains in the retryable value domain only as **an error code of legacy records** (`runner/lib/termination.js` states the reason), and new runs no longer produce it **retired (issue #1347 slice B)**: endpoint/method deleted ⇒ valid internal auth gets 404 `not_found` (not 405/500); the `runs.run_state` column remains (host knob carrier) |

> ⚠ **The A3 passage below is the historical wording** (run snapshot retired since erix-agent 0.33.0, table dropped by this site's #640):
> The sentence itself stays, because **legacy records carry it in their `runs.error_code` / `termination.errorCode`**, and retry decisions must be read against it;
> but the same class of failure in a new run is now called `persistence_failed` (it records a failed ledger write).
>
> **A3 final: `checkpoint_failed` is a terminal state and does not auto re-claim**. It originates in the worker (`runToolLoop` throws fail-closed, passed through after the adapter's 3 retries are exhausted), and is reported through agentd U2 as terminal `failed` (`error.code='checkpoint_failed', retryable=true`); it is **not** a process crash, so it does not go through the release/re-claim of §6.4 — while the storage outage persists, re-claim only replays the same spot. On recovery the checkpoint taken is **the latest persisted one** (`snapshot+revision` returned by U9); the failed save never landed in the DB and does not change the snapshot table's `revision`; it requires "storage recovered + user resends" (no cross-run resume this period, Plan A not done). For the complete wording see model.md §2.9.

### 9.3 transcript round idempotency

- the worker appends exactly once per round; retries resend over IPC with the same parameters, and the portal side keeps the double safeguard of `UNIQUE(run_id, round)` + `dedupKey`.
- `folded` rows and original rows share the `(run_id, round)` key space: after fold the original round is updated in place with `folded=true` + `folded_payload` (an `UPDATE`, not a new row), and the archive stays complete and is not deleted (spec §9.2, model.md §1.10).

### 9.4 the cost and the boundary of D2' (on record)

Spec §9.3 once strongly recommended local file first + async DB replication to absorb central DB jitter; after D2' ruled **pure DB with no file replica**:

- central DB jitter lasting longer than ~8s, the retry window, **kills the task in flight** (`checkpoint_failed`). Why the cost is accepted: the DB and the portal share the same host machine (spec §14), so the jitter window is small; **after failure it is a terminal state, requiring storage recovery + user resend, a new run — no auto re-claim** (A3 final, §9.5/§15-16; while the jitter persists re-claim only replays the same spot).
- the spool file of §7.5 **is not a transcript replica**: it only buffers the SSE event stream, layer ③; layer ② transcript has no local copy, and D2' semantics stay intact.
- all prerequisites of resume — the **ledger** readable; ~~checkpoint pairing~~ retired by #640 — live in the DB; after the container is rebuilt a new worker reads them back through the portal, so principle three holds.

### 9.5 checkpoint monotonicity (revision CAS, issue #8)

**The problem**: U8 once accepted `seq` but never persisted it, and the single-row overwrite write carried no version constraint → **a late-arriving stale snapshot overwrites the newer snapshot** (when partitions/retries deliver out of order).

> ⚠ **This whole subsection is retired by issue #640** (the snapshot table was already DROPped by migration `0041`, the U8/U9 endpoints were deleted). It is kept because
> the phrasing "revision CAS" is still referenced in the old ledger, old event payloads and old runner logs — it is a **historical reading**, not the current state.
> The truth about monotonicity now lives on the ledger side: `transcript_rounds.append_seq`, migration 0016, and `run_events.seq`.

**The rule (historical)**: back then the snapshot table added `revision bigint NOT NULL DEFAULT 0` (a monotonic CAS version); a U8 request carried `revision` (the worker increments it per run starting from 0), and the shape the portal persisted was:

```sql
-- historical shape; the table was dropped by 0041, and the original DDL text is in deploy/migrations/0006-session-transcript.sql
INSERT INTO <snapshot table> (run_id, snapshot, revision, updated_at)
VALUES ($1, $2, $3, now())
ON CONFLICT (run_id) DO UPDATE
  SET snapshot = EXCLUDED.snapshot, revision = EXCLUDED.revision, updated_at = now()
  WHERE <snapshot table>.revision < EXCLUDED.revision;  -- a stale revision updates 0 rows → 409 checkpoint_stale
```

- **a stale snapshot is rejected**: when `revision <= current value` the `DO UPDATE ... WHERE` does not match — 0 rows updated → portal returns `409 checkpoint_stale`; on the worker side this counts as "this snapshot is already stale", **no retry**, keep going with the latest as the truth.
- **retry safety**: a retry with the same revision is also rejected, `<` does not hold, but the semantics are equivalent — for `checkpoint_stale` the portal may return either `200` (an idempotent hit) or `409`, and agentd does not retry (aligned with §4.5).
- **the relation to `seq`**: `seq` remains **caller-local metadata, not persisted**; in implementation its value may equal the revision — the worker uses one local counter to serve both — but **authoritative monotonicity is guaranteed by the DB's `revision` column**, and `seq` carries no binding force at all.
- **resume keeps counting**: after a re-claim the new worker first reads the current `revision` back through U9, and its local counter continues from `revision+1` (§6.3-5), avoiding the count from 0, which the CAS would wrongly reject; if there is no checkpoint, i.e. U9 returns `204`, then the count starts from 0 instead.
- **the relation to attempt**: `revision` is the checkpoint snapshot's **continuous monotonic version across attempts**, within one run, while `attempt` is the number of starts; the two are independent — a checkpoint never falls back because attempt resets, so after a re-claim one must keep counting rather than clear to zero.

---

## 10. Approval relay sequence

### 10.1 Happy-path sequence

```
FDE browser        portal                agentd               worker (inside executeTool)
     │              │                     │                     │
     │              │                     │◀── approval_request │  tool call hits the approval policy (judged / high-risk)
     │              │◀── U10 POST ────────│                     │  the worker's await suspends
     │              │    /approvals       │                     │
     │              │ creates an approvals row (pending)│         │
     │◀─SSE judge───│  (the judge event has already flowed through the event channel, portal.md §5.3-12)
     │  approval card appears│              │                     │
     │──POST /api/approvals/:id {decision}│                     │
     │              │ writes decided_at ──┤                     │
     │              │──SSE approval_decision────────────────────▶│ (fast channel)
     │              │                     │── approval_decision ▶│  resolve await
     │              │                     │                     │  approved → execute the tool
     │              │                     │                     │  denied   → return a tool_result "it has been denied"
     │              │◀── event stream continues│◀──── event ─────────│
```

- **How `denied` surfaces**: the worker does not throw; instead it returns "this tool call was denied by the FDE" to the engine as tool_result text, and the model decides whether to take another route or wrap up -- so a single denial does not blow up the whole run.
- **Decision via two channels**: SSE `approval_decision` is the primary one (real-time); while the worker is suspended, agentd polls U11 every **5s** (⚠️) as a fallback (so an approval does not deadlock when SSE drops). Whichever arrives first takes effect.
- **Timeout**: suspended for **10 minutes** (⚠️) with no decision → the worker side **treats it locally as denied** (decided by agentd, no portal cooperation needed); the portal-side approval reaper **synchronously moves the approval `pending → expired`** (writes `expired_at`; the authoritative audit state "timed out, undecided", portal.md §9.10 / topology.md §4-L6, issue #10). Late decision: clicking decide after `expired` → `409 approval_expired` (not accepted, state unchanged, writes audit `approval.decision_late`); when U11 polling sees `expired`, agentd converges as denied (the run has long since continued).

### 10.2 Edge cases

| Case | Behavior |
|---|---|
| **User offline** | the approval stays `pending`; the worker is suspended waiting but **both worker/agentd are alive** → heartbeats keep renewing the lease as usual, the run is not re-claimed; the 10min timeout → denied → the run continues (the model receives the denial feedback) |
| user stops mid-approval | SSE `stop_request` → agentd sends `abort` and at the same time resolves the suspended approval as `denied` → the engine converges via abort (`aborted`) |
| the FDE clicks the approval only after the run is already terminal | portal accepts the decision and writes the audit entry; on the agentd side there is no waiter, so it ignores `approval_decision` (idempotent) |
| a suspended approval exists when agentd restarts | the run itself has already been re-claimed + resumed; the approval is still `pending`, and if the resumed run executes the same tool again it **creates a new approval row** (`UNIQUE(run_id, tool_call_id)` conflict → portal returns the original row as `200 {approval_id}`, and the original row's decision keeps being awaited) |

---

## 11. Credentials and security model

### 11.1 Credential inventory inside the container (the complete list)

| Credential | Location | Holding process | Notes |
|---|---|---|---|
| **per-container token** | env `ERIX_STATION_TOKEN` (injected by portal when the container is created) | **agentd only**; stripped from the env when the worker is forked (the FDE has a shell, and under the same UID it can read agentd's `/proc/<pid>/environ` -- an "FDE self-harm" residual risk, see §11.2) | the container's one and only platform credential (D1'); revoking it yields `401 token_revoked` + SSE `revoke` |
| LLM gateway virtual key | **does not exist inside the container** (H-B D-4); the real virtual key exists only in the host Traefik dynamic configuration (600, writable by portal, read-only for Traefik) | **no process can read it**; Traefik injects `Authorization` based on the source subnet | carries quota / model allowlist / revocability (the credential red line of spec §11.3 mode C); **it is not a platform credential** |
| git credentials (token) | platform-managed: admin write-through to the **platform-exclusive** `platform/git/credentials` (ro bind → `/run/erix/git/credentials`, #399, user-space §4.1.1); FDE-configured: the container writes its own `~/.git-credentials` | the Git-consuming process (image's `/etc/gitconfig`: the fill-only helper reads the platform copy and is ordered first, `store` reads the FDE copy and answers as fallback) | never enters the DB, platform logs, or audit payloads; never delivered via environment variables; inside the container the platform copy is **read-only at mount level**, so git's 401-erase cannot write to it |
| DB credentials | **none** | — | D1': portal is the only business writer into Postgres |
| docker.sock | **not mounted** | — | invariant 1 |

> **Zero real LLM credentials inside the container (H-B D-4 red line; issue #8 cleaned up the outdated descriptions)**: the container config (`~/.erix/config.json`) holds only a **placeholder key** + `endpoint=https://llm.<base>/v1`; **no real LLM key exists, there is no `ERIX_API_KEY_FILE`, and there is no separate key file** -- the real-credential code paths of `erix-agent` such as `apiKeyFile` / `resolveApiKey` / `createEnvModelConfigProvider` / `createStaticModelConfigProvider` are **never used** under H-B (§1.3/§6.3). The real virtual key exists only in the host Traefik dynamic configuration (600), and Traefik injects `Authorization` based on the source subnet. Any description of the form "the key file is injected into the container / `ERIX_API_KEY_FILE`" counts as outdated.

### 11.2 "The container listens on no port" vs. the original push design

| Dimension | Original design: portal → container `:3000` push (the old description in spec §10.3) | This document: all-outbound (SSE downstream + POST upstream) |
|---|---|---|
| Container attack surface | listens on 3000, any container in the shared network can reach it (backstopped by token validation) | **zero listeners** (platform channel); the 3000 port role is cancelled |
| token flow direction | portal **presents** the token to the container → the token travels in every inbound request, so the container side must implement validation | the token is presented only by the container to portal (one-way); validated on the portal side |
| spoofing surface | a misconfigured / unauthenticated endpoint = the task-execution entry point is exposed | no inbound means no spoofing entry point; agentd trusts only the SSE stream that it initiated itself |
| network dependency | portal must be able to resolve / reach the container (container-name DNS) | only one-way reachability container → portal is needed |
| disconnection semantics | portal must sense whether the container is online (health-check polling) | the heartbeat is itself the proof of being online; an SSE drop is reconnected by agentd itself |

> Invariant mapping: invariant 1 (the container holds no platform key -- minimized to a single token that never leaves agentd), invariant 2 (single entry point -- there is no entry point on the container side), invariant 3 (the DB is the truth -- zero DB credentials and zero local truth in the container). Principle four "first ask whether there is a second path": in this design there is **no second inbound path** on the container side.

**Self-reported snapshots (the git light, U14).** The wrap-up light's facts travel back over the same **outbound** L3 channel as everything else (`PUT /api/internal/git-light`), so the snapshot adds **no inbound listener and no new spoofing entry point**. What it does introduce is a **self-report trust** question, and it is answered in §11.3: the light is a **UX hint, not a security judgement and not a billing basis**.

### 11.3 Process boundaries and residual risks (hardening beyond the token)

**UID / privilege policy**:

- **Different UIDs take priority**: agentd and the worker use **different UIDs** (agentd is the only process holding the token; the worker runs under a lower-privilege UID). The UID switch happens at spawn time, **via `setpriv`, not via `child_process.fork`'s own `uid/gid` options** (see the next bullet: those options only call `setuid(2)` and clear no capability -- that was the hole #1290); `ERIX_STATION_TOKEN` is **stripped** from the worker env.
- **How the capabilities get cleared (#1290)**: agentd itself keeps three **ambient** capabilities (`SETUID`/`SETGID`/`KILL`, granted by `runner/entrypoint.sh`), and ambient capabilities survive both `setuid(2)` and `execve`. Measured before the fix: the worker (UID 1002) had `CapEff=CapAmb=0xe0`, so `setpriv --reuid=0 id` inside it returned `uid=0(root)`, and `spawn('bash')` in `lib/shell-tools.js` inherited the whole set. `spawnWorker` therefore execs through `setpriv --reuid=<workerUid> --regid=<workerGid> --init-groups --inh-caps=-all --ambient-caps=-all --no-new-privs` (`buildWorkerSpawn` in `runner/agentd.js`) -- switching UID and clearing capabilities must happen in the **same** exec, and the worker ends with an empty capability set. On a dev host where the current UID already *is* the worker UID, the `--reuid/--regid/--init-groups` part is dropped (setpriv cannot change identity without privilege) while the three clearing flags stay. If `setpriv` cannot start, agentd **fails the run** (`release` with `fork_failed`) instead of falling back to a bare fork -- a bare fork is exactly this hole.
- **The trade-off under the same UID**: if the image has only one user (no second UID can be created), the boundary degrades to "a process-level convention only" -- under the same UID any process can read the `/proc/<pid>/environ` of a same-UID process (including the env carrying the injected token). The trade-off: either accept the residual risk that "the worker can read the token" (see below), or create two UIDs for agentd/worker (recommended; the template does this by default).

**Readability of `/proc/<pid>/environ`**: the token is injected via env → it appears in agentd's `/proc/<pid>/environ`. Same-UID processes can read it; under different UIDs, Linux's default permissions block cross-UID reads. This is the root cause of "same UID = the process convention is unreliable".

**ptrace forbidden + minimal capabilities**: the container is not granted `CAP_SYS_PTRACE` (no ptrace reads of another process's memory/env); capabilities are granted only as the minimal set required to run (`NET_ADMIN` / `SYS_ADMIN` are not granted); the default seccomp/AppArmor profile is kept. The worker is granted no privileged capability at all.

**Residual-risk statement (accepted)**: the FDE owns root of its own container (or equivalent privilege) → **it is accepted that "an FDE can corrupt its own platform state"** -- it can forge its own events / usage / terminal state (for example, bypass agentd, connect directly to portal, present its own token and invent data). **Across FDEs, ownership checks block it**: portal resolves `container_id` / `user_id` from the token, and every `:run_id` / approval resource is checked for belonging to that container (§4.4) → an FDE cannot affect others and cannot read DB / LLM credentials. **The platform only promises that "others'/the platform's state is not corrupted by a single FDE"; it does not promise that "a single FDE's own data is not forged by itself."** The git-light snapshot (U14, §4.2) belongs to the same class: its facts are **self-reported by the container**, and the light is a **UX hint, not a security judgement and not a billing basis** — an FDE that forges its own snapshot misleads only its own light, which sits inside the accepted residual risk above.

**bind mount write boundary** (`/docker/fde-station/users/<fde>/`):

| File/directory | Writer | Notes |
|---|---|---|
| templates / `AGENTS.md` / `.erix/ports.json` | **atomic write by portal** (tmp+rename) | generated by the platform; the container only ever reads complete files |
| `~/projects` / `~/cache` (in v0.1.x also `~/worktrees`, no longer created after the D8 revision ⇒ spec §12.2 / [`fde-platform.md`](fde-platform.md) appendix A.1) | **modifiable by the FDE** | the workspace; the platform does not manage its contents |

---

## 12. Failure and recovery matrix

| Failure | Detection | Recovery path | Owner | Idempotency / retry basis |
|---|---|---|---|---|
| **agentd crash** | portal heartbeat lost 3 times (45s ⚠️) | Docker `unless-stopped` restarts the container → new agentd comes online → lease expires at 90s → re-claim (`resume:true`, `attempts++`, continues from checkpoint) | portal (death verdict/reaper) + Docker + agentd | lease + `claim_token` (stale write `409 lease_lost` / heartbeat `lease_lost`); engine resume skips already-executed tools (`src/loop.js:1179-1180`), side-effect tools are idempotent by tool id (host-upgrade-guide §0-4) |
| **worker crash** | agentd `exit` unexpected | agentd `release` + immediately re-claim the same run (`attempts++`, `resume:true`, §6.4); `attempts >= max_attempts` → runs `failed(max_attempts_exceeded)` | agentd (release + re-claim) | checkpoint in pairs + revision CAS (§9.5); transcript round idempotent (§9.3); `client_event_id` carries an attempt prefix so there is no collision |
| **portal crash** | agentd POST/SSE failure | agentd retries with unbounded backoff + event buffering/spool; portal is stateless (state lives in the DB), a restart restores it | agentd (retry) | at-least-once + `client_event_id` dedup (§7.3); spool ack cursor (§7.5) |
| **DB flakiness** | portal 5xx → agentd retries; store calls on the engine path fail | event channel: retry buffering, nothing dropped; engine critical path: adapter 3 retries (§9.2), exhausted → `checkpoint_failed` run failure, a cost accepted by D2' (§9.4) | agentd + portal | checkpoint UPSERT + revision CAS idempotent; `UNIQUE(run_id, round)` |
| **container rebuilt** | portal lifecycle operations | new token injected into the new container; a run still running goes through lease expiry → re-claim (**claim routed by user_id**, §4.2); workspace volume retained (bind mount, spec §12.1/§14), spool persistent volume retained (§7.5) | portal | same as above; token revocation keeps an old container from coming back to life; a new container of the same user can claim the old queue rows |
| **network partition (container↔portal)** | SSE disconnect + POST timeout | agentd local buffering + spool; after the partition heals, batch backfill (seq assigned by portal by arrival, cursor strictly increasing; logical order within a run delimited by the attempt boundary of `client_event_id`, §7.3); while the lease is exceeded portal may re-claim → the partitioned side's agentd write requests get `409 lease_lost` / heartbeat `lease_lost` → abort the local worker, drop the buffer and the spool | agentd (buffer/backfill) + portal (lease) | `claim_token` dual-write guard (§6.4); event idempotency key (attempt prefix); an old worker's external side effects are isolated by attempt boundary + audit (§6.5) |

---

## 13. Concurrency model (one container, many projects, many runs)

| Resource | Isolation point (per-run, independent) | Shared point (container level) |
|---|---|---|
| Execution | **worker process** (one fork per run, a crash does not contaminate the others) | CPU / memory (container limits, portal creation parameters, spec §14) |
| Working directory | project directory `~/projects/<project>` (jail root; since the D8 revision of 2026-09-24 no worktree is used, the agent works directly in the project directory) | same as left (no per-run independent workspace) |
| Branch | no platform branch (after the D8 revision `agent/<runId>` is no longer created, branching is up to the FDE) | git object store |
| Ports | run-level port block (starting at `4000+slot*8`, P2, spec §8.2) | project-level fixed ports |
| store key | `runId` (UUID, generated and issued by portal) | central DB |
| Approval context | one ticket per `tool_call_id`, an independent suspension point per run | approval UI list (aggregated by user) |
| Event order | `client_event_id` monotonic per run | `chat_sessions.last_seq` (session-level allocator) |
| HTTP connections | — | agentd's portal connection pool (SSE×1 + short requests reusing keep-alive) |
| LLM credentials | — | **none** (zero LLM credentials inside the container: placeholder key + `endpoint=https://llm.<base>/v1`, the real key injected by Traefik based on the source subnet, H-B D-4) |
| MCP | — | not in this iteration (a permanent non-goal upstream, §1.2); if it is ever done, the connection pool would be shared at container level ⚠️ |

**Concurrency ceiling**: agentd `capacity` = maximum number of concurrent runs, default **4** (⚠️ pending the decision-maker's confirmation); declared truthfully at claim time, portal does not over-issue. The worker_threads evaluation (replacing fork to cut memory) is listed as a **P2** deferred item ⚠️.

---

## 14. Observability and logging

| Item | Location / form |
|---|---|
| agentd logs | stdout → `docker logs fde-<name>` (json-file driver); key lifecycle events as single-line JSON (`{ts, level, msg, run_id?}`) |
| worker logs | stdout/stderr passed through IPC `log` messages → agentd prepends a `run_id` prefix and emits them uniformly (avoiding multi-run interleaving that is unreadable) |
| Key events (must log) | container start / token check passed, SSE connect / disconnect / reconnect, claim success / timeout, project directory prepared, worker fork/exit (code), event batch sent (count / retry count), spool enabled / drained, approval issued / decided / timeout, abort send / receive, run convergence reported |
| Platform-side source of truth | events / tool calls / judge / approvals / usage / audit all live in the DB (principle three), the dashboard queries the DB directly (spec §14) |
| Troubleshooting entry points | ① `docker logs fde-<name>` for agentd; ② `runs.error` + the tail of `run_events` for the run's cause of death; ③ `containers.last_heartbeat` for liveness; ④ `run_queue` for lease/attempts |

> Cross-reference points with D6 (`docs/ops/runbook.md`, the to-be-filled list in docs/README.md): the runbook's "task stuck" troubleshooting = line-by-line against the matrix in §12 of this document; "container will not start" = §2 process model; log locations are governed by this section.

---

## 15. ⚠️ Checklist pending the decision-maker's confirmation (all annotations in this document)

| # | Item | Current inclination |
|---|---|---|
| 1 | Naming `station-agentd` / `station-runner` | Adopt (changeable) |
| 2 | Communication shape: agentd → portal **SSE downstream + POST upstream**, the container listens on zero ports (replaces portal → container :3000 push) | Adopt (§4/§11.2) |
| 3 | Dispatch: **pull** (claim long-poll hold ≤30s + portal-side NOTIFY/event wake-up); the push optimization is deferred to P2 | Adopt (§4.2 U1) |
| 4 | Lease/heartbeat parameters: lease 90s, heartbeat 15s, 3 losses (45s) declares the container dead | Adopt (§4.2/§6) |
| 5 | Event batching: whichever comes first, 250ms or 2KB; typewriter 20–30ms/character front-end animation | Adopt (§7.2/§8) |
| 6 | worker isolation: one fork per run; evaluate worker_threads at P2 | Adopt (§13) |
| 7 | Approval: timeout 10min → continue as denied; how to handle a decision supplied after the timeout (end of §10.1) | Adopt |
| 8 | ~~worktree~~ **D8 revision (2026-09-24, AGENTS.md §7)**: cwd goes straight to the project directory — agentd only ensures `~/projects/<name>` exists, and no longer creates or cleans up worktrees; directory contents belong to the FDE (original plan, spec §12.2) | Revised (§6.2) |
| 9 | PID 1: tini (`docker --init`) + the agentd main process; agentd crash → the whole container restarts | Inclination (a) (§2.3) |
| 10 | Maximum concurrent runs per single container (capacity) = 4 | Pending (§13) |
| 11 | internal endpoint prefix `/api/internal`, claim payload shape, `X-Claim-Token` header | Adopt (§4) |
| 12 | Backpressure ceilings (worker 10000 items/4MB; agentd 20000 items/8MB; spool mechanism) | Adopt (§7.4) |
| 13 | store adapter retry parameters (3 times, 1s/2s/5s) | Adopt (§9.2) |
| 14 | explicit configuration values for `reflection` / `wrapup` (conversational hosts evaluate `wrapup:false` against host-upgrade-guide §1) | **Decided 2026-09-22 (issue #43)**: `reflection: { enabled: true, roundJudge: true }` (judge round expansion on), `wrapup: false`. This row stays as the decision record; the value has since grown `judgeDoneAdvisory: true`, see §6.3-8f |
| 15 | approval polling fallback interval 5s | Adopt (§10.1) |
| 16 | Crash recovery scheme: scheme A (new run + `resume_from_run_id`, no automatic resume) vs scheme B (re-claim with the same run_id) | Decided B (§6.5; A5 rule: an attempt failure does not write `runs.status='failed'`) |
| 17 | `client_event_id` includes an attempt prefix (`run_id:attempt:counter`) | Adopt (§7.3) |
| 18 | The only producer of the `run_end` event: portal synthesizes it from U2 (the worker does not send it) | Decided (b) (§7.6; `client_event_id='run_id:final:run_end'` + partial unique index) |
| 19 | checkpoint monotonicity: revision CAS (a stale snapshot → `409 checkpoint_stale`) | Adopt (§9.5; DDL already landed) |
| 20 | heartbeat U4 carries `claim_token` per run + partial-failure response (run-level `lease_lost`) | Adopt (§4.2) |
| 21 | claim eligibility routed by user_id (not container_id); `max_attempts` default 3, exhausted → `failed(max_attempts_exceeded)` | Adopt (§4.2/§6.4; DDL already landed) |
| 22 | spool quota / fill-up / deletion parameters (256MB per run, 1GB per container) | Pending (§7.5) |

---

## 16. Cross-references and follow-up revision list

### 16.1 Existing contracts referenced by this document

| Topic | Location |
|---|---|
| Component responsibilities / network / container template | [Spec](fde-platform.md) §4 / §5 / §12 |
| Event stream and SSE semantics (13 event-envelope types, Last-Event-ID) | [portal.md](../api/portal.md) §5; Spec §10 |
| Data tables (runs / run_queue / run_events / transcript_rounds / transcript_recovery_rows / approvals / containers; ~~snapshot table~~ already removed by `0041`) | [model.md](../data/model.md) §1; [schema.sql](../data/schema.sql) |
| State-machine baselines (runs / queue / approvals) | [model.md](../data/model.md) §2 |
| The three data boundaries (messages / transcript / events are not mixed) | Spec §9.2; [model.md](../data/model.md) §3 |
| Error semantics (`checkpoint_failed` / `rate_limited` / `container_exited`) | [portal.md](../api/portal.md) §6 |
| runbook reference points | docs/README.md pending list D6 (this document §14) |

### 16.2 Revisions to existing docs/schema introduced by this document, to be aligned by follow-up tasks (this document is not responsible for making the changes)

| # | Location | Conflict / gap | Suggested revision |
|---|---|---|---|
| R1 | Spec §10.3 | "portal → container HTTP push" and "container → portal writes the DB + heartbeat" are the opposite of D1'/D2' and this document's outbound model | Change to: the container is entirely outbound (SSE + POST upstream to the internal API); delete the container's :3000 inbound role (sync the §12.3 port table: drop the 3000 runner row or change it to "none") |
| R2 | Spec §13.1 / §15 P0 | The P0 "wait for upstream to extract `src/session` and ship 0.4.0" has been voided by D3' (upstream is a permanent non-goal) | Delete P0; add to the P1 content "the session layer is implemented by portal + agentd/worker (see this document §1.3)" |
| R3 | Spec §9.3 closing "strongly recommended" | "local file first + async DB replication" is explicitly not adopted by D2' | Rewrite as the retry wrapping and cost explanation of this document §9.2/§9.4 |
| R4 | portal.md §6.3 | "portal → FDE container `http://fde-<name>:3000`" no longer exists; the conditions under which `container_unreachable` appears have changed (pull-model fetch semantics: the message is persisted and returns 202 immediately, and the container claims it by itself once it recovers) | ✅ Done: portal.md §6.3 has been rewritten per this document §4 (pull model: persisting returns 202; `container_unreachable` is kept only for the push dispatch mode, ⚠️ pending confirmation by the decision-maker) |
| R5 | schema.sql §8 `run_queue` | Missing lease fields | ✅ Landed: `lease_until timestamptz` + `claim_token text` + `attempts int NOT NULL DEFAULT 0` + `max_attempts int NOT NULL DEFAULT 3` (this document §4.2/§6); claim eligibility now routes by user_id (no longer `container_id=$1`, §4.2); the API payload name `lease_expires_at` is kept and corresponds to `lease_until` (portal.md §9.3 has synced the `attempt`/release semantics) |
| R6 | schema.sql `run_events` (§5 engine persistence) | Missing event idempotency key | ✅ Landed: `client_event_id text` + `UNIQUE(run_id, client_event_id)`; the format is upgraded to `run_id:attempt:counter` (§7.3) |
| R7 | schema.sql `containers` (§2) | "portal must hold the plaintext in order to call it, so the plaintext is stored" is obsolete under the outbound model | ✅ Done: hash-only token now lives in `api_tokens` (`kind='container'`); legacy `containers.runner_token_hash` / `token_generation` / `rotated_at` were dropped by migration `0079` (model.md §1.4) |
| R8 | model.md §3 "who writes" table | "runner writes back the assistant reply" is, under D1', actually runner reporting upstream with **portal persisting it** | Align the wording |
| R9 | Upstream line-number references | The docs originally mixed v0.3.4 / v0.3.5 line numbers | ✅ Unified: everything is annotated as measured against v0.3.5 (local HEAD 1a511eb) |
| R10 | This document §1.3/§5/§6.3/§11/§13 and fde-platform.md §11 / env.md §6 | "inject the LLM virtual key into the container via a file (`apiKeyFile`)" has been voided by H-B D-4: zero LLM credentials inside the container (placeholder key + `endpoint=https://llm.<base>/v1`), the real virtual key exists only in the host's Traefik dynamic configuration (600) | Aligned (this document + fde-platform.md + env.md all state the voiding; schema.sql has no LLM credential column, so no change is needed) |
| R11 | schema.sql snapshot table (one row per run, no `seq` column; original name see the frozen baseline) | This document §4.2 U8/§9.1 once wrote `UPSERT (run_id, seq)` / `ORDER BY seq`, contradicting the schema's single-row overwrite | ✅ Done: unified to `ON CONFLICT (run_id) DO UPDATE`; plus a new `revision` column + CAS (`WHERE revision < EXCLUDED.revision`, §9.5); `seq` is caller-local metadata only and is not persisted (portal.md §9.8 has synced revision) |
| R12 | portal.md §9.5 (U4 heartbeat) | The request `runs[]` lacks `claim_token`; the response has no run-level partial failure | This document §4.2 has already spelled out what it should become: request `runs[].claim_token`; the response adds `runs[]` (`lease: renewed / lease_lost`) + the `revoked` field is kept (always false). **Revision (audit #34 F-C)**: `lease_lost` is run-level and is still expressed inside `200` (not an HTTP error); `revoked` (container-level revocation) is **not expressed inside `200`** — it is given by the authentication stage as `401 token_revoked` (the SSE/claim/heartbeat three paths share the same source). ✅ Reassigned: portal.md §9.5 has been synced |
| R13 | portal.md §9.8 (U8/U9 checkpoint) | Request/response have no `revision`; the `seq` convention is obsolete | U8 request `{revision, snapshot}`, response `200`/`409 checkpoint_stale`; U9 response `{checkpoint: {snapshot, revision, updated_at}}`; `seq` is local metadata only. ✅ Reassigned: portal.md §9.8 has been synced |
| R14 | portal.md §9.4 (U3 events) | The `client_event_id` format `run_id:counter` has no attempt prefix | Change to `run_id:attempt:counter` (attempt is delivered down from the claim ticket `run.attempt`); event ordering / attempt semantics are in this document §7.3. ✅ Reassigned: portal.md §9.4 has been synced |
| R15 | portal.md §5.3 / §9.6 (run_end / U2) | The source of `run_end` was unspecified; "commit the terminal state only after the last batch of events returns 200" lacked batch ack / a state machine | The `run_end` event is synthesized by portal inside the U2 terminal-state transaction (the worker no longer sends run_end through U3); the payload carries `attempt`; the terminal-state barrier is in this document §7.6. ✅ Reassigned: portal.md §5.3/§9.6 have been synced |
| R16 | portal.md §9.3 (U1 claim) | The ticket has no `attempt` field | Add `attempt` to the ticket `run` (= `run_queue.attempts` after the claim); `resume = attempt > 1`. ✅ Reassigned: portal.md §9.3 has been synced |
| R17 | portal.md §6.4 / §9.11 (release) | The semantics of `attempts` exhaustion and the terminal-state codes were undecided | Add run-level error codes `max_attempts_exceeded` / `spool_full`; change `container_exited` to "terminal only when the container is dead and attempts are exhausted"; release semantics `attempts < max → pending` / `attempts >= max → done + failed`. ✅ Reassigned: portal.md §6.4/§9.11 have been synced |
| R18 | portal.md §9.3 (U1 claim) | claim did not filter `cancelling` / terminal states | A2 final: claim eligibility adds `runs.status IN ('queued','running')` — `cancelling` (the user has already stopped it) / terminal states never enter the claim results |
| R19 | portal.md §9.11 (release) / §6.4 | release/reaper had no `cancelling` branch | A1/A2 final: `cancelling` → queue `cancelled` + runs `finished` (aborted); otherwise `attempts < max` goes back to pending (**attempts unchanged**), `attempts >= max` → done + `failed(max_attempts_exceeded)` |
| R20 | portal.md §6.2 (checkpoint_failed) | "progress is not lost, you can resend to continue" implied cross-run continuation | A3 final: `checkpoint_failed` is a terminal state with no automatic re-claim; the checkpoint/transcript data is still retained (not corrupted), but this iteration has no cross-run resume, and resending produces a new run |
| R21 | portal.md §5.3 / §9.6 (run_end / U2) | Missing a deterministic `client_event_id` and lock ordering | A4 final: `client_event_id='run_id:final:run_end'`; partial unique index `UNIQUE(run_id) WHERE type='run_end'`; the U2 lock ordering is in §7.6 |
| R22 | deploy-contract.md §3 | `schema_migrations`/baseline not landed, missing the bootstrap execution order | A6 landed: schema.sql §0 creates the roles idempotently (self-contained, can be run alone against an empty database) + schema.sql §10 (`schema_migrations` + object-level GRANT); `docs/data/bootstrap.sql` (superuser, adds schema-level grants / environment-specific settings, re-runnable); the baseline checksum is written with the real sha256 by the migration runner |

---

## 17. Tool risk surface (which tool can smash what, and what catches it)

> Source: the gap that came attached with the #249 ruling "no tool approval" — the docs only ever wrote down "which tools exist", never "which one can smash things".
> Tool names follow **the registration surface** (`createStationFileTools(...).exposedToolNames` + `shell` + the conditionally assembled `note_*`); the list is not hand-copied.

| Tool | What it can smash | What catches it | Audit trail |
|---|---|---|---|
| `readFile` / `searchText` / `tree` | Reads bytes it should not see (secrets, `.env`) | jail `assertReadable` + `maskedPaths` (not one byte of content is returned; it only enters the exclusion ledger); ≤ 262144 bytes per call. ⚠ This masking exists **on this row only**, `shell` has not a line of it ⇒ see §17.1 | `tool_calls` / `tool_outputs` |
| `readFile` / `searchText` / `tree` | Reads bytes it should not see (secrets, `.env`) | jail `assertReadable` + `maskedPaths` (not one byte of content is returned; it only enters the exclusion ledger); ≤ 262144 bytes per call. ⚠ **there is an explicit allowlist inside the home directory** (#259: `$HOME/AGENTS.md` and `$HOME/.erix`) — it is a platform-side constant rather than a model-supplied argument, and the other places of the home directory are still blocked; **an exception root carried away by a symlink is dropped + warned** (261116 rework), but this layer of checking is positioned as **preventing silent expansion of the exceptions**, not as a security boundary — the `shell` row in this same table states plainly that it does not go through the file jail at all | `tool_calls` / `tool_outputs` |
| `writeFile` / `edit` | Overwrites files inside the project, bulk changes | jail **writable boundary** = the project directory; going past it **fails outright and is not written to disk**; `edit` only accepts byte-exact matching, and 0 matches / multiple matches leave the whole call unwritten | Same as above (a successful call echoes a short diff) |
| **`shell`** | **Largest blast radius**: `rm -rf`, `git push --force`, `curl \| sh`, writing elsewhere under `$HOME`, outbound network calls | **Only**: container isolation (no published ports, a single FDE network, the LLM's sole egress) + timeout (default 60s / cap 600s) + a 32KB output cap + lexical `..` rejection for cwd (**the comment states plainly that no symlink/realpath defense is done**, `runner/lib/shell-tools.js:7`) + no platform credentials in env (agentd strips `ERIX_STATION_TOKEN`) | `tool_calls.command` + the exit code; on the network side it relies on Traefik/the firewall (**#233 not implemented = a known gap**) |
| `note_write` / `note_complete` / `note_revoke` | Pollutes the archive | Lands in the run data directory (managed by the host itself, cleaned up at terminal state + a startup sweep with TTL) | Same as above + the run data directory |

**Why this table is more useful than an "approve" button**: when something goes wrong, the investigation path is "first look at that record in `tool_calls` → then see which "What catches it" column it belongs to" — if it belongs to `shell`, you go check the container network and the disk, instead of going looking for an approval entry point that does not exist.

### 17.1 `maskedPaths` only constrains the file tools; it cannot block `shell` (the asymmetry is by design, not a hole)

> Source: issue #231 (ticket fix-261115-02, 2026-11-15). Before this ticket wired `maskedPaths` into the production path, what we first found was
> that it **had only ever been half-covered**, and this fact lived only in a code comment (the header comment of `runner/lib/shell-tools.js`); it had never been registered in the docs.
> If it stays unregistered, it keeps being filed back as a bug of "masking missed shell", and the next change casually "makes it compatible" — that is the real regression.

**The facts** (criteria: `runner/test/masked-paths.test.js`, each of the three main criteria carrying its own mutation self-proof):

| Entry point | `.env` inside the project directory | Notes |
|---|---|---|
| `readFile` / `searchText` / `tree` | **blocked** (returns the text result `错误：读取被宿主边界拒绝：.env` — verbatim program output, “read rejected by the host boundary: .env” — zero bytes of content returned; `tree`/`searchText` leave only an exclusion ledger) | goes through the jail's `assertReadable` + the assembly-layer read predicate |
| `writeFile` / `edit` | **not blocked** | the legacy wording follows `assertReadable` verbatim: **it blocks reads, not writes** |
| `shell` (`cat .env`) | **not blocked** | header comment of `lib/shell-tools.js`: "shell deliberately reaches beyond the worktree file cage — the container is the trust boundary (invariant 1)" |

**Why `shell` is not blocked as well**:

1. **The root of the asymmetry is invariant 1** ("the container is the trust boundary", AGENTS.md §2). Anything in the FDE container that can run `cat` can already run
   `grep` / `python -c` / `xxd`; blocking one file name inside `shell` would mean parsing the command line (`cat .env`, `cat <.env`,
   `less .env`, `tar cf - . | …`); that is a command-semantics interpreter, not a boundary. What #249 refused back then was exactly this kind of
   "gating heuristically on command content".
2. **Its remit is "keeping sensitive content from being deliberately read into the transcript / context"**, not security hardening: when the model uses `readFile` on a
   200KB `.env` / `*.pem`, the whole block enters the context (turns burned in vain + keys entering the conversation record); that path is **long and silent**,
   so it is worth blocking with a one-line list. `shell` output, by contrast, already has a 32KB cap + an exit code + the command text landing in `tool_calls`, it is a
   **short and auditable** path. The two are asymmetric not because half of it was missed, but because they guard two different things.
3. **The real security hardening is not here**: container isolation / no published ports / a single FDE network / the LLM's sole egress / no platform credentials in env
   (`ERIX_STATION_TOKEN` is stripped by agentd). Ask "can the FDE get hold of its own `.env`" — yes, and it should;
   ask "will the platform's keys leak from here" — they do not leak from here (the worker holds no platform credentials).

**Scope of the policy**: the masked set targets only paths **inside the project directory** (`.env*` / `.git/config` / `.npmrc` / `*.pem` / `id_*`).
`~/.ssh`, `~/.git-credentials`, `~/.erix/*` under the FDE home were already outside the jail root to begin with (the file tools have never been able to read them,
only shell can read them, see §6.3-3 and #259) — that is **an existing boundary**, not "masking missed the home directory".

**Known cost (deliberate over-masking, and the exit is always "detour one step through shell", never a dead end)**: the checked-in `.env.example` /
`.env.sample` templates are hit by `.env*` just the same; ordinary names like `id_mapping.csv` are hit by `id_*`; test `*.pem`
fixtures are equally unreadable. `SYSTEM_PROMPT` already gives an exit (when it says "rejected by the host boundary", do not retry the original path; use shell to look at that one
file in a pinpoint way). The single source of truth of the list = `STATION_MASKED_PATHS` (to change the policy, change only that one place; `runner/worker.js` does not keep a second copy).

**On assembly paths with no jail, the symlink two-way check of glob masking degrades to one-way (production does not take this path)**: the two-way fail-closed of masking
exists only at **the jail layer** — `createJail.assertReadable` takes **two different values** (the lexical `path.resolve(root, value)`
and the result of `realpathWithMissing`) and compares each of them once. But **the assembly layer's own gate** (`withinMasked` in `runner/lib/file-tools.js`,
now `:350`; the second audit recorded `:346` at the time, the line number has shifted because of annotations) hands the **same** `target` given by upstream in as both the lexical path and
realpath result as well ⇒ only one spelling is being compared. Consequence: **without a jail**, the side of "an ordinary name pointing at a masked name" leaks (measured:
`createStationFileTools({ cwd, maskedPaths: STATION_MASKED_PATHS })` with no jail supplied, `alias.txt -> .env` uses `readFile` to
fetch `1: SECRET` directly; once the same assembly is given a jail it returns `错误：…被宿主边界拒绝` — verbatim program output — instead. The reverse direction (`.env` itself turned into a symlink)
does not degrade, and the path segment still looks like a secret. **Production does not take this path**: `runner/worker.js:559-560` feeds the list to both `createJail` and
`createStationFileTools`, so both directions are caught inside the jail (cases: the two entries in `masked-paths.test.js`
named "both symlink directions fail closed" and "cwd written as a symlink to a directory"). The homologous boundary already registered on the other side:
with no jail + `cwd` being a directory symlink, **prefix** entries miss because the realpath root and the target are spelled differently (same root cause).
**Disposition: registered as a fact; we do not change assembly semantics for it and we add no parameter** (the assembly layer's `maskedPaths` is, to begin with, an extra gate backing up callers in the situation "no jail /
jail root ≠ cwd"; it is not a security boundary (see §6.3-3).

**The three things that must not be fixed as bugs** (each carries its own mutation self-proof in `masked-paths.test.js`): ① the project root's `.env` is unreachable via `readFile`
and the error names the rejected path (the jail layer throws `JailError path_masked` directly); ② an ordinary file in the same directory is still read as usual (guarding against "turning masking
into deny-by-default"); ③ `cat .env` inside `shell` **still reads the whole file** — a red test there means someone tried to "make shell compatible".

---

## 18. Delegation (child runs, the `delegate` tool)

> **Updated by issue #1301 (M1).** As of this slice the child run **no longer runs inside the parent
> worker process**. It is a real run that agentd forks its own worker for: the parent worker's `runChild`
> is now a **remote thin shell** that sends `subagent_run_request` over IPC and awaits `subagent_run_response`
> (§5, §18.7). Every statement below that describes the in-process `runToolLoop` re-entry, the parent's
> `CHILD_SYSTEM_PROMPT`/`childTools` assembly, the in-parent deadline timer, the `onChildLiveness`
> keep-alive, the per-child `writer` override, and `SUBAGENT_ABORT` is **superseded by §18.7**.
> The engine contract (§18.2) and the byte layout (§18.3) still hold: the child worker writes the *same*
> ledger mirror, and `withLedgerMirror` is kept until #1304/T11 reads the DB.

> Source: the dated design note of 2026-11-08 (shipped in v0.1.57 on 2026-11-09, accepted on real hardware), digested into this section and deleted (2026-12-13). Where the rest of that ticket's content lives: the **read side** (the two endpoints, the `activity` projection, the cost lines, the front-end consumption disciplines) is **portal.md §4.4c**; the four env knobs are **env.md**; what lives **here** is the host side — why a child is shaped like this, what the engine forces on the host, where the bytes land, and which boundaries must not be "fixed as bugs".

### 18.1 The child run is a station run now (was: why it was not)

> **Superseded by issue #1288** — the design lives in [`subagent-sessions.md`](subagent-sessions.md) ([中文](subagent-sessions.zh.md)).
> The heading number is kept because `api/portal.md` §4.4c, `env.md` and code comments cite "§18.1".

A child run is now a row of `chat_sessions` (`kind='subagent'`) + a row of `runs` (`trigger_kind='subagent'`) + a row of
`run_queue` carrying **its own** lease, and its transcript is the session-scoped one (`transcript_rounds`, key = the child
session id). What this section used to call "two DDL constraints block it outright [measured]" turns out to have constrained
only *"a second active run **in the parent's session**"*:

- `docs/data/schema.sql:206` — `runs.session_id NOT NULL REFERENCES chat_sessions (id)` demanded a session; the child now owns one (its id is the child run id with the `sub-` prefix stripped);
- `docs/data/schema.sql:223-224` — `runs_one_active_per_session UNIQUE (session_id) WHERE status IN ('queued','running','cancelling')` is scoped **per session**: the child session holds one active run (the child), the parent session holds one (the parent) ⇒ the unique index is never hit.

What survives of this section, deliberately: the `notes` single-writer invariant still **depends on that index**
(`runner/worker.js`), so a child's tool face still carries no `note_*` tool and a child session still has exactly one writer.
Everything below also stands as written — §18.2 (what the engine hands the host), §18.4 (assembly rules), §18.5 (boundaries
not to "fix"), §18.6 (not done) — with one re-label from #1288: the roster is still the library's file, while §18.3's
`transcripts/<childRunId>.jsonl` is now a **mirror** the host maintains (the ledger itself lives in `transcript_rounds`;
`transcriptPathFor` keeps resolving to that real file because the engine's `tail` opens it — see
[`subagent-sessions.md`](subagent-sessions.md) §7).

### 18.2 What the engine hands the host (contract facts, re-verified against the installed erix-agent)

| Fact | Coordinate (re-read today) | What it forces on the host |
|---|---|---|
| `createDelegateTool` requires `runChild` **and** `rosterDir` | `src/tools/delegation/tool.js:206-219` | missing either is a `TypeError`; the library never forks, spawns or imports `child_process` |
| `runChild` receives `{task, cwd?, parentRunId?, runId, model?, deadlineMs?, signal}` | `tool.js:160` | everything about execution is the host's decision |
| `parentRunId` comes from `context.runId` and the model cannot fill it | `tool.js:330` | this station fills `config.run.runId` with the **transcriptKey (= sessionId)** (`runner/worker.js:638`, the trap is spelled out at `:982`) ⇒ `runChild` **must overwrite it with the real runId**, or the roster records the session as the parent |
| `termination` is honoured **only as a string**; any object ⇒ `failed` | `tool.js:96-97` | `runChild` must return `result.termination?.reason`, never the object |
| `TERMINATION_TO_STATE` rules everything off its table as `failed` | `tool.js:67` | `no_tool` / `continuation_exhausted` — which this station treats as a normal wrap-up — must be normalised explicitly, or they read as failures |
| the `owned` map registers **only background** children | `tool.js:455`, `:548` | a foreground child's `cancel` is always `not_owned` ⇒ abort travels only over the host-chained signal |
| `controller = new AbortController()` is brand new and is not chained to the outer one | `tool.js:420` | same consequence: the host chains the parent's and the library's signals itself (`runner/lib/delegation.js:155`) |
| `deadlineMs` is a **duration** (`deadlineAt = now + deadlineMs`) | `tool.js:405` | the engine's `config.timing.deadlineMs` is an **absolute instant** ⇒ the host converts (`Date.now() + budget`); passing the budget through is a silent no-deadline |
| without an `isProcessAlive` predicate, live-looking records go into `unverified` and are not touched | `roster.js:300-302` (semantics), `capacity.js:142` (`DEFAULT_LEASE_MAX_AGE_MS = 30 * 60_000`) | the host injects the predicate (EPERM = alive, ESRCH = dead, any other code = counted alive); a dead slot otherwise waits out the 30-minute fallback |
| `removeRecord` is deprecated | `roster.js:287` | archiving and cleanup are the host's responsibility — and nobody has written them (§18.5) |
| `transcriptPath` is **not exported** | [measured] a deep import of `erix-agent/src/tools/delegation/tool.js` answers `ERR_PACKAGE_PATH_NOT_EXPORTED` | the host assembles `<dir>/<runId>.jsonl` itself; a `sub-<uuid>` runId passes `safeRunId` unchanged |
| the roster `tail` surface is unusable on this station | [measured] `tailChildTranscript` is `undefined` on **both** the `erix-agent` root and the `erix-agent/tools` export face; `tail.js:47-49` caps at 8/20 lines and 300/1000 characters | the portal reads the JSONL itself (portal.md §4.4c) — the ledger is a station file, not an engine tail problem |
| `DELEGATE_DEFINITION` rides in every request's `tools` | [measured] 2065 bytes as of today (`JSON.stringify` over `erix-agent/tools`) | a per-request prompt cost for every run, delegating or not |
| the child's tool face must not contain `delegate` (v1 does not recurse) and its permissions must be ⊆ the parent's | assembled explicitly in `runner/lib/delegation.js` | the child face is **built**, not "the parent's minus one": the file tools' schemas + `shell`, and no `delegate`, no `note_*`, no skills tools |

Three consequences of that last row worth spelling out:

- **no `note_*` for children, deliberately**: parent and child share the notes scope (`sessionId`), while the invariant behind "one writer" (`runs_one_active_per_session`) cannot reach two loops nested inside one process ⇒ handing note tools to a child would be concurrent writes to one set of files. A child reads, analyses and returns text.
- a child gets **its own short system prompt** (`CHILD_SYSTEM_PROMPT`, defined at `runner/lib/delegation.js:53`, applied in `runner/worker.js:1504` for a `session_kind==='subagent'` run), not the parent's — the parent's text explains `delegate`, says AGENTS.md has already been injected, and states the preview-port rules: all noise to a child, and an invitation to call tools it does not have.
- after M1 the child is a **separate worker process**, so its file tools come from the worker's **sub profile** (not the parent's object references), and it builds its **own jail at its own cwd** — the parent's jail is no longer shared (§18.5, item 6).

Usage and liveness (post-M1): the child is a **run of its own**, so its usage lands on its **own** `usage_ledger` row (its `run_id`, `trigger_kind='subagent'`) — it is no longer summed into the parent's `RUN_FINISHED.usage`; the in-process accumulator (`takeChildUsage`, `runner/lib/delegation.js:366`) stays only as a zeroed ops counter. The child keeps its **own** worker heartbeat entry (`lastIpcAt`), and the parent is exempted from the F6 watchdog while it has a live foreground child (so the parent-side `onChildLiveness` / child `SHELL_LIVENESS` keep-alive bubbling is **deleted**). The child's default budget is `DEFAULT_CHILD_DEADLINE_MS = 240_000` ms (`runner/lib/delegation.js:31`, env `ERIX_DELEGATE_CHILD_TIMEOUT_MS`), deliberately below the 300 s agentd watchdog; the **deadline is timed in agentd** (§18.7 item 6) and child U2 is bounded-retried (5 attempts, `SUBAGENT_U2_MAX_RETRIES`).

### 18.3 Where the bytes land, and why it is sharded that way

```
<home>/delegation/                            # container-side <home> = /home/erix
├── roster/<parentRunId>/<childRunId>.json    # written by the engine: one roster directory per parent run
├── leases/slot-<i>.lock                      # written by the engine: shared per FDE = the global child quota
└── transcripts/<childRunId>.jsonl            # written by the engine's file store: one ledger per child
```

- `roster` sharded **per parent run** ⇒ the model's `list` sees only its own children, and run A cannot see run B's children.
- `leases` shared **per FDE** ⇒ two parent runs really do share one quota pool (`link(2)` is what makes it hold across processes).
- `transcripts` flat by child runId ⇒ `transcriptPathFor` is one `join`.
- **Everything lives under `delegation/`, not under `runs/<runId>/`**: `cleanupRunData` sweeps only `runs/<runId>`, while the roster and the ledgers have to outlive the parent run because the UI reads them afterwards. The price of that choice is a TTL cleaner that still has not been written (§18.5).
- Portal-side the same bytes are `<userSpaceRoot>/<fde>/home/delegation/…`; the mount table is single-sourced in `shared/jail-mounts.js` (`portal/src/provisioner.js:313-315`, issue #676).

### 18.4 Host assembly rules (worker + agentd)

- The tool is registered in `runner/worker.js:1046` (`isDelegateEnabled`): **default on** — an unset variable means on, only an explicit `ERIX_DELEGATE_ENABLED=0` removes it, and when removed the tool face is byte-for-byte the pre-delegation face (the decision-maker flipped the default on 2026-11-09; the sentinel is a test cell that goes red if "unset" ever flips back to off).
- `delegate` is routed as **its own branch** inside `executeTool` (`runner/worker.js:986`) and is deliberately **not** put into `registry.executors` — the registry validates against its own schema first and the shapes differ. The incoming `options.context` is passed through verbatim: the whole parent identity rides on it.
- **The three directories are pre-created by agentd, never by the running worker** [measured: `runner/agentd.js:1671-1683`]: agentd is UID 1001 and the worker is 1002 (`runner/Dockerfile:35-36`), a `755` directory created by 1001 is not writable by 1002, and `umask 0002` (`runner/entrypoint.sh:13`) only helps files created from then on — it cannot fix the owner of an existing one. Failure is **warn-only and never a requeue** (delegation is an add-on; same degradation stance as notes), and the prepared path is handed down as `delegation_dir` (`runner/agentd.js:1721`) so there is exactly one source of truth — which is also how the tests inject a temporary directory.

### 18.5 Known boundaries — do not "fix" these as bugs

- After #1300 / #1301 a child run **is a session** (`chat_sessions.kind='subagent'`, with `parent_session_id` / `parent_run_id`): it has its own transcript, its own terminal state, its own stop button, and it is reachable from the parent's tool card as well as from `GET /api/sessions?kind=subagent`. What survives of the 2026-11-08 claim is narrower and deliberate: the child never shows up in the **default** session list (`portal/test/sessions-list.test.js`), and a child session is gated against **write** endpoints (`postMessage` / queued input / coach, #1299) — reading and stopping are control-plane, not writes, and stay open (#1302 T6.3).
- `cancel` still does not reach a foreground child **through the engine** (engine fact): while agentd lives, abort travels over the signal (`cascadeAbortForegroundChildren`); when it does not, the portal cascade is what stops the child (#1302 T6.2, `portal/src/sessions.js#stopSession`). Both paths converge; neither depends on the other being present.
- The roster and the ledgers have **no TTL** and accumulate; the cleaner is unwritten (§18.3).
- Children **default to** the parent's cwd, but a requested one is honoured only after agentd realpath-containment-checks it against the **parent's project directory** (item 6 / #1314 B2): out-of-bounds ⇒ a tool error `cwd_out_of_project` / `invalid_cwd`, never a silent fallback, and the check **fails closed** (an unresolvable parent project dir rejects the child cwd rather than trusting the request dir). After M1 the child **builds its own jail at its own cwd** (`runner/worker.js:966`), so it no longer rides the parent's single jail. Consequence: children sitting in the parent's cwd ⇒ **parallel writes trample each other**; describe the capability as "context isolation + read-heavy parallelism" and nothing stronger.
- A child's notes scope is the parent's `sessionId` and children deliberately get no note tools (§18.2) — that is deliberate, not an oversight.
- Children reuse the parent's folding strategy, so a folded child costs one extra summariser call.

### 18.6 Explicitly not done

`notifyParent` delivery (it only logs a line), a child with its own cwd, recursive `delegate`, cross-process cancel, handing `tail` to the model, roster and ledger TTL archiving, per-FDE in-flight accounting across the fleet (that needs a migration), a roster DB table (once `removeRecord` is gone the roster is the host's archive responsibility anyway), and child runs appearing as history sessions.

One item on that list has since been done: **a stop control for a child** (#1302 T6.3/D1). `DelegateActivityBar` renders a 停止 button on every live row (`queued` / `running` / `cancelling`, the last one disabled with a "stop already requested" label) and posts to **the child session's own** `POST /api/sessions/:id/stop` — which is the only way to stop a child while the parent session is idle, because the workbench's own stop action returns early when `activeRunId` is empty. Everything else above is still not done.

### 18.7 M1: the child run is forked by agentd as its own worker (issue #1301)

The in-process model (§18.1–§18.4) is replaced by a **remote** one. The facts that now hold:

1. **The child is a plain run with `trigger_kind='subagent'`.** The parent worker's `runChild`
   (`delegation.js`) is a thin shell: it composes an **abortable, bounded-timeout** `submitRunRequest`
   IPC (`subagent_run_request`) and normalizes the reply/throw into the child's outcome — it never lets
   a child's failure throw into the parent. It no longer calls `runToolLoop` in-process.
2. **agentd owns the child lifecycle.** On `subagent_run_request` it POSTs `/subagent-sessions`
   (container token + parent `X-Claim-Token` + `task`), receives a **full child ticket** (with
   `session_kind` + `lease_until`), builds a child ctx placed in `state.runs` (with
   `parentRunId` / `childRunId` / `foreground` / `parentReqId` / `deadlineTimer`), and `spawnWorker`s it.
   The child claims **nothing** from the portal queue (a restart kills it; `max_attempts=1`).
3. **Child profile (three layers).** Declaration: `worker.js` gates on `ticket.session_kind==='subagent'`
   → file + shell only (no `delegate`/`note_*`/skills/MCP/recall), system prompt = child profile,
   reflection/judge off, rounds unbounded. Execution: `executeTool` whitelists against the run's own
   declared set. Server: agentd rejects `subagent_*` from a child ctx (depth 1).
4. **Watchdog exemption.** `sweepWatchdog` keys only on `lastIpcAt`; a parent that is idle *waiting for a
   live foreground child* is exempted (its own `lastIpcAt` would otherwise trip it). The child is governed
   by its own watchdog and its deadline. `onChildLiveness` (the parent-side keep-alive) is **deleted**.
5. **Stop-the-parent kills the right thing and loses no usage.** `ipcRequest` now takes a `signal` (the
   IPC request is abortable); `abortRun` on the parent cascades to the foreground child, so a killed
   parent still reports non-zero usage and the child reaches a terminal state.
6. **The deadline is timed in agentd** (ABORT then SIGKILL after grace) — a worker-side timer does not
   fire when the event loop stalls. The ticket carries no deadline field, so `runChild` passes
   `deadlineMs` (from `ERIX_DELEGATE_CHILD_TIMEOUT_MS`) and agentd times it.
7. **Child cwd** is inherited (the portal body takes no cwd); agentd realpath-containment-checks it and
   returns a tool error on escape (no silent fallback). The child builds its own jail at its cwd.
8. **Terminal-state U2 carries `final_text`** (only the child's own session can read out the answer) with
   bounded retries, and never delays the parent's IPC reply (the reply fires on `RUN_FINISHED`).
9. **Capacity admission is in agentd.** Main slots stay at 2; new `ERIX_AGENTD_CHILD_CAPACITY` (M1 = 2).
   agentd reserves the child slot **synchronously before** awaiting the portal and releases on failure;
   full ⇒ immediate tool error, no retry, no queue. `claimLoop`'s free-slot math (`capacity − state.runs.size`)
   **excludes children**.
10. **What was deleted:** the in-process child `runLoop`; the per-child `writer` override (the child worker
    signs its own ctx); `SUBAGENT_ABORT` / `abortSubagent` (agentd cascades to the foreground child on parent
    stop / lease loss); `ctx.subagents`, `subagent_session_request`/`subagent_run_finish`, the child heartbeat
    loop, and the `applyHeartbeatLeaseLost` child branch (the generic branch marks `dropped` and does not
    report; `cleanupRun` now guarantees the parent gets a reply).
11. **Mixed versions.** worker and agentd ship in the same image, so IPC has no compatibility problem. New
    agentd + old portal (response has **no `ticket`**) ⇒ mark the row failed with the child token and return
    a tool error (`subagent_session_unsupported`) — **not** a fallback that copies the parent ticket.

---

### 18.8 M3 T11a: the delegate control plane reads the DB (issue #1304)

Upstream's `createDelegateTool` has no injectable roster read, so the five actions `list`/`status`/`result`/`tail`/`cancel` used to read the parent's local roster file directly. The station moves the delegate **read side's single source of truth to the DB**: the host's `runner/lib/delegation.js` `execute` wrapper intercepts these five actions (`run` unchanged), forwards `subagent_control_request` (§5 IPC table) → agentd's `subagentControlRequest` posts `POST /api/internal/subagent-control` on the parent's behalf → portal's `controlSubagent` reads the DB. **Judgement criterion**: after deleting the roster files, all five actions still answer correctly. The roster file is henceforth only the engine's own bookkeeping (reconcile / lease); **as of #270101-01 the portal UI's `GET /api/sessions/:id/delegates` reads the DB too (portal.md §4.4c)**, so the roster file is no longer any endpoint's data source — its `withLedgerMirror` write stays only pending a follow-up ticket that removes it.

- Scoped by **parent session** (`chat_sessions.parent_session_id`), not by parent run ⇒ fixes the file-read cross-run blind spot.
- `state` is a closed 5-value mapping (no invented `timeout`/`interrupted`); `cancel` is the only write (sets `cancelling`, never `finished` directly).
- The full control-plane contract is in `docs/api/portal.md` §9.12c; the design and judgement-criterion table are in `docs/design/subagent-sessions.md` §16 / `.zh.md` §16.

---

### 18.9 M4: synchronous admission barrier for background dispatch (issue #1369)

With full-background dispatch the upstream `executeTool` detached branch **does not await** `runChild` — whatever agentd finally decides, it first returns `{ok:true,runId,state:'running',background:true,detached:true}`. So **every dispatch-time rejection was hidden as a fake `ok:true`**: the model told the user "dispatched", but `delegate status/tail <runId>` answered `not_found`, no UI row, and **no completion notice ever** (a phantom runId). The fix keeps upstream untouched and adds a barrier in the host `execute`.

1. **`runChild` records the raw dispatch IPC outcome** keyed by `childRunId` via a *separate observer* (`Promise.resolve(ipcPromise).then(ok, err)` → a never-rejecting `{kind,value|error}`). The observation attaches synchronously before `await`, so it covers "the IPC settled before `execute` reads it". The entry is **not** dropped on settle — it survives until the barrier consumes it (plus a `> 2×timeout` stale sweep to bound leaks).
2. **`execute` barrier** for `action==='run'` on an upstream `ok:true …detached:true` with a `runId`: await that outcome up to `DISPATCH_ACK_TIMEOUT_MS = 15_000` (exported; injectable via `dispatchAckTimeoutMs`):
   - **exact ack** `{state:'running', background:true, detached:true, childRunId}` **and `childRunId === runId`** → return the upstream `{ok:true,…}` **verbatim** (a plain terminal result is **not** an ack; background semantics unchanged — parent may still end immediately). **The `runId` the barrier compares against is the *engine* id** `sub-<uuid>` (`createDelegateTool`'s `acquire` id), so `sendDetachedAck` must echo that engine id (`childKey`), **not** the DB run id — see point 6.
   - **definite reject** (`SUBAGENT_RUN_RESPONSE ok:false`: `child_capacity_full` / `invalid_cwd` / `cwd_out_of_project` / `parent_gone` / `parent_run_not_active` / `lease_lost` / `fork_failed` / `run_data_failed` / portal 4xx; except `child_already_running` — see the criterion below) → model-visible **`{ok:false, runId, reason:<code>, error:<message>, retryable:<bool>}`** (never `ok:true`); the local roster row is marked terminal (`failed`) and the lease released via upstream `recordChildTerminal` (best-effort, warn-only, **no portal re-write** — post-ticket failures already have agentd's `failChildRow*`/`finishChildRowAborted*`).
   - **uncertain** (barrier **timeout**, or IPC `ipc_timeout` / `aborted` / `ipc_closed` — the child may already have spawned) → **`dispatch_unconfirmed`**: `detachedLive` is kept, roster/lease **not** cleaned, **no** auto re-dispatch. A late ack does not retro-change the returned result, but the child stays status-visible (`delegate status <runId>`), so the model checks instead of blindly re-dispatching.
3. **Three-state `isRunAlive`** (`true` / `false` / `undefined`): a child this worker dispatched and hasn't seen terminal → `true` (even if its lease is aged); a child this worker knows is dead (definite-reject cleanup or terminal notice, tracked in `detachedKnownDead`) → `false`; **anything else (e.g. another parent's live child)** → `false` only when its on-disk lease `acquiredAt` is older than `UNKNOWN_LEASE_MAX_AGE_MS = 300_000` ms (max child deadline 240 s + 60 s grace; #1373 — a stale/orphaned lease must not occupy the quota forever), otherwise `undefined`. Upstream `capacity.js` `reclaimReason` treats only `=== false` as `run-dead` (priority over pid) and keeps otherwise — so the old boolean (`detachedLive.has(...)`, which answered `false` for another parent's live child and let the local capacity sweep reclaim a **live** lease) is replaced by fail-safe `undefined` for fresh unknown leases, while aged unknown leases are reclaimable (#1373).
4. **Cancel race** (`startSubagentWorker`): a user stop already set the portal row `cancelling`; the mark-running `PUT /runs/:id/state` then returns `200 {state:'cancelling', idempotent:true}` (it does **not** throw and does **not** flip back to `running`). agentd now reads the response body and, when `state !== 'running'`, **does not spawn** — it drops the ctx, leaves the row `cancelling` (no duplicate terminal write; the portal row is converged by the **reaper on ~90s lease expiry**, the upper bound on that row staying `cancelling`), and replies the parent a definite **`cancelled_before_start`** reject (a `rosterTerminationForCode`→`aborted` code), so the barrier takes the definite-failure branch (model gets a firm answer + the host releases its lease) rather than `dispatch_unconfirmed`, and `runChild` returns at once instead of waiting out the IPC timeout.
5. **Reservation double-count window**: `subagentRunRequest` used to decrement `reservedSubagents` only in the outer `finally`, so during a slow mark-running PUT the child was counted **both** in `state.runs` and as reserved ⇒ premature `child_capacity_full` under concurrency. The reservation is now **transferred to "delivered" in the same synchronous step that `ctx` enters `state.runs`** (`countSubagentRuns() + reservedSubagents` never double-counts); undelivered paths (early return / throw / `child_already_running`) still release it.
6. **Two id spaces (the root cause of PR #1371's two blockers).** A subagent child has **two** ids: the **engine id** `sub-<uuid>` (`createDelegateTool`'s `acquire` id = the host `runId`; agentd stores it as `childCtx.childKey`, `startSubagentWorker`) and the **DB run id** (`ticket.run.id`, the fresh uuid of the portal `runs` row, `childCtx.runId`, the key of `state.runs`). They are **never equal**. Every parent-facing surface — the detached ack's `childRunId`, `SUBAGENT_CHILD_TERMINAL` / `SUBAGENT_LIVE_CHILDREN` payloads, `recordChildTerminal`'s `runId` (parent roster + lease), the pending-terminal registry key, and `subagentCancelRequest`'s lookup (`msg.child_run_id`) — is keyed by the **engine `childKey`**, while every portal-DB op (U2 terminal write, row state, claim token, queue) keeps the **DB `runId`**. Before #1369 both used `childCtx.runId`, so: the barrier's `childRunId === runId` never matched (every success became `dispatch_unconfirmed`), and `recordChildTerminal` / `release` hit `not_found` (a **doubled lease slot that never returns** — after the three-state change, the old "reclaim-by-mistake" backstop is gone, so the lease pool could saturate at `maxConcurrent`). Unit tests masked this by echoing the same id on both sides; the `#1369-REVIEW ①②③` tests pin the contract with `childKey ≠ runId`.
   - **Aged-unknown fallback (#1373) and its cost.** An unknown lease whose on-disk `acquiredAt` is older than `UNKNOWN_LEASE_MAX_AGE_MS = 300_000` ms (max child deadline 240 s + 60 s grace) is judged dead (`false` ⇒ `run-dead`, reclaimable by the local capacity sweep), so a stale lease left by an old worker / crash / the former 0700 delegation-dir permission bug no longer saturates the pool forever. An unknown lease **within** that age bound still answers `undefined` (fail-safe keep; upstream `roster.reconcile` leaves such running records `unverified`), so another parent's live child (lifetime ≤ 240 s) is never reclaimed. Cost/trade: if agentd is dead/crashed while a child worker is still alive, that orphan lease may be reclaimed after 300 s (bounded by the 240 s max deadline + 60 s grace). The same predicate is also used by `roster.reconcile`: an aged unknown running record is marked `interrupted` (self-healing direction; the read side reads the DB, §18.8 / §16). **Time assumption behind the 300 s threshold (recorded trade-off, #1375):** it relies on the production wall clock `Date.now()` plus dispatch latency — `acquiredAt` is written by the parent worker *before* agentd even receives the request, and the 60 s grace only has to cover normal IPC/dispatch latency; if the system clock jumps materially forward, or dispatch latency exceeds that 60 s margin, an unknown-but-alive child's lease could in principle be reclaimed (children this process dispatched itself, tracked in `detachedLive`, are still unaffected — known-alive wins regardless of on-disk age).

**Judgement criterion** (`runner/test/delegation-admission.test.js`, `agentd-subagent-lifecycle.test.js` `#1369-*`): a `child_capacity_full` reject yields a model-visible `ok:false` (not `ok:true`) with the roster terminal + lease released; success ack still returns `ok:true`; timeout / `ipc_*` / abort yield `dispatch_unconfirmed` with no cleanup; a mark-running PUT returning `cancelling` spawns no worker and replies `cancelled_before_start`; slow-PUT concurrency does not double-count; another parent's live lease survives the local sweep while a definite-reject lease is reclaimed; `child_already_running` returns `ok:false` **without** cleaning the still-running sibling's roster/lease; `sendDetachedAck` / `recordChildTerminal` / notify / seeding / cancel all key on the **engine `childKey`** (a `#1369-REVIEW ①②③` set with `childKey ≠ runId`). Reverting any of these implementations turns the matching test red.

## Appendix: quick reference of key upstream facts (measured on erix-agent v0.3.5)

| Fact | Location |
|---|---|
| `LoopEvent` typedef (8-kind union) | `src/loop.js:532-543` (the union is at :533) |
| `JudgeEvent` typedef | `src/loop.js:545-552` |
| `runToolLoop` parameter typedef | `src/loop.js:562-617` |
| return-value typedef (`termination` union at :622) | `src/loop.js:618-626` |
| abort → `termination.reason="aborted"` mapping (`fail()`) | `src/loop.js:712-717` |
| `emitEvent` synchronous void (`onEvent?.(event)`) | `src/loop.js:1124-1126` |
| resume dedup (`executedToolIds` / `checkpointResults`) | `src/loop.js:1179-1180` |
| checkpoint pairing check (`hasCheckpointStore`) | `src/loop.js:1181-1184` |
| fail-closed throwing `checkpoint_failed` (before / after tool execution) | `src/loop.js:1249-1255` / `:1317-1322` |
| `TranscriptStore` interface typedef (6 methods) | `src/store/file.js:186-194` |
| dedupKey → recordKey / dedup before append | `src/store/file.js:51-56` / `:167` |
| checkpoint overwrite write (tmp+rename); `appendCheckpoint` = alias of `saveCheckpoint` | `src/store/file.js:279-297` |
| public export list (runToolLoop / providers / store / config / compaction / judge) | `src/index.js` |
| tools subpath exports (jail / file-tools / registry / providers / recall) | `src/tools/index.js:1-9` |
| package exports (`.` / `./tools` / `./contract-tests`) | `package.json:23-27` |
| session management / skills / MCP are permanent non-goals | `docs/requirements.md` §2 "non-goals (never done)" |
| host upgrade notes (fail-closed / explicit task / adapter-package retries / judge default) | `docs/host-upgrade-guide-v030.md` §0 / §1 |
