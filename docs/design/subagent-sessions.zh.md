# 子 agent 会话：子 run 拥有自己的 `chat_sessions` 一行（issue #1288）

> **语言：** [English](subagent-sessions.md) · 简体中文

> 状态：**本单已完成后端**（迁移 + portal 数据面 + runner 接线 + 判据）。
> 本单**刻意不做**：前端 UI、子 run 的 `resume` / `steer`、`background`、上游 `delegate` 库的名册与租约语义——见 §10。
> 推翻：[`runner-integration.md`](runner-integration.zh.md) §18.1（「为什么子 run 不是本站的真 run」）。
> 配合阅读：`runner-integration.md` §18（引擎交给宿主的契约事实，那部分仍然成立）、`api/portal.md` §4.4c（delegates 读端点）、
> `data/model.md`（三层状态模型，`conversation-state.md` 那条线）。

## 1. 2026-11-08 那个形状是什么，代价付在哪

P1 把子 run 刻意做到最小：父 worker 进程**内嵌套的第二个 `runToolLoop`**、本站 DB 里一行都不留、FDE 家目录两份文件
（`delegation/roster/<parentRunId>/<childRunId>.json` 与 `delegation/transcripts/<childRunId>.jsonl`）、portal 只对那两份文件
做只读投影。它换来的是写侧的零负担：不用迁移、不用 fencing、不用收敛终态。

> **由 issue #1301（M1）更新。** 下面的**宿主执行模型**（P1/P2）已被取代：自 #1301 起，子 run **不再跑在父 worker 进程内**——agentd 为它另起一个 worker（一个真 run，`session_kind='subagent'`）。于是「父进程内的第二个 `runToolLoop`」、按请求的写者覆盖、`subagent_session_request`/`subagent_run_finish`、以及父内 deadline / `onChildLiveness` 保活均没了；子 worker 用它**自己的** ctx 写 transcript 镜像，并经 `subagent_run_response` 回父。权威宿主机制见 `runner-integration.md` §18.7。本文的 portal 侧契约（ticket 形状、reaper、读侧）不变。

代价一直在累积，而全都溯到同一句话——**子在本站自己的状态模型里没有身份**：

| 代价 | 咬在哪里 |
| --- | --- |
| 子的 transcript 对所有会话读路径不可见（`GET /api/sessions/:id`、SSE 流、搜索、折叠），只能另写一份基于文件的投影（`portal/src/delegation.js`） | portal 读侧 |
| 子的 usage 被**并进父的** `RUN_FINISHED.usage`，子的 token 记在父 run 名下，`usage_ledger` 没有子这一条 | `runner/worker.js`、`internal.js#finishRun` |
| 子不持租约：没有 `claim_token`、没有 fencing、答不出「当时是谁在写」，进程死了也无从续跑 | runner |
| 子不属于任何会话概念（侧栏没有、详情页没有、不能停、没有标题），前端只能画名册面板 | UI |
| 父崩了把子搁在原地无任何对账路径——唯一活下来的痕迹是名册的 `interrupted` | 运维 |

## 2. 推翻的是哪条，为什么现在可以

`runner-integration.md` §18.1 当时给的是两条 DDL 硬约束[当时实测]：

1. `runs.session_id` 是 `NOT NULL REFERENCES chat_sessions (id)`；
2. `runs_one_active_per_session UNIQUE (session_id) WHERE status IN ('queued','running','cancelling')` —— 父 run 活跃期间，
   **同一会话**塞不进第二个活跃 run。

两条读法都没错，错的是推出「⇒ 子不能是本站的真 run」。这两条约束管的是「**父那个会话里的**第二个 run」，对「子在**它自己
那个会话里**的 run」一个字都没说：

- `runs.session_id NOT NULL`：子一旦拥有 `chat_sessions` 一行，它当场被满足；这条约束从来不是墙，它要的是一个会话，本单给了。
- `runs_one_active_per_session` 的作用域是**按会话**：子会话里只有一个活跃 run（就是子），父会话里只有一个（就是父）——
  那条索引根本不会被触碰。

§18.1 提到的那条真实连带关系依然成立、也依然被守住：`notes` 的单写者不变量**恰恰依赖那条索引**（`runner/worker.js`）。
本单没有放松它——子的工具面照旧**没有 `note_*`**（工具面显式给出，`runner/lib/delegation.js`），而子会话的 transcript
自始至终只有一个写者，就是它自己。

为什么是现在：缺的从来不是一个 DDL 变更，缺的是「把子的身份放到哪儿，而不再另造一套状态模型」。session-scoped
transcript（`conversation-state.md`，迁移 0006）已经让每个会话都有一份存在 DB 里、以 `sessionId` 为键、由 `?run_id=` +
`X-Claim-Token` 做写者 fencing 的账本。那套东西一旦存在，「子 = 它自己的会话」就是把整台机器复用一遍——写侧 fencing、
读侧投影、usage 记账、租约续期——只多一列判别式。

## 3. 身份模型

三个身份，没有一个被造两次：

| 身份 | 取值 | 谁生成 |
| --- | --- | --- |
| 子 run id（引擎 + 名册） | `sub-<uuid>` | 上游 `delegate` 工具（不变——本单不碰 `node_modules/erix-agent`） |
| **子会话 id** | `<uuid>` = 子 run id 去掉 `sub-` 前缀 | 由规则派生，再由 **portal 插入**为 `chat_sessions.id` |
| **子 run 行 id** | 一个新 uuid | portal（禁止 cwd 派生，见 `runner-integration.md` §9.3-3；与任何本站 run 同一条规则） |

为什么是剥前缀而不是哈希：`sub-` 里面本来就是一个 uuid，所以派生值天然是合法的 `chat_sessions.id`、零碰撞风险，而且
**确定性**（同一个子 run id 永远指向同一个会话——这正是建会话端点幂等的来源），还保持跨名册文件、会话行、日志行可人眼
串起来。`runs.id` **不能**由子 run id 派生：本站的规矩是「run id 由 portal 生成」，保持独立还意味着将来某个调用方自己传
`runId` 时，没法顺手把会话身份夹带进来。

子会话从父会话继承：`user_id`、`project_id`、`cwd`。子的文件、笔记作用域、工作目录本来就是父的那一套（`cwdFor` 一直是这么
解析的），所以继承 `cwd` 是对现实的老实描述——也让会话视图自己的 cwd 校验在子会话上仍然有意义。

## 4. 表结构（迁移 `deploy/migrations/0070-subagent-sessions.sql`）

`chat_sessions` 全部是增量新增：

```sql
kind              text NOT NULL DEFAULT 'main' CHECK (kind IN ('main','subagent')),
parent_session_id uuid REFERENCES chat_sessions (id),
parent_run_id     uuid REFERENCES runs (id),
CHECK (kind = 'main' OR parent_session_id IS NOT NULL)
```

外加 `CREATE INDEX IF NOT EXISTS chat_sessions_parent_session_idx ON chat_sessions (parent_session_id)`，是一条**普通**索引，
而选它**不是**因为「NULL 不进索引所以零成本」——那话是错的：b-tree **会**为 NULL 键存条目，每个主会话都留下一条索引项
（成本 = 会话数，不是零）。选普通索引的真实理由只有两条：写入路径不必区分「谓词覆不覆盖」，以及反向查询
（`parent_session_id IS NULL`）也用得上同一根索引。等主会话体量让那些条目变贵的那天，再换部分索引
（`WHERE parent_session_id IS NOT NULL`）。

`runs.trigger_kind` 新增第五个值 `'subagent'`。该列的 CHECK 在迁移 0024 里是随 `ADD COLUMN` 内联建的表约束，所以 0070
**不按固定名去猜着删**：先在 `pg_constraint` 里按 `contype='c'` 且 `pg_get_constraintdef` 提到 `trigger_kind` 现查现删
（Postgres 可能给内联约束加了消歧后缀），删完才按固定名 `runs_trigger_kind_check` 用扩了值域的清单重建——原有四个值逐字重申，
并且照 0024 的后置守卫**重建之后再验一次**
`DEFAULT 'user_send'`：重建约束时把默认值漂掉，症状是「每一次普通发送都被记成别的触发口径」，必须让它当场红。

`DEFAULT 'main'` 就是兼容层：所有存量行、所有现存插入点（`createSession`、宏会话）零改动继续跑，这也是迁移里没有回填的
原因。基线 `docs/data/schema.sql` **不动一个字节**——`migrate.js` 对那整份文本算 sha256 做 `0000_baseline` 校验，漂一个
字节 = 现存所有库 `refusing to start`（AGENTS §8.7/§8.8；同 0003 / 0041 / 0057 / 0069 的理由）。

## 5. 写侧：一次调用，一个事务

`POST /api/internal/subagent-sessions`（容器 token；worker 经一条新的 agentd IPC 方法到达，见 §6）：

```
body: { parent_session_id, parent_run_id, child_run_id }
→     { session_id, run_id, claim_token, lease_until }
```

