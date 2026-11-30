# coach —— 进度教练（会话空闲督促）

> **状态**：设计稿（待评审）。实现未开工。判据见 §13，落地切片见 §14。
> **定位**：**内置功能**。不是宏（`macro-kinds` 的第 5 个 kind），也不是"扩展/脚本"（本仓库没有、也不引入第三类机制）。
> 为什么是内置 ⇒ §1；它与 pi 的 `coach` 扩展的对应关系 ⇒ §2。

---

## 0. 一句话

会话停下来了（没有活跃 run、没有排队消息），且超过设定时长还没人动它 —— 平台请**一个独立的判定**看一眼"还差什么"，
判定还有具体未完成项就直接把下一句具体动作投回会话让它接着做；判定已完成 / 卡住 / 反复同一个卡点 ⇒ **自动关掉自己**并在面板上说明原因。

**它不是"定时催一下"**：催不催由独立判定决定，不由主 agent 自报（自证那一套在 pi 那边已经付过账，见 §2 末）。

---

## 1. 为什么是内置功能（而不是宏 / 扩展）

`03-macro-model-and-catalog.md` §15 的宏目录是"配置型"的：触发条件取自 5 个事件、动作取自 12 个动作、
参数落进 6 种类型、**零分支**。coach 四项全不满足：

| 判据（§1.1 四问） | coach |
|---|---|
| 触发条件是事件表里能枚举的 `state` 吗 | **不是**：它是"距上次停下 ≥ 生效间隔"这类**连续量 + 退避状态机**，事件表里没有也不该有 |
| 动作是 12 个动作的组合吗 | 部分是（投话 / 通知），但"先请判定、再按判定决定投什么"是**分支**，宏零分支 |
| 参数能落进 6 种类型吗 | **不能**：退避倍数、判定提示词、判定用的模型 —— 都不是 `enum/int/duration/text/path/email` 能表达的 |
| 需要专属状态与专属控件吗 | **需要**：下次检查倒计时、上次判定 + 一句建议、自动关的原因、间隔下拉、"现在检查一次" |

四问里三问为否 ⇒ **内置**。

**被否决的三种形态**（都试过，逐条给理由，避免以后重开）：

| 形态 | 否决理由 |
|---|---|
| 第 5 个宏 kind | 要动 `portal/shared/macro-kinds.js` 三处（`KINDS:17` / `KIND_SCOPE:28` / `KIND_SCHEMA:54`）+ 评估分支 + 分派分支 + 防漂测试 + 管理台展示；而模板只能管理员建（`portal/src/macro-routes.js:277` 在 `/api/admin/*` 下），用户开关得靠"自动建模板 + 建订阅"绕过去 —— 把**代码**伪装成**配置** |
| 通用扩展面（事件总线 + manifest + 注册表） | **为一个负载造通用层**。站内已记过账：`event-platform/01-decision-and-feasibility.md` §6.6 第 1 条「一个负载 = 没有『通用』的证据」，同型错是 D8（预支 worktree 复杂度后整块拆掉）。真出现第二个同形需求时**抄骨架，不抽骨架** |
| 斜杠命令（pi 的形状） | 本站没有命令面；而且"要靠命令才看得见状态"正是要修的病（§10） |

> **"灵活"的出口不在平台层**：要自定义逻辑就走宏 A3（起一个 run 跑任意任务），逻辑写在任务文本 / 仓库 skill / 提示词里；
> 再往里就是 `03` §1 被否掉的"用户可写规则语言"（连带权限模型、成本不可预估三件一起回来）。

### 1.1 判据（已补进 `03-macro-model-and-catalog.md`）

一条新需求该做成**宏**还是**内置功能**，四问全过 ⇒ 宏；任一项不过 ⇒ 内置：

1. 触发条件是事件表里能枚举的 `state` 吗（不是连续量、不是退避状态机）？
2. 动作是 12 个动作的组合，且**零分支**吗？
3. 参数能落进那 6 种类型，且不含"行为"（提示词 / 模型 / 策略）吗？
4. 不需要专属状态与专属控件吗？

---

## 2. 与 pi 的 `coach` 扩展的对应关系

pi 的 coach 是**会话运行时的插件**（`session_start` 起 timer、`agent_settled` 记时间、`pi.sendMessage({triggerTurn})` 唤醒会话、
`pi-subagents` RPC 起判官）。erix-agent **没有对等物**：它是一次 `runToolLoop` 的库，`capabilities.hooks` 的 18 个回调
全部在 run 内（`docs/host-consumer-contract.md` §capabilities），run 返回后引擎不再持有任何东西 ⇒ 没有 timer、没有会话所有权、
没有"往空闲会话投一句话"的 API。所以 coach 的五件套在 station 里这样落地：

