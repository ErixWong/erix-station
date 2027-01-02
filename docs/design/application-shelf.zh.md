# Application 注册表、书架与生命周期（设计草案）

> 简体中文 · [English](application-shelf.md)

> 状态：设计草案，待评审。总设计 issue：#1244；平台能力 MCP 范围：#1245。
> 本文汇总 issue 评论中已记录的决定；未决问题见 §14。

## 1. 范围与非目标

**范围内**

- 一等公民 `application` 注册表，作为 FDE 用户可工作对象的唯一真相源。
- 三种 application 类型（`playground`、`idea`、`project`）及其流转。
- FDE 用户面的书架（总览）页；现有 IDE 工作台变为从 application 进入后的工作区。
- 可见性规则、全平台业务 dashboard、supervisor 对直接汇报者的只读视图。
- 统一 session 模型：所有 session 都存 `chat_sessions`，绑定 `(user_id, subject_type, subject_id, mode)`；`subject_type`/`subject_id` 指向 application 或其它 subject 对象（见 §5.3）。
- `project` 的发布管理，定义到已批准 release + 手动交接这一步。
- 端口登记/预留与非法非 loopback 监听的定期清理。
- 平台能力 MCP 支持边界（只做注册；不做平台内置 MCP server）。

**非目标 / 当前明确不做**

- 在本平台内管理测试环境或生产环境；自动部署由 Azure DevOps 实现。
- 核心仓库与 Azure 深度绑定；Azure 交接放在核心之外（见 §9）。
- 平台内置 MCP server 把平台能力暴露为 MCP 工具；不做 `prompt`/`preview`/`apps.*` 的 MCP 工具。
- 每日分析日报 / FDE 评比（未来功能，单独开 issue；见 §14）。
- 替换现有项目级 `AGENTS.md` 文件或平台提示词注入路径。

## 2. 核心模型

### 2.1 application 注册表是真相源

- DB 里的 application 行是权威记录；磁盘目录不是项目注册表。
- 这取代 [`directory-as-project.md`](directory-as-project.md) 中 P5 的「目录即项目 / 无注册实体」。
- **注册表有行、磁盘目录不存在 ⇒ 报错，不允许进入该 application。**
- **磁盘有目录、注册表没有行 ⇒ 不进书架、不可进入。**
- 每个 application 目录都有本地 git 仓库；`project` 还要求平台 Git 托管上有已验证仓库（见 §8.4）。

### 2.2 类型与目录命名

| 类型 | 含义 | 本地 git | Git 托管仓库 |
|---|---|---|---|
| `playground` | 探索性工作；仅 owner 可见 | 必需 | 不要求 |
| `idea` | 提议方向，全平台可见 | 必需 | 不要求 |
| `project` | 正式项目，全平台可见，可进入发布生命周期 | 必需 | 必需且已验证 |

- 目录名**就是 application 的短 ID**：`~/projects/<applicationId>`。
- Application ID 采用从 `fde-workshop`（`packages/database/src/ids.js`）移植的有序 ID 方案：前缀登记表（`application: 'app'`）、31 字符安全集（`23456789abcdefghjkmnpqrstuvwxyz`）、定长主体 = 9 位时间戳 + 1 位工位 + 6 位同毫秒计数，总长 **`app_` + 16 = 20 字符**（贴全局约 20 字符约定）。同进程同毫秒严格递增、时钟回拨不倒退、拒绝采样去偏置、跨进程工位用 `ERIX_ID_SLOT`、未登记前缀直接抛、导出 `ID_BODY_PATTERN_SOURCE` 给 DDL CHECK。既有 UUID 表不改写；**所有新的注册表/流转/claim/评估表都用同一个有序 ID 生成器（`newId(prefix)`），不用 UUID**；登记前缀（如 `app` application、`atr` transition、`rel` release、`apc` port claim、`doc` application doc、`dcr` application doc revision、`evl` checklist evaluation、`ais` application issue），每个新 ID 列都用导出的 DDL pattern 做 CHECK。
- 显示名单独存，可为任意文本（中文/英文/混合大小写/空格）。每个 application 还可有**自定义 icon**（可空 `icon` 字段：预置 key/emoji 或平台托管的图片上传引用）；书架渲染时 icon 下面用小字显示标题。
- 旧目录由迁移工具重命名为新短 ID（§12）。

### 2.3 元数据存储建议

- 核心/查询/门禁字段放 `applications` 的结构化列（见 §3）。
- 长文业务档案（overview、requirements、design、operations、decisions、links）放 `application_docs`（v1 纳入；见 §3.2）。
- 流转/审批证据放流转/审批表；JSONB 只放证据快照，不用于要查询或门禁的字段。

## 3. 数据模型

### 3.1 `applications`

- `id`（20 字符有序 ID：`app_` + 16 位主体；见 §2.2）
- `display_name`
- `icon`（可空 text；预置 key/emoji 或平台托管的图片上传引用）
- `owner_user_id`
- `kind`（`playground` | `idea` | `project`）
- `status`（`initializing` | `active` | `archived`）
- `summary`（短摘要）
- 仓库绑定字段（`project` 用）：`repo_host`、`repo_org`、`repo_name`、`repo_branch`、`repo_verified_at`
- `created_at`、`updated_at`、`archived_at`、`archived_by`

创建/归档/删除规则：

- **创建**：FDE 用户从书架/API 创建自己的 application；目前不限制每用户数量。portal 创建注册表行和目录；**portal 不做 git init/commit**（D9）：owner 容器里的初始化 run 执行 `git init` + 初始 commit，runner 确认本地 git 仓库后 application 才变为 `active`；失败保持 `initializing`，带可重试错误/清理路径。初始记录为 `playground`。
- **归档（软隐藏）**：`archived` 表示保留但隐藏——从 owner 书架、公共 dashboard、supervisor tabs 和 application 入口隐藏；行、文件、session、端口 claim、流转/发版记录、审计记录都保留。UI 的「删除」动作就是这个软归档（可经归档筛选恢复），没有单独的用户可见硬删状态。归档会阻止新 session/run，并取消/停止该 application 的活跃 run；已有 transcript 保留。管理员可经审计/确认后**彻底删除（hard delete）**；硬删移除注册表行和所属目录，并须显式处理 session/claim/pending 记录。
- **owner 离职**：账号停用即可；不自动转移或删除 application。**离职/用户空间清理必须保留已注册 application 的目录**（清理保留期不得删除它们）；只有管理员显式硬删才移除 application 目录。Gitea 仍是已推送项目的代码源；本地 playground 代码也不会因停用丢失。
- **没有 root 标记**：`users.supervisor_id NULL` 表示「无主管」（内置 admin 按约定处于顶层），不是存储的 root 标记或特殊角色。`supervisor_id NULL` 的用户可以拥有 application，但**不能提交 `playground → idea`**（没有审批路由）；admin 权限只来自 `roles.is_admin`。

### 3.2 支撑表

