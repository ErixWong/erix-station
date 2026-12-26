# coach —— progress coach (urging an idle session)

> **Language:** English · [简体中文](coach.zh.md)

> **Status**: design draft v2 (went through one independent review, the 10 required fixes applied). Implementation is underway: the coach loop (`portal/src/coach-loop.js` — `runCoachForSession` / `startCoachLoop`) and the judge (`portal/src/coach-judge.js`) are in place; the remaining slices are in §14, acceptance criteria in §13.
> **Positioning**: **a built-in feature**. Not a macro (the 5th kind of `macro-kinds`), and not an "extension / script" either (this repo has none and will not introduce a third kind of mechanism).
> Why it is built-in ⇒ §1; its mapping onto pi's `coach` extension ⇒ §2.

---

## 0. In one sentence

The session has come to a halt (no active run, no queued message), and nobody has touched it for longer than the configured duration —— the platform asks **an independent verdict** to take a look at "what is still missing",
If the verdict still finds concrete unfinished items, it posts the next concrete action straight back into the session so it keeps working; if the verdict is done / stuck / still nagging 6 times in a row ⇒ **it switches itself off** and states the reason on the panel.

**It is not "a periodic nag"**: whether to nag is decided by the independent verdict, not by the main agent's self-report (that whole self-attestation scheme has already been paid for over on the pi side, see the end of §2).

---

## 1. Why it is a built-in feature (and not a macro / an extension)

The macro catalog is **configuration-shaped**: the trigger condition comes from an **enumerated `state`** of the event table (`03` §14), the actions come from the 12 actions (`03` §15),
parameters can only be data (§15.2), and there are **zero branches** (§4.1). coach satisfies none of the three:

| The criterion (the four questions of §1.1) | coach |
|---|---|
| Is the trigger condition an enumerable `state` in the event table | **No**: it is of the kind "time since the last halt ≥ the effective interval" —— a **continuous quantity + a backoff state machine**, which the event table neither has nor should have |
| Are the actions a combination of the 12 actions, with **zero branches** | Partly (posting a message / notifying), but "first ask the verdict, then decide what to post according to the verdict" is **a branch** |
| Can the parameters only be data, **containing no behavior** | **No**: the backoff multiplier, the verdict prompt, the model the verdict runs on —— none of them are data |
| Are dedicated state and dedicated controls unneeded | **Needed**: the countdown to the next check, the last verdict + one line of advice, the reason for the auto-shutoff, the interval dropdown, `现在检查一次` — "Check now", the i18n key coach.panel.checkNow at portal/frontend/src/i18n/locales/zh-CN.ts:2484 / en.ts:2506 |

The last two questions answer no and the first question answers no too ⇒ **built-in**.

**The three rejected shapes** (all of them were tried, with a reason per item, so this is not reopened later):

| Shape | Reason for rejection |
|---|---|
| A 5th macro kind | Would have to touch three places in `portal/shared/macro-kinds.js` (`KINDS:17` / `KIND_SCOPE:28` / `KIND_SCHEMA:54`) + an evaluation branch + a dispatch branch + an anti-drift test + the admin-console display; and templates can only be created by admins (the route is registered at `portal/src/http.js:1970-1983`, the business logic is `adminCreateTemplate` at `portal/src/macro-routes.js:277`), so the user-side switch would have to be worked around via "auto-create a template + create a subscription" —— dressing **code** up as **configuration** |
| A general extension surface (an event bus + a manifest + a registry) | **Building a general layer for one payload.** The bill is already recorded in-repo: `event-platform/01-decision-and-feasibility.md` §6.6 item 1 "one payload = no evidence of 'general'", and the same-shaped mistake is D8 (pre-paying worktree complexity, then tearing the whole block down). When a second same-shaped need really shows up, **copy the skeleton, do not extract the skeleton** |
| A slash command (pi's shape) | This site has no command surface; and "having to use a command just to see the state" is exactly the disease being fixed (§10) |

> **The exit for "flexibility" is not at the platform layer**: to customise the logic, take macro A3 (start a run to execute an arbitrary task) and write the logic in the task text / a repo skill / the prompt;
> any deeper than that is the "user-writable rule language" rejected in `03` §1 (bringing the permission model and unpredictable costs back along with it —— all three at once).

### 1.1 The criterion (already added into `03-macro-model-and-catalog.md` §1.1)

Whether a new requirement should become a **macro** or **a built-in feature**: pass all four questions ⇒ macro; fail any one ⇒ built-in:

1. Is the trigger condition a `state` that is **already enumerated** in the event table? (Note: behind a `state` like `silent` there can be something computed out of a continuous quantity ——
   a continuous threshold itself is not a violation; **the violation is letting the macro itself compute "whether we count as having entered this state now"**)
2. Are the actions a combination of the 12 actions, with **zero branches**?
3. Can the parameters only be data (enumerations / integers / durations / paths / texts), and **contain no behavior** (prompts / models / policies)?
4. Are dedicated state and dedicated controls unneeded?

---

## 2. The correspondence with pi's `coach` extension

pi's coach is **a plugin in the session runtime** (`session_start` starts the timer, `agent_settled` records the time, `pi.sendMessage({triggerTurn})` wakes the session,
`pi-subagents` RPC starts the judge). erix-agent has **no counterpart**: it is a library for a single `runToolLoop`, and the 18 callbacks of `capabilities.hooks`
are all inside the run (`docs/host-consumer-contract.md` §capabilities); after the run returns the engine no longer holds anything ⇒ there is no timer, no session ownership,
no API for "post a single sentence into an idle session". So the 5-piece set of coach is landed in station like this:

| component | pi | station |
|---|---|---|
| the timer | `setInterval` inside the session process | portal's **11th** resident loop (`portal/src/cli.js:154-166` currently has 10 items: materializer / onboarding / offboarding / routes / routes-drift / macro-eval / macro-sweep / provisioner / reaper / system-metrics) |
| the five-condition gate | armed ∧ idle ∧ no queued message ∧ no in-flight subtask ∧ due | one SQL query + a JS gate (§4); **the "in-flight subtask" condition is not ported**: delegation is a nested `runToolLoop` inside the parent run (`runner/worker.js:949-1093`), while the child runs the parent run is still `running` |
| the nudge | `pi.sendMessage({triggerTurn})` | `postMessage` (`portal/src/sessions.js:862`, which comes with a 409 for "only one active run per session", `:911`) |
| the judge | an independent sub-agent (with tools) | **one chat call on the portal side** (§5); a read-only review run inside the container is the fallback, see §5.4 |
| the state | `<cwd>/.pi/coach.json` | the DB table `session_coach` (§3) —— invariant 3: the DB is the truth, the container is expendable |
| the session-liveness lease | register a pi-web liveness lease | not needed (station has no idle-session reclamation) |

**The three disciplines copied verbatim**: ① the judge is not the main agent itself (self-attestation can shut the coach up with a single sentence); ② the protocol line is **parsed mechanically**, with no semantic guessing;
③ the judge holds no power (whether to stop is decided by the host after it reads the verdict).

