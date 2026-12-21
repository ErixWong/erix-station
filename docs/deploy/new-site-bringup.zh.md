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
| 你定了哪几个入口端口，就要在宿主上空闲 | 自带的边缘静态文件绑 `8090`（`web`）、`8443`（`websecure`）与 `9443`（`adminsecure`）（`deploy/traefik/traefik.yml:12`、`:16`、`:29`）；要用 `80`/`443` 的站点得自带一份静态文件（§2.1） | `ss -tlnp` 显示你选的那几个端口上没东西绑（检查形状即 `deploy/README.md` 里那条端口避让自查） |
| 一个泛域名 zone `*.<base>` → 这台主机 | preview 与管理台 host 都在它下解析；preview host 语法是 `<fde>-p-<portLabel>.<base>`（`docs/env.md` §1） | 解析任意一次性名 `probe.<base>`，它答以主机的公网地址 |
| 一张覆盖 `*.<base>` 的证书 | 管理台 host `admin.<base>` **总是**需要 TLS；用户面 `station.<base>` 在你启用 HTTPS 入口之后才需要（§2.1）（`docs/deploy/edge-routing.md` §5） | 你能落一对 `tls.crt`/`tls.key`（落盘与 reload 把手归 `docs/deploy/edge-routing.md` §5 管，此处不重教） |
| 主机前面一个公网入口端口 | 用户从外面访问站点 | 从主机外的机器，`openssl s_client -connect <host>:<secure-port> -servername station.<base>` 在边缘起来**且**TLS 入口已启用后完成握手（§2.1）（已证形状：`docs/deploy/edge-routing.md` §5 末） |
| **所有 WRITABLE 的宿主数据目录**都在 `/docker/fde-station/` 下 | 数据库数据在 `STATION_DB_DIR`，默认 `/docker/fde-station/db`（`deploy/docker-compose.yml` 的 `station-db` 服务）；平台其余 WRITABLE 宿主目录缺省同样落在 `/docker/fde-station/` 下：动态配置 `${TRAEFIK_DYNAMIC_DIR_HOST:-/docker/fde-station/edge/dynamic}`、防火墙 `${FIREWALL_RULES_DIR_HOST:-/docker/fde-station/edge/firewall}`、产物 `${ERIX_ARTIFACTS_ROOT_HOST:-/docker/fde-station/portal/artifacts}`。用户空间根也在同一个根之下——`ERIX_USERSPACE_ROOT_HOST` 默认 `/docker/fde-station/users`（宿主与 portal 容器内同路径，`docs/env.md` §6），因此**已无 `/docker/fde-station/` 之外的 WRITABLE 落点** | `ls -d /docker/fde-station` 存在且对跑 `docker` 的账号可写，**并且**每个 WRITABLE 宿主挂载源都解析到 `/docker/fde-station/` 下——落进仓库工作树（如 `./traefik/...`），或 #1197 之前布局遗留的 `/srv` 落点，正是裸 `ls -d /docker` 会放过的洞。可跑判据：`node --test portal/test/deploy-docker-host-dirs.test.js` 断言 compose 里 dynamic / firewall / artifacts / 用户空间根的缺省恰好是左列那几个 `/docker/...` 字面值且不含 `/srv` |
| 栈需要的 WRITABLE 宿主目录已就位（或首次启动时创建），且对跑 `docker` 的账号可写 | 全新站点需要 `/docker/fde-station/db`、`/docker/fde-station/edge/{dynamic,firewall}`、`/docker/fde-station/portal/artifacts`、`/docker/fde-station/users` 与 `/docker/fde-station/litellm` 就位；用 `mkdir -p` 创建（0755，env §6），或让栈首次启动时创建。⚠ 在跑过 #1216 之前布局的宿主上，目标根里旧布局残留的 D8 期目录（内含 `work/`）会被 `workspaceExists()` 当成真实工位。`deploy/migrate-userspace-to-docker.sh` 扫的是目标根 `/docker/fde-station/users` 加上两个迁移源布局（`/srv/erix/{users,artifacts}` 与看起来像工位的 `/docker/fde-<name>`（至少有 `home`/`projects`/`cache` 之一）、`/docker/station-portal/artifacts`）；脚本两阶段执行（先只读计划、再写），**任何 exit 3 都发生在任何写入之前**：**跨源撞名**（两个源映射到同一目标）一律拒绝（退出码 3，`--allow-existing` 不放行）；目标已存在则未给 `--allow-existing` 时拒绝（退出码 3），给了只是跳过这些项。只在目标根里存在的目录仅作提示：脚本不删任何东西，不要据此清理。旧 `/docker` 根下其它位置（不属于上面两个源）的残留本脚本不扫，需人工处理（用法见 `deploy/README.md`） | `ls -d /docker/fde-station/edge/dynamic /docker/fde-station/edge/firewall /docker/fde-station/portal/artifacts /docker/fde-station/users` 都可解析（或由栈创建），且 `deploy/migrate-userspace-to-docker.sh` 干跑不报意外撞名 |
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

