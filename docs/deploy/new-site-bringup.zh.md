# 从零在一台裸机上建一个新站点

> **语言：** [English](new-site-bringup.md) · 简体中文

> **这份手册为谁写。** 一个海外站点的运维，从没看过这份代码：一台空白裸机（他自己的 Linux、能出网、
> 有域名与一个公网入口）、没人远程帮忙。目标是自己把平台建起来并向自己证明它建对了。下面每条行为断言都带
> `file:line`；每条命令都核实过确实存在（在脚本/CLI 里打开过，或照此跑过）。尖括号里的占位（`<base>`、
> `<PORTAL_HOST_PORT>`、`<fde>`）由运维填；本文任何地方都不出现真实密钥值。
>
> **这份手册不是什么。** 它不重抄它指过去的活文档。发布 / digest pin 规则、监控开关、空闲 DB 读法、
> 账本修复读法、路由内部机理、参数全量清单，都在 §10 列为"本文不复制"并写明了各自的归属。

## 0. 一个站点是什么，以及你必须已经握有的资源

一个"站点"就是**一台**主机上一套自足的平台：一个 Postgres（`station-db`）、portal 服务（`station-portal`）、
一个加固过的 Docker API 代理（`station-docker-proxy`）、一个边缘路由（`station-edge`），以及——只有你
开启时才有——一个 LLM 网关（`station-litellm`）。其余皆可丢弃：用户工作容器由平台创建和销毁，可从数据库
加宿主目录重建（三条不变式，`AGENTS.md` §2）。

**现在**就逐条核对每个前置，在任何拷码之前。每条都是一个能跑的命令，附一个通过时的答案形状。

| 资源 | 为什么 | 现在就验（命令 → 期望） |
|---|---|---|
| Docker Engine + Compose v2 | 整栈跑在 Compose 上 | `docker version` 与 `docker compose version` → 都打出版本、无报错 |
| 宿主 80 与 443 空闲 | 边缘在生产监听它们（`TRAEFIK_WEB_PORT=80`，`docs/env.md` §5） | `ss -tlnp` 显示没有东西绑在 `:80`/`:443`（检查形状即 `deploy/README.md` 里那条端口避让自查） |
| 一个泛域名 zone `*.<base>` → 这台主机 | preview 与管理台 host 都在它下解析；preview host 语法是 `<fde>-p-<portLabel>.<base>`（`docs/env.md` §1） | 解析任意一次性名 `probe.<base>`，它答以主机的公网地址 |
| 一张覆盖 `*.<base>` 的证书 | 管理台 host `admin.<base>` 与用户面 `station.<base>` 都要 TLS（`docs/deploy/edge-routing.md` §5） | 你能落一对 `tls.crt`/`tls.key`（落盘与 reload 把手归 `docs/deploy/edge-routing.md` §5 管，此处不重教） |
| 主机前面一个公网 443 | 用户从外面访问站点 | 从主机外的机器，`openssl s_client -connect <host>:443 -servername station.<base>` 在边缘起来后完成握手（已证形状：`docs/deploy/edge-routing.md` §5 末） |
| 宿主数据目录在 `/docker/<name>/` 下 | 数据库数据在 `STATION_DB_DIR`，其默认是 `/docker/station-db`（`deploy/docker-compose.yml` 的 `station-db` 服务） | `ls -d /docker` 存在且对跑 `docker` 的账号可写；用户空间根（`ERIX_USERSPACE_ROOT_HOST`，默认 `/srv/erix/users`，`docs/env.md` §6）同理 |
| 出网到模型上游 | 模型调用离开主机 | 从主机，一个到你上游 provider host 的 HTTPS 请求返回一次 TLS 握手；每容器出网策略见 `docs/env.md` §6 |

## 1. 取代码与依赖

```
git clone <repository url> && cd <repository>
npm ci
```

