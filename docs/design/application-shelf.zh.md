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
- 统一 session 模型：所有 session 都存 `chat_sessions`，绑定 `(user_id, application_id, mode)`。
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
- Application ID 采用从 `fde-workshop`（`packages/database/src/ids.js`）移植的有序 ID 方案：前缀登记表（`application: 'app'`）、31 字符安全集（`23456789abcdefghjkmnpqrstuvwxyz`）、定长主体 = 9 位时间戳 + 1 位工位 + 6 位同毫秒计数，总长 **`app_` + 16 = 20 字符**（贴全局约 20 字符约定）。同进程同毫秒严格递增、时钟回拨不倒退、拒绝采样去偏置、跨进程工位用 `ERIX_ID_SLOT`、未登记前缀直接抛、导出 `ID_BODY_PATTERN_SOURCE` 给 DDL CHECK。既有 UUID 表不改写；只有新 application ID 用这套。
- 显示名单独存，可为任意文本（中文/英文/混合大小写/空格）。
- 旧目录由迁移工具重命名为新短 ID（§12）。

### 2.3 元数据存储建议

- 核心/查询/门禁字段放 `applications` 的结构化列（见 §3）。
- 长文（需求、设计说明）放 `application_docs`。
- 流转/审批证据放流转/审批表；JSONB 只放证据快照，不用于要查询或门禁的字段。

## 3. 数据模型

### 3.1 `applications`

- `id`（20 字符有序 ID：`app_` + 16 位主体；见 §2.2）
- `display_name`
- `owner_user_id`
- `kind`（`playground` | `idea` | `project`）
- `status`（`active` | `archived`）
- `summary`（短摘要）
- 仓库绑定字段（`project` 用）：`repo_host`、`repo_org`、`repo_name`、`repo_branch`、`repo_verified_at`
- `created_at`、`updated_at`、`archived_at`

### 3.2 支撑表

- `application_docs`（v1 可选，长文）：`application_id`、`doc_type`、`title`、`content`、`updated_by`、`updated_at`。
- `application_transitions`（application 类型流转）：`id`、`application_id`、`kind`（`playground_to_idea` | `idea_to_project`）、`status`（`pending` | `approved` | `rejected`）、`requested_by`、`decided_by`、`decided_at`、`decision_note`、`created_at`。不存 `from_kind`/`to_kind`（kind 已描述流程）；v1 不存 checklist_version/evidence（检查写死在代码里，动作进 `audit_log`）。部分唯一索引：同一 `(application_id, kind)` 同时只能一个 pending。
- `application_releases`（project 发版 + 审批）：`id`、`application_id`、`release_no`（整数，审批通过时原子分配；pending 时为空；`UNIQUE(application_id, release_no)`）、`commit_sha`（提交时快照的 `main` HEAD）、`notes`、`status`（`pending` | `approved` | `rejected`）、`requested_by`、`decided_by`、`decided_at`、`decision_note`、`created_at`。owner 不填 `git_ref`/tag；不建独立 release 审批表。
- `users.supervisor_id`：可空自引用 `users(id)`、建索引、禁自指/成环。**`NULL` = 组织根节点；允许多个 root**（支持多个区域/工厂）。内置 `admin` 账号是 root。每个非 root 用户必须有主管（管理台新建/编辑时必须选主管或显式标记为 root，并审计）。root 身份**不带额外权限**——平台管理权限来自角色（`roles.is_admin`）。**只算直接汇报**（`WHERE supervisor_id = me`），不递归。主管删除/调岗用 `ON DELETE RESTRICT`/显式重指派处理。平台不管理完整组织架构/部门，只管这棵 supervisor 森林。

### 3.3 session 绑定

- `chat_sessions` 增加 `application_id` 与 `mode`（`readonly` | `writable`）。
- 先不泛化成 `subject_type` + `subject_id`；等有第二个 subject 类型再引入。

### 3.4 端口表（摘要；细节见 §10）

