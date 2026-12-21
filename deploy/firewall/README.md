# deploy/firewall/ — host-side firewall apply (script + systemd units)

> **Language:** English · [简体中文](README.zh.md)

The host half of the layered firewall (issue #1163). The portal reconciler **generates** the rules
(`portal/src/firewall.js` → `rules.v4`, an `iptables-restore` fragment holding only the two own chains
`STATION-INPUT` / `STATION-DOCKER-USER`, no jump lines); what lives here **applies** them on the host
as root: creates the own chains, validates the file, commits it, and installs the two jump rules
(`INPUT` → `STATION-INPUT`, `DOCKER-USER` → `STATION-DOCKER-USER`) carrying the comment marker
`station-fw`.

> The rule model and its rationale are owned by
> [`docs/design/deploy-contract.md`](../../docs/design/deploy-contract.md) §4.4 and
> [`docs/design/topology.md`](../../docs/design/topology.md) §6.1 — this README only says how to install it.

## Deliverables

| File | Installed as | Purpose |
|---|---|---|
| `station-firewall-apply` | `/usr/local/bin/station-firewall-apply` (mode `755`) | the apply script: dry-run → commit → install jumps; fail-closed fallback DROP |
| `station-firewall.service` | `/etc/systemd/system/station-firewall.service` | `Type=oneshot`, `After=docker.service network.target`, applies once at boot |
| `station-firewall.path` | `/etc/systemd/system/station-firewall.path` | `PathModified=` on the rules file → re-applies whenever portal rewrites/touches it |
| `docker.service.drop-in.conf` | `/etc/systemd/system/docker.service.d/station-firewall.conf` | `ExecStartPost=` → replays after every docker daemon start (a daemon restart rebuilds `DOCKER-USER` and drops the jump) |

## Behaviour of the apply script

- **Rules file path**: `$STATION_FIREWALL_RULES_FILE`, else the first argument, else
  `/docker/fde-station/edge/firewall/rules.v4`.
- **Switch**: `FIREWALL_ENABLED` (environment, or the optional `/etc/default/station-firewall`, which the
  service unit also loads as `EnvironmentFile=-`). `0` ⇒ log "firewall disabled" and exit `0` without
  touching any chain. Unset or `1` ⇒ apply normally.
- **Dependencies**: `iptables` + `iptables-restore` must exist (missing ⇒ stderr + exit `2`). The script
  checks that `iptables -V` reports the `nf_tables` backend (what Docker uses); if it does not, it warns
  and continues rather than aborting.
- **Order**: create the two own chains (`iptables -N … || true`) → `iptables-restore --test --noflush`
  (dry-run) → flush **only** `STATION-INPUT` / `STATION-DOCKER-USER` → `iptables-restore --noflush` →
  delete every old `station-fw` jump (`iptables -C` then `-D`, repeated until gone) and insert the new one
  at position 1 of `INPUT` and of `DOCKER-USER`.
- **Never touched**: the host's own chains are never flushed and no policy is ever changed — the script
  contains no `iptables -F` on `INPUT` / `FORWARD` / `DOCKER-USER` and no `-P … DROP`.
- **Fail-closed fallback DROP** (missing / unreadable / empty rules file, or a dry-run or commit failure):
  flush the two own chains and write the minimal tightening instead — `STATION-INPUT` gets
  `ESTABLISHED,RELATED ACCEPT` plus, for each of `10.200.0.0/16` and `10.201.0.0/16`,
  `-p tcp --dport 443 ACCEPT` and a catch-all `DROP`; `STATION-DOCKER-USER` gets
  `ESTABLISHED,RELATED ACCEPT` plus, for each pool, `-m conntrack --ctstate DNAT -j DROP`. The jumps are
  re-installed either way and the script exits non-zero. Over-tightening is preferred over falling back to
  an allow state; the pools appear only in the **deny** path, so this does not conflict with
  "pool range ≠ allow range".
- Exit codes: `0` applied (or disabled by `FIREWALL_ENABLED=0`) · `1` fallback DROP engaged ·
  `2` dependency missing.

## Install (root, on the host)

```bash
# 1) the script
install -m 755 deploy/firewall/station-firewall-apply /usr/local/bin/station-firewall-apply

# 2) the units
install -m 644 deploy/firewall/station-firewall.service /etc/systemd/system/station-firewall.service
install -m 644 deploy/firewall/station-firewall.path    /etc/systemd/system/station-firewall.path
install -d     /etc/systemd/system/docker.service.d
install -m 644 deploy/firewall/docker.service.drop-in.conf \
        /etc/systemd/system/docker.service.d/station-firewall.conf

# 3) systemd picks them up, the path unit pulls in the service unit
systemctl daemon-reload
systemctl enable --now station-firewall.path
```

**Align the watched path with the stack.** `station-firewall.path` watches
`/docker/fde-station/edge/firewall/rules.v4`, which is the **compose default** of the variable
`FIREWALL_RULES_DIR_HOST` (the container-internal path is fixed at `/etc/traefik/firewall`) ⇒ on a
stack started with defaults the watched file and the file the reconciler writes are the same file,
nothing to align. Only a stack that **overrides** `FIREWALL_RULES_DIR_HOST` (e.g. a development machine
pointing it at a temporary directory) needs that one `PathModified=` line edited to match — or the
switch below.

**Optional switch file** (isolated development machines only — `0` gives up the "FDE → the host's other
ports" tightening, so never use it on a shared host):

```bash
printf 'FIREWALL_ENABLED=0\n' > /etc/default/station-firewall
```

After changing any unit or the drop-in, run `systemctl daemon-reload` again.

## Manual acceptance

```bash
iptables -S STATION-INPUT          # expect: ESTABLISHED,RELATED ACCEPT, then per-FDE 443 ACCEPT + DROP pairs
iptables -S STATION-DOCKER-USER    # expect: ESTABLISHED,RELATED ACCEPT, per-FDE DNAT DROP,
                                   #         then restricted users' RETURN(br-/docker0) → pool DROP → intranet ACCEPT → DROP
iptables -S INPUT | head -3        # expect the station-fw jump at position 1
iptables -S DOCKER-USER | head -3  # ditto (re-appears after a docker daemon restart, thanks to the drop-in)
sudo iptables-restore --test --noflush < /docker/fde-station/edge/firewall/rules.v4   # validate the file alone
sudo systemctl restart station-firewall.service && systemctl status station-firewall.service --no-pager
sudo /usr/local/bin/station-firewall-apply   # idempotent: running it twice changes nothing
```

A missing rules file is a **visible** state, not a silent one: the script installs the fallback DROP and
exits `1`, so `systemctl status station-firewall.service` shows a failure until portal has written the
file.