同一个事务内（`pool.connect()` + `BEGIN` … `COMMIT`，即 `finishRun` 的房内写法）：

1. **验父**：父会话存在、属于该容器属主、`parent_run_id` 是该会话下且同属主的 run——再加一条：父 run 的队列行**当前持有效
   租约**（`claim_token` 在且 `lease_until > now()`）。最后这半句就是那道 fence，挡住「自己租约已经没了、但代码还在执行」的
   孤儿 worker 继续派生出一堆没人能收敛的子。**这半句就是子会话 `INSERT` 自己的
   `WHERE EXISTS (SELECT 1 FROM run_queue …)` 谓词**，不是它前面另发的一条查询（同一语句、同一快照）。它保证的是
   **「那条语句的快照里父租约有效」**，不是「提交时仍有效」：reaper 仍可能在该快照与本事务提交之间提交撤销——那一路
   交给既有收敛（子 run 的 90s 租约到期后由 reaper 按 `max_attempts = 1` 判 failed）。
   本事务**不取任何显式行锁**（不 `FOR SHARE` / `FOR UPDATE`）：它会碰到 `chat_sessions`、`runs`、`run_queue` 三张表，而既有
   路径对这三张表的锁序互相矛盾（reaper `runs → run_queue → chat_sessions`；`stopSession` `chat_sessions → runs`；
   `finishRun` / `releaseRun` `runs → run_queue`）——显式持锁必然与其中一方成环（`provisioner.js` 那条「锁序」结论）。
   两个外键仍会取父 `chat_sessions` / 父 `runs` 行的 `FOR KEY SHARE`，所以**别人会等本事务**（父 `runs FOR UPDATE` 或父会话
   `FOR UPDATE` 与它冲突）；但本事务从不锁父 `run_queue` 行，也不反向等它们持有的锁 ⇒ 不构成闭环（`UPDATE runs` /
   `allocSeq` 取的是 `FOR NO KEY UPDATE`，与 `FOR KEY SHARE` 兼容）。
2. **插子会话**：`id = stripSub(child_run_id)`、`kind='subagent'`、`parent_session_id`、`parent_run_id`、继承
   `user_id` / `project_id` / `cwd`、`title=''`、`origin` 保持默认。
3. **插子 run**：`status='running'`、`trigger_kind='subagent'`、`started_at=now()`、uuid 新生。
4. **插一条已 claimed 的队列行**：`status='claimed'`、`attempts=1`、`max_attempts=1`、`claim_token`、`claimed_at=now()`、
   `lease_until=now()+LEASE_SECONDS`、`owner_container_id` 与 `container_id` 都取调用方容器。

**幂等**按 `child_run_id` 判，而且它的保证来自身份模型而不是「先查再插」的竞态：子会话主键就是那个派生 uuid，重入必然撞
唯一约束，端点于是回读既有那一套原样返回——**包括同一个 `claim_token`**，因为重入另发一个 token 会把还在跑的那个写者的
租约从脚下抽走。`ON CONFLICT … DO NOTHING` + 回读，绝不做「插入或更新」。

**为什么 `max_attempts = 1`。** 子的认领是 portal 在建会话那一刻发的，不走正常 `claim` 循环，而且本站没有任何路径会把这
个子再当普通 run 跑一遍（子的输入活在引擎名册里，不是一条本站消息）。所以「回队列」等于把一个搁浅的子当成没有用户输入的
普通 run 塞回容器。令 `attempts = 1 = max_attempts`，租约过期就走既有 reaper 的耗尽分支收敛为
`runs.status='failed'` + `error.code='max_attempts_exceeded'`（`internal.js` reaper 的 A1 分支）——一个说真话的终态，
而不是一具僵尸 run。

**租约续期。** 子的租约与普通 run 一样是 90 秒，而子活过 90 秒是常态（子的默认时限 240 秒）。续期直接复用既有心跳：
agentd 把某个 worker 名下每个活着的子 run 连同它自己的 `claim_token` 追加进心跳体的 `runs[]`，而
`internal.js#heartbeat` 续期只认 `claim_token` + `lease_until > now()`。零新端点、心跳契约零新字段；子丢了租约就和其他
写者一样从 store 自己的错误通道拿回 `lease_lost`。

## 6. runner 接线

两条新 IPC 方法（`runner/lib/ipc.js`），都必须由 agentd 应答——**容器 token 只在 agentd 手里**：

| 方法 | 方向 | agentd 做什么 |
| --- | --- | --- |
| `subagent_run_request` | worker → agentd（请求/响应） | issue #1301（M1）：带 `task` 调 `POST /api/internal/subagent-sessions`，随后 agentd 为子 `spawnWorker` 一个**独立 worker 进程**——它自己的 pid / claim token / 心跳条目。取代旧的 `subagent_session_request`（那个只把子登记进父 worker 上下文） |
| `subagent_run_response` | agentd → worker（响应） | issue #1301（M1）：agentd 一看到子的终态 `RUN_FINISHED`（带子的 `text`/`usage`/`rounds`）就回，让父的 `runChild` 能 resolve。取代旧的 worker→agentd `subagent_run_finish`（子现在走*普通 run* 的终态路径收敛，因为它就是普通 run） |

**（已被 #1301 取代：不再有按请求的写者覆盖——子在自己的 worker 进程里跑、签自己的 `ctx.sessionId`/`ctx.runId`/`ctx.claimToken`，所以 agentd 的 store 路由又重新无条件读 ctx。）** 历史上，子的 store 是 `makeStore(childSessionId, { runId: childRunId, request })`，这个 `request` 给每一次 store 调用盖上子的写者
身份。agentd 的 store 路由因此需要一个**按请求**的写者覆盖（wire 字段名 `sessionId` / `runId` / `claimToken`；旧 worker
下行的 `sessionKey` 继续认，但它不是新代码用的名字），不能再无条件读
`ctx.sessionId` / `ctx.runId` / `ctx.claimToken`——不覆盖的话子的 `appendRound` 会被连拒两次：`assertSessionKey` 拿键去比
**父**的会话，而 `?run_id=` 带的是父 run，portal 回 `400 transcript_key_mismatch`。

子 run 的引擎配置与父保持身份自洽：`config.run.runId = childSessionId`（session 维度的 store 键，与普通 run 同一条规矩）、
`parentRunId = 父 run id`（名册里的父身份，不变）。

## 7. transcript 落在哪儿，以及 `transcriptPathFor` 现在是什么意思

**裁决：DB 是唯一真相；FDE 家目录那份文件保留为宿主维护的镜像。**

`runChild` 经 `makeStore(childSessionId, …)` 写——和普通 run 走的是同一条
`PUT /api/internal/transcript/:key/rounds/:round`，由子自己的租约做 fencing。宿主那层 store 仍然把每一轮追加到
`delegation/transcripts/<childRunId>.jsonl`，顺序是：**先 DB**（DB 写失败就是引擎自己的持久化失败语义，不变），
**再文件**，文件失败只留一行 `warn`——它永远没有资格让一个账本已经 durable 在 DB 里的 run 失败。

既然文件已经是派生数据，为什么还留着：

- 引擎的 `delegate tail` 动作读的是 `record.transcriptPath`，而且**当文件读**（`erix-agent`
  `src/tools/delegation/tail.js`），宿主只负责给路径。上游确实支持「不传 `transcriptPathFor`」，但它唯一的回答是
  `no_transcript_path`——那等于因为存储搬了家，就把一个在用的能力（父问「子现在在干什么」）删掉，而本单不改上游；
- `GET /api/sessions/:id/delegates/:childRunId` 读的也是这份文件，于是既有读侧**行为逐字不变**地继续可用，包括本单之前
  出生的子（它们的账本就是文件，没有任何东西会去改写它们）。
 - **上面这句只适用于 portal UI 的 `GET`**。自 #1304 T11a 起，delegate **工具自身**的 `list`/`status`/`result`/`tail`/`cancel` 读侧已从这份文件改走 DB（`POST /api/internal/subagent-control`，见 §16）。**自 #270101-01 起，portal UI 的 `GET` 也已改读 DB**（`chat_sessions` `kind='subagent'` 按 `parent_session_id` × `runs`，账本读 `transcript_rounds`）；名册文件此后只服务**引擎自身簿记**，连 `withLedgerMirror` 写侧也只是待后续另单撤除的镜像。

为什么不再指一条已经不存在的路径：这个字段不是装饰——引擎和 portal 都会真的去 open 它。指向一个永不到来的文件，报出来
是「这个子什么都没产出」，而那对一个轮次就在 DB 里的子来说是谎。要么字节真在那儿，要么这个字段不存在；**悬空路径是唯一
一个两头都错的形状**。所以 `transcriptPathFor` 签名不变、继续解析到一个真实存在的文件（那份镜像），而文档不再称那份文件
为账本。它是可丢弃的：删掉它只丢这个子的 `tail` 视图，别的一个都不丢。