### 2.1 边缘入口端口，以及把用户面改成 HTTPS

Traefik 跑在 **host 网络**上，只读一份静态文件。它的监听地址在 `deploy/traefik/traefik.yml` 里是字面量
（`:8090`、`:8443`、`:9443`），而**该文件里的 `${VAR}` 不会被插值**。这是实测结论，理由写了两处：
`deploy/traefik/traefik.yml:19-25` 与 `deploy/docker-compose.yml:425-429`——带 `--configFile` 时，命令行覆盖
与 Traefik 自家的 `TRAEFIK_ENTRYPOINTS_*_ADDRESS` 环境变量都跑不赢那个文件。

因此一个要用非自带端口的站点必须**同时改两耦合处**（即“改端口要动哪两处”那条规矩，
`docs/deploy/edge-routing.md` §4）：

1. 自带一份带目标 `address:` 值的静态文件，并把 `TRAEFIK_STATIC_HOST` 指向它
   （`deploy/docker-compose.yml` 的 `station-edge` volume）；
2. 在 `deploy/.env` 里设上对应的 `TRAEFIK_WEB_PORT` / `TRAEFIK_WEBSECURE_PORT` / `TRAEFIK_ADMIN_PORT`——
   portal 是用它们推导公开 URL 的（`docs/env.md` §5 与 §10）。

只设端口变量，动的是 **URL**，不动 **监听**；这个错配就是“看起来对但连不上”的根源。

**用户面的 HTTPS 是 opt-in。** `TRAEFIK_SECURE_ENTRYPOINT` 默认为空，`websecure` 上没挂任何 router
（`deploy/docker-compose.yml:199`、`docs/deploy/edge-routing.md` §1，变量自身条目在 `docs/env.md` §10）。
探 `https://` 用户面之前，先把它设成 `websecure` 并落下一张 `*.<base>` 证书
（`docs/deploy/edge-routing.md` §5）。

## 3. 起核心栈（顺序，以及每步"起来了"的判据）

`station-litellm` 是一个 **opt-in profile**——`docker compose up` 不会起它（`profiles: [litellm]`，
`deploy/docker-compose.yml:371`）。核心栈是数据库 → portal → 边缘；portal 声明了对数据库转健康的硬依赖
（`depends_on … service_healthy`，`deploy/docker-compose.yml` 的 `station-portal` 服务），所以 Compose 替你
排好序。

**两种起法——选一种，旗标不一样。** 一个新站点通常吃已发布的镜像，而 digest **不是**一个 tag：
Docker 不允许往它上面构建（`refusing to create a tag with a digest reference`）。所以：

```
# 形状 A —— deploy/.env 里钉了 digest（已部署站点跑的就是这个）：先 pull，再 up 且**不带** --build
docker pull ghcr.io/<org>/erix-station-portal@sha256:<digest>
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d

# 形状 B —— 本地构建 tag（`:local` 引用）：构建后再起
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build

docker compose --env-file deploy/.env -f deploy/docker-compose.yml ps
```

形状 A 就是已文档化的发布→部署顺序（`docs/ops/ci-release.md` §2 第 4 步，它跑的是不带 `--build` 的
`up -d`）；digest 从哪来、两种可接受的引用形状是什么，是那份文档的事，不是本手册的（见 §10）。