- 所有新表的 ID 都用有序 ID 生成器（`newId(prefix)`），不用 UUID；既有 UUID 表（`users`、`chat_sessions`、`port_allocations` 等）保留 UUID 主键。
- `application_docs`（**v1 纳入**；每 `(application_id, doc_type)` 一行当前文档）：`id`（`doc_` 有序 ID）、`application_id`、`doc_type`（`overview` | `requirements` | `design` | `operations` | `decisions` | `links`）、`title`、`content_md`、`content_sha256`、`source_commit`（可空；文档描述的仓库 commit）、`updated_by`、`updated_by_kind`（`user` | `agent`）、`updated_at`、`created_at`；`UNIQUE(application_id, doc_type)`。Markdown 有长度限制/sanitize；不放密钥/凭据；可见性跟随 application；**只有 owner（UI 或 owner runner tool）可写**；reviewer/checklist agent 对文档只读，改为开一条 `application_issues`。
- `application_doc_revisions`（append-only 修订日志，用于审计/回滚/门禁快照）：`id`（`dcr_` 有序 ID）、`doc_id`、`content_md`、`content_sha256`、`source_commit`、`updated_by`、`updated_by_kind`、`created_at`。agent 更新不得静默覆盖更新的人类修订：用乐观 `base_sha256`；冲突时存 proposal revision 交 owner 审阅。
- `application_transitions`（application 类型流转）：`id`（`atr_` 有序 ID）、`application_id`、`kind`（`playground_to_idea` | `idea_to_project`）、`status`（`pending` | `approved` | `rejected`）、`requested_by`、`decided_by`、`decided_at`、`decision_note`、`created_at`。不存 `from_kind`/`to_kind`；v1 不存 checklist_version/evidence（检查写死在代码里，动作进 `audit_log`）。部分唯一索引：同一 `(application_id, kind)` 同时只能一个 pending。
- `application_releases`（project 发版 + 审批）：`id`（`rel_` 有序 ID）、`application_id`、`release_no`（整数，审批通过时原子分配；pending 时为空；`UNIQUE(application_id, release_no)`）、`source_branch`（默认 `main`；预检记录用；owner 不填 tag/git_ref）、`commit_sha`（提交时快照的 `main` HEAD）、`notes`、`status`（`pending_precheck` | `precheck_failed` | `pending_approval` | `approved` | `rejected`）、`precheck_run_id`（可空，引用预检 run 的 UUID）、`precheck_attempts`、`precheck_note`（预检失败理由）、`requested_by`、`decided_by`、`decided_at`、`decision_note`、`created_at`。不建独立 release 审批表。部分唯一索引 `UNIQUE(application_id) WHERE status IN ('pending_precheck','pending_approval')` —— 每个 application 同一时刻只能有一个在飞发布；`precheck_failed` / `approved` / `rejected` 行不阻断新请求。
- `application_issues`（评审/checklist agent 开的平台侧 issue，在 application 页面展示）：`id`（`ais_` 有序 ID）、`application_id`、`source`（`evaluation` | `precheck` | `transition` | `user`）、`title`、`body_md`、`status`（`open` | `closed`）、`severity`（`blocking` | `advisory`）、`evaluation_id`（可空；关联 `checklist_evaluations`）、`line_key`（可空；失败的 checklist 条目）、`created_by`、`created_by_kind`（`agent` | `user` | `system`）、`created_at`、`closed_by`、`closed_at`、`closed_note`；部分 `UNIQUE(evaluation_id, line_key)` 做重试幂等。页面展示 open issue，并带「预填会话」动作（**预填、不自动发送**，D9）；以后可选镜像到 Git 托管 issue tracker。
- `users.supervisor_id`：可空自引用 `users(id)`、建索引、禁自指/成环。**`NULL` = 无主管**（内置 admin 按约定处于顶层；这不是存储的 root 标记/角色）。允许多个用户 `supervisor_id NULL`。有主管的用户必须引用存在的用户；管理台新建/编辑时必须选主管或显式不设主管（并审计）。无主管的用户**不能提交 `playground → idea`**（没有审批路由）；admin 权限来自 `roles.is_admin`，不来自主管状态。**只算直接汇报**（`WHERE supervisor_id = me`），不递归。主管删除/调岗用 `ON DELETE RESTRICT`/显式重指派处理。平台不管理完整组织架构/部门，只管这棵 supervisor 森林。

### 3.3 session 绑定

- `chat_sessions` 泛化到**任意 subject 对象**，不只 application：增加 `subject_type`、`subject_id` 与 `mode`（`readonly` | `writable`）。application subject 的 `subject_id` 是 application ID。`cwd` 保留作 runner 兼容，由 subject resolver 派生（见 §5.3）。
- subject 类型是代码侧注册表（`application`、`evaluation`、`macro`、`system`、`documentation`、`legacy`，未来 `transition`/`release`）；每种类型有 resolver 决定授权、派生 workspace/cwd、只读根、可见性、生命周期。`coach` **不是** subject：`session_coach` 是挂在既有 session 上的状态（按 `session_id`）。新 session 创建经 resolver 校验；不接受任意 `cwd`。v1 一个 session 一个 subject（未来需要多 subject 再加 join 表）。
- 既有 UUID 表不改写；`chat_sessions` 自身保留 UUID `id`。迁移时按显式优先级回填既有 session（见 §5.3/§12）；不可映射的归为 `legacy`（只读/审计 resolver，不能开可写 run）。

### 3.4 端口表（摘要；细节见 §10）

- `application_port_claims`：`id`（`apc_` 有序 ID）、`fde_id`、`application_id`、`port_allocation_id`（UUID 引用 `port_allocations`）、`port`、`launch_command`、`status`（`pending` | `active` | `rejected` | `revoked`）、审计时间；active+pending 预留唯一性用部分唯一索引 `UNIQUE(fde_id, port) WHERE status IN ('pending','active')`，保留撤销/拒绝历史且不阻止复用；每个 FDE 有独立端口空间（跨 FDE 端口号可重复）。**每 FDE 活动端口 ≤10 自动批准为 `active`；超配额请求进入 `pending` 由 admin 审批/拒绝。**
- `port_observations`：现有观测字段 + 监听地址（`listen_addr` / `is_loopback`），用于区分 loopback 与外部可达监听；`observed_at` 仍是最后监听观测时间（心跳刷新）。
- `port_allocations`：按 FDE 的端口行；保留 `UNIQUE(fde_id, port) WHERE state <> 'released'`；旧全局唯一索引移除（见 §10）；新增 `last_accessed_at timestamptz`（最后一次经 forwardAuth 放行的预览 HTTP 访问，节流更新；见 §10.3）。迁移时**所有既有分配一律置为 released**；agent 重新申请端口，Traefik 路由按当前注册表/claim 重新生成（见 §10/§12）。

### 3.5 服务账号与平台评审 agent

- **账号类型**：`users.account_type` = `human` | `service`，创建时设定、**创建后不允许修改**（无转换路径）。**裁决：只保留两种（方案 A）**——`account_type` 只承载主体类别及其人类/服务语义（登录、主管/审批人资格、组织选择器、审计 actor）；**有没有容器是正交事实**，由 `containers` 行 / `fde_name` 表达，创建时按类型/角色定、之后不改；不为「有容器的服务账号」加第三种类型。`human` 账号必有容器（`fde_name` + `containers` 行）；`service` 账号不能登录（无密码/TOTP/OIDC/login session），不能被选为主管/审批人，不出现在人类组织选择器，可分配 `fde_name` + 容器（reviewer）、LLM binding 和专用角色/权限集（大总管 agent 是 `service`、无容器）。v1 **没有无容器人类账号**（没有这个场景）。
- **reviewer 角色**：增加非 admin 的 `reviewer` 角色（或等价权限集），只授予平台评审/预检 runner tools（`evaluation.submit`、`repo.verify`、`checklist.get`、`application.get`、`issue.create`）和任务 claim 权限；**reviewer 对文档只读**（没有 `docs.update`；文档归 owner——文档缺口变成一条 `application_issues` 交 owner/owner-agent 修）；不允许 admin console API、不访问申请人文件系统，只有 `projects_ro` 下暂存的只读副本和评审工作区。角色由 admin 分配并审计。
- **平台 agent**：「平台 reviewer agent」就是这个服务账号 + 一个 reviewer 容器 + 平台提供的 system prompt/tools。它不是人类聊天界面：portal 把持久任务写入 `run_queue`（带 release/evaluation 上下文）；reviewer 容器的 agentd 长轮询 `/api/internal/claim`，用服务账号的 LLM binding 跑 worker，并通过 runner tools 提交结果。session 以 `user_id` = 服务账号、subject 为 `evaluation` 存储；人类没有登录/聊天 UI。
- **供给**：admin 创建/管理服务账号及**一个长驻 reviewer 容器**（自己的 FDE 式 jail + 稳定 `projects_ro` 只读挂载）。评估在该容器内**严格串行**执行：每次评估时平台把 application 目录 copy 到 `<userSpaceRoot>/<reviewerFde>/projects_ro/<evaluationId>/`（同一时刻只有一个子目录，终态后删除；见 checklist-gate §3.3）——不按评估建容器，也不改挂载。容器缺失/停止/忙时任务留在队列，平台对账/供给。v1 覆盖发版预检 + checklist 评估；v1 不做后台文档 agent（文档归 owner；reviewer 改为开 issue）。
- **与人类 admin 分离**：人类 admin 进审批页不需要容器；reviewer 服务账号与人类 admin 分开，没有 admin console 权限。
- **平台大总管 agent**：平台侧服务身份，无 FDE 容器（`fde_name NULL`、`account_type=service`、平台 LLM binding、专用 `platform_manager` 角色/工具）。不是人类登录/聊天界面；portal 作为平台 worker 运行它。它消费任务/事件状态，读取 run/session/transcript/events，通过 portal internal API 给相关容器里的 agent 追加一条 **host-notice user turn**（`portal/src/transcript-store.js` 的 `appendHostNoticeTurn`：`dedupKey`、`source` 标记、按 synthetic 渲染——永不冒充人类用户气泡）或入队后续 run（限频、审计）来督促干活，检查交付物/提交/文档修订是否存在且完整，要求容器 agent 修复，并通过创建/更新 platform events 升级未解决/停滞/不交作业的情况。它不能批准流转/发版、不能绕过预检/门禁、不能改仓库文件或删除数据；确定性 **watchdog**（portal 里定时跑的检查器，不是 LLM）仍是超时/取消/重试状态转换的权威。大总管不可用/失败时，确定性 watchdog 仍会产生事件并升级给管理员。

### 3.6 平台事件与管理员 inbox

