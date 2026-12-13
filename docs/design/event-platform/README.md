# Event-driven platform  —  codename "锯脂鲤"

> **Language:** English · [简体中文](README.zh.md)

> **Status: the first version is approved for development (2026-11-15).**
> **In scope**: M1 terminal-state notification / M8 silent alert / **M9 completion review** / M7 scheduled task
> + [09](09-observability.md) observability (user panel + admin-console execution history).
> **Still in research, not scheduled**: E3 port reconciliation / E4 certificates / `run-recover` / semantic source / work-item ledger / external integration.
>
> ⚠ This directory **only records the first version's criteria and decisions**; implementation details go into the code and PRs, and do not flow back here.

**Conclusion labels come in three tiers, used uniformly throughout**:
**[measured]** = verified this round on the repo/real machines; **[inferred]** = derived from principles, not yet verified; **[unverified]** = explicitly not proven.

---

## 0. Decision card (read these 6 lines first)

| Question | Answer |
|---|---|
| What it does | M1 terminal-state notification / M8 silent alert / M9 completion review / M7 scheduled task + observability |
| What it does not do | port reconciliation, certificates, failure recovery, semantic source, work-item ledger, external integration (**all still in research**) |
| The first version's key trade-off | **there is only one adjudicator** (the review agent); the platform only collects facts and does not render the verdict for it ([08](08-watch-and-review.md) §1) |
| What it is | a platform of "event → fact → rule → verdict"; the output is **a work item closed by evidence**, not a single trigger |
| The difference from n8n / Dify | n8n nodes are API calls, our actions are **criteria execution**; Dify users build apps for others to use, we find people to work for ourselves |
| How to verify it is useful | execution history ([09](09-observability.md)): trigger count / pass rate / skip rate / cost, look at all four numbers together |

---

## 1. In one sentence

> Flatten what happens in the world into one queryable shadow table, write on the table "what state counts as needing action",
> let contract-bearing executors act, and **with criteria independent of the executor** accept whether it truly counts.

## 2. Why a separate directory

Three reasons, none of them "too many files":

1. **It is not the station spec.** The station spec answers "how one run happens safely"; this directory answers
   "whether this run should happen, and whether it counts once it happens". Mixing it into `fde-platform.md` would let the two documents pollute each other
    —  and station is about to get a major upgrade, so the cost of pollution would double.
2. **It spans products.** The same model must serve both station (the development workstation) and a standalone product (the digital employee).
   Writing it into the station spec amounts to hard-coding the product boundary onto the first customer.
3. **It is research, not a finalized spec.** The directory boundary makes "what is decided and what is still to be proven" distinguishable at a glance.

## 3. File map (**in reading order; this table is the single entry point for the number of documents**)