**The one discipline deliberately not copied**: when the judge fails to come up, pi "degrades into a generic nudge". This site **does not degrade** —— a failed verdict is treated as if this tick never happened (§5.5),
because a blind nudge is pure cost, and pi has to degrade only because it has no other source of evidence.

---

## 3. The state model

The new table `session_coach` (migration `0051-session-coach.sql`). **One row per session, and it is created only when the user turns the switch on for the first time**
(no row ⇒ every read side treats it as "off"). The shape follows `queued_inputs` (`deploy/migrations/0024-queued-inputs.sql:22`).

> **Why "no row" means off**: the existence of a row is only a **storage detail**, the real state is on `enabled` / `disabled_reason` / `judging_at`.
> The opposite (create a row for every session) would incur three costs: ① existing sessions need backfilling and new sessions need a row created (one more write path);
> ② a row that was never opened must have a `disabled_reason`, and you can only invent a new value "never opened", or write `user_off` (which would be a lie);
> ③ the candidate query would scan all sessions and then filter. **"The timer is on but there is no action" has nothing to do with row existence** ——
> that is `enabled=true` and blocked by the gate (`waiting` / `due`, §11), which is a first-class state.
> only if we later want "on by default" (this ticket explicitly does not do it) would the "one row per session" costs come into play.

```sql
CREATE TABLE session_coach (
  session_id       uuid PRIMARY KEY REFERENCES chat_sessions (id) ON DELETE CASCADE,
  enabled          boolean NOT NULL,
  interval_ms      integer NOT NULL DEFAULT 1200000
                   CHECK (interval_ms BETWEEN 300000 AND 14400000),   -- 5 minutes … 4 hours
  nudge_count      integer NOT NULL DEFAULT 0,                      -- consecutive CONTINUE count (both backoff and escalation use it)
  fail_count       integer NOT NULL DEFAULT 0,                      -- consecutive "verdict/delivery failure" count (§5.5)
  ticked_at        timestamptz,                                     -- the scheduling watermark: the last time the loop **evaluated** this session (regardless of the outcome)
  checked_at       timestamptz,                                     -- the verdict watermark: the last **successful verdict**
  nudged_at        timestamptz,                                     -- the last time a nudge was actually posted
  judging_at       timestamptz,                                     -- single-flight lease: currently judging (TTL 5 minutes, §4.4)
  nudged_day       date,                                            -- the daily-cap bucket: `(now() AT TIME ZONE 'Asia/Shanghai')::date`
  nudged_day_count integer NOT NULL DEFAULT 0,                      -- the number of nudges **already posted** for this session that day
  last_verdict     text CHECK (last_verdict IN ('done','continue','blocked','unclassified')),
  last_advice      text,                                            -- the one sentence the verdict gives (≤500 chars)
  last_error       text,                                            -- the one sentence about the failure (visible on the panel, no silencing allowed)
  disabled_reason  text CHECK (disabled_reason IN
                     ('user_off','done','blocked','escalated','user_stop','degraded','archived')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- rows exist only after "having been opened" ⇒ if off there must be a reason; if on there must be none. Both directions are expressible, and the initial state is inexpressible.
  CHECK ((enabled) = (disabled_reason IS NULL))
);
CREATE INDEX session_coach_enabled_idx ON session_coach (enabled) WHERE enabled;
```

Field discipline:

