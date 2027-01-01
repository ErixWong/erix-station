# P1 部署契约（deploy-contract.md）

> **语言：** [English](deploy-contract.md) · 简体中文

> 状态：**契约基线（补齐「没有足够信息生成可运行的 P1 compose」的阻断缺口）**
> 依据：[`fde-platform.md`](fde-platform.md)（主规格，下称「规格 §x」）、[`topology.md`](topology.md)（H-B 网络与访问拓扑单一事实来源，下称「topology §x」）、[`principles.md`](principles.md)（原理）、[`user-space.md`](user-space.md)（用户空间物化契约）、[`runner-integration.md`](runner-integration.md)（容器内进程模型）、[`../env.md`](../env.md)（部署参数，下称「env §x」）、[`../data/model.md`](../data/model.md)（数据模型，下称「model §x」）。
>
> **本文只定义「部署契约」**：服务清单、compose 字段、DB 迁移、Traefik 配置、防火墙应用方式、socket 策略、FDE 容器创建参数、P1 范围、readiness 语义。**不写实现代码**——字段级契约为实现者提供「可直接照做、无需再拍板」的部署事实；`deploy/` 下的 compose/traefik 模板/迁移文件按本文生成。
>
> **环境取值纪律**：本文所有域名/路径/版本/端口一律引用 [`../env.md`](../env.md) 的变量（`BASE_DOMAIN` / `PORTAL_HOST` / `DATA_ROOT` / `USER_SPACE_ROOT` / 镜像 pin 等）；env.md 没有的先补 env.md 再引用（[`../README.md`](../README.md) §四 写作纪律 3）。未决项按 `principles.md §4` 倾向写 + 标注 `⚠️ 待决策者确认`。

---

## 0. 阅读前提与不变式

三条不变式（[`../../README.md`](../../README.md)）贯穿本文：

1. **容器是信任边界**：FDE 容器不 publish 端口、不挂 `docker.sock`、不持有平台密钥。
2. **ingress 是唯一的路**：一切对外访问经 Traefik，认证在边缘。
3. **DB 是状态的真相**：容器是牲口，重建后从 DB + 卷恢复。

已定架构决策（规格附录 A D1~D10 + topology D-1~D-10）**本文不重定、只落地**：Traefik host 网络独占 80/443（`--api=false`）、portal `backend` 网络 publish 仅回环、station-db 仅 `backend`、每 FDE 独立 `/29`、FDE 容器零 LLM 凭据、internal API 经 Traefik、文件投递走 portal 直写 bind mount、reconciler 声明式收敛。

---

## 1. 服务清单（镜像 pin / command / 运行用户 / restart）

> 镜像取值见 env §10；**生产部署对每个镜像最终以不可变引用锁定（issue #27 双轨两形态：① repo digest `image@sha256:…`；② image ID `sha256:<imageId>`，目标机本地 build 时 RepoDigests 为空），禁止浮动 tag**（`latest` / 裸 `:16` / 裸 `:v3`）。P1 开发期可暂用 `<major>.<minor>` 类 tag 并记录 resolved digest。
>
> **运行时强制范围（审计 #34 F-E）**：portal 启动时 fail-closed 校验的**只有 `FDE_IMAGE`**（`portal/src/config.js` F12，双轨两形态）。`PORTAL_IMAGE` / `POSTGRES_IMAGE` / `TRAEFIK_IMAGE` / `STATION_DOCKER_PROXY_IMAGE` 经 compose 变量注入，portal 进程内看不到其实际引用 → **不属运行时校验范围，由部署流程保证**；F12 本身是**形态门**（三类前缀 + 严格 `@sha256:<64hex>` 后缀），不做 docker reference 语法完备校验——引用合法性最终由 Docker 裁决（审计 #34 F-D）（部署记录留存 `docker inspect` 解析出的 digest，见 env 附录 B / runbook）。
>
> **compose 层的缺值闸门（#643）**：`STATION_PORTAL_IMAGE` / `STATION_DOCKER_PROXY_IMAGE` / `FDE_IMAGE`（后者同时填 proxy 的 `IMAGE_ALLOWLIST`）在 compose 里写 `${VAR:?}`，
> **无缺省值**：没给值或给空值 ⇒ `up -d` 直接非零退出并点名变量。分层不重叠：compose 拦「没给」（因为 `deploy/.env` 不入库，带缺省值会静默换掉共享 dev 栈），
> F12 拦「给的形态不对」（浮 tag / 伪 sha256 尾）。钉它们的判据：`portal/test/deploy-env-defaults.test.js`（文本形态）与
> `test/deploy-compose-failclosed.test.js`（真 compose 行为）。

| 服务 | 镜像 | tag pin 要求 | command（ENTRYPOINT/CMD） | 运行用户 | restart | 部署期 |
|---|---|---|---|---|---|---|
| `station-edge`（Traefik） | `TRAEFIK_IMAGE`（官方 `traefik:v3`） | 生产 `traefik:v3.<minor>.<patch>` **再 pin digest**（env §10 ⚠️） | `traefik --configFile=/etc/traefik/traefik.yml`（静态配置见 §4） | **root**（官方镜像默认；需绑 80/443 与写 `acme.json`） | `unless-stopped` | P1 ✅ |
| `station-portal` | `PORTAL_IMAGE` —— 由 compose 变量 `STATION_PORTAL_IMAGE` 承载（`deploy/docker-compose.yml:135`）（自构建，build context `portal/`） | `erix-station/portal:<git-sha>` 不可变 tag，部署时 pin digest | `node portal/src/cli.js serve`（原生 Node，无 Web 框架；运行时依赖见 principles.md Q7） | **WP2a 起 `root`（`PORTAL_RUNTIME_UID=0`）**：materializer 需 chown 工作区（1000:1000）、写 Traefik 动态配置（600）、经 socket-proxy 调 Docker API（user-space §6.1）；compose 加固 `no-new-privileges` + `cap_drop: [ALL]`，并回加 `cap_add: [CHOWN, DAC_OVERRIDE, FOWNER, SETGID, SETUID]`（WP1 skeleton 原为 `node` 非 root，已切回） | `unless-stopped` | P1 ✅ |
| `station-db` | `POSTGRES_IMAGE`（官方 `postgres:16.15`） | 生产 `postgres:16.<patch>` **再 pin digest**（env §10 ⚠️） | 官方默认（`postgres`，容器内以 `postgres` 用户跑） | `postgres`（镜像内置） | `unless-stopped` | P1 ✅ |
| `station-docker-proxy`（自研 admission proxy） | 自构建（build context `deploy/fde-proxy/`，零依赖 Node） | `erix-station/fde-proxy:<git-sha>` 不可变 tag | `node deploy/fde-proxy/server.js` | `user: "0:1000"`（root 读 sock + gid 1000 穿越用户空间；`no-new-privileges` + `cap_drop: [ALL]` + `read_only`；**方法+路径白名单 12 条 + create 参数级校验**，见 §5.1） | `unless-stopped` | P1 ✅ |
| `station-litellm`（issue #117） | `ghcr.io/berriai/litellm:v1.103.2@sha256:f63fb81b831b170ec16851e23c36ac5bf52ef106b271406429524a2ed730bbfd` | 官方 release tag + resolved manifest digest pin | `litellm --config /app/config.yaml --port 4000` | 镜像 `nonroot` UID 65532；`LITELLM_NON_ROOT=true`、`no-new-privileges` + `cap_drop: [ALL]` | `unless-stopped` | **P1 phase 1，`litellm` profile opt-in** |
| `fde-<name>`（FDE 容器，模板化） | `FDE_IMAGE`（自构建，build context `runner/`） | `erix-station/fde:<erix-agent 版本>-<git-sha>` 不可变 tag；版本记录点 `containers.agent_version`；**B 档语言矩阵（issue #27）：Node 22 + Python3/venv/pip + gcc/g++/make + .NET SDK 8 + 10（叠加 COPY 自官方 sdk 镜像，side-by-side；默认选最高版，钉 8 用 global.json）+ Playwright/chromium（§12.4 装容器内不做 sidecar）+ gh 2.102.0 / tea 0.16.0 / glab 1.121.0；code-server 已清退（issue #71，容器唯一交互入口为 FDE 对话界面）；实测 ≈3.08GB（加 SDK 10 后，`docker image inspect .Size` = 3082044237 字节；此前 2.29GB 为 SDK 8 单版且不含 CLI 增量重测）** | `station-agentd`（`docker run --init`：docker 内置 tini 作 PID 1，entrypoint **直接** exec agentd，**不重复 `tini --`**，runner §2.3 方案 (a)） | root 启动 → **drop 到 `erix-agentd`(1001)**，fork worker 切 `erix-worker`(1002)（user-space §6.1） | `unless-stopped` | P1 ✅（单实例；多 FDE = P2） |

> **P1 `MIGRATE_ON_START=1`（compose 显式启用启动迁移）**：baseline（`schema.sql`）与 `bootstrap.sql` 由 `station-db` **首次初始化**（`deploy/db-init/00-init.sh`，超级用户，空数据目录时）完成一次；portal 在**监听端口前**以 `station_platform`（`MIGRATE_DATABASE_URL`）应用 `deploy/migrations/*.sql` 增量（现有 `0001-idempotency-keys.sql`），运行时再以 `station_portal` 提供 DML。**单实例平台（P1）下启动迁移是安全的**——advisory lock 串行化 + 每迁移单事务 + checksum 防改历史；**多实例部署必须改为外部执行迁移并禁用启动迁移**（§3.1）。
>
> **镜像预拉取**：portal **不授 IMAGES**（station-docker-proxy 路径白名单仅 containers/networks，§5.1）。FDE 镜像由**宿主在部署时预拉取**——有 registry 时 `docker pull`（pin 形态 ① `image@sha256:…`，RepoDigests 取自 push/pull 后 inspect）；**P1 目标机本地 build 时 `docker build` 后取 image ID**（`docker inspect --format '{{.Id}}'`，pin 形态 ② `sha256:<imageId>`——本地 build 无 RepoDigests，issue #27）；版本 pin 走 `containers.agent_version` + canary，规格 §14。镜像升级 = 宿主预拉/重建新不可变引用 + 重建容器，不经过 portal 的 Docker API。
>
> **LLM 网关（issue #117 phase 2）字段契约**：`station-litellm` 只接 `backend`，以官方固定版本 `v1.103.2` 运行；Compose `litellm` profile 默认关闭。LiteLLM 默认发布 `127.0.0.1:4100`（`LITELLM_HOST_PORT` 可覆盖），作为 Traefik 数据面唯一上游；管理 API 与数据面共用容器 listener，portal 仅经 `backend` 网络访问管理 API。LiteLLM 使用独立 `litellm` 数据库，模型只存 DB（无 `model_list`）；新建 station DB 数据目录时 `01-litellm.sh` 创建角色和数据库。per-FDE virtual key 的白名单由 portal 管理绑定更新，Traefik 所有 FDE 路由共用单一 `llm-gateway` service。详细配置见 [`../../deploy/litellm/README.md`](../../deploy/litellm/README.md)。