- 高级别平台事件存 `platform_events`（不是聊天消息/notifications）：`id`（`evt_` 有序 ID）、`event_key`（去重键）、`type`（如 `job_timeout`、`agent_dead`、`no_submission`、`gitea_unreachable`、`reviewer_queue_stalled`、`precheck_failed`、`checklist_failed`、`manager_escalation`、`sweep_warning`）、`severity`（`critical` | `warning` | `info`）、`status`（`open` | `acknowledged` | `resolved` | `dismissed`）、`title`、`body`、`detail` JSONB、`source`（`watchdog` | `manager_agent` | `service`）、`subject_type`、`subject_id`、`first_seen_at`、`last_seen_at`、`occurrence_count`、`acknowledged_by/at`、`resolved_by/at`、`resolution_note`、`created_at`、`updated_at`。同一 open 事件重复发生只更新 `last_seen_at`/`occurrence_count`，不重复插行（open/acknowledged `event_key` 部分唯一）。
- **生命周期**：高级别事件保持 open 直到管理员 acknowledge/resolve/dismiss 并写 note；不自动删除；处理动作审计。事件与现有用户 `notifications` 分开。
- **来源**：确定性 watchdog（timeout、agent 死、不交作业、Gitea 不可达、巡检告警、预检/checklist 失败/超时）、平台大总管 agent（督促/验收失败后升级）、系统健康探针。
- **管理面**：admin-only 运维视图（§4.4）有事件栈/列表（open/acknowledged/resolved/dismissed、severity/source/subject 链接、first/last seen、occurrence count），带 acknowledge/resolve/dismiss 动作和导航角标。管理员页面加载/刷新时从 DB 读；SSE 可选。`critical` 事件发邮件是可选通知 worker/渠道，不是真相源。

## 4. 可见性与界面

### 4.1 可见性

- **每个 application 都有 owner；只有 owner 能修改它。** `idea` 与 `project` 对所有已登录平台用户**公开可见（只读）**；非 owner 可查看书架/application 详情和仓库元数据，但不能编辑文件、开可写 session 或改元数据。v1 没有共享编辑/co-owner 模型。
- `playground`：**不公开**（不上全平台 dashboard）；仅 owner 与其**直接 supervisor**（只读）可见。
- supervisor 可只读查看其**直接汇报者**的书架/application 详情，包括其 `playground`、`idea`、`project`，并可发起只读提问 session（v1 唯一的非 owner session 例外；见 §5）。

### 4.2 业务面 vs 管理台

- **admin console 只做系统配置**：用户/部门/角色（含 `supervisor_id` 与服务账号/reviewer 角色）、git hosts、LLM gateway、MCP server 注册/授权、系统设置/健康/审计。
- **业务面是 FDE 用户界面**：书架、全平台 dashboard、supervisor tabs、application 详情、发布请求，以及给 admin 的**审批/总览工作台**。
- 审批是业务逻辑，不是系统配置；应放业务面，不放 admin console。admin console 可放跳转链接到业务审批页，但不重复实现业务视图。
- **审批页访问不依赖有没有容器**：admin 无论有没有 FDE 容器都能进审批工作台。容器供给是独立/异步流程（需要时创建），不能阻塞或导致审批页失败；reviewer/checker 容器与人类 admin 容器分开。
- **审批权限（v1 精简）**：`playground → idea` 由 owner 的直接 supervisor 审批（禁止自批；`supervisor_id NULL` 的用户没有提交路由）；`idea → project` 和 release 审批允许**任何 `roles.is_admin = true` 的用户**；v1 不新增权限位（以后若需区分系统管理员与业务审批人，再加 `can_approve_projects`）。

### 4.3 全平台 dashboard（业务视图）

- 业务面 dashboard 展示所有 FDE 用户的 `idea` 与 `project`，让大家看到别人在干什么；对非 owner **只读**（无编辑/审批/进会话入口）。
- **v1 内容**：
  - 顶部总览计数：公开 application 总数、`idea` 数、`project` 数（可选：已发版 project 数）；
  - 按类型分组的 application 卡片：icon、display_name、owner、summary、updated_at、`project` 的仓库链接、最新已批准 `release_no`（如有）；
  - 搜索/按 kind/owner/关键词过滤，按 updated_at/名称排序，分页；
  - 只读 application 详情：公开文档（`overview`、`requirements`、`design`、`operations`、`decisions`、`links`）、仓库链接、最新已批准发布信息；不展示 session/transcript/私有文件；
  - 可选 v1：最近已批准发布列表（application 名、`release_no`、批准时间、commit 短 SHA）；不显示 pending/被拒。
- `playground` 不进公共 dashboard。
- **v1 不做排行榜**：不做访问排名、更新活跃度排名、数据库大小排名、发版次数排名。现有数据做这些会误导（`last_accessed_at` 只覆盖 Traefik 预览 HTTP 流量），或诱导 KPI 游戏；未来 analytics/日报单独开 issue。

### 4.4 运维视图（仅 admin）

- **运维视图**是管理台里的 admin-only 系统/健康界面（不是公共业务 dashboard，也不是排行榜）；v1 只读；操作链接到现有带审计的管理操作。
- **v1 内容**：
  - 平台健康：Gitea 可达性/健康状态、portal DB 状态与平台 DB 体积、容器数（running/unhealthy/stopped）、agentd 心跳新鲜度、reviewer/checker 队列与 pending 预检/checklist 状态、端口巡检状态/最近清理事件；
  - 按 FDE/owner 的资源视图（仅 admin）：用户空间磁盘占用（projects/repos、`projects_ro` 副本、cache/artifacts）、按 application 的仓库大小、active/pending 端口 claim、容器 CPU/内存/状态；平台 DB 体积作为平台指标展示，不做成按 application 的数据库大小排名；
  - 运维告警：过期 `projects_ro` 副本/孤儿评审工作区、离职清理排除项、Gitea fail-closed 横幅、巡检告警、失败/超时的预检任务；
  - 高级别平台事件 inbox（§3.6）：open/acknowledged/resolved/dismissed 列表，带 severity/source/subject 链接和 admin acknowledge/resolve/dismiss 动作；不做公共排名或访问/活跃度榜单；原始资源占用仅 admin 用于容量/清理决策。

## 5. Session 模型

### 5.1 统一 session

- 所有 session——包括 supervisor 的只读提问、评审/评估 run、平台/macro/coach session——都走现有 `chat_sessions` + messages/transcript/run 框架。
- 不建单独的 `inquiry_turns` 表，不另起 session 框架。
- session 绑定 `(user_id, subject_type, subject_id, mode)`；`subject_type`/`subject_id` 指向目标对象（application 或其它对象；见 §5.3），`mode` 是主工作区的硬边界：
  - `writable`：用户自己的 application（正常可写工作），或 resolver 授权可写工作区的其它 subject（如评审工作区）；
  - `readonly`：supervisor 对直接汇报者 application 的提问 session；目标 application 副本只读。
- 任务提示词决定目的（审计/提问 vs 开发）；`mode` + subject resolver 决定写能力。公共 `idea`/`project` 的非 owner 在 v1 不开 session（只看元数据/详情）。

### 5.2 supervisor 只读实现

- `mode=readonly` 指**目标 application 副本在文件系统挂载层只读**，不是 supervisor 整个容器只读；supervisor 仍是 FDE 用户，可写自己的书架/application。
- **稳定的 `projects_ro` 挂载**：每个 FDE 容器都挂一个稳定只读 bind mount：宿主机 `<userSpaceRoot>/<fdeName>/projects_ro` → 容器 `/run/erix/projects_ro`（`:ro`），在容器创建时像现有平台挂载一样挂好。宿主机目录由平台管理（root/平台属主权限，容器不可写）；平台在宿主机侧把授权内容 copy 进 `projects_ro` 作为子目录，容器里立即可见且只读。**不需要因授权/关系变化重建容器**。
- **supervisor 访问**：对每个直接汇报者的被授权 application，平台把 application 目录 copy 到 supervisor 宿主机侧 `projects_ro/<reportUserId>/<applicationId>`（是 copy，不是 bind mount；做 realpath 校验拒绝 symlink/路径逃逸；先写临时目录再原子 rename 发布）。只读 session 的 `cwd` 指向 `/run/erix/projects_ro/<reportUserId>/<applicationId>`。未注册/隐藏目录和未授权汇报者绝不 copy；授权或源内容变化时在宿主机侧刷新/删除副本。
- 只读挂载阻止写目标副本；写 supervisor 自己的工作区及通过 shell/网络/MCP 的副作用不限制（已记录边界）。文件不脱敏、允许查看；**transcript 不给**。
- **撤权 fail-closed**按顺序执行：(1) 拒绝新只读 run；(2) 取消/停止该被撤汇报者的活跃只读 run；(3) 从 `projects_ro` 删除宿主机侧副本；(4) 写审计。过期副本不再可信。撤权/新授权都不需要重建容器。
- 要改的组件：provisioner/`shared/jail-mounts.js` 与 fde-proxy bind 白名单支持稳定 `projects_ro` 挂载；runner 文件工具边界对 `/run/erix/projects_ro` 的只读允许根；`validateRunCwd` 允许该只读路径；session/run ticket 必须携带并在创建/入队/认领/执行各环节重新校验 `subject_type`/`subject_id`、owner、`mode` 与 supervisor 授权。
- 既有容器需要**一次性**升级/重建以加稳定 `projects_ro` 挂载；之后授权/内容变化只做宿主机文件操作。

