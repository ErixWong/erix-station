# 03 · Macro model and capability catalog: admins define it, users just use it

> **Language:** English · [简体中文](03-macro-model-and-catalog.zh.md)

> Status: feasibility (2026-11-07). This document records **a decisive convergence that changed the simplified scope**:
> replacing "user-writable rules" with "**an admin-defined macro catalog + user subscriptions**".
> The premise is unchanged: design only, no development.

---

## 1. Conclusion

> **A macro is not a convenience feature that "spares users configuration"; it is a scope reduction: it downgrades "needing a rule language" to "needing one catalog table".**
>
> ⚠ **But this is not "complexity elimination", it is "complexity concentration"**: scenario five's "not submitted this week", scenario four's "how many cells this release turns red" ——
> macros cannot express them; a **source** must compute them and deliver them as the `state` enum. ⇒ complexity moves from "rules written by N users" to "M sources"
> (`M << N`, testable, reviewable, versionable). This is the real argument for the macro model, not "less hassle for users".
> The price: **sources will become the heaviest code in the platform**; every source must have documentation and criteria for "what its `state` enum means", otherwise it is a black box.

Three things vanish at once:

| What had to be written | After macros |
|---|---|
| Rule expression language (predicates, conditions, composition) | **Does not exist** —— zero branches inside a macro (§4.1) |
| Permission model for rules (who may write, change, see) | **Does not exist** —— users cannot write rules, only subscribe (§6) |
| Unpredictable cost (user-built rules × model calls) | **Predictable** —— the budget is defined together with the macro, admins can total it up (§6) |

What it buys is not "less hassle for users" — it lands the core thesis of [03](02-event-model-and-verdict.md):
**turning an acceptance flow that has already been proven into a reusable one.**
(Not reusing the "flow" —— see §3, that is the n8n template way, and it is not what we should learn.)

### 1.1 Should it be a "macro" or a "built-in feature" (four questions)

The macro catalog is **configuration-type**: trigger conditions come from the event tables, actions come from the 12 actions, parameters can only be data (§15.2), **zero branches**.
Every new requirement first passes the four questions; **all four pass ⇒ macro; any one fails ⇒ built-in feature** (not "a 5th kind", and not
"hang a script on it" —— this site has no third mechanism):

| # | Question | Typical shape when it fails |
|---|---|---|
| 1 | Is the trigger condition a `state` **already enumerated** in the event tables (computed by a **source**, the macro only compares) | Making the macro compute "do we enter some state now" itself: a backoff state machine ("time since last stop ≥ effective interval, and double on each consecutive hit") |
| 2 | Is the action a combination of the 12 actions, with **zero branches** | "First request one verdict, then decide what to deliver based on the verdict" |
| 3 | Are the parameters only **data** (enum / integer / duration / path / text), and **free of behavior** | Prompts, models, backoff multipliers |
| 4 | Does it need no dedicated state and no dedicated controls | Countdown, last verdict + suggestion, reason for auto-close, dropdown and "run once now" |

⚠ Question 1 is easy to misread, so state it clearly first: **behind a `state` like `silent` there can be continuous quantities computed** (`threshold` is itself a macro parameter),
that does not violate the rule —— what violates is **letting the macro itself compute "do we enter this state now"**. The criterion is "who owns deciding the state": the source owns it ⇒ the macro may subscribe;
the macro owns it ⇒ it is no longer a macro.

⚠ **The four questions are not a style preference; they are the entry point of the discipline "one workload = evidence of a missing general layer"**
([01](01-decision-and-feasibility.md) §6.6 item 1: D8 prepaying worktree complexity then dismantling the whole block is the same-shaped mistake).
**No general extension surface**: if a second same-shaped requirement really appears, copy the skeleton (migration + loop + ledger + one panel row), do not abstract the skeleton.

Precedent: [`../coach.md`](../coach.md) §1 (the progress coach fails all four questions ⇒ built-in).

---

## 2. Three-surface separation: definition / execution / presentation

The phrasing "implement a lite version in the admin console" contains three different things, and they land in different places:

| Surface | What it is | Where it lands | Why |
|---|---|---|---|
| **Definition surface** | the macro catalog, parameters, budgets, global switches | **admin console** (`admin.<domain>:9443`) | this is an ops decision, not a user decision |
| **Execution surface** | event evaluation, edge detection, delivery, lineage | **portal backend** (belongs to no UI) | it is a backend loop, it should not depend on someone having a page open |
| **Presentation surface** | what users see: "which macros watch this catalog", "how many times this session was woken", "evidence" | **workbench** (session-related) | evidence lands in the session ledger, that is where users look |

### 2.1 One hard boundary (after #450 it is physical)

