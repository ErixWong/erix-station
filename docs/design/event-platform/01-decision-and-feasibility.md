# 01 · Positioning and feasibility: what it is, how much of it we build, how to prove it

> **Language:** English · [简体中文](01-decision-and-feasibility.zh.md)

> Status: feasibility study (2026-11-07). Every claim is labelled **[measured]** / **[inference]**.

---

## 1. The unit decides the product

| Platform | Unit of value | What it delivers |
|---|---|---|
| n8n | **one trigger** | one workflow |
| Dify | **one app / one conversation** | a capability other people use |
| Airflow / Temporal | **one orchestration** | a rerunnable job graph |
| **This platform** | **one work item closed with evidence** | **an outcome** |

This difference is not rhetoric, it decides the shape of the product: **the users of n8n/Dify are people who build things for other people; our users are people who find someone to do the work for them.**

## 2. The moat is not "being able to orchestrate", it is "being able to execute a criterion"

A node in n8n is **one API call**. An action on this platform is:

- **run the tests, trusting only the exit code + the `not ok N` naming the case**
- **read the `+` lines of `git diff` verbatim, reading the commit message is not allowed**
- **change one line of the code it claims is load-bearing, the tests must go red** (mutation probe)
- **a declared literal must be findable verbatim inside this tool return**

**These four things cannot be expressed in n8n / Dify — not hard, but the subject is missing.** They need a real machine with a shell,
a repo, a test framework and history. And that is exactly the composite of the three things station already has:
**the cage (L0) + the ledger (L1) + the verdict (this platform)**.

From this follow three things they cannot do structurally:

| | n8n | Dify | This platform |
|---|---|---|---|
| where the work runs | shared process | shared process | **the tenant's own container + jail + its own `/29`** |
| a real file system | ✗ | ✗ | ✓ (a real directory, real git, a real test framework) |
| the process record | execution log | message history | **the transcript ledger** (folding / compaction / termination semantics, honed over six rounds in-house) |
| money | per execution / seat | per token / seat | **the per-tenant virtual key injected at the edge + attributed to the work item** |
| the correctness criterion | "the node raised no error" | "the model returned" | **did the work land?** |

## 3. Where they are stronger than us (the honest version)

| | they win | we lose |
|---|---|---|
| integration breadth | n8n's hundreds of connectors | only Gitea / git / npm / the LLM gateway |
| time to get started | Dify: a usable bot in 20 minutes | needs a container + FDE + digest pin |
| determinism | n8n is deterministic, reproducible, cheap | random, expensive (the money of one run) |
| non-technical users | both can serve them | engineers only |

⇒ **where n8n is the right tool, do not use this platform**: hooking up a pile of SaaS, pulling data into a table on a schedule, sending notifications, approval flows — these already have a cheap and deterministic solution.
This platform should only show up where **a real machine + a directory with history + a criterion that can run tests** are needed.

## 4. The truly dangerous neighbours

Not n8n/Dify, but these two kinds:

1. **An autonomous coding agent + an issue queue** (the Devin kind). Our difference: self-hosted (code never leaves the intranet), multi-tenant cages,
   ledger and verdict discipline, our own LLM gateway (the cost is attributable).
2. **A platform team building its own "AI operations" out of Temporal + k8s jobs**. Our difference: **they first have to spend half a year building the cage and the ledger, we have already built them.**

⇒ The outward positioning should be "**a self-hosted, multi-tenant, criteria-checkable AI-employee runtime**" — the first half is a feature, the second is the only position where we can win.

## 5. Two roads that would turn us into them

| Temptation | What it would become | The defence line |
|---|---|---|
| **a visual orchestrator** (drag nodes, draw wires, conditional branches) | n8n | A rule has only four cells: **state transition → action → anchor → budget**, no expressions, no editor. Once there is an editor, you have to compete with n8n on connector count — that game is lost for certain |
| **Prompt management / model catalog / RAG productised** | Dify | LLM management serves only **"handing an employee a budget and attributing the cost"**. The criterion: *does this feature let users build things for other people to use, or get someone to do work for themselves?* |

⚠ The second one needs watching: station's existing LLM tab is already the seed of Dify.

---

## 6. The relationship to erix-station

### 6.1 Conclusion

> **station is the execution plane (it makes the work safe to run), this platform is the decision plane (it makes running worth it, and decides whether a finished run counts).**
> Not parent and child, not v1/v2, but **the two layers of one stack, each released independently, with the seam pinned by tests**.

### 6.2 Weighing the code (why it is "already the lower half") **[measured]**