---

### 1.1 本文短名 ↔ compose 实名（一次性登记，#777 D3）

> 本文通篇用**短名**讲服务（`portal` / `traefik` / `db` / `litellm` / `agentd` / `docker-proxy`），而
> `deploy/docker-compose.yml` 里的**服务名与容器名是 `station-*` 实名**。全文改名会把 prose 搅烂且 diff 读不出改了什么
> ⇒ 只在这里登记一次。**改名对不是等价互换**：服务间 DNS 解析只认 compose 服务名（下表右列）。
>
> 现验判据（261128）：`node -e "const Y=require('yaml'),f=require('fs');console.log(Object.keys(Y.parse(f.readFileSync('deploy/docker-compose.yml','utf8')).services))"`
> ⇒ `station-db` / `station-docker-proxy` / `station-portal` / `station-litellm` / `station-edge`（**五个服务**，`backend` 是网络不是服务；
> `station-litellm` 在 `litellm` profile 后面，默认不起）。FDE 容器不在 compose 里（§6）。

| 本文短名 | compose 服务名 / 容器名 | compose 里的位置 | 备注 |
|---|---|---|---|
| `portal` | `station-portal` | `deploy/docker-compose.yml:115` | 容器名由 `STATION_PORTAL_NAME` 插值（缺省即实名，⇒ env.md §10.6 类 A） |
| `db` / `station-db` | `station-db` | `:16` | 服务间解析靠服务名（portal 的 `DATABASE_URL` 指 `station-db:5432`） |
| `traefik` / `edge` | `station-edge` | `:387` | `network_mode: host`，不接任何 docker 网络 |
| `docker-proxy` | `station-docker-proxy` | `:61` | portal 经 `tcp://station-docker-proxy:2375` 访问 |
| `litellm` | `station-litellm` | `:341` | `profiles: [litellm]`，`up -d` 不带 profile 时不存在 |
| `agentd` | **不在 compose** | —（FDE 容器主进程） | 由 portal 经 Docker API 创建（§6），容器名 `fde-<name>` |

> **另记一条不复现的账（#777 批 D 现验）**：有文档说 compose 里有个 `kkfileview` 服务而文档未提。
> 现验：`grep -rn kkfileview docs deploy` ⇒ **零命中**（compose 没有该服务，文档也没有它）⇒ 不登记不删除，只在此记账。

## 2. compose 契约（network / publish / volume / depends_on / healthcheck / env_file）

> 本节给出 P1 核心 compose 服务与开发期 helper 的字段级契约，并补充 issue #117 的可选 `station-litellm` profile；`deploy/docker-compose.yml` 按此生成。FDE 容器**不在 compose 内**（由 portal 经 Docker API 动态创建，§6）。

### 2.1 网络

| 网络 | 声明方式 | 成员 |
|---|---|---|
| `backend` | compose 顶层 `networks.backend`，`ipam.config[].subnet = 172.30.0.0/24`（**显式**，不与 FDE 池 `10.200.0.0/16`/`10.201.0.0/16` 及既有 bridge 重叠，env §5.2）；**生产取值可由 `BACKEND_SUBNET` 覆盖，须避开宿主既有网段（开发期见 env.md §0）** | `station-portal` + `station-db` + `station-docker-proxy` + `station-litellm`（issue #117 phase 1，profile opt-in） |
| `host` | Traefik `network_mode: host`（**零 docker 网络接入**，topology §2.2 D-2） | `station-edge` |

- FDE 网络 `fde-<name>` **不在 compose 内**，由 portal 经 Docker API 显式 `--subnet` 创建（§6）。
- 仅 `backend` 与 `host`；`control`/`edge` 已取消（topology §2.3）。

### 2.2 每服务字段

| 服务 | network | publish | volumes（宿主源 → 容器目标，权限） | depends_on | healthcheck | env_file |
|---|---|---|---|---|---|---|
| `station-db` | `backend` | **无**（仅 backend 内可达） | `${STATION_DB_DIR:-/docker/fde-station/db}/` → `/var/lib/postgresql/data`（RW，属主由 postgres 镜像初始化）；**首次初始化还要四条 `:ro` 挂载**（现验 compose `station-db.volumes`：`./db-init/00-init.sh`、`./db-init/01-litellm.sh`、`../docs/data/schema.sql`、`../docs/data/bootstrap.sql`；该服务总挂载 5 条 = 1 条数据目录 RW + 这 4 条 ro）；宿主端口是变量，开发期缺省 18080，⇒ env.md §0/§10） | ① 用户空间 `${ERIX_USERSPACE_ROOT_HOST:-/docker/fde-station/users}` → `/docker/fde-station/users`（RW，**同路径**，materializer 直写用户空间，user-space §2.2）；② 动态配置 `${TRAEFIK_DYNAMIC_DIR_HOST:-/docker/fde-station/edge/dynamic}` → `/etc/traefik/dynamic`（RW，**单一写方**，reconciler 写 Traefik 动态配置；生产宿主目录为 `/docker/fde-station/edge/dynamic/`，此处即 compose 缺省；开发期可覆盖到临时目录）；③ `${FIREWALL_RULES_DIR_HOST:-/docker/fde-station/edge/firewall}` → `/etc/traefik/firewall`（RW，600，reconciler 写 `rules.v4`；issue #1163 Milestone B：**已挂载**——portal reconciler `portal/src/firewall.js` 生成 `rules.v4` 写到这里；容器内路径固定 `/etc/traefik/firewall`，宿主目录经 `FIREWALL_RULES_DIR_HOST` 注入；⚠ 只挂这一子目录，**不**挂整个 `/docker/fde-station/edge`；**宿主 apply** 也已落地（`deploy/firewall/station-firewall-apply` + systemd 单元，逐台宿主安装一次 ⇒ §4.4 ⑥）；④ run 终态产物 `${ERIX_ARTIFACTS_ROOT_HOST:-/docker/fde-station/portal/artifacts}` → `/docker/fde-station/portal/artifacts`（RW，issue #64 R1：agentd 经 internal API 上传的 worktree bundle tar.gz 落盘处，runner-integration §6.6）。**不挂整个 `/docker/fde-station/edge`**（Traefik 静态配置 / `acme.json` / `logs/` 不挂给 portal）。portal 业务状态在 DB；**产物专用**的唯一持久卷（portal 另有 3 条 RW bind mount，别把这句读成「portal 只有一个卷」） = 产物卷 ④（文件产物不进 DB 大对象） | `station-db`（`condition: service_healthy`）+ `station-docker-proxy`（`condition: service_started`） | `station-portal healthcheck`（见下） | `/docker/fde-station/portal/.env.portal`（600） |
| `station-litellm` | `backend` | **`127.0.0.1:${LITELLM_HOST_PORT:-4100}:4000`**（compose `:375`，变量名带缺省，别写成常量）（loopback；迁移期临时端口） | `./litellm/config.yaml` → `/app/config.yaml`（RO） | `station-db`（`condition: service_healthy`） | `GET /health/readiness`（见下） | `LITELLM_MASTER_KEY` / `LITELLM_SALT_KEY` / `DATABASE_URL`（deploy/.env 600）——**实现走 compose `environment:` 直接插值，不是 `env_file:`** |

> **WP2a 开发期宿主管道路径参数**：用户空间与动态配置两个 bind mount 的宿主路径用 `ERIX_USERSPACE_ROOT_HOST` / `TRAEFIK_DYNAMIC_DIR_HOST` 注入（见 env §10），容器内路径固定（`/docker/fde-station/users` / `/etc/traefik/dynamic`）。（开发期指向临时目录时**建议 0755**——portal 虽已回加 `CHOWN/DAC_OVERRIDE/FOWNER/SETGID/SETUID`（§1），但开发期临时目录避免依赖特权位更稳；proxy 侧见 §5.1 运行身份说明。生产路径仍按本表默认（`/docker/fde-station/users` / `/docker/fde-station/edge/dynamic/`）。
| `station-docker-proxy` | `backend` | **无**（仅 portal 可达；FDE 不在 backend，天然不可达） | `/var/run/docker.sock` → `/var/run/docker.sock`（**RO**）；另一条 `${ERIX_USERSPACE_ROOT_HOST:-/docker/fde-station/users}` → `/docker/fde-station/users`（**RO**，P3：realpath 校验 bind source 用） | — | **有**（`GET http://127.0.0.1:2375/_ping`，见 §2.3；compose 里 portal 对它的依赖仍写 `service_started`） | **无**（现验 compose 全文 `env_file:` 出现 **0** 处）；⚠ 它的「方法+路径白名单 12 条 + create 参数级校验」是**准入语义**，口径在 §5.1，不属于本列 |
| `station-edge` | `host` | **无**（host 网络直接监听 **`traefik.yml` 里写死的** `:8090` / `:8443`（`deploy/traefik/traefik.yml:12`、`:16`）与入口 `:9443`（`:29`）；⚠ `TRAEFIK_WEB_PORT` / `TRAEFIK_WEBSECURE_PORT` 是 **portal 的输入**（compose `:213-214`），**不是 edge 的配置来源**） | ① `${TRAEFIK_STATIC_HOST:-./traefik/traefik.yml}` → `/etc/traefik/traefik.yml`（RO，**整份可替换**是 F8 并行隔离的入口，别改成 CLI 覆盖）；② `${TRAEFIK_DYNAMIC_DIR_HOST:-/docker/fde-station/edge/dynamic}` → `/etc/traefik/dynamic/`（RO，**与 portal 共享宿主目录、Traefik 侧只读**）；③ `/docker/fde-station/edge/acme.json` → `/acme.json`（RW，**600**，**仅 Traefik 读写、不挂给 portal**）；④ `/docker/fde-station/edge/logs/` → `/var/log/traefik/`（RW，**仅 Traefik、不挂给 portal**）——⚠ **③④ 在 compose 里没有**（现读只有 ①②；compose 自己写了「开发期 http，无 acme.json / 证书」）⇒ 属部署期挂载，别当现状 | —（host 网络独立启动；路由在 portal 就绪后自然可用） | 无（`--api=false` 关闭 ping；靠 restart policy + reconciler 对账兜底，§8） | `/docker/fde-station/edge/.env.edge`（600，含 ACME/DNS-01 凭据，经环境变量注入、**不进 traefik.yml**）——**未落地**（ACME/DNS-01 整条未实现，⇒ env.md §10.7） |