## 8. 终态与记账

子的收敛走既有的终态路径——没有为它另造任何东西：

```
子 worker RUN_FINISHED → agentd 回 subagent_run_response 给父（立刻回、不等 U2）
                     → 子走普通 run 的终态路径收敛（它就是普通 run）：
                       finishRun：runs 终态行、释放 run_queue、写 usage_ledger 一条、
                         assistant 锚点消息（带 final_text）、合成 run_end 事件
```

于是 `usage` 记在**子 run** 上，`usage_ledger` 每个子一条（那条 INSERT 本来就是按 run、以 `run_id` 为键、按天分区）。
父的 `RUN_FINISHED.usage` 不再 merge：`mergeUsage(result.usage, delegation.takeChildUsage())` 退回 `result.usage`，
否则子的 token 会被数两遍——一次在它自己的台账行，一次裹在父的那条里。

收敛是**尽力而为**：终态那一次就是普通的 internal 请求。portal 不可达时，子 run 行留在 `running` 且租约到期，由 reaper
收敛成 `failed(max_attempts_exceeded)`（§5）。父 run 不会因为子的账没写成而失败——父手里已经有子的答案，把一个跑完了的
子折算成一次失败的父，是错误的耦合方向。

子的 `termination` 词汇仍是本站自己归一化后的集合（`lib/delegation.js#normalizeChildTermination`），逐字写进
`runs.termination`——与其他 run 同一个 `{reason, detail?}` 形状。

## 9. 读侧

- `GET /api/sessions` **默认不列 subagent 会话**。DTO 新增 `kind`；过滤面新增 `kind`（`main` / `subagent`，非法值 ⇒
  `400 validation_failed` 且 `details.field='kind'`，与既有过滤器同形状）。两种会话列表共用 `sessionListFilters`，
  游标式与页码式不可能漂开，`total` / `page_count` 数的也是同一个过滤集。
- `GET /api/sessions/:id` 对子会话**不需要任何特判**就能用：它就是一行会话，消息来自 transcript 投影，事件来自
  `run_events`。这正是本单的全部意义——子从此可被那套已经存在的机器读到（消费它的 UI 是下一单）。
- `GET /api/sessions/:id/delegates[/:childRunId]` **保留**（**#270101-01 更新：这两个 GET 已改读 DB**——子身份+`state` 来自 `chat_sessions`（`kind='subagent'`、`parent_session_id=本会话`）× `runs`，账本来自 `transcript_rounds`；`withLedgerMirror` 仍**写**镜像但端点不再**读**文件）。它们的响应
  新增 `sessionId`：子的会话 id，按 `parent_run_id` 从 `chat_sessions` 读（**每页一次查询**，不是每条一次）。`null` 的含义
  是「这个子出生在本单之前，它没有会话」——不是错误，也不是过滤条件：这些条目照旧出现。
- `kind='subagent'` 的行也不进侧栏的「自动化」分组（`origin` 保持 `human`）：子的判别式是 `kind`，`origin` 继续只回答它
  本来在回答的那个问题。

## 10. 本单不做

1. **前端 UI**：会话列表不改子、没有子详情页、名册面板不给跳转。在那之前，一个子 agent 会话只能靠直接给 id 到达。
2. **子的 `resume` / `steer`**：没有任何东西会从队列里领一个子 run（§5 保证搁浅的子是被判失败而不是回队列），而且子的输入
   是引擎的 task 文本，不是一条本站消息行。
3. **`background`**：上游挡住（`ErixWong/erix-agent#1221`），所以子仍然被父的工具调用等待。
4. **`delegate` 库的名册 / 租约语义**：状态集、reconcile、`interrupted`、并发额度——一概不动。名册仍是父 run 作用域、由库
   拥有的那份文件；`runs` 是本站对同一个子的另一份视图。崩溃窗口里两者可以不一致，而那份不一致是实情，不是要抹平的 bug。

## 11. 本单不许破的不变式（每条都有判据钉住）

| 不变式 | 判据 |
| --- | --- |
| 迁移 head 70、连续无空洞、基线未回写、`kind` / `parent_*` / 扩值域的 `trigger_kind` 齐备且带守卫 | `portal/test/migrations.test.js` |
| 建子端点是单事务、幂等（同一套三元组、同一个 token），拒绝异主父会话、跨会话父 run、以及租约已失效的父 | `portal/test/internal-subagent-sessions.test.js` |
| 子的租约经心跳续期，过期 token 续不上 | `portal/test/internal-subagent-sessions.test.js` |
| 会话列表两种形态都默认排除 `kind='subagent'`，`kind=subagent` 只列子，非法 `kind` 是 400 | `portal/test/sessions-list.test.js` |
| delegates 响应带 `sessionId`，legacy 子为 `null`，且不产生按条查询 | `portal/test/delegation.test.js` |
| 子 run 把 transcript 写进自己会话的键、用自己的 token，并镜像到文件；镜像失败不拖垮子 | `runner/test/delegation.test.js` |
| 父的 `RUN_FINISHED.usage` 就是父自己的 usage，子的不再并入 | `runner/test/delegation.test.js` |

## 12. 级联停止、归档守卫，以及一句真话（issue #1302，2026-12-26）

M1 让子成为真会话。这一改动把三句原本只关于「一行没人看的记录」的说法变成了用户看得见的缺陷，因此在此收口。

**12.1 停父就停子——且在同一个事务里。** `portal/src/sessions.js#stopSession` 过去按 `session_id = 该会话` 取活跃 run，而子 run 长在**子会话**上（父 run 往往早已结束：父空闲、子还在跑），那条谓词根本捞不到子。现在同一事务内沿 `chat_sessions.parent_session_id` 递归（只认 `status='active'`）取出子会话，对每个子跑同一套两步逻辑：

- **有活租约**（`run_queue.status='claimed' AND lease_until > now()`，与父那一侧 #277-A2 守卫**同一句话**）⇒ `cancelling`。活着的 worker 经 U2 报终态；若容器紧接着就死，reaper 分支 ① 会收，所以这不是死路。
- **没有活租约**（agentd 离线：容器死 / 断链）⇒ 就地终态：`finished` + `termination.reason='aborted'`，`detail` 按先态分两种真话——`cancelled_before_start`（从未开始）/ `cancelled_no_live_worker`（已开始、执行体已死）。队列行转 `cancelled` 并清租约字段，从未开始的那条输入打 `cancelled_at`（#346），并在**子会话自己的 seq 轴**上合成 `run_end`。
- 已经在 `cancelling` ⇒ 一个字都不写，但**要报出来**（幂等重放；否则第二次停止会在子仍待收敛时回 409 `no_active_run`）。

「交给 reaper」是另一种被允许的选择；选 portal 是因为判据就在它手里、用户刚刚按了停止，而且 reaper 只会把它收成 `failed`，而不是「用户停止导致的 aborted」。响应保持原契约（`run` 仍是本会话那一条，父自己没有可停的 run 时为 `null`），additive 新增 `cascaded: [{id, session_id, status}]`；SSE **按会话**推（只推父会话会让打开着的子页面永远转圈）。`handleStopSession` 对每一个被停的 run 都推 `stop_request`，并对本次终态化的每个 run 投一次输入队列。

**12.2 父有活跃子时归档答 409 `child_run_in_progress`**（`retryable:false`，`details.active_children`），而不是级联归档：归档不 abort 任何东西——子的 worker 继续烧 token，并把终态写进一个界面上已经看不见的会话。先停，再归档。

**12.3 子的终态要说清「这次是怎么死的」。** 子的 `max_attempts` 恒为 1，所以「attempts exhausted」对它是误导。reaper 保留 `error.code='max_attempts_exceeded'`（对外契约，§6.4），但对 `trigger_kind='subagent'` 的 run，message 点名真实死因，并 additive 挂 `error.last_reason='lease_expired'`（写法照 #288/#292）；`run_end.payload.last_reason` 自 #292 起就在，保持不动。`compensateAbandonedChildRun` 过去只把行改成 `failed` 而不写任何终态事件——M1 之后那就是「子页面永远转圈」，现在它在补偿事务内合成 `run_end`，`last_reason='parent_run_not_active'`；若那一行已被别人收掉则什么都不写。父一字未动：两条 SQL 与载荷逐字节相同。

**12.4 被中断的 `delegate` 结果要提醒模型去看工作区。** resume 时那条 interrupted 的 tool_result 由引擎自己合成（`erix-agent` `src/loop/orchestrator.js`，正文硬编码在上游），而子在另一个 worker 进程里跑过，可能已经改了半个仓库。宿主这一侧的杠杆是 `runner/lib/delegation.js#INTERRUPTED_CHILD_HINT`：同一个常量注入两个模型可见面——`delegate` 的工具描述（resume 会重新下发）与子被归一成 `aborted` / `timeout` 时的 `text`。

