# De-projectization: a directory is the project (P5) + the file panel (P6)

> English (authoritative) · [简体中文](directory-as-project.zh.md)

> Status: final (2026-09-24, ruled by the decision-maker). Upstream decision chain: the D8 revision (cwd reaches the project directory directly, AGENTS.md §7)
> taken to its logical end — after the worktree was torn down, "project registration" was left with nothing but one dropdown, and this design removes that too.
> Reference frame: pi web (session = the binding of a cwd; a project is a derived grouping view; zero registration).

## 1. Background and motivation

The premise of the "project registration" regime was "the platform comes before the work", but the workstation reality is "the work comes before
the platform": an agent finishes `mkdir ~/projects/demo_app && git clone` in ten seconds, so registration degenerates into an after-the-fact
ticket-punch or is skipped outright, and the platform view drifts from the real state on disk. Autopsying the five duties the projects entity carried,
only "the port-allocation anchor" is hard; the rest (session ownership, run cwd, scaffolding, slot/template) can all be stringified or retired.

## 2. Core semantics (final)

- **Container = one small computer handed to the user; directory = project**. The platform retreats from governor to "facility provider + observer".
- **Session = the binding of a cwd + transcript**: `chat_sessions.project_id` → `cwd text`
  (stored in the `~/projects/<name>` relative form); fixed when the session is created, and it cannot be re-bound during the session.
- **Project list = a derived view**: `DISTINCT cwd FROM chat_sessions` ∪ the one-level directory enumeration of `~/projects/`,
  with no registration entity.
- **A convention is promoted to a boundary**: a session cwd may only be a one-level directory of `~/projects/` (Explicitly not done: free-form path entry).
- **Same-project parallelism is allowed (pi alignment, no lock)**: `ERIX_AGENTD_CAPACITY` default 1 → 2 (tunable via env).
  The run data dir / notes / transcript / artifacts are all isolated per-run/per-session, so parallel runs in the same cwd have
  no structural conflict; working-file collisions = the user's own risk (git is the backstop); once a stomping case shows up, a per-cwd execution lock
  is added on top (pure addition; the claim SQL plan is archived in the issue discussion).

## 3. Ports de-projectized

- `port_allocations.project_id` retires (the migration nulls the column or drops it, whichever costs less); the hostname becomes
  `<fde>-p-<port>.fde.localhost` (the URL loses its project-name segment, which incidentally kills the directory-name → domain-label sanitisation).
- `ports.json` is promoted to a single FDE-level file `~/.erix/ports.json`; the Traefik dynamic-config template follows.
- The old dev-environment URLs (`<fde>-p-<project>-<port>`) switch over in one pass; Explicitly not done: a dual-read transition.

## 4. UI (the layout ruled by the decision-maker)

```
┌────────────────────────────────┬──────────────────────────┐
│ [目录 ▾ llm-smoke ●2]    [↻]   │  会话标题  📁 cwd 徽标    │
├────────────────────────────────┤──────────────────────────│
│ 会话列表（该目录）               │                          │
│  ● 修排行榜排序        13:23    │  （消息流，现状不动）      │
│  [＋ 新会话]                    │                          │
├────────────────────────────────┤                          │
│ ▸ 目录树（默认收起，拉出）       │                          │
│   懒展开：点一级出一层           │  （输入框）        [发送] │
│   点击节点暂不处理（P6）         │                          │
└────────────────────────────────┴──────────────────────────┘
```

- **Directory dropdown**: the one-level directories of `~/projects/` (portal reads the host bind mount directly to enumerate them, zero container changes);
  entries carry a running-state badge (`llm-smoke ●2`, the only entry point for cross-directory activity awareness); the list also holds 「＋ 新建目录」 ("+ New directory").
- **↻ one button, two refreshes**: refreshes the directory dropdown and the directory tree together.
- **Directory tree panel**: root = the selected directory (= session cwd = jail root, three anchors in one); lazy expansion
  (`GET /tree?path=` single-level API); fully collapsed by default, not remembered across refreshes; a node click is not handled yet.
- **Session list**: the left-hand vertical list reuses the existing component, `WHERE cwd = <selected directory>`.
- **Admin console**: project CRUD retires to read-only; FDE/container management untouched.

## 5. materializer and templates

- 项目级物化（`.gitignore` / `.erix/ports.json` / `.erix/AGENTS.md`）退役；stale
  清理会顺带移除存量项目脚手架（manifest 追踪制，安全）。
- clone 指引与端口指引并进 FDE 级 `AGENTS.md`（工位约定单点）。
- `projects.slot` / `template` 预留字段随实体一并退役。

## 6. 迁移与部署

- 迁移增量：`chat_sessions` 加 cwd 列（回填 = projects.root_path 关联值）→ 数据校验 →
  应用层切读写 → project_id 退役。现有 6 项目 / 10 会话，量小一次到位。
- agentd：`run.project.name` → `run.cwd`；`prepareProjectCwd` 语义不变（mkdir 确保）。
- 部署序：**portal 先上（新代码兼容双列过渡）→ FDE 镜像后上**。

## 7. 非目标（防蔓延）

- 不做递归浏览与任意路径手输（逐级展开是唯一导航）；
- 不做执行锁（同项目并行放行，pi 对齐）；
- 文件面板只读，不做编辑/上传；
- transcript 存储 / session key 不动（P2 定稿不推翻）；
- 不动 admin 的 FDE/容器/LLM 管理面。

## 8. P6（独立跟进，不阻塞 P5）

文件面板点击预览：代码高亮 / Markdown 渲染 / 图片直显 + git 变更标记 +
run 终态自动刷新（SSE 已有终态事件）。实现通道 = portal 读 bind mount，只读，
边界 = 会话 cwd。

## 9. 补记（issue #284）：目录名不再受「域名段」约束

§3 的「URL 去项目名段」有个常被忘掉的推论：**目录名自此不进 hostname**（hostname =
`<工位名>-p-<端口>.<伞域>`，迁移 `0008-deprojectize.sql`），于是「DNS label / 合法域名段」不再是
目录名的约束来源——`projects` 表那条 `PROJECT_NAME_RE` 只服务已退役、只读的 `projects` 表。
目录名在服务端的唯一硬边界是「`~/projects/` 一级目录 + 无路径穿越」（`sessions.js` 的
`CWD_RE` / `validateSessionCwd`：只拒 `.` / `..` / 控制字符，字符集与长度不限，下划线天然合法）。
前端「＋ 新建目录」表单的 `DIR_NAME_RE` 是**另一层更严的、只管新建**的便利校验（issue #284 已补上
`_`，与后端对齐）；存量目录（哪怕含其它字符）始终可以在目录下拉里直接选中使用。
