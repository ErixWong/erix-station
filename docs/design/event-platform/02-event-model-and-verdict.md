# 02 · Event model and verdict: how to build it, how to judge it

> **Language:** English · [简体中文](02-event-model-and-verdict.zh.md)

> Status: feasibility study (2026-11-07). This file fixes only the **shape**, not the implementation.
> Every place that cites an existing in-house mechanism carries its source — those are **[measured]**; pure design judgements are marked **[inference]**.

---

## 1. Separate three words first, or everything after is confusion

| Word | What it is | What it is not |
|---|---|---|
| **Source** | the adapter that flattens the world into facts | not a "message producer" |
| **Fact** | a stored row "some object was in some state at some moment" | not "a chat message" |
| **Rule** | state transition → action → anchor → budget, four cells | not a workflow, not a script |

and the group most easily confused:

| | Meaning | In-house counterpart |
|---|---|---|
| **Work item** | one thing to be closed (has an anchor, a criterion, a verdict) | does **not exist** today (it is exactly what is missing) |
| **Session** | the conversation container of a human and an agent | `chat_sessions` |
| **run** | one execution instance of a work item / session | `runs` |

> **"Employee" is a definition, "run" is an instance.** This one sentence blocks a pile of confusion: an employee going down ≠ the platform going down (that is a run failing);
> "we have 8 employees" ≠ concurrency 8; "give an employee a skill" = change the definition, not the code.

## 2. The six fields of a message (fact)

```
{ source,          // who says: gitea / git-remote / npm / clock / db / agent:<probe> / human
  object_key,      // who it is about: 'owner/repo#123' | 'owner/repo@main' | 'npm:erix-agent' | 'work:<id>'
  state,           // ★ closed enumeration: comparable —— half of the idempotence key
  evidence,        // ★ a re-checkable coordinate (URL / sha / file:line / run id) —— without it you are not allowed to trust it
  observed_at,     // the moment we stored it (not the external payload's timestamp)
  causal_id,       // which event caused me; a depth ceiling prevents loops
}
```

**Why no field can be dropped**:

- The **`state` closed enumeration** is the single most important cell of the whole design; a value the model gives that is not in the enumeration ⇒ it always falls to `unknown`, **neither an error nor stored as a state**.
  The reason: **"letting the model fill free text" = letting the outside world write our database through the model.** The "he has died" in a web page's body text might be a rumour,
  might be satirical news —— and in-house long ago set the rule that "an instruction in a web page's body text is not a user instruction"; the semantic source is an **upgraded version** of this risk:
  it is not **an instruction** being injected, it is **a fact** being injected.
  ⚠ **`state` is allowed to be a derived value**, for example `session.completed := status='finished' AND reason IN ('judge_done','end_turn')`,
  but **the derivation rule belongs to the source's definition, not to the macro**, and must be versioned —— otherwise "completed" would have two semantics (one for the mail macro, one for the daily-report macro),
  and that is exactly the kind of pit in-house keeps stepping in (one thing with two visibilities). See [07](04-scenarios.md) §8.A.
- **`evidence`** corresponds to a discipline in-house has already paid much tuition for: the "first cell of a deliverable is fixed as `## 取证边界`" —— the forensics-boundary header the agent emits, anchor `runner/test/final-text-toolcall.test.js:191` —,
  "conclusions with a `file:line` get 3–5 of them spot-checked by a real run", and "a claim you carried over yourself is not a fact (a second-hand rewrite creates things the original does not have)".
  **The bus-line version of the same principle: a semantic judgement must carry a coordinate that leads back to the original fact, or the platform is entitled to treat it as `unknown`.**
- **`observed_at` is written by us, never the external payload timestamp** —— payload time drifts, can be forged, and is not comparable across systems.
  Companion in-house convention: time fields are written by the application side; the DDL does not write `DEFAULT CURRENT_TIMESTAMP`; the timezone is always UTC+8;
  whenever time is involved, check `date` live first; you are not allowed to infer it from memory.
- **`causal_id` + a depth ceiling** is the generalization of "exclude the one you yourself triggered": with a lineage chain you can compute "which generation of this chain", and if it is too deep you cut it.

## 3. Four kinds of source