> **`env_file` 列的口径（#777 D3 现验更正）**：本列写的是**部署期目标形态**（凭据拆进宿主 600 文件），而 compose 现在
> **一条 `env_file:` 都没有**——判据：`grep -c 'env_file:' deploy/docker-compose.yml` ⇒ **0**（全部变量走 `deploy/.env` 插值 + 显式 `environment:` 列表，§2.4）。
> 读本列时按「契约 = 部署期该长成这样，现状 = 还没拆」，别拿它当 compose 现状；要拆就另单做（拆了还要同步改 §2.4 与本列）。

> **`station-db` 容器加固（与其它三服务一致）**：`security_opt: [no-new-privileges]` + `cap_drop: [ALL]`，并显式回加 postgres 初始化所需的最小 capability `CHOWN` / `DAC_OVERRIDE` / `FOWNER` / `SETGID` / `SETUID`（官方入口以 root 启动、chown 数据目录后用 gosu 降权到 `postgres`）。已用空卷起栈验证 DB 可完成首次初始化（建库/应用 schema/设角色口令）并 healthy。

### 2.3 healthcheck 命令与阈值（写死）

| 服务 | test | interval | timeout | retries | start_period |
|---|---|---|---|---|---|
| `station-db` | `["CMD-SHELL", "pg_isready -U $${POSTGRES_USER} -d $${POSTGRES_DB}"]` | 5s | 5s | 10 | 10s |
| `station-portal` | `["CMD", "node", "portal/src/cli.js", "healthcheck"]`（= 容器内 `fetch http://127.0.0.1:8080/healthz` 只看 `res.ok`；`/healthz` 与 `/api/health` 是同一个 handler，`portal/src/http.js:1218`） | 10s | 5s | 5 | 30s |
| `station-litellm` | Python `urllib` GET `http://127.0.0.1:4000/health/readiness`；HTTP 200 即健康 | 10s | 5s | 6 | 60s |
| `station-edge` | 无（见 §2.2；`--api=false` 下无 in-band ping） | — | — | — | — |
| `station-docker-proxy` | `["CMD", "node", "-e", "fetch('http://127.0.0.1:2375/_ping')…"]`（proxy 自带的 `/_ping`；**本表此前写的是「无」，与 compose 不符，261128 现验更正**） | 10s | 5s | 5 | 5s |

> portal healthcheck 语义：`/api/health` 返回 200 当且仅当「DB 可达 + 迁移已到 head（§3）+ 无致命初始化错误」——这使 `depends_on: station-db (service_healthy)` 传递的 readiness 链成立（§8）。
>
> **判据是状态码 / 进程退出码，不是响应体（#515 / 261115-11 实测钉住，不是推理）**：
> `station-portal healthcheck` 的实际执行链 = `node portal/src/cli.js healthcheck` → `fetch http://127.0.0.1:<PORT>/healthz`
> → **只看 `res.ok`**（`portal/src/cli.js#healthcheck` 不解析 body）⇒ 容器健康日志里的 `Output` 就是 CLI 自己打的
> 那一行 `ok`（实测 `docker inspect -f '{{json .State.Health}}' station-portal` 的 `Log[].Output = "ok\n"`、
> `ExitCode: 0`）。推论：**往 200 的响应体里 additive 地加键对健康检查结构性安全**——本条就是为 #515 加的
> `partialBuffer` 观测块留的口径（改前 `GET /healthz` = `{"status":"ok"}`，改后 =
> `{"status":"ok","partialBuffer":{"entries":0,"maxEntries":32,"evictedActive":0}}`，同一条 compose 命令两次
> 都 `rc=0`；块内字段与红线见 `docs/api/portal.md` §5.1 的那条已接受损失注记 +
> `portal/test/healthz-partial-buffer.test.js`）。**反过来不成立**：状态码语义（200=就绪 / 503=`migration_failed`）
> 与 503 的错误信封**不许**为观测目的而动——§8 的 readiness 链吃的是它们，不是 body。
>
> **同一口径的第二例（#586 / 工单 261116-12）**：`version: {station, revision, builtAt}` 也是 additive
> 进 200 的（改后 = `{"status":"ok","version":{…},"partialBuffer":{…}}`），因为发版事故里「跑的到底是
> 哪份构建」对外零读数。它**不带引擎版本**（portal 侧引擎与每台 FDE 的引擎是两个数，混进一个公开零鉴权
> 端点必被读错），读法只有一条：`portal/src/version-info.js` → `readBuildInfo()` → 镜像内 `build-info.json`，
> 取不到就是 `unknown`。判据：`portal/test/health-version.test.js`；三格口径见 `docs/api/portal.md` §4.16。

### 2.4 `env_file` 约定与凭据注入

- **P1 落地**：`deploy/docker-compose.yml` 经 **`deploy/.env`（600 权限，不入库）** 的 compose 变量插值注入全部环境变量；**口令不写死、不进 compose 正文、不进仓库**（`deploy/.env.example` 只含占位 `change-me-dev-only`）。部署期可再把凭据拆到宿主 600 文件（`/docker/<名称>/.env.<名称>`）由 `env_file` 引用（项目 AGENTS.md §6，env §6）。
- **portal 的三个连接身份（口令均经 600 权限 `deploy/.env` 注入）**：

  | 身份 | 环境变量 | 角色 | 用途 |
  |---|---|---|---|
  | 运行时 | `DATABASE_URL` | `station_portal`（最小 DML GRANT） | portal 业务读写 |
  | 迁移 | `MIGRATE_DATABASE_URL` | `station_platform`（DDL/表 owner） | 增量迁移 `deploy/migrations/*.sql` |
  | bootstrap | `BOOTSTRAP_DATABASE_URL` | 超级用户（`POSTGRES_USER`） | schema.sql/bootstrap.sql 的角色/授权/ownership（仅 bootstrap 步骤用） |

- `DB_PASSWORD`（超级用户 `POSTGRES_PASSWORD`）部署时生成、存 600 权限 `deploy/.env`（env §10）；生产环境所有 `change-me-dev-only` 占位必须改掉。
- LLM 虚拟 key **不进任何 env_file/容器**：真实 key 只存在于 portal 经 reconciler 写出的宿主 Traefik 动态配置（600，portal 可写、Traefik 只读，topology §6 第 8 条）。

---

## 3. DB 初始化与 migration 机制

### 3.1 谁执行、怎么幂等

> **P1 实际执行方（与 `deploy/db-init/00-init.sh` 对齐）**：P1 walking skeleton 下 baseline（`schema.sql`）与 `bootstrap.sql` 由 `station-db` **首次初始化**（空数据目录时，超级用户）完成一次。`00-init.sh` 顺序：① 应用 `schema.sql`（baseline）→ ② `ALTER ROLE ... PASSWORD` 设 `station_platform`/`station_portal` 口令（来自 600 权限 `deploy/.env`）→ ③ 回填 baseline 哨兵 checksum 为真实 `sha256(schema.sql)` → ④ 应用 `bootstrap.sql`（schema 授权 + 表/序列 ownership 归正到 `station_platform`）→ ⑤ 收紧跨库 CONNECT。**增量迁移由 portal 自己跑**：compose 显式置 `MIGRATE_ON_START: "1"`，portal 在监听端口前应用 `deploy/migrations/*.sql`（`station_platform`），故「部署了新版本但忘跑迁移 → 表缺失」不再可能（§3.1/§3.3）。
>
> **多实例部署（同一库多个 portal 副本）**：启动迁移是**单实例**约定——必须改为**外部一次性迁移 + 禁用启动迁移**：先在发布窗口跑一次 `node portal/src/cli.js migrate`（`MIGRATE_ON_START=0`，`station_platform` 身份），再以 `MIGRATE_ON_START=0`（compose override 覆盖本行，如 `docker-compose.multi.yml`）起全部实例。理由：迁移是发布动作，不是每实例启动动作——并发 DDL 无收益（哪怕 advisory lock 能串行化），且失败会拒启对应实例（§3.2），把发布风险放到启动路径上。
>
> **`MIGRATE_ON_START=1` 下每次启动都会重跑一次 `bootstrap.sql`**（`migrate()` 在增量之前以 `BOOTSTRAP_DATABASE_URL` 超级用户执行，自幂等）：即 portal 容器持有超级用户凭据并在每次启动兑底授权/ownership。这是启动迁移开启后的既有行为（db-init 首次初始化 + portal 启动兑底），也是多实例下更应关掉启动迁移的另一个理由（发布窗口一次性执行 vs N 个实例各跑一遍超级用户 DDL）。