| 行为 | 测试 |
| --- | --- |
| 父空闲 + 子 running 且租约过期 ⇒ 停父把子收敛成终态、在它自己的会话上合成 `run_end`、并推给那个会话 | `portal/test/session-stop-cascade.test.js` |
| 有活租约 ⇒ 子进 `cancelling`，不抢 worker 的 `run_end`；已 `cancelling` 的子重放时只报不写、不消费 seq | `portal/test/session-stop-cascade.test.js` |
| 停止端点对子会话 id 可用（写闸不挡控制面）；已归档的子不被级联越界 | `portal/test/session-stop-cascade.test.js` |
| 有活跃子时归档 ⇒ 409 `child_run_in_progress`；本会话自己的活跃 run 仍报 `run_in_progress` | `portal/test/session-stop-cascade.test.js` |
| reaper：子带 `last_reason` 与真实文案，`error.code` 不变；父逐字节不变 | `portal/test/internal-subagent-reaper-last-reason.test.js` |
| 补偿在补偿事务内写 `run_end`；没改到行时一条都不写 | `portal/test/internal-subagent-sessions.test.js` |
| 中断提示出现在工具描述与 aborted/timeout 子结局里，`failed` 不带；追加幂等 | `runner/test/delegation.test.js` |

## 13. 脱离式后台子：父退出后子仍跑完（issue #1303 / T9，erix-agent 0.40.1）

`delegate` 的 `background:true` 之前被站内拒绝（#1299，投递链路未接通）。0.40.1 给了「脱离式后台子」四个宿主端口，本站接通：

- **detached ack（立即回，不等终态）**：后台子 fork 成功后 agentd **立刻**回一条 `subagent_run_response`（`ok:true`，`result` 带 `state:"running"`/`background:true`/`detached:true`），父 worker 的这条 IPC 请求随即 resolve、可提前退出。ack **不**置 `childResultSent`（那是终态去重旗）——子的终态之后仍要能落。
- **跨进程终态上报**：子跑完后，由**看得见父 `delegationDir` 的那个进程**（agentd）调 `recordChildTerminal({ rosterDir, leaseDir, maxConcurrent, runId, outcome })` 写父名册终态并归还租约槽（roster 分片 `<parentRunId>`、leases 与 worker 侧同布局）。`maxConcurrent` 由 `subagent_run_request` 从父侧带下来（`release` 只扫 `[0,maxConcurrent)` 的槽，必须与 `acquire` 同值，否则漏还）。`outcome` 忠实镜像父侧 `runChild` 会给库的那份：真被停（用户/级联）的子走 `{ok:true, termination:'aborted'}`；timeout 与真失败走 `{ok:false, error}` ⇒ 名册 `failed`（引擎 reason 枚举无 `timeout`，`aborted` 只留给用户/级联停止）；记录不在 ⇒ `not_found`，不凭空造记。幂等：多路径（`onWorkerFinished` / deadline / 崩溃退出）并发收敛也只写一次、只还一次槽。
- **isRunAlive（同步谓词）**：库在 reconcile/capacity 里**同步**调用它（不 `await`），而 worker↔agentd 只有异步 IPC ⇒ worker 侧用**本进程已派发且未见终态的后台子集合**自答（`runChild` 派发时同步入集、**明确拒绝**时出集并标已知死）。**issue #1369 改三态**：本进程派发生过⇒`true`（即使租约超龄）、确知死（明确拒绝已清理 / 已报终态）⇒`false`、其余（如别的父的活子）仅当盘上租约 `acquiredAt` 超过 `UNKNOWN_LEASE_MAX_AGE_MS = 300_000` ms（#1373；子最大 deadline 240s + 60s 余量）时⇒`false`（可回收），否则⇒`undefined`（fail-safe 保留）——上游 `capacity.js` 只把 `=== false` 当 `run-dead`，故未超龄未知不回收（旧布尔对别的父的活子答 `false` 会误回收其活租约）。**不探任何 pid**，尤其不探已退出的父进程。
- **cancelChild（跨进程取消）**：脱离式后台子不在父的 `owned` 表里，`cancel` 经新增的 `subagent_cancel_request`/`subagent_cancel_response` IPC 转交 agentd；agentd 在 `state.runs` 找到在跑的子就 `abortRun(child,'child_cancel')` 后回 `{ok:true,aborted:true}`，找不到回 `{ok:false,reason:'not_found'}`（父侧 `cancelChild` 抛错 ⇒ 库归一成 `cancel_failed`，不谎称取消成功）。
- **不被父退出级联杀**：`cascadeAbortForegroundChildren` **跳过** `detachedBackground` 的子——父自然退出或被 stop 都不动它；取消只能由父显式发起。#261227-08（见 §15）之后模型面只产生 detached 子，这条级联已成了「本站不再造那个形状」的兵；而**用户主动停止**走的是另一条路（`stop_run_ids`，见 §15）去停 detached 子，不经这里。

**二轮收紧（评审 #1322）**：
- **终态通知只在成功后发**：`subagent_child_terminal`（agentd→worker，令 worker 从 `detachedLive` 删除）由 `reportDetachedChildTerminal` **仅在 `recordChildTerminal` 成功（`ok:true`，含 `alreadyTerminal`）后**发；`ok:false`（如 `not_found`）与抛错一样纳入有限退避重试（`setTimeout` 非阻塞），耗尽后转**慢速持续重试**（见下条）；**只有最终写成功才发通知**，未成功前不发（`isRunAlive` 保持 true，交 reaper/reconcile 兜底），避免名册未落盘就误置 `isRunAlive=false` 让 reconcile 把在跑记录判 `interrupted`。
- **关停不写 detached 终态**：`agent_shutdown` 路径对 detached 子**不写名册、不发终态通知、不排重试**（容器是牲口，兜底 = 父 run 被 re-claim 后新 worker 的 reconcile 判 `interrupted`；portal reaper 只收敛 DB run 行，不碰容器本地名册）；重试 timer 登记进 `state.detachedRetryTimers`，关停时 `clearDetachedRetryTimers` 统一取消，防 `process.exit` 前抢跑写终态/还槽。
- **启动播种存活集**：父 worker（崩溃重排后）启动时，agentd 在 `RUN_START` 之前用 `subagent_live_children` 下发该 `parentRunId` 下**仍在跑或待报终态的 detached 子**列表；worker 在 message handler 里同步 `detachedLive.add`（早到先缓存、`delegation` 就绪即 flush），确保新 worker 首个 reconcile 前就在集里。播种集 = 在跑的子 ∪ **待报终态的子**（评审 #1322 三轮 P1-1）：终态写失败/重试耗尽时子登记进 `state.detachedPendingTerminal`，即使已从 `state.runs` 移除也会被重排播种（名册仍 `running`，不能被误判 `interrupted`），直到写成功或关停。
- **待报终态收敛（慢重试 + 硬上限）**（评审 #1322 四轮 P1-2 / 五轮 P1-1）：终态写失败先进有限快重试；**快重试耗尽后进慢速持续重试**（默认每 30s、上限 20 次，合理退避），**写成功即从 `detachedPendingTerminal` 删表并发终态通知**；慢重试 timer 同样登记进 `state.detachedRetryTimers`，关停 `clearDetachedRetryTimers` 一并清 timer + 待报终态集。**慢重试到顶（默认 20 次）后从表里删条目**（记 error 日志，之后不再播种；兜底 = 父 run 被 re-claim 后 reconcile 判 `interrupted`——portal reaper 不碰本地名册，该子租约槽在父 worker 存活期内不会被回收）——避免条目永久滞留被后续父 worker 重复播种。表另有**硬上限**（默认 1000）：满时淘汰最旧（Map 插入序）并只在淘汰时告警一条，防无界增长、不再“每条新增都刷告警”；re-claim 后 reconcile 为兜底（本地槽位回收受限）。
- **终止码同源**：`onWorkerFinished`、`onWorkerExit`、`cleanupRun` 的回父/名册/portal 共用 `hostAuthoritativeChildReason`/`subagentExitCode`/`rosterTerminationForCode` 三张同源表。评审 #1322 五轮 P1：引擎 `termination.reason` 全集是**十值**（`end_turn/no_tool/stall/max_rounds_cap/judge_done/continuation_exhausted/final_guard_unverified/aborted/failed/persistence_failed`），**无 `timeout`**；且前端把 `aborted` 语义定为“用户主动停止”（中性分隔条），把 timeout 归 `aborted` 会误显为用户停止（实时还有 error 红行、刷新后只剩中性 aborted）。⇒ `rosterTerminationForCode` 把 timeout 家族（`child_timeout`/`ipc_timeout`）**归一为引擎合法值 `failed`**，portal `termination.reason` 与 detached roster **逐字同值 `failed`**；**事实保留**在 `error.code`（`timeout`）与 `ctx.dropReason`（`child_timeout`）。`aborted` 只给真用户/级联停止（`child_cancel`/`stop*`/`revoked`/`parent_run_not_active` 等）⇒ `state=finished` 无 error；timeout/纯崩溃 ⇒ `state=failed`（timeout 带 `error.code=timeout`）；`lease_lost`⇒`lease_lost`（写必 409，上层跳过 U2）。旧路曾把 timeout 写成非法的 `timeout`（三轮）、又误归 `aborted`（四轮），五轮改归合法且不误显为用户停止的 `failed`。

