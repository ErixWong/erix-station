# Portal API 契约

> **语言：** [English](portal.md) · 简体中文

> 状态：**契约基线（供前端/后端/mock 并行开发）**
> 依据：[`../design/fde-platform.md`](../design/fde-platform.md)（规格，下称「规格 §x」）、[`../design/principles.md`](../design/principles.md)（原理）、[`../env.md`](../env.md)（环境事实，下称「env §x」）。
>
> **本文只定义「契约形状」**（端点、schema、错误语义、事件信封），不定义实现。前端可只依据本文 + mock 数据开发；后端实现与本文冲突时以规格为准并提 issue。
>
✅ **Q7 已定稿**（原生 `node:http` + 原生前端、零 Web 框架，运行时依赖 `pg` 与 YAML 配置解析器，principles §4；fde-platform 附录 A）：不影响本文任何契约形状；文中实现注记按定稿口径给出。

---

## 0. 总览

> **环境取值纪律**：契约形状只由规格 + principles 决定，**与环境无关**。文中一切域名/URL 以 env.md §10 的部署变量（`BASE_DOMAIN` / `PORTAL_HOST` / `FDE_WILDCARD_HOST`）为准；JSON 示例中出现的具体域名（`station.fde.erix.vip`、`alice-p-8001.fde.erix.vip` 等）均假设 **`BASE_DOMAIN=fde.erix.vip`（#57 定稿：`BASE_DOMAIN` = **伞域** = `fde.<可注册域>`，不再是可注册域）**，仅作 mock 示例，不构成设计约束。**`*.localhost` 不是“开发期变通”**：它是 `BASE_DOMAIN` 的**代码默认兜底值（本地起服，env §0/§1）**，代码默认值为 `localhost`（即本地起服 `http://station.localhost:8090`，不套伞域前缀），代码路径与生产完全一致（dev `http://station.<BASE_DOMAIN>:8090`，生产 `https://station.<BASE_DOMAIN>`，scheme/端口从公开入口配置派生）。部署目标环境不一定是任何已实测的机器。

| 项 | 取值 | 来源 |
|---|---|---|
| Base URL | `https://<PORTAL_HOST>`（`PORTAL_HOST = station.<BASE_DOMAIN>`，BASE_DOMAIN 为伞域 ⇒ 如 `https://station.fde.erix.vip`）；本地起服默认兜底 `http://station.localhost:8090`（`BASE_DOMAIN` 代码缺省 = `localhost`） | env §1/§10（#57 定稿伞域口径） |
| 服务监听 | portal 容器内 `:8080`，publish **仅 `127.0.0.1:8080`（宿主回环）**，由 Traefik（host 网络）反代与 forwardAuth；不暴露 LAN | 规格 §5.3 / §6.4 / topology.md §2.2 |
| 字符集 / 格式 | 全部 `application/json; charset=utf-8`（SSE 端点除外） | — |
| 时间格式 | ISO 8601 UTC（如 `2026-09-12T08:30:00.000Z`） | — |
| ID 约定 | `run_id` 用 **UUID**（规格 §9.3：不要 cwd 派生）；其余 ID 为不透明字符串，前端不得解析其结构 | 规格 §9.3 |
| 鉴权 | session cookie（见 §2）；`/api/forward-auth` 由 Traefik 内部调用，不对浏览器暴露语义 | 规格 §6 |

### 0.1 端点清单

| 分类 | 方法 + 路径 | 说明 |
|---|---|---|
| 站点 | `GET /api/site` | **公开、零秘密**：两个入口的对外 URL（`userBaseUrl` / `adminBaseUrl`，§2.12；#450 A2）。无会话也 `200` |
| 站点 | `GET /api/health` | **就绪探针**（与 `/healthz` 同一个 handler，`http.js:1218-1237`）：就绪 `200 {status:"ok", version:{station,revision,builtAt}}`（有缓冲实例时才多 `partialBuffer`）；未就绪 `503 migration_failed`；**无需鉴权**，非 `GET` ⇒ `405` |
| 认证 | `POST /api/auth/login` | 第一步：口令校验 |
| 认证 | `POST /api/auth/login/preflight` | identifier-first 预检（#1220）：`{login}` ⇒ `{required, email_code_ttl_seconds?}`——不建 pending、不发信、无会话要求（§2.2） |
| 认证 | `POST /api/auth/login/totp` | 第二步：TOTP 校验，发 cookie |
| 认证 | `POST /api/auth/login/email-code` | 第二步：**邮箱验证码**校验，发 cookie（#449，§2.3a）|
| 认证 | `POST /api/auth/login/email-code/resend` | 重发邮箱验证码（#449，§2.3b）|
| 认证 | `POST /api/auth/password-reset/request` | **忘记口令**：要一枚重设验证码（#1034，§2.3c）|
| 认证 | `POST /api/auth/password-reset/verify` | 验证码 + 新口令 ⇒ 直接改口令并吊销全部会话（#1034，§2.3c）|
| 认证 | `POST /api/auth/logout` | 登出 |
| 认证 | `GET /api/me` | 当前用户信息（含 `must_change_password` 与 `file_upload_enabled`，§2.6）|
| 认证 | `POST /api/me/password` | **本人自助改密**（#255 首登强制改密的唯一出口，§2.6a）|
| 认证 | `PATCH /api/me/locale` | **本人改账号级语言偏好**（#828 P1，写 `users.locale`，§2.6b）|
| Git 凭据（本人） | `GET /api/me/git-credential` | **自服务面**：列本人 `fde_name` 的凭据 ⇒ `{items:[{host,protocol,username,token}]}`，`token` **是掩码**（§2.16）|
| Git 凭据（本人） | `PUT /api/me/git-credential` | 配一个 host ⇒ `{host,username,configured:true}`（**不回显 token**，§2.16）|
| Git 凭据（本人） | `DELETE /api/me/git-credential` | 删一个 host ⇒ `{host,deleted}`；⚠ `host` 走 **JSON body**，不是 `?host=`（§2.16）|
| 边缘授权 | `GET /api/forward-auth` | Traefik forwardAuth 回调（非浏览器 API） |
| 项目 | `GET /api/projects` | 项目列表（**留档只读**，P5 后表内无新行 ⇒ 正常返回空 `items`，§3.2/§3.3） |
| 项目 | `POST /api/projects` | **已退役 `410 project_api_retired`**（目录即项目，§3.3） |
| 项目 | `GET /api/projects/:id` | 项目详情（留档只读；`ports` 恒空，§3.4） |
| 项目 | `PATCH /api/projects/:id` | **已退役 `410 project_api_retired`**（§3.5） |
| 项目 | `DELETE /api/projects/:id` | **已退役 `410 project_api_retired`**（§3.6） |
| 目录 | `GET /api/dirs` | **已退役 `410 dirs_api_retired`**（#270102-29 M2，§8.5 一次性切换——书架即真值）：列表用 `GET /api/applications`（§4.27），存量磁盘目录收编用 `POST /api/applications/scan`；退役前契约（目录下拉 + 页码式分页）留作历史参考 |
| 目录 | `GET /api/files/tree?cwd=&path=&after=&limit=` | 目录树单层懒展开（只读、逐段拒 symlink；此前漏记，现补）。**keyset 分页（#1213）**：`limit` 默认 500、上限 2000；`after` 是不透明的复合游标 `<rank>:<name>`（`rank` ∈ `d`\|`f`，目录在前 + name 码点字典序，非法 `after` ⇒ 400 `validation_failed` + `details.field='after'`）；响应 `{entries, truncated, next_after}`（`truncated === false` ⇒ `next_after` 为 `null`）。**`.git` 目录不列出**（牢笼拒绝进入它，#726 —— 列出来就是一个必然 400 的死节点） |
| 目录 | `GET /api/file?cwd=&path=` | 单文件只读预览（≤ 2MB，超限报错不截断；此前漏记，现补） |
| 目录 | `GET /api/git-light?cwd=` | **收工灯**（issue #359，决策 D9）：`{light: red\|yellow\|green\|grey, reason, repos[], partial, …}`；只读零写；颜色是对 `git_light_snapshots` 里快照的**纯投影**（`portal/src/gitlight.js#projectGitLightFacts`）——**portal 宿主零子进程、不碰 `.git`**（采集在 FDE 容器内 `runner/lib/git-light.js`）。DTO 另带 `snapshot_available`（bool）。**发现范围限项目目录 2 级以内**（root=深度 0，`root/x`=1，`root/x/y`=2；深度 3 及以下的仓库不参与，且不记 `partial`，#494）。**没扫完（预算/目录数耗尽或仓库数封顶）只作废绿/黄承诺，不作废已见红**（`partial:true` 但 `light:red` 保留，#494）。**读侧在快照不可信时返灰**：`container_unavailable`（容器不在）→ `no_snapshot`（无行）→ `stale`（缺失 / 超 60s / 未来时间戳），每个都带 `partial:true` 与 `snapshot_available:false`。逐仓库灰 reason 保留原名（`unchecked_partial` / `git_unavailable` / `busy` / `unreadable`；其它 `check_state` 一律归一为 `unchecked_partial`）；仓库判定为 `uncommitted`/`untracked`/`no_commits`（红）、`shell`/`empty`/`no_repo`/`covered_by_outer_repo`（灰）、`synced`（绿）、`unpushed_or_diverged`/`unknown`（黄——`unknown` 收编旧 `no_remote`/`no_upstream`/`never_fetched`/`detached`）。⚪ 绝不显绿。 |
| 管理 | `GET /api/admin/fdes/:fdeName/git-credential` | 查询 Git 凭据主机、用户名与掩码 |
| 管理 | `PUT /api/admin/fdes/:fdeName/git-credential` | 配置一个 Git 主机凭据 |
| 管理 | `DELETE /api/admin/fdes/:fdeName/git-credential?host=<host>` | 删除一个 Git 主机凭据 |
| 管理 | `GET /api/admin/fdes` | FDE 下拉的最小读面（恒全量，不随用户表分页失效；#1213）：`{items: [{fde_name, login}]}`，只含 `fde_name` 非空用户，按 `fde_name` 升序；需 admin 权限 |
| 管理 | `GET /api/admin/roles` | 角色列表（issue #1237 切片 1，迁移 0064）：`{items: [{id, name, display_name, description, is_admin, user_count, mcp_grant_count, created_at, updated_at}]}`，按 `created_at ASC, name ASC` 排序；需 admin 权限 |
| 管理 | `POST /api/admin/roles` | 新建角色：`{name, display_name, description?, is_admin?}` ⇒ `201 {role}`；撞名 ⇒ `409 role_name_conflict`（`details.field='name'`）；审计 `admin.role_created` 同事务写 |
| 管理 | `PUT /api/admin/roles/:id` | 改角色（部分更新，至少提供一个字段）：`name` / `display_name` / `description` / `is_admin` ⇒ `200 {role}`；撞名 ⇒ `409 role_name_conflict`；关闭 `is_admin` 而系统将无活跃管理员 ⇒ `409 last_admin`；角色不存在 ⇒ `404 not_found`；审计 `admin.role_updated` |
| 管理 | `DELETE /api/admin/roles/:id` | 删角色 ⇒ `200 {deleted:true}`；仍被用户引用 ⇒ `409 role_in_use`（`details.user_count`）；删掉仅剩的管理员角色 ⇒ `409 last_admin`；角色不存在 ⇒ `404 not_found`；审计 `admin.role_deleted` |
| 管理 | `GET /api/admin/port-claims?status=&page=&page_size=` | **端口 claim 审批队列（切片 8，§10.1）**：`status ∈ {pending,active,rejected,revoked}` 可选；页码分页（§1.3）`{items:[claim + fde_name], pagination}`；非法 `status` ⇒ `400 port_claim_invalid_args`；只读零审计 |
| 管理 | `POST /api/admin/port-claims/:id/approve` | 批准 `pending` claim ⇒ `200 {claim}`（批准时才同事务落 allocation + route/materialize 入队；批准审计 `details` 带新建的 `allocation_id`）；非 pending ⇒ `409 port_claim_bad_status`；id 不存在 ⇒ `404 port_claim_not_found`；claim 不复用 `(fde, port)` 上既有活 allocation 行（如预览块端口）⇒ `409 port_claim_allocation_conflict`；body `{note?}` 落 `decision_note`；审计 `admin.port_claim_approved` |
| 管理 | `POST /api/admin/port-claims/:id/reject` | 驳回 `pending` claim ⇒ `200 {claim}`（不落 allocation）；非 pending ⇒ `409 port_claim_bad_status`；id 不存在 ⇒ `404 port_claim_not_found`；body `{note?}`；审计 `admin.port_claim_rejected` |
| 管理 | `POST /api/admin/port-claims/:id/revoke` | admin 代撤 `active|pending`——与 owner 撤销同路（N2：审计仍走 `user.port_claim_revoked`）；body `{note?}` 当撤销理由；id 不存在 ⇒ `404 port_claim_not_found` |
| 管理 | `GET /api/admin/users?q=&page=&page_size=` | 用户列表（不含密码哈希/TOTP 种子）。**页码式分页（#1213，§1.3）**：`q` 对 `login`/`display_name`/`fde_name` 大小写无关子串匹配（空/纯空白视同未给；超过 100 字符 ⇒ 400 `validation_failed`，`details.field='q'`）；`page` 从 1 开始（非法 ⇒ 1），`page_size` 缺省 10、上限 100（非法 ⇒ 10，超上限 ⇒ 100）；响应 `{items, pagination: {page, page_size, total, total_pages}}`，`total_pages = ceil(total / page_size)`（`total = 0` ⇒ 0），越界页返回空 `items` + 真实元数据；排序为全序 `created_at ASC, login ASC, id ASC` |
| 管理 | `POST /api/admin/users` | 创建本地 FDE 用户 |
| 管理 | `PATCH /api/admin/users/:id` | 更新用户资料、角色、FDE 名称或状态 |
| 管理 | `DELETE /api/admin/users/:id` | 停用用户；有 FDE 资源时异步下线（用户行永久保留） |
| 管理 | `POST /api/admin/users/:id/offboarding/retry` | 重试失败的 FDE 下线任务 |
| 管理 | `POST /api/admin/users/:id/onboard/retry` | 重试失败的 FDE **开户**任务：`{onboarding:{state,step,error,errorEn?,llm_binding?}}`。**只有「既不失败、也没有可重排的失败步骤」才是 `200` 原样回**：`state=running` ⇒ **`409 onboarding_running`**（`http.js:2195-2197`）；`state ∈ {done, awaiting_credential}` 但 `llm-binding` 步骤 `failed` ⇒ **照样重新排队**（`onboarding.js:317-320` 的 `hasFailedLlmBinding` 分支）。判定原文：`if (row.state !== 'failed' && !(hasFailedLlmBinding && ['done', 'awaiting_credential'].includes(row.state))) return onboardingStatus(row);` |
| 管理 | `POST /api/admin/users/:id/reset-password` | 重置口令并强制重新登录 |
| 管理 | `POST /api/admin/users/:id/totp-reset` | 清除 TOTP 绑定并强制重新登录 |
| 管理 | `POST /api/admin/users/:id/totp-enroll` | 补绑/重绑 TOTP；新种子只在本次响应下发并强制重新登录 |
| 管理 | `POST /api/admin/users/:login/tokens` | **签发 API 令牌**（#736 + #1324/#1340，§2.13）：代 FDE 签，`{name, scopes?, kind?}`⇒`201`（`kind` 默认 `agent_api`；其它值 ⇒ `400 validation_failed`；属主是 admin ⇒ `403 forbidden`），明文**仅此一次**；非 admin⇒`403 insufficient_role`，重名⇒`409 token_name_taken`，非空 scopes⇒`400 scopes_unsupported` |
| 管理 | `GET /api/admin/users/:login/tokens` | **列出令牌**（#736 + #1324/#1340，§2.13）：可选 `?kind=container|agent_api` 过滤（非法 ⇒ `400 validation_failed`）；`{tokens:[{id,kind,container_id,container,name,scopes,created_at,last_used_at,revoked_at}]}`，**不返 hash**，含已吊销，按创建时间升序；不传 `kind` ⇒ 全列（含容器令牌） |
| 管理 | `DELETE /api/admin/users/:login/tokens/:id` | **吊销令牌**（#736 + #1362 切片 3c-2，§2.13）：幂等 `{status:"revoked", already_revoked, runs_cancelled}`；吊销同时**取消这把令牌的在飞 agent-api run**（#1362，§2.13.3）；跨账号/查无⇒`404` |
| 管理 | `GET /api/admin/mail/settings` | **邮件通道配置：读**（#449，§4.12）。**永不返回口令**：只给 `hasPassword` 布尔；无行（未配置）也回 `200` + 默认 DTO |
| 管理 | `PUT /api/admin/mail/settings` | **邮件通道配置：写**（#449，§4.12）。口令**只写**：键缺席 = 不修改、`null`/`""` = 清除；落库后缓存**立刻**失效（不等 60s TTL） |
| 管理 | `POST /api/admin/mail/test` | **用已保存的配置发一封测试信**（#449，§4.12）。未启用 ⇒ `409 mail_not_configured`；每管理员 5 次/小时 |
| 管理 | `GET /api/admin/upload/settings` | **单文件上传上限：读**（#485 片 A，§4.15）。回的是**当前生效值** + **来源**（`db`/`env`/`default`）+ 允许区间；表不存在/读失败也回 `200`（不是 500）|
| 管理 | `GET /api/admin/version` | **版本三格（「关于」面板）**（#586，§4.16；#1213 的 FDE 列表改页码式）。只读：服务端 / 平台侧引擎 / 每台 FDE（`items` + `pagination`），三段各自标来源；不新增错误码 |
| 管理 | `PUT /api/admin/upload/settings` | **单文件上传上限：写**（#485 片 A，§4.15）。`{maxFileBytes}` 必须是 `1 MiB`–`1 GiB` 的 JSON 整数，否则 `400 validation_failed` 且**不落库**；**下一次上传就生效**（无缓存 ⇒ 不需重启，也不需失效任何东西）|
| 管理 | `GET /api/admin/prompts` | **平台提示词：读**（#596 片 A，§4.19）。三块（`~/AGENTS.md` 整段覆写 / 会话标题 system / 教练判官 system）的当前值 + 生效全文 + 字节预算 + 只读清单；**表不存在 / 读失败也回 `200`**（回落内置提示词，不是 500）|
| 管理 | `PUT /api/admin/prompts/agents-md` | **平台约定整段覆写：写**（#596 片 A，§4.19）。`{text}`（`""` = 恢复内置模板）闸：注入正文 ≤ 16384 **tokens** + 同一条渲染闸；生效时机同上 |
| 管理 | `PUT /api/admin/prompts/title-prompt` | **会话标题提示词：写**（#596 片 A，§4.19）。`{text}`（`""` = 用内置默认）≤ 2000 字节；**不涉物化**（`materializeEnqueued` 恒 `0`）⇒ **下一次改名就生效** |
| 管理 | `PUT /api/admin/prompts/coach-judge-prompt` | **教练判官提示词：写**（#1162，§4.19）。`{text}`（`""` = 用内置 `JUDGE_SYSTEM_PROMPT`）≤ 4000 字节；**不涉物化**（`materializeEnqueued` 恒 `0`）⇒ **下一次判定就生效**；只开放判官的 system 文本，末行输出契约（`COACH_VERDICT`）不开放 |
| 管理 | `PUT /api/admin/prompts/engine-judge-system` | **引擎判官 `system`：写**（#1177 片 A，§4.19）。`{text}`（`""` = 跟随 erix-agent 内置 `engine_judge_prompt_system`）≤ 2000 字节；**不涉物化**（`materializeEnqueued` 恒 `0`）⇒ 以 ticket 里的 `engine_prompts` 下发进引擎（§4.19） |
| 管理 | `PUT /api/admin/prompts/engine-judge-intro` | **引擎判官 `intro`：写**（#1177 片 A，§4.19）。`{text}`（`""` = 跟随内置 `engine_judge_prompt_intro`）≤ 2000 字节；不涉物化 ⇒ `materializeEnqueued` 恒 `0` |
| 管理 | `PUT /api/admin/prompts/engine-judge-instruction` | **引擎判官 `instruction`：写**（#1177 片 A，§4.19）。`{text}`（`""` = 跟随内置 `engine_judge_prompt_instruction`）≤ 2000 字节；不涉物化 ⇒ `materializeEnqueued` 恒 `0` |
| 管理 | `PUT /api/admin/prompts/engine-judge-direction` | **引擎判官 `direction`：写**（#1177 片 A，§4.19）。`{text}`（`""` = 跟随内置 `engine_judge_prompt_direction`）≤ 2000 字节；不涉物化 ⇒ `materializeEnqueued` 恒 `0` |
| 管理 | `PUT /api/admin/prompts/engine-judge-appendix` | **引擎判官 `appendix`：写**（#1177 片 A，§4.19）。`{text}`（`""` = 跟随内置 `engine_judge_prompt_appendix`）≤ 2000 字节；不涉物化 ⇒ `materializeEnqueued` 恒 `0` |
| 管理 | `PUT /api/admin/prompts/summarizer-system` | **摘要器 `system`：写**（#1177 片 A，§4.19）。`{text}`（`""` = 跟随内置 `summarizer_prompt_system`）≤ 2000 字节；不涉物化 ⇒ `materializeEnqueued` 恒 `0` |
| 管理 | `PUT /api/admin/prompts/summarizer-prompt-guide` | **摘要器 `promptGuide`：写**（#1177 片 A，§4.19）。`{text}`（`""` = 跟随内置 `summarizer_prompt_guide`）≤ 2000 字节；不涉物化 ⇒ `materializeEnqueued` 恒 `0` |
| 管理 | `GET /api/admin/tls` | **证书现状：读**（#456，§4.13）。盘上证书元数据 + 覆盖判定 + 最近一次真机校验结果（**只读缓存，不主动连接**）+ 有无可回滚备份。无证书 ⇒ `200` + `configured:false` |
| 管理 | `PUT /api/admin/tls` | **证书上传/更新**（#456，§4.13）。校验（PEM/配对/未过期/覆盖 adminHost/confirmDomains）→ 备份上一代 → 写盘（key 0600）→ 重写 `tls.yml`（触发 reload）→ 台账 → 审计。每管理员 10 次/小时 |
| 管理 | `POST /api/admin/tls/inspect` | **解析但不落盘**（#456 M2，§4.13-3a）：`{certPem,keyPem?}` → 证书元数据 + `keyMatches` 三态 + 覆盖判定 + `warnings`。**零副作用**（不写盘/DB/审计、不动 `tlsLive`、不烧上传配额）；每管理员 120 次/小时 |
| 管理 | `POST /api/admin/tls/verify` | **真机校验**（#456，§4.13）：连默认网关的 `TRAEFIK_ADMIN_PORT` + `servername=adminHost`，比 `fingerprint256` ⇒ `live`/`mismatch`/`unreachable`。每管理员 30 次/小时 |
| 管理 | `POST /api/admin/tls/rollback` | **回滚到上一代**（#456，§4.13）。从 `certs/prev/` 还原 + 重写 `tls.yml` + 台账（`kind='rollback'`）+ 审计；无 prev ⇒ `404 tls_no_previous` |
| 会话 | `GET /api/sessions` | 会话列表（双形态分页，§1.3：带 `page` ⇒ `{items, pagination}`，不带 ⇒ 游标 `next_cursor`；`exclude_macro=1` 在服务端滤宏会话；`kind=main|subagent` 选会话种类——**子 agent 会话默认不列**） |
| 会话 | `POST /api/sessions` | 建会话——**#270102-29 M2（§8.5）**：只认 `{subject_type, subject_id, mode}`（外加 `title?`）；缺 `subject_type` ⇒ `400 validation_failed`（`details.field='subject_type'`）；带 `cwd`/`project_id` ⇒ `400 validation_failed`（`details.field='cwd'`，`details.retired=['cwd','project_id']`）——服务端不再 mkdir（见 §4.27.3） |
| 会话 | `GET /api/sessions/:id` | 会话详情（含消息历史 + `last_seq`） |
| 会话 | `PATCH /api/sessions/:id` | 改标题 |
| 会话 | `POST /api/sessions/:id/ai-title` | AI 改名（按需调一次 LLM 生成标题，§4.5a） |
| 会话 | `GET /api/sessions/:id/coach` | 读进度教练态 CoachDTO（§4.5b） |
| 会话 | `PUT /api/sessions/:id/coach` | 开/关教练、改间隔（§4.5c） |
| 会话 | `POST /api/sessions/:id/coach/check` | 立即检查（忽略时间闸，其余闸全保留；§4.5d） |
| 会话 | `DELETE /api/sessions/:id` | 归档会话 |
| 对话 | `POST /api/sessions/:id/messages` | 发消息（创建 run） |
| 对话 | `GET /api/sessions/:id/events` | **SSE 事件流**（§5） |
| 对话 | `GET /api/sessions/:id/folded/:round` | 折叠段「查看原文」（§4.4b，#189；**#375 改口径**：有 `foldedRoundRange` 就从账本重建） |
| 子 run | `GET /api/sessions/:id/delegates?runId=` | **子 run 名册**（§4.4c，delegation P2：**#270101-01 起改读 DB**——`chat_sessions`×`runs` 按 `parent_session_id`、账本读 `transcript_rounds`） |
| 子 run | `GET /api/sessions/:id/delegates/:childRunId?runId=&tail=` | **子 run 账本投影**（§4.4c，与主对话同形的只读消息流） |
| 对话 | `GET /api/sessions/:id/events/history` | run_events 展示类事件历史（§4.4a，刷新后重建卡片/面板；另含两类**响应期合成项** `partial_output` §4.4a-1 / `run_termination` §4.4a-2） |
| 对话 | `POST /api/sessions/:id/stop` | 停止当前 run |
| 对话 | `GET /api/runs/:id` | run 详情（状态 / termination / usage / error） |
| 端口 | `GET /api/projects/:id/ports` | **已退役 `410`**：端口事实的读取面是 FDE 级 `~/.erix/ports.json`（§4.7 / 规格 §8.2） |
| 端口 | `GET /api/me/ports` | **本人预览端口列表**（#246 交付②，§4.7a：只列活行、含签票要的 `id`） |
| 端口 | `GET /api/admin/fdes/:fdeName/ports` | **管理员列他人预览端口**（#246 交付②，§4.7a；读他人资源**必写审计**） |
| 端口 | `POST /api/admin/fdes/:fdeName/ports/block` | **管理员改块 = 搬迁事务**（#246 交付②，§4.7a：同事务释放旧块 + 撤 grant + 插新块 + 入队两条派生链） |
| 端口 | `GET /api/admin/preview-ports/usage` | **号池占用总览（只读）**（#256 交付①，§4.7a：哪几段被占 / 哪几段整段空闲 + `fde_names`，让改块先选空闲段；读他人资源必写审计） |
| 端口 | `PATCH /api/ports/:id` | 改可见级别（exposure）——⚠ **未交付**（无路由，实测 `404`；口径已裁决：预览不对外分享，见 principles §3 / #250）|
| 端口 | `POST /api/ports/:id/preview-ticket` | 签发一次性预览 ticket（§2.8） |
| 端口 | `POST /api/me/ports/batch-tickets` | **一键放行整组：一次请求签 N 张预览票**（#247，§4.7a：上限 = 号池块大小、越界 `404`、审计逐张、零新错误码） |
| 文件 | `POST /api/files/upload?cwd=&path=&name=[&overwrite=1]` | **入向通道：上传一个文件**（#472 片 B，§4.14：**请求体是原始字节，不是 multipart**；per-user 能力位 `file_upload_enabled` 在**收 body 之前**判 ⇒ 未授权 `403 upload_disabled`；流式落盘不读进内存；同名 `409 file_exists`，`overwrite=1` 才替换）|
| 文件 | `GET /api/file?mode=json\|stream\|download` | 单文件预览（缺省 `json` 行为不变）；`stream` 带 Range/MIME/Disposition，`download` 附件（#366 P0，§4.11） |
| 文件 | `GET /api/admin/preview-misses` | 415/413 预览未命中日聚合（#366 P1，§4.11；管理员） |
| 审批 | `GET /api/approvals` | 待审批工具调用列表——⚠ **未交付**（无路由，实测 `404`；能力已裁决不交付，见 principles §3 / #249）。别与 **#1244 业务审批队列**混淆：那是今天已存在的另两组 GET-only 端点 `GET /api/approvals/transitions`（§4.28）与 `GET /api/approvals/releases`（§4.29） |
| 审批 | `POST /api/approvals/:id` | 审批决定——⚠ **未交付**（同上；internal 面 U10/U11 保留作协议留档）。业务侧的裁决口是 `POST /api/applications/transitions/:transitionId/decide`（§4.28）与 `POST /api/releases/:id/decide`（§4.29），不在这里 |
| LLM 管理 | `GET /api/admin/llm/providers` | 供应商 + 模型列表（模型对象的两个名字见 §4.9） |
| LLM 管理 | `POST /api/admin/llm/providers` | **新建 credential**（一个供应商 = 一条 LiteLLM credential）：`{(credential_name\|name), base_url?, api_key?, description?, credential_info?, credential_values?}` ⇒ **`201`** `{provider}`，响应里 `models` **恒为 `[]`**（§4.9-1）|
| LLM 管理 | `PATCH /api/admin/llm/providers/:id` | **改 credential**：`{base_url?, api_key?, credential_info?, credential_values?}`；⚠ **带 `enabled` 就 `400`**——credential **没有启停**语义（§4.9-1）|
| LLM 管理 | `DELETE /api/admin/llm/providers/:id` | 删 credential ⇒ **`204` 无体**；它名下的模型一并消失（§4.9-1）|
| LLM 管理 | `GET /api/admin/llm/models` | **模型目录全量**（唯一真相源 = LiteLLM 的 DB，本站只转发 + 投影）⇒ `{items:[…]}`，**无服务端分页、无筛选参数**（§4.9-1）；管理台对目录做**客户端**分页（按 provider，默认每页 10 行 + 本地搜索框）|
| LLM 管理 | `POST /api/admin/llm/models/:id/block` | **停用模型**（本站唯一的启停入口）：无 body ⇒ `{model_id, enabled:false}`，转发上游 `POST /model/block`（§4.9-1）|
| LLM 管理 | `POST /api/admin/llm/models/:id/unblock` | **启用模型**：无 body ⇒ `{model_id, enabled:true}`，转发上游 `POST /model/unblock`（§4.9-1）|
| LLM 管理 | `POST /api/admin/llm/providers/:id/models` | 新增模型 |
| LLM 管理 | `GET /api/admin/llm/providers/:id/upstream-models` | **只读**：问该供应商自己的上游要它全部可用模型（OpenAI 兼容的 `GET {api_base}/models`，由服务端拿该 credential 的原始 base_url + api_key 直连）⇒ `{items:[{id, owned_by}]}`（去重 + 升序）；只支持 OpenAI 兼容上游，失败文案固定双语 + 脱敏，**api_key 不出后端**（§4.9-1）|
| LLM 管理 | `PATCH /api/admin/llm/models/:id` | **改模型：调用名 `call_name`（数据面）与显示名 `name` 是两个字段**（#296，§4.9） |
| LLM 管理 | `GET /api/admin/llm/models/:id/delete-impact` | 删除前算「会被打断的 run」——**当前无实现 ⇒ 404**（#777 A1）|
| LLM 管理 | `DELETE /api/admin/llm/models/:id` | 删模型（附虚拟 key 清理） |
| LLM 管理 | `GET/PUT /api/admin/fdes/:fde/llm/budget` | 读/设 **FDE 周期额度（USD / 周期，`budget_period` ∈ {`1d`,`1mo`}）**（#719，§4.10） |
| LLM 管理 | `GET /api/admin/fdes/:fde/llm` | **读 FDE 的 LLM 绑定** ⇒ `{config, active_run}`；无绑定也 `200` 且 `config:null`；`api_key` 只掩码（§4.10-1）|
| LLM 管理 | `PUT /api/admin/fdes/:fde/llm` | **写绑定** ⇒ `{config}`；⚠ `api_key` **不得按 FDE 提交**（给了就 `400`）；有活跃 run 需 `force=true`（§4.10-1）|
| LLM 管理 | `GET /api/admin/fdes/:fde/llm/usage?days=30` | 近 N 天用量（直读 LiteLLM 聚合端点，#719，§4.10） |
| LLM 用户面 | `GET /api/me/llm-quota` | **普通 FDE 读自己的周期额度**（人取 `session.user.fde_name`，无参数面；与 §4.10 同源投影；30s 缓存，#808，§2.14）|
| LLM 用户面 | `GET /api/me/llm-usage?days=30` | **普通 FDE 读自己的近 N 天用量**（人同上；`days` 缺省 30、需 1–90 整数；#808，§2.15）|
| 宏（用户面） | `GET /api/macro-templates` | 可订阅的宏模板：只 `audience='all'` 且 `enabled` 的，**无分页**（§4.24.1，#526）|
| 宏（用户面） | `GET /api/macro-assignments` | 我的**用户级**订阅（只 `scope='user'` 的那些；§4.24.2，#623）|
| 宏（用户面） | `PUT /api/macro-assignments` | 订阅 / 改期：`{templateId, cwd, until?}` ⇒ 幂等 upsert，`cwd` 必填**且必须解析并授权到一个已注册应用**——`app_…` 短 ID、已注册、属订阅人、未归档（§4.24.3，#623，#fix-270102-32 B2：注册表是应用唯一入口，§8.5）|
| 宏（用户面） | `DELETE /api/macro-assignments/:id` | 取消订阅：有执行账 ⇒ 只停用，无执行账 ⇒ 物理删（§4.24.4，#623）|
| 通知（用户面） | `GET /api/notifications` | 通知列表：`?unreadOnly=&limit=&cursor=` ⇒ `{items, nextCursor}`（§4.24.5，#526）|
| 通知（用户面） | `GET /api/notifications/unread-count` | 顶栏铃铛的未读数：`{count}`，谓词 `read_at IS NULL`（§4.24.6，#526）|
| 通知（用户面） | `POST /api/notifications/:id/read` | 标记已读：**天然幂等**（不读 body、无幂等台账；§4.24.7，#526）|
| 宏（会话面） | `GET /api/sessions/:id/macro-assignments` | **会话级**订阅列表（属主 = 会话属主，非属主与不存在同为 `404`；§4.24.9，#526）|
| 宏（会话面） | `PUT /api/sessions/:id/macro-assignments` | 会话内订阅 / 改期：`{templateId, until?}` ⇒ 幂等 upsert，`cwd` **恒 `null`**（§4.24.9，#526）|
| 宏（会话面） | `DELETE /api/sessions/:id/macro-assignments/:assignmentId` | 取消会话订阅：有执行账 ⇒ 只停用，无账 ⇒ 物理删（§4.24.9，#526）|
| 宏（执行账） | `GET /api/sessions/:id/macro-runs` | 会话视角的宏执行账：`?criterion=&verdict=&limit=&cursor=` ⇒ `{items, nextCursor}`（§4.24.10，#526）|
| 宏（执行账） | `GET /api/macro-runs` | **用户级跨会话**执行账（顶栏 chip，#614）：同形同参数，但出口再剥 `snapshot_id`/`worktree_path`/`verdict_raw`（§4.24.10）|
| 宏（管理台） | `GET /api/admin/macro-templates` | 模板列表（含 `audience='admin'`、含 `enabled`）+ 每条 `subscriberCount`（只数**启用**订阅）；`?includeDeleted=true` 才带软删行；**页码式分页（#1213，§1.3）**：`?includeDeleted=&page=&page_size=` ⇒ `{items, pagination: {page, page_size, total, total_pages}}`（§4.24.11，#613）|
| 宏（管理台） | `POST /api/admin/macro-templates` | 建模板：`{kind, name≤40, params, audience?, scope, enabled?}`；`kind`↔`scope` 必须配对，否则 `400`（§4.24.11）|
| 宏（管理台） | `PATCH /api/admin/macro-templates/:id` | 改模板：白名单 `{name,params,audience,enabled}`；body 里出现 `kind`/`scope` **当场 `400`**（不静默丢弃，§4.24.11）|
| 宏（管理台） | `DELETE /api/admin/macro-templates/:id` | 删模板**三分支**：零引用物理删 / 只有订阅连删订阅 / 有执行账或通知 ⇒ 只能软删（§4.24.11）|
| 宏（管理台） | `GET /api/admin/macro-runs` | 全局执行账（**页码式分页，#1213 §1.3**）：`?templateId=&status=&verdict=&userId=&from=&to=&page=&page_size=` ⇒ `{items, pagination: {page, page_size, total, total_pages}}`；行内**不含** `sessionId`/`childSessionId`（§4.24.12）|
| 宏（管理台） | `GET /api/admin/macro-runs/:id` | 单条执行账详情（与列表行同形，同一个白名单；查无 ⇒ `404`，§4.24.12）|
| 宏（管理台） | `GET /api/admin/macro-runs/summary` | 判决汇总（**跟着同一组筛选变**）：`{triggered, done, skipped, failed, byVerdict, usage}`；`byVerdict` 的分母是 `done`，不是 `triggered`（§4.24.12）|
| 应用 | `GET /api/applications` | **#1244 应用注册表列表（§4.27）**：`{items:[application]}`；未归档的本人件（含 playground）/ 公开 `idea|project` / 直属下级件，加 `?include_archived=1|true` 才带**自己的**归档件；`updated_at DESC, id` 稳定全序。只读零审计 |
| 应用 | `POST /api/applications` | **#1244 建应用（唯一创建入口，§4.27）**：`{display_name ≤200 必填, icon? ≤512, summary? ≤2000, kind?（v1 只收 `playground`）}`；写注册行 + `mkdir ~/projects/<app_…>`（**目录名就是短 ID**），不碰 git；`201` + DTO；无工位 ⇒ `400 fde_name_required`；审计 `user.application_created` |
| 应用 | `POST /api/applications/scan` | **#270102-29 扫描磁盘建书架（§8.5 一次性切换，§4.27）**：无请求体；只扫**自己工位** `~/projects/` 的**一级目录**，把未注册目录登记上架（`kind` 读 `git_light_snapshots.facts`：声明了远端 `has_remote:true` ⇒ `project`，`has_remote:false`/无快照 ⇒ `playground`，并给 `kind_reason`；早于 `has_remote` 的旧快照退回保守的 push-state 判据），目录改名为新短 ID，重指四张存量 cwd 表，并**按 §12 优先级回填被重指的无主体会话的 `subject_type/subject_id/mode`**（macro/review 会话按 origin `macro:%`/`review:%` + macro-run 关联 → `macro`，只认带 `child_session_id` 的 run，且回填排在 `macro_assignments.cwd` 重指之后；`kind='subagent'` 子会话继承父主体；其余 → `application`+`writable`）；逐目录失败隔离（`errors[].message` 不含宿主路径：只留 errno 码，细节进服务端日志）；`200 {created[], skipped[], errors[]}`（幂等：再扫一次 `created` 为空）；每个成功目录事务内审计 `user.application_created` |
| 应用 | `GET /api/applications/:id` | **#1244 详情（§4.27）**：三档可见性（owner 含归档 / 直属主管非归档 / 任何人读公开 `idea|project`）；其余一律 `404`（他人的 playground 与任何人的归档件不留探测面）；有行无目录 ⇒ `409 directory_missing` |
| 应用 | `PATCH /api/applications/:id` | **#1244 改元数据（owner，§4.27）**：白名单 `{display_name,icon,summary}`；空体/陌生字段 ⇒ `400 validation_failed`；归档 ⇒ `409 application_archived`；无变化不写不记账；审计 `user.application_updated` |
| 应用 | `POST /api/applications/:id/archive` | **#1244 软归档（owner，§4.27）**：行与文件全保留，主体解析器随后对新会话报 `409 subject_archived`；活跃 run 连带取消（响应带 `runs_cancelled`）；`409 already_archived`；审计 `user.application_archived` |
| 应用 | `POST /api/applications/:id/restore` | **#1244 恢复（owner，§4.27）**：`archived → initializing`（不冒充 `active`——那要 runner 确认 git）；`409 not_archived`；审计 `user.application_restored` |
| 应用 | `DELETE /api/applications/:id` | **#1244 硬删（仅 admin，§4.27）**：与归档相异；同事务删行+依赖记录，事后尽力清目录；`{deleted:true, directory: removed|orphaned|absent|no_seat, sessions_retained, purged:{…}}`；`chat_sessions` 保留；审计 `admin.application_hard_deleted`（severity high） |
| 应用 | `GET /api/admin/fdes/:fdeName/applications` | **#1244 按 FDE 列注册表（含归档，§4.27；admin）**：接替旧 `…/dirs` 派生视图的注册表读法（旧视图本体归 §12 迁移退役）；读反记账 `admin.fde_applications_listed`；未知 FDE ⇒ `404` |
| 应用 | `POST /api/applications/:id/transitions` | **#1244 申请 kind 跃迁（owner，§4.28）**：`{kind:'playground_to_idea'|'idea_to_project'}`；确定性检查 + 钉 commit +（idea→project）文档门禁在申请时点跑——门禁失败开 blocking issue 但**不拦申请**（`201 {transition, pinned_commit_sha, docs_gate, duplicate_check}`）；同类 pending ⇒ `409 transition_pending_exists`；无主管通道 ⇒ `409 no_supervisor_route`；审计 `user.application_transition_requested` |
| 应用 | `GET /api/applications/:id/transitions` | **#1244 跃迁历史（owner/直属主管/admin，§4.28）**：`{items:[transition]}` |
| 应用 | `POST /api/applications/transitions/:transitionId/decide` | **#1244 裁决跃迁（§4.28）**：`{decision:'approved'|'rejected', note? ≤2000, duplicate_override_reason?}`；`playground_to_idea` = 直属主管、`idea_to_project` = admin；自批 `403`；`409 transition_already_decided` / `transition_stale_kind` / `duplicate_found`（admin 可带理由代批）/ `docs_gate_failed`；批准翻 `applications.kind`；审计 `user.application_transition_decided` |
| 应用 | `GET /api/applications/:id/docs` | **#1244 应用文档列表（可见性随应用，§4.28）**：`{items:[doc]}`；六类 `overview|requirements|design|operations|decisions|links` |
| 应用 | `GET /api/applications/:id/docs/:docType` | **#1244 单篇文档（同上，§4.28）**：含 `content_md` 与 `content_sha256`（后者就是 PUT 的乐观并发基线）；未知类型 `400`；无行 `404` |
| 应用 | `PUT /api/applications/:id/docs/:docType` | **#1244 写文档（owner，§4.28）**：`{content_md ≤262144 必填, title? ≤200, source_commit? 40hex, base_sha256? 64hex}`；新建免基线，更新必须带现行 `content_sha256`（不带 `400`，不符 `409 doc_conflict`——本次内容存为**提案修订**，现行行不动）；响应 `{doc, revision_id, created}`；审计 `user.application_doc_updated` / `user.application_doc_conflict` |
| 应用 | `GET /api/applications/:id/issues` | **#1244 应用 issues（可见性随应用，§4.28）**：`?status=open|closed|all`（缺省 open，其余 `400`）；机器开的行按 `line_key` 幂等去重（门禁 `docs_gate:<doc_type>`、预检 `precheck:<reason>`）；`{items:[issue]}` |
| 应用 | `GET /api/applications/:id/port-claims` | **本应用端口 claim（切片 8，§10.1）**：全状态含终态历史，`{items:[claim]}`；owner/admin 可见，第三方 ⇒ `404 port_claim_application_not_found`（不留探测面）；只读零审计 |
| 应用 | `POST /api/applications/:id/port-claims` | **登记端口 claim（切片 8，§10.1）**：body `{port, launch_command}` ⇒ `201 {claim}`；同 FDE active ≤10 自动通过（同事务落 allocation + route/materialize 入队），第 11 个起落 `pending` 等审批；同应用重登存活端口幂等（`idempotent:true`，同 `201`）；`400 port_claim_invalid_args` / `403 port_claim_owner_mismatch`（非 owner ⇒ 403，与 `POST /api/applications/:id/releases` 的 403 `release_not_owner` 同族；读/撤面为不留探测面回 404）/ `404 port_claim_application_not_found`（应用不存在/不可见）/ `409 port_claim_reserved` / `409 port_claim_application_archived` / `409 port_claim_launch_command_drift`（同应用同存活端口换启动命令：先撤销再重新 claim）/ `409 port_claim_allocation_conflict`（`(fde, port)` 已有活 allocation 行（如预览块端口），claim 不复用——否则撤销 claim 会挖掉预览块一个端口位）；审计 `user.port_claim_created` 同事务 |
| 应用 | `POST /api/applications/:id/port-claims/:claimId/revoke` | **撤销 claim（切片 8）**：owner 只能撤自己的；admin 也可走这条 owner 路由（实现 `http.js:8825` 传 `actorIsAdmin`）；`active|pending` 均可撤，同事务释放 allocation + active preview grants；别人的 claim/路径应用不对/id 不存在 ⇒ `404 port_claim_not_found`（查无口径，不留探测面）；审计 `user.port_claim_revoked` |
| 应用 | `DELETE /api/applications/:id/port-claims/:claimId` | 与上条 `…/revoke` 同语义（动词别名，切片 8） |
| 审批 | `GET /api/approvals/transitions` | **#1244 业务审批队列·跃迁（§4.28）**：`?status=pending|decided|all`（缺省 pending）；只回当前人有权批的格子（主管看直属下级的 `playground_to_idea`，admin 看全部 `idea_to_project`）；自己的申请与归档件排除；`{items, duplicate_check:{status:'unavailable', pending_evaluation:true}}` |
| 应用 | `POST /api/applications/:id/releases` | **#1244 申请发布（owner，仅 `kind=project`，§4.29）**：`{notes? ≤2000, source_branch? 缺省 main}`；commit 在申请时点钉死为 **Git host 远端** `source_branch` 头，之后全程只认这个 sha（漂移 fail-closed `502`，绝不悄悄换）；`201 {release, precheck:{outcome, note, issue_id}}`（同调用内跑一次平台侧预检）；错误码登记见 §4.29 |
| 应用 | `GET /api/applications/:id/releases` | **#1244 发布历史（owner/直属主管/admin，§4.29）**：`{items:[release]}`；外人 `403 release_forbidden` |
| 发布 | `GET /api/releases/approved` | **#1244 最近批准发布（任何登录用户，§4.29）**：`?application_id=&limit=`（缺省 20 上限 100）；批准后的行是平台事实；`{items:[release + display_name]}` |
| 发布 | `GET /api/releases/:id` | **#1244 单条发布（可见性同列表，§4.29）**：`{release}`；未知 `404 release_not_found` |
| 发布 | `POST /api/releases/:id/precheck` | **#1244 重跑平台预检（§4.29）**：owner 限 `pending_precheck|precheck_failed`，admin 可复查 `pending_approval`；鉴权先于状态机（`403` 先于 `409`）；门禁失败答 `200 {outcome:'failed', note, issue_id}`（判定不是 HTTP 错误）；审计 `user.release_precheck_ran` |
| 发布 | `POST /api/releases/:id/decide` | **#1244 裁决发布（仅 admin，§4.29）**：`{decision:'approved'|'rejected', note?}`；自请 `403 release_self_approval_forbidden`；`403 release_not_admin`（与通用 `forbidden` 有意不同码）；批准时每应用单调发 `release_no`（拒了不耗号）；`409 release_bad_status`；审计 `admin.release_approved` / `admin.release_rejected` |
| 审批 | `GET /api/approvals/releases` | **#1244 业务审批队列·发布（admin，§4.29）**：`?status=`（缺省 `pending_approval`；必须是发布态）；`{items:[release + display_name + owner_user_id]}`；读审计 `admin.release_approvals_viewed` |
| 会话 | `GET /api/dashboard` | **#1244 平台业务看板（§4.30）**：登录即可；**只含公开 `idea|project`**（playground 与归档由 SQL 谓词单点排除）；`?kind=idea|project&owner=<uuid>&q=&sort=updated_at|name&page=&page_size=`（非法枚举/UUID ⇒ `400 validation_failed` + `details.field`）；`{summary, groups, pagination, recent_releases}`——**无排名**（§4.3 红线）；只读零审计 |
| 管理 | `GET /api/admin/events` | **#1244 平台事件收件箱（§4.31）**：机器事件（今天来自 U4 agentd 端口扫；未来看门狗共用收件箱）；`?status=open|acknowledged|resolved|dismissed&severity=critical|warning|info&source=watchdog|manager_agent|service&page=&page_size=`（非法枚举 `400`）；同 `event_key` 去重累加 `occurrence_count`；`{items, pagination}`；读审计 `admin.events_listed` |
| 管理 | `POST /api/admin/events/:id/acknowledge` | **#1244 事件处置（open → acknowledged，§4.31）**：`{note? ≤2000}`；`404 not_found`；`409 invalid_status`（并发 CAS 守卫）；审计 `admin.event_acknowledged` |
| 管理 | `POST /api/admin/events/:id/resolve` | **#1244 事件处置（open|acknowledged → resolved，§4.31）**：`note` **必填**；审计 `admin.event_resolved` |
| 管理 | `POST /api/admin/events/:id/dismiss` | **#1244 事件处置（open|acknowledged → dismissed，§4.31）**：`note` 必填；dismissed 复用终态列 `resolved_*`（DDL 只有一对终态列，§3.6）；审计 `admin.event_dismissed` |
| 管理 | `GET /api/admin/ops/health` | **#1244 运维健康总览（§4.31）**：七段键全在——`gitea` / `db` / `containers` / `agentd` / `review_queue` / `port_sweep`；探针未注入（切片 10 接线）⇒ 显式 `null`，**绝不拿 `0` 撒谎**；读审计 `admin.ops_health_viewed` |
| 管理 | `GET /api/admin/ops/fdes` | **#1244 按 FDE 资源视图（§4.31）**：`{platform_db_size_bytes, items:[…工位/应用/存储/资源/projects_ro…], pagination}`；磁盘/容器扫描器为注入件（未接线 ⇒ `null`）；读审计 `admin.fde_resources_viewed` |
| 管理 | `GET /api/admin/ops/warnings` | **#1244 运维告警总览（§4.31）**：`projects_ro`（缺挂载）/ `offboarding_exceptions` / `gitea_fail_closed` / `sweep_warnings` / `failed_prechecks` / `checklist_evaluations`（未接线 ⇒ `null`）；读审计 `admin.ops_warnings_viewed` |
| 审计 | `GET /api/admin/audit` | **审计日志只读分页**（#964 + #986 片 B + #1213，§4.25/§4.25a：**页码式分页** `?page=&page_size=&action=&actor=&target=&from=&to=&format=csv`；`action`/`target` 前缀匹配、`page` 从 1 开始（非法 ⇒ 1）、`page_size` 缺省 10 上限 100、非法回落默认；响应 `{items, pagination: {page, page_size, total, total_pages}}`；`format=csv` 不看分页参数，导出当前筛选（上限 10000、超限带 `X-Audit-Truncated: 1`、防公式注入、导出记 `admin.audit_exported`）；管理员） |
| 审计 | `GET /api/admin/audit/actions` | **审计动作 registry 只读投影**（#986 片 B，§4.25a：返回 `AUDIT_ACTIONS` 全量 `[{action,labelKey,severity,fields}]`；只读、**零审计**；管理员） |

> LLM 管理这条线**其余**端点（`GET/PUT /api/admin/fdes/:name/llm`、
> `POST /api/admin/fdes/:name/llm/heartbeat`、`GET /api/admin/llm/model-catalog`、
> `GET /api/admin/llm/usage`）此前同样不在索引里。
> ⚠ **#777 实测**：后三条在 `portal/src/` 与 `portal/frontend/src` 各 **0 命中**
> （`route()` 无对应分支 ⇒ 落 **404**）。
> 那句「行为以 `portal/src/llm.js` 为准」对这三条**不实**（`llm.js` 内也无它们的路由）。
> **真实存在**的是 `GET/PUT /api/admin/fdes/:fde/llm` 与
> `GET /api/admin/fdes/:fde/llm/usage`（后者见 `route()` 里匹配
> `/api/admin/fdes/<id>/llm/usage` 的正则分支）——**这两条不是 404，不得一起标成停用**。
> 改名这条线的契约仍见 §4.9；登记这几行是为了「端点索引与文档自洽」（§7.13）。
> 另：`POST /api/admin/llm/providers`、`PATCH|DELETE /api/admin/llm/providers/:id`、
> `GET /api/admin/llm/models` 与 `POST /api/admin/llm/models/:id/block|unblock`
> （`http.js:2014-2023`、`:2025-2040`、`:2052`、`:2082-2088`）**已实现且现已在册**：契约见 §4.9-1（#777 A2 补登记）。
> 心跳对账的口径仍见；登记这几行是为了「端点索引与文档自洽」（§7.13）。

> 所有端点（除 `/api/forward-auth` 与登录两端点外）要求有效 session cookie，否则 `401 unauthorized`。
>
> ⚠ **受限会话（#255，工单 `feat-261013-03`）**：`users.must_change_password = true`（口令由管理员代设/重置，还没经过本人之手）的会话，在改密前**只能**碰 §2.11a 的放行清单，其余本表端点一律 `403 password_change_required`（§1.2）。上表不因此改动：受限是「会话的状态」，不是端点的新属性。
>
> 容器 → portal 的内部端点（`/api/internal/*`）见 §9（经 Traefik：`https://station.<base>/api/internal/*` + 来源 ipAllowList，H-B 定稿 D-5），不属上表。

> ⚠ **`/api/admin/*` 在边缘就不可达（#450，工单 `feat-261105-01`）**：上表里所有 `管理` 端点**只能从管理台入口**
> （`https://admin.<伞域>:9443`，`ADMIN_PUBLIC_HOST` / `TRAEFIK_ADMIN_PORT`）访问。从用户入口
> （`station.<伞域>`，80/8090）打 `/api/admin/*` 得到的是**边缘返回的 `404`**（Traefik 的隔离 deny 路由，
> 优先级高于 portal 路由）——**不是 portal 的 `403 forbidden` / `404 not_found`**，也不会产生任何到 portal 的请求。
> 因此：① 看到 `403 forbidden` 说明请求已经到了 portal（即走的是管理台入口）；② 看到 `404` 且响应体是
> `Not Found`（无 JSON 错误信封）说明被边缘挡了。管理台 host 上除 `/api/admin/*`、`/api/auth/*`、`/api/me`、
> `/api/site`（§2.12）之外的 `/api/*`（如 `/api/sessions`）同样在边缘返回 `404`。矩阵与实现见
> [`../deploy/edge-routing.md`](../deploy/edge-routing.md) §2/§3。

---

## 1. 通用约定

### 1.1 错误信封

所有非 2xx 响应统一为：

```json
{
  "error": {
    "code": "validation_failed",
    "message": "name 为必填字段",
    "retryable": false,
    "details": { "field": "name" }
  }
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `code` | string | 机器可读错误码（见 §1.2 与 §6），前端分支只能用 `code`，不得匹配 `message` |
| `message` | string | 人可读描述（中文），可直接展示 |
| `retryable` | boolean | 是否可安全重试（语义见 §6） |
| `details` | object? | 附加结构（字段名、run_id 等） |

### 1.2 通用错误码

| HTTP | code | 含义 | retryable |
|---|---|---|---|
| 400 | `validation_failed` | 请求体/参数不合法 | 否 |
| 401 | `unauthorized` | 无 cookie / 会话失效 / 登录凭据错误 | 否 |
| 401 | `email_code_invalid`（#449）| **登录第二步（邮箱验证码）校验失败**：码错、码不存在、码已过期、尝试次数用尽——四者**同一个码**（不区分，防探测「这枚 pending 到底走到哪一步」）。`retryable` 为否：解法是重发（§2.3b）或重走第一步（§2.2）。`too_many_attempts` 的 `message` 会额外说明「请重新登录获取新验证码」。详见 §2.3a | 否 |
| 403 | `forbidden` | 已认证但无权访问该资源（含他人资源、越级操作） | 否 |
| 403 | `cross_origin_forbidden`（#234，工单 `feat-261013-01`）| **跨站写请求被同源防线拒**（`Sec-Fetch-Site: cross-site` / `Origin` 的 authority 与请求自身不同，**含同注册域的 `same-site`**）。**与 `forbidden` 的关键差别：这是「没资格发这个请求」而不是「没权限做这件事」**，且**未认证也可能拿到**（防线先于 cookie 校验）。`details` = `{origin, sec_fetch_site, method}`（**不含 cookie**）；响应带 #241 那套 CORS deny 头（ACAO/ACAC/Vary）。判据、豁免端点、语义变化见 §2.11 | 否 |
| 403 | `password_change_required`（#255，工单 `feat-261013-03`）| **受限会话被拦**：已认证，但 `users.must_change_password=true` 且尚未改密 ⇒ 除 §2.11a 放行清单外的 `/api/*` 全部拒。**与 `forbidden` 的关键差别：不是「这件事你没权限」而是「这枚口令还没经过你的手」**；解法只有一个（`POST /api/me/password`），所以 `details` 直接给 `{action, endpoint}`。登录（新旧两条）、登出（新旧两条）、`GET /api/me`、`/api/me/password`、`/api/forward-auth`、`/api/internal/*` 不受限（逐条理由见 §2.11a）；**未认证的 401 语义不变**（门只管已认证的人）。**不写审计**（SPA 轮询会把它刷成噪声，理由见 §2.11a）| 否 |
| 404 | `not_found` | 资源不存在（**他人资源也返回 404**，不泄露存在性） | 否 |
| 404 | `port_claim_not_found`（#1244 切片 8，§10.1/§4.7a）| **端口 claim 行查无**（切片 8 复审 S1 补登记：此前该码在 5 个抛点抛了，但从未登记进本表）。抛点：`loadClaimForUpdate`（行不存在 / 锁窗口内被删，`port-claims.js:343,351`）与 `revokeClaimChecked` 的三处「查无」回答（行不存在 / claim 不属于路径里的应用 / 属他人且调用者非 admin，`port-claims.js:702,706,709`）。**回 `404` 而不是 `403` 是刻意的**：别人的 claim（以及别人应用下的 claim）一律按「查无」回答，不留探测面，与 claim 读面 `404 port_claim_application_not_found` 同口径 | 否 |
| 409 | `name_conflict` / `run_in_progress` / `queue_full`（#370，§4.3a 待发送队列满）/ `no_active_run` / `active_runs` / `already_decided` / `approval_expired` / `idempotency_key_reuse` | 状态冲突，各端点分别列出。**`port_quota_exceeded` 已删除**（#240：预览域名一次性预分配 ⇒ 没有「配额超限」这回事，规格 §8.2；不新造替代码）。**#246 新增 `preview_port_block_taken`**（开户/补建预览段时全局唯一索引 `port_allocations_live_global_port_key` 报 `23505` ⇒ 候选块被并发占用，**可重试**，与上面「状态冲突不重试」的口径不同，见规格 §8.2。**#246 交付② 同一码也用在新端点 `POST /api/admin/fdes/:fdeName/ports/block`**：管理员显式指定的块被外来活行占住、或搬迁中途插入数 ≠ 10（并发抢号 ⇒ 整笔回滚）——**那里 `retryable` 是 `false`**（盲试同一段必败，要先换一个起点），口径见 §4.7a） | 是（仅此码；**例外**：§4.7a 的改块 409 为 `false`） |
| 409 | `model_name_conflict`（#296，工单 `feat-261015-03`）| **管理员改「调用名」时撞了另一个模型正在用的数据面名字**：`PATCH /api/admin/llm/models/:id` 带 `call_name`，而网关目录里**别的** deployment 的顶层 `model_name` 已经是它。`details` = `{field: 'call_name', call_name, conflicting_model_id}`。**为什么门户要拦**：真机实测 LiteLLM **不拦重名**（两条 deployment 都 200 建成），而 `GET /v1/models` 只列一个、按名字路由时请求在两个 deployment 之间**轮询** ⇒ 同名 = 静默的二义性，比报错更难查（§4.9）。同码也用于**调用名没变、但顺手把上游模型 `litellm_params.model` 改成另一个模型正在用的调用名**（网关路由表按顶层名选 deployment，那个新值落进去就是同一件事）。与 `name_conflict` 的差别：那是会话/仓库标题冲突，本码是**数据面路由名**冲突 | 否（换个名字才行）|
| 400 | `preview_hostname_invalid`（#246 交付① 引入、交付② 沿用）：FDE 名拼不出合法的预览域名（首标签超 DNS 上限 63 ⇒ **预算 55**，`details.field='fde_name'`）。落点：开户（`admin.js createUser`）与预分配前复检（`portalloc.js`）、以及**交付② 的管理员改块**（§4.7a）——**不降级为 warn**，否则到 INSERT 才被 0017 的 CHECK 以裸 23514 炸掉（#202 的病根） | 否 |
| 400 | `validation_failed` 之外，开户链路还可能返回 `preview_port_block_invalid`（管理员显式指定的块起点未对齐/越界/装不下 N 个端口，`field='preview_block_start'`）。号池用尽时返回 `preview_port_pool_exhausted`（500 类，带 `used`/`total` 计数）——800 段号池，实测极难触发。**交付② 的改块端点不透 `preview_port_block_invalid`**：同一种非法在浏览器侧一律是 `validation_failed`（`details.field='block_start'`，§4.7a） | 否 |
| 409 | `port_block_has_active_claims`（#1244 切片 8 复审 B-1，§4.7a）| **管理员改预览端口块被拒：该 FDE 还拿着存活端口 claim**（`status` 属于 `{active,pending}`）。为什么必须拒而不是顺手处理：`moveFdePreviewBlock` 释放旧行的写法是 `UPDATE port_allocations SET state='released' WHERE fde_id = $1 AND state <> 'released'`——**按 fde 整批扫**，而 claim 建的 allocation 行与预览块行元组逐字相同（`scope='fde' / role='spare' / exposure='private'`）⇒ portalloc 分不出二者；不拦就会出现「claim 仍 `status='active'`，但它的 `port_allocation_id` 指向已释放行」（§10.1 跨表一致性破坏），并且该应用的 Traefik 路由凭空消失（期望态只从活行重生成）。唯一出路是先 revoke 这些 claim ⇒ `retryable:false`。claim 侧的镜像问题是 `409 port_claim_allocation_conflict`（claim 不得复用预览块端口）——**两个码互为镜像，且都不把对方当出路**（复审 B-1 删掉了旧文案里「先移动预览块腾位」的建议：拿着 claim 的 FDE 必撞本码）| 否（先 revoke 这些 claim）|
| 409 | `idempotency_conflict` | 同一 `Idempotency-Key` 的并发请求未收敛（先到先得）——该 key 的首次执行仍在进行中（`in_progress` 占位 < 5 分钟），或本请求的占位已被其它 owner 接管（`claim_token` fencing 失配，§1.4）；稍后重试即可拿到首次结果 | 是 |
| 409 | `mail_not_configured`（#449，管理台切片）| **测试发信时邮件通道未启用**（`mail_settings` 无行 / `transport='disabled'` / `MAIL_TRANSPORT=disabled` 急停 / 配置只配了一半 ⇒ 读取侧一律 `enabled:false`）。`retryable: false`：重试一万次也发不出去，`message` 直接给出路「先去管理台配 SMTP」。落点只有 `POST /api/admin/mail/test`（§4.12）——登录路径同一种状态**不是错误**（它按「没有第二因素」正常退回纯口令，§2.2 第③分支）| 否 |
| 409 | `llm_model_not_found`（#261014 切片 B2，工单 `fix-261014-05b2`）| **发消息预检 fail-fast**：`POST /api/sessions/:id/messages` 在建 run 之前发现「会话属主 active LiteLLM binding 里某个**已配置槽位**的 `model_info.id` 在网关 `/model/info` 里查不到」（模型被删除/重建 ⇒ **id 变**）。**与 `llm_not_configured` 的关键差别：后者是「压根没配」，本码是「配过，但那个模型已经不存在了」**。`details` = `{slot, model_id}`（`slot` 取值 `main` / `embedding` / `vision`）。**选 409 而不是 424**：请求本身合法且已认证，失败原因是「绑定配置与网关目录的状态互相矛盾」，与同端点既有的 `409 llm_not_configured` / `409 run_in_progress` 同族（424 Failed Dependency 语义是「依赖的前置请求失败」，这里没有任何前置请求，且 §4.3 全表无 424 先例）。**只在「建 run 的唯一出口」这条路上拦**（issue #905：两道预检已从 http 层收口进 `sessions.postMessage` ⇒ 人发消息 / 宏任务 run / 只读审查 run 一并覆盖；宏侧拿不到网关单例 ⇒ 只过第一道硬拦，第二道与 fail-open 同取向）：心跳路径同判据仍只 `warn`（§9.5，`reason: 'unknown_model_id'`）；**网关不可达一律放行**（fail-open，不让网关抖动演成用户发不出消息）| 是（管理员改配后原样重试可成功；本预检零副作用、不写幂等台账，同 `Idempotency-Key` 重试会重新占位，§1.4。**盲目立即重试仍是同一码**——解法只有一个：改配） |
| 400 | `tls_cert_invalid`（#456，§4.13）| **上传的证书 PEM 解析不出来**（`new X509Certificate()` 抛；空串/非 PEM/被截断都算）。`retryable:false`：同一份字节重试一万次也一样。`details` 不带任何 PEM 片段 | 否 |
| 400 | `tls_key_invalid`（#456，§4.13）| **上传的私钥 PEM 解析不出来**（`createPrivateKey()` 抛）。与 `tls_key_mismatch` 的区别：这是「这根本不是一把钥匙」，那是「是钥匙但不是这张证书的」| 否 |
| 400 | `tls_key_mismatch`（#456，§4.13）| **私钥与证书不配对**（两边导出的 SPKI DER 不一致）。装错私钥的后果是管理台入口握手直接失败（Traefik `Error while creating certificate store`），所以必须在写盘前拒 | 否 |
| 400 | `tls_cert_order_invalid`（#462，§4.13）| **证书顺序反了**：给了私钥、配对成功的那张（叶子）**不是第一个 `BEGIN CERTIFICATE` 段**。`details = {firstSubjectCN, leafSubjectCN}`。为什么是 400 而不是警告：这种形态 Traefik **直接拒加载这张证书**（`Unable to parse certificate … tls: private key does not match public key`），整条 `tls.certificates` 项失效、退回内置自签 ⇒ 管理台变成浏览器硬告警（2026-11-05 真机实测）。**注意**：本码必须排在 `tls_key_mismatch` **之前**报，否则用户的私钥是对的却被报成「不配对」 | 否 |
| 400 | `tls_cert_chain_broken`（#462，§4.13）| **链在段间接不上**：`checkIssued` 在某一对上是 false（典型：拼进来的中间证书不是签发这张叶子的那张）。`details = {index, subjectCN, issuerCN, nextSubjectCN}`，`index` 是**段号（从 1 起，与文案同数）**。与「只有叶子」的分界：后者是「我知道我只有叶子」（可接受的自担风险，`200` + `chain_looks_leaf_only`），前者是「我以为我给了链，其实接不上」——发出去客户端一定链校验失败，而用户没有任何别的信号 | 否 |
| 400 | `tls_cert_expired`（#456，§4.13）| **证书已过期**（`notAfter <= now`）。`retryable` 也是 `false`：重试还是同一张过期证书，出路只有换一张 | 否 |
| 400 | `tls_cert_domain_mismatch`（#456，§4.13）| **证书覆盖不到管理台域名**（`details = {adminHost, missing:[…], certDomains:[…]}`），或 `confirmDomains` 里有证书覆盖不到的名字（此时 `details.field='confirmDomains'`，`missing` 只列超出的那些）。**无 override**：不覆盖 `admin.<伞域>` 的证书装上去 = 刷新后进不了管理台，只能登服务器救 | 否 |
| 404 | `tls_no_previous`（#456，§4.13）| **没有可回滚的上一代证书**（`<dynamic>/certs/prev/` 不存在或不完整——首次上传后立刻点回滚就是这一格）。`retryable:false` | 否 |
| 413 | `payload_too_large` | 请求体超过大小上限（`Content-Length` 或实际流式字节超限） | 否 |
| 403 | `upload_disabled`（#472 片 B，§4.14）| **这个账号没有「往自己磁盘上传文件」的能力**：`users.file_upload_enabled` 不是 `true`（片 A 的 per-user 开关，管理台 Edit → Security 里开）。**与 `forbidden` 的关键差别：判定发生在读请求体之前**——上传端点的 body 是几十 MiB 的字节流，先收完 body 再拒 ⇒ 未授权的人能把 portal 的内存与带宽当成压力测试工具，所以这里「无权」连带「不必听完你说什么」。`details = {action: 'enable_in_admin_console'}`（解法只有一个：让管理员开启，重试本请求不变）。**判据是 `=== true`**：缺键 = 不知道 = 不授权（前端 `v-if` 同口径，见 §4.14）| 否 |
| 409 | `file_exists`（#472 片 B，§4.14）| **上传的目标文件已存在**且本次没带 `overwrite=1`。`details = {path}`（相对牢笼根的路径，与 `GET /api/files/tree` 同口径）。**三个落点同一个码**：进 body 前的快速检查（`lstat`）、提交点 `link` 失败的竞态判据、以及 `overwrite=1` 时目标在传输期间**变成了目录**（`rename` 抛 `EISDIR`/`ENOTEMPTY`，`details.reason='target_is_dir'`——不映射就会变成 500，把「目标被占」报成服务端故障）——调用方不必区分，前端拿到它就是「问用户要不要覆盖」的时机（第三种的答案是「换名」）。⚠ 快速检查**不是** no-clobber 的依据（两步之间目标可被别人创建），真正的依据是提交点，见 §4.14 的 `link` 说明 | 否（要么覆盖要么换名）|
| 400 | `upload_interrupted`（#472 片 B，§4.14）| **上传在传输完成前中断**（客户端 `destroy()`、网络断、页面被切走 ⇒ 请求流 `aborted`/`error`/提前 `close`）。`retryable: **是**`（本表里少数几个「重试就行」的 400：内容从头重传即可，且服务端已把半截 temp 删掉，不会留下半个文件）。`details = {bytes}`（已落盘的字节数，只用于排查，不代表任何已提交的内容）| 是 |
| 429 | `rate_limited` | 限流（登录爆破、LLM 配额，见 §6.1） | 是（遵循 `Retry-After`） |
| 503 | `container_unreachable` | ⚠️ 仅 push 下发模式（待决策者确认）FDE 容器不可达（见 §6.3）；拉模型（终态）不返回此码 | 是 |
| 503 | `email_send_failed`（#449）| **验证码邮件没发出去**（SMTP 超时/拒绝/未配置口令解不开等，`details` 不带正文）。`retryable: true`：**`pending_token` 不作废**，用户点「重发」（§2.3b）即可，不必重输口令。**管理台测试发信（§4.12）用同一个码但回 `502`**：那是管理员手点的一次探活请求，没有「待决登录」可保留，`details` 只有 `{reason}` 摘要 | 是 |
| 400 | `ambiguous_credential`（#736，§2.13）| 同一请求 **cookie 与 `Authorization: Bearer` 同时出现**（不猜客户端想用哪个）。`retryable: false`：去掉其中一个再发 | 否 |
| 400 | `scopes_unsupported`（#736，§2.13）| 签发时给了**非空 `scopes`**（本期 scopes 只支持空数组，不留死列）；传 `[]` 或不传都合法 | 否 |
| 400 | `logout_not_applicable_for_tokens`（#736，§2.13）| `POST /api/auth/logout` 带了 Bearer：令牌**只能被吊销，不能登出**；`message` 指到吊销端点 | 否 |
| 401 | `unsupported_scheme`（#736，§2.13）| `Authorization` 头的 scheme **不是 `Bearer`**（只认 Bearer 一种）。与 `unauthorized`（无凭证/令牌未知）区分 | 否 |
| 403 | `insufficient_role`（#736，§2.13）| **已认证但角色不够**（API 令牌只有 admin 能签，代 FDE）。与 `forbidden` 区分：本码专指角色等级不够 | 否 |
| 409 | `token_name_taken`（#736，§2.13）| 同账号内令牌**重名**（`UNIQUE (user_id, name)`）；**吊销不删行**所以同名也不释放。`details` 不含 hash/明文 | 否 |
| 500 | `internal` | 未分类服务端错误 | 否 |

> 资源归属一律以「当前登录用户」过滤：**越权访问与他人资源一律表现为 404**（`not_found`），只有「本人资源上的越级操作」（如普通 FDE 开 `public` 端口）才返回 403。

### 1.3 分页

分页有**两套**约定，按场景二选一：**后台表格类列表用页码式**（见下），**无界流 / 文件树 / 事件历史继续 cursor 式**。

#### cursor 式（流、文件树、事件历史）

无界列表端点统一 cursor 分页：

- 请求：`?cursor=<opaque>&limit=<1..100，默认 20>`
- 响应：`{ "items": [...], "next_cursor": "<opaque|null>" }`（`next_cursor` 为 `null` 表示到底）

集合没有固定上界、客户端按流消费时用这一套：`GET /api/files/tree`（`after/limit`）、管理台工位文件树、
事件历史（`before/limit`），以及用户面的宏列表（`GET /api/macro-templates`、会话级与用户级 macro runs、通知）。
**`GET /api/sessions` 是双形态**：不带 `page` 时正是这里的游标形状 `{ "items": [...], "next_cursor": ... }`，
带 `page` 时走下面「页码式」那套。

#### 页码式（后台表格类列表）

请求（GET query 参数，与筛选参数并列）：

```
?page=1&page_size=10&q=ali
```

- `page`：从 **1** 开始；缺省 1；非法（非数字 / <1）⇒ 回落 1。
- `page_size`：缺省 **10**，上限 **100**；非法（非数字 / <1）⇒ 回落 10；超上限 ⇒ 夹到 100。
- 响应回显**服务端实际生效**的 `page` / `page_size`（被夹过时能看出来）。

响应（通用分页 DTO；`items` 形状不动，分页元数据统一挂 `pagination`）：

```json
{
  "items": [ ... ],
  "pagination": { "page": 1, "page_size": 10, "total": 137, "total_pages": 14 }
}
```

- `total`：与主查询**同 WHERE** 的 `COUNT(*)`。
- `total_pages = ceil(total / page_size)`（`total = 0` 时为 0）。
- 越界 `page`（> `total_pages`）⇒ 返回空 `items` + 真实 `pagination`（不 404、不报错）。
- 排序必须稳定全序（用户表：`created_at ASC, login ASC, id ASC`），`OFFSET = (page - 1) * page_size`。
- 后端复用同一个分页辅助（`paginationOf({ page, pageSize, total })`）；前端复用同一个 `PaginationMeta` 类型
  与通用组件 `Pagination.vue`。

**`GET /api/sessions` 两种都支持、按是否带 `page` 切换**（issue #1240）：

- **带 `page`** ⇒ 页码式，响应 `{ "items": [...], "pagination": { page, page_size, total, total_pages } }`；上面几条口径逐条适用
  （`page` 从 1 起、非法⇒1；`page_size` 缺省 10、上限 100；越界页⇒空 `items` + 真实元数据；`total` 是与主查询**同 WHERE** 的
  `COUNT(*)`；排序是服务端既有稳定全序 `updated_at DESC, id DESC`）。
- **不带 `page`** ⇒ 游标形状 `{ "items": [...], "next_cursor": ... }`，逐字节不变。
- **参数混带**：带 `page` 时以 `page` 为准 —— `cursor` 与 `limit` 被忽略（按页码式响应；两种形状不会在同一次响应里组合）。
- `exclude_macro=1` 在**服务端**滤掉宏会话（`origin LIKE 'macro:%'`）；`total` 背后的 `COUNT(*)` 同步滤，故 `total` 与该页一致。
- `kind=main|subagent`（§4.1/§4.4c，issue #1288）选列表返回哪一类会话。**未传 ⇒ `kind = 'main'`**：`delegate` 生出的子 agent 会话
  默认不进侧栏——列表是「人机对话」的索引，而子会话是一次工具调用的产物。非法值 ⇒ `400 validation_failed`
  （`details.field='kind'`），**不是**「静默丢掉过滤」：拼错却拿到未过滤的清单，会让调用方以为自己真的请求到了。用等值
  （`kind = 'main'` 而非 `kind <> 'subagent'`）是刻意的：将来加第三种 kind 时，默认面不得静默把它收进来。两种分页形状
  逐字同口径，`total` 背后的 `COUNT(*)` 也用同一谓词。
- 列表与 `GET /api/sessions/:id` 的会话对象带 `kind`、`parent_session_id`、`parent_run_id`（缺列 ⇒ `null`，DTO 从不编造值）。
  该参数缺省不带 ⇒ 不过滤——这正是管理台仍能看到宏会话、而用户面列表把宏会话滤掉的机制。

哪些端点用哪套：`GET /api/admin/users`、`GET /api/admin/audit`、`GET /api/admin/macro-runs`、
`GET /api/admin/macro-templates`、`GET /api/admin/fdes/:fdeName/sessions`、`GET /api/admin/market/items`、
`GET /api/market/items`、`GET /api/admin/version` 的 FDE 列表、`GET /api/admin/git-hosts`、
`GET /api/dirs`（#270102-29 M2 已退役，下述形状为历史）、`GET /api/admin/fdes/:fdeName/dirs`、`GET /api/sessions/:id/delegates`（子 run 名册，§4.4c）目前都是页码式；**`GET /api/sessions` 是双形态**——带 `page` 时页码式（回 `pagination`）、不带 `page` 时游标式（`next_cursor`，见上）；其余列表
（用户面 `/api/macro-templates`、文件树、事件历史，以及 `GET /api/admin/fdes` /
`GET /api/admin/git-hosts/options` 这类全量下拉读面）仍是 cursor 式或保持全量。
`GET /api/admin/preview-ports/usage` 的 `free_blocks` 空闲段列表是一份「有界但很长」的流：保留 `?limit=`，
并用 `after` / `next_after` 游标续取（与 `GET /api/files/tree` 同形），见 §4.7a。

### 1.4 写操作幂等

`POST` 端点接受可选 `Idempotency-Key` 请求头；同 key 重复提交返回首次结果（尤其 `POST .../messages`，防断网重发产生两条用户消息）。

**当前生效范围**：`POST /api/sessions/:id/messages` 与 agent API 的 `POST /api/agent/sessions`、`POST /api/agent/sessions/:id/messages` 实现幂等（它们是 `idempotency_keys` 台账的写入方；agent API 这两个端点强制要求该头——§2.18）；其余 `POST` 端点收到 `Idempotency-Key` 时**忽略**该头（无幂等语义、不落台账）——后续端点复用时沿用本节语义（尤其「先占位后执行」与 409 码）。

**实现口径**（本轮实现，P1）：

- **台账落库**：`idempotency_keys`（`PRIMARY KEY (user_id, endpoint, key)`；由增量迁移 `deploy/migrations/0001-idempotency-keys.sql` 提供，baseline `schema.sql` 自 P1 冻结、不含本表）。`endpoint` 为**具体端点含路径参数**（如 `POST /api/sessions/<id>/messages`）——同 key 跨 session 不串号；`request_hash` = 规范化请求体（`content` + `attachments` 的 `{kind,path,name}` 子集）的 `sha256`；`claim_token` = 占位持有者标识（`crypto.randomUUID()`，占位/抢回时写入，`done` 行保留最后一次的值）。
- **先占位后执行 + 记账并入业务事务**（`state` 列）：① `state='done'` 且未过期（TTL 24h）→ 直接回放；② 否则先 `INSERT ... state='in_progress'` **占位**（并发同 key 只有一个请求能占到，故副作用**至多执行一次**）；③ 占到占位 → 执行 `fn(record)`：fn **在自己的业务事务内**调 `record(client, statusCode, response)` 把台账行转 `done`（**同 client 同事务**）——业务写入（user 消息 + run + 队列）与记账**同一次 COMMIT**，故**同 key 至多一次副作用（记账与业务写入同事务）**；执行抛错 → **删除占位行**后原样报错（释放 key，客户端可原样重试，不把瞬时错误钉成永久结果）。
- **owner fencing（`claim_token`）**：`record` / 补记 / 释占位一律带 `AND claim_token = $` 条件。占位持有者崩溃超 5 分钟被后续请求抢回时会**改写 token**，故迟到的旧持有者的记账/释放全部 0 行——旧持有者 `record` 命中 0 行即抛 `409 idempotency_conflict`（`retryable: true`），其业务事务随之回滚，**不会提交第二次副作用**。
- **不绝对化的残余窗口**：若 `fn` **未**调用 `record`（未接入同事务记账的调用方），退回「业务提交后由幂等层补记」的旧路径，该路径仍存在「业务已提交、记账未提交」的极窄崩溃窗口（补记命中 0 行时告警但不报错）。**当前已接入 `record` 的调用方：`POST /api/sessions/<id>/messages` 以及 agent API 的 `POST /api/agent/sessions`、`POST /api/agent/sessions/:id/messages`**（三者都在各自业务事务内把台账行转 `done`）——后续端点接入幂等时必须一并接入 `record`，否则退回有窗口的路径。
- **TTL 24h**：只有 `created_at > now() - interval '24 hours'` 的完成行参与命中；过期行语义上等同不存在（重发时由占位语句的条件 upsert 原子覆盖），物理清理由 portal reaper 低频（≈1h）`DELETE`（`idempotency.js` `purgeExpired`）。
- **命中回放**：`request_hash` 一致 → 按首次 `status_code`（`POST .../messages` = `202`）与首次响应体**原样返回**，且**不重复副作用**（不重复唤醒 runner、不产生第二条 user 消息/第二个 run）。
- **同 key 不同载荷**：`request_hash` 不一致 → `409 idempotency_key_reuse`（不执行首次副作用的第二遍）。
- **并发同 key**：先到先得——占位期间的后续请求 → `409 idempotency_conflict`（`retryable: true`，**不执行** fn）；首执行完成后的重发 → 正常回放。占位持有者崩溃（`in_progress` ≥ 5 分钟）→ 视同可覆盖：后续请求抢回后执行（否则一次崩溃会把该 key 永久钉死）。
- **请求体校验前置**：非法请求体先返回 `400 validation_failed`，**不占用**占位行（否则一次笔误会让同 key 的合法重试撞 409 reuse）。
- **非法 key**：非字符串 / 长度 > 128 / 含控制字符（**含仅出现在两侧**的 CR/LF 等，trim 前判定）→ `400 validation_failed`；无该头或纯空白 = 无幂等语义（直通）。

### 1.5 请求体与 `Content-Type`（issue #236 第 2 条）

所有**读 JSON 体**的写方法端点（`POST` / `PUT` / `DELETE`，实现里统一走 `requireJson` + `readJsonBody`）遵守同一张表：

| 请求 | `Content-Type` | 结果 |
|---|---|---|
| 无 body（`Content-Length: 0`，或既无 CL 也无 `Transfer-Encoding`） | **未带** | **放行**（体按 `{}` 处理） |
| 无 body | `application/json`（可带 `; charset=…`） | 放行 |
| 无 body | 其它类型（`text/plain` 等，含显式空串） | `400 validation_failed`（「`Content-Type` 必须为 `application/json`」） |
| **有** body | `application/json`（可带参数） | 放行 |
| **有** body | 未带 / 其它类型 | `400 validation_failed`（同上） |
| 有 body（`Transfer-Encoding: chunked`） | 未带 | `400 validation_failed`（体在读完前不可知 ⇒ fail-closed） |

- **为什么放宽第一行**：`curl -X POST .../stop` 这类**空 body 的 POST** 不带 `Content-Type`，此前一律 `400`（前端总发 `body:'{}'`，所以 UI 无感；手工客户端/脚本按 REST 常识发空 body 就踩）。口径与直觉一致：**只校验「有 body 时必须是 json」**（issue #236 决策者倾向的 ①）。
- **不放宽的两格**：「显式声明了非 json」与「带体但没声明」仍 `400`——前者是调用方有意声明的类型，后者可能是表单提交，都不是本次要放行的形状。
- **`GET` / `HEAD` 与 SSE 不经过本闸**；`/api/internal/*`（容器 → portal）与 `/api/forward-auth` 也是同一套判据（它们**总是**带 json 体，行为不变）。
- ⚠ 本闸是**纯请求体形状**校验，与 §2.11 的跨站写防线（`cross_origin_forbidden`）是**两件独立的事**，后者在鉴权与 handler 之前执行，不受本节影响。

---

## 2. 认证

### 2.1 登录方式（P1）

**P1 用本地账号**：口令哈希 + TOTP 第二因素（规格 §7.1 本地通道的同一套机制；P1 骨架暂用 Node 内置 `crypto.scrypt`，目标 argon2id 按 §2.9.4 平滑迁移；env §4 ⚠️ 待决策者确认：OIDC provider 事实缺失，OIDC 接入延后到 P2，届时按规格 §7.1 走 JIT provisioning；**角色仍由平台本地指派**，不从 claim 同步（裁决 `2026-11-30`））。

- **登录认证方式怎么选（issue #1214）**：每个本地账号有三种**可独立勾选**的方式——口令（`users.password_login_enabled`，迁移 `0063`，默认 `true`）、邮箱验证码（`users.mail_otp_enabled`，迁移 `0028`，默认 `false`，需有邮箱）、TOTP（`users.totp_login_enabled`，迁移 `0030`，默认 `true`，需已绑密钥）。**合取**：勾选的每一项都必须通过（§2.2）。把口令关掉（`password_login_enabled=false`）即**免口令登录**——仅用户面、且仅在另两项至少一项勾着并当下可用时。 #449 的「TOTP **或** 邮箱码二选一」（`status='second_factor_choice'`）已退场。**TOTP 仍是 opt-in**：从未绑过密钥的账号 `totp_login_enabled` 是开的但不可用，因此不算数。规格 §7.1「强制 TOTP」仍是**设计目标**；CLI 建档（§2.9.1/§2.9.2）与 `reset-totp` 照旧发种子，所以 CLI 建的账号仍是两步。
- 第一个 admin 由部署 bootstrap 在本地建（规格 §7.1）；**TOTP 种子由 bootstrap 流程生成下发，不走公开 API**（P1 契约不含注册端点；忘记口令的自助重设自 #1034 起有 §2.3c，但**注册仍不开放**）。
- OIDC 接入后登录入口变化（跳转 SSO），但 **cookie、session 语义、本文其余端点全部不变**——前端无需感知。

### 2.2 `POST /api/auth/login`

第一步（issue #1214）：先校验当下能校验的东西（账号要求口令时就是口令），再决定**这个账号这次登录必须过哪几种登录认证方式**。成功响应两种：`authenticated`（要求的因素已经全过 ⇒ 直接建会话并发 cookie）或 `pending`（还有因素没过 ⇒ 进 §2.3 / §2.3a）。

#### 登录认证方式（issue #1214：三个独立开关，合取）

三种**可独立勾选**的登录认证方式，`users` 上各一列布尔：

| 方式（`factors` 取值） | 列 | 迁移 | 默认 | 「当下可用」= 这次才算数 |
|---|---|---|---|---|
| 口令 | `users.password_login_enabled` | `0063` | `true` | 开关是开的 |
| 邮箱验证码 | `users.mail_otp_enabled` | `0028` | `false` | 开关是开的 **且** `users.email` 非空 |
| TOTP | `users.totp_login_enabled` | `0030` | `true` | 已绑密钥（`users.totp_secret IS NOT NULL`，即 DTO 的 `totp_enabled`）**且** 开关是开的 |

**合取**：勾选的每一项都必须通过。不再有「TOTP **或** 邮箱码任选一条」——#449 的 `status='second_factor_choice'`、它的 `methods` / `email_sent` / `email_unavailable` 字段，以及审计取值 `email_code_alt` **全部退场**。

要求的因素集由一个纯函数 `login-email-code.js#requiredFactors` 算出 ⇒ `{factors, passwordless}`；`factors` 按**固定顺序** `['password', 'email_code', 'totp']` 取出（固定顺序是为了同一个账号在单测和审计里永远看到同一份 JSON）。

- `password_login_enabled = false` ⇒ **免口令登录**：完全不问口令。前提：另两项至少勾一项**且当下可用**（已绑 TOTP，或有邮箱）；否则有效因素集为空（见下面的错误表）。

| 勾选（且可用） | `required` | 第一步 | 第二步 |
|---|---|---|---|
| 只有口令 | `["password"]` | `200 status='authenticated'`（直通，**此时已登录**） | — |
| 口令 + TOTP | `["password","totp"]` | `200 status='pending'`，`verified:["password"]` | §2.3 |
| 口令 + 邮箱码 | `["password","email_code"]` | `200 status='pending'`，`verified:["password"]` | §2.3a |
| 三项全勾 | `["password","email_code","totp"]` | `200 status='pending'`，`verified:["password"]` | 两项都要过，顺序任意 |
| 免口令 + TOTP | `["totp"]` | `200 status='pending'`，`verified:[]` | §2.3 |
| 免口令 + 邮箱码 | `["email_code"]` | `200 status='pending'`，`verified:[]` | §2.3a |
| 免口令 + 两项 | `["email_code","totp"]` | `200 status='pending'`，`verified:[]` | 两项都要过，顺序任意 |

- 两个「允许」开关都是**按用户**的；全局 `mail_settings.transport` 只是 SMTP 连接配置，**不是功能门**——它只决定**信到底发不发得出去**：`required` 含 `email_code` 而当下邮件通道不可用 ⇒ 第一步回 `503 email_channel_unavailable`，**绝不降级**（悄悄丢掉一个要求的因素，会让用户以为第二因素已经过了）。
- **存量账号不迁移**：`password_login_enabled` 默认 `true`，所以「纯口令」的老账号行为一字不变。⚠ 同时勾了 `totp_login_enabled` 与 `mail_otp_enabled` 且有邮箱的存量账号，从「二选一」变成「**两项都要过**」——管理台那一页现在写着这句话。
- **懒发信**：第一步**一封邮件都不发**（第一封信由客户端调 §2.3b 发出）；pending 响应带 `email_deferred: true` 表示「邮箱这条路可用，码还没发」。

请求：

```json
{ "login": "alice", "password": "••••••••" }
```

`password` **可以缺省，也可以是空串** = 免口令路径（`password_login_enabled=false`）；两者是同一件事，没有第三种写法。

#### 免口令路径（issue #1214）

`password` 缺省 / 空串时走免口令路径。下列条件**全部**成立才放行；任一不成立一律回**同一个** `401 invalid_credentials`（与口令错同形）——不区分原因，也不给账号枚举留信号：

| 条件 | 说明 |
|---|---|
| 请求来自**用户面 host** | `requestHostname(req) === baseUrlHostname(config.portalPublicBaseUrl)`。没配 `portalPublicBaseUrl` / 管理台 host / 任何未知 host ⇒ `401 invalid_credentials`。**管理台入口永不出现免口令路径** |
| 账号存在且为 active | — |
| `password_login_enabled = false` | 开关确实关了 |
| `must_change_password ≠ true` | 欠一次改密的账号**不能**免口令放行（403 只有持会话才碰得到；一个从未设过自己口令的账号不该在这里拿到会话） |
| 有效因素集非空 | TOTP / 邮箱码至少勾一项**且当下可用** |

另外：失败与口令路径**同形**，并做一次 **dummy KDF** 拉平时序；与口令路径**共用** `loginLimiter` 的键 `login:${ip}:${login.toLowerCase()}`。

响应 `200`（**还有因素没过**：此时未登录，**不发 cookie**）：

```json
{
  "status": "pending",
  "pending_token": "pt_9f2c...",
  "expires_in": 600,
  "required": ["password", "email_code"],
  "verified": ["password"],
  "email_hint": "a***@e***.com",
  "email_code_ttl_seconds": 600,
  "email_deferred": true
}
```

| 字段 | 说明 |
|---|---|
| `pending_token` | 一次性、短命的 pending token，只能用于 §2.3 / §2.3a / §2.3b；服务端只存它的 `sha256`（`login_pending.token_hash`） |
| `expires_in` | token 的实际有效期（秒）：`required` 含 `email_code` 时 = `max(PENDING_TOKEN_TTL_SECONDS, EMAIL_CODE_TTL_SECONDS)`（默认 `600`），否则 = `PENDING_TOKEN_TTL_SECONDS`（默认 `120`）。**为什么不一律 120**：码活 600s，120s 的 token 会让「码还没过期、token 先死了」变成常态 |
| `required` | **这次登录必须全部通过的因素**（固定顺序，见上表）。**客户端必须始终以这个数组为准**，不要自己按账号开关决定「渲染哪些输入框」 |
| `verified` | **在这个 pending 下已经通过的因素**（同样固定顺序）。第一步在要求口令时写 `["password"]`，免口令路径写 `[]`；§2.3 / §2.3a 每一步回合并后的结果 |
| `email_hint` | 打码后的收件人：本地部保留首字符 + `***`；域名第一段保留首字符 + `***`，TLD 及之后的段原样 ⇒ `alice@example.com` → `a***@e***.com`。**只用来确认「发到哪个邮箱」**，绝不含完整地址 |
| `email_code_ttl_seconds` | **验证码**的有效期（秒）= `EMAIL_CODE_TTL_SECONDS`（默认 `600`）。**客户端不许硬编码 10 分钟**；它与 `expires_in`（**token** 的有效期）不是同一个数，不许互相代替 |
| `email_deferred` | `true` = 邮箱这条路**可用，但码还没发**（懒发信的显式信号）。第一封信由客户端调 §2.3b 发出 |

> **`email_hint` / `email_code_ttl_seconds` / `email_deferred` 只在 `required` 含 `email_code` 时出现。** 不要求邮箱码的 pending 里这三个键**缺席**（「没有邮箱这一步」用缺席表达），客户端因此不会给一个永远不会发码的账号渲染验证码输入框。

> 本响应**不带** `password_change_required`（#255）：`pending` 时还没登录、还没发 cookie，就不存在「受限会话」这回事；这一位在 §2.3 / §2.3a 的成功响应里给。

响应 `200`（**要求的因素已经全过**：直通，**此时已登录**）：

```json
{
  "status": "authenticated",
  "password_change_required": true,
  "user": { "id": "u_alice", "login": "alice", "display_name": "Alice", "role": "fde", "fde_name": "alice" }
}
```

同时发会话 cookie（属性见 §2.5）；**没有 `pending_token`**——没有什么（也没有办法）再去调 §2.3 / §2.3a。

| 字段 | 说明 |
|---|---|
| `password_change_required`（#255，工单 `feat-261013-03`，纯 additive） | `true` ⇒ 这次会话是**受限会话**（`users.must_change_password=true`：口令是管理员代开/重置时设的，从未经过本人手），§2.11a 白名单之外的所有 `/api/*` 都会拿到 `403 password_change_required`（§1.2）。**前端拿到 cookie 就该立刻把人弹到改密页**，而不是先吃一个 403 再猜。`false` 也必须**出现**（永远是布尔，不许靠默认值省略）。**凡是发会话的分支**都带它（本直通与 §2.3 / §2.3a 的第二步）；`pending` 中间响应与所有失败响应（401）**都不带**——还没会话的人谈不上受限，带上反而是泄露「这个账号欠一次改密」 |

请求约束（S3）：`Content-Type` 必须是 `application/json`（否则 `400 validation_failed`）；`login` ≤ 128、`password` ≤ 256 字符（否则 `400 validation_failed`）；请求体超限（默认 64KiB，`Content-Length` 或流式字节）→ `413 payload_too_large`（标准错误信封）。`login` 匹配**大小写不敏感**（`ERIC` / `Eric` 都命中 `eric`，#1011）：归一化在 SQL 侧由 `lower(login) = lower($1)` 完成，库里**保留输入的原样大小写**（显示保真；写侧不入库时转小写）。

错误：

| HTTP | code | 场景 |
|---|---|---|
| 401 | `invalid_credentials` | 登录名或口令错（**两者不作区分**，防枚举）。**免口令路径上，下列情形回的也是这一个**：「不是用户面 host」「`password_login_enabled` 还是 `true`」「`must_change_password=true`」「一个可用因素都没有」——同一码、同一形状、同一限流键，外加 dummy KDF 拉平时序 |
| 429 | `rate_limited` | 同一 login / IP 连续失败触发限流；响应带 `Retry-After`（秒）。口令路径与免口令路径**共用**键 `login:${ip}:${login.toLowerCase()}` |
| 503 | `email_channel_unavailable` | `required` 含 `email_code`，但邮件通道整体当下不可用（未配置 / 急停 / 读不到配置）。**不降级**（不会悄悄丢掉邮箱因素，也不会回一个更短的 `required` 的 `200`） |

**审计**：登录成功写 `auth.login_success`，`details = {login, factors, passwordless, at}`（`fields` 声明在 `portal/shared/audit-actions.js`）——`factors` 是这次登录**要求并已通过**的因素集（`["password","totp"]` …），`passwordless` 在口令不在其中时为 `true`。老的 `method` 四值枚举（`password_direct_no_second_factor` / `totp` / `email_code` / `email_code_alt`）随合取模型退场：「这次登录走的哪条路」现在从 `factors` 上看。登录失败照旧写 `auth.login_failed`，没有 `method`。

#### identifier-first 预检（issue #1220）

`POST /api/auth/login/preflight` 只回答**「这个登录名要过哪些因素」**，好让登录页做成 **identifier-first** 的两步形态（先识别 → 再按该账号的要求只渲染必填项），不必让用户去猜该勾哪几个框。它**不建 pending、不发信、不要求会话**——§2.11a 的放行清单列它正是为此。

请求（`Content-Type` 必须是 `application/json`，否则 `400 validation_failed`；`login` **必填**且做 `trim`，超过运行时设置的最大登录名长度 ⇒ `400 validation_failed`）：

```json
{ "login": "alice" }
```

响应 `200`：

```json
{ "required": ["password", "email_code"], "email_code_ttl_seconds": 600 }
```

| 字段 | 说明 |
|---|---|
| `required` | 这次登录必须全部通过的因素，**固定顺序 `['password','email_code','totp']`**。identifier-first 形态的必填项完全按这个数组渲染 |
| `email_code_ttl_seconds` | 验证码有效期（秒，`EMAIL_CODE_TTL_SECONDS`）；**仅在 `required` 含 `email_code` 时出现**（键缺席 = 没有邮箱步骤）。字段名与 §2.3b 一致 |

**不返回 `email_hint`**——也不返回任何其它账号细节：预检时一封信都还没发，且本端点无会话也能调，掩码收信人只属于 §2.2 的 pending 响应 / §2.3a。

**兜底**：未知登录名、已停用账号、或**有效因素集合为空**（死配置）一律回 `200 { "required": ["password"] }`——**与真的仅口令账号响应体同形**。承诺的是**响应体同形**；查询路径 / 时序**不**承诺不可区分。

**host 规则**：在**用户面 host**（`requestHostname(req) === baseUrlHostname(config.portalPublicBaseUrl)`）上原样回答。在**任何非用户面 host**——管理台 host、未知 host、或根本没配 `portalPublicBaseUrl` 的部署——只要 `password` 不在 `required` 里就**前置补上** ⇒ **管理台入口不接受免口令登录**。

**同一条规则贯穿全链**：`requiredForRequest(state, { onUserFace })`（固定顺序 `['password','email_code','totp']`，非用户面前置补 `password`）既是 `handleLoginStep1` 产出 `required` 的那一处，也是 `finalizeSecondFactor` 收尾时重算 `required` 的那一处。后果：**在用户面建的免口令 pending 不能在管理台 host 上收尾**——到第二步（`/login/totp`、`/login/email-code`）时该 pending 的 `verified_factors` 不含 `password` 而请求不在用户面 ⇒ `401 pending_expired`；且管理台 host 上写的 `auth.login_success` 的 `passwordless` 恒为 `false`。

**限流——双闸共用 `preflightLimiter`（阈值同 `loginRateLimit`）**：

| 键 | 何时计数 |
|---|---|
| `preflight:${ip}` | **每一个**通过校验的请求都计（成功也计）——这是挡批量探测的那道墙 |
| `preflight:${ip}:${login}` | **只在**账号未知 / 停用 / 死配置时计（即只在兜底路径上计），于是拿已知账号探测不会花掉别人的按 login 预算 |

超限 ⇒ `429 rate_limited` + `Retry-After`（秒）；两个键都在**查库之前**先 `check()`，所以桶空了对已知账号照样回 429。键里的 `login` 用 `trim` + 小写归一——与第一步的 `login:${ip}:${login.toLowerCase()}` 同一口径。

**枚举口径**：identifier-first 有固有披露——「这个登录名存在，**且**配了非兜底方式」，这本来就是「先问再登」的前提。未知 / 停用 / 死配置与仅口令账号**响应体同形**，**批量探测由限流挡**；这一权衡**产品裁定接受**（依据 issue #1220）——另一种做法（一页给几个勾选框）同样披露了一个比特（「这页提供了哪些方式」）。

**登录页形态**：识别（登录名 +「下一步」）→ 按 `required` 渲染必填项，**没有勾选框**——要不要过某个因素由服务端定，且 §2.2 / §2.3 / §2.3a 的 `pending` 响应会再覆盖 `required`。管理台入口**同一形态**，但服务端强制把 `password` 放进 `required`。`isAdminEntry`（来自 `GET /api/site`，§2.12）**只作提示与 `guardEntryRole` 守卫**——**不作安全判据**。

### 2.3 `POST /api/auth/login/totp`

第二步：校验 TOTP，成功后建立会话。


> **合取的多步（issue #1214）**：本端点接受任何 `required` 含 `totp` 的 `pending_token`——包括免口令路径的 `required:["totp"]`（全程不问口令）与 `["password","email_code","totp"]` 这类混合集。同一枚 token 的另两个端点是 §2.3a / §2.3b；token 只消费一次，且**只有所有要求的因素都过了**才消费。每一步都在**一个事务**里完成：校验 → `recordVerifiedFactor`（原子并入 `login_pending.verified_factors`，逗号分隔、去重在 SQL 里做）→ 用当刻事实重算 `required` → 过齐才 `consumePendingToken`。

请求：

```json
{ "pending_token": "pt_9f2c...", "code": "123456" }
```

响应 `200`：

```json
{
  "password_change_required": true,
  "user": {
    "id": "u_alice",
    "login": "alice",
    "display_name": "Alice",
    "role": "fde",
    "fde_name": "alice"
  }
}
```

同时下发 session cookie（属性见 §2.5）。`password_change_required`（#255）与 §2.2 直通分支同一口径——**第二步才是本分支真正发会话的地方**，所以受限旗标必须在这里带出去（否则注册了 TOTP 的受限账号只能靠「第一个请求返 403」发现自己要改密）；`user` 的键集与 §2.2 逐字相同，**不因这次增字段而变**。

错误：

**要求的因素还没过齐时**不是错误，而是再来一个 §2.2 那个 `pending` 形状的 `200`——同一枚 `pending_token` 原样回来（不带 `expires_in`：什么都没重签），附上合并后的 `verified` 与重算出的 `required`：

```json
{ "status": "pending", "pending_token": "pt_9f2c...", "required": ["password", "email_code", "totp"], "verified": ["password", "totp"] }
```

这个部分的 `200` 同样**不带** `password_change_required`（#255）：它仍是中间响应，还没有会话。客户端因此不必自己记「我走到第几步了」：从响应里读 `required` / `verified`，渲染 `required \ verified` 的那些输入框就行（`email_*` 几个键照 §2.2 的口径：只在 `required` 含 `email_code` 时出现）。

| HTTP | code | 场景 |
|---|---|---|
| 401 | `totp_invalid` | TOTP 码错误 |
| 401 | `pending_expired` | `pending_token` 过期/不存在/已使用 → 重新走第一步。**也含「策略版本对不上」**（`login_pending.auth_policy_epoch ≠ users.auth_policy_epoch`，#1214）：管理员在本次登录的中途改了这个账号的登录认证开关，这枚 token 当初按之签发的 `required` 已不是今天的真相 ⇒ token 被拒，重新走第一步 |
| 429 | `rate_limited` | TOTP 连续失败限流（带 `Retry-After`） |

### 2.3a `POST /api/auth/login/email-code`（issue #449：邮箱验证码第二步）

第二步的另一条路，走**邮箱验证码**：任何 `required` 含 `email_code` 的 pending 都在这里交码——不论是否同时要求了口令，也不论 TOTP 是否还没过。**所有**因素都过了才建会话；还有没过的就回 §2.3 那个 `200 pending` 形状（同一枚 `pending_token`、合并后的 `verified`、重算后的 `required`）。每一步在一个事务里完成（校验 → `recordVerifiedFactor` → 重算 `required` → 过齐才 `consumePendingToken`）。审计 `auth.email_code_verified` 的 `method` **恒为 `email_code`**——`email_code_alt` 随 #449 的二选一一起退场。

请求：

```json
{ "pending_token": "pt_9f2c...", "code": "123456" }
```

响应 `200`（**与 §2.3 逐字同口径**）：

```json
{
  "password_change_required": true,
  "user": { "id": "u_alice", "login": "alice", "display_name": "Alice", "role": "fde", "fde_name": "alice" }
}
```

同时下发 session cookie（属性见 §2.5）。`password_change_required`（#255）**必须出现且恒为布尔**——与 §2.3 同一理由（第二步才是真正发会话的地方）；`user` 的键集与 §2.3 完全相同。

验证码与尝试上限（决策 6，全部可配）：

| 项 | 默认 | env |
|---|---|---|
| 码形态 | 6 位数字（`crypto.randomInt(0, 1_000_000)` 左补零） | — |
| 码有效期 | 600s | `EMAIL_CODE_TTL_SECONDS` |
| 单 `pending_token` 最多校验尝试 | 5 次 | `EMAIL_CODE_MAX_ATTEMPTS` |
| 重发冷却 | 60s | `EMAIL_CODE_RESEND_COOLDOWN_SECONDS` |
| 单 `pending_token` 最多重发 | 3 次 | `EMAIL_CODE_MAX_RESENDS` |

- **邮件本身是单语的**（issue #1031 第 1 片**推翻** 2026-11-10 的「验证码邮件请使用双语」要求）：一封只写**一种**语言——
  `emailCodeMessage(code, ttlSeconds, locale)`（`portal/src/http.js`）从 `EMAIL_CODE_TEMPLATES`（`zh-CN` / `en`）里取一套完整模板，不中英混排（`zh-CN` 里一个英文句子都没有，`en` 里一个汉字都没有）。
  取哪一种：**账号 `locale` 优先**（`resolveMailLocale({ userLocale, req })`，`portal/src/locale.js`）——设过就以账号为准（跨设备一致）；只有读侧取不到或取到空值（防御兜底：`0058` 起列已 `NOT NULL DEFAULT 'zh-CN'`，库里不再有 `NULL`）才谈判请求（`Accept-Language` / `locale` cookie），最终落回 `DEFAULT_LOCALE`。账号上是「非空但不支持的值」（如 `fr`）算**设错了**、不算没设过 ⇒ 直接落回默认，不拿请求头顶替。
  有效期分钟数由 `EMAIL_CODE_TTL_SECONDS` 现算（默认 600s ⇒ 10 分钟），正文与响应字段 `email_code_ttl_seconds` 同源。
- **只存 `sha256(码)`**（`login_email_codes.code_hash`），绝不存明文；成功校验是一条原子 `UPDATE … WHERE consumed_at IS NULL AND expires_at > now AND code_hash = $h AND attempts < max_attempts … RETURNING id` ⇒ 并发/重放至多一次成功。
- **码错不烧 `pending_token`**：只把该码的 `attempts + 1`（达到上限时同时作废该码），用户还能接着试/重发；`pending_token` 本身只在成功时被消费。
- **码行在「发信成功之后」才落库**（评审返修 ①）：先 `send()`、`ok` 才 `INSERT login_email_codes`。发信失败时库里**一条码行都没有**，所以失败重试的冷却起算点不会由「一封用户没收到的信」产生（否则 503 之后立刻重发必撞 60s 冷却 ⇒ 429）。
- **限流（两把闸，各自独立）**：
  * **校验失败**按「账户 + IP」计（`emailcode:<userId>:<ip>`，默认 10 次 / 15 分钟窗口，超限 `429 rate_limited` + `Retry-After`）。换新 `pending_token` 不重置计数，防 6 位码爆破；
  * **发信频率**按 IP 计（`email:<ip>`，默认 **20 次 / 15 分钟**窗口；`<ip>` 口径见下条）——**§2.2 第④分支第一步的初次发信与 §2.3b 的重发（含 ① 懒发信的第一封）共用同一把闸**（每次成功发信记一次），否则持有效口令的人可以反复调第一步把邮箱刷爆。⚠ ① 分支的**第一步不再计入这把闸**（feat-261110-01：它已经不发信了），它只做一次**非消费型** `check()` 预检来决定要不要摆出邮箱那条 ⇒ 反复走第一步的① 账号既刷不爆邮箱，也烧不掉配额。
- **全站限流键里的 `<ip>` 口径（#740）**：上面与 §2.2/§2.3/§2.6 里所有 `<ip>`（登录 `login:<ip>:<login>`、`emailcode:<userId>:<ip>`、发信 `email:<ip>`、预览票 `ticket:<userId>:<ip>`、改密 `password:<userId>:<ip>`）一律是**真客户端 IP**，由 `portal/src/http.js` 的 `clientIp(req)` 计算，**不再直接读 socket 对端**：
  * **只有 socket 对端本身是可信代理地址时才采信 `X-Forwarded-For`**：可信 = loopback（`127/8`、`::1`）/ RFC1918（`10/8`、`172.16/12`、`192.168/16`）/ ULA（`fc00::/7`）**或本机默认路由的 nexthop**。后半句是 #740 的拓扑校正：`portal/src/http.js` 的 `defaultGatewayAddrs()` 解析 `/proc/net/route` 里目的为 `00000000`（即 `0.0.0.0/0`）那行的 Gateway（**十六进制小端 ⇒ 按字节反序还原**），结果**懒算一次并缓存**；**文件读不到 / 无默认路由 / Gateway 为 `00000000` ⇒ 回落到前三类**（fail closed）。为什么需要它：portal 只 publish `127.0.0.1`，edge 经发布端口 DNAT 打进来 ⇒ 容器看到的对端是 docker bridge 网关（dev 栈实测 `172.32.0.1`，属 compose `172.32.0.0/24`，**不在** RFC1918 的 `172.16/12` 里）⇒ 只认前三类会把真拓扑的头整批拒掉。安全性（#740 评审 F3 收准，原话「攻击者**伪造不了** nexthop」说强了）：请求里没有字段能写出「本容器默认路由的 nexthop」，但**要站到那个位置上，得能占据该链路的下一跳**（同 L2 里抢那个地址：`CAP_NET_RAW` / ARP 欺骗仍可伪）——判据信的是「对端落在私网 / nexthop 这个**位置**」，不是「对端的**身份**是 ingress」。今天暴露面为什么小（261125 现验）：`station_backend` 上只有平台自己的容器（`station-db` `172.32.0.2`、`station-litellm` `172.32.0.3`、`station-docker-proxy` `172.32.0.4`、`station-portal` `172.32.0.5`），FDE 工位容器只挂自己的 `/29`（`fde-alice` = `10.200.0.2/29`），从 `fde-alice` 内直连 portal 的 backend 地址 `172.32.0.5:8080` = **NOT-REACHABLE** ⇒ 今天「私网对端被信任」的暴露面是**平台容器与宿主进程，不是 FDE 代码**；**换网络拓扑（FDE 侧能直连 portal、或 ingress 不在同一 L2）要重评**。有人绕过 edge 直连（对端是公网地址、又不是本机 nexthop）⇒ 头可任意伪造 ⇒ **不信头**，直接用 socket 对端。**未覆盖 v6 默认路由**（`/proc/net/ipv6_route`），届时再补；也**没有** env 白名单旋钮可改这个集合。
  * 采信时取该头的**最右一项**（edge 追加的那项 = 真客户端）；**最左一项是客户端自报、可伪造，不取**。头缺失 / 全空 / 最右项解析不出合法 IP ⇒ 回落 socket 地址（不向左继续找）。IPv6 带 zone（`%eth0`）先去掉，`::ffff:a.b.c.d` 映射地址还原成 v4 再记。
  * 依据：部署不变式 2「ingress 是唯一的路」+ portal 只 publish `127.0.0.1` ⇒ 生产里 socket 对端**按部署形态**应当是 edge 那一侧（但判据信的是「私网地址 / nexthop」这个位置，不是「它是 edge」这个身份——暴露面见上一条）。但 DNAT 之后那个对端**未必**落在 loopback/RFC1918/ULA 里（dev 实测是 bridge 网关 `172.32.0.1`；库里 `login_pending.created_ip` 110 行全等于它），所以可信集合必须再并上「本机默认路由 nexthop」，否则「恒采信 edge 追加的最右项」在真机上不成立。这套口径修掉的正是旧写法「`ip` 恒等于 Traefik 容器网关、全平台所有人挤一个限流桶」。
  * **多层代理要按层数取**：上面只剥**一层** edge（当前部署 = 单 edge ⇒ 取最右一项即正确）。将来 edge 前再加一层可信代理时，`clientIp` 要改成取右数第 N 项，否则会把中间代理记成客户端。
  * 刻意**不新增 env 白名单旋钮**（#677 正在收 env）：可信集合由部署不变式直接推导（含上面的默认路由 nexthop——它同样是从部署形态算出来的，不是可配的名单），没有「运维要加白名单」这个真实配置面。

错误：

| HTTP | code | 场景 |
|---|---|---|
| 400 | `validation_failed` | `pending_token` / `code` 缺失 |
| 401 | `email_code_invalid` | 码错 / 码不存在 / 码已过期 / 尝试次数用尽——**同一个码**（不区分，防探测）。`too_many_attempts` 的 `message` 会说明「请重新登录获取新验证码」 |
| 401 | `pending_expired` | `pending_token` 过期/不存在/**已消费**（含「同一枚码重放」：成功那次已经把 pending 消费掉了）/ **策略版本对不上**（`login_pending.auth_policy_epoch ≠ users.auth_policy_epoch`，#1214）→ 重新走第一步 |
| 429 | `rate_limited` | 上述账户级失败限流（带 `Retry-After`） |

**SMTP 配置从哪来（决策者 2026-11-04/05 定稿）**：`mail_settings` 单行表（管理台维护，`GET/PUT` 留给下一片），运行时由 `portal/src/mail-provider.js` 读取并 60s 缓存。口令是**明文列** `smtp_password`——目标是内网 email relay，口令非高价值，与既有 `git_hosts.admin_key`（迁移 0011）同一口径；若将来换成公网 SMTP 再上加密列。**API / 审计 / 日志永不返回口令明文**（管理台只给 `hasPassword` 布尔，下一片）。

**fail-open 口径（D3b）**：`mail_settings` 读不到（迁移没跑 / DB 抖动）或配置不完整（配了一半）⇒ 邮件通道按**未启用**处理（`level:'warn'` 一条），那么 `required` 含 `email_code` 的登录回 `503 email_channel_unavailable`（§2.2）—— 邮箱因素**不会**被悄悄丢掉，也不会退回纯口令。**「未配置」「`transport='disabled'`」「运维急停」是正常状态，不告警**（评审返修 ④：否则 60s 缓存每过期一次就刷一行噪声）。**绝不 fail-closed 到「所有人登不进」**：只有真正要求邮箱码的那几次登录吃 503，其余登录不受影响。运维急停用 `MAIL_TRANSPORT=disabled`：为真时无论 DB 怎么配都不发信（不读库、不看缓存）。

审计（`audit_log`）：

| action | 时机 | `details` |
|---|---|---|
| `auth.email_code_sent` | 码发出去了 | `{login, email_hint, code_hash_prefix, expires_at, resend_count?, at}`——`code_hash_prefix` 是 `sha256(码)` 的**前 12 位**；**绝无明文码** |
| `auth.email_code_failed` | 发信失败（§2.3b 的首次发信 / 重发）。**§2.2 第一步不发信，也一条发信审计都不写**（它什么都没试，写失败审计是假账）；§2.2 的 `503 email_channel_unavailable` 是通道事实，同样不写发信审计 | `{login, reason, at}`——`reason` 是 SMTP 错误的摘要（不含正文/口令） |
| `auth.email_code_verified` | 验证码校验通过 | `{login, method, at}`，`method` **恒为 `email_code`**——#449 的 `email_code_alt`（「该账号也有 TOTP，却取了弱的那条」）随二选一模型在 issue #1214 退场。会建会话的那次登录另外还写一条 `auth.login_success`（两条审计成对） |
| `auth.email_code_invalid` | ——**不写** | 码错不落审计：这是可重试的日常动作，写了只会被爆破尝试刷成噪声；失败次数由限流器持有 |

**认证版本号（`users.auth_epoch`，#1082 → #1087 返修）**：口令重设与登录三步（校凭据 / 消费 pending / 建会话）**不在同一个事务里**，光靠「重设时吊销现存会话」挡不住**已经过了凭据验证、还没建会话**的那次登录。四条口径：

| 环节 | 口径 |
|---|---|
| 取值时机 | 版本号在**凭据验证那一刻**取得：口令步从 `authenticate` 那同一行顺带读回；二因素步把它写进 `login_pending.auth_epoch` 携带，第二步由 `consumePendingToken` 原样带回。**不许**在建会话前现读 `users.auth_epoch`——现读会把「口令验过之后才落库的重设」当成新版本 ⇒ 条件插入照过 ⇒ 签出一枚基于旧口令证明的会话（#1087 阻断项 #1）|
| 建会话（**第一道闸**）| `createSession` 是一条 `INSERT … SELECT … WHERE u.id = $1 AND u.auth_epoch = $n`（同一句把该版本号**也写进会话行**）：版本已变 ⇒ 命中 0 行 ⇒ 返回 `null` ⇒ §2.2 / §2.3 / §2.3a 各自用**本步既有的等价 401**（口令直通 `unauthorized`、二因素 `pending_expired`）答复且**不写会话 cookie**（不新增错误码、响应形状不变）|
| 读会话（**第二道闸**）| 会话行记下自己签出时的版本（`login_sessions.auth_epoch`，迁移 `0056`），每次请求的 `findSessionUser` 比 `s.auth_epoch = u.auth_epoch`。它挡的是**写偏斜**：插入语句的快照比重设提交更早时它看到旧版本⇒插得进去，而重设那条 `UPDATE login_sessions … WHERE revoked_at IS NULL` 又看不见这笔未提交的插入行。⚠ 它**不替代**第一道闸（正常竞态无需偏斜就能中，两道各挡一半）|
| 谁会 bump | **所有**口令变更路径都 bump **并同时作废未消费的 pending**（迁移 0056 给 `login_pending` 加这一列，就是为了让「作废」有一个与 bump 同事务的落点）：自助重设（§2.3c）、管理员重置（§12）、本人自助改密（§2.6a）。此前只有第一条会 bump ⇒ 被盗账号被管理员重设后，攻击者手上那枚未完成的 pending 照样能换出会话（#1087 阻断项 #2）|

### 2.3b `POST /api/auth/login/email-code/resend`（issue #449：重发验证码）

**本端点是登录验证码唯一的发信路径（issue #1214）**：§2.2 第一步一封邮件都不发（pending 响应带 `email_deferred: true`），所以客户端一收到用户要码就调本端点发**第一封**——该 `pending_token` 下零条码行 ⇒ `recordResend` 的「零行 = 首次发信」语义，**不套 60s 冷却**（懒发信不需要新端点）。发过一封之后来回切档不会重复发；只有用户主动点「重发」才是语义上的重发（作废旧码 + 发新码 + 起 60s 冷却）。

请求：

```json
{ "pending_token": "pt_9f2c..." }
```

响应 `200`：

```json
{ "expires_in": 600, "resend_after": 60, "email_code_ttl_seconds": 600 }
```

| 字段 | 说明 |
|---|---|
| `expires_in` | 新码的有效期（秒，`EMAIL_CODE_TTL_SECONDS`） |
| `resend_after` | 下一次允许重发的冷却秒数（`EMAIL_CODE_RESEND_COOLDOWN_SECONDS`） |
| `email_code_ttl_seconds` | 与 `expires_in` **同值**，只是名字与 §2.2 两个登录响应统一：登录页的「验证码 N 分钟内有效」只认这一个字段名，不必按端点分两套读法 |

- **发码前的三个前置闸（#1219 片 3a）**：连冷却都不看之前先跑三条，**三条全成立**才能发：① `pending_token` 有效**且**账号还在、还 active（否则 `401 pending_expired`）；② **策略版本一致**，即 `login_pending.auth_policy_epoch = users.auth_policy_epoch`（管理员在这次登录走到一半时改了这个账号的**有效因素集合** ⇒ 那一半登录是被旧策略判过的，不许靠重发续命 ⇒ `401 pending_expired`）；③ **当刻的有效因素集合含 `email_code`**（`requiredFactors(...)`，与登录侧同一纯函数：`mailOtpEnabled && 有邮箱`）。本端点**永不再回 `409 email_not_registered`**（该码已随 #1219 片 3a 删掉）：「账号没登邮箱」不是重发能处的状态——没邮箱的账号 `email_code` 从来不在 `required` 里，它落在 ③ 上回 `400 validation_failed`。
- **重发必须换新码并作废旧码**：先发信、成功后才插新行（`resend_count = 上一条 + 1`），再把同一 `pending_token` 下其余未消费行 `consumed_at = now`。校验只认「最新一条未消费」，所以旧码从这一刻起必然被拒。**发信失败时既不插新码、也不作废旧码**（用户手上的旧码仍然有效，且可立刻再试）。
- **按 IP 计发信频率**（`email:<ip>`，默认 20 次 / 15 分钟窗口，与 §2.3a 的初次发信**共用同一把闸**）：被当成邮件放大器时最先撞这条。
- **该 `pending_token` 下一条码行都没有 ⇒ 当「首次发信的重试」处理**：不查冷却、`resend_count` 从 0 起算，直接发新码（这是 §2.2 的 `503 email_send_failed` 之后「点重试」能立刻成功的机制）。`pending_token` 的有效性仍由 `findPendingUser` 判（无效 ⇒ `401 pending_expired`）。
- 发信失败与 §2.3a 同口径：`503 email_send_failed`（`retryable: true`），`pending_token` 不作废。
- **identifier-first（#1220）下**：用户在 methods 步点「发送验证码」时若**还没有 pending**，前端会先跑 `POST /api/auth/login`（§2.2）拿到 pending，再调本端点。这里的前置（**有效 pending + 策略版本一致 + 当刻 `required` 含 `email_code`**）**不变**。

错误：

| HTTP | code | 场景 |
|---|---|---|
| 400 | `validation_failed` | ① `pending_token` 缺失；② **当刻有效因素集合不含 `email_code`**（这次登录不需要邮箱验证码——比如管理员关了这个账号的邮件验证码、清掉了邮箱，或把合取降到只剩口令）。**不新增错误码**：解法是重走第一步，而不是再发一封信 |
| 401 | `pending_expired` | `pending_token` 过期/不存在/已消费；**还包括：账号没了或已停用，或策略版本对不上**（`login_pending.auth_policy_epoch ≠ users.auth_policy_epoch`，#1219 片 3a）——这枚 pending 是被旧策略判过的 ⇒ 重发不能给它续命，请重走第一步 |
| 429 | `rate_limited` | ① 冷却中（`Retry-After` = 剩余冷却秒数）；② 重发次数用尽（`Retry-After` 仍给出，但解法是重走第一步）；③ 按 IP 的发信频率超限（20 次 / 15 分钟，与初次发信共用） |
| 503 | `email_send_failed` | SMTP 发不出去（`retryable: true`，可原样再试） |

> §2.2 的 `503 email_send_failed` 是**第一次发信**就失败（此时客户端还没拿到过 `pending_token`），所以它的
> `error.details` 里带上 `{pending_token, expires_in, email_hint, email_code_ttl_seconds}`——否则「pending 不作废、
> 点重试即可」在协议上不成立（用户只能回去重输口令）。§2.3b 的 503 不带（客户端本来就有 token）。

### 2.3c 自助重设口令（忘记口令）— `POST /api/auth/password-reset/{request,verify}`

**issue #1034**。形态照 §2.3a 的 6 位邮箱验证码，但两点不同：它**不需要旧口令、也不需要会话**
（调用方正是被锁在门外的人），且码落在**另一张表** `password_reset_codes`（migration 0054）。
为什么不复用 `login_email_codes`：同一账号可以**同时**持有一枚登录码与一枚重设码，挤一张表就要加一列
「这是哪一种」，于是每一条既有 SQL 都得补谓词——漏一处就是「用登录码把口令改了」。分表 ⇒ 两条链路互不改一行。

#### `POST /api/auth/password-reset/request` · body `{login}`

| 情形 | 响应 |
|---|---|
| **一切情形**（账号不存在 / 已停用 / 没绑邮箱 / 发信失败）| `200 {"status": "code_sent"}` —— **恒此形状、恒此状态码** |
| 非 `POST` | `405 method_not_allowed` |
| `login` 缺失 / 全空白 | `400 validation_failed` |

内部动作：账号 `status='active'` **且** `email` 非空 ⇒ 生成 6 位码 → 落 `password_reset_codes`
（**只存 `sha256(code)`**）→ 发**单语**邮件（语言以该账号 `users.locale` 为权威；`0058` 起该列 `NOT NULL DEFAULT 'zh-CN'`，只有读不到 / 取到空值时才谈判本次请求，同 §2.3a）。
发信失败**不报错给调用方**（仍 `200`），但记 `log.warn` + 审计。
审计 `auth.password_reset_requested` 的 `details` **只有** `{login, sent, reason}`（**绝不记码**，连哈希前缀都不记：
与登录码不同，这枚码能直接改口令）。`reason` 取值：`account_not_found` / `account_disabled` /
`email_not_registered` / `email_channel_disabled` / SMTP 侧 reason（如 `smtp_unreachable`）——**只在审计里可区分**。

**没有邮箱的账号怎么办（用户决策 2026-12-12，接受）**：`users.email` 为空的账号**无法自助重设**，
只能走管理员面 `POST /api/admin/users/:id/reset-password`（§12）。这是**有意接受**的现状，不是缺口——
替代方案（让无邮箱账号走别的找回通道）会把「重设口令」变成第二条认证路径，收益抵不过面。
它对调用方**不可见**：`request` 对这类账号照旧恒 `200 code_sent`（否则响应本身就是「这台账号有没有绑邮箱」
的探针，见下条防枚举），区别只在审计的 `reason = email_not_registered` 与「用户永远等不到那封信」。
⚠ 因此**登录页的「忘记口令」不该承诺「一定会收到信」**，只承诺「若该账号可重设，会收到一封邮件」。

**防账号枚举靠什么**（三条必须同时成立，缺一件就仍可探测）：
① 状态码恒 `200`；② 响应体恒 `{"status": "code_sent"}`（**不**带 `sent`、不带 `email_hint`，也不带「已发送」之类会因账号而异的字段）；
③ **限流计数也无条件记**（假 login 照样烧配额）——否则「响应一样、但只有真账号会被限流」本身就是一条新信号。

#### `POST /api/auth/password-reset/verify` · body `{login, code, new_password}`

| 情形 | 响应 |
|---|---|
| 成功 | `200 {"status": "ok"}`；**同一事务**内：① `UPDATE users SET password_hash=…, must_change_password=false`（**本人设的口令，不再强制改密**，与 §8.14 管理员重置相反）② **全量吊销**该用户会话（旧口令的副本必须当场失效，与 §8.14 同口径）③ 消费该码（`consumed_at`）④ 审计 `auth.password_reset_completed`（不记口令）|
| 码错 / 已过期 / 尝试用尽 / login 不存在 | `401 password_reset_code_invalid`「验证码无效或已过期」（`en: "The verification code is invalid or has expired"`）——**四种同形同码**，否则本端点就是一台账号存在性探针 |
| 新口令不合规（空 / 超 `MAX_PASSWORD_LENGTH`）| `400 validation_failed` + `details.field="new_password"`（与 §2.6a 同一把尺：`validatePassword` + 热读上限）|
| `login` 或 `code` 缺失 | `400 validation_failed` |

新口令形状不合规矩时**不动码**（既不消费也不加 `attempts`）：一个手滑不该把码打废。
重放（同一个码用两次）⇒ 第二次就是上面那个 `401`，与「码错」同形（单次消费）。

**限流（三道闸，全部是新闸）**——不复用登录的 `emailSendLimiter`：复用等于把两个功能的配额焊在一起，
刷重设页会把同一 IP 的**登录**发信额度吃光（症状出现在另一个功能上）。缺省值与 `emailCodePolicy` 同源：

| 闸 | 范围 | 缺省阈值 |
|---|---|---|
| 发码冷却 | 按 IP、按 login（各计一份）| 60s（= `EMAIL_CODE_RESEND_COOLDOWN_SECONDS` 口径）|
| 发码每日上限 | 按 IP、按 login | 3 次/日（= `EMAIL_CODE_MAX_RESENDS` 口径）|
| 校验 | 按 IP | 10 次/15 分钟（与 `emailCodeRateLimit` 同量级）|
| 码自身 | 单码 | `attempts` / `max_attempts` = 5（照 `login_email_codes`）|

超限 ⇒ `429 rate_limited` + `Retry-After`。两道校验闸各管一头：IP 闸拦「一个来源狂试」，`attempts` 拦「换 IP 轮流试同一枚码」。

**邮件文案**（`portal/src/mail-templates.js`，第三套单语模板）：正文必须点明「这是重设口令的验证码，
**不是登录验证码**」——两种码会同时存在，不点破用户就会把登录码抄进重设框，然后拿到一个他解释不了的 401。

### 2.4 `POST /api/auth/logout`

- 响应 `204`，**吊销**服务端 `login_sessions` 行（`auth.revokeSession()` 是 `UPDATE … revoked_at = now()`，**不删行**），并下发过期 cookie 清除客户端副本。
- 未登录调用返回 `401 unauthorized`。
- **#429（方案 B「凭证血缘」）：登出同时回收本次登录会话签发的预览凭证。**同一事务形状的
  单语句 CTE：吊销 `login_sessions` 行 + 按 `preview_grants.login_session_id` 血缘把**仍
  `state='active'`** 的 ticket 与派生 session 一并置 `revoked`（只撤 `active`、`revoked_at` 用
  `COALESCE`——与 #252 撤 grant 口径同形；`used` 是历史事实不动）。登出后旧预览 cookie 打
  forwardAuth 得 `401 preview_session_invalid`，重新从 portal 签票即恢复。
  - **为什么回收落在登出时刻而不是 forwardAuth**：登录 cookie 是 host-only 于 `station.<base>` 的
    （§2.5 / issue #6），物理上到不了预览 host，forwardAuth 请求里没有可判的登录主体
    （§2.11a 原话「门在它身上没有可判的主体」）；回收只能发生在 portal 同时握着两套凭证语境的入口。
    forwardAuth 保持每请求零新增查表。
  - **多设备语义**：血缘按 `login_session_id` 命中，不按 `user_id` 连坐——A 在设备 1 登出，
    设备 2 的登录会话所签预览票不受影响。
  - **发布窗口**：`login_session_id` 可空（迁移 `0025`，不回填）。血缘缺失的存量活跃凭证登出救不了，
    最迟闲置满 TTL 由 `expires_at` 到期（session 默认 15min **闲置**口径，#997 起 cookie 不带 `Max-Age`；⚠️ 这是闲置上限**不是**绝对寿命，见 §2.8「绝对上限」行），一次性窗口、无数据修复。
  - 其它回收路径不变：用户 `disabled` 撤销该用户**全部** active grant（§2.9.3，含代签），
    allocation `released` 撤销该 allocation 上全部 active（§2.8）；登出这条是**按血缘**的窄口径。

### 2.5 session cookie 属性

**P1 本地登录下发的是 host-only 会话 cookie**——只对 `station.<BASE_DOMAIN>` 发送，**绝不覆盖预览泛域名**（issue #6：旧设计用父域 `Domain=.erix.vip` 会让预览域名也收到 portal 会话 cookie，属安全缺陷，已作废）。

| 属性 | 取值（生产 / HTTPS） | 理由 / 来源 |
|---|---|---|
| 名称 | `__Host-fde_session` | `__Host-` 前缀强制浏览器要求 cookie 具备 `Secure` + `Path=/` + 无 `Domain`（host-only），防止子域继承与覆盖 |
| `Domain` | **不设**（host-only） | 只发往 `station.<BASE_DOMAIN>`；预览 host 与任意子域都不会收到（issue #6） |
| `Path` | `/` | `__Host-` 前缀要求 |
| `HttpOnly` | 是 | 防 XSS 窃取 |
| `Secure` | 是 | `__Host-` 前缀要求；生产/自签 HTTPS 恒为 `Secure` |
| `SameSite` | `Lax` | 门户为顶级站点，`Lax` 覆盖顶级导航与同站子资源；**预览访问不再依赖本 cookie**（见 §2.8：预览走一次性 ticket + host-only 预览 cookie），故不再受 iframe 约束，也不得再以「预览需要」为由放宽为父域 cookie。**注（#234）：`Lax` 不是本站唯一的跨站防线**，服务端另有一道 Origin / `Sec-Fetch-Site` 同源校验（§2.11），两者叠加才构成完整防线；cookie 属性本身本单未改。**注 2（#234 返修）：`SameSite` 与 `Sec-Fetch-Site` 判的都是注册域**，而 portal 与预览 host 同坐 `erix.vip` ⇒ 预览 host 的写请求**会带上本 cookie**（Lax 不挡同站）且 SFS 只报 `same-site`，因此 §2.11 的判据 b **不得因 `same-site` 直接放行**（否则本站最现实的 CSRF 形状会绕过防线）|
| `Max-Age` | 7 天，滚动续期（每次活跃请求刷新服务端 `expires_at` 并重发 cookie） | 与 `login_sessions.expires_at` 对应 |

cookie 值为**不透明会话令牌**（无 `sub`/无结构）：服务端只存 `login_sessions.token_hash`（如 `sha256(token)`），可单条吊销——offboarding「失效登录会话」依赖此性质（规格 §7.3）。**任何代码都不得把 cookie 值当作带字段的对象解析**（旧 `cookie.sub` 口径作废，见 §2.7）。

**开发期 `Secure` 处理**（对应审计矛盾清单第 9 条：env.md §0 允许 HTTP/自签 HTTPS 直联，而 cookie 固定 `Secure=true`）：

| 开发形态 | cookie 名称 | `Secure` | 说明 |
|---|---|---|---|
| 自签 HTTPS（`https://station.localhost:…` 或自签根） | `__Host-fde_session`（不变） | 是 | 走 HTTPS 时 `Secure` 照常生效，仅需浏览器信任自签/内部 CA（env §2）；**无需改 cookie** |
| 纯 HTTP（`http://station.localhost:8090`） | `fde_session_dev`（去 `__Host-` 前缀） | **否** | `__Host-` 前缀在无 `Secure` 时会被浏览器**拒绝**，故 HTTP 联调必须切到无前缀名称并关 `Secure`；由 portal 配置项 `COOKIE_PROFILE`（`prod` \| `dev-http`）切换，`dev-http` **仅限本机联调、禁止进入部署配置**（否则破坏 host-only/secure 不变式） |

> env.md 已落地（env §10 deploy 变量）：单一 `COOKIE_PROFILE=prod|dev-http`（`prod` → `__Host-fde_session` + `Secure=true`；`dev-http` → `fde_session_dev` + `Secure=false`，**仅限本机 HTTP 联调、禁止进部署配置**）。生产必须恒为 `__Host-fde_session` + `Secure=true`。

### 2.6 `GET /api/me`

响应 `200`：

```json
{
  "user": {
    "id": "u_alice",
    "login": "alice",
    "display_name": "Alice",
    "role": "fde",
    "fde_name": "alice",
    "auth_source": "local",
    "must_change_password": true,
    "file_upload_enabled": false,
    "locale": "zh-CN"
  }
}
```

| 字段 | 说明 |
|---|---|
| `role` | `fde` \| `admin`。**平台本地指派**（管理台 / `bootstrap-admin`）；OIDC 只做认证、不从 claim 同步（裁决 2026-11-30，规格 §7.1，⚠️ 待决策者确认） |
| `fde_name` | 该用户的 FDE 标识（= 容器名 `fde-<name>` 的 `<name>`、预览域名首段），无容器时为 `null` |
| `auth_source` | `local` \| `oidc`（P1 恒为 `local`） |
| `must_change_password`（#255，纯 additive）| 当前会话是否**受限**（与 §2.2 登录响应的 `password_change_required` 同源同值，只是载体不同）。本端点在 §2.11a 的放行清单里，因此它是 **SPA 刷新后重建改密屏的唯一数据源**——挡住它，前端就只能看到一片 403 而不知道该把用户送去哪儿 |
| `file_upload_enabled`（#472 片 A，纯 additive）| 该用户能不能用上传端点（`users.file_upload_enabled`，迁移 `0029`，`NOT NULL DEFAULT false`；**上传端点本体是片 B**，届时落在 §4.14）。服务端恒给**布尔**（库里给 `'f'` / `NULL` 等形状也收成 `false`），前端判据一律 `=== true`。**它只在这个 user DTO 里**，不在登录响应顶层（顶层那个位置是 `mail_otp_enabled`，属宿主判定输入）|
| `internet_access_enabled`（#1163 Milestone A，纯 additive）| 该用户能不能访问外网（`users.internet_access_enabled`，迁移 `0060`，`NOT NULL DEFAULT true`；**执行已落地**：portal reconciler 生成 `rules.v4`，宿主 `deploy/firewall/` 的 systemd 单元按该用户 FDE 子网应用（前提是宿主已装该单元，见 `deploy/firewall/README.md`））。`true` = 允许外网（= **今天的现状**），`false` = 只允许内网。服务端恒发**布尔**（`'f'` / `NULL` / 缺列一律归成 `false`），消费方判据一律 `=== true`。**只有 `PATCH /api/admin/users/:id` 能改**（非布尔 ⇒ `400 validation_failed` + `details.field='internet_access_enabled'`）；`POST /api/admin/users` 不接受该入参，且重新开户会显式置回 `true`|
| `locale`（#828 P1，纯 additive）| 该用户的**账号级语言偏好**（`users.locale`，迁移 `0048` 建列 `VARCHAR(8)`；**迁移 `0058` 起 `NOT NULL DEFAULT 'zh-CN'`**）。必填，只收 `'zh-CN'` \| `'en'`（`0058` 取消了「未设过 = 跟随浏览器」那一档：存量 `NULL` 已回填 `'zh-CN'`；DTO 原样透传库列原文、不做归一——列无 DB CHECK，手工写进脏值会原样透出）。**登录响应与 `GET /api/me` 都带这一位**（四条 user DTO 路径共用 `toSessionUser`，见下段）；前端登录后拿到该值就写 cookie + `localStorage`（下次登录不用重选）。**浏览器路径**服务端不拿它定语言（仍按 cookie → `Accept-Language` → `zh-CN`）；**例外**是内部通道（`/api/internal/*`，#853）：那边没有 cookie 罐子、runner 也不发语言头，语言取自容器属主的 `users.locale`|

**四条 user DTO 路径键集一致（#472 片 A，不是巧合而是约定）**：`POST /api/auth/login`（口令直通）、`POST /api/auth/login/totp`、邮箱码第二步、以及本端点，四处下发的 `user` 对象由**同一个构造函数**产出（`portal/src/auth.js` 的 `toSessionUser`）。原因：SPA 的 `login()` / `submitEmailCode()` 把**登录响应里的 `user`** 直接存进 store，且**不重拉 `/api/me`** ⇒ 只给本端点补字段会让新键在「刚登录的那整个会话」里不存在（按钮不出现，直到整页刷新）。唯一允许的额外键是本端点的 `must_change_password`（**会话态**，不属用户态），由 §2.11a 的受限会话门消费。

### 2.6b `PATCH /api/me/locale`（#828 P1：本人改账号级语言偏好）

会话认证。写 `users.locale`（迁移 `0048` 建列 `VARCHAR(8)`；迁移 `0058` 起 `NOT NULL DEFAULT 'zh-CN'`，`null` / 空串已被拒、不再能「清除」）；**服务端不查库定语言**，这里只是把跨设备真相落库，前端拿到响应后**同时**写 cookie + `localStorage`（调用失败**不打断**界面切换）。

请求：

```json
{ "locale": "zh-CN" }
```

| 请求字段 | 必填 | 说明 |
|---|---|---|
| `locale` | 是（必填）| 只收 `'zh-CN'` / `'en'`。**写侧白名单归一**（`db.js#normalizeUserLocale`）：`en-US`/`en-GB`→`en`、`zh`/`zh-Hans`/`zh_CN`→`zh-CN`；`null` / 空串 / 其余（`fr`、数字、对象）⇒ `400 validation_failed` + `details.field='locale'`（`0058` 取消「跟随浏览器」后 `null` 已被拒，不能用它清除账号级记忆）。**不引入第三个「自动」哨兵**。缺 `locale` 键 ⇒ 同样 `400`（`details.field='locale'`）。错误文案走 #803 双语（cookie / `Accept-Language` 判为 `en` 时出英文）|

响应 `200`（回**归一化后**的落库值，即 `'zh-CN'` / `'en'`）：

```json
{ "locale": "zh-CN" }
```

> **为什么不查库定语言**：库是「跨设备的真相」、cookie 是「每次请求的载体」。登录后由前端把库里那个值灌进 cookie，此后**浏览器**每个请求服务端仍按 cookie → `Accept-Language` → `zh-CN` 谈判（§0.1 读侧不变），不必每请求查 `users`。**这一约定只管浏览器路径**：内部通道（`/api/internal/*`，#853）是例外——它没有 cookie、runner 也不发 `Accept-Language`，语言取自容器属主的 `users.locale`。本端点**不在** §2.11a 受限会话放行清单内（欠改密的会话先不改语言）。

### 2.6a `POST /api/me/password`（#255：本人自助改密，受限会话的出口）

受限会话（§2.11a）的唯一出口；但**不要求**先处于受限状态——任何已认证用户都能用它换口令。

请求：

```json
{ "current_password": "管理员代设的那一枚", "new_password": "本人自己选的", "confirm_password": "本人自己选的（可省）" }
```

| 请求字段 | 必填 | 说明 |
|---|---|---|
| `current_password` | 是 | 当前生效的那一枚；不对 ⇒ `401 invalid_credentials`（不新造码，理由见下「错误」）|
| `new_password` | 是 | 本人选的新口令；不合规或与当前相同 ⇒ `400 validation_failed` + `details.field='new_password'` |
| `confirm_password`（#255 收尾，纯 additive）| **否** | **客户端一致性校验**：服务端不拿它参与凭据判定，只做一件事——**带了就必须等于 `new_password`**，否则 `400 validation_failed` + `details.field='confirm_password'`。**为什么保留**：改密表单多一格「确认新口令」是防拼写错误把人锁在门外（设完自己登不上）的常规体验，服务端要能接住它，而不是继续当未知键忽略——忽略的后果是「两次是否一致」只在前端判，绕过前端的调用可以把两个不同的新口令发上去照样成功。**为什么不做成必填**：这一节此前只定义了两个字段，已经有绕过前端的调用方（脚本 / 集成测试）在发两个键，变成必填就是把它们当场打挂；⇒ **没带 ⇒ 行为与以前一字不差**（也不要求必填后补默认值） |
> **与前端 ①/② 的协调口径**：前端表单在提交前本地就拦掉「两格不一致」（`onSubmit()` 不发请求），所以**正常路径看不到这个 400**；真收到时前端按 `details.field='confirm_password'` 把红标落到「确认新口令」那一格（映射表 `portal/frontend/src/lib/forcePasswordErrors.ts`，用例 `forcePasswordErrors.spec.ts`）。

响应 `200`：

```json
{ "ok": true, "password_change_required": false, "sessions_revoked": 1 }
```

| 字段 | 说明 |
|---|---|
| `password_change_required` | 固定 `false`：改完即清 `users.must_change_password` ⇒ 受限门**当场解除**（无需重新登录）|
| `sessions_revoked` | 本次被吊销的**其它**会话条数（口径见下「会话语义」）|

**会话语义（与管理员重置的关键差别，本单最容易写错的一处）**：

| 动作 | `users.must_change_password` | `login_sessions` |
|---|---|---|
| `POST /api/me/password`（本人，本节）| → `false` | **保留当前会话**（SQL 里写死 `id <> 当前会话`），只吊销该用户**其它**活跃会话 |
| `POST /api/admin/users/:id/reset-password`（管理员，§12）| → `true` | **全量吊销**——管理员知道旧口令 ⇒ 不留任何旧会话 |

照抄管理员那条的全量吊销会把人当场踢下线：旗标刚清却要重新登录，而门此时已经放行 ⇒ 用户只看到「登录又过期了」，体感是「改密失败」。反向照抄（管理员重置也保留当前会话）会把管理员自己那个「拿着旧口令的会话」留在场上，是更糟的方向。

**实现口径**：验当前口令复用 `auth.verifyPassword`（校验 scrypt 自描述哈希的那把尺子，不再写第二套判据）；「换哈希 + 清旗标 + **bump `auth_epoch`（连带作废未消费的 `login_pending`）** + 吊销其它会话 + **把当前会话行的 `auth_epoch` 刷到新值**」在**一个事务**里原子完成（#1087 起 bump 需要自己一条语句，原先的单条 CTE 装不下，改由事务保证原子），不存在「哈希已换但会话没吊销」的中间态。

> **实现上靠 `auth_epoch` 版本号（#1087）**：自助改密与管理员重置同口径 bump，而 bump 会把该用户**全部**旧会话（含当前这枚）判为失效；因此同一事务里把**当前会话行**的 `auth_epoch` 一起更新到新值——即「**当前会话随新 epoch 重签**」（token 不变，版本号跟上），上表「保留当前会话、只吊销其它会话」才在读取侧的版本校验（§2.3a 末「认证版本号」第二道闸）下仍然成立。少了这一笔，用户改完密自己当场 401（`sessions_revoked` 仍是 1，但人会看到「登录又过期了」）。

错误（**不新造码**）：

| HTTP | code | 场景 |
|---|---|---|
| 401 | `unauthorized` | 未登录 / 会话失效 |
| 401 | `invalid_credentials` | `current_password` 不对（与登录失败同一个码：同一主体、同一凭据、同一失败原因；新造一个码只会多一条前端分支，并额外泄露「会话有效但口令错」这个此前不存在的事实）|
| 400 | `validation_failed` | 新口令缺失 / 空 / 超上限，或**与当前口令相同**；或**带了 `confirm_password` 且它不等于 `new_password`**（没带就不参与这一条）；一律带 `details.field`（`new_password`、`current_password` 或 `confirm_password`）。**顺序**：旧口令校验**失败时一律 `401`**，不因带不带 / 对不对 `confirm_password` 而改变（否则一个还没通过旧口令校验的人就能拿这条新规则探出口令信息），一致性校验只在过了旧口令校验**之后**才报 |
| 405 | `method_not_allowed` | 非 `POST`。本端点在 §2.11a 清单里**不限方法**，正是为了让这个 405 不被门改写成 403 |
| 429 | `rate_limited` | 当前口令被连续猜错（复用登录限流器，key 前缀 `password:`，与 `login:` 命名空间互不污染；防「会话 cookie 被偷后爆破当前口令」），带 `Retry-After` |
| 503 | `kdf_busy` | scrypt 并发闸满（一次请求跑两次 scrypt：验旧 + 铸新），带 `Retry-After` |

其它口径：`Content-Type` 必须 `application/json`（否则 `400 validation_failed`）；形状校验在限流与 scrypt **之前**（畸形请求不消耗 KDF 配额）；口令策略沿用 §2.9.4 现状（**无最小长度**，本单不引入）。`confirm_password` 是例外：它比的是两个自报值，**不单独跑形状校验**（等于 `new_password` 就必然合法），且落在旧口令校验之后。审计恰一条 `audit_log.action='user.password_changed'`（`actor_id` = 本人、`target` = login、`details` = `{login, self_service: true, sessions_revoked}`）：**口令明文与哈希绝不入库**（`confirm_password` 也不入库，details 不因此新增字段）；失败路径不写这条（否则爆破会把审计刷成噪声）。

### 2.7 `GET /api/forward-auth`（Traefik 回调，非浏览器 API）

Traefik 对 `<FDE_WILDCARD_HOST>`（`*.fde.<BASE_DOMAIN>`）的每个请求先调本端点（规格 §6.4）。**这是状态化授权：按「预览 token 的哈希」查 `preview_grants` 库，解析身份，再做 exposure 判定——不得解析 cookie 的 `sub`**（旧 `cookie.sub` 口径作废；session token 是不透明令牌，见 §2.5）。注意：**本端点不查 `login_sessions`**——portal 自身会话的哈希校验（登录态）才查 `login_sessions`，而 portal session cookie 是 host-only、不会到预览域（见下）。

> **不受 #255 受限会话门管辖（必须放行，否则整片预览挂）**：本端点在 §2.11a 的放行清单里。两个独立理由：① `routes.js` 的 `authRequestHeaders` 白名单带 `Cookie`，浏览器侧的 cookie 会原样进这条回调——生产形态下进来的是 host-only 的**预览** cookie，而一旦 portal 与预览共享 cookie 作用域（同一 host 的部署形态、以及全部集成测试），进来的就是那枚**登录** cookie，门会看到一个看起来「已认证」的请求；② 它的语义是「这片预览该不该放行」，与「本人是否欠一次改密」毫无关系，被门挡成 `403 password_change_required` 时 **Traefik 只会把它当成一次认证失败** ⇒ 该用户名下 `*.fde.<base>` 的**全部**预览端口一起挂掉。另外本端点压根不查 `login_sessions`，门在它身上连可判的主体都没有。

**预览访问分两种凭证（互斥，按优先级取其一）**：

1. **一次性 ticket**（bootstrap）：portal 打开预览时经 §2.8 签发，随预览 URL 的 `?preview_ticket=<t>` 传入，**单次有效**，用于换取 host-only 预览 cookie。
2. **host-only 预览 cookie**（steady-state）：`__Host-fde_preview`，仅对当前预览 host 发送，iframe 内子资源复用。

**portal session cookie（`__Host-fde_session`）与本端点无关**：它是 host-only，浏览器**不会**把它发到 `*.fde.<BASE_DOMAIN>`；forwardAuth **一律忽略**任何碰巧出现的 portal session cookie，也**不把任何 cookie 透传给预览上游**（上游 dev server 永不接收 portal session cookie）。

请求头（**由 Traefik 覆盖生成，不得信任客户端自报**，见 topology.md §5.2 / `X-Forwarded-*` 信任边界）：

| 头 | 用途 |
|---|---|
| `X-Forwarded-Host` | 形如 `<fde>-p-<portLabel>.<BASE_DOMAIN>`（伞域口径，#57；#246 号池端口 5 位 ⇒ 示例 `alice-p-22000.fde.erix.vip`，dev 带端口后缀 `:8090`）；Traefik 以真实 `Host` 覆盖。portal 查表前**剥端口 + 小写**（唯一实现 `preview.normalizeHostHeader`），302 `Location` 仍保留原始 Host（含端口） |
| `X-Forwarded-Uri` / `X-Forwarded-Method` | 从 `X-Forwarded-Uri` 解析 `preview_ticket` 查询参数；方法用于审计 |
| `Cookie` | 只看 `__Host-fde_preview`（本 host 的预览 cookie） |
| `Origin` / `Access-Control-Request-Method` | CORS 用（#241）：前者是 deny 响应回显 `Access-Control-Allow-Origin` 的唯一来源，后者是识别预检的唯一依据。⚠ 两者必须在 Traefik `forwardAuth.authRequestHeaders` **白名单**内（该白名单外的头一律不进 auth 子请求）；白名单由路由生成器 `portal/src/routes.js` 产出，不得手改生成产物 `deploy/traefik/dynamic/routes.yml` |

授权逻辑（顺序，任一失败即短路）：

1. **取 `X-Forwarded-Host` → 精确查 `port_allocations.hostname`**（活跃唯一索引）。查不到 → `404 not_found`（「路由表里没有 = 不可达」，原理二；正常不该发生，发生说明路由与 DB 失同步）。⚠ **同名多行时以活行为准（#275）**：`port_allocations_live_hostname_key` 是**部分**唯一索引（谓词 `state <> 'released'`，与 0019 的 `port_allocations_live_global_port_key` 同源）⇒ `released` 行**不占位**，管理员把预览块搬回**曾用过的号段**（§4.7a 的搬迁事务，#246）后，同一 hostname 会「1 条活行 + N 条 released 历史行」共存，而 hostname 上没有全表索引⇒ 读侧**必须自带优先级与全序**：`ORDER BY (state <> 'released') DESC, released_at DESC NULLS LAST, id`（不得依赖行的偶然顺序）。
2. allocation `state` 必须 ∈ {`allocated`,`active`}；`released` → `403 forbidden`（`allocation_released`）。⚠ 该码**只在「本 hostname 只剩 released 历史行」时出现**；第 1 步已取到活行时不得被判成已释放（#275 的错误形状正是 released 历史行遮蔽活行 ⇒ 预览恒定 403，而面板显示 Allocated、签票返 201）。因此**不得把第 1 步改成 `WHERE … AND state <> 'released'` 的过滤**——那会把「只剩 released」的 host 从 403 改写成 404，并让本码变死代码。
3. **取凭证**：先查 `X-Forwarded-Uri` 的 `preview_ticket` 参数；无 ticket 再查 `__Host-fde_preview` cookie；两者皆无 → `403 forbidden`（`preview_ticket_required`）。ticket 签发 / 预览 cookie 校验 / `allocated→active` 升级已由 WP2b 实现。
4. **校验凭证（按哈希查库，不解析 `sub`；所有凭证查询显式带 `state='active'`）**：
   - ticket（bootstrap）：`h = sha256(ticket)` → 查 `preview_grants`（`kind='ticket'`）。必须满足：存在、`state='active'`、未 `revoked_at`、未过期（`expires_at > now()`）、`allocation_id` == 第 1 步的 allocation。任一不满足 → 失败分支（见下）。
   - 预览 cookie（steady-state）：`h = sha256(cookie)` → 查 `preview_grants`（`kind='session'`）。必须满足：存在、`state='active'`、未 `revoked_at`、未过期、`allocation_id` 匹配；否则 `401 unauthorized`（`preview_session_invalid` / `preview_session_expired`）。校验通过则滚动续期（刷新服务端 `expires_at`/`last_seen_at`）。⚠️ **#997**：放行是 2xx，Traefik 不会把认证响应的 `Set-Cookie` 透传给浏览器，所以「重发 cookie」在服务端记账、不在浏览器生效——续期的效果全部落在 `expires_at` 上，cookie 本身不带 `Max-Age`（见 §2.8「预览 cookie 语义」TTL 行）。
   - ticket 失败分支：
     - 不存在 / 已过期 / 格式非法 → `401 unauthorized`（`preview_ticket_invalid` / `preview_ticket_expired`）
     - 已撤销（`state='revoked'`）→ `403 forbidden`（`preview_ticket_revoked`）
     - `allocation_id` 不匹配 → `403 forbidden`（`preview_ticket_mismatch`）
     - 已消费（`state='used'`）→ 走第 6 步的**安全重放**分支（非必然 403，见下）
5. **按 `exposure` 判定**（用凭证解出的**主体身份 `user_id`**，规格 §6.5）：
   - `private`：`user_id == allocation.fde_id` **或** `users(user_id).role == 'admin'`（**显式 admin 例外，写审计 + 告警**）；否则 `403 forbidden`
   - `org-visible`：任意**有效且 `users.status='active'`** 的已认证用户 → 通过
   - `public`：不要求凭证（跳过第 3/4 步的凭证校验，但仍须过第 1/2 步 allocation 校验）；**默认不给**（规格 §6.5，仅 admin 可开）
   - 额外：`users.status='disabled'` 的用户一律拒绝（`403 forbidden`）。⚠️ 这条判的是**有凭证的主体**；`public` 不要求凭证、无主体可判 ⇒ 被禁用用户的 `public` 预览页仍可达（既有语义，非 #998 引入；带凭证那条由 `disabled` 撤销该用户全部 active grant 兜住，§2.9.3）
6. **ticket 通过（bootstrap）→ 换取预览 cookie（crash-safe，单事务）**：
   - **同一 DB 事务**内完成：① 原子消费 ticket（`UPDATE preview_grants SET state='used', used_at=now() WHERE id=$id AND state='active' AND used_at IS NULL`，影响 0 行 = 已被消费，走重放分支）；② 派生 session token（**确定性**：`session_token = "s_" + base64url(HMAC-SHA256(session_signing_key, "preview-session:" + ticket))`，**不存明文**；`session_signing_key` 为 portal 服务端密钥、永不下发）；③ 幂等创建 session grant（`INSERT ... (token_hash=sha256(session_token), kind='session', user_id, allocation_id, issuer_id, parent_ticket_id, expires_at=now()+15min) ON CONFLICT (token_hash) DO NOTHING`）并记录 **ticket→session 关联**（`parent_ticket_id`）。
   - **响应丢失后的安全重放**：ticket 已被消费（第①步 0 行）但浏览器未收到 cookie 时，同一 ticket 再次到来 → 查 `parent_ticket_id=$id` 的 session 行：若存在且 `state='active'` 未过期 → **返回同一 bootstrap 结果**（同样的 `Set-Cookie` + `Location`，因 token 确定性派生）——**不产生第二个 session token、不改状态、不 403**；若该 session 已 `revoked`/`expired`（真·重放）→ `403 preview_ticket_used`。
   - 返回 `302 Found` + `Set-Cookie: __Host-fde_preview=<session_token>; Secure; HttpOnly; SameSite=Lax; Path=/`（**不设 `Domain`**，host-only 于当前预览 host；**不带 `Max-Age`/`Expires`**——预览 cookie 是**会话 cookie**，理由见 §2.8 预览 cookie 语义的 TTL 行与 issue #997）+ `Location: <原 URL 的绝对形式，剔除 preview_ticket 参数与 fragment>`。浏览器跟随重定向后带预览 cookie 再请求，命中第 2 种凭证。
7. **预览 cookie 通过（steady-state）→ 放行**：`200` + 响应头 `X-Auth-User: <fde_name>`（Traefik `authResponseHeaders` 透传给上游；`public` 放行同样带 `X-Auth-User: <fde_name>`，取自 allocation）。

| 响应 | 含义 |
|---|---|
| `200` + `X-Auth-User` | 预览 cookie 有效（或 `public`），放行到上游 |
| `302` + `Set-Cookie` + `Location` | ticket 有效，换取预览 cookie 并跳回干净 URL（ticket 从地址栏消失） |
| `401` | ticket 无效 / 过期 / 格式非法（`preview_ticket_invalid`/`preview_ticket_expired`）· 预览 cookie 无效 / 过期（`preview_session_invalid`/`preview_session_expired`）——触发登录跳转 |
| `403` | 无凭证（`preview_ticket_required`）· 已认证但无权（exposure 越权，`forbidden`）/ 端口已释放（`allocation_released`）/ ticket 真·重放（已消费且无活跃派生 session，`preview_ticket_used`）· 已撤销（`preview_ticket_revoked`）· 不匹配（`preview_ticket_mismatch`）/ 用户已禁用 |
| `404` | hostname 无对应 allocation |

> ⚠ **交付口径（#250 裁决，2026-10-11）**：上面第 5 步的三档里**只有 `private` 被交付**，而且**根本没有任何入口能把一条 allocation 改成别的档位**
> （全仓唯一写点 = 开户时写死 `private`，`portalloc.js:101`；真机 20 条活 allocation 全 `private`）。
> `org-visible` / `public` 的判定逻辑（包括 `public` 免票短路）**保留但休眠**——决策口径：**预览不对外分享**，
> 测试环境不应变成长期可访问的「类生产」入口（会被当成生产环境）；人对人临时分享一律走 §2.8 一次性 ticket。
> 要启用长期开放，必须先推翻 `principles.md` §3 里那一行否决理由。

**CORS 预检免凭证（#241）**：`OPTIONS` **且**带非空 `Access-Control-Request-Method`（Fetch 规范定义的预检，按规范**不携带任何凭据**）→ 跳过第 3/4/5 步的凭证与 exposure 判定，直接当放行处理（`200` + `X-Auth-User`，审计 `details.grant_kind='preflight'`）； Traefik 于是把预检转发给上游 dev server，由应用自己回 `Access-Control-Allow-*`（平台不代答、也不在边缘叠加 CORS 中间件——上游已自带 `Access-Control-Allow-Origin`，再叠一层会变成浏览器拒收的「multiple values」）。边界（fail-closed 不扩大）：第 1/2 步照旧（未知 host 仍 `404`、已释放仍 `403 allocation_released`）；不带 `Access-Control-Request-Method` 的裸 `OPTIONS` 仍 `403 preview_ticket_required`；预检无主体，故**不**触发 `allocated→active` 升级（升级语义仍是「首次凭证放行」，紧随其后的真身请求照常触发）。

**deny 响应必须带 CORS 头（#241）**：deny 分支（上表 401/403/404）在**保留原状态码与 §1.1 错误信封**的前提下额外带 `Access-Control-Allow-Origin: <回显请求 Origin>` + `Access-Control-Allow-Credentials: true` + `Vary: Origin`。不带时浏览器只报 `No 'Access-Control-Allow-Origin' header is present`，把「需要预览票据」伪装成「应用 CORS 配错」。口径：带凭据故**回显而非 `*`**；只接受 `scheme://host[:port]`（含 IPv6 字面量）或字面量 `null`，非法/多值/含 CR-LF 的 `Origin` 一律不回显（防响应头注入）；无 `Origin` 则不造 CORS 头（curl 等非浏览器调用响应体字节不变）。本回显在 portal 完成（实测 Traefik v3.7.13 会把 auth 子响应的状态码/响应体/响应头透给客户端）。

失败响应体统一用 §1.1 错误信封（`code` 见上各分支；Traefik 对 401 触发登录跳转、对 4xx/5xx 原样回传，`X-Auth-User` 缺失即不放行）。

每次判定（无论通过与否、无论 ticket/session/public/预检）写 `audit_log`（`action='auth.forward_auth'`，`actor_id` = 凭证**主体** `user_id`（`public`/无凭证/预检时 `NULL`），`target` = hostname，`details` = {uri, method, exposure, result, grant_kind, subject_id, issuer_id}；`grant_kind` ∈ `ticket`/`session`/`public`/`preflight`（#241））——「谁在什么时候看了哪个端口」（原理二）。**`details` 不得记录 ticket / cookie 明文**（只记 `grant_id` 与 token 哈希前 8 位）。**forwardAuth 故障（portal 5xx / 连接失败 / 超时）→ Traefik 侧 deny-all**（默认拒绝，绝不放行；可叠加 basic-auth 兜底，规格 §6.2 / topology.md §5.2）。

### 2.8 `POST /api/ports/:id/preview-ticket` + 预览 ticket / 预览 cookie 语义

#### 签发（`POST /api/ports/:id/preview-ticket`）

浏览器 API，要求有效 session cookie（§2.5）。用于「portal 打开预览」：portal 校验当前用户对该 allocation 的可见性后，签发一次性 ticket 并返回带 ticket 的预览 URL。

> 路径参数 `:id` = `port_allocations.id`（UUID）。它的**读取面**是 §4.7a 的 `GET /api/me/ports` 与
> `GET /api/admin/fdes/:fdeName/ports`（#246 交付② 补上的那条缺失的路；在那之前没有任何列端口的 API，
> 签票只能靠人查库）。

请求：无体（空 JSON `{}`）。

响应 `201`：

```json
{
  "ticket": "pt_<随机 256-bit base64url>",
  "url": "https://alice-p-8001.fde.erix.vip?preview_ticket=pt_…",
  "expires_in": 60
}
```

| 字段 | 说明 |
|---|---|
| `ticket` | 一次性、短 TTL 的不透明 token；只可经 `?preview_ticket=` 使用一次 |
| `url` | **预览完整域**（`<fde>-p-<portLabel>.<BASE_DOMAIN>`，fde-platform §8.5；#246 后端口段是号池里的 5 位号，**不是**固定的 `40XX`）+ `?preview_ticket=`，前端**直接跳转/作为 iframe src**，不得自行拼接（规格 §8-4）。scheme/端口按**公开入口**派生（#57：dev `http://…:8090`、生产 https 默认端口不进 URL；实现 `projects.previewUrl(hostname, { publicBaseUrl: portalPublicBaseUrl })`） |
| `expires_in` | TTL 秒数（**60s ⚠️ 待决策者确认**） |

签发规则：
- 当前用户对该 allocation 的可见性必须成立：`private` → 仅 owner **或 admin**（admin 例外，写审计 + 告警）；`org-visible` → 任意已认证用户；`public` → 真公开免凭证（**默认不给，仅 admin 可开**）——签发侧同样仅 admin 可为 `public` allocation 签发 bootstrap ticket。不成立 → `404 not_found`（他人资源不泄露存在性，§1.2）。
- allocation 必须 `state ∈ {allocated,active}`；已 `released` 视同不存在 → `404`。
- **每条预览 host 各自签票**（#240：一个 FDE 开户即有一整段 allocation；#246 交付①把端口来源换成
  **全局号池 `22000–29999` 里最小的未占用对齐块**（默认 10 个一段，管理员可改），所以**具体是哪几个号
  运行时才决定**，本文档不写死端口区间——唯一真相是 `~/.erix/ports.json` 与该 FDE 的 allocation 行）：
  ticket 与派生的预览 cookie 都**绑一条 allocation / 一个 host**——`preview_grants.allocation_id` 只指向
  签票时那一条，`__Host-fde_preview` 是 host-only cookie（本节末），所以 `…-p-22000.…` 上拿到的凭证
  **不会**让 `…-p-22001.…` 免凭证通过：一段里的每个域名都要逐个签票、逐个种 cookie——**#247 交付的批量端点**
  （§4.7a `POST /api/me/ports/batch-tickets`）把「逐个签」收成**一次请求签 N 张**，票仍是逐张 per-host；
  `forwardAuth` 第 1 步按请求的 hostname 精确查 `port_allocations`（§2.7），换个 host 就查不到那张票。
  反过来也成立：**给某条 allocation 签的票不会让它指向别的 host**（`url` 由该 allocation 自己的
  `hostname` 生成，规格 §8-4 前端不得自行拼接）。
- portal 生成随机 token，只存 `preview_grants`（`kind='ticket'`，`token_hash=sha256(ticket)`，**`issuer_id` = 当前登录用户（签发者）**、`user_id` = **主体（被授权访问的身份：普通 FDE 自签 = issuer = subject；admin 代签他人 private = subject 为 admin）**、`allocation_id`、`expires_at=now+60s`、`created_ip/created_ua`）。**不存 ticket 明文**（与 `login_sessions.token_hash` 同口径）。

#### ticket 语义（`preview_grants.kind='ticket'`）

| 项 | 取值 / 语义 |
|---|---|
| 签名 / 存储 | **不透明随机 token + 服务端哈希查找**（`sha256`）；选**有状态**而非「无状态 HMAC 签名」——一次性（single-use）与撤销必须有服务端状态支撑，纯签名 ticket 无法可靠地「用一次即失效」或「显式撤销」 |
| TTL | **60s ⚠️ 待决策者确认**（覆盖人工点击/iframe 首帧的间隙，又不至于可被长期重放） |
| 一次性（crash-safe） | 首次校验在**同一 DB 事务**内消费 ticket + 派生 session + 记 `ticket→session` 关联（§2.7 第 6 步）；响应丢失后**同一 ticket 安全重放**（返回同一 bootstrap 结果、不产生第二个 session token）；仅当已消费且派生的 session 已 `revoked`/`expired` 才 `403 preview_ticket_used` |
| 撤销 | `state='active' → 'revoked'`（同事务置 `revoked_at`）即失效；**用户登出时按 `login_session_id` 血缘撤销本次会话签发的未用 ticket（#429，必选非可选，见 §2.4）**；admin 吊销 / allocation 释放另走各自路径（下表与 §2.9.3） |
| 与 allocation 释放联动 | allocation `state → released`（项目删除 / run 结束 / reaper / offboarding / 管理员改块）时，**同一事务**把该 allocation 上**仍 `state='active'`** 的凭证全部置 `state='revoked'`（同事务写 `revoked_at`）；`used`/`expired`/`revoked` **一律不动**（口径见下方「撤 grant 的口径」）；且 forwardAuth 第 2 步始终重查 allocation `state`，双保险 |
| 血缘列 `login_session_id`（#429，迁移 `0025`） | 签发该凭证的**登录会话**（`→ login_sessions.id`，`ON DELETE SET NULL`，**可空不回填**）：ticket 行在签发时写入，session 行在 forwardAuth 兑换时**继承** ticket 的值。登出撤销按此列命中（§2.4）；血缘缺失（存量/无会话上下文签发）= 登出救不了，靠自身 TTL 到期 |

#### 预览 cookie 语义（`preview_grants.kind='session'`）

| 项 | 取值 / 语义 |
|---|---|
| 生成 | ticket 首次校验通过后，forwardAuth 在**同一事务**内消费 ticket 并**确定性派生** session token（`HMAC-SHA256(session_signing_key, "preview-session:" + ticket)`，不存明文），存 `preview_grants`（`kind='session'`，记 `parent_ticket_id`），并 `302` 下发 `Set-Cookie`（§2.7 第 6 步） |
| 名称 / 属性 | `__Host-fde_preview`；`Secure`/`HttpOnly`/`SameSite=Lax`/`Path=/`、**不设 `Domain`（host-only 于当前预览 host）**；开发期纯 HTTP 按 §2.5 同法去 `__Host-` 前缀并关 `Secure`；**不带 `Max-Age`/`Expires`**（会话 cookie，#997——`Max-Age` 只有 bootstrap 那次能落地，落地即成绝对时钟） |
| TTL | 失效时机**只由服务端 `preview_grants.expires_at` 决定**：默认 **15 分钟无请求即过期**（`preview.session_ttl_seconds`，热改），每次 forwardAuth 放行都刷新 `expires_at`/`last_seen_at` ⇒ 语义是**闲置**满 TTL 才失效。⚠️ **#997**：cookie 本身**不带 `Max-Age`**——Traefik 放行（2xx）不透传认证响应的 `Set-Cookie`（dev 栈实测：只有 3xx/4xx 原样透传），`Max-Age` 落地就变成「从点开那一刻起算的绝对时钟」，与「滚动」承诺相反。**15 分钟这个数不变，仍标 ⚠️ 待决策者确认** |
| 绝对上限 | **没有**。`preview_grants` 只有 `expires_at`（`docs/data/schema.sql`），每次 forwardAuth 放行都把它刷成 `now()+TTL` ⇒ 只要两次请求的间隔短于 TTL，一枚凭证可以一直续下去，直到显式登出（血缘）、`disabled` / allocation `released` 回收。⚠️ **#998 的取舍**：改动前 cookie 带 `Max-Age`，浏览器侧意外有一条「从点开起算的绝对 TTL」上界（但它本来就不续期、也管不住库内 grant）；会话 cookie 化去掉了这条意外上界。**这是有意的产品语义，不是待办**：预览会话的判据是「有没有人在用」，有人用就续期。回收靠**登出血缘**（`login_session_id`，#429 已做的那半边）、`users.status='disabled'`、allocation `released` 三条撤销路径，**不靠绝对上界**；`#998` 拆掉的 `Max-Age` 本来就不是可靠的绝对上限（它只在 bootstrap 那一跳落地、之后永不刷新，也不管库内 grant）。要再加一条绝对上界需新列 + 迁移，目前无需求方 |
| 撤销 | `revoked_at` 置位 / TTL 过期 / allocation `released` / 用户 `disabled` / **签发会话登出（#429，按 `login_session_id` 血缘，见 §2.4）** 均失效（前三项 forwardAuth 每请求重查；登出撤销是写侧回收，forwardAuth 只看到 `state='revoked'`） |
| 上游可见性 | **预览 cookie 与 portal session cookie 都绝不到达预览上游**：二者 host-only、只在各自 host 发送；Traefik `strip-cookie` 中间件在放行后删除 `Cookie`（fde-platform §6.4）——上游 dev server 收到的请求头里**没有 `Cookie`** |

#### 撤 grant 的口径（`state → revoked`，issue #252）

三个写入口共用同一条 UPDATE 形状（`portal/src/offboarding.js` 的 `release-network-routes`、
`portal/src/portalloc.js` 的 `moveFdePreviewBlock`、`portal/src/admin.js` 的停用用户）；
登出撤销（#429，`auth.js revokeSession` 的 CTE）是第四个写入口——**命中列换成 `login_session_id` 血缘**，
但 SET 形状与谓词口径（只撤 `active`、`COALESCE` 写 `revoked_at`）与下面逐字同形：

```sql
UPDATE preview_grants SET state = 'revoked', revoked_at = COALESCE(revoked_at, now())
 WHERE allocation_id = ANY($1::uuid[]) AND state = 'active'      -- 只撤 active
```

| 点 | 口径 | 为什么 |
|---|---|---|
| 哪些状态会被撤 | **只有 `state='active'`** | forwardAuth 只认 `state='active'`（§2.7 第 2 步）⇒ 只有它还在授予访问 |
| `used` 为什么不撤 | 保留原状，连 `used_at` 都不碰 | 已消费的 ticket 是**历史事实**、本身不再授予访问；还活着的是它派生的 `session`（`parent_ticket_id` 指向它），而 session 是 active、同批被单独撤。把 `used` 塞进 `revoked` 会撞 baseline 的双向 CHECK `(state = 'used') = (used_at IS NOT NULL)`（= `preview_grants_check3`，真机即 500）；「顺手 `used_at = NULL`」虽过 CHECK，却抹掉「这张票何时被谁消费」的审计事实（**篡改历史**，禁止） |
| `expired` / `revoked` | 不动 | 已不授予访问，由 reaper 清理（本节 reaper 语义） |
| 幂等 | 撤 **0 行也算成功**，语句**无条件发** | offboarding 的撤权**不许**挂在「本次真的释放了行」上：重试路径上本 FDE 的 allocation 早已 `released` ⇒ 守卫为假 ⇒ 撤权整段被**静默跳过**（真机留下 21 条残渣、步骤却记 `done`、`last_error` 空）。因此 id 集合取本 FDE 的**全部** allocation（含历史已 `released` 的），两个计数分开写日志 |
| 存量残渣 | 一次性由迁移 `deploy/migrations/0020-preview-grant-revoke-repair.sql` 撤掉「已释放 allocation 上仍 `active`」的凭证；`used` 行按同一口径保留 | baseline 冻结（sha256）⇒ 数据修复只走增量迁移；迁移可重放（第二次零行变更），且**不碰任何约束** |
| 回归保护 | `portal/test/preview-ports.test.js` 与 `portal/test/offboarding.test.js` 的 fake **逐条同名**模拟 `preview_grants` 的 baseline CHECK（含双向的 `used ⇔ used_at`），违反 ⇒ **语句级**抛 `23514`（规则集中在 `portal/test/preview-grant-checks.js`） | 旧 fake 只模拟 `revoked ⇔ revoked_at` ⇒ 这类 bug 在单测里**结构上不可能**被发现（#252 能活到真机的根因） |

> DDL 已落地（schema.sql §4 / model.md §1.21）：`preview_grants` 表（`token_hash UNIQUE`、`kind ∈ {ticket,session}`、`state ∈ {active,used,revoked,expired}`、`user_id`→`users`（主体）、`issuer_id`→`users`（ticket 签发者，session 系统派生可空）、`allocation_id`→`port_allocations`、`parent_ticket_id`→`preview_grants.id`（ticket→session 关联，可空）、`expires_at`、`used_at`、`revoked_at`、`last_seen_at`、`created_at`、`created_ip`、`created_ua`），并加 reaper 定期清理过期行。
>
> **DDL/契约（B3/B4/B11）**：`issuer_id`（ticket 的签发者；session 为系统派生、可空）与 `parent_ticket_id`（ticket→session 关联，可空）已落 `preview_grants`；`user_id` 语义 = **主体（被授权访问的身份）**。reaper 语义：`active` 且 `expires_at <= now()` → `state='expired'`（懒打标）；allocation 释放 / 显式吊销 → `state='revoked'`（同事务写 `revoked_at`）；ticket 消费 → `state='used'`（同事务写 `used_at`）。**所有凭证查询显式带 `state='active'`**（B11）。
>
> **URL ticket 脱敏（B3）**：`preview_ticket` 是 URL 中的凭证，必须脱敏——① **审计**：`audit_log.details` 只记 `grant_kind='ticket'` + `grant_id` + token 哈希前缀，**不记 ticket 明文**；② **access log**：Traefik 原始 access log 对 `*.fde.<base>` 的 `preview_ticket` 查询参数**脱敏/不记录**（accessLog fields 排除 query，或 reconciler 对 `*.fde.<base>` 不记 query string）；③ **浏览器 history/地址栏**：第 6 步 `302 Location` 剔除 `preview_ticket`，地址栏/历史不留 ticket；④ **Referer**：预览响应统一 **`Referrer-Policy: no-referrer`**（fde-platform §6.3），ticket URL 不会经 Referer 泄漏给子资源/外链。

### 2.9 P1 本地账号生命周期（bootstrap / 建第二个 FDE / 禁用恢复 / 密码与 TOTP）

> 原则对齐（principles §4 Q3 倾向 (a)）：P1 本地账号**仅作 break-glass + bootstrap**，数量极少（admin 1~2、FDE 视 onboarding 需要），因此**不开放用户管理公开 API**，改走 **portal 侧 CLI**（跑在 portal 容器内，经 portal 唯一 DB 写方 + 审计），避免 P1 把账号管理面暴露给浏览器攻击面。OIDC 接入（P2）后日常账号走 JIT provisioning，本节 CLI 仍保留作破窗通道。

#### 2.9.1 第一个 admin（bootstrap）

```
docker compose exec portal station-portal bootstrap-admin \
  --login <login> --display-name <name> [--email <email>] [--fde-name <name>]
```

- 先迁移 DB 再执行；命令幂等：`users` 已有 active admin 时默认拒绝并提示，`--allow-extra` 才可加第 2 个（规格 §7.1：本地 admin 1~2 个）。
- 建 `users`（`role='admin'`、`auth_source='local'`、`status='active'`、`fde_name` 缺省为 NULL）、生成随机初始口令 → argon2id 哈希入 `password_hash`、生成 TOTP 种子 → 入 `totp_secret`。
- **输出**：一次性 `otpauth://totp/…` URI + 二维码（终端）+ 初始口令；**强制**首次登录后立即改口令（portal 对 `password_hash` 标记 `must_change` 或等价，见 §2.9.4）。TOTP 种子只在此处下发一次，之后不显示。
- 每步写 `audit_log`（`auth.bootstrap_admin`）。

**SQL 兜底**（仅 portal 无法启动时的恢复路径，⚠️ 危险）：直接 `INSERT` `users` 行——必须用与 portal 相同的 argon2id 参数生成 `password_hash`、以 base32 正确编码 `totp_secret`；此路径绕过审计与哈希一致性检查，**用完即弃、事后必须补齐审计**。

#### 2.9.2 第二个及后续 FDE 用户（P1 用 CLI）

```
docker compose exec portal station-portal user create \
  --login <login> --role fde --fde-name <name> [--display-name ...] [--email ...]
```

- 建 `users`（`role='fde'`、`auth_source='local'`、`status='active'`、`fde_name=<name>`，`fde_name` 全局唯一）；生成初始口令 + TOTP 种子，同上输出。
- **只建账号，不建容器**：容器的子网/网络/端口/模板由 onboarding workflow（规格 §7.2）作为**单独的 admin 动作**触发（H-B D-1/D-6/D-10）。P1 需第二个 FDE 用户 = 先本命令建账号，再跑 onboarding。
- 每步写 `audit_log`（`user.create`）。

> 选型说明（⚠️ 已按 principles §4 倾向并写死，供决策者确认）：P1 **不新增公开用户管理端点**（`POST /api/users` 等），避免把「建账号 + 下发 TOTP 种子」这类高敏操作放进浏览器攻击面；P2 接入 OIDC 后由 IdP 承担 provisioning，本地 CLI 仅作破窗。若决策者要求「管理员在 UI 里建第二个 FDE」，再补 `POST /api/users`（admin-only）+ 复核 TOTP 下发通道——本期不做。

#### 2.9.3 禁用 / 恢复

```
station-portal user disable --login <login> [--reason "..."]
station-portal user enable  --login <login>
```

- `disable`：`users.status → disabled` + `disabled_at=now()`；**同事务**吊销该用户全部 `login_sessions`（`revoked_at`）、`preview_grants`（**只吊销 `state='active'` 的凭证**——`used` 是历史事实，保留原状，见 §2.8「撤 grant 的口径」/#252）、`api_tokens`。此后登录（§2.2）、forwardAuth（§2.7 第 5 步 `users.status='disabled'`）、internal 归属均拒绝。**容器停止/runner token/LLM 虚拟 key 吊销属 offboarding（规格 §7.3），是独立命令**，不在本命令内。
- `enable`：`status → active`、清 `disabled_at`；**无自动恢复路径**（model.md §1.1 状态机）。恢复后用户需重新登录、重新签发预览 ticket。
- 审计：`user.disable` / `user.enable`（actor = 执行 admin）。

#### 2.9.4 密码 / TOTP 策略

| 项 | 策略 |
|---|---|
| 口令哈希 | **argon2id**；参数（⚠️ 待决策者确认，倾向 OWASP 2026）：`m=19 MiB, t=2, p=1`；本地账号与 OIDC 账号分离（OIDC 无 `password_hash`） |
| 口令强度 | 长度下限 **12**（⚠️ 待决策者确认；**现状未实现**，`validatePassword` 只校验「非空 + ≤上限」，本单不引入最小长度——见 §2.6a）；不做复杂组合规则；自助改密要求**新口令不得与当前相同**（§2.6a）|
| 首登强制改密（#255，工单 `feat-261013-03`）| **已实现**：`users.must_change_password`（迁移 `0021`，`NOT NULL DEFAULT false`）+ 受限会话门（§2.11a）+ 出口 `POST /api/me/password`（§2.6a）。置 `true` 的只有两条**代设**路径：`admin.createUser`（新建与同名 disabled 行重新激活**两条分支都置**）与 `admin.resetUserPassword`；**`cli.js bootstrap-admin` 故意不置**（它打印的那枚口令就是本人第一次看到的那一枚，再要求改密是空转，且会把 dev/CI 的 bootstrap 账号锁进改密屏——不对称的理由写在代码注释里，由测试钉住）。存量行不回填（吃 `DEFAULT false`）⇒ 升级不会把已部署环境全员锁死 |
| 口令重置 | 管理员面 `POST /api/admin/users/:id/reset-password`（§12）：置 `must_change_password=true` 并**吊销该用户全部会话**（防旧会话续用）；CLI `station-portal user set-password --login <login>`（admin 本地执行）同口径。**自助**改密走 §2.6a（保留当前会话、只吊销其它会话）。**忘记口令**自 issue #1034 起**也走公开 API 自助**（§2.3c 邮箱验证码，零会话可调用）：与 §12 的差别在旗标与调用者——**管理员代设 ⇒ `must_change_password=true`**（逼用户再改一次），**本人凭码自设 ⇒ `false`**（刚重设完又逼他改一次是折腾）；会话两边都是**全量吊销**。**自 issue #1087 起三条口令变更路径同口径**：管理员重置与本人改密也 bump `users.auth_epoch` 并作废未消费的 `login_pending`（此前只有自助重设会 bump ⇒ 被盗账号被管理员重设后，攻击者手上那枚未完成的 pending 仍能换出会话）；本人改密额外把**当前会话**随新 epoch 重签（§2.6a）。`actor_id` 天然不同（管理员 vs 本人），审计里两条路径可区分 |
| TOTP | **强制**（规格 §7.1；现状对未注册账号不成立，见下注）：RFC 6238 `SHA-1 / 6 位 / 30s`，校验窗口 ±1 步 + 单码防重放（同 30s 窗口内同码只接受一次）；种子 base32，仅 bootstrap/`user create` 时下发 |
| TOTP 重置 | `station-portal user reset-totp --login <login>`：重生成种子并输出 otpauth URI/二维码；**强制该用户重新走两步登录** |
| 限流 | 登录爆破与 TOTP 连续失败走 §2.2/§2.3 的 `429 rate_limited`（`Retry-After`） |

> **口令哈希实现注（P1 skeleton）**：⚠️ P1 骨架实现暂用 Node 内置 `crypto.scrypt`（不新增依赖）；argon2id 的参数本身仍待决策者确认，切换时按自描述哈希（`algo$…$salt$hash`）平滑迁移，登录成功时对旧格式自动 rehash。
>
> **TOTP 强制范围（现状，issue #50）**：未注册 TOTP（`totp_secret` 为 NULL 或空串）的本地账号登录**口令直通建会话**，不强制第二因素（用户决策 2026-09-22，实现 d605015）；经 CLI 建号（§2.9.1/§2.9.2）与 `reset-totp`（上）一律下发种子，故这些账号仍是强制两步。表格中的「**强制**」是规格 §7.1 的设计目标，现状按本注执行（详见 §2.1）。
>
> ⚠️ 待决策者确认：TOTP 本身是否保留为**强制**（规格 §7.1 已写「强制 TOTP」，此处按已决处理，仅算法参数留待确认；**现状**：未注册 TOTP 的账号已口令直通，故「强制」只对已注册 TOTP 的账号成立，见上注）；admin 数量上限是否收紧为 1。

### 2.10 授权矩阵（P1）

四类主体：`admin`（本地破窗 admin）、`普通 FDE`（本人资源）、`同租户已认证`（`org-visible` 的观者）、`公开`（未认证 / `public` 观者）。资源归属默认按「当前登录用户」过滤，他人资源一律 `404`（§1.2）。

| 主体 | 自己的项目 | 自己的会话/run | 自己的审批（**未交付**，§4.8）| 预览访问（exposure） | 用户管理 / 全局 |
|---|---|---|---|---|---|
| `admin` | 读/写/删；运维视角可**读全部 FDE 项目**（每次读他人资源写审计 + 告警） | 读/写/stop；运维视角可读全部会话/run | 决定自己的审批单；运维视角可读全部审批单 | 可对任意 allocation 签发 ticket（含 `private` 他人；`issuer_id`=admin、主体 `user_id`=admin，forwardAuth 按主体 + **admin 例外**放行并写审计）与开 `public` | 建/禁用/恢复用户、重置口令/TOTP、吊销会话/ticket、offboarding（§2.9） |
| `普通 FDE` | 仅本人项目（他人 → `404`） | 仅本人 session/run | 仅本人审批单（他人 → `404`） | 本人 `private` + 任意 `org-visible` + `public`；**不得开 `public`**（`403 forbidden`，§4.7） | 无 |
| `同租户已认证` | ✗（`404`） | ✗（`404`） | ✗（`404`） | 仅 `org-visible` allocation 的预览（ticket 绑定其 `user_id`） | 无 |
| `公开`（未认证） | ✗（`401`/`404`） | ✗ | ✗ | 仅 `public` allocation 的预览（无凭证，审计 `actor_id=NULL`） | 无 |

> 口径补充：`org-visible`/`public` 的预览仍需经 portal（§2.8 签发 ticket / 直接跳转），且 forwardAuth 每请求重查 `users.status` 与 allocation `state`（§2.7）；「同租户可见」只是 exposure 的放宽，不等于可读他人项目/会话/run 数据。
>
> **LLM 额度/用量（#808）**：普通 FDE 可通过 `/api/me/llm-quota`、`/api/me/llm-usage`（§2.14 / §2.15）读**自己的**额度/用量；**他人不可**——这两个端点人**一律**取 `session.user.fde_name`，**无 `fde_name` 参数面**，结构上看不了别人的账。读**别人**的额度/用量仍走 admin-only 的 §4.10。
>
> **ticket 的 `issuer_id` 与主体 `user_id`（B4，三处口径一致）**：签发（§2.8）记录两者——`issuer_id` = 谁签的（登录用户），`user_id` = 主体（被授权访问的身份）；forwardAuth 的 `private` 判定（§2.7 第 5 步）用**主体** + **admin 例外**；审计（§2.7）同时记 `subject_id`/`issuer_id`。普通 FDE 自签 = issuer = subject = owner；admin 代签他人 private = issuer = subject = admin。

### 2.11 跨站请求防护（#234，工单 `feat-261013-01`）

**威胁模型**：session cookie 是 host-only 会话 cookie + `SameSite=Lax`（§2.5）。Lax 只挡「跨站子资源/XHR 携带 cookie」这一半；登录端点在拿到 cookie 前根本不需要 cookie，一发给 `POST /api/auth/login` 就能把用户种成攻击者的会话（登录 CSRF）。本部署又在 Traefik 后面、入口多个（伞域名入口与宿主 tailnet IP 入口，取值见冷层），cookie 自身不区分发起方。故补一道**不读 cookie、不靠配置项**的服务端防线，并把拒绝写审计（可观测）。

**落点**：`portal/src/http.js` 的纯函数 `checkSameOrigin({method, originHeader, secFetchSiteHeader, hostHeader, forwardedHostHeader})` + 豁免包装 `csrfGateFor(req, pathname)`，在 `routeApi` 里、**分派到任何 handler 之前**统一执行（故拒绝一定发生在副作用之前；`POST /api/login` 的 307 兼容跳转也在这道防线之后）。测试：`portal/test/csrf-origin.test.js`。

**作范围**：只有写方法 `POST / PUT / PATCH / DELETE` 参与校验（方法名大小写不敏感）；`GET / HEAD / OPTIONS` 一律放行——SSE `GET /api/sessions/:id/events`（§5）与预览 ticket 的 302 兑换（§2.7/§2.8）都是 GET，不得被打断。

**豁免端点**（无 CSRF 语义，不进防线）：

| 端点 | 为什么豁免 |
|---|---|
| `/api/internal/*` | 容器 → portal（§9），per-container token 鉴权、**不带 cookie**，攻击者的页面伪造不了 Bearer token |
| `/api/forward-auth` | Traefik 回调（§2.7），它的 `Origin` 是**被代理预览页面**的 origin，天然不等于 portal host；不豁免则每个带凭据的预览请求都会被误杀 |

**判据**（按顺序，任一命中即定论）：

| # | 条件 | 结果 |
|---|---|---|
| a | `Sec-Fetch-Site` 为 `cross-site` 或 `cross-origin` | **拒**（fail-closed 优先：即使 `Origin` 缺失、即使用户看着同源）。先看 SFS 再看 Origin：它是浏览器给的、页面不可伪造，而 Origin 可被中间代理改写。`cross-origin` **不是 SFS 的规范取值**（合法只有 `same-origin` / `same-site` / `cross-site` / `none` 四个），这里是**防御性多接**：多接一个不存在的值不会漏、方向仍 fail-closed |
| b | `Sec-Fetch-Site` 为 `same-origin` | **放行**（真同源，即使 Origin 缺失或畸形——部分浏览器/隐私模式同源的 XHR 不带 Origin）。**`same-site` 不在本判据**（返修，理由见下方） |
| c | 否则若有 `Origin` | 解析出 **authority（`host[:port]`）**与「请求自身的 authority」比：**优先 `X-Forwarded-Host`**（本部署 Traefik `trustForwardHeader: false`，会按真实连接覆写），无则 `Host`。相等 ⇒ 放行，不等 ⇒ 拒。**`same-site` 就落在本判据** |
| d | 两者都没有 | **放行**（curl / CLI / 容器内脚本；否则现有 e2e 与运维脚本全挂）。`Sec-Fetch-Site` 的未知值（如 `none`）不算结论，继续走 c/d；`same-site` 且 `Origin` 缺失也走到这里 ⇒ 放行 |

**为何 `same-site` 不能直接放行（返修，2026-10-13）**：`same-site` 的规范语义是「**同注册域、不同 origin**」，而本站**整站坐在同一个注册域 `erix.vip` 下**：portal 在 `station.fde.erix.vip`、FDE 预览在 `alice-p-22000.fde.erix.vip`。于是从预览 host 发的 XHR，浏览器给的 `Sec-Fetch-Site` 正是 `same-site`；而 session cookie 是 **host-only + `SameSite=Lax`**（§2.5），`SameSite` 判的也是注册域 ⇒ **cookie 照样被带上**（Lax 不挡同站），CORS 只让它读不到响应、**写副作用已经发生** = 教科书意义上的 CSRF。拿旧判据（`same-site` 直接放行）这道防线会在**本站最现实的场景**（任意 FDE 预览 host 上跑的、agent 写的应用去 POST portal API）直接失效，根本走不到 Origin 比对。现口径：`same-site` 一律落到判据 c（同注册域但不同 origin ⇒ 不等 ⇒ 拒 `origin_mismatch`）；`same-site` 且 Origin 缺失 ⇒ 落 d 放行（与旧口径一致，**不新造严格性**）。回归门：`portal/test/csrf-origin.test.js`。

**归一化**：小写、剔首尾空白、剥掉**与该 scheme 相同**的默认端口（`http:80` / `https:443`）；**非默认端口必须保留**（现网 dev 栈就是带端口的两个入口（伞域名入口与宿主 tailnet IP 入口，取值见冷层），把端口丢了就是拿 8090 与 80 当同源）。同源基线从请求自己的 Host 派生 ⇒ **零新增配置项**，两个入口天然各自成立（互不充当对方的基线）。

**只比 authority、不比 scheme（契约点，理由写进代码注释）**：本部署处在 http（dev 入口，取值见冷层）与 https 共存的过渡期，portal 又常在边缘卸载 TLS，`X-Forwarded-Proto` 与 Origin 的 scheme 不总是同形；拿 scheme 参战会把「同一个站点的 http/https 两面」误杀成跨站。CSRF 要防的是**别的站点**带本站 cookie 发写请求，同站不同 scheme 不构成这个威胁，所以 scheme 只用在上表的默认端口归一化。

**畸形一律拒（绝不「解析失败当同源」）**：`Origin` 不可解析 / 多值（重复头被 Node 拼成 `a, b`）/ 含空白或制表或 CR-LF / 带路径（与 #241 的 CORS 形状口径一致）/ opaque `null` ⇒ 拒；有 `Origin` 但请求自身 authority 缺失或不合法（无 Host、XFH 多值、带 scheme）⇒ 也拒。`Sec-Fetch-Site` 的多值同样按 token 展开：**跨站 token 只要出现过就算跨站**（同站 token 洗不白它，fail-closed）。

**拒绝响应**：`403` + 新错误码 `cross_origin_forbidden`（`retryable=false`，`details={origin, sec_fetch_site, method}`，**不含 cookie**），响应头带 #241 那套 CORS deny 头（`corsDenyHeaders(origin)`，§1.2）——否则浏览器只报 `No 'Access-Control-Allow-Origin'` 而看不到真实原因；无 Origin / 畸形 Origin 时不回显（防响应头注入），状态码不变。

**审计**：每次拒绝写一条 `auth.csrf_denied`，`actor_id=NULL`，`target=` 只有 path（F2：剔掉所有 query，§2.7 口径），`details` 同错误信封的 `details`。`.catch(()=>{})`：审计写失败不得影响响应。

> ⚠ **语义变化（调用方需知；本单只做到源码级判定，真机浏览器验收另跑）**：原先在**预览 host 的页面里**用 `fetch(portal API, {credentials:'include'})` 的调用方，会被这道防线拒。完整链（返修后口径）：预览 host 与 portal **同注册域不同 origin** ⇒ 浏览器给 `Sec-Fetch-Site: same-site`，而 host-only + `SameSite=Lax` 的 cookie **仍会随请求发出**（Lax 按注册域判，不挡同站），所以它是真 CSRF 而不是「只是 CORS 读不到」⇒ 防线在判据 **c**（Origin authority 比对）把它拒掉（写副作用已发生才拒 = 没有这层就拦不住）。只有在**真跳注册域**（如 `https://evil.example`）时才会命中判据 a。口径：预览应用**本来就不该调 portal API**（#212/#263：portal cookie 在预览 host 会被边缘剥除，**读路径早就断了**），所以这不是回归。要读平台数据请经 portal 自己的页面/路由，或由平台侧下发。
>
> 残余风险（不属本单）：① `X-Forwarded-Host` 优先意味着**绕过 Traefik 直连 portal 端口**的客户端可以自选 XFH 来凑成同源（在 docker 网络内才能直连，与「攻击者必须能诱导用户浏览器发请求」的 CSRF 前提不叠）；② 防线只防跨站写请求，**不替代** SameSite 与登录限流；③ http 入口上的 CSRF 仍受「明文信道可被直接 MITM」限制，scheme 不参与判定不会削弱也不会加强这一点（§2.5）。


### 2.11a 受限会话门（#255，工单 `feat-261013-03`：首登强制改密）

**要治的是什么**：管理员开户与重置口令都是**代设**——那枚口令由 admin 生成、由 admin 转交，中间任何人（转交渠道、聊天记录、工单）都可能看到它。此前只要把它输进登录框，就能拿它把平台**全用完**，「请首次登录后改口令」在契约里只是一句愿望（§2.9.4 旧行）。本门把它变成机制：**这枚口令还没经过本人的手 ⇒ 除了改它，哪儿也去不了**。

**判据**：会话有效（`login_sessions` 未吊销未过期、`users.status='active'`）且 `users.must_change_password = true` ⇒ 该会话**受限**。受限只改变「能碰哪些 `/api/*`」，不改变身份、不吊销会话、不影响预览（见放行清单最后一条）。

**落点**：`portal/src/http.js` 的常量 `RESTRICTED_SESSION_ALLOWLIST` + 纯判据 `restrictedSessionAllows(method, pathname)`，在 `routeApi` 里**紧跟 #234 CSRF 门之后、分派到任何 handler 之前**执行（与 #234 同一层 ⇒ 拒绝一定发生在副作用之前）。**两道门不共用豁免表**：#234 看「这个请求有没有 CSRF 语义」，本清单看「改密之前必需不必需」，只是恰好有几条重叠。测试：`portal/test/must-change-password.test.js` 第 ③ 段。

**放行清单**（与代码常量逐条一一对应，每条在代码里带 `reason`；用例逐条钉住「必需项一条不能少」）：

| 方法 + 路径 | 为什么必须放行 |
|---|---|
| `GET /api/me` | 受限会话的唯一数据源：前端靠它拿「我是谁 + 为什么被弹去改密」（§2.6 的 `must_change_password`）。挡掉它 = SPA 只看见一片 403，不知道该把用户送去哪儿 |
| `POST /api/me/password`（**不限方法**）| 受限状态的**唯一出口**（§2.6a），挡掉就是死锁。整条路径放行而不挑方法：非 `POST` 该由路由自己回 `405`，不能被门改写成 403——403 会让前端以为「连改密这条路也被锁了」 |
| `POST /api/auth/logout` | 登出永远可达：不想改密的人至少能换账号/退出；挡住它会把人钉在一个自己进不去的会话里 |
| `POST /api/auth/login`、`POST /api/auth/login/totp`、`POST /api/auth/login/email-code`、`POST /api/auth/login/email-code/resend` | 登录的三个第二步与重发不得被挡（§2.2/§2.3/§2.3a/§2.3b）：第一步此刻还没有会话，本门对无会话请求本就无效；列进来是防「受限用户重新登录」被自己的旧会话形状误伤（受限账号的旧 cookie 会跟着新登录请求一起发出），也让清单与 §0.1 端点表对齐 |
| `POST /api/auth/login/preflight` | 登录第一步同族（#1220 identifier-first）：preflight 只问「这个登录名要过哪些因素」，此刻**还没有会话**、也**不产生会话**——本门对它本来就无效；列进来是防受限用户的旧会话 cookie 把它误伤成 403 |
| `POST /api/login`、`POST /api/logout`（**旧路径**）| ⚠ **新旧两条都覆盖**：`POST /api/login → 307 → /api/auth/login`（§0.1）这对重写在本门**之后**，所以旧路径**确实会走到本门**（不是「到不了所以不用列」）。不列，一个还带着旧会话 cookie 的受限用户连「重新登录」「退出」这两个动作本身都会被 403 锁死 |
| `GET /api/site` | #450 A2 的 host 信息端点（§2.12）**本身就是公开端点**（无会话也 200、只回**本面那一个**对外 base URL），拿「欠不欠改密」去挡它不自洽；而它被挡的后果不是 403 而是**静默降级**——前端路由守卫把「site 不可用」当成 fail-open（不改道、不跳转），于是受限会话在错的 host 上照样渲染出一片 404 的页面 |
| `* /api/forward-auth` | ⚠ **本单最大的雷**：Traefik forwardAuth 回调（§2.7）。`routes.js` 的 `authRequestHeaders` 白名单带 `Cookie` ⇒ 浏览器 cookie 会原样进这条回调；而它的语义是「这片预览该不该放行」，被门挡成 403 `password_change_required` 时 **Traefik 只把它当成认证失败** ⇒ 该用户 `*.fde.<base>` 名下**全部**预览端口一起挂，而他要改的只是口令 |
| `* /api/internal/*`（前缀）| 容器 → portal（§9）：per-container Bearer token 鉴权、**不带登录 cookie**，改密状态与它无关（与 #234 的豁免同一批理由）|

清单之外 ⇒ `403` + §1.2 的 `password_change_required`（`details = {action:"change_password", endpoint:"POST /api/me/password"}`）。

**四条边界（写死在实现与测试里）**：

1. **只管 `/api/*`**：静态资源与 SPA 外壳不在本门之下（`serveStatic` 在 `route()` 里另有一条路），`/api/health` 与 `/healthz` 在 `routeApi` **之前**就被 `route()` 接走。改密屏本身就是 SPA 页面，挡掉 JS/CSS 或挡掉探针会让人连「去改密」的界面都打不开 / 把「全员欠改密」误判成站点故障——那是自我锁死，不是防线。
2. **无会话 / 会话无效 ⇒ 不挡**：401 的语义完全归各 handler（§1.2 `unauthorized`）。本门只处理「已认证但欠一次改密」，所以它**不会**把任何既有 401 变成 403。
3. **`HEAD` 按 `GET` 判**（HEAD 是 GET 的子集，同一份放行理由同样成立）；清单里 `/api/me` 是**精确匹配**而非前缀，否则 `/api/me/ports` 会被误放。
4. **`admin` 也被挡**：判据只看那一列，与 `role` 无关——代设口令这个场景对 admin 同样成立。

**成本**：门只在**清单之外**才解析会话，并与 `requireSession` 共用**请求内缓存**（`resolveSession`，`Symbol` 键挂在 `req` 上）⇒ 全链路仍是**每请求一次** `login_sessions` 查表，不是两次（用例 `每请求恰查一次 login_sessions` 钉住放行与拦截两种形状）。`GET /api/me` 原本手写的查表也已收编进同一条路（两条 401 与旧写法逐字同义，响应体不变）。

**不写审计**（与 #234 的 `auth.csrf_denied` 刻意不同）：受限会话下 SPA 的每个轮询都会撞门，审计会被客户端重试刷成噪声；而「欠改密」这个状态本身已经由 `user.password_changed`（§2.6a）与管理员代设/重置那两条审计钉住，可观测性不缺。

**前端怎么知道（两个入口，同一份事实）**：登录响应顶层的 `password_change_required`（§2.2/§2.3，拿到 cookie 的那一刻就知道）与 `GET /api/me` 的 `user.must_change_password`（§2.6，刷新后还能拿到）。二者与门的判定同源（同一个 `users.must_change_password`），不允许各自维护一份。改完密（§2.6a）**当场解锁**：当前会话保留、旗标清零，同一 cookie 的下一个请求就恢复 2xx。

**⚠ 本单不含前端**：迁移默认值不回填 + `bootstrap-admin` 不置旗标 + `createUser`/`resetUserPassword` 才置 `true`，三件事合起来保证「已部署环境升级后不会有人被锁住」；但**被代设过口令的人一旦被门挡住，本单里唯一的出口是 `curl`/API 调用**（改密屏是后续前端工单）。残余风险见本条。

**残余风险**：① 前端未交付 ⇒ 被代设口令的用户目前只能靠 API 自己改密（§2.6a），若忘了这一步会以为自己被锁死；② 门只覆盖 `/api/*`，**不覆盖**已经签出去的预览 ticket / 预览 cookie（§2.8）——受限用户手上已有的预览 cookie 在 TTL 内照样能用，这与「预览归预览、门户归门户」的既有口径一致，本单不收紧。

### 2.12 `GET /api/site`（#450 A2 / feat-261202-01：**按面下发**的对外 URL，**公开、零秘密、两面互不暴露**）

**要治的是什么**：#450 的 A1 把**边缘**隔离做实了（用户入口 `/api/admin/*` ⇒ 404、管理台入口除白名单外的 `/api/*` ⇒ 404，见 [`../deploy/edge-routing.md`](../deploy/edge-routing.md) §2），但**前端还不知道自己在哪个 host 上**：SPA 是同一份、hash 路由不变，两个 host 都把它发下去。于是「在用户 host 上打开 `#/admin/users`」的观感是「页面在、API 全 404」。A2 只做一件事：**让每个 host 只服务一个应用、彼此严格隔离**——本端点按**请求 host** 只下发「这一面」的对外 URL（用户面 `userBaseUrl`、管理台面 `adminBaseUrl`），前端据此判定「我在不在管理台 host」：不在 ⇒ 用户面对 `#/admin*` 直接回 `/`；在 ⇒ 管理台面上把非管理台路径**同 host 路由改道** `/admin/users`。**不再有跨 host 跳转**，两面**互不暴露对方地址**（用户面拿不到管理台 URL 是**设计**，不是降级）。

**请求**：`GET /api/site`（无参数、无 body）。

**响应** `200 application/json`——**按面下发，只含一个键**（两面严格隔离、互不暴露对方地址）：

- 用户面（请求 host ≠ `config.adminPublicBaseUrl` 的 host）：

```json
{ "userBaseUrl": "http://station.fde.erix.vip:8090" }
```

- 管理台面（请求 host = `config.adminPublicBaseUrl` 的 host）：

```json
{ "adminBaseUrl": "https://admin.fde.erix.vip:9443" }
```

判面只看请求 host（`X-Forwarded-Host` 优先、其次 `Host`，取第一个值、剥端口、小写）；判不出 host 的直连与测试桩按**用户面**处理。

| 字段 | 语义 | 来源（**不新增配置项**） |
|---|---|---|
| `userBaseUrl` | 用户面（`station.<伞域>`）的对外 base URL，`scheme://host[:port]` | `config.portalPublicBaseUrl`，即 `resolvePublicBaseUrl()` 的产物——**就是今天喂给 agentd 的 `ERIX_STATION_BASE_URL` 那一个**（§9），前端/容器/预览 URL 共用同一口径；**只在用户面下发**，管理台面不出现本键（值原样发自 portal/src/http.js:1459） |
| `adminBaseUrl` | 管理台（`admin.<伞域>:9443`）的对外 base URL | `config.adminPublicBaseUrl`（A1 的 `resolveAdminPublicBaseUrl`：`https://<adminHost>[:<adminPort>]`，**443 时不带端口**，与 websecure 分支同口径）；**只在管理台面下发**，用户面不出现本键（值原样发自 portal/src/http.js:1453） |

**三条口径（都写进了单测）**：

1. **公开**：无 session cookie 也 `200`。登录页在**跳转之前**就要用它（否则「在管理台 host 上不知道自己是管理台」= 死锁），所以它不可能要求会话。同理它也在 #255 受限会话门的放行清单里（§2.11a）：公开端点拿「欠不欠改密」去挡，既不自洽，后果又只是**静默降级**（前端 host 闸 fail-open）。
2. **零秘密 + 严格隔离**：响应**按面下发、只含一个键**——用户面键集合恰好 `['userBaseUrl']`、管理台面恰好 `['adminBaseUrl']`（`portal/test/http.test.js` 逐字钉住）。**两面互不暴露对方地址**：用户面拿不到 `adminBaseUrl` 是**设计**，不是降级。不回版本号、镜像、host 清单、`ADMIN_IP_ALLOWLIST` 或任何运维面信息——这个端点对匿名访问者可见，多一个字段就是多一条信息泄露面。
3. **两个入口都可达**：用户入口由 portal 的 catch-all 直接命中；管理台入口由 `routes.js` 的 `admin-auth` 允许面（`/api/auth`、`/api/me`、`/api/site`）命中，并在 `admin-deny-api` 的排除列表里**逐条互补**（deny 优先级 300 > 允许 200，漏一条就是「deny 把允许的那条吃掉」）。`portal/test/routes.test.js` 用**规则求值器**（不是字符串匹配）断言「管理台入口上 `/api/site` 的赢家是 `admin-auth` 而非 `admin-deny-api`」。

**错误**：非 `GET` ⇒ `405 method_not_allowed`（与 `/healthz` 同口径，**不新增错误码**）。其余情况下本端点不产生业务错误（程序真发原文 portal/src/http.js:135）。

**客户端口径（前端 `stores/site.ts` + `lib/hostGate.ts`）**：拿不到（网络 / 5xx / 超时 / 形状不对）⇒ **fail-open，不改道、不跳转**（判不出自己在哪个面就不替用户换地址）；失败后缓存 30s 再重试，并发导航只发一次请求（单飞）。判据与落点见 `portal/frontend/src/lib/hostGate.ts`（纯函数，四行矩阵逐条单测：不在管理台 host ⇒ `allow`、`/login` / `/change-password` ⇒ `allow`、`/admin*` ⇒ `allow`、其余 ⇒ **同 host** 改道 `/admin/users`）。用户面那一半在 `router.ts`：`#/admin*` ⇒ 回 `/`，**只认正面证据**（`userBaseUrl` 的 hostname 命中当前 host）；判不出 host 一律 fail-open（否则管理台面 `adminBaseUrl` 拿不到时会把 `/admin*` 全弹走、管理台直接打不开）。

**附：请求语言（locale）——服务端下发的文案按它出语言（#803 S1）**。这一条是全请求级的通用行为（不只影响本端点），登记在此是因为它是唯一面向匿名客户端、讲「客户端怎么告知服务端自己要什么」的入口小节。谈判顺序：`Cookie: locale=`（白名单 `zh-CN` | `en`，脏值忽略）→ `Accept-Language`（按 q 值，`zh*` ⇒ `zh-CN`、`en*` ⇒ `en`，`*` 与其他语言落回）→ 缺省 `zh-CN`（**缺省必须还是 `zh-CN`**，是既有契约）。这套谈判只适用于「带得上请求头」的浏览器面；内部通道 `/api/internal/*` 的语言另有来源（按该请求所属用户的 `users.locale`，#845，见本节末段）。它决定两类**服务端拼装、随响应下发**的文案的语言：

1. **错误响应的 `message`**：响应体仍是 `{ error: { code, message, retryable, details } }`（形状不变）；抛出点显式给了英文（`HttpError` 的 `en`）才在 `en` 下出英文，**没给的地方照旧出中文**（渐进覆盖，不是 bug）。口径说准确些（#803 返修 m7，原来写「`Error.message` 恒为中文」过于绝对）：**带中文原文的抛出点在补上 `en` 之前照旧出中文**，那些抛出点的中文原文是日志与审计检索的依赖、**不许动**；但**上游异常的消息不经谈判**（例：`LlmGatewayError` 由 `portal/src/llm-gateway.js` 抛出、本来就是英文；`portal/src/http.js` 的请求 catch 里也有直接把 `err.message` 发出去的出口，不走文案挑选），所以**不要把「响应里的 `message` 恒为中文」当契约写进客户端**。
2. **运行时设置的 `label` / `hint`**（见 §4.21）：按 locale 选 `labelEn` / `hintEn`；**只给中文就出中文**。

两类都**不改输出字段名**（前端零改）。谈判在 `portal/src/locale.js`（零依赖纯函数）；错误出口接在 `portal/src/http.js` 的请求 catch（每请求只谈一次），管理台读侧接在 §4.21 的 GET（传请求 locale），**写侧 PUT 的回包与 GET 同一套谈判**（#803 返修 M1）：保存成功回的那个 `item` 会被前端拿去**顶掉表格里的那一行**，恒中文等于「英文页面保存一次，那一行当场变回中文」。恒中文的面不变：**审计台账、`validate()`/校验错误消息**（日志与审计要语言稳定可检索）。管理面（`/api/admin/*`）由 `portal/src/admin.js` 抛的**校验与操作类错误已按请求语言出**（英文对写在抛出点、`Error.message` 仍是中文原文）；`portal/src/http.js` 自身经 `throw new HttpError` 抛给客户端的中文错误（Content-Type 校验、退役端点、令牌/口令/邮件验证码、幂等与请求形状校验等）也已按同一写法补上英文对（`en` 写在抛出点、`Error.message` 仍是中文原文、错误体形状不变、`en` 不外泄）；会话面（`/api/sessions/*`，`portal/src/sessions.js` 的 `SessionError`）与目录面（`/api/dirs`、`/api/files/*`、`/api/file`，`portal/src/dirs.js` 的 `DirError`）经 `throw` 抛给客户端的中文错误也已按同一写法补上英文对（`en` 写在抛出点、`Error.message` 仍是中文原文、错误体形状不变、`en` 不外泄，`DirError` 的 `retryable` 语义一字未动）；本批（#803 S2-D）一批中小模块经 `throw`/`return` 抛给客户端的中文错误也已按同一写法补上英文对（`portal/src/llm.js` 的 `LlmError`、`git-hosts.js` 的 `GitHostError`、`runtime-settings.js` 的 `RuntimeSettingsError`、`idempotency.js` 的 `IdempotencyError`、`upload-settings.js` 的 `UploadSettingsError`、`tls-cert.js` 的 `TlsCertError`、`secrets.js` 的 `SecretError`、`queued-inputs.js` 抛的 `SessionError`、`gitlight.js` 抛的 `DirError`，以及 `portal/src/http.js` 内一处 `days` 校验的 `HttpError`；英文对写在抛出点、`Error.message` 仍是中文原文、错误体形状不变、`en` 不外泄，`LlmError.retryable` / `IdempotencyError.retryable` / `TlsCertError.step` 等自带字段语义一字未动）；经 `fail(field, message)` 一类变量消息 helper 转发的中文（`git-hosts.js` / `runtime-settings.js` / `upload-settings.js` 内的 helper，以及 `llm.js` 的 `validateSlotModel` 经 `fail(message)` 转发者）本批未接、照旧出中文；内部通道（`/api/internal/*`，即 runner ↔ portal）经 `throw` 抛给 runner 的中文错误也已按同一写法补上英文对（`portal/src/internal.js` 的 `InternalError`，以及 `portal/src/artifacts.js` 里从同一模块 import 的同一个 `InternalError` 类在本文件抛出的中文错误；英文对写在抛出点的 `en`、`Error.message` 仍是中文原文、错误体形状不变、`en` 不外泄）。**但补了英文对 ≠ 内部通道会自动出英文**：这条通道的语言**不看请求头**（runner 两个都不发），而是取**该请求所属用户的 `users.locale`**（#845，详见下一段）。其余文件（`macros*.js` / `market.js` / `delegation.js` / `platform-prompts.js` / `notifications.js` / `macro-*.js` 等）逐片补，**没补的照旧出中文，不是故障**，不经 `throw` 的直发点与透传上游消息也在逐片推进。

**内部通道的语言取自「这条请求属于谁」（#845）**：语言谈判只看请求自带的 `Cookie: locale=` 与 `Accept-Language`，而这条通道**根本没有浏览器、也没有 cookie 罐子**——runner 的出站请求**两者都不发** ⇒ 在这里等 cookie 永远等不到（#803 E 片补好的英文对因此一直出不了面）。修法在平台侧：**平台对每条内部请求都认得出发起人，而且认得他的查询本来就 JOIN 了用户表**——`portal/src/internal.js` 的 `authenticateContainer()` 在既有的 `JOIN users u` 里**多取一列 `u.locale`**（零额外查询、零新增 SQL 往返），`http.js` 的 `handleInternal` 把它挂成 `req.localeHint`，兜底 catch 的语言选择**先读时归一再落回**：`normalizeUserLocale(req.localeHint)` 把合法值收成 `'zh-CN'`/`'en'`、非法或空收成 `null`，`null` 才过 `?? resolveRequestLocale(req)` ⇒ **内部通道的错误语言 = 该请求所属用户的 `users.locale`（过白名单归一之后）**；该列自迁移 `0058` 起 `NOT NULL DEFAULT 'zh-CN'`（库里不再有 `NULL`），但读侧归一仍在：**读不到 / 脏值 ⇒ hint 归一为 `null`** ⇒ 仍逐级落回请求头、再落回缺省 `zh-CN`（对合法值而言与之前逐字相同）。**为什么归一做在「读的时候」而不是指望库里干净**：迁移 0048 刻意不给 `users.locale` 写 DB CHECK（见 `deploy/migrations/0048-users-locale.sql` 注释），手工写进库的值照样读得出来 ⇒ 不归一的话 `''` 会被 `??` 当成「已设」而吃掉整个请求头回退、`'zh'`/`'fr'` 不在白名单却也被当「已设」而挡住回退、`'EN'` 更因 `pickMessage` 只认精确 `'en'` 而误出中文；归一之后这些统统按「未设」处理。runner **一行代码都不改**，镜像不重建、容器不重启。

**浏览器路径不受影响（必须说清的那一半）**：`req.localeHint` **只在 `/api/internal/*` 鉴权后设置**，`portal/src/locale.js` 的 `resolveRequestLocale` 本身**一字未改**、继续**只按请求自带的 `Cookie: locale=` / `Accept-Language` 谈判**（cookie 白名单优先，其次 `Accept-Language` 按 q 值择优，最后缺省 `zh-CN`）⇒ 账号里的 `users.locale`（即 `req.localeHint`）**绝不在浏览器路径上插队**（要钉的语义是「账号值不许插队」，而不是「只有 cookie 说话」；#828 P2b 刚修完「过期账号值顶掉用户当场选的语言」，那条修复不许被 #845 回退；这条性质由 `portal/test/internal-locale.test.js` 的防回归例钉住：属主 `locale='en'` + `Cookie: locale=zh-CN` 的浏览器请求仍必须逐字出中文）。**为什么不用「挂 hint」之外的方案**：runner 发 `Accept-Language` / `Cookie` 要给没有浏览器的通道造 cookie 罐子，而且要重建镜像、重启每个人的容器；容器 env 下发 ⇒ 改语言要重建容器；任务记录加一列 ⇒ 多一个迁移、纯绕路（平台本来就能现查）。在此之前「这条消息补了英文对」在内部通道上不等于「界面会出英文」，现在这一条已成立（英文对在抛出点、语言在属主 profile 上）。

**还有两类文本不在本契约的射程内，别把它们算成「没翻」**：① **写进记录里的错误文本**——它**写一次、被读多次**，服务端写入那一刻并不知道将来读它的人用哪种语言。宏 run 的**分派失败 `reason`** 已按 #850 改成**存稳定机器码 + 由界面按语言渲染**：未知 templateKind 落 `dispatch_failed:unknown_template_kind`（portal/src/macro-dispatcher.js:446），前端 `zh-CN` 出「分派失败：未知的模板类型」（portal/frontend/src/i18n/locales/zh-CN.ts:2401）、`en` 出 `Dispatch failed: unknown template kind.`，**未知值原样显示**（不吞、不空），这条不再算「没翻」；执行器写进 `reason` 的其余内容是运维调试串（`dispatch_failed: <原 message>`，portal/src/macro-dispatcher.js:446），照旧原样存、原样回传。审查整改正文（`remediation_text`）等其余成品串要本地化仍需**存 code + 参数、由界面渲染**，那是数据结构改动，不是补 `en` 能解决的。② **未捕获的编程断言**（plain `Error` / `TypeError` / `RangeError`）——`http.js` 的兜底 catch 发**按请求语言选的固定文案**（#843：`en` → `internal error`，其余 → 「服务器内部错误」，原文 portal/src/http.js:1258），**仍不读 `err.message`**，这类中文只进日志，补 `en` 是白做。**判据**：抛出点的类型是不是 `http.js` 映射链里那些业务 `*Error` 类；不是就别补。

---

---

### 2.13 API 令牌（#736：脚本 / agent 不再走登录、不再寄邮件）

> **当前状态（#1324 切片 0a #1339 + 0b #1340 之后）**：三个管理台端点（签发/列表/吊销）**已启用**（`TOKEN_ROUTES_ENABLED=true`，`portal/src/http.js`）；`api_tokens` 表已与容器 per-container token 统一（`kind` = `container` | `agent_api`、`container_id`、`name` 可空）；Bearer 认证缝按 `kind` 路由 + 路由白名单（见下文「凭据统一」）。容器通道（`/api/internal/*`）走 `authenticateContainer`，**只**读 `api_tokens`（kind=`container`）；旧列 `containers.runner_token_hash` 回落已由 contract 迁移（0079）移除。

长期 runner、脚本、agent 要调 portal API，以前只能「登录换会话 cookie」；开了邮箱
验证码的账号每次口令步都寄一封真邮件且永远拿不到会话。`api_tokens` 表早已存在（DDL
`docs/data/schema.sql:128`）且很长一段时间里代码里零 INSERT；`mintToken`（连同已启用的签发/列表/吊销端点）已在切片 0a/0b 落地，所以本节现在写的是已交付行为，不再是它要补的空缺。

**设计口径（已拍板）**：
- **签发权**：只有 admin 能签（代 FDE）；本期**不做**自助签发。
- **不设过期**：表里没有 `expires_at`（本期不加列），靠吊销。
- **`scopes` 本期只支持空数组**：请求体给了非空 `scopes` ⇒ `400 scopes_unsupported`（不留死列；程序真发原文 portal/src/http.js:2045）。
- **明文** = `st_` + base64url(32 字节随机)（约 45 字符；前缀原文 portal/src/api-tokens.js:12）；库里只存 `sha256(明文)` 的 hex
  （与会话 `token_hash` 同口径，`portal/src/auth.js`）；明文**只在签发响应里出现一次**。
- **令牌 id 是 uuid**（baseline 既定，与全局 §3.4「字符串前缀主键」口径不一致，因该表早于该约定）；
  **无 `created_by` 列**（「谁签的」只记在审计里）。

**认证缝**（`Authorization: Bearer <明文>`）：
- 只认 `Bearer` 一种 scheme，其他 ⇒ `401 unsupported_scheme`（程序真发原文 `Authorization 只支持 Bearer scheme` portal/src/http.js:6385）。
- **cookie 与 Bearer 同时出现 ⇒ `400 ambiguous_credential`**（不猜客户端想哪个；程序真发原文 portal/src/http.js:6375）。
- **优先级只有一条**：cookie 与 Bearer **同现即拒**（上条 `ambiguous_credential`）。因此只存在两种形状：
  只带 cookie ⇒ 走既有会话路径，**不发** `X-Auth-Method`；只带 `Authorization: Bearer` ⇒ 查令牌，
  命中则回 `X-Auth-Method: api_token`（cookie 命中不发该头）。**不要把“cookie 优先”读成“两个都发拿 cookie”**——
  那是 400，不是优先级。
- token 认证的会话对象与 cookie 会话**同一个形状**（下游 handler 一行不改），仅多挂
  `viaToken: true` 供审计/日志区分；`session.id` 为 `null`（无 `login_sessions` 行）。
- **受限会话门语义不变**：`must_change_password=true` 的账号拿 token 同样只开受限集合。
- **`last_used_at` 节流**：只在 `last_used_at IS NULL OR last_used_at < now() - interval '5 minutes'`
  时用**一条条件 UPDATE** 写（不先读再写）。
- **token 请求一律不发 `Set-Cookie`**（含会话续期那几处）。
- `POST /api/auth/logout` 带 Bearer ⇒ `400 logout_not_applicable_for_tokens`（令牌只能被吊销；程序真发原文 portal/src/http.js:1486）。**同一次 logout 请求同时带 cookie 与 Bearer ⇒ 先报 `400 ambiguous_credential`**（与上面认证缝同一凭证歧义拒绝）；只有 Bearer 时才是 `logout_not_applicable_for_tokens`。
- CSRF/Origin 闸不改逻辑：Bearer 请求不带 cookie ⇒ 不构成 CSRF 面（无 Origin 的 curl 照旧放行）。

**凭据统一（issue #1324；切片 0a #1339 + 0b #1340 —— 已实现）** —— #1324 上已拍板的结论：
- `api_tokens` 有 **`kind`**，CHECK 写死 `('container', 'agent_api')`（以后要 `user` 再加加法 CHECK 迁移）与 **`container_id`**（`kind='container'` ⇒ NOT NULL，`REFERENCES containers(id)` 默认 `NO ACTION`；`agent_api` ⇒ NULL）。迁移 `0074-api-tokens-kind.sql`；contract 迁移 `0079` 已把旧列 `containers.runner_token_hash` / `token_generation` / `rotated_at` **删除**——`api_tokens` 是容器凭据的唯一真值（不再有双写双认回落）。
- **`name`**：`api_tokens.name` **可空**；容器令牌**没有名字**（`NULL`）——管理台列表靠容器 + `created_at`/`last_used_at`/`revoked_at` 识别。`UNIQUE(user_id, name)` 换成**只约束 `kind='agent_api'` 的部分唯一索引**（重名 ⇒ `409 token_name_taken`，吊销不释放标签）。
- **`scopes`** 原样保留、v1 继续不用（不删；作用域机制是下面的路由白名单）。
- **不过期**：容器令牌靠容器生命周期/轮换/吊销；`agent_api` 令牌 v1 不加 `expires_at`。
- Bearer 认证缝按 `kind` 路由 + **路由白名单**：`container` 令牌只在 `/api/internal/*` 有效；`agent_api` 令牌只在 `/api/agent/*` 有效（且属主必须非 admin）。令牌 kind 与路由不匹配 ⇒ `403 forbidden`；未知/已吊销/过期令牌 ⇒ `401 unauthorized`（容器路径吊销行沿用 `401 token_revoked`；有效的 `agent_api` 令牌打到内部缝 ⇒ `403 forbidden`，已吊销或属主停用的 ⇒ `401`）；一枚有效的 `agent_api` 令牌若其属主**本就是 admin 或事后被提为 admin**，在认证时同样被拒 ⇒ `403 forbidden`（签发时的 admin 属主拒签不是唯一的闸；属主经认证查表的 `r.is_admin` 读出，且拒绝发生在写 `last_used_at` 之前）。`X-Claim-Token` 仍只是租约 fencing，不是身份。
- `/api/agent/*` **不收会话 cookie**（cookie + Bearer 同时出现 ⇒ 同上 `400 ambiguous_credential`；只带 cookie ⇒ `401 unauthorized`）——**且 cookie 凭证类型检查先于受限会话门**，所以一个仍欠改密的会话发 cookie-only 请求是 `401 unauthorized`，绝不会是 `403 password_change_required`（Bearer-only 的 `agent_api` 令牌若属主欠改密仍走那道门 ⇒ `403`，该语义不变）。合法的 `agent_api` Bearer 通过认证守卫后交给 `agent_api` 路由分发（§2.18）；它不认识的路径（如未知子路径）仍落 `404`。
- 轮换 = 吊销旧行 + 插新行（替代 `token_generation` 式自增）；吊销永不删行。`api_tokens.id` 保持 baseline 的 `uuid` PK。
- 管理台列表（§2.13.2）加 `kind` 过滤，并展示容器令牌（字段：`kind`、`container_id`、`container`、`name`、`created_at`、`last_used_at`、`revoked_at`；不含 hash/明文）。

**端点**（均走 `requireSession`，目标用户按 `login` 解析）：

#### 2.13.1 `POST /api/admin/users/:login/tokens`（签发）
- 体 `{name, scopes?, kind?}`：`kind` 默认 `agent_api`（其它值 ⇒ `400 validation_failed`，`details.field='kind'`）；`name` 必填、trim 后 1..40 字符（否则 `400 validation_failed`）；
  `scopes` 缺席或 `[]` 合法，非空 ⇒ `400 scopes_unsupported`。
- 非 admin ⇒ `403 insufficient_role`；目标用户不存在 ⇒ `404`；**目标用户是 admin** ⇒ `403 forbidden`（`agent_api` 令牌属主必须非 admin）。
- **同账号名字在 `kind='agent_api'` 内唯一**（部分唯一索引 `WHERE kind='agent_api'`；吊销**不删行**所以同名也不释放）
  ⇒ 撞名 ⇒ `409 token_name_taken`（不冒 500）。
- 限流：单独一个计数器（键 `auth-token-mint:user:<id>`，默认 10/小时，只在**真签发成功**时计数，
  撞名 409 / 校验失败不烧配额）；越界 ⇒ `429 rate_limited` + `Retry-After`。
  旋钮在 `config.authTokenMintRateLimit`（env `AUTH_TOKEN_MINT_RATE_LIMIT_MAX` /
  `_WINDOW_MS` / `_BLOCK_MS`，条目上限沿用共用的 `RATE_LIMIT_MAX_ENTRIES`）。
- 成功 ⇒ `201 {id, name, scopes: [], created_at, token: "<明文，仅此一次>"}`。
- 审计 `auth.token_created`，`details` 只 `{token_id, name, user}`（**不含 hash/明文**；审计动作原文 portal/src/http.js:2187）。

#### 2.13.2 `GET /api/admin/users/:login/tokens`（列表）
- 可选 `?kind=container|agent_api` 过滤；其它值——**包括空串 `?kind=`**——⇒ `400 validation_failed`（`details.field='kind'`）；`kind` 缺省（不是空串）⇒ 全列（含容器令牌）。
- ⇒ `200 {tokens:[{id, kind, container_id, container, name, scopes, created_at, last_used_at, revoked_at}]}`（**不返 hash**；
  含已吊销，按创建时间升序；容器令牌 `container` = `{id, fde_name, container_name}`，否则 `null`；容器令牌 `name` 为 `null`）。**不审计**。

#### 2.13.3 `DELETE /api/admin/users/:login/tokens/:id`（吊销）
- 幂等：重复吊销返 `200 {status: "revoked", already_revoked: <bool>, runs_cancelled: <int>}`（第二次 `true`）。
- **吊销会取消这把令牌的在飞 agent-api run**（#1362 切片 3c-2，`docs/design/agent-api.md` §7.1）：`revoked_at` 提交后（新请求已被认证缝拒绝，fail-closed），`portal/src/agent-run.js#cancelPortalRunsForToken` 把「`subject_type='agent_api'` 且 `subject_id` **等于这把令牌 id**」的会话上、`executor='portal'` 且处于 `queued`/`running`/`cancelling` 的 run 逐个收敛：该 run 的 pending 调用方工具调用置 `cancelled`（每条补一条排在 `run_end` 之前的 `agent_tool_result` 事件），run 转 `finished` 且 `termination.reason='aborted'`，`run_end` 恰写一条，并记一条 `agent_api.run_cancelled` 审计（`details` = `{session_id, run_id, token_id}`）。响应里的 `runs_cancelled` 就是这些 run 的条数。**作用域是令牌不是用户**：`kind='container'` 令牌没有这种会话（吊销它在这里什么都不取消，容器 run 仍归自己的租约/offboard 那套管），而 disable / offboard **用户**仍走 `provisioner#terminateActiveRuns`。`already` 分支同样调用（幂等：没有活跃 run 就零动作）；取消失败只告警——吊销本身已经提交（之后回带工具结果得 `409 tool_call_expired`，§2.18.7）。 恢复不会悬空：每 run 的取消会**先重试一次**，仍失败就把该 run 推到 `status='cancelling'`（`cancel_requested_at` 用 `COALESCE` 落），那正是执行器 tick 与 backstop 会接手的形状；在此之上执行器**每拍做一次吊销令牌兜底扫**（`agent-run.js#cancelRunsOfRevokedTokens`），所以取消失败的 run、或 portal 进程重启留下残腿的 run，最迟下一拍就会被收敛。 拾取这一侧不依赖那一扫：执行器绝不会给「令牌已吊销或已失踪」的 agent_api 会话起 Worker，所以兜底扫每拍的额度只决定残余 run **什么时候**被收敛，不会决定被吊销令牌的会话是否继续跑。
- 按 user 维度过滤：跨账号/查无该账号下这个令牌 ⇒ `404`（防横向吊销）。
- 真吊销时审计 `auth.token_revoked`，`details` 同 2.13.1（审计动作原文 portal/src/http.js:2242）。被取消的在飞 run 另记一条 `agent_api.run_cancelled`（见 §2.18 审计命名空间）。

**实现**：业务在 `portal/src/api-tokens.js`（`mintToken` / `findActiveByToken` /
`findActiveTokenForRouting` / `findApiTokenUser` / `touchToken` / `listTokens` / `revokeToken` / `revokeContainerTokens` / `ensureContainerToken`）；认证缝在 `http.js`
的 `resolveSession` / `requireSession`（kind 路由白名单）与 `internal.js` 的 `authenticateContainer`（容器令牌，带旧列双认）；端点在 `http.js` `handleUserApiTokens`。
**迁移**：`0074-api-tokens-kind.sql`（expand：kind/container_id/name 可空/部分唯一索引/回填）与 `0075-chat-sessions-subject.sql`（chat_sessions 主体列，expand）。测试：`portal/test/api-tokens.test.js`
（假库，含 kind 白名单 / admin 属主拒签 / list kind 过滤）+ `portal/test/api-tokens-container-auth.test.js`（双认）+ `portal/test/api-tokens-db.test.js`（**真库腿**——需 `TEST_DATABASE_URL`）。

**最小用法（脚本/agent）**：

```sh
PW=$(cat "$STATION_DEV_PASSWORD_FILE")  # 变量取值见冷层 `~/projects/docs/station-dev-machine.md`
# 1) 管理员登一次拿会话（admin 口令直通，不发邮件）
curl -sk --resolve admin.fde.erix.vip:9443:127.0.0.1 -c /tmp/adm.jar -X POST \
  https://admin.fde.erix.vip:9443/api/auth/login -H 'Content-Type: application/json' \
  -H "Origin: https://admin.fde.erix.vip:9443" -d "{\"login\":\"admin\",\"password\":\"$PW\"}"
# 2) 代目标 FDE 签一枚（明文只响应一次，自己存好）
curl -sk --resolve admin.fde.erix.vip:9443:127.0.0.1 -b /tmp/adm.jar -X POST \
  https://admin.fde.erix.vip:9443/api/admin/users/alice/tokens \
  -H 'Content-Type: application/json' -H "Origin: https://admin.fde.erix.vip:9443" \
  -d '{"name":"ci-probe"}'      # ⇒ {id, name, scopes:[], created_at, token:"st_…"}
# 3) 用令牌调 API（不登录、不带 cookie、不发邮件）——agent_api 令牌只在 `/api/agent/*` 被接受
#    （切片 1：agent_api Bearer 交给 agent 路由分发；未知子路径 ⇒ 404）；拿它打 `/api/me` 之类其它路由 ⇒ 403 forbidden
curl -sk --resolve admin.fde.erix.vip:9443:127.0.0.1 -H 'Authorization: Bearer st_…' \
  https://admin.fde.erix.vip:9443/api/agent/sessions   # 认证通过（切片 1：交给 agent 路由分发）
```

> 令牌存哪：本机约定进凭据目录（600，不入库不提交，路径见冷层 `~/projects/docs/station-dev-machine.md`）。丢了只能重签——
> 库里只存 sha256，**没人能再看到它**（列表也不返 hash）。

### 2.14 `GET /api/me/llm-quota`（#808：普通 FDE 读自己的周期额度）

用户面「我自己的额度」。**与 §4.10 管理侧同源投影**：字段口径、`spend_scope` 判据、「查不到 / 无读数一律 `null`、不得猜 0」全部走同一个 `projectQuota`，本端点**只加一层身份语义**：人**一律**取 `session.user.fde_name`，**不接受** `fde_name` 查询/路径参数（结构上看不了别人的账）。无 `fde_name` ⇒ `400 fde_name_required`（与 `POST /api/me/password`、`/api/me/git-credential` 同口径）。

| 项 | 口径 |
|---|---|
| 方法 + 路径 | `GET /api/me/llm-quota`（无参数；非 GET ⇒ `405 method_not_allowed`）|
| 鉴权 | `requireSession`（未认证 ⇒ `401`）；普通 FDE 与 admin 都只能读**自己**（无参数面）|
| 成功 `200` | `{ quota, reason }`：有 active litellm 绑定 ⇒ `{ quota: { budget_usd, budget_period, max_budget, budget_duration, budget_reset_at, spend, remaining, spend_scope, model }, reason: null }`（字段与 §4.10 GET budget **同形**（两侧都含 `model`；`/api/me/llm-quota` 的 `model` 就是顶栏徽标用的那个主模型名）；无 active 绑定 ⇒ `{ quota: null, reason: "no_binding" }` |
| 错误 | `401`（未认证）；`400 fde_name_required`（无 `fde_name`）；`405 method_not_allowed`；`5xx` `LlmGatewayError`（网关挂了**原样抛出**，**绝不**吞成 `no_binding` 空态——吞了会把「网关不可达」显示成「你还没绑定」）|
| 缓存 | 进程内 30s（按 `fde_name` 分桶）。为什么 30s：网关把 key 花费写回聚合态默认 60s 一拍，比这更快的缓存/轮询只会**放大网关压力而不增加信息**。**只缓存成功值**，抛错不写缓存（否则一次网关抖动会被粘成 30s 空态）|

> **为什么不自己算 token / 周期**：同 §4.10——`spend` 是运行计数器，只有 `budget_duration` 非空才按周期归零（⇒ `spend_scope='period'`），无额度时是终身累计（⇒ `'lifetime'`）；`spend_scope` 是前端已用标签的**唯一依据**。
> **为什么网关错不吞**：`getSelfQuota` 只把底层 `getFdeBudget` 抛的 `LlmError(code='not_found')` 收成 `no_binding`；`LlmGatewayError` / 其他异常**原样向上抛**。实现见 `portal/src/llm.js` 的 `getSelfQuota` / `createQuotaCache`；行为以 `portal/test/llm-quota-self.test.js` 为准。
> **`model` 字段（#1092：无会话时也显示当前主模型）**：`quota.model` = 当前配置的主模型名，与会话详情 DTO 的 `model` **同一份真相源** —— `fde_llm_bindings.main_model_name`（`getFdeLlmConfig` 的 `config.main.name`），只是**搭 quota 的便车**带出（零新增请求），好让顶栏「当前模型」徽标在**完全没有会话**时也能渲染（顶栏是全局位置，「当前模型」是 FDE 级信息，与会话无关）。**但刷新时机与会话 DTO 不同**：本字段走 `ctx.selfQuotaCache` 的 **30s 进程内缓存**（上表「缓存」行），而会话 DTO 随 `openSession` / `refreshSession`（run 终态）即时刷新——所以前端徽标取数**会话值优先**（`store.sessionModel || quota.model`），无会话时才落到本字段。**（会话值优先带来的陈旧窗口：若绑定在会话空闲期间被改，会话值可能一直显示旧名，直到下一次会话详情刷新（`openSession` / run 终态 `refreshSession`）；此时 quota 的轮询更新不会覆盖会话值——这是刻意的（会话内的显示以该会话读到的值为准），不是缺陷。**`reason: "no_binding"`（无 active 绑定）时 `quota` 整体为 `null`，**自然没有 `model`**（`getFdeBudget` 在打网关 keyInfo 前就抛 `not_found`，压根取不到）；旧后端不带该键时前端按 `undefined` 处理 ⇒ **不显示、不拿空串/占位值补**。

### 2.15 `GET /api/me/llm-usage?days=30`（#808：普通 FDE 读自己的近 N 天用量）

用户面「我自己的用量」。**直接委托** `getFdeBudgetUsage`（不复制逻辑），投影与上限与管理侧 §4.10 usage 逐字一致。人同样**只取 `session.user.fde_name`**，无参数面。

| 项 | 口径 |
|---|---|
| 方法 + 路径 | `GET /api/me/llm-usage?days=30`（非 GET ⇒ `405 method_not_allowed`）|
| 参数 `days` | 缺省 30；**只要出现 `days`（含空串 `?days=`）就必须是 1–90 的整数**，否则 `400 validation_failed` + `details.field='days'`（逐字对齐管理侧 `/api/admin/fdes/:fde/llm/usage`）|
| 鉴权 | `requireSession`（未认证 ⇒ `401`）；普通 FDE 与 admin 都只能读**自己**|
| 成功 `200` | `{ days: [{ date, spend, prompt_tokens, completion_tokens, total_tokens, api_requests }], totals: { spend, total_tokens } }`（日期区间按本地 UTC+8 算，向 LiteLLM 传 `timezone=480`；形状逐字同 §4.10 usage）|
| 错误 | `401`；`400 validation_failed`（`details.field='days'`：非整数 / <1 / >90）；`400 fde_name_required`；`405`；`404 not_found`（无 active 绑定）；`5xx` `LlmGatewayError` |

> 本端点**不走 30s 缓存**（只 `llm-quota` 缓存）：日聚合比额度读重，但用量变化不敏感于 30s，且默认只给一个固定窗口（30 天），无需再加缓存层。实现见 `portal/src/llm.js` 的 `getSelfUsage`。

---

### 2.16 本人 Git 凭据三件套：`/api/me/git-credential`（#777 A4 补登记）

这是 §10（**管理员**面 `PUT|GET|DELETE /api/admin/fdes/:fdeName/git-credential`）的**自服务对应面**：
只有两个差异——**人从会话取**、**方法集不同**。实现：`http.js:1415-1453` + `portal/src/git-credential.js`。

- **谁能调**：`requireSession`（任何已登录用户，**没有角色门**——admin 走同一条码路）。`fde_name` **一律取
  `session.user.fde_name`**，不接受任何路径/query/body 里的名字 ⇒ **结构上看不了别人的凭据**（与 §2.14/§2.15 同一口径）。
  账号没分配 `fde_name` ⇒ `400 fde_name_required`（`http.js:1417-1420`，不是 403：「不是权限不够，是这个账号没有可写的地方」）。
  其余方法 ⇒ `405 method_not_allowed`（`http.js:1452`）。
- **`GET` 响应（逐字）**：`{ "items": [ { host, protocol, username, token } ] }`——`token` **永远是掩码**，
  形态是 `****` + 后 4 位（不足 4 字 ⇒ 整个 `****`，`git-credential.js:263-265`）；**响应里不存在明文密钥这一回事**。
  来源是**两份文件**（平台那份优先，遗留 home 那份只读展示；同 host 两处都有时取平台那份，因为那才是实际生效的）；
  **`username` 或 `token` 缺任一就不列这一行**（`git-credential.js:512-539`）。
- **`PUT` 请求**：走 §1.5 的 `Content-Type` 闸（这条**有** `requireJson`）+ 体 `{ host, username, token, protocol? }`。
  校验全部 `400 validation_failed`，`details.field` 逐字是 `host` / `username` / `token` / `protocol`
  （`git-credential.js:35-58`、`:338-353`）：`host` 必为合法 DNS 主机名且 ≤253（带 `://`、路径、端口以外的东西都拒），
  `username` 非空且 ≤255 不含控制字符，`token` 非空且 ≤**4096**，`protocol` 只 `http`/`https`（可缺）。
  ⚠ **`host` 不必先在 `git_hosts` 注册**：查不到就用 `https`（`git-credential.js:355-370`），本站**不拦**。
  成功 `200 {host, username, configured: true}`——**三个字段里没有 `token`**（不回显，也不回掩码）。
- **`DELETE` 请求与管理员面的关键差异**：本面是 **JSON body `{host}`**（`requireJson` + `readJsonBody`，
  `http.js:1442-1450`），而 §10 的管理员面是 **`?host=<host>` 查询参数**。两个面形状不同，抄错就是 `400`。
  成功 `200 {host, deleted: true|false}`——平台文件里本来就没这个 host ⇒ `deleted:false` 且**仍 `200`**
  （天然幂等，不是 404）。副作用：重写平台文件 + 清遗留 home 文件的同 host 行 + 抹对应的 `git-cli` 配置。
- **副作用与审计**：写目标 = 平台独占的 `platform/git/credentials`（mode `0644`，容器内 ro 挂载，
  `git-credential.js:18-19`）；`PUT` 另写 `audit_log`（`admin.git_credential_set`）、`DELETE` 写
  `admin.git_credential_deleted`——**details 只有 `fde_name` / `host` / `deleted`，从结构上不可能泄 token**。
  `PUT` **不碰**遗留 home 文件（旧代次容器只认它，清了会当场断认）。

### 2.17 `GET /api/health`（就绪探针，#777 A4 补登记）

与 `/healthz` 同一个 handler（`http.js:1218-1237`）：非 `GET` ⇒ `405 method_not_allowed`；DB 就绪
⇒ `200 {status:"ok", version:{station,revision,builtAt}}`（`partialBuffer` **只在有缓冲实例时**才出现，additive）；
不就绪 ⇒ `503` + 标准错误信封 `migration_failed`。**无需鉴权**（它就在路由分派之前），健康检查只看 `res.ok`、
不解析 body。`version` 三格读不到时全是 `unknown`（#586）；本端点**不**报引擎版本（那在 §4.16）。

### 2.18 Agent API 面：`/api/agent/*`（已实现——切片 1 + 2 + 3a + 3b：5 个端点 + SSE §2.18.5 + 工具结果 §2.18.7 + portal 执行器/Worker 与取消实际 abort + 调用方工具中继 + 工具面上的内置 `recall_read` 与 platform-fixed system prompt（切片 3c-1）+ 令牌吊销取消在飞 run（切片 3c-2，§2.13.3）；契约见 `docs/design/agent-api.md`）

> 给调用方的独立对外 HTTP 面（Bearer `api_tokens` 且 `kind='agent_api'` + SSE；**不收 cookie**；**无容器执行**——run 在 portal 进程内用引擎库执行）。**切片 1（`portal/src/agent-api.js`）实现 §2.18.1–§2.18.4 与 §2.18.6（建会话 / 续会话 / 查状态 / 历史 / 取消）：run 以 `executor='portal'`、`status='queued'` 与 `tool_snapshot` 创建，**不排入 `run_queue`**（尚无执行器）。切片 2（#1359）补上 §2.18.5（SSE 事件流——复用 §5 会话 SSE 传输、属主 token 限定，额外补发 pending `agent_tool_call`）与 §2.18.7（工具结果端点——CAS `pending → done|error` + `agent_tool_result` 事件 + 审计，同事务）。切片 3a 已落地 portal run 执行器 / Worker / `runToolLoop` 与取消实际 abort（`portal/src/agent-run.js` + `portal/src/agent-run-worker.js`；见 `docs/design/agent-api.md` §9）。切片 3b 已落地调用方工具中继（`portal/src/agent-tools.js`）：模型发起的每一次工具调用会被写成一行 pending 的 `agent_tool_calls`，加**同 seq** 的 `agent_tool_call` 事件，加 `agent_api.tool_call` 审计——全部在同一个事务里——然后这个 run 就等下面的 §2.18.7。** **切片 3c-1 已落地剩下的「模型面前」部**：引擎工具面就是 caller 声明 + 内置 `recall_read`，没有第三样（`portal/src/agent-run-worker.js#createWorkerToolSurface`；它经 portal 的 store 读会话账本，**完全不经过 caller 中继**，因此不产生 `agent_tool_calls` 行也不写审计），system prompt 则是平台固定的版本化常量（`portal/src/agent-prompt.js`；caller 声明只以数据身份进入）。版本逐 run 记账：`run_start` 的 `run_events` payload 现在在 `tool_snapshot` 旁边带 `prompt_version`——**是一个不在 SSE 白名单的事件上的 additive 字段**，所以响应形状与流式契约都不变。**切片 3c-2 落地了 §7.1 的「吊销」那一半**：吊销拥有某个 `agent_api` session 的令牌，就取消那个 session 的在飞 run（pending 工具调用 → `cancelled`，run → `finished` + `aborted`）——见 §2.13.3；调用方不需要改任何东西，只需知道被吊销的令牌到处都拿不到 `200` 了（对这样被取消的调用，§2.18.7 回 `409 tool_call_expired`）。 现有 session 路由拒绝 `agent_api` session（`origin='agent_api'`、`subject_type='agent_api'`），session 列表默认排除。

#### 2.18.1 `POST /api/agent/sessions` — 创建 session（可选启动首个 run）

- Body `{text?, tools?}`；**只要带了 `text`，`tools` 必传**（每次 run 的调用方工具声明，见设计草案 §6.1）。必须带 `Idempotency-Key` 头（走现有 `idempotency_keys` 账本）。
- ⇒ `202 {session_id, run_id?, state}`。
- 错误：`400 validation_failed`、`401 unauthorized`、`403 forbidden`、`409 llm_not_configured`、`409 llm_model_not_found`、`409 idempotency_key_reuse`（同 key 已完成但请求体不同，§1.4）、`409 idempotency_conflict`（并发同 key 未收敛，`retryable: true`）、`429 rate_limited`（**三道**闸共用这个码：每令牌请求限流、每 owner 4 个并发 portal run 上限，以及——issue #1362——每令牌同时活跃 portal run 上限（默认 4，可在管理台 §4.21 改，键 `agent_api.max_active_runs_per_token`）；只有令牌那一道的响应体带 `details = {scope: 'token', limit, active}`）。

#### 2.18.2 `POST /api/agent/sessions/:id/messages` — 继续 session

- Body `{text, tools}`（每次启动 run 都**必须**带 `tools`；不传历史——平台从 transcript 账本构建上下文）。必须带 `Idempotency-Key`。
- ⇒ `202 {run_id, state}`。
- 错误：同上加 `404 session_not_found`、`409 run_in_progress`。

#### 2.18.3 `GET /api/agent/sessions/:id` — session 状态

- ⇒ `200 {session_id, title, state, last_seq, current_run?, last_answer?, pending_tool_calls[]}`。
- 对外 `state`：`idle` | `busy` | `done` | `error`（`aborted` 不是状态；被取消的 run 是 `finished` + `termination.reason='aborted'`）。

#### 2.18.4 `GET /api/agent/sessions/:id/messages` — 完整历史

- Query `?after_seq=&limit=`。`content` 从 transcript 投影（`transcript_rounds`）得来，不是 `messages.content`。
- ⇒ `200 {messages[], tool_calls[], last_seq}`；`tool_calls[]` 按 `seq` 合并 `agent_tool_calls` 行。

#### 2.18.5 `GET /api/agent/sessions/:id/events` — SSE 事件流 *（已实现——切片 2）*

- 仅属主 token（`user_id` + `subject_type='agent_api'` + `subject_id=token.id`）；跨 token ⇒ `404 session_not_found`（不泄露存在性）。
- 游标：`Last-Event-ID` 头或 `?last_event_id=` query（传输语义同 §5——共享一套传输，不是第二套实现）。无游标 ⇒ 不重放持久历史；游标超出会话 `last_seq` ⇒ `404 not_found`。成功连接写 `agent_api.sse_connected` 审计（失败连接不写）。
- 事件类型是现有 `run_events` 类型加 `agent_tool_call`（`{call_id, tool, args}`）与 `agent_tool_result`（`{call_id, status, ok}`）。每次连接（含无游标首连）都把本会话仍 pending 的 `agent_tool_calls` 行作为 `agent_tool_call` 事件补发，保证调用方绝不漏答尚未回答的调用；若某 pending 事件已被本次持久补发覆盖（`seq > last_event_id`）则不重发。流式档片段 `seq: null` 不落库。流跟 §5 会话传输生命周期（15s 心跳；客户端断开前一直开着——与浏览器会话流一致）。

#### 2.18.6 `POST /api/agent/sessions/:id/cancel` — 取消活跃 run

- ⇒ `202 {run_id, state}`；无活跃 run ⇒ `409 no_active_run`。

#### 2.18.7 `POST /api/agent/sessions/:id/tool-calls/:call_id/result` — 回传调用方工具结果 *（已实现——切片 2）*

- Body `{ok, content, error?}`（`ok` 必为布尔；`ok:false` 时 `error` 必给）⇒ `200 {call_id, status}`。仅属主 token；跨 token ⇒ `404 session_not_found`；`call_id` 不属于该会话 ⇒ `404 tool_call_not_found`。
- CAS `pending → done|error`（并发败者重读按同规则裁决）。胜出那次写时，`agent_tool_result` 的 `run_events` 行（seq 由共享分配器发号、`client_event_id` 稳定）与 `agent_api.tool_result` 审计**同事务**写入（审计 `details` 只放 id/status/ok，绝不放结果正文）。
- 胜出写入的 `agent_tool_result` 事件会推送在线 SSE 客户端（提交后 best-effort；漏推靠重连补发覆盖）。它同时会叫醒同进程里等这一次调用的中继（`portal/src/agent-tools.js`），所以模型立即拿到结果，不必等兜底轮询（切片 3b）。
- 同一规范化结果幂等 ⇒ `200`（不新增事件/审计）；对已解决的 call 回传不同结果 ⇒ `409 tool_call_already_resolved`；已过期/取消的 call ⇒ `409 tool_call_expired`（不改行，迟到结果记 `agent_api.tool_result` 审计，`status=timeout|cancelled`）。
- 结果正文入模型上下文前裁到 20 KiB（头 12 KiB + 尾 8 KiB，UTF-8 字节边界安全）（§6.4）。
- **模型那一侧收到的正文与这里不同形**（切片 4 / 第 26 项，`docs/design/agent-api.md` §6.4）：在模型上下文出口，Worker 会把每一条工具结果（含这一次）包进 `<<<UNTRUSTED_TOOL_RESULT nonce=…>>>` 与 `<<<END_UNTRUSTED_TOOL_RESULT nonce=…>>>`，每条结果一个新 nonce，因此 payload 不能扮成指令、也伪造不了结束边界。这层包裹**不属于本 API**：裁剪后的正文只住在 `agent_tool_calls.result` / `agent_tool_calls.error` 与 §2.18.4 历史 DTO（`tool_calls[].result` / `.error`）里，两边都不带包裹；`agent_tool_result` 事件与 SSE 帧只带 `{call_id, status, ok}`——根本不带正文。（相形之下，引擎自己的 transcript 账本则确实把带包裹的值作为本轮 `tool_result` 消息落了账——这就是续跑重放仍看到同一个包裹的原因；§6.4。）
- 谁在这里等（切片 3b）：portal 执行器会中继模型发的每一次调用方工具调用——它写那行 pending（§2.18.5 的 `agent_tool_call` 事件就是同一个事务产出的），默认最多等 60s，拿不到回答就给模型一条**工具错误**（run 继续跑）。run 因任何原因收尾（取消、超时、崩溃、关闭、offboard，**或属主的令牌被吊销**——§2.13.3）时，它仍 pending 的调用会被置 `cancelled`，之后回传到本端点会被拒 `409 tool_call_expired`。

> 错误信封与通用码见 §1.1/§1.2；本面专属码（`session_not_found`、`tool_call_not_found`、`run_in_progress`、`no_active_run`、`tool_call_already_resolved`、`tool_call_expired`）与完整形状见 `docs/design/agent-api.md` §3。v1 没有 session 列表端点。

## 3. 项目（Projects）

项目 = FDE 容器内的一个工作目录 `~/projects/<project>`（若关联仓库则可作为仓库目录；规格 §2 术语）。所有项目端点只返回/操作**当前登录用户**的项目。

> **#1244 术语与实体切换**：对用户的平台实体现在是 **application**（`applications` 注册表 + `/api/applications*`，§4.27）——新的 `~/projects/` 一级目录由注册表创建、以应用短 ID 命名；P5「目录即项目」的说法已被取代（`docs/design/application-shelf.md` §2.1/§13）。在一次性 §12 迁移（`docs/guides/legacy-directory-migration.md`）执行前，存量旧目录仍走下面的旧 cwd 路径；本节描述的是 **退役留档只读** 的 `projects` 表，其全部写端点回 `410 project_api_retired`。

### 3.1 Project 对象

```json
{
  "id": "p_8h2k",
  "name": "proj1",
  "repo_url": "https://git.<BASE_DOMAIN>/client-x/proj1.git",
  "root_path": "~/projects/proj1",
  "slot": 2,
  "template": "node",
  "created_at": "2026-09-12T08:30:00.000Z"
}
```

| 字段 | 说明 |
|---|---|
| `name` | 用户内唯一；`PROJECT_NAME_RE` 限定 `[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?`（同 schema.sql CHECK，不允许尾随 `-`）。**该规则只服务这张已退役、只读的 `projects` 表**：P5 起 hostname 不含项目名（迁移 `0008-deprojectize.sql`），目录名也不再由它约束——目录名在服务端的唯一硬边界是「`~/projects/` 一级目录 + 无路径穿越」（见 §4.2 `POST /api/sessions` 的 cwd 校验真值） |
| `repo_url` | 可选仓库地址，**仅作记录/展示元数据**；不填时为 `null`。平台不 clone、不物化该目录；Git 凭据可由 FDE 自行配置，或由 admin 通过凭据端点投放（规格 §7.2/§12.2，user-space.md §4.1.1） |
| `slot` | 项目端口块序号（**P5 之前的旧机制**，当年决定 `4000 + slot*8` 起始端口；现在端口分配与它无关，见规格 §8.2） |
| `template` | 项目模板（onboarding 第 5 步生成 AGENTS.md 等，规格 §7.2） |

> 项目目录 = 容器内 `/home/<FDE_CONTAINER_USER>/projects/<name>`；当前容器用户为 `erix`。

### 3.2 `GET /api/projects`

分页列表（§1.3）。响应 `200`：`{ "items": [Project...], "next_cursor": null }`。

### 3.3 `POST /api/projects` —— 已退役（issue #242）

> **状态：`410 Gone`，`code='project_api_retired'`**（实现：`portal/src/http.js` 的 `routeApi`，
> P5「去项目化」按 [`directory-as-project.md`](../design/directory-as-project.md) 定稿执行）。
> 本节保留正文只作**退役说明与迁移指引**，不是可调用契约。

**退役原因**：项目注册制要解决的三件事（会话归属、run cwd、脚手架）都已由**目录本身**承担——
`projects` 表在应用层**没有任何写入口**（`projects.js` 的 `createProject/renameProject/deleteProject`
已整体删除），`port_allocations.project_id` 也已被迁移 `0008-deprojectize.sql` DROP，
「项目 → 端口」这层锚点随之消失。

**替代做法（目录即项目）**：

| 退役端点 | 现在的做法 |
|---|---|
| `POST /api/projects`（建项目 + 同事务分配项目级端口） | **不建项目**：`POST /api/sessions` 传 `project_id`（= 目录名，语义是 cwd），服务端按 `~/projects/<name>` 解析并 `mkdir` 目录；会话与 run 直接在该目录工作（D8 修订：隔离单元 = 项目目录）。**端口也不在这里分配**——预览域名已由平台在开户时预建**一整段**（`scope='fde'`；#246 起端口取自全局号池 `22000–29999` 里最小的未占用对齐块，默认 10 个一段，规格 §7.2 第 3 步 / §8.2），容器内从 `~/.erix/ports.json` 取（清单是唯一真相） |
| `GET /api/projects` | 仍然可调用，但属**留档只读**：只读 `projects` 表历史行，`deleted_at IS NULL` 过滤后**正常返回空 `items`**（新库/新用户本就无行）——这是预期行为，不是故障 |
| `PATCH` / `DELETE /api/projects/:id` | 一并 `410`：改名/删除项目由 FDE 在容器内对目录自行处置（`git`/`mv`/`rm`），平台不再介入 |
| `GET /api/projects/:id/ports` | `410`（§4.7）：FDE 级 `~/.erix/ports.json` 是唯一端口视图 |

错误响应：

| HTTP | code | 场景 |
|---|---|---|
| 410 | `project_api_retired` | 调用任何项目**写**端点（`POST` / `PATCH` / `DELETE`），或项目维度端口列表端点 |

> 原文（P5 之前）：请求 `{name, repo_url?, template?}` → `201` 返回 Project + 本次分配的 `ports[]`，
> 错误含 `400 validation_failed` / `409 name_conflict` / `409 port_quota_exceeded`。
> 其中 `port_quota_exceeded` 已随「一次性预分配一整段」的裁决删除（§1.2 / 规格 §8.2），
> `name_conflict` 与 `validation_failed` 随整个写端点一起退役。

### 3.4 `GET /api/projects/:id`

响应 `200`：`{ "project": {...}, "ports": [] }`。**留档只读**：`port_allocations.project_id` 已被迁移 0008 DROP，项目维度端口不可推导 ⇒ `ports` 恒为空数组（`http.js` 的 F10 口径）；实时分配见 FDE 级 `~/.erix/ports.json`（规格 §8.2，退役说明见 §3.3）。

### 3.5 `PATCH /api/projects/:id`

> ⚠ **已退役（P5 去项目化）**：实现对该方法返回 `410 project_api_retired`（`portal/src/http.js`）；以下正文是 P5 之前的历史契约，只作历史参考，不得当现行契约

请求（全部可选）：`{ "name": "proj2" }`。
响应 **`410`**（现行，`project_api_retired`）；~~`200`~~：更新后的 Project（P5 前历史）。
错误：`409 name_conflict`；**改名不重生成**已有 allocation 的 `hostname`/`url`——hostname 里的 `<project-name>` 是**分配时的项目名快照**，改名只更新 `projects.name`（容器内目录名）与**后续新建** run/端口的 hostname，旧 hostname 保持可访问（书签不破，规格 §8.5 不可变性）。改名不写 route outbox（无 hostname/url 变化）；`ports.json` 与 Traefik 路由的更新时机 = **只有新建/释放 allocation** 才触发（规格 §8.1，DB 为真相）。

### 3.6 `DELETE /api/projects/:id`

> ⚠ **已退役（P5 去项目化）**：实现对该方法返回 `410 project_api_retired`（`portal/src/http.js`）；以下正文是 P5 之前的历史契约，只作历史参考，不得当现行契约

响应 **`410`**（现行，`project_api_retired`）；~~`204`~~（P5 前历史）。删除 = 回收该项目全部端口（`state → released`）+ 写 route outbox tombstone（同一 DB 事务，规格 §8.2）+ 项目归档；Traefik 路由由 file provider **异步、幂等**发布删除（「路由表里没有 = 不可达」）。
错误：`409 active_runs` —— 项目下有进行中的 run，须先停止。

---

## 4. 会话与对话（Sessions / Messages / Runs）

- `session` = 对话会话（UI 概念），一个 session 串起多次 `run`（规格 §2）。
- 一个 session **同一时刻最多一个进行中的 run**（由「一个 session 串起多次 run」的串行语义推导）。

### 4.1 ChatSession / Message / Run 对象

```json
// ChatSession
{
  "id": "s_3kd9",
  "project_id": "p_8h2k",
  "title": "修登录页样式",
  "model": "deepseek-flash",
  "status": "active",
  "last_seq": 128,
  "active_run_id": "9d3b2f1e-....",
  "created_at": "2026-09-12T08:30:00.000Z",
  "updated_at": "2026-09-12T09:10:00.000Z"
}
```

| 字段 | 说明 |
|---|---|
| `status` | `active` \| `archived` |
| `last_seq` | 该 session 已分配的最大 `seq`（messages 与 run_events **共用同一分配器**，schema.sql §3；SSE 断线补发的基准，规格 §10.2） |
| `active_run_id` | 进行中 run 的 id，无则 `null` |
| `model` | **只读、读时派生**（issue #1081）：会话属主 active FDE LLM 绑定的 `main_model_name`（`fde_llm_bindings`，谓词与心跳同源）；无 active 绑定 ⇒ `null`。它回答的是「**下一个 run 会用哪个模型**」，不是「当前 run 正在用哪个」（`runs.model` 是 **claim 时刻的快照**、不是 runner 回报的实时真值；`run_start` 也不在 SSE 白名单 ⇒ 运行中的模型从不以实时事件形式到达前端）。`chat_sessions.model` 列已由增量迁移 `0057-runs-model.sql` **删除**（#1088；删前列已是 legacy、不读不写；**删列前带非 NULL 预检护栏**：旧实例/其它部署里该列若还有历史值 ⇒ 迁移直接中止而不是静默删列，人工导出确认→清空→重跑，见该迁移头注；冻结基线 `schema.sql` 里仍列着它，**以迁移为准**，见 model.md §1.6） |

```json
// Message（§9.2 第①层：人看的对话）
{
  "id": "m_552",
  "session_id": "s_3kd9",
  "seq": 41,
  "role": "user",
  "content": "把登录按钮改成品牌色",
  "synthetic": false,
  "attachments": [],
  "created_at": "2026-09-12T09:00:00.000Z"
}
```

> **`cancelled` 只在被「起跑前取消」时出现**（issue #346）：用户在 run **起跑前**点停止 ⇒ 那句输入已落
> `messages` + 账本，但 run 从未开始（`termination.detail = cancelled_before_start`）。取消路径给该 run 的
> user 行打 `messages.cancelled_at`（非空 = 删除标记），对话流 DTO 于是带 `"cancelled": true`。
> **两面口径故意不同**：引擎侧被滤掉（`transcript-store.js#CANCELLED_INPUT_ENGINE_EXCLUSION`，同时作用于
> 站内 `load()`/`loadRawRows()` 与内部端点 `getSessionTranscript`）⇒ 下一个 run 不会把它当待办重做；
> **界面侧不过滤**，正文照旧可见并由前端画删除线 +「已取消（未执行）」（`stream.cancelled.label`）。
> 未标记的消息**不写这个键**（缺席 ≠ `false`，与 `textualized_tool_call` 同规矩），且只可能出现在
> `role = "user"` 的行上。

> **`synthetic` 必须参与渲染**（规格 §9.2）：`role` 为 `user` 但 `synthetic: true` 的消息是 judge/wrapup 注入的合成消息，UI 必须显著标记（如「系统注入」徽标），不得渲染成用户自己说的话。

```json
// Run
{
  "id": "9d3b2f1e-7c4a-4e2b-9f0a-1c2d3e4f5a6b",
  "session_id": "s_3kd9",
  "status": "running",
  "termination": null,
  "rounds": 3,
  "usage": { "input_tokens": 15230, "output_tokens": 2104 },
  "cost": null,
  "error": null,
  "model": "deepseek-v3",
  "started_at": "2026-09-12T09:00:01.000Z",
  "ended_at": null
}
```

| 字段 | 说明 |
|---|---|
| `status` | `queued` \| `running` \| `cancelling` \| `finished` \| `failed` |
| `termination` | run 结束时由 `runToolLoop` 返回值透传（见 §5.3 `run_end`），运行中为 `null`。类型为**对象** `{ "reason": string, "detail"?: string }`，`persistence_failed` 另带 `{ "operation": string, "phase": string, "sideEffect": string }`（erix-agent `src/loop/orchestrator.js:973-990`）；**0.18.0 起** `reason === "failed"` 的终局还可带 `{ "errorCode": string }`（引擎 additive 字段，上游 #176：值为错误上已有的分类码，无分类码时引擎给 `unknown`；值域由引擎定义，宿主原样透传、不解释语义）。<!-- DRIFT:termination-reason:begin -->`reason` 取值集合（erix-agent 0.18.0）：`reason ∈ {end_turn, no_tool, stall, max_rounds_cap, judge_done, continuation_exhausted, final_guard_unverified, aborted, failed, persistence_failed}`<!-- DRIFT:termination-reason:end -->（依据：`src/loop/orchestrator.js:511` typedef 的 9 值 + `:973-977` 的 `persistence_failed`；单一真相常量 `portal/frontend/src/lib/terminationReasons.ts`，与 §5.3 及 `docs/data/model.md` §1.7 由 `portal/test/termination-contract.test.js` 逐项对齐。旧文档里的 `reflection_stop` 已不是引擎取值，只可能出现在历史行。） |
| `error` | 失败时为 `{ "code": "rate_limited", "message": "...", "retryable": true }`，结构同 §1.1 错误信封内层；成功为 `null`。run 级错误码见 §6（⚠ 本例从 `checkpoint_failed` 换成 `rate_limited`：前者自 erix-agent 0.33.0（#838 run snapshot 退役）已**不再产出**，见 §6.2；它仍是**旧档案**里的合法码，故可重试码集里那一项保留）|
| `cost` | 记账口径依赖 Q1/Q4 ⚠️ 待决策者确认；P1 可为 `null` |
| `model` | **issue #1088**：`runs.model` = **claim 时刻**属主 active FDE 绑定的主模型名快照（写入见 `model.md` §1.7）——答「**这次** run 用了哪个（claim 时刻）」，**不是** runner 回报的真值（runner 不回报；差异**不是硬上限**——连续成功心跳时约一个心跳周期，心跳失败时 agentd 不刷新缓存 ⇒ 更久，启动超时还会 fail-open 用占位模型名）。无绑定 / 脏绑定 / 迁移 0057 之前的历史行 ⇒ `null`（不是空串）。⚠ 与**会话** DTO 的 `model` 区分：会话那个是 **#1081 的读时派生值**（答「下一个 run 会用哪个」），**不随 `chat_sessions.model` 列被 0057 删除而消失**——列删了不等于 DTO 的 model 没了 |

> ⚠ **上面的 JSON 示例里有 `rounds`，但它今天并不返回** [实测]：`handleGetRun`（`portal/src/http.js:5207`）只 SELECT `id / session_id / status / termination / usage / error / cancel_requested_at / queued_at / started_at / ended_at / model`（`:5213-5214`），响应体也只拼这几个键（`:5222-5231`）——没有 `rounds`，尽管那一列存在（`docs/data/schema.sql:204` `CREATE TABLE runs`、`:213 rounds`）且另一条读路径确实会选它（`portal/src/internal.js:260`，claim 载荷）。所以这是**读侧契约缺口**，不是迁移需求。本条保留自 2026-10-20 对 judge 分析件的独立复审件（一份带日期的文档，已删除）；那份复审同时更正了当初立项的理由：token 展示从不依赖 `rounds`——`usage` 本就在这份载荷上（`:5224`）[实测]。

### 4.2 会话 CRUD

| 端点 | 请求 | 响应 |
|---|---|---|
| `GET /api/sessions?project_id=<id> [&page=&page_size=&exclude_macro=1&kind=main|subagent]` | 可选按项目过滤，分页（双形态：**带 `page`** ⇒ 页码式，`page_size` 缺省 10 / 上限 100；`exclude_macro=1` 在服务端滤宏会话；**不带 `page`** ⇒ 游标式） | 带 `page` 时 `200 {items, pagination}`，否则 `200 {items, next_cursor}` |
| `POST /api/sessions` | **#270102-29 M2（§8.5）：只认主体**——`{ "subject_type": "application", "subject_id": "<app_…>", "mode": "writable", "title": "可选" }`（解析器错误全表见 §4.27.3）。缺 `subject_type` ⇒ `400 validation_failed`（`details.field='subject_type'`）。`cwd`/`project_id` 是**退役入参**：**键在即拒**——除 `undefined`/`null` 之外的任何值都算带了，**含空串与纯空白串**（`{"cwd": ""}` ⇒ `400`）⇒ `400 validation_failed`（`details.field='cwd'`，`details.retired=['cwd','project_id']`）；不给旧客户端留「传了被默默忽略」的第二档——选 400 而非 410 的理由：端点本身仍在服务，拒的是两个参数键，会话面保持单一错误形状（资源级退役另有 410 码，如 `project_api_retired`/`dirs_api_retired`）。服务端**不再 mkdir**——目录归注册表（`POST /api/applications`、`POST /api/applications/scan`）。`model` 入参仍已删（#1081，读时派生） | `201 { "session": ChatSession }` |
| `GET /api/sessions/:id` | — | `200 { "session": ChatSession, "messages": [Message...]（按 seq 升序、分页参数同 §1.3）, "last_seq": 128 }` |
| `PATCH /api/sessions/:id` | `{ "title": "新标题" }` | `200 ChatSession` |
| `DELETE /api/sessions/:id` | — | `204`（归档，`status → archived`；有进行中 run 时 `409 run_in_progress`） |

**`cwd` 校验真值（P5，issue #284 校正；实现 `portal/src/sessions.js` 的 `CWD_RE` + `validateSessionCwd`）**：

- 形态必须是 `~/projects/<name>`，`<name>` 为**一级目录**（不得含 `/`）——路径穿越就靠这一条拦；
- `<name>` 为 `.` / `..` / 含控制字符（`\x00-\x1f`、`\x7f`）⇒ `400 validation_failed`（`details.field='project_id'`）；
- **字符集与长度不限**：下划线、点、中文、空格、超过 63 字符都照收（容器内用户自建目录的自由命名权；
  真库存量如 `~/projects/demo_app`）。`chat_sessions.cwd` 列**没有任何 CHECK**，服务端不按
  「DNS label」收紧——P5 起目录名不进 hostname（迁移 `0008`），没有那个约束来源；
- 目录不存在时服务端 `mkdir`（权限口径同工作区目录；已存在则幂等复用，不重建）。
- **前端「＋ 新建目录」表单另有一层更严的规则**：`DIR_NAME_RE`（`portal/frontend/src/lib/constants.ts`，
  `^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$` = 小写字母/数字/下划线/连字符、首尾须为字母数字、≤63）。
  它**只约束新建**，不影响在目录下拉里选中容器内已有目录（哪怕目录名含其它字符）。

**`session.compaction`（#451：引擎 `compactionStats` 的读侧观测面，**键缺席而非零**）**

引擎 `runToolLoop` 的返回值带 `compactionStats`（typedef 在 erix-agent `src/loop/orchestrator.js`），
**每轮一条**并原样写进 `transcript_rounds.record.compactionStats`；本站此前从未消费它（`runner/worker.js`
只透传 `termination`/`usage`/`rounds`/`finalText`），于是「压缩到底有没有在工作」只能靠 SQL 猜——真库
2026-11 实测 82 条带 stats 的轮记录里 TTL 层 `triggered=75` / `tokensSaved=314518`，而两版台账都写着
「TTL 未触发」（判据用错了：TTL 层**不发** `compaction` 事件，只写 `compactionStats`）。

`GET /api/sessions/:id` 的 `session.compaction`（**零 DDL、读侧聚合**，与 `projectSessionMessages`
的折叠事实**共用那一次** `transcript_rounds` 扫描 ⇒ 查询次数不变）：

```json
{ "rounds": 82, "layers": { "ttl": { "triggered": 75, "tokensSaved": 314518 } },
  "tokensSaved": 326863, "lastRound": 57 }
```

| 键 | 口径 |
|---|---|
| `compaction`（整个键） | **缺席 = 本会话一次折叠都没有**（不是 0 次）：一条有效 `compactionStats` 都没有，或所有层 `triggered === 0` ⇒ 不给这个键 |
| `rounds` | 至少有一层 `triggered > 0` 的轮数（按轮号去重） |
| `layers.<id>` | **只列 `triggered > 0` 的层**（`foldLlm.triggered === 0` ⇒ 没有 `foldLlm` 键）；`id ∈ {ttl, slidingWindow, foldStatistical, foldLlm, anchors, enforceSize}`（= 引擎 `COMPACTION_PIPELINE` 顺序，白名单：新层要等宿主补 id + 文案才出现） |
| `tokensSaved` | 各**已列**层 `tokensSaved` 之和 |
| `lastRound` | 最后一次有折叠的轮号（无则键缺席） |

脏数据处置（**绝不让一个坏轮记录把整个会话 DTO 打成 500**）：`compactionStats` 不是数组 / `layers`
不是对象 / `triggered` 非「非负安全整数」/ `tokensSaved` 非有限非负数 ⇒ **该条跳过并计数**（跳过数
只在返回值里给调用方，**不进 DTO**），其余轮照常汇总。按**数组遍历**（不假设长度恒 1；今天是每轮 1 条，
那是实测事实不是契约）。

前端落点：会话头部既有那行状态（`StreamPanel.vue` 的 `.session-stats`）下追加一行
`本会话压缩：TTL 折叠 75 次（省 314.5k token）· …`——**不新造面板**、不进 `.syserr`（压缩是正常工作，
不是故障）、token 走既有 `formatTokenCount`（`lib/compactionSummary.ts` 收窄 DTO，模板不碰脏值）。

**`session.folds[]`（#816 第②步：会话级折叠索引，**恒在（无折叠为 `[]`）**）**

折叠事实此前**只从 `messages[].folded.facts` 出去**，而 `messages` 是 `ORDER BY seq DESC LIMIT n` 的**窗口**
（前端 `MESSAGES_PAGE_LIMIT = 100`，靠 `next_cursor` 向上懒加载）⇒ 折叠发生在窗口之外时，前端一个字节都收不到。
而 `transcript_rounds` 是**整会话扫**的（`getSession` 的 `SELECT … ORDER BY round ASC, append_seq ASC`，不带窗口），
`session.compaction`（#451）本来就是会话级——所以折叠索引可以**从同一趟扫描派生，零新增 SQL**（`collectTranscriptFacts`
的第四个产物，与折叠事实/压缩聚合同一次 `recordForProjection`）。

```json
"folds": [
  { "round": 12, "from": 1, "to": 5, "rounds": 4, "title": "调研 store 层", "origin": "semantic", "truncated": true },
  { "round": 30, "from": 6, "to": 9, "rounds": 3, "title": "接入鉴权", "origin": "semantic" }
]
```

| 键 | 口径 |
|---|---|
| `folds`（整个键） | **恒在**：无折叠为 `[]`。⚠ 与 `session.compaction` 的「键缺席而非零」**不同**——`folds` 是**列表**，空列表本身就是完整答案；`compaction` 是**聚合对象**，缺席才表示「一条统计都没有」。**别把两者「统一」成同一种缺席语义** |
| 每项字段口径 | **复用 `messages[].folded.facts` 那把尺**（`foldedFactsFields`，不另写第二份）：`title`（trim）/ `summary` / `origin`（白名单）/ `toolCalls`（逐项清洗）/ `summaryDropped` / `titleFallback` / `truncated`（= `foldedFacts.truncated === true`），**逐子键取不到即不写**（不写 `null`/`false`/`0`/空串） |
| `round` | 该折叠的**落账轮号**（`transcript_rounds.round`），区别于下面 `from`/`to`（被折走的区间） |
| `from` / `to` / `rounds` | 折叠覆盖的**轮区间**（取自 `foldedFacts`，经安全整数口径） |
| 排序 | **`from` 升序**（最旧在前），同 `from` 按 `round` 升序（`from` 取不到的排最后，实际已被下面的剔除规则排掉） |
| 去重 | 同一 `(from, to)` 多条（引擎可能重复落账）⇒ **只留 `round` 最大的那条**（最新落账 = 累计后的真值） |
| 剔除 | `from` / `to` 任一头取不到（非安全整数）⇒ **该项不进数组**（没有边界画不出来，不给半截） |

数据源与呈现：它是会话头部**常驻折叠条**的数据源（不受消息窗口限制），与就地展开的 `messages[].folded.facts` 各管各的（本单**不动** `folded.facts`）。

**对话流 DTO 的 `messages[]` 展示字段（`GET /api/sessions/:id`）**

助手锚点上除宿主元数据（`id`/`run_id`/`seq`/`role`/`content`/`synthetic`/`attachments`/`created_at`）外，
还挂本仓投影 `projectTranscriptForDisplay`（`portal/src/display-projection.js`，来源见文件头）的展示字段（issue #188/#189：**逐字、原名透传，有则出现、
无则不写该键**）：`toolCalls[]`、`reasoning`、`blocks`、`turnKeys`、`folded`。

| 字段 | 来源 | 口径 |
|---|---|---|
| `messages[].toolCalls[]` | 引擎投影 | `{key, name, id?, argsSummary?, resultPreview?, isError?, executionStatus?}`（预览长度由上游定） |
| `messages[].toolCalls[].durationMs` | **引擎投影带**（issue #283 / #303） | 毫秒。由 erix-agent 官方投影在结果块 `erix.durationMs` 是有限数时带出（`DisplayTurn.toolCalls[]` 自带）；**投影不带 = 未知 ⇒ DTO 不出现这个键**（不写 `0`、不塞 `null`、也不拿时间差造假时长）。#303（erix-agent 0.34.0 后旧键 `duration` 退役）已删除「投影缺省 ⇒ 回落宿主 `tool_calls.duration_ms`」那条支路——时长只此一份来源，宿主不再为老记录补值。 |
| `messages[].folded.hasSummary` | **宿主判定**（issue #390-A） | boolean。**这个键不是上游字段**，是 `portal/src/session-view.js` 按折叠行自己的 `record.summary` 形态算出来的：上游契约（erix-agent `src/store/file.js:25`）是 `summary?:{action:string,note:string}|"missing"` ⇒ 只有 `{action,note}` 且至少一项非空才算“有真摘要”，字面量 `"missing"`（现网 17/17 条折叠行都是这个值）、缺键、空壳都算没有。存否口径与 `round` 绑定：**轮号取不到就整个不带这个键**（缺席 = 前端“不知道”，不得当成 `false` 把旧数据的展开控件抹掉）。存要的作用是：没有真摘要时，摘要区只是把横幅标题换个说法重说一遍（“已压缩第 1–94 轮” vs “早期第 1–94 轮已折叠。”），前端据此不画展开控件。 |
| `messages[].folded.facts` | 引擎 `record.foldedFacts`（issue #565 / #897，宿主仅逐项清洗、不重推导） | **嵌套键**（不是平铺 8 个键）：把账本里本就有的结构化事实透传进 DTO，供折叠呈现重设计（一行「范围 · title · 工具足迹」）直接取用。子键**全部缺席 = 不知道**：`title?string`（引擎已剥 marker、夹到 60 字符，原样）／`summary?string`（模型给的 description）／`origin?` ∈ 白名单 `['mechanical','semantic','host']`（白名单外一律不给键）／`from?number`·`to?number`（安全整数才给）／`rounds?number`（安全正整数才给）／`toolCalls?:{name:string,argsSummary?:string}[]`（逐项清洗：非空 trim 后 `name` 才收、空 `argsSummary` 不带该子键；清洗后为空 ⇒ 不给 `toolCalls` 键而非 `[]`；不截断、不改写内容）／`summaryDropped?:true`·`titleFallback?:true`（仅 `=== true` 才给）。每个子键取不到就**不写这个键**，绝不写 `null`/`false`/`0`/空串；`foldedFacts` 不是对象或是数组 ⇒ **整个 `facts` 键不出现**。`summary`/`summaryDropped`/`titleFallback` 是为引擎即将落地的 #897 预留的读点（0.33.0 上天然缺席，引擎补上后本站零改动即可用）。⚠ `facts.summary`（模型给的 description）与 `summaryText`（= `foldedFacts.text`，替代物正文）是**两份不同的东西**，不许合并成一个键。 |

- **旧数据口径**：引擎投影只在结果块带 `erix.durationMs` 时才给时长，**老记录（引擎当年就没写 `erix.*` 的那批）直接缺省该键**（不合成、不给 0，见 §5.3 第 7 行与 erix-agent #285）⇒ **DTO 不出现 `durationMs` 键**，
  不写 `0`、不塞 `null`；前端据此不渲染时长（而不是显示 `0ms`）。旧数据**不可回填**。
- **取数面**：#303 后 `durationMs` 只来自官方投影，`getSession` **不再**为时长去 `SELECT ... FROM tool_calls`（旧的宿主回落取数已删）。
- **前端归并规则**：实时路（`tool_result` 事件）已拿到的时长优先，投影值只在卡片现有 `dur` 为空时填——
  同一次调用不会因为刷新而改变显示。

**标题模型（issue #114 修订）**：

- **默认标题 = 首条用户消息截断**（零 LLM）：`POST /api/sessions/:id/messages` 建首条 `user` 消息时，若会话 `title` 为空且 `title_source='auto'`，取该消息前 30 字（被截断时尾加 `…`）落库，并推一条 `session_updated`（列表标题立即到位）。标题非空则幂等不动；与 `ERIX_SESSION_AUTO_TITLE` 开关**解耦**（开关关闭时照样生效）。
- **手工改名**（§4.2 `PATCH`）与 **AI 改名**（§4.5a）落 `title_source='manual'`：任何自动流程不得覆盖。
- **#88 自动起名默认关**：`ERIX_SESSION_AUTO_TITLE` 默认不生效（run 终态不再自动起名），env 显式设 `1` 开回；开关关闭不影响默认标题截断。

### 4.3 `POST /api/sessions/:id/messages`

发送用户消息并启动一次 run。**多轮对话宿主侧必须显式把本轮用户输入作为 `task` 传给引擎**（规格 §13.2-4），前端无需关心。

请求：

```json
{
  "content": "把登录按钮改成品牌色",
  "attachments": []
}
```

| 字段 | 说明 |
|---|---|
| `content` | 必填，非空字符串，**≤ 100,000 字符**（业务上限，超限 `400 validation_failed` + `details.field='content'`） |
| `attachments` | 可选，数组，元素 `{ "kind": "file\|image", "path": "<容器内路径>", "name": "..." }`；P1 仅支持引用容器内已存在路径 |

> **两层上限（issue #677）**：**业务上限** `content` ≤ 100,000 字符（`sessions.js` 的 `MAX_MESSAGE_CONTENT_LENGTH`），超限 ⇒ `400 validation_failed` 且 `details.field='content'`；**传输上限** 请求体整体 ≤ **1 MiB**（`http.js` 的 `MESSAGE_BODY_LIMIT`），超限 ⇒ `413 payload_too_large` 且 `details.max_bytes` = 本端点上限。两层分层且互不误伤：一条中文 `content` 取满业务上限约 **300 KB**（UTF-8 每字符 3 字节），远超全站默认的 **64 KiB** 传输闸，故本端点与 §4.3a 单独放宽到 1 MiB（约束：> 业务上限 × 3 且 ≤ `MAX_ROUND_BYTES`），让「content 过长」这条业务错误真的可达（而不是先被传输层 413）。

响应 `202`（已受理；run 异步执行，进展走 SSE）：

```json
{
  "message": { "id": "m_552", "seq": 41, "role": "user", "...": "..." },
  "run": { "id": "9d3b2f1e-...", "status": "queued", "...": "..." }
}
```

错误：

| HTTP | code | 场景 |
|---|---|---|
| 400 | `validation_failed` | content 为空 / 超过 100,000 字符（`details.field='content'`） |
| 413 | `payload_too_large` | 请求体整体超过 **1 MiB**（`MESSAGE_BODY_LIMIT`）；`details.max_bytes` = 本端点上限（区别于全站默认的 64 KiB） |
| 404 | `not_found` | session 不存在/不属本人 |
| 409 | `run_in_progress` | 该 session 已有进行中 run |
| 409 | `subject_archived` | **#fix-270102-32 B1（§8.6 入队点复验）**：会话绑定了应用主体（`subject_type='application'`）且该应用**已归档**——建 run 的事务内现查注册表行，归档/吊销对既有会话立即生效（错误码与会话创建面同族；#fix-270102-32 评审 B1：`subject_id` 在同一事务内现查——`fetchSession` 的投影本就不含它，不现查则整段闸是死代码）。宏调度更早拦（评审 B3/S3）：`getOrCreateMacroSession` 在复用/新建会话前先查 cwd 对应应用行的 `status`，归档 ⇒ 抛 `subject_archived`，dispatcher 的 catch 把宏账收尾成 `failed`（`dispatch_failed: …`）——不起 run，账也不停 pending）。零写入（不留消息/run/队列行） |
| 404 | `subject_not_found` | 绑定应用的注册行没了（硬删/账不一致）——fail-closed，同一道闸 |
| 403 | `subject_forbidden` | 会话人已不再拥有绑定的应用（主体漂移）——同一道闸；主管只读会话（cwd 在 `projects_ro` 下）由只读撤权闸负责，不走这里 |
| 409 | `llm_model_not_found` | **绑定的模型在网关里已不存在**（#261014 切片 B2）：属主 active binding 的某个已配置槽位 `model_info.id` 不在网关 `/model/info` 里。`details` = `{slot, model_id}`；判据/选型理由见 §1.2。预检位置：体校验与幂等占位之后、**开业务事务与写 transcript 之前**（issue #905：这两道判据自 #905 起住在写 `runs` 的唯一出口 `sessions.postMessage` 里，位置语义一字未改） ⇒ 失败时**不留用户消息、不入队 run、不把失败钉进幂等台账**（走 `release` 路径，同 key 可原样重试）。网关不可达时放行（消息照发）；无活绑定由下一条 `llm_not_configured` 负责。**但 #802 实测**：`llm_not_configured` 的判据是「无 FDE binding **且**无启用的 text provider+model」⇒ **目录里有已启用的 text 模型时该 409 不会触发**，于是无 binding 的账号仍会建出 run、到执行层才炸成上游裸 `404 page not found`（`error.code='not_found'`、`retryable:false`）；诊断锚点 = run 终态 `termination.detail === 'no_llm_binding'` 与执行层那条 `no_llm_binding:` warn（探法与 dev 修复手法 ⇒ `docs/testing.md` §1.3 第 8/9 条；不升格成建 run 时的硬 409 = 产品判据，未动） |
| 409 | `no_active_container` | 拉模型补充分支：该用户**从未有过任何容器记录**（containers 无非 removed 行，无法确定 run 归属与入队目标）——落库即 202 前提是存在容器行（runs.container_id 非空）；已有但离线的容器不受此码影响（§6.3） |
| 429 | `rate_limited` | 已知该用户 LLM 配额耗尽（上次 run 已确认），直接拒绝避免再烧配额（§6.1） |
| 503 | `container_unreachable` | ⚠️ 仅 push 下发模式（待决策者确认）：FDE 容器不在线/不可达且**不产生** message/run 记录；拉模型（终态）落库即 202、不返回此码（§6.3） |

> 支持 `Idempotency-Key`（§1.4）：断网重发同 key 返回首次的 `message`/`run`，不产生重复消息。实现口径：TTL 24h；**先占位后执行 + 记账并入业务事务**（`in_progress` 占位 → 业务事务内 `record()` 转 `done`，同一次 COMMIT，故「同 key 至多一次副作用（记账与业务写入同事务）」）；`claim_token` owner fencing 使被抢回的旧持有者的迟到记账/释放失效（§1.4）；同 key 不同载荷 → `409 idempotency_key_reuse`；并发同 key 未收敛（占位 < 5 分钟）→ `409 idempotency_conflict`（`retryable: true`，稍后重试拿首次结果）；重放路径不重复副作用（不重复唤醒 runner）。

### 4.3a `POST /api/sessions/:id/queued-inputs`（issue #370：运行中说话）

任务正在跑时把话交进来。**一个端点、服务端裁决**：同一事务里读「本会话有没有活跃 run」，有 ⇒ 入队，无 ⇒ 直接发送（复用 §4.3 的全部语义）。前端**不许**自己先看 `running` 再决定调哪个端点——那会在「点发送那一刻 run 刚好结束」时退化成 409，把消息丢在地上（pi 源码注释称之为 *strand a message in an idle queue*；本端点的原子分岔就是为堵它）。

请求：

```json
{ "content": "慢一点，先说方案再动手", "attachments": [], "kind": "steer" }
```

| 字段 | 说明 |
|---|---|
| `content` / `attachments` | 与 §4.3 **逐字同规则**（同一个 `validateMessageBody`），两层上限也同 §4.3：`content` ≤ 100,000 字符（业务闸，超限 `400 validation_failed` + `details.field='content'`），请求体整体 ≤ **1 MiB**（传输闸 `MESSAGE_BODY_LIMIT`，超限 `413 payload_too_large` + `details.max_bytes`）——本端点与 §4.3 共用同一个 `readJsonBody(req, MESSAGE_BODY_LIMIT)`，两层口径完全一致 |
| `kind` | `"steer"`（**转向**：当前轮跑完就停下，用这句话继续）\| `"follow_up"`（**排队**：当前任务正常结束后按顺序发）。缺省 `steer`。其它值 → 400 |

响应 `202`（与 §4.3 同码：两条路都是「已受理，后续异步发生」——直发那路是等 runner 领，入队那路是等终态投），两种形状（**前端两种都必须认**）：

```json
{ "posted": { "message": { "…": "…" }, "run": { "id": "…", "status": "queued" } }, "queued": null }
{ "posted": null, "queued": { "id": "…", "kind": "steer", "content": "…", "position": 7 } }
```

错误：

| HTTP | code | 场景 |
|---|---|---|
| 400 | `validation_failed` | content 空 / `kind` 非白名单 |
| 404 | `not_found` | session 不存在、不属本人、或已归档 |
| 409 | `queue_full` | 未投递条数已达上限（`MAX_QUEUED_INPUTS_PER_SESSION` = 20）。`details.limit` 给具体数 |
| 409/429/… | 同 §4.3 | **直发分支**原样透传 §4.3 的错误面（LLM 未绑定、模型漂移、配额…），不重新包装 |

行为口径（改实现前必读）：

- **入队只写 `queued_inputs`**，绝不写 `messages` 锚点行、绝不提前 `appendUserInputTurn`。正文真相在 `transcript_rounds`（§4.7 / #77 P3 PR②b B2），提前落 transcript 等于让**还没说出口的话**进模型上下文并被渲染成已发送。投递时才走 §4.3 那条唯一发送路。
- `kind='steer'` 额外做两件事：记下 `interrupted_run_id` = 当时那个活跃 run，并给该 run 打 `cancel_requested_at`，**但 `runs.status` 保持 `running`（不进 `cancelling`）**。原因：`cancelling` 是「worker 立刻 SIGKILL 正在跑的工具」的开关（进程组杀，§4.5），而转向要的是「本轮跑完再停」。谁停、什么时候停，见 §9.12 的 `steer_request` 与 runner §「轮边界」。
- 上限只在真的要入队这条路上算，直发分支不吃这个数。
- 支持 `Idempotency-Key`（§1.4，同 §4.3 的台账），记账并入入队事务。

### 4.3b `DELETE /api/sessions/:id/queued-inputs`（整队取回）

把该会话**未投递**的话全部拿回给用户（= pi 的 `clear_queue`）。返回 `200`：

```json
{ "recalled": { "steering": ["慢一点"], "follow_up": ["跑完再改标题"] } }
```

- **只有整队，没有单条删除**：单条删要和投递方的领取竞态（pi 同样只给 `clear_queue` 一个动作）。
- 状态迁移是 `pending → recalled`，**不硬删**（留一行给人查「他说过什么没发出去」）。
- 已在 `delivering` 的**不动**——它已经变成一条正在建的 run，此时清它等于把已说出口的话再吐回输入框。
  **例外：认领已过期**（`delivering` 但 `claimed_at` 早于 `CLAIM_STALE_MS`）的那一行**要取回**：
  认领与建 run 跨两次提交，中间崩一次它就会停在 `delivering`（既不投递、也取不回、还算在上限里），
  而没有后续 run 时用户看到的就是「队列里还有 1 条」且没有任何原因——那正是「消息蒸发」。
  取回与出队用**同一个**过期尺，不另造常量。
- 前端回填口径照 pi：取回的文在前、用户已打的草稿在后，中间空一行。

> 会话详情 `GET /api/sessions/:id` 的 `session.queued_messages` = `{steering:[{id,content}], follow_up:[{id,content}]}`，是刷新 / 多端 / 断线重连后队列的**唯一补齐来源**（在 DTO 出口挂载，不在 `sessions.getSession` 内部取——依赖方向与「只有详情需要它」两条理由见该处注释；快照取失败退化成空队列，不把详情拖成 5xx）（§5.3 第 17 类 `queue_update` 是 live-only、不落库）。additive：旧客户端不读它即可，旧后端不带它 ⇒ 前端退化成空队列。

### 4.4 `GET /api/sessions/:id/events`（SSE）

实时事件流，详见 §5。

### 4.4a `GET /api/sessions/:id/events/history`（issue #89：run_events 展示类事件历史）

刷新后前端重建工具卡片 / judge 面板的**只读历史通路**（对齐 pi-web「转录即真相」：历史与实时走同一渲染入口）。

- **与 SSE 的关系**：独立 REST 通路，不影响 §5.2.3 首连不补发 / 断线重连补发语义。
- **白名单**：只返回展示类事件（`tool_use` / `tool_result` / `judge` / `round*`（round_start/round_end/attempt/recovering/recovered）/ `compaction` / `final_guard` / `forced_final` / `model_metadata_missing`（erix-agent 0.18.0 新增的诊断事件，上游 #182；前端 `useEventStream.ts` 对未知/诊断类型走 `default` 中性忽略，不会渲染成错误）/ **`attempt_killed`**（#288：portal 自己合成的宿主事件——实时经 session SSE 推，不进白名单就会「实时有、刷新后没了」，正是本白名单要消灭的两种可见性不一致）/ **`tool_replay_decision_required`**（#288 缺陷 C：崩溃恢复时挂起工具**未被重放**，引擎 additive LoopEvent 经 runner U3 上报——它出现的时机正是用户刷新页面来看「我这条 run 怎么了」的时刻，不可回放比不推更坑） / **`persistence_error`**（#371-A：引擎落盘失败告警，走 `diagnostics.error` 而**不是** `onEvent`——本站此前没传 `diagnostics`，真机全库该类型 **0 行**，非致命降级因此彻底隐形；前端只把 `fatal === false` 刷成中性分隔行，致命那条仍由 `run_end` 的 `persistence_failed` 负责）；**第 18~21 类（issue #421）**`compaction_strategy_fallback` / `persistence_capability_degraded` / `resume_journal_skipped`（`model_metadata_missing` 早在 #182 时就已列入）——引擎承诺、本站以前订不到那一族，不进则又是「实时没有、刷新后也没有」；而 **`run_outcome`（第 22 类）是写明了理由的显式不进**（与 `run_end` 重叠且无读者，对账测：`portal/test/event-surface-contract.test.js`）；**第 28 类 `host_steer_injected`（erix-agent 0.32.0 唯一新增的 LoopEvent，#499）同样显式不进**——本站不传 `capabilities.hooks.nextUserTurn` ⇒ 结构上不产生该事件，订得到（水位线推进）但不刷行、不回放、不下发（理由同 `run_outcome`，钉在同一份对账测的豁免表，只加前端 `EVENT_TYPES` 不写决定会被它的 S2 判红）；运行态语义事件（`run_end` / `usage` / `checkpoint` / `assistant_delta` / `reasoning_delta` / `tool_call_delta` / `heartbeat` 等）一律不下发——历史回放不得驱动前端运行态状态机。**#502 的补充**：三个碎片型自本单起**根本不落库**，「不下发」对它们是双重成立（表里没有 + 白名单不列）；`tool_call_delta` 是本单唯一**从白名单里摘掉**的类型（它以前在，摘它的理由是「行没了」，成形参数在 `tool_use.input`），摘除理由必须写——前端 `HISTORY_REPLAY_TYPES` 与它逐项对齐，由 `portal/test/event-surface-contract.test.js` 对账。**#425 的消费侧补充（零后端变更）**：白名单里的 `round_end` 载荷带 `usage`（本 run 累计真值），前端动量状态机**只**吃它的 `usage` 与 `context_window` 两个展示量（并把登记的 run 直接标成已结束），其余字段与所有其它历史帧仍一律不驱动运行态 ⇒ 硬刷新后「上次 run 用了多少 token / 窗口多大」仍在，而轮号、时长、速率、相位照旧不重建。**#243 的补充**：**第 29 类 `textualized_tool_call` 进白名单**（本站自造，终态事务内合成）——它说的正是「刷新后来看这次交付了什么」，不进就是「实时有、刷新后没了」，正是本白名单要消灭的那种可见性不一致。
- **分页**（§1.3 keyset）：默认取最新 `limit` 条（升序返回，`limit` 默认 500、上限 2000）；`before=<seq>` 取更早一批；`next_cursor` 非 null 表示还有更早批次。
  - **线上只有一个游标字段**：`next_cursor`。后端内部那个 `hasOlder`（主窗口多取一行算出来的）**不上线**；
    `has_old_events` / `hasOldEvents` 这个名字在**代码里一处都没有**（现查 2026-11-16：
    `grep -rn "has_old_events\|hasOldEvents" portal/src portal/frontend/src runner` ⇒ **0 处**；本节与台账
    里出现该词只是**在说它不存在**）⇒ 客户端要续页只能靠 `next_cursor`，没有第三个字段可猜
    （issue #514 返修时现验，别照着「大概有个 has_old_events」的记忆改客户端）。
  - **`next_cursor` 的三种来源**（issue #514 返修，二次审计第 1 条；实现在 `http.js#handleSessionEventsHistory`）：

    | 本页状态 | 游标取自 | 为什么 |
    |---|---|---|
    | 有白名单真实行（常规页） | 本页**最老那条真实事件**的 `seq`（且 `hasOlder` 为真） | 页的所有权属于真实事件：把游标压到页界之外会**跳过真实事件**，比丢一条分隔条更坑 |
    | **零白名单行**且候选发现被 `LIMIT` 截断（会话尾巴页） | 已发现的 `run_end` 行里**最小的 `seq`** | 「空页」不是到底，它意味着「游标之下还有内容，只是全不是白名单事件」；不给游标 ⇒ 被截掉的那批**永远没有页可达**。那种页的窗口是 **`[0, before)`**，不同 `before` 的两次请求在同一段尾巴上**重叠是游标分页的本性**，不消除——不重不漏由**游标严格递减 + 前端幂等键**保证（现读坐标与理由见 §4.4a-2） |
    | 零白名单行且发现**没**被截断 | `null`（确实到底） | 发现查询按主窗口同一口径多取一行**探针**（`LIMIT limit + 1`）⇒ 「还有没有更老的」是事实而非「恰好返了 `limit` 条」的猜测，不许多跑一趟空页 |
    | **非空页且已无更老的白名单行**（最老那一页）且**页界之下还有 `run_end`** | 本页最老那条真实事件的 `seq`（= `pageLow`，**不是** `pageLow - 1`） | issue #561：那种页上 `whitelistCursor` 恒 null（没有更老的白名单行）、`tailCursor` 也恒 null（页非空）⇒ 游标就地变 null，比 `pageLow` **更老**的 `run_end` 永远没有页可达。现口径 = 先打一条**页界之下的存在性探针**（`SELECT 1 … seq < pageLow … LIMIT 1`，`http.js#hasTerminalRunBelow`）：有 ⇒ 交 `pageLow`（下一页窗口 `[0, pageLow)` 与本页 `[pageLow, before)` **严格不重叠** ⇒ 不跳过任何真实事件，且那一页必为空页 ⇒ 走既有的空页发现路径）；没有 ⇒ 照旧 `null`，不多发一次请求 |

  - **客户端到底靠什么续页（2026-11-16 现读，别照记忆写）**：
    | 字段 | 落在哪 | 语义 |
    |---|---|---|
    | `GET /api/sessions/:id` 的 `next_cursor` | `workbench.ts:1106` → `olderMessagesCursor`（声明在 `343`） | 决定「**还要不要继续翻页**」：`loadOlderMessages()` 的入口闸是它（`1129-1130` 的 `if (!sid \|\| cursor == null \|\| olderLoading) return false`），「加载更早消息」按钮的 `v-if` 也是它（`StreamPanel.vue:441`） |
    | 本端点的 `next_cursor` | `workbench.ts:1107` → `olderEventsCursor`（声明在 `344`） | 决定「**更早的事件页从哪里开始**」：`1137-1140` 用它拼 `?before=`，`1145` 再被本次响应覆盖 |

    ⇒ 两个游标**任一为 null 都会让事件翻页停住**，而本单改的是**后者**（服务端在尾巴页给出可续的 `next_cursor`）。
    前者不由本端点决定，所以「只改游标而让续页条件落空 = 没修」这条审计红线要单独成立：现查 `sessions.js:607-612`
    —— `POST /api/sessions/:id/messages` 每次输入都先写一行 `messages`（`role='user'` 锚点行）再入队 run ⇒
    「连点取消 / 批量清队列」那段尾巴上**每条 run 都配一行 user 消息**，消息游标在那一段仍非 null ⇒
    客户端会继续翻页 ⇒ 本单补的事件游标真的会被消费。**登记的边界**：若一段尾巴连 user 锚点都没有
    （纯宿主注入之类，本站现无此路径），消息游标会先归 null，事件侧游标再好也不会被消费——那是前端
    续页闸的面（要改就得让 `loadOlderMessages` 允许「只有事件游标」也继续），本单不动，写在这里。
- **大小防护**：payload 字符串叶值统一截 2000 字符（`tool_use.input` / `tool_call_delta.arguments_delta` 可能很大），JSON 形状保持合法。
- **鉴权**：同 `GET /api/sessions/:id`（session cookie；非属主 / 不存在 → `404 not_found`，不泄露存在性）。

#### 4.4a-1 合成项 `partial_output`（issue #300 / 形态 M #502：中止 / 失败 run 的部分正文）

缺陷：`runner/worker.js:1182` 的 catch 固定 `final_text: ''` ⇒ 被停止 / 失败的 run 在 `messages` 里**零助手
锚点**，而对话正文本来就从锚点渲染 ⇒ 界面上这次 run **正文区一片空白**（工具卡片在、正文没）。
它**已经说出口的话**必须从别处找回来，且**不许**为此新造一种落库行 —— 形态 M 的结论就是这一句。
纯宿主侧只读重建：不动 `runner/`、不消费 `err.finalText`、不写 `messages`。

**正文来源只有两处（都是已经存在的 durable 事实，形态 M 的核心）**：

| # | 来源 | 覆盖哪一段 | 谁写的 |
|---|---|---|---|
| 1 | `run_events` 里 `type='round_end'` 的 `payload.final_text` | **已经跑完的每一轮**的终稿，按 `seq` **升序**拼接 | 引擎事实档，写入侧一直在写（`internal.js` 的 U3 落库通路） |
| 2 | `run_events` 里 `type='run_end'` 的 `payload.partial_text` | **被停住的那半轮**（还没产出 `round_end` 的那段） | portal 在**合成 `run_end` 的同一条 INSERT** 里并键写入（`internal.js#runEndPartialKeys`，六个终态点共用；判据见 §5.4） |

两处都没有 ⇒ **不再退回**「去把碎片行捞回来聚合」（碎片已不落库，见 `docs/data/model.md` 的 #502 小节），
而是给一条**占位合成项**（下面「存在性判据」第 3 条）。

**存在性判据（一条 run 至多一条合成项）**：

| # | 条件 | 为什么 |
|---|---|---|
| 1 | 该 run 是**本页的候选**：窗口白名单行里出现过它的 `run_id`，**或**本页 seq 窗口内有它的 `run_end` 行（issue #514：「`queued` 从未开始就被取消」的 run 只写一行 `run_end`，在白名单行里零影子 ⇒ 旧判据下它既拿不到正文项也拿不到占位项） | 两路都没命中 ⇒ 连候选判定查询都不发（零候选零额外查询，成本红线不变） |
| 2 | `runs.status IN ('finished','failed')` **且**该 run **零助手锚点**（`messages` 里 `role='assistant'` 的任意行，**含 `synthetic = true`**） | `queued`/`running`/`cancelling` 不是终态——「还在跑就标已中止」是新造的误导；**有锚点的 run 绝不能再渲染一遍**（重复正文就是这个坑，也正是 `partial_text` 只在**无锚点**时才写的原因，两处判据逐字同构） |
| 3 | 两处来源拼出**非空**文本 ⇒ 正文项；**都空** ⇒ **占位项**（`text: ''` + `placeholder: true`） | 占位是 #278「不许留空白」的落点：这次 run 一个字都没留住时，界面仍要有一行中性提示，而不是空气泡。**注意占位只在这里发**，SSE 补发通路**不发**占位帧 |

字段（与既有事件项**同形**，前端不需要分支去认「新形状」）：

| 字段 | 类型 | 口径 |
|---|---|---|
| `seq` | number | 该 run 的**全局** `MAX(e.seq)`（`SELECT MAX(e.seq) FROM run_events e WHERE e.run_id = r.id`，**不受 `before` 分页窗口约束**；**不新分配**、不占 `chat_sessions.last_seq`）⇒ 位置落在该 run 内容**末尾**，分页窗口外的行也算得进来。⚠ 副作用：一个跨好几页的 run，它的全局最大 seq 比任何更早页的 `before` 都大 ⇒ **合成项会在每一页重演一遍**，所以入口按 `seq < before` 只留「属于本页那一页」的那一份（`http.js#buildHistorySynthItems`，#502 审计 M-6④；只卡上界，不卡下界） |
| `run_id` | string | 所属 run |
| `type` | string | 固定 `partial_output`（**合成类型，`run_events` 表里查不到这一行**——表里只有 `round_end` / `run_end` 那些真实行） |
| `payload.text` | string | 来源 1 按 `seq` 升序拼接 + 来源 2 追加；脏值（`final_text` / `partial_text` 不是字符串）整条跳过，不拼成 `[object Object]` |
| `payload.chunks` | number | **拼进正文的已完成轮次数**（= 来源 1 的 `round_end` 条数，**不含**那半轮）。⚠ 口径在形态 M 变了：#502 之前是「拼进来的碎片行数」，碎片不落库之后那个数就没有来源了 |
| `payload.truncated` | boolean | **两个来源取或，任一侧为真即真**（#513 第 3 条把它从「只有投影自己切长度」改成两路）：① 本端点聚合后超 `PARTIAL_PROJECTION_TEXT_CAP = 65,536`（一直就有）；② 库里那份 `run_end.partial_text` **本身就已经是被夹过的**（`run_end.payload.partial_truncated`，见下面那张 additive 键表）。不取 ② 就是把一段被缓冲夹到 16,384 的正文说成「完整」（**谎报**，不是少报）。**载荷里不塞 `…（已截断）` 文本**，截断标记由前端出——与 §4.4 的「大小防护」刻意不同：合成项要给前端一个可判定的布尔） |
| `payload.placeholder` | boolean | 占位项才有（只认真字面量 `true`）；**这是 #278 不空白红线在形态 M 之后的唯一落点** |
| `payload.source` | string | 人工排障用：`round_end` / `run_end` / `round_end+run_end` / `none`（占位）。前端不读 |

**写入侧那三个 additive 键（`run_events` 里 `type='run_end'` 的 `payload`，`internal.js#runEndPartialKeys`）**
—— 与合成 `run_end` 的**同一条 INSERT** 落库（六个终态点共用一个 helper），**不开新事件行、不加 DDL**：

| 键 | 类型 | 口径 |
|---|---|---|
| `partial_text` | string | 被停住那半轮的正文，取自进程内缓冲**当前那一轮**的正文槽（`round_end` 落库成功后那一轮的槽已被 `closeRound` 关掉 ⇒ 这里**不会**重复已完成轮次，#502 审计第 2 条）。**只在零助手锚点时写**；缓冲里没有这个 run、或正文为空 ⇒ **三个键一个都不写**（也不写空键）。第三种「不写」的情形（#545）：那一槽是**被逐出后重建的尾巴**（快照 `tailOnly === true`，从中间起笔、开头永久丢了）⇒ 也**三个键一个都不写**，宁缺毋伪（口径见 §5.1 那条「已接受损失」） |
| `partial_round` | number | 那段正文所属的轮号（缓冲槽里的 `round`；拿不到数就是 `0`） |
| `partial_truncated` | boolean | **#513 新增的键**：正文槽**自己**被缓冲上限 `textCap = 16,384` 夹过尾就是 `true`。取的是快照的 `textTruncated`（实现注记见下）。读侧**只认真字面量 `true`**：缺键（#513 之前落的 `run_end` 行本来就不可能有这个键）与脏值都当「没截」，不拿脏值谎报 |

> **实现注记（#513 审计第 3 条：为什么不用 `snap.truncated`）**：缓冲快照里那个 `truncated`
> （`run-partial-buffer.js` 的 `truncatedByCap`）是正文与**推理两路共用**的观测位——`reasoning` 累加超上限
> 同样会置它，而 `reasoning` 既不落库也不进本节投影 ⇒ 拿它写终态就会把「**推理**被截」谎报成「**正文**被截」。
> 所以缓冲另开了一个**只有正文那一路会置**的 `textTruncated`（`append()` 里两处 `field === 'text'` 分支），
> `partial_truncated` 写的就是它。⚠ **两处 `truncated` 不是一把尺**：§5.1 那个 SSE 补发快照帧里的
> `truncated` 仍是两路共用的观测位（它只是给人看「这一轮被夹过」，不落库、不进投影），**别拿它反推**
> `partial_truncated`，也别把两者合并成一个字段。

- **上限**：`PARTIAL_PROJECTION_TEXT_CAP = 65536`。#502 之前是 2000，**它咬掉了判据 3**：真库现查单轮
  `round_end.final_text` 最长 **31,707** 字符 ⇒ 一个输出正常长文的中止 run 会被截掉大半，
  「刷新后正文逐字完整」当场不成立。65536 是「现查最大值约两倍」向上取整到 2 的幂。
- **一次查询**：候选 run 确定后，**一条** `run_id = ANY($1) AND type IN ('round_end','run_end')` 的有界查询
  （走既有 `run_events_run_idx (run_id, seq)`）拿完两处来源。**零 DDL、零新索引**（形态 M 明确不新增
  也不删除任何索引）。
- **分页（形态 M 修的第四条审计）**：合成项**只在它 `seq` 所属的那一页出现**——`before` 已经切过它的
  `seq` 就不给（`buildHistorySynthItems(pool, rows, { before, sessionId, pageLow, limit })`）。它 `seq = MAX(seq)` 不受窗口约束，
  不加这道闸就是「往上翻一页，同一段正文再重演一遍」。同一条闸同时管 `run_termination`（§4.4a-2），
  两类合成项共用。
- **排序 / limit**：合成项参与升序排序（按 `seq`），但**不占 `limit`、不参与 `next_cursor` / `hasOlder` 判定**
  （那两个仍只由白名单真实事件决定）。
- **`reasoning_delta` 不参与**（thinking 文本不在本单面上；内存快照里的 `reasoning` 也只给 SSE 帧，不落库）。
- **前端落点**：`StreamEntry` 的 `kind: 'partial'`（中性助手气泡 + 「已中止 · 部分输出」标签，**不是**红色
  错误行）；`placeholder` 条目渲染成一行中性提示（`stream.partialOutput.placeholder`，zh/en 成对）。
  `assistant_delta` 仍然**不得**进下发白名单。
- **已接受边界：刚停止的那一刻不会立刻出现**。合成项只在 `GET /events/history` 响应里存在，而该响应只在
  `openSession`（打开会话 / 刷新 / 重进会话）时拉；run 终态后的 `refreshSession` 只重取 `/api/sessions/:id`
  ⇒ 点「停止」当下界面只有 `run_end` 分隔行，**部分正文要刷新一次才出现**。不是 bug，是落点选择。
- **已接受边界：单副本**。`partial_text` 是**写侧进程内**累加器算出来的（§5.1），而 `round_end.final_text`
  是 durable 的 ⇒ 多副本部署时「那半轮」会丢（丢成什么样：正文只剩已完成轮次，**不是**脏数据）。

响应里多出来的那一项（与真实事件混在同一 `events` 数组里）：

```jsonc
{
  "seq": 168,               // = 该 run 在窗口行里的 MAX(seq)，不新分配
  "run_id": "9d3b2f1e-...",
  "type": "partial_output", // 合成项：不落库、不进 SSE
  "payload": {
    "text": "已经生成出来的正文",       // 已完成轮次的 round_end.final_text + run_end.partial_text
    "chunks": 3,                       // 拼进来的**已完成轮次数**（形态 M 口径）
    "truncated": false,
    "source": "round_end+run_end"
  }
}
```

一个字都没留住时（占位项，`#278` 底线）：

```jsonc
{ "seq": 168, "run_id": "9d3b2f1e-...", "type": "partial_output",
  "payload": { "text": "", "chunks": 0, "truncated": false, "placeholder": true, "source": "none" } }
```

响应 `200`：

```json
{
  "events": [
    { "seq": 12, "run_id": "9d3b2f1e-...", "type": "tool_use", "payload": { "tool_call_id": "c1", "name": "bash", "input": { "cmd": "ls" } } }
  ],
  "next_cursor": null
}
```

> `events` 里可能多出两类**响应期合成项**：`partial_output`（中止 / 失败 run 的部分正文，§4.4a-1）与
> `run_termination`（run 的**终态分隔条**，§4.4a-2）。两者都不是 `run_events` 的行，也不占 `limit`，
> 并且**都只在它 `seq` 所属的那一页出现**。

#### 4.4a-2 合成项 `run_termination`（issue #236：刷新后终态分隔条仍在）

缺陷：`run_end` **不在**下发白名单（§4.4a 首段，红线：历史回放不得驱动前端运行态状态机）⇒ 终止
分隔条只在**实时 SSE** 里出现过一次，刷新 / 重开会话后**完全消失**；#217 补的是「打开会话时对**活跃**
run 对账」，不覆盖终态的历史回放。修法**不碰白名单**：在本**只读**端点里从 `runs` 的终态字段
（`status` + `termination`）**投影**一条展示项。

**存在性判据（三条同时成立，一条 run 至多一条）**：① 该 run 是**本页的候选**——它出现在本次响应窗口的
**白名单行**里，**或**本页 seq 窗口 `[本页最小 seq, before)` 内有它的 `run_end` 行（issue #514 补的：
「`queued` 从未开始就被取消」的 run 只写一行 `run_end`，在白名单行里**零影子**）；
② `runs.status IN ('finished','failed')`（`queued`/`running`/`cancelling` 一律不合成——「还在跑就标已中止」
是新造的误导）；③ `termination.reason` 是**非空字符串**（缺 `termination` / 脏载荷 ⇒ 不合成：**绝不拿
`status` 编一个 reason**）。

⚠ ① 的两路**都只用来发现 run id**：白名单行照旧下发，而 `run_end` 行照旧**永不下发**（红线）——
把 `run_end` 塞进 `HISTORY_EVENT_TYPES` / 前端 `HISTORY_REPLAY_TYPES` 就是把一条运行态语义事件喂给
回放（它会关停止按钮 / 驱动终态状态机，#217 / #236 定的红线）。

| 字段 | 类型 | 口径 |
|---|---|---|
| `seq` | number | = 该 run 在 `run_events` 里的**最大 `seq`**（`run_end` 行本来就在表里 ⇒ 分隔条天然排在本次 run 内容之后；`MAX(seq)` 是**整 run** 口径，不受 `before` 窗口限制；**不新分配**，不推进 `chat_sessions.last_seq`） |
| `run_id` | string | 所属 run（前端幂等键 = `termination:<run_id>`） |
| `type` | string | 固定 `run_termination`（**合成类型，名字故意不叫 `run_end`**：`run_end` 永不进白名单） |
| `payload.status` | string | `runs.status`（`finished` / `failed`） |
| `payload.termination` | object | `runs.termination` **原样透传**（`reason` / `detail` / `operation` / `phase` / `sideEffect` / `errorCode`，字符串叶值截 2000）。分级与标签全由前端从它取 |

- **不落库 / 不进 SSE / 不进白名单**：`run_termination` **不进** `HISTORY_EVENT_TYPES`（后端下发白名单），
  也**不进**前端 `EVENT_TYPES` / `HISTORY_REPLAY_TYPES`——它只在**本端点的响应**里存在（与 §4.4a-1 同一种
  存在方式）。反方向也钉着：库里即使真有一行 `type='run_termination'` 也**不会**被下发。
- **呈现分级（前端）**：`aborted`（用户主动停止）⇒ **中性分隔条** + 母语标签；`failed` /
  `max_rounds_cap` / `persistence_failed` / `final_guard_unverified` ⇒ **红色 `.syserr`**（§5.3 同一张口径表）。
  实时 `run_end` 与历史合成项**共用同一个取词/分级函数**（`useEventStream#runEndLine`）——否则刷新一次颜色就变。
- **幂等**：前端用 `renderedIds` 的 `termination:<run_id>` 去重；实时 `run_end` 渲染后立即登记同一个
  id ⇒ 同一视图里「实时一条 + 历史一条」不会发生；硬刷新后 `renderedIds` 重建 ⇒ 历史项正常渲染。
- **成本**：与 §4.4a-1 **共用同一条** `runs` 查询（`r.id = ANY(...)` + 终态过滤 + `MAX(seq)` 相关子查询，
  走既有 `run_events_run_idx`）⇒ 本次窗口没有 run **且页内没有 `run_end` 行**时一条 `runs` 查询都不发，
  有候选时**也只有那一条**（不重查）。issue #514 新增一条**候选发现**查询（返修后取两列，并按主窗口
  同一口径多取一行探针）：

  ```sql
  SELECT run_id, seq FROM run_events
   WHERE session_id = $1 AND type = 'run_end' AND seq >= $2   -- 本页最小白名单 seq（空页 ⇒ 0）
     [AND seq < $3]                                           -- before（游标之下才属于本页）
   ORDER BY seq DESC LIMIT $4                                 -- $4 = limit + 1（多取一行探针）
  ```

  每次响应**至多一条**；非空页的窗口被 `[pageLow, before)` 夹住，空页是 `[0, before)` 那一段。
  **准确的算术（二次审计 LOW-1 + 一次性真库自证，别再被读成「扫过的行数 = 1」）**：
  - 未缓存时一次 history 响应最坏 **6 条查询** = handler 5 条（① 会话归属 `chat_sessions`、② 主窗口
    `run_events`、③ 本条候选发现、④ `runs` 批量投影、⑤ `partial_output` 的正文投影）+ 会话鉴权 1 条。
    #514 之前是 5 条，本单**多出的就是 ③ 这一条**；③ 的候选 id 并进 ④（不为它另打一条 `runs`）。
  - `LIMIT` 封的是**返回条数**，不是**排序 / 过滤前的行数**。③ 在执行计划里有**两条访问路径**，
    planner 按统计选（现查读数见下），两条都带残余过滤 `type = 'run_end'`：
    | 路径 | 什么时候被选中 | 扫的量 |
    |---|---|---|
    | `run_events_session_id_seq_key`（`UNIQUE (session_id, seq)`）**反向扫** | `run_end` 相对 `limit` 较密、或页窗口很窄 | 本页窗口内的**事件行数**（取满 `LIMIT` 即停 ⇒ 扫描量 ≥ 返回条数） |
    | `run_events_run_end_key`（部分唯一 `WHERE type='run_end'`）+ **Top-N 排序** | `run_end` 稀疏（部分索引命中面远小于会话总行数） | 全库/该会话的 **`run_end` 行数**（与主窗口的 seq 窗口**无关**），随后 `Sort Method: top-N heapsort` 取前 `limit + 1` |
  - ⇒ 两侧各说对一半：**既有文档**那句「走 `UNIQUE (session_id, seq)` 倒序扫」只是其中一条路；审计
    LOW-1 那句「`run_events_run_end_key` 在 `run_id` 上帮不上这条查询」也只是另一条——**它在稀疏时
    恰恰是 planner 选中的那条**（它同时保证「每 run 至多一行 ⇒ 候选数有界」）。别把任一句当承诺。
  - **真库读数**（2026-11-16，一次性容器 `postgres:16` / 16.15，形状照 `docs/data/schema.sql:355-372`
    现建，**不是** dev 库、**不是** migrations 全量 ⇒ 它证明的是「计划长这样、这两条路真的会出现」，
    不是「dev 库此刻就走这条」）：全库 255,005 行、目标会话 55,005 行、目标会话 `run_end` 4 条时，
    `… AND seq >= 0 ORDER BY seq DESC LIMIT 3` ⇒ `Bitmap Index Scan on run_events_run_end_key`
    + `top-N`（`Execution Time: 0.03 ms`）；把该会话 `run_end` 灌到 5,004 条、`LIMIT 501` ⇒
    `Sort Method: top-N heapsort Memory: 95kB`、`rows=5004 → 501`、`Execution Time: 2.6 ms`；
    同一时刻再跑 `LIMIT 3` ⇒ 计划**改走** `Index Scan Backward using run_events_session_id_seq_key`
    + `Filter: (type = 'run_end')`。**结论与代码无关、只与文档有关**：这条查询的成本上界是
    「该会话的 `run_end` 行数」或「页窗口内的事件行数」取较小者，两者都不受 `LIMIT` 约束。
  - 把 ③ 并进 ② 的 `UNION ALL` 一条路（省掉这一条、并顺手消掉下面残余 ②）需要 fake 能解析 UNION，
    本单不做，登记为后续单。
- **尾巴页（游标之下零白名单行）的窗口与重叠**（#514 返修，二次审计第 3 条）：那种页的候选发现窗口是
  **`[0, before)`**——不是某个「有界尾巴」。于是两次独立请求（`before` 分别取两个不同的值）在同一段尾巴上
  **重叠是游标分页的本性**，本单不消除它；消除重复渲染的是**游标 + 前端幂等键**：
  - 游标取**已发现行里最小的 `seq`**，下一页窗口是 `[0, 那个 seq)` ⇒ 与本页窗口**严格不重叠**，
    且逐页严格递减 ⇒ 整条翻页链**不重不漏**（用例：三页翻完 6 条 `run_end`，合起来不多不少不重复）。
  - 即便重叠真发生（客户端重试 / 同一 `before` 重放），前端也只画一根条：`addRunTermination` 的
    **幂等键 = `termination:<run_id>`**（现读坐标 `portal/frontend/src/stores/workbench.ts:574-598`，
    `id` 在 `579`、去重在 `581-583`；同一个键还被实时 `run_end` 渲染后经 `markRunTerminationRendered`
    登记，见 `#600`）⇒ 同一视图里重复到达的同一 run 分隔条**当场被丢**，不会画两根。
    `partial_output` 同理，键是 `partial:<run_id>`（同文件 `#addPartialOutput`）。
- **已接受边界**：① 只覆盖「该 run 真落在本次响应窗口里」的那一页（同 §4.4a-1 的窗口口径）；
  候选发现的候选数上界 = `limit`（极端会话「一整页都是被取消的 run」时，一页最多带出 `limit` 条分隔条）；
  ② **非空页**的截断残差（本单**认下来不动**）：当一页里既有白名单行、又有超过 `limit` 条 `run_end` 行时，
  发现查询按 `limit` 截断，而比它更老的那几条落在 `[pageLow, minDiscoveredSeq)` 之间——下一页窗口是
  `[0, pageLow)`，**接不住**它们 ⇒ 这几条分隔条在这一串页里露面不了。不为它挪游标：非空页的游标属于
  白名单行，压到 `pageLow` 之下会**跳过真实事件**（用例钉着：`#514 返修：非空页的游标所有权…`，现读 portal/test/session-events-history.test.js:876）。
  真要修就把发现并进主窗口查询（`UNION ALL` 一个只带 `run_id` 的分支），与上面成本段那条同一个后续单；
  ③ 合成项**不带 `usage`**（实时 `run_end` 的 `· tokens a+b` 后缀在历史里不重建——与 #282「刷新后运行态数字
  拿不回来」同一口径，不拿历史值假装实时）。
- **已修 ④（issue #561）：第三种形状 —— 非空页里「没有更老的白名单行」⇒ 翻页链提前收敛**（**② 盖不住它**）。
  机制（现读坐标，逐条对得上）：`http.js:4150` 取 `pageLow` = 本页最小白名单 seq；
  `http.js:4289` 发现查询带 `AND seq >= $2`（`$2 = pageLow`）⇒ 比 `pageLow` **更老**的 `run_end` 不参与发现；
  `http.js:4158` `whitelistCursor` 要 `hasOlder` 才给，而这一页之下**已无更老的白名单行** ⇒ null；
  `http.js:4171` `tailCursor` 只在 `rows.length === 0 && truncated` 才给 ⇒ 非空页恒 null；
  ⇒ 旧口径 `next_cursor: whitelistCursor ?? tailCursor`（原 `http.js:2933`）让**游标就地变 null，尾巴页根本没被走到**。
  与 ② 的区别（这条决定它是不是已知项）：这里发现行**远少于 `limit`**（复现里只有 1 条、`limit=1`，
  **没发生截断**），断点纯由游标提前置 null 造成。
  **现口径（本单已修）**：那种页先打一条**页界之下的存在性探针**（`http.js#hasTerminalRunBelow`，
  `SELECT 1 FROM run_events WHERE … type = 'run_end' AND seq < pageLow AND run_id IS NOT NULL LIMIT 1`）：
  页界之下**有**终态行 ⇒ `next_cursor = pageLow`（`http.js:4181` 的 `belowCursor`，汇流在 `4187` 的
  `whitelistCursor ?? tailCursor ?? belowCursor`）；**没有** ⇒ 照旧 `null`，不多发一次空页请求。
  三个入口条件缺一不可：本页非空（空页走它自己的 `tailCursor`）、`hasOlder === false`（还有更老
  白名单行时游标仍归白名单行 = ① 的所有权不变）、`sessionId != null`。
  ⚠ **游标必须恰好等于 `pageLow`，绝不许更小**：`pageLow - 1` 会把紧贴页界之下那一行（真实事件或
  更老的终态行）**跳过**——那正是 `#514 返修：非空页的游标所有权…` 钉住的红线（现读 portal/test/session-events-history.test.js:876）；新用例里
  「紧贴页界之下的那条 `run_end`」（seq = `pageLow - 1`）就是这条红线的承重位（变异「游标减一」当场红）。
  成本：那种页每次响应**多一条 `LIMIT 1` 探针**（不取列、不进候选、不打 `runs`）；上限仍是
  「候选发现 1 + 探针 1 + `runs` 1」，已由 `#514 成本…` 那条用例分开记帐（现读 portal/test/session-events-history.test.js:721）。
  **两条既有登记仍然存在、本单不动**：② **非空页的截断残差**（一页里既有白名单行又有超过 `limit` 条
  `run_end` 时，比 `limit` 更老的那几条仍落在 `[pageLow, minDiscoveredSeq)` 接不住；本单只开了
  「页界**之下**」那一侧，没有动「页内截断」那一侧）；③ 合成项不带 `usage`；① 只覆盖该 run 真落在
  本次响应窗口里的那一页（含**会话尾巴页**那串的窗口口径，包 §4.4a-2 成本段）。

```jsonc
{
  "seq": 168,                 // = 该 run 的最大 run_events.seq
  "run_id": "9d3b2f1e-...",
  "type": "run_termination", // 合成项：不落库、不进 SSE
  "payload": { "status": "finished", "termination": { "reason": "aborted", "detail": "stopped by user" } }
}
```

错误：`401 unauthorized`；`404 not_found`；`400 validation_failed`（`limit` / `before` 非正整数）。

### 4.4b `GET /api/sessions/:id/folded/:round`（issue #189；口径于 #375 改版）

折叠横幅上「查看原文」的只读懒加载端点。鉴权同 `GET /api/sessions/:id`（非属主/不存在一律 `404 not_found`，不泄露存在性）；`:round` 是**折叠行自己的 round**（不是 `foldedRoundRange.to`）。

**200 响应**（`turns` 一律走同一个本仓投影 `projectTranscriptForDisplay`（`portal/src/display-projection.js`，来源见文件头），不另造折叠渲染，#95 红线）：

```json
{ "round": 137, "turns": [ … ], "source": "rebuilt", "truncated": true, "dropped_messages": 317 }
```

| 字段 | 口径 |
|---|---|
| `round` | 请求里的折叠行 round，原样回显 |
| `turns` | 原文投影结果，**形状与 #189 一版完全一致**（新字段只增不改，旧前端无需改） |
| `source` | `rebuilt` = 按 `foldedRoundRange` 从同会话已有轮行重建；`archive` = 只拿得到那一行的归档（无 range 的存量行 / range 内无正文） |
| `truncated` | 布尔位（**不塞省略号文本**，截断标记由前端出，先例同 §4.4a-1）。重建行数超 `FOLDED_REBUILD_MAX_ROWS = 2000`（与 U7 recall 同尺）**或**归档被上游夹断 ⇒ `true` |
| `dropped_messages` | 上游夹断丢掉的条数（取 `record.foldedPayloadMeta.droppedMessages`）；无则 `0` |

**`turns[].toolCalls[].resultPreview` 的配对口径（#387）**：重建路（`source:'rebuilt'`）在喂本仓投影**之前**，
先把本 range 内各行的 `tool_result` 按 `tool_use_id` 挂回带 `tool_use` 的那条记录（`portal/src/sessions.js#attachToolResultsToRecords`，
**纯读侧**：不改 `rows`、不动账本、不改本仓投影 `projectTranscriptForDisplay`（`portal/src/display-projection.js`，来源见文件头））。于是 `toolCalls[]` 上的
`resultPreview` / `isError` / `executionStatus` / `durationMs` **与主消息流同一个来源**（预览长度与截断规则全在上游，
宿主不复制第二把尺，#95 红线）。为什么必须挂：0.23+ 账本一轮是多行（`:msg:<n>:0` = assistant 的 `tool_use`、
`:msg:<n>:1..k` = 每个 `tool_result` 各一行、载体行 `messages` 为空），而上游的配对**只扫本条记录的 `messages`**
⇒ 不挂就是真机读到的 `resultPreview` **0/98**（§8.62）。

**配不上不伪造**：`tool_use_id` 在本 range 内查不到结果（结果行在折叠范围之外 / 只有 `tool_use` 没有 `id`）
⇒ 上游**连 `resultPreview` 这个键都不写**（不是空串、不是 `null`）；前端据此「归一后为空就一行不画」。
同一条记录内已结清的调用**就近取本记录那份**结果，不被别处的同 `tool_use_id` 改写（崩溃恢复后
`:round:<n>` 与 `:round:<n>:resume` 双载体是真形状，§8.38 末）。**取行范围不因配对而放宽**：
WHERE 仍是 `round BETWEEN from AND to`，范围外的结果行不会被搬进原文。

**同一个 `tool_use_id` 在 range 内有多份结果 ⇒ 先按调用身份键（`erix.toolCallKey`）精确配，键缺席才取「就近」**；
既不取最后一条也不取第一条（PR #541 第三方审计 MED + issue #562，§8.132）。`tool_use_id` 是 **provider 给的 id**，上游明写它**不保证在一个 run 内唯一**
（`erix-agent/src/tool-fact.js:209-210`：「**跳轮不在这里继承**：provider id 不保证 run 内唯一（issue #284）」），
所以「round A 用 `x` 得 A、round B 用 `x` 得 B」是合法形状。配对尺（**先看调用身份，身份缺席才看位置**，#562）：

1. **键精确配**：调用块带非空 `erix.toolCallKey`（引擎的耐久身份键，`tool-fact.js:269` `ensureToolCallKeyOnBlock`）
   ⇒ 只认同 `tool_use_id` 下**该键相等**、且**尚未被别的调用消费**的那条结果（结果块只在「中断重放」那条路上
   才带这个键：`erix-llm-kit/src/loop/orchestrator.js:5511`、`:5539`；普通执行路径的结果块上**没有**）；
2. 键缺席 / 键没配上 ⇒ 取该 `tool_use` **之后最近**的一条**未被消费**的同 id 结果（正常形状：结果行紧贴自己的调用行）；
3. 之后一条都没有 ⇒ 回退取**之前最近**的一条未被消费的（resume 复放：`:round:<n>:resume` 行重发旧调用，结果落在前面）；
4. 同 id 的结果已全部被别的调用消费 ⇒ 仍按就近复用那一条（复放行只有那一份结果可挂，不挂就退化成缺键）；
5. 一条都没有 ⇒ 回到上面的「缺键不伪造」。

**每个结果块最多被一个调用消费**（按块引用记）：同 id 的两条调用各自拿自己那份「返回了什么」，不共用同一条结果。

位置是账本真实先后（`seq` 按「记录 → 消息 → 块」单调发号，记录顺序就是 SQL 的 `ORDER BY round ASC, append_seq ASC`）。
⚠ **不是「取第一条」**：那只是把错的方向反过来（round B 会显示 A）——正确性来自**位置**而不是插入顺序。
同 id 出现多份时**可观测**：`rebuildFoldedRange` 走 `log.warn` 打一条（条数 + 一个示例 id），
**零新事件类型、零 DDL、零响应字段**（响应形状是契约，本端点不为此加键）。

**响应体积的上界是「每条预览」，不是「每次响应」**（PR #541 LOW #2，只登记算术，本单不做响应级封顶）：
上游 `truncated()` 的预览上界是 `MAX_RESULT_PREVIEW = 400` **UTF-16 代码单元** + 一个省略号 = 401
（**订正**：本段先前写的是「码点」，错的——`truncated()` 用 `text.length` 判长、`text.slice(0, maxChars)` 截断，
单位是**代码单元**；`projection.js:31` 定义三个上界 120 / 400 / 1200 走同一个 `truncated()`），而那是**单条**
`resultPreview` 的尺。本端点只封顶**行数**（`FOLDED_REBUILD_MAX_ROWS = 2000`）而**不封顶每行的块数**，
所以最坏算术是：`2000 行 × 每行 1 个结果块 × 401 个代码单元 ≈ 802,000 个 UTF-16 代码单元 ≈ 0.8 MB` 普通文本
（**JSON 转义前**；一个结果的 `content` 是数组时每个带 `text` 的子块都会拼进同一句预览，所以「每行块数」
真的是唯一没被封顶的那一项）。前端要画加载态/上限提示请按这条算，不要把 400 当成整个响应的上限。

**已接受边界（PR #541 第三方复审后的两条残差 + 一条口径订正；当时那条 PR 均不修、代码零改动）**

- **边界可以切开代理对**（上游，**erix-agent#854**）。因为单位是代码单元而不是码点，
  切点落在 emoji 上会留下**孤立高/低代理**。实测（本机等价口径，逐字可跑）：
  `'a'.repeat(399) + '💥tail'` ⇒ `length=405`（单元）/ `404`（码点），`slice(0, 400)` 后末尾是
  `"a\ud83d"`，`/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/` 命中 ⇒ **乱码风险是真的**。
  宿主**不在 portal 侧二次修复**（那是把引擎的口径复制一份，必然漂）；**量级结论不变**，变的只是边界形状。
- **`provider id` 被复用时预览会张冠李戴**（本仓，**issue #562**）：只看 `tool_use_id` + 位置的配对
  在位置序 `call(OLD) < call(NEW) < res(NEW) < res(OLD)` 下会让两个调用的 `resultPreview` **都是新调用那份**，
  旧调用那份真结果界面上哪儿都没有。现行口径见上面「配对尺」：**先按 `erix.toolCallKey` 精确配、
  键缺席才退回就近，且一条结果最多被一个调用消费**。
  **残差仍在**：普通执行路径的结果块不带身份键 ⇒ 两侧键不齐时只能退回就近，位置乱序仍会拿错那一份。
  可观测项照旧：同 id 多份结果会 `log.warn`（文案现读为「`N 个 tool_use_id 在 range … 内有多份结果，已按「就近优先」取一条`」），
  **零新事件类型、零响应字段**。上游 `tool-fact.js` 明写 provider id 不能当跨轮调用身份
  ⇒ 「同 id 两条调用」是**允许的语义**，不是脏数据。
- **两路口径本来就不同**（口径订正）：实时卡片走 `tool_result.result_digest`（worker 侧截 500 个代码单元、
  **无省略号**），刷新后的折叠原文行走 `resultPreview`（引擎截 400 **加**省略号 = 401）。主 agent 派单简报里
  「两路文本逐字一致」那句**是错的**（第三方审计纠正的是简报，不是产品），产品行为如上，无需改。

**已知形状风险（未造出生产者，PR #541 LOW #3，不改代码只登记）**：上游 `textOf()`
（`display/projection.js:84-89`，消费点 `:365-368`）选块的条件是「`type === 'text'` **或** 块上有字符串
`.text` / `.thinking`」——它**不看 `type` 白名单**，而块的 `type` 是可扩展的。于是一条同时带 `type:'tool_result'`
与顶层 `.text` 的「结果块」会**既出预览又出一个可见 user 轮**（而重建路还会把它同时留在自己的行与挂给调用的
那条合成行里 ⇒ 同一句话出两个气泡）。现查结论：**没有真实生产者**——上游唯一的构造入口
`buildToolResultFact`（`src/tool-fact.js:292-312`）只写 `type`/`tool_use_id`/`content`/`is_error`/`erix`/`metadata`，
而真库 `transcript_rounds` 里 **1423 个 `tool_result` 块中没有一条带顶层 `text`/`thinking`**（§8.132 读数）。
⇒ 不改代码、不钉用例（钉一个假想形状等于把它写成契约）；**上游一旦开始往结果块上写 `text`，就要回来钉形状约束**。

**响应体积与刷新频率**（运维读数，不是新契约）：本端点是「点一下才拉」的懒加载，单次代价上界 =
选中行上限 2000 行 × 每行若干结果块 × 每块预览 ≤ 401 码点 ⇒ **最坏 ≈ 0.8 MB 普通文本（JSON 转义前）**；
典型折叠段（几十轮、每轮 1–3 次调用）在十 KB 量级。同一个折叠段反复展开会反复重跑取行 + 配对 + 投影
（前端未缓存），所以它只适合“展开时拉一次”，不要拿它做轮询源。

**口径为什么要改**（#375，背后可见上游 erix-agent#461）：erix-agent 0.25.0 之前 `record.foldedPayload` 是每次折叠从 `from:1` 重发的**全量副本**，所以“只读那一行归档”意外地等于“全部原文”；0.25.0 把它改成**本轮新增的有界差分**（会话级内容去重 + 默认 256 KiB 夹断）⇒ 只读归档只能给出残缺，去重全吸收时甚至是空，而旧口径一律 `404 folded_payload_not_found`、前端文案「原文已不可用（上游未保留折叠前载荷）」——那是假话，原文一直在各自的轮行里。上游契约也已写明：宿主不得把截断/缺失读成数据丢失，`foldedRoundRange` + `navigationRecord` 才是有界指针。

**`404` 语义收窄**：`folded_payload_not_found` 现在只在「range 与归档**两条路**都拿不出任何正文」时才发（旧口径：那一行归档为空就发）。行顺序按 `round ASC, append_seq ASC`（与账本保序口径一致，#338 教训：不得只在页内取行）。

### 4.4c `GET /api/sessions/:id/delegates[/:childRunId]`（delegation P2：子 run 名册与账本）

子 run 在 UI 里**不是 `runs` 表里的会话**（`docs/design/runner-integration.md` §18.1：`runs.session_id NOT NULL` + `runs_one_active_per_session` 两条 DDL 挡死了「子 = 真 run」），所以这两个只读端点从**数据库**读上下文（issue #270101-01——`delegate` 工具的控制面早在 #1304 T11a 就读 DB，这两个 GET 现在与它对齐）。零新事件类型、零新错误码、零审计（与 `GET /api/sessions/:id` 同口径）。⚠ 引擎侧 `withLedgerMirror` 的**文件镜像写**暂留（runner 未改，后续单再撤），但**这两个端点不再读那些文件**。

数据源是 **DB**：子身份 + `state` 来自 `chat_sessions`（`kind = 'subagent'` **且** `parent_session_id = <本会话>`）联 `runs`（一个子 run 就是一行 `runs`；`max_attempts` 是 `run_queue` 的列，不是 `runs` 的列），账本/终稿来自 `transcript_rounds`（`transcript_key = <子会话 uuid>`，按 `round, append_seq` 排序）。作用域按**父会话**而非父 run ⇒ 同会话后一个 run 能看见本会话跨 run 派出的全部子——与 #1304 T11a 同一条规则。`state` / `termination` 映射走共享叶子模块 `portal/src/subagent-roster.js`（`stateFromDb` / `rosterRecordFromDb`），与 `delegate` 控制面逐字节同一份，UI 与工具不会漂移。**列表 DTO 不再输出 `resultTruncated`（#270101-01 评审）**：算它要逐子拉终稿全文（`fetchRunAssistantText`），远违 8 MiB 成本红线，且前端零消费者——抽屉直接从 `transcript_rounds` 展示子的终稿全文。旧的 `delegationRoot` / `rosterDir` / `transcriptPath` 文件路径 helper 仍导出（它们用的 id 形状校验——`runId` 是 uuid、`childRunId` 是 `sub-<uuid>`——仍是 400 的口径、也是剥 `sub-` 取子会话 uuid 的依据），但两个端点**不拼路径、不碰盘**。旧子（本单之前出生、无 `chat_sessions` 子会话行）现在直接 `not_found`——与 T11a 同口径的已知缺口。

鉴权同 `GET /api/sessions/:id`（`fetchSession` 同一个 404，不泄露存在性），再叠两层：**`runId` 必须属于该会话**（查 `runs` 表）且子必须解析到一行 `chat_sessions`（`kind = 'subagent'` 且 `parent_session_id = 本会话`）——形状合法不等于存在。`runId` 是**必填** query 参数。账本端点区分 UI 空态依赖的两个 404 reason：不是本会话的子（或无子会话行）⇒ `details.reason = 'not_in_roster'`；子是本会话的但没有 `transcript_rounds` 行 ⇒ `details.reason = 'no_transcript'`。账本超 8 MiB ⇒ 413 `payload_too_large`，`details.{size,max_bytes}`（`size` 是 DB 侧 `SUM(octet_length(record::text))`，在读行之前先探针）。

```
GET /api/sessions/:id/delegates?runId=<parentRunId>[&activity=1][&page=1&page_size=10]
  → { "items": [ <DelegateItem> … ], "skipped": 0, "live_count": 1,   // 每条带 "sessionId": <子会话 uuid>（#270101-01：恒为 uuid——旧子不再出现）
      "pagination": { "page": 1, "page_size": 10, "total": 3, "total_pages": 1 } }   // createdAt 升序 + 页码式（§1.3）
GET /api/sessions/:id/delegates/:childRunId?runId=<parentRunId>&tail=100
  → { "childRunId": "sub-…", "sessionId": "<uuid>", "state": "completed", "messages": [ … ], "truncated": false, "totalTurns": 3 }
```

**`sessionId`（DB，#270101-01）**：这里出现的每个子都有一行 `chat_sessions`（子就是按它做键的），所以两个响应都给出子会话 uuid——**永不为 `null`**（无子会话行的旧子现在 `not_found`，与 #1304 T11a 同缺口）。账本端点剥 `sub-` 得候选 uuid 后会**再验 `parent_session_id`**，所以别的会话的子永远不会被报成这个会话的。（`page` 从 1 起、`page_size` 缺省 10 上限 100，非法值回落）；`total` = 本会话的子数，`total_pages = ceil(total / page_size)`（`total = 0` ⇒ 0），越界 `page` 回空 `items` + 真实 `pagination` 元数据（不读任何账本）。`skipped` 恒为 `0`（DB 行不会是坏文件）。**`live_count` 随全后台子现实（#1327）与 DB 切换而改口径**：它是 `state` 为活态（`queued` / `running`）的子数，**不再按父 run 是否终态归零**——后台子活得比父 run 长，父终态是常态，不能把它归零（徽标/停轮询只有靠服务端聚合整个会话而不是当前页才正确）。`stale_count` 现在恒为 `0`（保留键给旧前端）：DB 里子的终态由门户 reaper / agentd 心跳收敛（#1304 T11a、#1327），不再有「名册文件永久停在 `running`」的孤儿可数。

**`items[]`（`DelegateItem`）是逐字段白名单**，不是名册记录原样下发（里面还有 `resultText` 整段子 run 终稿、`pid`、`statusPath`、`verification`、`taskDigest`、`budgetSource`，下发它们等于把 UI 没要的东西变成契约）：

| 字段 | 类型 | 口径 |
|---|---|---|
| `childRunId` | string | 派生为 `sub-<子会话 uuid>`——模型面 id，与 `delegate` 接受的字面值相同（#270101-01，与 T12 快照对齐；裸 `runs.id` 永不出现） |
| `state` | string | 由 `stateFromDb` 对子的 `runs` 行算出的七值枚举（见下）；不是文件原字段 |
| `cwd` / `model` | string \| null | 子的 cwd（P1 沿用父的）与模型；缺位 `null` |
| `createdAt` / `endedAt` / `updatedAt` | number \| null | 毫秒 epoch（引擎 `updatedAt` 是单调水位） |
| `termination` | string \| null | **引擎 reason 字符串**（见下方红线）；对象形态一律 `null` |
| `errorMessage` | string \| null | 子 run 抛错时的错误文本（引擎侧截到 1000 字符） |
| ~~`resultTruncated`~~ | — | **已从 DTO 摘除（#270101-01 评审）**：不再是 `DelegateItem` 的键——见上（算它要逐子拉终稿全文；前端零消费者） |
| `hasTranscript` | boolean | 子有没有 `transcript_rounds` 行——**用本页子会话的一次 `= ANY(…)` 存在性聚合填**，不为此读账本正文 |

`skipped` 恒为 `0`（#270101-01）：DB 行不会是坏件，没有可跳的。**这里不再有「坏文件打成 500」这回事**（已无文件）。无子的会话 ⇒ `{ "items": [], "skipped": 0, "live_count": 0, "stale_count": 0, "pagination": { "page": 1, "page_size": 10, "total": 0, "total_pages": 0 } }`（**不是 404**：「还没派过子 run」是正常态；抽屉每 2s 轮询一次）。

**`activity=1`（#593，可选）**：给每条 item 追加一个 `activity` 对象，回答「这个子 run **现在**在干啥」。**不带（或带 `0` / `true` / 其它任何值）时响应与上表逐字段相同**——`activity` 键根本不出现，也不读任何账本（判据：形状不变）。

| 字段 | 类型 | 口径 |
|---|---|---|
| `at` | number \| null | 子最近一条 `transcript_rounds` 行的 `created_at`（ms，**最后一次写入证据**，不是消息自己的 `ts`）。非活态子 / 无账本行 ⇒ **不写这个键** |
| `turns` | number \| null | 投影后的逻辑消息数；账本超上限或无账本行 ⇒ `null` |
| `kind` | `'tool' \| 'text' \| 'tool_result' \| 'none'` | 最近一个可定性的动作：投影后**从后往前**扫，第一条能定性为动作的消息 |
| `tool` / `args` | string | 仅 `kind='tool'`：工具名 / 参数摘要（各 ≤120 **码点**，超长末位 `…`） |
| `text` | string | 仅 `kind ∈ {'text','tool_result'}`：正文片段（≤120 码点） |
| `stale` | boolean | **恒 `false`（#270101-01）**——改读 DB 后子的终态由门户 reaper / agentd 心跳收敛，不再有「卡在 `running`」的孤儿；保留键让旧前端仍能解析（与 `stale_count = 0` 同尺，见下） |

成本与降级（每条都有判据）：

- **只对活态子读账本**（`queued` / `running`）：终态子的 activity 是零账本读（不探针、不读全量行）；它的终稿只有抽屉（`getDelegateTranscript`）会读，列表从不取文——`resultTruncated` 摘除后列表彻底不取终稿（#270101-01 评审）。
- **缓存键 = `(子会话 uuid, 账本行数, 账本字节数)`**（#270101-01 评审：把字节数放进键 ⇒ 原地 `UPDATE` 不改行数但内容变长也会失效）：活子先跑一条 `COUNT + octet_length + MAX(created_at)` 探针；行数**和**字节数都没变才复用上次摘要，**零全量行读**。子 run 逐消息追加 ⇒ 2s 一轮里绝大多数命中缓存，稳态成本 ≈ 每个活子一条廉价探针。进程内 LRU（256 条 / TTL 5 min），丢失只意味着多读一次行。（替掉旧的 `(绝对路径, size, mtimeMs)` `stat` 缓存。）
- 账本 **> 8 MiB ⇒ 不读、不 413**：`{kind:'none', turns:null}`（与账本端点故意的差异：面板不是正文读取面，降级优于报错）。
- **一条 SQL + 每个活子一条探针**：`activity=1` 走 `chat_sessions` × `runs` 一条 join（按 `parent_session_id`）加一条存在性聚合，再给本页每个活子一条廉价探针。父 run 的 `status` 不再用来算 `stale`（#270101-01）。错误顺序现为 **会话 404 → `runId` 形状 400 → 父 run 404**（#270101-01 评审：`fde_name` 400 闸已去掉——DB 读侧不需要家目录，有会话但没 `fde_name` 的用户照样拿到名册）。归属先判，越权的人不该从错误码读出「这个 session 存在」。

**为什么 `stale` 现在恒 `false`（#270101-01）**：#1304 之前的文件设计预期后台子会比它的父 worker 活得久（worker 200 ms 就 `process.exit(0)`，嵌套的子 `runLoop` 随进程消失，`finishRun` 永不跑，名册文件永久停在 `running`），而门户活在宿主、名册 `pid` 在容器，只能标「父终态⇒stale」而不改写引擎的文件。#1304 把子挪进 **`chat_sessions` 里的后台 run**、本单又把 UI 挪到 DB 之后，子的终态由门户 reaper / agentd 心跳收敛（#1304 T11a、#1327）——「文件卡在 `running`」的孤儿不复存在。于是每个子 `stale` 都是 `false`、`stale_count` 都是 `0`（两个键都为旧前端保留）；前端仍不得把真活态子（`state` = `queued` / `running`）画成绿（D9）。

> 为什么要有这个参数而不是让前端自己读账本：面板每 2 s 一轮，前端逐个拉账本端点 = N 个请求 × 每次全量折叠投影（`foldLedgerRecords` → `projectTranscriptForDisplay`）；服务端一次名册查询 + 每个活子的探针缓存能把稳态成本压到「每个活子一条廉价探针 + 每 2 s 一条名册 SQL」。

`messages[]` 是**与主对话同形**的 turn：本仓投影 `projectTranscriptForDisplay`（`portal/src/display-projection.js`，来源见文件头）的输出（`role`/`text`/`blocks`/`toolCalls`/`reasoning`/`round`/`ts`/`key`/`meta` 逐字透传，#95 红线）上叠四个宿主字段 `id`（`<childRunId>:<全量下标>`）/ `seq`（全量下标，所以向前翻页时同一条消息的 id 不漂移）/ `run_id`（= `childRunId`）/ `created_at`。⚠ `created_at` 是**轮行落盘时刻**（投影的 `ts` 读的是载体行），不是消息成型时刻，只当轮级时间戳用。

**折叠与切尾的顺序（不得改）**：读全量行（`transcript_rounds`，按 `round, append_seq` 排序）→ `portal/src/transcript-fold.js#foldLedgerRecords` → `projectTranscriptForDisplay` → **才** `slice(-tail)`。在原始行上切会把一轮切成半轮（`:msg:<round>:<seq>` 分片行与它的载体行分散在切界两侧），折叠拿到缺片的一轮 ⇒ 工具结果配不上对（#337 的老病根）。⚠ `foldLedgerMessages` / `foldMessageRows` **不在 `erix-agent` 的导出面**（实测 `undefined`，深引被包 `exports` 挡），所以用的是本站镜像——它正是 `runner/lib/store.js#load` 用的同一份口径（两份 `SHARED-FOLD-CORE` 逐字节对拍），也是上游读侧的**超集**（多一道 `partOf` 解链闸）。本站两条入口共用同一份 `planFold`：`session-view.js` 走 `foldTranscriptRows`（DB 行）、这里走 `foldLedgerRecords`（从 DB 行的 `record` 列读出的账本记录），不是两套规则。

**参数与错误**

| 情况 | 结果 |
|---|---|
| `runId` 缺席/空串 | `400 validation_failed`，`details.field='runId'` |
| `runId` 不是 uuid（含 `runId=../../etc`） | `400 validation_failed`，`details.field='runId'`，不发子/账本查询（会话归属查询先跑；id 形状在任何名册或账本查询之前检查） |
| `childRunId` 不是 `sub-<uuid>` | `400 validation_failed`，`details.field='childRunId'`，不发子/账本查询 |
| `tail` 非 1..500 的整数（缺省 100） | `400 validation_failed`，`details.field='tail'` |
| 会话不存在 / 不属本人 / 已归档 | `404 not_found`（`session not found`，与 §4.2 逐字相同） |
| `runId` 不属于该会话 | `404 not_found`（`delegate not found`，不泄露 run 的存在性） |
| `childRunId` 不能解析到本会话的子（`chat_sessions` 行 `kind='subagent'` 且 `parent_session_id=本会话`） | `404 not_found`，`details.reason='not_in_roster'`（**不碰 `transcript_rounds`**） |
| 子存在但没有 `transcript_rounds` 行 | `404 not_found`，`details.reason='no_transcript'`（子在、账本没落 ⇒ 前端给 `starting` / `no_transcript` 空态） |
| 账本 > 8 MiB | `413 payload_too_large`，`details={size,max_bytes}`（**先探针 `SUM(octet_length(record::text))` 再读**，超限一行都不进内存） |

成本红线：`hasTranscript` 不读账本正文（一次 `= ANY(…)` 存在性聚合）；无子的会话 ⇒ 零账本读；`activity=1` 的额外成本与降级见上（只读活态子、`(子会话, 行数, 字节数)` 探针缓存、8 MiB 降级、一条名册 SQL）；抽屉读账本先探针 `SUM(octet_length)` 判 8 MiB 上限（与 `session-partial-output` 的成本口径同族：单个账本有上限，超了就 413 并提示）；折叠容忍截断/不完整的最后一轮（崩溃时写了一半的最后一行是常态）而不是打成 500。

> **红线：`state` 是名册词汇（7 值：`queued` / `running` / `completed` / `failed` / `aborted` / `timeout` / `interrupted`），`termination` 才是引擎 reason。**
> 引擎的 `TERMINATION_TO_STATE` 把未列出的一切判成 `failed`，而 P1 已把本站当正常收尾的 `no_tool` / `continuation_exhausted` 归一成 `end_turn` ⇒ 这类子在名册里是 `completed`。所以 **UI 分级以 `termination` 为准、过 `portal/frontend/src/lib/terminationReasons.ts`（`RUN_TERMINATION_SYSERR_REASONS`），不要只看 `state`**——只看 `state` 会把 `persistence_failed` / `final_guard_unverified` 这些该红的终态染成绿色。本模块只透传不归一（写侧的词汇封闭性是引擎的不变量，读侧拿它当过滤器只会藏掉真子 run）。

另两条已知边界（不是 bug，边界清单见 `docs/design/runner-integration.md` §18.5）：`transcript_rounds` 行无 TTL，会累积（清理是后续期——引擎的 `withLedgerMirror` 文件镜像也仍在写，待后续单撤）；子共用父 cwd ⇒ 写并行会互踩，对外只说「上下文隔离 + 读密集并行」。 全后台 + DB 口径还有一条代价：若某个子因故永久停在 `running`（reaper / agentd 心跳没收敛），`live_count` 恒 >0 且 `stale_count=0`，前端会持续每 2 s 轮询而没有 ⚪ 兜底——这是去掉旧「父终态⇒stale」闸的必然代价（缓存键里的 `bytes` 是长度不是哈希，原地 UPDATE 若恰好字节数不变仍会命中旧摘要；实际 fold 重写基本都会改长度）。

**`activity=1` 的前端消费口径（issue #593，已实现）**——决定它成本的几条纪律，下面每一格都从它点名的文件里现读 [measured]：

| 纪律 | 形状 | 为什么是这个形状 |
|---|---|---|
| 什么唤醒轮询 | 「本轮存在 `delegate` 工具卡」——**不是**「本轮有工具调用」（`portal/frontend/src/composables/useDelegateActivity.ts`） | 一轮一发名册请求就够；后台的子不该让主线替它付钱 |
| 轮询**何时停** | `shouldPoll` 要求 **(`activeRunKey !== ''` 或 `hasLive`)** **且** `parentRunId !== ''` **且** 存在 `delegate` 触发卡 **且** `!(allChildrenTerminal && !hasPendingCard)`（`useDelegateActivity.ts` 的 `shouldPoll`）：父 run 活跃**不再是唯一前提**——全后台子现实下（#1327、#270101-01），后台子靠 `hasLive`（`live_count > 0`）在 `run_end` 之后仍把轮询续住；只有「父空闲**且**无活子」，**或**「名册全部子终态**且**没有任何 `delegate` 卡还没结果（`card.ok === null`）」才停；空名册**不算**「全部终态」——从未派生子 run 返回空名册，那是正常空态（`portal/src/delegation.js`） | 全后台子下父终态是常态，只按父停会在父一退出就把面板冻住而子还在跑；空名册就停会把「还没写」说成「没得看」 |
| 间隔 | 固定 `setInterval`，`DELEGATE_POLL_MS` = 2000ms（`portal/frontend/src/lib/delegate.ts:55`，**复用**抽屉那个常量，不另开第二个数）+ `inFlight` 单飞守卫（`useDelegateActivity.ts:328`、`:365`） | **故意不用**抽屉那种链式 `setTimeout`：链式之下「单飞」不可证伪（永远可以说「下一发还没发出去」） |
| 标签页隐藏 | `document.visibilityState !== 'visible'` ⇒ 不发请求，interval 继续跑（`useDelegateActivity.ts:332`） | 后台标签页不许占着连接 |
| 失败 | 连续失败到 `failThreshold` 之前一律静默，之后那条降级成安静态（`useDelegateActivity.ts:349`）——徽标是状态面，既不是倒计时也不是警报 | 会喊的状态面比安静的更糟 |
| 活数怎么算 | 优先用服务端全名册聚合 `live_count`（#270101-01：不再按父 run 终态归零），缺字段才回退当前页现算（活态集合 = `lib/delegate.ts#DELEGATE_LIVE_STATES`；`stale` 现恒 false 不影响） | D9「⚪ 不得画成绿」：真活态（`state` = `queued` / `running`）才算「在跑」；DB 版已无「父终态但名册留 running」的 stale 行 |
| 徽标与面板 | 徽标挂在 run 状态条里（`RunStatusBar.vue:218`），N=0 时什么都不渲染——空徽标不许占一行；面板只有一个挂载点（`WorkbenchView.vue:669`），开关态在 store 里（`stores/workbench.ts:651`、`delegatePanelOpen`），这正是「徽标与面板各一个挂载点」的落点 | 两个挂载点会让每一发请求都翻倍 |
| 入口 | 面板一行点开**既有的**只读抽屉（`DelegateChildDrawer.vue`）：`activity` 是摘要层，抽屉是详情层，两者不互相替换 | 抽屉答「它说了什么」，徽标答「它还在不在跑」 |
| 颜色 | 徽标与行的颜色来自本站分级尺规（`lib/delegate.ts` 架在 `lib/terminationReasons.ts` 上；红色集合的唯一来源是 `RUN_TERMINATION_SYSERR_REASONS`，`lib/delegate.ts:13`） | 名册 `state` 是引擎词汇，拿它上色会把 `persistence_failed` 画成绿 |

**为什么是轮询而不是再开一条 SSE** [inference]：子 run 自己没有事件流（见上面第 1 条），SSE 就得一个子一条订阅，而且仍覆盖不到这条轮询存在的理由那个形状——父已经结束、名册还停在 `running` 的后台子，那里已经没有活连接可订阅。

**一条留下的边界** [measured]：`delegate` 工具卡的预览位仍不显示任务文本——`getToolPreview` 的 `PREVIEW_KEYS` 是 `command` / `path` / `file_path` / `pattern` / `query`（`portal/frontend/src/lib/toolSummary.ts:5`），`delegate` 的参数一个都不带。实时文本在徽标、面板与抽屉里，不在卡上。

**明确不做（#593 阶段 2）**：槽位计数 `N/M` [measured：`DelegateActivityBar.vue` 里没有 capacity 字段]、名册 TTL 归档 [measured：`portal/src/delegation.js` 不清名册——只有 `activity` 缓存有 TTL]，以及真·实时通道（websocket / 第二条 SSE / 轮询数据库）。

### 4.5 `POST /api/sessions/:id/stop`

停止当前 run。`AbortController` 跨不了进程（规格 §10.3）——portal 写 DB `cancel_requested_at` 标记 + 状态推进，按当前 `runs.status` 走**两条路径**（**#277** 定稿；实现：`sessions.js stopSession`，同事务内两步**条件更新（CAS）**，禁止先查后改）：

| 当前状态 | 结果 | 为什么 |
|---|---|---|
| `queued`（从未被 worker 领起） | **直接进终态** `finished`，`termination = {"reason":"aborted","detail":"cancelled_before_start"}`，写 `ended_at`，并**同事务从 `run_queue` 摘掉**（queue → `cancelled` + 清 `claim_token/owner_container_id/lease_until/claimed_at`，口径同 §9.11 release / reaper A2） | 没有任何执行体会去报它的终态：`cancelling` 被认领 SQL 排除（§9.3/A2）、终态又只能由 worker 经 U2 写、也不在 reaper 候选集（`q.status='claimed'` 且租约过期）——旧实现在此也写 `cancelling`，导致该 run 永久卡住、会话 `active_run_id` 恒非空 ⇒ UI 恒「运行中」+ 新消息恒 409 `run_in_progress` |
| `running` | → `cancelling`（**不等终态**） | 已执行过、正在等 worker 报终态：worker abort 后经 U2 收敛 `finished`（`termination.reason='aborted'`）或 `failed` |

请求体：无。**`Content-Type` 也不再强制**（issue #236 第 2 条）：无 body 且未带该头 ⇒ 直接按空体处理；
带 body 时仍必须是 `application/json`（逐格口径见 §1.5）。⚠ 前端仍发 `body:'{}'`（带 json 头），
这里放宽的是**手工客户端**那一侧：`curl -X POST .../stop` 不再 400。

响应 `200`（`run.status` = 本次写入的真实状态，不再是写死的 `cancelling`）：

```json
{ "run": { "id": "9d3b2f1e-...", "status": "finished" } }   // queued 分支
{ "run": { "id": "9d3b2f1e-...", "status": "cancelling" } } // running 分支
```

最终终止结果通过 SSE 的 `run_end` 事件（`termination: { "reason": "aborted" }`，依据：erix-agent v0.3.5 `src/loop.js:712`）与 run 状态收敛体现；前端调本端点后应继续听 SSE，不要轮询。**两条路径的 SSE 差别**：`running` 分支的 `run_end` 由 worker 的 U2 终态合成；`queued` 分支无 worker 参与，portal 已把行写终态（本端点不合成 `run_end` 事件行）——前端的「运行中」靠重取会话详情的 `active_run_id` 摘除。

幂等：重复停止仍 `200`（命中已在 `cancelling` 的行，或本端点已写入的 `termination.detail='cancelled_before_start'` 终态行），**零新增副作用**。

错误：`404 not_found`；`409 no_active_run`（无进行中 run）。

> ⚠ **未覆盖（#277 下一片）**：`running → cancelling` 后若容器死掉 / worker 再不报终态，`cancelling` 无人收敛（reaper 只看已领起且租约过期的行，认领 SQL 又排除 `cancelling`）。心跳 `stop_run_ids` 只把停止信号送给**还活着的** worker，不是通用兜底。

### 4.5a `POST /api/sessions/:id/ai-title`（issue #114：AI 改名）

按需（用户点按钮）调**一次** OpenAI 兼容 `chat/completions`，为会话生成 ≤30 字标题。属主鉴权同 §4.2 `PATCH`（非属主/不存在/已归档 → `404 not_found`）。

- **上下文**：该会话最早的 3 条 `user` 消息，各折叠空白并截断 200 字符；要求模型只输出标题本身。
- **provider 解析**：仅使用会话属主 FDE 的 active LiteLLM binding；Station 存储槽位 `model_info.id`，请求体使用配套 LiteLLM `model_name`。不回退已退役的 Station provider/model 目录；没有有效 binding → `409 llm_not_configured`。
- **调用**：`POST <llmGatewayUrl>[/v1]/chat/completions`（`llmGatewayUrl` 已含 `/v1` 则不重复拼接），使用 per-FDE virtual key，超时 15s。
  工单 261020-04（#315 追加）起，这条请求由 **`portal/src/llm-chat.js`** 代发（portal 侧**对话调用面**的唯一出口：
  URL 拼接 / `max_tokens` 必发 / 超时 / 错误映射 / key 只进 `Authorization` 头都在那里）；`sessions.js` 只做会话业务。
  `llm.js` 仍是**网关管理面**，不发对话请求。⇒ 本端点的 HTTP 面（状态码 / `error.code` / 文案）与收口前一致。
- **请求体固定带 `max_tokens: 512`（#315）**：不发时 LiteLLM 会注入该 deployment 的 `litellm_params.max_tokens`
  （#309 切片 1 起 = 模型级「单次输出预算上限」，现网 32768），那是给整个模型设的预算、不是给一行标题设的；
  `context_window` 被配得很小时（管理员笔误）上游会按「prompt + 预留 32768」判超限 ⇒ **这条请求被拒**，症状是
  「点了 AI 改名没反应」（不是 run 失败）。**#322 起这个数只有一个落点**：`portal/src/title-llm.js`
  的 `TITLE_LLM_MAX_TOKENS`，它等于 `llm-chat.js` 的缺省值 `LLM_CHAT_DEFAULT_MAX_TOKENS`（512）——
  不再是「两条路径各自写一遍、靠跨文件读源码的锁提醒对面」。`portal/test/session-ai-title.test.js` 因此改钉
  两个方向：值仍是 512（#315 的结论不变）+ **`runner/lib/session-title.js` 必须不存在**（存在 = 重复复活）。
- **落库**：响应经 `sanitizeTitle` 清洗（去引号/取首行/截 30 字）后写 `title` + `title_source='manual'` + `updated_at`；推一条 `session_updated`（同 #88/#107，不落 `run_events`）。
- **「例外」已消失（#322，2026-10-20）**：本端点过去被记成「portal 不持 LLM 客户端」这条原则的**例外**（用户拍板于
  2026-10-01，#114，仅限本端点）。两件事让它不再是例外：① **那条原则的出处本来就是我记错的**（#88 原文是「只动 portal +
  前端展示；runner/agentd 零改动（标题是 portal 会话元数据，不是引擎事务）」，方向相反）；② **#322 把标题统一到 portal 侧**
  ⇒ portal 是标题的**唯一实现点**，不存在「破例」。现在的分层：`sessions.js` / `session-title.js` = 会话业务，
  **`title-llm.js` = 标题业务**（prompt / 输入截断 / provider 解析 / 降级），**`llm-chat.js` = 对话调用面唯一出口**，
  `llm.js` = 网关管理面（不发对话）。**「自动改名」也在这里**：run 终态后由 portal 用会话最后一段助手文本生成，
  不经容器（§9.6 `title` 字段）。
- ⚠ **接线的硬要求（#322 真机取证；v0.1.20 曾因此静默降级整整一个版本）**：自动改名跑在 `internal.js` 的终态链里，
  那里没有现成的 config ⇒ **`http.js` 必须把 `ctx.config` 交给 `setRunState`，`finishRun` 再透传给 `scheduleAutoTitle`**。
  少任何一跳 ⇒ `title-llm.js` 退回默认网关 `http://127.0.0.1:4100`，而**该地址在 portal 容器内是 ECONNREFUSED**
  （数据面在容器内只能走 `LLM_GATEWAY_ADMIN_URL=http://station-litellm:4000`）⇒ **门槛命中后的每一次生成都静默失败**，退到「首条用户消息截断」，
  而界面**看不出异常**（标题照样会变，只是不是模型起的）。⚠ **别与另一条独立的静默路径混淆**：防抖门槛未命中时
  （已有标题且 `auto_title_seq IS NULL` ⇒ 需 ≥3 轮新 user 消息）整段直接 return，**连 warn 都不发**——
  「标题是首条消息」不等于接线坏了，两者靠日志区分（有 warn = 接线/网关，无日志 = 门槛没命中）。
- **key 纪律**：LiteLLM virtual key 只进 `Authorization` 头，**绝不进日志/错误信息/响应**（上游回显的 key 亦被脱敏）。

请求体：无（空 JSON `{}`）。

响应 `200`：

```json
{ "session": { "id": "s_1", "title": "登录页白屏修复", "title_source": "manual", "...": "..." } }
```

错误：

| HTTP | code | 场景 |
|---|---|---|
| 404 | `not_found` | session 不存在 / 不属本人 / 已归档（同 §4.2 PATCH） |
| 409 | `llm_not_configured` | **只看会话属主 FDE 的 active binding**（#802 现验纠偏）：不存在 `state='active' AND gateway='litellm' AND api_key 非空 AND main_model_id IS NOT NULL` 的行 ⇒ 在**建 run 之前**就拒（判据自 issue #905 起住在 `llm.js` 的 `assertFdeLlmReady`，由**写 `runs` 的唯一出口** `sessions.js` 的 `postMessage` 在开业务事务之前调用 ⇒ 人发消息 / 宏任务 run / 只读审查 run **三条路一并拦**；单测 `portal/test/message-precheck.test.js` 与 `portal/test/llm-precheck-chokepoint.test.js`）。⚠ 旧措辞「**且无启用的 text provider+model**」是已退役 Station provider 目录的遗留（现源码**没有**目录回退，本节正文 `:2112` 早就是 binding-only），别再照旧措辞理解 |
| 409 | `no_user_messages` | 会话还没有用户消息（无可用上下文） |
| 502 | `llm_upstream_failed` | 上游超时 / 非 2xx / 响应无可用标题。`details` 给结构化原因（`{reason: 'timeout', timeoutMs}` / `{reason: 'network'}` / `{reason: 'upstream_status', status}`），**只放状态码与耗时上限，绝不含 key**（#255 起沿用的 `details` 附加结构，见 §2 错误体） |

### 4.5b `GET /api/sessions/:id/coach`（coach S3，工单 `feat-261130-17`：读进度教练态）

读该会话的 coach 态，包成 `{ "coach": <CoachDTO> }`。属主鉴权同 §4.2 `PATCH` / §4.5a（非属主 / 不存在 / 已归档 → `404 not_found`，不泄露存在性）。

**CoachDTO**（`GET` / `PUT` / `POST /check` 三处同一形状）：

| 键 | 类型 | 含义 |
|---|---|---|
| `enabled` | boolean | 是否武装（有行且 `enabled` 为真） |
| `interval_ms` | number | 检查间隔（毫秒） |
| `state` | string | `off`/`done`/`blocked`/`escalated`/`user_stop`/`archived`/`degraded`/`checking`/`waiting`/`due` 之一。**是派生值**：由 `deriveCoachState` 现算，非落库列 |
| `nudge_count` | number | 本轮已提醒次数 |
| `checked_at` | string\|null | 最近一次判定完成时刻（ISO） |
| `ticked_at` | string\|null | 最近一次 tick 时刻 |
| `nudged_at` | string\|null | 最近一次投递 nudge 的时刻 |
| `next_check_at` | string\|null | 下一次到点时刻 = 最后终态 run 的 `ended_at` + `effectiveIntervalMs`（无终态 run ⇒ `null`） |
| `last_verdict` | string\|null | `done`/`continue`/`blocked`/`unclassified` 或 `null` |
| `last_advice` | string\|null | 上次建议正文 |
| `last_error` | string\|null | 上次判定/投递错误 |
| `disabled_reason` | string\|null | `user_off`/`done`/`blocked`/`escalated`/`user_stop`/`degraded`/`archived` 或 `null` |

> **没有 coach 行 = 关**：返回 `{ enabled:false, interval_ms:1200000, state:'off', nudge_count:0, 其余 null }`，**不建行**（读不产生副作用）。

请求：无。

响应 `200`：

```json
{ "coach": { "enabled": false, "interval_ms": 1200000, "state": "off", "nudge_count": 0, "checked_at": null, "ticked_at": null, "nudged_at": null, "next_check_at": null, "last_verdict": null, "last_advice": null, "last_error": null, "disabled_reason": null } }
```

错误：

| HTTP | code | 场景 |
|---|---|---|
| 404 | `not_found` | session 不存在 / 不属本人 / 已归档 |

### 4.5c `PUT /api/sessions/:id/coach`（coach S3：开关与间隔）

写 coach 配置，响应 `{ "coach": <CoachDTO> }`（来自 `RETURNING`）。属主鉴权同 §4.5b（`404 not_found`）。

请求体（`enabled` / `interval_ms` 均可选，但**不得两者皆缺**）：

- `enabled`：出现则必须是布尔。
- `interval_ms`：出现则必须是整数且 `300000 ≤ x ≤ 14400000`。
- 二者皆缺 ⇒ `400 validation_failed`。

语义：

- `enabled:true` 首次 ⇒ 建行并武装（`disabled_reason=NULL`）；曾关过 ⇒ `enabled=true, disabled_reason=NULL, nudge_count=0`（**不清 `nudged_day_count`**，否则关一下再开就绕过日上限）。
- `enabled:false` ⇒ `enabled=false, disabled_reason='user_off', nudge_count=0`。
- `interval_ms` 单写只改这一列。

响应 `200`：`{ "coach": <CoachDTO> }`。

错误：

| HTTP | code | 场景 |
|---|---|---|
| 400 | `validation_failed` | `enabled` 非布尔 / `interval_ms` 非整数或越界 / 两字段皆缺（`details.field` 指出字段） |
| 404 | `not_found` | session 不存在 / 不属本人 / 已归档 |

### 4.5d `POST /api/sessions/:id/coach/check`（coach S3：立即检查）

对该会话**立即**跑一次教练判定（同步执行，服务端上限 30s，内部判定调用 20s），响应 `{ "coach": <CoachDTO> }`。属主鉴权同 §4.5b（`404 not_found`）。

- 忽略**时间闸与退避**（`now - ended_at >= effectiveIntervalMs` 这一条），其余闸门（用户/会话/容器/无活跃 run/无排队/有终态 run/单飞租约/日上限）**全保留**；这次投递**也计数**。与自动 tick 共用同一套判定/动作代码。

请求体：无（空 JSON `{}`）。

响应 `200`：`{ "coach": <CoachDTO> }`。

错误：

| HTTP | code | 场景 |
|---|---|---|
| 404 | `not_found` | session 不存在 / 不属本人 / 已归档 |
| 409 | `coach_disabled` | 无 coach 行或 `enabled=false`（未武装） |
| 409 | `coach_no_evidence` | 会话没有任何终态 run（无判定依据） |
| 409 | `coach_busy` | 单飞租约在飞（`judging_at` 落在 5 分钟租约窗口内） |

### 4.6 `GET /api/runs/:id`

run 详情（Run 对象，§4.1）。用于查看已结束 run 的 `termination` / `usage` / `error`（如 `rate_limited`），以及审批卡片跳转。`model` 是 **claim 时刻的绑定名快照**（#1088，非 runner 回报真值；差异不是硬上限，见 §4.1 Run 表与 `model.md` §1.7）。（例子自 erix-agent 0.33.0 起从 `checkpoint_failed` 换过来——那个码已不再产出，旧档案里仍有；见 §6.2。）

### 4.6a `GET /api/runs/:id/artifact`（issue #64 R1）

run 终态产物 bundle 取回（runner §6.6）。鉴权：**admin 或 run 属主**（session cookie；非属主 404，不泄露存在性——与 §4.6 同口径）。

- 该 run 有产物（agentd 终态清场前经 U13 上传）→ `200`，`Content-Type: application/gzip` 流式返回 tar.gz（`Content-Disposition: attachment; filename="<runId>.tar.gz"`；`X-Artifact-Truncated` 标记是否被 20MB 上限截断）。包内结构：`diff.patch`（git diff HEAD，含 staged）+ `files/NNNNNN`（新文件快照，真实路径见 manifest）+ `manifest.json`。
- 无产物（空变更未上传 / run 不存在 / 非属主）→ `404 not_found`。

### 4.7 端口列表

> ⚠ **已退役（P5 去项目化）**：实现对该方法返回 `410 project_api_retired`（`portal/src/http.js`）；以下正文是 P5 之前的历史契约，只作历史参考，不得当现行契约

> 本节只覆盖**已退役的项目维度**列表与未交付的 `PATCH /api/ports/:id`。**现役的列端口端点（本人 / 管理员）与
> 管理员改块（= 搬迁）在 §4.7a**（issue #246 交付②）。

> ⚠ **实现状态（#242 端点全量自检，2026-10-11 实测）**：本节只描述 `GET /api/projects/:id/ports`（已退役 `410`，留档只读）与 `POST /api/ports/:id/preview-ticket`（活端点）。
> 而 **`PATCH /api/ports/:id` 没有实现**：`http.js` 用户面分派（401–583）无该分支，只有 `preview-ticket` 一条子路径正则；真机 `PATCH /api/ports/<真实 id>` → `404 not_found`。
> 下方的 `200 / 403 / 400 / 404` 契约属**未交付的写入口**（读侧 `exposure` 免票判定在 `preview.js` 已实现）——**已裁决不交付**（#250）。
> 理由：预览不对外分享（测试环境会被当成生产），而 `public` 的语义就是「拿链接就能打开」——补这个写入口等于主动开门。
> 真要把契约补上，口径是：**UPDATE + 一行审计 + materialize revision，同事务，不碰 route outbox**
> （实测：`routes.js` 零 `exposure` 分支，每条 router 一律挂 forwardAuth，可见性由 portal 每请求动态判——**不需要重建路由**；
> 要 materialize 只因 `materializer.js:109` 会把 `exposure` 带进容器内 `ports.json`，否则 FDE 自己看到的可见级别是过期的）。

#### `GET /api/projects/:id/ports`

响应 **`410`**（现行，`project_api_retired`）；~~`200`~~（P5 前历史）：

```json
{
  "items": [
    {
      "id": "pa_1",
      "scope": "project",
      "port": 4016,
      "role": "frontend",
      "run_id": null,
      "hostname": "alice-p-proj1-4016.fde.erix.vip",
      "url": "https://alice-p-proj1-4016.fde.erix.vip",
      "exposure": "private",
      "state": "active",
      "released_at": null
    }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `scope` | `project` \| `run`。**Q5 已决**（迁移 `0018` 放开第三值 `fde`：FDE 主机级号池，`run_id` 恒 NULL；项目级仅存量）。本节是 P5 前的历史契约，**现役**列端口见 §4.7a（`scope` 恒 `fde`） |
| `role` | `frontend` \| `backend` \| `debug` \| `spare`（规格 §8.2 端口块用途） |
| `url` | 由 portal 与 Traefik 路由同源生成（规格 §8.1）；前端**只展示/跳转此 url，永不自行拼接** |
| `exposure` | `private`（默认）\| `org-visible` \| `public`（规格 §6.5） |
| `state` | `allocated` \| `active` \| `released` |

#### `PATCH /api/ports/:id`

请求：`{ "exposure": "org-visible" }`。
响应 `200`：更新后的 PortAllocation。
错误：

| HTTP | code | 场景 |
|---|---|---|
| 403 | `forbidden` | 非 admin 申请 `public`（规格 §6.5：public 默认不给） |
| 400 | `validation_failed` | 请求体非法（如 `exposure` 不在枚举内） |
| 404 | `not_found` | allocation 不存在；已 `released` 的 allocation 视同不存在 |

### 4.7a 预览端口列表与管理员改块（issue #246 交付②）

> **为什么要这三条端点**：`GET /api/projects/:id/ports` 随 P5 退役后，**没有任何列端口的 API**，
> 而签票端点 `POST /api/ports/:id/preview-ticket`（§2.8）吃的是 allocation **UUID** ⇒ 普通 FDE 只能靠人
> 查库。#240/#241 的浏览器验收因此全部是主 agent 手工 curl 签票。本节的读端点就是那条缺失的路（单 B 面板拿 `id` 用它）。
> **实现**：`portal/src/http.js`（分派/校验/错误映射/审计）+ `portal/src/portalloc.js`（取数与搬迁事务）；
> 常量仍只来自 `portal/src/previewpool.js`（池 `22000–29999`、每段 10 个、预算 55）。

#### 共同 DTO（两个列端点同形同序）

响应 `200`（信封照既有列表端点 `{ "items": [...] }`，§1.3）：

```json
{
  "items": [
    {
      "id": "7b0a1f2e-9c3d-4e5f-8a6b-1c2d3e4f5a6b",
      "port": 22000,
      "hostname": "alice-p-22000.fde.erix.vip",
      "url": "http://alice-p-22000.fde.erix.vip:8090",
      "state": "allocated",
      "scope": "fde",
      "role": "spare",
      "exposure": "private",
      "observed": {
        "pid": 412,
        "cwd": "~/projects/shop",
        "cmd": "node vite.js",
        "branch": "feat-x",
        "started_at": "2026-10-24T09:00:00.000Z",
        "observed_at": "2026-10-24T12:00:15.000Z"
      }
    }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `id` | `port_allocations.id`（UUID）——**签票端点的路径参数**，缺它本端点就没意义 |
| `port` / `hostname` / `url` | 号池里本 FDE 那个对齐块的成员；`url` 与路由同源生成（规格 §8.1/§8.5），前端只展示/跳转 |
| `state` | `allocated` \| `active`（首次 forward-auth 放行才升 `active`，规格 §8.6）；**已 `released` 的行不列** |
| `scope` / `role` / `exposure` | 恒 `fde` / `spare` / `private`（#250 裁决：`private` 是唯一交付档位） |
| `observed` | 观测层 MVP（迁移 `0022 port_observations`）：容器内该端口**此刻真有进程在听**的旁证——agentd 采样 `/proc`（LISTEN 端口 + pid + cwd + cmdline + git 分支 + 启动时刻）随 U4 heartbeat 捐带，portal 按新鲜度窗口（45s = 心跳 15s ⚠ × 3，同「连丢判死」口径）附进 DTO。**只读观测用于展示，不是管控**（#246「不检查不限制不 reconcile」不变式不动）。⚠ **`null` ≠ 空闲**：旧 agentd 不上报 / 未跑 0022 的部署也是 `null`；前端不得把 `null` 渲染成「没有应用」。同目录 ≥2 个监听（两个分支各占一口）是前端冲突警告的判据。采样失败整块降级（全 `null`），列表照常。**#468 补两句口径**：① 反推不出项目的观测（`cwd` 是 `~`/`/tmp` 这类非项目目录，或跨 uid 读不到 ⇒ `null`）**照常下发**，服务端不裁；② 「未知项目」的分组是**前端展示层**的裁定（`lib/previewPorts.unknownProjectItems`），**DTO 不新增字段**、不新增行类型 |
| 池外合成行 | 观测到的监听**不在号池里**（如 vite 默认 5173）时，列表额外合成一条**只读行**：`id="observed:<port>"`、`hostname`/`url` = `null`、`state="observed"`、`role="unrouted"`。无地址可开、无票可签（批量签票跳过它），但「这个目录起了服务」对人可见——否则面板会谎报「当前目录没有」。⚠ **#468 D4 放宽**：只排除**平台自己的代码目录**（`/opt/erix` 及其子目录 = agentd/worker 运行时，不是用户的任何项目），其余一律合成——**含 `cwd = null` 的跨 uid 观测与 `~`/`/tmp` 这类反推不出项目的观测**（旧口径「只合成 `~/projects/` 下、其余整条丢弃」会把用户真实的服务凭空抹掉）。Docker 内嵌 DNS `127.0.0.11` 不在这里挡，它在采样侧就被摘掉（#468 D5，`runner/lib/listeners.js` 按 `/proc/net/tcp` 地址段 `0B00007F` 排除） |

**只列活行**（`state <> 'released'`）、**按 `port ASC`**；不游标分页（一块 = 10 行，上限可预期）。

#### `GET /api/me/ports`

> ⚠ **claim 建的 allocation 行不在本列表里**（复审 B-1）：一条存活的 `application_port_claims` 拥有自己的 allocation 行，而那一行与预览块行元组逐字相同（`scope='fde' / role='spare' / exposure='private'`）⇒ 读侧必须反问「这行是不是被活 claim 引用着」（`NOT EXISTS … status IN ('active','pending')`），否则 claim 的端口会撑坏这个列表（它的契约是「一块 N 个预览位」，`POST /api/me/ports/batch-tickets` 也拿它当默认目标集），并让下面改块的幂等判据失效。claim 有自己的读面：`GET /api/applications/:id/port-claims` / `GET /api/admin/port-claims`（§10.1）。下面的 `GET /api/admin/fdes/:fdeName/ports` 同口径；**号池占用总览与选块的占用判据则刻意继续把 claim 行算作占用**——那个号确实被 0019 的全局唯一索引钉住了。

任何已登录用户可调用，返回**自己**的活行。未登录 → `401 unauthorized`（既有口径，本端点不自造）。
**admin 自己通常没有 FDE**（`users.fde_name IS NULL`）⇒ `200 {"items": []}`，**不是 404**。
本人读自己的资源**不写审计**（forward-auth 已经逐请求留痕，§2.7）。

#### `GET /api/admin/fdes/:fdeName/ports`

`requireAdmin`（同其它 `/api/admin/*`，非 admin → `403 forbidden`）。错误码：

| HTTP | code | 场景 |
|---|---|---|
| 400 | `validation_failed` | `:fdeName` 不符合 `FDE_NAME_RE`（`details.field='fde_name'`，同 `git-credential`/`provision` 端点） |
| 404 | `not_found` | **未知 `fdeName`**（复用 admin 面现有码，不新造）。停用中的 FDE 仍算「已知」⇒ 回 `200 {"items": []}`（offboarding 只停用不删号，它的行全已 `released`） |

**审计口径**：读他人资源**必须显式写一行** `audit_log`（不假定框架已自动写——评审已查实现有 admin GET 未一致落实审计）：
`action='admin.fde_ports_listed'`、`actor_id=` 管理员用户 id、`target=` 被读的 FDE 名、
`details={fde_name, item_count}`。**恰好一行**（多写也算噪声）；`400/403/404` **不写**审计。

#### `GET /api/admin/preview-ports/usage` —— 号池占用总览（issue #256 交付①）

`requireAdmin`（同其它 `/api/admin/*`，非 admin → `403 forbidden`，**零新错误码**）。**只读**：
一条 `SELECT` 取全局活行端口 + 所属 `fde_name`（`LEFT JOIN users`），不写库、不入队 outbox/revision、不开事务。

存在的理由：改块（上一条端点）原本只能填一个数字试错，撞 `409 preview_port_block_taken` 才知道那段被占。
本端点把「哪几段被占、哪几段整段空闲」一次算清楚 ⇒ 管理员**先选空闲段**再改块。

下面是 `GET /api/admin/preview-ports/usage?limit=3` 的响应（示例里每个数字都互相能推出来，见紧随其后的算术）：

```json
{
  "pool": { "start": 22000, "end": 29999, "block_size": 10, "total_blocks": 800 },
  "occupied_blocks": [
    { "start": 22000, "end": 22009, "occupied_count": 10, "fde_names": ["alice"] },
    { "start": 22010, "end": 22019, "occupied_count": 3, "fde_names": ["bob", "alice"] },
    { "start": 22050, "end": 22059, "occupied_count": 1, "fde_names": ["dana"] }
  ],
  "free_blocks": { "items": [22020, 22030, 22040], "has_more": true, "limit": 3, "next_after": 22040 },
  "summary": { "total_blocks": 800, "free": 797, "partial": 2, "occupied": 1 }
}
```

示例自洽（逐字段可推）：`occupied_blocks.length` = 3 = `partial` 2（22010 占 3 个、22050 占 1 个）+ `occupied` 1（22000 占满 10 个）；
`free` = `total_blocks` 800 − 3 = 797；三类之和 797 + 2 + 1 = 800 = `total_blocks`；
`limit=3` ⇒ `items.length` = 3 且是**升序的前 3 个**空闲段（22000/22010 被占 ⇒ 从 22020 起；22050 被占 ⇒ 跳过它），
`has_more=true` 因为还有 797 − 3 = 794 段没列出来。

| 字段 | 口径 |
|---|---|
| `pool` | 号池边界 / 块大小 / 段总数，**全部从 `previewpool.js` 推导**（端点实现里零端口字面量，单测有源码级断言） |
| `occupied_blocks` | **只列有活行的段**，按 `start` 升序。占用判据 = **全局活行**（`state <> 'released'`，不分 FDE / scope / role），与迁移 0019 的 `port_allocations_live_global_port_key` **同口径**；`released` 行**不占位**（号码可回收是 #246 的硬判据） |
| `occupied_count` | 该段活行数（`released` 不计） |
| `fde_names` | **数组**（按名字升序、去重）。单端口覆盖可以造出「一段里多个 FDE」的 mixed 形状 ⇒ 只显示第一个会骗人 |
| `free_blocks.items` | **整段无人占用**的对齐块起点，升序，默认前 `50` 段（`?limit=` 可改）。段内有 1 个活行就整段不进这里（与 `firstFreePreviewBlockStart` 的整块跳过一致，避免把外来行侵吞进自己的段里） |
| `free_blocks.has_more` / `limit` / `next_after` | `has_more=true` ⇒ 当前游标（无 `after` 时即从头）之后还有未列出的空闲段；`summary.free` 是整号池空闲段总数（不随 `after` 变）；`limit` = 本次 `items` 的条数上限；`next_after` = 续页游标（本页最后一个空闲段起点，`has_more=false` 时为 `null`）——回传给 `?after=<next_after>` 取下一批 |
| `summary` | `partial` = 该段被占 1–9 个；`occupied` = 占满整块。`free + partial + occupied == total_blocks`，且 `partial + occupied == occupied_blocks.length`（数的是**全部**段，不是列出来的那几条） |

`?limit=` 口径：**缺省 / 空串（`?limit=`）= 不修改 ⇒ 用默认值 50**（与门户「留空 = 不修改」的既有语义一致）；
给值则必须是 `1–800` 的整数，否则 `400 validation_failed` + `details.field='limit'`（复用既有码，**零新错误码**）。
空白串（`?limit=%20`）**不是**空串 ⇒ 按非法值 400（口径边界不含糊）。

`?after=` 续取口径（issue #1213）—— 取 `free_blocks` 的**下一批**（`occupied_blocks` 量小，始终全列）：
`after` = 上一页最后一个空闲段的起点；只回 `start > after` 的空闲段（升序，仍受 `limit` 封顶）。
缺省 / 空串（`?after=`）= 不修改 ⇒ 从头开始（同未传）；
给值则必须是**非负整数**，否则 `400 validation_failed` + `details.field='after'`。
`summary` 始终数**整个**号池，不随翻页变（`free` 是空闲段总数，不是本次返回的条数）。

**审计口径**：读他人资源**必须显式写一行**（照 `admin.fde_ports_listed` 的先例）——
`action='admin.preview_ports_usage_listed'`、`target='preview_port_pool'`、
`details={total_blocks, free_count, occupied_block_count, limit}`。**恰好一行**，且 `details` **不放整份响应体**
（那是一张号池快照，抄进审计表等于多一份会漂移的副本）；`400/403/405` **不写**审计。

#### `POST /api/admin/fdes/:fdeName/ports/block` —— 改块 = **搬迁**

请求：`{ "block_start": 22010 }`。语义是**整段搬到新块**，不是「再发一块」：
`ensureFdePreviewPorts` 是 insert-only（`portalloc.js` 全文件零 `UPDATE port_allocations`），
**只复用它补一段会留下 20 条活行**（旧 10 条继续占号、旧域名继续可访问）——所以旧行必须在本事务里释放。

校验顺序即判据（①② 在任何 SQL 之前，③ 零写，④ 零残留）：

| 序 | 条件 | HTTP / code |
|---|---|---|
| ① | `block_start` 不是整数 / 不在池 `22000–29999` 内 / 未按 10 对齐 | `400 validation_failed`（`details.field='block_start'`，文案给合法起点） |
| ② | FDE 名超预览域名预算（§1.2 的 `preview_hostname_invalid`，预算 55） | `400 preview_hostname_invalid`（**不降级为 warn**） |
| ③ | 目标块已经是本 FDE 的**整块**活行 | `200 {"changed": false, …}`，**零 SQL 写、零入队、零审计**（幂等） |
| ④ | 目标块内有**外来**活行（占用判据 = 全局活行 `state <> 'released'`；本 FDE 自己的活行不算冲突） | `409 preview_port_block_taken`（**禁止**「偷偷换成第一个空闲块」，文案要点名被占的号与下一步动作） |
| ⓪ | 该 FDE 还拿着存活端口 claim（`status ∈ {active,pending}`；在搬迁事务**内**、释放语句之前的一条 `SELECT` 里查）| `409 port_block_has_active_claims`（复审 B-1：释放语句**按 fde 整批扫**活行，而 claim 的 allocation 行与预览块行元组逐字相同 ⇒ 一并释放会让 claim 指向 `released` 行（§10.1）且它的 Traefik 路由消失；**先 revoke 这些 claim**）。零 SQL 写：在第一条 `UPDATE` 之前就失败 |
| ⑤ | 事务内插入数 ≠ 10（并发抢号被 `ON CONFLICT … DO NOTHING` 吃掉） | `409 preview_port_block_taken` + 整笔回滚（**不许部分提交**） |

成功 `200`：

```json
{
  "changed": true,
  "fde_name": "alice",
  "block_start": 22010,
  "block_end": 22019,
  "ports": [22010, 22011, 22012, 22013, 22014, 22015, 22016, 22017, 22018, 22019],
  "released_allocations": 10,
  "revoked_grants": 0,
  "inserted_allocations": 10
}
```

**原子性（实现契约，测试逐序钉住 `portal/test/preview-ports.test.js`）**：单事务、固定顺序

```
BEGIN
 → SELECT 本 FDE 的存活（active|pending）端口 claim                    ← ⓪ 在此判定（复审 B-1），同样零写
 → SELECT 本 FDE 活行端口 → SELECT 全局活行端口        ← ③④ 在此判定，两者都不写库
 → UPDATE port_allocations SET state='released', released_at=COALESCE(released_at, now())
 → UPDATE preview_grants SET state='revoked', revoked_at=COALESCE(revoked_at, now())
                                       WHERE allocation_id = ANY(...) AND state='active'
                                                     ← 两句照 offboarding 的先例写法，**只动 state='active'**
                                                       （`used` 保留原状、撤权**无条件发**，#252；见 §2.8「撤 grant 的口径」）
 → 10× INSERT … ON CONFLICT (fde_id, port) WHERE state <> 'released' DO NOTHING RETURNING id
 → route_revisions → route_outbox（每条新 allocation 一条）
 → materialize_revisions → materialize_outbox（每 FDE 一条）
COMMIT
```

- 任一步失败 ⇒ 整笔 `ROLLBACK`，**零残留**（旧行仍活、无新行、两条 outbox 都没新行）。
- 派生链照旧同事务入队 ⇒ Traefik 路由与 `~/.erix/ports.json` 自动跟上（旧 host 的路由消失、新 host 出现），
  不需要人工 `enqueueFullRebuild` / `runMaterializerOnce`（规格 §8.2「派生必须自动」）。
- `released` 行**不占位** ⇒ 号码可回收：搬出去再搬回**同一块**必须能成功（测试钉住）。
- `released ⇔ released_at` / `revoked ⇔ revoked_at` 是 DB CHECK，两句 UPDATE 都写时间戳且不覆盖既有值（`COALESCE`）。

**审计口径**：真搬了才写一行 `action='admin.fde_ports_block_moved'`、`target=` 该 FDE 名、
`details={fde_name, from_block_start, to_block_start, released_allocations, inserted_allocations, revoked_grants}`；
`changed:false`（幂等空操作）按上表③ **不写审计**；`400/409` 不写。

#### `POST /api/me/ports/batch-tickets` —— 一键放行整组（issue #247）

> **为什么要它**：预览票是 **host 级**的（一张票只绑一条 allocation / 一个 host，§2.8），而一个 FDE 拿到的是
> **一整段** `PREVIEW_PORT_COUNT`（默认 10）个 host ⇒ 前后端分离的应用（前端 22000 + 后端 22001）
> 要逐个点「打开预览」，真机实测「跳 host 要点 2 次」。本端点把「一次点击 = 签 N 张票」变成**一次请求**，
> 前端一次点击开 N 个标签页。**票的语义一个字没变**（仍然一次性、host 级、逐张落 `preview_grants`；
> 有效期是**默认 60 秒**、**可在管理台改**（`preview.ticket_ttl_seconds`，区间 `1..3600`，§4.21），
> 改完**下一张签出的票**才用新值——已发出的票不改寿命）。

请求体（可选字段）：

```json
{ "allocation_ids": ["7b0a1f2e-…", "8c1b2a3f-…"] }
```

- 不给 `allocation_ids`（或给 `null`）⇒ **本 FDE 全部活行**（`state <> 'released'`，含 P5 前的
  `scope='project'` 遗留行），按 `port ASC` —— 这就是「一键放行整组」。
- 给了 ⇒ 只签这些行，**响应顺序 = 请求顺序**（前端按序开标签页）；重复的 id 是 `400`（同一行签两张票只会浪费一张）。
- 上限 = **`PREVIEW_PORT_COUNT`**（`portal/src/previewpool.js`，与号池块大小同源 = 10，**不写死数字**）。
  隐含集合（不给 `allocation_ids`）同样受这个上限约束：活行超上限（历史遗留形态）⇒ `400`，请显式分批传 id。

响应 `201`（信封照既有列表端点 `{items:[...]}`，§1.3）：

```json
{
  "items": [
    {
      "id": "7b0a1f2e-9c3d-4e5f-8a6b-1c2d3e4f5a6b",
      "port": 22000,
      "url": "http://alice-p-22000.fde.erix.vip:8090/?preview_ticket=pt_…",
      "ticket": "pt_…",
      "expires_at": "2026-10-23T12:01:00.000Z"
    }
  ]
}
```

| 字段 | 说明 |
|---|---|
| `id` / `port` | 这条票对应的 allocation 与端口（前端按 `id` 把票对回列表行；顺序已与请求一致） |
| `url` | **已带 `?preview_ticket=` 的完整地址**（与单据端点 §2.8 同形同口径：scheme/端口按公开入口派生，前端不得自行拼接） |
| `ticket` | 一次性短效 token（只存 `sha256`，§2.8） |
| `expires_at` | ISO 时间戳；**整批共用一个**（同一个签发时刻 + 现读 `preview.ticket_ttl_seconds`，**DB > env > 默认**，契约见 §4.21）⇒ 前端不需要为每张票各算一次 TTL。单据端点给的是 `expires_in`（秒），本端点给绝对时刻，理由：一次开 N 个标签页时「各自剩多少秒」没有意义，**必须立刻开**才是判据 |

校验顺序即判据（①② 在任何 SQL 之前）：

| 序 | 条件 | HTTP / code |
|---|---|---|
| ① | `allocation_ids` 不是数组 / 空数组 / 含非 UUID 串 / 含重复 / 超过 `PREVIEW_PORT_COUNT` 项 | `400 validation_failed`，`details.field='allocation_ids'`（**零 SQL**、零签发） |
| ② | 任一 id **不属于本人 FDE** / 不存在 / 对应行已 `released` | `404 not_found`（三种情况回**同一句**：否则就是存在性探针；与单据端点 §2.8 同码） |
| ③ | 隐含集合的活行数 > `PREVIEW_PORT_COUNT` | `400 validation_failed`，`details.field='allocation_ids'` |
| ④ | 限流（按「用户 + IP」，`PREVIEW_TICKET_RATE_LIMIT_*`）已满 | `429 rate_limited`（`retryable=true` + `Retry-After`，与单据端点同码） |

- **零新错误码**：上表四个码全部是既有码（`validation_failed` / `not_found` / `rate_limited`），本端点不新增任何 `error.code`。
- **`retryable` 语义**：只有 `429 rate_limited` 是 `retryable=true`（等 `Retry-After` 后重试同一请求是安全的——本端点
  不落任何业务状态）。`400`（形状/上限）与 `404`（归属）重试同一请求必败，`retryable=false`，要先改请求。
- **限流按张计数**：一次请求签 N 张就吃掉 N 个配额（`check` 一次 + 逐张 `recordFailure`）⇒ 批量**不会**把
  `20/60s` 放大 10 倍；被限流的那次**一张都不签**。
- **原子性（对外「要么全成、要么报错」）**：不开大事务（每张票是一次独立 INSERT，读者逐张独立消费，
  包进一个事务不会更原子，只会白占连接）。实现是「**先全量预检 → 再逐张签发 → 失败补偿**」：
  预检（①②③）在任何签发之前完成 ⇒ 越界/超限这类可预期失败**零写入**；签发途中的意外（并发下 allocation 被释放、
  DB 抖动）会用一条 `UPDATE preview_grants SET state='revoked', revoked_at=COALESCE(revoked_at, now())` 把本批
  **已签的票全部收回**再抛错（既有 `500` 口径）⇒ 既**不返回半截 `items`**，库里也不留 TTL 内还能换预览 cookie 的残票。
- **审计：逐张各写一行**（`action='auth.preview_ticket_issued'`、`actor_id`=签发者、`target`=该行的预览 host、
  `details={grant_kind:'ticket', allocation_id, port, token_hash_prefix, expires_at}`）。口径照 §2.8 B3：
  **绝不入 ticket 明文、也绝不入带票的 `url`**（与 forward-auth 审计的 `pathOnly` 同一条纪律）；
  `400/404/429` **不写**审计。
  ⚠ 单据端点 `POST /api/ports/:id/preview-ticket` 目前**写零行审计**（实现现状，见 §2.8），本端点是**新增**这条审计，
  不改单据端点（`preview.js` 的 `issuePreviewTicket` 一字未动，签发口径仍只有一份）。
- **实现**：`portal/src/http.js#handleBatchPreviewTickets`（分派/校验/限流/审计）+ 复用
  `portal/src/preview.js#issuePreviewTicket`（**不复制签发逻辑**：幂等/哈希/过期/TTL 只有一份）；
  测试 `portal/test/preview-ports.test.js` 的 `#247①~⑧`。

#### 自动选块的冲突重算（补交付① 的已知边界，无新契约但影响本端点的用法）

`provisionFdePreviewPorts`：**未**显式指定 `blockStart` 时遇 `preview_port_block_taken` ⇒ 开**新事务**重算
（重取全局占用 → 取下一个整块空闲对齐块），**总尝试上限 3 次**（首试 + 重算 2 次，`PREVIEW_BLOCK_MAX_ATTEMPTS`）；
用尽后抛同一码，文案把兜底动作指给本节的改块端点。**显式指定 `blockStart` ⇒ 不重算**（管理员指定的段被占就是要人看一眼）。

> ⚠ **重试只覆盖「端口分配」这一小段**（不是整笔开户回滚重来）：开户顺序是「网络与容器已落地之后、LLM 联动之前」
> 调端口分配（`provisioner.js` 已核实）⇒ 冲突时**已建的网络/容器不回滚**，LLM binding 尚未执行。
> 已有的 `withFdeLock` 锁键是 `fde:${fdeName}`，**串行化不了不同 FDE 抢同一个空闲块**，
> 所以「迁移 0019 的全局部分唯一索引 + 新事务重算」才是正解，不要指望加锁（规格 §8.2）。

> **前端已接入（#246 交付② 单 B）**；#247 的批量端点也已接入：工作台左侧栏的预览端口面板有「打开全部预览 / Open all previews」，一次点击 = 签 + 开 N 个标签页（**不做二次确认**——票默认 60 秒过期，有效期可在管理台改 `1..3600`、下一次签票生效）；弹窗被拦时面板给出带票的可点链接列表兜底。批量签票**同样只在点击时发生**（挂载/折叠/刷新都不签）。

### 4.8 工具审批（Approvals）

> **同名要分清（#1244）**：本节的「审批」指**工具调用审批**面（U10/U11 协议，仍未交付——见 §0.1）。#1244 的**业务审批队列**是今天已存在的另两组端点：`GET /api/approvals/transitions`（§4.28）与 `GET /api/approvals/releases`（§4.29）；它们的裁决口是 `POST /api/applications/transitions/:transitionId/decide` 与 `POST /api/releases/:id/decide`，绝不是 `POST /api/approvals/:id`。

> ⚠ **实现状态（#242 端点全量自检，2026-10-11 实测）**：**用户面审批 API 未实现**。
> 存在的是 **internal 面**（`POST /api/internal/runs/:id/approvals` 创建、`GET /api/internal/approvals/:id` 轮询，见 §9）；
> `GET /api/approvals` 与 `POST /api/approvals/:id` 在 `http.js` 用户面分派里**无分支**，真机均返回 `404 not_found`，
> 且工作台 SPA（`portal/frontend/src`）零 `approv` 引用 ⇒ **当前根本不会产生「待审批项」**：引擎 `erix-agent 0.18.0`
> 全文无审批钩子（`grep -rni approval src/` → 0 命中），工具循环不会问宿主；runner 侧只有**接收侧**（`pendingApproval` + `APPROVAL_DECISION`），
> **无发送方**，`agentd.js:871` 的 `APPROVAL_REQUEST` 分支直接回 `denied` 并注明「P1 留空」（`agentd.js:14`）。
> 工具审批在 `docs/design/fde-platform.md` 路线表里曾列为 P2，**现已裁决不交付**（#249 closed；理由与「什么条件下重新考虑」见 `docs/design/principles.md` §3）。
> 本节的 Approval 对象与「迟到决定 `409 approval_expired`」**不再是对外承诺的活契约**，只作两个用途：
> ① **internal 面（§9 U10/U11）与 `approvals` 表保留**作协议留档，将来真要重做不必重新设计；② 解释为何用户面这两行返回 `404`。
> 若将来重开：缺的第一块仍是**上游引擎的「暂停等宿主裁决」钩子**，不是页面按钮；工具风险面见 `runner-integration.md` §17。

judge/工具拦截产生的待审批项（规格 §9.1 `approvals` / `tool_calls`）。

#### Approval 对象

```json
{
  "id": "ap_77",
  "run_id": "9d3b2f1e-...",
  "session_id": "s_3kd9",
  "tool_call": {
    "id": "tc_301",
    "round": 4,
    "name": "bash",
    "input_digest": "rm -rf node_modules && pnpm install",
    "judged": true
  },
  "status": "pending",
  "decided_by": null,
  "decided_at": null,
  "created_at": "2026-09-12T09:05:00.000Z"
}
```

| 字段 | 说明 |
|---|---|
| `tool_call.input_digest` | 工具入参的展示摘要（完整入参可能很大；详情经 `GET /api/runs/:id` 关联查询） |
| `status` | `pending` \| `approved` \| `denied` |

> `tool_call.id` / 审批请求里的 `tool_call_id` 是**外部 `call_id`**（事件流 `tool_use`/`tool_result` 的 `tool_call_id`，字符串），**不是** `tool_calls.id` 内部主键（后者为 uuid、不外露）。canonical 规则见 model.md §1.19。⚠️ 审批契约由 issue #10 定稿确认，若改判为 UUID 则以 #10 为准。

#### `GET /api/approvals?status=pending`

分页列表，只返回本人 run 的审批项。响应 `200 {items, next_cursor}`。

#### `POST /api/approvals/:id`

请求：`{ "decision": "approve", "note": "可选备注" }`（`decision`: `approve` \| `deny`）。
响应 `200`：更新后的 Approval；runner 轮询到决定后继续/终止该工具调用。
错误：`404 not_found`；`409 already_decided`（已 `approved`/`denied`）；`409 approval_expired`（审批已超时 `expired`，迟到决定被拒，§9.10）。

### 4.9 管理台 LLM 模型管理（`/api/admin/llm/*`，#296）
> ⚠️ **#1181 取代本节关于 `max_output_tokens` 的内容（2026-12-15）。** 管理台现在只剩**一个 `max_tokens` 字段**；`max_output_tokens` 作为独立管理字段退役，「按 1/4 重设」按钮移除。写侧只写 `litellm_params.max_tokens`（不再写 `model_info.max_output_tokens`），`≤ floor(context_window/4)` 的写侧校验仍作用于 `max_tokens`，但读侧不再算 `floor(context_window/4)`「生效值」回退（没显式 `max_tokens` ⇒ `null`）。runner 也不再钳到 1/4（见 §9.5 / `runner-integration.md`）。下面 `#309`/`#314`/`#316` 文字保留为历史理由，与上文冲突处一律以 #1181 为准。


整条线 **admin-only**（非 admin ⇒ `403 forbidden`，错误体见 §1.1）。本节只覆盖**模型**这条线，
重点是把「改名」拆成两个字段——其余（供应商增删、用户 LLM 配置、心跳、价目表）行为以代码与测试为准。

**一个模型有两个名字，不是一回事**（#296 的整件事就来自把它们当成同一个）：

| 模型对象字段 | 落在网关的哪里 | 语义 |
|---|---|---|
| `model_name`（**调用名**） | deployment **顶层** `model_name` | **操作面**：FDE 请求里实际发的那个名字。`fde_llm_bindings.main_model_id` / `main_model_name`（及 embedding/vision 同名列）与 per-FDE 虚拟 key 的白名单里存的**都是它** |
| `name`（**显示名**） | `model_info.display_name` | 只影响管理台列表与选择器展示；**缺省时等于调用名**（LiteLLM 的缺省行为，`toModel` 原样回读），改它不影响 FDE 发什么 |

`PATCH /api/admin/llm/models/:id` 请求体字段（全部可选，但至少给一个；`model_info.id` 由服务端按
路径参数回填，客户端塞了也不算）：

| 字段 | 类型 | 落点 / 校验 |
|---|---|---|
| `call_name` | string | **调用名** → 顶层 `model_name`（#296 新增）。必须是非空字符串，服务端 `trim` 后写入；trim 后为空 ⇒ `400 validation_failed` + `details.field='call_name'`；与**另一个**模型的调用名重名 ⇒ `409 model_name_conflict`（见 §1.2）。改它 = 改 FDE 手里正在用的名字 ⇒ 管理台**必须先点一次确认**（确认前零 PATCH，§2 末原则：确认框只准挂在按钮上）；成功后门户立刻对账（下一段） |
| `name` | string | 显示名 → `model_info.display_name`（**既有语义，一字未动**）。改它不触发任何数据面动作 |
| `model` | string | 上游模型 id → `litellm_params.model`（不可与别的调用名撞，见上） |
| `type` | `'text'\|'embedding'\|'rerank'\|'vision'` | 非法值 ⇒ `400 validation_failed`（`details.field='type'`） |
| `tool_calling` | boolean | 支持 function calling |
| `context_window` | number \| null | **写侧两条校验**（#318 下限 + #325 形态归一，下一段）：不带键 = 不改、`null` = 没配窗口、其它值必须**是正整数且 ≥ 65536**。落点是 `model_info.context_window`，并同步镜像 `model_info.metadata.context_window`（门户读侧两处都读，必须同源） |
| `max_tokens` | number \| null | **唯一输出上限字段（#1181）** → `litellm_params.max_tokens`；只接受正整数或 `null`（`null` = 请求形状里不带该键；真 LiteLLM v1.103.2 不会真的清掉它，#314）。硬上限 `≤ floor(context_window/4)` ⇒ 超限 `400 validation_failed`（`details.field='max_tokens'`）；不设硬下限；`context_window` 不可得时跳过 1/4 校验（管理台会提醒）。create 请求体里嵌套的 `litellm_params.max_tokens` 同样受这套规则校验。 |
| ~~`max_output_tokens`~~ | — | **#1181 已作为管理字段退役**：门户不再读/写它；心跳下行键 `max_output_tokens` 改由 `litellm_params.max_tokens` 供给。下面保留历史理由。 |
| `input_cost_per_token` / `output_cost_per_token` | number \| null | 显式定价（[`../design/fde-platform.md`](../design/fde-platform.md) §11.5）；管理台按 **USD/1M** 输入输出、原值回读 |
| `cache_read_input_token_cost` / `cache_creation_input_token_cost` | number \| null | **显式 cache 单价（#1174）**，三态口径与上一行完全相同：不带键 = 不改、显式 `null` = 清空、有限非负数 = **只写进 `litellm_params`**（绝不写 `model_info`）。管理台同样按 **USD/1M** 输入，`0` 是合法单价（没有 cache write 加价的模型就填 0）。缺 cache 单价**不是中性的**：custom pricing 生效时 LiteLLM v1.103.2 会把 cache read/creation token 按 **input 全价**计费 ⇒ 四价不全的模型读回是 `available=false`，不可绑定（[`../design/fde-platform.md`](../design/fde-platform.md) §11.5）

**`context_window` 的写侧校验：硬下限 65536（#318）+ 形态归一（#325）**

两条都在 `portal/src/llm.js` 的 `validateContextWindow()` 一处完成，**零新错误码**（§8.20：一律 `validation_failed`，细分靠 `details.reason`）：

| 校验 | 拒法 | `details` |
|---|---|---|
| **形态**：必须是正整数（唯一判据 `positiveIntOrNull()`，#316） | `400 validation_failed` | `{field:'context_window', reason:'not_positive_integer', min:65536, value:<原值>}` |
| **下限**：`CONTEXT_WINDOW_MIN = 65_536` | `400 validation_failed` | `{field:'context_window', reason:'too_small', min:65536, value:<原值>}` |

- **校验次序（写死了，不得互换）**：`context_window` 的**形态** → `context_window` 的**下限** → 「`max_tokens ≤ floor(窗口/4)`」。
  为什么：否则「窗口 1000 + 上限 500」会先报「上限 250、传入 500」，管理员去改预算，而真正的病因（窗口配错了）被藏起来。
  PATCH 里这两条还排在**任何网关请求之前**（连读目录那一次都不发）⇒ 窗口配错时**网关零请求、零部分写入**（与 `model_name_conflict` 同一个形状）。
- **两种 `reason` 的文案都是写给管理员看的**（带算式与出路）：`too_small` → 「上下文窗口不能低于 65536（传入 …）。低于此值平台算不出正的压缩预算（`窗口 − 输出上限 − max(2000, 10%×窗口)`），压缩会静默关闭」；
  `not_positive_integer` → 「上下文窗口必须是正整数（传入 …）」。前端**不翻译也不自己判**，`error.message` 原样透出（[`../design/fde-platform.md`](../design/fde-platform.md) §11.5）。
- **不带键 / `null` 不设下限**（#318 正文第 3 条）：「没配窗口」是另一条既有口径（配预算时报 `max_output_tokens / context_window_missing`）；
  而**新建表单留空发的是显式 `null`**（下面「新建与编辑不对称」那一条）⇒ 拒 `null` 会把「建一个没配窗口的模型」（典型：embedding 位）在门户里堵死。
- **下限只管本次提交的值**：存量/带外配出来的小窗口（例：`context_window: 8000`）仍可以只改预算、只改名字，门户不会因为新下限而拒。
- ⚠ **落库的是归一后的 `number`，不是调用方原字符串**（#325）：网关 `model_info.context_window`、镜像的 `metadata.context_window`、以及 `litellm_params.max_tokens` 写的都是 `positiveIntOrNull()` 的结果。此前写侧**原样透传**
  （带外 `PATCH {"model_info":{"context_window":"262144"}}` 真网关就存成字符串 `'262144'`，2026-10-20 dev 实测）
  ⇒ 数字串会永久留在目录里。⚠ **读侧（列表 DTO / 心跳下行）仍然原样回读存量值**：写侧归一只保证**今后经门户写入的**永远干净，
  带外写进来的旧形态靠 #316 的读侧归一兜（runner 不受影响），不靠这里。
- **定性：产品约束，不是引擎安全必需**（与 1/4 上限同一条定性）；实测依据与「为什么是 64k 而不是 32k」见
  [`../design/fde-platform.md`](../design/fde-platform.md) §11.5。runner 那道上游闸（#309 切片 2b）**不动**：它兜的是带外配置。

**`max_output_tokens`：单次响应的输出预算上限（#309 切片 1 + 切片 1.5）**

背景（**主 agent 已在 pin 的 erix-agent 0.20.0 上实跑复现**，不是推论）：引擎侧算预算的公式是
`budgetTokens = contextWindow − maxOutputTokens − max(2000, ⌈10%·contextWindow⌉)`
（`src/compact/budget.js:23-25`，调用点 `src/loop/orchestrator.js:1141-1148`，**那段没有 try/catch**）。
所以这个数不是「填多少算多少」的旋钮：**一旦算出 `budgetTokens ≤ 0`，`runToolLoop` 在第 1 轮之前就抱
`KitError code=invalid_budget`（`retryable=false`，实测文案 `Computed context budget must be positive
(got -71)`）⇒ 每个 run 启动即死**，而错误现场只指向引擎，不指向门户里那个输入框
⇒ **门户必须写之前拦**。（另一件容易搞错的事：填了个「合法但荒谬」的绝对值（例：`ctx=262144` 填
`200000`）不会报错，但预算只剩 35929 ⇒ 几乎每轮都在压缩 —— 1/4 上限拦的就是这一类。）

- **写侧绑死双写**：`model_info.max_output_tokens`（权威位，门户列表与心跳下行读它）与
  `litellm_params.max_tokens`（**调用方没发 `max_tokens` 时由 LiteLLM 注入给上游的那个值** ——
  #309 事故里那个 131072 就是这么来的）**同值**；传 `null` 门户**按「两处一起清」的形状发请求**。
  ⚠ **但在真网关上当前清不掉**（#317 改对的原口径是「传 `null` 两处一起清」）：真 LiteLLM v1.103.2 对
  JSON `null` 是**忽略**语义（手工与门户两条路各实测一次：返 200 但值一字未动，issue **#314**）。
  单测（`portal/test/llm.test.js`）钉的是**发给网关的请求形状**（fake 会清），不是网关行为。
  ⇒ 管理台上这是一个「只能设值、不能清空」的字段；又因为编辑表单**留空 = 省略该字段**（下条，#314），
  管理员不会看到「清空失败」的报错，只会看到「那个数清不掉」。
  为什么必须双写——与上面 `call_name`/`name`「各写各的」**结论相反**：本字段是**数据面参数**
  而不是展示元数据，只写 `model_info` 就是「门户显示 2000、数据面仍是默认值」的第二套真相源
  （#296 拆的正是这类坑）；只写 `litellm_params` 则门户与心跳没有权威可读。
- **读侧 = 生效值的四级回退链**（`toModel`，`GET /api/admin/llm/models` 与 providers 内嵌的 models，
  以及心跳下行的 `models.main`——**同一个 `toModel()` 产物，不存在第二处算法**）：

  ```
  生效值 = model_info.max_output_tokens          -- 上游 LiteLLM 配了什么就是什么（权威位）
         ?? litellm_params.max_tokens            -- 同上（今天真正被网关注进请求体的那个）
         ?? floor(正整数 context_window / 4)        -- 都没配 ⇒ 按窗口的 1/4 假定（切片 1.5 新增；#316 把
         ?? null                                  --   「正数」收紧成「正整数」：真小数窗口也算不出来）
  ```

  - 第 2 级的回退是**刻意的**：存量模型只有后者，不回退就会把已经配好的显示成「没配」。
  - 第 3 级（**切片 1.5 的回退值**）：`context_window` 的取值口径与门户显示那一行**完全同源**
    （`model_info.context_window ?? metadata.context_window`），且必须是**正整数**才算（#316）：
    - **数字串**（`"128000"`）与**整值浮点**（`262144.0` / `"262144.0"` / `"1e3"`）⇒ **归一成正整数**后参与计算；
    - **真小数**（`262144.5`）/ `0` / 负数 / 非数字串 / `NaN` / `Infinity` ⇒ 一律「窗口不可得」⇒ 直接走
      第 4 级的 `null`，**绝不 floor（那是在替管理员编一个他没填的数）、绝不下发 0 或 NaN**。
    这条判据与 runner 是**同一条**（`runner/lib/llm-models.js` 的 `positiveIntOrNull()`，镜像测试在对面）：
    旧口径只要求「正数」，于是 `262144.5` 能在门户算出一个回退值而 runner 不认它 ⇒
    **门户显示着窗口、压缩静默关**（#316 的病症）。今天「窗口可得」与「runner 能算出预算」是同一件事。
  - **缺元数据不再等于关压缩**（本切片真正要买的性质）：引擎要 `contextWindowTokens` **和**
    `maxOutputTokens` 同时存在才推得出 `budgetTokens`（压缩总开关），而「从没在门户手填过这个数」
    才是存量模型的常态 ⇒ 门户总会算出一个生效值并下发，**引擎的压缩开关因此默认是开的**。
    ⚠ **压缩仍关着的情形是三种**（#317：原文写的「唯一还关着的情形是连 `context_window` 都没配」不对）：
    ① 连 `context_window` 都没配；② 窗口形态 runner 不认（真小数 / `≤0` / 非数字 ⇒ 门户与 runner 同一条
    `positiveIntOrNull()` 判不可得 ⇒ 回退也算不出、心跳也不带这两个键，见上面第 3 级与
    `runner/lib/llm-models.js`）；③ 窗口**小到** 1/4 兜底仍算不出正预算（`ctx ≤ 2666`：钳完仍是非正 ⇒
    runner 注入的上游闸 `computeBudget` 抛 ⇒ 整对不传）。
    ① ② 由上游的一次性 `model_metadata_missing` 诊断事件告警；③ 由 runner 的 `model metadata unusable`
    warn 点名（文案会同时说「下行未带」与「形态非法」两种成因，#316）。
  - **只有一列数字**：决策者明确否决了「区分配置值 vs 假定值」的字段拆分（原话：这有什么关系呢，
    不管怎么来的，有个数字就行）⇒ **没有** `effective_max_output_tokens` / `max_output_tokens_source`
    这类字段，DTO 里就是 `max_output_tokens` 一个键。
  - legacy `max_tokens` 字段与其语义**一字未改**（兼容面：只被读，不会被回退写）；
    同一次请求两者都传时以绑定字段为准。
- **硬上限（决策者定稿，服务端是唯一判据）**：`max_output_tokens ≤ floor(context_window / 4)`。
  有效窗口：本次提交的新值优先（同一条 PATCH 里两者都改时不能拿旧窗口判新预算），否则退到
  该模型现存的 `model_info.context_window`。两种拒绝都是 `400 validation_failed`（**零新错误码**，§8.20）：
  - 没窗口 ⇒ `details = {field: 'max_output_tokens', reason: 'context_window_missing'}`（不放行「只改一半」）；
  - 超限 ⇒ `details = {field: 'max_output_tokens', max_allowed, context_window}`，`message` 点名「上限 = context_window 的 1/4」与两个数字。
  1/4 **比引擎临界更严**（理由：1/4 是管理员能心算的数，不要求他们先翻一遍预算公式）；引擎侧那条
  作为绝对兜底保留 ⇒ **双保险，谁都不许拆**。不传该字段时行为与改前逐字节一致（两个键都不出现）。
  ⚠ **1/4 既是手填上限也是回退值**（切片 1.5）：两个数是同一个 `floor(context_window / 4)`
  ⇒ 平台自己永远不会造出一个被自己校验拒掉的值（回退算出来的数再提交回去也合法）。
  两处若要改数**必须一起改**（同一个 `Math.floor`、同一条窗口判据）。
- **POST 新建**（`POST /api/admin/llm/providers/:id/models`）接受同一字段，1/4 用**本次提交的** `context_window` 判；
  不传/传 `null` 时两个键都不写进网关 body。
- **前端不做本地数字校验**（否则就是第二套会过期的规则）：表单只加提示「上限 = 上下文窗口的 1/4」，
  超限一律由服务端拒且 `error.message` 原样透传（`stores/admin.ts` 的 `errText` 口径）。
  #314 加的那个「按当前窗口 1/4 重设」按钮也不破这条规矩：它只是 `floor(窗口/4)` 把值**填进输入框**
  （替人按一下计算器），不拦截、不提交、不判上下限，填出来的数照样过服务端。
- ⚠ **新建与编辑两个表单的「留空」不是同一个意思**（#317 补；这是看懂上面「清不掉」的前提）：
  **新建**时留空发的是**显式 `null`**（`portal/frontend/src/views/AdminView.vue` 的
  `max_output_tokens: modelForm.max_output_tokens ? Number(...) : null`），而**编辑**（PATCH）留空发的是
  **省略该字段**（`...(modelEditForm.max_output_tokens ? { max_output_tokens: ... } : {})`，
  即 PATCH 的「不动」语义，表单根本没提供「清空」按钮）。后果：真网关上 `null` 是忽略语义（#314）
  ⇒ **管理员永远看不到「清空失败」这个报错**（编辑表单不发 `null`），他只会看见「那个数清不掉」；
  而新建时留空确实不写该键，所以「新建一个没配预算的模型」是成立的（读侧退到 `floor(ctx/4)`）。
  **#314 的处置**（本版已做）：不动网关、不要求上游把 `max_tokens` 加进 `CLEARABLE_LITELLM_PARAMS`，而是
  ① 编辑弹窗里给一个**「按当前窗口 1/4 重设」**（把值填成 `floor(窗口/4)`，与门户读侧回退同一个算法；
  **只填值、不自动提交**，用户可继续编辑后自己点保存）；② 把「**留空 = 不修改**」写进该字段说明（两个表单的
  不对称同屏说清：新建 = 不写该字段，编辑 = 省略该字段）；③ 表单里不再出现「清空」字样（做不到的事不给错觉）。
  服务端零改动（重设只是前端的填值动作）。

**别名对照表：同一个东西在六层里有六个名字（#309 切片 1.5；runner 那一行是 #317 补的）**

这个概念穿过 LiteLLM 、门户、erix-agent 三个命名空间，**名字不一致但指的是同一件事**——历史上
#296（两个名字）与 #309（一个数被当两个）都是这类坑。对照表如下，**本项目自己的一侧（门户 DTO /
表单 / 心跳下行）一律叫 `max_output_tokens`**，不许出现第二个拼写（`maxOut`、`outputLimit`、
`outputBudget` 都算发散）：

| 层 | 名字 | 谁定义 |
|---|---|---|
| LiteLLM 权威位 | `model_info.max_output_tokens` | LiteLLM |
| LiteLLM 请求参数 | `litellm_params.max_tokens` | LiteLLM |
| 门户 DTO / 表单 / 心跳下行 | `max_output_tokens` | 本项目 |
| **runner 心跳解析与钳制（#317 补的一行）** | 心跳 snake_case 两键 `context_window` / `max_output_tokens` → **正整数归一**（`positiveIntOrNull`，#316）→ `floor(ctx/4)` 钳制（`resolveModelMetadata`）→ 上游闸抛则**整对不传** | 本项目 |
| erix-agent 算压缩预算用 | `runToolLoop({modelMetadata:{contextWindowTokens, maxOutputTokens}})` | 上游 |
| erix-agent 发给模型用 | `runToolLoop({maxTokens})` → 请求体 `max_tokens` | 上游 |

**`modelMetadata.maxOutputTokens`（算预算）与 `maxTokens`（真的发给模型）是上游的两个不同参数，
别当同一个**：前者只参与 `budgetTokens` 计算（缺它就等于压缩关了），后者真的进请求体。
本项目 **#309 切片 2** 会把门户算出的**同一个数**同时喂给这两处（心跳只下行一份，runner 接线时
一分二）——本节写的是「门户侧只有一列数字」，不是「上游只有一个参数」。

名字之外的两个容易漏的点：① 门户的**心跳下行**用 `max_output_tokens`（与 DTO 同名同值，
§9.5）；② 写侧的 `litellm_params.max_tokens` 自切片 2 起退化为「非平台调用方（FDE 自己 curl、
网关 UI 试跑）」的兜底——**保留它的理由是这个，不是「引擎读它」**。

**带 `call_name` 且调用名真的变了 ⇒ 网关改名成功后门户立刻做一次对账**（#296，判据与 §8.25 心跳完全同一条）：


```
SELECT fde_id FROM fde_llm_bindings
 WHERE main_model_id = $1 OR embedding_model_id = $1 OR vision_model_id = $1   -- $1 = model_info.id
   → 逐个绑定走 getFdeLlmHeartbeatModels（**复用**心跳那条，不另写第二份并集逻辑）
     → per-FDE 虚拟 key 白名单写成**新旧名并集**（先扩名字空间）
     → 再回写 *_model_name = 新调用名（*_model_id 不变 ⇒ LiteLLM 不重建、在途不断）
```

- N 个受影响 FDE 合计**只打一次** `GET /model/info`：改名前那份 60s TTL 映射必须绕开（拿旧映射会判成
  「没漂移」⇒ 空对账，管理员改了名 FDE 仍 403）。
- **只传 `ctx.llmGateway` 单例**：那份 TTL 缓存挂在 LlmClient 实例上、按 client 身份分槽，
  路由里另 `new LlmClient(...)` 等于换一份缓存（§8.25 缓存身份陷阱，单测用注入 gateway 盯不住）。
- 真机实测（dev 网关 v1.103.2）：改名时 LiteLLM 自己把 key 的 `models` 重写成「只有新名」
  ⇒ **这个并集是必须的那一手**，不是可选优化。
- 对账失败/网关不可达 ⇒ 只 `warn`（`[llm] model rename reconcile ...`）：**不改回 `model_name`**。
  改名已在网关落定，把 PATCH 拖成 500 只会诱导管理员重试第二次改名；不自动回滚的理由同 §8.25。
- 「门户内改名不是漂移源」这句话从此要打个补丁：**改名会把引用它的 FDE 变成漂移**（`*_model_name`
  暂时指向旧名），立即对账就是为了让这个窗口尽量短——就地注释见代码。

#### 4.9-1 供应商写面、模型目录与封禁/启停（`/api/admin/llm/providers*`、`/api/admin/llm/models*`）

> **编号说明**（免得被读成「上面应该有 4.9-2…4.9-5」）：`§4.9` 此前**没有任何 `4.9-N` 子号**（现验 `git show origin/main:docs/api/portal.md | grep -c '4\.9-[0-9]'` ⇒ **0**），本号是本批新登记的**第一个**子号，从 1 起。（#777 A2 补登记）

本节**只写本站侧的契约 + 转发了上游哪个动作**。三条口径先说死（不然本节就会被读成「LiteLLM 的字段就是本站契约」）：

- **模型目录的唯一真相源是 LiteLLM 的库**，本站**不落库**：`GET /api/admin/llm/models` 就是上游 `GET /model/info` 的
  投影（`llm-gateway.js:155` → `llm.listModels` `llm.js:391-394`）。供应商（credential）同理，上游是 `GET/POST /credentials`
  与 `PATCH|DELETE /credentials/{name}`（`llm-gateway.js:141`、`:161-164`）——**一个供应商 = 一条 credential**（1:1）。
- **启停语义只有一个：模型的 `block` / `unblock`**。credential **没有**启停：`PATCH` body 里带 `enabled` 会被**当场拒**
  （`llm.js:515-520`，文案「LiteLLM credential 不支持启停；请删除 credential 或管理其模型」，`details.field='enabled'`）。
  读侧的 `enabled` 也不是本站的列，而是从上游封禁位**推出来的**：`enabled = !(model_info.blocked === true)`（`llm.js:167-169`、`:356`）。
- **改 FDE 可用模型范（白名单）不走本节**：那是 per-FDE 虚拟 key 的白名单，口径是「`/key/update` 扩名单，
  **不重铸 key**」（§4.9 末段的 #289/#296 对账链）。本节的写面只动 credential / deployment，**不碰 key**。

| 方法 + 路径 | 本站侧请求 | 本站侧成功响应 | 转发的上游动作 |
|---|---|---|---|
| `POST /api/admin/llm/providers` | `{ credential_name \| name（必填）, base_url?, api_key?, credential_info?, credential_values? }`（走 §1.5 的 `requireJson`）| **`201`** `{ provider }` | `POST /credentials`（body：`credential_name` / `credential_info` / `credential_values`）|
| `PATCH /api/admin/llm/providers/:id` | `{ base_url?, api_key?, credential_info?, credential_values? }`（顶层 `base_url` / `api_key` 是本站**简写**，分别落到 `credential_values.api_base` / `credential_values.api_key`，#1179；⚠ 给了 `credential_values` 就**必须是对象**——`null`/数组/标量 ⇒ `400 validation_failed`，`details.field='credential_values'`）；⚠ **`enabled` 任何值 ⇒ `400`**；其余键被忽略 | `200` `{ provider }` | `GET /credentials`（仅「给了简写 `base_url`/`api_key` 但**没给** `credential_values`」时先取现状）+ `PATCH /credentials/{name}`（body 恒带 `credential_name`） |
| `DELETE /api/admin/llm/providers/:id` | 无 body | **`204` 无响应体** | `DELETE /credentials/{name}` |
| `GET /api/admin/llm/models` | **无参数**（给了也不读）、**无服务端分页**（管理台客户端分页） | `200 { items: [模型对象] }` | `GET /model/info` |
| `POST /api/admin/llm/models/:id/block` | **不读 body** | `200 { model_id, enabled: false }` | `POST /model/block`（body `{model_id}`）|
| `POST /api/admin/llm/models/:id/unblock` | **不读 body** | `200 { model_id, enabled: true }` | `POST /model/unblock`（body `{model_id}`）|
| `GET /api/admin/llm/providers/:id/upstream-models` | **无参数**（给了也不读） | `200 { items: [{ id, owned_by }] }`（id 去重 + 升序；上游给非字符串时 `owned_by` 为 `null`） | 本站自己的 `GET {api_base}/models`（OpenAI 兼容），用该 credential 的原始 `api_base` + `api_key` **直连**——**不是** LiteLLM 管理面 |

**`GET /api/admin/llm/providers/:id/upstream-models`——只读列出该供应商自己的上游（`llm.js#listUpstreamModels`）**：这**不是**一次 LiteLLM 管理面调用。服务端读该 credential 的**原始** `api_base` / `api_key`（来自 `credential_values`，脱敏之前），去掉 `api_base` 的尾部斜杠，发出 `GET {api_base}/models`（`Authorization: Bearer <api_key>` + `Accept: application/json`，带 `AbortController` 超时）。只支持 **OpenAI 兼容**的 `/models` 形状：`2xx` 且 `data` 是数组时投影为 `{items:[{id, owned_by}]}`（只有非空字符串 id 被保留；去重、升序；`owned_by` 是非字符串时变 `null`）。**非 OpenAI 兼容的上游（`2xx` 但没有 `data` 数组、响应体非 JSON、或 `data` 非空却一个可用 id 都没取到）报 `502`**——没有逐厂商适配器（`data` 非空但零可用 id 是不兼容形状，**不是**空目录；真正的空 `data: []` 仍是 `200 {items:[]}`）。失败文案是**固定双语**（上游回什么语言都不决定管理员读到什么）；脱敏后的上游细节只进 `details.upstream`。**`api_key` 永不出现在任何 message / `details` / 日志里**——`safeMessage` 的 secrets 里带着 `api_key`。缺 credential ⇒ `404 not_found`；credential 没 `base_url` / 没 `api_key` ⇒ `400 validation_failed`（`details.field` 是 `base_url` 或 `api_key`）；超时 ⇒ `504`。**只读：不写审计行。**

**路径参数的身份（容易误读）**：`:id` 在供应商两条上是 **credential 名**（不是 UUID），在模型三条上是上游的
`model_info.id`（`llm.js:171-173`）。两者都只过 `decodeURIComponent`（`http.js:2027`、`:2059`、`:2084`），
**不校形状**；查不到时本站**不兜**（只有「给了简写 `base_url` / `api_key` 但没给 `credential_values`」那一支会先查一次现状并给 `404`，`llm.js:545-554`），
其余全部原样交给上游，由上游的错误经 `LlmGatewayError` 映射成 `llm_gateway_error` 且**状态码原样透传**
（`http.js:1092-1094`，所以上游回 401/403/404/5xx 就是那个数，不是恒 5xx）。

**`provider` 对象的键（逐字，`toProvider`，`llm.js:366-379`）七键**：`id`（= credential 名）、`name`
（`credential_info.display_name ?? credential_info.name ?? 名`）、`base_url`（`credential_values.api_base ??
.base_url ?? ''`）、`api_format`、`credential_info`、`credential_values`、`models`。⚠ 三件事：

1. **`api_format` 是本站写死的字面量 `'openai'`**（`llm.js:374`），**不是从上游读的**——它只是 DTO 形状的一部分，
   不得当成「本站支持多种 API 格式」的契约（历史上它是本地表 `llm_providers.api_format` 的残留形状，该表已退役，见
   [`../data/model.md`](../data/model.md) 的退役标注）。
2. **写面的 `models` 恒为 `[]`**（`toProviderMutationResult` 传的就是空数组，`llm.js:381-389`）：POST/PATCH 的响应**不**
   顺带返回模型列表，前端改完必须重拉一次 GET。只有 `GET /api/admin/llm/providers` 会给真列表（§0.1 已登记那条）。
3. **`credential_info` / `credential_values` 是上游对象的脱敏透传**：只对键名形如 `api_key`/`master_key` 的字符串做
   `maskKey`（`sk-...<后 4 位>`，短于 8 字符 ⇒ `***`；`llm.js:75-78`、`:127-134`），**其余键原样回显**。⇒ 上游改了这两个
   字典里的键名，响应也会跟着变；前端**不得依赖其内部键集**（除本站明确读的 `api_base` / `api_key`）。
   响应**永不回显密钥明文**。

**`POST` 的字段归一（`createProvider`，`llm.js:490-511`）**：名字取 `credential_name ?? name`，trim 后为空 ⇒
`400 validation_failed` + `details.field='name'`（**`details.field` 是 `name`，不是 `credential_name`**）。没给 `credential_info` 时本站**代填**
`{ credential_name: <trim 后的名>, description: <input.description ?? 名> }`；`base_url` / `api_key` **不是独立列**，而是分别写进
`credential_values.api_base` / `credential_values.api_key`（只在这两个键 `!== undefined` 时写，所以传 `null` 会真的把 `null` 发给上游）。

**`PATCH` 的两步语义与三个陷阱（`updateProvider`，`llm.js:513-565`）**：发往上游的 body **必须带 `credential_name`**（取路径参数那个值，`llm.js:556`）——它是
LiteLLM v1.103.2 `UpdateCredentialItem`（`litellm/models/credentials.py:34-38`）的**必填**字段，缺它当场 `422`
（`{"type":"missing","loc":["body","credential_name"],"msg":"Field required"}`，dev 网关实测），补上之后不存在的 credential 才回到正常的 `404`。
顶层 `base_url` / `api_key` 是**本站简写**，分别落到 `credential_values.api_base` / `credential_values.api_key`（与 `createProvider` 同口径）；同时给了
`credential_values` 时按字段逐个覆盖、**同键简写胜**（`api_key` 覆盖 `credential_values.api_key`）。预检口径不变：只给简写（没给 `credential_values`）时
本站先 `GET /credentials` 找同名 credential（**找不到 ⇒ `404 not_found`**，`llm.js:549`），再只发真被给了的那几格（`llm.js:545-554`）；给了
`credential_values` 则**不预查**（不存在的 credential 会拿到上游的错，不是本站的 404，`llm.js:539-544`）。⚠ 陷阱二：发往上游的 body 里
`credential_info` **永远存**（没给就是 `{}`，`llm.js:555-559`）——那是**本站的形状**，不是 LiteLLM 要求空字典。⚠ 陷阱三：`credential_values`
**只要出现就必须是对象**——`null`、数组、标量都当场 `400 validation_failed` + `details.field='credential_values'`，且发生在**任何网关请求之前**
（含那次预检，`llm.js:525-531`）；**不静默忽略**（旧写法把 `credential_values: null` 当成「没给」，调用方拿到 `200` 而上游凭据根本没动）。

**`DELETE` 的连带面与幂等**：本站**不预查**「还有没有模型挂在它下面」，也不查 `fde_llm_bindings` 引用；上游删 credential
会连带改变模型目录（`llm.js:569-570` 的注释与缓存失效就是为此）。重复删第二次**不是本站幂等**：本站不兜「已删」，
第 N 次的结果完全等上游回答（因此「删不存在的 ⇒ `204`」这说法**本站侧不成立**，不得写进前端）。

**模型对象的键（逐字，`toModel`，`llm.js:330-364`）二十二键**：`id`、`provider_id`、`model_id`、`model_name`、`name`、`type`、
`tool_calling`、`context_window`、`max_tokens`、`max_output_tokens`、`enabled`、`available`、`input_cost_per_token`、`output_cost_per_token`、
`cache_read_input_token_cost`、`cache_creation_input_token_cost`、`pricing_configured`、`cache_pricing_configured`、`pricing_source`、`pricing_sources`、
`litellm_params`、`model_info`。本节**只订形状来源**，不重写语义：两个名字（`model_name` 调用名
vs `name` 显示名）见上方 #296 那一段，`context_window` / `max_output_tokens` 的写侧校验见上面两节，定价口径（含 cache 单价与可用性闸）见 [`../design/fde-platform.md`](../design/fde-platform.md) §11.5。

**定价字段与可用性闸（#1174）**。四个单价都是**每 token 的生效值**（什么都推不出时为 `null`）；`0` 是真实配置值。
`pricing_sources` 是四键对象（`input_cost_per_token` / `output_cost_per_token` / `cache_read_input_token_cost` / `cache_creation_input_token_cost`），
逐字段说明那个生效值**究竟从哪来**：

| 取值 | 含义 |
|---|---|
| `override` | 显式写在 `litellm_params`（或被服务端的 `model_info.pricing_overrides` 列出来） |
| `cost_map` | 没有 custom pricing 生效，且 LiteLLM 内置价目表里有这一项（`model_info` 里的那个值） |
| `fallback_input` | **LiteLLM 实际按 input 生效价计费**：custom pricing 已生效（任一显式价）而该 cache 字段从没设过，或价目表命中的那一行没有 cache 值。界面显示的就是真会被收的数，但没人配过它 |
| `none` | 连 input 也不可得 |

- `pricing_configured` 保持 #164 的语义（input **且** output 都可得）；`pricing_source` 保持粗三态（`override` / `cost_map` / `none`）。
- `cache_pricing_configured` 仅当**两个** cache 价都是 `override` 或 `cost_map` 才为 `true` —— `fallback_input` **不算**，因为「按 input 全价计费」是静默算错钱，不是已配置。
- ⚠ **custom pricing 一生效，该 deployment 的所有字段都不再查内置价目表**（网关实测：只设 `litellm_params.input_cost_per_token` 的 deployment，`model_info.output_cost_per_token` 仍显示价目表值，而真请求的 `cost_breakdown` 把 output 计成 `0`）。所以没显式设过的 input/output 读回是 `source='none'`、值 `null` —— **不是** `cost_map` 命中；`model_info` 里那个数只是展示残留，不是实际计费值。
- ⚠ **开启 custom pricing 的判据不是门户管的那四个价**。LiteLLM 的 `use_custom_pricing_for_model` 看的是 `CustomPricingLiteLLMParams` **整组字段**（`input_cost_per_second`、`output_cost_per_second`、`input_cost_per_audio_token`、`tiered_pricing` …），所以按秒/按音频 token 计价的模型同样已进入 custom pricing，其价目表费率一并失效。网关把显式覆盖的字段汇总在 `model_info.pricing_overrides`（实测：只设 input 的探针回 `['input_cost_per_token']`，纯价目表命中的模型回 `[]`）⇒ 门户把 **非空**的 `pricing_overrides` 当作 custom pricing 生效，`pricing_source` 因此报 `override`。
- `available = !model_info.blocked && pricing_configured && cache_pricing_configured` —— **四价齐全才可用**。定价不全的模型仍可创建、保存（草稿态；cache-only 也算这一类），但 `validateSlotModel()` 对每个槽位都拒：`400 validation_failed` + `details.field=<槽位>`（`llm.js:1959-1962`，管理员开户与 FDE 自助改配两条入口都经过它），管理台把它从槽位下拉里去掉并打徽标；而**存量**绑定照旧可跑，只告警（下次保存配置/改绑才会被拒）。
- ⚠ **前端依赖的回填口径**：编辑弹窗里某字段**只有在它自己的 `pricing_sources[field]` 是 `override` 时**才回填 —— 回填 `cost_map` 或 `fallback_input` 的值等于把当日价目表冻结成显式覆盖值。
⚠ **`model_id` 是 `id` 的重复别名**（同一个 `modelId(model)` 产物），不是另一个字段；`litellm_params` / `model_info` 同样是
**上游字典的脱敏透传**（前端不得当本站契约读，除本站明确用的 `model_info.blocked` / `context_window` / `max_output_tokens` 等）。
⚠ **`type` 是推导值**（`modelType`，`llm.js:148-158`）：先看上游 `model_info.type` / `model_type` / `metadata.type` / `metadata.model_type`
是否在**七值名单** `text` / `embedding` / `vision` / `rerank` / `audio-tts` / `audio-stt` / `image-gen`（`llm.js:11`）里，否则按
`mode` 推（`embedding` / `image_generation` / `rerank`），**都不中 ⇒ `text`**。⚠ **读侧七值 ≠ 写侧四值**：本节上面的
`PATCH` 表只接受 `text` / `embedding` / `rerank` / `vision`，`audio-tts` / `audio-stt` / `image-gen` **写不进去**（只能从上游读出来）。

**封禁两条的响应不是事实、是推导**：`{ model_id, enabled }` 里 `model_id` 是**路径参数原样回显**，`enabled` 是按动作算的常量
（`block` ⇒ `false`、`unblock` ⇒ `true`，`http.js:2087`）——**本站不读回目录、也不写库、不写审计**。要确认封禁真的生效，
只能再拉一次 `GET /api/admin/llm/models` 看 `enabled`（或 `model_info.blocked`）。

### 4.10 管理台 FDE 周期额度与用量（`/api/admin/fdes/:fde/llm/budget` · `/usage`，#719）

额度口径：**单位 USD / 周期**，周期由 LiteLLM 虚拟 key 的 `budget_duration` 决定。白名单**只允许**
`'1d'` 与 `'1mo'`（默认 `'1mo'`）；`budget_usd` 落 `max_budget`、`budget_period` 原样透传为 `budget_duration`
（**portal 绝不自己推导/换算周期**）。DB 真相位 = `fde_llm_bindings.budget_usd` + `budget_period`
（迁移 0047，两列同 NULL / 同非 NULL，`NULL`=不限额）。portal **绝不自算 token**，
本周期与历史用量全读 LiteLLM 自己的端点。三个端点均**需 admin**（`requireAdmin`，非 admin ⇒ 403 `forbidden`）；
`:fde` 路径参数走与其余 admin 端点同一套 `validateFdeName`（非法语法 ⇒ 400 `validation_failed`，`details.field='fde_name'`）。

| 方法 + 路径 | 请求 | 成功响应 | 错误 |
| --- | --- | --- | --- |
| `PUT /api/admin/fdes/:fde/llm/budget` | body `{ budget_usd: number \| null, budget_period?: '1d' \| '1mo' }`（`budget_usd=null` = 不限，`budget_period` 被忽略并一并清空；否则需为 ≤ 100000 的有限正数，`budget_period` 缺省默认 `'1mo'`）| `200 { quota }`（形状同 GET，**含 `model`**；⚠ commit 后回读网关失败的分支**仍返回 DB 口径且同样带 `model`**（`spend`/`remaining` 置 `null`，`model` 取 DB 的 `main_model_name`），保证 PUT 与 GET 同形）| `400 validation_failed`（`details.field='budget_usd'`：0/负/NaN/超上限；`details.field='budget_period'`：不在 `{1d,1mo}` 白名单，如 `30d`/`7d`/`1m`/`monthly`/空串；**任一非法均不调网关、不写 DB**）；`404 not_found`（无 active litellm binding）；`502`/`503`/`504` `LlmGatewayError`（网关失败 ⇒ **不写 DB**，宁可保持旧值也不造 DB/key 分叉） |
| `GET /api/admin/fdes/:fde/llm/budget` | — | `200 { quota }`：`{ budget_usd, budget_period, max_budget, budget_duration, budget_reset_at, spend, remaining, spend_scope, model }`（`budget_usd`/`budget_period` 取自 DB，其余取自 `keyInfo`；`model` 是**主模型名**（`fde_llm_bindings.main_model_name`，与会话详情 DTO 的 `model` 同源）：有 active 绑定即为真值，无则 `null`；`remaining = max_budget - spend`，无额度时 `null`；**`spend_scope` 是前端已用标签的唯一依据**：`budget_duration` 非空 ⇒ `'period'`（`spend` 是本周期已用），无额度 ⇒ `'lifetime'`（`spend` 是终身累计））| `404 not_found`（无 active binding）；`5xx` 同上。**响应永不出现完整 `api_key`** |
 | `GET /api/admin/llm/key-usage` | —（无参数）| `200 { truncated: boolean, rows: [{ fde_name, budget_usd, budget_period, max_budget, budget_duration, budget_reset_at, spend, remaining, spend_scope, model }] }`：整表**一次**列出全部 active litellm 绑定的额度态；本端点**不显式取主模型名** ⇒ 每行 `model` **恒 `null`**（与 GET budget 同形但不填值）；`budget_usd`/`budget_period` 取自 DB，其余按 **`key_id == 网关 token`** 匹配 `/key/list` 的 key 对象取网关读数；**`spend_scope` 仍是已用标签的唯一判据**，`null` = 无读数（无 active key / 网关里查不到该 token）⇒ 前端渲染「—」，**不得当成 0**；`truncated=true` = **只是部分结果**（网关 key 数超过翻页保险丝，或它未报 `total_pages` 却给了满满一页），未覆盖的绑定同样走 `spend=null` ⇒「—」，不谎称“一分没花” | 网关失败⇒ `llm_gateway_error`，**状态码沿用上游那个**（`LlmGatewayError.status` 原样透传，所以上游 401/403/5xx 就回什么，不是恒 5xx；**对外文案是固定双语**（`LiteLLM 上游请求失败` / `LiteLLM upstream request failed`，issue #1086 必修③：上游回什么不再决定管理员看到什么语言），`safeMessage` 脱敏后的上游细节走错误体的 `details.upstream`，不含密钥）⇒ 整列降级「—」，用户列表本身不受影响；`403 forbidden`（非 admin）|
| `GET /api/admin/fdes/:fde/llm/usage?days=30` | `days` 缺省 30；需为 1–90 的整数 | `200 { days: [{ date, spend, prompt_tokens, completion_tokens, total_tokens, api_requests }], totals: { spend, total_tokens } }`（日期区间按本地 UTC+8 算，向 LiteLLM 传 `timezone=480`）| `400 validation_failed`（`details.field='days'`：非整数 / <1 / >90）；`404 not_found`（无 binding 或无 `gateway_user_id`）；`5xx` 同上 |

> `spend` 是**运行计数器**：仅当存在 `budget_duration` 时才按周期归零；无额度时是**终身累计**。
> 因此无额度的 FDE 不能把 `spend` 标成「本周期已用」——这正是 `spend_scope` 存在的理由（前端不得自己推）。
>
> 为什么管理台用户列表的「周期 / 用量」列**整表读 `/key/list`** 而不是日聚合（issue #800）：日聚合端点 `/user/daily/activity/aggregated` **不按用户分组**（源码刻意把 entity 列移出 GROUP BY），按人求和就要 N 次调用（每人一次）；`/key/list` 一次即覆盖全部 key 的 `spend`/`max_budget`/`budget_duration`/`budget_reset_at`（实测 v1.103.2 `size` 上限 100）。**匹配键是 `fde_llm_bindings.key_id == 网关 token`（虚拟 key 明文的 sha256 hex），不用 `key_alias`**——重铸/吊销会留下同别名旧行，按别名匹配会串到别人的钱上。

为什么 PUT **先网关后 DB**：额度活在 key 上，网关写失败而 DB 已改 ⇒ 下次重铸 key 会从新值下发、但当前 key 仍旧额度（分叉）；反之若先写库后网关失败则库里有额度、key 上没有。取“宁可旧值”，**网关成功才落库**。重存已有 key 时 `updateKey` 与额度一起下发（有额度⇒两项；无额度⇒显式 `max_budget:null, budget_duration:null`）。

周期语义（LiteLLM v1.103.2 实测，详见设计文档 §11.5）：`1d`=每天 `reset_time_of_day`（本环境 `Asia/Shanghai` 本地零点）；`1mo`=**每月 1 日** `reset_time_of_day`（`value != 1` 直接抛错）；`30d`/`7d`/`1m` 都不是“多少天/月后”而是被特判成周/月/分钟——所以白名单之外一律不接。

错误映射零新码（§8.20）：额度校验复用 `LlmError('validation_failed')`、`not_found`；网关不可达沿用 `LlmGatewayError`→`httpStatus`。实现见 `portal/src/llm.js` 的 `setFdeBudget` / `getFdeBudget` / `getFdeBudgetUsage`；行为以 `portal/test/llm.test.js` 为准。

> **用户侧同源投影（#808）**：普通 FDE 读**自己**的额度/用量走 `GET /api/me/llm-quota`（§2.14）与 `GET /api/me/llm-usage?days=30`（§2.15）——**同一份 `projectQuota` 投影、同一份 `getFdeBudgetUsage` 日聚合**，只是人取 `session.user.fde_name`、无参数面。管理侧本节能读**任意** `:fde`（admin-only），用户侧只能读自己；两者的字段形状与 `spend_scope`/`null` 口径逐字一致。

#### 4.10-1 FDE 的 LLM 绑定读写：`GET|PUT /api/admin/fdes/:fde/llm`（#777 A4 补登记）

本节两条与 §4.10 的 `budget` / `usage` 是**不同的东西**：那两条读的是「花多少钱」，本两条读写的是
「这个 FDE 用哪个供应商、哪三个模型位」。入口同 §4.10：`requireAdmin` + `validateFdeName`（非法语法 ⇒ `400`
`validation_failed`，`details.field='fde_name'`）；实现 `http.js:2647-2680` + `llm.js:901-926`、`:1323-1329`、`:1734-1953`。

| 方法 + 路径 | 请求 | 成功响应 | 错误 |
|---|---|---|---|
| `GET /api/admin/fdes/:fde/llm` | —（无参数）| `200 { config, active_run }`。**无绑定也 `200`**且 `config:null`。`config` 十二键：`provider_id`、`provider_name`（= `provider_id` 的**别名**，同一个值）、`gateway`、`gateway_user_id`、`key_id`、`key_alias`、`api_key`（**已掩码**：`sk-...` + 后 4 位，`maskKey`）、`budget_usd`、`budget_period`、`main`/`embedding`/`vision`（模型位：`{model_id, name, type}` 或 `null`）。`active_run` = 该 FDE 有 `queued`/`running`/`cancelling` 的 run | `404 not_found`（**表里没有该 `fde_name` 的 active 用户**，`llm.js:1325`；注意它**不是**「没有绑定」——没绑定是 `200`）；`502 llm_gateway_error`（绑定行存在但数据面模型名丢了 ⇒ `slot()` 当场抛，`llm.js:892-897`）|
| `PUT /api/admin/fdes/:fde/llm` | 走 §1.5 的 `Content-Type` 闸；体 `{ provider_id, main_model_id, embedding_model_id?, vision_model_id?, api_key?, force? }` | `200 { config }`——⚠ 这里的 `config` **只有九键**（`provider_id`、`provider_name`、`gateway`、`key_id`、`key_alias`、`api_key`（掩码）、`main`、`embedding`、`vision`），**不带 `gateway_user_id` / `budget_usd` / `budget_period`** ⇒ **GET 与 PUT 的 `config` 不同形**，前端改完要重拉 GET，不得拿 PUT 的响应去覆盖列表行 | `400 validation_failed`（`details.field='provider_id'` / `'main_model_id'` 缺失；**`details.field='api_key'`**：只要 `api_key` 不是 `undefined`/`null`/`""` 就被拒——上游密钥必须住在 LiteLLM credential 里，**不得按 FDE 提交**）；`404 not_found`（用户不存在或非 active）；`409 active_run_conflict`（当前绑定 active、本次不是同绑定、没带 `force=true`，且该 FDE 有活跃 run）；`llm_gateway_error`（**状态码原样透传**，模型选择要读网关目录）|

- **幂等与「改白名单不重铸 key」**：PUT 先比「同绑定」（`provider_id` + 三个模型位的 id **与**数据面名全等，且现绑定
  active）——同绑定 ⇒ **短路**：零网关写、零审计、零重铸，直接回掩码后的 config（重复点保存不会把 key 换掉）。
  不同绑定但现有 key 可用 ⇒ 走 **`/key/update` 只改白名单**（`generation` 不 +1、`rotated_at` 不动，
  `llm.js:1826-1848`）；只有「无可用 key / key 在网关已丢」才**重铸**（`generation + 1` + `rotated_at`）。
  重铸时旧 key 会在提交后被 `deleteKey` 掉。**额度不自己换算**：重存已有 key 时把 DB 里的额度一并下发
  （无额度 ⇒ 显式 `max_budget:null, budget_duration:null`）——这是 §4.10 不重算口径的另一半。
- **副作用**：事务内 `pg_advisory_xact_lock('llm-binding:<fde_name>')` + `fde_llm_bindings` upsert +
  `audit_log`（`llm.config_updated`，details 里带 `virtual_key_action ∈ allowlist_updated|rotated|created`）+
  outbox 的 `llm_binding` 变更项（路由下发靠它）。**事务失败且已新铸 key ⇒ 先删新 key 再上抛**（不留孤儿）。
- **响应永不出现完整 `api_key`**（虚拟 key 明文只在生成那一步存在过，出接口就过 `maskKey`）。

### 4.11 文件预览五通道（issue #366 / #795）

> 规格：issue #366（通道骨架）+ #795（Office/压缩包改前端渲染）；实现：`portal/src/dirs.js`
> （`resolveJailedFile`/`openFileStream`）、`portal/src/previewmiss.js`、
> `portal/frontend/src/lib/previewRoute.ts` 与 `portal/frontend/src/components/`（Office*/ZipListing）。

前端按扩展名把每个文件路由到五个通道之一（`previewChannel()`，前后端扩展名单互相钉死）：

| 通道 | 格式 | 链路 |
|---|---|---|
| `native-json` | 文本/md/小图片 | `GET /api/file`（缺省 json，§P6 老行为一字不变） |
| `native-stream` | pdf/音视频/大图 | `GET /api/file?mode=stream`（Range/206，`<object>`/`<video>`/`<audio>`） |
| `native-office` | docx/xlsx/xls/pptx | 前端渲染库直接画（docx-preview / SheetJS / pptx-preview），**字节走 `GET /api/file?mode=stream`**；>20MB 或渲染失败 ⇒ 降级下载 |
| `native-zip` | zip | 前端 jszip 只列目录（不解压、不单项下载），字节同上 |
| `other` | 未知 | 只给下载（`?mode=download`） |

**`GET /api/file` 的 `mode` 参数**：`json`（缺省，旧行为）/ `stream` / `download`。stream 通道：
单 Range → `206`（`Accept-Ranges: bytes`；不可满足 → `416`；多 Range/非法头当无 Range 降级整身 `200`）；
MIME 白名单（位图/pdf/mp4/webm/mov/mp3/wav/ogg/m4a），**白名单外一律 `application/octet-stream`
且强制 `attachment`**，`text/html` 永不直出（同源 XSS 红线）；上限 512MB（`413`），不读进内存。
所有流式响应都带 `X-Content-Type-Options: nosniff`（防浏览器把 octet-stream 嗅探成可执行文档）。
**`.svg` 等活动内容一律降级为 `application/octet-stream` + `attachment`（不内联，issue #771）**：
SVG 内嵌 `<script>`/`onload`，以 `image/svg+xml` 内联直出时脚本在 portal 源里执行，和 `text/html`
是同一条红线。JSON 通道的 `.svg` 不变（`kind: 'image'` 的 data URL，前端 `<img>` 里的 SVG 不执行脚本）。
JSON 通道的 415/413 同时写 `preview_miss_stats` 埋点（见下）。

**`GET /api/admin/preview-misses?days=14`**（管理员）→ `{ days, items: [{day, kind, ext, hits, last_seen_at}] }`。
埋点表 `preview_miss_stats`（迁移 0023）按 日×`kind|ext` UPSERT 聚合，kind ∈ `unsupported`/`too_large`，
ext 来自 `path` 末段（无扩展名记 `(none)`，路径不入库）；写失败只 `warn` 不拖预览。
用途：看真实需求面再决定要不要把某格式提进原生白名单。

### 4.12 管理台邮件通道配置（`/api/admin/mail/*`，#449）

> 规格：issue #449（管理台切片；决策者 2026-11-04/05：**SMTP 参数存 DB**，不进 env）。
> 实现：`portal/src/mail-settings.js`（校验 + 单条 upsert）、`portal/src/mail-provider.js`（读侧：60s 缓存 + 急停硬闸）、
> `portal/src/http.js`（分派 / 缓存失效 / 审计）。表结构见 `docs/data/model.md` §1.31（迁移 0026）。
> 三个端点全部过 `requireAdmin`：非 admin ⇒ `403 forbidden`，未登录 ⇒ `401 unauthorized`。
> **这张表是登录第二因素「邮箱验证码」（§2.3a/§2.3b）的唯一真相**：管理台配好 `transport='smtp'` 且 `MAIL_TRANSPORT` 未设成 `disabled`，邮件通道才生效。

#### 4.12-1 配置 DTO（GET 与 PUT 同一个形状）

```json
{
  "transport": "smtp",
  "smtp": {
    "host": "relay.internal",
    "port": 25,
    "secure": false,
    "user": "svc",
    "from": "noreply@example.com",
    "timeouts": { "connectionMs": 10000, "greetingMs": 10000, "socketMs": 20000 }
  },
  "hasPassword": true,
  "updatedAt": "2026-11-05T08:12:31.004Z",
  "updatedBy": "3f2c…（admin 的 users.id，uuid）"
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `transport` | `'disabled'` \| `'smtp'` | 唯一决定「发不发信」的应用层开关（`disabled` = 不发） |
| `smtp.host` / `smtp.from` | string | relay 地址与发件人；`transport='smtp'` 时两者都必填 |
| `smtp.port` | int 1–65535 | 缺省 `587` |
| `smtp.secure` | boolean | `true` = implicit TLS（465 形态），`false` = STARTTLS；缺省 `true` |
| `smtp.user` | string | **可空**（内网 relay 常按来源 IP 放行、不需要认证） |
| `smtp.timeouts.*` | 正整数（ms，≤ 600000） | 缺省 `10000 / 10000 / 20000`，直接映射 nodemailer 三档超时 |
| `hasPassword` | boolean | **只有布尔**：`smtp_password` 是非空字符串时为 `true`。**任何响应都不返回口令明文** |
| `updatedAt` | string\|null | 最后修改时刻（无行时 `null`） |
| `updatedBy` | string\|null | 最后修改的 admin `users.id`（无行时 `null`；不建 FK，删用户不拦配置行） |

#### 4.12-2 `GET /api/admin/mail/settings`

无请求参数。**无 `mail_settings` 行时回 `200` + 默认 DTO，不是 404**——「未配置」是正常态（本单上线时的默认形态）：

```json
{
  "transport": "disabled",
  "smtp": { "host": "", "port": 587, "secure": true, "user": "", "from": "",
            "timeouts": { "connectionMs": 10000, "greetingMs": 10000, "socketMs": 20000 } },
  "hasPassword": false,
  "updatedAt": null,
  "updatedBy": null
}
```

本端点**不写审计**（纯读、每次进管理页都会调）。

#### 4.12-3 `PUT /api/admin/mail/settings`

请求体 = DTO 的 `transport` + `smtp`（`hasPassword`/`updatedAt`/`updatedBy` 是**响应侧只读**字段，传了也忽略），
外加**只写**字段 `password`：

```json
{ "transport": "smtp",
  "smtp": { "host": "relay.internal", "port": 25, "secure": false, "user": "svc",
            "from": "noreply@example.com",
            "timeouts": { "connectionMs": 10000, "greetingMs": 10000, "socketMs": 20000 } },
  "password": "<明文口令，只在请求里出现>" }
```

**口令三态（`password` 只写不读）**：

| 请求里的 `password` | 语义 |
|---|---|
| **键缺席** | **保持原值**（编辑表单留空 = 不修改，项目既有口径，同 #314 一族）|
| `null` 或 `""` | **清除**（`smtp_password → NULL`，`hasPassword` 变 `false`）|
| 非空字符串 | **覆盖**（原样存，不 trim：口令里的空格是内容；上限 8192 字符）|

**校验矩阵**（失败一律 `400 validation_failed` + `details.field`；`retryable:false`）：

| `details.field` | 何时 |
|---|---|
| `body` | 请求体不是 JSON 对象 |
| `transport` | 不是 `'disabled'` / `'smtp'`（含缺席） |
| `smtp` | 不是对象 |
| `smtp.host` | `transport='smtp'` 时为空/全空白；或给了非字符串（**类型错一律拦**：否则会在 DB 层变成 500）|
| `smtp.from` | `transport='smtp'` 时为空；或不匹配邮箱正则 `^[^\s@]+@[^\s@]+\.[^\s@]+$`（**与 `admin.js` 建号同一个正则口径**，单测有源码级判据把两处钉在一起）|
| `smtp.port` | 非 `1–65535` 的整数（字符串 `"25"` 也拒：JSON 里它就该是数字）|
| `smtp.secure` | 非布尔 |
| `smtp.timeouts.connectionMs` / `greetingMs` / `socketMs` | 非 `1–600000` 的正整数 |
| `password` | 既不是字符串也不是 `null`/`""`；或超过 8192 字符 |

**`transport='disabled'` 时 `host`/`from` 一律不校验**（允许「先关掉再慢慢配」，也允许关掉时保留半套配置）——
**这是刻意的宽松**：只有真要发信（`smtp`）时才要求配全。迁移 0026 的
`CHECK (transport <> 'smtp' OR (smtp_host IS NOT NULL AND smtp_from IS NOT NULL))` 是最后一道兜底。

**落库**：单条 `INSERT … ON CONFLICT (id) DO UPDATE`（`id=1`、`updated_at=now()`、`updated_by=当前 admin`）。
不用「先查再决定 INSERT/UPDATE」：两个管理员同时保存不会撞主键。

**成功后的三步（顺序固定）**：

1. `ctx.mailerProvider.invalidate()` —— 改配置**立刻**生效，不等 60s TTL（否则「配好了却要等一分钟」会被当成配置没生效）；
2. 审计 `admin.mail_settings_updated`，`details` = `{ changed: [键名…], password_changed: bool, transport }`；
3. 回 `200` + 与 GET 相同的 DTO。

`changed` 的键名取值：`transport`、`smtp.host`、`smtp.port`、`smtp.secure`、`smtp.user`、`smtp.from`、
`smtp.timeouts.connectionMs`、`smtp.timeouts.greetingMs`、`smtp.timeouts.socketMs`、`password`（口令真的变了才出现）。
它是「相对上一次状态**真落库的变化**」（以 `RETURNING` 回读的行为准，不信输入；无行时基线 = GET 的默认 DTO）。
什么都没变 ⇒ `changed: []`（仍然是 `200` + 一条审计：幂等保存不是错误）。

#### 4.12-4 `POST /api/admin/mail/test`

用**已保存的配置**真发一封测试信（不是用请求体里的配置）。

```json
{ "to": "ops@example.com" }
```

成功：`200 { "ok": true, "to": "ops@example.com", "at": "2026-11-05T08:20:11.220Z" }`。

正文是「这是测试信 + 发送时间戳 + 无需操作」，**不含验证码**（运维手点的探活信不该带任何凭据）。

| 情形 | 响应 |
|---|---|
| `to` 缺席/空/不是邮箱（同一正则） | `400 validation_failed`，`details.field='to'`（**不发信、不烧配额**）|
| 超过限流（每管理员 **5 次/小时**，key `mailtest:<adminId>`）| `429 rate_limited` + `Retry-After`（秒）|
| 通道未启用（无行 / `transport='disabled'` / `MAIL_TRANSPORT=disabled` 急停 / 配置只配了一半）| **`409 mail_not_configured`**（`retryable:false`，message 指出「先去配置 SMTP」；**此时不烧配额**——还没配好就先把额度用光不合理）|
| 发信失败（超时/拒绝/认证失败） | `502 email_send_failed`（`retryable:true`，`details` **只有** `{reason}` 摘要，**不含口令/正文**）|

限流器是内存态（单实例，重启清空）：与登录限流同一套 `createRateLimiter`，**每次真会发信的尝试都计一次**
（含失败的那次——探活失败也是打了一次 relay）；`config.mailTestRateLimit` 可覆盖默认 `5 次 / 1 小时 / 封 1 小时`。

#### 4.12-5 审计口径

| action | 触发 | `details` |
|---|---|---|
| `admin.mail_settings_updated` | PUT 成功 | `{ changed: [键名…], password_changed: bool, transport }` |
| `admin.mail_test_sent` | 测试发信成功 | `{ to, at }` |
| `admin.mail_test_failed` | 测试发信失败（502）| `{ to, at, reason }`（`reason` 是底层错误的单行摘要，截断 120 字符）|

三条都带 `actor_id = 当前 admin`、`target = 'mail_settings'`。

#### 4.12-6 红线：口令只写不读

- **响应**：只有 `hasPassword` 布尔。DTO 里没有 `password` / `smtp_password` 键。
- **审计**：只有 `password_changed` 布尔与键名 `'password'`，**没有口令值**。
- **日志**：本切片不打日志（发信失败由 `mailer.js` 记一条脱敏收件人 + reason，与登录路径同口径）。
- 单测 `portal/test/admin-mail-settings.test.js` 有两条专门搜口令明文的判据（响应体 + 整条审计 `details` 序列化）。

---

### 4.13 管理台证书生命周期（`/api/admin/tls*`，#456 M1）

> 规格：issue #456（决策者 2026-11-05：**证书上传/更新/覆盖域名检查搬进管理台**，不手工登服务器放文件）。
> 实现：`portal/src/tls-cert.js`（解析 / 校验 / 写盘 / 备份 / 回滚 / 真机握手比对）、
> `portal/src/http.js`（分派 / 限流 / 审计）、`portal/src/tlsassets.js`（装载面，**只由它物化 `tls.yml`**）。
> 表结构见 `docs/data/model.md` §1.32（迁移 `0027`）。部署面见 `docs/deploy/edge-routing.md` §5。
> 四个端点全部过 `requireAdmin`：非 admin ⇒ `403 forbidden`，未登录 ⇒ `401 unauthorized`。
> **#462（2026-11-05）**：判定从「只看第一段证书」升级为「按**整条链**判」（叶子选取 / 顺序 / 链完整性），
> 新增 `tls_cert_order_invalid` / `tls_cert_chain_broken` 两个 400 码与三个 `warnings` 机器码；
> `verify` 增加可选 `reason` / `chainDepth`。
> **#456 M2 追加第五个：`POST /api/admin/tls/inspect`**（解析但不落盘，见 4.13-2a）——同样过 `requireAdmin`，
> 但它**不参与** 4.13-1 的响应 DTO（它回的是「这份 PEM 里有什么」，不是「盘上现在是什么」）。

#### 4.13-0 分工：盘是真相，DB 只是台账

| 面 | 谁是真相 | 说明 |
|---|---|---|
| 当前生效的证书 | **`<dynamic>/certs/tls.crt` + `tls.key`** | GET 一律**读盘**（不信 DB）：`configured` 的判据是「两文件都在且证书能解析」 |
| Traefik 用哪张证书 | **`<dynamic>/tls.yml`** | 由 `materializeTlsAssets()` 物化；**上传/回滚后必须重写它**才触发 reload（只换 `certs/*` 不会） |
| 「谁什么时候装了什么」 | `tls_certificates`（DB） | 审计/历史，**不是**真相源；与盘不一致时以盘为准 |

#### 4.13-1 响应 DTO（GET / PUT / verify / rollback **同一个形状**）

```json
{
  "configured": true,
  "active": {
    "subjectCN": "*.fde.erix.vip",
    "sans": ["*.fde.erix.vip", "fde.erix.vip"],
    "issuerCN": "*.fde.erix.vip",
    "notBefore": "2026-11-05T00:00:00.000Z",
    "notAfter": "2027-02-03T00:00:00.000Z",
    "fingerprintSha256": "AB:CD:…:EF"
  },
  "coverage": { "adminHost": "admin.fde.erix.vip", "covered": true },
  "live": { "status": "live", "checkedAt": "2026-11-05T09:12:31.004Z", "fingerprintSha256": "AB:CD:…:EF", "subjectCN": "*.fde.erix.vip" },
  "previous": { "fingerprintSha256": "12:34:…:99", "subjectCN": "*.fde.erix.vip", "notAfter": "2027-02-03T00:00:00.000Z", "savedAt": "2026-11-05T09:00:00.000Z" }
}
```

**键集是白名单，`portal/test/tls-api.test.js` ⑨ 逐键钉住**（顶层恰好五个键、`active` 恰好六个、`coverage` 两个、
`previous` 四个）。无证书时 `active` / `previous` 为 `null`、`coverage.covered` 为 `false`。

| 字段 | 说明 |
|---|---|
| `configured` | 盘上**两文件齐**且证书可解析。`false` 时管理台入口回落到 Traefik 内建自签证书 |
| `active.*` | 叶子证书的元数据。`fingerprintSha256` = `X509Certificate.fingerprint256`（**冒号分隔大写**，与 `getPeerCertificate().fingerprint256` 逐字符可比） |
| `coverage.covered` | 证书是否覆盖 `adminHost`（`ADMIN_PUBLIC_HOST`，默认 `admin.<伞域>`）。口径见 4.13-3 |
| `live.status` | `unknown`（还没验过 / 上传后已失效）/ `live` / `mismatch` / `unreachable`。**GET 只回缓存，绝不主动连** |
| `live.error` | 仅 `unreachable` 出现：`timeout` / `no_default_gateway` / `no_certificate` / socket 错误码（`ECONNREFUSED` 等） |
| `live.reason` | 仅 `mismatch` 出现（#462）：`fingerprint_mismatch`（端出来的是**另一张**）/ `chain_incomplete`（指纹一致但服务端**只发了 1 张**且非自签 ⇒ 客户端可能链校验失败）。**缺席 = 老服务端**，按指纹不一致说 |
| `live.chainDepth` | 可选（#462）：服务端实际发出的链层数（`getPeerCertificate(true)` 数 `issuerCertificate`，最多 6 层防环；自签算 1）。**缺席 = 不知道，不写 0** |
| `previous` | 可回滚的上一代（`certs/prev/`）。`null` = 没有备份 |

**响应里绝不含**：私钥正文、`certPem`/`keyPem` 原文、任何密钥派生值（连 `publicKeyPem` 都不在白名单里）。

#### 4.13-2 `GET /api/admin/tls`

无请求参数。纯读、**不写审计**（每次进管理页都会调）。无证书 ⇒ `200` + `configured:false`（**不是 404**）。

#### 4.13-2a `POST /api/admin/tls/inspect`（#456 M2：解析但不落盘）

> 为「粘贴 → 自动抽出证书里的域名 → 用户确认后才装」的两步交互而存在：`PUT` 会直接落盘，
> `GET` 只读盘上那张，都不回答「这份 PEM 里有什么」。这是 M2 唯一允许的后端追加。

```json
{ "certPem": "-----BEGIN CERTIFICATE-----\n…", "keyPem": "-----BEGIN PRIVATE KEY-----\n…" }
```

`keyPem` **可省略**（`undefined` / `null` / 空白串三种写法等价）⇒ `keyMatches: null`。

**`200` 响应**：

```json
{
  "cert": {"subjectCN": "*.fde.erix.vip", "sans": ["*.fde.erix.vip"], "issuerCN": "*.fde.erix.vip",
           "notBefore": "…", "notAfter": "…", "fingerprintSha256": "AB:…"},
  "keyMatches": true,
  "coverage": {"adminHost": "admin.fde.erix.vip", "covered": true},
  "warnings": []
}
```

| 字段 | 说明 |
|---|---|
| `cert` | **键集恰好六个**（与 §4.13-1 的 `active` 同一套字段，`portal/test/tls-api.test.js` ⑪ 逐键钉住）。`publicKeyPem` 不在里面 |
| `keyMatches` | `true` / `false` / `null`（未给 `keyPem`）。**不配对不是错误**：只回事实，UI 据此禁用「确认安装」 |
| `coverage` | 与 §4.13-1 同一口径。`covered:false` **不报错**（用户可能就是在传一张还没生效的证书） |
| `warnings` | 机器码数组（服务端只发码不发话）：`cert_expired`（`notAfter <= now`）/ `not_yet_valid`（`notBefore > now`）/ `no_sans`（一个 DNS SAN 都没有，覆盖判定退 CN）/ `admin_host_not_covered`（与 `coverage.covered:false` 同义）/ **#462 三条链形态**：`chain_looks_leaf_only`（只有一张且非自签）/ `chain_order_suspect`（顺序可能反了，**只在没给私钥时**出现）/ `chain_broken`（段间接不上）。**这些不是错误码**，不登记 §1.2、不改任何 HTTP 状态 |

**`cert` 一律是「叶子」**（#462）：给了 `keyPem` 时是**与私钥配对**的那一段，没给时按约定取第一段。
（旧实现取 `blocks[0]`，在「中间在前」的 bundle 上会把中间证书当叶子 ⇒ 报错/展示的对象都不对。）

**链形态判定表（#462，`inspect` 与 `PUT` 共用同一套判据，`portal/test/tls-cert.test.js` C1–C7 逐条钉住）**：

| # | 输入 | `inspect`（只读） | `PUT`（安装） |
|---|---|---|---|
| C1 | 叶子 + 中间（bundle，正确顺序） | 200，**无 warning**，`cert` = 叶子 | 200 落盘（**原样字节**，不重排、不裁剪） |
| C2 | 叶子 + 中间 + 根 | 200，**无 warning**（实测多发一张根无害） | 200 |
| C3 | 只有叶子且**非自签** | 200 + `chain_looks_leaf_only` | **200**（警告不拒）+ 审计 `details.chainWarnings` |
| C4 | 只有叶子且**自签** | 200，无 warning（自签的链就是 1 层） | 200 |
| C5 | **顺序反了**（配对段不是第一段） | **400 `tls_cert_order_invalid`** | **400 同码** |
| C6 | 顺序反了但**没给私钥**（拿不到配对证据） | 200 + `chain_order_suspect` | 400 `tls_cert_order_invalid`（`PUT` 一定带私钥 ⇒ 走 C5） |
| C7 | 段间接不上（`checkIssued` false） | 200 + `chain_broken` | **400 `tls_cert_chain_broken`** |

> C6 的判据（`inspect` 专用）：`blocks[0].subjectCN === blocks[1].issuerCN` **且** `blocks[0].issuerCN !== blocks[1].subjectCN`。
> 顺序可疑时**不再叠**一条 `chain_broken`：两条同时发只会让人猜（修法完全不同——把叶子挑到前面 vs 换成对的中间证书）。

**错误形态**（沿用 M1 的码 + #462 两个新码）：

| 判据 | 码 |
|---|---|
| `certPem`/`keyPem` 非字符串、或单份 > 64 KiB（体级闸同 `PUT`：256 KiB） | `400 validation_failed` + `details.field` |
| 证书 PEM 解析不出（含「一段都没有」） | `400 tls_cert_invalid` |
| 私钥 PEM 解析不出（**仅当给了非空 `keyPem`**） | `400 tls_key_invalid` |
| 顺序反了（给了私钥且配对段不是第一段，C5） | `400 tls_cert_order_invalid` + `details={firstSubjectCN, leafSubjectCN}` |

**零副作用（判据可红）**：不写盘、不写 `tls_certificates`、不写审计、不动 `tlsLive` 缓存、**不烧上传配额**。
限流单独一档 **120 次/小时**（key `tlsinspect:<adminId>`，每次请求计一次；`PUT`/`rollback` 的 10 次/小时不受影响）。
> 为什么单独一档：上传配额是留给「真会改线上握手」的操作；解析只是 CPU。120 次/小时够人手点几十次，
> 也拦得住脚本刷。超限 ⇒ `429 rate_limited` + `Retry-After`。

**审计**：不写（探针式读取，与 verify 同口径）。

#### 4.13-3 `PUT /api/admin/tls`

```json
{ "certPem": "-----BEGIN CERTIFICATE-----\n…", "keyPem": "-----BEGIN PRIVATE KEY-----\n…",
  "confirmDomains": ["admin.fde.erix.vip", "fde.erix.vip"] }
```

`certPem` = **整份 fullchain**（**叶子必须在前**；顺序反了会被 400 拒，见下表 4a/4b），
`keyPem` = 对应私钥。两份各 **≤ 64 KiB**（超 ⇒ `400 validation_failed` + `details.field`）。
**落盘字节 = 你提交的原样字节**（不重排、不裁剪、不重新序列化；`certs/tls.crt` 逐字节等于请求里的 `certPem`）。
> 体级闸：本端点的请求体整体上限 **256 KiB**（不是默认的 JSON 请求体上限 64 KiB（`http.js` 的 `DEFAULT_JSON_BODY_LIMIT`）——两份 64 KiB 的 PEM
> 加上 JSON 转义放不进 64 KiB，那样会先撞 `413 payload_too_large` 而拿不到字段级错误）。超过 256 KiB 仍是
> `413 payload_too_large`（§1.2，全局语义不变）。
`confirmDomains` 可选：前端把证书里提取到的名字预填成可编辑 input，用户删/补后回传；**它不能超出证书能力**。

**校验顺序（每条都能被单测打红；全部在写盘之前 ⇒ 失败零副作用）**：

| # | 判据 | 失败码 |
|---|---|---|
| 1 | `certPem`/`keyPem` 是字符串且 ≤ 64 KiB | `400 validation_failed`（`details.field`）|
| 2 | 证书 PEM 可解析（**逐段**；一段都没有也算失败）| `400 tls_cert_invalid` |
| 3 | 私钥 PEM 可解析（`createPrivateKey()`）| `400 tls_key_invalid` |
| 4 | 公钥配对（两边 SPKI **DER** 逐字节比；**逐段**找配对的那张 = 选叶子）| `400 tls_key_mismatch`（一段都对不上）|
| 4a | **顺序**：配对段必须是**第一段**（#462 C5）| `400 tls_cert_order_invalid`（`details={firstSubjectCN, leafSubjectCN}`）|
| 4b | **链完整**：`blocks[i].checkIssued(blocks[i+1])` 逐对成立（#462 C7）| `400 tls_cert_chain_broken`（`details={index, subjectCN, issuerCN, nextSubjectCN}`）|
| 5 | 未过期（`notAfter > now`）| `400 tls_cert_expired` |
| 6 | **覆盖 `adminHost`** | `400 tls_cert_domain_mismatch`（`details={adminHost, missing:[adminHost], certDomains}`）|
| 7 | `confirmDomains` 每项都被覆盖（可选）| `400 tls_cert_domain_mismatch`（`details.missing` 只列超出的、`details.field='confirmDomains'`）|

> ⚠ **4a 必须排在 4 之前报**（实现顺序：解析 → 选叶子 → **顺序** → 配对失败/链完整 → …）。旧实现把
> 「顺序反了」报成 `tls_key_mismatch`——用户的私钥是对的，这个提示是误导（#462 的病根）。
> 只有叶子（C3）**不是**错误：`200` + 审计 `details.chainWarnings: ['chain_looks_leaf_only']`（可接受的自担风险）。

**域名覆盖口径（与浏览器一致，三条都是判据）**：

- **通配符只匹配一层**：`*.fde.erix.vip` 覆盖 `admin.fde.erix.vip`，**不**覆盖 `a.b.fde.erix.vip`；
- **大小写不敏感**、结尾点归一；
- **有 SAN 时忽略 CN**（SAN 是唯一权威）；**无 SAN 时** CN 兜底。只认 `DNS:` 项（IP/email SAN 与「覆盖哪个 host」无关）。

**成功后的顺序（固定）**：

1. **限流**（每管理员 **10 次/小时**，key `tlsupload:<adminId>`；**只在真会落盘时计次**——校验失败不烧配额）；
2. **备份上一代**到 `certs/prev/`（`tls.crt` 0644 / `tls.key` 0600 / `meta.json` = `{fingerprintSha256, subjectCN, notAfter, savedAt}`，**不含 PEM**；只保一代，覆盖式）；
3. 写 `certs/tls.crt`（0644）；
4. 写 `certs/tls.key`（**0600**，属主 = 进程 uid = root ⇒ 满足 Traefik 的读取前提）；
5. `materializeTlsAssets()` 重写 `tls.yml`（**唯一 reload 把手**；`fingerprint` 行含 `keymtime`，只换私钥也会变）；
6. 落 `tls_certificates` 一行（`kind='upload'`）；
7. 审计 `admin.tls_updated`；
8. 回 `200` + 4.13-1 的 DTO（`live` 重置为 `unknown`——上一张证书的校验结果对这张不成立）。

任一步失败 ⇒ `500 internal` + `details.step`（`mkdir`/`backup`/`cert`/`key`/`materialize`），**说清是哪一步**；
写 `key` 失败时会 best-effort 把 `crt` 还原成备份那一版（避免盘上留下「新 crt + 旧 key」的不配对组合）。
DB 写失败**不回滚已生效的证书**（盘是真相，回滚才是更坏的后果），只记一条 `error` 日志。

#### 4.13-4 `POST /api/admin/tls/verify`

无请求体（`{}` 也行）。对管理台入口做**一次真 TLS 握手**，比 `fingerprint256`：

- 连 **默认网关**（从 `/proc/net/route` 读 `Destination=00000000` 那行；`Gateway` 是小端 hex，
  现网 `010020AC` ⇒ `172.32.0.1`）+ **`port = config.adminPort`**（`TRAEFIK_ADMIN_PORT`，默认 9443）
  + **`servername = adminHost`**（SNI，让 Traefik 选中正确的证书）；
- `rejectUnauthorized: false`，**判据只看指纹**。⚠ **不要**顺手加 hostname 校验：证书 SAN 只覆盖
  `*.fde.erix.vip`，连 `127.0.0.1` 必然 `subjectAltName does not match`——那不是配置问题；
- 超时 **5s**；三种结果 `live` / `mismatch` / `unreachable`（`error` 给原因）；
- **#462：看链，不只比指纹**。用 `getPeerCertificate(true)` 数链深（`issuerCertificate` 存在、非空、
  指纹不重复才继续，最多 6 层防环）：
  | 情况 | 结果 |
  |---|---|
  | 指纹不一致 | `mismatch` + `reason:'fingerprint_mismatch'`（**现状语义不变**，只多一个 reason 字段） |
  | 指纹一致、链深 ≥ 2 | `live` |
  | 指纹一致、链深 < 2、**自签**（`subjectCN === issuerCN`） | `live`（自签的链就是 1 层） |
  | 指纹一致、链深 < 2、**非自签** | `mismatch` + `reason:'chain_incomplete'` + `chainDepth`（服务端只发了 1 张 ⇒ 客户端可能 `unable to verify the first certificate`，实测） |
  两个可选键**缺席 = 不知道**（不写 0、不写空串）。**绝不抛**：探针失败一律 `unreachable`；
- 盘上无证书 ⇒ `live.status='unreachable'` + `error='no_certificate'`（没有可比的基准）；
- 每管理员 **30 次/小时**（key `tlsverify:<adminId>`）；**不写审计**（探针不是变更）；
- 结果缓存在进程内存（单实例），随后的 `GET` 直接回放；**上传/回滚成功会把它重置为 `unknown`**。

#### 4.13-5 `POST /api/admin/tls/rollback`

把 `certs/prev/` 的两文件**拷回原位**（`fs.copyFile`，0644 / **0600**）+ `materializeTlsAssets()` + 台账（`kind='rollback'`）+ 审计。
> **#462 / 安全文档 S4**：回滚走 `copyFile` 而不是 `readFile` + `write` —— 私钥不需要进进程内存；
> 拷完显式 `chmod` 固定 644/600（`copyFile` 对**已存在**的目标不继承源模式）。
`certs/prev/` 不存在或不完整 ⇒ **`404 tls_no_previous`**。回滚**不改写 `prev` 本身**（重复回滚幂等）。
限流与上传共用同一个计数器（10 次/小时）。

#### 4.13-6 审计口径

| action | 触发 | `details` |
|---|---|---|
| `admin.tls_updated` | PUT 成功 | `{subjectCN, sans, fingerprintSha256, notAfter, backupCreated}` + 可选 `chainWarnings`（#462，**只有非空时才写**，例如只有叶子时的 `['chain_looks_leaf_only']`） |
| `admin.tls_rolled_back` | rollback 成功 | 同上（`backupCreated` 恒 `false`——回滚不产生新备份）|

两条都带 `actor_id = 当前 admin`、`target = 'tls_certificate'`。**`details` 里没有 PEM、没有私钥、没有密钥派生值**。

#### 4.13-7 红线：私钥只落盘

- **响应**：白名单键集（4.13-1），连 `publicKeyPem` 都不在里面。
- **审计**：只有元数据（4.13-6）。
- **日志**：只记「哪一步失败」（错误码 + 步骤名），不记 PEM 正文。
- **DB**：`tls_certificates` 里没有任何 PEM 列（迁移 0027 的列清单被单测钉住）。
- **读路径**（#462 / 安全文档 S4）：`readTlsAssets` 对 `certs/tls.key` **只 `stat`**（`size > 0` + `mtimeMs`），
  **不 `readFile`**；回滚用 `copyFile`。⇒ portal 的读路径**永不接触私钥字节**，只有上传那一刻必须接收管理员递来的。
- **盘上**：`certs/tls.key` **0600 且属主必须是 Traefik 进程的 uid**（`station-edge` 里 root 没有
  `CAP_DAC_OVERRIDE`，属主/模式不对 ⇒ 9443 握手直接失败）。portal 容器内也是 root ⇒
  `atomicWriteFile(path, pem, {mode: 0o600, root: dynamicDir})` 天然满足。**绝不**用 `chmod 644` 绕。
- **`tls.yml`**：私钥只以**路径**出现。
- 单测 `portal/test/tls-api.test.js` 的 ②⑧ 在响应体与审计 `details` 里搜 PEM/私钥片段；⑨ 钉住键集白名单。

---

### 4.14 文件上传（`POST /api/files/upload`，issue #472 片 B）

用户把本地文件放进自己的牢笼目录（`GET /api/files/tree` / `GET /api/file` 的**入向对偶**）。
能力位本身（谁能传）是片 A 的 `users.file_upload_enabled`，管理台 Edit → Security 里开；本节只写端点。

#### 4.14-1 请求

```
POST /api/files/upload?cwd=<项目cwd或%7E>&path=<相对目录，缺省 .>&name=<文件名>[&overwrite=1]
Content-Type: application/octet-stream
Cookie: <会话 cookie>

<原始文件字节>
```

| 位置 | 参数 | 语义 |
|---|---|---|
| query | `cwd` | 与 `GET /api/files/tree` **同一个值**（`~`、`~/projects/x`…）。缺省 = 牢笼根 |
| query | `path` | `cwd` 下的相对目录，缺省 `.`。逐段拒 symlink（同 §4.11 的 jail 口径）|
| query | `name` | **单段**文件名（含 `.` `..` `/` 控制符在内一律 `400 validation_failed` + `details.field='name'`）；上限 **255 字节**（UTF-8 字节数，不是字符数 —— ext4 的 `NAME_MAX` 是字节，按字符算会让中文名在 86 字就 `ENAMETOOLONG`）|
| query | `overwrite` | **只有字面量 `1`** 算覆盖；缺省/`0`/`true`/其它一律「不覆盖」|
| body | 原始字节 | ⚠ **不是 multipart**，也不是 JSON/base64：门户要传的就是磁盘上那份字节，multipart 的边界解析、内存缓冲、文件名编码问题全部不要 |

#### 4.14-2 闸门顺序（顺序本身是判据）

```
① requireSession                    → 401 unauthorized
② session.user.fde_name 为空        → 400 fde_name_required（没工位 ⇒ 没有落点）
③ file_upload_enabled !== true      → 403 upload_disabled      ← 必须在读 body 之前
③b 现取生效上限（`upload_settings` → env → 默认，§4.15）      ← 在 ③ **之后**（未授权的账号不花这次查询）
④ receiveUpload(...)                → jail/名字/目标检查 → 流式落 temp → 提交
```

三条各自成立的理由：

1. **能力位在读 body 之前（③）**。②③ 都在打开 temp、消费请求流**之前**抛出。上传的 body 是几十 MiB，
   先收完再拒 ⇒ 没开权限的账号能用一个请求把 portal 的磁盘与带宽打一遍，而 portal 是全平台单点。
   单测的钉法不是「响应码对」而是**「答复那一刻 `req` 的 `data` 事件数为 0」**
   （`portal/test/http-upload.test.js`；⚠ 答复**之后** Node 会用 `_dump` 把没人读的 body 排空，
   所以累计计数必然 >0 —— 判据必须取答复前的快照，否则这条变异不死）。
2. **流式落盘，不把 body 读进内存**。逐 chunk 写 temp（`fsutil.writeTempFileFromStream`）+ `fsync` +
   超限时**主动 destroy 流**并删 temp。上限**每次请求现取**，优先级 `upload_settings.max_file_bytes`（DB，管理台）
   `>` FILE_UPLOAD_MAX_BYTES `>` 默认 33554432（32 MiB）——取数与回落口径见 §4.15，env 旋钮见 `docs/env.md` §10.1。
   反过来说：门户共用的 JSON 请求体上限（默认 64 KiB，`http.js` 的 `DEFAULT_JSON_BODY_LIMIT`）**不适用**在这里 —— 那是 JSON 请求体的口径，
   拿它卡上传会把所有真实文件判成 413。
3. **no-clobber 用 `link`，不用 `rename`**。`rename(2)` **总是替换**目标，所以「先 `lstat` 看存在、
   再 rename」这两步之间 agent（或另一个上传）创建了同名文件时会被**静默覆盖**。提交点用
   `linkSync(temp, target)`：`EEXIST` ⇒ 清 temp + `409 file_exists`，这是唯一的硬判据；
   `lstat` 那条只是「早退」的快速路径（省掉一次几十 MiB 的传输），**不是**安全依据。
   `overwrite=1` 才走 `rename` 原子替换。目标是 symlink 时**无论 overwrite 一律 400**
   （`rename` 替换的是链接本身 ⇒ 覆盖语义保不住 jail）。覆盖分支还有一个用户可触发的边界：目标在
   传输期间被**换成目录** ⇒ `rename` 抛 `EISDIR`/`ENOTEMPTY`，服务端把它映射成 `409 file_exists`
   （`details.reason='target_is_dir'`）而不是让它变成 500。

#### 4.14-3 落盘属主与模式（不是可选项）

portal 容器以 **root** 写用户空间（`docs/design/user-space.md` §6.1），所以**必须**同时 chown 到
`ctx.config.fdeUid` **和** `fdeGid`（`0660`）：只 chown uid 会留下 `gid=0`（root 组），
容器内的 agent（uid=1000，主组=1000）就**改不动自己工位里刚传上来的文件** ——
上传成功但用户/agent 后续写不进去，是比报错更难查的那种坏。口径与 §6.2 一致（组写位靠属组 + umask，不靠 setgid）。

#### 4.14-4 响应

| HTTP | 体 | 何时 |
|---|---|---|
| `201` | `{path, bytes, overwritten: false}` | 新建成功 |
| `200` | `{path, bytes, overwritten: true}` | `overwrite=1` 且提交掉了旧内容 |
| `400` | `validation_failed` / `upload_interrupted` | 名字或 path 形态非法 / 目标（在**进 body 前**那一刻）是一个目录或是 symlink / 传输中断（可重试）。⚠ 目录这一格是**快速路径**的语义：如果是传输期间才变成目录，那是上面那行 409 |
| `403` | `upload_disabled` | 能力位不为 `true`（**未收 body**）|
| `404` | `not_found` | `cwd`/`path` 指向的目录不存在 |
| `409` | `file_exists` | 目标已存在且没带 `overwrite=1`（快速路径或提交点竞态，同一个码）；**或** `overwrite=1` 而目标在传输期间变成了目录（`details.reason='target_is_dir'`）|
| `413` | `file_too_large` | 超过**当前生效上限**，`details = {max_bytes, bytes, limit_source}`。⚠ `max_bytes` 是**生效值**（管理台改完它就是 DB 值，不是 env 值）；`limit_source` ∈ `db`/`env`/`default`，让值班直接知道该去改哪一边（#485 片 A，§4.15）|

`path` 是**相对牢笼根**的路径（与 `GET /api/files/tree`、预览端点同口径），不是绝对路径。
**任何失败路径都不留 `.tmp` 残骸**（超限、断流、提交失败都先 unlink temp）。

#### 4.14-5 前端契约（三态 + 409）

- 按钮渲染条件：`auth.user?.file_upload_enabled === true`。**不是 `!== false`**：缺键的含义是
  「这个 DTO 没告诉我」（旧服务端/旧会话形状），此时给一个点了必 403 的按钮比不给更坏。
- 409 ⇒ `window.confirm` 问「要不要覆盖」，**确认之前零请求**；确认了才**只对这一个文件**重发
  `overwrite=1`（批量里其余文件各自判自己的 409）。选「不覆盖」= 静默跳过，不算失败。
- 上传必须走 `api()`（`portal/frontend/src/api.ts`）而不是裸 `fetch`：裸 fetch 丢掉 `ApiError.code`、
  #255 受限会话跳转与 `details`，前端会把 403/413/409 全糊成「请求失败」。
- 成功后 `emit('files-changed')` ⇒ `WorkbenchView` 重判收工灯（新文件未跟踪 ⇒ 灯该变红，D9
  「红是进度不是警报」）。不重判 = 灯在骗人。

> 实现：`portal/src/http.js`（handler 与闸门）、`portal/src/dirs.js`（`receiveUpload`）、
> `portal/src/fsutil.js`（`writeTempFileFromStream` / `commitTempFileNoClobber`）、
> `portal/src/upload-settings.js`（上限的取数优先级，#485 片 A）。
> 单测：`portal/test/file-upload.test.js`（单元：jail/名字/属主/no-clobber/残骸）、
> `portal/test/http-upload.test.js`（HTTP 级：零读取判据、线上 DTO、上限、断流、受限会话门）、
> `portal/test/upload-settings.test.js`（#485 片 A：来源优先级与「改完立即生效」）。

---

### 4.15 管理台上传上限（`/api/admin/upload/settings`，issue #485 片 A）

**一句话**：单文件上限从「启动期 env + 重建容器」变成「管理台一个数字，**下一次上传就生效**」。
真相在 `upload_settings`（迁移 `0036`，单行表）；`FILE_UPLOAD_MAX_BYTES` 降级成兜底值（`docs/env.md` §10.1）。

**为何不缓存**（与 §4.12 的 `mail_settings` 刻意不同）：登录是热路径，所以 `mail-provider` 带 60s TTL；
上传不是。一次上传多一次单行主键 `SELECT`（按 `id = 1` 取一行）换掉「改完要等一分钟」——加缓存只是把
「必须重启」换成「必须等 60s」，判据并没有被满足（因此写侧也不需要 `invalidate()`：没东西可失效）。
⚠ 这条论证**不带毫秒数**：本仓没量过这条查询的耗时，写死数字就是一句代码证明不了的声称。取舍也不依赖它——要判断的是「一次额外的单行查询」换「下一次上传就
生效」值不值，不是「几毫秒够不够快」。日后真要为它做容量测算，先测（同一条上传路径、真 PG、报上现场条件）再谈缓存。

#### 4.15-1 `GET /api/admin/upload/settings`

`200`（**表不存在 / DB 读失败也是 200** —— 配置面坏了不该让管理台这一页白屏）：

```json
{
  "maxFileBytes": 33554432,
  "source": "db",
  "reason": null,
  "dbMaxFileBytes": 33554432,
  "envMaxFileBytes": 33554432,
  "envIsExplicit": true,
  "defaultMaxFileBytes": 33554432,
  "limits": { "minBytes": 1048576, "maxBytes": 1073741824 },
  "updatedAt": "2026-11-16T02:00:00.000Z",
  "updatedBy": "<uuid 或 null>"
}
```

| 字段 | 语义 |
|---|---|
| `maxFileBytes` | **当前生效值**（= 下一次上传用的那个数），不是「上次保存回显的那个数」|
| `source` | 来源：`db` / `env` / `default` —— 「现在到底听谁的」不许靠猜，UI 必须显示 |
| `reason` | `source ≠ db` 的原因：`null`（DB 生效）/ `no_row`（未配置）/ `invalid_db_value`（有行但值不可用）/ `read_failed`（表缺失或 DB 抛错）/ `read_timeout`（查询发出去但 `UPLOAD_SETTINGS_READ_TIMEOUT_MS` 内没回；行为与 `read_failed` 同：回落、不 500、不挡上传）|
| `dbMaxFileBytes` | DB 里那个**可用**值（不可用 / 无行 ⇒ `null`）|
| `envMaxFileBytes` / `envIsExplicit` | env 那一档的值，以及「env 里是否真的显式写了 `FILE_UPLOAD_MAX_BYTES`」（给了但非法 ⇒ `false`）|
| `limits` | 写侧允许的区间（UI 可拿它做前置提示，但**服务端才是闸**）|

#### 4.15-2 `PUT /api/admin/upload/settings`

```
PUT /api/admin/upload/settings
Content-Type: application/json

{"maxFileBytes": 1048576}
```

| HTTP | 体 | 何时 |
|---|---|---|
| `200` | 同上 DTO（来自 `RETURNING` ⇒ `maxFileBytes` 就是落库后的生效值）| 保存成功 |
| `400` | `validation_failed` + `details={field:'maxFileBytes', min_bytes, max_bytes}` | 不是 JSON number（`'1048576'`、`''`、`'1e7'` 全算）、非整数、越界、键缺席；`details.field='body'` = 体不是对象。**不落库** |
| `403` | `forbidden` | 非管理员 |
| `405` | `method_not_allowed` | `GET`/`PUT` 之外 |

**只接受 JSON number**：HTML `number` input 清空给的是 `''`，而 `Number('') === 0` —— 不拦就是把「没填」
存成一个 0 字节上限。区间内才落库，所「把上限设成一个根本用不到的数」会当场红，而不是静默落库。

#### 4.15-3 优先级与回落（有意的分层，不是「漏了 CHECK」）

| 位置 | 管什么 | 形态 |
|---|---|---|
| DB（迁移 `0036`）| 物理荒谬 | `CHECK (max_file_bytes > 0)` + `CHECK (id = 1)`（单行是 DB 事实）+ `bigint`（`int` 只到 2 GiB）|
| JS 写侧（§4.15-2）| 产品区间 1 MiB–1 GiB | 400 `validation_failed`，**当场红** |
| JS 读侧（§4.14 的 `POST /api/files/upload`）| 任何不可用的行 | **回落 env → 默认** + 一条点名 `upload_settings.max_file_bytes` 与 `FILE_UPLOAD_MAX_BYTES` 的 warn；**永不 500** |
| JS 读侧的**超时**（复 audit 活一）| 「查询发出去而**不返回**」 | `catch` 抓不到这种情况（不抛错就永远进不了 catch），所以读取外面套 `UPLOAD_SETTINGS_READ_TIMEOUT_MS`（默认 1500ms）：到点 = 读不到 ⇒ 同上回落、`reason=read_timeout`、**只留 debug 不刷 warn**、**上传照常**。没有这一层，「读侧永不抛」是假的——一次卡住的 DB 会把每次上传挂住 |

两个细节值得单独记：
- **产品区间故意没写进 DB CHECK**。否则「手工把 `max_file_bytes` 改成一个非法值 ⇒ 上传回落而不是 500」
  这条判据在真机上根本进不去（`UPDATE` 会被 CHECK 拒），只剩单测能测；而且日后改天花板就从
  「改一个常量」变成「追加一次 DDL」。闸的静态锺点见 `portal/test/migrations.test.js` 的 0035 那一段。
- **`bigint` 在 node-pg 里回的是字符串**（int8 不自动转 number），所以读侧统一 `::text` + 只认 `/^[0-9]+$/`
  且必须落在区间内。这里**不许** `Number()` / `parseInt()` 吞下去：`parseInt('1e4') === 1`。
  于是 `'1e7'` / `' 100 '` / `'0'` / 超安全整数 / 区间外 ⇒ 全部回落（带 warn）；而 JSON number `1e7`（= 10000000）
  在写侧是合法的（它精确可表示）。这是有意的：**写侧严、读侧呧但从不猜**。

#### 4.15-4 运维口径

- 改完**不需要**重启 portal、不需要重建镜像、不需要动 `runner/` 与 FDE 容器。判据是「同一个进程内，
  保存后下一次上传就按新值走」（`portal/test/upload-settings.test.js` 的 US-8），不是「重启后正确」。
- `deploy/docker-compose.yml` 那行 `FILE_UPLOAD_MAX_BYTES: ${FILE_UPLOAD_MAX_BYTES:-33554432}` **仍然要留**
  （portal 服务没有 `env_file`）。但它的角色变了：它设的是**兜底值**，不再是「改了就生效」的旋钮。
- 审计：每次保存写一条 `admin.upload_settings_updated`（`target='upload_settings'`，
  `details={max_file_bytes, previous_max_bytes, previous_source}`）—— 只记新值看不出「谁把谁改下来的」。
- ⚠ **保存在一个显式事务里**（#698 返修后的口径，取代早先的「与保存在同一条 SQL 语句里」）：
  `upload-settings.js` 的 `BEGIN` → `SELECT … FOR UPDATE`（单独一条）→ upsert → 审计 → `COMMIT`，
  出错 `ROLLBACK`。要收掉的两个窗口没变（复 audit 活二）：并发保存把 `previous_*` 记成**自己进来之前**
  的数；审计 `INSERT` 失败 ⇒ 设置已生效而审计一行没有。
  **为什么不再是单语句**：一条含 data-modifying CTE 的语句里 `FOR UPDATE` **看不见本语句要改的那一行**
  （postgres:16 实测 ⇒ 旧值恒空 ⇒ 保存恒 500 而值已落库）；去掉它就没有行锁 ⇒ 并发两条保存的
  `previous_*` 都指向并发前的值（审计链断）。**原子性由事务保证**，不再由「一条语句」保证。
  调用方**不得**再补一笔 `auth.audit`（会退回两个窗口并多写一条）。判据：`upload-settings.test.js`
  US-18/19/20/21（形状与原子性）+ `upload-settings-real-db.test.js` 的并发链那一格（行锁与可见性
  只有真库能判；fake 按 SQL 文本裁决，在它上面测并发会拿到假绿）。
- 旧值派生**只有 JS 一处**（`parseDbMaxFileBytes`）：SQL 不再自带一份区间 CASE，审计里写的 `previous_*`
  与接口返回的 `previous` 是同一次计算的结果 ⇒ 两边不可能漂（US-20 由构造成立）。
  副作用：首写（无旧行）时审计记的是**当时真正在用的兜底值**（`previous_source=env|default`）而不是
  `null`——「改动前生效的上限是多少」才是审计要回答的问题；区间外的旧值同档（记兜底值，不记库里那个）。
- 上限仍是**单文件**，不是总量。**片 B（每 FDE 目录总量上限）不在本节**：那是 ext4 project quota，
  判据是「容器里 `dd` 也要失败」。上传前 `du` 一遍目录当闸门是**假闸门**（拦住人、放过 agent），本单明确没做。

> 实现：`portal/src/upload-settings.js`（读侧 + 写侧 + 优先级 + 读超时 + 保存事务与审计）、`portal/src/http.js`（两个端点、
> 上传端点的现读接入）、`portal/src/config.js`（`fileUploadMaxBytesSource`）、
> `deploy/migrations/0036-upload-settings.sql`。
> 单测：`portal/test/upload-settings.test.js`、`portal/test/migrations.test.js`（0036 那一段）。

---

### 4.16 管理台「关于」：版本三格（`GET /api/admin/version`，issue #586）

**要治的是什么**：版本号在本仓存在于五处（`package.json` / 镜像内 `build-info.json` / 运行时读取 /
`containers.agent_version` / tag+digest），而**界面上一个读面都没有**。代价已经在 2026-11-16 付过一次：
发 v0.1.69 时宿主工作树停在 0.1.68，`docker compose build station-portal` 烘的就是那份树 ⇒ 真机上
**FDE 报 0.1.69、portal 报 0.1.68 分裂一小时，没有任何机器判据发现它**（portal 镜像当时没有
`build-info.json`，`ci.yml` 的 ⑤′ tripwire 只查 FDE 镜像）。

**口径（不是「选一个信」，是只有一条读法）**：

| 格 | 唯一来源 | 取不到 |
|---|---|---|
| 服务端（portal 镜像） | portal 镜像内 `/app/build-info.json` 的 `station_version`（`portal/Dockerfile` 末尾烘入） | `unknown` |
| 平台侧引擎 | 同一份 `build-info.json` 的 `engine_version` | `unknown` |
| 每台 FDE 的引擎 | `containers.agent_version`（**派生副本**：provision 写入 + 心跳回报，**不是**这个镜像现在的值） | `unknown` |

三格**不许互抄**；`package.json` 是**构建输入**（dev 源码态的退路，`server.source` 会显式说它是 `package`），
git tag / 镜像 tag / digest 是「我想要哪份」而不是「跑的是什么」。`ci.yml` 的 portal tripwire 与
`release.yml` ④ 保证镜像里那四格真烘进去了（口径全文见 `docs/ops/ci-release.md` 与 `runner/Dockerfile:155`）。

**请求**：`GET /api/admin/version`（可选页码式参数 `?page=&page_size=`，§1.3；`page=1`、`page_size` 缺省 10 / 上限 100、非法值回落；越界 `page` ⇒ 空 `items` + 真实 `pagination`）。鉴权同其余 `/api/admin/*`（`requireAdmin`：无会话 `401 unauthorized`、
非 admin `403 forbidden`）；只读 ⇒ 非 GET 不落在本端点（`404 not_found`，**不新增错误码**）。

**响应** `200 application/json`：

```json
{
  "server": { "station": "0.1.69", "revision": "02fd33ec…", "builtAt": "2026-11-16T03:45:00Z", "source": "build-info" },
  "platformEngine": { "version": "0.33.0" },
  "buildInfoPath": "/app/build-info.json",
  "items": [
    { "name": "alice", "agentVersion": "0.33.0", "image": "ghcr.io/…@sha256:…",
      "provisionedAt": "2026-11-16T02:00:00.000Z", "lastHeartbeatAt": "2026-11-16T04:00:00.000Z",
      "revoked": false, "versionSource": "containers.agent_version", "snapshot": "provision" }
  ],
  "pagination": { "page": 1, "page_size": 10, "total": 1, "total_pages": 1 },
  "fdesPresent": true,
  "localBuild": false,
  "provenance": { "server": "build-info.json", "platformEngine": "build-info.json",
                  "fdes": "containers.agent_version", "fdesSnapshot": "provision" }
}
```

- 每台 FDE 列表走页码式（§1.3，issue #1213）：以 `items` + `pagination`（`page` / `page_size` / `total` / `total_pages`）返回，
  按 `fde_name ASC, id ASC` 稳定排序；`total` 是主查询之前同 WHERE 的 `COUNT(*) FROM containers`，越界 `page` 在 `COUNT(*)`
  后直接短路为空 `items` + 真实 `pagination`（不跑列表查询）。其余段（`server` / `platformEngine` / `buildInfoPath` /
  `localBuild` / `fdesPresent` / `provenance`）形状原样不变。
- **所有版本格都是字符串，缺就是字面量 `unknown`**（永不 `undefined` / 空串 / `0`）：一个看起来合法的
  假值比空值毒（`runner/lib/build-info.js` 顶部记的 `0.1.0` 事故）。
- `server.source` ∈ `build-info` | `env` | `package` | `unknown`：这一格到底从哪儿读的。镜像里应当是
  `build-info`；本地源码态是 `package`（此时 `revision`/`builtAt` 必然是 `unknown`，**那是事实**）。
  portal 侧在入口**屏蔽** `ERIX_AGENT_VERSION`（那是 provisioner 注入给 FDE 容器的旋钮，
  `portal/src/provisioner.js:281`），所以这里的引擎号不可能来自环境变量冒充（评审阻断一）。
- **`provenance.server` / `provenance.platformEngine` 是由 `source` 推导的，不是常量**（复验阻断）：
  `build-info → "build-info.json"`、`package → "package.json"`、`env → "env"`、认不出 → `"unknown"`。
  写死 `'build-info.json'` 在**本 PR 之前构建的旧 portal 镜像**上就是说谎——那份镜像里根本没有
  `build-info.json`，读取退到 `node_modules/erix-agent/package.json`，面板上的引擎号确实是它。
  ⚠ `source` 是**整次读取共用的**（`readBuildInfo()` 只出一个），所以这两格**必然同源**（同一个文件）；
  `provenance` 里 `package.json` 那一支就是「这是源码态退路 / 旧镜像，不是镜像构建产物」的显式说法。
  **有值才谈来源**（第三轮评审 nit）：`platformEngine.version` 是 `unknown` 时 `provenance.platformEngine`
  也降成 `"unknown"` —— `source` 会因为根 `package.json` 可读而置 `package`，但那份
  `node_modules/erix-agent/package.json` 可能根本不存在，此时给一个没值的格子标上来源就是冒充。
  `server` 那格不需要这道闸门（它的值就出自根 `package.json`，`source` 是 `package` 时必然读到了）。
- `buildInfoPath` = **实际去读的那条路径**（`STATION_BUILD_INFO_PATH` / `ERIX_BUILD_INFO_PATH` /
  代码入参三个旋钮都能改它，前两个是契约测试的注入点 ⇒ 「路径被改过」必须在界面上可见）。
  它只证明「读了这条路径」，**证明不了「读到了」**——读到没有看 `provenance`。`/api/health` **不带**这一格
  （公开端点不泄露部署路径，§5.1 的形状仍是 `station`/`revision`/`builtAt` 三格）。
- `localBuild` 是**顶层真布尔**（issue #643 B）：`true` = 这份 portal 构建**没身份**（`revision`
  是 `unknown` ⇒ 镜像里 `build-info.json` 没烘那一格，典型成因是本地 `docker compose build` 没传
  `STATION_REVISION`），**不能当发布件对账**（拿镜像 tag / digest 去对也对不上）。
  算法**只在服务端**（`portal/src/version-info.js#isLocalBuild`），判据是 `revision` 而**不是** `builtAt`
  （后者是另一个 ARG，它单独缺不说明这份构建没身份——拿它当判据会把真发布件报成本地构建）。
  为什么放顶层而不是塞进 `server`：`server` 那条「每一格都是字符串、缺就是 `unknown`」的不变式
  止于版本格，布尔旗标不属它（同一层的旗标先例是 `fdesPresent`）。同一句话也进了启动日志
  （`serve()` 里 `loadConfig()` 之后、`migrate()` 之前喊一条）：`docker logs station-portal
  | grep local-build`。**发布件两者都静默**——天天喊的告警等于没有告警。
  `/api/health` **不带**这一格（§5.1 的三格形状是 #586 定稿）。
- `fdesPresent:false` ⇒ 这一段**读不到**（查 `containers` 抛错），与「服务端说没有 FDE」（`fdesPresent:true`
  + 空数组）是两件事（#350 同口径）；本端点因此**始终 200**，不把面板打成 500。
- `snapshot:"provision"` 是**机器可读的口径标注**，前端据此必须渲染「provision 时快照」字样；
  标注缺失时页面说「口径未给出」，**不许默认当成快照**。

**不做**：不做用户侧（工作台）版本展示——两个引擎数并排给 FDE 看需要解释文案，那会变成第二个会漂的账；
不改 `containers.agent_version` 的写入链（只加读面），也不做「期望版本 vs 实际版本」的 canary 对账（需另开列）。

> 实现：`portal/src/version-info.js`（三格的唯一读法 + 面板聚合）、`portal/src/build-info.js`
> （`runner/lib/build-info.js#readBuildInfo()` 的镜像副本，由测试钉同步）、`portal/src/http.js`（端点转发）、
> 前端 `portal/frontend/src/lib/versionSurface.ts` + `views/AdminAboutView.vue`（`#/admin/about`）。
> 单测：`portal/test/admin-version-panel.test.js`（后端三段/鉴权/降级）、
> `portal/test/version-surface.test.js`（**三格来源锁死** + provenance 推导/路径可见 + 镜像与工作流的判据自证）、
> `portal/test/local-build-surface.test.js`（#643 B：**本地构建自曝**——判别位只认 revision、日志腿、
> 面板/端点的顶层 `localBuild`、以及 `cli.js` 的接线锁）、
> `portal/test/health-version.test.js`（§5.1 的 `version` 块）、
> `portal/frontend/src/views/AdminAboutView.spec.ts`（渲染面与不猜数；含 #643B 的三态渲染与
> 「前端不许从 revision 自己推」那条反向红线）。

**真机 e2e（issue #603）——发版部署后跑一次，它才是「镜像里烘的是哪份」的机器判据**：
单测钉的是「读法只有一条」，证不了**真机上那份镜像里到底烘了什么**。v0.1.69 那起事故（portal 烘了停在
0.1.68 的旧工作树，分裂一小时无人发现）只能由「容器内 `/app/build-info.json` ⇄ `/api/health` ⇄
`/api/admin/version` ⇄「关于」面板」四处**逐格对账**拦住 —— 就是这支脚本。

```bash
npm run test:integration:version          # API 腿（A1/A2/A3）+ 容器腿（C1 逐格对账）
E2E_UI=1 npm run test:integration:version # 再加 UI 腿：playwright 真浏览器进 #/admin/about + 截图
```

脚本：`portal/integration/version-surface-e2e.mjs`。**验的就是这台机器上活着的那套栈**（与 wp2a/wp3b/
wp5/wp6 的「起一套隔离栈」相反：新栈必然自洽，拿它验版本没有意义），所以它**不**碰 compose、
**不**进 CI（同一个理由，见 `docs/ops/ci-release.md` §6）、也**不**被根 `npm test` 收进去。
三种情况**整腿 skip 并打印原因**（`rc` 仍是 0 —— 既不静默 pass，也不把「没环境」报成产品坏了）：

| 腿 | 需要什么 | 缺了会 skip 的场合 |
|---|---|---|
| API（默认跑） | `PORTAL_URL`（缺省 `http://127.0.0.1:${PORTAL_HOST_PORT:-18080}`）连得上；`ADMIN_PASSWORD_FILE`（缺省指向冷层记录的口令文件，见 `~/projects/docs/station-dev-machine.md`，AGENTS.md §4.1）里的 `ADMIN_LOGIN`（缺省 `admin`）能**口令直通** | 栈没起 / 口令已轮换 / 这个账号开了 TOTP 或邮箱码（本脚本只会第一步） |
| 容器 | `docker` 可用（直连或本机 docker 组包装，见冷层）、`PORTAL_CONTAINER`（缺省 `station-portal`）在跑、镜像里有 `/app/build-info.json` | 没 docker；或镜像是 #586 **之前**烘的（里面根本没那个文件 —— 那正是本节说的 `source=package` 场合） |
| UI（点名才跑） | `E2E_UI=1` + `PLAYWRIGHT_CONTAINER`（缺省 `erix_station_playwright`）在跑且容器内有 `/app/node_modules/playwright` | 没点名（真浏览器要几十秒），或那个容器不在跑/没装 playwright。UI 腿用**容器里的** playwright，仓库**不**加这个依赖 |

可改的坐标（同一台机器上验别的栈）：`PORTAL_URL` / `PORTAL_HOST_PORT` / `PORTAL_CONTAINER` /
`ADMIN_LOGIN` / `ADMIN_PASSWORD_FILE` / `E2E_UI` / `E2E_UI_BASE`（缺省 `https://admin.fde.erix.vip:9443`）/
`PLAYWRIGHT_CONTAINER` / `E2E_SHOT_HOST`（截图落点，缺省 `/tmp/version-surface-e2e.png`）。
⚠ 本地 `docker compose build station-portal` 不带 `STATION_REVISION`/`STATION_BUILD_DATE` 时，
`revision`/`built_at` 就是 `unknown`（上面 compose 注释那条）—— 脚本对此**只提示不报红**（红的是
`station` 那格，以及四处**逐格不相等**）；发布路径的 unknown 由 `ci.yml` 的 portal tripwire 拦。

### 4.17 能力市场（`/api/market/*` 与 `/api/admin/market/*`，issue #595）

**一句话**：平台把技能包（bundle）发进目录，用户在页面上装/卸/启停，runner 在每次 run 启动时把
「有哪些技能」注入提示词并把停用的技能从工具面摘掉。契约全文在
`docs/design/capability-market.md`（§3 校验、§4 安装面、§5 物化、§6 runner、§7 本节的端点清单）。

真相分布（三处，各有唯一职责）：包内容与元数据在 `capability_items` / `capability_files`
（迁移 `0039`），装没装/启没启在 `fde_capability_installs`，「磁盘上有」只是这两张表的**投影**
——平台不做磁盘对账，用户手删了文件页面仍显示已装，出路是给「重新安装」（`force`，见 4.17-5）。

**两条全局形状**（与 §4.2 `/api/admin/users` 同形，前端两种都收但以这套为准）：
列表 = `{"items":[...]}`，详情 = `{"item":{...}}`；字段一律 `snake_case`。
`installed` / `enabled` 是**真布尔**（不是 `'t'/'f'`、不是 0/1）。

**鉴权**：`/api/admin/market/*` 走 `requireAdmin`（非 admin ⇒ 403）；`/api/market/*` 走 `requireSession`，
并且只作用于**当前登录用户自己的** FDE —— `fde_id` 与 `fde_name` 取自 session，**请求体里的 `fde` 一律不认**
（收了就等于任何人都能往别人家目录写文件）。账号没有 `fde_name` ⇒ `400 fde_name_required`。
用户面只见 `state='published'` 的条目。

**错误码**（`MarketError` 一处映射，`details` 里只有字段名/数字/路径，**不含包内容**）：

| code | HTTP | 触发 |
| --- | --- | --- |
| `validation_failed` | 400 | §3 任一校验不过（`details.field` / `details.reason` 点名是哪一条） |
| `capability_not_found` | 404 | slug/id 不存在；或启停时**尚未安装**（`details.reason="not_installed"`） |
| `capability_not_published` | 409 | 装一个非 `published` 的条目；或发布时当前版本没有包 |
| `capability_budget_exceeded` | 409 | 启用的技能数已达 12（`details.max_enabled` / `details.enabled_now`） |
| `capability_kind_unsupported` | 409 | `kind='mcp'` 的发布/安装（本期没有消费者，§9） |
| `capability_install_failed` | 500 | 落盘/删目录失败（`details.reason` 是 `E*` 或 `invalid_fde_name`） |

#### 4.17-1 `GET /api/market/items`

`200`：`{"items":[<用户面列表项>], "pagination":{"page":1,"page_size":10,"total":<int>,"total_pages":<int>}, "budget":{"max_enabled":12,"enabled_now":<int>}}`。
页码式（§1.3，issue #1213）：`?page=&page_size=`（`page_size` 缺省 10 / 上限 100，非法值回落；`total` 是与主查询同 WHERE 的
`state='published'` `COUNT(*)`；按 `slug ASC, id ASC` 排序；越界 `page` 在 `COUNT(*)` 后返空 `items` + 真实 `pagination`）。
列表项：`slug, kind, name, summary, version, tags[], tool_count, security_score,
installed, installed_version(null|string), enabled, when_to_use, author, license, updated_at`。
`version` 是**已发布版本**，`installed_version` 是这台 FDE 实装的版本（不相等 = 页面该给「升级」）。
列表**不取包字节**（`capability_files.content`）：50 条 × 2 MiB 会先把进程吃掉。

#### 4.17-2 `GET /api/market/items/:slug`

`200`：`{"item":{...列表项..., "description_md":"", "readme_md":"", "tools":[{"name","description"}],
"manifest":{...}, "security_warnings":[{"code","path","line","note"}], "files":[{"path","bytes"}]}}`。
`readme_md` 是 `SKILL.md` 的**正文**；包里没有这个文件时是 `""`（**不是 `null`** —— 前端把它直接喂给
markdown 渲染器，`null` 会渲染成字面量 "null"）。`slug` 形状不合法（不匹配 `^[a-z0-9][a-z0-9-]{0,63}$`）
在路径层就 `400`，不入库查一轮再报 404。

#### 4.17-3 `POST /api/market/items/:slug/install`

体（可省略）：`{"enabled":true,"force":false}`。`enabled` 缺省 = 已装过就沿用现值，否则 `true`。
`200`：`{"result":{"changed":bool,"slug","version","enabled","dir","files"|...,"idempotent":true?},
"item":<4.17-2 形状>}`。回包带 `item` 是为了让前端装完立刻把卡片翻成「已装」，不必自己拼三个字段。

判据顺序（顺序本身是契约，不是实现细节）：① 条目存在 / `kind` 可消费 / `state='published'`；
② **幂等**：同版本且非 `force` ⇒ `changed:false`，**一个字节都不写盘**（否则「用户手改过文件」与
「页面多点了一下安装」会互相打架）；③ 预算闸：只在「这次真的会让启用数 +1」时判，重复启停不受预算影响；
④ 落盘（先 `<slug>.tmp-*` 再原子替换）；⑤ 事务里落账 + 排一次物化（`capabilities.json` 要跟着变）。

审计：`user.capability_installed` / `user.capability_uninstalled` / `user.capability_enabled`，
`target=capability:<slug>`，`details` 只有 `{changed, version, enabled}`。

#### 4.17-4 `POST /api/market/items/:slug/uninstall`

无体（不带 `Content-Type` 也收：`requireJson` 只卡带体的两个动作）。`200 {"result":{"changed","slug",
"dir_removed"},"item":{...}}`。删 slug 目录 + 删一行安装账；**目录本来就不存在也是 200**
（幂等的定义是结果状态一致，不是「一定做了动作」）。只删 `<slug>/` 这一层，同级技能与 `~/.erix`
里别的东西一个字节都不碰。

#### 4.17-5 `POST /api/market/items/:slug/enabled`

体：`{"enabled":<bool>}`（必须是布尔，否则 400）。**只改 DB 一行，磁盘一律不动**——停用后目录仍在，
重新启用不必重下；从停用回到启用要过预算闸。未安装 ⇒ `404 capability_not_found`
（`details.reason="not_installed"`）。

#### 4.17-6 管理面 `/api/admin/market/*`

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/api/admin/market/items` | `GET` | `?state=draft\|published\|retired`（缺省全部；非法值 400，不静默当「没筛」）并支持页码式 `?page=&page_size=`（§1.3；缺省 10 / 上限 100；同 WHERE `COUNT(*)`；按 `slug ASC, id ASC` 排序；越界页短路为空 `items`）。响应为 `{"items":[...], "pagination":{...}}`；每项额外带 `id, state, installs`（装机数）。**不返回 content** |
| `/api/admin/market/items` | `POST` | 发布新条目（元数据 + `bundle`）⇒ `201 {"item":{...}}`。默认落 `draft`，显式 `state:"published"` 时一并写 `published_at` |
| `/api/admin/market/items/:id` | `GET` | 详情：`{"item":{...,"tools":[...],"manifest":{...},"security_warnings":[...],"files":[{"path","bytes"}]}}` |
| `/api/admin/market/items/:id` | `PUT` | 改元数据，或**带 `bundle` 出新版**（带 bundle 时 `version` 必填且必须与当前不同，否则 400） |
| `/api/admin/market/items/:id/publish` | `POST` | → `published`；当前版本没有包 ⇒ `409 capability_not_published` |
| `/api/admin/market/items/:id/retire` | `POST` | → `retired`（下架后用户面立即看不见，已装的目录不动） |

审计：`admin.capability_created` / `_updated` / `_published` / `_retired`，`target=capability:<slug>`；
`_updated` 的 `details.has_bundle` 用来区分「只改了文案」与「真出了新版」。

**bundle 的形状与上限**（§3，判据实现只在 `portal/src/market.js` 一处）：
`{"files":[{"path":"skill.mjs","content_base64":"..."}]}`；根必须有 `skill.mjs`，根只允许
`skill.mjs` / `SKILL.md`，子目录只允许 `scripts/` `references/` `assets/`；路径相对、无 `\`、
**任何** `..` 段（按段判，不是子串）、长度 ≤ 200；文件数 ≤ 50、单文件 ≤ 512 KiB、总 ≤ 2 MiB；
内容必须是规范 base64 且解出来是合法 UTF-8；`skill.mjs` 里静态取得的 `id` 字面量必须等于 `slug`；
`tools[]` 1..12、名字唯一且匹配 `^[a-z][a-z0-9_]{1,63}$`、`description` ≥ 20 字符。
`security_score` = `max(0, 100 - 10 × 命中数)`（8 条模式），**只是提示与排序依据，不是安装闸门**。

⚠ **发布路由的请求体上限是 `4 MiB`，不是 `config.maxBodyBytes`**：bundle 走 JSON + base64，
2 MiB 原文编码后约 2.75 MiB，而 `maxBodyBytes` 默认只有 64 KiB —— 沿用默认值会让 413 先于任何校验发生，
调用方拿到的是「体太大」而不是「你的包哪里不对」（§4.15 记的是同一个坑的另一半）。

### 4.18 旧 MCP 通道 —— **已退役（issue #1237 切片 5）**

> **状态：已退役。** 整条旧 MCP 通道（能力市场 `kind='mcp'` 条目、它们的 stdio/HTTP 配置、平台常驻凭据面与明文内部下发）
> 已在 issue #1237 切片 5 中连同迁移 `0065-retire-legacy-mcp.sql` 一并删除（`DELETE FROM capability_items WHERE kind='mcp'`，
> 级联清掉 `capability_params` / `capability_param_values` / `capability_files` / `fde_capability_installs`；不可逆，只能从备份恢复）。
> MCP 现在长在平台上：管理面见 **§4.26**（`/api/admin/mcp/*`），内部端点是 `GET /api/internal/mcp/servers` +
> `POST /api/internal/mcp/call`（§4.18-3），设计契约见 `docs/design/mcp-platform.md`。
> 旧契约 `docs/design/mcp-integration.md` 只作为**已被取代的历史记录**保留 —— 它**不**描述当前代码。
>
> 当前代码实际行为：
> - `POST /api/admin/market/items` 带 `kind:'mcp'` ⇒ `409 capability_kind_unsupported`；`PUT /api/admin/market/items/:id`
>   带 `kind:'mcp'` ⇒ `400 validation_failed`（`details.field='kind'`，`kind` 只认 `skill`）；对存量 `kind='mcp'` 行做发布
>   （§4.17-6）⇒ 同样 `409 capability_kind_unsupported`。
> - 随通道删除：`GET/PUT/DELETE /api/admin/mcp/credentials*`（旧形态③的平台凭据文件）、`POST /api/internal/mcp/hub/call`、
>   `POST /api/internal/mcp/tools-cache`、明文口径的 `GET /api/internal/mcp/servers`、系统指标载荷里的 `capabilities`
>   段，以及审计动作 `admin.mcp_credential_rotated` / `admin.mcp_credential_revoked` / `internal.mcp_servers_resolved` /
>   `internal.mcp_hub_call` / `capability_policy_denied`。
> - 一并消失的错误码：`capability_secret_missing`（启用闸不再解析槽值）、`capability_reason_required`、
>   `mcp_config_incomplete`、`mcp_frame_too_large`、`mcp_backoff`、`mcp_hub_closed`。
> - 技能市场保留下来的部分：配置槽声明与取值面（§4.18-2）与 `capability_*` 表。

#### 4.18-1 发布 / 编辑 `kind='mcp'` —— **已无此路径**

不再存在 `kind='mcp'` 的发布路径：`kind` 只接受 `skill`，显式 `kind:'mcp'` 新建 ⇒ `409 capability_kind_unsupported`
（更新时是 `400 validation_failed`，`details.field='kind'`）。新的 MCP 服务器走 §4.26 `POST /api/admin/mcp/servers`
（远端 Streamable HTTP），不走能力市场。历史字段集（`transport`/`command`/`args`/`url`/`reason`/`exposure`/`lifecycle`/`timeout_ms`、
`validateMcpFields`、`capability_reason_required`、`mcp_config_incomplete`）只记在已被取代的 `docs/design/mcp-integration.md` 里。

#### 4.18-2 配置槽 —— **只写不读**（保留，仅技能条目）

| Endpoint | Method | Notes |
| --- | --- | --- |
| `/api/admin/market/items/:id/secrets` | `GET` | 槽位元数据（**响应里没有任何字段带值**，连长度都没有） |
| `/api/admin/market/items/:id/secrets` | `PUT` | 写 / 删值（`null` = 删除）⇒ 200 回新的槽位元数据 |

```jsonc
// GET 响应
{ "item": { "id": "…", "slug": "my-skill", "slots": [
  { "name": "API_BASE", "kind": "config", "inject": "context", "required": true,
    "description": "…", "has_value": true, "updated_at": "…", "updated_by": "…",
    "fde_overrides": [ { "fde_id": "<uuid>", "updated_at": "…" } ] } ] } }
// PUT 请求体
{ "scope": "global" | "fde", "fde_id": "<uuid，scope=fde 时必填>",
  "values": { "API_BASE": "一个明文值", "OTHER": null } }
```

- 技能槽位只允许 `inject:'context'`（`portal/src/market.js` 的 `validateSlots`），所以 `env` / `header` 目标与 `secret`
  槽位组合只属于旧的 `kind='mcp'` 条目，今天通过 API 已经走不到；`capability_params` / `capability_param_values` 上的
  库级 `CHECK` 一字未改（历史遗留）。
- **存储是明文**（`capability_param_values.value_plain`，迁移 `0042`）：v2 的 AES-256-GCM 方案已撤销，
  理由见 `docs/design/mcp-integration.md` §3.1 —— 一句话「portal 与库同机 ⇒ 加密只挡得住单点脱库，挡不住宿主机失陷，
  代价是多一个要守的变量 + 换密钥后全部重填」。
- 空串**不允许**（语义与「没设」分不开）⇒ `400 capability_slot_invalid`；要删就传 `null`。
  单个值上限 1024 字符（凭据不该更长，超过了几乎一定是贴错了）。
- 解析优先级：**fde 覆盖 global**；解析不出来的值算「没设」。
- `scope` 非法是干脆的 `400 validation_failed`（`details.field='scope'`）—— 绝不静默当 `global`。
- 审计：`admin.capability_secrets_updated`，`details` 只有 `{scope, fde_id, names[], changed}`，**没有值**。

#### 4.18-2b 平台常驻凭据面 —— **已退役（issue #1237 切片 5）**

旧的 `/api/admin/mcp/credentials` 与 `/api/admin/mcp/credentials/:slug/:slot`（平台凭据文件 `<credsDir>/<slug>.<slot>`、
`MCP_CREDS_DIR`、审计 `admin.mcp_credential_rotated` / `admin.mcp_credential_revoked`）已随旧通道删除。
平台 MCP 服务器的参数现在是**请求头**，走 §4.26 `POST` / `PUT /api/admin/mcp/servers/:id`（issue #1250：
再也没有逐条凭据的端点；标了 `sensitive` 的行保留只写不读红线——任何响应都不返回它的值）。

#### 4.18-3 内部通道（只给 agentd，worker 拿不到）

| Endpoint | Method | Notes |
| --- | --- | --- |
| `/api/internal/mcp/servers` | `GET` | issue #1237 切片 2a-2：MCP 平台的**授权清单**。只返回容器所有者所属角色**被授权**且过启用闸（`enabled` + `last_check_ok` + `tools_cache` 非空；issue #1250 去掉了「每个 `required` 凭据都有值」这一条——请求头恒有值），形状 `{"servers":[{id,mark,name,description,tools:[{name,description,inputSchema}]}]}`，按 `mark` 排序；`tools` 按授权的 `tools` 过滤（`null` = 全部工具）。**没有 `url`、没有请求头、没有 `missing` 列表**（`no-store`）。没有 `role_id` 的用户拿到 `{"servers":[]}` |
| `/api/internal/mcp/call` | `POST` | issue #1237 切片 2a-2：MCP 平台代容器打一次远端 Streamable HTTP `tools/call`。请求体 `{"mark","tool","args"}`；授权**fail-closed**（`not_found` / `disabled` / `not_ready` / `not_granted`）⇒ `403 {"ok":false,"error":{"code":"mcp_policy_denied","reason":"…"}}`，**零上游请求**，审计 `mcp_policy_denied` `{fde, mark, tool, reason}`（**绝不记 `args`**）；成功 ⇒ `200 {"ok":true,"result":{content,isError?,structuredContent?}}`；上游失败 ⇒ `502`（`error.code` 为 `mcp_call_timeout` 时 `504`）`{"ok":false,"error":{"code","message"}}`。每次放行调用或上游失败都写一行 `mcp_call_logs`（`kind='call'`、user/role 快照、完整请求/响应文本、`no-store`） |

```jsonc
// GET /api/internal/mcp/servers
{ "servers": [ { "id": "<uuid>", "mark": "erix-search", "name": "Erix Search",
                 "description": "…",
                 "tools": [ { "name": "search", "description": "…", "inputSchema": { … } } ] } ] }
```

- **明文下发已经消失**：不再有把槽值或 `~/.erix/mcp.json` 交给容器的端点 —— 凭据留在平台，由平台自己打上游
  （`POST /api/internal/mcp/call`）。
- `POST /api/internal/mcp/tools-cache` 与 `POST /api/internal/mcp/hub/call` 已删除；工具目录现在存在
  `mcp_servers.tools_cache`，由 `POST /api/admin/mcp/servers/:id/refresh-tools`（或 `POST …/test`）写入。
- 鉴权：容器级 token（`X-Station-Token`，与其余 `/api/internal/*` 端点同一套中间件）；
  **身份只从 token 推**，query/body 一律不许指定。
- 审计：只剩 `mcp_policy_denied`（`details` 为 `{fde, mark, tool, reason}`）—— 旧的 `internal.mcp_servers_resolved` /
  `internal.mcp_hub_call` / `capability_policy_denied` 已随通道退役。调用与结果进 `mcp_call_logs`，不进审计。

#### 4.18-4 用户面今天还带什么

- `GET /api/market/items` / `GET /api/market/items/:slug` 的条目仍带 `exposure` / `reason` / `transport` /
  `secrets_ready` 四个键（为了兼容），但它们是**历史形状**：技能条目的 manifest 里没有这几格，所以前三个恒为 `null`，
  `secrets_ready` 也不再计算。列表 `budget` 只剩 `{max_enabled, enabled_now}` —— 预算里的 MCP 那条线已随通道删除。
- **启用闸不再解析槽值**：`POST /api/market/items/:slug/enabled` 只查安装行与预算
  （`capability_budget_exceeded`、`capability_not_found` 且 `reason:"not_installed"`）；`409 capability_secret_missing` 已删除。
- `install` 写 `fde_capability_installs`，返回 `{changed, slug, version, enabled, files, snapshot}`（幂等命中回
  `idempotent:true`，只有 `enabled` 变化时回 `disk:"untouched"`）。物化只产出一份产物：`~/.erix/capabilities.json`
  （`{version:1, skills:[…]}`）；**不再写 `~/.erix/mcp.json`**。

### 4.19 管理台提示词面板（`/api/admin/prompts`，issue #596 片 A）

**一句话**：平台对模型说的三段文本（`~/AGENTS.md` 的**整段覆写**、
**会话标题的 system**、**进度教练判官的 system**）从「改 `portal/src/materializer.js` + 重建 station-portal 镜像」变成
「管理台改一行 ⇒ 下一次 run / 下一次改名 / 下一次判定生效」。真相在 `platform_prompts`（迁移 `0043` + `0059`，单行表）。
契约（含为什么这么设计）就是本节：§4.19-1（读侧）、§4.19-2（写侧）、§4.19-3（渲染与字节闸）、§4.19-4（生效时机）、§4.19-5（「真正生效的那份文本」）。这块当初出自的那份带日期设计稿（issue #596 A 片，2026-11-16）已消化进上述各节并删除。

**`""` 就是「跟随内置」**（三列同语义，DB 里不出现 `NULL`）：读侧因此**不需要**区分「没配」与
「配了空」，`isDefault` 判据只有一条（`text === ''`）。整段覆写取空串 = **不要覆写** —— 没有
「覆写成一份空文档」这种配置（标识行由代码追加，文件永远不为空）。**库里故意不写长度 CHECK** —— 分层是迁移 0036 立下的那一套：物理上的荒谬归 DB 挡，产品可接受的区间是策略、由**写侧**挡（§4.19-2）。`updated_by` 是 uuid 但**故意不建外键**（迁移 `0043`：管理员那行被停用或删掉，不许把配置一起带走）。


| 块 | DB 列 | 落点 | 生效时机 |
|---|---|---|---|
| 平台约定整段覆写 | `agents_md_override` | 替换 `renderHomeAgentsMd()` 的正文主体（标识行仍由代码追加）| 同上 |
| 会话标题提示词 | `title_prompt` | `title-llm.js` 发请求时的 system | 保存 ⇒ **下一次改名**（手工「AI 改名」与自动改名同一条解析路径）|
| 教练判官提示词 | `coach_judge_prompt` | `coach-judge.js#judgeOnce` 发给判官的 system | 保存 ⇒ **下一次判定**（每拍现读，读不到回落内置）|

与 §4.15 同口径**不缓存**：claim 注入（工位约定）与改名每次现读那一行 ⇒ 保存即生效，写侧也不需要 `invalidate()`
（没东西可失效）。表不存在 / 读失败 / 读超时 ⇒ **回落内置**（`reason` 见下），**永不 500**：
配置面坏了不能让 claim 注入与改名挂掉。

#### 4.19-1 `GET /api/admin/prompts`

`200`（**表不存在 / DB 读失败 / 读超时也是 200**）：

```jsonc
{
  "agentsMd":    { "override": "", "isOverridden": false, "isDefault": true,
                   "templateBytes": 9021, "effectiveBytes": 9021, "effectiveText": "# FDE 工位约定\n…",
                   "maxBytes": null, "bodyTokens": 4180, "templateTokens": 4180, "renderedLimitTokens": 16384 },
  "titlePrompt": { "text": "", "isDefault": true, "defaultText": "<内置 TITLE_SYSTEM_PROMPT>",
                   "maxBytes": 2000, "bytes": 0 },
"coachJudgePrompt": { "text": "", "isDefault": true, "defaultText": "<内置 JUDGE_SYSTEM_PROMPT>",
                        "maxBytes": 4000, "bytes": 0 },
  "readonly":    [ { "key": "runnerSystemPrompt" }, { "key": "childSystemPrompt" },
                   { "key": "toolDescriptions" }, { "key": "engineNotices" } ],
  "updatedAt": null, "updatedBy": null, "reason": "no_row"
}
```

⚠ 例子里的 `no_row` 是「表不存在 / 一行都没有」那一档。已部署库上更常见的形态是「行在、但没人
存过」（迁移 0043 种的那一行）：那一档 `reason` 是 `null`，而 `updatedAt` / `updatedBy` **仍按
「从未保存过」报 `null`/`null`**。理由：种行走 `INSERT … ON CONFLICT DO NOTHING`，而
`updated_at` 是 `timestamptz NOT NULL DEFAULT now()` ⇒ 全新库上那一列**有值**（迁移跑过的那一刻），
`updated_by` 才是 NULL。只看 `updated_at` 就等于让界面宣称一个管理员从没做过的「最后保存」，
所以「从未保存」的定义定在**没有写者**上（判据 `P14`；不在迁移里动 `updated_at`，那会牵动已部署库）。

**那一行为什么要种** [measured：`deploy/migrations/0043-platform-prompts.sql`]：`SAVE_SQL` 靠 `FOR UPDATE` 锁那一行（`portal/src/platform-prompts.js:229`），而**表里没有行时它什么都锁不到**。不种这一行，头两次并发保存都从空快照派生「其余列」，各自把对方刚写的值直接刷回 `''`（丢更新），审计的 `previous_*` 也就记成空串而不是紧邻的前一个值。把行种出来，`FOR UPDATE` 就永远有锁可拿。⚠ 读侧仍必须能面对「一行都没有」（手工 `TRUNCATE`、从别处搬来的库）⇒ 回落内置那条路径不许删。

⚠ 例子里的 `9021` 只是「今天这一份内置模板按 `example` 渲染出来的字节数」，**不是契约值** ——
模板一改它就变（内置模板的真相在 `materializer.js`，红线是它全文零端口数字、零伞域字面量）。


| 键 | 语义 |
|---|---|
| `agentsMd.override` / `titlePrompt.text` | DB 里的当前值（`""` = 跟随内置）。读侧**不做长度校验**：手工 `UPDATE` 进来的超长值**照用**（换成内置会让管理台显示的和实际生效的对不上）|
| `coachJudgePrompt.text` | 判官 system 的 DB 值（`""` = 跟随内置 `JUDGE_SYSTEM_PROMPT`，#1162）。读侧同样不做长度校验 |
| `*.isDefault` | 该格是否在跟随内置（`= (text === '')`）—— 「来源」不许靠 UI 猜 |
| `agentsMd.isOverridden` | `override !== ''`。页面要显式标「已偏离内置模板」并给「恢复内置」按钮 |
| `agentsMd.templateBytes` / `effectiveBytes` | 都是**按固定示例工位名 `example` 渲染的整份文件字节数**：默认态下逐数相同，覆写后的差值就是净变化。⚠ 这是**预览**口径；**写侧闸不是这个名**，见 §4.19-3 |
| `agentsMd.effectiveText` | 同一份「现在生效的全文」，用固定示例名 `example` 渲染 ⇒ **零时间戳、零 run id**（页面要能对比文本、测试要能断言；这份文本会进模型请求的 system 位，动态量会让 prompt 缓存整条失效）|
| `*.maxBytes` | 该格的**写侧**字节上限（覆写格为 `null`：唯一上限是 token 闸；标题提示词 2000；教练判官 4000）。DB 里没有 CHECK，这里才是闸 |
| `agentsMd.bodyTokens` | **当前真正会被注入那段正文**（`override || 内置模板`）的 **token** 数，用 `erix-agent` 里**引擎自己那份** `estimateTokens` 估（中文 1.5 tok/字、非中文 3.5 字/tok、×1.15、向上取整）。管理台把这个数对着 `renderedLimitTokens` 显示（#1153） |
| `agentsMd.templateTokens` | 内置模板的**最坏情况 token 数**（中 / 英取大，中 ≈ 4180 > 英 ≈ 3019）—— `override` 为空时写侧闸就按它计（唯一真相：`portal/src/materializer.js` 的 `agentsMdTemplateWorstTokens()`） |
| `agentsMd.renderedLimitTokens` | 写侧对**注入正文**的 **token** 上限 = `16384`。⚠ **不再等于** `runner/lib/agents-md.js` 里的 `AGENTS_MD_MAX_FILE_BYTES`（那仍是盘上工程 `AGENTS.md` 的**字节**上限，本单不动）——两个 16384 只是数字巧合、量纲不同；判据 `P9` 现在检查它们各自守**不同的面**，不再做跨包等值 |
| `titlePrompt.defaultText` | 内置 `TITLE_SYSTEM_PROMPT` 全文（`""` 时实际发出去的就是它）|
| `coachJudgePrompt.isDefault` / `defaultText` | 判官格是否在跟随内置 / 内置 `JUDGE_SYSTEM_PROMPT` 全文（**只开放 system，不含**末行输出契约 `COACH_VERDICT`，#1162）|
| `readonly[]` | 第一期**不开放在线覆写**的那 4 条，**只给 `key`**：portal 镜像不含 `runner/`（`portal/Dockerfile` 只 `COPY portal/ portal/`），运行时读不到 ⇒ 显示全文就是撒谎。中文说明在前端 i18n（zh + en）|
| `updatedAt` / `updatedBy` | 最后一次保存的时间与操作人；「从未保存过」（= `updated_by IS NULL`，即**没有写者**，而不是「没有那一行」）⇒ 两个字段一起 `null`；见上面那条注记与判据 `P14` |

⚠ **写侧上限按 token 算，不是字节**（261214-26 / #1153）：`renderedLimitTokens = 16384`，用引擎同一个估算器
（`erix-agent` 的 `estimateTokens`）数**注入正文** = `override || 内置模板`（内置模板取中/英里**更大**的那份——
每个工位的模板语言跟它的属主）。标识行**不进**注入正文，也不进这道闸。
⚠ **闸按 `{{language}}` 的最坏情况计（#1182）**：`{{language}}` 的替换发生在**claim 时**（`internal.js`），所以**未渲染的原文**会低估——缺省 / 非法 locale 时每处 `{{language}}`（12 字节）会长成 `跟随用户消息的语言`（27 字节）。闸因此按 `estimateTokens(languageTokenWorstCase(override))` 计——每处 `{{language}}` 先换成那句最长兜底值再数（`agentsMdGateWorstTokens`，`portal/src/materializer.js`；最长值与 `languageDisplayName` 兜底值同源，见 `language-token.js` 的 `languageTokenWorstCase`）。原文装得下、渲染后装不下的覆写现在会被 `400` 拒且**不落库**。DTO 的 `bodyTokens` 展示仍是**未渲染**口径（`agentsMdGateRenderTokens`）——展示与闸是两件事。
`templateBytes` / `effectiveBytes` / `effectiveText` 仍是按固定示例工位名 `example` 渲染的字节预览，**只供展示、
不是闸**；以 `PUT` 返回的 `details`（`rendered_tokens` / `render_limit_tokens`）为准。

| `reason` | `null`（DB 生效）/ `no_row`（未配置）/ `read_failed`（表缺失或 DB 抛错）/ `read_timeout`（查询发出去但 `PLATFORM_PROMPTS_READ_TIMEOUT_MS` 内没回）。三种回落**两两可区分**：把「DB 卡住」说成「管理台还没配过」会让值班去配一个值，而真故障在连接上 |

#### 4.19-2 `PUT /api/admin/prompts/{agents-md,title-prompt,coach-judge-prompt,engine-judge-system,engine-judge-intro,engine-judge-instruction,engine-judge-direction,engine-judge-appendix,summarizer-system,summarizer-prompt-guide}`

##### 引擎判官（5 格）与摘要器（2 格）——分组 DTO（#1177 片 A，迁移 `0061-engine-prompts.sql`）

GET DTO 在 `titlePrompt` / `coachJudgePrompt` 旁边带两个**分组对象**。每一格的形状与 `titlePrompt` 一致（`text` / `isDefault` / `defaultText` / `maxBytes` / `bytes`），但 **`defaultText` 恒为 `null`**：这七格的内置文本真身在 `erix-agent` 依赖里，portal **故意不复制一份**进 DTO（那是依赖一升级就漂的第二个真相）。故 `""` 就是「跟随内置」，`isDefault` 是唯一的判据。

- `engineJudgePrompt`——含五格的对象：`system`、`intro`、`instruction`、`direction`、`appendix`（列 `engine_judge_prompt_system` / `_intro` / `_instruction` / `_direction` / `_appendix`）。
- `summarizerPrompt`——含两格的对象：`system`、`promptGuide`（列 `summarizer_prompt_system` / `summarizer_prompt_guide`）。

每一格由自己的 `PUT` 端点写（上面标题里的七个 slug），请求体 `{text}` 与 `title-prompt` 逐字一样；`""` = 跟随内置，超 `ENGINE_PROMPT_FIELD_MAX_BYTES`（2000）字节 ⇒ `400 validation_failed` 且 `details={field:'text', max_bytes:2000}`、**一格不落库**——与 `title` / `coach-judge` 超限同形。七格共用**同一条**写路径（那条 `FOR UPDATE → 写 → 审计` 的单条语句，见 §4.19-2/P8）；都不物化，故 `materializeEnqueued` 恒 `0`。下发在读侧完成：`resolveEnginePrompts` 渲染每个非空值（顺带做下面那条 `{{language}}` 替换），`assembleTicket`（`internal.js`）把它们作为 `engine_prompts` 放进 claim ticket，runner worker 消费。

**管理台本身（#1177 片 D，就是这一页）**：面板渲染**十格**可编辑——上面那三条 portal 自己的，加上这七格——并按各自标题分组（引擎判官 5 段 / 摘要器 2 段）。因为 `defaultText` 是 `null`，这七格**不给「填入默认值」按钮**（给了就是谎称 portal 知道引擎内置长什么样）；取而代之的是一句「跟随引擎内置」，而空串仍是唯一确定的「跟随」信号——`null` 与 `""` 是两件事，界面把它们分开说。每格都保留实时字节计数与超限提示，且服务端仍是那道闸：`400` 只把那一格的输入框标红，草稿仍可改。保存往那一格自己的 slug 发 `{"text": …}`，并用响应 DTO 回填草稿；七格都不物化 ⇒ 面板对它们**不显示** `materializeEnqueued` 那一行（在那里说「已保存，但物化未通知」就是谎话）。面板只提「正文里可以写 `{{language}}`」，自己不展开它——替换发生在认领那一刻（见下面 `{{language}}` 那一小节：`zh-CN` ⇒ 中文、`en` ⇒ English、没设语言 ⇒ 跟随用户消息的语言）。

##### `{{language}}` 占位符（#1177 片 A，`portal/src/language-token.js`）

任何可配提示词正文都能写一个字面占位符 `{{language}}`；渲染时按**当前用户 / 属主的账号语言**替换成一句话。三档替换值（`languageDisplayName`，严格白名单，脏值 / `null` 绝不瞎猜）：

- `zh-CN` ⇒ `中文`
- `en` ⇒ `English`
- 其他（含 `null` / `undefined` / 脏值 / 非字符串）⇒ `跟随用户消息的语言`

`renderLanguageToken` 对**不含占位符**的文本返回**逐字节相同**的字符串，故既有提示词零影响。替换发生在**三个**渲染点：

1. **平台约定正文**——`internal.js` 在 claim 时把 `eff.body` 放进 ticket 之前（按**容器属主**语言替换）。
2. **会话标题提示词**——`platform-prompts.js` 的 `resolveEffectiveTitlePrompt`；覆写分支现在也读 locale（故管理员自己的覆写也能写 `{{language}}`）。
3. **教练判官**——`coach-loop.js` 默认 judge：先渲染 `systemPrompt`，再追加 `coachJudgeLocaleSection`（这个顺序是承重的）。

引擎判官的 5 格与摘要器的 2 格由 portal 在读侧渲染（第四个渲染点）：`resolveEnginePrompts` 对每个非空值跑 `renderLanguageToken`，`engine_prompts` 随后进 claim ticket。

```
PUT /api/admin/prompts/agents-md
Content-Type: application/json

{"text": "- 收工前必须跑 npm run smoke。"}
```

| HTTP | 体 | 何时 |
|---|---|---|
| `200` | **完整 GET DTO**（出自 `RETURNING` ⇒ 回的是落库那份，不回显输入）+ `materializeEnqueued: <条数>` | 保存成功 |
| `400` | `validation_failed` + `details={field:'text', max_bytes}` | `text` 不是字符串 / 键缺席 / `null` / **只含空白**（trim 后为空但不是 `""`）/ 越界 ⇒ **不落库**（#1182：这种值本可以保存下去、却让后续每个 run 启动期报错，因为引擎与摘要器旋钮的校验都拒 `value.trim() === ''`）|
| `400` | `validation_failed` + `details={field:'body'}` | 请求体不是 JSON 对象（`"just a string"`、`42`、`[]`）|
| `400` | `validation_failed` + `details={field:'text', max_bytes, rendered_tokens, render_limit_tokens}` | **注入正文超 token 上限**：`override || 模板` > `render_limit_tokens`（16384 tokens），按 `{{language}}` **最坏情况展开后**计（见 §4.19-3）⇒ **一条写语句都不发** |
| `403` | `forbidden` | 非管理员 |
| `405` | `method_not_allowed` | `PUT` 之外的方法 |
| `429` | `rate_limited` + `Retry-After` 头（`retryable:true`） | **保存过于频繁**（#664）：按「操作者 + 端点」限流，超阈值 ⇒ **一条写语句都不发** |
| `500` | `internal` | 写了却没审计（有人把审计从那条语句里拆出去了）／数据库拒了这条语句（约束、表缺失、连接断）——后者的 message 是**静态串**，原因只进 portal 日志（不打 SQL 与参数值）⇒ 表名/列名/约束名不出现在响应里（判据 `P15`）|

⚠ **不新增错误码**：这一节的全部失败都是既有的 `validation_failed` / `forbidden` /
`method_not_allowed` / `internal` / `rate_limited`（`details.field` 负责说清是哪一格）。

**只含空白的 `text` 被拒（#1182）**：`trim()` 后为空但不是 `""` 的 `text`（如 `"   "`、`"\n"`）返回
`400 validation_failed` 且 `details={field:'text', max_bytes}`、**一条写语句都不发**——这种值能过「是字符串 + 不超字节」，
但下游每个校验（`erix-agent` orchestrator / assembly-validators，以及 `runner/lib/compact-knobs.js` 的 `collectSummarizerPromptProblems`）
都按 `value.trim() === ''` 拒，落库会让后续每个 run 在启动期抛错。`""` 仍合法（= 跟随内置）。

**限流（#664）**：三条 `PUT` 各挂一个 `createRateLimiter`（口径照登录 / `mailtest` / `tls*`）；
只读的那条 `GET /api/admin/prompts` **不限流**。限的是**成功保存**（`createRateLimiter` 只有
`recordFailure` 一个计数入口）——越界 / 形状错的 `400` 没有扇出，**不计入、不烧配额**。
键 = `platformPrompt:<端点 slug>:<操作者 id>` ⇒ **三个端点各自独立计数**，不同管理员互不影响。

超阈的响应形状（与登录 / `mailtest` 同一个 429 信封）：

```json
{ "error": { "code": "rate_limited", "message": "提示词保存过于频繁，请稍后再试", "retryable": true } }
```

配 `Retry-After: <秒>` 响应头。阈值默认 **30 次成功保存 / (操作者 + 端点) / 60 分钟窗口**，
触顶封禁 60 分钟（`blockMs`）；`config.platformPromptsRateLimit.{maxFailures,windowMs,blockMs,maxEntries}`
可覆盖（非 env 旋钮，同 `mailTestRateLimit` / `tlsUploadRateLimit` 那档：只在代码里给默认，未接 env）。
阈值的依据（写进 `http.js` 注释）：一次保存给**全部启用中的工位**（谓词
`fde_name IS NOT NULL AND status IN ('active','awaiting_credential')`）各入队一条物化 + 一行审计，
消费侧 latest-wins 只合并「真重写」不合并入队写放大，故在源头钳；30 留 ≥3× 人手编辑余量，
且与既有登录类限流同量级（login 5 / mailTest 5 / tlsUpload 10 / tlsInspect 120 之间）。

#### 4.19-3 渲染规则与那条硬闸（为什么「保存成功」还不够）

```
正文主体 = override !== '' ? override : 内置模板正文
标识行   = （FDE 标识：<fdeName>）      ← 两种模式下都由**代码**追加，永远是最后一行、不可编辑
```

（261214-31：追加段 `agents_md_addendum` 已退役 —— 它早已不进注入正文，管理台与写侧端点一并删除；DB 列保留不动。）
内置模板本身受既有红线约束（零端口数字、零伞域字面量），
`portal/test/materializer.test.js` 对**默认渲染**的断言一条都没改（「不传新入参时输出逐字节等于
本单之前 ⇒ 物化幂等，sha 不变 ⇒ 不重写文件」这两个说法由该文件那 8 条 `renderHomeAgentsMd：…`
既有断言加上本单的 `P1` 承担；**这里不写 `M` 字头的那个号** —— 它在本仓已被
`materializer.test.js:750` 占用，见本节末尾那条注记）。

**token 闸是必须的，不是锦上添花**：注入正文会进每条 run 的 system prompt，超了会撑爆模型上下文预算。
（261214-26：上限现在是 16384 **tokens** 不是 16 KiB 字节；单位是**注入正文**本身 —— 标识行已经不再注入。）
闸在**两处**（不是冗余）：

| 位置 | 拦什么 | 形态 |
|---|---|---|
| JS 预闸（写**之前**）| 常态超限 | 算**本次要写的值**的 token 数，按它的 **`{{language}}` 最坏情况渲染**（`agentsMdGateWorstTokens`，见下；只有写 `agents_md_override` 会改变注入正文；写别的字段 ⇒ 闸值 0，不读库 ⇒ **没有 TOCTOU**）⇒ 超了直接 400，**一条写语句都不发**（判据 `P6`）|
| SQL 闸（同一条语句里）| 纵深 | `INSERT … SELECT … WHERE rendered_tokens <= $5`（token 数由 JS 算好当参数送进去——SQL 算不了 token）⇒ 超限就喂给 INSERT 0 行，**一格没写、审计零行**，JS 侧据 `written = 0` 报同一个 400 |

两条闸报出的 `details` 逐字同形（常量由 JS 当参数送进 SQL，SQL 里不抄数字）。

- **SQL 侧**：`P6b-db`（`portal/integration/platform-prompts-db.mjs`）在真 PostgreSQL 上把 `SAVE_SQL` 跑一遍，
  钉超限那档 `written = 0`、审计零行、一格没写，以及 token 参数的透传。
- **SQL 侧的「形状」**（常驻，在 `npm test` 里）由 `P6c`（`portal/test/platform-prompts.test.js`）钉：
  对 `SAVE_SQL` 的文本做片段级断言 —— `gate` 里不许再出现 `octet_length` 字节算术，比较必须走传入的 token 参数
  （`$4` 对 `$5`），失败信息逐条点名；常驻反向自证把退化式喂回去，各自判红。

⚠ **限制（必须知道）**：`P6b-db` **不在 `npm test` 里** —— `npm test` 是裸 `node --test`，而
`portal/integration/` 下的文件叫 `*.mjs`，不匹配它的测试文件名规则；CI 也没有 PostgreSQL 步骤。
跑它得自己起一个专用临时库：`TEST_DATABASE_URL=… npm run test:integration:prompts`。
后果：SQL 侧那段算术被改坏（比如把 `$4::bigint AS rendered_tokens` 换成写死的数字）在
默认流水线上**测不出来** —— 拦下超限的是 JS 预闸（判据 `P6` / `P13` 都只跑假池，假池不执行 SQL），
`npm test` 照样全绿，只有 `P6b-db` 会红而它不在这条流水线上。（评审 R8 之后补一句：这一类
「**退化式**」现在由常驻的 `P6c` 在 `npm test` 里拦住；上面那句限制对「形状对而值不对」仍然成立。）

⚠ **闸里的标识行按最坏情况算，不按示例名算**（评审 F2）：标识行是 `（FDE 标识：<fdeName>）`，而保存时
不知道这份文件会渲染给哪些工位（全部启用中的都要重物化），所以预算取**最长合法工位名**：
长度从 `projects.js` 的 `FDE_NAME_RE` 单一真相导出（`FDE_NAME_MAX_LEN`，现算不抄 `63`；那个字符集
只有 ASCII `[a-z0-9-]` ⇒ 字符数 ≡ 字节数）。拿 `example`（7 字符）卡 16 KiB 会放进一批「今天没超、
下一个长名工位一渲染就超」的输入，而超那一档的后果正是上面那句**静默截断** —— 写侧闸存在的理由
就是它，不能自己留一个 56 字节的洞。
**两份名字各自服务一件事**：写侧闸用最长合法名（`materializer.js#agentsMdGateRenderBudget`），
DTO 的 `effectiveText` / `templateBytes` 仍用 `example`（那是给人看的预览，要短要好看）。
判据：`P13`（造一组「示例名装得下、最坏名装不下」的输入 ⇒ 必须 400 且一格不写，并钉 SQL 送参里
那份标识行字节就是最坏情况那一份）。

**内置默认文本是双语的（issue #1008，方案 A）** [measured]：

- `AGENTS_MD_TEMPLATE_BODY`、`TITLE_SYSTEM_PROMPT` 各有一份英文件（`AGENTS_MD_TEMPLATE_BODY_EN` 在 `portal/src/materializer.js`、`TITLE_SYSTEM_PROMPT_EN` 在 `portal/src/title-llm.js`），中文原件**一个字节都不动**。管理员的 override **逐字节照搬** —— 只有一个例外：覆写正文里含 `{{language}}` 时，该占位符在渲染时按属主语言替换（`~/AGENTS.md` 注入在 claim 时、会话标题在 `resolveEffectiveTitlePrompt` 里）；不含占位符的覆写不参与任何语言加工（`override !== ''` 且正文无占位符时连 locale 都不查，#1182）。
- **语言怎么选**：`~/AGENTS.md` 那一份跟**工位属主**的 `users.locale`（按 `fde_name` 查，`portal/src/platform-prompts.js:360`）；会话标题的 system prompt 跟**会话属主**的 `users.locale`（`title-llm.js#titleSystemPromptFor`，`portal/src/title-llm.js:71`）。取值一律过 `normalizeUserLocale()`，**`null` / 脏值 / 查不到 / 读失败 ⇒ `zh-CN`**（= 那张单之前的逐字节行为，这也是它既有判据一条都不用改的原因）。管理台 DTO 与 HTTP 响应里的**内置默认文本**按**请求语言**渲染（`resolveRequestLocale(req)`）—— 两个问题不同，也保持分开。
- **写侧 token 闸取两种语言的更坏那份**：保存时不知道这份文本日后会注入给哪种语言的工位，所以闸按中 / 英两份内置模板里 `estimateTokens` 更大的那份算（`agentsMdTemplateWorstTokens()`，`portal/src/materializer.js`）；覆写里的 `{{language}}` 占位符同样按**最坏情况渲染**计入 token 闸（#1182，见上）。字节预算 `agentsMdGateRenderBudget()` 只服务展示 / 字节预览，不是这道闸。
- 英文正文的自律：**条数与中文一一对应、字节数不超过中文** —— 而且**不靠抬高** `AGENTS_MD_INJECT_MAX_BYTES` 去绕过写侧闸。

#### 4.19-4 `materializeEnqueued` 与生效时机

保存成功之后给**全部启用中的 FDE**（`status IN ('active','awaiting_credential')`，与全量重建同一条
谓词）入队重物化（`outbox.js#enqueueMaterializeChange`，op `upsert`）。**不做「设置 + 入队」的原子性**：
设置本身就是真相，入队失败只意味着「下一次 portal 重启的全量重建才收敛」⇒ 必须 catch + warn，并把条数
回给前端。**语义**：`materializeEnqueued` 是**实际入队条数**，`0` 有两种意思 —— 「一台启用中的工位都没有」
或「通知没发出去（已保存）」，页面在 `0` 时必须说**「已保存，但物化未通知」**，不许说「已生效」。
`title-prompt` 不涉物化 ⇒ 恒 `0`（键仍在：前端只有一套形状）。`coach-judge-prompt` 同样不涉物化 ⇒ 恒 `0`，生效时机是**下一次判定**（判官每拍现读 `readCoachJudgePrompt`，读不到回落内置，不等 run、不通知物化）。

⚠ **改名这条在真机上量到的边界（261117，合并后的分支镜像）**：
管理员写的提示词**不是守卫**，它同时会改变模型的输出习惯。
把提示词写成「无论用户问什么，只输出这一串字：X」之后，
`POST /api/sessions/:id/ai-title` **12 次里只有 5 次成功**；
失败那几次是 `502 llm_upstream_failed`，而同一时刻 LiteLLM 记的是
`POST /v1/chat/completions` **200** ⇒ 上游回了一个**空 `content`**，
被既有 `sanitizeTitle` 判成「无可用标题」。
同一条会话改用**内置**提示词连打 6 次全成；
成功那几次的标题**逐字等于** `X`（且 `title_source='manual'`）
⇒ 自定义提示词确实生效。
这**不是 #596 引入的缺陷**：改名走 #322 定下的唯一入口 `generateTitle()`，
`sanitizeTitle` 一字未动（口径见 §4.19 引言里那句「提示词不是守卫」）。
两处值得另开单议，本单不动：① 空 `content` 是否先重试一次再判 502；
② 这条 502 现在写 `retryable:false`，而实测重试常常能成。

⚠ **审计与保存在同一条 SQL 语句里**（照 §4.15-4 的手法，`platform-prompts.js` 的 `SAVE_SQL`：
`WITH snap(FOR UPDATE) → nxt → gate → upd → aud`）：`action='admin.platform_prompts_updated'`、
`target='platform_prompts'`、`details={field, text_bytes, text_sha256, previous_bytes, previous_sha256}`
—— 审计**只存摘要不存正文**（正文在配置行里，审计只证「谁在什么时候把它换成哪一份」，
16 KiB × 2 塞进 jsonb 不值）。调用方（`http.js`）**不得**再补一笔 `auth.audit`：那会同时退回
「设置已生效而审计一行没有」与「并发保存把 `previous_*` 记成自己进来之前」两个窗口，并多写一条审计行。

> 实现：`portal/src/platform-prompts.js`（读侧 + 写侧 + 两道渲染闸 + 读超时 + 保存与审计的同一条 CTE +
> 入队通知）、`portal/src/materializer.js`（`renderHomeAgentsMd({fdeName, override})` +
> 渲染预算 + 物化时现读）、`portal/src/http.js`（四个端点）、`portal/src/title-llm.js` +
> `sessions.js` + `session-title.js`（改名链路吃 DB 生效值；**提示词不是守卫**，落库前照旧 `sanitizeTitle`）、
> `deploy/migrations/0043-platform-prompts.sql`、`portal/src/coach-judge.js` + `portal/src/coach-loop.js`（判官链路吃 DB 生效值，经 `readCoachJudgePrompt`；**只开放 system，末行输出契约 `COACH_VERDICT` 固定在代码**）、`deploy/migrations/0059-coach-judge-prompt.sql`。
> ⚠ `materializer.js` ⇄ `platform-prompts.js` 是**双向引用**：两边都只在**函数体里**用对面的导出，
> 谁在模块顶层读一次对面的绑定就在求值期 TDZ（判据 `P11` 起两个子进程两种顺序各加载一次钉住）。
> 单测：`portal/test/platform-prompts.test.js`（格子 `P1`–`P15` 及其变体 + `T1`/`T1b` + `D1`）、
> `portal/test/materializer.test.js`（「默认渲染逐字节不变」由该文件 8 条 `renderHomeAgentsMd：…`
> 既有断言承担，本分支对它们零改动；**这里不用 `M` 字头的判据号** —— 它在本仓已被
> `materializer.test.js:750`（用户自建 `AGENTS.md`/`.gitignore` 在 stale 清理后存活）占用）、
> `portal/test/migrations.test.js`（0043 那一段 + 「`NNNN` 编号全局唯一」那条闸）。

### 4.20 管理台系统监控（`GET /api/admin/system/metrics`，issue #650）

**一句话**：宿主 CPU / 内存 / 磁盘 / 容器数的唯一读面——真相本来就在（`htop` / `free` / `df` / `docker ps`），
但界面上一个读数都没有，症状「FDE 变慢」而平台不知道宿主是不是快满了（与 §4.16 版本三格同形）。
实现只在 `portal/src/system-metrics.js`（`metricsApiPayload` / `toApiLatest` / `querySeries` / `queryDiskSeries`），
`http.js` 那一支只做转发；表的口径见 `docs/data/model.md` §1.34–§1.35，运维动作见 `docs/ops/system-metrics.md`。

**鉴权**：`requireAdmin`（所有 `/api/admin/*` 在入口统一过，非 admin ⇒ 403，本端点不重复加）。
**只读、零副作用、零新错误码**——本端点在任何降级分支下都是 `200`（下面四条硬口径）。

**请求**：`?range=` 五个取值 `1h` / `6h` / `24h` / `7d` / `30d`（缺省 `1h`）。
**非法取值 ⇒ 回落到 `1h`，不是 400**：这是一个只读观测面，把一个拼错的查询参数变成错误页只会让人多进一次
后台；回落后**生效的值**回在响应的 `range` 字段里（页面据此渲染选中态，不撒谎）。
桶宽不是查询参数而是服务端按 `range` 选的（目标 ≤240 个点）：

| `range` | 桶宽 | 最多点数 |
| --- | --- | --- |
| `1h` | 30s | 120 |
| `6h` | 300s | 72 |
| `24h` | 900s | 96 |
| `7d` | 3600s | 168 |
| `30d` | 21600s | 30 |

**响应 `200`**（字段形状的唯一定义处是 `toApiLatest()`，下面是逐字段）：

```jsonc
{
  "latest": {                                   // 采样器没跑 / 还没第一拍 ⇒ 整个字段是 null（不是 500）
    "sampled_at": "2026-11-17T08:12:30.000Z",   // 这一拍的采样时刻（ISO，UTC）；卡片可能是 N 秒前的数
    "cpu":  { "usagePct": 12.34, "cores": 16, "load": [1.02, 0.88, 0.71] },
    "mem":  { "totalBytes": 66000000000, "usedBytes": 41000000000, "availableBytes": 25000000000,
              "cachedBytes": 12000000000, "swapUsedBytes": 0, "usedPct": 62.1 },
    "disk": [ { "device": "/dev/nvme0n1p2", "path": "/", "fs": "ext4",
                "totalBytes": 1960000000000, "usedBytes": 1820000000000, "availBytes": 40000000000,
                "usedPct": 92.9 } ],
    "diskUnreadable": [ { "path": "/srv/data", "reason": "ENOENT" } ],
    "containers": { "total": 41, "running": 33, "paused": 0, "stopped": 8,
                    "station": 12, "fde": 7, "fdeRunning": 6,
                    "drift": { "db": 7, "docker": 7, "onlyDb": [], "onlyDocker": [], "count": 0 } }
  },
  "series": { "bucketSeconds": 30,              // 本次生效的桶宽（由 `range` 算出，不是入参回显）
              "points": [ { "t": "2026-11-17T08:12:00.000Z", "cpuAvg": 11.2, "cpuMax": 33.4,
                            "memUsed": 40900000000, "memAvailable": 25000000000, "memCached": 12000000000,
                            "swapUsed": 0, "load1": 1.024, "containersRunning": 33, "samples": 2 } ],
              "disks": [ { "device": "/dev/nvme0n1p2",                        // #814：一块盘一条线
                           "path": "/",
                           "points": [ { "t": "2026-11-17T08:12:00.000Z", "usedBytes": 1820000000000,
                                         "totalBytes": 1960000000000, "samples": 2 } ] } ],
              "disksDropped": 0 },                    // 被丢掉的脏磁盘行数（整数，永远有值；与 `disksError` 两件事）
  "range": "1h",                                // **生效的** range（非法入参已被回落成 `1h`）
  "retentionDays": 30,                          // 来自 `config.systemMetrics.retentionDays`；拿不到 ⇒ null
  "seriesError": null,                          // 历史查询失败时是原因字符串，成功时是 null
  "disksError": null,                           // 磁盘那条序列查询失败的原因串（#814）；成功时 null，与 `seriesError` 各自独立
  "enabled": true,                              // 采样器到底开没开（`sampler?.enabled === true`；没有采样器 ⇒ false）
  // 切片 5：`capabilities` 段（旧 MCP hub 代打的能力调用进程内计数，#946 阶段 3c）已随旧 MCP 通道删除，
  // 载荷里不再有这个键。
}
```

逐字段口径（四条都有单测钉在 `portal/test/system-metrics.test.js`）：

- `latest`：**进程内最新一拍**，不是 DB 回读。采样器未启动（`SYSTEM_METRICS_ENABLED=0`）或还没跑到第一拍
  ⇒ `latest: null`，**不是 500、也不是空对象**（前端的两种空态文案「采样已关闭」/「等待首拍」据此区分；
  页面本身是 #650 的下一单，本节的响应形状已经钉下）。
- `latest` 里任何一项拿不到 ⇒ **`null`，绝不是 `0` / 空串**（#586 口径：把「未知」渲染成 0 会把「不知道」
  说成「很闲」）。`containers` 可以是整个 `null`（docker 不可达）——那是「读不到」而不是「0 台」；
  `containers.drift` 是「DB 说 N 台 ↔ Docker 实际 M 台」的对账（`onlyDb` / `onlyDocker` 点名到容器）。
  **FDE 容器只按 `station.managed=true` 标签判定**（`fde` / `fdeRunning` / `fdeNames` 三格同源）：
  名字前缀 `fde-` **不算**——宿主上另一个项目的容器可能就叫 `otherproj-db`，按前缀算会凭空多出两台
  「只在 Docker 里」的假告警（261118 真机验收实测）。反过来，一台丢了标签的 FDE 会以 `onlyDb` 的形态
  出现在对账里，那正是要看见的信号。
- `latest.disk[]`：**一个文件系统一行**，去重键是 `statfs` 的三元组（`total/used/avail`），不是设备名——
  容器里 `/` 是 `overlay`、bind 进来的宿主目录报 `/dev/nvme0n1p2`，两者是同一个文件系统（三个数一样）。
  归并后**设备名/类型取真实块设备那一条**（`overlay` 让位给 `/dev/nvme0n1p2`），`path` 取最短那条。
  默认 `SYSTEM_METRICS_DISK_PATHS=/` 时设备名会诚实报 `overlay`（容器视图，不是造假）——
  想看真实设备名就把宿主目录也挂进 portal 并加进 `DISK_PATHS`（`docs/ops/system-metrics.md`）。
- `latest.disk[]` **之外**另带 `latest.diskUnreadable[]`：配了但 `statfs` 失败的路径也要露面，
  否则「已监控 N 个文件系统」就成了悄悄少了一行的谎。
- `series.points[]`：**服务端分桶后的点**，绝不把原始点发给浏览器（30d × 30s = 86,400 行）。
  `t` 是桶起点（ISO 字符串），`samples` 是这个桶里聚合了几行原始点（只有 1 个点时页面要说清粒度）。
  分桶结果按 `range` 缓存 5s（`SERIES_CACHE_TTL_MS`），与前端 5s 轮询对齐 ⇒ 10 个人同开这页的 DB 查询量与 1 个人相同。
- `series.points[]` 里 #814 新增的四列（`memAvailable` / `memCached` / `swapUsed` / `load1`）**同样是桶内平均**
  （库里早就各存一列：`mem_available_bytes` / `mem_cached_bytes` / `swap_used_bytes` / `load1`，本单只是把读面补齐，
  **DDL / 采样器 / 写事务一字未改**）；`load1` 保留 3 位。它们与旧四列同一句 SQL、同一个桶宽、同一个 5s 缓存，
  不是第二条查询。缺值一律 `null`（`swapUsed: 0` 是「真 0」，与「没给」的 `null` 是两件事，不许 `?? 0`）。
- `series.disks[]`（#814）来自**第二条 SQL**（`seriesDisksSql()`）：主表「一拍一行」、磁盘表「一拍 × 一设备一行」，
  粒度不同 ⇒ 不 JOIN（JOIN 会把每个桶按设备数放大，`cpuAvg` 与 `samples` 全会错）。分组口径：**按桶 × 设备**
  （`GROUP BY 1, 2`）在库里分，JS 里只按设备归组；`device` 是分组键也是排序键（按字典序输出，界面 5s 刷新不许看起来
  像换了盘），`points` 按时间升序；`path` 用 `min(path)` 收成确定值——同一设备的挂载点可能随 env 换，`path` 只是
  **展示用引用**，不是键也不参与分组（取该设备第一个非空串，整段没名字 ⇒ `null`）。同一窗口、同一桶宽、同一个缓存 Map
  但**另一个 key**（`#disks` 后缀）⇒ `clearSeriesCache()` 一次清两边，不会出现两张不同时间的图拼在同一屏。
  `device` 不是非空字符串或桶起点拿不到的行**直接丢掉并计数**，不补 `null` 点、更不补 0。
  那个计数就落在 **`series.disksDropped`**（整数，两个分支里都永远有值）：它说的是「丢了**几行**」，
  而顶层 `disksError` 说的是「**整条查询挂了**」——两件事不许混成一个数：磁盘查询挂掉时 `disksDropped`
  仍是 `0`（那是「没查到」而不是「查到并丢了 0 行」），界面据此才能分清「有 N 行没进图」与「磁盘历史不可用」两句文案。
- `retentionDays` 只是**回显配置**，让页面能写「保留 30 天」而不必硬编码；清理动作不在这个端点上（挂 reaper 小时槽）。
- `enabled`（**additive**，#650 前端单补）：采样器到底开没开。只看 `sampler?.enabled === true`——
  `sampler` 为 `null`（`SYSTEM_METRICS_ENABLED=0` 时 `cli.js serve` 根本不建它）⇒ `false`。
  为什么需要它而不是让前端从 `latest === null` 反推：那个形状同时兼容「采样已关闭」与「刚重启还没第一拍」
  两个相反结论（前者要去改 env + 重启，后者只要等 30s），前端分不出来 ⇒ 这句话必须由说得出它的一方说。

- `capabilities`（**issue #1237 切片 5 已移除**）：这一格 additive 字段（#946 阶段 3c）曾是旧 MCP hub 代打能力调用的
  进程内计数（本体在 `portal/src/capability-metrics.js`）。hub、计数模块与该字段本身已随旧通道一并退役，
  载荷里不再有 `capabilities` 键——MCP 平台的调用改记在 `mcp_call_logs`（§4.26）。

**错误语义（本端点零新错误码，所有降级分支都是 200）**：

| 情况 | 结果 |
| --- | --- |
| 非 admin（含未登录） | `403`——统一入口拦的，不是本端点发的 |
| `querySeries` 抛错（DB 挂了 / 表不存在 / 超时） | `200` + `seriesError: "<原因>"`，`series.points` 是**空数组**，而 **`latest` 仍正常有数**——卡片读的是进程内那一拍，这是本端点存在的理由，不是降级补丁 |
| 磁盘序列那条查询抛错（#814） | `200` + `disksError: "<原因>"` + `series.disks` 是**空数组**，而 **`seriesError` 仍是 `null`、`series.points` 照常是历史点**——两个降级**各自独立**：磁盘那条挂掉绝不能让已经画出数的 CPU/内存图也被标成「历史不可用」（#650 立的口径）。取因口径与 `seriesError` 一致（`err.code` 优先，没 code 才 `message`） |
| 采样器没跑 / 第一拍未到 | `200` + `latest: null` |
| `range` 非法（`?range=1w`） | `200` + `range: "1h"` |

`seriesError` 只给**原因字符串**（`err.code` 优先，没 code 才给 `message`）：堆栈与 SQL 片段不出现在管理台响应里。

**两个读数的关系（口径说明，别当成两份真相）**：`latest` 与 `series` 来自**同一个**采样器
（`cli.js serve` 经 `config.metricsSampler` 递进来，不在 `http.js` 里新建），只是取法不同——
`latest` 是那一拍的内存副本，`series` 是同一采样器已落库的行在 DB 里分桶后的结果。
所以两者可以差一个采样周期（卡片刚采了新拍，而分桶结果缓存 5s 且未落库的那拍不在图里），这是预期而不是 bug。

---

### 4.21 管理台运行时设置（`/api/admin/runtime-settings`，issue #677 P2）

**一句话**：把「只能改 env 再重建镜像」的那类平台旋钮搬进管理台。真相在 `runtime_settings`
（迁移 `0046`，key-value，`value jsonb`），**优先级 `DB > env > 默认`**；底座（读侧/写侧/覆盖层、
六条硬口径）见 `portal/src/runtime-settings.js` 头注释与 issue #677 P1。

**已迁的旋钮（二十二格）**（其余旋钮归 P3 逐批迁；本表行集合与 registry 键集合一致，由判据 RS-48 钉住）：

| key | env 兜底位 | 值域 | `applyMode` | 生效点 |
| --- | --- | --- | --- | --- |
| `session.ttl_seconds` | `SESSION_TTL_SECONDS` | 整数 `60..2592000` 秒 | `hot` | 登录建会话 / 续期时现读 |
| `workspace.retention_days` | `ERIX_WORKSPACE_RETENTION_DAYS` | 整数 `0..3650` 天（**`0` 是有效值** = 不自动清理） | `hot` | offboarding 循环每一拍现读 |
| `preview.session_ttl_seconds` | `PREVIEW_SESSION_TTL_SECONDS` | 整数 `60..86400` 秒（默认 `900`；**`0` 非法**：签出来即过期） | `hot` | `handleForwardAuth` 现读一次后传下去（`http.js`），由 `preview.js` 算库内 `expires_at`，同一请求共用一次；⚠️ **#997 起 `Set-Cookie` 不再带 `Max-Age`**，本旋钮只剩 `expires_at` 这一个消费点 |
| `preview.ticket_ttl_seconds` | `PREVIEW_TICKET_TTL_SECONDS` | 整数 `1..3600` 秒（**`0` 非法**：签出来即过期） | `hot` | 签预览票时现读（批量整批共用一次） |
| `session.auto_title_min_new` | `ERIX_SESSION_AUTO_TITLE_MIN_NEW` | 整数 `1..100` 轮（默认 `3`；**`0` 非法**：每拍重算标题） | `hot` | `evaluateAutoTitle()` 每次评估标题时现读（`session-title.js`） |
| `loop.onboarding_idle_backoff_ms` | `ONBOARDING_IDLE_BACKOFF_MAX_MS` | 整数 `1..60000` 毫秒（默认 `30000`；**`0` 非法**：每拍空转） | `hot` | onboarding 循环**每一拍**在决定 sleep 之前现读 |
| `loop.offboarding_idle_backoff_ms` | `OFFBOARDING_IDLE_BACKOFF_MAX_MS` | 整数 `1..60000` 毫秒（默认 `30000`；**`0` 非法**） | `hot` | offboarding 循环**每一拍**在决定 sleep 之前现读 |
| `loop.provisioner_idle_backoff_ms` | `PROVISIONER_IDLE_BACKOFF_MAX_MS` | 整数 `1..15000` 毫秒（默认 `15000`；上界 15000 是本循环的**业务上限**，不是 `60000`） | `hot` | provisioner 对账循环**每一拍**在决定 sleep 之前现读 |
| `auth.pending_token_ttl_seconds` | `PENDING_TOKEN_TTL_SECONDS` | 整数 `1..3600` 秒（默认 `120`；**`0` 非法**：签发即过期的待决令牌） | `hot` | 登录第二步签发待决令牌 / 邮箱码重发时现读（`http.js` 的 `expires_in` 与落库 `ttlSeconds` 同一请求共用一次） |
| `auth.session_renew_interval_seconds` | `SESSION_RENEW_INTERVAL_SECONDS` | 整数 `1..86400` 秒（默认 `3600`；>1 天滚动续期名存实亡） | `hot` | `/api/me` 续期时现读（算 `renewIntervalMs`） |
| `auth.max_password_length` | `MAX_PASSWORD_LENGTH` | 整数 `1..4096` 字符（默认 `256`；下界 1 = 代码只校非空+≤上限、无最小长度常量；上界护 scrypt 代价） | `hot` | 登录 / 建用户 / 改密时现读（喂 `admin.validatePassword`） |
| `auth.max_login_length` | `MAX_LOGIN_LENGTH` | 整数 `1..512` 字符（默认 `128`；login 进限流键与 `otpauth` label ⇒ 封顶防哈希内存面；预览主机名首段取 `fde_name`（`admin.js` 的开户逻辑 + 路由），**不由 login 决定**） | `hot` | 登录侧 `http.js` 现读（登录第一步的长度校验）、建用户侧 `admin.js#createUser` 内联长度校验（**没有**独立的 `validateLogin` 函数） |
| `delegate.max` | `ERIX_DELEGATE_MAX` | 整数 `1..8` 路（默认 `2`；`0` 非法：关掉 delegate 是 `ERIX_DELEGATE_ENABLED` 的活） | `restart` | **每建一个 FDE 容器**时现读（`provisioner.js#buildContainerConfig` 把它写进容器 env，容器内的 runner 读它）⇒ 只影响之后新建的容器，**已在跑的容器要重建才生效** |
| `delegate.child_timeout_ms` | `ERIX_DELEGATE_CHILD_TIMEOUT_MS` | 整数 `1000..240000` 毫秒（默认 `240000`；**上界必须 < agentd 的 300s watchdog**：子 run 执行期父 worker 靠子的心跳刷 `lastIpcAt`，预算超过 watchdog 而心跳没来 ⇒ 父 worker 被 SIGKILL 并**重放整条命令**，#288） | `restart` | 同上：建容器时现读并注入容器 env ⇒ 只影响之后新建的 FDE 容器，已在跑的容器要重建才生效 |
| `run.max_rounds` | `ERIX_MAX_ROUNDS` | 整数 `1..200` 轮（默认 `16`；上界 200 与 `runner/lib/config.js#parseMaxRounds` 同源；**erix-agent 0.40.0** 起这根旋钮是**起始轮预算**——扩轮由 round judge 决定，轮数硬顶抬到哨兵值 100000 轮（等同不设，仍是有限上限）（issue #1306）） | `restart` | 同上：建容器时现读并注入容器 env（`provisioner.js#buildContainerConfig`）⇒ 只影响之后新建的 FDE 容器，已在跑的容器要重建才生效 |
| `shell.timeout_ms` | `ERIX_SHELL_TIMEOUT_MS` | 整数 `1000..3600000` 毫秒（默认 `60000`；与 `runner/lib/shell-tools.js` 的 `parseIntEnv` 同源） | `restart` | 同上：建容器时现读并注入容器 env ⇒ 只影响之后新建的 FDE 容器，已在跑的容器要重建才生效 |
| `shell.max_timeout_ms` | `ERIX_SHELL_MAX_TIMEOUT_MS` | 整数 `1000..3600000` 毫秒（默认 `600000`；单次调用的钳制上限，DEFAULT 自动钳 ≤ 此值；与 `runner/lib/shell-tools.js` 同源） | `restart` | 同上：建容器时现读并注入容器 env ⇒ 只影响之后新建的 FDE 容器，已在跑的容器要重建才生效 |
| `shell.output_max_bytes` | `ERIX_SHELL_OUTPUT_MAX_BYTES` | 整数 `1024..1048576` 字节（默认 `32768`；与 `runner/lib/shell-tools.js` 同源） | `restart` | 同上：建容器时现读并注入容器 env ⇒ 只影响之后新建的 FDE 容器，已在跑的容器要重建才生效 |
| `artifact.capture_budget_ms` | `ERIX_ARTIFACT_CAPTURE_BUDGET_MS` | 整数 `1000..3600000` 毫秒（默认 `60000`；runner 侧只要求正整数，区间上界由管理台闸） | `restart` | 同上：建容器时现读并注入容器 env ⇒ 只影响之后新建的 FDE 容器，已在跑的容器要重建才生效 |
| `mcp.config_timeout_ms` | `ERIX_MCP_CONFIG_TIMEOUT_MS` | 整数 `1000..600000` 毫秒（默认 `10000`；只影响容器内 agent 启动，不影响 portal 本体） | `restart` | 同上：建容器时现读并注入容器 env ⇒ 只影响之后新建的 FDE 容器，已在跑的容器要重建才生效 |
| `agentd.capacity` | `ERIX_AGENTD_CAPACITY` | 整数 `1..64` 路（默认 `2`；每路 = 一个完整 worker，上界 64 是管理台天花板，runner 侧不设区间） | `restart` | 同上：建容器时现读并注入容器 env ⇒ 只影响之后新建的 FDE 容器，已在跑的容器要重建才生效 |
| `agent_api.max_active_runs_per_token` | **无**——刻意不设 env 兜底位（注册表条目的 env 槽是空串，于是 env 那一档永远算「没给」），生效两档 `DB > 默认` | 整数 `1..64` 个 run（默认 `4`；`0` 非法：一个永远建不出 run 的令牌该被吊销，而不是被调成 0；上界 64 与 `agentd.capacity` 共用那个管理台天花板） | `hot` | agent-api 两个建 run 端点**在开事务之前**现读，计数在同一事务的 owner advisory 锁之后 ⇒ 保存后的下一次建 run 就用新值（本进程立刻、跨副本最多 5 秒）；与硬编码的「每 owner 4 个并发 portal run」叠加，取更严的那个；超限 ⇒ `429 rate_limited` 且 `details.scope = 'token'`（§2.18.1；`docs/design/agent-api.md` §7.3） |

二十二格共用同一套机件（`parse`/`validate`/5s 缓存/在飞合并/写路径失效），差别只在「谁在什么时候读它」。

后三格（#677 P3 第六批：三个循环的空闲退避上限）也是同一套机件，但是**三份独立实例**（各自一份
缓存与在飞槽）：共用一份就是「保存开户那格的上限，把对账那一格的缓存一起抹掉」。现读位置是
**每一拍决定 sleep 之前**，不是循环启动时算一次（后者就是快照：改完要重启才生效）。

最后两格（#677 P3 第七批原本发的是三格；#1280 退役了 `delegate.child_rounds`，剩下的
`delegate.max` / `delegate.child_timeout_ms`）是**第一批 `applyMode: restart` 的**，也是本表里「保存不等于已跑的容器变了」那一类的头两行（第八批又加了 7 行同形，见下）：值不是 portal 进程读的，而是 **FDE 容器内的 worker** 读的，portal 只在 provision 容器
那一刻把生效值写进容器 env（`provisioner.js#buildContainerConfig`）。所以：portal 侧**仍现读**
（保存后下一个新容器就拿新值，不等 portal 重启），但已在跑的容器带着自己那份 env 继续跑，
**要重建才生效**——管理台那两个格子的 hint 已明写这句（判据 RS-67/RS-68）。
它们的值域同样**不是发明的**：逐条抄自 `runner/lib/config.js` 已有的钳位（`parseDelegateMax` /
`parseDelegateChildTimeoutMs`，判据 RS-64 钉住同源；`parseDelegateChildRounds` 本体已随 #1280 从 runner 删掉）。两层不冲突：
registry 这一层拒越界（写进去就是“管理台存了个容器不会用的数”），runner 那一层钳位**保留不动**
（“容器 env 被人手改过 / 镜像比 portal 老”时的最后一道防线）。`ERIX_DELEGATE_ENABLED` 本批**故意
不迁**：它的 env 语义是「未设/空 = 开、显式只认字符串 `1`」，与这套「严格正整数 + 区间」不同形（另片处理）。

再往下七格（#677 第八批：FDE 容器 env 旋钮 `run.max_rounds` / `shell.timeout_ms` / `shell.max_timeout_ms` /
`shell.output_max_bytes` / `artifact.capture_budget_ms` / `mcp.config_timeout_ms` / `agentd.capacity`）是
**第八批 `applyMode: restart` 的**，形状与 delegate 三格同：值由 **FDE 容器内的 runner** 读，portal 只在 provision
那一刻把生效值（`DB > env > 默认` 三档现读，`provisioner.js#buildContainerConfig`）写进容器 env。搬进来后
 compose 里那 7 行 `ERIX_*` **降为兜底位**：DB 有值 ⇒ 用 DB，DB 无值 ⇒ 用 env，都没有 ⇒ 代码默认（三档读取各有单测，
`portal/test/runtime-settings-fde-env.test.js`）。⚠ 这 7 根的读取点全在**模块加载 / 常驻进程启动快照**
（`agentd.js:60`、`lib/artifacts.js:27`、`worker.js:134`、`lib/shell-tools.js:20`），改 DB 后**必须重启 / 重建 FDE 容器**
才生效——所以本批把工单原分类的 A 组（`run.max_rounds`）也一并标 `restart`：它的生效时机由「注入形状 = 建容器时
写进 env」决定，不因它是 A 组而能每 run 现读（诚实标注，不假装热）。值域逐条抄自 runner 已有解析（`config.js#parseMaxRounds`、
`shell-tools.js` 的 `parseIntEnv` 等，RS-64/RS-65 钉住同源）；runner 侧越界钳位保留不动（最后一道防线）。
`deploy/fde-proxy/server.js` 的 `ENV_KEY_ALLOW` 那 10 个 env 键**一字未动**。


**第六批那三个旋钮的值域也不是新发明的**，逐条抄自循环侧已有的钳位逻辑：开户 / 销号的旧路径是
`envInt(name, 30000, { max: MAX_BACKOFF_MS_SAFE })`（上界 60s 是 Node timer 的 32 位语义边界，
越过它退避会退化成 1ms 空转）⇒ 区间 `1..60000`；越界的 env 旧路径是「回落默认 30000 + warn」，
搬进 registry 后是「闸拒 ⇒ 回落 registry 默认 30000」，**生效值逐字相同**。
对账那一格不同：`provisioner.js#resolveIdleBackoffMaxMs()` 在共享上限之后还要按**本循环的业务上限**
钳到 15000（「漂移即修」的发现延迟是业务承诺，不许被一个 env 放宽到 4 倍）⇒ 本格的值域上界就是
`15000`；又因为它的默认值恰好也等于 15000，「越界 ⇒ 回落默认」与「越界 ⇒ 钳到上限」落到同一个数，
所以既有行为（`PROVISIONER_IDLE_BACKOFF_MAX_MS=60000` ⇒ 生效 `15000` 且 warn 点名旋钮，判据
`portal/test/deploy-env-idle-backoff.test.js` G4）**原样保留**，`resolveIdleBackoffMaxMs` 本体未动。
`5000` 是运维逃生口（退避阶梯会被夹成恒定 5s = #520 之前的固定节拍）。

**上界 `3650` 是产品口径不是算术溢出**：超过 10 年的「离职保留」与「永不清理」在运维上不可区分，
而后者已有确定表达（`0`）⇒ 上界外的值只能是把单位填错了（想写 30 天写成秒/毫秒那一族）。
越界的 env 值被闸拦下后回落**默认 `0`**，是更保守的一档（少删目录，不会误删）。
`preview.ticket_ttl_seconds` 的上界 `3600`（1 小时）同样是产品口径：预览票是「点开一条链接临时进面板」
的一次性短票，短才有意义（越短被截获/重放的窗口越小）；`3600` = 一张票最多覆盖一次排障会话，再长就该发
会话 cookie 而不是票。下界 `1`（**不含 `0`**）与上面 `retention_days` 那种「`0` = 有语义」相反：这里 `0`
秒的票签出来立刻过期 = 白发，只会造成「签了却进不去」的困惑，所以 `0` 判非法。默认 `60` 与 `config.js`
的 `previewTicketTtlSeconds` 同源。

`session.auto_title_min_new` 的上界 `100` 也同样是产品口径，但**这句必须说准**（#710 LOW①）：`100` 的
含义是「阈值可以设到很高」，**不是「设到 100 就等于关掉」**。`shouldRefreshTitle()` 除了「距上次自动
更新 ≥ N 轮」这条主判据外，还有一条**话题漂移旁路**（`≥1` 轮新消息且最新用户消息与现标题**关键词零
重合** ⇒ 刷新），而**这条旁路不吃 N**：`minNew=100` + 只 1 轮新消息 + 零重合，照样 `refresh=true`
（判据：`portal/test/session-title.test.js`「零重合旁路不受 `minNew` 上界约束」那一格）。所以真要关掉
自动改名请用总开关 `ERIX_SESSION_AUTO_TITLE=0`，别把本旋钮的上界当开关用。
下界 `1`（**不含 `0`**）与第三格同理：`0` 轮 = 每拍重算标题、白烧 token，且与「首条（`auto_title_seq`
为 `NULL`）必生成」叠成歧义 ⇒ `0` 判非法（`auto_title_min_new_out_of_range`）。默认 `3` **三处同源**：
本 registry 的 `defaultValue`、`config.js` 的 `sessionAutoTitleMinNew`（`intEnv` 兜底 3）、
`session-title.js` 的 `AUTO_TITLE_DEFAULT_MIN_NEW`。

#### `GET /api/admin/runtime-settings`（管理员）

响应 `200`：

```json
{ "items": [
  { "key": "session.ttl_seconds", "label": "会话有效期（秒）",
    "value": 86400, "source": "db", "applyMode": "hot",
    "updatedAt": "2026-11-19T02:11:04.000Z", "updatedBy": "…" } ] }
```

- `source` 三档，**如实标注这一档从哪来**：`db`（库里那行）/ `env`（环境变量）/ `default`（内置默认）。
  页面必须显示它——只显示值的话，运维不知道「我改的这个数到底听不听」。
- ⚠ **env 那一档也要过写侧那套闸**（`parse`/`validate`，与 DB 值调用的是同一个函数；#701 返修）：
  `session.ttl_seconds` 的 env 值必须是**整数且落在 `60..2592000`**，`workspace.retention_days` 的
  必须是**整数且落在 `0..3650`**，`session.auto_title_min_new` 的必须是**整数且落在 `1..100`**。
  `30` / `2592001` / `60.5` / `abc` / `1e3` / `4000` / `1e2` / `101`
  这一类过不了闸的值 ⇒ **视为「env 没给」**⇒ 回落内置默认、`source` 如实报 `default`（不是 `env`），
  并留一条**点名 key + env 名 + 坏值 + 被拒理由**的 warn；读侧仍不抛。
  为什么：`loadConfig` 的通用 `intEnv` 走 `Number()` 语义（上面那四个收了三个），只靠它就会出现
  「DB 写同样的值被 400 拒、env 写却静默生效」的两套真相；闸落在 registry 驱动的这一层
  （启动覆盖层 / 热读 / 本节这个 GET 共用同一个裁决器），通用 `intEnv` 不改（它服务别的旋钮）。
- **表不存在 / 读失败也回 `200`**（回落 env/默认，或回落**启动时的 DB 快照** —— 就是下一条那两档
  `reason`；`source` 一律如实）。理由与 §4.15 同口径：运维故障不该把管理台锁死；写侧才是严格闸。
- ⚠ **启动快照那一档的 `reason` 要分两档（#709 MED① + #709b LOW①）**：启动时从 DB 覆盖进来的
  那一格（config 上带 `<path>Source='db'`）在读不到行时手里那个数仍是**启动时的 DB 快照**
  ⇒ `source` 如实报 `db`，而 `reason` 按「为什么读不到」分叉（故障与没配不许共用一个理由）：
  · `db_read_failed_using_boot_snapshot` —— 查询抛错 / 超时 / 没有 pool（故障族）= **真读不到**
    ⇒ 运维该去看 DB（warn：「读不到 DB 行（read_failed…）⇒ 暂用启动时的 DB 快照」）；
  · `no_row_using_boot_snapshot` —— **查询成功、只是表里没有这一行**（正常：还没人配过）
    = **不是读失败** ⇒ 运维要去管理台改值而不是查连接（warn 单独一条，点名「查询成功、但表里
    没有这一行」，不许顶着故障那条文案）。
  其余情形的 `reason` 逐字不变（`no_row` / `read_failed` / `read_timeout` / 行在但值不可用）；
  两档都是 `200`、都不抛。判据 `portal/test/runtime-settings.test.js`
  「#709 MED① DB 读失败…」与「#709b LOW① 查询成功 + 无那一行」两格。
- `applyMode` 两档：`hot` = **下一次读就生效**（不需要重启）；`restart` = 需重启 `station-portal` 才生效。
  这一档是**声明**，不是承诺——页面照它显示，别自己猜。
- `hint`（**可选键**）：给管理员看的一行提示，registry 那一格登记了才带；**没登记就不有这个键**
  （不是 `null`、不是空串）⇒ 前端不许因此渲染一行空提示。它是**文案**，不参与任何判定，
  也不是第二份真相：它说的事实以本节为准（目前登记了它的是 `workspace.retention_days`、
  `preview.ticket_ttl_seconds`、`session.auto_title_min_new` 三格，第一格 `session.ttl_seconds` 没有；
  `retention_days` 那句是因为它的 `0` 有一个反直觉的边界，见下面「`0` 的语义」那一小节）。

#### `PUT /api/admin/runtime-settings/{key}`（管理员）

请求体 `{ "value": <标量> }`（只收 JSON 标量：number / boolean / string；对象、数组、`null` 一律 400）。

- `200` ⇒ `{ "item": { …同 GET 的一项… } }`。DTO **只来自 `RETURNING`**，所以「我以为是这个值」与
  「库里现在是这个值」不会分离。`item` 的 `label` / `hint` **按请求 locale 出**（与 GET 同一套谈判，
  #803 返修 M1）：前端 `replaceRuntimeSetting` 会拿它顶掉界面上的那一行；`locale` 不参与任何裁决，
  但**错误文案按请求 locale 出**（#803：`RuntimeSettingsError` 带中英对，出口按语言挑）——
  写侧四类校验错（未登记的 key、值不是 JSON 标量两档、值不是有限数）与「审计没写进去」那条 500 都算。
- **审计记录本身没有「文案」**：它是结构化四元组（`actor_id` / `action` / `target` 形如
  `runtime_setting:<key>` / `details` 为 `{ key, value, previous_value }`）写进 `audit_log`，**不含自由文本**，
  因此不存在「审计文案恒中文」这回事。今天也**没有读它的路由**（界面上取不到，给人查库排障用）；
  将来要显示，该翻的是**渲染层**（前端 i18n），不是这条记录。
- `400 validation_failed`，`details.field` 三档：`key`（未登记；`details.known` 列可用 key）、
  `value`（形状/区间不过）、`body`（体不是对象）。
- **数值的两侧之分（`1e3` 这一类，#709 unproven 裁定）**：写侧只认 body 里的 JSON 类型。——
  `{"value": 1e3}` 里的 `1e3` 是 **JSON number**（解析时已塌成整数），`1e3` 与 `1000` 是同一个值
  ⇒ 区间内即 **`200` 收下、库里存 `1000`**（科学记数写法不会多出一套真相）；而 `{"value": "1e3"}`
  是**字符串**，`validate` 只放 number ⇒ **`400 validation_failed`**（`details.field='value'`）。
  这与 env 兜底位**相反**：env 那档走 `parse` 的 `/^[0-9]+$/`，`1e3` 过不了 ⇒ 视为没给、回落默认（见上方
  env 那一档的口径与 `docs/env.md`）。一句话：`1e3` 写进 body 被收（=1000），写进 env / 当字符串都不算数。
  判据 `runtime-settings.test.js` RS-31b。
  **同一口径对本批的第四格 `session.auto_title_min_new` 逐字成立**（同一套写侧，不是第二套语义）：
  `{"value": 1e2}` 里的 `1e2` 是 JSON number、解析时塌成 `100` ⇒ 区间内 `200` 收下、库里存 `100`；
  `{"value": "1e2"}` 是字符串 ⇒ `400 validation_failed`（`details.field='value'`）；env 那档的 `1e2`
  走 `parse` 的正则支过不了 ⇒ 视为没给、回落默认 `3`。判据 RS-40b。**这句话只写在本段，每格不重复。**
- 路径段不匹配 key 形状（`^[a-z][a-z0-9_.]{2,63}$`，与迁移 `0046` 的 `CHECK` 同形）⇒ `404`
  （「没有这个路由」，而不是拿去库里绕一圈）。
- **写与审计在同一个事务里**（`BEGIN` → upsert → 审计 → 检查审计行数 === 1 → `COMMIT`）。
  审计失败 ⇒ **设置一起回滚** ⇒ 「生效了但审计没写」在结构上不可表示。所以**调用方不要再补
  `auth.audit`**（会重复记账）。

#### 生效时机（这一节的全部价值）

`session.ttl_seconds` 是 `hot`：登录建会话 / 会话续期时**现读**（不是启动期快照），所以
**下一次登录或续期就用新值**，不需要重启。为了让每次请求不都打一次 DB，读侧带 **5 秒 TTL 缓存**，
且**写路径（PUT）成功即失效**——所以「PUT 完 → 下一次登录」是立即生效的，不用等 5 秒。

边界（如实写）：**多副本**部署下，其它副本最多 5 秒后才看到新值（缓存是按进程的，写失效只作用于处理
这次 PUT 的那个进程）。要更强一致性得加跨进程失效通道，不在本片范围。

`workspace.retention_days` 也是 `hot`（#677 P3 第一批）：`startOffboardingLoop` **每一拍现读**，
并把读到的数当显式参数递给两个消费者——`runOffboardingOnce`（写 `workspace_purge_after` 截止期）与
`sweepOffboardedWorkspaces`（`=== 0 ⇒ 这一拍不清理`）。所以「管理台把 30 改成 0」下一拍就不再删目录，
「把 0 改成 14」下一拍开始按 14 天清；**不需要重建容器**（这就是本批存在的全部理由）。
两条口径要说清：① **不是每拍一条 SQL** —— 同一台 5s 缓存 + 同池在飞合并，拍频基准 5s / 空闲退避到 30s
⇒ 最坏与拍频同量级的一条整表 SELECT（这张表只有几行）；② 读侧**永不抛** ⇒ 配置面坏了不会把销号循环
停摆，只是退回用 env/默认那一档（默认 `0` = 不删，安全侧）。
⚠ `0` 在 sweep 里判的是**传进来的那个数**，不是启动期快照（`config.workspaceRetentionDays` 只做缺省值）。

`preview.ticket_ttl_seconds` 也是 `hot`（#677 P3 第二批）：单据 `POST /api/ports/:id/preview-ticket`
与批量 `POST /api/me/ports/batch-tickets` **每次签票现读**，新 TTL 下一张票就换。**不写进票**：
票里只存「过期时刻」不存「用了多长 TTL」，改 TTL 既不会让已签出的票提前死，也不会把它续长——
**已发出的票只改长度、不改寿命**（与 session 那一格同一条口径，原因在上一子段）。

两条签票路径共用同一个旋钮（#709 补；#709b 按 `portal/src/http.js` 修正端点名 / 函数名 / 失败行为）：
单据 `handlePreviewTicket` 与批量 `handleBatchPreviewTickets` 各自调一次
`runtime-settings.js` 的 `readPreviewTicketTtlSeconds()`，把读到的数当**显式入参** `ticketTtlSeconds`
递给 `preview.js#issuePreviewTicket`（本模块不自己读库）。批量**整批共用那一次读取**（`http.js` 在
循环外读一次，循环里每张票与审计都复用同一个值 ⇒ 一批一张票一个时长，不因逐张重读而中途变脸）。
批量格响应里的 `items[].expires_at` 与**落库的 `preview_grants.expires_at`** 同源于这一次读取：
库内那一行由 `preview.js` 用**同一个 `now` + 同一个 TTL** 算，响应那一个由 `http.js` 用同一组数算
⇒ 两边逐字相等；单据响应只有 `expires_in`（同一个秒数），**没有** `expires_at`。

⚠ **读不到不返回 `503`**（#709b 修正：旧稿写的 `previewTicketTtlSecondsNow()` / `issuePreviewTickets` /
`SettingUnavailableError` ⇒ `503` 在源码里都不存在）。热读**永不抛**（`createHotReader` 里那一支
`read_unavailable` 只在本模块内部被接住），回落阶梯是 **DB 有效值 > env（过 registry 闸）>
registry 默认 `60`**，并留**一次热读最多一条**点名 warn（`hotReadWarnMerger`）⇒ 票照签，
只是按回落那一档的寿命算（宁可签一张按回落寿命的票，也不把预览面板锁死；口径同上面两格热读）。

另两条同一条路径上的口径（#701 返修补写）：

- **同一波并发冷读只发一条 SQL**。这条读挂在续期热路径上，而缓存刚失效/刚过期那一刻的读是**并发**的：
  没有合并时，冷缓存的 4 路并发 = 4 条 SQL，DB 慢时每路各自可能等满读超时（默认 1500ms）。
  现在同一 pool 内已有读在飞就**复用那一趟**（槽按 pool 身份分；那趟**落定必清槽，失败也清**，
  写路径失效也清）。所以「最多 5 秒一次」是上界，而**同一波并发不会把它放大成 N 条往返**。
- 共享那一趟的调用方拿到的超时 = **发起方**那一趟的 `RUNTIME_SETTINGS_READ_TIMEOUT_MS`（同进程同默认，
  所以不是第二份旋钮）。

`session.auto_title_min_new` 也是 `hot`（#677 P3 第三批）：`session-title.js#evaluateAutoTitle()` 在
**每次评估标题时现读**（`readAutoTitleMinNew()`，在防抖判据之前），所以「管理台把 3 改成 10」⇒
**下一轮评估就用 10**，不用重建容器。同样不是「每次评估一条 SQL」：同池 5s 缓存 + 在飞合并；同样
**永不抛**，回落阶梯 **DB 有效值 > env（过 registry 闸）> registry 默认 `3`**，并留一次热读最多一条
点名 warn。⚠ 生效时机只到「下一轮评估」这一层：它不管已落库的旧标题（旧标题等下一次刷新被覆盖），
也不是总开关（关掉自动改名是 `ERIX_SESSION_AUTO_TITLE=0`，见上面「上界 `100`」那一段）。

#### `workspace.retention_days = 0` 的语义：关掉的是「清理动作」，不是「已排的期限」

给运维的一句话：**关掉清理不等于取消已排定的删除。** `0` 改的只是「下一拍读到的那个数」，
它不去改 `fde_offboarding` 里任何一行的 `workspace_purge_after`。于是两个方向都要说死，
而且它们**刻意不对称**：

- **A 方向 —— `0` 期间完成离职 ⇒ 永远不排期限。** 销号在 `retention_days = 0` 时走完
  `schedule-workspace-purge` 那一步 ⇒ 那条 UPDATE **压根不发**，`workspace_purge_after` 留
  `NULL`。之后把旋钮改成 `7`，也**不会**给这批工位补一个「现在 + 7 天」的期限：这个工位
  不会被自动清理（要清理请人工删）。
  为什么不补：写期限这件事挂在「离职完成」那一步，而它在 `0` 那一拍已经被跳过 —— 那一步
  当场就替这次销号做完了决定。事后调高旋钮去补期限，等于用今天的配置改写昨天已经做完的
  决定，而补出来的那个期限没经任何人同意（判据：`portal/test/offboarding.test.js` `#677 P3⑤`，
  真库那边 `#677 P3⑦` 里也带了一条 `NULL` 对照行）。
- **B 方向 —— 之前已排定且已过期 ⇒ 改回正数的下一拍就兑现，不重新等 N 天。** 更早按正数排过
  期限、`workspace_purge_after` 已过期，随后把旋钮设成 `0`：那一拍清理直接 `disabled`
  （**一条 SQL 都不发**），目录还在、期限也还在。再把旋钮改回 `7` ⇒ **下一拍就把它删掉**。
  为什么刻意不重新等：重新等 7 天必须**重写那一行的期限**，而「暂停清理」这件事里没有任何
  东西替那一行重新取得同意；更糟的是暂停的时长会被白送成一段新的宽限期 ——「暂停一周」
  变成「给所有已到期工位又放一周假」，运维会把止血阀当成延期器用（判据：同文件
  `#677 P3⑥` 假库效果 + `#677 P3⑦` 真库真时间）。

两句可执行的口径（是同一件事的两句说法，不是两条规则）：

- 期限只在「离职完成」那一步按**当时**读到的旋钮值写下；**改旋钮不补、不抹、不顺延**任何期限。
- 清理那一拍的候选集是 `state = 'done' AND workspace_purge_after IS NOT NULL AND
  workspace_purge_after <= <这一拍的 now>`：`NULL` 永远不在候选集里（A 方向），
  已过期的一直在里面等着（B 方向）。旋钮只决定「这一拍跑不跑这条查询」。

管理台在 `workspace.retention_days` 那一格下面显示的小字（GET/PUT DTO 的 `hint`，见上面两节）
说的就是上面这件事 —— 它是**给人看的文案**，真相仍以本节为准。

#### 与 §4.15 / §4.19 的关系

三块是同一类东西（「改一行不必重建镜像」的平台配置），差别只在**存储形状**与**生效时机**：
§4.15 上传上限是单行表、每次上传现读；§4.19 提示词是单行两列、每次物化现读；本节的
`runtime_settings` 是 key-value（P3 要一批批加旋钮，多列每批都要改 DDL，所以选 key-value）。

#### FDE env 旋钮 scoped 端点（`GET/PUT /api/admin/fde-env-settings`）

只读写上面这 10 根（delegate 三格 + 本批七格）的窄接口，与通用 §4.21 同机制、同审计，只多一道白名单闸：

| 端点 | 方法 | 行为 | 错误 |
| --- | --- | --- | --- |
| `/api/admin/fde-env-settings` | `GET` | 列出这 10 根的 DTO（同 §4.21 DTO 形状，含 `value`/`source`/`applyMode`），其余 registry 旋钮不在本列表 | 非管理员 `403` |
| `/api/admin/fde-env-settings/{key}` | `PUT` | `{value}` 写入该键（走 `updateRuntimeSettingAdmin`：同一事务 upsert + 审计） | key 不在 10 根白名单 ⇒ `400` `details.field="key"`；值越界/非 JSON 标量 ⇒ `400` `details.field="value"`（零写库）；key 形状不匹配 ⇒ `404`；非 `PUT`/`GET` ⇒ `405` |

白名单 = `runtime-settings.js#FDE_ENV_SETTING_KEYS`（10 根），**不接受任意键**；判据 `portal/test/runtime-settings-fde-env.test.js`（白名单外键 400、越界值 400、零写库）。

### 4.22 管理台：FDE 会话与文件（只读，issue #727）

管理员按工位只读浏览该 FDE 的**会话记录**与**项目文件**。七条全部只读：没有任何写路径
（归档 / 改名 / 删除仍在工作台面 §4.2）。非 `admin` 角色 ⇒ `403 forbidden`；非 GET ⇒
`405 method_not_allowed`。`:fdeName` 的语法与解析口径同 §4.7a。

| 方法 | 路径 | 参数 | 返回 |
|---|---|---|---|
| GET | `/api/admin/fdes/:fdeName/dirs` | `page` `page_size` | **页码式分页（#1213，§1.3）**：同 `GET /api/dirs` ⇒ `{ items: [{name, cwd, running_count, queued_count}], pagination: {page, page_size, total, total_pages} }`（排序 `name ASC`） |
| GET | `/api/admin/fdes/:fdeName/sessions` | `cwd` `q` `include_archived` `page` `page_size` | **页码式分页（#1213，§1.3）**：`{ items, pagination: {page, page_size, total, total_pages} }`（items 形状同 §4.2 列表；用户面 `GET /api/sessions` 是双形态——不带 `page` 游标式、带 `page` 页码式） |
| GET | `/api/admin/fdes/:fdeName/sessions/:sessionId` | `limit` `cursor` `include_archived` | 同 §4.2 详情：`{ session（含 `queued_messages`）, messages, last_seq, next_cursor }` |
| GET | `/api/admin/fdes/:fdeName/sessions/:sessionId/events/history` | `limit` `before` `include_archived` | 同 §4.4a：`{ events, next_cursor }`（含合成 `partial_output` / `run_termination`） |
| GET | `/api/admin/fdes/:fdeName/sessions/:sessionId/folded/:round` | `include_archived` | 同 §4.4b：`{ round, turns, source, truncated, dropped_messages }` |
| GET | `/api/admin/fdes/:fdeName/files/tree` | `path`（缺省 `.`）`after`（`d:<name>`\|`f:<name>`）`limit` | `{ entries: [{name, type}], truncated, next_after }`；根 = 该工位的 `~/projects` |
| GET | `/api/admin/fdes/:fdeName/file` | `path` `mode=json\|stream\|download`（+ `Range` 请求头） | 同 §4.11：`json` 回 `{name, path, kind, data}`；`stream`/`download` 直接写字节流（支持 206 / 416）；`.svg` 等活动内容一律降级为 `application/octet-stream` + `attachment`（不内联，#771） |

参数口径：

- **目标工位不限 `status`**：停用 / 销号中的工位，其会话与文件仍可浏览（与 §4.7a
  只认 active 的解析口径是**有意不同**的）。`:fdeName` 语法非法 ⇒ `400 validation_failed`
  （`details.field='fde_name'`）；该 FDE 不存在 ⇒ `404 not_found`，文案「FDE「x」不存在」
  （与 §4.7a 同码同文案）。
- `include_archived`：只认 `1` / `true`。**缺席 ⇒ 与用户面逐字节一致**（列表不含归档，
  详情 / history / folded 对归档会话一律 404）；带上 ⇒ 三处都能读归档会话。
- `q`：非空白时按 `title` / `cwd` 做大小写不敏感的子串匹配（`%` `_` `\` 按字面量处理，
  不当通配符）；未传 / 全空白 ⇒ 等同不过滤；**超过 100 字符 ⇒ `400 validation_failed`**
  （`details.field='q'`，与 §4.2 列表共用同一个码）。
- 分页：管理台会话列表是**页码式**（`page` / `page_size`，§1.3，#1213——`page_size` 缺省 10、上限 100，
  `total` = 同 WHERE 的 `COUNT(*)`，稳定全序 `updated_at DESC, id DESC`，越界页 ⇒ 空 `items` + 真实元数据）；
  用户面 `GET /api/sessions` 列表是双形态——不带 `page` 用 `(updated_at, id)` 游标、带 `page` 走页码式（§4.2）。history 是 `limit` + `before`（§4.4a，
  `next_cursor` 口径与用户面一致）；文件树是**复合游标** `after` = `<rank>:<name>`，
  `rank` ∈ `d`（目录）| `f`（文件）——与「目录在前、各按 name 码点序」的展示序同序，
  所以逐页翻到底的并集等于全量（只带裸 name 会整组跳过文件名排在目录名之后的那批项）。
  `truncated=true` 时 `next_after` = 本页尾项的同格式游标，**`truncated=false` 时
  `next_after=null`**；`after` 格式非法（缺 `:` 或 rank 不是 `d`/`f`）⇒
  `400 validation_failed`「after 非法」（`details.field='after'`）。
- 文件树只列 `dir` / `file` 两种类型：符号链接不列也不跟随；**唯一的排除项是 `.git`
  目录**（元数据不外泄，口径同 #726；**工作台 `GET /api/files/tree` 走同一排除口径** —— 列出来又打不开的节点就是一个必然 400），其余点开头的目录（`.github/`、`.erix/`、
  `.vscode/`）与点开头的文件（`.gitignore` / `.gitattributes` / `.env`）照常列出、
  照常预览——它们是排查对象。

错误口径：

- 「sessionId 不属于该 FDE」与「sessionId 不存在」⇒ **同一个 404**，响应体逐字相同
  （`{"error":{"code":"not_found","message":"session not found","retryable":false}}`），
  不泄露存在性（§1.2 惯例）。
- 文件路径四条都是 `400 validation_failed` 且带 `details.field='path'`：任一段是 `..`
  或绝对路径逃逸 ⇒「path 不得逃逸目录根」；任一段是符号链接 ⇒「path 含符号链接，拒绝读取」；
  某段是 `.git` **目录** ⇒「path 不得进入 .git 目录」（同一守卫在工作台侧是
  `portal/src/dirs.js#resolveJailedRoot`，归 issue #726）。**两棵树都不把 `.git` 目录列出来**
  （`fileTree` 与 `fileTreeUnderProjects` 都跳过它），所以这条 400 只会来自**直接把该 `path` 传进来的请求**（任何客户端都算，不限人手输入），
  从文件面板里点节点点不出来；`files/tree` 的 path 指向文件 ⇒「path 必须是目录」，
  `file` 的 path 指向目录 ⇒「path 必须是文件」。路径不存在 ⇒ `404 not_found`
  「path not found」（同样带 `details.field='path'`）；该工位从未建过 `~/projects` ⇒
  `404 not_found`「directory not found」（`files/tree` 与 `file`；`dirs` 端点仍是空列表）。

审计（`audit_log`，`target` = `:fdeName`）：

| action | 触发 | `details` |
|---|---|---|
| `admin.fde_dirs_listed` | 目录列表 | `{fde_name, item_count}` |
| `admin.fde_sessions_listed` | 会话列表 | `{fde_name, item_count, cwd, include_archived}` |
| `admin.fde_session_read` | 会话详情、history | `{fde_name, session_id}` |
| `admin.fde_folded_read` | 折叠原文 | `{fde_name, session_id, round}` |
| `admin.fde_files_tree` | 文件树 | `{fde_name, path, item_count}` |
| `admin.fde_file_read` | 单文件读取 | `{fde_name, path, mode}` |

**恰好一行**：一次成功的读取请求写恰好一行审计（列表类带 `item_count`）。文件两端点另有
去重：同 `(管理员, FDE, path, mode)` 在 **5 分钟窗口**内只写第一行——预览来回点、以及
`Range` 分段拉同一个文件不该把台账刷成噪声（`mode` 参与键，所以 `json` 与 `download` 各算
一行）。会话与目录类**不去重**（一次导航一行）。审计写失败只记 warn，不改变响应（仍 200）。

---

### 4.23 通知列表的标题字段（#850：存「键 + 参数」，渲染时按读者语言拼）

- 读侧返回的 `items[]` 里 `title` **恒在**；`title_key`（文本）与 `title_params`（对象）**可选出现**
  （列由迁移 `0049-notifications-title-key.sql` 加，可空）。写侧是调度器/审查器（没有人、没有请求、
  没有语言），所以入库的是**标题的键与参数**，不是某个语言的成品句子。
- **出现时**由读者端按自己当前语言拼（`portal/frontend/src/components/MacroBell.vue`；键未登记时退回
  `title`，不裸露键名）；**缺席时**原样显示 `title`——**存量行逐字不变**，服务端也不按请求语言改写 `title`。

### 4.24 宏 / 通知用户面（#526 / #614 / #623：模板、订阅、通知）

七条都在用户入口面（`/api/*`，**不**在 `/api/admin/*`——`http.js` 里那几条注释写明了 #450 的边缘白名单
不允许把它们放进管理台面）。业务全在 `portal/src/macro-routes.js`（`http.js` 只做「匹配 → 鉴权 → 调用 → 发 JSON」），
数据读写在 `portal/src/macros.js` 与 `portal/src/notifications.js`。

**七条共同的四件事**（各小节只写差异）：

- **谁能调**：一律 `requireSession` ⇒ 任何已登录用户，**属主恒等于当前会话的 user**（`userId` 取自会话，
  请求里给 `userId` 也没有用——没有任何一条读它）。没有角色门：admin 与普通 FDE 走同一条码路。
  未带 cookie / 令牌、或会话失效 ⇒ `401 unauthorized`（§1.2）。
- **错误载体**：**业务侧**的错误经 `MacroError` / `SessionError` 抛出（`http.js:1147`、`:1061` 两处映射到 §1.1 的信封）。
  ⚠ 但**载体不止这两个**：鉴权与请求体解析这一层抛的是 `HttpError`（未带 cookie / 令牌、会话失效 ⇒ `401 unauthorized`
  `http.js:5207`、`:5210`；cookie 与 Bearer 同时给 ⇒ `400 ambiguous_credential` `http.js:5169-5173`；`Authorization` 非
  Bearer ⇒ `401 unsupported_scheme` `http.js:5182`；体超限 / 体不是合法 JSON ⇒ `413 payload_too_large` `http.js:767`、
  `400 validation_failed` `http.js:790`——这两格只能落在**读请求体**的那条上，本批七条里只有 §4.24.3 的 PUT，
  其余六条压根不读体）。**分派前还有两道直发信封、不经 throw 的闸**（`403 cross_origin_forbidden`
  `http.js:1255-1260`；`403 password_change_required` `http.js:1268-1279`——七条都不在 #255 的放行清单
  `RESTRICTED_SESSION_ALLOWLIST`（`http.js:575-655`）里，清单里没有宏 / 通知面的任何一条）。**未分类异常**
  （含 PG 直接抛上来的裸错误，顶层没有对应的映射分支）在顶层落 `500 internal`（`http.js:1155`）。
  以上**只用既有码**（业务侧的 `validation_failed` / `not_found` / `forbidden` / `conflict`，加宿主层 §1.2 里既有的那些），
  零新码、零新映射规则。
- **他人资源即 404**：订阅与通知的「不是你的」与「不存在」同一个 `404 not_found`，不泄露存在性（§1.2 末段同口径）。
- **只有通知列表分页**：七条里**只有 `GET /api/notifications` 有分页**（`notifications.js:117` 收 `limit`/`cursor`、`:138` 给
  `nextCursor`）——**这条不是本面通则**，模板列表（§4.24.1 那条「分页：**无**」）与 §4.24.2 的订阅列表**都不分页**
  （请求里既无游标也无 `limit` 参数；它们各自的**内部**条数上限见两小节的「分页」行）。就那条唯一分页的列表而言：
  游标键是 `nextCursor`，**不是** §1.3 的 `next_cursor`；
  `limit` 缺省 `50`、上限 `100`（`notifications.js:24-25`、`:76-79`，也**不是** §1.3 写的缺省 20）。这是它与 §1.3 通则的
  实际差异，改动前先对齐（不改代码，故此处只记录现状；§1.3 本身不动）。

#### 4.24.1 模板列表：`/api/macro-templates`

- **请求形状**：无 query、无 body。handler 只把 `{pool}` 传下去，**任何** query 参数都不读（写了 `?kind=` 也只是被忽略）。
- **响应键名（逐字）**：`{ "items": [ … ] }`，每一项恰好六键：
  `id`、`kind`、`name`、`params`（缺省成 `{}`）、`scope`、`audience`。
  这是**白名单**映射，不是删列：`enabled` / `created_by` / `created_at` / `updated_at` / `deleted_at` **不下发**。
- **可见集合**：SQL 侧 `deleted_at IS NULL` ∧ `audience = 'all'`（`audience='admin'` 的模板不发给普通用户），
  再在应用侧筛 `enabled === true` ⇒ 停用的模板连条目都没有。
- **分页**：**无**。`ORDER BY kind, name`，条数上限 200（`listTemplates` 的 `limit` 缺省 200，调用方没传 ⇒ 模板多于 200 条时会静默截断）。
- **错误码**：`401 unauthorized` 是这条链上**唯一主动返回**的业务错误（没有 `MacroError` 抛出点：`listTemplates` 的
  `kinds`/`audience` 参数未被使用）；⚠ 「只有 401」**不穷尽**——未分类异常仍按 §1.2 落 `500 internal`（`http.js:1155`，
  不新造码），宿主层那两道闸与鉴权面的其余落点见本节「错误载体」。
- **副作用**：零（一条 `SELECT`）。

#### 4.24.2 我的用户级订阅：`/api/macro-assignments`

- **请求形状**：无 query、无 body（`userId` 取会话）。
- **响应键名（逐字）**：`{ "items": [ … ] }`，每一项是订阅快照，十一个键：
  `id`、`template_id`、`user_id`、`session_id`、`cwd`、`until`、`enabled`、`expired`、`effective_enabled`、
  `last_evaluated_at`、`created_at`。`session_id` 在这一面上恒 `null`（用户级订阅不绑会话）；
  `expired` 是**算出来的展示态**（`until <= now`），不是库里的第四种状态；`effective_enabled = (enabled === true && !expired)`。
- **可见集合**：只返回**模板 `scope = 'user'`** 的那些订阅（会话级订阅走 `§4` 的会话面端点，不混在这里）。
  实现是「先查 user-scope 模板 id 集合 → 取该用户全部订阅 → 在应用侧按 `template_id` 过滤」，
  而取回那一步写死 `LIMIT 500` ⇒ **过滤发生在截断之后**：某用户订阅总数超 500 时本面可能少报（本单未实测这条腿，标**未覆盖**）。
- **分页**：无（`ORDER BY created_at, id`）。
- **错误码**：`401 unauthorized`（这条链上**唯一主动返回**的业务错误）；未分类异常 ⇒ `500 internal`（§1.2，`http.js:1155`，
  不新造码）。
- **副作用**：**这个 GET 有写，而且写的面比读的面大** —— 读之前先跑一次到期关账（`listAssignments` 进来第一件事就是
  `applyExpiredAssignments(pool, { now, userId })`，`macros.js:552-555`）：把 `enabled AND until IS NOT NULL AND until <= now`
  的订阅 `UPDATE … enabled = false`（`macros.js:515-522`）。⚠ 两件事必须分开读：
  ① **副作用范围 > 返回集合**：那条 `UPDATE` 的谓词**只有 `user_id`**（`macros.js:518-519`），「只留 `scope='user'`」是
  **之后**才在应用侧按 `template_id` 过滤出来的（`macro-routes.js:97-101`）⇒ 该用户**会话级订阅**里过期的那些也会被
  这次 GET 停用掉，但它们**不在响应里**（§4.24.3 写完那一次关账是同一个函数、同一个谓词，`macros.js:610`，同理）。
  ② **列表含已停用的行**：`listAssignments` 的 `includeDisabled` **缺省 `true`**（`macros.js:553`），本端点没关掉它
  （`where.push('enabled')` 那条只在 `includeDisabled` 为假时才加，`macros.js:561`）⇒ `enabled: false` /
  `effective_enabled: false` 的订阅照样出现在 `items[]` 里，「停用」不是「消失」。
  所以它不是纯只读，重复调用会收敛（第二次通常 0 行）。

#### 4.24.3 订阅 / 改期：`/api/macro-assignments`（写）

- **请求形状**：JSON 体 `{ templateId, cwd, until? }`。⚠ **§1.5 的 `Content-Type` 契约在这条上不成立**：这条路由只调了
  `readJsonBody`，**没有**调 §1.5 那道统一闸 `requireJson`（`http.js:1633-1641` 里只有 `readJsonBody(req)`；对照 `requireJson`
  的定义 `http.js:736` 与它其余的调用点，例如 `http.js:1395`）⇒ 非 `application/json` 的 `Content-Type` **不会**被拒，
  `text/plain` 的合法 JSON 照样进 handler（按 `http.js:1633-1641` 现读，HTTP 端到端未实测）。真实的体约束只有两条：
  体积超限 ⇒ `413 payload_too_large`（`readJsonBody` 的缺省上限 `64 KiB`，`http.js:70`、`:767`、`:777`，`details.max_bytes`
  给上限），体不是合法 JSON ⇒ `400 validation_failed`（`invalid JSON body`，`http.js:790`；**空体按 `{}` 处理**
  `http.js:786` ⇒ 落到下面校验顺序第 1 条的 `details.field='templateId'`）。**这是实现与 §1.5 的偏差**：要统一到 §1.5
  是决策面的事，本单不改代码，也**没有**顺手给这条补 `requireJson`。
  属主一律会话用户：**body 里给 `userId` 不参与判定**。
- **校验顺序与错误（逐字 `details`）**：
  1. `templateId` 必须是非空字符串 ⇒ 否则 `400 validation_failed`，`details.field = 'templateId'`。
  2. `cwd` 必填且去空白后非空 ⇒ 否则 `400 validation_failed`，`details.field = 'cwd'`；
     有值则复用会话面同一份校验（`validateSessionCwd`）：只收 `~/projects/<name>` **一级目录**，
     拒 `.` / `..` / 控制字符 / 绝对路径 / 多级目录 ⇒ `400 validation_failed`，
     ⚠ 此时 `details.field` 是 **`'project_id'`**（复用了会话面的文案与字段名，与本 body 的键名 `cwd` **不一致**——按 `code` 分支，别按 `details.field` 猜）。
     服务端把值归一化成 `~/projects/<name>` 后才入库。
     **随后是注册表授权闸（#fix-270102-32 B2，§8.5：注册表是应用唯一入口）**：目录段必须是 `app_…` 短 ID，且 `applications`
     行存在、`owner_user_id` 是订阅人、`status` 不是 `archived`。形状不合/未注册 ⇒ `400 validation_failed`（`details.field='cwd'`
     ——本闸自己的字段名 `'cwd'`，与上面的形状闸区分）；别人的应用 ⇒ `403 subject_forbidden`；已归档 ⇒ `409 subject_archived`
     （归档 = 从入口消失，订一个进不去的目录没有意义）。没有这道闸，用户级订阅就是让调度器在未注册目录里建会话的第三条旁路。
  3. 模板查不到（含软删的）⇒ `404 not_found`，`details.templateId`。
  4. 模板 `audience = 'admin'` ⇒ `403 forbidden`，`details.templateId`（本面调用时 `isAdmin` 恒为假 ⇒ 普通用户订不到管理向模板）。
  5. 模板 `scope = 'session'` ⇒ `400 validation_failed`，`details.field = 'sessionId'`（本端点恒传 `session_id = null`，
     所以会话向模板从这里订不进去，这是设计而非缺陷）。
  6. 模板 `enabled = false` ⇒ `409 conflict`，`details.templateId`。
  7. `until` 给了但不是合法时刻 ⇒ `400 validation_failed`，`details.field = 'until'`（`details.received` 带原值）。
- **响应键名（逐字）**：`{ "assignment": { …上面那十一个键…, "reused": true|false } }`。
  `reused` **不是数据库给的事实，是推断出来的展示值**：`reused = res.rowCount === 1 && row.created_at < at`（`macros.js:612`）。
  前半**恒真、不携带信息**——`rowCount` 对新插入与 `ON CONFLICT (template_id, user_id, session_id, cwd) DO UPDATE SET enabled, until, cwd`
  **两条支都返回 1**（PG 的 `INSERT … ON CONFLICT DO UPDATE … RETURNING` 命令标签两支都是 `INSERT 0 1`；本单在 PG 16 上直查实测）。
  于是判据实际只剩「行上的 `created_at` **早于**本次请求的 `at`」，而这两个时刻来自**两台时钟**：`created_at` 是 DB 侧
  `DEFAULT now()`（`deploy/migrations/0035-macro-platform.sql:72`），`at` 是应用侧 `toInstant('now', new Date())`（`macros.js:601`）
  ⇒ **时钟偏差两个方向都可能误标**：DB 慢于应用 ⇒ 刚插入的新行被标 `reused: true`；DB 快于应用且两次请求贴得够近 ⇒
  真复用被标成 `false`。别拿它当「这一次到底有没有新行」的可靠信号。
- **幂等**：**是**（靠唯一订阅键 `UNIQUE NULLS NOT DISTINCT (template_id, user_id, session_id, cwd)`）。⚠ 语义是「覆盖」不是「不变」：
  本次没给 `until` 就会把它写成 `null`，给了就改期。
- **副作用**：`macro_assignments` 一行 INSERT 或 UPDATE；写完再跑一次本人范围的到期关账。
- **未覆盖**：`templateId` 只判「非空字符串」，**没有 UUID 形状校验**，串直接进 uuid 列。非 UUID 的串实际落 `500 internal`
  还是 `404 not_found` 本单**未实测**，不写死。

#### 4.24.4 取消订阅：`/api/macro-assignments/:id`

- **谁能调**：本人（`userId` 与订阅行不符就当作不存在）。`:id` 是订阅行 id；路径参数只经 `decodeUuid`
  = `decodeURIComponent` + 转小写（UUID 大小写等价，故大写也认）。
- **请求形状**：无 body，**且不读 JSON 体**（这条不经过 §1.5 那道 `Content-Type` 闸）。
- **响应键名（逐字，两个分支形状不同）**：
  - 该订阅**有**执行账（`macro_runs` 里有条目）⇒ `{ "mode": "disabled", "macroRuns": <条数>, "assignment": { …十一个键… } }`；
  - 该订阅**没有**执行账 ⇒ `{ "mode": "deleted", "macroRuns": 0 }` —— **没有 `assignment` 键**。
  历史不被「不想再跑了」顺手抹掉，所以有账时只停用不删行。
- **错误码**：`404 not_found`（`details.assignmentId`；非属主与不存在同一个码）；`401 unauthorized`。
  ⚠ 但「随便一个串都会走到 404」**不成立**：`:id` 只经 `decodeUuid` = `decodeURIComponent` + 转小写，**不校验形状**
  （`http.js:1169-1171`），三条不同的落点：
  ① **形状是合法 UUID**、但不存在或不是你的 ⇒ 同一个 `404 not_found`；
  ② 形状**不是**合法 UUID 的串（如 `not-a-uuid`）原样进 SQL 与 `uuid` 列比较（`macros.js:625`）⇒ PG 报
  `22P02 invalid_text_representation`（`invalid input syntax for type uuid`，本单在 PG 16 上对 `macro_assignments.id`
  直查实测）⇒ 它不是任何已映射的错误类 ⇒ 顶层落 **`500 internal`**（`http.js:1155`），**不是 404**
  （PG 侧的 `22P02` 已实测；「落到 HTTP 500」按 `http.js:1155` 现读推断，端到端未实测）；
  ③ 路径里带**无效百分号转义**（如 `%zz`）⇒ `decodeURIComponent` 自己抛 `URIError`（本单用 node 实测），而 `URIError`
  不在顶层任何映射分支里 ⇒ 同样落 **`500 internal`**（HTTP 端到端未实测）。
- **幂等**：分分支——停用支重复调用仍 `200` 且 `mode: "disabled"`；物理删支第二次拿到 `404`（行已经没了）。
- **副作用**：事务内 `SELECT … FOR UPDATE`，然后 `UPDATE … enabled = false` **或** `DELETE`。整笔在一个事务里（失败回滚）。

#### 4.24.5 通知列表：`/api/notifications`

- **请求形状（query，三个都可选）**：
  - `unreadOnly` —— 只有字符串 `true` 或 `1` 算真，**其余一律假**（含 `TRUE` / `yes`）；真时只扫未读。
  - `limit` —— 非有限数或 `< 1` ⇒ 缺省 `50`；`> 100` 向下取整并截到 `100`。
  - `cursor` —— 上一次响应里的 `nextCursor` 原样回传。
- **响应键名（逐字）**：`{ "items": [ … ], "nextCursor": "<opaque>" | null }`。每一项：
  `id`、`severity`、`title`、`body`、`read_at`（未读为 `null`）、`created_at`；
  **可选出现**的 `title_key` / `title_params`（§4.23：**没有值时连键都不出现**，不给 `null` 壳）。
  `severity` 取值 `info` / `error`（写侧由「收件人 × 成败」推导，不由动作类型推导）。
- **排序 / 分页**：`ORDER BY created_at DESC, id DESC` 的 keyset（行值比较 `(created_at, id) < (…)`），
  游标是 `base64url(JSON({t, i}))`；到底 ⇒ `nextCursor` 为 `null`。实现内部多取一行判「还有没有」，那一行不外泄。
- **错误码**：`401 unauthorized`；游标非法 ⇒ `400 validation_failed`，但 **`details.field` 有两个值**（本单直接调
  `decodeNotificationCursor` 跑了七种输入，逐个实测）：
  - `details.field = 'cursor'` —— `cursor` 解不出 JSON（`notifications.js:65-68`）、或 `i` 缺席 / 非字符串、或 `t` **缺席 / 是 `null`**
    （`toInstant` 对 `null`/`undefined` 返回 `null` 而不抛，`macros.js:193` ⇒ 落回 `notifications.js:70-72`）；
  - `details.field = 'cursor.t'` —— `t` **给了却不是合法时刻**（如 `"nonsense"`）⇒ `toInstant('cursor.t', …)` 当场抛
    （`macros.js:192-197`），另带 `details.received`（原值）。
  按 `details.field` 分支的调用方要准备这两个值；未分类异常 ⇒ `500 internal`（§1.2，`http.js:1155`）。
- **副作用**：零（一条 `SELECT`）。
- **注册顺序（影响可用性，不是契约）**：`/api/notifications/unread-count` 排在 `…/:id/read` 之前注册
  （`http.js` 里那条注释写明了同名空间的静态段要先注册）。

#### 4.24.6 未读数：`/api/notifications/unread-count`

- **请求形状**：**无参数**（给了任何 query 都不读）。
- **响应键名（逐字）**：`{ "count": <整数> }` —— 只有一个键。谓词是 `read_at IS NULL`，
  与「标记已读」用的是**同一个谓词**（一致性靠同源，不另算一套）。
- **错误码**：`401 unauthorized`（这条链上**唯一主动返回**的业务错误）；未分类异常 ⇒ `500 internal`（§1.2，`http.js:1155`，
  不新造码）。
- **副作用**：零（`COUNT(*)`）。
- **前端事实**：读不到时前端**保留上一个数字**（宁旧不错），所以角标滞后不代表后端没数。

#### 4.24.7 标记已读：`/api/notifications/:id/read`

- **谁能调**：本人。`:id` 是通知 id —— **32 位 hex 短串，不是 UUID**；路径参数只做 `decodeURIComponent` + 转小写，
  **不校验形状**（`http.js:1653`）。⇒ 「随便一个串都不会 400、只会 404」**只对能解码的串成立**：`id` 列是
  `VARCHAR(32)`（`deploy/migrations/0037-notifications-and-origin.sql:26`）而不是 `uuid`，所以任意可解码的串（含超长串、
  非 hex 串）只是在 SQL 里比不中 ⇒ 走到「查无此人」的 `404`（本单在 PG 16 上直查确认这类比较**不报错**）；
  但**无效百分号转义**（如 `%zz`）会让 `decodeURIComponent` 抛 `URIError`（本单 node 实测）⇒ 顶层 **`500 internal`**
  （`http.js:1155`；抛错这一半已实测，HTTP 端到端未实测）——这种请求**拿不到 404，也拿不到 400**。
  uuid 列那两面（§4.24.4 的 `:id`、§4.24.3 body 里的 `templateId`）还多一类落点：形状非法的 UUID 串进 `uuid` 列
  比较 ⇒ PG `22P02` ⇒ 按 `http.js:1155` 推成 `500`（端到端未实测），逐条见 §4.24.4。
- **请求形状**：**不读请求体**（这条不经过 §1.5 那道 `Content-Type` 闸，带什么 body 都不影响结果；
  前端发的是 `body: '{}'`）。这里也**没有** `Idempotency-Key` 台账（台账的写入方见 §1.4：会话发消息端点与 agent API 建会话/发消息端点；本已读端点不落台账）。
- **响应键名（逐字）**：`{ "notification": { …与 §4.24.5 的条目同形… } }`。
- **幂等**：**是，且是天然幂等**（不靠台账）——已读过的再点一次返回**既有的** `read_at`，
  不刷新时刻、不报错（「已读」是事件不是时长）。
- **错误码**：`404 not_found`（`details.notificationId`；不存在与非属主同一个码）；`401 unauthorized`。
- **副作用**：首次 ⇒ `UPDATE notifications SET read_at = <应用侧写的时刻>`（DDL 侧无 `DEFAULT CURRENT_TIMESTAMP`，时刻由应用带）；
  二次 ⇒ 该 `UPDATE` 命中 0 行、改做一次 `SELECT` 回读，**不再写**。
- **前端事实**：角标数字由前端本地减一（响应里没有 count），所以并发的另一处已读不会立刻反映到角标，下一次拉 `unread-count` 才收敛。

#### 4.24.8 本面已登记端点的穷尽口径（诚实边界）

宏 / 通知面的端点**现已全部在册**：用户面七条（§4.24.1–§4.24.7）、会话级订阅读写三条与执行账两条
（§4.24.9–§4.24.10，#526 / #614）、管理台模板四条与流水三条（§4.24.11–§4.24.12，#613）。本单（#777 A1）
把后十二条补完并把豁免表里对应的十二行删掉。
仍要说清一句边界：登记只到**端点契约形状**（方法 / 鉴权 / 参数 / 响应键 / 错误码 / 副作用），
各宏的**语义**（何时触发、门禁怎么排、判决怎么归一）在 `docs/design/` 的宏平台设计篇与
`portal/shared/macro-kinds.js`，本文不复制一份（复制就会漂）。

#### 4.24.9 会话级订阅读写：`/api/sessions/:id/macro-assignments[/:assignmentId]`

三条（`GET` / `PUT` / `DELETE .../:assignmentId`）在 `http.js:1668-1689` 匹配，**全部先 `requireSession`**
再进 `macro-routes.js`；属主闸是 `fetchSession(pool, sessionId, userId)`（`macro-routes.js:126`、`:133`、`:146`）。

- **属主闸的真实口径**（`sessions.js:179-204`，四条共用，别只读成「非属主 404」）：路径里的 `:id` 先过
  `decodeUuid`（`decodeURIComponent` + 转小写，`http.js:1177`），**不校验形状**；形状不是 UUID ⇒ `404 not_found`（`sessions.js:183-185`）；
  行不存在、`user_id` 与本人不符、或会话 `status !== 'active'`（**已归档也算不存在**）⇒ 同一个 `404 not_found`。
  本条链上**没有 `403`**，不泄露存在性。
- **`GET` 响应键名（逐字）**：`{ "items": [ …订阅快照… ] }`，条目与 §4.24.2 的**十一个键**逐字相同
  （`toAssignmentSnapshot`，`macros.js:233-250`）。与会话面的差异只有两点：① **不按模板 `scope` 过滤**
  （§4.24.2 只留 `scope='user'`，这里返回该会话的全部订阅）；② `session_id` 有值（就是路径里那个会话）。
  `ORDER BY created_at, id LIMIT 500`（`macros.js:563-566`）⇒ **无游标、无 `limit` 参数**，超 500 条静默截断。
- **`GET` 的副作用**与 §4.24.2 同一个函数、同一个**只带 `user_id`** 的谓词（`applyExpiredAssignments`，
  `macros.js:515-522`，调用点 `macros.js:554`）⇒ 这次读会把**本人全部**到期订阅（含别的会话的）关掉，
  不止这个会话的。不是纯只读。
- **`PUT` 请求形状**：JSON 体 `{ templateId, until? }`。⚠ 与 §4.24.3 的两个差异：**没有 `cwd`**
  （本端点根本不读 `body.cwd`，入库恒 `NULL`，`macro-routes.js:141`），也**没有** §1.5 的 `Content-Type` 闸
  （只调 `readJsonBody`，`http.js:1676`）⇒ 超限 `413 payload_too_large`、非法 JSON `400 validation_failed`、
  空体按 `{}`（⇒ `details.field='templateId'`）。
- **`PUT` 校验顺序**：`templateId` 非空字符串（否则 `400`，`details.field='templateId'`，`macro-routes.js:135-137`）
  → 模板存在且未软删（`404`，`details.templateId`）→ 模板 `audience='admin'` ⇒ `403 forbidden`（`isAdmin` 恒假，`macros.js:584-586`）
  → `scope='user'` 的模板从会话入口订不进去 ⇒ `400`，`details.field='sessionId'`（`macros.js:592-595`）
  → 模板 `enabled=false` ⇒ `409 conflict`（`details.templateId`，`macros.js:596-598`）→ `until` 非法时刻 ⇒ `400`，`details.field='until'` + `details.received`。
- **`PUT` 响应 / 幂等**：`{ "assignment": { …十一个键…, "reused": true|false } }`，`reused` 的推断口径与 §4.24.3
  同一条（`macros.js:612`，两台时钟，别当「有没有新行」的可靠信号）。幂等靠唯一订阅键
  `UNIQUE NULLS NOT DISTINCT (template_id, user_id, session_id, cwd)`；语义是**覆盖**（没给 `until` 就写成 `null`）。
- **`DELETE .../:assignmentId`**：先过**会话**属主闸，但取消动作只按 `assignmentId` + **本人** `user_id` 判定
  （`unassignTemplate` 不比较 `session_id`，`macros.js:621-650`）⇒ 拿会话 A 的路径去取消自己在会话 B 的订阅
  **不会被拒**（路径里的会话只是一道「这个会话是你的」前置闸）。响应两分支与 §4.24.4 逐字相同
  （有账 `{mode:"disabled", macroRuns, assignment}` / 无账 `{mode:"deleted", macroRuns:0}`，无 `assignment` 键）。
- **错误码汇总**：`401` / `404` / `400 validation_failed` / `403 forbidden` / `409 conflict`，零新码；
  顶层未分类异常 ⇒ `500 internal`（§1.2，`http.js:1155`）。`details.assignmentId` 在 `unassignTemplate` 的 404 里带出。

#### 4.24.10 宏执行账（只读）：`/api/sessions/:id/macro-runs` 与 `/api/macro-runs`

两条同构（`http.js:1690-1698` 会话级、`http.js:1700-1705` 用户级，#614）。**只有 `GET`**（其余方法走到
后续分支 ⇒ 最终 `404 not_found`）。鉴权：`requireSession` + 会话级再过 `fetchSession` 属主闸
（`macro-routes.js:156`）；用户级**不绑会话**，属主 = `macro_assignments.user_id = 当前用户`。

- **query（四个都可选，两条形参完全一致）**：`criterion`（枚举，非法 ⇒ `400 validation_failed`，
  `details.field='criterion'` + `details.allowed`/`received`）、`verdict`（枚举，同上 `details.field='verdict'`）、
  `cursor`（上一次 `nextCursor` 原样回传；解不开或形状不合 ⇒ `400`，`details.field='cursor'`，`macros.js:806-819`）、
  `limit`（非有限数或 `<1` ⇒ `50`；`>100` 截到 `100`；`macro-routes.js:32-40` 再过一道同口径的 `normalizeNotificationsLimit`）。
  枚举的**唯一真源**是 `portal/shared/macro-kinds.js`：`criterion` 五值 `terminal` / `silent` / `tick` / `mechanical` / `semantic`
  （`:102`），`verdict` 五值 `pass` / `red` / `no-op-claim` / `needs-human` / `unclassified`（`:112`）——
  本文不另列一份枚举表，改动只改那个文件。
- **响应键名（逐字）**：`{ "items": [ … ], "nextCursor": "<opaque>" | null }`。每一项是 `toMacroRunSnapshot`
  （`macros.js:252-275`）的**列名即键名**十九键：`id`、`assignment_id`、`anchor`、`bucket`、`status`、`criterion`、
  `verdict`、`verdict_raw`、`reason`、`remediation_text`、`skipped_reason`、`started_at`、`finished_at`、
  `child_session_id`、`child_run_id`、`depth`、`parent_macro_run_id`、`snapshot_id`、`worktree_path`（缺值给 `null`，不是缺键）。
- **两条形参同、响应面不同（唯一差异）**：`GET /api/macro-runs` 在出口**再剥三键**
  `snapshot_id` / `worktree_path` / `verdict_raw`（`macro-routes.js:236-240`）⇒ 用户级那份是**十六键**；
  会话级**不剥**（这三键交给前端归一层丢）。所以「会话级少三键」是错的，要说反。
- **排序 / 分页**：`ORDER BY r.started_at DESC, r.id DESC` 的 keyset（行值比较 `(started_at, id) < (…)`），
  游标 `base64url(JSON({t, i}))`（`macros.js:800-804`）；到底 ⇒ `nextCursor: null`。实现内部多取一行判「还有没有」，那一行不外泄。
  ⚠ 游标键名是 `nextCursor`，**不是** §1.3 通则的 `next_cursor`（同 §4.24.5 的差异，本单不改代码）。
- **副作用**：零（一条 `SELECT … JOIN macro_assignments`）。**幂等**天然成立（只读）。
- **错误码**：`401` / `404`（会话级的非属主、不存在、已归档同一个码）/ `400 validation_failed`；未分类 ⇒ `500 internal`。

#### 4.24.11 管理台模板面：`/api/admin/macro-templates[/:id]`

四条在 `http.js:1939-1957` 匹配，**鉴权是 `handleAdminApi` 入口的统一 `requireAdmin`**（`http.js:1913`）：
非 `role='admin'` ⇒ **`403 forbidden`**（`http.js:1807-1810`，⚠ 不是 #736 那套 `insufficient_role`，那个只覆盖
`/api/admin/users/:login/tokens`），未登录 ⇒ `401`。边缘面另有一层：`/api/admin/*` 只能从**管理台入口**打，
从用户入口得到的是 Traefik 的 `404`（§0.1 末段 #450 口径）。`created_by` 取会话里的管理员 id（`http.js:1945`）。

- **`GET`**：query 读 `includeDeleted`（字符串 `true`/`1` 才算真，`macro-routes.js:43-45`）⇒ 默认**排除软删**，
  以及共用的页码参数 `page` / `page_size`（§1.3，#1213）：`page` 从 1 开始（非法 ⇒ 1），`page_size` 缺省 10、上限 100。
  响应 `{ "items": [ … ], "pagination": { "page": n, "page_size": n, "total": n, "total_pages": n } }`，每项是模板快照**十一键**（`id`、`kind`、`name`、`params`、`audience`、`scope`、
  `enabled`、`created_by`、`created_at`、`updated_at`、`deleted_at`，`macros.js:215-230`）**再加一格 `subscriberCount`**
  （`macro-routes.js:271-274`）。⚠ `subscriberCount` 的口径是**只数 `enabled = true` 的订阅**（`macros.js:540-548`）：
  「已经取消订阅的人」不计入——停用不影响他们。计数落 `0` 而非 `undefined`（区分「没人订」与「后端没下发」）。
  `total` 是与主查询**同 WHERE** 的 `COUNT(*)`；稳定全序 `ORDER BY kind, name, id`；越界页 ⇒ 空 `items` + 真实元数据。
  （旧的**内部上限 200 且无游标**已退役；用户面 `GET /api/macro-templates`（§4.24.1）不变。）
- **`POST`** 建模板：体 `{ kind, name, params?, audience?, scope, enabled? }`。
  **返回 `200`**（`http.js:1945`，**不是 `201`**），形状 `{ "template": { …十一键… } }`。校验顺序（`macros.js:323-347`）：
  ① `kind` ∈ {`run-notify`,`run-silence-alert`,`run-review`,`scheduled-task`}（`macro-kinds.js:17`），否则 `400`，`details.field='kind'`；
  ② `name` 非空且 **≤ 40 字**（`07` 篇：下拉里看得见的字），否则 `400`，`details.field='name'`；
  ③ `audience` ∈ {`all`,`admin`}，**缺省 `all`**（给了非法值 ⇒ `400`，`details.field='audience'`）；
  ④ `scope` ∈ {`session`,`user`} **必填**，且必须等于该 `kind` 的固定配对（`macro-kinds.js:28-33`）——
  自由组合 ⇒ `400`，`details.field='scope'`；⑤ `params` 走该 `kind` 的 schema **形状**校验并由服务端补齐 `default`
  （#625：补齐的返回值入库，不是只调一次），非法 ⇒ `400`，`details` 带字段名；⑥ `enabled` 按 `=== true` 归一（缺省真）。
  唯一约束：无（同名模板可以重复）。
- **`PATCH /:id`** 改模板：白名单 `{name, params, audience, enabled}`。⚠ **`kind` / `scope` 出现在 body 里就 `400`**
  （`macro-routes.js:291-295`，`details.field='kind'|'scope'`）——静默丢弃会让前端以为改成了，实际没改。
  白名单里一个键都没带 ⇒ `400 validation_failed`，`details.patch`（`macros.js:380`）。
  `params` 按**现有 `kind`** 重新校验（`macros.js:369`）。模板不存在或已软删 ⇒ `404`，`details.templateId`。
  响应 `{ "template": { …十一键… } }`，`updated_at` 被写成应用侧时刻（`macros.js:381-386`）。
- **`DELETE /:id`** 删模板（**三分支**，判定与删除同事务 + 行锁 `FOR UPDATE`，`macros.js:448-504`）：
  响应形状随分支变——① 零引用 ⇒ `{"mode":"deleted","assignmentsRemoved":0,"notifications":0,"macroRuns":0}`；
  ② 只有订阅、无执行账无通知 ⇒ 物理删 + 级联删订阅 ⇒ `{"mode":"deleted_with_assignments","assignmentsRemoved":<n>,"notifications":0,"macroRuns":0}`；
  ③ 有 `macro_runs` **或** `notifications` ⇒ **只能软删** ⇒ `{"mode":"soft","assignmentsRemoved":0,"notifications":<n>,"macroRuns":<n>,"template":{…}}`。
  已软删的再删一次 ⇒ 仍是 `200` 且 `{"mode":"soft","alreadyDeleted":true,…}`（天然幂等）。模板不存在 ⇒ `404`，`details.templateId`。
  为什么有账就不能物理删：执行账与已发出的通知是**既成事实**，抹掉定义就没人能解释它们。
  ⚠ 通知引用是**间接**数的（`notifications.macro_run_id → macro_runs.assignment_id → macro_assignments.template_id`，
  `macros.js:414-425`）：表里没有直连模板列也不等于「零引用」。

#### 4.24.12 管理台执行账：`/api/admin/macro-runs`、`/summary`、`/:id`

三条都 `GET`、都过入口 `requireAdmin`（同 §4.24.11）。匹配顺序是契约的一部分：
`/macro-runs/summary` 必须排在 `/macro-runs/:id` **之前**（`http.js:1960` vs `:1963`），否则字面量 `summary`
会被当成 run id 吞掉 ⇒ 变成 `404`。

- **共用筛选**（列表与 summary 用**同一份** WHERE，`macro-routes.js:308-325`——summary「跟着筛选变」靠的就是这个，
  两处各写一遍迟早漂）：`templateId`、`status`（枚举 `pending`/`running`/`done`/`skipped`/`failed`/`superseded`，
  `macro-kinds.js:90`）、`verdict`（五值，同上）、`userId`、`from` / `to`（ISO 时刻，非法 ⇒ `400`，
  `details.field='from'|'to'`，`macro-routes.js:48-55`）。非法枚举一律 `400 validation_failed` +
  `details.field` / `details.allowed` / `details.received`。
- **`GET /api/admin/macro-runs`**：额外读 `page` / `page_size`（**页码式分页，#1213 §1.3**：`page` 从 1 开始、非法 ⇒ 1；
  `page_size` 缺省 10、上限 100、非法 ⇒ 10）。
  响应 `{ "items": [ … ], "pagination": { "page": n, "page_size": n, "total": n, "total_pages": n } }`
  （`total` = 同 WHERE 的 `COUNT(*)`；越界页 ⇒ 空 `items` + 真实元数据），稳定全序 `ORDER BY r.started_at DESC, r.id DESC`，
  `OFFSET = (page - 1) * page_size`。
  每一项是**十二键白名单**（`toAdminRunItem`，`macro-routes.js:339-356`）：`id`、`startedAt`、`templateId`、
  `templateName`、`userId`、`userName`、`anchor`、`criterion`、`status`、`verdict`、`durationMs`、`usage`。
  ⚠ 三条硬口径：① **不含 `sessionId` / `childSessionId`**（白名单映射，决策者 2026-11-15）；
  ② `durationMs` 是**推导值**（`finished_at - started_at`，账上没这列，未完成 ⇒ `null`，负数夹成 `0`）；
  ③ `usage` **恒 `null`**——`macro_runs` 还没有 token 记账列，用 `0` 冒充「没花钱」是假账。
  键名是 **camelCase**（与 §4.24.10 的列名形状**不同形**，别把两份 DTO 混着用）。
- **`GET /api/admin/macro-runs/:id`**：响应 `{ "run": { …同一个十二键… } }`，查无 ⇒ `404 not_found`，
  `details.runId`（`macro-routes.js:383-393`）。无参数面（`cursor`/`limit` 写了也不读）。
- **`GET /api/admin/macro-runs/summary`**：响应逐键 `{ "triggered": n, "done": n, "skipped": n, "failed": n,
  "byVerdict": { "pass": n, "red": n, "no-op-claim": n, "needs-human": n, "unclassified": n }, "usage": null }`。
  ⚠ **`byVerdict` 的分母是 `done`（有判决的），不是 `triggered`**：每个桶都是 `COUNT(*) FILTER (WHERE verdict = '…')`，
  `skipped` / `failed` 的 `verdict` 是 `NULL` ⇒ 匹配不进任何桶 ⇒「各桶之和 == `done`」自动成立
  （`macro-routes.js:403-433`）。把 `unclassified` 桶写成 `verdict IS NULL` 会把 skipped/failed 吸进分母——
  这是本面最容易被「顺手优化」掉的语义。**无分页、无 `limit`**（一次聚合），`usage` 同样恒 `null`。
- **副作用**：三条都零（`SELECT` / 一次聚合）。

### 4.25 管理台审计日志读取（`GET /api/admin/audit`，issue #964）

`audit_log` 一直在被写（admin / git-credential / MCP 平台），本面是它的**只读读面**：
一条 `SELECT`，零写、零审计；鉴权同其余 `/api/admin/*`（非管理员 `403`，无会话 `401`）。

- **页码式分页（#1213 §1.3）**：`page` 从 1 开始（非法 ⇒ 1）、`page_size` 缺省 10 上限 100（非法 ⇒ 10）；
  稳定全序 `ORDER BY a.id DESC`，`OFFSET = (page - 1) * page_size`。`total` 是与主查询**同 WHERE** 的 `COUNT(*)`
  （同一组筛选：`action`/`actor`/`target`/`from`/`to`）。旧的 keyset `before` 游标已退役。
- **`action`**：**前缀**匹配；通配符 `%` 只作**参数值**递驱动（`LIKE $n`），绝不拼进 SQL 文本（防注入）。
- **`actor`**：表里存的是 `actor_id`（uuid）——传 uuid ⇒ 直接比 `actor_id`；否则按 `users.login` 解析（`LEFT JOIN users`）。
- **`from` / `to`**（issue #946 ④）：按 `ts` 的**闭区间**过滤（`ts >= from` ∧ `ts <= to`）。值可以是 ISO 8601
  或任何 `new Date()` 能解析的时刻；**非法值 ⇒ 静默忽略**（同本面其余参数，不报 400）；`from > to` ⇒ 空结果、不报错。
  `audit_log.ts` 上有 `audit_log_ts_idx`。⚠ 边界是**精确时刻**：前端按分钟粒度选 ⇒ 要含 `12:00` 这一整分钟，`to` 得选到 `12:01`。
- **`format=csv`**（§4.25a）不看分页参数，仍导出当前筛选的全量（上限 `AUDIT_EXPORT_MAX`，超限带 `X-Audit-Truncated: 1`）。
- **响应**：`{ items: [{ id, at, actor, action, target, details }], pagination: { page, page_size, total, total_pages } }`。
  `at` 由 `ts` 格式化为 ISO；`actor` 优先给可解析的 `login`、否则回落 `actor_id`、否则 `null`；
  `details` **原样透传**（不改形状）。越界页 ⇒ 空 `items` + 真实元数据（不 404、不报错）。

**写侧约定（前端展示时不得重新往 `details` 里添值）**：hub 调用那条只记形状（`fde`/`slug`/`tool`/`outcome`/`durationMs`，
**不含** `args` 与结果正文）；MCP 凭据那条只有 `{ slot, set }`（**绝不**含明文的值）。本约束由
`portal/test/audit-view-964.test.js` 的源码级断言钉住。

#### 4.25a 片 B 增量（#986：`target` 筛 + `format=csv` 导出 + `actions` 投影）

在 §4.25 的读面上**只增不改**（既有参数语义一字不动）：

- **`target`**（新增）：**前缀**匹配，与 `action` **同一条转义口径**——`
  %`、`_` 先转义再拼 `%`，SQL 文本只写 `a.target LIKE $n ESCAPE '\\'`（`%`/`_` 只作参数值，
  绝不拼进 SQL 文本）。读面：**空值忽略**（不报 400）；**非空一律当前缀，不做格式校验**（没有「非法 `target`」
  这个概念：任何非空字符串都是一个合法前缀，包不上就返回空集）。
  **索引**：现网只有 `audit_log_ts_idx` 与 `audit_log_actor_idx`（`docs/data/schema.sql:481-482`）；
  `audit_log_target_ts_idx` 是**片 C** 才加的迁移（计划见 `docs/design/admin-audit.md` §7）——在那之前
  `target LIKE` 走**全表扫**，现量级 ~4 千行可接受（不是已落地的优化，别当成现有索引在承诺里）。
- **`format=csv`**（新增）：导出**当前筛选**的结果（不看分页：CSV 路径不读 `page` / `page_size`，上限仍为 `AUDIT_EXPORT_MAX`）。
  - 上限常量 `AUDIT_EXPORT_MAX = 10000` 行；**超限截断**并在响应头 **`X-Audit-Truncated: 1`** 告知（不静默）；
    未超限则不带该头。
  - `Content-Type: text/csv; charset=utf-8`；`Content-Disposition: attachment; filename="audit-<YYYYMMDD-HHmmss>.csv"`
    （时间取 **UTC+8**）。
  - **列固定** `id,ts,actor,action,target,details`（行分隔 CRLF）；`details` 先 `JSON.stringify` 再按 **RFC4180**
    转义（含 `,` `"` CR LF ⇒ 双引号包裹、内部 `"` 双写）。
  - **防 CSV 公式注入**：单元格**跳过前导空白/控制字符**后，首个非空白字符 ∈ `=` `+` `-` `@` ⇒ 前置 `'` 抑制
    （导出的都是**别人**的行，不能赌其中没有以这些字符开头的 target/actor）。为什么要跳过前导空白：
    `" =1+1"` 首字符是空格，只看首字符就不会加 `'`，而 Excel / Google Sheets / LibreOffice 导入时会
    **忽略前导空白**再判公式 ⇒ 照样被执行。纯空白/纯控制字符单元格不算公式（不被误伤）；`" -2"` 这类
    **刻意误伤**——宁可多一个引号，不可漏一个公式。
  - **导出本身写一条审计** `admin.audit_exported`（`actor_id`=导出者，`details = { rows, truncated, filter:
    { action, actor, target, from, to } }`）——导出是「把别人的私域操作记录带走」，要记账；best-effort，
    审计写失败**不会**把已生成的下载变成 500。`filter` 记的是**实际生效**的筛选（与 SQL 的 `WHERE` 一一对应）：
    空值与非法 `from`/`to` 一律 `null`（没参与过滤就不记，不能把无效输入记成「筛过」），生效的那端记
    规范化后的 ISO；`actor`/`target` 入账前去控制字符 `[\u0000-\u001f\u007f]` 并截 256（口径同
    `portal/src/login-audit.js` 的 `auditLogin`；**只影响记账文本**，参与 SQL 的仍是原值）。
- **`GET /api/admin/audit/actions`**（新增）：返回 registry（`portal/shared/audit-actions.js` 的 `AUDIT_ACTIONS`）
  全部动作的只读投影 `[{ action, labelKey, severity, fields }]`（响应根就是数组），供前端做动作下拉与
  `details` 列的 `fields` 渲染。**只读、零审计**（每次挂载都发，同 `GET /api/admin/prompts` 口径）；
  鉴权同其余 `/api/admin/*`（非管理员 `403`，无会话 `401`）。前端用 `labelKey` 做动作名翻译，
  映射里没有的动作（历史行 / 新动作）回落显示原动作名，不报错、不吞行。

口径与测试：`portal/test/audit-view-964.test.js`（⑧ 组：target 前缀/转义、CSV 响应头/列/防公式注入（含**前导空白**
绕过与纯空白不误伤）/RFC4180（用**引号感知**解析验往返，不按 CRLF 拆行）/截断（10001 行截断 + **恰好 10000 行**
不截断的边界）/导出记账（`filter` 只记生效值、非法 `from` ⇒ `null`、actor/target 去控制字符并截 256）、
`/actions` 全量投影与零审计）；前端 debounce 窗口内作废旧请求/旧游标的两条交错用例见
`portal/frontend/src/views/AdminAuditView.spec.ts`。

## 5. SSE 事件流（`GET /api/sessions/:id/events`）

### 5.1 传输语义

- **SSE 而非 WebSocket**（规格 §10.2）：事件单向，输入走 `POST .../messages`。
- **事件先落 DB，portal 从 DB 读并推流**（规格 §10.2 / D7）：portal 重启不杀正在跑的 run；`seq` 由宿主在落库事务内**逐事件原子 +1 分配**（`UPDATE chat_sessions SET last_seq = last_seq + 1 ... RETURNING`，`UNIQUE(session_id, seq)` 兜底），**每个 session 内严格单调递增、无空洞**——不存在「并发落库产生合法间隙」的情况（runner §7.3）。
  （⚠ 本句写于 #502 之前：「**无空洞**」这一半已作废，跳号自 #502 起合法，口径见紧下面那条实现注记与
  `docs/data/model.md` §1.12；「严格单调递增」与「不是并发造成的间隙」两半仍然成立。）
  > **实现注记（issue #502，#25 裁决的续集）**：**「无空洞」自本单起彻底不成立**——① stream 档碎片
  > （`assistant_delta` / `reasoning_delta` / `tool_call_delta`）**不分配 `seq`**（只转发，见 §5.3 表里那三行），
  > ② U3 写循环去掉了「先 `SELECT` 查重」的预检，重复投递会先烧掉 `seq` 再由 `ON CONFLICT DO NOTHING` 丢掉。
  > 结论对客户端不变、但更强：**跳号不是丢事件**，`chat_sessions.last_seq` 仍单调、`UNIQUE(session_id, seq)` 仍兜底。
  > 下面 #25 那段关于「空洞」的措辞保留在原文里，但**它那句「无空洞只对 `messages ∪ run_events`
  > 联合序列成立」也自本单起作废**：D-8 去掉逐事件的 `SELECT 1` 预查后，重复投递会**先烧掉一个 `seq`**
  > 再由 `ON CONFLICT DO NOTHING` 丢掉，而那一号 **`messages` 与 `run_events` 两张表都不落行**
  > ⇒ **联合序列同样有洞**（依据：`portal/src/internal.js` 的 U3 写循环与
  > `portal/test/internal-delta-not-persisted.test.js` 里「seq 允许跳号」那条用例）。
  > 口径收敛成一句：**`seq` 只保证单调**（它是回放游标，不是无洞的序号），`UNIQUE(session_id, seq)` 仍兜底。
  > **补发不再只依赖 DB，但也只看内存（形态 M）**：断线重连时「已经流出去、但按定义不落库」的那段
  > **当前轮**正文由 portal **进程内累加器**（`portal/src/run-partial-buffer.js`）补出。
  > **没有 DB 回落**（#502 之前那层「退回库里那一行 `partial_output`」已随该种行一起删除）：
  > 已完成轮次的正文是 `round_end.final_text`、那半轮是 `run_end.payload.partial_text`，两者都在
  > §4.4a-1 的**历史投影**里；补发通路只负责**还在流的那一轮**，越界去库里拼一份「看起来像流式」的正文
  > 就是拿已完成轮次的终稿冒充未定稿。**内存没有 ⇒ 一帧都不发**（也不发空帧去清气泡）。
  > **也没有占位帧**：`source:'none'` 那类占位现在只在历史投影里出（§4.4a-1 判据 3）。
  > 补发顺序仍是**「库里已定稿的事件 → 未完稿快照」**，快照帧**不带 `id:`**（碎片没有 seq 坐标系，
  > 进了 `Last-Event-ID` 就等于下一次重连拿一个不存在的 seq 当游标）。
  > **形态 M 删掉了 `uptoSeq` 闸门**：碎片不落库 ⇒ 它没有 seq，而 `Last-Event-ID` 是 seq ⇒ 两套坐标硬比，
  > 比赢就漏发（少一段还没写完的正文，刷新即回）、比输就重发（把已有正文再盖一遍）。替代判据是
  > **两端对同一个事实**：快照帧带 `roundSeq` = 服务端那一轮 `round_start` 的 seq（事实档，本来就有 seq），
  > 前端记下**自己观测到的**该 run 当前轮起点 seq，**两个都匹配（run + roundSeq）才覆盖气泡，否则整帧丢弃**。
  > 服务端因此**不再猜水位线**（`lastEventId` 再大也照发，重复由前端丢弃兜住）。
  > 首次连接（无 `Last-Event-ID`）仍然一条历史都不补发（下面第 3 条不变）；已标终态的 run 也不再出快照
  > （它的内容已经在 DB 里，走历史投影）。
  > 快照帧的字段（`event: partial_output`，**无 `id:` 行**）：
  >
  > ```jsonc
  > { "session_id": "s_3kd9", "run_id": "9d3b2f1e-...",
  >   "roundSeq": 143,          // 服务端那一轮 round_start 的 seq；没观测到就是 null（前端据此整帧丢弃）
  >   "round": 2,               // 轮号（展示用，对账只用 roundSeq）
  >   "text": "还在流的那段正文", // 只含**当前这一轮**；换轮就重置（不跨轮拼成一句界面上没出现过的话）
  >   "reasoning": "…",         // 独立累加，不随轮重置；前端今天不展示，人工排障用
  >   "chunks": 42,             // 本轮正文片数（不是 reasoning 的片数）
  >   "truncated": false,        // 本轮正文超过缓冲上限 16384 才 true
  >   "textSegment": 3,         // **正文段代际号**（261115-01 复审 ② 的 additive 键，语义见下面那条注记）
  >   "source": "memory",        // 形态 M 之后恒为 memory：没有 'db' 回落，也没有 'none' 占位
  >   "ts": "2026-11-13T09:00:02.130Z", "type": "partial_output" }
  > ```
  > **`textSegment` = 正文段的代际号（261115-01 复审 ②，additive 键）**：上面 `chunks` / `roundSeq` /
  > `truncated` 三个键的语义**一字未动**，本键只是**多出来**的一个单调不减计数。
  > · **语义**（服务端侧，`portal/src/run-partial-buffer.js`）：只在**正文段边界** +1，两处——
  >   ① `round_start`（本轮正文槽位重置，与 `chunks` 归零同一处）；② durable `round_end` 插入成功后
  >   提交后的 `closeRound`（`internal.js` 的 COMMIT-后通道 ⇒ `closeRoundText`）。
  >   **其余任何路径都不加、不清零、不回退**（包括碎片累加、截断、重投去重）。
  >   为什么不能用 `chunks` 当代际信号：它在那两处同样**归零**，新段也从 0 起 ⇒ 旧段 5 片、新段 2 片
  >   会被当成「更旧的快照」丢掉。
  > · **前端用途**（`portal/frontend/src/composables/useEventStream.ts` 的 `case 'partial_output'`）：
  >   区分两种「快照比当前正文短」，而**文本形状分不出它们**——
  >   ① 「新的一段」（哪怕更短、哪怕恰好是旧那一段的前缀）⇒ **接受**；
  >   ② 「同一段被 `textCap`（16384）夹过的那一份」⇒ **忽略**（#513 E2 的截断保护，不许被本键改动）。
  >   规则三条：代际**大于**本连接已记录的 ⇒ 接受并推进记录；**等于**且快照是当前正文的严格前缀 ⇒ 忽略；
  >   **小于**已记录的 ⇒ 忽略（过期一代，不推进记录，否则水位线会倒退）。
  > · **兼容性**：纯 additive ⇒ **旧客户端不读它**（照旧只走上面那条前缀规则），多发一个键不破任何既有口径。
  >   帧里**缺** `textSegment`（旧后端）或本连接**从未**观测过该 run 的代际号（刚重连）⇒ 前端**退回前缀规则**
  >   （**不报错、不崩**）。⚠ 但这条兼容口径仍是**保守**的，「不报错不丢帧」是说过头了：旧后端下若同轮
  >   正文**合法地**变短、且恰是当前正文的**严格前缀**，那一帧会被**忽略**（宁可不覆盖，也不抹掉用户
  >   已经看到的那段后缀；实现见 `useEventStream.ts` 的「规则 2 / 两个兜底档」，有用例钉住）。刷新或下一帧
  >   变长就补得回来 ⇒ 代价是「一时少一段」，不是「丢一帧」。
  > · 本键**不进** `Last-Event-ID` 坐标、**不落库**（与快照帧本身同生命周期）、**不是**轮号（轮号是 `round`）。
  >
  > **单副本前提（形态 M 明确接受的限制）**：累加器与 SSE hub 都是 **per-process** 的 ⇒ 本节的补发能力
  > 假设 portal 单副本部署。多副本时「断在另一个副本上」必然看不到那段正文（表现 = 少一段未定稿，
  > 不是脏数据），要跨副本补发得先把累加器换成共享存储（登记在 §8.125 的后续里）。
  > **已接受损失（缓冲 LRU 逐掉活跃 run，issue #515；裁决 = ② 轻量版 + ③ 同做，261115-11 / 工单 fix-261115-11；，原始取证 §8.126.4）—— 潜伏项，现已显式接受**：
  > 缓冲的条目上限 `maxEntries = 32`（`run-partial-buffer.js` 的 `PARTIAL_MAX_ENTRIES_DEFAULT`）。
  > ⚠ **N=32 的来源要说准：它是内存槽上限，不是并发上限，也不是任何「平台允许同时跑几个 run」的声明**——
  > 单 entry 两路（`text` / `reasoning`）**各自**夹到 `textCap` 16,384 字符 ≈ 64 KB ⇒ 全表 32 × 64 KB ≈ 2 MB；
  > 取 32 而非 256 的理由是「**当前部署**下单 portal 进程同时跑的 run 是个位数 ⇒ 十倍余量，多出来是常驻浪费」（**不是**代码上限，见下一条）（算术在
  > `run-partial-buffer.js` 文件头）。它**不与 portal 级 active-run 上限绑定**——那种上限今天不存在（见下面裁决 ①）。
  > `evictOne()` **优先逐已终态的 entry**（`markTerminal` 标过的那些）；只有当**同时 >32 个活跃 run 且一条终态
  > 条目都没得逐**时，它才必须逐一个**仍在流**的 run。
  > **后果有两种形态（工单 #515 原文只写了第一种；第二种是 261115-11 复现时实测补的，它已由 #545 修掉）**：
  >   · **形态 ①：逐出后该 run 不再吐字** ⇒ 槽位不重建 ⇒ `runEndPartialKeys` 读到空快照 ⇒ `run_end` 里
  >     **不加 `partial_text` 键** ⇒ 那半轮正文永久丢。已跑完的轮次仍在（`round_end.final_text`），两处都空
  >     则历史里只剩 §4.4a-1 判据 3 的**占位项**（表现 = 「那段没了」+ 一行中性提示，不是脏数据）。
  >   · **形态 ②（#515 时的行为，现已修）：逐出后该 run 继续吐字** ⇒ 后续碎片把它**重建成一个 blank entry**。
  >     当时终态直接写出**一段从中间起笔的尾巴**（逐出之前那段永久丢，内存与库里都没有它，也没有 DB 回落），
  >     而**没有任何标记说明它是尾巴**：`partial_round` 掉到 `0`（轮号随 blank 一起没了）、`chunks` 从 0
  >     重开、`textSegment` 回落到 0、`roundSeq` 掉到 `null`。⚠ **尾巴比缺字段更坑：缺字段是中性占位，
  >     尾巴冒充整段** —— 有 `partial_text` ⇒ 历史投影**不出**占位项 ⇒ 用户把一段「看着完整、其实从半句开始」
  >     的正文当全文；而 `roundSeq: null` 会让本节的补发判据（「run + `roundSeq` 两端都匹配才覆盖气泡」）
  >     **整帧丢弃** ⇒ 重连也补不回来。
  >   · **现口径（#545 已修，工单 fix-261127-18，裁决 = 「宁缺毋伪」：不写尾巴，而不是给尾巴加标记）**：
  >     缓冲自己**记住「谁被以活跃态逐出过」**（`run-partial-buffer.js` 里的 `tailOnlyRuns` 有界集合，
  >     上限 = `maxEntries`，超出按插入序丢最老；`drop()` / `markTerminal()` / `clear()` 会清掉该 runId ——
  >     已终结的 run 不该长期攥着记账），新建槽时（`observe()` **与** `stage().observe()` 共用的那个入口，
  >     真实写路径走的是 `stage()`）给它打上 **`tailOnly: true`**；快照 `view()` additive 地暴露它
  >     （没被逐出过的槽照旧给 `false`，不新增「键缺席」那种第二语义），而
  >     **`runEndPartialKeys()` 见到 `snap.tailOnly === true` 就返回空对象** ⇒ `partial_text` /
  >     `partial_round` / `partial_truncated` **一个都不写** ⇒ 终态 `run_end` 的 payload 逐字回到
  >     「无正文」那条既有路径 ⇒ 界面走 §4.4a-1 判据 3 的**中性占位**（「那段没了」）。
  >     选它而不选「写一个 `partial_incomplete: true`」的理由：后者要改动前端（还要先处理「`roundSeq`
  >     为 `null` 时整帧丢弃」），而**少一段是「一时看不到」，假一段是「看到了错的」**。
  >     两条通道现在都不会把半截当全文：终态不写正文，补发帧的 `roundSeq` 仍是 `null`（被前端闸②丢弃）。
  >     ⚠ **尾巴不是永久刑**：被逐出后该 run 又跑到了**下一轮**（观测到新的 `round_start`）⇒ 那一轮的开头我们
  >     确实拿到了 ⇒ `tailOnly` 解除，终态照旧写键（过度收紧 = 白白少一段）。
  >     ⚠ 本单**不改逐出策略**（`observe()` / `stage().commit()` 里的 `while (entries.size >= maxEntries) evictOne();`
  >     在「一条都逐不掉」时是死循环，实测 `rc=124`）⇒ 逐出仍会发生、`evictedActive` 仍会跳，只是被逐出的那段
  >     正文**不再冒充整段**。判据：`portal/test/healthz-partial-buffer.test.js` 的 `#545 …` 三条用例
  >     （尾巴不落库 / 未被逐出的 run 三键照旧 / `roundSeq === null` 的尾巴不许被当成可补发的整段）。
  > 今天**没踩到**，但要说准：**这是部署现状，不是代码保证**。逐出活跃 run 需要**同时 >32 个活跃 run**，而活跃并发 = Σ(每个 agentd 的 capacity)——缺省 **2/agentd**（`runner/agentd.js:15-17`，`ERIX_AGENTD_CAPACITY` 可调），portal 侧**没有**全局上限，认领是 `FOR UPDATE SKIP LOCKED` **逐行放行**（`portal/src/internal.js:257-280`，**不是全局串行**）。261116 现网读数：6 个 `fde-*` 容器 ⇒ 并发上界约 12；此刻库里 `status in ('running','queued')` 的 run = **0**（另有 1 条 `cancelling`）——**这是某一刻的快照，会随负载变**，别当常量引用。**FDE 数 × 2 越过 32（约 17 台）就会开始逐活跃 run**，那时 `evictedActive` 会跳（见下面的可观测面）。
  > **可观测面（裁决的 ② 轻量版）**：逐出活跃 run 会计 `stats().evictedActive` 并打一条 `log.warn`（这两半
  > 本单之前就有），本单补的是第三半：**`GET /healthz` / `/api/health` 的 200 响应多带一块
  > `partialBuffer: { entries, maxEntries, evictedActive }`**（`portal/src/http.js#partialBufferHealth`）——
  > 三个整数，**不放 run id、不放 sessionId、不放正文片段**（健康端点的响应会被人整段贴进工单与日志）。
  > `status` 语义一字未动、**503 分支形状不变**、不新增端点与鉴权面；容器健康检查判的是**进程退出码**
  >（`cli.js#healthcheck` 只看 `res.ok`，实测容器健康日志里的 Output 就是一行 `ok`，body 根本不进判据）
  > ⇒ 往 200 里加字段对它结构性安全。portal 至今**没有** `/metrics`（现查 `grep -rn metrics portal/src` = 0 命中）
  > ⇒ 这块读数是它唯一的对外数字；**没有做成事件**也是裁决的一部分：不新增宿主诊断事件（那要动 SSE 白名单 +
  > 前端 + `event-surface-contract.test.js`），也**不**借用 `persistence_capability_degraded` —— 那个类型是
  > **引擎发射**的（§5.3 第 20 类，`orchestrator.js`），portal 拿它说自己的事 = **谎报发射方**。
  > **与 #502「明确接受的损失」的边界（两条不许互相豁免）**：#502 那条覆盖的是「**portal 重启 ∧ 无终态正文**」
  >（进程没了 ⇒ 内存全清）；本条是「**同副本内、被自己的上限逐掉**」。同理，上面那条**「单副本前提」也不兼任
  > 本条的豁免**：那条说「跨副本不可见」，本条说「同副本内被逐」，两个成因不同。
  > **裁决 ①（把缓冲容量与 portal 级 active-run 硬上限绑定 ⇒ 结构上排除逐出）本单不做**：portal 今天没有
  > active-run 硬上限（认领是 `FOR UPDATE SKIP LOCKED` 一条条来，并发只受 runner 数量与会话租约约束），
  > 现造一个的爆炸半径超出一个缓冲修复 ⇒ 留后续单，不在本单预支。⚠ 后续修它时注意两条实测：(a) `observe()`
  > 与 `stage().commit()` 里的 `while (entries.size >= maxEntries) evictOne()` 在「一条都逐不掉」时是**死循环**
  >（把 `evictOne` 改成「全是活跃就直接 return」的变异实测 `rc=124` 挂死，不是变绿）⇒ 不能只在那里 `return`；
  > (b) `maxEntries` 目前**没接 config / env**，只活在构造参数的默认值里。
  > **实现注记（issue #25 裁决）**：「无空洞」只对 **`messages ∪ run_events` 联合序列**成立（两表共用 `chat_sessions.last_seq` 分配器，schema.sql §3）；SSE 只推 `run_events`，故**事件流单独看存在合法空洞**（user 消息、assistant 回写各占一个 seq）。因此客户端**不得**以「seq 跳号」作为重连触发条件（会把合法空洞误判为丢事件，重放后仍跳号 → 无限重连风暴，实测复现）。丢失恢复路径：① 服务端 `resync` 控制帧（缓冲溢出，见下）；② 浏览器 `EventSource` 自动重连天然携带 `Last-Event-ID`（§5.2 补发 `seq > lastEventId`）。前端仅在收到 `resync` 时主动 `close()` + 以 `?last_event_id=<本地已知最大 seq>` 重连。
  > ⚠ **时间边界（261114-04 审计补）**：上面那句「无空洞只对联合序列成立」**写于 #25，已被 #502 推翻**——
  > 重复投递先烧 `seq` 再被 `ON CONFLICT DO NOTHING` 丢掉 ⇒ 那一号两张表都不落行，**联合序列也不保证无洞**
  > （见上面那条 #502 注记与 `docs/data/model.md` §1.12）。原文留着是取证它当时的口径；本注记**仍然有效的部分**
  > 是后半句：客户端不得拿跳号当重连判据，丢失恢复只走 `resync` 与 `Last-Event-ID` 两条路。
- 响应头：`Content-Type: text/event-stream`、`Cache-Control: no-cache`、`X-Accel-Buffering: no`。
- 首连与每 15s 各发一次注释行 `: ping` **与命名事件 `event: ping`（data `{ts}`）**；`ping` 不占 `seq`，发射点是 `portal/src/http.js` 的 `writeSseEvent(res, 'ping', {ts})`。
- 响应建议携带 `retry: 3000`，指导浏览器断线重连间隔。
- **`resync` 控制帧**（宿主侧帧，**不属** §5.3 事件类型清单、不带 `seq`/`id`）：服务端补发前的缓冲溢出（上限 1000 条）时，portal 不再静默丢事件——向该连接写 `event: resync` + `data: {"reason":"buffer_overflow"}` 后 `res.end()`。该帧**不带** `last_seq`：重连游标由客户端用自己的本地水位线（已收到的最大 `seq`，含 `messages` 与 `run_events` 共用分配器造成的跳号）维护，服务端缓冲区里的最大 seq 不构成可靠游标（补发/写回窗口内可能漏）。客户端应立刻 `close()` 并以 `?last_event_id=<本地已知最大 seq>` 重连，由补发路径收敛（§5.2）。这是客户端唯一的主动重连触发条件（未知类型忽略原则仍适用于 §5.3 之外的其它扩展类型）。

每条事件的 wire 格式（**两档两个形状**，#502）：

**durable 档（落库、占 `seq`）**——带 `id:`，`id` 恒等于 envelope 的 `seq`，这是 `Last-Event-ID` 的依据：

```
id: 129
event: round_end
data: {"seq":129,"ts":"2026-09-12T09:00:02.130Z","session_id":"s_3kd9","run_id":"9d3b2f1e-...","type":"round_end","round":2}

```

**stream 档（不落库、不占 `seq`）**——**不带 `id:` 行**，envelope 里的 `seq` 是 **`null`**（键在、值为 null，
不是 0，也不是「没这个键」——现查 `internal.js#writeSessionEvent` 直接序列化 `ev.seq`）：

```
event: assistant_delta
data: {"seq":null,"ts":"2026-09-12T09:00:02.130Z","session_id":"s_3kd9","run_id":"9d3b2f1e-...","type":"assistant_delta","text":"好的"}

```

为什么不写 `id:`（#502）：`assistant_delta` / `reasoning_delta` / `tool_call_delta` 三类碎片只转发不入库
⇒ 它们根本没有 `seq` 坐标系；给上 `id:` 就等于把浏览器 `Last-Event-ID` 推到一个不存在的 seq 上，
下次重连从错误游标补发（钉在 `portal/test/internal-delta-not-persisted.test.js` 判据 ④）。
同样不带 `id:` 的还有补发快照帧 `partial_output`（§5.1 注记）与宿主控制帧 `resync`（见下）。
**前端判据**：不得假定「帧都有可用的 `seq`」（`null` 不是 0），也不得拿「有没有 `id:`」当错误信号；
只有带 `id:` 的帧参与 `Last-Event-ID` 游标（§5.2）。

### 5.2 `Last-Event-ID` 断线续传语义

1. 客户端（浏览器 `EventSource` 自动）重连时带 `Last-Event-ID: <seq>` 头。
2. portal 从 DB 补发该 session 中 **`seq` 大于该值**的全部历史事件（重放 SQL 里带着
   `type <> 'partial_output'`——形态 M 之后新代码不再产生这种行，这句是**防御性保留**，
   防的是迁移还没跑、库里残留旧行的窗口），**然后**按 run 追加未完稿快照帧（`event: partial_output`，
   见 §5.1 那条注记：**只读进程内累加器**、每个「有正文且未终态」的 run 一帧、`source:'memory'` +
   `roundSeq`、**不带 `id:`**、**不与 `Last-Event-ID` 比较**），再切到实时流。
3. 无 `Last-Event-ID`（首次连接）：**不补发历史**，只推连接之后的新事件——历史消息/状态由 `GET /api/sessions/:id`（含 `last_seq` 与消息列表）获取；前端如需从某点重放，可显式带 `Last-Event-ID` 或查询参数 `?last_event_id=<seq>`（两者等价，查询参数供非 `EventSource` 客户端使用）。
4. `Last-Event-ID` 大于当前 `last_seq`（如 session 已删）→ `404 not_found`；小于最小保留 seq（事件归档后）→ `410 Gone` + `{"error":{"code":"replay_unavailable", ...}}`，前端应回退到 `GET /api/sessions/:id` 全量拉取。

> ⚠️ 与归档策略的对应（model.md §4，决策者 2026-09，issue #3 评论）：**事件冷存导出暂不实施（P1/P2 不删除事件）**，因此 `410 replay_unavailable` **保留定义但当前不会触发**；前端仍应实现该回退分支以兼容将来启用归档。

> 也可用该端点做**事件重放**（P2 验收「断线重连不漏事件」即依赖本节语义）。

**连接态是界面事实，不只是传输细节（issue #867）**：本端点在**响应头之前**就能失败
（鉴权失败、会话不存在、`Last-Event-ID` 非法 400 / 越界 404），这类回包是**非 2xx 的 JSON 错误**。
按 SSE 规范，浏览器遇到非 2xx **直接判死这条流且不再重试**（`EventSource.readyState` → `CLOSED`），
而那个时刻历史正文已经渲染完了 ⇒ 界面看着完全正常、却再也收不到新消息。
所以前端把连接态当**对外契约**渲染（`connected` / `reconnecting` / `disconnected`，单一来源
`portal/frontend/src/composables/useEventStream.ts`）：`readyState === CLOSED` 以外的错误算「还在重试」
（沿用本端点下发的 `retry:` 间隔，不自建退避），`CLOSED` 算「已断开」并给手动重连入口——
重连就是一条带 `?last_event_id=<本地水位>` 的新连接，回到上面第 1、2 条语义。
**本单不改任何线上形状**（无新字段、无新事件）：判别需要的信息 `readyState` 已经给全了。

### 5.3 事件信封完整类型清单（对应规格 §10.1；LoopEvent 部分与 erix-agent v0.3.5 `src/loop.js:533` 的 LoopEvent union 一一对应，共 8 类）

所有事件共享信封：

| 字段 | 类型 | 说明 |
|---|---|---|
| `seq` | number \| null | 宿主落库时分配，session 内**单调递增**（允许跳号，见 §5.1 注记）。**只有 durable 档才有值**：stream 档碎片不落库 ⇒ `seq` 为 **`null`**（帧也不带 `id:`）；portal 合成的状态类事件（如第 17 类 `queue_update`）同样是 `null`。**前端不得把 `null` 当 0**；自造会话级事件不带 `seq` |
| `ts` | string | ISO 8601 UTC，宿主落库时间 |
| `session_id` | string | — |
| `run_id` | string? | 产生该事件的 run；portal 自造的会话级事件（`session_updated`、`ping`）**不带** `run_id` |
| `type` | string | 见下表 |

**类型清单**（前端 `switch` 必须覆盖全部；未知类型一律忽略并记日志，保证上游 additive 扩展向后兼容）：

| # | `type` | 来源回调 | 类型特有字段 |
|---|---|---|---|
| 1 | `round_start` | `onEvent`（LoopEvent 透传） | `round: number`（依据：`src/loop.js:1916`） |
| 2 | `attempt` | 同上 | `round: number`，`attempt: number`（1-based），`maxAttempts: number`（依据：`src/loop.js:1346-1351`） |
| 3 | `recovering` | 同上 | `round: number`，`attempt: number`，`maxAttempts: number`（provider 重试前发出，依据：`src/loop.js:1447-1452`） |
| 4 | `recovered` | 同上 | `round: number`，`attempt: number`（重试成功，依据：`src/loop.js:1413`/`1424`） |
| 5 | `usage` | 同上 | `round: number`，`usage: object`（嵌套 usage 对象，形如 `{input_tokens, output_tokens}`；依据：`src/loop.js:1355`/`1928`/`1960`。宿主若拍平为顶层 `input_tokens`/`output_tokens`，属宿主侧改写，须显式注明）。**#425 起宿主侧 additive 字段 `context_window: number`**：值 = 本 run 下行的模型上下文窗口（与喂给引擎 `modelMetadata.contextWindowTokens` 同一个数，#309），**只在正整数时写键**，未配/脏值 ⇒ **整键缺席**（不写 0）；前端据此出「上下文占用 %」，没有就整段不出。引擎事件本身不带这个字段 ⇒ 不记为上游契约变更 |
| 6 | `tool_use` | 同上 | `tool_call_id: string`，`name: string`，`input: object` |
| 7 | `tool_result` | 同上 | `tool_call_id: string`，`name: string`，`result_digest: string`，`duration_ms: number \| null`，`ok: boolean`（**issue #283 → #299**：`duration_ms` 可为 `null`。erix-agent **0.20.0** 起引擎把时长写进 `tool_result.erix.durationMs`，**真执行过的四种返回形态（string / number / `{content,metadata}` / 抛异常）都会给值** ⇒ 本站 #283 那层装配期临时计时闸（`runner/lib/tool-duration.js`）已撤。仍没有值的只剩三种状态：judge 拦截、unsafe 重放被中止、executor 未 settle 就被中止（上游 `TOOL_RESULT_CONTRACT.engine.fields.durationMs`）。runner 映射**只**读 `erix.durationMs`（#303：erix-agent 0.34.0 后旧键 `duration` 已退役，原先「旧记录（一代内）回退顶层 `duration`」那层已于 #303 删除）；缺值一律 `null`，**不伪装成 0**，前端据此不渲染时长） |
| 8 | `round_end` | 同上 | `round: number` |
| 9 | `assistant_delta` | `onDelta` | `text: string`（增量文本片段）。**#502：不落库、不占 `seq`**（SSE 帧不带 `id:`），dev 实测平均 2.09 字符/片 |
| 10 | `reasoning_delta` | `onReasoningDelta` | `text: string`（推理增量片段）。**#502：不落库、不占 `seq`**（前端 P1 本来就不展示推理增量） |
| 11 | `tool_call_delta` | `onToolCall`（参数增量）。**#502：不落库、不占 `seq`**，并已从 §4.4a 下发白名单摘掉（成形后的参数在 `tool_use.input` 里，历史侧本来就该看那条） | `tool_call_id: string`，`name?: string`（仅首帧），`arguments_delta: string`（JSON 文本片段，前端按序拼接得完整入参） |
| 12 | `judge` | `onJudge` | `kind: "round"\|"intercept"`，`action: "judge_done"\|"nudge"\|"continue"\|"executed"\|"blocked"\|"degraded"`，`decision: {done, confidence, reason, evidence} \| null`，可选 `error: "timeout"\|"error"\|"parse"`，可选 `tool: {id?, name?, input?}`（依据：erix-agent v0.3.5 `src/loop.js:545-552` JudgeEvent typedef；对应 `judge_decisions` 表） |
| 13 | `run_end` | portal 由 U2 终态**合成**（数据源 = `runToolLoop` 返回值经 U2 终态载荷上报，worker 不再经 U3 发 `run_end`，runner §7.6） | `termination: { reason, detail? }`（**对象**，`reason` 取值集合见 §4.1；`persistence_failed` 另带 `operation`/`phase`/`sideEffect`——runner 自 0.17.0 起原样透传引擎挂在错误上的 termination，见 §5.3 注与 issue #212；**0.18.0 起** `reason === "failed"` 的终局另带引擎 additive 字段 `errorCode`（上游 #176，值域由引擎定义，宿主不解释）），`usage: { input_tokens, output_tokens }`（整 run 汇总），`attempt`（第几次尝试，runner §7.6）；失败时附加 `error: { code, message, retryable }`（见 §6）；**attempts 耗尽那条**（`error.code = max_attempts_exceeded`，§9.11）**issue #288 起 additive 另带** `last_reason: string` / `last_silent_ms: number`（release 上报过 kill 信息时出现，没上报就**没有这两个键**） |
| 14 | `attempt_killed` | **portal 合成，两条产出路径**（不是引擎事件、不经 U3、不进 `run_queue`）：① **U12 release 的 requeue 分支**（`releaseRun`，issue #288 缺陷 B：agentd 还活着并 additive 上报 `killed_by`，§9.11）② **run 租约 reaper 的 requeue 分支**（`reapExpiredRuns`，issue #292：上报者自己已死、根本没有 release，由 portal 自己合成，§9.11 注记） | `attempt: number`（死掉的那次尝试，1-based = `run_queue.attempts`），`max_attempts: number`，`reason: string`（**开放值、无枚举白名单**：release 路径 = agentd 上报的 reason 原文，如 `watchdog_silent` / `worker_crashed`；**reaper 路径固定 `lease_expired`**），`killed_by: "watchdog" | "crash"`（`watchdog` = F6 执行期静默被判死；`crash` = worker 非预期退出；**reaper 路径固定 `crash`**——它无从区分看门狗与真崩，保守取值），可选 `silent_ms: number`（判死前的静默时长 = **最后一次 IPC 上报之后**算了多久，只有活着的 agentd 报得出来；**只在可信时出现，绝不写 0/null 冒充「有」⇒ reaper 形态固定不带**），可选 `next_retry_in_ms: number`（预留：portal 侧支持，当前 agentd 不发；reaper 也不发） |
| 15 | `tool_replay_decision_required` | `onEvent`（LoopEvent 透传，erix-agent 0.18.0 additive 类型；**仅在 `replayPolicy: "per-tool-declaration"` 下才会发**，本站自 issue #288 缺陷 C 起传该值） | `tool_call_id: string \| null`，`round: number`，`name: string \| null`（被中断的工具），`replay: string \| null`（引擎解析出的声明，当前只可能是 `"unsafe"`），`requires_host_decision: boolean`（引擎恒给 `true`），`partial_output_available: boolean`（快照里有没有已归档的部分输出）。语义：**该工具的上次执行被崩溃打断，引擎没有重放它**，模型同时收到一条 `is_error: true` + `executionStatus: "interrupted"` 的 `tool_result`（第 7 类），**是否重试由模型决定，引擎不自己重试**。⚠ 信封里的 `run_id` 是 station run id，而引擎事件自带的 `runId` 是 store key = `transcriptKey` = `session_id`（issue #81 P2）——runner 映射时落名 `engine_run_id` 以免同义不同（`runner/worker.js loopEventPayload`） |
| 16 | `persistence_error` | **引擎 `diagnostics.error` 通道**（**不是 `onEvent`**；本站接线在 `runner/worker.js` 的 `diagnostics: { error: … }`，映射在 `loopEventPayload` 的 `persistence_error` 分支）。erix-agent 0.23.0 起就有这条通道（`orchestrator.js:873`），`fatal: false` 一类也已存在（`:895` 宿主端口桥）；erix-agent#461 / 0.25.0 再加一类「剥掉折叠归档后重试一次」 | `port: string`（缺省 `"transcript"`），`phase: string \| null`，`operation: string`（缺省 `"unknown"`；实测致命那条 = 失败的 store 方法名，如 `appendRound`），`engine_run_id: string \| null`（**引擎 store key = transcriptKey = sessionId**，不是 station run id，#81 P2 老坑），`fatal: boolean`（**runner 归一：缺字段/脏值算 `true`**——宁可报重，不可把真失败刷成灰），`sideEffect`（引擎原样透传），`error: {name, message}`（**`stack` 刻意不透传**：那是宿主日志的东西，塞进 UI payload 只会淹没前端），`ts: string \| null`。**可见性口径**：`fatal === false` → 中性分隔行（不影响本次任务）；`fatal === true` → 界面交给 `run_end` 的 `persistence_failed` 红面，本事件只作可审计明细、不重复刷 |
| 17 | `queue_update` | **portal 合成（issue #370）**：入队 / 整队取回 / 终态出队（含被闸门挡下）三处推 |`steering: [{id, content}]`、`follow_up: [{id, content}]`（**恒为全量快照，不是增量**）、`blocked: string \| null`（暂停投递原因。**会出现在帧上的值域恰好三个**：`not_deliverable_at_terminal`（#805 起也发：用户必须看得见「这句为什么没发」）/ `container_not_running` / `deliver_failed`；界面按它出本地化文案，**服务端只发码不发话**，#294。**另两条不上的路径故意不发**（见本节尾注：认领 CAS 被别处终态抢先 ⇒ 内部返回 `claimed_by_other` 但不推帧；会话已归档或没了 ⇒ `drainAfterRunTerminal` 直接 `return null`，连码都没有，所以**不存在** `session_gone` / `session_archived` 这类上屏的码））、`delivered_run_id: string \| null`（**本帧存在的原因是一条队列输入被投出去了** ⇒ 这个 run 刚被建起来；前端只有在「本机没有活跃 run」时接管它，见下）、`delivered: object \| null`（**恒在场**：这一帧存在的原因若是「刚投出去一条」⇒ 它就是那句话当场变成的那条普通 user 消息（`postMessage` 的 user 消息回显体，含 `id` / `role:'user'` / `content` / `seq` / `run_id` 等）；非投递帧（入队 / 取回 / 失败）为 `null`。前端据此当场把它画成实时 user 气泡——队列是**状态**、投递后的那句话是**历史**，所以展示落点在**对话流**而非队列条（issue #799））。**信封 `seq` 与 `run_id` 均为 `null`**：它不是历史事件而是**状态**，真相在 `queued_inputs`，可由会话详情全量重建 ⇒ **不落 `run_events`、不进历史白名单、不参与回放**（同第 16 类之外的 `session_updated` 那一支）。 |
| 18 | `compaction_strategy_fallback` | **引擎 `onEvent`**（additive `LoopEvent`，erix-agent 0.25.0 上游 #464-A；发射点 `orchestrator.js:3193`） | `round: number`、`detail: string`（首句是**固定原文**，宿主可直接断言）、`runId`（= 引擎 store key = transcriptKey = sessionId，**不是** station run id，#81 老坑）。语义：**你配在 `context.strategy` 上的折叠策略没生效，实跑的是引擎库层默认的 `sliding-window`**（整轮丢头、不摘要）。条件：仅当 `context.strategy` **未配置**时发，每 run 恰好一条 ⇒ 本站恒配 `fold-llm`（#438 切片 B 起），**这条一响就意味着本站的配置没送到引擎**（#392 那个回归的机读信号）。界面：中性分隔行（`stream.event.strategyFallback`）；runner 另落一条 `warn` LOG（`runner/lib/engine-notices.js`）。 |
| 19 | `model_metadata_missing` | **引擎 `onEvent`**（erix-agent 0.18.0 上游 #182；发射点 `orchestrator.js:1040`） | `runId`（同上口径）、`detail: string`。**注意：本事件没有 `round`**（引擎不给，文案也不许编）。语义：模型上下文元数据取不到 ⇒ **本 run 的压缩闸门与聚合输出预算整条关闭**。本站 #309/#316 的行为级测早拿它当判据（「压缩关掉必须是可观测的」），但今天只有测试看得见——#421 之后实时 / 刷新 / LOG 三条路都看得到。界面：中性分隔行（`stream.event.metadataMissing`）。 |
| 20 | `persistence_capability_degraded` | **引擎 `onEvent`**（erix-agent 0.20.0 上游 #173 PR-B；发射点 `orchestrator.js:1011`） | `runId`、`method: string`（缺的那个 store 能力名）、`detail: string`。语义：宿主 store 没实现某个持久化能力 ⇒ **那一步整个 run 跳过（中途崩溃不可恢复）**，每 run 每个方法最多一条。本站**曾经**实现 `saveRunSnapshot`（旧名 `saveCheckpoint`/`appendCheckpoint` 只是引擎兼容别名），**2026-11-17 起已随 run snapshot 退役删除（issue #640）**：erix-agent 0.33.0 不再调用它（上游 `host-upgrade-guide-0.33.0.md` §2.2 已把它从能力面摘掉）⇒ 这个码对本仓**已不可能再因它而响**；一响就说明是别的 store 能力缺失（如 `appendRound` / `appendMessage` / `appendEvent`）。界面：中性分隔行（`stream.event.capabilityDegraded`）。 |
| 21 | `resume_journal_skipped` | **引擎 `onEvent`**（erix-agent 0.24.0 上游 #420/#421；发射点 `orchestrator.js:2525`） | `runId`、`round: number`、`reason: string`（当前实测值 `crash_round_assistant_not_in_ledger`）、`count: number`。语义：**崩溃那一轮的助手消息不在账上 ⇒ 那批工具结果本次没入账**，下一次恢复仍靠快照兜住。本站天天在恢复会话 ⇒ 可达。界面：中性分隔行（`stream.event.resumeJournalSkipped`，`count` 缺 ⇒ 「若干」，`round` 缺 ⇒ `?`，绝不拿 0 冒充，#283）。 |
| 22 | `run_outcome` | **引擎 `onEvent`**（erix-agent 0.21.0 上游 #165；记录体 `judge-record.js:105`，正常终局走 `termination.js:700`、抛错终局走 `orchestrator.js:1197`） | `runId?`、`model?`、`judgeModel?`、`rounds?`、`judgeRecordCount?`、`termination?`、`verification?`（全是条件写入，没给就**没这个键**）。语义：**每 run 恰好一条**的 run 级终局汇总（`runOutcomeEmitted` 去重）。**本站今天不展示它**：它与第 10 类 `run_end` 语义重叠（rounds / 终局）且无读者，故**不进 §4.4a 历史白名单也不进 `HISTORY_REPLAY_TYPES`**（订得到：水位线与 `hooks.onEvent` 观察面拿得到；runner 落一条 `info` LOG）。豁免理由钉在 `portal/test/event-surface-contract.test.js`——等 §12 台账 / 结算面板真用它时再接。 |
| 23 | `compaction_deferred` | **引擎 `onEvent`**（erix-agent 0.29.0 的 `LoopEvent` 联合类型新增；发射点 `orchestrator.js:4884`） | `round: number`、`reason: string`（当前实测值 `pending_tool_use`）、`detail: string`。语义：**本轮没折**——请求尾部是「有 `tool_use`、没 `tool_result`」的未结清回合（`max_tokens` 续写还在飞），折了就会把半截工具调用写成摘要或破坏 `tool_use`/`tool_result` 配对；下一轮对完整回合再折。界面：中性分隔行（`stream.event.compactionDeferred`，`round`/`reason` 缺 ⇒ `?`，绝不拿 0 冒充）；runner 另落一条 **`info`** LOG（每轮最多一条的正常推迟，不占 warn 面）。 |
| 24 | `budget_below_working_set` | **引擎 `onEvent`**（erix-agent 0.29.0 新增；发射点 `orchestrator.js:4056`） | `round: number`、`budgetTokens: number`、`workingSetTokens: number`、`suggestedBudgetTokens: number`、`repeatStreak: number`、`foldLayersOverBudget: number`、`attempts: number`、`detail: string`。语义：连续几次折叠后**工作集本身**仍超预算且模型在反复重读同一输入 ⇒ 引擎判定「预算装不下模型手上的东西」并**提前终局**（不再空转到 `max_rounds_cap`）。这是「预算配小了」的机读信号，与 §5.3 第 1 类的 `stall` 不同：它带**该配多少**的建议值。界面：中性分隔行（`stream.event.budgetBelowWorkingSet`）；runner 另落一条 **`warn`** LOG。 |
| 25 | `config_override_conflict` | **引擎 `onEvent`**（erix-agent 0.29.0 新增；发射点 `orchestrator.js:1271`） | `conflicts: [{path: string, key: string}]`（冲突叶子的 schema 路径与顶层键名，**只带路径与键名**，值不进事件）、`detail: string`。语义：`config.*` 与同名扁平键（或调用级 `config` 与装配口 `policy.config`）同时给了**不同的值**。**本站显式豁免、不刷时间线也不回放**：本站只写 `config.<组>.<叶>`（切片 A 迁移后的唯一拼写）⇒ 结构上不可能出现；真响了就是宿主代码 bug，账在 runner 的 **`warn`** LOG 里（`runner/lib/engine-notices.js`），时间线上没有用户可行动的信息。豁免理由钉在 `portal/test/event-surface-contract.test.js`。 |
| 26 | `continuity_injection_skipped` | **引擎 `onEvent`**（erix-agent 0.29.0 引入；发射点 `orchestrator.js:3419`）。⚠ 0.29.0 时它「经 `onEvent` 真发但不在 `LoopEvent` 联合类型里」（上游漏登记）；**0.30.0 起上游把 `continuity_injection_skipped` / `continuity_written` / `continuity_write_failed` 三条全补进了联合类型**，那条「联合外真发」的豁免理由**已失效** | `round: number`、`reason: string`（如 `pending_tool_use`）、`detail: string`。语义：本轮**没有注入**续接块。**本站显式豁免、不刷行也不回放**：本站在 `config.continuity` 与 `capabilities.hooks.continuityProvider` 上**都不传**（`handoff` 默认 `off`）⇒ 引擎连注入分支都进不去，本事件在本站结构上不可能出现。同一族里 `continuity_written` / `continuity_write_failed`（写者那一半）0.30.0 起**订得到**（联合类型要求），但同样**豁免**（handoff=off ⇒ 引擎不写不发；`write_failed` 另有一条 runner `warn` LOG）。 |
| 27 | `user_turn_guard_unrecoverable` | **引擎 `onEvent`**（erix-agent 0.30.0 的 `LoopEvent` 联合类型新增 8 类之一；发射点 `orchestrator.js:2716`） | `round: number`、`channel: string`、`reason: string`、`detail: string`（首句是固定原文）、`runId?`、`parentRunId?`。语义：请求视图违反「必须有 user 轮」不变式、且**所有回补都失败** ⇒ 请求**原样发出**，上游多半以 400 拒掉它。它是在那次 400 **之前**发的，所以是唯一归因信号。界面：中性分隔行（`stream.event.userTurnGuardUnrecoverable`，`round`/`channel`/`reason` 缺 ⇒ `?`）；runner 另落一条 **`warn`** LOG。**0.30.0 的 8 个新类型里本站只把这一类放进时间线**：另外 5 个（`tool_output_aggregate` / `continuity_written` / `continuity_write_failed` / `final_guard_extend` / `context_unknown_option`）是**写明理由的豁免**（见 `portal/test/event-surface-contract.test.js` 的豁免表），`forced_final` 与 `continuity_injection_skipped` 早在册。 |
| 28 | `host_steer_injected` | **引擎 `onEvent`**（erix-agent 0.32.0 的 `LoopEvent` 联合类型新增——0.32.0 **27 类 → 28 类，只多这一个、删 0**；发射点 `orchestrator.js:3300`，级别 `fact`） | `round: number`、`chars: number`（注入那条 user 轮的正文字符数，上游 #753 C1 钉了它）。语义：宿主经 `capabilities.hooks.nextUserTurn` 递进来的那句话**真的被注成了这条 user 轮**。**本站显式豁免、不刷行也不回放**：引擎只在钩子是个函数时才走到发射点（`orchestrator.js:3253` 早退），而本站**不传那个钩子**（现查 `grep -rn "hooks\s*:" portal runner | grep -v node_modules` = 0 命中）⇒ 结构上不产生该事件；即使开了，用户可见的反馈也已在 `queue_update`（§4.3a）与注入后的正文里，再加一行是同一件事说两遍。订得到（水位线推进、`hooks.onEvent` 观察面可见），但**不进 §4.4a 历史白名单也不进 `HISTORY_REPLAY_TYPES`**，同 `run_outcome` / `continuity_injection_skipped` 先例；决定与理由钉在 `portal/test/event-surface-contract.test.js` 的豁免表（只加前端 `EVENT_TYPES` 不写决定会被 S2 判红）。 |
| 29 | `textualized_tool_call` | **本站自造**（issue #243：终局正文是一段**被文本化的工具调用** —— 模型把 tool call 吐进 content，引擎当最终文本收下 ⇒ run 正常 `finished`，但交付报告可能没生成）。来源不是容器：worker 只在命中时在 U2 载荷里 additive 带 `textualized_tool_call: true`（+ 命中的那条特征名），由 `internal.js` 的 `finishRun` 在**同一个终态事务内**合成事件行（U3 那条路走不通：它的写闸是「租约有效」，而收尾时租约随时被清 —— #220 现查取证；同 `attempt_killed` 的 reaper 分支） | `chars: number`（**本站从收到的 `final_text` 自己算**，不取容器报的数）、`marker?: string`（命中的那条特征，≤120 字符的外来串，只用来出文案片段；没给就没有这个键。**上界与 runner 侧同一个命名常量**（`TEXTUALIZED_MARKER_MAX_CHARS`，两侧不许各写一个裸数字）：超长的片段由 **runner/agentd 丢在源头**（布尔照传），本站这侧的 400 只是契约闸 —— 它开在**事务之前**，真 400 会把整条终态打回（终态不写、不重试），一个纯观测性的片段不该有那种权力） | **进 `HISTORY_EVENT_TYPES`（第 29 类）**：这条事件讲的恰恰是「用户刷新来看这次交付了什么」的那一刻，实时看得见、刷新后消失就是它自己的缺陷（上游 erix-agent #182 的教训原样搬过来）。界面是**中性提示**，不是失败面 —— 红色面仍只由 `run_end` 负责（§2.5.1 第 3 条）；**不改 `termination.reason`、不改终态载荷任何既有字段**。判据：`runner/test/final-text-toolcall.test.js`（识别 + 特征集可配置 + 真样本）、`portal/test/textualized-toolcall.test.js`（事件落库 / 排序 / 幂等 / 校验 / 三处集合对账）、`portal/test/session-events-history.test.js`（**刷新后历史端点仍返回它**）、`portal/test/textualized-toolcall.test.js` 的 E3（**跨面行为**：拿 runner 真函数造的超长 marker 载荷过这道闸 ⇒ 终态照写）。**已知残余**：特征判据是逐字子串，正常交付若在代码块**外**裸写 `｜｜DSML｜｜` 这类标记会误报一条中性提示（代价是一条提示，不是把 run 判成失败；写进行内代码/围栏里不会误报） |
| 30 | `session_updated` | **本站自造**：会话标题更新（`portal/src/session-title.js` 推 `type: 'session_updated'`，前端 `composables/useEventStream.ts` 消费） | `title: string`；⚠ **不带 `seq` / `run_id`**（#777 A3） |
| 31 | `ping` | **本站自造**：公共 SSE 保活帧（见 §5.1 与 D 项修正） | `ts: string`；**不带 `seq` / `run_id`** |

> 说明与边界：
> - **第 18~27 类是 issue #421 / #438 / #442 补接的「引擎承诺、宿主订不到」那一族**（#421 = 2026-10-27，#438 切片 B = 2026-11-02，#442 = erix-agent 0.30.0 升级片）：erix-agent 对宿主承诺 **28 类事件**（`src/loop/orchestrator.js` 里 `LoopEvent` 的 `@property` 联合类型；0.29.0 是 19 类，0.30.0 涨到 27 类，**0.32.0（#499）涨到 28 类——只多第 28 类 `host_steer_injected`，删 0**；**0.33.0（#530）仍是 28 类，新增 0 / 删除 0**（261115 在 0.32 与 0.33 两份 `npm pack` 解包上各取一次 `LoopEvent` 联合类型逐名对账：两侧各 28 个、`added: []` / `removed: []` ⇒ 本版**无新增事件类**，本站三处白名单与豁免表零改动，对账测当场跑绿）；**这份清单由 `portal/test/event-surface-contract.test.js` 从已安装引擎源码解析，不再手抄**），而本站三处白名单（前端 `EVENT_TYPES` / 前端 `HISTORY_REPLAY_TYPES` / 本文件 §4.4a 与 `http.js` 的 `HISTORY_EVENT_TYPES`）此前只认 11 类。写入侧不过白名单（`internal.js` 直接 `INSERT`）⇒ 这 5 类**每轮都在往 `run_events` 里写，而浏览器一条都收不到**（#371-A 同形状：库里存着、读不出来）。对账测：`portal/test/event-surface-contract.test.js`（从**已安装引擎源码**解析联合类型，上游改联合类型、本站删监听、豁免没写理由、联合外真发的事件没决定都会红）+ `portal/frontend/src/composables/engineEventSurface.spec.ts`（行为面：订得到 / 能回放 / 文案不编数据）+ `runner/test/engine-notices.test.js`（LOG 那一半）。**新增一类时三处必须同步，且 `run_outcome` 那种「订到但不展示」的决定必须写进豁免表。**
> - 第 1~8 类是 **erix `LoopEvent` 的原样透传**（规格 §10.1：「`type: 同 LoopEvent`」），与 erix-agent v0.3.5 `src/loop.js:533` 的 LoopEvent union 一一对应（8 类，契约锚点见 principles §6）。**上游 additive 新增 LoopEvent 子类型时宿主原样透传**，前端按「未知类型忽略」规则处理即兼容（规格 §13.2-3 additive 原则）。
> - 第 9/10/11/13 类的字段形状在规格 §10.1 已锚定（**第 14 类 `attempt_killed` 是规格之外的宿主新增事件，规格 §10.1 没有它，字段以本表为准**——additive 新类型不破坏上游契约，§13.2-3）（`{text}` / `{termination, usage, compaction_stats}`；第 11 类规格写作 `{type:"tool_call_delta", ...}`，上表字段为宿主侧补全）。**注（#21 审计决策 ②）**：规格 §10.1 曾写作 `compaction_stats`（本决策已一并删除），该字段在宿主全链路（`runner/`、`portal/src/`）无透传实现、U2 终态载荷不携带——本表与 §9.6 统一按**实际字段集** `termination` / `usage` / `rounds` / `final_text`（+ `attempt`，失败时 `error`）描述，不再引用 `compaction_stats`。
> - `termination` 是**对象** `{reason, detail?}`（`persistence_failed` 另带 `operation`/`phase`/`sideEffect`），`reason` 取值集合以 erix-agent 0.18.0 的 `runToolLoop` 返回值契约为准：<!-- DRIFT:termination-reason:begin -->`reason ∈ {end_turn, no_tool, stall, max_rounds_cap, judge_done, continuation_exhausted, final_guard_unverified, aborted, failed, persistence_failed}`<!-- DRIFT:termination-reason:end -->（依据：`src/loop/orchestrator.js:511` typedef 的 9 值 + `:973-990` 的 `persistence_failed`；单一真相常量在前端 `lib/terminationReasons.ts`，与 §4.1 及 `docs/data/model.md` §1.7 逐项对齐）。宿主映射（**issue #212 修正**：0.18.0 的失败/中止走 `fail()` **抛异常**，完整 termination 挂在错误上）：runner 一律**原样透传** `err.termination`，引擎没给才回退 `aborted`/`failed`（`runner/worker.js` catch + `runner/lib/termination.js`）——所以引擎失败可以是 `failed` **或** `persistence_failed`（快照没落盘，崩溃恢复可能重复副作用，语义最重），用户主动停止 → `aborted`；正常结束 → `end_turn`（或 `no_tool` / `judge_done` 等）。前端有**两个**集合，别再混用（issue #236）：① **功能面**的 `RUN_FAIL_REASONS` 含 `failed` / `max_rounds_cap` / `aborted` / `persistence_failed` / `final_guard_unverified`——它决定「重试上一条」（#261B）与「终态后补拉 history」（#306），**`aborted` 仍在其内**；② **界面分级**的 `RUN_TERMINATION_SYSERR_REASONS` = ① 减掉 `aborted`（由①**派生**，不手抄）——只有它决定终态行刷红：`failed` / `max_rounds_cap` / `persistence_failed` / `final_guard_unverified` 红，其余（含 `aborted`）中性。理由：用户按「停止」不是故障（#236 §1）。**实时 `run_end` 与历史合成项 `run_termination`（§4.4a-2）共用这一条分级规则与同一份母语标签表**（`RUN_END_LABEL_REASONS`，除 `end_turn` 外的每个 reason 都有 zh-CN/en 标签；未知 reason 回落原文）。**erix-agent 0.18.0 起（上游 #176）**，`reason === "failed"` 的终局另带 additive 字段 `errorCode`：引擎把错误上已有的分类码原样透出（`timeout` / `rate_limited` / `auth` / `server` / `checkpoint_failed` / …），无分类码则为 `unknown`，**值域由引擎定义**；station 原样透传引擎 termination，因此运行时零改动即已下发（依据：`src/loop/termination.js:43-57`，在 `orchestrator.js:981-984` 调用），前端不解释其语义、也不新增枚举。**若宿主需额外区分「cancelled」这类 UI 语义，那是宿主从 `cancel_requested_at` + `termination.reason` 推导的展示态，不得冒充引擎取值**。**erix-agent 0.30.0 起（上游 #661）新增一个错误码 `summarizer_failed`**：`fold-llm` 的 LLM 摘要器失败（reject / 抛错 / 超时 / 回空文本）**不再静默降级为统计摘要**，而是抛 `KitError("summarizer_failed")` ⇒ run 以 `termination.reason === "failed"` / `termination.errorCode === "summarizer_failed"` / `error.code === "summarizer_failed"` / `retryable: false` 收场（归因分类在**异常**的 `details.kind` 上：`timeout` / `context_window_exceeded` / `empty_summary` / `error`）。失败那一折**一个键都不留**：没有 `compaction` 事件、轮记录里没有该折的 `foldedFacts`、折叠水位线不前进。宿主侧三处口径：① 前端把它翻成人话（`lib/terminationReasons.ts` 的 `RUN_ERROR_CODE_LABELS` → `stream.event.runErrorCode.summarizerFailed`，**不新增 UI 结构**：仍是既有红色 `.syserr` + `code=summarizer_failed` 后缀）；② runner 打一条 warn（`lib/engine-notices.js#summarizerFailureNotice`，文案说清「这是失败，不是降级」）；③ 折叠横幅**不再有**「摘要已降级」后缀——`foldSummary.degradeKind` / `degradeReason` / `degraded` 在 0.30.0 已无任何生产路径，本站读它们的分支已删（判据：`runner/test/compact-knobs.test.js` 的 K9 + 前端 `useEventStream.spec.ts` 的反向断言）。
**issue #370 新增一个宿主 additive 字段**：`detail === 'steered'`（轮边界转向导致的 abort，`reason` 仍是 `aborted`、值域零改动；runner 只补 detail，且**不覆盖引擎已给的 detail**）。它的唯一用途是**功能面**：转向导致的 abort 不点亮「重试上一条」（用户刚说「用这句继续」，再给一个「把上一条原话重发」是倒退，还会挤掉他刚排的那条转向）。⚠ **不进红色集合、不改 `RUN_FAIL_REASONS`**（那个集合还管「终态后补拉 history」，#306）。
> - **assistant 完整消息不单独发事件**：前端拼接 `assistant_delta` 流渲染气泡；run 结束后的持久对话内容以 `GET /api/sessions/:id` 的 `messages` 为准（`run_events` 是流式日志，`messages` 是人看的对话，两层不混，规格 §9.2）。
> - 审批请求的出现通过 `judge` 事件（`action` 指示需审批）+ `GET /api/approvals` 列表体现，不单独设事件类型。
> - **第 14 类 `attempt_killed` 是宿主合成事件**（issue #288 缺陷 B + #292，实现 `portal/src/internal.js` 的 `releaseRun` 与 `reapExpiredRuns`）：「worker 被杀 → 重排」这件事此前对用户**零可见**（requeue 分支只改 `run_queue` + `audit_log`），用户只看到同一个工具卡片亮 3 次、最后拿一句没有原因的 `attempts exhausted`。口径：
>   - **两条产出路径，一个载荷形状**（前端不需要认识「来源」字段）：**① release 上报**——agentd 还活着，在 U12 release 上 additive 带 `killed_by` / `silent_ms`，portal 在 requeue 分支同事务合成（可带 `silent_ms`）；**② reaper 合成**——**上报者自己也死了**（agentd 被杀 / 容器 `docker kill` / OOM / 网络断 ⇒ 一次 release 都不会发生），只有租约（90s）过期后每 15s 一轮的 reaper 把 `claimed` 行收回 `pending`。**路径 ② 才是最常见的真崩溃形状**，#288 只做了 ① ⇒ 这类重排对用户仍然零可见（= issue #292 的缺陷本体）。**reaper 形态的固定字段**：`killed_by:'crash'`（无从区分看门狗与真崩，保守取 crash）、`reason:'lease_expired'`（开放值，**不新造错误码**）、**不带 `silent_ms`**（没有上报就没有那个数；写 0 或自造「距上次心跳的估算」都是伪装）、**不带 `next_retry_in_ms`**（reaper 之后靠即时重领，没有自己定的退避时长）。两条路径共用同一个幂等键 ⇒ 同一 attempt 即使「reaper 先写、迟到的 release 再报」也只会落一条。
>   - **只有 `requeued` 分支写**；`cancelled`（用户主动 stop）与 `failed_max_attempts`（耗尽）都不写——前者不是被杀，后者由 `run_end` 承载终态（避免同一事实两条展示）。两条路径同此口径（reaper 的 cancelling / 耗尽分支也不写）。
>   - **幂等键** `client_event_id = <run_id>:attempt-killed:<attempt>` + `ON CONFLICT (run_id, client_event_id) DO NOTHING`（照 §9.6/#277 合成 `run_end` 的 `<run_id>:final:run_end` 先例；U12 release 是 at-least-once，重试不得写第二条）。第二段用 `attempt-killed` 而非数字，故与 worker 上报的 `<run_id>:<attempt>:<计数>` 命名空间天然不撞（§9.4）。没真插入行（重放）**也不推 SSE**——界面上不会出现两条重试行；代价是重放那一次白烧一个 seq，属 §5.1 实现注记里已裁决的合法空洞（客户端不得拿跳号当重连判据）。
>   - **零事件面**：`killed_by` 缺省或不是 `{watchdog, crash}`（旧 agentd、以及 `fork_failed` / `prepare_cwd_failed` / `run_data_failed` 这类「压根没起 worker」的 release）⇒ **一条 `attempt_killed` 都不写**，且**不 400**（additive 字段不得弄坏旧 agentd）。`reason` 是自由字符串（§9.11，无枚举白名单），新值 `watchdog_silent` 天然可用。
>   - **可回放**：已进 §4.4a 历史回放白名单与前端 `HISTORY_REPLAY_TYPES`（实时 SSE 推、刷新后也必须在）。
> - **第 15 类 `tool_replay_decision_required` 是引擎 additive 事件，本站只是接线**（issue #288 缺陷 C，实现 `runner/worker.js` 传 `replayPolicy: 'per-tool-declaration'`）：
>   - **为什么需要它**：之前 resume 会把「有 `tool_use`、无 `tool_result`」的挂起工具**从头再执行一遍**（真机：同 `call_id` 在 `run_events` 里出现 3 条 `tool_use`）。`shell` 跑的是 `kill` 旧进程 / 重启 backend / 重跑测试这类**非幂等**命令，每轮真的再掀一次桌。现在挂起工具不重放，本事件就是「没重放」这件事对用户的唯一说明。
>   - **它总是与一条 `tool_result` 成对出现**（同一 `tool_call_id`，`ok: false`）：工具卡片会亮成失败 + 多一条中性分隔行。**不新增任何 UI 结构**（前端走既有 `onSep` 分隔行），且**不新增运行态语义**：它不改 run 状态、不进 `RUN_FAIL_REASONS`。
>   - **中性文案**（不是错误行）：引擎不重放不等于失败——模型拿到「没重放」的说明后可以自己决定重跑。所以前端不写 `.syserr`。
>   - **可回放**：已进 §4.4a 历史回放白名单与前端 `HISTORY_REPLAY_TYPES`；与前端实时具名监听 `EVENT_TYPES` 三处必须同时存在（**只加一边就是「实时收不到」或「刷新后消失」**，本分支已用变异证明过）。

> - **第 16 类 `persistence_error` 是「宿主没接线」型缺陷**（issue #371-A，2026-10-24）：引擎一直从
>   `diagnostics.error` 报落盘失败，而本站 `runToolLoop` 参数里**从来没有 `diagnostics`**，只有
>   `onPersistenceError`（只拿得到 `Error` 对象，且只落一条 IPC warn 日志）⇒ 真机 `run_events` 里该类型
>   **0 行**（2026-10-24 `SELECT count(*) … WHERE type='persistence_error'` 实测），非致命降级全隐形：
>   run 绿、有正文、界面上没有任何提示。**别把这条当成「引擎 0.25.0 才有」**——通道与 `fatal:false`
>   在 pin 的 0.23.0 里就存在（`orchestrator.js:873` / `:895`），只是本站没接。
>   回归锁分两个文件：`runner/test/persistence-error-channel.test.js`（① 真引擎跑一遍钉「通道与字段名
>   是真的」② `loopEventPayload` 映射 ③ 源码级「接线还在」哨兵——**① 自己传 diagnostics，所以摘掉本站
>   接线只有 ③ 会红**）与 `portal/test/persistence-error-visibility.test.js`（三处集合同步 + 本文档同源）。
---
> - **第 17 类 `queue_update` 是状态帧，不是历史事件**（issue #370，实现 `portal/src/internal.js` 的 `notifyQueueUpdate` / `notifyQueueUpdateForSession`）：
>   - **为什么不落 `run_events`**：信封要求 `run_id NOT NULL`，而**入队那一刻根本没有 run**（转向打断的那个 run 是另一个）。硬塞要造一个假 run id；把「队列」塞进「历史」也判错了性态——队列是**状态**（此刻还有什么没发出去），历史是**发生过什么**。状态要能重建，于是真相放 `queued_inputs` 表，快照由 §4.3a 尾注的 `session.queued_messages` 全量提供。
>   - **因此它不进 §4.4a 历史白名单，也不进前端 `HISTORY_REPLAY_TYPES`**，只进 `EVENT_TYPES`（实时具名监听）。刷新后队列条不消失靠详情快照补齐，不靠 SSE 回放。三处集合各漏一处的症状不同（#288 已证）：漏 `EVENT_TYPES` = 实时一条都收不到；误进回放 = 无 seq 帧污染水位线。
>   - **载荷恒为全量快照**（不是增量）⇒ 前端**整体覆盖**本地队列，天然消双发、天然多标签页一致。乐观入队只是消除「点了没反应」的空窗，权威值到达即被取代。
>   - **为什么必须带 `delivered_run_id`**（评审抓到的缺陷）：本站前端只有两条路知道「这个会话有活跃 run」——自己 POST 的响应，和会话详情里的 `active_run_id`。**队列投递两条都不走**（portal 自己调 `postMessage`）。不带这个字段就会得到：旧 run 的 `run_end` 到达 ⇒ 运行态清空 ⇒ 新 run 在跑但状态条显示空闲；更糟的是新 run 自己那条 `run_end` 因 `d.run_id !== activeRunId` 被判「不是当前 run」而**整条丢弃**（终稿不刷新、历史不补拉）。前端接管的判据是 `activeRunId == null`——**别把用户正在看的另一个 run 抢掉**（起跑时刻未知 ⇒ 动量 `startedAt=null`，口径与「中途打开会话」逐字一致，不出「从我看到它才起算」的假时长）。
>   - `blocked` 是**机器码**，前端 `queued.blocked.<code>` 出话（#294：服务端只发码不发话）。它是「这个 run 结束了、这句话**这次为什么没投出去**」的原因码，**不是接口失败**：队列行不被消费（仍 `pending`），下一次终态还会再试。**发帧面逐码钉死（#805，判据在 `portal/test/queued-inputs.test.js`）——不是「所有原因都上 UI」**：
>     - `not_deliverable_at_terminal` ⇒ **发**。用户说了话、系统当场决定这轮不投（用户按了停止 / run 是 failed / 超轮数 …），且**不会自动重试到他看得见**，不发帧他就只看到「队列里还有 1 条」而无人解释。
>     - `container_not_running` ⇒ **发**。容器没起来，agentd 不在，没人 claim ⇒ 留在队列并说明原因（周五排的队周一才发，不说就是「消息丢了」）。
>     - `deliver_failed` ⇒ **发**。认领后 `postMessage` 失败，已退回 `pending`，用户可取回重发。
>     - `claimed_by_other` ⇒ **不发**（决定，不是遗漏）。认领 CAS 被另一处终态抢先是**正常握手**，赢的那一方自己会推带 `delivered` 的帧；这里再推一条只会让原因在界面上闪一下又消失。
>     - 会话已归档 / 已删除 ⇒ **不发且没有码**（没有收件人）。`drainAfterRunTerminal` 对 `session_status <> 'active'` 直接 `return null`，走不到判定处 ⇒ 界面上根本不存在这条会话的队列。
>   - 前端 `QueuedInputsBar` 拼键前先 `te()` 验键（#805）：vue-i18n 缺键会回落成**键名**，把 `queued.blocked.xxx` 这种裸键当文案递给用户比少一句翻译更坏；未知码那一行整行不渲染。
>   - **队列条默认展开（#816）**：收起态只剩一个计数，用户看不见自己排了什么就会以为话丢了（本节的主题）。所以 `expanded` 初值为真；手动收起仅在当前会话内有效，**换会话复位为展开**（与 `WorkbenchView` 的 `foldPanelOpen` 同口径——视图不跟会话走）。
>   - **每条正文最多 2 行（`line-clamp-2`），且只展前 2 条**；第 3 条起那行整行是**编号按钮** `3 4 5 6 …`（1-based、**跨转向 / 排队统一编号**，顺序就是 `[...steering, ...follow_up]` = 快照顺序，前端不重排；宽度不够就换行，**不缩成「+N」**——「+N」把一个可点的入口压成了一个数字）。点编号 = **只展开那一条**（再点收起，点别的切过去）；hover 编号 = **浮层**看该条全文（绝对定位，不改布局、不推动下面的内容）。
>   - **正文就是原文，不生成任何摘要**：行、展开行、hover 浮层三处都直接渲 `queued_inputs.content`，截断只是 CSS（`line-clamp-2`），浮层里拿回的还是那同一份原文。
>   - **一个都不丢弃**。


## 6. 错误语义专题

### 6.1 LLM 配额耗尽 → `rate_limited`（429）

链路（规格 §11.4）：LLM 网关 429 → erix 分类 `KitError(rate_limited, retryable)` → 宿主侧**友好提示，且不做会继续烧配额的自动重试**。

契约表现分两处：

| 场景 | 表现 |
|---|---|
| **run 执行中**配额耗尽 | run 失败：`run_end` 事件带 `error: { "code": "rate_limited", "retryable": true }`，run `status → failed`，`GET /api/runs/:id` 的 `error` 同步可查。前端提示「LLM 配额已用尽，请联系管理员充值或明日再试」，**不自动重试** |
| **配额已知耗尽时**调 `POST .../messages` | portal 直接 `429 rate_limited` 拒绝（不创建 run），响应带 `Retry-After`（若网关提供了重置时间） |

portal 自身限流（登录爆破等，§2）也用 `429 rate_limited`，统一 `Retry-After` 语义。

### 6.2 `checkpoint_failed`

> ⚠ **状态（erix-agent 0.33.0，issue #530 / 上游 #838）：本码已退役，不再产出。**
> run snapshot 整体退役（引擎不再读写 `<runId>.snapshot.json`、不再调 `saveRunSnapshot` /
> `loadLatestRunSnapshot`），抛这个码的两个 `persistence_error.phase` 取值
> `checkpoint_before_tool` / `checkpoint_after_tool` 一起退役（0.33.0 `src/loop/termination.js`
> 的注释自己已写明）；`errors.checkpoint` 计数保留但恒为 `0`。本节与下面 §6 表格里那一行
> **不删**，理由两条：① 0.33 之前写入的 `runs.error_code` 里已经写着它，而重试判定是
> **读旧账时做的** ⇒ 可重试码集（`RUN_RETRYABLE_ERROR_CODES` / `runner/lib/termination.js`）里
> 那一项**保留**，摘了会把历史本该重试的 run 改判成不可重试；② 旧 transcript 行被归档
> 之前，本节仍是读旧 run 时的解释文档。⇒ 新 run 里不会再见它；旧 run 里它仍算可重试。

规格 §9.3 fail-closed 语义：checkpoint 必须成对（save + load），工具执行前写 checkpoint 失败 → 引擎抛 `checkpoint_failed`，**任务直接失败**（不是 HTTP 错误）。（0.33.0 起为**历史行为**。）

契约表现：

- run `status → failed`，`run.error = { "code": "checkpoint_failed", "retryable": true, ... }`；`run_end` 事件带同样 `error`。
- **宿主 store adapter 必须把 `checkpoint_failed` 识别为可重试并包 retry**（规格 §9.3-2，erix ≤0.3.5 无内建重试，3 次退避见 runner-integration §9.2）；重试耗尽后透传 → run 终态 `failed`。
- **`checkpoint_failed` 是终态、不自动 re-claim**（A3 定稿，model.md §2.9 / runner-integration R20）：它是引擎在工具执行前/后 checkpoint 写失败时的 fail-closed 判定（**不是**进程崩溃），存储故障持续时 re-claim 只会原地重演，故直接终态 `failed`；终态后不可 resume。
- **恢复口径（前端提示）**：「任务因平台存储故障中止，已持久化的进度（**账本** transcript/rounds）未丢失，请稍后重新发送」——**重发消息 = 新 run**（`POST /messages` 产生新 run，本期无跨 run resume）；**同 run 的恢复 = re-claim**（仅进程崩溃场景：租约到期后 re-claim 领同一 run，`resume:true`、`attempt > 1`，从最新 checkpoint 续跑，runner-integration §6.4）。
- ~~⚠️ 待决策者确认~~ **已定稿（D2'）**：存储为纯 DB（Postgres），不采纳「本地 file 优先 + DB 异步复制」装饰器；中心 DB 抖动风险由 adapter 重试包装补偿（runner-integration §9.2），抖动超过重试窗口会使在跑任务 `checkpoint_failed` 失败（§6.2 恢复口径）。

### 6.3 容器不可达 → `container_unreachable`（503）

平台通道**全出站**（H-B D-5，issue #5）：portal **不主动连接容器**；容器「在线」以 agentd 心跳为证明（15s 心跳，连续 3 次丢失 ≈45s 判 `exited`，runner §4.2）。容器下线/崩溃/网络不通时：

| 端点 | 表现 |
|---|---|
| `POST /api/sessions/:id/messages` | 拉模型为终态（runner §4）：消息落库即 `202`，不依赖容器在线（容器恢复后自行 claim）；仅 push 下发（⚠️ 待决策者确认）时同步依赖可达，失败返回 `503 container_unreachable`（`retryable: true`）且**不产生** message/run 记录 |
| `POST /api/sessions/:id/stop` | 仍返回 `200`：`cancel_requested_at` 是 DB 标记（规格 §10.3），容器恢复后 runner 轮询到即终止；不因此报错。**#277 补**：`queued`（从未被领起）的停止不等容器——portal 同事务直接收敛 `finished`（`aborted` / `cancelled_before_start`）并出队；`running` 分支的容器死掉对账兜底仍未覆盖（下一片） |
| `POST /api/projects`（写 `ports.json`） | **不依赖容器网络**：portal 直写宿主 bind mount（H-B D-6，issue #7），不受容器在线影响 |
| SSE / GET 类 | 不受影响——事件与状态都在 DB（原理三），容器死了历史照样可看 |

⚠️ 待决策者确认：任务下发单机可先用 push、拉模型（长轮询领 `run_queue`）为终态（规格 §10.3）。本表第一行按**拉模型（终态）**描述——消息落库即 `202`、不依赖容器在线；仅在实现为 push 下发时 `POST .../messages` 才同步依赖容器可达（上表「仅 push 下发」分支）。契约的响应 schema 不变，仅错误出现条件变化。

### 6.4 run 级错误码汇总（`run.error.code` / `run_end.error.code`）

| code | retryable | 含义 | 用户提示口径 |
|---|---|---|---|
| `rate_limited` | 是（人工/延迟后） | LLM 配额耗尽（§6.1） | 配额用尽，勿自动重试 |
| `checkpoint_failed` | 是 | checkpoint 写失败，fail-closed 中止，终态（§6.2） | 存储故障，重发产生新 run |
| `container_exited` | 是 | 容器在 run 进行中退出，且 `attempts >= max_attempts`（耗尽）后由 portal 置终态（否则走租约到期 re-claim，不直接终态，runner §6.4） | 容器异常，平台正在恢复 |
| `max_attempts_exceeded` | 否 | attempts 耗尽（默认 3，schema.sql `run_queue.max_attempts`），U12 release / reaper 置终态（§9.11）。**#288 起**：由 release 合成时，`run_end` 可 additive 带 `last_reason` / `last_silent_ms`（最后一次 kill 的原因）；**#292 起**：由 reaper 合成时同样 additive 带 `last_reason`（固定 `lease_expired`），但**没有 `last_silent_ms`**（上报者已死，那个数不存在）。本码**逐字不变**，前端仍按本码渲染，不必认识这些新键 | 多次尝试失败，请手动重新提交 |
| `spool_full` | 是 | 事件 spool 写满且内存队列也满，worker 主动失败（runner §7.5） | 事件通道拥塞，可重发继续 |
| `cancelled` | 否 | 用户主动停止（此时 `termination.reason` 为 `"aborted"`，`error` 通常为 `null`，本码仅兜底） | — |
| `internal` | 否 | 未分类引擎/宿主错误 | 联系管理员，附 run_id |
| `timeout` | 是 | 上游 LLM 请求超时（erix-agent `KitError`，`src/providers/errors.js:1`） | 上游抖动，可重发 |
| `server` | 是 | 上游 LLM 5xx / 响应体不合法（同上） | 上游故障，可重发 |
| `disconnect` | 是 | 上游流式连接中断（同上） | 网络中断，可重发 |
| `aborted` | 否 | 用户主动停止（`termination.reason='aborted'`；worker 在 signal 已 abort 时固定以此码上报） | — |

> **`retryable` 判据（issue #212，与上游对齐）**：worker 的判据 = 上游错误对象显式 `retryable === true` **或** 错误码属上游可重试码集 <!-- DRIFT:run-retryable-error-code:begin -->`retryable ∈ {timeout, rate_limited, server, disconnect, checkpoint_failed}`<!-- DRIFT:run-retryable-error-code:end -->（= 上游 `erix-agent/src/providers/errors.js:1` `RETRYABLE_CODES` + 已文档化为可重试的 `checkpoint_failed`）。此前 worker 是手写半截清单（只认 `checkpoint_failed` / `rate_limited`），`timeout` / `server` / `disconnect` 会被误判为不可重试。码集单一真相常量在 `portal/frontend/src/lib/terminationReasons.ts`（`RUN_RETRYABLE_ERROR_CODES`），runner 侧运行时镜像在 `runner/lib/termination.js`（`RETRYABLE_ERROR_CODES`，FDE 镜像只 COPY `runner/*`），两者与上表由 `portal/test/termination-contract.test.js` 逐项对齐。

> **上游裸 404 = 路径错，不是模型错（issue #802，读侧文案）**：`error.code === 'not_found'` 且 `error.message`（去空白后）匹配 `^404\s+page\s+not\s+found\b`（大小写不敏感）时，那句话是 **Go `http.NotFound` 的默认正文**——它证明请求打到了一个**网关根本不服务的路径**（典型成因：绑定的 `base_url` 缺 `/v1` 前缀），**与「模型不存在」无关**；界面把它翻成 `stream.event.runErrorCode.llmEndpointNotFound`（一句可行动的人话，指向 `base_url`）。
>
> - **为何按 `code` + `message` 双条件而不是只看 `code`**：引擎 `src/providers/errors.js` 把**所有** 404 一律压成 `not_found`（上游正文原样放在 `message`），语义全在正文里。只按 `code` 判，「模型/资源真的不存在」（`model xyz not found`）也会被误标成「路径打错了」，把用户指向错误的排查方向——那比裸 404 更糟。两个条件缺一不可。判据：`portal/frontend/src/lib/terminationReasons.ts` 的 `isGatewayMuxNotFound`（用例：同文件 `terminationReasons.spec.ts`，两条各钉一个方向）。
> - **这是读侧文案，不改契约也不改引擎**：`error.code` 的值域仍由引擎定义（上表与 §5.3 注的口径一字未动），station 不新增/不改写任何码值，后端与 runner 零改动。映射在 `runErrorText`（返回 `{labelKey, raw}`，`labelKey === null` ⇒ 原话照旧透传，不编翻译、不吞信息），**lib 内不调 `t()`**（本文件被 `portal/test/termination-contract.test.js` 用 node 直读，拖不进 vue-i18n）。
> - **两个消费面共用一份**：流里的红色 `.syserr` 那一行（`composables/useEventStream.ts` 的 `run_end` 分支）与**桌面通知**（`stores/workbench.ts` 的 `notifyRunEnd` → `workbench.notifyFailed`）都走 `runErrorText`——只改一条面就是「两条面各说各话」（界面是人话、通知是 `404 page not found`）。历史合成项 `run_termination` 只有 `termination.errorCode`、**没有** `error` 信封（拿不到 message），因此它只能按 code 查 `RUN_ERROR_CODE_LABELS`，本条 404 映射在那条路上不适用（那里仍显示 `code=not_found`）。

---

## 7. ⚠️ 待决策者确认汇总（本文出现的全部标注）

| # | 事项 | 当前倾向（principles §4） | 影响 |
|---|---|---|---|
| 1 | ~~Q7 portal 技术栈~~ ✅ 已定稿：(a) 零依赖 `node:http` + 原生前端（principles §4；WP1 落地） | — | 仅实现注记，**契约形状无关** |
| 2 | `BASE_DOMAIN`（影响示例 URL 与 cookie 生效 host；**#57 定稿：语义为伞域 `fde.<可注册域>`，现取 `fde.erix.vip`；代码默认兜底 `localhost`（本地起服，不套伞域前缀）**） | env §1 | §0 / §2.5 / fde-platform §8.5 |
| 3 | P1 认证 = 本地账号 + 强制 TOTP（OIDC 延后 P2；**现状**：未注册 TOTP 的账号口令直通，见 §2.1） | env §4 / Q3 倾向 (a) | §2.1 |
| 4 | Q5 端口分级 | **已决**（迁移 `0018` 加第三值 `fde`，FDE 主机级号池已上线；`project` 仅存量） | §4.7（历史）、§4.7a（现役，恒 `fde`） |
| 5 | 任务下发 push→pull 演进 | **拉模型为终态**；push 仅作 P2 优化后置（⚠️ 待决策者确认，不作默认契约） | §6.3（`container_unreachable` 出现条件） |
| 6 | `run.cost` 记账口径 | 依赖 Q1/Q4 | §4.1（P1 可为 `null`） |
| 7 | 预览 ticket TTL 秒数 | **60s** | §2.8 |
| 8 | 预览会话（服务端 grant）TTL（是否滚动续期） | **15min，滚动**（#997：滚动只在服务端 `expires_at`，cookie 不带 `Max-Age`） | §2.7 / §2.8 |
| 9 | 开发期 cookie 切换方式 | `COOKIE_PROFILE=prod\|dev-http` | §2.5（已落地 env §10） |
| 10 | argon2id 参数 / 口令长度下限 | `m=19MiB,t=2,p=1` / 长度 ≥ 12 | §2.9.4 |
| 11 | 本地 admin 数量上限 | 1~2（或收紧为 1） | §2.9.1 |
| 12 | #234 跨站写请求防线的两个口径（**已定稿**，工单 `feat-261013-01`，口径修正见同分支返修）：① **只比 authority 不比 scheme**（http/https 混合部署期不得误杀，scheme 只用于默认端口归一化）；② **预览 host 的页面里调 portal API 会被拒**（返修后本条才真的成立：预览 host 与 portal 同注册域 ⇒ SFS 是 `same-site`，而 `same-site` **不直接放行**、落到 Origin 比对后拒；旧实现下它会在判据 b 被放行，第 ② 条名存实亡。口径：预览应用本来就不该调 portal API，#212/#263 下读路径早已断，故不是回归）——第 ② 条是**对外可见的语义变化**，已部署的预览应用如有旧调用需告知 | §1.2 / §2.5 / §2.11 |

---

## 8. 前端 mock 指引（验收锚点）

前端只依据本文开发时：

1. 所有响应按本文 schema 生成 mock；错误分支按 §1.2 / §6 的 `code` 表逐一覆盖（至少：`unauthorized` / `not_found` / `run_in_progress` / `rate_limited` / `container_unreachable` / `checkpoint_failed` 经 run 详情）。
2. SSE mock：按 §5.3 清单逐类型发事件，`id` 递增；模拟断线后带 `Last-Event-ID` 重连，验证补发不漏（P2 验收的前端半边）。
3. `messages.synthetic: true` 的消息必须有独立视觉标记（规格 §9.2 红线）。
4. 预览 URL 一律取 `PortAllocation.url` 字段，禁止拼接域名（规格 §8.1 同源原则）。
5. **能力位字段的 mock 基线（#472 片 A）**：mock `GET /api/me` 与两个登录端点的 `user` 时，**四处形状必须一致**（同一个构造点，见 §2.6 的「四条 user DTO 路径键集一致」）；`file_upload_enabled` 要能造出**三种**响应：`true` / `false` / **缺键**（三态 UI 与片 B 的按钮显隐判据都靠这三格，只 mock 两态就验不到「未知」那一格）。

---

## 9. 内部端点（internal）：容器 → portal

> **实现状态（WP3a，2026-09）**：本节 U1–U12 + `GET /stream` 已由 `portal/src/internal.js` 实现（纯 DB 逻辑）+ `portal/src/http.js` 路由（Bearer token 鉴权 + `X-Claim-Token` 租约校验），并经 `portal/integration/wp3a-e2e.mjs` 真机实测（claim/状态机/事件 seq/re-claim/并发 claim/SSE 下行/mock 网关注入链）。**U13（run 终态产物上传，issue #64 R1）已随 `portal/src/artifacts.js` 实现**：body = tar.gz 字节流 + `X-Sha-256`，终态后租约已释放故**不校验 X-Claim-Token**（鉴权 = per-container token + run 属主校验），大小上限 `ERIX_ARTIFACT_MAX_BYTES`（默认 20MB），落盘 `ERIX_ARTIFACTS_ROOT/<runId>.tar.gz` + 写 `artifacts` 表（`manifest` jsonb，迁移 0005）。与契约的两处实现口径：① U7 recall 已实现为最小子串扫描（不返回 501）；② 读端点（U6/U7/U11；~~U9~~ 已随 #640 退役）在 **run 终态后放宽租约校验**（终态仍可读，与 §9.7/§9.8「终态 run 仍可读」一致）——非终态 run 仍严格校验 `X-Claim-Token`。U5 的 fold 更新（同 dedupKey、`folded` false→true）视为合法 UPDATE（runner §9.3）。

> 本节的唯一事实来源是 [`../design/runner-integration.md`](../design/runner-integration.md)（下称「runner §x」）§4（portal ↔ agentd 协议）、§7（事件批量与 seq）、§9（store adapter 契约）、§11（凭据模型）；配套数据表见 [`../data/schema.sql`](../data/schema.sql)（`run_events.client_event_id`、`run_queue` 租约字段、`transcript_rounds.record`）与[规格](../design/fde-platform.md) §10.3。端点编号 U1–U12 与 runner §4.2 一一对应。
>
> ⚠ **编号空洞是有原因的（issue #640）**：run snapshot 那一族（U8/U9 与 session 侧对应端点）自
> erix-agent 0.33.0 起引擎不再调用 ⇒ 四个端点已删、表由迁移 `0041` 撤掉，**编号不回收**（U8/U9/S3/S4
> 这些号在历史 PR 与旧 runner 日志里还要被引用）。旧 agentd 若仍打这些路径，拿到的是 `404 not_found`。

三条要点：

- **经 Traefik 暴露给容器（H-B D-5，issue #5）**：本节端点经 `https://station.<base>/api/internal/*` 可达——容器内把 `station.<base>` 解析到本 FDE 的 bridge 网关 IP（`--add-host`），Traefik(host:443) 以 `ipAllowList`（由 `fde_networks` 精确派生，每 `subnet` 一条 `/29` 或 `/28`，topology.md §5.1）限源后回环到 portal `127.0.0.1:8080`（topology.md §4-L3/§5）。portal 对 `/api/internal` 前缀不做 forwardAuth（鉴权靠 per-container token，审计由端点自身写 `audit_log` 关键动作）。调用方只有 FDE 容器内的 `station-agentd`（runner §4.1）。
- **认证**：每个请求 `Authorization: Bearer <per-container token>`。完整生命周期（model.md §1.4 / `api_tokens`）：portal 在建容器或轮换时**生成原文**，原文**仅用于注入容器 env `ERIX_STATION_TOKEN`**、**仅 agentd 持有**（fork worker 时从 env 剔除，runner §3）；DB **只存哈希**于 `api_tokens`（`kind='container'`、`container_id`、`token_hash`），吊销由 `api_tokens.revoked_at` / `containers.revoked_at` 记录——portal **永不从 DB 取回原文**。旧列 `containers.runner_token_hash` / `token_generation` / `rotated_at` 已由迁移 `0079` 删除（issue #1345）。轮换（吊销旧 `api_tokens` 行 + 插新行）或吊销（`revoked_at` 置位 / 容器移除 / 用户停用）后，旧 token 立即失效（→ `401 token_revoked`）。portal 由 token 解出 `container_id` / `user_id`，后续所有 `:id` 资源校验归属该容器——**token 只能操作本 FDE 的资源，越权一律 404/403**（与 §1.2 同口径：不泄露存在性）。
- **背景**：容器**不直连 DB**——所有平台状态写入（事件 / transcript / checkpoint / 用量 / 审批 / 状态收敛）都经本节端点由 portal 落库，Postgres 的业务写方只有 portal（决策者 2026-09，issue #3 评论，D1'/D2'）。本设计取代原「容器写 DB + portal 推容器 :3000」方案（runner §11.2：容器零监听、零入站）。

**与公开端点章节的关系**：§0.1 清单的公开端点面向**浏览器 + session cookie**（§2.5）；本节 internal 端点面向**容器 + per-container token**——两套认证不互通，session cookie 不能调 internal 端点，per-container token 也不能调公开端点。

### 9.1 总览

| 项 | 取值 |
|---|---|
| Base URL | `https://station.<base>/api/internal`（容器内 `--add-host station.<base>:<本 FDE 网关 IP>`，经 Traefik host:443，H-B D-5） |
| 认证头 | `Authorization: Bearer <per-container token>`（每请求） |
| 租约凭证头 | `X-Claim-Token: <claim_token>`——claim 之后的 run 级端点（U2/U3/U5–U12，含读端点 U6/U7；**U9 已退役，#640**）携带；portal 校验「该 run 当前有效租约 = 此 token」，不匹配 → `409 lease_lost`（防 re-claim 后旧 agentd 双写，runner §4.2/§6.4） |
| 长驻连接 | `GET .../stream`（SSE 下行，§9.12）+ 循环 `POST .../claim`（长轮询，§9.3）；其余为短请求 |
| 语义基调 | **at-least-once + 幂等**：所有写端点携带客户端幂等键，portal 端 DB 唯一约束兜底；agentd 对所有 5xx/网络错误无限指数退避重试（§9.13） |

### 9.2 端点清单

| # | 方法 + 路径 | 用途 | 幂等 |
|---|---|---|---|
| U1 | `POST /api/internal/claim` | 领任务（长轮询，§9.3） | lease + `claim_token` |
| U2 | `PUT /api/internal/runs/:id/state` | worker 上报的 run 生命周期信号（`running`）+ worker 结束后的宿主终态收敛（§9.6）；**不是**已退役的 store 快照方法（那些已随 #1347 切片 B 删除） | 终态不可变，重复提交返回首次结果 |
| U3 | `POST /api/internal/runs/:id/events` | 事件批量上报（§9.4） | `client_event_id` 唯一 |
| U4 | `POST /api/internal/heartbeat` | 心跳 + 租约续期 + stop 兜底轮询（§9.5） | 天然幂等（覆盖写） |
| U5 | `PUT /api/internal/runs/:id/transcript/rounds/:round` | store：`appendRound`（§9.7） | `UNIQUE(run_id, round)` + `dedupKey` |
| U6 | `GET /api/internal/runs/:id/transcript` | store：`load`（§9.7） | 只读 |
| U7 | `GET /api/internal/runs/:id/transcript/recall` | store：`recall`（§9.7；P1 可 501） | 只读 |
| ~~U8~~ | ~~`PUT /api/internal/runs/:id/checkpoint`~~ | **已退役（#640）** | 任何方法都 `404 not_found`（见 §9.8） |
| ~~U9~~ | ~~`GET /api/internal/runs/:id/checkpoint/latest`~~ | **已退役（#640）** | 同上 |
| — | `PUT /api/internal/runs/:id/runstate` | store：`saveRunState` / markRunState 终态标记（§9.8a，0.9.0 八方法契约，issue #43） | `runs.run_state` jsonb 合并写 **已退役（issue #1347 切片 B）**：端点/方法已删 ⇒ 有效内部认证打过去是 404 `not_found`（不是 405/500）；`runs.run_state` 列仍在（宿主旋钮载体） |
| — | `GET /api/internal/runs/:id/runstate` | store：`loadRunState`（§9.8a） | 只读；无 → 204 **已退役（issue #1347 切片 B）**：端点/方法已删 ⇒ 有效内部认证打过去是 404 `not_found`（不是 405/500）；`runs.run_state` 列仍在（宿主旋钮载体） |
| U10 | `POST /api/internal/runs/:id/approvals` | 创建审批单（§9.10） | 一个工具调用至多一单 |
| U11 | `GET /api/internal/approvals/:id` | 审批决定轮询兜底（§9.10） | 只读 |
| U12 | `POST /api/internal/runs/:id/release` | 主动放弃已领任务（§9.11） | 重复 release 返回首次结果 |
| U13 | `POST /api/internal/subagent-sessions` | 为 `delegate` 的一个子 run 建它自己的会话（§9.12a；issue #1288） | 以 `child_run_id` 幂等——重放回**同一个** `run_id` 与 `claim_token` |
| U15 | `POST /api/internal/subagent-control` | delegate **控制面**（list / status / result / tail / cancel）读侧改读 DB（§9.12c；issue #1304 M3 T11a） | **只读**：唯一写动作是 `cancel`（置 `cancelling`）；其余四个不改库 ⇒ 天然幂等；`cancel` 以子 run id 幂等 |
| U14 | `PUT /api/internal/git-light` | 存下容器内低权限扫描量出来的收工灯**事实**（§9.12b；issue #1274；表 = 迁移 `0071`） | **按契约不幂等**（易失状态）：以 `base_version` 做 CAS——旧的那一份吃 `409 version_conflict` + `details.current_version`，下一轮自然覆盖；**没有** `report_id`、没有重试队列 |
| U13 | `PUT /api/internal/runs/:id/artifact` | **run 终态产物 bundle 上传**（issue #64 R1，runner §6.6） | `UNIQUE(run_id, kind)`；重复上传 409 `artifact_exists`（不覆盖） |
| U16 | `GET /api/internal/port-claims` | **runner 工具 `port.list`**（切片 8，§10.1）：本容器属主的执法 claim 集（`active+pending`，与 U4 心跳 `port_claims` 下行同形） | 只读 |
| U17 | `POST /api/internal/port-claims` | **runner 工具 `port.claim`**（切片 8）：body `{application_id, port, launch_command}` ⇒ `201 {claim}`；身份 = 容器令牌属主，body 从不带身份；跨表归属（`claim.fde_id = application.owner_user_id`）fail-closed | 存活 `(应用, 端口)` 幂等——重放回同一条 claim（`idempotent:true`） |
| U18 | `POST /api/internal/port-claims/revoke` | **runner 工具 `port.revoke`**（切片 8）：body `{claim_id, reason?}`；只能撤本容器名下的 claim | `claim_id` 不存在或属别的容器 ⇒ `404 port_claim_not_found`（查无口径，不留探测面）；重复撤销 ⇒ `409 port_claim_bad_status`（已终态） |
| S1 | `GET /api/internal/transcript/:key` | store：`load`（session 维度，§9.8b，issue #81 P2） | 只读 |
| S2 | `PUT /api/internal/transcript/:key/rounds/:round` | store：`appendRound`（§9.8b） | `(transcript_key, dedup_key)` 部分唯一索引 |
| ~~S3~~ | ~~`PUT /api/internal/transcript/:key/checkpoint`~~ | **已退役（#640）** | 任何方法都 `404 not_found`（见 §9.8b） |
| ~~S4~~ | ~~`GET /api/internal/transcript/:key/checkpoint/latest`~~ | **已退役（#640）** | 同上 |
| S5 | `PUT /api/internal/transcript/:key/runstate` | store：`saveRunState` / markRunState 终态标记（§9.8b） | `chat_sessions.engine_run_state` jsonb 合并写 **已退役（issue #1347 切片 B）**：端点/方法已删 ⇒ 有效内部认证打过去是 404 `not_found`（不是 405/500）；`runs.run_state` 列仍在（宿主旋钮载体） |
| S6 | `GET /api/internal/transcript/:key/runstate` | store：`loadRunState`（§9.8b） | 只读；无 → 204 **已退役（issue #1347 切片 B）**：端点/方法已删 ⇒ 有效内部认证打过去是 404 `not_found`（不是 405/500）；`runs.run_state` 列仍在（宿主旋钮载体） |
| — | `GET /api/internal/runs/:id/runstate/status` | store：`loadRunStateStatus`——引擎 run-state **终态标记**的只读通道（§9.8c）| 只读；无 → 204 **已退役（issue #1347 切片 B）**：端点/方法已删 ⇒ 有效内部认证打过去是 404 `not_found`（不是 405/500）；`runs.run_state` 列仍在（宿主旋钮载体） |
| — | `GET /api/internal/transcript/:key/runstate/status` | 同上，session 作用域（§9.8c）| 只读；无 → 204 **已退役（issue #1347 切片 B）**：端点/方法已删 ⇒ 有效内部认证打过去是 404 `not_found`（不是 405/500）；`runs.run_state` 列仍在（宿主旋钮载体） |
| R1 | `GET /api/internal/transcript/:key/recovery-rows` | store：`listRecoveryRows`（账本恢复行，#500，§9.8c）| 只读；**空 = `{rows:[]}`，永不 204** |
| R2 | `PUT /api/internal/transcript/:key/recovery-rows` | store：`appendRecoveryRow`（§9.8c）| `PRIMARY KEY (transcript_key, dedup_key)` + payload 指纹 |
| R3 | `DELETE /api/internal/transcript/:key/recovery-rows` | store：`clearRecoveryRows`（fresh start 前清台，§9.8c）| 天然幂等（`{cleared:false}` = 本来就没有）|
| S7 | `GET /api/internal/transcript/:key/messages` | store：`loadMessages`（messages 通道，#1347 切片 A）| 只读；空 = `{rows:[]}`，永不 204 |
| S8 | `PUT /api/internal/transcript/:key/messages` | store：`appendMessage`（#1347 切片 A）| `UNIQUE (transcript_key, round, seq)` + 部分唯一 `(transcript_key, ext_id)` + payload 指纹 |
| S9 | `GET /api/internal/transcript/:key/events` | store：`loadEvents`（events 通道，#1347 切片 A）| 只读；空 = `{rows:[]}`，永不 204 |
| S10 | `PUT /api/internal/transcript/:key/events` | store：`appendEvent`（#1347 切片 A）| `UNIQUE (transcript_key, event_key)` + payload 指纹 |
| S11 | `GET /api/internal/transcript/:key/folds` | store：`loadFolds`（折叠事实通道，#1347 切片 C，可选能力）| 只读；空 = `{rows:[]}`，永不 204 |
| S12 | `PUT /api/internal/transcript/:key/folds` | store：`appendFold`（#1347 切片 C，可选能力）| 返回落账整行（含 store 分配 `seq`）；`seq` 从「本通道 ∪ 轮记录 foldedFacts」分配；`UNIQUE (transcript_key, seq)` + 部分唯一 `(transcript_key, fold_id)` |
| — | `GET /api/internal/stream` | SSE 下行通道（§9.12） | — |

> usage **不单设端点**：随 U2 终态载荷上报（§9.9）。

### 9.3 `POST /api/internal/claim`（U1：领任务，长轮询）

请求：

```json
{ "capacity": 2, "hold_ms": 30000 }
```

| 字段 | 类型/边界 | 说明 |
|---|---|---|
| `capacity` | integer，`1 ≤ capacity ≤ 64`，可省略（默认 1） | agentd 当前可再接收的 run 数（单容器并发上限默认 4 ⚠️，runner §13）。**咨询性**：portal 仅据此做防超发记账，**不因 `capacity` 改变响应条数**；越界 → `400 validation_failed` |
| `hold_ms` | integer，`1 ≤ hold_ms ≤ 30000`，必填 | 长轮询挂起时长（**上限 30s ⚠️**，runner §4.2）；越界/非整数 → `400 validation_failed` |

**响应形状（union，写死）**：本端点仅两种结果，`capacity` 不改变形状——

- `200`：领到 **一条** 任务（单 ticket 对象，扁平结构如下）。**每次至多派发 1 条**；「一次派发多条」的数组形式（`{ "tickets": [...] }`）是 P2 兼容扩展，本期不启用。
- `204`：hold 超时仍无任务（无响应体）；agentd 立即发起下一次 claim。

响应 `200`（领到任务，返回 ticket）：

```json
{
  "queue_id": "q_91",
  "claim_token": "ct_3f8a...",
  "lease_expires_at": "2026-09-12T09:01:31.000Z",
  "run": {
    "id": "9d3b2f1e-7c4a-4e2b-9f0a-1c2d3e4f5a6b",
    "session_id": "s_3kd9",
    "attempt": 1,
    "project": { "name": "proj1", "root_path": "~/projects/proj1" },
    "task": "把登录按钮改成品牌色",
    "message_id": "m_552",
    "model": "claude-sonnet",
    "resume": false,
    "attachments": []
  }
}
```

| 字段 | 说明 |
|---|---|
| `claim_token` | 本次认领的凭证；后续该 run 的写/读端点经 `X-Claim-Token` 头携带（§9.1）。re-claim 后旧 token 失效 |
| `lease_expires_at` | 租约到期时刻（lease 90s ⚠️）；对应 `run_queue.lease_until` 列（schema.sql） |
| `run.attempt` | **本次 claim 后的 `run_queue.attempts`**（1-based）。worker 用它生成 `client_event_id` 的 attempt 前缀（§9.4）与审计；`resume = attempt > 1`（runner §4.2/§16.2-R16） |
| `run.task` | 本轮用户输入，worker 必须显式传给引擎（runner §6.3） |
| `run.model` | 本次 run 的数据面模型名 = 认领 user 的 active FDE 绑定 `main_model_name`（issue #1081：与会话 DTO `model` **同一份读时派生**，不再读 `chat_sessions.model`）；无 active 绑定 ⇒ `null` |
| `run.resume` | `true` = re-claim 场景（`attempt > 1`），引擎从 checkpoint 恢复（runner §6.3-5） |
| `run.history` | **已删除（P3 PR③，issue #69 下行退役）**：claim ticket 不再下发历史文本，worker 也永不传引擎 `initialMessages`——会话上下文唯一来源 = transcript（§9.8）；`run.task` 保留（空本子由引擎 round 0 种子入档，亦是 notes/标题的输入） |

派单与挂起语义（runner §4.2）：

- 有可领行：`SELECT ... FOR UPDATE SKIP LOCKED` → `status='claimed'`、`claimed_at=now`、`lease_until=now+90s`、`attempts++`、写 `owner_container_id`/`claim_token`，发 ticket。
- 无可领行：挂起连接（**不持有事务/锁**）；portal 在 `POST /messages` 入队后 `NOTIFY run_queue`（或单节点进程内事件）唤醒挂起的 claim 再查一次；到 `hold_ms` 仍无 → `204`。
- SSE `run_assigned` 只是**唤醒 hint**，不携带权威载荷——hint 到达时任务可能已被其他 capacity 领走，载荷以 claim 响应为准（§9.12）。

**领取资格（归属过滤，user_id 路由，issue #8）**：portal 按「认领容器的 `user_id`（由 token 解出）== run 归属 `user_id`（run → session → user 推导）」判定领取资格，**不以 `run_queue.container_id`（容器实例）过滤**——容器重建后新容器（同 user）天然可领取入队时派给旧容器的队列行；`container_id` 仅作入队目标快照、`owner_container_id` 记当前持有者（schema.sql §8 / model.md §1.16）。**终态 run（`finished`/`failed`；`cancelling` 中间态亦不可领，schema.sql §4）永不进入认领结果**。

**重领条件（re-claim）**：满足下面**全部**条件的队列行才可被认领（含首次）：① `status='pending'`，或 `status='claimed' AND lease_until < now()`（租约到期）；② `attempts < max_attempts`（未达崩溃循环上限）；③ `run → session → user == 认领 user_id`。`attempts >= max_attempts` 的过期 claimed 行由 reaper 直接终态（§9.11/§6.4），不再进入 claim。

> ⚠️ 命名对齐：API 载荷字段名 `lease_expires_at` 与 schema 列 `run_queue.lease_until` **一一对应**（同一时刻）；runner §4.2 已统一以 schema 列名 `lease_until` 描述 DB 写，仅 API 载荷保留 `lease_expires_at`（列名差异见 runner §16.2-R5，✅ 已落地）。

错误：`400 validation_failed`（`capacity`/`hold_ms` 越界）；`401 token_invalid / token_revoked`；`429 rate_limited`；5xx 无限退避重试（§9.13）。

### 9.4 `POST /api/internal/runs/:id/events`（U3：事件批量上报）

请求：

```json
{
  "batch_id": "b_20260912-0007",
  "events": [
    {
      "client_event_id": "9d3b2f1e-...:1:42",
      "type": "assistant_delta",
      "ts": "2026-09-12T09:00:02.130Z",
      "payload": { "text": "好的" }
    },
    {
      "client_event_id": "9d3b2f1e-...:1:43",
      "type": "tool_use",
      "ts": "2026-09-12T09:00:02.410Z",
      "payload": { "tool_call_id": "tc_301", "name": "bash", "input": { "command": "pnpm test" } }
    }
  ]
}
```

| 字段 | 类型/边界 | 说明 |
|---|---|---|
| `batch_id` | string，≤ 128 字符，可省略 | 批次标识（agentd 生成，供日志/排障关联）；**幂等键是逐事件的 `client_event_id`，不是 `batch_id`** |
| `events` | array，`0 ≤ length ≤ 200` | 事件数组；**空数组合法**（portal 按 no-op 处理，见下）。单批总字节上限 **256KB** ⚠️（runner §7.2）；条数或字节超限 → `400 validation_failed`，agentd 切多批顺序重发 |
| `events[].client_event_id` | string，格式 `run_id + ":" + attempt + ":" + 计数` | 客户端幂等键（worker 生成，**带 attempt 前缀**，runner §7.3）；`attempt` = claim ticket 的 `run.attempt`（§9.3），`计数` = 该 attempt 内从 0 单调递增。portal 端 `INSERT ... ON CONFLICT (run_id, client_event_id) DO NOTHING` |
| `events[].type` | string | 事件类型，清单同 §5.3（portal 原样透传落 `run_events`）；未知类型（上游 additive）原样透传、不报错。**两个例外**：① **stream 档碎片不落库**（`assistant_delta` / `reasoning_delta` / `tool_call_delta`，按引擎导出的 `EVENT_TIERS` / `eventTierOf` 判定而不是抄名单，见 §9.4a）；② **portal 自造的类型容器不许上报**：`run_end` / `partial_output` / `attempt_killed` 是 portal 在终态事务里自己合成的名字，容器发来就是「宿主写出来的事实被容器冒充了一遍」⇒ `400 validation_failed`（`details.field='events[i].type'`，`PORTAL_RESERVED_EVENT_TYPES`）。引擎**将来**新增的 additive 类型不在这一小撮里，照旧透传 |
| `events[].ts` | string（ISO 8601 UTC） | **宿主落库时间**（与 §5.3 信封、schema `DEFAULT now()` 同口径；worker 上报的产生时刻仅作展示参考，不参与 seq 排序/对账，env §11.3） |
| `events[].payload` | **object（必为 JSON 对象）** | 类型特有字段（对应 §5.3 信封内层）。portal 不校验内部字段语义，但要求 `payload` 为对象——非对象 → `400 validation_failed`。**payload union**：已知类型按 §5.3 字段形状填充，未知类型原样透传 |

**`client_event_id` 重启/重领不碰撞（attempt 前缀）**：`client_event_id` 中的 `attempt` 来自 claim ticket（`run_queue.attempts`）；re-claim 后 `attempt++`，新 worker 的 `计数` 归零也不会与旧 attempt 的 `run_id:attempt:计数` 碰撞——否则旧 attempt 的 `:0`/`:1` 会被新 attempt 当重复丢弃（runner §7.3）。**worker 在未发生 re-claim 的同 attempt 内重启**（如进程被 agentd 重拉但 claim 未变）必须沿用原 `attempt` 并继续计数，否则会产生撞键。

批量参数（runner §7.2）：**250ms 或 2KB 先到者触发** ⚠️；单批上限 200 条 / 256KB，超出切多批顺序发送；单 run 内严格按 `client_event_id` 递增，批量不重排。

响应 `200`：

```json
{ "stored": 98, "seq_first": 1001, "seq_last": 1098, "stream_forwarded": 41 }
```

| 字段 | 说明 |
|---|---|
| `stored` | **实际插入**条数（= 真落库行数）。批次中已存在（重复）的 `client_event_id` 被跳过、不计入——**部分重复时响应仍为 `200`，`stored` 小于请求条数属正常，不是错误**；agentd 收到 `200` 即确认整批、从缓冲删除。⚠ **#502 起 `stored < 条数` 有两种原因，不能只读成幂等命中**：① 真的重复投递（durable 档被 `ON CONFLICT DO NOTHING` 跳过）；② **本批里有 stream 档碎片**——它们**成功转发也不计入 `stored`**（根本不 INSERT），一个全是碎片的批可以 `stored: 0` 且完全正常。⇒ 单看 `stored` 分不出这两种，**要分开就读下面那个 additive 计数** |
| `seq_first` / `seq_last` | 本批**新插入**事件分配到的 seq 区间（`seq_first ≤ seq_last`）。**当 `stored == 0`（空批次 / 全重复批次 / 整批都是 stream 档）时两者均为 `null`**——这是「没有新事件落库」的明确信号，agentd 不应据此推进任何游标（本来也没有新 seq）。seq 由 portal 在**同一事务**内 `chat_sessions.last_seq` 逐条 +1 分配（`UNIQUE(session_id, seq)` 兜底）；**seq 只在 portal 产生，worker/agentd 永不自造**；**跳号合法**（§5.1 注记） |
| `stream_forwarded` | **#502 起 additive**：本批**真的被转发到浏览器**的 stream 档条数（没转发就不计：重复投递的碎片会被累加器的「首次观测才转发」挡掉 ⇒ 重投那一整批它是 `0`）。它是碎片不落库之后**唯一**剩下的碎片级去重信号（§9.4a）。**runner 今天不读它**（`runner/agentd.js:725` 那条 debug 日志只报 `stored` 与 `count`），旧 agentd 不读它也照旧工作 ⇒ **协议形状零改动**；写它只为把「为什么 `stored` 比条数小」在排障时能直接看出来 |

幂等与重试（runner §7.3）：**at-least-once**——agentd 只有收到 `200` 才确认删除；任何失败重试**整批**，重复批次安全。

#### 9.4a 写入侧的档位与事务边界（issue #502 形态 M）

**判定用引擎导出的档位，不在本站抄名单**：`erix-agent` 导出 `EVENT_TIERS` / `eventTierOf`，
portal 只问「这条事件是不是 stream 档」。现查（本机已安装引擎）：stream 档含 `assistant_delta`、
`reasoning_delta`、`tool_call_delta`、`delta`、`tool_call`；事实档含 `round_start`、`round_end`、
`tool_use`、`tool_result`。抄名单的坑是引擎 additive 加一类碎片时本站会**静默漏网**（又开始落库）。

- **stream 档**：**不 INSERT、不 `allocSeq`**（一个 seq 都不烧），只 ① 喂进程内累加器 ② 转发浏览器 SSE
  （帧**不带 `id:`**）。⇒ 判据「体积掉下来」的来源就在这里，不在任何索引上。
- **重复投递的转发去重（审计 M-6①）**：碎片不落库 ⇒ `ON CONFLICT` 那条 durable 幂等闸对它不存在，
  而 U3 是 at-least-once ⇒ 整批重投时若照旧「每条都推一次 SSE」，界面会把同一段正文**加两遍**。
  现在由累加器**首次观测才转发**：`bufferTx.observe(...)` 返回 `true` 才计入 `stored`/推 SSE，
  返回 `false`（重复）就整条跳过，`stream_forwarded` 因此是 0。这是**唯一**剩下的碎片级去重信号
  （`client_event_id` 计数器），所以累加器的 `counters` 必须有上界（`PARTIAL_MAX_COUNTERS_DEFAULT = 8`，
  按 attempt 保留、丢最老）。
- **缓冲变更只在 COMMIT 之后生效（审计 M-6②）**：写循环里对累加器的所有变更走 `stage()` 出来的事务视图，
  `COMMIT` 成功后才 `commit()`；回滚 ⇒ 直接丢弃。否则会出现「内存里有正文、库里那一轮根本没落」这种
  **只有内存知道**的假事实（它会经补发帧被当成已定稿正文渲染出去）。终态侧同理：
  `retirePartialBuffer` 只在真的写了 `run_end` 且 COMMIT 之后调（没写成就什么都别收，重试腿再来一次）。
- **`round_start` 是累加器的轮次边界**：它属于事实档、照常落库并占 `seq`；portal 顺手把它的 `seq`
  记进累加器当作**本轮的身份**（`roundSeq`）。**这就是 §5.1 那条「两端对同一个事实」的另一半**——
  前端在 `case 'round_start'` 里记同一个数，快照帧带同一个数，两边一比对才知道该不该覆盖气泡。

**派生写入：同一事务里的 `tool_calls`（issue #283）**

| 事件 | 写法 | 口径 |
|---|---|---|
| `tool_use` | `INSERT INTO tool_calls (run_id, call_id, round, name, input) … ON CONFLICT (run_id, call_id) DO NOTHING` | 行的唯一来源（round/name/input 只能从 tool_use 取） |
| `tool_result` | `UPDATE tool_calls SET duration_ms = $3, result_digest = $4 WHERE run_id = $1 AND call_id = $2 AND duration_ms IS NULL AND result_digest IS NULL` | 回填耗时与结果摘要（两列在 baseline schema 里早已存在 ⇒ **零 DDL**；此前 portal 从来没有这条 UPDATE，导致事件 payload 里有值、表里 741 行全 NULL） |

- **顺序是硬前置**：`tool_use` 循环必须跑在 `tool_result` 循环**之前**——两者可能同批（且批内 `tool_result` 可以排在 `tool_use` 前面）、也可能跨批，而 `tool_result` 只 UPDATE 不 INSERT，行不存在就一枪打空（防漂移用例：同批里把 `tool_result` 放前面仍须写入）。
- **UPDATE-only，不 INSERT**：`tool_calls` 行缺失（只见到 `tool_result`、没见到对应 `tool_use`）⇒ **更新 0 行、静默不补记**，不为此引入 INSERT（`round`/`name`/`input` 在 `tool_result` 里没有可靠来源）。同理 `payload.tool_call_id` 缺失的 `tool_result` 直接跳过（不猜键）。
- **幂等且不擦写**：守卫 `AND duration_ms IS NULL AND result_digest IS NULL` ⇒ 整批重发（at-least-once）与「后到的同 `call_id` 空值事件」都不会把已写的值改回 NULL（语义 = 首次观测即真相、先到先得）。两列用同一条 UPDATE 同一口径，不拆成两个逐列守卫：一次工具调用只有一个 `tool_result` 事件（两列同源同时到），拆列只翻倍查询。
- **取值口径**：`duration_ms` 非有限数（含 `null`）⇒ 写 `NULL`，**不写 0**（引擎未给时长与引擎测出 0ms 是两件事，后者照写 `0`）；`result_digest` 与事件 payload **逐字一致**（portal 不截不断不重排版；worker 侧已按 500 字截断，见 §5.3 第 7 行）。
- **旧数据不可回填**：历史 `run_events` 里本来就没带 duration（erix-agent 0.18.0 的缺口，上游 erix-agent #285 跟修），因此已存行仍是 NULL，**不跑数据修补、也不拿 `created_at` 之类造一个假时长**。
- 防漂移：`portal/test/internal.test.js` 的 `issue #283 U3：*` 用例集（同批写入 / 顺序陷阱 / 跨批 / 重复投递 / 空值不擦写 / 行缺失 0 行 / 逐字一致 / NULL 与无键跳过）。`portal/test/fake-internal-pool.js` 的 `tool_calls` 分支**从 SQL 文本里解析 `IS NULL` 谓词**并模拟 `UNIQUE(run_id, call_id)`（fake 必须模拟真库约束）；变异取证：删掉守卫 ⇒「后到的同 call_id 空值事件不得把已有值擦成 NULL」必须红。

错误：`400 validation_failed`（条数/字节超限、`payload` 非对象、`client_event_id` 格式非法）；`401 token_invalid / token_revoked`；`403 run_ownership_mismatch`；`404 run_not_found`；`409 lease_lost`；`409 run_terminal`（终态 run 不再接受事件——终态 barrier，runner §7.6）；`429 rate_limited`；5xx 无限退避重试（§9.13）。

### 9.5 `POST /api/internal/heartbeat`（U4：心跳 + 租约续期）
> ⚠️ **#1181 说明。** 心跳下行仍带 `max_output_tokens`（后端未改，值改由 `litellm_params.max_tokens` 供给），但 runner 不再钳制它：只有当两值都是合法正整数且 `max_output_tokens ≤ floor(context_window/4)` 时才透传 `{context_window, max_output_tokens}`，否则整对不传元数据（不发明值）。管理台已无独立 `max_output_tokens` 字段（见 §4.9）。


请求（间隔 **15s** ⚠️）：

```json
{
  "agent_version": "0.26.0",
  "runner_version": "0.1.41",
  "build_revision": "8e28cc1c2b0e4b0e1a2f3c4d5e6f7a8b9c0d1e2f",
  "runs": [
    { "run_id": "9d3b2f1e-...", "status": "running", "worker_pid": 1234, "claim_token": "ct_3f8a..." }
  ]
}
```

> **版本是构建产物，不是运维旋钮**（issue #404 结案）。三个版本字段一律来自 FDE 镜像构建期烘进去的
> `/opt/erix/build-info.json`（`runner/Dockerfile` 写、`runner/lib/build-info.js` 读）；读不到就报
> `unknown`，**不再有 `'0.1.0'` 这类兜底常量**——一个看起来合法的假值比空值更难发现。
> `ERIX_AGENT_VERSION` 只剩 override 身份（默认不设，portal 仅在显式钉值时注入）。

| 字段 | 说明 |
|---|---|
| `agent_version` | **erix-agent（引擎）版本**，构建产物；portal 会落账到 `containers.agent_version`（仅当与现值不同，见下）。空/缺 ⇒ 不写，**不会拿 `unknown` 去覆盖上一次的真值**（兼容旧 agentd） |
| `runner_version` | station runner 自身版本（`additive`，旧 portal 忽略） |
| `build_revision` | 构建所用 git commit（`additive`；本地/dev 构建为 `unknown`） |
| `runs[].run_id` | 当前活跃 run 的 id |
| `runs[].status` | `running`（agentd 只上报在跑的 run；终态 run 在 U2 后即从列表移除）。其余值保留、portal 忽略 |
| `runs[].worker_pid` | 该 run 的 worker 进程 pid（观测用） |
| `runs[].claim_token` | **逐 run 携带**：本次认领的 `claim_token`（§9.3）。portal 对每个 run 校验「当前有效租约的 claim_token == 请求携带值」后决定是否续租（runner §4.2） |

响应 `200`（**部分失败**：单个 run 的租约丢失不使整次心跳失败）：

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

| 字段 | 说明 |
|---|---|
| `now` | 服务端时间（供 agentd 校时） |
| `stop_run_ids` | portal 侧 `cancel_requested_at` 已置位但 SSE `stop_request` 可能未达的 run——**停止指令的兜底通道**（SSE 为主、心跳为备）；agentd 对列出的 run 执行 abort |
| `revoked` | 保留字段，**当前恒为 `false`**：吊销不走 200——`authenticateContainer` 对 `revoked_at` 非空的行在鉴权阶段直接 `401 token_revoked`（审计 #34 F-C；agentd 的 200 分支仅作同径兜底） |
| `runs[]` | **逐 run 续租结果**。未出现在请求 `runs[]` 里的 run 不产生结果行 |
| `runs[].lease` | `renewed`（claim_token 匹配，已续租 `lease_until = now + 90s` ⚠️）或 `lease_lost`（claim_token 不匹配——该 run 已被 re-claim / 租约易主） |
| `runs[].lease_until` | 仅 `lease: renewed` 时返回（续租后的到期时刻） |
| `runs[].reason` | 仅 `lease: lease_lost` 时返回：`reclaimed`（已 re-claim）/ `released`（已被 U12 释放）/ `terminal`（已终态） |
| `models` | 下行 LLM 数据面配置（#117）：`{ main: {model, type}, embedding?, vision? }`，值为 LiteLLM 的 `model_name`（**不是** DB 槽位里的 `model_info.id`）；无 active LiteLLM binding → `null`。模型名的漂移对账见下「模型名对账（#289）」。#309 的下行形状：`{ main: { model, type, context_window?, max_output_tokens? }, embedding?, vision? }` —— `main` 可额外带 `context_window` 与 `max_output_tokens`（与门户模型列表**同一个 `toModel()` 生效值**，且**按对账后的新名**取同一个 deployment；回退口径与别名对照表见 §4.9），**只在非 null 时带键**（没值就整个键不出现，不是 `key: null`）。⚠ **#316：两个键的值是**归一后的正整数**（门户侧与 runner 同一条 `positiveIntOrNull()` 判据）：存成数字串的窗口（`"262144"`）会**以 number** 下行；真小数（`262144.5`）/ `≤0` / 非数字算「不可得」⇒ 那个键**不出现**（而不是把一个 runner 一定会丢掉的值发下去）。⚠ **切片 1.5 的行为变化（有意）**：~~`max_output_tokens` 现在是**生效值**（没手填过则是 `floor(context_window/4)`，§4.9 的四级回退链、同一份算法）~~ —— **已由 #1181 取代**：下行值只来自 `litellm_params.max_tokens`（不再有 `floor(context_window/4)` 回退：缺值 ⇒ 键不出现，runner 整对不传元数据并告警）。「两键都不出现」现在只剩**连 `context_window` 都没配**（以及拿不到目录）那几种；而**不注入 gateway 的老调用形状仍逐字节不变**（兼容面，测试钉着）。名字就 `max_output_tokens` 一个拼写（与门户 DTO 同名同值，别名对照表见 §4.9）。embedding/vision 不带元数据。元数据**复用对账那一次 `GET /model/info`**（不新增网关调用），网关抖动/未注入 client 时退回无元数据且不抛错；runner 接线是 #309 切片 2 |

语义（与 runner §4.2 U4 一致）：

- **续租**：portal 对每个 run 校验 `claim_token` 匹配当前有效租约 → 续租（`lease_until = now + 90s` ⚠️）；不匹配 → `lease: lease_lost`。
- **`lease_lost` vs `revoked`**：`lease_lost` 是 **run 级**（单个 run 的租约被取代）→ agentd **本地 abort 该 run 的 worker、丢弃其缓冲与 spool**，不再续传该 run 的任何写；`revoked` 是 **容器级**（token 吊销 / offboard）→ agentd 停领新任务、drain（abort 全部在跑 run → 等 worker 退出；v0.1.x 这一步还包含「清理 worktree」，D8 修订后 agentd 不再创建 worktree ⇒ 无此清理动作）后退出。`revoked` **不在 `200` 内表达**：吊销由鉴权阶段 `401 token_revoked` 给出（SSE revoke / claim 401 / heartbeat 401 三径同源，issue #22）；`401/5xx` 对非吊销原因才是整次心跳失败（指数退避重试）。
- **停止兑底**：`stop_run_ids` 是 portal 侧 `cancel_requested_at` 已置位但 SSE `stop_request` 可能未达的 run 的兑底通道（SSE 为主、心跳为备）。

幂等：天然幂等（覆盖写 `last_heartbeat`、续 lease）。portal 侧判定：**连续 3 次心跳丢失（45s ⚠️）判容器死**；run 级处置走租约到期 re-claim（runner §6.4）。

错误：`400 validation_failed`（`runs[].claim_token` 缺失/格式非法）；`401 token_invalid / token_revoked`；`429 rate_limited`；5xx 无限退避重试（§9.13）。

#### 模型名对账（#289）

LiteLLM 侧带外改名（管理员在网关 UI 改 `model_name`）后，`fde_llm_bindings.*_model_name` 与 per-FDE virtual key 的 `models` 白名单**两处快照同时过期** ⇒ 数据面按名字拒请求，用户看到的却是 auth 类 403。心跳路径上 portal 会自愈这个漂移。

- **触发点**：**只有 U4 心跳**（`internal.heartbeat` → `getFdeLlmHeartbeatModels(pool, user.id, { gateway: ctx.llmGateway })`）。**不是定时任务**——没有独立循环、没有 portal 启动扫描；FDE 不在跑（无心跳）就完全不产生写。
- **判据**：`model_info.id → model_name`。id 是稳定身份（Station 槽位存的就是它），名字是可改的别名 ⇒ 拿 id 反查到的名字与库里不同即漂移。
- **动作顺序（固定，反序会造出持续 403）**：
  1. 先 `POST /key/update` 把该 FDE virtual key 的 `models` 白名单扩成**新旧名并存**（旧名不摘：摘掉对修 403 无必要，且会打断仍带旧名在飞的流量）；
  2. 后 `UPDATE fde_llm_bindings SET <命中列>, updated_at = now() WHERE fde_id=$1 AND state='active'`（只 SET 漂移列，多槽位漂移合成一条 UPDATE）。

  反序（先回写 DB、后扩白名单）会留下「DB 已是新名 / key 仍只认旧名」的窗口——下行新名立刻被 key 白名单拒，且这个分叉**不会被下一次心跳自愈**（下一次心跳比对时两边已一致）。
- **三种保守放行（全部只 `console.warn`、不抛错，心跳照常返回 `200`，下行继续用旧名）**。运维按 `reason` 字面量 grep（前缀 `[llm] binding model name reconcile`）：

  | 情形 | 日志行 | `reason` 字面量 |
  |---|---|---|
  | 网关不可达 / `GET /model/info` 抖动 | `... reconcile skipped` | `model_list_unavailable` |
  | `model_info.id` 不在网关返回的映射里（模型已删/换 id） | `... reconcile skipped` | `unknown_model_id` |
  | `/key/update` 失败 | `... reconcile failed` | **无 `reason` 字段**（只有 `slots` / `error_status`） |
  | 白名单已扩但回写 `fde_llm_bindings` 抛错 | `... reconcile failed` | `binding_update_failed` |

  第四行是安全态而非半残态：key 已接受新旧两名 ⇒ 下行旧名照样可服务，绝不下行新名（否则出现「DB 旧名 / 下行新名」分叉）。
- **已接受代价**：
  - 带外改名到「下一次心跳 + 映射 TTL」之间仍发旧名，最坏 ≈ 心跳间隔 15s + `model_list` 缓存 60s ⇒ 这段时间的 403 不消除，只是**不再无限持续**；
  - `unknown_model_id` 在心跳路径**只 warn 不失败**——这条路径上抛错只会砸到 agentd，砸不到用户；用户可见的 fail-fast 在切片 B2（消息发送前预检）。
- **TTL 缓存按 client 对象身份分槽**（`llm.js` 模块内单槽缓存，`ttlMs` 缺省 60s）⇒ 接线**必须**传 serve 启动时的 `ctx.llmGateway` 单例；在心跳路径里 `createLlmGatewayClient(...)` 现造 client 会让身份比较恒不相等 ⇒ **每次心跳多打一次 `GET /model/info`**。此约束由 `portal/test/llm-reconcile.test.js` 的端到端用例钉住（两跳心跳断言 `listModels` 只被调一次）。
- **本切片不新增错误码**：`llm_model_not_found` 属切片 B2，尚未登记在 §错误码表，别按它 grep。

### 9.6 `PUT /api/internal/runs/:id/state`（U2：run 状态收敛）

同一端点覆盖 store `markRunState`（非终态）与 run 终态收敛（runner §4.2 / §9.1）。**所有转换都要求 `X-Claim-Token` 匹配当前有效租约**（不匹配 → `409 lease_lost`；**唯一例外**：`cancelling` 期间的 `{state:"running"}` 幂等 ack 不校验租约，见下「停止期间的 `running` 写入」）；转换用**条件更新（CAS）**实现——`UPDATE runs SET ... WHERE id=$1 AND status = <期望当前状态>`，0 行受影响即按非法转换处理。（**已随 issue #1347 切片 B 退役**：erix-agent 0.42（上游 #1261 阶段 2-d）起引擎不再读写 run-state，`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四方法与六个 `/runstate*` 端点同批删除，`chat_sessions.engine_run_state` / `engine_run_state_status` 两列由迁移 `0077` DROP；`runs.run_state` 本身保留，只承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach`。）

**合法状态转换表（U2 可执行的转换）**：

| 当前 `runs.status` | 目标状态 | 载荷要求 | 结果 |
|---|---|---|---|
| `queued` | `running` | `{state: "running"}` | `200`（写 `started_at`，若尚未写） |
| `queued` | `finished` / `failed` | 终态载荷（见下） | `200`（终态事务）——**#277 新增边**：认领后来得及写 `running` 就结束的 worker 路径；同一条边也是 portal `stopSession` 的「未开始就被取消」转换（那条**不经 U2**、不要求租约，见 §4.5） |
| `running` | `running` | `{state: "running"}` | `200`（幂等重放，无变化） |
| `running` | `finished` | 终态载荷（见下） | `200`（终态事务） |
| `running` | `failed` | 终态载荷（见下） | `200`（终态事务） |
| `cancelling` | `running` | `{state: "running"}` | `200` **幂等 ack**（**不改 `runs.status`**、不校验租约，见下） |
| `cancelling` | `finished` | 终态载荷（`termination.reason` 通常为 `aborted`） | `200`（终态事务） |
| `cancelling` | `failed` | 终态载荷 | `200`（终态事务） |

**`cancelling` 的口径（#277 收紧）**：「**已执行过（被 worker 领起过）、正在等 worker 报终态**」。从未执行的 run（`queued`）被停止**不进 `cancelling`**，而是由 portal 直接收敛终态（§4.5）——因为 `cancelling` 的三个属性（不可被认领、终态只能由 worker 写、不在 reaper 候选集）对没有 worker 的 run 全是死路。

**非法转换 → `409 invalid_transition`**（details 附 `{from, to}`）：`running/queued → queued`（回退）；`queued → cancelling`（未开始不得进「等 worker 报终态」态，#277）；`cancelling → running`（停止后不得回 running；**例外：该情形返回幂等 ack，不归 `invalid_transition`，见下**）。**终态 run 的任何写（非终态/终态）统一走 `409 run_terminal`，不归 `invalid_transition`**（见下「重复终态」）。

**停止期间的 `running` 写入（issue #220）**：用户 `POST /sessions/:id/stop` 先把 `runs.status` 置 `cancelling`，而停止信号抵达 worker 有延迟；引擎那次**正常**的 `markRunState('running')` 落盘不得被拒（否则会被引擎渲染成 `reason=persistence_failed` 的落盘失败，掩盖真正的取消）。口径：（**已随 issue #1347 切片 B 退役**：erix-agent 0.42（上游 #1261 阶段 2-d）起引擎不再读写 run-state，`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四方法与六个 `/runstate*` 端点同批删除，`chat_sessions.engine_run_state` / `engine_run_state_status` 两列由迁移 `0077` DROP；`runs.run_state` 本身保留，只承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach`。）

- `cancelling` + `{state:"running"}` → `200 {"state": "cancelling", "idempotent": true}`（**不伪造成 `running`**）；
- **`runs.status` 保持 `cancelling`**（§9.6/A2：停止后不回 running；`started_at` 不再前移），`run_queue` 行零改动、不合成 `run_events`——该分支**不改任何仓库状态**；
- **不校验 `X-Claim-Token`**：本分支**零写入**，没有需要 fence 的写（旧 agentd 重放只会得到同一个 ack）；反而若断言租约，就把一个无副作用的 ack 绑上了与它无关的租约竞态——停止/收敛路径会在**任意时刻**清空 `run_queue.claim_token`（#220 取证：停止后 0ms 租约仍在，终态收敛之后才为 NULL），写入稍晚一步就只是把 `409 invalid_transition` 换成 `409 lease_lost`；
- 终态之后的 `{state:"running"}` 写入语义**不变**（仍 `409 run_terminal`）；`queued` + `{state:"running"}` 仍走 CAS（租约失效 → `409 lease_lost`）。

**非终态（markRunState）**——请求：（**已随 issue #1347 切片 B 退役**：erix-agent 0.42（上游 #1261 阶段 2-d）起引擎不再读写 run-state，`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四方法与六个 `/runstate*` 端点同批删除，`chat_sessions.engine_run_state` / `engine_run_state_status` 两列由迁移 `0077` DROP；`runs.run_state` 本身保留，只承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach`。）

```json
{ "state": "running" }
```

响应 `200`。幂等：重复 `{state:"running"}` 在 `queued`/`running` 下均为 `200`（覆盖写/无变化）；`cancelling` 下的 `{state:"running"}` 见上「停止期间的 `running` 写入」（`200` ack，状态不回退）。

**终态收敛**——请求：

```json
{
  "state": "finished",
  "termination": { "reason": "end_turn" },
  "usage": { "input_tokens": 15230, "output_tokens": 2104 },
  "rounds": 3,
  "final_text": "已完成：登录按钮已改为品牌色……",
  "error": null
}
```

| 字段 | 说明 |
|---|---|
| `state` | `finished` \| `failed`（终态值） |
| `termination` | 引擎 `runToolLoop` 返回值透传，对象 `{reason, detail?}`，`reason` 取值集合见 §4.1 |
| `usage` | 整 run 用量汇总；portal 同事务写 `runs.usage` + `usage_ledger`（`source='erix'`，一 run 一条，`UNIQUE(run_id, source)`）——见 §9.9 |
| `rounds` / `final_text` | 轮数与 assistant 最终文本；portal 同事务回写 `messages` assistant 行 |
| `error` | 失败时 `{code, message, retryable}`（run 级错误码见 §6.4）；成功为 `null` |
| `title`（**#322 起摄入退役**） | 旧容器（v0.1.18 及以前）随终态仍会带一个真标题 ⇒ U2 **照旧接受不报错**（非字符串仍 400 `validation_failed`，那是 #88 以来的既有契约，不是新增码），但**值不再进任何生成链**：不截断入库、不当降级链第一级、不参与终态幂等比对。v0.1.19 起的 worker **恒发空串**。标题改由 portal 在 run 终态后自己生成（§4.5a）。 |

响应 `200`（portal 终态事务：runs 置终态 + `run_queue → done/cancelled` + messages 回写 + usage_ledger，runner §6.1）。

**重复终态语义（同载荷 vs 不同载荷）**：portal 以 `(termination, usage, rounds, final_text, error)` 的**规范化 JSON 哈希**判定是否同载荷。

| 情形 | 响应 | 语义 |
|---|---|---|
| 首次终态（`running`/`cancelling` → 终态） | `200` | 落库、不可再变 |
| 重复提交，**同载荷** | `200`（返回首次存储结果，可带 `"idempotent": true`） | 幂等命中，无变化 |
| 重复提交，**不同载荷** | `409 run_terminal`（details 附首次存储结果） | 终态不可变，新载荷**被拒、不落库** |
| 非终态写（`{state:"running"}`）落在终态 run | `409 run_terminal` | 终态不可回退 |

> **顺序约束（runner §7.4/§7.6）**：终态收敛**必须在该 run 全部事件批被 `200` 确认后才发送**；portal 在终态事务内**合成** `run_end` 事件（worker 不再经 U3 发 `run_end`，runner §7.6），payload 带 `attempt`。终态 barrier：此后 U3/U5/U8/U10 及 state 写一律 `409 run_terminal`（读端点 U6/U7/U9/U11 不受限；runner-integration §7.6 同口径）。

错误：`400 validation_failed`（终态载荷缺 `termination`/`usage`/`rounds` 等）；`401 token_invalid / token_revoked`；`403 run_ownership_mismatch`；`404 run_not_found`；`409 lease_lost`；`409 invalid_transition`（非法状态转换；`cancelling → running` 除外，见上）；`409 run_terminal`（终态 run 的写/不同载荷重复终态）；`429 rate_limited`；5xx 无限退避重试（§9.13）。

### 9.7 transcript rounds（U5/U6/U7）

store adapter 契约（runner §9.1）的落库端点；`transcript_rounds.record` 存上游 RoundRecord 全量原样，`messages` / `folded` / `folded_payload` 为派生/加速列（schema.sql）。U5 写要求 `X-Claim-Token` 有效 + run 非终态；U6/U7 读要求 `X-Claim-Token` 有效（终态 run 仍可读，见下）。

#### `PUT /api/internal/runs/:id/transcript/rounds/:round`（U5：appendRound）

请求体为 RoundRecord（完整 JSON schema；`record` 列原样全量存储，上游 additive 新字段透传不丢）：

```json
{
  "dedupKey": "9d3b2f1e-...:r3",
  "folded": false,
  "messages": [
    { "role": "user", "content": "把登录按钮改成品牌色" },
    { "role": "assistant", "content": "好的……" }
  ],
  "foldedPayload": null
}
```

| 字段 | 类型/边界 | 说明 |
|---|---|---|
| `dedupKey` | string，必填，非空，≤ 256 字符 | 本轮唯一键（上游 recordKey）；与 `(run_id, round)` 双保险的幂等键 |
| `folded` | boolean，默认 `false` | fold 只影响视图，档案完整（runner §9.3） |
| `messages` | array（可空），元素 `{role, content, ...}` | 该轮 canonical 消息数组；`role` ∈ `user`/`assistant`（judge 注入为 user role 合成消息） |
| `foldedPayload` | object \| `null` | `folded: true` 时必填；fold 后的展示载荷 |

**大小限制**：单轮请求体 ≤ **1MB** ⚠️，越界 → `400 validation_failed`。该上限在 store 适配器的 `appendRound`（`transcript-store.js`，常量来自叶子模块 `transcript-limits.js`）处执行，**两条写入路径（宿主预写与 agent 回传）都过它**；`internal.js` 的 400 是传输层更早的一次拦截（超限记录另在宿主预写侧被 `sessions.js` 转成 `400 validation_failed`，`details={field:'content', max_bytes}`，不会升格成 500）。

响应 `200`：

```json
{ "inserted": true }
```

**幂等与冲突（payload 指纹）**：portal 落库用 `UNIQUE` 约束 + `dedupKey` 双保险；撞键时 portal 比较**入参与已存 `record` 的稳定指纹**（`sha256:<24 hex>`）：

指纹口径（#333，与 erix-agent `src/store/transcript-dedup.js` 逐字对齐）：**只剔顶层**四个易变/身份键
`dedupKey` / `roundKey` / `round` / `ts`，其余字段（**含嵌套层的 `ts`** 与宿主自有未知字段）都算 payload；
顶层键顺序不影响指纹，数组顺序影响。本站实现 `portal/src/transcript-payload.js` 与上游真件按文件路径
**逐字对拍**（`portal/test/transcript-payload.test.js`）——上游改算法即红，不是口头承诺。

| 情形 | 响应 |
|---|---|
| 新 round（无冲突） | `200 {inserted: true}` |
| 同 key + **同 payload**（只漂顶层 `ts`/`round`） | `200 {inserted: false}`（幂等命中；既有行**一字不覆盖**） |
| 同 key + **不同 payload** | `409 round_conflict`（`details` = `existingFingerprint` / `incomingFingerprint` / `differingFields`，最多 8 项；新 body 被拒，既有行不变） |
| 同 round + **不同 `dedupKey`**（仅 U5 run 作用域） | `409 round_conflict`（该 round 已存在，无论 body 是否相同） |

⚠ **剔除顶层 `ts`/`round` 是 0.22 的硬需求**（#333）：引擎新增的控制行/事实行每次写都带 `ts: new Date()`
（`…:engine:round:<n>:control:<slot>` / `:fold:<fp>` / `:ttl:<fp>`），session 作用域下 `round` 也会漂（宿主取
`MAX(round)+1`）⇒ 旧判据把顶层墙钟也算进哈希 ⇒ resume 重放**伪报 409** ⇒ 引擎按持久化失败处理（终局
`persistence_failed`）。真冲突（换正文 / 数组换序）仍 `409 round_conflict`，**零新错误码**。

引擎补充行（0.22 新增，同一对写入口）：`…:control:judge-nudge` / `:extend` / `:guard-revise` /
`:forced-final`（治理注入）与 `:fold:<fp>` / `:ttl:<fp>`（事实行，`messages` 为空）。它们与轮记录同表同规则；
**对话正文不展示控制文本**（`meta.source === 'judge-control'`，见 §4.4a 注）。

fold 语义（runner §9.3）：`folded` 行与原始行共享同一键空间——fold 后原轮走 `UPDATE`（`folded=true` + `folded_payload`），**不插新行**，档案完整不删。fold 更新同样按上述冲突规则（同 payload → 幂等，不同 payload → `409 round_conflict`）。

#### `GET /api/internal/runs/:id/transcript`（U6：load）

query（均可选）：`?limit=<1..10000，默认 10000 ⚠️>`、`?cursor=<round>`（返回 `round > cursor` 的记录）。

> **游标口径（#338）**：本端点（run 作用域 legacy）的游标仍是**单个 round 号**，**故意不改**——它的行空间由
> `UNIQUE (run_id, round)` 约束（迁移 0006 保留至今）⇒ 一轮恒一行 ⇒ 「页边界切在一轮肚子里」在结构上不存在；
> 且 0.23+ 引擎只走 session 端点（§9.8b），本端点仅**版本错配**可达。session 端点的游标已换成
> `(round, append_seq)` 真 keyset（见 §9.8b S1）。

响应 `200`：

```json
{ "records": [ { "round": 0, "dedupKey": "...", "folded": false, "messages": [ ... ], "foldedPayload": null, "...": "record 列全量原样" } ], "next_cursor": 99 }
```

| 字段 | 说明 |
|---|---|
| `records` | 按 `round` **升序**，`record` 列原样返回（每项含 `round`） |
| `next_cursor` | 本页最后一条的 `round`；无更多记录时为 `null` |

**分页/大小约束**：`limit` 限定单响应**行数**（默认 10000 ⚠️）；上游 `load(runId)` 语义 = 不带 query 拉全量（行数超出 `limit` 时由 adapter 用 `cursor` 循环拉取，`next_cursor` 为 `null` 即到底）。

> ⚠ **读侧没有体积闸（2026-10-22 更正）**：本节旧文写着「portal 对单响应序列化体设 8MB 上限，单条 record 超限 → `400 response_too_large`」——
> `grep -rn response_too_large portal/src` **零命中**，该错误码与那道闸**不存在**（体积闸只在**写**侧：
> `INTERNAL_ROUND_LIMIT = 1.5MB`，`portal/src/http.js` 的 `PUT …/rounds/:round`；超限是 `413 payload_too_large`）。
> 读侧的实际上限是**行数** `limit`（≤10000），单条 record 再大也照发（`record` 列写入时已被 1.5MB 卡住）。

**404/终态/lease 语义**：run 不存在 → `404 run_not_found`；不属本容器 → `403 run_ownership_mismatch`；`X-Claim-Token` 失配 → `409 lease_lost`；**终态 run 仍可读**（transcript 是 resume/审计源，不可变但不拒绝读）→ `200`。

#### `GET /api/internal/runs/:id/transcript/recall`（U7：recall）

query：`from_round`（含，默认 0）/ `to_round`（含，默认最大）/ `pattern`（必填）。

| 字段 | 语义 |
|---|---|
| `pattern` | string，必填，非空，≤ 256 字符。**子串匹配**（大小写敏感），作用域 = 搜索范围内每轮的 `messages[*].content` 与 `folded_payload` 文本（折叠原文同属档案，runner §9.1） |
| `from_round` / `to_round` | 搜索范围 `[from_round, to_round]`（含两端），默认全范围；`from_round > to_round` → `400 validation_failed` |

响应 `200`：

```json
{ "text": "……命中的档案原文（含 folded_payload，折叠原文同属档案）……", "truncated": false, "matched_rounds": 3 }
```

| 字段 | 说明 |
|---|---|
| `text` | 命中轮次的原文拼接（按 round 升序） |
| `truncated` | `true` = 因上限/超时截断（未穷尽匹配） |
| `matched_rounds` | 命中的轮次数 |

**上限与超时**：扫描上限 **2000 轮** / 结果文本上限 **1MB** / 扫描超时 **200ms** ⚠️（先到者触发）→ 返回已命中部分并置 `truncated: true`。只读；lease/404/终态语义同 U6。

> ⚠️ **P1 可暂未实现本端点**：此时返回 `501`，错误码 `not_implemented`（`retryable: false`）。**worker 降级行为**：adapter 把 `501 not_implemented` 映射为 recall 工具「不可用」，引擎本轮**不带 recall 能力继续**（judge 可能记 `degraded`，§5.3 类型 12）——**不因 recall 缺失中断 run**；契约形状保留，后续分期补齐。

### 9.8 checkpoint（U8/U9）——**已退役**（issue #640）

> **这四个端点不存在了**：`PUT/GET /api/internal/runs/:id/checkpoint{,/latest}`（U8/U9）与
> `PUT/GET /api/internal/transcript/:key/checkpoint{,/latest}`（S3/S5 编号见 §9.8b 的表）。
> 带**有效**内部认证打过去得到的是 `404 not_found`（不是 405、不是 500）——判据：
> `portal/test/http-runstate.test.js` 的「#640 退役回归」那条用例。

**为什么删**：erix-agent 0.33.0（上游 #838 S2，本站 #530）把 run snapshot 整个退役，引擎不再调
`saveRunSnapshot` / `loadLatestRunSnapshot`（0.33.0 源码现查零命中），恢复只靠账本
（`transcript_rounds` + `transcript_recovery_rows`）。本站随即拆掉整条竖切：runner 侧两个 store 方法与
agentd 的四条转发、portal 侧四个路由与四个存储函数、以及承载它的快照表（迁移
`0041-retire-run-checkpoints.sql` `DROP TABLE`）。真库现查：17 行 / 565,248 B、
`max(updated_at)` = 2026-11-11（0.33 上线后零写入）、FK 是 child 端且零视图/触发器依赖。

**编号与历史口径**：U8/U9/S3/S4 的号**不回收**；本节以下旧内容（revision CAS、`checkpoint_stale`、
`204` 语义、0034 的终态读空注记）作为历史保留在 git 历史里，**不再是活契约**。

**仍成立的同名物**（别一起删掉）：错误码 `checkpoint_failed` 仍是**可重试码值域**里的历史值
（旧档案的重试判定要读它，`runner/lib/termination.js` 写明理由）；`persistence_error.phase` 的
`checkpoint_before_tool` / `checkpoint_after_tool` 仍要能在旧事件/旧终态里显示；
事件流里的 `checkpoint` 事件类型、run-state 里恒为 0 的 `deterministic.errors.checkpoint` 与这张表无关。

### 9.8a runstate（saveRunState / loadRunState，0.9.0 八方法契约，issue #43）（已退役：issue #1347 切片 B ⇒ 端点删除，打过来 404 `not_found`）

0.6.0 起引擎 `TranscriptStore` 契约要求 8 方法（run 前 fail-closed 校验，缺即 TypeError，host-upgrade-guide §2）；`saveRunState`/`loadRunState` 持久化/恢复引擎确定性 run state（resume 依赖），落 `runs.run_state jsonb`（schema.sql；不变式 3「DB 是状态真相」）。（**已随 issue #1347 切片 B 退役**：erix-agent 0.42（上游 #1261 阶段 2-d）起引擎不再读写 run-state，`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四方法与六个 `/runstate*` 端点同批删除，`chat_sessions.engine_run_state` / `engine_run_state_status` 两列由迁移 `0077` DROP；`runs.run_state` 本身保留，只承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach`。）

#### `PUT /api/internal/runs/:id/runstate`（saveRunState / markRunState 终态标记）（已退役：issue #1347 切片 B ⇒ 端点删除，打过来 404 `not_found`）

请求两种形态（合并写语义，`run_state = COALESCE(run_state,'{}') || patch`，并并入 `runId`）：

```json
{ "run_state": { "stateVersion": 3, "deterministic": { "rounds": 2 }, "semantic": { "text": "…", "version": 1 } } }
{ "state": "succeeded" }
```

- `{run_state}`：引擎 saveRunState 全量合并（deterministic + semantic）。（**已随 issue #1347 切片 B 退役**：erix-agent 0.42（上游 #1261 阶段 2-d）起引擎不再读写 run-state，`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四方法与六个 `/runstate*` 端点同批删除，`chat_sessions.engine_run_state` / `engine_run_state_status` 两列由迁移 `0077` DROP；`runs.run_state` 本身保留，只承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach`。）
- `{state}`：**引擎终态标记**（succeeded / unverified_error / guard_error / failed / aborted，0.9.0 `termination.js finish()`）——只合并 `state` 字段，**不触碰 `runs.status`**（宿主终态唯一权威仍是 §9.6 U2，runner §6.3-9）。

响应 `200 {ok:true}`。错误：`400 validation_failed`（run_state 非对象 / 两种形态都缺）；`401/403/404` 同其余 run 作用域写端点；`409 lease_lost`；`409 run_terminal`（终态 barrier，写不再接受）；`429`；5xx 退避重试（§9.13）。

#### `GET /api/internal/runs/:id/runstate`（loadRunState）（已退役：issue #1347 切片 B ⇒ 端点删除，打过来 404 `not_found`）

响应 `200 { "run_state": { ... } }`；从未写入 → `204`（adapter 返回 `undefined`，resume 按「无状态」正常继续）。**终态 run 仍可读**（~~读语义同 U9~~；U9 已随 #640 退役）。错误：`401/403/404`；非终态时 `409 lease_lost`；`429`；5xx 退避重试（§9.13）。

### 9.8b session transcript（S1–S6，issue #81 P2）

> **实现状态（2026-09）**：已随 `portal/src/internal.js` + `portal/src/http.js` 实现，迁移 `0006-session-transcript.sql`。
> 依据 `docs/design/conversation-state.md` §4.1：transcript key 从 runId 切到 **sessionId**（= `:key`），
> 照抄 erix-agent CLI「预写入 + resume」模式（引擎零改动）。`runId` 退回纯运维身份。

**与 run 作用域端点（U5–U7/runstate）并存**：这些端点不动，旧 runner 继续可用（向后兼容）；**U8/U9（run snapshot）已于 2026-11-17 退役（#640）**，不在这些端点之列；（**已随 issue #1347 切片 B 退役**：erix-agent 0.42（上游 #1261 阶段 2-d）起引擎不再读写 run-state，`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四方法与六个 `/runstate*` 端点同批删除，`chat_sessions.engine_run_state` / `engine_run_state_status` 两列由迁移 `0077` DROP；`runs.run_state` 本身保留，只承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach`。）
S 系列端点是 P2 起 runner 的默认路径。存储 = 既有表加列 + 部分唯一索引（评估记录见迁移文件头注释）：
`transcript_rounds.transcript_key/dedup_key`（生成列，`record->>'dedupKey'`）、
`chat_sessions.engine_run_state`。（0006 还给快照表加过 `transcript_key` + 部分唯一索引 —— 那张表已随（**已随 issue #1347 切片 B 退役**：erix-agent 0.42（上游 #1261 阶段 2-d）起引擎不再读写 run-state，`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四方法与六个 `/runstate*` 端点同批删除，`chat_sessions.engine_run_state` / `engine_run_state_status` 两列由迁移 `0077` DROP；`runs.run_state` 本身保留，只承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach`。）
#640 被 `0041` 撤掉，但 **0006 的字节是冻结的**，不改写历史。）

**鉴权三层**（对齐 §9.1 per-container token）：① `Authorization: Bearer`；② session 属主校验
（`:key` = `chat_sessions.id`，须属于该容器用户，否则 404 `session_not_found` / 403
`session_ownership_mismatch`）；③ **writer run fencing**：所有 S 端点必带 `?run_id=<writer runId>`
query 参数 + `X-Claim-Token` 头——writer run 必须属于该 session（否则 400 `transcript_key_mismatch`）
且持当前有效租约（否则 409 `lease_lost`）。终态后 queue 释放 claim_token → 一切写自动
409 `lease_lost`（S 端点不提供终态后读；读写都发生在活跃租约窗口内）。

**行语义（与 U5 的关键差异）**：CLI 模式下宿主预写行与上一轮引擎记录**同行号**（round = latestRound），
故 S2 的行唯一性判据是 `(transcript_key, dedup_key)` 而非 `(key, round)`；`dedup_key` 幂等——
崩溃重跑同 dedupKey 重放返回 `{inserted:false}`（**绝不产生重复 user 消息**），同 dedupKey 不同 body
409 `round_conflict`（fold 更新 false→true 视为合法 UPDATE，同 U5 口径）。S1 行序
`round ASC, append_seq ASC`（迁移 0016 的持久化追加序：同 round 多行按入档**追加**序；`created_at` 会有
完全相同的行、不能确定性还原——与下面「S1 分页」同一条口径）。

| 端点 | 语义 |
|---|---|
| `GET /api/internal/transcript/:key` | load 全量（`limit`/`cursor` 分页；**cursor 是不透明串** `<round>:<append_seq>`，见下「S1 分页」） |
| `PUT /api/internal/transcript/:key/rounds/:round` | appendRound（body = RoundRecord 全量，dedupKey 必填 ≤256 字符，body ≤1MB） |
| ~~`PUT /api/internal/transcript/:key/checkpoint`~~ | **已退役（#640）**：⇒ `404 not_found`，见 §9.8 |
| ~~`GET /api/internal/transcript/:key/checkpoint/latest`~~ | **已退役（#640）**：同上 |
| `PUT /api/internal/transcript/:key/runstate` | saveRunState `{run_state}` / markRunState 终态标记 `{state}`（合并写，blob 并入 `runId = :key`，引擎契约 `loadRunState(key).runId === key`）；不动 `runs.status` **已退役（issue #1347 切片 B）**：端点/方法已删 ⇒ 有效内部认证打过去是 404 `not_found`（不是 405/500）；`runs.run_state` 列仍在（宿主旋钮载体） |
| `GET /api/internal/transcript/:key/runstate` | loadRunState；无 → 204 **已退役（issue #1347 切片 B）**：端点/方法已删 ⇒ 有效内部认证打过去是 404 `not_found`（不是 405/500）；`runs.run_state` 列仍在（宿主旋钮载体） |

**S1 分页（`GET /api/internal/transcript/:key`，issue #338）**：

- `?limit=<1..10000，默认 10000>`：**按行**截断（量纲是**行**，不是轮——0.23 账本一轮是多行：
  1 条载体 `:engine:round:<n>` + 1 条 assistant `:msg:<n>:0` + 每个工具调用 1 条 `:msg:`，实测约
  2–3.3 行/轮 ⇒ 一页 10000 行 ≈ 3000–5000 轮）。
- `?cursor=<round>:<append_seq>`：**不透明串**，即 `(round, append_seq)` 的**全序断点**（游标值不要自己拼，
  只把上一页的 `next_cursor` 原样回传）。服务端按 `(round, append_seq) > (cursor_round, cursor_seq)` 取行，
  索引 `transcript_rounds_session_append_idx (transcript_key, round, append_seq)` 直接支撑（零 DDL）。
- 响应：`{ "records": [...], "next_cursor": "<round>:<append_seq>" | null }`。`records` 的字段集与
  **写入口的 record 逐字相同**（`append_seq` 是分页内部列，**不进**返回集）；`next_cursor` = 本页**最后一行**
  的断点，**本页 0 行时才为 `null`**（取到行就必须给游标，哪怕正好切在一轮中间）。
- **允许一轮跨页，绝不跳行**：旧实现只带 round 且过滤 `round > cursor`（严格大于）⇒ 页边界切在一轮肚子里时
  该轮剩余行被**永久跳过** ⇒ 引擎 `foldLedgerMessages` 建出的序列里 `tool_use` 没结清 ⇒ `validateMessages`
  抛 `invalid_messages`（切点稳定、重试无效）。故 `records` 里**同 round 可能分布在相邻两页**，调用方必须
  按 `next_cursor` 翻到底再拼，不得用「round 变了」当页边界。
- 游标形态非法（不匹配 `^[0-9]+:[0-9]+$`，含旧版纯数字游标）⇒ `400 validation_failed`（`details.field = 'cursor'`，
  **零新错误码**）。**故意不做**纯数字旧游标兼容：唯一消费者是 agentd，它只回传 portal 给的串。
- **同轮多行与「载体」**：`records` 里同一 `round` 可能有多个**载体候选行**（`…:engine:round:<n>`、
  `…:engine:round:<n>:resume`）——这是崩溃恢复的正常形状（0.23 的 `:resume` 行只带引擎控制文本，见
  `orchestrator.js` 的 `messages: cloneState(resumeEngineText)`）。宿主侧逐行投影**每轮取行序第一个载体**，
  口径与 #339 定性（已从「待修缺陷」改判为「已钉住的哨兵」）见
  `docs/design/conversation-state.md` §6「逐行投影的载体口径与 #339 定性更正」。
  **本端点只负责按 `(round, append_seq)` 原样给行**，不做任何折叠、合并或去重。

**runner 侧接线**：`markRunState('running')` 仍走 U2 真 runId（runs 表生命周期，sessionId 绝不进 U2）；（**已随 issue #1347 切片 B 退役**：erix-agent 0.42（上游 #1261 阶段 2-d）起引擎不再读写 run-state，`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四方法与六个 `/runstate*` 端点同批删除，`chat_sessions.engine_run_state` / `engine_run_state_status` 两列由迁移 `0077` DROP；`runs.run_state` 本身保留，只承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach`。）
宿主预写 dedupKey = `<key>:input:<messageId>`（`messageId` 经 U1 ticket `run.message_id` 下行）；
resume=true 时不传 initialMessages/initialUserMessage（引擎恢复记录即完整上文）；**P3 PR③ 起两侧都永不传 `initialMessages`**
（issue #69 的「文本注入」链路已整体退役：ticket `run.history`、`RUN_START.history`、`runner/lib/history.js`
与 env `STATION_HISTORY_MAX_*` 全部删除；非 resume 只传 `initialUserMessage = run.task`，对齐上游 CLI 的
`...(resume ? {} : { initialUserMessage })`）。部署顺序：
**portal 先上（S 端点纯增量，旧 runner 无感），FDE 镜像（runner/agentd/worker）后上**。

### 9.8c 终态标记通道与账本恢复行（#500 / #43；#777 A3 补登记）

本节五条（下表）**只有 session 与 run 两种作用域的内部面**，鉴权与其余 U/S 端点同构：每请求
`Authorization: Bearer <per-container token>`（§9.1）+ session 属主闸（`fetchSession`）+ writer run fencing
（`?run_id=` 必带、writer run 必须属于该 session、且 `X-Claim-Token` 与当前活租约相等）。
**它们不是同源接口**：容器↔portal 的内部通道，走 Traefik 的 `ipAllowList`（§9.1 行），浏览器拿不到那个 token。

| 端点 | 响应 | 幂等 / 只读 |
|---|---|---|
| `GET /api/internal/runs/:id/runstate/status` | `200 {status:{…}}` 或 `204`（无体）| 只读 **已退役（issue #1347 切片 B）**：端点/方法已删 ⇒ 有效内部认证打过去是 404 `not_found`（不是 405/500）；`runs.run_state` 列仍在（宿主旋钮载体） |
| `GET /api/internal/transcript/:key/runstate/status` | 同上 | 只读 **已退役（issue #1347 切片 B）**：端点/方法已删 ⇒ 有效内部认证打过去是 404 `not_found`（不是 405/500）；`runs.run_state` 列仍在（宿主旋钮载体） |
| `GET /api/internal/transcript/:key/recovery-rows` | `200 {rows:[…]}`；**空 = `{rows:[]}`，永不 `204`** | 只读 |
| `PUT /api/internal/transcript/:key/recovery-rows` | `200 {added:true\|false}` | 幂等（同 `dedupKey` 同 payload ⇒ `false`）|
| `DELETE /api/internal/transcript/:key/recovery-rows` | `200 {cleared:true\|false}` | 天然幂等 |

#### 终态标记通道：`/api/internal/runs/:id/runstate/status` 与 `/api/internal/transcript/:key/runstate/status`（已退役：issue #1347 切片 B ⇒ 端点删除，打过来 404 `not_found`）

这是 §9.8a / §9.8b 两个 `…/runstate` 写端点的**只读对应面**（引擎 `loadRunStateStatus`）。（**已随 issue #1347 切片 B 退役**：erix-agent 0.42（上游 #1261 阶段 2-d）起引擎不再读写 run-state，`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四方法与六个 `/runstate*` 端点同批删除，`chat_sessions.engine_run_state` / `engine_run_state_status` 两列由迁移 `0077` DROP；`runs.run_state` 本身保留，只承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach`。）

- **读的是独立列，不是 blob**：run 作用域读 `runs.run_state_status`，session 作用域读
  `chat_sessions.engine_run_state_status`（列 = 迁移 `0014-run-state-status.sql`）。列有值时它**就是响应**，（**已随 issue #1347 切片 B 退役**：erix-agent 0.42（上游 #1261 阶段 2-d）起引擎不再读写 run-state，`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四方法与六个 `/runstate*` 端点同批删除，`chat_sessions.engine_run_state` / `engine_run_state_status` 两列由迁移 `0077` DROP；`runs.run_state` 本身保留，只承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach`。）
  本站不重写、不补充：`200 { "status": <那一列的原文> }`——所以 `status` 里有什么由写侧决定
  （§9.8a 写的 `{status, runId, ts}`，`http.js` 不加工）。
- **旧形态回退（兼容面，不是第二个真相源）**：状态列为 `NULL` 时才去看旧 `run_state` / `engine_run_state` 里的（**已随 issue #1347 切片 B 退役**：erix-agent 0.42（上游 #1261 阶段 2-d）起引擎不再读写 run-state，`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四方法与六个 `/runstate*` 端点同批删除，`chat_sessions.engine_run_state` / `engine_run_state_status` 两列由迁移 `0077` DROP；`runs.run_state` 本身保留，只承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach`。）
  `state` 字符串，回 `200 {status:{status:"<那个串>"}}`；两者都没 ⇒ **`204` 无体**（不是 `200 null`）。
  实现：`internal.js:1933-1951`（回退与抛错都在这一处，两条共用）。
- **形状不合是 `500`，不是 `204`**：有状态列但它不是带非空 `status` 字符串的对象，或旧 blob 不合法 ⇒
  `500 run_state_status_corrupt`（`internal.js:1933-1951`）。区别是故意的：「没终态」与「账坏了」必须分开。
- **`X-Claim-Token` 只在非终态时校**（与 §9.8a 的 `GET …/runstate` 同口径）：`loadRunStateStatus` 先判（**已随 issue #1347 切片 B 退役**：erix-agent 0.42（上游 #1261 阶段 2-d）起引擎不再读写 run-state，`markRunState` / `saveRunState` / `loadRunState` / `loadRunStateStatus` 四方法与六个 `/runstate*` 端点同批删除，`chat_sessions.engine_run_state` / `engine_run_state_status` 两列由迁移 `0077` DROP；`runs.run_state` 本身保留，只承载宿主旋钮 `host_max_rounds` / `host_review_only` / `host_coach`。）
  `isTerminal`，非终态才 `assertClaimToken`（session 那条：`internal.js:2009-2010`；run 那条：`internal.js:2206-2207`）
  ⇒ **终态后仍可读**（这是它与下面三条恢复行端点的**关键差异**）。
- **session 那条额外要求 `?run_id=<writer runId>`**：与 §9.8b 整个分支共用一道闸（缺失 ⇒ `400 validation_failed`，
  `details.field='run_id'`，`http.js:6040-6044`）；writer run 不属于该 session ⇒ `400 transcript_key_mismatch`。

#### 账本恢复行三件套：`/api/internal/transcript/:key/recovery-rows`（issue #500）

引擎 0.33.0 的三个可选方法（`listRecoveryRows` / `appendRecoveryRow` / `clearRecoveryRows`）的 portal 面；
表 = `transcript_recovery_rows`（迁移 `0038-transcript-recovery-rows.sql`，**新表而非给 `transcript_rounds` 加列**，
原因写在那份迁移的文件头：恢复行**不进** `load()` / `loadRawRows()`）。⚠ **只有 session 作用域**：
本站**没有** run 作用域的 `/runs/:id/recovery-rows`（引擎的 `runId` 在这里就是 transcript key = sessionId）。

- **鉴权三层与其余 S 端点逐字一致，但**不享**终态豁免**：三个方法都是无条件 `assertClaimToken`
   （`internal.js:2094`、`:2106`、`:2135`，对照 `:2010` / `:2207` 的条件式写法）⇒ **run 终态后，凡是走到租约校验的请求三者都 `409 lease_lost`**，连 `GET` 也一样。
   ⚠ **别读成「终态后一律 409」**：租约校验**不是函数第一步**——`PUT` 先跑 `assertRecoveryRowBody(body)`（`:2101`）**才** `assertClaimToken`（`:2106`），**无效 body 先到 `400`**；HTTP 层的 JSON 解析与体积闸更靠前。（终态确实会让租约失效：正常终态事务同时更新 `runs` 并清掉 queue 的 `claim_token` / `lease_until`，见 `internal.js:1116-1123`。）这与上面的
  `runstate/status`（终态可读）**不同**，也是本站故意保留的差异：恢复行只在「跑着/要续跑」时才有意义。
- **`GET` 永不 `204`**：空集是 `200 {"rows":[]}`。行序是 **`append_seq` 升序**（持久化追加序，**不是时间**；
  `transcript-store.js:386-395`），返回的是 `record` **本体**（表上的 `round` 列**不合成进去**）。
  为何不返 `204`：契约里「空」（合法降级）与「读坏了」（非数组 ⇒ `recovery_rows_unreadable` 终局）是两个结局，
  `204` 会被解析成 `null` 而把两者抹平。
- **`PUT` 的幂等与冲突**：幂等键 `PRIMARY KEY (transcript_key, dedup_key)`（迁移 0038:63）；payload 指纹与轮记录
  **同一把尺**（顶层剔除 `dedupKey`/`roundKey`/`round`/`ts`）⇒ 同键同 payload ⇒ `{"added":false}`（不新增、不覆盖），
  同键**异** payload ⇒ `409 recovery_row_conflict` + `details {dedupKey, existingFingerprint, incomingFingerprint, differingFields}`，
  **既不覆盖也不静默丢**（`internal.js:2101-2129`）。本站**只把这一种**失败扮成 409：其他失败一律原样上抛成 5xx
  （agentd 对读方法只有限重试，`RECOVERY_ROWS_MAX_RETRIES`）。
- **`PUT` 的请求体约束（两道闸，顺序有坑）**：先过 §1.5 的 `Content-Type` 闸（这条**有** `requireJson`），
  再过 HTTP 层体积闸 **640 KiB**（`http.js:5893`，超限 ⇒ `413 payload_too_large`（`readJsonBody`））；之后是端点自己的 record 闸
  （`internal.js:2060-2090` 的 `assertRecoveryRowBody`）：`kind` 必为 `"recovery"` / `dedupKey` 非空且 ≤**255** 字
  （与迁移 0038:53 的 `CHECK (length(dedup_key) <= 255)` 同一个数）/ `round` 非负安全整数 / record 本体 ≤**512 KiB**
  （`internal.js:2050`）——**两个数不同源不是笔误**：512 KiB 是「带一份 `partial-text`」的业务上限，640 KiB 是信封上限。
  ⚠ **一个未钉住的落点**：`recoveryEvent = "tool-executed"` 的形状守卫在**存储层**（`transcript-store.js:296-302` 的 `recoveryRowWriteProblem`），
  它抛的是**素 `Error`**，不是 `InternalError` ⇒ 按 `http.js:1155` 的顶层映射会落 **`500 internal`** 而不是 `400`
  （本节只现读源码、未跑端到端，所以标为**未实测**；要它稳定返 400 得改实现，不是改文档）。
- **`DELETE`**：`{"cleared":true}` = 至少删了一行，`false` = 本来就没有（**两者都是成功**）；引擎在 **fresh start、
  第一轮写之前**调它。它**只打恢复行表**，不碰 `transcript_rounds`（`transcript-store.js:400-402` 把「全站 `DELETE FROM transcript_rounds` 零命中」当成折叠重建可证无损的前提，这条 DELETE 一个字节都不碰那张表）。
- **与 #341 / #367 的 `partOf` 链式行无关**（工单点名要查的一条）：恢复行**永不载正文**（`messages` 恒空，
  迁移 0038 文件头），因此结构上不可能带分片行；而 `partOf` **链**（不是「一跳」）的解链只存在于**账本读侧**
  `portal/src/transcript-fold.js:36-45`（上游 erix-agent #415 未修、本站先解链）。⇒ **这五条端点的读写两侧都不需解链**，
  不要为了「照贴 #341」而往恢复行上拼折叠口径。
- **错误码（除 `recovery_row_conflict` 是 #500 自带的新码，其余全是 §9.13 的既有码）**：`401 token_invalid` /
  `401 token_revoked`（`authenticateContainer`，`internal.js:206`、`:219-221`）/ `400 validation_failed`（含
  `?run_id=` 缺失与 transcript key 空或 >128 字，`details.field='key'`，`internal.js:1786-1788`）/
  `404 session_not_found` / `403 session_ownership_mismatch`（`internal.js:1792-1795`）/ `404 run_not_found` /
  `403 run_ownership_mismatch`（`internal.js:254-257`）/ `400 transcript_key_mismatch`（writer run 不属于该 session，
  `internal.js:1802-1806`）/ `409 lease_lost` / `413 payload_too_large`（仅 `PUT`）。
  ⚠ 内部面的属主闸是 `internal.js` **自己那份** `fetchSession` / `fetchRun`，**不是**用户面的
  `sessions.js#fetchSession`：两套的落点不同，别把 §4.24.9 那套「形状非法也回 404」的口径搬过来。
  本面**不做 UUID 形状预检**（`decodeUuid` 只解码 + 转小写），所以**形状非法的 id 串**会直接进 `uuid` 列比较
  ⇒ PG `22P02` ⇒ 按 `http.js:1155` 落 **`500 internal`**，**不是 404**（PG 侧的 `22P02` 是既有实测结论，
  见 §4.24.4；端到端这一半本单**未实测**）。

### 9.9 usage 上报

**不单设端点**（runner §4.2）：run 用量随 §9.6 终态载荷（`usage`）上报，portal 同事务写 `runs.usage` + `usage_ledger`（`source='erix'`，一 run 一条，`UNIQUE(run_id, source)`，model.md §1.14）。网关侧用量由 portal 定期从 LLM 网关拉取落 `usage_ledger`（`source='gateway'`，规格 §11.4），不经过容器。

### 9.10 审批（U10/U11）

#### `POST /api/internal/runs/:id/approvals`（U10：创建审批单）

请求：

```json
{
  "tool_call_id": "tc_301",
  "round": 4,
  "name": "bash",
  "input_digest": "rm -rf node_modules && pnpm install"
}
```

响应 `201`：

```json
{ "approval_id": "ap_77" }
```

**`tool_calls` 行由谁何时创建（issue #10）**：`tool_calls` 行**不由 U10 创建**，而是由 portal 在 **U3 事件上报**时对 `type:"tool_use"` 事件**幂等 upsert**——`INSERT ... ON CONFLICT (run_id, call_id) DO NOTHING`（后续 `tool_result`/`tool_call_delta` 按 `call_id` 更新 `result_digest`/`duration_ms`/`judged` 等派生字段）。因此 U10 建审批单时 `tool_calls` 行必然已存在，`approvals` 的复合外键 `(run_id, tool_call_id) REFERENCES tool_calls (run_id, call_id)` 得以满足。

幂等：**一个工具调用至多一单**（`approvals` `UNIQUE(run_id, tool_call_id)`，schema.sql）；同 `tool_call_id` 重复创建 → portal 返回原单 `200 { "approval_id": "ap_77" }`（agentd 重启 re-claim + resume 后再次执行到同一工具的场景，runner §10.2）。

`tool_call_id` 为**外部 `call_id`**（事件流 `tool_use`/`tool_result` 的 `tool_call_id`，字符串如 `tc_301`），**不是** `tool_calls.id` 内部主键（uuid、不外露）；canonical 规则见 model.md §1.19。⚠️ 若 #10 改判 `tool_call_id` 为 UUID，则以 #10 为准并同步 `approvals` / `tool_outputs` / `tool_calls`（schema.sql / model.md §1.19）。

错误：`400 validation_failed`（缺 `tool_call_id`/`name` 或 `tool_call_id` 无对应 `tool_calls` 行）；`401 token_invalid / token_revoked`；`403 run_ownership_mismatch`；`404 run_not_found`；`409 lease_lost`；`409 run_terminal`（终态 run 不再接受审批单）；`429 rate_limited`；5xx 无限退避重试（§9.13）。

#### `GET /api/internal/approvals/:id`（U11：结果轮询兜底）

响应 `200`：

```json
{
  "status": "approved",
  "decided_by": "u_alice",
  "decided_at": "2026-09-12T09:06:00.000Z",
  "note": "可选备注"
}
```

```json
{
  "status": "expired",
  "expired_at": "2026-09-12T09:15:00.000Z"
}
```

| 字段 | 说明 |
|---|---|
| `status` | `pending` \| `approved` \| `denied` \| `expired`。`pending`/`expired` 时 `decided_by`/`decided_at`/`note` 缺省；`expired` 时附 `expired_at` |
| `decided_by` / `decided_at` / `note` | 仅 `approved`/`denied` 时返回 |
| `expired_at` | 仅 `expired` 时返回（portal 打 `expired` 的时刻） |

取决定与挂起语义（runner §10.1/§10.2）：

- **双通道**：SSE `approval_decision` 为主（实时，§9.12）；worker 挂起期间 agentd 每 **5s** ⚠️ 轮询本端点兜底（SSE 断线时审批不卡死）。先到者生效。
- **超时语义（issue #10，已按 topology.md §4-L6 结论写死）**：挂起 **10 分钟** ⚠️ 无决定 → **portal 的审批 reaper 把 `pending → expired`**（写 `expired_at`，修 #10 的「审批单停在 pending 导致审计失真」）；worker 侧同步本地超时按 **denied** 继续。两端收敛：worker 不等 portal 打标（本地 10min 先到者按 denied 处理），portal 的 `expired` 是**权威审计态**（「超时未决」）。
- **迟到决定处理（`expired` 后的决定）**：FDE 在审批单已 `expired` 后再点决定（公开 `POST /api/approvals/:id`，§4.8）→ **`409 approval_expired`**（决定**不被接受、不改状态**），portal 写审计（`approval.decision_late`）；U11 轮询到 `expired` 时 agentd 按 denied 收敛（run 早已继续，§10.2「run 已终态后 FDE 才点审批」同构）。
- **拒绝语义**：denied 时 worker **不抛错**——把「该工具调用被 FDE 拒绝」作为 tool_result 文本返回引擎，由模型决定改道或收尾，避免一次拒绝炸掉整个 run。
- 挂起期间心跳照常续租，run 不会被 re-claim。

### 9.11 `POST /api/internal/runs/:id/release`（U12：主动放弃已领任务）

claim 后准备工作（v0.1.x：worktree 创建 / worker fork；D8 修订后 agentd 只保证 `~/projects/<name>` 存在，不再建 worktree ⇒ [`../design/fde-platform.md`](../design/fde-platform.md) 附录 A.1）失败或 worker 崩溃时使用（runner §6.2/§6.4）。

请求：

```json
{ "reason": "worktree_failed" }
```

worker 被杀后重排的上报形态（**issue #288 additive**；没有 kill 就一个额外字段都不发）：

```json
{ "reason": "watchdog_silent", "killed_by": "watchdog", "silent_ms": 301584 }
```

| 字段 | 说明 |
|---|---|
| `reason` | string，必填，非空，≤ 64 字符。开放值（便于扩新场景，**无枚举白名单** ⇒ 新值不需协同发版），常用：`worktree_failed`（worktree 创建失败；**历史遗留值**——D8 修订后 runner 不再建 worktree，新代码不再产生它，但它是开放值、旧 agentd 与历史事件里仍存在，值本身不改）/ `worker_crashed`（worker 非预期退出）/ `fork_failed` / `prep_failed` / `agent_shutdown`；**#288 起新增 `watchdog_silent`**（F6 执行期静默看门狗判死，之前误报 `worker_crashed`） |
| `killed_by` | **issue #288 additive**，可选：`watchdog`（F6 执行期静默被判死，缺陷 A 的看门狗）\| `crash`（worker 非预期退出）。**只认这两个值**；缺省或非法值 ⇒ 视为「没有 kill 报告」，**不 400、不写事件**（旧 agentd 与「压根没起 worker」的 release 全走这条路）。它决定 portal 是否合成 `attempt_killed`（§5.3 第 14 类） |
| `silent_ms` | **issue #288 additive**，可选 number：判死前的静默时长。portal 只在 `Number.isFinite(v) && v >= 0` 时写入事件载荷（四舍五入取整），否则**整个键不出现**——绝不拿 `0` 冒充「有静默时长」（与 #283 的 `duration_ms` 同一口径） |
| `next_retry_in_ms` | **issue #288 additive**，可选 number：预留给「宿主侧退避」，portal 会原样写进事件载荷；**当前 agentd 不发这个字段**（不发就没有该键） |

**「无 kill ⇒ 零字段」口径（#288，agentd 侧已落实）**：agentd 只有在**真的**杀掉 worker 时才带 `killed_by`/`silent_ms`；`fork_failed` / `prepare_cwd_failed` / `run_data_failed` / `agent_shutdown` 这类 release 一个额外字段都不发，portal 因此一条 `attempt_killed` 都不写（零事件面），旧 agentd 与新版 portal 混跑同样成立。

响应 `200`（返回对象）：

```json
{
  "run_id": "9d3b2f1e-...",
  "run_status": "running",
  "queue_status": "pending",
  "attempts": 1,
  "max_attempts": 3,
  "outcome": "requeued"
}
```

| 字段 | 说明 |
|---|---|
| `outcome` | `requeued`（回 `pending` 待重领）\| `failed_max_attempts`（耗尽，run 终态 `failed`）\| `cancelled`（run 已停） |

**状态转换（与 `max_attempts` 对齐，默认 3，schema.sql `run_queue.max_attempts`）**：

| 前置条件 | portal 动作 | `outcome` |
|---|---|---|
| `X-Claim-Token` 失配（run 已被 re-claim） | 拒绝，不产生任何状态变化 | —（`409 lease_lost`） |
| `run_queue.status = 'cancelled'` 或 `runs.status = 'cancelling'`（用户已 stop） | queue → `cancelled`；runs → `finished`（`termination.reason='aborted'`） | `cancelled` |
| `attempts < max_attempts` | `run_queue` → `pending`（清 `owner_container_id`/`lease_until`/`claimed_at`，**保留 `claim_token`** 供重复 release 幂等重放，fencing 由清空 lease_until 保证）；**`runs.status` 不变**（attempt 级失败不回跳，A5 定稿；崩溃现场为 `running` 则重排后仍为 `running`，不回写 `queued`）。**带 `killed_by` 时同事务追加一条 `attempt_killed`（§5.3 第 14 类，幂等键 `<run_id>:attempt-killed:<attempt>` + `ON CONFLICT DO NOTHING`，seq 走 `allocSeq`，提交后推 session SSE）**；§9.6 U2 转换表的 `running→queued` 维持**非法**，release 不再绕过它；重领靠 `tryClaim` 的 `runs.status IN ('queued','running')` + 租约过期/`pending`（与 run 状态无关于消息安全，消息安全靠「同事务写 transcript + 插 `run_queue`」）。同 run re-claim 后 `attempt > 1` 续跑（model.md §2.8 A1/A5） | `requeued` |
| `attempts >= max_attempts` | queue → `done`；runs → `failed`（`max_attempts_exceeded`） | `failed_max_attempts` |

**组合语义**：

- **`attempts < 3` 且 cancelled**：cancelled 分支优先（用户 stop 优先于 re-queue）——stop 语义不可被 release 反转。
- **lease_lost**：release 的前提是「agentd 仍持有有效租约」；若 run 已被 re-claim（旧 `claim_token` 失效），release 一律 `409 lease_lost`（防旧 agentd 释放他人已领的 run）。
- **重复 release**：同 `claim_token` 下、run 尚未被重领时，第二次 release 返回首次结果（幂等，无二次状态迁移）；若首次 release 后 run 已被重领，则旧 `claim_token` → `409 lease_lost`。
- **kill 报告与事件（#288）**：`attempt_killed` 与队列改写**同一事务**（挪到 `COMMIT` 之后就是缺陷：提交成功但补写事件失败 ⇒ 用户永远看不到那次重排）；`COMMIT` 失败 ⇒ 事件与 seq 一起回滚，不留「说被杀但没重排」的孤儿事件。同一 attempt 的 at-least-once 重复上报 ⇒ 仍恰一条，且第二次不推 SSE。
- **终态 additive（#288）**：`attempts >= max_attempts` 分支合成 `run_end` 的 `error.code` **仍是 `max_attempts_exceeded`**（既有契约不得改，§6.4）；带 kill 信息时 additive 挂 `last_reason` / `last_silent_ms`（无 kill ⇒ 两个键都不出现）。
- **reaper 的对称路径（issue #292）**：本端点的前提是「agentd 还活着并主动上报」。**上报者自己死了**（agentd 被杀 / 容器 `docker kill` / OOM / 网络断）⇒ 根本不会有 U12 调用，收敛改由 run 租约 reaper（`reapExpiredRuns`，每 15s 扫 `status='claimed' AND lease_until < now()`）完成，矩阵与上表一致。它同样在**`attempts < max_attempts`（回 pending）分支的同一事务内**合成一条 `attempt_killed`（§5.3 第 14 类：同一个幂等键 `<run_id>:attempt-killed:<attempt>`、`seq` 走 `allocSeq`、`ON CONFLICT (run_id, client_event_id) DO NOTHING RETURNING id`、**没真插入行不推 SSE**、`COMMIT` 之后才推）；固定 `killed_by:'crash'` / `reason:'lease_expired'`、**不带 `silent_ms`**。`attempts >= max_attempts` 分支同样 additive 挂 `last_reason:'lease_expired'`（`error.code` 仍是 `max_attempts_exceeded`，**不带 `last_silent_ms`**）；`cancelling` 分支仍只合成 `run_end(aborted)`、不写 `attempt_killed`。**不新增错误码、不改 `outcome` 取值**（reaper 不是 HTTP 端点，它的结果只在内部循环里）；已知边界：租约未过期而 worker 已死的窗口内（≤ 90s）仍然零事件——reaper 只能看见「没人续租」这个事实。
- **新 `reason` 值 `watchdog_silent`（#288）**：F6 执行期静默看门狗判死时用它在 `reapWorker` 的 `onWorkerExit` 里报 `reason`（缺陷 A 之前误报 `worker_crashed`）。`reason` 是自由字符串（无枚举白名单），旧 portal 遇到未知值照旧照常 requeue，**不需要协同发版**。

错误：`400 validation_failed`（`reason` 缺失/超长）；`401 token_invalid / token_revoked`；`403 run_ownership_mismatch`；`404 run_not_found`；`409 lease_lost`；`409 run_terminal`（run 已终态，release 无意义）；`429 rate_limited`；5xx 无限退避重试（§9.13）。

### 9.12 `GET /api/internal/stream`（SSE 下行通道）

常连；断线指数退避重连（1s→2s→5s→10s→30s 封顶）。事件类型表（runner §4.3）：

| `event:` | 字段 | 语义 | agentd 动作 |
|---|---|---|---|
| `run_assigned` | `{run_id, queue_id}` | **唤醒 hint**：有新任务可领；**不携带权威载荷**（载荷以 claim 响应为准） | 若当前 claim 处于 hold 间隙则立即发起 claim |
| `approval_decision` | `{approval_id, run_id, decision, note, decided_at}` | 审批结果**快通道** | resolve 对应 worker 的 await（§9.10） |
| `stop_request` | `{run_id, reason}` | portal 已写 `cancel_requested_at`（§4.5），要求终止 | IPC `abort` → worker；若无此 run（已结束）忽略 |
| `steer_request` | `{run_id}` | **用户要求转向**（issue #370，§4.3a）：portal 已把那句话写进 `queued_inputs` 并给该 run 打了 `cancel_requested_at`（**`status` 仍是 `running`**） | IPC `steer_arm` → worker **装标记**（**不是 abort！**）。worker 在 erix-agent 的 `onRound`（本轮 transcript 已落库、下一次 provider 调用之前）里自己 `abort()` ⇒ 正在执行的工具调用**会跑完**。找不到该 run（已结束/不在本容器）就忽略：队列不因此丢失，终态出队会把它投成新 run |
| `revoke` | `{reason}` | token 吊销 / 容器停用 | 停领新任务；在跑 run 继续到终态后退出 |
| `ping` | `{ts}` | 15s 保活 | 更新「下行健康」标记；连续丢失触发重连 |

### 9.12a `POST /api/internal/subagent-sessions`（U13：为 `delegate` 的子 run 建独立会话）

issue #1288，设计见 `docs/design/subagent-sessions.md`。由 **worker 经 agentd** 调用：worker 手里只有 `run_id`/`session_id`，而容器 token 与父的 `X-Claim-Token` 都在 agentd（runner-integration.md §9）。

```
POST /api/internal/subagent-sessions
X-Claim-Token: <父 run 的 claim_token>
{ "parent_session_id": "<uuid>", "parent_run_id": "<uuid>", "child_run_id": "sub-<uuid>" }
  → 200 { "session_id": "<uuid>", "run_id": "<uuid>", "claim_token": "<子自己的>", "lease_until": "<iso>", "replayed": false }
```

**同事务写三行**：一行 `chat_sessions`（`kind='subagent'`；`user_id`/`project_id`/`cwd` 继承父会话；`parent_session_id`、`parent_run_id`）、一行 `runs`（`status='running'`、`trigger_kind='subagent'`）、一行**已经 claimed** 的 `run_queue`（`attempts=1, max_attempts=1`）。拆成三次写会留下谁都收敛不了的形状：有会话没有 run 就写不进东西，有 run 没有租约就过不了它自己的 fencing。

`max_attempts=1` 不是笔误。子的认领**由本端点发出**，本站没有任何路径会把它当普通 run 再跑一遍——它的输入在引擎名册里，不在本站的消息里。回队列等于把一个没有用户输入的 run 塞给容器。令 `attempts = max_attempts`，租约过期就走 reaper 的耗尽分支，收敛成 `failed` + `error.code='max_attempts_exceeded'`：一个说真话的终态，而不是僵尸 run。

**幂等键 = `child_run_id`**，保证来自身份模型而不是「先查再插」的竞态：子会话的主键就是去掉 `sub-` 前缀的那个 uuid，所以重入必然撞主键（`ON CONFLICT (id) DO NOTHING`），端点回读既有那一套——关键是**同一个 `claim_token`**。重放另发一个 token，等于把还在跑的那个写者的租约从它脚下抽走：它下一次 `PUT /api/internal/transcript/rounds/:round` 会答 `409 lease_lost`，而那个子 run 明明活着。`replayed: true` 标出第二次及其后的调用。

**鉴权三道门，全部复用既有 internal 面**：容器 token（§9.1）、`fetchRun` 归属校验（`404 run_not_found` / `403 run_ownership_mismatch`）、以及**把父租约当派生资格**——缺 `X-Claim-Token` ⇒ `400 validation_failed`（`details.field='claim_token'`），token 不符或租约过期 ⇒ `409 lease_lost`。第三道就是 fence，且终态那一格不需要额外判据：run 终态会释放 claim_token，所以已跑完的父天然过不了这道门。

**其余错误**：入参非法 ⇒ `400 validation_failed`（`child_run_id` 必须是 `sub-<uuid>`；形状错若不拦就会以 `22P02` 落到 Postgres，症状是一条 500），以及 `409 subagent_session_conflict`——只有手工改过数据才能产出的形状（会话行在、run 行没）。这里拒绝凭空补建第二个 run，因为 `runs_one_active_per_session` 每会话只允许一个活跃 run。

**取消的 fence 是三道，而 token 的撤销要保证得准（#1300 复审）**：谓词 + 提交前复核 + 提交后补偿，
三层都不加行锁（#1291 的锁序结论）。补偿把子队列行的 `claim_token` 清掉 ⇒ 之前任何响应里发出去的那个
token **不再能通过之后的任何一次 token 校验**——但保证只能给到这一步（评审 cp-2612261741）：其它 internal
写端点（**到达 token 校验的**那些）回 `409 lease_lost`，而 **`heartbeat` 不是 409**（HTTP 200 + `runs[].lease='lease_lost'`）；注意有些写端点**先**查 `runs.status`：`putRound` 的 `fetchRun` 先判 `isTerminal` ⇒ 终态子先拿 `409 run_terminal`，根本走不到 token 校验（评审 cp-2612261749）；
**在飞的那一笔关不住**——`putRound` 这类路径是三条语句（`fetchRun` → `assertClaimToken` → 单独的
`INSERT INTO transcript_rounds`），「检查已过、补偿随后提交、INSERT 才执行」仍可能落库，这是既有写路径
「检查与写不在同一原子语句」的通性。**补偿事务已知未提交或已回滚时（取连接失败、语句报错并 ROLLBACK）什么都还没撤销**（⚠ 提交结果不明——`COMMIT` 已发出但随后连接/响应出错，同样走 catch 回 `compensated:false`——**不得断言未撤销**，撤销可能已提交，只能靠后续读 / reaper 确认，评审 cp-2612261753）：`claim_token` 与租约原地不动，兜底只有
reaper（`max_attempts=1` + 90s 租约到期后收敛 `failed`），所以「补偿失败」不得写成即时撤销；⚠ 但 `compensated:false` **不**必然等于没撤销——补偿里 `UPDATE runs … RETURNING` 0 行（子已被别人收掉）时仍会继续清 `run_queue` 并提交（评审 cp-2612261749）。重放分支在
父仍 `running` 时回 `200 + 队列行上现存的 token`（其回读 SQL **不筛** `q.lease_until > now()` ⇒ 该值可能
已过租约期，一用就 `lease_lost`），读到不可派生则 409 且**不补偿**（既有子的停止归 #1302 / T6）。

**调用之后，子在每一条读路径上就是一个普通会话**：`GET /api/sessions/:id`（消息 + 事件）、transcript 系列端点（worker 用 `makeStore(session_id, { runId, claim_token })` 写），而 `GET /api/sessions/:id/delegates[/:childRunId]` 对旧子照旧可用（它们的 `sessionId` 是 `null`）。

**issue #1369**：runner 宿主的 `execute` 现在对派发 IPC 上了一道**同步受理屏障**（见 `docs/design/subagent-sessions.md` §13.1 / `runner-integration` §18.9），于是 agentd 回的那个 `child_capacity_full` tool error 会以真实的 `{ok:false, reason:'child_capacity_full', …}` 传到模型，不再被假 `ok:true` 掩盖；屏障另引入**宿主侧**的 `dispatch_unconfirmed`（派发结果不确定——屏障超时 / `ipc_timeout` / `aborted` / `ipc_closed`），同样不会变成 portal 的 HTTP 状态码。

### 9.12b `PUT /api/internal/git-light`（U14：存一颗收工灯的**事实**快照）

issue #1274——**只做存储与入口**（读侧 #1276、采集 #1275、前端 #1277）。背景（决策 D9 → 方案 B）：旧实现在 portal **宿主**以 **uid 0** spawn `git status`，而 git 会执行**用户自己仓库** `.git/config` 里的 `core.fsmonitor` ⇒ 用户可控代码在宿主以 root 执行。#1272 把那条路径整条摘掉（留了一个临时的 ⚪ `snapshot_unavailable` 占位）；读侧现已接上这张表（#1276），于是 `GET /api/git-light` 不再恒返 `snapshot_unavailable`——它从库里存的事实做投影（无行⇒⚪ `no_snapshot`、过旧或时间戳无效⇒`stale`、容器不在⇒`container_unavailable`）。方案 B 把「量仓库」搬进容器：FDE 容器内低权限扫描 → agentd 经 L3 上报 → 本端点把事实落进 `git_light_snapshots`（迁移 `0071`）→ 读侧从库里的事实推导颜色。**本端点不 spawn 任何子进程、不碰文件系统。**

```
PUT /api/internal/git-light
Authorization: Bearer <容器 token>               # 没有 X-Claim-Token：快照不是 run 资源
{
  "cwd": "~/projects/demo",
  "base_version": 0,
  "facts": {
    "partial": false, "git_available": true, "outer_repo_covered": false, "truncated_repos": 0,
    "repos": [{ "rel": "", "branch": "main", "no_commits": false, "has_content": true,
                "nested_count": 0, "tracked_count": 0, "untracked_count": 0,
                "status_truncated": false, "check_state": "ok", "push_state": "synced" }]
  }
}
  → 200 { "version": 1, "received_at": "<iso，服务端时钟>" }
```

**身份只能来自 token，不能来自 body。** `fde_id` 就是容器属主的 `users.id`（§9.1——与 `port_allocations.fde_id` 同一约定）；body 里出现 `fde_id`/`user_id`/`container_id`/`received_at`/`checked_at` 任一格 ⇒ `400 validation_failed`，且 `details.field` 点名是哪一格（显式传 `null` 也算「客户端想说的话」）。两半都拒而不听，理由不是洁癖：身份让报 = 一个容器能把自己的快照写进别人家的灯；时间让报 = 读侧「这盏灯多久没更新」的判据永久成立（时钟整体偏一天的扫描端永远不会显得过期）。`received_at` 由 `statement_timestamp()` 写，参数表里没有第五个位置留给客户端。

**`cwd`** 必须是 `~/projects/<name>`——与 `chat_sessions.cwd` **同一把尺**（`portal/src/sessions.js#validateSessionCwd`），错误点名 `details.field='cwd'`（不是 `project_id`：让人拿着 `project_id` 去改 body 里的 `cwd` 是白跑一趟）。宿主绝对路径**故意不收**：#890 的三层不一致（库、界面、runner 各存一份 cwd）正是那个形状。

**`facts` 按封闭白名单校验**，三层都校（body / `facts` / 每个 `repos[]` 条目），未知键**拒绝**而不是丢弃：丢弃 + warn 的路线上，把 `tracked_count` 误拼成 `tracked` 会永远拿 200，而读侧永远看到 `undefined`——全世界唯一的症状是「颜色不对」，那条 warn 待在没人读的日志里；拒绝的代价是一份上报（下一轮只是一个节拍之后，而这行本来就是易失状态）。白名单：`partial` / `git_available` / `outer_repo_covered` 布尔，`truncated_repos` 非负整数，`repos` 最多 **20** 条——与旧 `GIT_LIGHT_MAX_REPOS` 同值；超出必须由**扫描端**截断并计入 `truncated_repos`，因为在这里静默截断抹掉的正是「让灯该黄」的那条事实。每个条目必须**逐键给全**：`rel`（相对 `cwd`；`""` = 外层仓库本身；不得以 `/` 开头、不得含 `..` 段、不得含控制字符）、`branch` 字符串或 `null`、`no_commits` / `has_content` / `status_truncated` 布尔、`nested_count` / `tracked_count` / `untracked_count` 非负整数、`check_state ∈ ok|busy|unreadable|unchecked_partial|git_unavailable`、`push_state ∈ synced|unpushed_or_diverged|unknown`——**`unknown` 在枚举里**：读不到 upstream 时，灯既不能承诺「已同步」也不能指控「有未推送」。两个键在「是否必须出现」这一层是**可选的**（它们晚于初代采集端，存量容器不能因没报就被整份拒收）：`head_sha`（缺 ⇒ 按 `null` 入库；在场必须 40 位小写十六进制或 `null`）与 **`has_remote`**（#fix-270102-32 B3：`.git/config` 是否声明了 `[remote]` 段；缺 ⇒ `null` =「没报」，在场必须是布尔——`null` 与 `false` 是刻意分开的两个事实，书架扫描的 kind 判据只信 `true`）。载荷里**没有颜色**（颜色 = 事实 + 用户旋钮的推导，存进库就是第二份真相），也没有文件名列表 / diff / remote URL / stderr 的位置。请求体上限是标准的 64 KiB（§1.1），20 条装得下且富余；超过 ⇒ `413 payload_too_large`。

**CAS 是一条语句**，原子性就全在这儿（读-判-写会开出的正是这条通道需要的窗口：两个扫描端、或一次乱序到达的重试）：

```sql
INSERT INTO git_light_snapshots (fde_id, cwd, version, facts, received_at)
     SELECT $1::uuid, $2, $3::bigint, $4::jsonb, statement_timestamp()
       WHERE $3::bigint = 1 OR EXISTS (SELECT 1 FROM git_light_snapshots g WHERE g.fde_id = $1::uuid AND g.cwd = $2)
ON CONFLICT (fde_id, cwd) DO UPDATE
       SET version = git_light_snapshots.version + 1, facts = EXCLUDED.facts, received_at = EXCLUDED.received_at
     WHERE git_light_snapshots.version = EXCLUDED.version - 1
RETURNING version, received_at
```

`$3 = base_version + 1`，所以有行时那条 `WHERE` **就是** CAS。无行时 `DO UPDATE` 的谓词根本不参与，于是「无行时 `base_version` 必须为 `null`/`0`」这一条改由 `WHERE $3 = 1 OR EXISTS (…)` 守卫承担——刻意写成子查询守卫而不是先读一次：先读的那条语句看不见「读之后才提交的第一行」，会把一次合法的首报错杀成 `409`。`base_version` 可省略或为 `null`（= `0`，「我以为还没有快照」）；其它值必须是非负整数。

**响应**：`200 {version, received_at}`（新版本号 + 服务端收到的时刻）。CAS 不成立 ⇒ `409 version_conflict`，带 `details.current_version`（另给 `details.base_version`），让采集侧下一轮直接以真相为 base——「库里没有行却报了非 0 的 `base_version`」也走这一条，报 `current_version: 0`。按评审口径**没有 `report_id`、没有重试队列**：这个计数器是为**时序**存在的，不是为幂等；一份被丢掉快照的正确归宿就是被下一份取代。

**其它错误**：非 PUT 方法 ⇒ `405`；`401 token_invalid` / `401 token_revoked` 来自共用的容器 token 那道门（§9.1）——本端点不另建门，也**不要求 `X-Claim-Token`**（快照属于「这个 FDE 的这个目录」而不是某个 run；拿租约当闸门，等于让人都在跑的时候没人在报灯）。

### 9.12c `POST /api/internal/subagent-control`（U15：delegate 控制面读 DB，issue #1304 M3 T11a）

上游 `erix-agent@0.40.1` 的 `createDelegateTool` 没有可注入的**名册读口**（`rosterDir` 文件读死在库里）。
本站的裁决：**引擎照旧写** roster / 租约文件做自身簿记，但 delegate 的**读侧真相改成 DB**——宿主在
`runner/lib/delegation.js` 的 `execute` 包装里拦截非 `run` 的 action，走 `subagent_control_request` IPC → agentd → 本端点
（完整链路见 `docs/design/subagent-sessions.md` §16 / `.zh.md` §16）。删名册文件后五个动作仍回答正确。

- **鉴权**：容器 token 已在 internal 通道入口统一验过；`X-Claim-Token` 是**父 run 的派生资格**（同 U13：
  不符或租约过期 ⇒ `409 lease_lost`；父 run 不属本容器 ⇒ `403`；被别的容器领走 ⇒ `409 parent_container_mismatch`）。
- **请求体**（只认白名单字段；多余字段忽略）：

  ```json
  { "parent_run_id": "<uuid>", "action": "list | status | result | tail | cancel",
    "child_run_id": "sub-<uuid>", "limit": 8 }
  ```

  `parent_run_id` 非 uuid ⇒ `400 validation_failed`。子按**父会话**作用域取（`chat_sessions.parent_session_id`），
  不是按父 run——于是跨 run（父派完子就退、结果由同会话后续 run 取）也能看到本会话的所有子。
  `child_run_id` 只给本会话名下的子；不属于本父会话 ⇒ `{ok:false,reason:'not_found'}`（不泄露存在性）。
- **返回体**逐字对齐上游 delegate 工具各动作形状（`200` 下 `sendJson(res, 200, result)`）：
  - `list`：`{ok:true, records:[RosterRecord…], corrupt:[], interrupted:[], foreignOwned:[], unverified:[]}`（按 createdAt 升序；空 = `[]`；
    DB 版没有文件读侧才有的四个桶 ⇒ 恒空）。`RosterRecord` 的 `state` 封闭 5 值：`queued/running/completed/aborted/failed`（不发明新的）。
  - `status`：`{ok:true, record}` 或 `{ok:false, reason:'not_found', runId}`。
  - `result`：活跃 ⇒ `{ok:false, reason:'still_running', runId, state}`；终态 ⇒ `{ok:true, runId, state, endedAt, termination}`（`termination` 是 reason 字符串，与上游名册同形；无值不写键），另按有值才带 `text`/`truncated`/`error`（`text` 截 4000、`error` 截 1000；读 `text` 的 DB 失败冒成 `control_failed`，绝不降级成空成功）；不存在 ⇒ `{ok:false, reason:'not_found', runId}`。
  - `tail`：`{ok:true, runId, state, updatedAt, rows:[{seq, round?, kind, role?, tool?, argsDigest?, text}], truncated, readAt}` —— 行形状与上游 `tail.js` 逐字一致（`kind` = 块自身类型 `text`/`tool_use`/`tool_result`/…，一块一行；`tool_use` 行带 `tool` + 取自 `block.input` 的 `argsDigest` + `text = argsDigest`；`tool_result` 行带摊平的 `content` 文本；limit 缺省 8 / 上限 20，非数字或 `< 1` 回落 8；每行 text 按 `bound` 截 300 且超长末位补 `…`；子账本先按引擎同口径折叠再切尾；账本读取有最新 2000 行窗口上限，命中窗口也置 `truncated`；无账本 ⇒ `{ok:false, reason:'no_transcript', runId, state, updatedAt}`）。
  - `cancel`：仅当子属本父会话且 `runs.status IN (queued, running, cancelling)` ⇒ `{ok:true, runId, aborted:true}`；已是终态/不存在 ⇒ `{ok:false, reason:'not_running'|'not_found', runId}`。**不直接写 finished**：置 `cancelling` + `cancel_requested_at`，停止由 agentd 心跳收敛。
- **cancel 时延 / 旧路径**：`cancel` 只置 `cancelling` + `cancel_requested_at`，停止在下一次 agentd 心跳生效（缺省约 15s），立刻 `result` 仍答 `still_running`；T9 的 `submitCancelRequest` / `subagentCancelRequest` IPC 路径在 delegate 工具上已不可达。
- **#1288 之前的子**：没有 `chat_sessions` 行（`kind='subagent'`）⇒ DB 控制面答 `not_found`/空（已知的混合版本缺口）。
- 业务级 `not_found`/`not_running`/`still_running`/`invalid_input`/`unknown_action` 都是「答案」而非错误 ⇒ **200** + `{ok:false, …}`（工具不抛异常）。

### 9.13 错误码与重试策略（internal 通道）

错误信封沿用 §1.1；下表为本通道特有 code（runner §4.5）：

| HTTP | code | 含义 | agentd 处理 |
|---|---|---|---|
| 400 | `validation_failed` | 载荷不合法（与 §1.2 公开端点**统一 400**，非 422） | **不重试**，记错误日志（视为 bug） |
| 401 | `token_invalid` / `token_revoked` | token 错 / 吊销 | 停领新任务；`token_revoked` 时按 `revoke` 流程退出 |
| 403 | `run_ownership_mismatch` | run 不属本容器 | 记日志告警（视为 bug/攻击），**不重试** |
| 404 | `run_not_found` | run 不存在（已清理） | 停止相关上报，收敛本地状态 |
| 409 | `run_terminal` | 向终态 run 写事件 / state / 审批（**checkpoint 已退役，#640**）；或不同载荷重复终态 | 幂等命中：**视为成功**（`stored` 语义），不再重试；不同载荷重复终态**不重试**（首次结果为准） |
| 409 | `lease_lost` | `X-Claim-Token` 失效（run 已被 re-claim）；心跳 U4 则以 run 级 `lease: lease_lost` 表达（非 HTTP 错误，§9.5） | 本地 abort 该 run 的 worker（若还在跑），丢弃缓冲与 spool |
| ~~409~~ | ~~`checkpoint_stale`~~ | **已退役（#640）**：checkpoint 的 `revision` CAS 随 run snapshot 一起删除，现役代码不再返回它 | 仅历史客户端可能见到，视为「本快照已过期」，**不重试**（以最新为准） |
| 409 | `invalid_transition` | 非法状态转换（§9.6 转换表之外） | 视为 bug，**不重试** |
| 409 | `round_conflict` | transcript 同 round 不同 body / 不同 dedupKey（§9.7 U5） | 视为 bug，**不重试** |
| 429 | `rate_limited` | portal 自我保护 | 遵循 `Retry-After` 退避 |
| 5xx（含 503）/ 网络错误 | — | portal/DB 抖动 | **无限指数退避重试**（1s→2s→5s→10s→30s 封顶，抖动 ±20%）；事件缓冲走背压与 spool（runner §7.4） |

> ✅ 已统一：internal 通道的 `validation_failed` **与公开端点一致为 `400`**（原 422 已作废）；runner §4.5 也已同步为 400。

## 10. Admin Git credential endpoints

All three routes require the existing `requireAdmin` authorization (`401` without a session, `403` for a non-admin). `fdeName` uses the project FDE-name grammar; `host` must be a DNS hostname with an optional port. Invalid fields return `400 validation_failed`.

### `PUT /api/admin/fdes/:fdeName/git-credential`

Request:

```json
{ "host": "github.com", "username": "x-access-token", "token": "<secret>" }
```

`host`, `username`, and non-empty `token` are required. The token is URL-encoded and written through to the **platform-owned** credential file `<userSpaceRoot>/<fdeName>/platform/git/credentials` (bind-mounted read-only into the container at `/run/erix/git/credentials`, issue #399); it is not stored in the database or passed in container environment variables. The file is atomically replaced with mode `0644` owned by the portal process (the read-only bind, not the mode, is what prevents container-side writes; the image's `/etc/gitconfig` lists a fill-only helper for this file before the FDE's own `store`). The legacy `<fdeName>/home/.git-credentials` is left untouched for FDE-managed hosts (e.g. self-configured `github.com`). The audit entry records the FDE and host only.

Response `200` (the token is never returned):

```json
{ "host": "github.com", "username": "x-access-token", "configured": true }
```

If this host is the FDE's assigned `per_fde_pat` Git host, a successful write records the remote login and changes `users.status` from `awaiting_credential` to `active`. Deleting that credential moves the account back to `awaiting_credential`.

### `GET /api/admin/fdes/:fdeName/git-credential`

Response `200`:

```json
{ "hosts": [{ "host": "github.com", "username": "x-access-token", "token": "****last4" }] }
```

### `DELETE /api/admin/fdes/:fdeName/git-credential?host=<host>`

Removes all stored credential lines for the exact host from the platform credential file (and the legacy home file if the host still has a line there), leaving other hosts intact; the platform file remains present even when empty. Response `200` is `{ "host": "github.com", "deleted": true }`. Audit details contain the host and deletion result, never token text.

When the deletion would take the **last active administrator** out of the active-admin set (a credential line is actually removed and the account behind it is `role='admin' AND status='active'` with no other active admin), the endpoint returns `409 last_admin` with `details={userId, host}` (`code='last_admin'`, issue #1001). The rejection is decided **before** the file write and the audit insert, so a rejected request leaves the credential file **and** the audit log untouched (`users.status` is unchanged either way — the authoritative check runs inside the same transaction as the guarded `UPDATE`).

## 11. Admin Git host registry (issue #118)

All routes require the existing `requireAdmin` authorization. `git_hosts.mode` is derived by the server; clients must not set it. `admin_key` is accepted only on create or when replacing the key, and responses contain only a masked value plus `admin_key_configured`. The key is never included in audit details. `provider='azure'` remains reserved in the database constraint but is rejected when creating a host. GitHub is supported in `per_fde_pat` mode: the platform cannot mint credentials for it, so each FDE supplies its own PAT, and configuring an `admin_key` on a GitHub host returns `400 admin_key_unsupported`. Enterprise-internal deployments can still use Gitea or GitLab with platform-minted credentials.

### `GET /api/admin/git-hosts`

页码式（§1.3，issue #1213）：接受 `?page=&page_size=`（缺省 10 / 上限 100 / 非法值回落），返回
`{ "items": [host, ...], "pagination": { "page", "page_size", "total", "total_pages" } }`，每项含 `id`、`name`、
`provider`、`base_url`、掩码后的 `admin_key`、`admin_key_configured`、推导的 `mode`（`minted` 或 `per_fde_pat`）与 `enabled`。
按 `name ASC, id ASC` 稳定排序；`total` 为 `COUNT(*) FROM git_hosts`；越界 `page` 在 `COUNT(*)` 后短路为空 `items` + 真实 `pagination`。

### `GET /api/admin/git-hosts/options`

下拉用的**最小字段全量**读面（issue #1213，同 `GET /api/admin/fdes` 口径）：恒回全部 host（不随列表分页缩水），
形状 `{ "items": [{ "id", "name", "provider", "base_url", "mode", "enabled" }, ...] }`；不带 `admin_key`。

### `POST /api/admin/git-hosts`

Request fields: `name`, `provider` (`gitea` / `github` / `gitlab`), `base_url`, optional `admin_key`, and optional `enabled`. A GitHub host always uses `per_fde_pat`; supplying `admin_key` for it returns `400 admin_key_unsupported` with `details.field='admin_key'`. `provider='azure'` returns `400 provider_unsupported` with `details.field='provider'`. A Gitea/GitLab admin key selects `minted`; no key selects `per_fde_pat`. Returns `201 { "host": ... }`.

### `PATCH /api/admin/git-hosts/:id`

Updates supplied host fields and returns `{ "host": ... }`. Omitting `admin_key` preserves it; `clear_admin_key: true` removes it and recomputes `mode`. `mode` is read-only. Switching a host to GitHub is allowed and forces `per_fde_pat`; supplying `admin_key` on a GitHub host (including switching a host that still carries one) returns `400 admin_key_unsupported`, so clear the key first. Changing provider or base URL is rejected with `409 host_in_use` while an FDE is bound.

### `DELETE /api/admin/git-hosts/:id`

Returns `204` when deleted; returns `409 host_in_use` while `fde_git_accounts` references the host.

### `POST /api/admin/fdes/:fdeName/provision`

The JSON body may contain `git_host_id`. The selected provider is recorded in `containers.git_provider`. `minted` hosts provision an account and scoped token; token plaintext is written to the FDE `.git-credentials` file and never stored in the database. `per_fde_pat` hosts finish with `users.status='awaiting_credential'` until the administrator writes the FDE's PAT through the Git credential endpoint. The response includes `status` and `git_provider`.

When the status alignment would take the **last active administrator** out of the active-admin set, the endpoint returns `409 last_admin` (`details.userId`, issue #1001) — the provision catch maps that code explicitly, so it is **not** swept into `500 provision_failed`. Side-effect state after such a rejection: `users.status` is unchanged (the guarded `UPDATE` is rolled back), while earlier steps of `onboardFde` (the IPAM network row, allocated in its own transaction, and the `containers` row) may already be committed — that shape is shared by **any** `onboardFde` failure and is not specific to `last_admin`; the reconcile loop converges on retry. Every other `onboardFde` failure is swept into `500 provision_failed`, and since issue #1086 that fallback **passes the error's `en` leg through** (same shape as the `last_admin` branch): errors that already carry an English counterpart — `GitMintError`, ipam / portalloc / provisioner errors — now reach an `locale=en` administrator in English instead of Chinese, while errors without `en` behave exactly as before.

## 12. Admin user management (issues #128, #139)

All user-management routes require `requireAdmin`: no session returns `401 unauthorized`; a non-admin session returns `403 forbidden`. User IDs are UUIDs. User objects never contain `password_hash` or `totp_secret`.

### `GET /api/admin/fdes`

FDE 下拉用的**最小读面**（issue #1213 第一片）。`GET /api/admin/users` 是分页的（默认一页 10 条），
下拉若继续读它就会静静地少掉第 11 个以后的工位 —— 所以单开一个**恒全量**的端点：

```json
{ "items": [ { "fde_name": "alpha", "login": "alice" } ] }
```

只回 `fde_name` 非空的用户，字段只有 `fde_name` / `login`，按 `fde_name` 升序；需 admin 权限（同相邻 admin 端点的守卫）。

### `GET /api/admin/users`

Returns `{ "items": [...], "pagination": { "page", "page_size", "total", "total_pages" } }`（#1213：页码式分页，见 §1.3）。Each item contains `id`, `login`, `display_name`, `role`, `fde_name`, `git_host_id`, `auth_source`, `status`, `created_at`, `totp_enabled` (boolean), `last_login_at` (the newest `login_sessions.created_at`, or `null`), `last_activity_at` (the newest real user input, or `null`; see the note below), `locale`（#828 P1：账号级语言偏好，`'zh-CN'` | `'en'`）, and `offboarding` (`null` or `{ "state", "step", "error", "errorEn", "workspace_purge_after" }`; `errorEn` is an **additive optional** English leg — see the note below the onboarding retry endpoint). Offboarding `state` is `pending`, `running`, `done`, or `failed`; `step` identifies the current/failed workflow step and is `null` when complete. Revoked sessions remain part of login history.

分页参数（#1213，§1.3 页码式约定）：`q` 对 `login`/`display_name`/`fde_name` 做大小写无关子串匹配（空/纯空白 = 未给）；**`q` 超过 100 字符 ⇒ 400 `validation_failed`，`details.field='q'`**。`page` 从 1 开始，非法（非数字或 <1）回落 1；`page_size` 缺省 10、上限 100（非数字或 <1 回落 10，超上限夹到 100）。`total` 是与主查询同 WHERE 的 `COUNT(*)`；`total_pages = ceil(total / page_size)`（`total = 0` ⇒ 0）；越界页（`page > total_pages`）返回空 `items` + 真实分页元数据，而不是报错。排序为稳定全序 `created_at ASC, login ASC, id ASC`，`OFFSET = (page - 1) * page_size`。


**管理台用户表的渲染口径（issue #817，纯前端，不动本契约）**：这些字段在表里只占**一列**（列名「工位 / Seat」），
且**一态一行**：`—`（无 `onboarding` 无 `offboarding`）/ `就绪`（`onboarding.state=done` 且未下线，淡字——默认态不抢注意力）/
`已下线`（`offboarding.state=done`，黑字——异常才值得读）/ 其余沿用各状态词（`pending`/`running`/`failed`/`awaiting_credential`，失败点红并带失败步骤）。
**`workspace 保留中` 与 `workspace_purge_after` 不在可见文本里，只进 hover（`:title`）**：它们是清理排期细节，不是「工位现在什么状态」；
`failed` 时 `:title` 让位给 `error` 原文。同一行的形状区分也写进了代码：**状态列用形状不用颜色深浅**（`✓` 活跃 / `◌` 已停用 / `⊘` 待凭据——
绿色本身是合法取值，不能再靠加深补语义，而形状在色弱与灰阶下仍可分）。版式：表格外层包 `overflow-x-auto` 容器 + `table` 上 `min-width: 1150px`，
**全表单行且不用 `overflow-wrap: break-word`**（它的语义是「允许把词切开」，正是窄列拆断中文词那个事故的机制），窄屏整表横滚而页面不横溢。
**`last_activity_at`（issue #497，工单 `feat-261112-01`，迁移 `0031`）**：该用户**最近一次亲口说话**的时刻 = **按下发送那一刻**（`timestamptz`，DTO 里是 ISO 串）。它补的是一个**此前缺失**的维度：`last_login_at` 只回答「最近一次把门推开」，页面刷新、自动续期、以及一句话没说的天天登录都会写它，所以它答不出管理员真正想问的「**这个人还在用吗**」。

- **写入点只有两处**（刻意不加第三处）：`portal/src/sessions.js#postMessage`（本站唯一发送路，直发与队列投递都走它）与 `portal/src/queued-inputs.js#enqueueQueuedInput`（run 正在跑时按回车那一刻就是活动——那句话此刻已落进 `queued_inputs`，与「稍后被投递」无关；投递失败退回待投也不把它收回）。两处都在**既有事务内用同一个 `client`** 写 ⇒ 不会出现「消息回滚了而活动位前进了」。**无节流**：一次输入写一次。
- **不算活动**：agent 跑完一个 run（run 生命周期与终态）、页面刷新/重开、会话改名与归档、预览访问、程序化 `api_tokens` 调用，以及**登录本身**。⇒ 它与 `last_login_at` 是**两条独立时间线**，**允许比 `last_login_at` 旧**（登录了但一句话没说；dev 库现验 9 个用户里就有 2 个是这个形状）。读侧与界面都**不许**把这种「倒挂」当脏数据修正，也不许在登录路径「顺手」补写——那会把它退回成第二个 `last_login_at`。
- **可空 = 契约**：`null` = 从未活动（新开户，或从没说过话）。列**无默认值**（`DEFAULT now()` 会让每个新账号凭空得到一次活动，而那一刻它什么都还没说）、**无索引**（只作返回列，不参与过滤/排序，口径同 `last_login_at`）。DTO **恒带该键**：`null` 是「从未活动」，不是缺键。
- ⚠ **重新开户不清零**：同名 `disabled` 行被重新激活时本列**保留原值**，与本节 `file_upload_enabled` 的**显式清零相反**——权限清零是因为权限不继承任期，而这一列是**事实**，事实不需要被抹掉。
- 历史数据由迁移 `0031` 一次性回填：只动 `last_activity_at IS NULL` 的行，取 `messages` 里 `role='user' AND synthetic=false` 的 `MAX(created_at)`（`synthetic=false` 是口径的一部分——宿主注入的合成行不是人说的话），join `chat_sessions` 拿 `user_id`。回填后仍没有用户消息的账号**保持 `NULL`**，不拿 `last_login_at` / `created_at` 冒充。第二遍重放必为 0 行（dev 库现验 `UPDATE 0`）。
- **只在管理台这一侧**：本节 `GET /api/admin/users` 的 item，以及 `POST /api/admin/users`、`PATCH`、TOTP 重绑三条返回的 `<safe user>` 里恒有该键。`GET /api/me` 与两个登录端点的 user DTO（§2.6）**不带**它——别按「四条 user DTO 路径键集一致」去预期（那条纪律管的是 §2.6 那四条）。
- 消费面：管理台用户列表**第 8 格**（`AdminUsersView.vue`）——主行是最后活动，副行小字是 `登录于 …`（从未登录时副行整行不渲染，不拼成「登录于 从未登录」）；表头「最近登录」→「最后活动」，**列数不变**。空值渲染成「从未活动」，**绝不**渲染成「今天」或空串（没数据就没资格承诺）。

### `POST /api/admin/users`

⚠ **#255（工单 `feat-261013-03`）**：建用户（以及「同名 `disabled` 行重新激活」）**两条分支都置** `users.must_change_password = true`——两条都是往 `password_hash` 里塞一个**别人知道**的口令。`cli.js bootstrap-admin` **故意不置**（它打印的那枚口令就是本人第一次看到的那一枚），口径与理由见 §2.9.4。

Creates a local FDE user. Request fields: `login`, `password`, `email`, `fde_name`, and `git_host_id` are required; `display_name` is optional.

**`account_type`（PR #1401；`users.account_type`，迁移 `0081`）**：可选，`human`（缺省）| `service`；其它值 ⇒ `400 validation_failed` + `details.field='account_type'`（这一判在 `git_host_id` / `llm` 两道闸**之前**，写错类别时报的是那一格）。`service` 账号的容器形态**按 `fde_name` 分岔（#20721）**：本端点对所有 `service` 都**不强制** `git_host_id`（不给就完全不查 `git_hosts`；给了则照旧校验形状与「存在且启用」——畸形值 ⇒ `400` + `details.field='git_host_id'`，不会漏进 SQL 变 500）；**有 `fde_name`（reviewer）⇒ 照校 `llm` 并入开户队列**（响应 `"onboarding"` 为 pending 初始态，同 human；容器由既有 onboarding + provisioner 异步收敛，不传 git host 时开户不建 git 账号/token）；**无 `fde_name`（manager）⇒ 无容器形态：不入队（响应 `"onboarding": null`）也不校验 `llm`**。它的三个登录开关（`password_login_enabled` / `totp_login_enabled` / `mail_otp_enabled`）写死 `false` 且**恒为** `false` —— `PATCH /api/admin/users/:id` 拒任何一位被打开（`400` + `details.account_type='service'`），其余字段（改名、`status`、`role`…）照旧可改。`role` / `role_id` 也在本端点透传；`service` 账号不得指派 `is_admin` 角色，缺省角色是非管理员的 `reviewer`（不存在则自动建档，并落一行 `admin.role_created` 审计）。CLI 同形：`cli.js create-user --account-type human|service`。

**`email` 必填只对新增生效，存量不追（用户决策 2026-12-12）**：建号（含同名 `disabled` 行重新激活）**必须**带一个格式合法的 `email`
（`admin.createUser` 拒空串 / 拒格式错，`400 validation_failed` + `details.field = "email"`，§`POST /api/admin/users` 的必填清单同口径）。
**存量 `email IS NULL` 的账号不回填、不强制**——回填需要一个管理员手上未必有的值，强制则会把「升级后还能不能登录」绑到一次数据清洗上。
代价是这类账号用不了自助重设（§2.3c 已接受）。⚠ 反过来：`PATCH /api/admin/users/:id` **允许把 `email` 清空**
（既有语义，`null` / 空串 ⇒ 清空），清空后该账号即失去自助重设能力——这是管理员的显式操作，不是本决策要堵的口子。 `llm` is required and has the same model-slot shape as the per-FDE LLM endpoint:

```json
{
  "login": "alice",
  "password": "...",
  "email": "alice@example.test",
  "fde_name": "alice",
  "git_host_id": "...",
  "llm": {
    "provider_id": "mock-provider",
    "main_model_id": "model-info-id",
    "embedding_model_id": null,
    "vision_model_id": null
  }
}
```

`llm.provider_id` and `llm.main_model_id` must be non-empty. The selected provider and models must exist in the LiteLLM catalog; the main model must be an enabled chat-capable model (type `text` or `vision`) and support tool calling. Embedding and vision slots are optional and, when selected, must be enabled models of the matching type under that provider. Missing or invalid selections return `400 validation_failed` with `details.field`. If the optional LiteLLM profile's catalog cannot be read, creation fails closed with `503 llm_catalog_unavailable`; enable or repair LiteLLM before retrying.

The selected model configuration is persisted with the onboarding workflow. After provisioning and user-space materialization, Station creates a per-FDE virtual key restricted to those models. This LLM binding step is independent: key creation failures are recorded in `onboarding.llm_binding` and do not fail the user account or change its `done` / `awaiting_credential` onboarding state. An administrator can retry it with `POST /api/admin/users/:id/onboard/retry`; an existing binding is left untouched. The LLM tab can later change the model allowlist through its normal save path without rotating the key.

`totp_enabled` is an optional boolean defaulting to `false`. Only the boolean value `true` enables TOTP; other values are treated as `false`. ⚠ **`locale` 不在创建面**（与 `file_upload_enabled` 同口径，#828 P1）：开户入参**不接受** `locale`，传了也被忽略 ⇒ 新用户取列默认 `'zh-CN'`（迁移 `0058` 起该列 `NOT NULL DEFAULT 'zh-CN'`）；要预设语言走创建后的 `PATCH /api/admin/users/:id`。

With the default `false`, `totp_secret` is stored as `NULL`, the response contains `{ "user": <safe user>, "onboarding": ... }`, and the user signs in with password only (the existing behavior for accounts without TOTP enrollment). This is the intentional deviation from the force-TOTP design target recorded in issue #139. With `totp_enabled: true`, the response also includes `totp_secret` and `totp_uri`; the seed is shown only in this creation response and must be saved and bound with an authenticator app.

If the requested `fde_name` belongs to a disabled user, this route reactivates that same `users` row instead of inserting another one and returns `"reactivated": true`; a normal insert returns `"reactivated": false`. Login, email, display name, password hash, and TOTP are updated from the request, `disabled_at` is cleared, and a login already owned by another row returns `409 login_conflict` with `details.field = "login"`. Old `login_sessions`, `login_pending`, and `api_tokens` are removed transactionally. The existing `fde_onboarding` workflow is reset to pending with all steps queued again, and `fde_git_accounts.remote_login` / `token_ref` are cleared so provisioning can reissue Git credentials. The historical `fde_offboarding` row remains. Reactivation is rejected with `409 user_offboarding` while an offboarding task is pending or running.

**Login / email 占用唯一（#1011，迁移 0053）：大小写无关。** `POST` 建号与 `PATCH` 改号对 `login` / `email` 的占用检查走 SQL 侧 `lower(col) = lower($1)`，故 `login_conflict` / `email_conflict` 都是**大小写无关**的——库里已有 `eric` 时再建 `Eric` / `ERIC` 命中同一格，返回 `409 login_conflict`（`details.field = "login"`）；`email` 同理返回 `409 email_conflict`。库里**保留输入的原始大小写**（显示保真），归一化只在 SQL 侧做一份（写侧不预小写，否则与 PG 的 `lower()` 不一致会造出「登不进去」的账号）。「不同人共用同一 email」仍不允许（唯一性保留，只是变成大小写无关）。`email` 为 `NULL` 的账号**可有多行**（Postgres 唯一约束/唯一索引都不管 `NULL`，多个无邮箱账号不互斥）。唯一性载体见 `docs/data/model.md` §1.1（表达式唯一索引 `users_login_lower_ux` / `users_email_lower_ux`）。

Reactivation starts a new provisioning pass for the retained identity, including container recreation, LLM binding/key restoration, and Git credential delivery. For a reused Gitea account, the platform first proves ownership: a name collision only shows the login is taken, so the account is touched only when it is platform-owned — that is, either the local `fde_git_accounts.remote_login` ledger owns the login **or** provisioning carries a prior `token_ref` from the platform's own ledger (a reactivation clears `remote_login`/`token_ref` but hands the old `token_ref` back as `previousTokenRef`, and a re-mint after a lost credential line carries `lostTokenRef`) — and the account's `email` matches the platform mint marker `station-<hex>@users.invalid` and `is_admin` is not true. Any failing check raises `git_login_not_platform_owned` **with no write requests issued** and tells the operator to supply a PAT through `per_fde_pat` instead. This code is not itself an HTTP response code: the create route has already returned `201` plus the onboarding status, so the failure surfaces as a failed onboarding step rather than a synchronous `409`; when the same provisioning path is driven synchronously through `POST /api/admin/fdes/:name/provision`, `http.js` maps the error to `500 provision_failed`. When ownership holds, Station resets the password, sets `prohibit_login=false`, lists tokens with the new password, then deletes the token whose id matches the prior `token_ref` **and** sweeps any remaining `erix-station-*` token before minting a replacement (Gitea's delete endpoint addresses tokens by name, so each id is resolved through that listing). The prefix sweep runs **only after** the ownership gate has passed — it is required because Gitea 1.27.2 reactivates old tokens once login is unprohibited, and is safe because the gate just proved every `erix-station-*` token on the account is platform-minted. Tokens that are neither the `token_ref` nor `erix-station-*` (e.g. a human's own token) are retained.

### `PATCH /api/admin/users/:id`

Accepts one or more of `display_name` (trimmed; blank falls back to `login`), `email`（可改可清，`null`/空串 = 清空）, `mail_otp_enabled`（布尔，打开前需已有邮箱且邮件通道可用）、`password_login_enabled`（布尔，#1214：`users.password_login_enabled`，迁移 `0063`，默认 `true`；`false` = 该账号在用户面**免口令**登录，§2.2）, `file_upload_enabled`（布尔，#472 片 A）, `internet_access_enabled`（布尔，#1163 Milestone A：`users.internet_access_enabled`，迁移 `0060`，默认 `true`——非布尔 ⇒ `400 validation_failed` + `details.field='internet_access_enabled'`，且**只能**在这里改，见下面那段）, `locale`（#828 P1：只收 `'zh-CN'` / `'en'`；同一套写侧白名单归一（`db.js#normalizeUserLocale`），`null` / 空串 / 其余非法值 ⇒ `400 validation_failed` + `details.field='locale'`（`0058` 取消「跟随浏览器」后 `null` 已 400，审计里的 `null` 分支因此不可达）。改动了 `locale` 时审计另留一条 `admin.user_locale_updated`，值写人读名称）, `role` (`fde` or `admin`), `fde_name` (valid FDE DNS label or `null`), and `status` (`active` or `disabled`). `login` is immutable. Empty updates, unknown fields, invalid values, or an invalid UUID return `400 validation_failed`; duplicate `fde_name` returns `409 fde_name_conflict`; a missing user returns `404 not_found`. Disabling sets `disabled_at` and atomically revokes every unrevoked login session; re-enabling clears `disabled_at`. 新增一枚**控制位**（不是可更新列）：`confirm_last_admin`（#648，见下面那段）。

**工位名不可改（#648 A）**：本次 PATCH 若真要改 `fde_name`（`updates.fde_name` 与当前值不同），而该用户的工位已**实体化**（存在 `containers` 行或 `fde_networks` 行）⇒ `409 fde_name_immutable` + `details.field='fde_name'`，**一格都不落库**。理由：`fde_name` 是物理工位的身份——`containers.fde_name` 冗余列、`containers.container_name = fde-<name>`、`fde_networks.network_name = fde-<name>`、家目录 `userSpaceRoot/<fde_name>` 与 docker 容器/网络本体全钉在旧名上；诚实连带要改 docker + 文件系统（runner/deploy 范畴），本端点不跨 ⇒ **拒绝改名（需新建工位）**。判据与 UPDATE 同一条 SQL（`UPDATE ... WHERE ... NOT EXISTS containers / fde_networks`），并发下不会双双改过。**未实体化**时（无容器且无网络，例如尚未 provisioning）名字还没绑到任何物理资源 ⇒ 允许改，`fde_name_conflict` 查重路径原样不变（查重先于本护栏，改成别人的名字仍先报 `fde_name_conflict`）。

**最后一名 active admin（#648，issue #648）**：本次 PATCH 会把目标账号**移出**「`role='admin'` 且 `status='active'`」集合时（把 `role` 改成非 `admin`，**或**把 `status` 改成非 `active`——同一条判据，与被降级还是被停用无关），而改完之后库里不再存在任何 active admin ⇒ `409 last_admin` + `details.field`（指到本次真正在改的那一格：`role` 或 `status`），**一格都不落库**。判据的理由：管理台只有 admin 进得去，最后一名消失的下一刻没人能修这件事。三处细节：
- **按目标账号判，不按 actor**：actor 自己是不是 admin 与本判据无关（`DELETE` 面那条既有的 `409 self_delete` 只管「不能停用自己」，两者互不干涉）。
- **与 UPDATE 同一条 SQL**：「还有没有别人」是写在 `UPDATE ... WHERE` 里的谓词（数 `role='admin' AND status='active'` 且排除目标行自己），不是「先 SELECT 数一遍再 UPDATE」——先查后改在并发下会让两个各自降级一名 admin 的请求双双通过。
- **显式确认位 `confirm_last_admin`**（纯增量：旧客户端不传 ⇒ 行为一字不变）：`true` 放行，并在成功之后另落一行审计 `admin.user_last_admin_confirmed`（`details` = `{confirm_last_admin: true, remaining_active_admins: 0, role, status}`，存量数取**更新之后**的事实，因此「带了确认位但本来就没拦住」不会写假台账）。只认真布尔：`false` 等于没确认（该拦照拦），`'true'` / `1` / `null` ⇒ `400 validation_failed` + `details.field="confirm_last_admin"`。库里还有第二名 active admin 时**不多要**确认位，也不写那一行审计。`role` 的值域校验行为不变（`role: "root"` 仍是 `400 validation_failed` + `details.field="role"`）。
- **自降级/自停用不可用确认位豁免（#648 D）**：`actor` 就是目标本身时，把最后一名 active admin 改成非 admin 或非 active ⇒ 即便带 `confirm_last_admin: true` 也照样 `409 last_admin`（`details.field` 同口径），文案改为「不能把自己降级」。理由：降完再没人能把自己升回管理台，确认位救不了。错误码仍**复用 `last_admin`**（与「另一名 admin 处置最后一名」共用一条判据与同一码，不为 D 新增码），仅文案按 self / 非 self 分支；`confirm_last_admin: true` 的放行 + `admin.user_last_admin_confirmed` 审计只对**非 self**（另一名 actor，例如 DBA 直接改 status 的形状）有效。
- **也覆盖 git-credential / provisioner / offboarding 三条自动写路径（issue #1001）**：除上面两条管理台入口外，还有三条自动写路径同样会把用户移出 active admin 集合（其中 git-credential 那条**同时是管理端点的后端**，另两条是后台流程）；它们现已接入与上面**同一把**事务级 advisory 锁 + 同一条 `UPDATE ... WHERE` 护栏（绝不另起新锁键），**取锁次序也与管理台同序**（先取目标行 `... FOR UPDATE`、再取 `pg_advisory_xact_lock`——反着来会与 `updateUser`/`deleteUser` 互等成死锁环），触发时同样以 `code='last_admin'` / `httpStatus=409` 抛出（`details.userId`）、目标行**一格不落库**（status 保持 `active`）：`git-credential.js` 的 `updateAssignedAccount`（撤销/未配置凭据 active→awaiting_credential）、`provisioner.js` 的 `onboardFde`（对齐 git 状态 active→awaiting_credential）、`offboarding.js` 的 `disableUser`（下线流水置 disabled）。HTTP 侧的口径不一样：**git-credential 那条是管理端点 `DELETE /api/admin/fdes/:name/git-credential?host=…` 的后端**（`http.js:2086-2129`，`GitCredentialError.httpStatus` 直穿 ⇒ 就是 `409 last_admin`）；provisioner 那条由 `POST /api/admin/fdes/:name/provision` 的 catch **专支映射成 `409 last_admin`**（不会被扫成 `500 provision_failed`）；offboarding 那条是后台 step 机，没有 HTTP 响应，只把该步置 `failed` + `last_error`。
  被拒后的副作用状态要分开看，别笼统写成「什么都没变」：`users.status` 这一格**一定不变**（护栏 UPDATE 在同事务里回滚）；`DELETE …/git-credential` 把 last-admin 预判提到了文件删除与审计**之前**，所以被拒时凭据文件与审计日志也都不动；而 `POST …/provision` 被拒时，`onboardFde` 更早的步骤（IPAM 网络分配、`containers` 行）**可能已经提交**——那是**任何** `onboardFde` 失败都有的既有形状（不是 `last_admin` 特有），残留由对账循环收敛。

**`file_upload_enabled`（#472 片 A，issue #472）**：非布尔（`'true'` / `1` / `null`）⇒ `400 validation_failed` + `details.field: "file_upload_enabled"`。它**只能在这里打开**：`POST /api/admin/users`（开户）**不接受**该入参，开户一律 `false`（开户是批量/脚本路径，多一个可选参数就多一条「脚本写错把上传开给所有人」的路）。⚠ **重新开户 = 重新授权**：同名 disabled 行被重新开户时（§12 `POST /api/admin/users` 的 UPDATE 分支）本列被**显式清零**，不继承上一个任期的权限（否则「曾开过上传 → 停用 → 再开户」会静默保留写盘能力）。服务端下发的 user DTO 里该键恒为布尔；管理台对**缺键**（旧后端 / 读不到）显示「未知」并禁用保存，不折叠成「已关闭」。

**`internet_access_enabled`（#1163 Milestone A，issue #1163）**：按用户的「外网访问」开关 = `users.internet_access_enabled`（迁移 `0060`，`boolean NOT NULL DEFAULT true`）。`true` = 允许该用户访问外网（= **今天的现状**）；`false` = 只允许内网，**由平台宿主防火墙按该用户的 FDE 子网执行**：portal reconciler 生成 `rules.v4`，宿主 `deploy/firewall/` 的 systemd 单元应用（前提是宿主已装该单元，见 `deploy/firewall/README.md`）；翻成受限即立即断开既有出站连接。非布尔（`'true'` / `1` / `null`）⇒ `400 validation_failed` + `details.field: "internet_access_enabled"`。**只能在这里改**：`POST /api/admin/users`（开户）**不接受**该入参，新建一律吃默认值 `true`（与 `file_upload_enabled` 同一口径：开户是批量/脚本路径）。⚠ **重新开户 = 回到默认值**：同名 `disabled` 行被重新激活时（§12 `POST /api/admin/users` 的 UPDATE 分支）本列**显式置回 `true`**——权限不跨任期继承（与 `file_upload_enabled` 的显式清零同一理由，只因本列默认值是 `true` 而方向相反）。服务端发的 user DTO 里这一键恒为布尔；管理台按 `=== true` 渲染（两态：缺键读成「未勾」= 只允许内网，是宁紧勿松的保守读法——不像 `file_upload_enabled`，那里的缺键必须可见地停在「未知」，因为它的 403 闸门要区分「未知」与「已关闭」）。

**三个登录认证开关与 `auth_policy_epoch`（#1214）**：`password_login_enabled` / `mail_otp_enabled` / `totp_login_enabled` 就是 §2.2 的三个合取登录认证方式。写侧校验：非布尔 ⇒ `400 validation_failed` + `details.field`；**有效因素集为空**（三项全关，或剩下的都不可用）⇒ `400 validation_failed`；`mail_otp_enabled=true` 但没邮箱 ⇒ `400 validation_failed`；`must_change_password=true` 时把 `password_login_enabled` 关掉 ⇒ `400 validation_failed`（这种账号自己没有口令，关掉就彻底登不进）。**有效因素集合**变了（成员集合不同，或 `email_code` 在前后**任一侧**有效时邮箱身份变了）时，同事务 `users.auth_policy_epoch + 1`（#1219 片 3a-2：前后各用与登录侧**同一纯函数** `requiredFactors(...)` 算一次、按内容比；写回同值或只改 `display_name` 这类别的字段 ⇒ 集合不变 ⇒ 不 bump）——它**不** bump `auth_epoch`，也**不**吊销已签发的会话（已登录的人不受影响）；它做的是让进行中的 pending 在下一步被 `401 pending_expired` 拒掉（§2.3 / §2.3a）。用户 DTO 带 `password_login_enabled`。`POST /api/admin/users/:id/reset-password` 同事务置 `password_login_enabled = true` 并 `auth_policy_epoch + 1`。**TOTP 绑定 / 重置（`totp-enroll` / `totp-reset`，即任何改动 `totp_secret` 的操作）也同语句 `auth_policy_epoch + 1`**——那是**无条件保守 bump**（可能改变有效因素集合；那条 SQL 没去判本行开关，直接裸推版本）；不 bump 就会留下一条竞态：纯口令账号已算出 `required = ['password']` 进入直通路径，管理员这时完成绑定（会话被吊销但策略版本未变）⇒ `createSession` 的条件插入照样命中 ⇒ 签出一枚绕过新生效 TOTP 要求的会话。管理台用户编辑页的 tab 名是**「登录认证方式」**（原「二次验证」），三个勾选框，并写着「勾选的每一项都必须通过」。

### `DELETE /api/admin/users/:id`

This endpoint requests **disable/offboarding; it never deletes the platform account**. The `users` row is retained permanently with `status='disabled'`. For a user with FDE resources (including a workspace), the portal persists an offboarding task, immediately sets `users.status='disabled'`, revokes login sessions and pending login tokens, and returns `202`:

```json
{
  "offboarding": {
    "state": "pending",
    "step": "disable-user",
    "error": null,
    "workspace_purge_after": null
  }
}
```

The portal worker then stops active runs and the FDE container, revokes the runner token and LLM virtual key, removes local Git credentials, revokes access to a platform-minted Gitea account by setting `prohibit_login=true` (without deleting the upstream user or token), releases routes/network allocations, and records a workspace purge deadline only when retention is explicitly enabled. User-managed Git credentials are not used to disable the employee's upstream account; GitLab upstream revocation is deferred. The disable transaction also removes login sessions, pending login tokens, and API tokens. Failed steps are durable and can be retried; the account stays disabled. `ERIX_WORKSPACE_RETENTION_DAYS` defaults to `0`, which leaves `workspace_purge_after` NULL and disables sweeping. An explicit positive value enables a sweep that deletes only the workspace directory after its deadline; **all database rows remain**. A user without FDE resources or a workspace is disabled synchronously and returns `204`; the user row remains.

Deleting the current administrator returns `409 self_delete`. Resources with an invalid/missing `fde_name` return `409 user_fde_name_missing` rather than attempting unsafe cleanup.

### `POST /api/admin/users/:id/onboard/retry`（#777 A4 补登记）

`http.js:2180-2198` + `portal/src/onboarding.js:275-303`。`requireAdmin`。**不读体**（带了也不看）。

- `:id` **必须是 UUID**（`decodeAdminUserUuid`，`http.js:1187-1197`）——形状不对 ⇒ `400 validation_failed`
  + `details.field='id'`（这一族里**只有 `:id` 是 id**，其它 admin 面多用 `fde_name`，不要拄错）。
- **前置闸（与下线互斥）**：该用户存在 `state IN ('pending','running')` 的 `fde_offboarding` 行
  ⇒ `409 user_offboarding`（人在下线或保留期内，不许重试开户）。
- `retryOnboarding` 返 `null`（没开户任务行）时再查一次 `users`：行不存在 ⇒ `404 not_found`；
  人在但没有开户任务 ⇒ `409 onboarding_not_found`。任式不同但码相不同，前端得分别处理。
- 任务当前 `state='running'` ⇒ `409 onboarding_running`（**不排队**，重试不会堆叠）。
- 成功 `200 { "onboarding": { state, step, error, errorEn?, llm_binding? } }`（形状见 `onboarding.js:39-59`）：
  `state` 新值是 `pending`（只**重新排队**，真执行的仍是后台 worker）；`step` 在 `done`/`awaiting_credential`
  时是 `null`；`llm_binding` 子对象**只在 steps 里有 `llm-binding` 这一步时**才出现（additive）。
- **失败原因的两条腿（issue #1086 必修②）**：`error` 仍是 `fde_onboarding.last_error` / `fde_offboarding.last_error` 的
  **中文原文**（列语义与取值一字未动）；`errorEn` 是**可选**的英文腿，只在「失败那一步确实带了 `en`」时出现，
  落库形态是 `steps[<step>].errorEn`（**不**新增 `last_error_en` 列：不触迁移、中英在同一条 UPDATE 里成对写入、
  管理台列表的 `SELECT` 零改动）。消费端（管理台 `AdminUsersView`）的判据是「**两个字段都在才按 locale 选**」，
  不是用 `errorEn` 替掉 `error`；重排（retry）与步骤重跑成功都会清掉两腿。
- **幂等口径（重要）**：只有 `state='failed'`（或 `done`/`awaiting_credential` 但 `llm-binding` 步 `failed`）
  才会真的把**第一个失败步**重置成 `pending` 并清 `last_error`；**其它状态原样返回、不碰库**
  （`onboarding.js:318-320`）——所以重复点「重试」是个 `200` 的 no-op，不会重跑已完成的开户。
- 本端点**不**创建新用户、**不**新建 `fde_onboarding` 行（那是 §2.9 创建路径的事）。

### `POST /api/admin/users/:id/offboarding/retry`

Requeues a failed offboarding task and resets only its failed step to `pending`; completed steps are preserved. Returns `200 { "offboarding": ... }`. A missing user returns `404 not_found`; a user without an offboarding task or an already-running task returns `409`.

### `POST /api/admin/users/:id/reset-password`

Request: `{ "password": "..." }`; password length must be 1–256 characters (the configured portal limit applies). The password is stored as the existing self-describing scrypt hash. Returns `{ "ok": true }` and revokes every unrevoked login session; the plaintext and hash are never returned.

⚠ **#255（工单 `feat-261013-03`）**：本端点同时置 `users.must_change_password = true`（别人选的口令没经过本人之手），于是该用户**下一次拿到的会话是受限的**，直到他调 `POST /api/me/password`（§2.6a）为止——清单外的 `/api/*` 一律 `403 password_change_required`（§2.11a）。本端点**全量吊销**会话（与自助端点「保留当前会话」相反）正是这个限制能立刻生效的原因：手里还拿着旧口令副本的那些会话必须一起失效。

### `POST /api/admin/users/:id/totp-reset`

Clears `totp_secret` and `last_totp_step`, then revokes every unrevoked login session. Returns `{ "ok": true }`; the previous TOTP seed is never returned.

### `POST /api/admin/users/:id/totp-enroll`

Creates a new 20-byte TOTP seed for an existing user (replacing any previous binding), clears `last_totp_step`, and atomically revokes every unrevoked login session. Returns `{ "user": <safe user>, "totp_secret": "...", "totp_uri": "otpauth://..." }`; the seed is shown only in this response and never appears in user listings or later endpoints. A missing user returns `404 not_found`; a non-admin session returns `403 forbidden`.

### 4.26 MCP 平台管理面（`/api/admin/mcp/*`，issue #1237 切片 2a-1）

MCP 平台的管理台面（`docs/design/mcp-platform.md` §6 / §9）。下面每个端点都在 `handleAdminApi` 里，因此先过
入口的 `requireAdmin`：非管理员会话在任何 handler 跑起来之前就得到 `403 forbidden`。错误走统一信封，由
`McpPlatformError` 承载（`httpStatus` / `code` / `details`）：

- 输入非法（mark/url/timeout/protocol/头名（key）/头值、`:id` 形状不对）⇒ `400 validation_failed` + `details.field`；
- 服务器 / 调用历史行不存在 ⇒ `404 not_found`（授权矩阵上是 `role_not_found` / `server_not_found`）；
- `mark` 已被占用 ⇒ `409 mark_taken`；启用闸不满足 ⇒ `409 mcp_not_ready`（见下）。

`:id` 路径参数必须是 UUID（`decodeMcpPlatformId`）：形状不对就是 `400 validation_failed`
（`details.field='id'`），**不**交给数据库（不产生 `22P02`）。

**校验规则（`portal/src/mcp-platform.js` 里的纯函数，可单独单测）**：`mark` 匹配 `^[a-z0-9][a-z0-9_-]{0,31}$`；
`url` 只允许 `http`/`https` 且不得带 userinfo（`user:pass@host`）；`timeout_ms` 是 `1000..300000` 的整数；
`protocol` 取 `auto` / `2025-11-25` / `2026-07-28`；请求头 `key` 必须是合法 HTTP token（不得含 CR/LF 或控制字符），
且不得与传输层自管头（`Host`、`Content-Length`、`Content-Type`、`Accept`、`Transfer-Encoding`、`Connection`、
`Mcp-Session-Id`、`Mcp-Protocol-Version`、`Mcp-Method`、`Mcp-Name`）大小写不敏感地撞名；同一台服务器上同一个
key 不得出现两次（大小写不敏感）——一次请求的列表里如此，落库后的集合也如此（主键 `(server_id, key)` 加
`(server_id, lower(key))` 唯一索引，迁移 `0068`）。**再也没有凭据 id，也没有槽**（issue #1250）：头名就是标识，
后端不生成任何东西，也不再递给你一个不透明值。请求头 `value` 是不含 CR/LF 的非空字符串、上限 4096 字符（空串同样被拒
——要去掉一个头就删掉那一行）。`sensitive` 带了就必须是布尔值。服务器 `name` 非空（≤200），
`description` 非空（≤500）。

**敏感值只写不读红线（设计契约 §11.3）**：标了 `sensitive` 的请求头行，本面任何响应都不回它的值——详情返
`value: null` 并附 `has_value: true`，值也永不进审计。敏感写/删的审计 `details` 就 `{key, set}` 两个键（`key` = 头名）——
不含值、不含长度、不含哈希。**未标敏感**的行是普通配置文本：详情明文返回它的值，运行时也不给它脱敏。

| Method + path | 请求 | 响应 |
|---|---|---|
| `GET /api/admin/mcp/servers` | — | `200 {"items":[...]}`；每行含 `id/mark/name/description/url/protocol/timeout_ms/enabled/last_check_at/last_check_ok/last_error_code/tools_cache_at/updated_at/created_at`，外加 `tool_count`（`tools_cache` 数组长度）、`granted_role_count` 与 `history_bytes`（按 `server_id` 聚合的 `COALESCE(SUM(mcp_call_logs.bytes),0)`）。列表不含请求头行——它们在详情页读 |
| `POST /api/admin/mcp/servers` | `{"mark","name","description","url","protocol?","timeout_ms?","headers?":[{"key","value","sensitive?"}]}` | `201` + 新建服务器详情。`enabled` 恒为 `false`。每一行请求头都要合法的 `key`（见校验规则）与**非空**的 `value`——新建请求头不能没有值（省略或 `null` ⇒ `400 validation_failed`，`details.field='headers.value'`）；`sensitive` 是可选布尔值，缺省 `false`；列表内 key 大小写不敏感不重（撞名 ⇒ `400 validation_failed`，`details.field='headers'`）。`mark` 撞名 ⇒ `409 mark_taken`。审计 `admin.mcp_server_created`（details 只记 `mark`、`name`、`url_host`（只到主机名，绝不记 userinfo/查询串）与 `header_keys` / `sensitive_keys`（只记头**名**）），并为每个 `sensitive: true` 的行额外记一条 `admin.mcp_credential_set` `{key, set:true}` |
| `GET /api/admin/mcp/servers/:id` | — | `200` 服务器详情：列表字段 + `headers:[{key,value,sensitive,has_value}]`（按 `lower(key)` 升序；`key` = HTTP 头名，`sensitive` = 敏感标记，值列 `NOT NULL` 所以 `has_value` 恒为 `true`——**敏感行返 `value: null`，非敏感行返明文值**，设计契约 §3）+ `tools`（缓存的 `tools_cache` 清单：`name`/`description`/`inputSchema`，issue #1237 切片 4 为管理台展示工具清单而下发；未缓存时为 `[]`）。不存在 ⇒ `404 not_found` |
| `PUT /api/admin/mcp/servers/:id` | `{"mark","name","description","url","protocol","timeout_ms","headers"}` 的任意子集；`headers` 每项是 `{"key","value?","sensitive?"}` | `200` + 更新后的服务器详情。请求头按 `key`（大小写不敏感）对齐，且这份列表就是**完整的目标状态**：key 命中现有行的项更新它（`value` **省略** = 保持原值，**非空字符串** = 写入，`null` 或空串 ⇒ `400 validation_failed`，`details.field='headers.value'`；`sensitive` 省略 = 保持原标记），key 是新值的项插入一个请求头且因此**必须**带非空 `value`，现有行在这份列表里没出现就连同它的值一起删除。改 key（连改大小写也算）就是一次变更。带上了已废弃的 `credentials` 字段 ⇒ `400 validation_failed`（`details.field='credentials'`）。**配置失效**：`url`/`protocol`/`timeout_ms` 或任一请求头变化——新增、删除、改 key、写值、或改 `sensitive`——⇒ `last_check_ok` 复位 `false`、`tools_cache` 置 `[]`、`tools_cache_at` 置 `NULL`，并 `config_version + 1`（只改 `name`/`description`/`mark` **不**重置闸）。每写一个敏感值额外记一条 `admin.mcp_credential_set` `{key, set:true}`；每删一个敏感行额外记一条 `admin.mcp_credential_cleared` `{key, set:false}`。`mark` 撞名 ⇒ `409 mark_taken`。审计 `admin.mcp_server_updated`，`changed` 是变化字段的**名字**列表（`headers` 算一项），外加更新后的 `header_keys` / `sensitive_keys` |
| `DELETE /api/admin/mcp/servers/:id` | — | `200 {"id","mark","deleted":true}`。请求头与授权级联删；`mcp_call_logs` 行保留（无外键——历史靠快照仍可读）。审计 `admin.mcp_server_deleted` |
| `POST /api/admin/mcp/servers/:id/enabled` | `{"enabled": true|false}` | `200` + 服务器详情。**启用闸**：启用要求 `last_check_ok === true` **且** `tools_cache` 非空；任一不满足 ⇒ `409 mcp_not_ready`，`details.reasons` 是 `["not_tested","tools_not_refreshed"]` 的子集（顺序固定；请求头恒有值，`missing_credentials` 已不存在）。停用总是允许。审计 `admin.mcp_server_enabled` / `admin.mcp_server_disabled` |
| `POST /api/admin/mcp/servers/:id/test` | — | `200 {"ok":true,"latencyMs":N,"toolCount":N}` 或 `200 {"ok":false,"latencyMs":N,"toolCount":0,"errorCode":"…"}`。**10 秒 deadline**（`CHECK_TIMEOUT_MS`）连接并跑一次 `tools/list`；写 `last_check_at`/`last_check_ok`/`last_error_code`、一条 `mcp_call_logs`（`kind='test'`，完整请求/响应原文，`bytes` = 两段 UTF-8 字节和）与审计 `admin.mcp_server_tested` `{server_id, mark, ok, error_code?}`。上游失败**不是** 500——只有服务器不存在才 `404 not_found` |
| `POST /api/admin/mcp/servers/:id/refresh-tools` | — | `200 {"ok":true,"tools":[…],"count":N}` 或 `200 {"ok":false,"tools":[],"count":0,"errorCode":"…"}`。同样 10 秒 deadline 跑 `tools/list` 并归一化（`name` 非空、`description` 截到 1000 字符、`inputSchema` 保底为对象、上限 500 个）；成功写 `tools_cache` + `tools_cache_at`（**不动** `last_check_ok`），总是写一条 `mcp_call_logs`（`kind='tools_list'`）与审计 `admin.mcp_tools_refreshed` `{server_id, mark, tool_count}` |
| `GET /api/admin/mcp/grants` | — | `200 {"roles":[{id,name,display_name,is_admin}],"servers":[{id,mark,name,enabled}],"grants":[{role_id,server_id,tools}]}`——授权矩阵数据。`tools: null` 表示「该服务器当前与未来的全部工具」（设计契约 §4） |
| `PUT /api/admin/mcp/grants` | `{"role_id","server_id","allowed"}` | `200 {"role_id","server_id","allowed"}`。`allowed: true` ⇒ 插入（`tools = NULL`，`ON CONFLICT DO NOTHING`）；`false` ⇒ 删行。`allowed` 非布尔 ⇒ `400 validation_failed`；角色不存在 ⇒ `404 role_not_found`；服务器不存在 ⇒ `404 server_not_found`。审计 `admin.mcp_grant_updated`，details `{role_id, server_id, allowed}` |
| `GET /api/admin/mcp/logs` | 查询串 `server`、`role`、`user`、`kind`、`outcome`、`before`、`limit` | `200 {"items":[...],"limit":N}`。`limit` 默认 50、上限 200。行含 `id/server_id/server_mark/role_id/role_name/user_id/user_login/kind/tool/outcome/error_code/duration_ms/bytes/created_at`，**不含 `request`/`response` 全文**。按 `created_at DESC, id DESC` 排序；`before` 是 `created_at` 游标（ISO 或任何可解析时间串）。`kind`/`outcome` 不在枚举内或 `before` 不可解析 ⇒ `400 validation_failed` |
| `GET /api/admin/mcp/logs/:id` | — | `200` 完整行，含 `request` 与 `response` 原文。不存在 ⇒ `404 not_found` |
| `POST /api/admin/mcp/servers/:id/logs/clear` | — | `200 {"deleted":N}`——只清该服务器的调用历史。审计 `admin.mcp_logs_cleared`，details `{server_id, deleted}` |
| `POST /api/admin/mcp/logs/clear` | — | `200 {"deleted":N}`——清空全部调用历史。审计 `admin.mcp_logs_cleared`，details `{server_id: null, deleted}` |

补充：
- `POST …/test` / `POST …/refresh-tools`（切片 2a-2）：上游失败**不是** 500——返回
  `200 {"ok":false,…,"errorCode":"mcp_unreachable|mcp_call_timeout|mcp_bad_response"}`；
  只有服务器不存在才是 `404 not_found`。`tools/call` 与检查类请求**永不重试**。
- 切片 2a-2 的内部端点是 `GET /api/internal/mcp/servers`（已换成平台的授权清单——见 §4.18-3）与
  `POST /api/internal/mcp/call`（带授权判据的上游工具调用，§4.18-3）。
- **请求头没有自己的端点**（issue #1250）：在 `GET …/servers/:id` 上读，由 `POST` / `PUT …/servers/:id` 写。
  `GET/PUT/DELETE /api/admin/mcp/servers/:id/credentials(/:slot)` 已**删除**——管理台不再逐个补一条凭据，而是随服务器
  保存整份 `headers` 列表。
- 旧 `/api/admin/mcp/credentials`（§4.18-2b，能力条目的平台凭据）已在**切片 5 退役**，不再存在；平台 MCP 服务器的
  参数现在是请求头，随上面的 `POST` / `PUT …/servers/:id` 一起读写，路径与模型都不同。
- 保留期（设计契约 §8）是后台职责而非端点：`purgeOldLogs` 按配置的保留天数**分批**（`batchSize` 默认 1000）
  删除更早的 `created_at` 行，由小时级 reaper 槽位驱动。

---

### 4.27 应用注册表与货架（`/api/applications*` —— issue #1244 切片 1–4）

> 总纲设计：`docs/design/application-shelf.md`（术语 §2、可见性 §4.1、生命周期 §3、主体绑定 §5）。DDL：`docs/data/model.md` §2.29（迁移 `0081`）。实现：`portal/src/applications.js`（全部查询与校验；`http.js` 只做匹配+鉴权）。
> **受限会话门（#255）**：本族端点都不在放行名单——欠改密的会话碰不到货架（与 `/api/dirs` 同规）。
> **id 形态**：`app_` + 定长 16、31 安全字符集（迁移 `0081` 的 CHECK）；URL 段里畸形 `%` ⇒ 触库前就 `400 validation_failed`（`details.field='application_id'`）。
> **术语**：对用户的实体叫 **application**（#1146）；仍在说 "project" 的旧代码标识符（`project_id`、`projects_ro`、`project_api_retired`）不改名。

#### 4.27.1 Application 对象（`applicationDto`）

| 字段 | 说明 |
|---|---|
| `id` | 短 ID（`app_…`）；**目录名就是 id**——cwd 由派生，从不接受输入 |
| `display_name` / `icon` / `summary` | 任意文本，上限 200 / 512 / 2000（超限 `400 validation_failed` + `details.field`，绝不静默截断） |
| `kind` | `playground` \| `idea` \| `project`——只有已裁决的跃迁（§4.28）能改它 |
| `status` | `initializing` \| `active` \| `archived`——`active` 只在 runner 确认 git 后成立；恢复落在 `initializing` 而非 `active` |
| `owner_user_id` | 属主 |
| `owner_login` / `owner_display_name` | 属主显示名，由 `LEFT JOIN users owner` 读出——**三条读腿（列表 / FDE 列表 / 详情）都带这条 join**；join 不到用户行 ⇒ 两键均 `null`（不编值，前端按 `owner_display_name ?? owner_login` 退化；消费方是审批队列「属主」列与详情面板） |
| `repo_host` / `repo_org` / `repo_name` / `repo_branch` / `repo_verified_at` | 仓库绑定四元组 + 核验时刻；创建时全 `null`（绑定写侧归 git 事侧面） |
| `created_at` / `updated_at` / `archived_at` / `archived_by` | 时间戳；未归档时 `archived_*` 为 `null` |
| `cwd` | **派生值** `~/projects/<id>`（§5.3：不接受任意 cwd） |

**可见性（§4.1 三档，详情面一份判据 `assertDetailVisible`；列表 SQL 谓词逐格对应）**：① owner（任何状态，含归档——恢复入口必须看得见）；② owner 的**直属**主管（`users.supervisor_id` 等值比较、不递归；归档件对主管不可见）；③ 任何登录用户对**非归档 `idea|project`**（公开只读）。三档之外一律 `404 not_found`——他人的 playground 与任何人的 archived 不留存在性探测面（PR #1382 评审：那里的 `403` 泄露存在性）。

#### 4.27.2 端点（真值在 `portal/src/applications.js`）

| 端点 | 语义 |
|---|---|
| `GET /api/applications?include_archived=` | `{items:[application]}`，`updated_at DESC, id`。未归档：本人件（含 playground）∪ 公开 idea/project ∪ 直属下级件；`include_archived=1|true` 只加**自己的**归档（别人无后门）。只读零审计 |
| `POST /api/applications` | **唯一创建入口**（§3.1）：`{display_name（必填 ≤200）, icon?, summary?, kind?（v1 只收 playground，其余 `400`，`details.field='kind'`；带 `status` 同样 `400`）}` ⇒ `201` + DTO。副作用：注册行（`status='initializing'`）+ `mkdir <用户空间>/projects/<app_id>`（`0750`，属主 `fdeUid:fdeGid`）——**不做任何 git 操作**、无仓库绑定。无工位 ⇒ `400 fde_name_required`。审计 `user.application_created`（同事务） |
| `POST /api/applications/scan` | **#270102-29 扫描磁盘建书架**（§8.5：一次性切换后书架为空，这就是「扫描磁盘并创建书架」的动作）。无请求体；登录即可；只扫**自己工位**（`<用户空间根>/<fde_name>/projects/`，一级）。跳过：软链 / 非目录 / 隐藏 `.xxx` / 与本人已注册 id 同名的目录（`reason:'symlink'|'not_a_directory'|'hidden'|'already_registered'`）。对每个未注册目录 `D`：`kind` 读 `git_light_snapshots`（`(fde_id, cwd='~/projects/<D>')`）的 facts——**报 `has_remote: true` 的仓库 ⇒ `project`（声明了远端 ⇒ project：脏工作区不再降级）**——这件事实是 git-light 纯文本读 `.git/config`（「是否声明了 `[remote]` 段」），刻意与「判没判推送」解耦，未提交/未跟踪改动与从未 fetch 都影响不了它（脏树的 `push_state` 照旧折叠 `unknown`，但不再决定 kind）；`has_remote: false`（仓库自报没有远端）⇒ **`playground`**；早于 `has_remote` 键的旧快照（旧版采集端）退回保守判据——branch + `push_state ∈ synced|unpushed_or_diverged` ⇒ `project`，其余（无快照 / `unknown`）⇒ `playground`；每条带 `kind_reason`（`snapshot_remote_git` / `snapshot_no_remote` / `no_snapshot`）；误判的 `playground` 走 §8.1 的 kind 跃迁纠正（需直属主管 + 文档门禁），重扫没用；名字本就是合法 `app_…` 短 ID 的孤儿目录（「有目录无行」的残留）会被原样收编，其 `display_name` **就是那串 id**——货架上会出现标题为 `app_…` 的卡片；目录**改名** `D → <app_id>` 后，一个事务写注册行 + 重指 `chat_sessions` / `macro_assignments` / `port_observations` / `git_light_snapshots` 四表存量 cwd（`git_light_snapshots` PK 是 `(fde_id,cwd)` ⇒ 先删新 cwd 位陈行防 PK 冲突）+ 对刚被重指的 `subject_type IS NULL` 行**按 §12 回填会话主体**（macro/review 会话按 `macro_runs` 关联——origin 形如 `macro:%` **或** `review:%`，只认带 `child_session_id` 的 run，且回填排在 `macro_assignments.cwd` 重指**之后**（用户级订阅谓词在其成立时点）——→ `macro`；`kind='subagent'` 子会话继承父主体；其余 → `application` + `mode='writable'`；隐藏/被跳过目录下的行留给 §12 全量迁移面）+ 审计 `user.application_created`。改名在事务**之前**：改名失败 ⇒ 不落行；事务失败 ⇒ 行回滚留「有目录无行」（§2.1 正常态，可再扫收编），绝不留「行在目录不在」。扫描**按用户在单个 portal 进程内串行**（进程内 per-actor 互斥），这句「绝不」正是靠它才对该进程无条件成立；多副本部署下跨进程的窗口仍在，此时该保证降级为「单进程内单次扫描不会」。单目录失败隔离进 `errors`；响应的 `message` 是**不含路径的安全文案**——底层异常原文（fs 错误内嵌宿主绝对路径，书架界面会原样显示）被换成「扫描目录失败（<短机器码>）」（只留短机器码：errno 大写串或 5 位 pg SQLSTATE（如 `23505`/`42501`），绝不含路径；#fix-270102-32 评审 N2），全文进 portal 日志（#fix-270102-32 S1）。响应 `200 {created:[{id,display_name,kind,renamed_from,kind_reason}], skipped:[{dir,reason}], errors:[{dir,code,message}]}`。幂等：第二次扫不新建。无工位 ⇒ `400 fde_name_required` |
| `GET /api/applications/:id` | DTO；按上三档可见；有行而目录缺失（或被换成软链/文件）⇒ `409 directory_missing`（`details.application_id`）——「不可进入」，绝不静默修复 |
| `PATCH /api/applications/:id` | 仅 owner（`403 forbidden`）。白名单 `{display_name, icon, summary}`；空体 ⇒ `400 validation_failed`；陌生键 ⇒ `400`（`details.field`、`details.allowed`）；归档 ⇒ `409 application_archived`；无变化不写不记账。审计 `user.application_updated` 带 `{changes:{字段:{from,to}}}` |
| `POST /api/applications/:id/archive` | 仅 owner；`409 already_archived`。置 `status='archived'` + `archived_at/archived_by`，行与文件全保留；**连带取消该应用的活跃 run**（与 §4.2 取消同一套 CAS：`active → cancelling`、`queued → finished`、排队输入结算）；响应 `{...dto, status:'archived', archived_at, archived_by, updated_at, runs_cancelled:<n>}`。主体解析器随后对新会话答 `409 subject_archived`（§4.27.3）。审计 `user.application_archived` |
| `POST /api/applications/:id/restore` | 仅 owner；`409 not_archived`。`archived → initializing`（绝不冒充 `active`——要 runner 确认 git 后才幂等推上去）；`archived_at/archived_by → null`。审计 `user.application_restored` |
| `DELETE /api/applications/:id` | **仅 admin**（入口 `requireAdmin` ⇒ 通用 `403 forbidden`；模块自查那格报 `403 insufficient_role`）。与归档相异的硬删：一个事务里**显式**删依赖记录（先 `application_doc_revisions`——它的 FK 不带 CASCADE——再删 `applications` 行，级联带走 docs/transitions/releases/issues/port_claims），事后尽力删目录，**且仅当目录恰是** `<用户空间>/projects/<id>`（缺失 ⇒ `absent`；非空/不可寻址/无工位 ⇒ `orphaned`，不硬来）。`chat_sessions` 行**保留**（保留已悬空的派生 `cwd`；其主体归 §12 迁移）。响应 `{id, deleted:true, directory:'removed'|'orphaned'|'absent'|'no_seat', sessions_retained:<n>, purged:{doc_revisions,docs,transitions,releases,issues,port_claims}}`。审计 `admin.application_hard_deleted`（severity high） |
| `GET /api/admin/fdes/:fdeName/applications` | admin；某 FDE 的注册表行**含归档**（`{items}`）。未知 `fdeName` ⇒ `404 not_found`（`details.field='fde_name'`；disabled 的 FDE 仍可解析——离职者的注册表仍是可读对象）。读反记账 `admin.fde_applications_listed`（吞错腿，口径同 `admin.fde_dirs_listed`）。旧 `…/dirs` 派生视图在 §12 迁移退役前照常服务 |

#### 4.27.3 主体绑定的建会话（`POST /api/sessions`，#1244 切片 3）

`POST /api/sessions` 自 #270102-29 M2（§8.5 一次性切换）起**只认主体路径**：`{subject_type, subject_id, mode?, title?}`（实现 `portal/src/subject-resolver.js`；`createSession` 把 `cwd`/`project_id` 当作退役入参拒绝——`400 validation_failed`，`details.field='cwd'`，`details.retired=['cwd','project_id']`；`subject_type` 必填；旧 cwd 路径含服务端 mkdir 一并消失，无别名无兼容窗口，§8.5 原样落地——磁盘存量目录的对应动作是 `POST /api/applications/scan`，§4.27.2）。设计使然的差异（§5.1/§5.3）：cwd 由解析器**派生**（不 mkdir）；部分主体 cwd 合法地为 `NULL`（无 workspace），不查工位、不需要 userSpaceRoot。相关边界：`validateRunCwd` 的 `~/projects/<name>` 现只接受合法应用短 ID（`APPLICATION_ID_RE`，任意旧目录名拒），`/run/erix/projects_ro/...` 只读与评审路径照旧。

解析器登记（主体类型）：`application`（owner ⇒ `writable`，cwd `~/projects/<id>`；owner 的**直属**主管 ⇒ `readonly`，cwd `/run/erix/projects_ro/<owner_user_id>/<app_id>`；其他人无会话——公开 idea/project 只给只读**详情**，不给会话）、`macro`（属主/admin，仅 `writable`，复用既有 workspace）、`evaluation`（受派 reviewer/admin，`writable`，cwd `~/review/<evaluationId>`），另有 `system|documentation|agent_api|legacy` 占位。未接线类型（`evaluation`、`system`）在公开端点报 **`501 subject_type_unavailable`**（「没接线」≠ 服务器坏了）。

| HTTP | code | 触发（全部带 `details`；不泄露主体的 kind/status） |
|---|---|---|
| 400 | `validation_failed` | `subject_type`/`subject_id` 非非空字符串（`details.field`） |
| 400 | `unknown_subject_type` | 类型不在登记册（`details.subject_type`、`details.available`） |
| 403 | `subject_forbidden` | 无权对该主体开会话（details 只 `{code, subject_type, subject_id}`） |
| 403 | `mode_not_allowed` | 请求的 `mode` 该主体没开（`details.allowed_modes`；如主管要 `writable`、macro 要 `readonly`） |
| 404 | `subject_not_found` | 主体行不存在 |
| 409 | `subject_archived` | 应用已归档：禁新会话与新 run（§3.1） |
| 409 | `subject_new_session_not_allowed` | 主体声明不许新会话（如终态 evaluation） |
| 501 | `subject_type_unavailable` | 已登记但依赖未接线（§2.2） |
| 500 | `subject_source_invalid` | 主体行自身数据不守约（如 macro 没有 cwd） |

响应仍是 §4.1 的 ChatSession 对象（主体绑定**不**投影进响应形状；绑定事实在 `chat_sessions.subject_type / subject_id / mode`，model.md，迁移 `0075`）。`GET /api/sessions` 照旧排除 `agent_api` 会话（#1356）。

### 4.28 应用 kind 跃迁、业务审批队列、应用文档与 issues（#1244 切片 2/5）

> 设计：application-shelf.md §8.1–§8.3（跃迁与门禁）、§6（文档）、§4.2（审批工作台）。实现：`portal/src/application-transitions.js`。审计：`user.application_transition_requested / _decided`、`user.application_doc_updated / _conflict`（`portal/shared/audit-actions.js`）。

**transition 对象**：`{id, application_id, kind, status, requested_by, decided_by, decided_at, decision_note, created_at}`；`kind ∈ {playground_to_idea, idea_to_project}`；`status ∈ {pending, approved, rejected}`。

**申请**（`POST /api/applications/:id/transitions`，仅 owner）：体 `{kind}`（否则 `400 validation_failed`，`details.field='kind'`）。确定性检查全部在落行**之前**：当前 kind 必须等于跃迁源态（`409 transition_kind_mismatch`）；归档 ⇒ `409 application_archived`；`playground_to_idea` 要求有直属主管（`409 no_supervisor_route`）；本地 git 事实取容器心跳快照（`409 git_facts_missing` / `git_facts_stale`（超新鲜窗口）/ `no_local_git_repo` / `git_facts_unchecked` / `git_no_commit`）；`idea_to_project` 另要求仓库绑定核验完整（`409 repo_not_verified`）与工作区干净（`409 working_tree_dirty`，`details.reason='uncommitted_or_untracked'`）。**申请时点钉住的 commit** 写进跃迁行（`pinned_commit_sha`）。`idea_to_project` 的**文档门禁**在申请时点跑且**不拦申请**（门禁失败仍 201）：每条失败线（`overview|requirements|design|operations`——缺失 / 空 / 相对钉住的 commit 过期）开或复用一条 `application_issues`（`source='transition'`、severity blocking、`line_key='docs_gate:<doc_type>'`）；通过则关掉历史门禁线。查重（§8.3）是钩子；未接线 ⇒ `{status:'unavailable', pending_evaluation:true}` 且**从不拦申请**——硬拦在批准侧。部分唯一索引兜底：同类第二个 pending ⇒ `409 transition_pending_exists`。响应 `201 {transition, pinned_commit_sha, docs_gate, duplicate_check}`。审计 `user.application_transition_requested`。

**裁决**（`POST /api/applications/transitions/:transitionId/decide`；注意 `transitions` 是保留首段，先于 `:id/transitions` 匹配）：体 `{decision:'approved'|'rejected', note?（≤2000）, duplicate_override_reason?}`。资格：自批 ⇒ `403 forbidden`；服务账号 ⇒ `403`；`playground_to_idea` ⇒ 仅 owner 的**直属主管**（admin 不是隐含主管）；`idea_to_project` ⇒ **仅 admin**。裁决前守卫：非 pending ⇒ `409 transition_already_decided`（`details.status`）；归档 ⇒ `409 application_archived`；kind 漂移 ⇒ `409 transition_stale_kind`（`details.current_kind/requires_kind`）。批准时检查重跑（同申请侧 409 族），外加：查重判 duplicate ⇒ 无 `duplicate_override_reason` 时 `409 duplicate_found`（`details.reason/matched`），**admin** 带非空理由可代批（理由进审计；主管遇到 duplicate 只能拒）；门禁失败 ⇒ `409 docs_gate_failed`（`details.failures=['<doc_type>:<reason>']`、`details.issue_ids`——挡批准开的 issue 有意开在裁决事务**之外**，被挡的批准照样留下理由）。裁决 CAS（`status='pending'`）与 kind CAS（`WHERE kind=<源态>`）同事务——并发双批的输家拿 `409`，绝不留「已决但 kind 没翻」的裂缝。响应 `{transition, application_id, pinned_commit_sha, docs_gate, duplicate_check, duplicate_override, duplicate_override_reason}`（rejected：`pinned_commit_sha:null`、`docs_gate:'not_applicable'`）。审计 `user.application_transition_decided`。

**历史与队列**：`GET /api/applications/:id/transitions`（owner / 直属主管 / admin ⇒ `{items:[transition]}`；外人 `403 forbidden`；应用不存在 `404`）。`GET /api/approvals/transitions?status=pending|decided|all`（缺省 `pending`）——§4.2 工作台：只回当前人有权批的格子（主管看直属下级的 `playground_to_idea`，admin 看全部 `idea_to_project`），排除自己的申请（自批不该排进队）、排除归档件；响应 `{items, duplicate_check:{status:'unavailable', pending_evaluation:true}}`（钩子契约与申请侧一致；未接线就诚实「待评估」，绝不拿关键词匹配冒充）。服务账号得空 `items`。

**应用文档**（§6；六类 `overview|requirements|design|operations|decisions|links`）：`GET /api/applications/:id/docs` ⇒ `{items:[doc]}`，doc = `{id, application_id, doc_type, title, content_md, content_sha256, source_commit, updated_by, updated_by_kind, created_at, updated_at}`；可见性随应用（同判据）⇒ 外人 `403 forbidden`、应用缺失 `404`。`GET /api/applications/:id/docs/:docType` ⇒ 单篇；类型不合法 `400 validation_failed`（`details.field='doc_type'`）；无行 `404 not_found`。`PUT /api/applications/:id/docs/:docType`（**owner**；归档 ⇒ `409 application_archived`）：`{content_md（必填，≤262144，允许空串）, title?（≤200，缺省取 doc_type）, source_commit?（小写 40hex 或 null）, base_sha256?（64hex）}`。并发新建撞已有行 ⇒ `409 doc_exists`；**更新必须带 `base_sha256`** 且等于现行 `content_sha256`（不带 `400 validation_failed`，`details.field='base_sha256'`）；不符 ⇒ **`409 doc_conflict`**：现行行不动，本次内容追加为**提案修订**（`application_doc_revisions`）供属主复核，`details={base_sha256, current_sha256（现读新值）, proposal_revision_id}`；SELECT 与 UPDATE 之间被抢先的 CAS 落空走同一冲突形状。成功 ⇒ upsert + 追加修订 + `200 {doc, revision_id, created:true|false}`；审计 `user.application_doc_updated`（`details.action='created'|'updated'`）/ `user.application_doc_conflict`。`updated_by_kind` 区分 owner-agent 与人类；经本 HTTP 口恒为 `user`。

**应用 issues**：`GET /api/applications/:id/issues?status=open|closed|all`（缺省 `open`；其余 `400 validation_failed`，`details.field='status'`）。issue = `{id, application_id, source, title, body_md, status, severity, evaluation_id, line_key, created_by, created_by_kind, created_at, closed_by, closed_at, closed_note}`；机器来源（`transition` / `release` 等）按 `line_key` 幂等开行（同线一条 open，复用不堆叠）；门禁通过自动关行（写 `closed_by/closed_at/closed_note`）。

### 4.29 应用发布（#1244 切片 7）

> 设计：application-shelf.md §9.1–§9.2。实现：`portal/src/application-releases.js`（状态机与 `ReleaseError` 登记表在模块头；`http.js` 只匹配+转发）。只有 `kind='project'` 的应用进入发布生命周期（§9.1）。

**release 对象**：`{id, application_id, release_no（批准前恒 null）, source_branch, commit_sha, notes, status, precheck_run_id, precheck_attempts, precheck_note, requested_by, decided_by, decided_at, decision_note, created_at}`。状态机：`pending_precheck → precheck_failed | pending_approval → approved | rejected`。

**commit 只钉一次**：申请时点经 **Git host 只读 API**（优先属主 PAT，回落平台 key）取分支头并冻结进 `commit_sha`；整个生命周期（预检、审批、批准事实）只认这个 sha。不可达/畸形应答 ⇒ `502 release_git_host_unreachable` / `release_git_response_invalid`——fail-closed 不猜 sha；申请后的分支漂移永远不可能悄悄换掉被审的 commit。

| 端点 | 语义（错误码登记 = 模块头，PR #1388 评审 N2） |
|---|---|
| `POST /api/applications/:id/releases` | 仅 owner（`403 release_not_owner`）；体 `{notes?（≤2000）, source_branch?（缺省 main，须合 git ref 形状）}`（`400 release_invalid_args`）。守卫：应用缺失 `404 release_application_not_found`；kind≠project `409 release_not_project`；归档/初始化中 `409 release_application_not_active`；在飞发布（`pending_precheck`/`pending_approval`）`409 release_inflight_exists`（`details.inflight_release_id`，部分唯一索引兜底）；绑定不完整 `409 release_repo_unbound`；host 不在登记 `409 release_repo_host_unregistered`；工位/PAT/key 缺失 ⇒ `502 release_owner_seat_missing` / `release_owner_pat_missing` / `release_admin_key_missing`；provider 非 gitlab `502 release_provider_unsupported`。行以 `pending_precheck`、`release_no=NULL` 落账（审计 `user.release_requested`），随后**同调用内跑一次平台侧预检** ⇒ `201 {release, precheck:{outcome, note, issue_id}}`。预检判定不是 HTTP 错误（失败仍 201 + `outcome:'failed'`） |
| `GET /api/applications/:id/releases` | owner / 直属主管 / admin（`403 release_forbidden`；应用缺失 `404 release_application_not_found`）⇒ `{items}` |
| `GET /api/releases/:id` | 同上可见性 ⇒ `{release}`；未知 `404 release_not_found` |
| `GET /api/releases/approved?application_id=&limit=` | **任何登录用户**：批准后的行是平台事实。`limit` 缺省 20 上限 100（`400 release_invalid_args`）⇒ `{items:[release + display_name]}` |
| `POST /api/releases/:id/precheck` | owner 限 `pending_precheck|precheck_failed`；admin **还可以**复查 `pending_approval`。鉴权先于状态机（`403 release_forbidden` 优先于 `409 release_bad_status`）。**确定性门禁** = 钉死的 commit 仍等于远端 `source_branch` 头 + 四类文档（缺失/空/相对钉住的 sha 过期）+ 工作区干净（**读已存的 git 事实快照**；快照缺失/过期 fail-closed `409 git_facts_*`）。⇒ `200 {outcome, release, note?, issue_id?, review_run_id?}`，**`outcome ∈ {queued, waiting_reviewer, failed}`（M2 起不再有 `passed`）**：<br>· `failed`——按失败线各保留/新开恰一条 open `application_issues`（`line_key='precheck:<reason>'`）、置 `precheck_failed`、`precheck_attempts` 递增；<br>· `queued`——确定性门禁**过了 ≠ 评审过了**：同事务往**既有** `run_queue` 排一条评审作业（`chat_sessions` 属主 = reviewer 服务账号、`runs.run_state.review_kind='release_precheck'`、`messages` 一行 task），把它的 id 写进 `precheck_run_id` 并回体 `review_run_id`，release **停在 `pending_precheck`**（同事务关闭本应用 open 的 `source='precheck'` issue）；<br>· `waiting_reviewer`——确定性门禁过了但平台没有可用 reviewer 工位（`account_type='service'` + `roles.name='reviewer'` + running 未撤销容器）：原地不动、**不开 issue**（缺工位不是 owner 的错），`precheck_attempts` 封顶在 `RELEASE_PRECHECK_ATTEMPTS_CAP=20`（该腿是平台状态，不是 owner 的尝试次数）。<br>终态**不在本响应里**：由评审 run 的终态同事务回写——「正常收尾」（`termination.reason ∈ NORMAL_END_REASONS`：`end_turn`/`no_tool`/`judge_done`，或缺省）⇒ `pending_approval` + 关 open 的 precheck issue；其余（`failed`/`aborted`/`stall`/租约过期/attempts 耗尽/被 reaper 或归档、offboard 终止）⇒ fail-closed 到 `precheck_failed` + `precheck_note` + 开 issue（`created_by_kind='agent'`）。锁窗口内被并发裁决抢先 ⇒ `409 release_bad_status`（本次作废，不写半截）。审计 `user.release_precheck_ran`（`details.outcome` 四值 + `run_id`/`precheck_run_id`/`reviewer_user_id`） |
| `POST /api/releases/:id/decide` | 体 `{decision:'approved'|'rejected', note?}`。**仅 admin**（`403 release_not_admin`——与管理台入口的通用 `forbidden` 有意不同码）；自请 ⇒ `403 release_self_approval_forbidden`（§13.1）；只有 `pending_approval` 可裁 ⇒ `409 release_bad_status`。`approved` 在裁决事务内、每应用 advisory lock 下发 `release_no = COALESCE(MAX,0)+1`（单调、不留洞；被拒永远不耗号）。⇒ `200 {release}`；审计 `admin.release_approved` / `admin.release_rejected` |
| `GET /api/approvals/releases?status=` | admin（`403 release_not_admin`）；缺省 `pending_approval`；取值必须是发布态 ⇒ `400 release_invalid_args`；`{items:[release + display_name + owner_user_id]}`；读审计 `admin.release_approvals_viewed` |

### 4.30 业务看板（`GET /api/dashboard` —— #1244 切片 9）

> 设计：application-shelf.md §4.3（**无排名红线**）。实现：`portal/src/dashboard.js`（`DashboardError` 走同一错误信封；`http.js` 原样透传参数）。登录即可读、只读零审计；受限会话不放行。

- 查询参数：`kind ∈ {idea, project}`（其余含 **playground** ⇒ `400 validation_failed` `details.field='kind'`——playground 没有公开业务货架）；`owner` = 用户 UUID（其余形状 `400`，`details.field='owner'`）；`q` = 纯子串、ILIKE 已转义（无通配注入）；`sort ∈ {updated_at, name}`（`details.field='sort'`）；`page`/`page_size` 按 §1.3（page < 1 夹回 1，size 上限 100）。
- 可见性：单条 SQL 谓词——只含**非归档的公开 `idea|project`**；任何人的私有 playground 永不漏上业务看板。
- 响应：`{summary:{total, idea_count, project_count, released_project_count}, groups:[{kind:'idea', items:[卡片]}, {kind:'project', items:[卡片]}], pagination:{page, page_size, total, total_pages}, recent_releases:[{release_id, application_id, application_name, release_no, approved_at, commit_short_sha（前 8 位）}]}`；卡片 = `{id, kind, display_name, icon, summary, owner_user_id, owner_login, owner_display_name, updated_at, repo_url（由 repo_host/org/name 拼装，未绑定 ⇒ null）, latest_release_no}`。
- **无排名**（§4.3）：排名需要先定指标，设计没定——这里不装。

### 4.31 平台事件收件箱与运维只读视图（#1244 切片 9，admin）

> 设计：application-shelf.md §3.6（事件）、§4.4（运维视图）。实现：`portal/src/platform-events.js`、`portal/src/ops-view.js`。全部 admin（`handleAdminApi` 的 `requireAdmin` ⇒ 非 admin 在 portal 边缘就通用 `403 forbidden`；被直接调用时模块自查报 `403 insufficient_role`）。所有读都自记一行审计（吞错）。

**事件对象**：`{id, event_key, type, severity, status, title, body, detail, source, subject_type, subject_id, first_seen_at, last_seen_at, occurrence_count, acknowledged_by, acknowledged_at, resolved_by, resolved_at, resolution_note, created_at, updated_at}`。`severity ∈ {critical, warning, info}`；`source ∈ {watchdog, manager_agent, service}`；`status ∈ {open, acknowledged, resolved, dismissed}`。今天的生产者是 U4 agentd 端口扫（`runner/lib/port-sweep.js` → `POST /api/internal/port-sweep/events`，§9）；收件箱与未来看门狗共用——**按 `event_key` 去重**：未决/已确认期间的重复只更新 `last_seen_at` + `occurrence_count`（冷却 `ERIX_PORT_SWEEP_EVENT_DEDUPE_MS`，缺省 600000 ms——PR #1381 S4 的增长闸门），不堆新行。

| 端点 | 语义 |
|---|---|
| `GET /api/admin/events?status=&severity=&source=&page=&page_size=` | 过滤全可选；给了值就必须合枚举 ⇒ 否则 `400 validation_failed`（`details.field`）；排序 `last_seen_at DESC, id DESC`；`{items, pagination:{page,page_size,total,total_pages}}`（§1.3）；审计 `admin.events_listed` |
| `POST /api/admin/events/:id/acknowledge` | 体 `{note?}`（≤2000，超长 `400`）；open → acknowledged ⇒ `200` + 事件；`404 not_found`；`409 invalid_status`（`details.current_status`；UPDATE 带 `WHERE status='open'`，并发有胜者就干净落败）；审计 `admin.event_acknowledged` |
| `POST /api/admin/events/:id/resolve` | 体 `{note}`——**必填**（缺 ⇒ `400 validation_failed` `details.field='note'`）；open|acknowledged → resolved；审计 `admin.event_resolved` |
| `POST /api/admin/events/:id/dismiss` | 同形状，落 `dismissed`；DDL 只有一对终态列，dismissed 复用 `resolved_by/resolved_at` + `resolution_note`（§3.6） |

**运维视图**（`ops-view.js`；每段键恒在——探针是注入依赖，未接线的探针答显式 `null`，**绝不拿 `0`/空值撒谎**）：

| 端点 | 载荷 |
|---|---|
| `GET /api/admin/ops/health` | `{gitea:{reachable,duration_ms,error}|null, db:{reachable,duration_ms}, containers:{total,running,unhealthy,agentd_total,agentd_running,error}, agentd:{total,unhealthy,error}, review_queue:{pending,running,error}|null, port_sweep:{claims_total,claims_recent_60s,claims_stale_60s}|null}`；`gitea`/`containers`/`review_queue` 探针是切片 10 的注入（接线 ⇒ 非 null；未接线 ⇒ `null`）；`port_sweep.claims_stale_60s` 按 `max(2×ERIX_PORT_SWEEP_MS, ERIX_PORT_SWEEP_CLAIMS_STALE_MS)` 计陈旧认领（陈旧 = 容器停了上报，不是端口在用）。审计 `admin.ops_health_viewed` |
| `GET /api/admin/ops/fdes?page=&page_size=` | `{platform_db_size_bytes, items:[{user_id, login, fde_name, fde_proxy_name, status, last_seen_at, is_admin, sessions_total, sessions_active, applications:{total,idea,project,archived}, storage:{home_size_bytes, home_size_error, db_size_bytes, db_size_error, containers:{count,running,names,total_size_bytes,total_shared_size_bytes,unique_size_bytes,error}, errors[]}, resources:{containers,volumes,networks,error}|null, projects_ro:{mounted, missing_applications:[{application_id}], error}|null}], pagination:{page,page_size,total,total_pages}}`；`storage.*` 来自注入的磁盘/容器扫描器（逐用户错误带原因）；`projects_ro.missing_applications` 列出只读挂载丢失的 idea/project 应用；审计 `admin.fde_resources_viewed` |
| `GET /api/admin/ops/warnings` | `{projects_ro:{mounts_total,missing_count,missing[]}, offboarding_exceptions:{count,items:[{user_id,login,fde_name,fde_proxy_name,exception_kind,reason,created_at,expires_at}]}, gitea_fail_closed:{enabled,blocked_user_ids[]}, sweep_warnings:{count,recent[]}, failed_prechecks:{count,items:[{id,application_id,release_no,notes,precheck_note,requested_by,requested_login,requested_display_name,created_at,open_issue_id}]}, checklist_evaluations:null}`；`sweep_warnings.recent` = 7 天内的 `admin.port_sweep_warned` 审计行（PR #1381 S4「先告警不 kill」在此可见）；`checklist_evaluations` 是切片 10 的 TODO ⇒ `null`；审计 `admin.ops_warnings_viewed` |

> **预览端口面板的措辞（#1146 开放问题）**：预览端口面板仍按「当前项目/未知项目」分组（§4.7a）。这些标签是否改成「应用」，是**开放问题**（application-shelf.md §14）——本文不擅自定。
