# 测试与验收契约（testing.md）

> **语言：** [English](testing.md) · 简体中文

> 状态：**契约基线（补齐「阻塞 P1 交付的 D5 缺口」）**
> 依据：全局约定 [`~/projects/AGENTS.md`](../../../projects/AGENTS.md) §2.2/§2.3/§3.2（下文简称「global §x」）、[`fde-platform.md`](design/fde-platform.md)（总规格，「spec §x」）、[`topology.md`](design/topology.md)（H-B 拓扑的唯一事实来源，「topology §x」）、[`user-space.md`](design/user-space.md)（用户空间物化契约，「user-space §x」）、[`deploy-contract.md`](design/deploy-contract.md)（P1 部署契约，「deploy §x」）、[`runner-integration.md`](design/runner-integration.md)（容器内进程模型，「runner §x」）、[`portal.md`](api/portal.md)（portal API 契约，「portal §x」）、[`schema.sql`](data/schema.sql) + [`model.md`](data/model.md)（数据模型，「schema.sql §x」/「model §x」）、[`env.md`](env.md)（部署参数，「env §x」）。
>
> **本文只定义「测什么、怎么测、什么算通过」的契约，以及可执行的验收计划；不写实现代码。** 每条命令都能在本地机器上执行（Node 22/24、`~/.dotnet`、python venv、直连 docker —— 本地 docker-group 的怪癖在冷层 —— 以及经 `postgres:16` 镜像跑 psql）；没有伪命令。对任何涉及「目标环境事实」的安全回归用例，本文区分「本地开发可跑」与「必须在真实目标环境机器上跑」两层，以避免假通过。
>
> 全局约定（global §3.2）：**语法/编译底线 → 单元测试全绿 → 浏览器验证（Playwright 截图 → vision 读图）**。本地机器没有真实浏览器，因此浏览器验证使用 Playwright MCP（global §2.2）+ vision MCP（global §2.3）。

---

## 0. 三条不变量（验收红线，先读）

最终验收判定看仓库 [`README.md`](../README.md) 里的三条不变量是否成立。任何只验证实现细节、没有守住这三条的测试，都不算通过：

1. **容器是信任边界**：FDE 容器不发布端口、不挂载 `docker.sock`、不持有平台密钥。
2. **Ingress 是唯一路径**：任何「不经过 Traefik 就能到达」的路由都是 bug。
3. **DB 是状态的唯一事实来源**：容器是 cattle，重建后必须能从 DB + volumes 恢复。

每条必测项（§3）都标注它守护哪条不变量。

---

## 1. 测试分层与命令表

### 1.1 分层总览

| 层 | 目标 | 运行位置 | 命令（本地可执行） | 预期耗时 | 判定标准 |
|---|---|---|---|---|---|
| **语法/编译底线** | 每次改动都查，零依赖 | 宿主 Node 22/24 | `node --check <file>`（JS）；`~/.dotnet/dotnet build`（.NET —— 当前项目没有 .NET 代码，仅占位） | <1s/文件 | 退出码 0，无输出 |
| **单元测试** | 纯逻辑：seq 分配、幂等键、hostname 语法、revision CAS、manifest 校验、exposure 矩阵判定 | 宿主，`node --test` | `npm test`（仓库 AGENTS.md §4）；用到 `await using` 的测试加 Node 24：`PATH=~/.local/node24/bin:$PATH npm test` | 秒级 | 全绿（退出码 0），0 failed |
| **卫生门禁（临时目录）** | 本次跑的测试不得在 `/tmp` 下留下新的夹具残留 | 宿主 Node | `npm run check:tmp-hygiene`（跑测试之前先 `node scripts/check-tmp-hygiene.mjs snapshot`） | 秒级 | 退出码 0 = 本次 0 新增；1 = 有新残留（消息点名前缀）或没有基线；2 = 前缀清单为空（门禁失明） |
| **集成测试** | 真实 Postgres + 临时 docker 网络 + 伪造 FDE 容器，验证 DB 约束 / 路由 / 物化 / lease | 宿主 + 一个临时 `postgres:16` 容器 | §2.2 的临时栈命令 | 分钟级 | 每条断言有明确的退出码 / 输出匹配 |
| **端到端（e2e）** | 在真机上走完整「登录 → 建项目 → 对话 → 工具卡片 → 停止」 | 本地 docker compose 平台栈 + Playwright MCP | §1.4 P1 验收清单 + §3.7 浏览器流程 | 数十分钟 | 截图 + vision 读图确认 + 关键断言通过 |
| **安全回归** | 网络隔离 / 认证 / 凭据红线，**必须在真机上** | 目标环境（部分可在本地开发环境跑，见 §3.1） | §3.1/§3.2 的命令 | 分钟级 | 逐项对照 topology §6.1 验收矩阵 |

> **当前仓库现状（前置条件，B8）**：`portal/`、`runner/`、`deploy/` 已落地（含 `package.json`）。§1 里的代码类命令（`npm test`、`node --check <file>`）现在就能跑；本文的命令随实现演进，所以**以仓库现状为准**。
> 单元测试条数会随开发漂移，**不要把它当验收依据** —— 只看退出码和 failed 数。2026-10-08 快照：根 `npm test` **731 项 / 730 通过 / 1 跳过**，`runner/` **126 全绿**，`portal/frontend/` **302 全绿**（+ `vue-tsc`）。

### 1.2 分层命令与判定

#### 1.2.1 语法/编译底线

```bash
# 每个改动的 JS 文件（变量是占位符；实现落地后换成真实路径）
PORTAL_JS="portal/src/foo.js"   # ⚠️ 模板占位：文件还不存在，落地后换成真实改动过的文件
RUNNER_JS="runner/src/bar.js"   # 同上
node --check "$PORTAL_JS"
node --check "$RUNNER_JS"
# 预期：退出码 0，无 stderr/stdout
```

判定标准：`node --check` 对零依赖的 Node ESM 文件只做语法校验；任何语法错误 → 立即修，不带入下一步（全局 §3.2 的底线）。
