# Checklist 门禁与自动评审（设计草案）

> 简体中文 · [English](checklist-gate.md)

> 状态：**独立设计草案，押后** —— 等当前 application 书架/生命周期变更完成后再考虑。关联总设计：#1244。尚未承诺实现。
> 本文记录 checklist 库 / 场景绑定 / agent 做题评估的思路，以及「评审 agent 在哪里跑」的决定（方案 C，长驻容器 + 严格串行）。

## 1. 范围

- 可复用的 **checklist 库**：场景 / 清单 / 带版本的检查项，类似 CI gate。
- **场景绑定**：把 checklist 挂到状态转换上（例如 `playground_to_idea`、`idea_to_project`、`release_approval`）。
- **评估运行**：每次提交创建一次评估快照，记录逐项结果与证据。
- **打分与证据（无自动审批）**：评审 agent 回答 checklist 问题、记录 verdict/评分/证据；每一次转换/发版决定都由人审批（发版由 admin 决定，含 test revision）。
- 当前明确不做：与当前 application 注册表/书架工作的实现细节。

## 2. 模型

### 2.1 库、绑定与运行时表

- 定义侧（**master-detail**）：`checklists`（头：`name`、`version`、`scope` = `transition` | `release`、`applies_to` = transition key 或 `release`、`status` = `draft` | `active` | `retired`）与 `checklist_lines`（条目：`line_key` 稳定键、`order_no`、`title`、`prompt`、`check_type` = `mechanical` | `agent` | `human`、`mechanical_check_key`、`blocking`、`route` = `return_to_user` | `to_approver`）。已发布版本不可变——新版本就是新的一行 `checklists` 带自己的 lines；一个场景（`scope` + `applies_to`）可绑定多个 checklist。
- 运行时侧（**master-detail**）：`checklist_evaluations`（头：`checklist_id` + `checklist_version` 快照、`subject_type` = `transition` | `release`、`subject_id`、`application_id`、`commit_sha`、`run_id`、`session_id`、状态、时间戳）与 `checklist_results`（明细：每个 `line_key` 一行 verdict/score/reason/evidence；append-only；`UNIQUE(evaluation_id, line_key)`）。提交时快照 checklist 版本；之后改库不改旧评估。
- 转换 key 写在代码里（状态机拥有它们；admin 不能发明转换 key）。

### 2.2 检查类型

- **机械检查**：平台侧写死在代码里的确定性函数注册表（`check_key` → 函数），由 checklist 项选择；例如目录/git/仓库验证、无 pending 转换、commit 在 main 上、Gitea 可达（fail-closed）。**语义查重不是机械检查**——它是 agent 项（application-shelf §8.3），绝不关键词/字符串匹配。
- **Agent 检查**：问题/prompt + 期望结果 schema（verdict + reason + evidence）；由平台侧评审 agent 执行，不是让申请人自己的容器 agent 做。包含语义查重。
- **人工确认**：审批人在业务面审批 UI 中确认；审批人不能确认自己提交的请求。

### 2.3 打分与人工决定（无自动审批）

- 机械检查在配置为硬门禁时直接阻止；agent 项产出结构化 verdict/评分与证据；human 项必须显式确认。
- **没有自动审批**：评分只是证据；每一次转换与每一次发版（含 test revision）都由人审批——`playground → idea` 由直接主管，`idea → project` 与发版由 admin。
- **评估完成后的路由**：逐条的 `blocking` 与 `route` 决定结果去哪——有 `blocking` 项失败（且 `route = return_to_user`）则评估为 `blocked`，subject 退回 owner（发版为 `precheck_failed`；转换退回/拒绝），并**每个失败项开一条 `application_issues`**（带 reason + evidence + `evaluation_id` + `line_key`；owner 或 owner-agent 修好后重提）；无 `blocking` 项失败则评估为 `to_approval`，subject 进审批队列，`to_approver` 的结果（含 advisory 失败项）在审批人的决定页展示。`error`/`timeout`/`cancelled` 回落人工复核。分数只是证据，审批人仍要做决定并写理由。
- 不确定/error/失败项回落人工复核，绝不自动通过。
- agent 输出只是证据/建议，不是可信代码；要防申请人文件里的提示注入；override 必须填理由 + 审计。
- 每次评估、评分、override、绑定/版本变更都写 `audit_log`。