> ⚠ **Do not write the number of documents as a sentence again** (the number of sub-documents in this directory = the number of rows in this table; adding one document only needs one new row in this table).
> The old version hard-coded "9 documents + README" in `docs/README.md`, and it went stale on the spot once it grew to the 10th (#777 verified on the spot:
> the number of sub-documents in this directory = the number of rows in this table; #777 verified the count once during evidence collection, but **the number of documents is not written into the body** (write it down and it goes stale the next time a document is added) ⇒ the entry point and this note both point only to this table, no more copying the number.

| File | What question it answers | What you can answer after reading |
|---|---|---|
| [01-decision-and-feasibility](01-decision-and-feasibility.md) | positioning (vs n8n/Dify, the L0/L1/P1/P2 layering with station) + reduced/enhanced scope + **five falsifiable propositions and the three-tier conclusion standard** | "is this worth doing", "how much to do", "how to prove it" |
| [02-event-model-and-verdict](02-event-model-and-verdict.md) | how events are modeled (six fields, closed `state`, shadow table, edge vs state, idempotency) + **the verdict model** (four tiers, evidence, criteria independence, mutation) | "why you cannot subscribe to events directly", "what counts as done" |
| [03-macro-model-and-catalog](03-macro-model-and-catalog.md) | the macro's five cells, three-surface separation, code vs DB, **the capability catalog** (5 events × 12 actions × 6 parameter types) | "why no rule language is needed", "what we can actually provide" |
| [04-scenarios](04-scenarios.md) | building a macro for five typical scenarios one by one + **one counter-example** (a bricked session is not a macro) + the design gaps squeezed out | "what a macro actually looks like", "where it falls short" |
| [05-first-macros](05-first-macros.md) | which entries the first version ships (M1 terminal-state notification / M8 silent alert / M7 scheduled task), why E2/E3/E4 are left on the books | "how much the first version actually does" |
| [06-execution-and-recovery](06-execution-and-recovery.md) | why clock-in macros need no subagent, the three things about auto-opening a session, **completion → review → feedback**, **failure → triage → recovery** | "is running it automatically every day fine", "how the review result flows back" |
| [07-surfaces-and-panel](07-surfaces-and-panel.md) | admin-console template definition / user session dropdown / background execution, three surfaces + **the user-side trigger→action→result panel** | "how to present the interface", "did it run" |
| [08-watch-and-review](08-watch-and-review.md) | **the convergence of watch and review**: one chain, **one adjudicator** (the platform only collects facts and does not render verdicts, why the mechanical criteria layer was removed) + a concept diagram (M1/M8/M9/M7 ↔ watch) + a fact-collection checklist + **reading the live directory** (#690 removed the original "worktree frozen copy" plan) + read-only (no shell given) + **a fixed format for the verdict's first line** + feedback | "what this framework actually looks like", "why not build a mechanical layer" |
| [09-observability](09-observability.md) | **observability**: how to answer "did it run, and with what result" — **three-tier questions** (seen? / hit? / done?) + the four-state verdict table + the user watch panel + admin-console List & Filter + the aggregation terms | "did it actually run", "why it did not run" |
| [10-implementation-contract](10-implementation-contract.md) | **the implementation contract**: the single source of truth for enums / the W2→W3 intent object / request-response for the five HTTP API groups / the ownership patch / the criteria command / the W4 split / the M7 executor | "how implementers interface with each other", "don't each improvise" |

⚠ **04 and 05 are deliberately kept apart**: a scenario stress test ≠ the first-version commitment. Merging them into one would let "scenarios we discussed" be read as "things to build".

## 4. Terminology (full definitions are in each document; here only the shortest criterion)

| Term | Shortest criterion | Defined where |
|---|---|---|
| **Source** (`source`) | the adapter that flattens the world into facts | [02](02-event-model-and-verdict.md) |
| **Fact** (`fact`) | a row stored in the database: "some object was in some state at some moment" | [02](02-event-model-and-verdict.md) |
| **Edge / State** | edge = happens once; state = periodically ask "in it right now" | [02](02-event-model-and-verdict.md) |
| **Scope / fact object / delivery target** | three layers, must not be mixed: what the subscription watches / which object the event is about / where the notification lands | [03](03-macro-model-and-catalog.md) |
| **Verdict** (`verdict`) | four closed tiers: `pass / red / no-op-claim / needs-human` | [02](02-event-model-and-verdict.md) |
| **Evidence** (`evidence`) | coordinates that lead back to the original fact (URL / sha / `file:line` / run id) | [02](02-event-model-and-verdict.md) |
| **Macro** (`macro`) | five slots defined by the admin: anchor / `on_state` / action / criterion / budget | [03](03-macro-model-and-catalog.md) |

## 5. One-page conclusion

1. **The center of gravity is not "message flow" but "the verdict."** The former is a pipe (cheap, replaceable), the latter is the moat
   (the on-site ledger of incidents: eight rounds of "the green light is not proof"). **[inference — backed by a large body of existing incidents]**
2. **It is not n8n, nor Dify.** **[inference]** Do not compete with them on "how many things it can connect"; compete on "what it can prove".
3. **It and erix-station are the lower and upper layers, not parent/child, not v1/v2.** station = the execution plane, this platform = the decision plane.
   **[measured] observation**: within `portal/src`'s 25,048 lines, the part classifiable as the execution substrate already exists (code weighing + `internal.js`
   classifying its 52 exports); **[inference] the layering conclusion**: "therefore it should be the decision plane" is inferred from that observation, not measured.
4. **Do not extract the substrate now.** The license to extract is not "the products have split" but **the first non-agent workload**
    —  most likely the probe container of an external source. **[inference]**
5. **The split axis between the two versions is "the boundary between the event source and the object acted upon"** (inside the system / outside the system), not "how many features".
   The simplified version = internal events drive internal resources, **zero credentials, zero egress, zero new sources of truth**. **[inference]**
6. **What the simplified version cuts is the external trouble, not the system's trouble.** a feedback loop, silent non-triggering, choosing the wrong observability surface, runaway cost,
   not a single one is missing. **[measured: on-site, similar incidents each have their precedent]**
7. **The macro model is the shape of the simplified version, not an add-on feature.** Replacing "user-writable rules" with "admin-defined macros + user subscriptions"
   ⇒ the rules language, the rules permission model, unpredictable cost — **all three vanish together**. **[inference]**
8. **When the number of customers = 1, its value is not reckoned by the market, but by "how many hours it redeems you out of eight thousand lines of ceremony".**
   this criterion is falsifiable and can be verified in the first week. **[unverified]**  —  this is exactly what Proposition 5 is meant to measure.

## 6. Relationship with the existing documents

| Existing document | Relationship with this directory |
|---|---|
| [`../fde-platform.md`](../fde-platform.md) | **station's main specification**. This directory does not modify it; it only references its facts (container / network / edge / identity / money) |
| [`../principles.md`](../principles.md) | when a scenario the derivation does not cover arises, it still takes precedence; if this directory conflicts with it, it takes precedence and you file an issue |
| [`../conversation-state.md`](../conversation-state.md) | the current state of the three layers: session / run / ledger. This platform's "work item" is **not** a session |
| Cold tier `~/projects/docs/station-dev-machine.md` (the dated security-posture page that used to hold this was retired out of the repository on 2026-12-14) | the risk list R1–R9 / the plans S1–S6. This platform **must not introduce a new credential-exposure surface** |
| [`../../ops/transcript-ledger-inspection.md`](../../ops/transcript-ledger-inspection.md) | the ledger-shape inspection handbook; the first batch of real use cases of this platform's "mechanical source" |
| [`../../../AGENTS.md`](../../../AGENTS.md) | the most valuable requirements document: every section of manual ritual is a candidate use case for this platform |

## 7. Codename

**锯脂鲤** (Serrasalmidae, piranha). Take three properties: **pack predation** (small run + many rules, not one big agent),
**bites only what is there** (criterion-driven, does not plan), **dies out of water** (out of the cage / container it is nothing).

Extra reason: the piranha's most famous negative association is "**the pack out of control**"  —  that is precisely the failure mode this platform fears most
(a feedback loop, runaway cost, combinations no one anticipated emerging). **A codename that writes its own failure mode into its name is an honest codename.**

⚠ **Internal codename only.** The external product name needs a fresh one: `Piranha` is already fully taken in the English world (Piranha CMS / AWS Piranha /
Piranha Games), and for enterprise customers it carries the association of "a pack of out-of-control things biting my system".
