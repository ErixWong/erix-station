# 04 · Scenario stress test: six typical macros, built one by one

> **Language:** English · [简体中文](04-scenarios.zh.md)

> Status: feasibility (2026-11-07). Method: take real scenarios and **press** the macro's five cells ([06](03-macro-model-and-catalog.md) §3),
> and what cracks is worth more than what does not —— §8 summarises six cracks, three of which [06](03-macro-model-and-catalog.md) wrote too narrowly.

---

## 1. How to read this

Every scenario fills in the same table: `anchor_type` / `on_state` / `action` / `criteria` / `budget`.
The cell you cannot fill is the design gap. **Do not invent a value just to make the table look good.**

---

## 2. Scenario 1: session completed → automatically mail the user (the example the user raised)

| Cell | Value |
|---|---|
| `anchor_type` | **session** (not directory —— see §8.C) |
| `on_state` | `session.completed` (**derived value**, see below) |
| `action` | **notification type**: send one letter through the mail channel (no run started) |
| `criteria` | **zero** (no acceptance needed —— it only notifies, it does not do work) |
| `budget` | N letters per session per day + a **quiet period** (see §8.D) |

**"Completed" is not a state, it is a judgement.** The DB has no "completed" column, only
`runs.status='finished'` + `termination.reason` with ten values. So the source must **derive** it:

```
session.completed  :=  status='finished'  AND  reason IN ('judge_done','end_turn')
session.failed     :=  status='failed'    (including persistence_failed / final_guard_unverified)
session.capped     :=  reason='max_rounds_cap'
session.aborted    :=  reason='aborted'     ← the user's own stop button, not a failure
```

⚠ **The derivation rule must be written into the source's definition and versioned, it cannot hide inside the macro.** Otherwise "completed" gets two definitions:
the mail macro counts `end_turn` as completed, the daily-report macro counts only `judge_done` —— **one word, two semantics**,
and that is exactly the kind of pit this station keeps stepping into (one thing, two visibilities / two observation surfaces).

**Why it is a very good second macro**:

- zero criteria, zero cost (no run started, no token burned);
- direct value (the person is not in front of the computer);
- but it **exposes three design gaps at once** (§8.A / C / D).

**One question that must be answered first**: is `object_key` the session or the run?
- If it is the **session**: the second run finishing in the same session ⇒ the idempotence key `(session, completed)` equals the first one ⇒ **the second letter is swallowed**.
- So `object_key` must be **`run:<id>`**, `state=completed`. ⇒ **one letter per run**.

This is §8.B: **the granularity of `object_key` decides the idempotence semantics; pick wrong and you either drop sends or repeat them.**

---

## 3. Scenario 2 (**counter-example**): a session bricks → inspection / reminder —— this **is not a macro**

| Cell | Value |
|---|---|
| `anchor_type` | ~~session~~ |
| `on_state` | ~~`session.bricked`~~ |
| `action` | ~~start a run that runs inspection SQL and fixes the data~~ |
| `criteria` | ① the next message send no longer reports `invalid_messages`; ② the fixing `UPDATE` affects 1 row (not 0 —— this station has stepped on "`UPDATE 0` looks like idempotence but wrote nothing at all"); ③ the backup table's `jsonb_array_length` matches before and after |
| `budget` | ~~once per session per day~~ |

**I first wrote this cell as a macro, and that was wrong.** The test is one sentence: **can the platform fix this thing itself?**

- **Yes.** A bricked session is **the platform's own defect** (the ledger-shape family, repaired six rounds on this station), not a fact about the world.
- Making it a macro = asking the user to configure a rule that watches the platform's bug ⇒ **it offloads the platform's responsibility onto the user**.

**A second independent test points to the same conclusion**: repairing the ledger is a **destructive** action (`UPDATE` on historical rows), and the macro model deliberately does not grant that capability
([06](03-macro-model-and-catalog.md) §4). **Anything that needs "destructive + human confirmation" is not a macro, it is a work order.**

