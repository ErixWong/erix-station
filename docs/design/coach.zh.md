# coach —— 进度教练（会话空闲督促）

> **语言：** [English](coach.md) · 简体中文

> **状态**：设计稿 v2（已过一轮独立评审，10 处必修已改）。实现已开工：判定循环（`portal/src/coach-loop.js` 的 `runCoachForSession` / `startCoachLoop`）与判官（`portal/src/coach-judge.js`）已落地；剩余切片见 §14，判据见 §13。
> **定位**：**内置功能**。不是宏（`macro-kinds` 的第 5 个 kind），也不是"扩展/脚本"（本仓库没有、也不引入第三类机制）。
> 为什么是内置 ⇒ §1；它与 pi 的 `coach` 扩展的对应关系 ⇒ §2。

---

## 0. 一句话

会话停下来了（没有活跃 run、没有排队消息），且超过设定时长还没人动它 —— 平台请**一个独立的判定**看一眼"还差什么"，
判定还有具体未完成项就直接把下一句具体动作投回会话让它接着做；判定已完成 / 卡住 / 连续 6 次仍在催 ⇒ **自动关掉自己**并在面板上说明原因。

**它不是"定时催一下"**：催不催由独立判定决定，不由主 agent 自报（自证那一套在 pi 那边已经付过账，见 §2 末）。

---

## 1. 为什么是内置功能（而不是宏 / 扩展）

宏目录是**配置型**的：触发条件取自事件表（`03` §14）的**枚举 `state`**、动作取自 12 个动作（`03` §15）、
参数只能是数据（§15.2）、**零分支**（§4.1）。coach 三条都不满足：

| 判据（§1.1 四问） | coach |
|---|---|
| 触发条件是事件表里能枚举的 `state` 吗 | **不是**：它是"距上次停下 ≥ 生效间隔"这类**连续量 + 退避状态机**，事件表里没有也不该有 |
| 动作是 12 个动作的组合，且**零分支**吗 | 部分是（投话 / 通知），但"先请判定、再按判定决定投什么"是**分支** |
| 参数只能是数据、**不含行为**吗 | **不能**：退避倍数、判定提示词、判定用的模型 —— 都不是数据 |
| 不需要专属状态与专属控件吗 | **需要**：下次检查倒计时、上次判定 + 一句建议、自动关的原因、间隔下拉、"现在检查一次" |

后两问为否、第一问为否 ⇒ **内置**。

**被否决的三种形态**（都试过，逐条给理由，避免以后重开）：

| 形态 | 否决理由 |
|---|---|
| 第 5 个宏 kind | 要动 `portal/shared/macro-kinds.js` 三处（`KINDS:17` / `KIND_SCOPE:28` / `KIND_SCHEMA:54`）+ 评估分支 + 分派分支 + 防漂测试 + 管理台展示；而模板只能管理员建（路由注册在 `portal/src/http.js:1970-1983`，业务在 `portal/src/macro-routes.js:277` 的 `adminCreateTemplate`），用户开关得靠"自动建模板 + 建订阅"绕过去 —— 把**代码**伪装成**配置** |
| 通用扩展面（事件总线 + manifest + 注册表） | **为一个负载造通用层**。站内已记过账：`event-platform/01-decision-and-feasibility.md` §6.6 第 1 条「一个负载 = 没有『通用』的证据」，同型错是 D8（预支 worktree 复杂度后整块拆掉）。真出现第二个同形需求时**抄骨架，不抽骨架** |
| 斜杠命令（pi 的形状） | 本站没有命令面；而且"要靠命令才看得见状态"正是要修的病（§10） |

> **"灵活"的出口不在平台层**：要自定义逻辑就走宏 A3（起一个 run 跑任意任务），逻辑写在任务文本 / 仓库 skill / 提示词里；
> 再往里就是 `03` §1 被否掉的"用户可写规则语言"（连带权限模型、成本不可预估三件一起回来）。

### 1.1 判据（已补进 `03-macro-model-and-catalog.md` §1.1）

一条新需求该做成**宏**还是**内置功能**，四问全过 ⇒ 宏；任一项不过 ⇒ 内置：

1. 触发条件是事件表里**已枚举**的 `state` 吗？（注意：`silent` 这类 `state` 背后可以是连续量算出来的——
   连续阈值本身不违规；**违规的是让宏自己去算"现在算不算进入该 state"**）
2. 动作是 12 个动作的组合，且**零分支**吗？
3. 参数只能是数据（枚举 / 整数 / 时长 / 路径 / 文本），且**不含行为**（提示词 / 模型 / 策略）吗？
4. 不需要专属状态与专属控件吗？

---

## 2. 与 pi 的 `coach` 扩展的对应关系

pi 的 coach 是**会话运行时的插件**（`session_start` 起 timer、`agent_settled` 记时间、`pi.sendMessage({triggerTurn})` 唤醒会话、
`pi-subagents` RPC 起判官）。erix-agent **没有对等物**：它是一次 `runToolLoop` 的库，`capabilities.hooks` 的 18 个回调
全部在 run 内（`docs/host-consumer-contract.md` §capabilities），run 返回后引擎不再持有任何东西 ⇒ 没有 timer、没有会话所有权、
没有"往空闲会话投一句话"的 API。所以 coach 的五件套在 station 里这样落地：

| 件 | pi | station |
|---|---|---|
| 定时器 | 会话进程内 `setInterval` | portal 的**第 11 个**常驻循环（`portal/src/cli.js:154-166` 现有 10 项：materializer / onboarding / offboarding / routes / routes-drift / macro-eval / macro-sweep / provisioner / reaper / system-metrics） |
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

新表 `session_coach`（迁移 `0051-session-coach.sql`）。**一行一会话，且只在用户第一次打开开关时创建**
（没有行 ⇒ 所有读侧按"关"处理）。形状照 `queued_inputs`（`deploy/migrations/0024-queued-inputs.sql:22`）。

> **为什么"没有行"就是关**：行的存在性只是**存储细节**，真正的状态在 `enabled` / `disabled_reason` / `judging_at` 上。
> 反过来（每个会话都建一行）要付三笔账：① 存量会话要回填、新会话要建行（多一条写路径）；
> ② 从没开过的行必须有个 `disabled_reason`，只能新造一个"从没开过"的值，或者写 `user_off`（那是撒谎）；
> ③ 候选查询要扫全部会话再过滤。**"定时器开着但没动作"和行存在性无关**——
> 那是 `enabled=true` 且闸门挡下（`waiting` / `due`，§11），是一等状态。
> 若将来要"默认开"（本单明确不做），才轮到"每会话一行"这套账。