## 3. 评审 agent 在哪里跑？（已定：方案 C，长驻 + 严格串行）

转换/发版要「做题」时，需要执行环境（工具、仓库访问、LLM，可能还要跑测试）。考虑过的候选：

### 方案 A —— 跑在目标 FDE 容器里

- 优点：项目环境/依赖本来就在，不需要新容器类型。
- 缺点：申请人控制容器、仓库和环境；提示注入/篡改风险；评审会共享申请人的密钥/工作区；不是独立评审。

### 方案 B —— 每次评估起一个隔离的临时 checker 容器（v1 未选）

- 每次评估一个全新容器（或一小池可复用 worker），与申请人的 FDE 隔离。
- 从 Git 托管只读 clone 精确 commit/ref 到干净工作目录；在里面跑机械检查与评审 agent。
- 使用自己的 LLM binding/token 与评审所需 runner-tool 授权；资源/时间限制；不接触申请人密钥；日志/证据/产物留存；评估后销毁容器。
- 缺点：需要通用 checker 镜像/工具链或项目声明的 setup 步骤；启动/成本；依赖可复现性；到 Git 托管/LLM 的网络路径；`idea → project` 仓库可能还没推到 Git 托管，不一定能 clone。未选：平台改为把只读副本暂存进 `projects_ro`（§3.3）。

### 方案 C —— 专门的「数字员工」工位（评审 FDE）

- 一个持久的非人类账号，有自己的 FDE 容器/工作区、LLM binding、runner-tool/MCP 授权；为团队/区域跑评估任务。
- 优点：工具链/缓存持久、身份稳定，可以像 FDE 用户一样给它一个「工位」；能处理很多评估。
- 缺点：多一个 FDE/席位；评估之间必须强制隔离（每次评估独立工作目录/容器、清理）；扩展/排队；它的凭据/权限要收窄。
- v1 决定（application-shelf §3.5）：专用不可登录 reviewer 服务账号 + `reviewer` 角色 + **一个长驻专用 FDE 容器**，评估**严格串行**；平台把每次评估的只读副本暂存到该容器稳定的 `projects_ro` 挂载里（§3.3）——不重建容器、不改挂载。未来 checklist-gate 可加池/更多角色。未定：未来扩展/池形态，以及是否需要完整 FDE 工位或轻量 checker worker。

**admin 容器变体**：把 checker 跑在 admin 的 FDE 容器里，技术上只有在 admin 账号有工位（`fde_name` + 容器）时才成立。内置 bootstrap admin 没有 `fde_name`/容器，而且 admin 账号可能是人的个人工作区。建议用**admin 拥有的专用评审账号/容器**（数字员工式），而不是个人 admin 容器；如果确实用 admin 容器，应专用于评审任务，不混入人的工作/密钥。

### 方案 D —— portal 侧无容器 worker

- 只适合确定性/机械检查；无法忠实跑项目构建/测试或使用项目运行时；单独不足以做 agent checklist 评估。

### 3.1 接单钩子（无需入站通道）

