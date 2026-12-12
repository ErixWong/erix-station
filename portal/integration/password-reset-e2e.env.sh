#!/usr/bin/env bash
# issue #1034 pwreset-e2e 的**隔离 env 入口**（唯一一份；不要再手抄到 /tmp）。
#
# 为什么要有它：本腿与 wp 系列一样**必须显式带隔离 env**（缺任一 `assertIsolatedEnvironment` 硬失败），
#   否则一次误跑就会对共享 dev 栈 `down -v`。但清单有十几项、且派生项容易漏（`STATION_*_NAME` 少一个
#   就是与共享栈撞名）⇒ 收在一个文件里，`npm run test:integration:pwreset` 直接用它。
#
# 用法：
#   npm run test:integration:pwreset                # 走 package.json 的那条（推荐）
#   bash portal/integration/password-reset-e2e.env.sh node --test portal/integration/password-reset-e2e.mjs
#   source portal/integration/password-reset-e2e.env.sh   # 只导出、自己接着跑
#
# 端口取值是**实测空闲**的（18080/8090/8443/4100 被共享 dev 栈占着，绝不能碰）。
set -a
# 基础镜像 / 密钥 / POSTGRES_IMAGE / TRAEFIK_IMAGE / FDE_IMAGE / BASE_DOMAIN 等从 deploy/.env 取
# shellcheck disable=SC1091
source "$(dirname "$0")/../../deploy/.env"
set +a

# ---- 隔离覆盖（与共享栈不重名的栈 id / 容器名 / 数据目录 / 端口）----
export STATION_STACK_ID=pwreset-e2e
export COMPOSE_PROJECT_NAME=pwreset-e2e
export STATION_DB_DIR=/tmp/station-db-pwreset-e2e
export STATION_DB_NAME=station-db-pwreset-e2e
export STATION_PORTAL_NAME=station-portal-pwreset-e2e
export STATION_LITELLM_NAME=station-litellm-pwreset-e2e
export STATION_DOCKER_PROXY_NAME=station-docker-proxy-pwreset-e2e
export STATION_EDGE_NAME=station-edge-pwreset-e2e
export PORTAL_HOST_PORT=18081
export TRAEFIK_WEB_PORT=8091
export TRAEFIK_WEBSECURE_PORT=8444
export TRAEFIK_ADMIN_PORT=19443
export LITELLM_HOST_PORT=4101
# 本腿额外用到：宿主假 SMTP sink 监听口（portal 容器经后端网络网关 IP 回连宿主）
export SMTP_SINK_PORT=2526
# 后端子网：172.32.0.0/24 是共享栈段（护栏禁用），换 172.42。
export BACKEND_SUBNET=172.42.0.0/24
export FDE_POOL=large
# 镜像 tag：portal/proxy 由 compose --build 现场构建成栈唯一 tag；FDE 用 tag 形态（本腿不建 FDE 容器）。
export STATION_PORTAL_IMAGE=erix-station/portal:pwreset-e2e
export STATION_DOCKER_PROXY_IMAGE=erix-station/fde-proxy:pwreset-e2e
export FDE_IMAGE=erix-station/fde:pwreset-e2e
export FDE_DEV_MODE=1
# LLM_GATEWAY_HOST 必须对齐隔离栈的 LiteLLM publish 口（护栏会拿 process.env 比对）。
export LLM_GATEWAY_HOST=http://127.0.0.1:4101
# FDE_IPAM_POOLS / FDE_IPAM_POOL_LARGE 由 applyStackIpamPoolEnv(栈 id) 派生（护栏认派生值，手抄会漂）。
FDE_IPAM_EXPORTS="$(node -e 'import("./portal/integration/lib/isolated-env.mjs").then((m)=>{m.applyStackIpamPoolEnv(process.env);process.stdout.write("export FDE_IPAM_POOLS="+process.env.FDE_IPAM_POOLS+"\nexport FDE_IPAM_POOL_LARGE="+process.env.FDE_IPAM_POOL_LARGE+"\n")})')"
set -a
eval "$FDE_IPAM_EXPORTS"
set +a

# 有参数 ⇒ 在当前 env 下直接执行（`npm run ...` 走这条）
if [ "$#" -gt 0 ]; then
  exec "$@"
fi
