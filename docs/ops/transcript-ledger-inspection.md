# Session-ledger inspection and the data-repair rules (`transcript_rounds`)

> **Language:** English · [简体中文](transcript-ledger-inspection.zh.md)

> **Dated snapshot.** This page records what was observed on 2026-10-24, with dated addenda through 2026-11-13
> (versions, image digests and test counts are values of those days). It is not current truth —
> start at [`docs/README.md`](../README.md) instead.
> The still-usable method and criteria are summarized in [`docs/ops/ledger-brick-inspection.md`](ledger-brick-inspection.md).

> **⚠ A version-bound snapshot interleaved with living criteria**: this text is anchored to the write-side shape of erix-agent **0.23.x** (read the current pin live from `package.json`; it has not been 0.23.x for a long time);
> the verdicts of the kind "the in-site projection has been un-chained, the engine's resume still needs the data repaired" **belong to the historical snapshot** and are not guaranteed to still hold.
> **What is still usable is the method and the criteria**: the read-only inspection SQL for chained `partOf` (expected 0), the replayable idempotent UPDATE that unwinds a chain to its head recursively, and the backup / rehearsal / rollback and re-verification order.
> For the **current state of sessions and transcripts** read [`../design/conversation-state.md`](../design/conversation-state.md) (the per-stage state lives only in that one table of that page).