`ps` 的输出是第一个"起来了没"的信号：`station-db` 与 `station-portal` 报 `healthy`，`station-edge` 报
`running`。然后逐个面确认：

- **数据库**——它的就绪是容器内的 `pg_isready`（`deploy/docker-compose.yml` 的 `station-db` healthcheck）；
  `ps` 里一行 `healthy` 就是通过。
- **Portal**——只发布到回环，容器端口固定 8080（`deploy/docker-compose.yml` 的 `station-portal` `ports`，
  发布到 `127.0.0.1:<PORTAL_HOST_PORT>`）：
  `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:<PORTAL_HOST_PORT>/healthz` → `200`
  （命令形状出自 `deploy/README.md`；`200` 的含义见 §5）。
- **边缘**——host 网络，所以查宿主的监听 socket：`ss -tln` 显示边缘静态文件里写了哪几个端口就被绑了
  哪几个（自带默认 `:8090`、`:8443`、`:9443`；换过文件见 §2.1）。没有可查的端口映射，因为在
  `network_mode: host` 下 Docker 丢弃已发布端口——`docs/deploy/edge-routing.md` §4。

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
docker compose --env-file deploy/.env -f deploy/docker-compose.yml exec station-portal \
  node portal/src/cli.js migrate
```

**在能连到数据库的地方跑。** `station-db` 不对宿主发布端口，而 CLI 的 `DATABASE_URL` 缺省是
`postgres://station:station@127.0.0.1:5432/station`（`deploy/docker-compose.yml` 的 `station-db` 没有
`ports:` 段；`portal/src/config.js:236`），所以在宿主上直接跑 `npm run db:migrate` 是去敲一个不在那里的
socket。portal 容器里的连接设置——以及下一段要说的那个角色——已经是部署好的那份。如果你真的从能
触及数据库的宿主上跑，先 export `MIGRATE_DATABASE_URL` 与 `PLATFORM_DB_USER`。

那就是 `migrate` 子命令——与 `npm run db:migrate` 跑的是同一块代码，只是换了个能连到库的位置。
**角色前提：** 迁移连接必须是平台
数据库角色，不是超级用户。portal 容器已经把 `MIGRATE_DATABASE_URL` 指向那个角色
（`deploy/docker-compose.yml:171`），而 `00-init.sh` / `bootstrap.sql` 把每张业务表与序列都重新指派给它。你手工拿一条**超级用户**连接去跑时，结果并不是一句
"失败"——自 issue #280 起，runner 会按固定优先级解析迁移身份，并在碰任何 DDL 之前把身份修回来：

- **优先级**（`portal/src/migrate.js:64-71`）：显式点名的角色（注入的 `platformRole`，或
  `PLATFORM_DB_USER`）> 迁移连接自己的用户 > 从库里量出的属主。与当前角色同名的候选项**按"没点名"
  处理**并跳过，于是一条 bootstrap 超级用户连接会落到"量出的属主"那一档
  （`portal/src/migrate.js:74-79`），在增量迁移循环之前发 `SET ROLE`。
- **compose 路径**：连接本身就是平台角色 ⇒ 无副作用，连一条 `SET ROLE` 都不发
  （`portal/src/migrate.js:96`）。
- **手工拿超级用户连接跑**：被"量出的属主"那一档接住，本次运行仍以平台角色进行。别把这读成
  "超级用户也没关系"：它能跑通，只因为 `bootstrap.sql` 已经把每个业务对象的属主改给了平台角色
  ——那正是上一段在讲的事。
- **点名的角色担不了**（比如 `PLATFORM_DB_USER` 指向一个本连接不属于它的角色）：快速失败，报错会点名
  `MIGRATE_DATABASE_URL` 与两个角色（`portal/src/migrate.js:103`），不会硬着头继续磨。

