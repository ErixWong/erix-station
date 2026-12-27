# Checklist 门禁与自动评审（设计草案）

> 简体中文 · [English](checklist-gate.md)

> 状态：**独立设计草案，押后** —— 等当前 application 书架/生命周期变更完成后再考虑。关联总设计：#1244。尚未承诺实现。
> 本文记录 checklist 库 / 场景绑定 / agent 做题评估的思路，以及「评审 agent 在哪里跑」这个核心未决问题。

## 1. 范围

- 可复用的 **checklist 库**：场景 / 清单 / 带版本的检查项，类似 CI gate。
- **场景绑定**：把 checklist 挂到状态转换上（例如 `playground_to_idea`、`idea_to_project`、`release_approval`）。
- **评估运行**：每次提交创建一次评估快照，记录逐项结果与证据。
- **打分与证据（无自动审批）**：评审 agent 回答 checklist 问题、记录 verdict/评分/证据；每一次转换/发版决定都由人审批（发版由 admin 决定，含 test revision）。
- 当前明确不做：与当前 application 注册表/书架工作的实现细节。

## 2. 模型

### 2.1 库与绑定

- 转换 key 写在代码里（状态机拥有它们；admin 不能发明转换 key）。
- `checklists` / `checklist_versions` / `checklist_items`：可复用定义；已发布版本不可变；每项类型为 `mechanical`、`agent` 或 `human`。
- `checklist_bindings`：`transition_key` → checklist 版本，带 `blocking` / `order` / `enabled`；一个转换可绑定多个 checklist（通用 + 场景专用）。
- 绑定指向**具体已发布版本**（推荐，保证 gate 可复现）；发布新版本不会静默改变已有绑定。
- 提交时把绑定的 checklist 版本快照进评估；之后改库不改旧评估。

### 2.2 检查类型

- **机械检查**：平台侧写死在代码里的确定性函数注册表（`check_key` → 函数），由 checklist 项选择；例如目录/git/仓库验证、无 pending 转换、commit 在 main 上、Gitea 可达（fail-closed）。**语义查重不是机械检查**——它是 agent 项（application-shelf §8.3），绝不关键词/字符串匹配。
- **Agent 检查**：问题/prompt + 期望结果 schema（verdict + reason + evidence）；由平台侧评审 agent 执行，不是让申请人自己的容器 agent 做。包含语义查重。
- **人工确认**：审批人在业务面审批 UI 中确认；审批人不能确认自己提交的请求。

### 2.3 打分与人工决定（无自动审批）

- 机械检查在配置为硬门禁时直接阻止；agent 项产出结构化 verdict/评分与证据；human 项必须显式确认。
- **没有自动审批**：评分只是证据；每一次转换与每一次发版（含 test revision）都由人审批——`playground → idea` 由直接主管，`idea → project` 与发版由 admin。
- 不确定/error/失败项回落人工复核，绝不自动通过。
- agent 输出只是证据/建议，不是可信代码；要防申请人文件里的提示注入；override 必须填理由 + 审计。
- 每次评估、评分、override、绑定/版本变更都写 `audit_log`。

## 3. 评审 agent 在哪里跑？（核心未决问题）

转换/发版要「做题」时，需要执行环境（工具、仓库访问、LLM/MCP，可能还要跑测试）。候选：

### 方案 A —— 跑在目标 FDE 容器里

- 优点：项目环境/依赖本来就在，不需要新容器类型。
- 缺点：申请人控制容器、仓库和环境；提示注入/篡改风险；评审会共享申请人的密钥/工作区；不是独立评审。

### 方案 B —— 每次评估起一个隔离的临时 checker 容器（未来 checklist 扩展候选）

- 每次评估一个全新容器（或一小池可复用 worker），与申请人的 FDE 隔离。
- 从 Git 托管只读 clone 精确 commit/ref 到干净工作目录；在里面跑机械检查与评审 agent。
- 使用自己的 LLM binding/token 与评审所需 runner-tool/MCP 授权；资源/时间限制；不接触申请人密钥；日志/证据/产物留存；评估后销毁容器。
- 缺点：需要通用 checker 镜像/工具链或项目声明的 setup 步骤；启动/成本；依赖可复现性；到 Git 托管/LLM/MCP 的网络路径。

### 方案 C —— 专门的「数字员工」工位（评审 FDE）

- 一个持久的非人类账号，有自己的 FDE 容器/工作区、LLM binding、runner-tool/MCP 授权；为团队/区域跑评估任务。
- 优点：工具链/缓存持久、身份稳定，可以像 FDE 用户一样给它一个「工位」；能处理很多评估。
- 缺点：多一个 FDE/席位；评估之间必须强制隔离（每次评估独立工作目录/容器、清理）；扩展/排队；它的凭据/权限要收窄。
- v1 决定（application-shelf §3.5）：专用不可登录 reviewer 服务账号 + `reviewer` 角色 + 专用 FDE 容器；未来 checklist-gate 可加池/更多角色。未定：未来扩展/池形态，以及是否需要完整 FDE 工位或轻量 checker worker。

