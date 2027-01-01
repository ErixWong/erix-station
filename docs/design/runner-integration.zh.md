# FDE 容器内 runner 集成设计

> **语言：** [English](runner-integration.md) · 简体中文

> 状态：**设计基线；runner 已实现**（部署/实现边界见 `runner/README.md`）。
> 依据：[`fde-platform.md`](fde-platform.md)（主规格，下称「规格 §x」）、[`principles.md`](principles.md)（原理与硬约束）、[`../api/portal.md`](../api/portal.md)（API 契约，下称「portal.md §x」）、[`../data/model.md`](../data/model.md) + [`../data/schema.sql`](../data/schema.sql)（数据模型，下称「model.md §x」）、上游引擎源码 [erix-agent](https://github.com/ErixWong/erix-agent)（runner 的 pin **以 `runner/package.json` 的 `erix-agent` 字段现读为准**，261227 现查 = **0.40.1**（工单 261204-01 升到 0.35、261204-07 追到 0.36、feat-261214-16 升到 0.38、chore-261214-34 升到 0.38.1、261215-01 升到 0.38.2、chore-261215-06 升到 0.38.3、chore-261218-01 升到 0.38.4、chore-261221-01 升到 0.39.0、chore-261225-03 升到 0.39.1、chore-261225-04 升到 0.39.2、feat-261226-10 升到 0.40.0、chore-261227-02 升到 0.40.1（**加法版，对本站无迁移面**——`./tools` 入口新增一个导出 `recordChildTerminal`（60 → 61），`.` 入口 `src/index.js` 逐字节相同（97 → 97），`src/loop/termination.js` 与 `src/loop/orchestrator.js` 对 0.40.0 逐字节相同（reason 值域与可重试码零变化），`src/` 整目录 diff = 8 differ + 0 新增 + 0 删除（`tools/delegation/{capacity,roster,tool}.{js,d.ts}`、`tools/index.{js,d.ts}`）；上游 #1227 / PR #1228 给的是**脱离式后台子**四个端口：`recordChildTerminal` 导出 + `detachedBackground` / `isRunAlive` / `cancelChild` 三个可选旋钮，本站本版**一个都不传**（M2 才接）；0.40.0 是**扩轮额度由 cap 派生**那一版（上游 #1219：缺省 `maxExtensions = max(1, ceil((maxRoundsCap - maxRounds) / extensionStep))`，缺省 cap `max(maxRounds, 256)`），且 **nearLimit 不再提前落终局**；本站因此改传 `reflection.maxRoundsCap = 100000`，对话型主 run 的轮数硬顶抬到哨兵值 100000 轮（等同不设，仍是有限上限）（issue #1306，见 `runner/lib/config.js#MAIN_ROUNDS_CAP_UNBOUNDED`）；与根 `package.json` 同源；0.37/0.38 对**本站消费的面**是加法——失败终局多落盘 `errorCode`/`rootErrorCode`/`details` 三键、0.38 加场景化面，而 reason 值域、可重试码与事件面未动；0.38 另有三条 breaking 只打「挂了 deferred 工具的宿主」（`tool_search`→`scene_tools`、`exposure:"auto"` 阈值、技能场景 id 撞内置场景改抛错），本站一条都没踩；0.38.1 同样是**加法版，对本站无迁移面**——唯一行为变化是 judge 的自由文本字段（`reason` / `evidence` / `directionReason` / `extendReason` / `plan`）改为**跟随任务目标的语言**书写（以前一律中文），新增的旋钮只有一个可选叶子 `config.run.reflection.judgeOutputLanguage`（缺省 / `"task"` = 跟随任务目标语言；其他非空字符串按字面作为语言要求；非字符串/空串在 run 启动时抛 `TypeError: reflection.judgeOutputLanguage must be a non-empty string`）——**本站不传**，因此走缺省 `"task"`，本站不新增代码也不新增旋钮；0.38.2 同样是**加法版，对本站无迁移面**——新增三处旋钮（`config.run.reflection.judgePrompt`：5 键 `system`/`intro`/`instruction`/`direction`/`appendix`；`config.folding.context.summarizerPrompt`：2 键 `system`/`promptGuide`；`config.run.controlTextLanguage`：`"auto"|"zh"|"en"`，缺省 `auto`），一项行为变化（引擎注入主模型上下文的控制文案改为**跟随任务简报的语言**：拉丁字母数 > CJK 字符数 ⇒ `en`，否则 `zh`；空简报 ⇒ `zh`），附带修复 `src/reflection/l0.js` 同时剥离中/英两种预算提示后缀——**本站本片不接这三处旋钮**（接线是 issue #1177 的后续片），因此走缺省）；0.38.3 同样是**折叠摘要器那一侧的补丁，对本站无迁移面**——缺省的 `maxSummarizerInputBytes` 不再是扁平 48 KiB，而是按窗口派生的 `max(49152, floor(tokenBound / 8) * 4)`（本站从不传这个上限，因此直接吃派生值）；分块路径缺省的 `summarizerBudgetMs` 变成 `max(30000, chunkCount × 15000)`（本站显式传 `300_000`，显式值逐字权威）；注定跑不完时提前收手（`summarizer_failed.details.failFast: true`）；0.38.4 同样是**滚动折叠与回忆检索那一侧的补丁，对本站无迁移面**——超块上界的 `tool_result` 消息现在按块切成**只喂摘要器**的片（每片仍是一个合法的 `tool_result` 块：`tool_use_id` / `is_error` 照留，另带 `partRange` 声明自己是正文的哪一段，canonical 账本一字不动），所以本站的 run 不再因为一轮里并发几个大工具结果就以 `fold_chunk_oversized` 死掉；仍然切不动的那一项现在会报出 `error.details.reason` 与 `error.details.items[]`（本站对引擎 `details` 是同引用原样透传，两键自动落进 `run.error.details`，**零改码**；把它们显示到界面上是另一张单，不在本单）；`recall_read` / `recall_ask` 现在能搜到被折叠的 `tool_result` 正文与 `tool_use` 的**入参**，`collectRoundMessagesInRange` 的行新增 additive 字段 `unitRanges`（⚠ additive 说的是**字段**，不是行内容：含 `tool_result` / `tool_use` 的行，其合成 `text` 现在把那些正文也算进去了 ⇒ **同一行内**后续内容的偏移会漂（本站现验：`alpha` + `tool_result(secret)` + `omega` 从 `"alphaomega"` 变成 `"alphasecretomega"`，`unitRanges` = `[[0,5],[5,11],[11,16]]`）；本站不落盘 recall 坐标（`record.recallEvidence` 故意不接，见 `runner/worker.js`），所以这条对本站零代价）——它由**引擎**从消息块现算，因此本站的 store 适配层（`runner/lib/store.js`，以 `readLedgerRows` 交给 recall 工具）不需要产出新东西，本站那份 `assembleLogicalMessages` 镜像也**继续保留链式 `partOf` 的解链闸**（上游 erix-agent #415 **仍未修**，#341 闸不撤）；0.38.4 唯一的缺省变化落在 **pi 扩展**（`erix_run` 的 `async` 缺省改成 `true`，位置在 `examples/pi-extension/`），**不是库 API**——`runToolLoop` / `runErixRun` 未动，而本站直调库；**0.38.3 与 0.38.4 两版**的 reason 值域、可重试码、导出面（`.` 97 / `./tools` 60，零增零删）与 `src/providers` 一字未动（0.38.4 的 `src/` 整目录 diff = 9 个文件 differ + 0 个新增，全在 `compact/`、`loop/orchestrator.js` 的文件头注释与 `tools/recall*` / `loop/recall-runner.js` 上）；0.39.0 是**折叠 / 摘要 / 历史块渲染与事件面**那一侧的版本，对本站无迁移面——导出面仍 `.` 97 / `./tools` 60（零增零删，两个入口文件对 0.38.4 发布包 `diff -q` rc=0、`exports` 字段逐字相同），`src/loop/termination.js` 与 `src/providers` 的 `errors.js` / `payload.js` / `timeout.js` 与 0.38.4 **逐字节相同**（reason 值域与可重试码零变化，`RETRYABLE_CODES` 仍四码），整个 `src/` diff = **49 个文件 differ + 6 个新增 + 3 个删除**（新增 `board-budget.{js,d.ts}`、`loop/option-names.{js,d.ts}`、`loop/tool-surface.{js,d.ts}`；删除 `compact/fold-fidelity.{js,d.ts}`、`tools/providers.js`）；host 侧要跟的五件：① `LoopEvent` 32 → 33 类——新事实档事件 `max_tokens_tool_use_dropped`（一轮输出撞 `max_tokens` 且带 `tool_use` ⇒ 引擎整轮作废并 nudge 重发，run 继续；连续 3 次才以既有 `continuation_exhausted` 终局），本站**订得到且进豁免表**（落 `run_events`，时间线无独立动作、不进回放、不下发）；② 上游 #1169（provider 重试面）本站**不配 retry**，零影响；③ 上游 #1174 把历史块渲染回正成**四层梯度**（`src/compact/history-render.js`：最新几折渲染 `第 a–b 轮 · <title>：<description>`，不再有白板层 / 行表）；④ 折叠预算按窗口重标定（`src/board-budget.js`：本站不传 `maxSummaryTokens`，吃新缺省 `max(1400, 白板上限 + 700)`，即 `max(1400, clamp(floor(窗口 × 0.5%), 300, 4000) + 700)`——256k ⇒ 2010、128k ⇒ 1400）；⑤ 选项白名单 `RUN_TOOL_LOOP_OPTION_NAMES` 从 `loop/option-normalization.js` 下沉到 `src/loop/option-names.js`（纯搬迁，名字与顺序未变）；0.39.1 是**回忆工具提示词与工具面证据那一侧的补丁，对本站无迁移面**——导出面仍 `.` 97 / `./tools` 60（零增零删，两个入口文件对 0.39.0 发布包 `diff -q` rc=0、`exports` 字段逐字相同），`src/loop/termination.js` 与 `src/providers` 的 `errors.js` / `payload.js` / `timeout.js` 与 0.39.0 **逐字节相同**（reason 值域与可重试码零变化，`RETRYABLE_CODES` 仍四码），整个 `src/` diff = **9 个文件 differ + 0 个新增 + 0 个删除**（`loop/orchestrator.js`、`loop/provider-runner.js`、`loop/recall-runner.{js,d.ts}`、`loop/tool-result-ttl.{js,d.ts}`、`loop/tool-surface.{js,d.ts}`、`tools/recall-ask.js`）；上游 #1205 做三件事：① TTL 折叠占位符只在 `recall_read` 真在本轮工具面上时才多一行 `账本仍有全文：recall_read({pattern, fromRound, toRound}) 检索`（不在/未知 ⇒ 逐字节同旧文案）；② `recall_ask` 的 `nextStep` 按工具面选变体（没有 `recall_read` 时用不带其子句的那一支，保留可执行指引；有 `recall_read` 时 `budget_exhausted` 结尾多「，或用 recall_read({pattern}) 自行检索」）；③ 工具上下文新增 additive 键 `context.recallTools`（每轮从声明集重算的 getter）；**本站实际挂着 recall 工具**（`runner/worker.js` 的 `buildRecallAssembly`，工单 261204-09/10：`recall_read` 恒挂、fold 槽有端口时挂 `recall_ask`；issue #943 虽仍开着但工具已挂）⇒ 0.39.1 对本站有模型可见影响（TTL 折叠占位符多一行 `recall_read` 检索指引、`recall_ask` 的 `budget_exhausted` 结尾多一句），零改码；0.39.2 是**工具提示词复审与 MCP 只做宿主工具源**那一版，对本站无迁移面——导出面仍 `.` 97 / `./tools` 60（零增零删，两个入口文件对 0.39.1 发布包 `diff -q` rc=0、`exports` 字段逐字相同），`src/loop/termination.js` 与 `src/providers` 的 `errors.js` / `payload.js` / `timeout.js` 与 0.39.1 **逐字节相同**（reason 值域与可重试码零变化，`RETRYABLE_CODES` 仍四码），整个 `src/` diff = **6 个文件 differ + 0 个新增 + 0 个删除**（`loop/recall-runner.js`、`tools/file-tools.{js,d.ts}`、`tools/notes.js`、`tools/recall-ask.js`、`tools/recall.js`）；上游 #1210 全面复审工具提示词（`readFile` 描述 2188→760 字符、`edit` 文案与实现对齐、notes/recall 描述按工具面重写、`recall_read` 的 `evidenceRef` schema 补 `required`——本站文件工具收编自 v0.34.0 不直接装上游件 ⇒ 文件工具文案不传到本站；notes / `recall_read` / `recall_ask` 挂的是上游定义 ⇒ 模型可见文案随本版变化，零改码）；上游 #1211 把 MCP 改成只做宿主工具源（删 `mcp` 代理工具与提示词通告、一 server 一 scene），全在 `bin/`（CLI/REPL 宿主层），本站直调库 `runToolLoop` 不受影响；⚠ **0.35.0 删了 `createFileTools` 的 `allowRead`/`allowWrite`（上游 #1051）并退役 `searchText`** ⇒ 本站的文件工具自 0.35 起**不再直接装上游件**，而是收编 v0.34.0 的实现（**§1.4**）；本文保留的 v0.3.5 / v0.9.0 / v0.14.0 行号与设计决策均为**历史锚点**，store 现状以 §9 与 `runner/lib/store.js` 为准）。
>
> **本文是平台最核心的实现层设计**：FDE 容器内 `station-agentd` / `station-runner` 两个可执行的进程模型、与 portal 的出站协议、IPC、run 生命周期、事件路径、store adapter、审批中转、失败恢复。目标是「实现者可直接照做」。
>
> **已定决策（不可改）**：
> - **D1' 容器不持有 DB 凭据**：所有 DB 写入经 portal 的 internal HTTP API；容器唯一的平台凭据是 **per-container token**（建容器时生成、存 DB、注入容器）。Postgres 的业务写方只有 portal。（决策者裁定 B 方案；覆盖规格 §10.3「容器 → portal 写 DB」的旧描述）
> - **D2' 存储纯 DB（Postgres），不做 file 副本**：runner 的 TranscriptStore 实现 = 调 portal internal 端点的 HTTP adapter，不是直连 PG，也不落本地 JSONL 副本。（决策者裁定；**明确不采纳**规格 §9.3「本地 file 优先 + DB 异步复制」的强烈建议，其 DB 抖动风险改由 §9.2 的重试包装补偿，代价见 §9.4）
> - **D3' 会话层（createSession/submit/stop/history）由本平台实现**：上游 erix-agent 把「会话管理 / skills / MCP」列为**永久非目标**（erix-agent `docs/requirements.md` §2「非目标（永远不做）」），因此规格 §13.1「等上游抽 `src/session` 发 0.4.0」的 P0 **作废**。
> - **D4' 引擎接口面**：只用上游 run 级能力——`runToolLoop` + `TranscriptStore` 接口 + `erix-agent/tools`（jail / file-tools / registry / recall）+ `erix-agent/contract-tests` + `config/*`。

---

## 1. 目标、非目标与上游边界

### 1.1 目标

1. 在 FDE 容器内提供**常驻桥接进程（station-agentd）**与**每 run 一个的执行进程（station-runner worker）**，把 portal 的会话/任务模型对接到 erix-agent 的 `runToolLoop`。
2. 全部平台通讯**出站**（容器不监听任何对外端口），满足三条不变式（仓库 README）与原理一/三/四。
3. run 的事件、transcript、checkpoint、用量、审批全部经 portal internal API 落中心 DB（D1'/D2'），容器可随时重建（原理三）。
4. 支撑规格 §10 的事件流与 portal.md §5 的 SSE 语义（断线重放、seq 单调）。

### 1.2 非目标

| 非目标 | 归属 |
|---|---|
| agent 逻辑（工具循环、压缩、judge、checkpoint 恢复语义） | erix-agent（原理五） |
| 会话管理 / skills / MCP | 上游**永久非目标**（`docs/requirements.md` §2）；本平台**自己实现会话层**（D3'），skills/MCP 本期不做 |
| 容器创建/销毁/镜像/资源限额 | portal（Docker API，规格 §4/§14） |
| 端口分配与路由 | portal（规格 §8） |
| git clone / git 凭据 / 项目目录 **内容** | FDE 在容器内自理（规格 §7.2/§12.2，决策者裁定）；项目目录的**准备（确保存在）归 agentd**（§6.2；D8 修订 2026-09-24 起不再使用 worktree） |
| LLM 出口管控 | 安全团队网络层（规格 §11.2，issue #3） |

### 1.3 为什么会话层由我们实现（D3'/D4'）

上游 `docs/requirements.md` §2 明文：「❌ agent 人格/skills/会话管理/TUI/MCP」为**永远不做**的非目标。因此规格 §13.1 设想的前置重构（上游抽 `src/session` 发 0.4.0，P0）**不会发生，该 P0 作废删除**。会话层的四个动词在本平台的落点：

| 会话动词 | 本平台落点 |
|---|---|
| `createSession` | portal `POST /api/sessions`（portal.md §4.2），纯 DB 操作 |
| `submit` | portal `POST /api/sessions/:id/messages`（建 run + 入队）→ agentd claim → worker 组装 `runToolLoop` 参数（§6） |
| `stop` | portal `POST /api/sessions/:id/stop`（写 `cancel_requested_at`）→ SSE `stop_request` → agentd abort worker（§4.3/§10） |
| `history` | portal `GET /api/sessions/:id`（`messages` 层）；resume 源 = `transcript_rounds` 账本（**`checkpoint` 已于 #640 退役，不再是 resume 源**） |

worker 侧对上游的**全部**依赖面（D4'，再没有别的）：

| 上游能力 | 导入路径 | 事实锚点（erix-agent v0.3.5 源码） |
|---|---|---|
| `runToolLoop` | `erix-agent` | 参数/返回值 typedef：`src/loop.js:562-626`；`termination` 取值集合：`src/loop.js:622` |
| `TranscriptStore` 接口 | 接口约定 | erix-agent 0.44：**必需** `appendRound` / `load` / `appendEvent` / `loadEvents` / `appendMessage` / `loadMessages`（events/messages 通道自 #1347 切片 A 起）；可选分层能力：`loadRawRows` + 快路径探针（`loadByDedupKey` / `loadMaxRound`）；恢复行三件套与 folds 通道是引擎本地/可选能力（`appendFold`/`loadFolds` 待 #1347 切片 C）；run-state 快照方法已于 0.42 删除（#1347 切片 B）。Station 以 `transcriptStoreContract` 验证 |
| 工具组装 | `erix-agent/tools` + 包根 | `createToolRegistry` / providers 从 tools 子路径导入；worker 从包根导入 provider / loop；notes 由包根 `createBuiltinNotesTools` 工厂装配；**文件工具（issue #228）= `createFileTools` 经本站 `createStationFileTools` 薄装配**（jail 谓词与调用方谓词相与；注册面 5 个工具），jail 仍由本站提供。⚠ 自 0.35.0 起那个工厂的来源是**本站收编件 `runner/lib/vendor/erix-file-tools-0.34.0.js`**（v0.34.0 逐字 + 2 行 import 适配；原因与纪律见 **§1.4**）；`classifyFileToolResult` **仍从上游 `erix-agent/tools` 取**（未变） |
| 契约测试 | `erix-agent/contract-tests` | **已接入**：`transcriptStoreContract`（`runner/test/store-contract.test.js`、`portal/test/transcript-store.test.js`）、`toolResultEnvelopeContract`（`runner/test/tool-result-envelope-contract.test.js`）。**已退役（工单 261204-02 / S2）**：`fileToolsContract` —— 0.35 的那套钉的是「**没有谓词、核心集含 `glob`**」的工厂（传 `allowRead` 要抛 `TypeError`），与本站收编 v0.34.0 后故意保留的语义相反 ⇒ 从 `runner/test/file-tools-contract.test.js` 里拆掉；契约面改由本站自有的格承担（`file-tools.test.js` / `file-tools-contract.test.js` / `masked-paths.test.js` / `vendor-provenance.test.js`），详见 **§1.4**。⚠ 随包套件的接入面 tripwire（`portal/test/engine-upgrade-299.test.js` 判据③）同步要翻，见 **§1.4** 末尾。**未接入（期望，不是现状）**：`modelConfigProviderContract`——引擎侧 0.33.0 确有该导出（现读 `erix-agent/contract-tests` 的导出面），但本站零使用者（`grep -rnw modelConfigProviderContract portal runner test` 在代码面 0 命中）⇒ 要补的内容与判据 ⇒ [`../testing.md`](../testing.md) §3.6.3 |
| 配置/凭据解析 | `erix-agent`（`config/*`） | `createJsonFileModelConfigProvider`（`~/.erix/config.json`，含占位 key + `endpoint=https://llm.<base>/v1`）为主；`createStaticModelConfigProvider` / `createEnvModelConfigProvider` / `resolveApiKey` / `apiKeyFile`（`src/config/api-key.js:9-30`）为上游能力，**H-B 下不使用 `apiKeyFile`/`resolveApiKey`**（容器内零 LLM 凭据，§11） |
| 宿主行为注意事项 | 文档 | `docs/host-upgrade-guide-v030.md`：checkpoint fail-closed（§0-4）、多轮必须显式传 `task`（§1 应对清单-2）、`checkpoint_failed` 需宿主 adapter 包重试（§1 应对清单-4） |

> **宿主组装的三个硬注意**（来自上游事实，worker 实现时必须遵守）：
> 1. **多轮显式传 `task`**：本轮用户输入作为 `task` 字符串传入，否则 judge 拿旧种子当基准（`docs/host-upgrade-guide-v030.md` §1-2；`task > context.task > transcript 最后一条 user 文本`，`src/loop.js:597` typedef 注释）。
> 2. **0.14.0 必需 store 方法仅两个**：`appendRound` + `load`。Station **曾经**成对暴露 `saveRunSnapshot` + `loadLatestRunSnapshot`（**2026-11-17 已删，#640**）启用 crash-resume snapshot；写失败由 adapter retry，耗尽后抛 `checkpoint_failed`。`saveRunState` 与状态通道分开：snapshot 不包含顶层 `state`，`markRunState` 写 status。（**已随 issue #1347 切片 B 退役**：erix-agent 0.42（上游 #1261 阶段 2-d）起引擎不再读写 run-state，`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四方法与六个 `/runstate*` 端点同批删除，`chat_sessions.engine_run_state` / `engine_run_state_status` 两列由迁移 `0077` DROP；`runs.run_state` 本身保留，只承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach`。）
> 3. **judge 默认行为**：`maxRounds >= 16` 且未显式传 `reflection` 时 judge 自动开启（`src/loop.js:562` 注释）。worker 必须**显式传** `reflection` 配置（开/关/参数），不依赖默认值（host-upgrade-guide §0-1）——具体策略 ⚠️ 见 §15。

### 1.4 文件工具收编（vendored `erix-agent` **v0.34.0**，工单 261204-02 / S2）

**事实（现在是什么）：两个 vendored 文件**

| 件 | 来源 | 适配 |
|---|---|---|
| `runner/lib/vendor/erix-file-tools-0.34.0.js` | `erix-agent` **v0.34.0** 的 `src/tools/file-tools.js`（2524 行逐字复制 + 顶部 provenance 头） | **只有 2 行 import**：`../loop/abort.js` → `../abort.js`（本站 `runner/lib/abort.js` 同名导出 `throwIfAborted`）、`../tokens.js` → `./erix-tokens-0.34.0.js`。其余逐字未改 |
| `runner/lib/vendor/erix-tokens-0.34.0.js` | 同版 `src/tokens.js`（243 行） | 零（它本身零 import） |

**为什么收编 0.34 而不是跟到 0.35**：erix-agent 0.35.0（上游 **#1051**）删了 `createFileTools` 的
`allowRead`/`allowWrite`（**传了就抛 `TypeError`**）并退役了 `searchText`。而本站的四道边界全部寄生在
这两个谓词上：jail 读边界、**只读例外**（#259 `readExceptions`）、**`maskedPaths` 遮蔽**（#231）、
**写边界 + 写拒因分诊**（`runner/lib/file-tools.js` 的 `canRead`/`canWrite`）。ADR-009 定的是
「库不提供沙箱，**牢笼由宿主提供**」——谓词是宿主喂边界的唯一入口，入口被删只剩两条路：要么把边界
从库里拿掉（对模型语义大改，且 `searchText` 从注册面消失），要么把实现搬进来继续喂谓词。裁决是后者
= **行为零变化**；先例：显示投影收编（#812）。

**锁（`runner/test/vendor-provenance.test.js`，四条均为写死的字面量）**：① sha256 常量；② 头部含
`v0.34.0` 与 `src/tools/file-tools.js`；③ **行为锁**：`createFileTools({ cwd, allowRead: () => false })`
**不抛**且 `readFile` 回「被宿主边界拒绝」（`allowRead: () => true` 读到内容）；④ `definitions` 里**有**
`searchText`（收编的第二个理由，0.35 那份没有）。

**纪律**：改这个 vendored 文件必须**同批**改 `vendor-provenance.test.js` 的 sha256 常量并在 commit 写
理由；**不要**拿 0.35 的同名文件盖上去（那份无谓词，盖上去 = `TypeError` + jail 全线失效）。

**代价（主动接受，不是暂过）**
1. 上游 `fileToolsContract` 不再对本站工厂跑（它 0.35 版钉「传 `allowRead` 要抛」且核心集含 `glob`）；
   契约面由本站自有的格承担：`file-tools.test.js` / `file-tools-contract.test.js` / `masked-paths.test.js`
   / `vendor-provenance.test.js`（+ `system-prompt.test.js` 的工具面描述）。**上游升版不再自动验收本站的
   文件工具面**，升引擎时要手动跑这五个格。
2. `runner/test/abort-signal.test.js`（#211 那格）原先钉的是工厂 import 的**字面来源**
   `'erix-agent/tools'`，来源换成收编件后该格必须同批翻成「来源 = `./vendor/erix-file-tools-0.34.0.js`」
   （并单钉 `classifyFileToolResult` 仍取上游）。**不许**把旧字面留在装配层注释里糊过正则——那是「注释绿」，
   已在本单复核时改掉并写进该格注记。
3. 两处随包面随收编同批翻（复核时落地，不是遗留）：`portal/test/engine-upgrade-299.test.js` 判据③的
   套件登记册移除 `fileToolsContract`（有意替换，契约面转由本站自有格承担）；
   `deploy/env-legs-exceptions.json` 登记 vendored 件自带的 `ERIX_FILE_READ_MAX_BYTES`（本站**从不注入**，
   §5 口径不变 ⇒ 三腿一条不补），并同步 `#579` 全量闸的例外表清单（16→17）。

---

## 2. 进程模型

### 2.1 容器内进程树

```
FDE 容器（不 publish 任何端口；仅接自己的 `fde-<name>` `/29` 网络，H-B D-1）
│
├─ PID 1: tini（docker run --init）            ← 只负责 reap 孤儿 + 信号转发
│   │
│   └─ station-agentd（主进程，常驻守护/桥接）     ← 唯一持 per-container token
│       │     唯一出站：SSE 下行 + POST 上行 → portal（经 Traefik，https://station.<base>/api/internal/*）
│       │     职责：心跳/领任务/事件批量上报/审批中转/stop 中转/worker 池/孤儿清理
│       │
│       ├─ station-runner（worker，run A）       ← fork 子进程，每 run 一个
│       │     cwd = ~/projects/<project>（D8 修订 2026-09-24 起，不再用 worktree）
│       │     跑 runToolLoop；无凭据；事件经 IPC 交 agentd
│       │     └─ （工具副作用：bash 起的 dev server 等，detached 后由 PID 1 收养）
│       │
│       └─ station-runner（worker，run B）       ← 并发 run 各一个（上限见 §13）
│
└─ dev servers（:4000+，FDE /agent 经 bash 工具以 setsid/detached 方式拉起）
    父进程退出后被 PID 1（tini）收养，**刻意存活**（预览语义，规格 §8/§12.3）
```

### 2.2 谁是谁的父进程

| 进程 | 父进程 | 拉起时机 | 退出语义 |
|---|---|---|---|
| tini（PID 1） | docker（`--init`） | 容器启动 | 容器生命周期 |
| `station-agentd` | tini | 容器 entrypoint | agentd 退出 = 容器主进程退出 = 容器退出（`restart: unless-stopped` 由 Docker 拉起，规格 §14） |
| `station-runner`（worker） | agentd（`child_process.fork`，独立进程组） | claim 到 run 且项目目录就绪后 | run 终态即退出；崩溃由 agentd 捕获（§6.4/§12） |
| dev servers | 起初是 worker 的 bash 工具子进程；`setsid`/nohup 后脱离进程组 | run 进行中（agent 行为） | **run 结束不杀**；真正退出时被 tini reap |

### 2.3 PID 1 与进程编排：方案与取舍 ⚠️

| 方案 | 形态 | 优点 | 缺点 | 结论 |
|---|---|---|---|---|
| **(a) tini + agentd（倾向）** | `docker run --init`，entrypoint 直接 exec agentd | 零额外组件；reap/信号转发由 tini 兜底；agentd 自己管 worker 池（它需要 fork 语义与 IPC 通道，supervisord 给不了） | agentd 崩 → 容器重启（Docker `unless-stopped` 兜底，符合「容器是牲口」） | **倾向采用** ⚠️ 待决策者确认 |
| (b) supervisord 为 PID 1 | supervisord 管 agentd | 成熟守护；agentd 崩溃重拉免费 | 多一层配置与进程；agentd 崩溃时容器不退出（worker 可能已全部脱离控制，状态要靠 portal 租约收敛——反而不如直接重启容器干净） | 备选 |
| (c) agentd 直接做 PID 1 | entrypoint = agentd | 最简 | Node 默认不 reap 无主子进程 → dev server 退出留 zombie；信号语义要自己写对 | 否决（zombie 是长期运行容器的慢性病） |

> **决策点**：(a) 与 (b) 的真实差异只在「agentd 崩溃时容器是否整体重启」。按原理三（容器是牲口、状态在中心），**整体重启更干净**：agentd 崩 → 容器退出 → Docker 拉起 → 新 agentd 重新 SSE + claim，run 由 portal 租约机制 re-claim（§6.4）。

### 2.4 孤儿清理策略

- worker 以**独立进程组** fork（`setsid`）；run 收敛后 agentd 对 worker 进程组 `SIGTERM`（5s 宽限）→ `SIGKILL`。
- bash 工具内以 `setsid` / `nohup ... &` 启动的 dev server **已脱离 worker 进程组**，不受上条影响（这是 dev server 跨 run 存活的机制，不是漏洞）。
- 脱离进程的退出由 tini reap；agentd 定期（60s）扫描自身子进程表，回收已退出未 wait 的 worker 句柄并核对 run 状态（防 IPC 消息丢失导致的悬挂）。

---

## 3. 职责表：agentd vs worker vs portal

| 维度 | station-agentd | station-runner（worker） | station-portal |
|---|---|---|---|
| **凭据** | 唯一持 per-container token（env `ERIX_STATION_TOKEN`） | **无任何平台凭据**（fork 时 env 剔除 token） | 持 DB 凭据；校验 token |
| **UID / 权限** | 独立 UID（唯一持 token 的进程）；最小 capability，不授 `CAP_SYS_PTRACE` | **不同 UID**（fork 时切 UID + 剔除 token）；无特权能力 | 宿主侧进程，不进入容器（无容器 UID 语义） |
| **网络** | 唯一出站：→ portal（SSE + POST，经 Traefik host:443）；不监听任何对外端口 | **无任何平台网络 IO**；只经 IPC 与 agentd 通讯；LLM 请求经 worker 内 provider 发 `llm.<base>`（占位 key，真 key 由 Traefik 注入，规格 §11） | 监听 `:8080`（仅宿主回环 `127.0.0.1:8080`）；internal 端点经 Traefik 回环到 portal |
| **DB** | 不直连（无凭据） | 不直连 | **唯一业务写方**（D1'） |
| **任务** | claim 长轮询领任务；lease 续期（随心跳）；准备工作（项目目录）；认领失败 release；**run 终态产物捕获上传（U13，issue #64，§6.6）** | 跑 `runToolLoop`；组装引擎参数（provider/tools/store/task） | 入队（`run_queue`）；租约判定与 re-claim；状态收敛 |
| **事件** | 批量（250ms/2KB）、重试、顺序保证、spool 兜底 | 引擎回调 → IPC 即发（不批量） | 分配 seq、写 `run_events`、SSE 广播 |
| **transcript**（~~/checkpoint~~ 已退役，#640） | store_request 的无状态转发（加 Authorization） | `TranscriptStore` HTTP adapter（IPC 版）的调用方 | 端点落 `transcript_rounds`（快照表随 #640 撤，见 §9.1 注与 §9.2） |
| **审批** | 中转：worker await ↔ portal 审批单；SSE 快通道 + 轮询兜底；10min 超时拒绝 | 在 `executeTool` 包装层发起并 await；收到拒绝则返回 tool_result「被拒绝」 | 审批单 CRUD、决定写库、SSE 下发 |
| **停止** | SSE `stop_request` / 心跳兜底 → IPC `abort` | `AbortController.abort()` → 引擎收敛 `aborted`（`src/loop.js:712-717`） | 写 `cancel_requested_at`；发 SSE；心跳响应兜底 |
| **进程** | fork/kill worker；孤儿清理 | 单 run 生命周期 | Docker API 管容器 |
| **明确不做** | 不执行工具、不碰 LLM、不解析 transcript 内容 | 不持凭据、不直连 portal/DB、不管理端口 | 不跑 agent、不执行工具、不自写 LLM 代理（规格 §4） |

---

## 4. portal ↔ agentd 协议（全出站）

### 4.1 总览

| 项 | 取值 |
|---|---|
| Base URL | `https://station.<base>/api/internal`（容器内 `--add-host station.<base>:<本 FDE 网关 IP>`，H-B D-5；`station.<base>` 由 env §10 部署变量 `PORTAL_HOST` 决定） |
| 网络路径 | **经 Traefik**：`Host(station.<base>) && PathPrefix(/api/internal)` + `ipAllowList`（由 `fde_networks` 精确派生，每 `subnet` 一条，topology.md §5.1）限源后回环到 portal `127.0.0.1:8080`；portal 对 internal 前缀不做 forwardAuth（鉴权靠 per-container token，审计由端点自身写 `audit_log` 关键动作） |
| 认证 | 每个请求 `Authorization: Bearer <per-container token>`；portal 由 token 解出 `container_id` / `user_id`，后续所有 `:run_id` 资源校验归属该容器（防跨容器伪造 run_id） |
| 连接 | 两条长驻出站连接：`GET .../stream`（SSE 下行）+ 循环 `POST .../claim`（长轮询）；其余为短请求 |
| 语义基调 | **at-least-once + 幂等**：所有写端点携带客户端幂等键，portal 端 DB 唯一约束兜底；agentd 对所有 5xx/网络错误无限指数退避重试（见 §4.5） |

### 4.2 上行端点（POST/PUT/GET，Bearer）

| # | 端点 | 用途 | 请求体要点 | 响应要点 | 幂等 |
|---|---|---|---|---|---|
| U1 | `POST /api/internal/claim` | **领任务（长轮询）** | `{capacity, hold_ms}`（hold 上限 30s ⚠️） | `200 {ticket}` 或 `204`（hold 超时无任务） | lease + `claim_token`（见下） |
| U2 | `PUT /api/internal/runs/:id/state` | worker 上报的 run 生命周期信号（`running`）+ worker 结束后的宿主终态收敛；**不是**已退役的 store 快照方法（#1347 切片 B） | `{state: "running"}` 或宿主终态 `{state: "finished"\|"failed", termination, usage, rounds, final_text, error?}` | `200` | 终态写入幂等（终态不可变，重复提交返回首次结果） |
| U3 | `POST /api/internal/runs/:id/events` | **事件批量上报** | `{batch_id, events: [{client_event_id, type, ts, payload}]}` | `200 {stored, seq_first, seq_last}` | `client_event_id` 唯一（§7.3）。**#502：`stored` 只数 durable 档**（碎片不落库 ⇒ `stored` 常小于提交条数，`seq_first/seq_last` 全碎片批次为 `null`）——**协议形状一字未改**，runner 侧唯一读者是 agentd 的 debug 日志，无人按 `stored == events.length` 裁决 |
| U4 | `POST /api/internal/heartbeat` | 心跳 + 租约续期 + stop 兜底轮询 | `{agent_version, runner_version?, build_revision?, runs: [{run_id, status, worker_pid, claim_token}], listeners?: [{port, pid, cwd, cmd, branch, started_at}]}`（`listeners` = 观测层 MVP 的 additive 字段，缺省 = 旧 agentd、不碰 `port_observations`，语义见 §4.2） | `200 {now, stop_run_ids: [], revoked: false, runs: [{run_id, lease}]}`（部分失败；`revoked` 字段保留但恒 false——吊销走鉴权阶段 `401 token_revoked`，见 §4.2） | 天然幂等（覆盖写 `last_heartbeat`、续 lease；逐 run 按 claim_token fencing；listeners 整批替换） |
| U5 | `PUT /api/internal/runs/:id/transcript/rounds/:round` | store：`appendRound` | RoundRecord（含 `dedupKey`、`folded`、`messages`、`foldedPayload`） | `200 {inserted: bool}` | `UNIQUE(run_id, round)` + dedupKey（§9.3） |
| U6 | `GET /api/internal/runs/:id/transcript` | store：`load` | — | `200 {records: [...]}` | 只读 |
| U7 | `GET /api/internal/runs/:id/transcript/recall` | store：`recall` | query：`from_round` / `to_round` / `pattern` | `200 {text}` | 只读 |
| ~~U8~~ | ~~`PUT /api/internal/runs/:id/checkpoint`~~ | ~~store：`saveRunSnapshot`~~ | **已退役（2026-11-17，#640）**：erix-agent 0.33.0 起引擎不再调用，端点与表一起删除；调用得 `404 not_found` | — | 恢复只靠账本 |
| ~~U9~~ | ~~`GET /api/internal/runs/:id/checkpoint/latest`~~ | ~~store：`loadLatestRunSnapshot`~~ | **已退役（2026-11-17，#640）**，同上 ⇒ `404 not_found` | — | — |
| U10 | `POST /api/internal/runs/:id/approvals` | 创建审批单 | `{tool_call_id, round, name, input_digest}` | `201 {approval_id}` | 一个工具调用至多一单（`approvals` `UNIQUE(run_id, tool_call_id)`，schema.sql） |
| U11 | `GET /api/internal/approvals/:id` | 审批决定**轮询兜底** | — | `200 {status, decided_by?, decided_at?, note?}` | 只读 |
| U12 | `POST /api/internal/runs/:id/release` | 主动放弃已领任务（准备工作失败 / worker 崩溃） | `{reason}` | `200`；portal 收敛：`runs.status='cancelling'` → queue `cancelled` + runs `finished`（aborted，A2）；否则 `attempts < max_attempts` → 回 `pending`（**attempts 不变**，A1）；`attempts >= max_attempts` → `done` + runs `failed(max_attempts_exceeded)`（耗尽） | 重复 release 返回首次结果 |
| U13 | `PUT /api/internal/runs/:id/artifact` | **run 终态产物 bundle 上传**（issue #64 R1，§6.6） | body = tar.gz 字节流（`diff.patch` + `files/NNNNNN` 快照 + `manifest.json`）；header `X-Sha-256` | `200 {artifact_id, size, sha256, truncated}`；重复上传 `409 artifact_exists`（不覆盖） | `UNIQUE(run_id, kind)`（kind=`worktree_bundle`，迁移 0005）；**终态后租约已释放 → 不校验 X-Claim-Token**，鉴权 = per-container token + run 属主校验（与读端点族「终态放宽租约」同口径） |
| U14 | `PUT /api/internal/git-light` | 存下**容器内**低权限扫描量出来的收工灯**事实**（issue #1274，方案 B；portal.md §9.12b）。agentd 负代理；宿主上从此不再 spawn `git` | `{cwd: "~/projects/<name>", base_version: <n|null>, facts: {partial, git_available, outer_repo_covered, truncated_repos, repos: [≤ 20 条]}}`——**只报事实、不报颜色**（颜色由读侧推导）；身份与时间由服务端定：body 里出现 `fde_id` / `user_id` / `container_id` / `received_at` / `checked_at` ⇒ `400 validation_failed` 且 `details.field` 点名 | `200 {version, received_at}`（服务端时钟）；`base_version` 旧了 ⇒ `409 version_conflict` + `details.current_version`，采集侧拿它当下一轮的 base | CAS 在**一条语句**里（`… ON CONFLICT (fde_id, cwd) DO UPDATE … WHERE git_light_snapshots.version = EXCLUDED.version - 1`）；**按契约不幂等**——没有 `report_id`、没有重试队列（易失状态：丢掉的那一份下一轮自然被取代）。**不要求 `X-Claim-Token`**：快照属于「这个 FDE + 这个目录」，不是 run |

**claim（U1）长轮询 hold 语义与超时**：

```
agentd                          portal
  │── POST /claim {hold_ms:30000} ─▶│
  │                                 │ 有 pending 行：
  │                                 │   SELECT ... FOR UPDATE SKIP LOCKED
  │                                 │   → status='claimed', claimed_at=now,
  │                                 │     lease_until=now+90s, attempts++
  │◀────────── 200 {ticket} ────────│
  │                                 │ 无 pending 行：挂起连接（不持有事务/锁）
  │                                 │   · DB LISTEN/NOTIFY 或进程内事件唤醒 → 再查一次
  │                                 │   · 到 hold_ms 仍无 → 204
  │◀────────── 204 ─────────────────│（agentd 立即发起下一次 claim）
```

- ticket 载荷：`{queue_id, claim_token, lease_expires_at, run: {id, session_id, attempt, project: {name, root_path}, task, message_id, model, resume, attachments}}`（`lease_expires_at` 为 API 载荷字段名，对应 schema 列 `run_queue.lease_until`，见 portal.md §9.3；`attempt` = 本次 claim 后的 `run_queue.attempts`，供 worker 生成 `client_event_id` 与审计；`resume = attempt > 1`）。
- `claim_token`：本次认领的凭证；U2/U3/U5-U12 携带（header `X-Claim-Token`）、**心跳 U4 逐 run 携带**（`runs[].claim_token`），portal 校验「该 run 当前有效租约 = 此 token」——**防止旧 agentd（崩溃恢复后）与新 agentd 双写同一 run**（re-claim 后旧 token 失效，`409 lease_lost` / 心跳 `lease_lost`）。
- **领取资格（user_id 路由，issue #8；A2 收紧）**：portal 按「认领容器的 user_id == run 归属 user_id」（run → session → user，由 token 解出）判定领取资格，**不以 `run_queue.container_id`（容器实例）过滤**——容器重建后新容器（同 user）天然可领取旧队列行；`container_id` 仅作入队时目标快照、`owner_container_id` 记当前持有者（schema.sql §8 / model.md §1.16）。**同时只认领 `runs.status IN ('queued','running')` 的 run**：`cancelling`（用户已 stop）/ 终态（`finished`/`failed`）绝不进入认领结果（A2）。
- **唤醒机制**：portal 在 `POST /messages` 入队后 `NOTIFY run_queue`（或单节点进程内 EventEmitter，规格 §10.2 同构）唤醒挂起的 claim；这是「拉取 + portal 侧事件唤醒」，push 优化（P2）后置 ⚠️。
- 并发容量：`capacity` = agentd 当前可再接收的 run 数（§13）；portal 一次至多派发 `capacity` 条（响应数组或逐条，实现细节，契约按单条设计、数组为兼容扩展）。

**heartbeat（U4）语义**：

- 间隔 **15s**（⚠️）；每次携带当前活跃 run 列表，**逐 run 携带 `claim_token`** → portal 对每个 run 校验「当前有效租约的 `claim_token` == 请求携带值」后决定是否续租（`lease_until = now + 90s` ⚠️）。
- 请求体（U4）：

  ```json
  {
    "agent_version": "0.26.0",
    "runner_version": "0.1.41",
    "build_revision": "<git sha | unknown>",
    "runs": [
      { "run_id": "9d3b2f1e-...", "status": "running", "worker_pid": 1234, "claim_token": "ct_3f8a..." }
    ],
    "listeners": [
      { "port": 22000, "pid": 412, "cwd": "~/projects/shop", "cmd": "node vite.js", "branch": "feat-x", "started_at": "2026-10-24T09:00:00.000Z" }
    ]
  }
  ```

  `listeners`（端口呈现优化 MVP，迁移 `0022 port_observations`，additive）：agentd 采样 `/proc` 得到的
  **真实监听快照**（最多 64 条；采样失败只报空数组，绝不拖死心跳）。portal 对该容器**整批替换**
  `port_observations`（未观测到的端口自然消失，陈旧注解无需显式释放），供 `GET /api/me/ports` 附
  `observed` 注解（portal.md §4.7a）。**缺字段 = 旧 agentd 未上报 ⇒ 不碰观测**（与「上报了空数组 =
  此刻什么都没在听」语义不同）；写库失败只警告，不影响心跳其余语义（新 agentd + 未跑 0022 的旧库也要能跑）。
  定位是**只读观测展示**，不是端口管控（#246 不变式：不检查、不限制、不 reconcile）。

- 响应（**部分失败**：单个 run 的租约丢失不使整次心跳失败）：

  ```json
  {
    "now": "2026-09-12T09:00:15.000Z",
    "stop_run_ids": ["9d3b2f1e-..."],
    "revoked": false,
    "runs": [
      { "run_id": "9d3b2f1e-...", "lease": "renewed", "lease_until": "2026-09-12T09:01:45.000Z" },
      { "run_id": "a1b2c3d4-...", "lease": "lease_lost", "reason": "reclaimed" }
    ]
  }
  ```

- 逐 run 结果语义：`lease: renewed` = claim_token 匹配，已续租；`lease: lease_lost` = claim_token 不匹配（该 run 已被 re-claim / 租约易主）→ agentd **本地 abort 该 run 的 worker、丢弃其缓冲与 spool**，不再续传该 run 的任何写。
- `lease_lost` vs `revoked`：`lease_lost` 是 **run 级**（单个 run 的租约被取代），在 `200` 内表达；`revoked`（token 吊销 / offboard）是 **容器级**且**不在 `200` 内表达**——吊销由 `authenticateContainer` 在鉴权阶段直接返回 `401 token_revoked`（三条路径同径：SSE revoke / claim 401 / heartbeat 401 → `beginRevoke`，issue #22 方案②）。agentd 收到即 drain（abort 全部在跑 run → 等 worker 真退出 → 清场）后退出（审计 #34 F-A/F-C）。`401/5xx` 对非吊销原因才是整次心跳失败（指数退避重试）。
- 响应 `stop_run_ids`：portal 侧 `cancel_requested_at` 已置位但 SSE `stop_request` 可能未达的 run——**停止指令的兜底通道**（SSE 为主、心跳为备）。
- portal 侧判定：**连续 3 次心跳丢失（45s ⚠️）判容器死**（`containers.status → exited` 语义，model.md §2.4）；run 级处置走租约到期 re-claim（§6.4/§6.5）。

**usage 上报**：不单设端点——run 用量随 U2 终态载荷（`usage`）上报，portal 同事务写 `runs.usage` + `usage_ledger`（`source='erix'`，一 run 一条，`UNIQUE(run_id, source)`，model.md §1.14）。

### 4.3 下行通道：`GET /api/internal/stream`（SSE）

常连；断线指数退避重连（1s→2s→5s→10s→30s 封顶）。事件类型表：

| `event:` | 字段 | 语义 | agentd 动作 |
|---|---|---|---|
| `run_assigned` | `{run_id, queue_id}` | **唤醒 hint**：有新任务可领。**不携带权威载荷**（载荷以 claim 响应为准）——hint 到达时任务可能已被其他 capacity 领走，agentd 必须容忍 | 若当前 claim 处于 hold 间隙则立即发起 claim |
| `approval_decision` | `{approval_id, run_id, decision, note, decided_at}` | 审批结果**快通道** | resolve 对应 worker 的 await（§10） |
| `stop_request` | `{run_id, reason}` | portal 已写 `cancel_requested_at`（portal.md §4.5），要求终止 | IPC `abort` → worker；若无此 run（已结束）忽略 |
| `steer_request` | `{run_id}` | **转向请求**（issue #370，portal.md §4.3a）：那句话已进 `queued_inputs`，portal 已给该 run 打 `cancel_requested_at` 但 **`runs.status` 仍是 `running`** | IPC `steer_arm` → worker **装标记**（**不发 `abort`、不起 SIGKILL 宽限**，见 §5 与 §6.3-9）；无此 run 或 worker 已退 ⇒ 忽略（队列仍在 DB，终态出队会把它投成新 run） |
| `revoke` | `{reason}` | token 吊销 / 容器停用 | 停领新任务；**abort 全部在跑 run**（worker 收敛）后退出——三个信号源（SSE revoke / claim 401 / heartbeat 401 token_revoked）同径（issue #22 beginRevoke） |
| `ping` | `{ts}` | 15s 保活（也可作 SSE 注释行） | 更新「下行健康」标记；连续丢失触发重连 |

> **为什么 SSE 下行而非 portal push 容器 :3000**：原方案（规格 §10.3「portal → 容器 HTTP」）要求容器监听端口 + portal 持 token 主动向容器出示。出站模型下容器**零监听、零入站**，安全收益见 §11.2。下行实时性需求只有三类（派单唤醒 / 审批决定 / 停止），SSE 全部覆盖；其中派单本就是拉取语义（claim），`run_assigned` 只是降低空转延迟的 hint。

### 4.4 认证、授权与审计

- token 生成：建容器时 portal 生成原文（`crypto.randomBytes(32)` base64url），**仅存哈希**于 `api_tokens`（`kind='container'`、`container_id`、`token_hash`）并**注入容器 env `ERIX_STATION_TOKEN`**（D1'）；轮换 = 吊销旧 `api_tokens` 行 + 插新行，吊销/失配 → `401 token_revoked`（issue #12）。旧列 `containers.runner_token_hash` / `token_generation` / `rotated_at` 已由迁移 `0079` 删除（issue #1345）。
- portal 只**校验**哈希、不再向容器出示原文（方向反转，出站模型）；吊销由 `api_tokens.revoked_at` / `containers.revoked_at` 记录，轮换由「吊销旧 `api_tokens` 行 + 插新行」表达（model.md §1.4）。
- 每个 internal 请求：portal 校验 token → 解出容器 → 校验 `:id`（run/approval）归属该容器的用户 → 动作落 `audit_log`（`actor_id` 为容器属主；审批创建/状态收敛/心跳吊销响应等关键动作）。
- token 泄漏处置：offboarding/吊销即失效（`401 token_revoked`）；容器重建时换新 token（§12）。

### 4.5 错误码与重试策略

internal 端点错误信封沿用 portal.md §1.1；下表为本通道特有 code：

| HTTP | code | 含义 | agentd 处理 |
|---|---|---|---|
| 401 | `token_invalid` / `token_revoked` | token 错/吊销 | 停领新任务；`token_revoked` 时按 `revoke` 流程退出 |
| 403 | `run_ownership_mismatch` | run 不属本容器 | 记日志告警（视为 bug/攻击），不重试 |
| 404 | `run_not_found` | run 不存在（已清理） | 停止相关上报，收敛本地状态 |
| 409 | `run_terminal` | 向终态 run 写事件/state（checkpoint 已退役 #640） | 幂等命中：视为成功（`stored` 语义），不再重试 |
| 409 | `lease_lost` | `X-Claim-Token` 失效（run 已被 re-claim）；心跳 U4 则以 run 级 `lease: lease_lost` 表达（非 HTTP 错误，§4.2） | 本地 abort 该 run 的 worker（若还在跑），丢弃缓冲与 spool |
| ~~409~~ | ~~`checkpoint_stale`~~ | **已退役（#640）**：run snapshot 删除后不再产生 | 视为「本快照已过期」，**不重试**（以最新为准，§9.5） |
| 400 | `validation_failed` | 载荷不合法（与公开端点统一 400，portal.md §9.13） | 不重试，记错误日志（视为 bug） |
| 429 | `rate_limited` | portal 自我保护 | 遵循 `Retry-After` 退避 |
| 5xx / 网络错误 | — | portal/DB 抖动 | **无限指数退避重试**（1s→2s→5s→10s→30s 封顶，抖动 ±20%）；事件缓冲走 §7.4 背压与 spool |

> 补充 run 级错误码（`runs.error.code` 取值，经 U2 终态载荷上报、**非 HTTP code**）：`max_attempts_exceeded`（attempts 耗尽，portal 置终态，§6.4/§6.5）、`spool_full`（spool 写满且内存队列也满，worker 主动失败，§7.5）、`container_exited`（容器死亡且 attempts 耗尽后的终态标注）。这些码的展示口径见 portal.md §6.4。

---

## 5. agentd ↔ worker IPC 消息表

传输：Node `child_process.fork` 内建 IPC 通道（JSON 序列化，有序、可靠、带背压信号）。所有消息 `{type, ...}`；请求/响应式消息带 `req_id`（worker 侧单调递增）。

| `type` | 方向 | 字段 | 语义 |
|---|---|---|---|
| `worker_ready` | worker→agentd | `{pid}` | fork 后握手；agentd 收到后才发 `run_start` |
| `run_start` | agentd→worker | `{run_id, session_id, attempt, task, cwd, project, model, resume, attachments, config: {model_config_path, reflection, wrapup}}` | worker 据此组装 `runToolLoop` 参数（§6.3；`config.json` 内为占位 key + `endpoint=https://llm.<base>/v1`，无独立 key 文件）；`cwd` = 项目目录 `~/projects/<project>`（D8 修订 2026-09-24 起，不再用 worktree）；`attempt` = 本次 start 次数（生成 `client_event_id`，§7.3）；`reflection`/`wrapup` 引擎策略由 portal 随 run_start 下发（§6.3-8 的载体） |
| `event` | worker→agentd | `{run_id, client_event_id, type, ts, payload}` | 引擎回调透传（`onEvent` 8 类 / `onDelta` / `onReasoningDelta` / `onToolCall` / `onJudge`），**逐条即发**，批量在 agentd（§7.2）；`onUsage` **不产 IPC `event`**（仅喂 U2 终态载荷，§6.3-6）；`client_event_id` = `run_id:attempt:计数`（§7.3，重启/重领不碰撞） |
| `store_request` | worker→agentd | `{req_id, method, args}` | `method ∈ appendRound / load / loadRawRows / appendMessage / loadMessages / appendEvent / loadEvents / recall`，外加引擎本地的恢复行三件套 `appendRecoveryRow` / `listRecoveryRows` / `clearRecoveryRows`（名字现查 `runner/lib/ipc.js`；由 `runner/test/agentd-store-route.test.js` #501 判据②「白名单每项必须有 agentd case」钉住）；agentd 映射到 U5–U7 / session transcript 端点（§9.1）并加 token 转发；`recall` 为 legacy 兼容。run-state 快照方法（`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus`）与六个 `/runstate*` 端点已随 #1347 切片 B 删除 |
| `store_response` | agentd→worker | `{req_id, ok, result?, error?: {code, message, retryable}}` | 对应 `store_request`；`ok:false` 时 worker 侧 adapter 按 §9.2 重试策略处理 |
| `subagent_run_request` | worker→agentd | `{req_id, child_run_id, task, deadlineMs, cwd?}` | issue #1301（M1）：把**一次 `delegate` 子 run 起成一个独立 worker 进程**（远程 `runChild` 发这条）。agentd 用容器 token + 父的 `X-Claim-Token` + `task` 调 `POST /api/internal/subagent-sessions`，拿回**完整子 ticket**，建子 ctx 并 `spawnWorker` 它——它自己的 pid / claim token / 心跳条目 / `session_kind='subagent'`，cwd 继承父（做 realpath 包含校验）。子容量在 agentd 准入（`ERIX_AGENTD_CHILD_CAPACITY`；满了 ⇒ 立即工具错误 `child_capacity_full`，不排队、不重试）。自 #261227-08 起 portal 不再有每父 run 累计子数闸，所以该端点不再产生 409 `child_capacity_full`——并发只在 agentd 侧受限。深度闸：子 ctx 自己发来的请求被拒 `subagent_depth_exceeded`（子不能再派生子） |
| `subagent_run_response` | agentd→worker | ok 时 `{req_id, ok, result: {text, termination, usage, rounds}}`，否则 `{req_id, ok: false, error: {code, message, retryable}}` | issue #1301（M1）：agentd 一收到子的终态 `RUN_FINISHED` 就回父——**立刻回、不等子的 U2 记账**（子 U2 已有界重试，但 portal 故障仍不能拖住父，故回包与它解耦）。回包带子的最终 `text`，让 `runChild` 能把回答递回模型。兜底回包挂在 `cleanupRun`（子 ctx 的唯一离场口：没结果 ⇒ `failed`）；deadline **在 agentd 侧计时**（先 ABORT、宽限后 SIGKILL）并回 `timeout`。**退役**：`subagent_session_request`/`subagent_session_response`、`subagent_run_finish`、`subagent_abort`（父停止 / 丢租时改由 agentd 自己级联停前台子） |
| `subagent_control_request` | worker→agentd | `{req_id, action: "list"\|"status"\|"result"\|"tail"\|"cancel", child_run_id?, limit?}` | issue #1304（M3 T11a）：delegate 工具的**非-run 读侧**走 DB。宿主在 `runner/lib/delegation.js` 的 `execute` 包装里拦下这五个 action（`run` 仍走上游 `executeTool` + 强制后台），转这条 IPC。agentd 代父发 `POST /api/internal/subagent-control`（容器 token + 父 `X-Claim-Token` + `parent_run_id`=父 runId）把结果原路回。不碰名册文件（§18.8） |
| `subagent_control_response` | agentd→worker | ok 时 `{req_id, ok, result}`（`result` = portal 控制面回包，逐字对齐上游各 action 形状），否则 `{req_id, ok: false, error: {code, message, retryable}}` | issue #1304（M3 T11a）：`control_request` 的回包。agentd 对每个 req 都回一条（成功/失败都回）；业务级 `{ok:false,reason}` 走 `result`（是答案），只有传输/鉴权错才走 `error` |
| `approval_request` | worker→agentd | `{req_id, run_id, tool_call_id, round, name, input_digest}` | `executeTool` 包装层发起；worker 挂起等待 |
| `approval_decision` | agentd→worker | `{req_id, approval_id, decision: "approved"\|"denied", note?}` | resolve worker 的 await；超时/拒绝语义见 §10 |
| `abort` | agentd→worker | `{run_id, reason}` | 停止指令（SSE `stop_request` 或心跳兜底触发）；worker 调 `AbortController.abort()` |
| `steer_arm` | agentd→worker | `{run_id}` | **（issue #370）「本轮跑完再停」的标记，不是停止指令**。worker 只置一个布尔，真正 `abort()` 的位置是引擎的 `onRound`（§6.3-9）。**与 `abort` 的区别就是本条存在的全部理由**：`abort` 那条路径 agentd 同时起 5s SIGKILL 宽限并按进程组杀（§2.4），会把正在执行的工具调用砍成残缺；`steer_arm` 不动 `ctx.dropped`、不起宽限、不杀进程组，于是本轮的轮次与 usage 完整。终态信封的 `termination.detail` 补 `'steered'`（**不改 `reason`**，仍 `aborted`）供前端区分展示 |
| `run_finished` | worker→agentd | `{run_id, ok, termination?, usage?, rounds?, final_text?, error?: {code, message, retryable}}` | `runToolLoop` resolve/reject 后发送；worker 随后自行 `process.exit` |
| `log` | worker→agentd | `{run_id, level, msg}` | stdout/stderr 转发（agentd 加 run 前缀统一输出，§14） |
| `shell_liveness` | worker→agentd | `{run_id, phase: "spawn"\|"heartbeat"\|"exit", pgid, command?, elapsed_ms?}` | **（issue #288）宿主内部信号，不是事件**：`spawn`/`exit` 报子命令的进程组 id（shell 工具 `spawn(..., {detached:true})` ⇒ 子命令自成一组，**不在 worker 组里**），agentd 记入本次 attempt 的登记集，在每一条 worker 终止路径（watchdog kill / abort / 退出清理）SIGKILL worker 组**之后**逐个 `-pgid` 补杀（否则常驻命令会跨 attempt 无限累加）；`heartbeat`（默认 30s，`ERIX_SHELL_LIVENESS_MS`）是 shell 执行期零引擎 IPC 期间的保活冒泡，依赖「任意 IPC 刷 `lastIpcAt`」这条既有口径防止 F6 watchdog 误杀真在跑的长命令。**两者都不得进事件通道**（不落 `run_events`、不推 SSE），agentd 侧只 `log('debug', …)` 记账 |

> **背压**：`process.send()` 返回 `false` 表示通道缓冲满 → worker 暂停发送并等 `drain`；但引擎回调（`onEvent` 等）是同步 void（`src/loop.js:1124-1126` 的 `emitEvent` 不等待），无法反压引擎。因此 worker 侧维护**内存事件队列**（上限见 §7.4），`event` 消息一律先入队再由发送循环 drain。

> **为什么不用 worker 本地 HTTP（127.0.0.1）**：fork IPC 自带有序/可靠/背压，零端口零配置；loopback HTTP 是「第二条路」，无收益。

---

## 6. run 生命周期状态机

### 6.1 组合状态（runs.status × run_queue.status × 容器侧进程态）

```
 portal: POST /messages
   │  同事务：runs(queued) + run_queue(pending) + messages(user 行)   [portal 负责]
   ▼
 ┌─────────────┐ run_queue: pending ──(NOTIFY / 事件唤醒)──┐
 │ runs: queued│                                            ▼
 └─────────────┘                              agentd: POST /claim（hold ≤30s）
        │                                      │ 200 ticket：run_queue → claimed
        │                                      │   lease_until = now+90s
        │                                      │   attempts++，发 claim_token     [portal 负责]
        │                                      ▼
        │                            【claimed（租约态）】runs 仍 queued
        │                                      │ agentd 准备工作：
        │                                      │   确保项目目录 ~/projects/<project> 存在（mkdir -p）
        │                                      │   （D8 修订 2026-09-24 起，不再 git worktree add）
        │                                      │   fork worker → run_start        [agentd 负责]
        │                            准备失败 → POST /release → queue 回 pending / cancelled
        │                                      ▼
        │                            PUT state running ──▶ ┌──────────────┐
        │                                                  │ runs: running│  [agentd 上报，portal 落库]
        │                                                  └──────┬───────┘
        │            心跳 15s 续租（lease 回到 now+90s）            │  runToolLoop 执行
        │            事件批量上报（seq 分配/落库/SSE）               │
        │                                                          ▼
        │            POST /stop（用户） ──▶ cancel_requested_at ──▶ SSE stop_request / 心跳 stop_run_ids
        │                                  （runs → cancelling）   │  [portal 负责标记；agentd 负责 abort]
        │                                                          ▼
        │                            worker run_finished ──▶ PUT state（终态载荷）
        │                                                          ▼
        │                    ┌─────────────────────────────────────────────┐
        └───────────────────▶│ runs: finished / failed（终态，不可再变）      │  [portal 负责收敛，同事务]
                             │  + run_queue → done/cancelled               │
                             │  + messages 回写 assistant 行（final_text）   │
                             │  + usage_ledger（source='erix'）             │
                             │  + run 级端口释放（P2，model.md §2.2）        │
                             └─────────────────────────────────────────────┘
```

> 与 model.md §2.1 的关系：本文增加了**租约态（claimed）**这一 queue 层子状态（`runs.status` 不变，仍 `queued`）；「cancelling 的收敛者恒为 runner」（model.md §2.1）保持不变——容器死时由 portal 判死路径直接置 `failed`（`container_exited`）。

### 6.2 每一步的负责方

| 步骤 | 负责方 | 失败表现与处置 |
|---|---|---|
| 入队（runs queued + queue pending + user message） | portal | 事务失败 → `POST /messages` 5xx，无副作用 |
| 项目目录准备（确保 `~/projects/<name>` 存在） | **agentd**（run 启动前必须存在，故不能留给 agent；D8 修订 2026-09-24，AGENTS.md §7：agent 直接在项目目录工作，不再 `git worktree add`） | 失败 → `POST /release`；`attempts >= max_attempts` → runs `failed`（`max_attempts_exceeded`） |
| 项目目录「清理」 | **无**——项目目录是用户资产，run 结束后**绝不删除**（D8 修订，原 worktree remove/prune 已拆除）。清场前照常先捕获终态产物（U13，issue #64，§6.6） | — |
| worker fork + 参数组装 | agentd / worker | fork 失败 → 同 release 路径 |
| 状态收敛（终态事务） | portal | 见 §6.4 agentd 崩溃路径 |
| 租约续期 | agentd（随心跳）→ portal 落库 | 续期失败重试；90s 未续 → re-claim 窗口打开 |

### 6.3 worker 组装 `runToolLoop` 参数（照做清单）

收到 `run_start` 后：

1. **provider**：读 `config.json` 前先经 `manifest.json` 校验（user-space §5.4 硬规则：generation/sha256 一致才读，防跨文件混合版本）→ `createJsonFileModelConfigProvider`（`~/.erix/config.json`）resolve `default` slot；judge/fold 用 `audit` / `fold` slot（规格 §11.4）；API key 用**占位 key**（`endpoint=https://llm.<base>/v1`）——**worker 组装 provider 不需要任何真实密钥**，真实虚拟 key 由 Traefik 按来源子网注入（H-B D-4，§11/§16.2）。
1b. **模型元数据与显式输出上限**（issue #309 切片 2）。portal 心跳下行的 `models.main` 除 `{model,type}` 外另带 `context_window` / `max_output_tokens`（#1181：两值分别来自 `model_info.context_window` 与 `litellm_params.max_tokens`；输出上限的 `model_info.*` 权威位已是历史；切片 1 已在 portal 侧落数据面并加「不得超过 1/4」的写前校验）。链路与约束：
   - **链**：`parseHeartbeatModels`（**只收正整数**，其它形态丢该键但 `main.model` 照样解析；仍只走 IPC 内存，不落任何文件/日志）→ `RUN_START.models`（run 启动瞬间锁定的快照）→ worker 调 `resolveModelMetadata(msg.models, { computeBudget })`（`runner/lib/llm-models.js` 纯函数；第二入参是**依赖注入位**，worker 传 `erix-agent` 包根导出的 `computeBudget`，见下一条）→ `runToolLoop({ modelMetadata: {contextWindowTokens, maxOutputTokens}, maxTokens })`。**不传 `context` 本身**（本站压缩参数只有窗口与输出上限两个来源）。
   - **为什么必须接**：缺这两个数时引擎的压缩总开关不进入（`budgetTokens` 未定义 ⇒ `overBudget` 恒 false）、单轮聚合输出预算整体关闭、输出截断上限退回 4096，且此前**全链路零告警**（真机 92 轮 run `compaction=0`）。`maxTokens` 要**显式发**：不传时 `max_tokens` 由 provider 默认值决定，relay 侧改默认就会静默改变本站行为。
   - ⚠️ **#1181 取代下面三条（必须钳制 / 小窗口 / 告警文案）。** #1181 退役了钳制：`resolveModelMetadata` 只在两值都是合法正整数且 `max_output_tokens ≤ floor(context_window/4)` 时返回 `{context_window, max_output_tokens}`；**其余一律返回 `null`——整对不传（不发明 `floor(ctx/4)` 值、无 `clamped` 字段）**。不可用支路的 `MSG.LOG` warn 现点名「max_tokens 设置不合理」并分列四种成因。下面 `#309`/`#314`/`#316` 文字保留为历史理由。

   - **必须钳制（硬红线）**：`computeBudget()` / `validateBudget()` 在 erix-agent 0.20.0 `src/loop/orchestrator.js:1141-1148` **没有 try/catch**，`ctx − maxOut − max(2000,⌈10%·ctx⌉) ≤ 0` 直接抛 `KitError invalid_budget`（`retryable:false`）⇒ **每个 run 第 1 轮之前就失败**，比「不压缩」更糟。判据在纯函数里（worker 只装配 + 告警）：合法且 `≤ floor(ctx/4)` ⇒ 原样；`max_output_tokens` 非法或超 1/4 ⇒ **钳成 `floor(ctx/4)`** 并 IPC `MSG.LOG` warn（带原值与钳后值），run 照跑；`context_window` 非法/缺失 ⇒ **`modelMetadata` 与 `maxTokens` 都不传**（= 现状，引擎自己发一次性 `model_metadata_missing`）+ warn，**不硬塞 0**（`context_window: 0` 本身就过不了 `computeBudget`）。
   - **小窗口也要兜（切片 2b 补的最后一条死法，原先列为「已知边界：本单不做」，现在做了）**：`context_window` **合法但很小**时，`≤ floor(ctx/4)` 这条**保不住命**——引擎真正的判据是 `ctx − maxOut − max(2000,⌈10%·ctx⌉) > 0`，钳完 1/4 预算仍可能非正（实测：`ctx=1001`→钳后 250→预算 **−1249**、`ctx=2000`→500→**−500**、`ctx=2666`→666→**0**，全抛；`ctx=2667`→666→1 才活）。现实触发面 = 管理员把 `context_window` 误填成 2048 这类笔误 ⇒ 该 FDE **每次 run 启动即死且不可重试**。兜法：**不复制公式**，而是拿上游自己那道闸——`erix-agent` **包根导出**的 `computeBudget({contextWindowTokens, maxOutputTokens})`（实测 `262144/65536 → 170393`），经**第二入参依赖注入**传给纯函数；拿到候选值（原样**或**钳后）后调它，**抛 ⇒ 整对不传**（= 上一条支路：压缩关、run 照活、引擎发一次性 `model_metadata_missing`），且**优先于「钳了」的结论**。不传 probe 则跳过这道检查（`llm-models.js` 零依赖性质与既有纯函数用例的兼容面），因此**worker 必须传**（源码级锁）。本站代码里出现 `2000` / `0.1` 即视为公式复制，有用例钉住。
   - **告警口径**：不可用支路的两种成因（a. `context_window` 不是正整数；b. 窗口合法但钳完预算仍非正 = 闸抛）**共用一条** IPC `MSG.LOG`（warn，仍不新增事件类型），文案分别点名成因，b 额外带上行原值。
   - **命名纪律**：整条链只有两种拼写——心跳原样的 `context_window`/`max_output_tokens`，与引擎入参的 `contextWindowTokens`/`maxOutputTokens`/`maxTokens`；camelCase 那三个**只允许出现在 worker 构造引擎入参的那一处**（唯一映射点，源码里用一对 `#309:engine-model-params:start|end` 注释标记钉住）。**唯一例外**（切片 2b）：`llm-models.js` 调上游那道闸时**必须**写 `computeBudget({ contextWindowTokens, maxOutputTokens })`——那是上游的入参名而非本站的第三种形态，防漂移用例只扫 `worker.js` 的构造点，所以 **worker.js 里不得出现这些 camelCase 字面量**。防漂移锁与行为级判据（桩收到的**真 HTTP 请求体里 `max_tokens` === 生效值**）在 `runner/test/model-metadata.test.js`，纯函数判据在 `runner/test/llm-models.test.js`。告警走现成 IPC `MSG.LOG`（warn），**不新增事件类型**（否则多出一条用户可见的 run_events/U3 事件）。
   - **已知副作用（均核过行号，不顺手修）**：wrap-up 归一化 judge 的请求**继承**宿主 `maxTokens`（`orchestrator.js:3115`）⇒ 其输出上限从「provider 默认」变成本站那个数（**变严**）；round judge / 扩轮 judge **不受影响**（`:2319` 固定 1024）；`fold-llm` 压缩 summarizer 也继承（`:1175`）——本站仍**不**显式选 `context.strategy`，超预算时引擎用 `createSlidingWindowStrategy()` 兜底（`:2503`）。
   - **⚠ 运维坑**：与 5b 同型——改动全在 **worker 进程**里 ⇒ **必须重建 FDE 镜像并 `docker rm -f` 掉全部 `fde-*` 容器**才生效（`ensureFdeContainer` 不检镜像漂移）。
2. **task**：`run_start.task`（本轮用户输入）显式传入（§1.3 硬注意-1）。
2b. **system prompt 与 AGENTS.md 链注入**（issue #451；2026-11-05 那份带日期设计稿已消化进本条并删除）：`config.input.system = SYSTEM_PROMPT + agentsMdSection`。`agentsMdSection` 由 `runner/lib/agents-md.js` 在 **`startRun` 内部**（cwd 已知之后）采集一次：祖先链 `$HOME` → `$HOME/projects` → `cwd` 的 `AGENTS.md`（由外到内，平台节 `scope=platform` 不可被下层覆盖）+ `cwd` 下一层子目录的**索引**（只列路径，≤5 条）。边界：只读 `$HOME` 及其子孙（`realpath` 越界 = symlink 逃逸 ⇒ 跳过）——**一个例外**：`cwd` 不在 `home` 之下（理论上不该发生）⇒ 链只有 `cwd/AGENTS.md` 一项且 `scope=project`，并记一条 note（该 note 随注入段的「采集记账」小节上浮，不额外发日志）；越界检查此时以该目录为基准（`chain[0].dir`，退回 `cwd`）——否则那份项目文件按定义就是「越界」，永远读不到（`runner/lib/agents-md.js:225-226, 286, 289-291`；越界检查本身在 `runner/lib/agents-md.js:317`，而 `runner/test/agents-md.test.js:384-395` 钉的是 resulting 链与那条 note）；只注入**文件原文**（不解析/不改写）；两个上限是**两种不同的机制**：单文件 16 KiB ⇒ 只截那一份并追加 marker，逐字发射为 `[已截断：原 N 字节，仅注入前 M 字节；看全文：cat <path>]`，N 是原文件真实字节数、M 是实际注入的字节数，命令可直接照抄，模型据此自己去取全文而不是猜一个 `head -N`；切在 UTF-8 字符边界上，不产生半个字符（`runner/lib/agents-md.js:96-100, 371-380`；`runner/test/agents-md.test.js:148-162`、`:246`）。全链 48 KiB ⇒ **内层**那些条目**整份**不注入、逐份挤掉（`blocks.pop()`，每份各记一条点名被挤掉者是谁的 note）——**不是**把内层截一半——平台节保持完整（`runner/lib/agents-md.js:392-398`；`runner/test/agents-md.test.js:259-274`）。只有「单份就超全链上限」时才转而把那一份自己截断并另记 marker；该情形默认常量下不可达（16 KiB < 48 KiB），只能由单测的 `limits` 触发（`runner/lib/agents-md.js:399-408`）；任何读取失败降级为跳过 + note，**绝不让 run 失败**；**参数形态不对也照样降级而不抛**——`cwd` 不可用（非字符串 / 空串）⇒ 链为空、什么都不注入（`blocks: []`、`totalBytes: 0`、`subdirHints: []`）并记一条 note（`runner/lib/agents-md.js:224, 275-282`；`runner/test/agents-md.test.js:448-468`）；`home` 不可用 ⇒ 只按 `cwd` 采集，那一节是 `scope=project`、既没有平台节也没有跨项目节，同样记一条 note（`runner/lib/agents-md.js:225-226, 287-288`；`runner/test/agents-md.test.js:470-481` 钉降级，`runner/test/agents-md.test.js:490-493` 钉 resulting `scope = project`）；[measured] 在这层降级存在之前，`collectAgentsMd({})` / `{cwd}` / `{home}` 全都抛 `The "paths[0]" argument must be of type string`（`runner/test/agents-md.test.js:431-432`），而这次采集在 `startRun` 里、`runToolLoop` **之前**，那个抛等于让 worker 进程死 → requeue → attempts exhausted，而根因只是一个参数形态不对；渲染禁时间戳/run id/generation（system 是 prompt 缓存的稳定前缀），无约定文件时注入段为空串（`system` 逐字节等于原值）。记账走现成 IPC `MSG.LOG`（info，文件数/字节/截断），**不新增事件类型**；本单**不改 jail 读写边界**（当时 #259 仍独立——它已于 261116 落地，只动读侧，见下面第 3 条）。去重按**内容哈希、不按路径**：键是对文本只做三种规范化之后取 sha256（剔前导 BOM、`\r\n` → `\n`、裁首尾空白），而存下来的 `blocks[].text` 仍是文件原文、一个字节都不改（`runner/lib/agents-md.js:192`）。少了这层规范化，两份只差一个 BOM 或行尾风格的文件会把同一段规则注两遍、而 `notes` 仍为空——代价只体现在 token 上，从不出现在告警里。判据：`runner/test/agents-md.test.js` + `runner/test/system-prompt.test.js` 的两条接线锁。⚠ 运维坑与 5b 同型：逻辑全在 worker 进程里 ⇒ 改动要重建 FDE 镜像并 `docker rm -f` 让 reconcile 重建。
   - **为什么是宿主注入（方案对比）**：「在 system prompt 里写一句、让模型自己去读」是被**实测**判掉的，不是凭口味——86% 的 run 压根没读，读了的多数还拿 `head -N` 截断（证据在 `docs/design/user-space.md` 的 AGENTS.md 读取实测一节；真正要紧的那条「收工即提交」在第 53-54 行，正好被 `head -50` 切掉）。「只注入索引」保留的正是同一个失败模式，所以它只作为选定方案的**一个子集**存活（子目录索引 + 那句提示）。选的是：run 启动时读链、把正文放进 `system`——确定性、零额外轮次、**不会被折叠掉**、不动 jail。这单真正反转的判断是「下发了 ⇒ 读了」：现在是「注入了 ⇒ 读了」。
   - **成本（诚实口径）**：平台节 ≈ 9 018 B = **4 081 tok**，现网唯一一份项目节 ≈ 911 B = **423 tok**（引擎自己的估算器）⇒ **每轮 ≈ +4.5 k tok**，把 `system` 从 2 938 tok 抬到 ≈ 7.4 k（约 2.5×）。对门户最小的合法上下文窗口（65 536 ⇒ 预算 ≈ 42.6 k）而言约占**预算的 10%**；在生产 512 k 窗口下可忽略。provider 实际计费通常低于名义估算 [unverified]，而且**注入后 `cacheRead` 如何变化未测** [unverified]——`system` 仍是缓存稳定前缀（`markStablePrefix`），run 内逐字节不变、文件不变时跳 run 也稳定，这正是禁时间戳的原因。真实的净增只落在今天什么都没读的那些 run 上。
   - **安全口径到底是什么**：注入**不新增**可读面——这些文件本就在用户自己的容器里、agent 本来就能 `cat`（shell 不设 jail，见 `runner/lib/shell-tools.js` 头注）；注入是把「能读」变成「一定读」。**真正被抬高的是权威级**：进了 `system` 的内容比工具结果更有分量，而 clone 来的仓库自带的 `AGENTS.md` 属**第三方内容**，即提示注入载体。缓解就是本条已有的那几条：平台节不可被覆盖、冲突以它为准，每一块都标了来源路径让模型能分辨是谁在说话。只认文件名 `AGENTS.md`（不扫内容、不递归乱找），`maskedPaths` 与注入无关（不经过文件工具）。
   - **明确不做**：不注入 `~/.erix/ports.json`（动态清单，体积小、按需读——另开一片：同源但不同风险）；不支持 `CLAUDE.md` / `.cursorrules` / `README` 别名（每个别名都是真相源的另一个入口，收益不明）；不递归扫全项目找 AGENTS.md（成本无界——只做祖先链 + 一层子目录索引）；不改 jail 读写边界；不新增事件类型、不新增错误码、零 DDL（`docs/data/schema.sql` 与 `deploy/migrations/` 未动）。**也不做 env 开关**——这是策略不是运维参数（与 runner system prompt 同一口径）：要关就回滚这一个接线点（`runner/worker.js:547-561`）。
3. **tools / executeTool**：`createJail`（jail 根 = `run_start.cwd`，即项目目录；本站自己的宿主边界，ADR-009。**issue #259 起读边界 = 项目根 ∪ 只读例外** `platformReadExceptions()` = `$HOME/AGENTS.md` 与 `$HOME/.erix`，**可写边界不变**（`writable: [cwd]`）——例外只进 `assertReadable`，`resolve` / `resolveForWrite` 的严格语义逐字保留；`..` / symlink 在 realpath 后才判前缀，所以例外不能借它走出清单；**例外根自己也走同一个归属判据**（261116 返工，审计 LOW-1：条目 realpath 后必须仍在声明它的目录之内，否则丢弃形同不存在 + `warn` 点名两个路径，**但不许因此让 jail 构造失败**；家目录内的合法重排仍可读）；`maskedPaths` 在例外内继续生效）+ `createStationFileTools`（**issue #228 起**：对 `createFileTools` 做薄装配；⚠ **erix-agent 0.35.0 起那个工厂来自本站收编件 `runner/lib/vendor/erix-file-tools-0.34.0.js`**（v0.34.0 逐字），谓词入参不变 ⇒ 本段口径逐字不变，原因与代价见 **§1.4**；工具面 = **`readFile` / `searchText` / `tree` / `edit` / `writeFile` 五个**，不暴露弃用别名 `rg` / `grep`；边界谓词 = 调用方谓词 ∧ ¬遮蔽（`maskedPaths`，只挡读）∧ jail 谓词，**相与不是替换**——#259 的例外只放宽 jail 那一项，既不能翻调用方谓词也不能让遮蔽失效）+ `createShellTools` + `createNotesTools` + `createToolRegistry`（file + shell + note 三组工具，PR #74 / issue #72）；`executeTool` 外包一层审批钩子（§10）与工具事件上报。code-server 清退（issue #71）后，容器内「跑命令」职能由 **shell 工具**承接（issue #72，PR #74）。
   - **工具文案的边界口径 = 项目目录（`run_start.cwd`），不说 worktree**（issue #887）：`shell` 的 `description`、`cwd` 参数说明与三条校验报错都是**模型可见的行为边界指令**，D8 修订（附录 A.1）后隔离单元就是项目目录，文案再说 worktree 等于让模型守一条不存在的路。**`createShellTools({ worktreeRoot })` 的参数名保持不动**（值一直是项目目录；改名动调用方，属契约面）。字面期望钉在 `runner/test/shell-tools.test.js`（`#887` 那格）。
   - **文件工具语义口径**：`readFile` **有界读**（单次默认 ≤ 262144 字节，行窗口流式；`ERIX_FILE_READ_MAX_BYTES` 可覆盖，本站**不注入**）、`searchText` 的 `mode` **必填**（`literal` / `regex`，无默认不猜）且默认跳过 `node_modules` / `dist` / `build` / `target` / `vendor` 与点目录（排除账在结果尾部 marker + `metadata.searchSkipped`）、`edit` 只做逐字节精确匹配（第二个写工具，写边界与 `writeFile` 同一个 jail `allowWrite`）；**`tree` 的根标签由本站在装配层归一成 `./`**（`''` / `'.'` / `'./'` 含尾斜杠变体 / 缺省 / `null`，以及解析后就是根的写法；上游只给 `path === "."` 这一种 `./`，其余给工作目录 basename，而真机上模型会把该标签拷回去当下一次 `path` 并 ENOENT——#228 真机验收踩到，#64 语义靠本收口保住；只改根标签，条目与 marker 不动；**上游侧已提单（erix-agent #215），修好后本收口可撤**）；越界 / 非可写 / 遮蔽路径返回 `错误：…被宿主边界拒绝：…` **文本结果**而非抛异常。`judge.writeToolNames` **不显式传**（0.18.0 默认 `["writeFile","edit"]` 已与本站工具面一致）。
   - **`maskedPaths` 到底遮什么、遮不到什么**（issue #231，工单 fix-261115-02；完整口径与理由在 **§17.1**，本处只放接线事实）：名单的**单一真相** = `runner/lib/file-tools.js` 导出的 `STATION_MASKED_PATHS`（`.env*` / `.git/config` / `.npmrc` / `*.pem` / `id_*`），`worker.js` 把它**同时**传给 `createJail({…, maskedPaths})` 与 `createStationFileTools({…, maskedPaths})`——**两处都得传**：jail 是宿主边界（它的根是 realpath 过的），装配层那份是它的入参谓词（契约用例 `file-tools-contract.test.js` 钉的就是装配层这道）；只传一处 = 另一处的单测照样绿，而生产链路里那道闸是死的（#231 的病根正是「能力与单测都在，装配点 0 引用」）。条目分两类，**深度语义不同**：含 `*` / `?` 的**名字模式**按路径段匹配 ⇒ 任意深度命中；**前缀条目**只挡那一个路径（`sub/.npmrc` 不挡）。遮蔽**只作用于读谓词**（`writeFile` / `edit` 照旧能写），且不挡 `shell`。判据：`runner/test/masked-paths.test.js`。
4. **store**：IPC 版 HTTP adapter（§9），`runId` = `run_start.run_id`（portal 生成的 UUID，规格 §9.3-3）。
5. **resume**：`run_start.resume === true`（即 `attempt > 1` 的 re-claim）时传 `resume: true`（引擎从 checkpoint 恢复，跳过已执行工具——`executedToolIds` 去重，erix-agent 0.18.0 `loop/orchestrator.js:1770-1782` / `resume-manager.js:260-264`）。resume 时 adapter 先经 U9 读回当前 checkpoint 的 `revision`，本地计数从 `revision+1` 续起（§9.5），避免新 worker 从 0 起计被 CAS 误拒。
5b. **恢复语义：挂起工具不再自动重放**。此前本站从未传 `replayPolicy` ⇒ 吃的是引擎默认 `"always-replay"`（`orchestrator.js:558`）：**「有 `tool_use`、无 `tool_result`」的挂起工具会在 resume 时从头再执行一遍**。真机：一条 `sleep 360` 的 shell 被杀后同 `call_id` 在 `run_events` 里出现 3 条 `tool_use`。⚠ 旧文档那句「副作用工具按 tool id 幂等」**只解决了记账不重复，没解决外部副作用**——`kill` 旧进程 / 重启 backend / 重跑测试这类非幂等命令每轮真的再掠一次桌。现改为传 `replayPolicy: 'per-tool-declaration'`（取值校验 `:634-635`，写错字面量直接 TypeError，不会静默退化）：
    - **引擎行为**（`orchestrator.js:2565-2620`）：挂起条目的 `replay` 不是 `"safe"` ⇒ **不调 executor**，而是合成一条 `is_error: true` + `executionStatus: "interrupted"` 的 `tool_result`（正文附已归档的部分输出）**并发一条 `tool_replay_decision_required`**（`requiresHostDecision: true`）。**引擎自己不重试**——是否重跑交还给模型（模型看到那条解释后可以自己再调一次，那是**新的** `tool_use`，不是重放）。
    - **本站工具面**：`shell` 显式声明顶层 `replay: 'unsafe'`（引擎读工具对象**顶层**，不是 `inputSchema`；`:707-715` 会把它从送模型的定义里剥掉 ⇒ 提示词零漂移）。上游 0.18.0 的 5 个文件工具**一个都没标** `replay`，而判据是 `definition?.replay === "safe"`（`:1781`）⇒ **未标注同样算非 safe ⇒ 文件工具挂起时也不重放**，本站不替上游代签「重放安全」（写文件幂等，少跑一次比多跑一次安全）。本仓**不升引擎**（仍 0.18.0）。
    - **对用户可见的呈现**：一条**中性**分隔行「工具执行被中断，未重放，由模型决定是否重试（shell）」＋ 成对的那条工具卡片亮成 `✗`。走 `onSep` 分隔行、**不走 `.syserr`**（“没重放”不等于失败：引擎只是把选择权交回模型），也不新增 UI 结构。该事件已进历史回放白名单，**实时与刷新后两种可见性一致**（portal.md §5.3 第 15 行 + §4.4a）。
    - **⚠ 运维坑**：本选项在 **worker 进程里**，旧 FDE 容器不重建就还是旧默认 `always-replay`（`ensureFdeContainer` 不检镜像漂移，§8.17 先例）⇒ **必须重建 FDE 镜像并 `docker rm -f` 让 reconcile 重建**。另：引擎**快照里已记的 `replay` 值优先于当前工具定义**（`:1775-1777`）⇒ 将来把某工具改成 `replay: "safe"` 对**存量挂起快照无效**，要翻案得同时动本选项。
6. **回调**：`onEvent / onDelta / onReasoningDelta / onToolCall / onJudge` 全部桥接到 IPC `event`；**`onUsage` 不产 IPC `event`**——其值随 U2 终态载荷上报（含 usage，§7.6）；`onPersistenceError` 记日志（store 内部已重试，最终失败会以 `checkpoint_failed` 抛出）。**usage 双源去重**：`onEvent` 里的 `usage` 类事件与 `onUsage` 都可能出现 usage——**记账以 `onUsage` 为准**（随 U2 终态载荷 `usage` 上报 → `usage_ledger`，§4.2）；`onEvent` 的 `usage` 类事件仅实时展示、不产生第二条记账。
7. **signal**：worker 持有 `AbortController`，IPC `abort` 时触发。
8. **reflection**：显式传（不依赖 `maxRounds>=16` 的默认开启，§1.3 硬注意-3）；`wrapup` 显式传（对话型宿主参照 host-upgrade-guide §1 touwaka 的先例评估 `wrapup: false` ⚠️）。
8e. **引擎提示词下发通道 = ticket `run.engine_prompts` → `RUN_START.engine_prompts` → 引擎 `config`（工单 261215-01 / issue #1177 片 B）**：管理台的 7 个引擎提示词（judge 5 段 + 摘要器 2 段）从 DB 经**认领 ticket** 下行到引擎，与 `agents_md` 完全同路。一行说清通道：ticket `run.engine_prompts` → `RUN_START.engine_prompts` → `config.run.reflection.judgePrompt`（5 键 `system`/`intro`/`instruction`/`direction`/`appendix`）/ `config.folding.context.summarizerPrompt`（2 键 `system`/`promptGuide`）；**空 ⇒ 键不出现** ⇒ 引擎逐字节保留内置提示词。portal 侧 `resolveEnginePrompts`（`portal/src/platform-prompts.js`）复用 `readRow`/`resolveFromRow`（不复制 SQL），按工位属主 `users.locale` 渲染 `{{language}}`，返回 `{judge?, summarizer?}` 且**只含非空键**；两组都空 ⇒ `{}`，读失败 / 无行 ⇒ `{}` 并 `log.warn`——**永不抛、绝不阻断 claim**（抛出去会把 run 卡在队列里）。`assembleTicket` 只在对象非空时写 `run.engine_prompts`（与 `agents_md`/`locale` 同一纪律：空 ⇒ **整个键不出现**，ticket 形状逐字节不变）。agentd 的 `runStart` 白名单**只在它是非空对象时**才透传。worker 从 `RUN_START` msg 里**解构**取 `engine_prompts`（**用解构不用点号直取**——`runner/test/agents-md.test.js` 钉了一条点号形态的源码锁），每组过「非空纯对象」守卫后**只在非空时**展开进 config（`reflection.judgePrompt` 裸引用——reflection 块从不被 `new Function` 求值；`context.summarizerPrompt` 用 `typeof` 守卫——`#392:context-strategy` 块**会**被 `compact-knobs.test.js`/`fold-strategy.test.js` 用 `new Function` 求值，裸引用会 `ReferenceError`、且会破它们那条三键 `deepEqual`）。`summarizerPrompt` 已补进 `runner/lib/compact-knobs.js` 的 `COMPACT_CONTEXT_KEYS` 白名单（不补 ⇒ `assertCompactContext` 当 `unknown context option` 拒掉），并带与引擎 `assembly-validators.js:212-231` 同口径的形状校验（必须纯对象；键只许 `system`/`promptGuide`；值必须非空字符串）。判据：`portal/test/claim-engine-prompts.test.js`、`runner/test/agentd-engine-prompts.test.js`、`runner/test/engine-prompts-injection.test.js`、`runner/test/compact-knobs-summarizer-prompt.test.js`。
8f. **judge 的 `done` 对宿主意味着什么——是一条意见，绝不是终态事实**（消化自 2026-10-20 那份对 judge 分析件的独立复审件——一份带日期的文档，已从本仓库删除；那份复审的引擎行号全部钉在 erix-agent 0.21.0 / station 0.1.17，已过期——本站现 pin **0.40.1**（`package.json:49`、`runner/package.json:11`）[实测]，下面留下的每条都按今天的树重读过）：
    - **中途的 `done = true` 什么都不会停。** 引擎放行那次被审计的工具调用、循环继续；`judge_done` 只在无工具的 `end_turn` 生效，所以工具还在跑时出现的「目标已达成」按设计就是建议，不是停止。代码一句话说清了（`runner/worker.js:1430`：软提示，既不硬断 run 也不改 `termination`），开关是 `runner/worker.js:1436` 的 `judgeDoneAdvisory: true`（上游缺省不开，`runner/worker.js:1428`；本站开它、且故意不给 env 旋钮的决定记在 `runner/worker.js:1431`），钉子是 `runner/test/judge-done-advisory.test.js`（4 例，走真实 `runToolLoop`）。
    - **每一块界面都要把词分开**：`executed` 指*这一次工具调用被放行*，不是「任务完成」；`done = true` 指「评审认为目标已达成，**未经独立核验**，且 run 仍在执行」；工具审计动作 / 目标判定 / 方向是三个轴，**不是**三个互斥状态，`extensionAction` 抢到显示优先权也绝不能被读成「工具已执行」——执行事实看 `tool_result` 卡。终态只由 `run_end` 驱动（§7.6；portal.md §5.3 第 13 行）。
    - **本站没有任何东西被独立核验过**：本站从不传 `finalGuard`（`runner/lib/engine-notices.js:144-145`，告警文案自己在 `:159` 又写了一遍，由 `runner/test/engine-notices.test.js:101-102` 钉住），所以 `verification.status` / `final_guard.action` 这两个字段存在本身不等于 guard 接过线——把结论呈现成「未经独立核验」，别暗示跑过校验。
    - **注入的那一行带 `meta.source === 'judge-control'`**，portal 把它从会话正文里剔掉（`portal/src/session-view.js:105-121`，由 `portal/test/session-view-judge-control.test.js` 6 例钉住），且**逐条消息判、不按整行判**（`…:control:forced-final` 那一行里既有注入指令，也带真终稿）。要给投递额度加限制的人因此要注意：**别拿这个共享 marker 数额度**——引擎看到的 id 是 store key = `transcriptKey` = `session_id`（§6.3-4、portal.md §5.3 第 15 行），所以按 marker 数的「每 run 两次」实为整个会话终身两次 [推断]，而闭包计数器每次 worker 恢复都静默归零 [推断]。
    - **明确不做**：不给「`done` 之后这条 run 还能花几轮」定硬上限；不声称一句软提示能确定性地消灭多余轮次；行为收益（省几轮、省多少 tokens）从未在真机量过——2026-10-20 的证据只是源码复证 + 离线 fake-provider 探针 [未验]。
8c. **折叠摘要的两条死线显式传 60s / 300s**（工单 261204-03 / S3c）：`config.folding.context` 里 `summarizerTimeoutMs: 60000` + `summarizerBudgetMs: 300000`。为什么破例（本站口径本来是「省略 = 用上游默认」）：上游缺省是单发 30s（`provider-summarizer.js:170`）+ 整步 30s（`fold-llm.js:618`），而这两条是**首发与超窗重试共享**的一条死线 ⇒ 大折叠在重试那一发只剩 7–9s，摘要器写不完；0.35 起摘要器失败是**终态错误**（不是降级）⇒ 整条 run 死。实测两次同一 runId：`fold summarizer timed out after 7569ms` / `9081ms`。上游 `scripts/fold-e2e.mjs` 出于同一原因也显式写这两个值。代价：单次折叠最坏 30s → 300s（只在真折叠时发生）。判据：`runner/test/fold-strategy.test.js` 的 `#261204-03` 格。
 8d. **recall 能力：`recall_read` 恒挂、`recall_ask` 与端口同生共死；端口从容器 `config.json` 的 `fold` 槽取（工单 261204-09 / S6 + 261204-10 / S6b）**：erix-agent 0.35+ 把回忆能力拆成两个**必须宿主显式挂载**的工具（都不在默认工具面）——`recall_read`（`createBuiltinRecallTools({ readLedgerRows })`，**零模型成本**的确定性回账本）+ `recall_ask`（`createRecallAskTool({ readLedgerRows })`，回忆子代理，**一次调用至多 `maxToolCalls + 4` 次模型请求**）。挂载面（261204-10 改）：`recall_read` **恒挂**（零模型成本、只依赖 `readLedgerRows`）；`recall_ask` **只在端口真接上时才进工具面**——引擎口径是「端口不给 ⇒ `recall_ask` 返 `status:"unavailable"`」，端口缺席还挂工具等于给模型一把**永远失败的**工具：白占工具位、还诱导它去调 ⇒ **工具与它的依赖同生共死**。执行侧的路由集也从 `schemas` 推出（名字不在已挂的面里就不走 recall 分支），不存在「没挂但能被执行」的第三态。`readLedgerRows = () => store.load(transcriptKey)`（store 返回的就是折叠后的账本行数组）。装配走 `runner/worker.js` 导出的纯函数 `buildRecallAssembly`（不起真容器即可单测，判据 `runner/test/recall-wiring.test.js`）。四条纪律：① **端口 `capabilities.ports.recallProvider` 用 `fold` 槽，且端口从容器 `config.json` 的 `fold` 槽取**（261204-10 改源）：`fold` 槽**不在心跳下行里**（`runner/lib/llm-models.js` 的 `parseHeartbeatModels` 只遍历 `main`/`embedding`/`vision` ⇒ `msg.models?.fold` 恒 undefined），**但在 `config.json` 里**（portal `src/materializer.js` 的 `renderConfigJson` 把 `slots: { default, audit, fold }` 物化进 `<home>/.erix/config.json`，worker 读的就是这个文件）⇒ 正确取法是调用点 `await modelProvider.resolve('fold')`（与主 provider **同一个 provider 实例、同一个文件**，不是 `msg.models.fold`），端口再用 `createOpenAIProvider({ endpoint, apiKey, model, timeouts })`——与主 provider **同一条构造路径**，三个入参全取自 fold 槽自己那一行（不从主 provider 借 endpoint/apiKey）。`resolve('fold')` 抛错（缺槽 / 文件不存在 / JSON 非法；`runner/lib/model-config.js` 缺槽即抛、**绝不回落 default**）是**正常形态**（旧容器、手改文件都可能没这一格）⇒ 调用点包 `try/catch` 只置 `undefined`：**不抛到 run 层、不新增事件类型、不刷 LOG**（可选能力，缺了不算错），也**绝不拿 main 顶**（决策：`recallProvider` 无主 provider 兜底）。端口只在真取到时才写 `capabilities.ports.recallProvider`；取不到 ⇒ 不写该键、也不挂 `recall_ask`。② **`recallTimeoutMs` 写死 `60_000`**（与 `summarizerTimeoutMs` 同族：不给的话引擎不注入 ⇒ 走「每次子调用不带超时」）；回忆子代理「单次调用做几次工具检索」那一档 context 键（工单 261204-12）**不暴露、走引擎缺省 6** ⇒ 本站不传该键，换算 `maxTurns = maxToolCalls + 4` ⇒ 一次 `recall_ask` 至多 6 + 4 = **10 次模型请求**。四条理由：① 它是**策略参数**（子代理检索深度）而不是运维参数——与「策略与折叠参数不是运维参数，不许加 env 旋钮」那条既有纪律同族，FDE 管理员没有信息去判断「我这个工位该 grep 几轮」；② 它曾是一格 runtime setting，但 portal 的 runtime setting **没有到 runner 的下发线**（现有五格都是 portal 自己的旋钮；runner 面旋钮的唯一既有通道是 provisioner 建容器时注入 env）⇒ 管理台里「看得见、改不动」、hint 自己写着「改它不产生实际效果」——**摆一个假输入框比不露更糟**，那一格已删（portal.md §4.21 现为**二十二格**）；③ 它不是好的成本杠杆：6→4 只省 20% 请求，代价是回忆质量下降，真要省成本该换 fold 模型槽或干脆不挂 `recall_ask`；④ 旧默认 4 是拍脑袋定的成本上限，**没有任何测量支撑**，既然不暴露就没理由偏离上游缺省。（已删的那格在 portal 侧的常量/parse/validate/registry 条目与本文上面的描述一并撤掉；`#392:context-strategy` 段与 `runner/lib/compact-knobs.js` 的白名单都不留这个键。）③ **审查 run（`RUN_REVIEW_ONLY=1`）连工具带端口带 context 键一起不给**（与只读三件套同一条隔离纪律），且**连 `resolve('fold')` 都不调**（不碰 config.json 的 fold 槽）——调用点真跑已有桩 modelProvider 判据（`runFoldSlotCallSite`，`recall-2`/`recall-3c`）。**`record.recallEvidence` 不接**：它是轮记录里的字段（非 store 层）、引擎零读者、宿主无注入点，落账只能 merge record ⇒ 违反「`transcript_rounds.record` 全量原样」红线；代价：`recall_read` 的 `evidenceRef` 回验只在拿到 ref 那一轮可用。
8b. **转向（steer）：`onRound` 里 abort，不在别处**（issue #370）。IPC `steer_arm` 只置 `steerArmed = true`；`runToolLoop` 多传一个 `onRound: () => { if (steerArmed && !signal.aborted) abortController.abort(); }`。
    - **为什么偏偏是 `onRound`**（erix-agent 0.25.0 源码实证；行号请按当天实际安装版本重核）：`onRound` 是**被 `await` 的**，且**在本轮 transcript 落库之后、`round_end` 之前**才响（`src/loop/orchestrator.js:4342`）；而轮循环**圈顶先查一次中止**（`:3722`，PR #291 必修 1 的原文：「本轮已跑完的记录照旧落库，只是不再为它发起下一轮请求」）。一「轮」在本引擎里 = 一次 provider 调用 + 它的工具调用执行 ⇒ 在这里 abort 拿到的正是「当前 assistant 轮的工具调用全部跑完、下一次 LLM 调用之前」，**与 pi 对 steer 投递点的定义逐字重合**（`pi-agent-core` `agent-loop.js` 在每轮工具执行完后 poll `steeringQueue`）。**上游零改动**：不需要 erix-agent 加 input port。
    - **两条引擎红线**（都踩过坑，别再踩）：① **抛错不是控制流**——#173 起观察者回调抛错只记一笔诊断、run 继续（`onRound` 尤其如此），要停只认 `signal.abort()`；② **不得在 `onRound` 里 park 等下一条输入**冒充 input port——`onRound` 被 await，park 住就静默卡住 run，拿 90s 租约（§6.1）与 F6 静默看门狗（#288 `watchdog_silent`）冒险。所以本回调**同步返回、零 await**（有源码级用例钉住，`portal/test/queued-inputs-wiring.test.js`）。
    - **每个 run 必须复位标记**：worker 进程被 agentd 复用给下一个 run（再次 `run_start`），`steerArmed` / `steeredThisRun` 漏复位 = 上个 run 的转向把下个 run 也停了。
    - **终态呈现**：abort 之后引擎上抛 → §6.3-9 的 `buildFailureEnvelope({err, aborted, steered})` 给 `termination` 补 `detail: 'steered'`（**`reason` 仍是 `aborted`，绝不新增 reason**——值域由引擎定义，portal.md §5.3 的向后兼容红线）。前端据此把终态行保持中性并抑制「重试上一条」（用户已经转向了，重试是倒退）。
    - **⚠ 运维坑**（与 5b / 1b 同型）：本逻辑全在 **worker 进程**里 ⇒ **必须重建 FDE 镜像并 `docker rm -f` 掉全部 `fde-*` 容器**才生效；旧容器收到 `steer_arm` 会当成未知 IPC 类型忽略 ⇒ 症状是「按了转向，run 照跑到自然结束，转向的话在终态后才发出」（功能退化，不报错）。
9. **结束**：resolve → `run_finished {ok:true, termination, usage, rounds, final_text}`；reject → `run_finished {ok:false, termination, error, usage, rounds}`，**`termination` 原样透传引擎挂在错误上的对象**（issue #212：引擎的失败/中止走 `fail()` 抛异常，`annotateTermination` 把完整 termination 塞进 `error.termination`——`erix-agent/src/loop/termination.js:74-91`），引擎没给才回退 `{reason: aborted ? "aborted" : "failed"}`。**erix-agent 0.18.0 起（上游 #180）**：同一个错误对象上还挂与正常返回值同形的 `usage`/`rounds`，因此失败/中止分支也不再写死零值——`buildFailureEnvelope` 原样透传 `err.usage ?? {input_tokens:0, output_tokens:0}` / `err.rounds ?? 0`（引擎没挂时回退，不抛错）；`reason === "failed"` 的终局另带 additive 字段 `errorCode`（上游 #176，值域由引擎定义）。因此 `reason` 可以是 `failed` **或** `persistence_failed`（后者额外带 `operation`/`phase`/`sideEffect`：run snapshot / `markRunState` 没落盘，崩溃恢复可能重复副作用）。`error.code` = signal 已 abort → `aborted`，否则 `err.code ?? "failed"`；`error.retryable` = `err.retryable === true` 或码属上游可重试码集（`timeout` / `rate_limited` / `server` / `disconnect` / `checkpoint_failed`，见 portal.md §6.4；旧代码是只认两值的半截清单）。实现与单测：`runner/lib/termination.js` + `runner/test/termination.test.js`；竞态兜底（signal 已 abort 但引擎给兜底值 `failed` → 仍以 `aborted` 呈现，保住「停止」= finished 的既有口径）见 §5 终态与 `runner/agentd.js` 的 `state` 判定。（**已随 issue #1347 切片 B 退役**：erix-agent 0.42（上游 #1261 阶段 2-d）起引擎不再读写 run-state，`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四方法与六个 `/runstate*` 端点同批删除，`chat_sessions.engine_run_state` / `engine_run_state_status` 两列由迁移 `0077` DROP；`runs.run_state` 本身保留，只承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach`。）

### 6.4 异常路径（每步谁负责）

> 方案 B（同 run_id re-claim）下，崩溃（worker/agentd/容器/网络分区）统一走「release/reaper → re-claim → resume」，**不直接终态**；真正的终态由 `attempts >= max_attempts` 或非重试性错误触发（§6.5）。

| 场景 | 检测方 | 收敛路径 | 负责方 |
|---|---|---|---|
| claim 后准备工作失败（项目目录/fork） | agentd | `POST /release` → `attempts < max_attempts` 回 `pending` 重新被领（**attempts 不变**）；`attempts >= max_attempts` → `done` + runs `failed(max_attempts_exceeded)` | agentd 上报，portal 重排 |
| worker 崩溃（run 进行中） | agentd（`exit` 事件非预期码） | agentd `POST /release`（reason=worker_crashed）→ 立即 re-claim 同一 run（claim 时 `attempts++`，`resume:true`）→ 新 worker 从 checkpoint 续跑（§6.5） | agentd（release + re-claim） |
| agentd / 容器崩溃 | portal（心跳 3 次丢失 = 45s ⚠️） | `containers` 视 `exited`；租约 90s 到期后 reaper（A1/A2）：`runs.status='cancelling'` → queue `cancelled` + runs `finished`（aborted）；否则 `attempts < max_attempts` → claimed 行回 `pending`（**attempts 不变**）；`attempts >= max_attempts` → `done` + runs `failed`。容器重启（Docker `unless-stopped`）后新 agentd re-claim，`resume:true` 继续 | portal（reaper）+ Docker（重启）+ agentd（re-claim） |
| **stop 在 running 中 + 容器死（cancelling）** | portal（心跳丢失）+ reaper | 用户已 stop（`runs.status='cancelling'`）但容器死在 worker abort 之前：租约到期后 reaper **绝不回 pending 续跑**，直接 queue `cancelled` + runs `finished`（`termination.reason='aborted'`，A2）。这是「cancelling 收敛者恒为 runner」的唯一例外——runner 已死，portal 是唯一收敛方 | portal（reaper） |
| re-claim 双写防护 | portal | 旧 `claim_token` 失效 → 旧 agentd（若复活）任何写请求 `409 lease_lost` / 心跳 `lease_lost` → 本地 abort、丢缓冲与 spool | portal 强制 |
| 容器重建 | portal（offboarding/重建 workflow） | 旧 token 吊销、新 token 注入新容器；在跑 run 走租约到期 re-claim（同上）；**领取按 user_id 路由**（新容器同 user 可领，§4.2） | portal |
| 租约丢失后的旧 worker 副作用 | —（见 §6.5「副作用策略」） | DB 状态写被 fencing 拒绝；外部副作用（shell/网络/LLM）平台无法物理终止（原理四），由 attempt 边界 + 审计标记隔离 | portal 标记 + agentd 尽力 abort |
| stop 在 claim 前到达 | portal | **一步到位（#277）**：同一事务内 `runs → finished`（`termination.reason="aborted"` + `detail="cancelled_before_start"`）与 queue 行 → `cancelled`（清租约字段）；**不经 `cancelling`**——`cancelling` 的语义是「已执行过、正在等 worker 报终态」，而未被领取的 run 没有 worker 会去报（认领 SQL 排除 `cancelling`、终态只能经 U2 写、reaper 候选集也不含它，写进去就是永久卡死）。旧口径「runs → `cancelling` 后由 portal 直接收敛」已废（真机后果：20 分钟仍 `cancelling`、会话锁死），model.md §2.1 | portal |

### 6.5 崩溃恢复方案选择（issue #8）⚠️ 待决策者确认

> **必须先做一个明确选择**：租约过期后旧 run 怎么办。本文按 principles §3（容器是牲口、状态在中心）与既有 claim/lease/resume 机制倾向 **方案 B（同 run_id re-claim）**；方案 A 记录在案作为备选。

| | 方案 A：不自动 resume（新 run + `resume_from_run_id`） | 方案 B：同 run_id re-claim（**倾向**） |
|---|---|---|
| 崩溃后 | 旧 run 直接 `failed/container_exited`；用户新建 run 并显式带 `resume_from_run_id` | 新 agentd（或本地 agentd）re-claim **同一 run**，`resume:true` 续跑 |
| checkpoint 查询 | 需跨 run 读源 run 的 checkpoint（`WHERE run_id = resume_from_run_id`） | `WHERE run_id = $1`（同一 run），无跨 run 语义 |
| transcript resume 源 | 新 run 需把源 run 的 `transcript_rounds` 当自己 load 的输入 → adapter 跨 run 重映射 | `load(run_id)` = 同一 run 的 round，无重映射 |
| 事件/attempt 边界 | 新 run 新事件空间，attempt 语义弱化 | 事件、attempt、副作用全绑原 run |
| 审计 | 一次崩溃 = 两个 run（失败 + 新），需显式关联 | 一次崩溃 = 一个 run 多 attempt，按 attempt 记录 |
| UI | 会话里出现「失败 run + 新 run」两条 | 会话里一个 run，attempt 计数展示（「第 N 次尝试」） |
| 用户动作 | 需手动重发（多一步，易错） | 消息已入队，恢复自动、用户无感 |

**选择方案 B 的理由**：

1. **principles §3**：run 是「用户一次提交」的逻辑单元，容器是牲口；崩溃不应改变 run_id，只改变「谁在跑」。
2. **机制复用**：现有 claim/lease/`claim_token`/`resume` 本就为 re-claim 设计（§4.2 ticket 已有 `resume`）；checkpoint 单行-per-run、`transcript_rounds` `UNIQUE(run_id, round)` 都以 run_id 为键，方案 B 无需跨 run 重映射。
3. **容器崩溃场景天然是 B**：容器死时用户消息已在队列、无「用户新建 run」的机会窗口——必然仍要 re-claim 同一 run。方案 A 只在 worker 崩溃（agentd 存活）场景成立，两套恢复路径会分裂。

**对 run snapshot 查询契约的影响（方案 B）**：~~`loadLatestRunSnapshot(run_id)` 恒按本 run_id 单行读~~ ——
**该方法与 U9 已于 2026-11-17 随 #640 退役**，此段仅存档方案 B 当年的推理；U9 返回 `revision`，resume 时 worker 续用 `revision+1` 起计（§9.5）。若决策者改选 A，需引入 `runs.resume_from_run_id`（源 run），U8/U9 按源 run 读写 snapshot、`load/recall` 按源 run 读 transcript——为 A 预留的列**本期不落 DDL**，仅记录改选 A 时的迁移路径。

**对审计与 UI 的影响（方案 B）**：`run_queue.attempts` 每次 claim 递增；`audit_log` 记录 `run.claim` / `run.lease_superseded` / `run.attempt_exhausted`；UI 的 run 详情显示「第 N 次尝试」；`run_end` 事件 payload 带 `attempt`。**方案 B 的代价（A5 定稿）**：`runs.status` 在崩溃恢复期间**保持 `queued`/`running`**，**不**出现 `running ↔ failed(attempt)`——attempt 级失败只记 `run_queue.attempts` + `audit_log`，**不写 `runs.status='failed'`**；真正的 run 级终态 `failed` 仅由 `max_attempts` 耗尽（`max_attempts_exceeded`）或非重试性错误（`checkpoint_failed` 重试耗尽 / `rate_limited`，§9.2 / model.md §2.9）触发。

**租约丢失后的副作用策略（gap #8）**：

- **平台 fencing 只能挡「状态写」，不能挡「外部副作用」**——这是原理四的直接推论：shell/网络/LLM 调用发生在容器内、平台无网络/进程级强制手段，旧 worker 在分区期间可能继续产生外部副作用。
- 隔离手段（尽力而为，非物理保证）：① 双写防护（`lease_lost`）保证旧 worker 的事件/checkpoint/终态全部被拒，**不污染真相**（transcript/事件流只反映当前租约持有者的 attempt）；② 事件 `client_event_id` 带 attempt 前缀，新 attempt 的事件与旧 attempt 严格分界；③ portal 在 re-claim 时写 `audit_log`（`run.lease_superseded`），UI 标注「该 run 曾发生租约易主」；④ agentd 收到 `lease_lost` 后尽力 `SIGTERM/SIGKILL` 本地 worker。
- **不承诺物理终止旧 worker**（容器分区时做不到）；若容器本身已死（重建场景），副作用自然停止。方案 A 下「禁止自动 resume」的含义对照：旧 run 直接终态，不存在「同 run 旧 worker 与 fencing」问题，但代价是每次崩溃都要用户手动介入 + 跨 run checkpoint 重映射。

### 6.6 run 终态产物回收（issue #64 R1，v1）

**问题**：worktree 用完即焚（`cleanupWorktree`）+ run 数据目录终态 purge，agent 交付的文件产物曾只存活在聊天记录里（issue #64 根因 R1）。

**捕获时机与执行者**：agentd 在 **run 终态确认之后、清场（`cleanupRun` 含 run 数据目录归档）之前**捕获：

| 路径 | 捕获？ | 说明 |
|---|---|---|
| `onWorkerFinished` 且 U2 终态收敛成功 | ✅ | finished / failed / aborted（worker 自然收敛） |
| `onWorkerFinished` 且 U2 返回 `409 run_terminal`（幂等命中） | ✅ | 视为终态确认（同 run 重复收敛） |
| stop 路径 `onWorkerExit`（dropReason=`stop_request`/`stop_heartbeat`） | ✅ | 补报 aborted 的分支是终态；捕获完成后照常清场 |
| `lease_lost` / `revoked` / agentd shutdown | ❌ | 非本端收敛，run 可能由新租约续跑 |
| worker 崩溃 → `releaseAndRequeue`（resume） | ❌ | run 未终态，attempt 间项目目录本就保留 |

**捕获内容**（`runner/lib/artifacts.js`）：git 仓库（项目目录）→ `git diff HEAD`（含 staged）→ `diff.patch` + `git status --porcelain` 的 untracked（`??`，目录折叠递归展开）新文件快照；非 git 目录 → 全量文件清单（排除 `.git`/`node_modules`/`.notes`）。打包为单 tar.gz：`diff.patch` + `files/NNNNNN`（tar 条目名恒为短名，真实路径只在 manifest 内——读写两侧免 longname/pax 编码）+ `manifest.json`（`run_id / git / truncated / diff_bytes / files[{path,size,sha256,tar}]`）。文件快照累计上限 **20MB**（`ERIX_ARTIFACT_MAX_BYTES` 可调），超限截断并在 `manifest.truncated` 标记（不静默丢）。空变更（无 diff 且无新文件）→ 不上传，兼容现状（`artifacts` 表无行 = 无产物）。

**存放与上报**：agentd 经 U13（`PUT /api/internal/runs/:id/artifact`，body = tar.gz 字节流 + `X-Sha-256`）上传 portal；portal 校验大小上限 + sha + 归属（终态后租约已释放 → 不校验 X-Claim-Token），落盘持久卷 `ERIX_ARTIFACTS_ROOT/<runId>.tar.gz`（默认 `/docker/fde-station/portal/artifacts`——宿主与 portal 容器内**同路径**（bind mount），deploy-contract §2.2 ④；tmp + rename 原子替换），并写 `artifacts` 表一行（`kind='worktree_bundle'`、`manifest` jsonb——迁移 0005；`UNIQUE(run_id, kind)` 兜底幂等，重复上传 409 `artifact_exists` **不覆盖**）。

**取回**：`GET /api/runs/:id/artifact`（用户面，admin 或 run 属主，非属主 404 不泄露存在性）流式返回 tar.gz。**前端产物视图（R3）本期不做**，为后续项。

**失败语义**：捕获/上传失败**不得阻塞清场**——warn 日志 + 结果 `{ok:false}`，清场照常；上传 409 `artifact_exists` 视为幂等成功（不覆盖）。

---

## 7. 事件路径与 seq

### 7.1 端到端路径

```
引擎回调（onEvent/onDelta/onReasoningDelta/onToolCall/onJudge；同步 void，src/loop.js:1124-1126）
  │  <1ms
  ▼
worker 内存队列（client_event_id = run_id:attempt:计数；溢出走 spool，§7.5）
  │  IPC event（drain 循环）
  ▼
agentd 批量缓冲（250ms 或 2KB 先到者触发 ⚠️）
  │  POST /api/internal/runs/:id/events（at-least-once，无限重试）
  ▼
portal：事务内 chat_sessions.last_seq 逐条 +1 分配 seq
       → INSERT run_events（client_event_id 去重）
       → 提交后进程内 EventEmitter 广播
  │  SSE（id: <seq>；portal.md §5）
  ▼
浏览器 EventSource（断线 Last-Event-ID 补发，portal.md §5.2）
```

### 7.2 批量参数

| 参数 | 值 | 说明 |
|---|---|---|
| 时间窗口 | **250ms**（⚠️ 待决策者确认） | 到点即发，不论条数 |
| 大小窗口 | **2KB**（⚠️） | 累积 payload 字节到阈值立即发（delta 洪峰时实际批次间隔远小于 250ms） |
| 单批上限 | 200 条 / 256KB | 防单请求过大；超出切多批顺序发送 |
| 顺序 | worker 单 run 内严格按 `client_event_id`（`run_id:attempt:计数`）递增 | 引擎回调本身有序；批量不重排；跨 attempt 由 attempt 前缀分界（§7.3） |

### 7.3 幂等与 seq

- **at-least-once**：agentd 只有在收到 `200` 后才从缓冲确认删除；任何失败重试整批。
- **幂等键**：`client_event_id`（`run_id + ":" + attempt + ":" + 单调计数`，worker 生成）。portal 端 `INSERT ... ON CONFLICT (run_id, client_event_id) DO NOTHING`，响应 `stored` 为实际插入数；重复批次安全。
  - ✅ **已落地**：`run_events.client_event_id text` + `UNIQUE(run_id, client_event_id)` 已在 schema.sql（§3 run_events / model.md §1.12）；原「待补列」待办删除。
  - **attempt 前缀（issue #8，重启不碰撞）**：`attempt` = 本次 start 次数（claim 后 `run_queue.attempts`，经 ticket `run.attempt` / IPC `run_start.attempt` 下发）；`计数` 为该 attempt 内从 0 递增。re-claim 后新 worker 计数归零也不与旧 attempt 碰撞——否则旧 attempt 的 `run_id:0`、`run_id:1` 会被新 attempt 当重复丢弃。
- **只有 durable 档落库（issue #502）**：U3 的投递语义（at-least-once、`client_event_id` 幂等、批次 200 条、202/207 响应）**对全部档位不变**；变的是 portal 侧的落库面——`eventTierOf(type) === EVENT_TIER_STREAM` 的事件**不 INSERT、不分配 `seq`**，直接进 SSE（帧里**不带 `id:`**，免得浏览器把碎片记进 `Last-Event-ID`）。协议形状零变更：runner 仍然照发，`worker.js` 的 `client_event_id` 计数仍然逐事件递增，agentd 读的还是 `data.stored`。
- **seq 分配**：portal 在**同一事务**内 `UPDATE chat_sessions SET last_seq = last_seq + 1 ... RETURNING`（model.md §1.6），只对 durable 档逐事件分配；`seq` 因此**允许跳号**（碎片不占号 + 重复投递烧号），客户端不得拿跳号当丢事件；`UNIQUE(session_id, seq)` 兜底（schema.sql §5 run_events）。seq 只在 portal 产生——worker/agentd 永不自造 seq。
- **缺口检测（#502 后口径已改：跳号不是缺口）**：前端**不得**拿「`id` 跳号」当丢事件或重连触发条件——
  `seq` 现在只对 **durable 档**逐事件分配，碎片不占号、重投会烧号 ⇒ 跳号是**常态**（见 §7.3 上面那条）。
  真正的丢失信号只有两个：① portal 主动发的 `event: resync` 控制帧（补发前缓冲溢出，portal.md §5.1）；
  ② 浏览器 `EventSource` 自己断线重连（天然携带 `Last-Event-ID`，补发 `seq > lastEventId` 的全部事件）。
  重连游标用**本地已收到的最大 `seq`**（portal.md §5.1/#25 裁决）。portal 广播层仍按 seq 顺序推送（事务提交乱序时按 seq 重排后再发）。
- **断线重放**：portal 端语义已在 portal.md §5.2 定义（补发大于 `Last-Event-ID` 的全部事件）；容器侧 portal↔agentd 通道**无重放概念**——agentd 未确认的事件本地持有，重连后续传。
- **排序语义澄清（issue #8，解决「乱序不影响正确性」vs「严格递增」的矛盾）**：二者指不同的东西——
  - `seq` 是 **session 全局回放游标**：按**到达顺序**分配、**单调递增**（SSE `Last-Event-ID` 依据）、
    **自 #502 起允许跳号**（stream 档不分配 + 重投烧号，§7.3）——**「无空洞」已不是验收判据**；
    它不是 run 内逻辑顺序。
  - run 内**逻辑顺序**由 `client_event_id` 的 `(attempt, 计数)` 编码。
  - 「乱序不影响正确性」成立，因为：① 逐事件 `client_event_id` 幂等去重，重复/乱序到达不产生副作用；② 事件自包含（无位置依赖）；③ 投递纪律保证 attempt N 的事件在 attempt N+1 之前全部 200 确认或丢弃（§7.5/§7.6），DB 内不存在跨 attempt 乱序混合。「严格递增」只对 `seq` 游标成立，二者不冲突。

### 7.4 背压上限与应急持久化

| 环节 | 上限（⚠️ 待决策者确认） | 超限行为 |
|---|---|---|
| worker 内存队列 | 10000 条或 4MB | 溢出写入 **spool 文件**（§7.5）；drain 后优先补发 spool。**注意：这只是事件通道的应急缓冲，不是 transcript 副本**（D2' 纯 DB 不受影响） |
| agentd 每 run 缓冲 | 20000 条或 8MB | 超限同样落 spool；run 结束后 spool 重传完成才删除文件 |
| agentd → portal POST | 无限重试（§4.5） | 事件不丢的保证点；终态 barrier 见 §7.6 |

### 7.5 spool 契约（事件通道应急缓冲，issue #8）

> **P1 实现状态**：P1 为**内存缓冲**（固定窗口 + 退避重试，`runner/agentd.js`），**spool 落盘未实现**——本节落盘/fsync/`.ack` 游标/配额（`spool_full`）/启动扫描重传为 P2 契约；`runner/README.md` 与 `user-space.md` 的目录权限按契约先行保留。
>
> spool 是**容器本地投递缓冲**，不是真相（真相在 `run_events`，第③层）；不是 transcript 副本（D2'）。容器内路径与用户空间物化契约对齐——**见 `docs/design/user-space.md`**；本文按 `~/.cache/station/spool/<run_id>.jsonl`（= `/home/<user>/.cache/station/spool/`，映射宿主 `/docker/fde-station/users/<fde>/home/.cache/station/spool/<run_id>.jsonl`，HOME bind mount 持久卷）写死，最终以 user-space.md 为准。

| 项 | 契约 |
|---|---|
| 位置与持久卷 | `~/.cache/station/spool/<run_id>.jsonl`（每 run 一个文件；在 HOME bind mount 内，见 user-space.md §2.4），**必须落在持久卷上**——容器重建后 spool 不丢，新 agentd 可扫描重传 |
| 格式与 append+fsync | append-only JSONL（每行一个事件 `{client_event_id, type, ts, payload}`）；`O_APPEND` 写入，**每个批次 `fsync`（fdatasync）后再视为已持久**，防止容器/进程崩溃丢尾部 |
| ack 游标 | 每个 spool 配兄弟 `.ack` 文件记录「已 200 确认」的字节偏移/行号，ack 后 fsync；重启时从 ack 游标续传。**正确性不依赖 ack 游标**——`client_event_id` 幂等去重使「从 0 重传」也安全，ack 游标只是避免重复发送的优化 |
| 损坏检测与修复 | 扫描时逐行 JSON 解析；若末行不完整（撕裂写），**截断到最后一个完整换行**、丢弃残缺尾行（该尾行从未 ack，run resume 时从 checkpoint 续跑，丢失仅限崩溃 attempt 的流式事件，非真相）；记日志告警 |
| 配额与写满 | 每 run 上限（如 256MB）+ 每容器总上限（如 1GB，⚠️）。写满时：agentd 停止接收新事件（worker 内存队列继续吸收）；若内存队列也满 → worker 触发 `spool_full` 错误 → run 失败（`spool_full`，retryable）——**事件不静默丢，显式失败** |
| 重启扫描 | agentd 启动时扫描 `spool/` 目录：损坏修复（截断）→ 逐文件按序重传未 ack 行 → **在 claim/启动新 run 之前完成**（保证旧 attempt 事件先于新 attempt 进入 DB） |
| 删除时机 | 满足两个条件才删：① run 已终态（finished/failed/cancelled）② ack 游标到达 EOF（全部 200 确认）。终态 run 的 spool 由后台 sweep 定期清理；孤儿 spool（run_id 不存在/终态已久）同样 sweep |

> 与 §7.4 的边界：spool 只缓冲「尚未被 portal 200 确认」的**事件批**（第③层）；transcript（第②层）与 checkpoint 无本地副本（D2'）。spool 不落 DB（schema.sql §5 已注明「spool 非 DB 表」）。

### 7.6 `run_end` 唯一产生方、事件 batch ack 与 U2 终态 barrier（issue #8）

**`run_end` 唯一产生方（已定，A4）：portal 由 U2 终态合成。**

| 方案 | 说明 | 取舍 |
|---|---|---|
| (a) worker 经 U3 发 `run_end` 事件 | worker 把 `runToolLoop` 返回值作为 `type:"run_end"` 事件走事件批量上报 | 存在「`run_end` 事件先到、后续事件后到」的排序间隙；worker 在「发 run_end 后、U2 前」崩溃会留下无终态的事件 |
| (b) portal 由 U2 合成（**已定**） | worker 不发 `run_end` 事件；portal 在 U2 终态事务里**合成**一条 `run_end` 事件（新 seq，payload 取 U2 的 termination/usage/rounds/final_text） | 终态状态 + `run_end` 事件**同事务原子提交**，无排序间隙；`run_end` 恒为 run 内最后一条事件 |

选 (b) 的理由：U2 终态载荷本就携带 `termination/usage/rounds/final_text`（§4.2 U2），portal 合成只是把它写成一条带 seq 的事件；单写方、单事务，消除「事件在终态之后到达」整类 bug。worker 侧不再产生 `run_end` 事件（引擎返回值只喂 U2）。

**确定性 `client_event_id` 与 DB 唯一性（A4）**：合成事件的 `client_event_id` 固定为 `run_id:final:run_end`（与 worker 事件的 `run_id:attempt:计数` 命名空间不碰撞）。schema.sql 已有两条兑底：① `UNIQUE(run_id, client_event_id)`（同 id 重放用 `ON CONFLICT DO NOTHING` 去重）；② 部分唯一索引 `UNIQUE(run_id) WHERE type='run_end'`（`run_events_run_end_key`）——**即使 client_event_id 不同，每个 run 也至多一条 `run_end`**。

**U2 终态加锁顺序（A4）**：portal 在 U2 终态事务内按序执行——① `SELECT ... FROM runs WHERE id=$1 FOR UPDATE`（锁 run 行，串行化并发 U2 / reaper / release）；② 校验 `X-Claim-Token` 与当前 `run_queue.claim_token` 一致（或走 reaper 的 portal 收敛路径，见 §6.4 cancelling 例外）；③ 写 `runs` 终态（status/termination/usage/error/ended_at）；④ `run_queue → done`（或 `cancelled`）；⑤ 回写 `messages` + `usage_ledger`；⑥ 从 `chat_sessions.last_seq` 分配 seq 并 `INSERT run_events`（`type='run_end'`，`client_event_id='run_id:final:run_end'`，`ON CONFLICT (run_id, client_event_id) DO NOTHING`）。第 ⑥ 步的 seq 最大，使 `run_end` 恒为 run 内最后一条事件。

**事件 batch ack（U3）**：U3 响应 `200 {stored, seq_first, seq_last, stream_forwarded}`（最后一个键是 **#502 起 additive** 的计数）即「batch ack」= 该批事件已被 portal 受理。**#502 起「受理」不再等于「逐行落库」**：durable 档 = 已 INSERT 并分配 seq；stream 档 = 已转发给浏览器并进进程内累加器（不落库、不占 seq，因此不在此处获得持久性保证——它的持久性由**终态 `run_end` 载荷里的 `partial_text`**（形态 M：并进既有那一行，不新增事件行）或 `messages` 锚点兑现）。ack 语义（收到 `200` 才推进 spool 游标）不变。agentd 收到 `200` 才推进 spool ack 游标、从缓冲删除。

> **`stored < 请求条数` 有两种原因，别只解释成幂等命中（#502）**：
> ① **幂等命中**（传统含义）：批次里部分 `client_event_id` 已存在，`ON CONFLICT DO NOTHING` 跳过 ⇒ 仍 `200`、非错误；
> ② **stream 档成功转发也不计入 `stored`**：`stored` 的语义是**真落库行数**，而碎片根本不 INSERT ⇒
>   一个全是碎片的批可以 `stored: 0` 且完全正常。看它单独「比请求条数小」得不出任何结论，
>   **要区分两种原因就读 additive 的 `stream_forwarded`**（只数**真的被转发**的碎片；重复投递那批碎片会被
>   累加器的首次观测去重挡掉 ⇒ 它是 0，这是 #502 之后**唯一**剩下的碎片级去重信号，portal.md §9.4a）。
>   **runner 今天不读它**（`runner/agentd.js:725` 那条 debug 日志只报 `stored` 与 `count`），旧 agentd 不读它
>   也照旧工作 ⇒ **协议形状零改动**；写它只为把「为什么 `stored` 比条数小」在排障时能直接看出来。
>
> batch ack 是「已受理」确认（对 durable 档 = 已落库），**不是「已推送到浏览器」确认**——SSE 推送是 portal 落库后的派生动作（portal.md §5）。

**U2 终态提交 barrier**：agentd 在发送 U2 终态前必须满足：① 该 run 全部事件批已收到 `200`（batch ack 完成，含 spool 重传）；② 全部 store 调用（U5–U7 + run-state；**U8/U9 已退役，#640**）已完成。portal 端在 U2 终态事务内：置 runs 终态 + `run_queue → done` + 合成 `run_end` 事件（seq 最大）+ messages 回写 + usage_ledger。终态不可变；此后任何 U3/U5/U10/state 写 → `409 run_terminal`（§4.5；U8 已退役，#640）——即终态是「不再接受事件/checkpoint」的硬屏障。`run_end` 事件 payload 带 `attempt`（供 UI 标注第几次尝试）。

---

## 8. 打字机效果

### 8.1 分工

| 侧 | 职责 |
|---|---|
| 服务端 | **不逐字推流**：delta 事件走 §7.2 批量（250ms/2KB）；SSE 原样透传批次内事件 |
| 前端 | 收到一批 `assistant_delta` 后**本地逐字动画**（20–30ms/字 ⚠️）；动画队列积压超过阈值（如 200 字）自动加速/跳播追平，避免「模型已说完、屏幕还在打」 |

> 原理：人眼对 3–5 字/100ms 的平滑输出即感知为「实时打字」；服务端 250ms 批量引入的额外延迟被前端动画队列吸收，总流量下降一个数量级（delta 合并进批次）。

### 8.2 端到端延迟预算表（首字符到达眼球）

| 段 | 预算 | 依据 |
|---|---|---|
| 引擎 `onDelta` → worker 队列 | <1ms | 同进程函数调用（`src/loop.js:610` 回调） |
| worker → agentd（IPC） | 1–2ms | fork 通道，本机 |
| agentd 批量窗口 | 0–250ms | §7.2（平均 ~125ms） |
| agentd → portal POST | 2–10ms | 同宿主机（经 Traefik host:443 回环到 portal 回环 `127.0.0.1:8080`） |
| portal 落库 + 广播 | 2–10ms | 单事务 + EventEmitter |
| SSE → 浏览器 | 5–50ms | 内网/VPN |
| **服务端小计** | **≈140–320ms（p50 ≈ 150ms）** | — |
| 前端动画 | 20–30ms/字，队列自适应加速 | 视觉层，不阻塞后续批次渲染 |

> 对照「直推逐字」方案：首字符快 ~120ms，但 SSE 消息量 ×50（每字一条），DB 写放大同倍。**批量 + 本地动画是以 ~120ms 不可感知延迟换一个数量级的负载**，取舍成立 ⚠️。

---

## 9. store adapter 契约（HTTP 版，D2'）

### 9.1 TranscriptStore 方法 → internal 端点映射（0.14.0）

worker 侧的 `TranscriptStore` 实现 = **IPC client**（`store_request` → agentd → internal 端点）；agentd 是无状态转发（加 `Authorization` + `X-Claim-Token`）。0.14.0 仅 `appendRound` 与 `load` 必需；以下其余方法均是 Station 选择实现的可选能力，`loadRunStateStatus` 是宿主扩展而非引擎契约。（**已随 issue #1347 切片 B 退役**：erix-agent 0.42（上游 #1261 阶段 2-d）起引擎不再读写 run-state，`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四方法与六个 `/runstate*` 端点同批删除，`chat_sessions.engine_run_state` / `engine_run_state_status` 两列由迁移 `0077` DROP；`runs.run_state` 本身保留，只承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach`。）

> ⚠ **erix-agent 0.33.0（issue #530 / 上游 #838）对本表的两处事实变更（表体暂不动，理由见下）**：
> ① **`saveRunSnapshot` / `loadLatestRunSnapshot` 两行自 0.33.0 起引擎不再调用**（run snapshot 退役，
>    恢复只靠账本）⇒ 这两行、`ipc.js` 白名单、agentd 路由、portal internal 两个端点与
>    快照表当时是**死代码**（不报错，但无人调）。#530 拍的是 **D1 一律不动**（先摘申报、
>    本体另单收尾）⇒ **那条「另单」已经落地：issue #640 把两行、`ipc.js` 白名单、agentd 路由、
>    portal 四个 internal 端点与那张表（迁移 `0041` DROP）整条删掉了**。下面表体里那两行快照方法
>    因此**只剩历史**（保留是为了让旧日志/旧档案里的名字还能对上），不再是方法面。
> ② **上游契约套件里的能力名 `runSnapshot` 已删除**（现查 0.33.0 `test/contract/transcript-store.js`：
>    `OPTIONAL_CAPABILITIES` 只剩 `runState` / `runStateStatus` / `rawRows` / `fastPathProbes`）
>    ⇒ `runner/test/store-contract.test.js` 的 `optionalCapabilities` 已摘掉 `runSnapshot`
>    （再声明会撞「不在 OPTIONAL_CAPABILITIES 名单里」）；`runState` / `runStateStatus` 继续申报。
>    ⚠ 摘的只是**申报**，不是能力本身（见 ①：方法本体还在，D1）。

| store 方法 | IPC `method` | internal 端点 | 落库 | 幂等语义 |
|---|---|---|---|---|
| `appendRound(runId, record)` | `appendRound` | U5 `PUT .../transcript/rounds/:round` | `transcript_rounds` | `UNIQUE(run_id, round)`；body 带 `dedupKey`，portal 命中冲突 → `200 {inserted:false}`（对齐上游 dedupKey 语义：`src/store/file.js:51-56`/`167`） |
| `load(runId)` | `load` | U6 `GET .../transcript` | 读 `transcript_rounds` 按 `(round, append_seq)` 升序（#338 的真 keyset 游标 + agentd 翻页拉齐全量） | 只读；**返回前必须做读侧折叠**（`runner/lib/transcript-fold.js`，#351：上游 0.23 把消息行折回轮行是 **store 的 `load()` 职责**，引擎只 `foldLedgerMessages` 不做载体折叠） |
| `loadRawRows(runId)`（**#501**）| `loadRawRows` | **同 U6**（与 `load` 共用 agentd 的 `fetchAllTranscriptRecords`，无新端点）| 同上，但**不过读侧折叠** | 只读；**runner 侧调用者 = resume 的锚点探针**（`resume-manager.js:889-892`，在落盘行上找 `partOf` 首片行）——预写那半条（`append-user-turn.js:310-313` 的 MISS 分支，#714/#765 结清悬空 `tool_use`）跑在 portal 进程内、不经本文件 ⇒ 缺本 case 会落到 switch 末尾 `default` 抛 `unknown store method`（整次 resume 挂掉，比探针缺席更糟）|
| `recall(runId, from?, to?, pattern?)` | `recall` | U7 `GET .../transcript/recall` | 读 `transcript_rounds`（含 `folded_payload`，对齐上游「折叠原文同属档案」`src/store/file.js:252-261`） | 只读 |
| ~~`markRunState(runId, state)`~~ | ~~`markRunState`~~ | ~~`PUT .../runstate`~~ | **已退役（issue #1347 切片 B）**：随 run-state 快照通道一起删除（erix-agent 0.42 #1261）；旧 `/runstate*` 路径带有效内部认证打过去是 `404 not_found`。worker 的 `running` 信号仍走 U2 `PUT .../state`（宿主生命周期，不是 store 方法） | — |
| ~~`saveRunSnapshot(runId, snapshot)`~~ | ~~`saveRunSnapshot`~~ | ~~U8 `PUT .../checkpoint`~~ | ~~快照表~~ | **已随 #640 整条删除**（0.33.0 引擎不再调）。历史语义备查：单行 latest-only 覆盖写 + revision CAS，`seq` 仅本地元数据 |
| ~~`loadLatestRunSnapshot(runId)`~~ | ~~`loadLatestRunSnapshot`~~ | ~~U9 `GET .../checkpoint/latest`~~ | 同上 | **已随 #640 删除**；恢复只靠账本（`transcript_rounds` + `transcript_recovery_rows`） |
| ~~`saveRunState(runId, runState)`~~ | ~~`saveRunState`~~ | ~~`PUT .../runstate`~~ | **已退役（issue #1347 切片 B）**：随快照通道删除；旧 `/runstate*` 路径得到 `404 not_found`；`runs.run_state` 保留为宿主旋钮载体 | — |
| ~~`loadRunState(runId)`~~ | ~~`loadRunState`~~ | ~~`GET .../runstate`~~ | **已退役（issue #1347 切片 B）**：随快照通道删除；旧 `/runstate*` 路径得到 `404 not_found` | — |
| ~~`loadRunStateStatus(runId)`~~ | ~~`loadRunStateStatus`~~ | ~~`GET .../runstate/status`~~ | **已退役（issue #1347 切片 B）**：随快照通道删除；旧 `/runstate*` 路径得到 `404 not_found` | — |

> **`load()` 的折叠语义（issue #351）**：上游 0.23.0「一条消息一落盘」之后，**读侧折叠属于 store**（`host-consumer-contract.md:2405-2409`：`foldMessageRows` 由 file/memory 两个内置 store 的 `load()` 调用；:2442：宿主读账本必须经 `load()`）。引擎 `resume-manager` 只调 `foldLedgerMessages`（把 `partOf` 分片接回原消息），**不做载体折叠**，且它的 `seq` 播种（`resume-manager.js:239-241`）面向的就是「折叠过的输出」。本站 adapter 过去直通原始行⇒ `:input:` 行可以插在 `tool_use` 与它迟到的 `tool_result` 之间（真标本 `index 56`）、链式 `partOf` 把聚合结果劈成两条（`index 81`）⇒ 会话**永久** `invalid_messages`。⇒ 折叠接在 `runner/lib/store.js#load`，**且必须接在全量拉齐之后**（agentd 已聚合游标翻页）：接在 portal 分页端点的页内会在「一轮跨两页」时漏折（#338 同根）。口径与展示面那份同源，两边 `SHARED-FOLD-CORE` 区间由 `runner/test/store-load-fold.test.js` 逐字节钉住。
> **run-state 快照通道已退役（issue #1347 切片 B）**：erix-agent 0.42（上游 #1261）不再读写 run-state；`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 与六个 `/runstate*` 端点已删除，`chat_sessions.engine_run_state` / `engine_run_state_status` 由迁移 `0077` DROP。`runs.run_state` 保留并承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach`；U2 `/state` 生命周期/终态路由仍活着。
> **recall（0.8.0 退役）**：引擎不再调用 `store.recall`，worker 也不再注册 recall 工具（档案取回归 note 工作流：note_list → note_read）；U7 端点与 adapter 方法保留（既有断言面与只读兼容，非孤儿）。
> **notes 落盘位置（issue #46 → **#392 B 片**）**：NotesStore 不再落 run 工作区（D8 修订前为 run worktree）。
> **0.10.0 起**迁 run 数据目录 `<home>/runs/<runId>/notes/`（logical-run 作用域，跨 attempt 保留）；
> **#392 B 片起作用域再抬一层到会话**：`<home>/sessions/<safeSessionScope(sessionId)>/notes`
> （`runner/lib/run-data.js:75`），同一会话的**每个** run 看到同一个 notes 目录 + 同一个 `scopeRef`
> ⇒ 跨 run 可见（旧语义下「一条用户消息就是一个 run」⇒ 笔记天然无效）。
> 目录由 agentd 在 RUN_START 前用 `prepareSessionNotesDir` 预建（agentd 跑 1001 / worker 跑 1002，
> 1001 建的 755 目录 worker 写不进），经 `notes_dir` 下行；**终态不清理**（清理它就把跨 run 语义杀了），
> 也**不在** `runs/` 24h 与 `runs-archive/` 168h 两条 sweep 的覆盖里 —— 回收归**会话生命周期**
> （portal 删会话时连带删目录），不要接在 run sweep 上。
> `sessionId` 落盘前过白名单（`[A-Za-z0-9._-]{1,128}` 且无 `..`），否则退化为 `sess-h-<sha256 前24>`。
> 降级：无 `session_id` 或预建失败 ⇒ 退回 `<home>/runs/<runId>/notes`（run 作用域，旧语义）+ warn。
> 详见 0.10.0 迁移与 #392 B 片。

> `saveCheckpoint` / `loadLatestCheckpoint` 是 0.13.0 前的旧名；Station adapter 只向 0.14.0 引擎暴露 `saveRunSnapshot` / `loadLatestRunSnapshot`，内部 `/checkpoint` HTTP 路径沿用作协议细节。

### 9.2 checkpoint 重试包装（fail-closed 语义下的补偿）

D2' 纯 DB 意味着 portal/DB 抖动会直接传导到引擎的 fail-closed（工具执行前后写失败 → 抛 `checkpoint_failed`，任务直接失败：`src/loop.js:1249-1255`、`:1317-1322`）。按规格 §9.3-2 与 host-upgrade-guide §1-4，**adapter 必须包 retry**：

| 项 | 策略（⚠️ 参数待确认） |
|---|---|
| 重试次数 | 3 次（不含首次） |
| 退避 | 1s → 2s → 5s（指数，±20% 抖动） |
| 可重试错误 | 网络错误、5xx、429；`checkpoint_failed` 语义上可重试（规格 §9.3-2） |
| 不可重试 | 4xx（`validation_failed` / `lease_lost` / `run_terminal` 之外的）→ 直接抛 |
| 耗尽 | 错误透传引擎 → ~~`checkpoint_failed`~~ → run 失败，用户口径见 portal.md §6.2（「进度未丢失，可重新发送继续」）。⚠ **时间边界（erix-agent 0.33.0 + 本站 #640）**：这套重试现在服务的是**账本写**（`appendRound` / `saveRunState` / 恢复行），`checkpoint_failed` 只作为**旧档案的错误码**留在可重试值域里（`runner/lib/termination.js` 写明理由），新 run 不再产出它 **已退役（issue #1347 切片 B）**：端点/方法已删 ⇒ 有效内部认证打过去是 404 `not_found`（不是 405/500）；`runs.run_state` 列仍在（宿主旋钮载体） |

> ⚠ **下面这段 A3 是历史口径**（erix-agent 0.33.0 起 run snapshot 退役、本站 #640 撤表）：
> 句子本身留着，因为**旧档案的 `runs.error_code` / `termination.errorCode` 里写着它**，重试判定要按它读；
> 但新 run 的同类失败现在叫 `persistence_failed`（落的是账本写失败）。
>
> **A3 定稿：`checkpoint_failed` 是终态、不自动 re-claim**。它产生于 worker（`runToolLoop` fail-closed 抛错，adapter 3 次重试耗尽后透传），经 agentd U2 终态上报 `failed`（`error.code='checkpoint_failed', retryable=true`）；**不是**进程崩溃，因此不走 §6.4 的 release/re-claim——存储故障持续时 re-claim 只会原地重演。恢复时 checkpoint 取**最新已持久化那一份**（U9 返回的 `snapshot+revision`），失败的那次 save 未落库、不改变快照表的 `revision`；需「存储恢复 + 用户重发」（本期无跨 run resume，方案 A 不做）。完整口径见 model.md §2.9。

### 9.3 transcript round 幂等

- worker 每轮只 append 一次；重试经 IPC 同参数重发，portal 端 `UNIQUE(run_id, round)` + `dedupKey` 双保险。
- `folded` 行与原始行共享 `(run_id, round)` 键空间：fold 后原轮更新 `folded=true` + `folded_payload`（`UPDATE` 而非新行），档案完整不删（规格 §9.2，model.md §1.10）。

### 9.4 D2' 的代价与边界（记录在案）

规格 §9.3 曾「强烈建议本地 file 优先 + DB 异步复制」以吸收中心 DB 抖动；D2' 裁定**纯 DB 无 file 副本**后：

- 中心 DB 抖动超过 ~8s（重试窗口）将**杀掉正在跑的任务**（`checkpoint_failed`）。接受该代价的理由：DB 与 portal 同宿主机（规格 §14），抖动窗口小；**失败后为终态，需存储恢复 + 用户重发（新 run）——不自动 re-claim**（A3 定稿，§9.5/§15-16；抖动持续时 re-claim 只会原地重演）。
- **spool 文件（§7.5）不是 transcript 副本**：它只缓冲 SSE 事件流（第③层），第②层 transcript 无本地副本，D2' 语义完整。
- resume 的全部前提（**账本**可读；~~checkpoint 成对~~ 已于 #640 退役）都在 DB，容器重建后由新 worker 经 portal 读回——原理三成立。

### 9.5 checkpoint 单调性（revision CAS，issue #8）

**问题**：U8 曾接收 `seq` 但不落库，单行覆盖写无版本约束 → **延迟到达的旧快照会覆盖新快照**（分区/重试乱序时）。

> ⚠ **本节整条随 issue #640 退役**（快照表已由迁移 `0041` DROP，U8/U9 端点已删）。留着是因为
> 「revision CAS」这套说法还在旧 ledger、旧事件载荷与旧 runner 日志里被引用 —— **历史读法**，不是现状。
> 现在的单调性真相在账本侧：`transcript_rounds.append_seq`（迁移 0016）与 `run_events.seq`。

**规则（历史）**：快照表当年加 `revision bigint NOT NULL DEFAULT 0`（单调 CAS 版本）；U8 请求带 `revision`（worker 每 run 从 0 递增），portal 落库用的形状：

```sql
-- 历史形状；表已由 0041 撤，DDL 原文见 deploy/migrations/0006-session-transcript.sql
INSERT INTO <快照表> (run_id, snapshot, revision, updated_at)
VALUES ($1, $2, $3, now())
ON CONFLICT (run_id) DO UPDATE
  SET snapshot = EXCLUDED.snapshot, revision = EXCLUDED.revision, updated_at = now()
  WHERE <快照表>.revision < EXCLUDED.revision;  -- 旧 revision 0 行更新 → 409 checkpoint_stale
```

- **旧快照被拒**：`revision <= 当前值` 时 `DO UPDATE ... WHERE` 不命中（0 行更新）→ portal 返回 `409 checkpoint_stale`；worker 侧视为「本快照已过期」，**不重试**（继续以最新为准）。
- **重试安全**：同一 revision 重试同样被拒（`<` 不成立），但语义等价——portal 对 `checkpoint_stale` 返回 `200`（幂等命中）或 `409` 均可，agentd 不重试（对齐 §4.5）。
- **与 `seq` 的关系**：`seq` 仍为**调用方本地元数据、不落库**；其数值在实现上可等于 revision（worker 用一个本地计数同时服务两者），但**权威单调性由 DB 的 `revision` 列保证**，`seq` 无任何约束力。
- **resume 续计**：re-claim 后新 worker 先经 U9 读回当前 `revision`，本地计数从 `revision+1` 续起（§6.3-5），避免从 0 起计被 CAS 误拒；无 checkpoint（U9 `204`）→ 从 0 起计。
- **与 attempt 的关系**：`revision` 是 checkpoint 快照的**跨 attempt 连续单调版本**（同一 run 内），`attempt` 是 start 次数；二者独立（checkpoint 不因 attempt 重置而回落，故 re-claim 后必须续计而非清零）。

---

## 10. 审批中转时序

### 10.1 正常时序

```
FDE 浏览器        portal                agentd               worker（executeTool 内）
     │              │                     │                     │
     │              │                     │◀── approval_request │  工具命中审批策略（judged/高危）
     │              │◀── U10 POST ────────│                     │  worker await 挂起
     │              │    /approvals       │                     │
     │              │ 建 approvals(pending)│                     │
     │◀─SSE judge───│  （judge 事件已流经事件通道，portal.md §5.3-12）
     │  审批卡片出现  │                     │                     │
     │──POST /api/approvals/:id {decision}│                     │
     │              │ 写 decided_at ──────┤                     │
     │              │──SSE approval_decision────────────────────▶│（快通道）
     │              │                     │── approval_decision ▶│  resolve await
     │              │                     │                     │  approved → 执行工具
     │              │                     │                     │  denied   → 返回 tool_result「已被拒绝」
     │              │◀── 事件流继续 ──────│◀──── event ─────────│
```

- **denied 的表现**：worker 不抛错，而是把「该工具调用被 FDE 拒绝」作为 tool_result 文本返回引擎，由模型决定改道或收尾——避免一次拒绝炸掉整个 run。
- **双通道取决定**：SSE `approval_decision` 为主（实时）；worker 挂起期间 agentd 每 **5s**（⚠️）轮询 U11 兜底（SSE 断线时审批不卡死）。先到者生效。
- **超时**：挂起 **10 分钟**（⚠️）无决定 → worker 侧**本地按 denied** 处理（agentd 判定，无需 portal 配合）；portal 侧审批 reaper **同步把审批单 `pending → expired`**（写 `expired_at`，权威审计态「超时未决」，portal.md §9.10 / topology.md §4-L6，issue #10）。迟到决定：`expired` 后再点决定 → `409 approval_expired`（不被接受、不改状态、写审计 `approval.decision_late`）；U11 轮询到 `expired` 时 agentd 按 denied 收敛（run 早已继续）。

### 10.2 边界情形

| 情形 | 行为 |
|---|---|
| **用户离线** | 审批单停 `pending`；worker 挂起等待但 **worker/agentd 均活着** → 心跳照常续租，run 不会被 re-claim；10min 超时 → denied → run 继续（模型收到拒绝反馈） |
| 审批中途用户 stop | SSE `stop_request` → agentd 同时发 `abort` + 以 `denied` resolve 挂起的审批 → 引擎 abort 收敛（`aborted`） |
| run 已终态后 FDE 才点审批 | portal 接受决定、写审计；agentd 侧无等待者，忽略 `approval_decision`（幂等） |
| agentd 重启时存在挂起审批 | run 本身已被 re-claim + resume；审批单仍 `pending`，resume 后的 run 若再次执行到同一工具会**新建审批单**（`UNIQUE(run_id, tool_call_id)` 冲突 → portal 返回原单 `200 {approval_id}`，继续等原单决定） |

---

## 11. 凭据与安全模型

### 11.1 容器内凭据清单（全部）

| 凭据 | 位置 | 持有进程 | 说明 |
|---|---|---|---|
| **per-container token** | env `ERIX_STATION_TOKEN`（建容器时 portal 注入） | **仅 agentd**；fork worker 时从 env 剔除（FDE 有 shell，同 UID 可读 agentd 的 `/proc/<pid>/environ` 属「FDE 自损」残余风险，见 §11.2） | 容器唯一平台凭据（D1'）；吊销即 `401 token_revoked` + SSE `revoke` |
| LLM 网关虚拟 key | **容器内不存在**（H-B D-4）；真实虚拟 key 只存在于宿主 Traefik 动态配置（600，portal 可写、Traefik 只读） | **无进程可读**；Traefik 按来源子网注入 `Authorization` | 带额度/模型白名单/可吊销（规格 §11.3 模式 C 的凭据红线）；**不是平台凭据** |
| git 凭据（token） | 平台托管：admin write-through 至**平台独占** `platform/git/credentials`（ro bind → `/run/erix/git/credentials`，#399，user-space §4.1.1）；FDE 自配：容器内自写 `~/.git-credentials` | Git 消费进程（镜像 `/etc/gitconfig`：fill-only helper 读平台那份且排前，`store` 读 FDE 那份兼答） | 不进 DB、平台日志或 audit payload；不通过环境变量投放；平台那份容器内**挂载级只读**，git 的 401-erase 写不到它 |
| DB 凭据 | **无** | — | D1'：Postgres 业务写方只有 portal |
| docker.sock | **不挂载** | — | 不变式一 |

> **容器内零真实 LLM 凭据（H-B D-4 红线，issue #8 清理过时描述）**：容器 config（`~/.erix/config.json`）里只有**占位 key** + `endpoint=https://llm.<base>/v1`；**不存在任何真实 LLM key、没有 `ERIX_API_KEY_FILE`、没有独立 key 文件**——`erix-agent` 的 `apiKeyFile` / `resolveApiKey` / `createEnvModelConfigProvider` / `createStaticModelConfigProvider` 等真实凭据路径在 H-B 下**一律不使用**（§1.3/§6.3）。真实虚拟 key 只存在于宿主 Traefik 动态配置（600），由 Traefik 按来源子网注入 `Authorization`。凡出现「key 文件注入容器 / `ERIX_API_KEY_FILE`」的描述均视为过时。

### 11.2 「容器不监听端口」对比原 push 方案

| 维度 | 原方案：portal → 容器 `:3000` push（规格 §10.3 旧描述） | 本文：全出站（SSE 下行 + POST 上行） |
|---|---|---|
| 容器攻击面 | 监听 3000，共享网络内任何容器可触达（凭 token 校验兜底） | **零监听**（平台通道）；3000 端口角色取消 |
| token 流向 | portal 向容器**出示** token → token 在每个入站请求中传输，容器侧需校验实现 | token 只由容器向 portal 出示（单向）；portal 侧校验 |
| 伪造面 | 误配置/未鉴权端点 = 任务执行入口暴露 | 无入站即无伪造入口；agentd 只信自己发起的 SSE 流 |
| 网络依赖 | portal 需能解析/可达容器（容器名 DNS） | 只需容器 → portal 单向可达 |
| 断连语义 | portal 需感知容器在线（健康检查轮询） | 心跳即在线证明；SSE 断开由 agentd 自重连 |

> 不变式对应：不变式一（容器不持平台密钥——最小化为单 token 且不出 agentd）、不变式二（唯一入口——容器侧无入口）、不变式三（DB 是真相——容器零 DB 凭据、零本地真相）。原理四「先问有没有第二条路」：本设计在容器侧**没有第二条入站路**。

**自报快照（收工灯，U14）。** 收工灯的事实与其他一切走同一条**出站** L3 通道回供（`PUT /api/internal/git-light`），所以快照**不新增入站监听、不新增伪造入口**。它带来的是一个**自报可信度**问题，答案在 §11.3：灯是 **UX 提示，不是安全判定、也不是计费依据**。

### 11.3 进程边界与残余风险（token 之外的加固）

**UID / 权限策略**：

- **不同 UID 优先**：agentd 与 worker 用**不同 UID**（agentd 是唯一持 token 的进程；worker 以更低权限 UID 运行）。UID 切换在 spawn 时发生，**走 `setpriv`，不是 `child_process.fork` 自带的 `uid/gid` 参数**（见下一条：那个参数只调 `setuid(2)`、不清任何能力——那正是 #1290 的洞）；worker env 里**剔除 `ERIX_STATION_TOKEN`**。
- **能力怎么清（#1290）**：agentd 自己保留三件 **ambient** 能力（`SETUID`/`SETGID`/`KILL`，由 `runner/entrypoint.sh` 授予），而 ambient 能力同时活过 `setuid(2)` 与 `execve`。修复前实测：worker（UID 1002）`CapEff=CapAmb=0xe0`，在它进程里 `setpriv --reuid=0 id` 就得到 `uid=0(root)`，`lib/shell-tools.js` 的 `spawn('bash')` 又整体继承。故 `spawnWorker` 经 `setpriv --reuid=<workerUid> --regid=<workerGid> --init-groups --inh-caps=-all --ambient-caps=-all --no-new-privs` 起 worker（`runner/agentd.js` 的 `buildWorkerSpawn`）——切 UID 与清能力必须在**同一次 exec** 完成，worker 拿到空能力集。开发机上当前 UID 就等于 worker UID 时，省掉 `--reuid/--regid/--init-groups`（非 root 下 setpriv 换身份会失败），清 caps 三项仍保留。`setpriv` 起不来时 agentd **让该 run 失败**（`release` + `fork_failed`），**不回退裸 fork**——裸 fork 就是本条要修的洞。
- **同 UID 时的取舍**：若镜像只有单用户（无法建第二个 UID），边界退化为「仅进程约定」——同 UID 下任何进程可读同 UID 进程的 `/proc/<pid>/environ`（含注入 token 的 env）。取舍：要么接受「worker 能读到 token」的残余风险（见下），要么给 agentd/worker 建两个 UID（推荐，模板默认做）。

**`/proc/<pid>/environ` 可读性**：token 经 env 注入 → 出现在 agentd 的 `/proc/<pid>/environ`。同 UID 进程可读；不同 UID 下 Linux 默认权限阻断跨 UID 读取。这是「同 UID = 进程约定不可靠」的根因。

**禁止 ptrace + 最小 capability**：容器不授 `CAP_SYS_PTRACE`（禁 ptrace 读他进程内存/env）；capability 只授运行所需最小集（不授 `NET_ADMIN` / `SYS_ADMIN`）；seccomp/AppArmor 默认 profile 保持。worker 不授任何特权能力。

**残余风险声明（接受）**：FDE 拥有自己容器的 root（或等价权限）→ **接受「FDE 可破坏自己的平台状态」**——可伪造自己的事件 / usage / 终态（例如绕过 agentd 直连 portal 出示自己 token 编数据）。**跨 FDE 由归属校验挡住**：portal 用 token 解出 `container_id` / `user_id`，所有 `:run_id` / 审批资源校验归属该容器（§4.4）→ FDE 不能影响他人、不能读 DB / LLM 凭据。**平台只承诺「他人/平台状态不被单个 FDE 破坏」，不承诺「单个 FDE 自己的数据不被自己伪造」。** 收工灯快照（U14、§4.2）属于同一类：它的事实由**容器自报**，而灯是 **UX 提示，不是安全判定、也不是计费依据**——FDE 伪造自己的快照只会误导它自己那一页灯，落在上面已接受的残余风险之内。

**bind mount 写边界**（`/docker/fde-station/users/<fde>/`）：

| 文件/目录 | 写方 | 说明 |
|---|---|---|
| 模板 / `AGENTS.md` / `.erix/ports.json` | **portal 原子写**（tmp+rename） | 平台生成；容器只读到完整文件 |
| `~/projects` / `~/cache`（v0.1.x 还含 `~/worktrees`，D8 修订后不再创建 ⇒ 规格 §12.2 / [`fde-platform.md`](fde-platform.md) 附录 A.1） | **FDE 可修改** | 工作区，平台不代管内容 |

---

## 12. 失败与恢复矩阵

| 故障 | 检测 | 恢复路径 | 负责方 | 幂等/重试依据 |
|---|---|---|---|---|
| **agentd 崩** | portal 心跳 3 次丢失（45s ⚠️） | Docker `unless-stopped` 重启容器 → 新 agentd 上线 → 租约 90s 到期 → re-claim（`resume:true`、`attempts++` 从 checkpoint 续跑） | portal（判死/reaper）+ Docker + agentd | lease + `claim_token`（旧写 `409 lease_lost` / 心跳 `lease_lost`）；引擎 resume 跳过已执行工具（`src/loop.js:1179-1180`），副作用工具按 tool id 幂等（host-upgrade-guide §0-4） |
| **worker 崩** | agentd `exit` 非预期 | agentd `release` + 立即 re-claim 同一 run（`attempts++`、`resume:true`，§6.4）；`attempts >= max_attempts` → runs `failed(max_attempts_exceeded)` | agentd（release + re-claim） | checkpoint 成对 + revision CAS（§9.5）；transcript round 幂等（§9.3）；`client_event_id` 带 attempt 前缀不碰撞 |
| **portal 崩** | agentd POST/SSE 失败 | agentd 无限退避重试 + 事件缓冲/spool；portal 无状态（状态在 DB），重启即恢复 | agentd（重试） | at-least-once + `client_event_id` 去重（§7.3）；spool ack 游标（§7.5） |
| **DB 抖动** | portal 5xx → agentd 重试；引擎路径 store 调用失败 | 事件通道：重试缓冲，不丢；引擎关键路径：adapter 3 次重试（§9.2），耗尽 → `checkpoint_failed` run 失败（D2' 已接受的代价，§9.4） | agentd + portal | checkpoint UPSERT + revision CAS 幂等；`UNIQUE(run_id, round)` |
| **容器重建** | portal 生命周期操作 | 新 token 注入新容器；在跑 run 走租约到期 re-claim（**按 user_id 路由领取**，§4.2）；workspace 卷保留（bind mount，规格 §12.1/§14），spool 持久卷保留（§7.5） | portal | 同上；token 吊销防旧容器复活；新容器同 user 可领旧队列行 |
| **网络分区（容器↔portal）** | SSE 断开 + POST 超时 | agentd 本地缓冲 + spool；分区愈合后批量补传（seq 由 portal 按到达分配、游标严格递增；run 内逻辑顺序由 `client_event_id` 的 attempt 分界，§7.3）；超 lease 期间 portal 可能 re-claim → 分区侧 agentd 写请求 `409 lease_lost` / 心跳 `lease_lost` → abort 本地 worker、丢缓冲与 spool | agentd（缓冲/补传）+ portal（租约） | `claim_token` 双写防护（§6.4）；事件幂等键（attempt 前缀）；旧 worker 外部副作用由 attempt 边界 + 审计隔离（§6.5） |

---

## 13. 并发模型（一容器多 project 多 run）

| 资源 | 隔离点（每 run 独立） | 共享点（容器级） |
|---|---|---|
| 执行 | **worker 进程**（每 run 一个 fork，崩溃不传染） | CPU / 内存（容器限额，portal 创建参数，规格 §14） |
| 工作目录 | 项目目录 `~/projects/<project>`（jail 根；D8 修订 2026-09-24 起不再用 worktree，agent 直接在项目目录工作） | 同左（无每 run 独立工作区） |
| 分支 | 无平台分支（D8 修订后不再建 `agent/<runId>`，分支由 FDE 自治） | git 对象库 |
| 端口 | run 级端口块（`4000+slot*8` 起，P2，规格 §8.2） | 项目级固定端口 |
| store 键 | `runId`（UUID，portal 生成下发） | 中心 DB |
| 审批上下文 | 每 `tool_call_id` 一单、每 run 独立挂起点 | 审批 UI 列表（按用户聚合） |
| 事件序 | `client_event_id` 每 run 单调 | `chat_sessions.last_seq`（session 级分配器） |
| HTTP 连接 | — | agentd 的 portal 连接池（SSE×1 + 短请求复用 keep-alive） |
| LLM 凭据 | — | **无**（容器内零 LLM 凭据：占位 key + `endpoint=https://llm.<base>/v1`，真实 key 由 Traefik 按来源子网注入，H-B D-4） |
| MCP | — | 本期不做（上游永久非目标，§1.2）；将来若做，连接池为容器级共享 ⚠️ |

**并发上限**：agentd `capacity` = 最大并发 run 数，默认 **4**（⚠️ 待决策者确认）；claim 时如实申报，portal 不超发。worker_threads 评估（替代 fork 降内存）列为 **P2** 后置项 ⚠️。

---

## 14. 可观测与日志

| 项 | 位置 / 形式 |
|---|---|
| agentd 日志 | stdout → `docker logs fde-<name>`（json-file driver）；关键生命周期单行 JSON（`{ts, level, msg, run_id?}`） |
| worker 日志 | stdout/stderr 经 IPC `log` 消息 → agentd 加 `run_id` 前缀统一输出（避免多 run 交错不可读） |
| 关键事件（必打） | 容器启动/token 校验通过、SSE 连接建立/断开/重连、claim 成功/超时、项目目录准备、worker fork/exit（码）、事件批发送（条数/重试次数）、spool 启用/清排、审批发起/决定/超时、abort 收发、run 收敛上报 |
| 平台侧真相 | 事件/工具调用/judge/审批/用量/审计全在 DB（原理三），看板直接查库（规格 §14） |
| 排障入口 | ① `docker logs fde-<name>` 看 agentd；② `runs.error` + `run_events` 尾段看 run 死因；③ `containers.last_heartbeat` 看活性；④ `run_queue` 看租约/attempts |

> 与 D6（`docs/ops/runbook.md`，docs/README.md 待补齐清单）的引用点：runbook 的「任务卡住」排查 = 本文 §12 矩阵逐行对照；「容器起不来」= §2 进程模型；日志位置以本节为准。

---

## 15. ⚠️ 待决策者确认清单（本文全部标注）

| # | 事项 | 当前倾向 |
|---|---|---|
| 1 | 命名 `station-agentd` / `station-runner` | 采用（可改） |
| 2 | 通讯形态：agentd → portal **SSE 下行 + POST 上行**，容器零监听（取代 portal → 容器 :3000 push） | 采用（§4/§11.2） |
| 3 | 派单：**拉取**（claim 长轮询 hold ≤30s + portal 侧 NOTIFY/事件唤醒）；push 优化 P2 后置 | 采用（§4.2 U1） |
| 4 | 租约/心跳参数：lease 90s、心跳 15s、3 次丢失（45s）判容器死 | 采用（§4.2/§6） |
| 5 | 事件批量：250ms 或 2KB 先到者；打字机 20–30ms/字前端动画 | 采用（§7.2/§8） |
| 6 | worker 隔离：每 run 一个 fork；P2 评估 worker_threads | 采用（§13） |
| 7 | 审批：超时 10min → 按 denied 继续；超时后补决定的处置（§10.1 末） | 采用 |
| 8 | ~~worktree~~ **D8 修订（2026-09-24，AGENTS.md §7）**：cwd 直达项目目录——agentd 只确保 `~/projects/<name>` 存在，不再创建/清理 worktree；目录内容归 FDE（原定，规格 §12.2） | 修订（§6.2） |
| 9 | PID 1：tini（`docker --init`）+ agentd 主进程；agentd 崩 → 容器整体重启 | 倾向 (a)（§2.3） |
| 10 | 单容器最大并发 run 数（capacity）= 4 | 待定（§13） |
| 11 | internal 端点前缀 `/api/internal`、claim 载荷形状、`X-Claim-Token` 头 | 采用（§4） |
| 12 | 背压上限（worker 10000 条/4MB；agentd 20000 条/8MB；spool 机制） | 采用（§7.4） |
| 13 | store adapter 重试参数（3 次，1s/2s/5s） | 采用（§9.2） |
| 14 | `reflection` / `wrapup` 的显式配置值（对话型宿主参照 host-upgrade-guide §1 评估 `wrapup:false`） | **已拍板 2026-09-22（issue #43）**：`reflection: { enabled: true, roundJudge: true }`（judge 扩轮开）、`wrapup: false`。该行留作决策记录；该值此后又长了 `judgeDoneAdvisory: true`，见 §6.3-8f |
| 15 | 审批轮询兜底间隔 5s | 采用（§10.1） |
| 16 | 崩溃恢复方案：方案 A（新 run + `resume_from_run_id`，不自动 resume）vs 方案 B（同 run_id re-claim） | 已定 B（§6.5；A5 口径：attempt 失败不写 `runs.status='failed'`） |
| 17 | `client_event_id` 含 attempt 前缀（`run_id:attempt:计数`） | 采用（§7.3） |
| 18 | `run_end` 事件唯一产生方：portal 由 U2 合成（worker 不发） | 已定 (b)（§7.6；`client_event_id='run_id:final:run_end'` + 部分唯一索引） |
| 19 | checkpoint 单调性：revision CAS（旧快照 → `409 checkpoint_stale`） | 采用（§9.5；已落 DDL） |
| 20 | 心跳 U4 逐 run 携带 `claim_token` + 部分失败响应（run 级 `lease_lost`） | 采用（§4.2） |
| 21 | 领取资格按 user_id 路由（非 container_id）；`max_attempts` 默认 3、耗尽 → `failed(max_attempts_exceeded)` | 采用（§4.2/§6.4；已落 DDL） |
| 22 | spool 配额/写满/删除参数（每 run 256MB、每容器 1GB） | 待定（§7.5） |

---

## 16. 交叉引用与后续任务修订清单

### 16.1 本文引用的既有契约

| 主题 | 位置 |
|---|---|
| 组件职责 / 网络 / 容器模板 | [规格](fde-platform.md) §4 / §5 / §12 |
| 事件流与 SSE 语义（事件信封 13 类、Last-Event-ID） | [portal.md](../api/portal.md) §5；规格 §10 |
| 数据表（runs / run_queue / run_events / transcript_rounds / transcript_recovery_rows / approvals / containers；~~快照表~~ 已由 `0041` 撤） | [model.md](../data/model.md) §1；[schema.sql](../data/schema.sql) |
| 状态机基线（runs / queue / approvals） | [model.md](../data/model.md) §2 |
| 三份数据边界（messages / transcript / events 不混） | 规格 §9.2；[model.md](../data/model.md) §3 |
| 错误语义（`checkpoint_failed` / `rate_limited` / `container_exited`） | [portal.md](../api/portal.md) §6 |
| runbook 引用点 | docs/README.md 待补齐清单 D6（本文 §14） |

### 16.2 本文引入、需后续任务对齐的既有文档/schema 修订（本文不负责改动）

| # | 位置 | 冲突/缺口 | 建议修订 |
|---|---|---|---|
| R1 | 规格 §10.3 | 「portal → 容器 HTTP push」「容器 → portal 写 DB + 心跳」与 D1'/D2' 及本文出站模型相反 | 改为：容器全出站（SSE + POST 上行 internal API）；删除容器 :3000 入站角色（§12.3 端口表同步去 3000 runner 行或改为「无」） |
| R2 | 规格 §13.1 / §15 P0 | 「等上游抽 `src/session` 发 0.4.0」P0 已被 D3' 作废（上游永久非目标） | 删除 P0，P1 内容补上「会话层由 portal + agentd/worker 实现（见本文 §1.3）」 |
| R3 | 规格 §9.3 末尾「强烈建议」 | 「本地 file 优先 + DB 异步复制」被 D2' 明确不采纳 | 改写为本文 §9.2/§9.4 的重试包装与代价说明 |
| R4 | portal.md §6.3 | 「portal → FDE 容器 `http://fde-<name>:3000`」不复存在；`container_unreachable` 出现条件变化（pull 下拉取语义：消息落库即 202，容器恢复后自行领取） | ✅ 已改：portal.md §6.3 已按本文 §4 重写（拉模型落库即 202；`container_unreachable` 仅 push 下发模式保留，⚠️ 待决策者确认） |
| R5 | schema.sql §8 `run_queue` | 缺租约字段 | ✅ 已落地：`lease_until timestamptz` + `claim_token text` + `attempts int NOT NULL DEFAULT 0` + `max_attempts int NOT NULL DEFAULT 3`（本文 §4.2/§6）；领取资格改按 user_id 路由（不再 `container_id=$1`，§4.2）；API 载荷名 `lease_expires_at` 保留并与 `lease_until` 对应（portal.md §9.3 已同步 `attempt`/release 语义） |
| R6 | schema.sql `run_events`（§5 引擎持久化） | 缺事件幂等键 | ✅ 已落地：`client_event_id text` + `UNIQUE(run_id, client_event_id)`；格式升级为 `run_id:attempt:计数`（§7.3） |
| R7 | schema.sql `containers`（§2） | 「portal 需持原文调用，故存原文」在出站模型下过时 | ✅ 已改：只存哈希的令牌现落在 `api_tokens`（`kind='container'`）；旧列 `containers.runner_token_hash` / `token_generation` / `rotated_at` 已由迁移 `0079` 删除（model.md §1.4） |
| R8 | model.md §3「谁写」表 | 「runner 回写 assistant 回复」在 D1' 下实为 runner 上报、**portal 落库** | 措辞对齐 |
| R9 | 上游行号引用 | 各文档原混用 v0.3.4 / v0.3.5 行号 | ✅ 已统一：全部按 v0.3.5（本地 HEAD 1a511eb）实测标注 |
| R10 | 本文 §1.3/§5/§6.3/§11/§13 及 fde-platform.md §11 / env.md §6 | 「LLM 虚拟 key 文件注入容器（`apiKeyFile`）」已按 H-B D-4 作废：容器内零 LLM 凭据（占位 key + `endpoint=https://llm.<base>/v1`），真实虚拟 key 只存在于宿主 Traefik 动态配置（600） | 已对齐（本文 + fde-platform.md + env.md 均已注明作废；schema.sql 无 LLM 凭据列，无需改动） |
| R11 | schema.sql 快照表（每 run 单行，无 `seq` 列；原名见冻结 baseline） | 本文 §4.2 U8/§9.1 曾写 `UPSERT (run_id, seq)` / `ORDER BY seq`，与 schema 单行覆盖写矛盾 | ✅ 已改：统一为 `ON CONFLICT (run_id) DO UPDATE`；并新增 `revision` 列 + CAS（`WHERE revision < EXCLUDED.revision`，§9.5）；`seq` 仅调用方本地元数据、不落库（portal.md §9.8 已同步 revision） |
| R12 | portal.md §9.5（U4 heartbeat） | 请求 `runs[]` 缺 `claim_token`；响应无 run 级部分失败 | 本文 §4.2 已写清应改成什么样：请求 `runs[].claim_token`；响应加 `runs[]`（`lease: renewed / lease_lost`）+ `revoked` 字段保留（恒 false）。**修订（审计 #34 F-C）**：`lease_lost` 为 run 级、仍在 `200` 内表达（非 HTTP 错误）；`revoked`（容器级吊销）**不在 `200` 内表达**——由鉴权阶段 `401 token_revoked` 给出（SSE/claim/heartbeat 三径同源）。✅ 已转派：portal.md §9.5 已同步 |
| R13 | portal.md §9.8（U8/U9 checkpoint） | 请求/响应无 `revision`；`seq` 口径过时 | U8 请求 `{revision, snapshot}`、响应 `200`/`409 checkpoint_stale`；U9 响应 `{checkpoint: {snapshot, revision, updated_at}}`；`seq` 仅本地元数据。✅ 已转派：portal.md §9.8 已同步 |
| R14 | portal.md §9.4（U3 事件） | `client_event_id` 格式 `run_id:计数` 无 attempt 前缀 | 改为 `run_id:attempt:计数`（attempt 从 claim ticket `run.attempt` 下发）；事件排序/attempt 语义见本文 §7.3。✅ 已转派：portal.md §9.4 已同步 |
| R15 | portal.md §5.3 / §9.6（run_end / U2） | `run_end` 来源未明确；「最后一批事件 200 后才能提交终态」缺 batch ack / 状态机 | `run_end` 事件由 portal 在 U2 终态事务合成（worker 不再经 U3 发 run_end）；payload 带 `attempt`；终态 barrier 见本文 §7.6。✅ 已转派：portal.md §5.3/§9.6 已同步 |
| R16 | portal.md §9.3（U1 claim） | ticket 无 `attempt` 字段 | ticket `run` 加 `attempt`（= claim 后 `run_queue.attempts`）；`resume = attempt > 1`。✅ 已转派：portal.md §9.3 已同步 |
| R17 | portal.md §6.4 / §9.11（release） | `attempts` 耗尽语义与终态码未定 | 新增 run 级错误码 `max_attempts_exceeded` / `spool_full`；`container_exited` 改为「容器死且 attempts 耗尽才终态」；release 语义 `attempts < max → pending` / `attempts >= max → done + failed`。✅ 已转派：portal.md §6.4/§9.11 已同步 |
| R18 | portal.md §9.3（U1 claim） | claim 未过滤 `cancelling`/终态 | A2 定稿：认领资格新增 `runs.status IN ('queued','running')`——`cancelling`（用户已 stop）/终态绝不进入认领结果 |
| R19 | portal.md §9.11（release）/ §6.4 | release/reaper 未分 `cancelling` 分支 | A1/A2 定稿：`cancelling` → queue `cancelled` + runs `finished`（aborted）；否则 `attempts < max` 回 pending（**attempts 不变**）、`attempts >= max` → done + `failed(max_attempts_exceeded)` |
| R20 | portal.md §6.2（checkpoint_failed） | 「进度未丢失，可重新发送继续」暗示跨 run 续跑 | A3 定稿：`checkpoint_failed` 是终态、不自动 re-claim；checkpoint/transcript 数据仍保留（未损坏），但本期无跨 run resume，重发产生新 run |
| R21 | portal.md §5.3 / §9.6（run_end / U2） | 缺确定性 `client_event_id` 与加锁顺序 | A4 定稿：`client_event_id='run_id:final:run_end'`；部分唯一索引 `UNIQUE(run_id) WHERE type='run_end'`；U2 加锁顺序见 §7.6 |
| R22 | deploy-contract.md §3 | `schema_migrations`/baseline 未落地、缺 bootstrap 执行顺序 | A6 已落地：schema.sql §0 幂等创建角色（自包含，空库可单独执行）+ schema.sql §10（`schema_migrations` + 对象级 GRANT）；`docs/data/bootstrap.sql`（超级用户，附加 schema 级授权/环境特有设置，可重复执行）；baseline checksum 由迁移 runner 写入真实 sha256 |

---

## 17. 工具风险面（哪个工具能砸什么、靠什么兜着）

> 来源：#249 裁决「不做工具审批」附带的缺口——文档里从来只写「有哪些工具」，没写「哪个能砸东西」。
> 工具名以**注册面为准**（`createStationFileTools(...).exposedToolNames` + `shell` + 条件装配的 `note_*`），不手抄清单。

| 工具 | 能砸什么 | 靠什么兜着 | 审计落点 |
|---|---|---|---|
| `readFile` / `searchText` / `tree` | 读到不该看的字节（密钥、`.env`） | jail `assertReadable` + `maskedPaths`（内容一字节不回传，只进排除账）；单次 ≤ 262144 字节。⚠ 这道遮蔽**只在这一行**，`shell` 一行没有 ⇒ 见 §17.1 | `tool_calls` / `tool_outputs` |
| `readFile` / `searchText` / `tree` | 读到不该看的字节（密钥、`.env`） | jail `assertReadable` + `maskedPaths`（内容一字节不回传，只进排除账）；单次 ≤ 262144 字节。⚠ **家目录里有一张显式白名单**（#259：`$HOME/AGENTS.md` 与 `$HOME/.erix`）——它是平台侧常量而非模型传参，家目录的其他位置依旧挡；**例外根被 symlink 搬走会被丢弃 + warn**（261116 返工），但这层检查的定位是**防例外静默扩张**而不是安全边界——同一张表里 `shell` 那行写明它根本不走 file jail | `tool_calls` / `tool_outputs` |
| `writeFile` / `edit` | 覆盖项目内文件、批量改动 | jail **可写边界**＝项目目录；越界**直接失败且不落盘**；`edit` 只吃逐字节精确匹配，0 命中/多处命中整次不落盘 | 同上（成功回显短 diff） |
| **`shell`** | **最大爆破半径**：`rm -rf`、`git push --force`、`curl \| sh`、往 `$HOME` 别处写、外呼网络 | **只有**：容器隔离（不 publish 端口、单 FDE 网络、LLM 唯一出口）+ 超时（默认 60s／上限 600s）+ 输出 32KB 上限 + cwd 词法 `..` 拒绝（**注释明写不做 symlink/realpath 防御**，`runner/lib/shell-tools.js:7`）+ env 无平台凭据（agentd 剔除 `ERIX_STATION_TOKEN`） | `tool_calls.command` + 退出码；网络侧靠 Traefik/防火墙（**#233 未实现＝已知缺口**） |
| `note_write` / `note_complete` / `note_revoke` | 污染档案 | 落 run 数据目录（宿主自管，终态清理 + 启动 sweep TTL） | 同上 + run 数据目录 |

**为什么这张表比一个「批准」按钮有用**：出事时的排查路径是「先看 `tool_calls` 里那条记录 → 再看它归哪一列『靠什么兜着』」——若归 `shell`，就去查容器网络与磁盘，而不是去找一个并不存在的审批入口。

### 17.1 `maskedPaths` 只挡文件工具，挡不住 `shell`（不对称是设计，不是漏洞）

> 来源：issue #231（工单 fix-261115-02，2026-11-15）。本单把 `maskedPaths` 接进生产链路之前，先发现
> 它**从来就只有一半覆盖**，而这件事只在代码注释里（`runner/lib/shell-tools.js` 头注），文档里没登记过。
> 不登记就会反复被当成「遮蔽漏了 shell」的 bug 提回来，下一次改动顺手「把它兼容上」——那才是真回归。

**事实**（判据：`runner/test/masked-paths.test.js`，三条主判据各带变异自证）：

| 入口 | 项目目录内的 `.env` | 说明 |
|---|---|---|
| `readFile` / `searchText` / `tree` | **挡**（`错误：读取被宿主边界拒绝：.env`，内容零字节回传，`tree`/`searchText` 只留下排除账） | 走 jail 的 `assertReadable` + 装配层读谓词 |
| `writeFile` / `edit` | **不挡** | 旧口径逐字对齐 `assertReadable`：**只挡读不挡写** |
| `shell`（`cat .env`） | **不挡** | `lib/shell-tools.js` 头注：「shell 有意越过 worktree 文件牢笼——容器是信任边界（不变式 1）」 |

**为什么不把 `shell` 也挡上**：

1. **不对称的根源是不变式 1**（「容器是信任边界」，AGENTS.md §2）。FDE 容器里能跑 `cat` 的东西，本来就能跑
   `grep` / `python -c` / `xxd`；要在 `shell` 里堵住一个文件名，得去解析命令行（`cat .env`、`cat <.env`、
   `less .env`、`tar cf - . | …`），那是一个命令语义解释器，不是一个边界。#249 当年拒的正是这类
   「按命令内容启发式上闸」。
2. **它的定位是「防止敏感内容被主动读进 transcript / 上下文」**，不是安全加固：模型拿 `readFile` 读一个
   200KB 的 `.env` / `*.pem` 会整块进上下文（白烧轮次 + 密钥进对话记录），这条路径**又长又静默**，
   所以值得用一行名单挡掉。而 `shell` 的输出本来就有 32KB 上限 + 退出码 + 命令文本落 `tool_calls`，
   是**短且可审计**的路径。两者不对称不是因为漏了一半，是因为它们防的是两件不同的事。
3. **真正的安全加固不在这里**：容器隔离 / 不 publish 端口 / 单 FDE 网络 / LLM 唯一出口 / env 无平台凭据
   （`ERIX_STATION_TOKEN` 由 agentd 剔除）。问「FDE 能不能拿到自己的 `.env`」——能，而且应当能；
   问「平台的密钥会不会从这儿泄」——不从这里泄（worker 不持平台凭据）。

**口径范围**：遮蔽集合只针对**项目目录以内**（`.env*` / `.git/config` / `.npmrc` / `*.pem` / `id_*`）。
FDE home 下的 `~/.ssh`、`~/.git-credentials`、`~/.erix/*` 本来就在 jail 根之外（文件工具一直读不到，
只有 shell 能读，见 §6.3-3 与 #259）——那是**已有的边界**，不是「遮蔽漏了家目录」。

**已知代价（刻意的误伤，出口都是「多绕一步 shell」而不是死路）**：签入仓库的 `.env.example` /
`.env.sample` 模板同样被 `.env*` 命中；`id_mapping.csv` 这类普通名字被 `id_*` 命中；测试用的 `*.pem`
夹具同样读不到。`SYSTEM_PROMPT` 已给出口（「被宿主边界拒绝」时不要原路径重试，用 shell 定点看那一个
文件）。名单单一真相 = `STATION_MASKED_PATHS`（改口径只改那一处，`runner/worker.js` 不另拄一份）。

**无 jail 的装配路径上，glob 遮蔽的 symlink 双向检查会退化成单向（生产不走这条路）**：遮蔽的双向 fail-closed
只存在于 **jail 那一层**——`createJail.assertReadable` 拿的是**两个不同的值**（词法 `path.resolve(root, value)`
与 `realpathWithMissing` 的结果）分别比一次。而**装配层自己那道**（`runner/lib/file-tools.js` 的 `withinMasked`，
现 `:350`；二次审计当时记的是 `:346`，行号已因注记位移）把上游给的**同一个** `target` 同时当词法路径与
realpath 结果交进去⇒ 只剩一种拼写在比。后果：**没有 jail 时**，「普通名字指向被遮名」这一面会漏（实测：
`createStationFileTools({ cwd, maskedPaths: STATION_MASKED_PATHS })` 不供 jail，`alias.txt -> .env` 用 `readFile`
直接拿到 `1: SECRET`；同一装配补上 jail 后回 `错误：…被宿主边界拒绝`）。反方向（`.env` 被改成了软链）
不退化，段名还像密钥。**生产不走这条路**：`runner/worker.js:559-560` 同时给 `createJail` 与
`createStationFileTools` 供了名单，两个方向都在 jail 里兜住（用例：`masked-paths.test.js` 的
「symlink 两个方向都 fail-closed」与「cwd 写成目录的符号链接」两条）。另一面已登记的同型边界：
无 jail + `cwd` 是目录软链时，**前缀**条目会因 realpath 根与 target 拼写不同而 miss（同一根源）。
**处置：登记为事实，不为此改装配语义、不加参数**（装配层的 `maskedPaths` 本就是给「无 jail /
jail 根 ≠ cwd」的调用方兜底的附加闸，不是安全边界；见 §6.3-3）。

**不许当 bug 修的那三条**（`masked-paths.test.js` 里各带一条变异自证）：① 项目根的 `.env` 用 `readFile`
拿不到，且错误点名被拒路径（jail 层直接抛 `JailError path_masked`）；② 同目录普通文件照读（防「把
遮蔽改成默认拒绝」）；③ `shell` 里 `cat .env` **仍能读到全文**——红了就说明有人试图去「兼容」shell。

---

## 18. delegation（子 run，`delegate` 工具）

> **由 issue #1301（M1）更新。** 自本片起，子 run **不再跑在父 worker 进程内**。它是一个由 agentd 另起
> worker 的真 run：父 worker 的 `runChild` 现在是**远程薄壳**——经 IPC 发 `subagent_run_request`、等
> `subagent_run_response`（§5、§18.7）。下面凡描述「同进程 `runToolLoop` 重入、父侧 `CHILD_SYSTEM_PROMPT`/`childTools`
> 装配、父内 deadline 定时器、`onChildLiveness` 保活、每子 `writer` 覆盖、`SUBAGENT_ABORT`」的陈述，均**被 §18.7 取代**。
> 引擎契约（§18.2）与字节布局（§18.3）仍成立：子 worker 写的是**同一份**账本镜像。#1304/T11 已把 delegate 工具读侧、**#270101-01 已把 portal UI 的 `GET`** 都改读 DB；`withLedgerMirror` 写侧保留，待后续另单撤除（读侧均不再读这份文件）。

> 来源：2026-11-08 那份带日期设计稿（v0.1.57 于 2026-11-09 落地并真机验收），已消化进本节并删除（2026-12-13）。那张单剩下的内容住在哪：**读侧**（两个端点、`activity` 投影、成本红线、前端消费口径）在 **portal.md §4.4c**；四个 env 开关在 **env.md**；住在**这里**的是宿主侧——子为什么长成这样、引擎强制宿主做什么、字节落在哪、哪几条边界不许当 bug 修。

### 18.1 子 run 现在就是本站的真 run（原：为什么它不是）

> **被 issue #1288 推翻** — 设计在 [`subagent-sessions.md`](subagent-sessions.zh.md)（English: subagent-sessions.md）。
> 本节编号保留，因为 `api/portal.md` §4.4c、`env.md` 与代码注释都引用「§18.1」。

子 run 现在是 `chat_sessions` 的一行（`kind='subagent'`）+ `runs` 的一行（`trigger_kind='subagent'`）+ `run_queue` 的一行，
而且带着**它自己的**租约；它的 transcript 就是 session 维度的那一份（`transcript_rounds`，键 = 子会话 id）。本节当初写的
「两条 DDL 硬约束直接挡死 [measured]」，实际管的只是「**父那个会话里的**第二个活跃 run」：

- `docs/data/schema.sql:206` —— `runs.session_id` 是 `NOT NULL REFERENCES chat_sessions (id)`：它要的是一个会话，子现在自己有一个（子会话 id = 子 run id 去掉 `sub-` 前缀）；
- `docs/data/schema.sql:223-224` —— `runs_one_active_per_session UNIQUE (session_id) WHERE status IN ('queued','running','cancelling')` 的作用域是**按会话**：子会话只有一个活跃 run（就是子），父会话只有一个（就是父）⇒ 那条唯一索引根本不会被撞。

本节被刻意留下的部分：`notes` 的单写者不变量**仍然依赖那条索引**（`runner/worker.js`），所以子的工具面照旧不带 `note_*`，
子会话的 transcript 照旧只有一个写者。下面的内容也原样成立——§18.2（引擎交给宿主的契约事实）、§18.4（装配规则）、
§18.5（不许当 bug 修的边界）、§18.6（明确不做）——只有 #1288 带来一处改口径：名册仍是库那份文件，而 §18.3 的
`transcripts/<childRunId>.jsonl` 现在是宿主维护的**镜像**（账本本体住在 `transcript_rounds`；`transcriptPathFor` 继续解析到
那个真实存在的文件，因为引擎的 `tail` 会去 open 它——见 [`subagent-sessions.md`](subagent-sessions.zh.md) §7）。

### 18.2 引擎交给宿主的契约事实（对着现装 erix-agent 重验）

| 事实 | 坐标（今日重读） | 强制宿主做什么 |
|---|---|---|
| `createDelegateTool` 必需 `runChild` **与** `rosterDir` | `src/tools/delegation/tool.js:206-219` | 缺任一个就 `TypeError`；库不 fork、不 spawn、不 import `child_process` |
| `runChild` 收到 `{task, cwd?, parentRunId?, runId, model?, deadlineMs?, signal}` | `tool.js:160` | 执行的一切都由宿主决定 |
| `parentRunId` 取自 `context.runId`，模型不可填 | `tool.js:330` | 本站 `config.run.runId` 填的是 **transcriptKey（= sessionId）**（`runner/worker.js:638`，那个坑写在 `:982`）⇒ `runChild` 里**必须用真 runId 覆盖**，否则名册把会话记成父 |
| `termination` 只认**字符串**；给对象一律 `failed` | `tool.js:96-97` | `runChild` 必须返回 `result.termination?.reason`，不许给对象 |
| `TERMINATION_TO_STATE` 把表外的一切判成 `failed` | `tool.js:67` | `no_tool` / `continuation_exhausted`（本站当正常收尾）必须显式归一，否则读起来就是失败 |
| `owned` Map 只在**后台**分支登记 | `tool.js:455`、`:548` | 前台子的 `cancel` 恒 `not_owned` ⇒ 中止只能走宿主串的 signal |
| `controller = new AbortController()` 是全新的，不接外层 | `tool.js:420` | 同上一条后果：宿主自己把父的与库的 signal 串起来（`runner/lib/delegation.js:155`） |
| `deadlineMs` 是**时长**（`deadlineAt = now + deadlineMs`） | `tool.js:405` | 引擎的 `config.timing.deadlineMs` 是**绝对时刻** ⇒ 宿主必须换算（`Date.now() + budget`）；直接透传时长 = 默默没有截止时间 |
| 不给 `isProcessAlive` 谓词时，看着还活的记录进 `unverified`、一字不动 | `roster.js:300-302`（语义）、`capacity.js:142`（`DEFAULT_LEASE_MAX_AGE_MS = 30 * 60_000`） | 宿主注入谓词（EPERM=活，ESRCH=死，其它错误码算活）；否则死槽要等 30 分钟兜底 |
| `removeRecord` 已 `@deprecated` | `roster.js:287` | 归档与清理是宿主的责任——而至今没人写（§18.5） |
| `transcriptPath` 辅助函数**未导出** | [measured] 深引 `erix-agent/src/tools/delegation/tool.js` 报 `ERR_PACKAGE_PATH_NOT_EXPORTED` | 宿主自己拼 `<dir>/<runId>.jsonl`；`sub-<uuid>` 过 `safeRunId` 恒等 |
| 名册的 `tail` 面在本站不可用 | [measured] `tailChildTranscript` 在 `erix-agent` 根与 `erix-agent/tools` **两个**导出面都是 `undefined`；`tail.js:47-49` 限额 8/20 行、300/1000 字符 | 门户自己读那份 JSONL（portal.md §4.4c）——账本是本站文件，不是引擎 tail 的问题 |
| `DELEGATE_DEFINITION` 会随每个请求的 `tools` 一起发 | [measured] 至今 2065 字节（对 `erix-agent/tools` 做 `JSON.stringify`） | 无论这轮会不会派子，每个 run 的每次请求都带这份成本 |
| 子工具面**不得**含 `delegate`（v1 不递归），且子权限 ≤ 父 | 在 `runner/lib/delegation.js` 里显式装配 | 子工具面是**造出来的**，不是「父工具面减一个」：文件工具的 schema + `shell`，不含 `delegate`、不含 `note_*`、不含 skills 工具 |

最后那一条的三个后果值得写明：

- **子不给 `note_*`，是刻意的**：父与子共用同一个笔记作用域（`sessionId`），而「单写者」那条不变量（`runs_one_active_per_session`）**管不到同一进程里嵌套的两个 loop** ⇒ 给子 notes 工具就是并发写同一批文件。子只做「读 + 分析 + 返回文本」。
- 子有**自己那段短的 system prompt**（`CHILD_SYSTEM_PROMPT`，定义在 `runner/lib/delegation.js:53`，于 `runner/worker.js:1504` 对 `session_kind==='subagent'` 的 run 应用），不复用父的：父那段讲 `delegate` 用法、说 AGENTS.md 已注入、讲预览端口规则，对子全是噪音，还会诱导它去调自己并没有的工具。
- M1 之后子是**独立 worker 进程**，其文件工具来自 worker 的**子 profile**（不是父的对象引用），并在**自己的 cwd 上自建 jail**——不再与父共享同一个沙箱（§18.5、第 6 项）。

usage 与保活（M1 后）：子是**自己的一条 run**，其 usage 落在**自己**的 `usage_ledger` 行（自己的 `run_id`、`trigger_kind='subagent'`）——不再逐字段加进父的 `RUN_FINISHED.usage`；同进程累加器（`takeChildUsage`，`runner/lib/delegation.js:366`）只剩一个清零的运维计数。子保留**自己**的 worker 心跳条目（`lastIpcAt`），父在有活着的前台子时被豁免于 F6 看门狗（所以父侧 `onChildLiveness` / 子 `SHELL_LIVENESS` 保活冒泡已**删除**）。子的默认预算 `DEFAULT_CHILD_DEADLINE_MS = 240_000` ms（`runner/lib/delegation.js:31`，env `ERIX_DELEGATE_CHILD_TIMEOUT_MS`），刻意低于 300 s 的 agentd 看门狗；**deadline 在 agentd 侧计时**（§18.7 第 6 项），子 U2 有界重试（5 次，`SUBAGENT_U2_MAX_RETRIES`）。

### 18.3 字节落在哪，以及为什么这样切

```
<home>/delegation/                            # 容器内 <home> = /home/erix
├── roster/<parentRunId>/<childRunId>.json    # 引擎写：每父 run 一个名册目录
├── leases/slot-<i>.lock                      # 引擎写：每 FDE 共享 = 全局子配额
└── transcripts/<childRunId>.jsonl            # 引擎文件 store 写：每子一份账本
```

- `roster` 按**父 run** 分片 ⇒ 模型的 `list` 只看见自己的子，A run 看不见 B run 的子。
- `leases` 按 **FDE** 共享 ⇒ 两个父 run 真共享一个配额池（跨进程能成立靠的是 `link(2)`）。
- `transcripts` 扁平按子 runId ⇒ `transcriptPathFor` 就是一个 `join`。
- **全部放在 `delegation/` 下而不是 `runs/<runId>/`**：`cleanupRunData` 只清 `runs/<runId>`，而名册与账本必须比父 run 活得久（UI 要事后回看）。这个选择的代价是一个 TTL 清理器——至今没写（§18.5）。
- 门户侧对应的宿主路径是 `<userSpaceRoot>/<fde>/home/delegation/…`；挂载表单一真值在 `shared/jail-mounts.js`（`portal/src/provisioner.js:313-315`，issue #676）。

### 18.4 宿主装配规则（worker + agentd）

- 工具在 `runner/worker.js:1046` 注册（`isDelegateEnabled`）：**默认开**——未设即开，显式 `ERIX_DELEGATE_ENABLED=0` 才不注册，而且不注册时工具面与委派之前逐字节相同（2026-11-09 决策者翻向；哨兵是一条测试格：「未设」这一支改回关就必红）。
- `delegate` 在 `executeTool` 里走**独立分支**（`runner/worker.js:986`），刻意**不**塞进 `registry.executors`——registry 会先按自己的 schema 校验，而形状不对。传进来的 `options.context` 必须原样传：父的身份全靠它。
- **三个目录由 agentd 预建，绝不由正在跑的 worker 自建** [measured：`runner/agentd.js:1671-1683`]：agentd 是 UID 1001、worker 是 1002（`runner/Dockerfile:35-36`），1001 建的 `755` 目录 1002 写不进，而 `umask 0002`（`runner/entrypoint.sh:13`）只对**此后新建**的文件生效，救不了已存在目录的属主。失败**只 warn、不 requeue**（delegation 是加分项，与 notes 同一降级口径），并把建好的路径以 `delegation_dir` 下行（`runner/agentd.js:1721`）——路径只有一个真相源，这也是测试能注入临时目录的原因。

### 18.5 已知边界——不许当 bug 修

- #1300 / #1301 之后子 run **就是会话**（`chat_sessions.kind='subagent'`，带 `parent_session_id` / `parent_run_id`）：它有自己的 transcript、自己的终态、自己的停止按钮，既能从父的工具卡进，也能从 `GET /api/sessions?kind=subagent` 进。2026-11-08 那句「不是会话」还成立的部分很窄，而且是**刻意**的：子不出现在**默认**会话列表里（`portal/test/sessions-list.test.js`），且子会话对**写**端点收口（`postMessage` / 输入队列 / coach，#1299）——读与停止属控制面不是写，保持可用（#1302 T6.3）。
- `cancel` 仍然**过不了引擎**那一关打到前台子（引擎事实）：agentd 活着时中止走 signal（`cascadeAbortForegroundChildren`）；它不活时，是 portal 的级联在停子（#1302 T6.2，`portal/src/sessions.js#stopSession`）。两条路会收敛到同一结果，且谁都不依赖对方存在。
- 名册与账本**无 TTL**，会累积；清理器未写（§18.3）。
- 子**默认**共用父 cwd，但给了也要先经 agentd 对**父项目目录**做 realpath 包含校验（第 6 项 / #1314 B2）才作数：越界 ⇒ 工具错误 `cwd_out_of_project` / `invalid_cwd`，从不静默回退，且该校验 **fail closed**（父项目目录解析不出时拒绝子 cwd，而不是拿请求目录当根）。M1 之后子**在自己的 cwd 上自建 jail**（`runner/worker.js:966`），不再骑父的单一沙箱。后果：同在父 cwd 里的子 ⇒ **写并行会互踩**；对外只说「上下文隔离 + 读密集并行」，不多说一分。
- 子的 notes 作用域 = 父的 `sessionId`，且子刻意不给 notes 工具（§18.2）——这是**刻意**，不是疏忽。
- 子沿用父的折叠策略，因此一个被折叠的子会多付一发摘要调用。

### 18.6 明确不做

`notifyParent` 投递（只打一行日志）、子自己的 cwd、递归 `delegate`、跨进程 cancel、把 `tail` 接给模型、名册与账本的 TTL 归档、跨 FDE 的全局在飞统计（那要迁移）、名册进 DB 建表（`removeRecord` 一走，归档本就是宿主的责任）、子 run 作为历史会话出现。

这份清单上只有一项后来做了：**子的停止按钮**（#1302 T6.3/D1）。`DelegateActivityBar` 给每一行活态子（`queued` / `running` / `cancelling`，最后这一种禁用并写「已请求停止」）渲染一颗「停止」，POST 到**子会话自己的** `POST /api/sessions/:id/stop`——这也是父会话空闲时唯一能停子的路（workbench 自己的停止动作在 `activeRunId` 为空时直接 return）。其余各项仍未做。

### 18.7 M1：子 run 由 agentd 另起 worker 进程执行（issue #1301）

同进程模型（§18.1–§18.4）被**远程**模型取代。现在成立的事实：

1. **子就是 `trigger_kind='subagent'` 的普通 run。** 父 worker 的 `runChild`（`delegation.js`）是薄壳：
   组一条**可中止、有界超时**的 `submitRunRequest` IPC（`subagent_run_request`），把回包/抛错**归一成子的结局**——
   绝不让子的失败上抛到父。它不再同进程调 `runToolLoop`。
2. **agentd 掌管子生命周期。** 收到 `subagent_run_request` 就 POST `/subagent-sessions`（容器 token + 父
   `X-Claim-Token` + `task`），拿回**完整子 ticket**（带 `session_kind` + `lease_until`），建子 ctx 放进
   `state.runs`（附 `parentRunId` / `childRunId` / `foreground` / `parentReqId` / `deadlineTimer`），再 `spawnWorker`。
   子**不走 portal 队列认领**（重启子就死，`max_attempts=1`）。
3. **子 profile（三层）。** 声明层：`worker.js` 按 `ticket.session_kind==='subagent'` 门控 ⇒ 只给 file + shell
   （无 `delegate`/`note_*`/skills/MCP/recall）、系统提示用子 profile、关 reflection/judge、轮数无界。
   执行层：`executeTool` 按本 run 声明集做白名单。服务端：agentd 拒来自子 ctx 的 `subagent_*`（深度 1）。
4. **watchdog 豁免。** `sweepWatchdog` 只看 `lastIpcAt`；一个「因等活着的前台子而零 IPC」的父被豁免
   （否则它自己的 `lastIpcAt` 会误杀）。子由它自己的 watchdog 与 deadline 管。`onChildLiveness`（父侧保活）**已删**。
5. **停父不杀错、不丢用量。** `ipcRequest` 现接 `signal`（IPC 请求可中止）；对父 `abortRun` 会级联停前台子，
   故被杀的父仍上报非零用量、子也走到终态。
6. **deadline 在 agentd 计时**（先 ABORT、宽限后 SIGKILL）——worker 内定时器在事件循环卡死时不触发。
   ticket 里没有 deadline 字段，故 `runChild` 带 `deadlineMs`（源自 `ERIX_DELEGATE_CHILD_TIMEOUT_MS`）、由 agentd 计时。
7. **子 cwd 继承**（portal body 不收 cwd）；agentd 做 realpath 包含校验，越界返回工具错误（不静默回退）。
   子以自己的 cwd 建 jail。
8. **终态 U2 带 `final_text`**（只有子自己的会话读得出回答），有界重试，且绝不拖住父的 IPC 回包（回包在 `RUN_FINISHED` 就发）。
9. **容量准入在 agentd。** 主槽保持 2；新增 `ERIX_AGENTD_CHILD_CAPACITY`（M1 = 2）。agentd 在 await portal **之前**
   同步预留子槽、失败释放；满了 ⇒ 立即工具错误、不重试、不排队。`claimLoop` 的空位算式（`capacity − state.runs.size`）
   **排除子**。
10. **删掉的代码：** 同进程子 `runLoop`；每子 `writer` 覆盖（子 worker 用自己的 ctx 签名）；`SUBAGENT_ABORT` / `abortSubagent`
    （父停止 / 丢租时 agentd 级联停前台子）；`ctx.subagents`、`subagent_session_request`/`subagent_run_finish`、心跳子循环、
    以及 `applyHeartbeatLeaseLost` 的子分支（通用分支置 `dropped` 且不上报；现由 `cleanupRun` 保证给父回包）。
11. **新旧混跑。** worker 与 agentd 同镜像 ⇒ IPC 无兼容问题。新 agentd + 旧 portal（响应**无 `ticket`**）⇒
    用子 token 把行标 failed + 回工具错误（`subagent_session_unsupported`）——**不是**退回复制父 ticket。

---

### 18.8 M3 T11a：delegate 控制面读 DB（issue #1304）

上游 `createDelegateTool` 没有可注入的名册读口，`list`/`status`/`result`/`tail`/`cancel` 五个 action 此前直读父本地
名册文件。本站把 delegate 的**读侧真相改成 DB**：宿主 `runner/lib/delegation.js` 的 `execute` 包装拦下这五个 action
（`run` 不变），转 `subagent_control_request`（§5 IPC 表）→ agentd `subagentControlRequest` 代父发
`POST /api/internal/subagent-control` → portal `controlSubagent` 读 DB。**判据**：删名册文件后五个 action 仍回答正确。
名册文件此后只是引擎自身簿记（reconcile/租约）；**#270101-01 起 portal UI 的 `GET /api/sessions/:id/delegates` 也已改读 DB**（portal.md §4.4c），名册文件不再是任何端点的数据源（`withLedgerMirror` 写侧保留待后续另单撤除）。

- 作用域按**父会话**（`chat_sessions.parent_session_id`），不按父 run ⇒ 修了文件读侧的跨 run 盲点。
- `state` 封闭 5 值映射（不发明 `timeout`/`interrupted`）；`cancel` 是唯一写（置 `cancelling`，不直写 finished）。
- 控制面完整契约见 `docs/api/portal.md` §9.12c；设计与判据表见 `docs/design/subagent-sessions.md` §16 / `.zh.md` §16。

---

### 18.9 M4：后台派发的同步受理屏障（issue #1369）

全后台化下上游 `executeTool` 的 detached 分支**不 await** `runChild`——无论 agentd 最终接受还是拒绝，它都先回一个 `{ok:true,runId,state:'running',background:true,detached:true}`。于是**所有派发期的明确拒绝都被藏成假 `ok:true`**：模型告诉用户“已派发”，但 `delegate status/tail <runId>` 答 `not_found`、UI 无行、**永无完成通知**（幽灵 runId）。修复不动上游，只在宿主 `execute` 加屏障。

1. **`runChild` 留存原始派发 IPC 的落定**：按 `childRunId` 用一个**独立观察者**（`Promise.resolve(ipcPromise).then(ok, err)` ⇒ 永不 reject 的 `{kind,value|error}`）登记。观察在 `await` **之前**同步挂上，因此覆盖「IPC 先于 `execute` 取值就已 settle」。条目**不一 settle 就删**——保留到屏障消费（外加 `>2×超时` 陈旧项淘汰防泄漏）。
2. **`execute` 屏障**：对 `action==='run'` 且上游返 `ok:true …detached:true` 带 `runId` 的结果，最多等该落定 `DISPATCH_ACK_TIMEOUT_MS = 15_000`（导出；可用 `dispatchAckTimeoutMs` 注入）：
   - **精确 ack** `{state:'running', background:true, detached:true, childRunId}` 且 `childRunId === runId` ⇒ **原样**返回上游 `{ok:true,…}`（普通终态结果**不是** ack；后台语义不变——父仍可立即结束）。**屏障比对的 `runId` 是引擎 id** `sub-<uuid>`（`createDelegateTool` 的 `acquire` id），所以 `sendDetachedAck` 必须回这个引擎 id（`childKey`），**不是** DB run id——见第 6 点。
   - **明确拒绝**（`SUBAGENT_RUN_RESPONSE ok:false`：`child_capacity_full` / `invalid_cwd` / `cwd_out_of_project` / `parent_gone` / `parent_run_not_active` / `lease_lost` / `fork_failed` / `run_data_failed` / portal 4xx；`child_already_running` 例外见下方判据）⇒ 模型可见 **`{ok:false, runId, reason:<code>, error:<message>, retryable:<bool>}`**（绝不 `ok:true`）；本地名册行标终态（`failed`）并用上游 `recordChildTerminal` 释放租约（best-effort、只 warn、**不重写 portal**——ticket 之后失败已有 agentd 的 `failChildRow*`/`finishChildRowAborted*` 兑底）。
   - **不确定**（屏障**超时**，或 IPC `ipc_timeout` / `aborted` / `ipc_closed`——子可能已 spawn）⇒ **`dispatch_unconfirmed`**：保留 `detachedLive`、**不**清名册/租约、**不**自动重派。晚到的 ack 不回改已返回的结果，但子仍 status 可查（`delegate status <runId>`），让模型去确认而不是盲目重派。
3. **三态 `isRunAlive`**（`true`/`false`/`undefined`）：本 worker 派发且未见终态的子⇒`true`（即使租约超龄）；本 worker 确知死的子（明确拒绝已清理 / 已报终态，记在 `detachedKnownDead`）⇒`false`；**其余（如别的父的活子）**仅当盘上租约的 `acquiredAt` 超过 `UNKNOWN_LEASE_MAX_AGE_MS = 300_000` ms（子最大 deadline 240s + 60s 余量；#1373——陈旧/孤儿租约不得永久占满配额）时⇒`false`，否则⇒`undefined`。上游 `capacity.js` 的 `reclaimReason` 只把 `=== false` 当 `run-dead`（优先于 pid），其余一律保留——旧布尔（`detachedLive.has(...)`，对别的父的活子答 `false`，让本地容量 sweep 回收了**活**租约）被换为对未超龄未知租约 fail-safe 的 `undefined`，超龄未知租约可回收（#1373）。
4. **取消竞争**（`startSubagentWorker`）：用户 stop 已把 portal 行置 `cancelling`；mark-running 的 `PUT /runs/:id/state` 此时回 `200 {state:'cancelling', idempotent:true}`（**不抛**、**不改回** `running`）。agentd 现在读响应体，`state !== 'running'` 时**不 spawn**——摘 ctx、行保持 `cancelling`（不重复写终态；portal 行由 **reaper 在租约 ~90s 到期时收敛**，即该行保持 `cancelling` 的上界），并回父一条明确拒绝 **`cancelled_before_start`**（经 `rosterTerminationForCode` 归 `aborted` 终态），使屏障走明确失败分支（模型得到确定回答 + 宿主释放本地租约）而不是 `dispatch_unconfirmed`，`runChild` 也立即返回而不是干等 IPC 超时。
5. **预留双算窗口**：`subagentRunRequest` 过去只在外层 `finally` 才 `reservedSubagents -= 1`，慢 mark-running PUT 期间该子被 `state.runs` 与预留**两处同时**计数 ⇒ 并发下提前 `child_capacity_full`。现在预留**在 ctx 入 `state.runs` 的同一同步步**转成交付（`countSubagentRuns() + reservedSubagents` 永不双算）；未交付路径（早退/抛错/`child_already_running`）仍释放。
6. **两个 id 空间（PR #1371 两个 BLOCKER 的根因）**：一个子 run 有**两个** id——**引擎 id** `sub-<uuid>`（`createDelegateTool` 的 `acquire` id = 宿主 `runId`；agentd 存为 `childCtx.childKey`）与 **DB run id**（`ticket.run.id`，portal `runs` 行的新 uuid，`childCtx.runId`，`state.runs` 的键）。二者**永远不相等**。一切面向父的接口——detached ack 的 `childRunId`、`SUBAGENT_CHILD_TERMINAL` / `SUBAGENT_LIVE_CHILDREN` 载荷、`recordChildTerminal` 的 `runId`（父名册 + 租约）、待报终态表的键、`subagentCancelRequest` 的查找（`msg.child_run_id`）——统一用**引擎 `childKey`**；而一切 portal DB 操作（U2 终态写、行状态、claim token、队列）保留 **DB `runId`**。#1369 前两者都用 `childCtx.runId`，于是：屏障的 `childRunId === runId` 永不相等（每次成功都退化成 `dispatch_unconfirmed`），且 `recordChildTerminal` / `release` 恒 `not_found`（**叠加的租约槽位永不归还**——三态化后旧的“误回收兼带还槽”兜底已消失，租约池会堆到 `maxConcurrent` 饱和）。单测两侧回声同一个 id 会掩盖这个 bug；`#1369-REVIEW ①②③` 用 `childKey ≠ runId` 的真实形状钉住契约。
   - **超龄未知租约兜底（#1373）与代价**。盘上租约的 `acquiredAt` 超过 `UNKNOWN_LEASE_MAX_AGE_MS = 300_000` ms（子最大 deadline 240s + 60s 余量）的**未知**租约判死（`false` ⇒ `run-dead`，本地容量 sweep 可回收），因此旧 worker / 崩溃 / 此前 0700 delegation 目录权限 bug 留下的残留租约不再永久占满配额。**未超龄**的未知租约仍答 `undefined`（fail-safe 保留；上游 `roster.reconcile` 把这类 running 记录标 **`unverified`** 且原样不动），所以别的父的活子（寿命 ≤ 240s）不会被误收。代价/取舍：若 agentd 已死/崩溃而子 worker 仍活着，该孤儿租约可能在 300s 后被回收（上界 = 240s 最大 deadline + 60s 余量）。同一谓词也被 `roster.reconcile` 使用：超龄未知的 running 记录会被标 `interrupted`（自愈方向；读侧读 DB，§18.8 / §16）。**300s 阈值背后的时间假设（已记录的取舍，#1375）**：它依赖生产墙钟 `Date.now()` 与派发延迟——`acquiredAt` 由父 worker 在 agentd 收到请求**之前**写入，60s 余量只需覆盖正常 IPC/派发延迟；若系统时钟大幅前跳，或派发延迟超过这 60s 余量，一个「未知但活着」的子的租约理论上仍可能被回收（本进程自己派过、记在 `detachedLive` 的已知活子不受影响——活就是活，与盘上年龄无关）。

**判据**（`runner/test/delegation-admission.test.js`、`agentd-subagent-lifecycle.test.js` 的 `#1369-*`）：`child_capacity_full` 拒绝产出模型可见 `ok:false`（非 `ok:true`）且名册终态 + 租约释放；成功 ack 仍 `ok:true`；超时 / `ipc_*` / abort 产出 `dispatch_unconfirmed` 且不清理；mark-running PUT 回 `cancelling` 不产生 worker 且回 `cancelled_before_start`；慢 PUT 并发不双算；别的父的活租约在本地 sweep 下存活、而明确拒绝的租约被回收；`child_already_running` 回 `ok:false` 但**不**清同名活子的名册/租约；`sendDetachedAck` / `recordChildTerminal` / 通知 / 播种 / cancel 全用**引擎 `childKey`**（`#1369-REVIEW ①②③` 用 `childKey ≠ runId`）。撤任一实现对应测试必红。

## 附录：关键上游事实速查（erix-agent v0.3.5 实测）

| 事实 | 位置 |
|---|---|
| `LoopEvent` typedef（8 类 union） | `src/loop.js:532-543`（union 在 :533） |
| `JudgeEvent` typedef | `src/loop.js:545-552` |
| `runToolLoop` 参数 typedef | `src/loop.js:562-617` |
| 返回值 typedef（`termination` union 在 :622） | `src/loop.js:618-626` |
| abort → `termination.reason="aborted"` 映射（`fail()`） | `src/loop.js:712-717` |
| `emitEvent` 同步 void（`onEvent?.(event)`） | `src/loop.js:1124-1126` |
| resume 去重（`executedToolIds` / `checkpointResults`） | `src/loop.js:1179-1180` |
| checkpoint 成对判定（`hasCheckpointStore`） | `src/loop.js:1181-1184` |
| fail-closed 抛 `checkpoint_failed`（工具执行前/后） | `src/loop.js:1249-1255` / `:1317-1322` |
| `TranscriptStore` 接口 typedef（6 方法） | `src/store/file.js:186-194` |
| dedupKey → recordKey / 追加前去重 | `src/store/file.js:51-56` / `:167` |
| checkpoint 覆盖写（tmp+rename）；`appendCheckpoint` = `saveCheckpoint` 别名 | `src/store/file.js:279-297` |
| 公共导出清单（runToolLoop / providers / store / config / 压缩 / judge） | `src/index.js` |
| tools 子路径导出（jail / file-tools / registry / providers / recall） | `src/tools/index.js:1-9` |
| package exports（`.` / `./tools` / `./contract-tests`） | `package.json:23-27` |
| 会话管理/skills/MCP 为永久非目标 | `docs/requirements.md` §2「非目标（永远不做）」 |
| 宿主升级注意（fail-closed / 显式 task / adapter 包重试 / judge 默认） | `docs/host-upgrade-guide-v030.md` §0 / §1 |
