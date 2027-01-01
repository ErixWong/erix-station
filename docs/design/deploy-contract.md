# P1 deployment contract (deploy-contract.md)

> **Language:** English · [简体中文](deploy-contract.zh.md)

> Status: **contract baseline (it closes the blocking gap "there was not enough information to generate a runnable P1 compose")**
> Basis: [`fde-platform.md`](fde-platform.md) (the main specification, referred to below as "spec §x"), [`topology.md`](topology.md) (the single source of truth for the H-B network and access topology, referred to below as "topology §x"), [`principles.md`](principles.md) (principles), [`user-space.md`](user-space.md) (the user-space materialization contract), [`runner-integration.md`](runner-integration.md) (the in-container process model), [`../env.md`](../env.md) (deployment parameters, referred to below as "env §x"), [`../data/model.md`](../data/model.md) (the data model, referred to below as "model §x").
>
> **This document defines only "the deployment contract"**: the service inventory, compose fields, DB migrations, Traefik configuration, how the firewall is applied, the socket policy, FDE container creation parameters, the P1 scope, readiness semantics. **It contains no implementation code** — the field-level contract gives the implementer deployment facts that are "actionable exactly as written, with no further decision needed"; the compose / traefik templates / migration files under `deploy/` are generated from this document.
>
> **Environment value discipline**: every domain / path / version / port in this document references a variable from [`../env.md`](../env.md) (`BASE_DOMAIN` / `PORTAL_HOST` / `DATA_ROOT` / `USER_SPACE_ROOT` / image pins and the like); if env.md does not have one, add it to env.md first and only then reference it ([`../README.md`](../README.md) §4 writing discipline 3). Open items are written per the leaning in `principles.md §4` and marked `⚠️ awaiting the decision-maker's confirmation`.

---

## 0. Reading prerequisites and invariants

Three invariants ([`../../README.md`](../../README.md)) run through this document:

1. **The container is the trust boundary**: an FDE container publishes no port, does not mount `docker.sock` and holds no platform key.
2. **ingress is the only way out**: every outward access goes through Traefik, and authentication happens at the edge.
3. **The DB is the source of truth for state**: containers are cattle; after a rebuild they recover from the DB plus the volumes.

Architecture decisions already made (spec appendix A D1~D10 + topology D-1~D-10) are **not re-decided here, only landed**: Traefik's host network holds 80/443 exclusively (`--api=false`), portal's `backend` network publishes on loopback only, station-db is on `backend` only, every FDE gets its own `/29`, FDE containers hold zero LLM credentials, the internal API goes through Traefik, file delivery is a direct portal write to a bind mount, the reconciler converges declaratively.

---

## 1. Service inventory (image pin / command / run user / restart)

