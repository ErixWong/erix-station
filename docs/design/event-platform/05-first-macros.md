# 05 · First-version macro catalog (decision: only E1 + E5; E2/E3/E4 deferred)

> **Language:** English · [简体中文](05-first-macros.zh.md)

> Status: feasibility (2026-11-08). Upstream: the vocabulary of [09](03-macro-model-and-catalog.md), the five cells of [06](03-macro-model-and-catalog.md),
> [08](06-execution-and-recovery.md) on the session scoping. This document answers exactly one thing: **which macros the first version configures, and what goes in each.**

---

## 1. First answer the question "what is a push good for once it's done"

The user's doubt is concrete: **if all I can tell is "was it pushed" and never "is the issue finished," what good is this event?**
This section is the answer; and it is also why E2 is worth keeping in the event list (yet gets no macro in the first version).

### 1.1 An event answers no business question; an event answers only "will this lead to a wrong decision"

"Is the issue done?" is a **business judgment**: you must read the issue status, the code, the review comments —— that is a **semantic source**,
the simplified version explicitly does not do it ([04](01-decision-and-feasibility.md) §9). Force it in, and you get a source that never judges correctly.

E2 answers a **narrow, decidable question**: **are the changes in this directory backed by git.**
It does not claim to know "is the work finished," only "will anything be lost."

### 1.2 "Pushed" and "issue handled" are two separate axes

| Axis | who knows | decidable? |
|---|---|---|
| work all finished | human / review / criteria | decidable only when criteria are given |
| changes backed by git | `git status` + ref comparison | **purely mechanical, always decidable** |

The two axes cross:

| | pushed | not pushed |
|---|---|---|
| **work really finished** | normal wrap-up | **danger**: work is finished, a power cut and it's gone |
| **work not finished** | a half-finished thing pushed (at least not lost) | normal intermediate state |

⇒ E2's value is not in the top-right/bottom-left, but in **the top-left cell**: the work really is finished, the person thinks they've wrapped up, but the thing isn't backed.
This cell is a textbook case of "not knowing leads to a wrong decision" —— **he will open the computer the next day and find yesterday's work is gone.**

### 1.3 So E2 has three uses, and only the second is "verdict-grade"

1. **Wrap-up reminder** (the person forgot to commit) —— useful, but only a reminder; a single cron could do it too.
2. **E1's counter-evidence face** (`judge_done` + `uncommitted`) —— **the real value**.
   E1 is **the executor's self-report**, E2 is an **independent observation**; a verdict must be independent of the executor ([03](02-event-model-and-verdict.md) §14).
   E2 is the station's **cheapest independent witness**: one `git status`, zero model calls.
3. **Pre-handoff confirmation** (run once before leaving for a day/week) —— a variant of use 1.

⚠ **Criterion: an event used only to send reminders can still be an event, but it cannot on its own carry a work item.**
E2 alone ⇒ one reminder; E2 + E1 ⇒ one verdict. So E2 in M2 **never appears alone** ——
and it was entirely deferred by the decision-maker on 2026-11-08 (§2); the cost is in §2.1.

### 1.4 Conversely: what a real "issue completed" event would need

It needs an external issue source (Gitea / GitHub API) ⇒ an enhanced source adapter, bringing three headaches: credentials, rate limiting, status mapping.
The simplified version does not do it. **This is not an omission, it is a boundary** (the split axis in [04](01-decision-and-feasibility.md) §9).

---

## 2. Decision (2026-11-08, decision-maker): the first version does only **E1 + E5**

> In their own words: "I only need the messages of a running session (above all the end message), and the clock —— these two are must-haves. The rest can be set aside for now."

⇒ E2 / E3 / E4 are **all deferred** (E4 was already on hold); §3 of this document keeps only **four: M1 / M8 / M9 / M7**, while M2–M6 stay in the document marked ⏸.
(E2 was later downgraded to being the fact source of M9, no longer a standalone macro; M9 was promoted into the first version on 2026-11-15.)

**This cut is cleaner than six macros, and the reason is not "do less" but "the shape is complete":**

| kept | event shape | the kind of predicate the macro engine must handle |
|---|---|---|
| **E1 run terminal state** | **edge**: happens once at that instant, unchanged after | "it happened" |
| **E5 clock** | **state**: today hasn't ticked yet and the time has passed | "it is now in" |

