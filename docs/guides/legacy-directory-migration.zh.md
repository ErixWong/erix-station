# 旧目录迁入应用注册表（一次性维护窗口）

[English](./legacy-directory-migration.md) | [中文](./legacy-directory-migration.zh.md)

> 总纲设计：[`../design/application-shelf.md`](../design/application-shelf.md) **§12**（本指南是它的文档半边；
> 执行迁移归 §12 迁移切片）。接口语义：[`../api/portal.md`](../api/portal.md) §4.27–§4.31。
> Dry-run 扫描器：`scripts/legacy-dir-migration-dryrun.mjs`（只读）。
> 本文坐标一律是**占位符**（`<platform-db>`、`<user-space-root>`、`<container>`），不写任何单机事实。

## 1. 这次迁移是什么（以及不是什么）

- **一次性**：一个维护窗口，由宿主机 agent 执行。**没有多阶段兼容窗口，也没有别名表**——窗口结束后，
  旧的仅-cwd 建会话入口与旧目录名深链直接退役（§12）。
- **它做的**：为注册表之前的旧目录建 `applications` 行、把目录改名为应用短 ID、重指全部存量 cwd、
  回填会话主体，然后上 contract 阶段约束并重建端口/路由。
- **它退役的东西**（§8.5，无兼容窗口）：`GET /api/dirs` 回 `410`，注册表改从 `/api/applications` 读；
  `POST /api/sessions` 只接受 `(subject_type, subject_id, mode)`——不再收 cwd，也不再自动建目录；
  在 `<user-space-root>/*/projects` 下手工建目录不再是受支持的路径；左上角目录下拉框移除，
  书架就是落地页。
- **它不做的**：不动目录内的仓库内容；不凭空造 git（非 git 目录继续非 git，只是以 `playground` 形状的
  行入驻，日后由属主养大）；不删任何东西（§3.1：只有管理员显式硬删才删应用目录，离职清理保留）。

## 1.1 注册步怎么触发

用户面上的主路径是书架上的「**扫描磁盘并创建书架**」按钮（`POST /api/applications/scan`）：
切换后空下来的书架直接从界面录入，全程不涉及手工建目录。下面的编号序列是它的等价执行（也是
runner 停下期间唯一可用的路径）；§3 的扫描器是它的只读预演。

## 2. 一次性序列（expand → backfill → contract）

迁移按「**约束绝不早于其数据**」拆分：

1. **停**runner，确保零活跃 run（窗口内没有会话写入）。
2. **备份**：平台库 dump（`<platform-db>`）+ `<user-space-root>` / `<user-space-root>/*/projects`
   的清单快照（记名字，不记内容）。
3. **expand 阶段**——只做加法迁移（新表、可空列、索引；未回填的列不加 NOT NULL / CHECK / FK / 唯一）。
   （application-shelf 切片 0–10 的功能迁移已各自落过 expand，这里只复核已应用。）
4. **扫描并注册**——书架扫描（`POST /api/applications/scan`）或其脚本等价物：对每个 FDE
   `projects` 目录的每个一级目录建 `applications` 行（`display_name` = 旧目录名），`kind` 按仓库远端判
   （§8.5）：**容器侧 git-light 快照事实里有 `branch` 且 `push_state` 是 `synced` 或
   `unpushed_or_diverged` ⇒ `project`**（仓库确有它跟踪的远端），**否则 `playground`**——没有快照、
   没有分支、或 `push_state` 是 `unknown`（无远端 / 从未 fetch / detached HEAD）。含糊的事实绝不
   升为 `project`。
5. **改名**：每个旧目录改为其应用短 ID。
6. **重指存量 cwd 引用**——**全部**：`chat_sessions.cwd`、`macro_assignments.cwd`、
   `port_observations.cwd`、`git_light_snapshots.cwd`（其主键是 `(fde_id, cwd)`），以及其他任何入库 cwd。
7. **回填会话主体**，显式优先序（§12）：
   1. macro/评审会话按 `origin`/宏运行关联 ⇒ `macro`；
   2. 评审类会话按 origin ⇒ `evaluation`；
   3. 其余 cwd 能映射到已注册应用者 ⇒ `application` + `mode='writable'`；
   4. 不可映射/隐藏目录/未知 ⇒ `legacy`（只读/审计，不开可写 run）。
   `session_coach` 是附属状态，不是主体。已存在的 `kind='subagent'` 子会话**继承其
   `parent_session_id` 映射到的主体与 mode**；无映射父行的孤儿子会话归 `legacy`。