The edge allowlist of the admin console entry **admits only** `①SPA ②/api/admin ③/api/auth + /api/me`; every other `/api/*` is denied.
⇒ **no "user-side" action (subscribing, viewing one's own macros, seeing evidence) may be built as `/api/admin/*`**,
otherwise a user must open two hosts just to toggle one macro on or off —— that is an availability disaster, not fastidiousness.

⇒ The correct cut: **a macro's definition and budget are admin API; a macro's subscription and evidence are user-facing API.**
The same macro shows up half in each of the two UIs —— **this is a split the design must accept, not a bug**.

---

## 3. What a macro is (five cells)

```
macro:
  anchor_type   catalog | repo | port | service | session | user   ← what it watches (see §4.2 three layers)
  on_state      the enum value of (source, object_key, state)  ← when it fires (closed, derivation allowed)
  action        deliver a sentence / start a run / just record an entry / send a notification  ← what it does
  criteria      criteria checklist (declarative, snapshotted with the macro version)    ← what counts as done
  budget        N times per anchor per day + quiet hours + per-run maxRounds  ← how much it costs
```

**There is no sixth cell. No expressions, no conditional branches, no sub-macro calls, no orchestration.**

### 3.1 The fundamental difference from an n8n template

| | n8n template | this platform's macro |
|---|---|---|
| what it reuses | **flow** (node wiring) | **criteria** (what counts as done) |
| after using it | the flow finished running | you accepted a set of acceptance criteria |
| who tells you on failure | a node errors out | the verdict is `red` / `no-op-claim` |
| is there "looks successful" | yes (returning 200 counts as success) | **no** (`no-op-claim` is its own tier) |

> **n8n has thousands of templates, all of them flows. A flow template does not tell you whether it actually helps.
> Our macros bundle the criteria along —— so "use this macro" = "accept this set of acceptance criteria".**

This is the one place where we are better than n8n, and structurally it cannot copy it (it has no soil for executable criteria).

---

## 4. Three costs you must accept

### 4.1 Branch decisions must move upstream into the source's `state` enum

Zero branches inside a macro, so "if A then X, otherwise Y" must become **two macros + one finer `state` enum**:

```
source emits state: trivial | breaking | blocked-by-upstream
macro① on_state=trivial   → start a run that bumps the pin
macro② on_state=breaking  → notify a person with evidence attached
macro③ on_state=blocked   → silent backoff (no notification)
```

**This is not a compromise, this is a payoff**: it forces "what exactly is this judgment" to become something **named, testable, countable**.
The counterexample is the on-site incident in §8.87 —— the judgment "is the TTL layer working" had no enum, and I misread the observation surface.

⚠ **Hard requirement on sources**: a source's `state` must be fine-grained enough that "one state maps to one action".
If it cannot, that means **the judgment has not been thought through yet**, not that "macros are not flexible enough".

### 4.2 anchor ≠ delivery target (this resolves the intuition that "events are session-related")

The user's intuition is half right: **evidence, notifications, and where users look are all inside sessions** —— that part is correct.
But **a subscription cannot be bound to a session**, three reasons:

1. **Sessions have a lifecycle.** The user opens a new session today, and yesterday's macro subscriptions die with it.
2. **One catalog will have N sessions.** Binding to sessions means subscribing N times over.
3. **Events are properties of catalogs/repos** (git light, port, certificate), not properties of sessions.

⇒ **subscription anchor = scope; fact object = that specific thing; delivery target = some session. Three separate layers.**

| Layer | What it is | Example |
|---|---|---|
| **subscription scope** | which of my things this macro is allowed to watch | all my catalogs / one catalog / all my sessions / my account |
| **fact object** | the specific thing | `dir:~/projects/x` / `run:<uuid>` / `port:22000` / `service:tls` |
| **delivery target** | which session the notification lands in | the most recently active session under that scope / create new |

⚠ **A "session" is not a fact object, but it is a legitimate scope** (do not conflate these two statements):

- A **scope** can be a session: "notify me when a run of this session ends" —— what gets filtered is runs, the session is only the filtering boundary
- A **fact object** is never a session: no event's `object_key` is ever `session:<uuid>`
  (bricking is a platform defect, not an event, see [09](03-macro-model-and-catalog.md) §14.1)
- A **delivery target** is often a session: "where the notification lands"

⚠ **"Subscription binds to a catalog/repo" does not hold either** (sessions have lifecycles, one catalog has many sessions), so although the first version subscribes from the session dropdown,
**what is stored is `(user, session, macro)`, not the macro written into the session's configuration** —— when the session is gone, the subscription lapses with it; this is intentional.

### 4.3 Macros do not compose

Once "do B after A" is allowed, you are back to a DAG, and then back to a visual orchestrator ([01](01-decision-and-feasibility.md) §5).

**The substitute is a blackboard**: macros never call each other; they only see each other through **the anchor's state**.
`A finishes → the anchor's state changed → B's on_state = hit`. This needs no composition syntax.

---

## 5. The critical cut: a macro's "what it is" lives in code, "on/off / parameter values" live in the DB

This is the minimal shape that lands the whole model:

| | Where it is stored | Who can change it | Why |
|---|---|---|---|
| **the macro's content** (anchor type / on_state / action / criteria / default budget) | **code** (one constant table) | only a release | criteria must be **mutation-tested**, reviewed, diffed. Editing them in the DB turns criteria into data, and data cannot be tested |
| **enabled state / parameters / budget overrides** | **DB** | admin (admin console) | tuning parameters should not require a release |

⇒ The admin console UI is therefore tiny: **one list + a few parameter boxes per row + one switch**. **There is no editor.**

### 5.1 ⚠ "Parameters" come in two kinds that must not be mixed (otherwise state degrades into user input)

| Kind | Example | Who decides | Why |
|---|---|---|---|
| **source's `state` enum** | `silent` / `completed` / `expiring_7d` | **the platform** (closed) | it answers "what state is the world in", and it is part of the idempotency key |
| **macro parameter** (not a state) | `threshold` / `phases` / `quiet_hours` / `max_per_day` | **the macro template** (users cannot change it in v1) | it only answers "when is it worth waking me" |
| **subscription** | on / off + scope | user | no parameters are given, otherwise ops cannot audit "what this macro actually does" |

**Criterion: changing it changes "what state the world is in" ⇒ the platform decides; it only changes "when to wake me" ⇒ macro parameter.**

⚠ **Counterexample**: baking the threshold into the state (`silent_10m` / `silent_30m`) ——
every new value filled in creates a **never-reviewed** new state; the idempotency keys become unenumerable and tests cannot exhaust them.
⇒ Correct shape: `state = silent` (one value) + `threshold` (a parameter). See [09](03-macro-model-and-catalog.md) §14.8.

⚠ **For macros with parameterized thresholds, the idempotency granularity is the subscription, not the macro**: key = `(subscription, anchor, criterion, bucket)`.
Writing only `(macro, anchor, criterion, bucket)` lets two subscriptions with different thresholds on the same object swallow each other (the first arrival occupies the key, the later one never fires).

⚠ This also settles half of "macros rot": revising a macro = a release, so it passes CI, mutation testing, and review together with the code.
Macro definitions in the DB rot silently (on-site #331 "configured but nobody reads it" is exactly this family).

---

## 6. Three-way separation: definition right / subscription right / budget right

| Power | Who | Consequence |
|---|---|---|
| **definition** | admin (change code + release) | users cannot write rules ⇒ no rule language ⇒ no permission model |
| **subscription** | user (turn it on/off on their own catalogs) | users decide for themselves "whether this catalog should be watched" |
| **budget** | admin (each macro ships with a daily cap, overridable) | **the worst-case cost of the whole company turning everything on is computable** |

**The over-quota behavior must be deterministic**: exceeding the daily cap ⇒ **silent backoff + one entry "skipped for budget"**; no queueing, no late resend.
Reason: resending doubles the cost the next day, and "we did not warn you because there was no budget" **must be visible** (otherwise it is the silent death in [02](02-event-model-and-verdict.md) §8).

⚠ **`budget` governs not only counts but also hours**: notification-type macros must have `quiet_hours` (default 22:00–08:00, UTC+8),
otherwise a "session completed" email at three in the morning will make people switch off the whole feature. Inside the window, **queue up and merge into one delivery outside the window**
(not dropping, and not resending one by one) —— "because you were asleep we did not tell you" must be equally visible.

⚠ **A real mismatch**: a user turns on all 10 macros, the admin's budget only covers 2. ⇒ the macro list must **show together** "the most this macro can spend per day"
and "how many you have already turned on", otherwise users think they are using them while in fact all are blocked by the budget.

---

## 7. Delivery targets: notification-type vs task-type

A macro declares which kind it is, and that decides where the notification lands:

| Type | Action | Delivery target | Cost |
|---|---|---|---|
| **notification-type** | deliver one sentence into a session (no run started) | **the most recently active session under that anchor** | 0 |
| **task-type** | start a run | **a newly created session** (unless the macro explicitly specifies one) | one run |

**Why task-type defaults to a new session**: a long session repeatedly interrupted by the bot complicates the ledger shape (on-site spent six rounds fixing ledger shape),
and "work started by a macro" and "work I was just chatting about" mixed into one session leaves users unable to tell them apart.

**Why notification-type goes to the most recently active session**: the user is working right there; popping up in front of them is what makes it useful. A new session would turn "a reminder" into "yet another window".

---

## 8. Macro versions and criteria snapshots

A macro's identity is `macro:<name>@<version>`. Changing criteria = bumping the version, never editing in place.

Reason ([03](02-event-model-and-verdict.md) §17): **criteria must be snapshotted with the run**; otherwise, after a criteria change, past runs would
start to "fail by today's standard" —— you would be **rewriting history**.

⇒ A subscription stores `macro:<name>` (follows the latest version), but **a run that already ran records the full criteria text of the `@<version>` of its time**.

---

## 9. How small the simplified version shrinks because of this

Against the four small cells in [04](01-decision-and-feasibility.md) §12:

| The original four cells | after the macro model |
|---|---|
| ① rule table (four cells + scope + budget) | **split into two smaller things**: the macro catalog (a code constant) + the subscription table (`(user, anchor, macro, params, enabled)`) |
| ② predicate evaluation + edge/state distinction | **only** "`state` enum comparison + edge/state distinction" **remains**; **no expression evaluation** |
| ③ lineage | **unchanged** (`trigger_kind` into the predicate + depth cap) |
| ④ visibility surface | **unchanged** (and one more cell: `skipped for budget`) |

⚠ **One honest sentence**: what macros cut is the "**user-writable rule language**" and the "**permission model**", **not the execution mechanism**.
Evaluation, edge, lineage, visibility —— not one of them can be missing ([04](01-decision-and-feasibility.md) §14, same discipline).
Reading "macro" as "so the implementation became simpler" is wrong; what it simplifies is **what must be designed**, not **what must run**.

---

## 10. The first draft of the macro catalog is already written

**Every section of `AGENTS.md` is a macro draft.** That is not documentation, that is requirements.

And it splits into two classes automatically, with different anchors:

| Class | Example | Anchor | Executor |
|---|---|---|---|
| **user macros** | end-of-day check (git light red/yellow), dependency updates, daily reports | catalog / user | that FDE's own container |
| **ops macros** | post-deploy digest check, certificate expiry, account-pool occupancy, version drift | repo / service / port | one designated FDE (or ops' own) |

⚠ **There is no "anchorless macro".** Ops macros look most like "things the platform just does itself", but each is still anchored to a concrete object,
and execution still lands inside one concrete FDE —— otherwise nobody runs it and nobody pays the tokens (same rule as [02](02-event-model-and-verdict.md) §6.2).

---

## 11. Three risks (specific to the macro model)

| Risk | Shape | Defense |
|---|---|---|
| **macros rot** | written once, criteria go stale, nobody re-validates them | macros live in code ⇒ they ride CI; criteria must be pinned to named cases ([03](02-event-model-and-verdict.md) §16); macro hit rate goes on the visibility surface |
| **the macro catalog turns into a "feature list"** | after 20 macros, people demand composition, conditions, an editor | §4.3 no-composition + §4.1 branches moved forward into the enum. **Break these two and you are back to n8n** |
| **users turn everything on but the budget cannot cover it** | the UI shows "enabled" while in fact everything is blocked | the §6 mismatch warning + `skipped for budget` must be visible |

---

## 12. The first macro worth designing: end-of-work reminder (git light)

> ⚠ **This section is a superseded old proposal, kept as a record of the decision process.**
> On 2026-11-08 the decision-maker settled on **v1 doing only E1 + E5** (see [05](05-first-macros.md) §2);
> the end-of-work reminder (E2) is **deferred, kept on the books**. Do not build the first step from this section.

It is chosen over "upstream release" because what it validates is **the pipeline**, not **the money**:

| Cell | Value |
|---|---|
| `anchor_type` | catalog |
| `on_state` | `gitlight: uncommitted` (🔴) or `unpushed` (🟡) |
| `action` | notification-type: deliver one sentence into the catalog's most recently active session (attaching repo name + light color + a hint to "let the AI wrap up") |
| `criteria` | `git status --porcelain -uall` is empty ∧ when there is a remote, `HEAD == refs/remotes/<r>/<br>` (**exactly `gitlight.js`'s existing criteria, zero additions**) |
| `budget` | 1 time per catalog per day |

Four reasons:

1. **The criteria already exist** (`gitlight.js` already implements the red/yellow/green/⚪ tri-state judgment and all the traps: `-uall` must not degrade to `-uno`, `--no-optional-locks` must come before the subcommand, a worktree's refs live in `commondir`).
2. **Cost is nearly zero**: notification-type, starts no run; most of the time it does not fire.
3. **It plugs a hole the decision-maker has already acknowledged**: D9 explicitly wrote "notification surface first, the light comes later"; the light is already up (#359 P0a/P0b),
   but **"commit when finishing work" still only has a notification surface to this day, with no executor at all**.
4. **It validates the whole chain**: source (gitlight) → shadow table (catalog state) → predicate (red/yellow) → edge/state → action (delivery) → lineage (`trigger_kind`) → visibility (how many hits, why it did not fire).

The second one, "upstream release" (task-type + semantic source + real money), comes next, validating the run side and the budget side.

---

## 13. Still undecided

| # | Question | My leaning |
|---|---|---|
| 1 | is the subscription's **scope** a catalog or an account | **catalog / account** (§4.2 three layers). A session is only a delivery target, not a fact object |
| 2 | macro content in code or in the DB | **code** (§5). Price: adding a macro must ship a release |
| 3 | over quota: silent backoff or queueing | **silent backoff + visible accounting** (§6); plus `quiet_hours` |
| 4 | first macro: "end-of-work reminder" or "upstream release" | **end-of-work reminder** (§12) —— validates the pipeline without burning money |
| 5 | **default quiet hours for notification-type macros** | 22:00–08:00 (UTC+8); inside the window items queue and then **merge into one delivery** |
| 6 | **how destructive macros (ones that change data) are switched** | disabled by default + human confirmation attached before every execution ([07](04-scenarios.md) §3) |


---

**Part 2 · Capability catalog: which events we can offer, which actions, and how parameters get set**

---

> Status: feasibility (2026-11-07). This is the macro's **vocabulary** —— [06](03-macro-model-and-catalog.md) says a macro has five cells; this document fills three of them
> (`anchor_type` / `on_state` / `action` + parameters) into a **closed list**.
> The criteria cell (`criteria`) is not in this document; see [03](02-event-model-and-verdict.md).

**How to read**: the "is it there now" column has three tiers —— **there** (wire it directly) / **half there** (parts exist, one layer missing) / **needs building**.
Every cell must answer "does it exist today", otherwise it is design out of thin air.

---

## 14. Event tables (**five**)

### 14.1 The criterion: would some person, unaware of this, **make a wrong decision**

Sharper than both "is there a state" and "can the platform fix it itself". Run everything through it:

| # | Event | Fact object | `state` enum (closed) | Idempotency key | Is it there now | Wrong decisions if unaware |
|---|---|---|---|---|---|---|
| E1 | **run terminal state + silence** | `run:<id>` | edge: `completed` / `failed` / `capped` / `aborted` / `persistence_failed` / `guard_unverified`; state: `silent` (the threshold is a macro-template parameter, not a state, §14.8) | `run:<id>`+state | **there** | thinking it is still running, or thinking it succeeded, or thinking it is still alive |
| E2 | **end-of-work light** | `dir:<path>` | `uncommitted` / `unpushed` / `never_fetched` / `no_remote` / `no_commits` / `synced` / `grey` | `dir:<path>`+state | **there** | thinking work is done when in fact nothing was committed/pushed |
| E3 | **port reconciliation** | `port:<n>` | `assigned_not_listening` / `listening_not_assigned` / `duplicate_in_dir` / `stale` | `port:<n>@<pid>` | **there** (merged from two tables, §14.3) | thinking the preview works when it actually will not open |
| E4 | **service certificates** | `service:tls` | `expiring_30d` / `expiring_7d` / `expiring_1d` / `not_yet_valid` / `host_not_covered` / `chain_incomplete` (+ `expired` only as an objective depiction, see §14.4) | `service:tls`+state | **there** (§14.4) | see the silence-degree table in §14.4 |
| E5 | **clock** | `clock:<date>` | `tick` (state-type: today has not ticked yet and the scheduled time has passed) | `clock:<date>` | **needs building** (very small) | thinking the check already happened |

**Five events, four already there.**

⚠ **The "event list" ≠ "the v1 macro catalog"**: the former is "what the platform can observe" (5 of them), the latter is "which macros v1 ships".
**E4 is on the list, but v1 ships no macro for it** (reason at the end of §14.4). Do not read "kept on the list" as "it will be built".

### 14.2 E1 vs E2 (the easiest pair to confuse)

One sentence: **E1 governs "did it go right", E2 governs "was anything lost".** The two are orthogonal.

| | **E1 run terminal state** | **E2 end-of-work light** |
|---|---|---|
| fact object | `run:<id>` (one execution) | `dir:<path>` (one directory) |
| data source | `runs.status` + `termination.reason` | `git status --porcelain -uall` + read refs, compare shas |
| time nature | **edge**: it happens once at that instant and never changes after | **state**: it changes at any time (edit one file and it goes red) |
| what it answers | was this job **actually done** (judged by the judge? stopped? round cap?) | is this directory's work **backstopped by git** |
| whose work it covers | covers only the **agent**'s changes | covers **everyone**'s changes (including your own hand edits) |
| carries its own timing? | ✅ it tells you itself "I ended" | ❌ **needs a sampling moment** (see below) |

**Key: `run` ending ≠ the light going red.** None of three situations turn it red: the agent only read without changing; the agent changed things and committed by itself; the agent changed things and you had already pushed.
Conversely, **a red light does not imply a run just ran** —— it may be files you edited by hand yesterday.

#### Why neither can be cut

| Keep only E1 | Keep only E2 |
|---|---|
| never know "whether the work was backstopped". **This is exactly the reason #359 D9 was green-lit**: real-machine measurement showed the agent saying "done" while the file was not committed | never know "whether this job went right". A green light only means "no uncommitted changes" —— **an empty commit can also make the light green** |

#### The most valuable thing is the **combination**, not either one alone

```
E1 hits judge_done (looks successful) + E2 hits uncommitted (light red)
  ⇒ "the agent said done, but the work was not backstopped"
```

This is a failure shape that really happened on-site, and one that neither event shows on its own.

#### The timing problem (this decides how E2 is used)

E1 **carries its own timing** (the instant the run ends). E2 **does not** —— "the light is red" still holds one hour after the run ended, or a day later;
it is not "what just happened", it is "what state things are in now". So E2 has two usages:

| Usage | Where the timing comes from | Suits |
|---|---|---|
| **A. attach after the run terminal state** | reuse E1's timing (take a look at the light when the run ends) | "the agent says done → I verify whether it really committed" |
| **B. scheduled check** | needs E5 (clock) | "look at all catalogs every day at 18:00" = the real **end-of-work reminder** |

⚠ Usage B means **E2 alone cannot form a macro**; it has to pair with E5. This is also why E5 (clock) is not a dispensable fifth one ——
**it is the timing source for all "state-type events"**.

### 14.3 E3 port reconciliation = one event merged from two tables (not two)

| Input | What it answers | Source |
|---|---|---|
| `port_allocations` (the port pool) | which range the platform **allocated** | `previewpool.js` / #256 endpoints |
| `port_observations` (observations) | what is **actually** listening in the container | `port_observations` (#352, 45s freshness window) |

**What is valuable is the difference between the two**, not either table alone. `assigned_not_listening` is exactly "you were handed 22000, but you listen on 3000"
—— which is the same finding #352 already computes: "the same directory open on two ports at once most likely means two versions coexisting".

⇒ two inputs of the same event; listing them apart makes people think two features are needed.

### 14.4 E4 service certificates: one object, **seven states**, four of which are silent

I once demoted certificates to "a cron is enough", reasoning "there is only one, and ops can watch it themselves".
**That reasoning rested on the false premise that "an expired certificate is visible".**

The real state surface (`tls-cert.js`'s server-side machine codes + `verifyLiveCertificate`'s handshake verdict + the expiry buckets computed by the frontend):

| state | criterion | **silence degree** | who gets woken | can it be a macro |
|---|---|---|---|---|
| `expired` | `notAfter <= now` | **low** (hard browser warning, everyone notices immediately) | admin | ✅ but the lowest value |
| `expiring_1d/7d/30d` | 1–29 days left, **three buckets** | **high** (29 days left, nobody looks) | admin | ✅ **only lead time means anything** —— re-issuing after expiry takes time |
| `not_yet_valid` | `notBefore > now` | high | admin | ✅ |
| `host_not_covered` | `coverage.covered=false` | **extremely high** (installed but not in effect) | admin | ✅ |
| `chain_incomplete` | verify `mismatch` + `reason:'chain_incomplete'` | **extremely high** (#462 as a living specimen: the page reports live ✓, the client's strict validation gives **error 21**) | admin | ✅ |
| `not_reloaded` | verify `mismatch` + `reason:'fingerprint_mismatch'` | **extremely high** (file replaced but Traefik did not reload, stepped on it in §8.94) | **the platform** | ❌ the platform can fix it itself (rewrite `tls.yml`) ⇒ built-in alert |
| `unverifiable` | verify `unreachable` | — | nobody | ❌ not knowing ≠ broken |

**So "certificate expiry" is an event, but it is the least silent of the seven.** What actually needs the framework is
`chain_incomplete` / `host_not_covered` / `not_yet_valid` —— **every signal says fine, only strict validation says not**.

**The action can only be "notify", never "replace the certificate"**: replacing needs a human to supply the new certificate (where would A10's `certPem`/`keyPem` come from?).
⇒ the certificate macro can only be **purely notification-type**: zero runs, zero cost, zero destruction.

**Disposition (decision 2026-11-07): keep it on the event list, ship no macro for it in v1.** Four reasons:

1. **Once it really expires, it is already meaningless** —— `expired` is only the objective depiction of "already broken"; **it must not be any macro's `on_state`**.
   The only useful thing is lead time (`expiring_30d/7d/1d`), and lead time is just a scheduled reminder.
2. **The action is only notification, no judgment** ⇒ one cron + one email would do it; **the macro framework is not needed**.
3. **Waking an agent to handle it is unnecessary**: the agent cannot replace the certificate (it cannot get the new private key); all it can do is "check again",
   and that checking itself is already `verifyLiveCertificate`'s job.
4. It has **no connection** to v1's concrete scenarios (end-of-day / completion / ports / daily reports).

⚠ But record one standby value: **it is the only one of the five sources where "the criteria are all there, zero new code, and even the silence degrees are already computed"**.
When you later want to verify "is the macro engine pipeline through" (event → criteria → action → visibility), it is the cheapest target ——
no fabricated data, no waiting for runs, and it cannot hurt anyone's project by mistake. **Do not read this as a schedule slot; read it as a tool in the box.**

### 14.5 ⚠ State-type events must come **in buckets**, and the bucket is part of the idempotency key

`expiring` is a **state**, not an edge: 29 days left, 28 days left, 27 days left are all "about to expire".
If the idempotency key were only `service:tls@expiring`, the consequence is a choice of two evils:

- send once a day (treat `(source, object_key, state)` as an edge when it is actually a state) → the user switches the whole feature off after three days
- send exactly once (the idempotency key works) → then no more reminders until it expires

⇒ **State-type events must be bucketed** (`expiring_30d` / `expiring_7d` / `expiring_1d`); each bucket fires once.
The same rule applies to every state-type source: the end-of-work light (already discrete states), port reconciliation (discrete states), clock (bucketed by date).

### 14.6 Two kinds that do not enter the event table

**① The platform's own failures —— built-in alerts, not configurable, not dismissible**

| Item | Who should handle it |
|---|---|
| session bricking (`invalid_messages`) | **platform**: the read-side fold is fixed (#351/#352); stock rows are repaired per the inspection handbook (backup + human approval) |
| queued input stuck at `delivering` | **platform**: `CLAIM_STALE_MS` re-claim semantics already exist (#370) |
| lease expiry / reschedule exhausted | **platform**: the reaper already does this, `attempt_killed` is already visible (#288/#292) |
| container image drift | **platform**: `reconcile`'s job |
| certificate `not_reloaded` (right on disk, stale in production) | **platform**: rewrite `tls.yml` and it is fixed (§14.4) |

**Making an event out of something the platform should fix itself means shifting the platform's responsibility onto users.** And the event table turns into a bug list (infinitely long).

**② Not doing it now**

| Item | Why |
|---|---|
| **preview missing pieces** (`preview_miss_stats`: which extensions hit 415/413) | it is a **statistic**, not a state; it answers "what formats should the product support", and **nobody would make a wrong decision for lack of it** (if it cannot open, users see that themselves). The admin console already has a page for it |
| **upstream release** | a one-off ceremony, does not repeat; and it needs a semantic source (explicitly not done in the simplified version) |
| **app unhealthy** (listening but returning 5xx) | the apps in the current projects are **all development environments**; a dev server restarts on every save ⇒ it would become a false-positive machine |

⚠ **A lesson (worth recording on its own)**: my first version listed 12 events, **nine of which were dug out of the code**
(`gitlight.js` / `tls-cert.js` / `port_observations` / `preview_miss_stats` / `previewpool.js` …).
**A list started from "what exists in the system" will always let platform failures and statistic numbers sneak in.** The right order is the reverse:
first ask "who needs to be woken up", then go look whether the code can compute it.

### 14.7 One source can have both "edge states" and "level states"

E1 above lists only terminal states (edges). But "run stuck and not talking" is also a state of `run:<id>`, and it is not terminal:

| state | kind | criterion | who is waiting |
|---|---|---|---|
| `completed` / `failed` / `capped` / `aborted` … | **edge** | the moment `runs.status` is written | whoever wants to know "has it ended" |
| `silent` | **level** | `now - max(run_events.ts) > threshold` | whoever wants to know "is it still alive" |

The difference is **not in the source, it is in the evaluation mode**:

- **edge**: fires once when the source writes; the idempotency key never matches again afterwards
- **level**: evaluated periodically by the evaluation loop, counted once on entering and once on leaving the state

⚠ **The only cost of mixing them**: a macro's `on_state` must know which class it is waiting on.
⇒ in the macro definition, `on_state` must be annotated with `edge` / `level` next to it (see [10](05-first-macros.md) §3).

⚠ **General law: a level-type macro's threshold must be smaller than the threshold of the upstream mechanism that changes that state.**
Otherwise the upstream acts first → the state resets → the macro never fires. Example: the silence alert must be < `ERIX_AGENTD_WATCHDOG_MS` (300s),
otherwise the truly-dead-worker category is all eaten by the watchdog ([10](05-first-macros.md) §4.3).

⚠ **Which clock you measure "silence" with matters a lot**: IPC and `run_events` are two different measures.
While a `shell` tool runs, a `shell_liveness` heartbeat is sent every 30s (`worker.js:593-603` states outright that it must never go through emitEvent)
⇒ during long commands **IPC keeps flowing while `run_events` gets not a single row**. What users perceive as "no feedback" is the latter.

### 14.8 A source's **buckets** and a subscription's **thresholds** are two things (do not mix them)

Both are "bucketing", but one belongs to the source and the other to the subscription:

| | the source's **buckets** | the rule's **thresholds** |
|---|---|---|
| example | certificates `expiring_30d` / `7d` / `1d` | the silence alert's `threshold: 15m` |
| who decides | **the platform** (written into the state enum) | **the macro template** (set by admins, users cannot change it in v1) |
| why | it is **a boundary of world facts** (expiring in 30 days is objective) | it is **a rule parameter** (how long counts as stuck varies by scenario) |
| idempotency granularity | `(anchor, criterion, bucket)` | `(subscription, anchor, criterion, bucket)` |
| consequence | three buckets ⇒ three reminders | one subscription ⇒ one reminder |

**Criterion: changing it changes "what state the world is in" ⇒ the platform decides; it only changes "when to wake me" ⇒ macro parameter.**

⚠ **Counterexample (must be avoided)**: baking the threshold into the state (`silent_10m` / `silent_30m`) ——
every new N filled in creates a new state that **nobody has reviewed**; the idempotency keys become unenumerable and tests cannot exhaust them.
⇒ The correct shape is `state = silent` (one value) + `threshold` (a parameter).

---

## 15. The action table (what the platform can do)

> ⚠ All 12 actions in this section **are about "doing things"**, not "fixing themselves". The self-fixing actions (rebuild the container / change the certificate / change the LLM binding)
> are in the table because they are legal for **ops macros** (E3 certificate expiring → A10 replace the certificate), not because they are platform self-healing means.

| # | Action | Type | Parameters | Is it there now |
|---|---|---|---|---|
| A1 | **deliver one sentence into a session** | notification | `session` (anchor resolution) / `text` (template) / `role` (default `user`) | **there** (`postMessage`) |
| A2 | **create a new session** | notification | `cwd` / `title`(≤200) / `model`(≤100) / `origin` | **half there** (`createSession` has the first three, **no `origin`**) |
| A3 | **start a run** | task | `cwd` / `task` (template) / `maxRounds` / `session` (new or reused) | **there** (= A2 + A1 + queue) |
| A4 | **send an email** | notification | `to` (**enum**, see §15.2) / `subject` / `text` (plain text) | **half there** (`mailer.send({to,subject,text})` exists, used only for verification codes; missing the "notification" path and templates) |
| A5 | **in-site notification** | notification | `user` / `title` / `body` / `link` | **needs building** (small, but needs a UI landing spot) |
| A6 | **platform writes a file** | notification | `path` (template, restricted to `~/reports/…`) / `content` (= the run's `final_text`) | **needs building** (small; the platform is not bound by the jail, see [08](06-execution-and-recovery.md) §1) |
| A7 | **stop a run** | control | `run` / `reason` | **there** |
| A8 | **rebuild the container** | ops | `fde` / `image`(digest) | **there** (`provisioner`) |
| A9 | **issue preview tickets** | ops | `allocation` / `ttl` | **there** (`/api/me/ports/batch-tickets`) |
| A10 | **replace the certificate** | ops | `certPem` / `keyPem` / `confirmDomains` | **there** (`PUT /api/admin/tls`) |
| A11 | **change LLM binding/allowlist** | ops | `fde` / `models[]` / `budget` | **there** (`/key/update`) |
| A12 | **write a profile entry (note)** | notification | `scope` (**today only `sessionId`**) / `key` / `text` | **half there** (missing `user` / `dir` scopes) |

### 15.1 What the three "types" mean

| Type | starts a run? | cost | must failure be announced |
|---|---|---|---|
| **notification** | ❌ | ≈0 | silent failure is acceptable (it produces no value itself, it only carries messages) |
| **task** | ✅ | one run | **must notify** ([08](06-execution-and-recovery.md) §6) |
| **control/ops** | ❌ | ≈0 | **must notify** (what it changes is system state) |

⚠ This is not a classification fetish: **"a failed task-type action must speak for itself" is the only defense against the fourth silent-death mode in [08](06-execution-and-recovery.md) §6**.

### 15.2 Parameters may only use six types (this is the price of "no rule language")

| Type | Constraint | Example |
|---|---|---|
| `enum` | closed values | `to` / `model` / `role` |
| `path` | must land inside the jail or the userspace allowlist, and **`..` is not allowed** | `cwd` / `path` |
| `int` | with bounds | `maxRounds`(1–100) / `ttl`(≤600) |
| `duration` | `Ns`/`Nm`/`Nh`, capped | `quiet_hours` / `jitter` |
| `text` | length cap + **may only reference allowlisted variables** (§15.3) | `text` / `subject` / `title` |
| `email` | **selectable from an enum only**, free-form input not accepted | `to` |

### 15.3 Template variable allowlist (**this is the only little language; it must stay tiny**)

```
{{anchor}}     // anchor's readable name (catalog name / repo name / port number / session title)
{{state}}      // the literal value of the state that just matched
{{evidence}}   // evidence summary (given by the source, plain text, ≤500 chars)
{{date}}       // local date (UTC+8, YYYY-MM-DD)
{{run_id}}     // the run that triggered this action (task-type only)
{{url}}        // a clickable landing spot (preview URL / admin console link)
```

**No conditions, no loops, no functions, no arithmetic.** An unrecognized variable ⇒ **render failure + one recorded entry**;
never output `{{xxx}}` verbatim (that would leak internal variable names to users).

⚠ **The recipient must be an enum** (`当前用户` / `管理员` / `自定义白名单` —— current user / admin / custom allowlist); **freely typed email addresses are not allowed**.
Otherwise "one macro" = "one mail-sending machine", and anyone in this system who can write a rule could use it.

---

## 16. Three boundaries that must be decided together

| # | Boundary | Why |
|---|---|---|
| 1 | **actions must be reversible or explainable** | `A8` rebuilding a container **interrupts the run in flight**; `A10` changing the certificate can lock yourself out ([#462](04-scenarios.md)). ⇒ such actions need `destructive: true` + disabled by default |
| 2 | **actions may not write to external systems** ([05](01-decision-and-feasibility.md) §18.1) | the boundary is "whose channel is it": `A4`/`A5`/`A6` go through the platform's own channels ⇒ fine; commenting on GitHub ⇒ not allowed |
| 3 | **`criteria` may not be empty while declaring success** | notification-type actions (A1/A4/A5/A6) **have no criteria to begin with**, and that is fine; but **task-type (A3) must have criteria**, otherwise "ran to the end" = "succeeded", and that is `no-op-claim` |

---

## 17. Coverage self-check: 5 events × 12 actions

| Fact object | Events usable | Actions usable |
|---|---|---|
| `run` | E1 | A1 A4 A5 A6 A7 |
| `dir` | E2 E3 | A1 A3 A4 A5 A6 A12 |
| `port` | E3 | A1 A3 A4 A5 A9 |
| `service:tls` | E4 | A4 A5 |
| `clock` | E5 | A3 A4 A5 A6 |

**≈20 legal combinations** (the E4 row is **legal on the list but not shipped in v1**, see the end of §14.4). This is the hardest evidence for "no rule language needed" —— 20 combinations,
each one can be written as a named macro, tested on its own, and mutation-verified. An expression language at this scale would only add opacity.

⚠ **Note that "session" is not in this column**: it is **not a fact object**, it is a **scope** (which of my things I allow this macro to watch)
and a **delivery target** (where notifications land). The facts are `run` / `dir` / `port` / `service:tls` / `clock`.

---

## 18. So the full answer to "how do parameters get set"

Close with the two examples the user gave:

```
macro: task done → send email
  anchor_type   // user (scope = all my sessions)
  on_state      E1: run.completed
  action        A4 // send an email
    to          enum: current user         ← not a free email address
    subject     text: // "[{{anchor}}] task done · {{date}}"
    text        text: // "{{evidence}}\n\nsee: {{url}}"
  criteria      // (empty —— notification-type needs none)
  budget        max_per_day 20 / quiet_hours 22:00-08:00
  notify_on_failure  true

macro: daily check-in → open a new session to run the job
  anchor_type   // user
  on_state      E5: clock.tick
  action        A3 // start a run
    session     // new (title = "{{date}} daily check", origin = macro:daily-check)
    cwd         path: ~/projects/<project>   ← chosen at subscribe time, not a template variable
    task        text: // fixed task description (template)
    maxRounds   int: 16
  criteria      // see [07](04-scenarios.md) §6 criteria ②③
  budget        max_per_day 1 / jitter ±10m
  notify_on_failure  true
```