| 件 | pi | station |
|---|---|---|
| 定时器 | 会话进程内 `setInterval` | portal 第 10 个常驻循环（`portal/src/cli.js:96-117` 是既有 9 个的接线处） |
| 五条件闸 | armed ∧ 空闲 ∧ 无排队 ∧ 无在飞子任务 ∧ 到点 | 一条 SQL + JS 闸（§4）；**"在飞子任务"这条不移植**：delegation 是父 run 内的嵌套 `runToolLoop`（`runner/worker.js:949-1093`），子跑的时候父 run 仍是 `running` |
| 督促 | `pi.sendMessage({triggerTurn})` | `postMessage`（`portal/src/sessions.js:862`，自带"同会话只能一个活跃 run"的 409，`:911`） |
| 判官 | 独立子 agent（有工具） | **portal 侧一次 chat 调用**（§5）；容器内只读审查 run 是备选，见 §5.4 |
| 状态 | `<cwd>/.pi/coach.json` | DB 表 `session_coach`（§3）—— 不变式 3：DB 是真相，容器是牲口 |
| 会话保命 lease | 注册 pi-web liveness lease | 不需要（station 没有 idle 会话回收） |

**照抄的三条纪律**：① 判官不是主 agent 自己（自证可以一句话让教练闭嘴）；② 协议行**机械解析**，不做语义猜测；
③ 判官不持有权力（停不停由宿主读结论后执行）。

**故意不照抄的一条**：pi 在判官起不来时"降级成一条通用督促"。本站**不降级**——判定失败就当本拍没发生（§5.5），
因为盲催是纯成本，而 pi 那边没有别的证据来源才必须降级。

---

## 3. 状态模型

新表 `session_coach`（迁移 `0051-session-coach.sql`）。**一行一会话**，形状照 `queued_inputs`（`deploy/migrations/0024-queued-inputs.sql:22`）。

```sql
CREATE TABLE session_coach (
  session_id      uuid PRIMARY KEY REFERENCES chat_sessions (id) ON DELETE CASCADE,
  enabled         boolean NOT NULL DEFAULT false,
  interval_ms     integer NOT NULL DEFAULT 1200000
                  CHECK (interval_ms BETWEEN 300000 AND 14400000),   -- 5 分钟 … 4 小时
  nudge_count     integer NOT NULL DEFAULT 0,                     -- 连续 CONTINUE 计数（退避与升级都用它）
  checked_at      timestamptz,                                    -- 水位线：最后一次**成功判定**（与 09 §1.1 同义）
  nudged_at       timestamptz,                                    -- 最后一次真的投了督促
  nudged_day      date,                                           -- 日上限的桶：`(now() AT TIME ZONE 'Asia/Shanghai')::date`（与宏的 bucket 同口径）
  nudged_day_count integer NOT NULL DEFAULT 0,                     -- 当日已投次数（跨日首次写时归零）
  last_verdict    text CHECK (last_verdict IN ('done','continue','blocked','unclassified')),
  last_advice     text,                                           -- 判定给的那一句（≤500 字）
  last_error      text,                                           -- 判定/投递失败的一句话（面板可见，不许静默）
  disabled_reason text CHECK (disabled_reason IN
                    ('user_off','done','blocked','escalated','user_stop')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
```

字段纪律：

- **`checked_at` 只在判定成功后写**（`09` §1.1 的顺序红线：先求值成功、再推进水位线；反过来会把"判定挂了"显示成健康）。
- **间隔闸用的是 `runs.ended_at`，不是 `checked_at`**："距上次**真的停下**多久"是会话的事实，`checked_at` 只回答"循环最近一次看过它是什么时候"（诊断用）。两个时间别混。
- **日上限靠 `nudged_day` / `nudged_day_count` 自己记**：不去数 `runs`——`trigger_kind='synthetic'` 的 run 里既有宏任务也有教练督促，数不出归属；而 `macro_runs` 那本账只记宏。
  跨日归零与自增**在一条 UPDATE 里**（不要先读再写，那是两个事务）：
  `nudged_day_count = CASE WHEN nudged_day = $today THEN nudged_day_count + 1 ELSE 1 END, nudged_day = $today`。
- **`nudge_count` 只由 CONTINUE 递增**；DONE / BLOCKED / 升级 / 用户关 ⇒ 清零。
- **`disabled_reason` 与 `enabled=false` 同生共死**（`CHECK ((enabled) = (disabled_reason IS NULL))`）——"关了但不知道为什么"不可表示。
- 不进 `chat_sessions`：baseline 冻结（`deploy/migrations/README.md`），且这一行是**可选状态**，不是会话的固有属性。

