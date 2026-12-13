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

| # | 事件 | 事实对象 | `state` 枚举（封闭） | 幂等键 | 现在有吗 | 不知道会做错什么 |
|---|---|---|---|---|---|---|
| E1 | **run 终态 + 静默** | `run:<id>` | 边沿：`completed` / `failed` / `capped` / `aborted` / `persistence_failed` / `guard_unverified`；状态：`silent`（阈值是宏模板参数，不是 state，§14.8） | `run:<id>`+state | **已有** | 以为还在跑、或以为成了、或以为它还活着 |
| E2 | **收工灯** | `dir:<path>` | `uncommitted` / `unpushed` / `never_fetched` / `no_remote` / `no_commits` / `synced` / `grey` | `dir:<path>`+state | **已有** | 以为收工了，其实没提交/没推 |
| E3 | **端口对账** | `port:<n>` | `assigned_not_listening` / `listening_not_assigned` / `duplicate_in_dir` / `stale` | `port:<n>@<pid>` | **已有**（两张表合成，§14.3） | 以为预览能用，实际打不开 |
| E4 | **服务证书** | `service:tls` | `expiring_30d` / `expiring_7d` / `expiring_1d` / `not_yet_valid` / `host_not_covered` / `chain_incomplete`（+ `expired` 仅作客观表示，见 §14.4） | `service:tls`+state | **已有**（§14.4） | 见 §14.4 的静默度表 |
| E5 | **时钟** | `clock:<date>` | `tick`（状态型：今天还没 tick 且已过点） | `clock:<date>` | **需新建**（很小） | 以为检查过了 |

**五个事件，四个已有。**

⚠ **「事件清单」≠「第一版宏目录」**：前者是「平台能观测什么」（5 个），后者是「第一版配哪些宏」。
**E4 在清单上，但第一版不配宏**（理由见 §14.4 末）。别把「留在清单上」读成「要做」。

### 14.2 E1 与 E2 的区别（最容易混的一对）

一句话：**E1 管「对不对」，E2 管「丢没丢」。** 两者正交。

| | **E1 run 终态** | **E2 收工灯** |
|---|---|---|
| 事实对象 | `run:<id>`（一次执行） | `dir:<path>`（一个目录） |
| 数据源 | `runs.status` + `termination.reason` | `git status --porcelain -uall` + 读 ref 比 sha |
| 时间性质 | **边沿**：那一刻发生一次，此后不再变 | **状态**：随时在变（改一个文件就红） |
| 回答什么 | 这次活**干成了吗**（judge 判过？被停？超轮？） | 这个目录的活**被 git 兜住了吗** |
| 覆盖谁干的活 | 只覆盖 **agent** 的改动 | 覆盖 **所有人**的改动（含你自己手改的） |
| 自带时机吗 | ✅ 自己告诉你「结束了」 | ❌ **需要采样时机**（见下） |

**关键：`run` 结束 ≠ 灯变红。** 三种情况都不红：agent 只读没改、agent 改了自己 commit 了、agent 改了你已经推了。
反过来，**灯红也不说明刚跑过 run**——可能是你昨天手改的文件。

#### 为什么两个都不能砍

| 只留 E1 | 只留 E2 |
|---|---|
| 永远不知道「活有没有被兜住」。**这正是 #359 D9 立项的理由**：真机实测 agent 说「完成了」而文件没提交 | 不知道「这次活干对了没有」。灯绿只说明「没有未提交的改动」——**一个空 commit 也能让灯绿** |

#### 最有价值的是**联合**，不是任一个

```
E1 命中 judge_done（看起来成功） + E2 命中 uncommitted（灯红）
  ⇒ 「agent 说成了，但活没兜住」
```

这是站内真实发生过的失败形状，也是单看任一事件都看不出来的。

#### 时机问题（这条决定 E2 怎么用）

E1 **自带时机**（run 结束那一刻）。E2 **不自带**——「灯红」在 run 结束后一小时、一天后依然成立，
它不是「刚才发生了什么」，是「现在是什么状态」。所以 E2 有两种用法：

| 用法 | 时机从哪来 | 适合 |
|---|---|---|
| **A. 挂在 run 终态之后** | 复用 E1 的时机（run 结束顺手看一眼灯） | 「agent 说完成 → 我核一下有没有真提交」 |
| **B. 定时检查** | 需要 E5（时钟） | 「每天 18:00 看所有目录」= 真正的**收工提醒** |