⇒ Its correct form is **a built-in platform alert + an ops manual** (`docs/ops/transcript-ledger-inspection.md`):
not configurable, not switchable off, needs no user-supplied criteria, does not go through the macro engine. See [09](03-macro-model-and-catalog.md) §14.2.

⚠ **This counter-example is worth far more than it would have been as a positive example**: it yields a test you can reuse,
and if the "event table" takes in platform faults, **it turns into a bug list** —— and a bug list is endless.

## 4. Scenario 3: end-of-day reminder (git light red/yellow)

Already designed, see [06](03-macro-model-and-catalog.md) §12. Summary:

| Cell | Value |
|---|---|
| `anchor_type` | directory |
| `on_state` | `gitlight: uncommitted` (🔴) or `unpushed` (🟡) |
| `action` | notification type: deliver one line to that directory's most recently active session |
| `criteria` | `git status --porcelain -uall` is empty ∧ (when there is a remote) `HEAD == refs/remotes/<r>/<br>` |
| `budget` | once per directory per day |

**Its unique value: it validates the whole chain without burning money.** source → shadow table → predicate → edge/state → action → lineage → visibility,
all seven segments traversed once, cost ≈ 0.

---

## 5. Scenario 4: upstream release → investigation → dispatching work

| Cell | Value |
|---|---|
| `anchor_type` | **repository** (`erixwong/erix-agent`, and this station's pin) |
| `on_state` | `npm: new-version` → then subdivided by a semantic source into `trivial` / `breaking` / `blocked-by-upstream` |
| `action` | `trivial` → task type, start a run that bumps the pin; `breaking` → notify a person with evidence attached; `blocked` → silent backoff |
| `criteria` | ① the engine version-line gate stays in sync at 3 places; ② the bundled contract suite has zero relaxations (if it goes red, either fix the code or record the reason); ③ the full set of `termination.reason` is on record item by item; ④ the root/runner/frontend three baselines give numbers and **green is judged by the exit code** |
| `budget` | once per repository per day (a real release does not happen three times a day) |

**It is the only scenario that needs two sources chained**: the mechanical source (`dist-tags.latest`) produces events,
the semantic source (a run) produces **a judgement with evidence** (which two package directories' diff was read, which criteria went red, the `shasum` of `npm pack`).

**⚠ A real lesson must be written into the criteria**: the upstream docs said 16 exports were deleted, while on npm not a single one was (§8.86).
⇒ **The criteria must not read the CHANGELOG, only the package's real artefacts** (`npm pack` + `dist.shasum` reconciliation + unpack and `grep` the export surface).
This is what "evidence must be re-checkable" looks like concretely inside a macro.

---

## 6. Scenario 5: every day at 9 → yesterday's daily report

| Cell | Value |
|---|---|
| `anchor_type` | **user** (covering all their directories) —— a fifth anchor type, see §8.C |
| `on_state` | `clock: 09:00` (clock source, **edge** trigger: once a day) |
| `action` | task type: start a run that summarises yesterday (which runs, which commits, which went red and then turned green) |
| `criteria` | ① every conclusion carries coordinates (run id / sha / file name); ② **"should" and "maybe" must not appear**; ③ the report lands in a file (it must not live only inside the conversation) |
| `budget` | once per user per day |

**The clock source is special**: it is not "some object is in some state", it is "the time has come". So its `object_key` is the date
(`clock:2026-11-08`), `state='tick'` —— **the idempotence key is therefore naturally "once a day"**, no extra de-duplication needed.
This is the only place where the clock source is simpler than the other sources.

⚠ **But it is the trap of a "state type" disguised as an "edge type"**: if the tick is skipped because capacity is full, `clock:2026-11-08`
that day never gets a `tick` ⇒ the daily report is **silently missing**. ⇒ The clock source's predicate must be able to catch up:
"today has no `tick` yet and 09:00 has passed" is the trigger condition, not "exactly 09:00".

**This shares its root with §8.87 on this station**: a criterion placed on "exactly that instant" is gone once you miss it; only one placed on a "state" can catch up.

---

## 7. Scenario 6: the preview port is up but the app answers 502

| Cell | Value |
|---|---|
| `anchor_type` | **port** (or directory) |
| `on_state` | `preview: listening-but-unhealthy` |
| `action` | notification type: deliver one line to that directory's session (attaching "what 403 and 502 each mean") |
| `criteria` | inside the container, `curl -sS -o /dev/null -w '%{http_code}' 127.0.0.1:<port>/` returns 2xx/3xx (**zero credentials**, see below) |
| `budget` | twice per port per day |

**The value of this scenario: it shows that some sources naturally live inside the container.**

- For the platform side to know "what the app answers" it needs **a preview ticket** (no ticket means 403, and the ticket needs a person to click it) —— that is a capability-injection question.
- Inside the container, `curl 127.0.0.1:<port>` has **zero credentials and zero egress**, and it is exactly "the world the app itself sees".

⇒ Copy the shape of `collectListeners`: **the probe runs in the container, the result is donated in the heartbeat payload, a write failure only warns, freshness is filtered on the read side**
([02](02-event-model-and-verdict.md) §4). **Do not issue a probe ticket to the platform for this.**

---

## 8. 六个场景（含一个反例）压出七处

### 8.A 「完成 / 失败」不是 state，是**派生值**

DB 里只有 `status` + `termination.reason`（10 个值）+ `errorCode`。语义层（「这算完成吗」）
必须由**源**显式派生并版本化。

⇒ 补进 [02](02-event-model-and-verdict.md) §2：**`state` 允许是派生值，但派生规则属于源的定义，不属于宏。**

### 8.B `object_key` 的粒度决定幂等语义

| 选错 | 后果 |
|---|---|
| `object_key = session`（「会话完成」） | 同会话第二次 run 完成时幂等键相同 ⇒ **第二封信被吞** |
| `object_key = run:<id>` | 每个 run 一封 ✅ |

⇒ 补进 [02](02-event-model-and-verdict.md) §9：**幂等键的 `object_key` 必须取「一次性的那个对象」，不是「持久的那个容器」。**

### 8.C 「会话」不是事实对象，是**作用域**与**投递目标**

我原先写「锚类型要加**会话**」（理由是砖化是会话的属性）。**那个理由随着 §3 的反例一起没了**——
砖化不是事件，所以**没有任何事件的事实对象是会话**。

正确的三层：

| 层 | 是什么 | 例 |
|---|---|---|
| **作用域**（订阅） | 我允许这个宏盯我哪些东西 | 我的所有目录 / 某个目录 / **我的所有会话** / 我的账号 |
| **事实对象** | 具体那个东西 | `run:<id>` / `dir:…` / `repo:…` / `port:<n>` / `service:tls` / `clock:<date>` |
| **投递目标** | 通知落在哪 | 该作用域下最近活跃的会话 / 新建会话 / 邮件 |

⇒ 用户那句「事件和 session 相关」在**投递**这一层成立，在**事实**这一层不成立。
`run` 终态的投递目标通常是「发起它的那个会话」——**投递相关，不等于事实相关。**

### 8.C ′. 新增一条判据：**平台能不能自己修好**（这是本文最值钱的一条）

| 能自己修 | ⇒ | **不是事件**，是平台健康面（[09](03-macro-model-and-catalog.md) §14.2） |
|---|---|---|
| 不能（要人决定 / 外部事实 / 用户的工作状态） | ⇒ | **是事件** |

它一刀切掉了四项：会话砖化、队列卡 `delivering`、租约耗尽、镜像漂移。
**没有这条判据，事件表会变成 bug 列表**——每发现一个 bug 就多一个「事件源」。

### 8.D 通知型宏必须有时段，不只是次数

`budget` 只有「每日 N 次」不够：凌晨 3 点给你发一封「session 完成」的邮件，你会关掉整个功能。
⇒ `budget` 拆成 **`max_per_day` + `quiet_hours`（默认 22:00–08:00，UTC+8）**。

而 `quiet_hours` 内的行为必须确定：**积压到窗口外合并发一封**（不是丢弃，不是逐条补发）。
「因为你睡觉所以没告诉你」和「因为没钱所以没告诉你」一样，**必须可见**。

### 8.E 发邮件不算「写外部系统」，写 GitHub 评论才算

[05](01-decision-and-feasibility.md) §18.1 把「平台写外部系统」整块延后了。这个场景把它切清楚了：

| 动作 | 性质 | 结论 |
|---|---|---|
| 发邮件 / 站内通知 | **平台自己的渠道**（`mail_settings` 已有、`users.email` 已有） | **不算外部写，可以做** |
| 在 GitHub/Gitea 上评论留痕 | 写**别人的**系统，且会暴露平台身份 | 仍延后，要单独裁决 |

⇒ 补进 [05](01-decision-and-feasibility.md) §18.1：**边界是「谁的渠道」，不是「出了容器没有」。**

### 8.F 宏没有消灭复杂度，它把复杂度**搬进了源**

场景五的「这周没有提交」、场景四的「这次升级会不会红几格」——这些判断**宏表达不了**，
必须由源算完，以 `state` 枚举的形式交出来。

```
用户自建规则：复杂度分散在 N 个用户写的规则里（N 大、不可测、不可审查）
宏模型：      复杂度集中在 M 个源里（M << N、可测、可审查、可版本化）
```

**这才是宏模型的真正论证**，不是「用户省事」。⇒ 补进 [06](03-macro-model-and-catalog.md) §1：
**宏是一次复杂度的集中，不是一次复杂度的消除。**

⚠ **代价要一起认**：源会变成平台里最重的代码。**每个源都必须有「它的 state 枚举是什么意思」的文档与判据**，
否则它就是一个黑箱，而黑箱里的判断没人能验——那就回到了「模型说了算」。

---

## 9. 六个场景 → 复杂度落在哪

| 场景 | 新增源 | 新增动作 | 新增判据 | 需要新能力吗 |
|---|---|---|---|---|
| ① 完成 → 邮件 | 派生 `run.completed` | **mail 通知**（已有 channel，缺「通知用」路径） | 零 | **需要**：通知模板 + 免打扰 |
| ~~② 砖了 → 巡检~~ | ~~派生 `session.bricked`~~ | — | — | **不是宏**（§3 反例）：平台自己修 + 内置告警 |
| ③ 收工提醒 | `gitlight`（已有） | 投递（已有） | 现成（`gitlight.js`） | 无 |
| ④ 上游发版 | npm `dist-tags`（新） | 起 run + 通知 | 现成（三套基线 + 版本线闸） | 无 |
| ⑤ 每天日报 | `clock`（新，很小） | 起 run | 新写（但有现成纪律可抄） | 无 |
| ⑥ 端口不健康 | **容器内探针**（照 `collectListeners`） | 通知 | 一条 `curl` | 无 |

**结论：六个场景里只有 ① 和 ② 需要真正的新能力，其余全是「已有零件的接线」。**

---

## 10. 建议的落地顺序

| 序 | 宏 | 验什么 | 成本 |
|---|---|---|---|
| 1 | **收工提醒** | 全链路（源→影子表→谓词→投递→血统→可见性），不烧钱 | ≈0 |
| 2 | **完成 → 邮件** | 通知通道 + 免打扰 + 派生 state 的版本化 | ≈0 |
| 3 | **每天日报** | 时钟源 + 补触发（状态型而非边沿型） | 1 run/天/人 |
| 4 | **上游发版** | 语义源 + 预算 + 证据纪律 | 1 run/次发版 |
| 5 | **端口不健康** | 容器内探针（为将来的 L0 探针负载打样） | ≈0 |
| ~~6~~ | ~~砖了 → 巡检~~ | — | **已移出宏范围**（§3）：它是平台缺陷，走内置告警 + 运维手册 |

⚠ 原第 6 个「砖了 → 巡检」**已移出宏范围**（§3）：修账本是破坏性动作，宏模型刻意不给这个能力。
