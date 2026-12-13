# Idle DB load: the measurement method and the current measured baseline (#506 / #520)

> **Language:** English · [简体中文](db-idle-load.zh.md)

> **This page answers exactly two questions**: ① how to **measure** "who is actually hitting the database while the platform
> idles"; ② what the numbers measured right now are. The acceptance-criteria wording lives in GitHub issues #506 / #520; this page does not repeat it.

## 1. The measurement method (reproducible, read-only)

```bash
# psql lives inside the DB container and is not installed on the host: you can only go into the container (shared dev stack, read-only throughout, never restart or recreate any container)
docker exec station-db psql -U station -d station -At -F'|' -c \
  'SELECT COALESCE(SUM(xact_commit),0), COALESCE(SUM(xact_rollback),0) FROM pg_stat_database'
```

- **Which field to read**: `pg_stat_database.xact_commit` (summed over all databases). It is a **counter**, so you must take
  **the difference of two samples ÷ the window in seconds** and cannot read the absolute value directly (it accumulates since postmaster start, and the last restart point is unknown).
- **Window length**: 30s and up. In windows under 10s the `xact_commit` difference is only about a hundred, and jitter can flip the conclusion.
- **Preconditions**: no browser, no run in progress. ⚠ But `station-db` is the **shared dev database** — the FDE containers
  that were attached to the stack at the time kept sending internal API heartbeats and long-polling claim, and that part
  **is not counted as noise and cannot be stopped either** (stopping = restarting a container = affecting other sessions), so every reading in this page is "**platform idle**", not "the database is completely spinning empty".
- **Also read the per-table scans**: `seq_scan` / `idx_scan` / `n_tup_ins+upd+del` from `pg_stat_user_tables`, again as differences.
  Transaction counts alone lie: one `UPDATE ... FROM users JOIN fde_networks` is 1 transaction and 3 table scans.

### 1.1 Approaches that were tried and are **unusable** (do not run them again)

| Approach | Result |
|---|---|
| `pg_stat_activity` client-side polling samples | 100 samples / 20s caught only **2** in-flight statements |
| **server-side** sampling with `pg_stat_get_activity` / `pg_stat_activity` inside a `DO` block (4ms × 7500 rounds; 0.5ms × 40000 rounds) | **0 hits**. These statements are shorter than a millisecond, so sampling never catches them ⇒ to attribute by statement text you can only install `pg_stat_statements` (needs changing `shared_preload_libraries` = restart the DB, not allowed in this ticket) |

So **attribution = "statements per tick (counted with a fake pool in a unit test)" × "ticks/second (the cadence measured live)", cross-validated
against the per-table scan deltas**; it does not come from catching statements. The two sampling readings above were measured live on 2026-11-16.

## 2. Current measured baseline (before the #520 change, 2026-11-16 01:19–01:40, real dev database)

Three independent windows with the same method:

| Window | `xact_commit` rate |
|---|---|
| 30.29s | **11.23 /s** |
| 30.29s | **12.02 /s** |
| 32.28s | **11.74 /s** |

Compared with the post-#506 reading in the issue, 13.2 /s (2026-11-15 00:2x) — **same order of magnitude, so this ticket takes ~12 /s as its starting point**.

The three above are all 30s windows. A **long window of 300.28s** was added afterwards (02:40–02:45, idle): **11.34 transactions/second**,
exactly consistent with the three short windows ⇒ the baseline this ticket uses is not an accidental window. **But note**: the `station-portal`
container was running **old code**, so that 11.34 is a "**before this ticket**" number and **not** the reading after this ticket's change (passing it off as the after-reading would be a lie).

Per-table deltas over a 30s window (same window, `seq`/`idx` = number of seq_scan / idx_scan, `writes` = ins+upd+del rate):