One of each shape ⇒ **not one line less on the engine side** (the four cells — rule table / predicate / lineage / visible surface — stay as before).
What is cut is the sources, not the skeleton.

### 2.1 ⚠ The cost of cutting E2: the first version has **no witness independent of the executor**

E1 is **the executor's self-report** (the engine says `judge_done`), E2 is an **independent observation** (git says whether the thing is there).
With only E1 left, the sentence "this job is done" can only trust the executor.

- Fully enough for **notifying** —— all you want is "tell me when it's done," no need to verify truth.
- But the **verdict layer ([02](02-event-model-and-verdict.md)) was not verified at all in the plan of the time**: the verdict enum, evidence coordinates,
  `no-op-claim` all spinning idle.

⇒ **"the macro engine ran through" ≠ "the verdict layer is verified."** These two are not the same thing; don't conflate them later.

⚠ **This passage is a 2026-11-08 historical judgment, already superseded by the 2026-11-15 phasing change**:
M9 (review) has been promoted into the first version ⇒ **the verdict layer now has a consumer in the first version** (the four-level enum + evidence coordinates + `no-op-claim`
all land through M9; see [08](08-watch-and-review.md) §6).

---

## 3. First-version macro catalog (**4**)

| # | macro name | anchor (scope) | event + state | action |
|---|---|---|---|---|
| **M1** | `run-terminal-notify` | **session** | E1 terminal state (edge) | A5 in-site notification (optional A4 email) |
| **M8** | `run-silence-alert` | **session** | E1 `run.silent` (**state**) + param `threshold` | A5 notification + stop link |
| **M9** | `run-review` | **session** | E1 terminal state (edge) | start a review run (**read the live directory** `~/projects/<project-name>` + read-only) → one-line reply back (v0.1.x wrote "worktree + read-only", **#690 onward no longer builds a snapshot/worktree** ⇒ [08](08-watch-and-review.md) §5.1) |
| **M7** | `scheduled-task` | **user** | E5 `tick(HH:MM)` (**state**) | A3 start a run (macro session reused) |

⚠ **M9 was added on 2026-11-15** (see [08](08-watch-and-review.md) §9): review was promoted from "later candidate" into the first version.
Reason: the center of gravity of the whole framework is on review; the product value of "automatic watch" does not hold without review.

⚠ **Scope rule (consistent with [07](07-surfaces-and-panel.md) §2.2, finalized in one place)**:

| scope | macro | who assigns | why |
|---|---|---|---|
| `session` | M1 / M8 / M9 | **the user toggles "watch" at the top-right of the session** | what it watches is "the runs in this session"; the session is the natural boundary |
| `user` | M7 | **an admin assigns it to a user in the admin console** | a scheduled task belongs to no session; it starts its own macro session |

⚠ **"Watch" is not a new entity**: it is just "the few session-scope subscriptions ticked at the top-right of the session + one `until`."
Ticking M9 = turning on review watch. See [08](08-watch-and-review.md) §2 for details.

**M1 + M8 together are the complete face of "run's messages"**: M1 handles "it ended" (edge), M8 handles "it stopped talking" (state).
Without M8, the longest kind of failure is exactly the only one that would never be notified. See §4.3 for the reason.

**M7 is exactly that original question**: "run a task automatically on a schedule every day" —— feasible, provided you add
those three from [06](06-execution-and-recovery.md) (the `origin` marker / a deterministic title / jitter to keep `capacity=2` from piling up concurrently)
plus the macro-session reuse of §4.9.

⚠ **`capacity` is actually 2, not 1** (`runner/agentd.js:56` `ERIX_AGENTD_CAPACITY || 2`, `:418` sends it explicitly)
**[measured]**. The same cwd can run two runs in parallel ⇒ jitter must guard not only against "queued in the same minute" but also against "concurrent writes in the same directory."

### 3.1 Deferred (⏸ kept in the doc, not configured in the first version)

| # | macro name | why deferred |
|---|---|---|
| M2 | `done-but-not-committed` | depends on E2 (cut by the decision-maker on 2026-11-08) |
| M3 | `eod-git-sweep` | depends on E2 + E5 |
| M4 | `port-drift-notify` | depends on E3 |
| M5 | `port-pool-audit` | depends on E3 + E5 |
| M6 | `daily-report` | functionally covered by M7 (M7 is its general form); the difference is at the end of §4.8 |

⚠ **M6 is absorbed by M7, not dropped.** A daily report = a special case of "scheduled task + criteria + platform persistence";
the first version builds the general form first, with the daily report as the **first task template** (not a standalone macro).

---

## 4. The five cells, one macro at a time

### 4.1 M1 `run-terminal-notify` (first version, the cheapest one)

```
宏：run-terminal-notify
  audience      all
  anchor_type   会话（作用域 = 这个会话里的 run）
  on_state      E1: run.{终态}              ← 平台定的封闭枚举

  参数（写在宏模板里，第一版不给用户改 —— 见 [11](06-execution-and-recovery.md) §9）
    states    enum[]  默认 [failed, capped, aborted, persistence_failed, guard_unverified]
                      可选加 completed（必须显式勾选）
    channel   enum    默认 site，可选 site+email

  action        A5 站内通知
    user        当前用户
    title       "[{{anchor}}] 运行结束 · {{status}}"
    body        "{{evidence}}\n\n{{url}}"
  criteria      （空 —— 通知型不需要判据）
  budget        max_per_day 20 / quiet_hours 22:00-08:00（窗口内合并成一条）
  notify_on_failure true
```

⚠ **`completed` is not in `states` by default.** Notifying every run = notification fatigue; users turn the whole feature off in three days.
"It succeeded" is the default expectation; only "it did not" needs someone to know. Turning on the completion face is a **user's explicit tick**, not a default value.

⚠ **Ticking may only choose within a closed enum** (the value set of `states` is defined by the platform); users cannot add new terminal states.
The reason is the same as §4.3: a new value = a state no one has reviewed.

### 4.2 M7 `scheduled-task` (first version, the clock's only consumer)

```
宏：scheduled-task
  audience      all
  anchor_type   用户
  on_state      E5: clock.tick          ← 状态型：今天还没 tick 且已过点

  参数（写在宏模板里；`cwd`/`task`/`at` 属于“这个宏干什么”，不是用户偏好）
    at          time      必填（HH:MM，UTC+8）
    cwd         path      必填，必须落在 userspace 白名单内
    task        text      必填（模板，只许白名单变量）
    maxRounds   int       默认 16，范围 1–100
    jitter      duration  默认 10m，范围 0–30m

  action        A3 起一个 run（宏会话，复用）
  criteria      机械判据（见下）
  budget        max_per_day 1
  notify_on_failure true
```

Three rules:

1. **`on_state` is a state, not an edge**: the criterion is "there is no `clock:<date>` tick today and the time has now passed",
   not "it is exactly 09:00 now." Otherwise, when the machine is busy or the process restarts, that beat is gone forever ([09](03-macro-model-and-catalog.md) §14.5).
2. **`jitter` is not optional**: the container-level `capacity=2`; several users' scheduled tasks landing in the same minute means queueing.
   default ±10m, and **one user's multiple scheduled tasks must be staggered** (hashed by macro id, not random).
3. **`notify_on_failure` must be true**: if a task-type failure lands only in a session no one is watching,
   it is the fourth silent way to die that [08](06-execution-and-recovery.md) §6 describes.

⚠ **The first version's `criteria` may only be mechanical**: non-empty output / a persisted file exists / exit code 0.
Semantic criteria ("is this daily report written correctly") need a semantic source or human confirmation; that is the enhanced version.
⇒ the first version **must not** treat "the run is `judge_done`" as a criterion —— that is `no-op-claim` ([03](02-event-model-and-verdict.md) §13).

**Why M6 is deferred but M7 ships**: M6 is the complete form of that one concrete task "the daily report" (including A6 platform persistence + email summary),
M7 is its general skeleton. The first version proves the skeleton first; the daily report is downgraded to one **task template** of M7,
and only after the skeleton runs through do we add back A6's persistence path.

### 4.3 M8 `run-silence-alert` (first version, the "timeout" cell)

```
宏：run-silence-alert
  audience      all
  anchor_type   会话（作用域 = 这个会话里的 run）
  on_state      E1: run.silent              ← 平台定的 state，封闭
  predicate     silent_ms >= threshold      ← 宏模板参数（不是 state 的一部分）

  参数（写在宏模板里，第一版不给用户改）
    threshold   duration  默认 15m  范围 1m–2h
    phases      enum[]    默认 [tool_running]  可选 awaiting_llm

  action        A5 站内通知（带「停止这个 run」链接）
    title       "[{{anchor}}] 已 {{evidence}} 没有反馈"
    body        "最后一条事件是 {{status}}；已静默 {{evidence}}\n\n{{url}}"
  criteria      （空）
  budget        每个 (订阅, run, criterion) 只发一次
  notify_on_failure true
```

#### Why the threshold is a **parameter** and not part of the state

Writing it as `silent_10m` / `silent_30m` (an earlier version of this document wrote it exactly that way) **is wrong**:

- `state` must be closed ([02](02-event-model-and-verdict.md) §2): every N a user fills in creates a new state **no one has reviewed**,
  and the idempotence key becomes non-enumerable, tests cannot cover it exhaustively
- different people's tolerance for "how long counts as stuck" differs tenfold ⇒ it is a **preference**, not a fact about the world

⇒ the correct form: `state = silent` (platform-defined, one value) + `threshold` (a macro-template parameter).
Criterion: **changing it changes "what state the world is in" ⇒ platform-defined; changing only "when to call me" ⇒ macro parameter.**
⚠ Neither goes into the user subscription ([11](06-execution-and-recovery.md) §9): a user may only turn it on/off.

⚠ **the idempotence key must include the subscription**: `(subscription, anchor, criterion, bucket)`. If you write only `(macro, anchor, criterion, bucket)`,
two subscriptions with different thresholds on the same run swallow each other (the earlier one holds the key, the later one is never sent).
This is also one way it differs from other macros: **for a macro that is state-type with a parameterized threshold, the idempotence granularity is the subscription, not the macro**.

#### First split "timeout" into two kinds (this is the most important distinction in this section)

| kind | example | who is responsible | end form | notified? |
|---|---|---|---|---|
| **A. failure-type timeout** | LLM not answering / worker stuck / container dead | engine four-phase timeout, agentd watchdog, reaper | **terminal state** `failed` (or success after requeue) | ✅ **already covered by M1**, just delayed 2–20 min |
| **B. silence-type stall** | a tool is running with no `timeout_ms` | **no one** | **never produces a terminal state** | ❌ today it only turns yellow |

⇒ the "timeout" the user asks about spans both kinds: **kind A already exists (just slow), kind B does not exist at all.**
M8 fills kind B; kind A only needs M1's `failed` wording to carry the `errorCode` "timeout".

⚠ But kind A has **one real gap**: the watchdog retries at most 3 times, worst case **15–20 minutes** before the first terminal state.
In that window the user receives nothing —— so M8 is also worth a **lead time** on kind A (see the phase thresholds below).

#### The station currently has four mutually non-covering silence criteria, **none of which notifies the user**

| criterion | data source | threshold | covers | does not cover |
|---|---|---|---|---|
| engine four-phase timeout | LLM request | first byte 240s / idle 180s | LLM not answering | tool execution period |
| agentd watchdog | IPC `lastIpcAt` | `ERIX_AGENTD_WATCHDOG_MS=300000` | worker infinite loop/stuck | **long tools (kept alive by heartbeat)** |
| reaper lease | claim_token heartbeat | 90s + 15s | container/agentd overall death | the two above |
| frontend stall | `run_events` arrival | 60s | —— | **only turns yellow, no notification** |

⇒ the fourth row is exactly the thing the user wants, and today it **exists only visually**: not watching the screen and you know nothing.
And "not watching the screen" is exactly the whole reason macros exist.

#### The criterion must be "the event sequence number isn't advancing," not "IPC is quiet"

During `shell` tool execution a `shell_liveness` heartbeat is sent every 30s (`worker.js:593-603` states plainly
**"a host-internal signal, must never go through emitEvent"**) ⇒ during a long command **IPC is always there, `run_events` not one**.
The two silence measures are completely different:

- judged by IPC ⇒ a long tool never reports (the watchdog doesn't either, it's kept alive by the heartbeat)
- judged by `run_events` ⇒ a long tool does report, and this is exactly the "no feedback" the user perceives

⇒ take the criterion as **`max(run_events.ts)`** (the table has a `(run_id, seq)` index, one aggregate query per run).

#### ⚠ Parameters must carry an upper bound: if the threshold is too large this macro **fails silently**

`ERIX_AGENTD_WATCHDOG_MS` defaults to **5 minutes**. When a worker really dies the watchdog kills it and requeues,
**the new attempt's event sequence resumes advancing ⇒ the silence timer resets to zero**. So:

- the `awaiting_llm` phase threshold ≥ 5 minutes ⇒ the "worker really died" kind **never reaches** a silence alert (the watchdog beats it to it)
- the `tool_running` phase has no such constraint: the watchdog is kept alive by the `shell_liveness` heartbeat, **it wouldn't act anyway**

⇒ the two phases have **different suggested upper bounds** (not a hard block, but stated plainly on the subscription card):

| phase | suggested range | default | consequence of exceeding |
|---|---|---|---|
| `awaiting_llm` (waiting for the model) | 1m–4m | **default off** (3m when enabled) | the engine's 240s first-byte timeout already errors; at ≥ 5m the alert may never ring |
| `tool_running` (tool running) | 1m–2h | **15m** | none (no one manages this tier, any size is safe) |

⚠ **only `tool_running` is on by default**: the `awaiting_llm` tier already has the engine timeout + M1 as backstop,
turning it on only adds a message that duplicates M1 (unless you want to know even when the engine timeout mechanism itself breaks).

#### The notification must allow one-click stop

Knowing it's stuck but being helpless = no notification. `A7 stop run` already exists (`POST /api/sessions/:id/stop`); put the link right in the notification.
**but never auto-stop**: a long build is legitimate; auto-stopping would kill normal work.

#### It is not a new source

the fact object is **the very same** `run:<id>` as E1, only the state changes from terminal to non-terminal.
⇒ one source can simultaneously have an **edge state** (terminal) and a **state-type state** (silence); the difference is in the evaluation method, not in the source's identity.
See [09](03-macro-model-and-catalog.md) §14.7.

### 4.4 M2 `done-but-not-committed` (⏸ deferred, depends on E2)

```
宏：done-but-not-committed
  audience      all
  anchor_type   目录（作用域 = 我订阅的项目目录）
  on_state      E1: run.completed（judge_done / end_turn）
                ∧ E2: dir.{uncommitted|unpushed|never_fetched}
  action        A5 站内通知 + A1 回投到触发它的那个会话
    text        "这次跑完了，但 {{anchor}} 还有未兜住的改动（{{status}}）。{{evidence}}"
  criteria      （空）
  budget        max_per_day 10 / 同一 (dir, run) 只发一次
  notify_on_failure true
```

**`∧` is two observations at the same instant, not two macros chained.** E2 does not carry its own timing ([09](03-macro-model-and-catalog.md) §14.2),
so the implementation is **taking one E2 snapshot as a side action when E1 arrives**, not waiting for E2 to trigger itself. This distinction is what makes it cheap:
zero new events, zero polling, zero new tables.

⚠ **M2 only notifies, never auto-commits.** An auto-commit would commit half-finished work, `.env`, and junk files all together,
and D9 has ruled that "writes always go through a run, and a person must click." **Making it an auto-commit = trading a small problem for a bigger one.**

### 4.5 M3 `eod-git-sweep` (⏸ deferred, depends on E2 + E5)

```
宏：eod-git-sweep
  audience      all
  anchor_type   用户（作用域 = 我的所有项目目录）
  on_state      E5: clock.tick(18:00) + E2: 任一目录非 synced
  action        A4 邮件 + A5 站内通知（一条汇总）
    to          当前用户（枚举）
    subject     "收工检查 · {{date}}：{{evidence}}"
    text        逐目录一行：{{anchor}} — {{status}} — {{evidence}}
  criteria      （空）
  budget        max_per_day 1 / quiet_hours 命中则顺延到 08:00 首条
  notify_on_failure true
```

⚠ **A summary is a hard requirement, not an optimization.** 10 directories = 10 emails = the user turns this feature off the same day.
one macro = one message, multiple directories on separate lines in the body.

### 4.6 M4 `port-drift-notify` (⏸ deferred, depends on E3)

```
宏：port-drift-notify
  audience      all
  anchor_type   用户
  on_state      E3: port.{assigned_not_listening|listening_not_assigned|duplicate_in_dir}
  action        A5 站内通知（同一 fde 的多条合并成一条）
    body        "{{anchor}}：{{status}} —— {{evidence}}"
  criteria      （空）
  budget        max_per_day 5 / 同一 (port, pid) 只发一次
```

⚠ **`stale` is deliberately not sent.** The observation freshness window is only 45s (#352); once a process exits it is `stale`;
sending it as an event = dozens of "some port has no one listening" each day. It appears only as a footnote in the **summary body**.

### 4.7 M5 `port-pool-audit` (⏸ deferred, depends on E3 + E5)

```
宏：port-pool-audit
  audience      admin
  anchor_type   管理员
  on_state      E5: clock.tick(每日一次) + E3: 差集非空
  action        A3 起一个 run（宏会话，见 §4.7）
    task        模板：列出全部差集条目，逐条判定「该改应用」还是「该改分配」
    maxRounds   16
  criteria      ① 报告文件存在且非空
                ② 差集每一条都有结论（改应用 / 改分配 / 误报）
                ③ 报告里每个端口号都能回溯到 port_observations 的 pid
  budget        max_per_day 1
  notify_on_failure true
```

**this is the only task-type macro "explicitly endorsed by the user"** (in their words: "the port-pool occupancy, that one is fine, it can trigger an audit").
It is **zero-destructive**: it reads two tables + writes a report, changing neither the allocation nor the app.

### 4.8 M6 `daily-report` (⏸ absorbed by M7)

```
宏：daily-report
  audience      all
  anchor_type   用户（不是目录 —— 一个人的日报跨多个项目，见 [08](06-execution-and-recovery.md) §5）
  on_state      E5: clock.tick(09:00)
  action        A3 起一个 run（宏会话，复用）
                + A6 平台落盘 ~/reports/daily/{{date}}.md
                + A4 邮件（正文摘要 + 链接，不做附件）
  criteria      ① 报告文件存在且非空
                ② 至少覆盖 1 个目录
                ③ 每条结论都带 evidence 坐标（run id / sha / file:line）
  budget        max_per_day 1 / 单 run 输入上限见 §7
  notify_on_failure true
```

⚠ **the output is persisted by the platform, not written to a file by the model** ([08](06-execution-and-recovery.md) §1):
the model is jailed in the project cwd, and a file it writes would turn the user's wrap-up light red; the platform writes `~/reports/`, which is in no repo.

### 4.9 "Macro session": a concept M7 cannot avoid

a run must hang on a session (`runs.session_id NOT NULL`), so "file + notification" still needs a session.
The first version suggests: **reuse one macro session per (user, macro)**, `origin = macro:<name>`, title `<宏名> · 长期` — kept verbatim: that is the title format written verbatim in the source comment `portal/src/macro-scheduled.js:58`; the code emits `<template name>` followed by the `· 长期` suffix constant (`MACRO_SESSION_TITLE_SUFFIX`, `:23`), so only the name part is substituted.

Three reasons; the second is the key one:

1. opening a new session each tick ⇒ the sidebar gets jammed with bots, and **memory resets to zero**.
2. **reusing a session makes cross-tick memory hold automatically**: notes are `sessionId`-scoped
   (`<home>/sessions/<sessionId>/notes`); same session ⇒ a note written yesterday is still there today.
   this exactly removes the hard block in [08](06-execution-and-recovery.md) §7 that "cross-session memory does not exist."
3. the risk of a session growing long is controllable: a macro session does 1 run/day, a few rounds/run, about 150 rounds in 30 days,
   far below the bricking band; and read-side folding is already fixed (#351/#352).

⚠ **record the cost honestly**: this is "trading one long session for memory," and with [08](06-execution-and-recovery.md) §3's
judgment that "long sessions carry a bricking risk" it **does not conflict, but is also not free**. The fallback when it really goes wrong is "cut sessions by week",
not "open a new one each tick."

---

## 5. Combinations explicitly not done (more important than what was done)

| combination | why not done |
|---|---|
| E1 + A3 (start another run after a run finishes) | **loop entry**. Doing it must carry a depth cap + lineage; the first version does not open this door |
| E3 + A7 (the set difference ⇒ stop a run) | platform self-healing, not a macro ([09](03-macro-model-and-catalog.md) §14.6) |
| E5 + A1 (schedule posting a line into the user's session) | pollutes the user session; a schedule either starts a run or only notifies |
| **E2 + A3 (light red ⇒ auto-have the AI commit)** | **destructive**: it would commit half-finished work/secrets/junk all together. D9 is explicit that "writes go through a run and a person must click" |
| E1 + A8 (failure ⇒ rebuild the container) | platform self-healing |
| E4 + anything | deferred ([09](03-macro-model-and-catalog.md) §14.4) |

---

## 6. What the first version really has to write new (**four small cells**)

| # | what to write new | scale |
|---|---|---|
| 1 | **evaluation loop**: evaluate all `level` predicates every N seconds (silence + schedule) | small |
| 2 | **macro table + executor + idempotence**: key = `(macro, anchor, criterion, bucket)` | medium |
| 3 | **notification delivery**: A5 needs a UI landing spot; A4 needs a "for-notification" email template path | medium |
| 4 | **visible surface**: "why didn't it fire today" | small but **the easiest to cut, the one that must not be cut** |

**E1 is zero new build**: `runs.status` + `termination.reason` are already in the DB, all that's missing is one predicate to read them.
(the original cell 2 "E3 set-difference computation" is deferred along with E3.)

**E5 is also almost zero new build**: the so-called "clock source" is just one predicate on the evaluation loop ——
"there is no `clock:<date>` trigger record today and now ≥ HH:MM". It needs no cron table, no timer,
only the idempotence table of cell 2. **The silence alert uses the same loop.**
⇒ the real shape of the first version is "**one edge source + one evaluation loop**", not "two sources".

The reason for cell 4: silently-failed "configured but with no consumer" has recurred in the station's history (#331 dead fiber, #371 event landing surface).
a macro that **doesn't fire** and a macro that is **broken** look identical in the interface ⇒ without this cell, the three cells before it are all untrustworthy.

---

## 7. Cost caliber (must be visible in the admin console)

| type | monthly cost per macro |
|---|---|
| notification-type (M1 / M8) | **0 token** |
| task-type (M7) | one run; [measured] single-run input **148k–390k token** ([08](06-execution-and-recovery.md) §4) |

- 1 user × 1 scheduled task = 1 run/day ≈ 30 runs/month ≈ **4.5M–12M tokens/month**
- 20 users ⇒ **90M–235M tokens/month**

⇒ the macro definition must be able to compute this number, and the admin console must display it. **Otherwise no one knows what they have turned on.**

---

## 8. Acceptance: how the macro engine itself counts "done"

| action type | the criterion for "done" |
|---|---|
| notification-type (A1/A4/A5/A6) | delivery succeeded (`mailer.send` ok / in-site notification persisted). **An empty `criteria` is normal** |
| task-type (A3) | goes through [03](02-event-model-and-verdict.md)'s verdict enum, **not looking at the run's `termination`** |

⚠ **`run finished` ≠ "the macro succeeded".** M5/M6's `criteria` failing ⇒ the verdict is `red` or `no-op-claim`,
**even if the run is `judge_done`**. This is exactly why [03](02-event-model-and-verdict.md) exists: the executor's self-report is not a verdict.

---

## 9. Undecided (the decision-maker must rule, don't decide it yourself)

1. ~~M1's `completed` face is off by default~~ → **decided** ([07](07-surfaces-and-panel.md) §21.6).
2. ~~M8's default value and upper/lower bounds~~ → **decided** (§21.6: `threshold=15m`, only `tool_running` on).
3. ~~the UI landing spot for A5 in-site notification~~ → **decided** (§21.3: a standalone `notifications` table + a top-bar bell).
4. ~~M7's time point and `jitter`~~ → **decided** (§21.6: `at` required, `jitter` ±10m).
5. ~~how macro sessions appear in the sidebar~~ → **decided** (§21.4: a separate "Automation" group, collapsed by default).
6. ~~whether the first version is just these three~~ → **decided: four (M1 / M8 / M9 / M7)**, see §3.
   M9 (review) was promoted into the first version on 2026-11-15; only `run-recover` is left for later.