- **baseline = [`../data/schema.sql`](../data/schema.sql)**（可执行建表 DDL，单事务 `BEGIN;…COMMIT;`，**自包含**：开头幂等创建 `station_platform` / `station_portal` 两个角色，空库 `psql -f` 可单独执行，不依赖 bootstrap）。**baseline 自 P1 起冻结**：新增 schema 一律走 `deploy/migrations/` 增量（§3.3），不修改本文件（改则 checksum 失配）。
- **migration runner**：`portal/src/migrate.js` 以 advisory lock 串行化，按序应用 baseline → bootstrap → `deploy/migrations/*.sql`（文件名升序），幂等、失败可恢复。**P1 compose 显式 `MIGRATE_ON_START: "1"`**（单实例：起栈即自动补迁移，避免「部署后忘跑迁移」）；当 `MIGRATE_ON_START=1` 时 portal 在**监听端口之前**跑迁移，迁移角色 `station_platform`（DDL），运行时角色 `station_portal`（DML 最小 GRANT）。**多实例部署须置 0 并外部跑迁移**（见本节首段注）。
- **幂等**：新增 `schema_migrations` 表（`version text PK, checksum text, applied_at timestamptz DEFAULT now()`）。每个迁移文件在**单事务**内执行，成功后插入 `schema_migrations` 行；已存在的 `version` 跳过。`schema.sql` 作为 `version='0000_baseline'` 只在空库首次应用（已有 `schema_migrations` 则不再重放 baseline）。
- **顺序**：baseline → `deploy/migrations/0001-*.sql` → `0002-*.sql` …（文件名编号升序）。每次新增 DDL 都写成新编号迁移文件，**不修改已应用的迁移**（改历史迁移会破坏 checksum 一致性）。

### 3.2 失败与回滚

- 每个迁移在 Postgres **单事务**内执行（DDL 在 PG 中事务性）→ 失败整体回滚该迁移，`schema_migrations` 不写该行，**不产生半套 schema**。
- 迁移失败 → portal **拒绝启动**（不进入 unhealthy 的假就绪），`/api/health` 返回 503 + 明确错误码 `migration_failed`（§8 readiness）。
- 迁移文件带 `checksum`：已应用迁移的文件内容被改动 → checksum 失配 → 拒绝启动 + 告警（防「改历史」）。
- **反向对账（台账 → 本地文件）只 warn、不拒启**：`schema_migrations` 里有而 `deploy/migrations/`
  没有的 version（典型成因：迁移**换号**，如 `0039-platform-prompts` → `0040-platform-prompts`）
  ⇒ 启动时**点名那些 version**。已部署库不能回改（迁移历史是事实），所以这是运维线索而不是
  正确性闸；代价是那条孤儿的 checksum 从此不再被校验。判据：`portal/test/migrate.test.js`（R10，
  无 PG 也能跑）；台账与本地一致时**不许发 warn**（否则报警会被默成噪声）。
- **数据迁移**（有损/大表 rewrite）必须显式 `SET lock_timeout` + 幂等（`IF NOT EXISTS` 等），遵循 env §11.2 的 `statement_timeout`/`lock_timeout` 基线；超时则回滚重试，不硬等锁。

### 3.3 `docs/data/schema.sql` 的应用方式

- **baseline 自 P1 冻结**：`schema.sql` 只包含 P1 已定稿的表。自 `0001` 起的所有 schema 演进**只**写入 `deploy/migrations/`（增量生效，见 §3.1）；不得回写 baseline（会改变 `0000_baseline` 的 checksum → runner 拒绝启动，§3.2）。即：新表/新列出现在 baseline 里就是 bug。
- **空库**：P1 由 `deploy/db-init/00-init.sh`（超级用户）执行，顺序见 §3.1；也可手动以超级用户 `psql -f docs/data/schema.sql`（自包含：开头幂等创建角色 → 建表 → 落 `0000_baseline` → 授最小 DML GRANT），记录 `0000_baseline`。
- **生产/P1**：baseline 由 db-init 超级用户完成；随后 `bootstrap.sql` 做 schema 级授权 + 表/序列 ownership 归正到 `station_platform` + 角色属性兑底（超级用户，可重复执行）；增量迁移以 `station_platform`（`MIGRATE_DATABASE_URL`）跑——目前已有 `0001-idempotency-keys.sql`（写操作幂等台账 `idempotency_keys`，portal.md §1.4），**由 portal 启动时自动应用**（compose `MIGRATE_ON_START: "1"`，监听端口前；多实例部署改外部跑，见 §3.1）。迁移文件由 portal 镜像 `COPY deploy/migrations/` 带进容器（`/app/deploy/migrations`）。
- **已有库**：不重放 baseline；只按 `deploy/migrations/` 顺序补增量。
- schema.sql 由文档→`deploy/` 的**生成/拷贝步骤**保持同步（schema.sql 是真相，`deploy/` 的 baseline 副本是部署产物；若将来拆分，以 `docs/data/schema.sql` 为准）。

---

## 4. Traefik 静态/动态配置 + 证书 + 防火墙应用方式

### 4.1 静态配置（`traefik.yml` / CLI args）

| 项 | 取值 | 依据 |
|---|---|---|
| `api` | **`false`**（dashboard/API 全关） | topology §6 第 1 条 |
| `entryPoints.websecure.address` | `:${TRAEFIK_WEBSECURE_PORT}`（443） | env §5 |
| `entryPoints.websecure.http.aliasHeadersStrategy` | **`delete`**（必须挂在 `http` 层级下，写成 entryPoint 顶层会启动失败） | topology §6 第 2 条 / 规格 §6.4 |
| `entryPoints.web.address` | `:${TRAEFIK_WEB_PORT}`（80，仅作 http→https 跳转） | env §5 |
| public entryPoint `forwardedHeaders.insecure` | **不配**（不信任客户端 `X-Forwarded-*`） | topology §5 公共约定 |
| `providers.file.directory` | `/etc/traefik/dynamic/`（动态配置目录，reconciler 写出的 file provider） | topology §5 |
| `providers.file.watch` | `true`（文件替换后自动 reload；配合 reconciler 的临时文件+原子替换） | topology §8 |
| `certificatesResolvers.le.acme.dnsChallenge` | Let's Encrypt **DNS-01**，`provider`/凭据经环境变量注入（**不写进 traefik.yml**），SAN = 伞域通配一张 `*.fde.erix.vip`（station/llm/预览全在单标签覆盖内，env §2 #57；旧三条 SAN 并集口径作废） | env §2（🕓 部署期启用；P1 开发自签/http，env §0） |
| `log.level` | **`INFO`**（生产）；P1 联调可 `DEBUG`。`--api=false` 下 access log 仍正常输出 | — |
| `accessLog.filePath` | `/var/log/traefik/access.log`（原始日志，**不作审计依据**，topology §5.2） | — |

### 4.2 动态配置目录与权限

- 目录：宿主 `/docker/fde-station/edge/dynamic/`（600 文件），容器内 `/etc/traefik/dynamic/`（RO）。
- **单一写方**：portal（reconciler）生成整份动态配置 → 临时文件 → schema 校验 → `mv` 原子替换 → file provider reload；失败保留上一版文件（topology §8）。
- **写边界（B5）**：portal 只 RW `dynamic/` 与 `firewall/` 两个子目录；`traefik.yml`（静态）、`acme.json`、`logs/` **不挂给 portal**（§2.2）。Traefik 对 `dynamic/` 只读、对 `acme.json` 单独 RW（600，仅 Traefik）、对 `logs/` RW（仅 Traefik）。
- 动态配置内容（P1 最小集）：portal 路由 + internal 路由（`Host(station.<base>) && PathPrefix(/api/internal)` + `ipAllowList` 由 `fde_networks` 精确派生）+ `fde-auth` forwardAuth 中间件（P2）。**P1 不含预览路由、不含真实 LLM 注入路由**（§7）；仅 P1 开发期可**可选启用** dev-only LLM mock 路由（`llm.<base>` → 回环 mock，§7.3 选项 1，零真实凭据）。
- 每 allocation 一条 router+service（否决单通配 service，topology §5）；hub service `responseForwarding.flushInterval ≤ 100ms`（P3 流式）。

### 4.3 证书/ACME 存储与权限

- `acme.json`：`/docker/fde-station/edge/acme.json`，权限 **600**，仅 Traefik 读写（§2.2）。
- P1 开发期：自签证书或直接 http（cookie 走 `COOKIE_PROFILE=dev-http`，env §0/§10）；部署期：DNS-01（env §2，🕓）。

### 4.4 防火墙应用方式（选定）

> **选定**：**portal reconciler 生成规则文件 + 一个 host systemd unit 在启动/文件变化时应用**（iptables-nft，自有链 + 逐条下发）。分工：生成在 portal（无 root 权限需求，只写文件）、应用在宿主（systemd unit 以 root 执行）。

**① iptables vs nftables**：选定 **iptables（iptables-nft 后端，Docker 默认）**。理由：Docker 用 iptables（iptables-nft）管理 NAT/FORWARD/`DOCKER-USER`/`DOCKER-ISOLATION` 与 publish 端口的 INPUT 规则；改用独立 nftables 表会与 Docker 链脱节、需重复实现 Docker 的 NAT/转发处理。topology §6.1 的规则模型以 iptables 语法表达，落地一致。

**② 规则集合（语义，与 topology §6.1 逐条对应；单一事实来源仍为 topology §6.1）**：

自有链 `STATION-INPUT`（宿主本地服务收紧，被 INPUT 以 `-j STATION-INPUT` 引入）：

```
-m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
-s <FDE CIDR> -p tcp --dport 443 -j ACCEPT      # Traefik（host 网络）
-s <FDE CIDR> -j DROP                           # 其它宿主本地端口
```

自有链 `STATION-DOCKER-USER`（转发/publish 收紧，被 DOCKER-USER 以 `-j STATION-DOCKER-USER` 引入）。reconciler 按此顺序输出（顺序是关键）：**先**每个 FDE 一条 `-s <FDE CIDR> … DNAT -j DROP`（allowed + restricted 都有，它本身也压过 ESTABLISHED），**再**受限用户的 egress 规则（见下方按用户外网权限条），**最后**才是全局 `ESTABLISHED,RELATED ACCEPT`。全局 ACCEPT 放最后 ⇒ 受限用户的最终 `-s <FDE CIDR> -j DROP` 排在其前 ⇒ 管理员把用户翻成受限后，已建立的出站连接立即被 DROP（不需 conntrack 清理）；回包（dst=FDE）不匹配 `-s <FDE>` ⇒ 仍由末尾的 ACCEPT 放行。（`STATION-INPUT` 保持 ACCEPT 在前，这是 §4.4 既定形状，不动。）

