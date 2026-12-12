# FDE Station（`erix-station`）

> **语言：** [English](README.md) · 简体中文

FDE Station 是给 FDE（Forward Deployed Engineer，本平台的使用者）用的开发工位平台（host platform）。
平台为每名 FDE 提供一台隔离容器作为独立工作环境，容器内运行 erix-agent；会话界面、端口预览与
管理入口统一经平台边缘（Traefik）对外提供。

**职责边界**：`erix-agent` 是执行引擎（headless agent runtime）；`erix-station` 是宿主平台 ——
身份与工位编排、运行调度、访问控制、状态持久化、用量计量。术语（**run** = 一次 agent 任务；
**preview** = FDE 容器内暴露到其浏览器的 dev server）在 [`docs/charts.zh.md`](docs/charts.zh.md)
里定义一次，其余文档一律沿用同一套说法。

## 项目状态

- **发布版本以 `package.json` 的 `version` 为准** —— 别把它手抄进文档（每次发布都会漂）。
  现读：`node -p "require('./package.json').version"`。容器镜像由 GitHub Actions 构建并发布到
  GHCR（`.github/workflows/release.yml`）。
- **能力现状以 GitHub issue / PR 为本仓唯一真相源**；设计分期见
  [`docs/design/fde-platform.md`](docs/design/fde-platform.md) §15。
- 测试基线见 [`docs/ops/ci-release.md`](docs/ops/ci-release.md)。用例数量随开发漂移，
  验收只认退出码与失败数，不以条数为依据。

## 仓库结构

顶层恰好是 `.github/ deploy/ docs/ portal/ runner/ scripts/ test/` 加上根文件
（`README.md`、`README.zh.md`、`AGENTS.md`、`package.json`、`package-lock.json`、`.dockerignore`、
`.gitignore`、`.mcp.json`）。

| 路径 | 内容 |
|---|---|
| `docs/` | 文档地图（中文 [`docs/README.zh.md`](docs/README.zh.md)）：设计规格、API/数据契约、运维手册 |
| `portal/` | 管理平台服务：用户面 API、内部 API、LLM 网关的薄代理；`portal/frontend/` 为 Vue 3 SPA |
| `runner/` | 容器内 agent worker（agentd + worker），经 erix-agent 的 `runToolLoop` 执行任务 |
| `deploy/` | Compose 编排、Traefik 静态/动态配置、FDE 容器模板、数据库迁移（`deploy/migrations/`） |
| `deploy/db-init/` | 首次启动的数据库脚本：`00-init.sh`（平台角色与库）、`01-litellm.sh`（LiteLLM 专用角色与库） |
| `scripts/` | 文档与配置一致性闸（热层字节预算、仓库可公开性、文档↔实现比对、文档地图登记、语言配对、审计覆盖等） |
| `test/` | 仓库级闸测试（文档闸、部署面默认值、仓库卫生）；**产品 e2e 在 `portal/integration/`** |
| `.github/` | CI 与发布工作流（`.github/workflows/release.yml`） |

## 三条不变式

1. **容器是信任边界**：FDE 容器不 publish 端口、不挂载 `docker.sock`、不持有平台密钥。
2. **ingress 是唯一的路**：所有外部访问都经 Traefik，认证在边缘完成，应用自身不感知这件事。
   任何「绕过 Traefik 也照样能访问」的设计都是 bug。
3. **DB 是状态的真相**：会话、transcript、端口分配与用量都落中心数据库。容器是牲口 ——
   重建之后状态必须能从数据库加卷恢复出来。

## 架构要点

下面的能力清单只到门面级：每条一行，再加一个指针。指针才是规格所在，本文件刻意不复述它。

- **入口**：Traefik 单入口 + 泛域名；用户面与管理台分属不同 host 与不同入口。
- **portal**：Node.js（>= 22，零框架 `node:http`）+ PostgreSQL；提供用户面 API、内部 API 与
  LLM 网关薄代理。
- **前端**：Vue 3 + TypeScript + Vite + Pinia；构建产物由 portal 托管。
- **runner**：FDE 容器内的 agentd 与 worker 经 erix-agent 的 `runToolLoop` 执行任务，
  通过内部 API 与 portal 交换租约、心跳与事件。
- **LLM**：出网一律经自托管的 LiteLLM 网关；模型目录与上游凭据都在 LiteLLM 数据库里
  （[`deploy/litellm/README.md`](deploy/litellm/README.md)）。
- **部署**：Docker Compose + Traefik；平台与工位容器按
  [`docs/design/deploy-contract.md`](docs/design/deploy-contract.md) 固定网络与挂载面。
- **能力面**（每个指针各自 owning 自己的规格）：
  - 事件平台与宏 —— [`docs/design/event-platform/`](docs/design/event-platform/README.md)
  - 进度教练 —— [`docs/design/coach.md`](docs/design/coach.md)
  - 能力市场与技能编写 —— [`docs/design/capability-market.md`](docs/design/capability-market.md)、[`docs/design/skill-authoring.md`](docs/design/skill-authoring.md)
  - MCP 通道 —— [`docs/design/mcp-integration.md`](docs/design/mcp-integration.md)
  - 管理台审计 —— [`docs/design/admin-audit.md`](docs/design/admin-audit.md)
  - 宿主资源监控 —— [`docs/ops/system-metrics.md`](docs/ops/system-metrics.md)
  - 会话账本与上下文折叠 —— [`docs/design/conversation-state.md`](docs/design/conversation-state.md)
  - TLS 资产、端口分配与预览反代 —— [`docs/design/topology.md`](docs/design/topology.md)、[`docs/deploy/edge-routing.md`](docs/deploy/edge-routing.md)
  - git 凭据代铸 —— [`docs/design/user-space.md`](docs/design/user-space.md)
  - LLM 网关薄代理 —— 见上面 portal 那一行，以及 [`docs/api/portal.md`](docs/api/portal.md)

