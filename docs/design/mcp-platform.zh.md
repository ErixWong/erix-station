# MCP 平台 —— 设计契约（issue #1237；服务器参数 = HTTP 请求头 key/value + 敏感标记，issue #1250）

> **语言：** [English](mcp-platform.md) · 简体中文

> 定位：erix-station 内的一个**独立 MCP 平台**：远端 MCP 服务器注册表 + 平台侧调用运行时 +
> 按角色授权 + admin console 管理界面。未来可抽成独立服务，与其他 agent 平台共享。
>
> 本文**取代** [`mcp-integration.md`](mcp-integration.md)（issue #608 / #946）的旧 MCP 通道契约。
> 旧通道——能力市场 `kind='mcp'` 条目、stdio 传输、平台侧 stdio 进程池、旧 runner MCP 客户端与
> 物化——全部退役；新平台复用 `mcp` 网关工具名与「容器 → agentd → portal 内部 API」调用路径。
>
> 决策经过一次独立只读设计评审（copilot），评审结论与处置记录在 issue #1237 的评论里。实现状态
> 以该 issue 为准；本文是契约。

---

## 0. 边界与范围

1. **本项目只负责定义 MCP、调用 MCP**。不实现 MCP 服务器，也不在平台内运行 MCP 服务器（不 spawn
   子进程、不用 stdio）。
2. **不做能力市场**。MCP 平台不读写 `capability_items`、`fde_capability_installs`、
   `capability_params`、`capability_param_values`。能力市场后续另建；技能市场代码路径不动。
3. **只支持远端 HTTP**。上游必须说 MCP Streamable HTTP 传输协议。普通 HTTP API（如 REST 开发者
   平台）不在这里包装——普通 HTTP 转 MCP 是 MCP 服务器/平台侧的事，不是本项目的事。
4. **管理界面整体在 admin console 里**。没有用户侧市场/安装页面；用户只通过 LLM 网关工具感知
   分配给自己的服务器。
5. **一切都按角色授权**。MCP 的暴露按角色分配（角色 × 服务器矩阵）；任何人——包括 `is_admin`
   角色——都不会自动拥有所有服务器的调用权。

---

## 1. 已拍板决策

| # | 决策 |
|---|---|
| 1 | 协议客户端：官方 `@modelcontextprotocol/client` v2（2.6.0 或更新），协议协商 `auto`（兼容 2025-11-25 握手/session 与 2026-07-28 无状态） |
| 2 | 服务器参数就是**HTTP 请求头**：每行 `key`（头名）/ `value`（值）/ `sensitive`（敏感标记），存**数据库明文**（`value_plain`）。标了 `sensitive` 的行**对 API 只写**（回显时 `value` 恒为 `null`，只回 `has_value`），值永不进日志、审计、错误或响应；未标的行**不是秘密**——值明文回显、不脱敏 |
| 3 | 调用历史存**完整原文**（request/response 文本），另存预计算字节数；管理界面显示每个服务器占用空间 + 清理按钮 |
| 4 | 连通性测试与刷新工具是**两个独立按钮**：测试做握手 + `tools/list` 并报连通性/延迟/工具数，不写 `tools_cache`；刷新才写缓存 |
| 5 | 启用条件：**当前配置上**连通性测试与刷新工具都成功；改 URL、协议、超时或**任何**请求头（key、值、敏感标记）都会重置这两项状态 |
| 6 | `is_admin` 只给管理台权限，**不**自动给 MCP 调用权；授权矩阵默认全灭，包括 `admin` |
| 7 | LLM 工具面**只做网关模式**：tools 数组里只有一个固定 `mcp` 工具（`list` / `tools` / `search` / `call`）；场景装载/直挂以后再做 |
| 8 | 角色：新建 `roles` 表，带 `is_admin` 与 `description`；**一个用户一个角色**（`users.role_id`），旧 `users.role` 列在同一迁移里删除；代码不按角色名判断——只认 `is_admin` 与稳定 id |
| 9 | MCP 归属**按角色**定义（`mcp_role_grants`），不直接挂用户 |
| 10 | `roles.description` 注入 system prompt（让模型了解当前用户） |
| 11 | 审计与调用历史是两件事：`audit_log` 记配置变更与授权拒绝（只有元数据）；`mcp_call_logs` 存完整调用报文（仅管理员可见） |
| 12 | 旧 MCP 通道彻底退役；新平台复用 `mcp` 工具名与 hub IPC 路径，但用新的内部端点 |
| 13 | **没有「凭据槽」这个概念**（issue #1250，迁移 `0068`）：没有槽名、没有不透明 id、没有 `required`、没有逐槽说明、没有独立的「设置值」弹窗，也没有独立的凭据端点。一个参数要么是一行随服务器一起编辑的请求头（`headers: [{key, value, sensitive}]`），要么是 URL 的一部分——查询参数直接写进 URL |