`npm ci` 从锁文件安装（有 `package-lock.json`）；Node 必须 `>=22`（`package.json` 的 `engines`）。
portal 的前端在你构建它时有它自己的安装步骤（`npm run check:frontend` 驱动
`npm --prefix portal/frontend`）。

**worktree 的坑（这个仓库就是这么开发的）。** 每个 git worktree 自带**它自己的**
`node_modules`；依赖不在 worktree 之间共享，一个没有 `node_modules` 的 worktree 什么都跑不了。若你用
`git worktree add` 建的这份检出，先**在那个目录里**跑 `npm ci`，再指望任何 `npm run …` 能用。

## 2. 填写 `deploy/.env`

从模板起步，把它设为除属主外谁都读不到（模板自己的表头行就这么写："含口令的 .env 文件权限必须为 600"）：

```
cp deploy/.env.example deploy/.env
chmod 600 deploy/.env
```

值分三类。不要把任何真实密钥值放进任何被跟踪的文件。

**必填、无缺省——缺了 Compose 就拒绝 `up`**（`${VAR:?}`，issue #643）。这三个引用在
`deploy/docker-compose.yml` 里没有兜底，所以它们空着时栈起不来：

- `STATION_PORTAL_IMAGE`（镜像引用，`deploy/docker-compose.yml:135`）
- `STATION_DOCKER_PROXY_IMAGE`（`deploy/docker-compose.yml:70`）
- `FDE_IMAGE`（还以精确匹配驱动代理的 `IMAGE_ALLOWLIST`，`deploy/docker-compose.yml:98` 与 `:322`）

每个接受两种形态：一个本地构建 tag（`…:local`），或一个 pin 死的 digest（`…@sha256:<digest>`）——
一个部署好的站点 pin digest（见 `docs/ops/ci-release.md` §2、`deploy/.env.example` 的 "镜像 pin"）。

**必须换掉的占位——出厂缺省是一个 `change-me` 值，不是真值。** 这些在 `deploy/.env.example` 里默认成
`change-me` 式字符串，必须在首次 `up` 之前换成运维自生的密钥：

- 三个数据库口令（`POSTGRES_PASSWORD`、`PLATFORM_DB_PASSWORD`、`PORTAL_DB_PASSWORD`）：全都默认成
  `change-me-dev-only`
- `SESSION_SIGNING_KEY`：默认是 `erix-station-dev-signing-key-change-me`
- 若你要用网关：`LITELLM_MASTER_KEY`（必须以 `sk-` 开头）、`LITELLM_SALT_KEY`、`LITELLM_DB_PASSWORD`
  在模板里是空的

值从哪来：由你生成（每个密钥取一个强随机值）。设 `COOKIE_PROFILE=prod`，使会话 cookie 是带 `Secure` 的
`__Host-` 变体（模板的 `dev-http` 只用于本机 HTTP）。**一旦模型或凭据存在，`LITELLM_SALT_KEY` 就不能
再改**（它加密存下来的凭据值——`deploy/litellm/README.md` 末）。

## 3. 起核心栈（顺序，以及每步"起来了"的判据）

`station-litellm` 是一个 **opt-in profile**——`docker compose up` 不会起它（`profiles: [litellm]`，
`deploy/docker-compose.yml:371`）。核心栈是数据库 → portal → 边缘；portal 声明了对数据库转健康的硬依赖
（`depends_on … service_healthy`，`deploy/docker-compose.yml` 的 `station-portal` 服务），所以 Compose 替你
排好序。

```
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build
docker compose --env-file deploy/.env -f deploy/docker-compose.yml ps
```

`ps` 的输出是第一个"起来了没"的信号：`station-db` 与 `station-portal` 报 `healthy`，`station-edge` 报
`running`。然后逐个面确认：

- **数据库**——它的就绪是容器内的 `pg_isready`（`deploy/docker-compose.yml` 的 `station-db` healthcheck）；
  `ps` 里一行 `healthy` 就是通过。