### 5.3 Application 之外的 session subject

- `chat_sessions` 用 `subject_type` + `subject_id`，而不是 application-only 外键。每种类型由代码侧 **subject resolver** 负责：授权（谁可创建/读/写）、派生 `cwd` 与允许根、可见性、生命周期 hook。
- v1/规划的 subject 类型：
  - `application`：`subject_id` = application ID。owner 得 `writable`；直接 supervisor 得 `readonly`；公共查看者无 session。派生 cwd 是 owner 的 `~/projects/<applicationId>` 或 supervisor 的 `/run/erix/projects_ro/<report>/<applicationId>` 副本。
  - `evaluation`：`subject_id` = evaluation ID（checklist/评审任务，含 release 预检）。reviewer/checker agent 使用；resolver 给评审工作区（可写副本）与评审上下文；reviewer/admin 可见；不走 application owner 语义。见 checklist-gate 草案。
  - `macro`：平台 macro session（`origin` 类似 `macro:<template>` 或 macro run 关联）；`subject_id` 标识 macro run/template。macro 审查 session（`origin` 类似 `review:<macroRunId>`）也归为 macro 相关 session，不被静默重分类成 owner application session；resolver 给现有 cwd/工作区并限制可见性。
  - `system`：不属于 macro/evaluation/application 的平台/系统工作 session；`subject_id` 标识内部系统对象。`chat_sessions.user_id` 仍为 NOT NULL（用真实 owner/服务账号 id；不存在可空 system user）；resolver 限制可见性，永不出现在书架。
  - `documentation`：**未来/可选**——平台侧文档 agent 的 run（v1 不做：文档由 owner/owner-agent 在 issue 后修）；`subject_id` = application ID；resolver 给评审快照工作区和文档写入能力（经 runner tool），reviewer/admin 可见；不是 owner application session。
  - `agent_api`：经 `/api/agent/*` 创建的外部 agent 能力会话；`subject_id` = 拥有该会话的 `api_tokens` 凭证；resolver 无 cwd/工作区，按令牌属主授权；这类会话无容器执行。见 [agent-api.zh.md](agent-api.zh.md)。
  - `legacy`：不可映射的旧 session（隐藏/未知 cwd、origin 模糊）。`subject_id` = 旧 cwd 或 session id；resolver 只读/审计，拒绝新可写 run；迁移逐条报告。不可映射行不能没有 resolver 或获得可写能力。
  - 未来 `transition` / `release`：挂在流转/发版对象上的审批讨论 session；resolver 指向 application 快照/仓库；v1 不要求，但泛化绑定留了空间。
- `session_coach` **不是** subject；它是挂在既有 chat session 上的状态（按 `session_id`），跟随该 session 的 subject/resolver。
- 为什么一个 session 一个 subject：授权与 cwd 派生保持无歧义；以后需要多 subject 对话再加 join 表，不重载 `subject_id`。
- `cwd` 仍存在 `chat_sessions` 上作为 runner 兼容的物化路径，但始终由 subject resolver 派生/校验；新 session 不接受 legacy/未知 cwd。
- subject 生命周期：subject 归档/删除后，已有 session 保留用于审计/transcript 留存，但新 session 被拒；已有 session 是否可读由 resolver 决定。归档 application 阻止新 run 并取消/停止活跃 run。

## 6. 书架 UI

- FDE 用户面首页改为**书架总览**，不再直接进 IDE 工作台。
- 布局：左 2/3 按类型分组（`playground`、`idea`、`project`）展示 application **图标**，每个 icon 下面用小字显示标题；右 1/3 展示选中 application 的详情 panel。
- 用户可创建自己的 application（目前不限数量）并自定义 icon。
- 详情 panel 对 owner 提供**进入对话**按钮（进入现有工作台并创建绑定该 application 的可写 session）；公共非 owner 只看只读详情，没有可写入口；supervisor 对直接汇报者的 application 有只读入口。
- 上线后去掉 FDE 用户界面左上角的 application 下拉框；书架成为唯一入口。
- 书架可见性遵循 §4.1：自己的 application；公开的 idea/project（只读详情）；supervisor 的直接汇报者 tabs。归档 application 隐藏且可恢复；admin 彻底删除是另一动作。

## 7. Supervisor 与 tabs

- `users.supervisor_id` 只定义直接汇报者；不存在 root 标记。
- supervisor 业务面有**两类 tab**：
  1. **自己的 tab**：supervisor 自己的书架/工作台，可写，与普通 FDE 用户一样。
  2. **每个直接汇报者一个 tab**：只读查看该汇报者的书架/application 详情。
- 不设单一聚合的「团队 tab」。
- 每个 tab 展示全部徽标；有待审的 tab/图标带角标/计数。v1 角标在页面加载/刷新时计算（刷新足够）；SSE/事件推送是可选加分项，不是 v1 必需。
- 成员 tab 只暴露书架/application 详情——不暴露成员的工作台 session 或 transcript；supervisor 可对直接汇报者的被授权 application 发起只读提问 session（统一 session 模型见 §5；文件 copy 到 `projects_ro`），只读 session 仅 supervisor 可见。
- 汇报者/application 变化不需要重建 supervisor 容器：宿主机侧 `projects_ro` 副本更新/删除；只有一次性初始挂载需要供给。

## 8. 流转、审批与验证

### 8.1 类型与流转

- `playground → idea`：需 supervisor 审批 + 查重。由 owner 的直接 supervisor 审批。`supervisor_id NULL` 的用户（含按约定处于顶层的 admin）没有审批路由，不能提交 `playground → idea`；admin 仍可拥有 application，但不能提交此流转。
- `idea → project`：需 IT 审批（任何 `roles.is_admin = true` 的用户）+ 仓库验证。
- 只有 `project` 可进入发布生命周期（§9）。

### 8.2 流转前置条件：检查写死在代码里（v1）

- v1 流程和确定性检查**写死在代码里**（不建管理员发布的 checklist 表，不在 transition 上存 checklist_version/evidence）。
- 平台确定性检查（服务端）：application 存在且 kind 合法、目录存在、本地 git 仓库/提交存在、必填列存在、仓库绑定/验证、无冲突 pending 流转、权限。
- **v1 的 agent 检查**：语义查重（§8.3）和发布预检（§9.2）由平台侧 agent 做，不是申请人自己容器里的 agent；结果/理由持久化并审计。
- 动作/决定写 `audit_log`；以后需要可配置 checklist 或逐项证据再单独建表（checklist-gate 草案）。
- 防自证：机械检查由平台判；审批人决定；审批人不能批自己的请求。

### 8.2.1 文档门禁与文档 issue

- **文档是 v1 业务档案**：`overview`、`requirements`、`design`、`operations`、`decisions`、`links` 存 `application_docs`（见 §3.2）；代码 README/AGENTS 留在仓库里用链接指向，不复制。发布说明留在 `application_releases.notes`。
- **写者**：**只有 owner** 可以编辑文档——UI 或 owner-agent runner tool（`docs.get` / `docs.update`，乐观 `base_sha256`，审计）。每次更新 append 一条 `application_doc_revisions`，记录 `source_commit` 与 `updated_by_kind`；agent 写入不得静默覆盖更新的人类修订（冲突存 proposal revision 交 owner 审阅）。reviewer/checklist agent 对文档**只读**：它们的写能力只有 `evaluation.submit` 与 `issue.create`。
- **文档 issue**：文档门禁不过时（缺失 / 空 / `source_commit` 过期 / 完整性检查不过），reviewer 开一条 `application_issues`（`source` = `precheck` | `transition` | `evaluation`），在 application 页面（及发版请求页）展示。页面提供 owner 容器 agent 的**预填**会话动作（预填、永不自动发送，D9），或 owner 在 UI 里改；门禁通过后 issue 关闭（或手工带理由关闭）。
- **触发**：`idea → project` 流转请求、每次发版请求、以及 owner/admin 显式「刷新文档」动作。
- **`idea → project` 门禁**：必需文档（`overview`、`requirements`、`design`、`operations`）必须存在、非空、`source_commit` 匹配钉死的 commit，并通过平台侧 reviewer agent 对暂存只读副本的完整性/一致性检查。这个 scope 的钉死 commit 是**收到请求时从容器侧即时扫描事实上报的本地 HEAD**（git-light `facts.repos[]` 的 `head_sha`；`idea` 仓库可能还没推到 Git 托管——portal 不跑 git 命令、不读 `.git` 文件）；工作区必须干净。门禁失败写理由、开 issue，并阻断 admin 审批直到修好/重提。门禁通过后仍需 admin 审批。
- **发版集成**：每次发版请求在预检里跑文档检查；门禁要求 `docs.source_commit = release.commit_sha` 且 reviewer 检查通过。失败则 release 为 `precheck_failed`，保存理由 + 开 issue；owner（或 owner 的容器 agent 在新会话里）更新文档并重提。v1 没有自动后台文档 agent；文档不得静默描述旧 commit。
- **安全**：文档对提示注入而言是不可信用户/agent 内容；reviewer 只写评估结果与 issue（不改仓库/代码），不接触申请人密钥，每次写入带 revision/hash 审计。