**admin 容器变体**：把 checker 跑在 admin 的 FDE 容器里，技术上只有在 admin 账号有工位（`fde_name` + 容器）时才成立。内置 bootstrap admin 没有 `fde_name`/容器，而且 admin 账号可能是人的个人工作区。建议用**admin 拥有的专用评审账号/容器**（数字员工式），而不是个人 admin 容器；如果确实用 admin 容器，应专用于评审任务，不混入人的工作/密钥。

### 方案 D —— portal 侧无容器 worker

- 只适合确定性/机械检查；无法忠实跑项目构建/测试或使用项目运行时；单独不足以做 agent checklist 评估。

### 3.1 接单钩子（无需入站通道）

- FDE 容器不 publish 端口、没有入站控制通道；所有平台交互都是出站。现成钩子是 **run 队列 + agentd 长轮询 claim**：agentd 通过 `/api/internal/claim` 领任务（长轮询 hold + DB NOTIFY 唤醒），portal 在事务里写 `run_queue` 行。
- **评审身份**：v1 用不可登录的**服务账号** + 专用 `reviewer` 角色 + 专用 FDE 容器（application-shelf §3.5），不是人类 admin 容器。调用方是平台本身：portal 派持久任务；reviewer 容器的 agentd 认领并运行平台 reviewer agent（system prompt + runner tools）。没有人类聊天 UI；人类只看任务/评估状态/审计。
- 建议流程：转换/发版提交时，portal 创建 `checklist_evaluation`（`pending`），并为 reviewer 服务账号入队一条评审 run（run ticket 扩展 `evaluation_id`、checklist 版本快照、application/commit 上下文）；评审 agentd 通过现有 claim 循环领走，跑 worker，提交结果；portal 更新评估（评分只作证据；审批仍由人做）。评审 run 的 session 使用 `chat_sessions.subject_type='evaluation'`、`subject_id=<evaluationId>`（见 application-shelf §5.3），不注册假 application。
- 不需要新的入站 webhook/钩子。复用现有 lease/attempts/重试/超时语义；评审容器停机或忙时任务留在队列；评审容器像 FDE 工位一样对账/供给。
- 替代方案：portal 侧事件/通知只负责唤醒评审；真正任务仍必须是一行持久化队列记录（DB 是真相），不能只靠内存推送。

### 3.2 评审需要的工具集

- runner 内置工具：文件读写、shell（对平台准备的快照可写副本操作；快照由 portal 按 §3.3 准备，不是评审自己从 Git 托管 clone）。**评审不对快照跑 `git` 命令**（申请人的 `.git/config` 可带 `core.fsmonitor`——用户可控代码；git 事实走平台侧：git-light 快照 + Git 托管 API）。
- 平台能力走 **runner tools，用 agentd per-container token 调 portal internal API**，不走 MCP：
  - `checklist.get` / 评估上下文（问题、版本、schema）——注入 run ticket，免往返；
  - `application.get`（application 元数据、repo 绑定、commit SHA）——注入 run ticket；
  - `repo.verify` / Git 托管读检查（仓库/commit 在 main 上验证）；
  - `evaluation.submit`（写逐项结果/评分/证据）——评估上唯一的写能力；
  - `issue.create` —— 为 owner 开一条 `application_issues` 行（在 application 页面展示；owner 或 owner 的容器 agent 在新会话里修）。评审**不写文档**；文档归 owner（`docs.get/docs.update` 属于 owner/owner-agent）；
  - 不允许 admin console API、不接触 host 密钥、不访问申请人 FDE 文件系统或注入的密钥（快照只含暂存的目录副本；已提交的仓库密钥按不可信证据处理）。
- 不使用平台内置 MCP server；`/MCP` 只留给外部客户端（见 application-shelf §11）。

### 3.3 快照准备与 `projects_ro` 只读挂载