- `application_port_claims`：`id`、`fde_id`、`application_id`、`port_allocation_id`、`port`、`launch_command`、`status`（`pending` | `active` | `rejected` | `revoked`）、审计时间；active+pending 预留唯一性用部分唯一索引 `UNIQUE(fde_id, port) WHERE status IN ('pending','active')`，保留撤销/拒绝历史且不阻止复用；每个 FDE 有独立端口空间（跨 FDE 端口号可重复）。**每 FDE 活动端口 ≤10 自动批准为 `active`；超配额请求进入 `pending` 由 admin 审批/拒绝。**
- `port_observations`：现有观测字段 + 监听地址（`listen_addr` / `is_loopback`），用于区分 loopback 与外部可达监听；`observed_at` 仍是最后监听观测时间（心跳刷新）。
- `port_allocations`：按 FDE 的端口行；保留 `UNIQUE(fde_id, port) WHERE state <> 'released'`；旧全局唯一索引移除（见 §10）；新增 `last_accessed_at timestamptz`（最后一次经 forwardAuth 放行的预览 HTTP 访问，节流更新；见 §10.3）。

## 4. 可见性与界面

### 4.1 可见性

- `playground`：**不公开**（不上全平台 dashboard）；仅 owner 与其**直接 supervisor**（只读）可见。
- `idea` 与 `project`：**公开**，所有已登录平台用户在业务 dashboard 可见。
- supervisor 可只读查看其**直接汇报者**的书架/application 详情，包括其 `playground`、`idea`、`project`。

### 4.2 业务面 vs 管理台

- **admin console 只做系统配置**：用户/部门/角色（含 `supervisor_id`）、git hosts、LLM gateway、MCP server 注册/授权、系统设置/健康/审计。
- **业务面是 FDE 用户界面**：书架、全平台 dashboard、supervisor tabs、application 详情、发布请求，以及给 admin 的**审批/总览工作台**。
- 审批是业务逻辑，不是系统配置；应放业务面，不放 admin console。admin console 可放跳转链接到业务审批页，但不重复实现业务视图。
- **审批权限（v1 精简）**：`playground → idea` 由 owner 的直接 supervisor 审批（禁止自批）；`idea → project` 和 release 审批允许**任何 `roles.is_admin = true` 的用户**；v1 不新增权限位（以后若需区分系统管理员与业务审批人，再加 `can_approve_projects`）。

### 4.3 全平台 dashboard

- 业务面 dashboard 展示所有 FDE 用户的 `idea` 与 `project`，让大家看到别人在干什么。
- `playground` 不进公共 dashboard。
- 未来的每日分析日报/评比可分析平台活动；单独立项，不在本设计草案内。

## 5. Session 模型

### 5.1 统一 session

- 所有 session——包括 supervisor 的只读提问——都走现有 `chat_sessions` + messages/transcript/run 框架。
- 不建单独的 `inquiry_turns` 表，不另起 session 框架。
- session 绑定 `(user_id, application_id, mode)`；`mode` 是硬边界：
  - `writable`：用户自己的 application；正常可写工作。
  - `readonly`：supervisor 对直接汇报者 application 的提问 session；目标 application 只读。
- 任务提示词决定目的（审计/提问 vs 开发）；`mode` 决定写能力。

### 5.2 supervisor 只读实现