- **Portal**——只发布到回环，容器端口固定 8080（`deploy/docker-compose.yml` 的 `station-portal` `ports`，
  发布到 `127.0.0.1:<PORTAL_HOST_PORT>`）：
  `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:<PORTAL_HOST_PORT>/healthz` → `200`
  （命令形状出自 `deploy/README.md`；`200` 的含义见 §5）。
- **边缘**——host 网络，所以查宿主的监听 socket：`ss -tln` 显示 `:80` 与 `:443` 被绑（边缘没有可查的端口
  映射，因为在 `network_mode: host` 下 Docker 丢弃已发布端口——`docs/deploy/edge-routing.md` §4）。

只有当你想要模型路由时才起网关；它默认关：

```
docker compose --env-file deploy/.env --profile litellm -f deploy/docker-compose.yml up -d station-litellm
curl -fsS http://127.0.0.1:<LITELLM_HOST_PORT>/health/readiness
```

（就绪形状出自 `deploy/litellm/README.md`；网关是唯一的 LLM 通路，所以若一个站点不需要模型，你尽可把
这个 profile 整个关掉。）

## 4. 跑迁移

portal 在启动时应用迁移（`MIGRATE_ON_START=1`，`deploy/docker-compose.yml` 的 `station-portal` env）。
你也可以自己驱动它们，而一个新站点应当亲手验一次：

```
npm run db:migrate
```

那就是 `node portal/src/cli.js migrate`（`package.json` 的 scripts）。**角色前提：** 迁移连接必须是平台
数据库角色，不是超级用户。portal 容器已经把 `MIGRATE_DATABASE_URL` 指向那个角色
（`deploy/docker-compose.yml:171`），而 `00-init.sh` / `bootstrap.sql` 把每张业务表与序列都重新指派给它。
若你手工跑的是一条超级用户连接而非平台角色，这次运行会**失败**——这是实测行为，不是假设：

- 你会看到什么：runner 在应用增量迁移前切换它的身份到平台角色，若切不过去就快速失败
  （`portal/src/migrate.js` 的 `enterMigrationRole`，以及错误文本 `portal/src/migrate.js:102-109`）。底层的
  数据库报错是 `ALTER SEQUENCE … OWNED BY` 被拒，因为序列与它的表属主不同，撞在迁移
  `0016-transcript-append-seq.sql`（`deploy/migrations/README.md` 的"迁移身份"）。
- 为什么超级用户会触发它：只设了 `DATABASE_URL`（没有 `MIGRATE_DATABASE_URL`）时，runner 回退到
  `DATABASE_URL`，那是 bootstrap 超级用户，所以这条手工路径总是对不上 `bootstrap.sql` 刚设好的属主
  （`deploy/migrations/README.md` 的"迁移身份"）。
- 怎么改对：再跑之前，把 `MIGRATE_DATABASE_URL`（或 runner 读的 `PLATFORM_DB_USER`）指向平台角色。

**迁移账本**是表 `schema_migrations`（列 `version` 与 `checksum`）。怎么看它：

```
docker compose --env-file deploy/.env -f deploy/docker-compose.yml exec station-db \
  psql -U station -d <POSTGRES_DB> -c 'SELECT version FROM schema_migrations ORDER BY version'
```

**迁移只追加；已跑过的文件不许改字节。** runner 为每个已应用的记录一个 `sha256`，当记下的 checksum
不再匹配时**拒绝启动**（增量文件见 `portal/src/migrate.js:346-348`，冻结的 baseline
`docs/data/schema.sql` 见 `portal/src/migrate.js:318-322`）。所以改一个已应用的迁移——哪怕一行注释——
就会在它下次启动时弄坏每个现存数据库（一次只改注释的编辑就正好干过这事；见
`deploy/migrations/README.md` "baseline 校验和失配了怎么办"，issue #977）。新的 schema 演进永远是
`deploy/migrations/` 里一个**新**文件。

## 5. 健康检查

```
npm run healthcheck
```