- FDE 容器不 publish 端口、没有入站控制通道；所有平台交互都是出站。现成钩子是 **run 队列 + agentd 长轮询 claim**：agentd 通过 `/api/internal/claim` 领任务（长轮询 hold + DB NOTIFY 唤醒），portal 在事务里写 `run_queue` 行。
- **评审身份**：v1 用不可登录的**服务账号** + 专用 `reviewer` 角色 + 专用 FDE 容器（application-shelf §3.5），不是人类 admin 容器。调用方是平台本身：portal 派持久任务；reviewer 容器的 agentd 认领并运行平台 reviewer agent（system prompt + runner tools）。没有人类聊天 UI；人类只看任务/评估状态/审计。
- 建议流程：转换/发版提交时，portal 钉死 commit SHA（见 §3.3）并创建 `checklist_evaluation`（`pending`），为 reviewer 服务账号入队一条评审 run（run ticket 扩展 `evaluation_id`、checklist 版本快照、application/commit 上下文）；评审 agentd 通过现有 claim 循环领走，跑 worker，通过 `evaluation.submit` 提交结果；随后 portal 计算路由结果（`blocked` + `application_issues` 行，或给审批人的 `to_approval`）——评分只作证据，审批仍由人做。评审 run 的 session 使用 `chat_sessions.subject_type='evaluation'`、`subject_id=<evaluationId>`（见 application-shelf §5.3），不注册假 application。
- 不需要新的入站 webhook/钩子。复用现有 lease/attempts/重试/超时语义；评审容器停机或忙时任务留在队列；评审容器像 FDE 工位一样对账/供给。
- 替代方案：portal 侧事件/通知只负责唤醒评审；真正任务仍必须是一行持久化队列记录（DB 是真相），不能只靠内存推送。

### 3.2 评审需要的工具集

- runner 内置工具：文件读写与 shell —— **暂存副本只读**；写入与 shell 只在 reviewer 的可写工作区 `~/review/<evaluationId>` 内运行。副本由 portal 按 §3.3 准备，不是评审自己从 Git 托管 clone。**评审不对副本跑 `git` 命令**（申请人的 `.git/config` 可带 `core.fsmonitor`——用户可控代码；副本反正不含 `.git`；git 事实走平台侧：git-light 快照 + Git 托管 API）。
- 平台能力走 **runner tools，用 agentd per-container token 调 portal internal API**，不走 MCP：
  - `checklist.get` / 评估上下文（问题、版本、schema）——注入 run ticket，免往返；
  - `application.get`（application 元数据、repo 绑定、commit SHA）——注入 run ticket；
  - `repo.verify` / Git 托管读检查（仓库/commit 在 main 上验证）；
  - `evaluation.submit`（写逐项结果/评分/证据）——评估上唯一的写能力；
  - `issue.create` —— 为 owner 开一条 `application_issues` 行（在 application 页面展示；owner 或 owner 的容器 agent 在新会话里修）；服务端从评估上下文推导 `application_id`；按 `(evaluation_id, line_key)` 幂等。评审**不写文档**；文档归 owner（`docs.get/docs.update` 属于 owner/owner-agent）；
  - 不允许 admin console API、不接触 host 密钥、不访问申请人 FDE 文件系统或注入的密钥（快照只含暂存的目录副本；已提交的仓库密钥按不可信证据处理）。
- 不使用平台内置 MCP server；`/MCP` 只留给外部客户端（见 application-shelf §11）。

### 3.3 副本暂存与 `projects_ro` 只读挂载

