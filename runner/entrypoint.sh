#!/bin/sh
# station-agentd entrypoint（root 启动，PID 2；tini 为 PID 1）。
# 依据：docs/design/deploy-contract.md §6.2（B12/B7）、docs/design/runner-integration.md §2.3（方案 (a)）。
set -e

# M5：healthcheck 心跳信号锚点（agentd 每次成功心跳 touch；启动时创建 = 宽限起点）。
mkdir -p /run/station
touch /run/station/hb-ok
chown 1001:1000 /run/station/hb-ok

# F3：umask 0002——共享 GID 1000 模型下，agentd(1001) 创建的目录/文件必须让 worker(1002) 可写
#（评审实测：默认 0022 时 agentd 建的 worktree 为 2755，worker 1002 写入 Permission denied）。
umask 0002

# #1253：把宿主 CA 库合并进镜像的系统 CA 库（root、drop 到 1001 之前跑 ⇒ 合并后容器内立刻可读）。
# 宿主只读源：/run/station/ca（= 宿主 /etc/ssl/certs，见 portal/shared/jail-mounts.js）。
# 幂等：用成对标记括起追加块，重跑先剥旧块再追 ⇒ 不重复堆叠（restart 会重跑 entrypoint）。
# 挂载缺失/为空 ⇒ 跳过不失败（set -e 下用 `|| true` 兑底，内部走 if 不靠 `&&`）。
merge_host_ca() {
  SRC_DIR=/run/station/ca
  DEST=/etc/ssl/certs/ca-certificates.crt
  BEGIN='# ---- station:host-ca #1253 BEGIN ----'
  END='# ---- station:host-ca #1253 END ----'
  # 挂载目录不存在 ⇒ 跳过（不报错）。
  [ -d "$SRC_DIR" ] || return 0
  TMP=$(mktemp) || return 0
  # 选宿主侧要并入的内容：Debian 布局优先，其次 RHEL 布局，再退回逐个 *.pem。
  if [ -f "$SRC_DIR/ca-certificates.crt" ]; then
    cat "$SRC_DIR/ca-certificates.crt" > "$TMP"
  elif [ -f "$SRC_DIR/ca-bundle.crt" ]; then
    cat "$SRC_DIR/ca-bundle.crt" > "$TMP"
  else
    : > "$TMP"
    for f in "$SRC_DIR"/*.pem; do
      [ -e "$f" ] || continue            # glob 无匹配时保留字面量 ⇒ 跳过
      if grep -q 'BEGIN CERTIFICATE' "$f" 2>/dev/null; then
        printf '\n' >> "$TMP"
        cat "$f" >> "$TMP"
      fi
    done
  fi
  # 没任何证书内容（目录空/没 .pem）⇒ 不碰目标库。
  if ! grep -q 'BEGIN CERTIFICATE' "$TMP" 2>/dev/null; then
    rm -f "$TMP"
    return 0
  fi
  # 目标库：镜像内路径（Debian 镜像本就有；缺则创建，不失败）。
  mkdir -p "$(dirname "$DEST")" 2>/dev/null || true
  [ -f "$DEST" ] || : > "$DEST"
  # 幂等：先用 awk 剥掉上一次写的标记块（整行全等匹配，不需正则转义），再整体追新块。
  if grep -qF "$BEGIN" "$DEST" 2>/dev/null; then
    if awk -v B="$BEGIN" -v E="$END" 'BEGIN{s=0} $0==B{s=1} !s{print} $0==E{s=0}' "$DEST" > "$DEST.tmp" 2>/dev/null; then
      mv "$DEST.tmp" "$DEST"
    else
      rm -f "$DEST.tmp"
    fi
  fi
  {
    printf '%s\n' "$BEGIN"
    cat "$TMP"
    printf '%s\n' "$END"
  } >> "$DEST"
  rm -f "$TMP"
}
merge_host_ca || true

# root → drop 到 erix-agentd(1001)，并以 ambient caps 保留 SETUID/SETGID/KILL：
#   - SETUID/SETGID：agentd fork worker 时切 UID 1002（runner §3/§11.3）；
#   - KILL：agentd 在 lease_lost / stop 时对 worker（不同 UID）发 SIGTERM/SIGKILL（§6.4/§6.5）。
# ⚠ 下面那行 `--bounding-set=-all,+setuid,+setgid,+kill` **未生效**（issue #1290 实测）：收窄 bounding set
#   需要 CAP_SETPCAP，而容器没授它 ⇒ CapBnd 仍是 docker 交进来的 0xe0（所以文档别再写「已收敛」）。
#   真正清能力的动作在**下一跳**：agentd 起 worker 时经 setpriv `--inh-caps=-all --ambient-caps=-all
#   --no-new-privs` 把能力清空（runner/agentd.js 的 buildWorkerSpawn）——ambient 能力会跟过 setuid(2)
#   与 execve，不在那里清，worker（1002）就会拿着这三件去 setuid(0)。
#   保留的三个能力本身仍然必要；其余（CHOWN/DAC_OVERRIDE/FOWNER）在 drop 后不再需要。
exec setpriv \
  --reuid=1001 --regid=1000 --init-groups \
  --bounding-set=-all,+setuid,+setgid,+kill \
  --inh-caps=+setuid,+setgid,+kill \
  --ambient-caps=+setuid,+setgid,+kill \
  node /opt/erix/agentd.js
