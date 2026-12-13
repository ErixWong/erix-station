# 06 · Execution and Feedback: Check-in, Review, Failure Recovery

> **Language:** English · [简体中文](06-execution-and-recovery.zh.md)

> Status: feasibility (2026-11-07). Source: one concrete question —— **"can the daily check-in run a subagent automatically? what about opening a new session automatically?"**
> The answer comes in three parts: `subagent` is not needed; a new session is fine but three things must be done together; **and "check-in" itself exposes a hard blocker**.

---

## 1. "Run a subagent": not needed, and it can't be done right now either

### 1.1 It can't be done right now (a decision, not a defect)

station **deliberately left out** the delegation surface: `createDelegateTool` / `config.run.parentRunId` / the five ports
(`runChild` / `notifyParent` / `transcriptPathFor` / `cwdFor` / `isProcessAlive`) are all left unwired. Three reasons:

1. the runner has no primitive for "launching a child run" —— **one run = one worker subprocess, forked by agentd**.
2. the roster directory `~/.erix/delegation/` is **shared**; without wiring `isProcessAlive` there is no cleanup of stale records, and another process can overwrite your entry.
3. container-level `capacity=2` makes the payoff from parallelism small (and concurrent writes in the same cwd step on each other).

### 1.2 But "dispatching work at check-in" doesn't need it

**you can do many things serially inside a single run** (the tool loop). The real value of a subagent is only twofold:

