# Checklist 门禁与自动评审（设计草案）

> 简体中文 · [English](checklist-gate.md)

> 状态：**独立设计草案，押后** —— 等当前 application 书架/生命周期变更完成后再考虑。关联总设计：#1244。尚未承诺实现。
> 本文记录 checklist 库 / 场景绑定 / agent 做题评估的思路，以及「评审 agent 在哪里跑」这个核心未决问题。

## 1. 范围

- 可复用的 **checklist 库**：场景 / 清单 / 带版本的检查项，类似 CI gate。
- **场景绑定**：把 checklist 挂到状态转换上（例如 `playground_to_idea`、`idea_to_project`、`release_approval`，未来的 `release_to_test`）。
- **评估运行**：每次提交创建一次评估快照，记录逐项结果与证据。
- **打分与自动审批**：评审 agent 可以回答 checklist 问题、给出评分，并对配置的转换自动审批。
- 当前明确不做：与当前 application 注册表/书架工作的实现细节。

## 2. 模型

### 2.1 库与绑定

- 转换 key 写在代码里（状态机拥有它们；admin 不能发明转换 key）。
- `checklists` / `checklist_versions` / `checklist_items`：可复用定义；已发布版本不可变；每项类型为 `mechanical`、`agent` 或 `human`。
- `checklist_bindings`：`transition_key` → checklist 版本，带 `blocking` / `order` / `enabled`；一个转换可绑定多个 checklist（通用 + 场景专用）。
- 绑定指向**具体已发布版本**（推荐，保证 gate 可复现）；发布新版本不会静默改变已有绑定。
- 提交时把绑定的 checklist 版本快照进评估；之后改库不改旧评估。

### 2.2 检查类型

- **机械检查**：平台侧写死在代码里的确定性函数注册表（`check_key` → 函数），由 checklist 项选择；例如目录/git/仓库验证、无 pending 转换、查重、commit 在 main 上、Gitea 可达（fail-closed）。
- **Agent 检查**：问题/prompt + 期望结果 schema（verdict + reason + evidence）；由平台侧评审 agent 执行，不是让申请人自己的容器 agent 做。
- **人工确认**：审批人在业务面审批 UI 中确认；审批人不能确认自己提交的请求。

### 2.3 打分与自动审批

- 机械检查在配置为硬门禁时直接阻止；agent 项产出结构化 verdict/评分与证据；human 项必须显式确认。
- 可按聚合评分/阈值对配置的转换做**自动审批**（例如 `idea_to_project` 或发版到 test）；不确定/error/失败项必须回落人工复核，绝不自动通过。
- agent 输出只是证据/建议，不是可信代码；要防申请人文件里的提示注入；override 必须填理由 + 审计。
- 每次评估、评分、自动审批、override、绑定/版本变更都写 `audit_log`。

## 3. 评审 agent 在哪里跑？（核心未决问题）

转换/发版要「做题」时，需要执行环境（工具、仓库访问、LLM/MCP，可能还要跑测试）。候选：

### 方案 A —— 跑在目标 FDE 容器里

- 优点：项目环境/依赖本来就在，不需要新容器类型。
- 缺点：申请人控制容器、仓库和环境；提示注入/篡改风险；评审会共享申请人的密钥/工作区；不是独立评审；不适合作为自动审批的依据。

### 方案 B —— 每次评估起一个隔离的临时 checker 容器（推荐方向）

- 每次评估一个全新容器（或一小池可复用 worker），与申请人的 FDE 隔离。
- 从 Git 托管只读 clone 精确 commit/ref 到干净工作目录；在里面跑机械检查与评审 agent。
- 使用自己的 LLM binding/token 与 MCP 授权；资源/时间限制；不接触申请人密钥；日志/证据/产物留存；评估后销毁容器。
- 缺点：需要通用 checker 镜像/工具链或项目声明的 setup 步骤；启动/成本；依赖可复现性；到 Git 托管/LLM/MCP 的网络路径。

### 方案 C —— 专门的「数字员工」工位（评审 FDE）

- 一个持久的非人类账号，有自己的 FDE 容器/工作区、LLM binding、MCP 授权；为团队/区域跑评估任务。
- 优点：工具链/缓存持久、身份稳定，可以像 FDE 用户一样给它一个「工位」；能处理很多评估。
- 缺点：多一个 FDE/席位；评估之间必须强制隔离（每次评估独立工作目录/容器、清理）；扩展/排队；它的凭据/权限要收窄。
- 未定：数字员工是给完整 FDE 工位还是轻量 checker worker；在 users/roles 里怎么表示（不可登录账号？）；如何审计。

### 方案 D —— portal 侧无容器 worker

- 只适合确定性/机械检查；无法忠实跑项目构建/测试或使用项目运行时；单独不足以做 agent checklist 评估。

### 环境要求（任一方案）

- 精确 commit SHA/ref 快照；只读源码 clone。
- 跑项目检查/测试的工具链（通用镜像 vs 项目声明 setup）。
- Git 托管访问（不可达 fail-closed）、LLM binding、checklist 所需 MCP 授权。
- 不访问申请人 FDE 文件系统/密钥（除非明确要求）；资源/时间限制；超时/重试；产物/证据保留；清理。
- 每个 commit/checklist 版本可复现结果；审计环境 id/容器/run。

## 4. 数据模型草案（未来）

- `checklists`（`id`、`key`、`name`、`description`、时间戳）
- `checklist_versions`（`id`、`checklist_id`、`version`、`status`、`published_by/at`；`UNIQUE(checklist_id, version)`）
- `checklist_items`（`id`、`version_id`、`item_key`、`title`、`kind`、`check_key`、`prompt`、`blocking`、`params`、`order`）
- `checklist_bindings`（`id`、`transition_key`、`checklist_version_id`、`blocking`、`order`、`enabled`、时间戳）
- `checklist_evaluations`（`id`、`transition_key`、`transition_id` / `release_id` 二选一、`application_id`、`checklist_version_id` 快照、`status`、`score`、`environment`/`container` 引用、`triggered_by/at`、`finished_at`、`evidence`）
- `checklist_item_results`（`id`、`evaluation_id`、`item_key`、`kind`、`result`、`score`、`source`、`evidence`、`actor_id`、`created_at`）

## 5. 未决问题

- 环境选择：临时 checker 容器 vs 专门数字员工 FDE/工位 vs 混合（机械检查平台侧 + agent 临时容器）。
- 如果做数字员工：它是带工位的真实 FDE 用户/容器、不可登录服务账号，还是 worker 池？它的 LLM/MCP 凭据和配额归谁？
- 任意项目的工具链/依赖 setup（通用镜像 vs 项目提供 setup/check 命令；构建/测试隔离）。
- 自动审批范围/阈值：哪些转换可自动审批（`idea_to_project`？发版到 test？绝不上 prod？）；评分怎么算；不确定/错误怎么处理。
- 提示注入/篡改防护；如何区分可信机械检查与不可信仓库内容。
- 成本/队列/超时/重试；证据保留；评估进度/结果/override 的审计与 UI。
- checklist 库/绑定在哪配置（业务面管理视图 vs admin console）、谁可编辑。
- 与当前 `application_transitions` / `application_releases` 表的关系（评估关联；v1 表不加 checklist 列）。

## 6. 押后

- 实现、DDL、UI、执行环境都等当前 application 书架/生命周期工作完成后再做。