## 开发与验证

| 命令 | 用途 |
|---|---|
| `npm test` | 根门禁。组成写在下面 |
| `npm run check:frontend` | 前端整条门禁一条命令搞定：typecheck + vitest |
| `npm run check:doc-impl` | 文档 ↔ 实现比对（端口、路由、枚举、迁移） |
| `npm run check:doc-portable` | 仓库可公开性：不许残留本机/内网坐标 |
| `npm run check:doc-map` | 每份 tracked `*.md` 必须在 [`docs/README.md`](docs/README.md) 登记 |
| `npm run check:doc-lang-pairs` | 白名单内的英文文档必须有它的 `*.zh.md` 镜像，且两条语言切换行互相点名 |
| `npm run check:agents-hotlayer` | `AGENTS.md` 热层字节预算 |
| `npm run check:audit-coverage` | 管理台变更/审计覆盖 |
| `npm run check:integration-syntax` | e2e 脚本语法检查（不需要装依赖） |
| `npm run check:ci-legs` | 必须真跑的几条腿。需要 `TEST_DATABASE_URL`；没注入时它打 `SKIP-GATE …` 并以非零退出 —— **那是「没跑」，不是通过** |
| `npm run check:tmp-hygiene` | 临时文件的仓库卫生 |
| `node --check <file>` | 单个文件语法检查（无需装依赖） |
| `docker compose -f deploy/docker-compose.yml up -d` | 本地起平台栈（见下面那条说明） |

**`npm test` 实际跑什么**（全部本地，不需要起栈）：

```
node --test                                   # 递归覆盖 test/、portal/test/、runner/test/
node scripts/check-integration-syntax.mjs
node scripts/check-audit-coverage.mjs
node scripts/check-doc-map.mjs
node scripts/check-doc-lang-pairs.mjs
node portal/integration/isolation-negative.mjs --strict
```

最后那条是把隔离腿打在**假 docker** 上的 —— 纯本地，不需要跑着的栈。测试分层、隔离约定与
验收口径见 [`docs/testing.md`](docs/testing.md)。

**真机 e2e 在 `portal/integration/`**，入口是 `npm run test:integration:*` 这组脚本：
`test:integration:pure`（不需要凭据）、`test:integration`（WP2a）、`test:integration:wp3a`、
`test:integration:wp3b`、`test:integration:wp4`（纯 docker 的验收腿）、`test:integration:wp5`、
`test:integration:wp6`、`test:integration:version`、`test:integration:seat`、
`test:integration:llm-usage`、`test:integration:user-usage`、`test:integration:locale`、
`test:integration:login-case`、`test:integration:admin-ui`、`test:integration:db`、
`test:integration:prompts`、`test:integration:prompts-ui`。哪几条要数据库、哪几条要整套栈：
见 [`docs/ops/ci-release.md`](docs/ops/ci-release.md) 与 [`docs/testing.md`](docs/testing.md)。

**compose 有三个没有默认值的必填变量** —— `deploy/docker-compose.yml` 里写的是 `${VAR:?}`，
所以缺值会当场失败，而不是悄悄起一个错的东西：`FDE_IMAGE`、`STATION_PORTAL_IMAGE`、
`STATION_DOCKER_PROXY_IMAGE`。LLM 网关是 opt-in 的，只有加 `--profile litellm` 才起
（[`deploy/litellm/README.md`](deploy/litellm/README.md)）。参数全量清单：[`docs/env.md`](docs/env.md)。

## 相关文档

- 文档地图（实现者入口）：[`docs/README.zh.md`](docs/README.zh.md)
- 主规格：[`docs/design/fde-platform.md`](docs/design/fde-platform.md)
- 设计原理与被否决方案：[`docs/design/principles.md`](docs/design/principles.md)
- 部署契约：[`docs/design/deploy-contract.md`](docs/design/deploy-contract.md)
- 部署参数清单：[`docs/env.md`](docs/env.md)
- 项目开发规则：[`AGENTS.md`](AGENTS.md)
- 怎么贡献（装依赖、哪条闸证明什么、分支/PR 流程）：[`CONTRIBUTING.md`](CONTRIBUTING.md)
- 安全策略与私下报告渠道：[`SECURITY.md`](SECURITY.md)
- 上游引擎：[erix-agent](https://github.com/ErixWong/erix-agent)

## 许可

以 **Apache License 2.0** 发布；全文见 [`LICENSE`](LICENSE)，`package.json` 的 `license` 字段与之一致。
Copyright 2026 Eric Wang。

发现越过了信任边界的问题？请私下报告——渠道与范围口径见 [`SECURITY.md`](SECURITY.md)。