runner 为什么不肯"以连接者的身份继续跑"：这是 PostgreSQL 的硬约束，不是本项目的洁癖。
`ALTER SEQUENCE … OWNED BY` 要求序列与表同属主，而 `CREATE SEQUENCE` 把新序列给当前连接角色；两者一撞，
整个迁移死在 `0016-transcript-append-seq.sql`，
报 `sequence must have same owner as table it is linked to`（`deploy/migrations/README.md:177`）。
任何 `… OWNED BY` 形状的 DDL 都是同一回事——0016 只是它第一个咬人的地方——而快速失败的存在，
正是为了不让运维去读那条 PG 内部报错（`portal/src/migrate.js:83`）。

- 不管你在哪个分支上，改法都是一个：再跑之前，把 `MIGRATE_DATABASE_URL`（或 runner 读的
  `PLATFORM_DB_USER`）指向平台角色。

**迁移账本**是表 `schema_migrations`（列 `version` 与 `checksum`）。怎么看它：

```
docker compose --env-file deploy/.env -f deploy/docker-compose.yml exec station-db \
  psql -U station -d <POSTGRES_DB> -c 'SELECT version FROM schema_migrations ORDER BY version'
```

**迁移只追加；已跑过的文件不许改字节。** runner 为每个已应用的记录一个 `sha256`，当记下的 checksum
不再匹配时**拒绝启动**（增量文件见 `portal/src/migrate.js:346-348`，冻结的 baseline
`docs/data/schema.sql` 见 `portal/src/migrate.js:318-322`）。所以改一个已应用的迁移——哪怕一行注释——
就会在它下次启动时弄坏每个现存数据库（一次只改注释的编辑就正好干过这事；见
`deploy/migrations/README.md` "What to do when the baseline checksum mismatches (the recovery path, issue #977)"）。新的 schema 演进永远是
`deploy/migrations/` 里一个**新**文件。

## 5. 健康检查

```
docker compose --env-file deploy/.env -f deploy/docker-compose.yml exec station-portal \
  node portal/src/cli.js healthcheck
```

**在 portal 容器里跑它**（或在你就的地方 export `PORT=<PORTAL_HOST_PORT>`）：该命令探
`127.0.0.1:${PORT}`，而 `PORT` 缺省是 `8080`（`portal/src/cli.js:410`、`portal/src/config.js:234`），那是
容器自己的地址；而宿主看到的是 `127.0.0.1:<PORTAL_HOST_PORT>`（默认 `18080`，
`deploy/docker-compose.yml:158`）。在宿主上裸跑，它敲的是 `8080`，什么也找不到，于是退非零——
而此时部署好的服务完全健康。

那就是 `healthcheck` 子命令（`npm run healthcheck` 跑的也是它，前提是 `PORT` 对得上）。它实际做的事：
该命令取 `http://127.0.0.1:<port>/healthz`，只在 HTTP `200` 时退 `0`（`portal/src/cli.js` 的 `healthcheck`）。
`/healthz` 的 `200` 意味着数据库可达**且**迁移到了 head——那个就绪在服务端判定，所以一个还没迁移完的站点
答 `503`，不是 `200`（`docs/design/deploy-contract.md` §2.3 / §8）。这也是 Compose 文件接上的容器
healthcheck（`deploy/docker-compose.yml` 的 `station-portal` healthcheck）。

## 6. 第一个人，以及管理面

第一个运维由 bootstrap 命令创建（没有一条注册路径能授予第一个 admin——`docs/env.md` §4.1）：

```
docker exec -i station-portal node portal/src/cli.js bootstrap-admin --login <login> --password <temp>
```

（形状出自 `deploy/README.md`。）它创建第一个 active admin，然后打印两样必须当场抓住的东西——因为它们
只在那一次显示：口令行——你没给 `--password` 时是 `generated password:`（CLI 现造一个一次性值，
`portal/src/cli.js:266-271`），你给了则是 `password:`（`portal/src/cli.js:289`）——以及一行 TOTP
provisioning URI（`portal/src/cli.js:295`）。重跑这条命令会停在 `已有 active admin`，除非你加
`--allow-extra`（`portal/src/cli.js:260-262`）。后续的人从管理台添加；今天的第二因素是 TOTP，
登录配邮件码（当前认证面见 `docs/env.md` §4.1）。

