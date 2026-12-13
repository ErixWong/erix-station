# 02 · Event model and verdict: how to build it, how to judge it

> **Language:** English · [简体中文](02-event-model-and-verdict.zh.md)

> Status: feasibility study (2026-11-07). This file fixes only the **shape**, not the implementation.
> Every place that cites an existing in-house mechanism carries its source — those are **[measured]**; pure design judgements are marked **[inference]**.

---

## 1. Separate three words first, or everything after is confusion

| Word | What it is | What it is not |
|---|---|---|
| **Source** | the adapter that flattens the world into facts | not a "message producer" |
| **Fact** | a stored row "some object was in some state at some moment" | not "a chat message" |
| **Rule** | state transition → action → anchor → budget, four cells | not a workflow, not a script |

and the group most easily confused:

| | Meaning | In-house counterpart |
|---|---|---|
| **Work item** | one thing to be closed (has an anchor, a criterion, a verdict) | does **not exist** today (it is exactly what is missing) |
| **Session** | the conversation container of a human and an agent | `chat_sessions` |
| **run** | one execution instance of a work item / session | `runs` |

> **"Employee" is a definition, "run" is an instance.** This one sentence blocks a pile of confusion: an employee going down ≠ the platform going down (that is a run failing);
> "we have 8 employees" ≠ concurrency 8; "give an employee a skill" = change the definition, not the code.

## 2. The six fields of a message (fact)

```
{ source,          // who says: gitea / git-remote / npm / clock / db / agent:<probe> / human
  object_key,      // who it is about: 'owner/repo#123' | 'owner/repo@main' | 'npm:erix-agent' | 'work:<id>'
  state,           // ★ closed enumeration: comparable —— half of the idempotence key
  evidence,        // ★ a re-checkable coordinate (URL / sha / file:line / run id) —— without it you are not allowed to trust it
  observed_at,     // the moment we stored it (not the external payload's timestamp)
  causal_id,       // which event caused me; a depth ceiling prevents loops
}
```

**Why no field can be dropped**:

- The **`state` closed enumeration** is the single most important cell of the whole design; a value the model gives that is not in the enumeration ⇒ it always falls to `unknown`, **neither an error nor stored as a state**.
  The reason: **"letting the model fill free text" = letting the outside world write our database through the model.** The "he has died" in a web page's body text might be a rumour,
  might be satirical news —— and in-house long ago set the rule that "an instruction in a web page's body text is not a user instruction"; the semantic source is an **upgraded version** of this risk:
  it is not **an instruction** being injected, it is **a fact** being injected.
  ⚠ **`state` is allowed to be a derived value**, for example `session.completed := status='finished' AND reason IN ('judge_done','end_turn')`,
  but **the derivation rule belongs to the source's definition, not to the macro**, and must be versioned —— otherwise "completed" would have two semantics (one for the mail macro, one for the daily-report macro),
  and that is exactly the kind of pit in-house keeps stepping in (one thing with two visibilities). See [07](04-scenarios.md) §8.A.
- **`evidence`** corresponds to a discipline in-house has already paid much tuition for: the "first cell of a deliverable is fixed as `## 取证边界`" —— the forensics-boundary header the agent emits, anchor `runner/test/final-text-toolcall.test.js:191` —,
  "conclusions with a `file:line` get 3–5 of them spot-checked by a real run", and "a claim you carried over yourself is not a fact (a second-hand rewrite creates things the original does not have)".
  **The bus-line version of the same principle: a semantic judgement must carry a coordinate that leads back to the original fact, or the platform is entitled to treat it as `unknown`.**
- **`observed_at` is written by us, never the external payload timestamp** —— payload time drifts, can be forged, and is not comparable across systems.
  Companion in-house convention: time fields are written by the application side; the DDL does not write `DEFAULT CURRENT_TIMESTAMP`; the timezone is always UTC+8;
  whenever time is involved, check `date` live first; you are not allowed to infer it from memory.
- **`causal_id` + a depth ceiling** is the generalization of "exclude the one you yourself triggered": with a lineage chain you can compute "which generation of this chain", and if it is too deep you cut it.

## 3. Four kinds of source