- `mode=readonly` 指**目标 application 目录在文件系统挂载层只读**，不是 supervisor 整个容器只读；supervisor 仍是 FDE 用户，可写自己的书架/application。
- **挂载范围**：只把每个**被授权的 application 目录**只读挂进 supervisor 容器（例如 `/run/erix/team/<report>/<applicationId>`），**不挂整个 projects 根**。直接 supervisor 被授权查看每个直接汇报者的 application（含 `playground`、`idea`、`project`）；未注册/隐藏目录绝不挂载。授权 application 集合在 application 或主管关系变化时对账；需要重建/重启容器（Docker 不能给运行中容器加 bind mount）。
- 只读 session 的 `cwd` 指向该按 application 的只读挂载；写目标目录在挂载层失败；supervisor 自己的目录仍可写。
- run 在 supervisor 自己的容器里跑，使用 supervisor 自己的 LLM binding/token。
- 不另做只读 MCP 文件工具；普通文件工具即可读只读挂载；提示词告诉 LLM 目标不可写。
- **保证边界**：只读挂载阻止对目标目录的文件系统写入；它**不**限制写 supervisor 自己的工作区，也不限制通过 shell/网络/MCP 工具产生副作用。`readonly` run 不额外限制能力集：只要目标 application 目录只读，其它动作都可以（已拍板）。文件不脱敏、允许查看。
- 文件不脱敏、允许查看；**transcript 不给**（不挂载、不提供工具）。
- **撤权 fail-closed**：移除/变更 `supervisor_id` 后立即拒绝新的只读 run，并取消/停止该被撤汇报者的活跃只读 run；必须重建 supervisor 容器丢弃过期挂载后才允许继续访问。
- 要改的组件：provisioner/fde-proxy 的按 application team 只读挂载 bind 白名单；runner 文件工具边界的 team 只读允许根；`validateRunCwd` 允许 team 只读路径；session/run ticket 必须携带并在创建/入队/认领/执行各环节重新校验 `application_id`、owner、`mode` 与 supervisor 授权。

## 6. 书架 UI

- FDE 用户面首页改为**书架总览**，不再直接进 IDE 工作台。
- 布局：左 2/3 按类型分组（`playground`、`idea`、`project`）展示 application 图标；右 1/3 展示选中 application 的详情 panel。
- 详情 panel 有**进入对话**按钮，进入现有工作台并创建绑定该 application 的 session（owner 可写）。
- 上线后去掉 FDE 用户界面左上角的 application 下拉框；书架成为唯一入口。
- 书架可见性遵循 §4.1：自己的 application；公开的 idea/project；supervisor 的直接汇报者 tabs。

## 7. Supervisor 与 tabs

- `users.supervisor_id` 只定义直接汇报者。
- supervisor 业务面有**两类 tab**：
  1. **自己的 tab**：supervisor 自己的书架/工作台，可写，与普通 FDE 用户一样。
  2. **每个直接汇报者一个 tab**：只读查看该汇报者的书架/application 详情。
- 不设单一聚合的「团队 tab」。
- 每个 tab 展示全部徽标；有待审的 tab/图标带角标/计数。
- 成员 tab 只暴露书架/application 详情——不暴露成员的工作台 session、transcript 或文件。
- supervisor 可对直接汇报者的**被授权 application** 发起只读提问 session（统一 session 模型见 §5）；同一 supervisor+application 可多条 session，不另设限制。只读 session 仅 supervisor 可见。

## 8. 流转、审批与验证

### 8.1 类型与流转

- `playground → idea`：需 supervisor 审批 + 查重。非 root 用户由直接 supervisor 审批。root 用户（`supervisor_id IS NULL`）是组织/管理账号，不用来做 FDE application 工作账号；他们不提交 `playground → idea`，因此不为其定义审批路由。
- `idea → project`：需 IT 审批（+ 仓库验证）。
- 只有 `project` 可进入发布生命周期（§9）。

### 8.2 流转前置条件：检查写死在代码里（v1）

- v1 流程和检查**写死在代码里**（不建管理员发布的 checklist 表，不在 transition 上存 checklist_version/evidence）。
- 平台确定性检查（服务端）：application 存在且 kind 合法、目录存在、本地 git 仓库/提交存在、必填列存在、仓库绑定/验证、无冲突 pending 流转、权限、平台内查重。
- 动作/决定写 `audit_log`；以后需要可配置 checklist 或逐项证据再单独建表。
- 防自证：机械检查由平台判；审批人决定；审批人不能批自己的请求。

### 8.3 查重口径

- **平台内重复：硬阻止**，留 IT override 通道（理由 + 审计）。
- **Git 托管/Azure 仓库命中：仅作参考**，永不硬阻止。
- 任何命中都不能阻止想象力；硬阻止必须留 IT override 通道。

### 8.4 仓库验证与 Git 托管不可达行为