M2 的后台完成**唤醒**由 portal outbox 负责（#1303 T10）；T9 只保证名册/租约正确、终态不谎报。

**跨 PR 契约（T10）**：agentd → portal 的 `POST /api/internal/subagent-sessions` 请求体对后台子透传 `background:true`；portal 把它存到子 run 上，outbox **只对后台子**写终态通知。#261227-08（见 §15）之后 runner 对**每一个子**都带 `background:true`，所以每个子的终态都具备被通知的资格；那个接口上 `background:false` 现在只有手搓请求才能造出来。

| 行为 | 测试 |
| --- | --- |
| `background:true` ⇒ 立刻返回 detached ack、`submitRunRequest` 带 `background`、名册停在 `running` | `runner/test/delegation.test.js` `T9-DETACHED` |
| `isRunAlive` 三态（#1369）+ 超龄未知兜底（#1373）：后台派发后 true（即使超龄）、**明确拒绝**后 false、未超龄未知（如别的父的活子）`undefined`（fail-safe 保留，不被本地容量 sweep 回收）、未知且盘上租约 `acquiredAt` 超过 `UNKNOWN_LEASE_MAX_AGE_MS = 300_000` ms 时 false（可回收）；**不确定** IPC（`ipc_closed`）保持 true | `runner/test/delegation.test.js` `T9-ISALIVE`、`runner/test/delegation-admission.test.js`（`#1369-M2.4` sweep、`#1373` 用例） |
| 非 owned 的 `cancel` 转交 `cancelChild`；成功展开、拒绝 ⇒ `cancel_failed`、未接线 ⇒ `not_owned` | `runner/test/delegation.test.js` `T9-CANCEL` |
| detached ack 立即回且**不**置 `childResultSent` | `runner/test/agentd-subagent-lifecycle.test.js` `T9-ACK` |
| `replyToParent`(detached) ⇒ `recordChildTerminal` 写名册终态 + 还槽、不再发 IPC；`aborted` 不谎报 `failed`；无记录 ⇒ `not_found` | 同上 `T9-RECORD-OK` / `T9-RECORD-ABORT` / `T9-RECORD-NOTFOUND` |
| `subagentCancelRequest`：在跑 ⇒ `abortRun` + `{ok:true,aborted:true}`；不在 ⇒ `not_found` | 同上 `T9-CANCEL-FOUND` / `T9-CANCEL-NOTFOUND` |
| detached 后台子不随父 `onWorkerExit` 级联停（父退出后子仍跑） | 同上 `T9-CASCADE` |
| 终态通知只在成功后发（重试成功才通知）；`not_found` 纳入重试、耗尽不通知 | `runner/test/agentd-subagent-lifecycle.test.js` `T9-RETRY-THEN-NOTIFY` / `T9-RECORD-NOTFOUND` |
| 关停（`agent_shutdown`）对 detached 子不写名册/不发通知/清重试 timer | 同上 `T9-SHUTDOWN-DETACHED` / `T9-SHUTDOWN-DETACHED-RETRY` |
| 启动播种：agentd `RUN_START` 前发 `subagent_live_children`；worker handler 同步播种 | 同上 `T9-SEED-AGENTD` / `T9-SEED-HANDLER`、`runner/test/delegation.test.js` `T9-SEED-DELEGATION` |
| 终止码同源：`parent_run_not_active` 在 `onWorkerExit` 也归 `aborted` | 同上 `T9-CONSIST-PARENTGONE-EXIT` / `T9-EXITCODE-UNIT` |
| 名册写失败/耗尽排重试期间，子进 `detachedPendingTerminal`；重排父 worker 播种包含它、重试成功才出表 | 同上 `T9-PENDING-RESEED` / `T9-PENDING-EXHAUST-KEPT` |
| 快重试耗尽后进慢速持续重试（每 30s、上限），成功即删表+通知；到顶删条目不再播种；硬上限满时淘汰最旧；timer 入 `detachedRetryTimers`、关停清空（用生产默认调度器验） | 同上 `T9-PENDING-SLOW-RETRY` / `T9-PENDING-SLOW-CAP` / `T9-PENDING-SLOW-SHUTDOWN` / `T9-PENDING-HARD-CAP-EVICT` |
| 强杀 timeout ⇒ portal `termination.reason` 与 roster 同归引擎合法值 `failed`（不误显为用户停止；事实留 `error.code=timeout`） | 同上 `T9-CONSIST-TIMEOUT-EXIT` / `T9-ROSTERTERM-UNIT` / `L3` |
| `replyToParent`(detached) 真实通知时序：首次写失败后零通知、重试成功后恰一条 `SUBAGENT_CHILD_TERMINAL`；真实 `startRun` 播种消费 | 同上 `T9-RETRY-VIA-REPLYTO-IPC`；`runner/test/delegation.test.js` `T9-SEED-STARTRUN-CONSUME`（真运行时） |
| `replyToParent`(detached) 集成：首次写失败不发通知、重试成功才发；`shutdown()` 真清重试 timer+待报终态集 | 同上 `T9-RETRY-VIA-REPLYTO` / `T9-SHUTDOWN-CLEARS` |

### 13.1 后台派发的同步受理屏障（issue #1369）

detached ack 只代表“已 fork”，**不代表“agentd 已受理”**。#1369 之前，无论 agentd 最终是否拒绝，上游 `executeTool` 都先回假 `ok:true`，于是 `child_capacity_full` / `invalid_cwd` / portal 4xx / `fork_failed` 的拒绝照样向模型报“已派发”——一个**幽灵 runId**，无 DB 行、无完成通知。宿主 `execute` 现在会等原始派发 IPC 的落定（`runner/lib/delegation.js`，见 `runner-integration` §18.9），把它转成模型真正看到的东西：

- **模型可见的受理**：明确拒绝返 `{ok:false, runId, reason:<code>, error, retryable}`（如 `child_capacity_full`）并清本地名册/租约——绝不假 `ok:true`。
- **不确定是诚实而非致命**：屏障超时或 `ipc_timeout`/`aborted`/`ipc_closed` 返 `reason:'dispatch_unconfirmed'`，保留租约/名册，并告诉模型用 `delegate status <runId>` 确认而不是盲目重派。
- **成功路径无幽灵 id**：精确 ack `{state:'running',background:true,detached:true,childRunId}` 原样返上游 `{ok:true,…}`；后台语义（父可立即结束、经 outbox 通知）不变。
- **两个 id 空间、一套契约**（PR #1371 BLOCKER）：一个子有**引擎 id** `sub-<uuid>`（`createDelegateTool` 的 `acquire` id = 宿主 `runId`；存为 `childCtx.childKey`）与 **DB run id**（`ticket.run.id`），二者永不相等。ack 的 `childRunId` 与一切面向父的信号（`SUBAGENT_CHILD_TERMINAL` / `SUBAGENT_LIVE_CHILDREN`、`recordChildTerminal` 的名册/租约键、待报终态的键、`subagentCancelRequest` 的查找）都用**引擎 `childKey`**；portal DB 操作保留 DB run id。屏障的“ack 匹配”判据是 `childRunId === runId`，其中 **`runId` 是引擎 id**——所以 agentd 必须回 `childKey`、而不是 DB uuid（回 DB uuid 会使每次派发都退化成 `dispatch_unconfirmed`；`#1369-REVIEW ①②③` 用 `childKey ≠ runId` 钉住）。详见 `runner-integration` §18.9 第 6 点。
- **取消竞争 / 容量**：mark-running `PUT` 回 `cancelling` 不 spawn（§18.9 M2.2），导致提前 `child_capacity_full` 的预留/计数双算窗口已关闭（§18.9 M2.3）。

## 14. 后台子做完了，怎么告诉父（issue #1303，T10）

后台子的结果以前只落在父的 `delegate` 工具结果里。而父的 run 往往早就结束了（脱离式子本就如此）⇒ 没人读过它。
支点是 outbox：`subagent_run_notifications`（迁移 `0073`），它唯一的职责是活过「子已进终态」与「父正空闲」之间那段窗口。

**14.1 写侧：七个调用点（internal.js 六处 + sessions.js 一处），一个入口。** `portal/src/subagent-notify.js` 是那张表在 JS 侧的唯一出入口，
`recordSubagentTerminalNotification(client, runId)` **在写终态的同一事务里**被调，覆盖子能死掉的每一个位置：
`finishRun`、`releaseRun` 两支、`reapExpiredRuns` 两支、`compensateAbandonedChildRun`（这**六处都在
`portal/src/internal.js`**），加上 `portal/src/sessions.js` 里的 `stopSession` 级联——**调用点是七处，不是六处**。
判据（`trigger_kind='subagent'`、状态 `('finished','failed')`、以及「调用方给的父必须与子会话行上的父一致」）
只有一条 SQL 里有，任何一个调用点自己另造一套的可能性被消掉。幂等就是主键：`ON CONFLICT (child_run_id) DO NOTHING`
——reaper 与迟到的 U2 撞车是常态，第二条落不下去正是正确答案。状态集里**故意没有** `aborted`：它是展示态
（`finished` + `termination.reason`），不是 `runs.status` 的一个值。