```sql
CREATE TABLE session_coach (
  session_id       uuid PRIMARY KEY REFERENCES chat_sessions (id) ON DELETE CASCADE,
  enabled          boolean NOT NULL,
  interval_ms      integer NOT NULL DEFAULT 1200000
                   CHECK (interval_ms BETWEEN 300000 AND 14400000),   -- 5 分钟 … 4 小时
  nudge_count      integer NOT NULL DEFAULT 0,                      -- 连续 CONTINUE 计数（退避与升级都用它）
  fail_count       integer NOT NULL DEFAULT 0,                      -- 连续"判定/投递失败"计数（§5.5）
  ticked_at        timestamptz,                                     -- 调度水位线：循环最后一次**评估**这个会话（无论结果）
  checked_at       timestamptz,                                     -- 判定水位线：最后一次**成功判定**
  nudged_at        timestamptz,                                     -- 最后一次真的投了督促
  judging_at       timestamptz,                                     -- 单飞租约：正在判定（TTL 5 分钟，§4.4）
  nudged_day       date,                                            -- 日上限的桶：`(now() AT TIME ZONE 'Asia/Shanghai')::date`
  nudged_day_count integer NOT NULL DEFAULT 0,                      -- 该会话当日**已投递**次数
  last_verdict     text CHECK (last_verdict IN ('done','continue','blocked','unclassified')),
  last_advice      text,                                            -- 判定给的那一句（≤500 字）
  last_error       text,                                            -- 失败的一句话（面板可见，不许静默）
  disabled_reason  text CHECK (disabled_reason IN
                     ('user_off','done','blocked','escalated','user_stop','degraded','archived')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  -- 行只在"开过"之后存在 ⇒ 关着必有原因；开着必无原因。两个方向都能表达，且初始态不可表示。
  CHECK ((enabled) = (disabled_reason IS NULL))
);
CREATE INDEX session_coach_enabled_idx ON session_coach (enabled) WHERE enabled;
```

字段纪律：

- **`ticked_at` 与 `checked_at` 是两件事**：前者是"循环最近一次看过它"（**每拍都写**，含被闸门挡下的拍），
  后者是"最近一次真的判出结果"（只在判定成功后写，`09` §1.1 的顺序红线：先求值成功、再推进水位线）。
  **健康判定看 `ticked_at`**（`now - ticked_at > 3 × 60s` ⇒ 循环没在跑），**不看 `checked_at`**——
  否则一个正常等 20 分钟的会话会被误报成"判定挂了"。
- **间隔闸用的是 `runs.ended_at`，不是任何一个 coach 时间戳**："距上次真的停下多久"是会话的事实。
- **日上限靠 `nudged_day` / `nudged_day_count` 自己记**：不去数 `runs`——`trigger_kind='synthetic'` 的 run 里
  既有宏任务、审查 run，也有教练督促，数不出归属；`macro_runs` 那本账只记宏。
  跨日归零与自增**在一条 UPDATE 里**：`nudged_day_count = CASE WHEN nudged_day = $today THEN nudged_day_count + 1 ELSE 1 END, nudged_day = $today`。
- **`fail_count` 是"连续失败"**：任何一次成功判定（含 DONE/BLOCKED）归零。
- 不进 `chat_sessions`：baseline 冻结（`deploy/migrations/README.md:7-9`），且这一行是**可选状态**，不是会话的固有属性。

---

## 4. 循环：一拍做什么

`portal/src/coach.js`，接线在 `portal/src/cli.js`（与 `macro-eval` 同一处），周期 **60s**（复用 `EVAL_INTERVAL_MS`，`portal/shared/macro-kinds.js:129`）。
启动即跑一拍（进程重启后最该立刻对账），`unref` 定时器，shutdown 里 `stop()`。

### 4.1 候选查询（一拍一条 SQL）

```sql
SELECT c.session_id, c.interval_ms, c.nudge_count, c.fail_count, c.nudged_day, c.nudged_day_count,
       c.judging_at, s.user_id, s.cwd, s.title,
       r.id AS last_run_id, r.termination, r.ended_at
  FROM session_coach c
  JOIN chat_sessions s ON s.id = c.session_id
  JOIN users u         ON u.id = s.user_id
  LEFT JOIN LATERAL (
    SELECT id, termination, ended_at FROM runs
     WHERE session_id = c.session_id AND status IN ('finished','failed')
     ORDER BY queued_at DESC LIMIT 1
  ) r ON true
 WHERE c.enabled
   AND s.status = 'active'                                        -- ①
   AND u.status = 'active'                                        -- ②
   AND s.origin = 'human'                                         -- ③
   AND EXISTS (SELECT 1 FROM containers ct                          -- ④
                WHERE ct.user_id = s.user_id AND ct.status <> 'removed' AND ct.revoked_at IS NULL)
   AND NOT EXISTS (SELECT 1 FROM runs ar                            -- ⑤
                    WHERE ar.session_id = c.session_id AND ar.status IN ('queued','running','cancelling'))
   AND NOT EXISTS (SELECT 1 FROM queued_inputs q                    -- ⑥
                    WHERE q.session_id = c.session_id AND q.status IN ('pending','delivering'))
   AND (c.judging_at IS NULL OR c.judging_at < now() - interval '5 minutes')   -- ⑦
   AND r.ended_at IS NOT NULL                                       -- ⑧
```

时间闸（`now - r.ended_at >= effectiveIntervalMs(c)`）在 JS 里算，因为退避依赖 `nudge_count` 与 `fail_count`。

### 4.2 闸门（任一命中 ⇒ 本会话本拍什么都不做，但仍写 `ticked_at`）

| # | 闸 | 判据 | 命中后 |
|---|---|---|---|
| ① | 会话已归档 | `chat_sessions.status <> 'active'` | **自动关**（`disabled_reason='archived'`）；归档动作本身也顺手关（§6） |
| ② | 用户已禁用 / 离职中 | `users.status <> 'active'` | 不参与（offboarding 会把 run 打成 `aborted`，别把它当"用户按停止"） |
| ③ | 非人类会话 | `origin <> 'human'` | 不参与（宏会话 / 审查会话由各自的机制管） |
| ④ | 容器不可用 | 无 `status<>'removed' ∧ revoked_at IS NULL` 的容器 | 跳过（否则 `postMessage` 必抛 `no_active_container`，白判一次） |
| ⑤ | 有活跃 run | `runs.status ∈ queued/running/cancelling` | 跳过 |
| ⑥ | 有排队消息 | `queued_inputs.status ∈ pending/delivering` | 跳过（用户正要说） |
| ⑦ | 已有判定在飞 | `judging_at` 在 5 分钟租约内 | 跳过（§4.4） |
| ⑧ | 没跑过 | 没有终态 run（`ended_at IS NULL`） | 跳过（没有可判的证据） |
| ⑨ | 没到点 | `now - ended_at < 生效间隔` | 跳过 |
| ⑩ | 日上限 | 会话当日已投 ≥ 20 **或** 该用户当日已投 ≥ 60 | 跳过（**不关**，只停到明天） |