那就是 `node portal/src/cli.js healthcheck`（`package.json` 的 scripts）。它实际做的事：该命令取
`http://127.0.0.1:<port>/healthz`，只在 HTTP `200` 时退 `0`（`portal/src/cli.js` 的 `healthcheck`）。
`/healthz` 的 `200` 意味着数据库可达**且**迁移到了 head——那个就绪在服务端判定，所以一个还没迁移完的站点
答 `503`，不是 `200`（`docs/design/deploy-contract.md` §2.3 / §8）。这也是 Compose 文件接上的容器
healthcheck（`deploy/docker-compose.yml` 的 `station-portal` healthcheck）。

## 6. 第一个人，以及管理面

第一个运维由 bootstrap 命令创建（没有一条注册路径能授予第一个 admin——`docs/env.md` §4.1）：

```
docker exec -i station-portal node portal/src/cli.js bootstrap-admin --login <login> --password <temp>
```

（形状出自 `deploy/README.md`。）它以 bootstrap 超级用户跑，创建第一个 active admin，并打印一个生成口令
与一行 TOTP provisioning——当场抓住它们，只在那一刻显示。后续的人从管理台添加；今天的第二因素是 TOTP，
登录配邮件码（当前认证面见 `docs/env.md` §4.1）。

管理台是一个独立的 host 与端口：`admin.<base>`，在边缘的 `adminsecure` 入口、端口 `9443`
（`docs/deploy/edge-routing.md` §1）。验它经由边缘应答，而不是直连 IP：

```
curl -s -o /dev/null -w '%{http_code}\n' --resolve admin.<base>:9443:127.0.0.1 https://admin.<base>:9443/
```

（`--resolve` 的形状、以及为什么裸 IP 过不了证书检查，都在 `docs/deploy/edge-routing.md` §5。）在一个还没
落证书的初次部署上，它经 Traefik 内置的自签证书应答；落下你的 `*.<base>` 证书后它就被信任（落盘：
`docs/deploy/edge-routing.md` §5）。

**脚本与自动化用的是与人不同的账号形态：** 一个持有 API token 的专用自动化账号，不是人的交互登录，也不是
bootstrap admin。写形态，不写具体用户名或 token 路径——token 在管理面创建，由自动化以 `600` 保存。

## 7. 建第一个用户工作容器

工作容器由平台创建（portal 经由 `station-docker-proxy` 调 Docker API），不是手工建。从 UI 看，为一个用户
开一个会话就置备了他们的容器。运维侧的命令形态，若你需要直接用它，是
`node portal/src/cli.js provision-fde --fde-name <fde>`（`portal/src/cli.js`）。

关于这些容器有两点是平台的要旨，你不许把它们"修好"：

- **容器的端口由平台分配，且不 publish 到宿主。** 数据库（`port_allocations`）是真相；宿主上没有东西绑它们
  （`AGENTS.md` §2，不变式 1；`docs/env.md` §5）。访问只经由边缘（`AGENTS.md` §2，不变式 2）。
- **每个容器对网关白名单有自己的模型 key。** 改一个 key 能用什么是原地更新白名单——不要重铸 key
  （`AGENTS.md` §4.2）。网关只发布一个 LLM service；那是唯一的模型通路（`deploy/litellm/README.md`）。

## 8. 上线验收清单（交付物——每一行都可跑）

除非另述，从宿主跑这些；期望输出就是通过形状。