**14.2 投递：一个投递器，闸门有序。** `deliverPendingNotifications` 把一个父的**全部** pending 行合成**一个**
synthetic run（`trigger_kind='synthetic'`、`synthetic=true`）：一条通知起一个 run 会把父的空闲窗口用来排队而不是回答用户。
闸门顺序，每道都回一个具名 `blocked` 原因（投不出去时「为什么」本身就是交付物的一部分）：会话不存在 / 非 `active`
⇒ 父有活跃 run ⇒ 存在**当前可投递**的用户输入 ⇒ 容器没了 ⇒ CAS 抢空 ⇒ `postMessage` 被拒。
「有用户输入」这条不是「队列非空」：父 run 失败后 `follow_up` 会**永远** pending，一条永远投不出去的行不该把通知永久挡死
——那把尺从 `queued-inputs.js` 引进（`NORMAL_END_REASONS`），不复制一份。认领与建 run 之间隔一次提交
（`postMessage` 自开事务并锁 `chat_sessions`），所以撞 `409 run_in_progress` 时整批退回 `pending`，撞 `404` 则钉成
`discarded`（别每轮再来撞）；永久拒还包括下面那道闸给的 `409 session_notify_blocked`。投递永不抛：投递失败不得
把终态响应变成 5xx（与 `drainQueueAfterRun` 同一个理由）。两处形状是承重的：
* **每次投递最多 `SUBAGENT_NOTIFY_BATCH_MAX`（20）条，按 `created_at` 最旧优先。** 没有上限，一个积压的父会一次
  算出无界的 prompt（并撞上消息长度闸）；剩下的下一拍再走，所以批次必须有序。
* **投递批次落库，而不是每次重装**（`delivery_batch_id` / `delivery_key` / `delivery_prompt` / `delivery_nonce`）。
  幂等键由本批成员派生，而台账的回放条件是「同键**且**同体」⇒ 只把 nonce 落库（二轮的那个修法）不够：A 的
  `postMessage` 已提交、进程死在写 `delivered` 之前，此时子 B 又落一条 pending，重试的键就从 key(A) 变成
  key(A,B)——回放失效 ⇒ A 被通知第二遍；而 `title` 是 `chat_sessions` 上可改的列，同键下重读它就把正文改成了
  另一份（`idempotency_key_reuse`）。所以首次认领前用**一条语句定批**：批次 id、成员（带上这个 id 的行）、幂等键、
  组装好的 prompt 一起写死；重试只认库里那一份，不再重读任何可变的源；这之后新落进来的行另起下一批。认领之后只翻
  `status`，`delivered` / `discarded` 会清空批次列。

**14.3 子的输出是不可信数据。** 每一份报告是一个自成一体的块 `BEGIN → 事实行 → 正文 → END`，边界带着本次投递的
nonce 与块序号。事实行（`child_session` / `child_run` / `title` / `outcome`）**故意在边界之内**：`title` 是模型
起的会话名、可以含换行，`outcome.reason` / `error_code` 来自子自己写的 `termination` / `error`——把它们放在边界
之外，标题里一个换行就能凭空造出一行「平台口气」的话。这些值先被压成一行（`sanitizeInline`：控制字符含零宽、
折叠空白、限长），再与正文一样过 `escapeUntrusted`，于是 `UNTRUSTED SUBAGENT REPORT` 这个字符串在每个块里恰好
出现两次、别处一次都没有。这条事实行上的 `child_run` 值是**模型面**的 `sub-<childSessionId>`（与 `delegate list`
的 `runId` 同字面值，见 §17），**不是** `runs.id`——因为模型会把它直接喂回 `delegate status/tail/cancel`，而后者
对一个 `runs.id` 会答 `invalid_input`。正文在投递时现读
（`session-text.fetchRunAssistantText`），逐条按 `SUBAGENT_NOTIFY_TEXT_MAX_CHARS` 截断且把截掉的字符数写进正文；
所有截断都走 `cutUnits`：切在代理对中间时退一格（孤立高代理项会被省略号盖住、进而弄坏 JSON），事实行也用同一个
函数而不是各写一份 `slice`。
整份 prompt 再由 `NOTIFY_PROMPT_MAX_CHARS` 兜总长——待在 `MAX_MESSAGE_CONTENT_LENGTH` 之下是**承重**的：
超了是 `400`，而 `400` **不在**永久拒名单里 ⇒ 这一批退回 `pending` 且库里正文不变 ⇒ 每一拍都算出同样超长的
prompt，永远投不出去。所以这条上限是按**拼完实测**来保证的：上面那个每条额度只是起点，拼好后（含事实行、边界
标记与 `escapeUntrusted` 的去势膨胀）若还超限，就缩额度重拼——先按比例缩正文，因为整份一刀切会把末尾几条的
`END` 边界削掉；整份 `cutUnits` 硬截只作病态情形（光边界就超限）的兜底。

**14.4 触发点。** 每处 `drainQueueAfterRun` **之后**（用户输入优先级高于通知，真正的优先级由调用顺序保证），
以及 reaper 环里的周期扫——事件触发盖不住的两种形状：`compensateAbandonedChildRun` 收掉子时父的终态早已发生，
以及整批被退回 `pending` 的那些。周期扫的候选查询按每个父**最旧**的待投行排序（`ORDER BY MIN(created_at)`；
部分索引 `subagent_run_notifications_open_created_idx` 只把扫描范围锁在开放态里，并不交出这个序——带
`GROUP BY parent_session_id` 时 `MIN(created_at)` 是「先聚合再排序」，所以那条索引服务的是谓词而不是排序），
并跳过「此刻容器接不了 run」的会话：`LIMIT 20` 而没有排序时，
投不出去的那些会话可以每一拍都占满候选集，把别人饿死。容器口径**故意**用投递闸那一条（`status = 'running' AND
EXISTS` 一条活的 `api_tokens` 容器令牌——`kind='container'`、`revoked_at IS NULL`），不用队列那条用户面的宽口径（`status <> 'removed' AND revoked_at IS NULL`）：
还在启动中的容器之后会领走用户亲手发的消息，但对通知来说它意味着「这一拍投不出去」，就不该占 `LIMIT` 的名额。
两处拼的是同一个谓词（`containerReadySql`），不会再各写一份漂开——漂开正是本轮报上来的形状。

**14.5 「停了」就是「别再告诉我」。** `stopSession`（父**加上**被级联的子）、`archiveSession`、下线，
都在同一事务里把未送出的行置 `discarded`。理由与 coach 的 `user_stop` 同一句话：只有用户面动作算「你按了停止」，
所以子自己写出的 `aborted` 不指向用户意图。`delivering` 也在范围内是刻意的——那一行还没变成 run。
**解挡**那一侧是一个集合而不是一个值：`USER_INITIATED_TRIGGER_KINDS` = `user_send` 加上队列投出来的两种
（`queued_steer`、`queued_follow_up`）。用户在父还 `cancelling` 时说的话只能进队列，之后以 `queued_*` 的身份
投出来——只认 `user_send` 就等于让一次陈年的「停止」永久挡住这个会话之后的每一条通知。`synthetic` 与教练催办
**故意**不解挡：否则平台自己起个 run 就把「用户按了停止」抹掉了。

**14.6 后台链长天生为一跳。** `POST /api/internal/subagent-sessions` 拒绝 `trigger_kind='synthetic'` 的父 run，
报 `409 subagent_notify_run_no_children`（`details.retryable:false`）——通知 run 不得再派子，所以通知不会生出通知。
`createSubagentSession` 一侧同时给教练补了忙信号：两份候选 SQL 都带 `has_active_child_run`，
`shouldTick` 把活跃子算作忙（后台子还在跑时催一把只会得到重复劳动）。

| 行为 | 测试 |
| --- | --- |
| 闸门（父忙 / 用户输入优先 / 容器不在 / 抢空）、成功路径带 `trigger_kind='synthetic'`、409→`pending`、404→`discarded`、任何意外都不抛 | `portal/test/subagent-notify.test.js` |
| 一批一个 prompt、不可信数据标记、逐条截断带字符数、总长低于 `MAX_MESSAGE_CONTENT_LENGTH`、截断按码点 | `portal/test/subagent-notify.test.js` |
| 七个调用点（internal.js 六处 + sessions.js 级联一处）在事务内调入口；三处投递跟随 `drainQueueAfterRun`；reaper 周期扫积压 | `portal/test/subagent-notify.test.js` |
| 停父 / 归档 / 下线在 `COMMIT` 前置 discarded | `portal/test/subagent-notify.test.js`、`portal/test/session-stop-cascade.test.js`、`portal/test/coach-side-effects.test.js` |
| 活跃子 run 挡住教练催办；两份候选 SQL 都带该列 | `portal/test/coach-logic.test.js`、`portal/test/coach-loop.test.js` |

