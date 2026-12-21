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

## 把旧的用户空间迁进 `/docker/fde-station`（issue #1197 / #1216）

`deploy/migrate-userspace-to-docker.sh` 把 #1216 之前的用户空间与 artifacts 迁到新的 `/docker/fde-station` 根。迁移源有**两个**，并列迁移：

| 布局 | users | artifacts |
|---|---|---|
| pre-#1197（`/srv/erix`） | `/srv/erix/users/<fde>` | `/srv/erix/artifacts/*` |
| #1197（`/docker/station-*`，main 的缺省） | `/docker/fde-<fde>`（剥掉 `fde-` 前缀） | `/docker/station-portal/artifacts/*` |
| → **目标** | `/docker/fde-station/users/<fde>` | `/docker/fde-station/portal/artifacts/*` |

目标目录名的唯一真值是 `portal/shared/user-space-dir.js`（`userSpaceDir(root, fdeName)` = `<root>/<fde_name>`——#1216 起宿主目录就用 FDE 本名，`fde-` 前缀只再标记容器名/网络名），脚本沿用同一口径。

脚本是**两阶段**的：阶段一只读地扫完两个源（userspace + artifacts）、生成计划与撞名清单，不写任何东西；阶段二只有 `--execute` 且闸门通过后才按计划落盘。**任何 exit 3 都发生在任何写入之前。** 撞名两种，处置不同：
- **跨源撞名**（两个不同的源映射到**同一个目标**，`/srv/erix/users/alice` 与 `/docker/fde-alice` 同时存在）：**永远拒绝（退出码 3）**，`--allow-existing` **不能**放行（脚本不猜哪份对，人工先挪开一份再跑）。
- **目标已存在**：未给 `--allow-existing` ⇒ exit 3（dry-run 与 `--execute` 同，写入之前退出）；给了 `--allow-existing` ⇒ 这些项从计划里剔除（跳过），其余照跑。

三态（只有退出码是契约）：
- **dry-run（默认，或 `--dry-run`）**：只打印计划 + 撞名清单；**不修改迁移源与目标数据**（唯一的磁盘动作是在 `/tmp` 建一个枚举用的临时文件、随即删掉）。有撞名且未给 `--allow-existing` 时它**也** exit `3`，可当闸门用。
- **execute（`--execute`，别名 `--apply`）**：阶段二按计划落盘。同设备用 `mv`；跨设备（用 `stat -c %d` 比较最近的已存在祖先判出）走 `cp -a` + `verify_copy` 校验（逐文件 `cmp` 内容比对 + 符号链接指向校验 + 条目计数）后才 `rm` 源。保属主 / `0770` 需要 root。绝不 `chmod -R`。
- **allow-existing（`--allow-existing`）**：对 dry-run **与** `--execute` 都生效；只把「目标已存在」的项从计划里剔除（跳过）；跨源撞名仍 exit `3`，不因它放行。

退出码：`0` 正常 · `2` 未知参数 · `3` 撞名（跨源：一律；目标已存在：未给 `--allow-existing`）——**尚未写入任何东西** · `4` 非法名段 · `5` `cp -a` 校验失败（保留源、不删）。

⚠ **脚本实际扫的范围**（别指望更多）：脚本读目标根 `/docker/fde-station/users`（用于下面的纯提示清单）加上上面那两个源布局——`/docker` 下只认**名为 `fde-*`（`fde-station` 除外）且看起来像工位**的子目录为源：目录下至少有 `home` / `projects` / `cache` 之一（**且必须是目录**）（`looks_like_workstation_dir`；`fde-` 是约定保留给工位的前缀）。名字是 `fde-*` 但不具工位结构的，列入**跳过（不像工位：缺 home/projects/cache）**清单、绝不搬。撞名指「目标已存在」或「两个源指向同一目标」——脚本从不猜哪边对。仍留在目标根里的旧 D8 期残留**只列出来做提示**：脚本不删任何东西，也**不要据此去清理**（迁移成功后，每一个合法迁入的工位都满足同一个条件）。旧 `/docker` 根下其它位置（不属于上面那两个源）的残留本脚本压根不扫——如果还留在那儿，需人工处理，不归本脚本。

辅助：`--map-name <fde>` 打印 `/docker/fde-station/users/<fde>`；`--map-legacy-name fde-<fde>` 对 #1197 布局目录名做同一映射（两者均为纯函数，不碰文件系统）；`--self-test` 在 `mktemp -d` 里自测映射 + 撞名 + 计划闸门逻辑 + 工位判据（绝不碰 `/docker` 或 `/srv`）。切片 CI 不执行本脚本（宿主迁移需 root），CI 只跑 `bash -n` + `--self-test` + `--map-name`。

### 从 #1197 布局升级（已上过 `/docker/station-*` 布局的站）

`/docker/station-db` 与 `/docker/station-edge/{dynamic,firewall}` **不由脚本搬**（要停栈，且它们是宿主基础设施目录、不是逐 FDE 的状态）。人工按下面顺序做：

```bash
# 1) 停栈
docker compose --env-file deploy/.env -f deploy/docker-compose.yml down

# 2) 搬宿主基础设施目录
#    先显式前置检查：目标已存在时 `mv` 会把源搬进目标**里面**（compose 仍挂目标本身 ⇒ 起空库），
#    所以见到就停、人工处理。`mv -T` 把目标当普通路径、不会把源**嵌套**进已有目录；
#    但它**不是** no-clobber 保证（目标若被并发创建仍可能被覆盖）——所以下面这道前置检查是必需的。
#    检查行同时覆盖悬空 symlink（`-L`）：`-e` 对悬空链接为假，但这样的目标依旧会被 `mv -T` 拦下/覆盖。
for d in /docker/fde-station/db /docker/fde-station/edge/dynamic /docker/fde-station/edge/firewall; do
  if [ -e "$d" ] || [ -L "$d" ]; then echo "STOP: 目标已存在（或为悬空链接），先人工处理：$d"; exit 1; fi
done
mkdir -p /docker/fde-station/edge
mv -T /docker/station-db           /docker/fde-station/db
mv -T /docker/station-edge/dynamic /docker/fde-station/edge/dynamic
mv -T /docker/station-edge/firewall /docker/fde-station/edge/firewall

# 3) 迁用户空间 + artifacts（先干跑，再 --execute）
deploy/migrate-userspace-to-docker.sh --dry-run
deploy/migrate-userspace-to-docker.sh --execute        # 只有看过撞名清单后才加 --allow-existing（它不会放行跨源撞名）

# 4) 用新 compose 起栈
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d

# 5) 重建 FDE 容器（它们的挂载现在指向新根）
```

顺序要紧：Postgres 必须在**新 compose 启动之前**搬完（否则它会在新目录里初始化一个空库）；FDE 容器必须在搬完之后**重建**（否则它们还挂着旧路径，看不到 `users/<fde_name>`）。