```
-m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT   # 回包放行，放在**最后**（见下）
-s <FDE CIDR> -m conntrack --ctstate DNAT -j DROP
```

- **派生关系（topology §5.1 唯一口径）**：`<FDE CIDR>` 对 `fde_networks` 中 `state ∈ {allocated, active}` 的**每一行**取其精确 `subnet`（`/29` 或 `/28`）生成一条 `-s <CIDR>`。**禁止把 `/16` 聚合池写进放行范围**（池范围 ≠ 放行范围）。
- **不影响非 FDE 流量与容器出网**：两条自有链默认 `RETURN`（非 FDE 流量直接落回 INPUT/DOCKER-USER 既有规则，不误伤宿主其它服务）；容器出网 MASQUERADE 在 nat 表 POSTROUTING、容器 DNS 在 netns `127.0.0.11`、跨 bridge 转发由 `DOCKER-ISOLATION`——三者都**不经过**这两条链，天然不受影响（topology §6.1）。
- **按用户外网权限（issue #1163）**：对**受限用户**（`users.internet_access_enabled = false`），reconciler 在**所有** FDE 的 DNAT DROP 之后、全局 `ESTABLISHED,RELATED ACCEPT`（在最后）**之前**生成他们的 `STATION-DOCKER-USER` 规则，顺序如下（顺序是关键）：

```
-A STATION-DOCKER-USER -s <FDE CIDR> -o br-+     -j RETURN   # 先放行内网桥，避开 DOCKER-ISOLATION
-A STATION-DOCKER-USER -s <FDE CIDR> -o docker0  -j RETURN
-A STATION-DOCKER-USER -s <FDE CIDR> -d <ipamPoolDefault.cidr> -j DROP   # pool DROP 先于 intranet ACCEPT
-A STATION-DOCKER-USER -s <FDE CIDR> -d <ipamPoolLarge.cidr>   -j DROP
-A STATION-DOCKER-USER -s <FDE CIDR> -d <intranetCidrN> -j ACCEPT        # 多条，按 config.firewallIntranetCidrs 顺序
-A STATION-DOCKER-USER -s <FDE CIDR> -j DROP                             # 最终兜底
```

  `-o br-+` / `-o docker0` 的 RETURN 在 pool DROP / intranet ACCEPT **之前**（否则内网 CIDR 若含 `10/8` 会绕过 DOCKER-ISOLATION 让受限用户可达其它 FDE 桥 / 后端网络）；pool DROP 在 intranet ACCEPT 之前（pool range ≠ allow range）；最终 `-s <FDE CIDR> -j DROP` 兜底，且因为全局 `ESTABLISHED,RELATED ACCEPT` 在所有受限规则**之后**才输出，它一被翻成受限就断掉已建立的出站连接（回包仍由那条末尾 ACCEPT 放行）。`internet_access_enabled = true` 的用户**不生成** egress 规则（照旧走 Docker NAT）。`FIREWALL_INTRANET_CIDRS` 留空时受限用户只剩 RETURN + pool DROP + 最终 DROP（无转发目标）。
- **写盘纪律（issue #1163）**：reconciler 一拍把生成的文本与盘上现有文件比对，**只在字节不同时才重写**（字节相同的一拍只对文件 `utimes`——足够触发宿主 path unit 重放，但不重新 fsync）；path unit 本来就在每次 touch 时重放。校验 fail-closed：`fde_networks` 里某行 subnet 若 `parseCidr` 失败、或不落在 `ipamPools` 内 ⇒ 抛错、**不写盘**（保留 last-known-good 文件）。

**③ 幂等**：规则由 reconciler 从 `fde_networks` **全量纯函数生成**（同 DB 快照 → 字节级相同）。应用时：① 两条自有链先 `iptables -F STATION-INPUT` / `-F STATION-DOCKER-USER` 再按派生结果重建（这两条链是本平台独占，flush 安全）；② 两条 jump 规则（`-A INPUT -j STATION-INPUT`、`-A DOCKER-USER -j STATION-DOCKER-USER`）带 `-m comment --comment "station-fw"` 标记、**先删后插**，不重复堆积。**不 flush INPUT/DOCKER-USER 本体**（避免误删宿主/Docker 既有规则）。

**④ fail-closed**：

- 规则生成后先 **dry-run 校验**（逐条 `iptables -C` 或 `iptables-restore --test` 到临时链），全部通过才提交；提交失败**保留上一版已生效规则 + 告警，绝不清空成放行态**。
- **兜底 DROP**：当规则缺失 / 校验失败 / 应用不完整时，应用脚本**追加一条紧急 catch-all DROP**——对 FDE 两池 `10.200.0.0/16` 与 `10.201.0.0/16`（443 除外）整体收紧到宿主本地端口，并在 `STATION-DOCKER-USER` 上阻断它们的**全部**转发出站（一条一般 `-s <pool> -j DROP`，内网也断，使普通非 DNAT 的互联网流量不会从 ESTABLISHED ACCEPT 溜过去）——**宁可过度收紧**（连 released/未分配段一起挡），**绝不回到放行态**。此兜底 DROP 与「池范围 ≠ 放行范围」不冲突：那条只约束**放行**规则，不约束**兜底拒绝**（方向相反）。
- `FIREWALL_ENABLED=0` 仅限无其它宿主服务的隔离开发机（env §10）。

**⑤ docker 重启 / 宿主重启恢复**：

- **宿主重启**：systemd unit `station-firewall.service`（`After=docker.service network.target`，`WantedBy=multi-user.target`）自动应用。
- **docker daemon reload/重启**（`DOCKER-USER` 被 Docker 重建清空，jump 丢失）：① `docker.service` drop-in `ExecStartPost=/usr/local/bin/station-firewall-apply`；② reconciler 定时对账检测 `-j STATION-DOCKER-USER` jump 缺失 → 重写 rules.v4（触发 path unit 重应用）+ 告警。
- **portal/reconciler 不直接持 root**：只写 `/docker/fde-station/edge/firewall/rules.v4`（600）；`station-firewall.path`（path unit）监听文件变化自动触发 `station-firewall.service`。

**⑥ 已落地（issue #1163：生成侧 = Milestone B，宿主 apply = Milestone C）**：

| 交付文件 | 安装为 | 作用 |
|---|---|---|
| `deploy/firewall/station-firewall-apply` | `/usr/local/bin/station-firewall-apply`（权限 `755`） | 确保两个 own chain 存在 → `iptables-restore --test --noflush` dry-run → **只**清 `STATION-INPUT` / `STATION-DOCKER-USER` → `iptables-restore --noflush` → 先删后插把带 `station-fw` 标记的跳转挂进 `INPUT` 与 `DOCKER-USER` |
| `deploy/firewall/station-firewall.service` | `/etc/systemd/system/station-firewall.service` | ⑤ 的**开机**路径（`Type=oneshot`、`After=docker.service network.target`、`WantedBy=multi-user.target`） |
| `deploy/firewall/station-firewall.path` | `/etc/systemd/system/station-firewall.path` | ⑤ 的**文件变化**路径（`PathModified=/docker/fde-station/edge/firewall/rules.v4` → `Unit=station-firewall.service`）；被盯路径必须等于栈的 `FIREWALL_RULES_DIR_HOST` + `/rules.v4` |
| `deploy/firewall/docker.service.drop-in.conf` | `/etc/systemd/system/docker.service.d/station-firewall.conf` | ⑤ 的 **daemon 重启**路径（`ExecStartPost=` 重放） |

- **生成侧（portal）**：`renderFirewallRules` 是 `fde_networks` 的全量纯函数（同一快照字节恒等）；每拍**只在字节不同时重写**，相同则只 `utimes` 文件——正是这一点让宿主 path unit **每拍**（30s）重放而不重复 fsync。校验 fail-closed：subnet 无法 parse 或落在池外 ⇒ 抛错、保留 last-known-good 文件。
- **安装步骤不在这里重写**：它在 `deploy/firewall/README.md`（+ `README.zh.md`）——脚本装成 `755`、单元进 `/etc/systemd/system/`、`systemctl daemon-reload`、`systemctl enable --now station-firewall.path`、docker drop-in，以及手工验收命令（`iptables -S STATION-INPUT` / `iptables -S STATION-DOCKER-USER`、`iptables -S INPUT | head`、`iptables-restore --test`）。
- **兜底 DROP 的形状（④，按实现口径）**：规则文件缺失/读不到/为空，或 dry-run / 提交失败时，脚本清空两个 own chain 后改写——`STATION-INPUT`：`ESTABLISHED,RELATED ACCEPT`，再对两个池（`10.200.0.0/16`、`10.201.0.0/16`）各写 `-p tcp --dport 443 ACCEPT` 与 `-j DROP`；`STATION-DOCKER-USER`：对两个池各写一条 `-m conntrack --ctstate DNAT -j DROP` **和**一条一般 `-s <pool> -j DROP`（两者都在 `ESTABLISHED,RELATED ACCEPT` **之前**，所以 FDE 池的普通非 DNAT 转发出站也被阻断——回包 dst 是容器、不匹配 `-s <pool>`，故仍由末尾的 ACCEPT 放行）。两种路径下跳转都会重挂。退出码：`0` 已应用（或被 `FIREWALL_ENABLED=0` 关掉）· `1` 走了兜底 DROP · `2` `iptables` / `iptables-restore` 缺失。
- **代码不做的事**：没有安装器——单元需运维在每台宿主上装一次（没装之前 portal 写的规则无人应用）；脚本也从不执行 `iptables -F` 于 `INPUT` / `FORWARD` / `DOCKER-USER`，并从不改链默认策略。

---

## 5. Docker socket 策略（直挂 vs socket-proxy）

**选定：proxy**（不直挂 `docker.sock`）。**现行实现为 §5.1 的自研 admission proxy（`station-docker-proxy`）**；本节 tecnativa 方案表仅作历史记录（已被 §5.1 替换）。