---

## 2. 协议与客户端

- **库**：`@modelcontextprotocol/client` v2（官方 TypeScript SDK），不手写协议客户端。
- **协商**：`versionNegotiation.mode = 'auto'`。SDK 会先探测服务器（`server/discover`），再回退到
  2025-11-25 握手；探测请求必须带上注入的请求头，探测计入调用总时限。
- **传输**：只走 Streamable HTTP `POST`。响应可以是 JSON 对象，也可以是作用域限定在该请求的 SSE
  流。`Mcp-Session-Id` 由 SDK 管理；会话返回 404/410 时重新协商一次，绝不重试 `tools/call`。
- **重试规则**：`tools/call` **永不重试**（可能已有副作用）；`tools/list` 与连通性测试最多重试一次。
- **总时限**：每次操作有总 deadline（默认 `timeout_ms = 60 000`，上限 300 000 ms），覆盖协商、握手
  与调用；超时即中止连接。
- **结果形状**：把上游内容归一成 `content:[{type:'text',text}]`；保留 `isError` 与
  `structuredContent`；非文本块给摘要（如 `[image omitted]`）。给模型的结果超过 20 KiB 时截为头 12 KiB +
  尾 8 KiB + 截断标记（标出省略字节数，并指向调用历史）；`structuredContent` 序列化后超过 8 KiB 则省略，
  换成一行省略说明。`mcp_call_logs` 保留**完整原文**（不静默截断），`bytes` = request + response 的
  UTF-8 字节数。