- **请求时钉死 commit**：收到转换/发版请求时平台钉一个**精确 commit SHA**，之后永不再重读。`release` / `project` scope 的 SHA 是 **Git 托管只读 API 读到的远端 `source_branch`（默认 `main`）head**（不可达时 fail-closed）；`idea → project` 的 SHA 是**容器侧即时扫描事实上报的本地 HEAD**（git-light `facts.repos[]` 的 `head_sha`）——`idea` 仓库可能还没推到 Git 托管。portal 不在宿主跑 git 命令（D9：portal 零 git 操作）；唯一读 `.git` 文件的地方是 Git 托管绑定校验以**纯文本**读 `.git/config`（application-shelf §8.4）——从不执行它。
- **前置条件**（请求时从容器侧即时扫描事实校验，不做宿主 git 探针）：当前分支 = `source_branch`；**工作区干净**（无未提交改动、无未跟踪文件）；`release` / `project` scope 还要求**已推到远端**（本地 `source_branch` == 远端 `source_branch`）。任一条件不满足 ⇒ 请求被拒 / 预检失败并保存理由，为 owner 开一条 `application_issues`（提交/清理/推送后重提）；不猜。目录没有 `.git`（遗留/坏了）⇒ 评估以保存的理由失败，评审开一条 `application_issues`。
- **平台暂存只读副本，不是评审 agent 自己拉**：portal 在宿主机把 application 目录 copy 到 `<userSpaceRoot>/<reviewerFde>/projects_ro/<evaluationId>/`（temp-dir + rename；realpath 检查拒绝 symlink/路径逃逸），排除清单：`node_modules`、`.git`、`dist`/`build`、`.venv`、缓存目录（文件系统支持时用 `cp --reflink=auto`）。因为要求工作区干净且（发版/project）已推，副本内容等于钉死 commit 内容——不再有未提交文件标注。仓库里已提交的密钥属于评审对象（不可信证据，不注入 reviewer 环境）。
- **长驻 reviewer 容器，严格串行**：一个专用 reviewer 容器带稳定的 `projects_ro` 只读 bind 挂载（宿主机 `<userSpaceRoot>/<reviewerFde>/projects_ro` → 容器 `/run/erix/projects_ro` `:ro`；application-shelf §5.2）。因为整棵 `projects_ro` 在容器内可见，评估在该容器内**严格串行**：同一时刻只存在一个 `<evaluationId>` 子目录，评估进入终态即删除，崩溃遗留目录由 sweeper（portal 侧周期性清理循环：定时扫库/扫盘、幂等删除孤儿残留与过期状态）清。**不用**每次评估的临时容器；同一容器并发评估被否决（会互相暴露子目录）。
- **可写工作区与 run cwd**：reviewer 有可写工作区 `~/review/<evaluationId>`（唯一 review-workspace 根；为它和 `projects_ro` 只读路径扩展 session/run-ticket cwd 白名单，避免为评审注册假 application）。文件 jail 的 root 就是该工作区；shell 在其中运行；暂存副本永不可写。证据/结果必须提交到平台（DB/artifacts），不能只留在工作区。因为容器长驻，每次评估后清理该次评估状态：暂存副本、`~/review/<evaluationId>` 以及该次评估的临时/home 暂存；每次评估用新 session（不复用跨评估 session）。
- **清理**：评估进入终态（已提交或失败）后，平台删除 `<projects_ro>/<evaluationId>` 和评审工作区；崩溃遗留目录由 sweeper（同一周期性清理循环）清理；提交的结果/证据按保留策略留在平台存储。
- **隔离与密钥边界**：reviewer 容器不得挂载申请人 FDE 文件系统或平台/owner 密钥，只暴露本次评估暂存副本的只读目录。副本目录要用安全属主/权限创建，拒绝 symlink/路径逃逸。不注入申请人 `.env`/密钥；仓库里已提交的密钥属于评审对象，按不可信证据处理，不注入 reviewer 环境。

### 3.4 超时、存活检查与平台大总管 agent

- **权威看门狗（watchdog：portal 里定时跑的确定性检查器，不是 LLM）**：portal 的 sweeper 循环（定时周期扫描，与现有 reconciler/reaper 同形，例如每 15–30s 一拍）负责评估 deadline 与存活检查；它不依赖大总管 agent 是否在线。
- 评估状态字段：`status`（`pending` | `queued` | `running` | `blocked` | `to_approval` | `error` | `timeout` | `cancelled`）、`run_id`、`attempts`、`deadline_at`、`started_at`、`submitted_at`、`last_progress_at`（可选）。`evaluation.submit` 与 sweeper 用行锁/CAS 安全竞争：超时后的迟到提交被拒并审计；成功提交幂等。
- sweeper 检查：
  - 未提交且 `deadline_at` 已过 → 取消活跃 run（如有），置 `timeout`；按最大尝试次数重试，耗尽后回落人工审批；
  - run 已终态但没有 `evaluation.submit` → `error`（reason `no_submission`）（绝不自动通过）；
  - 容器/agent 存活：`containers.last_heartbeat` 新鲜度（agentd 心跳，默认 15s；沿用现有漏心跳规则）与 `run_queue.lease_until`/租约 reaper（周期回收过期 `run_queue` 租约的循环；现有过期租约处理）→ agent 死 ⇒ 标 run failed、释放/重排、清理工作区；
  - 评审 deadline 与现有 agentd worker watchdog（定时存活检查：worker 无 IPC 超过 300s 就判失败）和 run 队列租约分开；长评审需要周期 IPC/shell liveness 和单独的 review timeout 配置。