**状态词**（面板与 API 共用一个封闭枚举，`off / armed / waiting / judging / done / blocked / escalated / user_stop / degraded`）：
派生规则见 §11，**不另存一列**（存了就会与 `enabled` / `disabled_reason` / `last_error` 漂）。

---

## 4. 循环：一拍做什么

`portal/src/coach.js`，接线在 `portal/src/cli.js`（与 `macro-eval` 同一处），周期 **60s**（复用 `EVAL_INTERVAL_MS` 的口径，
`portal/shared/macro-kinds.js:129`）。启动即跑一拍（进程重启后最该立刻对账），`unref` 定时器，shutdown 里 `stop()`。

### 4.1 候选查询（一拍一条 SQL）

```sql
SELECT c.session_id, c.interval_ms, c.nudge_count, s.user_id, s.cwd, s.title,
       r.id AS last_run_id, r.status AS last_run_status, r.termination, r.ended_at,
       r.cancel_requested_at
  FROM session_coach c
  JOIN chat_sessions s ON s.id = c.session_id
  LEFT JOIN LATERAL (
    SELECT id, status, termination, ended_at, cancel_requested_at
      FROM runs WHERE session_id = c.session_id
     ORDER BY queued_at DESC LIMIT 1
  ) r ON true
 WHERE c.enabled
   AND s.status = 'active'
   AND s.origin = 'human'                       -- ①
   AND NOT EXISTS (SELECT 1 FROM runs ar
                    WHERE ar.session_id = c.session_id
                      AND ar.status IN ('queued','running','cancelling'))   -- ②
   AND NOT EXISTS (SELECT 1 FROM queued_inputs q
                    WHERE q.session_id = c.session_id
                      AND q.status IN ('pending','delivering'))             -- ③
```

时间闸（`now - r.ended_at >= effectiveIntervalMs(nudge_count)`）在 JS 里算，因为退避依赖 `nudge_count`。

### 4.2 闸门（任一命中 ⇒ 本会话本拍什么都不做）

| # | 闸 | 判据 | 命中后 |
|---|---|---|---|
| ① | 非人类会话 | `chat_sessions.origin <> 'human'` | 不参与（宏会话 / 审查会话由各自的机制管） |
| ② | 有活跃 run | `runs.status ∈ queued/running/cancelling` | 跳过（下一拍再看） |
| ③ | 有排队消息 | `queued_inputs.status ∈ pending/delivering` | 跳过（用户正要说） |
| ④ | 上一轮是**用户按停止** | `termination.reason='aborted'` ∧ 没有 `queued_inputs.kind='steer' AND interrupted_run_id = run.id` 的已投递行（`0024-queued-inputs.sql:45`，这是"停"与"转向"的唯一判据） | **自动关**，`disabled_reason='user_stop'`（开关不能"开着却永不触发"——那是 UI 在说谎） |
| ⑤ | 没到点 | `now - ended_at < 生效间隔` | 跳过 |
| ⑥ | 日上限 | 当日（UTC+8）已投督促 ≥ 20 | 跳过（**不关**，只停到明天） |
| ⑦ | 没跑过 | 会话还没有任何终态 run（`ended_at IS NULL`） | 跳过（没有可判的证据） |
| ⑧ | 判定失败 | §5.5 | 记 `last_error`，不投、不递增；连续 2 次 ⇒ 自动关 + 通知 |

**退避**：`effectiveIntervalMs = interval_ms × 2^min(nudge_count, 2)`（10→20→40 分钟，封顶 4 倍）。
真没活 / 判定误判时，不会每 20 分钟尬聊一次（照 pi 的实测结论）。

### 4.3 一拍的处理预算与去重

- **tick 自身去重**：上一拍还没跑完就跳过这一拍，不并发（照 `macro-eval.js:183` 的 `inflight` 写法）。
- **一拍最多处理 5 个会话**（`COACH_MAX_PER_TICK`），按 `ended_at` 升序（等得最久的先判），剩下的下一拍继续。
  理由：判定是一次真实 LLM 调用，armed 会话多起来时一拍串行 N 次会把 60s 周期撑爆。
- 单会话判定失败**不影响**同拍其它会话（逐个 try/catch，`last_error` 各自记）。
- **单副本前提**（与 SSE hub、`macro-eval` 同一前提）：一拍只有一个进程在跑。**多副本部署时这一条会变成"两个进程各催一次"**——
  届时必须先加 `pg_advisory_xact_lock(hashtext('coach:' || session_id))`（或给 `postMessage` 传幂等键），否则不许上多副本。
  判据写在代码注释里，别只写在文档里。

---

## 5. 判定

### 5.1 证据包（上限 8 KiB，照 `macro-review.js:43` 的 `MAX_BRIEF_BYTES` 先例）