**退避**：`effectiveIntervalMs = interval_ms × 2^min(nudge_count, 2)`，封顶 4 倍。
默认 20 分钟 ⇒ 实际是 **20 → 40 → 80 分钟**（封顶 80）。真没活 / 判定误判时不会每 20 分钟尬聊一次（照 pi 的实测结论）。

**失败退避**（§5.5）：连续失败时下一次尝试也翻倍（`× 2^min(fail_count, 2)`），避免"绑定坏了就每 60 秒烧一次判定"。

### 4.3 一拍的处理预算与去重

- **tick 自身重入时等同一轮**（照 `macro-eval.js:183` 的 `inflight`：`if (inflight) return inflight` ——
  不是"丢掉这一拍"，是**不并发**）。
- **一拍最多处理 5 个会话**（`COACH_MAX_PER_TICK`），按 `ended_at` 升序（等得最久的先判），剩下的下一拍继续。
  理由：判定是一次真实 LLM 调用，armed 会话多起来时一拍串行 N 次会把 60s 周期撑爆。
- 单会话判定失败**不影响**同拍其它会话（逐个 try/catch，`last_error` 各自记）。
- **容器 capacity 是 2**（`runner/agentd.js:60`）：教练起的 run 会与同容器其它 run 争槽位，排队是正常结果、不是失败。
  一拍 5 个会话 ≠ 同时起 5 个 run：它们各自排队，教练只等"投递成功"，不等 run 结束。
- **单副本前提**（与 SSE hub、`macro-eval` 同一前提）：一拍只有一个进程在跑。**多副本部署时这一条会变成"两个进程各催一次"**——
  届时必须先加 `pg_advisory_xact_lock(hashtext('coach:' || session_id))`（或给 `postMessage` 传幂等键），否则不许上多副本。
  判据写在代码注释里，别只写在文档里。

### 4.4 单飞租约（自动与手动共用一把锁）

`judging_at` 是一把 **CAS 租约**，自动 tick 与 `POST .../check` **都必须先抢到它**才能调判定：

```sql
UPDATE session_coach SET judging_at = now()
 WHERE session_id = $1 AND enabled
   AND (judging_at IS NULL OR judging_at < now() - interval '5 minutes')
RETURNING 1;      -- 空 ⇒ 409 coach_busy（有人正在判）
```

抢不到就不判、不投（这一条同时挡住"连点 5 次现在检查"）。**租约不自动释放**：判定结束（成功或失败）时 `judging_at = NULL`，
进程崩溃留下的租约靠 5 分钟 TTL 自然过期。**投递前必须重查** `enabled` 与 `nudge_count` 未变（用户在判定期间关了开关 ⇒ 丢弃这次结果，不投）。

---

## 5. 判定

### 5.1 证据包（上限 8 KiB，照 `macro-review.js:43` 的 `MAX_BRIEF_BYTES` 先例）

| 证据 | 来源 | 截断 / 取不到时 |
|---|---|---|
| 会话标题 / cwd | `chat_sessions` | 原样；`cwd` 为 null ⇒ 直接记"无 git 证据" |
| 最近 3 条**用户**轮 | `fetchUserTextTurns`（`portal/src/session-text.js:124`） | 各 500 字（按 §7.2 修正后已排除合成轮） |
| 最后一条 assistant 正文 | `fetchRunAssistantText`（`:156`） | 4000 字 |
| 最后 run 的 `termination.reason` / `ended_at` | `runs` | 原样 |
| git 状态 | `readGitLightSnapshot`（`portal/src/gitlight-snapshot.js`）→ `projectGitLightFacts`（`portal/src/gitlight.js`） | light + 各仓库 dirty/untracked 计数 + `partial` 标记；不可用的快照由教练折成 **`null`** |
| 教练自己的历史 | `session_coach` | 今日已投 N 次 + 上次判定与建议（防判官每拍给同一句） |

⚠ **`null` 的折算在调用方（`portal/src/coach-loop.js#loadEvidence`），不在读侧函数里**：**无行**、快照**过期**（超 `GIT_LIGHT_FRESH_MS` 或未来时间戳）、
或**容器不在**时，`readGitLightSnapshot` 返的是**灰色 DTO**（`snapshot_available: false`），且数据库出错时它**会抛**。`loadEvidence` 把 `snapshot_available === false`
折成 **`null`**、把读库异常也吞成 `null`（记一条 warn），于是 **`null` 的意思是"无 git 证据"，绝不是"干净"**，读库失败也不会把整次判定打掉。
确实有可用快照时，DTO 的 `grey` / `partial` 与逐仓库的 `no_repo` / `covered_by_outer_repo` 原样透传给判官，而灰色的 `stale` / `no_snapshot` / `container_unavailable`
读作"证据不足"，不是已收工。
**不许把"没查到"当成"干净"**。

判官用的模型 = 该 FDE 的**活绑定**（`resolveTitleLlmProvider`，`portal/src/title-llm.js:89`；无绑定返回 `null`），不另配模型。

### 5.2 提示词契约（判官 system 文本自 #1162 起可配，输出契约不外置、仍是本模块的一部分）

> #1162 把这一条拆成两层：判官的 **system 文本**已可配——管理台「教练判官提示词」那一格落进 DB 单行表 `platform_prompts.coach_judge_prompt`，`''` = 跟随下面这份内置默认，上限 4000 字节走写侧（不进 CHECK），判官每拍现读、读不到就回落内置。但**末行的输出契约**（`COACH_VERDICT: DONE|CONTINUE|BLOCKED` + 紧邻前一空行 + 从后往前的机械解析，见 §5.3）不外置、仍是本模块的一部分。当初那句「不许外置」仍然成立的恰是这一半：输出契约一旦变成可配文本，§5.3 的机械解析就没有确定的靶子——管理员改一个词就能让每拍判定落到 `unclassified`、连续两拍自动关教练；把判定口径写进 system 交管理员调、把「判定结果如何被宿主读取」钉死在代码里，才是各取所需。

要点：你是判定器、不干活；**默认判 DONE**（"可以更好 / 建议补测试 / 还能优化"不算活）；判 CONTINUE 必须能说出证据
（哪个文件 / 哪条命令 / 哪一项）；用户明确要求停或等确认 ⇒ BLOCKED（交给人，不许自己催）；输出格式硬契约：

```
<建议正文，可空，≤120 字>
<一个空行>
COACH_VERDICT: DONE|CONTINUE|BLOCKED
```

（最后一行之后不许再写东西。）

