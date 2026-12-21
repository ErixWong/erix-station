# deploy/ — 本地开发栈

> **语言：** [English](README.md) · 简体中文

P1 walking skeleton 的本地开发栈：`station-db`（Postgres）+ `station-portal`（自构建 Node 服务）+ `station-edge`（Traefik，host 网络）。

> 依据：[`docs/design/deploy-contract.md`](../docs/design/deploy-contract.md) §2、[`docs/env.md`](../docs/env.md) §0（开发期参数）。
> 本机 docker 组 quirk 与绕过命令见冷层 `~/projects/docs/station-dev-machine.md`（源 pi-tools，自托管，不在公网）；非本机直接 `docker <cmd>`。

## 端口与本机避让（env §0）

| 用途 | 开发期端口 |
|---|---|
| Traefik `web` | `127.0.0.1:8090` |
| Traefik `websecure` | `127.0.0.1:8443` |
| portal（宿主回环发布，容器内固定 8080） | `127.0.0.1:18080` |
| `backend` 子网 | `172.32.0.0/24`（本机该网段已被其他容器占用） |

本机 8080/443/5432 已被占用，故按 env §0 用上述开发期端口；换机器先 `ss -tlnp` 自查。

## 启动

```bash
# 1) 生成本地 .env（不入库）
cp deploy/.env.example deploy/.env
#   ⚠ 三根自构建镜像引用（STATION_PORTAL_IMAGE / STATION_DOCKER_PROXY_IMAGE / FDE_IMAGE）在
#   模板里**留空**，compose 对它们是 `${VAR:?}` 缺值即拒（#643）：填了才起得来。
#   本地构建就填 tag 形态：portal/proxy 写 `…:local`，FDE 写 `traefik/whoami`（或自建 `…fde:local`）。
#   部署/发布按 `docs/ops/ci-release.md` §4 pin digest。
# 2) 起栈（构建 portal 镜像 + 拉起三容器）
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build
# 3) 观察状态
docker compose --env-file deploy/.env -f deploy/docker-compose.yml ps
```

就绪后：

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18080/healthz   # 期望 200
```

## 建本地 admin（bootstrap）

```bash
# 容器内执行（自动先跑迁移）
docker exec -i station-portal node portal/src/cli.js bootstrap-admin --login admin --password <临时口令>
```

## 停止 / 重置

```bash
# 停止（保留数据卷）
docker compose --env-file deploy/.env -f deploy/docker-compose.yml down
# 重置（删除数据卷 /docker/fde-station/db/ 内容，慎重）
docker compose --env-file deploy/.env -f deploy/docker-compose.yml down -v
```

## 说明

- 开发期 `COOKIE_PROFILE=dev-http` → cookie 名 `fde_session_dev`、无 `Secure`（仅本机 HTTP 联调；部署配置必须 `prod`）。
- 默认开发栈包含 edge/portal/db 与 `station-docker-proxy`；`station-litellm` 需显式启用 profile（`--profile litellm`）。
- **LiteLLM 是唯一 LLM 网关**（LLM 路由只发单一 `llm-gateway` service，上游 = `station-litellm`）；集成 e2e 通过管理台 API 创建 LiteLLM mock model 并验证白名单。新建 DB 数据目录时 `01-litellm.sh` 按 `deploy/.env` 的 `LITELLM_DB_PASSWORD` 创建专用角色和数据库。启动及模型管理见 [`litellm/README.md`](litellm/README.md) 与项目 `AGENTS.md` §4.2。

## 把旧的 `/srv` 用户空间迁进 `/docker/fde-station`（issue #1197 / #1216）

`deploy/migrate-userspace-to-docker.sh` 把 #1197 之前的用户空间与 artifacts 迁到新的 `/docker/fde-station` 根：`/srv/erix/users/<fde>` → `/docker/fde-station/users/<fde>`、`/srv/erix/artifacts/*` → `/docker/fde-station/portal/artifacts/*`。目标目录名的唯一真值是 `portal/shared/user-space-dir.js`（`userSpaceDir(root, fdeName)` = `<root>/<fde_name>`——#1216 起宿主目录就用 FDE 本名，`fde-` 前缀只再标记容器名/网络名），脚本沿用同一口径。

三态（只有退出码是契约）：
- **dry-run（默认，或 `--dry-run`）**：只打印计划 + 撞名清单；绝不 `mv` / `cp` / `rm` / `chmod` / `mkdir`。退出 `0`。
- **execute（`--execute`，别名 `--apply`）**：真正落盘。同设备用 `mv`；跨设备（用 `stat -c %d` 比较最近的已存在祖先判出）走 `cp -a` + 校验（文件数 + `du -sb`）后才 `rm` 源。保属主 / `0770` 需要 root。绝不 `chmod -R`。
- **allow-existing（`--allow-existing`，只对 `--execute` 有意义）**：目标已存在时跳过而非拒绝。

退出码：`0` 正常 · `2` 未知参数 · `3` 目标已存在且未给 `--allow-existing` · `4` 非法名段 · `5` `cp -a` 校验失败（保留源、不删）。

⚠ **#1197 本机硬事实**：参考宿主的 `/docker` 根下已有旧 D8 残留（24 个：`fde-check01`、`fde-c4a`、`fde-prov-*`、`fde-e2eopr-<hex>`，内含 `work/`）。新形态下 `workspaceExists()` 会把它们当成真实工位，所以脚本把每个「目标已存在」列成**撞名项**并拒绝（退出码 3）——只有 `--allow-existing` 才继续。务必先干跑并核对那份清单。

辅助：`--map-name <fde>` 打印 `/docker/fde-station/users/<fde>`（纯函数，不碰文件系统）；`--self-test` 在 `mktemp -d` 里自测映射与撞名判定（绝不碰 `/docker` 或 `/srv`）。切片 CI 不执行本脚本（宿主迁移需 root），CI 只跑 `bash -n` + `--self-test` + `--map-name`。
