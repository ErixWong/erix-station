# Subagent sessions: a child run gets its own `chat_sessions` row (issue #1288)

> **Language:** English · [简体中文](subagent-sessions.zh.md)

> Status: **backend implemented by this ticket** (migration + portal data plane + runner wiring + tests).
> Deliberately **not** in this ticket: the front-end UI, `resume` / `steer` for a child, `background`, and any change to the
> upstream `delegate` library's roster / lease semantics — see §10.
> Supersedes: [`runner-integration.md`](runner-integration.md) §18.1 ("why a child run is not a station run").
> Read alongside: `runner-integration.md` §18 (what the engine hands the host — those contract facts still stand),
> `api/portal.md` §4.4c (the delegate read endpoints), `data/model.md` (three-layer state model, `conversation-state.md` lineage).

## 1. What the 2026-11-08 shape was, and what it cost

P1 shaped a child run as little as possible on purpose: a second `runToolLoop` nested **inside the parent worker process**,
no row anywhere in the station's DB, two files under the FDE home (`delegation/roster/<parentRunId>/<childRunId>.json` and
`delegation/transcripts/<childRunId>.jsonl`), and a read-only portal projection over those files.
That bought isolation from the write side for free: nothing to migrate, nothing to fence, nothing to converge.

> **Updated by issue #1301 (M1).** The **host execution model** below (P1/P2) is superseded: as of #1301 the child run **no longer runs inside the parent worker process** — agentd forks its own worker for it (a real run, `session_kind='subagent'`). So the 'second `runToolLoop` inside the parent', the per-request writer override, `subagent_session_request`/`subagent_run_finish`, and the in-parent deadline / `onChildLiveness` keep-alive are gone; the child worker writes the transcript mirror under its **own** ctx and replies the parent over `subagent_run_response`. Authoritative host mechanics: `runner-integration.md` §18.7. The portal-side contract in this doc (the ticket shape, the reaper, the read side) is unchanged.

The costs accumulated, and they all trace back to one fact — **the child has no identity in the station's own model**:

| Cost | Where it bites |
| --- | --- |
| The child's transcript is invisible to every session read path (`GET /api/sessions/:id`, the SSE stream, search, folding) — a second projection had to be written over files (`portal/src/delegation.js`) | portal read side |
| The child's usage is **merged into the parent's** `RUN_FINISHED.usage`, so a child's tokens are attributed to the parent run and `usage_ledger` has no line for the child | `runner/worker.js`, `internal.js#finishRun` |
| The child holds no lease: no `claim_token`, no fencing, no "who was writing this" answer, and no way to resume it after the process dies | runner |
| A child is not addressable by any session concept (no sidebar entry, no detail page, no stop, no title), so the front-end can only render a roster panel | UI |
| A crashed parent strands children with no reconciliation path — the roster's `interrupted` state is the only thing that survives | ops |

## 2. What is being overturned, and why it is now possible

`runner-integration.md` §18.1 gave two DDL clauses as an absolute blocker [measured at the time]:

1. `runs.session_id` is `NOT NULL REFERENCES chat_sessions (id)`;
2. `runs_one_active_per_session UNIQUE (session_id) WHERE status IN ('queued','running','cancelling')` — while the parent run
   is active, a second active run **in that session** cannot be inserted.

Both readings were correct; the inference "⇒ a child cannot be a station run" was not. Both clauses constrain
*"a second run in the parent's session"*. They say nothing about a run in **its own** session:

- `runs.session_id NOT NULL` is satisfied the moment the child owns a `chat_sessions` row;
- `runs_one_active_per_session` is scoped **per session**: the child session holds exactly one active run (the child), the
  parent session holds exactly one (the parent) — the index is not touched at all.
  `runs.session_id NOT NULL` was never a wall either: it demanded a session, and this ticket supplies one.

The one genuine tie-in §18.1 names is still true and still respected: the `notes` single-writer invariant **depends on that
index** (`runner/worker.js`). Nothing here relaxes it — a child still gets **no `note_*` tool** (its tool face is handed
explicitly, `runner/lib/delegation.js`), and a child session's transcript has exactly one writer, itself.

Why now: the missing piece was never a DDL change, it was a place to put the child's identity without inventing a second
state model. Session-scoped transcripts (`conversation-state.md`, migration 0006) gave every session a DB-backed ledger keyed
by `sessionId`, writer-fenced by `?run_id=` + `X-Claim-Token`. Once that exists, "child = its own session" reuses the whole
machine — write fencing, read projection, usage accounting, lease renewal — and adds one discriminator column.

## 3. Identity model

Three identities, none invented twice:

| Identity | Value | Who generates |
| --- | --- | --- |
| Child run id (engine + roster) | `sub-<uuid>` | upstream `delegate` tool (unchanged — this ticket does not touch `node_modules/erix-agent`) |
| **Child session id** | `<uuid>` — the child run id with the `sub-` prefix stripped | derived, then **inserted by portal** as `chat_sessions.id` |
| **Child run row id** | a fresh uuid | portal (never derived from cwd, per `runner-integration.md` §9.3-3; the same rule as any station run) |

Why strip a prefix instead of hashing: `sub-` + uuid is already a uuid inside, so the derived value is a legal
`chat_sessions.id` with zero collision risk, it is **deterministic** (the same child run id always names the same session,
which is what makes the create endpoint idempotent), and it stays human-greppable across the roster file, the session row and
the log lines. `runs.id` cannot be derived from the child run id — the station's rule is "portal generates the run id", and
keeping it independent means a future caller that passes its own `runId` cannot smuggle a session identity in.

The child session inherits from the parent session: `user_id`, `project_id`, `cwd`. The child's files, note scope and
workspace are the parent's (`cwdFor` already resolves that way), so inheriting `cwd` is the honest description of reality —
and it keeps the session view's own cwd checks meaningful on a subagent session.

## 4. Schema (migration `deploy/migrations/0070-subagent-sessions.sql`)

`chat_sessions` gains, all additive:

```sql
kind              text NOT NULL DEFAULT 'main' CHECK (kind IN ('main','subagent')),
parent_session_id uuid REFERENCES chat_sessions (id),
parent_run_id     uuid REFERENCES runs (id),
CHECK (kind = 'main' OR parent_session_id IS NOT NULL)
```

plus `CREATE INDEX IF NOT EXISTS chat_sessions_parent_session_idx ON chat_sessions (parent_session_id)`. It is a **plain**
index, and not for a cost argument: a b-tree **does** store entries for NULL keys, so every main session leaves one index
entry behind — the cost is one entry per session, not zero. Plain was chosen so the write path never has to reason about
predicate coverage and so a reverse query (`parent_session_id IS NULL`) can use the same index; when the main-session count
makes those entries expensive, switch to a partial index (`WHERE parent_session_id IS NOT NULL`).

`runs.trigger_kind` gains a fifth value `'subagent'`. The column's CHECK arrived in migration 0024 as an inline table
constraint, so 0070 does **not** drop it by a guessed fixed name: it queries `pg_constraint` for `contype='c'` definitions
whose `pg_get_constraintdef` mentions `trigger_kind`, drops whatever it finds (Postgres may have added a disambiguation
suffix), and only then re-adds the widened list **under** the fixed name `runs_trigger_kind_check` — the existing four values are
restated verbatim, and the `DEFAULT 'user_send'` guard from 0024 is re-checked after the swap so a botched rebuild cannot
silently change what an ordinary send means.

`DEFAULT 'main'` is the compatibility layer: every existing row and every existing insert path (`createSession`, macro
sessions) keeps working with no code change, which is why no backfill appears in the migration.
The baseline `docs/data/schema.sql` is **not** touched — `migrate.js` hashes that whole text into `0000_baseline`, so a single
byte of drift stops every existing database (AGENTS §8.7/§8.8; the same reasoning as migrations 0003 / 0041 / 0057 / 0069).

## 5. Write side: one call, one transaction

`POST /api/internal/subagent-sessions` (container token; the worker reaches it through one new agentd IPC method, §6):

```
body: { parent_session_id, parent_run_id, child_run_id }
→     { session_id, run_id, claim_token, lease_until }
```

In one transaction (`pool.connect()` + `BEGIN` … `COMMIT`, the house pattern of `finishRun`):

