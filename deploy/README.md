# deploy/ — local development stack

> **Language:** English · [简体中文](README.zh.md)

Local development stack for the P1 walking skeleton: `station-db` (Postgres) + `station-portal` (self-built Node service) + `station-edge` (Traefik, host network).

> Basis: [`docs/design/deploy-contract.md`](../docs/design/deploy-contract.md) §2, [`docs/env.md`](../docs/env.md) §0 (development-phase parameters).
> For the host's docker-group quirk and the workaround commands, see the cold layer `~/projects/docs/station-dev-machine.md` (source pi-tools, self-hosted, not on the public network); on a different machine, just run `docker <cmd>` directly.

## Ports and avoiding clashes on the host (env §0)

| Purpose | Development-phase port |
|---|---|
| Traefik `web` | `127.0.0.1:8090` |
| Traefik `websecure` | `127.0.0.1:8443` |
| portal (published on the host loopback, fixed 8080 inside the container) | `127.0.0.1:18080` |
| `backend` subnet | `172.32.0.0/24` (this subnet is already taken by other containers on the host) |

Ports 8080/443/5432 are already in use on the host, so the development-phase ports above are used per env §0; when switching machines, first run `ss -tlnp` to check.

## Startup

```bash
# 1) generate the local .env (not committed)
cp deploy/.env.example deploy/.env
#   ⚠ the three self-built image references (STATION_PORTAL_IMAGE / STATION_DOCKER_PROXY_IMAGE / FDE_IMAGE) are
#   left **blank** in the template; compose treats them as `${VAR:?}` and rejects on a missing value (#643): they must be filled in or the stack won't come up.
#   for a local build, fill in tag form: portal/proxy use `…:local`, FDE uses `traefik/whoami` (or a self-built `…fde:local`).
#   deployment/release pins digests per `docs/ops/ci-release.md` §4.
# 2) bring up the stack (build the portal image + start the three containers)
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build
# 3) observe the status
docker compose --env-file deploy/.env -f deploy/docker-compose.yml ps
```

