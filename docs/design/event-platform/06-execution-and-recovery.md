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

## 11. 流程 A：完成 → 审查 → 回灌

> 决策者原话：「针对已经完成的 agent，调用一个 agent 去做 check 和 review，就结果，
> 如果发现未竟事宜，或者 bug，漏洞啥的，怎么把消息灌回去。」

### 11.1 审查者必须是**另一个会话**（这条不能省）

[03](02-event-model-and-verdict.md) §14 的硬口径：判据必须**独立于执行者**。同会话 = 同一份上下文 =
继承执行者已经建立的假设（“我已经改好了”），那不叫审查，叫自审。

⇒ 新会话，`trigger_kind='synthetic'`，`runs.actor='macro:review'`，cwd 与原会话相同。

⚠ 代价如实记：新会话看不到原 transcript ⇒ 必须由**平台拼装证据**（§11.2）。这是可接受的成本，
因为「看得见原 transcript」正是独立性被破坏的原因。

### 11.2 审查者看什么：平台拼装，不让它自己去翻

| 证据 | 从哪来 | 不给会怎样 |
|---|---|---|
| 原任务 | `messages` 首条 user | 它不知道要审什么，只能泛泛点评 |
| 最终答复 | 最后一条 assistant | 只审代码、不审「声称」⇒ 漏掉 no-op-claim |
| `git status --porcelain -uall` | shell | 漏掉「说成了但没提交」 |
| `git log --oneline -5` | shell | 不知道 agent 自己提交过没有 |
| `git diff --stat` 或 `git show --stat HEAD` | shell | 不知道改了哪些文件 |
| 验证命令与退出码 | 从 transcript 的 `tool_result` 里抠 | 不知道它到底跑没跑测试 |

⚠ **不给 diff 全文**（可能几 MB）。给 `--stat` + 路径清单，让它自己按路径 `git diff <path>` 挑着看。
这是「平台拼装证据」的边界：**给坐标，不给全文**。

### 11.3 审查的判据（三条机械可查，不是「你觉得对吗」）

1. **声称做的事有没有对应改动/证据** —— 防 `no-op-claim`（[03](02-event-model-and-verdict.md) §13）
2. **改动有没有被 git 兜住** —— 防「说成了没提交」（D9 的真实事故形状）
3. **有没有跑过验证，退出码是什么** —— 防「我改了但没测」

⇒ 判决只能落在 `{pass, red, no-op-claim, needs-human}` 里，**不许输出自由文本结论**。
`needs-human` 的典型：改动涉及密钥/权限/删除，审查者不该自己判。

### 11.4 怎么把消息灌回去（用户问的核心）

站内有**三条**投递通道，终态之后只有一条是对的：

| 通道 | 语义 | 终态后用它对吗 |
|---|---|---|
| `postMessage` | 新建一个 run | ✅ **对** |
| `queued_inputs`（`follow_up`） | 排给「当前 run 之后」 | ⚠️ 终态时队列刚被 drain，时序靠不住 |
| `steer` | 打断**正在跑**的 run | ❌ 没有活跃 run |

⇒ `postMessage(pool, { userId, sessionId: 原会话, content, triggerKind: 'synthetic' })`
（`portal/src/sessions.js:532`；`trigger_kind` 的 CHECK 里已经有 `synthetic`，
至今零写入者 —— 它就是为这件事留的，**零迁移**）

**灌回去的不是审查报告全文，是一条带判据的指令：**

```
上一轮你声称完成了，但审查发现 3 条未竟事宜：
1. <finding>   证据：<file:line / 命令与输出>
2. ...
请逐条处理；不要重做已完成的部分；处理完请说明每条怎么核实的。
```

为什么不是全文：审查者的推理灌进执行者上下文 ⇒ 执行者会替审查者辩护（"它可能没理解"），
而且上下文暴涨（一次审查报告可能几万 token）。