### 5.3 解析（机械，零语义猜测）

照 pi 的 `parseJudgeVerdict`（`coach-core.js:132`）：从后往前找**最后一次**出现的协议行；该行整行严格匹配；
**紧邻前一行必须是空行**（第 0 行除外）；找不到 ⇒ `null`。建议正文 = 空行之前的全部内容（压空白、截 500 字）。

⚠ 不复用宏审查的"首行判决"（`macro-review.js:32` 的 `VERDICT_LINE_RE`）：那是**首行**、中文词表、四档语义；
教练要的是**末行 + 三档**。两者形状不同，合并会造出"一套正则两种语义"。

### 5.4 为什么判官在 portal 侧，而不是容器内只读 run

| | portal 侧一次 chat 调用 | 容器内只读审查 run（照 `macro-dispatcher.js:269`） |
|---|---|---|
| 成本 | 一次小调用（~2k in / 200 out） | 一个完整 run：容器往返 + 上下文装配 + 最多 N 轮 |
| 延迟 | 秒级 | 十几秒起，且占容器 capacity 的一个槽（默认 2） |
| 证据 | 平台自己采集（§5.1）—— 判官只看事实，不自己跑工具 | 判官能自己跑 git / 读文件，证据更全 |
| 可控性 | 证据包可枚举、可单测（注入假 provider） | 判官行为不可枚举，只能真机验 |

**选 portal 侧**：coach 每 20 分钟一拍，用完整 run 判一次是本末倒置；而"判官能自己跑工具"这条收益在
`macro-review`（那里判的是"改动是否属实"）才是必要的，教练判的是"还有没有活"。**留一个可注入的 `judge()` 缝**：
以后要换成审查 run，只换实现，不动循环与状态机。

### 5.5 失败处理（不降级、不静默、有界重试）

| 失败 | 处置 |
|---|---|
| 无 LLM 绑定（`resolveTitleLlmProvider` 返回 `null`） | `last_error='no_llm_binding'`、`fail_count++`，不投；**连续 2 次 ⇒ 自动关**（`disabled_reason='degraded'`）+ 通知 |
| 网关不可达 / 超时 / 非 2xx | 同上（`last_error` 记**错误码**，不记上游原文：可能含密钥回显） |

判官取网关地址与 AI 标题同一选型：`llmGatewayAdminUrl ?? llmGatewayUrl`——portal 容器内只有 backend 地址可达（`llmGatewayUrl` 是 host 网络 Traefik 用的宿主回环地址，见 `docs/env.md`）。
| 判官输出不合协议（`verdict=null`） | `last_verdict='unclassified'`、`fail_count++`，**不投**（不猜 CONTINUE 去盲催）；连续 2 次 ⇒ 关 + 通知 |
| 投递时 409 `run_in_progress` | 正常竞态（用户刚发了一条）⇒ 本拍静默跳过，**不计失败**、不投 |
| 投递时 409 `no_active_container` / 其它投递错误 | `fail_count++` + `last_error`；连续 2 次 ⇒ 关 + 通知（§4.2 ④ 已在候选层挡掉大部分） |

**`degraded` 是硬状态，不是自动重试**：一行被自动关成 `disabled_reason='degraded'` 之后不会自己重试——候选查询只选 `enabled = true` 的行。存量因网关不可达被关的行（`last_error='llm_upstream_failed'`，正是 #1204 那个缺陷）由迁移 `0062-coach-rearm-degraded.sql` **一次性**重开（它不碰 `no_llm_binding` 等配置缺失类，也保留 `last_error` 作为历史事实；同一迁移还把 `enabled=true` 且 `last_error='llm_upstream_failed'` 的行的 `fail_count` 清零，那是同一缺陷留下的悬空计数）。此后新产生的 `degraded` 行由用户在界面上重新打开：`PUT /api/sessions/:id/coach {enabled:true}` 清 `disabled_reason`、`nudge_count` 归零。

**失败也要退避**（§4.2）：`fail_count` 让下一次尝试的间隔翻倍（封顶 4×），所以"绑定坏了"不会变成每 60 秒烧一次判定。

---

## 5.6 顺序：**先判后说**（与 pi 相反，这是站内的关键差别）

```
到点 → 判官看证据（一次小 LLM 调用，不投任何消息）→ 判定
                                                   ├─ DONE / BLOCKED ⇒ 关 + 通知（一个字都不投）
                                                   └─ CONTINUE ⇒ 才把那一句"下一步"投进会话
```

- **没有"先发一句、等它回复、再拿回复去判"这一步**。pi 必须先要清单，是因为它停手之后没有别的证据来源；
  station 的 portal 手里有 transcript 尾、run 终态、git 状态（§5.1）⇒ 判官直接看证据，省掉一整轮 run。
- 投进去的那一句**就是干活指令**，不是"请列清单"；它那一轮跑完就结束，不产生"回复 → 再判一次"的往返。
- 判官也**不是容器里的 subagent run**：是 portal 侧一次 chat 调用（§5.4）。容器内只读审查 run 是备选，
  留了 `judge()` 缝，v1 不用。

---

## 6. 动作

| 判定 / 事件 | 动作 | 账 |
|---|---|---|
| `CONTINUE` | `postMessage({ content: 督促文案, triggerKind:'synthetic', synthetic:true })` + 给该 run 的 `run_state` 打 `host_coach: true`（照 `host_max_rounds` / `host_review_only` 的 `\|\|` 合并写法，`portal/src/sessions.js:1073-1087`） | `nudge_count++`、`nudged_at=now`、`nudged_day_count++`（跨日先归零）、`last_advice`、`fail_count=0` |
| `DONE` | 自动关，`disabled_reason='done'` | 站内通知（`createNotification`，`portal/src/notifications.js:90`） |
| `BLOCKED` | 自动关，`disabled_reason='blocked'` | 通知 + `last_advice` 里带卡点 |
| 连续 **6 次** `CONTINUE` | 自动关，`disabled_reason='escalated'` | 通知（"连续 6 次判定都还有活，已停止自动督促"） |
| **用户按「停止」** | 自动关，`disabled_reason='user_stop'` —— **由 `stopSession` 写**（§6.1） | 通知 |
| 会话归档 | 自动关，`disabled_reason='archived'` —— 由归档路径写 | 无通知 |
| 连续 2 次失败 | 自动关，`disabled_reason='degraded'` | 通知（带 `last_error`） |
| 用户自己关 | `disabled_reason='user_off'` | 无通知 |

**为什么 DONE / BLOCKED 要"自动关"而不是"继续武装但不投"**：开关是用户能看见的状态，它必须与行为一致。
自动关 + 通知 + 面板写明原因 = 用户随时知道"它为什么不说话了"。