- **平台准备快照，不是评审 agent 自己拉，且 portal 不做 git 操作**（D9：portal 零 git 写操作，包括 clone/checkout-on-behalf）：提交评估时，portal 在宿主机评审账号的 `projects_ro` 下暂存**application 目录的副本**（整棵工作树，含 `.git`），例如 `<userSpaceRoot>/<reviewerFde>/projects_ro/<evaluationId>/`，按显式排除策略（不执行 git 命令；跳过 `.env*`、`*.pem`、`*.key`、凭据目录等敏感文件），前提是无活跃 run。发布/评估另外钉一个**精确 commit SHA**（由请求方给，或从快照的 `.git` refs 按文件读取；绝不重新拉移动的分支）；**不检查工作区干净**——暂存副本里的未提交文件不属于本次发布（在报告里标注，不阻断）。Git 托管仓库的钉死 commit 通过 Git 托管只读 API 验证（`ls-remote` / API；不可达则 fail-closed），不是在 portal 里 `git clone/checkout`。**如果某个目录没有 `.git`（历史遗留/坏了），评审不静默失败：它开一条 `application_issues` 给用户，评估/预检以保存的理由失败。**
- **每次评估一个容器挂载（只挂该项目目录）**：reviewer 容器**按评估临时创建**，只把这次评估的快照目录只读 bind 进去（例如宿主机 `<userSpaceRoot>/<reviewerFde>/projects_ro/<evaluationId>` → 容器 `/run/erix/projects_ro/<evaluationId>` `:ro`），评估结束销毁容器。长驻 reviewer 容器 + 稳定整 `projects_ro` 挂载会让并发的评估子目录互相可见——否决。不用临时容器时，专用 reviewer 容器必须**严格串行**评估，一次只存在一个子目录、结束即删。每个 FDE 的稳定 `projects_ro` 挂载仍保留给 supervisor 只读副本（application-shelf §5.2）。
- **可写工作区与 run cwd**：容器有自己的可写工作区 `~/review/<evaluationId>`（唯一的 review-workspace 根；为它和 `projects_ro` 只读路径扩展 session/run-ticket cwd 白名单，避免为评审注册假 application）。文件 jail 的 root 就是该可写工作区；shell 在其中运行。不要把快照挂成可写。证据/结果必须提交到平台（DB/artifacts），不能只留在工作区。
- **清理**：评估进入终态（已提交或失败）后，平台删除宿主机 staging 目录 `<projects_ro>/<evaluationId>` 并销毁临时容器（或删除工作区）；崩溃遗留目录由 sweeper 清理；提交的结果/证据按保留策略留在平台存储。
- **隔离与密钥边界**：reviewer 容器不得挂载申请人 FDE 文件系统或平台/owner 密钥，只暴露本次评估快照的只读目录；快照目录要用安全属主/权限创建，拒绝 symlink/路径逃逸。快照是按排除策略暂存的目录副本（敏感文件已排除）；仓库里已提交的密钥属于评审对象，按不可信证据处理，不注入 reviewer 环境。不注入申请人 `.env`/密钥；如果快照不能完全无密钥，这个边界是明确的，不静默假设。

### 3.4 超时、存活检查与平台大总管 agent

- **权威看门狗是确定性平台服务，不是 LLM**：portal 的 sweeper 循环（与现有 reconciler/reaper 同形，例如每 15–30s 一拍）负责评估 deadline 与存活检查；它不依赖大总管 agent 是否在线。
- 评估状态字段：`status`（`pending` | `queued` | `running` | `submitted` | `failed` | `timeout` | `cancelled`）、`run_id`、`attempts`、`deadline_at`、`started_at`、`submitted_at`、`last_progress_at`（可选）。`evaluation.submit` 与 sweeper 用行锁/CAS 安全竞争：超时后的迟到提交被拒并审计；成功提交幂等。
- sweeper 检查：
  - 未提交且 `deadline_at` 已过 → 取消活跃 run（如有），置 `timeout`；按最大尝试次数重试，耗尽后回落人工审批；
  - run 已终态但没有 `evaluation.submit` → `failed`（reason `no_submission`）（绝不自动通过）；
  - 容器/agent 存活：`containers.last_heartbeat` 新鲜度（agentd 心跳，默认 15s；沿用现有漏心跳规则）与 `run_queue.lease_until`/租约 reaper（现有过期租约处理）→ agent 死 ⇒ 标 run failed、释放/重排、清理工作区；
  - 评审 deadline 与现有 agentd worker watchdog（默认 300s 无 IPC）和 run 队列租约分开；长评审需要周期 IPC/shell liveness 和单独的 review timeout 配置。
- **平台大总管 agent**：平台侧服务身份、无 FDE 容器（application-shelf §3.5/§3.6），消费任务/事件状态，读取评估、run 状态、session transcript/events、容器心跳和部分产物，督促容器 agent（append user turn/追加 run），验收提交/交付物是否存在且完整，要求修复，并通过创建/更新高级别 `platform_events` 升级未解决/停滞/不交作业的情况到管理员 inbox。它不替代确定性 watchdog、不能直接批准、不能绕过门禁、不能改仓库文件，且必须有上限（频率/超时/成本）。大总管不可用时，确定性 watchdog 仍会产生事件并升级给管理员。
- **读取 agent session**：reviewer 的 session/transcript/run events 已经由 runner 通过现有 internal API 落 portal DB（`chat_sessions` / `messages` / `run_events` / transcript store），不是只在容器里。reviewer run 使用 `chat_sessions.subject_type='evaluation'`、`subject_id=<evaluationId>`（见 application-shelf §5.3）。平台/大总管可通过 DB 或只读内部工具（`evaluation.get`、`run.get`、`session.transcript.read`、`run_events.list`）读取，不需要 exec 进容器。容器死了仍保留已落盘的部分 transcript/events；未 flush 的在途输出可能丢失；宿主机 `projects_ro` 快照仍可用于排查。