- **平台大总管 agent**：平台侧服务身份、无 FDE 容器（application-shelf §3.5/§3.6），消费任务/事件状态，读取评估、run 状态、session transcript/events、容器心跳和部分产物，督促容器 agent（append user turn/追加 run），验收提交/交付物是否存在且完整，要求修复，并通过创建/更新高级别 `platform_events` 升级未解决/停滞/不交作业的情况到管理员 inbox。它不替代确定性 watchdog、不能直接批准、不能绕过门禁、不能改仓库文件，且必须有上限（频率/超时/成本）。大总管不可用时，确定性 watchdog 仍会产生事件并升级给管理员。
- **读取 agent session**：reviewer 的 session/transcript/run events 已经由 runner 通过现有 internal API 落 portal DB（`chat_sessions` / `messages` / `run_events` / transcript store），不是只在容器里。reviewer run 使用 `chat_sessions.subject_type='evaluation'`、`subject_id=<evaluationId>`（见 application-shelf §5.3）。平台/大总管可通过 DB 或只读内部工具（`evaluation.get`、`run.get`、`session.transcript.read`、`run_events.list`）读取，不需要 exec 进容器。容器死了仍保留已落盘的部分 transcript/events；未 flush 的在途输出可能丢失；宿主机 `projects_ro` 快照仍可用于排查。

### 环境要求（任一方案）

- 精确 commit SHA/ref 快照；只读源码快照（portal 不做 git clone/checkout）。
- 跑项目检查/测试的工具链（通用镜像 vs 项目声明 setup）。
- Git 托管访问（不可达 fail-closed）、LLM binding、checklist 所需 reviewer runner tool 权限（不用 MCP server）。
- 不注入申请人 FDE 文件系统/密钥（快照只含钉死 commit 树或过滤副本；已提交的仓库密钥按不可信评审证据处理）；资源/时间限制；超时/重试；产物/证据保留；清理。
- 每个 commit/checklist 版本可复现结果；审计环境 id/容器/run。

## 4. 数据模型草案（未来）

- 所有新表用有序 ID 生成器 `newId(prefix)`（不用 UUID；不要复用 `notifications.newId()` 那个随机 32 位 hex）；登记前缀：`ckl` checklists、`cln` checklist_lines、`evl` checklist_evaluations、`clr` checklist_results（另有 `ais` application_issues，在 application-shelf §3.2 登记）；每个新 ID 列用导出的 DDL pattern/CHECK，新 DDL 走编号迁移（baseline `schema.sql` 保持冻结）。
- `checklists`（`id`、`name`、`version`、`scope`、`applies_to`、`status`、`created_by/at`、`updated_by/at`；`UNIQUE(scope, applies_to, version)`）
- `checklist_lines`（`id`、`checklist_id`、`line_key`、`order_no`、`title`、`prompt`、`check_type`、`mechanical_check_key`、`blocking`、`route`、`created_at`、`updated_at`；`UNIQUE(checklist_id, line_key)`）
- `checklist_evaluations`（`id`、`checklist_id`、`checklist_version`、`subject_type`、`subject_id`、`application_id`、`commit_sha`、`run_id`、`session_id`、`status`、`started_at`、`finished_at`、`created_at`；每个 subject 一条当前评估；审批工作台按 `(subject_type, subject_id)` 查最新评估——`application_transitions` / `application_releases` 不加 checklist 列）
- `checklist_results`（`id`、`evaluation_id`、`line_id`、`line_key`、`verdict`、`score`、`reason`、`evidence` jsonb、`created_at`；append-only；`UNIQUE(evaluation_id, line_key)`）
- 评审开的 issue 是 `application_issues` 行（application-shelf §3.2；有序 ID 前缀 `ais`），在 application 页面展示；字段包括 `evaluation_id`、`line_key`、`severity`（`blocking` | `advisory`）和部分 `UNIQUE(evaluation_id, line_key)` 做重试幂等。关闭策略：新一次评估同一 `line_key` 通过时自动关，或 owner/admin 手动带理由关。

