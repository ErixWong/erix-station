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

## 5. 审查（唯一的判决者）

| 项 | 做法 |
|---|---|
| 会话 | **新会话**（`trigger_kind='synthetic'`），同容器、**同 cwd（原会话的 `~/projects/<项目名>`）** |
| 审查对象 | **活目录**（原会话的工作目录，不建快照）——理由见 §5.1 |
| 只读 | jail root = 活目录、`writable: []`、**不给 `shell`**、**不给 note** |
| 工具面 | 只有 `readFile` / `searchText` / `tree` |
| 输出 | 见 §6 |
| 清理 | 无（不建副本，审查结束没有要回收的东西） |

### 5.1 为什么不做快照（直接读活目录）

M9 的审查 run 把 cwd 直接指向**原会话的工作目录**（DB 里存的 `~/projects/<项目名>`，
每个普通 run 都在用这个路径），**不再**为审查单独 `git worktree add` 建冻结副本。

判据（口径，不是某次事故的过程）：

1. **前提不成立**：「必须 worktree」的唯一硬前提是「同一 cwd 同时有两个 run 在写」。
   但真实工作流是「开一棵 worktree → 派一个 agent 干 → 干完再来审计」，这期间没人碰同一目录。
   前提不成立，就没有「通过指哪一刻的工作树说不清」这个问题。
2. **即便成立也不值这个价**：万一真出现两个 agent 同目录，后果只是「审查读到稍微新一点的
   状态」——它仍在判断「这活干得好不好」，看到更新的代码不算错判。冻结只换来「稍旧一点的一致视图」，
   换不来判决的正确性。
3. **路径问题整个消失**：活目录走的是会话约定 `~/projects/<项目名>`（`validateRunCwd` 认它），
   不引入「portal 建在别处、runner 看不见、跨容器路径翻译、孤儿清扫」这一整套零件。
   快照要解决的一致性问题，代价是这些零件；读活目录根本不需要它们。
4. **搬运是重资产、收益薄**：整树拷贝/worktree 的成本随项目规模与脏文件数增长，
   还要四道门闸（超时/字节/文件数/磁盘），每多一道多一个失败原因；而这些只买到「稍旧的视图」。

⇒ **口径**：审查读**活目录**；一致性交给「审查开始时的 HEAD + git status 摘要」（§4.1）去描述，
而不是靠一份冻结副本来保证。运维若要关掉审查，用 `reviewMode='disabled'`（不再写副本相关列）。

### 5.2 为什么只读必须「不给 shell」

`shell` 是 `bash -c <command>`，无命令白名单（`runner/lib/shell-tools.js:84-98,192`）**【实测】**。
`cwd` 只是起点，`cd ~/projects/foo` 就逃出审查目录 ⇒ jail 管不到它。

⚠ 两道门都要关，且**装配点有两处**：`runner/worker.js:613-615`（registry）与 `:643`（`baseToolSchemas`）
**【实测】**。只改一处等于没改。

### 5.3 审查现场的生命周期（读活目录 ⇒ 没有建/清这一环）

读活目录后**没有**「建快照 / 搬运 / 一致性校验 / 清 worktree / 孤儿清扫」这条流水线——
审查 run 起在活目录上、结束就结束，平台侧不产生需要回收的副本。于是：

- **没有搬运**：无 `worktree add` / `diff --binary` / `apply` / `rsync` ⇒ 也没有它们各自的失败原因。
- **没有一致性校验**：不比对「搬运前后指纹」；审查读到的即审查开始时的活目录（前提见 §5.1 判据 1）。
- **没有孤儿清扫**：`macro_runs.worktree_path` / `snapshot_id` 两列保留（历史数据），但**不再写入**、
  也没有启动扫描去回收它们。
- **失败出口收敛**：只剩「审查 run 超时 / LLM 失败 / 工作包构建失败 / 首行非法 / 回灸 409」（§5.4），
  不再有快照那批 `worktree_add_failed` / `patch_apply_failed` / `disk_low` 等。

只读仍然由 jail + 「不给 shell」保证（§5.2）：审查 agent 只能读、不能改活目录，
所以「读活目录」不会带来「审查把目录改了」的风险。

### 5.4 五种失败出口（每种都要有持久状态）

| 情况 | `state` | `verdict` | 谁被通知 | 回灌吗 |
|---|---|---|---|---|
| 审查 run 超时（8 轮 / 240s 到点） | `failed` | `unclassified`（未判） | 用户 | ❌ |
| LLM / API 失败 | `failed` | `unclassified` | 用户 | ❌ |
| 工作包构建失败（§4.1 事实采集出错） | `failed` | `unclassified` | 用户 | ❌ |
| 首行格式非法 | `done` | `unclassified` | 用户 + 管理员 | ❌（存原文供人看） |
| 回灌 409 `run_in_progress` | `skipped` | **保留原判决** | **不通知**（人在场） | ❌，记 `deferred` |