| Table | seq | idx | writes/s | Attribution (§3) |
|---|---|---|---|---|
| `containers` | **107** | 0 | **1.32** | provisioner (reconcile issues two unconditional UPDATEs per FDE) |
| `users` | 34 | **99** | 0 | provisioner `readFdeDesired` + agentd heartbeat |
| `fde_networks` | 45 | 18 | 0 | provisioner (re-read inside the lock + desired-state JOIN) |
| `fde_llm_bindings` | 11 | 3 | 0 | agentd heartbeat (`getFdeLlmHeartbeatModels`) |
| `materialize_revisions` / `materialize_outbox` | 15 / 30 | 60 / 33 | 0 | materializer (already backed off in #506, 2s ceiling) |
| `route_outbox` / `route_revisions` | 0 / 15 | 63 / 0 | 0 | routes (already backed off in #506, 2s ceiling) |
| `run_queue` / `runs` | 0 | 44 / 54 | 0 | agentd long-polling claim (the reaper only accounts for 2/tick·15s, see §3) |
| `chat_sessions` | 0 | **26** | 0 | **not one of these 7 loops** (§4) |
| `port_observations` | 20 | 0 | 0 | the wholesale listeners replacement of the agentd heartbeat |
| `fde_onboarding` / `fde_offboarding` | 6 / 6 | 12 / 0 | 0 | the idle claims of the two queue loops |

## 3. Attribution: statements per tick × tick frequency (not an estimate — the statement counts were counted)

"How many statements per tick" was counted by running the real functions once with a **fake pool** (`runRoutesOnce` / `reconcileOnce` / `reapExpiredRuns` …),
and the tick frequency is a code constant; multiply the two and compare the order of magnitude with the table-scan deltas in §2:

| Loop | statements/tick (when idle, [measured]) | tick frequency before | before ≈ statements/s | **after this ticket** | after ≈ statements/s |
|---|---|---|---|---|---|
| provisioner | **32** (steady state with 6 FDEs; with 1 FDE it is 7 ⇒ 5 statements per FDE + two `readFdeDesired` per tick) | 1/5s | **6.4** | idle backoff to 15s | **2.1** |
| onboarding | **3** (`BEGIN` + `SELECT … FOR UPDATE SKIP LOCKED` + `COMMIT`) | 1/5s | 0.6 | idle backoff to 30s | 0.1 |
| offboarding | **3** (same as above, plus a workspace sweep once per hour) | 1/5s | 0.6 | idle backoff to 30s | 0.1 |
| reaper | **1** (`SELECT … FROM run_queue JOIN runs WHERE lease expired`; with 0 expired leases it is still 1 statement) | 1/15s | 0.07 | **does not back off** (timed semantics) | 0.07 |
| drift monitor | reads one desired state + three files on disk | 1/60s | ≪0.1 | **does not back off** (timed semantics) | same as the left |
| routes (#506) | **4** | 1/2s | 2.0 | untouched by this ticket | 2.0 |
| materializer (#506) | **4** | 1/2s | 2.0 | untouched by this ticket | 2.0 |

**Conclusion 1 (this ticket's share)**: the three backed-off loops go from 7.6 → 2.3 statements/second in total, saving about **5 statements/second**,
which matches the [measured] shares of the three tables `containers` / `users` / `fde_networks` (the cross-validation holds).

**Conclusion 2 (criterion 1's <3/s is unreachable in this ticket, and that is not an omission)**: the two #506 outbox loops, which this ticket
neither touched nor may touch, have an idle floor of **2s × 4 statements × 2 loops = 4 statements/second** — already above 3/s on their own;
then the HTTP-side share from §4 is added on top. To really get below 3/s you must **raise
`ROUTE_IDLE_BACKOFF_MAX_MS` / `MATERIALIZE_IDLE_BACKOFF_MAX_MS` (default 2000)** or make the outbox event-driven (`LISTEN/NOTIFY`) — that is a change of #506's criteria, needs a separate decision, and should not be slipped in as a side effect of #520.

## 4. Attribution of the `chat_sessions` 0.9/s (the ticket asked to check this live)

**Conclusion: it is not any of the 7 loops started by `cli.js`.** The exclusion works by naming the **idle-path SQL of all 7 loops, statement by statement**:

| Loop | statements actually run by one idle tick | does it touch `chat_sessions`? |
|---|---|---|
| provisioner | `readFdeDesired` (`users`/`fde_networks`/`containers`) + the re-read of `fde_networks` inside the lock per FDE + two `containers` UPDATE | ❌ (the only `chat_sessions` in this module appears inside the two transactions of `deprovisionFde`, not on the reconcile path) |
| onboarding / offboarding | the claim SELECT + UPDATE of `fde_onboarding` / `fde_offboarding` | ❌ (that `UPDATE runs … FROM chat_sessions` in `offboarding.js` sits in the `disable-user` step and only runs when an account is **actually being offboarded**) |
| reaper | `run_queue JOIN runs` (§3 [measured]: 1 statement) | ❌ (only the synthesised `run_end` touches sessions, and that needs an expired lease) |
| routes / materializer | the claim of `*_outbox` + `*_revisions` | ❌ |
| drift monitor | `readRouteDesiredState` + three files | ❌ |

The only remaining candidates are on the **internal/HTTP side**; the two that match the cadence are:

1. **agentd long-polling `claim`** (`holdMs = 30000` in `runner/agentd.js`): `claimRun` runs `tryClaim` once before and once after the wait,
   and that candidate statement's `FROM run_queue q2 JOIN runs r JOIN chat_sessions s WHERE s.user_id = $3` is exactly the idx scan on
   `chat_sessions` — every FDE container attached to the stack contributes 2 times / 30s, which also explains
   `run_queue` 44 and `runs` 54 (the reaper itself has only 1 statement per tick).
2. **the agentd heartbeat** (`ERIX_HEARTBEAT_MS` default 15000): every heartbeat is 1 `containers` UPDATE +
   `getFdeLlmHeartbeatModels` (`fde_llm_bindings`) + the wholesale listeners replacement (`port_observations`
   `SELECT`+`DELETE`). This lines up with the [measured] `fde_llm_bindings` 0.46/s and `port_observations` 0.66/s.

**The step that was not done**: splitting "0.86/s" exactly between 1 and 2. This machine has no usable statement-level counting (§1.1),
neither the Traefik access log nor the portal request log is enabled, so no decisive reading is available — **this cell is delivered as "not split precisely"**,
but the statement "it is not those 7 loops" was obtained by **statement-by-statement SQL exclusion**, not by guessing.
→ If this has to be closed later: install `pg_stat_statements` in a scratch database (or give the claim candidate statement an `application_name` prefix),
then re-measure with the method in §1.

## 5. The re-measurement procedure after deployment (criterion 1 is judged with it)

```bash
# 1) Deploy the image that carries #520 (do not judge directly on the shared dev stack: the portal there runs old code)
# 2) Let it idle for ≥ 90s (so the three loops climb to their backoff ceilings: the longest of 30s/30s/15s)
# 3) Run the SQL from §1 over a 30s window
# 4) For a comparison (old fixed cadence vs backoff): read §6 first — a knob that is not registered in compose cannot be set
```

The expected values agree with this ticket's arithmetic, **do not expect <3/s**:

| Metric | after #506 (the baseline in this page) | expected after the #520 deployment | criterion 1's <3/s |
|---|---|---|---|
| `containers` seq scans | 3.5/s | **≈ 0.2/s** (one tick per 15s × 14 per tick ⇒ the cost per tick is unchanged, there are simply fewer ticks) | — |
| `fde_onboarding` / `fde_offboarding` scans | 0.59 / 0.20/s | **≈ 0.10 / 0.10/s** | — |
| `xact_commit` | 11.2–12.0/s | **≈ 6–7/s** | **not met** (the floor is in §3 Conclusion 2) |

## 6. The three knobs only take effect "once registered" (rework from the PR #552 audit LOW-1 / LOW-2)

The `environment` of `station-portal` in `deploy/docker-compose.yml` is **an explicit list with no `env_file`** (the comment on
`FILE_UPLOAD_MAX_BYTES` in that very file spells out this behaviour). ⇒ Any new knob that is not written into that list is **completely
ineffective when ops write it in `deploy/.env`, and it never complains either** (the symptom looks like "configuring it does nothing" / "ops cannot configure it").
The three #520 knobs missed this shape at first (LOW-1); they are now registered:

| Knob | code default | compose interpolation default | effective surface |
|---|---|---|---|
| `ONBOARDING_IDLE_BACKOFF_MAX_MS` | 30000 | `${ONBOARDING_IDLE_BACKOFF_MAX_MS:-30000}` | configurable up to the shared ceiling `MAX_BACKOFF_MS_SAFE=60000` |
| `OFFBOARDING_IDLE_BACKOFF_MAX_MS` | 30000 | `${OFFBOARDING_IDLE_BACKOFF_MAX_MS:-30000}` | same as above |
| `PROVISIONER_IDLE_BACKOFF_MAX_MS` | **15000 (hard ceiling)** | `${PROVISIONER_IDLE_BACKOFF_MAX_MS:-15000}` | writing >15000 ⇒ **clamped to 15000** + a warn naming the knob (LOW-2) |

The three-leg consistency (compose interpolation default == the code default constant == **the ceiling the loop really applies**) is pinned
machine-side by `portal/test/deploy-env-idle-backoff.test.js` (precedents: #472 / #270 / #450). Value rules: only strict positive integers are accepted,
`1e4` / `10000abc` / negative ⇒ warn and fall back to the default (never adopted silently). **The escape hatch**: set all three knobs to `5000` ⇒
back to the fixed 5s cadence from before #520 (now that can actually be configured).

⚠ **Known leftovers of the same disease (#520 did not touch them, across tickets)**: the #506 knobs
`ROUTE_IDLE_BACKOFF_MAX_MS` / `ROUTE_ORPHAN_RECOVERY_INTERVAL_MS` /
`MATERIALIZE_IDLE_BACKOFF_MAX_MS` / `MATERIALIZE_ORPHAN_RECOVERY_INTERVAL_MS` are **still not** in the compose file's
`station-portal.environment` (four `grep -c` checks all return 0) ⇒ on any standard deployment they are equally air.
The fix has the same shape as this section: four interpolation lines + adding them to the same three-leg criterion.

## 7. offboarding's 1h workspace sweep: the threshold is unchanged, **the cadence can be late** (the accurate wording for LOW-3)

It is not an independent timer but a time gate **checked once per tick inside the offboarding loop** (`now() - lastSweepAt >= SWEEP_INTERVAL_MS`).
So after #520 backed the idle tick off to 30s, only one of the three claims below is right:

| Claim | Right? |
|---|---|
| "the 1h threshold changed" | ❌ the threshold did not change by a single byte (`SWEEP_INTERVAL_MS = 60 * 60 * 1000`) |
| "it will be starved by the idle backoff" | ❌ the gate is decoupled from "is there any work"; switching it to "sweep only when there is work" is what would starve it (a platform that has finished processing everything would never sweep) |
| "it does not affect the schedule at all" | ❌ the check frequency is the ceiling of its cadence ⇒ typically late by ~max/2 (default ≈ 15s), **worst case late by one whole idle tick ≤ max (default 30s)** |

At 1h granularity that is noise; but a setting like `OFFBOARDING_IDLE_BACKOFF_MAX_MS=3600000` would drag the sweep to a worst-case lateness of 1h,
which is already using a knob to change business semantics. Criterion: test case C1 (fake clock; the wall clock is not the criterion —— #531).
When re-measuring and you have to pin down "did the sweep run on time", look straight at the timestamp of the sweep line in the portal log, do not infer it from a 30s window.