⚠ **`postMessage` 会 409 `run_in_progress`**（用户刚好发了新消息）。处理 = 记一笔 `deferred`，**不重试**。
理由：人已经在场，机器人插话只会更乱；重试还会和人的消息抢容器里那 2 个槽。

### 11.5 回灌几次：**一次**

```
depth 0：执行 → 审查 → 通过            ⇒ 结束
depth 1：执行 → 审查 → 不通过 ⇒ 回灌
         → 执行 → 审查 → 不通过        ⇒ 停，转人工（邮件）
```

三条理由：

1. **两轮「AI 说成了 / AI 说没成」说明判据本身不清楚**，第三轮不会更清楚
2. **成本**：每次审查 = 一次 run（实测单 run 输入 148k–390k token，
   见 [08](06-execution-and-recovery.md) §4）⇒ 一次回灌 ≈ 2 次额外 run
3. **[03](02-event-model-and-verdict.md) 的「验收带宽」**：AI 自循环把审查量放大，人反而更看不清

---

## 12. 流程 B：失败 → 分诊 → 恢复

> 决策者原话：「针对出错的 agent，触发一个 agent 去做分析，并尝试使其恢复工作，
> 失败了调用邮箱通知用户。」

### 12.1 ⚠ 「出错」不是一个事件，是七种 —— 只有两格半该起 agent

| `termination.reason` / `errorCode` | 平台能自己修吗 | 该谁处理 | 起 agent？ |
|---|---|---|---|
| `failed` + `retryable`（timeout / rate_limited / server / disconnect） | ✅ 重发 | **平台** | ❌ **白烧钱** |
| `failed` + `invalid_messages` | ✅ 读侧折叠已修（#351/#352） | **平台** | ❌ |
| `failed` + 其他（工具/代码错误） | ❌ | **agent 分析** | ✅ |
| `max_rounds_cap` | 半（要判断还剩什么） | **agent 继续** | ✅ |
| `guard_unverified` | 半 | **agent 复核** | ✅ |
| `aborted` | —（用户主动） | 不问 | ❌ |
| `persistence_failed` | ✅ 平台落盘 | **内置告警** | ❌ |

⇒ 给一个 `timeout` 起 agent 去「分析」，它花 30 万 token 得出的结论是「建议重试」。
**这一格必须留在平台侧。**

### 12.2 平台能修的就别起 agent（同 [09](03-macro-model-and-catalog.md) §14.6 的原则）

`retryable` 的重发**甚至不该是宏**，它是 `runs` 状态机的一部分。
⚠ 但现在**没有**这个自动重发 —— 这是**平台的欠账**，不是宏的用例。
把它做成宏会犯「把平台责任转嫁给用户」的同一个错。

### 12.3 起分析 agent 时给它什么

| 证据 | 为什么 |
|---|---|
| `termination.reason` + `errorCode` + 最后一条错误文本 | 不知道死因就只能瞎猜 |
| 最后一次 `tool_use` 与它的 `tool_result` | 崩在哪一步 |
| 原任务 | 要恢复得知道目标 |
| `git status --porcelain` | 有没有半成品，别覆盖掉 |

### 12.4 恢复动作只有两种，都回灌到**原会话**

- **继续**（`max_rounds_cap` / `guard_unverified`）：回灌「你还有预算，继续完成剩下的」
- **修**（工具/代码错误）：回灌「上次失败在 X，先修 X 再继续」

⚠ **这里与流程 A 相反**：审查要**新会话**（独立性），恢复要**原会话**（上下文）。
判据：**要独立性就换会话，要上下文就留会话。**

⚠ `max_rounds_cap` 的「继续」必然是**新 run**（旧 run 的轮数预算已耗尽），
不能在同 run 上加预算 —— 那会破坏「`max_rounds_cap` 是一个确定的终态」这条契约。

### 12.5 恢复失败的出口：邮件（A4）

判决 `needs-human` ⇒ 邮件。正文必须有四件：