1. **Validate the parent**: the parent session exists, belongs to this container's user, and `parent_run_id` is a run of that
   session owned by the same user — plus that parent run's queue row **currently holds a live lease** (`claim_token` is
   present and `lease_until > now()`). The last clause is the fence that stops an orphaned worker — a process whose own lease
   is gone but which is still executing — from spawning children nobody can converge. **That clause is the `WHERE EXISTS
   (SELECT 1 FROM run_queue …)` predicate of the child-session `INSERT` itself**, not a separate query before it (one
   statement, one snapshot). What it guarantees is **"the lease was live in that statement's snapshot"**, not "still live
   at commit": the reaper may still commit a reclaim between that snapshot and this transaction's commit — that path is left
   to the existing convergence (the child run's 90s lease expires and the reaper fails it under `max_attempts = 1`). This
   transaction takes **no explicit row lock** (no `FOR SHARE` / `FOR UPDATE`): it touches `chat_sessions`, `runs` and
   `run_queue`, and the existing paths lock those three in mutually contradictory orders (reaper `runs → run_queue →
   chat_sessions`; `stopSession` `chat_sessions → runs`; `finishRun` / `releaseRun` `runs → run_queue`) — any explicit lock
   here completes a deadlock cycle with one of them (the ruling at `provisioner.js` "lock order" comment). The two foreign
   keys still take `FOR KEY SHARE` on the parent `chat_sessions` / parent `runs` rows, so **other transactions can wait on
   this one** (a parent `runs FOR UPDATE` or parent session `FOR UPDATE` conflicts with it), but this transaction never locks
   the parent `run_queue` row and never waits on anything those paths hold ⇒ no closed cycle (`UPDATE runs` / `allocSeq`
   take `FOR NO KEY UPDATE`, which is compatible with `FOR KEY SHARE`).
2. **Insert the child session** with `id = stripSub(child_run_id)`, `kind='subagent'`, `parent_session_id`, `parent_run_id`,
   inherited `user_id` / `project_id` / `cwd`, `title=''`, `origin` left at its default.
3. **Insert the child run**: `status='running'`, `trigger_kind='subagent'`, `started_at=now()`, fresh uuid.
4. **Insert the queue row already claimed**: `status='claimed'`, `attempts=1`, `max_attempts=1`, `claim_token`,
   `claimed_at=now()`, `lease_until=now()+LEASE_SECONDS`, `owner_container_id` and `container_id` = the calling container.

**Idempotency** is by `child_run_id`, and it comes from the identity model rather than from a lookup-then-insert race: the
child session's primary key is the derived uuid, so a retry hits the unique violation and the endpoint re-reads the existing
triple and returns it — including the **same `claim_token`**, because a replay that minted a new token would cut the lease
out from under the writer that is still running. `ON CONFLICT … DO NOTHING` + re-read, never "insert or update".

**Why `max_attempts = 1`.** The child's claim is issued by portal at creation time, not by the normal `claim` loop, and there
is no path that would ever run that child again as a station run (its input lives in the engine's roster, not in a station
message). So a requeue would hand a stranded child back to the container as an ordinary run with no user input. With
`attempts = 1 = max_attempts`, an expired lease converges through the existing reaper branch to
`runs.status='failed'` + `error.code='max_attempts_exceeded'` (`internal.js#reaperLoopSql`, the A1 exhaustion branch) —
a truthful terminal state instead of a zombie run.

**Lease renewal.** The child's lease is 90 s like any run's, and the child outlives it routinely (the default child deadline is
240 s). Renewal reuses the existing heartbeat: agentd appends each live child run of a worker to the heartbeat body's `runs[]`
with its own `claim_token`, and `internal.js#heartbeat` renews purely on `claim_token` + `lease_until > now()`. No new
endpoint, no new field in the heartbeat contract, and a child whose lease is lost reports `lease_lost` back through the
store's own error channel like any other writer.

### 5a. Addendum (issue #1300 / M1): the same call also hands the child its own ticket

M1 moves the child run into a worker that agentd starts on its own. That worker needs a ticket, and it cannot reuse the
parent's: `message_id`, `attempt`, `resume`, `attachments`, `max_rounds`, `model` and `lease_until` all have to be the
child's own values (`resume=true` alone would make the child resume the **parent's** ledger). So the call grew a `task`
field and a `ticket` field — contract in `docs/api/portal.md` §9.12a, the four decisions behind it here:

1. **`task` presence is the mode switch, not a required field.** Deployment order is portal-first (the FDE image rolls
   later), and the old agentd sends only the three identity fields. A body without the `task` key must therefore keep the
   pre-#1300 **response shape** byte for byte (five keys, no `ticket`, no message written, no prompt read) — hence
   `hasOwnProperty('task')` decides, and 「task 缺失」 is legacy, not a 400. **Only the response is mode-gated**: the parent
   re-check, the capacity advisory lock/count and the `runs.model` write run for both modes — the holes they close do not
   care who is asking.
   In ticket mode `task` is validated **before** `BEGIN`: a rejected request must not leave a child session that has no
   input row (that shape is readable-but-empty forever, and nothing converges it).
2. **The task becomes the child's first user message, written the way `postMessage` writes one.** `allocSeq` → `messages`
   anchor row (`content=''`) → `appendUserInputTurn` (engine-owned dedupKey `<child session id>:input:<messageId>`).
   Writing `content=task` directly would create a second source of truth: the session projection maps that input row onto
   the anchor, and `claim` reads ticket text through `fetchInputTextByMessageId` — both only agree with the transcript
   version. Doing it by hand in one column instead would make the child invisible to `getSession` while it runs.
3. **`runs.model` is written in the child's INSERT.** Main runs get it from the `UPDATE runs SET model = …` inside
   `tryClaim`; a child is born `claimed` and never passes through that code, so without this the column is NULL forever.
   Same fragment (`fdeActiveBindingModelNameSql`), so `runs.model`, `ticket.run.model` and the session's bound-model column
   stay one derivation.
4. **Capacity: concurrency is admitted in agentd, not here.** **#261227-08 removed the cumulative cap** (see §15):
   every child is now a detached background child whose parent worker exits right after dispatch, so "how many children
   this parent produced in total" bounds nothing painful — only *concurrently live* children do, and that gate belongs to
   agentd (`ERIX_AGENTD_CHILD_CAPACITY`). Portal therefore no longer answers `409 child_capacity_full` for a cumulative
   count (it used to cap at `SUBAGENT_MAX_CHILDREN_PER_PARENT_RUN = 32` with a count-then-insert guard, and that COUNT
   query is gone too). The `pg_advisory_xact_lock(hashtext('subagent-capacity:' || parent_run_id))` **stays**: it
   serialises child creation for one parent run (the in-transaction parent re-check plus the child `INSERT`), and keying
   it per parent run — rather than globally — keeps children of different parents from contending. That advisory lock
   does **not** violate the 「take no explicit row lock」 ruling above: advisory locks live outside the
   `runs`/`run_queue`/`chat_sessions` row-lock partial order, so they cannot close a cycle with the reaper /
   `stopSession` / `finishRun`.