| 证据 | 来源 | 截断 |
|---|---|---|
| 会话标题 / cwd | `chat_sessions` | 原样 |
| 最近 3 条**用户**轮 | `fetchUserTextTurns`（`portal/src/session-text.js:124`） | 各 500 字 |
| 最后一条 assistant 正文 | `fetchRunAssistantText`（`:156`） | 4000 字 |
| 最后 run 的 `termination.reason` / `rounds` / `usage` / `ended_at` | `runs` | 原样 |
| git 状态 | `getGitLight`（`portal/src/gitlight.js:377`，已含 2 级扫描 + 预算闸 + 部分扫描 `partial`） | light + 各仓库 dirty/untracked 计数 + `partial` 标记 |
| 教练自己的历史 | `session_coach` | 今日已催 N 次 + 上次判定与建议（防判官每拍给同一句） |

取不到 git 的四种情形（会话 `cwd` 为 null / 目录不在 / 无仓库 / 无 git 可执行）**一律如实写"无 git 证据"**，
不许当成"干净"——`gitlight` 的 `no_repo` / `covered_by_outer_repo` / `grey` / `partial` 语义原样透传给判官。
判官用的模型 = 该 FDE 的**活绑定**（与 AI 改名同一口径，`title-llm.js:89`），不另配模型。

### 5.2 提示词契约（判官提示词是本模块的一部分，不许外置成可配文本）

要点：你是判定器、不干活；**默认判 DONE**（"可以更好 / 建议补测试 / 还能优化"不算活）；判 CONTINUE 必须能说出证据
（哪个文件 / 哪条命令 / 清单哪一项）；用户明确要求停或等确认 ⇒ BLOCKED（交给人，不许自己催）；输出格式硬契约：

```
<建议正文，可空，≤120 字>
<一个空行>
COACH_VERDICT: DONE|CONTINUE|BLOCKED
```

（最后一行之后不许再写东西。）

### 5.3 解析（机械，零语义猜测）

照 pi 的 `parseJudgeVerdict` 规则：从后往前找**最后一次**出现的协议行；该行整行严格匹配；
**紧邻前一行必须是空行**（第 0 行除外）；找不到 ⇒ `null`。建议正文 = 空行之前的全部内容（压空白、截 500 字）。

⚠ 不复用宏审查的"首行判决"（`macro-review.js:32` 的 `VERDICT_LINE_RE`）：那是**首行**、中文词表、四档语义；
教练要的是**末行 + 三档**。两者形状不同，合并会造出"一套正则两种语义"。

### 5.4 为什么判官在 portal 侧，而不是容器内只读 run

| | portal 侧一次 chat 调用 | 容器内只读审查 run（照 `macro-dispatcher.js:269`） |
|---|---|---|
| 成本 | 一次小调用（~2k in / 200 out） | 一个完整 run：容器往返 + 上下文装配 + 最多 N 轮 |
| 延迟 | 秒级 | 十几秒起，且占容器 capacity 的一个槽（默认 2） |
| 证据 | 平台自己采集（§5.1）—— **判官只看事实，不自己跑工具** | 判官能自己跑 git / 读文件，证据更全 |
| 可控性 | 证据包可枚举、可单测（注入假 provider） | 判官行为不可枚举，只能真机验 |

**选 portal 侧**：coach 每 20 分钟一拍，用完整 run 判一次是本末倒置；而"判官能自己跑工具"这条收益在
`macro-review`（那里判的是"改动是否属实"）才是必要的，教练判的是"还有没有活"。**留一个可注入的 `judge()` 缝**：
以后要换成审查 run，只换实现，不动循环与状态机。

### 5.5 失败处理（不降级、不静默）

| 失败 | 处置 |
|---|---|
| 无 LLM 绑定（`resolveTitleLlmProvider` 返回 null，`portal/src/title-llm.js:89`） | `last_error='no_llm_binding'`，不投、不递增；连续 2 次 ⇒ 自动关 + 通知 |
| 网关不可达 / 超时 / 非 2xx | 同上（`last_error` 记错误码，**不记上游原文**：可能含密钥回显） |
| 判官输出不合协议（`verdict=null`） | 记 `last_verdict='unclassified'`，**不投**（不猜 CONTINUE 去盲催）；连续 2 次 ⇒ 自动关 + 通知 |
| `postMessage` 抛 409 `run_in_progress` | 正常竞态（用户刚发了一条）⇒ 本拍静默跳过，不记错误 |

---

## 6. 动作

