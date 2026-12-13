# 04 · Scenario stress test: six typical macros, built one by one

> **Language:** English · [简体中文](04-scenarios.zh.md)

> Status: feasibility (2026-11-07). Method: take real scenarios and **press** the macro's five cells ([06](03-macro-model-and-catalog.md) §3),
> and what cracks is worth more than what does not —— §8 summarises six cracks, three of which [06](03-macro-model-and-catalog.md) wrote too narrowly.

---

## 1. How to read this

Every scenario fills in the same table: `anchor_type` / `on_state` / `action` / `criteria` / `budget`.
The cell you cannot fill is the design gap. **Do not invent a value just to make the table look good.**

---

## 2. Scenario 1: session completed → automatically mail the user (the example the user raised)

| Cell | Value |
|---|---|
| `anchor_type` | **session** (not directory —— see §8.C) |
| `on_state` | `session.completed` (**derived value**, see below) |
| `action` | **notification type**: send one letter through the mail channel (no run started) |
| `criteria` | **zero** (no acceptance needed —— it only notifies, it does not do work) |
| `budget` | N letters per session per day + a **quiet period** (see §8.D) |

**"Completed" is not a state, it is a judgement.** The DB has no "completed" column, only
`runs.status='finished'` + `termination.reason` with ten values. So the source must **derive** it:

```
session.completed  :=  status='finished'  AND  reason IN ('judge_done','end_turn')
session.failed     :=  status='failed'    // (including persistence_failed / final_guard_unverified)
session.capped     :=  reason='max_rounds_cap'
session.aborted    :=  reason='aborted'     ← the user's own stop button, not a failure
```

⚠ **The derivation rule must be written into the source's definition and versioned, it cannot hide inside the macro.** Otherwise "completed" gets two definitions:
the mail macro counts `end_turn` as completed, the daily-report macro counts only `judge_done` —— **one word, two semantics**,
and that is exactly the kind of pit this station keeps stepping into (one thing, two visibilities / two observation surfaces).

**Why it is a very good second macro**:

- zero criteria, zero cost (no run started, no token burned);
- direct value (the person is not in front of the computer);
- but it **exposes three design gaps at once** (§8.A / C / D).

**One question that must be answered first**: is `object_key` the session or the run?
- If it is the **session**: the second run finishing in the same session ⇒ the idempotence key `(session, completed)` equals the first one ⇒ **the second letter is swallowed**.
- So `object_key` must be **`run:<id>`**, `state=completed`. ⇒ **one letter per run**.

This is §8.B: **the granularity of `object_key` decides the idempotence semantics; pick wrong and you either drop sends or repeat them.**

---

## 3. Scenario 2 (**counter-example**): a session bricks → inspection / reminder —— this **is not a macro**

| Cell | Value |
|---|---|
| `anchor_type` | ~~session~~ |
| `on_state` | ~~`session.bricked`~~ |
| `action` | ~~start a run that runs inspection SQL and fixes the data~~ |
| `criteria` | ① the next message send no longer reports `invalid_messages`; ② the fixing `UPDATE` affects 1 row (not 0 —— this station has stepped on "`UPDATE 0` looks like idempotence but wrote nothing at all"); ③ the backup table's `jsonb_array_length` matches before and after |
| `budget` | ~~once per session per day~~ |

**I first wrote this cell as a macro, and that was wrong.** The test is one sentence: **can the platform fix this thing itself?**

- **Yes.** A bricked session is **the platform's own defect** (the ledger-shape family, repaired six rounds on this station), not a fact about the world.
- Making it a macro = asking the user to configure a rule that watches the platform's bug ⇒ **it offloads the platform's responsibility onto the user**.

**A second independent test points to the same conclusion**: repairing the ledger is a **destructive** action (`UPDATE` on historical rows), and the macro model deliberately does not grant that capability
([06](03-macro-model-and-catalog.md) §4). **Anything that needs "destructive + human confirmation" is not a macro, it is a work order.**

