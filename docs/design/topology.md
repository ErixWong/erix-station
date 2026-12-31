# H-B Network & Access Topology (topology.md)

> **Language:** English · [简体中文](topology.zh.md)

> Status: **final (the decision-maker confirmed the H-B plan in 2026-09)**
> Basis: the two final comments on GitHub issue #5 —— [comment 1 "H-B final"](https://github.com/ErixWong/erix-station/issues/5) (topology, networking/IP allocation, the full request chain, the storage strategy, the decision record) and [comment 2 "measured evidence · hardening checklist · reconciler duties · blast radius"](https://github.com/ErixWong/erix-station/issues/5) (9 items of measured evidence, 10 hardening items, reconciler duties, blast radius and landing order). Both comments are finals confirmed by the decision-maker; this document **only carries them and does not change** their decisions.
>
> **This document is the single source of truth for the H-B network and access topology**: the topology structure, network/IP allocation, the full chains L1–L10, the routing model, the hardening checklist, the connectivity matrix, reconciler duties, the streaming and storage strategy, the measured evidence, all of it defers to this document.
>
> **Relationship to the existing documents (aligned, re-checked by the 2026-09-16 audit)**: the specifications [`fde-platform.md`](fde-platform.md) §3/§5/§6.4/§10.3/§11/§12.3/§14, [`runner-integration.md`](runner-integration.md) §4/§10/§11 and [`../env.md`](../env.md) §5/§6 have all been revised to follow this document (the old descriptions are gone: the `edge`/`control` topology, the internal API bypassing Traefik, portal not published, an LLM key file placed inside the container); any leftover conflict **defers to this document**.
>
> **issue #117 phase 2 update**: the H-B network trust boundaries are unchanged; it replaces the 2026-09 LLM section's "inject the real upstream key, per-provider direct dispatch" with "inject a LiteLLM per-FDE virtual key, all FDEs share the `llm-gateway` service". This section still keeps the pre-implementation traffic measurement records; the current field semantics follow [`../data/model.md`](../data/model.md) §1.20.

---

## 1. Final decisions D-1 ~ D-10