### 6.1 "用户按了停止"必须由动作本身记录，不许从 run 终态反推

`termination.reason='aborted'` **不足以**判定用户意图：offboarding（`portal/src/offboarding.js:177-185` 把 run 置 `cancelling`
并写 `cancel_requested_at`）、provisioner 的 `terminateActiveRuns`、lease 丢失，都会让 run 以 `aborted` 收场，
而 `interrupted_run_id`（`0024-queued-inputs.sql:45`）只能区分"转向"与"非转向"，区分不了"谁按的停止"。

⇒ **判据改成动作**：`stopSession`（`portal/src/sessions.js:1179`，只由用户面 `POST /api/sessions/:id/stop` 调用）
在收口事务里顺手把该会话的 coach 关掉（`enabled=false, disabled_reason='user_stop'`，无 coach 行则什么都不做）。
平台侧的中断（offboarding / 重建 / lease 丢失）**不关教练**——那些情况里"还有活"恰恰是真的，交给判官判。

### 6.2 督促文案（固定，逐字，单测钉整段）

```
【教练·自动】本会话已空闲 {minutes} 分钟。判定：还有未完成项——{advice}
请直接推进这一项（改文件 / 跑命令），不要只复述计划。若这一步需要人定，说明卡点并停下。
```

`{advice}` 为空时整行退化为 `判定：还有未完成项。`（不留一个空的破折号）。

---

## 7. 读侧副作用与修正（**评审重点**）

督促是"平台替用户说的话"，它会在四处被读成"用户说的话"。四处都必须处理，否则教练会污染别人的账。

### 7.1 `users.last_activity_at`（issue #497）

`postMessage` 无条件写它（`portal/src/sessions.js:963-973`），而它的语义是"用户**按下发送那一刻**"
（全仓只有 `postMessage` 与 `enqueueQueuedInput`（`portal/src/queued-inputs.js:157`）两个写入点）。

⇒ **给那条 UPDATE 加守卫**：`triggerKind !== 'synthetic'` 才写。判据：一条 coach 督促后 `last_activity_at` 不变（单测钉死）。

⚠ 这条守卫同时修正一个**现状 bug**：`scheduled-task` 宏起的 run（`macro-scheduled.js:201`）与宏审查 run
（`macro-dispatcher.js:287-289`）也走 `triggerKind='synthetic'`，今天同样把"平台起的任务"记成了"用户活跃"。
修的时候给这三条调用方各补一条用例。

### 7.2 会话标题素材（两处，不是一处）

- **正文**：自动 / 手工改名读"最近 N 条**用户**轮"（`portal/src/session-title.js:206-209` → `fetchUserTextTurns`）。
  而 `fetchUserTextTurns`（`portal/src/session-text.js:124-146`）**不走** `userTurnTexts` 那套过滤——它按
  `role='user' AND cancelled_at IS NULL` 取锚点，合成锚点的正文由投影原样带回 ⇒ 教练督促会被当成用户原话。
- **计数**：`session-title.js:214-216` 的 `newUserCount` 是 `SELECT count(*) FROM messages WHERE role='user' AND seq > $2`，
  **没排 synthetic** ⇒ 教练督促会触发一次自动改名。

⇒ **在 `fetchUserTextTurns` 里按锚点 `synthetic` 过滤**（锚点行自带该列，零额外查询），并给 `newUserCount` 的 SQL 加
`AND synthetic = false`。

⚠ **两个"不许动"**：
- `fetchInputTextByMessageId`（`session-text.js:97-110`）是 **run task 的取文路径**（`internal.js:349`）——
  教练督促**必须**仍能作为 task 文本交给 agent，**不许**在那里过滤。
- `macro-review.js:180` 也调 `fetchUserTextTurns`，但它取的是**审查会话**里那条 brief——brief 由 `postMessage` 写，
  锚点 `synthetic=false` ⇒ 不受影响。**加一条用例钉住"brief 仍取得回来"**，别让过滤把它一起吃掉。

判据：连续 3 条教练督促后，AI 改名取到的上下文仍是用户原话、且没有被额外触发一次改名。

### 7.3 合成锚点的呈现

锚点 `synthetic=true` ⇒ 正文取自锚点自身（`session-view.js:810`）、前端渲染成"系统注入"样式
（`portal/frontend/src/stores/workbench.ts:915-921`，i18n `workbench.systemInjection`）。
⇒ 用户看到的是"平台替我发了一句"，不是"我说过这句话"。

> **为什么不用文本前缀（像宏回灌那样 `[系统] `，`portal/src/macro-review.js:29`）**：前缀是给人看的，读侧仍会把它当用户文本；`synthetic` 是结构标记，
> 读侧能机械判。前缀 + 结构标记同时用会变成两套判据。

### 7.4 会话"消息数"

`listSessions` / `getSession` 的 `message_count` 是 `messages` 表的**全部行数（含 synthetic）**（`portal/src/sessions.js:210,324`），
这是既有契约。教练督促会把它 +1 —— **这是"总消息数"，不是"用户消息数"**，不要拿它当活跃度指标。

---

## 8. API 契约

三个端点，鉴权同 `GET /api/sessions/:id`（非属主 / 不存在 / 已归档一律 404，不泄露存在性）。

| 方法 | 路径 | 请求 | 响应 |
|---|---|---|---|
| `GET` | `/api/sessions/:id/coach` | — | `{ enabled, interval_ms, state, nudge_count, checked_at, ticked_at, nudged_at, next_check_at, last_verdict, last_advice, last_error, disabled_reason }` |
| `PUT` | `/api/sessions/:id/coach` | `{ enabled?: boolean, interval_ms?: number }`（只给其一也可） | 同 `GET` |
| `POST` | `/api/sessions/:id/coach/check` | `{}` | 同 `GET`（判定结果写进 DTO；同步执行，服务端上限 30s，内部判定调用 20s 超时） |

- 没有 coach 行的会话：`GET` 返回 `{ enabled:false, state:'off', interval_ms:默认值, … }`（不建行）。
- `PUT enabled:true`（首次）⇒ `INSERT` 行；`PUT enabled:true`（曾关过）⇒ 清 `disabled_reason`、`nudge_count` 归零、
  **`nudged_day_count` 不清**（否则"关一下再开"就能绕过日上限）；`PUT enabled:false` ⇒ `disabled_reason='user_off'`、`nudge_count` 归零。
- `state` 是**派生值**（§11），不是列。`next_check_at` = `最后 run 的 ended_at + 生效间隔`（无 run ⇒ `null`）。
- **`POST .../check` 的闸门**：忽略**时间闸与退避**，但**必须过** §4.2 的 ①②③④⑤⑥⑧（用户/会话/容器/无活跃 run/无排队/有终态 run）
  **与 ⑦ 单飞租约**，**并且过日上限**（⑩）——人手点的那次也计入 `nudge_count` 与 `nudged_day_count`：
  否则"多点几次"就绕过退避与两道日上限，刹车全失效。