| # | 检查 | 命令 | 期望形状 |
|---|---|---|---|
| 1 | HTTPS 入口通 | `ss -tln` | `:80` 与 `:443` 被边缘绑 |
| 2 | Portal 就绪 | `npm run healthcheck` | 退 `0`（意味着 DB 可达 + 迁移到 head，§5） |
| 3 | 用户面应答 | `curl -s -o /dev/null -w '%{http_code}\n' --resolve station.<base>:443:127.0.0.1 https://station.<base>/` | `200`（那个 SPA） |
| 4 | 登录通 | 从管理台 host `https://admin.<base>:9443/`，以 bootstrap admin 登录 | 控制台加载并显示已登录用户 |
| 5 | 一个会话跑出一个 run | 在 UI 里开一个会话发一条消息 | 出现一个 run 并流式；容器存在（`docker ps` 显示 `fde-<fde>`） |
| 6 | 事件流收得到 | 打开该会话的 events（portal 提供的那个 SSE 面） | events 到达；带一个游标重连不会从头重放 |
| 7 | 不变式：没有 publish 端口 | `docker inspect -f '{{json .NetworkSettings.Ports}}' fde-<fde>` | `{}` / null——没有东西 publish 到宿主 |
| 8 | 不变式：没有 Docker socket | `docker inspect -f '{{range .Mounts}}{{.Source}} {{end}}' fde-<fde>` | 列表里没有 `/var/run/docker.sock`（只有代理挂它） |
| 9 | 不变式：不持平台密钥 | `docker inspect -f '{{json .Config.Env}}' fde-<fde>` | 平台 DB 口令或 `SESSION_SIGNING_KEY` 一个都不出现 |
| 10 | 不变式：绕过边缘不可达 | 直连一个已分配的 preview 端口（不经边缘） | 被拒 / 被拒连——不经边缘够到平台是个 bug，不是近路（`AGENTS.md` §2，不变式 2） |
| 11 | 模型调用只经网关 | 从容器内解析 LLM host `llm.<base>`，并记下上游 host 不在容器出网白名单上 | 出网模型流量只到网关（`docs/env.md` §6 出网；`deploy/litellm/README.md`） |

检查 1–2 在宿主侧；3–6 是人的通路；7–11 是你在任何改动后都必须能重新证明的不变式。

## 9. 回滚

- **应用侧——按 digest pin，靠改 pin 回退。** 规则在 `docs/ops/ci-release.md` §2；本手册不重抄它们。
- **schema 侧——唯一事实。** 迁移是前滚制：没有"down"。所以**回滚 schema 等于恢复一份备份**，不是撤销
  迁移。runner 在一个已应用文件的字节变了时拒绝启动（§4），那是同一事实从另一面的样子。
- **备份是站点的前置责任，不是本项目的交付物。** 上线之前站点必须已经在跑一个整库备份，并且必须
  **完成过一次恢复演练**（把一份备份恢复进一个备用数据库并确认它能服务）。本项目是否自己交付一个备份脚本
  尚未裁决，挂在 **issue #1084**——本手册不预判它。要备份的平台自己的数据位置是数据库数据目录
  （`STATION_DB_DIR`）与用户空间根（`ERIX_USERSPACE_ROOT_HOST`）。

## 10. 出问题去看的去处（以及这份手册不复制什么）

指路——每份归属文档各写它自己的职责：

- 入口、host、deny 矩阵、证书：`docs/deploy/edge-routing.md`。
- 发布与 digest-pin 部署/回滚规则：`docs/ops/ci-release.md`。
- 监控开关、保留策略、加一块盘的过程：`docs/ops/system-metrics.md`。
- 空闲数据库负载的读法：`docs/ops/db-idle-load.md`。
- 怎么看一张被修复的账本 / brick inspection：`docs/ops/ledger-brick-inspection.md`。
- 全量的部署参数清单：`docs/env.md` §11。
- 起停顺序与常见排障（那份仍欠的 runbook，issue §D6）：见 `docs/README.md`。

**这份手册有意不复制的东西**（好让真相留在一处）：

- 发布流水线与 digest pin 机理 → `docs/ops/ci-release.md` §2
- 监控开关与保留策略 → `docs/ops/system-metrics.md`
- 空闲 DB 负载的测量基线 → `docs/ops/db-idle-load.md`
- 怎么读一张被修复的账本 → `docs/ops/ledger-brick-inspection.md`
- 路由内部机理（router 优先级、deny 实现、证书 reload）→ `docs/deploy/edge-routing.md`
- 每一个参数及其值的完整清单 → `docs/env.md`