⚠ 用法 B 意味着 **E2 单独不能成宏**，它得配 E5。这也是为什么 E5（时钟）不是可有可无的第五个——
**它是所有「状态型事件」的时机来源**。

### 14.3 E3 端口对账 = 两张表合成的一条事件（不是两个）

| 输入 | 回答什么 | 出处 |
|---|---|---|
| `port_allocations`（号池） | 平台**分配**了哪一段 | `previewpool.js` / #256 端点 |
| `port_observations`（观测） | 容器里**实际**在听什么 | `port_observations`（#352，45s 新鲜度窗） |

**有价值的是两者的差**，不是任何一张表。`assigned_not_listening` 就是「分给你 22000，你听 3000」
——这正是 #352 已经算出来的「同一目录同时开在两个端口，多半是两个版本并存」。

⇒ 同一条事件的两个输入，分开列会让人以为要做两个功能。

### 14.4 E4 服务证书：一个对象，**七个 state**，其中四个是静默的

我一度把证书降级成「一条 cron 就够」，理由是「只有一张、运维自己盯」。
**那个理由建立在「证书失效是可见的」这个错误前提上。**

真实状态面（`tls-cert.js` 的服务端机器码 + `verifyLiveCertificate` 的握手结论 + 前端算的到期分档）：

| state | 判据 | **静默度** | 谁被叫醒 | 能不能做成宏 |
|---|---|---|---|---|
| `expired` | `notAfter <= now` | **低**（浏览器硬告警，所有人立刻发现） | 管理员 | ✅ 但价值最低 |
| `expiring_1d/7d/30d` | 剩 1–29 天，**分三档** | **高**（还有 29 天，没人看） | 管理员 | ✅ **提前量才有意义**——过期后补签发要等时间 |
| `not_yet_valid` | `notBefore > now` | 高 | 管理员 | ✅ |
| `host_not_covered` | `coverage.covered=false` | **极高**（装了但不管用） | 管理员 | ✅ |
| `chain_incomplete` | verify `mismatch` + `reason:'chain_incomplete'` | **极高**（#462 活标本：页面报 live ✓，客户端严格校验 **error 21**） | 管理员 | ✅ |
| `not_reloaded` | verify `mismatch` + `reason:'fingerprint_mismatch'` | **极高**（换了文件但 Traefik 没 reload，§8.94 踩过） | **平台** | ❌ 平台能自己修（重写 `tls.yml`）⇒ 内置告警 |
| `unverifiable` | verify `unreachable` | — | 没人 | ❌ 不知道 ≠ 坏 |

**所以「证书过期」是事件，但它是这七个里最不静默的那个。** 真正需要框架的是
`chain_incomplete` / `host_not_covered` / `not_yet_valid` —— **所有信号都说好，只有严格校验说不好**。

**动作只能是「通知」，不能是「换证」**：换证需要人给新证书（A10 的 `certPem`/`keyPem` 从哪来？）。
⇒ 证书宏只能是**纯通知型**：零 run、零成本、零破坏性。

**处置（决策 2026-11-07）：留在事件清单，第一版不配宏。** 四条理由：

1. **真过期就没意义了** —— `expired` 只是「已经坏了」的客观表示，**它不该是任何宏的 `on_state`**。
   有用的只有提前量（`expiring_30d/7d/1d`），而提前量就是个定时提醒。
2. **动作只有通知，没有判断** ⇒ 一条 cron + 一封邮件就能做完，**不需要宏框架**。
3. **触发一个 agent 来处理没必要**：agent 换不了证（拿不到新私钥），它能做的只是「再检查一遍」，
   而检查这件事本身已经是 `verifyLiveCertificate` 的职责。
4. 它与第一版的具体场景（收工 / 完成 / 端口 / 日报）**没有关联**。

⚠ 但记一条备用价值：**它是五个源里唯一「判据全在、零新建代码、连静默度都算好」的**。
将来要验「宏引擎管道通不通」（事件→判据→动作→可见），拿它当靶子最便宜——
不需要造数据、不需要等 run、不会误伤任何人的项目。**别把这条当排期，当工具箱。**

### 14.5 ⚠ 状态型事件必须**分档**，档位就是幂等键的一部分

`expiring` 是**状态**不是边沿：剩 29 天、28 天、27 天都是「快过期」。
如果幂等键只有 `service:tls@expiring`，后果是二选一：