| # | Decision | Explanation |
|---|---|---|
| D-1 | **one dedicated `/29` network per FDE**, the old shared `control` network is dropped | isolation comes from topology (no shared network + Docker does not forward traffic across bridges), not from rules |
| D-2 | **Traefik runs on the host network (zero docker network attachments)** | the host is naturally the `.1` endpoint of every bridge → it can reach every `/29`; avoids N attachments (30 FDEs = 31 NICs, measured: see §10 evidence 7) |
| D-3 | **portal runs on a container network** (`backend`, the same network as station-db) + `publish 127.0.0.1:8080` | reachable only from the host loopback → not exposed to the LAN (preserves invariant 2) |
| D-4 | **FDE containers hold zero LLM credentials**: Traefik injects `Authorization` by source subnet | see §4-L7; stronger than "putting a virtual key in the container" (measured: it can override a forged header, §10 evidence 8) |
| D-5 | **the internal API goes through Traefik** (`/api/internal/*` + a source allowlist + per-container tokens) | avoids attaching portal to every FDE network |
| D-6 | **file delivery is portal writing straight into a host bind mount** (`/docker/fde-station/users/<fde>/`) | no inbound network needed at all (details in issue #7) |
| D-7 | **streaming**: a single merge point (agentd, 250ms/2KB) + a flush at boundaries; reasoning is persisted at coarse granularity; tool results above the threshold are stored separately | see §9 |
| D-8 | **the hardening trio**: the two-layer firewall rules `INPUT` + `DOCKER-USER`, plus `ipAllowList` + `aliasHeadersStrategy: delete` (the original "DOCKER-USER only" was corrected to two layers by the §6.1 review) | see §6.1 |
| D-9 | **declarative convergence by the reconciler** (networks, routes, IP drift) | see §8 |
| D-10 | **subnets are managed by portal's IPAM** (a DB registry, system-recommended, an administrator may change it) | see §3 |

---

## 2. Network inventory and member tables

### 2.1 End state topology

```
┌──────────────────────────────────────────────────────────────────────┐
│ Host: all-bridge router (.1-endpoint) + ingress-stack                │
│                                                                      │
│  Traefik(host-network, 80/443-only, --api=false)                     │
│    ├─ station.<base>        → http://127.0.0.1:8080 (portal-loopback) │
│    ├─ *.fde.<base>          → http://10.200.<n>.2:<port>(preview)    │
│    ├─ llm.<base>            → http://127.0.0.1:4100 (LiteLLM data-plane) │
│    └─ /api/internal/*       → http://127.0.0.1:8080 (ipAllowList)    │
│                                                                      │
│  backend network(172.30.0.0/24):portal(publish 127.0.0.1:8080)+ station-db + station-docker-proxy + station-litellm(litellm profile)│
│                                                                      │
│  fde-alice 10.200.1.0/29:alice main-container(.2) + her-own-services(.3)… │
│  fde-bob   10.200.2.0/29:bob main-container(.2) + …                  │
└──────────────────────────────────────────────────────────────────────┘
```

### 2.2 Component × network × address table

| Component | Network membership | External exposure |
|---|---|---|
| Traefik | **host** | host 80/443 (the only ingress) |
| portal | `backend` | only `127.0.0.1:8080` (loopback) |
| station-db | `backend` | none (reachable only by portal) |
| `station-docker-proxy` | `backend` | none (reachable only by portal via `tcp://station-docker-proxy:2375`; the single mount point of `docker.sock`, a self-built admission proxy, deploy-contract §5.1) |
| `station-litellm` | `backend` | the data plane and the admin plane share `127.0.0.1:4100` (loopback); portal reaches the admin API over the backend network |
| FDE containers | **only their own `/29`** | no publish (preview goes through Traefik) |
| ~~`edge` network~~ | **dropped** | Traefik is on the host, so it is not needed |
| ~~`control` network~~ | **dropped** | a shared network is the root cause of lateral privilege escalation (evidence in the body of issue #5), dropped by D-1 |

### 2.3 The three networks at a glance

| Network | Type | Members | Subnet |
|---|---|---|---|
| host | host network stack | Traefik (host network mode) | — (occupies no docker network) |
| `backend` | docker bridge (managed by compose, `subnet` explicitly declared) | portal + station-db + station-docker-proxy + station-litellm (`litellm` profile opt-in) | **explicit `172.30.0.0/24`** (fully isolated from the FDE pools `10.200.0.0/16` / `10.201.0.0/16`) |
| `fde-<name>` | docker bridge (portal creates it explicitly via the Docker API with `--subnet`) | that FDE's main container + its own services (db/redis/sidecar) | `10.200.<n>.0/29` (a large FDE uses `10.201.<n>.0/28`, see §3) |

---

## 3. Address planning and IPAM

| Item | Value |
|---|---|
| default pool | `default-address-pools: [{ base: "10.200.0.0/16", size: 29 }]` → **8192** FDE networks |
| large FDE range | `10.201.0.0/16` is reserved (`/28`, 13 container slots) for FDEs that need several of their own services |
| allocation within `/28` | `.1` host gateway / `.2` FDE main container / `.3–.14` FDE own services and spare (12 slots; assignable `.2–.14`, 13 in total) |
| allocation within `/29` | `.1` host gateway / `.2` FDE main container / `.3` FDE own services (db/redis/sidecar) / `.4–.6` spare (5 slots) |
| IPAM ownership | **portal manages it**: DB table `fde_networks` (see [schema.sql](../data/schema.sql) / [model.md](../data/model.md) §1.17; `fde_id` primary key, `subnet`/`network_name` unique, `prefix_len ∈ {29,28}`, `pool ∈ {default,large}`, `state` allocated→active→released); the system recommends the next free block and the administrator may change it; docker creates the network explicitly with `--subnet` |
| extension | Docker cannot change the subnet of an existing network → scaling out = recreating the network (the data lives in the bind mount, containers are cattle) |

> **Reserved addresses and the assignable range**: `/29` = 8 addresses (`.0` network, `.1` gateway, `.7` broadcast → assignable `.2–.6`, **5** in total); `/28` = 16 addresses (`.0` network, `.1` gateway, `.15` broadcast → assignable `.2–.14`, **13** in total). **`10.200.0.0/16` and `10.201.0.0/16` are reserved for FDE networks only**; `backend` (`172.30.0.0/24`) and the other compose/automatic networks must not use these two ranges.

> Note: under H-B the platform services **do not occupy** any FDE subnet address, so all 5 container slots of the `/29` are **left entirely to the FDE side** (this is exactly the reason for choosing `/29` rather than `/30`: some FDEs have to run their own db/multiple services).

**portal allocator semantics**:

1. at onboarding, query `fde_networks` and recommend the next free subnet (default pool `/29`; when the administrator explicitly asks for one, take a `/28` from the large FDE range);
2. the administrator may change the recommended value (switch to another block within the same pool, or explicitly raise it to `/28`, see §12 leftover item 2);
3. writing `fde_networks` and `docker network create --subnet` both belong to the reconciler's onboarding orchestration (§8), DB is the registry's source of truth;
4. offboarding reclaims the subnet (`fde_networks.state` transitions), the block can be reused;
5. the subnet of an already created network cannot be changed → "scaling out = recreating the network": the rebuild is executed by the reconciler, and the container data in the bind mount is unaffected (principle three).

---

## 4. End-to-end paths (L1–L10)

### L1 user → portal

`browser https://station.<base>` → Traefik(host:443) → `127.0.0.1:8080` → portal.
Authentication = portal's own **host-only session cookie `__Host-fde_session`** (`Secure`/`HttpOnly`/`SameSite=Lax`/`Path=/`, **no `Domain`**; after issue #6, the value details defer to [`../api/portal.md`](../api/portal.md) §2.5). Sending SSE back requires `flushInterval` (§6 items 5/10).

### L2 user → preview

`browser https://<fde>-<tok>-<port>.fde.<base>` → Traefik → **forwardAuth** (`127.0.0.1:8080/api/forward-auth`, look up `port_allocations.hostname` + look up `preview_grants` by the token's hash, **does not parse the cookie `sub`**; only portal's own session validation queries `login_sessions`) → after 200, proxy to `http://10.200.<n>.2:<port>`.
Preview credential = **a host-only preview cookie `__Host-fde_preview` exchanged for a one-time ticket (`?preview_ticket=`)**, **never the portal session cookie** (the portal cookie is host-only and is not sent to the preview domain, issue #6). **This is the only "user direct connection to a container" path** (a portal page embedded in an iframe). Execution order / failure semantics / trust boundary: see §5.2.

### L3 agentd → portal (internal API)

```
All N workers ──IPC──▶ agentd (sole-HTTP-client, sole token-holder)
                        │ https://station.<base>/api/internal/*(--add-host station.<base>:<gateway-IP>)
                        ▼
                  Traefik:443 → ipAllowList(exact CIDR, derived from fde_networks, §5.1) → 127.0.0.1:8080 → portal (Bearer validation)
```

- **there is only one physical channel** (aggregated by agentd), workers have zero credentials and zero network IO
- logically isolated by `run_id`: claim (long polling) / heartbeat (incl. lease renewal) / events (batch) / rounds / usage / approvals (`checkpoint` retired along with #640) / finish (endpoint contract: see [runner-integration.md](runner-integration.md) §4.2)
- disconnection: agentd reconnects + unacknowledged events are resent (at-least-once + `client_event_id` idempotency, see issue #8)
- **hosts injection (when the FDE container is created, docker `--add-host` or an equivalent controlled way)**: `station.<base>` and `llm.<base>` both map to **that FDE's bridge gateway IP** (default pool `10.200.<n>.1`; large FDE `10.201.<n>.1`), **not via internal/public DNS**. The development-time `*.localhost` workaround does not work for containers and must be injected the same way (env.md §0/§1)

### L4 user → "the agent in their own container" (conversation) —— **no direct connection link exists**

```
① browser POST /api/sessions/:id/messages → Traefik → portal
② portal, same transaction: messages(user) + runs(queued) + run_queue(pending) → 202
③ agentd claims via L3 (atomic claim + lease) → fork worker
④ worker runs runToolLoop
⑤ engine callback → IPC → agentd → L3 batch events → portal assigns seq and persists → SSE → browser
```

> There is **no direct connection channel** between the user and the agent; portal(+DB) is the rendezvous point. What the user perceives as "each agent" = a logical channel per session/run.

### L5 stop

`portal writes cancel_requested_at` → agentd (downstream SSE / heartbeat response) → IPC abort → worker `AbortController.abort()` → `termination.reason=aborted` → event sent back.

### L6 approval

`worker in executeTool await` → IPC → agentd → L3 → portal creates the approval ticket → user browser (L1) decides → portal writes to the DB → agentd (downstream) → worker continues/rejects; **the 10min timeout is marked `expired` by portal** (fixes the audit distortion of issue #10).

### L7 LLM call (**Traefik injects a per-FDE virtual key**)

> **Current implementation (issue #117 phase 2)**: the early traffic records in this section are historical background only; today Traefik overwrites `Authorization` with that FDE's LiteLLM virtual key, all FDE routers share the `llm-gateway` service, and LiteLLM enforces a model allowlist on the virtual key. The upstream credential is managed by LiteLLM. See [`../data/model.md`](../data/model.md) §1.20.

```
worker (zero credentials, placeholder key + endpoint=https://llm.<base>/v1; `llm.<base>` resolves via L3's hosts injection to this FDE's gateway IP)
  │ POST https://llm.<base>/v1/chat/completions (may carry any Authorization)
  ▼
Traefik(host:443)
  ① router: Host(`llm.<base>`) && ClientIP(`<this FDE's exact subnet>`)   ← identity comes from the network source, not self-reported; subnet is derived exactly from fde_networks: default pool `10.200.<n>.0/29`, large FDE `10.201.<n>.0/28` (§5.1)
  ② middleware: customRequestHeaders overwrites Authorization with that FDE's LiteLLM virtual key; LiteLLM enforces the model allowlist
  ③ service → single `llm-gateway` service → LiteLLM (default host loopback `http://127.0.0.1:4100`); upstream credential managed by LiteLLM
  ▼
upstream provider (quota/model allowlist/usage borne by the upstream key itself)
```

**Measured**: subnet A gets alice's key and subnet B gets bob's key; the `Authorization: Bearer STOLEN-KEY` both deliberately carried **is overwritten**; an unmatched source gets **404** (§10 evidence 8).
**Supporting measures**: `aliasHeadersStrategy: delete` (prevents header-alias spoofing, Traefik itself warned about it, §10 evidence 9), no fallback route, streaming `flushInterval` (**2026-09-20 revision, issue #38**: the LLM part gets its own `llm-routes.yml` at mode 600; the LiteLLM hub is no longer built, and the admin-side constraint is removed along with it).
**Boundary**: "no direct connection to an external LLM" still relies on **the security team's network-layer egress policy** (issue #3); Traefik is only responsible for the one path the platform allows.

### L8 port/route publication and IP drift

Creating a project → portal writes `port_allocations` in the same transaction + **route outbox** → reconciler generates the Traefik dynamic config (**one router+service per allocation**, fixing the "single wildcard service" defect of issue #9, see §5) → file provider reload.
Container rebuilt (IP changes) → reconciler detects it → rewrites the backend IP → reload. **This is H-B's only technical debt** (the backend uses an IP rather than the container name), held in place by reconciler (§8).

### L9 database

`portal(backend) → station-db:5432`. Other components have **neither credentials nor a network path**.

### L10 tightening (see §6 item 7 for details)

Allow: FDE subnet → host :443; deny: FDE subnet → any other host port (measured reachable: gitea/mssql/portainer, must be blocked, the converse of §10 evidence 2 and §6 item 7).

---

## 5. Routing model

> **issue #117 phase 2 implementation stance**: LLM routers are still isolated by FDE source subnet and inject each FDE's LiteLLM virtual key; all routers share the `llm-gateway` data-plane service. The 2026-09-20 description of "real upstream key / per-provider service" is a historical design; the current binding fields are in [`../data/model.md`](../data/model.md) §1.20.

| route | rule | middleware | service | notes |
|---|---|---|---|---|
| portal | `Host(`station.<base>`)` | — | `http://127.0.0.1:8080` | L1 |
| preview (**one router + one service per allocation**) | `Host(`<fde>-<tok>-<port>.fde.<base>`)` | `fde-auth` (forwardAuth) → `strip-cookie` (deletes the Cookie after the pass; preview credentials are not passed through to the upstream, measured in B2) | `http://10.200.<n>.2:<port>` | **rejects the "single wildcard service"** (issue #9): a single service cannot express the per-allocation backend address and lifecycle; each allocation gets its own router+service, generated by route outbox + reconciler (L8) |
| LLM (**one router + one headers middleware per FDE**; issue #117) | `Host(`llm.<base>`) && ClientIP(`<this FDE's exact subnet>`)` | `llm-key-<fde>` (injects that FDE's LiteLLM virtual key) | `llm-gateway` → LiteLLM data plane | L7; routes are generated from the active `fde_llm_bindings` and published to a separate file `llm-routes.yml` (mode 0600, split from `routes.yml` 0644); no binding → no route (fail-closed); identity comes from the network source, the credential is injected and forged headers are overwritten; subnet is derived exactly from `fde_networks` (default `10.200.<n>.0/29`, large FDE `10.201.<n>.0/28`, §5.1); a fallback route without a ClientIP condition is forbidden (§6 item 3) |
| internal | `PathPrefix(`/api/internal`)` (mounted on the `station.<base>` route chain) | `internal-allow` (`ipAllowList`, derived exactly from `fde_networks`, one entry per `subnet`, §5.1) | `http://127.0.0.1:8080` | L3/L5; accessed from the container side via hosts injection (`--add-host station.<base>:<gateway IP>`; `llm.<base>` the same way, see L3) |

**Shared conventions**:

- **forwardAuth points at `127.0.0.1:8080`** (`http://127.0.0.1:8080/api/forward-auth`) —— Traefik is on the host network and portal is published on the loopback, so forwardAuth no longer resolves through the container network.
- **Traefik's dynamic config is written by portal through the file provider**: portal (via reconciler, §8) generates all dynamic route files, sharing the same source as the DB (`port_allocations` / route outbox / `fde_networks`); the property "absent from the route table = unreachable" must hold. File permissions and the division of responsibilities: see §6 item 8.
- **Route publication budget**: the outbox reconciler's debounce/batch merging, atomic replacement of temp files after validation, keeping the previous version on failure, the reload SLO (P95 < 2s), the maximum route count (30 FDE × N ports) and batch offboarding: see §8.
- The LLM shared service (`llm-gateway`)'s `responseForwarding.flushInterval` must be set small (≤100ms), otherwise the token stream gets buffered into whole blocks (§6 item 5).
- **Source determination always uses the request remote address (it does not read `X-Forwarded-For`)**: `ipAllowList` (the internal route) and `ClientIP` (the LLM route) match the remote address by default; the public entryPoint does not configure `forwardedHeaders.insecure`, and middleware does not configure an XFF-based `ipStrategy`. "container straight to the host Traefik, no intermediate proxy" is the security precondition for "source subnet = identity" to hold, and is hard-coded as a configuration constraint; **acceptance**: forged/duplicated `X-Forwarded-For` must not affect source determination (§10 evidence 8, reverse assertion).

### 5.1 Origin rules derived (the single source of truth)

> **Every rule that "allows/decides by source subnet" shares one and the same derived result**: the internal route `ipAllowList`, the LLM route `ClientIP`, the host INPUT, DOCKER-USER——**no document or configuration may write the `/16` aggregate pool directly into the allow range**.

Derivation rule: for every row in `fde_networks` whose `state ∈ {allocated, active}`, take its `subnet` (an exact `/29` or `/28`) and generate one origin rule; all four places above **reuse this one derived result**.

Derived SQL (executed by portal/reconciler on every full generation):

```sql
SELECT subnet
FROM fde_networks
WHERE state IN ('allocated', 'active')
ORDER BY subnet;
```

Two concrete examples (assuming `fde_networks` currently holds two rows):

| `fde_id` | `subnet` | `pool` | The derived origin rule |
|---|---|---|---|
| alice | `10.200.1.0/29` | `default` | one `ipAllowList` entry `10.200.1.0/29`; LLM `ClientIP(`10.200.1.0/29`)`; INPUT/DOCKER-USER `-s 10.200.1.0/29` |
| bob (a large FDE) | `10.201.7.0/28` | `large` | one `ipAllowList` entry `10.201.7.0/28`; LLM `ClientIP(`10.201.7.0/28`)`; INPUT/DOCKER-USER `-s 10.201.7.0/28` |

> **Pool range ≠ allow range**: `10.200.0.0/16` and `10.201.0.0/16` are only the **value pool** of `fde_networks.subnet` (subnets are carved out of these two blocks); they are **not** the allow range, and the allow range is always the exact `subnet` that actually exists in `fde_networks`. Any configuration that writes `/16` directly into `sourceRange` / `ClientIP` / iptables is a bug.

### 5.2 Master table of the authentication/authorization chain execution order (four chains)

> This document is **consistent** with the cookie/ticket wording of [`../api/portal.md`](../api/portal.md) §2.5/§2.7/§2.8: the portal session cookie and the preview cookie are both **host-only (the `__Host-` prefix, no `Domain`, `Secure`/`HttpOnly`/`SameSite=Lax`)**; preview access goes through **a one-time ticket + a host-only preview cookie**, and **never uses the portal session cookie** (issue #6). This table is the single place of record for the execution order and the failure semantics; the cookie/ticket value details defer to portal.md.

#### Traefik middleware execution order (general)

Traefik evaluation order: **router rules (including `ClientIP`, `PathPrefix`) → middleware (in the `middlewares:` declaration order) → service**. The middleware the platform uses and **the mandatory ordering**:

1. `redirect` (scheme http→https)——mounted at the entryPoint layer, before everything
2. `ipAllowList` (source allowlist, internal route)——**must come before any business middleware**, blocking non-allowlisted sources first
3. `forwardAuth` (identity + authorization, preview route `fde-auth`)——executed **before** proxying to the upstream
4. `headers` (LLM credential injection, `llm-key-<fde>`): before proxying, overwrite with this FDE's LiteLLM virtual key; LiteLLM enforces the model allowlist

> `redirect` (scheme http→https) is mounted only at the **entryPoint layer**, does not join the router middleware chain, and is therefore always before every business middleware. The router middleware chain stacks as needed: internal=`ipAllowList`; preview=`forwardAuth` → `strip-cookie`; LLM=`headers`. If several kinds are ever stacked on the same route, the order is always `ipAllowList` → `forwardAuth` → `headers`.

#### Master table of the four chains

| Chain | Middleware/checks (in order) | Failure at each layer → HTTP code | redirect? | Audit written? |
|---|---|---|---|---|
| **① browser → portal** (`station.<base>`) | TLS termination → Host match → portal's own session cookie check (looked up in the DB by `login_sessions.token_hash`) → route handler | TLS/host mismatch → connection failure / `404`; invalid session → `401 unauthorized` (JSON) | on `401` the front-end jumps to the login page | portal writes `audit_log` for login/logout/key actions; the Traefik access log is raw only |
| **② browser → preview** (`*.fde.<base>`) | TLS → exact Host match (per-allocation router) → `forwardAuth` (`fde-auth`, calling back `127.0.0.1:8080/api/forward-auth`): ①look up the hostname in `port_allocations` ②state ③credentials (ticket first / preview cookie) ④exposure decision → service (container IP:port) | no such hostname → `404`; state released → `403`; no credentials → `403 forbidden (preview_ticket_required)` (**`public` exposure exception: credential checks are skipped, but hostname/state must still pass**); ticket expired/invalid → `401`; ticket already used/revoked/mismatched → `403`; exposure over-privilege/user disabled → `403`; forwardAuth itself 5xx/timeout → **deny-all** | `403`/`401` (credential-class) → Traefik **passes portal's JSON through verbatim** (`preview_ticket_required` / `preview_session_invalid` / `preview_session_expired`); **the portal front-end does not intercept these three codes**——the preview has only one form, "a new tab" (the front-end has no iframe to host it), and the entry point for re-signing a ticket already sits on the workspace panel's port/process panel ⇒ the user goes back to the panel and clicks "open" once more. **#997 ruling: no popup guide page** (after `Max-Age` was removed this only happens on **genuine idle reaching the TTL / logout / port release**; paying HTML + CORS split for one sentence of directions is not worth it) | forwardAuth writes `audit_log` **on every decision** (pass/fail) |
| **③ container → internal API** (`/api/internal/*`) | TLS (container→Traefik) → `Host(station) && PathPrefix(/api/internal)` + **`ipAllowList` (remote address, the exact subnet of each FDE)** → service portal → portal Bearer check (`api_tokens` kind=`container`, verified by token hash; migration 0079 dropped the legacy `containers.runner_token_hash`) → ownership check (`run → session → user_id`) → handler | source not in the allowlist → `403` (Traefik); Bearer missing/wrong → `401 token_invalid`; revoked → `401 token_revoked`; ownership mismatch → `403 run_ownership_mismatch` (or `404`) | No (a container is not a browser, no 302) | portal writes `audit_log` for key actions (claim/heartbeat/revocation/over-privilege) |
| **④ LLM data plane** (`llm.<base>`) | TLS (container→Traefik) → `Host(llm) && ClientIP(exact subnet)` (identity = network source, no matching source 404) → `headers` (`llm-key-<fde>` injected, overwriting `Authorization` with this FDE's LiteLLM virtual key) → shared service `llm-gateway` → LiteLLM (the upstream credential and model catalog are managed by LiteLLM) | no matching ClientIP → `404` (no fallback route); no active binding → no route generated (fail-closed); TLS → connection failure | No | does not write portal `audit_log` per request (volume too large); usage/cost goes through `usage_ledger`, the Traefik access log is raw |

#### Failure semantics and trust boundary (hard-coded)

- **forwardAuth failure → deny-all**: when portal returns 5xx / connection failure / timeout, Traefik `forwardAuth` refuses by default (the request **does not reach** the preview upstream), **any fail-open configuration is forbidden**; basic-auth may be layered as a fallback (spec §6.2, only a degradation while forwardAuth is down, not the primary mechanism).
- **`X-Forwarded-*` trust boundary**:
  - the public entryPoint **does not configure** `forwardedHeaders.insecure` (client-supplied `X-Forwarded-*` is not trusted).
  - the forwardAuth middleware **does not configure** `trustForwardHeader: true` (default false) → Traefik **overwrites** `X-Forwarded-Host`/`X-Forwarded-Uri`/`X-Forwarded-Method` with the real `Host`/`URI`/`Method` before calling portal back——portal only trusts the values Traefik overwrote, so a client's self-reported ones cannot be forged.
  - `ipAllowList` / `ClientIP` **do not configure** an XFF-based `ipStrategy` (`depth`/`excludedIPs`)——source determination only uses the request remote address (§5).
  - `aliasHeadersStrategy: delete` (§6 item 2)——keeps alias headers such as `X_FDE_Identity` from bypassing the injection.
  - **Corollary**: visiting `https://station.<base>/api/forward-auth` directly with a browser (`Host=station.<base>`) is refused by forwardAuth as `404` because "no allocation matches this hostname", so preview authorization cannot be impersonated (this is what makes §5's shared convention "forwardAuth is only called back by Traefik" hold).
- **Audit ownership**: portal `audit_log` is the source of truth for auditing; the Traefik access log is raw logging and is not an audit basis (spec §4 component responsibilities).

---

## 6. Hardening checklist (10 items, all 10 must be configured)

| # | Item | Configuration | Why |
|---|---|---|---|
| 1 | Traefik management plane off | `--api=false` (dashboard/API all off) | FDE can reach Traefik; leaving it open makes it a pivot |
| 2 | **Header alias anti-spoofing** | `entryPoints.<name>.http.aliasHeadersStrategy: delete` (or `reject`) | Measured warning: alias headers such as `X_FDE_Identity` can bypass injection (§10 evidence 9). **Must be attached under the `http` level** — writing `entryPoints.<name>.aliasHeadersStrategy` mislevels it → Traefik fails to start (fde-platform.md §6.4 comment) |
| 3 | **No fallback route** | Do not write a wildcard route for `Host(llm.<base>)` (no ClientIP condition) | Measured: unmatched source 404 = default-deny; a fallback equals leaving the door open |
| 4 | internal route source allowlist | `/api/internal/*` adds an `ipAllowList` (derived exactly from `fde_networks`, one `/29` or `/28` per `subnet`, §5.1) | internal API goes through ingress, sources must be restricted (includes large-FDE `/28` ranges) |
| 5 | Streaming | Shared LiteLLM service (`llm-gateway`) `responseForwarding.flushInterval` reduced (≤100ms) | Otherwise the token stream is buffered into one block |
| 6 | LiteLLM admin API isolation | The admin API and the data plane share a listener; the host publishes on loopback only, portal accesses it via the backend network; the master key is configured only by portal | FDE can only access via Traefik's restricted data plane, not the admin API directly |
| 7 | **Container → host-service tightening (layered)** | INPUT (host-local services) + DOCKER-USER (forward/publish), two layers, see §6.1 | **Measured**: FDE containers can reach host `gitea:3000`/`mssql:1433`/`portainer:9000` (a gap common to all proposals); the original "write only DOCKER-USER" does not hold (§6.1). **Landed** (the model selected in #233 + the per-user egress of #1163): generation `portal/src/firewall.js`, host apply `deploy/firewall/` — see the status block at the end of §6.1; the measurement in this cell is the **pre-landing** state of a host where nothing was installed |
| 8 | Traefik dynamic config includes per-FDE LiteLLM virtual key (`llm-routes.yml`, standalone file mode 600) | Host file permission **600**, writable only by portal, read-only for Traefik | Central point of credentials, must be locked down |
| 9 | per-container token | Store only the hash + `generation/revoked_at`; the plaintext is injected only into the container env, portal stores no plaintext; atomic revocation on container rebuild/departure | See issue #12; boundary and residual risks see §6.2 |
| 10 | SSE and long-polling timeout | Route read/write timeout ≥ 5min; SSE disables buffering | claim long-polling and SSE both use long connections |

### 6.1 Layered firewall model (container → host tightening: INPUT + DOCKER-USER)

> **Review correction**: the original item 7 "write only `DOCKER-USER`" does not hold — `DOCKER-USER` is in the FORWARD chain, whereas **container access to host-local services goes through INPUT**; publish ports are already DNAT-ed at PREROUTING (by the time at FORWARD the destination address has been rewritten, `-d <the host IP address>` won't match). Hence changed to two layers, rules generated from the **exact CIDR** of `fde_networks` (one per `subnet`, including `/28`, §5.1), **no hard-coded single pool**; `10.200.0.0/16` and `10.201.0.0/16` are merely allocation pools (**pool range ≠ allowed range**).

**① INPUT chain (host-local services)**:

```
-A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
-A INPUT -s <FDE CIDR> -p tcp --dport 443 -j ACCEPT   # Traefik (host network)
-A INPUT -s <FDE CIDR> -j DROP                         # other host-local ports
```

(Equivalently, match by interface `-i br-fde-*`; `-s <CIDR>` is more precise and naturally covers `/28` and both pools.)

**② DOCKER-USER chain (forward and publish)**:

```
-A DOCKER-USER -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
-A DOCKER-USER -s <FDE CIDR> -m conntrack --ctstate DNAT -j DROP
```

- **Do not block container egress NAT and DNS**: container egress (MASQUERADE) and cross-bridge forwarding are handled by Docker's own rules / DOCKER-ISOLATION; the rules above only additionally tighten the FDE subnet's publish/DNAT path, and the default policy stays RETURN (falling back to Docker's rules). Container DNS is `127.0.0.11` inside the netns (Docker embedded DNS), and **does not go through host INPUT**; if a container explicitly switches to an external resolver (e.g. the gateway `.1` or public DNS), the corresponding UDP/TCP 53 must be allowed in INPUT (otherwise keep the `127.0.0.11` default).
- **Rule persistence**: INPUT is not managed by Docker; DOCKER-USER is rebuilt and its custom rules cleared when the docker daemon restarts. Both must be re-applied after host reboot / daemon reload (a systemd unit with `After=docker.service`, or a portal reconciler startup hook, generating the full set from `fde_networks`).

**③ Per-user internet egress (issue #1163)**: a user row carries `users.internet_access_enabled`; when it is `false` (**restricted**), the reconciler appends that FDE's egress block to `STATION-DOCKER-USER` after the DNAT DROP above — and the order inside the block is load-bearing:

```
-A STATION-DOCKER-USER -s <FDE CIDR> -o br-+     -j RETURN   # internal bridges first, so DOCKER-ISOLATION still decides
-A STATION-DOCKER-USER -s <FDE CIDR> -o docker0  -j RETURN
-A STATION-DOCKER-USER -s <FDE CIDR> -d <ipamPoolDefault.cidr> -j DROP   # pool DROP before the intranet ACCEPT
-A STATION-DOCKER-USER -s <FDE CIDR> -d <ipamPoolLarge.cidr>   -j DROP
-A STATION-DOCKER-USER -s <FDE CIDR> -d <intranetCidrN> -j ACCEPT        # one per FIREWALL_INTRANET_CIDRS entry
-A STATION-DOCKER-USER -s <FDE CIDR> -j DROP                             # final catch-all
```

RETURN before the pool DROP because an intranet CIDR containing `10/8` would otherwise bypass `DOCKER-ISOLATION` and reach other FDE bridges / the backend network; pool DROP before the intranet ACCEPT because **pool range ≠ allow range**; the final DROP catches everything else, which is what “no internet” means here. A user with `internet_access_enabled = true` gets **no** egress block and keeps the plain Docker NAT path. Model and division of labour in [`deploy-contract.md`](deploy-contract.md) §4.4.

> **Status (landed, issue #233 selected model + #1163 per-user egress)**: the rule set is generated by the portal reconciler (`portal/src/firewall.js`) as a full-set `iptables-restore` fragment `rules.v4` (only the two own chains `STATION-INPUT` / `STATION-DOCKER-USER`, no jump lines, mode 600, rewritten only on a byte difference and otherwise `utimes`-touched), and it is applied on the host by `deploy/firewall/station-firewall-apply` with its systemd units (`station-firewall.service` at boot, `station-firewall.path` on every file change, a `docker.service` drop-in after every daemon start): dry-run with `iptables-restore --test`, flush of **only** the two own chains, `iptables-restore --noflush`, then delete-then-insert of the `station-fw`-marked jumps into `INPUT` and `DOCKER-USER`. Fail-closed: a missing/invalid/failed rules file installs a fallback DROP over the two pools (`10.200.0.0/16`, `10.201.0.0/16`, 443 excepted) instead of an allow state. Installation is a per-host step (`deploy/firewall/README.md`); the table below and the measurements quoted in §6 item 7 describe a host **before** any of this was installed.

**Acceptance matrix (measured in the target environment, checked off item by item)**:

| Case | Expectation |
|---|---|
| FDE → host `:443` (Traefik) | ✅ allowed |
| FDE → host `:8080` / `:4000` (portal / LLM gateway data-plane loopback) | ❌ denied |
| FDE → host publish `gitea:3000` / `mssql:1433` / `portainer:9000` | ❌ denied |
| FDE → internet HTTPS | per the security team's egress policy (issue #3) |
| FDE → DNS | ✅ (netns `127.0.0.11`) |
| FDE A → FDE B | ❌ (DOCKER-ISOLATION) |

### 6.2 In-container token boundary and residual risks

- **UID policy**: agentd and worker use **different UIDs** (preferred); agentd is the only process holding the token, worker runs with a low-privilege UID and strips the token from env on `fork`. When they share a UID (e.g. the image has only a single user), the boundary degrades to "process convention only" — the residual risk is mitigated by minimal capability + no ptrace (see [runner-integration.md](runner-integration.md) §3/§11).
- **`/proc/<pid>/environ` readability**: under the same UID, any process can read another same-UID process's `/proc/<pid>/environ` (including the env with the injected token) — this is the root cause of "process convention is unreliable under the same UID"; under different UIDs, Linux default permissions block cross-UID reads.
- **No ptrace, minimal capability**: the container template does not grant `CAP_SYS_PTRACE` (no ptrace reading other processes' memory/env), capability grants only the minimal set needed to run (no `NET_ADMIN`/`SYS_ADMIN`); seccomp/AppArmor default profiles kept.
- **Residual risk statement (accepted)**: the FDE owns root of its own container (or equivalent privilege) → **accept that "the FDE can corrupt its own platform state"** — it can forge its own events/usage/end state (e.g. bypass agentd, connect to portal directly, present its own token and fabricate data). **Cross-FDE is blocked by ownership checks** (portal resolves `container_id`/`user_id` from the token, all `:run_id` resources check ownership, preventing cross-container run_id forgery); an FDE cannot affect others, nor read DB / LLM credentials out of privilege. The **git light** (D9) is deliberately inside this accepted risk and never outside it: its facts are **self-reported by the container**, and the light is a **UX hint, not a security judgement and not a billing basis** — a forged snapshot only ever misleads the forging FDE's own light.
- **bind mount write boundary**: portal atomically writes the **platform-generated files** under `/docker/fde-station/users/<fde>/` (templates / AGENTS.md / `.erix/ports.json` — atomic write via tmp+rename, the container only ever reads complete files); `~/projects`, `~/cache` and the like **are allowed to be modified by the FDE** (that is his workspace, the platform does not manage its contents; v0.1.x also listed `~/worktrees` here, after the D8 revision agentd no longer creates it ⇒ [`fde-platform.md`](fde-platform.md) Appendix A.1).

---

## 7. Connectivity matrix (end state)

| Source → target | Result | Guarantee |
|---|---|---|
| FDE A → FDE B (any port) | denied | no shared network + host does not forward |
| FDE → station-db | denied | no network path + no credentials |
| FDE → host :443 (Traefik) | allowed | INPUT (443 allowed) + DOCKER-USER (other host ports denied, §6.1) — `ipAllowList` is used only in the ③ internal API row, not in this row |
| FDE → host other ports | denied | INPUT + DOCKER-USER (layered, §6.1) |
| browser → `station.<base>` / `*.fde.<base>` | allowed | Traefik routing + forwardAuth |
| portal → station-db | allowed | `backend` network |
| user → agent (direct) | **does not exist** | converged through portal |

---

## 8. reconciler responsibilities (declarative convergence)

> attach/networking/routing are all "orchestration state" and do not enter the compose declaration; they survive container restart but **are lost on recreate** → a reconciler is mandatory.

| when | action |
|---|---|
| **onboarding** | allocate the subnet (DB) → **before creating the network, verify via the Docker API that the subnet does not overlap existing networks / `fde_networks`** → create the `fde-<name>` network (`--subnet`) → start the container → write ports routes + LLM routes (**2026-09-20 revision, issue #38**: only when `fde_llm_bindings` is configured (incl. api_key), otherwise there is no LLM route, fail-closed) → write templates/AGENTS.md (bind mount); the LLM binding is maintained by the admin API, **not created in onboarding** |
| **offboarding** | **revoke the token + revoke the LLM binding (`revokeFdeLlmConfigTx`, same transaction; 2026-09-20 revision, issue #38) → release the subnet (same transaction)** → stop the container → delete routes (incl. convergence of the LLM segment) → delete the network (audit #34 F-B: the token must stop being valid before resources are deleted, and that must happen in the same transaction as "leaving desired" — otherwise, inside the window of a failed DB write the old token is still valid, or gets revived by reconcile) |
| **portal/Traefik startup** | rebuild the missing state in full from the DB (idempotent): reconcile route files, internal endpoints, network records |
| **periodic reconciliation** | DB ↔ docker (containers/networks/IP) ↔ Traefik routes ↔ `fde_networks` four-way consistency; drift is repaired immediately + alert |
| **after container recreation** | detect the IP change → rewrite this FDE's preview routes and LLM routes (the LLM segment lives in `llm-routes.yml`, **2026-09-20 revision, issue #38**: generated per binding, holds the upstream key in cleartext with mode 0600; L8, the one piece of technical debt of H-B, is covered by this row) |

**Route publish budget and convergence mechanism** (outbox reconciler, together with §5):

- **debounce/batch coalescing**: after the outbox arrives, aggregate the revisions of the same batch over a short window (e.g. 200ms) and generate the whole Traefik dynamic config in one go (instead of writing files/reloading per allocation).
- **atomic replacement after validating the temp file**: generate into a temp file → Traefik config schema validation (or dry-check) → `mv` atomic replacement → reload. **on failure the previous version of the file is kept** (no rollback to empty/half-written); while `attempts < max` it goes back to `pending` and retries with backoff, and only when `attempts` is exhausted (≥5 ⚠️) is it set to `failed` (a terminal state needing manual intervention) + alert (the state machine matches schema.sql / model.md §2.5).
- **reload SLO**: P95 < 2s (from the outbox row landing in the DB to Traefik taking effect; measured in the target environment). Batch coalescing rather than reloading one item at a time is the precondition for meeting it.
- **expected maximum route count**: 30 FDE × ports per FDE (1 project-level port per project + 7 run-level ports inside the block, §8.2) → several hundred router+service entries; a single file of the file provider handles that with no pressure, and the reload rate is kept in check by debounce.
- **batch offboarding**: when N FDEs offboard at the same time, the reconciler coalesces them into one generation + one reload (tombstones handled in batch), not a reload per FDE.

---

## 9. streaming and storage policy

**Coalescing (to avoid blowing up the DB)**: the worker only does accumulation and the **boundary flush** (a flush is mandatory before `tool_use`/`tool_result`/`round_end`/`judge`/`run_end`, otherwise the UI order is scrambled); agentd holds the **only time window** (250ms or 2KB, a single batch ≤200 entries/256KB).
→ 80 chunk/s become ≈ **4–8 rows/second/run** after coalescing.

**events → UI**: `assistant_delta` per-character animation (front end 20–30ms/char) | `reasoning_delta` **collapsible panel** | `tool_call_delta`→`tool_use`→`tool_result` tool-card state machine | `judge` light hint | `usage` header counters | `attempt/recovering/recovered` retry indicator | `run_end` wrap-up.

**Storage (confirmed)**:

- **reasoning: coarsely coalesced into `run_events`** (e.g. one row per 2KB), collapsed by default in the UI
- **full tool-result text: stored separately in the `tool_outputs` table past a threshold** (the event carries only `result_digest` + a reference)
- `run_end` may only be sent once every event batch has been acknowledged with 200 (barrier, see issue #8)

---

## 10. Measured evidence (9 items, really executed on this host: `traefik:v3` + real docker networks/containers)

> LLM evidence 8 and the old configuration example below record the historical implementation before issue #117 phase 2; currently it is implemented by per-FDE LiteLLM virtual keys and a shared `llm-gateway` service, see the current reading of L7 in this section.

| # | test | result | decision it supports |
|---|---|---|---|
| 1 | host-network service → custom bridge container | ✅ works | H-B: Traefik reaches the FDE container with zero attach |
| 2 | container → host port (via the gateway IP) | ✅ works (`127.0.0.1` not usable, as expected) | L3/L7: FDE → Traefik:443 |
| 3 | **FDE A → FDE B (direct connection across bridges)** | ❌ **blocked** | the isolation invariant holds (zero configuration) |
| 4 | a multi-homed container reaching both networks at the same time | ✅ works | "multi-homed endpoint = the one that initiates the connection" is viable |
| 5 | **a multi-homed container doing L3 forwarding** (incl. static routes in both directions) | ❌ **does not work** | rejects the "router container" option (§11) |
| 6 | `network connect/disconnect` on a running container | ✅ **zero restart** (`StartedAt` unchanged), immediately reachable, **addressing by container name works** | if the container mode were used, attaching is a low-cost online operation |
| 7 | one container attached to 30 `/29` networks | ⚠️ usable but **31 NICs/31 IPs**, creating the networks 2.3s + attaching 2.5s, 30 extra bridges on the host | rejects "Traefik attached to N networks", settles on H-B (§11) |
| 8 | **Traefik v3 injects LLM credentials by `ClientIP`** | ✅ A subnet → the real upstream key of the alice binding; B subnet → the real upstream key of the bob binding (**2026-09-20 revision, issue #38**: changed from "virtual key + llm-hub" to sending the per-FDE real upstream key directly); **the `Bearer STOLEN-KEY` they both carry is overwritten**; an unmatched source gets **404**; with no binding no route is generated (fail-closed) | D-4/L7: the FDE container holds zero LLM credentials and cannot impersonate |
| 9 | Traefik startup warning (header aliases) | ⚠️ `aliasHeadersStrategy is not configured … allows a client to spoof the headers Traefik manages` | D-8: setting `aliasHeadersStrategy: delete` is **mandatory** (§6 item 2) |

> The configuration shape of evidence 8 (for implementation reference; **2026-09-20 revision, issue #38**: generated binding by binding from `fde_llm_bindings`,
> injecting the real upstream key, sent directly to the per-provider service upstream; this snippet is a standalone file `llm-routes.yml` mode 0600):
> ```yaml
> routers:
>   llm-alice:
>     rule: "Host(`llm.<base>`) && ClientIP(`10.200.1.0/29`)"
>     middlewares: [llm-key-alice]
>     service: llm-provider-<first 8 chars of the provider id>
> middlewares:
>   llm-key-alice:
>     headers:
>       customRequestHeaders:
>         Authorization: "Bearer <the real upstream api_key of the alice binding>"
> services:
>   llm-provider-<first 8 chars of the id>:
>     loadBalancer:
>       servers: [{ url: "<llm_providers.base_url, e.g. http://127.0.0.1:4000>" }]
>       responseForwarding:
>         flushInterval: 100ms   # must be set small (required for streaming)
> ```

---

## 11. Why we did not introduce a "router container", nor connect Traefik to 30 networks

- **Router container (L3 forwarding)**: a multi-homed container can indeed reach both sides' networks at once (evidence 4), but **cross-bridge forwarding is actively dropped by Docker** (measured: even bidirectional static routes do not work, evidence 5); to work around it you need SNAT (**loses the source IP**) + `NET_ADMIN` + **a global single point** → **benefit 0, positive cost**. The "unified cross-subnet entry" we want should be borne by an **L7 component** (what Traefik does is "initiate a new connection", which is naturally feasible).
- **Traefik joining every `/29`**: N=30 measured (evidence 7) → that container gets **31 NICs / 31 IPs**, attachment takes 2.5s, and the host gains 30 more bridges; it can run, but it **expands linearly** with scale, and every FDE change must touch ingress. → switch to H-B (Traefik on the host, zero attachment, D-2).
- **Isolation is unaffected**: isolation comes from "each FDE owning a dedicated bridge + Docker not forwarding" (evidence 3); it is unrelated to where the platform services are placed.

---

## 12. ⚠️ Open items awaiting the decision-maker

| # | Item | Current recommendation |
|---|---|---|
| 1 | **The LLM gateway admin plane's port and authentication details** | Only on the `backend` network, not published (§6 item 6 has fixed the isolation principle; the specific port and authentication method are TBD) |
| 2 | **The `/28` allocation policy for large FDEs** (the admin explicitly specifies vs. the system decides automatically by threshold) | The system gives a default `/29`, and the admin may explicitly raise it to `/28` (§3) |

> Note: the open item in issue #5 comment 1 §7, "whether to add a `docs/design/topology.md` to carry this final version", has been **landed** by the creation of this document (the suggestion was: add this document, and slim the specification §5 down to a reference later —— it belongs to the follow-up task within issue #5 §11's blast radius).

---

## 13. Cross-references

| Topic | Location |
|---|---|
| The main specification (the network and isolation model, the Traefik skeleton, LLM access —— **already aligned to this document**; leftover conflicts defer to this document) | [`fde-platform.md`](fde-platform.md) §5 / §6.4 / §11 |
| The in-container process model, the outbound protocol endpoints, the event batching parameters, idempotency and leases | [`runner-integration.md`](runner-integration.md) §2 / §4 / §7 |
| Deployment parameters (`default-address-pools`, the port list, the path and credential-injection conventions) | [`../env.md`](../env.md) |
| The internal endpoint contract, SSE semantics | [`../api/portal.md`](../api/portal.md) §9 / §5 |
| The three invariants (the container is the trust boundary / ingress is the sole entry / the DB is the source of truth for state) | [`../../README.md`](../../README.md) |
| The five core principles (this topology is the landing of principles one/two/four) | [`principles.md`](principles.md) §1 |
| The original basis of the final version (decisions, evidence, the hardening checklist, blast radius and landing order) | [issue #5](https://github.com/ErixWong/erix-station/issues/5) its two final comments |
| Related issues | #6 (the L2 preview cookie), #7 (D-6 file delivery), #8 (idempotency/lease/barrier), #9 (per-allocation routes + outbox), #10 (the L6 approval timeout `expired`), #11, #12 (token hashing/rotation/revocation) |

> **Security posture and risk list (2026-11-05 measured on a real host)**: the "`iptables-nft` idempotent + fail-closed" item in this document's hardening checklist (issue #233) was **not landed at the time of that measurement**, and its consequences were measured into a table —— 41 `0.0.0.0` ports on the host are reachable by all FDE containers (including sshd/Portainer/MSSQL/PostgreSQL/an available proxy), while direct cross-bridge connections between containers, and "container → portal/DB/socket-proxy", are blocked. **That has since changed in code** (issue #233 selected model + issue #1163 per-user internet egress, both landed): `portal/src/firewall.js` generates `rules.v4` from the exact `fde_networks` CIDRs and `deploy/firewall/` programs it into the kernel (`STATION-INPUT` / `STATION-DOCKER-USER` own chains, a `station-fw`-marked jump into `INPUT` / `DOCKER-USER`, fail-closed fallback DROP over the two pools) — so the table below describes a host where the units were **not yet installed**, and it stays open as an operational item until they are (steps in `deploy/firewall/README.md`; the tightening is per-user since #1163: a restricted user additionally loses internet egress, see §6.1 ③). For the full matrix, the risk grading and the suggested remedies, see the cold tier `~/projects/docs/station-dev-machine.md` (the dated snapshot page that used to carry them was retired out of the repository on 2026-12-14; this line is all that stays here).
