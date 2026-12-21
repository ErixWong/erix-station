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

## Migrate the old `/srv` user space into `/docker/fde-station` (issue #1197 / #1216)

`deploy/migrate-userspace-to-docker.sh` moves the pre-#1197 user space and artifacts into the new `/docker/fde-station` root: `/srv/erix/users/<fde>` → `/docker/fde-station/users/<fde>` and `/srv/erix/artifacts/*` → `/docker/fde-station/portal/artifacts/*`. The single source of truth for the target directory name is `portal/shared/user-space-dir.js` (`userSpaceDir(root, fdeName)` = `<root>/<fde_name>` — since #1216 the host directory keeps the bare FDE name, the `fde-` prefix now only marks the container / network name); the script keeps the same rule.

Three states (only the exit code is the contract):
- **dry-run (default, or `--dry-run`)**: prints the plan + the collision list only; never `mv` / `cp` / `rm` / `chmod` / `mkdir`. Exit `0`.
- **execute (`--execute`, alias `--apply`)**: does the move. Same-device entries use `mv`; cross-device entries (detected with `stat -c %d` on the nearest existing ancestor) use `cp -a` + a verify (file count + `du -sb`) and only then `rm` the source. Needs root to preserve owner / `0770`. Never `chmod -R`.
- **allow-existing (`--allow-existing`, only meaningful with `--execute`)**: skip already-existing targets instead of refusing them.

Exit codes: `0` ok · `2` unknown argument · `3` a target already exists and `--allow-existing` was not given · `4` an invalid name segment · `5` `cp -a` verify failed (source kept, not deleted).

⚠ **Host fact for #1197**: the reference host's `/docker` root already holds stale D8-era leftovers (24 of them: `fde-check01`, `fde-c4a`, `fde-prov-*`, `fde-e2eopr-<hex>`, containing `work/`). Under the new layout `workspaceExists()` treats them as real workstations, so the script lists every already-existing target as a **name collision** and refuses (exit 3) — only `--allow-existing` proceeds. Always run the dry-run first and eyeball that list.

Helpers: `--map-name <fde>` prints `/docker/fde-station/users/<fde>` (pure function, touches nothing); `--self-test` self-tests the mapping + collision logic inside a `mktemp -d` (never touches `/docker` or `/srv`). The script is not executed by slice CI (host migration needs root); CI only runs `bash -n` + `--self-test` + `--map-name`.