### 8.3 查重口径

- **平台内查重是 agent 语义评估**，不是关键词/字符串匹配：平台侧 agent 将候选 application 的模块/场景/解决的问题与现有 application（元数据/文档/摘要；可选仓库内容快照）比较，返回匹配的 application、理由与置信度；评估与 override 记录并审计。
- **平台内重复：agent 判定重复即硬阻止**，留 IT override 通道（理由 + 审计）。不确定的结果交审批人判断，不静默忽略。
- **Git 托管/Azure 仓库命中：仅作参考**，永不硬阻止。
- 任何命中都不能阻止想象力；硬阻止必须留 IT override 通道。

### 8.4 仓库验证与 Git 托管不可达行为

- `project` 需验证 Git 托管仓库绑定：从 application 本地仓库读 `remote.origin.url`（**纯文本读 `.git/config`；不执行 git 命令**），解析 host/org/repo/branch，确认 host 是已配置的 git host，并用 Git 托管 API 确认仓库存在且可访问；把绑定与 `repo_verified_at` 存为审批证据。
- 验证必须覆盖 `git_hosts.mode` 两种配置：`minted`（平台 admin key）与 `per_fde_pat`（每 FDE PAT）；不能假设一定有 admin key。
- **Git 托管不可达：平台级 fail-closed + 大声告警。** Gitea 是整个项目的硬依赖：平台做健康探针；不可达时显著告警管理员，并拒绝平台工作（新的 application/session/run/release 操作以及依赖 Git 托管的操作）直到恢复健康；不静默降级。阻塞期间只允许健康/状态/告警和管理员恢复端点。
- 未定：两种模式的具体 API 调用细节与告警 UI 细节。

### 8.5 从 cwd 驱动 session 迁移（P5 API 切换）

- 切换已按裁决落地：书架（`applications` 注册表）是**唯一应用入口**。`GET /api/dirs` 退役（回 `410`，注册表改从 `/api/applications` 读），`POST /api/sessions` **只**接受 `(subject_type, subject_id, mode)` 并拒绝未注册/未授权 subject——不再接受任意 `~/projects/<name>` cwd，也不再自动建目录；手工新建目录不再是选项；左上角目录选择器移除；默认落地页就是书架。前端工作台状态从 cwd 驱动改为 subject 绑定。没有多版本兼容窗口，也没有 alias 层。
- **书架靠扫描建立，不是手工建**：cwd 入口整体退役后，旧机器上的书架会是空的，因此用户面提供「**扫描磁盘并创建书架**」按钮（`POST /api/applications/scan`）——与 §12 的同一次扫描是同一个操作，只是从维护窗口里的脚本变成可点按钮。
  - **扫描时的 kind 判据**：读该目录的容器侧 git-light 扫描事实（`git_light_snapshots.facts`；portal 不执行 git 命令、也不读 `.git` 文件）。**声明了远端 ⇒ `project`（脏工作区不再降级）**：事实里报 `has_remote: true` 的仓库（git-light 纯文本读 `.git/config`，只回答「是否声明了 `[remote]` 段」——这件事实刻意与「判没判推送」解耦，脏树与从未 fetch 都影响不了它）建为 `project`；`has_remote: false`（仓库自报没有远端）⇒ `playground`。早于该事实的旧快照（缺 `has_remote` 键）退回保守证据面——有 `branch` 且 `push_state` 是 `synced`/`unpushed_or_diverged` ⇒ `project`，其余（无快照、无分支、`unknown`）⇒ `playground`。误判的 `playground` 走 §8.1 kind 跃迁纠正。`display_name` = 旧目录名。
  - **目录形态按 §2.1**：应用路径是 `~/projects/<applicationId>`，所以扫描会**把旧目录改名为新的短 ID**，并重指改名涉及的全部入库 cwd 引用（`chat_sessions.cwd`、`macro_assignments.cwd`、`port_observations.cwd`、`git_light_snapshots.cwd`——全量清单见 §12）。同一个逐目录事务里还按 §12 优先级**回填刚被重指那些 session 的 subject**（macro/review 会话按 macro-run 关联 → `macro`——origin 形如 `macro:%` **或** `review:<macroRunId>`（宏审查会话，§5），只认带 `child_session_id` 的 macro run（macro resolver 经子会话取工作区），且回填排在 `macro_assignments.cwd` 重指**之后**（用户级订阅谓词 `a.cwd = s2.cwd` 在其成立时点）；`kind='subagent'` 子会话继承父主体；其余 → `application` + `mode='writable'`；不回填的话，旧无主体会话在应用归档后仍会继续入队 run——入队点复验主体，§8.6；已归档应用另由调度器自身在复用/新建宏会话前直接拒，§8.5/§8.6）。
- runner 的 cwd 白名单只扩展到派生的 subject 路径（owner 可写 application 路径、supervisor `/run/erix/projects_ro/...` 路径或评审工作区）；任意绝对路径仍拒绝。
- 既有 session 保留 ID；迁移把旧 `cwd` 映射到 application subject（能映射的），不可映射/隐藏目录 session 归为 legacy（只读/审计）。旧 cwd 深链不保留 alias 映射；迁移指导会说明。

### 8.6 run ticket 与撤权契约

- session/run ticket 携带 `subject_type`、`subject_id`、owner 用户 id、`mode`、supervisor 授权（只读时）以及派生 cwd/挂载路径；创建、入队、认领、执行每个环节都重新校验授权与 mode。
- 撤销 `supervisor_id` 或 application 可见性后，立即阻止新 run、取消/停止被撤目标的活跃只读 run、删除宿主机侧 `projects_ro` 副本，并触发对账；过期副本不再被信任用于后续访问。

## 9. 生命周期与发布（仅 project）

### 9.1 范围边界

- 只有 `project` 进入生命周期管理。
- **测试环境和生产环境当前不纳入本方案管理**；环境部署、Azure pipeline 状态、回滚均不在范围内。
- 这里定义的生命周期止于**发布审批 + 手动交接**。
- **「更新发布」= 发新版**，与新发布走同一通道；发布记录不做原地修改。

### 9.2 发布概念与流程