- **`ticked_at` and `checked_at` are two different things**: the former is "the last time the loop looked at it" (**written every tick**, including ticks blocked by the gate),
  the latter is "the last time it really produced a verdict" (written only after a verdict succeeds, `09` §1.1's ordering red line: evaluate successfully first, then advance the watermark).
  **health is judged by `ticked_at`** (`now - ticked_at > 3 × 60s` ⇒ the loop is not running), **not by `checked_at`** ——
  otherwise a session normally waiting 20 minutes would be falsely reported as "the verdict is broken".
- **the interval gate uses `runs.ended_at`, not any coach timestamp**: "how long since it last really stopped" is a fact about the session.
- **the daily cap is recorded by `nudged_day` / `nudged_day_count` themselves**: rather than counting `runs` —— among the runs with `trigger_kind='synthetic'`
  there are macro tasks, review runs, and coach nudges alike, so the ownership cannot be counted; the `macro_runs` ledger only records macros.
  the cross-day reset-to-zero and the increment happen **in a single UPDATE**: `nudged_day_count = CASE WHEN nudged_day = $today THEN nudged_day_count + 1 ELSE 1 END, nudged_day = $today`.
- **`fail_count` is "consecutive failures"**: any successful verdict (including DONE/BLOCKED) resets it to zero.
- it does not go into `chat_sessions`: the baseline is frozen (`deploy/migrations/README.md:7-9`), and this row is **optional state**, not an inherent property of the session.

---

## 4. The loop: what one tick does

In `portal/src/coach.js`, wired up in `portal/src/cli.js` (the same place as `macro-eval`), period **60s** (reuses `EVAL_INTERVAL_MS`, `portal/shared/macro-kinds.js:129`).
On startup it runs one tick right away (right after a process restart is exactly when reconciliation matters most), with an `unref` timer, and `stop()` in shutdown.

### 4.1 The candidate query (one SQL per tick)

```sql
SELECT c.session_id, c.interval_ms, c.nudge_count, c.fail_count, c.nudged_day, c.nudged_day_count,
       c.judging_at, s.user_id, s.cwd, s.title,
       r.id AS last_run_id, r.termination, r.ended_at
  FROM session_coach c
  JOIN chat_sessions s ON s.id = c.session_id
  JOIN users u         ON u.id = s.user_id
  LEFT JOIN LATERAL (
    SELECT id, termination, ended_at FROM runs
     WHERE session_id = c.session_id AND status IN ('finished','failed')
     ORDER BY queued_at DESC LIMIT 1
  ) r ON true
 WHERE c.enabled
   AND s.status = 'active'                                        -- ①
   AND u.status = 'active'                                        -- ②
   AND s.origin = 'human'                                         -- ③
   AND EXISTS (SELECT 1 FROM containers ct                          -- ④
                WHERE ct.user_id = s.user_id AND ct.status <> 'removed' AND ct.revoked_at IS NULL)
   AND NOT EXISTS (SELECT 1 FROM runs ar                            -- ⑤
                    WHERE ar.session_id = c.session_id AND ar.status IN ('queued','running','cancelling'))
   AND NOT EXISTS (SELECT 1 FROM queued_inputs q                    -- ⑥
                    WHERE q.session_id = c.session_id AND q.status IN ('pending','delivering'))
   AND (c.judging_at IS NULL OR c.judging_at < now() - interval '5 minutes')   -- ⑦
   AND r.ended_at IS NOT NULL                                       -- ⑧
```

The time gate (`now - r.ended_at >= effectiveIntervalMs(c)`) is computed in JS, because the backoff depends on `nudge_count` and `fail_count`.

### 4.2 The gate (any one hit ⇒ the session does nothing this tick, but still writes `ticked_at`)

| # | gate | criterion | on hit |
|---|---|---|---|
| ① | session archived | `chat_sessions.status <> 'active'` | **auto-off** (`disabled_reason='archived'`); the archive action itself also closes it in passing (§6) |
| ② | user disabled / leaving | `users.status <> 'active'` | not eligible (offboarding marks the run as `aborted`; do not treat it as "the user pressed stop") |
| ③ | non-human session | `origin <> 'human'` | not eligible (macro sessions / review sessions are handled by their own mechanisms) |
| ④ | container unavailable | no container with `status<>'removed' ∧ revoked_at IS NULL` | skip (otherwise `postMessage` always throws `no_active_container`, a wasted verdict) |
| ⑤ | active run exists | `runs.status ∈ queued/running/cancelling` | skip |
| ⑥ | queued message exists | `queued_inputs.status ∈ pending/delivering` | skip (the user is about to speak) |
| ⑦ | a verdict already in flight | `judging_at` within the 5-minute lease | skip (§4.4) |
| ⑧ | never ran | no terminal run (`ended_at IS NULL`) | skip (no evidence to judge) |
| ⑨ | not yet due | `now - ended_at < effectiveIntervalMs` | skip |
| ⑩ | daily cap | the session has posted ≥ 20 that day **or** that user has posted ≥ 60 that day | skip (**does not turn off**, only pauses until tomorrow) |

**The backoff**: `effectiveIntervalMs = interval_ms × 2^min(nudge_count, 2)`, capped at 4x.
Default 20 minutes ⇒ in practice **20 → 40 → 80 minutes** (capped at 80). When there really is no work / the verdict is a false positive, it will not force an awkward chat every 20 minutes (per pi's measured conclusion).

**Failure backoff** (§5.5): after consecutive failures the next attempt also doubles (`× 2^min(fail_count, 2)`), to avoid "burning a verdict every 60 seconds once the binding is broken".

### 4.3 One tick's processing budget and dedup

- **when the tick itself re-enters, it awaits the same round** (per `macro-eval.js:183`'s `inflight`: `if (inflight) return inflight` ——
  not "drop this tick", but **no concurrency**).
- **one tick processes at most 5 sessions** (`COACH_MAX_PER_TICK`), ordered by `ended_at` ascending (the longest-waiting is judged first), the rest continue on the next tick.
  Reason: the verdict is a real LLM call; when armed sessions pile up, running N of them serially in one tick would blow past the 60s period.
- a single session's verdict failure **does not affect** the other sessions in the same tick (try/catch per session, `last_error` recorded for each)
- **container capacity is 2** (`runner/agentd.js:60`): runs the coach starts contend for slots with other runs in the same container; queueing is a normal outcome, not a failure.
  5 sessions in one tick ≠ starting 5 runs at once: they each queue separately, and the coach only waits for the post to succeed, not for the run to end.
- **single-replica premise** (the same premise as the SSE hub and `macro-eval`): only one process runs per tick. **Under a multi-replica deployment this turns into "two processes each nudging once"**——
  by then you must first add `pg_advisory_xact_lock(hashtext('coach:' || session_id))` (or pass an idempotency key to `postMessage`), otherwise multi-replica is not allowed.
  put the criterion in a code comment, not only in the doc.

### 4.4 The single-flight lease (automatic and manual share one lock)

`judging_at` is a **CAS lease**; both the automatic tick and `POST .../check` **must acquire it first** before invoking the verdict:

```sql
UPDATE session_coach SET judging_at = now()
 WHERE session_id = $1 AND enabled
   AND (judging_at IS NULL OR judging_at < now() - interval '5 minutes')
RETURNING 1;      -- empty ⇒ 409 coach_busy (someone is already judging)
```

If it cannot be acquired, there is no verdict and no post (this also blocks "clicking check-now 5 times in a row"). **The lease is not released automatically**: when the verdict finishes (success or failure), `judging_at = NULL`,
A lease left behind by a process crash expires naturally via the 5-minute TTL. **Before posting, re-check** that `enabled` and `nudge_count` are unchanged (if the user turned the switch off during the verdict ⇒ discard this result, do not post).

---

## 5. The verdict

### 5.1 The evidence bundle (cap 8 KiB, following the precedent of `MAX_BRIEF_BYTES` at `macro-review.js:43`)

| evidence | source | truncation / when unavailable |
|---|---|---|
| session title / cwd | `chat_sessions` | as-is; `cwd` is null ⇒ record "no git evidence" directly |
| the last 3 **user** turns | `fetchUserTextTurns` (`portal/src/session-text.js:124`) | 500 chars each (synthetic turns already excluded after the §7.2 fix) |
| the last assistant body | `fetchRunAssistantText` (`:156`) | 4000 chars |
| the last run's `termination.reason` / `ended_at` | `runs` | as-is |
| git status | `readGitLightSnapshot` (`portal/src/gitlight-snapshot.js`) → `projectGitLightFacts` (`portal/src/gitlight.js`) | light + per-repo dirty/untracked counts + the `partial` flag; the coach turns an unusable snapshot into **`null`** |
| the coach's own history | `session_coach` | posted N times today + the last verdict and advice (so the judge does not give the same line every tick) |

⚠ **The `null` conversion lives in the caller (`portal/src/coach-loop.js#loadEvidence`), not in the reader**: `readGitLightSnapshot` returns a **grey DTO**
(`snapshot_available: false`) when there is **no row**, when the snapshot is **stale** (older than `GIT_LIGHT_FRESH_MS` or a future timestamp), or when the **container is gone**,
and it can **throw** on a database error. `loadEvidence` maps `snapshot_available === false` to **`null`** and catches a read failure into `null` (logging a warning), so
**`null` means "no git evidence", never "clean"**, and a failed read never aborts the whole judgement. When a usable snapshot exists, the DTO's `grey` / `partial` and the
per-repo `no_repo` / `covered_by_outer_repo` are passed through to the judge as-is, and a grey `stale` / `no_snapshot` / `container_unavailable` reads as
"insufficient evidence", not as wrapped up.
**Do not treat "not found" as "clean"**.

The model the judge uses = that FDE's **live binding** (`resolveTitleLlmProvider`, `portal/src/title-llm.js:89`; returns `null` when there is no binding); no separate model is configured.

### 5.2 The prompt contract (the judge's system text is configurable since #1162; the output contract is not externalized, it is still part of this module)

> #1162 splits this into two layers: the judge's **system text** is now configurable —— the "Coach judge prompt" cell in the admin console lands in the single-row table `platform_prompts.coach_judge_prompt`, `''` = follow the built-in default below, the 4000-byte ceiling lives on the write side (not a CHECK), and the judge reads it fresh every tick, falling back to the built-in when unreadable. But the **trailing output contract** (`COACH_VERDICT: DONE|CONTINUE|BLOCKED` + the immediately preceding blank line + the back-to-front mechanical parse, see §5.3) is NOT externalized, it is still part of this module. The half of the original "do not externalize" that still holds is exactly this: once the output contract becomes configurable text, §5.3's mechanical parse loses its fixed target —— an administrator editing one word could send every tick's verdict to `unclassified`, and two ticks in a row would auto-close the coach; putting the judgement wording into the system for the administrator to tune while nailing "how the host reads the verdict" into the code is what each side actually wants.

Key points: you are a verdict machine, you do not do the work; **default to DONE** ("could be better / suggest adding tests / could still be optimized" are not work); a CONTINUE verdict must be able to name the evidence
(which file / which command / which item); the user explicitly asks to stop or to wait for confirmation ⇒ BLOCKED (hand it to a human, do not nag on your own); the output format is a hard contract:

```
<advice body, may be empty, ≤120 chars>
<one blank line>
COACH_VERDICT: DONE|CONTINUE|BLOCKED
```

(write nothing after the last line.)

### 5.3 The parsing (mechanical, zero semantic guessing)

Following pi's `parseJudgeVerdict` (`coach-core.js:132`): scan from the back for the **last** occurrence of the protocol line; that whole line must match strictly exactly;
**the immediately preceding line must be blank** (except line 0); not found ⇒ `null`. The advice body = all content before the blank line (collapse whitespace, truncate to 500 chars).

⚠ Do not reuse the macro review's "first-line verdict" (`VERDICT_LINE_RE` at `macro-review.js:32`): that is **first line**, a Chinese word list, four-tier semantics;
what the coach wants is **last line + three tiers**. The two shapes differ; merging them would create "one regex, two semantics".

### 5.4 Why the judge is on the portal side, not a read-only run inside the container

| | one chat call on the portal side | a read-only review run inside the container (following `macro-dispatcher.js:269`) |
|---|---|---|
| cost | one small call (~2k in / 200 out) | a full run: container round-trip + context assembly + up to N rounds |
| latency | seconds | starts at ten-plus seconds, and takes one slot of the container's capacity (default 2) |
| evidence | the platform collects it itself (§5.1) —— the judge only sees facts, does not run tools itself | the judge can run git / read files itself, evidence is fuller |
| controllability | the evidence bundle is enumerable, unit-testable (inject a fake provider) | the judge's behavior is not enumerable, only verifiable on a real machine |

**Choose the portal side**: the coach ticks every 20 minutes; using a full run to make one verdict puts the cart before the horse; and the benefit "the judge can run tools itself" is only necessary in
`macro-review` (there it judges "whether the change is factual"); what the coach judges is "is there still work". **Keep an injectable `judge()` seam**:
To switch to a review run later, change only the implementation, not the loop or the state machine.

### 5.5 Failure handling (no downgrade, no silencing, a bounded retry)

| failure | disposition |
|---|---|
| no LLM binding (`resolveTitleLlmProvider` returns `null`) | `last_error='no_llm_binding'`, `fail_count++`, do not post; **2 in a row ⇒ auto-off** (`disabled_reason='degraded'`) + notify |
| gateway unreachable / timeout / non-2xx | same as above (`last_error` records the **error code**, not the upstream raw text: it may contain a key echo) |

The judge's gateway address follows the same selection as AI title: `llmGatewayAdminUrl ?? llmGatewayUrl` — inside the portal container only the backend address is reachable (`llmGatewayUrl` is the host loopback address used by host-network Traefik, see `docs/env.md`).
| the judge's output does not fit the protocol (`verdict=null`) | `last_verdict='unclassified'`, `fail_count++`, **do not post** (do not guess CONTINUE and nag blindly); 2 in a row ⇒ off + notify |
| 409 `run_in_progress` on delivery | a normal race (the user just sent one) ⇒ this tick skips silently, **not counted as a failure**, do not post |
| 409 `no_active_container` on delivery / other delivery errors | `fail_count++` + `last_error`; 2 in a row ⇒ off + notify (§4.2 ④ already blocks most of it at the candidate layer) |

**`degraded` is a hard state, not an automatic retry**: a row that has been auto-closed with `disabled_reason='degraded'` is never re-tried on its own —— the candidate query only picks `enabled = true` rows. Existing rows closed because the gateway was unreachable (`last_error='llm_upstream_failed'`, the #1204 defect) are re-opened **once** by migration `0062-coach-rearm-degraded.sql` (it does not touch `no_llm_binding` or other configuration-missing errors, and keeps `last_error` as the historical fact; the same migration also zeroes `fail_count` on `enabled=true` rows whose `last_error='llm_upstream_failed'`, the dangling counter the same defect left behind). Any `degraded` row produced after that is re-opened by the user in the UI: `PUT /api/sessions/:id/coach {enabled:true}` clears `disabled_reason` and resets `nudge_count` to zero.

**Failure must also back off** (§4.2): `fail_count` doubles the next attempt's interval (capped at 4×), so "a broken binding" does not turn into burning a verdict every 60 seconds.

---

## 5.6 Order: **verdict first, then speak** (the opposite of pi, this is the key difference inside the station)

```
time is up → the judge reads the evidence (one small LLM call, posts no message) → the verdict
                                                   ├─ DONE / BLOCKED ⇒ close + notify (not one character posted)
                                                   └─ CONTINUE ⇒ only then is that one "next step" sentence posted into the session
```

- **There is no step of "post a sentence first, wait for its reply, then judge with that reply"**. pi must ask for the list first, because once it stops it has no other source of evidence;
  the station's portal holds the tail of the transcript, the run's terminal state, and the git state (§5.1) ⇒ the judge reads the evidence directly, saving a whole run.
- the sentence posted in **is the work instruction**, not "please list the tasks"; its round ends when it finishes running, and it produces no "reply → judge again" round-trip.
- the judge is also **not a subagent run inside the container**: it is one chat call on the portal side (§5.4). A read-only review run inside the container is the fallback,
  the `judge()` seam is left in place, v1 does not use it.

---

## 6. The actions

| verdict / event | the action | the ledger |
|---|---|---|
| `CONTINUE` | `postMessage({ content: <the nudge copy>, triggerKind:'synthetic', synthetic:true })` + stamp `host_coach: true` on that run's `run_state` (following the `\|\|` merge style of `host_max_rounds` / `host_review_only`, `portal/src/sessions.js:1073-1087`) | `nudge_count++`, `nudged_at=now`, `nudged_day_count++` (zeroed first when the day rolls over), `last_advice`, `fail_count=0` |
| `DONE` | auto-close, `disabled_reason='done'` | in-station notification (`createNotification`, `portal/src/notifications.js:90`) |
| `BLOCKED` | auto-close, `disabled_reason='blocked'` | notification + `last_advice` carries where it is stuck |
| **6 in a row** `CONTINUE` | auto-close, `disabled_reason='escalated'` | notification ("6 verdicts in a row all still found work, auto-nudging has stopped") |
| **the user pressed "stop"** | auto-close, `disabled_reason='user_stop'` —— **written by `stopSession`** (§6.1) | notification |
| the session is archived | auto-close, `disabled_reason='archived'` —— written by the archive path | no notification |
| 2 failures in a row | auto-close, `disabled_reason='degraded'` | notification (carrying `last_error`) |
| the user turns it off themselves | `disabled_reason='user_off'` | no notification |

**Why DONE / BLOCKED must "auto-close" rather than "stay armed but post nothing"**: the switch is a state the user can see, and it must agree with the behavior.
Auto-close + notification + the panel spells out the reason = the user always knows "why it stopped talking".

### 6.1 "the user pressed stop" must be recorded by the action itself, and must not be inferred backwards from the run's terminal state

`termination.reason='aborted'` is **not enough** to decide the user's intent: offboarding (`portal/src/offboarding.js:177-185` sets the run to `cancelling`
and writes `cancel_requested_at`), the provisioner's `terminateActiveRuns`, and a lost lease all let the run end as `aborted`,
while `interrupted_run_id` (`0024-queued-inputs.sql:45`) can only tell a "retarget" from a "non-retarget", it cannot tell "who pressed stop".

⇒ **the criterion becomes the action**: `stopSession` (`portal/src/sessions.js:1179`, called only by the user-facing `POST /api/sessions/:id/stop`)
switches that session's coach off on the side, inside the closing transaction (`enabled=false, disabled_reason='user_stop'`, and nothing happens if there is no coach row).
Platform-side interruptions (offboarding / rebuild / lost lease) **do not close the coach** —— in those cases "there is still work" is precisely true, so hand it to the judge to judge.

### 6.2 The nudge copy (fixed, verbatim, pinned as a whole paragraph by a unit test)

```
【教练·自动】本会话已空闲 {minutes} 分钟。判定：还有未完成项——{advice}
请直接推进这一项（改文件 / 跑命令），不要只复述计划。若这一步需要人定，说明卡点并停下。
```

When `{advice}` is empty the whole line degrades to `判定：还有未完成项。` —— no empty dash is left behind. The block above is the copy the program actually sends: portal/src/coach.js:89-93 interpolates ${minutes} / ${advice}, and it is pinned as a whole paragraph by a unit test in portal/test/coach-logic.test.js:103 and portal/test/coach-logic.test.js:110.

---

## 7. Read-side side effects and fixes (**review focus**)

The nudge is "the platform speaking on the user's behalf", and it is read as "what the user said" in four places. All four places must be handled, or the coach will pollute someone else's ledger.

### 7.1 `users.last_activity_at` (issue #497)

`postMessage` writes it unconditionally (`portal/src/sessions.js:963-973`), while its meaning is "the very moment the user **presses send**"
(only `postMessage` and `enqueueQueuedInput` (`portal/src/queued-inputs.js:157`) are the two write points in the whole repo).

⇒ **Add a guard to that UPDATE**: write only when `triggerKind !== 'synthetic'`. The criterion: after one coach nudge, `last_activity_at` stays unchanged (pinned by a unit test).

⚠ This guard also fixes a **present bug**: the run started by the `scheduled-task` macro (`macro-scheduled.js:201`) and the macro review run
(`macro-dispatcher.js:287-289`) also go through `triggerKind='synthetic'`; today they likewise record "tasks started by the platform" as "user active".
When fixing, add one test case for each of these three callers.

### 7.2 Session title material (two places, not one)

- **Body**: automatic / manual renaming reads "the most recent N **user** turns" (`portal/src/session-title.js:206-209` → `fetchUserTextTurns`).
  yet `fetchUserTextTurns` (`portal/src/session-text.js:124-146`) does **not go through** the `userTurnTexts` filtering —— it takes the anchor by
  `role='user' AND cancelled_at IS NULL`; a synthetic anchor's body is brought back as-is by the projection ⇒ the coach nudge will be mistaken for the user's own words.
- **Count**: the `newUserCount` at `session-title.js:214-216` is `SELECT count(*) FROM messages WHERE role='user' AND seq > $2`,
  **does not exclude synthetic** ⇒ the coach nudge will trigger one automatic rename.

⇒ **Filter by the anchor's `synthetic` inside `fetchUserTextTurns`** (the anchor row already carries that column, zero extra queries), and add to `newUserCount`'s SQL
`AND synthetic = false`.

⚠ **Two "do not touch" cases**:
- `fetchInputTextByMessageId` (`session-text.js:97-110`) is **the run task's text-fetch path** (`internal.js:349`) ——
  the coach nudge **must** still be handed to the agent as task text; **do not** filter it there.
- `macro-review.js:180` also calls `fetchUserTextTurns`, but it fetches the brief in the **review session** —— the brief is written by `postMessage`,
  the anchor is `synthetic=false` ⇒ unaffected. **Add a test pinning "the brief can still be fetched back"**, so the filter does not swallow it too.

The criterion: after 3 coach nudges in a row, the context the AI renaming fetches is still the user's own words, and no extra rename is triggered.

### 7.3 How the synthetic anchor is rendered

The anchor is `synthetic=true` ⇒ its body is taken from the anchor itself (`session-view.js:810`), and the front end renders it as a "system injection" style
(`portal/frontend/src/stores/workbench.ts:915-921`, i18n `workbench.systemInjection`).
⇒ what the user sees is "the platform posted a line for me", not "I said this".

> **Why not a text prefix (macro feedback's actual emitted prefix `[系统] `, `portal/src/macro-review.js:29`)**: the prefix is for humans to read, the read side will still treat it as user text; `synthetic` is a structural marker,
> the read side can judge it mechanically. Using a prefix and a structural marker at once would become two sets of criteria.

### 7.4 The session's "message count"

`message_count` of `listSessions` / `getSession` is **all rows of the `messages` table (including synthetic)** (`portal/src/sessions.js:210,324`),
this is the existing contract. The coach nudge will add +1 to it —— **this is the "total message count", not the "user message count"**; do not use it as an activity metric.

---

## 8. API contract

Three endpoints, with the same auth as `GET /api/sessions/:id` (non-owner / nonexistent / archived all get 404, so existence is not leaked).

| Method | Path | Request | Response |
|---|---|---|---|
| `GET` | `/api/sessions/:id/coach` | — | `{ enabled, interval_ms, state, nudge_count, checked_at, ticked_at, nudged_at, next_check_at, last_verdict, last_advice, last_error, disabled_reason }` |
| `PUT` | `/api/sessions/:id/coach` | `{ enabled?: boolean, interval_ms?: number }` (either one alone is fine) | Same as `GET` |
| `POST` | `/api/sessions/:id/coach/check` | `{}` | Same as `GET` (the verdict is written into the DTO; executed synchronously, server-side cap 30s, the internal verdict call times out at 20s) |

- For a session with no coach row, `GET` returns `{ enabled:false, state:'off', interval_ms:<default>, … }` (no row is created).
- `PUT enabled:true` (the first time) ⇒ `INSERT` a row; `PUT enabled:true` (it was turned off before) ⇒ clear `disabled_reason`, reset `nudge_count` to zero,
  **`nudged_day_count` is not cleared** (otherwise "turn it off and back on" would bypass the daily cap); `PUT enabled:false` ⇒ `disabled_reason='user_off'`, `nudge_count` reset to zero.
- `state` is a **derived value** (§11), not a column. `next_check_at` = the last run's `ended_at` + the effective interval (no run ⇒ `null`).
- **The gate on `POST .../check`**: it ignores **the time gate and the backoff**, but **must still pass** ①②③④⑤⑥⑧ of §4.2 (user / session / container / no active run / nothing queued / a terminal run exists)
  **and ⑦ the single-flight lease**, **and it must pass the daily cap** (⑩) —— the check you click by hand also counts toward `nudge_count` and `nudged_day_count`:
  otherwise "clicking it a few more times" would bypass the backoff and both daily caps, and every brake would fail.
- Error codes: reuses `validation_failed` (`interval_ms` out of range), `run_in_progress`, `not_found`, `llm_not_configured` (409);
  **three new ones**: `coach_disabled` (409: not armed), `coach_no_evidence` (409: there is no terminal run yet), `coach_busy` (409: the single-flight lease is taken).
- **The DTO of `GET /api/sessions/:id` gains a `coach` key** (same shape as the `PUT` response): after `run_end` the frontend already
  calls `refreshSession` (`portal/frontend/src/stores/workbench.ts:504`), **so no new SSE event type is needed** ——
  The SSE allowlist has a reconciliation test (`portal/test/event-surface-contract.test.js`); what need not be added is not added.
  ⚠ But DONE/BLOCKED/escalated/user_stop/degraded **close automatically without producing a new run**, so they never trigger `refreshSession`.
  ⇒ two polling tiers; if either one is missing, the chip lies:
  - **poll every 60s while the pill is in the armed state** `GET /api/sessions/:id/coach` (the same tick as the countdown's local clock;
    it stops once the session is closed). Without this tier, "in 12m" would keep hanging there after the auto-close.
  - **poll every 15s while the panel is open** (the panel is a short-lived overlay, its cost is negligible); it stops once the panel closes.

---

## 9. Who notifies the frontend

- Auto-close (done / blocked / escalated / user_stop / degraded / archived) **carries no SSE frame**: the user sees the new state on the next `refreshSession`
  (opening the session / a run ending / a manual refresh) or on the panel's polling. The reason: these events happen while the session is **idle**, when the frontend may not even be open;
  and the demand that people "must be told" is carried by the **in-site notification** (the `MacroBell` badge) —— that is where users go look on their own initiative.
- A nudge was cast ⇒ it is a real message ⇒ it travels the existing `messages` + `run_end` path, and it shows up live in the frontend as usual.

---

## 10. UI

### 10.1 The top-bar pill (main entry point: the toggle + the countdown)

Landing spot: **the first item in the top bar's right cluster** (after `portal/frontend/src/views/WorkbenchView.vue:483`'s `flex-1`, before the marketplace entry),
read as one group with "macros / the notification bell":

```
… [Coach ▮ 12m]  Marketplace  [Macro · 1 on]  🔔  [ZH/EN]  [Log out]
        └ left half: the toggle (one click on/off)   └ right half: the countdown (one click opens the panel)
```

- **One pill, two click zones, each does one thing** (`07` §3.1 "one click does exactly one thing"): the left half is the switch (on/off), the right half is the countdown (open the panel).
- At `<md` only the left half (the toggle) shows; the countdown and the panel contents are all read inside the panel — the top bar cannot fit 5 items on a narrow screen.
- ⚠ **Red line**: the top bar's existing unit tests read the `header > button` sequence (log-out must be the last one; see the comment at `WorkbenchView.vue:486-487`).
  The root node of `CoachSwitch.vue` must be a `<div>` (holding the two buttons), or that batch of cases is **falsely red**.
- The new component's shape follows `GitLightBadge` (relative-positioned container + absolutely-positioned panel, click outside to close).

| state | pill text | description |
|---|---|---|
| off (including never turned on) | `教练 关` | neutral grey, not an alert color |
| on, not yet due | `教练 · 12m 后` | when the next check is > 1 minute away, show the remaining whole minutes |
| on, due now (judged on the next tick) | `教练 · 即将检查` | ≤ 1 minute |
| on, a verdict is in flight | `教练 · 判定中` | `judging_at` is within a 5-minute lease (**visible across requests**, so it still shows after a refresh) |
| auto-closed | `教练 · 已完成` / `· 卡住了` / `· 你按了停止` / `· 判定不可用` / `· 已归档` | one click to re-open; the `title` carries the reason and the suggestion |

(`判定中` is a **real** chip state: `judging_at` is a lease persisted to the DB (§4.4), so it is visible after a refresh, after switching tabs, or on another device.
a lease left by a crashed process shows for at most 5 minutes, then it is handled as `due`).

### 10.2 The panel (opens when you click the countdown, an overlay up to 520px wide)

```
Progress coach                                    [Switch]
When idle exceeds 20 minutes, ask an independent judge what is still missing; if anything is missing, keep going, and auto-close after the verdict.
──────────────────────────────────────────
State    armed · last 15:12 judged "still has work" · next 15:32 · 3 times today
Suggestion (the one sentence the verdict gives, verbatim; if there is none, the whole row is omitted)
Interval [10m ▾ 20m 30m 1h]          [Check now]
```

- The four cells that **must be present**: state, last verdict + suggestion, next check time, switch. Miss any one and the user can only guess (this is exactly pi's slash-command ailment).
- **There is only one data source**: `GET /api/sessions/:id/coach` (fetched once when the panel opens, then once every 15s). **No optimistic updates** —
  the switch and the interval both follow the `PUT` **response body** (it comes from `RETURNING`, reporting the value currently in the DB); the client never fabricates state.
- **Cost**: `今天 3 次 · 1.2k token`. token = the sum, over the day's runs with `run_state->>'host_coach' = 'true'`, of their `usage`
  (the judge's own calls are not billed, see §15.1); if it cannot be obtained, the whole segment is omitted — `0` is not written.
- When it is off: the state cell shows "not running (off)" + the reason, and the controls leave only the switch and the interval — **no countdown is shown** (there is no countdown to speak of).

### 10.3 The fallback when a user send collides with a coach run

At the moment of delivery the coach may have just created a run ahead of the user ⇒ the user's `POST /messages` gets a 409 `run_in_progress`,
whereas today the frontend simply throws an error. **The fix (a general improvement, not coach-specific)**: when `store.send()` receives a 409 `run_in_progress`,
it degrades to `sendQueued('follow_up')` (the queue path already exists, `portal/src/queued-inputs.js`), and shows a "queued" notice.
Verdict: while a coach run is in flight, a user send neither fails nor loses text, and the queue bar appears.

### 10.4 Explicitly not done

- **Explicitly not done**: a standalone "extension panel" (the general extension surface was already rejected in §1).
- **Explicitly not done**: cramming the coach into `MacroDrawer` (the "attended-run stream"): that ledger belongs to `macro_runs`, and the coach is not a macro; mixing them in collapses two ledgers into one.
- **Explicitly not done**: a coach history page — the coach's actions are just synthetic messages + notifications in the session, already visible via `GET /api/sessions/:id`; no separate page is opened.

### 10.5 i18n

`zh-CN.ts` / `en.ts` are added **in pairs** (`portal/frontend/src/i18n/localeParity.spec.ts` would go red):
`coach.chip.*`, `coach.panel.*`, `coach.state.*`, `coach.reason.*`, `notification.coach.*`.
The state words and reason words **use state words, not alarm words** (following D9's wording discipline): `已完成 / 卡住了 / 你按了停止 / 判定不可用 / 已归档` — program-emitted copy kept verbatim; English: finished / stuck / you stopped it / judging unavailable / archived, see zh-CN.ts:2448-2453 and en.ts:2469-2474,
never "error" or "failure".

---

## 11. State derivation (the single place it is defined; both the panel and the API read it)

Priority runs top to bottom; stop at the first match:

| Order | Condition | `state` | Panel copy |
|---|---|---|---|
| 1 | no row / `enabled=false` and `disabled_reason='user_off'` | `off` | Not running (off) |
| 2 | `disabled_reason='done'` | `done` | Finished, switched off on its own |
| 3 | `disabled_reason='blocked'` | `blocked` | Stuck, waiting for you to set the direction |
| 4 | `disabled_reason='escalated'` | `escalated` | Still had work 6 times in a row, stopped |
| 5 | `disabled_reason='user_stop'` | `user_stop` | You pressed stop |
| 6 | `disabled_reason='archived'` | `archived` | The session is archived |
| 7 | `disabled_reason='degraded'` | `degraded` | The verdict is unavailable (see `last_error`) |
| 8 | `enabled` ∧ `judging_at` is within the 5 minute lease | `checking` | Judging… |
| 9 | `now - ticked_at > 3 × 60s` (or `ticked_at IS NULL`) | `degraded` | The loop is not running (platform failure) |
| 10 | `enabled` ∧ `next_check_at > now` | `waiting` | Armed, checks in {n} minutes |
| 11 | `enabled` ∧ `next_check_at <= now` | `due` | Armed, the next tick judges |

⚠ **The health slot (row 9) looks at the 60s heartbeat of `ticked_at`, not at `checked_at`**: a session that is normally waiting 20 minutes may have an old `checked_at`,
but `ticked_at` is fresh on every tick (§3 field discipline). This row is exactly that one cell of the four-state table in `09` §2, "watermark stale = the loop is not running",
only the watermark has been swapped for the one that is **written on every tick**.

---

## 12. The cost brakes (six; missing any one of them means it does not ship)

1. **Off by default**: a new session is not armed (a station session is pushed along by a person one message at a time; on by default = nagged every day).
2. **Interval floor 5 minutes**, default 20 minutes.
3. **Backoff**: consecutive CONTINUE doubles the interval (20→40→80, capped at 4×); **consecutive failures back off too** (§5.5).
4. **Per-session daily cap 20 times** + **per-user daily cap 60 times** (both counted by **actual delivery**, UTC+8); past the cap it stops until tomorrow and **does not switch off**.
5. **DONE / BLOCKED / 6 times in a row / user stop / archived / 2 failures in a row ⇒ switch off automatically**.
6. **A failed verdict is not delivered**, and failures retry within a bound (2 times and it switches off).

Also: the verdict call **does not enter `usage_ledger`** (the same opening as the AI rename, `title-llm.js` is not booked either) —— this is a **known gap** (§15.1);
to book it you have to open a separate slot; do not change the accounting terms in passing inside the coach.

---

## 13. The criterion

### 13.1 Unit tests (`node --test`, judged by the exit code)

| File | What it pins |
|---|---|
| `portal/test/coach-logic.test.js` | **`shouldTick`**: one "break it ⇒ false" case for each of §4.2's ①②③⑤⑥⑦⑧⑨⑩ (④ the container lives inside the SQL, so assert with a fake pool that the SQL text contains that EXISTS); **`effectiveIntervalMs`**: `nudge_count=0/1/2/5` ⇒ `1×/2×/4×/4×`; `fail_count=0/1/3` ⇒ `1×/2×/4×`; **`parseCoachVerdict`** five cases: ① normal — `建议\n\nCOACH_VERDICT: CONTINUE` ⇒ `continue` + the advice; ② missing blank line — `建议\nCOACH_VERDICT: DONE` ⇒ `null`; ③ no protocol line ⇒ `null`; ④ several protocol lines ⇒ the last one wins; ⑤ it still holds when a framework footer follows the last line; **`nextAction`** four cases: `{verdict:'done'}`⇒`'sleep'`, `{verdict:'blocked'}`⇒`'blocked'`, `{verdict:'continue',nudgeCount:5}`⇒`'nudge'`, `{verdict:'continue',nudgeCount:6}`⇒`'escalate'`; **`formatNudge`**: `{minutes:12, advice:'把 A 文件的 B 函数补完'}` ⇒ **the whole block, verbatim**, equals the §6.2 template after substitution; `{advice:''}` ⇒ does not contain `——`. The Chinese literals `建议` and `把 A 文件的 B 函数补完` are text the assertions really emit, so they stay verbatim; pinned at portal/test/coach-logic.test.js:35-36, portal/test/coach-logic.test.js:40, portal/test/coach-logic.test.js:105-106, and the §6.2 template at portal/src/coach.js:90-91 |
| `portal/test/coach-loop.test.js` | Fake pool + a fake judge: ① idle and due ⇒ inject one nudge + `nudge_count=1` + `fail_count=0`; ② an active run exists ⇒ nothing is injected and `ticked_at` still moves forward; ③ something is queued ⇒ nothing is injected; ④ the verdict is DONE ⇒ switched off + `disabled_reason='done'` + a notification; ⑤ BLOCKED ⇒ switched off + a notification; ⑥ the judge throws ⇒ nothing is injected + `last_error` + `fail_count=1`; **⑦ 2 failures in a row ⇒ switched off + `degraded` + a notification** (the failure count belongs to the loop's state machine, not to the candidate gate); ⑧ 409 `run_in_progress` ⇒ skipped silently and `fail_count` unchanged; ⑨ the session daily cap / the user daily cap ⇒ skipped without switching off; ⑩ not human origin / the user has disabled it ⇒ does not take part; ⑪ 6 CONTINUE in a row ⇒ switched off + `escalated`; ⑫ the user switches the toggle off while a verdict is in flight ⇒ the result is dropped and nothing is injected; ⑬ the single-flight lease: a second judgment cannot acquire it ⇒ no judgment |
| `portal/test/coach-side-effects.test.js` | ① `triggerKind='synthetic'` does not write `users.last_activity_at` (one case each for the scheduled-task / review / coach callers); ② `fetchUserTextTurns` excludes synthetic anchors; ③ `newUserCount`'s SQL excludes synthetic; ④ **`fetchInputTextByMessageId` still returns the nudge text** (the run task is not cut off); ⑤ the macro-review brief can still be fetched back; ⑥ the body of a `synthetic=true` anchor is taken from the anchor itself |
| `portal/test/coach-routes.test.js` | the auth 404 for `GET/PUT/check`, 400 when `interval_ms` is out of range, the three 409s `coach_disabled` / `coach_no_evidence` / `coach_busy`, and the derived `state` values matching the §11 table **row by row** |
| `portal/frontend/src/components/CoachSwitch.spec.ts` | the four-state chip copy `关 / 12m 后 / 即将检查 / 已完成` — program-emitted copy kept verbatim, pinned at portal/frontend/src/i18n/locales/zh-CN.ts:2430-2434 and portal/frontend/src/i18n/locales/en.ts:2450-2454; the panel's four cells; no countdown while it is off; the copy naming why it auto-closed; the 15s poll while the panel is open; and it stops the moment the panel closes |

### 13.2 Gates (the exit code)

```bash
npm test                       # the root unit tests are all green
npm run check:frontend         # typecheck + vitest — for a single file: timeout 240 npm test -- src/xxx.spec.ts
npm run check:doc-portable     # this file contains no intranet coordinates
npm run check:doc-impl         # when this lands, api/portal.md (routes) and data/model.md (migrations) must be synced in step
npm run check:agents-hotlayer  # only needed when AGENTS.md changes
```

### 13.3 The real-deployment acceptance run (**stub the verdict**; you must not lean on "let the model happen to judge CONTINUE")

The judge is an injection seam: `COACH_JUDGE_STUB=done|continue|blocked|garbage` **and** `ERIX_COACH_ALLOW_STUB=1` both have to be set before a stub takes effect
(both are required; an explicit flag rather than looking at `NODE_ENV` — inside the container `NODE_ENV=production` is always true, so using it as the gate would mean the real-deployment acceptance run could not use a stub at all).
When it is in effect the panel's state row says in plain words that the verdict came from `stub` (nobody may mistake a stub for the real judge — the stub marker the code actually emits is pinned at portal/src/coach-judge.js:165-166). All six real-run steps run on a stub, **plus one extra real-model smoke step** (no specific verdict is required).

1. Open a session → click the switch → the panel shows `已武装 · N 分钟后检查`.
2. `COACH_JUDGE_STUB=continue` → click `现在检查一次` → a **system-injected** styled nudge appears in the session, `last_activity_at` has not changed,
   and that run carries `run_state->>'host_coach' = 'true'`.
3. `COACH_JUDGE_STUB=done` → click `现在检查一次` → the switch flips itself to `教练 · 已完成` + one bell notification + the panel refreshes on its own within 15s.
4. The user presses `停止` → the chip becomes `教练 · 你按了停止` (the criterion: `disabled_reason='user_stop'`, and a **platform-side** interruption — rebuilding the container — does not trigger it).
5. `COACH_JUDGE_STUB=garbage` → click `现在检查一次` twice in a row → the second click gives 409 `coach_busy` or `degraded`; 2 in a row ⇒ auto-off + a notification.
6. After 3 nudges in a row, check the auto-rename: the title material is still the user's own words, and no extra rename was triggered (§7.2).
7. Switch the toggle off → the chip shows `教练 关`, and `GET /api/sessions/:id` reports `coach.enabled=false`.
8. Real-model smoke: leave `COACH_JUDGE_STUB` unset → click `现在检查一次` → nothing errors, and `last_verdict` is one of the four values (a specific verdict is **not required**).

---

## 14. The landing slices (for dispatch)

| Slice | Content | Completion criterion |
|---|---|---|
| S1 | Migration `0051` + the `portal/src/coach.js` pure-logic layer (`shouldTick` / `effectiveIntervalMs` / `parseCoachVerdict` / `nextAction` / `formatNudge`) + `coach-logic.test.js` | `node --test portal/test/coach-logic.test.js` rc=0; `docs/data/model.md` registers the new table |
| S2 | Loop + verdict (`judge()` injectable + `COACH_JUDGE_STUB`) + single-flight lease + failure backoff + the `synthetic` option of `postMessage` + `stopSession` writes `user_stop` + archiving writes `archived` + the four read-side fixes in §7 | `coach-loop` / `coach-side-effects` rc=0; the **existing** cases of `session-view` / `session-text` / `session-title` / `macro-review` all green (the read side is a shared path; if you change it you must prove nobody else moved) |
| S3 | The three HTTP endpoints + the `coach` key of the `getSession` DTO + the `coach-routes` test + `docs/api/portal.md` | `npm test` rc=0; `check:doc-impl` rc=0 |
| S4 | `CoachSwitch.vue` (root node `<div>`, two buttons, do not touch the `header > button` sequence) + two polling tiers (chip armed 60s / panel 15s) + session-level reset (align at every point the way `sessionCompaction` / `sessionFolds` do; no cross-session / cross-account residue) + i18n in pairs + notification titleKey + the front-end spec + the 409 degrade fallback in §10.3 | `npm run check:frontend` rc=0; after switching sessions no residue of the previous session's coach state |
| S5 | Real-deployment acceptance (the eight steps of §13.3) + the panel screenshot passes vision | the eight steps each leave a trace (an issue comment) |

S1 → S2 → S3 run serially; S4 depends on S3's API shape, but its tests may be written in parallel with S3.

---

## 15. Known gaps (stated here rather than pretended away)

1. **The verdict call's tokens do not go into `usage_ledger`** (the same gap as the AI rename). Accounting for them is a separate slice, and the basis (per FDE / per session) has to be decided first.
   The "today N times · X tokens" figure on the panel counts only **nudge runs**, not the verdict itself.
2. **The verdict "looks at evidence" rather than "runs evidence"**: it cannot grep / read files on its own. If the measured misjudgment rate is high, the first priority is to enrich the evidence pack
   (add an entry "the last 5 tool-call names" in §5.1); the second priority is only to switch to an in-container review run (a seam is already left for it in §5.4).
3. **There is no reliable "is a human watching" signal**: the `human_present` at `macro-kinds.js:105` is a skip reason that is **declared but computed by nobody**,
   and the strongest signals portal can get are only "the user has sent a message" (`users.last_activity_at`) and in-process SSE connections (not aggregable across clients).
   ⇒ v1 does no presence detection: when the user has the page open but says nothing, the coach will still nudge on the interval. The switch is opt-in, so this is an acceptable cost; to do it you first need a presence surface.
   The mitigation: §10.3 guarantees the coach **will not let a user's send fail**.
4. **No cross-session coupling**: the coach manages only one session. When multiple sessions in the same project run in parallel, each may nudge on its own (after the D8 revision the project directory is not locked; this is a known tradeoff).
5. **Upstream capability gap** (raised to erix-agent per `AGENTS.md` §1, not worked around on this site): the engine has no "ask the host once when the model wants to stop" hook
   (`capabilities.hooks.nextUserTurn` asks unconditionally at **every turn boundary**, so you cannot get the `end_turn` moment). With it, the coach could carry on within the same run,
   saving one container round-trip + one context assembly.

---

## 16. How it relates to the existing decisions

| Decision / document | Relation |
|---|---|
| `AGENTS.md` §7 D8 revision (do not prepay for complexity) | this design follows it: no general extension surface, one payload means one built-in module |
| `event-platform/01` §6.5 (zero credentials / zero containers / zero identity) | coach is entirely inside portal; it adds no credentials, starts no container, creates no identity |
| `event-platform/03` §1 (macro = scope reduction) | not revised. This design **does not change** the macro model, it only adds the four-question criterion for "should this be a macro or a built-in" (§1.1) |
| `event-platform/09` §2 (four-state verdict table) | **reuses** its vocabulary, does not set up a separate state language (§11; the watermark is changed to `ticked_at`) |
| `event-platform/README` §5 item 7 (admin-defined macros + user subscriptions) | **not revised**: coach is not a macro, it is a built-in feature; the red line "users cannot write rules" does not change |
| `design/conversation-state.md` (the transcript is the text truth) | nudging goes through the existing pre-write path of `postMessage`, no new write entry point is opened |
| `AGENTS.md` §7 D9 (wording uses state words, gives no warning color) | the panel's state words follow it (§10.5) |