### 环境要求（任一方案）

- 精确 commit SHA/ref 快照；只读源码快照（portal 不做 git clone/checkout）。
- 跑项目检查/测试的工具链（通用镜像 vs 项目声明 setup）。
- Git 托管访问（不可达 fail-closed）、LLM binding、checklist 所需 reviewer runner tool 权限（不用 MCP server）。
- 不注入申请人 FDE 文件系统/密钥（快照只含钉死 commit 树或过滤副本；已提交的仓库密钥按不可信评审证据处理）；资源/时间限制；超时/重试；产物/证据保留；清理。
- 每个 commit/checklist 版本可复现结果；审计环境 id/容器/run。

## 4. 数据模型草案（未来）

- 所有新表用有序 ID 生成器 `newId(prefix)`（不用 UUID；不要复用 `notifications.newId()` 那个随机 32 位 hex）；登记前缀：`chk` checklists、`ckv` checklist_versions、`cki` checklist_items、`ckb` checklist_bindings、`evl` checklist_evaluations、`evr` checklist_item_results；每个新 ID 列用导出的 DDL pattern/CHECK，新 DDL 走编号迁移（baseline `schema.sql` 保持冻结）。
- `checklists`（`id`、`key`、`name`、`description`、时间戳）
- `checklist_versions`（`id`、`checklist_id`、`version`、`status`、`published_by/at`；`UNIQUE(checklist_id, version)`）
- `checklist_items`（`id`、`version_id`、`item_key`、`title`、`kind`、`check_key`、`prompt`、`blocking`、`params`、`order`）
- `checklist_bindings`（`id`、`transition_key`、`checklist_version_id`、`blocking`、`order`、`enabled`、时间戳）
- `checklist_evaluations`（`id`、`transition_key`、`transition_id` / `release_id` 二选一、`application_id`、`checklist_version_id` 快照、`status`、`score`、`environment`/`container` 引用、`triggered_by/at`、`finished_at`、`evidence`）
- `checklist_item_results`（`id`、`evaluation_id`、`item_key`、`kind`、`result`、`score`、`source`、`evidence`、`actor_id`、`created_at`）
- 评审开的 issue 是 `application_issues` 行（application-shelf §3.2；有序 ID 前缀 `ais`），在 application 页面展示。

## 5. 未决问题

- 环境选择：**每次评估一个临时 reviewer 容器**，只挂这次评估的项目目录（方案 B）；或专用 reviewer 容器**严格串行**评估；稳定整 `projects_ro` 挂载 + 并发评估被否决。
- 评审超时值、重试次数、存活阈值，以及 review run 是否需要专门的 watchdog/timeout override；迟到提交/重试如何与评估状态交互。
- 平台大总管 agent 策略细节（督促频率上限、重试/验收阈值、LLM binding/成本上限、具体工具面）与管理员事件邮件/SSE 投递。
- `projects_ro` 每次评估 staging 目录的刷新/清理调度。
- 快照准备细节：commit SHA 钉死来源、排除策略清单、权限/symlink 检查、保留/清理。
- reviewer 服务账号细节（容器供给/容量、LLM binding、runner tool 授权、工作区）；由 admin 管理，无人类登录/聊天。
- 评审 runner tools（`evaluation.submit`、`issue.create`、`repo.verify` 等）的契约与鉴权（agentd per-container token）；不走 MCP server。
- 评审任务 schema：扩展现有 `run_queue`/run ticket 还是单独 job 表；`evaluation_id`/checklist 版本/commit 上下文怎么传；重试/超时如何与评估状态交互。
- 若 checklist-gate 未来扩成池：worker 池形态、凭据/配额归属、审计。
- 任意项目的工具链/依赖 setup（通用镜像 vs 项目提供 setup/check 命令；构建/测试隔离）。
- issue 创建策略：评审什么时候开 `application_issues` 行，什么时候只在评估结果里报告。
- 提示注入/篡改防护；如何区分可信机械检查与不可信仓库内容。
- 成本/队列/超时/重试；证据保留；评估进度/结果/override 的审计与 UI。
- checklist 库/绑定在哪配置（业务面管理视图 vs admin console）、谁可编辑。
- 与当前 `application_transitions` / `application_releases` 表的关系（评估关联；v1 表不加 checklist 列）。

## 6. 押后

- 实现、DDL、UI、执行环境都等当前 application 书架/生命周期工作完成后再做。