- 发布是 `project` 的一个新版本。**版本号由平台自动生成**（按 application 单调递增的 `release_no`，展示为 `v1`、`v2`…；审批通过时原子分配；`UNIQUE(application_id, release_no)`）；owner 不填版本号、不打 tag。
- **流程**：project owner 从业务面提交发布请求（`status=pending_precheck`；`source_branch` 默认 `main`；发布说明可空）。**收到请求的当下平台钉死 `commit_sha`**：用 Git 托管只读 API 读远端 `source_branch` 的 head（不可达时 fail-closed），把该 SHA 写进 release 行；之后永不再从会动的分支重读。**发版前置条件**（请求时从容器侧即时扫描事实校验——portal 不在宿主跑 git、不读 `.git` 文件）：当前分支 = `source_branch`；**工作区干净**（无未提交改动、无未跟踪文件）；**已推到远端**（本地 `source_branch` == 远端 `source_branch`）。任一条件不满足则请求被拒/预检失败并保存理由，为 owner 开一条 `application_issues`（提交/清理/推送后重提）；不猜，也不要 owner 手填 SHA。→ portal 在 reviewer 服务账号（长驻 reviewer 容器，§3.5；不是 owner 容器；reviewer 容器缺失/忙时 release 保持 `pending_precheck`，平台供给/对账）上入队一条**预检 run**（`precheck_run_id`、`precheck_attempts`）→ **平台侧预检**验证钉死的 `commit_sha` 在 Git 托管远端 `source_branch` 上存在且等于钉死 SHA（Git 托管 API，不可达时 fail-closed）、仓库可访问；平台把 application 目录的**只读副本**暂存到 reviewer 的 `projects_ro/<evaluationId>/`（排除 `node_modules`、`.git`、`dist`/`build`、`.venv`、缓存；见 checklist-gate §3.3），reviewer agent 检查该副本的内容（文档与语义）。因为要求工作区干净且已推，副本内容等于钉死 commit 的内容 → 失败（含文档门禁失败 → 为 owner 开一条 `application_issues`）则 `status=precheck_failed`，用 `precheck_note` 写清打回理由；owner 修复后重新提交，也可以把理由贴给自己的 agent → 预检通过且 `docs.source_commit = commit_sha` 则 `status=pending_approval` → admin 在业务面审批工作台批准/拒绝 → 通过时分配 `release_no` 并回填（`status=approved`）→ **手动交接步骤**：把已批准 commit/main 推送到 Azure 对应仓库分支。本设计止于该交接。
- **预检执行/状态契约**：预检 run ticket 携带 `release_id`、`commit_sha`、`source_branch`、application/repo 上下文；复用现有 run_queue lease/attempts/reaper（周期回收过期租约的循环）和 review-workspace cwd 白名单（`~/review/<evaluationId>` 加只读 `projects_ro` 路径）。钉死的 `commit_sha` 通过 Git 托管 API 做远端校验（`ls-remote` / API：该 commit 在远端 `source_branch` 上存在且等于钉死 SHA），reviewer agent 检查暂存只读副本内容。**portal 不跑 git 命令也不读 `.git` 文件**（干净/已推事实来自容器侧扫描上报；副本是排除后的目录 copy，不含 `.git`）；不做 init/commit/push/checkout/clone。`precheck_run_id` 把 release 关联到预检 run；成功进入 `pending_approval`，失败/拒绝或超时/agent 死且有限重试耗尽进入 `precheck_failed` 并保存理由。预检与文档门禁都通过前 admin 不能批准；admin 可重新入队/重触发预检（审计），基础设施失败不绕过门槛。
- 被拒绝的发布（预检或 admin）不占用版本号；拒绝理由存 `precheck_note`/`decision_note` 并展示给 owner。v1 不跟踪 handoff/已推送状态。
- admin console 不放审批 UI；发布审批队列与其它审批一起放业务面。审批页对 admin 开放，不依赖其是否有容器。
- 预检 agent 在平台侧 reviewer 服务账号/容器（§3.5）运行，不是 owner 容器；完整可配置 checklist 门禁仍押后。

### 9.3 保持核心项目纯净（不与 Azure 深度绑定）

- 核心 portal/runner **不调 Azure API**，不加 Azure 专用字段/流程。
- **Gitea 特殊受保护分支 + 外部桥接服务先不做，放后面或系统外**：v1 止于发布审批 + 手动交接；核心不实现特殊分支约定、桥接服务或 handoff 状态。等手动交接成为瓶颈再另开 issue/系统外服务。
- 平台只做 release 登记与审批；推送由管理员手动完成。
- 注意：D9 规定 portal 零 git 写操作。需要时用户/agent 用 CLI 打 tag；平台记录 release。

## 10. 端口：登记、预留与非法监听清理

### 10.1 模型

- **端口在各自 FDE 容器的独立 network namespace 内，不 publish 到宿主机**（不变式 1 / D4）。Traefik 直接路由到 FDE 容器的 `/29` IP + 端口；两个不同 FDE 容器监听同一个端口号不会在宿主机冲突。因此端口唯一性是**按 FDE**：`UNIQUE(fde_id, port) WHERE state <> 'released'`；#246 的旧全局唯一端口索引与全局连续块池被**取代并移除**。
- **旧端口迁移：全部关掉，让 agent 重新申请。** 所有既有 `port_allocations` 置为 `released`，旧 preview grants 吊销，旧 Traefik 路由移除；不把旧分配映射给任何 application，旧端口也不计入 ≤10 配额。历史行保留用于审计；agent（或 owner 经 UI）通过新 claim 模型重新申请。迁移后 Traefik 定义按当前注册表/claim 状态（仅 active claims）重新生成，不再来自旧的每 FDE 固定 10 端口池。
- 每个 FDE 有独立端口空间（安全高位范围，例如 `22000–29999`，不要求连续块）。application 在 application 层面申请**一个或多个端口**。**每个 FDE 总活动端口 ≤ 10 自动批准**（`status=active`）；超配额请求进入 `status=pending`，需要 **admin 审批或拒绝**（批准后变 `active`，即使超过 10 也允许）。配额检查与状态变更在同一事务里加 FDE 锁；active+pending claim 预留端口（部分唯一索引），rejected/revoked 释放端口。
- `application_port_claims` 按 application 登记端口、期望启动命令，并引用对应的 `port_allocations` 行（`port_allocation_id`）。**登记即预留**：即使进程没起来，同一 FDE 内别的 application/进程也不能占用。预留唯一性用 pending+active 的部分索引（`WHERE status IN ('pending','active')`）；保留撤销/拒绝历史，端口可在事务中回收复用。
- **跨表一致性**：`port_allocations` 是 FDE/port/hostname/state 的权威；claim 的 `(fde_id, port)` 必须匹配引用的 allocation（`port_allocation_id`），且 `fde_id` 必须匹配 application owner。用复合 FK/唯一约束强制（例如 `port_allocations` 上 unique `(id, fde_id, port)`，claim FK `(port_allocation_id, fde_id, port)`，加 `(application_id, fde_id)` ownership 校验），和/或在同一事务里更新 claim 状态、allocation 状态、route outbox；claim/route/allocation 不得分叉。
- **登记通道**：(1) owner 在 FDE application 界面显式注册（端口 + `launch_command`）；(2) agent 通过 **runner tools**（`port.list` / `port.claim` / `port.revoke`）申请，走 agentd per-container token 调 portal internal API——**不走 MCP**（见 §11）。
- `port_observations` 扩展监听地址，区分 loopback（`127.0.0.1` / `::1`）与外部可达监听。
- `~/.erix/ports.json` 与 materializer 提示词由 claims/allocations 派生；旧的「整段 10 条是唯一真相」口径改为按 application 的 claim/端口清单。
- **路由/URL 生成**：每个 active claim 的 allocation 按平台每 FDE 预览域名方案获得唯一 hostname/URL 与 Traefik 路由；路由生成从 DB active claims 派生，并在迁移/变更后重新生成。旧的固定 10 端口块池退役。

### 10.2 定期巡检（sweep）

- 本策略**明确取代**早先 #246/#361「平台只观测端口、不做容器侧端口管控/reconcile」的不变式；实现与文档必须记录这次取代。
- 定期巡检（agentd 侧，例如每 30–60 秒）采样监听并对照登记表。**agentd 没有 DB 访问、读不到 claim 表**：由 portal 在心跳响应里下发该容器的生效 claim 集（port + application 目录 + `launch_command`，claim 变更时刷新；claim 集缺失/过期 ⇒ 只告警、绝不杀）。
  - **排除 loopback**：`127.0.0.1` / `::1` 监听一律忽略、不杀（用户可能自己起本地服务自用）。
  - 非 loopback 监听在已登记端口：仅当进程 `cwd` 在该 application 目录内且 `cmdline` 匹配 `launch_command` 时合法；否则非法。
  - 非 loopback 监听在未登记端口：非法（野生监听）。迁移后旧端口全部 unclaimed/released，旧监听在重新 claim 前都是非法（上线可先 warn-only 再 enforce）。
- **kill 安全闸**：只有观测完整且可靠（监听地址、进程身份含 pid + 启动时刻、cwd、cmdline 都存在且无歧义）才允许 kill；观测缺失/不完整、采样失败或存在 PID 复用风险 ⇒ 只告警、绝不杀。
- 非法监听定期清理（SIGTERM、宽限后 SIGKILL），跳过 PID 1/agentd/平台进程，只处理该 FDE 容器内进程。
- 清理事件写审计（port、pid、cwd、cmd、原因、动作、时间），走 `audit_log` 或专用事件表（未定）。
- 未定：巡检周期、SIGTERM 宽限、先告警还是直接杀、`launch_command` 匹配口径、事件表 vs `audit_log`、观测列命名，以及 `port_observations` 的唯一约束 `(container_id, port)` 是否需要纳入监听地址/进程身份。

### 10.3 观测时间与访问时间