```
1. 会话链接（点进去就是现场）
2. 失败原因（reason + errorCode + 一句话人话）
3. agent 尝试过什么（它改了什么 / 诊断结论）
4. 还剩什么没做
```

⚠ **不给「再试一次」按钮**：见 [08](06-execution-and-recovery.md) §6 ——
循环型失败不重放，因为时间/意图已经过期，重放只会重复烧钱。

---

## 13. 回灌是**唯一**能让系统成环的边

前面所有宏都是「事件 → 动作」的一次性边。**回灌把动作的结果重新变成事件的输入** ——
这是整个设计里唯一能成环的地方，也是唯一必须上血统的地方（[02](02-event-model-and-verdict.md) §7）。

### 13.1 血统三件套（零迁移）

| 字段 | 取值 | 现状 |
|---|---|---|
| `runs.trigger_kind` | `synthetic` | CHECK 里已有，**至今零写入者** |
| `runs.actor`（新增） | `macro:review` / `macro:recover` | 需新增列（或先塞进 `termination`/事件 payload） |
| `depth`（可从 actor 链推） | 0 / 1 | 第一版可用「会话内已有几条 synthetic run」代替 |

⚠ `trigger_kind` 的语义是**发起方式**，`actor` 是**谁干的** —— 两者不能合并
（[02](02-event-model-and-verdict.md) 已有这条口径）。

### 13.2 幂等：同一 `(session, run, finding_key)` 只回灌一次

`finding_key` = 审查判决里那条 finding 的稳定标识（例如 `file:line:rule` 的哈希）。
没有它，审查者换个措辞就会触发第二次回灌 —— 那就是成本螺旋的入口。

### 13.3 上限：`depth ≤ 1`（即最多回灌一次）

### 13.4 三种死法

| 死法 | 症状 | 防线 |
|---|---|---|
| **成本螺旋** | 每轮审查都发现新问题，永远不收敛 | `depth ≤ 1` + 每会话每日审查次数上限 |
| **抖动** | 审查者说 A 有问题 → 执行者改 A → 审查者说 A 改坏了 | 只回灌一次；第二次直接转人 |
| **判决漂移** | 同一份产出，两次审查结论不同 | 判据快照（[03](02-event-model-and-verdict.md) §17）；两次差异超阈值 ⇒ 转人 |

---

## 14. 接线点（不造新东西）

| 需要什么 | 已有 | 缺 |
|---|---|---|
| 终态事件 | `runs.status` + `termination` | 一个谓词（[10](05-first-macros.md) §4.1） |
| 起审查 run | `postMessage(triggerKind='synthetic')` | `actor` 标记 |
| 证据拼装 | `messages` 表 + shell（git） | 一个小函数 |
| 判决 | [03](02-event-model-and-verdict.md) 的枚举 | 判决落库（一张小表） |
| 邮件 | `mailer.send({to,subject,text})` | 「通知用」模板路径 |
| 可见面 | 会话内分隔条 | 一行「宏：审查整改（3 条），已回灌」 |

⚠ **可见面不是可选项**：没有它，「审查跑了但没回灌」和「审查根本没跑」在界面上长得一样
（站内 #331 死光纤的同型失败）。

---

## 15. 待定（要决策者拍）

1. **审查者的工具面**：只读（`readFile` / `searchText` / `tree` + 只读 shell）还是全量？
   只读更安全，但它就没法跑测试来验证「测试真的过了」。
2. **审查者能不能顺手改代码**：能 ⇒ 就没有「回灌」这一步（但独立性也没了）；不能 ⇒ 现在的设计。
3. **审查 run 在侧栏怎么显示**：出现一个叫「审查」的会话会不会让用户困惑？
   还是挂在原会话下面（像 delegate 抽屉那样）？
4. **邮件正文给不给 diff 摘要**：给 ⇒ 人不用点开就知道；不给 ⇒ 正文短、必须点进去。
5. **`actor` 放哪**：`runs` 新列（要迁移），还是先塞进 `run_events` 的 payload（零迁移但不可索引）。