> For image values see env §10; **a production deployment pins every image to an immutable reference in the end (issue #27, two tracks and two shapes: ① repo digest `image@sha256:…`; ② image ID `sha256:<imageId>`, used when the target machine builds locally and RepoDigests is empty), floating tags are forbidden** (`latest` / bare `:16` / bare `:v3`). During P1 development a `<major>.<minor>`-style tag may be used temporarily, provided the resolved digest is recorded.
>
> **The runtime's enforcement scope (audit #34 F-E)**: at startup portal validates fail-closed **only `FDE_IMAGE`** (`portal/src/config.js` F12, two tracks and two shapes). `PORTAL_IMAGE` / `POSTGRES_IMAGE` / `TRAEFIK_IMAGE` / `STATION_DOCKER_PROXY_IMAGE` are injected through compose variables, so the portal process cannot see their actual references → **they are not in the runtime validation scope and are guaranteed by the deployment process**; F12 itself is a **shape gate** (three allowed prefixes + a strict `@sha256:<64hex>` suffix) and does not perform a complete docker reference syntax check — the legality of a reference is ultimately subject to Docker's ruling (audit #34 F-D) (deployment records keep the digest resolved by `docker inspect`, see env appendix B / runbook).
>
> **The missing-value gate at the compose layer (#643)**: `STATION_PORTAL_IMAGE` / `STATION_DOCKER_PROXY_IMAGE` / `FDE_IMAGE` (the last one also fills the proxy's `IMAGE_ALLOWLIST`) are written as `${VAR:?}` in compose,
> **with no default value**: giving no value or an empty one ⇒ `up -d` exits non-zero straight away and names the variable. The layers do not overlap: compose blocks "not given" (because `deploy/.env` is not committed, and a default value would silently swap out the shared dev stack),
> F12 blocks "the shape given is wrong" (floating tag / fake sha256 tail). The criteria that pin them: `portal/test/deploy-env-defaults.test.js` (text shape) and
> `test/deploy-compose-failclosed.test.js` (real compose behavior).

| service | image | tag pin requirement | command (ENTRYPOINT/CMD) | run user | restart | deployment phase |
|---|---|---|---|---|---|---|
| `station-edge` (Traefik) | `TRAEFIK_IMAGE` (official `traefik:v3`) | production `traefik:v3.<minor>.<patch>`, **then pin the digest** (env §10 ⚠️) | `traefik --configFile=/etc/traefik/traefik.yml` (for the static configuration see §4) | **root** (the official image default; needed to bind 80/443 and to write `acme.json`) | `unless-stopped` | P1 ✅ |
| `station-portal` | `PORTAL_IMAGE` — carried by the compose variable `STATION_PORTAL_IMAGE` (`deploy/docker-compose.yml:135`) (self-built, build context `portal/`) | `erix-station/portal:<git-sha>` immutable tag, digest pinned at deployment | `node portal/src/cli.js serve` (native Node, no web framework; for runtime dependencies see principles.md Q7) | **`root` from WP2a on (`PORTAL_RUNTIME_UID=0`)**: the materializer needs to chown workspaces (1000:1000), write Traefik dynamic configuration (600) and call the Docker API through socket-proxy (user-space §6.1); compose hardening keeps `no-new-privileges` + `cap_drop: [ALL]` and re-adds `cap_add: [CHOWN, DAC_OVERRIDE, FOWNER, SETGID, SETUID]` (the WP1 skeleton was `node`, non-root, and has been switched back) | `unless-stopped` | P1 ✅ |
| `station-db` | `POSTGRES_IMAGE` (official `postgres:16.15`) | production `postgres:16.<patch>`, **then pin the digest** (env §10 ⚠️) | official default (`postgres`, running as the `postgres` user inside the container) | `postgres` (built into the image) | `unless-stopped` | P1 ✅ |
| `station-docker-proxy` (in-house admission proxy) | self-built (build context `deploy/fde-proxy/`, zero-dependency Node) | `erix-station/fde-proxy:<git-sha>` immutable tag | `node deploy/fde-proxy/server.js` | `user: "0:1000"` (root reads the sock + gid 1000 traverses the user space; `no-new-privileges` + `cap_drop: [ALL]` + `read_only`; **method+path allowlist of 12 entries + parameter-level validation of create**, see §5.1) | `unless-stopped` | P1 ✅ |
| `station-litellm` (issue #117) | `ghcr.io/berriai/litellm:v1.103.2@sha256:f63fb81b831b170ec16851e23c36ac5bf52ef106b271406429524a2ed730bbfd` | official release tag + resolved manifest digest pin | `litellm --config /app/config.yaml --port 4000` | image `nonroot` UID 65532; `LITELLM_NON_ROOT=true`, `no-new-privileges` + `cap_drop: [ALL]` | `unless-stopped` | **P1 phase 1, `litellm` profile opt-in** |
| `fde-<name>` (FDE container, templated) | `FDE_IMAGE` (self-built, build context `runner/`) | `erix-station/fde:<erix-agent version>-<git-sha>` immutable tag; version record point `containers.agent_version`; **tier-B language matrix (issue #27): Node 22 + Python3/venv/pip + gcc/g++/make + .NET SDK 8 + 10 (stacked COPY from the official sdk images, side-by-side; the highest version is chosen by default, pinning 8 uses global.json) + Playwright/chromium (§12.4 installs it inside the container, no sidecar) + gh 2.102.0 / tea 0.16.0 / glab 1.121.0; code-server has been retired (issue #71, the container's only interactive entry point is the FDE conversation UI); measured ≈3.08GB (after adding SDK 10, `docker image inspect .Size` = 3082044237 bytes; the earlier 2.29GB was SDK 8 as the only version and did not re-measure the CLI increment)** | `station-agentd` (`docker run --init`: docker's built-in tini as PID 1, the entrypoint execs agentd **directly**, **without repeating `tini --`**, runner §2.3 option (a)) | starts as root → **drops to `erix-agentd`(1001)**, forked workers switch to `erix-worker`(1002) per user-space §6.1 | `unless-stopped` | P1 ✅ — single instance; multiple FDEs = P2 |

> **P1 `MIGRATE_ON_START=1` (compose explicitly enables start-up migration)**: the baseline (`schema.sql`) and `bootstrap.sql` are applied once by `station-db`'s **first initialization** (`deploy/db-init/00-init.sh`, superuser, when the data directory is empty); portal applies the `deploy/migrations/*.sql` increments (currently `0001-idempotency-keys.sql`) as `station_platform` (`MIGRATE_DATABASE_URL`) **before it listens on its port**, and at runtime serves DML as `station_portal`. **On a single-instance platform (P1) start-up migration is safe** — an advisory lock serializes it + one transaction per migration + a checksum guards the history against edits; **a multi-instance deployment must switch to running migrations externally and disable start-up migration** (§3.1).
>
> **Image pre-pull**: portal **is not granted IMAGES** (the station-docker-proxy path allowlist covers only containers/networks, §5.1). The FDE image is **pre-pulled by the host at deployment time** — with a registry available, `docker pull` (pin shape ① `image@sha256:…`, RepoDigests taken from the inspect after push/pull); **when the P1 target machine builds locally, take the image ID after `docker build`** (`docker inspect --format '{{.Id}}'`, pin shape ② `sha256:<imageId>` — a local build has no RepoDigests, issue #27); the version pin goes through `containers.agent_version` + canary, spec §14. An image upgrade = the host pre-pulls / builds a new immutable reference + the container is rebuilt, and it does not go through portal's Docker API.
>
> **LLM gateway (issue #117 phase 2) field contract**: `station-litellm` connects only to `backend` and runs the official fixed version `v1.103.2`; the Compose `litellm` profile is off by default. LiteLLM publishes `127.0.0.1:4100` by default (overridable via `LITELLM_HOST_PORT`) and is the sole upstream of the Traefik data plane; the management API and the data plane share the container listener, and portal reaches the management API only over the `backend` network. LiteLLM uses a separate `litellm` database and models are stored only in the DB (there is no `model_list`); when a station DB data directory is created anew, `01-litellm.sh` creates the role and the database. The per-FDE virtual key allowlist is updated by portal's management binding, and all Traefik FDE routes share one single `llm-gateway` service. For the detailed configuration see [`../../deploy/litellm/README.md`](../../deploy/litellm/README.md).

---

### 1.1 Short names in this document ↔ compose real names (registered once, #777 D3)

> Throughout this document services are discussed by **short name** (`portal` / `traefik` / `db` / `litellm` / `agentd` / `docker-proxy`), while
> **the service names and container names in `deploy/docker-compose.yml` are `station-*` real names**. Renaming them throughout would churn the prose and the diff would not show what was renamed
> ⇒ so they are registered here just once. **Renaming is not an equivalent swap**: inter-service DNS resolution recognizes only the compose service name (the right column of the table below).
>
> The verified-in-place criterion (261128): `node -e "const Y=require('yaml'),f=require('fs');console.log(Object.keys(Y.parse(f.readFileSync('deploy/docker-compose.yml','utf8')).services))"`
> ⇒ `station-db` / `station-docker-proxy` / `station-portal` / `station-litellm` / `station-edge` (**five services**, `backend` is a network, not a service;
> `station-litellm` sits behind the `litellm` profile and does not start by default). FDE containers are not in compose (§6).

| short name in this document | compose service name / container name | location in compose | notes |
|---|---|---|---|
| `portal` | `station-portal` | `deploy/docker-compose.yml:115` | the container name is interpolated from `STATION_PORTAL_NAME` (the default is the real name, ⇒ env.md §10.6 class A) |
| `db` / `station-db` | `station-db` | `:16` | inter-service resolution relies on the service name (portal's `DATABASE_URL` points at `station-db:5432`) |
| `traefik` / `edge` | `station-edge` | `:387` | `network_mode: host`, attached to no docker network |
| `docker-proxy` | `station-docker-proxy` | `:61` | portal reaches it through `tcp://station-docker-proxy:2375` |
| `litellm` | `station-litellm` | `:341` | `profiles: [litellm]`, with `up -d` and no profile it does not exist |
| `agentd` | **not in compose** | — (the FDE container's main process) | created by portal through the Docker API (§6), container name `fde-<name>` |

> **One account that does not reproduce, recorded separately (verified in place during #777 batch D)**: some document says compose contains a `kkfileview` service that the documents never mention.
> Verified in place: `grep -rn kkfileview docs deploy` ⇒ **zero hits** (compose has no such service and the documents do not have it either) ⇒ not registered and not deleted, recorded here only.

## 2. compose contract (network / publish / volume / depends_on / healthcheck / env_file)

> This section gives the field-level contract for the P1 core compose services and the development-phase helper, and adds the optional `station-litellm` profile of issue #117; `deploy/docker-compose.yml` is generated from it. FDE containers are **not in compose** (created dynamically by portal via the Docker API, §6).

### 2.1 Networks

| Network | How declared | Members |
|---|---|---|
| `backend` | top-level compose `networks.backend`, `ipam.config[].subnet = 172.30.0.0/24` (**explicit**, does not overlap the FDE pools `10.200.0.0/16`/`10.201.0.0/16` or existing bridges, env §5.2); **the production value can be overridden by `BACKEND_SUBNET` and must avoid the host's existing subnets (for the development phase see env.md §0)** | `station-portal` + `station-db` + `station-docker-proxy` + `station-litellm` (issue #117 phase 1, profile opt-in) |
| `host` | Traefik `network_mode: host` (**zero docker network attachment**, topology §2.2 D-2) | `station-edge` |

- The FDE network `fde-<name>` is **not in compose**, created explicitly by portal via the Docker API with `--subnet` (§6).
- Only `backend` and `host`; `control`/`edge` have been removed (topology §2.3).

### 2.2 Per-service fields

| Service | network | publish | volumes (host source → container target, permissions) | depends_on | healthcheck | env_file |
|---|---|---|---|---|---|---|
| `station-db` | `backend` | **none** (reachable only within backend) | `${STATION_DB_DIR:-/docker/fde-station/db}/` → `/var/lib/postgresql/data` (RW, ownership initialized by the postgres image); **first-time initialization also needs four `:ro` mounts** (verified in place against compose `station-db.volumes`: `./db-init/00-init.sh`, `./db-init/01-litellm.sh`, `../docs/data/schema.sql`, `../docs/data/bootstrap.sql`; this service has 5 mounts in total = 1 data-directory RW + these 4 ro); the host port is a variable, the development-phase default is 18080, ⇒ env.md §0/§10) | ① user space `${ERIX_USERSPACE_ROOT_HOST:-/docker/fde-station/users}` → `/docker/fde-station/users` (RW, **same path**, the materializer writes user space directly, user-space §2.2); ② dynamic configuration `${TRAEFIK_DYNAMIC_DIR_HOST:-/docker/fde-station/edge/dynamic}` → `/etc/traefik/dynamic` (RW, **single writer**, the reconciler writes the Traefik dynamic config; the production host directory is `/docker/fde-station/edge/dynamic/`, which is also the compose default; during development it can be overridden to a temporary directory); ③ `${FIREWALL_RULES_DIR_HOST:-/docker/fde-station/edge/firewall}` → `/etc/traefik/firewall` (RW, 600, the reconciler writes `rules.v4`; issue #1163 Milestone B: **now mounted** — the portal reconciler `portal/src/firewall.js` generates `rules.v4` and writes it here; the container-internal path is fixed `/etc/traefik/firewall`, the host directory is injected via `FIREWALL_RULES_DIR_HOST`; ⚠ only this one subdirectory is mounted, **not** the whole `/docker/fde-station/edge`; the **host apply** is landed as well (`deploy/firewall/station-firewall-apply` + the systemd units, installed once per host ⇒ §4.4 ⑥); ④ run terminal-state artifacts `${ERIX_ARTIFACTS_ROOT_HOST:-/docker/fde-station/portal/artifacts}` → `/docker/fde-station/portal/artifacts` (RW, issue #64 R1: the landing place for the worktree bundle tar.gz uploaded by agentd via the internal API, runner-integration §6.6). **do not mount the whole `/docker/fde-station/edge`** (Traefik static config / `acme.json` / `logs/` are not mounted to portal). portal business state is in the DB; the **artifact-only** sole persistent volume (portal has 3 more RW bind mounts; do not read this sentence as "portal has only one volume") = artifact volume ④ (file artifacts do not go into DB large objects) | `station-db` (`condition: service_healthy`) + `station-docker-proxy` (`condition: service_started`) | `station-portal healthcheck` (see below) | `/docker/fde-station/portal/.env.portal` (600) |
| `station-litellm` | `backend` | **`127.0.0.1:${LITELLM_HOST_PORT:-4100}:4000`** (compose `:375`, the variable name carries a default, do not write it as a constant) (loopback; a temporary port during migration) | `./litellm/config.yaml` → `/app/config.yaml` (RO) | `station-db` (`condition: service_healthy`) | `GET /health/readiness` (see below) | `LITELLM_MASTER_KEY` / `LITELLM_SALT_KEY` / `DATABASE_URL` (deploy/.env 600) —— **the implementation uses compose `environment:` direct interpolation, not `env_file:`** |

> **WP2a development-phase host bind-mount path parameters**: the host paths of the two bind mounts, user space and dynamic configuration, are injected with `ERIX_USERSPACE_ROOT_HOST` / `TRAEFIK_DYNAMIC_DIR_HOST` (see env §10); the in-container paths are fixed (`/docker/fde-station/users` / `/etc/traefik/dynamic`). (When the development phase points at a temporary directory, **0755 is recommended** —— although portal has added back `CHOWN/DAC_OVERRIDE/FOWNER/SETGID/SETUID` (§1), for a development-phase temporary directory it is steadier to avoid depending on privileged bits; for the proxy side see the §5.1 run-identity note. The production paths still follow this table's defaults (`/docker/fde-station/users` / `/docker/fde-station/edge/dynamic/`).
| `station-docker-proxy` | `backend` | **none** (reachable only by portal; FDE is not in backend, naturally unreachable) | `/var/run/docker.sock` → `/var/run/docker.sock` (**RO**); another one `${ERIX_USERSPACE_ROOT_HOST:-/docker/fde-station/users}` → `/docker/fde-station/users` (**RO**, P3: for realpath-validating the bind source) | — | **yes** (`GET http://127.0.0.1:2375/_ping`, see §2.3; in compose portal's dependency on it is still written as `service_started`) | **none** (verified in place: `env_file:` appears **0** times in the whole compose); ⚠ its "method+path allowlist of 12 entries + create-parameter-level validation" is **admission semantics**, the criteria are in §5.1, not part of this column |
| `station-edge` | `host` | **none** (the host network directly listens on the `:8090` / `:8443` **hard-coded in `traefik.yml`** (`deploy/traefik/traefik.yml:12`, `:16`) and the entry `:9443` (`:29`); ⚠ `TRAEFIK_WEB_PORT` / `TRAEFIK_WEBSECURE_PORT` are **portal's inputs** (compose `:213-214`), **not edge's configuration source**) | ① `${TRAEFIK_STATIC_HOST:-./traefik/traefik.yml}` → `/etc/traefik/traefik.yml` (RO, **the whole file being replaceable** is the entry for F8 parallel isolation, do not change it to a CLI override); ② `${TRAEFIK_DYNAMIC_DIR_HOST:-/docker/fde-station/edge/dynamic}` → `/etc/traefik/dynamic/` (RO, **shares the host directory with portal, read-only on the Traefik side**); ③ `/docker/fde-station/edge/acme.json` → `/acme.json` (RW, **600**, **only Traefik reads and writes it, not mounted to portal**); ④ `/docker/fde-station/edge/logs/` → `/var/log/traefik/` (RW, **only Traefik, not mounted to portal**) —— ⚠ **③④ are not in compose** (a present read shows only ①②; compose itself writes "development-phase http, no acme.json / certificates") ⇒ a deployment-phase mount, do not take it as the current state | — (the host network starts independently; routes become naturally usable once portal is ready) | none (`--api=false` turns off ping; falls back on restart policy + reconciler reconciliation, §8) | `/docker/fde-station/edge/.env.edge` (600, contains ACME/DNS-01 credentials, injected via environment variables, **not into traefik.yml**) —— **not landed** (the whole ACME/DNS-01 line is unimplemented, ⇒ env.md §10.7) |

> **The criteria of the `env_file` column (corrected by the #777 D3 present verification)**: this column describes the **deployment-phase target form** (credentials split into host 600 files), whereas compose currently
> **not a single `env_file:`** —— the criterion: `grep -c 'env_file:' deploy/docker-compose.yml` ⇒ **0** (all variables go through `deploy/.env` interpolation + an explicit `environment:` list, §2.4).
> When reading this column, read it as "contract = what it should look like at deployment time, current state = not yet split"; do not take it as compose's current state; if you want to split it, do that in a separate item (splitting also requires updating §2.4 and this column in sync).

> **`station-db` container hardening (consistent with the other three services)**: `security_opt: [no-new-privileges]` + `cap_drop: [ALL]`, and explicitly adding back the minimal capabilities needed for postgres initialization `CHOWN` / `DAC_OVERRIDE` / `FOWNER` / `SETGID` / `SETUID` (the official entrypoint starts as root, chowns the data directory, then drops privileges to `postgres` via gosu). Already verified with an empty volume that bringing up the stack lets the DB complete first-time initialization (create the database / apply schema / set role passwords) and become healthy.

### 2.3 healthcheck commands and thresholds (hard-coded)

| Service | test | interval | timeout | retries | start_period |
|---|---|---|---|---|---|
| `station-db` | `["CMD-SHELL", "pg_isready -U $${POSTGRES_USER} -d $${POSTGRES_DB}"]` | 5s | 5s | 10 | 10s |
| `station-portal` | `["CMD", "node", "portal/src/cli.js", "healthcheck"]` (= in-container `fetch http://127.0.0.1:8080/healthz`, only looking at `res.ok`; `/healthz` and `/api/health` are the same handler, `portal/src/http.js:1218`) | 10s | 5s | 5 | 30s |
| `station-litellm` | Python `urllib` GET `http://127.0.0.1:4000/health/readiness`; HTTP 200 means healthy | 10s | 5s | 6 | 60s |
| `station-edge` | none (see §2.2; under `--api=false` there is no in-band ping) | — | — | — | — |
| `station-docker-proxy` | `["CMD", "node", "-e", "fetch('http://127.0.0.1:2375/_ping')…"]` (`/_ping` shipped with the proxy itself; **this table previously wrote "none", which is inconsistent with compose, corrected by the 261128 present verification**) | 10s | 5s | 5 | 5s |

> portal healthcheck semantics: `/api/health` returns 200 if and only if "the DB is reachable + migrations are at head (§3) + no fatal initialization error" —— this makes the readiness chain propagated by `depends_on: station-db (service_healthy)` hold (§8).
>
> **the criterion is the status code / the process exit code, not the response body (nailed by the #515 / 261115-11 measured test, not reasoning)**:
> the actual execution chain of `station-portal healthcheck` = `node portal/src/cli.js healthcheck` → `fetch http://127.0.0.1:<PORT>/healthz`
> → **only look at `res.ok`** (`portal/src/cli.js#healthcheck` does not parse the body) ⇒ the `Output` in the container health log is what the CLI prints itself
> that `ok` line (measured: `docker inspect -f '{{json .State.Health}}' station-portal` gives `Log[].Output = "ok\n"`,
> `ExitCode: 0`). Corollary: **additively adding keys into the 200 response body is structurally safe for the healthcheck** —— this very clause was added for #515
> the criteria left by the `partialBuffer` observation block (before the change `GET /healthz` = `{"status":"ok"}`, after the change =
> `{"status":"ok","partialBuffer":{"entries":0,"maxEntries":32,"evictedActive":0}}`, the same compose command twice
> both give `rc=0`; for the fields in the block and the red lines see the accepted-loss note in `docs/api/portal.md` §5.1 +
> `portal/test/healthz-partial-buffer.test.js`). **the converse does not hold**: the status-code semantics (200=ready / 503=`migration_failed`)
> and the error envelope of 503 **must not** be touched for observation purposes —— the readiness chain in §8 consumes them, not the body.
>
> **a second case of the same criteria (#586 / ticket 261116-12)**: `version: {station, revision, builtAt}` is also additive
> into the 200 (after the change = `{"status":"ok","version":{…},"partialBuffer":{…}}`), because in a release incident "which build is actually
> running" had zero external reading. It **does not carry the engine version** (the engine on the portal side and the engine on each FDE are two numbers; mixing them into one public, zero-auth
> endpoint will surely be misread); there is only one way to read it: `portal/src/version-info.js` → `readBuildInfo()` → `build-info.json` in the image,
> if it cannot be fetched it is `unknown`. The criterion: `portal/test/health-version.test.js`; the three-cell criteria are in `docs/api/portal.md` §4.16.

### 2.4 `env_file` conventions and credential injection

- **P1 landing**: `deploy/docker-compose.yml` injects all environment variables via compose variable interpolation through **`deploy/.env` (600 permissions, not committed to the repo)**; **passwords are not hard-coded, not in the compose body, not in the repo** (`deploy/.env.example` only contains the placeholder `change-me-dev-only`). At deploy time credentials can further be split into host 600 files (`/docker/<name>/.env.<name>`) referenced by `env_file` (project AGENTS.md §6, env §6).
- **portal's three connection identities (all passwords are injected via the 600-permission `deploy/.env`)**:

  | Identity | Env variable | Role | Purpose |
  |---|---|---|---|
  | runtime | `DATABASE_URL` | `station_portal` (minimal DML GRANT) | portal business read/write |
  | migration | `MIGRATE_DATABASE_URL` | `station_platform` (DDL/table owner) | incremental migrations `deploy/migrations/*.sql` |
  | bootstrap | `BOOTSTRAP_DATABASE_URL` | superuser (`POSTGRES_USER`) | role/grant/ownership of schema.sql/bootstrap.sql (used only by the bootstrap step) |

- `DB_PASSWORD` (the superuser `POSTGRES_PASSWORD`) is generated at deploy time and stored in the 600-permission `deploy/.env` (env §10); in production all `change-me-dev-only` placeholders must be changed.
- The LLM virtual key **does not enter any env_file/container**: the real key exists only in the host Traefik dynamic configuration written out by portal via the reconciler (600, portal writable, Traefik read-only, topology §6 item 8).

---

## 3. DB initialization and migration mechanism

### 3.1 who executes, and how it is idempotent

> **the actual executor under P1 (aligned with `deploy/db-init/00-init.sh`)**: under the P1 walking skeleton, the baseline (`schema.sql`) and `bootstrap.sql` are completed once by `station-db` during **first initialization** (when the data directory is empty, as superuser). `00-init.sh` order: ① apply `schema.sql` (baseline) → ② `ALTER ROLE ... PASSWORD` to set the `station_platform`/`station_portal` passwords (from the 600-permission `deploy/.env`) → ③ backfill the baseline sentinel checksum to the real `sha256(schema.sql)` → ④ apply `bootstrap.sql` (schema grants + table/sequence ownership corrected to `station_platform`) → ⑤ tighten cross-database CONNECT. **Incremental migrations are run by portal itself**: compose explicitly sets `MIGRATE_ON_START: "1"`, portal applies `deploy/migrations/*.sql` (`station_platform`) before listening on the port, so "a new version was deployed but the migration was forgotten → missing tables" is no longer possible (§3.1/§3.3).
>
> **multi-instance deployment (multiple portal replicas on the same database)**: startup migration is a **single-instance** convention — it must be changed to **a one-time external migration + disabling startup migration**: first run `node portal/src/cli.js migrate` once in the release window (`MIGRATE_ON_START=0`, as the `station_platform` identity), then start all instances with `MIGRATE_ON_START=0` (a compose override overriding this line, e.g. `docker-compose.multi.yml`). Reason: migration is a release action, not a per-instance startup action — concurrent DDL brings no benefit (even though an advisory lock can serialize it), and a failure will refuse to start the corresponding instance (§3.2), putting release risk on the startup path.
>
> **under `MIGRATE_ON_START=1`, every startup re-runs `bootstrap.sql` once** (`migrate()` runs it before the incrementals as the `BOOTSTRAP_DATABASE_URL` superuser, self-idempotent): namely the portal container holds the superuser credential and falls back on grants/ownership at every startup. This is the existing behavior once startup migration is enabled (db-init first initialization + portal startup fallback), and it is another reason why startup migration should even more be turned off under multi-instance (one-time execution in the release window vs N instances each running superuser DDL once).

- **baseline = [`../data/schema.sql`](../data/schema.sql)** (executable table-creation DDL, single transaction `BEGIN;…COMMIT;`, **self-contained**: at the top it idempotently creates the two roles `station_platform` / `station_portal`, on an empty database `psql -f` can run it standalone, does not depend on bootstrap). **the baseline is frozen since P1**: new schema always goes through `deploy/migrations/` increments (§3.3), do not modify this file (modifying it causes a checksum mismatch).
- **migration runner**: `portal/src/migrate.js` serializes with an advisory lock, applies in order baseline → bootstrap → `deploy/migrations/*.sql` (ascending file-name order), idempotent, recoverable on failure. **P1 compose explicitly `MIGRATE_ON_START: "1"`** (single instance: bringing up the stack auto-completes migrations, avoiding "forgot to run migrations after deploying"); when `MIGRATE_ON_START=1` portal runs migrations **before listening on the port**, migration role `station_platform` (DDL), runtime role `station_portal` (DML minimal GRANT). **multi-instance deployment must set it to 0 and run migrations externally** (see the note at the head of this section).
- **idempotence**: adds a new `schema_migrations` table (`version text PK, checksum text, applied_at timestamptz DEFAULT now()`). Each migration file runs in a **single transaction**, and inserts a `schema_migrations` row on success; an existing `version` is skipped. `schema.sql` runs as `version='0000_baseline'` only on the first application to an empty database (if `schema_migrations` already exists, the baseline is not replayed).
- **order**: baseline → `deploy/migrations/0001-*.sql` → `0002-*.sql` … (ascending file-name number). Each new DDL is written as a new-numbered migration file, **do not modify already-applied migrations** (changing a historical migration breaks checksum consistency).

### 3.2 failure and roll back

- Each migration runs inside a Postgres **single transaction** (DDL is transactional in PG) → on failure the entire migration is rolled back, `schema_migrations` does not write that row, **no half-applied schema is produced**.
- migration failure → portal **refuses to start** (it does not enter an unhealthy false readiness), `/api/health` returns 503 + an explicit error code `migration_failed` (§8 readiness).
- Migration files carry a `checksum`: if an applied migration's file content is changed → checksum mismatch → refuse to start + alert (guards against "editing history").
- **reverse reconciliation (ledger → local files) only warns, does not refuse to start**: a `version` that is in
  `schema_migrations` but not in `deploy/migrations/` (typical cause: a migration **renumbered**, e.g. `0039-platform-prompts` → `0040-platform-prompts`)
  ⇒ **name those versions at startup**. An already-deployed database cannot be rewound (the migration history is a
  fact), so this is an ops clue rather than a correctness gate; the cost is that the orphan's checksum is no longer validated thereafter. Criterion: `portal/test/migrate.test.js` (R10,
  runs without PG); when the ledger and local files agree **no warn may be emitted** (otherwise the alert gets silenced into noise).
- **data migrations** (lossy / large-table rewrite) must explicitly `SET lock_timeout` + be idempotent (`IF NOT EXISTS`, etc.), following the `statement_timeout`/`lock_timeout` baseline of env §11.2; on timeout roll back and retry, do not hard-wait on locks.

### 3.3 how `docs/data/schema.sql` is applied

- **baseline frozen since P1**: `schema.sql` contains only the tables that are final under P1. All schema evolution since `0001` is written **only** into `deploy/migrations/` (takes effect incrementally, see §3.1); do not write back into the baseline (it would change the checksum of `0000_baseline` → the runner refuses to start, §3.2). That is: a new table/new column appearing in the baseline is a bug.
- **empty database**: under P1 executed by `deploy/db-init/00-init.sh` (superuser), order see §3.1; you can also manually run as superuser `psql -f docs/data/schema.sql` (self-contained: at the top idempotently create roles → create tables → land `0000_baseline` → grant the minimal DML GRANT), recording `0000_baseline`.
- **production/P1**: the baseline is completed by the db-init superuser; then `bootstrap.sql` does schema-level grants + table/sequence ownership corrected to `station_platform` + role-attribute fallback (superuser, repeatable); incremental migrations run as `station_platform` (`MIGRATE_DATABASE_URL`) — currently there is already `0001-idempotency-keys.sql` (the write-operation idempotency ledger `idempotency_keys`, portal.md §1.4), **applied automatically when portal starts** (compose `MIGRATE_ON_START: "1"`, before listening on the port; multi-instance deployment switches to running externally, see §3.1). Migration files are carried into the container by the portal image's `COPY deploy/migrations/` (`/app/deploy/migrations`).
- **existing database**: do not replay the baseline; only apply increments in `deploy/migrations/` order.
- schema.sql is kept in sync by the doc→`deploy/` **generation/copy step** (schema.sql is the source of truth, the baseline copy in `deploy/` is a deployment artifact; if it is split in the future, `docs/data/schema.sql` is authoritative).

---

## 4. Traefik static / dynamic configuration + certificates + how the firewall is applied

### 4.1 Static configuration (`traefik.yml` / CLI args)

| Item | Value | Basis |
|---|---|---|
| `api` | **`false`** (dashboard/API fully off) | topology §6 item 1 |
| `entryPoints.websecure.address` | `:${TRAEFIK_WEBSECURE_PORT}` (443) | env §5 |
| `entryPoints.websecure.http.aliasHeadersStrategy` | **`delete`** (must sit under the `http` level; writing it at the entryPoint top level fails startup) | topology §6 item 2 / spec §6.4 |
| `entryPoints.web.address` | `:${TRAEFIK_WEB_PORT}` (80, http→https redirect only) | env §5 |
| public entryPoint `forwardedHeaders.insecure` | **not configured** (client `X-Forwarded-*` is not trusted) | topology §5 common conventions |
| `providers.file.directory` | `/etc/traefik/dynamic/` (dynamic configuration directory, the file provider written out by the reconciler) | topology §5 |
| `providers.file.watch` | `true` (auto reload after a file replacement; pairs with the reconciler's temp file + atomic replace) | topology §8 |
| `certificatesResolvers.le.acme.dnsChallenge` | Let's Encrypt **DNS-01**, `provider`/credentials injected via env vars (**not written into traefik.yml**), SAN = a single umbrella-domain wildcard `*.fde.erix.vip` (station/llm/preview all fall inside single-label coverage, env §2 #57; the old three-SAN union reading is obsolete) | env §2 (🕓 enabled at deployment time; P1 development self-signed/http, env §0) |
| `log.level` | **`INFO`** (production); `DEBUG` is acceptable for P1 joint debugging. With `--api=false` the access log still outputs normally | — |
| `accessLog.filePath` | `/var/log/traefik/access.log` (raw logs, **not a basis for audits**, topology §5.2) | — |

### 4.2 Dynamic configuration directory and permissions

- Directory: host `/docker/fde-station/edge/dynamic/` (600 files), in-container `/etc/traefik/dynamic/` (RO).
- **Single writer**: portal (reconciler) generates the entire dynamic configuration → temp file → schema validation → `mv` atomic replace → file provider reload; on failure the previous version of the file is kept (topology §8).
- **Write boundary (B5)**: portal has RW only on the two subdirectories `dynamic/` and `firewall/`; `traefik.yml` (static), `acme.json`, `logs/` are **not mounted to portal** (§2.2). Traefik is read-only on `dynamic/`, separately RW on `acme.json` (600, Traefik only), and RW on `logs/` (Traefik only).
- Dynamic configuration content (P1 minimum set): portal routes + internal routes (`Host(station.<base>) && PathPrefix(/api/internal)` + `ipAllowList` derived exactly from `fde_networks`) + the `fde-auth` forwardAuth middleware (P2). **P1 includes no preview routes and no real LLM injection routes** (§7); only during P1 development may a dev-only LLM mock route be **optionally enabled** (`llm.<base>` → loopback mock, §7.3 option 1, zero real credentials).
- One router+service per allocation (a single wildcard service was rejected, topology §5); hub service `responseForwarding.flushInterval ≤ 100ms` (P3 streaming).

### 4.3 Certificate/ACME storage and permissions

- `acme.json`: `/docker/fde-station/edge/acme.json`, permissions **600**, read and write by Traefik only (§2.2).
- P1 development period: self-signed certificates or plain http (cookies use `COOKIE_PROFILE=dev-http`, env §0/§10); deployment period: DNS-01 (env §2, 🕓).

### 4.4 How the firewall is applied (selected)

> **Selected**: **the portal reconciler generates the rules file + one host systemd unit applies it at start-up / on file change** (iptables-nft, own chains + delivered rule by rule). Division of labor: generation in portal (no root privilege requirement, writes files only), application on the host (the systemd unit runs as root).

**① iptables vs nftables**: selected **iptables (iptables-nft backend, Docker default)**. Reason: Docker uses iptables (iptables-nft) to manage NAT/FORWARD/`DOCKER-USER`/`DOCKER-ISOLATION` and the INPUT rules for published ports; switching to a standalone nftables table would diverge from Docker's chains and require re-implementing Docker's NAT/forwarding handling. The rule model in topology §6.1 is expressed in iptables syntax, and lands consistently.

**② The rule set (semantics, matching topology §6.1 item by item; the single source of truth remains topology §6.1)**:

Own chain `STATION-INPUT` (tightening the host's local services, pulled into INPUT by `-j STATION-INPUT`):

```
-m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
-s <FDE CIDR> -p tcp --dport 443 -j ACCEPT      # Traefik (host network)
-s <FDE CIDR> -j DROP                           # other host local ports
```

Own chain `STATION-DOCKER-USER` (tightening forwarding/publish, pulled into DOCKER-USER by `-j STATION-DOCKER-USER`). The reconciler emits this order (load-bearing): **first** one `-s <FDE CIDR> … DNAT -j DROP` per FDE (allowed + restricted alike, it also overrides ESTABLISHED), **then** the restricted users' egress rules (per-user egress item below), and **last** the global `ESTABLISHED,RELATED ACCEPT`. Putting the global ACCEPT last means a restricted user's final `-s <FDE CIDR> -j DROP` sits **before** it ⇒ flipping a user to `restricted` cuts their already-established outbound connections immediately (no conntrack flush needed); reply traffic (dst = FDE) does not match `-s <FDE>` so it is still let through by the trailing ACCEPT. (`STATION-INPUT` keeps ACCEPT first — the §4.4 established shape, unchanged.)

```
-m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT   # 回包放行，放在**最后**（见下）
-s <FDE CIDR> -m conntrack --ctstate DNAT -j DROP
```

- **Derivation (the only reading in topology §5.1)**: `<FDE CIDR>` takes, for **every row** in `fde_networks` with `state ∈ {allocated, active}`, that row's exact `subnet` (`/29` or `/28`) to generate one `-s <CIDR>` rule. **Never write the `/16` aggregate pool into the allow range** (pool range ≠ allow range).
- **Does not affect non-FDE traffic or container egress**: both own chains default to `RETURN` (non-FDE traffic falls straight back onto the existing INPUT/DOCKER-USER rules, without hurting the host's other services); container-egress MASQUERADE lives in the nat table POSTROUTING, container DNS lives in netns `127.0.0.11`, and cross-bridge forwarding is handled by `DOCKER-ISOLATION` — all three **bypass** these two chains, so they are naturally unaffected (topology §6.1).
- **Per-user egress (issue #1163)**: for **restricted** users (`users.internet_access_enabled = false`) the reconciler emits their extra `STATION-DOCKER-USER` rules **after** every FDE's DNAT DROP and **before** the global `ESTABLISHED,RELATED ACCEPT` (which is last), in this order (the order is load-bearing):

```
-A STATION-DOCKER-USER -s <FDE CIDR> -o br-+     -j RETURN   # 先放行内网桥，避开 DOCKER-ISOLATION
-A STATION-DOCKER-USER -s <FDE CIDR> -o docker0  -j RETURN
-A STATION-DOCKER-USER -s <FDE CIDR> -d <ipamPoolDefault.cidr> -j DROP   # pool DROP 先于 intranet ACCEPT
-A STATION-DOCKER-USER -s <FDE CIDR> -d <ipamPoolLarge.cidr>   -j DROP
-A STATION-DOCKER-USER -s <FDE CIDR> -d <intranetCidrN> -j ACCEPT        # 多条，按 config.firewallIntranetCidrs 顺序
-A STATION-DOCKER-USER -s <FDE CIDR> -j DROP                             # 最终兜底
```

  The `-o br-+` / `-o docker0` RETURN come **before** the pool DROP / intranet ACCEPT (otherwise an intranet CIDR containing `10/8` would bypass DOCKER-ISOLATION and let the restricted user reach other FDE bridges / the backend network); pool DROP before intranet ACCEPT (pool range ≠ allow range); the final `-s <FDE CIDR> -j DROP` catches everything else and, because the global `ESTABLISHED,RELATED ACCEPT` is emitted **after** all restricted rules, it also cuts a restricted user's already-established outbound connections the moment they are flipped (reply traffic still passes via that trailing ACCEPT). Users with `internet_access_enabled = true` get **no** egress rules (they keep the plain Docker NAT path). An empty `FIREWALL_INTRANET_CIDRS` leaves a restricted user with only the RETURN + pool DROP + final DROP (no forwarding target).
- **Write discipline (issue #1163)**: the reconciler round compares the generated text against the on-disk file and **rewrites only when the bytes differ** (a byte-identical round does `utimes` on the file — enough to trigger the host path unit to re-apply, but it does not re-fsync); the path unit already re-applies on every touch. Validation is fail-closed: a `fde_networks` subnet that fails `parseCidr`, or falls outside `ipamPools`, raises and **does not write** (the last-known-good file is kept).

**③ Idempotence**: the rules are **generated by the reconciler as a full-set pure function** from `fde_networks` (the same DB snapshot → byte-identical). When applying: ① the two own chains are first cleared with `iptables -F STATION-INPUT` / `-F STATION-DOCKER-USER`, then rebuilt from the derived result (these two chains are exclusive to this platform, so flushing is safe); ② the two jump rules (`-A INPUT -j STATION-INPUT`, `-A DOCKER-USER -j STATION-DOCKER-USER`) carry the `-m comment --comment "station-fw"` marker and are **deleted first, then inserted**, so they never pile up. **The INPUT/DOCKER-USER chains themselves are never flushed** (to avoid accidentally deleting the host's/Docker's existing rules).

**④ fail-closed**:

- Once the rules are generated, run a **dry-run check** first (rule-by-rule `iptables -C`, or `iptables-restore --test` into a temporary chain); commit only when everything passes; if the commit fails, **keep the previously effective rules + alert, and never flush down to an allow state**.
- **Fallback DROP**: when the rules are missing / the check fails / the application is incomplete, the apply script **appends one emergency catch-all DROP** — tightening the two FDE pools `10.200.0.0/16` and `10.201.0.0/16` (443 excepted) as a whole down to the host's local ports, and blocking **all** their forwarding egress on `STATION-DOCKER-USER` (a general `-s <pool> -j DROP`, intranet included, so ordinary non-DNAT internet traffic cannot slip back past the ESTABLISHED ACCEPT) — **better to over-tighten** (blocking the released/unallocated segments along with them) **than ever to return to an allow state**. This fallback DROP does not conflict with "pool range ≠ allow range": that rule constrains only the **allow** rules, not the **fallback deny** (the directions are opposite).
- `FIREWALL_ENABLED=0` is only for isolated development machines with no other host services (env §10).

**⑤ Recovery after a docker restart / host restart**:

- **Host restart**: the systemd unit `station-firewall.service` (`After=docker.service network.target`, `WantedBy=multi-user.target`) applies it automatically.
- **docker daemon reload/restart** (`DOCKER-USER` is rebuilt empty by Docker, so the jump is lost): ① a `docker.service` drop-in `ExecStartPost=/usr/local/bin/station-firewall-apply`; ② the reconciler's periodic reconciliation detects a missing `-j STATION-DOCKER-USER` jump → rewrites rules.v4 (triggering the path unit to re-apply) + alerts.
- **portal/reconciler does not hold root directly**: it writes only `/docker/fde-station/edge/firewall/rules.v4` (600); `station-firewall.path` (a path unit) watches file changes and automatically triggers `station-firewall.service`.

**⑥ Landed (issue #1163, generation = Milestone B, host apply = Milestone C)**:

| Delivered file | Installed as | Role |
|---|---|---|
| `deploy/firewall/station-firewall-apply` | `/usr/local/bin/station-firewall-apply` (mode `755`) | ensure the two own chains → `iptables-restore --test --noflush` dry-run → flush **only** `STATION-INPUT` / `STATION-DOCKER-USER` → `iptables-restore --noflush` → delete-then-insert the `station-fw` jump into `INPUT` and into `DOCKER-USER` |
| `deploy/firewall/station-firewall.service` | `/etc/systemd/system/station-firewall.service` | the ⑤ **boot** path (`Type=oneshot`, `After=docker.service network.target`, `WantedBy=multi-user.target`) |
| `deploy/firewall/station-firewall.path` | `/etc/systemd/system/station-firewall.path` | the ⑤ **file-change** path (`PathModified=/docker/fde-station/edge/firewall/rules.v4` → `Unit=station-firewall.service`); the watched path must equal the stack's `FIREWALL_RULES_DIR_HOST` + `/rules.v4` |
| `deploy/firewall/docker.service.drop-in.conf` | `/etc/systemd/system/docker.service.d/station-firewall.conf` | the ⑤ **daemon-restart** path (`ExecStartPost=` replay) |

- **Generation side (portal)**: `renderFirewallRules` is a full-set pure function of `fde_networks` (byte-identical for the same snapshot); the round **rewrites only when the bytes differ** and otherwise only `utimes` the file — which is what makes the path unit re-apply **every round** (30s) without re-fsyncing. Validation is fail-closed: an unparseable or out-of-pool subnet raises and leaves the last-known-good file untouched.
- **Install steps** are not duplicated here: they live in `deploy/firewall/README.md` (+ `README.zh.md`) — install the script `755`, the units into `/etc/systemd/system/`, `systemctl daemon-reload`, `systemctl enable --now station-firewall.path`, the docker drop-in, and the manual acceptance commands (`iptables -S STATION-INPUT` / `iptables -S STATION-DOCKER-USER`, `iptables -S INPUT | head`, `iptables-restore --test`).
- **Fallback DROP shape (④, as implemented)**: on a missing / unreadable / empty rules file, or a dry-run or commit failure, the script flushes the two own chains and writes instead — `STATION-INPUT`: `ESTABLISHED,RELATED ACCEPT`, then per pool (`10.200.0.0/16`, `10.201.0.0/16`) `-p tcp --dport 443 ACCEPT` followed by `-j DROP`; `STATION-DOCKER-USER`: per pool a `-m conntrack --ctstate DNAT -j DROP` **and** a general `-s <pool> -j DROP` (both **before** the `ESTABLISHED,RELATED ACCEPT`, so ordinary non-DNAT forwarding egress from the FDE pools is blocked too — reply traffic has dst = container and does not match `-s <pool>`, so it is still let through by the trailing ACCEPT). The jumps are re-installed either way. Exit codes: `0` applied (or `FIREWALL_ENABLED=0`) · `1` fallback DROP engaged · `2` `iptables` / `iptables-restore` missing.
- **What the code does *not* do**: no installer — the units must be installed once per host by the operator (until then portal writes rules that nothing applies), and the script never runs `iptables -F` on `INPUT` / `FORWARD` / `DOCKER-USER` and never changes a chain policy.

---

## 5. Docker socket policy (mount the socket directly vs socket-proxy)

**Selected: proxy** (do not mount the socket `docker.sock` directly). **The current implementation is the in-house admission proxy of §5.1 (`station-docker-proxy`)**; the tecnativa solution table in this section is historical record only (replaced by §5.1).

| Item | Value |
|---|---|
| Image | Historical record: `SOCKET_PROXY_IMAGE` = `tecnativa/docker-socket-proxy` (**deprecated**, see §5.1) |
| Mount | `/var/run/docker.sock` → `/var/run/docker.sock` (**RO**) |
| API allowlist | `CONTAINERS=1`, `NETWORKS=1`, `POST=1`, **everything else 0** (`IMAGES/EXEC/SYSTEM/AUTH/SECRETS/BUILD/COMMIT/PLUGINS/SWARM/INFO/VOLUMES/…`); `POST=1` → **allows the non-GET methods needed by the containers/networks lifecycle** (since WP2b, portal creates/starts/stops/deletes FDE containers through it) |
| Hardening | `--security-opt no-new-privileges` + `cap_drop: [ALL]` + `read_only` (`/tmp`, `/run`, `/var/lib/haproxy` go through tmpfs); no publish, only the `backend` network |
| portal connection | `DOCKER_HOST=tcp://station-docker-proxy:2375` |

> **Relaxed in WP2b (the Docker APIs portal can actually use through socket-proxy)**: under `POST=1` all methods inside the two categories `CONTAINERS=1`/`NETWORKS=1` are allowed——`/_ping`, `/version`, `/containers/json`, `/containers/create`, `/containers/{id}/json`, `/containers/{id}/start|stop`, `DELETE /containers/{id}`, `/networks`, `/networks/create`, `/networks/{id}`, `DELETE /networks/{id}`. **The real path-level minimum surface falls back on the portal-side code-layer allowlist** (see "implementation deviation" below).

### 5.1 ✅ the in-house admission proxy implements the contract's path-level + parameter-level allowlist

> **Replaced tecnativa/docker-socket-proxy**: the in-house zero-dependency Node admission proxy (`deploy/fde-proxy/server.js`, compose service `station-docker-proxy`) lands the "path-level minimum surface" intent of §5——**method+path allowlist (12 contract paths) + POST /containers/create parameter-level policy validation**, no longer depending on the soft boundary of "socket-proxy category level + portal code layer".

(historical record, for context:) measured confirmation against the haproxy template of `tecnativa/docker-socket-proxy:v0.5.0`:

- **`POST` is a global method gate**: the first line of the template is `http-request deny unless METH_GET \|\| { env(POST) -m bool }`——`POST=1` allows **all** non-GET methods, with **no** granularity for "distinguishing POST by endpoint category/path", so a path-level POST allowlist cannot be expressed with env on that image.

**What the in-house proxy lands (the real security boundary)**:

- **Path allowlist (12 entries)**: `GET /_ping`, `GET /version`, `GET /containers/json`, `POST /containers/create`, `GET /containers/{name}/json`, `POST /containers/{name}/start|stop`, `DELETE /containers/{name}`, `GET /networks`, `POST /networks/create`, `GET /networks/{name}`, `DELETE /networks/{name}`; all other paths get 403.
- **create parameter-level validation (§5 B6, enforced inside the proxy)**: rejects `Privileged` / `PidMode=host` / `NetworkMode=host`; `PortBindings` must be empty; `CapDrop` must contain `ALL`; `SecurityOpt` must contain `no-new-privileges`; the binds source must be under `USERSPACE_ROOT` and must not contain `docker.sock`; `Image` must match an `IMAGE_ALLOWLIST` prefix (configurable via env). Non-compliant → 403 + reason.
- **Runtime identity**: `user: "0:1000"`——uid 0 (root) reads and writes `docker.sock` with owner permissions (host `root:docker` 660); gid 1000 (erix group) traverses the `0770` user-space directories with group permissions (user-space §6.2: the criterion is exactly `0770`, no setgid; issue #273). Under `cap_drop: ALL` root has **no `DAC_OVERRIDE`**, so group permissions are what make `realpath` validation of the bind source possible (prevents symlink escape); otherwise the `0770` directories (other=---) return `EACCES` and bind validation misjudges it as "not resolvable".
- **Remaining allowed paths are forwarded as-is (including streaming)**.

**Allowlist rationale (each item corresponds to the minimum surface portal actually needs)**:

- `CONTAINERS`: the FDE container lifecycle (create/start/stop/rm/inspect/ps)——portal's core responsibility.
- `NETWORKS`: the FDE network lifecycle (`network create --subnet` / inspect / ls / rm), onboarding/offboarding.
- **Removed `VOLUMES`**: portal uses **bind mount** rather than docker volume (the four rw host paths of user-space §2.2 + the one ro credential source of #399), and does not need the `VOLUMES` API (`inspect/ls` volume observation is unnecessary, and it is one more surface from which host volumes can be enumerated once compromised).
- **Not granted `IMAGES`**: the FDE image is pre-pulled by the host at deployment time (§1); portal does not need it and should not be able to pull arbitrary images (prevents pulling a malicious image once compromised).
- **Not granted `EXEC`**: once portal is compromised, `docker exec` into any container = privilege escalation across a trust boundary (violates invariant one).
- **Not granted `SYSTEM`/`AUTH`/`SECRETS`**: prevents reading host docker config/credentials/secrets.
- **Not granted `BUILD`/`COMMIT`**: prevents image tampering/escape surface.

> **Parameter-level constraints (B6: the `POST /containers/create` parameter-level allowlist is already enforced inside the admission proxy, no longer depending on the portal code layer)**: the real minimum surface = the create-field allowlist that the proxy enforces **before** `POST /containers/create`——
>
> - **Image**: only allow **the immutable reference of the pre-pulled / locally built `FDE_IMAGE`** (issue #27 dual track, two forms: ① `image@sha256:…`; ② `sha256:<imageId>`, env §10); reject any tag-only image / other image / empty `image`.
> - **Network**: only allow `fde-<name>` (this FDE's network name, consistent with `fde_networks.network_name`); reject `backend` / `host` / `bridge` / other network names.
> - **bind mount**: a **deny-by-default prefix allowlist** (#1197 2B; the old text said "especially reject `/docker/**`", which became self-contradictory once the FDE space itself lives under `/docker/fde-station/users`). The only accepted sources are the three rw `USER_SPACE_ROOT/<fde>/{home,projects,cache}` (suffix set = single source of truth `portal/shared/jail-mounts.js#JAIL_RUN_CWD_HOST_SUFFIXES`; the directory root is built by `portal/shared/user-space-dir.js#userSpaceDir` = `<root>/<fde>`) plus the read-only sources `USER_SPACE_ROOT/<fde>/platform/{git,skills}` (dest fixed to `/run/erix/git` / `/run/erix/skills`, mode must be `ro`, source must end with `platform/git` / `platform/skills`; any unsatisfied rule ⇒ 403); **plus one host-global read-only source** `/etc/ssl/certs` → `/run/station/ca` (#1253 — the third platform fixed ro mount: dest must equal `/run/station/ca`, mode must be `ro`, and the source must equal `/etc/ssl/certs` **exactly after `path.resolve`** — not merely "ends with"; unlike git/skills this source is **not** under `USER_SPACE_ROOT` and does not go through the `<fde>/platform/...` suffix branch; **plus a fourth platform fixed ro mount** `USER_SPACE_ROOT/<fde>/projects_ro` → `/run/erix/projects_ro` (#1244 slice 6 — the supervisor's read-only copies of subordinates' applications: dest must equal `/run/erix/projects_ro`, mode must be `ro`, and the source must be exactly the `projects_ro` leaf directly under the FDE directory; the fde-proxy allowlist derives it structurally from `JAIL_MOUNTS`, and the portal provisioner rejects any `USER_SPACE_ROOT` bind whose container destination is not one of the `JAIL_MOUNTS` fixed destinations). **Everything else is rejected** — the FDE directory itself, other FDEs' directories (cross-FDE), **`/docker` itself, `/docker/fde-station` and any legacy `/docker/station-*`**, `/var/run/docker.sock`, `/`, and any `..` traversal. The v0.1.x allowlist also had a fourth entry `worktrees`, removed together with **D8 revision + #81 P2.5** (⇒ [`fde-platform.md`](fde-platform.md) appendix A.1).
> - **Forbidden items (hard reject)**: `--privileged`, `--pid=host`, `--network=host`, `--device`, `--cap-add` beyond the §6.2 allowlist, any security option other than `--security-opt`, `--publish` (`-p`).
> - **`--ip`**: only allow the fixed address `.2` within that FDE's `/29` (or `/28`); other IPs are rejected.
>
> **Blast radius when compromised**: after portal is compromised, an attacker going through the admission proxy can **at most** "start a container satisfying the allowlist at an already-authorized FDE slot using the `FDE_IMAGE` digest"——that is, **resource abuse inside that FDE's own /29 + read access to that FDE's bind mount**; it **cannot** pull arbitrary images, `exec` into other containers, publish ports, mount `docker.sock`, escape the host via `privileged`/host PID/host network, or change other networks/volumes. **Cross-FDE and host escape are blocked by the allowlist**; vertical privilege escalation (`EXEC`/`SYSTEM`/`AUTH`/`SECRETS`) is blocked by the proxy path allowlist. Residual risk = the data plane of the single compromised FDE (principle four: FDE self-harm is accepted to begin with, see runner §11.3).

> **Residual risks (third round of hardening, recorded without changing code)**:
> 1. **bind TOCTOU**: after the proxy validates the bind source and before Docker actually mounts it, the host path may be swapped for a symlink. The trigger precondition is that the attacker can change the host bind source (only possible once portal is compromised; FDE users cannot reach the proxy——an FDE only attaches to its own `/29` and is not in `backend`). Recorded as a known residual risk.
> 2. **Lifecycle object replacement race**: after inspect passes and before the by-name start/stop/rm, an object of the same name may be replaced (the inspect-then-by-name-operation race). Same as above: the attacker must be able to change Docker objects visible to the proxy (= portal compromised), so it falls into the same category.

> An FDE container **never mounts `docker.sock`, and cannot reach the admission proxy either** (an FDE only attaches to its own `/29`, not in `backend`).

---

## 6. FDE container creation contract (portal via Docker API, templated)

> ⚠️ **WP2b delivered**: portal creates/starts/stops/deletes FDE containers through **`station-docker-proxy`** (the in-house admission proxy, method+path allowlist of 12 entries + create parameter-level allowlist); the field-level contract of this section is the implementation basis for `portal/src/provisioner.js` (the create-field allowlist is in §5.1).
>
> The **complete contract** for paths/UID/permissions takes [`user-space.md`](user-space.md) as the source of truth (this document §6 references it, does not rewrite it). The field-level contract below is what portal's container-creation implementation follows as written.

### 6.1 Network creation (explicit subnet)

1. Get the FDE's `subnet` from `fde_networks` (`10.200.<n>.0/29` or, for large FDEs, `10.201.<n>.0/28`).
2. **Validate via Docker API before creating the network** that the subnet does not overlap with existing networks / `fde_networks` (topology §8).
3. `docker network create --subnet <subnet> --gateway <gateway> fde-<name>` (gateway = the network's `.1`, = `host(subnet)+1`, schema.sql `fde_networks.gateway`).

### 6.2 Container creation parameters

| Parameter | Value | Basis |
|---|---|---|
| `--name` | `fde-<name>` (docker container name = `fde_networks.network_name`) | env §6 |
| `--network` | `fde-<name>` (**attach only its own `/29`**, not backend/control) | topology §2.2 D-1 |
| `--ip` | `<gateway> + 1` (= `.2`, fixed address for the FDE main container; Traefik preview / LLM backend uses `10.200.<n>.2:<port>`) | topology §3 / §4-L2 |
| `--add-host` | `station.<base>:<gateway>` + `llm.<base>:<gateway>` (**two entries**, mapping to this FDE's bridge gateway `.1`; in-container resolution does not go through DNS) | env §0/§1, topology §4-L3 |
| `--init` | `true` (docker's built-in tini as PID 1, reap + signal forwarding; **entrypoint must not repeat `tini --`**, avoiding double init) | runner §2.3 option (a) |
| `--restart` | `unless-stopped` | spec §14 |
| entrypoint/command | `station-agentd` (**direct** exec; `--init`'s tini is already PID 1, agentd is PID 2) | runner §2.3 |
| env | `ERIX_STATION_TOKEN` (per-container token, generated at container creation, **only the hash is stored in the DB**, the raw value is injected into container env, runner §4.4); `ERIX_STATION_BASE_URL=https://station.<base>/api/internal`; `ERIX_FDE_NAME=<name>` | runner §4.1 |
| `--security-opt` | `no-new-privileges` | topology §6.2 |
| `--cap-drop` / `--cap-add` | `--cap-drop ALL`, re-add the minimum set required at runtime (`SETUID`/`SETGID`/`CHOWN`/`DAC_OVERRIDE`/`FOWNER`/`CAP_KILL`): the first five are for root startup then drop to 1001, fork worker switching to 1002, chown workspace; **`CAP_KILL` lets agentd (UID 1001) send `SIGTERM`/`SIGKILL` to the worker (UID 1002, different UID) on lease lost / stop** (cross-UID `kill(2)` requires `CAP_KILL`, runner §2.4/§6.4/§6.5). **Do not grant `NET_ADMIN`/`SYS_ADMIN`/`SYS_PTRACE`** | topology §6.2 / runner §11.3 |
| seccomp/AppArmor | Keep the default profile | topology §6.2 |
| Resource limits | `--memory` default `4g` (issue #27 decided 2026-09-18, peak needed by dotnet build/chromium under B-tier image; env `FDE_MEMORY_LIMIT` adjustable, `0` = unlimited); `--pids` etc. set by portal via Docker API | spec §14 / issue #27 |

> **PID 1 / signals / zombie reaping (B12 final: single init, no double init)**: `--init=true` causes docker to inject tini as PID 1; entrypoint/command is directly `station-agentd` (PID 2). stop/restart behavior: `docker stop` sends `SIGTERM` to tini → tini forwards to agentd → agentd sends `SIGTERM` to running workers (5s grace) → `SIGKILL` (runner §2.4); under `unless-stopped` if agentd crashes → container exits → docker restarts it. **Zombie reaping verification (smoke test, testing.md §3.8)**: `docker exec fde-<name> ps -ef` asserts no `<defunct>` (dev server exits are reaped by tini, no zombie left behind).
>
> **`CAP_KILL` and the worker's capability set (B7, corrected by #1290)**: The container starts as root, then `runner/entrypoint.sh` execs `setpriv --reuid=1001 --regid=1000 --init-groups --inh-caps=+setuid,+setgid,+kill --ambient-caps=+setuid,+setgid,+kill` — i.e. agentd (UID 1001) keeps exactly three **ambient** capabilities: `SETUID`/`SETGID` (switch to the worker UID at spawn) and `CAP_KILL` (cross-UID `kill(2)` on lease lost / stop, runner §2.4/§6.4/§6.5 — without it the cross-UID kill gets `EPERM`). There is **no** `prctl(PR_SET_KEEPCAPS, 1)` + `capset()` in the implementation: `setpriv`'s ambient/inheritable flags are the mechanism, and ambient capabilities are exactly what survives `setuid(2)` and `execve`. Two consequences are measured facts and both are load-bearing: ① the `--bounding-set=-all,+setuid,+setgid,+kill` flag on that same command line is **inert** — narrowing the bounding set requires `CAP_SETPCAP`, which the container does not grant, so `CapBnd` stays at whatever Docker handed in (measured `0xe0`); ② because ambient caps cross `execve`, the worker used to inherit them too (`fork({uid,gid})` only calls `setuid(2)` and clears nothing) ⇒ the worker (UID 1002) ran with `CapEff=CapAmb=0xe0` and could `setpriv --reuid=0` itself to container root, with shell children inheriting the same set. Hence `spawnWorker` execs through `setpriv --reuid=<workerUid> --regid=<workerGid> --init-groups --inh-caps=-all --ambient-caps=-all --no-new-privs` (runner §11.3): UID switch and capability clearing happen in the **same** exec, and the worker ends with an empty capability set. `no-new-privileges` is set on that worker exec (the worker must not gain privileges via setuid bits); its absence on the agentd exec does not affect the retention above (ambient/inh retention is not privilege escalation). If `CAP_KILL` were not retained, the design would have to switch to same-UID / supervisor model (runner §11.3 alternative). Cross-UID signal and worker-caps smoke tests see testing.md §3.8.

### 6.3 UID/GID (references user-space §6.1)

| Role | UID | GID | Runs at |
|---|---|---|---|
| FDE user `erix` | 1000 | 1000 | FDE container (workspace owner, dev servers) |
| `erix-agentd` | 1001 | 1000 | sole token holder, starts as root then drops to 1001 |
| `erix-worker` | 1002 | 1000 | UID switched at fork + token removed from env |

Three users pre-created in the image: `erix`(1000) / `erix-agentd`(1001) / `erix-worker`(1002) (same GID 1000); HOME inside container = `/home/<user>` (`FDE_CONTAINER_USER=erix`, ⚠️ hard-coded `erix` pending the decision-maker's confirmation, user-space §2.4).

### 6.4 User space mounts (references user-space §2.4)

| Host source | FDE container target | Owner |
|---|---|---|
| `/docker/fde-station/users/<fde>/home` | `/home/<user>` | `erix`(1000) |
| `/docker/fde-station/users/<fde>/projects` | `/home/<user>/projects` | `erix`(1000) |
| `/docker/fde-station/users/<fde>/worktrees` | `/home/<user>/worktrees` | **Decommissioned** (D8 revision + #81 P2.5, was `erix`(1000)): agentd no longer creates worktrees, old workstations may still have residual directories |
| `/docker/fde-station/users/<fde>/cache` | `/home/<user>/cache` | `erix`(1000) |
| `/docker/fde-station/users/<fde>/platform/git` (**`:ro`**, #399) | `/run/erix/git` | portal(root), directories `0755`/files `0644` |
| `/etc/ssl/certs` (**`:ro`**, host-global, #1253) | `/run/station/ca` | host system, ro bind (the host CA directory, read-only; not under `USER_SPACE_ROOT`, does not overlay the image's own `/etc/ssl/certs`) |
| `/docker/fde-station/users/<fde>/projects_ro` (**`:ro`**, #1244 slice 6) | `/run/erix/projects_ro` | portal (root), dirs 0755; the supervisor's read-only view of subordinates' application copies (synced by the platform from the host side, never mounted for the copy's owner; sync/revocation logic = `portal/src/projects-ro.js`) |

> Platform files (`config.json`/`ports.json`/`AGENTS.md`/`manifest.json`) are written directly to the host bind mount by portal (materializer) as root (tmp+fsync+rename atomic replace), owner root:root, mode `0644`/`0444`, read-only inside the container (prevents accidental modification, not a security boundary) — full contract see user-space §4/§5/§6.

---

## 7. P1 scope declaration (included / not included + how not-included items are deployed)

> Consistent with the phasing plan in spec §15; here the "how it is deployed" is brought down to the compose/creation contract level.

### 7.1 P1 included

- **Platform compose services**: `station-edge` (Traefik, host network) + `station-portal` + `station-db` + `station-docker-proxy`; `station-litellm` is an explicit opt-in `litellm` profile (§2).
- **Single FDE container** (including `station-agentd`/`station-runner`/erix-agent) ✅ **delivered by WP2b**: the dynamic creation of FDE containers (portal via Docker API + socket-proxy, §6) is implemented by `portal/src/provisioner.js` (default `traefik/whoami` stand-in during development, switching to the runner image in production).
- **Login** (local accounts + `crypto.scrypt` password hashing (P1 skeleton; after the decision-maker confirms, argon2id will be smoothly migrated to via self-describing hashes, portal §2.9.4) + mandatory TOTP, bootstrap CLI, portal §2.9), **project list/creation** (including project-level **single-port** allocation + `ports.json` materialization, spec §8.2/§8.5), **chat (SSE)**, and **stop**.
- **internal API** (the full outbound channel agentd ↔ portal) + **firewall enforcement** (§4.4) + **DB migrations** (§3).
- P1 acceptance = the P1 row of spec §15 "login→create project→chat→tool card→stop".

### 7.2 P1 not included + how it is deployed

| Item | Phase | How it is deployed in P1 |
|---|---|---|
| **Preview iframe** (`*.fde.<base>` browser access + forwardAuth preview-credential ticket/cookie) | P2 | **The preview route is not deployed**: the `*.fde.<base>` preview route is not published. The preview-credential code is ready (WP2b has implemented issuance/validation/`allocated→active`, portal.md §2.8); P1 simply does not enable it (fail-closed: no preview route in the route table = unreachable); port allocation still lands in the DB as usual |
| **Multiple FDEs** | P2 | Only a single FDE is deployed (exactly one `fde-<name>`) |
| **Run-level port block + event replay UI** | P2 | Only project-level single port (spec §8.2); run-level port allocation / URLs carrying a runId are not enabled |
| **Tool approval** | P2 | **Not deployed at all**: approval tickets / approval UI / approval relay (tools execute directly; the judge intercept chain is wired in in P2, the runner §10 endpoints are enabled only in P2) |
| **SSO / OIDC** | P2 | **Not deployed** for OIDC (P1 is always `auth_source=local`, env §4/portal §2.1) |
| **LLM gateway (issue #117)** | P1 (phase 2 already wired in) | Optional `station-litellm` profile; LiteLLM is the single source of truth for the model catalog and upstream credentials, default loopback `127.0.0.1:4100`; the portal admin API is a thin proxy for it, and Traefik's per-FDE routers share the `llm-gateway` service. The old `station-mock-llm` has been deleted; integration tests use LiteLLM's native `mock_response`. |
| **Notification channels** (email/IM webhook) | P2+ | Not deployed; the alert **state** (`failed`+code) is queryable from the DB in P1 (spec §14 / user-space §7.3) |
| **Backup / high availability** | System-level plan (issue #3) | Not deployed; the platform only guarantees that data lands on the volume and that the DB is in a form that a system-level backup can back up (spec §14) |

### 7.3 LLM integration-test model

> **Status: the historical plan below is deprecated.** The current integration e2e creates a LiteLLM credential and a native mock model (with `litellm_params.mock_response` / `mock_delay`) via the admin-console API, then mints a per-FDE virtual key through the normal binding API. The tests validate the model allowlist, key injection via Traefik, and the run's final state; no standalone mock gateway is deployed, and no product test backdoor is introduced.

> Red line (topology D-4 / spec §11.4): **zero real LLM credentials** inside the container — P1 **is no exception**. The temporary-exemption path of "injecting `LLM_DEV_BASE_URL` + `LLM_DEV_API_KEY` into the container" has been deleted: **no real LLM key is ever injected via portal env, never enters `config.json`, and never enters the container env/image**.

- **What the mock gateway is**: a locally running **OpenAI-compatible `/v1/chat/completions` mock** (returns canned/streaming SSE responses; ✅ WP3a has implemented virtual-key shape validation of `erix-*` and streaming/non-streaming; you can inject `429 rate_limited` or error codes to test error mapping, testing.md §3.9), **containing no real LLM key and accessing no upstream LLM**.
- **Deployment location (dev-only helper)**: ✅ **WP3a has landed it as a standalone compose service `station-mock-llm`** (`portal/mock-gateway/`, zero-dependency Node, data-plane publish only on the host loopback `127.0.0.1:${LLM_GATEWAY_PORT:-4000}`, hardened with read_only + cap_drop:ALL); issue #117 phase 1 still keeps this service and it occupies 4000, while LiteLLM is validated separately on 4100 via the `litellm` profile; port allocation will be adjusted after the portal-side switch.
- **How to satisfy the "injection via Traefik" chain (choose one of two)**:
  1. **Full rehearsal of the injection chain (recommended)**: during P1 development you **may optionally enable** the `llm.<base>` route (same form as P3: `Host(llm.<base>) && ClientIP(<this FDE's exact subnet>)` → headers middleware overrides `Authorization` → service loopback `127.0.0.1:4000`), but what is injected is a **mock sentinel value** (e.g. `Authorization: Bearer erix-mock`, not a real key; the mock only validates/ignores this value); the container `--add-host llm.<base>:<this FDE's gateway IP>`, `config.json` placeholder key + `endpoint=https://llm.<base>/v1` are **exactly the same** as P3. This way P1 rehearses the full chain of "ClientIP identifies the caller → override the spoofed Authorization → loop back to the gateway", with **zero real credentials throughout**.
  2. **Mock-mode simplification (⚠️ awaiting the decision-maker)**: P1 does not enable the `llm.<base>` injection route; `config.json`'s `endpoint` points directly at the mock loopback (the container maps the host mock address via `--add-host`) + a placeholder key. This simplification does not rehearse the injection chain, but it **still meets the zero-real-credentials red line** (placeholder key + mock, no real key). Production/P3 always return to the full chain of option 1.
- **The red line is unchanged**: no matter which option, **never** does any real LLM key appear in the container env/files/image (variables of the `LLM_DEV_API_KEY` kind are **deleted**); the mock gateway itself also holds no real LLM key. Any statement of a "temporary P1-development exemption" is void.

---

## 8. readiness semantics (readiness criteria)

| Component | "readiness" criteria | Consumer |
|---|---|---|
| **station-db** | the compose healthcheck only checks that **`pg_isready` accepts connections** (currently reads compose `:51-56`, **not** "migrations at head"); "migrations have reached head" is judged by **portal itself** via its `/healthz` (next row), not by the DB container's health criterion | portal `depends_on: service_healthy` → portal then starts listening |
| **portal** | `/healthz` (= `/api/health`) returns 200 = DB reachable + migrations at head + no fatal init errors (returns 503 when `migration_failed`) | compose healthcheck; the Traefik route becomes naturally serviceable (502 when portal is not ready) |
| **station-docker-proxy** | the compose healthcheck `GET tcp://…:2375/_ping` returns ok (§2.3) —— but portal's `depends_on` for it writes only `service_started`, and **health status is not on the startup chain** (the current state, not a recommendation) | portal reports an error immediately when its first Docker API call fails (it does not rely on the compose dependency position) |
| **Traefik** | process up + listening on `TRAEFIK_WEB_PORT`/`TRAEFIK_WEBSECURE_PORT` (host `ss -tln`) + static/dynamic config loaded without error. `--api=false` has no in-band ping → no healthcheck; detection relies on the restart policy + reconciler reconciliation | no compose dependency; the reconciliation job decides whether the routes are in effect |
| **agentd (FDE container)** | ① the SSE downlink `GET /api/internal/stream` is established; ② startup-read completion (validation of `manifest.json`, user-space §3/§5.4); ③ the first heartbeat report succeeds (portal `containers.last_heartbeat` refreshes within 45s) | portal: `containers.status` goes from `creating` → `running` (heartbeat is the proof of being online, runner §4.2) |

> Full-chain readiness order: `station-db` healthy → `station-portal` migrated + healthy → portal registers healthy → the reconciler writes the Traefik dynamic config → Traefik reload → agentd connects the SSE + heartbeat → the container is `running`.

---

## 9. ⚠️ awaiting the decision-maker + handed-off sync points

### 9.1 This document awaiting the decision-maker (per the preferred reading in principles §4, no new values invented)

| # | Item | Current preferred reading |
|---|---|---|
| 1 | The specific patch numbers and digests of `postgres:16` / `traefik:v3` / socket-proxy | Deployment-time facts, pinned after being probed by env §9 (P1 development follows env §0, not blocking); LiteLLM has already been pinned to `v1.103.2` + digest per issue #117 |
| 2 | The exact cap list for the FDE image (the minimal `--cap-add` set) | Converged by the FDE image smoke test; `NET_ADMIN`/`SYS_ADMIN`/`SYS_PTRACE` are forbidden |
| 3 | The in-container user name is fixed to `erix` | Fixed to `erix` (the same reading as user-space §2.4) |
| 4 | The specific log-rotation `max-size`/`max-file` values | The ops convention in env §11.4 |

### 9.2 Handed-off sync points (settled)

| # | Target document | What to sync |
|---|---|---|
| S2 | `data/model.md` §2.2 | ✅ landed: `allocated → active` is ruled as "released on the first forward-auth pass" (model.md has been rewritten to the final wording) |
| S3 | `data/schema.sql` | ✅ landed: the `users.fde_name` CHECK and the `schema_migrations` table have both landed in the schema |
| S4 | `api/portal.md` §9 (internal) | No new port-reporting endpoint is needed (§8.6 chose the forward-auth trigger, not runner reporting) —— confirming that nothing new is added is enough |
| S5 | `docs/README.md` outstanding-documents list | Records that this document has been delivered as the "P1 deployment contract" —— `deploy/` has landed and is running (the README "what exists now" section has been updated), and this document is its contractual basis |

---

## 10. Cross-references

| Topic | Location |
|---|---|
| The main specification (network/ports/container templates/phasing) | [`fde-platform.md`](fde-platform.md) §5/§8/§12/§15 |
| Network and access topology (single source of truth) | [`topology.md`](topology.md) |
| User-space materialization (UID/permissions/atomic writes) | [`user-space.md`](user-space.md) |
| In-container processes/credentials/outbound protocol | [`runner-integration.md`](runner-integration.md) |
| Deployment parameters + runtime parameters | [`../env.md`](../env.md) §10/§11 |
| Data model/state machine | [`../data/model.md`](../data/model.md) |