管理台是一个独立的 host 与端口：`admin.<base>`，在边缘的 `adminsecure` 入口、端口 `9443`——这是自带默认
值，写死在边缘静态文件里（`docs/deploy/edge-routing.md` §1）；站点非要把管理台入口换地方就按 §2.1 改，
下面每一个 `9443` 届时都换成你自己的端口。验它经由边缘应答，而不是直连 IP：

```
curl -s -o /dev/null -w '%{http_code}\n' -k --resolve admin.<base>:<admin-port>:127.0.0.1 https://admin.<base>:<admin-port>/
```

（`--resolve` 的形状、以及为什么裸 IP 过不了证书检查，都在 `docs/deploy/edge-routing.md` §5。）这条探测故意
带 `-k`：在你落证书之前，应答来自 Traefik 内置的**自签**证书，不加 `-k` 时 curl 会卡在 TLS 验证上并且
根本不给 HTTP 状态码。落下你的 `*.<base>` 证书后就去掉 `-k`，并期待一次被验证的握手（落盘：
`docs/deploy/edge-routing.md` §5）。

**脚本与自动化用的是与人不同的账号形态：** 一个专用的自动化账号，不是人的交互登录，也不是
bootstrap admin。写形态，不写具体用户名。**今天这个账号像浏览器那样认证**：`POST /api/auth/login`，
然后吃会话 cookie。签发 / 列表 / 吊销 token 那几个端点在服务里是**关着的**
（`portal/src/http.js:102`，`TOKEN_ROUTES_ENABLED`），所以没有任何路由能发给你一枚 API token，也没有任何
CLI 子命令能签一枚——所以上面那个会话登录才是已文档化的形状。**Bearer 那道缝本身仍然有效：**一个带有效且未吊销 token、**且不与会话 cookie 同现**的
`Authorization: Bearer` 请求能认证通过，并拿到 `X-Auth-Method: api_token`
（`portal/src/http.js:6008-6019`，由 `portal/test/api-tokens.test.js:284` 钉住）——同一个请求上两种凭证
二选一：cookie **与** Bearer 同现会被拒为 `400` `ambiguous_credential`
（`portal/src/http.js:5997-6000`，由 `portal/test/api-tokens.test.js:276` 钉住）。所以存量 token
不是死凭据——只是今天没法经 API 新建它。自动化持有的那份凭据不进仓库，权限 `600`。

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
| 1 | 边缘在你定的端口上监听 | `ss -tln` | 你的边缘静态文件里那几个端口被绑了——自带默认 `:8090`（`web`）、`:8443`（`websecure`）、`:9443`（`adminsecure`）；换过文件见 §2.1 |
| 2 | Portal 就绪 | `docker compose --env-file deploy/.env -f deploy/docker-compose.yml exec station-portal node portal/src/cli.js healthcheck` | 退 `0`（意味着 DB 可达 + 迁移到 head，§5） |
| 3 | 用户面应答 | `curl -s -o /dev/null -w '%{http_code}\n' -k --resolve station.<base>:<secure-port>:127.0.0.1 https://station.<base>:<secure-port>/` | `200`（那个 SPA）。需 `TRAEFIK_SECURE_ENTRYPOINT=websecure`（§2.1）；没设就改用 `http://` 探 `web` 端口 |
| 4 | 登录通 | 从管理台 host `https://admin.<base>:<admin-port>/`（自带默认 `9443`；换过端口见 §2.1），以 bootstrap admin 登录 | 控制台加载并显示已登录用户 |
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
- 起停顺序与常见排障：登在 `docs/README.md` 里那份仍欠的 runbook 条目 **§D6**（那条也列了它的职责
  已被哪些活文档接管）。

**这份手册有意不复制的东西**（好让真相留在一处）：

- 发布流水线与 digest pin 机理 → `docs/ops/ci-release.md` §2
- 监控开关与保留策略 → `docs/ops/system-metrics.md`
- 空闲 DB 负载的测量基线 → `docs/ops/db-idle-load.md`
- 怎么读一张被修复的账本 → `docs/ops/ledger-brick-inspection.md`
- 路由内部机理（router 优先级、deny 实现、证书 reload）→ `docs/deploy/edge-routing.md`
- 每一个参数及其值的完整清单 → `docs/env.md`