- **敏感请求头脱敏**：上游回显**标了 `sensitive` 的请求头值**时，在离开平台运行时前一律替换为 `***` ——
  归一化结果（`content[].text` 与 `structuredContent`）、映射后的错误消息、以及写入 `mcp_call_logs` 的
  `request` / `response` 文本里都换。**未标敏感的头值不脱敏**（否则会把正常回显的普通文本改坏）。脱敏在
  平台侧做（长的值先换），同时覆盖原始字面与 JSON 转义
  形态（值含 `"` / `\` / 换行时在 JSON 报文里是转义形态）；结构化深度脱敏也改写对象**键名**且
  不设深度上限（防环用 `WeakSet`），所以值不会到模型、管理界面或历史行。
- **URL 策略**：只允许 `http` / `https`；拒绝带 `userinfo` 的 URL。不加 host allowlist：URL 由
  管理员配置，按配置信任。重定向逐跳重新校验，跨源时丢弃注入的请求头、`authorization` /
  `proxy-authorization` 与会话头 `mcp-session-id`。（实现方式：客户端用
  `redirect: 'manual'` 发请求、自己逐跳跟 —— 每一跳都校目标 URL、超过跳数上限就报错，源变了就把下一跳请求里
  注入的头名剔除。）
- **头策略**：头名（`key`）必须是合法 HTTP token，且不得与传输层自管头（`Host`、`Content-Length`、
  `Content-Type`、`Accept`、`Transfer-Encoding`、`Connection`、`Mcp-Session-Id`、
  `Mcp-Protocol-Version`、`Mcp-Method`、`Mcp-Name`）大小写不敏感地冲突。同一服务器内的 key **大小写
  不敏感地唯一**（主键是 `(server_id, key)`，迁移 `0068` 另建 `(server_id, lower(key))` 唯一索引，故
  `Authorization` 与 `authorization` 不可能并存、同一个头也不可能被注入两次）。头名与值禁止 CR/LF 与
  控制字符。

---

## 3. 数据模型

迁移只追加（`deploy/migrations/`）；`docs/data/schema.sql` 保持冻结基线。

```sql
-- 角色
CREATE TABLE roles (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL UNIQUE,
  display_name text NOT NULL,
  description  text NOT NULL DEFAULT '',       -- 注入 system prompt
  is_admin     boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
-- 种两条普通数据行（代码里没有「内置角色」）：admin（is_admin=true）、fde（is_admin=false）

ALTER TABLE users ADD COLUMN role_id uuid REFERENCES roles (id);
-- 从 users.role 回填（'admin' → admin 角色，'fde' → fde 角色），然后：
ALTER TABLE users ALTER COLUMN role_id SET NOT NULL;
ALTER TABLE users DROP COLUMN role;
```

```sql
-- MCP 服务器定义
CREATE TABLE mcp_servers (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mark            text NOT NULL UNIQUE,        -- 可改、唯一、LLM 寻址名
  name            text NOT NULL,
  description     text NOT NULL,               -- 场景描述/何时用（进提示词目录）
  url             text NOT NULL,               -- 远端 Streamable HTTP MCP endpoint
  protocol        text NOT NULL DEFAULT 'auto',
  timeout_ms      int  NOT NULL DEFAULT 60000,
  enabled         boolean NOT NULL DEFAULT false,
  last_check_at   timestamptz,
  last_check_ok   boolean NOT NULL DEFAULT false,
  last_error_code text,
  tools_cache     jsonb NOT NULL DEFAULT '[]',
  tools_cache_at  timestamptz,
  created_by      uuid REFERENCES users (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- 每次上游交互注入的 HTTP 请求头（issue #1250，迁移 `0068`）：凭据槽模型（槽名 / 不透明 id / required /
-- 说明 / 独立的设置值弹窗）已消失，一个参数就是一行请求头 —— 头名 + 值 + 敏感标记。
CREATE TABLE mcp_server_headers (
  server_id   uuid NOT NULL REFERENCES mcp_servers (id) ON DELETE CASCADE,
  key         text NOT NULL,                    -- HTTP 头名（人可读、可编辑）
  value_plain text NOT NULL,                    -- 请求头恒有值：没有「未设置」态
  sensitive   boolean NOT NULL DEFAULT false,   -- true = 秘密：API 只写不回显、值要脱敏
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  uuid REFERENCES users (id),
  PRIMARY KEY (server_id, key)
);
CREATE UNIQUE INDEX mcp_server_headers_server_lower_key
  ON mcp_server_headers (server_id, lower(key));  -- 同一服务器内 key 大小写不敏感唯一
-- 历史：迁移 `0067`（issue #1248）曾把旧 `mcp_server_credentials.name`（管理员手填槽名）改名为后端生成的
-- 不透明 id `mcpc_<16 hex>`；`0068` 把这张表彻底拿掉（不可逆），把 `target` 搬成 `key`、明文值原样保留，
-- 并只搬真正有值的行（没值的声明无头可注入，不搬），所有搬过来的值标 `sensitive = true`。

-- 角色 ↔ 服务器 授权
CREATE TABLE mcp_role_grants (
  server_id  uuid NOT NULL REFERENCES mcp_servers (id) ON DELETE CASCADE,
  role_id    uuid NOT NULL REFERENCES roles (id) ON DELETE CASCADE,
  tools      text[],                           -- 保留列；简单版恒 NULL = 全部工具
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (server_id, role_id)
);

-- 调用历史（完整原文）
CREATE TABLE mcp_call_logs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  server_id   uuid NOT NULL,                   -- 不可变快照 id（不做 FK 级联）
  server_mark text NOT NULL,                   -- 调用时的 mark 快照
  role_id     uuid,
  role_name   text,
  user_id     uuid,
  user_login  text,
  kind        text NOT NULL CHECK (kind IN ('call','tools_list','test')),
  tool        text,
  outcome     text NOT NULL CHECK (outcome IN ('ok','error')),
  error_code  text,
  duration_ms int,
  request     text,                            -- 完整请求原文
  response    text,                            -- 完整响应原文
  bytes       int  NOT NULL DEFAULT 0,         -- request + response 的 UTF-8 字节数
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mcp_call_logs_server_ts_idx ON mcp_call_logs (server_id, created_at DESC);
CREATE INDEX mcp_call_logs_created_idx   ON mcp_call_logs (created_at);
```

**请求头存储边界（写清楚）**：DB 是 MCP 服务器请求头的唯一存储。数据库及其备份/恢复权限是信任边界。
标了 `sensitive` 的行**对 API 只写**（`value` 回为 `null`，只回 `has_value`）：UI/API 面永远看不到它，
这保护的是表面而不是数据库 dump；其值永不进日志、审计、错误回显，也永不物化进 FDE 容器。**未标敏感的**行
不是秘密：`GET /servers/:id` 直接把值明文返给管理员，便于直读与纠正。

**配置失效**：修改 `url`、`protocol`、`timeout_ms`，或**任何**一行请求头——新增、删除、改名（连改大小写
也算）、改值、改敏感标记——都会把 `last_check_ok` 置回
false、`tools_cache` 清成 `'[]'`、`tools_cache_at` 清空；必须重新测试与刷新后才能启用。同一批写入还会把
`mcp_servers.config_version` +1（迁移 `0066`）。`testServer` / `refreshTools` 在网络调用前读一次该值，
成功与**失败**分支都校**原子** CAS（都与 `mcp_call_logs` / 审计写入同一事务）：写入用带行锁的
`UPDATE ... WHERE id = $1 AND config_version = $n`；刷新**失败**分支在事务里 `SELECT config_version ...
FOR UPDATE` 锁行后比对（不写缓存也不写闸）——行锁把「比对 → 写日志 → 提交」与配置更新
（`updateServer` —— 基本配置与请求头的**唯一**写入口）串行化，所以比对通过后到日志落库之前
不可能再插进一次配置变更；对不上 ⇒ 运行期间配置变过 ⇒ 旧结果被丢弃（既不写 `last_check_ok` / 旧
`last_error_code` / `tools_cache`，也不把旧错误冒充当前配置的结果，只记一条 `mcp_config_changed` 日志），
调用回 `mcp_config_changed`。

---

## 4. 角色与授权

- 用户是不是管理员只看其角色 `is_admin = true`。代码检查 `is_admin`；角色名是数据，可改。没有
  用户引用的角色可删，但要满足最后管理员不变量。
- **最后管理员不变量**：至少一名 `status = 'active'` 且所属角色 `is_admin = true` 的用户。所有
  可能缩小该集合的写路径——角色 `is_admin` 改/删、用户改角色/状态、offboarding、凭据自动停用、
  provision、bootstrap——都取同一把事务级 advisory lock（`LAST_ADMIN_LOCK_KEY`）。
- `bootstrap-admin` 只在没有任何 `is_admin` 角色时建默认 `admin` 角色（`is_admin = true`）；CLI
  建用户接受角色名/id，缺省非管理员角色。
- **调用授权**（每次调用，fail-closed）：服务器 `enabled = true`、角色在 `mcp_role_grants` 里有行、
  且服务器通过启用闸（`last_check_ok = true` 且 `tools_cache` 非空）。拒绝 ⇒ 403 + 审计 +
  **零上游请求**。
- grant 里 `tools = NULL` 表示该服务器**现在和未来的全部工具**。矩阵界面明确提示；简单版不做
  按工具子集 UI。
- system prompt 目录只列当前用户角色获授权的服务器；描述压平并截断（300 字）。
- **角色描述注入**：claim ticket 带 `role_name` / `role_description`；agentd 经 `RUN_START`
  下发；worker 追加一段确定性的文本：

```
## 当前用户角色
- <角色名>：<描述>
```

  控制字符去掉、描述截断到 300 字；字段缺失/为空时整段不出现（system prompt 逐字节不变）。

---

## 5. 运行时与调用链

```
LLM（FDE 容器内 runner）
   │  唯一网关工具：mcp({ action, scenario, tool, args, query })
   ▼
agentd（per-container token，IPC 代理）
   ▼
portal 内部 API
   ├─ GET  /api/internal/mcp/servers   → 分配给该用户的服务器（无 URL、无请求头）
   └─ POST /api/internal/mcp/call      → { mark, tool, args } → 平台调用上游
   ▼
MCP 平台运行时（portal）
   ├─ 身份：容器 token → FDE → 用户 → 角色
   ├─ 授权：enabled + grant（+ 启用闸）
   ├─ 请求头：从 mcp_server_headers 读出，注入 HTTP 头
   └─ 客户端：@modelcontextprotocol/client v2，Streamable HTTP
   ▼
远端 MCP 服务器（任意位置）
```

- worker 在 run 启动时经 agentd 拿到分配到的服务器目录（沿用旧 MCP 配置拉取的 IPC 模式）；永远
  拿不到 URL 与请求头值。
- 网关工具是 `tools` 数组里唯一的 MCP 入口，大小固定，不随服务器数量增长。
- `list` 返回分配到的服务器（mark、name、description、工具数）；`tools` 返回某服务器缓存的工具
  清单 + `inputSchema`；`search` 在缓存工具上做本地子串匹配；`call` 必填 `scenario`（= `mark`）
  与 `tool`（上游原名），`args` 原样透传。
- 每次调用平台侧都重新查授权；停用服务器或撤销 grant 在下一次调用生效（正在跑的 run 可能仍显示
  旧目录）。
- 错误码：`mcp_unreachable`、`mcp_call_timeout`、`mcp_bad_response`、`mcp_credential_missing`、
  `mcp_policy_denied`、`mcp_disabled`、`mcp_not_ready`、`mcp_tool_unknown`；`test` / `refresh-tools`
  在配置中途被改时额外回 `mcp_config_changed`（§3）。
- 策略拒绝即使审计写入本身失败也是 fail-closed：依旧拒绝、零上游请求、响应形状不变，只是 body 附带
  `auditFailed: true`，并记一行 `warn` 日志（不含 args、不含请求头值）。不会把 403 变成 500。

---

## 6. Admin console

所有页面都要求 `is_admin`；所有写操作进审计。

### 6.1 MCP → 服务器

- **列表**：mark、名称、描述、URL、启用、工具数、授权角色数、最近连通状态、最近调用时间、历史
  占用空间（`SUM(bytes)`）。
- **详情**：
  - 基础配置：mark（可改、唯一）、名称、描述、URL、协议、超时、启用。
  - **请求头**（`headers`）：多行，每行 `key`（HTTP 头名）+ `value` + `sensitive` 勾选框。**没有槽名、
    没有不透明 id、没有「必填」、没有逐头说明、没有独立的「设置值」弹窗**（issue #1250）——请求头就在新建/
    编辑表单里与基础配置一起增删改。**敏感**行只写：界面用占位提示取代值，提交时留空即保持原值（要换值就传
    新的非空值，要去掉就删那一行）。**非敏感**行明文回显，像普通文本框一样直读直改。key 大小写不敏感撞名、
    保留头名与 CRLF 都拒。
  - **URL 参数不是独立概念**：属于查询串的东西直接写进 URL 字段（URL 整体当一个字段编辑，由
    `validateUrl` 校：只允许 `http`/`https`、禁 `userinfo`）。
  - 工具：缓存清单（名称、描述、schema 大小、缓存时间）+ **刷新工具**按钮。
  - 连通性：上次结果 + **测试连通性**按钮。
  - 历史：该服务器的调用历史 + **清理历史**按钮。
- **启用闸**：`last_check_ok = true` 且 `tools_cache` 非空才允许启用（请求头恒有值，所剩原因里已无
  「凭据缺失」）。改 URL/协议/超时或任何请求头（新增/删除/改名/改值/改敏感标记）会重置该闸。
- **删除**：级联删除请求头与 grant；历史行通过快照保持可读。

### 6.2 MCP → 授权矩阵

- 二维表：行 = 角色，列 = 服务器。每格点亮/熄灭，即时保存并写审计
  （`admin.mcp_grant_updated`）。
- grant 的唯一编辑入口；服务器详情只读展示已授权角色。
- 停用的服务器仍可授权，但在启用前不可调用。
- 新角色、新服务器默认全灭；`admin` 也不例外。

### 6.3 MCP → 调用历史

- 跨服务器列表，可按服务器/角色/用户/类型/结果/时间筛选；点击一行看完整 request/response 原文。
- 显示每个服务器的占用空间与清理按钮（按服务器清理 + 全局清理）。
- 分页；大报文默认折叠。

### 6.4 角色

- 角色列表：name、显示名、`is_admin`、description、用户数、已授权 MCP 数。
- 新建/编辑：name、display_name、description、`is_admin` 开关。
- 删除：仍被用户引用时禁止；会破坏最后管理员不变量时禁止。
- 用户在用户编辑页选角色（单选）。

### 6.5 连通性测试 vs 刷新工具

- **测试连通性**：平台用已存请求头连接，做握手 + `tools/list`，量延迟，写
  `last_check_at` / `last_check_ok` / `last_error_code`，并记一条 `kind='test'` 历史。**不写**
  `tools_cache`。
- **刷新工具**：调 `tools/list`，保存 `tools_cache` + `tools_cache_at`，记一条 `kind='tools_list'`
  历史。
- 两者都在服务端跑，10 秒超时；失败显示错误码，不自动停用服务器。

---

## 7. 审计与调用历史

| | `audit_log` | `mcp_call_logs` |
|---|---|---|
| 记什么 | 管理配置变更（服务器增改删、请求头写入：敏感行的写/删记 `{key,set}`，非敏感行由服务器行的 `{changed, header_keys, sensitive_keys}` 覆盖、授权切换、历史清理条数）+ 授权拒绝 | 每次上游交互：`call`、`tools_list`、`test` |
| 内容 | 只有元数据；**无 args、无结果、无敏感请求头值** | 完整 request/response 原文（仅管理员可见），上游回显的敏感请求头值换为 `***` |
| 生命周期 | 长期保留 | 手动清理 + 自动保留期 |

补充：历史文本原样落库 —— 不静默截断；`bytes` = `request` + `response` 的 UTF-8 字节数。面向模型的
裁剪（§2）只影响模型看到的内容。策略拒绝的审计写失败时调用依旧被拒，带 `auditFailed: true` 与
`warn` 日志。

---

## 8. 自动保留期

- 不新开循环：挂 `startReaperLoop`（`portal/src/internal.js`）已有的小时级清理槽，该槽已用于过期
  幂等键与宿主指标保留期。
- 新选项 `mcpLogRetentionDays`，由 env `MCP_LOG_RETENTION_DAYS` 配置（默认 30，`0` = 永久保留），
  从 `cli.js serve` 传入。
- 每小时：按 `created_at` 索引分批删除超过 N 天的 `mcp_call_logs`；打删除条数日志；失败只
  `warn`（不拖累 reaper 主职）。
- 注意：`DELETE` 释放的是逻辑行，不必然缩小磁盘文件；界面标注这是逻辑数据量。

---

## 9. 接口面

管理端（全部要求 `is_admin`）：

```
GET    /api/admin/mcp/servers
POST   /api/admin/mcp/servers
GET    /api/admin/mcp/servers/:id
PUT    /api/admin/mcp/servers/:id                      # + headers: [{key, value?, sensitive?}]
DELETE /api/admin/mcp/servers/:id
POST   /api/admin/mcp/servers/:id/enabled
POST   /api/admin/mcp/servers/:id/test
POST   /api/admin/mcp/servers/:id/refresh-tools
# 没有凭据端点：请求头随服务器本身一起读写（`GET` 返 `headers[]`，敏感值的 `value` 为 `null`）
# —— issue #1250 已废除 `GET/PUT/DELETE /api/admin/mcp/servers/:id/credentials(/:slot)` 与
# `mcp_server_credentials`。
GET    /api/admin/mcp/grants                         # 矩阵数据
PUT    /api/admin/mcp/grants                         # { role_id, server_id, allowed }
GET    /api/admin/mcp/logs?server=&role=&user=&kind=&outcome=&before=
POST   /api/admin/mcp/servers/:id/logs/clear
POST   /api/admin/mcp/logs/clear
GET/POST/PUT/DELETE /api/admin/roles
```

内部通道（仅 per-container token）：

```
GET  /api/internal/mcp/servers   # 分配到的服务器，无 URL/请求头
POST /api/internal/mcp/call      # { mark, tool, args }
```

---

## 10. 旧通道退役

随本设计一起退役：

- `portal/src/mcp-hub.js`（stdio 进程池）、`portal/src/mcp-credentials.js`（平台凭据文件）、
  `portal/src/market.js` 的 MCP 部分、`portal/src/materializer.js` 的 `renderMcpJson` / `mcp.json`
  物化、`portal/src/http.js` 里旧的内部/管理 MCP 端点；
- runner 的 `runner/lib/mcp-client.js`、`mcp-tool.js`、`mcp-servers.js`、`worker.js` 的 MCP 装配
  与场景接线、`agentd.js` 的 MCP IPC 代理与进程组台账、`capability-index.js` 的 MCP 段；
- 管理台市场页与用户市场页里的 MCP 界面、旧 MCP 测试、`docs/api/portal.md` / `docs/data/model.md`
  里的旧契约段落。

`capability_*` 表留给技能市场；旧 `kind='mcp'` 行退役/惰性化。

**实现注记（issue #1237 切片 5，已落地）**：

- 退役本体是纯数据迁移 `deploy/migrations/0065-retire-legacy-mcp.sql`
  （`DELETE FROM capability_items WHERE kind = 'mcp'`，不可逆；级联清掉 `capability_params` /
  `capability_param_values` / `capability_files` / `fde_capability_installs`）。冻结的 `schema.sql` 基线不动；
- `portal/src/mcp-hub.js`、`portal/src/mcp-credentials.js`、`portal/src/capability-metrics.js` 及其测试已删除；
  `kind:'mcp'` 回到 `409 capability_kind_unsupported`（portal.md §4.18），审计动作
  `admin.mcp_credential_rotated` / `admin.mcp_credential_revoked` / `internal.mcp_servers_resolved` /
  `internal.mcp_hub_call` / `capability_policy_denied` 一并删除；
- 管理面另有 `GET /api/admin/mcp/logs/:id`（单行完整请求/响应原文），`GET /api/admin/mcp/servers/:id`
  附带缓存的 `tools` 清单（portal.md §4.26）；
- `mcp_call_logs` 的保留期是后台职责 `purgeOldLogs`（分批，由小时级 reaper 槽位驱动），不是端点。
- **issue #1250（headers key-value）**：凭据槽模型退役——`GET/PUT/DELETE …/servers/:id/credentials(/:slot)`
  端点与 `mcp_server_credentials` 表都没了（迁移 `0068` 以 `mcp_server_headers` 取代它）；请求头随服务器
  一起以 `headers: [{key, value, sensitive}]` 编辑，敏感值只写、非敏感值明文回显，启用闸只剩
  `not_tested` / `tools_not_refreshed`。

---

## 11. 安全红线

1. 容器 token → FDE → 用户 → 角色；body 永不自报身份。
2. 拒绝 ⇒ 403 + 审计 + 零上游请求。
3. **敏感**请求头的值不离开平台 DB/运行时：不进物化文件、日志、审计、错误或响应；读面返 `value: null`
   与 `has_value`；上游回显的敏感值在结果、错误与调用历史文本里一律脱敏为 `***`。**非敏感**头值是普通
   配置文本：管理台详情明文返回，不脱敏。
4. URL 只允许 `http`/`https`；禁 userinfo；重定向逐跳校验且跨源丢注入头与会话头 `mcp-session-id`
   （`redirect: 'manual'`，逐跳由客户端自跟）；保留头名与 CRLF 拒绝。
5. 管理 UI/API 要求 `is_admin`；`is_admin` 本身不给 MCP 调用权。
6. 不做运行时审批；靠 grant、启用闸、服务器停用做到 fail-closed。

---

## 12. 测试与验收

单测（全部要绿）：

- 迁移与鉴权：`users.role` → `role_id` 回填；并发改角色 `is_admin`/用户角色/状态下的最后管理员
  不变量；bootstrap 角色兜底；角色 CRUD 护栏。
- MCP 平台：服务器 CRUD + mark 唯一；请求头——敏感值在响应/审计里从不出现而非敏感值明文回显、key
  大小写不敏感唯一、保留头/CRLF 拒绝、任何请求头变更都重置闸并把 `config_version` +1；
  URL/头校验；配置失效重置
  测试/刷新状态；启用闸要求两项都过；授权矩阵；未授权拒绝且零上游；历史完整原文 + `bytes`；
  清理与保留期；`roles.description` 注入。
- Runner：网关工具动作；内部调用路径；拒绝处理；目录按 grant 过滤。

真机 e2e（主 agent 亲自跑）：

1. 管理员在 admin console 配置本机 searxng 远端 MCP 服务器（URL + 请求头，秘密那个勾上 `sensitive`）。
2. 连通性测试通过；刷新工具保存并展示工具清单；启用成功。
3. 角色矩阵把该服务器授权给一个角色；该角色用户开会话调 `mcp list/tools/call` 成功；未授权
   角色被拒且上游零请求。
4. 调用历史显示完整 request/response 与占用空间；清理后归零。
5. 旧 MCP 通道在界面与 runner 工具面上都已消失。

---

## 13. 简单版不做

- 能力市场集成；stdio；普通 HTTP API 包装；平台内运行 MCP 服务器。
- 按角色细分到工具子集的 UI（`tools` 列保留；grant 覆盖全部工具）。
- 直挂展开 / 场景装载（`scene_tools`）；只做网关模式。
- 运行时审批。
- 出站 URL 的 host allowlist（管理员配置的 URL 按配置信任）。
- 把平台自身作为 MCP 服务器暴露给外部 agent（未来独立平台的可选项）。