- 一天发一次（把 `(source, object_key, state)` 当边沿用，实际是状态）→ 用户三天后关掉整个功能
- 只发一次（幂等键生效）→ 之后再也不提醒，直到过期

⇒ **状态型事件必须切档**（`expiring_30d` / `expiring_7d` / `expiring_1d`），每档各发一次。
同一条规则适用于所有状态型源：收工灯（本来就是离散态）、端口对账（离散态）、时钟（按日期分桶）。

### 14.6 不进事件表的两类

**① 平台自己的故障 —— 内置告警，不可配置、不可关闭**

| 事项 | 该由谁处理 |
|---|---|
| 会话砖化（`invalid_messages`） | **平台**：读侧折叠已修（#351/#352）；存量按巡检手册修数据（要备份 + 人批） |
| 排队输入卡 `delivering` | **平台**：`CLAIM_STALE_MS` 重新认领语义已存在（#370） |
| 租约过期 / 重排耗尽 | **平台**：reaper 已在做，`attempt_killed` 已可见（#288/#292） |
| 容器镜像漂移 | **平台**：`reconcile` 的职责 |
| 证书 `not_reloaded`（盘上对、线上旧） | **平台**：重写 `tls.yml` 即修（§14.4） |

**把平台该自己修的事做成事件，就是把平台的责任转嫁给用户。** 而且事件表会变成 bug 列表（无限长）。

**② 现在不做**

| 事项 | 为什么 |
|---|---|
| **预览缺件**（`preview_miss_stats`：哪些扩展名撞 415/413） | 它是**统计**不是状态，回答「产品该支持什么格式」，**没有人会因为不知道它而做错决定**（点不开用户自己会看见）。管理台已有一页 |
| **上游发版** | 一次性仪式、不重复；且需要语义源（简化版明确不做） |
| **应用不健康**（listening 但回 5xx） | 当前项目里的应用**全是开发环境**；dev server 每次保存都重启 ⇒ 会变成误报机 |

⚠ **教训（值得单独记）**：我第一版列了 12 个事件，其中**九个是从代码里搜出来的**
（`gitlight.js` / `tls-cert.js` / `port_observations` / `preview_miss_stats` / `previewpool.js` …）。
**从「系统里有什么」出发列表，一定会混进平台故障和统计数字。** 正确顺序是反过来：
先问「谁需要被叫醒」，再去代码里找能不能算出来。

### 14.7 同一个源可以同时有「边沿 state」和「状态 state」

E1 上面只列了终态（边沿）。但「run 卡住不说话」也是 `run:<id>` 的一个 state，它不是终态：

| state | 类型 | 判据 | 谁在等 |
|---|---|---|---|
| `completed` / `failed` / `capped` / `aborted` … | **边沿** | `runs.status` 写入那一刻 | 想知道「结束了吗」 |
| `silent` | **状态** | `now - max(run_events.ts) > 阈值` | 想知道「还活着吗」 |

区别**不在源，在求值方式**：

- **边沿**：源写入时触发一次，此后幂等键不再命中
- **状态**：由评估循环定期求值，进状态 / 出状态各算一次

⚠ **混在一起的唯一代价**：宏的 `on_state` 必须知道自己在等哪一类。
⇒ 宏定义里 `on_state` 旁边要标 `edge` / `level`（见 [10](05-first-macros.md) §3）。

⚠ **通用规律：状态型宏的阈值必须小于「会改变该状态的上游机制」的阈值。**
否则上游抢先处理 → 状态复位 → 宏永不触发。实例：静默告警必须 < `ERIX_AGENTD_WATCHDOG_MS`（300s），
否则 worker 真死那一类全被 watchdog 吃掉（[10](05-first-macros.md) §4.3）。

⚠ **“静默”用哪个时钟量很重要**：IPC 与 `run_events` 是两个不同的量。
`shell` 工具执行期每 30s 发 `shell_liveness` 心跳（`worker.js:593-603` 明写「绝不得走 emitEvent」）
⇒ 长命令期间 **IPC 一直有、`run_events` 一条没有**。用户感知的「没反馈」是后者。

### 14.8 源的**档位**与订阅的**阈值**是两件事（别混）

两者都是「分档」，但一个属于源、一个属于订阅：