| 项 | 取值 |
|---|---|
| 镜像 | 历史记录：`SOCKET_PROXY_IMAGE` = `tecnativa/docker-socket-proxy`（**已废弃**，见 §5.1） |
| 挂载 | `/var/run/docker.sock` → `/var/run/docker.sock`（**RO**） |
| API 白名单 | `CONTAINERS=1`、`NETWORKS=1`、`POST=1`，**其余全 0**（`IMAGES/EXEC/SYSTEM/AUTH/SECRETS/BUILD/COMMIT/PLUGINS/SWARM/INFO/VOLUMES/…`）；`POST=1` → **放行 containers/networks 生命周期所需的非 GET 方法**（WP2b 起，portal 经此创建/启动/停止/删除 FDE 容器） |
| 加固 | `--security-opt no-new-privileges` + `cap_drop: [ALL]` + `read_only`（`/tmp`、`/run`、`/var/lib/haproxy` 走 tmpfs）；不 publish、仅 `backend` 网络 |
| portal 连接 | `DOCKER_HOST=tcp://station-docker-proxy:2375` |

> **WP2b 已放开（portal 经 socket-proxy 实际可用的 Docker API）**：`POST=1` 下放行 `CONTAINERS=1`/`NETWORKS=1` 两个类别内的全部方法——`/_ping`、`/version`、`/containers/json`、`/containers/create`、`/containers/{id}/json`、`/containers/{id}/start|stop`、`DELETE /containers/{id}`、`/networks`、`/networks/create`、`/networks/{id}`、`DELETE /networks/{id}`。**真正的路径级最小面由 portal 侧代码层白名单兑底**（见下「实现偏差」）。

### 5.1 ✅ 自研 admission proxy 实现了契约的路径级+参数级白名单

> **已替换 tecnativa/docker-socket-proxy**：自研零依赖 Node admission proxy（`deploy/fde-proxy/server.js`，compose 服务 `station-docker-proxy`）落地 §5 的「路径级最小面」意图——**方法+路径白名单（12 条契约路径）+ POST /containers/create 参数级策略校验**，不再依赖「socket-proxy 类别级 + portal 代码层」的软边界。

（历史记录，供上下文：）对 `tecnativa/docker-socket-proxy:v0.5.0` 的 haproxy 模板实测确认：

- **`POST` 是一个全局方法门**：模板首行 `http-request deny unless METH_GET \|\| { env(POST) -m bool }`——`POST=1` 放行**所有**非 GET 方法，**没有**「按 endpoint 类别/路径区分 POST」的粒度，因此无法在该镜像上用 env 表达路径级 POST 白名单。

**自研 proxy 落地（真正安全边界）**：

- **路径白名单（12 条）**：`GET /_ping`、`GET /version`、`GET /containers/json`、`POST /containers/create`、`GET /containers/{name}/json`、`POST /containers/{name}/start|stop`、`DELETE /containers/{name}`、`GET /networks`、`POST /networks/create`、`GET /networks/{name}`、`DELETE /networks/{name}`；其余路径一律 403。
- **create 参数级校验（§5 B6，在 proxy 内强制）**：拒绝 `Privileged` / `PidMode=host` / `NetworkMode=host`；`PortBindings` 必须空；`CapDrop` 必须含 `ALL`；`SecurityOpt` 必须含 `no-new-privileges`；binds source 必须在 `USERSPACE_ROOT` 之下且不含 `docker.sock`；`Image` 必须匹配 `IMAGE_ALLOWLIST` 前缀（env 可配）。不合规 → 403 + 理由。
- **运行身份**：`user: "0:1000"`——uid 0（root）以 owner 权限读写 `docker.sock`（宿主 `root:docker` 660）；gid 1000（erix 组）以 group 权限穿越 `0770` 用户空间目录（user-space §6.2：口径就是 `0770`，无 setgid；issue #273）。`cap_drop: ALL` 下 root **无 `DAC_OVERRIDE`**，必须靠组权限才能 `realpath` 校验 bind source（防 symlink 逃逸），否则 `0770` 目录（other=---）会 `EACCES` 导致 bind 校验误判「not resolvable」。
- **其余放行路径原样转发（含流式）**。

**白名单理由（每项都对应 portal 实际所需的最小面）**：

- `CONTAINERS`：FDE 容器生命周期（create/start/stop/rm/inspect/ps）——portal 核心职责。
- `NETWORKS`：FDE 网络生命周期（`network create --subnet` / inspect / ls / rm），onboarding/offboarding。
- **删除 `VOLUMES`**：portal 用 **bind mount** 而非 docker volume（user-space §2.2 的四条 rw 宿主路径 + #399 的一条 ro 凭据源），不需要 `VOLUMES` API（`inspect/ls` 卷观察无必要、且多一个被攻破后可枚举宿主卷的面）。
- **不授 `IMAGES`**：FDE 镜像由宿主部署时预拉取（§1），portal 不需要、也不应能拉任意镜像（防被攻破后拉恶意镜像）。
- **不授 `EXEC`**：portal 被攻破后 `docker exec` 进任意容器 = 跨信任边界提权（违反不变式一）。
- **不授 `SYSTEM`/`AUTH`/`SECRETS`**：防读宿主 docker 配置/凭据/secret。
- **不授 `BUILD`/`COMMIT`**：防镜像篡改/逃逸面。

> **参数级约束（B6：`POST /containers/create` 参数级 allowlist 已在 admission proxy 内强制，不再依赖 portal 代码层）**：真正的最小面 = proxy 在 `POST /containers/create` **之前**强制校验的创建字段 allowlist——
>
> - **镜像**：只允许**预拉取/本地 build 的 `FDE_IMAGE` 不可变引用**（issue #27 双轨两形态：① `image@sha256:…`；② `sha256:<imageId>`，env §10）；拒绝任何 tag-only / 其它镜像 / `image` 为空。
> - **网络**：只允许 `fde-<name>`（本 FDE 的网络名，与 `fde_networks.network_name` 一致）；拒绝 `backend` / `host` / `bridge` / 其它网络名。
> - **bind mount**：**deny-by-default 前缀白名单**（#1197 2B；旧文写「尤其拒绝 `/docker/**`」，而 FDE 空间自己就在 `/docker/fde-station/users` 下，新形态下自相矛盾）。唯一被接受的源：三条 rw `USER_SPACE_ROOT/<fde>/{home,projects,cache}`（后缀集合 = 单一真值 `portal/shared/jail-mounts.js#JAIL_RUN_CWD_HOST_SUFFIXES`；目录根由 `portal/shared/user-space-dir.js#userSpaceDir` 拼出 = `<root>/<fde>`），加只读源 `USER_SPACE_ROOT/<fde>/platform/{git,skills}`（dest 固定 `/run/erix/git` / `/run/erix/skills`、mode 必须 `ro`、源必须以 `platform/git` / `platform/skills` 结尾，任一不满足即 403）；**再加一条宿主全局只读源** `/etc/ssl/certs` → `/run/station/ca`（#1253——第三条平台固定 ro 挂载：dest 必须全等 `/run/station/ca`、mode 必须 `ro`、源 `path.resolve` 后必须与 `/etc/ssl/certs` **逐字相等**（不是「以…结尾」）；与 git/skills 不同，这个源**不在** `USER_SPACE_ROOT` 下、不走 `<fde>/platform/...` 后缀拼接分支）（user-space §2.4 / §6.4）。**再加第四条平台固定 ro 挂载** `USER_SPACE_ROOT/<fde>/projects_ro` → `/run/erix/projects_ro`（#1244 切片 6——主管对下级应用副本的只读挂载：dest 必须全等 `/run/erix/projects_ro`、mode 必须 `ro`、源必须是 FDE 目录下的 `projects_ro` 叶子；fde-proxy 白名单由 `JAIL_MOUNTS` 结构性带出，portal 侧 provisioner 也会拒绝任何 dest 不在 `JAIL_MOUNTS` 固定目标集合内的 `USER_SPACE_ROOT` bind）。**其余一律拒**——本 FDE 目录本身、其它 FDE 的目录（跨 FDE）、**`/docker` 本身、`/docker/fde-station` 与遗留的 `/docker/station-*`**、`/var/run/docker.sock`、`/`、任何含 `..` 的穿越。v0.1.x 白名单里还有第四条 `worktrees`，已随 **D8 修订 + #81 P2.5** 拆除（⇒ [`fde-platform.md`](fde-platform.md) 附录 A.1）。
> - **禁止项（硬拒绝）**：`--privileged`、`--pid=host`、`--network=host`、`--device`、`--cap-add` 超出 §6.2 白名单、`--security-opt` 以外的任意 security 选项、`--publish`（`-p`）。
> - **`--ip`**：只允许该 FDE `/29`（或 `/28`）内的固定位（`.2`）；其它 IP 拒绝。
>
> **被攻破时的爆炸半径**：portal 被攻破后，攻击者经 admission proxy **至多**能「在已授权 FDE 位点用 `FDE_IMAGE` digest 起一个满足 allowlist 的容器」——即**该 FDE 自己的 /29 内的资源滥用 + 可读该 FDE 的 bind mount**；**不能**拉任意镜像、`exec` 进其它容器、publish 端口、挂 `docker.sock`、`privileged`/host PID/host network 逃逸宿主、改其它网络/卷。**跨 FDE 与宿主逃逸被 allowlist 挡住**；纵向提权（`EXEC`/`SYSTEM`/`AUTH`/`SECRETS`）被 proxy 路径白名单挡住。残余风险 = 单个被攻破 FDE 的数据面（原理四：FDE 自损本就接受，见 runner §11.3）。

> **残余风险（第三轮加固，记录不改代码）**：
> 1. **bind TOCTOU**：proxy 校验 bind source 后、Docker 真正挂载前，宿主路径可能被换成 symlink。触发前提是攻击者能改宿主 bind source（portal 被攻破才可，FDE 用户无法触达 proxy——FDE 只接自己的 `/29`，不在 `backend`）。记为已知残余风险。
> 2. **生命周期对象替换竞态**：inspect 通过后、按名 start/stop/rm 前，同名对象可能被替换（inspect-后-按名操作竞态）。同上，攻击者须能改 proxy 可见的 Docker 对象（= portal 被攻破），归入同一类别。

