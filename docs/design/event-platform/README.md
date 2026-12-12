# Event-driven platform —— codename "锯脂鲤"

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
   —— and station is about to get a major upgrade, so the cost of pollution would double.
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
| [09-observability](09-observability.md) | **observability**: how to answer "did it run, and with what result"——**three-tier questions** (seen? / hit? / done?) + the four-state verdict table + the user watch panel + admin-console List & Filter + the aggregation terms | "did it actually run", "why it did not run" |
| [10-implementation-contract](10-implementation-contract.md) | **the implementation contract**: the single source of truth for enums / the W2→W3 intent object / request-response for the five HTTP API groups / the ownership patch / the criteria command / the W4 split / the M7 executor | "how implementers interface with each other", "don't each improvise" |

⚠ **04 and 05 are deliberately kept apart**: a scenario stress test ≠ the first-version commitment. Merging them into one would let "scenarios we discussed" be read as "things to build".

## 4. 术语（完整定义在各文档里，这里只给最短判据）

| 词 | 最短判据 | 定义在哪 |
|---|---|---|
| **源（source）** | 把世界拉平成事实的适配器 | [02](02-event-model-and-verdict.md) |
| **事实（fact）** | 落库的一行「某对象在某时刻处于某状态」 | [02](02-event-model-and-verdict.md) |
| **边沿 / 状态** | 边沿＝发生一次；状态＝定期问「现在处于吗」 | [02](02-event-model-and-verdict.md) |
| **作用域 / 事实对象 / 投递目标** | 三层，不许混：订阅盯什么 / 事件说的是哪个东西 / 通知落在哪 | [03](03-macro-model-and-catalog.md) |
| **判决（verdict）** | 封闭四档：`pass / red / no-op-claim / needs-human` | [02](02-event-model-and-verdict.md) |
| **证据（evidence）** | 能回到原始事实的坐标（URL / sha / `file:line` / run id） | [02](02-event-model-and-verdict.md) |
| **宏（macro）** | 管理员定义的五格：锚 / `on_state` / 动作 / 判据 / 预算 | [03](03-macro-model-and-catalog.md) |

## 5. 一页结论

1. **重心不是「消息流转」，是「判决」。** 前者是管道（便宜、可替换），后者是护城河
   （站内八轮「绿灯不是证明」的血账）。**【推断，有大量既有事故支撑】**
2. **它不是 n8n、也不是 Dify。** **【推断】** 别跟它们比「能连多少东西」，比「能证明什么」。
3. **它与 erix-station 是上下两层，不是父子、不是 v1/v2。** station = 执行平面，本平台 = 决策平面。
   **【实测】观察**：`portal/src` 25,048 行里可归为执行底座的部分已存在（代码称重 + `internal.js`
   52 个导出归类）；**【推断】分层结论**：「所以它该做决策平面」是从那个观察推出来的，不是实测。
4. **现在不抽取底座。** 抽取的许可证不是「产品分开了」，而是**第一个非 agent 负载**
   —— 最可能是外部源的探针容器。**【推断】**
5. **两版的分裂轴是「事件源与作用对象的边界」**（系统内 / 系统外），不是「功能多少」。
   简化版 = 内部事件驱动内部资源，**零凭据、零出网、零新真相源**。**【推断】**
6. **简化版砍掉的是外部的麻烦，不是系统的麻烦。** 回环、静默不触发、观测面选错、成本失控，
   一个都没少。**【实测：站内同类事故各有先例】**
7. **宏模型是简化版的形状，不是附加功能。** 把「用户可写的规则」换成「管理员定义的宏 + 用户订阅」
   ⇒ 规则语言、规则权限模型、成本不可预估**三件一起消失**。**【推断】**
8. **客户数 = 1 时，它的价值不按市场算，按「把你自己从八千行仪式里赎出多少小时」算。**
   这个判据可证伪，第一周就能验。**【未验】** —— 这就是命题 5 要量的东西。

## 6. 与既有文档的关系

| 既有文档 | 与本目录的关系 |
|---|---|
| [`../fde-platform.md`](../fde-platform.md) | **station 的主规格**。本目录不修改它，只引用它的事实（容器/网络/边缘/身份/钱） |
| [`../principles.md`](../principles.md) | 推导未覆盖场景时仍以它为准；本目录若与它冲突，以它为准并提 issue |
| [`../conversation-state.md`](../conversation-state.md) | 会话/run/账本三层的现状。本平台的「工作项」**不是**会话 |
| [`../security-posture-2026-11-05.md`](../security-posture-2026-11-05.md) | 风险清单 R1–R9 / 方案 S1–S6。本平台**不得引入新的凭据暴露面** |
| [`../../ops/transcript-ledger-inspection.md`](../../ops/transcript-ledger-inspection.md) | 账本形状巡检手册，是本平台「机械源」的第一批真实用例 |
| [`../../../AGENTS.md`](../../../AGENTS.md) | 最有价值的需求文档：每一节人工仪式都是本平台的候选用例 |

## 7. 代号

**锯脂鲤**（Serrasalmidae，食人鱼）。取三条性质：**群体捕食**（小 run + 多条规则，不是一个大 agent）、
**只咬有的东西**（判据驱动，不做规划）、**离开水就死**（离开牢笼/容器它什么都不是）。

额外理由：食人鱼最著名的负面联想是「**失控的群体**」—— 那正好是本平台最怕的失败模式
（回环、成本失控、涌现出没人预料的组合）。**一个把自家失败模式写进名字的代号是诚实的代号。**

⚠ **只作内部代号。** 对外产品名需另起：`Piranha` 在英文世界已被占满（Piranha CMS / AWS Piranha /
Piranha Games），且对企业客户有「一群失控的东西在咬我的系统」的联想。
