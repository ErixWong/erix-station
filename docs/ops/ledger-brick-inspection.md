# Ledger brick-up: inspection criteria and the order to repair it

> **Language:** English · [简体中文](ledger-brick-inspection.zh.md)

Who this is for: whoever has to answer "this conversation is stuck — is the ledger shape broken, and may I touch it?".
This page is a **living document**: it carries the **method and the criteria** only — versions, image digests, byte counts
and every per-day verdict stay in the dated snapshot [`transcript-ledger-inspection.md`](transcript-ledger-inspection.md)
(Chinese), which is evidence of the days it was written, **not current truth**. Read the engine pin live
(`package.json` / `runner/package.json`) instead of trusting any number quoted below.

Three mistakes repeat across all the shapes, so they are the real content of this page: **don't read through a second implementation, don't measure the wrong unit, don't use the UI as evidence.**

## 1. The shapes and how to recognise them

| Shape | Where it bites | Recognition criterion | Expected value |
|---|---|---|---|
| Chained `partOf` | read side: what `store.load()` hands the engine fails `validate_messages` ⇒ `invalid_messages`, and every resume fails | a row whose `partOf` target **also** carries `partOf`. The write side stamps `partOf` with "the row I just wrote", so the several `tool_result` shards of one logical message form a chain instead of all pointing at the head row | the read-only query returns **0 rows** |
| `:input:` row insertion | read side, same symptom, and **invisible** to the chained-`partOf` query | an `…:input:…` row **overtaken inside its own round**: another row of the same `transcript_key` + `round` that carries `record->>'seq'` has a higher `append_seq`. The host pre-writes the user row at send time (that pre-write is #162) while that round's `tool_result` is only persisted at the next resume, so the ordering key inverts within the round | **0 rows** |
| Write-side oversized round record | the **write** itself: the run ends `persistence_failed`, and the portal reports the round body over the **1 MiB** cap (#371 / #375 / erix-agent #460) | measure the `record` in **bytes** with `octet_length()` — never `length()`, which counts **characters**; CJK costs 3 bytes per character, so `length()` under-reports by roughly a fifth and says "still has room" after the byte cap is already crossed. The resulting `400` is not in the runner's retry set, so it terminates without a single retry | the largest folded `record` per session stays under the cap |

- The two read-side predicates are **one set: always run both** — they are two shapes of one consequence, and clearing
  one lets the other surface at the next resume (the snapshot records a session that ran one round fine and bricked
  again minutes later on the second shape). Repairing a row is **not** "this session is clean"; clean means both
  return 0.
- Neither read-side predicate detects the write-side shape: both can return 0 while the session is still broken — that
  one is judged by **size**, out of band.
- A fourth shape exists (a `:resume` carrier replaying a `tool_use` already settled in another round); it is found by matching event rows against ledger rows and has its own inspection query.

Details and the day's evidence: [`transcript-ledger-inspection.md`](transcript-ledger-inspection.md) §0, §1.1, §5, §5.1, §6, §7.1 (Chinese).

## 2. Running the inspection (read-only)

- **Chains**: select rows where `record->>'partOf'` is present **and** the row addressed by that value also has
  `record->>'partOf'`; expect **0 rows**. A non-zero count is a statement about shape, not about health: once the fold
  is wired into the engine-facing `store.load()`, chained rows are tolerated at read time.
- **Overtaken `:input:` rows**: the predicate of §5.1 of the snapshot — same `transcript_key` and `round`, a row where
  `record ? 'seq'` holds at a higher `append_seq`; expect **0 rows**.
- **Oversized records**: per session, list `round`, `octet_length(record::text)` and the folded-payload byte length for
  the `folded` rows ordered by `round` (the contract cap is `1 MiB`, **measured in bytes, not characters** — hence `octet_length`), then run the fleet-wide variant ordering sessions
  by `max(octet_length(record::text))` — who hits the cap next. A session whose biggest folded record is already past
  `800 KB` is the next candidate.
- **Then locate**: which sessions and which rounds (`round` + `append_seq`), and read the per-round shape check to see
  what a healthy aggregated message looks like — that is also what a post-repair spot check compares against.
- **Never substitute the UI for these queries**: the station projects the ledger and unfolds chains on its own, so a
  normal-looking page is exactly what a bricked ledger looks like from outside.

Details and the day's evidence: [`transcript-ledger-inspection.md`](transcript-ledger-inspection.md) §1.1, §1.2, §1.3, §6.1 (Chinese).

## 3. Repairing data: the order, which is fixed

Before touching the ledger — the three prerequisites of §2.0, in that order:

1. **Back up** into a dedicated backup table holding the id plus exactly the columns about to change (`dedup_key` /
   `append_seq` / the whole `record`), created `IF NOT EXISTS` and filled under a `NOT EXISTS … WHERE b.id = t.id` guard:
   that guard is what stops a rerun from overwriting the first backup, hence what keeps rollback alive.
2. **Rehearse on a throwaway copy**: `pg_dump` → restore into a scratch database → run the repair there → run the same
   verification there. Do not touch the real one until the rehearsal is green; `pg_dump` serialises, which is also how
   the "no writes while inspecting" rule is actually met — not by hoping the window stays quiet.
3. **Read the diff first**: the rehearsal must print how many rows it would change **and** the real before/after values
   (each chained shard, the `partOf` it holds now, the chain head it should hold, and that head's `dedup_key` +
   `append_seq`, so they can be cross-checked against the rows located in §2). "The script ran" is not a result.

Then the four steps, each with its own job:

- **Rehearse (read-only)** — compute the target, change nothing: walk the chain with `WITH RECURSIVE … UNBOUNDABLE`
  following `partOf` hop by hop (a one-hop join is not enough) and list the rows with their target values.
- **Repair (replayable, idempotent)** — change only what the shape requires: rewrite `record.partOf` of the chained
  rows **in place** to the chain head's `dedupKey`, or, for the insertion shape, move only the ordering key with
  `append_seq = nextval('transcript_rounds_append_seq_seq')`. No added rows, no deletes, no DDL. The predicate that
  finds the rows doubles as the idempotency guard, so the second run must report `UPDATE 0`.
- **Re-verify** — rerun the inspection predicates (expect 0 rows), rerun the repair statement (expect `UPDATE 0`, which
  is its own proof of idempotency), spot-check a repaired round against the healthy shape, and only then send a real
  message in that session and confirm the run completes. Repairing data does **not** replay the failed runs: the user
  has to send again, and each failed send leaves an unanswered `:input:` row that the next resume hands to the model.
- **Rollback** — overwrite the whole `record` from the backup table; for an ordering-key repair there is a narrower
  variant that restores only `append_seq`. Drop the backup table only after re-verification passes.

Details and the day's evidence: [`transcript-ledger-inspection.md`](transcript-ledger-inspection.md) §2.0, §2.1, §2.2, §2.3, §2.4, §5.2 (Chinese).

## 4. Don'ts

- **No writes while inspecting**: the write side keeps producing chains, so counts taken across a write window are
  meaningless — inspection is read-only by definition.
- **No new migration, no schema change**: the repair is **zero DDL**; a migration for a data shape hides it from the
  next person who has to decide whether the ledger is still chained.
- **Do not rewrite the whole `record` or tidy the JSON, and do not merge shard rows into one row or delete rows**:
  that breaks the `dedup_key` idempotency key and the `append_seq` ordering at the same time.
- **Do not hand the `:input:` row a made-up middle `append_seq`** to make the order look right — `append_seq` comes
  from `nextval`, and a hand-filled value collides with existing rows.
- **Do not treat "the page renders fine" as evidence**, and do not conclude after a single predicate returned 0.

Details and the day's evidence: [`transcript-ledger-inspection.md`](transcript-ledger-inspection.md) §3, §5.2 (Chinese).

## 5. Where the responsibility sits

| Concern | Owner |
|---|---|
| Who writes the shape (why chains appear at all) | upstream engine, erix-agent's write side (`src/loop/orchestrator.js`) |
| Reading the shape back (the one-hop fold) | upstream engine (`foldMessageRows`), tracked as erix-agent #415 |
| The station's conversation projection | erix-station `portal/src/transcript-fold.js` (`planFold`) — a stopgap to delete once upstream lands, kept only while the ledger still holds chains (#341) |
| The engine's own resume path | erix-station `runner/lib/store.js` (`load`), reusing that unfolding, so rows already in the ledger self-heal on read (#351) |
| The ledger rows themselves | operations: the inspection and the repair above; no code change is required for existing rows |

Details and the day's evidence: [`transcript-ledger-inspection.md`](transcript-ledger-inspection.md) §4 (Chinese).

## 6. One forensics technique worth reusing

Take the **real** rows of one bricked session in production read order (`round`, `append_seq`) and feed them into the engine's own `foldLedgerMessages` + `validateMessages`: the failure then reproduces offline as the same error the surface shows. Feed the **same** batch through the upstream read-side fold (`foldMessageRows`) as the control — if that passes, the ledger itself is fine and the fault is the host-side read path, which is what licenses "repair here, don't wait for upstream". After repairing, run the harness over every session in the scratch copy: a per-session 0-failure sweep is the re-verification, not a screenshot.

Details and the day's evidence: [`transcript-ledger-inspection.md`](transcript-ledger-inspection.md) §5.3 (Chinese).