5. **宿主级提示词共用 claim 那一份渲染入口，而不是给子写一份“简化版”。** The child worker eats the same ticket
   shape, so it gets the same `agents_md` (platform convention body, `{{language}}` resolved by the owner's locale),
   `engine_prompts` (`judge` 5 + `summarizer` 2 — otherwise the child's engine falls back to its own built-ins and the
   fold-summarizer / judge wording silently diverges from the platform) and `role_name` / `role_description` (same `user`
   object as `git_identity` / `locale`). #1300 therefore **extracted** claim's block into
   `internal.js#resolveTicketPromptOverrides` and calls it from both paths: a second call sequence would be a second
   thing to drift (the two must agree key for key, or a child run behaves differently from a main run for no stated
   reason). Two boundaries kept on purpose: rendering happens **only in ticket mode** (legacy callers never read a ticket,
   so they must not pay a `platform_prompts` read), and it happens **before `BEGIN`** — a slow or failing prompt read must
   not hold the spawn transaction open, and must never roll back a child that was already created. Failure discipline is
   claim's verbatim: one locatable warning, key omitted, ticket still shipped.
6. **取消的 fence 是三道，不是一道（评审 P1 + 复审）。** `stopSession` sets `cancelling` while **keeping the parent's lease** (`sessions.js`), so 「lease valid」 ≠ 「spawnable」, and under MVCC no single read can prove 「still spawnable at commit」 — while explicit row locks are ruled out by #1291 (`provisioner.js:1459`: reaper / `stopSession` / `finishRun` have mutually contradictory lock orders, any total order cycles against one of them). So the fence is layered rather than strengthened in one place:
   **(a) statement predicate** — `r.status IN ('queued','running')` rides inside the child session INSERT, same snapshot as the lease test;
   **(b) pre-commit re-check** — in the same transaction, after every write, before `COMMIT`: under READ COMMITTED that statement sees the newest committed snapshot, so it catches any cancel committed after (a); failure → `409` → `ROLLBACK`, nothing written; the replay branch carries the same read;
   **(c) post-commit re-check + compensation** — the (b)→`COMMIT` gap is not zero and by then the child is committed, so it is **collected** rather than rolled back: `runs` → `failed` with `error.code='parent_run_not_active'` / `retryable:false`, `termination.detail='parent_run_not_active_after_child_commit'`, `ended_at=now()`, and `run_queue` dequeued with `sessions.js#stopSession`'s own column list. Then the same 409. Compensation failures — **including failing to acquire the connection** (`pool.connect()` is inside the `try`, review P2) — only warn (the reaper converges the child via `max_attempts=1`); the caller's 409 must not degrade into a 500. The 409 is safe because of **revocation**, stated with its limits (review cp-2612261730 + cp-2612261741): token validity is decided by `run_queue.claim_token` + a live lease, so clearing it stops every token already handed out for that child from passing any **later** token check — **到达 token 校验**的其它 internal 写端点回 `409 lease_lost`（注意 `putRound` 先 `fetchRun` 判终态 ⇒ 终态子先拿 `409 run_terminal`，走不到 token 校验，评审 cp-2612261749），而 **`heartbeat` 回 HTTP 200 + `runs[].lease='lease_lost'`（不是 409）**。**在飞的那一笔不在保证内**：`putRound` 这类写路径是三条语句（`fetchRun` → `assertClaimToken` → 单独的 `INSERT INTO transcript_rounds`，`internal.js:1789-1805`），「检查已过、补偿随后提交、INSERT 才执行」仍可能落库 —— 这是既有写路径「检查与写不在同一原子语句」的通性，本端点没引入也没假装修。**补偿事务已知未提交或已回滚时（取连接失败、语句报错并 ROLLBACK）什么都还没撤销**（⚠ 提交结果不明——`COMMIT` 已发出但随后连接/响应出错，同样回 `compensated:false`——不得断言未撤销，评审 cp-2612261753）：`claim_token` 与租约原地不动（重放拿到的 token 甚至还能用），兜底只有 reaper（`max_attempts=1` + 90s 租约到期 ⇒ `failed`）⇒ 「补偿失败」不得说成即时撤销；⚠ `compensated:false` 不必然意味着没撤销（`UPDATE runs … RETURNING` 0 行时仍会清 `run_queue` 并提交，评审 cp-2612261749）。因此可主张的只是：「补偿 + 409」与「子已建好、随后父被取消」在**终态上**收敛（子终态 + 写被逐步 fence），而不是补偿提交的那一刻世界就干净了。并发重放在补偿之前回 `200 + token` 不是要阻止的错误：它落到的正是同一个终态。
   **The honest residue:** a cancel that commits after (c) describes a child created before the cancel — cascading stop (#1302 / T6) owns it. Saying 「same statement snapshot」 is not a completeness claim: a snapshot only proves what was true **when the statement ran**.

The three idempotency additions (different `task` → `409 idempotency_conflict`; replay writes and counts nothing;
terminal child replay → `409 subagent_session_finished` instead of 「200 with an empty `claim_token`」) exist because the
release of a claim token at terminal state made the old replay answer a shape the runner classifies as
`subagent_session_malformed` — an error code standing in for an answer. Full list: §9.12a.

One trap worth recording: `transcript_rounds.transcript_key` is **text** while `runs.session_id` is **uuid**, so the
idempotency read must compare `t.transcript_key = r.session_id::text`. Postgres refuses the plain form
(`42883 operator does not exist: text = uuid`), and no fake-pool test can see it — the real-database run is what caught it.

## 6. Runner wiring

Two new IPC methods (`runner/lib/ipc.js`), both answered by agentd because **only agentd holds the container token**:

| Method | Direction | What agentd does |
| --- | --- | --- |
| `subagent_run_request` | worker → agentd (request/response) | issue #1301 (M1): `POST /api/internal/subagent-sessions` with the `task`, then agentd `spawnWorker`s a **separate worker process** for the child — its own pid / claim token / heartbeat entry. Replaces the old `subagent_session_request` (which only registered the child in the parent worker's context) |
| `subagent_run_response` | agentd → worker (response) | issue #1301 (M1): replied when agentd sees the child's terminal `RUN_FINISHED` (with the child's `text`/`usage`/`rounds`), so the parent's `runChild` can resolve. Replaces the old worker→agentd `subagent_run_finish` (the child now converges through the *normal* run terminal path, because it is a normal run) |

**(Superseded by #1301: there is no longer a per-request writer override — the child runs in its own worker process and signs its own `ctx.sessionId`/`ctx.runId`/`ctx.claimToken`, so agentd's store route reads the ctx unconditionally again.)** Historically, the store for a child was `makeStore(childSessionId, { runId: childRunId, request })`, where that `request` stamped every
store call with the child's writer identity. agentd's store route therefore needs a per-request writer override
(wire fields `sessionId` / `runId` / `claimToken`; `sessionKey` is still accepted for an older worker, but it is not the
name new workers send) instead of reading `ctx.sessionId` / `ctx.runId` / `ctx.claimToken` unconditionally —
without it the child's `appendRound` is rejected twice over: `assertSessionKey` compares the key against the **parent's**
session, and `?run_id=` would carry the parent's run, which portal answers with `400 transcript_key_mismatch`.

The engine config for the child run keeps its identity coherent with the parent's: `config.run.runId = childSessionId`
(the session-scoped store key, the same rule as a main run) and `parentRunId = the parent's run id` (the roster's parent
identity, unchanged).

## 7. Where the transcript lands, and what `transcriptPathFor` now means

**Decision: the DB is the only source of truth; the FDE-home file stays as a host-maintained mirror.**

`runChild` writes through `makeStore(childSessionId, …)` — the same `PUT /api/internal/transcript/:key/rounds/:round` path a
main run uses, fenced by the child's own lease. The host store wrapper still appends each round to
`delegation/transcripts/<childRunId>.jsonl`, in this order: **DB first** (a DB failure is the engine's own persistence failure
semantics, unchanged), **file second**, and a file failure is a `warn` line only — it can never fail a run whose ledger is
durable in the DB.

Why keep the file at all, since it is now derived data:

- the engine's `delegate tail` action reads `record.transcriptPath` and reads it **as a file** (`erix-agent`
  `src/tools/delegation/tail.js`); the host only supplies a path. Not passing `transcriptPathFor` is supported upstream, but
  its only answer is `no_transcript_path` — that would delete a live capability (the parent asking "what is the child doing
  right now") because the storage moved, and this ticket does not touch upstream;
- `GET /api/sessions/:id/delegates/:childRunId` reads that same file, so the existing read side keeps working **with no
  behaviour change**, including for children created before this ticket (their ledgers are files and nothing rewrites them).
 - **The sentence above covered only the portal UI `GET`.** Since #1304 T11a, the delegate **tool's own** `list`/`status`/`result`/`tail`/`cancel` read side moved from that file to the DB (`POST /api/internal/subagent-control`, see §16). **As of #270101-01 the UI `GET` moved to the DB too**, so the roster file now serves **only the engine's own bookkeeping**, and even that write (`withLedgerMirror`) is a mirror kept pending a follow-up ticket.

Why not keep pointing at a path that no longer exists: the field is not decorative — the engine and portal both open it.
A path to a file that never appears would report "the child produced nothing", which is a lie about a child whose rounds are
in the DB. Either the bytes are there or the field is absent; a dangling path is the one shape that is wrong in both
directions. So `transcriptPathFor` keeps its signature and keeps resolving to a real file — the mirror — and the docs stop
calling that file the ledger. It is disposable: deleting it loses the `tail` view for that child and nothing else.

## 8. Terminal state and accounting

The child converges through the existing terminal path — nothing new is invented for it:

```
child worker RUN_FINISHED → agentd replies subagent_run_response to the parent (immediately, not waiting for U2)
                           → the child converges through the normal run terminal path (it is a normal run):
                             finishRun: runs terminal row, run_queue released, usage_ledger line,
                               assistant anchor message (with final_text), synthesized run_end event
```

`usage` therefore lands on the **child run**, and `usage_ledger` gets one line per child (the insert is per-run, keyed by
`run_id`, day-partitioned as before). The parent's `RUN_FINISHED.usage` stops merging: `mergeUsage(result.usage,
delegation.takeChildUsage())` becomes `result.usage`, otherwise a child's tokens would be counted twice — once on its own
ledger line, once inside the parent's.

Convergence is **best-effort**: the terminal call is a plain internal request. If portal is unreachable, the child run row
stays `running` with an expiring lease and the reaper converges it to `failed(max_attempts_exceeded)` (§5). The parent run
does not fail because a child's bookkeeping could not be written — the parent already has the child's answer in hand, and
turning a completed child into a failed parent would be the wrong coupling.

A child's `termination` vocabulary stays the station's own normalized set (`lib/delegation.js#normalizeChildTermination`)
and is written verbatim into `runs.termination` — the same `{reason, detail?}` shape as any run.

## 9. Read side

- `GET /api/sessions` **does not list subagent sessions by default**. The DTO gains `kind`; the filter surface gains
  `kind` (`main` / `subagent`, invalid value ⇒ `400 validation_failed` with `details.field='kind'`, the same shape as the
  existing filters). Both session list forms share `sessionListFilters`, so the cursor form and the page form cannot drift,
  and `total` / `page_count` count the same filtered set.
- `GET /api/sessions/:id` works for a subagent session with no special case: it is a session row, its messages come from the
  transcript projection, its events from `run_events`. This is the whole point of the ticket — the child is now readable by
  the machinery that already exists (the UI that consumes it is the next ticket).
- `GET /api/sessions/:id/delegates[/:childRunId]` are **kept** (roster files are still the roster's home, and the transcript
  mirror is still written). Their responses gain `sessionId`: the child session id, read from `chat_sessions` by
  `parent_run_id` (one query per page, not one per item). `null` means "this child predates the ticket, it has no session" —
  not an error, and not a filter: such items keep appearing.
  **UPDATE (#270101-01): this bullet is superseded.** These two GETs now read the **DB** (child identity + `state` from
  `chat_sessions` `kind='subagent'` scoped by `parent_session_id` × `runs`; ledger from `transcript_rounds`) — the same
  source #1304 T11a's control plane uses. `sessionId` is therefore always a uuid (children are keyed by it); legacy
  children without a `chat_sessions` row now `not_found` (the §16 mixed-version gap). The runner still *writes* the file
  mirror (`withLedgerMirror`), but these endpoints no longer *read* it.
- `kind='subagent'` rows do not appear in the sidebar's macro group either (`origin` stays `human`): the discriminator for
  children is `kind`, and `origin` keeps answering the question it already answered.

## 10. Out of scope for this ticket

1. **Front-end UI**: no session-list change for subagents, no child detail page, no navigation from the roster panel.
   Until that lands, a subagent session is reachable only by direct id.
2. **`resume` / `steer` for a child**: nothing claims a child run from the queue (§5 makes sure a stranded child is failed,
   not requeued), and a child's input is the engine's task text, not a station message row.
3. **`background`**: blocked upstream (`ErixWong/erix-agent#1221`), so a child is still awaited by the parent's tool call.
4. **Roster / lease semantics of the `delegate` library**: states, reconcile, `interrupted`, capacity — untouched.
   The roster remains the parent-run-scoped file the library owns; `runs` is the station's view of the same child.
   They can disagree during a crash window and that disagreement is the honest state, not a bug to paper over.

## 11. Invariants this ticket must not break (each is pinned by a test)

| Invariant | Test |
| --- | --- |
| Migration head 70, no holes, no baseline rewrite, `kind` / `parent_*` / widened `trigger_kind` present with guards | `portal/test/migrations.test.js` |
| The create endpoint is one transaction, idempotent (same triple, same token), rejects a foreign parent session, a parent run of another session, and a parent whose lease is gone | `portal/test/internal-subagent-sessions.test.js` |
| The child's lease renews through the heartbeat and a stale token does not | `portal/test/internal-subagent-sessions.test.js` |
| Session lists exclude `kind='subagent'` by default in **both** forms, `kind=subagent` lists only children, an invalid `kind` is a 400 | `portal/test/sessions-list.test.js` |
| Delegate responses carry `sessionId`, legacy children carry `null`, no per-item query | `portal/test/delegation.test.js` |
| A child run writes its transcript to its own session key with its own token, mirrors to the file, and a mirror failure does not fail the child | `runner/test/delegation.test.js` |
| The parent's `RUN_FINISHED.usage` is the parent's own usage; child usage no longer merges | `runner/test/delegation.test.js` |

## 12. Cascade stop, archive guard, and a truthful reason (issue #1302, 2026-12-26)

M1 made the child a real session. That turned three statements that used to concern "a row nobody looks at" into user-visible defects, so they are now specified here.

**12.1 Stopping the parent stops the children — in one transaction.** `portal/src/sessions.js#stopSession` used to select active runs by `session_id = <that session>`, which cannot see a child: a child run lives on the **child session**, and the parent's own run has often already finished (parent idle, child still running). It now walks `chat_sessions.parent_session_id` (recursive CTE, `status='active'` only) in the same transaction and applies the same two-step logic per child:

- **live lease** (`run_queue.status='claimed' AND lease_until > now()` — the same predicate as the parent's #277-A2 guard) ⇒ `cancelling`. The live worker reports the terminal state over U2; if the container dies right after, reaper branch ① collects it, so this is not a dead end.
- **no live lease** (agentd offline: container dead, link gone) ⇒ terminal on the spot: `finished` + `termination.reason='aborted'`, `detail` split by prior state — `cancelled_before_start` (never started) / `cancelled_no_live_worker` (started, execution body already gone). The queue row goes to `cancelled` with the lease fields cleared, the never-started user input gets `cancelled_at` (#346), and a `run_end` is synthesized **on the child session's own seq axis**.
- already `cancelling` ⇒ written nothing, but **reported** (idempotent replay; otherwise a second stop would answer 409 `no_active_run` while the child is still converging).

Leaving the offline case to the reaper was the other allowed choice; the portal was picked because it already holds the deciding fact, because the user just pressed stop, and because the reaper would converge it as `failed` rather than as an aborted-by-user stop. The response keeps its contract (`run` is still this session's row, `null` when the parent has nothing of its own) and adds `cascaded: [{id, session_id, status}]`; SSE is emitted **per session** (broadcasting only the parent leaves an open child page spinning). `handleStopSession` pushes `stop_request` for every stopped run and drains the input queue for every run this call terminalized.

**12.2 Archiving a parent with a live child answers 409 `child_run_in_progress`** (`retryable:false`, `details.active_children`) rather than cascading the archive: archiving does not abort anything — the child's worker keeps burning tokens and writes its terminal state into a session the interface no longer shows. Stop first, then archive.

**12.3 A child's terminal state says how it died.** A child's `max_attempts` is always 1, so "attempts exhausted" is misleading for it. The reaper keeps `error.code='max_attempts_exceeded'` (external contract, §6.4) but for `trigger_kind='subagent'` the message names the real cause and `error.last_reason='lease_expired'` is added (additive, same style as #288/#292); `run_end.payload.last_reason` has been there since #292 and stays. `compensateAbandonedChildRun` used to move the row to `failed` without any terminal event — after M1 that means "the child page spins forever", so it now synthesizes its `run_end` in the same compensation transaction with `last_reason='parent_run_not_active'`, and writes nothing when the row was already taken by someone else. Parents are untouched: both SQL statements and payloads are byte-identical.

**12.4 An interrupted `delegate` result tells the model to look at the worktree.** On resume the engine synthesizes the interrupted tool result itself (`erix-agent` `src/loop/orchestrator.js`, text hardcoded upstream), and a child that ran in another worker process may have modified half the repository. The host-side lever is `runner/lib/delegation.js#INTERRUPTED_CHILD_HINT` — one constant injected into both model-facing surfaces: the `delegate` tool description (resume re-sends it) and the `text` of a child normalized to `aborted` / `timeout`.

| Behaviour | Test |
| --- | --- |
| Idle parent + running child with an expired lease ⇒ stop converges the child to a terminal state, synthesizes its `run_end` on its own session, notifies that session | `portal/test/session-stop-cascade.test.js` |
| Live lease ⇒ child goes to `cancelling`, no `run_end` stolen from the worker; already-`cancelling` child is reported on replay without consuming a seq | `portal/test/session-stop-cascade.test.js` |
| Stop endpoint works on a child session id (write gate does not block the control plane); archived children are not cascaded | `portal/test/session-stop-cascade.test.js` |
| Archive with a live child ⇒ 409 `child_run_in_progress`; own active run still reports `run_in_progress` | `portal/test/session-stop-cascade.test.js` |
| Reaper: child carries `last_reason` / truthful message, `error.code` unchanged; parent byte-identical | `portal/test/internal-subagent-reaper-last-reason.test.js` |
| Compensation writes its `run_end` inside the compensation transaction, and nothing when it changed no row | `portal/test/internal-subagent-sessions.test.js` |
| Interrupted hint present in the tool description and in the aborted/timeout child result, absent for `failed`; idempotent append | `runner/test/delegation.test.js` |

## 13. Detached background children: the child outlives the parent (issue #1303 / T9, erix-agent 0.40.1)

`delegate`'s `background:true` was previously rejected in-station (#1299, delivery path not wired). 0.40.1 ships four host ports for "detached background children"; this station wires them:

- **Detached ack (immediate, does not wait for terminal):** after a background child is forked, agentd immediately replies a `subagent_run_response` (`ok:true`, `result` carries `state:"running"`/`background:true`/`detached:true`). The parent worker's IPC request resolves at once and may exit early. The ack does **not** set `childResultSent` (that is the terminal-dedup flag) — the child's terminal state must still be recordable afterward.
- **Cross-process terminal report:** when the child finishes, the process that can see the parent's `delegationDir` (agentd) calls `recordChildTerminal({ rosterDir, leaseDir, maxConcurrent, runId, outcome })` to write the parent roster terminal row and release the lease slot (roster sharded by `<parentRunId>`, leases laid out identically to the worker side). `maxConcurrent` is carried down from the parent via `subagent_run_request` (`release` only scans slots `[0,maxConcurrent)`, so it must equal `acquire` or the slot leaks). The `outcome` faithfully mirrors what the parent-side `runChild` hands the library: a genuinely stopped child (user/cascade) uses `{ok:true, termination:'aborted'}`; timeout and true failures use `{ok:false, error}` ⇒ roster `failed` (the engine reason enum has no `timeout`; `aborted` is reserved for user/cascade stops); a missing record yields `not_found` and is never fabricated. Idempotent: concurrent convergence paths (`onWorkerFinished` / deadline / crash-exit) write once and release once.
- **isRunAlive (synchronous predicate):** the library calls it synchronously (not `await`ed) inside reconcile/capacity, while worker↔agentd only has async IPC ⇒ the worker self-answers from **the set of background children this process dispatched and has not seen terminal for** (added synchronously on dispatch, removed on dispatch error). It is **three-state** (#1369): `true` for that live set (even if its lease is aged), `false` for ids this worker knows dead (definite-reject cleanup / terminal notice, `detachedKnownDead`), and for anything else (e.g. another parent's live child) `false` **only when its on-disk lease `acquiredAt` is older than `UNKNOWN_LEASE_MAX_AGE_MS = 300_000` ms** (#1373; max child deadline 240 s + 60 s grace), otherwise `undefined` (fail-safe keep). It **never probes any pid**, especially not the already-exited parent's.
- **cancelChild (cross-process cancel):** a detached background child is not in the parent's `owned` map, so `cancel` is handed to agentd over the new `subagent_cancel_request`/`subagent_cancel_response` IPC. agentd finds the running child in `state.runs`, `abortRun(child,'child_cancel')`, replies `{ok:true,aborted:true}`; if absent it replies `{ok:false,reason:'not_found'}` (the parent's `cancelChild` throws ⇒ the library normalizes to `cancel_failed`, never falsely reporting success).
- **Never cascade-killed on parent exit:** `cascadeAbortForegroundChildren` **skips** `detachedBackground` children — neither a natural parent exit nor a stop touches them; only an explicit parent-initiated cancel does. Since #261227-08 (§15) the model surface produces nothing but detached children, so this cascade is now a safety net for shapes the station no longer creates — and a **user stop** reaches a detached child by a different route (`stop_run_ids`, §15), not by this one.

**Round-2 hardening (review #1322):**
- **Terminal notify only after success:** `subagent_child_terminal` (agentd→worker, makes the worker drop the id from `detachedLive`) is sent by `reportDetachedChildTerminal` **only after `recordChildTerminal` succeeds (`ok:true`, including `alreadyTerminal`)**. `ok:false` (e.g. `not_found`) is retried exactly like a throw, with bounded non-blocking backoff (`setTimeout`); after the fast retries are exhausted it moves to a **slow persistent retry** (see the round-4 bullet), and **only the eventual success notifies** — never before (so `isRunAlive` stays true and reaper/reconcile backstops it), so the roster is never marked alive-false before it is actually written.
- **Shutdown does not write a detached terminal:** on the `agent_shutdown` path a detached child gets **no roster write, no terminal notify, no scheduled retry** (the container is disposable; convergence is the re-claimed parent's reconcile marking `interrupted` — portal reaper only converges DB run rows and never touches the in-container roster). Retry timers are registered in `state.detachedRetryTimers` and `clearDetachedRetryTimers` cancels them at shutdown, so none can race a terminal write/slot release before `process.exit`.
- **Seed the live set at (re)start:** when a parent worker starts (after a crash re-claim), agentd sends `subagent_live_children` with the **still-running OR pending-terminal detached children** of that `parentRunId` **before `RUN_START`**; the worker's message handler synchronously `detachedLive.add`s them (early arrivals buffer, then flush once `delegation` is ready), so the new worker's first reconcile already sees them. The seed set = running children ∪ **pending-terminal children** (review #1322 round-3 P1-1): when the terminal write fails or retries are exhausted the child is registered in `state.detachedPendingTerminal`, so it is still seeded after a re-claim even once it has been removed from `state.runs` (the roster is still `running` and must not be misjudged `interrupted`), until the write succeeds or the container shuts down.
- **Converge the pending-terminal set via slow retry + hard cap** (review #1322 round-4 P1-2 / round-5 P1-1): a failed terminal write first goes through bounded fast retries; **after they are exhausted it enters a slow persistent retry** (default every 30s, capped at 20 attempts, sane backoff), and **on success it is removed from `detachedPendingTerminal` and the terminal notify is sent**. Slow-retry timers are registered in `state.detachedRetryTimers` too, so `clearDetachedRetryTimers` at shutdown clears both the timers and the pending-terminal set. **When the slow retry reaches its cap (default 20) the entry is DELETED from the table** (error log; no more seeding afterwards; the backstop is the re-claimed parent's reconcile marking `interrupted` — portal reaper does not touch the local roster, and the child's lease slot stays unreclaimed for the parent worker's lifetime) — so an entry never lingers forever and gets re-seeded by every later parent worker. The table also has a **hard cap** (default 1000): when full it evicts the oldest (Map insertion order) and warns once per eviction only, bounding growth and avoiding a log on every add; the re-claim reconcile is the backstop (local slot reclaim limited).
- **Single-source terminal code:** `onWorkerFinished`, `onWorkerExit`, and `cleanupRun` share three same-source maps (`hostAuthoritativeChildReason`/`subagentExitCode`/`rosterTerminationForCode`). Review #1322 round-5 P1: the engine `termination.reason` enum is **ten values** (`end_turn/no_tool/stall/max_rounds_cap/judge_done/continuation_exhausted/final_guard_unverified/aborted/failed/persistence_failed`) with **no `timeout`**; and the frontend defines `aborted` as a **user-initiated stop** (a neutral divider), so mapping timeout to `aborted` misdisplays it as a user stop (a red error line live, but only a neutral `aborted` after a refresh). ⇒ `rosterTerminationForCode` maps the timeout family (`child_timeout`/`ipc_timeout`) to the **engine-legal `failed`**, so portal `termination.reason` and the detached roster are **byte-identical `failed`**; the **fact is preserved** in `error.code` (`timeout`) and `ctx.dropReason` (`child_timeout`). `aborted` is reserved for real user/cascade stops (`child_cancel`/`stop*`/`revoked`/`parent_run_not_active` etc.) ⇒ `state=finished` no error; timeout/pure crash ⇒ `state=failed` (timeout carries `error.code=timeout`); `lease_lost` ⇒ `lease_lost` (write is 409, upper layer skips U2). Earlier rounds wrote the illegal `timeout` (round-3) then wrongly `aborted` (round-4); round-5 uses the legal `failed` that is not misread as a user stop.

Background completion **wake-up** in M2 is the portal outbox's job (#1303 T10); T9 only guarantees the roster/lease are correct and the terminal state does not lie.

**Cross-PR contract (T10):** agentd → portal `POST /api/internal/subagent-sessions` passes `background:true` in the request body for a background child; portal stores it on the child run and the outbox notifies **only background children** on terminal. Since #261227-08 (§15) the runner sends `background:true` on **every** child, so every child's terminal state is notification-eligible — a `background` of `false` on that endpoint is now reachable only from a hand-made request.

| Behavior | Test |
| --- | --- |
| `background:true` ⇒ immediate detached ack, `submitRunRequest` carries `background`, roster stays `running` | `runner/test/delegation.test.js` `T9-DETACHED` |
| `isRunAlive` three-state (#1369) + aged-unknown fallback (#1373): `true` after background dispatch (even if aged), `false` after a **definite** reject, `undefined` for fresh unknown (e.g. another parent's live child — fail-safe keep, not reclaimed by the local capacity sweep), `false` for unknown whose on-disk lease `acquiredAt` is older than `UNKNOWN_LEASE_MAX_AGE_MS = 300_000` ms (reclaimable); an **uncertain** IPC (`ipc_closed`) keeps it `true` | `runner/test/delegation.test.js` `T9-ISALIVE`, `runner/test/delegation-admission.test.js` (`#1369-M2.4` sweep, `#1373` cases) |
| `cancel` of a non-owned runId is handed to `cancelChild`; success spreads, rejection ⇒ `cancel_failed`, unwired ⇒ `not_owned` | `runner/test/delegation.test.js` `T9-CANCEL` |
| Detached ack is sent immediately and does **not** set `childResultSent` | `runner/test/agentd-subagent-lifecycle.test.js` `T9-ACK` |
| `replyToParent`(detached) ⇒ `recordChildTerminal` writes the roster terminal row + releases the slot, sends no IPC; `aborted` is not misreported as `failed`; missing record ⇒ `not_found` | same file `T9-RECORD-OK` / `T9-RECORD-ABORT` / `T9-RECORD-NOTFOUND` |
| `subagentCancelRequest`: running ⇒ `abortRun` + `{ok:true,aborted:true}`; absent ⇒ `not_found` | same file `T9-CANCEL-FOUND` / `T9-CANCEL-NOTFOUND` |
| A detached background child is not cascade-stopped by the parent's `onWorkerExit` (the child keeps running after the parent exits) | same file `T9-CASCADE` |
| Terminal notify only after success (retry success is what triggers it); `not_found` is retried and exhaustion does not notify | `runner/test/agentd-subagent-lifecycle.test.js` `T9-RETRY-THEN-NOTIFY` / `T9-RECORD-NOTFOUND` |
| Shutdown (`agent_shutdown`) writes no roster / sends no notify / clears retry timers for a detached child | same file `T9-SHUTDOWN-DETACHED` / `T9-SHUTDOWN-DETACHED-RETRY` |
| Seeding at start: agentd sends `subagent_live_children` before `RUN_START`; the worker handler seeds synchronously | same file `T9-SEED-AGENTD` / `T9-SEED-HANDLER`, `runner/test/delegation.test.js` `T9-SEED-DELEGATION` |
| Single-source terminal code: `parent_run_not_active` maps to `aborted` in `onWorkerExit` too | same file `T9-CONSIST-PARENTGONE-EXIT` / `T9-EXITCODE-UNIT` |
| A child whose roster write failed/exhausted enters `detachedPendingTerminal`; a re-claimed parent worker seeds it, and it leaves the table only on success | same file `T9-PENDING-RESEED` / `T9-PENDING-EXHAUST-KEPT` |
| After fast retries exhaust it enters a slow persistent retry (every 30s, capped); success removes it + notifies; at the cap the entry is deleted (no more seeding); a hard cap evicts the oldest when full; timers live in `detachedRetryTimers`, cleared at shutdown (verified with the production default scheduler) | same file `T9-PENDING-SLOW-RETRY` / `T9-PENDING-SLOW-CAP` / `T9-PENDING-SLOW-SHUTDOWN` / `T9-PENDING-HARD-CAP-EVICT` |
| Strong-kill timeout ⇒ portal `termination.reason` and roster both normalize to the engine-legal `failed` (not misread as a user stop; fact kept in `error.code=timeout`) | same file `T9-CONSIST-TIMEOUT-EXIT` / `T9-ROSTERTERM-UNIT` / `L3` |
| `replyToParent`(detached) real notify ordering: zero notify after the first failure, exactly one `SUBAGENT_CHILD_TERMINAL` after retry success; real `startRun` seed consumption | same file `T9-RETRY-VIA-REPLYTO-IPC`; `runner/test/delegation.test.js` `T9-SEED-STARTRUN-CONSUME` (real runtime) |
| `replyToParent`(detached) integration: first write failure sends no notify, retry success sends it; `shutdown()` really clears retry timers + pending-terminal set | same file `T9-RETRY-VIA-REPLYTO` / `T9-SHUTDOWN-CLEARS` |

### 13.1 Synchronous acceptance barrier (issue #1369)

A detached ack says only "forked", **not** "agentd accepted it". Before #1369 the upstream `executeTool` returned the fake `ok:true` whether or not agentd later rejected, so a `child_capacity_full` / `invalid_cwd` / portal-4xx / `fork_failed` reject still reported "dispatched" to the model — a **phantom runId** with no DB row and no completion notice. The host `execute` now waits for the raw dispatch IPC outcome (`runner/lib/delegation.js`, §18.9 of `runner-integration`) and turns it into what the model actually sees:

- **model-visible acceptance**: a definite reject returns `{ok:false, runId, reason:<code>, error, retryable}` (e.g. `child_capacity_full`) and cleans the local roster/lease — never a fake `ok:true`.
- **uncertain is honest, not fatal**: a barrier timeout or `ipc_timeout`/`aborted`/`ipc_closed` returns `reason:'dispatch_unconfirmed'`, keeps the lease/roster, and tells the model to `delegate status <runId>` rather than blindly re-dispatch.
- **no phantom id on the happy path**: an exact ack `{state:'running',background:true,detached:true,childRunId}` returns the upstream `{ok:true,…}` verbatim; background semantics (parent may end immediately, notice via outbox) are unchanged.
- **two id spaces, one contract** (PR #1371 BLOCKER): a child has an **engine id** `sub-<uuid>` (`createDelegateTool`'s `acquire` id = the host `runId`; stored as `childCtx.childKey`) and a **DB run id** (`ticket.run.id`); they are never equal. The ack's `childRunId` and every parent-facing signal (`SUBAGENT_CHILD_TERMINAL` / `SUBAGENT_LIVE_CHILDREN`, `recordChildTerminal`'s roster/lease key, the pending-terminal key, `subagentCancelRequest`'s lookup) use the **engine `childKey`**; portal DB ops keep the DB run id. The barrier's "ack matches" test is `childRunId === runId` where **`runId` is the engine id** — so agentd must echo `childKey`, not the DB uuid (echoing the DB uuid makes every dispatch fall to `dispatch_unconfirmed`; a `childKey ≠ runId` test set, `#1369-REVIEW ①②③`, pins it). Full detail: §18.9 point 6 of `runner-integration`.
- **cancel race / capacity**: a mark-running `PUT` that comes back `cancelling` spawns nothing (§18.9 M2.2), and the reservation/count double-count window that caused premature `child_capacity_full` is closed (§18.9 M2.3).

## 14. Telling the parent that a background child finished (issue #1303, T10)

A background child's result used to land only inside the parent's `delegate` tool result. If the parent's run
had already ended — the normal case for a detached child — nobody ever read it. The lever is an outbox:
`subagent_run_notifications` (migration `0073`), whose only job is to survive the window between
"the child reached a terminal state" and "the parent is idle".

**14.1 Writing side: seven call sites (six in `internal.js`, one in `sessions.js`), one gateway.** `portal/src/subagent-notify.js` is the only JS gateway
for that table, and `recordSubagentTerminalNotification(client, runId)` is called **inside the same transaction**
that writes the terminal state, at every place a child can die: `finishRun`, both `releaseRun` branches,
both `reapExpiredRuns` branches and `compensateAbandonedChildRun` (those six are all in `portal/src/internal.js`),
plus the `stopSession` cascade in `portal/src/sessions.js` — seven call sites, not six. The predicate
(`trigger_kind='subagent'`, status `('finished','failed')`, and "the parent named by the caller is the parent on
the child's session row") lives in one SQL statement, so no call site can invent its own rule.
Idempotency is the primary key: `ON CONFLICT (child_run_id) DO NOTHING` — the reaper and a late U2 report collide
by design, and the second one losing is the correct answer. `aborted` is deliberately absent from the state list:
it is a display state (`finished` + `termination.reason`), not a value of `runs.status`.

**14.2 Delivery: one deliverer, ordered gates.** `deliverPendingNotifications` merges **all** pending rows of one
parent into **one** synthetic run (`trigger_kind='synthetic'`, `synthetic=true`), because a per-notification run
would spend the parent's idle window queueing instead of answering the user. Gates in order, each returning a
named `blocked` reason (when a notification does not go out, "why" is part of the deliverable): session missing /
not `active` → parent has an active run → a **deliverable** user input exists → container gone → CAS claim lost
→ `postMessage` refused. The user-input test is not "the queue is non-empty": after a failed parent run a
`follow_up` stays `pending` forever, so a never-deliverable row must not block notifications permanently — the
ruler is imported from `queued-inputs.js` (`NORMAL_END_REASONS`) rather than copied. Claiming and posting are
separated by a commit (`postMessage` opens its own transaction and locks `chat_sessions`), so a `409 run_in_progress`
releases the whole batch back to `pending`, and a permanent refusal — `404`, or `409 session_notify_blocked`
from the gate below — pins it to `discarded` instead of hitting it every round. Delivery never throws: a failed
delivery must not turn a terminal response into 5xx (same reasoning as `drainQueueAfterRun`).
Two shapes are load-bearing here:
* **Batch cap `SUBAGENT_NOTIFY_BATCH_MAX` (20) per delivery**, oldest rows first. Without it, one parent with a
  backlog builds an unbounded prompt in a single shot (and overshoots the message-length gate); the rest go in
  the next round, which is why the batch is ordered by `created_at`.
* **The delivery batch is persisted, not recomputed per attempt** (`delivery_batch_id` / `delivery_key` /
  `delivery_prompt` / `delivery_nonce`). The idempotency key is a hash of the batch's members and the ledger
  replays only on "same key *and* same body", so persisting the nonce alone (round two's fix) is not enough:
  if A's `postMessage` committed and the process died before `delivered` was written, a notification for child
  B landing before the retry moves the key from key(A) to key(A,B) — the replay stops working and A is
  announced twice; and `title` is an editable `chat_sessions` column, so re-reading it under an unchanged key
  changes the body (`idempotency_key_reuse`). The first claim therefore **defines** the batch in one statement
  — batch id, members (the rows carrying that id), key, assembled prompt — and a retry uses exactly that
  version, never re-reading mutable sources; rows that arrived later form the next batch. Claiming afterwards
  only flips `status`, and `delivered` / `discarded` clear the batch columns.

**14.3 The child's output is untrusted data.** Each report is one self-contained block
`BEGIN → fact line → body → END`, the boundary carrying this delivery's nonce and the block index. The fact
line (`child_session` / `child_run` / `title` / `outcome`) is **inside** the boundary on purpose: `title` is a
model-written session name that may contain newlines, and `outcome.reason` / `error_code` come from the child's
own `termination` / `error` — left outside, one newline in a title fabricates a line in the platform's own
voice. Those values are collapsed to a single line (`sanitizeInline`: control characters including zero-width
ones, whitespace collapse, a length cap) and, like the body, pass `escapeUntrusted`, so the string
`UNTRUSTED SUBAGENT REPORT` appears exactly twice per block and nowhere else. The `child_run` value on this fact
line is the **model-facing** `sub-<childSessionId>` (the same literal as `delegate list`'s `runId`, §17) — **not**
`runs.id` — because the model feeds it straight back into `delegate status/tail/cancel`, which rejects a `runs.id`
with `invalid_input`. Text is read at delivery time (`session-text.fetchRunAssistantText`), truncated per item at
`SUBAGENT_NOTIFY_TEXT_MAX_CHARS` with the dropped character count written into the text; every cut is made by
`cutUnits`, which steps back off a split surrogate pair (a lone high surrogate would otherwise be hidden by the
ellipsis and then break JSON), and the fact line uses the same helper rather than its own `slice`; the whole prompt is
bounded by `NOTIFY_PROMPT_MAX_CHARS` — staying under `MAX_MESSAGE_CONTENT_LENGTH` is load-bearing, because
oversize is a `400`, `400` is **not** on the permanent-reject list, so the batch goes back to `pending` with its
stored prompt and would recompute the same oversize text forever. The cap is therefore enforced by **measuring the
assembled prompt**: the per-item allowance above is only a starting point, and if the assembled text (fact lines,
boundary markers and `escapeUntrusted`'s neutralization included) is over the cap, the allowance shrinks and the
prompt is re-assembled — proportional shrink first, because a single hard cut of the whole prompt would lop off the
last blocks' `END` markers; the whole-prompt `cutUnits` clamp is only the backstop for the pathological case where
the boundaries alone exceed the cap.

**14.4 Trigger points.** Immediately after each `drainQueueAfterRun` (user input outranks a notification, and the
call order is what guarantees it), and a periodic sweep in the reaper loop for the shapes an event trigger cannot
cover: a child ended by `compensateAbandonedChildRun` whose parent's terminal moment already passed, and batches
that were released back to `pending`. The sweep's candidate query is ordered by the **oldest** pending row per
parent (`ORDER BY MIN(created_at)`; the partial index `subagent_run_notifications_open_created_idx` keeps the scan
inside the open states, but it does **not** hand over that order — with `GROUP BY parent_session_id` the
`MIN(created_at)` sort is an aggregate-then-sort step, so the index serves the predicate, not the ordering) and
skips parents
whose container cannot take a run **right now**: under `LIMIT 20` with no order, parents that cannot be
delivered to occupy the whole candidate set every round and starve everyone else. The container test is
deliberately the *delivery gate's own* (`status = 'running' AND EXISTS` a live `api_tokens` container token — `kind='container'`, `revoked_at IS NULL`), not the
queue's looser user-facing one (`status <> 'removed' AND revoked_at IS NULL`): a container that is still
starting will pick up the user's own message later, but for a notification it means "this candidate cannot be
delivered this round", so it must not spend a `LIMIT` slot. Both places interpolate one shared predicate
(`containerReadySql`), so they cannot drift apart — drifting apart is exactly what round three reported.

**14.5 A stop means "do not tell me".** `stopSession` (parent **and** cascaded children), `archiveSession`, and
offboarding mark open rows `discarded` in the same transaction. This is the same reasoning as coach's `user_stop`:
only the user-facing action means "you pressed stop", so a child terminal that writes `aborted` itself does not.
`delivering` is covered on purpose — that row has not become a run yet.
The **unblock** side is a set, not a single value: `USER_INITIATED_TRIGGER_KINDS` = `user_send` plus the two
kinds the queue delivers (`queued_steer`, `queued_follow_up`). A user who speaks while the parent is still
`cancelling` can only get their words into the queue, and those arrive later under a `queued_*` kind — treating
only `user_send` as "the user is back" lets one old stop block every later notification for that session.
`synthetic` and coach prompts deliberately do not unblock: otherwise the platform's own run would erase "the
user pressed stop".

**14.6 The chain is one hop long by construction.** `POST /api/internal/subagent-sessions` refuses a parent run
whose `trigger_kind='synthetic'` with `409 subagent_notify_run_no_children` (`details.retryable:false`) — a
notification run may not delegate, so a notification cannot breed a notification. `createSubagentSession` also
gains the busy signal for the coach: both candidate SQLs carry `has_active_child_run`, and `shouldTick` treats an
active child as busy (an active child plus a nudge produces duplicate work).

| Behaviour | Test |
| --- | --- |
| Gates (parent busy / user input first / container gone / claim lost), success path with `trigger_kind='synthetic'`, 409→`pending`, 404→`discarded`, never throws | `portal/test/subagent-notify.test.js` |
| One prompt per batch, untrusted-data markers, per-item truncation with counts, total budget below `MAX_MESSAGE_CONTENT_LENGTH`, codepoint-safe truncation | `portal/test/subagent-notify.test.js` |
| Seven call sites (six in `internal.js`, the cascade in `sessions.js`) call the gateway inside the transaction; three delivery sites follow `drainQueueAfterRun`; reaper sweeps the backlog | `portal/test/subagent-notify.test.js` |
| Stop / archive / offboarding discard open rows before `COMMIT` | `portal/test/subagent-notify.test.js`, `portal/test/session-stop-cascade.test.js`, `portal/test/coach-side-effects.test.js` |
| Active child run blocks a coach tick; both candidate SQLs carry the column | `portal/test/coach-logic.test.js`, `portal/test/coach-loop.test.js` |

## 15. Every child is a background child (issue #261227-08)

Decision: **a foreground child has no meaning here.** The parent worker would have to sit and await the child's terminal
state, holding a worker slot the whole time, to receive a text blob it could just as well fetch later. So `delegate`
now produces background children **only**:

- **No model-facing `background` parameter.** `createStationDelegation` clones the engine definition and drops
  `inputSchema.properties.background` — never mutating the engine's shared `DELEGATE_DEFINITION`, the `properties`
  object included — and rewrites the engine phrase `run (optionally in background)` into
  `run (in background; returns a child runId immediately)` **before** appending `withInterruptedChildHint`. Both phrases
  are named constants in `runner/lib/delegation.js` so a test can pin that the source string is still the engine's
  original wording: a description offering a choice the implementation ignores teaches the model to lie.
- **`execute` forces `background: true` for `action:'run'`** — including when the model explicitly passes
  `background:false` or omits the key. It builds `{ ...input, background: true }` instead of assigning onto the caller's
  object (the engine may reuse that object on a retry; mutating it makes "what the model asked for" unrecoverable).
  Other actions pass through untouched, and the `model` rejection stays.
- **What the model gets is the detached handle** `{ok:true, runId, state:"running", background:true, detached:true}`.
  The result arrives later, via `delegate result` / `status` / `tail` or the M2 notification (§14).
- **T9's detached semantics are unchanged**: the roster/lease terminal is still agentd's `recordChildTerminal` job,
  `isRunAlive` / `cancelChild` behave as before, and `cascadeAbortForegroundChildren` still skips detached children (kept
  as a safety net for shapes the model surface no longer produces).
- **A user stop still reaches a background child** — and this is now the only route that stops one. Parent exit
  deliberately does not touch it; a stop does: `stopSession`'s cascade sets the child run to `cancelling` and stamps
  `cancel_requested_at` (`portal/src/sessions.js`) → the next heartbeat returns that runId in `stop_run_ids`
  (`portal/src/internal.js`: `status='cancelling'` + `cancel_requested_at IS NOT NULL` + the run appears in the reported
  list) → agentd `applyHeartbeatStopRunIds` calls `abortRun(childCtx,'stop_heartbeat')`.
- **The cumulative per-parent-run cap is gone** (§5 item 4); concurrency admission stays in agentd.

| Behavior | Test |
| --- | --- |
| Model-facing definition has no `background` property; description says background-only; every other property and `required` untouched | `runner/test/delegation.test.js` (the `#1302 T7.2` description case) |
| `execute` forces `background:true`: `background:false` and a missing key both return the detached ack; `model` still rejected | same file `R9` |
| The caller's `input` is not mutated; the engine `DELEGATE_DEFINITION` (schema and description) is not polluted | same file `#261227-08 强制后台的三个边界` |
| Roster row stays `running` after dispatch — the terminal row is agentd's `recordChildTerminal` job | same file `R8` / `T9-DETACHED` |
| A heartbeat `stop_run_ids` entry aborts a detached child ctx with `stop_heartbeat`; the heartbeat loop really calls the extracted function | `runner/test/agentd-subagent-session.test.js` `C1-STOP` / `C1-STOP-WIRING` |
| Stopping the parent cascades a background (detached) child run to `cancelling` **and** stamps `cancel_requested_at` | `portal/test/session-stop-cascade.test.js` |
| 40 existing children no longer refuse the 33rd: no count query, no `child_capacity_full` | `portal/test/internal-subagent-sessions.test.js` `N7` / `N9` |

## 16. The delegate control plane reads the DB (issue #1304, T11a)

The "file mirror" that §7/§9 set up covers exactly two things: the engine's own bookkeeping and the portal UI's `GET /api/sessions/:id/delegates`.
**The delegate tool's own read side** (`list` / `status` / `result` / `tail` / `cancel`) used to read that same roster file too, inheriting the whole set of file side-effects: roster sharding is parent-run-scoped (a child dispatched by a previous run is invisible to a later run), leases are guessed from mtime, and `tail` reads the disk by path.
Upstream `erix-agent@0.40.1`'s `createDelegateTool` has **no injectable roster read** (`rosterDir` file read is hard-coded in the library), so we cannot fix it upstream. The station's ruling: **the engine keeps writing** roster / lease files (its own reconcile / lease logic still needs them), but **the read side's single source of truth becomes the DB**.

With issue #1369's admission barrier (§13.1 / §18.9), this stays consistent: a definite dispatch reject returns a model-visible `ok:false` and never leaves a phantom `running` row — before a portal ticket exists there is no DB row at all, and after one, agentd's `failChildRow*` marks it terminal. `delegate status` therefore reports real state, and `dispatch_unconfirmed` (uncertain) honestly reports "check status" rather than inventing a success the DB can't see.

The chain: the host intercepts non-`run` actions in the `execute` wrapper of `runner/lib/delegation.js` (`run` still goes through the upstream `executeTool` + forced background) → `subagent_control_request` (worker→agentd IPC) → agentd posts `POST /api/internal/subagent-control` on the parent's behalf (container token + parent `X-Claim-Token`) → portal `controlSubagent` reads the DB → the result returns unchanged as `{type:'subagent_control_response', req_id, ok, result|error}`.
**Judgement criterion**: delete the roster files, and all five actions still answer correctly (the read side no longer depends on the file).

- **Scoped by parent session** (`chat_sessions.parent_session_id`), not by parent run — so children of this session stay visible across runs (fixing the file-read cross-run blind spot).
- The child's `parent_session_id` and `kind='subagent'` are written at derivation time (§4); this only reads them.
- `state` is a closed 5-value mapping (`queued/running/completed/aborted/failed`); no invented `timeout`/`interrupted` (same source as the §13 termination codes).
- `cancel` is the only write among the five: `UPDATE runs SET status='cancelling', cancel_requested_at=COALESCE(...,now()) WHERE id=$1 AND status IN (queued,running,cancelling)` — **it never writes `finished` directly**; the stop still converges via agentd heartbeat (§12).
  Since the stop converges through the heartbeat, `cancel` takes effect on the next heartbeat (default ~15s) — an immediate `result` still answers `still_running`. The T9 `submitCancelRequest` / agentd `subagentCancelRequest` path is no longer reached from the delegate tool (kept only as the un-wired fallback).
- Children born before #1288 have no `chat_sessions` row (`kind='subagent'`), so the DB control plane reports `not_found`/empty for them — a known mixed-version gap (the old file read could still see them).
- `tail`'s `rows` are the child's ledger (`transcript_rounds`) projected through the **same fold** the engine uses, sharing the fold core with the portal side.
- Business-level `{ok:false, reason:'not_found'|'not_running'|'still_running'|'invalid_input'|'unknown_action'}` are answers, not errors — HTTP stays 200 (the tool never throws).

The contract surface is `docs/api/portal.md` §9.12c / `docs/api/portal.zh.md` §9.12c (U15).

| Judgement criterion | Pinned by |
| --- | --- |
| `state` full enumeration: active splits `queued`/`running` by `startedAt`, `cancelling` counts as active, `aborted` regardless of status, `finished` + station-normal ⇒ `completed`, otherwise ⇒ `failed` | `portal/test/subagent-control.test.js` |
| `resultText` clipped to 4000 (with `resultTruncated:true`), `errorMessage` to 1000, active child writes no `resultText` | same |
| list scoped by `parent_session_id=$1`, ascending by createdAt, the four file-only buckets always empty | same |
| `tail` limit default 8 / max 20 / non-finite clamps to 8, each row text clipped to 300, tail projection with seq, no ledger ⇒ `no_transcript` without a `transcriptPath` | same |
| `cancel` sets only `cancelling`+`cancel_requested_at`, guarded on active statuses, never writes `finished`, already-terminal / 0-row race ⇒ `not_running` | same |
| parent claim: `X-Claim-Token` mismatch / expired lease / missing parent row ⇒ 409 `lease_lost`; container mismatch ⇒ 409; user mismatch ⇒ 403 | same + `portal/test/http-internal-subagent-control.test.js` |
| Route surface: POST only (GET 405), no token 401, non-uuid `parent_run_id` 400, unknown action 200 `{ok:false}` | `portal/test/http-internal-subagent-control.test.js` |
| Every `alias.column` in the SQL points at a column that really exists in `docs/data/schema.sql` (positive + reverse self-proof) | `portal/test/subagent-control.test.js` |
| With `submitControlRequest` wired: five actions go through the control plane and pass results through, `cancel` bypasses the cancel hook, `run` still goes upstream + forced background, no hook falls back upstream, throw normalizes to `control_failed`, `{ok:false,reason}` passes through, no input mutation | `runner/test/delegation.test.js` `T11a*` |
| agentd `subagentControlRequest` POSTs `/subagent-control` with `parent_run_id`=parent runId + parent claim_token, omits absent fields, `action` missing ⇒ `invalid_message` with no request, portal error ⇒ `ok:false`, `onWorkerMessage` dispatch drives a real message | `runner/test/agentd-subagent-session.test.js` `C1`–`C4` |
| IPC names + worker wiring (`subagent_control_request`/`response`, `submitControlRequest` → `ipcRequest`) | `runner/test/ipc.test.js`, `runner/test/delegation.test.js` `T11a-WIRING` |

## 17. Injecting a snapshot of in-flight children (issue #1304, T12)

After §13/§15, children only exist as detached background runs. At the **moment a parent run starts**, the session may already have children running, and the parent model knows nothing about them — it can only ask later via `delegate list`. T12 writes the fact "these children are running in this session" into `transcript_rounds` as a **host-synthesized ledger row** at the moment the parent run is **claimed**, so the engine naturally reads it into context on resume.

**Why a host pre-written ledger row, not some "injection port".** The engine's `runToolLoop` public API has no "temporary host injection port that doesn't persist": `systemCatalog` goes into the system prompt (excluded); `config.input.initialMessages/initialUserMessage` are dropped on resume; `capabilities.hooks.nextUserTurn` asks every round and writes a `:msg:` row (would require amending the site's event-exclusion table). Writing a host pre-written row ⇒ **zero changes to engine/runner** (the worker's `store.load` reads it naturally), and resume reads the ledger **verbatim** ⇒ identical content, not in the system prompt, not concatenated into the user's text. The precedent is the `:input:` row (`portal/src/transcript-store.js#appendUserInputTurn`).

**Write point and gates.** The hook is in `portal/src/internal.js#tryClaim` (run-start moment): the `UPDATE runs … RETURNING` also selects `trigger_kind`, and after the run row is obtained — before assembling the ticket — `maybeWriteSubagentSnapshot` runs. Two gates:
- `attempts === 1` — a reclaim does not rewrite, preserving "the resume surface of a given run is constant" (on reclaim the child set/durations may have changed; a hard write would hit a payload conflict under the same `dedupKey`).
- `trigger_kind` is a **user-initiated kind** (`user_send` / `queued_steer` / `queued_follow_up`) — excluding `synthetic` (synthetic notification) and `subagent` (a child itself, which must not stack another snapshot).

The whole block is **best-effort**: entirely wrapped in `try/catch`, failure only `log.warn`s and **never blocks the claim** (the snapshot is a nice-to-have, not a precondition of claiming).

**Query by `parent_session_id`, not `parent_run_id`.** The parent-child link lives on the child session's `chat_sessions.parent_session_id` (migration 0070), not on `runs`. The live-child predicate is the same family/value as `portal/src/coach-loop.js`'s `has_active_child_run` (status set `('queued','running','cancelling')`; a cross-file source-lock test guards the two from drifting apart).

**Run id is the model-facing `sub-<childSessionId>`** (same literal as `delegate list`'s `runId`, not `runs.id`) so the parent can pass it straight into `delegate status/tail/cancel`.

**Record shape and namespace.** `dedupKey = roundKey = <sessionId>:host:subagent-snapshot:<runId>` — the `:host:` namespace makes the engine's `resume-manager` treat it as a host row (any key not matching `:engine:`/`:msg:`/`:round:` is a host row). The record is **isomorphic** to `appendUserTurn`'s output: one `user` message, `content` all text blocks, no `kind`/`seq`, `meta.source = 'subagent-snapshot'`. It lands as `run_id=NULL / transcript_key=sessionId / folded=false / folded_payload=NULL`, with `round` reusing the existing `MAX(round)` (the engine's resume continuation point, no +1; empty ledger ⇒ 0). The write goes through `transcript-store.js#appendHostNoticeTurn`, reusing the existing idempotency/conflict/size gates — no new SQL.

**Empty list ⇒ no row.** With no running children the render yields an empty string ⇒ the write is skipped (zero noise). The rendered text is **deterministic** (same input, same output; no local paths/coordinates/clock): a count, each child's run id, how long it has run, an explicit "taken at this run's start moment, may have changed since", and a pointer to "`delegate list` for live status".

**Invisible in the UI.** No `messages` anchor row is written: `display-projection.js#syntheticInfo` marks synthetic by `meta.source`, and `session-view.js#userTurnTexts` filters `meta.synthetic` ⇒ with no anchor row it never enters the DTO, never becomes a user bubble, never claims an anchor, never reaches the title.

**Live status belongs to `delegate list`.** The snapshot is "a photo taken at start", not the live state — children change afterward, and the model calls `delegate list` for the truth. The snapshot does not replace it; it just lets the parent open its eyes and know "N children are running".

| Behavior | Test |
| --- | --- |
| Claim with live children ⇒ `transcript_rounds` gains exactly 1 row, `dedup_key=<sessionId>:host:subagent-snapshot:<runId>`, `round=existing MAX(round)`, `meta.source='subagent-snapshot'`, text contains each run id + duration | `portal/test/subagent-snapshot-claim.test.js` |
| Live-child query uses `parent_session_id`, never `parent_run_id` | same file (SQL-log assertion) |
| 0 live children ⇒ no row; `attempts≥2` reclaim ⇒ no row and no overwrite of an existing different-payload row | same file |
| `trigger_kind` of `synthetic` / `subagent` ⇒ no row | same file |
| `appendRound` throwing ⇒ claim still returns a ticket and leaves a warn | same file |
| `renderSubagentSnapshot` empty ⇒ `''`; 1/2 children text contains count/run ids/duration/`delegate list`; `formatSnapshotDuration` three tiers; `dedupKey` literal shape | `portal/test/subagent-snapshot.test.js` |
| Live-child status set equals coach-loop's (drift guard) | same file (source lock) |
| resume: snapshot enters model context (user + `meta.source`), **not in system**; second resume keeps exactly 1 verbatim-identical message; `validateMessages` accepts consecutive user; after a dangling `tool_use` recovery the snapshot is not trimmed by the crash boundary | `runner/test/subagent-snapshot-resume.test.js` |
| worker's `system` assembly does not reference the snapshot (guards against moving it into the system prompt later) | same file (source lock) |
| Display: projection marks `synthetic`+`source`, `userTurnTexts` is empty, `projectSessionMessages` yields exactly 1 user bubble and claims no anchor, `fetchInputTextByMessageId` still returns the original input | `portal/test/session-view-subagent-snapshot.test.js` |

## 18. Concurrent writes to the same project directory (issue #1305 ruling)

**Ruling: no platform-level lock or write-type restriction (option 3).** Concurrent writes to the same `cwd` are accepted; the user / model self-governs with git.

- Collisions surface as ordinary tool errors (edit anchor missing, `git` index lock, failing tests, conflicting diffs) — the LLM reads the error and decides how to repair it. No platform-side serialization.
- Parent and child writing the same directory at the same moment is not the normal path (children are background; the parent usually ends its turn after dispatching), and when it happens the same error-repair loop applies.
- The realistic concurrency is **several subagents on the same project**. When isolation is wanted, use git worktrees — a user/agent-level practice, not a platform-managed feature (D8 revised removed platform worktree management).
- Rejected: (1) one-writing-child-per-project lock — does not cover parent-vs-child without serializing the user's foreground, and adds a lock/deadlock surface; (2) forcing background children through the `review_only` gate — removes write/shell capability, so background children could only analyse, not implement.