## 15. 子只有后台这一种（issue #261227-08）

拍板：**前台子没有意义**。父 worker 为了拿一段日后还能重取的正文，必须坐着等子的终态，全程占着一个 worker 槽位。
所以 `delegate` 现在**只**产生后台子：

- **模型面不再有 `background` 参数。** `createStationDelegation` **克隆**引擎定义后删掉
  `inputSchema.properties.background`——绝不改引擎那份共享的 `DELEGATE_DEFINITION`（连 `properties` 也是新份），
  并把引擎那句 `run (optionally in background)` 改写成 `run (in background; returns a child runId immediately)`，
  **再**追写 `withInterruptedChildHint`。两个句式都是 `runner/lib/delegation.js` 里的导出常量，判据能钉住
  「替换源串仍是引擎原句」（引擎改文案时测试先红）。描述与实现必须同源：描述说「可以前台」而实现强制后台，
  就是在教模型犯错。
- **`execute` 对 `action:'run'` 强制 `background:true`**——模型即使显式传 `background:false` 或漏传也一样。
  实现是 `{ ...input, background: true }` 而**不是**在调用方对象上赋值（引擎重试可能重用同一个 input，原地改会让
  「模型到底要了什么」不可回溯）。其余 action 原样透传，`model` 的拒绍照旧。
- **模型拿到的是 detached 句柄** `{ok:true, runId, state:"running", background:true, detached:true}`；结果事后靠
  `delegate result` / `status` / `tail` 或 M2 通知（§14）取。
- **T9 的 detached 语义一字未改**：名册/租约的终态仍由 agentd `recordChildTerminal` 写，`isRunAlive` / `cancelChild`
  照旧，`cascadeAbortForegroundChildren` 仍跳过 detached 子（当兵留着，即兜底）。
- **用户停止仍能停掉后台子**——而这现在是唯一的停子路径。父退出故意不碰它；停止会：`stopSession` 级联把子 run 置
  `cancelling` 并写 `cancel_requested_at`（`portal/src/sessions.js`）→ 下一次心跳把该 runId 放进 `stop_run_ids`
  （`portal/src/internal.js`：`status='cancelling'` + `cancel_requested_at IS NOT NULL` + 该 run 在上报列表里）
  → agentd `applyHeartbeatStopRunIds` 调 `abortRun(childCtx,'stop_heartbeat')`。
- **每父 run 的累计子数上限已撤销**（英文侧 §5 第 4 条：原 `SUBAGENT_MAX_CHILDREN_PER_PARENT_RUN = 32` 与那条
  「先数再插」的 COUNT 一并删，portal 不再因累计数发 409 `child_capacity_full`）；**并发闸仍在 agentd**
  （`ERIX_AGENTD_CHILD_CAPACITY`），按父 run 的 advisory lock 保留（串行同一父的并发派子）。

| 行为 | 判据 |
| --- | --- |
| 模型面定义里无 `background` 属性；描述只讲后台；其余属性与 `required` 不受影响 | `runner/test/delegation.test.js`（`#1302 T7.2` 那条描述用例） |
| `execute` 强制 `background:true`：`background:false` 与漏传都拿 detached ack；`model` 仍被拒 | 同上 `R9` |
| 不 mutate 调用方 `input`；引擎 `DELEGATE_DEFINITION`（schema 与描述）不被污染 | 同上 `#261227-08 强制后台的三个边界` |
| 名册行派发后停在 `running`——终态行是 agentd `recordChildTerminal` 的活 | 同上 `R8` / `T9-DETACHED` |
| 心跳 `stop_run_ids` 能 abort 一个 detached 子 ctx（原因 `stop_heartbeat`）；心跳循环真的调了抽出的函数 | `runner/test/agentd-subagent-session.test.js` `C1-STOP` / `C1-STOP-WIRING` |
| 停父会把后台（detached）子 run 级联到 `cancelling` **并**写上 `cancel_requested_at` | `portal/test/session-stop-cascade.test.js` |
| 已有 40 个子仍不拦第 33 个：不发 COUNT、不发 `child_capacity_full` | `portal/test/internal-subagent-sessions.test.js` `N7` / `N9` |

## 16. delegate 控制面读 DB（issue #1304，T11a）

§7/§9 立的「文件镜像」自 #270101-01 起只管引擎自身簿记（portal UI 的 `GET /api/sessions/:id/delegates` 已改读 DB）；镜像写侧保留待后续另单撤除。
**delegate 工具自己的读侧**（`list` / `status` / `result` / `tail` / `cancel`）此前也读那份名册文件，于是继承了一整套
文件副作用的病：名册分片是父 run 作用域（跨 run 取不到上一 run 派的子）、租约靠 mtime 猜、`tail` 靠文件路径读盘。
上游 `erix-agent@0.40.1` 的 `createDelegateTool` **没有可注入的名册读口**（`rosterDir` 文件读死在库里），
所以不能从上游改起。本站的裁决：**引擎照旧写 roster / 租约文件**（它自己的 reconcile / 租约仍要），
但把 delegate 的**读侧真相改成 DB**。

配合 issue #1369 的受理屏障（§13.1 / §18.9），这与 DB 一致：明确拒绝返模型可见的 `ok:false`，**绝不留下幽灵 `running` 行**——portal ticket 未建前根本没有 DB 行，建了之后由 agentd `failChildRow*` 标终态。于是 `delegate status` 报的是真实状态，`dispatch_unconfirmed`（不确定）诚实报“去查 status”，而不是编一个 DB 看不到的成功。

链路：宿主在 `runner/lib/delegation.js` 的 `execute` 包装里拦截非 `run` 的 action（`run` 仍走上游 `executeTool` + 强制后台）
→ `subagent_control_request`（worker→agentd IPC）→ agentd 代父发 `POST /api/internal/subagent-control`（容器 token + 父 `X-Claim-Token`）
→ portal `controlSubagent` 读 DB → 结果原路 `{type:'subagent_control_response', req_id, ok, result|error}` 回给 worker。
**判据**：删掉名册文件，五个 action 照样回答正确（读侧不再依赖文件）。

- **作用域按父会话**（`chat_sessions.parent_session_id`），不按父 run——于是跨 run 也能看到本会话派的所有子（修了文件读侧的跨 run 盲点）。
- 子会话的 `parent_session_id` 与 `kind='subagent'` 在派生时（§4）已落库，这里只是读。
- `state` 是封闭 5 值映射（`queued/running/completed/aborted/failed`），不发明 `timeout`/`interrupted`（§13 终止码同源）。
- `cancel` 是五个动作里唯一的写：`UPDATE runs SET status='cancelling', cancel_requested_at=COALESCE(...,now()) WHERE id=$1 AND status IN (queued,running,cancelling)`——**不直接写 finished**，停止仍由 agentd 心跳收敛（§12）。
  因为停止靠心跳收敛，`cancel` 要到下一次心跳才生效（缺省约 15s）——立刻 `result` 仍会答 `still_running`。T9 的 `submitCancelRequest` / agentd `subagentCancelRequest` 这条旧路径在 delegate 工具上已不可达（只保留作未接线回落）。
- #1288 之前出生的子没有 `chat_sessions` 行（`kind='subagent'`），DB 控制面对它们答 `not_found`/空——已知的混合版本缺口（旧文件读侧还能看到）。
- `tail` 的 `rows` 是把子的账本（`transcript_rounds`）按与引擎**同一折叠口径**投影出来的，与 portal 侧账本共用折叠核。
- 业务级 `{ok:false, reason:'not_found'|'not_running'|'still_running'|'invalid_input'|'unknown_action'}` 都是答案不是错误，HTTP 仍 200（工具不抛异常）。

契约面见 `docs/api/portal.md` §9.12c / `docs/api/portal.zh.md` §9.12c（U15）。