⇒ Its correct form is **a built-in platform alert + an ops manual** (`docs/ops/transcript-ledger-inspection.md`):
not configurable, not switchable off, needs no user-supplied criteria, does not go through the macro engine. See [09](03-macro-model-and-catalog.md) §14.2.

⚠ **This counter-example is worth far more than it would have been as a positive example**: it yields a test you can reuse,
and if the "event table" takes in platform faults, **it turns into a bug list** —— and a bug list is endless.

## 4. Scenario 3: end-of-day reminder (git light red/yellow)

Already designed, see [06](03-macro-model-and-catalog.md) §12. Summary:

| Cell | Value |
|---|---|
| `anchor_type` | directory |
| `on_state` | `gitlight: uncommitted` (🔴) or `unpushed` (🟡) |
| `action` | notification type: deliver one line to that directory's most recently active session |
| `criteria` | `git status --porcelain -uall` is empty ∧ (when there is a remote) `HEAD == refs/remotes/<r>/<br>` |
| `budget` | once per directory per day |

**Its unique value: it validates the whole chain without burning money.** source → shadow table → predicate → edge/state → action → lineage → visibility,
all seven segments traversed once, cost ≈ 0.

---

## 5. Scenario 4: upstream release → investigation → dispatching work

| Cell | Value |
|---|---|
| `anchor_type` | **repository** (`erixwong/erix-agent`, and this station's pin) |
| `on_state` | `npm: new-version` → then subdivided by a semantic source into `trivial` / `breaking` / `blocked-by-upstream` |
| `action` | `trivial` → task type, start a run that bumps the pin; `breaking` → notify a person with evidence attached; `blocked` → silent backoff |
| `criteria` | ① the engine version-line gate stays in sync at 3 places; ② the bundled contract suite has zero relaxations (if it goes red, either fix the code or record the reason); ③ the full set of `termination.reason` is on record item by item; ④ the root/runner/frontend three baselines give numbers and **green is judged by the exit code** |
| `budget` | once per repository per day (a real release does not happen three times a day) |

**It is the only scenario that needs two sources chained**: the mechanical source (`dist-tags.latest`) produces events,
the semantic source (a run) produces **a judgement with evidence** (which two package directories' diff was read, which criteria went red, the `shasum` of `npm pack`).

**⚠ A real lesson must be written into the criteria**: the upstream docs said 16 exports were deleted, while on npm not a single one was (§8.86).
⇒ **The criteria must not read the CHANGELOG, only the package's real artefacts** (`npm pack` + `dist.shasum` reconciliation + unpack and `grep` the export surface).
This is what "evidence must be re-checkable" looks like concretely inside a macro.

---

## 6. Scenario 5: every day at 9 → yesterday's daily report

| Cell | Value |
|---|---|
| `anchor_type` | **user** (covering all their directories) —— a fifth anchor type, see §8.C |
| `on_state` | `clock: 09:00` (clock source, **edge** trigger: once a day) |
| `action` | task type: start a run that summarises yesterday (which runs, which commits, which went red and then turned green) |
| `criteria` | ① every conclusion carries coordinates (run id / sha / file name); ② **"should" and "maybe" must not appear**; ③ the report lands in a file (it must not live only inside the conversation) |
| `budget` | once per user per day |

**The clock source is special**: it is not "some object is in some state", it is "the time has come". So its `object_key` is the date
(`clock:2026-11-08`), `state='tick'` —— **the idempotence key is therefore naturally "once a day"**, no extra de-duplication needed.
This is the only place where the clock source is simpler than the other sources.

⚠ **But it is the trap of a "state type" disguised as an "edge type"**: if the tick is skipped because capacity is full, `clock:2026-11-08`
that day never gets a `tick` ⇒ the daily report is **silently missing**. ⇒ The clock source's predicate must be able to catch up:
"today has no `tick` yet and 09:00 has passed" is the trigger condition, not "exactly 09:00".

**This shares its root with §8.87 on this station**: a criterion placed on "exactly that instant" is gone once you miss it; only one placed on a "state" can catch up.

---

## 7. Scenario 6: the preview port is up but the app answers 502

| Cell | Value |
|---|---|
| `anchor_type` | **port** (or directory) |
| `on_state` | `preview: listening-but-unhealthy` |
| `action` | notification type: deliver one line to that directory's session (attaching "what 403 and 502 each mean") |
| `criteria` | inside the container, `curl -sS -o /dev/null -w '%{http_code}' 127.0.0.1:<port>/` returns 2xx/3xx (**zero credentials**, see below) |
| `budget` | twice per port per day |

**The value of this scenario: it shows that some sources naturally live inside the container.**

- For the platform side to know "what the app answers" it needs **a preview ticket** (no ticket means 403, and the ticket needs a person to click it) —— that is a capability-injection question.
- Inside the container, `curl 127.0.0.1:<port>` has **zero credentials and zero egress**, and it is exactly "the world the app itself sees".

⇒ Copy the shape of `collectListeners`: **the probe runs in the container, the result is donated in the heartbeat payload, a write failure only warns, freshness is filtered on the read side**
([02](02-event-model-and-verdict.md) §4). **Do not issue a probe ticket to the platform for this.**

---

## 8. Six scenarios (one of them a counter-example) press out seven places

### 8.A "completed / failed" is not a state, it is a **derived value**

The DB only has `status` + `termination.reason` (10 values) + `errorCode`. The semantic layer ("does this count as completed")
must be derived explicitly by the **source** and versioned.

⇒ Added into [02](02-event-model-and-verdict.md) §2: **`state` is allowed to be a derived value, but the derivation rule belongs to the source's definition, not to the macro.**

### 8.B the granularity of `object_key` decides the idempotence semantics

| Wrong pick | Consequence |
|---|---|
| `object_key = session` ("session completed") | when the second run in the same session completes the idempotence key is identical ⇒ **the second letter is swallowed** |
| `object_key = run:<id>` | one letter per run ✅ |

⇒ Added into [02](02-event-model-and-verdict.md) §9: **the idempotence key's `object_key` must be "the one-shot object", not "the persistent container".**

### 8.C a "session" is not a fact object, it is a **scope** and a **delivery target**

I originally wrote "the anchor types must add **session**" (the reason being that being bricked is an attribute of the session). **That reason vanished together with §3's counter-example** ——
Being bricked is not an event, so **no event has a session as its fact object**.

The correct three layers:

| Layer | What it is | Example |
|---|---|---|
| **scope** (subscription) | which of my things this macro is allowed to watch | all my directories / one directory / **all my sessions** / my account |
| **fact object** | that specific thing | `run:<id>` / `dir:…` / `repo:…` / `port:<n>` / `service:tls` / `clock:<date>` |
| **delivery target** | where the notification lands | the most recently active session under that scope / a new session / mail |

⇒ The user's line "events are related to sessions" holds at the **delivery** layer and does not hold at the **fact** layer.
The delivery target of a `run`'s terminal state is usually "the session that launched it" —— **delivery-related is not the same as fact-related.**

### 8.C ′. a new criterion: **can the platform fix it itself** (this is the most valuable line in this document)

| Can fix it itself | ⇒ | **not an event**, it is the platform's health surface ([09](03-macro-model-and-catalog.md) §14.2) |
|---|---|---|
| Cannot (needs a human decision / external facts / the user's working state) | ⇒ | **is an event** |

It cuts away four items in one stroke: a bricked session, a queue stuck at `delivering`, exhausted leases, image drift.
**Without this criterion the event table becomes a bug list** —— every bug found adds one more "event source".

### 8.D notification macros must have a time window, not just a count

A `budget` of only "N times per day" is not enough: if a "session completed" mail reaches you at 3 a.m., you will switch the whole feature off.
⇒ `budget` splits into **`max_per_day` + `quiet_hours` (default 22:00–08:00, UTC+8)**.

And the behaviour inside `quiet_hours` must be deterministic: **hold them and merge into one letter sent outside the window** (not dropped, not resent one by one).
"You were not told because you were asleep" is the same kind of thing as "you were not told because there was no money" —— **it must be visible**.

### 8.E sending mail is not "writing to an external system"; writing a GitHub comment is

[05](01-decision-and-feasibility.md) §18.1 deferred "the platform writes to external systems" as one whole block. This scenario cuts it cleanly:

| Action | Nature | Conclusion |
|---|---|---|
| send mail / on-station notification | **the platform's own channel** (`mail_settings` already exists, `users.email` already exists) | **not external writing, allowed** |
| leaving a comment on GitHub/Gitea as a trace | writing into **someone else's** system, and it exposes the platform's identity | still deferred, needs a separate ruling |

⇒ Added into [05](01-decision-and-feasibility.md) §18.1: **the boundary is "whose channel is it", not "did it leave the container".**

### 8.F macros did not eliminate complexity, they **moved complexity into the sources**

Scenario 5's "no commits this week", scenario 4's "will this upgrade turn several cells red" —— these judgements **cannot be expressed by a macro**,
they must be computed by the source and handed over as a `state` enumeration.

```
User-written rules:  complexity spread over N rules written by users (large N, untestable, unauditable)
Macro model:     complexity concentrated in M sources (M << N, testable, auditable, versionable)
```

**This is the real argument for the macro model**, not "the user is spared the hassle". ⇒ Added into [06](03-macro-model-and-catalog.md) §1:
**A macro is one concentration of complexity, not one elimination of complexity.**

⚠ **The price must be admitted together**: the sources become the heaviest code in the platform. **Every source must have documentation and criteria for "what its state enumeration means"**,
otherwise it is a black box, and nobody can verify the judgement inside a black box —— that is back to "the model decides".

---

## 9. Six scenarios → where the complexity lands

| Scenario | New source | New action | New criteria | New capability needed? |
|---|---|---|---|---|
| ① completed → mail | derive `run.completed` | **mail notification** (the channel exists, the "for notification" path is missing) | zero | **needed**: notification template + quiet hours |
| ~~② bricked → inspection~~ | ~~derive `session.bricked`~~ | — | — | **not a macro** (§3 counter-example): the platform fixes it itself + a built-in alert |
| ③ end-of-day reminder | `gitlight` (already exists) | delivery (already exists) | ready-made (`gitlight.js`) | none |
| ④ upstream release | npm `dist-tags` (new) | start a run + notify | ready-made (three baselines + the version-line gate) | none |
| ⑤ daily report | `clock` (new, very small) | start a run | newly written (but there is ready-made discipline to copy) | none |
| ⑥ unhealthy port | **in-container probe** (copying `collectListeners`) | notify | one `curl` | none |

**Conclusion: of the six scenarios only ① and ② need a genuinely new capability, the rest is all "wiring existing parts together".**

---

## 10. Suggested landing order

| Order | Macro | What it validates | Cost |
|---|---|---|---|
| 1 | **end-of-day reminder** | the whole chain (source → shadow table → predicate → delivery → lineage → visibility), no money burned | ≈0 |
| 2 | **completed → mail** | the notification channel + quiet hours + versioning of the derived state | ≈0 |
| 3 | **daily report** | clock source + catch-up triggering (state type, not edge type) | 1 run/day/person |
| 4 | **upstream release** | semantic source + budget + evidence discipline | 1 run per release |
| 5 | **unhealthy port** | in-container probe (a prototype for a future L0 probe load) | ≈0 |
| ~~6~~ | ~~bricked → inspection~~ | — | **moved out of the macro scope** (§3): it is a platform defect, it goes through a built-in alert + the ops manual |

⚠ The original sixth item, "bricked → inspection", **has been moved out of the macro scope** (§3): repairing the ledger is a destructive action, and the macro model deliberately does not grant this capability.