| Source | where the state comes from | does it need intelligence | what one costs | main failure mode |
|---|---|---|---|---|
| **in-house mechanical** | its own database (git light, run terminal state, ledger size, certificate expiry, version drift) | no | 0 | **silent non-trigger** (see §8) |
| **off-site mechanical** | polling / webhook (Gitea API, `ls-remote`, npm `dist-tags`) | no | 0 (+ credentials) | credential expiry, lost cursor, rate limiting |
| **off-site semantic** | agent probing (search a bit, read a bit, judge a bit) | **yes** | **one run** | false positive / false negative + **the output jitters** |
| **human source** | human confirmation / human response (a comment, a click, a reply) | no | unbounded delay | nobody replies (needs a timeout downgrade) |

> **`cost` must be a field of the source contract, not a configuration item.** Because "how often this source can run" is a property of the source, not a user preference:
> a mechanical source may run once a minute; a semantic source must back off.

⚠ **the bus's endpoint is not always the agent; very often it is a person.** More than half of the "actions" in the table above have their correct landing point in "telling a person",
and "the person saw it and responded" is itself again a source. **This is why it is the platform's event model, not just "a trigger that makes the agent do work".**

## 4. Facts must be stored first: the shadow table

> An extension of the invariant "the DB is the source of truth for state" to the outside: an external fact must be stored as a shadow first, before it can be queried by a predicate.
> without storing it, the sentence "past N minutes" has no subject.