- 错误码：复用 `validation_failed`（`interval_ms` 越界）、`run_in_progress`、`not_found`、`llm_not_configured`（409）；
  **新增三个**：`coach_disabled`（409：未武装）、`coach_no_evidence`（409：还没有任何终态 run）、`coach_busy`（409：单飞租约被占）。
- **`GET /api/sessions/:id` 的 DTO 加一个 `coach` 键**（与 `PUT` 响应同形）：`run_end` 之后前端本来就会
  `refreshSession`（`portal/frontend/src/stores/workbench.ts:504`），**因此不需要新增 SSE 事件类型**——
  SSE 白名单有对账测（`portal/test/event-surface-contract.test.js`），能不加就不加。
  ⚠ 但 DONE/BLOCKED/escalated/user_stop/degraded 这些**自动关不产生新 run**，所以它们不会触发 `refreshSession`。
  ⇒ 两档轮询，缺一 chip 就会说谎：
  - **pill 处于 armed 态时每 60s 拉一次** `GET /api/sessions/:id/coach`（与倒计时的本地时钟同一个 tick；
    关掉会话即停）。没有这一档，"12m 后"会在自动关之后一直挂在那里。
  - **面板打开期间每 15s 拉一次**（面板是短命浮层，成本可忽略）；关掉面板即停。

---

## 9. 谁来通知前端

- 自动关（done / blocked / escalated / user_stop / degraded / archived）**没有 SSE 帧**：用户下一次 `refreshSession`
  （打开会话 / run 结束 / 手动刷新）或面板轮询时看到新状态。理由：这些事件发生在会话**空闲**时，此时前端可能根本没开着；
  而"必须让人知道"的诉求由**站内通知**（`MacroBell` 角标）承担——那是用户主动去看的地方。
- 投了督促 ⇒ 那是一条真消息 ⇒ 走既有 `messages` + `run_end` 通路，前端照常实时出现。

---

## 10. UI

### 10.1 顶栏 pill（主入口：开关 + 倒计时）

落点：**顶栏右簇第一项**（`portal/frontend/src/views/WorkbenchView.vue:483` 的 `flex-1` 之后、市场入口之前），
与"宏 / 通知铃铛"读作一组：

```
… [教练 ▮ 12m]  市场  [宏 · 1 开]  🔔  [中/EN]  [登出]
        └ 左半：开关（点一下开/关）   └ 右半：倒计时（点一下开面板）
```

- **一个 pill，两个点击区，各做一件事**（`07` §3.1「一次点击只做一件事」）：左半是 switch（开/关），右半是倒计时（开面板）。
- `<md` 只显示左半（开关），倒计时与面板内容都在面板里看——顶栏在窄屏放不下 5 个条目。
- ⚠ **红线**：顶栏既有单测拿的是 `header > button` 序列（登出必须是最后一颗，见 `WorkbenchView.vue:486-487` 的注释）。
  `CoachSwitch.vue` 的根节点必须是 `<div>`（里面两颗 button），否则那批用例**假红**。
- 新组件形状照 `GitLightBadge`（相对定位容器 + 绝对定位面板，点击外部关闭）。

| 态 | pill 文案 | 说明 |
|---|---|---|
| 关（含从没开过） | `教练 关` | 中性灰，不是告警色 |
| 开，未到点 | `教练 · 12m 后` | 距下次检查 > 1 分钟显示剩余整分 |
| 开，已到点（下一拍就判） | `教练 · 即将检查` | ≤ 1 分钟 |
| 开，判定在飞 | `教练 · 判定中` | `judging_at` 在 5 分钟租约内（**跨请求可见**，所以刷新后也显示它） |
| 已自动关 | `教练 · 已完成` / `· 卡住了` / `· 你按了停止` / `· 判定不可用` / `· 已归档` | 可一键重开；`title` 里带原因与建议 |

（`判定中` 是**真的** chip 状态：`judging_at` 是落库的租约（§4.4），所以刷新、换标签页、换设备都看得到它。
进程崩溃留下的租约最多显示 5 分钟，之后按 `due` 处理。）

### 10.2 面板（点倒计时打开，520px 以内浮层）

```
进度教练                                     [开关]
空闲超过 20 分钟就请独立判定还差什么；还差就直接接着做，判完自动关。
──────────────────────────────────────────
状态   已武装 · 上次 15:12 判「还有活」· 下次 15:32 · 今天 3 次
建议   （判定给的那一句，原样；没有就整行不出）
间隔   [10m ▾ 20m 30m 1h]          [现在检查一次]
```

- **必须有**的四格：状态、上次判定 + 建议、下次检查时刻、开关。少任何一格，用户就只能猜（这正是 pi 斜杠命令的病）。
- **数据来源只有一个**：`GET /api/sessions/:id/coach`（打开面板即拉一次，之后 15s 一次）。**不做乐观更新**——
  开关与间隔都以 `PUT` 的**响应体**为准（它来自 `RETURNING`，说的是库里现在的值），本地不自己造状态。
- **成本**：`今天 3 次 · 1.2k token`。token = 当日 `run_state->>'host_coach' = 'true'` 的那些 run 的 `usage` 之和
  （判官调用不进账，见 §15.1）；拿不到就整段不出，不写 `0`。
- 关着的时候：状态格显示"没在跑（已关）"+ 原因，控件只剩开关与间隔 —— **不显示倒计时**（没有倒计时可言）。

### 10.3 用户发送撞上教练 run 时的兜底

教练在投递那一刻可能刚好抢在用户前面建了 run ⇒ 用户的 `POST /messages` 会拿到 409 `run_in_progress`，
而现状是前端直接报错。**改法（通用改进，不是教练专属）**：`store.send()` 收到 409 `run_in_progress` 时
降级为 `sendQueued('follow_up')`（队列通路本来就存在，`portal/src/queued-inputs.js`），并给一条"已排队"提示。
判据：教练 run 在飞时用户发送不失败、不丢字，且队列条出现。

### 10.4 不做

- 不做独立"扩展面板"（§1 已否决通用扩展面）。
- 不把教练塞进 `MacroDrawer`（"值守流水"）：那本账是 `macro_runs`，教练不是宏；混进去就是两本账合一。
- 不做教练历史页：教练的动作就是会话里的合成消息 + 通知，`GET /api/sessions/:id` 已经能看到，不另开一页。

### 10.5 i18n