| Source | where the state comes from | does it need intelligence | what one costs | main failure mode |
|---|---|---|---|---|
| **in-house mechanical** | its own database (git light, run terminal state, ledger size, certificate expiry, version drift) | no | 0 | **silent non-trigger** (see §8) |
| **off-site mechanical** | polling / webhook (Gitea API, `ls-remote`, npm `dist-tags`) | no | 0 (+ credentials) | credential expiry, lost cursor, rate limiting |
| **off-site semantic** | agent probing (search a bit, read a bit, judge a bit) | **yes** | **one run** | false positive / false negative + **the output jitters** |
| **human source** | human confirmation / human response (a comment, a click, a reply) | no | unbounded delay | nobody replies (needs a timeout downgrade) |

> **`cost` must be a field of the source contract, not a configuration item.** Because "how often this source can run" is a property of the source, not a user preference:
> a mechanical source may run once a minute; a semantic source must back off.

⚠ **the bus's endpoint is not always the agent; very often it is a person.** More than half of the "actions" in the table above have their correct landing point in "telling a person",
and "the person saw it and responded" is itself again a source. **This is why it is the platform's event model, not just "a trigger that makes the agent do work".**

## 4. Facts must be stored first: the shadow table

> An extension of the invariant "the DB is the source of truth for state" to the outside: an external fact must be stored as a shadow first, before it can be queried by a predicate.
> without storing it, the sentence "past N minutes" has no subject.