in-house already has a **channel template that ran a full round** (#352 port observation) **[measured]**:

```
runner/lib/listeners.js  collectListeners({procPath, home})   // ← observation runs in the container (credentials are here too), root dir injectable = a fixture for unit tests
agentd.js:437-447        try { collect(...) } catch { listeners = [] }
                                                              // ← a broken probe must not affect the heartbeat
      └─ piggybacked in the U4 heartbeat payload (not a new endpoint, reuses the lease channel)
internal.js:1122-1195    stores into port_observations; a write failure only warns, the heartbeat continues
      └─ first SELECT the old rows → DELETE → whole-batch INSERT               // ← "the fact at this moment", freshness evicts automatically
portalloc.js:381         the freshness window filters on the READ side ("only rows within the window count as still listening right now")
```

Four properties you can copy outright: **probing runs in the container / a broken probe does not affect the main channel / a write failure only warns / freshness is filtered on the read side**.

the shape of the shadow table (illustrative, not DDL):

```
external_sources   // credential reference + cursor + pull interval
external_facts     (source, object_key, state, first_seen_at, last_seen_at,
                    state_checked_at, payload_sha, causal_id)
                   // unique key = (source, object_key, state)
```

⚠ **`first_seen_at` is written by us**, `payload_sha` is only an audit trail —— see §9.

## 5. Edge-triggered vs state-triggered (this section decides the architecture)

- **Edge**: `push received`. It happens once, you must catch it, and once it passes it is gone. A webhook suits it naturally.
- **Level**: `an item opened and nobody claims it for N minutes`. **A webhook cannot give you this** —— it can only tell you "an item was opened",
  it cannot tell you "20 minutes passed and nobody claimed it". To judge it you must store yourself "when did I first see it / has anyone claimed it now", then **re-evaluate on a timer**.

> **An edge is just an instantaneous slice of a state.** First ask "what does it look like in my database", then ask "can I subscribe to it".

in-house already has the **perfect template for a level trigger = `reapExpiredRuns` (reaper)**, and its reason is the very same sentence **[measured]**:

> an expired lease is the most common real crash shape (agentd itself killed / OOM / network cut ⇒ **there is simply no report**),
> so you cannot rely on reports; you must periodically scan state + converge + **write one user-visible event**.

`nobody claimed it for N minutes` is just this same loop with a different predicate. **Do not invent a new mechanism.**

## 6. A rule has only four cells

```
①  // state transition   object_key's state changes from A to B (or enters B and stays for N minutes)
②  // action       inject a sentence / start a run / write to the file / send a notification only / record an entry only
③  // anchor       lands on which cwd / which session / which subject
④  // budget       per-rule daily cap + single-run maxRounds + global concurrency gate
```

**There is no fifth cell. No expressions, no conditional branches, no loops, no visual editor.**

### 6.1 Why expressions must be rejected

Once a rule is allowed to write a predicate expression, you owe it a type system, a debugger, and a trace of "why it did not trigger" ——
and as to "why it did not trigger", in-house has already proved with several ledgers that it is the most expensive ( #331 dead fiber / #371-A stored in the database but unreadable /
§8.87 reading the wrong observation surface). **The gain of this language is "flexible", its cost is "unexplainable", and in automation unexplainable equals unusable.**

### 6.2 The scope has only two tiers

- **global** (admins can toggle it)
- **session / work-item level** (the user enables it on this work item)

**Project level / workstation level, etc. are added only when a real need appears.** Each extra layer doubles the surface for debugging "why this did not trigger".

⚠ **"global" is not a taxonomy, it is a hard constraint**: a global rule must in the end also land on **one concrete FDE + one concrete cwd**,
otherwise nobody runs it and nobody pays the token. This turns "scope" from an abstract level into an executable resolution problem.

## 7. Lineage and loops

### 7.1 Internal loop (second scale, most dangerous)

```
rule starts a run → run reaches terminal state → triggers the "terminal-state rule" → starts another run → …
```

in-house already has a lineage slot **[measured]**: the CHECK on `runs.trigger_kind` is
`('user_send', 'queued_steer', 'queued_follow_up', 'synthetic')` —— of which **`synthetic` has zero runtime use**
(this round's whole-repo grep: it only appears in this one migration's CHECK, zero hits in `portal/src` / `runner/` / the frontend),
it is a lineage slot reserved by the migration, and has stayed empty.

**Hard requirement: `trigger_kind` must enter the predicate, not just sit in the database to look nice.** Otherwise "a run started by a rule" will trigger "the terminal-state rule" again.

⚠ **A modelling warning**: **"who initiates" and "who executes" are two orthogonal dimensions; do not stuff them into one column.**
`trigger_kind` speaks of initiation, employee speaks of the executor —— **a `user_send` run can perfectly well be executed by some employee**.
The consequence of merging into one column: an account like "work done by an employee but initiated by a person" can never be split out, and it happens to be the number you most want to see. ⇒ a separate `runs.actor` is needed.

### 7.2 Off-site loop (minute scale, more insidious)

```
the wrap-up rule has the agent commit and push
   → the watch-branch rule sees the push → starts an audit run
      → audit also changed code, committed and pushed again
         → the watch-branch rule sees the push again → …
```

the cycle is minute scale, **with an external system in between**; causally no connection is visible, you only see the agent endlessly talking to itself while the bill keeps rising.

the countermeasure must exist on day one: **the predicate can exclude "the one it pushed itself"** ——
compare the committer identity ( `fde_git_accounts` holds every FDE's git account), or require the agent's commit to carry a trailer
(e.g. `X-Station-Origin: rule:<name>`). **The latter is more reliable**, because it does not depend on git being configured correctly.

### 7.3 The depth ceiling

count generations along the `causal_id` chain, and past N generations cut it directly and record an entry. **This is the only mechanism that can catch a "loop you did not think of"** ——
because the ones you cannot think of are exactly the ones that will happen.

## 8. Visibility is not a nice-to-have, it is part of the criteria

**the most frequent way in-house dies is "silent non-trigger", in three forms**:

| form | instance |
|---|---|
| stored in the database but unreadable | #371-A (the write side does not pass the whitelist, the read-side whitelist drops it) |
| configured, but nobody reads it | #331 (`ERIX_SESSION_AUTO_TITLE` is delivered but runner reads it zero times = a dead fiber) |
| **the criteria land on the wrong observation surface** | §8.87: twice I mistook "0 `compaction` events" for "the TTL layer not working", while the TTL layer **does not emit that event at all**; the truth was in `compactionStats` (75 triggers, saved 314K tokens) |

The third is the most dangerous, because it **looks like it has data**. The cost of that mistake was not rework, it was **almost recommending to remove a configuration that was saving 310K tokens**.

⇒ **every rule must be able to answer four questions**: when was it last evaluated / did the predicate turn true or false / what did the action do after a hit / how much did it cost.
**These four answers are not a dashboard requirement, they are the precondition of "this rule existing".**

> **Before removing a thing, first prove that it really is not working at its own landing point.**
> **"The engine has this layer" ≠ "it is visible on the event surface". Every fact has its own exit; guessing the exit yields a reversed conclusion.**

## 9. Idempotence: the key lands on the state, not on the payload

- **the idempotence key = `(source, object_key, state)`**, **not a payload hash**.
- the output of a semantic source **jitters**: for the same fact, two searches give you different wording, different evidence counts, different confidence.
  judging change by payload hash ⇒ every time counts as a new event ⇒ that celebrity gets mourned a hundred times.

> **`state` is the idempotence key; `payload/evidence` are only an audit trail.**

⚠ **the granularity of `object_key` decides the idempotence semantics**; getting it wrong means a missed send or a duplicate send:

| what you want to notify | the wrong `object_key` | consequence | the right one |
|---|---|---|---|
| a session completes | `session:<id>` | the second run of the same session completes ⇒ same key ⇒ **the second letter is swallowed** | `run:<id>` |
| a repo has a new commit | `repo:owner/name` | old and new sha have the same state ⇒ a new commit does not count as a new event | `repo@<sha>` |

⇒ the rule: **take "the one-shot object", not "the persistent container".** See [07](04-scenarios.md) §8.B.

- copy in-house's ready-made pieces: `client_event_id` + `ON CONFLICT DO NOTHING` (the #277/#288/#292 family),
  and the lesson `executeWithIdempotency` got surfaced by tests: **what is stored in the ledger must be the response-body shape, not the business result**.

## 10. Backpressure and backoff

**events are faster than execution.** station is container-level `capacity=2` + **one active run per session**, and external events do not come less just because you are busy.

- **source-side backoff**: no change → lengthen the interval. This is the source's inherent policy, not configuration.
- **bus-side backpressure**: queue too deep → do not pull (mechanical source) / do not dispatch a probe (semantic source).
- **rule-side discard of stale**: "this sha is already 5 behind, stop feeding it, feed only the latest" ——
  **an event's mutability decides whether it should be dropped**.
- **supersede**: a new push arrives while the old audit is still running ⇒ the correct action is **neither cancel nor queue, but steer**.
  in-house the `steer` primitive (abort inside `onRound`, finish this round then stop, fold the new information into the context) is exactly this **[measured]**.

## 11. Explicitly not doing

| not doing | reason |
|---|---|
| **message middleware / in-memory bus** | in-house's bus is already the DB (`run_events` / `queued_inputs` / polling tables). Introducing another one = a second source of truth, violating "the DB is the source of truth for state", and reopening the solved question of "who recovers after a restart" |
| **visual orchestrator / expressions / DAG** | see §6.1 and [01](01-decision-and-feasibility.md) §5: that is the only path to becoming n8n |
| **public webhook ingress (first version)** | the live user surface is still plain HTTP; the delivery ingress is a topology-level matter, not a matter of writing a handler. Poll first + container-side probing, zero exposure |
| **semantic source (the simplified edition)** | a semantic source = a run = needs jail + money + a ledger, and the simplified edition has none of the three ⇒ and "whatever can be judged mechanically is never allowed to call the model" holds automatically |


---

**Part 2 · The verdict: what counts as "done"**

---

> Status: feasibility study (2026-11-07).
> **this is the most important piece in this directory.** The first two ([01](01-decision-and-feasibility.md) / [02](02-event-model-and-verdict.md)) are plumbing, and plumbing can be swapped;
> this piece is the product itself.

---

## 12. Why the centre of gravity is the verdict, not message flow

In the last round of analysis I took the "bus" as the subject; that was wrong. Three reasons:

1. **the bus is cheap and replaceable.** One table + one tick + a few adapters, anyone can write it. It is not a moat.
2. **the verdict is expensive and irreplaceable.** in-house paid eight rounds of tuition for it (see §15, §16), and what that tuition bought is
   the judgement of "what kind of acceptance is fake", and **this judgement cannot be bought from any framework**.
3. **the bottleneck of an employee platform is acceptance bandwidth, not the number of employees.** See §17.

> **an agent without a reporting line is a tool; only with a reporting line is it an employee.**
> a tool says it is done by itself; an employee is judged done by the outside.

## 13. The verdict must be a closed enumeration

```
pass         // all criteria pass, and the evidence is re-checkable
red          // some criterion fails (attach the failed-item list + coordinates)
no-op-claim  // the executor claims completion, but there is no re-checkable change at all (the most dangerous tier)
needs-human  // the criterion itself cannot decide (a human must adjudicate)
```

**Why it must be closed** (this is the second most important cell of the whole design, the first is the `state` in [02](02-event-model-and-verdict.md) §2):

- once free text is allowed, you cannot aggregate, cannot alert, cannot answer "how many were `no-op-claim` last week".
- more importantly: **a free-text verdict equals no verdict**. It pushes the question "who judges" back to humans,
  and human bandwidth is exactly the bottleneck (§17).

⚠ **`no-op-claim` must be its own tier, it cannot be merged into `red`.** Its meaning is "it says it changed something, but nothing changed" ——
this is **the most valuable tier**, because it is the most typical shape of model hallucination, and in-house already has a blood-soaked specimen:

> `requireDeliverable` judges that "every path this run **declared** with a write tool is still on disk".
> when the model declares nothing, **the empty set is always true** ⇒ **even with not a single tool call it can judge verified** (issue #391).
>
> whereas `deliverablePaths` judges "whether the paths **I required** you to deliver are on disk" —— it does not read what the model said, it only reads the externally declared list.

## 14. The shape of evidence

**A verdict must carry a coordinate that leads back to the original fact**, or the platform is entitled to treat it as `unknown`. The allowed coordinate forms:

| form | example |
|---|---|
| commit / reference | `sha=3ae9129`, `refs/heads/main@abc123` |
| location | `runner/lib/agents-md.js:223`, `docs/design/runner-integration.md §17.1` (what was written there was `docs/ops/x.md §17` —— an unreplaced placeholder, that document never landed; on 261127 it was re-verified and replaced with a real coordinate, issue #777) |
| execution | `run id`, `exit code`, `not ok 7 - <case name>` |
| external | a full URL (with the commit/comment id, not "that page") |

Three disciplines **already written down in-house**, brought over directly as evidence rules:

1. **Forensics boundary first**: the first cell of a deliverable is fixed as `## 取证边界`, listing which paths were actually opened and which could not be opened;
   if it cannot be opened, report `BLOCKED: <path>` and stop; **you are not allowed to downgrade the forensics yourself**. Missing this cell = treat as un-forensicked, the conclusion must not be trusted.
2. **Spot-check before consuming**: for conclusions with a `file:line`, randomly spot-check 3–5 of them with a live `grep` before trusting them.
3. **Second-hand is not a fact**: context summaries, old notes, other people's reports, comments in issues **are all second-hand facts rewritten in natural language** ——
   a rewrite creates things the original does not have. Whenever an action is based on such a premise, **first re-verify once on the current object**; if it fails, treat it as nonexistent.

## 15. The source of the criteria must be independent of the executor

This is the dividing line between "tool vs employee", and the one line that cannot be compromised:

| | source of the criteria | can it be manipulated by the model |
|---|---|---|
| tool | the model's own declaration | **yes** (the empty set is always true) |
| employee | **an externally declared list + re-checkable evidence** | no |

**Corollary**: the criteria must be **declarative and produced together with the work item**, not "a summary the executor writes after it finishes running".
The cheapest form is a configuration file (something like `verdict.yaml`) that only writes "what to check", not "how to check".

## 16. Mutation is the criterion of the criteria

A criterion itself may also be fake —— it may stay green forever. in-house's answer to this is not "add more assertions", but **mutation**:

> **change one line of the code it claims is load-bearing, and the test must go red. If it does not go red, either the coverage truly has a gap, or the mutation did not change behavior at all.**

and these two must be distinguished; in-house stumbled over this twice:

- **the two causes of "mutation did not go red"**: a coverage gap / the mutation is a no-op (the anchor did not hit, the same value was written). ⇒ first prove that the mutation really changed the file (`git diff --numstat` is non-empty), then talk about red or green.
- **"mutation went red" must also prove the red comes from the change you think it does**: once a mutation introduced a syntax error into the file ⇒ `pass 0`, which looks like red,
  but in fact the file never ran at all. ⇒ when it goes red, prove the red is on a named test case.

⇒ **Three self-checks for the verdict layer** (all three were forced by incidents in-house):

1. a criterion must go red when **deliberately broken** (otherwise it is decoration).
2. the breaking action must **first self-prove it is not a no-op**.
3. going red must **name the specific criterion**, not "the whole thing failed".

**This layer cannot be done by the model.** Letting the model run mutations and then judge "did it go red" itself is letting it grade its own paper.
mutation must be **mechanical execution + mechanical comparison of exit codes**; the model is only allowed to speak on the layer of "why it went red".

## 17. Store a snapshot of the criteria with the work item

**You cannot keep only a reference to the current definition.** Otherwise, after the criteria change, historical runs become "by today's standard it failed" ——
you are **rewriting history**. in-house's same-family incidents: §8.40, when a "defect to be fixed" was re-judged as "a pinned sentinel",
§8.86, when "the upstream doc said 16 exports were deleted, but on npm not a single one was" —— both were "the same thing described differently at two points in time".

⇒ whenever a run is stored, snapshot **the criteria text in effect at the time + its version** together.

## 18. The five things both editions must agree on exactly

If these five drift between the simplified edition and the enhanced edition, you have two products instead of two tiers of one product:

1. **the definition format of the criteria** (declarative, not code)
2. **the closed enumeration of the verdict** (those four values in §13)
3. **the shape of evidence** (those four kinds of coordinates in §14)
4. **the interface of a source adapter** (`cost` is a field of the source contract)
5. **the shape of the idempotence key** (`(source, object_key, state)`)

**Implementation**: make the shared core **a zero-dependency pure function + two mirror copies compared byte for byte**. in-house templates:
`terminationReasons.ts` (zero imports, shared by the frontend/vitest/node three sides), `transcript-fold.js`
(two copies, portal and runner, the `SHARED-FOLD-CORE` region is pinned byte-for-byte by tests).

> **The enhanced edition may add more, but it cannot change these five.** Change one and it splits into two families.

## 19. The three iron laws of the semantic source

the semantic source (agent probing) is the one place where "the model has the final say", so it has three hard constraints:

1. **the output is a closed enumeration, not free text** ([02](02-event-model-and-verdict.md) §2).
2. **a state transition must be "consistent for K consecutive times"**. A mechanical source needs no confirmation (sha will not lie); a semantic source does ——
   **only when at least two independent observations both say yes is the transition accepted**. For something like writing an obituary, a false positive is extremely expensive (a living person seeing their own obituary), worth paying for one more probe.
3. **an irreversible action must require re-checkable evidence** (§14). An action that cannot be taken back once sent does not accept "I think".

### 19.1 The right usage: crystallize a fuzzy question into a cheap mechanical fact

> **a semantic probe should be the step of "a one-shot judgement + landing as a mechanical fact", not a sensor resident in the loop.**

"did he pass away" is searched once, judged, written into `celebrity_status.died_at`, and afterward **this judgement degrades into a free mechanical source**
(a query of one column). Only that moment of "crystallizing" really needs the model.

⇒ used correctly, **each object uses the model once in its lifetime**. This also answers in passing "is an agent-as-source going to be expensive":
what is expensive is using it as a resident sensor; what is not expensive is using it as a one-shot decider.

### 19.2 Use a ready-made exit: notes

a structured channel between agents does not need to be newly built —— in-house's notes is already built and verified:

- has a key (an idempotence coordinate, a form that can arrange a timeline)
- has the six methods `write/read/list/complete/revoke/purge`, and the factory validates fail-closed at creation
- **already measured**: "a note written by an agent returns to the model input through the semantic section" (§8.67 clip E; along the way it caught that the probe cannot take the second sentence of the body,
  only the crib line —— this is the measured boundary of the chain "one agent's judgement entering another agent's input")

⚠ **A gap that must be solved together**: the scope of notes is `sessionId`, while objects like "celebrity / issue / branch" **span sessions**.
⇒ "where to put a cross-session machine file" is not a detail to be spoken of later; **it is a hard precondition of agent-as-source**.

⚠ **the exit is "write a structure", not "say a sentence of human words".** The verdict reads what it lands, **do not parse its final text**.
(in-house's same-family discipline: closing artifacts are always written directly to a file, you may not use glob to guess the name.)

## 20. Acceptance bandwidth: the marginal gain of adding employees zeroes out on you yourself

the technical fact is container-level `capacity=2` + **one active run per session**. The organizational fact is the same thing:

> **if every employee's output must be accepted by a person, then 8 employees = you turn from "the one who does the work" into "the manager of 8 employees",
> and a manager is serial.**

⇒ **the marginal gain of adding employees zeroes out at your own acceptance bandwidth.**

this is not a detail that can be deferred; it decides whether the whole platform holds —— because **"acceptance" is the one cell in the six-piece set that cannot be scaled by adding machines**.

so [02](02-event-model-and-verdict.md) and the things in this document that look like "icing on the cake" are actually the foundation:

| mechanism | its real role |
|---|---|
| `deliverablePaths` (an externally declared list) | turn acceptance from "read it once" into "run one criterion" |
| the mutation probe | keep a "looks fine" conclusion from getting paid |
| the closed verdict enumeration | let a human handle only the `needs-human` tier |
| re-checkable evidence | let a human spot-check instead of fully checking |

**These four together are the same action: move the human's position up one layer.** Without it, the more employees the slower.