- `project` 需验证 Git 托管仓库绑定：从 application 本地仓库读 `remote.origin.url`，解析 host/org/repo/branch，确认 host 是已配置的 git host，并用 Git 托管 API 确认仓库存在且可访问；把绑定与 `repo_verified_at` 存为审批证据。
- 验证必须覆盖 `git_hosts.mode` 两种配置：`minted`（平台 admin key）与 `per_fde_pat`（每 FDE PAT）；不能假设一定有 admin key。
- **Git 托管不可达：fail-closed + 大声告警。** 整个平台依赖 Git 托管；不可达时可用性大幅下降，必须显著告警、喊管理员来修，并拒绝依赖 Git 托管的操作，不静默降级。
- 未定：两种模式的具体 API 调用细节与告警 UI 细节。

### 8.5 从 cwd 驱动 session 迁移（P5 API 切换）

- 注册表上线后，`POST /api/sessions` 必须停止自动建目录，停止接受任意 `~/projects/<name>` cwd；建 session 必须传 `application_id` + `mode`，并拒绝未注册目录。旧客户端/深链需要定义兼容窗口与切换顺序；旧端点不得成为绕过注册表的通道。
- 书架取代左上角目录选择器；前端工作台状态从 cwd 驱动改为 application 绑定。
- runner 的 cwd 白名单只扩展到派生出的 application 路径（owner 的可写 application 路径，或被授权的只读 team 路径）；任意绝对路径仍拒绝。

### 8.6 run ticket 与撤权契约

- session/run ticket 携带 `application_id`、owner 用户 id、`mode`、supervisor 授权（只读时）以及派生 cwd/挂载路径；创建、入队、认领、执行每个环节都重新校验授权与 mode。
- 撤销 `supervisor_id` 或 application 可见性后，立即阻止新 run、取消/停止被撤目标的活跃只读 run，并触发容器对账；过期挂载不再被信任用于后续访问。

## 9. 生命周期与发布（仅 project）

### 9.1 范围边界

- 只有 `project` 进入生命周期管理。
- **测试环境和生产环境当前不纳入本方案管理**；环境部署、Azure pipeline 状态、回滚均不在范围内。
- 这里定义的生命周期止于**发布审批 + 手动交接**。
- **「更新发布」= 发新版**，与新发布走同一通道；发布记录不做原地修改。

### 9.2 发布概念与流程

- 发布是 `project` 的一个新版本。**版本号由平台自动生成**（按 application 单调递增的 `release_no`，展示为 `v1`、`v2`…；审批通过时原子分配；`UNIQUE(application_id, release_no)`）；owner 不填版本号、不打 tag。
- 提交时平台快照项目仓库 `main` HEAD 的 `commit_sha`；owner 只填发布说明（可空）；admin 审批的就是这个 commit。不记 `git_ref`/tag。
- 流程：project owner 提交发布请求（`status=pending`，快照 `commit_sha`）→ admin 在业务面审批工作台审批 → 通过时平台分配 `release_no` 并回填（`status=approved`）→ **手动交接步骤**：把已批准 commit/main 推送到 Azure 对应仓库分支。本设计止于该交接。
- 被拒绝的发布不占用版本号。v1 不跟踪 handoff/已推送状态。
- admin console 不放审批 UI；发布审批队列与其它审批一起放业务面。

### 9.3 保持核心项目纯净（不与 Azure 深度绑定）

- 核心 portal/runner **不调 Azure API**，不加 Azure 专用字段/流程。
- 方向：在 Gitea 上定义**特殊受保护分支**，只有管理员能推/合并；另写一个**外部桥接服务**（不在本仓库/核心范围内）从该特殊分支把代码推到 Azure 对应仓库分支。
- 平台只做 release 登记、审批与状态记录；推送由管理员手动或外部桥接服务完成。
- 未定：特殊分支命名/保护/内容（指向 commit 还是 manifest）、桥接触发（轮询 vs webhook）与目标分支映射、谁执行推送、平台是否记录交接状态。
- 注意：D9 规定 portal 零 git 写操作。平台是否可通过 Git 托管 API 创建 tag/release 仍是未决问题；默认方向是用户/agent 用 CLI 打 tag，平台记录 release。

## 10. 端口：登记、预留与非法监听清理

### 10.1 模型

