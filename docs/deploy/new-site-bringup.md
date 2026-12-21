# Bring up a new site from a bare host

> **Language:** English · [简体中文](new-site-bringup.zh.md)

> **Who this is for.** The operator of one overseas site who has never seen the code: a blank bare
> host (their own Linux, outbound internet, a domain and a public entry), no remote hand-holding. The
> goal is to stand the platform up and prove to themselves that it came up correctly. Every behaviour
> claim below carries a `file:line`; every command has been checked to exist (opened in a script/CLI,
> or run as shown). Placeholders in angle brackets (`<base>`, `<PORTAL_HOST_PORT>`, `<fde>`) are filled
> in by the operator; no real secret value appears anywhere in this document.
>
> **What this handbook is not.** It does not re-copy the living documents it points to. The release /
> digest-pin rules, monitoring switches, idle-DB reading rules, ledger-repair reading, routing
> internals and the full parameter inventory are listed in §10 as "not copied here" with their owner.

## 0. What a site is, and the resources you must already hold

A "site" is one self-contained platform on one host: a Postgres (`station-db`), the portal service
(`station-portal`), a hardened Docker API proxy (`station-docker-proxy`), an edge router
(`station-edge`), and — only when you turn it on — an LLM gateway (`station-litellm`). Everything else
is throwaway: user work containers are created and destroyed by the platform, rebuildable from the
database plus the host directories (the three invariants, `AGENTS.md` §2).

Check each prerequisite **now**, before you copy any code. Each is a runnable command with the shape of
a passing answer.

| Resource | Why | Verify it now (command → expected) |
|---|---|---|
| Docker Engine + Compose v2 | the whole stack runs on Compose | `docker version` and `docker compose version` → both print a version, no error |
| The entry ports you decided on, free on the host | the shipped edge static file binds `8090` (`web`), `8443` (`websecure`) and `9443` (`adminsecure`) (`deploy/traefik/traefik.yml:12`, `:16`, `:29`); a site that wants `80`/`443` supplies its own static file (§2.1) | `ss -tlnp` shows nothing bound to the ports you chose (the shape of the check is the one in `deploy/README.md` §"Ports and avoiding clashes on the host (env §0)") |
| A wildcard DNS zone `*.<base>` → this host | previews and the admin host resolve under it; the preview host grammar is `<fde>-p-<portLabel>.<base>` (`docs/env.md` §1) | resolve any throwaway name `probe.<base>` and it answers with the host's public address |
| A certificate that covers `*.<base>` | the admin host `admin.<base>` **always** needs TLS; the user surface `station.<base>` needs it once you enable the HTTPS entry (§2.1) (`docs/deploy/edge-routing.md` §5) | you can place a `tls.crt`/`tls.key` pair (placement and the reload handle are owned by `docs/deploy/edge-routing.md` §5, not re-taught here) |
| A public entry port in front of the host | users reach the site from outside | from a machine off the host, `openssl s_client -connect <host>:<secure-port> -servername station.<base>` completes a handshake once the edge is up **and** the TLS entry is enabled (§2.1) (proven form: `docs/deploy/edge-routing.md` §5 end) |
| Every **WRITABLE** host data directory lives under `/docker/fde-station/` | the database's data lives at `STATION_DB_DIR`, default `/docker/fde-station/db` (`station-db` in `deploy/docker-compose.yml`); the platform's other WRITABLE host dirs likewise default under `/docker/fde-station/`: dynamic `${TRAEFIK_DYNAMIC_DIR_HOST:-/docker/fde-station/edge/dynamic}`, firewall `${FIREWALL_RULES_DIR_HOST:-/docker/fde-station/edge/firewall}`, artifacts `${ERIX_ARTIFACTS_ROOT_HOST:-/docker/fde-station/portal/artifacts}`. The user-space root is under the same root too — `ERIX_USERSPACE_ROOT_HOST` defaults to `/docker/fde-station/users` (the same path on the host and inside the portal container, `docs/env.md` §6), so there is **no WRITABLE landing point outside `/docker/fde-station/` anymore** | `ls -d /docker/fde-station` exists and is writable by the account that runs `docker`, **and** every WRITABLE host bind source resolves under `/docker/fde-station/` — a path that lands inside the repo working tree (e.g. `./traefik/...`), or a leftover pre-#1197 `/srv` landing point, is exactly the hole a bare `ls -d /docker` lets through. Runnable guard: `node --test portal/test/deploy-docker-host-dirs.test.js` asserts the compose defaults for dynamic / firewall / artifacts / user-space root are exactly the `/docker/fde-station/...` literals at left and that none contains `/srv` |
| The WRITABLE host directories the stack needs are present (or created on first start), owned by the account that runs `docker` | a fresh site needs `/docker/fde-station/db`, `/docker/fde-station/edge/{dynamic,firewall}`, `/docker/fde-station/portal/artifacts`, `/docker/fde-station/users` and `/docker/fde-station/litellm` in place; create them with `mkdir -p` (mode 0755, env §6) or let the stack create them on first start. ⚠ On a host that ran the pre-#1216 layouts, `workspaceExists()` treats a stale D8-era leftover directory (one containing `work/`) in the target root as a real workstation. `deploy/migrate-userspace-to-docker.sh` scans the target root `/docker/fde-station/users` plus the two source layouts (`/srv/erix/{users,artifacts}` and `/docker/fde-<name>` that looks like a workstation — at least one of `home`/`projects`/`cache` —, `/docker/station-portal/artifacts`); it is two-phase (plan read-only, then write) and **every exit 3 happens before any write**: a **cross-source collision** (both sources map to the same target) is always refused (exit 3, `--allow-existing` does not let it through), while an already-existing target is refused (exit 3) unless `--allow-existing`, which only skips those entries. Directories that only exist in the target root are listed as a hint only — the script deletes nothing, and do not clean them up on the strength of that listing. Old leftovers sitting elsewhere under `/docker` (not one of the sources above) are not scanned by the script and have to be handled manually (usage in `deploy/README.md`) | `ls -d /docker/fde-station/edge/dynamic /docker/fde-station/edge/firewall /docker/fde-station/portal/artifacts /docker/fde-station/users` all resolve (or the stack creates them), and `deploy/migrate-userspace-to-docker.sh` dry-run reports no unexpected name collision |
| Outbound internet to the model upstream | model calls leave the host | from the host, an HTTPS request to your upstream provider's host returns a TLS handshake; the per-container egress policy is `docs/env.md` §6 |