Once ready:

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18080/healthz   # expected 200
```

## Create the local admin (bootstrap)

```bash
# run inside the container (runs migrations first automatically)
docker exec -i station-portal node portal/src/cli.js bootstrap-admin --login admin --password <temporary passphrase>
```

## Stop / reset

```bash
# stop (keep the data volume)
docker compose --env-file deploy/.env -f deploy/docker-compose.yml down
# reset (delete the contents of the data volume /docker/fde-station/db/, do so with care)
docker compose --env-file deploy/.env -f deploy/docker-compose.yml down -v
```

## Notes

- In the development phase `COOKIE_PROFILE=dev-http` → cookie name `fde_session_dev`, no `Secure` (local HTTP joint debugging only; deployment config must use `prod`).
- By default the development stack includes edge/portal/db and `station-docker-proxy`; `station-litellm` requires explicitly enabling the profile (`--profile litellm`).
- **LiteLLM is the only LLM gateway** (LLM routing sends only a single `llm-gateway` service, upstream = `station-litellm`); integration e2e creates a LiteLLM mock model through the admin-console API and verifies the allowlist. When creating a new DB data directory, `01-litellm.sh` creates a dedicated role and database from `LITELLM_DB_PASSWORD` in `deploy/.env`. For startup and model management, see [`litellm/README.md`](litellm/README.md) and the project `AGENTS.md` §4.2.

## Migrate the old user space into `/docker/fde-station` (issue #1197 / #1216)

`deploy/migrate-userspace-to-docker.sh` moves the pre-#1216 user space and artifacts into the new `/docker/fde-station` root. There are **two sources**, migrated side by side:

| layout | users | artifacts |
|---|---|---|
| pre-#1197 (`/srv/erix`) | `/srv/erix/users/<fde>` | `/srv/erix/artifacts/*` |
| #1197 (`/docker/station-*`, the default on `main`) | `/docker/fde-<fde>` (the `fde-` prefix is stripped) | `/docker/station-portal/artifacts/*` |
| → **target** | `/docker/fde-station/users/<fde>` | `/docker/fde-station/portal/artifacts/*` |

The single source of truth for the target directory name is `portal/shared/user-space-dir.js` (`userSpaceDir(root, fdeName)` = `<root>/<fde_name>` — since #1216 the host directory keeps the bare FDE name, the `fde-` prefix now only marks the container / network name); the script keeps the same rule.

The script is **two-phase**: phase 1 scans both sources read-only (userspace + artifacts) and builds the plan plus the collision lists, without writing anything; phase 2 only writes the plan under `--execute`, after the gate. **Every exit 3 happens before any write.** Two kinds of collision, handled differently:
- **cross-source collision** — two different sources map to the **same** target (`/srv/erix/users/alice` **and** `/docker/fde-alice` both exist): **always refused (exit 3)**; `--allow-existing` does **not** let it through (the script never guesses which side is right — move one aside by hand and re-run).
- **target already exists**: without `--allow-existing` → exit 3 (dry-run and `--execute` alike, before any write); with `--allow-existing` → those entries are dropped from the plan (skipped) and the rest runs.

Three states (only the exit code is the contract):
- **dry-run (default, or `--dry-run`)**: prints the plan + the collision list only; it does **not** modify the migration sources or the target data (the only disk activity is one temporary file under `/tmp` used to enumerate entries, removed right after). It still exits `3` when there is a collision and `--allow-existing` was not given, so it can be used as a gate.
- **execute (`--execute`, alias `--apply`)**: phase 2 writes the plan. Same-device entries use `mv`; cross-device entries (detected with `stat -c %d` on the nearest existing ancestor) use `cp -a` followed by `verify_copy` — a per-file `cmp` content comparison, a symlink-target check and an entry-count check — and only then `rm` the source. Needs root to preserve owner / `0770`. Never `chmod -R`.
- **allow-existing (`--allow-existing`)**: applies to dry-run **and** `--execute`; it only drops "target already exists" entries from the plan (they are skipped). A cross-source collision still exits `3` and is never let through by it.

Exit codes: `0` ok · `2` unknown argument · `3` a collision (cross-source: always; target already exists: `--allow-existing` not given) — nothing has been written · `4` an invalid name segment · `5` `cp -a` verify failed (source kept, not deleted).

⚠ **Scope of what the script scans** (do not expect more than this): the script reads the target root `/docker/fde-station/users` (for the informational listing below) plus the two source layouts above — under `/docker` only sub-directories that are named `fde-*` (excluding `fde-station`) **and look like a workstation** count as sources: at least one of `home` / `projects` / `cache` must exist **as a directory** under it (`looks_like_workstation_dir`; the `fde-` prefix is a reserved convention for workstations). Anything named `fde-*` that does not have that shape is listed as **skipped (not a workstation: missing home/projects/cache)** and is never moved. A collision means *the target already exists* or *both sources map to the same target* — the script never guesses which side is right. D8-era leftovers that are still in the target root are only listed, for information: the script deletes nothing, and **do not clean them up on the strength of that listing** (after a successful migration every legitimately migrated workstation satisfies the same condition). Leftovers still sitting elsewhere under the old `/docker` root (anything that is not a source above) are not scanned by this script at all — if any are left, handle them manually; that is outside this script's job.

Helpers: `--map-name <fde>` prints `/docker/fde-station/users/<fde>`; `--map-legacy-name fde-<fde>` prints the same for a #1197-layout directory name (both are pure functions, touching nothing); `--self-test` self-tests the mapping + collision + plan-gate logic + the workstation-shape predicate inside a `mktemp -d` (never touches `/docker` or `/srv`). The script is not executed by slice CI (host migration needs root); CI only runs `bash -n` + `--self-test` + `--map-name`.

### Upgrade from the #1197 layout (sites already running the `/docker/station-*` layout)

`/docker/station-db` and `/docker/station-edge/{dynamic,firewall}` are **not** moved by the script (the stack has to be stopped, and they are host infrastructure directories, not per-FDE state). Do it by hand, in this order:

```bash
# 1) stop the stack
docker compose --env-file deploy/.env -f deploy/docker-compose.yml down

# 2) move the host infrastructure directories
#    Pre-check first: if the destination already exists, `mv` would nest the source INSIDE it
#    (resulting in an empty DB when compose mounts the target itself), so stop and resolve by hand.
#    Hence `mv -T`: it treats the destination as a plain path and never nests the source INSIDE an
#    existing directory. It is NOT a no-clobber guarantee (a destination created concurrently can still
#    be overwritten) — which is why the pre-check below is mandatory, not optional.
#    The check also covers dangling symlinks (`-L`): `-e` is false for them, yet `mv -T` would still fail
#    on (or clobber) such a target.
for d in /docker/fde-station/db /docker/fde-station/edge/dynamic /docker/fde-station/edge/firewall; do
  if [ -e "$d" ] || [ -L "$d" ]; then echo "STOP: 目标已存在（或为悬空链接），先人工处理：$d"; exit 1; fi
done
mkdir -p /docker/fde-station/edge
mv -T /docker/station-db           /docker/fde-station/db
mv -T /docker/station-edge/dynamic /docker/fde-station/edge/dynamic
mv -T /docker/station-edge/firewall /docker/fde-station/edge/firewall

# 3) migrate user space + artifacts (dry-run first, then execute)
deploy/migrate-userspace-to-docker.sh --dry-run
deploy/migrate-userspace-to-docker.sh --execute        # add --allow-existing only after eyeballing the collision list (it never overrides a cross-source collision)

# 4) start the stack with the new compose file
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d

# 5) recreate the FDE containers (their mounts point at the new root now)
```

Order matters: Postgres must be moved **before** the new compose starts (otherwise it initialises an empty DB in the new directory), and the FDE containers must be recreated after the move (otherwise they keep the old binds and stop seeing `users/<fde_name>`).