> FDE 容器**永不挂 `docker.sock`、也访问不到 admission proxy**（FDE 只接自己的 `/29`，不在 `backend`）。

---

## 6. FDE 容器创建契约（portal 经 Docker API，模板化）

> ⚠️ **WP2b 已交付**：portal 经 **`station-docker-proxy`**（自研 admission proxy，方法+路径白名单 12 条 + create 参数级 allowlist）创建/启动/停止/删除 FDE 容器；本节字段级契约为 `portal/src/provisioner.js` 的实现依据（创建字段 allowlist 见 §5.1）。
>
> 路径/UID/权限的**完整契约**以 [`user-space.md`](user-space.md) 为准（本文 §6 引用、不重写）。以下字段级契约供 portal 的容器创建实现照做。

### 6.1 网络创建（显式 subnet）

1. 从 `fde_networks` 取该 FDE 的 `subnet`（`10.200.<n>.0/29` 或大 FDE `10.201.<n>.0/28`）。
2. **建网络前经 Docker API 校验**该 subnet 与既有网络/`fde_networks` 无重叠（topology §8）。
3. `docker network create --subnet <subnet> --gateway <gateway> fde-<name>`（gateway = 该网络 `.1`，= `host(subnet)+1`，schema.sql `fde_networks.gateway`）。

### 6.2 容器创建参数

| 参数 | 取值 | 依据 |
|---|---|---|
| `--name` | `fde-<name>`（docker 容器名 = `fde_networks.network_name`） | env §6 |
| `--network` | `fde-<name>`（**只接自己的 `/29`**，不接 backend/control） | topology §2.2 D-1 |
| `--ip` | `<gateway> + 1`（= `.2`，FDE 主容器固定位；Traefik 预览/LLM 后端用 `10.200.<n>.2:<port>`） | topology §3 / §4-L2 |
| `--add-host` | `station.<base>:<gateway>` + `llm.<base>:<gateway>`（**两条**，映射到本 FDE bridge 网关 `.1`；容器内解析不走 DNS） | env §0/§1，topology §4-L3 |
| `--init` | `true`（docker 内置 tini 作 PID 1，reap + 信号转发；**entrypoint 不再重复 `tini --`**，避免双重 init） | runner §2.3 方案 (a) |
| `--restart` | `unless-stopped` | 规格 §14 |
| entrypoint/command | `station-agentd`（**直接** exec；`--init` 的 tini 已是 PID 1，agentd 为 PID 2） | runner §2.3 |
| env | `ERIX_STATION_TOKEN`（per-container token，建容器时生成、**仅存哈希入 DB**、原文注入容器 env，runner §4.4）；`ERIX_STATION_BASE_URL=https://station.<base>/api/internal`；`ERIX_FDE_NAME=<name>` | runner §4.1 |
| `--security-opt` | `no-new-privileges` | topology §6.2 |
| `--cap-drop` / `--cap-add` | `--cap-drop ALL`，回加运行必需最小集（`SETUID`/`SETGID`/`CHOWN`/`DAC_OVERRIDE`/`FOWNER`/`CAP_KILL`）：前五项供 root 启动后 drop 到 1001、fork worker 切 1002、chown 工作区；**`CAP_KILL` 供 agentd（UID 1001）在 lease lost / stop 时对 worker（UID 1002，不同 UID）发 `SIGTERM`/`SIGKILL`**（跨 UID `kill(2)` 需 `CAP_KILL`，runner §2.4/§6.4/§6.5）。**不授 `NET_ADMIN`/`SYS_ADMIN`/`SYS_PTRACE`** | topology §6.2 / runner §11.3 |
| seccomp/AppArmor | 保持默认 profile | topology §6.2 |
| 资源限额 | `--memory` 默认 `4g`（issue #27 已决 2026-09-18，B 档镜像下 dotnet build/chromium 峰值需要；env `FDE_MEMORY_LIMIT` 可调，`0` 不限）；`--pids` 等由 portal 经 Docker API 设置 | 规格 §14 / issue #27 |

> **PID 1 / 信号 / 僵尸回收（B12 定案：单一 init，不双重 init）**：`--init=true` 由 docker 注入 tini 作 PID 1，entrypoint/command 直接 `station-agentd`（PID 2）。stop/restart 行为：`docker stop` 对 tini 发 `SIGTERM` → tini 转发给 agentd → agentd 对在跑 worker `SIGTERM`（5s 宽限）→ `SIGKILL`（runner §2.4）；`unless-stopped` 下 agentd 崩 → 容器退出 → docker 拉起。**僵尸回收验证（smoke test，testing.md §3.8）**：`docker exec fde-<name> ps -ef` 断言无 `<defunct>`（dev server 退出由 tini reap，不留 zombie）。
>
> **`CAP_KILL` 与 worker 的能力集（B7，由 #1290 修正）**：容器以 root 启动，随后 `runner/entrypoint.sh` 直接 `exec setpriv --reuid=1001 --regid=1000 --init-groups --inh-caps=+setuid,+setgid,+kill --ambient-caps=+setuid,+setgid,+kill`——即 agentd（UID 1001）只保留三件 **ambient** 能力：`SETUID`/`SETGID`（spawn 时切到 worker UID）与 `CAP_KILL`（lease lost / stop 时跨 UID `kill(2)`，runner §2.4/§6.4/§6.5；没它就 `EPERM`）。实现里**没有** `prctl(PR_SET_KEEPCAPS, 1)` + `capset()`：机制就是 `setpriv` 的 ambient/inheritable 参数，而 ambient 能力恰好是能活过 `setuid(2)` 与 `execve` 的那一类。两条后果都是实测事实、且都承重：① 同一行的 `--bounding-set=-all,+setuid,+setgid,+kill` **不生效**——收窄 bounding set 需要 `CAP_SETPCAP`，容器没授它，故 `CapBnd` 仍是 Docker 交进来的值（实测 `0xe0`）；② ambient 会跟过 `execve`，而 `fork({uid,gid})` 只调 `setuid(2)`、什么都不清 ⇒ worker（UID 1002）原先 `CapEff=CapAmb=0xe0`，进程内 `setpriv --reuid=0 id` 直接变容器内 root，`spawn('bash')` 这类 shell 子进程再整体继承。故 `spawnWorker` 经 `setpriv --reuid=<workerUid> --regid=<workerGid> --init-groups --inh-caps=-all --ambient-caps=-all --no-new-privs` 起 worker（runner §11.3）：切 UID 与清能力在**同一次 exec** 完成，worker 拿到空能力集。`no-new-privileges` 加在那次 worker exec 上（worker 不得借 setuid bit 提权）；agentd 那次 exec 没加它也不影响上面的保留（ambient/inh 保留不是提权）。若实现不保留 `CAP_KILL`，则须改同 UID / supervisor 模型（runner §11.3 备选）。跨 UID signal 与 worker 能力集的 smoke test 见 testing.md §3.8。

### 6.3 UID/GID（引用 user-space §6.1）

| 角色 | UID | GID | 运行位置 |
|---|---|---|---|
| FDE 用户 `erix` | 1000 | 1000 | FDE 容器（工作区属主、dev servers） |
| `erix-agentd` | 1001 | 1000 | 唯一持 token，root 启动后 drop 到 1001 |
| `erix-worker` | 1002 | 1000 | fork 时切 UID + 从 env 剔除 token |

镜像内预建 `erix`(1000) / `erix-agentd`(1001) / `erix-worker`(1002) 三用户（同 GID 1000）；容器内 HOME = `/home/<user>`（`FDE_CONTAINER_USER=erix`，⚠️ 固定 `erix` 待决策者确认，user-space §2.4）。

### 6.4 用户空间挂载（引用 user-space §2.4）

| 宿主源 | FDE 容器目标 | 属主 |
|---|---|---|
| `/docker/fde-station/users/<fde>/home` | `/home/<user>` | `erix`(1000) |
| `/docker/fde-station/users/<fde>/projects` | `/home/<user>/projects` | `erix`(1000) |
| `/docker/fde-station/users/<fde>/worktrees` | `/home/<user>/worktrees` | **已拆除**（D8 修订 + #81 P2.5，原 `erix`(1000)）：agentd 不再建 worktree，老工位里可能仍有残留目录 |
| `/docker/fde-station/users/<fde>/cache` | `/home/<user>/cache` | `erix`(1000) |
| `/docker/fde-station/users/<fde>/platform/git`（**`:ro`**，#399） | `/run/erix/git` | portal(root)，目录 `0755`/文件 `0644` |
| `/etc/ssl/certs`（**`:ro`**，宿主全局，#1253） | `/run/station/ca` | 宿主系统，ro bind（宿主 CA 目录、只读；不在 `USER_SPACE_ROOT` 下、不覆盖镜像自带的 `/etc/ssl/certs`） |
| `/docker/fde-station/users/<fde>/projects_ro`（**`:ro`**，#1244 切片 6） | `/run/erix/projects_ro` | portal（root），目录 0755；主管对下级应用副本的只读视图（平台从宿主侧同步进来，拷贝的主人自己永不挂它；同步/撤销逻辑 = `portal/src/projects-ro.js`） |

> 平台文件（`config.json`/`ports.json`/`AGENTS.md`/`manifest.json`）由 portal（materializer）以 root 直写宿主 bind mount（tmp+fsync+rename 原子替换），属主 root:root、模式 `0644`/`0444`，容器只读（防误改，非安全边界）——完整契约见 user-space §4/§5/§6。

---

## 7. P1 范围声明（包含 / 不包含 + 未包含项部署方式）

> 与规格 §15 分期计划一致；此处把「部署方式」落到 compose/创建契约层面。

### 7.1 P1 包含