- **最后监听观测时间**：`port_observations.observed_at`（已有字段）由 agentd 心跳（默认 15s，`/proc` 采样，按容器整批替换）刷新。回答「最后一次看到该端口在监听是什么时候」，不是「有没有人访问」。边界：心跳间隔内短命监听可能漏采；其他 UID 进程在 Yama/ptrace 下可能缺 cwd/cmd；心跳停了则读侧按新鲜度窗口过期。
- **最后预览访问时间**：`port_allocations.last_accessed_at` 在 Traefik forwardAuth 放行预览 HTTP 请求时更新（此时已按 hostname 查到 allocation；`preview.js` 已在放行 session 请求时更新 `preview_grants.last_seen_at`）。为避免每个请求写 DB，更新做**节流/条件更新**（例如 `last_accessed_at IS NULL OR last_accessed_at < now() - interval '60 seconds'`，或内存节流后批量 flush）。ticket 首次 302 和放行的 session 请求算访问；deny 和无凭证 CORS 预检不算。
- **覆盖边界**：`last_accessed_at` 只覆盖经过 Traefik 的预览 HTTP 流量（平台入口）。容器内直接访问（`127.0.0.1:<port>` 或 `/29` 内容器 IP）和非预览流量抓不到；`preview_grants.last_seen_at` 是每 grant/session 的，且会被 reaper（周期过期回收循环）清理，不能替代端口级字段。
- **用途**：监听审计（是不是已登记的 self-developed 程序）用 `observed_at` + claim 证据；闲置端口/使用率审计可用 `last_accessed_at`。两者都不是全量网络/抓包审计。

## 11. MCP 范围

- 本项目**不托管 MCP server，只做注册**。现有 MCP 平台注册/授权/管理台保留。
- 不做平台内置 MCP server 暴露平台能力。
- 不做 `prompt.*`、`preview.*`、`station.apps.*` 的 MCP 工具：
  - supervisor 访问用 UI + 只读挂载；
  - FDE agent 通过 claim ticket / run context 注入获得 application 上下文（id/kind/status/owner/repo）；
  - 审批与详情走 UI / 普通 API。
- **给 agent 的平台能力走 runner tools，不走 MCP**：agent 侧端口工具（`port.list` / `port.claim` / `port.revoke`）以及未来内部 agent 使用的平台能力，都走 runner tools，用 agentd per-container token 调 portal internal API；不需要平台内置 MCP server，也不需要内部 API token。
- `/MCP` 端点留给未来外部客户端（例如现有 `api_tokens` `st_` Bearer）；它不是平台内部 agent 能力的传输通道。
- **对外 agent 能力接口**（`/api/agent/*`：建会话/续跑/查询/取回历史、SSE、调用方自带工具、无容器 run）是独立接口面，定义见 [agent-api.zh.md](agent-api.zh.md)；它不是 MCP。
- 沿用现有 MCP 权限模型。
- 若未来外部平台能力调用走 `/MCP`，日志并入现有 `mcp_call_logs`；不另设平台能力日志表。
- 经 MCP 列 Azure 仓库清单后续再议，不影响整体架构。

## 12. 旧目录迁移（一步到位指导）

- 提供**迁移指导/HOWTO + 脚本**，交宿主机 agent 在一个维护窗口内一步执行；**不做多阶段兼容窗口，不建 alias 表**。
- 一步流程（写在指导里），迁移拆为 **expand → 回填 → contract** 三段，保证不在数据回填前加约束：停止/确保零活跃 run → 备份 DB + 相关目录 → **expand 段**：只应用加法迁移（新表、可空列、索引；对尚未回填的列不加 NOT NULL/CHECK/FK/unique）→ 扫 `~/projects/` 一级目录并创建 `applications` 行（`display_name` = 旧目录名；`kind` = 被扫目录的仓库声明了远端则 `project`，否则 `playground`——见 §8.5）→ **把旧目录重命名为新短 ID** → 更新**全部**已存的 cwd 引用：`chat_sessions.cwd`、`macro_assignments.cwd`、`port_observations.cwd`、`git_light_snapshots.cwd`（其 PK 是 `(fde_id, cwd)`）及其他任何存了 cwd 的地方 → 按显式优先级回填 session subject：(1) 按 `origin`/macro-run 关联的 macro/review session -> `macro`（关联只认带 `child_session_id` 的 macro run——macro resolver 经子会话取 cwd，无子会话 ⇒ 主体不可解析）；(2) 按 origin 的 evaluation/review session -> `evaluation`；(3) 其余 cwd 映射到已注册 application 的 -> `application` + `mode='writable'`；(4) 不可映射/隐藏/未知 -> `legacy`（只读/审计，无 writable run）；`session_coach` 仍是附着状态，不是 subject → **既有 `kind='subagent'` 子 session 继承其 `parent_session_id` 映射后的 subject 与 `mode`**（同一 subject；无映射父会话的孤儿 → `legacy`）→ **contract 段**：加 NOT NULL/CHECK/FK/unique 约束（单独一个迁移，仅在回填校验通过后）→ **把所有既有 port allocations 置 released**、吊销旧 preview grants、移除旧路由、按当前注册表/claim 重生成 Traefik 定义 → 既有容器一次性重建/升级以获得稳定 `projects_ro` 挂载 → 校验。
- 同一次扫描也是**用户动作**：书架上提供「扫描磁盘并创建书架」按钮（`POST /api/applications/scan`），空书架可以从界面直接录入，不必等维护窗口；脚本/指导路径与按钮路径是同一个操作（§8.5）。
- 指导必须包含 precheck/dry-run 报告、备份/回滚步骤、崩溃恢复说明和校验；脚本在可行范围内支持幂等/回滚。dry-run 报告隐藏/工具目录、绑定到它们的 session、无 git 目录、ID/名称冲突、除 `chat_sessions.cwd` 外需更新的引用，以及不可映射 session 的保留/回滚策略。
- 旧 cwd-only session 端点和旧目录名链接随本次迁移退役；既有 session ID 保持有效；旧 cwd 深链不支持（指导中说明）。
- **离职清理**：用户停用/用户空间清理必须保留已注册 application 的目录；只有管理员显式硬删才移除 application 目录（见 §3.1）。

## 13. 交付切片（建议）

0. **切片 0 —— 前置**：凭据统一（issue #1324：`api_tokens.kind` + `container_id` + 路由白名单；`api_tokens` 今天 0 行，改语义零成本）与迁移安全（expand → 回填 → contract；不在数据前加约束）。必须在下列切片之前落地。
1. **设计拍板 + schema 设计**：有序 ID 方案与迁移、元数据/icon 字段、Git 托管验证（两种模式）、`users.supervisor_id`、服务账号/reviewer 角色、`projects_ro` 挂载、端口策略、session subject resolver。
2. **DB + 迁移脚本/HOWTO**：新的有序 ID 表（`applications`、`application_docs`、`application_doc_revisions`、`application_transitions`、`application_releases`、`application_issues`、`application_port_claims`）、`users.supervisor_id`、服务账号字段/角色、`chat_sessions.subject_type + subject_id + mode`、端口观测/访问列；**一步到位迁移指导/脚本**；释放全部旧 port allocations 并重生成路由；判据：空库重放、dry-run/校验/回滚、现有 session 对齐。
3. **注册表 API + session 创建**：application 创建（owner、自定义 icon、不限数量）、软归档/恢复、admin 彻底删除、目录缺失报错；经 resolver 按 `(subject_type, subject_id, mode)` 建 session；`/api/dirs` 退役并由注册表视图 `/api/applications` 取代（admin 列表 `/api/admin/fdes/:fdeName/applications`），旧 cwd-only session 端点在同一次切换里退役、不留别名（§8.5）；权限（owner / supervisor 经 `supervisor_id`）、审计。
4. **书架 UI（自留地）**：FDE 用户面按类型分组、icon + 小字标题、详情 panel、进入对话（owner 可写）、左上角 application 下拉框已移除（书架是唯一入口）、空书架提供「扫描磁盘并创建书架」动作（§8.5）；归档隐藏。
5. **流转/审批**：流转请求、写死在代码里的确定性检查、agent 语义查重硬阻止 + admin override、文档门禁（`idea → project`）+ 文档 issue 流程（reviewer 开 issue；owner/owner-agent 修文档）、supervisor 审批（`playground → idea`）、admin 审批（`idea → project`）、Git 托管绑定验证、待审角标（刷新计算；SSE 可选）、业务面审批工作台（无容器也可访问）。
6. **supervisor tabs + `projects_ro`**：`users.supervisor_id` 维护、自己 tab + 每个直接汇报者一个 tab 带角标、provisioner/fde-proxy/runner 边界的稳定每 FDE `projects_ro` 只读挂载、宿主机侧 copy/更新/删除授权 application 副本、supervisor 容器内用自己 LLM 跑只读 session；撤权删除副本并取消活跃只读 run；不需要按关系重建容器；判据：真机验证目标不可写、文件可读、transcript 不可读、跨汇报者隔离。
7. **发布流程**：发布请求 + reviewer 服务账号 + 长驻 reviewer 容器（§3.5）+ 请求时钉死 commit（Git 托管 API 读远端 `source_branch` head；分支/干净/已推前置条件来自容器侧即时扫描）+ 平台侧预检（钉死的 commit 在远端分支上存在、仓库可达）+ 只读副本暂存进 `projects_ro` + reviewer 内容/文档检查 + 文档 issue 流程 + 预检打回理由 + admin 审批 + 自动分配 `release_no`；仅手动交接；不做环境管理。
8. **端口**：每 FDE 独立端口空间（移除全局唯一索引）、释放全部旧分配、claim 登记 UI/API + agent runner tools、按 active claims 重生成路由、观测监听地址、巡检/清理执行、审计。
9. **业务 dashboard + 运维视图**：业务 dashboard（总览计数、分组卡片、搜索/过滤/排序、只读详情、可选最近已批准发布；无排行榜）和 admin-only 运维视图（平台健康、Gitea/DB/容器/agentd/巡检状态、按 FDE/owner 的磁盘/仓库/端口/容器占用、运维告警、平台事件 inbox）。
10. **平台大总管 agent + 事件**：平台侧大总管服务身份（无容器）消费任务/事件状态、读取 transcript/events、督促容器 agent、验收提交/交付物、升级到 `platform_events`；管理员事件 inbox 带 acknowledge/resolve/dismiss；可选邮件/SSE。
11. **收口**：`ports.json` / `config.json` / `AGENTS.md` 去留决定、文档更新（含修订 P5 `directory-as-project`，以及 §13.2 的文档术语/文件名清理）、e2e 与回归。

