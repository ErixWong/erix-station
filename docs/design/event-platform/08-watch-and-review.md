# 08 · Watch and Review (framework finalization draft)

> **Language:** English · [简体中文](08-watch-and-review.zh.md)

> Status: **draft, 2026-11-15, pending review**. Upstream: [05](05-first-macros.md) (the first version's macros),
> [06](06-execution-and-recovery.md) (feeding results back), [07](07-surfaces-and-panel.md) (surfaces).
> This document closes out those rounds of discussion: **one chain, one verdict-maker, one feed-back**.
> The conclusion markers follow 【实测】 = [measured] / 【推断】 = [inference] / 【未验】 = [unverified].

---

## 0. In one sentence

> **The session stops → the platform lays the facts out in front of the review agent (it passes no verdict) → the agent judges → if it does not pass, a single sentence demands rectification →
> it is fed back into the original session → judged again → if it still does not pass, it goes to a human.**
>
> ⚠ Only `red` takes the "rectify → feed back" path. `needs-human` goes straight to a human, **it is not fed back** (§6.2).

**M9 has exactly one verdict-maker.** The platform only **collects facts**; it never draws conclusions on the agent's behalf;
(scope limited to M9: the mechanical criteria of the other macros in `02`/`05`/`06` stay as they are, see §1.)

## 1. Why M9 Has No "Mechanical-Criteria Layer" (scope: M9 only)

> ⚠ **Scope limitation (corrected after the 2026-11-15 audit)**: what this section removes is "**placing another mechanical verdict-maker next to M9**",
> **not** "the whole platform does away with mechanical checks". The mechanical criteria in `02`/`05`/`06` (M7's non-empty output, the failure triage table,
> mutation testing) **are kept**. In this framework the role of mechanical checks is **citable facts and hard preconditions**, not the final verdict.

An earlier design had "criteria layer ①: mechanical (the `gitlight` reason emits the rectification wording directly, zero tokens), and the M9 semantic layer only runs when it is all green".
**It was dropped**, for three reasons:

1. **Goodhart**: a single `git commit` turns the light green even if the content is garbage ("even an empty commit can turn the light green" is an existing conclusion in this codebase).
2. **With two verdict-makers, users always trust the cheaper one**: the mechanical layer costs zero tokens and answers in seconds; the semantic layer takes a full run and minutes ⇒
   the mechanical layer would **replace** the semantic layer, not act as a funnel.
3. **What it gives is an illusion of determinism**: **the UI has only 4 light colors** (`portal/src/gitlight.js:41`
   `LIGHT_ORDER = ['red','yellow','grey','green']` — note this is an **aggregation sort key**, not a closed enum
   **【实测：代码行】[measured: code line]**), while the working tree's state space is far larger than four states.
   `reason` is not a closed enum either — it means "why this sample came out this color", and under multi-repo / partial scans its values keep growing
   (`unreadable` / `busy` / `unchecked_partial` / `no_repo` / `covered_by_outer_repo` / …)
   **【推断：按代码分支推断，未穷举】[inference: inferred from code branches, not exhaustive]**.
   **Hidden uncertainty is more dangerous than explicit uncertainty** — you see "the light is green" and stop asking questions, while the problem remains.

⇒ **mechanical evidence ≠ mechanical criteria**. The platform must collect facts **completely and unavoidably** (the agent only reads; if it cannot see a fact, it does not know it),
but **it must not draw conclusions on the agent's behalf**.

⚠ **Counterexamples must be acknowledged**: some mechanical checks really are more reliable than the model ("a certain test's exit code must be 0", "a certain file must exist").
Their correct place is **hard preconditions**, but **a hard precondition is not a second verdict-maker** — the wording must be precise:

| Wording | Does it hold |
|---|---|
| Hard precondition fails ⇒ straight `verdict=red`, the model is never entered | ✅ holds, but it is a **short circuit** (one verdict, not two) |
| The hard precondition and the model **stand side by side**, each publishing a verdict, then merged | ❌ not allowed — that is exactly "two verdict-makers" |

⇒ The criterion: **when a hard precondition fails, the model does not run at all** (short circuit), so only one verdict is ever produced end to end.
`§6.1`'s "producer" column must say this accordingly: `red` may be produced by the **model** or by a **hard-precondition short circuit**,
but **a single record row carries only one**.

## 2. Concept Map (how the five things relate)

```
值守（= 一组 session-scope 订阅 + 一个 until）        ← 不是新概念，是一个组合
  ├─ 完成审查    run-review   有判决、有回灌          ← 第一版第 4 条（M9）
  ├─ 静默告警    run-silence  纯通知（M8）
  └─ 终态通知    run-notify   纯通知（M1）

界面右上角（user scope，管理员代配）
  └─ 定时任务    scheduled-task  任务型（M7）
```

**"Watch" — `值守` — is not a new entity**: it is exactly "the few boxes the user ticks at the top-right of the session + an expiry time".
Ticking `完成审查` —— the zh UI label macro.kind.runReview at portal/frontend/src/i18n/locales/zh-CN.ts:2388, the run-review macro —— means watch is turned on.

## 3. Events

| # | Event | Shape | When it triggers |
|---|---|---|---|
| **E1** | run terminal state | edge | after the terminal state is written (`runs.status` + `termination.reason`) |
| **E5** | clock | state | the evaluation loop evaluates it every 60s |
| E2 | end-of-work light | state | **no longer a macro**, demoted to one of the facts in §4 |
| E3 / E4 | port reconciliation / certificate | state | on the books, deferred |

## 4. Fact Collection (the platform's duty; it passes no verdict)

Before a review starts, the platform **puts the following into the work package**. If any item is missing, the agent simply "does not know":

| Fact | Source |
|---|---|
| the original task | the first `user` message in `messages` |
| the executor's last word | the last assistant message |
| `git status --porcelain -uall` | shell (platform side) |
| `git log --oneline -5` | same as above |
| HEAD / whether detached / whether a remote exists | same as above |
| `git diff --stat` | same as above |
| **the verification commands the original run ran, with exit codes** | extracted from the transcript's `tool_result` |
| `termination.reason` / `error_code` / turn count / usage | `runs` |

⚠ **Row 7 is a hard requirement**: the reviewer is read-only ⇒ it cannot run tests ⇒ "was anything verified" can only cite the original run's record.
Without this item it can only guess.

### 4.1 Three more groups of facts to add (added after the 2026-11-15 audit)

**① The review scene** (answers "which artifact is being reviewed"): the review reads the original session's **live directory** (see §5.1);
there is no "frozen snapshot" concept, so we only describe "the live directory at the moment the review started".

| Fact | Why |
|---|---|
| `HEAD` at review start (sha / branch / detached) | states clearly "the repository state of which moment is being reviewed" |
| `git status --porcelain -uall` + a `git diff --stat` summary | the change surface of the working tree at that moment; `--stat` is only statistics, **not a re-verifiable change list** |

**② Binding verification to the review** (answers "do those test results still count"):

| Fact | Why |
|---|---|
| the command verbatim + cwd + exit code + finish time | an exit code alone does not say what was run |
| named failing cases (if any) | "3 failures" is worse than "`not ok 7 - four empty states`" |

⇒ **A read-only review must not claim "tests passed"**. What it may say is: "the original run ran these commands, with exit code Y;
this review did not independently re-verify." These are two things, and the document must keep them apart.

**③ The filter boundary** (answers "is what the reviewer sees complete"):

| Fact | Why |
|---|---|
| which ignored files were excluded (the list) | excluding build configuration makes the agent mistake an incomplete directory for a complete one |
| how secrets/env files were redacted | things like `.env` can neither be handed over nor silently dropped; record "redacted" |

⚠ The audit's own words: "a read-only review need not claim the tests passed" — this is more precise than the original "was anything verified", and has been adopted.

## 5. Review (the only verdict-maker)

| Item | Approach |
|---|---|
| session | a **new session** (`trigger_kind='synthetic'`), same container, **same cwd (the original session's `~/projects/<project-name>`)** |
| review target | the **live directory** (the original session's working directory, no snapshot is built) — see §5.1 for the reasons |
| read-only | jail root = the live directory, `writable: []`, **no `shell` given**, **no note given** |
| tool surface | only `readFile` / `searchText` / `tree` |
| output | see §6 |
| cleanup | none (no copy is made, so there is nothing to reclaim when the review ends) |

### 5.1 Why no snapshot (reading the live directory directly)

The M9 review run points its cwd straight at **the original session's working directory** (the `~/projects/<project-name>` stored in the DB,
the path every ordinary run already uses); it **no longer** does a separate `git worktree add` to build a frozen copy for the review.

The criteria (a standing position, not the narrative of some one incident):

1. **The premise does not hold**: the only hard premise for "it must be a worktree" is "two runs writing the same cwd at the same time".
   But the real workflow is "open a worktree → send an agent to do the work → audit it afterwards"; nobody touches the same directory in between.
   If the premise does not hold, there is no "cannot say which moment's working tree is being pointed at" problem.
2. **Even if it held, it would not be worth the price**: if two agents really did land in the same directory, the only consequence is
   "the review reads a slightly newer state" — it is still judging "was this work done well", and seeing newer code is not a misverdict. Freezing only buys
   "a slightly older consistent view"; it does not buy the correctness of the verdict.
3. **The path problem disappears entirely**: the live directory follows the session convention `~/projects/<project-name>` (`validateRunCwd` accepts it, `portal/src/sessions.js:106`),
   and none of this machinery is introduced: "portal builds it elsewhere, the runner cannot see it, cross-container path translation, orphan sweeping".
   The consistency problem a snapshot would solve costs exactly that machinery; reading the live directory simply does not need it.
4. **Copying is a heavy asset with thin returns**: whole-tree copy / worktree cost grows with project size and dirty-file count,
   plus four gate limits (timeout / bytes / file count / disk), each extra one adding another failure reason; and all of it only buys "a slightly older view".

⇒ **The standing position**: the review reads the **live directory**; consistency is handed to "HEAD at review start + a git status summary" (§4.1) to describe,
rather than being guaranteed by a frozen copy. To turn the review off, ops uses `reviewMode='disabled'` (no copy-related columns are written anymore).

### 5.2 Why read-only must mean "no shell given"

`shell` is `bash -c <command>` with no command allowlist (`runner/lib/shell-tools.js:84-98,192`) **【实测】[measured]**.
`cwd` is only a starting point; `cd ~/projects/foo` escapes the review directory ⇒ the jail cannot govern it.

⚠ Both gates must be closed, and **there are two assembly points**: `runner/worker.js:613-615` (registry) and `:643` (`baseToolSchemas`)
**【实测】[measured]**. Changing only one is the same as changing none.

### 5.3 The lifecycle of the review scene (reading the live directory ⇒ no create/clean step)

After reading the live directory there is **no** pipeline of "build a snapshot / copy over / consistency check / remove the worktree / sweep orphans" —
the review run starts on the live directory and ends when it ends; the platform side produces no copy that needs reclaiming. Therefore:

- **No copying**: no `worktree add` / `diff --binary` / `apply` / `rsync` ⇒ and none of their respective failure reasons either.
- **No consistency check**: no "fingerprint before vs after the copy" comparison; what the review reads is the live directory at review start (the premise is §5.1 criterion 1).
- **No orphan sweeping**: the two columns `macro_runs.worktree_path` / `snapshot_id` are kept (historical data), but are **no longer written**,
  and there is no startup scan to reclaim them.
- **The failure exits converge**: only "review run timeout / LLM failure / work-package build failure / illegal first line / feed-back 409" remain (§5.4),
  and the snapshot-era batch of `worktree_add_failed` / `patch_apply_failed` / `disk_low` etc. is gone.

Read-only is still guaranteed by the jail + "no shell given" (§5.2): the review agent can only read and cannot modify the live directory,
so "reading the live directory" carries no risk of "the review changed the directory".

### 5.4 Five failure exits (each one needs persistent state)

| Situation | `state` | `verdict` | Who is notified | Fed back? |
|---|---|---|---|---|
| review run timeout (8 turns / 240s up) | `failed` | `unclassified` (the zh UI label `未判`, macro.verdict.unclassified at zh-CN.ts:2370) | the user | ❌ |
| LLM / API failure | `failed` | `unclassified` | the user | ❌ |
| work-package build failure (the §4.1 fact collection errored out) | `failed` | `unclassified` | the user | ❌ |
| the first line's format is illegal | `done` | `unclassified` | the user + admins | ❌ (the raw text is stored for humans to read) |
| feed-back 409 `run_in_progress` | `skipped` | **the original verdict is kept** | **nobody is notified** (a human is present) | ❌, recorded as `deferred` |

⚠ The **first four kinds** (timeout / LLM failure / build failure / illegal first line) must all **not masquerade as `red` or `needs-human`**
— they are "not judged", not "judged and not passed", so they all land on `unclassified`, and the UI shows `未判` — that zh UI label reads, in English, "unjudged".

⚠ **The fifth kind (409) is not a failure**: the review **has already reached its verdict**, it just **could not be delivered**.
So `verdict` keeps its original value, `state=skipped`, `skipped_reason=deferred`.
Folding it into `unclassified` would erase one successful review — these are two things and must not be merged.

### 5.5 In-flight reviews when `until` expires

When `until` expires ⇒ `enabled=false`, but **reviews already started are not force-killed**:

| Moment | Behavior |
|---|---|
| reviews started before expiry | allowed to finish within the 8-turn / 240s budget; the result enters the run ledger as usual |
| after expiry | it is **forbidden** to trigger a rectification run or the next review round from it |
| the expiry notification | split into two entries with the "last round's result"; the wording must make clear "after this round there will be no more reviews" |
| the user actively cancels the watch | handled **separately** from natural expiry: an in-flight review may be aborted, recorded as `cancelled_by_user` |

⚠ Without this row you get: a review still running at the moment of expiry comes back and triggers one round of rectification, while the user thought everything was already off.

⚠ **The same UID does not mean "the file system cannot provide read-only"** (I once wrote it that way; it was wrong). The precise statement:
same UID ⇒ **per-session separation cannot be done via ownership / traditional permissions**; read-only is achieved by "swapping the root + empty writable + no shell".

## 6. Storing the Verdict: the Fixed Format of the First Line

The feed-back needs one sentence (free text), and the panel needs to display the verdict (four grades) — both are solved with one minimal contract.

### 6.1 The single mapping table (everything in this document follows it)

| Stored enum (`macro_runs.verdict`) | The model's first line | UI wording | Who produces it |
|---|---|---|---|
| `pass` | `结论：通过` | `通过` | the model |
| `red` | `结论：整改` | `整改` | the model |
| `no-op-claim` | `结论：未证实有改动` | `未证实有改动` | the model |
| `needs-human` | `结论：需人工` | `需人工` | the model |
| `unclassified` | —— | `未判` | **the platform** (incomplete / timeout / illegal first line) |

⚠ **`未判` is a platform status, not a fifth model verdict**; the model must not output it.
`未通过` / `未达成` from the old draft have been replaced everywhere by `整改` per this table, and are **no longer independent storage or parsing enums**.

### 6.2 The first-line contract and fail closed

```
结论：整改
有 3 个未跟踪文件没纳入版本管理：a.js, b.ts, c.md
```

- The platform only accepts **a full match of the first line** against `^结论：(通过|整改|未证实有改动|需人工)$` — that is `VERDICT_LINE_RE` at portal/src/macro-review.js:32
- **the body is fed back verbatim** (prefixed with `[系统]`); no JSON is introduced, no findings array is required
- **illegal output always fails closed**: missing line / leading BOM or Markdown / case or whitespace changes / unknown values / a truncated first line
  ⇒ store the raw text, `verdict=unclassified`, the UI shows `未判`, **no automatic feed-back**, hand it to a human and send a notification
- an incidental `结论：通过` appearing inside the body must not be taken as the first line

⚠ **`needs-human` takes the human exit** (it notifies a person); it does not reuse the `整改`-feed-back action — what it asks for is a human looking, not the AI editing again.

⚠ This is an **intentional trade-off**: the price is that no machine knows "which item of the rectification list is done", so progress can only be read by a human.

## 7. Feed-back (the only loop)

```js
// ⚠ 只在 verdict === 'red' 时执行；needs-human 走人工通知，不走这里
postMessage({
  sessionId: 原会话,
  content: "[系统] <结论之后的正文>",
  triggerKind: 'synthetic',   // CHECK 里已有，零迁移
})
```

| Constraint | Why |
|---|---|
| idempotence `(assignment, anchor, criterion)` | otherwise a rewording feeds back once more, looping forever |
| `depth ≤ 1` | two rounds of "the AI says it worked / the AI says it did not" mean the criterion is unclear |
| `409 run_in_progress` ⇒ record `deferred`, **do not retry** | a human is already present; a bot cutting in only makes it messier |
| the body must start with `[系统]` | what the model reads is a piece of `role=user` text; it does not know this came from the system |

## 8. The UI

### 8.1 Top-right of the session: watch (`session` scope)

```
┌ 会话标题                        [⚙ 值守 ▾]  [⋯] ┐
└─────────────────────────────────────────────────┘

┌ 值守 ▾ ───────────────────────────────────────┐
│ ☑ 完成审查 · 默认             到 11-16 09:00  │
│ ☐ 静默告警                                    │
│ ────────────────────────────────────────────  │
│ 值守中：审查 3 次 · 2 通过 · 1 已整改          │
└───────────────────────────────────────────────┘
```

### 8.2 Top-right of the UI: my templates (`user` scope, configured by an admin on the user's behalf)

```
┌                                        [🔔] [模板 ▾] [头像] ┐
└─────────────────────────────────────────────────────────────┘

┌ 模板 ▾ ─────────────────────────────┐
│ ☑ 定时任务 · 每日 9 点    到 11-16  │
│ ──────────────────────────────────  │
│ 本会话：☑ 完成审查                  │
└─────────────────────────────────────┘
```

### 8.3 The run panel (click watch → an **overlay** right drawer, 480–520px)

⚠ **Overlay, not side by side**. The shape follows `DelegateChildDrawer.vue:217-225`
(`fixed inset-0` + a right-side `absolute inset-y-0 right-0`; at the time of this re-check those classes sit at :272/:280): the message stream is masked, and its position is unchanged after closing.
See [07](07-surfaces-and-panel.md) §11 for the reasons (there is no "persistent side-by-side panel" pattern in this codebase).

```
┌─ 消息流（被遮罩，关闭后位置不变）───────────────┐
│  ……                                            │
│                            值守 · 2 启用   [×]  │
│ ───────────────────────────────────────────── │
│ 12:03 · run 9f3a · judge_done          整改    │
│ 3 个未跟踪文件 → 已回灌                        │
│ ↑82k ↓3.1k · 4m12s                    [展开]  │
│ ───────────────────────────────────────────── │
│ 11:40 · run 7c21 · judge_done          通过    │
│ 机械前置通过 · 审查 1 轮                        │
│ ───────────────────────────────────────────── │
│ 11:02 · run 4b02 · judge_done          未判    │
│ 首行格式非法 · 已转人工                        │
└────────────────────────────────────────────────┘
```

The verdict display words follow the mapping table in §6.1 as their **single source**: `通过` / `整改` / `未证实有改动` / `需人工` / `未判` —— these are the zh UI labels the platform emits, keys verdict.pass / red / noop / human / unclassified in portal/frontend/src/i18n/locales/zh-CN.ts:2366-2370.

### 8.4 What the user sees on returning

```
值守已结束（11-16 09:00 到期）

审查 3 次：
  · 9f3a  整改 → 已回灌（未跟踪文件）
  · 7c21  通过
  · 4b02  需人工（detached HEAD，回灌 1 次后仍未建分支）

[看流水]  [再守一天]
```

**Expiry must be notified**, otherwise the user thinks the watch is still running.

## 9. Phasing: the review enters the first version (M9)

**This is the decision of this round**: the review is no longer a "later candidate"; it enters the first version, numbered **M9**.
The knock-on changes: the catalog in `05-first-macros.md` goes from 3 entries to 4; the "later candidate" annotation on `run-review` in `07-surfaces-and-panel.md` is removed.

The reason: the centre of gravity of the whole framework is the review; the product value of "automatic watch" does not hold without the review.


## 10. Data Shape (shape only, no DDL)

⚠ **This section is an increment on the shapes in [07](07-surfaces-and-panel.md) §6**, not another definition.
The **complete value sets of `status` (the lifecycle) / `criterion` (the criterion) / `skipped_reason` have `07` as their single source**
(including `superseded` / `cancelled_by_user`); this section does not list them again.

⚠ **Correction 2026-11-16**: the first draft merged the lifecycle and the criterion into one column `state` and put it inside the idempotence key — that was wrong
(state transitions would change the unique key ⇒ idempotence fails). It is now split into `status` + `criterion`, see `07` §18.

```
macro_templates      同 07
macro_assignments    07 的字段 + until(timestamptz, UTC 存储)
macro_runs           07 的字段 + 下列 M9 专用列：
                       verdict        enum，见 §6.1（含 unclassified）
                       verdict_raw    text，模型原文（首行非法时供人看）
                       reason         text，失败原因（§5.4 前四行）
                       remediation_text text，回灌正文
                       child_session_id · child_run_id · depth · parent_macro_run_id
                       worktree_path · snapshot_id  历史遗留列（#690 起不再写入，审查读活目录）
```

**There is exactly one idempotence key**, see `UNIQUE (assignment_id, anchor, criterion, bucket)` in `07`.
On M9: `criterion` ∈ `{mechanical, semantic}`, and `bucket` = the id of the run that triggered it.
**`status` is not in the idempotence key** (it changes). **Two sets of constraints never coexist.**

- `until` expiry ⇒ `enabled=false` + one notification. Default **09:00 the next day** (stored in UTC, displayed locally).

## 11. Risks and Defences

| Risk | Defence |
|---|---|
| the feed-back loops | `depth ≤ 1` + the idempotence key |
| the review target keeps changing | while reading the live directory, reading a slightly newer state is not a misverdict (§5.1 criterion 2); the soft-guard "do not start while an active run sits on the same cwd" is kept |
| the user thinks a watch is running when it is not | the expiry notification + the panel's "last evaluation moment" + the admin console's `skipped_reason` |
| the reviewer changed the user's code | the jail + `writable: []` + no shell (the review is read-only, see §5.2) |
| runaway cost | the watch has an `until`; one run's budget is 8 turns / 240s; do not start while an active run sits on the same cwd |

### 11.1 "no active run on the same cwd" must be atomic

⚠ **`capacity=2` by itself is not a lock.** First checking "there is no active run", then starting the review: another run can start between the two steps.

⇒ The criterion must live in **a conditional insert / conditional update in one and the same SQL statement** (or a `SELECT … FOR UPDATE` that locks the registration row for that cwd);
it must not be written as "query once, then start". A failed check / an active run ⇒ record `skipped_reason=active_run_in_cwd` and wait for the next event.

⚠ **This lock must be shared by every run-start path that writes the same cwd** —— a user message, the queue drain,
the M7 scheduled task, the M9 review: all go through the same conditional write. Adding the lock only on the M9 side = no lock at all.

⚠ **Human priority does not rely on `capacity`**: the container's `capacity=2` only says two runs can go in parallel; it guarantees nothing about ordering.
Human priority must be implemented by **session-level mutual exclusion** (one active run per session) plus queueing rules.

**Human priority** (the `08` §11 item) follows the same logic: if the user sends a message while a review is queued ⇒ the review is marked `superseded`,
**an outdated verdict must not be fed back**; on the next start it re-reviews against the new state.

## 12. Undecided

1. Whether the criterion list should be written as a declarative snapshot (today it relies on the facts of §4 + the original task; it is not written as a fixed list).
2. Whether several sessions on the same cwd share one review (letting each keep its own ⇒ 3× the money; sharing ⇒ the idempotence key must include the cwd).
3. ~~the user sends a message while the review is running ⇒ human priority~~ → **decided** (§11.1: the review is marked `superseded`; an outdated verdict is not fed back).
4. Whether the default of `until` may be "indefinitely".
5. **Presentation level**: `surface` is derived from `recipient` (the recipients include the current user ⇒ visible in the foreground; admins only ⇒ silent),
   and failures are routed by recipient too. Where the L1 receipt lands: a standalone `notifications` table (clean) vs reusing the session stream (zero new UI but it pollutes the conversation).
6. UI details: i18n keys, narrow-screen rules, where notifications land, panel pagination and filters, how macro sessions show in the sidebar, front-end test criteria.