> Applies to erix-agent **0.23.x** (the "one message, one row written" write side). Ownership: erix-station **#341** / upstream **erix-agent #415**.
> §6 is the third shape (the **write-side** 1 MiB overflow, #371 / #375 / erix-agent #460); its criteria are completely different from the first two kinds: **measure bytes**, do not inspect shapes.
> This text covers only the rules for **reading** (inspection SQL) and for **repairing data** (a replayable UPDATE); **this text contains no SQL that was executed during this delivery**.

---

## 0. Why this page exists

From 0.23.0 on, a turn's text is no longer written on the turn record; instead **one row lands as soon as one message takes shape**, `kind: "message"`
(`dedupKey = <key>:msg:<round>:<seq>`, `seq` counting up from 0 inside the turn). The several `tool_result`s of one turn should be
several content blocks of **one and the same** user message; now each writes its own row and uses `partOf` to state "which logical message I am a piece of".

The write side (`erix-agent/src/loop/orchestrator.js`) appends the pieces in **overwrite** style:

```js
// every piece appended overwrites once more ⇒ from the 3rd parallel tool call on, partOf points at **the previous piece row**
const persistedRowKey = await appendMessageRowToTranscript(
  { role: "user", content: [toolResult] },
  round,
  toolResultRowKey === undefined ? {} : { partOf: toolResultRowKey },
);
if (persistedRowKey !== undefined) toolResultRowKey = persistedRowKey;
```

So the ledger ends up with a **chained** `partOf`: `msg:1:3 → msg:1:2 → msg:1:1` (instead of all of them pointing at `msg:1:1`).

**The consequences cut two ways**:

| Side | Current state |
|---|---|
| the in-site display projection (`portal/src/session-view.js#projectSessionMessages`) | **un-chained since #341** (`portal/src/transcript-fold.js#planFold` lets a piece row register its own key as well) ⇒ folds back into 1 aggregated `tool_result`, the same shape as 0.22 |
| **the engine's resume** (`foldLedgerMessages` + `validateMessages`) | **still breaks**: upstream `foldMessageRows` / `foldLedgerMessages` only understand **one hop**, so from the 2nd piece of a chain on the target is not found ⇒ one aggregated `tool_result` is split into several user messages ⇒ `invalid_messages`, the session is stuck permanently. ⚠ **"this site cannot fix it, only the data can be repaired" was voided on 2026-10-24**: this site's `transcript-fold.js` is a **superset** of the upstream read side (it unwinds chains too); the only thing missing was wiring it into the **engine-facing** `store.load()` ⇒ **#351 has implemented it** (`runner/lib/store.js#load` + `runner/lib/transcript-fold.js`): once wired, both kinds become immune on the engine side at once, and existing rows heal on the read side |

> **⚠ Rule correction (2026-10-24, #351)**: the old sentence "the engine's resume side cannot be fixed here, only the data can be repaired (waiting for upstream #415)" **is voided**.
> On the same chained `partOf` fixture, [measured]: upstream `foldMessageRows` **FAIL** (`tool_result ids do not match…`, the user message split into 2),
> this site's `transcript-fold` **OK** (1 message) ⇒ this site's fold is a **superset** of the upstream read side. The engine's resume reads through `store.load()`,
> and this site's `runner/lib/store.js` passes the portal's raw rows straight through ⇒ **the engine never went through any folding**.
> Contract basis: `host-consumer-contract.md:2405-2409` (`foldMessageRows` is called by the built-in store's `load()`) and `:2442` (a host must read the ledger through `load()`);
> the `seq` seeding in `src/loop/resume-manager.js:239-241` was already designed for the output of a **post-fold** `load()`.
> The fix landed in #351 (`runner/lib/store.js#load` wires the fold); the data repair of §2 is since then a fallback, and already-bricked sessions heal on the read side. The upstream twin issue is [#458](https://github.com/ErixWong/erix-agent/issues/458).

> ⚠ Another boundary that is [measured] (do not take it as evidence of "not broken"): the in-site projection shows **no symptom** for a chained `partOf` ——
> upstream `src/display/projection.js#toolResultsOf(messages)` scans every message of the whole record and builds a Map by
> `tool_use_id`, so the `tool_result` inside that split-off user message still pairs up. So **"the page looks normal"
> does not mean the ledger is un-chained**; the judgement can only rest on the inspection SQL below.

---

## 1. Inspection (read-only)

### 1.1 Count: how many rows have "the row their `partOf` points at also carries `partOf`"

```sql
SELECT count(*) AS chained_partof_rows
  FROM transcript_rounds a
 WHERE a.record ? 'partOf'
   AND EXISTS (SELECT 1 FROM transcript_rounds b
               WHERE b.transcript_key = a.transcript_key
                 AND b.record->>'dedupKey' = a.record->>'partOf'
                 AND b.record ? 'partOf');
```

**Expected value: `0`.**
`> 0` ⇒ these sessions **break in the engine-side resume** (`invalid_messages`). The in-site projection has been able to unwind chains since #341 (after a refresh the text and the tool
lines all look normal), but **the engine's resume still needs the data repaired** (§2).

### 1.2 Locate: which sessions, which turns

```sql
SELECT a.transcript_key,
       a.round,
       a.record->>'dedupKey' AS dedup_key,
       a.record->>'partOf'   AS part_of,
       a.append_seq,
       a.created_at
  FROM transcript_rounds a
 WHERE a.record ? 'partOf'
   AND EXISTS (SELECT 1 FROM transcript_rounds b
               WHERE b.transcript_key = a.transcript_key
                 AND b.record->>'dedupKey' = a.record->>'partOf'
                 AND b.record ? 'partOf')
 ORDER BY a.transcript_key, a.round, a.append_seq;
```

Aggregated per session (for the "blast radius"; `transcript_key` is the text form of the session id, see migration `0015`):

```sql
SELECT a.transcript_key,
       count(*)      AS chained_rows,
       min(a.round)  AS first_round,
       max(a.round)  AS last_round,
       max(a.created_at) AS last_seen
  FROM transcript_rounds a
 WHERE a.record ? 'partOf'
   AND EXISTS (SELECT 1 FROM transcript_rounds b
               WHERE b.transcript_key = a.transcript_key
                 AND b.record->>'dedupKey' = a.record->>'partOf'
                 AND b.record ? 'partOf')
 GROUP BY a.transcript_key
 ORDER BY chained_rows DESC;
```

For human-readable output (session title / owning FDE) join once more (`transcript_key` is text, `chat_sessions.id` is uuid):

```sql
SELECT s.id AS session_id, s.title, s.user_id, agg.chained_rows, agg.first_round, agg.last_round
  FROM (/* the per-session aggregation above */) agg
  LEFT JOIN chat_sessions s ON s.id::text = agg.transcript_key
 ORDER BY agg.chained_rows DESC;
```

### 1.3 Single-turn shape self-check (re-verify after a repair / sample what "one aggregated message" looks like)

```sql
-- how many piece rows this turn has and what their partOf points at (after a repair they should all point at the **same** first piece's dedupKey)
SELECT a.round,
       a.record->>'dedupKey' AS dedup_key,
       a.record->>'partOf'   AS part_of
  FROM transcript_rounds a
 WHERE a.transcript_key = $1
   AND a.record ? 'partOf'
 ORDER BY a.round, a.append_seq;
```

---

## 2. The data-repair rules (recursively unwind each chain to its head)

> **Positioning (2026-10-24)**: this section is a **fallback measure** (it only treats the chained `partOf` kind). The fold wiring of #351 has landed ⇒ new sessions no longer need a data repair,
> and already-bricked sessions heal on the read side; before that this was the only repair usable on the engine side. See §5 for the data repair run on the real machine today.

**There is only one thing to change**: set every **piece row**'s `record.partOf` to the `dedupKey` of the **chain head**
(= that turn's first piece row, the one that carries no `partOf` of its own). Once changed, the chain degrades to "one hop", and upstream `foldMessageRows` /
`foldLedgerMessages` can fold it back into a single aggregated message immediately. **No row added, no row deleted, the `messages` derived column untouched, zero DDL.**

### 2.0 Do these three things first (the order cannot change)

1. **Backup** (an in-place snapshot; snapshot only the rows carrying `partOf`, which is enough to roll back):
   ```sql
   CREATE TABLE transcript_rounds_partof_backup_20261023 AS
   SELECT id, transcript_key, round, record
     FROM transcript_rounds
    WHERE record ? 'partOf';
   ```
2. **Rehearse it once on a scratch database** (`createdb station_rehearsal` → `psql -f docs/data/schema.sql` + `deploy/migrations/*`
   or `pg_dump | pg_restore` a copy straight from the backup database), and confirm that the `SELECT` of §2.1 and the `UPDATE` of §2.2 agree on the row count and that a
   second `UPDATE` affects **0 rows**.
3. **Read the diff before touching anything**: §2.1 is the read-only version of the same logic, and its output is exactly "which row changes from which key to which key".

> This text **executes no SQL against any real database as part of this delivery** (the dev database is managed by the main agent).

### 2.1 Rehearsal (read-only): the target values after unwinding

```sql
WITH RECURSIVE hop AS (
  -- start: every piece row that carries partOf
  SELECT a.id            AS start_id,
         a.transcript_key,
         a.record->>'partOf' AS target_key,
         1               AS depth
    FROM transcript_rounds a
   WHERE a.record ? 'partOf'
  UNION ALL
  -- walk down one hop at a time: if the target row itself still carries partOf ⇒ keep following its partOf
  SELECT hop.start_id,
         hop.transcript_key,
         b.record->>'partOf',
         hop.depth + 1
    FROM hop
    JOIN transcript_rounds b
      ON b.transcript_key = hop.transcript_key
     AND b.record->>'dedupKey' = hop.target_key
   WHERE b.record ? 'partOf'
     AND hop.depth < 32          -- loop guard (the longest real chain = the number of parallel tools in that turn, 32 is plenty)
),
resolved AS (
  SELECT DISTINCT ON (start_id)
         start_id,
         target_key AS head_key,   -- the last hop's target = the dedupKey of the chain head (the row that carries no partOf itself)
         depth
    FROM hop
   ORDER BY start_id, depth DESC
)
SELECT t.transcript_key,
       t.round,
       t.record->>'dedupKey' AS dedup_key,
       t.record->>'partOf'   AS part_of_now,
       r.head_key            AS part_of_after,
       r.depth               AS chain_depth
  FROM transcript_rounds t
  JOIN resolved r ON r.start_id = t.id
 WHERE t.record->>'partOf' IS DISTINCT FROM r.head_key
 ORDER BY t.transcript_key, t.round, t.append_seq;
```

**Idempotence, self-proving**: for a row that already points at the chain head, the last hop's `target_key` is exactly its current `partOf` ⇒ it gets
`IS DISTINCT FROM`-filtered out and never shows up in the result (a replay = 0 rows).

### 2.2 Repair the data (replayable, idempotent)

```sql
WITH RECURSIVE hop AS (
  SELECT a.id AS start_id, a.transcript_key, a.record->>'partOf' AS target_key, 1 AS depth
    FROM transcript_rounds a
   WHERE a.record ? 'partOf'
  UNION ALL
  SELECT hop.start_id, hop.transcript_key, b.record->>'partOf', hop.depth + 1
    FROM hop
    JOIN transcript_rounds b
      ON b.transcript_key = hop.transcript_key
     AND b.record->>'dedupKey' = hop.target_key
   WHERE b.record ? 'partOf'
     AND hop.depth < 32
),
resolved AS (
  SELECT DISTINCT ON (start_id) start_id, target_key AS head_key
    FROM hop
   ORDER BY start_id, depth DESC
)
UPDATE transcript_rounds t
   SET record = jsonb_set(t.record, '{partOf}', to_jsonb(r.head_key))
  FROM resolved r
 WHERE t.id = r.start_id
   AND t.record->>'partOf' IS DISTINCT FROM r.head_key;
```

Key points:

- **Only `record.partOf` changes** (a single-key `jsonb_set`); every other field inside record and the
  `messages` / `folded` / `folded_payload` derived columns do not move by a single byte.
- **Idempotent**: the second run reports `UPDATE 0`. It **cannot** break rows that are already correct, and it does not depend on how many times it runs.
- A **dangling `partOf`** (its target row is not in the hit set, e.g. a page boundary cut in the middle of a turn) **is left alone**: `hop` has only its depth-1 hop,
  so `head_key` is its original `partOf` ⇒ excluded by `IS DISTINCT FROM`.
- **`record->>'dedupKey'` is equivalent to the `dedup_key` column** (write-side derivation: `dedup_key = record.dedupKey ?? record.roundKey`;
  the partial unique index `(transcript_key, dedup_key)` of migration `0006` guarantees a single row per key). The inspection SQL keeps
  `record->>'dedupKey'` (consistent with §1, and it is also the criterion the engine's `foldMessageRows` uses).

### 2.3 Re-verification

1. Re-run §1.1 ⇒ **it must be `0`**.
2. Re-run §2.2 ⇒ **`UPDATE 0`** (the idempotence self-proof).
3. Spot-check §1.3: for some turn, every piece row's `part_of` equals the `dedupKey` of one and the same first piece.
4. On a real machine: send one message in a repaired session (which triggers resume reading the context) ⇒ no more `invalid_messages`.
   **A run that already failed with `invalid_messages` must be sent again** (the data repair fixes only the ledger; it does not re-run anything on its own).

### 2.4 Rollback

```sql
UPDATE transcript_rounds t
   SET record = b.record
  FROM transcript_rounds_partof_backup_20261023 b
 WHERE t.id = b.id;
```

⚠ The rollback **overwrites the whole record**, and it is only safe if nothing else has written those rows since the backup (on a rehearsal database it does not matter; on a real database
first confirm that no new rows have grown past `created_at`/`append_seq`). Once the rollback is done, `DROP TABLE` the backup table — do not keep it around as a second source of truth.

---

## 3. Things not to do

- **Do not** run any write statement during the inspection stage (§1 of this text is entirely read-only).
- **Do not** add a migration file or change `docs/data/schema.sql`: this data repair is an **operations action**, not a schema change (zero DDL).
- **Do not** casually "rewrite the whole record" or "merge the piece rows into one row": that breaks the idempotence of `dedup_key` and the order that `append_seq` preserves,
  while re-pointing `partOf` at the chain head is already enough for the read side to fold back into one aggregated message.
- **Do not** treat "the page looks normal" as evidence that the ledger is fine (the boundary note in §0).

---

## 4. The relation to the code side (who owns what)

| Step | Owner | Status |
|---|---|---|
| the write side writes `partOf` as a chain | erix-agent (`orchestrator.js`) | the 0.23.x status quo |
| the read-side fold only understands one hop | erix-agent (`store/message-rows.js#foldMessageRows` / `#foldLedgerMessages`) | upstream **#415**, not fixed |
| the in-site display projection unwinds chains | erix-station (`portal/src/transcript-fold.js#planFold`, a **temporary gate**) | **#341 delivered**; the gate comes off once upstream lands and the pin is raised (the source-level sentinel turns red to remind you) |
| **unwinding chains on the engine's resume surface** | erix-station (the same fold wired into `runner/lib/store.js#load`, after the agentd cursor aggregation) | **#351 delivered**: both bricked shapes are immune on the engine side at once, and existing sessions heal on the read side (no data repair needed) |
| ledger data repair for the engine's resume | operations (§2 of this text) | after every upgrade / inspection, judge by §1 and repair by §2 |

---

## 5. The second bricking shape: a `:input:` row jumps the queue (real-machine record of 2026-10-24, #351)

**The inspection SQL of §1 cannot see this kind** (that day, chained `partOf` across the whole database = **0 rows**, yet sessions the handbook judged "clean" still bricked 4 runs).

The real cause is not a chain: the `tool_result` of a turn that was **stopped manually** only lands on disk during the **next run resume**, while the host's `:input:` row is written **on the spot** when the message is sent (#162, an ordering red line) ⇒ inside the same turn the `append_seq` order is reversed, with one user text wedged between the `tool_use` and its result:

```text
1122  msg:28:0                assistant + tool_use#…964e9a6c
1123  input:092e8586-…        user text（发消息时预写）       ← 插在中队
1124  msg:28:1                user tool_result → …964e9a6c   ← resume 时才补落盘
1125  engine:round:28:resume  崩溃轮载体行（messages: []）
```

Upstream `host-consumer-contract.md:2432-2437` describes exactly this shape **verbatim** and says it is "digested by the fold" —— on the precondition that the host's `load()` performs the folding (the §0 correction).

### 5.1 A new inspection item (alongside §1.1; both have to be run)

```sql
-- :input: rows overtaken by an engine message row of the same turn = a queue-jump that bricks; expected 0 rows
SELECT t.transcript_key, t.round, t.dedup_key, t.append_seq
  FROM transcript_rounds t
 WHERE t.dedup_key LIKE '%:input:%'
   AND EXISTS (SELECT 1 FROM transcript_rounds y
                WHERE y.transcript_key = t.transcript_key AND y.round = t.round
                  AND y.record ? 'seq' AND y.append_seq > t.append_seq);
```

> **The two predicates are one set and must be run together** (§1.1 checks chains, §5.1 checks queue-jumps) —— they are two shapes of the same class of consequence.
> Clear one and the other surfaces at the next resume: [measured] on 2026-10-24 — after `index 56` (the queue-jump) was cleared with §5.2, the same session
> **ran a turn successfully** (rounds 37–43; meanwhile 3 parallel tool calls were again written into a chain by upstream), and **8 minutes** later the next resume reported
> `index 81` (a chain, only §2.2 can clear it). ⇒ **repairing one ≠ this session is clean**; after a repair both predicates must come back to 0.
> To become immune to both kinds at once: wire the fold into the engine-facing `store.load()` (#351); the root fix is upstream #415 (stop writing chains).

### 5.2 Repair the data (moves only the ordering key; `record` byte-for-byte unchanged, zero rows added or removed, zero DDL, idempotent)

`append_seq` comes from `nextval` ⇒ rows appended later still sort after the changed row (**do not** hand-fill an intermediate value, it will collide with existing rows).

```sql
BEGIN;
CREATE TABLE IF NOT EXISTS transcript_rounds_input_seq_bak_20261024 (
  id uuid PRIMARY KEY, transcript_key text, round int, dedup_key text, append_seq bigint);
INSERT INTO transcript_rounds_input_seq_bak_20261024
SELECT t.id, t.transcript_key, t.round, t.dedup_key, t.append_seq FROM transcript_rounds t
 WHERE t.dedup_key LIKE '%:input:%'
   AND EXISTS (SELECT 1 FROM transcript_rounds y
                WHERE y.transcript_key = t.transcript_key AND y.round = t.round
                  AND y.record ? 'seq' AND y.append_seq > t.append_seq)
   AND NOT EXISTS (SELECT 1 FROM transcript_rounds_input_seq_bak_20261024 b WHERE b.id = t.id);

WITH need AS (
  SELECT t.id FROM transcript_rounds t
   WHERE t.dedup_key LIKE '%:input:%'
     AND EXISTS (SELECT 1 FROM transcript_rounds y
                  WHERE y.transcript_key = t.transcript_key AND y.round = t.round
                    AND y.record ? 'seq' AND y.append_seq > t.append_seq))
UPDATE transcript_rounds t SET append_seq = nextval('transcript_rounds_append_seq_seq')
  FROM need WHERE t.id = need.id;
COMMIT;
```

### 5.3 The day's forensics and re-verification (a technique worth reusing: **feed real ledger rows into the engine's own fold/validation**)

| Step | Result |
|---|---|
| before the repair: the real 124 rows fed to `foldLedgerMessages` + `validateMessages` in production read order (`round, append_seq`) | **FAIL `index 56`**, word-for-word identical to the UI copy |
| the same batch of rows run through upstream `foldMessageRows` first | **OK** (76 logical messages, 124 rows → 44 rows) ⇒ **the same ledger does not brick when loaded into upstream's built-in store** = the decisive evidence for "fix it on the host side, do not wait for upstream" |
| after the repair: each of the 14 ledger sessions in the dev database, run one by one | **0 failures** |
| predicate re-verification | **0 rows** (the idempotence self-proof); exactly 1 row changed (`1123 → 1159`) |

- Rollback (narrower than the whole-record overwrite of §2.4: it rolls back only the ordering key):
  `UPDATE transcript_rounds t SET append_seq = b.append_seq FROM transcript_rounds_input_seq_bak_20261024 b WHERE t.id = b.id;`
- ⚠ The data repair does **not** re-run an already failed run (that day's 4 `failed` runs need the user to send a message once more).
- ⚠ Every failed message send leaves one **un-answered `:input:` row** in the ledger (3 of them that day), and the next resume feeds them all to the model together —— existing behaviour, not a new defect.

---

## 6. The third bricking shape: a **write-side** single-turn record over 1 MiB (real machine 2026-10-24, #371 / #375 / erix-agent #460)

The first two kinds (§1 chained `partOf`, §5 `:input:` queue-jump) are both **read-side** brickage: the ledger holds them, but the sequence that comes out of the engine's `load()`
does not pass `validate_messages` ⇒ `invalid_messages`. This kind is completely different: it happens on the **write**:

- Symptom: the run ends as **`persistence_failed`** (a red separator bar in the UI), and `termination.detail` / the events carry
  portal's line **`round 请求体超过 1MB 上限`** ("the round request body exceeds the 1 MB limit"; after #371-B the wording reports the real value: `… 超过 <N> 字节上限`, "… exceeds the <N> byte limit").
- Mechanism: erix-agent 0.23.x's sliding window re-stuffs **all folded messages** from `from:1` on into that one turn record's
  `record.foldedPayload` (`src/compact/sliding-window.js`), so the size grows **linearly** with session length,
  while a single record of `POST /internal/sessions/:id/transcript` has a **1 MiB** gate (`portal.md` §9.7; the HTTP layer passes
  1.5 MB, it is §9.7's validation that hits first). **400 is not in the runner's retry set** ⇒ it is never retried, the run terminates directly.
- ⚠ **Neither of the two inspections of §1/§5 detects this kind**: chained `partOf` 0 rows, `:input:` queue-jumps 0 rows, the session bricks anyway.
  You must measure **bytes**.

### 6.1 Inspection item (read-only; the criterion is bytes, not characters)

> ⚠ **You must use `octet_length()`, not `length()`**: `length()` counts **characters**, and one CJK character is 3 bytes,
> so on a real machine it under-estimates systematically by about 20% (the same batch of folded records: `length` judged "still has headroom", `octet_length` was already over the line).
> This is the handbook's third "measure the wrong unit and you see nothing" trap, of the same family as the first two kinds' "measured the wrong dimension".

```sql
-- size trend of one session's folded records (threshold 1 MiB = 1048576 bytes; folded rows only)
SELECT round,
       octet_length(record::text)        AS record_bytes,
       octet_length(COALESCE(folded_payload::text, '')) AS folded_payload_bytes
FROM transcript_rounds
WHERE transcript_key = '<session-id>' AND folded
ORDER BY round;
```

The criterion and the real-machine specimen (session `9e0c8a17-13c6-41d2-b637-ddc28665ce52`, 2026-10-24):

| Folded round | `record` bytes | Note |
|---|---|---|
| 100 | 569 518 | already past the halfway mark |
| 121 | 742 771 | |
| 137 | 960 703 | only 8 % left until 1 MiB |
| 162 | ≈1 130 000 | **over the line** ⇒ that turn `400` ⇒ run `persistence_failed` |

The same session summed up: the `record` column 6 105 745 B + the `folded_payload` column 2 214 280 B = **8 320 025 B**, of which
**3 folded records take 53 %** (largest single row 1 900 981 B —— both columns each keep a copy: `record` stores the whole record and `folded_payload`
stores it a second time in its own column, see #371-C).

```sql
-- who hits the gate next (sorted by the largest folded-record bytes; >800 KB is worth watching)
SELECT transcript_key, count(*) AS rounds,
       max(octet_length(record::text)) AS max_record_bytes,
       sum(octet_length(record::text) + octet_length(COALESCE(folded_payload::text,''))) AS total_bytes
FROM transcript_rounds
GROUP BY transcript_key ORDER BY max_record_bytes DESC LIMIT 10;
```

### 6.2 Why you cannot just "raise the gate" and be done (the arithmetic has to be read together)

The peak of a single folded record = archive + the non-archived part + `messages`:
`256 KiB` (the default `ERIX_FOLD_ARCHIVE_MAX_BYTES` of erix-agent #461) + ≈`20 KiB` (a stable real-machine value, the #460 specimen)
+ ≈`565 KiB` (a full-budget `messages`: 203 161 estimated tokens × [measured] 2.78 B per estimated token) ≈ **840 KiB < 1 MiB**.
⇒ the contract value of 1 MiB **is enough**, on the precondition that that upstream archive cap is in force too. The two numbers **come as a pair**: changing
`MAX_ROUND_BYTES` in `portal/src/transcript-limits.js` means lowering the upstream archive cap at the same time, otherwise even normal folding hits the gate every day (this arithmetic is pinned in
`portal/test/internal-round-size-cap.test.js`, `docs/api/portal.md` §9.7; it used to be overridable via env, but that env was never wired into
compose and was a fake knob, removed with issue #677 —— to lower it, change that constant above).

### 6.3 The relation to the data repair: this kind **does not repair data**

- Upstream erix-agent **#461** (0.25.0, `src/compact/fold-archive.js`) has turned the archive into "a bounded diff of what this turn adds +
  session-level sha256 de-duplication + a 256 KiB clamp" ⇒ the write side no longer grows linearly. Raising the pin is the root fix, **no UPDATE needed**.
- This site's companions: #375 ("view the original text" no longer depends on that archive, it rebuilds from the turn rows via `foldedRoundRange`),
  #371-A (a failed write to disk has to be visible), #371-B (the gate is adjustable, which makes real-machine reproduction easy).
- Existing bricked sessions (such as `9e0c8a17…`) **still cannot write a new fold until the pin is raised** —— do not try to save them by "deleting the folded rows":
  the folded rows are the source of the pointers that rebuild the original text elsewhere (#375 relies on them), and deleting them is what really loses data.

---

## 7. The fourth bricking shape: **a `:resume` carrier replays, bare, a `tool_use` already settled in another round** (real machine 2026-10-27, found and repaired on v0.1.43)

Of the first three kinds, §1/§5 are read-side shape problems (since #351 the fold catches them inside `store.load()`), and §6 is a write-side size problem (root-fixed by raising the pin).
On this one **the fold cannot help**: the ledger contains an assistant message carrying one `tool_use`, while its `tool_result` **exists in no row of that round**
—— the result was already settled in **an earlier, different round**. The engine's `validate_messages` requires that a user `tool_result` **immediately follows** every `assistant.tool_use`,
so this bare-replayed turn jams the sequence outright.

```text
1ead0b1a… 的 round 25 `:engine:round:25:resume`（修前，3 条消息）
  msg#0 assistant  reasoning,text,reasoning, use:Bz7323(shell)   ← 结果在 round 10 的 :resume 里，早就结清了
  msg#1 assistant  reasoning,               use:ur9809(shell)
  msg#2 user       res:ur9809
⇒ 折叠后 msg#0 与 msg#1 相邻（两条 assistant），msg#0 的 tool_use 没有紧随的结果
⇒ Invalid message at index 36: assistant tool_use has no immediately following user tool_result
```

- ⚠ **Searching for orphans by id does not find it**: `tool_use` 17 / `tool_result` 16, yet "has use, no result" = **0** ——
  because that id does have a result, in **another round**. ⇒ the criterion must **carry the round**; looking only at the id sets gives the false conclusion "the ledger is clean" (my first pass did exactly that).
- ⚠ **The normal shape of 0.23+ already splits use and result across rows** (`:msg:N:0` carries the assistant, `:msg:N:1..k` carry the results),
  so "no matching result inside the same record" **is the norm** on 0.23+: judging per record returns 9 sessions / dozens of false positives.
  **You must judge by `(transcript_key, round)`**.

### 7.1 Inspection item (read-only)

```sql
-- a tool_use whose result is in no row of the same round yet was settled in another round = this kind; expected 0 rows
WITH blocks AS (
  SELECT t.transcript_key, t.round, t.dedup_key, b
    FROM transcript_rounds t
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(t.record->'messages')='array' THEN t.record->'messages' ELSE '[]'::jsonb END) m
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(m->'content')='array' THEN m->'content' ELSE '[]'::jsonb END) b),
uses AS (SELECT transcript_key, round, dedup_key, b->>'id' AS id FROM blocks WHERE b->>'type'='tool_use'),
res  AS (SELECT DISTINCT transcript_key, round, b->>'tool_use_id' AS id FROM blocks WHERE b->>'type'='tool_result')
SELECT u.transcript_key, u.round, u.dedup_key, left(u.id, 20) AS stale_tool_use
  FROM uses u
 WHERE NOT EXISTS (SELECT 1 FROM res r WHERE r.transcript_key=u.transcript_key AND r.round=u.round AND r.id=u.id)
   AND EXISTS     (SELECT 1 FROM res r WHERE r.transcript_key=u.transcript_key AND r.id=u.id AND r.round <> u.round)
 ORDER BY u.transcript_key, u.round;
```

Both `EXISTS` are load-bearing, and dropping either one ruins it: remove the first ⇒ every normal split-row shape of 0.23+ floods in; remove the second ⇒ it becomes "the result never landed in the ledger at all" (that is a different kind, see §7.4).

### 7.2 Current state and qualification ([measured] on this deployment on 2026-10-27)

| Session | Location | Carrier written at | Engine running at the time | State before the repair |
|---|---|---|---|---|
| `1ead0b1a…` | `:engine:round:25:resume` | 2026-10-15 07:59 | the 0.18.x era | `failed / invalid_messages` (4 hits in a row since 10-23, **still red on v0.1.43 on 10-27**) |
| `3dcab38b…` | `:engine:round:56:resume` | 2026-10-08 12:17 | the 0.14/0.16 era | never detonated (nobody sent another message after 10-08) |

⇒ **it is a historical fossil, not a shape the current write side still produces**: the same day, running "start a long command → press stop → send another one" live on v0.1.43 (engine 0.26.0),
the new session `3fe993c7…`'s `:engine:round:1:resume` **carries no `messages`** (only the `:msg:1:*` piece rows),
and the second message is `finished / judge_done` —— the write side cannot produce this shape on the new engine.
⚠ But **do not infer old data from the 0.23/0.26 source code ([inference])**: the content convention of `:resume` carriers changed across versions (the judgement in §8.40 that "0.22/0.23 write only engine control text" does not hold for those two old rows of 10-08/10-15). **The criterion is this SQL of this handbook.**

### 7.3 Repair the data (delete the stale assistant turn; `append_seq` untouched, zero rows added or removed, zero DDL, idempotent)

The rule (conservative, hands off mixed cases): **delete only** the whole message where `role=assistant` and **all** of its `tool_use` are already settled in another round.
If one assistant message contains both stale and non-stale `tool_use`, this rule **does not delete it**, leaving it for a human (neither of the two cases on this machine was mixed).

Compute first, write second (run it locally, using the engine's own validator as the before/after criterion; `<repo>` = the repository root, `npm ci` must already have run):

```js
// node ./repair.mjs  —— reads the exported rows, recomputes messages by the rule above, and judges before/after with the engine's validateMessages
// prerequisite: the psql export (record as ::text, -A -t does not escape; COPY does escape, do not use it)
//   psql -At -F $'\x1f' -c "SELECT transcript_key, round::text, dedup_key, append_seq::text, record::text
//                            FROM transcript_rounds WHERE transcript_key='<sid>' ORDER BY round, append_seq"
const { validateMessages } = await import('erix-agent/src/messages/rounds.js');   // the deep path is not on the exports surface ⇒ import it by absolute path
const { foldLedgerRecords } = await import('<repo>/runner/lib/transcript-fold.js');
const usesOf    = (m) => (Array.isArray(m?.content) ? m.content : []).filter((b) => b?.type === 'tool_use').map((b) => b.id);
const resultsOf = (m) => (Array.isArray(m?.content) ? m.content : []).filter((b) => b?.type === 'tool_result').map((b) => b.tool_use_id);
// settledByRound: Map<round, Set<id>>; settledAnywhere: the union of all result ids
// per row: if (!/:resume$/.test(dedup_key)) skip;
//   keep = messages.filter(m => !(m.role === 'assistant' && usesOf(m).length
//            && usesOf(m).every((id) => settledAnywhere.has(id) && !settledByRound.get(round).has(id))))
// before-judgement: validateMessages(foldLedgerRecords(the original records).flatMap(r => r.messages ?? []))  ⇒ should FAIL (the wording is verbatim identical to the UI)
// after-judgement: the same call, with the records about to be written                                        ⇒ must PASS, otherwise do not write to the database
```

Write to the database (backup + idempotent; `record <> 新值`, i.e. record differs from the new value, is the idempotence guard, the second pass gives `UPDATE 0`):

```sql
BEGIN;
CREATE TABLE IF NOT EXISTS transcript_rounds_shape4_bak_YYYYMMDD (
  id uuid PRIMARY KEY, transcript_key text, round int, dedup_key text, append_seq bigint,
  record_before jsonb, record_after jsonb);
INSERT INTO transcript_rounds_shape4_bak_YYYYMMDD
  SELECT id, transcript_key, round, dedup_key, append_seq, record, '<新 record>::jsonb'
    FROM transcript_rounds WHERE transcript_key='<sid>' AND dedup_key='<那条 :resume 行>'
     AND NOT EXISTS (SELECT 1 FROM transcript_rounds_shape4_bak_YYYYMMDD b WHERE b.dedup_key = transcript_rounds.dedup_key);
UPDATE transcript_rounds SET record = '<新 record>::jsonb'
  WHERE transcript_key='<sid>' AND dedup_key='<那条 :resume 行>' AND record <> '<新 record>::jsonb';
COMMIT;
```

⚠ **`UPDATE 0` has two possible causes**: genuine idempotence, or **the WHERE clause matched nothing at all** (this site's first write to the database was exactly that —— a field name mistyped in the script,
`dedup_key = 'undefined'`, both passes reported `UPDATE 0`, which looks like an idempotence proof but is really a no-op). ⇒ **the first run must show `UPDATE 1`**,
and cross-check once in both directions between the `INSERT` row count and the backup table's `jsonb_array_length(record_before/after)`.

### 7.4 The day's forensics and re-verification (every step was run by hand)

| Step | Result |
|---|---|
| the §1 chained `partOf` inspection | **0 rows** (this machine has none of that kind) |
| the §5.1 `:input:` queue-jump inspection | 2 rows (`ec8a77b3…` round 6/7) —— but both runs behaved, see "the code already catches it" below |
| §6.1 a single record > 1 MiB | **0 rows** |
| the §7.1 inspection of this kind (before the criterion was fixed) | judged per **record** = 9 sessions / dozens of rows (false positives, see the top of §7) |
| the §7.1 inspection of this kind (judged per **round**) | 6 rows / 2 sessions (`1ead0b1a…` r25, `3dcab38b…` r56) —— all inside `:resume` carriers |
| the engine validator, before and after | `1ead0b1a`: FAIL `index 36` → delete 1 → **PASS**; `3dcab38b`: FAIL `index 73` → delete 5 → **PASS** |
| written to the database | `INSERT 0 1 / UPDATE 1` ×2; the backup table went 3→2 and 7→2 messages; replaying the second pass gave `UPDATE 0` ×2 |
| §7.1 re-run | **0 rows** |
| revived on the real machine | one message sent in each of the two sessions ⇒ `finished / judge_done` (`1ead0b1a…` is the specimen that had bricked 4 times in a row since 10-23) |
| rollback | `UPDATE transcript_rounds SET record = b.record_before FROM transcript_rounds_shape4_bak_20261027 b WHERE b.dedup_key = transcript_rounds.dedup_key` (not used in this run) |

> **Current state (2026-11-13, issue #503 / migration `0032`) —— only the current state is added here, the process narrative above is not changed by a single character**:
> the backup fixture of this section, `transcript_rounds_shape4_bak_20261027`, **has been dropped by `deploy/migrations/0032-drop-retired-tables.sql`**
> (the `llm_providers_retired` / `llm_models_retired` left behind by the 0010 rename were dropped in the same batch). ⇒ that **rollback SQL above now hits `42P01` straight away on a database where 0032 has been applied**:
> to roll back you must first bring the table back —— take that **pre-drop `pg_dump`** as the migration's header comment requires (filed in each deployment's deployment record) and `psql -1 -f` it back in, then run it.
> Two incidental facts: this table is **not in any migration file** (it was created by hand), so **a brand-new database never had it** (⇒ that `DROP TABLE` in `0032` must carry `IF EXISTS`);
> and the actual data-repair conclusion does not depend on it (the §7.1 re-run gave 0 rows + the real-machine revival already holds) —— not finding the table ≠ it was never repaired.

### 7.5 The boundary between "the code already catches it" and "the data must be repaired" (do not repair too much, and not too little)

- **The §5 `:input:` queue-jump: there is code catching it now, and an inspection count > 0 does not mean the session is broken**. On 2026-10-27, run live on v0.1.43:
  "start `sleep 120` → press stop → send another one", the new session left 1 queue-jump row behind (the whole-database count went 2→3), and the second message was
  `finished / judge_done` (before the fix this very action bricked the session permanently, #351). ⇒ after #351 the §5.2 data repair is a **fallback / clean-up**,
  not a hard precondition of "act whenever the count is not 0".
- **This kind (§7) is not caught by code**: the fold can only rejoin split rows, it **cannot fabricate** the missing `tool_result`. Either delete the stale turn per §7.3,
  or (not recommended) append a synthetic `tool_result` for it —— the latter writes "unknown" as "there is a result", which is the opposite of the #283/#282 rule
  "do not disguise the unknown as the known".
- **The other kind, "the result never landed in the ledger"**: when the second `EXISTS` of this kind's criterion is false (no round has the result), what happened is "the result row was not written on stop,
  and resume never appended it either" —— first confirm that it is not §7 (running the criterion once tells them apart), then discuss how to repair (deleting that turn holds equally well, but be aware that
  what gets deleted is the record of the **only** tool call).