### 13.1 权限矩阵与验收判据

- **权限矩阵**：owner — 自己的 application 读写、创建/归档、提交流转/发布；supervisor — 直接汇报者的被授权 application 只读、审批直接汇报者的 `playground → idea`、发起只读提问 session；admin — 全平台 idea/project 总览与审批（`idea → project`、发布）、彻底删除、admin console 系统配置、管理服务账号；reviewer 服务账号 — 不可登录、reviewer 角色，只 claim 评审/预检任务；公共已登录用户 — `idea`/`project` 只读可见，不可写/无 session；无主管用户（含按约定处于顶层的 admin）可拥有 application 但不可提交 `playground → idea`；不存在存储的 root 角色/标记。
- **验收判据（最低）**：
  - owner 创建带自定义 icon 的 application；书架 icon 下用小字显示标题；不限数量；归档从书架/公共/supervisor/入口隐藏但记录保留；admin 彻底删除有审计。
  - 公共 `idea`/`project`：非 owner 只能看详情，不能改文件或开可写 session；supervisor 只读例外仅对直接汇报者生效。
  - `playground` 与未注册目录永不出现在公共 dashboard；supervisor 可看直接汇报者的 application（含 `playground`）；未注册/隐藏目录与其他汇报者的 application 绝不暴露。
  - 跨 supervisor 隔离；撤销 `supervisor_id` 后立即阻止新 run、取消/停止活跃只读 run，并删除宿主机侧 `projects_ro` 副本；不需要重建容器。
  - 只读 run：目标副本不可写、文件可读、transcript 不可读；shell/MCP/网络副作用与写 supervisor 自己工作区不受限制（已记录边界）。
  - 迁移指导/脚本一步执行报告隐藏目录 session 与无 git 目录；不可映射项有明确策略；回滚/崩溃恢复已验证；旧 session 保留 ID 且回填结果被报告；旧 cwd-only API 直接退役，没有 alias/兼容层。
  - 旧 port allocations 全部 released、旧 preview grants 吊销、旧路由移除、Traefik 按当前 claims 重生成；agent 经 runner tools 重新 claim；巡检忽略 loopback；未知/不完整观测绝不 kill；active+pending claim 预留唯一性允许撤销端口复用；≤10 活动端口自动批准，超配额需 admin 审批/拒绝。
  - `observed_at` 回答最后监听观测；`last_accessed_at` 只在经 forwardAuth 放行的预览 HTTP 流量更新（节流），不覆盖容器内直接访问。
  - 文档门禁：`idea → project` 或发版预检中，文档缺失/空/`source_commit` 过期时失败，保存理由并开一条 `application_issues`（在 application 页面展示）；reviewer 永不改文档；owner（或 owner 的 agent 从预填会话）修文档后重提；文档永不被后台静默刷新；门禁通过后仍需 admin 审批。
  - 发布预检对缺失/未推送的钉死 commit（或仓库不可达）打回并保存理由；工作区有未提交/未跟踪文件或本地 `source_branch` 未推会预检失败并开一条 `application_issues`（提交、清理、推送后重提）；`commit_sha` 是请求时抓的远端 `source_branch` head 且之后不再重读；只有预检通过才能 admin 审批；通过时分配 `release_no`；被拒发布不占号。
  - P5 API 切换后，旧 session 端点不能创建/mkdir 未注册 cwd，不能绕过 application 注册表。
  - Gitea 不可达：平台级 fail-closed、显著管理员告警、恢复健康前拒绝平台工作。
  - 业务 dashboard 只展示公开 idea/project，含总览计数、卡片、搜索/过滤/排序、只读详情和可选最近已批准发布；无排行榜；运维视图仅 admin 可见，展示平台健康和按 FDE/owner 的磁盘/仓库/端口/容器占用，不做公共排名；高级别事件出现在管理员 inbox，保持 open 直到管理员 acknowledge/resolve/dismiss 并审计。

### 13.2 术语迁移：directory → application（#1146）

- `~/projects/<name>` 这个单位统一叫 **application**（应用），与本草案词汇一致。字面文件系统意义的「目录」保持不变（树节点、路径报错、空目录等）。
- 已完成：阶段 A（用户可见文案与平台提示词模板，PR #1147）与阶段 B1（代码里指代应用实体的标识符，PR #1279）。
- 剩余工作归入上面的切片，不另开轨道：
  - API 路由：`/api/dirs` → `/api/applications`、`/api/admin/fdes/:fdeName/dirs` → `/api/admin/fdes/:fdeName/applications`，连同旧 cwd-only session 端点退役 —— 第 3 片。
  - 文档：术语与文件名（含 P5 `directory-as-project` 的表述）—— 第 11 片。
- 用户面文案里的旧名「项目 / project」（例如预览端口面板）见 §14 未决问题。

## 14. 未决问题

- 现有用户 `supervisor_id` 迁移回填：内置 admin 按约定处于顶层；其他现有用户需指定主管或显式无主管。
- 元数据最终字段清单；自定义 icon 上传存储/校验细节；文档 issue UI/关闭策略细节。
- agent 侧端口 runner tools（`port.list` / `port.claim` / `port.revoke`）的形态/契约，以及如何用 agentd per-container token 鉴权；这是 runner tool 范围，不是 MCP。
- 业务 dashboard 与运维视图的布局/指标细节（内容已在 §4.3/§4.4 定，无排行榜）。
- 仓库验证 API/token 细节与告警呈现。
- 端口巡检周期、SIGTERM 宽限、先告警还是直接杀、`launch_command` 匹配口径、事件表 vs `audit_log`、观测列命名、`port_observations` 唯一索引是否纳入监听地址/进程身份、是否退役 `ports.json`。
- `config.json` 保留 vs 把 endpoint/model 配置移到 run-start ticket/env；`agents_md` = 项目级 `AGENTS.md` 文件保留（与平台提示词无关）。
- 每日日报/评比：数据范围、隐私、指标、UI 单独开 issue。
- 迁移指导执行时机。
- supervisor 只读 session 可见性：v1 仅 supervisor；管理员查看他人 session 需要再设计，v1 不展开。
- 审批通知：v1 页面刷新计算角标足够；SSE/事件推送和通知投递可选/后置。
- 平台大总管 agent 策略细节（督促频率上限、重试/验收阈值、LLM binding/成本上限、具体工具面）与管理员事件邮件/SSE 投递。
- 预检/reviewer 服务账号细节（容器供给/容量）与完整可配置 checklist-gate 集成（checklist-gate 草案仍押后）。
- 用户面文案里的旧名「项目 / project」（如预览端口面板的「当前项目 / 未知项目」）是否也改成「应用」（#1146）。

## 15. 明确否决或押后的选项

- 在本平台内管理测试/生产环境、Azure pipeline 状态、自动回滚（押后）。
- 核心仓库深度集成 Azure API（否决；外部桥接/特殊分支）。
- Gitea 特殊受保护分支 + 外部桥接服务（押后/系统外；v1 仅手动交接）。
- 平台内置 MCP server 暴露平台能力（否决；只做注册）。
- `prompt.*`、`preview.*`、`station.apps.*` 的 MCP 工具（否决）。
- 单独的 `inquiry_sessions` / `inquiry_turns` 框架（否决；统一 session）。
- 单一聚合「团队 tab」（否决；自己 tab + 每个直接汇报者一个 tab）。
- 对 Azure/外部仓库命中做硬阻止（否决；仅参考）。