| 判定 | 动作 | 账 |
|---|---|---|
| `CONTINUE` | `postMessage({ content: 督促文案, triggerKind:'synthetic', synthetic:true })` + 给该 run 的 `run_state` 打 `host_coach: true`（照 `host_max_rounds` / `host_review_only` 的 `\|\|` 合并写法，`portal/src/sessions.js:1073-1087`） | `nudge_count++`、`nudged_at=now`、`nudged_day_count++`（跨日先归零）、`last_advice` |
| `DONE` | 自动关，`disabled_reason='done'` | 站内通知（`createNotification`，`portal/src/notifications.js:90`） |
| `BLOCKED` | 自动关，`disabled_reason='blocked'` | 通知 + `last_advice` 里带卡点 |
| 连续 6 次 `CONTINUE` | 自动关，`disabled_reason='escalated'` | 通知（"同一个卡点没解开"） |
| 用户按停止（§4.2 ④） | 自动关，`disabled_reason='user_stop'` | 通知 |
| 用户自己关 | `disabled_reason='user_off'` | 无通知 |

**为什么 DONE / BLOCKED 要"自动关"而不是"继续武装但不投"**：开关是用户能看见的状态，它必须与行为一致。
自动关 + 通知 + 面板写明原因 = 用户随时知道"它为什么不说话了"。

### 6.1 督促文案（固定，逐字，单测钉字面子串）

```
【教练·自动】本会话已空闲 {minutes} 分钟。判定：还有未完成项——{advice}
请直接推进这一项（改文件 / 跑命令），不要只复述计划。若这一步需要人定，说明卡点并停下。
```

`{advice}` 为空时整行退化为 `判定：还有未完成项。`（不留一个空的破折号）。

---

## 7. 读侧副作用与修正（**这一节是评审重点**）

督促是"平台替用户说的话"，它会在三处被读成"用户说的话"。三处都必须处理，否则教练会污染别人的账：

### 7.1 `users.last_activity_at`（issue #497）

`postMessage` 无条件写它（`portal/src/sessions.js:963-973`），而它的语义是"用户**按下发送那一刻**"
（全仓只有 `postMessage` 与 `enqueueQueuedInput` 两个写入点）。教练投的话不是人说的。

⇒ **给那条 UPDATE 加守卫**：`triggerKind !== 'synthetic'` 才写。判据：一条 coach 督促后 `last_activity_at` 不变（单测钉死）。
⚠ 这条守卫同时修正一个**现状 bug**：`scheduled-task` 宏起的 run 也走 `triggerKind='synthetic'`（`macro-scheduled.js:201`），
今天同样把"平台起的任务"记成了"用户活跃"。修的时候一并给宏那条补用例（同一守卫，两个调用方）。

### 7.2 会话标题素材

自动/手工改名读的是"最近 N 条**用户**轮"（`portal/src/session-title.js:206-209` → `fetchUserTextTurns`），
判定口径在 `session-view.js:125` 的 `userTurnTexts`：排除 `meta.synthetic === true`、折叠行、引擎控制文本。
教练的督促轮**在 transcript 里没有 `meta.synthetic`**——`appendUserInputTurn` 的入参只有 `{key, text, messageId, ts}`
（`portal/src/transcript-store.js:464`，上游 `appendUserTurn` 同形），宿主无法声明它是合成的。

⇒ **按 id 映射排除**（不是按文本嗅探）：`meta.dedupKey` 形如 `<sessionId>:input:<messageId>`，
`projectSessionMessages` 已经能从它解出锚点 id（`session-view.js:737` 调 `inputMessageId`，实现在 `:67`）。读到该 id 的锚点 `synthetic === true` ⇒
这一轮**不算用户文本**。判据：连续 3 条教练督促后，AI 改名取到的上下文仍是用户原话。

### 7.3 UI 呈现

锚点 `synthetic=true` ⇒ 正文取自锚点自身（`session-view.js:810`）、前端渲染成"系统注入"样式
（`portal/frontend/src/stores/workbench.ts:915-921`，i18n `workbench.systemInjection`）。
⇒ 用户看到的是"平台替我发了一句"，不是"我说过这句话"。

> **为什么不用文本前缀（像宏回灌那样 `[系统] `）**：前缀是给人看的，读侧仍会把它当用户文本；`synthetic` 是结构标记，
> 读侧能机械判。前缀 + 结构标记同时用会变成两套判据。

---

## 8. API 契约

三个端点，鉴权同 `GET /api/sessions/:id`（非属主 / 不存在 / 已归档一律 404，不泄露存在性）。

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| `GET` | `/api/sessions/:id/coach` | — | `{ enabled, interval_ms, state, nudge_count, checked_at, nudged_at, next_check_at, last_verdict, last_advice, last_error, disabled_reason }` |
| `PUT` | `/api/sessions/:id/coach` | `{ enabled?: boolean, interval_ms?: number }`（只给其一也可） | 同 `GET` |
| `POST` | `/api/sessions/:id/coach/check` | `{}` | 同 `GET`（判定结果写进 DTO；同步执行，服务端上限 30s，内部判定调用 20s 超时） |

