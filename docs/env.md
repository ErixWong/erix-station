# Deployment parameter inventory (env.md)

> **Language:** English · [简体中文](env.zh.md)

> This document is the **deployment parameter inventory for FDE Station (Deployment Parameter Spec)**, not "an environment fact sheet for one machine".
>
> **Positioning**: we are not necessarily deploying into any environment we have already measured — the target environment may be entirely different. Therefore every parameter in this document states four elements: **parameter name / semantics / where the value comes from / example value**. At deployment time, ops / the decision maker runs the probing commands of §9 on the **target environment** and fills in the ⚠️ items according to the appendix; that yields all the deploy variables of §10.
>
> For every environment-dependent value in the specification [`design/fde-platform.md`](design/fde-platform.md) (domains, paths, ports, versions), the parameter definitions in this document are authoritative at deployment time; for a parameter this document does not have, extend this document first and only then reference it (see [`README.md`](README.md) §4 writing discipline 3).
>
> There are three kinds of value sources:
> - **Provided by the decision maker**: organisation / business facts (base domain, certificate method, ACME email, SSO). The egress policy is **not a platform parameter**, it is **an external dependency (the security team) + a deployment precondition** (decision maker 2026-09, issue #3), see §3.
> - **Probed on the target environment**: machine facts (Docker version, port availability, resources, paths), which must be measured on the target environment; §9 gives the probing commands.
> - **Fixed by the platform specification**: already decided by the spec and does not vary with the environment (domain rules, network partitioning, "ingress is the only entrypoint", ports that are not published, and so on).
>
> **Measured values of this machine / the reference instance are not in this repository** (see `~/projects/docs/station-dev-machine.md`, cold layer, not on the public internet); wherever a concrete machine value appears it is only an example. **The reference instance exists only to verify that a configuration runs through; it is not a design constraint and not a deployment target**; the corresponding values for the target environment must be re-probed or confirmed with the decision maker (§9).

---

## 0. Minimal set for the P1 local development environment (get development running first; read this section before any other)

> **Priority statement (decision maker 2026-09, comment on issue #3)**: "What does public 443 have to do with this project? We are writing code — can't you just pick some port and get the development environment up first?" — **during development you do not need 443 / public reachability / DNS wildcard resolution / a real certificate / VPN**. In this document, §1 (the DNS wildcard resolution row), §2 (the whole section), §3 (the platform reachability row), §5.1, §8 (values live in the cold layer), items 6/10/11 of §9 and items 2/3/5 of appendix A are all **deployment-time matters (not needed for P1 development)** and have been marked at each of those places; during development, reading only this section is enough to start work.

P1 local development (writing code, bringing the stack up for joint debugging) only needs:

| Item | What to do during development |
|---|---|
| Entry port | **127.0.0.1 + any high port**. Default suggestion: Traefik `websecure` → **`8443`**, `web` → **`8090`** (on reference instance A both were confirmed free with `ss -tlnp`, 2026-09). **Careful: avoid ports already occupied on this machine** (the actual port occupancy of this machine is in the cold layer `~/projects/docs/station-dev-machine.md`); before switching machine or port, always check with `ss -tlnp` first |
| portal published port | **`127.0.0.1:18080:8080`** (host port 8080 on this machine is already occupied (the occupant is in the cold layer) → during development the portal host port uses `18080`, `PORTAL_HOST_PORT=18080`; inside the container it still listens on 8080) |
| user-space root / dynamic configuration directory | during development **a temporary directory can be injected for isolation**: `ERIX_USERSPACE_ROOT_HOST` (host user-space root, default `/srv/erix/users`) and `TRAEFIK_DYNAMIC_DIR_HOST` (Traefik dynamic configuration host directory, default `./traefik/dynamic`) — for both, **0755 is recommended** (portal does add back `CHOWN/DAC_OVERRIDE/FOWNER/SETGID/SETUID` (deploy-contract §1), but during development a temporary directory must still avoid depending on privileged bits; station-docker-proxy traverses directories as gid 1000 (deploy-contract §5.1); `mktemp -d` defaults to 0700 and must be chmod'ed first) |
| backend subnet | **`172.32.0.0/24`** (that segment is already occupied by other containers on this machine, the value is in the cold layer `~/projects/docs/station-dev-machine.md`) → during development `backend` uses `172.32.0.0/24`, `BACKEND_SUBNET=172.32.0.0/24`; the specification value for deployment remains `172.30.0.0/24` from §5.2, overridden by `BACKEND_SUBNET`) |
| socket-proxy | **enabled during development as well**: `station-docker-proxy` mounts `/var/run/docker.sock` (RO) on its own, and portal reaches the Docker API through `DOCKER_HOST=tcp://station-docker-proxy:2375` (the socket is not mounted directly); the allowlist is in deploy-contract §5.1 (a self-written admission proxy: a 12-entry method+path allowlist + parameter-level validation for create; the tecnativa category-level env gate is **no longer used**) |
| First DB initialisation | done once by `deploy/db-init/00-init.sh` as the superuser on the **first start of `station-db` (empty data directory)**: `schema.sql` (baseline) → set the passwords of the two roles → backfill the baseline checksum → `bootstrap.sql` (grants + ownership correction) → tighten cross-database CONNECT; **the same during development**. Incremental migrations (`deploy/migrations/*.sql`) are **run by portal itself**: `MIGRATE_ON_START=1` (an explicit value in compose), applied by portal before it listens on its port (§10) |
| Domain | **development already uses a real wildcard-resolved domain (finalised 2026-10-08, issue #57)**: `*.fde.erix.vip` wildcard resolution → the host's Tailscale IP (the host's tailnet IP (value in the cold layer)) (more stable than a DHCP LAN IP), reachable from the browser / playwright / FDE; the entry carries the port `:8090` (dev Traefik is not on 80/443). Per-entry `/etc/hosts` and the `*.localhost` workaround are **demoted to a historical fallback** (only when this machine has no usable DNS), no longer the main path. ⚠️ In-container resolution is independent of the host: `station.<umbrella domain>` / `llm.<umbrella domain>` always go through the hosts mapping injected when the container is created (`--add-host` → that FDE's bridge gateway IP, see the note at the end of this section and §1), and do not depend on external DNS |
| TLS | a self-signed certificate, or joint debugging over plain http (dev runs on **http**: the cookie has no `Secure`, preview URLs are generated as http; when upgrading to https, update `PORTAL_PUBLIC_BASE_URL` in step, see §2 and the acceptance checklist) |
| Certificate method / DNS-01 / VPN-only / public reachability / 443 conflict handling | **always left to deployment time** (see the "deployment-time matters" markings in §2/§3/§5.1/§8.3) |

> **In-container domain name resolution (this also applies during development)**: inside an FDE container, `station-agentd` reaching `station.<umbrella domain>` and the worker reaching `llm.<umbrella domain>` both go over HTTPS to Traefik (the umbrella-domain naming is isomorphic to the platform specification, independent of dev/prod; the port follows the table in §0, production is 443). In-container resolution is **independent of the host's DNS / `/etc/hosts`**: when an FDE container is created, `--add-host station.<umbrella domain>:<that FDE's gateway IP>` + `--add-host llm.<umbrella domain>:<that FDE's gateway IP>` are injected (default pool `10.200.<n>.1`; large FDE `10.201.<n>.1`; H-B, topology.md §4-L3/L7). **ExtraHosts are fixed at container creation**: after switching `BASE_DOMAIN`, existing FDE containers must be recreated to move to the new domain. During development, with a self-signed / missing certificate, agentd uses `rejectUnauthorized:false` (in production switch to system trust, see topology.md §4).

**Go-live acceptance checklist (go through it in order before switching the umbrella domain and going live; every item must actually be run; the phase-2 measurement record of #57 is in issue #57)**

- [ ] Preconditions: `*.fde.erix.vip` wildcard resolution configured (the DNS row of §0 ✅); the three entries of `deploy/.env` set consistently (BASE_DOMAIN / PORTAL_HOST / PORTAL_PUBLIC_BASE_URL); rebuild portal + force-create edge + **rebuild the FDE containers** (ExtraHosts are fixed at creation, see the note above); clear dev's old `*.fde.localhost` allocation records
- [ ] Browser (with no hosts entry) logs in successfully at `http://station.fde.erix.vip:8090`; the workbench behaves normally
- [ ] Issue a preview ticket → URL = `http://<fde>-p-<port>.fde.erix.vip:8090?preview_ticket=…` (scheme / port follow the public entry); the Location of the exchange 302 keeps the port; Set-Cookie is host-only (no Domain attribute)
- [ ] The preview page renders the container's dev server content; revisiting with the cookie needs no ticket; direct access without credentials → 403 `preview_ticket_required` (fail-closed)
- [ ] https variant: ☑ measured on dev that 8443 is reachable, but the routes are for now attached only to the `web` entry (the state of P4; the umbrella domain on 8443 is 404 for now, not a regression) — when production gets ACME, attach websecure in the same batch; this item is verified together with production

---

## 1. Domain and DNS parameters

> The domain rules of this section use **umbrella domain** semantics (finalised 2026-10-08, issue #57): `BASE_DOMAIN` = the umbrella domain `fde.<registrable domain>`, with portal / LLM / previews all hanging directly under the umbrella domain and covered by **one and the same** wildcard `*.fde.erix.vip` — the old stance "DNS wildcard resolution is a deployment-time matter (not needed for P1 development)" is retired: **development already uses real domains** (configured on 2026-10-08, see the DNS row in the table below), and dev and production share the same code path (the URL's scheme / port are generated from the public entry).

| Parameter | Semantics | Where the value comes from | Example value |
|---|---|---|---|
| `BASE_DOMAIN` | **umbrella domain** = `fde.` + registrable domain; the common suffix of portal / LLM / preview (#57 finalised; the old semantics "registrable domain" is void) | decision-maker finalisation (2026-10-08) | `fde.erix.vip` |
| `PORTAL_HOST` | portal domain = `station.` + umbrella domain | fixed by the platform specification (spec §6.3) | `station.fde.erix.vip` |
| `FDE_WILDCARD_HOST` | preview wildcard domain = `*.<umbrella domain>` (the umbrella-domain name already contains `fde`, so no extra `.fde.` segment is appended — the hardcoded `.fde.` inside `buildHostname` was removed together with #57); it must share the registrable domain with portal, otherwise SameSite kills the iframe | fixed by the platform specification (spec §6.3) | `*.fde.erix.vip` (after the #246 port pool the actual shape is e.g. `alice-p-22000.fde.erix.vip`, grammar=`<fde>-p-<portLabel>.<umbrella domain>`) |
| DNS wildcard resolution | ✅ **configured (2026-10-08)**: a single A record `*.fde.erix.vip → host tailnet IP` (value in the cold layer) (the host's Tailscale IP) covers every portal / llm / preview name (`*.` does not cover the bare domain, and no platform service lands on the bare domain). The former stance "two internal-network A records + a deployment-time matter" is void; resolver negative caching (the router's dnsmasq negative TTL) is the only known dev-phase pitfall, and public DNS behaves normally | already landed | measured as globally effective (authoritative NS / Ali / Google agree) |
| `llm.<umbrella domain>` (the LLM data-plane domain) | resolution has two channels: inside the container it always resolves to Traefik through the injected hosts mapping (`--add-host llm.<umbrella domain>:<that FDE's gateway IP>`) and **does not depend on DNS** (the mechanism is unchanged); after the umbrella-domain consolidation this name (`llm.fde.erix.vip`) is **also covered by the `*.fde.erix.vip` wildcard resolution in passing** (reachable on occasional browser visits, sufficient under dev http), so no separate A record is needed | fixed by the platform specification (topology.md §4-L7, H-B) | `llm.fde.erix.vip` |
| Code hosting (git host) | **git-host neutral**: GitHub / Gitea / any other self-hosted deployment is fine, the platform assumes no particular git host; the platform does not clone on anyone's behalf. Git credentials can be configured by the FDE itself, or written through by admin into the user-space file via portal's credential endpoint (see `design/user-space.md` §4.1.1) | provided by the decision maker | self-hosted Gitea on the internal network (the hostname is in the cold layer — **only the situation of reference instance A**, not a design constraint) |

## 2. Certificate parameters

> 🕓 **This entire section is a deployment-time matter (not needed for P1 development)**: during development, TLS is self-signed or plain http is used, see §0 (decision maker 2026-09, comment on issue #3).

| Parameter | Semantics | Where the value comes from | Example value |
|---|---|---|---|
| Certificate method | the preview domain is a wildcard domain, and HTTP-01 cannot sign a wildcard certificate; DNS-01 is the only free option. **After the umbrella-domain consolidation the SAN simplifies to one single wildcard `*.fde.erix.vip`** — `station.*`/`llm.*`/all previews fall inside the same single-label coverage (the old union-of-three-SANs stance `station.<base>`+`*.fde.<base>`+`llm.<base>` is void, #57); every router uniformly sets `tls.domains=[{main:"*.fde.erix.vip"}]` and shares the one same certificate, sidestepping the per-host issuance rate limit | decision-maker finalised direction (2026-10-08) | **Let's Encrypt DNS-01** (SAN=`*.fde.erix.vip`). Precondition: the `erix.vip` zone is operable via API (DNSPod, NS confirmed); DNS-01 is purely outbound, **regardless of what the A record points at** (the tailnet IP value is in the cold layer and does not affect issuance / renewal). **Fallback**: when the zone is not API-operable, switch to an internal CA (a self-signed root distributed to devices); a self-signed certificate serves only as a local last resort |
| `ACME_EMAIL` | the e-mail address used to register the ACME account | provided by the decision maker ⚠️ | to be filled |
| `DNS_PROVIDER` / DNS-01 API token | the DNS-01 provider name and API credential; the credential is injected via an environment variable (see §6) and is not written into the configuration file | provided by the decision maker ⚠️, injected from a credential file | to be filled |

The corresponding Traefik-side configuration: `certificatesResolvers.le.acme.dnsChallenge`, with credentials injected via environment variables and not written into the configuration file.

> **⚠️ Revision of 2026-11-05 (decision record of issue #450): the ACME / DNS-01 line is** today **not
> **implemented**, and this repository has no `certificatesResolvers` section either. The only thing that has
> landed is "**certificates are placed by ops by hand and replaced manually at expiry**": the certificate
> files live at `<TRAEFIK_DYNAMIC_DIR_HOST>/certs/tls.crt` + `tls.key` (644 / 600), and portal's
> `tlsassets` materialises them into `dynamic/tls.yml` (generated only when both files are present; if
> either is missing the file is deleted). `adminsecure`, the admin console entry, uses it; upload / validation / rollback are in the scope of #456. For details see [`deploy/edge-routing.md`](deploy/edge-routing.md) §5. The three rows above are kept as **an established direction that is not implemented**, not the present state.

## 3. Network reachability and egress parameters

> 🕓 “Platform reachability” (VPN-only / publicly reachable) is a **deployment-time matter (not needed for P1 development)**; during development 127.0.0.1 is enough, see §0 (decision maker 2026-09, comment on issue #3). The egress control row stays a deployment precondition, which does not conflict with this section’s marking.

| Parameter | Semantics | Where the value comes from | Example value |
|---|---|---|---|
| Platform reachability | whether the platform is VPN-only / reachable only from the internal network: the host exposes no public entry, and the portal and preview domains resolve only in internal DNS | provided by the decision maker ⚠️ | leaning: **VPN-only**. Basis: principles §3 lists among the reasons the “IP allowlist as the main mechanism” option was rejected — “when the platform as a whole is VPN-only, IP restriction is a network-layer measure rather than a per-person allowlist”; that is the correct usage |
| Corporate egress forward proxy | whether the target environment’s egress has a mandatory forward proxy | probed on the target environment ⚠️ (probing commands in §9) | unknown; the design assumes “no transparent proxy, the host can reach the public internet directly”. If a mandatory forward proxy does exist, it affects: ① how the security team’s container egress policy is implemented (issue #3); ② connectivity of the LLM gateway upstream. It must be measured and confirmed before deployment |
| Egress control (egress policy) | **deployment precondition: the security team must already have implemented the container egress policy** (decision maker 2026-09, issue #3: egress control belongs to the security team’s network layer; the platform bears no implementation responsibility) | external dependency (the security team) ⚠️ | the facts to request from / confirm with the security team: ① which segment the containers use; ② how the policy identifies a container (IP / network name / label); ③ the allowlist contents and the maintenance process (npm registry / pypi / GitHub / internal Gitea / image registry; **LLM domains are not on the allowlist** — that is how specification §11 mode C “the only egress” is implemented); ④ whether LLM domains are left unresolved; ⑤ the SLA for changes / enablement. What the platform side provides: container network names / the naming convention (`fde-<name>`) + the subnet ranges `10.200.0.0/16` and `10.201.0.0/16` (both reserved for FDE networks only; `control` was dropped, H-B finalised in issue #5) + audit events + the architectural fact that “the upstream LLM is reached only through the gateway” |

## 4. Authentication / SSO parameters

| Parameter | Semantics | Where the value comes from | Example value |
|---|---|---|---|
| OIDC provider facts | issuer / how the client is registered (**no group claim needed**: `role` is assigned locally) | provided by the decision maker ⚠️ | no usable company SSO facts found (none measured) |
| P1 authentication scheme | portal local tables + `crypto.scrypt` password hashing (the P1 skeleton; argon2id migrates smoothly via a self-describing hash once the decision maker confirms, portal §2.9.4) + mandatory TOTP (the same mechanism as the local admin channel of specification §7.1); the first admin can only be created locally (bootstrap) | fixed by the platform specification (leaning, based on principles §4 Q3 leaning (a): local accounts for break-glass + bootstrap only) | start with local accounts: until IdP facts exist, P1 is not blocked on SSO |
| OIDC integration | integrated once the issuer / client registration method is obtained (suggested P2): JIT provisioning (create the record by e-mail); **roles are assigned locally by the platform**, not synchronised from claims (ruling `2026-11-30`) | fixed by the platform specification (specification §7.1 / D2 have set the direction); the point of integration depends on the decision maker providing the facts | deferred to P2 |

### 4.1 E-mail channel (issue #449: the login second factor “e-mail verification code”)

> **The SMTP parameters are not here**: host / port / secure / username / password / sender / the three timeout tiers all live in the single-row `mail_settings` table in the DB
> (maintained from the admin console, see `docs/data/model.md` §1.31 and `docs/api/portal.md` §2.3a).
> This machine / the deployment environment **needs only this one switch below**.

| Parameter | Semantics | Where the value comes from | Example value |
|---|---|---|---|
| `MAIL_TRANSPORT` | **the emergency stop switch**: `disabled` ⇒ no matter how `mail_settings` is configured, **no mail is sent** (the DB is not read and the cache is not consulted), accounts with no registered TOTP fall back to password-only login, and portal logs one `level:'warn'` line at startup (`[auth] email verification code disabled …`); unset or any other value ⇒ the DB configuration decides (no `mail_settings` row = not configured = likewise not in effect). **Once the admin console (§4.12) has SMTP configured, this switch remains the only emergency-stop means**: the admin console can only “configure” and “turn off” (`transport='disabled'`), whereas “no mail is sent no matter how the DB is configured” is something only it can do — changing the DB means connecting to it and waiting for the cache, and the next administrator would change it back; the emergency stop must not depend on those. | ops / the decision maker as needed (for the emergency stop); unset by default | `disabled` (set only when sending must be forced off) |

- **When nothing is configured (no `mail_settings` row, or `transport='disabled'`) the second factor is not in effect**: accounts with no registered TOTP use password only, with the audit record `method='password_direct_no_second_factor'` — “this layer applied no second factor” is findable in both the logs and the audit.
- **A read failure does not lock the station**: when `mail_settings` cannot be read (the migration was not run / DB flakiness) ⇒ the e-mail channel is treated as not enabled + one warn line, and login proceeds as usual (fail-open, decision D3b).
- The SMTP password is a **plaintext column** (an internal-network e-mail relay, the same stance as `git_hosts.admin_key`); the API / audit / logs **never return the password in plaintext**.

## 5. Port parameters and the ingress entrypoints

| Parameter | Semantics | Where the value comes from | Example value |
|---|---|---|---|
| `TRAEFIK_WEB_PORT` | the listening port of the Traefik `web` entrypoint (Traefik runs on **host network**, exclusively; one of the only outward entrypoints. H-B finalised, issue #5) | fixed by the platform specification (spec §5: only ingress occupies 80/443) + probed on the target environment (availability, see §9) | `80` |
| `TRAEFIK_WEBSECURE_PORT` | the listening port of the Traefik `websecure` entrypoint (same as above, host network) | same as above | `443` (while a port conflict in the target environment is unresolved, `8443` is used as a stopgap, see §5.1 and §8.3) |
| `TRAEFIK_ADMIN_PORT` | the port of the **admin console entry** `adminsecure` (#450 D0 fixed it at `9443`; avoids 80/443/8090/8443 and the port pool 22000–29999). ⚠️ **Two places are coupled**: the port Traefik actually listens on is written as a **literal** in `adminsecure.address` inside `deploy/traefik/traefik.yml` (the static file does not interpolate `${VAR}`, measured in `deploy/edge-routing.md` §4), and `station-edge` is `network_mode: host` (host port = container port, there is no `ports:` entry that can follow the env) ⇒ **changing the port means changing both places at once, and restarting the edge** (the static configuration is read only at startup). The consistency of the two is pinned by a machine check in `portal/test/deploy-env-defaults.test.js`. The admin console **does not offer** a write entry point for the port (getting the static configuration wrong = the whole edge fails to come up) | deployment surface `deploy/.env` (the decision maker set 9443 on 2026-11-05) | `9443` |
| portal 8080 | the portal service port, **published only as `127.0.0.1:8080` (loopback)**: portal sits on the `backend` network, and the loopback publish serves Traefik (host network) for reverse proxying and forwardAuth; it is not exposed to the LAN (H-B finalised D-3, issue #5, spec §5) | fixed by the platform specification + probed on the target environment (availability of loopback 8080, item 7 of §9) | `127.0.0.1:8080` (⚠️ on reference instance A host port 8080 is already occupied — the occupant is in the cold layer `~/projects/docs/station-dev-machine.md`; on that machine the deployment must either migrate the occupant or change the publish port) |
| LiteLLM data plane / admin plane | `station-litellm` starts only under the `litellm` profile; the host publishes only to `127.0.0.1`, and the default port is controlled by `LITELLM_HOST_PORT`. Traefik reaches it through `LLM_GATEWAY_HOST`; inside the portal container the AI-title feature uses `LLM_GATEWAY_ADMIN_URL` (the backend address) | fixed by the platform specification + probed on the target environment | `127.0.0.1:4100` (default) |
| station-db 5432 | the database port, **only inside the `backend` network** (H-B: `control` was dropped), not published to the host; station-db is a standalone postgres container, mutually invisible with any pre-existing instance on the host | fixed by the platform specification | — (same as above) |

### 5.1 General pre-deployment check: availability of the ingress ports

> 🕓 **a deployment-time matter (not needed for P1 development)**: development does not require exclusive use of 80/443; Traefik simply publishes to the high ports of §0 (`websecure`→8443, `web`→8090) and joint debugging works; this section is a check item before deploying to the target environment (decision maker 2026-09, comment on issue #3).
>
> **The ports ingress needs exclusively (by default 80/443) must be verified as available on the target environment before deployment** (probing commands in §9). If one is occupied, handle it in this order of priority:
>
> 1. **Migrate the occupant** (recommended): move the occupant’s routing onto Traefik (Traefik is the only ingress, the original service retreats to being a backend), or have the occupant listen on another port, with Traefik holding 443 exclusively per the specification. **This keeps the “ingress is the only entrypoint” invariant intact.**
> 2. **A temporary fallback port**: `websecure` uses 8443 for now, URLs carry the port number (`https://station.<base>:8443`), as a joint-debugging stopgap only; before it is put into formal use it must return to option 1 — a wildcard-domain preview URL that carries a port pollutes the bookmark / iframe / cookie domain model.
> 3. **A proxy chain only when nothing else will do**: reuse an existing 443 reverse proxy and forward the station/fde domains to Traefik — it violates “ingress is the only entrypoint” (principle four), adds a layer of proxy not controlled by portal, and is **not recommended**.
>
> The actual port occupancy on reference instance A and the concrete handling options are in the cold layer `~/projects/docs/station-dev-machine.md` (not in this repository) — that is the state of the reference instance, not a constraint on the deployment target.

### 5.2 H-B deployment preconditions: address pools and topology hardening (decision maker finalised 2026-09, issue #5)

> Based on [`design/topology.md`](design/topology.md) (the single source of truth for the H-B network and access topology) §3/§6. 🕓 Within it, the container → host layered tightening (INPUT + DOCKER-USER) and the exclusive use of 80/443 are **deployment-time matters**; during P1 local development it is enough to follow §0 (127.0.0.1 + any port, a single FDE also runs), but `default-address-pools` is recommended to be configured on the dev machine too (so that a depleted default pool does not affect FDE network creation).

| Parameter | Semantics | Where the value comes from | Example value |
|---|---|---|---|
| Docker `default-address-pools` | the docker daemon’s default address pool: one `/29` per FDE is carved from here (`10.200.0.0/16` size 29 → 8192 FDE networks). **Why it is needed**: the docker default pool gives away a segment for every bridge it creates, and at even a modest FDE scale it is exhausted (on reference instance A most of the default pool had already been consumed by pre-existing containers) | fixed by the platform specification (topology.md §3) | daemon.json: `"default-address-pools": [{"base": "10.200.0.0/16", "size": 29}]` |
| Large-FDE reserved segment | FDEs that need several of their own services use a `/28` (13 container slots), allocated from a separate segment and never mixed with the default pool; portal’s IPAM creates them with an explicit `--subnet` | fixed by the platform specification (topology.md §3) | `10.201.0.0/16` |
| `backend` subnet | the **explicit standalone subnet** for portal + station-db + the LLM gateway (compose declares `subnet`, no longer left to docker auto-allocation), fully isolated from the FDE pool | fixed by the platform specification (topology.md §2/§3) | `172.30.0.0/24` (already avoids the machine’s existing `172.19/20/23/26/27/29/31`; for the target environment, decide it after probing per item 16 of §9) |
| Container → host tightening (layered firewall) | tightening split into two layers: **INPUT** (host-local services) and **DOCKER-USER** (forwarded / published traffic); the rules are generated from the **exact CIDRs** of `fde_networks` (one `/29` or `/28` per `subnet`, see topology.md §5.1); `10.200.0.0/16` and `10.201.0.0/16` are only value pools (**pool range ≠ allow range**); for details see §5.3 and topology.md §6 item 7 | fixed by the platform specification (the hardening checklist, issue #5) | see §5.3 |
| Traefik `--api=false` | turns off the dashboard / API management plane: an FDE can reach Traefik, so leaving it on makes it a springboard (topology.md §6 item 1) | fixed by the platform specification | static configuration `api: false` |

### 5.3 The layered firewall model (container → host tightening: INPUT + DOCKER-USER)

> Based on topology.md §6 (the single source of truth). **Review correction**: the original “write only the single `DOCKER-USER` chain” does not hold — `DOCKER-USER` sits in the FORWARD chain, whereas **a container reaching a host-local service goes through INPUT**; published ports are already DNATed at PREROUTING (by the time the traffic reaches FORWARD the destination address has been rewritten, so `-d <host IP>` matches nothing). It is therefore changed to two layers, with the rules generated from the **exact CIDRs** of `fde_networks` (one per `subnet`, `/28` included, see topology.md §5.1), **with no single pool hardcoded**; `10.200.0.0/16` and `10.201.0.0/16` are only value pools (**pool range ≠ allow range**).

**① The INPUT chain (host-local services)**:

```
# first allow already-established connections (replies to connections the host initiated itself / long-lived connections)
-A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
# allow FDE subnet → host :443 (Traefik, host network); generated per exact CIDR of every fde_networks block
-A INPUT -s <FDE CIDR> -p tcp --dport 443 -j ACCEPT
# reject FDE subnet → every other host-local port
-A INPUT -s <FDE CIDR> -j DROP
```

(Equivalently, `-i br-fde-*` interface matching may be used; `-s <CIDR>` is more precise and covers `/28` and both pools by its nature.)

**② The DOCKER-USER chain (forwarded and published traffic)**:

```
# first allow already-established connections (replies to containers’ outbound NAT traffic, etc.)
-A DOCKER-USER -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
# reject FDE subnet → other bridges / host published ports (published traffic is already DNATed at PREROUTING,
# so by the time it reaches FORWARD the destination address has been rewritten; hence match with conntrack DNAT, not -d <host IP>)
-A DOCKER-USER -s <FDE CIDR> -m conntrack --ctstate DNAT -j DROP
```

- **Must not block container outbound NAT and DNS**: the containers’ default outbound path (MASQUERADE) and direct cross-bridge forwarding are already handled by Docker’s own rules / DOCKER-ISOLATION; the rules above only **additionally tighten** the publish/DNAT path of FDE subnets, and the default policy stays RETURN (falling back to Docker’s rules). Container DNS is `127.0.0.11` inside the netns (Docker’s embedded DNS) and **does not pass through the host INPUT**, so it is unaffected by nature; if a container explicitly switches to an external resolver (e.g. the gateway `.1` or public DNS), the corresponding UDP/TCP 53 must be allowed in INPUT (otherwise keep the `127.0.0.11` default).
- **Rule persistence**: the INPUT chain is **not managed by Docker** (Docker manages only FORWARD/DOCKER-USER and the NAT chains); the DOCKER-USER chain is **rebuilt and its custom rules cleared** whenever the Docker daemon restarts. Both must be **re-applied after a host reboot / docker daemon reload** — with a systemd unit (`After=docker.service`) or a portal reconciler startup hook, generating the full rule set from `fde_networks` and applying it via `iptables-restore` / rule by rule.

**Acceptance matrix (measured on the target environment, tick item by item)**:

| Case | Expected |
|---|---|
| FDE → host `:443` (Traefik) | ✅ passes |
| FDE → the host’s portal / LLM gateway loopback published ports | ❌ rejected |
| FDE → host published `gitea:3000` / `mssql:1433` / `portainer:9000` | ❌ rejected |
| FDE → Internet HTTPS | per the security team’s egress policy (issue #3) |
| FDE → DNS | ✅ (netns `127.0.0.11`; an external resolver needs 53 allowed per the text above) |
| FDE A → FDE B | ❌ (Docker does not forward across bridges, DOCKER-ISOLATION) |

## 6. Path, naming and credential-injection parameters

| Parameter | Semantics | Source of the value | Example value |
|---|---|---|---|
| Container naming | Project prefix + component name | Fixed by the platform spec (spec §14 is settled) | This platform: `station-edge` / `station-portal` / `station-db`; FDE containers: `fde-<name>` (e.g. `fde-alice`) |
| `DATA_ROOT` | Root directory of the platform data bind mounts, laid out as `<DATA_ROOT>/<name>/` | Agreed by the decision maker / ops | `/docker` (the whole-machine uniform convention on reference instance A); e.g. `/docker/station-db/` (pg data), `/docker/station-edge/` (traefik dynamic config / certificate store acme.json) |
| `USER_SPACE_ROOT` | Root of the FDE user space, laid out as `<USER_SPACE_ROOT>/<fde>/` (host path); mapped to `/home/<user>` inside the FDE container (see [`design/user-space.md`](design/user-space.md) §2) | The path structure is fixed by the platform spec; the concrete value is supplied by the decision maker / ops | `/srv/erix/users` (reference instance A); e.g. `/srv/erix/users/alice/{home,projects,cache}` (the v0.1.x layout also had a fourth entry `worktrees`, removed by the D8 revision + #81 P2.5 ⇒ [`design/fde-platform.md`](design/fde-platform.md) appendix A.1; older workstations may still have leftover directories) |
| `FDE_CONTAINER_USER` / `FDE_HOME` | FDE user name and HOME inside the container (user-space.md §2.4; ⚠️ fixed user name `erix` vs per-FDE name, leaning towards a fixed `erix`) | Fixed by the platform spec | `erix` / `/home/erix` |
| `ERIX_USERSPACE_ROOT` | User-space root that portal reads and writes at runtime (**path inside the container**; = the portal-runtime name of `USER_SPACE_ROOT`; compose mounts `ERIX_USERSPACE_ROOT_HOST` onto this path) | Fixed by the platform spec | `/srv/erix/users` |
| `FDE_USER_UID` / `FDE_USER_GID` | UID/GID that owns the FDE workspace (owner of the workspace directory) | Fixed by the platform spec (user-space.md §6) | `1000` / `1000` |
| `AGENTD_UID` / `WORKER_UID` | UID of agentd (the only holder of the per-container token) / of worker (per run); the GID is `1000` as well | Fixed by the platform spec (runner-integration §11.3 prefers distinct UIDs) | `1001` / `1002` |
| `PORTAL_RUNTIME_UID` | Runtime identity of the portal container = the identity materializer writes materialised files as (must chown workspace directories and write the Docker API) | Fixed by the platform spec (user-space.md §6.1) | `0` (root) |
| `USER_SPACE_DIR_MODE` / `USER_SPACE_UMASK` | ⚠ **spec names, not real env vars**: no environment variable of these names exists anywhere in the repo (in code they are the directory-mode constant in `materializer.js:28` and the umask setting in `runner/entrypoint.sh`); what this row gives is **the canonical value**, not a switch default | Fixed by the platform spec (user-space.md §6.2) | Directory mode `0770` (the code passes `0o2770`; when `CAP_FSETID` is missing the kernel silently clears the setgid bit while portal-side reconcile sets it ⇒ it lands as `0770`; `projects/<p>`, created only once, is still `2770` in practice — canonical reading in user-space §6.2 / issue #273) / umask `0002` (platform files `0644`, `manifest.json` `0444`) |
| `backend` / `fde-<name>` | **`backend` = explicit `172.30.0.0/24`** (declared in compose, fully isolated from the FDE pools); `fde-<name>` gets one `/29` per FDE; Traefik uses host networking (H-B finalised, issue #5; ~~`edge` / `control`~~ cancelled — the shared `control` was the root cause of lateral privilege escalation). **`10.200.0.0/16` and `10.201.0.0/16` are reserved exclusively for FDE networks**; other compose/auto networks must not use them | Fixed by the platform spec (spec §3/§5, topology.md §2) | `backend` connects portal + station-db + the LLM gateway; `fde-<name>` connects only that FDE's containers (`10.200.<n>.0/29`, large FDEs use `/28`, see §5.2) |
| Credential storage | Platform credentials (DB password, runner token, OIDC client secret, DNS-01 API token) are always injected via environment variables or credential files (project AGENTS.md §6); they must not enter the repository or the compose body | Agreed by the decision maker / ops | The credential directory of reference instance A is in the cold layer `~/projects/docs/station-dev-machine.md` (600, holds the gitea, portainer, mssql and other credentials); or a 600 file under `<DATA_ROOT>/<name>/` |

Key points of credential injection (fixed by the platform spec, does not vary with the environment):

- The user-space UID/GID/permissions (`FDE_USER_UID=1000`, `AGENTD_UID=1001`, `WORKER_UID=1002`, directories `0770`, umask `0002`, platform files `0644`) are **fixed by the platform spec** and are **identical** in development and on the target environment (they do not vary by machine); during development only `USER_SPACE_ROOT` may point at a temporary directory inside the repo for isolation (the structure stays unchanged). The full contract is in [`design/user-space.md`](design/user-space.md) §6.

- LLM virtual keys **never enter containers** (zero LLM credentials inside containers; only a placeholder key + endpoint: portal (via reconciler) writes the host Traefik dynamic config file, mode **600**, writable only by portal, read-only for Traefik (H-B finalised D-4, issue #5; spec §11, topology.md §6 item 8). The original design "the LLM key is injected into the container as a read-only file via `ERIX_API_KEY_FILE`" is **void**
- `docker.sock` is **mounted only into `station-docker-proxy`** (never mounted directly into portal); portal reaches it via `DOCKER_HOST=tcp://station-docker-proxy:2375`, and the path allow-list is in deploy-contract §5.1 (in-house admission proxy: 12 contract paths plus create-parameter-level validation; `VOLUMES` is not granted, bind mounts do not need the volume API)
- The superuser password (`POSTGRES_PASSWORD`) and the two role passwords (`PLATFORM_DB_PASSWORD`/`PORTAL_DB_PASSWORD`) are generated at deploy time and then stored in `deploy/.env` (600)

## 7. Runtime and resource requirements

| Parameter | Semantics | Source of the value | Example value |
|---|---|---|---|
| Docker Server version | Runtime version that the orchestration and the Docker API depend on | Probed on the target environment (commands in §9) | Reference instance A: **29.1.3** |
| Orchestration form | Bare Linux host + Docker (no K8s); the orchestration layer keeps a `RunnerBackend` abstraction | Fixed by the platform spec (spec Q6 is settled) | — |
| CPU / memory / disk | Container cost is not a constraint (spec §1); the FDE container template includes chromium (≈1 GB per container, spec §12.4), so disk must be estimated against the target scale | Probed on the target environment (commands in §9) | Measured values on reference instance A |
| Whether Portainer exists | Whether the target environment already has Portainer (an ops observation surface) | Probed on the target environment (commands in §9) | Reference instance A: already present |

The relationship between Portainer and this platform (fixed by the platform spec, does not vary with the environment): Portainer is an **ops observation surface** (looking at containers and logs), not a control plane — the lifecycle of FDE containers is always managed by portal through the Docker API (spec §14); manually adding or removing FDE containers in Portainer is not allowed (it bypasses the DB as the source of truth and the port-allocation transaction).

Note for the ops session: if the ops/agent session on the target environment is not in the `docker` group, docker commands run in bash need a session-group-switch workaround (e.g. log in again / newgrp; the concrete workaround command on this machine is in the cold layer `~/projects/docs/station-dev-machine.md`, and it was observed in practice on reference instance A; when writing the runbook / ops scripts, refer to it according to the actual situation of the target environment, the D6 task should reference it).

## 8. Reference instance A (development machine)

> Measured values for this machine / the reference instance are not in this repository ⇒ see `~/projects/docs/station-dev-machine.md` (source pi-tools, self-hosted, not on the public internet).
> Values for the target environment must always be verified on the spot according to §9.

## 9. Target-environment verification checklist (mandatory before deployment)

> Ops / the decision maker run the probe commands item by item **on the target environment** and fill in the "measured value" column; once filled in you obtain the values of every "probed on the target environment" variable in §10. If any item fails to meet the expected value, resolve it first and only then continue the deployment.
>
> 🕓 **This table need not be run during the P1 local development phase** (the minimal development-environment set is in §0); items 6, 10 and 11 are purely **deployment-phase matters** (decision maker 2026-09, issue #3 comment), while the remaining items (Docker version, resources, path writability, etc.) can usually be checked off-hand on a development machine and are likewise not P1 blockers.

| # | Verification item | Probe command | Expected value / what to record | Related parameter | Measured value |
|---|---|---|---|---|---|
| 1 | Docker Server version | `docker version --format '{{.Server.Version}}'` | Record the version number | §7 Docker version | |
| 2 | Whether the ops session is in the docker group | `docker ps`; if the permission is insufficient, retry with the session-group-switch workaround | Can connect directly, or record that a group-switch workaround is needed (the concrete command is in the cold layer) | §7 ops-session note | |
| 3 | CPU core count | `nproc` | Record the core count | §7 resources | |
| 4 | Memory | `free -h` | Record the total / available amount | §7 resources | |
| 5 | Disk | `df -h /`; and `df -h <DATA_ROOT> <USER_SPACE_ROOT>` | Whether it is ample, estimated against the target scale | §7 resources / §6 paths | |
| 6 | Availability of the ingress ports (🕓 deployment-phase matter, no need to run during P1 development) | `ss -tlnp \| grep -E ':(80\|443)\b'` | Nothing listens on 80/443, or the occupant has already been assessed per §5.1 | §5 `TRAEFIK_WEB_PORT` / `TRAEFIK_WEBSECURE_PORT` | |
| 7 | Other port occupancy | `ss -tlnp \| grep -E ':(8080\|4100\|5432)\b'` | portal publish `127.0.0.1:8080`, LiteLLM `127.0.0.1:${LITELLM_HOST_PORT:-4100}` (loopback, the corresponding port must be free); station-db is not published, so in principle there is no conflict | §5 | |
| 8 | Whether Portainer exists | `docker ps --format '{{.Names}} {{.Ports}}' \| grep -i portainer` | Record the container name / listening address | §7 Portainer | |
| 9 | Naming conflicts with existing containers | `docker ps -a --format '{{.Names}}' \| grep -E '^(station-\|fde-)'` | No output, or the conflicting containers have already been assessed | §6 container naming | |
| 10 | DNS wildcard resolution (✅ already configured, 2026-10-08 #57: `*.fde.erix.vip → host tailnet IP` (value in the cold layer)) | `dig test-9527.fde.erix.vip` (any subname); when it misbehaves, compare with `dig … @223.5.5.5` to tell local / router negative caching apart | Resolves to the host tailnet IP (value in the cold layer); if only this machine fails to resolve while public DNS is fine, it is the recursive resolver's negative cache — wait for the TTL or restart the router's dnsmasq | §1 DNS wildcard | |
| 11 | The public DNS zone can be operated through its API (🕓 deployment-phase matter, no need to run during P1 development) | The decision maker confirms the DNS provider and its API capabilities | Supported ⇒ DNS-01; not supported ⇒ internal CA | §2 certificate method | |
| 12 | Outbound forward proxy | `env \| grep -i proxy`; `curl -sI --max-time 5 https://registry.npmjs.org/` | With no mandatory proxy you can connect directly; if there is a proxy, record its address, because it affects how §3 egress is implemented | §3 forward proxy | |
| 13 | Path writability | `ls -ld <DATA_ROOT> <USER_SPACE_ROOT>`; if a path does not exist, verify with `mkdir -p` | Can be created and belongs to a docker-writable user | §6 paths | |
| 14 | The security team's egress policy is already implemented | Confirm with the security team (not a command probe) | Record: the network ranges the policy covers / how identities are expressed (IP, network name, label) / the allow-list contents / the owner | §3 egress control | |
| 15 | The Docker default address pool is configured | `docker info --format '{{json .DefaultAddressPools}}'` | Contains `10.200.0.0/16` size 29 (§5.2); if it is not configured, change daemon.json and reload (it is recommended to configure it on the P1 development machine as well) | §5.2 address pool | |
| 16 | Availability of a dedicated `backend` subnet | `docker network ls` plus a cross-check of the existing bridge subnets (`docker network inspect` or `ip -4 addr show type bridge`) | `172.30.0.0/24` must not overlap the existing bridges (e.g. `172.19/20/23/26/27/29/31`) or the FDE pools (`10.200/16`, `10.201/16`) | §5.2 `backend` subnet | |

## 10. deploy variable overview (acceptance anchor)

`deploy/` configuration only has to replace the following variables before it can be `up -d`. The source of each variable's value has exactly one definition in §1~§9 of this document; the measured values of the "probed on the target environment" variables are produced by the §9 checklist.

| Variable | Source of the value | Example value |
|---|---|---|
| `BASE_DOMAIN` | Umbrella domain, finalised by the decision maker (§1, #57) | `fde.erix.vip` |
| `PORTAL_HOST` | Fixed by the platform spec = `station.` + `BASE_DOMAIN` (§1) | `station.fde.erix.vip` |
| `PORTAL_INTERNAL_HOSTS` | Extra Host values for the internal API router (comma-separated; only valid hostnames or IPv4 are accepted, and the Host of the portal UI is not changed) | empty (matches only `PORTAL_HOST`) |
| `FDE_WILDCARD_HOST` | Fixed by the platform spec = `*.fde.` + `BASE_DOMAIN` (§1) | `*.fde.erix.vip` |
| `LLM_HOST` | Fixed by the platform spec = `llm.` + `BASE_DOMAIN` (§1; resolution relies mainly on the hosts injection inside the container and does not depend on DNS; under the umbrella domain it is covered by the wildcard resolution as a side effect) | `llm.fde.erix.vip` |
| `TRAEFIK_WEB_PORT` | Fixed by the platform spec plus probing its availability on the target environment (§5/§9) | `80` |
| `TRAEFIK_WEBSECURE_PORT` | Fixed by the platform spec plus probing its availability on the target environment (§5/§9) | `443` (`8443` while the conflict is unresolved, see §5.1/§8.3) |
| `TRAEFIK_ADMIN_PORT` | Port of the dashboard entry (#450 D0 settles `9443`); **must match the `adminsecure.address` literal in `deploy/traefik/traefik.yml`**; if you change it you must change both places and restart the edge (§5, `deploy/edge-routing.md` §4) | `9443` |
| `ADMIN_PUBLIC_HOST` | Externally visible host of the dashboard. empty ⇒ `admin.<BASE_DOMAIN>` (the live deployment uses `admin.fde.erix.vip`, already covered by the wildcard resolution, zero DNS action); an invalid form (upper case / underscore / empty label / too long / contains a newline) **falls back to the default and warns**, it does not block startup (#450 D1) | empty (= `admin.fde.erix.vip`) |
| `ADMIN_IP_ALLOWLIST` | Source allow-list of the dashboard entry (comma-separated CIDRs). **empty = no `ipAllowList` is attached = everything is allowed** (= the existing behaviour, it does not break the live deployment); non-empty ⇒ all three dashboard routers attach it. A single invalid entry is dropped and warns; when every entry is invalid an extra warn says "the entry is no longer restricted". ⚠️ Measured on the engine side: `sourceRange` **must not be an empty array** (Traefik logs `ERR sourceRange is empty, IPAllowLister not created` and the middleware does not take effect ⇒ the routing falls back to the catch-all and silently allows everything) ⇒ the generator does **not emit** that middleware at all when the list is empty | empty |
| `BACKEND_SUBNET` | Fixed by the platform spec (deploy-contract.md §2.1); must avoid the host's existing network ranges | `172.30.0.0/24` (during development this machine uses `172.32.0.0/24`, see §0) |
| `PORTAL_HOST_PORT` | Fixed by the platform spec (portal publishes only on the loopback `127.0.0.1`, fixed to 8080 inside the container) | `8080` (during development this machine uses `18080`, see §0) |
| `ACME_EMAIL` | Supplied by the decision maker (§2 ⚠️) | to be filled in |
| `DNS_PROVIDER` / DNS-01 API token | Supplied by the decision maker, injected through a credential file (§2 ⚠️ / §6) | to be filled in |
| `DATA_ROOT` | Agreed by the decision maker / ops (§6); ⚠ **ledger name: the implementation has no env var of this name** (⇒ §10.7 class I) | `/docker` |
| `USER_SPACE_ROOT` | The structure is fixed by the platform spec, the value is supplied by the decision maker / ops (§6); ⚠ **ledger name: zero hits in compose/code**, the implementation-side names are `ERIX_USERSPACE_ROOT` (inside the container) / `ERIX_USERSPACE_ROOT_HOST` (host) ⇒ §10.7 class I | `/srv/erix/users` |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | Identity of the superuser (bootstrap); generated at deploy time, `POSTGRES_PASSWORD` is stored in **`deploy/.env` with mode 600** (§6), ⚠️ must be changed | `station` / — / `station` |
| `PLATFORM_DB_USER` / `PLATFORM_DB_PASSWORD` | Migration identity (DDL / table owner); the password is stored in **`deploy/.env` with mode 600** (§6), ⚠️ must be changed | `station_platform` / — |
| `PORTAL_DB_USER` / `PORTAL_DB_PASSWORD` | Runtime identity (minimal DML GRANT); the password is stored in **`deploy/.env` with mode 600** (§6), ⚠️ must be changed | `station_portal` / — |
| `MIGRATE_ON_START` | Whether portal automatically applies the incremental migrations (`deploy/migrations/*.sql`, identity `station_platform`) **before it starts listening on the port**; compose explicitly sets **`1`** — automatic migration is safe for the P1 single-instance platform and avoids "the migration was forgotten after deployment ⇒ the tables are missing" (deploy-contract §3.1) | `1` (single instance); ⚠️ **a multi-instance deployment must set `0` and run `node portal/src/cli.js migrate` once externally** (concurrent DDL / release risk must not be put on the startup path) |
| `PORTAL_IMAGE` | Fixed by the platform spec (spec §14); self-built (build context `portal/`) | `erix-station/portal:<git-sha>` (immutable tag; at deploy time also record the digest with `docker inspect --format '{{.Id}}'`) |
| `POSTGRES_IMAGE` | Fixed by the platform spec (spec §14); official image (the compose variable name is `POSTGRES_IMAGE`) | `postgres:16.15`; production must pin to `postgres:16.<patch>` **and then pin the digest** (⚠️ the concrete value is filled in at deploy time once §9 has produced it) |
| `TRAEFIK_IMAGE` | Fixed by the platform spec (spec §14); official image | `traefik:v3`; production must pin to `traefik:v3.<minor>.<patch>` **and then pin the digest** (⚠️ same as above; during P1 development `traefik:v3` may be used temporarily while the resolved digest is recorded) |
| `STATION_DOCKER_PROXY_IMAGE` | Fixed by the platform spec (deploy-contract §5.1); self-built (build context `deploy/fde-proxy/`); **compose has no default: a missing value is rejected via `${VAR:?}` (#643)**, and the value only comes from `deploy/.env` | `erix-station/fde-proxy:<git-sha>` (the in-house admission proxy; the tecnativa/docker-socket-proxy approach has been deprecated); a local build writes `:local`, for the deploy pin see (issue #27) |
| `FDE_IMAGE` | Fixed by the platform spec (spec §12/§14); self-built (build context `runner/`) | `erix-station/fde:<erix-agent version>-<git-sha>` (immutable tag; the version record point is `containers.agent_version`); **compose has no default: a missing value is rejected via `${VAR:?}` (#643)**; during development fill in the lightweight stand-in `traefik/whoami`, and a self-built runner image is written as `erix-station/fde:<tag>`; the two-track production pin is in the "image pin strategy" below + issue #27 (B-tier language matrix: Node/Python/.NET SDK 8 + 10 side by side (the highest version is chosen by default, pin 8 with global.json) / Playwright, measured ≈3.08GB (after adding SDK 10)) |
| `FDE_CMD` | Fixed by the platform spec (command of the FDE container; used with the whoami stand-in during development, in production it is the `station-agentd` entrypoint) | JSON array; during development `["-port","4000"]` (the first port of the first project block, fde-platform §8.2) |
| `FDE_AGENT_VERSION` | **Only as an explicit override** (issue #404 closed): unset ⇒ the version truth comes from `build-info.json` inside the image; set to a real value ⇒ it is injected into the container env `ERIX_AGENT_VERSION`, overriding the build artefact, and is also written into `containers.agent_version` of newly created containers (later corrected to the actual value by the heartbeat). `dev` is a placeholder — **it does not count as a pinned value and is not injected into the container** | unset (placeholder `dev`) |
| `FDE_MEMORY_LIMIT` | Fixed by the platform spec (deploy-contract §6.2 resource limits; **decided 2026-09-18, issue #27**) | `4g` (needed for the dotnet build / chromium peaks on the B-tier image; `0` means unlimited) |
| `FDE_WORKER_UID` | UID of the worker inside the container (agentd switches to it when forking a worker; the portal side writes the git `safe.directory` for the agent shell) | `1002` (the GID is `1000` as well) |
| `SESSION_SIGNING_KEY` | Supplied by the decision maker / ops (HMAC key for the deterministic derivation of preview sessions, portal.md §2.7; ⚠️ in production it must be changed to a strong random value) | `erix-station-dev-signing-key-change-me` (integration-testing placeholder only) |
| `PREVIEW_TICKET_TTL_SECONDS` | Preview ticket TTL (seconds). Since the #677 P3 second batch it is only the **fallback slot**: the true value lives in `runtime_settings.preview.ticket_ttl_seconds` (changeable in the dashboard, `applyMode=hot`, contract `docs/api/portal.md` §4.21) — **the next ticket signed out already uses the new TTL**, no container rebuild needed. ⚠ Since #701/#709 **the env value must also pass the gate set of that registry** (`parse`/`validate`: an integer and `1..3600`) — values such as `1e3` / `60.5` / `-1` / `3601` that do not pass the gate are **treated as not given** ⇒ fall back to the default `60` plus one warn naming the key and this variable name, and the dashboard `source` reports `default` (`portal/src/runtime-settings.js#resolveEnvTier`, judged by `runtime-settings.test.js` RS-32 (invalid DB value → env → default) / RS-37 (the env side and the write side share one and the same gate)). The generic `previewNumber` `Number()` semantics **no longer counts** in this slot. ⚠ **The two sides of `1e3`**: the text above is the **env-side** reading; the **write side** (the JSON of the PUT body) accepts any valid JSON number, `1e3` is accepted and normalised to `1000` (ruling in §4.21 and the write-side comment in `runtime-settings.js`). Source of the value: fixed by the platform spec (portal.md §2.8; **decided 2026-09-18, issue #27**) | `60` (short one-shot TTL of a ticket) |
| `PREVIEW_SESSION_TTL_SECONDS` | **Server-side idle** TTL (seconds) of the preview session (`preview_grants.kind='session'`). Since the #677 P3 fifth batch it is only the **fallback slot**: the true value lives in `runtime_settings.preview.session_ttl_seconds` (changeable in the dashboard, `applyMode=hot`, contract `docs/api/portal.md` §4.21) — **the next issuance / the renewal on pass recomputes `expires_at` with the new TTL**, no container rebuild needed. ⚠ The current read point is `handleForwardAuth` in `http.js` (read once, then passed down); what actually consumes it is `handleTicket`/`handleSessionCookie` in `preview.js` — computing the in-database `expires_at`. **Since #997 `Set-Cookie` no longer carries `Max-Age`** (the preview cookie is a session cookie: the 2xx that Traefik lets through does not forward the `Set-Cookie` of the authentication response, so a `Max-Age` that lands becomes an absolute clock counted from the moment the link is clicked), the `config.previewCookie.maxAge` startup snapshot has been deleted, and this knob has only one consumption point left: `expires_at`. ⚠ The env value must also pass the gate set of that registry (`parse`/`validate`: an integer and `60..86400`) — `1e3`/`60.5`/`-1`/`59`/`86401` fail the gate and are treated as not given ⇒ fall back to the default `900` plus one warn naming the key and this variable name (`source` reports `default`). The write side (the PUT body) accepts any valid JSON number (`1e3` collapses to `1000`), and only the string `"1e3"` is rejected (the two sides of `1e3` are as in §4.21). Source of the value: fixed by the platform spec (portal.md §2.8; **decided 2026-09-18, issue #27**) | `900` (the preview session expires after **idle** 15min, the server-side `expires_at` is renewed on a rolling basis) |
| `LLM_GATEWAY_HOST` | Loopback address of the LiteLLM data plane used by Traefik host-network | `http://127.0.0.1:4100` |
| `LITELLM_HOST_PORT` | Port LiteLLM publishes on the host loopback; an isolated stack must specify a port different from the other stacks | `4100` |
| `LLM_GATEWAY_ADMIN_URL` | Address portal uses to call the LiteLLM admin API (the admin plane and the data plane are the same service) | `http://station-litellm:4000` |
| `LITELLM_MASTER_KEY` / `LLM_GATEWAY_MASTER_KEY` | LiteLLM proxy admin key (the `sk-` prefix); Compose maps the same secret onto the portal configuration item; it goes only into `deploy/.env` (600) and must not be committed | a separate strong random value |
| `LITELLM_SALT_KEY` | Salt LiteLLM uses to encrypt the DB credentials; once written into the data of the `litellm` database it must not be changed; it goes only into `deploy/.env` (600) | a separate strong random value |
| `LITELLM_DB_USER` / `LITELLM_DB_PASSWORD` | A separate LiteLLM database role; when a new DB data directory is created, `deploy/db-init/01-litellm.sh` creates the role and the database; the container's `DATABASE_URL` points at `station-db:5432/litellm`, and the portal DB role must not be reused | `litellm` / a separate random value |
| `DATABASE_URL` (the LiteLLM container) | PostgreSQL URL constructed inside Compose, connecting to the `litellm` database on `station-db` | `postgresql://litellm:…@station-db:5432/litellm` |
| `COOKIE_PROFILE` | Fixed by the platform spec (a synchronisation point already declared in portal.md §2.5, landed in this section) | `prod` (→ `__Host-fde_session` + `Secure=true`) \| `dev-http` (→ `fde_session_dev` + `Secure=false`, **only for HTTP deployment / integration testing** (no `Secure` ⇒ the `__Host-` prefix cannot be obtained; once the cookie is seen the session is impersonated; on the first deployment on 2026-10-10 it was used for an http deployment on a private network per the decision maker's reading, and its cost plus the two https routes are in #234 and `docs/ops/deployment-2026-10-10.md`)) |
| `FIREWALL_ENABLED` | Fixed by the platform spec (topology.md §6.1 / deploy-contract.md); ⚠ **not implemented** (zero readers in the repository ⇒ §10.7 class II) | `1` (always `1` in production; `0` is only for an isolated development machine that runs no other host service — switching it off gives up the tightening of "FDE → the other ports of the host") |
| `TRAEFIK_CONFIG_DIR` | Fixed by the platform spec (deploy-contract.md; derived from `DATA_ROOT`); ⚠ **ledger name and not implemented** (⇒ §10.7) | `/docker/station-edge/` (static `traefik.yml` + the `dynamic/` directory + `acme.json` + `logs/` + the `firewall/` rule files) |
| `FIREWALL_RULES_PATH` | Fixed by the platform spec (deploy-contract.md; derived from `TRAEFIK_CONFIG_DIR`); ⚠ **not implemented**: neither the code that writes `rules.v4` nor the compose mount exists yet (⇒ §10.7 class II) | `/docker/station-edge/firewall/` (rule file `rules.v4`, mode **600**) |
| `DB_DATA_DIR` | ⚠ **ledger name, the implementation has no such env** (word boundaries: compose 0 / code 0) — the host bind source of the pg data directory is actually named `STATION_DB_DIR` (⇒ §10.6 class D) | `/docker/station-db/` (pg data; see §6) |
| `ERIX_USERSPACE_ROOT` | portal runtime environment variable: the user-space root (path **inside the portal container**, fixed to `/srv/erix/users`, the same path as the host bind mount, user-space §2.2) | Fixed by the platform spec | `/srv/erix/users` |
| `ERIX_USERSPACE_ROOT_HOST` | compose interpolation: the host-side user-space root path (default `/srv/erix/users`; during development it may point at a temporary directory for isolation, the structure unchanged) | Fixed by the platform spec + development-time isolation | `/srv/erix/users` |
| `ERIX_WORKSPACE_RETENTION_DAYS` | Retention days for the automatic workspace cleanup. Since the #677 P3 first batch it is only the **fallback slot**: the true value lives in `runtime_settings.workspace.retention_days` (changeable in the dashboard, `applyMode=hot`, contract `docs/api/portal.md` §4.21) — **the next offboarding tick already uses the new value**, no container rebuild needed. `0` (the default) = no automatic cleanup and is **a valid value** (not "unconfigured"); an explicit positive number deletes only the workspace directories, never the user or the associated DB rows. ⚠ **Turning the cleanup off ≠ cancelling an already scheduled deletion**: `0` only decides "whether this tick runs the cleanup query", it neither writes nor erases `fde_offboarding.workspace_purge_after` ⇒ a workstation whose offboarding completes during the `0` period **does not get a deadline added** (switching back to a positive number does not delete retroactively either), while a row already scheduled and already expired before the `0` is deleted on **the very next tick** after switching back to a positive number (it does not wait N days again) — in neither direction may this be changed to "reschedule the deadline according to today's knob"; the ruling and its reasoning are in `docs/api/portal.md` §4.21, the sub-section on "the semantics of `0`" (judged by `portal/test/offboarding.test.js` `#677 P3⑤⑥⑦`). ⚠ The env value must also pass the gate set of that registry (an integer and `0..3650`, the reason for the upper bound is the paragraph above `WORKSPACE_RETENTION_MAX_DAYS` in `portal/src/runtime-settings.js`): values such as `1e3` / `7.5` / `-1` / `4000` that do not pass the gate are **treated as not given** ⇒ fall back to the default `0` (= the more conservative choice: fewer directories deleted) plus one warn naming the key and this variable name (judged by `runtime-settings.test.js` RS-27). The `nonNegativeIntEnv` `Number()` semantics **no longer counts** in this slot (the gate sits at the registry-driven layer; `nonNegativeIntEnv` itself was not changed) | Off by default, ops may enable it explicitly | `0` |
| `TRAEFIK_DYNAMIC_DIR` | portal runtime environment variable: the Traefik dynamic configuration directory (path **inside the portal container**, the reconciler is the single writer, deploy-contract §4.2) | Fixed by the platform spec | `/etc/traefik/dynamic` |
| `TRAEFIK_DYNAMIC_DIR_HOST` | compose interpolation: the host directory of the Traefik dynamic configuration (shared by the portal writer and the Traefik read-only reader; in production `/docker/station-edge/dynamic/`, during development the default is `./traefik/dynamic`) | Fixed by the platform spec + development-time isolation | `./traefik/dynamic` |
| `PORTAL_BACKEND_URL` | Loopback address of the portal backend (used by the reconciler to generate the portal service and the forwardAuth address) | Fixed by the platform spec + probed on the target environment (the loopback port) | `http://127.0.0.1:8080` (`http://127.0.0.1:18080` during development, §0) |
| `TRAEFIK_ENTRYPOINT` | The Traefik entryPoint on which the reconciler mounts the routes it generates | Fixed by the platform spec | `web` (http during P1 development; `websecure` in production) |
| `FDE_POOL` | Choice of the default IPAM pool | Fixed by the platform spec | `default` (`large` = the `/28` range for large FDEs) |
| `IPAM_RESERVED_SUBNETS` | IPAM reserved network ranges (comma-separated; avoids the host's existing ranges; during development it may be left empty, because the FDE pools 10.200/10.201 and backend 172.32 are naturally isolated) | Probed on the target environment | `` (empty) |
| `FDE_USER_UID` / `FDE_USER_GID` | UID/GID that owns the FDE workspace (user-space §6.1) | Fixed by the platform spec | `1000` / `1000` |

> **Rebuilding the FDE image on this machine**: reaching the GitHub, GitLab and Gitea download sites from the build environment must go through a proxy, and the Docker build container must use host networking in order to reach the host proxy; the proxy address is build-environment configuration and is not written into the Dockerfile. Pass the proxy build args when rebuilding (the proxy value is in the cold layer `~/projects/docs/station-dev-machine.md`), for example:
> ```sh
> docker build runner/ -t erix-station/fde:local --network=host \
>   --build-arg HTTP_PROXY=${HTTP_PROXY} \
>   --build-arg HTTPS_PROXY=${HTTPS_PROXY} \
>   --build-arg NO_PROXY=127.0.0.1,localhost
> ```

> **The passwords must be changed and stored with mode 600**: `POSTGRES_PASSWORD` / `PLATFORM_DB_PASSWORD` / `PORTAL_DB_PASSWORD` must all have their `change-me-dev-only` placeholders replaced in production, and be stored in **`deploy/.env` with mode 600** (not in the repository, not in the compose body, not in the image, see deploy-contract §2.4).
>
> **Image pin strategy (the full contract is in deploy-contract.md §2, only the value convention is recorded here; the two-track design was finalised in issue #27, 2026-09-18)**: the compose/image references inside `deploy/` **must not use a floating tag** (`latest` / bare `:16` / bare `:v3`). A production deployment must finally lock every image to an **immutable reference**, in either of two shapes (both are accepted by the F12 validation): **① repo digest** `image@sha256:…` — obtained after push/pull with `docker inspect --format '{{index .RepoDigests 0}}'`; **② image ID** `sha256:<imageId>` — used when the image is built locally on the target machine (RepoDigests is empty), obtained with `docker inspect --format '{{.Id}}'`. During P1 development a tag of the `<major>.<minor>` kind may be used temporarily, but after `docker inspect` the resolved digest must be recorded in the deployment record (env appendix B / runbook). `⚠️ to be confirmed by the decision maker`: the concrete patch numbers and digests of `postgres:16` / `traefik:v3` are deployment-time facts and are not invented in this document; §0 suffices for P1 development, and the target environment must be probed per §9 before pinning. **Runtime enforcement scope (audit #34 F-E)**: inside the program only `FDE_IMAGE` is validated fail-closed (portal `config.js` F12, two tracks and both shapes); `PORTAL_IMAGE`/`POSTGRES_IMAGE`/`TRAEFIK_IMAGE`/`STATION_DOCKER_PROXY_IMAGE` are injected as compose variables, so the portal process never sees their actual reference → **the deployment process must guarantee it** (keep the digest resolved by `docker inspect` in the deployment record), it does not belong to runtime validation. **There is one more layer, a compose gate (#643)**: `STATION_PORTAL_IMAGE` / `STATION_DOCKER_PROXY_IMAGE` / `FDE_IMAGE` are written as `${VAR:?}`, so `up -d` fails outright when no value is given (an empty value included) and names the variable — it catches "nothing was given", F12 catches "the shape given is wrong", and the two layers differ. **The F12 validation reading (audit #34 F-D)**: this is a **shape gate** — it only discriminates "three kinds of prefix (image ID / multi-label domain or localhost / single label plus port) followed by a strict `@sha256:<64hex>` suffix", used to fail-closed block floating tags and bogus sha256 tails; **it does not claim completeness of the docker reference grammar** (the legality of a reference is ultimately decided by Docker). Known fail-open boundary: something like `foo__bar.example.com/fde`, where "the first segment contains `.` but the domain contains illegal characters", is let through (docker would reject it).
>
> **Playwright override inside the container (issue #27 review F9)**: the image ships playwright 1.63/chromium built in, and the browser path is hard-wired at image level as `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright` (root:root 0755, used read-only). If an FDE project needs to pin a different playwright version, override it inside the container: `PLAYWRIGHT_BROWSERS_PATH=$HOME/cache/ms-playwright npx playwright install chromium` (`~/cache/` is a volume the FDE manages itself and survives a rebuild, user-space §2).
>
> The host's private-network IP (the target of the DNS A record) is filled into DNS by ops at deploy time and does not become a compose variable.

### 10.1 Backfill: variables already used under `deploy/` but not registered until now (added by the 2026-09-16 audit)

> The parameters below are already used by `deploy/.env.example` / `docker-compose.yml` but were missing from this table (§10 claims to be the acceptance anchor); they are filled in per README writing discipline 3. Descriptions follow the implementation.

| Variable | Purpose | Default / example |
|---|---|---|
| `PORTAL_PUBLIC_BASE_URL` | The portal's full outward-facing URL (used for cookie domain / redirect generation, portal runtime) | empty = derived from `PORTAL_HOST` |
| `LLM_PUBLIC_BASE_URL` | The LLM gateway's full outward-facing URL (`llm.<base>`, used for route generation and placeholder endpoints) | empty = derived from `LLM_HOST` |
| `SESSION_TTL_SECONDS` | portal login-session TTL (seconds). Since #677 P2a it is only the **fallback slot**: the real value lives in `runtime_settings.session.ttl_seconds` (changeable in the admin console, `applyMode=hot`, contract `docs/api/portal.md` §4.21). ⚠ Since the #701 rework the **env value must also pass the registry gates** (`parse`/`validate`: an integer within `60..2592000`) — values such as `30` / `2592001` / `60.5` / `abc` that do not pass the gates are **treated as not given** ⇒ fall back to the default plus a warn naming the key and this variable name, and the admin console reports `source` as `default` (`portal/src/runtime-settings.js#resolveEnvTier`, criterion `runtime-settings.test.js` RS-21). The generic `intEnv` `Number()` semantics **no longer count** in this row (the gate sits in the registry-driven layer; `intEnv` itself was not changed) | `604800` (7 days) |
| `FDE_IPAM_POOLS` | The **allow face** (not the allocator): the `network create` subnet pools fde-proxy permits, comma-separated CIDRs (compose hands them to the proxy as `IPAM_POOLS`); isolated e2e must use dedicated pools that do not overlap the host networks. ⚠ This and the two knobs below are **two separate semantics**: which segment portal actually carves from = `FDE_IPAM_POOL_*`; this variable only decides **which segments are allowed**. The allocated segment must lie entirely inside this variable's allow face, otherwise `network create` is rejected by the proxy (the reason names the variable on both sides). | `10.200.0.0/16,10.201.0.0/16` |
| `FDE_IPAM_POOL_DEFAULT` / `FDE_IPAM_POOL_LARGE` | IPAM **allocation segments** (issue #270): after stripping the `FDE_` prefix they are handed to portal as `IPAM_POOL_DEFAULT` / `IPAM_POOL_LARGE` (`portal/src/ipam.js#resolveIpamPools`), deciding which segment the default pool / large-FDE pool is carved from. Values: a single CIDR that must be a canonical network address (host bits all 0), and must lie entirely inside that pool's DDL reserved range (`default ⇒ 10.200.0.0/16`, `large ⇒ 10.201.0.0/16`, the CHECK in `schema.sql` §9); an illegal value / dirty segment / a segment from which no block can be carved ⇒ **portal fails at startup and names the offending key** (instead of waiting for provision to hit 23514). **The prefix length is not a knob** (always /29 and /28, pinned by that same CHECK). Parallel isolation stacks: each stack takes a different sub-segment (example `10.201.37.0/24`) and puts it into `FDE_IPAM_POOLS` as well. | `10.200.0.0/16` / `10.201.0.0/16` (verbatim = the hard-coded values before #270; unset ⇒ zero behaviour change) |
| `FDE_ALLOWED_USERS` | Allow list of `uid:gid` permitted for FDE containers (create-argument-level validation, deploy-contract §5.1) | `1001:1000` |
| `FDE_MEMORY_LIMIT_MAX` / `FDE_PIDS_LIMIT_MAX` | Upper bounds of the FDE container resource limits (`0` = unlimited; passed through to station-docker-proxy) | `0` / `0` |
| `FDE_DEV_MODE` | Explicit development mode (F12/F14 relaxed constraints; production must be `0` or `NODE_ENV=production`) | development `1` / production `0` |
| `FDE_DEV_USER` | Container `--user` during development (fallback when the whoami image has no user with that UID) | `1001:1000` |
| `FILE_UPLOAD_MAX_BYTES` | The **default value / fallback value** of the byte cap for **a single uploaded file** (introduced by #472 slice B, downgraded by #485 slice A). ⚠ **It is no longer the single source of truth**: the value that actually takes effect resolves as **`upload_settings.max_file_bytes` (DB, changeable in the admin console) > this env > the default 32 MiB**, and `POST /api/files/upload` **reads it fresh on every request** ⇒ an admin-console change **takes effect immediately, without restarting the container** (`portal/src/upload-settings.js`, contract `docs/api/portal.md` §4.15). The reason this env is kept is as an operational kill switch that caps the limit without touching the database, plus the fallback slot when the DB read fails / has no row / holds an illegal value (the fallback leaves a warn, and `413`'s `details.limit_source` marks `env`/`default`). ⚠ It and the JSON request-body cap (64 KiB, `DEFAULT_JSON_BODY_LIMIT` in `http.js`, see #677) **remain two different knobs**: an upload never goes through `readJsonBody`, so gating uploads with the latter judges every real file as 413. Over the limit ⇒ `413 file_too_large` and the server actively ends the stream, leaving no `.tmp` (§4.14)| `33554432` (32 MiB)|
| `UPLOAD_SETTINGS_READ_TIMEOUT_MS` | **The timeout of that `upload_settings` read query** (milliseconds; #485 slice A re-audit). Slice A's trade-off was "read fresh on every upload, no caching" ⇒ one query that is **sent but never returns** (connection wedged, server silent) wedges **every single upload** (the front end uploads file by file ⇒ N files, N reads; #520 just spent a whole ticket on lowering DB load). On timeout it is handled as "cannot read": fall back to `FILE_UPLOAD_MAX_BYTES`/default, `413`'s `details.limit_source` marks `env`/`default`, the DTO's `reason=read_timeout`, and **the upload still proceeds, unblocked** (a timeout leaves only a debug line, never a warn). ⚠ It does **not** change the precedence `DB > env > default`; it only decides how long to wait before counting it as unreadable; only positive integers are accepted, an illegal shape ⇒ the default plus one warn. ⚠ **The timeout only guarantees the caller does not hang**: it **does not cancel the query already sent, nor reclaim that connection** (node-pg has no API for interrupting a query already sent — really interrupting one needs another connection issuing `pg_cancel_backend`, which is a separate bill ⇒ this ticket's trade-off is **only to stop the hang, not to cancel**, and it deliberately does **not** introduce `statement_timeout`, the same stance as `docs/api/portal.md` §4.15). ✅ **Registered in compose** (#596 rework F5: `${UPLOAD_SETTINGS_READ_TIMEOUT_MS:-1500}` under `station-portal.environment`) ⇒ on a standard deployment, edit `deploy/.env` and run `docker compose up -d station-portal` and it takes effect. Criteria `portal/test/upload-settings.test.js` US-15/16/17 + `portal/test/deploy-env-read-timeout.test.js` F5-G1/G2/G2b | `1500` |
| `PLATFORM_PROMPTS_READ_TIMEOUT_MS` | **The timeout of that `platform_prompts` read query** (the admin console "Prompts" panel, #596 slice A), in milliseconds. The stance follows `UPLOAD_SETTINGS_READ_TIMEOUT_MS`: that ticket's trade-off is "materialisation and rename **read fresh every time, no caching**" ⇒ one query that is **sent but never returns** (connection wedged, server silent) wedges **every materialisation and every rename** (`catch` cannot catch this case — if nothing throws, control never enters catch). On timeout it is handled as "cannot read": fall back to the **built-in prompts**, `GET /api/admin/prompts` reports `reason=read_timeout`, and **materialisation and rename proceed unblocked** (a timeout leaves only a debug line, no warn: a slow DB should not flood the log). ⚠ **Only strictly decimal positive integers are accepted** (`/^[0-9]+$/` and it must be a safe integer): `1e3` / `` 800 `` / `+5` / `0` / `-5` all count as illegal ⇒ use the default plus a warn naming this knob. Deliberately **not** settling for `Number(raw)`: `Number('1e3') === 1000` is "something was set, behaviour changed, but nobody can say what it computed to" — that family. It does **not** change the precedence `DB > built-in`; it only decides how long to wait before counting it as unreadable. ⚠ **The timeout only guarantees the caller does not hang**: likewise it **does not cancel the query already sent, nor reclaim that connection** (node-pg has no API to interrupt a sent query, the same trade-off as the row above, **`statement_timeout` is not introduced**). ✅ **Registered in compose** (#596 rework F5: `${PLATFORM_PROMPTS_READ_TIMEOUT_MS:-1500}`) ⇒ on a standard deployment, edit `deploy/.env` and run `docker compose up -d station-portal` and it takes effect. Criteria `portal/test/platform-prompts.test.js` `P2`/`P2b` + `portal/test/deploy-env-read-timeout.test.js` F5-G1/G2/G2b; contract `docs/api/portal.md` §4.19 | `1500` |
| `RUNTIME_SETTINGS_READ_TIMEOUT_MS` | **The timeout of that `runtime_settings` read query** (the #677 P1 substrate), in milliseconds. The stance follows the two rows above: `serve()` reads **all** registered knobs **once** at startup ⇒ one query that is **sent but never returns** (connection wedged, server silent) wedges **startup**, and `catch` cannot catch that case. On timeout it is handled as "cannot read": the whole table counts as unreadable ⇒ every cell falls back to the env tier in `config` (if env gives nothing either ⇒ the registry entry's default), **the service starts as usual**, and only a debug line is left, no warn. ⚠ **Only strictly decimal positive integers are accepted** (`1e3` / `+5` / `0` / `-5` ⇒ use the default plus a warn naming this knob; deliberately not settling for `Number(raw)`, that family). It does **not** change the precedence `DB > env > default`; it only decides how long to wait before counting it as unreadable; likewise it **does not cancel the query already sent, nor reclaim that connection** (the same trade-off as the two rows above, `statement_timeout` not introduced). ⚠ **Deliberately not registered in compose**: the #677 P5 anti-regression gate (`portal/test/deploy-env-bootstrap.test.js`) freezes `station-portal.environment` as "existing entries may only shrink" ⇒ new knobs cannot enter compose, so on a standard compose deployment editing this one variable in `deploy/.env` **has no effect** (to tune it you need the process env of a non-compose deployment path). This is a **known and deliberate** account, not a missed registration; P5's endgame was always "feature knobs go through the configuration UI, not through env". Criteria `portal/test/runtime-settings.test.js` RS-2 / RS-10 | `1500` |
| `ONBOARDING_IDLE_BACKOFF_MAX_MS` / `OFFBOARDING_IDLE_BACKOFF_MAX_MS` | The back-off ceiling of the onboarding/offboarding queue loops when they are **continuously idle** (issue #520): 5000→10000→20000→… capped here, and **it returns to 5000 the moment a job is claimed** ⇒ it only changes the DB cost while idle, not the cadence while there is work. Only strictly positive integers are accepted (`1e4`/negative ⇒ warn + fall back to the default). The measurement method and the baseline are in `docs/ops/db-idle-load.md` | `30000` / `30000` (configurable up to the shared ceiling `60000`)|
| `PROVISIONER_IDLE_BACKOFF_MAX_MS` | The same kind of ceiling for the reconcile loop (#520, it is the top source of idle write transactions). ⚠ **Hard ceiling**: writing more than 15000 gets **clamped to 15000** with a warn naming the knob (the drift-discovery latency is a business commitment; implementation: `resolveIdleBackoffMaxMs` in `portal/src/provisioner.js`, PR #552 audit LOW-2). Setting `5000` = back to the fixed 5s cadence before #520 | `15000` |
| ⚠ Whether the three variables above take effect depends on whether they appear in `station-portal.environment` of `deploy/docker-compose.yml` — portal's environment is an **explicit list with no `env_file`**, so writing a line only in this file equals not writing it (the #472-type incident). The machine criterion for three-leg consistency: `portal/test/deploy-env-idle-backoff.test.js`.<br>⚠ **Known leftover**: #506's `ROUTE_IDLE_BACKOFF_MAX_MS` / `ROUTE_ORPHAN_RECOVERY_INTERVAL_MS` / `MATERIALIZE_IDLE_BACKOFF_MAX_MS` / `MATERIALIZE_ORPHAN_RECOVERY_INTERVAL_MS` are **still not registered in compose** ⇒ on a standard deployment they are likewise a no-op when configured (#520 did not fix it in passing, cross-ticket).<br>✅ **Account cleared** (#596 rework F5, 2026-11-16): the two `*_READ_TIMEOUT_MS` variables above belonged to this same family back then (registered only in this document and `.env.example`, not written in compose ⇒ configuring them on a standard deployment was air); they are now actually wired into `station-portal.environment` (the `${VAR:-1500}` interpolation form), criterion `portal/test/deploy-env-read-timeout.test.js` | — |


### 10.2 Backfill: agentd container-side environment variables (runner runtime, registered 2026-09-24)

> The variables below are read by the agentd process inside the FDE container (`runner/agentd.js`; `ERIX_SHELL_LIVENESS_MS` lives in `runner/lib/shell-tools.js`), registered together with the companion archival fix for issue #64 R1. **✅ #579 has wired the three legs** (the 11 keys of this section: `ERIX_HEARTBEAT_MS` / `ERIX_AGENTD_HB_INIT_MAX_WAIT_MS` / `ERIX_HB_OK_PATH` / `ERIX_PROC_PATH` / `ERIX_BATCH_WINDOW_MS` / `ERIX_BATCH_BYTES` / `ERIX_MAX_PENDING_EVENTS` / `ERIX_RUN_DATA_TTL_HOURS` / `ERIX_ARCHIVE_TTL_HOURS` / `ERIX_AGENTD_WATCHDOG_MS` / `ERIX_SHELL_LIVENESS_MS`): previously “not passed through compose interpolation” meant that a value set on the host **could not get through** (no name in compose ⇒ portal cannot read it; and a real injection would be refused by the proxy whitelist as `create_policy_denied`); it now goes through `station-portal.environment` in `deploy/docker-compose.yml` (`${VAR:-}`, **the default part deliberately left empty**) → `buildContainerConfig` in `portal/src/provisioner.js` (pass-through: host unset / empty string ⇒ the container env does not even carry the key) → `ENV_KEY_ALLOW` in `deploy/fde-proxy/server.js`, **all three sites changed together**. **The single source of truth for the default values is the runner code** (copying them into compose = a second ledger); `ERIX_HEARTBEAT_MS` is the base from which the default of `ERIX_AGENTD_HB_INIT_MAX_WAIT_MS` is derived ⇒ set the two keys as one group. Machine criteria: the “#579…” cells of `portal/test/deploy-env-delegate.test.js` (every key has all three legs + deleting any leg turns it red + the exception table's A family is cleared to zero); the old wording “not passed through compose interpolation” is void from this line's revision onwards.

| Variable | Purpose | Default / example |
|---|---|---|
| `ERIX_HEARTBEAT_MS` | agentd heartbeat period (ms). **It is also the base from which the default of `ERIX_AGENTD_HB_INIT_MAX_WAIT_MS` is derived** (2×) ⇒ when setting values on site, set the two keys as one group. **#579 has wired the three legs** (for the downstream fibre see this section's preamble) | `15000` |
| `ERIX_AGENTD_HB_INIT_MAX_WAIT_MS` | The longest wait of the cold-start gate (waiting for the first heartbeat that carries `llmModels` etc.); on timeout the claim is let through with a warn (so a broken heartbeat cannot wedge things forever, issue #79). Default = `2 × ERIX_HEARTBEAT_MS` ⇒ **setting only the derived value while leaving the base at its default is a wrong combination**. **#579 has wired the three legs** | `2× the heartbeat` (default 30000) |
| `ERIX_HB_OK_PATH` | Path of the heartbeat-ok marker file (inside the container). ⚠ A path-type override: setting it on the host only makes sense if that file really exists in the image (same family as `ERIX_BUILD_INFO_PATH`, on the installation side it is not a knob). **#579 has wired the three legs** | `/run/station/hb-ok` |
| `ERIX_PROC_PATH` | The /proc sampling root directory (listener probing; tests can inject a fixture, non-Linux ⇒ listeners are always empty, which is not fatal). ⚠ A path-type override, same as `ERIX_HB_OK_PATH`. **#579 has wired the three legs** | `/proc` |
| `ERIX_BATCH_WINDOW_MS` | Event batch window (ms). **#579 has wired the three legs** | `250` |
| `ERIX_BATCH_BYTES` | Target bytes per batch. **#579 has wired the three legs** | `2048` |
| `ERIX_MAX_PENDING_EVENTS` | Ceiling of the IPC event backlog; beyond it events are dropped + warn (the back-pressure defence line). **#579 has wired the three legs** | `20000` |
| `ERIX_RUN_DATA_TTL_HOURS` | The mtime retention (hours) the startup sweep applies to leftovers under `<home>/runs/` (the active layer: run data such as cross-attempt notes); after a crash the resume re-claim must happen inside the window, so fresh directories are not deleted by mistake (for the race derivation see the header comment of `runner/lib/run-data.js`); `0` = disable that scan. **#579 has wired the three legs** (pass-through without changing the value, `0` is delivered directly; for the downstream fibre see this section's preamble) | `24` |
| `ERIX_ARCHIVE_TTL_HOURS` | The mtime retention (hours) the startup sweep applies to `<home>/runs-archive/` (the archive layer: the session truth moved there wholesale from `runs/` once the terminal state was confirmed — transcript/notes, conversation-state.md §5 P1 archive TTL replacing physical deletion); only past that is it physically deleted; `0` = disable the archive sweep (everything is kept, purely a manual/operational fallback). **#579 has wired the three legs** (agentd reads it with `??`, so the disable semantics of an explicit `0` must be deliverable) | `168` (7 days) |
| `ERIX_AGENTD_CAPACITY` | The ceiling of runs agentd executes concurrently (parallelism; since P5 de-projectisation, same-project parallelism is allowed, the pi alignment does not lock it). **Downstream fibre**: portal (compose `ERIX_AGENTD_CAPACITY`) → provisioner → FDE container env — to change the value: change the deploy env + `docker compose up -d station-portal` + recreate the FDE container, **no image rebuild needed**. Since **#677 P3 eighth batch** it has been downgraded to a **fallback slot**: the real value lives in `runtime_settings.agentd.capacity` (changeable in the admin console, `applyMode=restart`, **DB takes priority, env is the fallback**, contract `docs/api/portal.md` §4.21) — it is read fresh at container-creation time and injected into the container env ⇒ after a DB change you must **restart/recreate the FDE container** for it to take effect | `2` |
| `ERIX_MAX_ROUNDS` | The round budget of the worker's `runToolLoop` (raised from 8 by user decision on 2026-09-24, aligned with the usual upstream-judge pairing `DEFAULT_REFLECTION_MIN_ROUNDS=16`; nearLimit is covered by round-judge round extension). **Downstream fibre** as above (provisioner Env injection, issue #84); illegal values fall back to the default. Since **#677 P3 eighth batch** it has been downgraded to a **fallback slot**: the real value lives in `runtime_settings.run.max_rounds` (changeable in the admin console, `applyMode=restart`, **DB takes priority, env is the fallback**, contract §4.21) — read fresh at container-creation time and injected into the container env ⇒ after a DB change you must **restart/recreate the FDE container** for it to take effect (although this variable sits in group A of the ticket, when it takes effect is decided by the injection shape, so it is labelled restart like group B) | `16` |
| `ERIX_DELEGATE_ENABLED` | **(delegation P1, 2026-11-08)** Master switch for sub-runs (the `delegate` tool). **On by default** (the decision-maker flipped it on 2026-11-09): **unset / empty string ⇒ on**; an explicit value still counts as on only for the string `1` (writing `true` / `yes` switches it off instead — on a typo it had better be off). An explicit `0` ⇒ the tool face is byte-for-byte the same as today (not one byte more of those 2065 bytes of `DELEGATE_DEFINITION`), and agentd does not pre-create the three `<home>/delegation/` directories either. On ⇒ the worker assembles `createStationDelegation` before `runToolLoop` (a sub-run = **a second `runToolLoop` nested in the same process**, not a row of the `runs` table; see `docs/design/delegation-2026-11-08.md`). **Downstream fibre** same as `ERIX_MAX_ROUNDS` (compose → provisioner → container env), ⚠ the three sites must be changed together (`deploy/docker-compose.yml` / `portal/src/provisioner.js` / `ENV_KEY_ALLOW` in `deploy/fde-proxy/server.js`; the §8.70 same-type pitfall), criterion `portal/test/deploy-env-delegate.test.js` | `1` (on by default) |
| `ERIX_DELEGATE_MAX` | The per-FDE sub-run concurrency ceiling (**takes effect across processes**: the engine's quota-lease directory `<home>/delegation/leases` is shared per FDE, taking a slot = an exclusive publish via `link(2)`). If no slot can be taken it answers `capacity_full` outright and names the holder, **no queueing, no spinning**. Since **#677 P3 seventh batch** it is only a **fallback slot**: the real value lives in `runtime_settings.delegate.max` (changeable in the admin console, `applyMode=restart`, contract `docs/api/portal.md` §4.21) — the provisioner **reads it fresh once per FDE container it creates** and writes the effective value into that container's env (`resolveDelegateEnv`), so after saving in the admin console **the next newly created container** uses the new value (no portal restart needed), while **a container already running needs a rebuild to take effect** (it carries the env it was created with; this is not a hot change). Legal `1–8` (default `2`). ⚠ The env value must also pass the registry gates (an integer within `1..8`): `1e3` / `0` / `9` / `abc` fail the gates and count as not given ⇒ fall back to the default `2` plus a warn naming the key and this variable name, and the admin console reports `source` as `default`; the write side (PUT body) accepts any legal JSON number (`1e3` collapses to `1000`), only the string `"1e3"` is rejected. ⚠ **The clamp on the runner side (out-of-range values are clamped to the bound with a warn) is kept unchanged**: it is the last line of defence when “the container env was changed by hand / the image is older than portal”. ⚠ **Three sites changed together** still holds (compose → provisioner injection → fde-proxy `ENV_KEY_ALLOW`). Criteria `portal/test/runtime-settings.test.js` RS-64~RS-68, the live-three-legs cases ①~④ of `portal/test/deploy-env-delegate.test.js` (the injected value == the value read fresh from the registry) | `2` |
| `ERIX_DELEGATE_CHILD_ROUNDS` | The round budget of a sub-run (a child does not run the judge, so this is a hard ceiling rather than a soft gate). Since **#677 P3 seventh batch** it is only a **fallback slot**: the real value lives in `runtime_settings.delegate.child_rounds` (changeable in the admin console, `applyMode=restart`, contract §4.21) — read fresh at container-creation time and injected into the container env ⇒ **it only affects FDE containers created afterwards**, a container already running needs a rebuild to take effect. Legal `1–32` (default `8`); the env side likewise passes the registry gates (out of range / `1e3` count as not given ⇒ fall back to the default + a warn that names them, the two-sided `1e3` distinction as above). The runner-side clamp is kept unchanged. Criteria as above | `8` |
| `ERIX_DELEGATE_CHILD_TIMEOUT_MS` | The time budget of a sub-run (ms). Since **#677 P3 seventh batch** it is only a **fallback slot**: the real value lives in `runtime_settings.delegate.child_timeout_ms` (changeable in the admin console, `applyMode=restart`, contract §4.21) — read fresh at container-creation time and injected into the container env ⇒ **it only affects FDE containers created afterwards**, a container already running needs a rebuild to take effect. **The ceiling must be < 300000**: agentd's F6 watchdog defaults to 300s, and while a child run executes the parent worker refreshes `lastIpcAt` with `SHELL_LIVENESS.heartbeat` (`command: delegate:<childRunId>`, internally throttled to ≥15s); if the budget exceeds the watchdog while the heartbeat has not arrived, the parent worker is SIGKILLed and **the whole command is replayed** (the real-machine shape of issue #288). This reason is now also a **machine gate**: the upper bound of the registry's value range is `240000`, so the admin console cannot store an out-of-range value (the rejection message names the watchdog and #288). Legal `1000–240000` (default `240000`); the env side likewise passes the gates (a spelling like `1e3` is refused by env, accepted by the PUT body and regularised to `1000`). The runner-side clamp is kept unchanged. Criteria as above | `240000` |
| `ERIX_ARTIFACT_MAX_BYTES` | The cumulative cap on file content in the run's terminal-state artifact snapshot (bytes); beyond it the content is truncated and flagged via manifest.truncated. **Same name and same default on the runner side (collection) and on the portal side (storage validation)**, raised from 20MB to 100MB on 2026-09-24 | `104857600` (100MB) |
| `ERIX_ARTIFACT_CAPTURE_BUDGET_MS` | The packaging time budget of the artifact snapshot (ms): on timeout collection stops and the result is flagged truncated — a time budget is more fundamental than a byte count, sealing off the pain point of “a large artifact takes long to pack”. Since **#677 P3 eighth batch** it has been downgraded to a **fallback slot**: the real value lives in `runtime_settings.artifact.capture_budget_ms` (changeable in the admin console, `applyMode=restart`, **DB takes priority, env is the fallback**, contract §4.21) — read fresh at container-creation time and injected into the container env ⇒ after a DB change you must **restart/recreate the FDE container** for it to take effect | `60000` |
| `ERIX_SHELL_TIMEOUT_MS` | Default timeout of the agent shell tool (overridable per call by the `timeout_ms` argument). Since **#677 P3 eighth batch** it has been downgraded to a **fallback slot**: the real value lives in `runtime_settings.shell.timeout_ms` (changeable in the admin console, `applyMode=restart`, **DB takes priority, env is the fallback**, contract §4.21) — read fresh at container-creation time and injected into the container env ⇒ after a DB change you must **restart/recreate the FDE container** for it to take effect | `60000` |
| `ERIX_SHELL_MAX_TIMEOUT_MS` | The ceiling of the agent shell tool timeout (a single call exceeding the ceiling is clamped to it); the DEFAULT is automatically clamped to ≤ this value. Since **#677 P3 eighth batch** it has been downgraded to a **fallback slot**: the real value lives in `runtime_settings.shell.max_timeout_ms` (changeable in the admin console, `applyMode=restart`, **DB takes priority, env is the fallback**, contract §4.21) — read fresh at container-creation time and injected into the container env ⇒ after a DB change you must **restart/recreate the FDE container** for it to take effect | `600000` |
| `ERIX_SHELL_OUTPUT_MAX_BYTES` | The output truncation ceiling of the agent shell tool (bytes; it changes how much output the model can see). Since **#677 P3 eighth batch** it has been downgraded to a **fallback slot**: the real value lives in `runtime_settings.shell.output_max_bytes` (changeable in the admin console, `applyMode=restart`, **DB takes priority, env is the fallback**, contract §4.21) — read fresh at container-creation time and injected into the container env ⇒ after a DB change you must **restart/recreate the FDE container** for it to take effect | `32768` |
| `ERIX_FINAL_TEXT_TOOLCALL_MARKERS` | **(#557)** The **feature set** for a final text that “is actually a textualised tool call” (the recognition knob of #243): comma-separated, the whole string **replaces** the default, and `off` is an **explicit disable** (it warns, it is not silent). The **single source of truth** for the five default features is `DEFAULT_TOOLCALL_MARKERS` in `runner/lib/final-text-toolcall.js` ⇒ **the default part in compose is deliberately left empty** (copying a copy into the deployment side = a second ledger: the runner changes its default, the container still presses the old value). **The three sites of the downstream fibre change together** (the `station-portal` env of `deploy/docker-compose.yml` → `buildContainerConfig` in `portal/src/provisioner.js` → `ENV_KEY_ALLOW` in `deploy/fde-proxy/server.js`; missing the allow-list one means **it cannot get in**, not “no effect”). **Host unset ⇒ the container env does not even carry the key**; criterion `portal/test/deploy-env-delegate.test.js` (including the root-cause tombstone “the enumeration source must be the whole `runner/`”)| unset = use the five code defaults |
| `ERIX_SHELL_LIVENESS_MS` | **(new in issue #288)** The **keep-alive heartbeat interval** while a shell subprocess is executing (the `shell_liveness` IPC from worker to agentd). During shell-tool execution the engine side emits zero IPC, and agentd's F6 watchdog only looks at “is there any IPC” ⇒ it would kill a long command that is genuinely running (requeue = **the same command runs again**); this interval is that line of defence. Legal range `1000–60000`, and **everything outside the ceiling falls back to the default** (semantically >60s is simply not allowed); illegal values (garbage string / 0 / negative) likewise fall back to the default. **#579 has wired the three legs** (the clamping sits on the runner side in `parseIntEnv`; the pass-through chain neither changes the value nor judges early) | `30000` (30s) |
| `ERIX_AGENTD_WATCHDOG_MS` | The agentd F6 watchdog: the worker goes longer than this with no IPC at all → SIGKILL the whole group + release requeue. **It has a configuration relationship with `ERIX_SHELL_MAX_TIMEOUT_MS`, see the ⚠ note below**. **#579 has wired the three legs** (that configuration relationship is still guarded by the runner startup invariant; the pass-through chain does not change values) | `300000` (5min) |
| `ERIX_FILE_READ_MAX_BYTES` | The byte ceiling of a single `readFile` return of the agent (upstream erix-agent 0.18.0 bounded read, clamped 1024–4194304; issue #228 superseded the old fork's unlimited `readFileSync` after the move upstream). **This site does not inject it** (ticket D3 §3.2): it follows the upstream default, and changing the value only needs that variable added to the container env (the downstream fibre is the same as `ERIX_MAX_ROUNDS`), no image rebuild needed | `262144` (256KB, upstream default) |

> ⚠ **The configuration relationship between `ERIX_AGENTD_WATCHDOG_MS` and `ERIX_SHELL_MAX_TIMEOUT_MS` (issue #288, one thing you must know)**
>
> The default shape is exactly `300000 < 600000`: a shell command that is legal up to 10 minutes escapes being killed by the watchdog
> **entirely thanks to that one heartbeat, `ERIX_SHELL_LIVENESS_MS`** (during shell execution the worker sends `shell_liveness` every 30s,
> and any IPC naturally refreshes agentd's `lastIpcAt`). Therefore:
>
> - **It still kills by mistake when the heartbeat channel fails** (the worker is `SIGSTOP`ped, the IPC channel is dead, the event loop is jammed),
>   and the consequence is exactly the user-visible symptom of #288: the same command re-runs attempt after attempt, and in the end all that is left is one line, `attempts exhausted`.
> - agentd **compares the two values at startup**, and when `watchdogMs < shellMax` it logs one `warn` (naming both values + “relies on the shell heartbeat for keep-alive”);
>   the implementation is `runner/agentd.js:warnIfWatchdogBelowShellMax`. It **deliberately does not raise `watchdogMs` automatically**:
>   raising it also stretches the discovery time for “the worker really died” (the very reason the F6 watchdog exists), trading one hole for another.
>   To make the two naturally non-conflicting, choose one yourself: raise `ERIX_AGENTD_WATCHDOG_MS` to ≥ `ERIX_SHELL_MAX_TIMEOUT_MS` (cost: a dead worker is discovered more slowly),
>   or lower `ERIX_SHELL_MAX_TIMEOUT_MS` (cost: long builds / long tests are cut off early by the tool itself).
> - Both values are parsed by agentd from the same env (`runner/lib/shell-tools.js:resolveShellMaxTimeoutMs`, the same source as the worker),
>   so changing the value only needs the container env rebuilt, **no image rebuild needed**.

### 10.3 Backfill: portal-side environment variables (session auto-title, issue #88, registered 2026-09-25; revised the same day to agent-side generation)

> The variables below are read by the portal process (`portal/src/config.js`). The **2026-09-25 revision** (user decision) once moved title generation to the agent (worker) side (reported with `run_finished`, portal only stored it), but **#322 has dismantled that implementation and the producer is back in portal**: portal is the **only implementation point** of titles (`portal/src/session-title.js` → `title-llm.js` → `llm-chat.js`), the runner-side copy has been deleted, the title reported by `run_finished` is always an empty string (`internal.js` checks only the type, it does not consume the value), and the same thing no longer has two implementations; portal no longer takes the old road of “calling the relay on its own”. The variable names and the switch semantics are unchanged (unset or anything but `1` = off). ⚠ The delivery chain (the compose `station-portal` env → provisioner Env → FDE container env, the fde-proxy `ENV_KEY_ALLOW` allow list) today keeps only the historical role of “carrying the master switch under the same name to the worker”; it **no longer decides who generates the title**; and this section's second key `ERIX_SESSION_AUTO_TITLE_MIN_NEW` **is not in `ENV_KEY_ALLOW` and is not delivered to the worker** (portal-side evaluation only), and since **#677 P3 third batch** it is only a **fallback slot** (the real value lives in `runtime_settings.session.auto_title_min_new`, contract `docs/api/portal.md` §4.21, see the next row).

| Variable | Purpose | Default / example |
|---|---|---|
| `ERIX_SESSION_AUTO_TITLE` | The master switch for generating and automatically updating session titles (opened by issue #88; **since #322 the producer is back in portal**, the old sentence “generated on the worker side after `runToolLoop` returns and reported with `run_finished`” is void): after `finishRun` converges the terminal state, portal evaluates asynchronously via `scheduleAutoTitle()` (fire-and-forget, does not block the terminal-state response) → the debounce criterion `shouldRefreshTitle()` (the threshold N is the knob in the next row, stance in contract §4.21) → `title-llm.js` issues one lightweight non-streaming completion (input = the **last stretch of assistant text** of the session, truncated to 500 characters; for the ceiling and the timeout see `title-llm.js`) → stored behind the `title_source='auto'` guard → SSE `session_updated`; the failure/empty degradation chain: truncate the first user message → the cwd basename. A manually changed title (`title_source='manual'`) is not overwritten. **The “downstream fibre” no longer decides who generates** (this key is still in `ENV_KEY_ALLOW` and carried to the worker under the same name, but that worker-side copy has been dismantled) | `0` (unset or anything but `1` means off; `config.js:326` and the compose `${ERIX_SESSION_AUTO_TITLE:-0}` share one source), `1` = on |
| `ERIX_SESSION_AUTO_TITLE_MIN_NEW` | The debounce threshold N (rounds) for automatic title refresh: refresh only when ≥ N new user-message rounds have passed since the last automatic title update (or the topic-drift heuristic hits: ≥1 new round and zero overlap with the current title's keywords). ⚠ **That bypass is not constrained by N** (#710 LOW①): the upper bound `100` only means “the threshold can be set very high”, it is **not a hard disable** — `N=100` + only 1 new round + zero overlap ⇒ it still refreshes; to really switch it off set `ERIX_SESSION_AUTO_TITLE=0`. Used by the portal-side stored evaluation, not delivered to the worker. Since **#677 P3 third batch** it is only a **fallback slot**: the real value lives in `runtime_settings.session.auto_title_min_new` (changeable in the admin console, `applyMode=hot`, contract `docs/api/portal.md` §4.21) — `evaluateAutoTitle()` **reads it fresh on every evaluation**, so after saving in the admin console **the next evaluation uses the new value**, without rebuilding the container (with a 5s cache + invalidation after write). ⚠ **The env value must also pass the registry gates** (`parse`/`validate`: an integer within `1..100`; the default 3 shares one source across `config.js` / `session-title.js` and here) — values such as `1e2` / `2.5` / `0` / `101` that fail the gates are **treated as not given** ⇒ fall back to the default `3` plus a warn naming the key and this variable name, and the admin console reports `source` as `default` (criteria `runtime-settings.test.js` RS-41 / RS-46). The generic `intEnv` `Number()` semantics **no longer count** in this row. ⚠ **The two-sided nature of `1e2`**: everything above is the env-side stance; the write side (the JSON of the PUT body) accepts any legal JSON number, and `1e2` is accepted and regularised to `100` (the same stance as §4.21 and the write-side comment in `runtime-settings.js`). ⚠ **Not in compose**: the P5 anti-regression gate freezes `station-portal.environment` as “only allowed to shrink” ⇒ new knobs cannot enter compose (on a standard compose deployment editing this row has no effect; only the process env of a non-compose deployment path takes effect). Criteria `runtime-settings.test.js` RS-40~RS-48 (RS-48 = the §4.21 table and the registry agree cell by cell) | `3` |

### 10.4 补登：worker 侧 LLM provider 超时相（runner `lib/llm-timeouts.js`，issue #261，2026-10-12 登记）

> 以下四个变量由 FDE 容器内 **worker** 进程读取（`runner/lib/llm-timeouts.js`，`createOpenAIProvider({ timeouts })`），
> 不经 compose 插值。**立案依据**（issue #261 + R-2 演练实测）：worker 此前不传任何超时 ⇒ 引擎 erix-agent 0.18.0
> 走 legacy 模式，`legacyDeadline = startedAt + 120000` 是一条**从请求发起就定死的绝对线**（流式有 chunk 回流也不重置），
> 重型轮子（8-10K 输出 ≈ 100-130s）必撞 ⇒ run 整条 `failed`、`termination.detail="request timed out"`。
> **真正的修法不是把 120000 换大**：只要传了**任一**显式相超时，引擎就置 `hasExplicitPhase=true` ⇒
> `legacyTimeoutMs=undefined` ⇒ 那条绝对死线整体消失，改由下面三相分别计时。

| 变量 | 用途 | 默认 / 示例 |
|---|---|---|
| `ERIX_LLM_TIMEOUT_FIRST_BYTE_MS` | **首字节前**的静默上限（用户语义：超过 N 秒没返回才算超时）。发请求后迟迟拿不到第一个字节即 `firstByte timed out` | `240000`（240s，真超时） |
| `ERIX_LLM_TIMEOUT_STREAM_IDLE_MS` | 见到首字节后**相邻两个 chunk 之间**的静默上限——**每来一个 chunk 重新计时**（有返回就不算超时），所以长推理 / 慢生成不会被误杀 | `180000`（180s，真超时） |
| `ERIX_LLM_TIMEOUT_STREAM_TOTAL_MS` | 一条流的**总时长**上限。默认值是 `2147483647`（=2^31-1 ms ≈24.85 天），语义是**「事实关闭总闸 + 溢出安全」，不是一个超时值**（陷阱说明见下方注） | `2147483647` |
| `ERIX_LLM_TIMEOUT_REQUEST_MS` | 只兜**非流式**路径（会话标题生成等）的整请求上限，防悬挂；流式路径不受它约束（三相各管各的） | `300000`（300s） |

> **解析口径**（`runner/lib/llm-timeouts.js`）：未设置 / 空串 → 静默取默认；合法 = 有限且 ≥1 的毫秒数；
> 超上限钳到 `2147483647`；其余非法值（`0` / 负数 / `NaN` / 垃圾串 / **`Infinity`**）**回落默认 + `console.warn` 一次**，
> 绝不抛错炸 run。**为什么 `streamTotalTimeoutMs` 只能写 `2147483647`**（引擎 0.18.0 源码 + 实测取证，钉在 `runner/test/llm-timeouts.test.js` ③）：
> 引擎对这一相**没有「显式关闭」的值**——`undefined`/`null` 回落引擎默认 `300000`（重型轮子照样被杀）；
> `0`/`false` 原样透传后经 `Math.max(0, …)` 变成 `setTimeout(fn, 0)` ⇒ **流一开跑就被杀**（实测 3ms）；
> `Infinity` 也原样透传，而非流式路径把它直接交给 Node `setTimeout` ⇒ 溢出 `TimeoutOverflowWarning` 钳成 **1ms** ⇒ **立刻 `request timed out`**（实测 7ms，与本单要修的症状同形）。
> `2147483647` 是 `setTimeout` 不溢出的最大 delay，因此是唯一两条路都安全的「不设总闸」写法——**别改成 `Infinity`**。
>
> **下发链路现状**（本单未动 `deploy/`）：这四个名字目前**不在** `deploy/fde-proxy/server.js` 的 `ENV_KEY_ALLOW` 白名单里，
> 也未进 `portal/src/provisioner.js` 的 Env 下行集，所以现在只能靠**容器创建时直接注入**（或进容器改 env 后重建）生效；
> 要像 `ERIX_MAX_ROUNDS` 那样走「portal env → provisioner → 容器 env」的光纤，需后续单登记两处（改值本身无需重建镜像）。

### 10.5 补登：portal 侧环境变量（宿主资源监控，issue #650，2026-11-17 登记）

> 以下四个旋钮全部由 portal 进程读取（`portal/src/config.js` 的 `systemMetricsSettings()`，汇成 `config.systemMetrics`），
> **不上 DB 单行表**。为何不走 `upload_settings` 那种「DB 优先 env」：这四项都是「装好就不动」的运维参数，
> 而 e2e 栈必须能在**初始化前**用 env 关掉（DB 层做不到：栈起来时 DB 里还没有配置行）。
> 三个解析器各自的口径（全部有单测）：`strictBoolEnv` **只认 `0`/`1`**、`clampedIntEnv` **区间内才采纳否则回落默认**、
> `csvListEnv` trim→去空→**去重**。改值都只需**重建/重启 portal 容器 env，无需重建镜像**；操作口径见 `docs/ops/system-metrics.md`。

| 变量 | 用途 | 默认 / 示例 |
|---|---|---|
| `SYSTEM_METRICS_ENABLED` | 采样器总开关，兼**应急刹车**（issue #650）：`1` 开（默认）、`0` 关——关掉后 `startMetricsSampler` **不建定时器**（既不读 `/proc` 也不写库），而 `GET /api/admin/system/metrics` 仍返 `200` 且 `latest: null`（不是 500），管理台「系统」页据此显示「采样已关闭」。**只认严格 `0`/`1`**：`false`/`no`/带空格这类拼写错误会 `console.warn` 后**按默认（开）**处理——为什么不像 `MIGRATE_ON_START !== '0'` 那样「除 0 外都算开」：那种写法把拼错当成「开」，而应急刹车最坑的失败就是「运维以为关了、实际没关」 | `1` |
| `SYSTEM_METRICS_INTERVAL_SECONDS` | 采样拍频（秒），**写入成本与曲线粒度的唯一旋钮**：5s 是最小可用粒度（低于它写放大开始咬人），300s 以上曲线已经不够看。**合法区间 5–300**；越界/非整数 ⇒ `console.warn` + **回落默认 30**（而不是夹到边界：`3` 想写 `30` 时默默夹成 5 会让写入频率与运维意图差 6 倍而没人知道） | `30` |
| `SYSTEM_METRICS_RETENTION_DAYS` | 历史保留天数：清理挂在 reaper 的**小时级**清理槽上（`internal.js`，一小时一个事务，不单开循环），且 `ENABLED=0` 时**照清**（采样停了旧行还得缩）。**合法区间 1–365**，越界同样回落默认 + warn。生效口径同时决两个读数：API 响应的 `retentionDays` 字段与 `series` 的 `30d` 档能拉到多远 | `30` |
| `SYSTEM_METRICS_DISK_PATHS` | 要监控的**容器内**路径，逗号分隔（如 `/,/srv/erix`）。解析：trim → 去空 → **去重**（同一路径写两遍会在配置面就重掉，否则面板「已监控 N 个文件系统」的 N 与 env 写的条数对不上）；全空 ⇒ 回落 `[/]`。⚠ 容器看不见宿主挂载表：这里写的必须是 **portal 容器内真实存在**的路径——**加盘 = `deploy/docker-compose.yml` 加一行 ro bind mount + 本变量加一条，同一次改动** | `/` |

> **下发链路现状**（本单未动 `deploy/`）：这四个名字目前**不在** `deploy/docker-compose.yml` 的 `station-portal` env 里，
> 也不在 fde-proxy `ENV_KEY_ALLOW` / provisioner 的 Env 下行集里——它们只作用于 **portal 进程自身**，不需要下发 FDE。
> 要改值：在 compose 里给 `station-portal` 加 env（或 `.env`）后重建 portal 容器；未设置时全部走上表的默认值。

### 10.6 补登：`deploy/docker-compose.yml` 在插值、本文此前未登记的 14 个键（#777 批 D1，261128 现验）

> **现验判据**（词边界，不是子串——`grep -c PORTAL_IMAGE` 会把 `STATION_PORTAL_IMAGE` 一起算）：
> ```sh
> grep -ohE '\$\{[A-Z0-9_]+' deploy/docker-compose.yml | sed 's/\${//' | sort -u   # ⇒ 89 个（含一个 `VAR`，那是注释里 `${VAR:?}` 的叙述噪声，不是真旋钮）
> while read -r k; do grep -qoE "(^|[^A-Z0-9_])${k}([^A-Z0-9_]|$)" docs/env.md || echo "$k"; done < 上面那份清单   # ⇒ 14 个
> ```
> **不是一律补成「宿主旋钮」**：类 A/C/D 是宿主该管的（A 只在并行隔离栈才需要动），**类 B 根本不是部署旋钮**
> ——它是镜像构建期入参。每类都写「谁读它 / 改了会怎样 / 是不是宿主该管」。

**类 A：容器名（5 个，宿主该管，但**只在并行隔离栈**才需要动）**

`STATION_DB_NAME` / `STATION_PORTAL_NAME` / `STATION_EDGE_NAME` / `STATION_LITELLM_NAME` / `STATION_DOCKER_PROXY_NAME`：compose 各服务的 `container_name:` 插值位（判据：compose `:17` `:62` `:116` `:342` `:388`），**缺省值就是 §本文其它处写的实名**（`station-db` 等）。

- **谁读它**：只有 Docker（命名）与「按容器名找人」的运维/e2e 命令。portal **不读**——它找 FDE 容器只从 DB（`containers.container_name`，AGENTS §5）。
- **改了会怎样**：服务间 DNS **不受影响**（`backend` 网络里解析的是 compose **服务名**，如 portal 的 `DATABASE_URL` 指 `station-db:5432`），但按容器名找人的脚本会失配——`portal/integration/lib/isolated-env.mjs:33-35`（`:33` 是 portal 容器名、`:35` 是 edge 容器名，别只引 `:33`） 就把 `station-portal` / `station-edge` 当**硬编码缺省**。
- **为什么欠着**：隔离栈并行跑时要换名（同名 `container_name` 冲突），这层需求只出现在 e2e，所以从未进本表。

**类 B：镜像构建期入参（3 个，**不是部署旋钮**，是构建/发布流水线该管）**

`STATION_VERSION` / `STATION_REVISION` / `STATION_BUILD_DATE`：只出现在 compose 的 `station-portal.build.args`（compose `:128-130`，FDE 镜像同名 ARG 在 `runner/Dockerfile`），写进镜像内 `build-info.json` 的 `revision` / `built_at` 与 OCI label。

- **谁读它**：镜像构建（`portal/Dockerfile` / `runner/Dockerfile` 末尾那一层）；运行时读的是**镜像内那个文件**（`portal/src/version-info.js` → `readBuildInfo()`），不是这三个 env。
- **不改会怎样**：`revision`/`built_at` 就是 `unknown`——**不是烘进假版本**，CI 的 portal/FDE tripwire 会当场红（`ci.yml` 的 build-info 步骤、`scripts/check-build-info.mjs`）。
- **口径**：本表不写死取值（版本真相在 `package.json` 与 git 修订）；**部署期不该动它们**，动它们的是构建命令（`ci-release.md` §3/§7）。

`STATION_SKILLS_DIR`（#946 阶段②语义变更，**不是** deploy 旋钮）：FDE 镜像内的 **runner worker** 读它（`runner/worker.js`），portal 从不读 ⇒ env-legs 口径下登记为例外（`deploy/env-legs-exceptions.json`）、不在 deploy 声明面。**旧语义**是「镜像内置的 bundled 技能目录」（`/opt/erix/skills`，镜像 `COPY skills` 烘进去）；**#946 起镜像不再 `COPY skills`，它改成「平台技能只读快照的挂载根」**，默认 `/run/erix/skills`（`platform/skills` ro bind 的容器固定目标）。worker 从 `<STATION_SKILLS_DIR>/active.json` 解析当前快照，把 `skillsDir` 指到 `<root>/snapshots/<active>`——一旦传 `skillsDir`，loader 就**只认那一个目录**（`~/.erix/skills` 与 `<cwd>/.erix/skills` 两条用户通道随之关闭）。机制/回滚见 `design/skill-snapshot-2026-11-29.md`。

**类 C：portal / FDE 实例的运行时属性（3 个，宿主该管）**

| 变量 | 语义 | 谁读它（现读判据） | 不改 / 改错的代价 |
|---|---|---|---|
| `STATION_STACK_ID` | **栈所有权标签**：portal 给自建的 FDE 容器/网络打 `station.stack=<id>`，孤儿清扫只清本栈（compose `:179-180`，缺省 `default`） | `portal/src/config.js:383`（`env.STATION_STACK_ID \|\| 'default'`） | 并行隔离栈不设 ⇒ 两套栈互删对方的 FDE 容器/网络（注释里点名的 `station-e2e-*` 就是这族事故） |
| `ERIX_MCP_CONFIG_TIMEOUT_MS` | FDE 容器内 **MCP 配置读取超时**（毫秒）；portal 在 provisioner 里把它拼进下行的容器 env，worker 侧读取 | 下发：`portal/src/provisioner.js:291`；消费：`runner/worker.js:134`（`?? 10_000`） | 设太小 ⇒ MCP 配置读不到就回落；本变量只影响容器内 agent 启动，不影响 portal 本体。自 **#677 P3 第八批** 起降为**兜底位**：真值在 `runtime_settings.mcp.config_timeout_ms`（管理台可改，`applyMode=restart`，**DB 优先 env 兜底**，契约 §4.21）——建容器时现读注入容器 env ⇒ 改 DB 后须**重启/重建 FDE 容器**才生效 |
| `TRAEFIK_SECURE_ENTRYPOINT` | 用户面（工作台 + 预览 host）是否**同时挂 `websecure` + tls**；缺省空 = 不挂（compose `:199`） | `portal/src/config.js:359` → `portal/src/routes.js` 的路由生成 | 留空 ⇒ 用户面只挂 `web`（老部署 `routes.yml` 字节不变）；设成 `websecure` 才出 https 路由——**填了但 traefik.yml 里没那个 entryPoint 会生成挂不上路由的路由**，改之前先核 `deploy/traefik/traefik.yml` |

**类 D：宿主路径（3 个，宿主该管）**

| 变量 | 语义 | 现读判据 | 代价 / 口径 |
|---|---|---|---|
| `STATION_DB_DIR` | `station-db` 数据目录的**宿主 bind source**（缺省 `/docker/station-db`） | compose `:35`；隔离 e2e 硬要求：`portal/integration/lib/isolated-env.mjs:205-211`（**缺省即抛**，不再回退共享目录） | ⚠ 沿用缺省去跑并行隔离栈 ⇒ 两个 `station-db` 抢同一份宿主数据目录（#226 取证）；`ci-release.md` §6 已把「`STATION_DB_DIR` 必须在临时目录」列进 e2e 前置。本文此前只在 §10 写过台账名 `DB_DATA_DIR`（⇒ §10.7） |
| `TRAEFIK_STATIC_HOST` | 整体**替换** Traefik 静态配置文件（缺省 `./traefik/traefik.yml`） | compose `:410`（注释 `:400` 记了为什么不能走 CLI 覆盖：v3 带 `--configFile` 时文件里的 entryPoints 压过 CLI） | 并行隔离栈靠它换一份只改入口端口的静态文件；填错 ⇒ 边缘直接起不来 |
| `ERIX_ARTIFACTS_ROOT_HOST` | run 终态产物卷的**宿主侧**路径（容器内路径是 `ERIX_ARTIFACTS_ROOT`，赋值在 compose `:194`——`:193` 只是它上面的注释行；宿主挂载源在 `:165`） | compose `:165`；契约 [`design/deploy-contract.md`](design/deploy-contract.md) §2.2 已登（本表此前漏了宿主侧这一半） | 与 `ERIX_USERSPACE_ROOT_HOST` 同族：改宿主路径不动容器内路径；产物丢失面 = 该目录被清 |

### 10.7 台账名 vs 实现名：两类必须分开讲（#777 批 D2，261128 现验）

> 本表自称「deploy 变量一览（验收锚点）」，但里面**混着两类从来不是环境变量的台账名**：一类是文档自己起的名字（实现里没人读），一类是设计写了、实现没落地的旋钮。
> 两类都**不删条目**（它们是台账），但必须标清「谁读它」，否则运维照本表填 `deploy/.env` 会填出一行空气。
> 下面的计数全部用词边界（`grep -rw`），判定口径同 §10.6 判据。

**类 I：文档台账名——实现里没有同名变量（不是「改过名」，是从来没这个 env）**

| 本文用的名字 | 词边界实测：compose / 代码命中 | 实现真正用的名字 |
|---|---|---|
| `USER_SPACE_ROOT`（本文 §6 / §9 / §10 多处；条数别抄本行，`grep -cw USER_SPACE_ROOT docs/env.md` 现读） | compose **0** / 代码 **0** | 容器内路径：`ERIX_USERSPACE_ROOT`（`portal/src/config.js:331` 读，compose 以固定值写死）；宿主侧路径：`ERIX_USERSPACE_ROOT_HOST`（compose 插值 4 处）。⇒ 三个名字是**三层**（文档台账 / 容器内 / 宿主侧），不是新旧名 |
| `DATA_ROOT`（本文 §6 / §9 / §10 多处；同上，现读） | compose **0** / 代码 **0** | 没有同名 env：各条 bind source 各自一根（pg = `STATION_DB_DIR`，边缘 = `TRAEFIK_STATIC_HOST` / `TRAEFIK_DYNAMIC_DIR_HOST`）。`DATA_ROOT` 只是**布局约定**（`<DATA_ROOT>/<名称>/`） |
| `DB_DATA_DIR`（本文 §10 + 本小节多处） | compose **0** / 代码 **0** | `STATION_DB_DIR`（⇒ §10.6 类 D）——这一格此前是「文档起了个名，实现用了另一个名字」，不是「已改名」 |
| `TRAEFIK_CONFIG_DIR`（§10 一行） | compose **0** / traefik.yml **0** / 代码 **0** | 无同名 env ⇒ **分类归类 II**（静态配置实挂 `${TRAEFIK_STATIC_HOST}`，见下表）；本行只登记「文档里出现过这个名字」 |

**类 II：设计已写、实现未落地（部署面台账，不许当成现状）**

| 项 | 本文位置 | 现验判据（命令） | 现状 |
|---|---|---|---|
| ACME / DNS-01 自动签发（`ACME_EMAIL`、`DNS_PROVIDER` + API token） | §2、§10、附录 A | `grep -n "certificatesResolvers\|acme" deploy/traefik/traefik.yml deploy/docker-compose.yml` ⇒ 只有 compose `:413` 那句「开发期无 acme.json」的注释 | ❌ **未落地**：本仓没有 `certificatesResolvers` 段，已落地的只有「证书由运维手放 + portal `tlsassets` 物化 `dynamic/tls.yml`」（§2 的 2026-11-05 修订已记，本行只补判据） |
| 分层防火墙（`FIREWALL_ENABLED`、`FIREWALL_RULES_PATH`/`rules.v4`） | §5.3、§10 | `grep -rn "firewall\|rules\.v4\|nft" deploy/docker-compose.yml deploy/traefik/traefik.yml portal/src runner` ⇒ **0 命中** | ❌ **未落地**：§5.3 是**模型**（规则怎么生成），仓库里既没有写 `rules.v4` 的代码，compose 也没挂 `firewall/` 目录；deploy-contract §2.2 的 portal 卷 ③ 也标着「接入防火墙时启用」⇒ 部署时要按 §5.3 手工落规则，平台不会替你落 |

| Traefik 静态配置目录可换（`TRAEFIK_CONFIG_DIR`） | §10 | `grep -rn "TRAEFIK_CONFIG_DIR" deploy portal runner` ⇒ **0** | **未落地**：静态配置是**单文件** bind（`${TRAEFIK_STATIC_HOST:-./traefik/traefik.yml}` → `/etc/traefik/traefik.yml`），不是「目录可换」 |
> 两类的共同纪律：**条目留着**（它们是「欠的账」，删了就等于账没了），但**取值列不许写成已落地的事实**；要推进就另单做，不许拿「本表已有这一行」当现状。

---

### 10.2.1 地基常量：这些**不是**旋钮

`deploy/env-legs-exceptions.json` 里有 11 条看起来「宿主设了投不进」的 env。它们**不是待修的缺口**，而是实现时定下的**地基**：名字一旦与镜像里的用户、卷的属主、bind 的目标、容器名/网络名咬合上，改动就不是「投一个 env」，而是**手工同步一整套相互咬合的东西**——漏一处就变成静默错配。

| 族 | 条目 | 为什么不可投 |
|---|---|---|
| **B（7 条）** | `FDE_CONTAINER_USER` / `FDE_HOME` / `FDE_WORKER_UID` / `FDE_WORKER_GID` / `ERIX_WORKER_UID` / `ERIX_WORKER_GID` / `STATION_SKILLS_DIR` | 决定容器内**用户身份、HOME、UID/GID、平台技能挂载根**。这些常量烘在镜像里（`/etc/passwd`、`entrypoint.sh` 的 `setpriv` 字面量），并与 portal 侧的 bind 目标、卷属主、jail 白名单**交叉钉死**。 |
| **C（4 条）** | `ERIX_STATION_TOKEN` / `ERIX_FDE_NAME` / `ERIX_STATION_BASE_URL` / `ERIX_AGENT_VERSION` | **实例属性**：每个 FDE 一份，由 provisioner 在建容器时注入。compose 是部署级常量表，写进去等于「所有 FDE 共用一份」，与语义相反。 |

**真要改一条 B 族常量，必须同批改完这五处（并重建全部 FDE 容器）**：

1. `runner/Dockerfile` 的 `/etc/passwd` 三用户（erix 1000 / erix-agentd 1001 / erix-worker 1002，同 GID 1000）；
2. `runner/entrypoint.sh` 的 `setpriv --reuid/--regid` **字面量**与 bounding set（drop 之后**没有 CAP_CHOWN**）；
3. `portal/shared/jail-mounts.js` 的 bind 目标（`/home/<homeUser>`、`platform/skills` → `/run/erix/skills`）；
4. `portal/src/provisioner.js` 的 `homeUser`、卷 chown（`fdeUid/fdeGid`）与 Env 注入；
5. 把形状写死的测试（`portal/test/fde-proxy.test.js` 的 bind 形状、`portal/test/provisioner.test.js`、`portal/test/deploy-env-delegate.test.js`）。

**漏一处的典型症状**：worker 写 `~/projects` **EPERM**（卷属主与新 UID 不一致，且 agentd 已 drop 掉 CAP_CHOWN）；或 agent 的 `~` 指向没有 bind 的镜像层目录 ⇒ **数据随容器销毁而丢**。


## 11. P1 运行时参数表（超时 / 背压 / 时间权威 / 日志）

> 本节是 **P1 运行时契约**的取值锚点：把散落在规格 / runner-integration / topology 里的超时与资源参数收敛到一处，并补上「DB 超时 / 时间权威 / 日志轮转」三块此前缺失的运行时事实。**配置来源**指向实现时读取的环境变量或服务参数；实现未到位的参数按「当前倾向」取值并标注 `⚠️ 待决策者确认`。

### 11.1 超时 / 心跳 / 租约 / 背压参数

| 参数 | 默认值 | 单位 | 上限 | 配置来源 | 超时/错误表现 | 监控指标 |
|---|---|---|---|---|---|---|
| SSE（portal→浏览器）路由 read/write timeout | ≥ 300 | s | 无（长连接） | Traefik 动态配置（portal reconciler 生成；topology §6 第 10 条「路由 read/write timeout ≥ 5min；SSE 禁缓冲」） | 断连 → 浏览器 `EventSource` 按 `retry: 3000` 自动重连 + `Last-Event-ID` 补发 | SSE 连接数、断线重连率、补发事件数 |
| SSE（portal→浏览器）心跳注释行 | 15 | s | — | portal（portal.md §5.1 `: ping`） | 连续 3 个周期无心跳 → 客户端判死重连 | 心跳丢失数 |
| SSE（agentd→portal `/api/internal/stream`）重连退避 | 1→2→5→10→30 封顶 | s | 30 | agentd（runner §4.3/§4.5） | 断开按指数退避重连 | agentd 下行健康、重连次数 |
| claim 长轮询 `hold_ms` | 30 | s | **30（硬上限）** | agentd 请求参数（runner §4.2 U1） | hold 超时无任务 → `204`，agentd 立即再 claim | claim 空转率、hold 命中率 |
| 租约 `lease` | 90 | s | — | portal（schema.sql `run_queue` 认领 SQL，`now()+interval '90 seconds'`） | 到期未续 → 允许 re-claim（旧写 `lease_lost`） | lease 过期/易主次数 |
| 心跳间隔 / 判死阈值 | 15 / 45 | s | — | agentd（runner §4.2 U4） | 连续 3 次丢失（45s）→ `containers.status` 视 `exited` | `containers.last_heartbeat` 延迟、判死次数 |
| 审批轮询兜底 / 审批超时 | 5 / 600 | s | — | agentd（runner §10.1） | 10min 无决定 → 按 denied 继续；审批单由 portal reaper 打 `expired`（权威审计态，portal.md §9.12/model.md） | 审批 pending 时长、超时数 |
| store adapter **账本写**重试 | 3 次（1s→2s→5s） | 次 / s | 3 | worker（runner §9.2） | 耗尽 → `persistence_failed` → run 终局（⚠ 旧称「checkpoint 重试 / `checkpoint_failed`」：run snapshot 随 erix-agent 0.33.0 + 本站 #640 退役，`checkpoint_failed` 只在旧档案里还可能是这个终局） | 账本写重试率、`persistence_failed` 数 |
| 事件批量窗口 | 250ms 或 2KB 先到 | ms / KB | 单批 200 条 / 256KB | agentd（runner §7.2） | — | 批次大小、批间隔、端到端延迟 |
| 背压（worker / agentd 内存队列） | 10000 条/4MB；20000 条/8MB | 条 / MB | 见左 | worker / agentd（runner §7.4） | 超限落 spool；spool 也满 → run `spool_full` | 队列深度、spool 用量 |
| spool 配额 | 每 run 256MB / 每容器 1GB | MB | 见左 | agentd（runner §7.5） | 写满 → 事件不静默丢，显式 `spool_full` run 失败 | spool 磁盘占用 |
| agentd 并发 `capacity` | 4 | run | 4 | agentd claim 上报（runner §13） | portal 不超发 | 并发 run 数 |
| portal HTTP 慢客户端防护 | 请求头 10s / 请求体 30s / keep-alive 60s | s | — | portal 服务器配置（技术栈 Q7 ⚠️，语义与栈无关） | 超时断连；连接数超限 → 排队 / `503` | 慢客户端断开数 |
| portal 最大并发连接数 | 1024 | 连接 | — | portal 服务器配置 | 超限排队或 `503 rate_limited` | 峰值连接数 |

> 上表中带 `⚠️` 语义的参数（capacity、背压阈值、spool 配额等）沿用 runner-integration.md §15 的当前倾向取值，**未新造数值**；实现前由决策者按 §9/runbook 复核。

### 11.2 DB 运行时参数（连接池 / statement / lock 超时）

> 中心 DB 是全平台单点（规格 §14）；以下参数是「DB 抖动不把慢查询/死锁放大成平台级故障」的 P1 基线。**DB 侧**参数以 `station_portal` 运行时角色（model.md §3）在 `ALTER ROLE ... SET` 或每连接 `SET` 下发；**portal 侧**连接池参数在 portal 配置下发。

| 参数 | 默认值 | 单位 | 上限 | 配置来源 | 超时/错误表现 | 监控指标 |
|---|---|---|---|---|---|---|
| portal → DB 连接池大小 | 20 | 连接 | 与 DB `max_connections` 匹配（默认 100，预留运维连接） | portal 配置 | 池耗尽 → 等待队列 / 请求 `503`；internal 通道 5xx 由 agentd 无限退避重试兜底（runner §4.5） | 池使用率、等待时长 |
| DB `statement_timeout` | 30 | s | — | `ALTER ROLE station_portal SET statement_timeout`（或每连接） | 超时 → `57014 query_canceled` → 该事务失败回滚 → portal `5xx`（可重试） | 慢查询数、被取消查询数 |
| DB `lock_timeout` | 10 | s | — | 同上 | 等锁超时 → `55P03 lock_not_available` → 事务回滚（不阻塞死等） | 锁等待次数、锁等待时长 |
| DB `idle_in_transaction_session_timeout` | 60 | s | — | 同上 | 超时 → 会话被终止（`25P03` / 连接断开）→ 应用层重试 | 空闲事务会话数、被终止会话数 |
| DB `max_connections` | 100 | 连接 | 按内存/规模评估 | postgres 容器参数（`postgresql.conf` / command） | 超限 → 新连接拒绝（`53300 too_many_connections`） | 连接数 / 上限 |

### 11.3 时间权威来源（统一口径）

- **所有平台时间戳一律 UTC**（ISO 8601 `…Z`；schema.sql 全部 `timestamptz`，portal.md §0）。
- **权威时钟 = DB `now()`**（station-db 的 PostgreSQL 时钟）：portal 落库的 `seq` 分配、`created_at` / `lease_until` / `released_at` / `claimed_at` 等一律以 DB `now()`（`DEFAULT now()` 已落 schema.sql）为准；租约、reaper、对账、记账（`day` 按 UTC 日历日）全部以 DB 时钟为准。
- **worker/agentd 上报的事件 `ts` 仅作展示**：它记录「事件在容器内产生的时刻」，**不参与** seq 排序、租约判定、reaper、对账。权威时序恒为 DB 侧 `now()` 分配的 `seq` / 时间列。
- **时钟漂移对账**：reconciler/定时任务比对「宿主时钟 ↔ DB 时钟 ↔ 容器上报 `ts`」的漂移，超阈值（如 30s）告警（告警通道为 P2 延后事项，但状态落库可查）。

### 11.4 日志位置与轮转

| 组件 | 位置 | 轮转 |
|---|---|---|
| portal | `docker logs station-portal`（json-file driver） | docker json-file `max-size` + `max-file`（如 `10m` / `3`） |
| station-db | `docker logs station-db`（postgres 默认 stderr） | 同上 |
| Traefik | access log → `/docker/station-edge/logs/`（文件）+ 容器 stdout | 文件由 host `logrotate` 轮转（`daily` + `compress` + `rotate 7`）；stdout 由 docker json-file |
| socket-proxy | `docker logs station-docker-proxy` | json-file `max-size`/`max-file` |
| FDE 容器（agentd/worker） | `docker logs fde-<name>`（agentd 单行 JSON 统一输出，runner §14） | 同上 |
| 排障真相 | 事件/工具调用/judge/审批/用量/审计在 DB（原理三），日志只是**原始**记录、**不作审计依据**（topology §5.2） | — |

> 日志轮转的 `max-size`/`max-file` 与 `logrotate` 周期为运维约定（⚠️ 待决策者确认具体数值）；本文只定「位置 + 必须轮转 + 日志≠审计」三点，不虚构轮转数值。docker daemon 级 `log-driver`/`log-opts` 由 `deploy/` 的 daemon.json 或 compose `logging:` 段设置（deploy-contract.md §2）。

---

## 附录 A：⚠️ 待决策者确认清单（设计侧）

> 设计侧问题：与环境无关，需要决策者拍板；不定则对应 deploy 变量无法最终定值。

| # | 事项 | 当前倾向 | 阻塞 |
|---|---|---|---|
| 1 | base domain = `erix.vip` | 与内网 Gitea 主机名同域（主机名见冷层）| deploy 变量 |
| 2 | 证书 = Let's Encrypt DNS-01（🕓 部署期事项，P1 开发不需要） | 需 erix.vip zone 可 API 操作；否则内部 CA | P1 TLS（部署期；开发期自签/http，见 §0） |
| 3 | 平台 VPN-only（🕓 部署期事项，P1 开发不需要） | 是 | 安全模型（部署期） |
| 4 | 出口无强制正向代理 | 按「无」设计；若有，影响安全团队 egress 策略的落地方式与 LLM 网关上游连通性（§3） | 部署前确认 |
| 4a | （已移出本清单）出口管控不再是设计侧待确认项：已定外部依赖（安全团队），作为部署前置条件见 §9 第 14 项（issue #3） | — | — |
| 5 | 端口冲突时的处理方案选择（若目标环境 443 被占用）（🕓 部署期事项，P1 开发不需要） | 方案 1（迁移占用者）；过渡期方案 2（8443），见 §5.1 | 部署前检查项，**非设计硬阻塞** |
| 6 | SSO provider 事实（issuer/client；**role 不从 claim 同步**） | P1 先本地账号 + TOTP | P2 前必须确认 |
| 7 | ACME_EMAIL / DNS provider token | 决策者提供 | deploy 变量 |

## 附录 B：⚠️ 目标环境待探测清单（环境侧）

> 环境侧问题：答案因目标环境而异，必须在目标环境上实测（命令见 §9）；参考实例 A 的实测值（§8）只是示例。
>
> 🕓 第 1、4 项为**部署期事项（P1 开发不需要）**，开发期按 §0 执行即可（决策者 2026-09，issue #3 评论）。

| # | 事项 | 探测方式 | 对应参数 |
|---|---|---|---|
| 1 | ingress 端口（80/443）可用性（🕓 部署期事项） | §9 第 6 项 | `TRAEFIK_WEB_PORT` / `TRAEFIK_WEBSECURE_PORT` |
| 2 | Docker / Portainer 版本与存在性 | §9 第 1、8 项 | §7 |
| 3 | CPU / 内存 / 磁盘资源 | §9 第 3~5 项 | §7 容量评估 |
| 4 | 内网 DNS 泛解析支持（🕓 部署期事项） | §9 第 10 项 | §1 DNS 泛解析 |
| 5 | 出口是否存在强制正向代理 | §9 第 12 项 | §3 正向代理 |
| 6 | `DATA_ROOT` / `USER_SPACE_ROOT` 路径可写 | §9 第 5、13 项 | §6 路径 |
