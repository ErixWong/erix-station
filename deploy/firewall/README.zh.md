# deploy/firewall/ — 宿主侧防火墙应用（脚本 + systemd 单元）

> **语言：** [English](README.md) · 简体中文

分层防火墙（issue #1163）的宿主那一半。portal reconciler 负责**生成**规则
（`portal/src/firewall.js` → `rules.v4`，一份只含两个 own chain `STATION-INPUT` /
`STATION-DOCKER-USER` 定义与规则的 `iptables-restore` 片段，**不含**跳转行）；本目录里的东西负责以
root 在宿主上**应用**：建 own chain、校验文件、提交，并挂上两条跳转（`INPUT` → `STATION-INPUT`、
`DOCKER-USER` → `STATION-DOCKER-USER`），跳转规则带 comment 标记 `station-fw`。

> 规则模型与其理由由
> [`docs/design/deploy-contract.md`](../../docs/design/deploy-contract.md) §4.4 与
> [`docs/design/topology.md`](../../docs/design/topology.md) §6.1 持有——本 README 只讲怎么装。

## 交付物

| 文件 | 安装为 | 作用 |
|---|---|---|
| `station-firewall-apply` | `/usr/local/bin/station-firewall-apply`（权限 `755`） | apply 脚本：dry-run → 提交 → 挂跳转；fail-closed 兜底 DROP |
| `station-firewall.service` | `/etc/systemd/system/station-firewall.service` | `Type=oneshot`、`After=docker.service network.target`，开机应用一次 |
| `station-firewall.path` | `/etc/systemd/system/station-firewall.path` | `PathModified=` 盯规则文件，portal 重写/touch 即重放 |
| `docker.service.drop-in.conf` | `/etc/systemd/system/docker.service.d/station-firewall.conf` | `ExecStartPost=` → 每次 docker daemon 起来后重放（daemon 重启会重建 `DOCKER-USER`、带走跳转） |

## apply 脚本的行为

- **规则文件路径**：`$STATION_FIREWALL_RULES_FILE` 优先，其次是第一个参数，最后是缺省值
  `/docker/fde-station/edge/firewall/rules.v4`。
- **开关**：`FIREWALL_ENABLED`（环境变量，或可选的 `/etc/default/station-firewall`，service 单元也以
  `EnvironmentFile=-` 加载它）。值为 `0` ⇒ 打一行 "firewall disabled" 并 `exit 0`，一条链都不碰。
  未设或 `1` ⇒ 正常应用。
- **依赖**：`iptables` 与 `iptables-restore` 必须存在（缺失 ⇒ stderr + 退出码 `2`）。脚本会检查
  `iptables -V` 是否报 `nf_tables` 后端（Docker 用的那套）；不报则 warn 后继续，不中止。
- **顺序**：建两个 own chain（`iptables -N … || true`）→ `iptables-restore --test --noflush`（dry-run）
  → **只**清 `STATION-INPUT` / `STATION-DOCKER-USER` → `iptables-restore --noflush` → 按标记删掉所有旧跳转
  （`iptables -C` 判定存在则 `-D`，循环删净）→ 在 `INPUT` 与 `DOCKER-USER` 的位置 1 插入新跳转。
- **绝不碰**：宿主自己的链一次都不被清空，也不改任何默认策略——脚本里不存在对 `INPUT` / `FORWARD` /
  `DOCKER-USER` 的 `iptables -F`，也没有 `-P … DROP`。
- **fail-closed 兜底 DROP**（规则文件缺失/读不到/为空，或 dry-run/提交失败）：清空两个 own chain 后改写
  最小收紧规则——`STATION-INPUT` 写 `ESTABLISHED,RELATED ACCEPT`，并对 `10.200.0.0/16` 与
  `10.201.0.0/16` 各写一组 `-p tcp --dport 443 ACCEPT` 与兜底 `DROP`；`STATION-DOCKER-USER` 写
  `ESTABLISHED,RELATED ACCEPT`，并对两个池各写一条 `-m conntrack --ctstate DNAT -j DROP`。
  跳转照样重挂，脚本以非零码退出。宁可过度收紧，也不回到放行态；池段只出现在**拒**的路径上，
  因此与「pool range ≠ allow range」不冲突。
- 退出码：`0` 已应用（或被 `FIREWALL_ENABLED=0` 关掉）· `1` 走了兜底 DROP · `2` 依赖缺失。

## 安装（宿主上以 root 执行）

```bash
# 1) 脚本
install -m 755 deploy/firewall/station-firewall-apply /usr/local/bin/station-firewall-apply

# 2) 单元
install -m 644 deploy/firewall/station-firewall.service /etc/systemd/system/station-firewall.service
install -m 644 deploy/firewall/station-firewall.path    /etc/systemd/system/station-firewall.path
install -d     /etc/systemd/system/docker.service.d
install -m 644 deploy/firewall/docker.service.drop-in.conf \
        /etc/systemd/system/docker.service.d/station-firewall.conf

# 3) systemd 重新加载；path 单元会带起 service 单元
systemctl daemon-reload
systemctl enable --now station-firewall.path
```

**被盯的路径要和栈对齐。** `station-firewall.path` 盯的是
`/docker/fde-station/edge/firewall/rules.v4`，即 compose 变量 `FIREWALL_RULES_DIR_HOST` 的**缺省值**
（容器内路径固定为 `/etc/traefik/firewall`）⇒ 按缺省起的栈里，被盯的文件与 reconciler 写的文件是同一个，
无需对齐。**只有**当这台机器**覆盖**了 `FIREWALL_RULES_DIR_HOST`（例如开发机把它指到临时目录），
才要把 `PathModified=` 这一行改成一致，或者直接用下面的开关关掉。

**可选开关文件**（只给隔离开发机——`0` 等于放弃「FDE → 宿主其它端口」的收紧，共享宿主别用）：

```bash
printf 'FIREWALL_ENABLED=0\n' > /etc/default/station-firewall
```

改动任何单元或 drop-in 之后，都要再跑一次 `systemctl daemon-reload`。

## 手工验收

```bash
iptables -S STATION-INPUT          # 期望：ESTABLISHED,RELATED ACCEPT，随后每 FDE 一组 443 ACCEPT + DROP
iptables -S STATION-DOCKER-USER    # 期望：ESTABLISHED,RELATED ACCEPT、每 FDE 的 DNAT DROP，
                                   #       随后受限用户的 RETURN(br-/docker0) → 池 DROP → 内网 ACCEPT → DROP
iptables -S INPUT | head -3        # 期望位置 1 是带 station-fw 标记的跳转
iptables -S DOCKER-USER | head -3  # 同上（docker daemon 重启后靠 drop-in 重新出现）
sudo iptables-restore --test --noflush < /docker/fde-station/edge/firewall/rules.v4   # 只校验文件本身
sudo systemctl restart station-firewall.service && systemctl status station-firewall.service --no-pager
sudo /usr/local/bin/station-firewall-apply   # 幂等：连跑两次规则不变
```

规则文件缺失是一个**看得见**的状态，不是静默的：脚本会装上兜底 DROP 并以 `1` 退出，
`systemctl status station-firewall.service` 会显示失败，直到 portal 把文件写出来。