- **端口在各自 FDE 容器的独立 network namespace 内，不 publish 到宿主机**（不变式 1 / D4）。Traefik 直接路由到 FDE 容器的 `/29` IP + 端口；两个不同 FDE 容器监听同一个端口号不会在宿主机冲突。因此端口唯一性是**按 FDE**：`UNIQUE(fde_id, port) WHERE state <> 'released'`；#246 的旧全局唯一端口索引与全局连续块池被**取代并移除**（已有分配保留；允许跨 FDE 复用端口号）。
- 每个 FDE 有独立端口空间（保留一个安全高位范围，例如 `22000–29999`，避免撞容器系统端口；不要求连续块）。application 在 application 层面申请**一个或多个端口**。**每个 FDE 总活动端口 ≤ 10 自动批准**（`status=active`）；超配额请求进入 `status=pending`，需要 **admin 审批或拒绝**（批准后变 `active`，即使超过 10 也允许）。配额检查与状态变更在同一事务里加 FDE 锁；active+pending claim 预留端口（部分唯一索引），rejected/revoked 释放端口。
- `application_port_claims` 按 application 登记端口、期望启动命令，并引用对应的 `port_allocations` 行（`port_allocation_id`）。**登记即预留**：即使进程没起来，同一 FDE 内别的 application/进程也不能占用。预留唯一性用 pending+active 的部分索引（`WHERE status IN ('pending','active')`）；保留撤销/拒绝历史，端口可在事务中回收复用。
- **登记通道**：(1) owner 在 FDE application 界面显式注册（端口 + `launch_command`）；(2) agent 通过 **runner tools**（`port.list` / `port.claim` / `port.revoke`）申请，走 agentd per-container token 调 portal internal API——**不走 MCP**（见 §11）。
- `port_observations` 扩展监听地址，区分 loopback（`127.0.0.1` / `::1`）与外部可达监听。
- `~/.erix/ports.json` 与 materializer 提示词由 claims/allocations 派生；旧的「整段 10 条是唯一真相」口径改为按 application 的 claim/端口清单。

### 10.2 定期巡检（sweep）

- 本策略**明确取代**早先 #246/#361「平台只观测端口、不做容器侧端口管控/reconcile」的不变式；实现与文档必须记录这次取代。
- 定期巡检（agentd 侧，例如每 30–60 秒）采样监听并对照登记表：
  - **排除 loopback**：`127.0.0.1` / `::1` 监听一律忽略、不杀（用户可能自己起本地服务自用）。
  - 非 loopback 监听在已登记端口：仅当进程 `cwd` 在该 application 目录内且 `cmdline` 匹配 `launch_command` 时合法；否则非法。
  - 非 loopback 监听在未登记端口：非法（野生监听）。
- **kill 安全闸**：只有观测完整且可靠（监听地址、进程身份含 pid + 启动时刻、cwd、cmdline 都存在且无歧义）才允许 kill；观测缺失/不完整、采样失败或存在 PID 复用风险 ⇒ 只告警、绝不杀。
- 非法监听定期清理（SIGTERM、宽限后 SIGKILL），跳过 PID 1/agentd/平台进程，只处理该 FDE 容器内进程。
- 清理事件写审计（port、pid、cwd、cmd、原因、动作、时间），走 `audit_log` 或专用事件表（未定）。
- 未定：巡检周期、SIGTERM 宽限、先告警还是直接杀、`launch_command` 匹配口径、事件表 vs `audit_log`、观测列命名，以及 `port_observations` 的唯一约束 `(container_id, port)` 是否需要纳入监听地址/进程身份。

### 10.3 观测时间与访问时间

