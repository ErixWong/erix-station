# 09 · Observability: how to answer "did it run, and what was the result"

> **Language:** English · [简体中文](09-observability.zh.md)

> Status: feasibility study, 2026-11-15. Upstream: [05](05-first-macros.md) the first version's macros, [07](07-surfaces-and-panel.md) the three surfaces,
> [08](08-watch-and-review.md) the verdict contract.
> This document answers exactly one thing: **did each firing actually happen, what was the result, and why did it not happen —— where do you look.**
> The conclusion markers follow 【实测】 = [measured] / 【推断】 = [inference] / 【未验】 = [unverified].

---

## 0. Why this has to land first

Every mechanism above (events, criteria, feed-back, the review reading the **live directory**) rests on being able to see what happened. (In v0.1.x this cell reads worktree: after #690 dropped the snapshot / frozen copy, the review reads the original session's live directory directly ⇒ [08](08-watch-and-review.md) §5.1)
**Without observability the whole thing cannot be verified** —— the "configured but there is no consumer" pattern that keeps recurring on this station is exactly this cell being missing
(#331 the dead fibre link, #371 the event hand-off surface) **【实测：既有事故】[measured: incidents that already happened here]**.

## 1. "Did it run?" is three different questions

This is the cell most easily got wrong. Merge them into one status and it can never be untangled again.

| # | Question | Where to look | Data |
|---|---|---|---|
| ① | **Did the platform even look?** | the subscription card's **evaluation watermark** | `macro_assignments.last_evaluated_at` |
| ② | **It looked —— did it match?** | the ledger list (a row exists only on a match) | whether `macro_runs` has a row |
| ③ | **It matched —— did it succeed?** | that ledger row's status + verdict | `status` / `verdict` / `reason` |

⚠ **Key point: no match writes no record.** Otherwise every "run × template" would have a row —— pure noise.
So "did it look" **cannot be proven by records, only by the watermark**. These two must be designed as a pair; drop either one and the question cannot be answered.

### 1.1 The watermark's write semantics (added 2026-11-15, an audit blocker)

⚠ **The order decides whether it can serve as evidence**: the evaluation must succeed first, then the watermark advances.
The reverse (write the watermark first, then evaluate) makes a subscription whose evaluation threw an exception look healthy —— which hides exactly the thing this is supposed to catch.

| When | Action |
|---|---|
| evaluation **succeeded** (matched or not) | `UPDATE … SET last_evaluated_at = now()` |
| evaluation **threw** / this subscription was skipped without being evaluated | **no write** (stays stale ⇒ surfaces as "the loop is broken") |
| first subscription | `last_evaluated_at = NULL` (the UI shows "not evaluated yet") |

**Staleness threshold**: `now() - last_evaluated_at > 3 × evaluation interval` (default interval 60s ⇒ **180s**) counts as stale.
The 3× headroom is there because a single evaluation round can be slow (it queries git and run state).

**Write load**: every round writes one UPDATE per subscription. N = the number of active subscriptions (the first version assumes 20 users × 3 ≈ 60).
⇒ 60 UPDATEs / 60s = **1 per second**, **【推断】[inference]** acceptable; but **no batched write**, because each subscription must record
"which one succeeded" (a batched write would advance the failed ones as well).

⚠ If N ever reaches the thousands, switching to "write only the successful ones, leave the failed ones alone" still holds, but the UPDATE frequency needs to be assessed.
No premature optimisation now.

## 2. The four-state decision table (the core)

Given one subscription, three values are enough to locate a single cell:

| Watermark | Row in the ledger? | `status` | Conclusion | What to check |
|---|---|---|---|---|
| present, and fresh | ❌ | — | **no match** (normal) | whether the criteria are too strict |
| present, and fresh | ✅ | `pending` | **registered, waiting for a slot** | queued, normal |
| present, and fresh | ✅ | `running` | **executing right now** | past its budget and still not terminal ⇒ see below |
| present, and fresh | ✅ | `skipped` | **matched but skipped** | `skipped_reason` |
| present, and fresh | ✅ | `done` / `failed` | **execution finished** | `verdict` |
| present, and fresh | ✅ | `superseded` | **pushed aside by something given priority** | it will be re-reviewed against the new snapshot |
| **absent / stale** | — | — | **the evaluation loop did not run** (platform failure) | the portal process |

⚠ **The convergence rule for a wedged `running`** (a missing cell an audit pointed out): `running` and
`now - started_at > 2 × per-run budget` (8 turns / 240s ⇒ **480s**) ⇒ the UI labels it "suspected wedged",
it does **not** change the state by itself (the platform does not rewrite facts); it raises one built-in alert.

⚠ This cell is **a different matter from a stale watermark**: a stale watermark = the loop stopped turning; a wedged `running` = the loop is turning but that one execution never came back.

⚠ **A stale watermark + historical rows present**: the two signals are displayed side by side and never overwrite each other ——
the historical rows tell you "what ran in the past", the watermark tells you "is it still turning now".

**The last row is the only one that needs an alert**; the first four are all normal semantics.

⚠ **No record ≠ not executed.** Displaying both "no match" and "the loop is dead" as "no records"
is dressing a platform failure up as ordinary quiet —— a pit this station has fallen into.

## 3. The user surface: the in-session watch drawer

Opened from the `⚙ Watch` entry at the top-right of a session: **an overlay right drawer, 480–520px wide**
(the shape follows `DelegateChildDrawer.vue:217-225`, not side by side; see [07](07-surfaces-and-panel.md) §11).

```
┌─ 消息流（被遮罩）────────────────┬ 值守 ─────────────────────────┐
│                                  │ 2 个启用 · 到 11-16 09:00  [⚙]│
│                                  │ ┌ 筛选 ────────────────────┐  │
│                                  │ │ [全部▾] [全部判决▾]      │  │
│                                  │ └──────────────────────────┘  │
│ ── 宏：完成审查 · 整改 ──────────│ 14:03 · run 9f3a · judge_done │
│                                  │   整改 · 3 个未跟踪文件        │
│                                  │   → 已回灌到本会话             │
│                                  │   ↑82k ↓3.1k · 4m12s   [展开] │
│                                  │ ──────────────────────────── │
│                                  │ 13:50 · run 7c21 · judge_done │
│                                  │   通过 · 机械前置通过          │
│                                  │ ──────────────────────────── │
│                                  │ 12:40 · run 8a11 · judge_done │
│                                  │   跳过 · 你刚发了消息          │
│                                  │ ──────────────────────────── │
│                                  │ 本会话 ↑124k ↓9.2k  [估算详情]│
└──────────────────────────────────┴───────────────────────────────┘
```

### 3.1 The top of the drawer: the subscription card (answering "is it alive?")

```
┌ 值守 ──────────────────────────────────────┐
│ ☑ 完成审查 · 默认      到 11-16 09:00      │
│   上次评估 14:03:12 · 命中 3 · 跳过 1      │
│ ☐ 静默告警 · 15m                           │
│ ─────────────────────────────────────────  │
│ [停用全部]                                 │
└────────────────────────────────────────────┘
```

**The "last evaluated 14:03:12" line is the only platform-health signal a user can see.**
Without it, a user cannot tell "it never fired" apart from "it is broken".

### 3.2 The user gets exactly two filters

| Filter | Why |
|---|---|
| template | "I only want to see the review ones" |
| verdict | "I only want to see the ones that did not pass" |

⚠ **Invisible to users**: the raw `skipped_reason` enum (shown to them in human words), `snapshot_id`,
the raw error codes in `reason`, `worktree_path` —— those belong to the admin's diagnostic surface.

### 3.3 The human-wording mapping of `skipped_reason` that users see

| Internal value | What the user sees |
|---|---|
| `budget_exhausted` | `今日额度用完` (sample count 20/20) · amber + "view quota" —— the zh UI label macro.skip.budget at portal/frontend/src/i18n/locales/zh-CN.ts:2374 |
| `quiet_hours` | `静默时段（22:00–08:00）` —— the zh UI label macro.skip.quietHours at portal/frontend/src/i18n/locales/zh-CN.ts:2375 |
| `human_present` | `你刚发了消息，不插话` —— the zh UI label macro.skip.humanPresent at portal/frontend/src/i18n/locales/zh-CN.ts:2376 |
| `run_in_progress` | `会话里有 run 在跑` —— the zh UI label macro.skip.runInProgress at portal/frontend/src/i18n/locales/zh-CN.ts:2377 |
| `deferred` | `会话里有 run 在跑，等它结束再送` —— the zh UI label macro.skip.deferred at portal/frontend/src/i18n/locales/zh-CN.ts:2378 |
| `deferred_timeout` | `等排位超过 10 分钟，放弃` —— the zh UI label macro.skip.deferredTimeout at portal/frontend/src/i18n/locales/zh-CN.ts:2379 |
| `active_run_in_cwd` | `同一目录有 run 在跑` —— the zh UI label macro.skip.activeRunInCwd at portal/frontend/src/i18n/locales/zh-CN.ts:2380 |
| `cancelled_by_user` | `你取消了值守` —— the zh UI label macro.skip.cancelledByUser at portal/frontend/src/i18n/locales/zh-CN.ts:2381 |

⚠ `human_present` **states a neutral fact and never blames the user** (it does not say "because you were talking").

## 4. The admin console: List + Filter Panel

A new tab "Execution history", alongside "Templates":

```
用户 / 模型 / 仓库 / 发信 / 证书 / 号池 / 模板 / 执行历史
```

```
┌ 执行历史 ─────────────────────────────────────────────────────────┐
│ ┌ 筛选 ──────────────────────────────────────────────────────────┐ │
│ │ 模板 [全部 ▾]  状态 [全部 ▾]  判决 [全部 ▾]                   │ │
│ │ 时间 [近 7 天 ▾]  用户 [全部 ▾]        [清除]  [刷新]         │ │
│ └────────────────────────────────────────────────────────────────┘ │
│                                                                    │
│ 近 7 天：触发 412 · 完成 361 · 跳过 42 · 失败 9                    │
│          通过 320 (88.6%) · 整改 33 · 未判 8 · ↑48.2M              │
│ ────────────────────────────────────────────────────────────────── │
│ 时间        模板             用户   触发            状态     判决   │
│ ────────────────────────────────────────────────────────────────── │
│ 11-15 14:03 完成审查·默认   alice   run 9f3a 终态  done     整改  │
│ 11-15 13:50 完成审查·默认   alice   run 7c21 终态  done     通过  │
│ 11-15 13:22 完成审查·默认    wang   run 4b02 终态  failed   未判  │
│ 11-15 12:40 静默告警·15m    alice   run 8a11 静默  skipped   —    │
│ 11-15 09:00 号池审计         admin  clock 11-15    done     整改  │
│ ────────────────────────────────────────────────────────────────── │
│                                    [加载更多]（keyset 分页）       │
└────────────────────────────────────────────────────────────────────┘
```

### 4.1 Five filters, all of them landing on indexed columns

| Filter | Values | Why it must exist |
|---|---|---|
| template | the "All" option —— the emitted label is macro.filter.allTemplates `全部模板` at portal/frontend/src/i18n/locales/zh-CN.ts:2345 | pin down which template has the problem |
| **status** | `done` / `failed` / `skipped` / `running` | **they must stay separate** —— "skipped" and "failed" are two different things |
| **verdict** | `通过` / `整改` / `未证实有改动` / `需人工` / `未判` —— the five zh labels the platform emits: keys verdict.pass / red / noop / human / unclassified at portal/frontend/src/i18n/locales/zh-CN.ts:2366-2370; the en labels read Pass / Rework / Change unproven / Needs a human / Unjudged | quality at a glance |
| time | last 24h / 7 days / 30 days / custom | default 7 days (the table grows without bound) |
| user | everyone + the list of user names | pin down the person, **not the session** |

⚠ **The summary has to follow the filter** —— otherwise "Pass 320 (88.6%)" would not line up with the 3 rows the filter returned,
and the user would assume something is broken.

⚠ **No session column, no "open the session" link** (decision-maker, 2026-11-15: the admin back office may not track
a specific session, that is the FDE user's own business). Expanding a row reveals **facts**, not the session.

### 4.2 Details: facts + timeline

```
┌ run 4b02 · 完成审查 · 默认 ────────────────────────────┐
│ 状态    failed                                        │
│ 原因    审查 run 超时（8 轮 / 240s 到点）              │
│ 判决    未判（unclassified）                           │
│ 快照    snapshot 3f9a… · 变更 12 文件 · 未跟踪 3        │
│ 动作    未回灌 · 已通知用户                            │
│ 成本    ↑82k ↓3.1k · 4m12s                             │
│                                                       │
│ 时间线                                                 │
│  14:03:12  触发（run 9f3a 终态 judge_done）            │
│  14:03:14  读活目录（12 文件）                          │
│  14:03:15  审查 run 启动                               │
│  14:07:15  超时 → 未判                                  │
│  14:07:16  活目录未改动 · 用户已通知                    │
└───────────────────────────────────────────────────────┘
```

**The "timeline" is the key to diagnosis** —— with only the final state you cannot tell which step wedged.

### 4.3 Why the admin needs this page

| Scenario | What happens without it |
|---|---|
| a template is built and nobody uses it | you cannot tell whether nothing ever fired, or everything fired and every one was skipped |
| one template keeps coming back `unclassified` | users complain "the review is useless", the admin cannot find the root cause |
| cost suddenly rises | you can only see the grand total, not which template caused it |
| you want to disable a template | you cannot see the blast radius (how many runs, how many people) |
| **the results of a template with `audience=admin` running on its own** | the pool audit ran to completion and the admin has nowhere to read its conclusion |

The last row is the direct consequence of "admins run templates too": **an admin-scope template feeds back into no user session,
only the admin console can show its result**.

## 5. The difference between the two sides (one table)

| | Admin console | User |
|---|---|---|
| scope | every user | only their own sessions |
| filters | template / status / verdict / time / **user** | template / verdict |
| columns | time / template / **user** / trigger / status / verdict | time / trigger / verdict / action |
| details | snapshot id / `reason` / timeline / cost | the verdict + the rework body + cost |
| session link | ❌ | ✅ (it is this very session) |
| paging | keyset + load more | the latest 20 rows, scroll to load |

## 6. Where the data comes from (no new table)

```
macro_runs  已有：assignment_id · anchor · criterion · bucket · status
                  · verdict · skipped_reason
                  · started_at · finished_at · child_run_id · depth
                  · verdict_raw · reason · worktree_path · snapshot_id
  JOIN macro_assignments  → user_id
  JOIN macro_templates    → name / kind
  LEFT JOIN runs (child_run_id) → usage（token / 轮数）
```

**One query, a three-table JOIN** (not "one JOIN"); no event bus, no materialised view.
⚠ The templates side uses `LEFT JOIN`: a soft-deleted template must still be able to show its name (end of [07](07-surfaces-and-panel.md) §2.3).
⚠ A hard delete only happens when "nothing in `macro_runs` / `notifications` points at it" —— so `LEFT JOIN` only backstops soft deletes; a hard delete cannot lose history.

⚠ **One new column**: `macro_assignments.last_evaluated_at` (the watermark from §1).
This is the only field this document needs to add to the data shape —— without it, question ① cannot be answered.

## 7. Paging and retention

⚠ The execution history **grows without bound**, so you cannot just draw "the most recent few".

| Item | First-version approach |
|---|---|
| paging | keyset `WHERE (started_at, id) < (?, ?)`, following the existing shape of `listSessions` |
| filter indexes | `(template_id, started_at)` / `(status, started_at)` / `(user_id, started_at)` |
| export | ❌ explicitly not done (it would bypass the permission surface) |
| retention | same as `audit_log`: nothing deleted, but only the last 7 days are queried by default |

## 8. How the summary is counted

```
近 7 天：触发 412 · 完成 361 · 跳过 42 · 失败 9
         通过 320 (88.6%) · 整改 33 · 未判 8 · ↑48.2M
```

⚠ **"Skipped 42" has to stay on its own line**, it must not be merged into "completed".
A high skip rate means the parameters are misconfigured (for instance a quiet period set too wide), yet it looks like "everything is fine".

⚠ **The percentage's denominator is "completed", not "fired"** —— the skipped ones have no verdict and must not enter the denominator.

## 9. Where the implementation lands

| Piece | Location | Order of magnitude in lines |
|---|---|---|
| `AdminMacroRunsView.vue` | the admin console's new tab | ~380 |
| `MacroDrawer.vue` | the workbench (the user's panel) | ~320 |
| `MacroRunFilter.vue` | the shared filter bar, `props.scope: 'admin' \| 'user'` | ~90 |
| `GET /api/admin/macro-runs` | the admin console | 5 filters + keyset |
| `GET /api/sessions/:id/macro-runs` | the user | 2 filters + keyset |

⚠ **One shared filter component, two APIs** —— do not build "one API carrying a `scope` parameter",
that would scatter the permission decision across the query conditions.

## 10. Undecided

1. Whether the admin console's "user" column shows the full name or a masked form (`e***c`). This document leans toward the full name —— the core rule is "you may not see what the user talks about",
   and "whose template failed" is operationally necessary information that carries no content.
2. Whether the user panel gets a debug switch for "show the evaluations that did not match" (off by default).
3. The timeline's granularity: record only the key nodes (this document) or every event.
