# 10 · Implementation contract (what must be nailed down before dispatch)

> **Language:** English · [简体中文](10-implementation-contract.zh.md)

> Status: **implementation contract, 2026-11-16**. Source: the ticket audit (copilot, read-only) found that the six implementation tickets
> are "each self-consistent, but fighting once combined" — what is missing is, in every case, a **cross-ticket interface**.
> This document nails those interfaces down; tickets cite this document instead of each improvising its own.

---

## 0. Why a separate document

All six tickets (#524–#529) are each writable on their own, but put together they leave three kinds of gap:

| Gap | Consequence |
|---|---|
| **W2 says it "only produces intents" and W3 says it "consumes intents", yet neither defines what an intent looks like** | each ticket writes its own |
| **The five HTTP API groups have only paths, no request/response/error/cursor contract** | W5/W6's store has no backend to rely on |
| **The enumeration constants have no single source of truth** | W1 builds the CHECK, W2/W3/W4 each copy a subset, W5/W6 copy yet another display mapping |

⇒ This document gives one contract per kind. **Anything in a ticket that touches these three kinds follows this document.**

---

## 1. Single source of truth for the enumerations

**Location**: `portal/shared/macro-kinds.js` (shared by the backend and the frontend; both `portal/src/` and
`portal/frontend/src/` import from it).

⚠ It goes in `portal/shared/`, not in `portal/frontend/src/lib/`: the backend cannot import the frontend.
⚠ If the build chain cannot share it conveniently, the fallback is `portal/src/macro-kinds.js` + the frontend generating from it at build time
—— **but there is exactly one source of truth; the two sides may not each maintain a copy**.

```js
export const KINDS = ['run-notify', 'run-silence-alert', 'run-review', 'scheduled-task'];

export const STATUS = ['pending', 'running', 'done', 'skipped', 'failed', 'superseded'];

export const CRITERION = ['terminal', 'silent', 'tick', 'mechanical', 'semantic'];

export const SKIPPED_REASON = [
  'budget_exhausted', 'quiet_hours', 'human_present', 'run_in_progress',
  'deferred', 'deferred_timeout', 'active_run_in_cwd', 'cancelled_by_user',
];

export const VERDICT = ['pass', 'red', 'no-op-claim', 'needs-human', 'unclassified'];

/** The parameter schema of each kind (the only place parameters are defined; the UI and the executors both read it) */
export const KIND_SCHEMA = {
  'run-notify': {
    scope: 'session',
    fields: {
      states:  { type: 'enum[]', values: [...], default: ['failed','capped','aborted',
                 'persistence_failed','guard_unverified'] },
      channel: { type: 'enum', values: ['site'], default: 'site' },  // the first version ships only the in-site channel
    },
  },
  'run-silence-alert': {
    scope: 'session',
    fields: {
      threshold: { type: 'duration', default: '15m', min: '1m', max: '2h' },
      phases:    { type: 'enum[]', values: ['tool_running','awaiting_llm'],
                   default: ['tool_running'] },
    },
  },
  'run-review': {
    scope: 'session',
    fields: {
      review_depth: { type: 'int', values: [0, 1], default: 1 },
      on_fail:      { type: 'enum', values: ['reflow', 'notify_only'], default: 'reflow' },
      max_rounds:   { type: 'int', default: 24, min: 1, max: 100 },
    },
  },
  'scheduled-task': {
    scope: 'user',
    fields: {
      at:        { type: 'time', required: true },          // HH:MM UTC+8
      cwd:       { type: 'path', required: true },          // chosen by the user when subscribing, not in the template
      task:      { type: 'text', required: true, max: 8000 },
      maxRounds: { type: 'int', default: 16, min: 1, max: 100 },
      jitter:    { type: 'duration', default: '10m', min: '0m', max: '30m' },
    },
  },
};
```

⚠ **`maxRounds` vs `max_rounds` must not be mixed**: `scheduled-task` uses `maxRounds` (it starts an ordinary run),
`run-review` uses `max_rounds` (the review run). The two not sharing a name is **deliberate**, because the semantics differ (see `05` §4.2/§4.3).

**Validation must run in both places**: at write time (the API) + at execution time (the evaluator/executor). The UI only consumes the same schema to generate its forms.

---

## 2. The W2 → W3 trigger-intent contract

The evaluator (W2) **does not perform actions**, it only produces intents. The executor (W3/W4) consumes it.

```js
/** The intent the evaluator produces each round (an in-memory structure, not written to the store) */
Intent = {
  assignmentId: string,
  templateId:   string,
  templateKind: string,        // one of KINDS
  templateName: string,        // snapshot: after a template is renamed, history still shows the name it had at the time
  params:       object,        // snapshot of the template parameters (no lookup back to the template at execution time)
  userId:       string,
  sessionId:    string | null, // only present for session scope
  cwd:          string | null, // only present for user scope (scheduled tasks)
  anchor:       string,        // the fact object: run:<id> / dir:<path> / clock:<date>
  criterion:    string,        // one of CRITERION
  bucket:       string,        // the bucket/date of a state-type trigger; on M9 it is the triggering run id
  evidence:     object,        // the evidence at the moment the criterion hits (e.g. silent_ms, termination.reason)
}
```

### 2.1 Who writes the ledger (the single ledger owner)

| Stage | Who | What it does |
|---|---|---|
| evaluation hits | **W2** | calls `claimMacroRun(intent)` to claim the slot; returning `null` ⇒ already handled, skip |
| claimed but decided to skip | **W2** | `finishMacroRun({status:'skipped', skipped_reason})` |
| claimed, then executed | **W3/W4** | performs the action → `finishMacroRun({status:'done'|'failed', verdict, …})` |

⚠ **`claimMacroRun` is called only in W2**. What W3/W4 receive is an "already claimed `macroRunId`";
they only `finish`, **never claim again** —— otherwise both places claiming would each write a row.

⚠ **A skip must also write a row** (`status=skipped`), otherwise the UI looks like "the switch is on but nothing happens".

### 2.2 The final ruling on `active_run_in_cwd`

W2's pre-check for "is there an active run in the same cwd" is only an **intent-layer judgement** and can be stale.
**The final ruling must happen inside the transaction where W3/W4 actually create the run** (conditional insert / row lock, see `08` §11.1).
W2's pre-check only avoids obviously wasted executions; it is not a correctness guarantee.

---

## 3. HTTP API contract

Five groups. **All of them must have their server routes filled in before W3** (W5/W6's store depends on them).
⚠ User-facing endpoints may **not** be placed under `/api/admin/*` (the #450 allowlist).

### 3.1 Shared conventions

- Error envelope: reuses the shape already used in the product (`{ error: { code, message, details? } }`); the HTTP status-code semantics follow `SessionError`
- Pagination: keyset, `?cursor=<opaque>&limit=<1..100>`, response `{ items: [...], nextCursor: string|null }`
- Ownership check: the user surface always goes through `fetchSession(client, sessionId, userId)`; **non-owner and does-not-exist both return 404**
- Time: always ISO 8601 UTC (`2026-11-16T02:30:00.000Z`); the frontend converts it to local time

### 3.2 The user surface

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/macro-templates` | lists the templates with `audience='all'` and `enabled=true` and `deleted_at IS NULL` |
| `GET` | `/api/sessions/:id/macro-assignments` | the subscriptions currently attached to this session |
| `PUT` | `/api/sessions/:id/macro-assignments` | body `{ templateId, until }` ⇒ idempotent upsert |
| `DELETE` | `/api/sessions/:id/macro-assignments/:assignmentId` | unsubscribe |
| `GET` | `/api/sessions/:id/macro-runs` | the run ledger, filters `?criterion=&verdict=&limit=&cursor=` |
| `GET` | `/api/notifications` | the notification list `?unreadOnly=true&limit=&cursor=` |
| `POST` | `/api/notifications/:id/read` | mark as read |
| `GET` | `/api/notifications/unread-count` | the badge on the bell |

Response item of `GET /api/macro-templates`:
```json
{ "id": "...", "kind": "run-review", "name": "完成审查 · 默认",
  "params": { "review_depth": 1, "on_fail": "reflow", "max_rounds": 8 },
  "scope": "session", "audience": "all" }
```
⚠ **`created_by` / `enabled` / `deleted_at` are not sent down** —— users neither need them nor should they see operations fields.

### 3.3 The admin console

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/admin/macro-templates` | includes disabled / soft-deleted ones, `?includeDeleted=true` |
| `POST` | `/api/admin/macro-templates` | body `{ kind, name, params, audience, scope }` |
| `PATCH` | `/api/admin/macro-templates/:id` | body allows only `{ name?, params?, audience?, enabled? }`; **`kind`/`scope` cannot be changed** |
| `DELETE` | `/api/admin/macro-templates/:id` | automatically picks hard delete / soft delete per the reference check in `07` §2.3 |
| `GET` | `/api/admin/macro-runs` | the global run ledger, filters `?templateId=&status=&verdict=&userId=&from=&to=&limit=&cursor=` |
| `GET` | `/api/admin/macro-runs/summary` | the aggregate (it moves with the filters) |

Response item of `GET /api/admin/macro-runs`:
```json
{ "id": "...", "startedAt": "...", "templateId": "...", "templateName": "完成审查 · 默认",
  "userId": "...", "userName": "alice", "anchor": "run:9f3a...", "criterion": "semantic",
  "status": "done", "verdict": "red", "durationMs": 252000,
  "usage": { "input": 82000, "output": 3100 } }
```
⚠ **No `sessionId`, no `childSessionId`** —— decision-maker 2026-11-15: the admin backoffice does not track specific sessions.
The details opened by clicking a row come from `GET /api/admin/macro-runs/:id` (also without session).

The `summary` response:
```json
{ "triggered": 412, "done": 361, "skipped": 42, "failed": 9,
  "byVerdict": { "pass": 320, "red": 33, "no-op-claim": 4, "needs-human": 4, "unclassified": 8 },
  "usage": { "input": 48200000, "output": 1100000 } }
```
⚠ **The denominator is `done` (the ones that got a verdict), not `triggered`**; `skipped` is a separate column and is never merged into `done`.

### 3.4 The `severity` of notifications

Add `severity text NOT NULL DEFAULT 'info' CHECK (severity IN ('info','error'))` to the `notifications` table.

Derivation rule (**not derived from the action type, derived from the recipient + the outcome**):

| Condition | severity |
|---|---|
| delivery succeeded and the recipients include the current user | `info` |
| delivery failed and the recipients include the current user | `error` |
| the recipients are only administrators | **do not write `notifications`** (execution history only) |

---

## 4. The ownership patch (the three unclaimed items the audit pointed out)

| # | What is missing | Who it is assigned to |
|---|---|---|
| 1 | after the `notifications` table is built, backfill W1's soft-delete check | **W3** (it builds the table, so it owns hooking up that TODO + adding the test) |
| 2 | the periodic sweep for `until` expiries | **W2** (the evaluation loop scans `until <= now()` every round ⇒ disable + emit one intent) |
| 3 | the notification delivery for `until` expiries | **W3** (consumes W2's expiry intent) |
| 4 | the `chat_sessions.origin` migration + the write | **W1 adds the migration** (the column) + **W3 adds the write** (writing `origin='macro:<name>'` when a macro session is created) |

⚠ The values of `origin`: `human` (default) / `macro:<template-name>`.
The "automation" group in the sidebar filters with `origin LIKE 'macro:%'` (`07` §21.4).

---

## 5. Criterion commands (one unified form for CI and local alike)

⚠ In this repo `npm test` is `node --test` (at the repository root); the frontend tests live in `portal/frontend`.
**Get the working directory wrong and you either test the wrong thing or cannot find the script.**

| Ticket | Command |
|---|---|
| W1 | `node --test portal/test/migrations.test.js portal/test/macros.test.js; echo rc=$?` |
| W2 | `node --test portal/test/macro-eval.test.js; echo rc=$?` |
| W3 | `node --test portal/test/macro-run.test.js portal/test/notifications.test.js; echo rc=$?` |
| W4 | `node --test portal/test/macro-review.test.js; echo rc=$?` |
| W5 | `cd portal/frontend && timeout 240 npm test -- src/components/MacroMenu.spec.ts; echo rc=$?` |
| W6 | `cd portal/frontend && timeout 240 npm run typecheck; echo rc=$?` then `timeout 240 npm test -- src/views/AdminMacrosView.spec.ts; echo rc=$?` |

⚠ `echo rc=$?` prints the exit code of **the command right before it**, while the shell as a whole still returns `echo`'s 0.
When judging green, **read the printed `rc=` value**; do not look only at the outer exit code.

### How to automate W4's e2e

Use `portal/test/pg-fixture.js` to bring up an isolated database + **inject a stub review runner** (it does not actually call the model):

1. Insert one `macro_runs` row (`criterion='semantic'`, `status='running'`)
2. The stub returns `结论：整改\n有 3 个未跟踪文件`
3. Assert that the **projected body** of the original session (the output of `session-view.js`) contains `[系统]`
   ⚠ **Do not check only `messages.content`** —— ordinary user messages are written as empty strings, the body lives in `transcript_rounds`
4. The stub returns `some text with no first line` ⇒ assert `verdict='unclassified'` and **no** feed-back
5. Give the original session an active run ⇒ assert `status='skipped'`, `skipped_reason='deferred'`, and **`verdict` keeps its original value**

---

## 6. Splitting W4 (workload re-estimate)

The audit judged W4 to be beyond the safe scope of a single dispatch (three high-risk blocks: filesystem snapshot + executor isolation + asynchronous lifecycle).
Split into two tickets:

| New ticket | Content | Criterion |
|---|---|---|
| **W4a read-only isolation** | read-only tool assembly (no `shell` / no `note`, the same rule at both assembly points) | unit test: when `shell` is handed back, the read-only case must be red |
| **W4b verdict and lifecycle** | fact collection, work-package packaging, first-line parsing, fail closed, feed-back, the `until` race | e2e: the five assertions of §5 |

⚠ **#690 (no snapshot)**: the old W4a's "worktree create/clean + dirty-file moving + content-level consistency check + budget + orphan sweep" has been cut as a whole —— the review run reads the original session's **live directory** directly (`~/projects/<project-name>`, reason in `08` §5.1), and W4b no longer depends on any snapshot artifact (`snapshot_id` / worktree path). The two columns `macro_runs.worktree_path` / `snapshot_id` are kept as historical leftovers and are never written again; the read-only surface (the `RUN_REVIEW_ONLY` chain) is unrelated to snapshots and stays.

---

## 7. The M7 executor (the whole-block omission the audit pointed out)

⚠ **Not one of the six tickets is responsible for "actually starting a run"**. W2 only produces `tick` intents, W4 only handles review.
New ticket **W7**:

| Item | Content |
|---|---|
| the macro session | each `(user, template)` gets **one long-lived session** (`origin='macro:<name>'`, the title is hard-coded by the platform as `<宏名> · 长期`) |
| reuse | reuse the existing one (**this is exactly the source of notes accumulating across ticks**, see the end of `06` §7) |
| starting a run | `postMessage` into that session, `trigger_kind='synthetic'` |
| parameters | `cwd` / `task` / `maxRounds` come from the intent snapshot |
| failure | no re-run (the 4th item awaiting a decision in `06` §8: **no re-run**); a failure notifies the user |
| result | `finishMacroRun({status:'done', verdict})`, the artifacts are written to disk by the platform (`~/reports/…`) |

Criterion: an e2e with two ticks ⇒ **the same session**, two runs; notes stay visible across ticks.
