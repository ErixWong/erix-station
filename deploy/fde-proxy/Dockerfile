# 自研 admission proxy（替换 tecnativa/docker-socket-proxy）。
# 运行用户：root（uid 0，cap_drop ALL + no-new-privileges 由 compose 施加）；
# docker.sock 挂载 owner 为 root，cap_drop 后仍按 owner 权限可读（deploy-contract §5 加固语义）。
#
# #1197 里程碑 2B：proxy 不再自写 `fde-` 前缀 / 段名校验，而是 import `portal/shared` 的单一真值
# （user-space-dir.js / jail-mounts.js）。因此构建上下文从 `./fde-proxy` 扩到仓库根（compose
# `context: ..` / `dockerfile: deploy/fde-proxy/Dockerfile`），且镜像内保持与仓库一致的相对目录结构，
# 让 server.js 里的 `import '../../portal/shared/...'` 能解析到同层的 portal/shared。
# 仍不装任何 npm 依赖（只 import node: 内置与仓库内源码），保持原“无外部依赖”性质。
FROM node:22-alpine

WORKDIR /app
# 保持仓库相对布局：server.js 的 `../../portal/shared/...` 才能命中。
COPY portal/shared/user-space-dir.js ./portal/shared/user-space-dir.js
COPY portal/shared/jail-mounts.js ./portal/shared/jail-mounts.js
COPY deploy/fde-proxy/server.js ./deploy/fde-proxy/server.js

ENV PORT=2375
EXPOSE 2375

WORKDIR /app/deploy/fde-proxy
CMD ["node", "server.js"]