## 5. 默认值与未决问题

**v1 默认值**（适用处值放 `runtime_settings`；不改设计就能调）：

- **超时 / 重试 / 存活**：复用现有 `run_queue` lease/attempts/reaper；评审 run `max_attempts = 2`；单次评估 deadline 默认 15 分钟；portal sweeper 节拍 30 秒；不另设存活 watchdog——靠现有 agentd 心跳 + 租约过期；超时后迟到的 `evaluation.submit` 被拒并审计；重试只针对基础设施失败（agent 死 / 租约过期 / 超时），不针对已提交结果；attempts 耗尽 ⇒ `error`（reason `no_submission` / `timeout`），回落人工复核，绝不自动通过。
- **大总管 agent 策略**：只读工具 + `nudge` 能力（`appendHostNoticeTurn` + `dedupKey`）；每个 evaluation/run 最多督促 2 次、间隔 ≥10 分钟；超限或 2× deadline ⇒ 升 `platform_events` 给管理员；不能批准、不能改仓库文件。
- **副本清理 / 保留**：终态立即删 `<projects_ro>/<evaluationId>` 和 `~/review/<evaluationId>`；sweeper（portal 侧周期性清理循环）每 5 分钟跑一次，删超过 1 小时的孤儿目录；排除清单写在代码常量（`node_modules`、`.git`、`dist`/`build`、`.venv`、缓存）；已提交证据留在 `checklist_results.evidence`；评审 session/transcript 跟现有 session 保留策略。
- **reviewer 服务账号**：一个 `reviewer` 服务账号（`account_type='service'`）+ 一个容器 + 平台付费的 LLM binding + `reviewer` 角色；不可登录、不可选为 supervisor/approver。
- **runner tools 契约 / 鉴权**：全走现有 internal API + agentd per-container token；`evaluation.submit` 是唯一写结果能力；`issue.create` 服务端推导 `application_id`、按 `(evaluation_id, line_key)` 幂等；`checklist.get` / `application.get` 上下文注入 run ticket（免往返）；`repo.verify` 是只读 Git 托管校验；不走 MCP。
- **评审 job schema**：扩展现有 `run_queue` ticket（不新开 job 表）——ticket 携带 `evaluation_id`、`checklist_id/version`、`application_id`、`commit_sha`、`subject_type/subject_id`；评估状态在 `checklist_evaluations`；lease/attempts/reaper 复用。
- **工具链 / 依赖**：v1 用标准 FDE 镜像；reviewer 只读代码/文档 + 平台机械检查；不跑项目构建/测试（项目声明 setup/check 命令是以后的事）。
- **issue 开单策略**：`blocking` / `return_to_user` 失败 ⇒ 每项开一条 `application_issues`；`to_approver` 失败 ⇒ 只进 `checklist_results`（审批人看，不开 issue）；环境问题（缺 `.git`、缺文档）也开 issue。结果永远写 `checklist_results`，issue 只是给 owner 的跟进面。
- **checklist 定义配置**：v1 放 admin console（admin-only 管理页/API）；transition key 仍由代码拥有；业务面不开放编辑。
- **`idea → project` 本地 HEAD 钉死 vs Git 托管绑定校验**：钉死的是容器侧即时扫描上报的本地 HEAD；绑定校验（application-shelf §8.4）仍以**纯文本**读 `.git/config` 的 `remote.origin.url`（不执行 git 命令）；「已推到远端」只对 release/project scope 要求，`idea → project` 门禁不要求。

**仍未决**：

- 若 checklist-gate 未来扩成池：worker 池形态、凭据/配额归属、审计。
- 提示注入/篡改防护；如何区分可信机械检查与不可信仓库内容。
- 成本/队列/超时/重试；证据保留时长；评估进度/结果/override 的审计与 UI。
- 与当前 `application_transitions` / `application_releases` 表的关系（评估关联；v1 表不加 checklist 列）。
- 管理员事件邮件/SSE 投递。

## 6. 押后

- 实现、DDL、UI、执行环境都等当前 application 书架/生命周期工作完成后再做。