| | 源的**档位** | 规则的**阈值** |
|---|---|---|
| 例子 | 证书 `expiring_30d` / `7d` / `1d` | 静默告警的 `threshold: 15m` |
| 谁定 | **平台**（写进 state 枚举） | **宏模板**（管理员定，第一版用户不可改） |
| 为什么 | 它是**世界事实的分界**（30 天到期是客观的） | 它是**规则参数**（多久算卡住因场景而异） |
| 幂等粒度 | `(anchor, criterion, bucket)` | `(订阅, anchor, criterion, bucket)` |
| 后果 | 三档 ⇒ 三次提醒 | 一个订阅 ⇒ 一次提醒 |

**判据：改它会改变「世界是什么状态」⇒ 平台定；只改变「什么时候叫我」⇒ 宏参数。**

⚠ **反例（必须避免）**：把阈值写进 state（`silent_10m` / `silent_30m`）——
每填一个新 N 就造出一个没人评审过的新 state，幂等键不可枚举、测试无法穷举。
⇒ 正确形态是 `state = silent`（一个值）+ `threshold`（参数）。

---

## 15. 动作表（平台能做什么）

> ⚠ 本节 12 个动作**都是「做事」**，不是「修自己」。修自己的动作（重建容器 / 改证书 / 改 LLM 绑定）
> 之所以在表里，是因为它们对**运维宏**合法（E3 证书到期 → A10 换证），不是因为它们是平台自愈手段。

| # | 动作 | 类型 | 参数 | 现在有吗 |
|---|---|---|---|---|
| A1 | **投一句话到会话** | 通知 | `session`（锚解析）/ `text`（模板）/ `role`（默认 `user`） | **已有**（`postMessage`） |
| A2 | **新建会话** | 通知 | `cwd` / `title`(≤200) / `model`(≤100) / `origin` | **半有**（`createSession` 有前三个，**无 `origin`**） |
| A3 | **起一个 run** | 任务 | `cwd` / `task`（模板）/ `maxRounds` / `session`（新建或复用） | **已有**（= A2 + A1 + 队列） |
| A4 | **发邮件** | 通知 | `to`（**枚举**，见 §15.2）/ `subject` / `text`（纯文本） | **半有**（`mailer.send({to,subject,text})` 有，只用于验证码，缺「通知用」路径与模板） |
| A5 | **站内通知** | 通知 | `user` / `title` / `body` / `link` | **需新建**（小，但需要一个 UI 落点） |
| A6 | **平台落盘** | 通知 | `path`（模板，限 `~/reports/…`）/ `content`（= run 的 `final_text`） | **需新建**（小；平台不受 jail 限制，见 [08](06-execution-and-recovery.md) §1） |
| A7 | **停 run** | 控制 | `run` / `reason` | **已有** |
| A8 | **重建容器** | 运维 | `fde` / `image`(digest) | **已有**（`provisioner`） |
| A9 | **签预览票** | 运维 | `allocation` / `ttl` | **已有**（`/api/me/ports/batch-tickets`） |
| A10 | **改证书** | 运维 | `certPem` / `keyPem` / `confirmDomains` | **已有**（`PUT /api/admin/tls`） |
| A11 | **改 LLM 绑定/白名单** | 运维 | `fde` / `models[]` / `budget` | **已有**（`/key/update`） |
| A12 | **写档案（note）** | 通知 | `scope`（**今天只有 `sessionId`**）/ `key` / `text` | **半有**（缺 `user` / `dir` scope） |

### 15.1 三个「类型」的含义

| 类型 | 起 run 吗 | 成本 | 失败要不要通知 |
|---|---|---|---|
| **通知** | ❌ | ≈0 | 失败静默可接受（它本身不产生价值，只是搬运） |
| **任务** | ✅ | 一个 run | **必须通知**（[08](06-execution-and-recovery.md) §6） |
| **控制/运维** | ❌ | ≈0 | **必须通知**（它改的是系统状态） |

⚠ 这不是分类癖：**「任务型失败必须自己会说话」是 [08](06-execution-and-recovery.md) §6 那第四种静默死法的唯一防线**。

### 15.2 参数只许六种类型（这是「不需要规则语言」的代价）