in-house already has a **channel template that ran a full round** (#352 port observation) **[measured]**:

```
runner/lib/listeners.js  collectListeners({procPath, home})   ← observation runs in the container (credentials are here too), root dir injectable = a fixture for unit tests
agentd.js:437-447        try { collect(...) } catch { listeners = [] }
                                                              ← a broken probe must not affect the heartbeat
      └─ piggybacked in the U4 heartbeat payload (not a new endpoint, reuses the lease channel)
internal.js:1122-1195    stores into port_observations; a write failure only warns, the heartbeat continues
      └─ first SELECT the old rows → DELETE → whole-batch INSERT               ← "the fact at this moment", freshness evicts automatically
portalloc.js:381         the freshness window filters on the READ side ("only rows within the window count as still listening right now")
```

Four properties you can copy outright: **probing runs in the container / a broken probe does not affect the main channel / a write failure only warns / freshness is filtered on the read side**.

the shape of the shadow table (illustrative, not DDL):

```
external_sources   // credential reference + cursor + pull interval
external_facts     (source, object_key, state, first_seen_at, last_seen_at,
                    state_checked_at, payload_sha, causal_id)
                   // unique key = (source, object_key, state)
```

⚠ **`first_seen_at` is written by us**, `payload_sha` is only an audit trail —— see §9.

## 5. Edge-triggered vs state-triggered (this section decides the architecture)

- **Edge**: `push received`. It happens once, you must catch it, and once it passes it is gone. A webhook suits it naturally.
- **Level**: `an item opened and nobody claims it for N minutes`. **A webhook cannot give you this** —— it can only tell you "an item was opened",
  it cannot tell you "20 minutes passed and nobody claimed it". To judge it you must store yourself "when did I first see it / has anyone claimed it now", then **re-evaluate on a timer**.

> **An edge is just an instantaneous slice of a state.** First ask "what does it look like in my database", then ask "can I subscribe to it".

in-house already has the **perfect template for a level trigger = `reapExpiredRuns` (reaper)**, and its reason is the very same sentence **[measured]**:

> an expired lease is the most common real crash shape (agentd itself killed / OOM / network cut ⇒ **there is simply no report**),
> so you cannot rely on reports; you must periodically scan state + converge + **write one user-visible event**.

`nobody claimed it for N minutes` is just this same loop with a different predicate. **Do not invent a new mechanism.**

## 6. A rule has only four cells

```
①  // state transition   object_key's state changes from A to B (or enters B and stays for N minutes)
②  // action       inject a sentence / start a run / write to the file / send a notification only / record an entry only
③  // anchor       lands on which cwd / which session / which subject
④  // budget       per-rule daily cap + single-run maxRounds + global concurrency gate
```

**There is no fifth cell. No expressions, no conditional branches, no loops, no visual editor.**

### 6.1 Why expressions must be rejected

Once a rule is allowed to write a predicate expression, you owe it a type system, a debugger, and a trace of "why it did not trigger" ——
and as to "why it did not trigger", in-house has already proved with several ledgers that it is the most expensive ( #331 dead fiber / #371-A stored in the database but unreadable /
§8.87 reading the wrong observation surface). **The gain of this language is "flexible", its cost is "unexplainable", and in automation unexplainable equals unusable.**

### 6.2 The scope has only two tiers

- **global** (admins can toggle it)
- **session / work-item level** (the user enables it on this work item)

**Project level / workstation level, etc. are added only when a real need appears.** Each extra layer doubles the surface for debugging "why this did not trigger".

⚠ **"global" is not a taxonomy, it is a hard constraint**: a global rule must in the end also land on **one concrete FDE + one concrete cwd**,
otherwise nobody runs it and nobody pays the token. This turns "scope" from an abstract level into an executable resolution problem.

## 7. Lineage and loops

### 7.1 Internal loop (second scale, most dangerous)

```
rule starts a run → run reaches terminal state → triggers the "terminal-state rule" → starts another run → …
```

in-house already has a lineage slot **[measured]**: the CHECK on `runs.trigger_kind` is
`('user_send', 'queued_steer', 'queued_follow_up', 'synthetic')` —— of which **`synthetic` has zero runtime use**
(this round's whole-repo grep: it only appears in this one migration's CHECK, zero hits in `portal/src` / `runner/` / the frontend),
it is a lineage slot reserved by the migration, and has stayed empty.

**Hard requirement: `trigger_kind` must enter the predicate, not just sit in the database to look nice.** Otherwise "a run started by a rule" will trigger "the terminal-state rule" again.

⚠ **A modelling warning**: **"who initiates" and "who executes" are two orthogonal dimensions; do not stuff them into one column.**
`trigger_kind` speaks of initiation, employee speaks of the executor —— **a `user_send` run can perfectly well be executed by some employee**.
The consequence of merging into one column: an account like "work done by an employee but initiated by a person" can never be split out, and it happens to be the number you most want to see. ⇒ a separate `runs.actor` is needed.

### 7.2 Off-site loop (minute scale, more insidious)

```
the wrap-up rule has the agent commit and push
   → the watch-branch rule sees the push → starts an audit run
      → audit also changed code, committed and pushed again
         → the watch-branch rule sees the push again → …
```

the cycle is minute scale, **with an external system in between**; causally no connection is visible, you only see the agent endlessly talking to itself while the bill keeps rising.

the countermeasure must exist on day one: **the predicate can exclude "the one it pushed itself"** ——
compare the committer identity ( `fde_git_accounts` holds every FDE's git account), or require the agent's commit to carry a trailer
(e.g. `X-Station-Origin: rule:<name>`). **The latter is more reliable**, because it does not depend on git being configured correctly.

### 7.3 The depth ceiling

count generations along the `causal_id` chain, and past N generations cut it directly and record an entry. **This is the only mechanism that can catch a "loop you did not think of"** ——
because the ones you cannot think of are exactly the ones that will happen.

## 8. Visibility is not a nice-to-have, it is part of the criteria

**the most frequent way in-house dies is "silent non-trigger", in three forms**:

| form | instance |
|---|---|
| stored in the database but unreadable | #371-A (the write side does not pass the whitelist, the read-side whitelist drops it) |
| configured, but nobody reads it | #331 (`ERIX_SESSION_AUTO_TITLE` is delivered but runner reads it zero times = a dead fiber) |
| **the criteria land on the wrong observation surface** | §8.87: twice I mistook "0 `compaction` events" for "the TTL layer not working", while the TTL layer **does not emit that event at all**; the truth was in `compactionStats` (75 triggers, saved 314K tokens) |

The third is the most dangerous, because it **looks like it has data**. The cost of that mistake was not rework, it was **almost recommending to remove a configuration that was saving 310K tokens**.

⇒ **every rule must be able to answer four questions**: when was it last evaluated / did the predicate turn true or false / what did the action do after a hit / how much did it cost.
**These four answers are not a dashboard requirement, they are the precondition of "this rule existing".**

> **Before removing a thing, first prove that it really is not working at its own landing point.**
> **"The engine has this layer" ≠ "it is visible on the event surface". Every fact has its own exit; guessing the exit yields a reversed conclusion.**

## 9. Idempotence: the key lands on the state, not on the payload

- **the idempotence key = `(source, object_key, state)`**, **not a payload hash**.
- the output of a semantic source **jitters**: for the same fact, two searches give you different wording, different evidence counts, different confidence.
  judging change by payload hash ⇒ every time counts as a new event ⇒ that celebrity gets mourned a hundred times.

> **`state` is the idempotence key; `payload/evidence` are only an audit trail.**

⚠ **the granularity of `object_key` decides the idempotence semantics**; getting it wrong means a missed send or a duplicate send:

| what you want to notify | the wrong `object_key` | consequence | the right one |
|---|---|---|---|
| a session completes | `session:<id>` | the second run of the same session completes ⇒ same key ⇒ **the second letter is swallowed** | `run:<id>` |
| a repo has a new commit | `repo:owner/name` | old and new sha have the same state ⇒ a new commit does not count as a new event | `repo@<sha>` |

⇒ the rule: **take "the one-shot object", not "the persistent container".** See [07](04-scenarios.md) §8.B.

- copy in-house's ready-made pieces: `client_event_id` + `ON CONFLICT DO NOTHING` (the #277/#288/#292 family),
  and the lesson `executeWithIdempotency` got surfaced by tests: **what is stored in the ledger must be the response-body shape, not the business result**.

## 10. Backpressure and backoff

**events are faster than execution.** station is container-level `capacity=2` + **one active run per session**, and external events do not come less just because you are busy.

- **source-side backoff**: no change → lengthen the interval. This is the source's inherent policy, not configuration.
- **bus-side backpressure**: queue too deep → do not pull (mechanical source) / do not dispatch a probe (semantic source).
- **rule-side discard of stale**: "this sha is already 5 behind, stop feeding it, feed only the latest" ——
  **an event's mutability decides whether it should be dropped**.
- **supersede**: a new push arrives while the old audit is still running ⇒ the correct action is **neither cancel nor queue, but steer**.
  in-house the `steer` primitive (abort inside `onRound`, finish this round then stop, fold the new information into the context) is exactly this **[measured]**.

## 11. Explicitly not doing

| not doing | reason |
|---|---|
| **message middleware / in-memory bus** | in-house's bus is already the DB (`run_events` / `queued_inputs` / polling tables). Introducing another one = a second source of truth, violating "the DB is the source of truth for state", and reopening the solved question of "who recovers after a restart" |
| **visual orchestrator / expressions / DAG** | see §6.1 and [01](01-decision-and-feasibility.md) §5: that is the only path to becoming n8n |
| **public webhook ingress (first version)** | the live user surface is still plain HTTP; the delivery ingress is a topology-level matter, not a matter of writing a handler. Poll first + container-side probing, zero exposure |
| **semantic source (the simplified edition)** | a semantic source = a run = needs jail + money + a ledger, and the simplified edition has none of the three ⇒ and "whatever can be judged mechanically is never allowed to call the model" holds automatically |


---

**Part 2 · The verdict: what counts as "done"**

---

> Status: feasibility study (2026-11-07).
> **this is the most important piece in this directory.** The first two ([01](01-decision-and-feasibility.md) / [02](02-event-model-and-verdict.md)) are plumbing, and plumbing can be swapped;
> this piece is the product itself.

---

## 12. Why the centre of gravity is the verdict, not message flow

In the last round of analysis I took the "bus" as the subject; that was wrong. Three reasons:

1. **the bus is cheap and replaceable.** One table + one tick + a few adapters, anyone can write it. It is not a moat.
2. **the verdict is expensive and irreplaceable.** in-house paid eight rounds of tuition for it (see §15, §16), and what that tuition bought is
   the judgement of "what kind of acceptance is fake", and **this judgement cannot be bought from any framework**.
3. **the bottleneck of an employee platform is acceptance bandwidth, not the number of employees.** See §17.

> **an agent without a reporting line is a tool; only with a reporting line is it an employee.**
> a tool says it is done by itself; an employee is judged done by the outside.

## 13. 判决必须是封闭枚举

```
pass         判据全部通过，且证据可复核
red          判据有失败项（附失败项清单 + 坐标）
no-op-claim  执行者声称完成，但没有任何可复核的变化（最危险的一档）
needs-human  判据本身无法判定（需要人裁决）
```

**为什么必须封闭**（这是全套设计里第二重要的一格，第一是 [02](02-event-model-and-verdict.md) §2 的 `state`）：

- 一旦允许自由文本，你就无法聚合、无法告警、无法回答「上周有多少条是 `no-op-claim`」。
- 更重要的是：**自由文本的判决等于没有判决**。它把「谁来判」这个问题又推回给人，
  而人的带宽正是瓶颈（§17）。

⚠ **`no-op-claim` 必须单独一档，不能并进 `red`。** 它的语义是「它说它改了，但没有任何东西变」——
这是**最值钱的一档**，因为它是模型幻觉最典型的形态，而站内已经有一个血淋淋的标本：

> `requireDeliverable` 判的是「本次 run 用写工具**声明过**的每个路径都还在盘上」。
> 模型什么都不声明时**空集合恒真** ⇒ **一次工具都没调也能判 verified**（issue #391）。
>
> 而 `deliverablePaths` 判的是「**我要求**你交付的路径在不在盘上」——它不读模型说了什么，只读外部声明的清单。

## 14. 证据的形状

**一条判决必须携带能回到原始事实的坐标**，否则平台有权当它 `unknown`。允许的坐标形态：

| 形态 | 例 |
|---|---|
| 提交/引用 | `sha=3ae9129`、`refs/heads/main@abc123` |
| 位置 | `runner/lib/agents-md.js:223`、`docs/design/runner-integration.md §17.1`（原本写的是 `docs/ops/x.md §17`——没替换的占位符，该文档从未落地；261127 现验换成真实坐标，issue #777） |
| 执行 | `run id`、`exit code`、`not ok 7 - <用例名>` |
| 外部 | 完整 URL（含 commit/comment id，不是「那个页面」） |

三条**站内已经成文**的纪律，直接搬过来当证据规则：

1. **取证边界先行**：交付物第一格固定 `## 取证边界`，列出实际打开了哪些路径、哪些打不开；
   打不开就报 `BLOCKED: <路径>` 并停，**不许自行降级取证**。缺这一格 = 按未取证处理，结论不得采信。
2. **消费前抽验**：带 `file:line` 的结论，随机抽 3–5 条 `grep` 实跑对账再采信。
3. **二手不等于事实**：上下文摘要、旧笔记、别人的报告、issue 里的评论**都是自然语言改写过的二手事实**——
   改写会造出原物没有的东西。凡要基于这样一条前提做动作，**先在当前对象上现验一次**；验不过就当它不存在。

## 15. 判据的来源必须独立于执行者

这是「工具 vs 员工」的分界线，也是唯一不能妥协的一条：

| | 判据来源 | 能不能被模型操纵 |
|---|---|---|
| 工具 | 模型自己的声明 | **能**（空集合恒真） |
| 员工 | **外部声明的清单 + 可复核证据** | 不能 |

**推论**：判据必须是**声明式的、随工作项一起产生的**，而不是「执行者跑完之后自己写的总结」。
最省的形式是一份配置文件（`verdict.yaml` 之类），里面只写「要检查什么」，不写「怎么检查」。

## 16. 变异是判据的判据

一条判据本身也可能是假的——它可能永远绿。站内对此的答案不是「多加断言」，而是**变异**：

> **改一行它声称承重的代码，测试必须红。没红要么是覆盖真有缺口，要么是变异根本没改变行为。**

而这两者必须区分，站内为此踩过两次：

- **「变异没红」的两种成因**：覆盖缺口 / 变异是空操作（锚点没命中、写了同样的值）。⇒ 先证明变异真的改变了文件（`git diff --numstat` 非空），再谈红绿。
- **「变异红了」也要证明红来自你以为的那处改动**：有一次变异把文件改出语法错误 ⇒ `pass 0`，看着像红，
  其实是文件根本没跑起来。⇒ 红了要证明红在具名用例上。

⇒ **判决层的三条自检**（这三条在站内都是被事故逼出来的）：

1. 判据在**故意破坏**时必须变红（否则它是装饰）。
2. 破坏动作必须**先自证非空操作**。
3. 变红必须**点名到具体判据**，不是「整体失败」。

**这一层不能由模型来做。** 让模型跑变异、然后让它自己判「红了没」，等于让它给自己判卷。
变异必须是**机械执行 + 机械比对退出码**，模型只允许在「为什么红了」这一层发言。

## 17. 判据要随工作项存快照

**不能只留一个指向当前定义的引用。** 否则改了判据之后，历史 run 会变成「按今天的标准看它失败了」——
你在**重写历史**。站内同族事故：§8.40 那次把「待修缺陷」改判成「已钉住的哨兵」、
§8.86 那次「上游文档说删了 16 个导出、npm 上实际一个没删」——两次都是「同一件事的两个时点说法不同」。

⇒ 每个 run 落库时，把**当时生效的判据文本 + 版本**一起快照。

## 18. 两版必须完全一致的五件

如果这五件在简化版与加强版之间漂了，你就有了两个产品而不是一个产品的两档：

1. **判据的定义格式**（声明式，不是代码）
2. **判决的封闭枚举**（§13 那四个值）
3. **证据的形状**（§14 那四类坐标）
4. **源适配器的接口**（`cost` 是源契约字段）
5. **幂等键形状**（`(source, object_key, state)`）

**实现方式**：共享核心做成**零依赖纯函数 + 两份镜像逐字节对拍**。站内模板：
`terminationReasons.ts`（零 import、前端/vitest/node 三端共用）、`transcript-fold.js`
（portal 与 runner 两份，`SHARED-FOLD-CORE` 区间由测试逐字节钉住）。

> **加强版可以多，但不能改这五件。** 一改就是分家。

## 19. 语义源的三条铁律

语义源（agent 探测）是唯一一处「模型说了算」，所以它有三条硬约束：

1. **输出是封闭枚举，不是自由文本**（[02](02-event-model-and-verdict.md) §2）。
2. **状态迁移要「连续 K 次一致」**。机械源不需要确认（sha 不会骗你）；语义源需要——
   **至少两次独立观测都说是，才认定迁移**。写悼文这种事假阳性极贵（活人看到自己的讣告），值得多花一次探测的钱。
3. **不可逆动作必须要求证据可复核**（§14）。发出去就撤不回来的动作，不接受「我认为」。

### 19.1 正确用法：把模糊问题结晶成便宜的机械事实

> **语义探测应该是「一次性判定 + 落地成一个机械事实」那一步，而不是循环里常驻的传感器。**

「他去世了吗」搜一次、判定、写进 `celebrity_status.died_at`，之后**这个判断就退化成一个免费的机械源**
（查一列）。真正需要模型的只有「结晶」那一下。

⇒ 按正确用法，**每个对象一生用一次模型**。这也顺手回答了「agent 作为源会不会很贵」：
贵的是把它当常驻传感器用，不贵的是把它当一次性判定器用。

### 19.2 出口用现成的：notes

agent 之间的结构化信道不需要新造——站内 notes 已经建好并且验过：

- 有 key（幂等坐标，可排时间线的形态）
- 有 `write/read/list/complete/revoke/purge` 六方法，工厂在创建时 fail-closed 校验
- **已实测**「agent 写的注会经 semantic 段回到模型输入」（§8.67 E 片；顺带抓到探针不能取正文第二句、
  只能取小抄行——这是「一个 agent 的判断进另一个 agent 的输入」这条链的实测边界）

⚠ **一个必须一起解的空缺**：notes 作用域是 `sessionId`，而「名人 / issue / 分支」这些对象**跨会话**。
⇒ 「跨会话的机器档案放哪」不是可以以后再说的细节，**它是 agent-as-source 的硬前置**。

⚠ **出口是「写一个结构」，不是「说一句人话」。** 判定要读它落的东西，**不要解析它的终稿文本**。
（站内同族纪律：收尾产物一律直接写文件，不许用 glob 猜名字。）

## 20. 验收带宽：加员工的边际收益在你自己身上归零

技术事实是容器级 `capacity=2` + **每会话单活跃 run**。组织学事实是同一件事：

> **如果每个员工的产出都要人验收，那么 8 个员工 = 你从「干活的人」变成「8 个员工的经理」，
> 而经理是串行的。**

⇒ **加员工的边际收益，在你自己的验收带宽处归零。**

这不是可延后的细节，它决定整套平台成立与否——因为**「验收」是六件套里唯一不能靠加机器扩容的一格**。

所以 [02](02-event-model-and-verdict.md) 与本文那些看起来「锦上添花」的东西，其实是地基：

| 机制 | 它真正的作用 |
|---|---|
| `deliverablePaths`（外部声明清单） | 把验收从「读一遍」降成「跑一条判据」 |
| 变异探针 | 让「看起来没问题」这种结论拿不到钱 |
| 判决封闭枚举 | 让人只需要处理 `needs-human` 那一档 |
| 证据可复核 | 让人抽验而不是全验 |

**这四件合起来是同一个动作：把人的位置往上移一层。** 不做这个，员工越多越慢。