- **平台 compose 服务**：`station-edge`（Traefik，host 网络）+ `station-portal` + `station-db` + `station-docker-proxy`；`station-litellm` 是显式 opt-in 的 `litellm` profile（§2）。
- **单 FDE 容器**（含 `station-agentd`/`station-runner`/erix-agent）✅ **WP2b 已交付**：FDE 容器的动态创建（portal 经 Docker API + socket-proxy，§6）由 `portal/src/provisioner.js` 实现（开发期默认 `traefik/whoami` 站台，生产切 runner 镜像）。
- **登录**（本地账号 + `crypto.scrypt` 口令哈希（P1 骨架，argon2id 待决策者确认后按自描述哈希平滑迁移，portal §2.9.4）+ 强制 TOTP，bootstrap CLI，portal §2.9）、**项目列表/创建**（含项目级**单端口**分配 + `ports.json` 物化，规格 §8.2/§8.5）、**对话（SSE）**、**停止**。
- **internal API**（agentd ↔ portal 全出站通道）+ **防火墙应用**（§4.4）+ **DB 迁移**（§3）。
- P1 验收 = 规格 §15 P1 行「登录→建项目→对话→工具卡片→停止」。

### 7.2 P1 不包含 + 部署方式

| 项 | 归期 | P1 部署方式 |
|---|---|---|
| **预览 iframe**（`*.fde.<base>` 浏览器访问 + forwardAuth 预览凭证 ticket/cookie） | P2 | **不部署预览路由**：不发布 `*.fde.<base>` 预览路由。预览凭证代码已就绪（WP2b 已实现签发/校验/`allocated→active`，portal.md §2.8），P1 仅不启用（fail-closed：路由表无预览路由 = 不可达）；端口分配照常落 DB |
| **多 FDE** | P2 | 只部署单 FDE（`fde-<name>` 仅一个） |
| **run 级端口块 + 事件重放 UI** | P2 | 只做项目级单端口（规格 §8.2）；run 级端口分配/URL 带 runId 不启用 |
| **工具审批** | P2 | **完全不部署**审批单/审批 UI/审批中转（tools 直接执行；judge 拦截链 P2 再接，runner §10 端点 P2 才启用） |
| **SSO / OIDC** | P2 | **不部署** OIDC（P1 恒 `auth_source=local`，env §4/portal §2.1） |
| **LLM 网关（issue #117）** | P1（phase 2 已接入） | 可选 `station-litellm` profile；LiteLLM 是模型目录和上游 credential 的唯一真相源，默认 loopback `127.0.0.1:4100`；portal admin API 为其薄代理，Traefik 的 per-FDE routers 共用 `llm-gateway` service。旧 `station-mock-llm` 已删除；集成测试使用 LiteLLM 原生 `mock_response`。 |
| **通知通道**（邮件/IM webhook） | P2+ | 不部署；告警**状态**（`failed`+code）P1 落库可查（规格 §14 / user-space §7.3） |
| **备份/高可用** | 系统级方案（issue #3） | 不部署；平台只保证数据落卷、DB 处于可被系统级备份的形态（规格 §14） |

### 7.3 LLM 集成测试模型

> **状态：下方历史方案已废止。** 当前集成 e2e 经管理台 API 创建 LiteLLM credential 和原生 mock model（`litellm_params.mock_response` / `mock_delay`），再通过正常 binding API 铸造 per-FDE virtual key。测试验证模型白名单、经 Traefik 的 key 注入和 run 终态；不部署独立 mock gateway，也不引入产品测试后门。

> 红线（topology D-4 / 规格 §11.4）：容器内**零真实 LLM 凭据**——P1 **也不例外**。已删除「`LLM_DEV_BASE_URL` + `LLM_DEV_API_KEY` 注入容器」的临时豁免路径：**任何真实 LLM key 都不经 portal env 注入、不进 `config.json`、不进容器 env/镜像**。

- **mock 网关是什么**：本地运行的 **OpenAI-compatible `/v1/chat/completions` mock**（返回 canned/流式 SSE 响应，✅ WP3a 已实现虚拟 key 形态校验 `erix-*` 与流式/非流式；可注入 `429 rate_limited` 或错误码以测错误映射，testing.md §3.9），**不含任何真实 LLM key、不访问任何上游 LLM**。
- **部署位置（dev-only helper）**：✅ **WP3a 已落地为独立 compose 服务 `station-mock-llm`**（`portal/mock-gateway/`，零依赖 Node，数据面 publish 仅宿主回环 `127.0.0.1:${LLM_GATEWAY_PORT:-4000}`，read_only + cap_drop:ALL 加固）；issue #117 phase 1 仍保留该服务并由它占用 4000，LiteLLM 单独以 `litellm` profile 在 4100 验证；portal-side 切换后再调整端口分配。
- **如何满足「经 Traefik 注入」链路（二选一）**：
  1. **完整演练注入链（推荐）**：P1 开发期**可选启用** `llm.<base>` 路由（与 P3 同形态：`Host(llm.<base>) && ClientIP(<该 FDE 精确 subnet>)` → headers middleware 覆盖 `Authorization` → service 回环 `127.0.0.1:4000`），但注入的是 **mock 哨兵值**（如 `Authorization: Bearer erix-mock`，非真实 key，mock 只校验/忽略该值）；容器 `--add-host llm.<base>:<本 FDE 网关 IP>`、`config.json` 占位 key + `endpoint=https://llm.<base>/v1` 与 P3 **完全一致**。这样 P1 即演练「ClientIP 判身份 → 覆盖伪造 Authorization → 回环到网关」的完整链路，**全程零真实凭据**。
  2. **mock 模式简化（⚠️ 待决策者确认）**：P1 不启用 `llm.<base>` 注入路由，`config.json` 的 `endpoint` 直接指向 mock 回环（容器经 `--add-host` 映射宿主 mock 地址）+ 占位 key。此简化不演练注入链，但**仍满足零真实凭据红线**（占位 key + mock，无真实 key）。生产/P3 一律回到选项 1 的完整链。
- **红线不变**：无论哪个选项，容器 env/文件/镜像里**绝不出现**任何真实 LLM key（`LLM_DEV_API_KEY` 一类变量**删除**）；mock 网关自身也不持有真实 LLM key。凡「P1 开发期临时豁免」的表述一律作废。

---

## 8. readiness 语义（就绪判据）

| 组件 | 「就绪」判据 | 消费方 |
|---|---|---|
| **station-db** | compose healthcheck 只判 **`pg_isready` 接受连接**（现读 compose `:51-56`，**不含**「迁移到 head」）；「迁移已到 head」是 **portal 自己**的 `/healthz` 判的（下一行），不是 DB 容器的健康口径 | portal `depends_on: service_healthy` → portal 才启动监听 |
| **portal** | `/healthz`（= `/api/health`）返回 200 = DB 可达 + 迁移到 head + 无致命初始化错误（`migration_failed` 时返回 503） | compose healthcheck；Traefik 路由自然可服务（portal 未就绪时 502） |
| **station-docker-proxy** | compose healthcheck `GET tcp://…:2375/_ping` 返 ok（§2.3）——但 portal 对它的 `depends_on` 只写 `service_started`，**健康状态不在启动链上**（现状，不是建议） | portal 首次调 Docker API 失败即报错（不依赖 compose 依赖位） |
| **Traefik** | 进程 up + 监听 `TRAEFIK_WEB_PORT`/`TRAEFIK_WEBSECURE_PORT`（宿主 `ss -tln`）+ 静态/动态配置加载无错。`--api=false` 无 in-band ping → 无 healthcheck，靠 restart policy + reconciler 对账检测 | 无 compose 依赖；对账任务判「路由是否生效」 |
| **agentd（FDE 容器）** | ① SSE 下行 `GET /api/internal/stream` 已建立；② 完成启动读（`manifest.json` 校验，user-space §3/§5.4）；③ 首次心跳上报成功（portal `containers.last_heartbeat` 在 45s 内刷新） | portal：`containers.status` 从 `creating` → `running`（心跳为在线证明，runner §4.2） |

> 全链路 readiness 顺序：`station-db` 健康 → `station-portal` 迁移+健康 → portal 注册 healthy → reconciler 写 Traefik 动态配置 → Traefik reload → agentd 连接 SSE + 心跳 → 容器 `running`。

---

## 9. ⚠️ 待决策者确认 + 转派同步点

### 9.1 本文待决策者确认（按 principles §4 倾向，未新造数值）

| # | 事项 | 当前倾向 |
|---|---|---|
| 1 | `postgres:16` / `traefik:v3` / socket-proxy 的具体 patch 号与 digest | 部署期事实，由 env §9 探测后 pin（P1 开发按 env §0，不阻塞）；LiteLLM 已按 issue #117 pin `v1.103.2` + digest |
| 2 | FDE 镜像 cap 精确清单（`--cap-add` 最小集） | 以 FDE 镜像 smoke test 收敛；禁止 `NET_ADMIN`/`SYS_ADMIN`/`SYS_PTRACE` |
| 3 | 容器内用户名固定 `erix` | 固定 `erix`（user-space §2.4 同口径） |
| 4 | 日志轮转 `max-size`/`max-file` 具体值 | env §11.4 运维约定 |

### 9.2 转派同步点（已销账）

| # | 目标文档 | 需同步 |
|---|---|---|
| S2 | `data/model.md` §2.2 | ✅ 已落地：`allocated → active` 定案为「首次 forward-auth 放行」（model.md 已改为定稿口径） |
| S3 | `data/schema.sql` | ✅ 已落地：`users.fde_name` CHECK 与 `schema_migrations` 表均已入库 |
| S4 | `api/portal.md` §9（internal） | 无需新增端口上报端点（§8.6 选 forward-auth 触发，不选 runner 上报）——确认不新增即可 |
| S5 | `docs/README.md` 待补齐清单 | 记录本文为「P1 部署契约」已交付——`deploy/` 已落地并运行（README「现在有什么」已更新），本文是其契约依据 |

---

## 10. 交叉引用

| 主题 | 位置 |
|---|---|
| 主规格（网络/端口/容器模板/分期） | [`fde-platform.md`](fde-platform.md) §5/§8/§12/§15 |
| 网络与访问拓扑（单一事实来源） | [`topology.md`](topology.md) |
| 用户空间物化（UID/权限/原子写） | [`user-space.md`](user-space.md) |
| 容器内进程/凭据/出站协议 | [`runner-integration.md`](runner-integration.md) |
| 部署参数 + 运行时参数 | [`../env.md`](../env.md) §10/§11 |
| 数据模型/状态机 | [`../data/model.md`](../data/model.md) |