## 1. Get the code and the dependencies

```
git clone <repository url> && cd <repository>
npm ci
```

`npm ci` installs from the lockfile (there is a `package-lock.json`); Node must be `>=22`
(`package.json` `engines`). The portal's frontend has its own install step when you build it
(`npm run check:frontend` drives `npm --prefix portal/frontend`).

**Worktree gotcha (this is how the repo is developed).** Each git worktree carries its **own**
`node_modules`; dependencies are not shared between worktrees, and a worktree with no `node_modules`
runs nothing. If you created this checkout with `git worktree add`, run `npm ci` inside **that**
directory before expecting any `npm run …` to work.

## 2. Fill in `deploy/.env`

Start from the template and make it unreadable to anyone but the owner (the template says so itself at
its header line, "含口令的 .env 文件权限必须为 600"):

```
cp deploy/.env.example deploy/.env
chmod 600 deploy/.env
```

There are three classes of value. Do not put a real secret value into any tracked file.

**Required, no default — Compose refuses `up` without them** (`${VAR:?}`, issue #643). These three
references have no fallback in `deploy/docker-compose.yml`, so the stack cannot start while they are
blank:

- `STATION_PORTAL_IMAGE` (image reference, `deploy/docker-compose.yml:135`)
- `STATION_DOCKER_PROXY_IMAGE` (`deploy/docker-compose.yml:70`)
- `FDE_IMAGE` (also drives the proxy's `IMAGE_ALLOWLIST` by exact match, `deploy/docker-compose.yml:98` and `:322`)

Each accepts two shapes: a local build tag (`…:local`), or a pinned digest (`…@sha256:<digest>`) — a
deployed site pins the digest (see `docs/ops/ci-release.md` §2, `deploy/.env.example` "镜像 pin").

**Placeholders that must be replaced — the shipped default is a `change-me` value, not a real one.**
These default to `change-me`-style strings in `deploy/.env.example` and must be swapped for
operator-generated secrets before the first `up`:

- the three database passwords (`POSTGRES_PASSWORD`, `PLATFORM_DB_PASSWORD`, `PORTAL_DB_PASSWORD`): all
  default to `change-me-dev-only`
- `SESSION_SIGNING_KEY`: defaults to `erix-station-dev-signing-key-change-me`
- if you will use the gateway: `LITELLM_MASTER_KEY` (must start `sk-`), `LITELLM_SALT_KEY`,
  `LITELLM_DB_PASSWORD` are blank in the template

Where the values come from: you generate them (any strong random per secret). Set
`COOKIE_PROFILE=prod` so the session cookie is the `__Host-` variant with `Secure` (the template's
`dev-http` is for local HTTP only). **Once models or credentials exist, `LITELLM_SALT_KEY` cannot
change again** (it encrypts stored credential values — `deploy/litellm/README.md` end).

### 2.1 The edge entry ports, and switching the user surface to HTTPS

Traefik runs on the **host network** and reads one static file. Its listener addresses are literals in
`deploy/traefik/traefik.yml` (`:8090`, `:8443`, `:9443`), and **`${VAR}` inside that file is not
interpolated**. This is measured, and the reason is written down twice: `deploy/traefik/traefik.yml:19-25`
and `deploy/docker-compose.yml:425-429` — with `--configFile`, both a command-line override and Traefik's
own `TRAEFIK_ENTRYPOINTS_*_ADDRESS` variables lose to the file.

A site that wants ports other than the shipped ones therefore changes **two coupled places** (the
"which two places a port change has to touch" rule, `docs/deploy/edge-routing.md` §4):

1. it supplies its own static file carrying the wanted `address:` values, and points
   `TRAEFIK_STATIC_HOST` at it (`deploy/docker-compose.yml`, the `station-edge` volume);
2. it sets the matching `TRAEFIK_WEB_PORT` / `TRAEFIK_WEBSECURE_PORT` / `TRAEFIK_ADMIN_PORT` in
   `deploy/.env` — those are what the portal reads to derive public URLs (`docs/env.md` §5 and §10).

Setting a port variable alone moves the **URLs**, not the **listener**; that mismatch is what makes a
correct-looking deployment unreachable.

**HTTPS on the user surface is opt-in.** `TRAEFIK_SECURE_ENTRYPOINT` is empty by default and no router is
attached to `websecure` (`deploy/docker-compose.yml:199`, `docs/deploy/edge-routing.md` §1, the variable's
own entry in `docs/env.md` §10). Set it to `websecure` and place a certificate for `*.<base>`
(`docs/deploy/edge-routing.md` §5) before probing `https://` on the user surface.

## 3. Bring up the core stack (order and "it is up" for each step)

`station-litellm` is an **opt-in profile** — `docker compose up` does not start it
(`profiles: [litellm]`, `deploy/docker-compose.yml:371`). The core stack is database → portal → edge;
the portal declares a hard dependency on the database becoming healthy
(`depends_on … service_healthy`, `deploy/docker-compose.yml` the `station-portal` service), so Compose
sequences them for you.

**Two bring-up shapes — pick one, the flag differs.** A new site normally consumes published images,
and a digest is **not** a tag; building onto one fails with
`refusing to create a tag with a digest reference`. So:

```
# shape A — pinned digests in deploy/.env (what a deployed site runs): pull, then up WITHOUT --build
docker pull ghcr.io/<org>/erix-station-portal@sha256:<digest>
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d

# shape B — local build tags (`:local` refs): build, then up
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build

docker compose --env-file deploy/.env -f deploy/docker-compose.yml ps
```

Shape A is the documented release→deploy sequence (`docs/ops/ci-release.md` §2 step 4, which runs
`up -d` with no `--build`); where the digests come from and the two accepted reference shapes are that
document's business, not this handbook's (§10).

The `ps` output is the first "is it up" signal: `station-db` and `station-portal` report `healthy`,
`station-edge` reports `running`. Then confirm each surface:

- **Database** — its readiness is `pg_isready` inside the container
  (`deploy/docker-compose.yml` the `station-db` healthcheck); a `healthy` row in `ps` is the pass.
- **Portal** — loopback only, container port fixed at 8080 (`deploy/docker-compose.yml` the `station-portal`
  `ports`, published to `127.0.0.1:<PORTAL_HOST_PORT>`):
  `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:<PORTAL_HOST_PORT>/healthz` → `200`
  (command form from `deploy/README.md`; what `200` means is §5).
- **Edge** — host-network, so check the host's listen sockets: `ss -tln` shows the ports named in the
  edge static file (shipped defaults `:8090`, `:8443`, `:9443`; use §2.1 if you replaced that file).
  There is no port mapping to inspect, because under `network_mode: host` Docker discards published
  ports — `docs/deploy/edge-routing.md` §4.

Start the gateway only when you want model routing; it is off by default:

```
docker compose --env-file deploy/.env --profile litellm -f deploy/docker-compose.yml up -d station-litellm
curl -fsS http://127.0.0.1:<LITELLM_HOST_PORT>/health/readiness
```

(readiness form from `deploy/litellm/README.md`; the gateway is the single LLM path, so if a site needs
no models you may leave this profile off entirely.)

## 4. Run the migrations

The portal applies migrations on start (`MIGRATE_ON_START=1`, `deploy/docker-compose.yml` the
`station-portal` env). You can also drive them yourself, which is what a fresh site should verify once
by hand:

```
docker compose --env-file deploy/.env -f deploy/docker-compose.yml exec station-portal \
  node portal/src/cli.js migrate
```

Run it **where the database is reachable**. `station-db` publishes no port to the host, and the CLI's
fallback `DATABASE_URL` is `postgres://station:station@127.0.0.1:5432/station`
(`deploy/docker-compose.yml` the `station-db` service has no `ports:`; `portal/src/config.js:236`), so a
bare `npm run db:migrate` executed on the host aims at a socket that is not there. Inside the portal
container the connection settings — and the role, see the next paragraph — are already the deployed ones.
If you do run it from a host that can reach the database, export `MIGRATE_DATABASE_URL` and
`PLATFORM_DB_USER` first.

That is the `migrate` subcommand — the same code `npm run db:migrate` runs, only from a place that can
reach the database. **The role prerequisite:** the
migration connection must be the platform database role, not a superuser. The portal container already
points `MIGRATE_DATABASE_URL` at that role (`deploy/docker-compose.yml:171`), and `00-init.sh` /
`bootstrap.sql` reassign every business table and sequence to it. What the runner does when you run
it by hand on a **superuser** connection is not a plain failure — since issue #280 it resolves the
migration role by a fixed priority and repairs the identity before touching any DDL:

- **Priority** (`portal/src/migrate.js:64-71`): an explicitly named role (the injected `platformRole`,
  or `PLATFORM_DB_USER`) > the migration connection's own user > the owner measured from the
  database. A candidate **equal to the current role counts as "not named"** and is skipped, so a
  bootstrap-superuser connection falls through to the measured owner
  (`portal/src/migrate.js:74-79`) and issues `SET ROLE` before the incremental loop.
- **compose path**: the connection already is the platform role ⇒ a no-op, not even one `SET ROLE`
  is sent (`portal/src/migrate.js:96`).
- **manual path on a superuser connection**: rescued by the measured-owner tier, and the run
  proceeds as the platform role. Do not read that as "superusers are fine": it works only because
  `bootstrap.sql` had already made the platform role the owner of every business object, which is
  what the paragraph above is about.
- **the named role cannot be assumed** (for example `PLATFORM_DB_USER` points at a role this
  connection is not a member of): the run fails fast with an error that names
  `MIGRATE_DATABASE_URL` and both roles (`portal/src/migrate.js:103`), instead of grinding on.

Why the runner refuses to keep going as whoever connected is a PostgreSQL constraint, not house
style: `ALTER SEQUENCE … OWNED BY` requires the sequence and its table to share an owner, while
`CREATE SEQUENCE` hands the new sequence to the connecting role. Collide the two and the run dies at
`0016-transcript-append-seq.sql` with `sequence must have same owner as table it is linked to`
(`deploy/migrations/README.md:177`). Any `… OWNED BY`-flavoured DDL behaves the same way — 0016 is
only where it first bites — and the fail-fast exists precisely so that nobody has to read that
PG-internal error (`portal/src/migrate.js:83`).

- The fix, whichever branch you are in: point `MIGRATE_DATABASE_URL` (or the `PLATFORM_DB_USER` the
  runner reads) at the platform role before you run again.

**The migration ledger** is the table `schema_migrations` (columns `version` and `checksum`). To read it:

```
docker compose --env-file deploy/.env -f deploy/docker-compose.yml exec station-db \
  psql -U station -d <POSTGRES_DB> -c 'SELECT version FROM schema_migrations ORDER BY version'
```

**Migrations are append-only; never change the bytes of a file that has already run.** The runner records
a `sha256` for each applied file and **refuses to start** when a recorded checksum no longer matches
(`portal/src/migrate.js:346-348` for incremental files, `portal/src/migrate.js:318-322` for the frozen
baseline `docs/data/schema.sql`). Editing an already-applied migration — even a comment — therefore
breaks every existing database on its next start (a comment-only edit did exactly that; see
`deploy/migrations/README.md` "What to do when the baseline checksum mismatches (the recovery path, issue #977)"). New schema evolution is always a
**new** file in `deploy/migrations/`.

## 5. Health check

```
docker compose --env-file deploy/.env -f deploy/docker-compose.yml exec station-portal \
  node portal/src/cli.js healthcheck
```

Run it **inside the portal container** (or export `PORT=<PORTAL_HOST_PORT>` where you run it): the command
probes `127.0.0.1:${PORT}` with `PORT` defaulting to `8080` (`portal/src/cli.js:410`,
`portal/src/config.js:234`), which is the container's own address, while the host sees the service on
`127.0.0.1:<PORTAL_HOST_PORT>` (default `18080`, `deploy/docker-compose.yml:158`). Run bare on the host it
knocks on `8080`, finds nothing, and exits non-zero while the deployed service is perfectly healthy.

That is the `healthcheck` subcommand (what `npm run healthcheck` runs, given a matching `PORT`). What it
actually does: the command fetches `http://127.0.0.1:<port>/healthz` and exits `0` only on HTTP `200`
(`portal/src/cli.js` `healthcheck`). A `200` from `/healthz` means the database is reachable **and** the
migrations are at head — that readiness is decided server-side, so a site that has not finished migrating
answers `503`, not `200` (`docs/design/deploy-contract.md` §2.3 / §8). This is also the container
healthcheck the Compose file wires (`deploy/docker-compose.yml` the `station-portal` healthcheck).

## 6. The first person, and the admin surface

The first operator is created by the bootstrap command (there is no signup path that can grant the first
admin — `docs/env.md` §4.1):

```
docker exec -i station-portal node portal/src/cli.js bootstrap-admin --login <login> --password <temp>
```

(form from `deploy/README.md`). It creates the first active admin, then prints two things you must
capture on the spot because they are shown only this once: the password line — `generated password:` if
you left `--password` out (the CLI mints a one-time value, `portal/src/cli.js:266-271`) or `password:`
if you supplied it (`portal/src/cli.js:289`) — and a TOTP provisioning URI (`portal/src/cli.js:295`).
Re-running the command stops with `已有 active admin` unless you add `--allow-extra`
(`portal/src/cli.js:260-262`). Subsequent people are added from the admin console; the second factor
today is TOTP, with email codes for login (the current authentication surface is `docs/env.md` §4.1).

The admin console is a separate host and port: `admin.<base>` on the edge's `adminsecure` entrypoint at
port `9443` — the shipped default, hard-coded in the edge static file (`docs/deploy/edge-routing.md` §1);
§2.1 is what to change if the site must run the admin entry somewhere else, and every `9443` below then
becomes your own port. Verify it answers through the edge, not by hitting the IP directly:

```
curl -s -o /dev/null -w '%{http_code}\n' -k --resolve admin.<base>:<admin-port>:127.0.0.1 https://admin.<base>:<admin-port>/
```

(the `--resolve` form and why a bare IP fails the certificate check are both `docs/deploy/edge-routing.md`
§5). The probe carries `-k` on purpose: until you place a certificate the answer comes from Traefik's
built-in **self-signed** certificate, and without `-k` curl fails the TLS verification and prints no HTTP
status at all. Once your `*.<base>` certificate is placed, drop `-k` and expect a verified handshake
(placement: `docs/deploy/edge-routing.md` §5).

**Scripts and automation use a different account shape than humans:** a dedicated automation account, not
the human's interactive login and not the bootstrap admin. Write the form, not a specific username.
**Today that account authenticates the way a browser does**: `POST /api/auth/login`, then the session
cookie. The token mint / list / revoke endpoints are switched off in the service
(`portal/src/http.js:102`, `TOKEN_ROUTES_ENABLED`), so there is no route that hands out an API token, and
no CLI subcommand mints one either — that is why the session login above is the documented shape.
**The bearer seam itself still works:** a request carrying a valid, non-revoked token in
`Authorization: Bearer`, **and no session cookie**, authenticates and gets `X-Auth-Method: api_token`
(`portal/src/http.js:6008-6019`, pinned by `portal/test/api-tokens.test.js:284`) — the two credentials are
mutually exclusive on one request: cookie **and** Bearer together are rejected with `400`
`ambiguous_credential` (`portal/src/http.js:5997-6000`, pinned by `portal/test/api-tokens.test.js:276`). So
an existing token is not a dead credential — it just cannot be created through the API today. Keep whatever credential the
automation holds out of the repository, at mode `600`.

## 7. Create the first user work container

Work containers are created by the platform (the portal calls the Docker API through
`station-docker-proxy`), not by hand. From the UI, opening a session for a user provisions their
container. The operator-side command shape, if you need it directly, is
`node portal/src/cli.js provision-fde --fde-name <fde>` (`portal/src/cli.js`).

Two things about these containers are the point of the platform and you must not "fix" them:

- **The container's ports are allocated by the platform and are not published to the host.** The database
  (`port_allocations`) is the source of truth; nothing binds them on the host (`AGENTS.md` §2, invariant
  1; `docs/env.md` §5). Access is only through the edge (`AGENTS.md` §2, invariant 2).
- **Each container gets its own model key against the gateway allowlist.** Changing what a key may use is
  an in-place allowlist update — do not re-mint the key (`AGENTS.md` §4.2). The gateway publishes a single
  LLM service; that is the only model path (`deploy/litellm/README.md`).

## 8. Go-live acceptance checklist (the deliverable — every line is runnable)

Run these from the host unless stated otherwise; the expected output is the pass shape.

| # | Check | Command | Expected shape |
|---|---|---|---|
| 1 | The edge listens where you decided | `ss -tln` | the ports of your edge static file are bound — shipped defaults `:8090` (`web`), `:8443` (`websecure`), `:9443` (`adminsecure`); see §2.1 if you replaced the file |
| 2 | Portal is ready | `docker compose --env-file deploy/.env -f deploy/docker-compose.yml exec station-portal node portal/src/cli.js healthcheck` | exits `0` (means DB reachable + migrations at head, §5) |
| 3 | User surface serves | `curl -s -o /dev/null -w '%{http_code}\n' -k --resolve station.<base>:<secure-port>:127.0.0.1 https://station.<base>:<secure-port>/` | `200` (the SPA). Requires `TRAEFIK_SECURE_ENTRYPOINT=websecure` (§2.1); without it probe the `web` port over `http://` instead |
| 4 | Login works | from the admin host `https://admin.<base>:<admin-port>/` (shipped default `9443`; §2.1 if you moved it), sign in as the bootstrap admin | the console loads and shows the signed-in user |
| 5 | A session runs a run | in the UI, open a session and send a message | a run appears and streams; the container exists (`docker ps` shows `fde-<fde>`) |
| 6 | The event stream is reachable | open the session's events (the SSE surface the portal serves) | events arrive; reconnecting with a cursor does not replay from zero |
| 7 | Invariant: no published port | `docker inspect -f '{{json .NetworkSettings.Ports}}' fde-<fde>` | `{}` / null — nothing published to the host |
| 8 | Invariant: no Docker socket | `docker inspect -f '{{range .Mounts}}{{.Source}} {{end}}' fde-<fde>` | no `/var/run/docker.sock` in the list (only the proxy mounts it) |
| 9 | Invariant: no platform secret | `docker inspect -f '{{json .Config.Env}}' fde-<fde>` | none of the platform DB passwords or `SESSION_SIGNING_KEY` appear |
| 10 | Invariant: bypassing the edge is unreachable | reach an allocated preview port directly (not through the edge) | it is denied / refused — reaching the platform without the edge is a bug, not a shortcut (`AGENTS.md` §2, invariant 2) |
| 11 | Model calls go only through the gateway | from inside the container, resolve the LLM host `llm.<base>` and note the upstream host is not on the container egress allowlist | outbound model traffic is only to the gateway (`docs/env.md` §6 egress; `deploy/litellm/README.md`) |

Checks 1–2 are host-side; 3–6 are the human path; 7–11 are the invariants you must be able to re-prove
after any change.

## 9. Rollback

- **Application side — pin by digest and roll back by changing the pin.** The rules live in
  `docs/ops/ci-release.md` §2; this handbook does not re-copy them.
- **Schema side — one fact.** Migrations are forward-only: there is no "down". So **rolling back the
  schema means restoring a backup**, not un-applying migrations. The runner refuses to start if an
  already-applied file's bytes changed (§4), which is the same fact seen from the other side.
- **Backup is the site's prerequisite, not this project's deliverable.** Before go-live the site must
  already run a whole-database backup and must have **completed one restore drill** (restored a backup
  into a spare database and confirmed it serves). Whether this project ships its own backup script is
  undecided and tracked as **issue #1084** — this handbook does not pre-decide it. The platform's own
  data locations to back up are the database data directory (`STATION_DB_DIR`) and the user-space root
  (`ERIX_USERSPACE_ROOT_HOST`).

## 10. Where to go when something is wrong (and what this handbook does not copy)

Pointers — each owner document states its own job:

- Ingress, hosts, the deny matrix, certificates: `docs/deploy/edge-routing.md`.
- Release and the digest-pin deploy/rollback rules: `docs/ops/ci-release.md`.
- Monitoring switches, retention, the add-a-disk procedure: `docs/ops/system-metrics.md`.
- Idle database load reading rules: `docs/ops/db-idle-load.md`.
- How to read a repaired ledger / brick inspection: `docs/ops/ledger-brick-inspection.md`.
- The full deployment parameter inventory: `docs/env.md` §11.
- Start/stop order and common troubleshooting: catalogued as the still-owed runbook entry **§D6** in
  `docs/README.md` (that entry also lists which of its duties other living documents already took).

**What this handbook deliberately does not copy** (so the truth stays in one place):

- the release pipeline and the digest-pin mechanics → `docs/ops/ci-release.md` §2
- monitoring switches and retention policy → `docs/ops/system-metrics.md`
- the idle-DB load measurement baseline → `docs/ops/db-idle-load.md`
- how to read a repaired ledger → `docs/ops/ledger-brick-inspection.md`
- routing internals (router priorities, the deny implementation, cert reload) → `docs/deploy/edge-routing.md`
- the complete list of every parameter and its value → `docs/env.md`