| 类型 | 约束 | 例 |
|---|---|---|
| `enum` | 封闭取值 | `to` / `model` / `role` |
| `path` | 必须落在 jail 或 userspace 白名单内，且**不允许 `..`** | `cwd` / `path` |
| `int` | 带上下界 | `maxRounds`(1–100) / `ttl`(≤600) |
| `duration` | `Ns`/`Nm`/`Nh`，有上限 | `quiet_hours` / `jitter` |
| `text` | 长度上限 + **只能引用白名单变量**（§15.3） | `text` / `subject` / `title` |
| `email` | **只能从枚举里选**，不接受自由填写 | `to` |

### 15.3 模板变量白名单（**这是唯一的小语言，必须极小**）

```
{{anchor}}     锚的可读名（目录名 / 仓库名 / 端口号 / 会话标题）
{{state}}      本次命中的 state 字面值
{{evidence}}   证据摘要（源给的，纯文本，≤500 字）
{{date}}       本地日期（UTC+8，YYYY-MM-DD）
{{run_id}}     触发本次动作的 run（任务型才有）
{{url}}        可点的落点（预览地址 / 管理台链接）
```

**没有条件、没有循环、没有函数、没有算术。** 认不出的变量 ⇒ **渲染失败 + 记一笔**，
不许原样输出 `{{xxx}}`（那会把内部变量名漏给用户）。

⚠ **收件人必须是枚举**（`当前用户` / `管理员` / `自定义白名单`），**不许自由填邮箱**。
否则「一个宏」= 「一台发信机」，而这个系统里任何能写规则的人都能用。

---

## 16. 三个必须一起定的边界

| # | 边界 | 为什么 |
|---|---|---|
| 1 | **动作必须可逆或可解释** | `A8` 重建容器会**打断正在跑的 run**；`A10` 改证书能把自己锁在门外（[#462](04-scenarios.md)）。⇒ 这类动作要 `destructive: true` + 默认不启用 |
| 2 | **动作不许写外部系统**（[05](01-decision-and-feasibility.md) §18.1） | 边界是「谁的渠道」：`A4`/`A5`/`A6` 走平台自己的渠道 ⇒ 可以；在 GitHub 评论 ⇒ 不行 |
| 3 | **`criteria` 不能为空就宣布成功** | 通知型动作（A1/A4/A5/A6）**本来就没有判据**，那是正常的；但**任务型（A3）必须有判据**，否则「跑完了」= 「成了」，那就是 `no-op-claim` |

---

## 17. 覆盖度自查：5 个事件 × 12 个动作

| 事实对象 | 能用的事件 | 能用的动作 |
|---|---|---|
| `run` | E1 | A1 A4 A5 A6 A7 |
| `dir` | E2 E3 | A1 A3 A4 A5 A6 A12 |
| `port` | E3 | A1 A3 A4 A5 A9 |
| `service:tls` | E4 | A4 A5 |
| `clock` | E5 | A3 A4 A5 A6 |

**≈20 个合法组合**（其中 E4 那一行是**清单上合法、第一版不配**，见 §14.4 末）。 这是「不需要规则语言」最硬的证据——20 个组合，
每一个都能写成一条具名宏、被单独测试、被变异验证。一门表达式语言在这种规模上只会增加不透明度。

⚠ **注意「会话」不在这一列**：它**不是事实对象**，是**作用域**（我允许这个宏盯我哪些东西）
与**投递目标**（通知落在哪）。事实是 `run` / `dir` / `port` / `service:tls` / `clock`。

---

## 18. 所以「参数怎么设」的完整答案

以用户举的两个例子收尾：

```
宏：任务完成 → 发邮件
  anchor_type   用户（作用域 = 我的所有会话）
  on_state      E1: run.completed
  action        A4 发邮件
    to          enum: 当前用户           ← 不是自由邮箱
    subject     text: "[{{anchor}}] 任务完成 · {{date}}"
    text        text: "{{evidence}}\n\n查看：{{url}}"
  criteria      （空 —— 通知型不需要）
  budget        max_per_day 20 / quiet_hours 22:00-08:00
  notify_on_failure  true

宏：每天打卡 → 开新会话跑活
  anchor_type   用户
  on_state      E5: clock.tick
  action        A3 起一个 run
    session     新建（title = "{{date}} 每日检查"，origin = macro:daily-check）
    cwd         path: ~/projects/<项目>   ← 由订阅时选，不是模板变量
    task        text: 固定任务描述（模板）
    maxRounds   int: 16
  criteria      见 [07](04-scenarios.md) §6 判据②③
  budget        max_per_day 1 / jitter ±10m
  notify_on_failure  true
```