- **最后监听观测时间**：`port_observations.observed_at`（已有字段）由 agentd 心跳（默认 15s，`/proc` 采样，按容器整批替换）刷新。回答「最后一次看到该端口在监听是什么时候」，不是「有没有人访问」。边界：心跳间隔内短命监听可能漏采；其他 UID 进程在 Yama/ptrace 下可能缺 cwd/cmd；心跳停了则读侧按新鲜度窗口过期。
- **最后预览访问时间**：`port_allocations.last_accessed_at` 在 Traefik forwardAuth 放行预览 HTTP 请求时更新（此时已按 hostname 查到 allocation；`preview.js` 已在放行 session 请求时更新 `preview_grants.last_seen_at`）。为避免每个请求写 DB，更新做**节流/条件更新**（例如 `last_accessed_at IS NULL OR last_accessed_at < now() - interval '60 seconds'`，或内存节流后批量 flush）。ticket 首次 302 和放行的 session 请求算访问；deny 和无凭证 CORS 预检不算。
- **覆盖边界**：`last_accessed_at` 只覆盖经过 Traefik 的预览 HTTP 流量（平台入口）。容器内直接访问（`127.0.0.1:<port>` 或 `/29` 内容器 IP）和非预览流量抓不到；`preview_grants.last_seen_at` 是每 grant/session 的，且会被 reaper 清理，不能替代端口级字段。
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
- 沿用现有 MCP 权限模型。
- 若未来外部平台能力调用走 `/MCP`，日志并入现有 `mcp_call_logs`；不另设平台能力日志表。
- 经 MCP 列 Azure 仓库清单后续再议，不影响整体架构。

## 12. 旧目录迁移

- 提供迁移脚本/工具 + HOWTO，交宿主机 agent 执行。
- 步骤：前置检查（无活跃 run / 维护窗口）→ 扫 `~/projects/` 一级目录（dry-run 报告隐藏/工具目录及绑定到它们的 session；确认无 session 且无需迁移才跳过）→ dry-run 列出将创建的 application 行 → 写 `applications` 行（`display_name` = 旧目录名，默认 kind `playground`）→ **把旧目录重命名为新短 ID**，同步 `chat_sessions.cwd` 与其他引用 → 校验/回滚。
- dry-run 还必须报告：无 git 仓库的目录（归类/修复路径）、ID/名称冲突、除 `chat_sessions.cwd` 外需更新的引用（例如深链），以及不可映射/隐藏目录 session 的明确保留或回滚策略。
- 由于文件系统重命名与 DB 更新无法在单事务内原子完成，需定义迁移日志与崩溃恢复步骤；脚本必须支持 dry-run、幂等、校验、回滚。
- 未定：深链/其他引用更新细节。

## 13. 交付切片（建议）

1. **设计拍板 + schema 设计**：ID 方案与迁移、元数据字段清单、Git 托管验证、`users.supervisor_id`、只读挂载路径、端口策略细节。
2. **DB + 迁移脚本/HOWTO**：`users.supervisor_id`、`applications`、可选 `application_docs`、`application_transitions`、`application_releases`、`chat_sessions.application_id + mode`、端口 claim/观测改动；迁移脚本 + HOWTO；判据：空库重放、dry-run/回滚幂等、现有 session cwd 对齐。
3. **注册表 API + session 创建**：application CRUD/查询、目录缺失报错、按 `(application_id, mode)` 建 session、`/api/dirs` 退为派生视图、权限（owner / supervisor 经 `supervisor_id`）、审计。
4. **书架 UI（自留地）**：FDE 用户面按类型分组、详情 panel、进入对话（可写）、去掉左上角 application 下拉框。
5. **流转/审批**：流转请求、写死在代码里的检查、平台内查重硬阻止 + admin override、supervisor 审批（`playground → idea`）、admin 审批（`idea → project`）、Git 托管绑定验证、待审角标、业务面审批工作台。
6. **supervisor tabs + 只读挂载**：`users.supervisor_id` 维护、自己 tab + 每个直接汇报者一个 tab 带角标、provisioner/fde-proxy/runner 边界的只读 bind 挂载、supervisor 容器内用自己 LLM 跑只读 session、汇报者集合变化重建容器；判据：真机验证目标不可写、文件可读、transcript 不可读、跨汇报者隔离。
7. **发布流程**：发布请求（main HEAD 快照）+ admin 审批 + 自动分配 `release_no`；Gitea 特殊分支约定与外部桥接边界；不做环境管理。
8. **端口**：每 FDE 独立端口空间（移除全局唯一索引）、claim 登记 UI/API、观测监听地址、巡检/清理执行、审计；agent 申请通道走 runner tools（`port.list` / `port.claim` / `port.revoke`）。
9. **收口**：`ports.json` / `config.json` / `AGENTS.md` 去留决定、文档更新（含修订 P5 `directory-as-project`）、e2e 与回归。