`zh-CN.ts` / `en.ts` **成对**新增（`portal/frontend/src/i18n/localeParity.spec.ts` 会红）：
`coach.chip.*`、`coach.panel.*`、`coach.state.*`、`coach.reason.*`、`notification.coach.*`。
状态词与原因词**用状态词不用告警词**（照 D9 的措辞纪律）：`已完成 / 卡住了 / 你按了停止 / 判定不可用 / 已归档`（程序真发文案，逐字见 zh-CN.ts:2448-2453 与 en.ts:2469-2474），
不用"异常""失败"。

---

## 11. 状态派生（唯一一处定义，面板与 API 都读它）

优先级从上到下，命中即停：

| 序 | 条件 | `state` | 面板文案 |
|---|---|---|---|
| 1 | 无行 / `enabled=false` 且 `disabled_reason='user_off'` | `off` | 没在跑（已关） |
| 2 | `disabled_reason='done'` | `done` | 已完成，自动关了 |
| 3 | `disabled_reason='blocked'` | `blocked` | 卡住了，等你定方向 |
| 4 | `disabled_reason='escalated'` | `escalated` | 连续 6 次都还有活，已停 |
| 5 | `disabled_reason='user_stop'` | `user_stop` | 你按了停止 |
| 6 | `disabled_reason='archived'` | `archived` | 会话已归档 |
| 7 | `disabled_reason='degraded'` | `degraded` | 判定不可用（看 `last_error`） |
| 8 | `enabled` ∧ `judging_at` 在 5 分钟租约内 | `checking` | 判定中… |
| 9 | `now - ticked_at > 3 × 60s`（或 `ticked_at IS NULL`） | `degraded` | 循环没在跑（平台故障） |
| 10 | `enabled` ∧ `next_check_at > now` | `waiting` | 已武装，{n} 分钟后检查 |
| 11 | `enabled` ∧ `next_check_at <= now` | `due` | 已武装，下一拍就判 |

⚠ **健康位（第 9 行）看 `ticked_at` 的 60s 心跳，不看 `checked_at`**：正常等 20 分钟的会话 `checked_at` 可能很旧，
但 `ticked_at` 每拍都新（§3 字段纪律）。这一行就是 `09` §2 那张四态表里"水位线陈旧 = 循环没跑"的那一格，
只是把水位线换成了**每拍都写**的那一个。

---

## 12. 成本刹车（六道，缺一不许上线）

1. **默认关**：新建会话不武装（station 会话是人一句句推的，默认开 = 天天被催）。
2. **间隔下限 5 分钟**，默认 20 分钟。
3. **退避**：连续 CONTINUE 间隔翻倍（20→40→80，封顶 4×）；**连续失败也退避**（§5.5）。
4. **会话日上限 20 次** + **用户日上限 60 次**（都按**实际投递**计数，UTC+8），超了停到明天、**不关**。
5. **DONE / BLOCKED / 连续 6 次 / 用户停止 / 归档 / 连续 2 次失败 ⇒ 自动关**。
6. **判定失败不投**，且失败有界重试（2 次即关）。

另：判定调用**不进 `usage_ledger`**（与 AI 改名同一条口子，`title-llm.js` 也不记）——这是**已知缺口**（§15.1）；
要记账得单独开一格，别在教练里顺手改记账口径。

---

## 13. 判据

### 13.1 单测（`node --test`，退出码判定）

| 文件 | 钉什么 |
|---|---|
| `portal/test/coach-logic.test.js` | **`shouldTick`**：§4.2 的 ①②③⑤⑥⑦⑧⑨⑩ 每条一个"破坏它 ⇒ false"用例（④ 容器在 SQL 里，用假 pool 断言 SQL 文本含该 EXISTS）；**`effectiveIntervalMs`**：`nudge_count=0/1/2/5` ⇒ `1×/2×/4×/4×`；`fail_count=0/1/3` ⇒ `1×/2×/4×`；**`parseCoachVerdict`** 五例：① 正常（`建议\n\nCOACH_VERDICT: CONTINUE` ⇒ `continue` + 建议）；② 缺空行（`建议\nCOACH_VERDICT: DONE` ⇒ `null`）；③ 无协议行 ⇒ `null`；④ 多条取最后一条；⑤ 末行后有框架页脚仍成立；**`nextAction`** 四例：`{verdict:'done'}`⇒`'sleep'`、`{verdict:'blocked'}`⇒`'blocked'`、`{verdict:'continue',nudgeCount:5}`⇒`'nudge'`、`{verdict:'continue',nudgeCount:6}`⇒`'escalate'`；**`formatNudge`**：`{minutes:12, advice:'把 A 文件的 B 函数补完'}` ⇒ **整段逐字**等于 §6.2 模板替换后的文本；`{advice:''}` ⇒ 不含 `——`（断言真发的中文字面量 `建议` / `把 A 文件的 B 函数补完` 逐字保留，钉在 portal/test/coach-logic.test.js:35-36、portal/test/coach-logic.test.js:40、portal/test/coach-logic.test.js:105-106，§6.2 模板见 portal/src/coach.js:90-91） |
| `portal/test/coach-loop.test.js` | 假 pool + 假 judge：① 空闲到点 ⇒ 投一条 + `nudge_count=1` + `fail_count=0`；② 有活跃 run ⇒ 不投且 `ticked_at` 前进；③ 有排队 ⇒ 不投；④ 判定 DONE ⇒ 关 + `disabled_reason='done'` + 通知；⑤ BLOCKED ⇒ 关 + 通知；⑥ 判官抛错 ⇒ 不投 + `last_error` + `fail_count=1`；**⑦ 连续 2 次失败 ⇒ 关 + `degraded` + 通知**（失败计数属于循环状态机，不是候选闸）；⑧ 409 `run_in_progress` ⇒ 静默跳过且 `fail_count` 不变；⑨ 会话日上限 / 用户日上限 ⇒ 跳过且不关；⑩ 非 human origin / 用户已禁用 ⇒ 不参与；⑪ 连续 6 次 CONTINUE ⇒ 关 + `escalated`；⑫ 判定期间用户关开关 ⇒ 结果被丢弃、不投；⑬ 单飞租约：第二次判定抢不到 ⇒ 不判 |
| `portal/test/coach-side-effects.test.js` | ① `triggerKind='synthetic'` 不写 `users.last_activity_at`（scheduled-task / review / coach 三条调用方各一例）；② `fetchUserTextTurns` 排除合成锚点；③ `newUserCount` 的 SQL 排除 synthetic；④ **`fetchInputTextByMessageId` 仍返回督促文本**（run task 不断）；⑤ macro-review 的 brief 仍取得回来；⑥ `synthetic=true` 锚点正文取自锚点自身 |
| `portal/test/coach-routes.test.js` | `GET/PUT/check` 的鉴权 404、`interval_ms` 越界 400、`coach_disabled` / `coach_no_evidence` / `coach_busy` 三个 409、`state` 派生值与 §11 表**逐行**一致 |
| `portal/frontend/src/components/CoachSwitch.spec.ts` | 四态 chip 文案（关 / 12m 后 / 即将检查 / 已完成）、面板四格、关着时不显示倒计时、自动关的原因文案、面板打开时 15s 轮询、关掉面板即停（逐字见 portal/frontend/src/i18n/locales/zh-CN.ts:2430-2434 与 portal/frontend/src/i18n/locales/en.ts:2450-2454） |

