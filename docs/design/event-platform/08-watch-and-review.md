# 08 · Watch and Review (framework finalization draft)

> **Language:** English · [简体中文](08-watch-and-review.zh.md)

> Status: **draft, 2026-11-15, pending review**. Upstream: [05](05-first-macros.md) (the first version's macros),
> [06](06-execution-and-recovery.md) (feeding results back), [07](07-surfaces-and-panel.md) (surfaces).
> This document closes out those rounds of discussion: **one chain, one verdict-maker, one feed-back**.
> The conclusion markers follow 【实测】([measured]) / 【推断】([inference]) / 【未验】([unverified]).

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

**"Watch" (值守) is not a new entity**: it is exactly "the few boxes the user ticks at the top-right of the session + an expiry time".
Ticking "完成审查" (run-review) means watch is turned on.

## 3. Events

| # | Event | Shape | When it triggers |
|---|---|---|---|
| **E1** | run terminal state | edge | after the terminal state is written (`runs.status` + `termination.reason`) |
| **E5** | clock | state | the evaluation loop evaluates it every 60s |
| E2 | end-of-work light | state | **no longer a macro**, demoted to one of the facts in §4 |
| E3 / E4 | port reconciliation / certificate | state | on the books (deferred) |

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
— they are "not judged", not "judged and not passed", so they all land on `unclassified`, and the UI shows `未判` (the zh UI label above: unjudged).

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

- The platform only accepts **a full match of the first line** against `^结论：(通过|整改|未证实有改动|需人工)$` (VERDICT_LINE_RE, portal/src/macro-review.js:32)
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

## 8. 界面

### 8.1 会话右上角：值守（`session` scope）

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

### 8.2 界面右上角：我的模板（`user` scope，管理员代配）

```
┌                                        [🔔] [模板 ▾] [头像] ┐
└─────────────────────────────────────────────────────────────┘

┌ 模板 ▾ ─────────────────────────────┐
│ ☑ 定时任务 · 每日 9 点    到 11-16  │
│ ──────────────────────────────────  │
│ 本会话：☑ 完成审查                  │
└─────────────────────────────────────┘
```

### 8.3 流水面板（点值守 → **覆盖式**右抽屉 480–520px）

⚠ **覆盖，不是并排**。形态照 `DelegateChildDrawer.vue:217-225`
（`fixed inset-0` + 右侧 `absolute inset-y-0 right-0`），消息流被遮罩、关闭后位置不变。
理由见 [07](07-surfaces-and-panel.md) §11（站内没有「并排常驻面板」的范式）。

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

判决显示词以 §6.1 的映射表为**唯一来源**（`通过` / `整改` / `未证实有改动` / `需人工` / `未判`）。

### 8.4 用户回来看到什么

```
值守已结束（11-16 09:00 到期）

审查 3 次：
  · 9f3a  整改 → 已回灌（未跟踪文件）
  · 7c21  通过
  · 4b02  需人工（detached HEAD，回灌 1 次后仍未建分支）

[看流水]  [再守一天]
```

**到期必须通知**，否则用户以为还在守。

## 9. 分期：审查进第一版（M9）

**这是本轮的决策**：审查不再是「后续候选」，进第一版，编号 **M9**。
连带改动：`05-first-macros.md` 的目录从 3 条变 4 条；`07-surfaces-and-panel.md` 撤掉
「`run-review` 是后续候选」的标注。

理由：整个框架的重心在审查上；「自动值守」这个产品价值离开审查就不成立。

## 10. 数据形状（只写形状，不写 DDL）

⚠ **本节是 [07](07-surfaces-and-panel.md) §6 形状的增量**，不是另一份定义。
`status`（生命周期）/ `criterion`（判据）/ `skipped_reason` 的**完整取值以 `07` 为唯一来源**
（含 `superseded` / `cancelled_by_user`），本节不重复列。

⚠ **2026-11-16 修正**：初稿把生命周期与判据合成一列 `state` 并放进幂等键 —— 那是错的
（状态迁移会改变唯一键 ⇒ 幂等失效）。现已拆成 `status` + `criterion`，见 `07` §18。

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

**幂等键只有一套**，见 `07` 的 `UNIQUE (assignment_id, anchor, criterion, bucket)`。
M9 上：`criterion` ∈ `{mechanical, semantic}`、`bucket` = 触发它的 run id。
**`status` 不进幂等键**（它会变）。**不并存两套约束。**

- `until` 到期 ⇒ `enabled=false` + 一条通知。默认**次日 09:00**（存 UTC，显示本地）。

## 11. 风险与防线

| 风险 | 防线 |
|---|---|
| 回灌成环 | `depth ≤ 1` + 幂等键 |
| 审查对象在变 | 读活目录时读到稍新的状态不算错判（§5.1 判据 2）；仍保留「同 cwd 有活跃 run 不启动」的 soft-guard |
| 用户以为在守、其实没守 | 到期通知 + 面板「上次评估时刻」+ 管理台 `skipped_reason` |
| 审查者改了用户代码 | jail + `writable: []` + 无 shell（审查只读，见 §5.2） |
| 成本失控 | 值守有 `until`；单次预算 8 轮 / 240s；同 cwd 有活跃 run 不启动 |

### 11.1 「同 cwd 无活跃 run」必须是原子的

⚠ **`capacity=2` 本身不是锁。** 先查"没有活跃 run"、再启动审查，两步之间另一个 run 可以起来。

⇒ 判据落在**同一条 SQL 的条件插入/条件更新**里（或 `SELECT … FOR UPDATE` 锁住该 cwd 的登记行），
不能写成"查一次、然后启动"。查失败/有活跃 run ⇒ 记 `skipped_reason=active_run_in_cwd` 并等下一个事件。

⚠ **这把锁必须被所有会写同一 cwd 的 run 启动路径共用** —— 用户发消息、队列 drain、
M7 定时任务、M9 审查，全部走同一个条件写入。只在 M9 这边加锁 = 没锁。

⚠ **人优先不靠 `capacity`**：容器 `capacity=2` 只说明能并行两个，不保证先后。
人优先必须由**会话级互斥**（同会话单活跃 run）+ 排队规则落实。

**人优先**（`08` §11 那条）同理：用户发消息时若审查在排队 ⇒ 审查标 `superseded`，
**不得回灌过期结论**，重新开始时针对新状态重审。

## 12. 待定

1. 判据清单要不要写成声明式快照（现在靠 §4 的事实 + 原任务，没写成固定清单）。
2. 同 cwd 多个会话是否共享一次审查（允许各挂各的 ⇒ 3 倍钱；共享 ⇒ 幂等键要含 cwd）。
3. ~~审查期间用户发消息 ⇒ 人优先~~ → **已定**（§11.1：审查标 `superseded`，不回灌过期结论）。
4. `until` 默认值是否允许「长期」。
5. **呈现级别**：`surface` 由 `recipient` 推导（收件人含当前用户 ⇒ 前台可见；只给管理员 ⇒ 静默），
   失败也按收件人分流。L1 回执落哪：独立 `notifications` 表（干净）vs 复用会话流（零新 UI 但污染对话）。
6. UI 细节：i18n 键、窄屏规则、通知落点、面板分页筛选、宏会话在侧栏怎么显示、前端测试判据。