- `state` 是**派生值**（§11），不是列。`next_check_at` = `最后 run 的 ended_at + 生效间隔`（无 run ⇒ `null`）。
- `PUT` 的两半语义必须分开写清：`enabled:true` ⇒ 清 `disabled_reason`、`nudge_count` 归零，但 **`nudged_day_count` 不清**
  （否则"关一下再开"就能绕过日上限）；`enabled:false` ⇒ `disabled_reason='user_off'`、`nudge_count` 归零。
- `POST .../check` 的语义 = 忽略时间闸、退避与日上限跑一次判定（人手点的，不是自动）；**仍要求空闲**
  （有活跃 run ⇒ 409 `run_in_progress`）**且要求已武装**（`enabled=false` ⇒ 409 `coach_disabled`——
  否则"关着的教练也能被点活"，开关就又不诚实了）。
- **人手点的那次也计入 `nudge_count` 与 `nudged_day_count`**：否则"多点几次"就绕过退避与日上限，两道刹车同时失效。
- 错误码：复用 `validation_failed`（`interval_ms` 越界）、`run_in_progress`、`not_found`、
  `llm_not_configured`（409，照 `sessions.js:1373` 既有映射）；**新增两个**：`coach_disabled`（409）、
  `coach_no_evidence`（409：会话还没有任何终态 run，判官没有可判的证据 —— 不许在空证据上催）。
- **`GET /api/sessions/:id` 的 DTO 加一个 `coach` 键**（与 `POST` 响应同形）：`run_end` 之后前端本来就会
  `refreshSession`（`portal/frontend/src/stores/workbench.ts:504`），**因此不需要新增 SSE 事件类型**——
  SSE 白名单有对账测（`portal/test/event-surface-contract.test.js`），能不加就不加。

---

## 9. 循环与"谁来通知前端"

- 自动关（done / blocked / escalated / user_stop）**没有 SSE 帧**：用户下一次 `refreshSession`（打开会话 / run 结束 /
  手动刷新）时看到新状态。理由：这些事件发生在会话**空闲**时，此时前端可能根本没开着；而"必须实时看到"的诉求
  由**站内通知**（`MacroBell` 角标）承担——那是用户主动去看的地方。
- 判官投了督促 ⇒ 那是一条真消息 ⇒ 走既有 `messages` + `run_end` 通路，前端照常实时出现。

---

## 10. UI

### 10.1 会话头 chip（主入口，即"明确开关"）

落点：`portal/frontend/src/views/WorkbenchView.vue:449-465`（`GitLightBadge` 与 session `MacroMenu` 之间，那里已写明是"会话级设置"同族）。
新组件 `CoachSwitch.vue`，形状照 `GitLightBadge`（相对定位 + button + 绝对定位面板，点击外部关闭）。

| 态 | chip 文案 | 说明 |
|---|---|---|
| 关 | `教练 关` | 中性灰，不是告警色 |
| 开 | `教练 · 12m 后` | 距下次检查 > 1 分钟显示剩余整分；≤ 1 分钟显示 `教练 · 即将检查` |
| 已自动关 | `教练 · 已完成` / `· 卡住了` / `· 你按了停止` | 可一键重开；`title` 里带原因与建议 |

### 10.2 面板（点 chip 打开，520px 以内浮层）

```
进度教练                                     [开关]
空闲超过 20 分钟就请独立判定还差什么；还差就直接接着做，判完自动关。
──────────────────────────────────────────
状态   已武装 · 上次 15:12 判「还有活」· 下次 15:32 · 今天 3 次
建议   把 orchestrator.js:5001-5008 那三行删掉后重跑 compact 测试
间隔   [10m ▾ 20m 30m 1h]          [现在检查一次]
```

- **必须有**的四格：状态、上次判定 + 建议、下次检查时刻、开关。少任何一格，用户就只能猜（这正是 pi 斜杠命令的病）。
- **成本**：`今天 3 次 · 1.2k token`。token = 当日 `run_state->>'host_coach' = 'true'` 的那些 run 的 `usage` 之和
  （判官调用不进账，见 §15.1）；拿不到就整段不出，不写 `0`。
- 关着的时候：状态格显示"没在跑（已关）"，控件只剩开关与间隔 —— **不显示倒计时**（没有倒计时可言）。

### 10.3 不做

- 不做独立"扩展面板"（§1 已否决通用扩展面）。
- 不把教练塞进 `MacroDrawer`（"值守流水"）：那本账是 `macro_runs`，教练不是宏；混进去就是两本账合一。
- 不做教练历史页：教练的动作就是会话里的合成消息 + 通知，`GET /api/sessions/:id` 已经能看到，不另开一页。