### 13.2 门禁（退出码）

```bash
npm test                       # 根单测全绿
npm run check:frontend         # typecheck + vitest（单文件用 timeout 240 npm test -- src/xxx.spec.ts）
npm run check:doc-portable     # 本文件不含任何内网坐标
npm run check:doc-impl         # 落地时必须同步 api/portal.md（路由）与 data/model.md（迁移）
npm run check:agents-hotlayer  # 只在改 AGENTS.md 时需要
```

### 13.3 真机验收（**判定用桩**，不许靠"让模型恰好判 CONTINUE"）

判定器是注入缝：`COACH_JUDGE_STUB=done|continue|blocked|garbage` **且** `ERIX_COACH_ALLOW_STUB=1` 才生效
（两个都要；显式旗标而不是看 `NODE_ENV`——容器里 `NODE_ENV=production` 恒真，拿它当门等于真机验收用不了桩）。
生效时面板状态里明写"判定：stub"（不许让人把桩当成真判官；桩标记逐字见 portal/src/coach-judge.js:165-166）。真机六步全部用桩跑**另加一步真模型 smoke**（不要求特定判定）。

1. 开一个会话 → 点开关 → 面板显示"已武装 · N 分钟后检查"。
2. `COACH_JUDGE_STUB=continue` → 点「现在检查一次」→ 会话里出现一条**系统注入**样式的督促，`last_activity_at` 没变，
   该 run 的 `run_state->>'host_coach' = 'true'`。
3. `COACH_JUDGE_STUB=done` → 点「现在检查一次」→ 开关自动变 `教练 · 已完成` + 铃铛一条通知 + 面板 15s 内自己刷新。
4. 用户按「停止」→ chip 变 `教练 · 你按了停止`（判据：`disabled_reason='user_stop'`，且**平台侧**中断（重建容器）不会触发它）。
5. `COACH_JUDGE_STUB=garbage` → 连点两次「现在检查一次」→ 第二次 409 `coach_busy` 或 `degraded`；连续 2 次 ⇒ 自动关 + 通知。
6. 连续 3 次督促后看自动改名：标题素材仍是用户原话、且没有多触发一次改名（§7.2）。
7. 关掉开关 → chip 显示 `教练 关`，`GET /api/sessions/:id` 的 `coach.enabled=false`。
8. 真模型 smoke：`COACH_JUDGE_STUB` 不设 → 点「现在检查一次」→ 不报错、`last_verdict` 是四值之一（**不要求**具体判定）。

---

## 14. 落地切片（派工用）

| 片 | 内容 | 完成判据 |
|---|---|---|
| S1 | 迁移 `0051` + `portal/src/coach.js` 纯逻辑层（`shouldTick` / `effectiveIntervalMs` / `parseCoachVerdict` / `nextAction` / `formatNudge`）+ `coach-logic.test.js` | `node --test portal/test/coach-logic.test.js` rc=0；`docs/data/model.md` 登记新表 |
| S2 | 循环 + 判定（`judge()` 可注入 + `COACH_JUDGE_STUB`）+ 单飞租约 + 失败退避 + `postMessage` 的 `synthetic` 选项 + `stopSession` 写 `user_stop` + 归档写 `archived` + §7 四处读侧修正 | `coach-loop` / `coach-side-effects` rc=0；`session-view` / `session-text` / `session-title` / `macro-review` 的**既有**用例全绿（读侧是共享路径，改了必须证明没动别人） |
| S3 | HTTP 三个端点 + `getSession` DTO 的 `coach` 键 + `coach-routes` 测试 + `docs/api/portal.md` | `npm test` rc=0；`check:doc-impl` rc=0 |
| S4 | `CoachSwitch.vue`（根节点 `<div>`，两颗 button，别动 `header > button` 序列）+ 两档轮询（chip armed 60s / 面板 15s）+ 会话级复位（照 `sessionCompaction` / `sessionFolds` 逐处对齐，不得串会话/串账号残留）+ i18n 成对 + 通知 titleKey + 前端 spec + §10.3 的 409 降级兜底 | `npm run check:frontend` rc=0；切会话后不残留上一个会话的 coach 态 |
| S5 | 真机验收（§13.3 八步）+ 面板截图过 vision | 八步逐条留痕（issue 评论） |

S1 → S2 → S3 串行；S4 依赖 S3 的 API 形状，但可与 S3 的测试并行写。

---

## 15. 已知缺口（写在这里，不假装没有）

1. **判定调用的 token 不进 `usage_ledger`**（与 AI 改名同一条口子）。要记账是另一单，口径（按 FDE / 按会话）要先定。
   面板上那个"今天 N 次 · X token"只算**督促 run**，不含判定本身。
2. **判定是"看证据"而不是"跑证据"**：它不能自己 grep / 读文件。若实测误判率高，第一顺位是补证据包
   （§5.1 加一条"最后 5 次工具调用名"），第二顺位才是换容器内审查 run（§5.4 已留缝）。
3. **没有可靠的"人在不在看"信号**：`macro-kinds.js:105` 的 `human_present` 是**声明了但没人算**的跳过原因，
   而 portal 能拿到的最强信号只有"用户发过消息"（`users.last_activity_at`）与进程内 SSE 连接（多端不可聚合）。
   ⇒ v1 不做在场判定：用户开着页面但没说话时，教练仍会按间隔催。开关是自选的，这是可接受的代价；要做需先有 presence 面。
   缓解：§10.3 保证教练**不会让用户发送失败**。
4. **跨会话不联动**：教练只管一个会话。同项目多会话并行时，两边可能各催各的（D8 修订后项目目录不锁，这是已知取舍）。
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
| `event-platform/09` §2（四态判定表） | **复用**其词汇，不另立状态语言（§11；水位线换成 `ticked_at`） |
| `event-platform/README` §5 第 7 条（管理员定义的宏 + 用户订阅） | **不修订**：coach 不是宏，是内置功能；"用户不能写规则"这条红线不变 |
| `design/conversation-state.md`（transcript 是文本真相） | 督促走 `postMessage` 的既有预写路径，不另开写入口 |
| `AGENTS.md` §7 D9（措辞用状态词不给告警色） | 面板状态词照此（§10.5） |
