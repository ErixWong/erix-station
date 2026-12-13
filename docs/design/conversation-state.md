# Session state model: three-layer lifecycle and session-scoped transcript (issue #77)

> **Language:** English · [简体中文](conversation-state.zh.md)

> Status: **Implemented** (re-checked 2026-11-10: `chat_sessions` + `transcript_rounds` are in the production DB, `appendUserTurn` is on the write side, P1's `archiveRunData`/`sweepRunDataDir` are in `runner/lib/run-data.js`). **Per-phase status lives only in that §5 table** — that table is the single source of truth (P2 implemented, P3's PR①②a②b③ done, only ②c residual-data convergence remains).
> Basis: `design/principles.md` (invariant 3 "DB is the source of truth for state", D8 "the isolation unit = **the project directory (cwd)**"; the original worktree design was voided by the D8 revision ⇒ [`fde-platform.md`](fde-platform.md) appendix A.1),
> `design/runner-integration.md` (erix-agent `runToolLoop`/`TranscriptStore` anchors),
> issue #64 (artifact reclaim) / #69 (history injection, transitional plan) / #70 (the merged first-version injection).
> Reference frame: **pi coding agent** (`@earendil-works/pi-coding-agent` docs/sessions.md,
> session-format.md, compaction.md) — a production-grade implementation isomorphic to erix-agent's store mechanism.

## 1. The problem: three lifecycles welded onto the same runId

The collaboration scenario has only three kinds of state, but their lifecycles, consumers, and recovery semantics are entirely different:

| State | Content | Lifecycle | Consumer | Where the truth lives |
|---|---|---|---|---|
| **Execution (run)** | processes, leases, event stream, billing | minute-scale, disposable (cattle), can crash and be discarded | portal ops / UI live stream | DB (runs/run_events/run_queue) |
| **Conversation** | messages + tool calls + reasoning trace | as long as the collaboration with a human (days~weeks), monotonically growing, needs compaction | **the model** (needed every turn) | ⚠️ currently split (see below) |
| **Workspace** | code files, artifacts | longest, spans everything | human + model | the project directory (cwd; before the D8 revision it was a worktree) / git / artifacts (#64) |

The root cause of the current state: **runId is simultaneously the ops unit and the transcript key**, which splits the conversation truth into two halves —

- `messages` table: plain text (for UI rendering), drops the tool_use/tool_result blocks;
- the engine transcript (per-turn records `transcript_rounds`; the ~~snapshot table~~ was retired along with issue #640, recovery relies only on the ledger): byte-level but **sharded by run**, and purged during terminal-state cleanup.

What the model needs each turn is byte-level context (the fact "which file did I write last turn" is hidden inside the write tool call), and neither half is a complete answer. #70's text injection is a transitional plan: the direction is right (the host supplies it explicitly), the data source is wrong (plain text + manual truncation).

## 2. Reference frame: pi's two key decisions

pi's session model (local single-user, no remote host) is **isomorphic** to erix-agent's store mechanism, but more thorough:

1. **The truth is append-only, never deleted**: one session = one JSONL tree file, every entry (message / tool / compaction / branch summary) is appended and, physically, never deleted. compaction is a **view layer** — it appends a `CompactionEntry` (summary + `firstKeptEntryId`); the context sent to the LLM next time is rebuilt from "summary + kept segment"; the truth layer is kept in full.
2. **User messages land on the tree first, execution is only a consumer**: each user message appends a node to the tree, execution (the agent loop) has no identity and can be discarded at any time; crash recovery = reload the file.

Contrast conclusion: erix-agent's store (round 0 seed archived + each turn accumulated by appendRound) **is already an append-only accumulation model** (`resume-manager.js:245`); what's missing is not the mechanism but station's wiring — the transcript key uses runId, and terminal-state cleanup deletes the truth like trash.

## 3. Target state

```
用户视角：一个 session = 一段连续对话 + 一个工作区
              │
    ┌─────────┼──────────────┐
    ▼         ▼              ▼
 会话真相    执行单元       工作区
 session-scoped          项目目录/artifacts
 engine transcript
 （key=sessionId，跨执行累积，append-only + 归档 TTL）
    ▲
    └── 每轮执行 = 「在树上追加一轮」：
        worker 领任务时拿到「树 + 新叶子」，崩溃不影响树
```

- **run is demoted to a pure ops unit**: claiming tasks, leases, events, billing — it carries no conversation semantics
- **single source of conversation truth**: engine transcript, key = session, carried by the DB, append-only + archive TTL
- **messages table is demoted to a UI projection** (projected from the tree), no more double-write
- **a new user message lands on the tree first, then is dispatched**: portal receives the message → writes the session transcript → dispatches execution

### 3a What is said while running: enqueue first, land on the tree only at delivery (issue #370)

The target state previously only specified "how messages enter the tree", not "when **a message that arrives while the task is running** enters the tree". The clarified stance:

```
运行中进来的话 ──► queued_inputs（DB，模型看不见，UI 显示为「待发送」）
                        │  run 终态（五处产出点之一）
                        ▼
                  postMessage（唯一发送路）──► transcript + messages 锚点 + 新 run
```

Three non-negotiable points:

- **Enqueueing never writes `messages` / `transcript_rounds`**. §6 defines `messages` as pure anchor rows with the body truth living in the tree; and once a **not-yet-spoken message** enters the tree, it is at once seen by the model and rendered by the UI as "sent" — that implements "queued" as "interrupt-and-lie". Only at the moment of delivery does it go through the existing write path; **the enqueue surface writes zero to layer ①/②**.
- **The queue is state, not history**: the truth lives in `queued_inputs`, the snapshot is given in full by the session detail, and the SSE `queue_update` is only a notification (not written to `run_events`, not part of replay). This distinction is what lets it still be there after a refresh, a device switch, or a reconnect after a drop — and it is exactly why pi's in-memory queue (`Agent.steeringQueue`, whose own comment admits "dead wrapper (no state) means the queue is gone") cannot be copied verbatim under this architecture. **But "the moment of delivery" is a boundary**: from that moment that line is **no longer queue content**; it has already gone through the existing write path and become an ordinary user message (**history**), so its display lands in **the conversation stream** (the `queue_update` frame carrying `delivered` is it, and the front end emits a user bubble on the spot accordingly), **not in the queue bar** — the queue bar holds only those not yet spoken (issue #799).
- **`queue_update.blocked` is a reason code, not a failure; pushing it does not consume the queue row either** (#805): the row is still `pending`, the next terminal state will come to fetch it again, so the UI renders "this line wasn't sent this turn + why", not "send failed". **And not every reason goes to the UI**: only `not_deliverable_at_terminal` / `container_not_running` / `deliver_failed` emit a frame; a claim CAS preempted by a terminal state elsewhere (`claimed_by_other`) is a normal handshake — the winning side pushes a frame carrying `delivered` itself — and if the session is archived / gone there is no recipient (`drainAfterRunTerminal` returns `null` directly for a non-active session, no code at all) — both are **deliberately not sent**, not omissions. For the per-code stance and reasons see `docs/api/portal.md` §5.3 footnote.
- **Delivery is driven by the server at run terminal state, not by the browser**. pi/pi-web dequeues via an `agent_end` callback, which is a callback inside the browser process: closing the page = that line evaporates. This station is "containers are cattle, the DB is the truth", so the dequeue point must be at portal's **terminal-state production points** (five of them, see `docs/data/model.md` §1.29 and the wiring assertions in `portal/test/queued-inputs-wiring.test.js`) — close the page, the queue is still there and will still send.

Steering (steer) does **not change the tree's shape** under this model: it only makes the current run stop at a turn boundary (runner §6.3-8b); then that line is appended to the same session tree as an ordinary user message, and a new run is started to continue. The conversation truth is still single-sourced, and run is still just an ops unit.

## 4. Engine current-state check (source-code evidence, revised evening of 2026-09-24)

- transcript accumulation: when not resuming, initialMessages/initialUserMessage are archived as the round 0 seed (`resume-manager.js:245`), each turn appendRound appends to the same key — cross-call accumulation **is supported**
- byte-level recovery: with `resume: true`, `store.load(key)` restores in full (including tool_use/fold/semantic state, `resume-manager.js:68`)
- **Gap (initial judgment, later overturned by the CLI)**: the resume path `ctx.messages = restoredMessages` overwrites directly (`resume-manager.js:89`), initialMessages is silently dropped — erix-agent#135 was filed on this basis
- **The CLI's existing answer (bin/cli.js:566-614, bin/repl.js:602-656)**: transcript key = the `--session` session ID; each turn load queries history, if there is a record → the host calls `appendRound` itself to pre-write the new user message (round=latestRound, dedupKey unique) → `resume: true`; repl explicitly does not pass initialMessages when resuming (`...(resume ? {} : { initialMessages, initialUserMessage })`). **Multi-turn continuation needs zero engine changes**, #135 was revised into a request to document the contract (present-day read of the pinned erix-agent: `store.load(runId)` at bin/cli.js:950, `store.load(options.session)` at bin/repl.js:545 and the resume branch at bin/repl.js:906-911 — the `resume-manager.js` anchors in the three lines above are the code positions this doc was written against and have since moved upstream)
- Conclusion: P2's dependency is released, copy the CLI pattern verbatim; the discriminator between crash-retry and the next turn = the record's dedupKey (suggest `<key>:input:<messageId>`) being idempotent

## 4.1 Target-state wiring diagram (station side)

```
engine 视角：runToolLoop(key=sessionId, resume=有记录, store)
  ├─ 空本子（会话首条）→ 不 resume，initialUserMessage 全新路径
  ├─ 新消息未入档（正常下一轮）→ worker 预写入 appendRound（dedupKey 幂等）→ resume
  └─ 消息已入档（崩溃重跑 attempt>1）→ 直接 resume（不重复写入）
runId：退回纯运维身份（runs 表/事件流/租约/计费），不进 store key
```

## 5. Phased delivery

| Phase | Content | Depends on | Status |
|---|---|---|---|
| **P0** | this design finalized; upstream issues (resume + new user turn); tracked by #77 | — | this document |
| **P1** | #64 R1: artifact reclaim + **terminal-state cleanup semantics fix** (archive TTL on the truth layer replaces physical deletion, clearing only views/temporary artifacts; `ERIX_RUN_DATA_TTL_HOURS` semantics extended from deletion to archiving) | — | **Landed** (the status cell originally read "to be scheduled", inconsistent with the implementation, corrected along with #777 batch C): `runner/lib/run-data.js:247` `archiveRunData`, `:294` `sweepRunDataDir` (with an `archiveTtlHours` argument); artifact-side capture is in `runner/lib/artifacts.js`; cases see `runner/test/run-data.test.js` |
| **P2** | #81 P2: switch the store key to the session dimension (**copy the CLI pre-write + resume pattern verbatim, zero engine changes**): portal per-turn records indexed by session (table migration), worker becomes a tree consumer, new messages pre-written (dedupKey idempotence discriminator) | none (the CLI has validated the pattern) | **Implemented** (`feat-260924-06-session-transcript`: migration 0006 + portal S1–S6 endpoints + worker three-branch assembly; deployment order: portal first, FDE image after) |
| **P3** | messages table demoted to a UI projection; #70 text injection retired (**PR③ finalized as whole-chain deletion, no fallback kept**) | P2 stable (implemented) | **contract finalized (§6)**; PR①/②a/②b/③ done (read-path projection → POST transaction writes transcript → stop double-write/switch data source → retire injection), only **②c residual-data convergence** remains |

## 6. P3 implementation contract (finalized 2026-10-08)

> Decider's call (conversation record): ① "as soon as you speak, it should be written to the store"; ② "a projection is not context creation, it is the same data seen from another angle"; ③ "what is compacted is the context, what is displayed is the historical messages". ④ revised after PR① on-device inspection: historical sessions are not deleted, the projectable transcript input rows are backfilled incrementally.
> The upstream gap has been filed: intranet Gitea issue #95 (erix-llm-kit; the host-side display projection contract is missing, including an anti-pattern and a helper request. The host name is in the cold layer `~/projects/docs/station-dev-machine.md`)

### The four contract clauses (the implementation must obey)

| # | Decision | Rationale / basis |
|---|---|---|
| **①** | **portal writes the session transcript directly inside the POST-message transaction** (reusing the existing idempotence key `dedupKey = <sessionId>:input:<messageId>`); **delete runner's "pre-write" branch** | currently portal writes `messages` first + enqueues, and runner backfills the transcript only after picking up work → there is a window in between (message already visible, transcript not yet written) → a fault line → only text injection can serve as a fallback. The write moment is moved earlier to the instant the message lands in the DB, and the writer changes from runner to portal (portal is already the DB authority, no need to go through the S2 writer lease endpoint) |
| **②** | the message list is **derived from the transcript at read time** (a projection): `id` is generated by a deterministic rule (stable across refresh), `seq` reuses the existing `chat_sessions.last_seq` allocator (shares the sequence with `run_events`), `attachments`/`run` attribution stays in the `messages` **anchor rows**; **content is no longer double-written**, and **no materialized table/cache is introduced** (revisit if [measured] to be slow) | what overlaps is only "text content"; what `messages` owns exclusively is UI metadata (seq/attachments/run attribution), and what the transcript owns exclusively is protocol detail (tool calls, reasoning, structured parts, fold state). Making the overlapping part single-sourced and leaving the non-overlapping parts each to its own → structurally it can no longer fork |
| **③** | **the UI always displays the full `record`**; `folded`/`foldedPayload` **act only on the model context** (context throttling), not as displayed content (PR②b refines: "full `record`" = the display fields the official projection gives; `foldedPayload` per the official rules shows only "summary + range + navigation pointer") | the decision-maker's original words "what is compacted is the context, what is displayed is the historical messages" |
| **④** | **keep no read-time legacy-data compatibility branch**: a one-time incremental migration adds `:input:<messageId>` rows for historical user messages that lack transcript text evidence; **old sessions are not deleted**, and the projection code does not read `messages.content` as a fallback | on-device evidence shows that deletion would lose data still needing display; the migration only adds, never changes, both preserving old conversations and allowing the projection fallback to be removed |

The projection attribution of user messages must also be deterministic: `<sessionId>:input:<messageId>` maps exactly by message ID (after PR②b the discriminator = the `meta.dedupKey` brought out by the official projection; it takes effect if either the DB `dedup_key` column or the field inside the record exists), **once it hits, it no longer participates in text matching**; other transcript rows (whether or not they carry `run_id`) traverse their user text in projection-output order (the injected text of `meta.synthetic` is excluded — engine injection must not hijack a real user anchor), and are matched exactly against the not-yet-claimed non-synthetic user anchors of the same session by `seq` ascending, claiming the first identical text. The anchor queue grouped by text uses a monotonic cursor, to avoid each candidate repeatedly scanning all anchors. With no exact match, leave it blank; do not infer attribution from a row's `run_id`, time/position order, or the `messages` anchor content. Assistant text is still grouped by run: an explicit `run_id` row uses that ID, and session-scoped rows use the run derived from transcript segmentation (single-run-session fallback, see PR②a/#81).

### Landing points and replaceability

- **Projection logic converges into a single module** `portal/src/session-view.js`, and the read path goes only through it. **The read side has switched to this repo's projection `portal/src/display-projection.js` (source see the file header) (closes the loop on #95)**:
  the derivation of "text / blocks / reasoning / folding" has been provided since PR②b by this repo's
  `projectTranscriptForDisplay(records)` (`portal/src/display-projection.js`, source see the file header),
  **the only in-house part left is the anchor-metadata mapping**. The three rules the official projection does not undertake and station still does:
  ① **anchor metadata** (`id`/`seq`/`run_id`/`attachments`/`synthetic`/`created_at` taken from the `messages` anchor row — the engine has no concept of a "message row");
  ② **run attribution of assistant text** (the projection output does not carry `run_id`, yet the UI's assistant bubble must land on some run: an explicit `run_id` column → that run,
  a session-scoped row uses transcript segmentation, single-run-session fallback);
  ③ **user-anchor claiming for non `:input:` rows** (what the engine's per-turn record carries is a **turn-level** dedupKey, with no messageId, and the user text of a crashed run exists only in
  the historical snapshot of later runs → such rows are still claimed by "exact content equality"; rows carrying `<sessionId>:input:<messageId>` uniformly use
  `meta.dedupKey` for exact mapping and no longer participate in content matching).
  Per the official contract, **the projection output shape is a stable contract surface** (`role`/`text`/`blocks`/`toolCalls`/`reasoning`/`folded`/`round`/`ts`/`meta`),
  the `RoundRecord` internal fields are not → this module no longer reads the structure of `messages`/`response`/`foldedPayload`; unknown `meta` keys are ignored.
  Two refinements to the display stance: `reasoning` is separated from the body (not put into the DTO `content`); a folded turn, per the official rules, displays
  "summary + range + navigation pointer", and the `foldedPayload` original text does not enter the conversation stream (the DTO is anchor-driven, with no anchor able to carry the official system fold row,
  so the fold summary only tops up when that run has no assistant body of its own — consistent with contract ③ "what is displayed is the historical messages"). The **structured data source of the fold rendering is `folded.facts` (#816)** (title / interval / origin / tool footprint, etc., a missing sub-key means unknown), but the `foldedPayload` original text still does not enter the conversation stream. The session-level fold index `session.folds[]` (#816 step ②) is the data source for the resident bar; it is not limited by the message window.
- **The conversation-stream DTO passes through the projection display fields (issue #188)**: the assistant anchor DTO of `GET /api/sessions/:id` additionally carries this repo's projection
  `toolCalls`/`reasoning`/`blocks` (**verbatim, passed through under the original names**, and if absent the key is not written — no `undefined`/`null` placeholder stuffed in);
  the host's own UI metadata (`id`/`run_id`/`seq`/`attachments`/`synthetic`/`created_at`) keeps its semantics and naming unchanged.
  The front end's **load/refresh path** rebuilds tool cards and reasoning display accordingly (reasoning separated from the body, collapsed by default and expandable), and with the live/history event stream
  **shares the same `toolCards` Map, merging idempotently by callId** → one call renders only one card; the live incremental stream (SSE) behavior is unchanged.
  since erix-agent 0.16.0 the projection provides stable view keys `turn.key` / `toolCalls[].key` (unique within a single projection, deterministic for the same input,
  generated from input position; **not a persistent ID, and not a provider `tool_use.id`**) — upstream #100 (`toolCalls[].id` optional/repeatable)
  is delivered by this: the DTO passes `toolCalls[].key` and `turnKeys` through verbatim (run aggregates each turn's `turn.key`); when the provider `id`
  is missing the front end uses the upstream `key`, and only when both are missing does it fall back to an "anchor message id + in-projection block index" fallback key (the host does not inject fields into the upstream shape, #95 red line).
   **The exception (issue #283) was retired at #303**: since engine 0.34.0 `toolCalls[].durationMs` is given by the projection itself, the host **no longer**
   appends a duration after the projection (that join which read its own `tool_calls` by `(run_id, call_id)` has been deleted, reading it again will be blocked by the guard).
   The host keeps only one defense: when upstream occasionally writes out a non-finite number it **strips the key** (not storing 0), and only when stripping does it copy a new object. The stance is in `docs/api/portal.md` §4.2
   and `docs/data/model.md` §1.13 (existing-data reconciliation).
- **The write side (contract ①) implementation division of labor has switched to the engine API** (erix-agent 0.15.0 `appendUserTurn`, closes the loop on upstream #97): the pre-write inside the POST transaction is undertaken by the engine for round derivation, dedupKey generation, record form and idempotence discriminator; station only provides a minimal store adapter `portal/src/transcript-store.js` (`load`/`appendRound` reuse the caller's transaction client, the DB column form is column-by-column equivalent to the original hand-rolling era, the "write transcript first, then enqueue" order unchanged). The idempotence main discriminator switched from the DB `ON CONFLICT` to the engine's dedupKey-based load discriminator (sequential replay); `ON CONFLICT` is kept as the last concurrency defense (concurrency on the same key is serialized by the session `FOR UPDATE`, satisfying the engine's precondition of "initiated within the receiving transaction"). **Since 0.17.0 the pre-write goes through a point-query fast path** (the store implements `loadByDedupKey`/`loadMaxRound` in pairs, upstream #157 / station #193): inside the transaction there is no longer a full load — first a point-query by dedupKey, a hit returns the existing record immediately; only on a miss does it take `MAX(round)` to derive the round and then `appendRound`, so the cost no longer grows with the number of session rows.
- Relationship with upstream ADR-018/0.12–0.14 contract: this contract only concerns the **read/display side**; the write-side multi-turn pattern where portal first commits the session transcript and worker then resumes is in upstream issue #135 (this contract's ① is precisely the convergence of its implementation in station, taken over by `appendUserTurn` since 0.15.0).

### The carrier stance for per-row projection and the #339 characterization correction (issue #339, 2026-10-22, zero product code)

**Why a section is needed here**: since 0.23 "one turn = multiple rows" — a carrier row `<key>:engine:round:<n>` (whose body has been moved into
`:msg:` rows, `messages` empty) + body rows `<key>:msg:<n>:<seq>`, and crash recovery also writes an extra row
`<key>:engine:round:<n>:resume`. And this station's `projectSessionMessages` feeds the official projection **row by row**
(`projectTranscriptForDisplay([record])` one row at a time, because each turn must be mapped back to its DB row for run attribution and key-name segmentation).
Per-row projection must first answer a question upstream never answered: **which candidate row does this turn's body hang on?** That is the "carrier" stance.

**How the carrier is picked** (the single landing point `portal/src/transcript-fold.js#isRoundCarrier` + `planFold`):

- **Candidate** = a **non-message row** whose key ends with `:round:<n>` or `:round:<n>:resume` (`<key>:engine:round:<n>`,
  `<key>:round:<n>`, `<key>:engine:round:<n>:resume`; the predicate is isomorphic to upstream `store/message-rows.js`).
- **Each turn takes the first candidate in row order** (the `group.carrier === -1` guard); the remaining candidate rows are **kept as-is** (neither merged away nor rewritten).
- **Row order** = the production SELECT's `ORDER BY round ASC, append_seq ASC` (the same stance as `docs/api/portal.md` §9.8b S1);
  inside, `projectSessionMessages` further **stably** re-sorts with `compareTranscriptRows` (`round` → `created_at`); when the two agree,
  "the first one" is the first in `append_seq` order. ⚠ **known boundary ([measured])**: when `created_at` and `append_seq` disagree (clock rollback)
  the carrier follows `created_at` — the secondary key is `created_at`, and `append_seq` **does not participate** in sorting. Both orders are already pinned in
  `portal/test/session-view-resume-carrier.test.js`. ⚠ Also: `foldTranscriptRows` / `foldLedgerRecords`
  **do not sort themselves** (sorting is the caller's responsibility, isomorphic to upstream), so the "first carrier" stance holds only **after the caller has sorted**.
- **This is a choice this station introduced for "per-row projection", not the upstream stance**: upstream `foldLedgerMessages` / `foldMessageRows`
  **do not recognize a carrier at all** — they only stitch messages back into turn rows by `seq`, `round` is a grouping key, and there is no "pick which turn row" step.
  So "take the first carrier" cannot be cited as existing semantics of the engine's read path.
- **The next slice (engine read-path folding) will become the second consumer of `transcript-fold.js`** ⇒ it must reuse the same `planFold`
  (`foldTranscriptRows` making `recordOf` injectable is exactly for this); **no writing a separate carrier rule each**.

**The #339 characterization correction (the original judgment was wrong, the trace is kept)**: the to-be-investigated item recorded in §8.38 was "when the same round has both `…:engine:round:<n>` and
`…:engine:round:<n>:resume`, per-row projection may render two cards for the same `tool_use` (one with a result, one without)", with an appended line
"it also exists on 0.22, not a regression introduced by 0.23". The corrected judgment after re-review:

- **The mechanism holds**: when the two candidate rows of the same round **both carry the same `tool_use`**, the projection does render **2 cards** (same `call_id`, and the same view key
  too); if the `:resume` one does not carry `tool_result`, it is "one with a result, one without". Already pinned into a sentinel via [measured]
  (cases 3/4 in `portal/test/session-view-resume-carrier.test.js`).
- **Reachability does not hold ⇒ reclassified from "defect to fix" to "a pinned sentinel"**: ① running
  `GROUP BY transcript_key, round HAVING count(*) > 1` on the two kinds of carrier rows in the dev real DB ⇒ **0 rows**; ② the production projection over 62 sessions, under both uniqueness discriminators `(round, call_id)`
  and `(run_id, round, call_id)`, has **0 duplicate cards**; ③ 0.22's `src/loop/resume-manager.js`
  has a same-round mutual-exclusion guard (two carriers never coexist in the same round); ④ when 0.23's `src/loop/orchestrator.js` writes the `:resume` row it is
  `messages: cloneState(resumeEngineText)`, and `resumeEngineText` only collects two kinds of
  **engine control text** — the direction hint / the reached advisory — and contains no `tool_use` ⇒ structurally it cannot produce a second card.
- **The original sentence "it also exists on 0.22" was a misjudgment at the time**: 0.22's **read-side consequence** (if a double carrier really existed) is isomorphic to 0.23, but its **write side cannot produce**
  this shape (the mutual-exclusion guard). The accurate statement: **this shape is unreachable on the write side of both 0.22 and 0.23; on the read side it is a known degraded surface, pinned by a fixture sentinel**.
- **Why not "fix it in passing"**: with multiple candidate rows in the same round, "take only one" **already is** the existing behavior (take the first); all the remaining difference lies in
  "the second candidate row carries its own body", which is exactly the shape the write side cannot reach. Adding read-side discard logic for a zero-reachability surface would only introduce
  the risk of "silently dropping content" (see the bottom line below).
- **Discriminator discipline**: no "is-it-duplicate" discriminator **may group by `run_id`** — a session-scoped row's `run_id` is always **NULL**
  (migration 0015, `putSessionRound` writes `VALUES (NULL, …)`); grouping by it adds no information and can only judge the rows of the same round as different groups
  ([measured]: a same-round double carrier with one `run_id` having a value + one NULL, judged "no duplicate" by `(run_id, round, call_id)` while the DTO really has
  2 cards ⇒ the discriminator is dead). Use `(round, call_id)` as the hard discriminator.

**Bottom line: no silently dropping content** (same semantics as upstream `foldMessageRows`): when the carrier is **absent** (pagination cut in the middle of a turn, or a crash before the turn row
is persisted), the foldable message rows **stay in the array as-is** — each its own record, its `key` and `round` are its own, `partOf` is not merged,
not one byte changed. **Not** dropped, and **not** stitched into a new record. The cost is that this page's projection cannot produce that turn's tool cards (the body is still in the DB,
turn to the page that has the carrier and it folds back); this is an acceptable degradation, "content loss" is not.

### Breakdown (four independently acceptable PRs)

| PR | Content | Acceptance |
|---|---|---|
| **① read-path projection** | define the projection DTO and derivation rules (`id`/`seq`/`attachments`/`run` attribution/fold rendering), `GET /api/sessions/:id` goes through the projection; `messages` is still double-written (this PR does not touch the write path, to keep it rollback-able); with a **transition fallback**: when the current write path has not yet landed user input into the transcript, an anchor lacking derivable content temporarily falls back to its own content | root `npm test`, frontend `vue-tsc` + vitest, `wp3a`/`wp5` e2e; DTO fields and semantics unchanged → **zero front-end change** |
| **②a land on the tree first, then enqueue (this PR)** | portal writes the session transcript inside the POST transaction; delete runner's pre-write branch; add a 0015 one-time backfill of historical user input; delete PR①'s projection content fallback | root `npm test`, frontend typecheck/vitest; on-device the main agent verifies same-session multi-turn, crash resume and transcript/projection equivalence (all non-synthetic messages have transcript evidence and are non-empty) |
| **②b stop content double-write and switch the data source** | `messages` demoted to anchor rows (stop writing `content`); the terminal-state idempotence comparison switches from `messages.final_text` to the transcript; the AI title's first user text is now taken from the transcript | root `npm test`, the two frontend items, `wp3a`/`wp3b`/`wp5` e2e |
| **②b-read side (done, `feat-261008-11-display-projection`)** | the read side's text/blocks/reasoning/folding derivation is now provided by this repo's projection `projectTranscriptForDisplay` (`portal/src/display-projection.js`, source see the file header) (closes the loop on #95), in-house only the anchor-metadata mapping remains; delete the branch PR① added for content-matching `:input:` rows (changed to `meta.dedupKey` exact mapping) | root `npm test` (0 failures), frontend `vue-tsc` + vitest (272 items); full-DB on-device equivalence re-verified by the main agent |
| **②b-B1 change the text read points' source (done, `feat-261008-12b-reread-source`)** | **the 6 read points of `messages.content` have been re-sourced (B1)**: all take text from the transcript projection (shared module `portal/src/session-text.js`, internally reusing `session-view.js`'s `projectSessionMessages`/`recordForProjection` stance, not writing another projection) —— ① AI-rename context, ② auto-title fallback-chain head, ③ topic-drift latest one, ④ the claim ticket's `task` (exact single-row hit by `<sessionId>:input:<messageId>`, `attachments` still from `messages`), ⑤ issue #69 history rows (anchor set/exclusion/budget truncation unchanged, only the body is re-sourced), ⑥ the terminal-state idempotence comparison's `stored.final_text`. **This item does not stop writing content** (behavior-preserving): `messages.content` is still written as before, and only when the projection has no evidence for that anchor does legacy fall back to the column (rows before migration 0015; legacy-only, not used for new sessions) | root `npm test` (0 failures, baseline 679 items all green + 16 new), frontend `vue-tsc` + vitest (272 items); each read point has at least 1 "body from the transcript" assertion, ② additionally contains the "fallback order when the input row is not found" case |
| **②b-B2 stop writing content (done, `feat-261008-12d-stop-write`)** | **`messages` demoted to pure anchor rows**: the last two `messages.content` write points (POST user row / terminal assistant row) now write an empty string —— the text truth of user input has already been landed on the tree by contract ①'s `appendUserTurn`, and the terminal answer is written to the transcript by the engine. The assistant row's precondition "create a row only if there is terminal text" is **unchanged** (it decides whether to produce an anchor), it just no longer carries the body; the `content` column is still `text NOT NULL` (**baseline `schema.sql` frozen, no DDL change**). **The legacy fallback is kept** (new rows have empty-string content → the projection always has evidence → it won't trigger; the fallback is only meaningful for old rows before migration 0015). The `POST .../messages` 202 response body's `message.content` is changed to **echo the request body** (no longer read back from `messages`), otherwise the user bubble rendered by the frontend `send()` would become empty. Forward constraint: **host-injected rows with `synthetic = true` (judge/wrapup) must still write the body** (they have no corresponding turn in the transcript; the read-side `session-view.js`'s `anchor.synthetic === true` branch and `session-text.js`'s `CASE WHEN synthetic THEN content END` take the anchor's own text); currently the whole DB has no such write point, already pinned with a constructed case (`session-text.test.js` / `session-view.test.js`) | root `npm test` (0 failures, baseline 695 items→698 items), frontend `vue-tsc` + vitest (272 items); each of the two write points has a "DB content = empty string" assertion, the read path's existing projection/DTO cases all green; on-device `wp3a`/`wp3b`/`wp5` re-verified by the main agent |
| **②c residual-data convergence (to do)** | backfill the residual rows before 0015 to transcript evidence, then converge/retire `session-text.js`'s legacy fallback branch (B2 only stops writing, **does not delete the fallback**: deleting it would lose the body on old sessions on the spot) | root `npm test`, the two frontend items, e2e |
| **③ retire the text injection (done, `feat-261008-13-retire-history-injection`)** | **whole-chain deletion, not narrowing the fallback**: the claim ticket's `run.history` field, `tryClaim`'s history query and `HISTORY_DEFAULTS`/`normalizeHistoryBudget`/`truncateHistory`, `session-text.js`'s `fetchConversationTurns` (originally the 5th text read point), `portal/src/config.js`'s `historyMaxMessages`/`historyMaxBytes` (env `STATION_HISTORY_MAX_MESSAGES`/`STATION_HISTORY_MAX_BYTES` retired too, see `docs/env.md`), `RUN_START.history` and the `history_count` log, `runner/lib/history.js` (`mapHistoryToInitialMessages`) all retired. **Finalized stance: the sole source of session context = transcript resume; an empty notebook relies on the ticket's `task` (the engine's round 0 seed) —— the engine's two branches never pass `initialMessages`** (aligned with upstream CLI `repl.js`'s `...(resume ? {} : { initialUserMessage })`). `run.task` is kept: the empty-notebook path still needs it, and it is the input to notes/title (`resolveFirstUserContent` accordingly only takes `task`). Reason: the write-side input has already been landed on the tree by `appendUserTurn` inside the POST transaction (PR②a), and the read-side body truth = transcript (PR②b), so the injection has become dead weight; and it is exactly the cause of thinking models being rejected upstream (`reasoning_content must be passed back`, evidenced in the `deploy/migrations/0007` header) | root `npm test` (0 failures, 691 items: 690 pass 1 skip; the injection cases deleted, resume/empty-notebook-seed regressions added), frontend `vue-tsc` + vitest (272 items); `wp3b`/`wp5`/`wp6` e2e and the FDE image rebuild re-verified on-device by the main agent |

> **Transition fallback, backfill decision, and [measured] basis**: PR①'s transition fallback once hit 30 times. A full-DB on-device check found only 2 of 64 sessions have a `:input:<messageId>` row; spot-checking session `d86dda63-fc52-481c-9994-65ff29cb5eee`, its user text returns 0 hits when searching `record::text` across the whole transcript. The reason is that the old POST write path only wrote `messages`, not the transcript. We chose migration 0015's backfill rather than deleting old sessions, to preserve historical data and let old sessions keep rendering; the backfill only INSERTs, is idempotently replayable, then the projection fallback is removed, and content lacking evidence is left empty.

### `messages` column semantics (P3 PR②b B2 finalized: `messages` = pure anchor rows)

| Column | Semantics after B2 |
|---|---|
| `seq` / `attachments` / `run_id` / `synthetic` / `created_at` | **UI metadata exclusive to `messages`** (the engine has no concept of a "message row": seq is assigned by `chat_sessions.last_seq`, `run_id` is this platform's foreign key) —— always taken from here |
| `content` | **only two kinds of rows are meaningful**: ① host-injected rows with `synthetic = true` (judge/wrapup, no corresponding turn in the transcript, the body can only land in this column); ② **legacy data** (rows archived before migration 0015 / B2 whose body still stays in this column, read only by `session-text.js`'s legacy fallback). **New rows after B2 are always an empty string** (the column is `text NOT NULL`, so it writes `''` rather than NULL, no DDL change) |

The two write points (`portal/src/sessions.js` user row, `portal/src/internal.js` terminal assistant row) both write `''`; the read side (`session-view.js` conversation-stream DTO + `session-text.js`'s 5 text read points —— of the original 6, the "claim history downlink" was retired along with **PR③**) uniformly takes text from the transcript's official projection. **The read side must not add a new fallback read on `content`** (besides the two kinds of rows in the table above); when a new row's projection has no evidence it is left empty per contract ④.

### Adjudicated (UI round-number stance, 2026-10-08)

**By default the per-turn round number is not shown** (adjudicated in issue #190). Verification conclusion: the conversation-stream DTO **never carried a `round` field**, and the frontend never rendered a round number (the horizontal bar users see is the judge/stop hint); the industry (ChatGPT/Claude/Cursor/Cline/pi web) likewise does not label round numbers.

Stance clarification: **a round ≠ the number of tool calls** —— a round = the model being called once (a think→act round trip), within one round 0 or more tools may be called (on-device [measured]: a single round had at most 49 tool calls). A round is a **diagnostic quantity** (7 of 58 on-device runs ended with `max_rounds_cap`), not a progress bar.

The round number is kept only in **positions with information value**: ① the fold banner's **range** (`已压缩第 r1–r2 轮` — i.e. "compacted rounds r1–r2"; the DTO's `folded.foldedRoundRange`, #189); ② the run summary (on demand); ③ a debug switch (on demand). The real need behind "should we open a new session" is turned into **#197** (message count + compaction count + hint; compaction = the real signal that the engine is dropping early details).

### Adjudicated (three pieces of fold rendering, #816 steps ③⑥)

The data source is `session.folds[]` (session-level, **always present**, not limited by the `messages` window; the contract is in the `session.folds[]` section of `docs/api/portal.md`);
the read-side narrowing and derivation are all gathered in `portal/frontend/src/lib/foldIndex.ts` (pure functions + spec, the template only interpolates). The three rendering pieces, one sentence each:

- **Resident bar**: above the message stream, **outside the scroll container** (so it does not disappear with scrolling), one line `已折叠 N 轮 · <headline of the latest one>` (the emitted template is `🗜 已折叠 {rounds} 轮 · {headline}` at portal/frontend/src/i18n/locales/zh-CN.ts:190 — the leading `🗜 ` is part of what ships; gloss: "N rounds folded · <headline of the latest one>"),
  `N` = the latest fold's `to`; when `folds === []` not one byte is emitted, and clicking toggles the expand panel.
- **Expand panel**: right below the resident bar, listing **all** folds one by one, one line = `range · headline (given only when different from the range) · 工具足迹 ( · 摘要被夹断)` (the Chinese are the emitted UI tokens `工具足迹…` and `（摘要被夹断）` — the second one ships with full-width parentheses at portal/frontend/src/i18n/locales/zh-CN.ts:199; the English glosses are "tool footprint" / "summated UI tokens "tool footprint" / "summary truncated").
- **Right-side vertical strip**: 36px, on the same row as the message stream, **not part of scrolling** (container `relative` + nodes absolutely positioned), one fold one dot,
  the latest one solid; hover shows a card (pure CSS, does not follow the mouse), clicking a node = open the panel and scroll to that row; under `<768px` it is simply hidden, no separate drawer.

Three stances (the implementation must not simplify them):

1. **The vertical strip only draws folds, not round dots** —— a round is a diagnostic quantity, not a progress bar (already adjudicated in the previous section); drawing round dots onto it is again reading "how many rounds ran" as a progress bar.
2. The node position is the **pure math** `topPct = to / max(lastRound, maxTo) × 100` (clamped to 0–100, 1 decimal kept),
   **with no DOM measurement at all** (no `ResizeObserver` / `getBoundingClientRect` / scroll sync allowed): between the vertical strip and the message stream's **height** there
   is no contractual relation, a measured height only jitters with font and window, while `to / total rounds` is a fact the backend gives. `lastRound` the frontend can currently only take from
   `session.compaction.lastRound` (the conversation-stream DTO never carries `round`, `round_start` is only visible in real-time and history replay),
   and if it cannot be gotten it degrades to "the last fold lands at 100%" —— **this is an intentional degradation, not a bug**.
3. **Folds with `origin=mechanical` do not show a title**: [measured] that its title is just a template sentence that reads the range again
   (`早期第 1–6 轮（共 6 轮）已折叠。工具足迹：…` — the emitted mechanical-fold summary "rounds 1–6 (of 6) folded. tool footprint: …"); putting it on the resident bar only reads the same range a third time ⇒ always fall back to the range.
   `semantic` (and old data with `origin` absent) uses the title, but first strips leading markdown heading markers and leading/trailing whitespace; if after stripping fewer than 6 characters remain
   or only `#`/whitespace remains, also fall back to the range (a [measured] sample `## 阶段` — "## phase" — belongs to this kind, **falling back is the expected behavior**).

Step ④ (clicking a vertical-strip node to jump to the corresponding position in the message stream) **is not done in this step**: for now it only goes as far as "open the panel and scroll to that row".

**The expand-original body = the same bubble as the main conversation (#816 step ④b)**: `portal/frontend/src/components/MessageBubble.vue` is the message bubble's
**sole** rendering body (class name / timestamp / markdown path each have only one copy), and the **stream** and the fold's "view original" both share it ⇒ what you see on expand-original
is exactly the main conversation's `.msg.<role>` bubble, **not** "a role label + a text block" (the old `folded-original-role` retires here).
The reason returns to contract ③: **what history renders is always the un-folded original**; folding only acts on the **model context**, it does not change history rendering —— the same bytes
in two positions should wear the same face. `reasoning` and the tool line are still plain text (#389: command lines / monologues are littered with `*` `_`, do not format).

---

## 7. Red lines and acceptance stances

- Red line: session content only goes through IPC memory, never into logs (aligned with the #38 models discipline); changes to the engine package go only through upstream issues, station does not fork the engine
- token budget: handed to the engine's compaction semantics, the host no longer manually truncates bytes (#70's truncation is kept as a fallback)
- Acceptance (after P2): in the same session's Nth round, the model can cite the (N-1)th round's **tool-call-level details** (e.g. "the server.js just written used port 4008"), not a text restatement; execution crash recovery does not lose the session; the UI round-number stance **is adjudicated: not shown by default** (#190, see the "Adjudicated" at the end of §6)
