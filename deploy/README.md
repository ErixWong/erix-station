# deploy/ — 本地开发栈

> **Language:** English · [简体中文](README.zh.md)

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
# 重置（删除数据卷 /docker/station-db/ 内容，慎重）
docker compose --env-file deploy/.env -f deploy/docker-compose.yml down -v
```

## 说明

- 开发期 `COOKIE_PROFILE=dev-http` → cookie 名 `fde_session_dev`、无 `Secure`（仅本机 HTTP 联调；部署配置必须 `prod`）。
- 默认开发栈包含 edge/portal/db 与 `station-docker-proxy`；`station-litellm` 需显式启用 profile（`--profile litellm`）。
- **LiteLLM 是唯一 LLM 网关**（LLM 路由只发单一 `llm-gateway` service，上游 = `station-litellm`）；集成 e2e 通过管理台 API 创建 LiteLLM mock model 并验证白名单。新建 DB 数据目录时 `01-litellm.sh` 按 `deploy/.env` 的 `LITELLM_DB_PASSWORD` 创建专用角色和数据库。启动及模型管理见 [`litellm/README.md`](litellm/README.md) 与项目 `AGENTS.md` §4.2。