`portal/src` is 25048 lines in total, by responsibility:

| Responsibility | Lines | Is it FDE-specific |
|---|---|---|
| execution substrate (provisioner / ipam / routes / tls / materializer / portalloc / preview / onboarding / offboarding) | 6120 | **no**, every agent platform needs it |
| transport layer (http / internal) | 6550 | no |
| identity and money (auth / llm / llm-gateway / llm-chat) | 2519 | no |
| work tracking (sessions / session-view / gitlight / queued-inputs / dirs) | 2955 | **partly yes** |
| the rest (cli / idempotency / ratelimit / mail / git-mint etc.) | ~6900 | no |

⇒ Only 12% smells of an "FDE development station", and the truly specific part of that is only a small patch (the anchor `cwd = ~/projects/<project>`,
the `gitlight` criterion, the preview port).

### 6.3 But "agent + container" is not one thing **[measured]**

The export surface of `portal/src/internal.js` = the container↔portal runtime contract, **52** in total, classified item by item:

| Category | Count | Examples |
|---|---|---|
| **genuinely general runtime** | **25** | `authenticateContainer` `claimRun` `releaseUndeliveredClaim` `releaseRun` `heartbeat` `reapExpiredRuns` `startReaperLoop` `setRunState` `broadcastStopRequest` `broadcastSteerRequest` `broadcastRevoke` `registerSseClient` … |
| **engine shape** | **23** | `putRound` `getTranscript` `recallTranscript` `putCheckpoint` `getLatestCheckpoint` `putSessionRound` `getSessionTranscript` `saveRunState` `loadRunState` `canonicalHash` `validateEventPayload` … **retired (issue #1347 slice B)**: endpoint/method deleted ⇒ valid internal auth gets 404 `not_found` (not 405/500); the `runs.run_state` column remains (host knob carrier) |
| **product shape** | **4** | `assembleTicket` `createApproval` `getApproval` `drainQueueAfterRun` |

The key fact: **those 23 are not "general storage", they are the shape of erix-agent itself** — of which 15
(9 transcript: `putRound` / `getTranscript` / `recallTranscript` / `putCheckpoint` / `getLatestCheckpoint`
and 4 session variants; 6 run-state) are **verbatim the interface of `TranscriptStore`**, moved over HTTP;
the other 8 (`canonicalHash` / `validateEventPayload` / `postEvents` / `sanitizeListeners` etc.) are the engine's event / snapshot / validation shapes.

⇒ Lift "agent" into the substrate and the substrate **knows about erix-agent**. Then it is no longer a substrate, it is an "erix-agent hosting platform" —
the name is not wrong, but **it cannot be called infrastructure**, because infrastructure's first property is not knowing its workload.

### 6.4 The real layering: two products, three layers

```
L0  runtime kernel   tenant · cage (jail) · network / ingress · lease / claim / heartbeat / reap · capability injection (virtual key)
                      // —— knows no engine, only that "some workload is claiming work, renewing a lease, asking for a capability"
L1  agent runtime    runs · transcript · termination · queue · run_state
                      // —— deliberately coupled to erix-agent (there is one engine, that is a decision, not a defect)
P1  erix-station     development station: projects · dirs · cwd anchor · git light · preview port
P2  this platform    work item · role · contract · criterion · source adapter
```

**Why L1 is not merged into L0**: the contract of L0 can be validated by a **non-agent workload**; L1 cannot — by nature it is "the ledger of one LLM tool".
Merging them into one layer amounts to declaring "the substrate can only run agents", and once that sentence is written into the documentation, wanting to run a crawler or a builder later means changing the substrate.

**Why L1 is not merged into P1/P2**: both products need `runs` and `transcript`, and copying one is a second source of truth.

### 6.5 The three hard invariants of this platform

1. **Zero credentials**: holds no git token and no LLM key, never connects to an external API directly. Probes that need credentials go through an in-container probe.
2. **Zero containers**: starts no container, never touches the docker socket. To execute ⇒ call the station API.
3. **Zero identity**: builds no login of its own. The people are station's people.

> **This is the invariant most easily broken**: once it grows its own login page, you have two identity systems, two permission systems, two answers to "what can this person see".

The dependency direction is therefore one-way: **this platform → station, never the reverse.** The moment the words "employee", "work item" or "criterion" appear inside station, the seam is gone.

### 6.6 Not extracting the substrate now: the reasons and the licence

**The three reasons for not extracting (each has an in-house precedent)**:

1. **One workload = no evidence of "general".** Both products run on the same engine today ⇒ the "general interface" of L0 has never been validated by a second kind of workload.
   This is the same kind of mistake as D8 (front-loading worktree complexity, then removing the whole block), #247, §8.85 (deliberately not passing the three new engine leaves).
2. **The cost of extraction is not in the files, it is in the contract.** In `internal.js` the general shapes and the engine shapes are **interwoven in the same export list**;
   `/api/internal/*` **carries no version marker at all** (zero grep hits this round). ⇒ Split it now and a broken contract would not ring, it would only fail silently.
3. **The release tax would triple.** Today one release: bump six files → main CI → tag → pull three images (GHCR **[measured]** hit-or-miss,
   the fde image at 422MB with a single layer at 0 B/s is the norm) → pin three lines → `docker rm -f` on five machines to rebuild. Three artefacts = three version lines, three digest pins.

**The licence for extracting (falsifiable)**:

> **L0 stands not on a second product, but on the first non-agent workload.**

The most likely one is **the probe container of an external source** (polling Gitea / `ls-remote` / npm `dist-tags`, holding credentials, **never calling an LLM at all**):

| | agent container | probe container |
|---|---|---|
| claiming work | claims a run, runs the tool loop | claims an observation task, makes one HTTP call |
| heartbeat | renews the lease + carries listeners along | renews the lease + carries observation results along |
| capability | the LLM virtual key | a read-only git token |
| storage | needs `TranscriptStore` (L1) | **needs nothing** |

⇒ The day a probe container can run on L0 alone is the day L0 is proven to be L0. Until then it is only "a part of L1 that got named early".

### 6.7 Being hosted under station is the right call for now

**Do not extract, but you can name it**. Two things that cost nothing and are reversible:

1. Write the L0/L1/P1/P2 topology into the documentation (this directory is exactly that), removing the recurring confusion over "which one is the parent project".
2. A machine-checkable ownership criterion: `claimRun`/`heartbeat`/`reapExpiredRuns` belong to L0, `putRound`/`getSessionTranscript` belong to L1.
   **Note that this criterion can only be judged per function, not per file** — that is the price of "the seam running through the middle of a file", admit it up front.

---

## 7. Two editions: the split axis is "the boundary between event source and the object acted upon"

### 7.1 Why the three-tier split is wrong

A cut like "lite / enterprise / enhanced" usually splits by feature, and the middle tier is forever "the enhanced edition minus features" —
**a product defined by subtraction has no reason to exist**. Two tiers are enough.

### 7.2 The split axis

| | **the simplified edition** | **the powerful enhanced edition** |
|---|---|---|
| events | **inside the system** (its own database / ledger / containers / certificates / ports / heartbeats) | inside the system + **outside the system** (git remotes, issues, npm, webhooks) |
| actions | resources **inside the system** (sessions, runs, notes, containers, files, routes, keys) | the same + writing into external systems (comments / leaving a trace) |
| semantic source | ❌ not needed (internal facts are all mechanically decidable) | ✅ |
| credentials | **zero** | yes (on the container side) |
| multi-tenancy | a single instance, us ourselves | yes |
| in one sentence | **automate the platform's own operations ritual** | turn this into a product |

This cut is better than what I first thought of, "who provides the execution" (the caller's CI vs our cage), in three ways:

1. **It is decidable.** "Outside" has hard boundaries (does it need credentials, does it need egress, does it need signature verification); "who provides the execution" is soft.
2. **It cuts the three most expensive blocks at once**: external credentials, external polling / webhooks, the semantic source.
3. **It makes the platform itself the customer of the first edition** — the only kind of self-proof that does not need market validation.

⚠ **The price has to be admitted**: the simplified edition no longer has outward distribution value (no npm package / Action for others to use). All that is left of its value is
"buying itself out of eight thousand lines of ritual" — and that happens to be the most solid value there is, it is just not a business.
**This actually supports the decision "feasibility study only, no development"**: the feasibility stage needs no distribution.

---

## 8. Value judgement: number of customers = 1, is it worth doing

**By the market: not worth it. By your own time: very much worth it. The two must not be stated as one.**

- By the market: one user, no second customer, no integration breadth, no determinism ⇒ any assessment would say "this is an internal tool".
- By time: the things you are doing by hand right now — **upstream release archaeology, deployment reconciliation, ledger upkeep, bricked-session inspection, recomputing a worker's report,
  mutation forensics** — all of them have the shape "repetitive + needs judgement + every time you have to dig through eight thousand lines of documentation", and that is exactly **the only shape
  in which the automation gain outweighs the cost**.

The success criterion of the first edition should not be "how many employees", but:

> **Was there this week a single occasion when it came to me on schedule, with evidence attached, instead of "I remember I should go and look".**

This criterion is falsifiable, it can be met on the very first try, and **it is also something n8n cannot give you**: n8n can tell you "a new version exists",
it cannot tell you "how many cells this upgrade will turn red, and where the evidence is".


---

**Part 2 · Scope: what the simplified edition and the enhanced edition each contain**

---

> Status: feasibility study (2026-11-07).
> The split axis = **the boundary between event source and the object acted upon** (inside the system / outside the system), not "how many features".
> This file only draws the boundary, it schedules nothing and sets no DDL.

---

## 9. The two editions compared layer by layer

| Layer | **the simplified edition** (internal events → internal resources) | **the powerful enhanced edition** |
|---|---|---|
| **the verdict layer** ([03](02-event-model-and-verdict.md)) | ✅ **all of it** (this is its reason for existing) | ✅ the same implementation |
| evidence shape / closed enumeration | ✅ all | ✅ the same one |
| source adapters | ✅ 3~5 **mechanical sources** (the git light, the test exit code, file existence, ledger facts) | ✅ the full set (mechanical + semantic + human) |
| **the semantic source** | ❌ **not done** | ✅ |
| the work item (`subject`) | ❌ use the ready-made anchors (session / directory / branch), create no new table | ✅ its own ledger |
| role / employee definition | ❌ one rule is one role, hard-coded in the configuration | ✅ instantiable |
| tool-surface trimming | ❌ does not own tools | ✅ |
| the multi-tenant cage (L0) | ❌ use station's existing one | ✅ |
| identity / money / ingress | ❌ use station's existing ones | ✅ |
| the ledger (transcript / folding / termination) | ❌ use station's existing one (L1) | ✅ |
| dashboard | ❌ | ✅ |
| DB | ❌ (at most one local JSON / reuse the station database) | ✅ |

**The key cell: the simplified edition has no semantic source.** This is not cutting a feature, it is a hard constraint —
a semantic source = one run = one model call = needs a jail, needs money, needs a ledger. When none of the three exists,
**the principle "whatever can be decided mechanically must never call a model" holds automatically**, and that is exactly the discipline the simplified edition should have most.

---

## 10. The event face of the simplified edition: five, four already exist

**The criterion ([09](03-macro-model-and-catalog.md) §14.1): is there a person who, without knowing this, would make a wrong decision.**

| # | Event | Where it comes from | Its state today | What goes wrong by not knowing |
|---|---|---|---|---|
| E1 | run terminal state (10 kinds of reason) | `runs.termination` | **already there**, only given a colour | thinking it is still running / thinking it succeeded |
| E2 | the done-light (7 reasons) | `gitlight.js` + `GET /api/git-light` | **already there**, **only coloured, no executor** | thinking the work is signed off when nothing was committed |
| E3 | port reconciliation (allocated vs actually listening) | `port_allocations` × `port_observations` | **both tables exist**, nobody computes the difference set | thinking the preview is usable when it will not open |
| E4 | service certificates (6 usable states, **four of them silent**) | `tls-cert.js` + `verifyLiveCertificate` | **already there**, only coloured | see [09](03-macro-model-and-catalog.md) §14.4 |
| E5 | the clock | —— | **needs building** (very small) | thinking it has been checked |

> Conclusion corrected: **“ten sources, zero new builds” was hollow.** The number looked good because it counted the platform's bugs (bricking / leases / image drift)
> and the statistics (the 415/413 preview distribution) as “event sources” too. **Listing from “what is in the system” always ends up like this.**

**⚠ “Being on the list” is not “the first edition builds it”**: the event list is what the platform can observe, the macro catalog is what the first edition provisions.
**E4 stays on the list, the first edition provisions no macro for it** (a real expiry is meaningless, the only action is a notification, the agent cannot change the certificate, no link to this edition's scenarios).

**The first edition provisions only E1 + E5** (the decision-maker, 2026-11-08: "all I need is the messages of a running session (above all the finish message), and the clock")
⇒ E2 / E3 / E4 are all put on the tab. But note that E1's coverage is wider than “terminal state”: it also includes **non-terminal silence**
(`run.silent` + the macro template parameter `threshold`, see [09](03-macro-model-and-catalog.md) §14.7/§14.8) —— “an error” goes through the terminal state, “a timeout / a stuck run” goes through silence,
together they are the complete face of “the messages of a run” ([10](05-first-macros.md) §4.3).

**Why E4 counts as an event (I downgraded it once, then took it back)**: the reason is not “the certificate expires”, it is **that most of its failures are silent** ——
The living specimen of `chain_incomplete` is exactly #462: the page reports `live ✓`, while strict client-side validation says **error 21**.
“All the signals say it is fine, only the strict validation says it is not” is precisely this platform's reason for existing.
And the one that truly is **not silent** (`expired`, a hard browser warning) is, of the seven, the one that needs a macro least.

### 10.1 The two kinds that do not enter the event table

| Kind | Item | Where it goes |
|---|---|---|
| **the platform's own faults** | the ledger shape, the queue stuck in `delivering`, lease / stall / reorder exhaustion, image drift, certificate `not_reloaded` (right on disk, stale in production) | **built-in alerts** (not configurable, cannot be switched off) + the operations handbook |
| **not now** | preview missing-piece statistics (what formats the product should support, not a state), upstream releases (a one-off ritual + needs a semantic source), unhealthy applications (everything is a dev environment today, it would become a false-positive machine) | deferred |

## 11. The resource face of the simplified edition: everything already exists

| Action | Where it comes from | Key property |
|---|---|---|
| post a sentence into a session / start a run | `postMessage` + `drainQueuedInputs` | CAS claim `pending→delivering` + **re-claim after expiry** + container-liveness gate + the blocking reason |
| steer / stop | `steer_arm` + `onRound` abort | stop only after the current round finishes; adds no new run state |
| write a note | the six notes methods | **[measured] “a note written by the agent goes back into the model input”** |
| start / stop / rebuild a container | `provisioner.js` | 409 idempotence and the adopt branch already exist |
| write a file (inside the jail) | the file tools (5) | the boundary predicate is an intersection, not a replacement |
| change routes / swap certificates | `routes.js` / `tls-cert.js` | already carries auditing and rollback |
| notification only | mail (#457) + the audit log | the channel already exists |

⚠ **A pit that must be avoided** (read out of the code)**: a scheduled / rule trigger must not directly reuse the delivery decision of `follow_up`.**
The decision table of `drainQueuedInputs` says “`failed` / `persistence_failed` / `max_rounds_cap` ⇒ **do not deliver, stay in the queue**”
(do not burn queued words on a bad run — that part is right). But if a rule inherits it, you get:
**one failure ⇒ every later wake-up piles up in the queue and cannot get out**, and the person is not around, so you never learn that the daily report has not been sent since Tuesday.
⇒ A rule trigger either takes an independent kind and carries its own “account it even when not delivered + void on expiry”, or it never enters the queue at all and goes straight to `postMessage`.

## 12. What the simplified edition really has to write anew: four engine-side cells + two source-side cells

**The engine side (the four cells of this section)** —— independent of “which macros to provision”; needed whether or not macros are built:

| # | What to write | Why it cannot be avoided |
|---|---|---|
| 1 | **the rule table** (four cells + scope + budget) | without it there is no platform, only a heap of scattered cron |
| 2 | **predicate evaluation + edge / state distinction** | copy the three branches of `reapExpiredRuns`, do not invent new ones |
| 3 | **lineage** (`trigger_kind` into the predicate + a depth ceiling) | without it you get a second-scale infinite loop ([02](02-event-model-and-verdict.md) §7) |
| 4 | **the visibility face** (last evaluation / true or false / the action result / the spend) | without it you cannot tell “it did not fire” from “it should not fire” ([02](02-event-model-and-verdict.md) §8) |

**Everything else is reused.** Of these four cells, cells 3 and 4 are “die if you skip them”, not “fill in later”.

**The two source-side cells (they appear only together with the first edition's macro catalog)**: the E5 clock source (a state of the form “no tick today and the time has passed”, no cron table needed)
and the E3 difference-set computation (`port_allocations` × `port_observations`, pure read). They do not belong to the engine, they belong only to those two sources.
⇒ For the individual macros and the whole new-build surface see [10-first-macros.md](05-first-macros.md) §6.

## 13. What the enhanced edition adds

| What is added | Why the simplified edition lacks it |
|---|---|
| **external sources** (Gitea API / `ls-remote` / npm `dist-tags` / webhook) | needs credentials + needs egress + needs signature verification + needs idempotence |
| **the semantic source** (agent probing) | needs a jail + money + a ledger |
| **the work-item ledger** (`subject` into the model) | the simplified edition gets by with the ready-made anchors |
| **role / employee definition + tool-surface trimming** | in the simplified edition one rule is one role |
| **multi-tenancy** | the simplified edition is just our own single instance |
| **dashboard** | the simplified edition gets by with logs + one SQL query |

⚠ **`subject` (the work-item anchor) is the only cell in the enhanced edition that has to touch the session model, and also the one worth the most**:
It turns "an external object ↔ who is doing it ↔ how much it cost" into a first-class citizen.

⚠ **Its debt must be admitted together**: a dozen pushes a day from one active repository pouring into the same `subject` is **another entrance to long-session bricking**.
In-house we have fixed six rounds of ledger-shape defects (pagination splitting rounds → chained `partOf` → unsettled `tool_use` → bare `:resume` replay →
linear growth of the archive → picking the wrong folded row), **do not pour into it deliberately**. So an anchor must come with debouncing and merging.

## 14. What the simplified edition cuts is external trouble, not the system's own trouble

This has to be written into the scope, otherwise someone will assume "simplified = simple":

| Trouble | Did the simplified edition cut it |
|---|---|
| external credentials / egress / signature verification | ✅ cut |
| the jitter and hallucination of the semantic source | ✅ cut (there is no semantic source) |
| **loops** | ❌ **more dangerous** (second-scale period, the same table, causality invisible) |
| **silence that never fires** | ❌ not one fewer, and the internal event face is denser ⇒ it is easier to pick the wrong observation face |
| **events faster than execution** | ❌ not one fewer (ten sessions hitting terminal state at once will pile up) |
| **runaway cost** | ❌ if anything easier (external customers push, internal events do not) |
| **"it is useful" cannot prove itself** | ❌ can only rest on "how many hours were bought back" |

⇒ The analysis of the five hard questions is in [05-feasibility.md](01-decision-and-feasibility.md) §17. **They are the very subject of the feasibility study.**


---

**Part 3 · Feasibility: what has to be proven, how to prove it, and under what conditions it is judged "not worth doing"**

---

> Status: feasibility study (2026-11-07). **This file is the body of the feasibility deliverable — not code, but five falsifiable judgements.**
> The first four parts ([01](01-decision-and-feasibility.md)–[04](01-decision-and-feasibility.md)) are the conclusions and the model; this part is "on what grounds you should believe them".

---

## 15. The feasibility deliverable is not code

Because `erix-station` is heading for a big upgrade, the right output of this project is **a set of questions that the existing code / data can answer**,
not a prototype. The reason: prototypes rot, questions do not; and the forensic cost of every one of these questions is under an hour.

## 16. The five propositions to be proven

| # | Proposition | How to prove it (cheaply) | The criterion (what counts as proven) |
|---|---|---|---|
| **1** | **the internal event face is rich enough to express "rituals worth automating"** | translate every manual ritual in `AGENTS.md`, one by one, into "event + predicate + action + anchor + budget" | the share that translates is ≥ a majority; **the ones that do not translate are themselves the list of "what this platform cannot do"** (more useful than any architecture diagram) |
| **2** | **the most expensive rituals really can be executed automatically** | pick **one**, run it by hand once, write its criterion into a configuration file | the criterion can be expressed with only "a command + an exit code + a coordinate comparison", no model needed to take part in the judgement |
| **3** | **loops and cost are controllable** | count "how many rules one run's terminal state hits", multiply by the run cost, compute the worst day | the worst value is within the money you are willing to pay, and the depth ceiling really chokes it |
| **4** | **the criterion can be executed, not merely described** | take one existing criterion (say "run the tests and trust only the exit code"), inspect its input surface | it needs only "one command + one exit code + one declaration list"; **whatever needs server-side context / cross-session memory to be expressed is not a criterion, it is a judgement** |
| **5** | **"how many hours were bought back" is measurable** | design a place that keeps accounts: how often each rule fires, how much it spends, whether the person therefore does one step less | you can answer "what did this thing do for me last week"; failing to answer means it was not done |

### 16.1 How proposition 1 is done (the most valuable one)

Do not write documentation, **make one table**: every section of `AGENTS.md` → what triggers it today → what criterion it needs → which anchor it lands on.

The by-products will be extremely valuable:

- **the sections that do not translate** = an honest list of "what this platform cannot do" (for instance "deciding whether this design is right" does not translate,
  because it has no criterion — that is `needs-human`).
- **those that translate but whose criteria depend on a model** = the candidate list for the semantic source (and at the same time the cost list).
- **those that translate but have no event source today** = the minimal set of sources that must be newly built (I expect this set to be small, because
  the ten sources in [04](01-decision-and-feasibility.md) §10 already cover most of it).

### 16.2 The first vertical slice: upstream releases → should we upgrade → dispatch work

**Not "a famous person dies → write an obituary"** — that would be a superb demo, but **a demo cannot be falsified**. This slice can:

```
src①  npm dist-tags.latest              mechanical · free · once a minute
       state: unchanged | new-version
src②  "how many cells this upgrade turns red in this repo"          semantic · one run · must carry evidence
       state: trivial | breaking | blocked-by-upstream   // ← a closed enumeration
       evidence: which two package-directory diffs were read, which criteria turned red, the shasum from npm pack
action   trivial → start a run that bumps the pin
       breaking → notify the person with the evidence attached
       blocked → back off silently
```

It validates at the same time: the mechanical source produces events, the semantic source produces **judgements with evidence**, the `state` enumeration blocks the model from improvising,
the three action tiers each take a different channel, and back-off and idempotence both have real objects.

**And it is useful right away** — in-house, at least three long investigations were written about "has upstream released / can we upgrade / what happens if we do"
(§8.60 / §8.86 / §8.90), and the §8.86 one even caught that **the upstream documentation said 16 exports were deleted, while on npm not a single one was**,
one had to run `npm pack` oneself and compare `dist.shasum` before daring to conclude. **This is the specimen of "do not trust the documentation, demand evidence”**,
and it is also this slice's reason for existing.

---

## 17. The five hard questions (the simplified edition dodges not one of them)

### 17.1 Loops (the internal edition is more dangerous)

A rule starts a run → the run reaches its terminal state → triggers a rule. **The period is second-scale, inside one and the same table, and the causal chain is invisible.**
The external edition at least has minute-scale external systems in between; the internal edition has no such buffer.

The lineage slot already exists in-house: `'synthetic'` of `runs.trigger_kind` is **used zero times at runtime** (reserved by the migration, always empty,
this round a repository-wide grep found it only in the CHECK of `0024-queued-inputs.sql`).
**It must enter the predicate, it cannot merely look good in the database.** Plus a `causal_id` depth ceiling to catch "loops you did not think of".

### 17.2 Silence that never fires (three shapes, the highest-frequency death on this site)

| Shape | Example |
|---|---|
| stored in the database, cannot be read out | #371-A |
| configured, but nobody reads it | #331 (dispatched but zero reads = a dead fibre) |
| **the criterion lands on the wrong observation face** | §8.87 (twice taking "0 `compaction` events" as "the TTL layer is not working", while the TTL layer **does not emit that event at all**; the truth is in `compactionStats`, 75 triggers saved 314k tokens) |

The third is the most dangerous, because it **looks as if it has data**. The price of that mistake was not rework, it was **nearly recommending to drop a configuration that was saving 310k tokens**.

### 17.3 Events are faster than execution

container-level `capacity=2` (`runner/agentd.js:56`) + **one active run per session**, and events do not come less often because you are busy. Ten sessions hitting terminal state at once will pile up.
⚠ The two limits are not the same thing: `capacity` is how many runs a **container** can run at once, `one active run per session` is a **session**-level constraint.
⇒ source-side back-off + bus-side backpressure + rule-side dropping of stale events ([02](02-event-model-and-verdict.md) §10).

### 17.4 A rule is platform code

The rules of the simplified edition are written by us ourselves (the permission model is saved, which is a huge advantage); the price is
**every modification of a rule equals changing the platform** ⇒ it needs review discipline equal to code: mutation testing, the criterion snapshotted with the run, the criterion landing on a named test case.

### 17.5 "Useful" cannot prove itself

The external edition has an adoption rate; the internal edition can only rest on "how many hours were bought back". This needs a **decidable** metric (proposition 5),
otherwise once it is done you cannot answer "is this thing worth it" — and that is the death most easily becoming "finished, and nobody ever mentions it again".

---

## 18. Known boundaries and the list of what is not done

### 18.1 What this platform explicitly does not do

| Not done | The reason |
|---|---|
| message middleware / an in-memory bus | the in-house bus is already the DB; introducing another one = a second source of truth, violating “the DB is the truth of state” |
| a visual orchestrator / expressions / a DAG | that is the only path to becoming n8n ([01](01-decision-and-feasibility.md) §5) |
| a public webhook ingress (the first edition) | the live user face is still plain HTTP; the delivery entry point is a topology-level matter. Poll first + container-side probing, zero exposure |
| the semantic source (the simplified edition) | needs jail + money + ledger, none of the three exists |
| the platform writing external systems (the first edition) | the boundary is “**whose channel is it**”, not “did it leave the container”: sending mail / in-site notifications goes through the platform's own channel (`mail_settings` / `users.email` already exist) ⇒ **can be done**; commenting / leaving a trace on GitHub/Gitea writes into **someone else's** system and exposes the platform identity ⇒ still deferred, needs a separate ruling |
| a set of identity of its own | once there is a second login page, there are two permission systems and two “what can this person see” |
| extracting the L0 substrate | the licence is “the first non-agent workload” ([01](01-decision-and-feasibility.md) §6.6), not “the products have been separated” |

### 18.2 Known gaps that must be resolved first

1. **Where the cross-session machine profile goes**: the scope of notes is `sessionId`, while objects like “issue / branch / famous person” cross sessions.
   **It is a hard prerequisite of agent-as-source**, not a detail.
2. **`/api/internal/*` has zero version markers**: it must exist before splitting into three artefacts, otherwise a broken contract will not ring, it will only fail silently.
3. **station has no event outlet for a “platform-level consumer”**: SSE is bound to a session and needs a login cookie. Today one can only poll the `runs` table.
   The right answer is to copy the **outbox table** pattern already used in-house by `route_outbox` / `materialize_outbox` (two precedents of the same shape already exist).
4. **`runs.actor` and `runs.trigger_kind` must be kept apart**: the former is the executor, the latter the initiator; a run of `user_send`
   can perfectly well be executed by some employee. Merging them into one column means “work done by an employee, work initiated by a person” can never be told apart.

### 18.3 One hard boundary: capability, not a secret

Today station **puts no platform secret inside the container** (git credentials are a read-only bind, the LLM is a per-FDE virtual key injected at the edge).
On a general platform this design is actually stronger — **what an employee gets is a trimmed capability, not a secret**.
⇒ When generalising, **it must not decay into “stuffing a token into the container”**.

---

## 19. Conclusion criteria (written in advance, so we cannot rationalise afterwards)

At the end of the feasibility study, judge by these three tiers:

| Verdict | Trigger condition |
|---|---|
| **worth doing (as the simplified edition)** | proposition 1 translates **most** rituals; proposition 2 has at least one criterion expressible purely mechanically; proposition 3's worst-day cost is acceptable; proposition 5 can produce a readable weekly report |
| **narrow the scope** | proposition 1 translates only a few, and they cluster in **the same family** (say they are all “deployment reconciliation”) ⇒ then build only that family, not the platform |
| **not worth doing** | proposition 2 fails (every criterion needs a model to judge) **or** proposition 3's worst-case cost is unacceptable **or** proposition 5 cannot be measured |

⚠ **A counter-intuitive order**: proposition 5 (measurability) should be done before proposition 2 (executability).
Because “finishing it and finding you cannot prove it is useful” is the most common death of this kind of internal tool, and its cost is only **designing one place that keeps accounts**.

---

## 20. The self-boundary of this feasibility study

By the in-house discipline (“conclusions are tiered, second-hand is not fact”), the sources of all conclusions in this directory fall into three tiers:

| Tier | Content |
|---|---|
| **[measured]** (verified this round on the repo / real machines) | the export surface of `internal.js` is 52 = 25 general / 23 engine shape / 4 product; the line counts of `portal/src` by responsibility (6120 / 6550 / 2519 / 2955 / about 6900); the four values of `trigger_kind` and `synthetic` being used zero times at runtime; `/api/internal/*` has no version marker; `docs/data/schema.sql` is a sha256-frozen baseline + a single migration stream; the five properties of the `port_observations` channel; the three branches of `reapExpiredRuns` and `killed_by` conservatively taking `crash`; the CAS / re-claim after expiry / five terminal-state call sites / `not_deliverable_at_terminal` of `queued-inputs`; the tool surface of `worker.js` is a constant flat full set; the three-layer skill channel of #363; `compactionStats` and the 314k tokens of §8.87; the empty-set tautology of #391 |
| **[inference]** (derived from principles, not verified) | “the verdict is the moat”; choosing “the event-source boundary” over “who provides the execution” as the split axis of the two editions; “one non-agent workload” as the licence for L0; “the marginal gain of adding employees drops to zero at the acceptance bandwidth”; choosing “upstream releases” as the first vertical slice |
| **[unverified]** (what this directory explicitly did not do) | no prototype was run; no rule's real hit rate or cost was measured; the feasibility of “expressing a criterion in a configuration file” was not verified (proposition 2 not done); no design of “cross-session profiles” was verified; the concrete shape of the dashboard was never assessed |

⇒ **The positioning of this directory is “a set of questions thought through + an executable forensic plan”, not “a verified conclusion”.**
Before a single [inference] is replaced by [measured], it should not be written into code as a design basis.