| subagent's value | does it hold in station |
|---|---|
| **parallelism** (query three repos at once) | ❌ the container has only 2 slots, so parallelism is just queuing somewhere else |
| **context isolation** (subtasks don't pollute the main context) | ⚠ valuable, but folding (`fold-llm`) already carries most of it |

⇒ **to "do three things every day" there are two paths; pick the second:**

| Path | shape | success/failure visibility | billing |
|---|---|---|---|
| one macro starts one run to do three things | the model splits it itself | all three succeed/fail together | the bill of one run |
| **three macros each start a run** | three independent runs | **each independent** | **each independent** |

The check-in scenario must pick the latter: **independent failure visibility matters far more than saving the cost of one run.**

---

## 2. "Open a new session automatically": yes, but do three things together

`POST /api/sessions` is an ordinary API with **no "humans-only creation" gate**. So it's technically feasible.
But doing only this half, a month later the feature will get switched off —— the three things must be done at once:

### 2.1 Origin marker (`chat_sessions` currently has **no** such column)

**[measured]**: the columns of `chat_sessions` are `id / user_id / project_id / title / model / status / last_seq / created_at / updated_at`
—— **no origin/source marker of any kind**. ⇒ a bot-created session and a human's session **look exactly alike** in the sidebar.

1 a day = 30 "AI diaries" a month mixed into your project sessions. This isn't an aesthetic problem:
users won't be able to find their own sessions, and then will turn this feature off.

⇒ you must add `origin` (`human` / `macro:<name>`), and the sidebar **collapses** automated sessions **by default**.

### 2.2 Deterministic titles (can't rely on AI to name them)

AI auto-renaming is **off by default** (the #114 code default + the compose default of 0). A new session's title therefore follows the fallback chain:
**truncate the first user message**. And the first message a macro posts is **template text** ⇒ **every daily-report session title is identical**, indistinguishable when flipping through history.

⇒ for sessions a macro generates, the title is **hardcoded by the platform**: `<macro name> · <date>` (e.g. `Daily report · 2026-11-08`), and it does not take part in auto-renaming.

### 2.3 Staggering (few slots is a hard constraint)

agentd runs each FDE serially. If five macros all fire at 09:00:00 ⇒ the 5th may not run until 10:30, and "a 9 o'clock report arriving at 10:30" has already lost its meaning.

⇒ the clock source must carry **jitter** (`09:00 ± N minutes`), and **macros on the same anchor must be staggered from one another**.

---

## 3. Hard blocker: "check-in" needs cross-session memory, but the notes scope is sessionId

### 3.1 The facts

**[measured]** (`runner/worker.js:537-557`): the notes directory = `<home>/sessions/<sessionId>/notes`,
`scopeRef = sessionId`. ⇒ **visible across runs within one session, but not one line is visible across sessions.**

### 3.2 Hence the dilemma

| Choice | consequence |
|---|---|
| **create a new session each day** | yesterday's notes are invisible ⇒ **the employee has amnesia every day** (it doesn't remember what it did yesterday, what it tried, or what pits it stepped in) |
| **reuse the same session each day** | notes are visible ⇒ but there's a long-session **brick** risk (the site fixed the ledger shape over six rounds: paging split-round / chained `partOf` / unsettled `tool_use` / `:resume` raw replay / archive bloat / picking the wrong folded line) |

### 3.3 Conclusion: this is the **concretization** of that gap in [05](01-decision-and-feasibility.md) §18.2, not a detail

> **Where the cross-session machine dossier goes is the foundation of the check-in mode.**

The direction is clear: **the dossier's anchor must be lifted from `sessionId` up to "directory" or "user"** ——
because what the check-in employee watches is the **directory** (the state of this project), not **some one conversation**.
the notes key is already in a sortable shape (`fold-20261026T021530Z-r57-s1`); moving it from the session directory to
`<home>/projects/<dir>/.erix-notes/` or a DB table is a change of the **scope parameter**, not a rewrite.

⚠ **but it can't just be moved plainly**: notes currently assume "writer = reader" (the note one run writes is read by the next run).
Across sessions you'll get **multiple runs writing the same dossier at once** ⇒ you need concurrency/overwrite semantics (who wins? append or replace?).
Until this is thought through, don't touch it.

---

## 4. The "check-in" metaphor needs care

station has **no resident agent**. A daily check-in = **a new instance each day**. Its "memory" has only three sources:

| source | visible across days? |
|---|---|
| session ledger (transcript) | visible if the session is reused, invisible if a new session is created |
| injected `AGENTS.md` (platform conventions + project conventions) | ✅ injected on every run |
| **cross-session dossier** | ❌ **doesn't exist today** (§3) |

⇒ it isn't "the employee wakes up each day", it's "**the employee is re-onboarded each day and recovers context from the dossier**".
The difference in this metaphor settles it: **the dossier is the foundation, not an option**. A check-in employee without a dossier will, every day, redo what it did yesterday
and re-step the pits it stepped in yesterday —— and that happens to be the most expensive kind of waste on the site (that instance of 150 repeated reads and a 78.5% repetition rate has [measured] figures in §8.84).

---

## 5. Three new cells (added into the five cells of [06](03-macro-model-and-catalog.md) §3)

| cell | value | why |
|---|---|---|
| `session_origin` | `human` / `macro:<name>` | the sidebar collapses automated sessions by default, otherwise the feature gets switched off after a month |
| `session_title` | hardcoded by the platform as `<macro name> · <date>` | AI renaming is off by default, and the template's first message would make all titles identical |
| `notify_on_failure` | `true` / `false` | **a task-type macro's failure must speak for itself**; see §6 |

---

## 6. A task-type macro's failure must speak for itself

A task-type macro's product is **a run**, and a run's failure shows only **inside that session**.
⇒ **if nobody opens that session, you'll never know the daily report hasn't been sent since Tuesday.** This is a fourth kind, on top of the three silent-death modes in [02](02-event-model-and-verdict.md) §8.

**Two calibers**:

1. **`notify_on_failure: true`** is the default value for task-type macros. On failure ⇒ go through the notification channel (email / in-site) to state clearly "which macro, which anchor, what reason".
2. **no catch-up run on failure**. The next day, still run that day's as usual, **not filling in yesterday's** —— otherwise a single outage makes the cost double on the next day,
   and a "caught-up daily report" has no value of its own (it describes the past). The correct action is **skip + record one line "skipped due to the previous failure" + notify**.

⚠ This is **opposite** to the existing caliber of `queued_inputs` on the site, and that opposition is right: a queued utterance is **a human's intent** (must not be lost),
a macro's trigger is **time's intent** (expired, it's void). **Don't merge the two into one mechanism.**

---

## 7. So the minimal shape of a check-in macro

```
anchor_type      用户（或目录）
on_state         clock: <date> tick（状态型：今天还没 tick 且已过点，不是「刚好到点」）
action           任务型：新建会话（origin=macro:xxx，标题=平台写死）+ 起 run
criteria         <该宏自己的判据>
budget           每锚每日 1 次 + jitter ±N 分钟
notify_on_failure  true（默认）
```

**Decided (2026-11-08, consistent with M7 in [05](05-first-macros.md) §4.2)**: the first version uses **macro-session reuse**,
that is, one long-term session per `(user, macro)` (`origin=macro:<name>`, title hardcoded by the platform),
the product is **persisted to disk by the platform** + one notification is sent.

⚠ **The first draft here said "the first version does the output file + notification first, and defers the session to a second step", which conflicts with M7 in 05.**
Now it is unified with 05: **the session is wanted (a run must hang off a session), but it's a "macro session", not a session for the user to converse in**.
"file + notification" is still the **delivery form** (what the user sees is the file and the notification, not that session); the two don't contradict.

**macro-session reuse also incidentally clears one hard blocker**: notes are `sessionId`-scoped ⇒ same session ⇒ yesterday's note is still there today,
so the claim "cross-session memory doesn't exist" (§3) doesn't hold for macro sessions. The cost is that it grows long, held by the read-side folding of #351/#352.

---

## 8. Pending decisions

| # | question | conclusion |
|---|---|---|
| 1 | does the check-in product do "file + notification" first, or go straight to "open a session" | **Decided: macro-session reuse + platform persists to disk + notification** (end of §7, aligned with [05](05-first-macros.md) §4.2) |
| 2 | is the cross-session dossier's anchor the directory or the user | **the user** (a daily report spans multiple projects); the project dossier is a separate matter, later |
| 3 | whether to add `origin` to `chat_sessions` | **add it** (§2.1) —— not adding it amounts to giving up sidebar usability |
| 4 | does a task-type macro catch up after a failure | **no catch-up** (§6) —— deliberately opposite to the `queued_inputs` caliber |


---

**Part 2 · Feedback: review (done → re-check → feed back) and recovery (failure → triage → rescue)**

---

> Status: feasibility (2026-11-08). Upstream: the vocabulary of [09](03-macro-model-and-catalog.md), the first-version macros of [10](05-first-macros.md),
> the verdict of [03](02-event-model-and-verdict.md), the loop-back of [02](02-event-model-and-verdict.md) §7.
> Decision-maker's caliber (2026-11-08): "defining the parameters in the template is enough"; the original text of the two flows is at the start of §11/§12.

---

## 9. First accept one simplification: parameters go into the template, not into the subscription

Last round I put `threshold` / `phases` into the subscription parameters. **The first version shouldn't do this product-wise**, for these reasons:

- parameters into the subscription ⇒ the same macro has N behaviors in different people's hands, **ops can't audit "what this macro is actually doing"**
- a macro's entire value is "scope reduction": the admin defines it once, everyone behaves the same, the worst-case cost is computable
- and no second user has ever raised a parameter need

⇒ **in the model**, parameters are still split into two kinds (the source's `state` enum vs rule parameters, [09](03-macro-model-and-catalog.md) §14.8),
but **the first version writes all parameters into the macro template**, and the subscription has only "on / off + scope". Enable it once someone actually needs it.

---

## 10. The two flows are really one flow

```
E1 run 终态
   → 分诊（按 reason/errorCode 决定走哪条判据）
   → 判据求值（机械的，或起一个审查 run）
   → 判决：pass / red / no-op-claim / needs-human   ← [03](02-event-model-and-verdict.md) 的封闭枚举
   → 动作：回灌（新 run） / 通知（站内、邮件） / 什么都不做
```

The difference between review and recovery lies **only in where the criteria come from**:

| | done → review | failure → recovery |
|---|---|---|
| what the criteria are | "is the result right" (needs semantic judgment) | "can it still be saved" (mechanical triage first) |
| who judges | a review agent in a **new session** | a mechanical table (§12.1), only spin up an agent when it can't be saved |
| where to feed back | **the original session** (the executor keeps editing) | **the original session** (needs the context) |
| exit | pass ⇒ end; not pass ⇒ feed back once; fail again ⇒ human | rescued ⇒ end; can't be rescued ⇒ email |

---

## 11. Flow A: done → review → feed back

> The decision-maker's own words: "for an agent that has already finished, invoke an agent to do a check and a review, on the result,
> if unfinished items, or bugs or flaws are found, how to feed the message back."

### 11.1 The reviewer must be **another session** (this can't be skipped)

The hard caliber of [03](02-event-model-and-verdict.md) §14: the criteria must be **independent of the executor**. Same session = the same context =
inherits the assumption the executor already set ("I've already fixed it"); that isn't review, it's self-review.

⇒ a new session, `trigger_kind='synthetic'`, `runs.actor='macro:review'`, cwd the same as the original session.

⚠ Record the cost honestly: a new session can't see the original transcript ⇒ the evidence **must be assembled by the platform** (§11.2). This is an acceptable cost,
because "being able to see the original transcript" is exactly the reason independence gets broken.

### 11.2 What the reviewer sees: the platform assembles it, don't let it go rummaging itself

| evidence | where it comes from | what happens if not given |
|---|---|---|
| the original task | first user in `messages` | it doesn't know what to review, can only comment vaguely |
| the final answer | last assistant | reviews only code, not the "claim" ⇒ misses no-op-claim |
| `git status --porcelain -uall` | shell | misses "said done but didn't commit" |
| `git log --oneline -5` | shell | doesn't know whether the agent committed on its own |
| `git diff --stat` or `git show --stat HEAD` | shell | doesn't know which files were changed |
| verification commands and exit codes | dug out of the transcript's `tool_result` | doesn't know whether it actually ran the tests |

⚠ **Don't give the full diff** (it could be several MB). Give `--stat` + a list of paths, and let it `git diff <path>` selectively by path.
This is the boundary of "the platform assembles the evidence": **give coordinates, not full text**.

### 11.3 The review's criteria (three mechanically checkable, not "do you think it's right")

1. **whether the things it claims to have done have corresponding changes/evidence** —— guards against `no-op-claim` ([03](02-event-model-and-verdict.md) §13)
2. **whether the changes are backed by git** —— guards against "said done but didn't commit" (the real incident shape of D9)
3. **whether verification was run, and what the exit code was** —— guards against "I changed it but didn't test"

⇒ the verdict can only land inside `{pass, red, no-op-claim, needs-human}`, **no free-text conclusion allowed**.
Typical `needs-human`: the changes involve secrets/permissions/deletions, the reviewer shouldn't decide on its own.

### 11.4 How to feed the message back (the core the user asked about)

The site has **three** delivery channels, and after the terminal state only one is right:

| channel | semantics | is it right to use after the terminal state |
|---|---|---|
| `postMessage` | create a new run | ✅ **right** |
| `queued_inputs` (`follow_up`) | queued for "after the current run" | ⚠️ at the terminal state the queue was just drained, timing is unreliable |
| `steer` | interrupts a run **that is running** | ❌ no active run |

⇒ `postMessage(pool, { userId, sessionId: the original session, content, triggerKind: 'synthetic' })`
(`portal/src/sessions.js:532`; `trigger_kind`'s CHECK already has `synthetic`,
with zero writers to this day —— it was reserved exactly for this, **zero migration**)

**What's fed back is not the full review report, but an instruction carrying the criteria:**

```
上一轮你声称完成了，但审查发现 3 条未竟事宜：
1. <finding>   证据：<file:line / 命令与输出>
2. ...
请逐条处理；不要重做已完成的部分；处理完请说明每条怎么核实的。
```

Why not the full text: the reviewer's reasoning poured into the executor's context ⇒ the executor will defend on the reviewer's behalf ("it may not have understood"),
and the context balloons (one review report can be tens of thousands of tokens).

⚠ **`postMessage` will hit 409 `run_in_progress`** (the user happened to send a new message). Handle = record one `deferred`, **no retry**.
Reason: the human is already on the scene; the bot interjecting only makes it messier; and a retry would compete with the human's message for the container's 2 slots.

### 11.5 How many times to feed back: **once**

```
depth 0：执行 → 审查 → 通过            ⇒ 结束
depth 1：执行 → 审查 → 不通过 ⇒ 回灌
         → 执行 → 审查 → 不通过        ⇒ 停，转人工（邮件）
```

Three reasons:

1. **two rounds of "AI says done / AI says not done" mean the criteria themselves are unclear**, a third round won't be clearer
2. **cost**: each review = one run ([measured] single-run input 148k–390k token,
   see [08](06-execution-and-recovery.md) §4) ⇒ one feed-back ≈ 2 extra runs
3. **[03](02-event-model-and-verdict.md)'s "acceptance bandwidth"**: AI self-looping amplifies the review volume, and the human actually sees less clearly

---

## 12. Flow B: failure → triage → recovery

> The decision-maker's own words: "for an agent that errored, trigger an agent to do an analysis, and try to get it working again,
> if it fails, invoke the email box to notify the user."

### 12.1 ⚠ "error" is not one event, it's seven kinds —— only two-and-a-half cells should spin up an agent

| `termination.reason` / `errorCode` | can the platform fix it itself | who should handle it | spin up an agent? |
|---|---|---|---|
| `failed` + `retryable` (timeout / rate_limited / server / disconnect) | ✅ resend | **platform** | ❌ **burns money for nothing** |
| `failed` + `invalid_messages` | ✅ already fixed by read-side folding (#351/#352) | **platform** | ❌ |
| `failed` + other (tool/code errors) | ❌ | **agent analysis** | ✅ |
| `max_rounds_cap` | half (must judge what's left) | **agent continues** | ✅ |
| `guard_unverified` | half | **agent re-review** | ✅ |
| `aborted` | — (user-initiated) | don't ask | ❌ |
| `persistence_failed` | ✅ platform persists to disk | **built-in alert** | ❌ |

⇒ if you spin up an agent to "analyze" a `timeout`, after it spends 300k token the conclusion it reaches is "suggest a retry".
**This cell must stay on the platform side.**

### 12.2 Don't spin up an agent for what the platform can fix (same principle as [09](03-macro-model-and-catalog.md) §14.6)

The resend of `retryable` **shouldn't even be a macro**; it's part of the `runs` state machine.
⚠ But right now this auto-resend **doesn't exist** —— this is **the platform's debt**, not a macro use case.
Making it a macro commits the same mistake of "offloading the platform's responsibility onto the user".

### 12.3 What to give the analysis agent when it's spun up

| evidence | why |
|---|---|
| `termination.reason` + `errorCode` + the last error text | without the cause of death you can only guess blindly |
| the last `tool_use` and its `tool_result` | which step it crashed on |
| the original task | to recover you must know the goal |
| `git status --porcelain` | whether there's a half-finished piece, don't overwrite it |

### 12.4 There are only two recovery actions, both feed back to the **original session**

- **continue** (`max_rounds_cap` / `guard_unverified`): feed back "you still have budget, keep finishing the rest"
- **fix** (tool/code errors): feed back "it failed at X last time, fix X first then continue"

⚠ **Here it is opposite to Flow A**: review wants a **new session** (independence), recovery wants the **original session** (context).
The criterion: **want independence, switch sessions; want context, stay in the session.**

⚠ The `max_rounds_cap` "continue" must be a **new run** (the old run's round budget is already exhausted),
you can't add budget on the same run —— that would break the contract that "`max_rounds_cap` is a definite terminal state".

### 12.5 The exit for failed recovery: email (A4)

Verdict `needs-human` ⇒ email. The body must contain four things:

```
1. 会话链接（点进去就是现场）
2. 失败原因（reason + errorCode + 一句话人话）
3. agent 尝试过什么（它改了什么 / 诊断结论）
4. 还剩什么没做
```

⚠ **Don't give a "try again" button**: see [08](06-execution-and-recovery.md) §6 ——
loop-type failure is not replayed, because the time/intent has already expired; replaying only repeats the money burn.

---

## 13. Feedback is the **only** edge that can make the system loop

Every macro before this is a one-shot "event → action" edge. **Feedback turns the result of an action back into an event's input** ——
this is the only place in the whole design that can form a loop, and the only place that must carry lineage ([02](02-event-model-and-verdict.md) §7).

### 13.1 The lineage three-piece set (zero migration)

| field | value | current status |
|---|---|---|
| `runs.trigger_kind` | `synthetic` | already in the CHECK, **zero writers to this day** |
| `runs.actor` (new) | `macro:review` / `macro:recover` | needs a new column (or first stuff it into `termination`/event payload) |
| `depth` (can be inferred from the actor chain) | 0 / 1 | the first version can substitute "how many synthetic runs are already in the session" |

⚠ `trigger_kind`'s semantics is **how it was initiated**, `actor` is **who did it** —— the two can't be merged
([02](02-event-model-and-verdict.md) already has this caliber).

### 13.2 Idempotency: the same `(session, run, finding_key)` is fed back only once

`finding_key` = the stable identifier of that finding in the review verdict (e.g. the hash of `file:line:rule`).
Without it, the reviewer rewording something will trigger a second feed-back —— and that's the entry to the cost spiral.

### 13.3 The cap: `depth ≤ 1` (i.e. at most one feed-back)

### 13.4 The three death modes

| death mode | symptom | defense |
|---|---|---|
| **cost spiral** | every review round finds a new problem, never converging | `depth ≤ 1` + a per-session per-day review-count cap |
| **flapping** | the reviewer says A has a problem → the executor fixes A → the reviewer says A was broken by the fix | feed back only once; the second time go straight to a human |
| **verdict drift** | the same output, two reviews reach different conclusions | a criteria snapshot ([03](02-event-model-and-verdict.md) §17); if the two differ beyond a threshold ⇒ go to a human |

---

## 14. Wiring points (don't build anything new)

| what's needed | already there | missing |
|---|---|---|
| terminal-state event | `runs.status` + `termination` | a predicate ([10](05-first-macros.md) §4.1) |
| spin up a review run | `postMessage(triggerKind='synthetic')` | the `actor` marker |
| evidence assembly | the `messages` table + shell (git) | a small function |
| verdict | [03](02-event-model-and-verdict.md)'s enum | verdict persisted to storage (one small table) |
| email | `mailer.send({to,subject,text})` | the "for-notification" template path |
| visible surface | an in-session divider bar | one line "macro: review remediation (3 items), fed back" |

⚠ **The visible surface isn't optional**: without it, "the review ran but didn't feed back" and "the review never ran at all" look the same in the interface
(the same-shaped failure as the site's #331 dead-fiber).

---

## 15. Undecided (the decision-maker must call it)

1. **the reviewer's tool surface**: read-only (`readFile` / `searchText` / `tree` + read-only shell) or full?
   read-only is safer, but then it can't run tests to verify "the tests really passed".
2. **whether the reviewer can change the code along the way**: yes ⇒ then there's no "feed back" step (but independence is gone too); no ⇒ the current design.
3. **how the review run shows in the sidebar**: would a session named "review" confuse users?
   or hang it under the original session (like the delegate drawer)?
4. **whether the email body gives a diff summary**: give it ⇒ the human knows without clicking open; don't ⇒ the body is short and you must click in.
5. **where `actor` goes**: a new column in `runs` (needs a migration), or first stuff it into the `run_events` payload (zero migration but not indexable).