8. **contract 阶段**——另发一支迁移上 NOT NULL / CHECK / FK / 唯一约束，**只在回填核验通过之后**。
9. **端口**：**全量释放**存量端口分配、吊销旧预览票、删除旧路由、按当前注册表/认领重生成 Traefik
   定义（之后 agent 经 runner 工具重新认领）。
10. **容器**：为稳定的 `projects_ro` 挂载对既有容器做一次性重建/升级。
11. **核验**（§5），然后重开 runner。

既有会话 **ID 保持不变**；旧的 `~/projects/<旧名>` 深链在窗口后**不再支持**（§8.5 一次性切换的全部
「契约」，就记在这里）。

## 3. 预检 / dry-run

窗口之前跑只读扫描器（不写库、不改目录）：

```
node scripts/legacy-dir-migration-dryrun.mjs --root "<user-space-root>/<fde>/projects" \
  [--database-url <platform-db-连接串>] [--json]
```

它报告：

- 一级的**隐藏/工具目录**（`.…`）与绑在它们上的会话——这些进 `legacy` 主体，绝不盲改；
- **非 git 目录**（无 `.git`）——按无仓库预期的 `playground` 行入驻（有远端的仓库才会被建为 `project`）；
- **会话绑定统计**（逐目录，含子会话；需 `--database-url`，不给则 DB 段落显式标跳过）；
- **ID/名冲突**——旧目录名已撞应用短 ID 形态者、大小写折叠后重名者（display_name 折叠后不可辨）；
- `chat_sessions.cwd` **之外的引用面**（`macro_assignments`、`port_observations`、
  `git_light_snapshots`）与**不可映射**会话清单及其保留/回滚策略（保留为 `legacy`）。

先按报告处置（清理游离工具目录、记下落冲突名），再进窗口。

## 4. 备份、回滚、崩溃恢复

- **备份**（第 2 步）就是回滚锚点：恢复库 dump，按目录名清单把目录改回旧名。改名映射表
  （`旧名 → app id`）必须在第一次改名**之前**落盘并活过整个窗口。
- **崩溃恢复**：序列可续跑，因为每一步都有它写下的事实可查证——`display_name` 等于某旧目录名的
  `applications` 行意味着注册步已覆盖它；目录已叫 `app_…` 意味着改名已覆盖；`subject_type IS NOT
  NULL` 意味着回填已覆盖。**向前重跑，不要倒退**：把幂等的那步重做并继续，不要删半迁移的行。
  dry-run 扫描器在任意时刻都兼当「我跑到哪了」的探针。
- **contract 阶段是难以回头点**（未回填数据上约束会响亮地失败——这正是设计：§12「约束绝不早于其
  数据」）。先核验（§5）再上它。

## 5. 验收清单

- [ ] 每个旧一级目录现在都有注册行且有 `app_…` 目录；`dryrun --root` 报零个非短-ID 命名的用户目录。
- [ ] 行的 kind 符合远端规则：声明了远端的仓库都是 `project`，其余（无 `.git`、无远端、config 读不到）
      都是 `playground`。
- [ ] 零条存量 cwd 仍指旧目录名（重跑扫描器引用面段：除被接受的 `legacy` 集合外无 unmappable）。
- [ ] 会话主体计数与回填计划相符：`SELECT subject_type, count(*) FROM chat_sessions GROUP BY 1`——
      无非预期 NULL 残留，子会话与父主体一致。
- [ ] contract 迁移干净落地（约束全在）。
- [ ] 窗口前的端口分配行已清空；Traefik 定义按认领重生成；重新认领的端口预览可路由。
- [ ] 抽一条旧会话按其映射主体可打开（ID 未变）；被接受的 `legacy` 会话只读可开（无可写 run）。
- [ ] 重建容器上 `projects_ro` 挂载就位（主管只读会话可派生）。
- [ ] 重跑 dry-run 扫描器：干净。

## 6. 不可映射项的保留/回滚策略

不可映射的会话与隐藏/工具目录**保留，不删**：会话拿 `legacy` 主体（只读、可审计），隐藏目录不注册、
留在注册表之外（它们从来不是应用）。日后想撤销某个被接受的条目 = 属主手动注册新应用并把文件挪进去；
迁移刻意不做任何猜测。