### 13.1 权限矩阵与验收判据

- **权限矩阵**：owner — 自己的 application 读写、提交流转/发布；supervisor — 直接汇报者的被授权 application 只读、审批直接汇报者的 `playground → idea`、发起只读提问 session；admin — 全平台 idea/project 总览与审批（`idea → project`、发布）、admin console 系统配置；组织 root — 除用户自身角色外无额外权限（内置 admin root 因是内置账号而为 root）。
- **验收判据（最低）**：
  - `playground` 与未注册目录永不出现在公共 dashboard；supervisor 可看直接汇报者的 application（含 `playground`）；未注册/隐藏目录与其他汇报者的 application 绝不暴露。
  - 跨 supervisor 隔离；撤销 `supervisor_id` 后立即阻止新 run、取消/停止活跃只读 run，过期挂载不被信任。
  - 只读 run：目标目录不可写、文件可读、transcript 不可读；shell/MCP/网络副作用与写 supervisor 自己工作区不受限制（已记录边界）。
  - 迁移 dry-run 报告隐藏目录 session 与无 git 目录；不可映射项有明确策略；回滚/崩溃恢复已验证。
  - 端口巡检忽略 loopback；未知/不完整观测绝不 kill；active+pending claim 预留唯一性允许撤销端口复用；≤10 活动端口自动批准，超配额需 admin 审批/拒绝。
  - `observed_at` 回答最后监听观测；`last_accessed_at` 只在经 forwardAuth 放行的预览 HTTP 流量更新（节流），不覆盖容器内直接访问。
  - P5 API 切换后，旧 session 端点不能创建/mkdir 未注册 cwd，不能绕过 application 注册表。
  - Gitea 不可达：fail-closed + 显著管理员告警；依赖操作被拒绝。

## 14. 未决问题

- root 标记是直接用 `supervisor_id NULL` 还是管理台显式 flag/勾选（建议：`NULL` + 显式 UI 确认 + 审计）。
- 现有用户 `supervisor_id` 迁移回填：内置 admin 为 root；其他现有用户需指定主管或显式标 root。
- 元数据最终字段清单；`application_docs` 是否足以承载全部长文。
- agent 侧端口 runner tools（`port.list` / `port.claim` / `port.revoke`）的形态/契约，以及如何用 agentd per-container token 鉴权；这是 runner tool 范围，不是 MCP。
- 全平台 dashboard 细节（筛选、详情深度、是否展示当前版本）。
- 仓库验证 API/token 细节与告警呈现。
- Gitea 特殊分支命名/保护/内容；外部桥接触发与目标映射；谁执行推送。
- 端口巡检周期、SIGTERM 宽限、先告警还是直接杀、`launch_command` 匹配口径、事件表 vs `audit_log`、观测列命名、是否退役 `ports.json`。
- `config.json` 保留 vs 把 endpoint/model 配置移到 run-start ticket/env；`agents_md` = 项目级 `AGENTS.md` 文件保留（与平台提示词无关）。
- 每日日报/评比：数据范围、隐私、指标、UI 单独开 issue。
- 旧目录迁移 HOWTO 执行时机。
- supervisor 只读 session 可见性：仅 supervisor（已记录）；管理员是否可见仍待定。

## 15. 明确否决或押后的选项

- 在本平台内管理测试/生产环境、Azure pipeline 状态、自动回滚（押后）。
- 核心仓库深度集成 Azure API（否决；外部桥接/特殊分支）。
- 平台内置 MCP server 暴露平台能力（否决；只做注册）。
- `prompt.*`、`preview.*`、`station.apps.*` 的 MCP 工具（否决）。
- 单独的 `inquiry_sessions` / `inquiry_turns` 框架（否决；统一 session）。
- 单一聚合「团队 tab」（否决；自己 tab + 每个直接汇报者一个 tab）。
- 对 Azure/外部仓库命中做硬阻止（否决；仅参考）。