⚠ **前四种**（超时 / LLM 失败 / 构建失败 / 首行非法）都**不许伪装成 `red` 或 `needs-human`**
—— 它们是「没判成」，不是「判成没过」，所以统一落 `unclassified`，界面显示「未判」。

⚠ **第五种（409）不是失败**：审查**已经判出来了**，只是**送不进去**。
所以 `verdict` 保留原值、`state=skipped`、`skipped_reason=deferred`。
把它也归到 `unclassified` 会抹掉一次成功的审查 —— 这是两件事，不能合并。

### 5.5 `until` 到期时的在途审查

`until` 到期 ⇒ `enabled=false`，但**不强杀已经启动的审查**：

| 时刻 | 行为 |
|---|---|
| 到期前已启动的审查 | 允许在 8 轮 / 240s 预算内收尾，结果正常入流水 |
| 到期后 | **禁止**由它再触发整改 run 或下一轮审查 |
| 到期通知 | 与"最后一轮结果"分两条，文案要说清"这轮结果之后不会再审" |
| 用户主动取消值守 | 与自然到期**分开处理**：可中止在途审查，并记 `cancelled_by_user` |

⚠ 没有这一格会出现：到期那一刻在跑的审查回来触发了一次整改，用户以为已经关了。

⚠ **同 UID 不等于"文件系统给不了只读"**（我曾这么写，是错的）。准确说法：
同 UID ⇒ **不能靠属主/传统权限做每会话区分**；只读靠「换根 + 空 writable + 无 shell」。

## 6. 判决的落库：第一行固定格式

回灌要一句话（自由文本），面板要能显示判决（四档）—— 两者用一个最小约定解决。

### 6.1 唯一映射表（全文以此为准）

| 存储枚举（`macro_runs.verdict`） | 模型首行 | 界面词 | 谁产生 |
|---|---|---|---|
| `pass` | `结论：通过` | 通过 | 模型 |
| `red` | `结论：整改` | 整改 | 模型 |
| `no-op-claim` | `结论：未证实有改动` | 未证实有改动 | 模型 |
| `needs-human` | `结论：需人工` | 需人工 | 模型 |
| `unclassified` | —— | 未判 | **平台**（未完成 / 超时 / 首行非法） |

⚠ **`未判` 是平台状态，不是第五种模型判决**，模型不许输出它。
旧稿里的「未通过 / 未达成」已按本表全部替换为 `整改`，**不再作为独立存储或解析枚举**。

### 6.2 首行契约与 fail closed

```
结论：整改
有 3 个未跟踪文件没纳入版本管理：a.js, b.ts, c.md
```

- 平台只接受**首行完整匹配** `^结论：(通过|整改|未证实有改动|需人工)$`
- **正文原样回灌**（前面加 `[系统]`），不引入 JSON、不要求 findings 数组
- **非法输出一律 fail closed**：缺行 / 前置 BOM 或 Markdown / 大小写或空格变化 / 未知值 / 首行被截断
  ⇒ 存原文、`verdict=unclassified`、界面显示「未判」、**不自动回灌**、转人工并发通知
- 不许把正文里偶然出现的「结论：通过」当首行

⚠ **`needs-human` 走人工出口**（通知人），不套用「整改回灌」这个动作 —— 它要求的是人看，不是 AI 再改。

⚠ 这是**有意的取舍**：代价是「整改到第几条了」机器不知道，进度只能靠人看。

## 7. 回灌（唯一的环）

```js
// ⚠ 只在 verdict === 'red' 时执行；needs-human 走人工通知，不走这里
postMessage({
  sessionId: 原会话,
  content: "[系统] <结论之后的正文>",
  triggerKind: 'synthetic',   // CHECK 里已有，零迁移
})
```

| 约束 | 为什么 |
|---|---|
| 幂等 `(assignment, anchor, 判据)` | 否则换个措辞就再灌一次，无限循环 |
| `depth ≤ 1` | 两轮「AI 说成了 / AI 说没成」说明判据不清楚 |
| `409 run_in_progress` ⇒ 记 `deferred`，**不重试** | 人已在场，机器人插话只会更乱 |
| 正文必须以 `[系统]` 开头 | 模型读到的是一段 `role=user` 文本，它不知道这是系统说的 |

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