### 10.4 i18n

`zh-CN.ts` / `en.ts` **成对**新增（`portal/frontend/src/i18n/localeParity.spec.ts` 会红）：
`coach.chip.*`、`coach.panel.*`、`coach.state.*`、`coach.reason.*`、`notification.coach.*`。
状态词与原因词**用状态词不用告警词**（照 D9 的措辞纪律）：`已完成 / 卡住了 / 你按了停止`，不用"异常""失败"。

---

## 11. 四态语言映射（借 `09-observability.md` §2，不自创）

| 水位线 `checked_at` | 上次判定 | 面板状态词 | 该查什么 |
|---|---|---|---|
| 新鲜 | `continue` | `armed`（下次 X） | 正常 |
| 新鲜 | `done` | `done` | 已收工，开关已关 |
| 新鲜 | `blocked` | `blocked` | 卡点已交给用户 |
| 新鲜 | `unclassified` | `degraded` | 判官没按协议答 ⇒ 看 `last_error` |
| 陈旧 / 从未 | — | `degraded` | 循环没跑（portal 进程） |

`waiting` = 到点前；`judging` = 正在跑判定（`POST .../check` 同步期间）。

---

## 12. 成本刹车（五道，缺一不许上线）

1. **默认关**：新建会话不武装（station 会话是人一句句推的，默认开 = 天天被催）。
2. **间隔下限 5 分钟**，默认 20 分钟。
3. **退避**：连续 CONTINUE 间隔翻倍，封顶 4×。
4. **日上限 20 次**（UTC+8），超了停到明天，**不关**。
5. **DONE / BLOCKED / 升级 / 用户停止 ⇒ 自动关**。

另：判定调用失败不投（§5.5），且**不进 `usage_ledger`**（与 AI 改名同一条口子，`title-llm.js` 也不记）——
这是**已知缺口**，记在 §15；要记账得单独开一格，别在教练里顺手改记账口径。

---

## 13. 判据

### 13.1 单测（`node --test`，退出码判定）

| 文件 | 钉什么 |
|---|---|
| `portal/test/coach-logic.test.js` | `shouldTick` 八条闸各一条"破坏它 ⇒ false"；`effectiveIntervalMs` 三档（1×/2×/4× 封顶）；`parseCoachVerdict` 五例（正常 / 缺空行 / 无协议行 / 多条取最后 / 末行后有页脚）；`nextAction` 四例；`formatNudge` 字面子串（`【教练·自动】`）+ **不含**协议行（协议行是判官的输出，不是投给 agent 的话）+ `{advice}` 为空时不留空破折号 |
| `portal/test/coach-loop.test.js` | 假 pool + 假 judge：① 空闲到点 ⇒ 投一条 + `nudge_count=1`；② 有活跃 run ⇒ 不投；③ 有排队 ⇒ 不投；④ 用户停止 ⇒ 关 + 原因；⑤ 判定 DONE ⇒ 关 + 通知；⑥ 判定 BLOCKED ⇒ 关 + 通知；⑦ 判官抛错 ⇒ 不投 + `last_error`，连续 2 次 ⇒ 关；⑧ 409 `run_in_progress` ⇒ 静默跳过；⑨ 日上限 ⇒ 跳过且不关；⑩ 非 human origin ⇒ 不参与 |
| `portal/test/coach-side-effects.test.js` | ① `triggerKind='synthetic'` 不写 `users.last_activity_at`（钉 SQL 断言）；② 合成锚点不参与 `userTurnTexts`（按 `dedupKey` 映射）；③ `synthetic=true` 锚点正文取自锚点自身 |
| `portal/test/coach-routes.test.js` | `GET/PUT/check` 的鉴权 404、`interval_ms` 越界 400、`state` 派生值与 §11 表逐格一致 |
| `portal/frontend/src/components/CoachSwitch.spec.ts` | 三态 chip 文案、面板四格、关着时不显示倒计时、自动关的原因文案 |

### 13.2 门禁（退出码）

```bash
npm test                       # 根单测全绿
npm run check:frontend         # typecheck + vitest（单文件用 timeout 240 npm test -- src/xxx.spec.ts）
npm run check:doc-portable     # 本文件不含任何内网坐标
npm run check:doc-impl         # 落地时必须同步 api/portal.md（路由）与 data/model.md（迁移）
npm run check:agents-hotlayer  # 只在改 AGENTS.md 时需要
```

### 13.3 真机验收（必须做，不许只停单测）