| 判据 | 钉在哪 |
| --- | --- |
| `state` 全枚举：活跃按 `startedAt` 分 `queued`/`running`、`cancelling` 算活跃、`aborted` 不论 status、`finished`+站内正常收尾 ⇒ `completed`、其余 ⇒ `failed` | `portal/test/subagent-control.test.js` |
| `resultText` 截 4000（带 `resultTruncated:true`）、`errorMessage` 截 1000、活跃子不写 `resultText` | 同上 |
| list 作用域按 `parent_session_id=$1`、按 createdAt 升序、四个文件专属桶恒空 | 同上 |
| `tail` limit 缺省 8 / 上限 20 / 非有限夹 8、每行 text 截 300、投影切尾带 seq、无账本 ⇒ `no_transcript` 且不塞 `transcriptPath` | 同上 |
| `cancel` 只置 `cancelling`+`cancel_requested_at`、带活跃态守卫、绝不直写 finished、已终态/竞争 0 行 ⇒ `not_running` | 同上 |
| 父认领：`X-Claim-Token` 不符 / 租约过期 / 父行缺失 ⇒ 409 `lease_lost`；容器不符 ⇒ 409；用户不符 ⇒ 403 | 同上 + `portal/test/http-internal-subagent-control.test.js` |
| 路由面：只有 POST（GET 405）、无 token 401、非 uuid `parent_run_id` 400、未知 action 200 `{ok:false}` | `portal/test/http-internal-subagent-control.test.js` |
| SQL 里每个 `别名.列` 都指向 `docs/data/schema.sql` 真存在的列（正向 + 反向自证） | `portal/test/subagent-control.test.js` |
| 接了 `submitControlRequest` ⇒ 五个 action 走控制面且结果透传、`cancel` 不走取消口子、`run` 仍走上游强制后台、无口子回落上游、抛错归一 `control_failed`、`{ok:false,reason}` 原样透传、不 mutate input | `runner/test/delegation.test.js` `T11a*` |
| agentd `subagentControlRequest` POST `/subagent-control` 带 `parent_run_id`=父 runId + 父 claim_token、不给字段不写键、`action` 缺失 `invalid_message` 不发请求、portal 报错回 `ok:false`、`onWorkerMessage` 分发真消息驱动 | `runner/test/agentd-subagent-session.test.js` `C1`–`C4` |
| IPC 名与 worker 接线（`subagent_control_request`/`response`、`submitControlRequest` 落 `ipcRequest`） | `runner/test/ipc.test.js`、`runner/test/delegation.test.js` `T11a-WIRING` |

## 17. 运行中子 run 的快照注入（issue #1304，T12）

§13/§15 之后，子只有「脱离式后台」这一种。父 run 在**启动那一刻**，本会话可能已经有在跑的子 run，而父模型对此一无所知——它只能事后靠 `delegate list` 主动去问。T12 把「本会话在跑的子 run」这一事实，在**父 run 被认领的时刻**作为一条宿主合成账本行写进 `transcript_rounds`，让引擎 resume 时自然把它读进上下文。

**为什么写成宿主预写账本行，而不是任何「注入口」。** 引擎的 `runToolLoop` 公开 API 没有一个「不落库的临时宿主注入口」：`systemCatalog` 会进系统提示（被排除）；`config.input.initialMessages/initialUserMessage` 在 resume 时被丢弃；`capabilities.hooks.nextUserTurn` 每轮都问、且落 `:msg:` 行（要改站点事件豁免表）。写成宿主预写行 ⇒ **引擎/runner 零改动**（worker 的 `store.load` 自然读到），resume 从账本**原样读回** ⇒ 内容一致、不进系统提示、不拼进用户原文。先例是 `:input:` 行（`portal/src/transcript-store.js#appendUserInputTurn`）。

**写入时点与条件门。** 落点在 `portal/src/internal.js#tryClaim`（run 启动时刻）：`UPDATE runs … RETURNING` 顺带取回 `trigger_kind`，在拿到 run 行之后、组装 ticket 之前调 `maybeWriteSubagentSnapshot`。两道门：
- `attempts === 1`——重领不重写，保住「同一 run 的 resume 面恒定」这条不变式（重领时子集/时长可能已变，硬写会撞同 `dedupKey` 的异 payload）。
- `trigger_kind` 是**用户发起类**（`user_send` / `queued_steer` / `queued_follow_up`）——排除 `synthetic`（合成通知）与 `subagent`（子自身，不该再叠一层快照）。

整段是 **best-effort**：全程 `try/catch`，失败只 `log.warn`，**绝不阻断认领**（快照是锦上添花，不是认领的前置条件）。

**查询按 `parent_session_id`，不是 `parent_run_id`。** 父子关系在子会话的 `chat_sessions.parent_session_id`（迁移 0070），不在 `runs` 上。活跃子谓词与 `portal/src/coach-loop.js` 的 `has_active_child_run` 同族同值（状态集 `('queued','running','cancelling')`，测试里有一条跨文件源码锁防止两处漂）。

**run id 用模型面 `sub-<childSessionId>`**（与 `delegate list` 的 `runId` 同字面值，不是 `runs.id`），父拿到后可直接传给 `delegate status/tail/cancel`。

**记录形状与命名空间。** `dedupKey = roundKey = <sessionId>:host:subagent-snapshot:<runId>`——`:host:` 命名空间让引擎 `resume-manager` 认它为宿主行（非 `:engine:`/`:msg:`/`:round:` 的键 = 宿主）。record 与 `appendUserTurn` 产出**同构**：一条 `user` 消息、`content` 全是 text 块、无 `kind`/`seq`、`meta.source = 'subagent-snapshot'`。落库 `run_id=NULL / transcript_key=sessionId / folded=false / folded_payload=NULL`，`round` 复用现有 `MAX(round)`（引擎 resume 续点，不 +1；空账本 0）。写入走 `transcript-store.js#appendHostNoticeTurn`，复用既有幂等/冲突/体积闸，不新开 SQL。

**空列表不写。** 没有任何在跑的子 ⇒ 渲染出空串 ⇒ 跳过写入（零噪声）。渲染文本是**确定性**的（同输入同输出，无本机路径/坐标/时钟）：数量、每个子的 run id、已运行时长、明说「取自本次运行启动时刻、之后可能已变化」、指路「实时状态请调 `delegate list`」。

**UI 不可见。** 不写 `messages` 锚点行：`display-projection.js#syntheticInfo` 凭 `meta.source` 判 `synthetic`、`session-view.js#userTurnTexts` 过滤 `meta.synthetic` ⇒ 无锚点行 ⇒ 不进 DTO、不成用户气泡、不抢锚点、不进标题。

**实时状态归 `delegate list`。** 快照是「启动时刻的一张照片」，不是实况——之后子的状态会变，模型要真值就调 `delegate list`。快照不取代它，只是让父一睁眼就知道「有几个子在跑」。

| 行为 | 判据 |
| --- | --- |
| 认领时刻有活子 ⇒ `transcript_rounds` 恰多 1 行，`dedup_key=<sessionId>:host:subagent-snapshot:<runId>`、`round=既有 MAX(round)`、`meta.source='subagent-snapshot'`、文本含各 run id + 时长 | `portal/test/subagent-snapshot-claim.test.js` |
| 活跃子查询走 `parent_session_id`、绝不走 `parent_run_id` | 同上（SQL 日志判据） |
| 0 活子 ⇒ 不写行；`attempts≥2` 重领 ⇒ 不写行且不覆盖既有异 payload 行 | 同上 |
| `trigger_kind` 为 `synthetic` / `subagent` ⇒ 不写行 | 同上 |
| `appendRound` 抛错 ⇒ claim 仍返回 ticket 且留 warn | 同上 |
| `renderSubagentSnapshot` 空 ⇒ `''`；1/2 个子文本含数量/run id/时长/`delegate list`；`formatSnapshotDuration` 三档；`dedupKey` 字面形状 | `portal/test/subagent-snapshot.test.js` |
| 活跃子状态集与 coach-loop 同值（防漂） | 同上（源码锁） |
| resume：快照进模型上下文（user + `meta.source`）、**不在 system**；二次 resume 恰 1 条且逐字相同；`validateMessages` 接受连续 user；悬空 `tool_use` 恢复后快照不被崩溃边界裁掉 | `runner/test/subagent-snapshot-resume.test.js` |
| worker 的 `system` 拼装不引用快照（防将来挪进系统提示） | 同上（源码锁） |
| 展示面：投影打 `synthetic`+`source`、`userTurnTexts` 为空、`projectSessionMessages` 恰 1 条用户气泡且不抢锚点、`fetchInputTextByMessageId` 仍取原文 | `portal/test/session-view-subagent-snapshot.test.js` |

## 18. 同一项目目录的并发写（issue #1305 裁决）

**裁决：不做平台级锁、不做写入型限制（选第 3 条）。** 接受同一 `cwd` 的并发写，由用户/模型用 git 自治理。

- 冲突会以普通工具错误暴露（edit 找不到锚点、`git` index lock、测试失败、diff 冲突）——LLM 读错误信息自己决定怎么修；平台不做串行化。
- 父与子同时写同一目录不是常态（子全是后台，父通常在派完后就结束这一轮）；真撞上同样靠上面这条错误—修复循环。
- 真正现实的并发是**多个 subagent 改同一个项目**。需要隔离时用 git worktree——这是用户/agent 层的做法，不是平台托管功能（D8 修订已移除平台 worktree 管理）。
- 否决：(1) 每项目最多 1 个写入型后台子——不覆盖父-子并发，除非把用户前台也串行化，还引入锁/死锁面；(2) 后台子强制走 `review_only` 闸——砍掉写文件/shell 能力，后台子只能分析不能实现。