1. 开一个会话 → 点开关 → 面板显示"已武装"。
2. 让 agent 停在一个**明确没做完**的状态（例如让它"写完一半就停"）→ 点「现在检查一次」→ 判定 CONTINUE ⇒
   会话里出现一条**系统注入**样式的督促，且 `last_activity_at` 没变。
3. 让 agent 正常收工 → 「现在检查一次」→ 判定 DONE ⇒ 开关自动变 `教练 · 已完成` + 铃铛一条通知。
4. 用户按「停止」→ 下一拍（或点检查）⇒ 开关自动变 `教练 · 你按了停止`。
5. 连续 3 次督促后看自动改名：标题素材仍是用户原话（§7.2）。
6. 关掉开关 → 一拍之后 chip 显示"没在跑"，`GET /api/sessions/:id` 的 `coach.enabled=false`。

---

## 14. 落地切片（派工用）

| 片 | 内容 | 完成判据 |
|---|---|---|
| S1 | 迁移 `0051` + `portal/src/coach.js` 纯逻辑层 + `coach-logic.test.js` | `node --test portal/test/coach-logic.test.js` rc=0；`docs/data/model.md` 登记新表 |
| S2 | 循环 + 判定（假 provider 可注入）+ `postMessage` 的 `synthetic` 选项 + 三处读侧修正（§7）+ `coach-loop`/`coach-side-effects` 测试 | 上述两测 rc=0；`sessions.js` 的 `last_activity_at` 守卫有钉字面测试；`session-view` / `session-text` / `session-title` 的**既有**用例全绿（读侧是共享路径，改了必须证明没动别人） |
| S3 | HTTP 三个端点 + `getSession` DTO 的 `coach` 键 + `coach-routes` 测试 + `docs/api/portal.md` | `npm test` rc=0；`check:doc-impl` rc=0 |
| S4 | `CoachSwitch.vue` + i18n 成对 + 通知 titleKey + 前端 spec | `npm run check:frontend` rc=0 |
| S5 | 真机验收（§13.3 六步）+ 面板截图过 vision | 六步逐条留痕（issue 评论） |

S1/S2 必须串行（同一文件）；S3 依赖 S2 的模块导出；S4 可与 S3 并行（前端只吃 API 形状）。

---

## 15. 已知缺口（写在这里，不假装没有）

1. **判定调用的 token 不进 `usage_ledger`**（与 AI 改名同一条口子）。要记账是另一单，口径（按 FDE / 按会话）要先定。
2. **判定是"看证据"而不是"跑证据"**：它不能自己 grep / 读文件。若实测误判率高，第一顺位是补证据包（§5.1 加一条"最后 5 次工具调用名"），
   第二顺位才是换容器内审查 run（§5.4 已留缝）。
3. **跨会话不联动**：教练只管一个会话。同项目多会话并行时，两边可能各催各的（D8 修订后项目目录不锁，这是已知取舍）。
4. **没有可靠的"人在不在看"信号**：`macro-kinds.js:105` 的 `human_present` 是**声明了但没人算**的跳过原因，
   而 portal 侧能拿到的最强信号只有"用户发过消息"（`users.last_activity_at`）与进程内 SSE 连接（多端不可聚合）。
   ⇒ v1 不做在场判定：用户开着页面但没说话时，教练仍会按间隔催。开关是自选的，这是可接受的代价；要做需先有 presence 面。
5. **上游能力缺口**（按 `AGENTS.md` §1 提到 erix-agent，不在本站绕）：引擎没有"模型想停时问宿主一次"的钩子
   （`capabilities.hooks.nextUserTurn` 是**每个轮边界**无条件问，拿不到 `end_turn` 时刻）。有了它，教练就能在同一个 run 内接上，
   省掉一次容器往返 + 一次上下文装配。

---

## 16. 与既有决策的关系

| 决策 / 文档 | 关系 |
|---|---|
| `AGENTS.md` §7 D8 修订（不预支复杂度） | 本设计照此：不做通用扩展面，一个负载就写一个内置模块 |
| `event-platform/01` §6.5（零凭据 / 零容器 / 零身份） | coach 全在 portal 内，不新增凭据、不起容器、不建身份 |
| `event-platform/03` §1（宏 = 范围缩减） | 不修订。本设计**不改**宏模型，只补一条"该是宏还是内置"的四问判据（§1.1） |
| `event-platform/09` §2（四态判定表） | **复用**，不另立状态语言（§11） |
| `event-platform/README` §5.7（管理员定义的宏 + 用户订阅） | **不修订**：coach 不是宏，是内置功能；"用户不能写规则"这条红线不变 |
| `design/conversation-state.md`（transcript 是文本真相） | 督促走 `postMessage` 的既有预写路径，不另开写入口 |
| `AGENTS.md` §7 D9（措辞用状态词不给告警色） | 面板状态词照此（§10.4） |
